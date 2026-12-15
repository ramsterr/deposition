export async function getProvider() {
  try {
    const res = await fetch('/api/provider');
    if (!res.ok) throw new Error('provider status unavailable');
    return res.json();
  } catch {
    return {
      active: { id: 'unknown', label: 'Provider status unavailable', configured: false, detail: '' },
      available: [],
    };
  }
}

/** Switch the active LLM provider at runtime (validated server-side). */
export async function setProvider(body) {
  const res = await fetch('/api/provider', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Could not update the provider.');
  return data;
}

/** Model ids available through the configured OpenCode key. */
export async function listModels() {
  const res = await fetch('/api/provider/models');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Model list unavailable.');
  return data.models || [];
}

/** Summaries of every analysis session kept on this server, newest first. */
export async function listRuns() {
  const res = await fetch('/api/runs');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Could not load past sessions.');
  return { count: data.count || 0, runs: data.runs || [] };
}

/** Full archived record — findings, dismissed piles, and source documents. */
export async function getRun(id) {
  const res = await fetch(`/api/runs/${encodeURIComponent(id)}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Could not open that session.');
  return data;
}

export async function loadDemo() {
  const res = await fetch('/api/demo', { method: 'POST' });
  if (!res.ok) throw new Error('Could not load the demo case.');
  return res.json();
}

export async function createCase({ name, witness, pastedDocs, files }) {
  const fd = new FormData();
  fd.append('name', name);
  fd.append('witness', witness);
  fd.append('docsJson', JSON.stringify(pastedDocs));
  for (const f of files) fd.append('files', f);
  const res = await fetch('/api/cases', { method: 'POST', body: fd });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Could not create the case.');
  return data;
}

/** Read the NDJSON analysis stream, invoking onEvent per parsed line. */
export async function analyzeCase(caseId, method, onEvent) {
  if (typeof method === 'function') {
    onEvent = method;
    method = null;
  }
  const res = await fetch(`/api/cases/${caseId}/analyze`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(method ? { method } : {}),
  });
  if (!res.ok || !res.body) throw new Error('The analysis request failed to start.');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        continue; // partial line — never swallow handler errors
      }
      onEvent(ev);
    }
  }
}
