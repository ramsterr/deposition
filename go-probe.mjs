/** Probe cheap OpenCode Go models for availability. Prints status only. */
import 'dotenv/config';
import { randomUUID } from 'node:crypto';

const key = process.env.OPENCODE_API_KEY;
const session = randomUUID();
const models = [
  'deepseek-v4.1-flash',
  'deepseek-v4-pro',
  'glm-5.3-flash',
  'qwen3.8-flash',
  'mimo-v2.6-flash',
  'kimi-k3',
  'gpt-5.6-luna',
  'minimax-m3',
];
for (const model of models) {
  try {
    const res = await fetch('https://opencode.ai/zen/go/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${key}`,
        'x-opencode-session': session,
      },
      body: JSON.stringify({ model, max_tokens: 12, messages: [{ role: 'user', content: 'Reply with OK only.' }] }),
      signal: AbortSignal.timeout(60000),
    });
    const text = await res.text();
    console.log(`${model} -> ${res.status} :: ${text.slice(0, 130).replace(/\s+/g, ' ')}`);
  } catch (err) {
    console.log(`${model} -> error: ${err.message}`);
  }
}
