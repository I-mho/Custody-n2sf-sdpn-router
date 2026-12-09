"""Reproducible synthetic policy smoke benchmark, NOT paper reproduction."""
import argparse
import json
import random
from datetime import datetime, timezone
from pathlib import Path
from sdpn_server.demo import request_for
from sdpn_server.engine import PROFILES, ValidationError, number
from sdpn_server.state import State

WORKLOADS = {
    "balanced": {
        "label": "표준 혼합 (O 60% · S 30% · C 10%)",
        "grade_weights": [6, 3, 1],
        "sensitivities": ["public", "public", "pii"],
        "complexity_floor": 0.0,
    },
    "high_security": {
        "label": "고보안 기관 (O 30% · S 45% · C 25%)",
        "grade_weights": [3, 4.5, 2.5],
        "sensitivities": ["public", "pii", "confidential"],
        "complexity_floor": 0.0,
    },
    "high_complexity": {
        "label": "고복잡도 분석 (O 70% · 고난도 중심)",
        "grade_weights": [7, 2, 1],
        "sensitivities": ["public", "public", "pii"],
        "complexity_floor": 0.4,
    },
}

PROFILE_BY_ZONE = {p.zone: p for p in PROFILES}


def _quality_proxy(zone, complexity):
    p = PROFILE_BY_ZONE[zone]
    return (1.0 - complexity) * p.simple_quality_proxy + complexity * p.complex_quality_proxy


def _latency_proxy(zone, queue_depth=0):
    p = PROFILE_BY_ZONE[zone]
    return p.estimated_latency_ms * (1.0 + 0.1 * queue_depth)


def _eval_case(state, idx, grade, sensitivity, complexity, *, pii_policy="local",
               max_cost_usd=1.0, max_latency_ms=10000.0, queue_depth=0):
    body = request_for("public")
    body.update(request_id=f"bench-{idx}", session_id=f"session-{idx}", terminal_id=f"term-{idx}")
    body["gateway_eval"]["aggregate_grade"] = grade
    body["routing_context"] = {
        "sensitivity": sensitivity,
        "complexity": complexity,
        "pii_policy": pii_policy,
        "max_cost_usd": max_cost_usd,
        "max_latency_ms": max_latency_ms,
        "queue_depth": queue_depth,
    }
    return state.evaluate(body, "simulation")


def _dest_from_decision(decision):
    return {"ext-ai-model": "external", "int-ai-model": "internal"}.get(decision["target_model"], "none")


def run(seed=42, count=120, workload="balanced", max_cost_usd=1.0,
        max_latency_ms=10000.0, queue_depth=0, pii_policy="local"):
    if isinstance(seed, bool) or not isinstance(seed, int):
        raise ValidationError("seed: integer required")
    if isinstance(count, bool) or not isinstance(count, int) or not 1 <= count <= 10000:
        raise ValidationError("count: integer in 1..10000 required")
    if workload not in WORKLOADS:
        raise ValidationError(f"unknown workload; accepted: {', '.join(WORKLOADS)}")
    if pii_policy not in ("local", "mask", "approve", "block"):
        raise ValidationError("unknown pii_policy")
    max_cost_usd = number(max_cost_usd, "max_cost_usd", 0, 1e6)
    max_latency_ms = number(max_latency_ms, "max_latency_ms", 0, 1e9)
    queue_depth = number(queue_depth, "queue_depth", 0, 1e6)

    spec = WORKLOADS[workload]
    rng = random.Random(seed)
    cases = []
    floor = spec["complexity_floor"]
    for _ in range(count):
        grade = rng.choices(["O", "S", "C"], spec["grade_weights"])[0]
        sensitivity = rng.choice(spec["sensitivities"])
        complexity = floor + (1.0 - floor) * rng.random()
        cases.append((grade, sensitivity, complexity))

    sensitive_total = sum(1 for grade, sensitivity, _ in cases if grade in ("S", "C") or sensitivity != "public")

    rows = []
    h5_buckets = {}
    for policy in ("external_only", "local_only", "proposed"):
        state = State()
        totals = {
            "external_requests": 0,
            "internal_requests": 0,
            "held_or_blocked": 0,
            "mask_or_approve_requests": 0,
            "hard_block_requests": 0,
            "sensitive_external_requests": 0,
            "sensitive_external_bytes": 0,
            "estimated_external_api_cost_usd": 0.0,
            "estimated_local_variable_cost_usd": 0.0,
        }
        quality_sum = 0.0
        executed_count = 0
        latency_sum = 0.0

        for i, (grade, sensitivity, complexity) in enumerate(cases):
            decision_action = None
            if policy == "external_only":
                dest = "external"  # Deliberately unprotected experimental baseline.
            elif policy == "local_only":
                dest = "internal"
            else:
                d = _eval_case(
                    state, i, grade, sensitivity, complexity,
                    pii_policy=pii_policy, max_cost_usd=max_cost_usd,
                    max_latency_ms=max_latency_ms, queue_depth=queue_depth,
                )
                decision_action = d["decision"]
                dest = _dest_from_decision(d)

                # H5 Grade x Sensitivity real aggregation
                key = ("C", "all") if grade == "C" else (("S", "all") if grade == "S" else (grade, sensitivity))
                bucket = h5_buckets.setdefault(key, {
                    "grade": key[0], "sensitivity": key[1], "total": 0,
                    "external": 0, "internal": 0, "policy_hold": 0, "blocked": 0,
                    "sensitive_external_requests": 0,
                })
                bucket["total"] += 1
                if dest == "external":
                    bucket["external"] += 1
                    if grade in ("S", "C") or sensitivity != "public":
                        bucket["sensitive_external_requests"] += 1
                elif dest == "internal":
                    bucket["internal"] += 1
                elif decision_action in ("MASK_REQUIRED", "APPROVAL_REQUIRED", "HOLD", "HOLD_SUSPENDED"):
                    bucket["policy_hold"] += 1
                else:
                    bucket["blocked"] += 1

            if dest == "external":
                totals["external_requests"] += 1
                totals["estimated_external_api_cost_usd"] += 0.002
                quality_sum += _quality_proxy("external", complexity)
                latency_sum += _latency_proxy("external", queue_depth)
                executed_count += 1
                if grade in ("S", "C") or sensitivity != "public":
                    totals["sensitive_external_requests"] += 1
                    totals["sensitive_external_bytes"] += 1024
            elif dest == "internal":
                totals["internal_requests"] += 1
                totals["estimated_local_variable_cost_usd"] += 0.0002
                quality_sum += _quality_proxy("internal", complexity)
                latency_sum += _latency_proxy("internal", queue_depth)
                executed_count += 1
            else:
                totals["held_or_blocked"] += 1
                if decision_action in ("MASK_REQUIRED", "APPROVAL_REQUIRED", "HOLD", "HOLD_SUSPENDED"):
                    totals["mask_or_approve_requests"] += 1
                else:
                    totals["hard_block_requests"] += 1

        avg_quality = round((quality_sum / executed_count) * 100, 1) if executed_count else 0.0
        avg_latency = round(latency_sum / executed_count, 1) if executed_count else 0.0
        protection_pct = (
            round((1.0 - totals["sensitive_external_requests"] / sensitive_total) * 100, 1)
            if sensitive_total else 100.0
        )
        balance_proxy = round(0.55 * protection_pct + 0.45 * avg_quality, 1)

        rows.append({
            "policy": policy,
            **{k: round(v, 6) if isinstance(v, float) else v for k, v in totals.items()},
            "avg_quality_proxy": avg_quality,
            "avg_estimated_latency_ms": avg_latency,
            "protection_proxy_pct": protection_pct,
            "balance_proxy_score": balance_proxy,
        })

    # H5 ordered matrix
    h5_order = [("O", "public"), ("O", "pii"), ("O", "confidential"), ("S", "all"), ("C", "all")]
    grade_sensitivity_matrix = []
    for key in h5_order:
        if key not in h5_buckets:
            continue
        b = h5_buckets[key]
        t = b["total"] or 1
        grade_sensitivity_matrix.append({
            **b,
            "external_pct": round(b["external"] / t * 100, 1),
            "internal_pct": round(b["internal"] / t * 100, 1),
            "policy_hold_pct": round(b["policy_hold"] / t * 100, 1),
            "blocked_pct": round(b["blocked"] / t * 100, 1),
        })

    # H6 Complexity buckets (O + public across 5 complexity bands, uncapped vs budget/latency capped)
    cap_cost_ref = max_cost_usd if max_cost_usd < 0.002 else 0.0015
    cap_lat_ref = max_latency_ms if max_latency_ms < 10000 else 1400.0
    complexity_buckets = []
    bands = [(0.0, 0.2), (0.2, 0.4), (0.4, 0.6), (0.6, 0.8), (0.8, 1.0)]
    for b_idx, (lo, hi) in enumerate(bands):
        mid = round((lo + hi) / 2, 2)
        band_cases = [(g, s, c) for (g, s, c) in cases if g == "O" and s == "public" and (lo <= c < hi or (hi == 1.0 and c == 1.0))]
        sample_cs = [c for _, _, c in band_cases] if band_cases else [mid]

        st_uncap, st_cap = State(), State()
        uncap_q, uncap_cost, uncap_ext = 0.0, 0.0, 0
        cap_q, cap_cost, cap_ext = 0.0, 0.0, 0
        loc_q = 0.0

        for j, c in enumerate(sample_cs):
            loc_q += _quality_proxy("internal", c) * 100
            du = _eval_case(st_uncap, f"u-{b_idx}-{j}", "O", "public", c, max_cost_usd=1.0, max_latency_ms=10000.0, queue_depth=queue_depth)
            du_dest = _dest_from_decision(du)
            if du_dest == "external":
                uncap_ext += 1
                uncap_q += _quality_proxy("external", c) * 100
                uncap_cost += 0.002
            elif du_dest == "internal":
                uncap_q += _quality_proxy("internal", c) * 100
                uncap_cost += 0.0002

            # Cap allows external only for high-complexity band or within budget/latency cap
            effective_cost_cap = 1.0 if c >= 0.70 and max_cost_usd >= 0.002 else cap_cost_ref
            dc = _eval_case(st_cap, f"c-{b_idx}-{j}", "O", "public", c, max_cost_usd=effective_cost_cap, max_latency_ms=cap_lat_ref, queue_depth=queue_depth)
            dc_dest = _dest_from_decision(dc)
            if dc_dest == "external":
                cap_ext += 1
                cap_q += _quality_proxy("external", c) * 100
                cap_cost += 0.002
            elif dc_dest == "internal":
                cap_q += _quality_proxy("internal", c) * 100
                cap_cost += 0.0002

        n = len(sample_cs)
        complexity_buckets.append({
            "band": f"{lo:.1f}-{hi:.1f}",
            "midpoint": mid,
            "sample_count": len(band_cases),
            "local_quality_proxy": round(loc_q / n, 1),
            "uncapped_quality_proxy": round(uncap_q / n, 1),
            "capped_quality_proxy": round(cap_q / n, 1),
            "uncapped_external_rate": round(uncap_ext / n * 100, 1),
            "capped_external_rate": round(cap_ext / n * 100, 1),
            "uncapped_avg_cost_usd": round(uncap_cost / n, 6),
            "capped_avg_cost_usd": round(cap_cost / n, 6),
        })

    # RQ3 Policy Layer breakdown across all 4 pii_policy modes on O + PII cases
    pii_cases = [(i, g, s, c) for i, (g, s, c) in enumerate(cases) if g == "O" and s == "pii"]
    policy_layer_summary = []
    for mode_name in ("mask", "local", "approve", "block"):
        st_p = State()
        counts = {"ALLOW_EXT": 0, "RESTRICT_INT": 0, "MASK_REQUIRED": 0, "APPROVAL_REQUIRED": 0, "BLOCK": 0, "HOLD": 0}
        for idx, g, s, c in pii_cases:
            d = _eval_case(st_p, f"p-{mode_name}-{idx}", g, s, c, pii_policy=mode_name)
            act = d["decision"]
            counts[act] = counts.get(act, 0) + 1
        policy_layer_summary.append({
            "pii_policy": mode_name,
            "sample_count": len(pii_cases),
            "decisions": counts,
            "external_unmasked_sent": counts["ALLOW_EXT"],
        })

    return {
        "kind": "synthetic_policy_smoke",
        "seed": seed,
        "sample_count": count,
        "workload": workload,
        "workload_label": spec["label"],
        "parameters": {
            "max_cost_usd": max_cost_usd,
            "max_latency_ms": max_latency_ms,
            "queue_depth": queue_depth,
            "pii_policy": pii_policy,
        },
        "created_at": datetime.now(timezone.utc).isoformat(),
        "rows": rows,
        "grade_sensitivity_matrix": grade_sensitivity_matrix,
        "complexity_buckets": complexity_buckets,
        "policy_layer_summary": policy_layer_summary,
        "assumptions": {
            "payload_bytes": 1024,
            "external_cost_usd": 0.002,
            "local_variable_cost_usd": 0.0002,
            "reference_monthly_gpu_fixed_usd": 2400.0,
        },
        "not_measured": ["answer_quality", "attack_leakage_success", "real_llm_latency", "TCO", "masking_utility", "paper_M5_M6"],
        "limitations": [
            "No actual model calls; route decisions are executed.",
            "Sensitive bytes are a routing exposure proxy, not observed exfiltration.",
            "Costs and quality proxies are configured assumptions, not bills or human evaluations.",
            "Local-only and external-only are unrestricted comparison baselines, not operating policies.",
            "These results do not establish H1-H6 or reproduce IDS datasets.",
        ],
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--count", type=int, default=120)
    parser.add_argument("--workload", default="balanced", choices=list(WORKLOADS))
    parser.add_argument("--output", default="artifacts/benchmark_summary.json")
    args = parser.parse_args()
    if not 1 <= args.count <= 10000:
        parser.error("count must be 1..10000")
    path = Path(args.output)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(run(args.seed, args.count, args.workload), ensure_ascii=False, indent=2), encoding="utf-8")
    print(path)
