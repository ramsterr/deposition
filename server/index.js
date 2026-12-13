import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import apiRoutes from './routes.js';
import { activeProvider, listProviders } from './llm.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(__dirname, '..', 'web', 'dist');
const BASE_PORT = Number(process.env.PORT || 3000);

const app = express();
app.use(express.json({ limit: '8mb' }));
app.use('/api', apiRoutes);

app.use(express.static(DIST));

// SPA fallback (Express 4 wildcard syntax)
app.get('*', (req, res) => {
  if (req.path.startsWith('/api')) return res.status(404).json({ error: 'Not found.' });
  res.sendFile(path.join(DIST, 'index.html'));
});

/**
 * Port 3000 is commonly taken by another dev server. Rather than dying with
 * EADDRINUSE — and leaving the user looking at the WRONG app in their
 * browser — slide up until a free port is found and say so loudly.
 */
function listen(port, attempt = 0) {
  if (attempt > 20) {
    console.error('  No free port found after 20 tries — set PORT explicitly.');
    process.exit(1);
  }
  const server = app.listen(port);
  server.on('error', (err) => {
    if (err.code !== 'EADDRINUSE') {
      console.error(err);
      process.exit(1);
    }
    console.log(`  Port ${port} is already in use — trying ${port + 1}…`);
    listen(port + 1, attempt + 1);
  });
  server.on('listening', async () => {
    const active = await activeProvider();
    const available = await listProviders();
    console.log(`
  ┌──────────────────────────────────────────────────────────┐
  │  CrossCheck — deposition contradiction detector          │
  ├──────────────────────────────────────────────────────────┘
  │  UI:        http://localhost:${port}
  │  LLM:       ${active.label}${active.detail ? ` — ${active.detail}` : ''}
  │             ${active.configured ? '(ready)' : '(not configured — heuristic mode will run)'}
  │  Providers: ${available.map((p) => `${p.id}${p.configured ? ' ✓' : ' —'}`).join('  ')}
  │  Configure: click the provider chip in the UI (no restart needed),
  │             or copy .env.example to .env and restart.
  └──────────────────────────────────────────────────────────┘
`);
    openBrowser(`http://localhost:${port}`);
  });
}

/** One-command launch: hand the URL to the desktop browser once the port is known. */
function openBrowser(url) {
  if (process.env.OPEN_BROWSER === '0') return;
  const [cmd, args] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['cmd', ['/c', 'start', '', url]]
        : ['xdg-open', [url]];
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    // Headless hosts without a browser: the URL is printed above.
  }
}

listen(BASE_PORT);
