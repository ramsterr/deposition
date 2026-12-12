"""Self-test for the deterministic confidence engine (no LLM needed).

Run:  python tests/test_confidence.py
"""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from server.confidence import (  # noqa: E402
    analyze_statement, score_pair, _time_delta_minutes)
from server.parser import parse_transcript  # noqa: E402

FAILURES = []


def check(name, cond, detail=""):
    status = "PASS" if cond else "FAIL"
    print(f"[{status}] {name} {detail}")
    if not cond:
        FAILURES.append(name)


# --- feature extraction ---------------------------------------------------
s = analyze_statement("I didn't drink anything that night. I have been "
                       "sober for three years.")
check("negation detected", "didn't" in s.negations, s.negations)
check("'no question about it' is NOT a negation",
      not any("no" == n for n in analyze_statement(
          "No question about it.").negations))
check("'no question about it' is NOT a hedge",
      not analyze_statement("No question about it.").hedges)
check("number 'three years' captured",
      any(n["raw"].startswith("three years") for n in s.numbers), s.numbers)

s2 = analyze_statement("I left at 8:05, maybe 8:10. I checked my phone.")
check("clock time parsed", any(n["raw"] == "8:05" for n in s2.numbers),
      [n["raw"] for n in s2.numbers])
check("hedge detected", "maybe" in s2.hedges, s2.hedges)

s3 = analyze_statement("I was home all night. I was in bed by ten o'clock.")
check("word clock time parsed with p.m. assumption",
      any("ten o'clock" in n["raw"] for n in s3.numbers),
      [n["raw"] for n in s3.numbers])
check("absolute cue detected", "all night" in s3.absolutes, s3.absolutes)

s4 = analyze_statement("I worked at my desk until well past midnight on the "
                       "Henderson brief.")
check("midnight parsed as time",
      any("midnight" in n["raw"] for n in s4.numbers), s4.numbers)

# --- time deltas -----------------------------------------------------------
delta, pair = _time_delta_minutes(s3, s4)
check("sleep-10 vs up-past-midnight delta is 120 min", delta == 120,
      f"delta={delta} pair={pair}")

s_around8 = analyze_statement("I left the diner around 8, quarter past "
                               "at the latest.")
check("'around 8' parsed as a time",
      any("8" in n["raw"] and n["kind"] == "time" for n in s_around8.numbers),
      [n["raw"] for n in s_around8.numbers])
delta2, _ = _time_delta_minutes(s_around8, s2)
check("'around 8' vs '8:05' delta is 5 min", delta2 == 5, f"delta={delta2}")

# --- transcripts from the samples ------------------------------------------
sample = open(os.path.join(os.path.dirname(__file__), "..", "samples",
                           "whitfield-deposition-2026-03-18.txt")).read()
t = parse_transcript(sample, "March session")
check("parser finds 13 witness answers", len(t.answers) == 13,
      f"got {len(t.answers)}")
first_a = t.answers[0]
check("answer text clean",
      "Dana Whitfield" in first_a.text, first_a.text[:60])

# --- scoring: direct pair should score high -------------------------------
sample2 = open(os.path.join(os.path.dirname(__file__), "..", "samples",
                            "whitfield-deposition-2026-09-04.txt")).read()
t2 = parse_transcript(sample2, "September session")
loc_a = t.answers[1].text   # "I was home all night... in bed by ten o'clock..."
loc_b = t2.answers[0].text   # "I stepped out around seven... until well past midnight..."
direct = score_pair(loc_a, loc_b, "direct")
check("direct pair scores >= 70", direct["score"] >= 70,
      f"score={direct['score']}")
check("negation feature fired",
      any(f["key"] == "negation" and f["points"] > 0
          for f in direct["breakdown"]))

# --- scoring: inferential sleep pair (verbatim from the samples) -----------
inf = score_pair(
    "I was in bed by ten o'clock.",
    "I worked at my desk until well past midnight on the Henderson brief.",
    "inferential")
check("inferential sleep conflict gets conflicting-times feature",
      any(f["key"] == "numeric" and f["points"] > 0
          for f in inf["breakdown"]),
      [f"{f['key']}:{f['points']}" for f in inf["breakdown"]])
check("inferential scores >= 45", inf["score"] >= 45, f"score={inf['score']}")

# --- scoring: false positive pair (verbatim from the samples) --------------
fp = score_pair(
    "I left the diner around 8, quarter past at the latest.",
    "I left at 8:05, maybe 8:10. I remember because I checked my phone.",
    "false_positive")
fp_feats = {f["key"]: f["points"] for f in fp["breakdown"]}
check("FP: near-agree times dampen score", fp_feats.get("numeric", 0) < 0,
      fp_feats)
check("FP: hedging supports dismissal", fp_feats.get("hedging", 0) > 0,
      fp_feats)
check("FP scores < direct pair", fp["score"] < direct["score"],
      f"fp={fp['score']} direct={direct['score']}")

# --- suspicious dismissal is flagged ---------------------------------------
suspicious = score_pair(
    "I arrived at nine o'clock p.m. sharp.",
    "I got there at eleven o'clock p.m., no question about it.",
    "false_positive")
check("unhedged 2-hour gap flagged as suspicious dismissal",
      any(f["key"] == "coherence" and f["points"] == -15
          for f in suspicious["breakdown"]),
      [f"{f['key']}:{f['points']}" for f in suspicious["breakdown"]])

print()
if FAILURES:
    print(f"{len(FAILURES)} FAILURES: {FAILURES}")
    sys.exit(1)
print("All confidence-engine checks passed.")
