"""LLM access layer — three selectable backends.

1. Claude Code CLI (`claude -p`, logged in) — the default.
2. Anthropic API — `ANTHROPIC_API_KEY` (an Anthropic "login" by key).
3. OpenCode API — a local `opencode serve` instance authenticated with the
   user's existing OpenCode login (`opencode auth login`). A persistent
   server avoids the CLI's per-call process spawn, so per-call overhead is
   far lower.

Backend choice: `LLM_BACKEND=auto|claude|anthropic|opencode` (auto prefers
the Claude CLI, then a reachable OpenCode server, then an Anthropic key).
Model choice per backend and per tier — `DEPOSITION_MODEL(_FAST)` for the
CLI, `ANTHROPIC_MODEL(_FAST)` for the API, `OPENCODE_MODEL(_FAST)` as
`provider/model` for OpenCode. "fast" tiers serve the high-volume
extraction/pairing screening passes; "primary" serves classification.

Latency model: the Claude Code CLI costs ~5-8s of fixed overhead per call
(process startup plus its own preamble), so the pipeline makes FEWER,
BIGGER calls and runs them concurrently. The OpenCode and Anthropic API
backends cut that floor substantially.
"""
from __future__ import annotations

import asyncio
import base64
import json
import os
import shutil
import subprocess
import re
import time
import urllib.error
import urllib.request
from typing import Any

CLI_TIMEOUT = int(os.environ.get("LLM_TIMEOUT_S", "180"))
MAX_TOKENS = 6000

LLM_BACKEND = os.environ.get("LLM_BACKEND", "auto").strip().lower()

MODEL_OVERRIDE = os.environ.get("DEPOSITION_MODEL", "").strip()
FAST_MODEL_OVERRIDE = os.environ.get("DEPOSITION_MODEL_FAST", "").strip()

ANTHROPIC_MODEL = os.environ.get("ANTHROPIC_MODEL", "").strip()
ANTHROPIC_MODEL_FAST = os.environ.get("ANTHROPIC_MODEL_FAST", "").strip()

OPENCODE_SERVER_URL = os.environ.get(
    "OPENCODE_SERVER_URL", "http://127.0.0.1:4096").rstrip("/")
OPENCODE_MODEL = os.environ.get("OPENCODE_MODEL", "").strip()
OPENCODE_MODEL_FAST = os.environ.get("OPENCODE_MODEL_FAST", "").strip()
OPENCODE_USERNAME = os.environ.get("OPENCODE_SERVER_USERNAME", "")
OPENCODE_PASSWORD = os.environ.get("OPENCODE_SERVER_PASSWORD", "")

ANTHROPIC_DEFAULT_PRIMARY = "claude-sonnet-4-5"
ANTHROPIC_DEFAULT_FAST = "claude-haiku-4-5"
OPENCODE_DEFAULT_PRIMARY = "opencode/claude-haiku-5-5"
OPENCODE_DEFAULT_FAST = "opencode/claude-haiku-5-5"

_CLI_PATH: str | None = None
_BACKEND_CACHE: str | None = None
_STATS: dict[str, float] = {"calls": 0, "seconds": 0.0}


class LLMError(RuntimeError):
    pass


# ---------------------------------------------------------------- backend

def _cli_available() -> bool:
    """Cached: shutil.which() is not free, and we call it per request."""
    global _CLI_PATH
    if _CLI_PATH is None:
        _CLI_PATH = shutil.which("claude") or ""
    return bool(_CLI_PATH)


def _http(url: str, body: dict | None = None, method: str | None = None,
          timeout: float = 10.0, opencode: bool = False) -> Any:
    headers = {"content-type": "application/json"}
    if opencode and OPENCODE_PASSWORD:
        token = base64.b64encode(
            f"{OPENCODE_USERNAME or 'opencode'}:{OPENCODE_PASSWORD}".encode()
        ).decode()
        headers["authorization"] = f"Basic {token}"
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(
        url, data=data, headers=headers,
        method=method or ("POST" if data else "GET"))
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read()
    except urllib.error.HTTPError as e:
        raise LLMError(f"HTTP {e.code} from {url}: "
                       f"{e.read().decode('utf-8', 'replace')[:300]}") from e
    if not raw:
        return {}
    return json.loads(raw)


def _opencode_available() -> bool:
    try:
        _http(f"{OPENCODE_SERVER_URL}/api/health", timeout=2.0, opencode=True)
        return True
    except Exception:
        return False


def _select_backend() -> str:
    global _BACKEND_CACHE
    if _BACKEND_CACHE:
        return _BACKEND_CACHE
    if LLM_BACKEND in ("claude", "anthropic", "opencode"):
        _BACKEND_CACHE = LLM_BACKEND
    elif LLM_BACKEND == "auto" or not LLM_BACKEND:
        if _cli_available():
            _BACKEND_CACHE = "claude"
        elif _opencode_available():
            _BACKEND_CACHE = "opencode"
        elif os.environ.get("ANTHROPIC_API_KEY"):
            _BACKEND_CACHE = "anthropic"
        else:
            _BACKEND_CACHE = "none"
    else:
        raise LLMError(f"Unknown LLM_BACKEND {LLM_BACKEND!r} "
                       "(use auto, claude, anthropic or opencode).")
    return _BACKEND_CACHE


def _opencode_model_id(tier: str) -> str:
    """Resolve `provider/model` for the OpenCode backend."""
    if tier == "fast":
        if OPENCODE_MODEL_FAST:
            return OPENCODE_MODEL_FAST
        if FAST_MODEL_OVERRIDE:
            return f"opencode/{FAST_MODEL_OVERRIDE}"
        if OPENCODE_MODEL:
            return OPENCODE_MODEL
    else:
        if OPENCODE_MODEL:
            return OPENCODE_MODEL
        if MODEL_OVERRIDE:
            return f"opencode/{MODEL_OVERRIDE}"
    return OPENCODE_DEFAULT_FAST if tier == "fast" else OPENCODE_DEFAULT_PRIMARY


def _anthropic_model_id(tier: str) -> str:
    if tier == "fast":
        if ANTHROPIC_MODEL_FAST:
            return ANTHROPIC_MODEL_FAST
        if FAST_MODEL_OVERRIDE:
            return FAST_MODEL_OVERRIDE
        if MODEL_OVERRIDE:
            return MODEL_OVERRIDE
        if ANTHROPIC_MODEL:
            return ANTHROPIC_MODEL
        return ANTHROPIC_DEFAULT_FAST
    if MODEL_OVERRIDE:
        return MODEL_OVERRIDE
    if ANTHROPIC_MODEL:
        return ANTHROPIC_MODEL
    return ANTHROPIC_DEFAULT_PRIMARY


def resolve_model(tier: str = "primary") -> str:
    """Model id for the active backend and tier ('primary' or 'fast').

    Empty string means "the CLI's own default" (Claude Code CLI only).
    """
    backend = _select_backend()
    if backend == "claude":
        return FAST_MODEL_OVERRIDE if tier == "fast" else MODEL_OVERRIDE
    if backend == "opencode":
        return _opencode_model_id(tier)
    if backend == "anthropic":
        return _anthropic_model_id(tier)
    return ""


def backend_name() -> str:
    try:
        backend = _select_backend()
    except LLMError as e:
        return f"none ({e})"
    model = resolve_model("primary")
    if backend == "claude":
        return "Claude Code CLI" + (f" (model: {model})" if model else "")
    if backend == "opencode":
        return f"OpenCode API (model: {model})"
    if backend == "anthropic":
        return f"Anthropic API (model: {model})"
    return "none"


def call_stats() -> dict[str, float]:
    """Cumulative backend-attempt count and wall time, for diagnostics."""
    return dict(_STATS)


# ------------------------------------------------------------------ reply

def _extract_json(text: str) -> Any:
    """Pull the first balanced JSON array or object out of an LLM reply."""
    if not text:
        raise LLMError("empty LLM reply")
    fence = re.search(r"```(?:json)?\s*(.+?)```", text, re.S)
    if fence:
        text = fence.group(1)
    text = text.strip()
    for opener, closer in (("[", "]"), ("{", "}")):
        start = text.find(opener)
        if start == -1:
            continue
        depth = 0
        for i in range(start, len(text)):
            ch = text[i]
            if ch == '"':
                # skip string contents
                i += 1
                while i < len(text) and text[i] != '"':
                    if text[i] == "\\":
                        i += 1
                    i += 1
                continue
            if ch == opener:
                depth += 1
            elif ch == closer:
                depth -= 1
                if depth == 0:
                    return json.loads(text[start:i + 1])
    raise LLMError("no JSON found in reply")


# ------------------------------------------------------------ claude cli

def _call_cli(prompt: str, system: str, model: str) -> str:
    cmd = ["claude", "-p", "--output-format", "json"]
    if model:
        cmd += ["--model", model]
    full_prompt = f"{system}\n\n{prompt}" if system else prompt
    try:
        proc = subprocess.run(
            cmd, input=full_prompt.encode("utf-8"),
            capture_output=True, timeout=CLI_TIMEOUT)
    except subprocess.TimeoutExpired as e:
        raise LLMError(f"claude CLI timed out after {CLI_TIMEOUT}s") from e
    if proc.returncode != 0:
        raise LLMError(f"claude CLI exited {proc.returncode}: "
                       f"{proc.stderr.decode('utf-8', 'replace')[:300]}")
    try:
        return json.loads(proc.stdout.decode("utf-8"))["result"]
    except Exception as e:
        raise LLMError(f"unparseable CLI output: {proc.stdout[:200]!r}") from e


# --------------------------------------------------------- anthropic api

def _call_anthropic(prompt: str, system: str, model: str) -> str:
    key = os.environ.get("ANTHROPIC_API_KEY", "")
    if not key:
        raise LLMError("Anthropic backend selected but ANTHROPIC_API_KEY "
                       "is not set.")
    base = os.environ.get("ANTHROPIC_BASE_URL",
                          "https://api.anthropic.com").rstrip("/")
    body = json.dumps({
        "model": model, "max_tokens": MAX_TOKENS, "temperature": 0,
        "system": system or None,
        "messages": [{"role": "user", "content": prompt}],
    }).encode()
    req = urllib.request.Request(
        f"{base}/v1/messages", data=body,
        headers={"x-api-key": key, "anthropic-version": "2023-06-01",
                 "content-type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=CLI_TIMEOUT) as resp:
            data = json.loads(resp.read())
        return "".join(b.get("text", "") for b in data.get("content", []))
    except Exception as e:
        raise LLMError(f"Anthropic API call failed: {e}") from e


# ---------------------------------------------------------- opencode api

def _call_opencode(prompt: str, system: str, model: str) -> str:
    """One call against the local `opencode serve` API.

    Flow: create a session pinned to `provider/model`, send the prompt,
    poll for the assistant reply (or a provider error), then delete the
    session. The user's OpenCode login lives inside the opencode server,
    so this process never touches credentials.
    """
    if "/" in model:
        provider_id, model_id = model.split("/", 1)
    else:
        provider_id, model_id = "opencode", model
    base = OPENCODE_SERVER_URL
    full_prompt = f"{system}\n\n{prompt}" if system else prompt

    session = _http(f"{base}/api/session", timeout=10.0, opencode=True,
                    body={"model": {"id": model_id, "providerID": provider_id}})
    sid = (session.get("data") or {}).get("id")
    if not sid:
        raise LLMError(f"OpenCode session create failed: "
                       f"{json.dumps(session)[:200]}")

    try:
        _http(f"{base}/api/session/{sid}/prompt", timeout=15.0, opencode=True,
              body={"prompt": {"text": full_prompt}})
        deadline = time.monotonic() + CLI_TIMEOUT
        while time.monotonic() < deadline:
            time.sleep(0.7)
            msgs = _http(f"{base}/api/session/{sid}/message",
                         timeout=10.0, opencode=True)
            data = msgs.get("data") or []
            finished = [m for m in data
                       if m.get("type") == "assistant" and m.get("finish")]
            if not finished:
                continue
            err = finished[-1].get("error")
            if err:
                raise LLMError(
                    f"OpenCode model {model} failed: "
                    f"{err.get('message', err)}")
            text = " ".join(
                c.get("text", "") for m in finished
                for c in (m.get("content") or [])
                if isinstance(c, dict) and c.get("type") == "text"
            ).strip()
            if text:
                return text
            raise LLMError(f"OpenCode model {model} finished with no text "
                           f"(finish={finished[-1].get('finish')!r}).")
        raise LLMError(f"OpenCode call timed out after {CLI_TIMEOUT}s.")
    finally:
        try:
            _http(f"{base}/api/session/{sid}", method="DELETE",
                  timeout=5.0, opencode=True)
        except Exception:
            pass


# ------------------------------------------------------------------ call

def _call(prompt: str, system: str, tier: str) -> str:
    backend = _select_backend()
    model = resolve_model(tier)
    if backend == "claude" and _cli_available():
        return _call_cli(prompt, system, model)
    if backend == "opencode" and _opencode_available():
        return _call_opencode(prompt, system, model)
    if backend == "anthropic" and os.environ.get("ANTHROPIC_API_KEY"):
        return _call_anthropic(prompt, system, model)
    if backend == "anthropic":
        raise LLMError("Anthropic backend selected but ANTHROPIC_API_KEY "
                       "is not set.")
    if backend == "opencode":
        raise LLMError(
            f"OpenCode backend selected but no server answered at "
            f"{OPENCODE_SERVER_URL}. Start one with: "
            f"opencode serve --port 4096")
    raise LLMError(
        "No LLM backend available: neither the Claude Code CLI (`claude`, "
        "logged in), a reachable OpenCode server (`opencode serve`), nor an "
        "ANTHROPIC_API_KEY was found.")


async def _timed_call(prompt: str, system: str, tier: str) -> str:
    t0 = time.monotonic()
    try:
        return await asyncio.to_thread(_call, prompt, system, tier)
    finally:
        _STATS["calls"] += 1
        _STATS["seconds"] += time.monotonic() - t0


async def ask(prompt: str, system: str = "", tier: str = "primary",
              retries: int = 2) -> str:
    """One LLM call with retries; returns raw assistant text."""
    err: Exception | None = None
    for attempt in range(retries + 1):
        try:
            return await _timed_call(prompt, system, tier)
        except Exception as e:  # noqa: BLE001 - retry any backend failure
            err = e
            await asyncio.sleep(1.5 * (attempt + 1))
    raise LLMError(f"LLM call failed after {retries + 1} attempts: {err}") from err


async def ask_json(prompt: str, system: str = "", tier: str = "primary",
                   retries: int = 2) -> Any:
    """One LLM call that must return JSON; retries with a strict reminder."""
    err: Exception | None = None
    text = ""
    for attempt in range(retries + 1):
        try:
            text = await _timed_call(prompt, system, tier)
            return _extract_json(text)
        except Exception as e:  # noqa: BLE001
            err = e
            prompt = (prompt +
                      "\n\nREMINDER: Reply with ONLY valid JSON "
                      "(array or object). No prose, no markdown fences.")
            await asyncio.sleep(1.5 * (attempt + 1))
    raise LLMError(f"LLM JSON call failed after {retries + 1} attempts: "
                   f"{err}; last reply: {text[:300]!r}") from err
