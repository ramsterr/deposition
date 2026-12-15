/**
 * Shared helpers for parsing model replies.
 *
 * Models sometimes wrap JSON in fences, truncate long replies, or drop
 * objects. These helpers keep every reply parser deterministic and safe:
 * fences are stripped, truncated arrays are salvaged object by object, and
 * quotes are checked against the source passage before they are displayed.
 */

export function stripFences(text) {
  const trimmed = String(text).trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/);
  return (fenced ? fenced[1] : trimmed).trim();
}

export function parseError(message) {
  const err = new Error(message);
  err.code = 'LLM_PARSE';
  return err;
}

/** Walk a (possibly truncated) reply and keep every complete JSON object. */
export function salvageJsonObjects(raw) {
  const items = [];
  let i = 0;
  while (i < raw.length) {
    if (raw[i] !== '{') {
      i += 1;
      continue;
    }
    const start = i;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (; i < raw.length; i += 1) {
      const ch = raw[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\' && inString) {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = !inString;
        continue;
      }
      if (inString) continue;
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          i += 1;
          break;
        }
      }
    }
    if (depth !== 0) break;
    try {
      const obj = JSON.parse(raw.slice(start, i));
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) items.push(obj);
    } catch {
      /* skip an object that does not parse */
    }
  }
  return items;
}

export function extractJsonArray(text) {
  const raw = stripFences(text);
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed;
  } catch {
    /* fall through to bracket scan */
  }
  const start = raw.indexOf('[');
  const end = raw.lastIndexOf(']');
  if (start !== -1 && end > start) {
    try {
      return JSON.parse(raw.slice(start, end + 1));
    } catch {
      /* truncated or malformed array — salvage complete objects below */
    }
  }
  const salvaged = salvageJsonObjects(raw);
  if (salvaged.length) return salvaged;
  if (start !== -1) throw parseError('LLM returned malformed JSON');
  throw parseError('LLM did not return a JSON array');
}

export function verbatimOk(passageText, phrase) {
  if (!phrase) return null; // absent is fine
  const norm = (s) => s.replace(/\s+/g, ' ').trim().toLowerCase();
  if (phrase.length > 140) return false;
  return norm(passageText).includes(norm(phrase));
}
