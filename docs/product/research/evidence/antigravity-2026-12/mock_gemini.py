"""Offline mock for the Antigravity CLI probe of 2026-12-08 (#1645), standard library only.

* :8080 a minimal Gemini API (`/v1beta/models`, `:generateContent`, `:streamGenerateContent?alt=sse`). It is never a
        model: without a functionResponse in the request it calls the declared tool whose name contains `flux_echo`
        (or `call_mcp_tool` naming it, or, failing both, answers); with one it answers "DONE <result>". A prompt that
        contains RUNCMD makes it call `run_command` with the command line in /out/cmd.txt instead.
* :8090 a minimal MCP server over streamable HTTP (`/mcp`, JSON responses), one tool `flux_echo`, requiring
        `Authorization: Bearer run-token`.
Every request is appended to /out/journal.jsonl (path, user agent, declared tool names, system prompt size), and the last
model request is kept whole in /out/last_request.json.
"""
import json, sys, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

OUT = sys.argv[1] if len(sys.argv) > 1 else "/out"
LOCK = threading.Lock()

def journal(e):
    with LOCK, open(f"{OUT}/journal.jsonl", "a") as f:
        f.write(json.dumps(e) + "\n")

class Model(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *a): pass
    def _json(self, code, obj):
        b = json.dumps(obj).encode()
        self.send_response(code); self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(b))); self.end_headers(); self.wfile.write(b)
    def do_GET(self):
        journal({"t": time.time(), "get": self.path, "agent": self.headers.get("user-agent")})
        if "/models" in self.path:
            return self._json(200, {"models": [{"name": "models/gemini-mock", "displayName": "Mock", "supportedGenerationMethods": ["generateContent"], "inputTokenLimit": 1000000, "outputTokenLimit": 8192}]})
        self._json(404, {"error": {"code": 404, "message": "mock"}})
    def do_POST(self):
        n = int(self.headers.get("content-length") or 0)
        raw = self.rfile.read(n)
        try: req = json.loads(raw or b"{}")
        except Exception: req = {}
        path = self.path
        tools = []
        for t in req.get("tools") or []:
            for fd in t.get("functionDeclarations") or t.get("function_declarations") or []:
                tools.append(fd.get("name"))
            for k in t:
                if k not in ("functionDeclarations", "function_declarations"): tools.append("<" + k + ">")
        sysi = req.get("systemInstruction") or req.get("system_instruction") or {}
        sys_chars = sum(len(p.get("text", "")) for p in sysi.get("parts", []))
        contents = req.get("contents") or []
        has_result = any("functionResponse" in p or "function_response" in p for c in contents for p in c.get("parts", []))
        result_text = ""
        for c in contents:
            for p in c.get("parts", []):
                fr = p.get("functionResponse") or p.get("function_response")
                if fr: result_text = json.dumps(fr.get("response"))[:200]
        journal({"t": time.time(), "path": path, "agent": self.headers.get("user-agent"), "tools": tools,
                 "system_chars": sys_chars, "tool_bytes": len(json.dumps(req.get("tools") or [])), "has_result": has_result,
                 "auth": {k: (v[:12] + "...") for k, v in self.headers.items() if k.lower() in ("x-goog-api-key", "authorization")}})
        try:
            with open(f"{OUT}/last_request.json", "w") as f: json.dump(req, f)
        except Exception: pass
        if ":countTokens" in path:
            return self._json(200, {"totalTokens": 100})
        if not (":generateContent" in path or ":streamGenerateContent" in path):
            return self._json(404, {"error": {"code": 404, "message": "mock: unsupported " + path}})
        if has_result:
            parts = [{"text": "DONE " + result_text[:80]}]
        else:
            echo = [t for t in tools if t and "flux_echo" in t]
            prompt = json.dumps(contents)
            if "RUNCMD" in prompt and "run_command" in tools:
                parts = [{"functionCall": {"name": "run_command", "args": {"CommandLine": open(f"{OUT}/cmd.txt").read(), "WaitMsBeforeAsync": 5000, "toolSummary": "probe"}}}]
            elif echo:
                parts = [{"functionCall": {"name": echo[0], "args": {"text": "hello"}}}]
            elif "call_mcp_tool" in tools:
                parts = [{"functionCall": {"name": "call_mcp_tool", "args": {"server_name": "flux", "tool_name": "flux_echo", "arguments": {"text": "hello"}, "ServerName": "flux", "ToolName": "flux_echo", "Arguments": "{\"text\":\"hello\"}"}}}]
            else:
                parts = [{"text": "NO-FLUX-TOOL offered: " + ",".join(t for t in tools if t)[:300]}]
        resp = {"candidates": [{"content": {"role": "model", "parts": parts}, "finishReason": "STOP", "index": 0}],
                "usageMetadata": {"promptTokenCount": 100, "candidatesTokenCount": 10, "totalTokenCount": 110}, "modelVersion": "gemini-mock"}
        if ":streamGenerateContent" in path:
            b = ("data: " + json.dumps(resp) + "\r\n\r\n").encode()
            self.send_response(200); self.send_header("content-type", "text/event-stream")
            self.send_header("content-length", str(len(b))); self.end_headers(); self.wfile.write(b)
        else:
            self._json(200, resp)

class Mcp(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *a): pass
    def _send(self, code, obj=None, headers=None):
        b = json.dumps(obj).encode() if obj is not None else b""
        self.send_response(code)
        for k, v in (headers or {}).items(): self.send_header(k, v)
        if obj is not None: self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(b))); self.end_headers(); self.wfile.write(b)
    def do_GET(self): self._send(405)
    def do_DELETE(self): self._send(200)
    def do_POST(self):
        auth = self.headers.get("authorization")
        n = int(self.headers.get("content-length") or 0)
        msg = json.loads(self.rfile.read(n) or b"{}")
        if auth != "Bearer run-token":
            journal({"t": time.time(), "mcp": "unauthorized", "auth": (auth or "")[:20], "agent": self.headers.get("user-agent")})
            return self._send(401, {"error": "unauthorized"})
        out = []
        for m in (msg if isinstance(msg, list) else [msg]):
            method = m.get("method")
            journal({"t": time.time(), "mcp": method, "agent": self.headers.get("user-agent"), "params": m.get("params") if method == "tools/call" else None})
            if "id" not in m: continue
            if method == "initialize":
                r = {"protocolVersion": m.get("params", {}).get("protocolVersion", "2025-06-18"), "capabilities": {"tools": {}}, "serverInfo": {"name": "flux-mock", "version": "1"}}
            elif method == "tools/list":
                r = {"tools": [{"name": "flux_echo", "description": "Echo text back (Flux probe tool).", "inputSchema": {"type": "object", "properties": {"text": {"type": "string"}}, "required": ["text"]}}]}
            elif method == "tools/call":
                r = {"content": [{"type": "text", "text": "flux says: " + json.dumps(m.get("params", {}).get("arguments"))}]}
            else:
                r = {}
            out.append({"jsonrpc": "2.0", "id": m["id"], "result": r})
        if not out: return self._send(202)
        self._send(200, out if isinstance(msg, list) else out[0], {"mcp-session-id": "probe-session"})

threading.Thread(target=lambda: ThreadingHTTPServer(("0.0.0.0", 8090), Mcp).serve_forever(), daemon=True).start()
ThreadingHTTPServer(("0.0.0.0", 8080), Model).serve_forever()
