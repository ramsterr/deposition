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



## What it does

- **Direct** — one answer explicitly negates the other.
- **Inferential** — each answer is plausible alone, but they cannot both be true.
- **Imprecision** — ordinary recall variance, kept out of the way.

Every confidence score comes from a deterministic rule engine, not the model.
Confirm, dismiss, and export reviews; transcripts and results stay in
`data/sworn.db` on this machine.

## Tested on

- 52 deposition transcripts across 20 matters.
- 51 offline checks: 29 parser checks and 22 confidence-engine checks.
- Q&A, speaker-label, narrative, and mixed-format transcripts.

## Layout

```
run.sh          one-command launcher
server/         parser, pipeline, scoring, storage, API
web/            review workspace (no build step)
samples/        demo matter (two sessions)
tests/          offline parser and scoring checks
```
