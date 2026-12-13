"""Pure policy calculation; enforcement is owned by the gateway PEP.

Scores are explicitly heuristic, not a reproduction of the paper's M5/M6.
Hard grade/sensitivity rules are evaluated before utility optimization.
"""
from dataclasses import dataclass, asdict
import math

GRADES = {"O": 0, "S": 1, "C": 2}
DECISION_CODES = {
    "ALLOW_EXT": "S-ALW",
    "ALLOW_INT": "S-ALW",
    "RESTRICT_INT": "S-RST",
    "BLOCK": "S-BLK",
    "QUARANTINE": "S-QRN",
    "HOLD": "S-HLD",
    "HOLD_SUSPENDED": "PC02",
    "MASK_REQUIRED": "S-MSK",
    "APPROVAL_REQUIRED": "S-APR",
}
FLOW_NAMES = ("duration", "src_bytes", "dst_bytes", "count", "srv_count",
              "serror_rate", "rerror_rate", "same_srv_rate")


class ValidationError(ValueError):
    pass


def number(value, name, low=0, high=1_000_000_000):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValidationError(f"{name}: number required")
    if not low <= value <= high or not math.isfinite(value):
        raise ValidationError(f"{name}: outside [{low}, {high}]")
    return float(value)


def validate(body):
    if not isinstance(body, dict) or body.get("contract_version") != "1.0":
        raise ValidationError("contract_version must be 1.0")
    for key in ("request_id", "session_id", "terminal_id"):
        if not isinstance(body.get(key), str) or not 1 <= len(body[key]) <= 128:
            raise ValidationError(f"{key}: 1..128 character string required")
    ev = body.get("gateway_eval")
    if not isinstance(ev, dict):
        raise ValidationError("gateway_eval required")
    grades = (ev.get("aggregate_grade"), ev.get("session_floor", "O"))
    if any(not isinstance(grade, str) or grade not in GRADES for grade in grades):
        raise ValidationError("unknown grade; accepted: C, S, O")
    if ev.get("action") not in ("PASS", "BLOCK", "HOLD"):
        raise ValidationError("gateway_eval.action must be PASS, BLOCK or HOLD")
    codes = ev.get("codes", [])
    if not isinstance(codes, list) or any(not isinstance(c, str) for c in codes):
        raise ValidationError("gateway_eval.codes must be string array")
    for name in ("label_mismatches", "policy_risk_cnt", "path_downgrade_cnt"):
        number(ev.get(name, 0), name)
    number(body.get("payload_bytes", 0), "payload_bytes")
    flow = body.get("flow", {})
    if not isinstance(flow, dict):
        raise ValidationError("flow must be object")
    for k, v in flow.items():
        if k not in FLOW_NAMES:
            raise ValidationError(f"unknown flow feature: {k}")
        number(v, k, 0, 1 if k.endswith("rate") else 1e9)
    context = body.get("routing_context", {})
    if not isinstance(context, dict):
        raise ValidationError("routing_context must be object")
    if context.get("sensitivity", "public") not in ("public", "pii", "confidential"):
        raise ValidationError("unknown sensitivity")
    for k, default, hi in (("complexity", .5, 1), ("max_latency_ms", 10000, 1e9),
                           ("max_cost_usd", 1, 1e6), ("queue_depth", 0, 1e6)):
        number(context.get(k, default), k, 0, hi)
    if context.get("pii_policy", "local") not in ("local", "mask", "approve", "block"):
        raise ValidationError("unknown pii_policy")
    for k in ("masking_verified", "approval_verified"):
        if k in context and not isinstance(context[k], bool):
            raise ValidationError(f"{k} must be boolean")
    return body


@dataclass(frozen=True)
class ModelProfile:
    id: str
    zone: str
    estimated_latency_ms: float
    estimated_cost_usd: float
    trust: float
    simple_quality_proxy: float
    complex_quality_proxy: float


# Demo assumptions, not measurements or a vendor price list.
PROFILES = (
    ModelProfile("int-ai-model", "internal", 850, .0002, .95, .80, .45),
    ModelProfile("ext-ai-model", "external", 1300, .002, .90, .85, .90),
)


def score(body, history):
    flow = body.get("flow", {})
    # Missing flow means unavailable, never a fabricated all-clear baseline.
    baseline = None
    flow_penalty = min(.70, .30 * flow.get("serror_rate", 0) + .25 * flow.get("rerror_rate", 0)
                       + .10 * (1 - flow.get("same_srv_rate", 1))
                       + .05 * min(flow.get("count", 0) / 100, 1))
    if all(k in flow for k in FLOW_NAMES):
        baseline = round(1 - flow_penalty, 4)
    contributors = [
        {"feature": "flow_risk", "delta": -flow_penalty},
        {"feature": "label_mismatch_count", "delta": -min(.30, .12 * history["label_mismatches"])},
        {"feature": "policy_risk_count", "delta": -min(.40, .15 * history["policy_risk_cnt"])},
        {"feature": "path_downgrade_count", "delta": -min(.35, .18 * history["path_downgrade_cnt"])},
        {"feature": "inbound_fail_count", "delta": -min(.45, .25 * history["inbound_fail_cnt"])},
        {"feature": "cumulative_external_bytes", "delta": -min(.20, history["egress_bytes"] / 5_000_000)},
    ]
    return {"model_kind": "heuristic-v0.1", "trained": False,
            "flow_complete": baseline is not None,
            "ts_flow_baseline": baseline,
            "ts_combined": round(max(0, 1 + sum(x["delta"] for x in contributors)), 4),
            "theta_1": .7, "theta_2": .4,
            "top_contributors": sorted(contributors, key=lambda x: x["delta"]),
            "grade_hwm": history["grade"],
            "grade_usage": "hard eligibility constraint, not a maliciousness penalty"}


def decide(body, history, suspended=False, quarantined=False):
    ev = body["gateway_eval"]
    ctx = body.get("routing_context", {})
    scores = score(body, history)
    grade = history["grade"]
    ts = scores["ts_combined"]
    result = {"contract_version": "1.0", "request_id": body["request_id"],
              "scores": scores, "effective_grade": grade, "target_model": None,
              "quarantine_applied": False, "enforcement_status": "not_requested",
              "candidates": [], "policy_version": "draft-0.1", "reason_codes": []}

    def finish(action, reason, target=None):
        result.update(decision=action, target_model=target, reason_codes=[reason],
                      sdpn_code=DECISION_CODES[action])
        return result

    if quarantined:
        return finish("QUARANTINE", "TERMINAL_QUARANTINED")
    if grade == "C":
        return finish("BLOCK", "C_NO_AI_ROUTE")
    # Never override arbitrary DLP/security failures. Only exclusive grade ceiling
    # failure is eligible for a NEW local evaluation/certificate by the PEP.
    grade_only = ev["action"] == "BLOCK" and ev.get("codes") == ["B-GRD"] and grade == "S"
    if ev["action"] == "BLOCK" and not grade_only:
        return finish("BLOCK", "GATEWAY_HARD_DENY")
    if ev["action"] == "HOLD":
        return finish("HOLD", "GATEWAY_HOLD")
    high_risk = history["path_downgrade_cnt"] >= 2 or history["policy_risk_cnt"] >= 3
    if ts < .4 and high_risk:
        return finish("QUARANTINE", "LOW_TRUST_AND_CONFIRMED_RISK")

    sensitivity = ctx.get("sensitivity", "public")
    local_only = grade == "S" or sensitivity == "confidential" or ts < .7
    pii_policy = ctx.get("pii_policy", "local")
    if sensitivity == "pii" and not local_only:
        if pii_policy == "block":
            return finish("BLOCK", "PII_POLICY_BLOCK")
        if pii_policy == "mask" and not ctx.get("masking_verified", False):
            return finish("MASK_REQUIRED", "MASK_AND_REINSPECT_AT_GATEWAY")
        if pii_policy == "approve" and not ctx.get("approval_verified", False):
            return finish("APPROVAL_REQUIRED", "GATEWAY_APPROVAL_REQUIRED")
        if pii_policy == "local":
            local_only = True
    # These flags must be supplied by authenticated PEP, never by an end user.
    complexity = ctx.get("complexity", .5)
    candidates = []
    for profile in PROFILES:
        p = asdict(profile)
        latency = profile.estimated_latency_ms * (1 + .1 * ctx.get("queue_depth", 0))
        quality = (1-complexity)*profile.simple_quality_proxy + complexity*profile.complex_quality_proxy
        reasons = []
        if profile.zone == "external" and local_only:
            reasons.append("GRADE_SENSITIVITY_OR_TRUST")
        if profile.zone == "external" and not scores["flow_complete"]:
            reasons.append("INCOMPLETE_FLOW")
        if profile.zone == "external" and suspended:
            reasons.append("DESTINATION_SUSPENDED")
        if latency > ctx.get("max_latency_ms", 10000):
            reasons.append("LATENCY_BUDGET")
        if profile.estimated_cost_usd > ctx.get("max_cost_usd", 1):
            reasons.append("COST_BUDGET")
        utility = quality * profile.trust - 30 * profile.estimated_cost_usd - latency / 20000
        p.update(eligible=not reasons, exclusions=reasons, estimated_latency_ms=latency,
                 quality_proxy=round(quality, 4), utility=round(utility, 4), source="demo_assumption")
        candidates.append(p)
    result["candidates"] = candidates
    eligible = [p for p in candidates if p["eligible"]]
    if not eligible:
        return finish("HOLD_SUSPENDED" if suspended else "HOLD", "NO_ELIGIBLE_DESTINATION")
    selected = max(eligible, key=lambda p: p["utility"])
    if selected["zone"] == "internal":
        action = "RESTRICT_INT" if body.get("requested_model", "ext-ai-model") != "int-ai-model" else "ALLOW_INT"
        result["requires_gateway_reevaluation"] = True
        return finish(action, "LOCAL_POLICY_OR_UTILITY", selected["id"])
    return finish("ALLOW_EXT", "EXTERNAL_ELIGIBLE_AND_SELECTED", selected["id"])
