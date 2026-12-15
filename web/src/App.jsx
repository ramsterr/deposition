import React, { useEffect, useRef, useState } from 'react';
import { getProvider, loadDemo, createCase, analyzeCase, getRun } from './api.js';
import Header from './components/Header.jsx';
import SetupForm from './components/SetupForm.jsx';
import ProgressPanel from './components/ProgressPanel.jsx';
import ResultsView from './components/ResultsView.jsx';
import SessionArchive from './components/SessionArchive.jsx';
import ProviderSettings from './components/ProviderSettings.jsx';
import { ScalesIcon } from './components/LegalIcons.jsx';

export default function App() {
  const [view, setView] = useState('setup'); // setup | analyzing | results | archive
  const [provider, setProvider] = useState(null);
  const [kase, setKase] = useState(null);
  const [result, setResult] = useState(null);
  const [events, setEvents] = useState([]);
  const [error, setError] = useState(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [fromArchive, setFromArchive] = useState(false);
  const [runMethod, setRunMethod] = useState(null);
  const caseRef = useRef(null);

  useEffect(() => {
    getProvider().then(setProvider);
  }, []);

  const runAnalysis = async (createdCase, method = null) => {
    caseRef.current = createdCase;
    setKase(createdCase);
    setRunMethod(method);
    setEvents([]);
    setError(null);
    setResult(null);
    setFromArchive(false);
    setView('analyzing');
    try {
      await analyzeCase(createdCase.id, method, (ev) => {
        if (ev.type === 'progress') {
          setEvents((prev) => [...prev.slice(-14), ev]);
        } else if (ev.type === 'done') {
          setResult(ev.result);
          setView('results');
        } else if (ev.type === 'error') {
          throw new Error(ev.message);
        }
      });
    } catch (err) {
      setError(err.message || 'Analysis failed.');
      setView('setup');
    }
  };

  const handleDemo = async (method = null) => {
    setError(null);
    try {
      const demo = await loadDemo();
      await runAnalysis(demo, method);
    } catch (err) {
      setError(err.message || 'Could not start the demo.');
    }
  };

  const handleCreateCase = async (form) => {
    setError(null);
    try {
      const { method, ...payload } = form;
      const created = await createCase(payload);
      await runAnalysis(created, method);
    } catch (err) {
      setError(err.message || 'Could not create the case.');
    }
  };

  const startNewCase = () => {
    setView('setup');
    setResult(null);
    setKase(null);
    setRunMethod(null);
    setEvents([]);
    setFromArchive(false);
  };

  const openArchivedSession = async (id) => {
    setError(null);
    try {
      const hit = await getRun(id);
      if (!hit?.result) throw new Error('That session has no stored result.');
      setKase(null);
      setResult(hit.result);
      setFromArchive(true);
      setView('results');
    } catch (err) {
      setError(err.message || 'Could not open that session.');
    }
  };

  const navigate = (target) => {
    setError(null);
    setView(target);
  };

  return (
    <div className="app">
      <Header
        provider={provider}
        view={view}
        caseName={result?.caseName || kase?.name}
        onNewCase={null}
        onConfigure={() => setSettingsOpen(true)}
        onNavigate={navigate}
      />
      <main className="main">
        {error && (
          <div className="banner banner-error" role="alert">
            {error}
          </div>
        )}
        {view === 'setup' && (
          <SetupForm
            provider={provider}
            onCreate={handleCreateCase}
            onDemo={handleDemo}
            onOpenArchive={() => setView('archive')}
            busy={false}
          />
        )}
        {view === 'analyzing' && <ProgressPanel kase={kase} events={events} method={runMethod} />}
        {view === 'archive' && (
          <SessionArchive onOpen={openArchivedSession} onBack={() => setView('setup')} />
        )}
        {view === 'results' && result && (
          <ResultsView
            result={result}
            onNewCase={startNewCase}
            onBackToSessions={fromArchive ? () => setView('archive') : null}
          />
        )}
      </main>
      <footer className="footer wood">
        <span className="footer-mark" aria-hidden="true">
          <ScalesIcon size={18} strokeWidth={2} />
        </span>
        <span>
          CrossCheck · deposition contradiction finder · confidence scores come from local,
          explainable rules — never from the model.
        </span>
      </footer>
      {settingsOpen && provider && (
        <ProviderSettings
          provider={provider}
          onClose={() => setSettingsOpen(false)}
          onSaved={(saved) => {
            setProvider(saved);
            setSettingsOpen(false);
          }}
        />
      )}
    </div>
  );
}
