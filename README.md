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

## Batching benchmarks

Measured on the `in-re-corvid` case (3 transcripts → 22 passages → 57 candidate pairs) with
OpenCode `minimax-m3.1-flash (go)`, using `tools/bench.mjs` and the same local scoring on
every run. One run per configuration; token counts are from provider `usage`. The two
experiment branches are kept unmerged.

| Configuration | Branch | API calls | Wall clock | Prompt tokens | Completion tokens | Total tokens | Findings | Local-fallback pairs |
|---|---|---|---|---|---|---|---|---|
| Batch 8, `max_tokens` 4096, 180 s timeout | `main` | 8 | 38.8 s | 16,002 | 19,707 | 35,709 | 12 (5 model + 7 local) | 8 (1 batch truncated) |
| Batch 16, `max_tokens` 8192, 300 s timeout, split on parse failure | `perf/batch-16` | 12 | 151.4 s | 26,515 | 52,857 | 79,372 | 5 (all model) | 0 |
| All 57 pairs in one call, `max_tokens` 65536, 600 s timeout | `perf/single-batch` | 1 | 157.8 s | 3,120 | 21,586 | 24,706 | 7 (all model) | 0 |

- **Batch 8** is the fastest because 8 calls generate in parallel, but one 8-pair reply hit the
  4096 output cap and was unparseable; its 8 pairs were filled by local rules (7 of them
  became findings).
- **Batch 16** serialized work: all four initial batches hit the 8192 cap, and the adaptive
  split retried each as two halves, all of which succeeded — 4 + 8 = 12 calls, more tokens,
  and slower than batch 8 on every axis with this model.
- **Single batch** sends the system prompt and 22 passages once: 1 call, 24,706 total tokens
  (21,586 completion tokens — 33% of the 65,536 cap, no truncation), 57/57 pairs labeled by
  the model, 7 findings. It is the slowest because the ~21.6k-token reply is generated
  serially instead of in parallel.
- Completion tokens include the model's reasoning tokens. Labels vary slightly run to run:
  single-batch and batch-16 agreed on 55 of 57 pairs; the 6 differences between single-batch
  and batch-8 (50 of 57) beyond that were pairs batch-8 had filled with local rules after
  truncation.

## Tests and development

```bash
npm test          # scoring, retrieval, and end-to-end pipeline checks
npm run build     # production frontend build
npm run dev:api   # API on :3000
npm run dev:web   # Vite dev server on :5173, proxies /api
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
