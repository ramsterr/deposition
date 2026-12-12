"""SQLite persistence for completed review sessions.

Every finished analysis is stored (transcripts + findings) so a lawyer can
reopen it later, and per-finding triage decisions (confirm / dismiss) are
persisted alongside it. Zero external dependencies.
"""
from __future__ import annotations

import json
import sqlite3
import threading
from datetime import datetime, timezone

_LOCK = threading.Lock()
_CONN: sqlite3.Connection | None = None


def init(db_path: str) -> None:
    global _CONN
    _CONN = sqlite3.connect(db_path, check_same_thread=False)
    _CONN.row_factory = sqlite3.Row
    with _LOCK:
        _CONN.executescript(
            """
            CREATE TABLE IF NOT EXISTS sessions (
                id TEXT PRIMARY KEY,
                created_at TEXT NOT NULL,
                title TEXT NOT NULL,
                payload TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS reviews (
                session_id TEXT NOT NULL,
                finding_key TEXT NOT NULL,
                decision TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                PRIMARY KEY (session_id, finding_key)
            );
            """
        )
        _CONN.commit()


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def save_session(session_id: str, title: str, payload: dict) -> None:
    with _LOCK:
        _CONN.execute(
            "INSERT OR REPLACE INTO sessions (id, created_at, title, payload) "
            "VALUES (?, ?, ?, ?)",
            (session_id, _now(), title, json.dumps(payload)))
        _CONN.commit()


def _reviews(session_id: str) -> dict[str, str]:
    rows = _CONN.execute(
        "SELECT finding_key, decision FROM reviews WHERE session_id = ?",
        (session_id,)).fetchall()
    return {r["finding_key"]: r["decision"] for r in rows}


def set_review(session_id: str, finding_key: str,
               decision: str | None) -> dict[str, str]:
    with _LOCK:
        if decision in ("confirm", "dismiss"):
            _CONN.execute(
                "INSERT OR REPLACE INTO reviews "
                "(session_id, finding_key, decision, updated_at) "
                "VALUES (?, ?, ?, ?)",
                (session_id, finding_key, decision, _now()))
        else:
            _CONN.execute(
                "DELETE FROM reviews WHERE session_id = ? AND finding_key = ?",
                (session_id, finding_key))
        _CONN.commit()
    return _reviews(session_id)


def get_session(session_id: str) -> dict | None:
    row = _CONN.execute(
        "SELECT id, created_at, title, payload FROM sessions WHERE id = ?",
        (session_id,)).fetchone()
    if not row:
        return None
    payload = json.loads(row["payload"])
    return {
        "id": row["id"],
        "created_at": row["created_at"],
        "title": row["title"],
        "transcripts": payload.get("transcripts", []),
        "result": payload.get("result", {}),
        "reviews": _reviews(session_id),
    }


def list_sessions() -> list[dict]:
    rows = _CONN.execute(
        "SELECT id, created_at, title, payload FROM sessions "
        "ORDER BY created_at DESC").fetchall()
    out = []
    for row in rows:
        payload = json.loads(row["payload"])
        result = payload.get("result", {}) or {}
        transcripts = payload.get("transcripts", []) or []
        reviews = _reviews(row["id"])
        out.append({
            "id": row["id"],
            "created_at": row["created_at"],
            "title": row["title"],
            "sessions": len(transcripts),
            "dates": [t.get("date") for t in transcripts],
            "findings": len(result.get("findings", [])),
            "dismissed": len(result.get("dismissed", [])),
            "filtered": len(result.get("filtered", [])),
            "confirmed": sum(1 for d in reviews.values() if d == "confirm"),
            "triaged": len(reviews),
            "stats": result.get("stats", {}),
        })
    return out


def delete_session(session_id: str) -> bool:
    with _LOCK:
        cur = _CONN.execute("DELETE FROM sessions WHERE id = ?", (session_id,))
        _CONN.execute("DELETE FROM reviews WHERE session_id = ?",
                      (session_id,))
        _CONN.commit()
    return cur.rowcount > 0
