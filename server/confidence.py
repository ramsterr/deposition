"""Deterministic confidence and materiality engine.

Every confidence score in this product is computed HERE, from measurable
features of the transcript text. The LLM never sees, produces, or influences
a number. Each feature contributes a signed number of points and records
human-readable evidence, so every score can be fully explained in the UI.

This module also owns the materiality guard. The classifier decides what kind
of conflict a candidate is, but it can drift: a three-minute difference
between two accounts of the same arrival was repeatedly typed DIRECT. When
the quoted specifics themselves are near-identical (times within 15 minutes,
quantities within 25%) and neither side negates the other, the guard demotes
the finding to imprecision. The guard never promotes a finding and never
touches a pair with a real denial, so it cannot hide an actual contradiction.
It only refuses a label that the measured words disprove.

Scoring rubric (clamped to [4, 97]):

  base (by classified type)  direct: 45   inferential: 37   false_positive: 42
                             matching: 40
  negation asymmetry         exactly one side negates: +16
                             both sides negate: 0 (no asymmetry)
  conflicting times          clock times >60 min apart:
                             +18 direct / +12 inferential (0 for non-conflict)
  near-agreeing times        <=15 min apart: -14 hedged / -5 unhedged
                             guard-demoted: +10 (measured imprecision)
  near-agreeing quantities   <=25% relative difference: -14 / -5
  hedging                    any hedged text: -6
                             hedged non-conflict (agrees with dismissal): +12
  shared entities            a named subject appears in both texts: +8
  strong overlap             content-word Jaccard >= .30: +6
  absolutes                  "never / always / all night": +6
  weak-support check         direct with no negation, no numbers, thin
                             overlap: -10
  suspicious dismissal       false_positive/matching with an unhedged >60 min
                             time gap: -15
  grounded inference         inferential sharing a named subject: +4

Scoring uses the model's verbatim quotes when they are grounded in the
answers, otherwise the extracted claims, otherwise the full answers. A long
nursing note may contain a dozen clock times one minute apart; comparing the
whole note would let an unrelated time manufacture a near-match. The quoted
conflict is the smallest defensible basis.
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
MEMORY_CAVEAT_CUES = [
    "would not swear", "wouldn't swear", "could not say", "couldn't say",
    "cannot recall", "can't recall", "do not recall", "don't recall",
    "not watching a clock", "i have no memory", "i have no recollection",
    "not sure", "not certain",
]
NON_ANSWER_CUES = [
    "no comment", "no recollection", "i do not recall", "i don't recall",
    "i cannot recall", "i can't recall", "i could not say", "i couldn't say",
    "i cannot say", "i can't say", "i would not swear", "i wouldn't swear",
    "i do not know", "i don't know", "not sure", "not certain",
    "i have no memory", "i have no recollection",
]
QUANTITY_HEDGE_CUES = ["around", "about", "some", "somewhere around"]
# Caveats hedge a stated fact ("signed at half past two, would not swear to
# the minute"); they are only a non-answer when nothing else is asserted.
NON_ANSWER_CAVEATS = ["i would not swear", "i wouldn't swear"]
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
    r"\b(\d+(?:\.\d+)?|"
    r"(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|"
    r"thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|"
    r"thirty|forty|fifty)(?:-(?:one|two|three|four|five|six|seven|eight|nine))?|"
    r"dozen|couple|few|several)\s+"
    r"(miles?|feet|mph|blocks?|minutes?|hours?|days?|weeks?|people|persons?|"
    r"glasses?|drinks?|cups?|years?|months?|calls?|times?|"
    r"tablets?|pills?|capsules?|doses?)\b", re.I)
TIME_HINT_RE = re.compile(
    r"\b(\d{1,2}):(\d{2})(?::\d{2})?\s*([ap])\.?m\.?\b", re.I)
BARE_CLOCK_RE = re.compile(r"\b(\d{1,2}):(\d{2})(?::\d{2})?\b")
WORD_TIME_RE = re.compile(
    r"\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)"
    r"[\s-]*o'?clock\b|\bmidnight\b|\bnoon\b", re.I)
HOUR_TOKEN = (r"(one|two|three|four|five|six|seven|eight|nine|ten|eleven|"
              r"twelve|\d{1,2})")
MINUTE_TOKEN = (r"(quarter|half|one|two|three|four|five|six|seven|eight|nine|"
                r"ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|"
                r"seventeen|eighteen|nineteen|twenty|twenty-five|thirty|"
                r"forty-five|\d{1,2})")
REL_CLOCK_RE = re.compile(
    rf"\b{MINUTE_TOKEN}\s+(?:minutes?\s+)?(past|to)\s+{HOUR_TOKEN}\b"
    r"(?!\s*(?:minutes?|hours?|days?|weeks?|people|persons?|staff|patients?|"
    r"witnesses?|times?|years?|months?|blocks?)\b)", re.I)
VERB_TIME_RE = re.compile(
    r"\b(?:left|arrived|returned|departed|stepped out|got home|got there|"
    r"came home|walked home|in bed|went to bed|asleep|woke|woke up|"
    r"until|past)\s+(?:[\w',-]+\s+){0,3}?(?:at|by|around|about|well\s+past)?"
    r"\s*(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|"
    r"\d{1,2}(?!:\d))\b", re.I)

# "before three", "until 4", "by ten" are bounds, not point readings. A
# fifteen-minute point-time tolerance must not turn a bound-versus-later-time
# conflict into imprecision ("left before 3" vs "spoke to him at 3:15").
# "past" is deliberately not in this list: "half past two" and "twenty past
# eight" are point readings, not lower bounds. _is_bounded() separates the
# two uses.
TIME_BOUND_RE = re.compile(
    r"\b(before|after|until|till|by|no later than|not later than|"
    r"at least|onwards?|onward)\b", re.I)
PROPER_RE = re.compile(r"\b([A-Z][a-z]{2,}(?:'s)?(?:\s+[A-Z][a-z]{2,})*)\b")

NON_ENTITY = set("""
after afterwards again ago all almost already also always and another any
anyone anything anyway apparently around as at back before behind being below
best better between both but by certainly clearly could did do does doing done
down during each earlier early either else enough even ever every everyone
everything exactly far few finally first for from further had has have having
he her here hers herself him himself his how however i if in instead into is it
its itself just last later least less like many may maybe meanwhile might mine
more most much must my myself near neither never next no nobody none nor not
nothing now of off often on once one only or other others otherwise our ours
ourselves out over perhaps please probably quite rather really same second
several shall she should since so some somebody someone something sometimes
still such than that the their theirs them themselves then there therefore
these they thing things third this those though through thus to today together
tomorrow too toward towards under until up upon us very was we well were what
whatever when where whether which while who whom why will with within without
would yes yesterday yet you your yours yourself yourselves
january february march april may june july august september october november
december jan feb mar apr jun jul aug sep sept oct nov dec
monday tuesday wednesday thursday friday saturday sunday
""".split())

_NUM_WORD_ALT = "|".join(WORD_NUMBERS.keys())
TIME_TOL_SMALL = 15          # minutes: near-identical specifics -> imprecision
TIME_TOL_CONFLICT = 60       # minutes: beyond this, times materially differ
COUNT_TOL_SMALL = 0.25        # relative: "a dozen" vs "fifteen, maybe twenty"


def _contains_cue(low: str, cue: str) -> bool:
    if " " in cue:
        return cue in low
    return re.search(rf"\b{re.escape(cue)}\b", low) is not None


def _contains_any(text: str, cues: list[str]) -> list[str]:
    low = " " + text.lower() + " "
    return [c for c in cues if _contains_cue(low, c)]


_NO_EXCLUDE = re.compile(
    r"^(question|doubt|idea|comment|one|longer|later|more|less|need|way|"
    r"reason|chance|time|matter|problem)\b", re.I)


def _has_standalone_no(text: str) -> bool:
    """A bare 'no' is a denial, but 'no question' / 'no doubt' are not."""
    low = " " + text.lower() + " "
    for m in re.finditer(r"\bno\b", low):
        after = low[m.end():m.end() + 24].lstrip()
        if _NO_EXCLUDE.match(after):
            continue
        before = low[max(0, m.start() - 14):m.start()].strip()
        if m.start() == 1 or low[m.start() - 1] in ".!?;:" \
                or before.endswith("said") or before.endswith("says"):
            return True
    return False


def _is_question(text: str) -> bool:
    """A quoted question is not evidence about what the witness did."""
    return (text or "").strip().endswith("?")


def _is_non_answer(text: str) -> bool:
    """Refusals and memory failures are not denials.

    "I do not think I was there" is a hedged denial and deliberately does not
    count here; "I could not say" and "no comment" are non-answers.

    A caveat inside a substantive answer is not a non-answer. "I signed it at
    about half past two, though I would not swear to the exact minute" states
    a fact and hedges it; treating it as silence hid the imprecision pair from
    pairing entirely. Only an answer that is mostly refusal counts.
    """
    low = " " + (text or "").lower() + " "
    if "think" in low or "believe" in low:
        return False
    if any(c in low for c in NON_ANSWER_CUES if c not in NON_ANSWER_CAVEATS):
        return True
    caveat = next((c for c in NON_ANSWER_CAVEATS if c in low), None)
    if caveat is None:
        return False
    rest = re.sub(r"[^a-z0-9]+", " ", low.replace(caveat, " "))
    substance = [w for w in rest.split() if len(w) > 2]
    return len(substance) < 5


def is_question(text: str) -> bool:
    return _is_question(text)


def is_non_answer(text: str) -> bool:
    return _is_non_answer(text)


def _denial_negations(text: str) -> list[str]:
    """Negation cues, minus negations that are part of a non-answer.

    Counting "I would not swear to that" as a denial manufactures negation
    asymmetry and pushes a non-answer to DIRECT. It is a refusal to commit,
    not an assertion of the opposite.
    """
    if _is_non_answer(text):
        return []
    negs = _contains_any(text, NEGATION_CUES)
    if _has_standalone_no(text):
        negs.append("no")
    return negs


def _is_bounded(text: str) -> bool:
    """True when a quoted time is a bound rather than a point reading.

    "past" counts only when it is NOT the "past" of "half past two" or
    "twenty past eight": those are exact clock times that the imprecision
    tolerance is allowed to weigh.
    """
    if TIME_BOUND_RE.search(text or ""):
        return True
    for m in re.finditer(r"\bpast\b", text or "", re.I):
        before = text[max(0, m.start() - 12):m.start()].lower()
        if re.search(r"(quarter|half|minutes?|min|o'clock)\s*$", before):
            continue
        return True
    return False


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
    non_answer: bool = False
    question: bool = False

    def to_json(self):
        return {"negations": self.negations, "hedges": self.hedges,
                "absolutes": self.absolutes,
                "times": [n["raw"] for n in self.numbers
                          if n["kind"] == "time"],
                "quantities": [n["raw"] for n in self.numbers
                               if n["kind"] != "time"],
                "entities": self.entities,
                "non_answer": self.non_answer,
                "question": self.question}


def _tokens(text: str) -> list[str]:
    return [w for w in re.findall(r"[a-z']+", text.lower()) if w not in STOP]


def _number_value(token: str) -> int | None:
    token = token.strip().lower()
    if token.isdigit():
        return int(token)
    if token in WORD_NUMBERS:
        return WORD_NUMBERS[token]
    if "-" in token:
        parts = token.split("-")
        if len(parts) == 2 and all(p in WORD_NUMBERS for p in parts):
            return WORD_NUMBERS[parts[0]] + WORD_NUMBERS[parts[1]]
    return None


def _parse_times(text: str) -> list[dict]:
    """Clock times as minutes with an optional a.m./p.m. marker.

    Unmarked times keep their 12-hour face value; _time_delta_minutes tries
    both halves of the day when comparing them. Guessing "p.m." from words
    like "night" is wrong on a night shift (02:50 is 02:50 a.m.) and made
    otherwise identical times look 12 hours apart, so the parser no longer
    guesses. "ten to three", "quarter past eight" and "half past nine" are
    parsed because spoken depositions use them constantly.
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
        used.append((m.start(), m.end()))

    for m in BARE_CLOCK_RE.finditer(text):
        if any(s <= m.start() < e for s, e in used):
            continue
        h, minute = int(m.group(1)) % 24, int(m.group(2))
        add(m.group(0), h * 60 + minute, None)
        used.append((m.start(), m.end()))

    for m in REL_CLOCK_RE.finditer(text):
        if any(s <= m.start() < e for s, e in used):
            continue
        minute_token = m.group(1).lower()
        if minute_token == "quarter":
            minutes = 15
        elif minute_token == "half":
            minutes = 30
        else:
            minutes = _number_value(minute_token)
        hour = _number_value(m.group(3).lower())
        if minutes is None or hour is None or minutes > 59:
            continue
        hour %= 12
        if m.group(2).lower() == "to":
            hour = (hour - 1) % 12
            minutes = 60 - minutes
        add(m.group(0), hour * 60 + minutes, None)
        used.append((m.start(), m.end()))

    for m in WORD_TIME_RE.finditer(text):
        if any(s <= m.start() < e for s, e in used):
            continue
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
        else:
            raw = f"{hour_w} o'clock"
        add(raw, val,
            "pm" if explicit_pm else ("am" if explicit_am else None))
        used.append((m.start(), m.end()))

    for m in VERB_TIME_RE.finditer(text):
        if any(s <= m.start() < e for s, e in used):
            continue
        g = m.group(1).lower()
        hour = _number_value(g)
        if hour is None or hour > 23:
            continue
        add(g, hour * 60, None)
        used.append((m.start(), m.end()))

    return out


def _parse_numbers(text: str) -> list[dict]:
    out = _parse_times(text)
    for m in UNIT_RE.finditer(text):
        raw, unit = m.group(1), m.group(2).lower()
        if raw.isdigit() or re.match(r"\d+\.\d+$", raw):
            val = float(raw)
        else:
            val = float(_number_value(raw.lower()) or 0)
            if val == 0:
                continue
        kind = DURATION_UNITS.get(unit, COUNT_UNITS.get(unit, "count"))
        out.append({"raw": f"{raw} {unit}", "value": val, "kind": kind})
    return out


def analyze_statement(text: str) -> Signal:
    entities = set()
    for m in PROPER_RE.finditer(text):
        name = m.group(1).strip()
        low = name.lower()
        if low in NON_ENTITY or low.endswith("ly"):
            continue
        entities.add(name)
    hedges = (_quantity_hedges(text)
              + _contains_any(text, WORD_HEDGE_CUES)
              + _contains_any(text, MEMORY_CAVEAT_CUES))
    return Signal(
        negations=_denial_negations(text),
        hedges=list(dict.fromkeys(hedges)),
        absolutes=_contains_any(text, ABSOLUTE_CUES),
        numbers=_parse_numbers(text),
        entities=sorted(entities),
        non_answer=_is_non_answer(text),
        question=_is_question(text),
    )


def _content_jaccard(a: str, b: str) -> float:
    ta, tb = set(_tokens(a)), set(_tokens(b))
    if not ta or not tb:
        return 0.0
    return len(ta & tb) / len(ta | tb)


def _wrap(d: int) -> int:
    return min(d, 1440 - d)


def _time_delta_minutes(sa: Signal, sb: Signal):
    """Smallest defensible delta between any time in each text.

    An unmarked time is tried in both halves of the day, so "10 o'clock"
    against "11 p.m." is one hour, not eleven or thirteen. An explicit
    a.m./p.m. marker pins that side. Returns (delta, (raw_a, raw_b)).
    """
    ta = [n for n in sa.numbers if n["kind"] == "time"]
    tb = [n for n in sb.numbers if n["kind"] == "time"]
    if not ta or not tb:
        return None, None

    def frames(n: dict) -> list[int]:
        if n["mer"]:
            return [n["value"]]
        v = n["value"]
        return sorted({v, (v + 720) % 1440})

    best, pair = None, None
    for x in ta:
        for y in tb:
            for va in frames(x):
                for vb in frames(y):
                    d = _wrap(abs(va - vb))
                    if best is None or d < best:
                        best = d
                        pair = (x["raw"], y["raw"])
    return best, pair


def _norm_quote(text: str) -> str:
    text = (text or "").lower()
    for a, b in (("\u2019", "'"), ("\u2018", "'"),
                 ("\u201c", '"'), ("\u201d", '"')):
        text = text.replace(a, b)
    text = re.sub(r"[^a-z0-9:]+", " ", text)
    return re.sub(r"\s+", " ", text).strip()


def _grounded(quote: str, answer: str) -> bool:
    """True when every segment of the model's quote appears in the answer."""
    if not quote:
        return False
    answer_n = _norm_quote(answer)
    if not answer_n:
        return False
    parts = [p for p in re.split(r"\.\.\.|\u2026", quote) if _norm_quote(p)]
    if not parts:
        return False
    return all(_norm_quote(p) in answer_n for p in parts)


def _focused(text: str, quote: str, claim: str) -> tuple[str, str]:
    if _grounded(quote, text):
        return quote.strip(), "quote"
    if claim and len(_norm_quote(claim)) >= 6:
        return claim.strip(), "claim"
    return text, "answer"


def _count_delta(sa: Signal, sb: Signal):
    """Largest relative difference between like quantities (counts/durations)."""
    counts_a = [n for n in sa.numbers if n["kind"] in ("count", "duration")]
    counts_b = [n for n in sb.numbers if n["kind"] in ("count", "duration")]
    best = None
    for x in counts_a:
        for y in counts_b:
            if x["kind"] != y["kind"]:
                continue
            denom = max(abs(x["value"]), abs(y["value"]), 1)
            rel = abs(x["value"] - y["value"]) / denom
            if best is None or rel > best[0]:
                best = (rel, x["raw"], y["raw"])
    return best


TIME_WORDS = {
    "quarter", "half", "past", "to", "o", "clock", "am", "pm",
    "a", "m", "minutes", "minute", "hours", "hour", "just", "sharp",
    "about", "around", "roughly", "approximately", "maybe", "some",
    "o'clock", "midnight", "noon",
}


def _content_around_time(text: str) -> list[str]:
    """Content words left once clock language is removed.

    Used to tell a dispute that IS the time ("about half past two" against
    "2:34") from a dispute that merely happens to contain a time ("I checked
    on him at two" against "at two I was in the staff room"). Only the first
    may be demoted to imprecision.
    """
    words = [w.replace("'s", "") for w in _tokens(text)]
    return [w for w in words
            if len(w) > 2 and w not in TIME_WORDS and not w.isdigit()]


def _time_is_the_dispute(focused_a: str, focused_b: str) -> bool:
    """Same event referred to on both sides, with the clock as the difference.

    "arrived at 02:47" against "the team on scene at 02:50" is one event at
    two times. "I checked on him at two" against "at two I was in the staff
    room" is two different claims that happen to share a time, so the time
    tolerance must not touch it.
    """
    ca, cb = _content_around_time(focused_a), _content_around_time(focused_b)
    if min(len(ca), len(cb)) <= 1:
        return True
    return bool(set(ca) & set(cb))


def _near_value_promotion(focused_a: str, focused_b: str, time_delta,
                         time_pair, count_best,
                         bounded: bool) -> dict | None:
    """Correct `matching` to `false_positive` when the values nearly agree.

    `matching` asserts the pair shares no fact. A pair whose own quotes give
    the same clock time or the same count to within tolerance does share a
    fact, so the honest label is imprecision. This never creates a conflict;
    it only stops an imprecision pair from being filed as agreement.
    """
    if time_delta is not None and time_delta <= TIME_TOL_SMALL \
            and not bounded and _time_is_the_dispute(focused_a, focused_b):
        return {"from": "matching", "to": "false_positive",
                "kind": "near_time", "time_delta": time_delta,
                "time_pair": list(time_pair),
                "reason": (f"Both statements give the same event at "
                           f"{time_pair[0]} and {time_pair[1]}, "
                           f"{time_delta} minutes apart - imprecision about "
                           "one fact, not two different events.")}
    if time_delta is None and count_best \
            and count_best[0] <= COUNT_TOL_SMALL:
        return {"from": "matching", "to": "false_positive",
                "kind": "near_quantity",
                "reason": (f"Both statements give the same quantity as "
                           f"{count_best[1]} and {count_best[2]}, "
                           f"{count_best[0]:.0%} apart - imprecision about "
                           "one fact, not two different events.")}
    return None


def _materiality_override(llm_type: str, sa: Signal, sb: Signal,
                          time_delta, time_pair, count_best,
                          bounded: bool = False,
                          focused_a: str = "", focused_b: str = "") -> dict | None:
    """Demote a contradiction whose own quoted specifics nearly agree.

    Only symmetric, measured imprecision is demoted. A denial on one side
    (negation asymmetry) is never overridden, and a gap over 15 minutes is
    left to the classifier. This is a veto, not a classifier: it can only
    turn direct/inferential into false_positive, never the reverse.
    """
    if llm_type == "matching":
        return _near_value_promotion(focused_a, focused_b, time_delta,
                                     time_pair, count_best, bounded)
    if llm_type not in ("direct", "inferential"):
        return None
    if sa.question or sb.question:
        side = "session 1" if sa.question else "session 2"
        return {"from": llm_type, "to": "false_positive",
                "kind": "question",
                "reason": f"{side} quotes a question, not an assertion; a "
                          "question cannot contradict an answer."}
    if sa.non_answer or sb.non_answer:
        side = "session 1" if sa.non_answer else "session 2"
        return {"from": llm_type, "to": "false_positive",
                "kind": "non_answer",
                "reason": f"{side} is a refusal or memory failure, not a "
                          "denial or an affirmative fact. Silence and 'I "
                          "could not say' cannot support a contradiction."}
    if bool(sa.negations) != bool(sb.negations):
        return None
    if time_delta is not None and time_delta <= TIME_TOL_SMALL:
        if bounded:
            return None
        if not _time_is_the_dispute(focused_a, focused_b):
            return None
        if count_best and count_best[0] > 0.5:
            return None
        reason = (f"Quoted specifics place the same event at {time_pair[0]} "
                  f"and {time_pair[1]} - {time_delta} minutes apart, inside "
                  f"the {TIME_TOL_SMALL}-minute tolerance for ordinary "
                  "recollection.")
        return {"from": llm_type, "to": "false_positive",
                "kind": "near_time", "time_delta": time_delta,
                "time_pair": list(time_pair), "reason": reason}
    if time_delta is None and count_best \
            and count_best[0] <= COUNT_TOL_SMALL:
        reason = (f"Quoted quantities {count_best[1]} vs {count_best[2]} "
                  f"differ by only {count_best[0]:.0%}, inside the "
                  f"{COUNT_TOL_SMALL:.0%} tolerance for imprecision.")
        return {"from": llm_type, "to": "false_positive",
                "kind": "near_quantity", "reason": reason}
    return None


def near_value_fact(text_a: str, text_b: str) -> str | None:
    """Name the fact two statements share when only a near-miss value differs.

    The pairing model skims and often omits exactly these pairs ("about half
    past two" against "2:34 p.m."), so the pipeline supplements its output
    with a deterministic sweep. Returning a fact string means "pair these two";
    the classifier still decides false_positive vs matching vs conflict.
    """
    sa, sb = analyze_statement(text_a), analyze_statement(text_b)
    if sa.non_answer or sb.non_answer or sa.question or sb.question:
        return None

    delta, pair = _time_delta_minutes(sa, sb)
    if delta is not None and delta <= 15:
        shared = set(_tokens(text_a)) & set(_tokens(text_b))
        if any(len(w) > 3 for w in shared):
            return (f"the time both statements give ({pair[0]} against "
                    f"{pair[1]}, {delta} minutes apart)")

    count = _count_delta(sa, sb)
    if count and count[0] <= COUNT_TOL_SMALL:
        return (f"the quantity both statements give ({count[1]} against "
                f"{count[2]}, {count[0]:.0%} apart)")
    return None


def score_pair(text_a: str, text_b: str, llm_type: str,
               quote_a: str = "", quote_b: str = "",
               claim_a: str = "", claim_b: str = "") -> dict:
    """Deterministic, fully explainable score and final type for one finding.

    Returns ``type`` (the type after the materiality guard) and
    ``model_type`` (what the classifier said) so every override is auditable.
    """
    focused_a, source_a = _focused(text_a, quote_a, claim_a)
    focused_b, source_b = _focused(text_b, quote_b, claim_b)
    if source_a == source_b:
        basis = {"quote": "quotes", "claim": "claims",
                 "answer": "answers"}[source_a]
    else:
        basis = "mixed"

    feats: list[Feature] = []
    sa = analyze_statement(focused_a)
    sb = analyze_statement(focused_b)
    hedge_pair = bool(sa.hedges or sb.hedges)

    time_delta, time_pair = _time_delta_minutes(sa, sb)
    count_best = _count_delta(sa, sb)
    bounded = _is_bounded(focused_a) or _is_bounded(focused_b)
    guard = _materiality_override(llm_type, sa, sb, time_delta, time_pair,
                                  count_best, bounded, focused_a, focused_b)
    final_type = guard["to"] if guard else llm_type
    overridden = bool(guard)

    base = {"direct": 45, "inferential": 37, "false_positive": 42,
            "matching": 40}[final_type]
    feats.append(Feature("base", f"Base for {final_type}", base,
                         "Prior by classification type; the measured "
                         "features below adjust it."))

    # 1. negation asymmetry (a mutual denial is not asymmetry)
    neg_a, neg_b = bool(sa.negations), bool(sb.negations)
    if sa.non_answer or sb.non_answer or sa.question or sb.question:
        feats.append(Feature(
            "negation", "No denial to weigh", 0,
            "A refusal, memory failure, or question is not an assertion of "
            "the opposite; negation is not scored. (No adjustment.)"))
    elif neg_a != neg_b:
        who = []
        if sa.negations:
            who.append(f"session 1 negates (\"{sa.negations[0]}\")")
        if sb.negations:
            who.append(f"session 2 negates (\"{sb.negations[0]}\")")
        feats.append(Feature(
            "negation", "Negation asymmetry", 16,
            "; ".join(who) + " while the other side affirms."))
    elif neg_a and neg_b:
        feats.append(Feature(
            "negation", "Mutual denials", 0,
            "Both sides contain denial language; the conflict is not a "
            "simple affirmation against a denial. (No adjustment.)"))
    elif final_type == "direct":
        feats.append(Feature(
            "negation", "No negation found", -8,
            "A direct contradiction usually carries an explicit denial; "
            "none was found in either text."))

    # 2. numeric comparison
    if overridden:
        feats.append(Feature(
            "guard", "Measured imprecision", 10,
            guard["reason"] + " The classifier's label was overridden; "
            "the measured specifics control."))
    elif time_delta is not None and time_delta > TIME_TOL_CONFLICT:
        if final_type in ("direct", "inferential"):
            pts = 18 if final_type == "direct" else 12
            feats.append(Feature(
                "numeric", "Conflicting times", pts,
                f"Quoted times {time_pair[0]} vs {time_pair[1]} are "
                f"{time_delta} minutes apart."))
    elif time_delta is not None and time_delta <= TIME_TOL_SMALL:
        pts = -14 if hedge_pair else -5
        feats.append(Feature(
            "numeric", "Times nearly agree", pts,
            f"{time_pair[0]} vs {time_pair[1]} - only {time_delta} minutes "
            "apart, inside the tolerance of ordinary recollection."))

    if not overridden and count_best:
        if count_best[0] > 0.5:
            pts = 18 if final_type == "direct" else (
                12 if final_type == "inferential" else 0)
            if pts:
                feats.append(Feature(
                    "numeric", "Conflicting quantities", pts,
                    f"{count_best[1]} vs {count_best[2]} - materially "
                    "different values."))
        elif count_best[0] <= COUNT_TOL_SMALL:
            pts = -14 if hedge_pair else -5
            feats.append(Feature(
                "numeric", "Quantities nearly agree", pts,
                f"{count_best[1]} vs {count_best[2]} - close enough to be "
                "the same recollection stated differently."))

    # 3. hedging
    if hedge_pair:
        hedges_ev = []
        if sa.hedges:
            hedges_ev.append(f"session 1: \"{sa.hedges[0]}\"")
        if sb.hedges:
            hedges_ev.append(f"session 2: \"{sb.hedges[0]}\"")
        if final_type in ("false_positive", "matching"):
            feats.append(Feature(
                "hedging", "Hedged language", 12,
                "; ".join(hedges_ev) + " - imprecision, not deception: "
                "consistent with dismissal."))
        else:
            feats.append(Feature(
                "hedging", "Hedged language", -6,
                "; ".join(hedges_ev) + " - imprecise recall lowers "
                "certainty."))

    # 4. shared named subjects
    shared = set(sa.entities) & set(sb.entities)
    if shared:
        feats.append(Feature(
            "entities", "Same named subject", 8,
            f"Both texts concern {', '.join(sorted(shared)[:3])}."))
    elif final_type == "inferential":
        feats.append(Feature(
            "entities", "No named bridge", 0,
            "Neither text names the shared subject explicitly; the "
            "inference rests on context. (No adjustment.)"))

    # 5. strong overlap bonus
    jac = _content_jaccard(focused_a, focused_b)
    if jac >= 0.30:
        feats.append(Feature(
            "lexical", "Strong topical overlap", 6,
            f"Content-word overlap {jac:.0%} - the texts argue the "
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
    if final_type == "direct" and not (sa.negations or sb.negations) \
            and time_delta is None and jac < 0.12 and not count_best:
        feats.append(Feature(
            "coherence", "Weak support for 'direct'", -10,
            "No negation, no conflicting numbers, little word overlap - "
            "this reads more inferential than direct."))
    if final_type in ("false_positive", "matching") and not overridden \
            and time_delta is not None and time_delta > TIME_TOL_CONFLICT \
            and not hedge_pair:
        feats.append(Feature(
            "coherence", "Suspicious dismissal", -15,
            f"Times differ by {time_delta} minutes with no hedging - "
            "this may be a real conflict, not imprecision. Flagged for "
            "review."))
    if final_type == "inferential" and shared:
        feats.append(Feature(
            "coherence", "Grounded inference", 4,
            "Both texts share a concrete subject, supporting a genuine "
            "inferential conflict."))

    raw = sum(f.points for f in feats)
    return {
        "type": final_type,
        "model_type": llm_type,
        "overridden": overridden,
        "override_reason": guard["reason"] if guard else "",
        "guard": guard,
        "basis": basis,
        "quote_grounded": {"a": _grounded(quote_a, text_a),
                           "b": _grounded(quote_b, text_b)},
        "score": max(4, min(97, raw)),
        "breakdown": [asdict(f) for f in feats],
        "signals": {"a": sa.to_json(), "b": sb.to_json(),
                    "time_delta_minutes": time_delta,
                    "content_overlap": round(jac, 2),
                    "basis": basis},
    }
