"""Parser self-test: every supported transcript format + date detection.

Run:  python tests/test_parser.py
"""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from server.parser import parse_transcript, detect_date  # noqa: E402

FAILURES = []


def check(name, cond, detail=""):
    status = "PASS" if cond else "FAIL"
    print(f"[{status}] {name} {detail}")
    if not cond:
        FAILURES.append(name)


SAMPLES = os.path.join(os.path.dirname(__file__), "..", "corpus", "samples")

# --- 1. classic court-reporter format --------------------------------------
classic = open(os.path.join(SAMPLES,
                            "whitfield-deposition-2026-03-18.txt")).read()
t = parse_transcript(classic, "March session")
check("classic: 13 witness answers", len(t.answers) == 13,
      f"got {len(t.answers)}")
check("classic: mode is qa", t.mode == "qa", t.mode)
check("classic: date from header", t.date == "2026-03-18", t.date)
check("classic: first answer clean", t.answers[0].text == "Dana Whitfield.",
      t.answers[0].text[:60])
check("classic: question before answer",
      "full name" in t.turns[t.answers[0].seq - 1].text)

# --- 2. colon-labelled Q:/A: dialogue --------------------------------------
colon = """Q: Where were you on the evening of January 14?
A: I was home all night.
Q: Did you leave the apartment at any point?
A: No, I never left.
Q: Anyone with you?
A: Just my cat.
"""
t2 = parse_transcript(colon, "colon session", date="2025-01-20")
check("colon: 3 answers", len(t2.answers) == 3, f"got {len(t2.answers)}")
check("colon: roles alternate", [x.role for x in t2.turns] ==
      ["question", "answer", "question", "answer", "question", "answer"])
check("colon: answer text kept",
      t2.answers[0].text == "I was home all night.", t2.answers[0].text)
check("colon: date override used", t2.date == "2025-01-20", t2.date)

# --- 3. speaker-label format ----------------------------------------------
labels = """EXAMINATION BY MR. DELGADO:
MR. DELGADO: Ms. Whitfield, where were you that evening?
DANA WHITFIELD: I was home all night. I did not leave.
MR. DELGADO: Did anyone visit you?
DANA WHITFIELD: No one came over. I was alone with my cat.
"""
t3 = parse_transcript(labels, "label session")
check("labels: 2 answers", len(t3.answers) == 2, f"got {len(t3.answers)}")
check("labels: witness identified", all(
    a.speaker.upper() == "DANA WHITFIELD" for a in t3.answers),
    [a.speaker for a in t3.answers])
check("labels: counsel mapped to questions", all(
    x.role == "question" for x in t3.turns
    if x.speaker.upper().startswith("MR.")),
    [(x.speaker, x.role) for x in t3.turns])
check("labels: mode is labels", t3.mode == "labels", t3.mode)

# --- 4. narrative prose fallback ------------------------------------------
prose = """I was at home all night on January 14. I made dinner and watched the news.
My sister called around nine and we spoke for about fifteen minutes.

I went to bed at ten o'clock. I did not leave the apartment at any point.
"""
t4 = parse_transcript(prose, "narrative session")
check("narrative: answers found", len(t4.answers) >= 2,
      f"got {len(t4.answers)}")
check("narrative: mode is narrative", t4.mode == "narrative", t4.mode)
check("narrative: text preserved",
      "sister called" in t4.answers[0].text
      and "went to bed" in t4.answers[1].text,
      [a.text[:50] for a in t4.answers])

# --- 5. inline dialogue on one line ---------------------------------------
inline = "Q: Where were you? A: Home all night. Q: Alone? A: Just the cat."
t5 = parse_transcript(inline, "inline session")
check("inline: 2 answers from one line", len(t5.answers) == 2,
      f"got {len(t5.answers)}")

# --- 6. timestamped lines --------------------------------------------------
stamped = """[00:01:23] Q: Where were you that night?
[00:01:30] A: I was home all night.
[00:02:11] Q: Did you leave?
[00:02:19] A: No, never.
"""
t6 = parse_transcript(stamped, "timestamped")
check("timestamps: 2 answers", len(t6.answers) == 2, f"got {len(t6.answers)}")
check("timestamps: prefix stripped",
      not t6.answers[0].text.startswith("["), t6.answers[0].text[:40])

# --- 7. date detection -----------------------------------------------------
check("date: header form",
      detect_date("Wednesday, March 18, 2026\nQ: ...", "") == "2026-03-18")
check("date: filename 'session 01 2025 02 20'",
      detect_date("no dates in body", "session 01 2025 02 20") == "2025-02-20")
check("date: ISO form",
      detect_date("Recorded 2025-02-20 at 09:00", "") == "2025-02-20")
check("date: day-first slash",
      detect_date("dated 20/02/2025", "") == "2025-02-20")
check("date: month-first slash",
      detect_date("dated 02/20/2025", "") == "2025-02-20")
check("date: none", detect_date("nothing here", "transcript") is None)

# --- 8. the reported failure scenario -------------------------------------
session1 = """On the evening of February 20 I was at home all night.
I made dinner and watched the news. My sister called around nine.
I went to bed at ten o'clock.
"""
session2 = """On the evening of February 20 I stepped out around seven to
buy cigarettes at the corner store. I was back by eight.
I worked at my desk until well past midnight.
"""
t7 = parse_transcript(session1, "session 01 2025 02 20")
t8 = parse_transcript(session2, "session 02 2025 06 11")
check("'session 01 2025 02 20': answers parse", len(t7.answers) >= 1,
      f"got {len(t7.answers)}")
check("'session 01 2025 02 20': date parsed", t7.date == "2025-02-20", t7.date)
check("'session 02 2025 06 11': date parsed", t8.date == "2025-06-11", t8.date)

# --- 9. long paragraph chunking -------------------------------------------
long_para = "I was home. " * 200  # ~2600 chars, one paragraph
t9 = parse_transcript(long_para, "long")
check("long paragraph: chunked into multiple statements",
      len(t9.answers) > 1, f"got {len(t9.answers)}")

print()
if FAILURES:
    print(f"{len(FAILURES)} FAILURES: {FAILURES}")
    sys.exit(1)
print("All parser checks passed.")
