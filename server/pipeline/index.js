import { chunkCase } from './chunker.js';
import { findCandidatePairs } from './retrieve.js';
import {
  classifyPairsWithLLM,
  classifyPairsHeuristically,
  batchPairs,
} from './classify.js';
import { computeFeatures, scoreFinding, applyGuardrails } from './score.js';
import { activeProvider } from '../llm.js';

const BATCH_CONCURRENCY = 8;
/** Below this size a failed batch is not split further — its pairs get local-rule labels. */
const SPLIT_FLOOR = 2;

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

/**
 * Orchestrator: chunk → retrieve candidate pairs → LLM classification
 * (categorical only) → local scoring + guardrails → findings/dismissed split.
 * LLM batches run in parallel (bounded) to keep latency low; an LLM outage
 * degrades to heuristic classification instead of dead-ending.
 * Progress is reported through `onProgress` so the API can stream it to the UI.
 */
export async function runAnalysis(kase, { complete, onProgress }) {
  const started = Date.now();
  const provider = await activeProvider();
  const useLLM = provider.id !== 'heuristic' && Boolean(complete);
  onProgress?.({
    stage: 'chunk',
    detail: useLLM ? `Provider: ${provider.label} (${provider.detail})` : 'No LLM configured — heuristic-only mode',
  });

  // 1. Chunk all transcripts into passages.
  const chunks = chunkCase(kase);
  if (!chunks.length) throw new Error('No readable passages found in the uploaded transcripts.');
  onProgress?.({ stage: 'chunk', detail: `Chunked ${kase.docs.length} transcripts into ${chunks.length} passages` });

  // 2. Retrieval: cross-transcript candidate pairs (RAG's retrieval step).
  const { pairs, index } = findCandidatePairs(chunks, (detail) =>
    onProgress?.({ stage: 'retrieve', detail })
  );
  if (!pairs.length) {
    throw new Error('No comparable passages found across transcripts. Are all documents from the same witness/case?');
  }

  // 3. Local features for every candidate pair first — the same features drive
  //    both the heuristic fallback and the final confidence score.
  const featuresByKey = new Map();
  for (const pair of pairs) {
    const ca = chunks[pair.i];
    const cb = chunks[pair.j];
    featuresByKey.set(pair.key, computeFeatures(ca.text, cb.text, pair.cosine));
  }
  onProgress?.({ stage: 'retrieve', detail: `Scored ${pairs.length} candidate pairs on local features` });

  // 4. Classification: LLM if available, heuristic otherwise.
  let labels = new Map();
  let mode = 'heuristic';
  let llmError = null;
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
    const classifyResilient = async (list) => {
      if (!list.length) return new Map();
      let got = new Map();
      let failure = null;
      try {
        got = await classifyPairsWithLLM(list, passagesFor(list), complete);
      } catch (err) {
        failure = err;
      }
      if (got.size === 0) {
        if (list.length <= SPLIT_FLOOR) {
          if (failure) throw failure;
          return got;
        }
        const mid = Math.ceil(list.length / 2);
        const out = new Map();
        let lastErr = failure;
        for (const part of [list.slice(0, mid), list.slice(mid)]) {
          try {
            for (const [k, v] of await classifyResilient(part)) out.set(k, v);
          } catch (partErr) {
            lastErr = partErr;
          }
        }
        if (!out.size && lastErr) throw lastErr;
        return out;
      }
      const missing = list.filter((p) => !got.has(p.key));
      if (!missing.length || missing.length >= list.length) return got;
      const mid = Math.ceil(missing.length / 2);
      for (const part of [missing.slice(0, mid), missing.slice(mid)]) {
        try {
          for (const [k, v] of await classifyResilient(part)) got.set(k, v);
        } catch {
          /* leftover pairs stay unlabeled and get local-rule labels below */
        }
      }
      return got;
    };
    const settled = await pool(
      batches.map((batch) => async () => {
        const got = await classifyResilient(batch);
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

  // 5. Score + guardrails for every labeled pair. Three piles:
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

    // Model-first: a label from the model decides the pile; local rules only
    // annotate it. Heuristic-filled labels keep local arbitration.
    const { type, guardrails } = applyGuardrails(label.type, features, ca, cb, { trustModel: !label.localFallback });
    const { confidence, breakdown } = scoreFinding(type, features, mode === 'llm' ? label.type : null);

    const entry = {
      id: pair.key,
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
        cosine: pair.cosine,
        sharedSalient: pair.sharedSalient,
      },
    };

    if (type === 'direct' || type === 'inferential') findings.push(entry);
    else if (type === 'false_positive') falsePositives.push(entry);
    else filtered.push(entry);
  }

  findings.sort((a, b) => b.confidence - a.confidence);
  falsePositives.sort((a, b) => b.confidence - a.confidence);
  filtered.sort((a, b) => b.confidence - a.confidence);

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
    },
  };
}
