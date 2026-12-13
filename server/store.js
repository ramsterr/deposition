import { randomUUID } from 'node:crypto';

/** In-memory case store. A case = one witness + 2+ transcript documents. */
const cases = new Map();

export function createCase({ name, witness, docs }) {
  const id = randomUUID().slice(0, 8);
  const record = {
    id,
    name: name || 'Untitled case',
    witness: witness || 'Unknown witness',
    createdAt: new Date().toISOString(),
    docs: docs.map((d, i) => ({ ...d, id: `d${i + 1}` })),
    result: null,
  };
  cases.set(id, record);
  return record;
}

export function getCase(id) {
  return cases.get(id) || null;
}

export function saveResult(id, result) {
  const record = cases.get(id);
  if (record) record.result = result;
  return record;
}
