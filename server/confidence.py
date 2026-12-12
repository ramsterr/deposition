"""Deterministic confidence engine.

Every confidence score in this product is computed HERE, from measurable
features of the transcript text. The LLM never sees, produces, or influences
a number. Each feature contributes a signed number of points and records
human-readable evidence, so every score can be fully explained in the UI.

Scoring rubric (clamped to [4, 97]):

  base (by classified type)  direct: 45   inferential: 37   false_positive: 42
  negation asymmetry         one side negates while the other affirms: +16
  conflicting times          same-evening clock times >60 min apart:
                             +18 direct / +12 inferential (0 for false_positive)
  near-agreeing values       small delta AND hedged language: -14
                             small delta, unhedged: -5
  hedging                    any hedged answer: -6
                             hedged false_positive (agrees with dismissal): +12
  shared entities            a named subject appears in both answers: +8
  strong overlap             content-word Jaccard >= .30: +6
  absolutes                  "never / always / all night": +6
  weak-support check         direct with no negation, no numbers, thin
                             overlap: -10
  suspicious dismissal       false_positive with an unhedged >60 min time gap: -15
  grounded inference         inferential sharing a named subject: +4
"""
from __future__ import annotations

import re
from dataclasses import dataclass, asdict, field

STOP = set("""a an the and or but if then of to in on at for with from by as is was
were be been being am are do does did have has had i you he she it we they my your
his her its our their that this these those there here about would could should
just so very really much more most some any me him them us what when where which
who whom how why yes it's i'm that's""".split())

NEGATION_CUES = [
    "not", "never", "none", "nothing", "nobody", "no one", "didn't",
    "did not", "wasn't", "was not", "weren't", "don't", "do not",
    "doesn't", "does not", "haven't", "have not", "hadn't", "had not",
    "couldn't", "can't", "cannot", "won't", "wouldn't", "isn't", "aren't",
    "denied", "denies", "without", "at no point", "never met",
]
WORD_HEDGE_CUES = [
    "maybe", "perhaps", "possibly", "probably", "i think", "i believe",
    "i guess", "as i recall", "if i recall", "to the best of my",
    "sort of", "kind of", "more or less", "i'd say", "i would say",
    "at most", "at the latest", "tops", "a few", "a couple", "quarter past",
    "some point", "or so", "give or take", "roughly", "approximately",
]
QUANTITY_HEDGE_CUES = ["around", "about", "some", "somewhere around"]
ABSOLUTE_CUES = [
    "never", "always", "all night", "all day", "all evening", "definitely",
    "absolutely", "every single", "at any point", "the entire", "the whole",
    "without exception", "at no point",
]
WORD_NUMBERS = {
    "one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6,
    "seven": 7, "eight": 8, "nine": 9, "ten": 10, "eleven": 11,
    "twelve": 12, "thirteen": 13, "fourteen": 14, "fifteen": 15,
    "sixteen": 16, "seventeen": 17, "eighteen": 18, "nineteen": 19,
    "twenty": 20, "thirty": 30, "forty": 40, "fifty": 50, "dozen": 12,
    "couple": 2, "few": 3, "several": 5,
}
DURATION_UNITS = {
    "minute": "duration", "minutes": "duration", "hour": "duration",
    "hours": "duration", "day": "duration", "days": "duration",
    "week": "duration", "weeks": "duration",
}
COUNT_UNITS = {
    "people": "count", "person": "count", "glasses": "count",
    "drinks": "count", "cups": "count", "times": "count", "blocks": "count",
    "years": "count", "months": "count", "witnesses": "count",
    "calls": "count", "drinks": "count", "students": "count",
}
UNIT_RE = re.compile(
    r"\b(\d+(?:\.\d+)?|one|two|three|four|five|six|seven|eight|nine|ten|"
    r"eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|"
    r"nineteen|twenty|thirty|forty|fifty|dozen|couple|few|several)\s+"
    r"(miles?|feet|mph|blocks?|minutes?|hours?|days?|weeks?|people|persons?|"
    r"glasses?|drinks?|cups?|years?|months?|calls?|times?)\b", re.I)
TIME_HINT_RE = re.compile(
    r"\b(\d{1,2}):(\d{2})\s*([ap])\.?m\.?\b", re.I)
BARE_CLOCK_RE = re.compile(r"\b(\d{1,2}):(\d{2})\b")
WORD_TIME_RE = re.compile(
    r"\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)"
    r"[\s-]*o'?clock\b|\bmidnight\b|\bnoon\b", re.I)
VERB_TIME_RE = re.compile(
    r"\b(?:left|arrived|returned|departed|stepped out|got home|got there|"
    r"came home|walked home|in bed|went to bed|asleep|woke|woke up|"
    r"until|past)\s+(?:[\w',-]+\s+){0,3}?(?:at|by|around|about|well\s+past)?"
    r"\s*(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|"
    r"\d{1,2}(?!:\d))\b", re.I)
PROPER_RE = re.compile(r"\b([A-Z][a-z]{2,}(?:'s)?(?:\s+[A-Z][a-z]{2,})*)\b")
EVENING_RE = re.compile(
    r"\b(evening|night|dinner|dinnertime|bed|after dark|sunset)\b", re.I)
MORNING_RE = re.compile(r"\b(morning|dawn|sunrise)\b", re.I)

TIME_TOL_SMALL = 15          # minutes: "around 8" vs "8:05" is imprecision
TIME_TOL_CONFLICT = 60       # minutes: beyond this, times materially differ
COUNT_TOL_SMALL = 0.25        # relative: "a dozen" vs "fifteen, maybe twenty"

_NUM_WORD_ALT = "|".join(WORD_NUMBERS.keys())


def _contains_cue(low: str, cue: str) -> bool:
    if " " in cue:
        return cue in low
    return re.search(rf"\b{re.escape(cue)}\b", low) is not None


def _contains_any(text: str, cues: list[str]) -> list[str]:
    low = " " + text.lower() + " "
    return [c for c in cues if _contains_cue(low, c)]


def _quantity_hedges(text: str) -> list[str]:
    """Hedges that only count when attached to a number ("around 8", not
    "no question about it")."""
    low = text.lower()
    out = []
    for cue in QUANTITY_HEDGE_CUES:
        pat = (rf"\b{re.escape(cue)}\b[^.!?]{{0,14}}"
               rf"(\d|{_NUM_WORD_ALT})")
        m = re.search(pat, low)
        if m:
            out.append(f"{cue} {m.group(1)}")
    return out


@dataclass
class Feature:
    key: str
    label: str
    points: int
    evidence: str


@dataclass
class Signal:
    negations: list[str] = field(default_factory=list)
    hedges: list[str] = field(default_factory=list)
    absolutes: list[str] = field(default_factory=list)
    numbers: list[dict] = field(default_factory=list)
    entities: list[str] = field(default_factory=list)

    def to_json(self):
        return {"negations": self.negations, "hedges": self.hedges,
                "absolutes": self.absolutes,
                "times": [n["raw"] for n in self.numbers
                          if n["kind"] == "time"],
                "quantities": [n["raw"] for n in self.numbers
                               if n["kind"] != "time"],
                "entities": self.entities}


def _tokens(text: str) -> list[str]:
    return [w for w in re.findall(r"[a-z']+", text.lower()) if w not in STOP]


def _parse_times(text: str) -> list[dict]:
    """Clock times as minutes-since-midnight.

    Explicit a.m./p.m. times are certain. Bare times ("8:05") and word
    clocks ("ten o'clock", "stepped out around seven") get a provisional
    frame from context (evening/morning words) and are compared leniently
    in _time_delta_minutes.
    """
    out: list[dict] = []
    used: list[tuple[int, int]] = []

    def add(raw: str, value: int, mer):
        if not any(n["kind"] == "time" and n["value"] == value % 1440
                   for n in out):
            out.append({"raw": raw, "value": value % 1440,
                        "kind": "time", "mer": mer})

    for m in TIME_HINT_RE.finditer(text):
        h, minute, mer = int(m.group(1)), int(m.group(2)), m.group(3).lower()
        h = h % 12 + (12 if mer == "p" else 0)
        add(m.group(0).strip(), h * 60 + minute, mer)
        used.append((m.start(1), m.end(2)))

    evening = bool(EVENING_RE.search(text)) and not MORNING_RE.search(text)

    for m in BARE_CLOCK_RE.finditer(text):
        if any(s <= m.start() < e for s, e in used):
            continue
        h, minute = int(m.group(1)) % 24, int(m.group(2))
        val = h * 60 + minute
        if evening and h < 12:
            val += 720
            raw = f"{m.group(0)} (assumed p.m.)"
        else:
            raw = m.group(0)
        add(raw, val, None)

    for m in WORD_TIME_RE.finditer(text):
        word = m.group(0).lower().strip().replace(" ", "").replace("-", "")
        tail = text[m.end():m.end() + 10]
        explicit_pm = re.search(r"\bp\.?m\.?\b", tail, re.I)
        explicit_am = re.search(r"\ba\.?m\.?\b", tail, re.I)
        if "midnight" in word:
            add("midnight", 0, None)
            continue
        if word == "noon":
            add("noon", 720, None)
            continue
        hour_w = re.match(r"(one|two|three|four|five|six|seven|eight|nine|"
                          r"ten|eleven|twelve)", word).group(1)
        val = WORD_NUMBERS[hour_w] * 60
        if explicit_pm:
            val += 720
            raw = f"{hour_w} o'clock p.m."
        elif explicit_am:
            raw = f"{hour_w} o'clock a.m."
        elif evening and WORD_NUMBERS[hour_w] < 12:
            val += 720
            raw = f"{hour_w} o'clock (assumed p.m.)"
        else:
            raw = f"{hour_w} o'clock"
        add(raw, val,
            "pm" if explicit_pm else ("am" if explicit_am else None))

    for m in VERB_TIME_RE.finditer(text):
        g = m.group(1).lower()
        val = WORD_NUMBERS.get(g, int(g) * 60 if g.isdigit() else None)
        if val is None:
            continue
        val = val * 60 if val < 24 else int(g) * 60
        if val > 1440:
            val %= 1440
        if evening and val < 720:
            val += 720
            raw = f"{g} (assumed p.m.)"
        else:
            raw = g
        add(raw, val, None)

    return out


def _parse_numbers(text: str) -> list[dict]:
    out = _parse_times(text)
    for m in UNIT_RE.finditer(text):
        raw, unit = m.group(1), m.group(2).lower()
        if raw.isdigit() or re.match(r"\d+\.\d+$", raw):
            val = float(raw)
        else:
            val = float(WORD_NUMBERS.get(raw.lower(), 0))
            if val == 0:
                continue
        kind = DURATION_UNITS.get(unit, COUNT_UNITS.get(unit, "count"))
        out.append({"raw": f"{raw} {unit}", "value": val, "kind": kind})
    return out


def analyze_statement(text: str) -> Signal:
    return Signal(
        negations=_contains_any(text, NEGATION_CUES),
        hedges=_quantity_hedges(text) + _contains_any(text, WORD_HEDGE_CUES),
        absolutes=_contains_any(text, ABSOLUTE_CUES),
        numbers=_parse_numbers(text),
        entities=sorted({m.group(1) for m in PROPER_RE.finditer(text)}),
    )


def _content_jaccard(a: str, b: str) -> float:
    ta, tb = set(_tokens(a)), set(_tokens(b))
    if not ta or not tb:
        return 0.0
    return len(ta & tb) / len(ta | tb)


def _wrap(d: int) -> int:
    return min(d, 1440 - d)


def _time_delta_minutes(sa: Signal, sb: Signal):
    """Smallest defensible delta between any time in each answer.

    Both frames explicit -> direct compare. One bare -> align it to the
    other's frame. Both bare -> try both frames, take the smallest.
    Returns (delta_minutes, (raw_a, raw_b)) or (None, None).
    """
    ta = [n for n in sa.numbers if n["kind"] == "time"]
    tb = [n for n in sb.numbers if n["kind"] == "time"]
    if not ta or not tb:
        return None, None
    best, pair = None, None
    for x in ta:
        for y in tb:
            va, vb = x["value"], y["value"]
            if x["mer"] and y["mer"]:
                candidates = [(va, vb)]
            elif x["mer"] or y["mer"]:
                # align the bare one to the marked one's frame
                if x["mer"]:
                    if x["mer"] == "pm" and vb < 720:
                        vb += 720
                    elif x["mer"] == "am" and vb >= 720:
                        vb -= 720
                else:
                    if y["mer"] == "pm" and va < 720:
                        va += 720
                    elif y["mer"] == "am" and va >= 720:
                        va -= 720
                candidates = [(va, vb)]
            else:
                # both frames unmarked: try both, take the smaller delta
                candidates = [(va, vb), (va, (vb + 720) % 1440)]
            d = min(_wrap(abs(a - b)) for a, b in candidates)
            if best is None or d < best:
                best = d
                pair = (x["raw"], y["raw"])
    return best, pair


def score_pair(text_a: str, text_b: str, llm_type: str) -> dict:
    """Deterministic, fully explainable confidence score for one finding."""
    feats: list[Feature] = []
    sa = analyze_statement(text_a)
    sb = analyze_statement(text_b)
    hedge_pair = bool(sa.hedges or sb.hedges)

    base = {"direct": 45, "inferential": 37, "false_positive": 42}[llm_type]
    feats.append(Feature("base", f"Base for {llm_type}", base,
                         "Prior by classification type; the measured "
                         "features below adjust it."))

    # 1. negation asymmetry
    if sa.negations or sb.negations:
        who = []
        if sa.negations:
            who.append(f"session 1 negates (\"{sa.negations[0]}\")")
        if sb.negations:
            who.append(f"session 2 negates (\"{sb.negations[0]}\")")
        feats.append(Feature(
            "negation", "Negation asymmetry", 16,
            "; ".join(who) + " while the other side affirms."))
    elif llm_type == "direct":
        feats.append(Feature(
            "negation", "No negation found", -8,
            "A direct contradiction usually carries an explicit denial; "
            "none was found in either answer."))

    # 2. numeric comparison
    time_delta, time_pair = _time_delta_minutes(sa, sb)
    if time_delta is not None and time_delta > TIME_TOL_CONFLICT:
        if llm_type in ("direct", "inferential"):
            pts = 18 if llm_type == "direct" else 12
            feats.append(Feature(
                "numeric", "Conflicting times", pts,
                f"Answers place moments of the same account at "
                f"{time_pair[0]} vs {time_pair[1]} ({time_delta} minutes "
                "apart)."))
    elif time_delta is not None and time_delta <= TIME_TOL_SMALL:
        pts = -14 if hedge_pair else -5
        feats.append(Feature(
            "numeric", "Times nearly agree", pts,
            f"{time_pair[0]} vs {time_pair[1]} - only {time_delta} minutes "
            "apart, inside the tolerance of ordinary recollection."))

    counts_a = [n for n in sa.numbers if n["kind"] in ("count", "duration")]
    counts_b = [n for n in sb.numbers if n["kind"] in ("count", "duration")]
    if counts_a and counts_b:
        best = None
        for x in counts_a:
            for y in counts_b:
                if x["kind"] != y["kind"]:
                    continue
                denom = max(abs(x["value"]), abs(y["value"]), 1)
                rel = abs(x["value"] - y["value"]) / denom
                if best is None or rel > best[0]:
                    best = (rel, x["raw"], y["raw"])
        if best and best[0] > 0.5:
            pts = 18 if llm_type == "direct" else (
                12 if llm_type == "inferential" else 0)
            if pts:
                feats.append(Feature(
                    "numeric", "Conflicting quantities", pts,
                    f"{best[1]} vs {best[2]} - materially different values."))
        elif best and best[0] <= COUNT_TOL_SMALL:
            pts = -14 if hedge_pair else -5
            feats.append(Feature(
                "numeric", "Quantities nearly agree", pts,
                f"{best[1]} vs {best[2]} - close enough to be the same "
                "recollection stated differently."))

    # 3. hedging
    if hedge_pair:
        hedges_ev = []
        if sa.hedges:
            hedges_ev.append(f"session 1: \"{sa.hedges[0]}\"")
        if sb.hedges:
            hedges_ev.append(f"session 2: \"{sb.hedges[0]}\"")
        if llm_type == "false_positive":
            feats.append(Feature(
                "hedging", "Hedged language", 12,
                "; ".join(hedges_ev) + " - imprecision, not deception: "
                "consistent with dismissal."))
        else:
            pts = -6 if (sa.hedges and sb.hedges) else -6
            feats.append(Feature(
                "hedging", "Hedged language", -6,
                "; ".join(hedges_ev) + " - imprecise recall lowers "
                "certainty."))

    # 4. shared entities
    shared = set(sa.entities) & set(sb.entities)
    if shared:
        feats.append(Feature(
            "entities", "Same named subject", 8,
            f"Both answers concern {', '.join(sorted(shared)[:3])}."))
    elif llm_type == "inferential":
        feats.append(Feature(
            "entities", "No named bridge", 0,
            "Neither answer names the shared subject explicitly; the "
            "inference rests on context. (No adjustment.)"))

    # 5. strong overlap bonus
    jac = _content_jaccard(text_a, text_b)
    if jac >= 0.30:
        feats.append(Feature(
            "lexical", "Strong topical overlap", 6,
            f"Content-word overlap {jac:.0%} - the answers argue the "
            "same facts."))

    # 6. absolutes
    if sa.absolutes or sb.absolutes:
        who = "session 1" if sa.absolutes else "session 2"
        cue = (sa.absolutes or sb.absolutes)[0]
        feats.append(Feature(
            "absolutes", "Unqualified language", 6,
            f"{who} uses absolute phrasing (\"{cue}\") - hard to walk "
            "back later."))

    # 7. coherence cross-checks
    if llm_type == "direct" and not (sa.negations or sb.negations) \
            and time_delta is None and jac < 0.12 and not counts_a:
        feats.append(Feature(
            "coherence", "Weak support for 'direct'", -10,
            "No negation, no conflicting numbers, little word overlap - "
            "this reads more inferential than direct."))
    if llm_type == "false_positive" and time_delta is not None \
            and time_delta > TIME_TOL_CONFLICT and not hedge_pair:
        feats.append(Feature(
            "coherence", "Suspicious dismissal", -15,
            f"Times differ by {time_delta} minutes with no hedging - "
            "this may be a real conflict, not imprecision. Flagged for "
            "review."))
    if llm_type == "inferential" and shared:
        feats.append(Feature(
            "coherence", "Grounded inference", 4,
            "Both answers share a concrete subject, supporting a genuine "
            "inferential conflict."))

    raw = sum(f.points for f in feats)
    return {
        "score": max(4, min(97, raw)),
        "breakdown": [asdict(f) for f in feats],
        "signals": {"a": sa.to_json(), "b": sb.to_json(),
                    "time_delta_minutes": time_delta,
                    "content_overlap": round(jac, 2)},
    }
