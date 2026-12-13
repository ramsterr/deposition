/** Retrieval diagnosis: are the planted inferential conflicts even candidate pairs? */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chunkCase } from '../server/pipeline/chunker.js';
import { findCandidatePairs } from '../server/pipeline/retrieve.js';

const root = fileURLToPath(new URL('..', import.meta.url));

const cases = [
  {
    dir: join(root, 'data/testcases/delgado-v-meridian'),
    checks: [
      { label: 'A1 warehouse visits', a: /never been inside/i, b: /fifty times|at least fifty|how many times had you delivered/i },
      { label: 'A2 duration', a: /ten minutes/i, b: /over an hour|hour in their break room/i },
    ],
  },
  {
    dir: join(root, 'data/testcases/in-re-corvid'),
    checks: [
      { label: 'B1 authorization', a: /never signed|absolutely not/i, b: /your signature/i },
      { label: 'B2 lunch', a: /working lunch|at my desk|lunch/i, b: /boulevard|twelve thirty|12:30/i },
    ],
  },
];

const pairKey = (i, j) => (i < j ? `${i}|${j}` : `${j}|${i}`);

for (const c of cases) {
  const files = readdirSync(c.dir).filter((f) => f.endsWith('.txt')).sort();
  const docs = files.map((f, i) => ({ id: `d${i + 1}`, name: f, text: readFileSync(join(c.dir, f), 'utf8') }));
  const chunks = chunkCase({ docs });
  const { pairs } = findCandidatePairs(chunks);
  const set = new Set(pairs.map((p) => pairKey(p.i, p.j)));
  console.log(`\n[${c.dir}] docs=${docs.length} chunks=${chunks.length} pairs=${pairs.length}`);
  for (const chk of c.checks) {
    const as = chunks.map((ch, i) => ({ ch, i })).filter((x) => chk.a.test(x.ch.text));
    const bs = chunks.map((ch, i) => ({ ch, i })).filter((x) => chk.b.test(x.ch.text));
    console.log(`  ${chk.label}: A-side ${as.length}, B-side ${bs.length}`);
    let paired = 0;
    for (const x of as) {
      for (const y of bs) {
        if (x.ch.docId === y.ch.docId) continue;
        if (set.has(pairKey(x.i, y.i))) {
          paired += 1;
          if (paired <= 2) console.log(`    PAIRED: ${x.ch.docName} ${x.ch.ref} <> ${y.ch.docName} ${y.ch.ref}`);
        }
      }
    }
    if (!paired) console.log('    NOT PAIRED — retrieval never proposes this pair');
  }
}
