#!/usr/bin/env python3
"""CORS relay for the FigureForge gallery -> llm-center.modelbest.co.

Why: llm-center rejects browser cross-origin requests (OPTIONS preflight -> 403),
so forge/index.html cannot call it directly. Run this relay locally and point the
gallery's "使用中转" (relay) field at http://<this-host>:8788/v1.

  python3 modelbest-relay.py                     # upstream = https://llm-center.modelbest.co
  RELAY_UPSTREAM=https://127.0.0.1:18864 RELAY_INSECURE=1 python3 modelbest-relay.py
  PORT=8788 BIND=0.0.0.0 python3 modelbest-relay.py

No API key is stored here: the client's own Authorization header is forwarded
verbatim. Tested paths: GET /v1/models, POST /v1/images/generations (gpt-image-2,
gpt-image-2.5-sunburst, gpt-image-2.5-flare), POST /v1/chat/completions.
"""
import os
import ssl
import sys
import urllib.request
import urllib.error
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

UPSTREAM = os.environ.get("RELAY_UPSTREAM", "https://llm-center.modelbest.co").rstrip("/")
PORT = int(os.environ.get("PORT", "8788"))
BIND = os.environ.get("BIND", "0.0.0.0")
TIMEOUT = int(os.environ.get("RELAY_TIMEOUT", "600"))  # image generation can take minutes

CTX = ssl.create_default_context()
if os.environ.get("RELAY_INSECURE"):
    CTX.check_hostname = False
    CTX.verify_mode = ssl.CERT_NONE

CORS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Requested-With",
    "Access-Control-Max-Age": "86400",
}
HOP = {"connection", "keep-alive", "transfer-encoding", "te", "trailers",
       "proxy-authorization", "proxy-authenticate", "upgrade", "host",
       "content-length", "content-encoding"}


class Relay(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def _cors(self):
        for k, v in CORS.items():
            self.send_header(k, v)

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _forward(self):
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else None
        req = urllib.request.Request(UPSTREAM + self.path, data=body,
                                     method=self.command)
        for k, v in self.headers.items():
            if k.lower() not in HOP and k.lower() != "origin":
                req.add_header(k, v)
        try:
            with urllib.request.urlopen(req, timeout=TIMEOUT, context=CTX) as resp:
                status, reason, headers, data = resp.status, resp.reason, resp.headers, resp.read()
        except urllib.error.HTTPError as e:
            status, reason, headers, data = e.code, e.reason, e.headers, e.read()
        except Exception as e:  # upstream unreachable / timeout
            msg = f'relay upstream error: {e}'.encode()
            self.send_response(502)
            self._cors()
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(msg)))
            self.end_headers()
            self.wfile.write(msg)
            return
        self.send_response(status)
        self._cors()
        for k, v in (headers or {}).items():
            if k.lower() not in HOP and not k.lower().startswith("access-control"):
                self.send_header(k, v)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    do_GET = _forward
    do_POST = _forward
    do_PUT = _forward
    do_DELETE = _forward

    def log_message(self, fmt, *args):
        sys.stderr.write("[relay] %s %s\n" % (self.command, self.path))


if __name__ == "__main__":
    print(f"relay listening on http://{BIND}:{PORT} -> {UPSTREAM} "
          f"(insecure-tls={'yes' if os.environ.get('RELAY_INSECURE') else 'no'})", flush=True)
    ThreadingHTTPServer((BIND, PORT), Relay).serve_forever()
