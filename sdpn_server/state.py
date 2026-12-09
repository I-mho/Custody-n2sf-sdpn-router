"""Bounded in-memory controller state, redacted runtime events and replay.

Restart clears sessions and governance. Deliberately a development service;
production requires durable governance and authenticated gateway identities.
"""
from collections import deque
from copy import deepcopy
from datetime import datetime, timezone
import hashlib
import json
import threading
import time

from .engine import GRADES, ValidationError, validate, decide


class ConflictError(ValueError):
    pass


class State:
    def __init__(self):
        self.lock = threading.RLock()
        self.changed = threading.Condition(self.lock)
        self.events = deque(maxlen=3000)
        self.requests = {}
        self.sessions = {}
        self.quarantined = set()
        self.suspended = False
        self.resume_requester = None
        self.sequence = 0

    def emit(self, kind, request_id=None, **data):
        with self.changed:
            self.sequence += 1
            e = {"id": self.sequence, "type": kind, "request_id": request_id,
                 "time": datetime.now(timezone.utc).isoformat(timespec="milliseconds"), **data}
            self.events.append(e)
            self.changed.notify_all()
            return e

    def evaluate(self, body, mode="gateway"):
        validate(body)
        fingerprint = hashlib.sha256(json.dumps(body, sort_keys=True).encode()).hexdigest()
        rid = body["request_id"]
        with self.lock:
            if rid in self.requests:
                old = self.requests[rid]
                if old["fingerprint"] != fingerprint:
                    raise ConflictError("request_id reused with different content")
                prior = old["decision"]
                history = self.sessions[old["session_key"]]
                if (time.time() > prior["expires_at"]
                    or (self.suspended and prior["target_model"] == "ext-ai-model")
                    or (body["terminal_id"] in self.quarantined and prior["decision"] != "QUARANTINE")
                    or GRADES[history["grade"]] > GRADES[prior["effective_grade"]]):
                    raise ConflictError("cached decision stale; re-evaluate using a new request_id")
                return deepcopy(old["decision"])
            if len(self.requests) >= 10000 or len(self.sessions) >= 1000:
                raise ConflictError("development state capacity reached; restart after exporting records")
            session_key = (body["terminal_id"], body["session_id"])
            h = self.sessions.setdefault(session_key, {"grade": "O", "label_mismatches": 0,
                "policy_risk_cnt": 0, "path_downgrade_cnt": 0, "inbound_fail_cnt": 0,
                "egress_bytes": 0})
            ev = body["gateway_eval"]
            h["grade"] = max((h["grade"], ev["aggregate_grade"], ev.get("session_floor", "O")), key=GRADES.get)
            for k in ("label_mismatches", "policy_risk_cnt", "path_downgrade_cnt"):
                h[k] += ev.get(k, 0)
            start = time.perf_counter()
            self.emit("request.received", rid, terminal_id=body["terminal_id"],
                      session_id=body["session_id"], mode=mode, payload_bytes=body.get("payload_bytes", 0))
            self.emit("policy.inspected", rid, grade=h["grade"], gateway_action=ev["action"], codes=ev.get("codes", []))
            result = decide(body, h, self.suspended, body["terminal_id"] in self.quarantined)
            result["sdpn_latency_ms"] = round((time.perf_counter() - start) * 1000, 3)
            result["mode"] = mode
            result["expires_at"] = time.time() + 30
            if result["decision"] == "QUARANTINE":
                self.quarantined.add(body["terminal_id"])
                result["enforcement_status"] = "memory_only" if mode == "simulation" else "pending_pep"
                # A policy intent is not proof of kernel enforcement.
                self.emit("enforcement.requested", rid, terminal_id=body["terminal_id"],
                          status=result["enforcement_status"], quarantine_applied=False)
            self.requests[rid] = {"fingerprint": fingerprint, "decision": result,
                "session_key": session_key, "terminal_id": body["terminal_id"],
                "payload_bytes": body.get("payload_bytes", 0), "telemetry": None, "mode": mode,
                "started": False}
            self.emit("score.calculated", rid, scores=result["scores"])
            self.emit("route.decided", rid, **result_without_id(result))
            return deepcopy(result)

    def telemetry(self, body):
        if not isinstance(body, dict) or body.get("contract_version") != "1.0":
            raise ValidationError("contract_version must be 1.0")
        from .engine import number
        number(body.get("response_bytes", 0), "response_bytes")
        if body.get("final_action") not in ("PASS", "BLOCK", "HOLD"):
            raise ValidationError("invalid final_action")
        codes = body.get("final_codes", [])
        if not isinstance(codes, list) or any(not isinstance(c, str) for c in codes):
            raise ValidationError("invalid final_codes")
        if body.get("routed_destination") not in ("int-ai", "ext-ai", "dropped"):
            raise ValidationError("invalid routed_destination")
        timings = body.get("timings_ms", {})
        if not isinstance(timings, dict):
            raise ValidationError("timings_ms must be object")
        for k,v in timings.items():
            number(v, k)
        inference = body.get("inference")
        if inference is not None:
            if not isinstance(inference, dict) or set(inference) != {"input_tokens", "output_tokens"}:
                raise ValidationError("inference must contain input_tokens and output_tokens")
            for key, value in inference.items():
                if type(value) is not int:
                    raise ValidationError(f"{key}: integer required")
                number(value, key)
        with self.lock:
            rid = body.get("request_id")
            if not isinstance(rid, str) or rid not in self.requests:
                raise ValidationError("unknown request_id")
            row = self.requests[rid]
            if body.get("session_id") != row["session_key"][1]:
                raise ValidationError("session_id mismatch")
            fingerprint = hashlib.sha256(json.dumps(body, sort_keys=True).encode()).hexdigest()
            if row["telemetry"] is not None:
                if row["telemetry_fingerprint"] != fingerprint:
                    raise ConflictError("conflicting duplicate telemetry")
                return {"accepted": True, "duplicate": True}
            destination = body["routed_destination"]
            expected = {"int-ai-model": "int-ai", "ext-ai-model": "ext-ai"}.get(row["decision"]["target_model"])
            mismatch = destination != "dropped" and destination != expected
            h = self.sessions[row["session_key"]]
            if destination == "ext-ai":
                h["egress_bytes"] += row["payload_bytes"]
            failure = any(c in ("D-EVI", "D-DRF", "D-FNO", "N-RPL", "D-RPL") for c in codes)
            if failure:
                h["inbound_fail_cnt"] += 1
            if (failure and destination == "ext-ai") or mismatch:
                self.suspended = True
                self.resume_requester = None
                self.emit("destination.suspended", rid, destination="ext-ai", reason="ROUTE_MISMATCH" if mismatch else "EVIDENCE_FAILURE")
            # Store only explicitly allowed fields, never raw prompt/response.
            clean = {k: body[k] for k in ("final_action", "final_codes", "routed_destination", "response_bytes", "timings_ms", "inference") if k in body}
            clean["route_mismatch"] = mismatch
            if row["mode"] == "lab_inference":
                clean["source"] = "lab_inference"
            elif row["mode"] == "simulation":
                clean["source"] = "simulated_gateway"
            elif "MOCK_GATEWAY" in codes or rid.startswith("mock-gateway-"):
                clean["source"] = "mock_gateway"
            else:
                clean["source"] = "gateway_reported"
            row["telemetry"], row["telemetry_fingerprint"] = clean, fingerprint
            self.emit("request.completed", rid, **clean)
            return {"accepted": True, "route_mismatch": mismatch}

    def start_model(self, body):
        if body.get("contract_version") != "1.0":
            raise ValidationError("contract_version must be 1.0")
        rid = body.get("request_id")
        destination = body.get("destination")
        with self.lock:
            if not isinstance(rid, str) or rid not in self.requests:
                raise ValidationError("unknown request_id")
            row = self.requests[rid]
            if body.get("session_id") != row["session_key"][1]:
                raise ValidationError("session_id mismatch")
            decision = row["decision"]
            expected = {"int-ai-model": "int-ai", "ext-ai-model": "ext-ai"}.get(decision["target_model"])
            current_grade = self.sessions[row["session_key"]]["grade"]
            if (expected is None or expected != destination or row["started"] or row["telemetry"]
                or time.time() > decision["expires_at"]
                or row["terminal_id"] in self.quarantined
                or GRADES[current_grade] > GRADES[decision["effective_grade"]]
                or (destination == "ext-ai" and self.suspended)):
                raise ConflictError("model start rejected by current policy")
            row["started"] = True
            source = "lab_inference" if row["mode"] == "lab_inference" else "gateway_reported"
            self.emit("model.started", rid, destination=destination, source=source)
            return {"accepted": True}

    def govern(self, operation, actor):
        with self.lock:
            if operation == "suspend":
                if self.suspended:
                    raise ConflictError("destination is already suspended")
                self.suspended = True
                self.resume_requester = None
                self.emit("destination.suspended", destination="ext-ai", reason="ADMIN_SUSPENDED", actor=actor)
                self.emit("governance.updated", actor=actor, operation=operation, suspended=self.suspended)
                return self.snapshot()
            if not self.suspended:
                raise ConflictError("destination is not suspended")
            if operation == "request_resume":
                if self.resume_requester:
                    raise ConflictError("resume already requested")
                self.resume_requester = actor
            elif operation == "approve_resume":
                if not self.resume_requester or actor == self.resume_requester:
                    raise ConflictError("approval requires a different authenticated administrator")
                self.suspended, self.resume_requester = False, None
            else:
                raise ValidationError("unknown governance operation")
            self.emit("governance.updated", actor=actor, operation=operation, suspended=self.suspended)
            return self.snapshot()

    def snapshot(self):
        with self.lock:
            return {"last_event_id": self.sequence, "suspended": self.suspended,
                    "resume_requester": self.resume_requester, "quarantined": sorted(self.quarantined),
                    "state_storage": "volatile_memory", "model_kind": "heuristic-v0.1",
                    "requests": [{"request_id": rid, "terminal_id": row["terminal_id"],
                        "session_id": row["session_key"][1], "decision": row["decision"],
                        "telemetry": row["telemetry"]} for rid, row in list(self.requests.items())[-100:]],
                    "events": list(self.events)[-200:]}


def result_without_id(result):
    return {k: v for k, v in result.items() if k != "request_id"}
