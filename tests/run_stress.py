"""End-to-end stress benchmark against the live Claude backend.

Usage:  .venv/bin/python tests/run_stress.py [--label NAME]

Parses corpus/stress/harbour-general-session-{1,2}.txt, runs the full pipeline,
prints per-stage timing, LLM call stats, and a recall check over the ten
planted cross-session conflicts (8 real, 2 imprecision).
"""
from __future__ import annotations

import asyncio
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from server.parser import parse_transcript          # noqa: E402
from server.pipeline import run_analysis            # noqa: E402

STRESS = Path(__file__).resolve().parent.parent / "corpus" / "stress"

# planted conflict number -> (unique substring of session-1 planted answer,
#                            unique substring of session-2 planted answer)
PLANTED = {
    1:  ("did not leave the floor", "I did not go down to the cafeteria"),
    2:  ("every hour, on the hour", "Twice in total was enough"),
    3:  ("handed over in the hallway", "full bedside handover"),
    4:  ("continuous oxygen from the moment", "removed the oxygen mask around midnight"),
    5:  ("registered nurse since 2015", "registration came through in 2019"),
    6:  ("maybe eight patients", "sixteen patients, every bed"),
    7:  ("around nine, a little after", "at 9:05 p.m."),
    8:  ("never signed any incident form", "signed the incident form about the monitor battery"),
    9:  ("before the code was called", "ten minutes after the code began"),
    10: ("Maybe a dozen staff", "fifteen, maybe twenty staff"),
}
IMPRECISION = {7, 10}   # expected to be dismissed, not findings


def find_seq(transcript, phrase: str) -> int:
    for t in transcript.turns:
        if phrase in t.text:
            return t.seq
    raise SystemExit(f"planted phrase not found in {transcript.name}: {phrase!r}")


async def main() -> None:
    label = "run"
    args = sys.argv[1:]
    if "--label" in args:
        label = args[args.index("--label") + 1]

    transcripts = [
        parse_transcript(f.read_text(encoding="utf-8"), f.stem)
        for f in sorted(STRESS.glob("harbour-general-session-*.txt"))
    ]
    planted_seq = {
        k: (find_seq(transcripts[0], a), find_seq(transcripts[1], b))
        for k, (a, b) in PLANTED.items()
    }

    t0 = time.time()
    marks: dict[str, float] = {}

    def progress(key: str = "", detail: str = ""):
        now = time.time() - t0
        if key and key not in marks:
            marks[key] = now
            print(f"[{now:7.1f}s] STAGE {key} - {detail}", flush=True)
        elif detail:
            print(f"[{now:7.1f}s]   {detail}", flush=True)

    result = await run_analysis(transcripts, progress)
    total = time.time() - t0

    print(f"\n=== {label} ===")
    print("stats:", result["stats"])
    for k, v in marks.items():
        print(f"  stage {k} started at {v:.1f}s")

    findings = result["findings"] + result["dismissed"]
    hit: dict[int, str] = {}
    for f in findings:
        seqs = (f["session_a"]["seq"], f["session_b"]["seq"])
        for k, (s1, s2) in planted_seq.items():
            if set(seqs) == {s1, s2}:
                hit[k] = f["type"]
    missed = sorted(set(PLANTED) - set(hit))
    print(f"\nplanted conflicts recovered: {len(hit)}/10")
    for k in sorted(hit):
        note = " (imprecision, correctly dismissed)" if k in IMPRECISION else ""
        print(f"  #{k:2d} -> {hit[k]}{note}")
    if missed:
        print("MISSED:", missed)
    real_missed = [k for k in missed if k not in IMPRECISION]
    bad_type = {k: v for k, v in hit.items()
                if (k in IMPRECISION) != (v == "false_positive")}
    print(f"\nreal conflicts missed: {len(real_missed)}")
    print(f"typed differently than expected: {bad_type or 'none'}")
    print(f"finding types: "
          f"{ {t: sum(1 for f in result['findings'] if f['type']==t) for t in ('direct','inferential')} }, "
          f"dismissed: {len(result['dismissed'])}")
    print(f"TOTAL {label}: {total:.1f}s wall, {result['stats']['llm_calls']} LLM calls")


if __name__ == "__main__":
    asyncio.run(main())
