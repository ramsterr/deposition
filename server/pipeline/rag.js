/**
 * Retrieval-Augmented Generation (RAG) pipeline.
 *
 * Pair-wise mode enumerates cross-transcript candidate pairs and asks the
 * model to classify every pair. RAG mode does not enumerate pairs at all:
 * each passage is a query, the local hybrid retriever pulls its closest
 * passages from the OTHER transcripts, and the model generates any conflicts
 * it finds in that query + retrieved context bundle.
 *
 * A contradiction is inherently relational, so the two passages still exist
 * — but only as an output of generation, not as an input grid of pairs.
 * Every reported conflict is validated (source must be in that target's
 * retrieved context; quotes must be verbatim), deduplicated, scored locally,
 * and passed through the same guardrails as pair-wise mode.
 */

import { buildIndex, tokenize } from './retrieve.js';
import { extractJsonArray, verbatimOk, parseError } from './json.js';

export const RAG_TOP_K = 3;
export const RAG_BATCH_SIZE = 4;
export const RAG_SPLIT_FLOOR = 1;

const CLOCK_RE = /\b(?:\d{1,2}:\d{2}|\d{1,2}\s*(?:a\.?m\.?|p\.?m\.?)|noon|midnight)\b/gi;

const RAG_SYSTEM_PROMPT = `Compare deposition transcripts of the same witness from different days.

You get TARGET passages and, for each target, its RETRIEVED CONTEXT passages (labelled C1, C2, ...).

For each target, report only real contradictions with its retrieved context:
- "direct": flat contradiction (one says X, the other denies X).
- "inferential": clash needs simple time/sequence reasoning (e.g. asleep at 10 vs up at midnight).
- "false_positive": apparent clash that collapses (rounding, hedging, wording).

Ignore agreeing or unrelated passages. Cite only the context labels listed for that target. Copy key phrases verbatim from the passages. Keep rationales to one sentence. Never output confidence scores.

Be decisive and terse; most retrieved passages are not conflicts. Return ONLY a JSON array with one object per target in order:
[{"target":1,"conflicts":[{"source":"C1","type":"direct|inferential|false_positive","subject":"short fact","rationale":"one sentence","keyPhraseA":"verbatim from target","keyPhraseB":"verbatim from context"}]},{"target":2,"conflicts":[]}]
Every target must appear once.`;

/**
 * Keep only the top-K cross-transcript matches for every passage query.
 * Preamble/header passages are neither queries nor context: they carry no
 * factual claims and would just add reasoning noise.
 */
export function retrieveRagContexts(chunks, { topK = RAG_TOP_K, index = buildIndex(chunks), onProgress } = {}) {
  if (!chunks.length) return { queries: [], index };
  const docCount = new Set(chunks.map((c) => c.docId)).size;
  if (docCount < 2) return { queries: [], index };

  const eligible = chunks.map((c) => !/^preamble$/i.test(String(c.ref || '')));
  const timed = chunks.map((c) => (String(c.text).match(CLOCK_RE) || []).length > 0);
  const tokenSets = chunks.map((c) => new Set(tokenize(c.text)));
  const smallCorpus = chunks.length <= 12;

  const queries = [];
  for (let qi = 0; qi < chunks.length; qi += 1) {
    if (!eligible[qi]) continue;
    const scored = [];
    for (let j = 0; j < chunks.length; j += 1) {
      if (!eligible[j] || chunks[j].docId === chunks[qi].docId) continue; // cross-transcript only
      const cos = index.cosine(qi, j);
      const { weight, shared } = index.salientShared(qi, j);
      let sharedTokens = 0;
      for (const t of tokenSets[qi]) if (tokenSets[j].has(t)) sharedTokens += 1;
      const temporal = timed[qi] && timed[j] && sharedTokens > 0;
      if (!smallCorpus && cos < 0.02 && weight < 1 && !temporal) continue;
      const salientNorm = weight / (1 + weight);
      let combined = 0.65 * cos + 0.35 * salientNorm;
      if (temporal) combined = Math.max(combined, 0.4);
      scored.push({ index: j, cosine: cos, sharedSalient: shared, combined, temporal });
    }
    scored.sort((a, b) => b.combined - a.combined || b.cosine - a.cosine || a.index - b.index);
    const contexts = scored.slice(0, topK);
    if (contexts.length) queries.push({ target: qi, contexts });
  }

  const links = queries.reduce((sum, q) => sum + q.contexts.length, 0);
  onProgress?.(
    `Retrieved context for ${queries.length}/${eligible.filter(Boolean).length} passages — ${links} target–context links (top ${topK} cross-transcript matches each; no pair enumeration)`
  );
  return { queries, index };
}

export function batchRagQueries(queries, size = RAG_BATCH_SIZE) {
  const batches = [];
  for (let i = 0; i < queries.length; i += size) batches.push(queries.slice(i, i + size));
  return batches;
}

/** Build the prompt for one RAG batch: targets, unique context, retrieval map. */
export function planRagBatch(batch) {
  const contextByIndex = new Map();
  const contexts = [];
  const targets = batch.map((query, pos) => {
    const allowed = [];
    for (const ctx of query.contexts) {
      let label = contextByIndex.get(ctx.index);
      if (!label) {
        label = `C${contexts.length + 1}`;
        contextByIndex.set(ctx.index, label);
        contexts.push({ label, ...ctx });
      }
      allowed.push({ label, ...ctx });
    }
    return { targetNumber: pos + 1, queryIndex: query.target, allowed };
  });
  return { contexts, targets, contextByIndex };
}

export function buildRagUserMessage(batch, chunks) {
  const plan = planRagBatch(batch);
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const targetLines = plan.targets.map((t) => {
    const c = chunks[t.queryIndex];
    return `[T${t.targetNumber}] (${c.docName}, ${c.ref}): ${norm(c.text)}`;
  });
  const contextLines = plan.contexts.map((ctx) => {
    const c = chunks[ctx.index];
    return `[${ctx.label}] (${c.docName}, ${c.ref}): ${norm(c.text)}`;
  });
  const mapLines = plan.targets.map(
    (t) => `T${t.targetNumber} → ${t.allowed.map((a) => a.label).join(', ')}`
  );
  return `TARGET PASSAGES TO CHECK:\n${targetLines.join('\n')}\n\nRETRIEVED CONTEXT PASSAGES (from other transcripts):\n${contextLines.join('\n')}\n\nRETRIEVED FOR EACH TARGET:\n${mapLines.join('\n')}\n\nReturn only the JSON array with one object for each target T1..T${plan.targets.length}. JSON array:`;
}

const RAG_TYPES = new Set(['direct', 'inferential', 'false_positive']);

function normalizeSourceLabel(raw) {
  const cleaned = String(raw ?? '').replace(/[^a-z0-9]/gi, '').toUpperCase();
  const m = cleaned.match(/^C?(\d+)$/);
  return m ? `C${m[1]}` : cleaned;
}

function validateConflict(item, target, chunks) {
  if (!item || typeof item !== 'object') return null;
  const type = String(item.type || '').toLowerCase();
  if (!RAG_TYPES.has(type)) return null;
  const label = normalizeSourceLabel(item.source ?? item.context);
  const allowed = target.allowed.find((a) => a.label === label);
  if (!allowed) return null;
  const targetChunk = chunks[target.queryIndex];
  const sourceChunk = chunks[allowed.index];
  if (!targetChunk || !sourceChunk || targetChunk.docId === sourceChunk.docId) return null;

  const keyPhraseA = verbatimOk(targetChunk.text, item.keyPhraseA) ? item.keyPhraseA : null;
  const keyPhraseB = verbatimOk(sourceChunk.text, item.keyPhraseB) ? item.keyPhraseB : null;
  return {
    sourceIndex: allowed.index,
    sourceLabel: label,
    context: {
      index: allowed.index,
      cosine: allowed.cosine,
      sharedSalient: allowed.sharedSalient,
      combined: allowed.combined,
      temporal: Boolean(allowed.temporal),
    },
    type,
    subject: String(item.subject || 'Unspecified fact').slice(0, 120),
    rationale: String(item.rationale || '').slice(0, 600),
    keyPhraseA,
    keyPhraseB,
    keyPhraseDropped: Boolean((item.keyPhraseA && !keyPhraseA) || (item.keyPhraseB && !keyPhraseB)),
  };
}

/**
 * Validate a RAG reply against the batch it answered. Returns a Map keyed by
 * the target chunk index; a target with an empty conflicts array is present
 * (the model checked it and found nothing). Missing targets are absent so the
 * caller can retry them in smaller batches without shifting labels.
 */
export function parseRagReply(text, batch, chunks) {
  const plan = planRagBatch(batch);
  const arr = extractJsonArray(text);
  const list = Array.isArray(arr) ? arr : [];
  const out = new Map();

  // An empty array is the model saying "nothing conflicts in this batch".
  if (list.length === 0) {
    for (const target of plan.targets) out.set(target.queryIndex, []);
    return out;
  }

  const grouped = new Map();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const targetNumber = Number(item.target);
    if (!Number.isInteger(targetNumber) || targetNumber < 1 || targetNumber > plan.targets.length) continue;
    const target = plan.targets[targetNumber - 1];
    if (Array.isArray(item.conflicts)) {
      if (!grouped.has(targetNumber)) grouped.set(targetNumber, { target, items: [] });
      grouped.get(targetNumber).items.push(...item.conflicts);
    } else if (typeof item.source === 'string' && item.type) {
      // Tolerate a flat conflict list: {"target":1,"source":"C2","type":"direct",...}
      if (!grouped.has(targetNumber)) grouped.set(targetNumber, { target, items: [] });
      grouped.get(targetNumber).items.push(item);
    }
  }

  for (const [targetNumber, { target, items }] of grouped) {
    const conflicts = [];
    for (const item of items) {
      const valid = validateConflict(item, target, chunks);
      if (valid) conflicts.push(valid);
    }
    out.set(target.queryIndex, conflicts);
  }
  return out;
}

export async function ragBatchWithLLM(batch, chunks, complete) {
  const userMessage = buildRagUserMessage(batch, chunks);
  const text = await complete([{ role: 'user', content: userMessage }], { system: RAG_SYSTEM_PROMPT });
  return parseRagReply(text, batch, chunks);
}

/**
 * Generate a batch with salvage and split-retry. Missing targets are retried
 * in halves (down to one target per call); transport failures are rethrown
 * at once. An empty reply [] marks every target checked-with-no-conflicts.
 */
export async function ragBatchResiliently(batch, chunks, complete) {
  if (!batch.length) return new Map();
  let got = new Map();
  let failure = null;
  try {
    got = await ragBatchWithLLM(batch, chunks, complete);
  } catch (err) {
    failure = err;
  }
  if (got.size === 0) {
    const splittable =
      !failure || failure.code === 'LLM_PARSE' || failure.code === 'LLM_TRUNCATED';
    if (batch.length <= RAG_SPLIT_FLOOR || !splittable) {
      if (failure) throw failure;
      return got;
    }
    const mid = Math.ceil(batch.length / 2);
    const out = new Map();
    let lastErr = failure;
    for (const part of [batch.slice(0, mid), batch.slice(mid)]) {
      try {
        for (const [k, v] of await ragBatchResiliently(part, chunks, complete)) out.set(k, v);
      } catch (partErr) {
        lastErr = partErr;
      }
    }
    if (!out.size && lastErr) throw lastErr;
    return out;
  }
  const missing = batch.filter((q) => !got.has(q.target));
  if (!missing.length || missing.length >= batch.length) return got;
  // Re-ask all omitted targets together once; the recursive call splits only
  // if that retry itself fails or is truncated.
  try {
    for (const [k, v] of await ragBatchResiliently(missing, chunks, complete)) got.set(k, v);
  } catch (err) {
    if (err?.code !== 'LLM_PARSE' && err?.code !== 'LLM_TRUNCATED') return got;
  }
  return got;
}

export { RAG_SYSTEM_PROMPT, parseError };
