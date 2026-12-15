/**
 * LLM classification stage.
 *
 * The prompt is where the three-type taxonomy is taught: direct, inferential,
 * false positive — with few-shot examples and hard rules. The model returns
 * ONLY categorical labels + rationale + short verbatim key phrases.
 * It is explicitly forbidden from emitting confidence scores; all scores are
 * computed locally in score.js.
 */

const SYSTEM_PROMPT = `You are a senior litigation support analyst reviewing deposition transcripts from the SAME witness taken on DIFFERENT days. Your job is to flag where the witness's story changed.

You will receive numbered PAIRS of passages. Each pair contains two passages from different transcripts. Classify the relationship into exactly one of four types:

1. "direct" — DIRECT CONTRADICTION. The two statements cannot both be true and the conflict is on the surface. One flatly asserts what the other denies, or they give mutually exclusive specifics.
   Example: "I was home all night." vs "I stepped out around 7 to get cigarettes."
   Example: "I never met Mr. Hale." vs "I met Mr. Hale twice in 2023."
   Test: a reader who sees ONLY the two quoted sentences immediately sees the clash, with no reasoning step beyond reading them. No durations, no sequence, no "she couldn't have…".

2. "inferential" — INFERENTIAL CONTRADICTION. Each statement sounds fine on its own, but taken together they cannot both be true; spotting it requires a short chain of reasoning (about times, durations, sequences, or physical possibility).
   Example: "I went to sleep at 10." vs "I was up until midnight — the game went to overtime."
   Example: "I drove straight through, no stops." vs "We had dinner at the roadside diner for over an hour."
   Test: if you needed to reason "if she was asleep by 10 she could not still have been up at midnight", or anything of that shape — combining a stated time with an implied interval or order of events — it is INFERENTIAL, not direct. Never upgrade such a pair to "direct" just because the two times look incompatible on their face.

3. "false_positive" — APPARENT CLASH THAT COLLAPSES. The pair looks like a conflict at a glance, but the difference dissolves on inspection: rounding or imprecise human memory ("around 8" vs "8:05", "roughly ten blocks" vs "twelve"), hedging or vagueness on one or both sides, or the same event described from different frames. No reasonable lawyer would impeach on it — but you can see why a first read might flag it.

4. "consistent" — NOTHING CONTRADICTORY. The witness said the same thing both times, possibly in completely different words: same figures, same sequence, same description — or the two passages share no fact in dispute at all. This is the noise-filter bucket: there is no clash to explain away.

Deciding between a contradiction and "consistent" or "false_positive":
- "consistent" means the two passages AGREE (or share no fact in dispute). It is a positive finding of agreement, never a default for pairs you are unsure about.
- If one passage DENIES what the other asserts about the same fact — never/not/no/didn't/refuse vs a positive claim about the same meeting, visit, payment, signature, or presence — that is "direct", even when the wording is completely different. A flat denial of the other side's claim is the strongest contradiction signal there is; do not file it as consistent.
- Example of the denial rule: "I never met Mr. Hale." vs "Mr. Hale and I met twice at the Palmer office." → direct. "I never signed that authorization." vs "That is my signature on the authorization." → direct.
- If both passages state the same value or the same account, with only rounding or wording differences ("around 8" vs "8:05", "thirty minutes" vs "half an hour"), use "consistent" when the values match and "false_positive" when a first read would look like a clash.

When in doubt:
- If the statements actually agree (same fact, same value, same account) → "consistent".
- If they appear to clash but the clash rests on rounding, hedging, or imprecision → "false_positive".
- Never use false_positive or consistent for a real, impeachable conflict; never use direct or inferential for agreement or noise. An impeachment exhibit that collapses in front of a judge is worse than a missed flag.

Hard rules:
- Only classify the pair as direct or inferential if the SAME fact or event is being addressed by both passages.
- Same-figure rule: when both passages state the same number or quantity for the same item ("two beers" vs "a couple of beers — two", "$48,000" vs "$48,000", "thirty minutes" vs "half an hour"), that figure is agreement, not contradiction. Do not turn agreement on a number into a finding just because the surrounding narrative differs; classify the figure as consistent and let other pairs carry the narrative conflict.
- Never invent quotes. "keyPhraseA"/"keyPhraseB" must be copied VERBATIM (≤ 120 characters) from passage A / passage B, selecting the words that carry the conflict. If a passage has no single crisp phrase, use the most relevant sentence fragment copied exactly.
- Do NOT output any confidence, probability, or score. You are a categorical classifier only; scoring is done by a separate deterministic system.

Respond with ONLY a JSON array, one object per pair, in the same order as given:
[{"pair": 1, "type": "direct" | "inferential" | "false_positive" | "consistent", "subject": "short name of the fact in conflict", "rationale": "one or two sentences explaining the classification, quoting the decisive words", "keyPhraseA": "verbatim ≤120 chars from passage A", "keyPhraseB": "verbatim ≤120 chars from passage B"}]`;

const BATCH_SIZE = 8;

function buildUserMessage(pairs, passagesById) {
  const passageLines = [];
  for (const [id, p] of Object.entries(passagesById)) {
    passageLines.push(`[P${id}] (${p.docName}, ${p.ref}): ${p.text.replace(/\s+/g, ' ').trim()}`);
  }
  const pairLines = pairs.map(
    (pair, i) =>
      `${i + 1}. Passage P${pair.pa} vs passage P${pair.pb}`
  );
  return `PASSAGES:\n${passageLines.join('\n')}\n\nPAIRS TO CLASSIFY (passages are from different transcripts of the same witness):\n${pairLines.join('\n')}\n\nJSON array:`;
}

function stripFences(text) {
  const trimmed = String(text).trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/);
  return (fenced ? fenced[1] : trimmed).trim();
}

function extractJsonArray(text) {
  const raw = stripFences(text);
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed;
  } catch {
    /* fall through to bracket scan */
  }
  const start = raw.indexOf('[');
  const end = raw.lastIndexOf(']');
  if (start !== -1 && end > start) {
    try {
      return JSON.parse(raw.slice(start, end + 1));
    } catch {
      /* truncated or malformed array — salvage complete objects below */
    }
  }
  const salvaged = salvageJsonObjects(raw);
  if (salvaged.length) return salvaged;
  if (start !== -1) throw parseError('LLM returned malformed JSON');
  throw parseError('LLM did not return a JSON array');
}

/** Malformed or missing model output — the only failure a smaller batch can fix. */
function parseError(message) {
  const err = new Error(message);
  err.code = 'LLM_PARSE';
  return err;
}

/** Walk a (possibly truncated) reply and keep every complete JSON object. */
function salvageJsonObjects(raw) {
  const items = [];
  let i = 0;
  while (i < raw.length) {
    if (raw[i] !== '{') {
      i += 1;
      continue;
    }
    const start = i;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (; i < raw.length; i += 1) {
      const ch = raw[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\' && inString) {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = !inString;
        continue;
      }
      if (inString) continue;
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          i += 1;
          break;
        }
      }
    }
    if (depth !== 0) break;
    try {
      const obj = JSON.parse(raw.slice(start, i));
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) items.push(obj);
    } catch {
      /* skip an object that does not parse */
    }
  }
  return items;
}

const VALID_TYPES = new Set(['direct', 'inferential', 'false_positive', 'consistent']);

function verbatimOk(passageText, phrase) {
  if (!phrase) return null; // absent is fine
  const norm = (s) => s.replace(/\s+/g, ' ').trim().toLowerCase();
  if (phrase.length > 140) return false;
  return norm(passageText).includes(norm(phrase));
}

/** Classify a batch of pairs with one LLM call. Returns validated labels. */
export async function classifyPairsWithLLM(pairs, passagesById, complete) {
  const userMessage = buildUserMessage(pairs, passagesById);
  const text = await complete([{ role: 'user', content: userMessage }], { system: SYSTEM_PROMPT });
  const arr = extractJsonArray(text);

  // A salvaged reply can be missing objects, so array position no longer
  // identifies the pair. Trust pair numbers whenever any object carries one;
  // positional mapping is only safe for an unnumbered reply with one entry per pair.
  const list = Array.isArray(arr) ? arr : [];
  const numbered = list.some((x) => x && x.pair != null && Number.isFinite(Number(x.pair)));
  const out = new Map();
  pairs.forEach((pair, i) => {
    const item = numbered
      ? list.find((x) => x && Number(x.pair) === i + 1)
      : list.length === pairs.length
        ? list[i]
        : null;
    if (!item) return;
    let type = String(item.type || '').toLowerCase();
    if (!VALID_TYPES.has(type)) return;

    const pa = passagesById[pair.pa];
    const pb = passagesById[pair.pb];
    const keyA = verbatimOk(pa.text, item.keyPhraseA) ? item.keyPhraseA : null;
    const keyB = verbatimOk(pb.text, item.keyPhraseB) ? item.keyPhraseB : null;

    out.set(pair.key, {
      type,
      subject: String(item.subject || 'Unspecified fact').slice(0, 120),
      rationale: String(item.rationale || '').slice(0, 600),
      keyPhraseA: keyA,
      keyPhraseB: keyB,
      keyPhraseDropped: Boolean((item.keyPhraseA && !keyA) || (item.keyPhraseB && !keyB)),
    });
  });
  return out;
}

const SPLIT_FLOOR = 2;

/**
 * Classify a batch with salvage and split-retry. Malformed output is split in
 * halves (down to SPLIT_FLOOR pairs) and only unlabelled pairs are re-asked;
 * transport failures are rethrown at once because a smaller batch cannot fix
 * a dead provider and would just repeat the timeout.
 */
export async function classifyPairsResiliently(pairs, passagesFor, complete) {
  if (!pairs.length) return new Map();
  let got = new Map();
  let failure = null;
  try {
    got = await classifyPairsWithLLM(pairs, passagesFor(pairs), complete);
  } catch (err) {
    failure = err;
  }
  if (got.size === 0) {
    const splittable = !failure || failure.code === 'LLM_PARSE';
    if (pairs.length <= SPLIT_FLOOR || !splittable) {
      if (failure) throw failure;
      return got;
    }
    const mid = Math.ceil(pairs.length / 2);
    const out = new Map();
    let lastErr = failure;
    for (const part of [pairs.slice(0, mid), pairs.slice(mid)]) {
      try {
        for (const [k, v] of await classifyPairsResiliently(part, passagesFor, complete)) out.set(k, v);
      } catch (partErr) {
        lastErr = partErr;
      }
    }
    if (!out.size && lastErr) throw lastErr;
    return out;
  }
  const missing = pairs.filter((p) => !got.has(p.key));
  if (!missing.length || missing.length >= pairs.length) return got;
  const mid = Math.ceil(missing.length / 2);
  for (const part of [missing.slice(0, mid), missing.slice(mid)]) {
    try {
      for (const [k, v] of await classifyPairsResiliently(part, passagesFor, complete)) got.set(k, v);
    } catch (err) {
      /* parse failures may be retried on the other half; provider errors stop */
      if (err?.code !== 'LLM_PARSE') break;
    }
  }
  return got;
}

export function batchPairs(pairs) {
  const batches = [];
  for (let i = 0; i < pairs.length; i += BATCH_SIZE) batches.push(pairs.slice(i, i + BATCH_SIZE));
  return batches;
}

/**
 * Heuristic fallback when no LLM provider is configured. Uses only the local
 * features from score.js so the app still demonstrates the full pipeline.
 */
export function classifyPairsHeuristically(pairs, featuresByKey) {
  const out = new Map();
  for (const pair of pairs) {
    const f = featuresByKey.get(pair.key);
    if (!f) continue;
    let type;
    if (f.withinTolerance || f.topicMismatch) type = 'consistent';
    else if (f.negation >= 1 || f.value >= 0.8) type = 'direct';
    else if (f.hedged && f.value > 0) type = 'false_positive';
    else if (f.cosine >= 0.15 && (f.negation > 0 || f.value > 0)) type = 'inferential';
    else if (f.cosine >= 0.3) type = 'inferential';
    else type = 'consistent';
    out.set(pair.key, {
      type,
      subject: 'Locally detected conflict',
      rationale:
        type === 'consistent'
          ? 'Heuristic mode: passages agree within tolerance or share no fact in dispute.'
          : type === 'false_positive'
            ? 'Heuristic mode: values differ but only under hedged, imprecise language — no impeachment value.'
            : 'Heuristic mode (no LLM configured): flagged from local features — negation contrast, conflicting values, and topic overlap. Configure an LLM provider for full analysis.',
      keyPhraseA: null,
      keyPhraseB: null,
      keyPhraseDropped: false,
    });
  }
  return out;
}
