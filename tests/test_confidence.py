"""Self-test for the deterministic confidence engine (no LLM needed).

Run:  python tests/test_confidence.py
"""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from server.confidence import (  # noqa: E402
    analyze_statement, is_non_answer, near_value_fact, score_pair,
    _time_delta_minutes)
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
sample = open(os.path.join(os.path.dirname(__file__), "..", "corpus", "samples",
                           "whitfield-deposition-2026-03-18.txt")).read()
t = parse_transcript(sample, "March session")
check("parser finds 13 witness answers", len(t.answers) == 13,
      f"got {len(t.answers)}")
first_a = t.answers[0]
check("answer text clean",
      "Dana Whitfield" in first_a.text, first_a.text[:60])

# --- scoring: direct pair should score high -------------------------------
sample2 = open(os.path.join(os.path.dirname(__file__), "..", "corpus", "samples",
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

# --- regression: 02:47 vs 02:50 must never be DIRECT ----------------------
arrest_a = ("At approximately 02:40 on 15 January the patient in bed 7 was "
            "found unresponsive. The cardiac arrest team was called at 02:44 "
            "and arrived at 02:47.")
arrest_b = ('First, the time. I said "ten to three" and I have since looked '
            'at the arrest sheet, which puts the arrest team on scene at '
            '02:50. I do not think I was in the room before 02:50.')
reg = score_pair(arrest_a, arrest_b, "direct",
                 quote_a="arrived at 02:47",
                 quote_b="which puts the arrest team on scene at 02:50")
check("02:47 vs 02:50 is demoted from direct to imprecision",
      reg["type"] == "false_positive", reg["type"])
check("02:47 vs 02:50 override is auditable",
      reg["model_type"] == "direct" and reg["overridden"]
      and reg["guard"]["kind"] == "near_time", reg["guard"])
check("02:47 vs 02:50 delta is 3 minutes",
      reg["signals"]["time_delta_minutes"] == 3,
      reg["signals"]["time_delta_minutes"])
check("quotes are the scoring basis when grounded",
      reg["basis"] == "quotes" and reg["quote_grounded"] == {
          "a": True, "b": True}, (reg["basis"], reg["quote_grounded"]))
check("demoted finding does not emit a false 'no negation' penalty",
      not any(f["key"] == "negation" and f["points"] == -8
              for f in reg["breakdown"]))

# A real denial at the same near time is never overridden.
denial = score_pair("I was there at 2:50 p.m.", "I was not there at 2:47 p.m.",
                    "direct", quote_a="I was there at 2:50 p.m.",
                    quote_b="I was not there at 2:47 p.m.")
check("near time with a denial stays direct",
      denial["type"] == "direct" and not denial["overridden"],
      (denial["type"], denial["override_reason"]))

# 30 minutes is outside the imprecision tolerance.
thirty = score_pair("I arrived at 3:00 p.m.", "I arrived at 3:30 p.m.",
                    "direct")
check("30-minute gap is not demoted",
      thirty["type"] == "direct" and not thirty["overridden"],
      (thirty["type"], thirty["override_reason"]))

# A bound is not a point reading: "before three" vs "3:15" is not 15-minute
# imprecision, because the first statement excludes the second outright.
bounded = score_pair("I left before three that afternoon.",
                     "I spoke to him at 3:15 p.m. in the office.",
                     "inferential",
                     quote_a="I left before three that afternoon.",
                     quote_b="I spoke to him at 3:15 p.m. in the office.")
check("bounded time is not demoted as near-time imprecision",
      bounded["type"] == "inferential" and not bounded["overridden"],
      (bounded["type"], bounded["override_reason"],
       bounded["signals"]["time_delta_minutes"]))

# Near-equal quantities are imprecision; the guard can catch them too.
quantity = score_pair("Twelve people were in the room.",
                      "Fifteen people were in the room.", "direct")
check("near-equal quantities are demoted",
      quantity["type"] == "false_positive"
      and quantity["guard"]["kind"] == "near_quantity",
      quantity.get("guard"))

# --- speech clock parsing --------------------------------------------------
ten_to = analyze_statement("I went in at about ten to three.")
check("'ten to three' parsed as 2:50",
      any(n["value"] == 170 for n in ten_to.numbers if n["kind"] == "time"),
      [n["raw"] for n in ten_to.numbers])
quarter = analyze_statement("I spoke to him at quarter past three.")
check("'quarter past three' parsed as 3:15",
      any(n["value"] == 195 for n in quarter.numbers
          if n["kind"] == "time"),
      [n["raw"] for n in quarter.numbers])
check("24-hour times are not relabelled as assumed p.m.",
      all("assumed" not in n["raw"] for n in
          analyze_statement("02:47 the team arrived.").numbers))

# --- entity noise ----------------------------------------------------------
noise = analyze_statement("The HCA was in there. Nobody else at that point.")
check("sentence-initial filler is not a named entity",
      "The" not in noise.entities and "Nobody" not in noise.entities,
      noise.entities)

# --- mutual denials are not asymmetry --------------------------------------
mutual = score_pair("I did not go down there.", "I never went down there.",
                    "direct")
neg = [f for f in mutual["breakdown"] if f["key"] == "negation"]
check("both sides denying is not scored as asymmetry",
      neg and neg[0]["points"] == 0, neg)

# --- silence, questions, and memory failures are not contradictions --------
refusal = score_pair("No comment.", "I did not sound my horn.", "direct")
check("'No comment' is dismissed as a non-answer",
      refusal["type"] == "false_positive"
      and refusal["guard"]["kind"] == "non_answer",
      (refusal["type"], refusal.get("guard")))
check("a non-answer does not earn negation asymmetry",
      not any(f["key"] == "negation" and f["points"] == 16
              for f in refusal["breakdown"]))

caveat = score_pair("I would not swear to that.",
                    "I saw him in the corridor.", "direct")
check("'I would not swear' is a memory failure, not a denial",
      caveat["type"] == "false_positive"
      and caveat["guard"]["kind"] == "non_answer"
      and not caveat["signals"]["a"]["negations"],
      (caveat["type"], caveat.get("guard"),
       caveat["signals"]["a"]["negations"]))

question = score_pair("Did you sound your horn?",
                      "No, I did not sound it.", "direct")
check("a quoted question cannot support a contradiction",
      question["type"] == "false_positive"
      and question["guard"]["kind"] == "question",
      (question["type"], question.get("guard")))

hedged_denial = score_pair(
    "I do not think I was in the room before 02:50.",
    "02:41 — I went in.",
    "inferential",
    quote_a="I do not think I was in the room before 02:50.",
    quote_b="02:41 — I went in.")
check("a hedged denial is not treated as a pure non-answer",
      hedged_denial["type"] == "inferential"
      and not hedged_denial["overridden"]
      and bool(hedged_denial["signals"]["a"]["negations"]),
      (hedged_denial["type"], hedged_denial["override_reason"],
       hedged_denial["signals"]["a"]["negations"]))

bare_no = score_pair("I signed the sheet.", "no. verbal", "direct")
check("a bare 'no' counts as a denial",
      any(f["key"] == "negation" and f["points"] == 16
          for f in bare_no["breakdown"])
      and bare_no["score"] >= 55,
      (bare_no["score"], bare_no["breakdown"]))

same_time_place = score_pair(
    "I checked on Mr Ellery at two o'clock and he was asleep.",
    "at 02:00 I was in the staff room and did not go on the floor until three.",
    "inferential",
    quote_a="checked on Mr Ellery at two o'clock",
    quote_b="at 02:00 I was in the staff room")
check("an identical clock time does not demote a location conflict",
      same_time_place["type"] == "inferential"
      and not same_time_place["overridden"],
      (same_time_place["type"], same_time_place["override_reason"]))

clock_only = score_pair(
    "I signed it at about half past two.",
    "The register shows I signed at 2:34 p.m.",
    "direct",
    quote_a="about half past two",
    quote_b="2:34 p.m.")
check("a dispute that is only the clock time is demoted to imprecision",
      clock_only["type"] == "false_positive"
      and clock_only["overridden"],
      (clock_only["type"], clock_only["override_reason"]))

check("a caveat inside a substantive answer is not a non-answer",
      not is_non_answer("I signed it at about half past two, though I would "
                        "not swear to the exact minute.")
      and is_non_answer("I would not swear to the minute for any of it.")
      and is_non_answer("I do not recall whether anyone else was there."),
      (is_non_answer("I signed it at about half past two, though I would not "
                     "swear to the exact minute."),
       is_non_answer("I would not swear to the minute for any of it.")))

still_moving = score_pair(
    "I called the signaller at 06:44, while the train was still moving",
    "The clock in the signaller's log shows my call at 06:42 that morning.",
    "direct",
    quote_a="I called the signaller at 06:44, while the train was still moving",
    quote_b="The clock in the signaller's log shows my call at 06:42 that morning.")
check("'still moving' is not a time bound, so a 2-minute gap demotes",
      still_moving["type"] == "false_positive"
      and still_moving["guard"]["kind"] == "near_time",
      (still_moving["type"], still_moving.get("guard")))

promoted = score_pair(
    "I looked at the clock in the cab as I passed the signal: about quarter to seven.",
    "I called the signaller at 06:44, while the train was still moving.",
    "matching",
    quote_a="about quarter to seven",
    quote_b="I called the signaller at 06:44")
check("agreement about a near-identical time is imprecision, not matching",
      promoted["type"] == "false_positive"
      and promoted["guard"]["from"] == "matching",
      (promoted["type"], promoted.get("guard")))

check("the near-value sweep pairs a hedged time with a precise one",
      bool(near_value_fact("I looked at the clock as I passed the signal: "
                           "about quarter to seven.",
                           "The clock in the signaller's log shows my call "
                           "at 06:42 that morning."))
      and near_value_fact("I do not recall whether anyone else was there.",
                          "The register is kept in the top drawer.") is None,
      (near_value_fact("I looked at the clock as I passed the signal: about "
                       "quarter to seven.",
                       "The clock in the signaller's log shows my call at "
                       "06:42 that morning.")))

print()
if FAILURES:
    print(f"{len(FAILURES)} FAILURES: {FAILURES}")
    sys.exit(1)
print("All confidence-engine checks passed.")
