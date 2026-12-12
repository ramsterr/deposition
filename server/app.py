"""FastAPI app: upload, background analysis job, results + transcript viewer."""
from __future__ import annotations

import asyncio
import os
import re
import uuid
from pathlib import Path

from datetime import date as _date

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import llm, logging_setup, settings, storage
from .parser import parse_transcript
from .pipeline import run_analysis

ROOT = Path(__file__).resolve().parent.parent
WEB_DIR = ROOT / "web"
SAMPLES_DIR = ROOT / "corpus" / "samples"
DATA_DIR = ROOT / "data"
DATA_DIR.mkdir(exist_ok=True)
logging_setup.setup(DATA_DIR)
storage.init(str(DATA_DIR / "sworn.db"))

app = FastAPI(title="Sworn - Deposition Contradiction Analyzer")
app.mount("/assets", StaticFiles(directory=str(WEB_DIR)), name="assets")

JOBS: dict[str, dict] = {}

STAGES = [
    ("parse", "Parsing transcripts"),
    ("extract", "Extracting factual assertions"),
    ("pair", "Cross-matching between sessions"),
    ("classify", "Classifying conflicts"),
    ("score", "Scoring with the deterministic engine"),
]


class FileIn(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    text: str = Field(min_length=1)
    date: str | None = None  # ISO YYYY-MM-DD, user-supplied, optional


class AnalyzeIn(BaseModel):
    files: list[FileIn] = Field(min_length=2)
    title: str | None = Field(default=None, max_length=160)


class ReviewIn(BaseModel):
    key: str = Field(min_length=1, max_length=400)
    decision: str | None = None  # 'confirm' | 'dismiss' | None (clear)


class SettingsIn(BaseModel):
    backend: str | None = Field(default=None, max_length=20)
    claude: dict | None = None
    anthropic: dict | None = None
    opencode: dict | None = None
    opencode_api: dict | None = None


class OpenCodeLoginIn(BaseModel):
    backend: str | None = Field(default=None, max_length=20)
    provider: str | None = Field(default=None, max_length=20)
    server_url: str | None = Field(default=None, max_length=200)
    api_key: str | None = Field(default=None, max_length=400)
    username: str | None = Field(default=None, max_length=200)
    password: str | None = Field(default=None, max_length=400)


def _safe_name(name: str) -> str:
    base = os.path.basename(name)
    base = re.sub(r"\.(txt|text)$", "", base, flags=re.I)
    return re.sub(r"[_\-]+", " ", base).strip()[:80] or "transcript"


def _new_job() -> dict:
    return {
        "id": uuid.uuid4().hex[:12],
        "status": "queued",
        "stages": [{"key": k, "label": lbl, "status": "pending", "detail": ""}
                   for k, lbl in STAGES],
        "error": None,
        "result": None,
        "transcripts": None,
    }


def _valid_date(value: str | None) -> str | None:
    if not value:
        return None
    try:
        return _date.fromisoformat(value.strip()).isoformat()
    except ValueError:
        return None


def _default_title(transcripts) -> str:
    first = transcripts[0].name
    first = first[:1].upper() + first[1:] if first else "Deposition review"
    if len(transcripts) > 1:
        return f"{first} — {len(transcripts)} sessions"
    return first


@app.get("/api/health")
async def health():
    state = llm.describe()
    return {"ok": bool(state.get("ok")), "backend": state.get("label", "none"),
            "state": state}


def _settings_view() -> dict:
    return {"settings": settings.redacted(), "effective": llm.describe(),
            "env": settings.env_flags()}


@app.get("/api/settings")
async def get_settings():
    return _settings_view()


@app.put("/api/settings")
async def put_settings(body: SettingsIn):
    try:
        settings.save(body.model_dump(exclude_none=True))
    except ValueError as e:
        raise HTTPException(400, str(e)) from e
    return _settings_view()


@app.post("/api/settings/test")
async def test_settings():
    return await asyncio.to_thread(llm.probe)


@app.post("/api/opencode/login")
async def opencode_login(body: OpenCodeLoginIn):
    """Validate OpenCode credentials, save them on success, report the state."""
    target = (body.backend or "opencode").strip().lower()
    if target not in ("opencode", "opencode_api"):
        raise HTTPException(400, "Unknown OpenCode backend.")
    overrides = {k: v.strip()
                 for k, v in body.model_dump(exclude_none=True).items()
                 if k != "backend" and isinstance(v, str) and v.strip()}
    check = (llm.opencode_api_check if target == "opencode_api"
             else llm.opencode_check)
    status = await asyncio.to_thread(check, overrides)
    if status.get("ok"):
        if overrides:
            try:
                settings.save({target: overrides})
            except ValueError as e:
                raise HTTPException(400, str(e)) from e
            llm.refresh_opencode()
        models = await asyncio.to_thread(llm.list_models, target)
        status = dict(status, saved=bool(overrides),
                      models=len(models.get("models") or []))
    else:
        status = dict(status, saved=False, models=0)
    return {**status, **_settings_view()}


@app.get("/api/models")
async def list_models(backend: str = ""):
    return await asyncio.to_thread(llm.list_models, backend)


@app.get("/api/sample-files")
async def sample_files():
    files = sorted(SAMPLES_DIR.glob("*.txt"))
    return {"files": [{"name": f.name, "text": f.read_text(encoding="utf-8")}
                      for f in files]}


@app.post("/api/analyze")
async def analyze(payload: AnalyzeIn):
    if len(payload.files) < 2:
        raise HTTPException(400, "Upload at least two transcripts.")

    job = _new_job()
    JOBS[job["id"]] = job
    job["title"] = (payload.title or "").strip() or None
    transcripts = []
    for f in payload.files:
        t = parse_transcript(f.text, _safe_name(f.name))
        override = _valid_date(f.date)
        if override:
            t.date = override
        transcripts.append(t)
    for t in transcripts:
        if not t.turns:
            raise HTTPException(
                400, f"No readable text found in '{t.name}'. "
                     "Is the file empty?")
    job["transcripts"] = [t.to_dict() for t in transcripts]
    job["stages"][0] = {"key": "parse", "label": "Parsing transcripts",
                         "status": "done",
                         "detail": (f"{len(transcripts)} transcripts, "
                                    f"{sum(len(t.answers) for t in transcripts)} "
                                    "witness statements")}

    def progress(key: str = "", detail: str = ""):
        for st in job["stages"]:
            if st["key"] == key:
                st["status"] = "active" if key else st["status"]
                st["detail"] = detail or st["detail"]

    async def work():
        current_stage = {"key": None}
        job["status"] = "running"

        def prog(key: str = "", detail: str = ""):
            # pipeline signals a stage start with just key; details refresh
            if key and key != current_stage["key"]:
                if current_stage["key"]:
                    for st in job["stages"]:
                        if st["key"] == current_stage["key"]:
                            st["status"] = "done"
                current_stage["key"] = key
                for st in job["stages"]:
                    if st["key"] == key:
                        st["status"] = "active"
                        st["detail"] = detail or ""
            elif detail:
                for st in job["stages"]:
                    if st["key"] == current_stage["key"]:
                        st["detail"] = detail

        try:
            result = await run_analysis(transcripts, prog)
            job["result"] = result
            job["status"] = "done"
            for st in job["stages"]:
                st["status"] = "done"
            title = job.get("title") or _default_title(transcripts)
            job["title"] = title
            storage.save_session(
                job["id"], title,
                {"transcripts": job["transcripts"], "result": result})
        except Exception as e:  # noqa: BLE001 - surface any failure to the UI
            job["status"] = "error"
            job["error"] = f"{type(e).__name__}: {e}"
            for st in job["stages"]:
                if st["status"] == "active":
                    st["status"] = "error"

    asyncio.create_task(work())
    return {"job_id": job["id"]}


@app.get("/api/job/{job_id}")
async def get_job(job_id: str):
    job = JOBS.get(job_id)
    if not job:
        raise HTTPException(404, "Unknown job id.")
    return job


@app.get("/api/sessions")
async def list_sessions():
    return {"sessions": storage.list_sessions()}


@app.get("/api/sessions/{session_id}")
async def get_session(session_id: str):
    session = storage.get_session(session_id)
    if not session:
        raise HTTPException(404, "Unknown session id.")
    return session


@app.patch("/api/sessions/{session_id}/review")
async def review_session(session_id: str, body: ReviewIn):
    if not storage.get_session(session_id):
        raise HTTPException(404, "Unknown session id.")
    decision = body.decision if body.decision in ("confirm", "dismiss") \
        else None
    reviews = storage.set_review(session_id, body.key, decision)
    return {"reviews": reviews}


@app.delete("/api/sessions/{session_id}")
async def delete_session(session_id: str):
    if not storage.delete_session(session_id):
        raise HTTPException(404, "Unknown session id.")
    return {"deleted": True}


@app.get("/")
async def index():
    return FileResponse(WEB_DIR / "index.html")


@app.exception_handler(Exception)
async def on_error(request, exc):
    return JSONResponse({"detail": str(exc)}, status_code=500)
