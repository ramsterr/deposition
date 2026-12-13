import React, { useState } from 'react';

const TYPE_META = {
  direct: { label: 'Direct', cls: 'type-direct', blurb: 'Flatly opposed statements — cannot both be true on their face.' },
  inferential: { label: 'Inferential', cls: 'type-inferential', blurb: 'Fine alone, impossible together — needs a short chain of reasoning.' },
  false_positive: { label: 'False positive', cls: 'type-fp', blurb: 'Looked like a clash, but rounding, hedging, or imprecision dissolves it.' },
  consistent: { label: 'Consistent', cls: 'type-consistent', blurb: 'Same fact said the same way — the witness did not change the story.' },
};

function band(conf) {
  if (conf >= 75) return 'High';
  if (conf >= 50) return 'Moderate';
  return 'Low';
}

function confidenceClass(conf) {
  if (conf >= 75) return 'conf-high';
  if (conf >= 50) return 'conf-moderate';
  return 'conf-low';
}

function fmtPoints(p) {
  const n = Number(p);
  const sign = n > 0 ? '+' : n < 0 ? '−' : '';
  return `${sign}${Math.abs(n).toFixed(1)}`;
}

function Highlighted({ text, keyPhrase }) {
  if (!keyPhrase) return <>{text}</>;
  const norm = (s) => s.replace(/\s+/g, ' ').trim();
  const idx = norm(text).toLowerCase().indexOf(norm(keyPhrase).toLowerCase());
  if (idx === -1) return <>{text}</>;
  const before = norm(text).slice(0, idx);
  const after = norm(text).slice(idx + norm(keyPhrase).length);
  return (
    <>
      {before}
      <mark>{keyPhrase}</mark>
      {after}
    </>
  );
}

function PassagePanel({ passage, side }) {
  return (
    <div className={`passage passage-${side.toLowerCase()}`}>
      <div className="passage-head">
        <span className="passage-side">{side}</span>
        <span className="passage-src" title={passage.docName}>
          {passage.docName} · {passage.ref}
        </span>
      </div>
      <p className="passage-text">
        <Highlighted text={passage.text} keyPhrase={passage.keyPhrase} />
      </p>
    </div>
  );
}

function ConfidenceMeter({ conf, type }) {
  return (
    <div className={`conf ${confidenceClass(conf)}`}>
      <div className="conf-bar" role="img" aria-label={`Confidence ${conf} of 100`}>
        <div className="conf-fill" style={{ width: `${conf}%` }} />
      </div>
      <span className="conf-num">{conf}<span className="conf-frac">/100</span></span>
      <span className="conf-band">{band(conf)}</span>
    </div>
  );
}

function BreakdownTable({ breakdown }) {
  return (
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
  );
}

function FindingCard({ entry, dismissed }) {
  const [open, setOpen] = useState(false);
  const meta = TYPE_META[entry.type];
  const spineClass = entry.type === 'inferential' ? 'inferential-spine' : '';
  return (
    <article className={`finding ${dismissed ? 'finding-dismissed' : ''} ${spineClass}`}>
      <div className="finding-head">
        <div className="finding-title">
          <span className={`chip ${meta.cls}`}>
            <span className="chip-dot" aria-hidden="true" />
            {meta.label}
          </span>
          <h3 className="finding-subject">{entry.subject}</h3>
        </div>
        <ConfidenceMeter conf={entry.confidence} type={entry.type} />
      </div>

      <div className="passage-grid">
        <PassagePanel passage={entry.passageA} side="A" />
        <PassagePanel passage={entry.passageB} side="B" />
      </div>

      {entry.rationale && (
        <p className="rationale">
          <span className="rationale-tag">Analyst note</span>
          {entry.rationale}
        </p>
      )}

      {entry.guardrails?.length > 0 && (
        <div className="guardrail-note">
          {entry.guardrails.map((g, i) => (
            <p key={i}>
              <strong>Guardrail · {g.rule}:</strong> {g.detail}
            </p>
          ))}
        </div>
      )}

      <div className="finding-foot">
        <button
          className="btn btn-ghost btn-small"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open ? 'Hide' : 'Why this score?'}
        </button>
        {dismissed && (
          <span className="muted dismissal-tag">
            {entry.type === 'consistent'
              ? 'Filtered — witness said the same thing, no contradiction'
              : 'Dismissed as false positive — kept out of the main view'}
          </span>
        )}
      </div>
      {open && (
        <div className="breakdown-wrap">
          {dismissed && (
            <p className="muted breakdown-note">
              This number is the system’s confidence in the <em>dismissal</em>, built from the
              same local features.
            </p>
          )}
          <BreakdownTable breakdown={entry.breakdown} />
        </div>
      )}
    </article>
  );
}

function StatCard({ count, type }) {
  const meta = TYPE_META[type];
  return (
    <div className={`stat ${meta.cls}`}>
      <div className="stat-count">{count}</div>
      <div className="stat-label">
        <span className={`chip ${meta.cls}`}>
          <span className="chip-dot" aria-hidden="true" />
          {meta.label}
        </span>
        <p className="stat-blurb">{meta.blurb}</p>
      </div>
    </div>
  );
}

export default function ResultsView({ result, onNewCase }) {
  const [filter, setFilter] = useState('all');
  const [showDismissed, setShowDismissed] = useState(false);
  const [showFiltered, setShowFiltered] = useState(false);

  const direct = result.findings.filter((f) => f.type === 'direct');
  const inferential = result.findings.filter((f) => f.type === 'inferential');
  const falsePositives = result.falsePositives || [];
  const filtered = result.filtered || [];
  const shown =
    filter === 'direct' ? direct : filter === 'inferential' ? inferential : result.findings;

  const exportReport = () => {
    const lines = [
      `CrossCheck — contradiction report`,
      `Case: ${result.caseName}`,
      `Witness: ${result.witness}`,
      `Generated: ${new Date(result.createdAt).toLocaleString()}`,
      `Mode: ${
        result.mode === 'llm' && result.provider
          ? `${result.provider.label} (${result.provider.detail})`
          : result.mode === 'heuristic-fallback'
            ? `heuristic fallback — LLM unavailable${result.meta.llmError ? ` (${result.meta.llmError})` : ''}`
            : 'heuristic-only (no LLM configured)'
      }`,
      `Documents compared: ${result.meta.docNames.join('  |  ')}`,
      '',
      '=== FINDINGS ===',
      '',
    ];
    const renderEntry = (e, suffix) =>
      [
        `-- [${TYPE_META[e.type].label}${suffix}] ${e.subject} — confidence ${e.confidence}/100`,
        `  A (${e.passageA.docName} ${e.passageA.ref}): ${e.passageA.text.replace(/\s+/g, ' ')}`,
        `  B (${e.passageB.docName} ${e.passageB.ref}): ${e.passageB.text.replace(/\s+/g, ' ')}`,
        `  Note: ${e.rationale}`,
        `  Score breakdown: ${e.breakdown.map((r) => `${r.feature} ${fmtPoints(r.points)} (${r.evidence})`).join('; ')}`,
        '',
      ].join('\n');
    for (const e of result.findings) lines.push(renderEntry(e, ''));
    lines.push('=== DISMISSED AS FALSE POSITIVES ===', '');
    for (const e of falsePositives) lines.push(renderEntry(e, ' (false positive)'));
    lines.push('=== FILTERED — CONSISTENT, NO CONTRADICTION ===', '');
    for (const e of filtered) lines.push(renderEntry(e, ' (filtered)'));

    const blob = new Blob([lines.join('\n')], { type: 'text/plain' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `crosscheck-report-${result.caseId || 'case'}.txt`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  return (
    <div className="results">
      <div className="results-head">
        <div>
          <h1>{result.caseName}</h1>
          <p className="muted">
            Witness: {result.witness} · {result.meta.docs} transcripts ·{' '}
            {result.meta.chunks} passages · {result.meta.candidates} pairs compared ·{' '}
            {(result.meta.elapsedMs / 1000).toFixed(1)}s
            {result.mode === 'llm' && result.provider
              ? ` · ${result.provider.label}: ${result.provider.detail}`
              : result.mode === 'heuristic-fallback'
                ? ` · heuristic fallback — LLM unavailable${result.meta.llmError ? ` (${result.meta.llmError})` : ''}`
                : ' · heuristic-only mode (no LLM configured)'}
          </p>
        </div>
        <div className="results-actions">
          <button className="btn btn-ghost" onClick={exportReport}>
            ⤓ Export report
          </button>
          <button className="btn btn-primary" onClick={onNewCase}>
            New case
          </button>
        </div>
      </div>

      <div className="stat-row">
        <StatCard count={direct.length} type="direct" />
        <StatCard count={inferential.length} type="inferential" />
        <StatCard count={falsePositives.length} type="false_positive" />
        <StatCard count={filtered.length} type="consistent" />
      </div>

      <div className="filter-row">
        <span className="muted">Showing</span>
        {[
          ['all', `All findings (${result.findings.length})`],
          ['direct', `Direct (${direct.length})`],
          ['inferential', `Inferential (${inferential.length})`],
        ].map(([id, label]) => (
          <button
            key={id}
            className={`filter-chip ${filter === id ? 'filter-on' : ''}`}
            onClick={() => setFilter(id)}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="findings-list">
        {shown.length === 0 && (
          <div className="card empty-state">
            No findings in this category. Either the witness was consistent here, or the
            transcripts don’t overlap on enough shared facts to compare.
          </div>
        )}
        {shown.map((entry) => (
          <FindingCard key={entry.id} entry={entry} />
        ))}
      </div>

      <section className="dismissed-section">
        <button
          className="dismissed-toggle"
          aria-expanded={showDismissed}
          onClick={() => setShowDismissed(!showDismissed)}
        >
          <span>
            Dismissed as false positives — {falsePositives.length}
            <span className="muted"> (looked like a clash; it dissolves under scrutiny)</span>
          </span>
          <span className="dismissed-caret" aria-hidden="true">{showDismissed ? '⌃' : '⌄'}</span>
        </button>
        {showDismissed && (
          <div className="dismissed-list">
            {falsePositives.length === 0 && (
              <div className="card empty-state">Nothing was dismissed as a false positive for this case.</div>
            )}
            {falsePositives.map((entry) => (
              <FindingCard key={entry.id} entry={entry} dismissed />
            ))}
          </div>
        )}
      </section>

      <section className="dismissed-section">
        <button
          className="dismissed-toggle"
          aria-expanded={showFiltered}
          onClick={() => setShowFiltered(!showFiltered)}
        >
          <span>
            Filtered — consistent, no contradiction — {filtered.length}
            <span className="muted"> (the witness said the same thing both times)</span>
          </span>
          <span className="dismissed-caret" aria-hidden="true">{showFiltered ? '⌃' : '⌄'}</span>
        </button>
        {showFiltered && (
          <div className="dismissed-list">
            {filtered.length === 0 && (
              <div className="card empty-state">No consistent pairs were filtered for this case.</div>
            )}
            {filtered.map((entry) => (
              <FindingCard key={entry.id} entry={entry} dismissed />
            ))}
          </div>
        )}
      </section>

      <p className="muted methodology">
        Confidence scores are produced by CrossCheck’s local rules (topic overlap, negation
        contrast, value conflicts, hedging, classifier agreement) — the model contributes only
        a categorical label and rationale, never a number.
      </p>
    </div>
  );
}
