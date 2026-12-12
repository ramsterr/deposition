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
import ssl
import subprocess
import re
import time
import urllib.error
import urllib.request
import uuid
from typing import Any

from . import settings

try:  # the OS keychain, matching curl; Python's own CA bundle can be stale
    import truststore as _TRUSTSTORE
except Exception:  # noqa: BLE001 - fall back to certifi or a system bundle
    _TRUSTSTORE = None  # type: ignore[assignment]

_TLS_CONTEXT: Any = None
_OC_SESSION = f"sworn-{uuid.uuid4().hex}"
_TLS_BUNDLES = ("/etc/ssl/cert.pem", "/etc/ssl/certs/ca-certificates.crt",
                "/usr/local/etc/openssl/cert.pem",
                "/opt/homebrew/etc/openssl@3/cert.pem")


def _tls_context() -> Any:
    """A verifying TLS context that shares the OS trust store with curl.

    Python's bundled OpenSSL CA file is often years stale on macOS, so a
    current issuer (Google Trust Services) fails verification even when the
    key and network are fine. truststore reads the keychain instead; if it
    is missing, top up the default context from certifi or a system bundle.
    """
    global _TLS_CONTEXT
    if _TLS_CONTEXT is not None:
        return _TLS_CONTEXT
    if _TRUSTSTORE is not None and hasattr(_TRUSTSTORE, "SSLContext"):
        _TLS_CONTEXT = _TRUSTSTORE.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        return _TLS_CONTEXT
    ctx = ssl.create_default_context()
    bundles: list[str] = []
    try:
        import certifi

        bundles.append(certifi.where())
    except Exception:  # noqa: BLE001 - optional
        pass
    bundles.extend(p for p in _TLS_BUNDLES if os.path.exists(p))
    for cafile in bundles:
        try:
            ctx.load_verify_locations(cafile=cafile)
        except Exception:  # noqa: BLE001 - skip unreadable bundles
            continue
    _TLS_CONTEXT = ctx
    return ctx

CLI_TIMEOUT = int(os.environ.get("LLM_TIMEOUT_S", "180"))
MAX_TOKENS = 6000

ANTHROPIC_DEFAULT_PRIMARY = "claude-sonnet-4-5"
ANTHROPIC_DEFAULT_FAST = "claude-haiku-4-5"
OPENCODE_DEFAULT_PRIMARY = "opencode/claude-haiku-5-5"
OPENCODE_DEFAULT_FAST = "opencode/claude-haiku-5-5"
DEFAULT_OPENCODE_URL = "http://127.0.0.1:4096"
ZEN_BASE = "https://opencode.ai/zen/v1"
ZEN_GO_BASE = "https://opencode.ai/zen/go/v1"
OPENCODE_API_DEFAULTS = {"zen": "big-pickle", "go": "deepseek-v4.1-flash"}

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
_OC_AUTH_CACHE: tuple[float, str] | None = None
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


def _opencode_section(overrides: dict | None = None) -> dict:
    """Effective OpenCode connection: saved settings, then env, then overrides."""
    section = dict(cfg()["opencode"])
    for field, env in (("server_url", "OPENCODE_SERVER_URL"),
                       ("username", "OPENCODE_SERVER_USERNAME"),
                       ("password", "OPENCODE_SERVER_PASSWORD")):
        if not section.get(field):
            section[field] = _env(env)
    if overrides:
        for field in ("mode", "provider", "server_url", "api_key",
                      "username", "password"):
            value = overrides.get(field)
            if isinstance(value, str) and value.strip():
                section[field] = value.strip()
    section["server_url"] = (section.get("server_url")
                             or DEFAULT_OPENCODE_URL).rstrip("/")
    return section


def _opencode_headers_for(section: dict) -> dict:
    key = (section.get("api_key") or "").strip()
    if key:
        return {"authorization": f"Bearer {key}"}
    user = (section.get("username") or "").strip()
    password = (section.get("password") or "").strip()
    if password:
        token = base64.b64encode(
            f"{user or 'opencode'}:{password}".encode()).decode()
        return {"authorization": f"Basic {token}"}
    return {}


def _opencode_headers() -> dict:
    return _opencode_headers_for(_opencode_section())


def _opencode_api_section(overrides: dict | None = None) -> dict:
    section = dict(cfg()["opencode_api"])
    if overrides:
        for field in ("provider", "api_key"):
            value = overrides.get(field)
            if isinstance(value, str) and value.strip():
                section[field] = value.strip()
    return section


def _opencode_api_base(section: dict) -> str:
    return (ZEN_GO_BASE if (section.get("provider") or "zen").lower() == "go"
            else ZEN_BASE)


def _opencode_api_key(section: dict) -> str:
    return (section.get("api_key") or _env("OPENCODE_API_KEY") or "").strip()


def _opencode_api_available() -> bool:
    return bool(_opencode_api_key(_opencode_api_section()))


def _opencode_api_default(section: dict) -> str:
    provider = (section.get("provider") or "zen").lower()
    return OPENCODE_API_DEFAULTS.get(provider, OPENCODE_API_DEFAULTS["zen"])


def _opencode_api_probe_model(base: str) -> str:
    """A model the provider actually lists, so verification tests the key.

    The public catalog costs no tokens; the constant is only a fallback
    when the catalog cannot be read.
    """
    fallback = (OPENCODE_API_DEFAULTS["go"] if base == ZEN_GO_BASE
                else OPENCODE_API_DEFAULTS["zen"])
    try:
        data = _http(f"{base}/models", timeout=8.0)
        for item in data.get("data") or []:
            if isinstance(item, dict) and item.get("id"):
                return item["id"]
    except Exception:  # noqa: BLE001 - the fallback id is still worth a try
        pass
    return fallback


def _opencode_api_headers(key: str) -> dict:
    """Auth plus the stable session id the Go router expects."""
    return {"authorization": f"Bearer {key}",
            "x-opencode-session": _OC_SESSION}


def _api_error_message(e: LLMHTTPError) -> str:
    """Pull the human message out of an API error body, if there is one."""
    m = re.search(r'"message"\s*:\s*"([^"]*)"', str(e))
    return (m.group(1) if m else "")[:200]


def opencode_api_state() -> str:
    """Key presence for the UI; saved keys are only proven by a real call."""
    return "ok" if _opencode_api_available() else "unauthorized"


class LLMError(RuntimeError):
    pass


class LLMHTTPError(LLMError):
    """HTTP failure that keeps the status code for auth diagnosis."""

    def __init__(self, code: int, message: str):
        super().__init__(message)
        self.code = code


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
    headers = {"content-type": "application/json",
               "user-agent": "sworn/1.0"}
    if headers_extra:
        headers.update(headers_extra)
    if opencode:
        headers.update(_opencode_headers())
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(
        url, data=data, headers=headers,
        method=method or ("POST" if data else "GET"))
    try:
        with urllib.request.urlopen(req, timeout=timeout,
                                    context=_tls_context()) as resp:
            raw = resp.read()
    except urllib.error.HTTPError as e:
        raise LLMHTTPError(
            e.code, f"HTTP {e.code} from {url}: "
                    f"{e.read().decode('utf-8', 'replace')[:300]}") from e
    except urllib.error.URLError as e:
        reason = getattr(e, "reason", None)
        if isinstance(reason, ssl.SSLCertVerificationError):
            host = url.split("//", 1)[-1].split("/", 1)[0] or url
            raise LLMError(
                f"TLS trust store cannot verify {host}. Run "
                f"`python -m pip install truststore` (or set SSL_CERT_FILE "
                f"to a CA bundle) and retry.") from e
        raise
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


def opencode_check(overrides: dict | None = None) -> dict:
    """Probe an OpenCode server and classify the credential state.

    Returns {"state": "ok"|"unauthorized"|"unreachable"|"error",
             "ok": bool, "url": str, "detail": str}. Health is often
    public, so the auth verdict comes from the same session route the
    pipeline uses; no model tokens are spent.
    """
    section = _opencode_section(overrides)
    url = section["server_url"]
    headers = _opencode_headers_for(section)
    result = {"state": "error", "ok": False, "url": url, "detail": ""}
    try:
        _http(f"{url}/api/health", timeout=3.0, headers_extra=headers)
    except LLMHTTPError as e:
        if e.code in (401, 403):
            result.update(
                state="unauthorized",
                detail="The OpenCode server rejected these credentials.")
        else:
            result.update(
                state="error",
                detail=f"OpenCode health check failed: HTTP {e.code}.")
        return result
    except Exception as e:  # noqa: BLE001 - any transport failure means down
        result.update(
            state="unreachable",
            detail=f"No OpenCode server answered at {url} ({e}).")
        return result
    try:
        _http(f"{url}/api/session", timeout=3.0, headers_extra=headers)
    except LLMHTTPError as e:
        if e.code in (401, 403):
            result.update(
                state="unauthorized",
                detail="The server is up but rejected these credentials.")
        elif e.code in (404, 405):
            result.update(
                state="ok", ok=True,
                detail=f"OpenCode server reachable at {url}.")
        else:
            result.update(
                state="error",
                detail=f"OpenCode auth check failed: HTTP {e.code}.")
        return result
    except Exception as e:  # noqa: BLE001 - reachable but unreadable answer
        result.update(state="error",
                      detail=f"OpenCode auth check failed: {e}")
        return result
    result.update(state="ok", ok=True,
                  detail=f"Signed in to OpenCode at {url}.")
    return result


def opencode_api_check(overrides: dict | None = None) -> dict:
    """Validate a Zen/Go key with one 1-token chat call.

    Same result shape as opencode_check(); only run on explicit request,
    so verification costs a single token and nothing at rest.
    """
    section = _opencode_api_section(overrides)
    base = _opencode_api_base(section)
    key = _opencode_api_key(section)
    result = {"state": "error", "ok": False, "url": base, "detail": ""}
    if not key:
        result.update(state="unauthorized",
                      detail="No OpenCode Zen/Go key saved yet.")
        return result
    model = _opencode_api_probe_model(base)
    try:
        _http(f"{base}/chat/completions", timeout=20.0,
              headers_extra=_opencode_api_headers(key),
              body={"model": model, "max_tokens": 1,
                    "messages": [{"role": "user", "content": "Reply OK."}]})
    except LLMHTTPError as e:
        if e.code == 401:
            result.update(state="unauthorized",
                          detail="OpenCode rejected this Zen/Go API key.")
        elif e.code == 403:
            why = _api_error_message(e) or "see the OpenCode console"
            result.update(state="forbidden",
                          detail=f"Key is valid but not covered by this plan: {why}")
        else:
            result.update(state="error",
                          detail=f"OpenCode rejected the test call: {e}")
        return result
    except Exception as e:  # noqa: BLE001 - transport failure
        result.update(state="unreachable",
                      detail=f"No answer from {base} ({e}).")
        return result
    result.update(state="ok", ok=True,
                  detail=f"OpenCode key accepted by {base}.")
    return result


def opencode_state() -> str:
    """Cached auth state for the UI; never raises."""
    global _OC_AUTH_CACHE
    now = time.monotonic()
    if _OC_AUTH_CACHE and now - _OC_AUTH_CACHE[0] < 10.0:
        return _OC_AUTH_CACHE[1]
    try:
        state = opencode_check()["state"]
    except Exception:  # noqa: BLE001 - describe() must never fail
        state = "error"
    _OC_AUTH_CACHE = (now, state)
    return state


def refresh_opencode() -> None:
    """Drop cached availability/auth state after a settings change."""
    global _OC_CACHE, _OC_AUTH_CACHE
    _OC_CACHE = None
    _OC_AUTH_CACHE = None


def _select_backend() -> str:
    pref = (cfg()["backend"] or "claude").lower()
    if pref not in settings.BACKENDS:
        raise LLMError(f"Unknown backend {pref!r} "
                       f"(use {', '.join(settings.BACKENDS)}).")
    if pref != "auto":
        return pref
    if _cli_available():
        return "claude"
    if _opencode_available():
        return "opencode"
    if _opencode_api_available():
        return "opencode_api"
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
    if backend == "opencode_api":
        return (stored_model("opencode_api", tier)
                or _env("OPENCODE_API_MODEL_FAST" if tier == "fast"
                        else "OPENCODE_API_MODEL")
                or _opencode_api_default(_opencode_api_section()))
    return ""


_LABELS = {"claude": "Claude Code CLI", "anthropic": "Anthropic API",
           "opencode": "OpenCode server", "opencode_api": "OpenCode API"}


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
                 "opencode": _opencode_available(),
                 "opencode_api": _opencode_api_available()}
    try:
        backend = _select_backend()
    except LLMError as e:
        return {"backend": "none", "label": str(e), "ok": False,
                "model_primary": "", "model_fast": "",
                "available": available, "error": str(e),
                "opencode_state": opencode_state(),
                "opencode_api_state": opencode_api_state()}
    return {"backend": backend, "label": backend_label(),
            "ok": backend != "none",
            "model_primary": resolve_model("primary"),
            "model_fast": resolve_model("fast"),
            "available": available,
            "opencode_state": opencode_state(),
            "opencode_api_state": opencode_api_state()}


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
        elif backend == "opencode_api":
            text = _call_opencode_api(prompt, "", model)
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
    if backend == "opencode_api":
        base = _opencode_api_base(_opencode_api_section())
        who = "Go" if base == ZEN_GO_BASE else "Zen"
        models, note = [], ""
        try:
            raw = _http(f"{base}/models", timeout=8.0)
            for item in raw.get("data") or []:
                if not isinstance(item, dict) or not item.get("id"):
                    continue
                mid = item["id"]
                models.append({"id": mid,
                               "label": f"{mid} — {item.get('name') or mid}"})
        except Exception:  # noqa: BLE001 - fall back to the curated list
            note = f"No answer from OpenCode {who} ({base}); type a model id."
        if models:
            note = f"{len(models)} models from OpenCode {who}."
        return {"backend": backend, "models": models or OPENCODE_FALLBACK,
                "note": note}
    if backend == "opencode":
        models, note = [], ""
        base = _opencode_url()
        try:
            raw = _http(f"{base}/provider", timeout=4.0, opencode=True)
        except Exception:  # noqa: BLE001 - fall back to the curated list
            raw = {}
            note = (f"No OpenCode server answered at {base}. "
                    "Start one with `opencode serve`, then refresh.")
        providers = raw.get("all") or []
        connected = raw.get("connected") or []
        seen: set[str] = set()

        def add(only_connected: bool) -> None:
            for prov in providers:
                if not isinstance(prov, dict):
                    continue
                pid = prov.get("id")
                if not pid or (only_connected and connected
                               and pid not in connected):
                    continue
                pmodels = prov.get("models") or {}
                if not isinstance(pmodels, dict):
                    continue
                for mid, meta in pmodels.items():
                    model_id = f"{pid}/{mid}"
                    if model_id in seen:
                        continue
                    seen.add(model_id)
                    models.append({"id": model_id,
                                   "label": f"{pid} / "
                                            f"{(meta or {}).get('name', mid)}"})

        add(True)
        if not models:
            add(False)
        if models:
            who = ", ".join(sorted(connected)) if connected else "all providers"
            note = f"{len(models)} models offered by {who} on {base}."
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

def _call_opencode_api(prompt: str, system: str, model: str,
                       max_tokens: int = MAX_TOKENS) -> str:
    """One call against the hosted OpenCode Zen/Go API (OpenAI-compatible)."""
    section = _opencode_api_section()
    key = _opencode_api_key(section)
    if not key:
        raise LLMError("OpenCode API selected but no Zen/Go key is saved. "
                       "Paste one in Settings → Backend → OpenCode API.")
    base = _opencode_api_base(section)
    model_id = (model.split("/", 1)[1] if "/" in model
                else (model or _opencode_api_default(section)))
    messages = ([{"role": "system", "content": system}] if system else []) + [
        {"role": "user", "content": prompt}]
    try:
        data = _http(f"{base}/chat/completions",
                     body={"model": model_id, "max_tokens": max_tokens,
                           "messages": messages},
                     timeout=CLI_TIMEOUT,
                     headers_extra=_opencode_api_headers(key))
    except LLMHTTPError as e:
        if e.code == 401:
            raise LLMError("OpenCode rejected this Zen/Go API key. Paste a "
                           "valid key in Settings → Backend → OpenCode API.") from e
        if e.code == 403:
            why = _api_error_message(e) or "this key is not covered by the plan"
            raise LLMError(f"OpenCode refused this key: {why}") from e
        raise LLMError(f"OpenCode Zen/Go call failed: {e}") from e
    choices = data.get("choices") or []
    if not choices:
        raise LLMError("OpenCode Zen/Go returned no choices: "
                       f"{json.dumps(data)[:200]}")
    content = (choices[0].get("message") or {}).get("content") or ""
    if isinstance(content, list):
        content = "".join(p.get("text", "") for p in content
                          if isinstance(p, dict))
    if not content.strip():
        raise LLMError(f"OpenCode Zen/Go returned an empty reply for "
                       f"{model_id}.")
    return content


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
    if backend == "opencode":
        if _opencode_available():
            return _call_opencode(prompt, system, model)
    if backend == "opencode_api":
        return _call_opencode_api(prompt, system, model)
    if backend == "anthropic" and _anthropic_key():
        return _call_anthropic(prompt, system, model)
    if backend == "anthropic":
        raise LLMError("Anthropic backend selected but no API key is set. "
                       "Add one in Settings → Backend.")
    if backend == "opencode":
        raise LLMError(
            f"OpenCode backend selected but no server answered at "
            f"{_opencode_url()}. Start one with `opencode serve`.")
    raise LLMError(
        "No LLM backend available: neither the Claude Code CLI (`claude`, "
        "logged in), a reachable OpenCode server (`opencode serve`), an "
        "OpenCode Zen/Go key, nor an ANTHROPIC_API_KEY was found.")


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
