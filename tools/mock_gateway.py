"""Send the integration contract over HTTP, with simulated model telemetry.

This is an API integration probe, not a real LLM gateway.
"""
import argparse
import json
import os
import time
from urllib.request import Request, urlopen
from sdpn_server.demo import request_for, SCENARIOS


def post(base, path, body, token):
    req=Request(base+path,data=json.dumps(body).encode(),headers={
        "Content-Type":"application/json","Authorization":"Bearer "+token})
    with urlopen(req,timeout=5) as r:return json.load(r)


if __name__=="__main__":
    p=argparse.ArgumentParser()
    p.add_argument("--url",default="http://127.0.0.1:8765")
    p.add_argument("--scenario",choices=SCENARIOS,default="public")
    args=p.parse_args()
    token=os.environ.get("SDPN_API_TOKEN","")
    if not token:p.error("set SDPN_API_TOKEN in both service and client environments")
    b=request_for(args.scenario);b["request_id"]="mock-gateway-"+b["request_id"]
    start=time.perf_counter();d=post(args.url,"/v1/decide",b,token)
    dest={"int-ai-model":"int-ai","ext-ai-model":"ext-ai"}.get(d["target_model"],"dropped")
    post(args.url,"/v1/telemetry",{"contract_version":"1.0","request_id":b["request_id"],
        "session_id":b["session_id"],"routed_destination":dest,
        "final_action":"PASS" if dest!="dropped" else "HOLD","final_codes":["MOCK_GATEWAY"],
        "response_bytes":0,"timings_ms":{"total":(time.perf_counter()-start)*1000}},token)
    print(json.dumps(d,ensure_ascii=False,indent=2))
    print("MOCK_GATEWAY: no real LLM call or firewall enforcement occurred.")
