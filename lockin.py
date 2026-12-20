"""Backward-compatible facade re-exporting Firefly excitation drivers, harmonic analysis, and LockInService."""

import logging
import shutil
import time

import serial
from serial.tools import list_ports

from analysis import HarmonicFit, MAP_NAMES, find_hotspots, timing_quality
from drivers import (
    DEFAULT_SOURCE,
    Dps150Supply,
    E3640A_MODEL,
    E3640ASupply,
    KEITHLEY_MODEL,
    KEYSIGHT_CHANNEL,
    KEYSIGHT_MODEL,
    Keithley2401,
    KeysightSupply,
    LINK_ERRORS,
    PicoSwitch,
    RidenSupply,
    SOURCES,
    VisaError,
    VisaLinkError,
    discover_dps150,
    discover_e3640a,
    discover_k2401,
    discover_keysight,
    discover_pico,
    discover_riden,
    pyvisa,
    source_catalog,
    validate_source,
    voltage_ceiling,
)
from lockin_service import LOG, LockInService, validate_settings

__all__ = [
    "DEFAULT_SOURCE",
    "Dps150Supply",
    "E3640A_MODEL",
    "E3640ASupply",
    "HarmonicFit",
    "KEITHLEY_MODEL",
    "KEYSIGHT_CHANNEL",
    "KEYSIGHT_MODEL",
    "Keithley2401",
    "KeysightSupply",
    "LINK_ERRORS",
    "LOG",
    "LockInService",
    "MAP_NAMES",
    "PicoSwitch",
    "RidenSupply",
    "SOURCES",
    "VisaError",
    "VisaLinkError",
    "discover_dps150",
    "discover_e3640a",
    "discover_k2401",
    "discover_keysight",
    "discover_pico",
    "discover_riden",
    "find_hotspots",
    "list_ports",
    "pyvisa",
    "serial",
    "shutil",
    "source_catalog",
    "time",
    "timing_quality",
    "validate_settings",
    "validate_source",
    "voltage_ceiling",
]
