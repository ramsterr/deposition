"""Offline end-to-end pipeline test with a scripted Claude reply.

The fixture is deliberately awkward: four sessions, four different input
shapes (court-reporter Q&A, narrative prose, WhatsApp-style labels, an email)
and no shared formatting. It plants:

  * a 02:50 vs 02:47 arrival difference that the fake classifier wrongly
    types DIRECT (the real regression), and which the materiality guard must
    demote to imprecision;
  * a denial ("never spoke to the foreman") against an affirmation, which
    must stay DIRECT;
  * a permit denial against a signed permit, which must stay DIRECT;
  * a "left before three" vs "still there at 3:30" conflict, which must stay
    INFERENTIAL because the gap is outside the imprecision tolerance.

Run:  .venv/bin/python tests/test_pipeline.py
"""
from __future__ import annotations

import asyncio
import json
import logging
import re
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from server import llm, logging_setup, pipeline  # noqa: E402
from server.parser import parse_transcript  # noqa: E402

FIXTURE = ROOT / "tests" / "fixtures" / "multisession"
FAILURES = []


def check(name, cond, detail=""):
    print(f"[{'PASS' if cond else 'FAIL'}] {name} {detail}")
    if not cond:
        FAILURES.append(name)


# --------------------------------------------------------------- fake Claude

def _parse_list(block: str) -> list[tuple[str, str]]:
    out = []
    for line in block.splitlines():
        m = re.match(r"^\[(T\d+-\d+(?:-\d+)?)\]\s+(.*?)\s+\(topic:", line)
        if m:
            out.append((m.group(1), m.group(2)))
    return out


def _fake_extract(prompt: str) -> list[dict]:
    pattern = re.compile(
        r"\[(T\d+-\d+)\] Q: (.*?)\n\s+A: (.*?)(?=\n\[T|\n\nTask:|\Z)",
        re.S)
    items = []
    for m in pattern.finditer(prompt):
        base = m.group(1)
        answer = " ".join(m.group(3).split())
        items.append({"id": f"{base}-1", "statement": base,
                      "claim": answer[:300], "topic": "fact"})
    return items


def _pair_reason(a_claim: str, b_claim: str) -> str:
    def split(neg: str, pos: str) -> bool:
        return (neg in a_claim and pos in b_claim) \
            or (neg in b_claim and pos in a_claim)

    if split("2:50", "2:47"):
        return "near_time"
    if split("never spoke to the foreman", "spoke with the foreman"):
        return "foreman"
    if split("never signed the permit",
             "I signed the permit at about 2:55 p.m.") \
            or split("never signed the permit",
                     "I signed the permit at 2:55 p.m."):
        return "permit"
    if split("left before three", "still at the office at 3:30"):
        return "leave"
    return ""


def _fake_pair(prompt: str) -> list[dict]:
    a_block = re.search(
        r"LIST A \(session: .*?\):\n(.*?)\n\nLIST B", prompt, re.S)
    b_block = re.search(
        r"LIST B \(session: .*?\):\n(.*?)\n\nIdentify", prompt, re.S)
    if not a_block or not b_block:
        return []
    list_a = _parse_list(a_block.group(1))
    list_b = _parse_list(b_block.group(1))
    pairs = []
    for aid, a_claim in list_a:
        for bid, b_claim in list_b:
            reason = _pair_reason(a_claim, b_claim)
            if reason:
                pairs.append({"a": aid, "b": bid, "why": reason})
    return pairs


def _classify_block(block: str) -> dict:
    answers = re.findall(r'Witness answered: "(.*)"', block)
    reason = re.search(r"Screening reason: (.*)", block)
    a_text = answers[0] if answers else ""
    b_text = answers[1] if len(answers) > 1 else ""
    kind = (reason.group(1).strip() if reason else "")

    def quote(text: str, options: list[str]) -> str:
        for option in options:
            if option in text:
                return option
        return text[:80]

    if kind == "near_time":
        return {
            "type": "direct",
            "conflict_point": "The time the witness reached the site office.",
            "explanation": "The accounts give 2:50 p.m. and 2:47 p.m.",
            "quote_a": quote(a_text, ["2:50 p.m.", "2:47 p.m."]),
            "quote_b": quote(b_text, ["2:47 p.m.", "2:50 p.m."]),
        }
    if kind == "foreman":
        return {
            "type": "direct",
            "conflict_point": "Whether the witness spoke with the foreman.",
            "explanation": "One account denies any conversation.",
            "quote_a": quote(a_text, ["never spoke to the foreman",
                                      "spoke with the foreman at about 3:15 p.m."]),
            "quote_b": quote(b_text, ["spoke with the foreman at about 3:15 p.m.",
                                      "never spoke to the foreman"]),
        }
    if kind == "permit":
        return {
            "type": "direct",
            "conflict_point": "Whether the witness signed the permit.",
            "explanation": "One account denies signing; another admits it.",
            "quote_a": quote(a_text, ["never signed the permit",
                                      "signed the permit"]),
            "quote_b": quote(b_text, ["never signed the permit",
                                      "signed the permit"]),
        }
    if kind == "leave":
        return {
            "type": "inferential",
            "conflict_point": "How long the witness stayed at the office.",
            "explanation": "Leaving before three cannot be squared with "
                           "still being there at 3:30.",
            "quote_a": quote(a_text, ["left before three",
                                      "still at the office at 3:30 p.m."]),
            "quote_b": quote(b_text, ["still at the office at 3:30 p.m.",
                                      "left before three"]),
        }
    return {"type": "false_positive", "conflict_point": "unrelated",
            "explanation": "", "quote_a": "", "quote_b": ""}


def _kind_from_text(prompt: str) -> str:
    if "never spoke to the foreman" in prompt:
        return "foreman"
    if "never signed the permit" in prompt:
        return "permit"
    if "left before three" in prompt:
        return "leave"
    if "2:50" in prompt or "2:47" in prompt:
        return "near_time"
    return ""


def _fake_classify(prompt: str) -> dict | list:
    if "Below are the" in prompt:
        blocks = re.findall(
            r"\nITEM (\d+)\n(.*?)(?=\n\nITEM \d+\n|\n\nReturn ONLY)",
            prompt, re.S)
        out = []
        for index, block in blocks:
            item = _classify_block(block)
            item["index"] = int(index)
            out.append(item)
        return out
    return _classify_block(prompt)


def _verify_block(block: str) -> dict:
    """The verify pass re-derives the scripted type from the record."""
    blob = " ".join(re.findall(r'Witness answered: "(.*)"', block))
    kind = ""
    if "never spoke to the foreman" in blob:
        kind = "foreman"
    elif "never signed the permit" in blob:
        kind = "permit"
    elif "left before three" in blob:
        kind = "leave"
    elif "2:50" in blob or "2:47" in blob:
        kind = "near_time"
    item = _classify_block(f"Screening reason: {kind}" if kind else "")
    t = item["type"]
    return {
        "same_fact": "no" if t == "false_positive" else "yes",
        "both_true_possible": "yes" if t == "false_positive" else "no",
        "visible_on_face": "yes" if t == "direct" else "no",
        "is_imprecision": "yes" if t == "false_positive" else "no",
        "type": t,
    }


def _fake_double_check(prompt: str) -> dict | list:
    """Single and batched verify calls re-derive the scripted type."""
    if "Below are the" in prompt:
        blocks = re.findall(
            r"\nITEM (\d+)\n(.*?)(?=\n\nITEM \d+\n|\n\nReturn ONLY)",
            prompt, re.S)
        out = []
        for index, block in blocks:
            item = _verify_block(block)
            item["index"] = int(index)
            out.append(item)
        return out
    return _verify_block(prompt)


def _fake_adjudicate(prompt: str) -> dict | list:
    if "Below are the" in prompt:
        blocks = re.findall(
            r"\nITEM (\d+)\n(.*?)(?=\n\nITEM \d+\n|\n\nReturn ONLY)",
            prompt, re.S)
        out = []
        for index, block in blocks:
            item = _adjudicate_block(block)
            item["index"] = int(index)
            out.append(item)
        return out
    return _adjudicate_block(prompt)


def _adjudicate_block(block: str) -> dict:
    item = _classify_block("")
    if _kind_from_text(block):
        item = _classify_block(f"Screening reason: {_kind_from_text(block)}")
    t = item["type"]
    item["same_fact"] = "no" if t == "false_positive" else "yes"
    item["both_true_possible"] = "yes" if t == "false_positive" else "no"
    item["visible_on_face"] = "yes" if t == "direct" else "no"
    return item


async def _fake_ask_json(prompt: str, system: str = "",
                         tier: str = "primary", retries: int = 2):
    await asyncio.sleep(0)
    if "Task: extract every distinct FACTUAL ASSERTION" in prompt:
        return _fake_extract(prompt)
    if "You are screening for conflicts" in prompt:
        return _fake_pair(prompt)
    if "You are classifying" in prompt:
        return _fake_classify(prompt)
    if "You are double-checking" in prompt:
        return _fake_double_check(prompt)
    if "You are the tie-breaker" in prompt:
        return _fake_adjudicate(prompt)
    raise AssertionError(f"unexpected prompt: {prompt[:120]!r}")


# ------------------------------------------------------------------- suite

def load_transcripts():
    transcripts = []
    for path in sorted(FIXTURE.glob("session-*.txt")):
        transcript = parse_transcript(path.read_text(encoding="utf-8"),
                                      path.stem)
        m = re.search(r"(\d{4}-\d{2}-\d{2})", path.stem)
        if m:
            transcript.date = m.group(1)
        transcripts.append(transcript)
    return transcripts


def _quote_blob(finding: dict) -> str:
    return " ".join([finding.get("quote_a", ""), finding.get("quote_b", ""),
                     finding.get("conflict_point", "")])


async def main() -> None:
    (ROOT / "data").mkdir(exist_ok=True)
    tmp = tempfile.mkdtemp(prefix="sworn-test-", dir=ROOT / "data")
    logging_setup.reset()
    logging_setup.setup(tmp)
    logging.getLogger("sworn").setLevel(logging.INFO)

    transcripts = load_transcripts()
    check("fixture parses 4 sessions", len(transcripts) == 4,
          [t.name for t in transcripts])
    check("fixture is genuinely multi-format",
          len({t.mode for t in transcripts}) >= 3,
          [(t.name, t.mode) for t in transcripts])

    original = llm.ask_json
    llm.ask_json = _fake_ask_json
    try:
        result = await pipeline.run_analysis(
            transcripts, lambda *a, **k: None)
    finally:
        llm.ask_json = original

    stats = result["stats"]
    findings = result["findings"]
    dismissed = result["dismissed"]
    check("all four sessions reached the pipeline", stats["sessions"] == 4,
          stats["sessions"])
    check("scripted LLM produced no failures", stats["llm_failures"] == 0,
          stats["llm_failures"])
    check("assertions were extracted", stats["assertions"] >= 8,
          stats["assertions"])
    check("candidates were screened", stats["candidates"] > 0,
          stats["candidates"])

    near = [f for f in dismissed
            if "2:50" in _quote_blob(f) and "2:47" in _quote_blob(f)]
    check("02:50 vs 02:47 is in dismissed, not findings", len(near) == 1,
          len(near))
    if near:
        f = near[0]
        check("02:50 vs 02:47 final type is imprecision",
              f["type"] == "false_positive", f["type"])
        check("02:50 vs 02:47 records the model's DIRECT label",
              f["model_type"] == "direct", f["model_type"])
        check("02:50 vs 02:47 override is recorded",
              f["overridden"] and f["signals"]["time_delta_minutes"] == 3,
              (f["overridden"], f["signals"]["time_delta_minutes"]))
        check("02:50 vs 02:47 quotes are grounded",
              f["signals"]["quote_grounded"] == {"a": True, "b": True},
              f["signals"]["quote_grounded"])
    check("no finding repeats the 02:50 vs 02:47 false positive",
          not any("2:50" in _quote_blob(f) and "2:47" in _quote_blob(f)
                  for f in findings))

    foreman = [f for f in findings
               if "never spoke to the foreman" in
               (f["quote_a"] + " " + f["quote_b"]).lower()
               and "spoke with the foreman" in
               (f["quote_a"] + " " + f["quote_b"]).lower()]
    check("foreman denial stays a direct finding", bool(foreman),
          [_quote_blob(f) for f in foreman])
    check("foreman finding was not overridden by the guard",
          all(not f["overridden"] for f in foreman),
          [f["override_reason"] for f in foreman])

    permit = []
    for f in findings:
        qa = f["quote_a"].lower()
        qb = f["quote_b"].lower()
        if ("never signed the permit" in qa and "signed the permit" in qb
                and "never" not in qb) \
                or ("never signed the permit" in qb
                    and "signed the permit" in qa and "never" not in qa):
            permit.append(f)
    check("permit denial stays a direct finding", bool(permit),
          [_quote_blob(f) for f in permit])

    leave = [f for f in findings if f["type"] == "inferential"
             and "3:30" in _quote_blob(f)]
    check("leaving-before-three vs 3:30 stays inferential", bool(leave),
          [(f["type"], f["signals"]["time_delta_minutes"]) for f in leave])

    check("guard recorded exactly the near-specific override",
          stats["overrides"] >= 1, stats["overrides"])

    log_path = Path(tmp) / "sworn.log"
    for handler in logging.getLogger("sworn").handlers:
        handler.flush()
    text = log_path.read_text(encoding="utf-8") if log_path.exists() else ""
    finding_lines = [line for line in text.splitlines() if "FINDING" in line]
    near_lines = [line for line in finding_lines
                  if '"quote_a": "2:50 p.m."' in line
                  and '"final_type": "false_positive"' in line
                  and '"model_type": "direct"' in line]
    check("audit log was written", bool(finding_lines), log_path)
    check("audit log records the exact override line",
          len(near_lines) == 1, near_lines[:1])

    # candidate cap must not starve the later session pairs
    fake = []
    for pair in ((0, 1), (0, 2)):
        for n in range(5):
            fake.append({
                "a": {"transcript": pair[0], "statement": f"T{pair[0]}-{n}"},
                "b": {"transcript": pair[1], "statement": f"T{pair[1]}-{n}"},
            })
    capped = pipeline._cap_candidates(fake, 6)
    counts = {}
    for c in capped:
        key = (c["a"]["transcript"], c["b"]["transcript"])
        counts[key] = counts.get(key, 0) + 1
    check("candidate cap is shared across session pairs",
          counts == {(0, 1): 3, (0, 2): 3}, counts)

    check("assertion id suffix maps to the turn, not the assertion",
          pipeline._base_statement_id("T0-12-3") == "T0-12"
          and pipeline._base_statement_id("T0-12") == "T0-12",
          pipeline._base_statement_id("T0-12-3"))

    def mk(typ, a_i, b_i, qa, qb, fact, score):
        return {
            "type": typ, "score": score, "quote_a": qa, "quote_b": qb,
            "conflict_point": fact, "shared_fact": fact,
            "session_a": {"transcript": f"s{a_i}", "seq": 0,
                          "date": "", "line_start": 1, "line_end": 2},
            "session_b": {"transcript": f"s{b_i}", "seq": 1,
                          "date": "", "line_start": 3, "line_end": 4},
        }

    merged = pipeline._dedupe([
        mk("inferential", 0, 1, "I left before three",
           "I was still there at 3:30", "whether she left before 3", 37),
        mk("direct", 2, 3, "I left before three",
           "I was still there at 3:30", "whether she left before 3", 61),
    ])
    check("same repeated assertion merges across session pairs",
          len(merged) == 1 and merged[0]["type"] == "direct"
          and len(merged[0]["citations"]) == 4,
          (len(merged), merged[0]["type"] if merged else None,
           len(merged[0]["citations"]) if merged else None))
    check("type disagreement across session pairs is recorded for re-check",
          merged[0].get("disputed_types") == ["direct", "inferential"],
          merged[0].get("disputed_types"))

    contained = pipeline._dedupe([
        mk("inferential", 0, 1, "I left before three",
           "I was still there at 3:30", "whether she stayed past 3", 37),
        mk("direct", 2, 3, "I left before three, like I said",
           "I was still there at 3:30 when the rain started",
           "whether she left before 3", 61),
    ])
    check("longer repeats of the same quote merge too",
          len(contained) == 1 and contained[0]["type"] == "direct",
          (len(contained), contained[0]["type"] if contained else None))

    partial = pipeline._dedupe([
        mk("false_positive", 0, 1, "Nobody else at that point.",
           "A third person came in behind me.",
           "whether anyone else was in the room", 58),
        mk("inferential", 2, 3, "Nobody else at that point.",
           "I now recall the student nurse came in behind me.",
           "whether anyone else was in the room with the witness", 53),
    ])
    check("same quote with related fact wording merges and keeps the stronger type",
          len(partial) == 1 and partial[0]["type"] == "inferential",
          (len(partial), partial[0]["type"] if partial else None))
    check("a false_positive/inferential disagreement is never resolved by dismissal",
          pipeline._conservative_type(["false_positive", "inferential"])
          == "inferential"
          and pipeline._conservative_type(["false_positive", "direct"])
          == "direct"
          and pipeline._conservative_type(["direct", "inferential"])
          == "inferential",
          (pipeline._conservative_type(["false_positive", "inferential"]),
           pipeline._conservative_type(["false_positive", "direct"]),
           pipeline._conservative_type(["direct", "inferential"])))
    check("a matching/conflict disagreement keeps the conflict",
          pipeline._conservative_type(["matching", "direct"]) == "direct"
          and pipeline._conservative_type(["matching", "inferential"])
          == "inferential"
          and pipeline._conservative_type(["matching", "false_positive"])
          == "false_positive",
          (pipeline._conservative_type(["matching", "direct"]),
           pipeline._conservative_type(["matching", "inferential"]),
           pipeline._conservative_type(["matching", "false_positive"])))
    A = {"id": "T0-1-1", "transcript": "s1", "seq": 1, "claim":
         "I signed the register at about half past two.", "topic": "signing"}
    B = {"id": "T1-1-1", "transcript": "s2", "seq": 1, "claim":
         "The register shows I signed at 2:34 p.m.", "topic": "signing"}
    C = {"id": "T1-2-2", "transcript": "s2", "seq": 2, "claim":
         "The isolation took around forty minutes.", "topic": "duration"}
    D = {"id": "T2-2-2", "transcript": "s3", "seq": 2, "claim":
         "That is 45 minutes isolated, pump back in service.", "topic": "duration"}
    E = {"id": "T1-3-3", "transcript": "s2", "seq": 3, "claim":
         "I could not say what the gauge read.", "topic": "gauge"}
    F = {"id": "T2-3-3", "transcript": "s3", "seq": 3, "claim":
         "The gauge read 4.2 bar at the panel.", "topic": "gauge"}
    pool = {x["id"]: x for x in (A, B, C, D, E, F)}
    added = pipeline._near_value_candidates(pool, set(), cap=8)
    pairs = {(c["a"]["id"], c["b"]["id"]) for c in added}
    check("near-value sweep pairs a hedged time against a precise one",
          ("T0-1-1", "T1-1-1") in pairs, sorted(pairs))
    check("near-value sweep pairs a rounded duration against an exact one",
          ("T1-2-2", "T2-2-2") in pairs, sorted(pairs))
    check("near-value sweep skips non-answers and same-session pairs",
          all(x[0] != x[1] for x in pairs)
          and not any("T1-3-3" in x for x in pairs)
          and not any(x == ("T1-1-1", "T1-2-2") for x in pairs),
          sorted(pairs))
    again = pipeline._near_value_candidates(pool, {(a["id"], b["id"])
                                                   for a, b in [(A, B)]}, cap=8)
    check("near-value sweep never duplicates an existing candidate pair",
          (("T0-1-1", "T1-1-1") not in
           {(c["a"]["id"], c["b"]["id"]) for c in again}),
          [(c["a"]["id"], c["b"]["id"]) for c in again])

    check("adjudication can never erase a conflict two passes asserted",
          pipeline._settle_type(["inferential", "matching"], "matching")
          == "inferential"
          and pipeline._settle_type(["direct", "matching"], "matching")
          == "direct"
          and pipeline._settle_type(["matching", "matching"], "matching")
          == "matching"
          and pipeline._settle_type(["inferential", "direct"], "matching")
          == "inferential"
          and pipeline._settle_type(["false_positive", "matching"],
                                    "false_positive") == "false_positive"
          and pipeline._settle_type(["false_positive", "matching"],
                                    "matching") == "false_positive"
          and pipeline._settle_type(["direct", "matching"], None) == "direct",
          [pipeline._settle_type(["inferential", "matching"], "matching"),
           pipeline._settle_type(["direct", "matching"], "matching"),
           pipeline._settle_type(["matching", "matching"], "matching"),
           pipeline._settle_type(["inferential", "direct"], "matching")])
    check("consistent/matching aliases normalise to the matching type",
          all(pipeline._norm_type(t) == "matching"
              for t in ("matching", "consistent", "agreement",
                        "no_conflict", "filtered"))
          and pipeline._norm_type("imprecision") == "false_positive",
          [pipeline._norm_type(t) for t in ("matching", "consistent",
                                            "imprecision")])

    # matching must be filtered out, never mixed into findings or dismissed
    bucketed = pipeline._bucket([
        mk("matching", 0, 1, "I signed it at 06:40",
           "I signed the log at 06:40", "whether the log was signed", 44),
        mk("false_positive", 0, 1, "about 06:55", "06:52",
           "arrival time", 46),
        mk("direct", 0, 1, "I never signed the gate log",
           "I signed the gate log", "whether the log was signed", 73),
    ])
    check("matching is filtered out, separate from findings and false positives",
          len(bucketed["findings"]) == 1
          and bucketed["findings"][0]["type"] == "direct"
          and len(bucketed["dismissed"]) == 1
          and bucketed["dismissed"][0]["type"] == "false_positive"
          and len(bucketed["filtered"]) == 1
          and bucketed["filtered"][0]["type"] == "matching",
          {k: [x["type"] for x in v] for k, v in bucketed.items()})

    mixed_facts = pipeline._dedupe([
        mk("false_positive", 0, 1, "Nobody else at that point.",
           "A third person came in behind me.",
           "whether anyone besides the HCA and patient was in the room", 58),
        mk("direct", 2, 3, "Nobody else at that point.",
           "the student nurse came in behind me.",
           "whether anyone besides the HCA was present in the room", 61),
    ])
    mixed_facts[0]["shared_fact"] = (
        "whether anyone other than the HCA and patient was in the room "
        "when the witness arrived")
    mixed_facts[0]["conflict_point"] = (
        "whether anyone besides the HCA and patient was in the room")
    check("differing shared-fact wording still merges on the conflict point",
          len(mixed_facts) == 1 and mixed_facts[0]["type"] == "direct",
          (len(mixed_facts), mixed_facts[0]["type"] if mixed_facts else None))

    distinct = pipeline._dedupe([
        mk("direct", 0, 1, "I was in the left lane",
           "I was in the right lane", "which lane", 61),
        mk("direct", 0, 1, "I had one drink",
           "I had nothing to drink", "whether he drank", 61),
    ])
    check("distinct facts on the same turn pair stay separate",
          len(distinct) == 2, len(distinct))

    fallback = pipeline._assemble_finding(
        {"type": "direct", "conflict_point": ""},
        {"fact": "whether the permit was signed", "claim_a": "a",
         "claim_b": "b",
         "session_a": {"transcript": "s1"},
         "session_b": {"transcript": "s2"},
         "reason": "r", "assertion_a": "T0-1", "assertion_b": "T1-1"})
    check("pairing fact supplies a missing conflict point",
          fallback["conflict_point"] == "whether the permit was signed"
          and fallback["shared_fact"] == "whether the permit was signed",
          (fallback["conflict_point"], fallback["shared_fact"]))

    check("pipeline exposes question/non-answer filters",
          pipeline.is_question("Did you sound your horn?")
          and pipeline.is_non_answer("No comment."),
          (pipeline.is_question("Did you sound your horn?"),
           pipeline.is_non_answer("No comment.")))

    logging_setup.reset()
    print()
    if FAILURES:
        print(f"{len(FAILURES)} FAILURES: {FAILURES}")
        sys.exit(1)
    print(f"All pipeline checks passed. Audit log: {log_path}")


if __name__ == "__main__":
    asyncio.run(main())
