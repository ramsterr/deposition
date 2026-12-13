#!/usr/bin/env bash
# Legacy prototype launcher, kept for reference. CrossCheck now starts with `npm start`.
# Requires: python3 + a logged-in Claude Code CLI (`claude`).
set -euo pipefail
cd "$(dirname "$0")/../.."

PY="${PYTHON:-python3}"
PORT="${PORT:-8321}"
URL="http://127.0.0.1:$PORT"

if ! command -v "$PY" >/dev/null 2>&1; then
  echo "Python 3 is required but was not found." >&2; exit 1
fi

if [ ! -d .venv ]; then
  echo "Creating virtual environment…"
  "$PY" -m venv .venv
fi
# shellcheck disable=SC1091
source .venv/bin/activate

REQ="scripts/legacy/requirements.txt"
if [ ! -f .venv/.requirements-installed ] || [ "$REQ" -nt .venv/.requirements-installed ]; then
  python -m pip install -q --upgrade pip
  python -m pip install -q -r "$REQ"
  touch .venv/.requirements-installed
fi

if ! command -v claude >/dev/null 2>&1; then
  echo "Claude Code CLI not found; install it and run 'claude' once, or choose another provider in Settings."
fi

echo "Starting Sworn on $URL"
(
  if command -v curl >/dev/null 2>&1; then
    i=0
    while [ "$i" -lt 60 ]; do
      if curl -fsS "$URL/api/health" >/dev/null 2>&1; then
        break
      fi
      sleep 0.5
      i=$((i + 1))
    done
  else
    sleep 2
  fi
  if command -v open >/dev/null 2>&1; then open "$URL"
  elif command -v xdg-open >/dev/null 2>&1; then xdg-open "$URL"
  else echo "Open $URL in your browser."
  fi
) >/dev/null 2>&1 &

exec python -m uvicorn server.app:app --host 127.0.0.1 --port "$PORT"
