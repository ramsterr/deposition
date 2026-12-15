import { chunkCase } from './chunker.js';
import { findCandidatePairs } from './retrieve.js';
import {
  classifyPairsResiliently,
  classifyPairsHeuristically,
  batchPairs,
} from './classify.js';
import {
  retrieveRagContexts,
  batchRagQueries,
  ragBatchResiliently,
  RAG_TOP_K,
} from './rag.js';
import { computeFeatures, scoreFinding, applyGuardrails } from './score.js';
import { activeProvider } from '../llm.js';

const BATCH_CONCURRENCY = 8;

/** RAG becomes the default once there are more than this many transcripts. */
export const RAG_DEFAULT_DOC_THRESHOLD = 4;
export const ANALYSIS_METHODS = ['pairwise', 'rag'];

export function defaultMethod(docCount) {
  return Number(docCount) > RAG_DEFAULT_DOC_THRESHOLD ? 'rag' : 'pairwise';
}

export function resolveMethod(requested, docCount) {
  if (requested == null || requested === '' || requested === 'auto') return defaultMethod(docCount);
  const normalized = String(requested).trim().toLowerCase();
  if (normalized === 'rag') return 'rag';
  if (normalized === 'pairwise' || normalized === 'pair-wise' || normalized === 'pair_wise') return 'pairwise';
  throw new Error(`Unknown analysis method "${requested}". Use "rag" or "pairwise".`);
}

/** Run jobs with bounded concurrency; returns settled outcomes in order. */
async function pool(jobs, concurrency) {
  const results = new Array(jobs.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
    while (next < jobs.length) {
      const i = next++;
      try {
        results[i] = { status: 'fulfilled', value: await jobs[i]() };
      } catch (reason) {
        results[i] = { status: 'rejected', reason };
      }
    }
  });
  await Promise.all(workers);
  return results;
}

function pairKey(i, j) {
  return i < j ? `${i}|${j}` : `${j}|${i}`;
}

function entryFromLabel({ id, ca, cb, features, cosine, sharedSalient, label, llmMode, trustModel }) {
  // Model-first: a label from the model decides the pile; local rules only
  // annotate it. Heuristic-filled labels keep local arbitration.
  const { type, guardrails } = applyGuardrails(label.type, features, ca, cb, { trustModel });
  const { confidence, breakdown } = scoreFinding(type, features, llmMode ? label.type : null);
  return {
    id,
    type,
    subject: label.subject,
    rationale: label.rationale,
    confidence,
    breakdown,
    guardrails,
    passageA: {
      docId: ca.docId,
      docName: ca.docName,
      ref: ca.ref,
      text: ca.text,
      keyPhrase: label.keyPhraseA,
    },
    passageB: {
      docId: cb.docId,
      docName: cb.docName,
      ref: cb.ref,
      text: cb.text,
      keyPhrase: label.keyPhraseB,
    },
    retrieval: {
      cosine,
      sharedSalient,
    },
  };
}

function sortPiles(findings, falsePositives, filtered) {
  findings.sort((a, b) => b.confidence - a.confidence);
  falsePositives.sort((a, b) => b.confidence - a.confidence);
  filtered.sort((a, b) => b.confidence - a.confidence);
}

/**
 * Pair-wise mode: chunk → retrieve candidate pairs → LLM classification
 * (categorical only) → local scoring + guardrails → findings/dismissed split.
 * LLM batches run in parallel (bounded) to keep latency low; an LLM outage
 * degrades to heuristic classification instead of dead-ending.
 */
async function runPairwise({
  kase,
  chunks,
  started,
  provider,
  complete,
  onProgress,
  useLLM,
  requestedMethod,
  defaulted,
  methodNote,
  fallbackMode = null,
  fallbackError = null,
}) {
  // 1. Retrieval: cross-transcript candidate pairs.
  const { pairs } = findCandidatePairs(chunks, (detail) =>
    onProgress?.({ stage: 'retrieve', detail })
  );
  if (!pairs.length) {
    throw new Error('No comparable passages found across transcripts. Are all documents from the same witness/case?');
  }

  // 2. Local features for every candidate pair first — the same features drive
  //    both the heuristic fallback and the final confidence score.
  const featuresByKey = new Map();
  for (const pair of pairs) {
    const ca = chunks[pair.i];
    const cb = chunks[pair.j];
    featuresByKey.set(pair.key, computeFeatures(ca.text, cb.text, pair.cosine));
  }
  onProgress?.({ stage: 'retrieve', detail: `Scored ${pairs.length} candidate pairs on local features` });

  // 3. Classification: LLM if available, heuristic otherwise.
  let labels = new Map();
  let mode = fallbackMode || 'heuristic';
  let llmError = fallbackError;
  if (useLLM) {
    mode = 'llm';
    const batches = batchPairs(pairs);
    onProgress?.({
      stage: 'classify',
      detail: `Classifying with ${provider.label} (${provider.detail}) — ${batches.length} batch${batches.length > 1 ? 'es' : ''}, up to ${BATCH_CONCURRENCY} in flight`,
    });
    let completed = 0;
    const passagesFor = (list) => {
      const passagesById = {};
      for (const pair of list) {
        passagesById[pair.pa] = chunks[pair.i];
        passagesById[pair.pb] = chunks[pair.j];
      }
      return passagesById;
    };
    const settled = await pool(
      batches.map((batch) => async () => {
        const got = await classifyPairsResiliently(batch, passagesFor, complete);
        completed += 1;
        onProgress?.({ stage: 'classify', detail: `LLM batch ${completed}/${batches.length} done (${got.size}/${batch.length} labeled)` });
        return got;
      }),
      BATCH_CONCURRENCY
    );
    for (const s of settled) {
      if (s.status === 'fulfilled') for (const [k, v] of s.value) labels.set(k, v);
    }
    const failures = settled.filter((s) => s.status === 'rejected');
    if (failures.length === batches.length) {
      llmError = String(failures[0].reason?.message || failures[0].reason).slice(0, 200);
      mode = 'heuristic-fallback';
      onProgress?.({ stage: 'classify', detail: `LLM unavailable (${llmError}) — falling back to local heuristic rules` });
      labels = classifyPairsHeuristically(pairs, featuresByKey);
    } else if (failures.length > 0) {
      llmError = String(failures[0].reason?.message || failures[0].reason).slice(0, 200);
      onProgress?.({ stage: 'classify', detail: `${failures.length}/${batches.length} LLM batch(es) failed — unlabeled pairs get local-rule labels and are marked as such` });
    }
    // Never drop a candidate silently: any pair the model did not label gets a
    // local-rule label, tagged so the UI/meta can tell it apart from model output.
    const heuristicFill = classifyPairsHeuristically(
      pairs.filter((p) => !labels.has(p.key)),
      featuresByKey
    );
    for (const [k, v] of heuristicFill) {
      labels.set(k, { ...v, localFallback: true, rationale: `Local rules — the model returned no label for this pair. ${v.rationale}` });
    }
  } else {
    onProgress?.({ stage: 'classify', detail: 'Classifying with local heuristic rules' });
    labels = classifyPairsHeuristically(pairs, featuresByKey);
  }

  // 4. Score + guardrails for every labeled pair. Three piles:
  //    findings      — real contradictions (direct/inferential)
  //    falsePositives — a claimed clash that collapses (rounding, hedging)
  //    filtered      — no contradiction at all (witness consistent / unrelated)
  const findings = [];
  const falsePositives = [];
  const filtered = [];
  let llmLabeled = 0;
  let unlabeled = 0;

  for (const pair of pairs) {
    const label = labels.get(pair.key);
    const ca = chunks[pair.i];
    const cb = chunks[pair.j];
    const features = featuresByKey.get(pair.key);

    if (!label) {
      unlabeled++;
      continue; // LLM skipped/failed on this pair — never guess our way up to a finding.
    }
    if (mode === 'llm') llmLabeled++;

    const entry = entryFromLabel({
      id: pair.key,
      ca,
      cb,
      features,
      cosine: pair.cosine,
      sharedSalient: pair.sharedSalient,
      label,
      llmMode: mode === 'llm',
      trustModel: !label.localFallback,
    });

    if (entry.type === 'direct' || entry.type === 'inferential') findings.push(entry);
    else if (entry.type === 'false_positive') falsePositives.push(entry);
    else filtered.push(entry);
  }

  sortPiles(findings, falsePositives, filtered);

  onProgress?.({
    stage: 'score',
    detail: `Scored ${findings.length + falsePositives.length + filtered.length} pairs — ${findings.length} finding(s), ${falsePositives.length} dismissed as false positives, ${filtered.length} filtered (consistent)`,
  });

  return {
    caseId: kase.id,
    caseName: kase.name,
    witness: kase.witness,
    createdAt: new Date().toISOString(),
    // Keep the source transcripts with the result so the document reader and
    // archived sessions can show the exact text the engine reasoned over.
    docs: kase.docs.map(({ id, name, text }) => ({ id, name, text })),
    method: 'pairwise',
    mode,
    provider: mode === 'llm' ? { id: provider.id, label: provider.label, detail: provider.detail } : null,
    findings,
    falsePositives,
    filtered,
    meta: {
      docs: kase.docs.length,
      docNames: kase.docs.map((d) => d.name),
      chunks: chunks.length,
      candidates: pairs.length,
      llmLabeled,
      unlabeled,
      llmError,
      elapsedMs: Date.now() - started,
      method: 'pairwise',
      defaultMethod: defaultMethod(kase.docs.length),
      requestedMethod,
      defaulted,
      methodNote,
    },
  };
}

/**
 * RAG mode: every passage is a query; retrieve its top-K matches from other
 * transcripts; ask the model to generate conflicts from each query + context
 * bundle (no pre-enumerated pairs). Reported conflicts are validated,
 * deduplicated, scored locally, and sent through the same guardrails.
 */
async function runRag({
  kase,
  chunks,
  started,
  provider,
  complete,
  onProgress,
  requestedMethod,
  defaulted,
}) {
  const { queries } = retrieveRagContexts(chunks, {
    onProgress: (detail) => onProgress?.({ stage: 'retrieve', detail }),
  });
  if (!queries.length) {
    throw new Error('No comparable passages found across transcripts. Are all documents from the same witness/case?');
  }
  const totalLinks = queries.reduce((sum, q) => sum + q.contexts.length, 0);
  const uniquePairs = new Set();
  for (const q of queries) for (const ctx of q.contexts) uniquePairs.add(pairKey(q.target, ctx.index));

  const batches = batchRagQueries(queries);
  onProgress?.({
    stage: 'classify',
    detail: `Generating findings with ${provider.label} (${provider.detail}) — ${batches.length} batch${batches.length > 1 ? 'es' : ''}, up to ${BATCH_CONCURRENCY} in flight`,
  });

  let completed = 0;
  const settled = await pool(
    batches.map((batch) => async () => {
      const got = await ragBatchResiliently(batch, chunks, complete);
      completed += 1;
      onProgress?.({
        stage: 'classify',
        detail: `RAG batch ${completed}/${batches.length} done (${got.size}/${batch.length} passage${batch.length === 1 ? '' : 's'} checked)`,
      });
      return got;
    }),
    BATCH_CONCURRENCY
  );

  const failures = settled.filter((s) => s.status === 'rejected');
  if (failures.length === batches.length) {
    const llmError = String(failures[0].reason?.message || failures[0].reason).slice(0, 200);
    onProgress?.({ stage: 'classify', detail: `LLM unavailable (${llmError}) — falling back to local pair-wise rules` });
    return runPairwise({
      kase,
      chunks,
      started,
      provider,
      complete: null,
      onProgress,
      useLLM: false,
      requestedMethod: 'rag',
      defaulted,
      methodNote: `RAG generation failed — ran pair-wise local rules instead.${llmError ? ` (${llmError})` : ''}`,
      fallbackMode: 'heuristic-fallback',
      fallbackError: llmError,
    });
  }

  const resultsByTarget = new Map();
  for (const s of settled) {
    if (s.status !== 'fulfilled') continue;
    for (const [target, conflicts] of s.value) resultsByTarget.set(target, conflicts);
  }
  let llmError = null;
  if (failures.length > 0) {
    llmError = String(failures[0].reason?.message || failures[0].reason).slice(0, 200);
    onProgress?.({
      stage: 'classify',
      detail: `${failures.length}/${batches.length} RAG batch(es) failed — unchecked passages get local-rule labels and are marked as such`,
    });
  }

  // Collect model-generated conflicts, deduplicated by unordered passage pair.
  // The same conflict often appears twice because retrieval is symmetric.
  const rank = { direct: 3, inferential: 2, false_positive: 1 };
  const chosen = new Map();
  let modelConflicts = 0;
  for (const query of queries) {
    const conflicts = resultsByTarget.get(query.target);
    if (!conflicts) continue;
    for (const c of conflicts) {
      modelConflicts += 1;
      const key = pairKey(query.target, c.sourceIndex);
      const existing = chosen.get(key);
      if (existing && (rank[existing.label.type] || 0) >= (rank[c.type] || 0)) continue;
      chosen.set(key, {
        key,
        i: query.target,
        j: c.sourceIndex,
        cosine: c.context.cosine,
        sharedSalient: c.context.sharedSalient,
        label: {
          type: c.type,
          subject: c.subject,
          rationale: c.rationale,
          keyPhraseA: c.keyPhraseA,
          keyPhraseB: c.keyPhraseB,
          keyPhraseDropped: c.keyPhraseDropped,
        },
      });
    }
  }

  // Partial failure resilience: a passage the model did not return a result
  // for still gets local labels for the context links that were retrieved for
  // it — never silently dropped, and tagged as local fallback.
  const fallbackPairs = [];
  const seenFallback = new Set();
  for (const query of queries) {
    if (resultsByTarget.has(query.target)) continue;
    for (const ctx of query.contexts) {
      const key = pairKey(query.target, ctx.index);
      if (chosen.has(key) || seenFallback.has(key)) continue;
      seenFallback.add(key);
      fallbackPairs.push({
        key,
        i: query.target,
        j: ctx.index,
        cosine: ctx.cosine,
        sharedSalient: ctx.sharedSalient,
      });
    }
  }
  const fallbackFeatures = new Map();
  for (const p of fallbackPairs) {
    fallbackFeatures.set(p.key, computeFeatures(chunks[p.i].text, chunks[p.j].text, p.cosine));
  }
  const fallbackLabels = classifyPairsHeuristically(fallbackPairs, fallbackFeatures);
  let localFallbackPairs = 0;
  for (const p of fallbackPairs) {
    const label = fallbackLabels.get(p.key);
    if (!label || chosen.has(p.key)) continue;
    chosen.set(p.key, {
      key: p.key,
      i: p.i,
      j: p.j,
      cosine: p.cosine,
      sharedSalient: p.sharedSalient,
      label: {
        ...label,
        localFallback: true,
        rationale: `Local rules — RAG generation returned no result for this passage. ${label.rationale}`,
      },
    });
  }

  const findings = [];
  const falsePositives = [];
  const filtered = [];
  for (const item of chosen.values()) {
    const ca = chunks[item.i];
    const cb = chunks[item.j];
    const features =
      fallbackFeatures.get(item.key) || computeFeatures(ca.text, cb.text, item.cosine);
    if (item.label.localFallback) localFallbackPairs += 1;
    const entry = entryFromLabel({
      id: item.key,
      ca,
      cb,
      features,
      cosine: item.cosine,
      sharedSalient: item.sharedSalient,
      label: item.label,
      llmMode: true,
      trustModel: !item.label.localFallback,
    });
    if (entry.type === 'direct' || entry.type === 'inferential') findings.push(entry);
    else if (entry.type === 'false_positive') falsePositives.push(entry);
    else filtered.push(entry);
  }

  sortPiles(findings, falsePositives, filtered);

  const processedTargets = resultsByTarget.size;
  onProgress?.({
    stage: 'score',
    detail: `Scored ${findings.length + falsePositives.length + filtered.length} generated candidate(s) — ${findings.length} finding(s), ${falsePositives.length} dismissed as false positives${localFallbackPairs ? `, ${localFallbackPairs} local fallback pair(s)` : ''}`,
  });

  return {
    caseId: kase.id,
    caseName: kase.name,
    witness: kase.witness,
    createdAt: new Date().toISOString(),
    docs: kase.docs.map(({ id, name, text }) => ({ id, name, text })),
    method: 'rag',
    mode: 'llm',
    provider: { id: provider.id, label: provider.label, detail: provider.detail },
    findings,
    falsePositives,
    filtered,
    meta: {
      docs: kase.docs.length,
      docNames: kase.docs.map((d) => d.name),
      chunks: chunks.length,
      candidates: uniquePairs.size,
      targets: queries.length,
      contextLinks: totalLinks,
      retrievalTopK: RAG_TOP_K,
      llmBatches: batches.length,
      llmLabeled: processedTargets,
      unlabeled: queries.length - processedTargets,
      modelConflicts,
      localFallbackPairs,
      llmError,
      elapsedMs: Date.now() - started,
      method: 'rag',
      defaultMethod: defaultMethod(kase.docs.length),
      requestedMethod,
      defaulted,
      methodNote: null,
    },
  };
}

/**
 * Orchestrator: choose method (default RAG for > 4 documents), chunk once,
 * then run the pair-wise or RAG pipeline. Progress is reported through
 * `onProgress` so the API can stream it to the UI.
 */
export async function runAnalysis(kase, options = {}) {
  const { complete, onProgress, method = null, provider: providerOverride = null } = options;
  const started = Date.now();
  const provider = providerOverride || (await activeProvider());
  const useLLM = provider.id !== 'heuristic' && Boolean(complete);
  const auto = method == null || method === '' || method === 'auto';
  const requestedMethod = resolveMethod(method, kase.docs.length);
  const defaulted = auto;
  const methodLabel = requestedMethod === 'rag' ? 'RAG' : 'Pair-wise';
  onProgress?.({
    stage: 'chunk',
    detail: `${useLLM ? `Provider: ${provider.label} (${provider.detail})` : 'No LLM configured — heuristic-only mode'} · method: ${methodLabel}`,
  });

  // 1. Chunk all transcripts into passages (shared by both methods).
  const chunks = chunkCase(kase);
  if (!chunks.length) throw new Error('No readable passages found in the uploaded transcripts.');
  onProgress?.({ stage: 'chunk', detail: `Chunked ${kase.docs.length} transcripts into ${chunks.length} passages` });

  if (requestedMethod === 'rag' && !useLLM) {
    const methodNote = 'RAG needs an LLM provider — ran pair-wise local rules instead.';
    onProgress?.({ stage: 'classify', detail: methodNote });
    return runPairwise({
      kase,
      chunks,
      started,
      provider,
      complete: null,
      onProgress,
      useLLM: false,
      requestedMethod,
      defaulted,
      methodNote,
    });
  }

  if (requestedMethod === 'rag') {
    return runRag({ kase, chunks, started, provider, complete, onProgress, requestedMethod, defaulted });
  }

  return runPairwise({
    kase,
    chunks,
    started,
    provider,
    complete,
    onProgress,
    useLLM,
    requestedMethod,
    defaulted,
    methodNote: null,
  });
}
