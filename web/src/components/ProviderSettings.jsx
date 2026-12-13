import React, { useEffect, useState } from 'react';
import { setProvider, listModels } from '../api.js';

const ORDER = ['opencode', 'anthropic', 'claude-code', 'heuristic'];

/**
 * Provider picker modal — opened from the header chip. Lets the user switch
 * between OpenCode API (paste a key, pick a model), Anthropic API, the local
 * Claude Code CLI login, or heuristic-only — with no server restart. Keys are
 * validated server-side before they are applied and kept in memory only.
 */
export default function ProviderSettings({ provider, onClose, onSaved }) {
  const available = provider?.available || [];
  const byId = Object.fromEntries(available.map((p) => [p.id, p]));
  const active = provider?.active;

  const firstUsable =
    active?.configured && active.id !== 'heuristic'
      ? active.id
      : available.find((p) => p.configured && p.id !== 'heuristic')?.id || 'opencode';

  const [choice, setChoice] = useState(firstUsable);
  const [apiKey, setApiKey] = useState('');
  const [model, setModel] = useState('');
  const [gateway, setGateway] = useState('zen');
  const [models, setModels] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const current = byId[choice] || {};
  const needsKey = choice === 'opencode' || choice === 'anthropic';

  // Suggest real model ids from the gateway when an OpenCode key is usable.
  useEffect(() => {
    if (choice !== 'opencode' || models || !byId.opencode?.configured) return;
    listModels()
      .then((m) => setModels(Array.isArray(m) ? m : []))
      .catch(() => setModels([]));
  }, [choice]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const body = { id: choice };
      if (apiKey.trim()) body.apiKey = apiKey.trim();
      if (model.trim()) body.model = model.trim();
      if (choice === 'opencode') body.gateway = gateway;
      onSaved(await setProvider(body));
    } catch (err) {
      setError(err.message || 'Could not save the provider.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" role="dialog" aria-modal="true" aria-label="LLM provider" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h2>LLM provider</h2>
          <button className="btn btn-ghost" onClick={onClose} aria-label="Close">✕</button>
        </div>
        <p className="modal-sub">Choose how CrossCheck calls a model — applies immediately, no restart.</p>

        <div className="provider-options">
          {ORDER.filter((id) => byId[id]).map((id) => {
            const p = byId[id];
            return (
              <label key={id} className={`provider-option ${choice === id ? 'selected' : ''}`}>
                <input
                  type="radio"
                  name="llm-provider"
                  checked={choice === id}
                  onChange={() => {
                    setChoice(id);
                    setApiKey('');
                    setError(null);
                  }}
                />
                <span className="po-main">
                  <span className="po-label">{p.label}</span>
                  {id !== 'heuristic' && (
                    <span className={`po-status ${p.configured ? 'ok' : ''}`}>
                      {p.configured ? '✓ configured' : 'not configured'}
                    </span>
                  )}
                </span>
                <span className="po-hint">{p.hint}</span>
              </label>
            );
          })}
        </div>

        {needsKey && (
          <div className="provider-fields">
            <label className="field">
              <span className="field-label">
                API key{current.configured && !apiKey ? ' (configured — leave blank to keep)' : ''}
              </span>
              <input
                type="password"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={choice === 'opencode' ? 'OpenCode API key' : 'Anthropic API key'}
                autoComplete="off"
              />
            </label>
            <label className="field">
              <span className="field-label">Model</span>
              {choice === 'opencode' && models && models.length > 0 ? (
                <select
                  value={model ? `${gateway}:${model}` : ''}
                  onChange={(e) => {
                    const v = e.target.value;
                    // Route the chat call to the gateway that serves the model:
                    // Zen and Go are separate catalogs on separate endpoints.
                    if (!v) {
                      setModel('');
                      return;
                    }
                    const sep = v.indexOf(':');
                    setGateway(v.slice(0, sep));
                    setModel(v.slice(sep + 1));
                  }}
                >
                  <option value="">Default ({current.detail || 'minimax-m3'})</option>
                  <optgroup label={`Zen — ${models.filter((m) => m.gateways.includes('zen')).length} models`}>
                    {models.filter((m) => m.gateways.includes('zen')).map((m) => (
                      <option key={`zen:${m.id}`} value={`zen:${m.id}`}>
                        {m.id}
                      </option>
                    ))}
                  </optgroup>
                  <optgroup label={`Go — ${models.filter((m) => m.gateways.includes('go')).length} models`}>
                    {models.filter((m) => m.gateways.includes('go')).map((m) => (
                      <option key={`go:${m.id}`} value={`go:${m.id}`}>
                        {m.id}
                      </option>
                    ))}
                  </optgroup>
                </select>
              ) : (
                <input
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  placeholder={current.detail || 'model id'}
                  list="model-suggestions"
                />
              )}
              {choice === 'opencode' && (
                <span className="po-hint">
                  Requests route to: {gateway === 'go' ? 'Go gateway (subscription)' : 'Zen gateway (balance)'}
                  {model ? ` — ${model}` : ' — default model'}
                </span>
              )}
            </label>
          </div>
        )}

        {choice === 'claude-code' && (
          <div className="provider-fields">
            <label className="field">
              <span className="field-label">Model (optional)</span>
              <input
                value={model}
                onChange={(e) => setModel(e.target.value)}
                placeholder="blank = your subscription default"
              />
            </label>
          </div>
        )}

        {choice === 'heuristic' && (
          <p className="modal-note">
            No model calls at all — classification uses the local rules only, and findings are
            clearly labeled heuristic mode.
          </p>
        )}

        {error && (
          <div className="banner banner-error" role="alert">
            {error}
          </div>
        )}

        <div className="modal-actions">
          <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" onClick={save} disabled={busy}>
            {busy ? 'Checking…' : 'Save'}
          </button>
        </div>
        <p className="modal-note">
          Keys entered here are kept in memory for this server process only — never written to
          disk. For persistence, put them in .env (see .env.example).
        </p>
        <datalist id="model-suggestions">
          {(models || []).map((m) => (
            <option key={m.id} value={m.id} />
          ))}
        </datalist>
      </div>
    </div>
  );
}
