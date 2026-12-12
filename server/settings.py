"""Runtime model settings — backend, credentials and per-tier models.

Editable from the UI, persisted to ``data/settings.json`` (owner-only, and
``data/`` is git-ignored). Any empty stored value falls back to the
environment, so existing ``LLM_BACKEND`` / ``ANTHROPIC_API_KEY`` launches keep
working untouched.

Secrets are write-only: they are stored here and handed to ``llm`` but never
returned by the API — ``redacted()`` exposes only whether a key is set and
its last four characters.
"""
from __future__ import annotations

import json
import os
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
PATH = DATA_DIR / "settings.json"

BACKENDS = ("auto", "claude", "anthropic", "opencode", "opencode_api")

DEFAULTS: dict = {
    "backend": "claude",
    "claude": {"primary_model": "", "fast_model": ""},
    "anthropic": {"api_key": "", "base_url": "",
                  "primary_model": "", "fast_model": ""},
    "opencode": {"server_url": "", "api_key": "", "username": "",
                 "password": "", "primary_model": "", "fast_model": ""},
    "opencode_api": {"provider": "zen", "api_key": "",
                     "primary_model": "", "fast_model": ""},
}

SECRETS = {"anthropic": ("api_key",), "opencode": ("api_key", "password"),
           "opencode_api": ("api_key",)}

_LOCK = threading.Lock()
_CACHE: dict | None = None
_STAMP: tuple[float, int] | None = None


def _blank() -> dict:
    return json.loads(json.dumps(DEFAULTS))


def _merge(base: dict, incoming: dict) -> dict:
    """Deep-merge known sections/keys only; unknown keys are discarded."""
    for section, fields in DEFAULTS.items():
        if section == "backend":
            continue
        chunk = incoming.get(section)
        if not isinstance(chunk, dict):
            continue
        for field in fields:
            value = chunk.get(field)
            if isinstance(value, str):
                base[section][field] = value.strip()
    backend = incoming.get("backend")
    if isinstance(backend, str) and backend.strip():
        base["backend"] = backend.strip().lower()
    return base


def _stamp() -> tuple[float, int] | None:
    try:
        st = PATH.stat()
        return (st.st_mtime, st.st_size)
    except OSError:
        return None


def load() -> dict:
    """Current settings, merged over defaults. Cached until the file changes."""
    global _CACHE, _STAMP
    stamp = _stamp()
    with _LOCK:
        if _CACHE is not None and stamp == _STAMP:
            return _CACHE
        data = _blank()
        if stamp is not None:
            try:
                raw = json.loads(PATH.read_text(encoding="utf-8"))
                if isinstance(raw, dict):
                    data = _merge(data, raw)
            except (OSError, ValueError):
                data = _blank()
        _CACHE, _STAMP = data, stamp
        return data


def _write(data: dict) -> None:
    DATA_DIR.mkdir(exist_ok=True)
    tmp = PATH.with_suffix(".json.tmp")
    payload = json.dumps(data, indent=2, sort_keys=True)
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, payload.encode("utf-8"))
        os.fsync(fd)
    finally:
        os.close(fd)
    os.chmod(tmp, 0o600)
    os.replace(tmp, PATH)


def save(patch: dict) -> dict:
    """Validate and persist a partial update; returns the stored settings."""
    global _CACHE, _STAMP
    with _LOCK:
        current = _blank()
        if PATH.exists():
            try:
                raw = json.loads(PATH.read_text(encoding="utf-8"))
                if isinstance(raw, dict):
                    current = _merge(current, raw)
            except (OSError, ValueError):
                pass
        merged = _merge(current, patch)
        backend = merged["backend"]
        if backend not in BACKENDS:
            raise ValueError(
                f"Unknown backend {backend!r}; use one of {', '.join(BACKENDS)}.")
        _write(merged)
        _CACHE, _STAMP = merged, _stamp()
        return merged


def _hint(secret: str) -> str:
    if not secret:
        return ""
    tail = secret[-4:] if len(secret) > 8 else ""
    return f"••••{tail}"


def redacted() -> dict:
    """Settings safe to send to the browser: no secret values."""
    data = load()
    out = {"backend": data["backend"]}
    for section, fields in DEFAULTS.items():
        if section == "backend":
            continue
        out[section] = {}
        for field in fields:
            value = data[section].get(field, "")
            if field in SECRETS.get(section, ()):
                out[section][f"has_{field}"] = bool(value)
                out[section][f"{field}_hint"] = _hint(value)
            else:
                out[section][field] = value
    return out


def env_flags() -> dict:
    """Which credentials are already present in the environment."""
    return {
        "anthropic_key": bool(os.environ.get("ANTHROPIC_API_KEY")),
        "opencode_url": bool(os.environ.get("OPENCODE_SERVER_URL")),
        "opencode_api_key": bool(os.environ.get("OPENCODE_API_KEY")),
        "llm_backend": os.environ.get("LLM_BACKEND", ""),
    }
