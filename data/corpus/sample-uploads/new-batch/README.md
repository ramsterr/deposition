# New sample batch — drop-in files for the browser

Five cases, 11 sessions, written fresh on 2025-… for manual testing.

**I have not run the engine on any of these.** There is no answer key here on purpose — the
point is that you judge the output yourself, not that it scores well against a rubric I wrote.
Do not add these to `eval/`; they are for human review.

| Case | Sessions | Formats | What to look for |
|---|---|---|---|
| `pharmacy-dispensing` | 2 | typed statement, then a Q/A transcript | a dose changed (nine against ten millilitres), a check that appears then disappears, a batch number never written, and one statement that is consistent (nobody else contradictions about the label) |
| `airline-catering` | 2 | email, then a memo | six carts against five, who supervised the load, and one consistent fact (the door closed before the disputed removal) |
| `school-safeguarding` | 3 | same-day note, email, Q/A | a pupil who was spoken to and is then unseen; whether staff followed him; a time that agrees across all three |
| `payroll-timekeeping` | 2 | timesheet note, Q/A | start time, number of breaks, time actually on the line |
| `cyber-incident` | 2 | incident log, letter to a regulator | when the laptop was isolated, whether passwords were reset that night, and the travel explanation that flips |

Notes on what is *not* a contradiction in these files, so you can judge precision too:

- `pharmacy-dispensing`: both accounts agree the prescription sheet was checked.
- `airline-catering`: both agree the aircraft door was closed.
- `school-safeguarding`: all three agree the time was about 10:20.
- `payroll-timekeeping`: nothing is consistent on purpose — this one is all discrepancies.
- `cyber-incident`: both accounts agree the analyst was on call and the user was telephoned.

## How to run one

Open http://localhost:4173, add one session per file (paste the text or use **Upload .txt**),
give each session the date from its filename, then set the provider to **Claude Code CLI** in
settings before analysing.
