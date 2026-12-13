import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  TYPE_META,
  TypeChip,
  ConfidenceMeter,
  BreakdownTable,
  phraseIndex,
} from './FindingBits.jsx';
import { LawBookIcon, ScalesIcon, OrnamentRule } from './LegalIcons.jsx';

const PRIORITY = { direct: 4, inferential: 3, false_positive: 2, consistent: 1 };
const TYPE_ORDER = ['direct', 'inferential', 'false_positive', 'consistent'];

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Locate a passage in a document, tolerating whitespace and line-break drift. */
function findRange(docText, phrase) {
  const tokens = String(phrase || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map(esc);
  if (!tokens.length) return null;
  const re = new RegExp(tokens.join('\\s+'), 'i');
  const m = re.exec(docText);
  return m ? { start: m.index, end: m.index + m[0].length } : null;
}

function dominantType(entries) {
  let best = 'consistent';
  for (const e of entries) {
    if ((PRIORITY[e.type] || 0) > (PRIORITY[best] || 0)) best = e.type;
  }
  return best;
}

/** Merge overlapping engine passages so the reader never nests highlights. */
function buildSegments(docText, ranges) {
  const sorted = [...ranges].sort((a, b) => a.start - b.start || PRIORITY[b.type] - PRIORITY[a.type]);
  const merged = [];
  for (const r of sorted) {
    const last = merged[merged.length - 1];
    if (last && r.start < last.end) {
      last.end = Math.max(last.end, r.end);
      last.entries.push(r.entry);
      if (PRIORITY[r.type] > PRIORITY[last.type]) last.type = r.type;
    } else {
      merged.push({ ...r, entries: [r.entry] });
    }
  }
  return merged;
}

function DocSegment({ doc, segment, activeTypes, selected, onSelect }) {
  const visible = segment.entries.filter((e) => activeTypes.has(e.type));
  if (!visible.length) return <>{doc.text.slice(segment.start, segment.end)}</>;

  const type = dominantType(visible);
  const lead = [...visible].sort((a, b) => PRIORITY[b.type] - PRIORITY[a.type])[0];
  const raw = doc.text.slice(segment.start, segment.end);
  const hit = phraseIndex(raw, lead.keyPhrase);
  const isSelected =
    selected && selected.docKey === (doc.id || doc.name) && selected.start === segment.start;

  return (
    <mark
      className={`doc-ann ann-${type} ${isSelected ? 'ann-selected' : ''}`}
      data-ann={`${doc.id || doc.name}:${segment.start}`}
      role="button"
      tabIndex={0}
      title={`${TYPE_META[type].label} · ${lead.subject}`}
      aria-label={`${TYPE_META[type].label} annotation: ${lead.subject}`}
      onClick={() => onSelect(doc, segment)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelect(doc, segment);
        }
      }}
    >
      {hit === -1 ? (
        raw
      ) : (
        <>
          {raw.slice(0, hit.start)}
          <span className="doc-keyphrase">{raw.slice(hit.start, hit.end)}</span>
          {raw.slice(hit.end)}
        </>
      )}
    </mark>
  );
}

function InspectorEntry({ entry, currentDoc, onJumpToDoc }) {
  const [open, setOpen] = useState(false);
  const counterpart =
    entry.passageA.docId === currentDoc?.id || entry.passageA.docName === currentDoc?.name
      ? entry.passageB
      : entry.passageA;
  const meta = TYPE_META[entry.type];

  return (
    <article className="inspector-entry">
      <div className="inspector-entry-head">
        <TypeChip type={entry.type} />
        <span className="inspector-conf">
          {entry.confidence}
          <span className="conf-frac">/100</span>
        </span>
      </div>
      <h3 className="inspector-subject">{entry.subject}</h3>
      <ConfidenceMeter conf={entry.confidence} />
      {entry.rationale && <p className="inspector-rationale">{entry.rationale}</p>}

      {entry.guardrails?.length > 0 && (
        <div className="guardrail-note">
          {entry.guardrails.map((g, i) => (
            <p key={i}>
              <strong>Guardrail · {g.rule}:</strong> {g.detail}
            </p>
          ))}
        </div>
      )}

      <div className="counterpart">
        <div className="counterpart-head">
          <span className="counterpart-tag">Counterpart</span>
          <span className="counterpart-src" title={counterpart.docName}>
            {counterpart.docName} · {counterpart.ref}
          </span>
          {counterpart.docId !== currentDoc?.id && (
            <button
              type="button"
              className="link-btn"
              onClick={() => onJumpToDoc(counterpart.docId)}
            >
              Open document ↗
            </button>
          )}
        </div>
        <p className="counterpart-text">{counterpart.text}</p>
      </div>

      <button
        type="button"
        className="btn btn-ghost btn-small"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {open ? 'Hide score arithmetic' : 'Why this score?'}
      </button>
      {open && (
        <BreakdownTable
          breakdown={entry.breakdown}
          note={
            entry.type === 'false_positive' || entry.type === 'consistent'
              ? 'This is confidence in the dismissal, built from the same local features.'
              : null
          }
        />
      )}
      <span className="visually-hidden">{meta.label}</span>
    </article>
  );
}

export default function DocumentReader({ result }) {
  const docs = result.docs || [];
  const entries = useMemo(
    () => [...(result.findings || []), ...(result.falsePositives || []), ...(result.filtered || [])],
    [result]
  );

  const [docKey, setDocKey] = useState(docs[0] ? docs[0].id || docs[0].name : null);
  const [activeTypes, setActiveTypes] = useState(() => new Set(TYPE_ORDER));
  const [selected, setSelected] = useState(null);
  const readerRef = useRef(null);

  const docData = useMemo(
    () =>
      docs.map((doc) => {
        const ranges = [];
        for (const entry of entries) {
          for (const passage of [entry.passageA, entry.passageB]) {
            if (passage.docId !== doc.id && passage.docName !== doc.name) continue;
            const range = findRange(doc.text, passage.text);
            if (range) ranges.push({ ...range, type: entry.type, entry });
          }
        }
        const segments = buildSegments(doc.text, ranges);
        const unique = [];
        const seen = new Set();
        for (const seg of segments) {
          for (const e of seg.entries) {
            if (!seen.has(e.id)) {
              seen.add(e.id);
              unique.push(e);
            }
          }
        }
        return { doc, segments, entries: unique };
      }),
    [docs, entries]
  );

  const current = docData.find((d) => (d.doc.id || d.doc.name) === docKey) || docData[0];
  const currentKey = current ? current.doc.id || current.doc.name : null;

  useEffect(() => {
    if (!currentKey) return;
    if (!docData.some((d) => (d.doc.id || d.doc.name) === docKey)) {
      setDocKey(currentKey);
      setSelected(null);
    }
  }, [docKey, currentKey, docData]);

  const selectedEntries = useMemo(() => {
    if (!selected || selected.docKey !== currentKey) return [];
    return selected.entries.filter((e) => activeTypes.has(e.type));
  }, [selected, currentKey, activeTypes]);

  useEffect(() => {
    if (!selected) return;
    const node = readerRef.current?.querySelector(
      `[data-ann="${CSS.escape(`${selected.docKey}:${selected.start}`)}"]`
    );
    node?.scrollIntoView({ block: 'nearest' });
  }, [selected]);

  const toggleType = (type) => {
    setActiveTypes((prev) => {
      const next = new Set(prev);
      if (next.has(type)) next.delete(type);
      else next.add(type);
      return next;
    });
  };

  const selectSegment = (doc, segment) => {
    setSelected({
      docKey: doc.id || doc.name,
      start: segment.start,
      entries: segment.entries,
    });
  };

  const jumpToDoc = (docId) => {
    const target = docData.find((d) => d.doc.id === docId || d.doc.name === docId);
    if (target) {
      setDocKey(target.doc.id || target.doc.name);
      setSelected(null);
    }
  };

  if (!docs.length) {
    return (
      <div className="card reader-missing">
        <ScalesIcon size={40} className="reader-missing-icon" />
        <h2>Source documents not archived</h2>
        <p className="muted">
          This session was recorded before source transcripts were saved with results. Run a
          new review to read the full transcripts with the engine’s highlights.
        </p>
      </div>
    );
  }

  const visibleSegments = current.segments.filter((s) =>
    s.entries.some((e) => activeTypes.has(e.type))
  );
  const annotationCount = visibleSegments.length;

  return (
    <div className="doc-reader">
      <aside className="doc-sidebar" aria-label="Documents in this session">
        <span className="eyebrow">The record</span>
        <h2 className="doc-sidebar-title">Documents</h2>
        <div className="doc-side-list">
          {docData.map((d) => {
            const key = d.doc.id || d.doc.name;
            return (
              <button
                key={key}
                type="button"
                className={`doc-side-btn ${key === currentKey ? 'doc-side-on' : ''}`}
                data-doc-id={d.doc.id || ''}
                onClick={() => {
                  setDocKey(key);
                  setSelected(null);
                }}
                aria-current={key === currentKey ? 'true' : undefined}
              >
                <span className="doc-side-icon" aria-hidden="true">
                  <LawBookIcon size={17} strokeWidth={2} />
                </span>
                <span className="doc-side-copy">
                  <span className="doc-side-name">{d.doc.name}</span>
                  <span className="doc-side-meta">
                    {d.entries.length} annotation{d.entries.length === 1 ? '' : 's'}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
        <p className="doc-side-note">
          Click any highlight to see the engine’s reasoning and the opposing passage.
        </p>
      </aside>

      <div className="reader-main">
        <div className="reader-head">
          <div className="reader-title">
            <span className="eyebrow">Transcript</span>
            <h2>{current.doc.name}</h2>
            <p className="muted">
              {annotationCount} highlighted passage{annotationCount === 1 ? '' : 's'} ·{' '}
              {current.entries.length} engine annotation{current.entries.length === 1 ? '' : 's'}
            </p>
          </div>
          <div className="reader-legend" role="group" aria-label="Highlight types">
            <span className="legend-label">Highlights</span>
            {TYPE_ORDER.map((type) => {
              const meta = TYPE_META[type];
              const on = activeTypes.has(type);
              return (
                <button
                  key={type}
                  type="button"
                  className={`legend-btn ${meta.cls} ${on ? 'legend-on' : ''}`}
                  onClick={() => toggleType(type)}
                  aria-pressed={on}
                  title={`${on ? 'Hide' : 'Show'} ${meta.label.toLowerCase()} highlights`}
                >
                  <span className={`legend-swatch swatch-${type}`} aria-hidden="true" />
                  {meta.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="ornament-line reader-ornament" aria-hidden="true">
          <OrnamentRule />
        </div>

        <div className="reader-body">
          <div className="doc-scroll" ref={readerRef}>
            <div className="doc-paper">
              <div className="doc-paper-head" aria-hidden="true">
                <span>In the record</span>
                <span>{current.doc.name}</span>
              </div>
              <div className="doc-body">
                {current.segments.length === 0 ? (
                  <p className="doc-plain">{current.doc.text}</p>
                ) : (
                  current.segments.map((seg, i) => (
                    <React.Fragment key={`${seg.start}-${i}`}>
                      {i === 0 && current.doc.text.slice(0, seg.start)}
                      <DocSegment
                        doc={current.doc}
                        segment={seg}
                        activeTypes={activeTypes}
                        selected={selected}
                        onSelect={selectSegment}
                      />
                      {current.doc.text.slice(
                        seg.end,
                        i < current.segments.length - 1
                          ? current.segments[i + 1].start
                          : current.doc.text.length
                      )}
                    </React.Fragment>
                  ))
                )}
              </div>
            </div>
          </div>

          <aside className="inspector" aria-label="Engine annotation details">
            <div className="inspector-head">
              <div>
                <span className="eyebrow">Engine detail</span>
                <h3>{selectedEntries.length ? 'Annotation' : 'Select a highlight'}</h3>
              </div>
              {selectedEntries.length > 0 && (
                <button
                  type="button"
                  className="btn btn-ghost btn-small"
                  onClick={() => setSelected(null)}
                  aria-label="Clear selection"
                >
                  Clear
                </button>
              )}
            </div>

            {selectedEntries.length > 0 ? (
              <div className="inspector-list">
                {selectedEntries.map((entry) => (
                  <InspectorEntry
                    key={entry.id}
                    entry={entry}
                    currentDoc={current.doc}
                    onJumpToDoc={jumpToDoc}
                  />
                ))}
              </div>
            ) : (
              <>
                <p className="muted inspector-hint">
                  Highlighted passages are the exact text the engine compared. Click one to
                  read its rationale, counterpart, and score arithmetic.
                </p>
                <div className="inspector-index">
                  <span className="inspector-index-label">
                    Highlighted passages in this document ({visibleSegments.length})
                  </span>
                  {visibleSegments.length === 0 && (
                    <p className="muted">
                      No engine annotations land in this document. It may have supplied
                      context passages only.
                    </p>
                  )}
                  {visibleSegments.map((seg) => {
                    const visible = seg.entries.filter((e) => activeTypes.has(e.type));
                    const lead = [...visible].sort(
                      (a, b) => PRIORITY[b.type] - PRIORITY[a.type] || b.confidence - a.confidence
                    )[0];
                    return (
                      <button
                        key={`${seg.start}-${seg.end}`}
                        type="button"
                        className="inspector-index-item"
                        onClick={() => selectSegment(current.doc, seg)}
                      >
                        <span className={`index-dot dot-${lead.type}`} aria-hidden="true" />
                        <span className="index-subject">{lead.subject || 'Comparable passage'}</span>
                        {visible.length > 1 && (
                          <span className="index-count">+{visible.length - 1}</span>
                        )}
                        <span className="index-conf">{lead.confidence}</span>
                      </button>
                    );
                  })}
                </div>
              </>
            )}
          </aside>
        </div>
      </div>
    </div>
  );
}
