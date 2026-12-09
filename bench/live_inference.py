"""Small paired inference experiment using only fixed synthetic prompts."""
import argparse
import json
from pathlib import Path
import time
from urllib.error import URLError

from sdpn_server.demo import request_for
from sdpn_server.inference import CASES, endpoint, infer
from sdpn_server.state import State


def measure(destination, prompt, expected):
    if not endpoint(destination):
        return {"status": "endpoint_unconfigured"}
    started = time.perf_counter()
    try:
        model, answer, tokens = infer(destination, prompt, timeout=30)
    except (URLError, OSError, ValueError, KeyError, IndexError, TypeError):
        return {"status": "inference_failed", "latency_ms": round((time.perf_counter()-started)*1000, 2)}
    return {"status": "completed", "model": model,
            "exact_match": answer.strip() == expected, "usage": tokens,
            "latency_ms": round((time.perf_counter()-started)*1000, 2)}


def run(include_external=False):
    rows = []
    for name, (prompt, expected) in CASES.items():
        body = request_for(name)
        decision = State().evaluate(body)
        proposal = {"int-ai-model": "int-ai", "ext-ai-model": "ext-ai"}.get(decision["target_model"])
        for policy, destination in (("local_only", "int-ai"), ("external_only", "ext-ai"), ("proposed", proposal)):
            row = {"policy": policy, "case": name, "destination": destination}
            if destination is None:
                row["status"] = "policy_no_call"
            elif destination == "ext-ai" and not include_external:
                row["status"] = "external_not_enabled"
            else:
                row.update(measure(destination, prompt, expected))
            rows.append(row)
    # Compare task-specific redaction of a fabricated PII marker against removing
    # the entire record. This fixture measures the masking trade-off locally.
    marker = "training-user@example.invalid"
    record = f"Training record: contact {marker}; room 17."
    instruction = " Reply with only the room number in that record, or UNKNOWN if absent."
    for policy, masked in (("mask_none", record), ("mask_contact", record.replace(marker, "[REDACTED]")),
                           ("mask_record", "[REDACTED RECORD]")):
        rows.append({"policy": policy, "case": "masking_fixture", "destination": "int-ai",
                     "synthetic_marker_present": marker in masked,
                     **measure("int-ai", masked + instruction, "17")})
    return {"kind": "paired_synthetic_inference", "cases": len(CASES), "rows": rows,
            "not_measured": ["attack leakage success", "general masking effectiveness", "provider bill", "TCO"],
            "scoring": "Trim whitespace and compare the exact reference answer. Blocking and missing endpoints are separate outcomes.",
            "limitations": "Small fixed fixture set, sequential calls, no warmup exclusion. External comparison opt-in."}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--include-external", action="store_true", help="Send the fixed synthetic fixtures to the configured external endpoint")
    parser.add_argument("--output", type=Path, default=Path("artifacts/live_benchmark.json"))
    args = parser.parse_args()
    result = run(args.include_external)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, indent=2), encoding="utf-8")
    print(args.output)
