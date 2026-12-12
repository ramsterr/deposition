"""Grade corpus/cases/<case> against its expected.json.

Usage:  .venv/bin/python tests/grade_case.py <case> [<case> ...] [--run]

Without --run the newest stored analysis in data/sworn.db for that case's
session dates is graded. With --run the case is analysed by the live pipeline
first, then graded, and the result is saved under corpus/cases/results/.
"""
from __future__ import annotations

import asyncio
import json
import re
import sqlite3
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from server.parser import parse_transcript     # noqa: E402
from server.pipeline import run_analysis       # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
CASES = ROOT / "corpus" / "cases"
RESULTS = CASES / "results"
DB = ROOT / "data" / "sworn.db"


def norm(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", (text or "").lower())


def load_expected(case: str) -> dict:
    return json.loads((CASES / case / "expected.json").read_text())


def stored_result(case: str) -> dict | None:
    """Newest stored analysis whose session names match this case's files."""
    want = sorted(re.sub(r"[^a-z0-9]", "", p.stem)
                  for p in (CASES / case).glob("session-*.txt"))
    if not DB.exists():
        return None
    con = sqlite3.connect(DB)
    con.row_factory = sqlite3.Row
    best, best_at = None, ""
    for row in con.execute("select created_at, payload from sessions"):
        try:
            payload = json.loads(row["payload"])
        except json.JSONDecodeError:
            continue
        found = sorted(re.sub(r"[^a-z0-9]", "", str(t.get("name") or ""))
                       for t in payload.get("transcripts", []))
        if found == want and row["created_at"] > best_at:
            best, best_at = payload.get("result"), row["created_at"]
    return best


def _tokens(text: str) -> set[str]:
    return {w for w in norm(text).split() if len(w) > 2}


def _side_matches(quote: str, blob_norm: str, blob_tokens: set[str]) -> bool:
    """A planted quote is covered when it appears verbatim or its content
    words are mostly present in the card (model quotes are often truncated)."""
    q = norm(quote)
    if q and q in blob_norm:
        return True
    q_tokens = _tokens(quote)
    if not q_tokens:
        return False
    return len(q_tokens & blob_tokens) / len(q_tokens) >= 0.7


def grade(case: str, result: dict) -> dict:
    exp = load_expected(case)
    cards = []
    for bucket in ("findings", "dismissed", "filtered"):
        for f in result.get(bucket, []) or []:
            cards.append({"bucket": bucket, **f})
    planted = exp["expected"] + exp["expected_false_positives"]
    rows, covered = [], set()
    for item in planted:
        keys = (item["a"]["quote"], item["b"]["quote"])
        match_keys = item.get("match") or []
        hits = []
        for i, card in enumerate(cards):
            blob = " ".join(str(card.get(k, "")) for k in
                            ("quote_a", "quote_b", "claim_a", "claim_b",
                             "conflict_point", "shared_fact"))
            blob_norm, blob_tokens = norm(blob), _tokens(blob)
            if match_keys:
                if all(norm(k) in blob_norm for k in match_keys):
                    hits.append(i)
                    covered.add(i)
                continue
            if all(_side_matches(k, blob_norm, blob_tokens) for k in keys):
                hits.append(i)
                covered.add(i)
        want = item.get("type", "false_positive")
        bucket = "findings" if want in ("direct", "inferential") else "dismissed"
        hit = [cards[i] for i in hits]
        correct = [c for c in hit if c["bucket"] == bucket and c["type"] == want]
        rows.append({
            "id": item["id"],
            "want": want,
            "hits": [{"bucket": c["bucket"], "type": c["type"], "score": c["score"]}
                     for c in hit],
            "ok": bool(correct),
            "duplicate_cards": max(0, len(hit) - 1),
        })
    spurious = [cards[i] for i in range(len(cards)) if i not in covered]
    by_bucket = {b: sum(1 for c in cards if c["bucket"] == b)
                 for b in ("findings", "dismissed", "filtered")}
    return {
        "case": case,
        "rows": rows,
        "spurious": [{"bucket": c["bucket"], "type": c["type"],
                      "score": c["score"], "quote_a": c.get("quote_a", "")[:70],
                      "quote_b": c.get("quote_b", "")[:70]} for c in spurious],
        "totals": {
            "cards": len(cards),
            **by_bucket,
            "planted": len(planted),
            "correct": sum(1 for r in rows if r["ok"]),
            "recalled": sum(1 for r in rows if r["hits"]),
            "duplicate_cards": sum(r["duplicate_cards"] for r in rows),
            "spurious_cards": len(spurious),
        },
    }


def show(g: dict) -> None:
    t = g["totals"]
    print(f"\n=== {g['case']}")
    for row in g["rows"]:
        seen = ", ".join(f"{h['bucket'][:4]}/{h['type']}@{h['score']}" for h in row["hits"]) or "not found"
        print(f"  [{'OK ' if row['ok'] else 'FAIL'}] {row['id']:3} want {row['want']:14} -> {seen}")
    for s in g["spurious"]:
        print(f"  [noise] {s['bucket'][:4]}/{s['type']}@{s['score']} "
              f"{s['quote_a']!r} <> {s['quote_b']!r}")
    print(f"  cards={t['cards']} findings={t['findings']} dismissed={t['dismissed']} "
          f"filtered={t['filtered']} | correct={t['correct']}/{t['planted']} "
          f"recalled={t['recalled']}/{t['planted']} duplicates={t['duplicate_cards']} "
          f"noise={t['spurious_cards']}")


async def run_live(case: str) -> dict:
    files = sorted((CASES / case).glob("session-*.txt"))
    transcripts = []
    for f in files:
        t = parse_transcript(f.read_text(encoding="utf-8"), f.stem)
        m = re.search(r"(\d{4}-\d{2}-\d{2})", f.stem)
        if m:
            t.date = m.group(1)
        transcripts.append(t)
    t0 = time.time()

    def progress(key: str = "", detail: str = ""):
        if key:
            print(f"[{time.time() - t0:5.1f}s] {key} {detail}", flush=True)

    return await run_analysis(transcripts, progress)


async def main(argv: list[str]) -> None:
    live = "--run" in argv
    cases = [a for a in argv if not a.startswith("--")]
    RESULTS.mkdir(parents=True, exist_ok=True)
    for case in cases:
        result = await run_live(case) if live else stored_result(case)
        if not result:
            print(f"\n=== {case}\n  no stored analysis found (use --run)")
            continue
        g = grade(case, result)
        show(g)
        out = RESULTS / f"{case}{'-live' if live else ''}.json"
        out.write_text(json.dumps({"result": result, "grade": g}, indent=2))
        print(f"  saved {out.relative_to(ROOT)}")


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1:]))
