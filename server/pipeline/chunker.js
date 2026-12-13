/**
 * Transcript chunker.
 *
 * Depositions come in two shapes:
 *   1. Q/A turn format — lines starting with "Q." / "Q:" / "A." / "A:" (also
 *      "BY MR. X" examination headers).
 *   2. Plain prose / poorly formatted text.
 *
 * We chunk into passages of roughly 350–600 characters: a passage is the unit
 * the retrieval layer scores and the LLM reads. Never split mid-QA-turn, since
 * the question carries topic context that makes cross-transcript retrieval work.
 */

const QA_START = /^\s*(?:Q\s*[.:)\]]\s|Q\s*[:.)]\s|A\s*[.:)\]]\s|BY\s+[A-Z])/i;
const QUESTION_START = /^\s*(?:Q\s*[.:)\]]\s|Q\s*[:.)]\s|(?:EXAMINATION\s+)?BY\s+[A-Z])/i;
const SENTENCE_SPLIT = /(?<=[.!?])\s+/;

function makeChunk(doc, idx, text, ref) {
  return {
    id: `${doc.id}:${idx}`,
    docId: doc.id,
    docName: doc.name,
    idx,
    ref,
    text: text.trim(),
  };
}

function chunkQATranscript(doc, lines) {
  const turns = [];
  let current = null;
  let qCount = 0;

  for (const line of lines) {
    if (QUESTION_START.test(line)) {
      // A new turn starts at a question (or examination header)…
      if (current) turns.push(current);
      const isQuestion = /^Q/i.test(line.trim());
      if (isQuestion) qCount += 1;
      current = { q: qCount, text: line };
    } else {
      // …while "A." answer lines and continuations always attach to the
      // current turn. A turn = the question AND its answer — splitting them
      // would orphan answers from the topic context retrieval depends on.
      if (current) {
        current.text += '\n' + line;
      } else {
        current = { q: 0, text: line };
      }
    }
  }
  if (current) turns.push(current);

  // One Q&A turn = one passage. Lawyers cite by turn, and contradiction
  // detection needs per-turn granularity: merging turns would let a dominant
  // conflict (e.g. "home all night") mask a subtler one in the same passage
  // (e.g. "went to sleep at 10" vs "up until midnight").
  const chunks = [];
  for (const turn of turns) {
    if (turn.text.length > 900) {
      // A single giant turn: split by sentence into readable pieces.
      let piece = '';
      for (const s of turn.text.split(SENTENCE_SPLIT)) {
        if ((piece + ' ' + s).length > 600 && piece) {
          const c = makeChunk(doc, chunks.length, piece, turn.q ? `Q${turn.q}` : '¶');
          chunks.push(c);
          piece = s;
        } else {
          piece = piece ? piece + ' ' + s : s;
        }
      }
      if (piece) {
        const c = makeChunk(doc, chunks.length, piece, turn.q ? `Q${turn.q}` : '¶');
        chunks.push(c);
      }
      continue;
    }
    const ref = turn.q ? `Q${turn.q}` : 'Preamble';
    const c = makeChunk(doc, chunks.length, turn.text, ref);
    if (c.text) chunks.push(c);
  }
  return chunks;
}

function chunkProse(doc, lines) {
  const paragraphs = lines
    .join('\n')
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);

  const chunks = [];
  let buffer = null;
  const flush = () => {
    if (buffer) {
      const c = makeChunk(doc, chunks.length, buffer.text, `¶${chunks.length + 1}`);
      chunks.push(c);
      buffer = null;
    }
  };
  for (const p of paragraphs) {
    if (p.length > 900) {
      flush();
      let piece = '';
      for (const s of p.split(SENTENCE_SPLIT)) {
        if ((piece + ' ' + s).length > 600 && piece) {
          const c = makeChunk(doc, chunks.length, piece, `¶${chunks.length + 1}`);
          chunks.push(c);
          piece = s;
        } else {
          piece = piece ? piece + ' ' + s : s;
        }
      }
      if (piece) {
        const c = makeChunk(doc, chunks.length, piece, `¶${chunks.length + 1}`);
        chunks.push(c);
      }
      continue;
    }
    if (!buffer) buffer = { text: p };
    else if ((buffer.text + '\n' + p).length <= 600) buffer.text += '\n' + p;
    else {
      flush();
      buffer = { text: p };
    }
  }
  flush();
  return chunks;
}

export function chunkDocument(doc) {
  const lines = String(doc.text || '').replace(/\r\n/g, '\n').split('\n');
  const isQA = lines.filter((l) => QA_START.test(l)).length >= 3;
  const chunks = isQA ? chunkQATranscript(doc, lines) : chunkProse(doc, lines);
  return chunks.filter((c) => c.text.length > 20);
}

export function chunkCase(kase) {
  return kase.docs.flatMap((doc) => chunkDocument(doc));
}
