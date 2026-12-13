#!/usr/bin/env python3
"""Combined gallery server: static files + same-origin /v1 API proxy.

Serves the repo root (gallery + forge) on one port and forwards /v1/* to the
llm-center upstream, so the forge page can use base http://localhost:PORT/v1
with no CORS and no relay toggle (the relay checkbox is force-hidden upstream).

  python3 gallery-server.py                       # upstream = https://llm-center.modelbest.co
  RELAY_UPSTREAM=https://127.0.0.1:18864 RELAY_INSECURE=1 python3 gallery-server.py
  PORT=8099 BIND=0.0.0.0 python3 gallery-server.py

No API key is stored: the browser's Authorization header is forwarded verbatim.
"""
import base64
import json
import os
import re
import ssl
import sys
import urllib.request
import urllib.error
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.abspath(__file__))

UPSTREAM = os.environ.get("RELAY_UPSTREAM", "https://llm-center.modelbest.co").rstrip("/")
PORT = int(os.environ.get("PORT", "8099"))
BIND = os.environ.get("BIND", "0.0.0.0")
TIMEOUT = int(os.environ.get("RELAY_TIMEOUT", "600"))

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
       "content-length", "content-encoding", "origin", "accept-encoding"}

# Image models that the gateway routes by root name but never lists in /v1/models.
IMAGE_MODELS = [x for x in os.environ.get("GALLERY_IMAGE_MODELS",
                 "gpt-image-2.5-sunburst,gpt-image-2.5-flare").split(",") if x]

# The upstream's hosted retrieval service (gallery search), proxied same-origin
# because it 403s foreign browser origins.
RETRIEVAL_UPSTREAM = os.environ.get("RETRIEVAL_UPSTREAM",
                                    "https://topconf-paper-figure-gallery.cn").rstrip("/")
RETRIEVAL_BASE_REMOTE = (RETRIEVAL_UPSTREAM + "/api/retrieval/v1").encode()
RETRIEVAL_BASE_LOCAL = b"/api/retrieval/v1"

# Served-content rewrites for forge module files (disk files stay untouched).
# step3-reference-models.mjs gates the 出图模型 dropdown on an exact-host
# whitelist; allow the local same-origin proxy base as an OpenAI-compatible
# endpoint so gpt-image-2.5-* become selectable through the local provider.
MODULE_REWRITES = {
    "/forge/step3-reference-models.mjs": [
        (b"oai: {hosts:['api.openai.com'],models:new Set(openai)},",
         b"oai: {hosts:['api.openai.com','localhost','127.0.0.1'],models:new Set(openai)},"),
        (b"return url.protocol==='https:'&&!url.port&&!url.username&&!url.password&&policy.hosts.includes(url.hostname);",
         b"return (url.protocol==='https:'&&!url.port&&!url.username&&!url.password"
         b"||(url.protocol==='http:'&&(url.hostname==='localhost'||url.hostname==='127.0.0.1')))"
         b"&&!url.username&&!url.password&&policy.hosts.includes(url.hostname);"),
    ],
}


class Handler(SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def _is_api(self):
        return self.path.startswith("/v1/") or self.path == "/v1"

    def _is_local_api(self):
        return self.path.split("?")[0].startswith("/api/") or self.path.split("?")[0] == "/api"

    def _cors(self):
        for k, v in CORS.items():
            self.send_header(k, v)

    def _json(self, status, obj, extra=None):
        data = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(status)
        self._cors()
        if extra:
            for k, v in extra.items():
                self.send_header(k, v)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_OPTIONS(self):
        if self._is_api() or self._is_local_api():
            self.send_response(204)
            self._cors()
            self.send_header("Content-Length", "0")
            self.end_headers()
        else:
            self.send_error(405)

    # ------------------------------------------------------------------
    # /api/* — pipeline API: human picks reference figures in the forge UI,
    # exports their ids, and any external model/agent drives drafting from
    # there (e.g. writing the figure prompt from project source code instead
    # of PDF extraction). The llm-center key arrives per request in the
    # Authorization header and is forwarded verbatim, never stored.
    # ------------------------------------------------------------------
    FIGURES = None  # lazy {id: record} from forge/data/figures.json

    @classmethod
    def figures(cls):
        if cls.FIGURES is None:
            try:
                with open(os.path.join(ROOT, "forge", "data", "figures.json"),
                          encoding="utf-8") as f:
                    cls.FIGURES = {fr["id"]: fr for fr in json.load(f)}
            except Exception:
                cls.FIGURES = {}
        return cls.FIGURES

    SIZE_TABLE = {  # gpt-image-2/2.5 verified sizes (mirrors aspect-ratio.mjs)
        ("16:9", "1K"): "1280x720", ("16:9", "2K"): "2048x1152", ("16:9", "4K"): "3840x2160",
        ("3:2", "1K"): "1152x768", ("3:2", "2K"): "2304x1536", ("3:2", "4K"): "3456x2304",
        ("4:3", "1K"): "1024x768", ("4:3", "2K"): "2048x1536", ("4:3", "4K"): "3200x2400",
        ("1:1", "1K"): "1024x1024", ("1:1", "2K"): "2048x2048", ("1:1", "4K"): "2816x2816",
    }
    # The upstream's 2K/4K channels ignore response_format and return a CDN url
    # that neither this server nor the browser can fetch (verified 2026-12-09);
    # only 1K sizes return inline b64. /api/draft falls back to 1K accordingly.
    SIZE_1K = {"16:9": "1280x720", "3:2": "1152x768", "4:3": "1024x768", "1:1": "1024x1024"}

    def _api_refs_record(self, rid, origin):
        fr = self.figures().get(rid)
        if not fr:
            return None
        rec = {k: fr.get(k) for k in ("id", "title", "venue", "year", "pattern", "paper", "image")}
        rec["urls"] = {
            "static": (origin + "/" + fr["image"].lstrip("/")) if fr.get("image") else None,
            "api": origin + "/api/refs/" + rid,
        }
        return rec

    @staticmethod
    def _upstream_request(path, body, ctype, key):
        req = urllib.request.Request(UPSTREAM + path, data=body, method="POST")
        if ctype:
            req.add_header("Content-Type", ctype)
        if key:
            req.add_header("Authorization", key)
        return req

    def _handle_local_api(self):
        path, _, query = self.path.partition("?")
        params = {}
        for kv in query.split("&"):
            if "=" in kv:
                k, _, v = kv.partition("=")
                params[k] = v
        origin = "http://" + (self.headers.get("Host") or "localhost:%d" % PORT)

        if path == "/api/help" and self.command == "GET":
            return self._json(200, {
                "endpoints": {
                    "GET /api/help": "this listing",
                    "GET /api/refs/{id}": "one gallery figure's metadata + image URLs",
                    "POST /api/refs": '{"ids":["icml2025-1463",...]} -> metadata for many',
                    "POST /api/draft": "generate a figure draft; see fields below",
                    "GET /api/key": "server-provided key for the local browser session "
                                   "(loopback-only, no CORS; needs GALLERY_API_KEY env)",
                },
                "draft": {
                    "auth": "Authorization: Bearer <llm-center key> (forwarded, never stored)",
                    "body": {
                        "prompt": "required. figure prompt, written by you / your model",
                        "refIds": "optional, <=10 gallery figure ids from the forge UI "
                                  "(served as style references via /v1/images/edits)",
                        "refImages": "optional, [{name, b64}] raw base64 images instead of refIds",
                        "model": "optional, default gpt-image-2.5-sunburst",
                        "size": "optional explicit size like 2048x1152",
                        "ratio": "optional 16:9|3:2|4:3|1:1 (used with resolution)",
                        "resolution": "optional 1K|2K|4K",
                        "n": "optional, default 1",
                    },
                    "query": {"format": "binary returns raw PNG bytes; default JSON"},
                },
            })

        if path.startswith("/api/refs/") and self.command == "GET":
            rid = path[len("/api/refs/"):]
            rec = self._api_refs_record(rid, origin)
            if not rec:
                return self._json(404, {"error": "unknown figure id: %s" % rid})
            return self._json(200, rec)

        if path == "/api/refs" and self.command == "POST":
            try:
                payload = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
            except Exception:
                return self._json(400, {"error": "body must be JSON"})
            ids = payload.get("ids") or []
            refs, missing = [], []
            for rid in ids:
                rec = self._api_refs_record(str(rid), origin)
                (refs if rec else missing).append(rec or rid)
            return self._json(200, {"refs": refs, "missing": missing})

        if path.startswith("/api/retrieval/"):
            # The newer upstream build moved gallery search to its hosted
            # service, which 403s foreign browser origins. The server can reach
            # it directly (no Origin header), so proxy it same-origin; the
            # served page's RetrievalClient base is rewritten to this route.
            blen = int(self.headers.get("Content-Length") or 0)
            body_raw = self.rfile.read(blen) if blen else None
            req = urllib.request.Request(RETRIEVAL_UPSTREAM + path, data=body_raw,
                                         method=self.command)
            if body_raw or self.command == "POST":
                req.add_header("Content-Type",
                               self.headers.get("Content-Type") or "application/json")
            try:
                with urllib.request.urlopen(req, timeout=TIMEOUT, context=ssl.create_default_context()) as resp:
                    status, rdata, rh = resp.status, resp.read(), resp.headers
            except urllib.error.HTTPError as e:
                status, rdata, rh = e.code, e.read(), e.headers
            except Exception as e:
                return self._json(502, {"error": "retrieval upstream unreachable: %s" % e})
            self.send_response(status)
            self._cors()
            for k, v in (rh or {}).items():
                if k.lower() not in HOP and not k.lower().startswith("access-control"):
                    self.send_header(k, v)
            self.send_header("Content-Length", str(len(rdata)))
            self.end_headers()
            self.wfile.write(rdata)
            return

        if path == "/api/key" and self.command == "GET":
            # Server-provided key for the local browser session (like start-claude.sh
            # puts the key in the env). Served ONLY to loopback-named origins and
            # WITHOUT CORS headers, so other websites cannot read it through the
            # visitor's browser; key lives in the GALLERY_API_KEY env var only.
            key = os.environ.get("GALLERY_API_KEY", "")
            host = (self.headers.get("Host") or "").split(":")[0].strip("[]").lower()
            if not key:
                return self._json(404, {"error": "no key configured "
                                                 "(start the server with GALLERY_API_KEY)"})
            if host not in ("localhost", "127.0.0.1", "::1"):
                return self._json(403, {"error": "key endpoint is loopback-only; "
                                                  "open the page via http://localhost:%d" % PORT})
            data = json.dumps({"key": key}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return

        if path == "/api/draft" and self.command == "POST":
            return self._api_draft(origin, params)

        return self._json(404, {"error": "unknown API path: %s" % path})

    def _api_draft(self, origin, params):
        try:
            body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
            payload = json.loads(body or b"{}")
        except Exception:
            return self._json(400, {"error": "body must be JSON"})
        prompt = str(payload.get("prompt") or "").strip()
        if not prompt:
            return self._json(400, {"error": "field 'prompt' is required"})
        key = self.headers.get("Authorization") or ""
        if not key.startswith("Bearer "):
            return self._json(401, {"error": "Authorization: Bearer <llm-center key> required"})

        model = str(payload.get("model") or IMAGE_MODELS[0] or "gpt-image-2.5-sunburst")
        ratio = str(payload.get("ratio") or "")
        size = payload.get("size")
        if not size:
            size = self.SIZE_TABLE.get((ratio or "16:9",
                                        str(payload.get("resolution") or "2K")))
        size = str(size or "1280x720")
        n = int(payload.get("n") or 1)
        strict = bool(payload.get("strict_size"))

        ref_ids = payload.get("refIds") or []
        ref_images = payload.get("refImages") or []
        files = []
        refs_used, missing = [], []
        if ref_ids:
            figs = self.figures()
            for rid in ref_ids:
                fr = figs.get(str(rid))
                if not fr:
                    missing.append(str(rid)); continue
                ipath = os.path.join(ROOT, fr["image"].lstrip("/"))
                try:
                    with open(ipath, "rb") as f:
                        content = f.read()
                except OSError:
                    missing.append(str(rid)); continue
                ext = fr["image"].rsplit(".", 1)[-1].lower()
                files.append(("image[]", "%s.%s" % (fr["id"], ext), content,
                              "image/jpeg" if ext in ("jpg", "jpeg") else "image/png"))
                refs_used.append(str(rid))
        for i, im in enumerate(ref_images[: max(0, 10 - len(files))]):
            try:
                content = base64.b64decode(re.sub(r"^data:[^,]+,", "", str(im.get("b64") or "")))
            except Exception:
                return self._json(400, {"error": "refImages[%d].b64 is not valid base64" % i})
            if not content:
                return self._json(400, {"error": "refImages[%d].b64 is empty" % i})
            files.append(("image[]", str(im.get("name") or "reference-%d.png" % (i + 1)),
                         content, str(im.get("mime") or "image/png")))
        if missing:
            return self._json(400, {"error": "unknown figure ids: %s" % ", ".join(missing),
                                    "missing": missing})
        if len(files) > 10:
            return self._json(400, {"error": "at most 10 reference images"})

        fields = {"model": model, "prompt": prompt, "n": n, "response_format": "b64_json"}
        fields["size"] = size

        def send_once():
            if files:
                bnd = "----galleryapi" + os.urandom(8).hex()
                parts = []
                for k, v in fields.items():
                    parts.append(("--%s\r\nContent-Disposition: form-data; name=\"%s\"\r\n\r\n%s\r\n"
                                 % (bnd, k, v)).encode())
                for name, fn, content, ctype in files:
                    parts.append(("--%s\r\nContent-Disposition: form-data; name=\"%s\"; filename=\"%s\"\r\n"
                                  "Content-Type: %s\r\n\r\n" % (bnd, name, fn, ctype)).encode()
                                 + content + b"\r\n")
                parts.append(("--%s--\r\n" % bnd).encode())
                return (b"".join(parts), "multipart/form-data; boundary=%s" % bnd,
                        "/v1/images/edits")
            return (json.dumps(fields).encode(), "application/json", "/v1/images/generations")

        def upstream_call():
            body, ctype, path = send_once()
            req = self._upstream_request(path, body, ctype, key)
            try:
                with urllib.request.urlopen(req, timeout=TIMEOUT, context=CTX) as resp:
                    return resp.status, resp.read()
            except urllib.error.HTTPError as e:
                return e.code, e.read()

        status, data = upstream_call()
        if status != 200:
            return self._json(status, {"error": "upstream error",
                                       "upstream": data.decode("utf-8", "replace")[:4000]})
        try:
            out = json.loads(data)
        except Exception:
            return self._json(502, {"error": "upstream returned non-JSON",
                                     "upstream": data[:500].decode("utf-8", "replace")})

        # 2K/4K channels return a CDN url only. Unless the caller insisted on
        # the exact size, retry once at 1K (the only size family that returns
        # inline image data) and say so.
        warning = None
        first = (out.get("data") or [{}])[0]
        if not first.get("b64_json") and first.get("url") and not strict and size not in self.SIZE_1K.values():
            ratio_key = ratio if ratio in self.SIZE_1K else None
            if not ratio_key:
                try:
                    w, h = (int(x) for x in size.lower().split("x"))
                    aspect = w / float(h)
                    def _asp(r):
                        a, b = map(int, self.SIZE_1K[r].split("x"))
                        return a / float(b)
                    ratio_key = min(self.SIZE_1K, key=lambda r: abs(_asp(r) - aspect))
                except Exception:
                    ratio_key = "16:9"
            fields["size"] = self.SIZE_1K[ratio_key]
            status, data = upstream_call()
            if status != 200:
                return self._json(status, {"error": "upstream error (1K fallback)",
                                           "upstream": data.decode("utf-8", "replace")[:4000]})
            try:
                out = json.loads(data)
            except Exception:
                return self._json(502, {"error": "upstream returned non-JSON (1K fallback)"})
            warning = ("upstream 2K/4K channels return a CDN url only (unreachable from this "
                       "network); retried at 1K (%s), which returns inline image data. "
                       "Pass strict_size=true to disable the fallback." % fields["size"])

        if params.get("format") == "binary":
            try:
                png = base64.b64decode(out["data"][0]["b64_json"])
            except Exception:
                return self._json(502, {"error": "upstream response has no b64_json",
                                         "upstream": data.decode("utf-8", "replace")[:2000]})
            mime = (out["data"][0].get("mime_type") or "image/png")
            self.send_response(200)
            self._cors()
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(len(png)))
            self.end_headers()
            self.wfile.write(png)
            return
        out["refs_used"] = refs_used
        out["request"] = {"model": model, "size": fields["size"], "requested_size": size,
                          "n": n, "ref_count": len(files)}
        if warning:
            out["warning"] = warning
        return self._json(200, out)

    def _api_forward(self):
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else None
        # Image generations/edits return a CDN url by default; this server has no
        # route to that CDN, and the browser shouldn't depend on it either. Ask the
        # upstream for inline b64_json instead (forge reads data[0].b64_json
        # directly; forge's reference-image flow posts multipart to /images/edits).
        if body and self.command == "POST":
            ctype = self.headers.get("Content-Type") or ""
            path = self.path.split("?")[0].rstrip("/")
            if (path.endswith("/images/generations")
                    and ctype.startswith("application/json")):
                try:
                    payload = json.loads(body)
                    if isinstance(payload, dict) and "response_format" not in payload:
                        payload["response_format"] = "b64_json"
                        body = json.dumps(payload).encode()
                        self.headers["Content-Length"] = str(len(body))
                except Exception:
                    pass  # not JSON we understand — forward untouched
            elif path.endswith("/images/edits") and ctype.startswith("multipart/form-data"):
                new = self._multipart_add(body, ctype, "response_format", "b64_json")
                if new is not None:
                    body = new
                    self.headers["Content-Length"] = str(len(body))
        req = urllib.request.Request(UPSTREAM + self.path, data=body,
                                     method=self.command)
        for k, v in self.headers.items():
            if k.lower() not in HOP:
                req.add_header(k, v)
        try:
            with urllib.request.urlopen(req, timeout=TIMEOUT, context=CTX) as resp:
                status, reason, headers, data = resp.status, resp.reason, resp.headers, resp.read()
        except urllib.error.HTTPError as e:
            status, reason, headers, data = e.code, e.reason, e.headers, e.read()
        except Exception as e:
            msg = f'proxy upstream error: {e}'.encode()
            self.send_response(502)
            self._cors()
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(msg)))
            self.end_headers()
            self.wfile.write(msg)
            return
        # The gateway's /v1/models returns opaque deployment ids (e.g. GPT_lpx2wt)
        # but each entry carries the common root name in `root`/`modelName`
        # (e.g. gpt-6.3-astra) — and root names route. Rewrite ids to the common
        # names (deduped) so the forge dropdown reads like a model list; the raw
        # deployment id is kept in `deployment_id`. Image models never appear in
        # the list, so append the known-working ones (stops the "not in your live
        # list" warning).
        if (self.command == "GET" and status == 200
                and self.path.split("?")[0].rstrip("/").endswith("/models")
                and "json" in ((headers or {}).get("Content-Type") or "")):
            try:
                d = json.loads(data)
                seen, out_data = set(), []
                for m in d.get("data", []):
                    mid = m.get("id") or ""
                    root = m.get("root") or m.get("modelName") or ""
                    if root and root != mid:
                        if root in seen:
                            continue  # another deployment of the same model
                        seen.add(root)
                        m = dict(m)
                        m["deployment_id"] = mid
                        m["id"] = root
                    elif mid:
                        seen.add(mid)
                    if m:
                        out_data.append(m)
                add = [x for x in IMAGE_MODELS if x not in seen]
                out_data += [{"id": x, "object": "model", "owned_by": "llm-center"} for x in add]
                if out_data:
                    d["data"] = out_data
                    data = json.dumps(d).encode()
            except Exception:
                pass  # leave the upstream payload untouched
        self.send_response(status)
        self._cors()
        for k, v in (headers or {}).items():
            if k.lower() not in HOP and not k.lower().startswith("access-control"):
                self.send_header(k, v)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    @staticmethod
    def _multipart_add(body, ctype, name, value):
        """Append one form field to a multipart body before its closing delimiter."""
        m = re.search(r'boundary="?([^";]+)"?', ctype)
        if not m:
            return None
        bnd = m.group(1).encode()
        if b'name="' + name.encode() + b'"' in body:
            return None  # field already present
        closer = b"--" + bnd + b"--"
        idx = body.rfind(closer)
        if idx < 0:
            return None
        part = (b"--" + bnd + b"\r\n"
                b'Content-Disposition: form-data; name="' + name.encode() + b'"\r\n'
                b"\r\n" + value.encode() + b"\r\n")
        return body[:idx] + part + body[idx:]

    def _dispatch(self):
        if self._is_api():
            self._api_forward()
        else:
            super().do_GET()

    OVERLAY_TAG = b'<script src="./forge-overlay.js" defer></script>'

    @staticmethod
    def _rewrite_module(content, pairs):
        for old, new in pairs:
            content = content.replace(old, new)
        return content

    def _serve_rewritten(self, relpath, pairs):
        """Serve a repo file with our content rewrites applied (disk untouched)."""
        try:
            with open(os.path.join(ROOT, relpath.lstrip("/")), "rb") as f:
                content = f.read()
        except OSError:
            return False
        rewritten = self._rewrite_module(content, pairs)
        self.send_response(200)
        self.send_header("Content-Type", "text/javascript; charset=utf-8")
        self.send_header("Content-Length", str(len(rewritten)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(rewritten)
        return True

    def do_GET(self):
        if self.path.split("?")[0] == "/favicon.ico":
            self.send_response(204)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        for relpath, pairs in MODULE_REWRITES.items():
            if self.path.split("?")[0] == relpath:
                if self._serve_rewritten(relpath, pairs):
                    return
                break  # fall through to the static server
        if self._is_local_api():
            return self._handle_local_api()
        # Local extension: inject the overlay script into the forge page without
        # editing the workflow-locked index.html (checkbox inside the lightbox).
        if self.path.split('?')[0] in ('/forge/index.html', '/forge/'):
            try:
                with open(os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                       'forge', 'index.html'), 'rb') as f:
                    page = f.read()
                # Inject before the LAST </body>: an earlier one lives inside a
                # JS template string (line ~5963 export helper); injecting there
                # truncates the module script at its </script> and the app hangs.
                marker = b'</body>'
                i = page.rfind(marker)
                if self.OVERLAY_TAG not in page and i != -1:
                    page = page[:i] + self.OVERLAY_TAG + page[i:]
                # Rewrite the retrieval client's base to the same-origin proxy
                # (the hosted service 403s foreign browser origins).
                page = page.replace(RETRIEVAL_BASE_REMOTE, RETRIEVAL_BASE_LOCAL)
                # Relax the reference-image whitelist for the local proxy
                # provider: upstream requires api.openai.com + https + no port,
                # which excludes our http://localhost:8099/v1 base and empties
                # the 出图模型 dropdown.
                page = self._rewrite_module(page,
                                            MODULE_REWRITES.get(self.path.split("?")[0], []))
                self.send_response(200)
                self.send_header('Content-Type', 'text/html; charset=utf-8')
                self.send_header('Content-Length', str(len(page)))
                self.end_headers()
                self.wfile.write(page)
                return
            except OSError:
                pass  # fall through to the static file server
        self._dispatch()

    def do_POST(self):
        if self._is_local_api():
            return self._handle_local_api()
        if self._is_api():
            self._api_forward()
        else:
            self.send_error(405)

    def log_message(self, fmt, *args):
        sys.stderr.write("[gallery] %s %s\n" % (self.command, self.path))


if __name__ == "__main__":
    print(f"gallery+api on http://{BIND}:{PORT} (static: repo root, /v1 -> {UPSTREAM}, "
          f"insecure-tls={'yes' if os.environ.get('RELAY_INSECURE') else 'no'})", flush=True)
    ThreadingHTTPServer((BIND, PORT), Handler).serve_forever()
