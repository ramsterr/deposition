/**
 * Run history — the missing piece the user just hit: analysis output used to
 * live only in the browser (NDJSON stream) and process memory, so once the
 * tab closed there was nothing to inspect.
 *
 * Every completed analysis is now appended verbatim to logs/runs.jsonl and
 * served back through GET /api/runs (summaries) and GET /api/runs/:id (full
 * record). One JSON object per line; corrupt lines are skipped, never thrown.
 * The file is .gitignored — it contains the user's case text.
 */
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'logs');
const FILE = path.join(DIR, 'runs.jsonl');

export async function logRun(record) {
  await mkdir(DIR, { recursive: true });
  await appendFile(FILE, JSON.stringify(record) + '\n', 'utf8');
}

export async function readRuns() {
  try {
    const raw = await readFile(FILE, 'utf8');
    return raw
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}
