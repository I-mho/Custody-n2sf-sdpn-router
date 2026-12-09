"""Reproducible synthetic policy smoke benchmark, NOT paper reproduction."""
import argparse
import json
import random
from datetime import datetime, timezone
from pathlib import Path
from sdpn_server.demo import request_for
from sdpn_server.state import State


def run(seed=42, count=120):
    rng = random.Random(seed)
    cases = []
    for i in range(count):
        grade = rng.choices(["O", "S", "C"], [6, 3, 1])[0]
        sensitivity = rng.choice(["public", "public", "pii"])
        complexity = rng.random()
        cases.append((grade, sensitivity, complexity))
    rows = []
    for policy in ("external_only", "local_only", "proposed"):
        state = State()
        totals = {"external_requests": 0, "internal_requests": 0, "held_or_blocked": 0,
                  "sensitive_external_requests": 0, "sensitive_external_bytes": 0,
                  "estimated_external_api_cost_usd": 0.0, "estimated_local_variable_cost_usd": 0.0}
        for i, (grade, sensitivity, complexity) in enumerate(cases):
            if policy == "external_only":
                dest = "external"  # Deliberately unprotected experimental baseline.
            elif policy == "local_only":
                dest = "internal"
            else:
                b = request_for("public")
                b.update(request_id=f"bench-{i}", session_id=f"session-{i}", terminal_id=f"term-{i}")
                b["gateway_eval"]["aggregate_grade"] = grade
                b["routing_context"] = {"sensitivity": sensitivity, "complexity": complexity}
                d = state.evaluate(b, "simulation")
                dest = {"ext-ai-model": "external", "int-ai-model": "internal"}.get(d["target_model"], "none")
            if dest == "external":
                totals["external_requests"] += 1
                totals["estimated_external_api_cost_usd"] += .002
                if grade in ("S", "C") or sensitivity == "pii":
                    totals["sensitive_external_requests"] += 1
                    totals["sensitive_external_bytes"] += 1024
            elif dest == "internal":
                totals["internal_requests"] += 1
                totals["estimated_local_variable_cost_usd"] += .0002
            else:
                totals["held_or_blocked"] += 1
        rows.append({"policy": policy, **{k: round(v, 6) if isinstance(v, float) else v for k,v in totals.items()}})
    return {"kind": "synthetic_policy_smoke", "seed": seed, "sample_count": count,
            "created_at": datetime.now(timezone.utc).isoformat(), "rows": rows,
            "assumptions": {"payload_bytes": 1024, "external_cost_usd": .002, "local_variable_cost_usd": .0002},
            "not_measured": ["answer_quality", "attack_leakage_success", "real_llm_latency", "TCO", "masking_utility", "paper_M5_M6"],
            "limitations": ["No actual model calls; route decisions are executed.",
                "Sensitive bytes are a routing exposure proxy, not observed exfiltration.",
                "Costs are configured assumptions, not bills. Local-only is an unrestricted comparison baseline.",
                "These results do not establish H1-H6 or reproduce IDS datasets."]}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--count", type=int, default=120)
    parser.add_argument("--output", default="artifacts/benchmark_summary.json")
    args = parser.parse_args()
    if not 1 <= args.count <= 10000:
        parser.error("count must be 1..10000")
    path = Path(args.output)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(run(args.seed, args.count), ensure_ascii=False, indent=2), encoding="utf-8")
    print(path)
