"""Bounded local diagnostics shared by the backend and desktop controller."""

import logging
from logging.handlers import RotatingFileHandler
from pathlib import Path
from runtime_paths import OUTPUT_ROOT

LOG_ROOT = OUTPUT_ROOT / "logs"


def file_handler(name):
    LOG_ROOT.mkdir(parents=True, exist_ok=True)
    handler = RotatingFileHandler(
        LOG_ROOT / name, maxBytes=5_000_000, backupCount=3, encoding="utf-8")
    handler.setFormatter(logging.Formatter(
        "%(asctime)s %(levelname)s [%(threadName)s] %(name)s: %(message)s"))
    return handler


def configure_backend():
    logging.getLogger().addHandler(file_handler("backend.log"))
