import React, { useEffect, useMemo, useState } from 'react';
import { listRuns } from '../api.js';
import { SealIcon, OrnamentRule, DocketIcon, GavelIcon } from './LegalIcons.jsx';

function fmtDate(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function modeLabel(run) {
  if (run.mode === 'llm') return run.provider || 'LLM';
  if (run.mode === 'heuristic-fallback') return 'heuristic fallback';
  return 'local rules only';
}

export default function SessionArchive({ onOpen, onBack }) {
  const [state, setState] = useState({ loading: true, error: null, count: 0, runs: [] });
  const [query, setQuery] = useState('');
  const [opening, setOpening] = useState(null);

  useEffect(() => {
    let alive = true;
    listRuns()
      .then((data) => {
        if (alive) setState({ loading: false, error: null, ...data });
      })
      .catch((err) => {
        if (alive) setState({ loading: false, error: err.message, count: 0, runs: [] });
      });
    return () => {
      alive = false;
    };
  }, []);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return state.runs;
    return state.runs.filter(
      (r) =>
        String(r.caseName || '').toLowerCase().includes(q) ||
        String(r.witness || '').toLowerCase().includes(q)
    );
  }, [query, state.runs]);

  const totals = useMemo(
    () =>
      state.runs.reduce(
        (acc, r) => ({
          findings: acc.findings + (r.findings || 0),
          dismissed: acc.dismissed + (r.falsePositives || 0) + (r.filtered || 0),
        }),
        { findings: 0, dismissed: 0 }
      ),
    [state.runs]
  );

  const open = async (id) => {
    setOpening(id);
    try {
      await onOpen(id);
    } finally {
      setOpening(null);
    }
  };

  return (
    <div className="archive">
      <section className="archive-head">
        <div>
          <span className="eyebrow">The docket</span>
          <h1>Past sessions</h1>
          <p className="muted">
            Every completed review is written to the record — reopen findings, score
            arithmetic, and the source transcripts exactly as they were weighed.
          </p>
        </div>
        <div className="archive-head-actions">
          <button className="btn btn-ghost" onClick={onBack}>
            <GavelIcon size={17} strokeWidth={2.2} />
            New review
          </button>
        </div>
      </section>

      <div className="ornament-line" aria-hidden="true">
        <OrnamentRule />
      </div>

      <div className="archive-stats">
        <div className="archive-stat">
          <span className="archive-stat-num">{state.count}</span>
          <span className="archive-stat-label">Sessions on record</span>
        </div>
        <div className="archive-stat">
          <span className="archive-stat-num">{totals.findings}</span>
          <span className="archive-stat-label">Findings raised</span>
        </div>
        <div className="archive-stat">
          <span className="archive-stat-num">{totals.dismissed}</span>
          <span className="archive-stat-label">Claims dismissed or filtered</span>
        </div>
      </div>

      {state.error && (
        <div className="banner banner-error" role="alert">
          {state.error}
        </div>
      )}

      {state.loading ? (
        <div className="card archive-loading">
          <span className="stage-spinner" aria-hidden="true" />
          Reading the docket…
        </div>
      ) : state.runs.length === 0 ? (
        <div className="card archive-empty">
          <SealIcon size={112} className="archive-empty-seal" />
          <h2>No sessions on the docket yet</h2>
          <p className="muted">
            Run your first review and it will be kept here automatically — even after the tab
            closes or the server restarts.
          </p>
          <button className="btn btn-primary" onClick={onBack}>
            Open a review
          </button>
        </div>
      ) : (
        <>
          <div className="archive-tools">
            <label className="search-field">
              <span className="visually-hidden">Filter sessions</span>
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Filter by case or witness…"
                type="search"
              />
            </label>
            <span className="muted">
              {filtered.length} of {state.runs.length} session
              {state.runs.length === 1 ? '' : 's'}
            </span>
          </div>

          <div className="session-list">
            {filtered.length === 0 && (
              <div className="card empty-state">No session matches “{query}”.</div>
            )}
            {filtered.map((run, i) => (
              <article className="session-row" key={`${run.id}-${run.at || i}`}>
                <div className="session-docket" aria-label="Session number">
                  <DocketIcon size={18} strokeWidth={2} />
                  <span>#{String(state.runs.length - state.runs.indexOf(run)).padStart(3, '0')}</span>
                </div>
                <div className="session-main">
                  <h2 className="session-name">{run.caseName || 'Untitled case'}</h2>
                  <p className="session-meta">
                    {run.witness || 'Unknown witness'} · {fmtDate(run.at)}
                  </p>
                  <div className="session-counts">
                    <span className="count-pill count-direct">
                      {run.findings || 0} finding{(run.findings || 0) === 1 ? '' : 's'}
                    </span>
                    <span className="count-pill count-fp">
                      {run.falsePositives || 0} false positive
                      {(run.falsePositives || 0) === 1 ? '' : 's'}
                    </span>
                    <span className="count-pill count-consistent">
                      {run.filtered || 0} filtered
                    </span>
                    <span className="count-pill count-mode">{modeLabel(run)}</span>
                  </div>
                </div>
                <div className="session-side">
                  {run.elapsedMs ? (
                    <span className="session-elapsed">
                      {(run.elapsedMs / 1000).toFixed(1)}s
                    </span>
                  ) : null}
                  <button
                    className="btn btn-primary btn-small"
                    onClick={() => open(run.id)}
                    disabled={opening === run.id}
                  >
                    {opening === run.id ? 'Opening…' : 'Open session'}
                  </button>
                </div>
              </article>
            ))}
          </div>
        </>
      )}

      <p className="archive-note">
        Sessions are appended to <code>logs/runs.jsonl</code> on this machine and never leave
        it. Source transcripts are stored with each review so the document reader stays
        available later.
      </p>
    </div>
  );
}
