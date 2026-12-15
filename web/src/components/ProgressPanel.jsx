import React, { useEffect, useState } from 'react';
import { ScalesIcon, GavelIcon, LawBookIcon, DocketIcon, OrnamentRule } from './LegalIcons.jsx';

const STAGES_BY_METHOD = {
  pairwise: [
    { id: 'chunk', label: 'Chunking transcripts', hint: 'Splitting Q&A into passages', Icon: LawBookIcon },
    { id: 'retrieve', label: 'Retrieving comparable passages', hint: 'Cross-transcript candidate pairs', Icon: DocketIcon },
    { id: 'classify', label: 'Classifying pairs', hint: 'Direct / inferential / false positive', Icon: GavelIcon },
    { id: 'score', label: 'Scoring & applying guardrails', hint: 'Local rules, visible arithmetic', Icon: ScalesIcon },
  ],
  rag: [
    { id: 'chunk', label: 'Chunking transcripts', hint: 'Splitting Q&A into passages', Icon: LawBookIcon },
    { id: 'retrieve', label: 'Retrieving context per passage', hint: 'Closest matches from other transcripts', Icon: DocketIcon },
    { id: 'classify', label: 'Generating findings with RAG', hint: 'Each passage checked against its retrieved context', Icon: GavelIcon },
    { id: 'score', label: 'Scoring & applying guardrails', hint: 'Local rules, visible arithmetic', Icon: ScalesIcon },
  ],
};

export default function ProgressPanel({ kase, events, method }) {
  const [elapsed, setElapsed] = useState(0);
  const effectiveMethod = method === 'rag' ? 'rag' : 'pairwise';
  const STAGES = STAGES_BY_METHOD[effectiveMethod];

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
        <span className="eyebrow">Review in progress</span>
        <h2 className="progress-title">
          Weighing {kase?.docs?.length || ''} transcripts for “{kase?.name || 'your case'}”
        </h2>
        <p className="muted">
          Witness: {kase?.witness || '—'} · Method: {effectiveMethod === 'rag' ? 'RAG' : 'Pair-wise'}
        </p>

        <div className="progress-ornament" aria-hidden="true">
          <OrnamentRule />
        </div>

        <ol className="stage-list">
          {STAGES.map((s, i) => {
            const done = reached.has(s.id) && s.id !== activeStage;
            const active = s.id === activeStage;
            const { Icon } = s;
            return (
              <li key={s.id} className={`stage ${done ? 'done' : ''} ${active ? 'active' : ''}`}>
                <span className="stage-marker" aria-hidden="true">
                  {done ? '✓' : String(i + 1).padStart(2, '0')}
                </span>
                <span className="stage-icon" aria-hidden="true">
                  <Icon size={19} strokeWidth={2.2} />
                </span>
                <span className="stage-copy">
                  <span className="stage-label">{s.label}</span>
                  <span className="stage-hint">{s.hint}</span>
                </span>
                {active && <span className="stage-spinner" aria-hidden="true" />}
              </li>
            );
          })}
        </ol>

        <div className="progress-log" aria-live="polite">
          {last ? (
            <p className="progress-current">{last.detail}</p>
          ) : (
            <p className="muted">Starting pipeline…</p>
          )}
          <div className="progress-log-lines">
            {events.slice(0, -1).map((e, i) => (
              <div className="log-line" key={i}>
                · {e.detail}
              </div>
            ))}
          </div>
        </div>

        <p className="muted progress-elapsed">
          {elapsed}s elapsed — large cases stream progress live. The record stays open.
        </p>
      </div>
    </div>
  );
}
