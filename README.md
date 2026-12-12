# Sworn

Cross-session deposition review. Add two or more sworn transcripts from the
same witness; Sworn finds direct and inferential contradictions, sets aside
ordinary imprecision, and cites both passages behind every finding.

<img width="3320" height="2064" alt="Sworn review workspace" src="https://github.com/user-attachments/assets/c5318edb-fa79-4f47-82a2-4e1850f4b394" />

## Run

```bash
git clone https://github.com/ramsterr/deposition.git && cd deposition && ./run.sh
```

That one command creates the virtual environment, installs dependencies,
starts the app, and opens http://127.0.0.1:8321.


Requires Python 3 and a logged-in Claude Code CLI (`claude`). Claude Code is
the default provider. Anthropic API and OpenCode are available in Settings.
# Let the pipeline run
<img width="3310" height="2060" alt="image" src="https://github.com/user-attachments/assets/40547592-7c11-441d-86c7-646349e22193" />

# Results in clear minimal manner
check the scores , type of error and reasoning
<img width="3326" height="2054" alt="image" src="https://github.com/user-attachments/assets/34dd67f3-5387-4894-8393-e7d1a066473e" />


# providers available 
<img width="1174" height="1240" alt="image" src="https://github.com/user-attachments/assets/7679c9d8-eb44-4cdd-a677-3f7818dad167" />



## What it does

- **Direct** — one answer explicitly negates the other.
- **Inferential** — each answer is plausible alone, but they cannot both be true.
- **False positive** — imprecision about the same event, named and set aside.
- **Filtered out** — normal matching accounts: repeats, agreement and different
  events, kept out of the way rather than labelled false positives.

Near-miss times and quantities are always paired by a deterministic sweep, so a
hedged "around half past two" against a precise "2:34" reaches the classifier
instead of being screened out.

Every confidence score comes from a deterministic rule engine, not the model.
Confirm, dismiss, and export reviews; transcripts and results stay in
`data/sworn.db` on this machine.

## How imprecision is kept out

The classifier does the semantic work; `server/confidence.py` owns every
number. Before a **direct** or **inferential** finding is published, a
quote-grounded materiality guard checks the exact words the model cited:

- Times within **15 minutes** of each other are ordinary recollection, not a
  contradiction (e.g. 02:47 vs 02:50). Times more than **60 minutes** apart
  are treated as materially different.
- Quantities within **25%** of each other are treated as the same estimate.
- A bound is not a point reading: "left before three" vs "spoke at 3:15" is
  not 15-minute imprecision, so bounded times are left to the classifier.
- The guard only demotes direct/inferential to imprecision. It never
  promotes, and it never overrides a one-sided denial.

Each finding records both `model_type` (what Claude said) and `type` (what
was published), plus `overridden` and `override_reason`. The same audit line
is appended to `data/sworn.log` for every finding, so a regression is
traceable without reopening the UI.

## Tested on

- 52 deposition transcripts across 20 matters.
- Offline parser, confidence-engine, and end-to-end pipeline checks,
  including a four-session fixture with court Q&A, narrative prose,
  WhatsApp-style labels, and an email.
- Q&A, speaker-label, narrative, and mixed-format transcripts.

## Tests

```bash
.venv/bin/python tests/test_parser.py
.venv/bin/python tests/test_confidence.py
.venv/bin/python tests/test_pipeline.py
.venv/bin/python tests/run_real_cases.py ashford-inquest
```

`test_pipeline.py` is fully offline: it replaces Claude with a scripted reply
that deliberately mislabels 02:50 vs 02:47 as **direct**, then asserts the
guard demotes it while real denials stay direct. `run_real_cases.py` uses the
logged-in Claude Code CLI and writes `corpus/real-stress/results/<case>.json`.

## Layout

```
run.sh          one-command launcher
server/         parser, pipeline, scoring, storage, API
web/            review workspace (no build step)
corpus/         all transcript material
  samples/      demo matter (two sessions)
  stress/       planted two-session benchmark
  real-stress/  live multi-session matters (including the 4-session fixture)
  cases/        per-matter case files with metadata
  sample-uploads/  upload-format fixtures and new-batch matters
tests/          offline parser, scoring, and pipeline checks
data/sworn.log  per-finding audit log
```
