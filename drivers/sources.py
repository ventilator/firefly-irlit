"""Unified excitation source registry backed by web/source-catalog.json."""

import json
from pathlib import Path

from drivers.k2401 import discover_k2401
from drivers.keysight import LINK_ERRORS, discover_e3640a, discover_keysight
from drivers.virtual import discover_virtual
from experimental_sources import discover_dps150, discover_pico, discover_riden

CATALOG_PATH = Path(__file__).resolve().parent.parent / "web" / "source-catalog.json"

_DISCOVER = {
    "k2401": discover_k2401,
    "edu36311a": discover_keysight,
    "e3640a": discover_e3640a,
    "rd6006": discover_riden,
    "dps150": discover_dps150,
    "pico": discover_pico,
    "virtual": discover_virtual,
}


def load_catalog_spec():
    """Return the raw JSON catalog shared between Python and browser clients."""
    return json.loads(CATALOG_PATH.read_text(encoding="utf-8"))


def _build_sources():
    catalog = load_catalog_spec()
    built = {}
    for key, spec in catalog["sources"].items():
        entry = dict(
            label=spec["label"],
            discover=_DISCOVER[key],
            instrument=spec["instrument"],
            voltage=tuple(float(v) for v in spec["voltage"]),
            current=tuple(float(c) for c in spec["current"]),
            experimental=bool(spec.get("experimental", False)),
            simulated=bool(spec.get("simulated", False)),
            webSerialSupported=bool(spec.get("webSerialSupported", False)),
        )
        if "ranges" in spec:
            entry["ranges"] = tuple((float(v), float(a)) for v, a in spec["ranges"])
        if "maxFrequency" in spec:
            entry["maxFrequency"] = float(spec["maxFrequency"])
        if "phaseFrequency" in spec:
            entry["phaseFrequency"] = float(spec["phaseFrequency"])
        if spec.get("fixedVoltage"):
            entry["fixedVoltage"] = True
        if "voltageTolerance" in spec:
            entry["voltageTolerance"] = float(spec["voltageTolerance"])
        built[key] = entry
    return catalog["defaultSource"], built


DEFAULT_SOURCE, SOURCES = _build_sources()


def source_catalog():
    """Public per-source limits for the UI and saved-run state (no driver callables)."""
    return [dict(id=key, label=item["label"], voltage=list(item["voltage"]), current=list(item["current"]),
                 ranges=[list(pair) for pair in item.get("ranges", ())],
                 maxFrequency=item.get("maxFrequency"), experimental=item.get("experimental", False),
                 simulated=item.get("simulated", False),
                 fixedVoltage=item.get("fixedVoltage", False),
                 webSerialSupported=item.get("webSerialSupported", False))
            for key, item in SOURCES.items()]


def voltage_ceiling(source, target):
    """Highest plausible measured |V| for a setpoint before readings count as out of limits."""
    return abs(target) * (1 + SOURCES[source].get("voltageTolerance", 0.05)) + 0.001


def validate_source(data):
    source = (data or {}).get("source", DEFAULT_SOURCE) or DEFAULT_SOURCE
    if source not in SOURCES:
        raise ValueError(f"source must be one of {', '.join(SOURCES)}.")
    return source
