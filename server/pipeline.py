"""Analysis pipeline: parse -> extract -> pair -> classify -> score.

LLM passes are allowed freely (correctness over cost), but they do only
semantic work: finding candidate conflicts and classifying them. Every
confidence number comes from server/confidence.py, never from the model.

Latency architecture: each backend call carries ~5-8s of fixed overhead,
so total time is (calls x per-call latency) / concurrency. The pipeline
therefore (a) packs more into every call (bigger extract/pair windows,
batched classification), (b) runs calls concurrently, and (c) never
sacrifices completeness: pairing windows tile the full cross-session
assertion space, and any candidate a batch fails to classify is retried
individually before it is given up on.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import time
from typing import Any, Callable

from . import llm, logging_setup
from .confidence import (is_non_answer, is_question, near_value_fact,
                         score_pair)
from .parser import Transcript, question_for

LLM_CONCURRENCY = int(os.environ.get("LLM_CONCURRENCY", "6"))
PAIR_CHUNK = int(os.environ.get("PAIR_CHUNK", "48"))       # assertions per pairing window
EXTRACT_CHUNK = int(os.environ.get("EXTRACT_CHUNK", "28"))  # witness turns per extraction call
CLASSIFY_BATCH = int(os.environ.get("CLASSIFY_BATCH", "6"))  # candidates per classify call
VERIFY_BATCH = int(os.environ.get("VERIFY_BATCH", "6"))    # candidates per verify call
ADJUDICATE_BATCH = int(os.environ.get("ADJUDICATE_BATCH", "4"))  # disputes per adjudicate call
MAX_CANDIDATES = int(os.environ.get("MAX_CANDIDATES", "96"))
NEAR_VALUE_CAP = int(os.environ.get("NEAR_VALUE_CAP", "12"))
PIPELINE_STRICT = os.environ.get("PIPELINE_STRICT", "1").strip().lower() \
    not in ("0", "false", "no", "off")

logger = logging.getLogger("sworn.pipeline")

ANALYST_SYSTEM = (
    "You are a forensic deposition analyst. You are precise, literal, and "
    "skeptical. You always reply with exactly the JSON requested and nothing "
    "else - no prose, no markdown fences, no numeric confidence scores."
)


def _session_label(t: Transcript) -> str:
    if t.date:
        return f"{t.name} (deposition dated {t.date})"
    return t.name


EXTRACTION_PROMPT = """Below is an excerpt of a deposition transcript of a single witness.

{label}

{listing}

Task: extract every distinct FACTUAL ASSERTION the witness makes in each ANSWER.
Rules:
- One assertion = one independently checkable fact (e.g. "I was home all night").
- Keep the witness's own words, shortened to the fact itself, first person.
- Keep hedges intact ("I left around 8", "maybe a dozen people").
- Skip purely procedural answers (name spellings, "That's right", "I understand").
- The question is context; extract only from the ANSWER.

Return ONLY a JSON array, one object per assertion:
{{"id": "<statement id>-<1-based k>", "statement": "<statement id>",
  "claim": "<short first-person assertion>", "topic": "<one topic word>"}}"""

PAIRING_PROMPT = """You are screening for conflicts between sworn testimony given by the SAME
witness at TWO DIFFERENT deposition sessions.

LIST A (session: {name_a}):
{list_a}

LIST B (session: {name_b}):
{list_b}

Identify every pair (one from A, one from B) that plausibly cannot both be
true, or that materially disagree about the same fact: location, time,
chronology, counts, identity, capability, or what happened.
- Be INCLUSIVE: subtle or borderline cases belong in this list; a later
  step verifies each pair carefully.
- Pair when both statements address the same issue: the same act, time,
  place, count, identity, or agency. Name that issue in "fact". If you
  cannot name any shared issue, do not return the pair.
- Near-miss values belong on the list: two arrival times minutes apart, two
  counts one or two apart, a rounded duration against an exact one. Do not
  pre-judge those as imprecision - pair them, say the shared fact is the time
  or count, and let the classifier label them false_positive.
- Include agency conflicts even when both events could be true in some
  scenario: "I hit him" vs "he hit me"; "I stopped the pour" vs "the
  building officer stopped us"; "I signed the sheet" vs "no, verbal".
- Do NOT pair statements that are about different events or subjects, or
  that merely share a person, place, or time.
- Do NOT pair a question or a non-answer ("no comment", "I could not say",
  "I do not recall") with anything. Those are silence, not evidence.
- Do NOT pair an arrival/departure time with a duration, a vehicle's position
  with a road-reopening time, or a general statement with a specific detail
  unless they assign incompatible values to the SAME fact.
- Do NOT pair statements that simply repeat or agree with each other.
Return ONLY a JSON array:
[{{"a": "<id from A>", "b": "<id from B>", "why": "<one short clause>",
   "fact": "<the single fact both statements address>"}}]
Return [] if there are no plausible conflicts."""

CLASSIFY_RULES = """Classify each candidate as exactly one of FOUR types:

DIRECT - One statement explicitly affirms what the other explicitly denies,
or assigns incompatible specifics to the SAME fact (e.g. "I was home all
night" vs "I stepped out around 7"; "I received formal training" vs "I never
received any formal training"). The conflict is visible on the face of the
two statements.

INFERENTIAL - Each statement sounds fine on its own; they cannot both be
true only once you connect them (e.g. "I went to sleep at 10" vs "I was up
until midnight working"; "I never met him before the accident" vs "he and I
had coffee together for years"). The contradiction requires one step of
reasoning, not just comparison.

FALSE_POSITIVE - The pair looked like a contradiction but the difference is
imprecision about the SAME event: estimated or hedged language ("around 8"
vs "8:05"; "maybe a dozen" vs "fifteen, maybe twenty"), a rounded value
against a precise one, or two accounts of the same moment that a human would
reconcile. The witness is being human, not inconsistent.

MATCHING - There is no conflict at all: the two statements agree, repeat, or
corroborate each other, one elaborates the other consistently, or they are
about different events/subjects that merely share a person, place, time or
wording. Nothing a lawyer could use. This is the normal, matching case and
is filtered out - it is NOT a false positive, because no contradiction was
ever plausible.

A question is not evidence. "No comment", "I could not say", "I do not
recall", and "I would not swear to that" are refusals or memory failures,
not denials of fact. Never classify one of those as DIRECT; if they are the
only thing linking a pair, the pair is MATCHING.

Agency conflicts are DIRECT. "I hit him" against "he hit me", "I stopped
the pour" against "the building officer stopped us", and "I signed the
sheet" against "no, verbal" assign incompatible actors to the same act.
Both vehicles can be moving and still only one is the striking vehicle.
Do not dismiss a pair merely because both statements could be true in some
hypothetical; ask whether the witness's account of who did what, whether
something was written, or whether a person was present materially changes.

A blanket absence claim ("nobody else", "just the HCA and patient", "no one
came in") against a later account that another person was in the room is a
real conflict, even when the later account says the person came in behind
the witness. Both accounts are describing the same period; one says no third
person, the other supplies one. Classify it as a conflict, not consistency.

Decide as a lawyer would: would this be usable at trial to impeach the
witness? When torn between DIRECT and INFERENTIAL, choose INFERENTIAL.
When in doubt between a real conflict and imprecision, ask whether the
difference changes the material story - if not, it is FALSE_POSITIVE.
If there is no difference worth mentioning, it is MATCHING. NEVER output a
numeric confidence, probability, or score.

Answer the three verdict fields BEFORE choosing "type": name the shared
fact, decide whether a realistic scenario lets both statements be true at
once, and decide whether the incompatibility is visible on the face of the
statements or takes a step of reasoning. The type must follow from your
own verdicts, never contradict them: no shared fact or no difference =
matching; same fact + not both true + on the face = direct; same fact + not
both true + needs a step = inferential; same fact + both true only because
of rounding or hedging = false_positive."""

CLASSIFY_PROMPT = """You are classifying one candidate conflict between two sworn statements
from the SAME witness, taken at different deposition sessions.

SESSION 1 ({name_a}) - under question: {q_a}
Witness answered: "{a_text}"

SESSION 2 ({name_b}) - under question: {q_b}
Witness answered: "{b_text}"

The candidate conflict: "{claim_a}" vs "{claim_b}"
Screening reason: {reason}
Shared fact: {fact}

{rules}

Return ONLY JSON:
{{"same_fact": "yes"|"no",
  "both_true_possible": "yes"|"no",
  "visible_on_face": "yes"|"no",
  "type": "direct"|"inferential"|"false_positive"|"matching",
  "conflict_point": "<one sentence naming the fact in conflict>",
  "explanation": "<2-4 sentences, quoting the exact conflicting words>",
  "quote_a": "<short verbatim quote from the SESSION 1 answer>",
  "quote_b": "<short verbatim quote from the SESSION 2 answer>"}}"""

CLASSIFY_BATCH_PROMPT = """You are classifying {n} candidate conflicts between sworn statements from
the SAME witness, taken at different deposition sessions. The candidates are
independent: classify each one on its own evidence.

{rules}

Below are the {n} candidates. For each item, SESSION 1 and SESSION 2 give
the full question and answer the two assertions came from.

{items}

Return ONLY a JSON array with exactly one object per item, in item order:
[{{"index": <item number, 1-{n}>,
   "same_fact": "yes"|"no",
   "both_true_possible": "yes"|"no",
   "visible_on_face": "yes"|"no",
   "type": "direct"|"inferential"|"false_positive"|"matching",
   "conflict_point": "<one sentence naming the fact in conflict>",
   "explanation": "<2-4 sentences, quoting the exact conflicting words>",
   "quote_a": "<short verbatim quote from the SESSION 1 answer>",
   "quote_b": "<short verbatim quote from the SESSION 2 answer>"}}]"""

ITEM_PROMPT = """ITEM {k}
SESSION 1 ({name_a}) - under question: {q_a}
Witness answered: "{a_text}"
SESSION 2 ({name_b}) - under question: {q_b}
Witness answered: "{b_text}"
The candidate conflict: "{claim_a}" vs "{claim_b}"
Screening reason: {reason}
Shared fact: {fact}"""

# Pass B: an independent re-examination of every candidate, framed as four
# explicit questions instead of "pick a label". Batch classification skims;
# a question-first re-ask catches the two failure modes the logs showed:
# imprecision promoted to a conflict, and a real conflict dismissed.
VERIFY_RULES = """Answer the four questions in order, then give the final type.
Judge only from the two full answers in front of you.

Q1 SAME FACT - Do both statements speak to the same fact (same act, time,
place, count, or actor)? If they are about different events that merely
sound alike, answer "no" - that pair is matching, filtered out.
Q2 BOTH TRUE - Is there any realistic scenario in which BOTH statements
are true at once? "Around 8" and "8:05" can both be true; "I left before
three" and "I was still there at 3:30" cannot.
Q3 FACE OR INFERENCE - If they cannot both be true, is the contradiction
visible on the face of the words (an affirmation against a denial, or two
named values for the same fact), or does it only appear after one step of
reasoning?
Q4 IMPRECISION - If both can be true, is the difference just an estimate
or hedge about the same event (times about 15 minutes apart, counts within
about 25%)?

Rules:
- A question, "no comment", "I do not recall", or "I could not say" is not
  evidence and cannot support a conflict; if it is the only link, the pair
  is matching.
- If the two statements agree, repeat, or consistently elaborate the same
  account, the pair is matching - filtered out, not a false positive.
- false_positive is reserved for a pair about the SAME event whose only
  difference is rounding or hedging within ordinary recollection.
- Agency conflicts ("I signed" vs "no, verbal"; "I hit him" vs "he hit me")
  are DIRECT when they assign incompatible actors to the same act.
- A blanket absence claim ("nobody else") against a later account of a
  specific person present is a real conflict, not consistency.
- direct and inferential are both usable at trial; never stretch imprecision
  into a conflict, and never shrink a real conflict into imprecision.

Choosing between the two non-conflict types: matching means the statements
never conflicted (they agree, or they concern different events);
false_positive means they describe the same event and differ only by an
estimate. Do not send an agreeing pair to false_positive."""

VERIFY_PROMPT = """You are double-checking one proposed conflict between two sworn statements
from the SAME witness, given at DIFFERENT deposition sessions.

SESSION 1 ({name_a}) - under question: {q_a}
Witness answered: "{a_text}"

SESSION 2 ({name_b}) - under question: {q_b}
Witness answered: "{b_text}"

Candidate: "{claim_a}" vs "{claim_b}"
Proposed shared fact: {fact}

{rules}

Return ONLY JSON:
{{"same_fact": "yes"|"no",
  "both_true_possible": "yes"|"no",
  "visible_on_face": "yes"|"no",
  "is_imprecision": "yes"|"no",
  "type": "direct"|"inferential"|"false_positive"|"matching"}}"""

VERIFY_BATCH_PROMPT = """You are double-checking {n} proposed conflicts between sworn statements
from the SAME witness, given at DIFFERENT deposition sessions. The candidates
are independent: judge each one on its own evidence, only from the two full
answers in its item.

{rules}

Below are the {n} candidates. For each item, SESSION 1 and SESSION 2 give
the full question and answer the two assertions came from.

{items}

Return ONLY a JSON array with exactly one object per item, in item order:
[{{"index": <item number, 1-{n}>,
   "same_fact": "yes"|"no",
   "both_true_possible": "yes"|"no",
   "visible_on_face": "yes"|"no",
   "is_imprecision": "yes"|"no",
   "type": "direct"|"inferential"|"false_positive"|"matching"}}]"""

VERIFY_ITEM_PROMPT = """ITEM {k}
SESSION 1 ({name_a}) - under question: {q_a}
Witness answered: "{a_text}"
SESSION 2 ({name_b}) - under question: {q_b}
Witness answered: "{b_text}"
Candidate: "{claim_a}" vs "{claim_b}"
Proposed shared fact: {fact}"""

ADJUDICATE_PROMPT = """Two independent analyses of the same candidate conflict between sworn
statements from ONE witness disagreed. You are the tie-breaker. Read the two
full answers below, then read both verdicts, and decide once.

SESSION 1 ({name_a}) - under question: {q_a}
Witness answered: "{a_text}"

SESSION 2 ({name_b}) - under question: {q_b}
Witness answered: "{b_text}"

Candidate: "{claim_a}" vs "{claim_b}"
Proposed shared fact: {fact}

PASS 1 verdict: {verdict_a}
PASS 2 verdict: {verdict_b}

Decide the fact for yourself first: can both statements be true at once, and
if not, is the contradiction on the face of the words or does it take a step
of reasoning? Then pick the verdict that matches the facts. If neither pass
read the record correctly, give your own.

Rules: a denial against an affirmation of the same fact is direct; an
incompatibility that only appears when you connect the statements is
inferential; estimates or hedges about the same event are false_positive;
statements that agree, repeat, or concern different events are matching
(no conflict at all). Never dismiss a real conflict because both statements
could be true in some contrived scenario.

Return ONLY JSON:
{{"same_fact": "yes"|"no",
  "both_true_possible": "yes"|"no",
  "visible_on_face": "yes"|"no",
  "type": "direct"|"inferential"|"false_positive"|"matching",
  "conflict_point": "<one sentence naming the fact in conflict>",
  "explanation": "<2-4 sentences, quoting the exact conflicting words>",
  "quote_a": "<short verbatim quote from the SESSION 1 answer>",
   "quote_b": "<short verbatim quote from the SESSION 2 answer>"}}"""

ADJUDICATE_BATCH_PROMPT = """Two independent analyses of {n} candidate conflicts between sworn
statements from ONE witness disagreed. You are the tie-breaker for each. The
candidates are independent: decide each one on its own evidence.

Below are the {n} disputed candidates. For each item, SESSION 1 and SESSION 2
give the full question and answer the two assertions came from, followed by
both verdicts.

{items}

Decide the fact for yourself first: can both statements be true at once, and
if not, is the contradiction on the face of the words or does it take a step
of reasoning? Then pick the verdict that matches the facts. If neither pass
read the record correctly, give your own.

Rules: a denial against an affirmation of the same fact is direct; an
incompatibility that only appears when you connect the statements is
inferential; estimates or hedges about the same event are false_positive;
statements that agree, repeat, or concern different events are matching
(no conflict at all). Never dismiss a real conflict because both statements
could be true in some contrived scenario.

Return ONLY a JSON array with exactly one object per item, in item order:
[{{"index": <item number, 1-{n}>,
   "same_fact": "yes"|"no",
   "both_true_possible": "yes"|"no",
   "visible_on_face": "yes"|"no",
   "type": "direct"|"inferential"|"false_positive"|"matching",
   "conflict_point": "<one sentence naming the fact in conflict>",
   "explanation": "<2-4 sentences, quoting the exact conflicting words>",
   "quote_a": "<short verbatim quote from the SESSION 1 answer>",
   "quote_b": "<short verbatim quote from the SESSION 2 answer>"}}]"""

ADJUDICATE_ITEM_PROMPT = """ITEM {k}
SESSION 1 ({name_a}) - under question: {q_a}
Witness answered: "{a_text}"
SESSION 2 ({name_b}) - under question: {q_b}
Witness answered: "{b_text}"
Candidate: "{claim_a}" vs "{claim_b}"
Proposed shared fact: {fact}
PASS 1 verdict: {verdict_a}
PASS 2 verdict: {verdict_b}"""


def _turn_ref(t: Transcript, seq: int) -> dict:
    turn = t.turns[seq]
    return {
        "transcript": t.name,
        "date": t.date,
        "seq": seq,
        "speaker": turn.speaker,
        "line_start": turn.line_start,
        "line_end": turn.line_end,
        "question": question_for(t.turns, seq),
        "answer": turn.text,
    }


def _chunk(items: list, size: int) -> list[list]:
    return [items[i:i + size] for i in range(0, len(items), size)]


def _base_statement_id(raw: Any) -> str:
    """Turn id prefix from either "T0-12" or "T0-12-3" (assertion suffix).

    The model occasionally echoes the per-assertion id where the prompt asked
    for the turn id. Accepting only the prefix keeps the turn mapping exact;
    parsing the last dash-separated number would silently attach a claim to
    the wrong turn whenever a turn produced more than one assertion.
    """
    match = re.match(r"^(T\d+-\d+)", str(raw or "").strip())
    return match.group(1) if match else ""


def _as_text(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ""


async def _extract_assertions(transcripts: list[Transcript],
                               progress: Callable, sem: asyncio.Semaphore,
                               stats: dict) -> dict[str, dict]:
    """Pass 1: atomic factual assertions per witness turn. Returns id->assertion."""
    assertions: dict[str, dict] = {}
    jobs = []

    for ti, t in enumerate(transcripts):
        # A question is not an assertion, and "no comment"/"I could not say"
        # is not evidence. Drop them before extraction so they cannot be
        # paired later and reported as contradictions.
        usable = [a for a in t.answers
                  if not is_question(a.text) and not is_non_answer(a.text)]
        for group in _chunk(usable, EXTRACT_CHUNK):
            id_to_seq = {f"T{ti}-{a.seq}": a.seq for a in group}
            listing = "\n".join(
                f"[T{ti}-{a.seq}] Q: {question_for(t.turns, a.seq)}\n"
                f"        A: {a.text}"
                for a in group)
            prompt = EXTRACTION_PROMPT.format(
                label=f"TRANSCRIPT: {_session_label(t)}", listing=listing)
            jobs.append((ti, id_to_seq, prompt))

    async def run(ti: int, id_to_seq: dict[str, int], prompt: str):
        async with sem:
            stats["calls"] += 1
            try:
                out = await llm.ask_json(prompt, ANALYST_SYSTEM,
                                         tier="fast")
            except Exception as e:  # noqa: BLE001 - recorded, then surfaced
                stats["llm_failures"] += 1
                logger.error("extract window failed transcript=%d: %s",
                             ti, e)
                return ti, id_to_seq, None
            return ti, id_to_seq, out

    for fut in asyncio.as_completed([run(*job) for job in jobs]):
        ti, id_to_seq, out = await fut
        if out is None:
            continue
        if not isinstance(out, list):
            stats["llm_failures"] += 1
            logger.error("extract window returned %s, not an array",
                         type(out).__name__)
            continue

        # If the model ignored every id but kept the listing order, fall back
        # to positional mapping rather than dropping a whole window.
        seen_bases = {_base_statement_id(item.get("id"))
                      for item in out if isinstance(item, dict)}
        positional = (len(out) == len(id_to_seq)
                      and not any(b in id_to_seq for b in seen_bases))
        ordered_ids = list(id_to_seq)

        for pos, item in enumerate(out):
            if not isinstance(item, dict):
                continue
            claim = _as_text(item.get("claim"))
            if not claim:
                continue
            base = _base_statement_id(item.get("id")) \
                or _base_statement_id(item.get("statement"))
            if base not in id_to_seq:
                if positional:
                    base = ordered_ids[pos]
                else:
                    stats["dropped"] += 1
                    logger.warning(
                        "extract dropped assertion id=%r statement=%r",
                        item.get("id"), item.get("statement"))
                    continue
            seq = id_to_seq[base]
            aid = _as_text(item.get("id")) or base
            if aid in assertions:
                aid = f"{base}-{pos + 1}"
            assertions[aid] = {
                "id": aid,
                "statement": base,
                "seq": seq,
                "claim": claim,
                "topic": _as_text(item.get("topic")) or "other",
                "transcript": ti,
            }
        progress(detail=f"{len(assertions)} assertions from "
                        f"{len(transcripts)} transcripts")

    if stats["llm_failures"] and PIPELINE_STRICT:
        raise RuntimeError(
            f"Assertion extraction failed in {stats['llm_failures']} of "
            f"{len(jobs)} windows. Refusing to publish a partial result; "
            "check the backend and data/sworn.log, or set PIPELINE_STRICT=0 "
            "to allow partial output.")
    return assertions


def _assertion_by_turn(assertions: dict, transcript_idx: int) -> list[dict]:
    return [a for a in assertions.values() if a["transcript"] == transcript_idx]


async def _pair_candidates(transcripts: list[Transcript], assertions: dict,
                           progress: Callable, sem: asyncio.Semaphore,
                           stats: dict) -> list[dict]:
    """Pass 2: cross-session candidate conflict pairs, exhaustive over windows.

    One window per (session pair, chunk pair). A window that merged several
    later sessions into one list was tried and reverted: screening recall
    dropped (kestrel candidates 43 -> 23, planted conflicts never generated),
    and an undetected conflict costs more than a pairing call.
    """
    candidates: list[dict] = []
    seen: set[tuple[str, str]] = set()
    jobs = []

    for i in range(len(transcripts)):
        for j in range(i + 1, len(transcripts)):
            list_a = _assertion_by_turn(assertions, i)
            list_b = _assertion_by_turn(assertions, j)
            for ca in _chunk(list_a, PAIR_CHUNK):
                for cb in _chunk(list_b, PAIR_CHUNK):
                    fmt = lambda lst: "\n".join(
                        f"[{a['id']}] {a['claim']} (topic: {a['topic']})"
                        for a in lst)
                    jobs.append((
                        i, j,
                        PAIRING_PROMPT.format(
                            name_a=_session_label(transcripts[i]),
                            name_b=_session_label(transcripts[j]),
                            list_a=fmt(ca), list_b=fmt(cb))))

    async def run(job):
        i, j, prompt = job
        async with sem:
            stats["calls"] += 1
            try:
                out = await llm.ask_json(prompt, ANALYST_SYSTEM,
                                         tier="fast")
            except Exception as e:  # noqa: BLE001 - recorded, then surfaced
                stats["llm_failures"] += 1
                logger.error("pairing window failed %s/%s: %s", i, j, e)
                return i, j, None
            return i, j, out

    for fut in asyncio.as_completed([run(job) for job in jobs]):
        i, j, out = await fut
        if out is None:
            continue
        if not isinstance(out, list):
            stats["llm_failures"] += 1
            logger.error("pairing window %s/%s returned %s, not an array",
                         i, j, type(out).__name__)
            continue
        for item in out:
            if not isinstance(item, dict):
                continue
            a, b = _as_text(item.get("a")), _as_text(item.get("b"))
            fact = _as_text(item.get("fact"))
            if a in assertions and b in assertions \
                    and (a, b) not in seen \
                    and assertions[a]["transcript"] != assertions[b]["transcript"]:
                if is_question(assertions[a]["claim"]) \
                        or is_question(assertions[b]["claim"]) \
                        or is_non_answer(assertions[a]["claim"]) \
                        or is_non_answer(assertions[b]["claim"]):
                    stats["dropped"] += 1
                    logger.info("pairing dropped question/non-answer %r/%r",
                                a, b)
                    continue
                seen.add((a, b))
                candidates.append({
                    "a": assertions[a], "b": assertions[b],
                    "why": _as_text(item.get("why")),
                    "fact": fact})
            elif a and b:
                stats["dropped"] += 1
                logger.debug("pairing ignored unknown pair %r/%r", a, b)
        progress(detail=f"{len(candidates)} candidate conflicts")

    added = _near_value_candidates(assertions, seen)
    if added:
        stats["near_value_pairs"] = len(added)
        logger.info("added %d near-value candidate pairs the pairing pass "
                    "missed", len(added))
        candidates.extend(added)

    if stats["llm_failures"] and PIPELINE_STRICT:
        raise RuntimeError(
            f"Cross-session pairing failed in {stats['llm_failures']} of "
            f"{len(jobs)} windows. Refusing to publish a partial result; "
            "check the backend and data/sworn.log, or set PIPELINE_STRICT=0 "
            "to allow partial output.")
    return candidates


def _near_value_candidates(assertions: dict, seen: set[tuple[str, str]],
                           cap: int | None = None) -> list[dict]:
    """Deterministic sweep for near-miss times and quantities.

    Model screening is inclusive but not exhaustive: a hedged time against a
    precise one, or 20 tablets against 22, is often left off the list entirely,
    so a real imprecision pair is never seen by the classifier. This pass pairs
    cross-session assertions whose times are within 15 minutes or whose like
    quantities are within 25%, skipping anything already paired, questions and
    non-answers. The classifier still decides the verdict.
    """
    limit = NEAR_VALUE_CAP if cap is None else cap
    ids = sorted(assertions)
    added: list[dict] = []
    for x, id_a in enumerate(ids):
        a = assertions[id_a]
        for id_b in ids[x + 1:]:
            if len(added) >= limit:
                return added
            b = assertions[id_b]
            if a["transcript"] == b["transcript"] or (id_a, id_b) in seen:
                continue
            if is_question(a["claim"]) or is_question(b["claim"]) \
                    or is_non_answer(a["claim"]) \
                    or is_non_answer(b["claim"]):
                continue
            fact = near_value_fact(a["claim"], b["claim"])
            if not fact:
                continue
            seen.add((id_a, id_b))
            added.append({"a": a, "b": b, "why": "rule: near-miss value",
                          "fact": fact})
    return added


def _classify_contexts(candidates: list[dict],
                        transcripts: list[Transcript]) -> list[dict]:
    """Everything each classification prompt needs, per candidate."""
    ctxs = []
    for cand in candidates:
        ta, tb = cand["a"], cand["b"]
        t_a = transcripts[ta["transcript"]]
        t_b = transcripts[tb["transcript"]]
        ref_a = _turn_ref(t_a, int(ta["seq"]))
        ref_b = _turn_ref(t_b, int(tb["seq"]))
        ctxs.append({
            "name_a": _session_label(t_a), "name_b": _session_label(t_b),
            "q_a": ref_a["question"] or "(not recorded)",
            "a_text": ref_a["answer"],
            "q_b": ref_b["question"] or "(not recorded)",
            "b_text": ref_b["answer"],
            "claim_a": ta["claim"], "claim_b": tb["claim"],
            "reason": cand["why"] or "(unspecified)",
            "fact": cand.get("fact") or "(not stated)",
            "session_a": ref_a, "session_b": ref_b,
            "assertion_a": ta["id"], "assertion_b": tb["id"],
        })
    return ctxs


_TYPE_ALIASES = {
    "direct": "direct",
    "inferential": "inferential",
    "false_positive": "false_positive",
    "false-positive": "false_positive",
    "false positive": "false_positive",
    "imprecision": "false_positive",
    "fp": "false_positive",
    "matching": "matching",
    "match": "matching",
    "consistent": "matching",
    "consistency": "matching",
    "agreement": "matching",
    "corroborating": "matching",
    "no_conflict": "matching",
    "filtered": "matching",
}


def _norm_type(value: Any) -> str:
    return _TYPE_ALIASES.get(str(value or "").strip().lower(), "")


def _valid_classification(res: Any) -> bool:
    return isinstance(res, dict) and bool(_norm_type(res.get("type")))


def _assemble_finding(res: dict, ctx: dict) -> dict:
    model_type = _norm_type(res.get("type"))
    shared_fact = ctx.get("fact") or ""
    if shared_fact == "(not stated)":
        shared_fact = ""
    return {
        "type": model_type,
        "model_type": model_type,
        "overridden": False,
        "override_reason": "",
        "same_fact": _as_text(res.get("same_fact")),
        "both_true_possible": _as_text(res.get("both_true_possible")),
        "visible_on_face": _as_text(res.get("visible_on_face")),
        "conflict_point": _as_text(res.get("conflict_point")) or shared_fact,
        "shared_fact": shared_fact,
        "explanation": _as_text(res.get("explanation")),
        "quote_a": _as_text(res.get("quote_a")),
        "quote_b": _as_text(res.get("quote_b")),
        "session_a": ctx["session_a"], "session_b": ctx["session_b"],
        "assertions": {"a": ctx["claim_a"], "b": ctx["claim_b"]},
        "pair_reason": ctx["reason"],
        "assertion_ids": {"a": ctx["assertion_a"], "b": ctx["assertion_b"]},
    }


async def _classify(candidates: list[dict], transcripts: list[Transcript],
                    progress: Callable, sem: asyncio.Semaphore,
                    stats: dict) -> list[dict]:
    """Pass 3: type each candidate direct / inferential / false_positive.

    Candidates are classified CLASSIFY_BATCH at a time (each item keeps its
    full Q&A context). Any item a batch call fails to return, returns
    invalid, or mis-indexes is re-run individually - a batch failure can
    never silently lose a candidate.
    """
    if not candidates:
        return []
    ctxs = _classify_contexts(candidates, transcripts)
    total = len(candidates)
    out: list[dict] = []
    counter = {"done": 0, "skipped": 0}

    def report():
        detail = f"{counter['done']} of {total} classified"
        if counter["skipped"]:
            detail += f" ({counter['skipped']} skipped after retries)"
        progress(detail=detail)

    async def classify_batch(batch: list[int]) -> dict[int, dict]:
        items = "\n\n".join(
            ITEM_PROMPT.format(k=k, **ctxs[i])
            for k, i in enumerate(batch, start=1))
        prompt = CLASSIFY_BATCH_PROMPT.format(
            n=len(batch), rules=CLASSIFY_RULES, items=items)
        async with sem:
            stats["calls"] += 1
            try:
                res = await llm.ask_json(prompt, ANALYST_SYSTEM,
                                         tier="primary")
            except Exception as e:  # noqa: BLE001 - items retried singly
                stats["llm_failures"] += 1
                logger.error("classify batch failed items=%s: %s",
                             batch, e)
                return {}
        if not isinstance(res, list):
            stats["llm_failures"] += 1
            logger.error("classify batch returned %s, not an array",
                         type(res).__name__)
            return {}
        results: dict[int, dict] = {}
        for item in res:
            if not isinstance(item, dict) or not _valid_classification(item):
                continue
            try:
                idx = int(item.get("index", -1))
            except (TypeError, ValueError):
                continue
            if 1 <= idx <= len(batch):
                results[batch[idx - 1]] = item
        if not results and len(res) == len(batch):
            # model ignored the index field but kept order - accept it
            if all(_valid_classification(it) for it in res):
                results = {batch[k]: res[k] for k in range(len(batch))}
        return results

    async def classify_one(i: int):
        ctx = ctxs[i]
        async with sem:
            stats["calls"] += 1
            try:
                res = await llm.ask_json(
                    CLASSIFY_PROMPT.format(rules=CLASSIFY_RULES, **ctx),
                    ANALYST_SYSTEM, tier="primary")
            except Exception as e:  # noqa: BLE001 - surfaces under strict
                stats["llm_failures"] += 1
                logger.error("classify item failed %s/%s: %s",
                             ctx["assertion_a"], ctx["assertion_b"], e)
                res = None
        if not _valid_classification(res):
            counter["skipped"] += 1
            logger.error(
                "classify item unreadable A=%r B=%r reply=%r",
                ctx["claim_a"], ctx["claim_b"],
                (json.dumps(res) if res is not None else None))
        else:
            out.append(_assemble_finding(res, ctx))
        counter["done"] += 1
        report()

    batches = _chunk(list(range(total)), CLASSIFY_BATCH)
    batch_results = await asyncio.gather(*[classify_batch(b) for b in batches])
    merged: dict[int, dict] = {}
    for r in batch_results:
        merged.update(r)
    counter["done"] += len(merged)
    for i in sorted(merged):
        out.append(_assemble_finding(merged[i], ctxs[i]))
    report()

    missing = [i for i in range(total) if i not in merged]
    if missing:
        progress(detail=f"{len(missing)} of {total} candidates need "
                        "individual verification")
        await asyncio.gather(*[classify_one(i) for i in missing])

    # `out` is assembled in completion order; index it by assertion ids so
    # pass B (which runs over candidate indices) maps back exactly.
    out_by_ids = {(f["assertion_ids"]["a"], f["assertion_ids"]["b"]): f
                  for f in out}

    # ---- Pass B: independent re-examination of EVERY candidate ----------
    # A batch pass skims. Each candidate is re-asked with four explicit
    # questions (same fact / both true / face vs inference / imprecision),
    # VERIFY_BATCH at a time; anything a batch call fails to return is
    # re-run singly, so a batch failure can never silently lose a verdict.
    # Agreement between the passes is kept as-is; disagreement goes to a
    # tie-breaker prompt that sees both verdicts. One pass can never be the
    # sole authority for a label again.
    if out:
        progress(detail="independent second pass over every candidate")

        def _valid_verify(res: Any) -> bool:
            return isinstance(res, dict) and bool(_norm_type(res.get("type")))

        async def verify_batch(batch: list[int]) -> dict[int, dict]:
            items = "\n\n".join(
                VERIFY_ITEM_PROMPT.format(k=k, **ctxs[i])
                for k, i in enumerate(batch, start=1))
            prompt = VERIFY_BATCH_PROMPT.format(
                n=len(batch), rules=VERIFY_RULES, items=items)
            async with sem:
                stats["calls"] += 1
                try:
                    res = await llm.ask_json(prompt, ANALYST_SYSTEM,
                                             tier="primary")
                except Exception as e:  # noqa: BLE001 - items retried singly
                    stats["llm_failures"] += 1
                    logger.error("verify batch failed items=%s: %s",
                                 batch, e)
                    return {}
            if not isinstance(res, list):
                stats["llm_failures"] += 1
                logger.error("verify batch returned %s, not an array",
                             type(res).__name__)
                return {}
            results: dict[int, dict] = {}
            for item in res:
                if not isinstance(item, dict) or not _valid_verify(item):
                    continue
                try:
                    idx = int(item.get("index", -1))
                except (TypeError, ValueError):
                    continue
                if 1 <= idx <= len(batch):
                    results[batch[idx - 1]] = item
            if not results and len(res) == len(batch):
                # model ignored the index field but kept order - accept it
                if all(_valid_verify(it) for it in res):
                    results = {batch[k]: res[k] for k in range(len(batch))}
            return results

        async def verify_one(i: int) -> tuple[int, dict | None]:
            ctx = ctxs[i]
            async with sem:
                stats["calls"] += 1
                try:
                    res = await llm.ask_json(
                        VERIFY_PROMPT.format(rules=VERIFY_RULES, **ctx),
                        ANALYST_SYSTEM, tier="primary")
                except Exception as e:  # noqa: BLE001 - handled below
                    stats["llm_failures"] += 1
                    logger.error("verify item failed %s: %s",
                                 ctx["assertion_a"], e)
                    res = None
            if not _valid_verify(res):
                logger.warning("verify item unreadable for %s/%s; single-pass "
                           "verdict stands", ctx["assertion_a"],
                           ctx["assertion_b"])
                return i, None
            return i, res

        to_verify = [i for i in range(total)
                     if (ctxs[i]["assertion_a"], ctxs[i]["assertion_b"])
                     in out_by_ids]
        merged: dict[int, dict] = {}
        for r in await asyncio.gather(
                *[verify_batch(b)
                  for b in _chunk(to_verify, VERIFY_BATCH)]):
            merged.update(r)
        missing = [i for i in to_verify if i not in merged]
        if missing:
            progress(detail=f"{len(missing)} of {len(to_verify)} candidates "
                            "need individual verification")
            for i, res in await asyncio.gather(
                    *[verify_one(i) for i in missing]):
                if res is not None:
                    merged[i] = res
        pass_b = {}
        for i, res in merged.items():
            ctx = ctxs[i]
            pass_b[(ctx["assertion_a"], ctx["assertion_b"])] = (
                _norm_type(res.get("type")), res)

        disagreements: list[tuple] = []
        for key, f in out_by_ids.items():
            b_type, b_res = pass_b.get(key, (None, None))
            if b_type is None or b_type == f["type"]:
                f["verified_type"] = f["type"]
                continue
            disagreements.append((key, b_type, b_res))
            logger.warning(
                "classification disagreement on %s: pass A=%s pass B=%s. "
                "A=%r B=%r", f["assertion_ids"], f["type"], b_type,
                f["quote_a"], f["quote_b"])
        if disagreements:
            progress(detail=f"{len(disagreements)} of {total} candidate"
                            f"{'s' if len(disagreements) != 1 else ''} "
                            "need adjudication")

            # a false-positive pass A and a conflict pass B (or the
            # reverse) must never be settled by picking the softer
            # label silently; the adjudicator decides on the record.
            prepared = []
            for d, (key, b_type, b_res) in enumerate(disagreements):
                f = out_by_ids[key]
                i = next(j for j, c in enumerate(ctxs)
                         if (c["assertion_a"], c["assertion_b"]) == key)
                prepared.append({
                    "d": d, "f": f, "ctx": ctxs[i], "b_type": b_type,
                    "verdict_a": json.dumps({
                        "type": f["type"],
                        "both_true_possible":
                            f.get("both_true_possible", ""),
                        "visible_on_face":
                            f.get("visible_on_face", "")}),
                    "verdict_b": json.dumps({
                        "type": b_type,
                        "same_fact":
                            (b_res or {}).get("same_fact", ""),
                        "both_true_possible":
                            (b_res or {}).get("both_true_possible", ""),
                        "visible_on_face":
                            (b_res or {}).get("visible_on_face", "")})})

            def resolve(p: dict, res: Any) -> None:
                f, b_type, ctx = p["f"], p["b_type"], p["ctx"]
                if _valid_classification(res):
                    fresh = _assemble_finding(res, ctx)
                    new_type = _settle_type([f["type"], b_type],
                                            fresh["type"])
                else:
                    new_type = _conservative_type([f["type"], b_type])
                    fresh = None
                    logger.warning(
                        "adjudication unreadable; conservative fallback %s "
                        "for %s", new_type, f["assertion_ids"])
                logger.warning(
                    "adjudicated %s vs %s -> %s. A=%r B=%r",
                    f["type"], b_type, new_type,
                    f["quote_a"], f["quote_b"])
                if fresh is not None and new_type != f["type"]:
                    f["conflict_point"] = fresh["conflict_point"]
                    f["explanation"] = fresh["explanation"]
                    f["quote_a"] = fresh["quote_a"]
                    f["quote_b"] = fresh["quote_b"]
                f["type"] = f["model_type"] = new_type
                f["type_reviewed"] = True

            async def adjudicate_batch(batch: list[dict]) -> dict[int, dict]:
                items = "\n\n".join(
                    ADJUDICATE_ITEM_PROMPT.format(
                        k=k, verdict_a=p["verdict_a"],
                        verdict_b=p["verdict_b"], **p["ctx"])
                    for k, p in enumerate(batch, start=1))
                prompt = ADJUDICATE_BATCH_PROMPT.format(
                    n=len(batch), items=items)
                async with sem:
                    stats["calls"] += 1
                    try:
                        res = await llm.ask_json(prompt, ANALYST_SYSTEM,
                                                 tier="primary")
                    except Exception as e:  # noqa: BLE001 - retried singly
                        stats["llm_failures"] += 1
                        logger.error(
                            "adjudicate batch failed %s: %s",
                            [p["f"]["assertion_ids"] for p in batch], e)
                        return {}
                if not isinstance(res, list):
                    stats["llm_failures"] += 1
                    logger.error("adjudicate batch returned %s, not an array",
                                 type(res).__name__)
                    return {}
                results: dict[int, dict] = {}
                for item in res:
                    if not isinstance(item, dict) \
                            or not _valid_classification(item):
                        continue
                    try:
                        idx = int(item.get("index", -1))
                    except (TypeError, ValueError):
                        continue
                    if 1 <= idx <= len(batch):
                        results[batch[idx - 1]["d"]] = item
                if not results and len(res) == len(batch):
                    # model ignored the index field but kept order - accept it
                    if all(_valid_classification(it) for it in res):
                        results = {batch[k]["d"]: res[k]
                                   for k in range(len(batch))}
                return results

            async def adjudicate_one(p: dict) -> tuple[dict, dict | None]:
                async with sem:
                    stats["calls"] += 1
                    try:
                        res = await llm.ask_json(
                            ADJUDICATE_PROMPT.format(
                                verdict_a=p["verdict_a"],
                                verdict_b=p["verdict_b"], **p["ctx"]),
                            ANALYST_SYSTEM, tier="primary")
                    except Exception as e:  # noqa: BLE001 - fallback below
                        stats["llm_failures"] += 1
                        logger.error("adjudication failed %s: %s",
                                     p["f"]["assertion_ids"], e)
                        return p, None
                return p, res

            results: dict[int, dict] = {}
            for r in await asyncio.gather(
                    *[adjudicate_batch(b)
                      for b in _chunk(prepared, ADJUDICATE_BATCH)]):
                results.update(r)
            missing = [p for p in prepared if p["d"] not in results]
            if missing:
                progress(detail=f"{len(missing)} of {len(disagreements)} "
                                "disagreements need individual adjudication")
                for p, res in await asyncio.gather(
                        *[adjudicate_one(p) for p in missing]):
                    if res is not None:
                        results[p["d"]] = res
            for p in prepared:
                resolve(p, results.get(p["d"]))

    if counter["skipped"] and PIPELINE_STRICT:
        raise RuntimeError(
            f"{counter['skipped']} of {total} candidates could not be "
            "classified after retries. Refusing to publish a partial "
            "result; check data/sworn.log, or set PIPELINE_STRICT=0 to "
            "allow partial output.")
    return out


def _dedupe(findings: list[dict]) -> list[dict]:
    """Collapse the same repeated assertion across session pairs.

    A witness who says "I left before three" in three sessions produces the
    same conflict against one later denial in each session pair. The old key
    included the turn pair, so the UI showed three cards and the classifier
    could type them differently. Merge by the shared fact and by the quoted
    assertion text instead, keep the strongest label, and preserve every
    source citation on the surviving card.
    """
    severity = {"direct": 2, "inferential": 1, "false_positive": 0,
                "matching": -1}

    def norm(text: str) -> str:
        return re.sub(r"[^a-z0-9:]+", " ", (text or "").lower()).strip()

    def tokens(text: str) -> set[str]:
        return set(norm(text).split())

    def jaccard(a: str, b: str) -> float:
        ta, tb = tokens(a), tokens(b)
        if not ta or not tb:
            return 0.0
        return len(ta & tb) / len(ta | tb)

    def similar(a: str, b: str) -> bool:
        na, nb = norm(a), norm(b)
        if na == nb:
            return True
        if na and nb and (na in nb or nb in na):
            return True
        return jaccard(a, b) >= 0.8

    def fact(f: dict) -> str:
        return f.get("shared_fact") or f.get("conflict_point") or ""

    def same_finding(f: dict, g: dict) -> bool:
        direct = similar(f["quote_a"], g["quote_a"]) \
            and similar(f["quote_b"], g["quote_b"])
        swapped = similar(f["quote_a"], g["quote_b"]) \
            and similar(f["quote_b"], g["quote_a"])
        if direct or swapped:
            return True
        one_side = (
            similar(f["quote_a"], g["quote_a"])
            or similar(f["quote_a"], g["quote_b"])
            or similar(f["quote_b"], g["quote_a"])
            or similar(f["quote_b"], g["quote_b"]))
        shared_sim = jaccard(f.get("shared_fact", ""),
                             g.get("shared_fact", ""))
        point_sim = jaccard(f.get("conflict_point", ""),
                            g.get("conflict_point", ""))
        return one_side and max(shared_sim, point_sim) >= 0.4

    def citation(f: dict) -> list[dict]:
        out = []
        for side in ("session_a", "session_b"):
            s = f[side]
            out.append({
                "transcript": s["transcript"],
                "date": s.get("date", ""),
                "seq": s["seq"],
                "line_start": s.get("line_start"),
                "line_end": s.get("line_end"),
            })
        return out

    kept: list[dict] = []
    for f in findings:
        f.setdefault("citations", citation(f))
        match = next((i for i, g in enumerate(kept)
                      if same_finding(f, g)), None)
        if match is None:
            kept.append(f)
            continue
        current = kept[match]
        merged: list[dict] = []
        seen: set[tuple] = set()
        for c in current["citations"] + f["citations"]:
            key = (c["transcript"], c["seq"])
            if key not in seen:
                seen.add(key)
                merged.append(c)
        take_new = (severity.get(f["type"], -1)
                    > severity.get(current["type"], -1)) or (
            severity.get(f["type"], -1) == severity.get(current["type"], -1)
            and f.get("score", 0) > current.get("score", 0))
        winner, loser = (f, current) if take_new else (current, f)
        # The same fact typed differently across session pairs means at
        # least one pass mislabeled it. Never let the merge silently pick:
        # record the disagreement so run_analysis can re-classify the pair
        # individually before anything is shown to a lawyer.
        if loser["type"] != winner["type"]:
            winner["disputed_types"] = sorted(
                {winner["type"], loser["type"]},
                key=lambda t: -severity.get(t, -1))
        winner["citations"] = merged
        winner["merged_count"] = len(merged)
        kept[match] = winner
        logger.info("merged duplicate findings %s/%s -> %s (%d citations)",
                    loser["type"], winner["type"], winner["type"],
                    len(merged))
        if loser["type"] != winner["type"]:
            logger.warning(
                "same fact typed %s and %s; kept %s. A=%r B=%r",
                loser["type"], winner["type"], winner["type"],
                winner["quote_a"], winner["quote_b"])
    return kept


def _dispute_context(f: dict, transcripts: list[Transcript]) -> dict:
    """Rebuild a single-item classification context from a merged finding."""
    by_name = {t.name: t for t in transcripts}

    def label(side: str) -> str:
        ref = f[side]
        t = by_name.get(ref["transcript"])
        if t:
            return _session_label(t)
        return (f"{ref['transcript']} (deposition dated {ref.get('date')})"
                if ref.get("date") else ref["transcript"])

    return {
        "name_a": label("session_a"), "name_b": label("session_b"),
        "q_a": f["session_a"].get("question") or "(not recorded)",
        "a_text": f["session_a"].get("answer", ""),
        "q_b": f["session_b"].get("question") or "(not recorded)",
        "b_text": f["session_b"].get("answer", ""),
        "claim_a": f["assertions"]["a"], "claim_b": f["assertions"]["b"],
        "reason": f.get("pair_reason") or "(unspecified)",
        "fact": f.get("shared_fact") or "(not stated)",
        "session_a": f["session_a"], "session_b": f["session_b"],
        "assertion_a": f["assertion_ids"]["a"],
        "assertion_b": f["assertion_ids"]["b"],
    }


def _settle_type(seen: list[str], adjudicated: str | None) -> str:
    """Final type after adjudication, with dismissal made impossible.

    `matching` means the pair shares no fact at all. If either independent
    pass asserted a conflict, one adjudicator saying "no shared fact" must
    not erase it: the disagreement is settled between the conflict types by
    the conservative fallback. Measured failure this prevents - an
    inferential conflict ("only learned at end of shift" against a 15:40 call
    reporting the overflow) disappearing because the tie-breaker chose
    matching.
    """
    if adjudicated is None:
        return _conservative_type(seen)
    if adjudicated == "matching" and any(t in ("direct", "inferential")
                                         for t in seen):
        return _conservative_type(seen)
    if adjudicated == "matching" and "false_positive" in seen:
        return "false_positive"
    return adjudicated


def _conservative_type(types: list[str]) -> str:
    """Fallback when a disputed pair cannot be re-classified.

    A conflict typed false_positive/matching somewhere and direct/inferential
    elsewhere stays a conflict (never dismiss a real conflict); a
    direct/inferential disagreement falls to inferential, the type that does
    not overstate what is visible on the face of the statements. Between the
    two non-conflict types, false_positive is kept because it records that the
    pair at least described the same event.
    """
    s = set(types) - {"false_positive", "matching"}
    if len(s) == 2:
        return "inferential"
    if "direct" in s:
        return "direct"
    if "inferential" in s:
        return "inferential"
    return "false_positive"


async def _reclassify_disputes(findings: list[dict],
                               transcripts: list[Transcript],
                               progress: Callable, sem: asyncio.Semaphore,
                               stats: dict) -> None:
    """Settle type disagreements with a fresh single-item classification.

    When the same repeated assertion was typed differently in different
    session pairs, at least one classification is wrong. Merging by the
    strongest label either overstates (inferential shown as direct) or, at
    the other extreme, dismisses a real conflict (false_positive wins).
    Instead each disputed pair is re-classified on its own, with the fresh
    verdict and, if that fails, the conservative fallback type.
    """
    disputed = [f for f in findings if f.get("disputed_types")]
    if not disputed:
        return
    progress(detail=f"re-verifying {len(disputed)} disputed classification"
                    f"{'s' if len(disputed) != 1 else ''}")

    async def one(f: dict):
        ctx = _dispute_context(f, transcripts)
        async with sem:
            stats["calls"] += 1
            try:
                res = await llm.ask_json(
                    CLASSIFY_PROMPT.format(rules=CLASSIFY_RULES, **ctx),
                    ANALYST_SYSTEM, tier="primary")
            except Exception as e:  # noqa: BLE001 - falls back below
                stats["llm_failures"] += 1
                logger.error("dispute re-classification failed %s: %s",
                             f["assertion_ids"], e)
                res = None
        if _valid_classification(res):
            fresh = _assemble_finding(res, ctx)
            new_type = fresh["type"]
        else:
            new_type = _conservative_type(f["disputed_types"])
            fresh = None
            logger.warning(
                "dispute re-classification unreadable; falling back to %s "
                "for %s", new_type, f["assertion_ids"])
        logger.warning("disputed types %s resolved as %s. A=%r B=%r",
                       f["disputed_types"], new_type,
                       f["quote_a"], f["quote_b"])
        del f["disputed_types"]
        if fresh is not None and new_type != f["type"]:
            f["conflict_point"] = fresh["conflict_point"]
            f["explanation"] = fresh["explanation"]
            f["quote_a"] = fresh["quote_a"]
            f["quote_b"] = fresh["quote_b"]
        f["type"] = f["model_type"] = new_type
        s = score_pair(
            f["session_a"]["answer"], f["session_b"]["answer"], new_type,
            quote_a=f["quote_a"], quote_b=f["quote_b"],
            claim_a=f["assertions"]["a"], claim_b=f["assertions"]["b"])
        for key in ("overridden", "override_reason", "basis", "score",
                    "breakdown", "signals"):
            f[key] = s[key]
        f["signals"]["quote_grounded"] = s["quote_grounded"]
        f["type_reviewed"] = True

    await asyncio.gather(*[one(f) for f in disputed])


def _bucket(classified: list[dict]) -> dict[str, list[dict]]:
    """Split scored findings into the three audiences a lawyer needs.

    findings  - direct/inferential conflicts, ranked by score.
    dismissed - false positives: the pair described the same event and the
                only difference was imprecision.
    filtered  - matching: the statements agree, repeat, or concern different
                events. No contradiction was ever plausible; this is normal,
                not a false positive, and it is kept out of the lawyer's way.
    """
    def ranked(types: tuple[str, ...]) -> list[dict]:
        return sorted((f for f in classified if f["type"] in types),
                      key=lambda f: -f["score"])

    return {
        "findings": ranked(("direct", "inferential")),
        "dismissed": ranked(("false_positive",)),
        "filtered": ranked(("matching",)),
    }


def _cap_candidates(candidates: list[dict], cap: int) -> list[dict]:
    """Round-robin cap so no session pair is starved by an early pair.

    Candidates are sorted by assertion id. Taking the first N would classify
    only the earliest transcript pair when a matter has many sessions. The
    cap instead takes one from each pair in turn.
    """
    if len(candidates) <= cap:
        return candidates
    groups: dict[tuple[str, str], list[dict]] = {}
    for c in candidates:
        key = (c["a"]["transcript"], c["b"]["transcript"])
        groups.setdefault(key, []).append(c)
    kept: list[dict] = []
    depth = 0
    while len(kept) < cap:
        added = False
        for group in groups.values():
            if depth < len(group):
                kept.append(group[depth])
                added = True
                if len(kept) >= cap:
                    break
        if not added:
            break
        depth += 1
    logger.warning("candidate cap applied: %d -> %d across %d session pairs",
                   len(candidates), len(kept), len(groups))
    return kept


async def run_analysis(transcripts: list[Transcript],
                       progress: Callable) -> dict:
    """Full pipeline. `progress(key=..., detail=...)` updates the job state."""
    logging_setup.setup()
    stats = {"calls": 0, "llm_failures": 0, "dropped": 0}
    llm_before = llm.call_stats()
    sem = asyncio.Semaphore(LLM_CONCURRENCY)
    t0 = time.time()
    logger.info("analysis start sessions=%d statements=%d backend=%s "
                "strict=%s concurrency=%d",
                len(transcripts),
                sum(len(t.answers) for t in transcripts),
                llm.backend_name(), PIPELINE_STRICT, LLM_CONCURRENCY)

    progress("extract", "Extracting factual assertions from each session")
    assertions = await _extract_assertions(transcripts, progress, sem, stats)
    if not assertions:
        raise RuntimeError(
            "No assertions could be extracted from these transcripts. "
            "Are they deposition Q&A transcripts?")

    progress("pair", "Cross-matching assertions between sessions")
    candidates = await _pair_candidates(transcripts, assertions,
                                        progress, sem, stats)
    if not candidates:
        # A pairing window can return [] on a pass where the model is
        # conservative; a witness with real conflicts must not be reported
        # as clean because of one unlucky window. Re-run the pairing pass
        # once before accepting a zero-conflict result.
        logger.warning("pairing found no candidates; re-running the pass")
        progress(detail="no conflicts found on the first pass; re-checking")
        candidates = await _pair_candidates(transcripts, assertions,
                                            progress, sem, stats)
    # deterministic order so the safety cap never depends on call timing
    candidates.sort(key=lambda c: (c["a"]["id"], c["b"]["id"]))
    candidates_found = len(candidates)
    if len(candidates) > MAX_CANDIDATES:
        progress(detail=f"{len(candidates)} candidates; classifying the "
                        f"top {MAX_CANDIDATES} across all session pairs")
        candidates = _cap_candidates(candidates, MAX_CANDIDATES)

    progress("classify", f"Classifying {len(candidates)} candidate conflicts")
    classified = await _classify(candidates, transcripts, progress, sem, stats)

    progress("score", "Scoring with the deterministic confidence engine")
    for f in classified:
        s = score_pair(
            f["session_a"]["answer"], f["session_b"]["answer"], f["type"],
            quote_a=f["quote_a"], quote_b=f["quote_b"],
            claim_a=f["assertions"]["a"], claim_b=f["assertions"]["b"])
        f["model_type"] = s["model_type"]
        f["type"] = s["type"]
        f["overridden"] = s["overridden"]
        f["override_reason"] = s["override_reason"]
        f["basis"] = s["basis"]
        f["score"] = s["score"]
        f["breakdown"] = s["breakdown"]
        f["signals"] = s["signals"]
        f["signals"]["quote_grounded"] = s["quote_grounded"]
        logger.info("FINDING %s", json.dumps({
            "a": f["session_a"]["transcript"],
            "a_seq": f["session_a"]["seq"],
            "b": f["session_b"]["transcript"],
            "b_seq": f["session_b"]["seq"],
            "model_type": f["model_type"],
            "final_type": f["type"],
            "overridden": f["overridden"],
            "override_reason": f["override_reason"],
            "score": f["score"],
            "basis": f["basis"],
            "time_delta_minutes": f["signals"].get("time_delta_minutes"),
            "quote_grounded": s["quote_grounded"],
            "quote_a": f["quote_a"],
            "quote_b": f["quote_b"],
            "conflict_point": f["conflict_point"],
        }, ensure_ascii=False, sort_keys=True))

    classified = _dedupe(classified)
    progress("verify", "Re-verifying disputed classifications")
    await _reclassify_disputes(classified, transcripts, progress, sem, stats)

    buckets = _bucket(classified)
    findings = buckets["findings"]
    dismissed = buckets["dismissed"]
    filtered = buckets["filtered"]

    llm_after = llm.call_stats()
    elapsed = round(time.time() - t0, 1)
    overrides = sum(1 for f in classified if f.get("overridden"))
    summary = {
        "llm_calls": stats["calls"],
        "llm_seconds": round(llm_after["seconds"] - llm_before["seconds"], 1),
        "llm_failures": stats["llm_failures"],
        "assertions": len(assertions),
        "candidates": len(candidates),
        "candidates_found": candidates_found,
        "statements": sum(len(t.answers) for t in transcripts),
        "sessions": len(transcripts),
        "findings": len(findings),
        "dismissed": len(dismissed),
        "filtered": len(filtered),
        "overrides": overrides,
        "elapsed_s": elapsed,
        "strict": PIPELINE_STRICT,
        "backend": llm.backend_name(),
    }
    logger.info("analysis done %s",
                json.dumps(summary, ensure_ascii=False, sort_keys=True))
    return {
        "findings": findings,
        "dismissed": dismissed,
        "filtered": filtered,
        "stats": summary,
    }
