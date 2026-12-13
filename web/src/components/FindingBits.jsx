import React from 'react';

export const TYPE_META = {
  direct: {
    label: 'Direct',
    cls: 'type-direct',
    blurb: 'Flatly opposed statements — both cannot be true on their face.',
  },
  inferential: {
    label: 'Inferential',
    cls: 'type-inferential',
    blurb: 'Fine alone, impossible together — needs a short chain of reasoning.',
  },
  false_positive: {
    label: 'False positive',
    cls: 'type-fp',
    blurb: 'Looks like a clash, but rounding, hedging, or imprecision dissolves it.',
  },
  consistent: {
    label: 'Consistent',
    cls: 'type-consistent',
    blurb: 'Same fact said the same way — the witness did not change the story.',
  },
};

export function band(conf) {
  if (conf >= 75) return 'High';
  if (conf >= 50) return 'Moderate';
  return 'Low';
}

export function confidenceClass(conf) {
  if (conf >= 75) return 'conf-high';
  if (conf >= 50) return 'conf-moderate';
  return 'conf-low';
}

export function fmtPoints(p) {
  const n = Number(p);
  const sign = n > 0 ? '+' : n < 0 ? '−' : '';
  return `${sign}${Math.abs(n).toFixed(1)}`;
}

export function TypeChip({ type, dot = true }) {
  const meta = TYPE_META[type];
  if (!meta) return null;
  return (
    <span className={`chip ${meta.cls}`}>
      {dot && <span className="chip-dot" aria-hidden="true" />}
      {meta.label}
    </span>
  );
}

export function ConfidenceMeter({ conf }) {
  return (
    <div className={`conf ${confidenceClass(conf)}`}>
      <div className="conf-bar" role="img" aria-label={`Confidence ${conf} of 100`}>
        <div className="conf-fill" style={{ width: `${conf}%` }} />
      </div>
      <span className="conf-num">
        {conf}
        <span className="conf-frac">/100</span>
      </span>
      <span className="conf-band">{band(conf)}</span>
    </div>
  );
}

/** Find a phrase in text without being thrown off by whitespace changes. */
export function phraseIndex(text, phrase) {
  if (!phrase) return -1;
  const tokens = phrase.trim().split(/\s+/).filter(Boolean).map((t) =>
    t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  );
  if (!tokens.length) return -1;
  const re = new RegExp(tokens.join('\\s+'), 'i');
  const m = re.exec(text);
  return m ? { start: m.index, end: m.index + m[0].length } : -1;
}

export function Highlighted({ text, keyPhrase }) {
  if (!keyPhrase) return <>{text}</>;
  const hit = phraseIndex(text, keyPhrase);
  if (hit === -1) return <>{text}</>;
  return (
    <>
      {text.slice(0, hit.start)}
      <mark>{text.slice(hit.start, hit.end)}</mark>
      {text.slice(hit.end)}
    </>
  );
}

export function BreakdownTable({ breakdown, note }) {
  return (
    <div className="breakdown-wrap">
      {note && <p className="muted breakdown-note">{note}</p>}
      <table className="breakdown">
        <thead>
          <tr>
            <th>Feature</th>
            <th>Evidence</th>
            <th className="num">Contribution</th>
          </tr>
        </thead>
        <tbody>
          {breakdown.map((row, i) => (
            <tr key={i}>
              <td className="feature-name">{row.feature}</td>
              <td>{row.evidence}</td>
              <td className={`num pts ${row.points > 0 ? 'pts-pos' : row.points < 0 ? 'pts-neg' : ''}`}>
                {fmtPoints(row.points)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
