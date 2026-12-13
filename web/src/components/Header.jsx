import React from 'react';
import { ScalesIcon, DocketIcon } from './LegalIcons.jsx';

export function ProviderChip({ provider, onConfigure }) {
  if (!provider) {
    return <span className="provider-chip provider-loading">Checking LLM…</span>;
  }
  const { active } = provider;
  const cls = active.configured ? 'provider-ok' : 'provider-warn';
  return (
    <button
      type="button"
      className={`provider-chip ${cls}`}
      onClick={onConfigure}
      title={
        active.configured
          ? `${active.label} — ${active.detail || 'ready'} · click to change`
          : `${active.hint || 'No LLM configured'} · click to configure`
      }
    >
      <span className="provider-dot" aria-hidden="true" />
      {active.label}
      <span className="chip-caret" aria-hidden="true">▾</span>
    </button>
  );
}

export default function Header({
  provider,
  view,
  caseName,
  onNewCase,
  onConfigure,
  onNavigate,
}) {
  const inReview = view === 'setup' || view === 'analyzing' || view === 'results';

  return (
    <header className="topbar wood">
      <div className="topbar-inner">
        <button
          type="button"
          className="brand"
          onClick={() => onNavigate('setup')}
          aria-label="CrossCheck — back to review"
        >
          <span className="brand-mark" aria-hidden="true">
            <ScalesIcon size={25} strokeWidth={2.1} />
          </span>
          <span className="brand-text">
            <span className="brand-name">CrossCheck</span>
            <span className="brand-sub">Deposition contradiction finder</span>
          </span>
        </button>

        <nav className="topnav" aria-label="Primary">
          <button
            type="button"
            className={`topnav-link ${inReview ? 'topnav-on' : ''}`}
            onClick={() => onNavigate('setup')}
            aria-current={inReview ? 'page' : undefined}
          >
            Review
          </button>
          <button
            type="button"
            className={`topnav-link ${view === 'archive' ? 'topnav-on' : ''}`}
            onClick={() => onNavigate('archive')}
            aria-current={view === 'archive' ? 'page' : undefined}
          >
            <DocketIcon size={15} strokeWidth={2.2} />
            Past sessions
          </button>
        </nav>

        <div className="topbar-right">
          {view !== 'setup' && caseName && (
            <span className="case-crumb" title={caseName}>
              {caseName}
            </span>
          )}
          {onNewCase && (
            <button className="btn btn-ghost btn-small" onClick={onNewCase}>
              New case
            </button>
          )}
          <ProviderChip provider={provider} onConfigure={onConfigure} />
        </div>
      </div>
    </header>
  );
}
