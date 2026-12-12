#!/usr/bin/env bash
# Sworn — one-command launch.
# Requires: python3 + either a logged-in Claude Code CLI (`claude`) or ANTHROPIC_API_KEY.
set -euo pipefail
cd "$(dirname "$0")"

PY="${PYTHON:-python3}"
PORT="${PORT:-8321}"

if ! command -v "$PY" >/dev/null 2>&1; then
  echo "python3 is required but was not found." >&2; exit 1
fi

if [ ! -d .venv ]; then
  echo "Creating virtual environment…"
  "$PY" -m venv .venv
fi
# shellcheck disable=SC1091
source .venv/bin/activate
python -m pip install -q --upgrade pip
python -m pip install -q -r requirements.txt

echo "Starting Sworn on http://127.0.0.1:$PORT"
( sleep 1.5
  if command -v open >/dev/null 2>&1; then open "http://127.0.0.1:$PORT"
  elif command -v xdg-open >/dev/null 2>&1; then xdg-open "http://127.0.0.1:$PORT"
  else echo "Open http://127.0.0.1:$PORT in your browser."
  fi ) >/dev/null 2>&1 &

exec python -m uvicorn server.app:app --host 127.0.0.1 --port "$PORT"
