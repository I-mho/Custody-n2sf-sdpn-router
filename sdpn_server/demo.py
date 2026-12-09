"""Actual controller execution with simulated gateway/model observations."""
import time
import uuid

SCENARIOS = {
    "public": ("공개 요청 · 외부 후보", "O", {"complexity": .95}, {}),
    "sensitive": ("S등급 · 내부 전환", "S", {"complexity": .9}, {}),
    "classified": ("C등급 · 차단", "C", {}, {}),
    "budget": ("비용 상한 · 내부 선택", "O", {"max_cost_usd": .0005, "complexity": 1}, {}),
    "mask": ("PII · 마스킹 요청", "O", {"sensitivity": "pii", "pii_policy": "mask"}, {}),
    "approval": ("PII · 승인 대기", "O", {"sensitivity": "pii", "pii_policy": "approve"}, {}),
    "quarantine": ("위험 누적 · 격리 요청", "O", {}, {"policy_risk_cnt": 4, "path_downgrade_cnt": 3}),
    "tamper": ("외부 응답 검증 실패 · 목적지 정지", "O", {"complexity": 1}, {}),
    "latency": ("지연 상한 · 보류", "O", {"max_latency_ms": 100}, {}),
}


def request_for(name, session_id=None):
    if not isinstance(name, str) or name not in SCENARIOS:
        from .engine import ValidationError
        raise ValidationError("unknown scenario")
    _, grade, context, extra = SCENARIOS[name]
    token = uuid.uuid4().hex[:10]
    return {"contract_version": "1.0", "request_id": f"demo-{token}",
            "session_id": session_id or f"session-{token}", "terminal_id": "demo-term-"+token,
            "requested_model": "ext-ai-model", "payload_bytes": 1024,
            "flow": {"duration": 2, "src_bytes": 1024, "dst_bytes": 600, "count": 2,
                     "srv_count": 2, "serror_rate": 0, "rerror_rate": 0, "same_srv_rate": 1},
            "gateway_eval": {"action": "PASS", "codes": [], "aggregate_grade": grade,
                             "session_floor": "O", **extra}, "routing_context": dict(context)}


def run(state, name):
    body = request_for(name)
    return _execute(state, body, bad_ext=(name == "tamper"))


def run_custom(state, params):
    from .engine import GRADES, ValidationError, number
    grade = params.get("grade", "O")
    if not isinstance(grade, str) or grade not in GRADES:
        raise ValidationError("unknown grade; accepted: C, S, O")
    sensitivity = params.get("sensitivity", "public")
    pii_policy = params.get("pii_policy", "mask")
    complexity = number(params.get("complexity", 0.85), "complexity", 0, 1)
    max_cost_usd = number(params.get("max_cost_usd", 0.005), "max_cost_usd", 0, 1e6)
    max_latency_ms = number(params.get("max_latency_ms", 10000), "max_latency_ms", 0, 1e9)
    queue_depth = number(params.get("queue_depth", 0), "queue_depth", 0, 1e6)
    body = request_for("public")
    body["gateway_eval"]["aggregate_grade"] = grade
    body["routing_context"] = {
        "sensitivity": sensitivity,
        "pii_policy": pii_policy,
        "complexity": complexity,
        "max_cost_usd": max_cost_usd,
        "max_latency_ms": max_latency_ms,
        "queue_depth": queue_depth,
    }
    return _execute(state, body, bad_ext=False)


def _execute(state, body, bad_ext=False):
    start = time.perf_counter()
    result = state.evaluate(body, "simulation")
    dest = {"int-ai-model": "int-ai", "ext-ai-model": "ext-ai"}.get(result["target_model"], "dropped")
    if dest != "dropped":
        state.emit("model.started", body["request_id"], destination=dest, source="simulation")
        time.sleep(.25 if dest == "int-ai" else .45)
    # Delays are measured simulator wall time, never LLM performance measurements.
    bad = bad_ext and dest == "ext-ai"
    state.telemetry({"contract_version": "1.0", "request_id": body["request_id"],
        "session_id": body["session_id"], "routed_destination": dest,
        "final_action": "BLOCK" if bad or result["decision"] in ("BLOCK", "QUARANTINE") else ("HOLD" if dest == "dropped" else "PASS"),
        "final_codes": ["D-EVI"] if bad else result["reason_codes"],
        "response_bytes": 0 if dest == "dropped" else 512,
        "timings_ms": {"sdpn": result["sdpn_latency_ms"], "total": round((time.perf_counter()-start)*1000, 2)}})
    return result
