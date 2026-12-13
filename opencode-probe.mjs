/**
 * Probe OpenCode gateway endpoints for the model catalogs — Zen vs Go.
 * Prints only HTTP status and model ids; never the key.
 */
import 'dotenv/config';

const key = process.env.OPENCODE_API_KEY;
if (!key) {
  console.log('no OPENCODE_API_KEY in env');
  process.exit(1);
}

const bases = [
  'https://opencode.ai/zen/v1',
  'https://opencode.ai/go/v1',
  'https://opencode.ai/zen/go/v1',
  'https://opencode.ai/v1',
  'https://api.opencode.ai/v1',
  'https://opencode.ai/api/v1',
  'https://opencode.ai/zen/v1/go',
];

for (const base of bases) {
  try {
    const res = await fetch(`${base}/models`, {
      headers: { authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(8000),
    });
    const text = await res.text();
    let ids = [];
    try {
      const d = JSON.parse(text);
      ids = (Array.isArray(d?.data) ? d.data : Array.isArray(d) ? d : []).map((m) => m.id || m);
    } catch {
      /* non-JSON */
    }
    console.log(`${base} -> ${res.status} models=${ids.length}${ids.length ? ' :: ' + ids.slice(0, 10).join(', ') : ' :: ' + text.slice(0, 140).replace(/\s+/g, ' ')}`);
  } catch (err) {
    console.log(`${base} -> error: ${err.message}`);
  }
}
