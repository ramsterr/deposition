/**
 * Retrieval layer (the R in RAG).
 *
 * Cross-transcript contradiction candidates are found by embedding every
 * passage locally (TF-IDF over the case corpus) and, for each passage,
 * retrieving the most similar passages from the *other* transcripts.
 * A second lexical channel anchors pairs that share concrete salient tokens
 * (numbers, clock times, dates, proper nouns) — that catches the hard case
 * where the *answers* sound different but the *questions* were about the
 * same fact ("home all night" vs "stepped out for cigarettes" share "night
 * of March 3" only via the question).
 *
 * Everything is deterministic, local, and explainable — no external embedding
 * API, so the pipeline runs identically offline.
 */

const STOPWORDS = new Set(
  `a about above after again against all am an and any are as at be because been before being below between both but by could did do does doing down during each few for from further had has have having he her here hers herself him himself his how i if in into is it its itself just me more most my myself no nor not of off on once only or other our ours ourselves out over own same she should so some such than that the their theirs them themselves then there these they this those through to too under until up very was we were what when where which while who whom why will with you your yours yourself yourselves yes sir ma'am mr mrs ms counsel okay ok uh um q a`
    .split(/\s+/)
);

const WORD_RE = /[a-z']+|\d+(?::\d{2})?/g;

function stem(token) {
  return token.replace(/'(s|t|re|ve|ll|d)$/, '');
}

export function tokenize(text) {
  return (String(text).toLowerCase().match(WORD_RE) || [])
    .map(stem)
    .filter((t) => t.length > 1 && !STOPWORDS.has(t));
}

/** Salient tokens: numbers/times (heavy), proper nouns & months (light). */
export function salientTokens(text) {
  const out = new Map();
  const lower = String(text).toLowerCase();

  for (const m of lower.matchAll(/\b\d+(?::\d{2})?(?:\s*[ap]\.?m\.?)?\b|\bnoon\b|\bmidnight\b/g)) {
    out.set(`#${m[0].replace(/\s/g, '')}`, 2.0);
  }
  const monthNames = 'january|february|march|april|may|june|july|august|september|october|november|december';
  for (const m of String(text).matchAll(new RegExp(`\\b(${monthNames})\\b`, 'gi'))) {
    out.set(m[0].toLowerCase(), 1.5);
  }
  for (const m of String(text).matchAll(/\b([A-Z][a-z]{2,})\b/g)) {
    if (!STOPWORDS.has(m[1].toLowerCase())) out.set(m[1].toLowerCase(), 1.0);
  }
  return out;
}

function buildTfidf(chunks) {
  const docs = chunks.map((c) => tokenize(c.text));
  const df = new Map();
  for (const tokens of docs) {
    for (const t of new Set(tokens)) df.set(t, (df.get(t) || 0) + 1);
  }
  const N = docs.length || 1;
  const vectors = docs.map((tokens) => {
    const tf = new Map();
    for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1);
    const v = new Map();
    for (const [t, count] of tf) {
      v.set(t, (count / tokens.length) * Math.log(1 + N / (df.get(t) || 1)));
    }
    return v;
  });
  return vectors;
}

function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (const [t, w] of a) {
    na += w * w;
    const bw = b.get(t);
    if (bw) dot += w * bw;
  }
  for (const w of b.values()) nb += w * w;
  if (!na || !nb) return 0;
  return dot / Math.sqrt(na * nb);
}

export function buildIndex(chunks) {
  const vectors = buildTfidf(chunks);
  const salient = chunks.map((c) => salientTokens(c.text));
  return {
    chunks,
    cosine: (i, j) => cosine(vectors[i], vectors[j]),
    salientShared: (i, j) => {
      let weight = 0;
      const shared = [];
      for (const [tok, w] of salient[i]) {
        if (salient[j].has(tok)) {
          weight += w;
          shared.push(tok);
        }
      }
      return { weight, shared };
    },
  };
}

const TOP_K_PER_PASSAGE = 3;
const MAX_PAIRS = 90;
const CLOCK_RE = /\b(?:\d{1,2}:\d{2}|\d{1,2}\s*(?:a\.?m\.?|p\.?m\.?)|noon|midnight)\b/gi;

/**
 * Build cross-document candidate pairs. Only pairs across *different*
 * transcripts are considered — a witness contradicting themselves across
 * depositions is the whole point; within-transcript nuance is not a story change.
 */
export function findCandidatePairs(chunks, onProgress) {
  const index = buildIndex(chunks);
  const byDoc = new Map();
  chunks.forEach((c, i) => {
    if (!byDoc.has(c.docId)) byDoc.set(c.docId, []);
    byDoc.get(c.docId).push(i);
  });
  const docIds = [...byDoc.keys()];
  if (docIds.length < 2) return { pairs: [], index };

  const pairMap = new Map();
  const key = (i, j) => (i < j ? `${i}|${j}` : `${j}|${i}`);

  const smallCorpus = chunks.length <= 12;

  for (const d1 of docIds) {
    for (const d2 of docIds) {
      if (d1 >= d2) continue;
      for (const i of byDoc.get(d1)) {
        const scored = [];
        for (const j of byDoc.get(d2)) {
          const cos = index.cosine(i, j);
          const { weight, shared } = index.salientShared(i, j);
          if (!smallCorpus && cos < 0.02 && weight < 1) continue; // pure noise (small corpora keep everything)
          const salientNorm = weight / (1 + weight);
          const combined = 0.65 * cos + 0.35 * salientNorm;
          scored.push({ j, cos, shared, combined });
        }
        scored.sort((a, b) => b.combined - a.combined);
        for (const s of scored.slice(0, TOP_K_PER_PASSAGE)) {
          const k = key(i, s.j);
          const existing = pairMap.get(k);
          if (!existing || existing.combined < s.combined) {
            pairMap.set(k, {
              key: k,
              // passage ids for the LLM prompt (indices into the chunk list)
              pa: i,
              pb: s.j,
              i,
              j: s.j,
              cosine: s.cos,
              sharedSalient: s.shared,
              combined: s.combined,
            });
          }
        }
      }
    }
  }

  // Temporal-alignment channel: contradictions about *when* something happened
  // often share no vocabulary ("4:30 that afternoon" vs "around 6 p.m."), so
  // pair cross-document passages that both anchor a clock time and share at
  // least one content word — the event they are timing.
  let temporalAdded = 0;
  const timed = chunks
    .map((c, i) => ({
      i,
      docId: c.docId,
      timed: (String(c.text).match(CLOCK_RE) || []).length > 0,
      tokens: new Set(tokenize(c.text)),
    }))
    .filter((x) => x.timed);
  for (const a of timed) {
    for (const b of timed) {
      if (a.i >= b.i || a.docId === b.docId) continue;
      const shared = [...a.tokens].filter((t) => b.tokens.has(t)).length;
      if (shared === 0) continue;
      const k = key(a.i, b.i);
      const existing = pairMap.get(k);
      if (existing) {
        existing.temporal = true;
        continue;
      }
      if (temporalAdded >= 24) continue;
      pairMap.set(k, {
        key: k,
        pa: a.i,
        pb: b.i,
        i: a.i,
        j: b.i,
        cosine: index.cosine(a.i, b.i),
        sharedSalient: shared,
        combined: 0.4,
        temporal: true,
      });
      temporalAdded += 1;
    }
  }

  const pairs = [...pairMap.values()]
    .sort((a, b) => b.combined - a.combined)
    .slice(0, MAX_PAIRS);

  onProgress?.(`Retrieved ${pairs.length} cross-transcript candidate passage pairs`);
  return { pairs, index };
}
