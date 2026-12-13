# CrossCheck — Deposition Contradiction Finder

Compare two or more transcripts from the **same witness**, find where their story changed,
and tell the lawyer **what kind** of change it is:

| Type | Meaning | Where it lands in the UI |
|---|---|---|
| **Direct** | The two statements flatly oppose each other — cannot both be true on their face ("I was home all night" vs "I stepped out around 7"). | Red — top of the findings view |
| **Inferential** | Each sounds fine alone, but together they can't both be true ("I went to sleep at 10" vs "I was up until midnight"). | Amber — findings view |
| **False positive** | Looks like a clash, but rounding, hedging, or imprecision dissolves it ("around midnight" vs "about 1 a.m."). | Slate — collapsed **Dismissed as false positives** drawer |
| **Filtered (consistent)** | The witness said the same thing both times — same figures, same account, possibly different words ("around 8" vs "8:05"). | Grey — collapsed **Filtered** drawer |

Every finding carries a **confidence score computed by local, deterministic rules** — never
passed through from the model — with a per-finding breakdown you can read in one click.

---

## Run it in one command

Copy this line and paste it into a terminal — clone, install, build, and launch in one go:

```bash
git clone -b courtroom-ui https://github.com/ramsterr/deposition.git && cd deposition && npm start
```

That single command clones the repository, installs the Node dependencies, builds the
frontend, starts the server, and opens the app at **http://localhost:3000**. If port 3000 is
already taken by another dev server, it automatically slides to the next free port and opens
the exact URL — you never end up looking at the wrong app. Press **Ctrl+C** in the terminal to
stop it.

Requirements: **Node 18+**, **npm**, and **git**. No database, no Docker, and no API key —
with an empty configuration the app runs in heuristic-only mode. Click **“Load the demo
case”** to see three seeded depositions (the Colvin matter) analyzed immediately; it covers
all three types.

> Already cloned? Just run `npm start` from the repository root. To use `main` after the
> branch is merged, drop `-b courtroom-ui` from the clone command.

Latency: candidate pairs are batched (8 per call) and classified **5 batches in parallel**;
an LLM outage degrades to heuristic-only mode instead of failing the analysis.

---

## Screens

The four screens follow the review flow, from opening a matter to reopening the record later.

### 1. Open a review

Matter details and two or more transcripts — paste them or upload `.txt`, `.md`, or `.pdf`.

![CrossCheck review setup](docs/screenshots/01-review-setup.png)

### 2. Watch the pipeline

Chunking, cross-transcript retrieval, classification, and local scoring stream live.

![CrossCheck pipeline progress](docs/screenshots/02-pipeline-progress.png)

### 3. Read the findings

Typed findings with confidence meters, side-by-side passages, highlighted decisive language,
and one-click score arithmetic. False positives and consistent pairs stay in collapsed,
auditable drawers.

![CrossCheck findings](docs/screenshots/03-findings.png)

### 4. Reopen past sessions

Every completed run lands on the docket with its counts, provider mode, and source documents,
so the record survives tab closes and server restarts.

![CrossCheck past sessions](docs/screenshots/04-past-sessions.png)

---

### Configure an LLM provider

Click the **provider chip in the top bar** — a settings dialog lets you pick a provider,
paste a key, and choose a model, with **no restart needed**. Keys are validated before
they apply and are kept in memory for that server process only (never written to disk).
For persistence across restarts, copy `.env.example` to `.env` instead:

1. **OpenCode API** — set `OPENCODE_API_KEY` (OpenCode's OpenAI-compatible gateway).
   Default model is **`minimax-m3`** — fast and cheap, picked for low latency. OpenCode runs
   **two catalogs**: **Zen** (`https://opencode.ai/zen/v1`) and **Go** (`…/zen/go/v1`); the
   settings picker merges both and routes each model's chat calls to the gateway that serves
   it, so Go-only models like `minimax-m3.1-flash`, `hy4`, `grok-4.7`, or `gpt-6-luna` are
   selectable. To boot on a Go model via `.env`, set `OPENCODE_MODEL=minimax-m3.1-flash`
   and `OPENCODE_GATEWAY=go` (the settings picker does this per model automatically).
2. **Claude Code local login** — nothing to set. If the `claude` CLI is installed and logged
   in (subscription OAuth), CrossCheck uses it automatically. Optionally pin
   `CLAUDE_CODE_MODEL`.
3. **Anthropic API** — set `ANTHROPIC_API_KEY` (+ optional `ANTHROPIC_MODEL`).
4. **Heuristic only** — no LLM at all; local rules classify and findings are labeled as such.

Without any key the app still runs end-to-end in heuristic-only mode. Force a specific
provider at boot with `LLM_PROVIDER=opencode|claude-code|anthropic|heuristic`. The active
provider is shown in the top bar; `/api/provider` reports the same, and `POST /api/provider`
switches it at runtime.

Every completed analysis is appended verbatim to `logs/runs.jsonl` (gitignored) and
served back as `GET /api/runs` (summaries, newest first) and `GET /api/runs/:id` (full
findings, both dismissed piles, quotes, **and the source transcripts**) — so a result can
be inspected even after the browser tab that streamed it is closed. The source text is kept
with the result so the document reader and archived sessions remain auditable. Like the
findings, it stays on this machine and the log is gitignored.

---

## The courtroom interface

The UI is built around a walnut-and-parchment courtroom motif: wood-grain top bar and
footer, brass rules, legal seals, scales of justice, gavel, law book, and column marks drawn
as inline SVG (no external assets, no icon-font dependency). The three finding types keep
their semantic colours — oxblood for direct, amber for inferential, slate for false
positives, muted brass-grey for consistent passages — so the theme never makes the evidence
harder to read.

- **Review** — the setup page keeps the whole flow on one screen: matter details, pasted or
  uploaded transcripts, live pipeline progress, then findings sorted by confidence.
- **Past sessions** — every completed run is listed on a docket with case, witness, date,
  finding counts, and provider mode. Open a session to reopen the exact findings, score
  arithmetic, dismissed piles, and source documents. Sessions survive tab closes and server
  restarts because they are read from `logs/runs.jsonl`.
- **Documents** — the reader shows each source transcript as the engine saw it, with every
  compared passage highlighted by type. Click a highlight to inspect the rationale, the
  counterpart passage, guardrails, and the full score arithmetic without leaving the
  transcript. Highlight types can be toggled with the legend so a reader can isolate direct
  contradictions or audit the dismissed material.

---

## How it works

```
transcripts (2+) ─► chunker ─► TF-IDF vector index          (RAG retrieval)
                                    │
                        cross-transcript candidate pairs
                        (cosine + salient-token anchors)
                                    │
                        LLM classification, batched       (categorical only:
                        with retrieval-augmented context    type, subject,
                                    │                        rationale — no scores)
                        local feature extraction
                        + confidence scoring + guardrails
                                    │
                     findings (direct / inferential) + false positives + filtered (consistent)
```

### 1. Chunking (`server/pipeline/chunker.js`)
Deposition Q&A turns (or prose paragraphs) become passages of ~350–600 characters. A turn is
never split mid-QA — the *question* carries the topic context that retrieval relies on.

### 2. Retrieval (`server/pipeline/retrieve.js`)
Every passage is embedded locally with TF-IDF over the case corpus. For each passage we
retrieve the top-k most similar passages **from the other transcripts only** — a witness
contradicting themselves *across* depositions is the whole point. A second lexical channel
anchors pairs that share salient tokens (clock times, numbers, dates, proper nouns), which
catches the hard case where the *answers* diverge but the *questions* were about the same
fact. This is the RAG: the model only ever sees focused, relevant passage pairs, never whole
transcripts — bounded cost, focused context, and candidate pairs a human can audit.

### 3. LLM classification (`server/pipeline/classify.js`)
The system prompt teaches the three-type taxonomy with definitions, hard rules, and few-shot
examples — including explicit instructions on what a *false positive* looks like (rounding,
hedging, different time frames) and a preference for false_positive when in doubt: an
impeachment exhibit that collapses in front of a judge is worse than a missed flag. Pairs are
batched (8 per call). The model returns **only** a categorical type, a subject, a rationale,
and short *verbatim* key phrases; the prompt forbids confidence numbers, and the code
validates that returned key phrases actually exist in the source passages (anything
non-verbatim is dropped — the model never supplies quotes, so it can't fabricate any).

### 4. Local confidence scoring (`server/pipeline/score.js`) — the hard rule
Confidence comes **only** from deterministic text features of the two passages. The LLM's
label contributes at most a fixed agreement bonus (+12 when its categorical label matches the
local evidence) — never a number of its own.

Every score is a visible sum. For direct/inferential findings:

| Feature | Evidence captured | Weight (direct / inferential) |
|---|---|---|
| Type prior | base for the category | 38 / 28 |
| Topic overlap | TF-IDF cosine of the passages | +20 / +18 |
| Negation contrast | negation present on one side only | +22 / +8 |
| Conflicting values | comparable times/counts beyond tolerance, adjusted for hedging | +20 / +14 |
| Hedged language | "around", "I think", "roughly"… | −18 / −12 |
| Classifier agreement | local features match the LLM's label | +12 / +12 |

False-positive dismissals are scored as *confidence in the dismissal*: base 42, +28 for a
detected rounding/tolerance match or topic mismatch, +14 for hedged language, −18 for real
conflicting values, +8 for agreement. Bands: **≥75 High, 50–74 Moderate, <50 Low**, clamped to
8–97 (never fake certainty). Every row — feature, evidence, points — is rendered in the
“Why this score?” table on each card and included in the exported report.

### 5. Guardrails & the two dismissed piles
Local rules can **veto the LLM**, and each veto names the pile it lands in:
- **Rounding tolerance** (≤5 min for clock times, "around 8" vs "8:05") → **filtered** as
  *consistent*: the witness said the same thing.
- **Subject mismatch** (topic overlap < 5%) → **filtered**: unrelated passages, no fact in
  dispute.
- **Hedging** (a real-looking clash whose only difference rests on vague language) → **false
  positive**: it looked like a contradiction and collapses.
Dismissed pairs never reach the main view even when the model is confident; conversely, no
finding is ever *promoted* by local rules against the model's call — when in doubt, the
lawyer sees fewer, better flags. The LLM prompt teaches the same four-way taxonomy:
`direct` / `inferential` / `false_positive` / `consistent`.

### 6. UI
A lawyer can use it without me in the room: paste or upload (.txt/.md/.pdf) two or more
transcripts, hit **Find contradictions**, watch live pipeline progress, then read findings
sorted by confidence — typed chips, side-by-side passages with the decisive words
highlighted, one-click score explanations, and false positives collapsed out of sight but
auditable. A **Documents** tab reads the source transcripts with the engine's highlights and
a counterpart inspector, and **Past sessions** reopens any run from the local docket.
Everything exports to a plain-text report.

The visual system is a courtroom wood-and-brass theme: walnut grain, aged parchment, brass
ornaments, and hand-drawn legal symbols (scales, gavel, law book, docket) as inline SVG.
The semantic colours stay distinct so theme and evidence never compete.

---

## Decisions — what changed, what stayed

The original artifact (a Claude.ai app, not machine-readable — rebuilt to its described
behavior) did: two transcripts → one Claude call → all flags rendered identically with
LLM-supplied confidence.

**Changed**
- **Typed taxonomy.** The prompt teaches direct / inferential / false-positive explicitly,
  with few-shots and a false-positive bias. The UI renders the three types differently and
  quarantines false positives.
- **Confidence is ours.** Model confidence is never read, even if emitted. Scores come from
  local features, with a per-finding, lawyer-readable breakdown.
- **RAG pipeline.** Local TF-IDF retrieval produces cross-transcript candidate pairs, so the
  model sees focused context instead of two full transcripts — bounded cost on long
  depositions, and the candidate pairs are auditable.
- **2+ documents.** Cases accept any number of transcripts (pairwise across all docs); the
  demo uses three to show it.
- **Guardrails.** Rounding-tolerance and topic-mismatch vetoes; verbatim validation of the
  model's key phrases; unlabeled batches are dropped rather than guessed.
- **Provider options.** OpenCode API, Claude Code local login (CLI), or an Anthropic key —
  auto-detected, forced via `LLM_PROVIDER`, surfaced in the UI. Heuristic-only fallback keeps
  the app usable with zero credentials.

**Kept**
- The core product shape: transcripts in → Claude analysis → color-coded chips out. The
  original concept was right; the typing, scoring, and retrieval around it were wrong.
- Deliberately *not* added: databases (in-memory store per case — sessions are short),
  auth (single-user tool), and streaming token UI (the NDJSON progress stream matters more).
  Client state resets on reload by design; the analysis is the artifact, exportable as text.

## Tests

```bash
npm test
```

Three layers, so the suite is meaningful with or without an LLM configured:

1. **Deterministic unit tests** — the local scorer, rounding-tolerance guardrail
   ("around 8" vs "8:05" is a veto, never a conflict), negation detection, clock-time
   extraction, score bounds, chunker verbatim-integrity, and retrieval (pairs are always
   cross-document; the seeded contradiction pair is always retrieved).
2. **Heuristic pipeline e2e** — the full analysis with no LLM; asserts honest mode labeling,
   bounded explainable scores, verbatim quote integrity, and the guardrail keeping the
   rounding pair in the filtered pile.
3. **LLM e2e cases** — each case has 2+ documents and the expected result: conflicts found
   *and in the right category*. The Colvin case (3 depositions) must yield the seeded direct,
   inferential, and false-positive results; a prose case must catch "never been to Chicago"
   vs "visited Chicago three times" as direct; a pure-noise case must not produce confident
   direct findings. These run when a provider is configured and are reported as skipped
   otherwise, with a latency budget (<90s per case; batches run 3-wide in parallel).

## Project layout

```
server/
  index.js            Express entry; serves API + built frontend
  routes.js           REST + NDJSON streaming analysis endpoint
  llm.js              Provider abstraction (OpenCode / Anthropic / Claude Code CLI)
  store.js            In-memory case store
  demo.js             Seeded demo depositions (all three types)
  pipeline/
    chunker.js       QA-aware transcript chunking
    retrieve.js      TF-IDF embedding, salient anchors, candidate pairs
    classify.js      Taxonomy prompt, batching, JSON + verbatim validation
    score.js         Local features, confidence formula, guardrails
    index.js         Orchestrator with progress callbacks
web/                  React + Vite frontend (see components/)
```

## Development

```bash
npm run dev:api   # API on :3000
npm run dev:web   # Vite dev server on :5173 (proxies /api)
```
