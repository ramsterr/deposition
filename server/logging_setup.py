"""One place to configure Sworn's audit log.

Everything the pipeline decides is written to ``data/sworn.log`` (rotating,
owner-only) and mirrored to the console. The log is deliberately verbose:
each classification records what the model said, what the deterministic
engine finally published, and why the two differ. That is what makes a
regression like "02:47 vs 02:50 typed DIRECT" visible after the fact instead
of buried in a UI card.
"""
from __future__ import annotations

import logging
import os
import sys
from logging.handlers import RotatingFileHandler
from pathlib import Path

_CONFIGURED = False


def setup(log_dir: str | Path | None = None) -> logging.Logger:
    global _CONFIGURED
    logger = logging.getLogger("sworn")
    if _CONFIGURED:
        return logger

    logger.setLevel(logging.INFO)
    logger.propagate = False
    fmt = logging.Formatter(
        "%(asctime)s %(levelname)-7s %(name)s %(message)s",
        datefmt="%Y-%m-%dT%H:%M:%S")

    if log_dir is None:
        log_dir = Path(__file__).resolve().parent.parent / "data"
    path = Path(log_dir) / "sworn.log"
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        handler = RotatingFileHandler(path, maxBytes=2_000_000,
                                      backupCount=3, encoding="utf-8")
        os.chmod(path, 0o600)
        handler.setFormatter(fmt)
        logger.addHandler(handler)
    except OSError as e:  # read-only checkout: console logging still works
        print(f"sworn: could not open {path}: {e}", file=sys.stderr)

    console = logging.StreamHandler()
    console.setFormatter(fmt)
    logger.addHandler(console)
    _CONFIGURED = True
    logger.info("logging started path=%s", path)
    return logger


def reset() -> None:
    """Test helper: drop handlers so a temp log directory can be used."""
    global _CONFIGURED
    logger = logging.getLogger("sworn")
    for h in list(logger.handlers):
        h.close()
        logger.removeHandler(h)
    _CONFIGURED = False
