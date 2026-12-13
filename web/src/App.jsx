import React, { useEffect, useRef, useState } from 'react';
import { getProvider, loadDemo, createCase, analyzeCase } from './api.js';
import Header from './components/Header.jsx';
import SetupForm from './components/SetupForm.jsx';
import ProgressPanel from './components/ProgressPanel.jsx';
import ResultsView from './components/ResultsView.jsx';
import ProviderSettings from './components/ProviderSettings.jsx';

export default function App() {
  const [view, setView] = useState('setup'); // setup | analyzing | results
  const [provider, setProvider] = useState(null);
  const [kase, setKase] = useState(null);
  const [result, setResult] = useState(null);
  const [events, setEvents] = useState([]);
  const [error, setError] = useState(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const caseRef = useRef(null);

  useEffect(() => {
    getProvider().then(setProvider);
  }, []);

  const runAnalysis = async (createdCase) => {
    caseRef.current = createdCase;
    setKase(createdCase);
    setEvents([]);
    setError(null);
    setResult(null);
    setView('analyzing');
    try {
      await analyzeCase(createdCase.id, (ev) => {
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

  const handleDemo = async () => {
    setError(null);
    try {
      const demo = await loadDemo();
      await runAnalysis(demo);
    } catch (err) {
      setError(err.message || 'Could not start the demo.');
    }
  };

  const handleCreateCase = async (form) => {
    setError(null);
    try {
      const created = await createCase(form);
      await runAnalysis(created);
    } catch (err) {
      setError(err.message || 'Could not create the case.');
    }
  };

  const startNewCase = () => {
    setView('setup');
    setResult(null);
    setKase(null);
    setEvents([]);
  };

  return (
    <div className="app">
      <Header
        provider={provider}
        view={view}
        caseName={result?.caseName || kase?.name}
        onNewCase={view === 'results' ? startNewCase : null}
        onConfigure={() => setSettingsOpen(true)}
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
            busy={false}
          />
        )}
        {view === 'analyzing' && (
          <ProgressPanel kase={kase} events={events} />
        )}
        {view === 'results' && result && (
          <ResultsView result={result} onNewCase={startNewCase} />
        )}
      </main>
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
      <footer className="footer">
        <span>
          CrossCheck · deposition contradiction finder · confidence scores are computed by
          local, explainable rules — never passed through from the model.
        </span>
      </footer>
    </div>
  );
}
