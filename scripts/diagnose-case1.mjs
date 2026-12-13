/**
 * Deterministic diagnosis of the Delgado case (no LLM calls, no network).
 *
 * Question: the user's UI run reported 0 findings for Case 1 while ground
 * truth expects A1 (direct) + A2 (inferential). Checks, in order:
 *   1. Are the planted passages chunked at all?
 *   2. Does retrieval ever pair the planted passages with each other?
 *      (If not, the LLM never even sees the conflict — a recall bug.)
 *   3. What would heuristic-only mode find? (If their run silently fell
 *      back to heuristics, that alone could explain 0 findings.)
 */
import { readFile } from 'node:fs/promises';
import { chunkDocument } from '../server/pipeline/chunker.js';
import { findCandidatePairs } from '../server/pipeline/retrieve.js';
import { runAnalysis } from '../server/pipeline/index.js';

const read = (p) => readFile(new URL(p, import.meta.url), 'utf8');

const docs = [
  { id: 'd1', name: 'session-1', text: await read('../data/testcases/delgado-v-meridian/session-1.txt') },
  { id: 'd2', name: 'session-2', text: await read('../data/testcases/delgado-v-meridian/session-2.txt') },
];

const chunks = docs.flatMap((d) => chunkDocument(d));
const { pairs } = findCandidatePairs(chunks);

console.log(
  `chunks: ${chunks.length} (d1=${chunks.filter((c) => c.docId === 'd1').length}, ` +
  `d2=${chunks.filter((c) => c.docId === 'd2').length}) — candidate pairs: ${pairs.length}\n`
);

const plants = [
  ['A1a', /never been inside that warehouse/],
  ['A1b', /fifty deliveries|back of my hand/],
  ['A2a', /ten minutes total/],
  ['A2b', /waited over an hour/],
  ['A3a', /around 9, a little before/],
  ['A3b', /9:02/],
  ['A4a', /water tracked in near the bay doors/],
  ['A4b', /Water tracked in by the forklift crews/],
];

const idx = {};
for (const [tag, re] of plants) {
  const i = chunks.findIndex((c) => re.test(c.text));
  idx[tag] = i;
  const ref = i >= 0 ? chunks[i].ref : 'NOT FOUND';
  const text = i >= 0 ? chunks[i].text.replace(/\s+/g, ' ').slice(0, 70) : '';
  console.log(`  ${tag}: chunk#${i} [${ref}] :: ${text}`);
}

const paired = (a, b) =>
  pairs.some((p) => (p.i === a && p.j === b) || (p.i === b && p.j === a));

console.log('');
const checks = [
  ['A1a', 'A1b', 'A1 direct conflict'],
  ['A2a', 'A2b', 'A2 inferential conflict'],
  ['A3a', 'A3b', 'A3 rounding false positive'],
  ['A4a', 'A4b', 'A4 consistent detail'],
];
for (const [a, b, label] of checks) {
  console.log(`  ${label}: ${paired(idx[a], idx[b]) ? 'RETRIEVED as a pair' : 'NOT paired'}`);
}

console.log('\nWhich partners did A1a / A2a actually get?');
for (const tag of ['A1a', 'A2a']) {
  const i = idx[tag];
  for (const p of pairs.filter((p) => p.i === i || p.j === i)) {
    const other = p.i === i ? p.j : p.i;
    console.log(
      `  ${tag} <-> chunk#${other} [${chunks[other].docId} ${chunks[other].ref}] ` +
      `cos=${p.cosine.toFixed(3)} combined=${p.combined.toFixed(3)} :: ` +
      chunks[other].text.replace(/\s+/g, ' ').slice(0, 90)
    );
  }
}

console.log('\nHeuristic-only mode on the same case:');
const forced = { complete: async () => { throw new Error('forced heuristic'); }, onProgress: () => {} };
try {
  const r = await runAnalysis({ name: 'Delgado', witness: 'Raymond Delgado', docs }, forced);
  const dismissed = (r.falsePositives?.length ?? 0) + (r.filtered?.length ?? 0);
  console.log(`  mode=${r.mode} — ${r.findings.length} findings, ${dismissed} dismissed`);
  for (const f of r.findings) {
    console.log(`    [${f.type}] conf=${f.confidence} :: ${f.passageA.text.replace(/\s+/g, ' ').slice(0, 60)} <> ${f.passageB.text.replace(/\s+/g, ' ').slice(0, 60)}`);
  }
} catch (err) {
  console.log(`  heuristic run failed: ${err.message}`);
}
