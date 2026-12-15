import React, { useRef, useState } from 'react';
import { SealIcon, GavelIcon, DocketIcon, OrnamentRule, LawBookIcon } from './LegalIcons.jsx';

let docCounter = 0;

function newDoc() {
  docCounter += 1;
  return { key: `doc-${docCounter}`, name: `Deposition ${docCounter}`, text: '', fileName: null };
}

export default function SetupForm({ provider, onCreate, onDemo, onOpenArchive }) {
  const [caseName, setCaseName] = useState('');
  const [witness, setWitness] = useState('');
  const [docs, setDocs] = useState([newDoc(), newDoc()]);
  const [files, setFiles] = useState([]);
  const [submitting, setSubmitting] = useState(false);
  const [methodChoice, setMethodChoice] = useState(null);
  const fileInput = useRef(null);

  const noLLM = provider && provider.active && !provider.active.configured;

  const updateDoc = (key, patch) =>
    setDocs((prev) => prev.map((d) => (d.key === key ? { ...d, ...patch } : d)));

  const removeDoc = (key) =>
    setDocs((prev) => (prev.length > 1 ? prev.filter((d) => d.key !== key) : prev));

  const addDoc = () => setDocs((prev) => [...prev, newDoc()]);

  const attachFiles = (fileList) => {
    const added = [...fileList].map((f) => ({
      key: `file-${f.name}-${f.size}-${Math.random().toString(36).slice(2, 7)}`,
      name: f.name.replace(/\.[^.]+$/, ''),
      file: f,
    }));
    setFiles((prev) => [...prev, ...added]);
  };

  const removeFile = (key) => setFiles((prev) => prev.filter((f) => f.key !== key));

  const totalDocs = docs.filter((d) => d.text.trim()).length + files.length;
  const canAnalyze = totalDocs >= 2 && !submitting;
  const autoMethod = totalDocs > 4 ? 'rag' : 'pairwise';
  const method = methodChoice ?? autoMethod;

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!canAnalyze) return;
    setSubmitting(true);
    try {
      await onCreate({
        name: caseName.trim() || 'Untitled case',
        witness: witness.trim() || 'Unknown witness',
        pastedDocs: docs
          .filter((d) => d.text.trim())
          .map((d) => ({ name: d.name.trim() || 'Pasted document', text: d.text })),
        files: files.map((f) => f.file),
        method,
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="setup">
      <section className="hero">
        <div className="hero-copy">
          <span className="eyebrow">Deposition review · on the record</span>
          <h1>Catch the story changes.</h1>
          <p>
            Put two or more transcripts from the same witness side by side. CrossCheck weighs
            every comparable passage, then separates <strong>direct contradictions</strong>,{' '}
            <strong>inferential contradictions</strong>, and <strong>false positives</strong> a
            lawyer should never see flagged as impeachment material.
          </p>
          <div className="hero-actions">
            <button className="btn btn-primary btn-large" onClick={() => onDemo(method)}>
              <GavelIcon size={18} strokeWidth={2.2} />
              Load the demo case
            </button>
            {onOpenArchive && (
              <button className="btn btn-ghost" onClick={onOpenArchive}>
                <DocketIcon size={17} strokeWidth={2.2} />
                Past sessions
              </button>
            )}
          </div>
          <p className="hero-hint">
            Three seeded depositions — see the whole record work in seconds.
          </p>
        </div>
        <div className="hero-emblem" aria-hidden="true">
          <SealIcon size={190} className="hero-seal" />
          <span className="hero-emblem-caption">In evidentia, veritas</span>
        </div>
      </section>

      <div className="ornament-line" aria-hidden="true">
        <OrnamentRule />
      </div>

      {noLLM && (
        <div className="banner banner-warn">
          <strong>No LLM configured.</strong> {provider.active.hint} Until then, analyses run in{' '}
          <em>heuristic-only mode</em> using the local scoring rules — the demo still works end
          to end.
        </div>
      )}

      <form className="card setup-card" onSubmit={handleSubmit}>
        <div className="card-heading">
          <div>
            <span className="eyebrow">Matter details</span>
            <h2>Open a review</h2>
          </div>
          <LawBookIcon size={30} className="card-heading-icon" />
        </div>

        <div className="field-grid">
          <label className="field">
            <span className="field-label">Case name</span>
            <input
              value={caseName}
              onChange={(e) => setCaseName(e.target.value)}
              placeholder="e.g. Colvin matter — witness review"
            />
          </label>
          <label className="field">
            <span className="field-label">Witness</span>
            <input
              value={witness}
              onChange={(e) => setWitness(e.target.value)}
              placeholder="e.g. Dana R. Colvin"
            />
          </label>
        </div>

        <div className="section-head">
          <h2>Transcripts</h2>
          <span className="muted">
            {totalDocs} usable document{totalDocs === 1 ? '' : 's'} — at least 2 required
          </span>
        </div>

        <div className="doc-list">
          {files.map((f) => (
            <div className="doc-card doc-file" key={f.key}>
              <div className="doc-file-head">
                <span className="doc-file-icon" aria-hidden="true">
                  <LawBookIcon size={20} strokeWidth={2} />
                </span>
                <div className="doc-file-meta">
                  <div className="doc-file-name">{f.name}</div>
                  <div className="muted">
                    {f.file.name} · {Math.max(1, Math.round(f.file.size / 1024))} KB
                  </div>
                </div>
                <button
                  type="button"
                  className="btn btn-ghost btn-small"
                  onClick={() => removeFile(f.key)}
                >
                  Remove
                </button>
              </div>
            </div>
          ))}

          {docs.map((d, i) => (
            <div className="doc-card" key={d.key}>
              <div className="doc-head">
                <input
                  className="doc-name"
                  value={d.name}
                  onChange={(e) => updateDoc(d.key, { name: e.target.value })}
                  placeholder={`Document ${i + 1} name`}
                  aria-label={`Document ${i + 1} name`}
                />
                {docs.length > 1 && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-small"
                    onClick={() => removeDoc(d.key)}
                    aria-label="Remove document"
                  >
                    Remove
                  </button>
                )}
              </div>
              <textarea
                value={d.text}
                onChange={(e) => updateDoc(d.key, { text: e.target.value })}
                placeholder="Paste transcript text here — deposition Q&A format or plain prose…"
                rows={4}
              />
            </div>
          ))}
        </div>

        <div className="doc-actions">
          <button type="button" className="btn btn-ghost" onClick={addDoc}>
            + Add another pasted transcript
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => fileInput.current?.click()}
          >
            Upload transcript files (.txt, .md, .pdf)
          </button>
          <input
            ref={fileInput}
            type="file"
            accept=".txt,.md,.pdf"
            multiple
            hidden
            onChange={(e) => {
              if (e.target.files?.length) attachFiles(e.target.files);
              e.target.value = '';
            }}
          />
        </div>

        <fieldset className="method-fieldset">
          <legend className="field-label">Comparison method</legend>
          <div className="method-options">
            {[
              {
                id: 'rag',
                label: 'Use RAG',
                hint: 'Faster and cheaper for larger cases: checks each passage only against its closest matches.',
              },
              {
                id: 'pairwise',
                label: 'Use pair-wise',
                hint: 'More thorough for small cases: checks every matching passage pair, so larger cases take longer and cost more.',
              },
            ].map((opt) => (
              <label
                key={opt.id}
                className={`method-option ${method === opt.id ? 'selected' : ''}`}
              >
                <input
                  type="radio"
                  name="comparison-method"
                  value={opt.id}
                  checked={method === opt.id}
                  onChange={() => setMethodChoice(opt.id)}
                />
                <span className="method-option-copy">
                  <span className="method-option-head">
                    <span className="method-option-label">{opt.label}</span>
                    {autoMethod === opt.id && <span className="method-badge">Default</span>}
                  </span>
                  <span className="method-option-hint">{opt.hint}</span>
                </span>
              </label>
            ))}
          </div>
          <p className="method-note">
            RAG is selected automatically for more than 4 documents — you can switch before running.
          </p>
        </fieldset>

        <div className="submit-row">
          <button type="submit" className="btn btn-primary btn-large" disabled={!canAnalyze}>
            <GavelIcon size={18} strokeWidth={2.2} />
            {submitting ? 'Starting analysis…' : 'Find contradictions'}
          </button>
          {totalDocs < 2 ? (
            <span className="muted">Add at least two documents to compare.</span>
          ) : (
            <span className="muted">{totalDocs} documents ready for the record.</span>
          )}
        </div>
      </form>
    </div>
  );
}
