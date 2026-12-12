"""Run the pipeline on the real stress cases and record time + findings.

Usage:  .venv/bin/python tests/run_real_cases.py [case ...]

Case folders live in corpus/real-stress/<case>/ with session-*.txt files.
Session dates are taken from the filename (the stress README's instruction:
"set each date from the filename"). Results are printed and saved to
corpus/real-stress/results/<case>.json.
"""
from __future__ import annotations

import asyncio
import json
import re
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from server.parser import parse_transcript          # noqa: E402
from server.pipeline import run_analysis           # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
CASES_DIR = ROOT / "corpus" / "real-stress"
RESULTS = CASES_DIR / "results"


def filename_date(path: Path) -> str | None:
    m = re.search(r"(\d{4}-\d{2}-\d{2})", path.stem)
    return m.group(1) if m else None


async def run_case(case: str) -> dict:
    files = sorted((CASES_DIR / case).glob("session-*.txt"))
    transcripts = []
    for f in files:
        t = parse_transcript(f.read_text(encoding="utf-8"), f.stem)
        d = filename_date(f)
        if d:
            t.date = d
        transcripts.append(t)
    print(f"\n######## {case}: {len(transcripts)} sessions, "
          f"{sum(len(t.answers) for t in transcripts)} statements")
    for t in transcripts:
        print(f"  {t.name}: {len(t.answers)} answers, date {t.date}")

    t0 = time.time()

    def progress(key: str = "", detail: str = ""):
        now = time.time() - t0
        if key:
            print(f"[{now:6.1f}s] STAGE {key} - {detail}", flush=True)
        elif detail:
            print(f"[{now:6.1f}s]   {detail}", flush=True)

    result = await run_analysis(transcripts, progress)
    result["elapsed_s"] = round(time.time() - t0, 1)
    result["case"] = case
    return result


def print_result(result: dict) -> None:
    print(f"\n===== {result['case']} =====")
    print("stats:", result["stats"])
    print(f"\nFINDINGS (real conflicts): {len(result['findings'])}")
    for i, f in enumerate(result["findings"], 1):
        a, b = f["session_a"], f["session_b"]
        print(f"\n#{i} [{f['type'].upper()}] score {f['score']}")
        print(f"   conflict: {f['conflict_point']}")
        print(f"   A ({a['transcript']} {a['date']}) line {a['line_start']}: "
              f"\"{(f['quote_a'] or a['answer'])[:120]}\"")
        print(f"   B ({b['transcript']} {b['date']}) line {b['line_start']}: "
              f"\"{(f['quote_b'] or b['answer'])[:120]}\"")
    print(f"\nDISMISSED (false positives): {len(result['dismissed'])}")
    for f in result["dismissed"]:
        print(f"   [{f['score']:2d}] {f['conflict_point'][:100]}")
    print(f"\nTOTAL {result['case']}: {result['elapsed_s']}s wall, "
          f"{result['stats']['llm_calls']} LLM calls, "
          f"{round(result['stats'].get('llm_seconds', 0), 1)}s backend time")


async def main() -> None:
    cases = sys.argv[1:] or ["harbour-general", "northgate-works", "eastfield-road"]
    RESULTS.mkdir(exist_ok=True)
    for case in cases:
        result = await run_case(case)
        (RESULTS / f"{case}.json").write_text(
            json.dumps(result, indent=1), encoding="utf-8")
        print_result(result)


if __name__ == "__main__":
    asyncio.run(main())
