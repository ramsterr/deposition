/**
 * CLI runner: push a testcase directory through the running server and print
 * the findings as text (same pipeline the UI uses, no shortcuts).
 *
 *   node scripts/run-case.mjs data/testcases/delgado-v-meridian [http://localhost:3000] [pairwise|rag]
 */
import { readdir, readFile } from 'node:fs/promises';

const dir = process.argv[2];
const base = (process.argv[3] || 'http://localhost:3001').replace(/\/$/, '');
const method = process.argv[4];
if (!dir) {
  console.error('usage: node scripts/run-case.mjs <caseDir> [baseUrl] [pairwise|rag]');
  process.exit(1);
}

const files = (await readdir(dir)).filter((f) => f.endsWith('.txt')).sort();
const fd = new FormData();
fd.append('name', dir.split('/').pop());
fd.append('witness', '');
fd.append('docsJson', '[]');
for (const f of files) {
  fd.append('files', new Blob([await readFile(`${dir}/${f}`, 'utf8')], { type: 'text/plain' }), f);
}

const created = await (await fetch(`${base}/api/cases`, { method: 'POST', body: fd })).json();
if (!created?.id) {
  console.error('case creation failed:', created);
  process.exit(1);
}
console.log(`case ${created.id} — ${files.join(', ')}`);

const res = await fetch(`${base}/api/cases/${created.id}/analyze`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(method ? { method } : {}),
});
const lines = (await res.text())
  .trim()
  .split('\n')
  .map((l) => {
    try {
      return JSON.parse(l);
    } catch {
      return null;
    }
  })
  .filter(Boolean);

const done = lines.find((l) => l.type === 'done');
if (!done) {
  console.error('no done event. last lines:', lines.slice(-2));
  process.exit(1);
}

const r = done.result;
const cut = (s) => s.replace(/\s+/g, ' ').slice(0, 110);
console.log(
  `method=${r.meta.method || r.method} mode=${r.mode} provider=${r.provider?.label || '-'} elapsed=${(r.meta.elapsedMs / 1000).toFixed(1)}s ` +
  `docs=${r.meta.docs} chunks=${r.meta.chunks} candidates=${r.meta.candidates} ` +
  (r.meta.targets != null ? `targets=${r.meta.targets} contextLinks=${r.meta.contextLinks} ` : '') +
  `llmLabeled=${r.meta.llmLabeled} unlabeled=${r.meta.unlabeled}` +
  (r.meta.methodNote ? ` methodNote="${r.meta.methodNote}"` : '') +
  (r.meta.llmError ? ` llmError="${r.meta.llmError}"` : '')
);
console.log(`\nFINDINGS (${r.findings.length}):`);
for (const f of r.findings) {
  console.log(
    `  [${f.type.toUpperCase()}] conf=${f.confidence} ${f.subject || ''}\n` +
    `    ${f.passageA.docName} ${f.passageA.ref}: "${cut(f.passageA.text)}"\n` +
    `    ${f.passageB.docName} ${f.passageB.ref}: "${cut(f.passageB.text)}"`
  );
}
const printPile = (title, entries) => {
  console.log(`\n${title} (${entries.length}):`);
  for (const d of entries) {
    const rules = (d.guardrails || []).map((g) => g.rule).join(', ') || '-';
    console.log(
      `  [${rules}] ${d.passageA.docName} ${d.passageA.ref} "${cut(d.passageA.text)}"  <>  ` +
      `${d.passageB.docName} ${d.passageB.ref} "${cut(d.passageB.text)}"`
    );
  }
};
printPile('DISMISSED AS FALSE POSITIVES', r.falsePositives || []);
printPile('FILTERED — CONSISTENT (no contradiction)', r.filtered || []);
