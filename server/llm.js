import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

/**
 * LLM provider abstraction.
 *
 * Three interchangeable backends plus a heuristic-only option. Auto-detected
 * at startup, and switchable at runtime from the UI (provider chip → Save, no
 * restart). LLM_PROVIDER can force one at boot.
 *   1. "opencode"    — OpenCode API login (OpenAI-compatible gateway), OPENCODE_API_KEY
 *   2. "anthropic"   — direct Anthropic Messages API, ANTHROPIC_API_KEY
 *   3. "claude-code" — local Claude Code login: shells out to the `claude` CLI,
 *                      which uses the OAuth session from the user's subscription.
 *   4. "heuristic"   — no LLM; the pipeline's local rules classify instead.
 *
 * Every provider exposes the same contract: complete(messages, {system}) -> string.
 * Nothing about confidence ever comes from the LLM — we only ask for categorical
 * labels and rationales; all numeric scores are computed locally in pipeline/score.js.
 */

const CALL_TIMEOUT_MS = 300_000;
const MAX_OUTPUT_TOKENS = 8192;
const FALLBACK_MAX_OUTPUT_TOKENS = 4096;
const OPENCODE_MAX_OUTPUT_TOKENS = 16384;
const OPENCODE_ESCALATED_MAX_OUTPUT_TOKENS = 32768;

function isMaxTokensRejection(status, detail) {
  return status === 400 && /max_tokens|max_output_tokens|max_completion_tokens/i.test(detail);
}

// Stable session id for the OpenCode gateways (Go requires it for routing).
const OPENCODE_SESSION = randomUUID();

const state = { claudeCliAvailable: null, claudeCliCheckedAt: 0 };

export async function detectClaudeCli() {
  const now = Date.now();
  if (state.claudeCliCheckedAt && now - state.claudeCliCheckedAt < 60_000) {
    return state.claudeCliAvailable;
  }
  state.claudeCliCheckedAt = now;
  state.claudeCliAvailable = await new Promise((resolve) => {
    const p = spawn('claude', ['--version'], { stdio: 'ignore' });
    p.on('error', () => resolve(false));
    p.on('close', (code) => resolve(code === 0));
    setTimeout(() => resolve(false), 8_000).unref?.();
  });
  return state.claudeCliAvailable;
}

function env(name) {
  const v = process.env[name];
  return v && v.trim() ? v.trim() : undefined;
}

/**
 * Runtime provider settings, applied from the UI (provider chip → Save) with
 * no restart needed. Keys entered in the browser are held in memory for this
 * server process only — never written to disk, never logged. For persistence,
 * put keys in .env (see .env.example).
 */
const runtime = {
  forcedId: null,
  opencode: { apiKey: null, model: null, base: null },
  anthropic: { apiKey: null, model: null },
  claudeCode: { model: null },
};

export const PROVIDER_IDS = ['opencode', 'anthropic', 'claude-code', 'heuristic'];

export function setRuntimeProvider({ id, apiKey, model, gateway } = {}) {
  if (!PROVIDER_IDS.includes(id)) throw new Error(`Unknown provider "${id}".`);
  runtime.forcedId = id;
  if (id === 'opencode') {
    if (apiKey) runtime.opencode.apiKey = apiKey.trim();
    if (model) runtime.opencode.model = model.trim();
    // Zen and Go are separate catalogs on separate endpoints; the chosen
    // model's gateway decides where its chat calls go.
    if (gateway === 'go') runtime.opencode.base = opencodeGoBase();
    else if (gateway === 'zen') runtime.opencode.base = null;
  } else if (id === 'anthropic') {
    if (apiKey) runtime.anthropic.apiKey = apiKey.trim();
    if (model) runtime.anthropic.model = model.trim();
  } else if (id === 'claude-code' && model) {
    runtime.claudeCode.model = model.trim();
  }
}

const opencodeKey = () => runtime.opencode.apiKey || env('OPENCODE_API_KEY');
const opencodeModel = () => runtime.opencode.model || env('OPENCODE_MODEL') || 'minimax-m3';
const opencodeZenBase = () => (env('OPENCODE_BASE_URL') || 'https://opencode.ai/zen/v1').replace(/\/+$/, '');
// Go is a sibling path, NOT a child of .../v1: https://opencode.ai/zen/go/v1
const opencodeGoBase = () => opencodeZenBase().replace(/\/v1$/, '/go/v1');
const opencodeBase = () => runtime.opencode.base || opencodeZenBase();

// Boot-time Go selection: OPENCODE_GATEWAY=go pairs with OPENCODE_MODEL=<go model>.
if ((env('OPENCODE_GATEWAY') || '').toLowerCase() === 'go') runtime.opencode.base = opencodeGoBase();
const anthropicKey = () => runtime.anthropic.apiKey || env('ANTHROPIC_API_KEY');
const anthropicModel = () => runtime.anthropic.model || env('ANTHROPIC_MODEL') || 'claude-sonnet-4-5';
const claudeCodeModel = () => runtime.claudeCode.model || env('CLAUDE_CODE_MODEL');

const HEURISTIC = {
  id: 'heuristic',
  label: 'Heuristic only',
  detail: 'no LLM — rule-based classification',
  configured: true,
  hint: 'Runs without any model; findings are labeled heuristic mode',
};

export async function listProviders() {
  const cliOk = await detectClaudeCli();
  return [
    {
      id: 'opencode',
      label: 'OpenCode API',
      detail: `${opencodeModel()}${runtime.opencode.base ? ' (go)' : ''}`,
      configured: Boolean(opencodeKey()),
      hint: 'Paste an OpenCode API key — Zen and Go catalogs both included',
    },
    {
      id: 'anthropic',
      label: 'Anthropic API',
      detail: anthropicModel(),
      configured: Boolean(anthropicKey()),
      hint: 'Paste an Anthropic API key',
    },
    {
      id: 'claude-code',
      label: 'Claude Code (local login)',
      detail: claudeCodeModel() || 'subscription default',
      configured: cliOk,
      hint: 'Uses the `claude` CLI login already on this machine',
    },
    HEURISTIC,
  ];
}

export async function activeProvider() {
  const providers = await listProviders();
  const forced = runtime.forcedId || env('LLM_PROVIDER');
  if (forced) {
    const match = providers.find((p) => p.id === forced && p.configured);
    if (match) return match;
  }
  return (
    providers.find((p) => p.configured && p.id !== 'heuristic') ||
    providers.find((p) => p.id === 'heuristic')
  );
}

async function fetchWithTimeout(url, options, timeoutMs = CALL_TIMEOUT_MS) {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(t);
  }
}

async function complete(messages, { system }) {
  const provider = await activeProvider();
  switch (provider.id) {
    case 'opencode':
      return openAiCompatible(messages, { system, provider });
    case 'anthropic':
      return anthropicMessages(messages, { system, provider });
    case 'claude-code':
      return claudeCodeCli(messages, { system });
    default:
      throw new Error('No LLM provider configured. Set OPENCODE_API_KEY, ANTHROPIC_API_KEY, or log in to the claude CLI. (Heuristic-only mode does not call an LLM.)');
  }
}

async function openAiCompatible(messages, { system, provider }) {
  const call = (maxTokens) =>
    fetchWithTimeout(`${opencodeBase()}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${opencodeKey()}`,
        // The Go gateway requires a session id for routing (400 MissingSessionID
        // otherwise). One stable id per server process keeps batches cacheable.
        'x-opencode-session': OPENCODE_SESSION,
      },
      body: JSON.stringify({
        model: opencodeModel(),
        temperature: 0,
        max_tokens: maxTokens,
        messages: [{ role: 'system', content: system }, ...messages],
      }),
    });
  const request = async (maxTokens) => {
    const res = await call(maxTokens);
    if (res.ok) return res.json();
    const detail = await res.text().catch(() => '');
    const err = new Error(`OpenCode API error ${res.status}: ${detail.slice(0, 300)}`);
    err.status = res.status;
    err.detail = detail;
    throw err;
  };

  // Reasoning models spend completion tokens on hidden reasoning_content
  // before emitting the JSON answer. Start with 16k, step down only when a
  // model/gateway explicitly rejects that budget, and escalate once if a
  // reasoning chain still hits the cap.
  let maxTokens = OPENCODE_MAX_OUTPUT_TOKENS;
  let data;
  for (const budget of [OPENCODE_MAX_OUTPUT_TOKENS, MAX_OUTPUT_TOKENS, FALLBACK_MAX_OUTPUT_TOKENS]) {
    try {
      data = await request(budget);
      maxTokens = budget;
      break;
    } catch (err) {
      if (isMaxTokensRejection(err.status, err.detail) && budget !== FALLBACK_MAX_OUTPUT_TOKENS) continue;
      throw new Error(err.message);
    }
  }
  let choice = data.choices?.[0];
  if (choice?.finish_reason === 'length' && maxTokens < OPENCODE_ESCALATED_MAX_OUTPUT_TOKENS) {
    try {
      data = await request(OPENCODE_ESCALATED_MAX_OUTPUT_TOKENS);
      maxTokens = OPENCODE_ESCALATED_MAX_OUTPUT_TOKENS;
      choice = data.choices?.[0];
    } catch {
      // Larger budget unavailable; fall through so the batch splitter can
      // handle the truncation instead of losing the original error.
    }
  }
  const text = choice?.message?.content;
  const rendered =
    typeof text === 'string' ? text : Array.isArray(text) ? text.map((b) => b.text || '').join('') : '';
  if (choice?.finish_reason === 'length' || !rendered) {
    const truncated = choice?.finish_reason === 'length';
    const err = new Error(
      truncated ? 'OpenCode API hit the output-token limit before returning a complete response' : 'OpenCode API returned an empty completion'
    );
    if (truncated) err.code = 'LLM_TRUNCATED';
    throw err;
  }
  return rendered;
}

async function anthropicMessages(messages, { system, provider }) {
  const call = (maxTokens) =>
    fetchWithTimeout('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': anthropicKey(),
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: anthropicModel(),
        temperature: 0,
        max_tokens: maxTokens,
        system,
        messages,
      }),
    });
  let res = await call(MAX_OUTPUT_TOKENS);
  if (!res.ok) {
    const detail = await res.text();
    if (isMaxTokensRejection(res.status, detail)) {
      res = await call(FALLBACK_MAX_OUTPUT_TOKENS);
      if (!res.ok) throw new Error(`Anthropic API error ${res.status}: ${(await res.text()).slice(0, 300)}`);
    } else {
      throw new Error(`Anthropic API error ${res.status}: ${detail.slice(0, 300)}`);
    }
  }
  const data = await res.json();
  const text = (data.content || []).map((b) => (b.type === 'text' ? b.text : '')).join('');
  if (!text) {
    const truncated = data.stop_reason === 'max_tokens';
    const err = new Error(
      truncated ? 'Anthropic API hit the output-token limit before returning text' : 'Anthropic API returned an empty completion'
    );
    if (truncated) err.code = 'LLM_TRUNCATED';
    throw err;
  }
  return text;
}

function claudeCodeCli(messages, { system }) {
  const model = claudeCodeModel();
  const prompt = `${system}\n\n${messages
    .map((m) => (m.role === 'user' ? m.content : `Assistant note: ${m.content}`))
    .join('\n\n')}`;

  return new Promise((resolve, reject) => {
    const args = ['-p', '--output-format', 'json'];
    if (model) args.push('--model', model);
    const proc = spawn('claude', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error('claude CLI timed out'));
    }, CALL_TIMEOUT_MS);

    proc.stdout.on('data', (d) => (out += d));
    proc.stderr.on('data', (d) => (err += d));
    proc.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(`Could not run the claude CLI: ${e.message}. Run \`claude\` once to log in.`));
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      try {
        const parsed = JSON.parse(out);
        if (parsed.result) return resolve(parsed.result);
        reject(new Error(`claude CLI error: ${(parsed.error || err).slice ? String(parsed.error || err).slice(0, 300) : 'unknown'}`));
      } catch {
        reject(new Error(`claude CLI exited ${code}: ${(err || out).slice(0, 300)}`));
      }
    });
    proc.stdin.write(prompt);
    proc.stdin.end();
  });
}

/**
 * Fetch the OpenCode model catalogs — Zen and Go are DIFFERENT gateways with
 * different model sets (zen/v1 vs zen/go/v1). Both are merged so every model
 * is selectable; each entry remembers which gateway(s) serve it.
 * Doubles as key validation before a key is stored (401/403 surfaces).
 */
export async function fetchOpenCodeModels(apiKey) {
  const key = apiKey || opencodeKey();
  if (!key) throw new Error('No OpenCode API key configured.');
  const fetchCatalog = async (base, label) => {
    const res = await fetchWithTimeout(
      `${base}/models`,
      { headers: { authorization: `Bearer ${key}` } },
      20_000
    );
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`OpenCode ${label} catalog failed (HTTP ${res.status}). ${String(detail).slice(0, 140)}`);
    }
    const data = await res.json();
    return (Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [])
      .map((m) => (typeof m === 'string' ? m : m.id))
      .filter(Boolean);
  };

  const [zen, go] = await Promise.allSettled([
    fetchCatalog(opencodeZenBase(), 'Zen'),
    fetchCatalog(opencodeGoBase(), 'Go'),
  ]);
  if (zen.status === 'rejected' && go.status === 'rejected') throw zen.reason;

  const merged = new Map();
  for (const [gateway, result] of [
    ['zen', zen],
    ['go', go],
  ]) {
    if (result.status !== 'fulfilled') continue;
    for (const id of result.value) {
      const entry = merged.get(id) || { id, gateways: [] };
      entry.gateways.push(gateway);
      merged.set(id, entry);
    }
  }
  return [...merged.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** Cheap end-to-end check that an Anthropic key can complete a request. */
export async function testAnthropicKey(apiKey, model) {
  const res = await fetchWithTimeout(
    'https://api.anthropic.com/v1/messages',
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey || anthropicKey(),
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: model || anthropicModel(),
        max_tokens: 8,
        messages: [{ role: 'user', content: 'Reply with the single word: ok' }],
      }),
    },
    30_000
  );
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`Anthropic rejected the key (HTTP ${res.status}). ${String(detail).slice(0, 140)}`);
  }
  return true;
}

/** One retry on transient failures, then give up with a clear message. */
export async function completeWithRetry(messages, opts) {
  try {
    return await complete(messages, opts);
  } catch (err) {
    if (err?.code === 'LLM_TRUNCATED') throw err;
    if (/timeout|aborted|429|5\d\d|empty completion/i.test(String(err.message))) {
      await new Promise((r) => setTimeout(r, 1500));
      return complete(messages, opts);
    }
    throw err;
  }
}
