/**
 * Bench harness: run one case end-to-end with the real provider and record
 * wall-clock time plus token usage captured from provider responses.
 * Usage: node tools/bench.mjs <caseDir> <label> [pairwise|rag]
 * Writes a summary JSON to logs/bench-<label>.json (logs/ is gitignored).
 */
import 'dotenv/config';
import { readFileSync, writeFileSync, readdirSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const caseDir = process.argv[2];
const label = process.argv[3] || 'run';
const method = process.argv[4] || null;
if (!caseDir) {
  console.error('usage: node tools/bench.mjs <caseDir> <label> [pairwise|rag]');
  process.exit(1);
}

const usage = {
  requests: 0,
  failed: 0,
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
  perCall: [],
};

const realFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = async (url, options = {}) => {
  const urlStr = String(url);
  const chat = urlStr.includes('/chat/completions') || urlStr.includes('/v1/messages');
  const started = Date.now();
  const res = await realFetch(url, options);
  if (!chat) return res;
  let text = '';
  try {
    text = await res.clone().text();
  } catch {}
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {}
  const u = data?.usage || {};
  const prompt = u.prompt_tokens ?? u.input_tokens ?? 0;
  const completion = u.completion_tokens ?? u.output_tokens ?? 0;
  let req = {};
  try {
    req = JSON.parse(options.body || '{}');
  } catch {}
  if (res.ok) usage.requests += 1;
  else usage.failed += 1;
  usage.promptTokens += prompt;
  usage.completionTokens += completion;
  usage.totalTokens += u.total_tokens ?? prompt + completion;
  usage.perCall.push({
    ms: Date.now() - started,
    ok: res.ok,
    status: res.status,
    model: req.model ?? null,
    max_tokens: req.max_tokens ?? null,
    promptTokens: prompt,
    completionTokens: completion,
    detail: res.ok ? undefined : text.slice(0, 200),
  });
  return res;
};

const { runAnalysis } = await import('../server/pipeline/index.js');
const { completeWithRetry, activeProvider } = await import('../server/llm.js');

const provider = await activeProvider();
if (provider.id === 'heuristic') throw new Error('No LLM provider configured; bench needs one.');

const files = readdirSync(caseDir)
  .filter((f) => /\.(txt|md)$/i.test(f) && !/^readme\.md$/i.test(f))
  .sort();
const docs = files.map((f, i) => ({
  id: `d${i + 1}`,
  name: f,
  text: readFileSync(path.join(caseDir, f), 'utf8'),
}));
const kase = {
  id: `bench-${label}`,
  name: path.basename(caseDir),
  witness: 'Bench witness',
  docs,
};

const progress = [];
const started = Date.now();
const result = await runAnalysis(kase, {
  complete: completeWithRetry,
  method: method || undefined,
  onProgress: (p) => progress.push(`${p.stage}: ${p.detail}`),
});
const wallMs = Date.now() - started;

const squeeze = (arr) =>
  arr.map((e) => ({ id: e.id, type: e.type, confidence: e.confidence, subject: e.subject }));

const summary = {
  label,
  at: new Date().toISOString(),
  case: path.basename(caseDir),
  provider: { id: provider.id, detail: provider.detail },
  wallMs,
  elapsedMs: result.meta.elapsedMs,
  mode: result.mode,
  method: result.meta.method || result.method,
  meta: result.meta,
  usage,
  counts: {
    findings: result.findings.length,
    falsePositives: result.falsePositives.length,
    filtered: result.filtered.length,
  },
  findings: squeeze(result.findings),
  falsePositives: squeeze(result.falsePositives),
  filtered: squeeze(result.filtered),
  progress,
};

mkdirSync('logs', { recursive: true });
const outFile = path.join('logs', `bench-${label}.json`);
writeFileSync(outFile, JSON.stringify(summary, null, 2));

const callMs = usage.perCall.map((c) => c.ms).filter((n) => Number.isFinite(n));
console.log(
  JSON.stringify(
    {
      label,
      provider: provider.detail,
      mode: result.mode,
      method: result.meta.method || result.method,
      wallMs,
      elapsedMs: result.meta.elapsedMs,
      pairs: result.meta.candidates,
      targets: result.meta.targets ?? null,
      contextLinks: result.meta.contextLinks ?? null,
      chunks: result.meta.chunks,
      llmLabeled: result.meta.llmLabeled,
      unlabeled: result.meta.unlabeled,
      llmError: result.meta.llmError,
      methodNote: result.meta.methodNote || null,
      findings: result.findings.length,
      falsePositives: result.falsePositives.length,
      filtered: result.filtered.length,
      calls: usage.requests,
      failedCalls: usage.failed,
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      totalTokens: usage.totalTokens,
      callMs: callMs.length
        ? {
            min: Math.min(...callMs),
            max: Math.max(...callMs),
            avg: Math.round(callMs.reduce((a, b) => a + b, 0) / callMs.length),
          }
        : null,
      out: outFile,
    },
    null,
    2
  )
);
