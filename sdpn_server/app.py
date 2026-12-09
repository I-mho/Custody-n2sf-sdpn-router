"""Dependency-free development HTTP service. Use behind a TLS proxy in the lab."""
import argparse
import hmac
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Lock
from urllib.parse import urlparse, parse_qs

from .engine import ValidationError
from .state import State, ConflictError
from .demo import run as run_demo, run_custom as run_custom_demo, SCENARIOS
from .inference import run as run_inference
from bench.run_benchmark import run as run_benchmark

ROOT = Path(__file__).resolve().parent.parent
LIVE, DEMO = State(), State()
LAB = State()
LAB_ENABLED = os.getenv("SDPN_ENABLE_INFERENCE_LAB") == "1"
LAB_SLOT = Lock()
TOKEN = os.getenv("SDPN_API_TOKEN", "")
ADMIN_TOKENS = {name: os.getenv(f"SDPN_ADMIN_{name.upper()}_TOKEN", "") for name in ("alice", "bob")}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        # Do not log query strings, bearer credentials, request bodies or identifiers.
        pass

    def send_bytes(self, status, data, mime="application/json; charset=utf-8"):
        self.send_response(status)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'")
        self.end_headers()
        self.wfile.write(data)

    def reply(self, status, body):
        self.send_bytes(status, json.dumps(body, ensure_ascii=False, allow_nan=False).encode())

    def authorized(self, admin=False):
        supplied = self.headers.get("Authorization", "").removeprefix("Bearer ")
        if admin:
            return next((name for name, key in ADMIN_TOKENS.items() if key and hmac.compare_digest(supplied, key)), None)
        return bool(TOKEN and hmac.compare_digest(supplied, TOKEN))

    def source(self, query):
        mode = parse_qs(query).get("mode", ["simulation"])[0]
        if mode == "lab" and LAB_ENABLED:
            return LAB
        if mode not in ("simulation", "gateway"):
            raise ValidationError("invalid mode")
        if mode == "gateway" and not self.authorized():
            raise PermissionError("gateway API token required")
        return LIVE if mode == "gateway" else DEMO

    def do_GET(self):
        parsed = urlparse(self.path)
        try:
            if parsed.path == "/favicon.ico":
                return self.send_bytes(204, b"", "image/x-icon")
            if parsed.path in ("/", "/dashboard", "/app.js", "/style.css"):
                filename = {"/": "dashboard.html", "/dashboard": "dashboard.html", "/app.js": "app.js", "/style.css": "style.css"}[parsed.path]
                mime = {"html": "text/html", "js": "text/javascript", "css": "text/css"}[filename.split(".")[-1]]
                return self.send_bytes(200, (ROOT / "ui" / filename).read_bytes(), mime+"; charset=utf-8")
            if parsed.path == "/health":
                return self.reply(200, {"status": "ok", "version": "0.1.0", "gateway_api_enabled": bool(TOKEN), "storage": "volatile_memory"})
            if parsed.path == "/v1/lab/status":
                return self.reply(200, {"enabled": LAB_ENABLED})
            if parsed.path == "/v1/lab/benchmark" and LAB_ENABLED:
                path = ROOT / "artifacts" / "live_benchmark.json"
                if not path.is_file():
                    return self.reply(200, {"rows": [], "available": False})
                try:
                    report = json.loads(path.read_text(encoding="utf-8"))
                except (OSError, ValueError):
                    return self.reply(503, {"error": "could not read the inference experiment"})
                return self.reply(200, report)
            if parsed.path == "/v1/scenarios":
                return self.reply(200, [{"id": k, "label": v[0]} for k,v in SCENARIOS.items()])
            if parsed.path == "/v1/snapshot":
                return self.reply(200, self.source(parsed.query).snapshot())
            if parsed.path == "/events/stream":
                state = self.source(parsed.query)
                raw = self.headers.get("Last-Event-ID") or parse_qs(parsed.query).get("after", ["0"])[0]
                try:
                    cursor = int(raw)
                    if cursor < 0: raise ValueError()
                except ValueError:
                    raise ValidationError("invalid event cursor")
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Connection", "close")
                self.end_headers()
                self.close_connection = True
                while True:
                    with state.changed:
                        if cursor > state.sequence or (state.events and cursor < state.events[0]["id"]-1):
                            self.wfile.write(b"event: reset\ndata: {}\n\n")
                            cursor = state.sequence
                        batch = [e for e in state.events if e["id"] > cursor]
                        if not batch:
                            state.changed.wait(timeout=10)
                            batch = [e for e in state.events if e["id"] > cursor]
                    for event in batch:
                        packet = f'id: {event["id"]}\ndata: {json.dumps(event, ensure_ascii=False)}\n\n'
                        self.wfile.write(packet.encode())
                        cursor = event["id"]
                    self.wfile.write(b": heartbeat\n\n")
                    self.wfile.flush()
            else:
                self.reply(404, {"error": "not_found"})
        except PermissionError as e:
            self.reply(401, {"error": str(e)})
        except ValidationError as e:
            self.reply(400, {"error": str(e)})
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass

    def do_POST(self):
        try:
            origin = self.headers.get("Origin")
            if origin and urlparse(origin).netloc != self.headers.get("Host"):
                raise PermissionError("cross-origin write rejected")
            if self.headers.get("Content-Type", "").split(";")[0] != "application/json":
                raise ValidationError("application/json required")
            try:
                size = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                raise ValidationError("invalid content length")
            if not 1 <= size <= 65536:
                raise ValidationError("body size must be 1..65536 bytes")
            body = json.loads(self.rfile.read(size))
            if not isinstance(body, dict):
                raise ValidationError("JSON object required")
            path = urlparse(self.path).path
            if path == "/v1/demo":
                if body.get("scenario") == "custom":
                    return self.reply(200, run_custom_demo(DEMO, body))
                return self.reply(200, run_demo(DEMO, body.get("scenario", "public")))
            if path == "/v1/lab/run" and LAB_ENABLED:
                if not LAB_SLOT.acquire(blocking=False):
                    raise ConflictError("an inference run is already in progress")
                try:
                    return self.reply(200, run_inference(LAB, body.get("scenario")))
                finally:
                    LAB_SLOT.release()
            if path == "/v1/benchmark":
                return self.reply(200, run_benchmark(
                    seed=body.get("seed", 42),
                    count=body.get("count", 120),
                    workload=body.get("workload", "balanced"),
                    max_cost_usd=body.get("max_cost_usd", 1.0),
                    max_latency_ms=body.get("max_latency_ms", 10000.0),
                    queue_depth=body.get("queue_depth", 0),
                    pii_policy=body.get("pii_policy", "local"),
                ))
            if path == "/v1/demo/governance":
                # Simulation identities do not authorize ANY live governance change.
                actor = body.get("actor")
                if actor not in ("demo-alice", "demo-bob"):
                    raise ValidationError("unknown demo actor")
                return self.reply(200, DEMO.govern(body.get("operation"), actor))
            if path == "/v1/admin/gov":
                actor = self.authorized(admin=True)
                if not actor:
                    raise PermissionError("distinct configured administrator token required")
                return self.reply(200, LIVE.govern(body.get("operation"), actor))
            if path not in ("/v1/decide", "/v1/telemetry", "/v1/model-start"):
                return self.reply(404, {"error": "not_found"})
            if not self.authorized():
                raise PermissionError("configure SDPN_API_TOKEN and supply Bearer token")
            handler = {"/v1/decide": LIVE.evaluate, "/v1/telemetry": LIVE.telemetry,
                       "/v1/model-start": LIVE.start_model}[path]
            result = handler(body)
            self.reply(200, result)
        except (ValidationError, json.JSONDecodeError, UnicodeDecodeError) as e:
            self.reply(400, {"error": str(e)})
        except PermissionError as e:
            self.reply(401, {"error": str(e)})
        except ConflictError as e:
            self.reply(409, {"error": str(e)})
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    if args.host not in ("127.0.0.1", "localhost", "::1"):
        parser.error("development server is loopback-only; use an authenticated TLS reverse proxy for VM access")
    nonempty = [key for key in ADMIN_TOKENS.values() if key]
    if len(set(nonempty)) != len(nonempty) or (TOKEN and TOKEN in nonempty):
        parser.error("API and administrator tokens must be distinct")
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    server.daemon_threads = True
    print(f"SDPN draft: http://{args.host}:{args.port}/dashboard", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
