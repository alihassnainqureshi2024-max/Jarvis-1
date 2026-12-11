"""
J.A.R.V.I.S. — backend server (Flask)

What it does
  * Serves the Jarvis website from the /public folder.
  * Keeps your API keys secret in a .env file. The browser never sees them.
  * /api/chat  -> forwards the conversation to Groq (the AI brain)
  * /api/tts   -> forwards text to ElevenLabs (the voice) and returns audio
  * Optional ACCESS_CODE so only people you trust can use your keys.
  * Per-visitor hourly limits so nobody can burn through your free quota.
  * Desktop mode (desktop.py): on YOUR Windows laptop only, Jarvis can open
    apps, folders, change the volume, take screenshots and more.

Run locally:   double-click "Start Jarvis.bat"  (or: py app.py, then open http://127.0.0.1:5000)
On Vercel:     found automatically (zero-config Flask)
"""
import hmac
import json
import os
import re
import time
from collections import defaultdict, deque
from pathlib import Path
from urllib.parse import urlparse

import requests
from dotenv import load_dotenv
from flask import Flask, Response, jsonify, request, send_from_directory

import desktop as desktop_mode

load_dotenv()  # reads .env (on Vercel, the keys come from Environment Variables instead)

# ---------------------------------------------------------------- settings
GROQ_API_KEY = os.getenv("GROQ_API_KEY", "").strip()
ELEVENLABS_API_KEY = os.getenv("ELEVENLABS_API_KEY", "").strip()
ELEVENLABS_VOICE_ID = os.getenv("ELEVENLABS_VOICE_ID", "JBFqnCBsd6RMkjVDRZzb").strip()
ACCESS_CODE = os.getenv("ACCESS_CODE", "").strip()
CHAT_LIMIT_PER_HOUR = int(os.getenv("CHAT_LIMIT_PER_HOUR", "60"))
TTS_LIMIT_PER_HOUR = int(os.getenv("TTS_LIMIT_PER_HOUR", "40"))

GROQ_URL = "https://api.groq.com/openai/v1/chat/completions"
ELEVENLABS_URL = "https://api.elevenlabs.io/v1/text-to-speech/{voice_id}"

# Only these models may be requested through your key
ALLOWED_MODELS = {
    "llama-3.3-70b-versatile",
    "openai/gpt-oss-120b",
    "openai/gpt-oss-20b",
    "qwen/qwen3.8-27b",
    "llama-3.1-8b-instant",
}
MAX_MESSAGES = 45         # history + tool calls and their results
MAX_CHAT_CHARS = 60_000   # total size of one conversation sent to Groq
MAX_TOOLS = 24            # agent tools the browser may describe to the AI
MAX_TOOLS_CHARS = 20_000
MAX_TTS_CHARS = 1_500     # longest text turned into speech in one request
VOICE_ID_RE = re.compile(r"^[A-Za-z0-9]{10,40}$")

app = Flask(__name__, static_folder="public", static_url_path="")
DESKTOP = desktop_mode.create()  # None on Vercel, on Mac/Linux, or with DESKTOP_MODE=off in .env


# ---------------------------------------------------------------- helpers
def error(message, status, headers=None):
    """Errors use the same shape as Groq's, so the website can read them the same way."""
    return jsonify(error={"message": message}), status, headers or {}


def client_ip():
    """Best guess at the visitor's IP address behind the hosting proxy (used only for rate limits)."""
    for header in ("CF-Connecting-IP", "True-Client-IP"):
        if request.headers.get(header):
            return request.headers[header].strip()
    forwarded = request.headers.get("X-Forwarded-For", "")
    return forwarded.split(",")[0].strip() or request.remote_addr or "unknown"


_hits = defaultdict(deque)  # (bucket, ip) -> timestamps of recent requests


def seconds_until_allowed(bucket, limit):
    """Simple sliding-window limit: at most `limit` requests per hour per visitor."""
    now = time.time()
    q = _hits[(bucket, client_ip())]
    while q and now - q[0] > 3600:
        q.popleft()
    if len(q) >= limit:
        return int(3600 - (now - q[0])) + 1
    q.append(now)
    return 0


def access_denied():
    """If ACCESS_CODE is set, every API request must send the same code."""
    if not ACCESS_CODE:
        return None
    sent = request.headers.get("X-Access-Code", "")
    if not hmac.compare_digest(sent.encode(), ACCESS_CODE.encode()):
        return error("Access code required", 403)
    return None


def is_local_request():
    """True only for requests made on this computer, to this server, by Jarvis's own page."""
    if request.remote_addr not in ("127.0.0.1", "::1"):
        return False
    host = request.host.rsplit(":", 1)[0].strip("[]")
    return host in ("127.0.0.1", "localhost", "::1")


def desktop_denied():
    """Desktop actions are refused unless they come from the Jarvis page running on this PC.
    The Origin check stops other websites you visit from sending commands to your laptop."""
    if DESKTOP is None:
        return error("Desktop mode is off. It only works when Jarvis runs on your own Windows computer.", 404)
    if not is_local_request():
        return error("Desktop mode only accepts requests from this computer", 403)
    origin = request.headers.get("Origin", "")
    if not origin or urlparse(origin).netloc != request.host or urlparse(origin).scheme != "http":
        return error("Desktop mode only accepts requests from the Jarvis page", 403)
    if request.headers.get("X-Jarvis-Desktop") != "1" or not request.is_json:
        return error("Not a Jarvis desktop request", 403)
    return access_denied()


def limit_response(wait):
    return error(
        f"Hourly limit reached for this visitor. Try again in {max(1, wait // 60)} min.",
        429,
        {"Retry-After": str(wait), "X-Jarvis-Limit": "1"},
    )


# ---------------------------------------------------------------- pages
@app.get("/")
def home():
    return send_from_directory(app.static_folder, "index.html")


# ---------------------------------------------------------------- API
@app.get("/api/status")
def status():
    """Tells the website what this server can do. Never includes the keys themselves."""
    return jsonify(
        server=True,
        groq=bool(GROQ_API_KEY),
        eleven=bool(ELEVENLABS_API_KEY),
        voiceId=ELEVENLABS_VOICE_ID if ELEVENLABS_API_KEY else None,
        needsCode=bool(ACCESS_CODE),
        chatLimit=CHAT_LIMIT_PER_HOUR,
        desktop=DESKTOP.status() if DESKTOP and is_local_request() else None,
    )


@app.get("/manifest.json")
def manifest():
    """On your laptop the installed app is called "Jarvis PC", so it's easy to tell apart from the website app."""
    if DESKTOP is None or not is_local_request():
        return send_from_directory(app.static_folder, "manifest.json")
    data = json.loads(Path(app.static_folder, "manifest.json").read_text(encoding="utf-8"))
    data.update(name="J.A.R.V.I.S. Desktop", short_name="Jarvis PC",
                description="Jarvis with desktop control of this Windows PC.")
    return jsonify(data)


@app.post("/api/desktop")
def desktop_action():
    denied = desktop_denied()
    if denied:
        return denied
    result, status_code = DESKTOP.run(request.get_json(silent=True) or {})
    return jsonify(result), status_code


@app.post("/api/check-code")
def check_code():
    denied = access_denied()
    return denied if denied else jsonify(ok=True)


@app.post("/api/chat")
def chat():
    denied = access_denied()
    if denied:
        return denied
    if not GROQ_API_KEY:
        return error("This server has no GROQ_API_KEY set", 503)

    body = request.get_json(silent=True) or {}
    model = body.get("model")
    messages = body.get("messages")
    if model not in ALLOWED_MODELS:
        return error("Model not allowed", 400)
    if not isinstance(messages, list) or not messages or len(messages) > MAX_MESSAGES:
        return error("Invalid messages", 400)
    if len(json.dumps(messages)) > MAX_CHAT_CHARS:
        return error("Conversation too long", 413)

    # Agent tools (function calling). The tools themselves run in the browser;
    # the server only passes their descriptions to Groq.
    tools = body.get("tools")
    if tools is not None:
        valid = (
            isinstance(tools, list) and 0 < len(tools) <= MAX_TOOLS
            and all(isinstance(t, dict) and t.get("type") == "function"
                    and isinstance(t.get("function"), dict) and t["function"].get("name") for t in tools)
            and len(json.dumps(tools)) <= MAX_TOOLS_CHARS
        )
        if not valid:
            return error("Invalid tools", 400)
    tool_choice = body.get("tool_choice")
    if tool_choice is not None and tool_choice not in ("auto", "none", "required") and not isinstance(tool_choice, dict):
        return error("Invalid tool_choice", 400)

    wait = seconds_until_allowed("chat", CHAT_LIMIT_PER_HOUR)
    if wait:
        return limit_response(wait)

    payload = {
        "model": model,
        "messages": messages,
        "temperature": min(max(float(body.get("temperature", 0.7)), 0), 1.5),
        "max_completion_tokens": min(int(body.get("max_completion_tokens", 800)), 1024),
    }
    if body.get("reasoning_effort") in ("low", "medium", "high"):
        payload["reasoning_effort"] = body["reasoning_effort"]
    if tools:
        payload["tools"] = tools
        payload["tool_choice"] = tool_choice or "auto"
        if isinstance(body.get("parallel_tool_calls"), bool):
            payload["parallel_tool_calls"] = body["parallel_tool_calls"]

    try:
        r = requests.post(
            GROQ_URL,
            json=payload,
            headers={"Authorization": f"Bearer {GROQ_API_KEY}"},
            timeout=60,
        )
    except requests.RequestException:
        return error("The server could not reach Groq", 502)

    headers = {}
    if r.headers.get("retry-after"):
        headers["Retry-After"] = r.headers["retry-after"]
    if r.status_code == 401:  # the key in .env is wrong — say so clearly
        return error("The server's GROQ_API_KEY was rejected by Groq", 401)
    return Response(r.content, status=r.status_code, headers=headers,
                    content_type=r.headers.get("content-type", "application/json"))


@app.post("/api/tts")
def tts():
    denied = access_denied()
    if denied:
        return denied
    if not ELEVENLABS_API_KEY:
        return error("This server has no ELEVENLABS_API_KEY set", 503)

    body = request.get_json(silent=True) or {}
    text = str(body.get("text", "")).strip()[:MAX_TTS_CHARS]
    if not text:
        return error("No text", 400)
    voice_id = str(body.get("voiceId") or ELEVENLABS_VOICE_ID)
    if not VOICE_ID_RE.match(voice_id):
        return error("Invalid voice ID", 400)

    wait = seconds_until_allowed("tts", TTS_LIMIT_PER_HOUR)
    if wait:
        return limit_response(wait)

    try:
        r = requests.post(
            ELEVENLABS_URL.format(voice_id=voice_id),
            json={
                "text": text,
                "model_id": "eleven_flash_v2_5",
                "voice_settings": {"stability": 0.45, "similarity_boost": 0.8},
            },
            headers={"xi-api-key": ELEVENLABS_API_KEY, "Accept": "audio/mpeg"},
            timeout=60,
        )
    except requests.RequestException:
        return error("The server could not reach ElevenLabs", 502)

    if r.status_code != 200:
        return Response(r.content, status=r.status_code,
                        content_type=r.headers.get("content-type", "application/json"))
    return Response(r.content, mimetype="audio/mpeg")


if __name__ == "__main__":
    print("\n  J.A.R.V.I.S. server running")
    print("  Open  http://127.0.0.1:5000  in Chrome or Edge\n")
    print(f"  Groq key:       {'loaded' if GROQ_API_KEY else 'MISSING (add GROQ_API_KEY to .env)'}")
    print(f"  ElevenLabs key: {'loaded' if ELEVENLABS_API_KEY else 'not set (browser voice will be used)'}")
    print(f"  Access code:    {'ON' if ACCESS_CODE else 'off'}")
    print(f"  Desktop mode:   {'ON (Jarvis can control this PC)' if DESKTOP else 'off (needs Windows)'}\n")
    app.run(host="127.0.0.1", port=int(os.getenv("PORT", "5000")), debug=False)
