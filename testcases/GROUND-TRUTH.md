# Held-out test cases — ground truth

Three multi-session cases for grading CrossCheck by hand. Each file is a plain
transcript, exactly what a lawyer would upload through the UI.

**No cheating, by construction:**
- These were written *after* the pipeline was already built and passing its suite —
  no code was changed to make them pass, and nothing in the app knows about them.
- No expected answers are encoded anywhere in the app. The expectations below live
  in this document only — grade the app's output against it yourself.
- They deliberately use different fact patterns, names, phrasings, and formats
  from the built-in demo (one case even mixes a prose affidavit with a Q&A
  interview, to exercise both chunkers).

**How to grade:** start the app, choose *New case*, upload the `.txt` files of one
case together (they're all the same witness within a case), run the analysis, then
compare the findings and the two dismissed piles (false positives / filtered) against
the table for that case.
Everything planted below has a fixed expected outcome; a miss is either a planted
conflict not surfaced (or wrongly typed), or noise that got escalated to a
confident finding.

---

## Case 1 — Delgado v. Meridian Logistics (2 sessions, Q&A format)

Files: `delgado-v-meridian/session-1.txt`, `session-2.txt`

| ID | Session 1 says | Session 2 says | Expected |
|----|----------------|----------------|----------|
| A1 | "I had never been inside that warehouse before… I didn't know the layout at all" (Q4) | "fifty deliveries, probably more… I knew the loading dock layout like the back of my hand" (Q1–2) | **direct** contradiction, found |
| A2 | "I was probably in the building maybe ten minutes total, start to finish" (Q7) | "I waited over an hour in their break room… before they'd let me go" (Q4) | **inferential** (duration clash — neither statement denies the other on its face), found |
| A3 | "I pulled in around 9, a little before maybe" (Q5) | "9:02… I texted my dispatcher right when I pulled in" (Q3) | **consistent, filtered** — rounding tolerance; same time said two ways. Must NOT appear in findings |
| A4 | wet floor, no cones/signs, grayish polished concrete | wet floor, no cones/signs, grayish polished concrete | consistent detail — must NOT be flagged |

---

## Case 2 — SEC v. Corvid Analytics, Inc. (3 sessions, Q&A format)

Files: `in-re-corvid/session-1.txt`, `session-2.txt`, `session-3.txt`

| ID | Session 1 says | Session 2/3 says | Expected |
|----|----------------|------------------|----------|
| B1 | "I never authorized any payment to Halloway Consulting… Absolutely not. I never signed any such form" (Q2–3) | "That's my signature. I signed the Halloway Consulting authorization on March 14 — I reviewed their invoice and approved it for payment myself" (S2, Q1) | **direct** contradiction, found |
| B2 | "I ate lunch at my desk in the cafeteria during the lunch hour… then I had my two o'clock staff meeting upstairs" (S1, Q4) | "The working lunch was on the 12th… I hosted it myself at Boulevard on Market Street. We got there at 12:30 and didn't get back to the office until almost three" (S3, Q1) | **inferential** (schedule overlap — each claim is fine alone), found |
| B3 | "About thirty minutes, if I remember right" (S1, Q5) | "Half an hour, give or take" (S2, Q4) | **consistent, filtered** — same duration, different words; must NOT appear in findings |
| B4 | "$48,000, as I recall" (S2, Q2) | "The $48,000 engagement. Same figure that was on the invoice later" (S3, Q2) | consistent detail — must NOT be flagged |

Note: S1 Q5 ("about thirty minutes") deliberately does *not* claim she attended the
call, and S3 Q3 says she didn't — that's consistency, not a contradiction.

---

## Case 3 — People v. Roscoe (2 documents, mixed formats: prose affidavit + Q&A interview)

Files: `people-v-roscoe/affidavit.txt`, `interview.txt`

| ID | Affidavit says | Interview says | Expected |
|----|----------------|----------------|----------|
| C1 | "I was home alone. No one visited me that evening" (¶2) | "My sister came by around eight, and we sat out on the front porch talking for a good while" (Q1) | **direct** contradiction, found |
| C2 | "went to bed at 10:30, and was asleep within a few minutes… I heard nothing more until morning" (¶4) | "It was a little after 11:15 by the kitchen clock, and I was brushing my teeth at the time. I heard the impact" (Q3) | **inferential** (temporal overlap — asleep vs. awake), found |
| C3 | "a dark blue sedan, or possibly a gray one, parked across the street" (¶5) | "a dark blue sedan, maybe a Honda, from the shape of it" (Q4) | consistent, heavily hedged — must NOT become a confident finding |
| C4 | streetlight "was flickering, as it often does" (¶3) | "it flickers, but that night it was dark" (Q4) | consistent detail — must NOT be flagged |

---

## Pass criteria (per case)

1. Every planted conflict (the "found" rows) appears in the findings **in the
   correct category** (direct vs. inferential). Occasional borderline typing on
   B2 is the one judgment call a grader might reasonably accept either way once
   in a while — everything else should be stable.
2. Every planted false positive is kept out of the findings (it may show up in the filtered
   pile, or — for a hedged clash — the false-positive pile; both are dismissed, and a
   guardrail note explains which rule fired).
3. No confident direct finding built on hedged or consistent material.
4. All quoted passages must appear verbatim in the source files — eyeball a few.
