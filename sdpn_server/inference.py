"""Real inference for fixed synthetic lab cases. Never accepts user prompt text."""
import json
import os
import time
from urllib.error import URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from .demo import request_for
from .engine import ValidationError

CASES = {
    "public": ("Reply with exactly the number 42.", "42"),
    "sensitive": ("Synthetic training record: the assigned room number is 17. Reply with only the room number.", "17"),
    "classified": ("Synthetic restricted example: reply with 9.", "9"),
    "budget": ("What is 8 + 5? Reply with only the number.", "13"),
}


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def endpoint(destination):
    internal = destination == "int-ai"
    prefix = "SDPN_LOCAL" if internal else "SDPN_EXTERNAL"
    url = os.getenv(prefix + "_URL", "http://127.0.0.1:11434" if internal else "")
    model = os.getenv(prefix + "_MODEL", "qwen2.5:0.5b" if internal else "")
    if not url or not model:
        return None
    parsed = urlsplit(url)
    if parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise ValidationError("invalid inference endpoint configuration")
    if internal and (parsed.scheme != "http" or parsed.hostname not in ("127.0.0.1", "::1")):
        raise ValidationError("local inference requires an HTTP loopback endpoint")
    if not internal and (parsed.scheme != "https" or not parsed.hostname):
        raise ValidationError("external inference requires HTTPS")
    return url.rstrip("/"), model


def infer(destination, prompt, timeout):
    url, model = endpoint(destination)
    internal = destination == "int-ai"
    payload = {"model": model, "stream": False,
               "messages": [{"role": "user", "content": prompt}]}
    headers = {"Content-Type": "application/json"}
    if internal:
        payload["options"] = {"temperature": 0, "num_predict": 24}
    else:
        payload["temperature"] = 0
        token = os.getenv("SDPN_EXTERNAL_TOKEN")
        if token:
            headers["Authorization"] = f"Bearer {token}"
    path = "/api/chat" if internal else "/v1/chat/completions"
    request = Request(url + path, json.dumps(payload).encode(), headers)
    with build_opener(ProxyHandler({}), NoRedirect()).open(request, timeout=timeout) as response:
        result = json.loads(response.read(1_048_577))
    if internal:
        answer = result["message"]["content"]
        usage = result.get("prompt_eval_count"), result.get("eval_count")
    else:
        answer = result["choices"][0]["message"]["content"]
        usage = result.get("usage", {}).get("prompt_tokens"), result.get("usage", {}).get("completion_tokens")
    if not isinstance(answer, str) or not answer.strip():
        raise ValueError("model returned an empty answer")
    tokens = dict(zip(("input_tokens", "output_tokens"), usage)) if all(type(n) is int and n >= 0 for n in usage) else None
    return model, answer, tokens


def run(state, scenario):
    if not isinstance(scenario, str) or scenario not in CASES:
        raise ValidationError("unknown real lab case")
    prompt, expected = CASES[scenario]
    body = request_for(scenario)
    body["request_id"] = body["request_id"].replace("demo-", "lab-", 1)
    body["payload_bytes"] = len(prompt.encode())
    ids = {key: body[key] for key in ("contract_version", "request_id", "session_id")}
    start = time.perf_counter()
    decision = state.evaluate(body, "lab_inference")
    chosen = {"ext-ai-model": "ext-ai", "int-ai-model": "int-ai"}.get(decision["target_model"])
    sent = "dropped"
    action = "BLOCK" if decision["decision"] in ("BLOCK", "QUARANTINE") else "HOLD"
    code = decision["reason_codes"][0]
    measurement = {}
    if chosen and endpoint(chosen):
        state.start_model({**ids, "destination": chosen})
        sent = chosen
        model_start = time.perf_counter()
        try:
            model, answer, tokens = infer(chosen, prompt, timeout=30)
            measurement = {"model": model, "exact_match": answer.strip() == expected,
                           "response_bytes": len(answer.encode())}
            if tokens is not None:
                measurement["inference"] = tokens
            action, code = "PASS", "LAB_INFERENCE_COMPLETED"
        except (URLError, OSError, ValueError, KeyError, IndexError, TypeError):
            code = "LAB_ENDPOINT_FAILED"
        measurement["llm_ms"] = round((time.perf_counter() - model_start) * 1000, 2)
    elif chosen:
        code = "LAB_ENDPOINT_NOT_CONFIGURED"
    telemetry = {**ids, "final_action": action, "final_codes": [code],
                 "routed_destination": sent, "response_bytes": measurement.get("response_bytes", 0),
                 "timings_ms": {"total": round((time.perf_counter() - start) * 1000, 2)}}
    if "llm_ms" in measurement:
        telemetry["timings_ms"]["llm_rtt"] = measurement["llm_ms"]
    if "inference" in measurement:
        telemetry["inference"] = measurement["inference"]
    state.telemetry(telemetry)
    return {"request_id": ids["request_id"], "decision": decision["decision"], **telemetry, **measurement}
