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

from . import settings

CLI_TIMEOUT = int(os.environ.get("LLM_TIMEOUT_S", "180"))
MAX_TOKENS = 6000

ANTHROPIC_DEFAULT_PRIMARY = "claude-sonnet-4-5"
ANTHROPIC_DEFAULT_FAST = "claude-haiku-4-5"
OPENCODE_DEFAULT_PRIMARY = "opencode/claude-haiku-5-5"
OPENCODE_DEFAULT_FAST = "opencode/claude-haiku-5-5"
DEFAULT_OPENCODE_URL = "http://127.0.0.1:4096"

CLAUDE_MODELS = [
    {"id": "sonnet", "label": "Sonnet — Claude Code alias"},
    {"id": "opus", "label": "Opus — Claude Code alias"},
    {"id": "haiku", "label": "Haiku — Claude Code alias"},
    {"id": "claude-sonnet-4-5", "label": "Claude Sonnet 4.5"},
    {"id": "claude-opus-4-1", "label": "Claude Opus 4.1"},
]
ANTHROPIC_FALLBACK = [
    {"id": "claude-sonnet-4-5", "label": "Claude Sonnet 4.5"},
    {"id": "claude-opus-4-1", "label": "Claude Opus 4.1"},
    {"id": "claude-haiku-4-5", "label": "Claude Haiku 4.5"},
    {"id": "claude-3-7-sonnet-latest", "label": "Claude 3.7 Sonnet"},
]
OPENCODE_FALLBACK = [
    {"id": "opencode/claude-haiku-5-5",
     "label": "opencode / claude-haiku-5-5"},
    {"id": "opencode-go/claude-haiku-5-5",
     "label": "opencode-go / claude-haiku-5-5"},
]

_CLI_PATH: str | None = None
_OC_CACHE: tuple[float, bool] | None = None
_STATS: dict[str, float] = {"calls": 0, "seconds": 0.0}


def cfg() -> dict:
    """Settings are read per call so a UI change applies to the next run."""
    return settings.load()


def _env(name: str, default: str = "") -> str:
    return os.environ.get(name, default).strip()


def stored_model(backend: str, tier: str) -> str:
    section = cfg().get(backend) or {}
    return (section.get("fast_model" if tier == "fast" else "primary_model")
            or "").strip()


def _anthropic_key() -> str:
    return cfg()["anthropic"].get("api_key") or _env("ANTHROPIC_API_KEY")


def _anthropic_base() -> str:
    return (cfg()["anthropic"].get("base_url")
            or _env("ANTHROPIC_BASE_URL")
            or "https://api.anthropic.com").rstrip("/")


def _opencode_url() -> str:
    return (cfg()["opencode"].get("server_url")
            or _env("OPENCODE_SERVER_URL")
            or DEFAULT_OPENCODE_URL).rstrip("/")


def _opencode_headers() -> dict:
    section = cfg()["opencode"]
    key = section.get("api_key") or ""
    if key:
        return {"authorization": f"Bearer {key}"}
    user = section.get("username") or _env("OPENCODE_SERVER_USERNAME")
    password = section.get("password") or _env("OPENCODE_SERVER_PASSWORD")
    if password:
        token = base64.b64encode(
            f"{user or 'opencode'}:{password}".encode()).decode()
        return {"authorization": f"Basic {token}"}
    return {}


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
          timeout: float = 10.0, opencode: bool = False,
          headers_extra: dict | None = None) -> Any:
    headers = {"content-type": "application/json"}
    if headers_extra:
        headers.update(headers_extra)
    if opencode:
        headers.update(_opencode_headers())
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
    global _OC_CACHE
    now = time.monotonic()
    if _OC_CACHE and now - _OC_CACHE[0] < 10.0:
        return _OC_CACHE[1]
    try:
        _http(f"{_opencode_url()}/api/health", timeout=2.0, opencode=True)
        ok = True
    except Exception:
        ok = False
    _OC_CACHE = (now, ok)
    return ok


def _select_backend() -> str:
    pref = (cfg()["backend"] or "claude").lower()
    if pref not in ("auto", "claude", "anthropic", "opencode"):
        raise LLMError(f"Unknown backend {pref!r} "
                       "(use auto, claude, anthropic or opencode).")
    if pref != "auto":
        return pref
    if _cli_available():
        return "claude"
    if _opencode_available():
        return "opencode"
    if _anthropic_key():
        return "anthropic"
    return "none"


def resolve_model(tier: str = "primary") -> str:
    """Model id for the active backend and tier ('primary' or 'fast').

    Empty string means "the CLI's own default" (Claude Code CLI only).
    Stored settings win, then environment overrides, then sane defaults.
    """
    backend = _select_backend()
    if backend == "claude":
        return (stored_model("claude", tier)
                or _env("DEPOSITION_MODEL_FAST" if tier == "fast"
                        else "DEPOSITION_MODEL"))
    if backend == "anthropic":
        return (stored_model("anthropic", tier)
                or _env("ANTHROPIC_MODEL_FAST" if tier == "fast"
                        else "ANTHROPIC_MODEL")
                or (ANTHROPIC_DEFAULT_FAST if tier == "fast"
                    else ANTHROPIC_DEFAULT_PRIMARY))
    if backend == "opencode":
        return (stored_model("opencode", tier)
                or _env("OPENCODE_MODEL_FAST" if tier == "fast"
                        else "OPENCODE_MODEL")
                or (OPENCODE_DEFAULT_FAST if tier == "fast"
                    else OPENCODE_DEFAULT_PRIMARY))
    return ""


_LABELS = {"claude": "Claude Code CLI", "anthropic": "Anthropic API",
           "opencode": "OpenCode"}


def backend_label() -> str:
    try:
        backend = _select_backend()
    except LLMError as e:
        return f"no backend ({e})"
    if backend == "none":
        return "No backend"
    model = resolve_model("primary")
    label = _LABELS.get(backend, backend)
    if model:
        return f"{label} · {model}"
    return f"{label} · CLI default" if backend == "claude" else label


def backend_name() -> str:
    return backend_label()


def describe() -> dict:
    """Structured backend state for the UI (no secrets)."""
    available = {"claude": _cli_available(),
                 "anthropic": bool(_anthropic_key()),
                 "opencode": _opencode_available()}
    try:
        backend = _select_backend()
    except LLMError as e:
        return {"backend": "none", "label": str(e), "ok": False,
                "model_primary": "", "model_fast": "",
                "available": available, "error": str(e)}
    return {"backend": backend, "label": backend_label(),
            "ok": backend != "none",
            "model_primary": resolve_model("primary"),
            "model_fast": resolve_model("fast"),
            "available": available}


def probe() -> dict:
    """Make one tiny real call with the current settings."""
    t0 = time.monotonic()
    backend, model = "none", ""
    prompt = "Reply with the single word OK."
    try:
        backend = _select_backend()
        if backend == "none":
            raise LLMError("No backend available: no Claude Code CLI, no "
                           "reachable OpenCode server, no Anthropic key.")
        model = resolve_model("primary")
        if backend == "claude":
            text = _call_cli(prompt, "", model)
        elif backend == "anthropic":
            text = _call_anthropic(prompt, "", model, max_tokens=16)
        else:
            text = _call_opencode(prompt, "", model)
        return {"ok": True, "backend": backend, "model": model or "(default)",
                "ms": int((time.monotonic() - t0) * 1000),
                "detail": (text or "").strip()[:60] or "(empty reply)"}
    except Exception as e:  # noqa: BLE001 - any failure is a failed test
        return {"ok": False, "backend": backend, "model": model,
                "ms": int((time.monotonic() - t0) * 1000),
                "detail": str(e)[:400]}


def list_models(backend: str = "") -> dict:
    """Model ids offered for a backend; falls back to a curated list."""
    backend = backend or _select_backend()
    if backend == "claude":
        return {"backend": backend, "models": CLAUDE_MODELS,
                "note": "Aliases follow the model your Claude Code login "
                        "defaults to; any full model id also works."}
    if backend == "anthropic":
        key = _anthropic_key()
        models, note = [], ""
        if key:
            try:
                raw = _http(f"{_anthropic_base()}/v1/models?limit=100",
                            timeout=8.0,
                            headers_extra={"x-api-key": key,
                                           "anthropic-version": "2023-06-01"})
                for item in raw.get("data", []):
                    mid = item.get("id")
                    if mid:
                        models.append({"id": mid,
                                       "label": item.get("display_name") or mid})
            except Exception:  # noqa: BLE001 - fall back to the curated list
                note = ("Could not list models with this key — the curated "
                        "ids below still work if your account has access.")
        else:
            note = "Add an API key to list the models your account can use."
        return {"backend": backend, "models": models or ANTHROPIC_FALLBACK,
                "note": note}
    if backend == "opencode":
        models, note = [], ""
        try:
            raw = _http(f"{_opencode_url()}/config", timeout=4.0, opencode=True)
            providers = raw.get("providers") or raw.get("provider") or {}
            if isinstance(providers, dict):
                for pid, prov in providers.items():
                    pmodels = (prov or {}).get("models") or {}
                    for mid, meta in pmodels.items():
                        models.append({"id": f"{pid}/{mid}",
                                       "label": f"{pid} / "
                                                f"{(meta or {}).get('name', mid)}"})
        except Exception:  # noqa: BLE001 - fall back to the curated list
            note = (f"No OpenCode server answered at {_opencode_url()}. "
                    "Start one with `opencode serve`, then refresh.")
        return {"backend": backend, "models": models or OPENCODE_FALLBACK,
                "note": note}
    return {"backend": backend, "models": [],
            "note": "Choose a backend first."}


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
    # --strict-mcp-config: batch calls never use MCP tools, and skipping the
    # user's MCP servers cuts the CLI's fixed per-call startup from ~4.6s
    # to ~2.3s (measured, claude 2.1.346). The prompt and reply are
    # unchanged - this only removes dead startup work.
    cmd = ["claude", "-p", "--output-format", "json",
           "--strict-mcp-config"]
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

def _call_anthropic(prompt: str, system: str, model: str,
                    max_tokens: int = MAX_TOKENS) -> str:
    key = _anthropic_key()
    if not key:
        raise LLMError("Anthropic backend selected but no API key is set. "
                       "Add one in Settings → Backend.")
    base = _anthropic_base()
    body = json.dumps({
        "model": model, "max_tokens": max_tokens, "temperature": 0,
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
    base = _opencode_url()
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
    if backend == "anthropic" and _anthropic_key():
        return _call_anthropic(prompt, system, model)
    if backend == "anthropic":
        raise LLMError("Anthropic backend selected but no API key is set. "
                       "Add one in Settings → Backend.")
    if backend == "opencode":
        raise LLMError(
            f"OpenCode backend selected but no server answered at "
            f"{_opencode_url()}. Start one with: "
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
