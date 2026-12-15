import React, { useState } from 'react';
import DocumentReader from './DocumentReader.jsx';
import {
  TYPE_META,
  TypeChip,
  ConfidenceMeter,
  BreakdownTable,
  Highlighted,
  fmtPoints,
} from './FindingBits.jsx';
import { GavelIcon, LawBookIcon, ScalesIcon, OrnamentRule } from './LegalIcons.jsx';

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

function FindingCard({ entry, dismissed, onOpenDocument }) {
  const [open, setOpen] = useState(false);
  const meta = TYPE_META[entry.type];
  return (
    <article
      className={`finding ${dismissed ? 'finding-dismissed' : ''} ${
        entry.type === 'inferential' ? 'inferential-spine' : ''
      }`}
    >
      <div className="finding-head">
        <div className="finding-title">
          <TypeChip type={entry.type} />
          <h3 className="finding-subject">{entry.subject}</h3>
        </div>
        <ConfidenceMeter conf={entry.confidence} />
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
          {open ? 'Hide score arithmetic' : 'Why this score?'}
        </button>
        {onOpenDocument && (
          <button
            className="btn btn-ghost btn-small"
            onClick={() => onOpenDocument(entry.passageA.docId)}
          >
            Read in context
          </button>
        )}
        {dismissed && (
          <span className="muted dismissal-tag">
            {entry.type === 'consistent'
              ? 'Filtered — witness said the same thing, no contradiction'
              : 'Dismissed as false positive — kept out of the main view'}
          </span>
        )}
      </div>
      {open && (
        <BreakdownTable
          breakdown={entry.breakdown}
          note={
            dismissed
              ? 'This number is confidence in the dismissal, built from the same local features.'
              : null
          }
        />
      )}
      <span className="visually-hidden">{meta.label}</span>
    </article>
  );
}

function StatCard({ count, type }) {
  const meta = TYPE_META[type];
  return (
    <div className={`stat ${meta.cls}`}>
      <div className="stat-count">{count}</div>
      <div className="stat-label">
        <TypeChip type={type} />
        <p className="stat-blurb">{meta.blurb}</p>
      </div>
    </div>
  );
}

export default function ResultsView({ result, onNewCase, onBackToSessions }) {
  const [filter, setFilter] = useState('all');
  const [showDismissed, setShowDismissed] = useState(false);
  const [showFiltered, setShowFiltered] = useState(false);
  const [tab, setTab] = useState('findings');

  const direct = result.findings.filter((f) => f.type === 'direct');
  const inferential = result.findings.filter((f) => f.type === 'inferential');
  const falsePositives = result.falsePositives || [];
  const filtered = result.filtered || [];
  const docs = result.docs || [];
  const method = result.meta?.method || result.method || 'pairwise';
  const methodLabel = method === 'rag' ? 'RAG' : 'Pair-wise';
  const shown =
    filter === 'direct' ? direct : filter === 'inferential' ? inferential : result.findings;

  const openDocument = (docId) => {
    setTab('documents');
    window.setTimeout(() => {
      const el = document.querySelector(`.doc-side-btn[data-doc-id="${CSS.escape(docId || '')}"]`);
      el?.click();
    }, 50);
  };

  const exportReport = () => {
    const lines = [
      'CrossCheck — contradiction report',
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
      `Method: ${methodLabel}${result.meta.methodNote ? ` — ${result.meta.methodNote}` : ''}`,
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
        `  Score breakdown: ${e.breakdown
          .map((r) => `${r.feature} ${fmtPoints(r.points)} (${r.evidence})`)
          .join('; ')}`,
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
      {onBackToSessions && (
        <button className="back-link" onClick={onBackToSessions}>
          ← Back to past sessions
        </button>
      )}

      <div className="results-head">
        <div>
          <span className="eyebrow">
            Review record · {new Date(result.createdAt).toLocaleDateString(undefined, {
              month: 'long',
              day: 'numeric',
              year: 'numeric',
            })}
          </span>
          <h1>{result.caseName}</h1>
          <p className="muted">
            Witness: {result.witness} · {result.meta.docs} transcripts ·{' '}
            {result.meta.chunks} passages ·{' '}
            {method === 'rag'
              ? `${result.meta.targets} passages checked against ${result.meta.contextLinks} retrieved context links`
              : `${result.meta.candidates} pairs compared`}{' '}
            · {methodLabel} method ·{' '}
            {(result.meta.elapsedMs / 1000).toFixed(1)}s
            {result.mode === 'llm' && result.provider
              ? ` · ${result.provider.label}: ${result.provider.detail}`
              : result.mode === 'heuristic-fallback'
                ? ` · heuristic fallback — LLM unavailable${
                    result.meta.llmError ? ` (${result.meta.llmError})` : ''
                  }`
                : ' · heuristic-only mode (no LLM configured)'}
            {result.meta.methodNote ? ` · ${result.meta.methodNote}` : ''}
          </p>
        </div>
        <div className="results-actions">
          <button className="btn btn-ghost" onClick={exportReport}>
            Export report
          </button>
          <button className="btn btn-primary" onClick={onNewCase}>
            <GavelIcon size={16} strokeWidth={2.2} />
            New case
          </button>
        </div>
      </div>

      <div className="results-tabs" role="tablist" aria-label="Result views">
        <button
          role="tab"
          aria-selected={tab === 'findings'}
          className={`results-tab ${tab === 'findings' ? 'tab-on' : ''}`}
          onClick={() => setTab('findings')}
        >
          <ScalesIcon size={17} strokeWidth={2.2} />
          Findings
          <span className="tab-count">{result.findings.length}</span>
        </button>
        <button
          role="tab"
          aria-selected={tab === 'documents'}
          className={`results-tab ${tab === 'documents' ? 'tab-on' : ''}`}
          onClick={() => setTab('documents')}
        >
          <LawBookIcon size={17} strokeWidth={2.2} />
          Documents
          <span className="tab-count">{docs.length}</span>
        </button>
      </div>

      {tab === 'findings' ? (
        <div role="tabpanel" aria-label="Findings">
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
              <FindingCard
                key={entry.id}
                entry={entry}
                onOpenDocument={docs.length ? openDocument : null}
              />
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
              <span className="dismissed-caret" aria-hidden="true">
                {showDismissed ? '⌃' : '⌄'}
              </span>
            </button>
            {showDismissed && (
              <div className="dismissed-list">
                {falsePositives.length === 0 && (
                  <div className="card empty-state">
                    Nothing was dismissed as a false positive for this case.
                  </div>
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
              <span className="dismissed-caret" aria-hidden="true">
                {showFiltered ? '⌃' : '⌄'}
              </span>
            </button>
            {showFiltered && (
              <div className="dismissed-list">
                {filtered.length === 0 && (
                  <div className="card empty-state">
                    No consistent pairs were filtered for this case.
                  </div>
                )}
                {filtered.map((entry) => (
                  <FindingCard key={entry.id} entry={entry} dismissed />
                ))}
              </div>
            )}
          </section>

          <div className="ornament-line methodology-ornament" aria-hidden="true">
            <OrnamentRule />
          </div>
          <p className="muted methodology">
            {method === 'rag'
              ? 'RAG mode retrieved context for each passage and let the model generate conflicts; any cited pair still has to survive CrossCheck’s local scoring and guardrails.'
              : 'Confidence scores are produced by CrossCheck’s local rules (topic overlap, negation contrast, value conflicts, hedging, classifier agreement) — the model contributes only a categorical label and rationale, never a number.'}
          </p>
        </div>
      ) : (
        <div role="tabpanel" aria-label="Documents">
          <DocumentReader result={result} />
        </div>
      )}
    </div>
  );
}
