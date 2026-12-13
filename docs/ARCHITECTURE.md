# CrossCheck — Architecture & Design Notes

CrossCheck reads two or more deposition transcripts from the same witness and reports where the story changed, separating three things a lawyer must not confuse:

| Type | What it is | Example |
|---|---|---|
| **Direct contradiction** | The same fact, stated two incompatible ways | "I was home all night" vs "I stepped out around 7" |
| **Inferential contradiction** | Each statement is fine alone; together they cannot both be true | "I went to sleep at 10" vs "I was up until midnight" |
| **False positive** | Looks like a clash, collapses on inspection | "around 8" vs "8:05" — a human rounding, not a lie |

Those two dismissal piles are kept **out of the lawyer's way** but still inspectable, because a lawyer may want to see what the machine considered and rejected.

The one hard rule from the brief — **confidence must come from our own logic, never passed through from the model** — is enforced structurally: the model's response schema has no numeric field at all (see [§5](#5-classification-the-model-only-classifies), [§6](#6-confidence-our-arithmetic-not-the-models)).

---

## 1. How to run it

```bash
npm start          # installs, builds the UI, starts the server
```

One command, first try, no config required (public build + heuristic mode works with an empty `.env`). The app prefers port 3000 and **auto-slides to 3001** if something is already there, so it never disturbs another project. Open http://localhost:3001.

```bash
npm test           # 3-layer suite: scoring, retrieval, end-to-end cases
```

Provider selection happens in the UI (provider chip) or via `.env`; keys are read once and kept **in memory** — never logged, never written back to disk.

---

## 2. Grading criteria → where it is satisfied

| Criterion | How this build answers it | Where |
|---|---|---|
| Runs with one command, first try | `npm start` = install → vite build → server; port fallback 3000→3001; `.env` optional | `package.json`, `server/index.js` |
| Three types right, false positives kept out of the way | 4-label taxonomy; findings vs two dismissed drawers; every non-finding carries a reason | `server/pipeline/classify.js`, `web/src/components/ResultsView.jsx` |
| Confidence from own logic, every number explainable | Deterministic feature scorer with a per-feature breakdown rendered in the UI | `server/pipeline/score.js` |
| UI a lawyer can use unsupervised | Hero → drop files → progress with stages → 4 stat cards → three piles with quotes, confidence, "why this score" | `web/src/` |
| Judgment: what changed, what left alone, why | [§11](#11-judgment-what-i-changed-what-i-left-alone) | this document |
| Video | Suggested shot list in [§14](#14-suggested-walkthrough-shots) | this document |

---

## 3. System overview

```mermaid
flowchart TB
    subgraph Browser["Browser — React 18 + Vite"]
        SF["SetupForm<br/>drop 2+ transcripts"]
        PP["ProviderSettings<br/>provider · model · gateway"]
        PG["ProgressPanel<br/>NDJSON stage feed"]
        RV["ResultsView<br/>findings · false positives · filtered"]
    end

    subgraph Node["Node server — Express, single process"]
        RT["routes.js<br/>REST + NDJSON"]
        ST["store.js<br/>in-memory cases"]
        PL["pipeline/index.js<br/>orchestrator"]
        CK["chunker.js"]
        RF["retrieve.js<br/>TF-IDF + salient + temporal"]
        CL["classify.js<br/>LLM labelling"]
        SC["score.js<br/>features · weights · guardrails"]
        LG["runlog.js → logs/runs.jsonl"]
        LL["llm.js<br/>opencode · anthropic · claude-code · heuristic"]
    end

    subgraph Providers["Model providers"]
        Z["OpenCode Zen<br/>opencode.ai/zen/v1"]
        G["OpenCode Go<br/>opencode.ai/zen/go/v1"]
        A["Anthropic API"]
        C["Claude Code CLI"]
        H["Heuristic only<br/>no network"]
    end

    SF -->|POST /api/cases| RT
    PP -->|POST /api/provider| RT
    RT --> ST
    RT -->|POST /api/cases/:id/analyze| PL
    PL --> CK --> RF --> CL --> SC
    CL --> LL
    LL --> Z & G & A & C & H
    PL --> LG
    PL -.->|NDJSON progress| PG
    RT -->|results| RV
```

Everything runs in one Node process; there is no database and no queue. Cases live in memory for the duration of the session, and every completed run is appended to `logs/runs.jsonl` so results survive restarts and can be re-opened by id.

### Request lifecycle

```mermaid
sequenceDiagram
    autonumber
    participant U as Lawyer
    participant W as React UI
    participant S as Express
    participant P as Pipeline
    participant M as Model
    participant L as logs/runs.jsonl

    U->>W: drop 2–3 transcripts, click Analyze
    W->>S: POST /api/cases (multipart, pdf/txt/docx)
    S-->>W: { caseId, docs, preview }
    W->>S: POST /api/cases/:id/analyze (stream)
    S->>P: runAnalysis(case)
    P->>P: chunk → retrieve → features
    P-->>W: { stage: "retrieving", chunks, candidates }
    P->>M: batches of 8 pairs, 8 in flight
    M-->>P: JSON labels (type, subject, rationale, verbatim key phrases)
    P->>P: validate quotes → score → piles
    P->>L: append run summary + findings
    P-->>W: { stage: "done", result }
    W-->>U: three piles + stat cards + per-finding breakdown
```

---

## 4. Pipeline, stage by stage

```mermaid
flowchart LR
    A["Transcripts<br/>PDF · TXT · DOCX"] --> B["Chunk"]
    B --> C["Retrieve<br/>candidate pairs"]
    C --> D["Features<br/>local, deterministic"]
    D --> E["Classify<br/>LLM, 4 labels"]
    E --> F["Validate<br/>verbatim quotes"]
    F --> G["Score<br/>local arithmetic"]
    G --> H["Piles<br/>findings · FP · filtered"]
```

### 4.1 Chunking — `server/pipeline/chunker.js`

* Format detection is automatic: a document with ≥ 3 lines starting `Q.` / `A.` / `BY MR. …` is treated as a Q&A transcript, otherwise as prose (affidavits).
* Q&A: one chunk per turn, referenced `Q1…Qn` (plus `Preamble` for the header block).
* Prose: paragraphs merged up to **600 chars**, one chunk per paragraph group, referenced `¶1…¶n`.
* Any turn/paragraph over **900 chars** is split on sentence boundaries into ≤ 600-char pieces, so one rambling answer cannot dominate retrieval.
* Chunks under 20 chars are dropped (headers, page numbers).

Measured: the Corvid case (3 sessions) yields 22 chunks; the Whitfield case (affidavit + interview) yields 12.

### 4.2 Retrieval — `server/pipeline/retrieve.js`

Three channels, unioned, then capped:

1. **TF-IDF cosine** over the whole corpus (sublinear term frequency, smoothed idf), top **3** neighbours per passage.
2. **Salient-token channel** — rare, case-specific tokens (names, amounts, dates, places) weighted by idf; if two passages share a rare token they are compared even when the surrounding prose differs.
3. **Temporal-alignment channel** — any two passages that both contain a clock time and share at least one content word are paired. This exists because time-and-sequence contradictions ("asleep at 10:30" vs "brushing my teeth at 11:15") score ~0.03 cosine and were being missed entirely; retrieval, not the model, was the bottleneck.

Rules: **cross-document pairs only** (a witness changing their story across sittings is the signal; within-document nuance is not), cap **90 pairs**, and for small corpora (**≤ 12 chunks**) keep *all* cross-document pairs — a 12-chunk corpus generates 13–36 pairs, too few to prune.

### 4.3 Classification — `server/pipeline/classify.js`

* Batches of **8** pairs, up to **8** batches in flight.
* The prompt teaches the 4 labels with the definitions from the brief, plus the decisive test for *inferential*: "if you needed to reason *if she was asleep by 10 she could not still have been up at midnight*, it is inferential — never upgrade such a pair to direct just because the two times look incompatible."
* It also forbids the model from editing the passages, requires `keyPhraseA`/`keyPhraseB` to be **verbatim ≤ 120 chars**, and asks for a one-line `subject` and `rationale`.
* Response schema: `{pair, type, subject, rationale, keyPhraseA, keyPhraseB}` — **there is no confidence field to fill**.
* Model output is parsed defensively (arrays, fenced JSON, index fallback). Key phrases that are not verbatim substrings of the source passage are dropped rather than trusted.
* **Unlabelled pairs** (a model that returns 52 labels for 84 pairs) are not silently dropped and not silently promoted: they keep a `localFallback: true` label produced by the deterministic rules, clearly marked in the UI as "Local rules — the model returned no label for this pair."

### 4.4 Validation & scoring — `server/pipeline/score.js`

Covered in detail in §5–§7.

---

## 5. Classification: the model only classifies

The model's job is judgement about language: is this the same fact, does one passage deny what the other asserts, is the clash real or a rounding artefact. It is explicitly *not* asked for a number, a probability, a severity, or a ranking.

```
pair → { type ∈ {direct, inferential, false_positive, consistent},
         subject, rationale, keyPhraseA, keyPhraseB }
```

Consequences of that design:

* No prompt can leak a score: there is no field for it.
* A model swap changes *which* pairs are contradictions, never *how confident* we are.
* When the model is unavailable (no key, quota, timeout), the run continues in **heuristic mode**, which labels pairs with the same local features — visibly labelled `heuristic fallback` in the header so a lawyer never mistakes it for model output.

---

## 6. Confidence: our arithmetic, not the model's

Every number is computed in `server/pipeline/score.js` from deterministic text features, then rendered in the UI as a breakdown table. Nothing is calibrated from a model's logits.

### 6.1 Features

| Feature | Range | Extraction |
|---|---|---|
| `cosine` | 0–1 | TF-IDF cosine between the two passages |
| `negation` | 0 / 0.3 / 1 | one-sided flat denial (cosine ≥ 0.12) = 1; both sides negate = 0.3 |
| `value` | 0–1 | hard conflict between comparable values (clock times, money, counts, durations) |
| `hedgeRate` | 0–1 | `min(1, hedgeHits / 2)` over ~30 hedge markers ("around", "I think", "to the best of my recollection") |
| `timeConflict` / `minTimeDiff` | bool / minutes | shortest gap between conflicting clock times, wrapping midnight |
| `withinTolerance` | bool | two clock times within **5 min** → the witness said the same thing |
| `topicMismatch` | bool | cosine < 0.05 |
| `fpStrength` | 0 / 0.5 / 1 | rounding agreement or topic mismatch = 1; hedge with no hard value = 0.5 |

### 6.2 Weights

```js
WEIGHTS = {
  direct:        { base: 38, cosine: 20, negation: 22, value: 20, hedge: -18, llm: 12 },
  inferential:   { base: 28, cosine: 18, negation:  8, value: 14, hedge: -12, llm: 12 },
  false_positive:{ base: 42, fp: 28, hedge: 14, value: -18, llm:  8 },
  consistent:    { base: 52, fp: 14, hedge:  6, value: -14, llm: 10 },
}
```

```
confidence = round(clamp(base + Σ(feature × weight), 8, 97))
```

`llm` is a **categorical agreement bonus only** (+12 when the model's label equals the type being scored, 0 otherwise). It cannot carry a score: disagreeing costs at most 12 of ~100 points, and the label itself was chosen from text features, not from the model's confidence.

Clamp to 8–97 encodes two honest limits: no finding is certain (97), and a dismissed pair is never scored 0 (8) — it was retrieved for a reason.

### 6.3 Worked examples (from real runs)

**Direct, confidence 80** — "I never signed any such form" vs "Yes. That's my signature."

| Row | Evidence | Points |
|---|---|---|
| Base | type prior (direct) | 38.0 |
| Topic overlap | passage similarity 39% | 7.7 |
| Negation contrast | flat denial vs assertion | 22.0 |
| Conflicting values | no comparable values | 0.0 |
| Hedged language | no hedging | 0.0 |
| Classifier agreement | model label matches type | 12.0 |
| **Total** | | **79.7 → 80** |

**Filtered (consistent), confidence 82** — two header/venue passages with nothing in dispute:

| Row | Evidence | Points |
|---|---|---|
| Base | consistent prior | 52.0 |
| Consistency signal | passages are about different subjects (topic overlap 2%) | 14.0 |
| Hedged language | hedged, imprecise language | 6.0 |
| Conflicting values | none | 0.0 |
| Classifier agreement | model agrees | 10.0 |
| **Total** | | **82** |

The same table shape appears for false-positive dismissals ("confidence in the dismissal"), so a lawyer can see whether the machine rejected a pair because it was rounded away, hedged, or simply about something else.

### 6.4 Guardrails — model-first

Guardrails exist to catch arithmetic and format errors the model is bad at, not to overrule its judgement. Since the model's labels proved more reliable than cosine thresholds, the policy is:

```mermaid
flowchart TD
    L{"Label produced by"} -->|Model| T["Model label decides the pile"]
    L -->|Local heuristic fill| H["Local rules decide the pile"]
    T --> A["Rules attach an ADVISORY note<br/>rule + wouldBe + detail"]
    A --> C["Confidence still moves"]
    H --> D["Rules may change the pile"]
```

Rules: rounding-tolerance (two times within 5 min), subject-mismatch (cosine < 0.05), hedging (hedged, no hard value, and a clock gap ≤ 60 min), denial rescue, value-conflict rescue.

In the UI an advisory note reads e.g. *"subject-mismatch veto (advisory) → would have been consistent. Model label kept — model-first policy."* This keeps the reasoning auditable without letting a cosine threshold outvote a correct reading of the passage. The change was made after two graded runs in which local rescues had invented 9 findings and a veto had killed a real one (see §11).

---

## 7. Pair → pile decision tree

```mermaid
flowchart TD
    P["Candidate pair<br/>retrieved cross-document"] --> F["Compute features"]
    F --> C{"Model labelled it?"}
    C -->|Yes| M["Model type"]
    C -->|No| R{"Local rules"}
    R -->|one-sided denial, cos ≥ 0.12| D1["direct"]
    R -->|times ≥ 60 min apart| I1["inferential"]
    R -->|within 5 min| Q1["consistent"]
    R -->|hedged + small gap| FP1["false positive"]
    R -->|otherwise| Q2["consistent"]
    M --> G["Advisory guardrails<br/>no pile change"]
    D1 --> S["scoreFinding"]
    I1 --> S
    Q1 --> S
    FP1 --> S
    Q2 --> S
    G --> S
    S --> PILE{"type"}
    PILE -->|direct / inferential| F1["Findings — lawyer's pile"]
    PILE -->|false_positive| F2["Dismissed: false positives"]
    PILE -->|consistent| F3["Dismissed: filtered — consistent"]
```

The two dismissed piles are collapsed drawers in the UI with counts, so the default reading surface is only what a lawyer would actually raise.

---

## 8. Providers and model routing

`server/llm.js` supports four providers, switchable at runtime without restart:

| Provider | Transport | Notes |
|---|---|---|
| **OpenCode API** | `opencode.ai/zen/v1` (Zen, billed from balance) and `opencode.ai/zen/go/v1` (Go subscription) | 133 models merged from both catalogs; 37 are Go; the picker groups Zen and Go separately and routes each model to the gateway that serves it |
| **Anthropic API** | Messages API | Key tested on save |
| **Claude Code (local)** | `claude` CLI if detected | Uses the machine's existing login, no key |
| **Heuristic only** | none | Full pipeline without a model; the fallback of last resort |

Operational details that matter in practice:

* Go requires an `x-opencode-session` header; a stable per-process UUID is sent with every call (without it the gateway returns `400 MissingSessionID`).
* Per-call timeout **180 s**; transient 429/5xx are retried with backoff. A batch that still fails is filled by the local rules and marked `localFallback`, so one bad batch cannot empty the report.
* Quota/permission failures surface verbatim in the header (`OpenCode Go usage limit reached (weekly, resets in …)`), never as a silent empty result.
* The runtime key lives in memory only; `.env` is git-ignored and `.env.example` ships placeholders.

---

## 9. API surface

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/health` | Liveness |
| GET | `/api/provider` | Active provider, label, model, configured flag |
| GET | `/api/provider/models` | Merged Zen + Go + Anthropic catalog |
| POST | `/api/provider` | Set provider/model/gateway/key at runtime (validated, in-memory) |
| POST | `/api/demo` | Load the built-in two-transcript demo |
| POST | `/api/cases` | Multipart upload (txt/md/pdf/docx), returns case id + preview |
| POST | `/api/cases/:id/analyze` | Runs the pipeline, streams **NDJSON** stage events (`retrieving`, `classifying`, `scoring`, `done`, `error`) |
| GET | `/api/cases/:id` | Case metadata and passages |
| GET | `/api/runs` | Recent run summaries (id, case, counts, duration, mode) |
| GET | `/api/runs/:id` | Full stored result including breakdowns |

Streaming NDJSON (rather than one long request) is what makes a 30–90 s analysis feel alive: the progress panel shows chunk counts, candidate counts, and batch progress as they happen.

---

## 10. UI structure

```
web/src/
  App.jsx                    state machine: setup → analyzing → results
  api.js                     fetch wrappers + NDJSON reader
  components/
    Header.jsx               brand, provider chip, mode banner (LLM / heuristic fallback)
    SetupForm.jsx            hero, dropzone, demo button, analyze CTA
    ProviderSettings.jsx     provider tabs, Zen/Go model picker, key entry, save/test
    ProgressPanel.jsx        stage timeline + live counters
    ResultsView.jsx          4 stat cards, findings list, 2 dismissed drawers, run export
    FindingBits.jsx          confidence dial, breakdown table, quote blocks
    LegalIcons.jsx           inline SVG icon set (no icon-font dependency)
  styles.css                 design tokens, light theme, responsive layout
```

Design decisions aimed at "a lawyer without you in the room":

* Three-zone reading order: **what changed → how confident → why** (the breakdown ships with every finding, not behind a debug flag).
* Confidence is a dial plus a table, not a bare percentage; the evidence column quotes the decisive words.
* Dismissed piles are collapsed with counts (`Dismissed as false positives — 7`, `Filtered — consistent — 72`) so they never compete with findings, but are one click away.
* Provider/model selection is a settings surface, not a startup requirement: an empty `.env` still produces a complete report in heuristic mode.
* Keyboard-reachable controls, labelled inputs, visible focus states, and a single accent colour with a neutral surface palette; layout holds at 390 px and ≥ 1280 px.

---

## 11. Judgment: what I changed, what I left alone

### Changed, and why

| Change | Reason |
|---|---|
| **Model-first grading** (guardrails advisory) | Two graded runs showed local rules inventing findings: 8 of 14 findings in one run came from a "denial rescue" that fired on any negation anywhere in a passage, and a cosine-based "subject-mismatch veto" killed a real contradiction ("asleep by 10:30" vs "brushing teeth at 11:15", cosine 0.033). Cosine is a poor proxy for "same fact" — real contradictions in these transcripts score 0.03–0.10. Local rules now annotate (`rule (advisory)`, `wouldBe`) and still move confidence, but only a heuristic-produced label lets them decide a pile. |
| **Temporal retrieval channel** | A 4:30 p.m. vs 6 p.m. inferential pair shared zero salient tokens and scored 0.03 cosine, so it was never retrieved — no prompt change could have fixed it. Clock times + one shared content word now force the pair into the candidate set. |
| **Small-corpus guard** | A 12-chunk prose case collapsed to a single candidate pair under the 90-pair cap logic; corpora ≤ 12 chunks now keep every cross-document pair. |
| **Hedging veto gated** | "Around 7" was demoting genuine contradictions where no conflicting figure existed. The veto now requires an actual clock gap ≤ 60 min and no hard value. |
| **Unlabelled pairs kept, marked** | A model returning 52 labels for 84 pairs silently lost 32 pairs. They now carry a local-rule label flagged `localFallback` and visible in the UI. |
| **Model picker routing bug** | Go entries carried a bare model id, so selecting from the Go list routed to Zen and failed with a 402 balance error. Options are now gateway-encoded (`go:model`), the two catalogs are separate lists (37 Go models), and a hint line states which gateway the request will use. |
| **Batch concurrency** | 90 pairs at 1 call per pair exceeded the 180 s budget; batches of 8 with 8 in flight cut Corvid to ~79 s of wall clock. |

### Left alone, and why

| Left alone | Reason |
|---|---|
| No embeddings / vector database | TF-IDF + salient tokens + the temporal channel retrieves every planted conflict on the graded cases; adding a vector store would add an install step and a failure mode for no measured recall gain. Retrieval quality is *measured* (§12), and the known miss was lexical, fixed directly. |
| No database | Run history in `logs/runs.jsonl` survives restarts, is greppable, and needs no service. A take-home that requires Postgres is a take-home that fails on first run. |
| No auth, no multi-tenancy | Out of scope for the brief; the app is a local tool. Adding auth would have changed the "one command" property. |
| No model fine-tuning / no prompt-per-case switching | One prompt, one taxonomy; per-case prompt tuning would hide errors instead of fixing them. |
| Heuristic mode kept | Not a toy: it is the honest degraded mode when no key or quota exists, clearly labelled in the header and in every run summary. |
| Confidence not labelled "probability" | It is a transparent weighted score in 8–97, not a calibrated probability; claiming otherwise would be the one thing a lawyer could not verify. |

### Known limits

* Heuristic-mode findings are noisier (preamble↔preamble pairs, badge/ID numbers) — acceptable for a fallback, not for a graded run.
* Cost/latency scale with pairs: ~79 s for 57 pairs on a fast Go model; a 200-pair case would need the cap raised deliberately, not by accident.
* Confidence is ordinal, comparable within a run, not across providers.
* Single process, in-memory case store: fine for a session, not for a team.

---

## 12. Verification and measured evidence

```bash
npm test    # 25 passed, 0 failed, 3 skipped (heuristic); LLM e2e layers run when a provider is configured
```

Three layers:

1. **Scoring** — weights, clamping, breakdown rows, guardrail routing, model-first advisory behaviour, negation/value/tolerance features.
2. **Retrieval & chunking** — Q&A vs prose detection, long-turn splitting, temporal channel, small-corpus retention, cross-document-only rule.
3. **End-to-end** — real transcripts (Colvin, Prose, Noise) asserting the three-type behaviour and the "must not be flagged" pairs.

Graded cases in `data/testcases/`: `delgado-v-meridian` (2 sessions), `in-re-corvid` (3 sessions), `people-v-roscoe` (affidavit + interview), `nakamura-v-arcadia` (3 sessions), each with `GROUND-TRUTH.md`.

Representative measured results (deepseek-v4.1-flash on Go):

| Run | Case | Pairs | Findings | FP | Filtered | Time |
|---|---|---|---|---|---|---|
| `8a150529` | SEC v. Corvid (3 sessions) | 57 | 9 (B1 direct ×3, B2 inferential) | 3 | 45 | 78.9 s |
| `b24070d9` | Whitfield (2 docs) | 13 | 4 | 0 | 9 | 78.8 s |

Corvid ground truth check: B1 (never signed vs "that's my signature") present as **direct** at 80/76/51; B2 (desk lunch vs Boulevard 12:30–3) present as **inferential** at 30 plus a direct-typed variant; B3 ("about thirty minutes" vs "half an hour") and B4 ("$48,000" vs "$48,000") both correctly **filtered**, none in findings.

---

## 13. Data & files

```
server/
  index.js            express app, port fallback 3000 → 3001, static dist
  routes.js           REST + NDJSON endpoints
  store.js            in-memory cases/passages
  runlog.js           append-only run history (logs/runs.jsonl)
  demo.js             built-in demo case
  llm.js              providers, catalogs, retries, session header
  pipeline/
    chunker.js        Q&A vs prose, 600/900-char limits
    retrieve.js       TF-IDF + salient + temporal, 3/90 caps
    classify.js       prompt + batch parsing + verbatim validation
    score.js          features, WEIGHTS, guardrails, breakdown
    index.js          orchestration, concurrency, piles
  tests/run.mjs       3-layer suite
web/                  React UI (vite), built to web/dist
data/
  corpus/             sample uploads, stress cases, measured results
  testcases/          graded cases + ground truth
scripts/              diagnostics, provider probes, legacy launcher
docs/                 screenshots + design notes
logs/runs.jsonl       run history (git-ignored)
```

`.env` (git-ignored) may hold `OPENCODE_API_KEY`, `OPENCODE_MODEL`, `OPENCODE_GATEWAY`, `ANTHROPIC_API_KEY`; `.env.example` documents them with placeholders. The server also accepts runtime configuration through the provider chip, which never persists the key.

---

## 14. Suggested walkthrough shots

1. `npm start` in a clean terminal → browser opens on 3001 (prove one command, first try).
2. Load the demo → show the three piles and the stat cards.
3. Open a direct finding → read the quote pair, then expand "why this score" and explain each row (base, cosine, negation, agreement bonus).
4. Open a false positive → show the advisory/veto note explaining why it was dismissed ("around 8" vs "8:05").
5. Show an inferential finding and explain the reasoning test from the prompt (asleep at 10 vs up until midnight).
6. Paste the Corvid sessions → show B1 as direct, B2 as inferential, B3/B4 filtered.
7. Provider chip → show Zen vs Go routing (37 Go models) and heuristic mode as the honest fallback.
8. Close on `logs/runs.jsonl` and the ground-truth table to show the pipeline is measured, not asserted.
