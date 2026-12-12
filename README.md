# Sworn — Deposition Contradiction Analyzer

Upload two or more sworn transcripts from the same witness. Sworn
re-examines every witness statement across sessions, separates real
contradictions from imprecision, and scores each finding with a
deterministic rule engine you can audit line by line.

<img width="3320" height="2064" alt="image" src="https://github.com/user-attachments/assets/c5318edb-fa79-4f47-82a2-4e1850f4b394" />


---

## Quick start (one command)

```bash
./run.sh
```

Then open **http://127.0.0.1:8321** (the script tries to open it for you)
and click **Load the sample case** to see a full demonstration without
preparing any files.

Requirements:

- **Python 3** (`python3` on PATH) — the script creates a venv and installs
  `fastapi` + `uvicorn` on first run.
- **An LLM backend — pick one (or several) of three:**
  - a locally logged-in **Claude Code CLI** (`claude` on PATH — the app
    shells out to `claude -p` non-interactively; this is the default), **or**
  - an **`ANTHROPIC_API_KEY`** in the environment (direct Anthropic API),
    **or**
  - an **OpenCode login** (`opencode auth login`, then `opencode serve
    --port 4096` in another terminal — the app talks to that server’s
    HTTP API and never touches your credentials).

`LLM_BACKEND=auto|claude|anthropic|opencode` selects one explicitly; the
default `auto` prefers the Claude CLI, then a reachable OpenCode server,
then an API key. Model choice per backend: `DEPOSITION_MODEL(_FAST)` for
the CLI, `ANTHROPIC_MODEL(_FAST)` for the API, `OPENCODE_MODEL(_FAST)`
(as `provider/model`, e.g. `opencode/claude-haiku-5-5`) for OpenCode.
The optional `_FAST` variants serve the high-volume screening passes.
See “Notes and limits” for the full knob list.

No other setup and no build step. Finished analyses are kept in a local
SQLite file (`data/sworn.db`) so you can reopen a review later.

---

## The three conflict types

| Type | Meaning | Example | How Sworn treats it |
|---|---|---|---|
| **Direct** | One answer explicitly refutes the other. | “I was home all night” vs “I stepped out around 7” | Red chip, front and center |
| **Inferential** | Each answer sounds fine alone; they cannot both be true once connected. | “I went to sleep at 10” vs “I was up until midnight” | Amber chip, shown with the bridge that makes them incompatible |
| **Imprecision (false positive)** | The difference is ordinary human recall, not a change of story. | “Around 8” vs “8:05” | Grey, collapsed in a “dismissed” drawer under the findings — kept out of the lawyer’s way, but inspectable |

---

## Architecture

```
txt files (2+)                      transcripts never leave the machine
    │
    ▼
[parse]      Q./A. turns, speaker labels, line numbers, continuation lines
    │
    ▼  LLM pass 1 (per chunk)
[extract]    atomic factual assertions from each witness answer
    │
    ▼  LLM pass 2 (exhaustive chunk-pair windows across sessions)
[pair]       candidate conflicts, inclusive on purpose
    │
    ▼  LLM pass 3 (one focused call per candidate, with full Q&A context)
[classify]   direct | inferential | false_positive + cited quotes
    │         (the model is forbidden from producing any number)
    ▼
[score]      deterministic feature engine — server/confidence.py
    │
    ▼
findings: typed chips, confidence + point-by-point breakdown,
transcript viewer with highlighted turns
```

Call volume is deliberately unrestricted (the take-home allows unlimited
calls): retrieval is exhaustive over cross-session windows, and every
candidate is classified with the full question context. Any single failed
call is retried, then skipped — it can never kill an analysis.

### Latency architecture

Every backend call carries fixed overhead (the Claude Code CLI process
startup plus its own ~13k-token preamble costs 5-8s before any real work),
so total time is `(calls x per-call latency) / concurrency`. The pipeline
is therefore built to make **fewer, bigger calls**, without giving up the
exhaustive guarantee:

- **Extraction windows pack 28 turns per call** (was 14).
- **Pairing windows pack 48 assertions per side** (was 20). Coverage is
  identical — the windows tile the full cross-session assertion space, so
  every pair is still examined exactly once; only the call count drops.
- **Classification runs 6 candidates per call**, each item keeping its full
  Q&A context. Any item a batch fails to return, mis-indexes, or types
  invalidly is re-run **individually** — a batch failure can never silently
  lose a candidate (the pre-batching code did one call per candidate and
  silently dropped malformed replies).
- **Calls run 6 at a time** (`LLM_CONCURRENCY`, was 4).
- **Two model tiers**: `DEPOSITION_MODEL` for classification (the
  quality-critical pass), optional `DEPOSITION_MODEL_FAST` (e.g. `haiku`)
  for the high-volume extraction/pairing screening passes.
- Job stats include `llm_seconds` (backend busy time) next to `llm_calls`,
  so the progress view shows what the backend actually cost.

## Confidence scores — my logic, not the model’s

The hard rule: **no confidence number ever comes from the LLM.** The
model is never asked for one and any number it volunteers is discarded.
Scores are computed in `server/confidence.py` from measurable features of
the transcript text:

| Feature | Points | What is measured |
|---|---|---|
| Base by type | 45 / 37 / 42 | direct / inferential / false_positive priors |
| Negation asymmetry | +16 (−8 if absent in a “direct”) | negation cues in one answer but not the other |
| Conflicting times | +18 direct, +12 inferential | clock times parsed to minutes-since-midnight, compared across a.m./p.m. frames |
| Near-agreeing values | −14 hedged, −5 bare | deltas inside a 15-minute / 25% tolerance |
| Hedging | −6, or +12 for a dismissal | hedges tied to a number (“around 8”), not idioms (“no question about it”) |
| Shared named subject | +8 | proper nouns present in both answers |
| Strong overlap | +6 | content-word Jaccard ≥ .30 |
| Absolutes | +6 | “never / all night / definitely” |
| Weak-support check | −10 | a “direct” with no negation, numbers, or overlap |
| Suspicious dismissal | −15 | a “false positive” with an unhedged >60-minute gap — flagged for review |

Clamped to 4–97. Every point of every score is shown in the UI as a
breakdown table with the evidence string for each feature, so a lawyer
(you, or the grader) can audit any number in seconds. The engine is
covered by `tests/test_confidence.py` (22 checks: cue extraction, time
parsing including “ten o’clock”-vs-“midnight”, tolerance behavior,
suspicious-dismissal flagging, parsing).

```bash
python3 tests/test_confidence.py     # no LLM needed, runs offline
```

## What I changed vs. the original, and why

**Changed**
- **One undifferentiated pass → a four-stage pipeline.** The original
  threw both transcripts at Claude once and trusted whatever came back.
  Retrieval (find candidates), semantics (classify), and measurement
  (scoring) are now separate stages with separate prompts, because each
  fails differently and each deserves different scrutiny.
- **The taxonomy is baked into the prompts.** The classification pass
  carries full definitions plus examples of all three types, including
  instruction to prefer *inferential* over *direct* when torn, and to
  dismiss estimated language that doesn’t change the material story.
- **Confidence is mine, not the model’s.** See above.
- **False positives are architecturally second-class.** They leave the
  main findings list and live in a collapsed “dismissed” drawer — out of
  the lawyer’s way, one click away if disputed. The engine can even flag
  a dismissal it finds suspicious.
- **2+ transcripts, not exactly 2.** Pairing, the viewer, and the stats
  handle any number of sessions.
- **A real review workspace.** A matter header with session dates, tab
  counts (Actionable / Direct / Inferential / False positives), a
  confidence floor slider, and a pipeline banner that shows what the
  engine actually did. Each finding is a card with a confidence ring,
  rank, dated quote rows with line citations, Confirm/Dismiss triage, and
  a "Why?" panel containing the full point-by-point breakdown. Beside it,
  side-by-side transcript panes tint every cited line by type; click a
  finding to jump to its lines, click a tinted line to jump back. A
  status bar tracks statements, assertions, uncon­tested segments and
  pending reviews. JSON export anywhere; `#session=<id>` links are
  refresh-safe.
- **A session library.** Every completed analysis is stored locally with
  its transcripts, findings and your triage decisions. The Sessions
  drawer lists matters by date, finding count and confirmation state;
  reopen one, or delete it, without re-running the model.
- **Failure is graceful.** Malformed model output is retried with a
  strict-JSON reminder, then skipped; one bad call can’t sink the case.

**Deliberately left alone**
- The product shape: two-plus transcripts in, colour-coded findings out.
  That part of the original was right.
- No auth, no cloud, no deployment config. A single-machine tool for
  privileged material is a feature here — transcripts never leave the
  machine; the only persistence is a local SQLite file.

## Repo layout

```
run.sh                    one-command launcher
server/parser.py          deposition Q&A parser (numbered lines, Q./A.,
                          speaker labels, BY MR./MS. counsel markers)
server/llm.py             three LLM backends: Claude Code CLI, direct
                          Anthropic API, and the OpenCode server API
server/pipeline.py        extract -> pair -> classify prompts and staging
server/confidence.py      the deterministic scoring engine
server/storage.py         SQLite session library + triage persistence
server/app.py             FastAPI: upload, background job, results API
web/                      hand-built review workspace (no build step)
samples/                  demo case: Dana Whitfield, two sessions
stress/                   generated benchmark case (two sessions, planted
                          conflicts) built by tests/make_stress.py
tests/test_confidence.py  engine self-test (offline)
tests/test_parser.py      parser self-test across the four formats (offline)
tests/make_stress.py       regenerates stress/ (offline)
tests/run_stress.py       end-to-end benchmark on stress/ (needs the LLM)
tests/run_real_cases.py   end-to-end run of real-stress/<case>/ (needs the LLM)
```

## Supported transcript formats

The parser auto-detects one of four on-ramps per file, so real-world
uploads don't need to be court-reporter clean:

| Format | Example |
|---|---|
| Classic numbered Q./A. | `12 Q. Where were you?` / `13 A. Home all night.` |
| Labelled dialogue | `Q:` / `A:` / `QUESTION:` / `ANSWER:` (with or without line numbers, inline dialogue on one line works) |
| Speaker labels | `MR. DELGADO:` / `DANA WHITFIELD:` / `THE WITNESS:` / `INTERVIEWER:` / `INTERVIEWEE:` — counsel detected by `MR./MS./DR.` prefixes, the witness identified by average answer length |
| Narrative prose | No markers at all: paragraphs become witness statements; very long paragraphs are sentence-chunked |

`[00:12:31]` timestamps and page furniture are stripped automatically.

## Session dates

Each transcript's date is detected from the header (“Wednesday, March
18, 2026”) or the filename (“session 01 2025 02 20” → 2025-02-20), shown
next to every quote, and passed to the model so it reasons about
chronology correctly. Every uploaded file also gets an editable **date
picker** in the upload list — set or override the date before analysis.

## The review workspace

1. **Upload.** Two or more `.txt` transcripts from the same witness; each
   row shows a detected, editable deposition date and an optional matter
   title.
2. **Watch it work.** The progress page streams real stage status —
   parse, extract, pair, classify, score — with counts and the live elapsed
   time.
3. **Review.** The workspace opens on the **Actionable** tab. Each card
   carries a confidence ring and rank, the two conflicting answers with
   their dates and line citations, Confirm/Dismiss buttons, and a **Why?**
   panel showing the conflict analysis plus the full point-by-point
   confidence breakdown. **Show in transcripts** scrolls and flashes the
   exact source lines in the side-by-side panes; clicking a tinted line
   selects the card back. The **False positives** tab keeps dismissed
   imprecision inspectable but out of the way. A confidence slider hides
   low-score findings without deleting them.
4. **Save state.** Triage decisions post to the session store immediately;
   reloading the page, or reopening the matter days later, shows the same
   decisions. **Audit JSON** exports the session, findings and reviews in
   one file.

Everything below the top bar is local: transcripts, findings and review
decisions live in `data/sworn.db` on this machine.

## Notes and limits

- Non-English transcripts are not specially handled; the model will
  attempt them, but the cue-based scoring engine is English-oriented.
- Word-clock times (“ten o’clock”) are resolved to a.m./p.m. from evening
  context and flagged as assumptions in the evidence strings; explicit
  `8:05 p.m.`-style times are always certain.
- **Tuning knobs** (defaults are the recommended values):
  `LLM_CONCURRENCY` (6), `EXTRACT_CHUNK` (28), `PAIR_CHUNK` (48),
  `CLASSIFY_BATCH` (6), `LLM_TIMEOUT_S` (180). Setting
  `EXTRACT_CHUNK=14 PAIR_CHUNK=20 CLASSIFY_BATCH=1 LLM_CONCURRENCY=4`
  reproduces the pre-batching behaviour for A/B comparison.
- **Backend selection and models**:
  `LLM_BACKEND` (`auto` | `claude` | `anthropic` | `opencode`);
  `ANTHROPIC_API_KEY` + `ANTHROPIC_MODEL(_FAST)` for the direct API;
  `OPENCODE_SERVER_URL` (default `http://127.0.0.1:4096`),
  `OPENCODE_MODEL(_FAST)` as `provider/model`, and optional
  `OPENCODE_SERVER_USERNAME`/`OPENCODE_SERVER_PASSWORD` for a
  password-protected `opencode serve`. The OpenCode backend surfaces
  provider errors verbatim — if a model is console-disabled for your
  workspace the finding pipeline reports that message instead of failing
  silently.
- `PORT=…` overrides the default port 8321; `DEPOSITION_MODEL=…` pins a
  specific model on the CLI backend, `DEPOSITION_MODEL_FAST=…` pins a
  faster one for the screening passes.
