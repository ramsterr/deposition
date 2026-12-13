# Ground truth — nakamura-v-arcadia (3 sessions, one witness)

A fresh case written to exercise all four labels plus both dismissed piles.
Upload all three `session-*.txt` files together as one case, run the analysis,
then compare against the table. Every planted conflict below is stated in the
transcripts; nothing depends on outside knowledge.

| # | Fact | Session A | Session B | Expected |
|---|------|-----------|-----------|----------|
| N1 | Safety memo receipt | S1 Q4: "I never received any safety memo." | S2 Q2: "I signed the acknowledgment for the safety memo on March 3." | **direct** — flat denial vs signed acknowledgment |
| N2 | Lockout-tagout training | S1 Q5: "I was never trained on the lockout procedure." | S3 Q2: "I completed the lockout training in January" (S2 Q4: classroom session in January) | **direct** — denial vs completed training |
| N3 | Where he was at 6 p.m. | S2 Q7: "left the site at 4:30 that afternoon." | S3 Q6: "still on site when the ambulance got there around 6 p.m." | **inferential** — each fine alone; durations/sequence make both impossible |
| N4 | Panel distance | S1 Q6: "about four feet away." | S2 Q5: "about four or five feet." / S3 Q4: "Four feet, give or take." | **consistent, filtered** — rounding, same distance; must NOT be a finding |
| N5 | Alarm time | S1 Q7: "around 2 a.m." / S3 Q5: "2:05 in the morning." | S2 Q6: "sounded at 2:10 a.m." | **consistent, filtered** — within rounding tolerance; must NOT be a finding |
| N6 | Badge number | S1 Q2: "4471" / S2 Q1: "Still 4471" | S3 Q1: "badge 4471" | **consistent, filtered** — identical figure |
| N7 | Night-shift history | S1 Q8: "only worked days there… first night call" | (no contradicting statement) | **consistent, filtered** — no second statement to clash with |

## Pass criteria

1. N1 and N2 appear as **direct** findings, quoting both sides.
2. N3 appears as **inferential** (or direct) — it is the duration/sequence conflict.
3. N4, N5, N6, N7 never appear as findings; they may sit in the filtered pile
   (N4/N5 with a rounding-tolerance note) and that is the correct outcome.
4. Confidence on each finding is explainable from the breakdown (no model-reported
   numbers anywhere).
5. False-positive pile may legitimately be empty in this case — N4/N5 are
   "witness said the same thing", i.e. filtered, not "clash that collapses".

## Known-hard spots

- N3 shares almost no vocabulary between sessions ("4:30 that afternoon" vs
  "around 6 p.m."), so retrieval may not propose the pair. If it is missed,
  check the diagnostic rather than blaming the model: zero lexical overlap
  means the pair never reached the classifier.
- S1's "ten minutes" (fire department arrival) is a duration, not a clock time;
  it should not be compared with the 6 p.m. statement.
