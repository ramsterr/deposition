/**
 * CrossCheck test suite — `npm test`
 *
 * Layer 1: deterministic unit tests of the local scorer, guardrails, chunker,
 *          and retrieval. No LLM, no network, always run.
 * Layer 2: heuristic-pipeline tests (complete analysis with complete:null),
 *          deterministic, always run.
 * Layer 3: end-to-end cases with an LLM provider (each case = 2+ documents,
 *          expected result = conflicts found AND in the right category).
 *          These run only when a provider is configured; otherwise they are
 *          reported as skipped.
 */

import assert from 'node:assert/strict';
import {
  runAnalysis,
  defaultMethod,
  resolveMethod,
  RAG_DEFAULT_DOC_THRESHOLD,
} from '../pipeline/index.js';
import { demoCase } from '../demo.js';
import { createCase } from '../store.js';
import { activeProvider, completeWithRetry, setRuntimeProvider } from '../llm.js';
import { computeFeatures, scoreFinding, applyGuardrails } from '../pipeline/score.js';
import { classifyPairsWithLLM, classifyPairsResiliently, batchPairs } from '../pipeline/classify.js';
import { chunkCase } from '../pipeline/chunker.js';
import { findCandidatePairs } from '../pipeline/retrieve.js';
import {
  RAG_TOP_K,
  RAG_BATCH_SIZE,
  retrieveRagContexts,
  batchRagQueries,
  buildRagUserMessage,
  parseRagReply,
  ragBatchResiliently,
} from '../pipeline/rag.js';

const norm = (s) => String(s).replace(/\s+/g, ' ').trim();

let passed = 0;
let failed = 0;
let skipped = 0;

function ok(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  FAIL ${name}\n      ${String(err.message).split('\n')[0]}`);
  }
}

async function okAsync(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  FAIL ${name}\n      ${String(err.message).split('\n')[0]}`);
  }
}

function skip(name) {
  skipped += 1;
  console.log(`  --  ${name} (skipped: no LLM provider configured)`);
}

/** True if the two entry passages match reA/reB in either order. */
function pairMatches(entry, reA, reB) {
  return (
    (reA.test(entry.passageA.text) && reB.test(entry.passageB.text)) ||
    (reA.test(entry.passageB.text) && reB.test(entry.passageA.text))
  );
}

const PROSE_DOCS = [
  {
    name: 'Affidavit of the witness',
    text: [
      'I have never been to Chicago in my life, not once, not for business and not for pleasure. I have never had any reason to travel to Illinois, and I have told every person who has asked me the same thing for the past ten years. My bookkeeper handles all of my travel arrangements, and to the best of my recollection we have never once discussed a trip to Chicago or anywhere else in the Midwest. If someone claims to have seen me in that city, they are mistaken.',
      "On the evening in question I left the office around 5 and drove straight home without stopping anywhere along the route. The drive normally takes about thirty minutes and that evening was no exception; I arrived at 5:30 p.m., parked in my driveway, and went directly inside. I did not stop at any bar, diner, or gas station, and I did not meet anyone along the way. It was a Tuesday, I believe, though I would not swear to the day of the week.",
      "I drank two beers that evening on my porch while the sun went down, and then I went inside, watched the news for about twenty minutes, and went to bed before 11. I did not speak with anyone on the phone, and no one visited the house. That is my best recollection of the evening and I have no reason to change any part of it now.",
    ].join('\n\n'),
  },
  {
    name: 'Later sworn statement',
    text: [
      "I visited Chicago three times last year on business, each time with my bookkeeper, and we discussed those trips at length when preparing my earlier statement. The first trip was in February, the second in June, and the third in October, and on each occasion we met with the same client at their offices on Wacker Drive. I recall those trips clearly because my bookkeeper kept detailed expense records and we reviewed them together at the end of the year.",
      "On the drive home on the evening in question I stopped at O'Malley's for about an hour for drinks before continuing home. I think it was a Tuesday, but I honestly cannot be certain about the day of the week. The traffic was light and the whole trip felt routine; I remember being in no particular hurry to get through the door. I got home past midnight, which was later than usual for me on a weeknight.",
      "I had a couple of beers at the bar — two, I believe — and paid in cash as I always do. The bartender may remember me; I was there long enough to watch most of a ballgame. I stand by this account and I am correcting my earlier statement because it was incomplete, not because I intended to mislead anyone at the time it was taken.",
    ].join('\n\n'),
  },
];

const NOISE_DOCS = [
  {
    name: 'First interview',
    text: "I think the car was blue, or maybe teal — it was getting dark and I only saw it for a second or two. We got there around 8, maybe 8:15, something like that. As I recall the weather was gray and drizzly that whole week, though I wouldn't swear to it. I might have been wearing my rain jacket, but honestly I don't remember what I had on. The whole thing lasted a few minutes at most, to the best of my recollection. If you're asking me for exact details I simply don't have them.",
  },
  {
    name: 'Second interview',
    text: "The car looked blue-green to me, sort of a teal color, though the lighting was bad. We arrived about 8:05, I'd say, give or take. My recollection of the weather is that it was gray and wet, pretty much like the rest of that week. I possibly had a raincoat on, or maybe it was my windbreaker — I can't be sure. Everything happened quickly, a couple of minutes maybe, though time is fuzzy in my memory. I don't trust myself on the small details and I've said so from the start.",
  },
];

// ─────────────────────────────────────────────────────────────────────────
console.log('\nLayer 1 — unit tests: local scoring & guardrails (deterministic)');

ok('rounding tolerance: "around 8" vs "8:05" detected as within tolerance', () => {
  const f = computeFeatures(
    "I got home around 8, I'd say. It was already dark.",
    'I arrived at 8:05. I looked at the clock in the car.',
    0.4
  );
  assert.equal(f.withinTolerance, true);
});

ok('guardrail: rounding agreement is filtered as consistent, not a false positive', () => {
  const f = computeFeatures("I got home around 8, I'd say.", 'I arrived at 8:05.', 0.4);
  const { type, guardrails } = applyGuardrails('direct', f, { text: 'a' }, { text: 'b' });
  assert.equal(type, 'consistent');
  assert.equal(guardrails[0].rule, 'rounding-tolerance veto');
});

ok('guardrail: a clash that collapses under hedging is a false positive', () => {
  const f = computeFeatures(
    'I got home around midnight, maybe a little later.',
    'I arrived about 1 a.m., approximately.',
    0.4
  );
  const { type, guardrails } = applyGuardrails('direct', f, { text: 'a' }, { text: 'b' });
  assert.equal(type, 'false_positive');
  assert.equal(guardrails[0].rule, 'hedging veto');
});

ok('guardrail: hedging does NOT dissolve a six-hour gap', () => {
  const f = computeFeatures(
    'I arrived at 5:30 p.m., about.',
    'I got home past midnight, approximately.'
  );
  const { type } = applyGuardrails('direct', f, { text: 'a' }, { text: 'b' });
  assert.equal(type, 'direct');
});

ok('guardrail: a flat denial cannot be filed as consistent', () => {
  const f = computeFeatures('I never met Mr. Hale.', 'I met Mr. Hale twice in 2023.', 0.3);
  const { type, guardrails } = applyGuardrails('consistent', f, { text: 'a' }, { text: 'b' });
  assert.equal(type, 'direct');
  assert.equal(guardrails[0].rule, 'denial rescue');
});

ok('guardrail: a hard time gap overrides a cautious "consistent" label', () => {
  const f = computeFeatures(
    'I finished my inspection rounds and left the site at 4:30 that afternoon.',
    'I was still on site when the ambulance got there around 6 p.m.'
  );
  assert.equal(f.timeConflict, true);
  const { type, guardrails } = applyGuardrails('consistent', f, { text: 'a' }, { text: 'b' });
  assert.equal(type, 'inferential');
  assert.equal(guardrails[0].rule, 'value-conflict rescue');
});

ok('retrieval: temporal channel proposes a clock-time clash with weak lexical overlap', () => {
  const filler = Array.from({ length: 12 }, (_, i) => ({
    docId: 'd3',
    ref: 'F' + i,
    text: 'The weather that week was gray and drizzly and the traffic on the interstate was heavy every morning.',
  }));
  const chunks = [
    { docId: 'd1', ref: 'Q7', text: 'I finished my inspection rounds and left the site at 4:30 that afternoon.' },
    { docId: 'd2', ref: 'Q6', text: 'I was still on site when the ambulance got there around 6 p.m.' },
    ...filler,
  ];
  const { pairs } = findCandidatePairs(chunks);
  assert.ok(
    pairs.some((p) => p.temporal && ((p.pa === 0 && p.pb === 1) || (p.pa === 1 && p.pb === 0))),
    'temporal channel did not propose the 4:30 / 6 p.m. pair'
  );
});

ok('model-first: a model "consistent" label is not overridden by local negation', () => {
  const f = computeFeatures('I never met Mr. Hale.', 'I met Mr. Hale twice in 2023.', 0.3);
  const { type, guardrails } = applyGuardrails('consistent', f, { text: 'a' }, { text: 'b' }, { trustModel: true });
  assert.equal(type, 'consistent');
  assert.match(guardrails[0].rule, /advisory/);
  assert.equal(guardrails[0].wouldBe, 'direct');
});

ok('model-first: a model "direct" label survives the low-cosine subject-mismatch check', () => {
  const f = computeFeatures(
    'I took my medication at ten, went to bed at 10:30 and heard nothing until morning.',
    'It was a little after 11:15 and I was brushing my teeth when I heard the impact.',
    0.033
  );
  const { type } = applyGuardrails('direct', f, { text: 'a' }, { text: 'b' }, { trustModel: true });
  assert.equal(type, 'direct');
});

ok('guardrail: unrelated passages are filtered, not called false positives', () => {
  const f = computeFeatures(
    'Q. Please state your name for the record.',
    'Q. How many deliveries had you made before that day?',
    0.02
  );
  const { type, guardrails } = applyGuardrails('inferential', f, { text: 'a' }, { text: 'b' });
  assert.equal(type, 'consistent');
  assert.equal(guardrails[0].rule, 'subject-mismatch veto');
});

ok('negation contrast detected ("didn\'t leave" vs "did step out")', () => {
  const f = computeFeatures(
    "I was home all night. I didn't leave the house at any point.",
    'I did step out around 7 to get cigarettes from the corner store.',
    0.25
  );
  assert.equal(f.negation, 1);
});

ok('explicit clock-time conflict detected (10 p.m. vs midnight)', () => {
  const f = computeFeatures(
    'I went to sleep at 10 p.m.',
    'I was up until midnight — the game went to overtime.',
    0.3
  );
  assert.ok(f.value >= 0.9, `value was ${f.value}`);
});

ok('bare hours never create conflicts, only vetoes', () => {
  // "at 10" (bare) vs "midnight" (explicit): no manufactured conflict…
  const f = computeFeatures('I went to sleep at 10. I was tired.', 'I was up until midnight.', 0.5);
  assert.equal(f.value, 0);
  // …and "around 7" vs an explicit 7:02 stays a false positive.
  const g = computeFeatures('I stepped out around 7 for cigarettes.', 'I left the house at 7:02.', 0.5);
  assert.equal(g.withinTolerance, true);
});

ok('hedged language detected and scored', () => {
  const f = computeFeatures('I got home around 8, maybe a little after.', 'I arrived at 8:05, approximately.', 0.5);
  assert.ok(f.hedgeRate > 0);
});

ok('scoreFinding: bounded to 8..97 with a full, explainable breakdown', () => {
  const f = computeFeatures("I was home all night. I didn't leave.", 'I step out around 7 for cigarettes.', 0.4);
  const { confidence, breakdown } = scoreFinding('direct', f, 'direct');
  assert.ok(confidence >= 8 && confidence <= 97);
  assert.ok(breakdown.some((r) => r.feature === 'Base'));
  assert.ok(breakdown.some((r) => r.feature === 'Classifier agreement'));
});

ok('dismissal confidence uses local fp signals, not the model', () => {
  const f = computeFeatures('I got home around 8.', 'I arrived at 8:05.', 0.4);
  const { confidence } = scoreFinding('false_positive', f, 'false_positive');
  assert.ok(confidence >= 42, `dismissal confidence was ${confidence}`);
});

ok('consistent-pile confidence is local, bounded, explainable', () => {
  const f = computeFeatures('I got home around 8.', 'I arrived at 8:05.', 0.4);
  const { confidence, breakdown } = scoreFinding('consistent', f, 'consistent');
  assert.ok(confidence >= 8 && confidence <= 97);
  assert.ok(breakdown.some((r) => r.feature === 'Consistency signal'));
});

// ─────────────────────────────────────────────────────────────────────────
console.log('\nLayer 1 — unit tests: LLM reply parsing & batch resilience (deterministic)');

const stubPassages = {
  a: { docName: 'First interview', ref: 'Q1', text: 'I was home all night.' },
  b: { docName: 'Second interview', ref: 'Q1', text: 'I stepped out around 7.' },
};
const stubPairs = (n) => Array.from({ length: n }, (_, i) => ({ key: `k${i + 1}`, pa: 'a', pb: 'b' }));
const stubPassagesFor = () => stubPassages;

await okAsync('classify: a dropped object never shifts labels onto the next pair', async () => {
  const reply = JSON.stringify([
    { pair: 1, type: 'direct', subject: 's1', rationale: 'r1' },
    { pair: 2, type: 'consistent', subject: 's2', rationale: 'r2' },
    { pair: 4, type: 'inferential', subject: 's4', rationale: 'r4' },
  ]);
  const out = await classifyPairsWithLLM(stubPairs(4), stubPassages, async () => reply);
  assert.equal(out.get('k1').type, 'direct');
  assert.equal(out.get('k2').type, 'consistent');
  assert.equal(out.has('k3'), false, "pair 3 inherited another pair's label");
  assert.equal(out.get('k4').type, 'inferential');
});

await okAsync('classify: a truncated reply salvages complete labels and leaves the cut pair unlabelled', async () => {
  const reply =
    '[{"pair":1,"type":"direct","subject":"s1","rationale":"r1"},' +
    '{"pair":2,"type":"consistent","subject":"s2","rationale":"r2"},' +
    '{"pair":3,"type":"infer';
  const out = await classifyPairsWithLLM(stubPairs(3), stubPassages, async () => reply);
  assert.equal(out.get('k1').type, 'direct');
  assert.equal(out.get('k2').type, 'consistent');
  assert.equal(out.has('k3'), false);
});

await okAsync('classify: unnumbered replies still map positionally when the count matches', async () => {
  const reply = JSON.stringify([
    { type: 'direct', subject: 's1', rationale: 'r1' },
    { type: 'consistent', subject: 's2', rationale: 'r2' },
  ]);
  const out = await classifyPairsWithLLM(stubPairs(2), stubPassages, async () => reply);
  assert.equal(out.get('k1').type, 'direct');
  assert.equal(out.get('k2').type, 'consistent');
});

await okAsync('classify: malformed output is tagged as a parse failure', async () => {
  await assert.rejects(
    () => classifyPairsWithLLM(stubPairs(1), stubPassages, async () => 'no json here'),
    (err) => err.code === 'LLM_PARSE'
  );
});

await okAsync('resilience: a transport failure rethrows at once instead of splitting the batch', async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      classifyPairsResiliently(stubPairs(8), stubPassagesFor, async () => {
        calls += 1;
        throw new Error('OpenCode API error 503: upstream unavailable');
      }),
    /503/
  );
  assert.equal(calls, 1, `provider called ${calls} times for one failed batch`);
});

await okAsync('resilience: malformed output is split in halves, never below the floor', async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      classifyPairsResiliently(stubPairs(8), stubPassagesFor, async () => {
        calls += 1;
        return 'not json at all';
      }),
    (err) => err.code === 'LLM_PARSE'
  );
  assert.equal(calls, 7, `expected 7 calls (8, 4, 4, 2, 2, 2, 2), got ${calls}`);
});

await okAsync('resilience: a salvaged reply re-asks only the missing pairs', async () => {
  let calls = 0;
  const firstReply = JSON.stringify(
    Array.from({ length: 6 }, (_, i) => ({
      pair: i + 1,
      type: i === 0 ? 'direct' : 'consistent',
      subject: `s${i + 1}`,
      rationale: 'r',
    }))
  );
  const singleReply = JSON.stringify([{ pair: 1, type: 'inferential', subject: 's', rationale: 'r' }]);
  const out = await classifyPairsResiliently(stubPairs(8), stubPassagesFor, async () => {
    calls += 1;
    return calls === 1 ? firstReply : singleReply;
  });
  assert.equal(calls, 3, `expected 1 full call + 2 single-pair retries, got ${calls}`);
  assert.equal(out.size, 8);
  assert.equal(out.get('k1').type, 'direct');
  assert.equal(out.get('k7').type, 'inferential');
  assert.equal(out.get('k8').type, 'inferential');
});

// ─────────────────────────────────────────────────────────────────────────
// createCase assigns the d1/d2/d3 document ids the pipeline relies on for
// cross-transcript pairing — tests must go through it, like the API does.
const colvin = createCase(demoCase());
const chunks = chunkCase({ docs: colvin.docs });

console.log('\nLayer 1 — unit tests: chunker & retrieval (deterministic)');

ok('chunker: every passage is a verbatim slice of its source transcript', () => {
  for (const c of chunks) {
    const src = norm(colvin.docs.find((d) => d.name === c.docName).text);
    assert.ok(src.includes(norm(c.text)), `chunk ${c.id} not found verbatim in source`);
  }
});

ok('retrieval: candidate pairs exist and are always cross-document', () => {
  const { pairs } = findCandidatePairs(chunks);
  assert.ok(pairs.length >= 10, `only ${pairs.length} pairs`);
  for (const p of pairs) {
    assert.notEqual(chunks[p.i].docId, chunks[p.j].docId, 'a within-document pair was retrieved');
  }
});

ok('retrieval: "home all night" pairs with "step out around 7"', () => {
  const { pairs } = findCandidatePairs(chunks);
  assert.ok(
    pairs.some(
      (p) =>
        (/home all night/.test(chunks[p.i].text) && /step out around 7/.test(chunks[p.j].text)) ||
        (/home all night/.test(chunks[p.j].text) && /step out around 7/.test(chunks[p.i].text))
    ),
    'the key contradiction pair was not retrieved'
  );
});

// ─────────────────────────────────────────────────────────────────────────
console.log('\nLayer 1 — unit tests: method selection (deterministic)');

ok('method default: RAG when there are more than 4 documents, pair-wise otherwise', () => {
  assert.equal(RAG_DEFAULT_DOC_THRESHOLD, 4);
  assert.equal(defaultMethod(2), 'pairwise');
  assert.equal(defaultMethod(4), 'pairwise');
  assert.equal(defaultMethod(5), 'rag');
  assert.equal(resolveMethod(null, 4), 'pairwise');
  assert.equal(resolveMethod(null, 5), 'rag');
  assert.equal(resolveMethod('auto', 6), 'rag');
  assert.equal(resolveMethod('pair-wise', 6), 'pairwise');
  assert.equal(resolveMethod('rag', 2), 'rag');
  assert.throws(() => resolveMethod('vector', 3), /Unknown analysis method/);
});

console.log('\nLayer 1 — unit tests: RAG retrieval, prompt & reply parsing (deterministic)');

const ragFixtureChunks = [
  { id: 'a', docId: 'd1', docName: 'Dep I', ref: 'Q1', text: 'I was home all night and never left the house.' },
  { id: 'b', docId: 'd2', docName: 'Dep II', ref: 'Q1', text: 'I stepped out around 7 to get cigarettes.' },
  { id: 'c', docId: 'd3', docName: 'Dep III', ref: 'Q1', text: 'I went to sleep at 10 p.m.' },
];
const ragFixtureBatch = [
  { target: 0, contexts: [{ index: 1, cosine: 0.4, sharedSalient: ['night'], combined: 0.5, temporal: false }] },
  { target: 1, contexts: [{ index: 2, cosine: 0.2, sharedSalient: [], combined: 0.2, temporal: false }] },
];

ok('rag retrieval: each passage gets top-K context from other transcripts only', () => {
  const { queries } = retrieveRagContexts(chunks);
  assert.ok(queries.length >= 5, `only ${queries.length} passage queries`);
  for (const q of queries) {
    assert.ok(q.contexts.length >= 1 && q.contexts.length <= RAG_TOP_K, 'context count out of bounds');
    for (const ctx of q.contexts) {
      assert.notEqual(chunks[q.target].docId, chunks[ctx.index].docId, 'retrieved within-document context');
      assert.notEqual(ctx.index, q.target);
    }
  }
  const iA = chunks.findIndex((c) => /home all night/i.test(c.text));
  const iB = chunks.findIndex((c) => /step out around 7/i.test(c.text));
  assert.ok(iA >= 0 && iB >= 0, 'demo contradiction passages not found');
  const queryA = queries.find((q) => q.target === iA);
  const queryB = queries.find((q) => q.target === iB);
  const linked =
    queryA?.contexts.some((c) => c.index === iB) || queryB?.contexts.some((c) => c.index === iA);
  assert.ok(linked, 'key contradiction pair not linked by RAG retrieval');
});

ok('rag retrieval: temporal channel pulls a clock-time clash into context', () => {
  const filler = Array.from({ length: 12 }, (_, i) => ({
    docId: 'd3',
    ref: 'F' + i,
    text: 'The weather that week was gray and drizzly and the traffic on the interstate was heavy every morning.',
  }));
  const testChunks = [
    { docId: 'd1', ref: 'Q7', text: 'I finished my inspection rounds and left the site at 4:30 that afternoon.' },
    { docId: 'd2', ref: 'Q6', text: 'I was still on site when the ambulance got there around 6 p.m.' },
    ...filler,
  ];
  const { queries } = retrieveRagContexts(testChunks, { topK: 2 });
  const q0 = queries.find((q) => q.target === 0);
  const q1 = queries.find((q) => q.target === 1);
  assert.ok(
    q0?.contexts.some((c) => c.index === 1) || q1?.contexts.some((c) => c.index === 0),
    'temporal clash not retrieved as context'
  );
});

ok("rag prompt: retrieved map only lists each target's own context labels", () => {
  const { queries } = retrieveRagContexts(chunks);
  const batch = batchRagQueries(queries, 2)[0];
  assert.equal(batch.length, Math.min(2, queries.length));
  const msg = buildRagUserMessage(batch, chunks);
  assert.match(msg, /\[T1\]/);
  if (batch.length > 1) assert.match(msg, /\[T2\]/);
  assert.match(msg, /RETRIEVED FOR EACH TARGET/);
  const mapLines = [...msg.matchAll(/^T(\d+) → (.+)$/gm)];
  assert.equal(mapLines.length, batch.length);
  assert.ok((msg.match(/^\[C\d+\]/gm) || []).length >= 1);
});

ok('rag parsing: validates source labels, ignores consistent, nulls non-verbatim quotes', () => {
  const reply = JSON.stringify([
    {
      target: 1,
      conflicts: [
        {
          source: 'C1',
          type: 'direct',
          subject: 'Left the house',
          rationale: 'home all night vs stepped out',
          keyPhraseA: 'never left the house',
          keyPhraseB: 'stepped out around 7',
        },
        {
          source: 'C2',
          type: 'direct',
          subject: 'Wrong context',
          rationale: 'C2 belongs to target 2',
          keyPhraseA: 'home all night',
          keyPhraseB: '10 p.m.',
        },
        { source: 'C1', type: 'consistent', subject: 'Ignored', rationale: 'consistent is not generated' },
        {
          source: 'C1',
          type: 'inferential',
          subject: 'Invented quote',
          rationale: 'quote not in source',
          keyPhraseA: 'home all night',
          keyPhraseB: 'totally made up phrase',
        },
      ],
    },
    { target: 2, conflicts: [] },
  ]);
  const out = parseRagReply(reply, ragFixtureBatch, ragFixtureChunks);
  assert.equal(out.size, 2);
  const first = out.get(0);
  assert.equal(first.length, 2, 'expected direct + inferential (C2 and consistent rejected)');
  assert.equal(first[0].sourceIndex, 1);
  assert.equal(first[0].keyPhraseB, 'stepped out around 7');
  assert.equal(first[1].type, 'inferential');
  assert.equal(first[1].keyPhraseB, null);
  assert.equal(first[1].keyPhraseDropped, true);
  assert.deepEqual(out.get(1), []);
});

ok('rag parsing: empty array marks every target checked; dropped objects stay missing', () => {
  const empty = parseRagReply('[]', ragFixtureBatch, ragFixtureChunks);
  assert.equal(empty.size, 2);
  assert.deepEqual(empty.get(0), []);
  assert.deepEqual(empty.get(1), []);
  const partial = parseRagReply(JSON.stringify([{ target: 1, conflicts: [] }]), ragFixtureBatch, ragFixtureChunks);
  assert.equal(partial.has(0), true);
  assert.equal(partial.has(1), false);
});

await okAsync('rag resilience: missing target is re-asked without shifting labels', async () => {
  let calls = 0;
  const out = await ragBatchResiliently(ragFixtureBatch, ragFixtureChunks, async (messages) => {
    calls += 1;
    const content = messages[0].content;
    if (calls === 1) {
      return JSON.stringify([{ target: 1, conflicts: [] }]);
    }
    assert.match(content, /\[T1\]/);
    assert.doesNotMatch(content, /\[T2\]/);
    return JSON.stringify([
      {
        target: 1,
        conflicts: [
          {
            source: 'C1',
            type: 'inferential',
            subject: 'Bedtime',
            rationale: 'stepped out vs sleep',
            keyPhraseA: 'stepped out around 7',
            keyPhraseB: 'went to sleep at 10',
          },
        ],
      },
    ]);
  });
  assert.equal(calls, 2);
  assert.equal(out.size, 2);
  assert.deepEqual(out.get(0), []);
  assert.equal(out.get(1).length, 1);
  assert.equal(out.get(1)[0].sourceIndex, 2);
  assert.equal(out.get(1)[0].type, 'inferential');
});

await okAsync('rag resilience: malformed reply splits down to one target per call', async () => {
  const { queries } = retrieveRagContexts(chunks);
  const fourBatch = queries.slice(0, 4);
  assert.equal(fourBatch.length, 4, 'fixture needs four passage queries');
  let calls = 0;
  await assert.rejects(
    () =>
      ragBatchResiliently(fourBatch, chunks, async () => {
        calls += 1;
        return 'not json at all';
      }),
    (err) => err.code === 'LLM_PARSE'
  );
  assert.equal(calls, 7, `expected 7 calls (4, 2, 2, 1, 1, 1, 1), got ${calls}`);
});

await okAsync('rag resilience: transport failure rethrows at once without splitting', async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      ragBatchResiliently(ragFixtureBatch, ragFixtureChunks, async () => {
        calls += 1;
        throw new Error('OpenCode API error 503: upstream unavailable');
      }),
    /503/
  );
  assert.equal(calls, 1);
});

await okAsync('rag resilience: an output-token truncation splits the batch instead of retrying it', async () => {
  let calls = 0;
  const out = await ragBatchResiliently(ragFixtureBatch, ragFixtureChunks, async (messages) => {
    calls += 1;
    if (calls === 1) {
      const err = new Error('hit the output-token limit before returning text');
      err.code = 'LLM_TRUNCATED';
      throw err;
    }
    const content = messages[0].content;
    const targets = [...content.matchAll(/^\[T(\d+)\]/gm)].map((m) => Number(m[1]));
    return JSON.stringify(targets.map((target) => ({ target, conflicts: [] })));
  });
  assert.equal(calls, 3, 'expected one truncated call followed by two single-target calls');
  assert.equal(out.size, 2);
  assert.deepEqual(out.get(0), []);
  assert.deepEqual(out.get(1), []);
});

// ─────────────────────────────────────────────────────────────────────────
console.log('\nLayer 2 — heuristic pipeline end-to-end (deterministic, no LLM)');

const quiet = () => {};
const heuristicResult = await runAnalysis(
  { id: 't-colvin', name: colvin.name, witness: colvin.witness, docs: colvin.docs },
  { complete: null, onProgress: quiet }
);

ok('heuristic mode completes and labels itself honestly', () => {
  assert.equal(heuristicResult.mode, 'heuristic');
  assert.equal(heuristicResult.provider, null);
});

ok('every entry carries a bounded confidence and a non-empty breakdown', () => {
  for (const e of [...heuristicResult.findings, ...heuristicResult.falsePositives, ...heuristicResult.filtered]) {
    assert.ok(e.confidence >= 8 && e.confidence <= 97);
    assert.ok(e.breakdown.length >= 3, 'breakdown too thin to explain');
  }
});

ok('quote integrity: displayed passages are verbatim slices of the uploads', () => {
  for (const e of [...heuristicResult.findings, ...heuristicResult.falsePositives, ...heuristicResult.filtered]) {
    for (const p of [e.passageA, e.passageB]) {
      const src = norm(colvin.docs.find((d) => d.name === p.docName).text);
      assert.ok(src.includes(norm(p.text)), 'displayed passage not found in source document');
    }
  }
});

ok('result keeps source documents so the reader and archive stay auditable', () => {
  assert.equal(heuristicResult.docs.length, colvin.docs.length);
  for (const doc of colvin.docs) {
    const carried = heuristicResult.docs.find((d) => d.id === doc.id);
    assert.ok(carried, `source document ${doc.name} missing from result`);
    assert.equal(carried.text, doc.text, 'archived source text differs from the upload');
  }
});

ok('guardrail: the "8:05 vs around 8" pair is never a finding — filtered as consistent', () => {
  assert.ok(
    !heuristicResult.findings.some((e) => pairMatches(e, /8:05/, /around 8/)),
    'rounding pair leaked into findings'
  );
  assert.ok(
    heuristicResult.filtered.some((e) => pairMatches(e, /8:05/, /around 8/)),
    'rounding pair missing from the filtered pile'
  );
});

ok('pipeline keeps the three piles disjoint: findings / false positives / filtered', () => {
  assert.ok(heuristicResult.findings.every((e) => e.type === 'direct' || e.type === 'inferential'));
  assert.ok(heuristicResult.falsePositives.every((e) => e.type === 'false_positive'));
  assert.ok(heuristicResult.filtered.every((e) => e.type === 'consistent'));
  assert.ok(
    heuristicResult.findings.length + heuristicResult.falsePositives.length + heuristicResult.filtered.length > 0
  );
});

ok('pair-wise result carries method metadata for UI and archive', () => {
  assert.equal(heuristicResult.method, 'pairwise');
  assert.equal(heuristicResult.meta.method, 'pairwise');
  assert.equal(heuristicResult.meta.requestedMethod, 'pairwise');
  assert.equal(heuristicResult.meta.defaulted, true);
});

// ─────────────────────────────────────────────────────────────────────────
console.log('\nLayer 2 — RAG pipeline with a stub model (deterministic, no network)');

const ragStubProvider = { id: 'stub', label: 'Stub LLM', detail: 'stub-model', configured: true };
const ragStubComplete = async (messages) => {
  const content = messages[0].content;
  const targetLines = [...content.matchAll(/^\[T(\d+)\] \((.+)\): (.*)$/gm)].map((m) => ({
    n: Number(m[1]),
    text: m[3],
  }));
  const ctxLines = [...content.matchAll(/^\[C(\d+)\] \((.+)\): (.*)$/gm)].map((m) => ({
    label: `C${m[1]}`,
    text: m[3],
  }));
  const map = new Map();
  for (const m of content.matchAll(/^T(\d+) → (.*)$/gm)) {
    map.set(Number(m[1]), m[2].split(',').map((s) => s.trim()));
  }
  return JSON.stringify(
    targetLines.map((t) => {
      const allowed = map.get(t.n) || [];
      const ctx = allowed.map((label) => ctxLines.find((c) => c.label === label)).filter(Boolean);
      const conflicts = [];
      if (/straight home without stopping/i.test(t.text)) {
        const hit = ctx.find((c) => /O'Malley/i.test(c.text));
        if (hit) {
          conflicts.push({
            source: hit.label,
            type: 'direct',
            subject: 'Stop on drive home',
            rationale: 'One account says straight home, the other stopped for drinks.',
            keyPhraseA: 'straight home without stopping',
            keyPhraseB: "stopped at O'Malley",
          });
        }
      }
      if (/O'Malley/i.test(t.text)) {
        const hit = ctx.find((c) => /straight home without stopping/i.test(c.text));
        if (hit) {
          conflicts.push({
            source: hit.label,
            type: 'direct',
            subject: 'Stop on drive home',
            rationale: 'One account says stopped for drinks, the other drove straight home.',
            keyPhraseA: "stopped at O'Malley",
            keyPhraseB: 'straight home without stopping',
          });
        }
      }
      return { target: t.n, conflicts };
    })
  );
};

const ragProseCase = createCase({ name: 'RAG stub prose', witness: 'Stub witness', docs: PROSE_DOCS });
await okAsync('rag pipeline (stub): generates a finding, dedupes symmetric hits, scores locally', async () => {
  const out = await runAnalysis(ragProseCase, {
    complete: ragStubComplete,
    provider: ragStubProvider,
    method: 'rag',
    onProgress: quiet,
  });
  assert.equal(out.method, 'rag');
  assert.equal(out.meta.method, 'rag');
  assert.equal(out.mode, 'llm');
  assert.ok(out.meta.targets >= 1, `expected passage queries, got ${out.meta.targets}`);
  assert.ok(out.meta.contextLinks >= out.meta.targets, 'expected context links');
  assert.equal(out.meta.llmLabeled, out.meta.targets);
  assert.equal(out.meta.unlabeled, 0);
  assert.equal(out.meta.localFallbackPairs, 0);

  const hits = out.findings.filter((f) => /Stop on drive home/.test(f.subject));
  assert.equal(hits.length, 1, `expected one deduped finding, got ${hits.length}`);
  const hit = hits[0];
  assert.equal(hit.type, 'direct');
  assert.ok(hit.confidence >= 8 && hit.confidence <= 97);
  assert.ok(hit.breakdown.length >= 3);
  for (const p of [hit.passageA, hit.passageB]) {
    const src = norm(ragProseCase.docs.find((d) => d.name === p.docName).text);
    assert.ok(src.includes(norm(p.text)), 'RAG passage not verbatim from source');
  }
  for (const e of [...out.findings, ...out.falsePositives, ...out.filtered]) {
    assert.ok(e.confidence >= 8 && e.confidence <= 97);
    assert.ok(e.breakdown.length >= 3);
    assert.ok(Array.isArray(e.guardrails));
  }
});

await okAsync('rag method without an LLM falls back to pair-wise local rules and says so', async () => {
  const out = await runAnalysis(colvin, {
    complete: null,
    provider: { id: 'heuristic', label: 'Heuristic', detail: '', configured: false },
    method: 'rag',
    onProgress: quiet,
  });
  assert.equal(out.method, 'pairwise');
  assert.equal(out.mode, 'heuristic');
  assert.equal(out.meta.requestedMethod, 'rag');
  assert.match(out.meta.methodNote, /RAG needs an LLM provider/);
  assert.ok(out.findings.length + out.falsePositives.length + out.filtered.length > 0);
});

await okAsync('rag pipeline: a full provider outage falls back to pair-wise heuristic results', async () => {
  const out = await runAnalysis(ragProseCase, {
    complete: async () => {
      throw new Error('OpenCode API error 503: upstream unavailable');
    },
    provider: ragStubProvider,
    method: 'rag',
    onProgress: quiet,
  });
  assert.equal(out.method, 'pairwise');
  assert.equal(out.mode, 'heuristic-fallback');
  assert.equal(out.meta.requestedMethod, 'rag');
  assert.match(out.meta.methodNote, /RAG generation failed/);
  assert.match(out.meta.llmError, /503/);
});

await okAsync('rag pipeline: a failed batch gets tagged local labels for its retrieved links', async () => {
  let calls = 0;
  const out = await runAnalysis(colvin, {
    provider: ragStubProvider,
    method: 'rag',
    onProgress: quiet,
    complete: async (messages) => {
      calls += 1;
      const content = messages[0].content;
      if (/^\[T\d+\] \(.+\): .*home all night/im.test(content)) {
        throw new Error('OpenCode API error 503: upstream unavailable');
      }
      const targets = [...content.matchAll(/^\[T(\d+)\]/gm)].map((m) => Number(m[1]));
      return JSON.stringify(targets.map((target) => ({ target, conflicts: [] })));
    },
  });
  assert.equal(out.method, 'rag');
  assert.equal(out.mode, 'llm');
  assert.ok(calls > 1, `expected multiple RAG batches, saw ${calls} call(s)`);
  assert.match(out.meta.llmError, /503/);
  assert.ok(out.meta.unlabeled >= 1, 'failed batch targets were not marked unchecked');
  assert.ok(out.meta.localFallbackPairs >= 1, 'unchecked targets got no local fallback labels');
  assert.equal(out.meta.llmLabeled + out.meta.unlabeled, out.meta.targets);
  for (const e of [...out.findings, ...out.falsePositives, ...out.filtered]) {
    if (/Local rules — RAG generation returned no result/.test(e.rationale)) {
      assert.ok(e.guardrails.every((g) => !g.advisory), 'local fallback entry should keep local arbitration');
    }
  }
});

// ─────────────────────────────────────────────────────────────────────────
const provider = await activeProvider();
const llmReady = provider.id !== 'heuristic';

console.log(
  `\nLayer 3 — LLM end-to-end cases (provider: ${provider.label}${llmReady ? '' : ' — none configured'})`
);

async function analyzeLLM(docs, name) {
  // createCase assigns the document ids cross-transcript pairing relies on.
  const kase = createCase({ name, witness: 'Test Witness', docs });
  return runAnalysis(kase, { complete: llmReady ? completeWithRetry : null, onProgress: quiet });
}

if (llmReady) {
  // Case 1 — Colvin: 3 seeded depositions, all three types present.
  const col = await analyzeLLM(colvin.docs, 'Colvin (3 documents)');

  await okAsync('Colvin: runs in LLM mode under 90s', async () => {
    assert.equal(col.mode, 'llm');
    assert.ok(col.meta.elapsedMs < 90_000, `took ${col.meta.elapsedMs}ms`);
  });
  console.log(`       ${col.findings.length} findings (${col.findings.filter((f) => f.type === 'direct').length} direct, ${col.findings.filter((f) => f.type === 'inferential').length} inferential), ${col.falsePositives.length} false positives, ${col.filtered.length} filtered — ${(col.meta.elapsedMs / 1000).toFixed(1)}s`);

  await okAsync('Colvin: direct — "home all night" vs "stepped out around 7"', async () => {
    assert.ok(
      col.findings.some(
        (e) =>
          e.type === 'direct' &&
          pairMatches(e, /home all night|didn't leave the house/i, /step out around 7|cigarettes/i)
      )
    );
  });

  await okAsync('Colvin: direct — Hale meetings ("never met" vs "met twice")', async () => {
    assert.ok(
      col.findings.some((e) => pairMatches(e, /never met him|don't know Mr\. Hale/i, /met Mr\. Hale twice|community association/i))
    );
  });

  await okAsync('Colvin: inferential — asleep at 10 vs up until midnight', async () => {
    assert.ok(
      col.findings.some(
        (e) => e.type === 'inferential' && pairMatches(e, /went to sleep at 10/, /up until midnight|overtime/i)
      )
    );
  });

  await okAsync('Colvin: rounding false positive kept out of the findings', async () => {
    assert.ok(!col.findings.some((e) => pairMatches(e, /8:05/, /around 8/)), 'rounding pair leaked into findings');
    assert.ok(col.falsePositives.length + col.filtered.length >= 2, `expected ≥2 dismissed, got ${col.falsePositives.length + col.filtered.length}`);
  });

  await okAsync('Colvin: every finding is bounded, explainable, and verbatim', async () => {
    for (const e of col.findings) {
      assert.ok(e.confidence >= 8 && e.confidence <= 97);
      assert.ok(e.breakdown.length >= 3);
      for (const p of [e.passageA, e.passageB]) {
        assert.ok(norm(colvin.docs.find((d) => d.name === p.docName).text).includes(norm(p.text)));
      }
    }
  });

  await okAsync('Colvin: taxonomy — findings are only direct/inferential; dismissed piles are false_positive/consistent', async () => {
    for (const e of col.findings) {
      assert.ok(['direct', 'inferential'].includes(e.type), `finding typed ${e.type}`);
    }
    for (const e of [...col.falsePositives, ...col.filtered]) {
      assert.ok(['false_positive', 'consistent'].includes(e.type), `dismissed entry typed ${e.type}`);
    }
  });

  // Case 2 — prose affidavits: 2 documents, direct + inferential + noise.
  const prose = await analyzeLLM(PROSE_DOCS, 'Prose affidavits (2 documents)');
  console.log(`       ${prose.findings.length} findings, ${prose.falsePositives.length} false positives, ${prose.filtered.length} filtered — ${(prose.meta.elapsedMs / 1000).toFixed(1)}s`);

  await okAsync('Prose: direct — "never been to Chicago" vs "visited Chicago three times"', async () => {
    assert.ok(
      prose.findings.some((e) => e.type === 'direct' && pairMatches(e, /never been to Chicago/i, /visited Chicago three times/i))
    );
  });

  await okAsync('Prose: drive-home conflict flagged (direct or inferential)', async () => {
    assert.ok(
      prose.findings.some((e) => pairMatches(e, /straight home without stopping/i, /stopped at O'Malley/i))
    );
  });

  await okAsync('Prose: consistent detail ("two beers") not promoted to a finding', async () => {
    assert.ok(
      !prose.findings.some((e) => pairMatches(e, /two beers that evening on my porch/, /couple of beers at the bar/i)),
      'consistent, hedged detail escalated into a finding'
    );
  });

  // Case 3 — pure noise: 2 documents of hedged imprecise recollections.
  const noise = await analyzeLLM(NOISE_DOCS, 'Noise (2 documents)');
  console.log(`       ${noise.findings.length} findings, ${noise.falsePositives.length} false positives, ${noise.filtered.length} filtered — ${(noise.meta.elapsedMs / 1000).toFixed(1)}s`);

  await okAsync('Noise: no confident direct findings from imprecise language', async () => {
    assert.ok(
      !noise.findings.some((e) => e.type === 'direct' && e.confidence >= 60),
      'imprecise recollections escalated to confident direct contradictions'
    );
  });
} else {
  skip('Colvin e2e (LLM)');
  skip('Prose e2e (LLM)');
  skip('Noise e2e (LLM)');
}

console.log('\nLayer 4 — OpenCode reasoning-budget transport guards (mocked HTTP)');

function mockResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

async function withMockOpenCode(handler, fn) {
  const realFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    requests.push({ url: String(url), body });
    return handler(body, requests.length, requests);
  };
  try {
    setRuntimeProvider({ id: 'opencode', apiKey: 'test-key', model: 'test-reasoner', gateway: 'go' });
    return await fn(requests);
  } finally {
    globalThis.fetch = realFetch;
    setRuntimeProvider({ id: 'heuristic' });
  }
}

await okAsync('opencode: reasoning truncation at 16k escalates to 32k instead of choking', async () => {
  await withMockOpenCode(
    (body, n) =>
      n === 1
        ? mockResponse({
            choices: [{ finish_reason: 'length', message: { content: '', reasoning_content: 'long reasoning' } }],
          })
        : mockResponse({ choices: [{ finish_reason: 'stop', message: { content: '[]' } }] }),
    async (requests) => {
      const out = await completeWithRetry([{ role: 'user', content: 'x' }], { system: 's' });
      assert.equal(out, '[]');
      assert.deepEqual(requests.map((r) => r.body.max_tokens), [16384, 32768]);
      assert.match(requests[0].url, /\/go\/v1\/chat\/completions$/);
    }
  );
});

await okAsync('opencode: model rejecting 16k max_tokens falls back to 8k', async () => {
  await withMockOpenCode(
    (body, n) =>
      n === 1
        ? mockResponse('{"error":"max_tokens is too large"}', 400)
        : mockResponse({ choices: [{ finish_reason: 'stop', message: { content: '[]' } }] }),
    async (requests) => {
      const out = await completeWithRetry([{ role: 'user', content: 'x' }], { system: 's' });
      assert.equal(out, '[]');
      assert.deepEqual(requests.map((r) => r.body.max_tokens), [16384, 8192]);
    }
  );
});

await okAsync('opencode: exhausted reasoning budget throws LLM_TRUNCATED without a duplicate retry', async () => {
  await withMockOpenCode(
    () =>
      mockResponse({
        choices: [{ finish_reason: 'length', message: { content: '', reasoning_content: 'still reasoning' } }],
      }),
    async (requests) => {
      await assert.rejects(
        completeWithRetry([{ role: 'user', content: 'x' }], { system: 's' }),
        (err) => err?.code === 'LLM_TRUNCATED'
      );
      assert.deepEqual(requests.map((r) => r.body.max_tokens), [16384, 32768]);
    }
  );
});

console.log(`\n${passed} passed, ${failed} failed${skipped ? `, ${skipped} skipped` : ''}`);
process.exit(failed ? 1 : 0);
