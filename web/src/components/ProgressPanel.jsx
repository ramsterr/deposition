import React, { useEffect, useState } from 'react';

const STAGES = [
  { id: 'chunk', label: 'Chunking transcripts', icon: '⌗' },
  { id: 'retrieve', label: 'Retrieving comparable passages', icon: '⇄' },
  { id: 'classify', label: 'Classifying pairs', icon: '⚖' },
  { id: 'score', label: 'Scoring & applying guardrails', icon: '✓' },
];

export default function ProgressPanel({ kase, events }) {
  const [elapsed, setElapsed] = useState(0);

  useEffect(() => {
    const t0 = Date.now();
    const timer = setInterval(() => setElapsed(Math.round((Date.now() - t0) / 1000)), 500);
    return () => clearInterval(timer);
  }, []);

  const reached = new Set(events.map((e) => e.stage));
  const last = events[events.length - 1];
  const activeStage = last?.stage || 'chunk';

  return (
    <div className="progress-wrap">
      <div className="card progress-card">
        <h2 className="progress-title">
          Analyzing {kase?.docs?.length || ''} transcripts for “{kase?.name || 'your case'}”
        </h2>
        <p className="muted">Witness: {kase?.witness || '—'}</p>

        <ol className="stage-list">
          {STAGES.map((s) => {
            const done = reached.has(s.id) && s.id !== activeStage;
            const active = s.id === activeStage;
            return (
              <li key={s.id} className={`stage ${done ? 'done' : ''} ${active ? 'active' : ''}`}>
                <span className="stage-icon" aria-hidden="true">{s.icon}</span>
                <span className="stage-label">{s.label}</span>
                {done && <span className="stage-check" aria-hidden="true">done</span>}
                {active && <span className="stage-spinner" aria-hidden="true" />}
              </li>
            );
          })}
        </ol>

        <div className="progress-log" aria-live="polite">
          {last ? <p className="progress-current">{last.detail}</p> : (
            <p className="muted">Starting pipeline…</p>
          )}
          <div className="progress-log-lines">
            {events.slice(0, -1).map((e, i) => (
              <div className="log-line" key={i}>· {e.detail}</div>
            ))}
          </div>
        </div>

        <p className="muted progress-elapsed">{elapsed}s elapsed — large cases stream progress live.</p>
      </div>
    </div>
  );
}
