"""Shared release identity for the backend, reports and static web UI."""

import json
from pathlib import Path

_metadata = json.loads((Path(__file__).parent / "web" / "version.json").read_text(encoding="utf-8"))
NAME = _metadata["name"]
VERSION = _metadata["version"]
