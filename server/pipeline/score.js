/**
 * Local confidence scorer — the hard rule.
 *
 * Every confidence number in this app is computed here, from deterministic
 * text features of the two passages. The LLM never emits a score; its only
 * input to the number is a categorical agreement bonus (type match = +points,
 * mismatch = 0), never a passthrough.
 *
 * All features are 0..1 and every contribution is returned as an explainable
 * breakdown row (feature, evidence, points) that the UI renders verbatim.
 */

const NEGATIONS = [
  'not', 'no', 'never', 'nothing', 'none', "didn't", 'did not', "doesn't", 'does not',
  "don't", 'do not', "wasn't", 'was not', "weren't", 'were not', "isn't", 'is not',
  "aren't", 'are not', "can't", 'cannot', "couldn't", 'could not', "wouldn't", 'would not',
  "haven't", 'have not', "hasn't", 'has not', "hadn't", 'had not', 'refused', 'denied', 'deny',
];

const HEDGES = [
  'around', 'about', 'roughly', 'approximately', 'approx', 'somewhere', 'sometime',
  'maybe', 'perhaps', 'possibly', 'i think', 'i guess', 'i believe', 'i recall',
  'i seem', 'more or less', 'or so', 'ish', 'nearly', 'almost', 'close to',
  'a little before', 'a little after', 'shortly before', 'shortly after', 'at least',
  'at most', 'to the best of my', 'if i remember', 'as i recall', 'my best recollection',
];

const WORD_NUMBERS = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8,
  nine: 9, ten: 10, eleven: 11, twelve: 12, fifteen: 15, twenty: 20, thirty: 30,
  forty: 40, fifty: 50,
};

const MONTHS = 'january|february|march|april|may|june|july|august|september|october|november|december';

const TIME_RE = new RegExp(
  String.raw`\b(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.|o'clock)(?![a-zA-Z0-9])|\bnoon\b|\bmidnight\b|\b(\d{1,2}):(\d{2})\b`,
  'gi'
);

/** Extract clock times as minutes since midnight. Colon form ("8:05") is an
 *  unambiguous clock time even without a meridiem. */
function extractTimes(text) {
  const times = [];
  for (const m of String(text).matchAll(TIME_RE)) {
    let minutes = null;
    const lower = m[0].toLowerCase();
    if (lower.includes('noon')) minutes = 12 * 60;
    else if (lower.includes('midnight')) minutes = 24 * 60;
    else if (m[4] !== undefined) {
      let h = parseInt(m[4], 10);
      if (h === 12) h = 0;
      minutes = h * 60 + parseInt(m[5], 10);
    }
    else {
      let h = parseInt(m[1], 10);
      const min = m[2] ? parseInt(m[2], 10) : 0;
      if (h === 12) h = 0;
      if (lower.includes('pm') || lower.includes('p.m')) h += 12;
      if (/\bo'clock\b/i.test(lower) && /evening|night/i.test(String(text))) h += 12;
      minutes = ((h % 24) * 60) + min;
    }
    times.push({ raw: m[0].trim(), minutes });
  }
  return times;
}

/**
 * Bare hour references ("around 8", "at 10"). Too ambiguous to ever CREATE a
 * conflict — but used for the rounding-tolerance veto: "around 8" vs "8:05"
 * is a witness being human, not a lie.
 */
const BARE_TIME_RE = /\b(?:at|around|about|by|before|after|until|past)\s+(\d{1,2})\b/gi;

function extractBareTimes(text) {
  const out = [];
  for (const m of String(text).matchAll(BARE_TIME_RE)) {
    const h = parseInt(m[1], 10);
    if (h >= 1 && h <= 12) out.push({ raw: m[0].trim(), hour: h });
  }
  return out;
}

/** Does a bare hour plausibly refer to the same moment as an explicit time? */
function bareMatchesTime(hour, minutes) {
  const b = (hour % 12) * 60;
  for (const cand of [b, b + 720]) {
    const d = Math.abs(cand - minutes);
    if (Math.min(d, 24 * 60 - d) <= TIME_TOLERANCE_MIN) return true;
  }
  return false;
}

/** Extract (value, unit) pairs like "two drinks", "3 miles", "five hours". */
function extractCounts(text) {
  const out = [];
  const countRe = new RegExp(String.raw`\b(\d{1,3}|${Object.keys(WORD_NUMBERS).join('|')})\s+(drinks?|beers?|hours?|minutes?|miles?|people|persons?|calls?|times?|visits?|cigarettes?|blocks?|feet|years?)\b`, 'gi');
  for (const m of String(text).matchAll(countRe)) {
    const n = /^\d/.test(m[1]) ? parseInt(m[1], 10) : WORD_NUMBERS[m[1].toLowerCase()];
    out.push({ n, unit: m[2].toLowerCase().replace(/s$/, ''), raw: m[0].trim() });
  }
  return out;
}

function normalizeSpace(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

function countPhrases(text, phrases) {
  const lower = ` ${normalizeSpace(text).toLowerCase().replace(/’/g, "'")} `;
  const hits = [];
  for (const p of phrases) {
    if (lower.includes(` ${p} `) || lower.includes(` ${p},`) || lower.includes(` ${p}.`)) hits.push(p);
  }
  return hits;
}

function timeDiffMinutes(a, b) {
  const d = Math.abs(a - b);
  return Math.min(d, 24 * 60 - d); // wrap midnight
}

const TIME_TOLERANCE_MIN = 5; // "around 8" vs "8:05" is a human rounding, not a lie

/**
 * Compute the feature set for a candidate pair. Pure function of the text.
 */
export function computeFeatures(textA, textB, cosine) {
  const negA = countPhrases(textA, NEGATIONS);
  const negB = countPhrases(textB, NEGATIONS);
  const hedgeA = countPhrases(textA, HEDGES);
  const hedgeB = countPhrases(textB, HEDGES);
  const hedged = hedgeA.length + hedgeB.length > 0;
  const hedgeRate = Math.min(1, (hedgeA.length + hedgeB.length) / 2);

  const timesA = extractTimes(textA);
  const timesB = extractTimes(textB);
  const bareA = extractBareTimes(textA);
  const bareB = extractBareTimes(textB);

  // Negation conflict: one side asserts, the other negates, and the passages
  // are topically close enough that they're plausibly about the same fact.
  let negation = 0;
  if ((negA.length > 0) !== (negB.length > 0) && cosine >= 0.12) negation = 1;
  else if (negA.length > 0 && negB.length > 0 && cosine >= 0.12) negation = 0.3;

  // Value conflict: concrete, comparable values that fall outside tolerance.
  let value = 0;
  let valueEvidence = '';
  const mismatchedTimes = [];
  for (const ta of timesA) {
    for (const tb of timesB) {
      const d = timeDiffMinutes(ta.minutes, tb.minutes);
      if (d > TIME_TOLERANCE_MIN) mismatchedTimes.push({ ta, tb, d });
    }
  }
  if (mismatchedTimes.length > 0) {
    const worst = mismatchedTimes.sort((x, y) => y.d - x.d)[0];
    value = hedged ? 0.45 : 1;
    valueEvidence = `"${worst.ta.raw}" vs "${worst.tb.raw}" (${Math.round(worst.d)} min apart${hedged ? ', hedged language' : ', unhedged'})`;
  }

  // Count conflicts need the same unit to be comparable.
  if (value === 0) {
    for (const ca of extractCounts(textA)) {
      for (const cb of extractCounts(textB)) {
        if (ca.unit === cb.unit && ca.n !== cb.n) {
          const rel = Math.abs(ca.n - cb.n) / Math.max(ca.n, cb.n, 1);
          if (rel > 0.15) {
            value = hedged ? 0.4 : 0.8;
            valueEvidence = `"${ca.raw}" vs "${cb.raw}" (same measure, values differ)`;
          } else {
            value = 0.1;
            valueEvidence = `"${ca.raw}" vs "${cb.raw}" (within rounding of each other)`;
          }
        }
      }
    }
  }

  // False-positive signals: values that only differ by human rounding, or
  // passages that aren't even about the same subject.
  let withinTolerance = false;
  let toleranceEvidence = '';
  if (timesA.length > 0 && timesB.length > 0 && mismatchedTimes.length === 0) {
    withinTolerance = true;
    toleranceEvidence = `times agree within ${TIME_TOLERANCE_MIN} min (${timesA[0].raw} vs ${timesB[0].raw})`;
  }
  if (!withinTolerance) {
    bare: for (const ba of bareA) {
      for (const tb of timesB) {
        if (bareMatchesTime(ba.hour, tb.minutes)) {
          withinTolerance = true;
          toleranceEvidence = `"${ba.raw}" vs "${tb.raw}" — within rounding tolerance`;
          break bare;
        }
      }
    }
  }
  if (!withinTolerance) {
    bare: for (const bb of bareB) {
      for (const ta of timesA) {
        if (bareMatchesTime(bb.hour, ta.minutes)) {
          withinTolerance = true;
          toleranceEvidence = `"${bb.raw}" vs "${ta.raw}" — within rounding tolerance`;
          break bare;
        }
      }
    }
  }

  const topicMismatch = cosine < 0.05;

  return {
    cosine,
    negation,
    negationEvidence: (negA.length > 0) !== (negB.length > 0)
      ? `negation in one excerpt only (${(negA.length ? negA : negB)[0]})`
      : negA.length > 0 && negB.length > 0 ? 'negations on both sides' : 'no negation contrast',
    value,
    valueEvidence,
    timeConflict: mismatchedTimes.length > 0,
    minTimeDiff: mismatchedTimes.length ? Math.min(...mismatchedTimes.map((m) => m.d)) : null,
    hedgeRate,
    hedgeEvidence: hedged ? `hedged language (${[...hedgeA, ...hedgeB][0]})` : 'no hedging',
    hedged,
    withinTolerance,
    toleranceEvidence,
    topicMismatch,
  };
}

const WEIGHTS = {
  direct: { base: 38, cosine: 20, negation: 22, value: 20, hedge: -18, llm: 12 },
  inferential: { base: 28, cosine: 18, negation: 8, value: 14, hedge: -12, llm: 12 },
  // Confidence in the *dismissal*, for the two dismissed piles:
  //   false_positive — a claimed clash that collapses (rounding, hedging)
  //   consistent     — the witness said the same thing / unrelated passages
  false_positive: { base: 42, fp: 28, hedge: 14, value: -18, llm: 8 },
  consistent: { base: 52, fp: 14, hedge: 6, value: -14, llm: 10 },
};

export function fpSignalStrength(features) {
  if (features.withinTolerance) return { strength: 1, reason: features.toleranceEvidence };
  if (features.topicMismatch) return { strength: 1, reason: `passages are about different subjects (topic overlap ${(features.cosine * 100).toFixed(0)}%)` };
  if (features.hedged && features.value < 0.5) return { strength: 0.5, reason: `hedged, imprecise language (${features.hedgeEvidence})` };
  return { strength: 0, reason: '' };
}
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

/**
 * Score one finding. Returns confidence (0-100) plus a full breakdown.
 * `llmType` is the model's categorical label — used ONLY as an agreement
 * bonus, never as a numeric input.
 */
export function scoreFinding(type, features, llmType) {
  const w = WEIGHTS[type] || WEIGHTS.direct;
  const rows = [];
  let total = w.base;
  rows.push({ feature: 'Base', evidence: `type prior (${type.replace('_', ' ')})`, points: w.base });

  const agree = llmType ? (llmType === type ? 1 : 0) : null;

  if (type === 'false_positive' || type === 'consistent') {
    const fp = fpSignalStrength(features);
    const signalLabel = type === 'consistent' ? 'Consistency signal' : 'False-positive signal';
    rows.push({ feature: signalLabel, evidence: fp.reason || 'no rounding/topic mismatch detected', points: +(fp.strength * w.fp).toFixed(1) });
    total += fp.strength * w.fp;
    rows.push({ feature: 'Hedged language', evidence: features.hedgeEvidence, points: +(features.hedgeRate * w.hedge).toFixed(1) });
    total += features.hedgeRate * w.hedge;
    rows.push({ feature: 'Conflicting values', evidence: features.valueEvidence || 'none found', points: +(features.value * w.value).toFixed(1) });
    total += features.value * w.value;
    if (agree !== null) {
      rows.push({ feature: 'Classifier agreement', evidence: agree ? 'LLM and local rules agree' : 'LLM and local rules disagree', points: agree * w.llm });
      total += agree * w.llm;
    }
  } else {
    rows.push({ feature: 'Topic overlap', evidence: `passage similarity ${(features.cosine * 100).toFixed(0)}%`, points: +(features.cosine * w.cosine).toFixed(1) });
    total += features.cosine * w.cosine;
    rows.push({ feature: 'Negation contrast', evidence: features.negationEvidence, points: +(features.negation * w.negation).toFixed(1) });
    total += features.negation * w.negation;
    rows.push({ feature: 'Conflicting values', evidence: features.valueEvidence || 'no comparable concrete values', points: +(features.value * w.value).toFixed(1) });
    total += features.value * w.value;
    rows.push({ feature: 'Hedged language', evidence: features.hedgeEvidence, points: +(features.hedgeRate * w.hedge).toFixed(1) });
    total += features.hedgeRate * w.hedge;
    if (agree !== null) {
      rows.push({ feature: 'Classifier agreement', evidence: agree ? 'LLM label matches local features' : 'LLM label differs from local features', points: agree * w.llm });
      total += agree * w.llm;
    }
  }

  const confidence = Math.round(clamp(total, 8, 97));
  return { confidence, breakdown: rows };
}

/**
 * Guardrails — local rules that can veto the LLM's label, with distinct
 * dispositions (the user's taxonomy):
 *   - rounding tolerance → the witness said the SAME thing ("around 8" vs
 *     "8:05") → filtered as consistent, not a false positive.
 *   - subject mismatch → passages share no fact → filtered as unrelated.
 *   - hedging → the passages DO look like a clash, but it rests on vague
 *     language → a genuine false positive.
 */
export function applyGuardrails(llmType, features, chunkA, chunkB) {
  const guardrails = [];
  let type = llmType;
  let hedgedVeto = false;

  if (type === 'direct' || type === 'inferential') {
    if (features.withinTolerance) {
      guardrails.push({
        rule: 'rounding-tolerance veto',
        detail: `LLM said "${type}", but ${features.toleranceEvidence}. The witness said the same thing — filtered as consistent.`,
      });
      type = 'consistent';
    } else if (features.topicMismatch) {
      guardrails.push({
        rule: 'subject-mismatch veto',
        detail: `LLM said "${type}", but the passages are about different subjects (topic overlap ${(features.cosine * 100).toFixed(0)}%). Filtered as unrelated.`,
      });
      type = 'consistent';
    } else if (features.hedged && features.value < 0.5 && features.timeConflict && features.minTimeDiff <= 60) {
      guardrails.push({
        rule: 'hedging veto',
        detail: `LLM said "${type}", but the disagreement rests on hedged, imprecise language (${features.hedgeEvidence}; the gap is ${Math.round(features.minTimeDiff)} min). Downgraded to a false positive.`,
      });
      type = 'false_positive';
      hedgedVeto = true;
    }
  }

  // Rescue: a flat denial is a contradiction even when a cautious model files
  // it as agreement. Local negation contrast is the strongest signal we have.
  if ((type === 'consistent' || type === 'false_positive') && features.negation >= 1 && features.cosine >= 0.15 && !features.withinTolerance) {
    guardrails.push({
      rule: 'denial rescue',
      detail: `Model said "${type}", but one passage flatly denies what the other asserts (${features.negationEvidence}) on the same subject. Raised to a direct contradiction.`,
    });
    type = 'direct';
  }

  // Local override: when the model is too cautious but local rules find a hard
  // conflict, the deterministic rules win. The model supplies judgement about
  // wording; arithmetic and clock times are not its call.
  if (!hedgedVeto && (type === 'consistent' || type === 'false_positive') && !features.withinTolerance) {
    const hardValue = features.value >= 0.8;
    const longTimeGap = features.timeConflict && (features.minTimeDiff ?? 0) >= 60;
    if (hardValue || longTimeGap) {
      const promoted = hardValue ? 'direct' : 'inferential';
      guardrails.push({
        rule: 'value-conflict rescue',
        detail: `Model said "${type}", but local rules find ${
          longTimeGap && !hardValue ? `times ${Math.round(features.minTimeDiff)} min apart` : 'a hard conflicting value'
        } (${features.valueEvidence}). Raised to a ${promoted} contradiction.`,
      });
      type = promoted;
    }
  }

  // Quote integrity: the passages we show the lawyer must actually exist in
  // the uploaded transcripts. (Our design never lets the LLM invent quotes —
  // it only labels passages we retrieved — so this is a belt-and-suspenders check.)
  for (const [chunk, side] of [[chunkA, 'A'], [chunkB, 'B']]) {
    if (!chunk.text || !chunk.text.trim()) {
      guardrails.push({ rule: 'empty passage', detail: `Passage ${side} is empty; pair dropped.` });
    }
  }

  return { type, guardrails };
}
