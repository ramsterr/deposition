import React from 'react';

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

export default function Header({ provider, view, caseName, onNewCase, onConfigure }) {
  return (
    <header className="topbar">
      <div className="topbar-inner">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">≡</span>
          <div className="brand-text">
            <span className="brand-name">CrossCheck</span>
            <span className="brand-sub">Deposition contradiction finder</span>
          </div>
        </div>
        <div className="topbar-right">
          {view !== 'setup' && caseName && (
            <span className="case-crumb" title={caseName}>
              {caseName}
            </span>
          )}
          {onNewCase && (
            <button className="btn btn-ghost" onClick={onNewCase}>
              New case
            </button>
          )}
          <ProviderChip provider={provider} onConfigure={onConfigure} />
        </div>
      </div>
    </header>
  );
}
