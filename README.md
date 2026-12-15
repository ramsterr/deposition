# CrossCheck — Deposition Contradiction Finder

![CrossCheck review setup](docs/screenshots/01-review-setup.png)

Compare two or more depositions from the same witness and separate real story changes from
noise:

| Type | Meaning | Where it lands |
|---|---|---|
| **Direct** | Two statements cannot both be true on their face. | Findings, oxblood |
| **Inferential** | Each is plausible alone; together they conflict. | Findings, amber |
| **False positive** | A clash that dissolves under rounding, hedging, or context. | Dismissed drawer |
| **Consistent** | The witness said the same thing in different words. | Filtered drawer |

Every finding carries a confidence score computed by local, deterministic rules — never
supplied by the model — with a full arithmetic breakdown one click away.

## Run it

Copy this line and paste it into a terminal:

```bash
git clone https://github.com/ramsterr/deposition.git && cd deposition && npm start
```

One command clones, installs, builds, starts the server, and opens the app. It prefers
**http://localhost:3000**, slides to the next free port if needed, and prints the exact URL.
Requires **Node 18+**, **npm**, and **git**. No database, Docker, or API key is required; an
empty configuration runs in heuristic-only mode. Set `OPEN_BROWSER=0` to skip auto-open.

Click **Load the demo case** to analyze three seeded depositions covering all four types.

## Screens

### Live pipeline

Chunking, cross-transcript retrieval, classification, and local scoring stream live.

![CrossCheck pipeline progress](docs/screenshots/02-pipeline-progress.png)

### Findings

Side-by-side passages, highlighted decisive language, confidence meters, and score arithmetic.

![CrossCheck findings](docs/screenshots/03-findings.png)

### Past sessions

Every run is stored on the docket; reopen its findings, dismissed piles, and source documents.

![CrossCheck past sessions](docs/screenshots/04-past-sessions.png)

## What you get

- **Findings-first review** — direct and inferential contradictions sorted by confidence;
  false positives and consistent pairs stay collapsed but auditable.
- **Document reader** — every transcript with engine highlights, type filters, counterpart
  passages, guardrails, and the score breakdown.
- **Past sessions** — a local archive backed by `logs/runs.jsonl`; survives tab closes and
  server restarts.
- **Text export** — the full report in a plain-text file.
- **Courtroom interface** — walnut, parchment, brass, and inline legal marks, built for
  scanning evidence rather than decoration.

## Providers

Click the **provider chip in the top bar** to switch provider or paste a key; no restart is
needed and keys stay in memory. For persistence, copy `.env.example` to `.env`.

- **OpenCode API** — OpenAI-compatible gateway, model picker included.
- **Claude Code** — uses an existing logged-in `claude` CLI.
- **Anthropic API** — direct key.
- **Heuristic only** — local rules, no LLM; honest labels and findings that still work.

## How it works

1. **Chunk** — Q&A turns or prose paragraphs become comparable passages.
2. **Retrieve** — local TF-IDF, salient tokens, and cross-document filtering produce candidate pairs.
3. **Classify** — the model returns only a category, subject, rationale, and verbatim key phrases.
4. **Score** — local features and guardrails compute confidence and route dismissals.

Rounding tolerance, subject mismatch, and hedging veto bad findings before they reach the
main view. The model never supplies a confidence number, and non-verbatim quotes are dropped.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full design, scoring weights, API,
and decisions.

## Batching and fallback

Pairs are classified in batches of 8, with up to 8 calls in flight in parallel — a 57-pair
case is one wave of 8 calls. Each call runs with `max_tokens` 8192 and a 300 s timeout (a
provider that rejects the higher cap is retried once at 4096). The cap is a ceiling, not a
charge: on MiniMax `minimax-m3.1-flash`, 8-pair replies have taken 1.7k–5.2k completion
tokens including reasoning, and only generated tokens are billed.

When a reply is unusable the pipeline degrades one pair at a time, not one batch at a time:

1. **Salvage** — a truncated or fenced reply is scanned for complete JSON objects; parsed
   labels are kept and only the cut-off object is dropped.
2. **Split-retry** — unlabeled pairs are re-asked in halves (floor of 2 pairs); pairs that
   already have a label are never re-asked.
3. **Transport errors fail fast** — timeouts, 429s, and 5xx get one retry from
   `completeWithRetry` and then fail the batch; they are never split, because a smaller
   batch cannot fix a dead provider.
4. **Local rules are the last resort** — pairs still unlabeled after retries (at most 2 per
   failing branch) get local-rule labels tagged `localFallback: true`, subject "Locally
   detected conflict", rationale starting "Local rules". Guardrails treat them as untrusted;
   model labels stay trusted (model-first).
5. **Strict label mapping** — replies are matched to pairs by their `pair` number; positional
   mapping is used only for an unnumbered reply whose array length equals the batch size, so
   a dropped object can never shift labels onto another pair.

### Benchmark results

Measured on the `in-re-corvid` case (3 transcripts → 22 passages → 57 candidate pairs) with
MiniMax `minimax-m3.1-flash`, using `tools/bench.mjs` and the same local scoring on every
run; token counts come from the API usage fields. The fixed configuration was run twice
because labels and reasoning length vary run to run.

| Configuration | Branch | API calls | Wall clock | Prompt tokens | Completion tokens | Total tokens | Findings | Local-fallback pairs |
|---|---|---|---|---|---|---|---|---|
| Batch 8, `max_tokens` 4096, 180 s timeout | `main` before PR #9 | 8 | 38.8 s | 16,002 | 19,707 | 35,709 | 12 (5 model + 7 local) | 8 (1 batch truncated) |
| Batch 8, `max_tokens` 8192, 300 s timeout, salvage + split-retry | `main` (since PR #9) | 8 | 35.8 s / 67.8 s | 16,002 | 18,231 / 23,398 | 34,233 / 39,400 | 5 / 6 (all model) | 0 / 0 |
| Batch 16, `max_tokens` 8192, 300 s timeout, split on parse failure | `perf/batch-16` | 12 | 151.4 s | 26,515 | 52,857 | 79,372 | 5 (all model) | 0 |
| All 57 pairs in one call, `max_tokens` 65536, 600 s timeout | `perf/single-batch` | 1 | 157.8 s | 3,120 | 21,586 | 24,706 | 7 (all model) | 0 |

- **Batch 8** is the fastest shape: 8 calls in one parallel wave. On the earlier 4096 cap one
  8-pair reply was truncated and its 8 pairs fell to local rules — 6 of those 7 local
  findings contradicted the model's label in the clean runs. With `max_tokens` 8192 plus
  salvage and split-retry every pair was labeled by the model (0 local fallbacks), the cap
  was never reached (largest reply 5,195 tokens), and total tokens stayed at 34k–39k.
- **Batch 16** serialized work: all four initial batches hit the 8192 cap and were split
  into halves — 12 calls, more tokens, and slower than batch 8 on every axis.
- **Single batch** sends the system prompt and 22 passages once: 1 call, 3,120 prompt tokens,
  24,706 total (cheapest) and 57/57 pairs labeled by the model, but the ~21.6k-token reply is
  generated serially, so it is the slowest (157.8 s).
- Completion tokens include the model's reasoning tokens and vary between runs (the fixed
  configuration: 35.8 s / 5 findings, then 67.8 s / 6 findings). `max_tokens` is a ceiling,
  not a charge — only tokens actually generated are billed.
- The two experiment branches (`perf/batch-16`, `perf/single-batch`) are kept unmerged.

## Tests and development

```bash
npm test          # scoring, retrieval, and end-to-end pipeline checks
npm run build     # production frontend build
npm run dev:api   # API on :3000
npm run dev:web   # Vite dev server on :5173, proxies /api
node tools/bench.mjs <caseDir> <label>   # batching benchmark, writes logs/bench-<label>.json
```

## Layout

```
server/    Express API + analysis pipeline
web/       React frontend, built to web/dist
data/      sample corpus + graded test cases
scripts/   diagnostics, provider probes, legacy launcher
docs/      screenshots + architecture notes
logs/      local run history (gitignored)
```
