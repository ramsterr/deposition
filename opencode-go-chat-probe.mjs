/** Probe the Go gateway chat endpoint with a few models. Prints status only. */
import 'dotenv/config';
import { randomUUID } from 'node:crypto';

const key = process.env.OPENCODE_API_KEY;
const session = randomUUID();
for (const model of ['minimax-m3.1-flash', 'iceman-contributor-free', 'muse-ember-1.1-free', 'subq-savant-1.4-free']) {
  try {
    const res = await fetch('https://opencode.ai/zen/go/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${key}`,
        'x-opencode-session': session,
      },
      body: JSON.stringify({ model, max_tokens: 8, messages: [{ role: 'user', content: 'Say OK' }] }),
      signal: AbortSignal.timeout(60000),
    });
    const text = await res.text();
    console.log(`${model} -> ${res.status} :: ${text.slice(0, 180).replace(/\s+/g, ' ')}`);
  } catch (err) {
    console.log(`${model} -> error: ${err.message}`);
  }
}
