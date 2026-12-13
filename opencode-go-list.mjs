/** Print the full OpenCode Go catalog (zen/go/v1) — model ids only, no key. */
import 'dotenv/config';

const key = process.env.OPENCODE_API_KEY;
if (!key) {
  console.log('no OPENCODE_API_KEY in env');
  process.exit(1);
}

const res = await fetch('https://opencode.ai/zen/go/v1/models', {
  headers: { authorization: `Bearer ${key}` },
  signal: AbortSignal.timeout(10000),
});
console.log(`HTTP ${res.status}`);
const data = await res.json();
const ids = (Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [])
  .map((m) => (typeof m === 'string' ? m : m.id))
  .filter(Boolean)
  .sort();
for (const id of ids) console.log(id);
console.log(`\n${ids.length} models; minimax entries: ${ids.filter((i) => /minimax/i.test(i)).join(', ') || '(none)'}`);
