"""Parse deposition / interview transcripts into structured turns.

Four on-ramps, chosen automatically per file so real-world uploads never
fail with "no witness answers":

  1. classic court-reporter format   numbered `Q.` / `A.` lines
  2. labelled dialogue              `Q:` / `A:` / `QUESTION:` / `ANSWER:`
  3. speaker labels                 `MR. DELGADO:` / `DANA WHITFIELD:` /
                                    `THE WITNESS:` / `INTERVIEWER:` / ...
  4. narrative prose                no markers at all -> paragraphs become
                                    witness statements (with long paragraphs
                                    sentence-chunked for clean quoting)

Inline dialogues ("Q: ... A: ..." on one line), `[00:12:31]` timestamps
and page furniture are handled. A deposition date is detected from the
header or filename (or supplied by the caller) and carried on the
Transcript for chronological reasoning and display.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, asdict
from datetime import date as _date

# ---------------------------------------------------------------- furniture
BLANK_OR_PAGE = [
    re.compile(r"^\s*\d{1,4}\s*$"),
    re.compile(r"^\s*\(Whereupon.*$", re.I),
    re.compile(r"^\s*\(Videotaped.*$", re.I),
    re.compile(r"^\s*(Superior Court|United States|County of|Case No|Reported by|The deposition)", re.I),
    re.compile(r"^\s*[-=_\s]+$"),
    re.compile(r"^\s*DEPOSITION OF", re.I),
    re.compile(r"^\s*(EXAMINATION|FURTHER|REDIRECT|RECROSS)\b.*:$", re.I),
    re.compile(r"^\s*(Plaintiff|Defendant|Petitioner|Respondent|as Administratrix)", re.I),
    re.compile(r"^\s*Page\s+\d+\s*$", re.I),
]

# ---------------------------------------------------------------- markers
NUM = r"(?P<num>\d{1,4})?"
QA_DOT = re.compile(rf"^\s*{NUM}\s*(?P<qamt>[QA])\.\s+(?P<rest>.*)$")
QA_COLON = re.compile(
    rf"^\s*{NUM}\s*(?P<label>Q|A|QUESTION|ANSWER|EXAMINER|"
    r"WITNESS|THE WITNESS|INTERVIEWER|INTERVIEWEE)\s*[.:)]\s*(?P<rest>.*)$",
    re.I)
SPEAKER = re.compile(
    rf"^\s*{NUM}\s*(?P<label>[A-Z][A-Z0-9.'’\- ]{{1,40}}|"
    r"[A-Z][a-z]+(?:\s+[A-Z][a-z]+)+)\s*:\s*(?P<rest>.*)$")
BY = re.compile(
    r"^\s*(?:FURTHER\s+|CROSS[- ]?|REDIRECT\s+|RE-?DIRECT\s+|"
    r"EXAMINATION\s+)*BY\s+(?P<who>[A-Z][^:]*?):?\s*$", re.I)
TIMESTAMP = re.compile(r"^\s*[\[(]?\d{1,2}:\d{2}(?::\d{2})?[\])]?\s*")

Q_LABELS = {"Q", "QUESTION", "EXAMINER", "INTERVIEWER", "COUNSEL",
            "ATTORNEY", "MR", "MS", "MRS", "DR", "PROF"}
A_LABELS = {"A", "ANSWER", "WITNESS", "THE WITNESS", "INTERVIEWEE"}
OTHER_LABELS = {"COURT", "THE COURT", "JUDGE", "REPORTER", "COURT REPORTER",
                "BAILIFF", "CLERK", "THE CLERK"}

# ---------------------------------------------------------------- dates
MONTHS = {m: i for i, m in enumerate(
    ["january", "february", "march", "april", "may", "june", "july",
     "august", "september", "october", "november", "december"], start=1)}
MONTHS.update({m[:3]: i for m, i in list(MONTHS.items())})
MONTHS.update({"sept": 9})
_MONTH_ALT = "|".join(sorted(MONTHS, key=len, reverse=True))

DATE_PATTERNS = [
    (re.compile(rf"\b({_MONTH_ALT})\.?\s+(\d{{1,2}})(?:st|nd|rd|th)?,?\s+(\d{{4}})\b", re.I), "mdy"),
    (re.compile(rf"\b(\d{{1,2}})(?:st|nd|rd|th)?\s+({_MONTH_ALT})\.?,?\s+(\d{{4}})\b", re.I), "dmy"),
    (re.compile(r"\b(\d{4})-(\d{2})-(\d{2})\b"), "ymd"),
    (re.compile(r"\b(\d{4})\.(\d{2})\.(\d{2})\b"), "ymd"),
    (re.compile(r"\b(20\d{2})[\s_-]+(\d{1,2})[\s_-]+(\d{1,2})\b"), "ymd"),
    (re.compile(r"\b(\d{1,2})/(\d{1,2})/(\d{4})\b"), "slash"),
]


def _mk_date(y: int, m: int, d: int) -> str | None:
    try:
        return _date(y, m, d).isoformat()
    except ValueError:
        return None


def detect_date(text: str, filename: str = "") -> str | None:
    """Earliest valid date in the header (first ~1500 chars) else filename."""
    for source in (text[:1500], filename or ""):
        for cre, kind in DATE_PATTERNS:
            for m in cre.finditer(source):
                g = m.groups()
                if kind == "mdy":
                    mo = MONTHS.get(g[0].lower().rstrip("."))
                    if not mo:
                        continue
                    r = _mk_date(int(g[2]), mo, int(g[1]))
                elif kind == "dmy":
                    mo = MONTHS.get(g[1].lower().rstrip("."))
                    if not mo:
                        continue
                    r = _mk_date(int(g[2]), mo, int(g[0]))
                elif kind == "ymd":
                    r = _mk_date(int(g[0]), int(g[1]), int(g[2]))
                else:  # slash: prefer month/day, fall back to day/month
                    a, b, y = int(g[0]), int(g[1]), int(g[2])
                    r = _mk_date(y, a, b) if a <= 12 else _mk_date(y, b, a)
                if r:
                    return r
    return None


# ---------------------------------------------------------------- data model
@dataclass
class Turn:
    seq: int            # turn index within transcript
    role: str           # 'question' | 'answer' | 'other'
    speaker: str        # 'Q' / 'A' / speaker label
    text: str
    line_start: int     # 1-based line number in the raw file
    line_end: int


@dataclass
class Transcript:
    name: str
    turns: list[Turn]
    date: str | None = None
    mode: str = "qa"    # 'qa' | 'labels' | 'narrative'

    @property
    def answers(self) -> list[Turn]:
        return [t for t in self.turns if t.role == "answer"]

    def to_dict(self) -> dict:
        return {"name": self.name, "date": self.date, "mode": self.mode,
                "turns": [asdict(t) for t in self.turns]}


# ---------------------------------------------------------------- helpers
def _normalize(text: str) -> str:
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    text = text.replace("\ufeff", "").replace("\u00a0", " ")
    return (text.replace("\u2019", "'").replace("\u2018", "'")
                .replace("\u201c", '"').replace("\u201d", '"'))


def _is_furniture(line: str) -> bool:
    return any(p.match(line) for p in BLANK_OR_PAGE)


_INLINE_MARK = re.compile(
    r"(?<![A-Za-z])(QUESTION|ANSWER|INTERVIEWER|INTERVIEWEE|Q|A)\s*[.:)](?=\s)")


def _split_inline(line: str) -> list[str]:
    """Split one physical line into segments when it holds an inline dialogue."""
    matches = list(_INLINE_MARK.finditer(line))
    if len(matches) < 2:
        m0 = re.match(r"^\s*(?:\d{1,4}\s+)?(?:Q|QUESTION)\s*[.:)]", line, re.I)
        if m0:
            m1 = re.search(r"(?<![A-Za-z])(?:A|ANSWER)\s*[.:)](?=\s)",
                           line[m0.end():])
            if m1:
                pos = m0.end() + m1.start()
                return [line[:pos].strip(), line[pos:].strip()]
        return [line]
    segs, start = [], 0
    for m in matches[1:]:
        segs.append(line[start:m.start()])
        start = m.start()
    segs.append(line[start:])
    return [s.strip() for s in segs if s.strip()]


def _role_for_known(label: str) -> str | None:
    L = label.strip().upper()
    if L in Q_LABELS:
        return "question"
    if L in A_LABELS:
        return "answer"
    if L in OTHER_LABELS:
        return "other"
    if re.match(r"^(MR|MS|MRS|DR|PROF)\.", L):
        return "question"
    if "WITNESS" in L:
        return "answer"
    if any(h in L for h in ("COURT", "REPORTER", "BAILIFF", "CLERK")):
        return "other"
    return None


def _resolve_unknown_labels(turns: list[Turn]) -> None:
    """Pick the witness among unlabelled-speaker labels by average length."""
    unknown: dict[str, list[int]] = {}
    for t in turns:
        if t.role == "unknown":
            unknown.setdefault(t.speaker, []).append(len(t.text))
    if not unknown:
        return
    witness = max(unknown, key=lambda lb: sum(unknown[lb]) / len(unknown[lb]))
    for t in turns:
        if t.role == "unknown":
            t.role = "answer" if t.speaker == witness else "question"


def _sentence_chunks(text: str, limit: int = 700) -> list[str]:
    if len(text) <= limit:
        return [text]
    sents = re.split(r"(?<=[.!?])\s+", text)
    chunks, buf = [], ""
    for s in sents:
        if buf and len(buf) + 1 + len(s) > limit:
            chunks.append(buf)
            buf = s
        else:
            buf = (buf + " " + s).strip() if buf else s
    if buf:
        chunks.append(buf)
    return chunks


def _narrative_turns(text: str) -> list[Turn]:
    lines = text.splitlines()
    paras, buf, start = [], [], None
    for i, line in enumerate(lines, start=1):
        if line.strip():
            if start is None:
                start = i
            buf.append(line.strip())
        elif buf:
            paras.append((start, i - 1, " ".join(buf)))
            buf, start = [], None
    if buf:
        paras.append((start, len(lines), " ".join(buf)))

    turns: list[Turn] = []
    for s, e, p in paras:
        p = re.sub(r"\s+", " ", p).strip()
        if len(p) < 2:
            continue
        for chunk in _sentence_chunks(p):
            turns.append(Turn(seq=len(turns), role="answer",
                              speaker="Witness", text=chunk,
                              line_start=s, line_end=e))
    return turns


# ---------------------------------------------------------------- parser
def parse_transcript(text: str, name: str,
                     date: str | None = None) -> Transcript:
    text = _normalize(text)
    detected = date or detect_date(text, name)
    lines = text.splitlines()
    turns: list[Turn] = []
    current: Turn | None = None
    examiner = ""
    saw_qa_dot = False
    saw_labels = False

    def new_turn(role: str, speaker: str, body: str, lineno: int) -> Turn:
        t = Turn(seq=len(turns), role=role, speaker=speaker, text=body,
                 line_start=lineno, line_end=lineno)
        turns.append(t)
        return t

    for i, raw in enumerate(lines, start=1):
        if _is_furniture(raw):
            continue
        if not raw.strip():
            continue

        handled_any = False
        for seg in _split_inline(raw):
            seg = TIMESTAMP.sub("", seg).strip()
            if not seg:
                continue

            m = BY.match(seg)
            if m:
                examiner = m.group("who").strip()
                current = None
                handled_any = True
                continue

            m = QA_DOT.match(seg)
            if m:
                saw_qa_dot = True
                role = "question" if m.group("qamt") == "Q" else "answer"
                speaker = "Q" if role == "question" else "A"
                current = new_turn(role, speaker, m.group("rest").strip(), i)
                handled_any = True
                continue

            m = QA_COLON.match(seg)
            if m:
                label = m.group("label").strip()
                role = _role_for_known(label) or "unknown"
                if role in ("question", "answer"):
                    saw_qa_dot = saw_qa_dot or role == "answer"
                current = new_turn(role, label.upper(),
                                   m.group("rest").strip(), i)
                handled_any = True
                continue

            m = SPEAKER.match(seg)
            if m and m.group("label"):
                label = m.group("label").strip()
                role = _role_for_known(label) or "unknown"
                saw_labels = True
                current = new_turn(role, label, m.group("rest").strip(), i)
                handled_any = True
                continue

            if not handled_any and current is not None:
                current.text = (current.text + " " + seg).strip()
                current.line_end = i
            elif handled_any:
                continue
            else:
                # stray text before any turn: ignore (preamble/furniture)
                continue

    _resolve_unknown_labels(turns)

    if len([t for t in turns if t.role == "answer"]) < 2:
        narrative = _narrative_turns(text)
        if len(narrative) >= 2 or not turns:
            return Transcript(name=name, turns=narrative,
                              date=detected, mode="narrative")

    for t in turns:
        t.text = re.sub(r"\s+", " ", t.text).strip()

    mode = "labels" if saw_labels and not saw_qa_dot else "qa"
    return Transcript(name=name, turns=turns, date=detected, mode=mode)


def question_for(turns: list[Turn], seq: int) -> str:
    """Find the text of the nearest question preceding the answer with this seq."""
    for t in reversed(turns[:seq]):
        if t.role == "question":
            return t.text
    return ""
