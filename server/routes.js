import { Router } from 'express';
import multer from 'multer';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createCase, getCase, saveResult } from './store.js';
import { demoCase } from './demo.js';
import { logRun, readRuns } from './runlog.js';
import {
  listProviders,
  activeProvider,
  completeWithRetry,
  setRuntimeProvider,
  fetchOpenCodeModels,
  testAnthropicKey,
  detectClaudeCli,
} from './llm.js';
import { runAnalysis, resolveMethod } from './pipeline/index.js';

const require = createRequire(import.meta.url);
const router = Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 12 },
});

const ALLOWED_EXT = new Set(['.txt', '.md', '.pdf']);

async function extractText(file) {
  const ext = path.extname(file.originalname || '').toLowerCase();
  if (!ALLOWED_EXT.has(ext)) {
    throw new Error(`"${file.originalname}": unsupported file type ${ext || '(none)'}. Upload .txt, .md or .pdf.`);
  }
  if (ext === '.pdf') {
    try {
      const pdfParse = require('pdf-parse');
      const parsed = await pdfParse(file.buffer);
      return parsed.text;
    } catch (err) {
      throw new Error(`Could not read "${file.originalname}" as a PDF. Try pasting the text instead. (${String(err.message || err).split('\n')[0]})`);
    }
  }
  return file.buffer.toString('utf8');
}

router.get('/health', (req, res) => res.json({ ok: true }));

router.get('/provider', async (req, res) => {
  res.json({ active: await activeProvider(), available: await listProviders() });
});

/** Model list for the configured OpenCode key (also the cheapest key check). */
router.get('/provider/models', async (req, res) => {
  try {
    res.json({ models: await fetchOpenCodeModels() });
  } catch (err) {
    res.status(400).json({ error: err.message || 'Could not fetch the model list.' });
  }
});

/**
 * Set the active provider at runtime — no restart. Keys are validated before
 * they are stored; stored keys live in server memory only.
 */
router.post('/provider', async (req, res) => {
  const { id, apiKey, model, gateway } = req.body || {};
  try {
    if (id === 'opencode') {
      if (!(apiKey || process.env.OPENCODE_API_KEY)) {
        return res.status(400).json({ error: 'Paste an OpenCode API key first (or set OPENCODE_API_KEY in .env).' });
      }
      if (apiKey) await fetchOpenCodeModels(apiKey); // 401/403 surfaces here
      setRuntimeProvider({ id, apiKey, model, gateway });
    } else if (id === 'anthropic') {
      if (!(apiKey || process.env.ANTHROPIC_API_KEY)) {
        return res.status(400).json({ error: 'Paste an Anthropic API key first (or set ANTHROPIC_API_KEY in .env).' });
      }
      if (apiKey) await testAnthropicKey(apiKey, model);
      setRuntimeProvider({ id, apiKey, model });
    } else if (id === 'claude-code') {
      if (!(await detectClaudeCli())) {
        return res.status(400).json({ error: 'The `claude` CLI was not found or is not logged in. Install it, run `claude` once to log in, then try again.' });
      }
      setRuntimeProvider({ id, model });
    } else if (id === 'heuristic') {
      setRuntimeProvider({ id });
    } else {
      return res.status(400).json({ error: `Unknown provider "${id}".` });
    }
    res.json({ active: await activeProvider(), available: await listProviders() });
  } catch (err) {
    res.status(400).json({ error: err.message || 'Could not set the provider.' });
  }
});

router.post('/demo', (req, res) => {
  const record = createCase(demoCase());
  res.json(record);
});

router.post('/cases', upload.array('files'), async (req, res) => {
  try {
    const { name, witness, docs: pastedDocs } = req.body.docsJson
      ? (() => {
          const raw = JSON.parse(req.body.docsJson);
          return { name: req.body.name, witness: req.body.witness, docs: raw };
        })()
      : { name: req.body.name, witness: req.body.witness, docs: [] };

    const docs = [];
    for (const d of pastedDocs || []) {
      if (d && String(d.text || '').trim()) {
        docs.push({ name: String(d.name || `Pasted document ${docs.length + 1}`), text: String(d.text) });
      }
    }
    for (const file of req.files || []) {
      const text = await extractText(file);
      if (text.trim()) {
        docs.push({ name: file.originalname.replace(/\.[^.]+$/, ''), text });
      }
    }

    if (docs.length < 2) {
      return res.status(400).json({
        error: 'A case needs at least 2 transcripts from the same witness to compare.',
      });
    }
    res.json(createCase({ name, witness, docs }));
  } catch (err) {
    res.status(400).json({ error: err.message || 'Could not create case.' });
  }
});

/**
 * Streaming analysis: NDJSON progress events, one JSON object per line,
 * terminated by {type:"done"} or {type:"error"}. The frontend reads the
 * stream with fetch + ReadableStream so the lawyer sees live pipeline status.
 */
router.post('/cases/:id/analyze', async (req, res) => {
  const kase = getCase(req.params.id);
  if (!kase) return res.status(404).json({ error: 'Case not found.' });

  let method;
  try {
    // Omitted method defaults to RAG when the case has more than 4 documents.
    method = resolveMethod(req.body?.method, kase.docs.length);
  } catch (err) {
    return res.status(400).json({ error: err.message || 'Unknown analysis method.' });
  }

  res.setHeader('content-type', 'application/x-ndjson');
  res.setHeader('cache-control', 'no-cache');
  res.flushHeaders?.();

  const send = (obj) => res.write(JSON.stringify(obj) + '\n');

  try {
    const result = await runAnalysis(kase, {
      complete: completeWithRetry,
      method,
      onProgress: ({ stage, detail }) => send({ type: 'progress', stage, detail }),
    });
    saveResult(kase.id, result);
    // Persist every run verbatim — results otherwise lived only in the
    // browser's memory. Inspect later via GET /api/runs.
    logRun({ id: kase.id, at: result.createdAt, result }).catch(() => {});
    send({ type: 'done', result });
  } catch (err) {
    send({ type: 'error', message: err.message || 'Analysis failed.' });
  } finally {
    res.end();
  }
});

router.get('/cases/:id', (req, res) => {
  const kase = getCase(req.params.id);
  if (!kase) return res.status(404).json({ error: 'Case not found.' });
  res.json(kase);
});

/** Summaries of every analysis ever run by this server (newest first). */
router.get('/runs', async (req, res) => {
  const runs = await readRuns();
  const summaries = runs
    .slice(-200)
    .reverse()
    .map(({ id, at, result }) => ({
      id,
      at,
      caseName: result.caseName,
      witness: result.witness,
      mode: result.mode,
      method: result.meta?.method || result.method || 'pairwise',
      provider: result.provider?.label || null,
      findings: result.findings?.length || 0,
      falsePositives: result.falsePositives?.length || 0,
      filtered: result.filtered?.length || 0,
      elapsedMs: result.meta?.elapsedMs,
    }));
  res.json({ count: runs.length, runs: summaries });
});

/** Full record (findings + dismissed + quotes) of one logged run. */
router.get('/runs/:id', async (req, res) => {
  const runs = await readRuns();
  const hit = [...runs].reverse().find((r) => r.id === req.params.id);
  if (!hit) return res.status(404).json({ error: 'No logged run with that id.' });
  res.json(hit);
});

export default router;
