# Stress cases

Three cases, 13 sessions, deliberately awkward. **No answer key, and I have not run the engine
on any of them** — the point is that you judge the output, so there is nothing here to tune
against. Add these to `eval/` only if you want them scored later.

Each case folder has its own README listing what is planted (should be found) and what is a
trap (should *not* be found), so you can judge precision as well as recall.

| Case | Sessions | Domains | Formats |
|---|---|---|---|
| `harbour-general` | 5 | clinical / inquest | hospital form, timed nursing notes, court-reporter deposition, recorded interview, email |
| `northgate-works` | 4 | construction / contract | site diary, email with forward chain, WhatsApp export, Q&A interview |
| `eastfield-road` | 4 | road traffic / criminal | witness statement, 999 call, officer's notebook, interview under caution |

## What is being exercised

**Input shapes**: numbered court-reporter lines, `Q.`/`A.` and `Q`/`A` and bare `Q:`/`A:`, named
speakers (`DR FARROW:`), WhatsApp `[07:02] Name (role):` lines, timestamps inside a call
transcript, `[inaudible]` markers, forward-chain `>>>` markers, signature blocks, letterheads,
list-style diaries with abbreviations, passive voice, third-person reports about the witness.

**Question genres**: plain fact, open narrative, leading with a negative premise
("you didn't sign it, did you?"), leading with a hostile premise ("isn't it true that..."),
multi-part, document-based, memory ("do you recall"), opinion (declined), foundation
("how do you know"), sequence ("before or after"), a question answered twice, and an
objection with a ruling.

**Answer shapes**: "I could not say", "I would not swear to that", "some time", "maybe",
"I think", admissions of correction, "no comment", a scope qualifier ("at that point",
"that week", "not more than five"), and a straight denial.

**Traps that should NOT be reported** are listed per case. The general shapes are: numbers that
all agree, a fact repeated in different words, silence where another account speaks, "no
comment", and two statements that look opposed but are compatible ("I braked" and "I was still
moving" — both true).

## How to run

http://localhost:4173 → **Upload** → one session per file → set each date from the filename →
set the provider to **Claude Code CLI** in **Model** → **Analyse**.

Each case takes one to two minutes. If a case returns nothing, check the stage details in the
progress card first: "no verifiable claims were read" points at the reader, not at the witness.
