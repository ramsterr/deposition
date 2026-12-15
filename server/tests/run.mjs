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
import { runAnalysis } from '../pipeline/index.js';
import { demoCase } from '../demo.js';
import { createCase } from '../store.js';
import { activeProvider, completeWithRetry } from '../llm.js';
import { computeFeatures, scoreFinding, applyGuardrails } from '../pipeline/score.js';
import { classifyPairsWithLLM, classifyPairsResiliently, batchPairs } from '../pipeline/classify.js';
import { chunkCase } from '../pipeline/chunker.js';
import { findCandidatePairs } from '../pipeline/retrieve.js';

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

console.log(`\n${passed} passed, ${failed} failed${skipped ? `, ${skipped} skipped` : ''}`);
process.exit(failed ? 1 : 0);
