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
import os
import time
from typing import Any, Callable

from . import llm
from .confidence import score_pair
from .parser import Transcript, question_for

LLM_CONCURRENCY = int(os.environ.get("LLM_CONCURRENCY", "6"))
PAIR_CHUNK = int(os.environ.get("PAIR_CHUNK", "48"))       # assertions per pairing window
EXTRACT_CHUNK = int(os.environ.get("EXTRACT_CHUNK", "28"))  # witness turns per extraction call
CLASSIFY_BATCH = int(os.environ.get("CLASSIFY_BATCH", "6"))  # candidates per classify call
MAX_CANDIDATES = 96        # safety cap on classification work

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
- Do NOT pair statements that are about different events or subjects.
- Do NOT pair statements that simply repeat or agree with each other.

Return ONLY a JSON array:
[{{"a": "<id from A>", "b": "<id from B>", "why": "<one short clause>"}}]
Return [] if there are no plausible conflicts."""

CLASSIFY_RULES = """Classify each candidate as exactly one of:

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

FALSE_POSITIVE - Not a real contradiction: imprecise or estimated language
about the same event ("around 8" vs "8:05"; "maybe a dozen" vs "fifteen,
maybe twenty"), consistent facts stated differently, memory phrasing, or
statements about different events that merely sound similar.

Decide as a lawyer would: would this be usable at trial to impeach the
witness? When torn between DIRECT and INFERENTIAL, choose INFERENTIAL.
When in doubt between a real conflict and imprecision, ask whether the
difference changes the material story - if not, it is FALSE_POSITIVE.
NEVER output a numeric confidence, probability, or score."""

CLASSIFY_PROMPT = """You are classifying one candidate conflict between two sworn statements
from the SAME witness, taken at different deposition sessions.

SESSION 1 ({name_a}) - under question: {q_a}
Witness answered: "{a_text}"

SESSION 2 ({name_b}) - under question: {q_b}
Witness answered: "{b_text}"

The candidate conflict: "{claim_a}" vs "{claim_b}"
Screening reason: {reason}

{rules}

Return ONLY JSON:
{{"type": "direct"|"inferential"|"false_positive",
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
   "type": "direct"|"inferential"|"false_positive",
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
Screening reason: {reason}"""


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


async def _extract_assertions(transcripts: list[Transcript],
                               progress: Callable, sem: asyncio.Semaphore,
                               stats: dict) -> dict[str, dict]:
    """Pass 1: atomic factual assertions per witness turn. Returns id->assertion."""
    assertions: dict[str, dict] = {}
    jobs = []

    for ti, t in enumerate(transcripts):
        for group in _chunk(t.answers, EXTRACT_CHUNK):
            listing = "\n".join(
                f"[T{ti}-{a.seq}] Q: {question_for(t.turns, a.seq)}\n"
                f"        A: {a.text}"
                for a in group)
            prompt = EXTRACTION_PROMPT.format(
                label=f"TRANSCRIPT: {_session_label(t)}", listing=listing)
            jobs.append((ti, prompt))

    async def run(ti: int, prompt: str):
        async with sem:
            stats["calls"] += 1
            try:
                out = await llm.ask_json(prompt, ANALYST_SYSTEM,
                                         tier="fast")
            except Exception:
                return ti, None
            return ti, out

    for fut in asyncio.as_completed([run(ti, p) for ti, p in jobs]):
        ti, out = await fut
        if out is None or not isinstance(out, list):
            continue
        for item in out:
            if not isinstance(item, dict) or "id" not in item or "statement" not in item:
                continue
            claims = str(item.get("claim", "")).strip()
            if not claims:
                continue
            assertions[str(item["id"])] = {
                "id": str(item["id"]),
                "statement": str(item["statement"]),
                "claim": claims,
                "topic": str(item.get("topic", "other")),
                "transcript": ti,
            }
        progress(detail=f"{len(assertions)} assertions from "
                        f"{len(transcripts)} transcripts")
    return assertions


def _assertion_by_turn(assertions: dict, transcript_idx: int) -> list[dict]:
    return [a for a in assertions.values() if a["transcript"] == transcript_idx]


async def _pair_candidates(transcripts: list[Transcript], assertions: dict,
                           progress: Callable, sem: asyncio.Semaphore,
                           stats: dict) -> list[dict]:
    """Pass 2: cross-session candidate conflict pairs, exhaustive over windows."""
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
            except Exception:
                return i, j, None
            return i, j, out

    for fut in asyncio.as_completed([run(job) for job in jobs]):
        _, _, out = await fut
        if out is None or not isinstance(out, list):
            continue
        for item in out:
            if not isinstance(item, dict):
                continue
            a, b = str(item.get("a", "")), str(item.get("b", ""))
            if a in assertions and b in assertions \
                    and (a, b) not in seen \
                    and assertions[a]["transcript"] != assertions[b]["transcript"]:
                seen.add((a, b))
                candidates.append({
                    "a": assertions[a], "b": assertions[b],
                    "why": str(item.get("why", "")).strip()})
        progress(detail=f"{len(candidates)} candidate conflicts")
    return candidates


def _classify_contexts(candidates: list[dict],
                        transcripts: list[Transcript]) -> list[dict]:
    """Everything each classification prompt needs, per candidate."""
    ctxs = []
    for cand in candidates:
        ta, tb = cand["a"], cand["b"]
        t_a = transcripts[ta["transcript"]]
        t_b = transcripts[tb["transcript"]]
        ref_a = _turn_ref(t_a, int(ta["statement"].split("-")[-1]))
        ref_b = _turn_ref(t_b, int(tb["statement"].split("-")[-1]))
        ctxs.append({
            "name_a": _session_label(t_a), "name_b": _session_label(t_b),
            "q_a": ref_a["question"] or "(not recorded)",
            "a_text": ref_a["answer"],
            "q_b": ref_b["question"] or "(not recorded)",
            "b_text": ref_b["answer"],
            "claim_a": ta["claim"], "claim_b": tb["claim"],
            "reason": cand["why"] or "(unspecified)",
            "session_a": ref_a, "session_b": ref_b,
        })
    return ctxs


def _valid_classification(res: Any) -> bool:
    return isinstance(res, dict) and str(res.get("type", "")).lower() \
        in ("direct", "inferential", "false_positive")


def _assemble_finding(res: dict, ctx: dict) -> dict:
    return {
        "type": str(res["type"]).lower(),
        "conflict_point": str(res.get("conflict_point", "")).strip(),
        "explanation": str(res.get("explanation", "")).strip(),
        "quote_a": str(res.get("quote_a", "")).strip(),
        "quote_b": str(res.get("quote_b", "")).strip(),
        "session_a": ctx["session_a"], "session_b": ctx["session_b"],
        "assertions": {"a": ctx["claim_a"], "b": ctx["claim_b"]},
        "pair_reason": ctx["reason"],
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
            except Exception:
                return {}
        if not isinstance(res, list):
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
        async with sem:
            stats["calls"] += 1
            try:
                res = await llm.ask_json(
                    CLASSIFY_PROMPT.format(rules=CLASSIFY_RULES, **ctxs[i]),
                    ANALYST_SYSTEM, tier="primary")
            except Exception:
                res = None
        if not _valid_classification(res):
            counter["skipped"] += 1
        else:
            out.append(_assemble_finding(res, ctxs[i]))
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
    return out


def _dedupe(findings: list[dict]) -> list[dict]:
    """Prevent near-identical findings (same turns, same type)."""
    kept: list[dict] = []
    seen: set[tuple] = set()
    for f in findings:
        key = (f["session_a"]["transcript"], f["session_a"]["seq"],
               f["session_b"]["transcript"], f["session_b"]["seq"], f["type"])
        if key in seen:
            continue
        seen.add(key)
        kept.append(f)
    return kept


async def run_analysis(transcripts: list[Transcript],
                       progress: Callable) -> dict:
    """Full pipeline. `progress(key=..., detail=...)` updates the job state."""
    stats = {"calls": 0}
    llm_before = llm.call_stats()
    sem = asyncio.Semaphore(LLM_CONCURRENCY)
    t0 = time.time()

    progress("extract", "Extracting factual assertions from each session")
    assertions = await _extract_assertions(transcripts, progress, sem, stats)
    if not assertions:
        raise RuntimeError(
            "No assertions could be extracted from these transcripts. "
            "Are they deposition Q&A transcripts?")

    progress("pair", "Cross-matching assertions between sessions")
    candidates = await _pair_candidates(transcripts, assertions,
                                        progress, sem, stats)
    # deterministic order so the safety cap never depends on call timing
    candidates.sort(key=lambda c: (c["a"]["id"], c["b"]["id"]))
    if len(candidates) > MAX_CANDIDATES:
        progress(detail=f"{len(candidates)} candidates; classifying the "
                        f"top {MAX_CANDIDATES} by screening order")
        candidates = candidates[:MAX_CANDIDATES]

    progress("classify", f"Classifying {len(candidates)} candidate conflicts")
    classified = await _classify(candidates, transcripts, progress, sem, stats)
    classified = _dedupe(classified)

    progress("score", "Scoring with the deterministic confidence engine")
    for f in classified:
        s = score_pair(f["session_a"]["answer"], f["session_b"]["answer"], f["type"])
        f["score"] = s["score"]
        f["breakdown"] = s["breakdown"]
        f["signals"] = s["signals"]

    findings = sorted(
        (f for f in classified if f["type"] != "false_positive"),
        key=lambda f: -f["score"])
    dismissed = sorted(
        (f for f in classified if f["type"] == "false_positive"),
        key=lambda f: -f["score"])

    llm_after = llm.call_stats()
    return {
        "findings": findings,
        "dismissed": dismissed,
        "stats": {
            "llm_calls": stats["calls"],
            "llm_seconds": round(llm_after["seconds"] - llm_before["seconds"], 1),
            "assertions": len(assertions),
            "candidates": len(candidates),
            "statements": sum(len(t.answers) for t in transcripts),
            "elapsed_s": round(time.time() - t0, 1),
            "backend": llm.backend_name(),
        },
    }
