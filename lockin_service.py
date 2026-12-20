"""Lock-in acquisition orchestrator, settings validation, and SSE state event bus."""

import contextlib
import csv
import json
import logging
import math
import re
import secrets
import shutil
import sys
import threading
import time
from collections import deque
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import serial

import storage
from analysis import HarmonicFit, MAP_NAMES, find_hotspots, timing_quality
from app_metadata import NAME, VERSION
from calibration import reference_profile, shutter_drift
from drivers.keysight import LINK_ERRORS, VisaError
from drivers.sources import DEFAULT_SOURCE, SOURCES, source_catalog, validate_source, voltage_ceiling

LOG = logging.getLogger("thermal.lockin")


def _log():
    lockin_mod = sys.modules.get("lockin")
    return getattr(lockin_mod, "LOG", LOG)


def _shutil():
    lockin_mod = sys.modules.get("lockin")
    return getattr(lockin_mod, "shutil", shutil)


def validate_settings(data):
    settings = {}
    for name, default, low, high in (
        ("current", 0.02, 0.000001, 6), ("voltage", 3, -60, 60),
        ("frequency", 0.1, 0.01, 5), ("cycles", 10, 1, 9000),
        ("cooldown", 10, 0, 120),
    ):
        value = float(data.get(name, default))
        if not math.isfinite(value) or not low <= value <= high:
            raise ValueError(f"{name} must be between {low} and {high}.")
        settings[name] = value
    if not settings["cycles"].is_integer():
        raise ValueError("cycles must be a whole number.")
    settings["cycles"] = int(settings["cycles"])
    if not isinstance(data.get("infinite", False), bool):
        raise ValueError("infinite must be a boolean.")
    settings["infinite"] = data.get("infinite", False)
    for name, default in (("postShutter", True), ("useGain", False), ("stopCamera", True),
                          ("captureOnset", False)):
        if not isinstance(data.get(name, default), bool):
            raise ValueError(f"{name} must be a boolean.")
        settings[name] = data.get(name, default)
    reference_profile(data.get("quality", "fast"))
    settings["quality"] = data.get("quality", "fast")
    sample = data.get("sample", "")
    if not isinstance(sample, str) or len(sample.strip()) > 80 or any(ord(c) < 32 for c in sample):
        raise ValueError("sample must be a text of at most 80 characters.")
    settings["sample"] = sample.strip()
    settings["saveMode"] = data.get("saveMode", storage.DEFAULT_SAVE_MODE)
    if settings["saveMode"] not in storage.SAVE_MODES:
        raise ValueError("saveMode must be 'daily' or 'debug'.")
    if settings["captureOnset"] and (settings["saveMode"] != "debug" or settings["infinite"]):
        raise ValueError("First-edge evidence requires a finite Debug acquisition.")
    settings["excitation"] = "voltage-setpoint"
    settings["source"] = validate_source(data)
    limits = SOURCES[settings["source"]]
    for name, (low, high) in (("voltage", limits["voltage"]), ("current", limits["current"])):
        if not low <= settings[name] <= high:
            raise ValueError(f"{limits['label']} accepts {name} between {low:g} and {high:g}; "
                             f"{settings[name]:g} was requested.")
    if "ranges" in limits:
        allowed = next(amps for volts, amps in limits["ranges"] if abs(settings["voltage"]) <= volts)
        if settings["current"] > allowed:
            raise ValueError(f"{limits['label']} supplies at most {allowed:g} A at "
                             f"{settings['voltage']:g} V; {settings['current']:g} A was requested.")
    if settings["frequency"] > limits.get("maxFrequency", math.inf):
        raise ValueError(f"{limits['label']} cannot keep the edge schedule above "
                         f"{limits['maxFrequency']:g} Hz; {settings['frequency']:g} Hz was requested.")
    if not settings["infinite"] and settings["cycles"] / settings["frequency"] > 1800:
        raise ValueError("Maximum integration duration is 1800 seconds.")
    return settings


class LockInService:
    def __init__(self, camera, output_root):
        self.camera = camera
        self.output_root = Path(output_root)
        self.lock = threading.RLock()
        self.state_condition = threading.Condition(self.lock)
        self.event_seq = 0
        self.cancel_event = threading.Event()
        self.finish_event = threading.Event()
        self.worker = None
        self.smu = None
        self.cold = None
        self.cold_raw = None
        self.cold_session = None
        self.maps = {}
        self.directory = None
        self.heartbeat_at = 0
        self.source = DEFAULT_SOURCE
        self.state = dict(state="idle", error=None, connected=False, output="unknown",
                          revision=0, samples=0, progress=0, coldReady=False,
                          source=DEFAULT_SOURCE, sourceName=SOURCES[DEFAULT_SOURCE]["label"],
                          sources=source_catalog())
        self.continue_event = threading.Event()
        self.workflow_token = None
        self.check_record = None
        self.control_busy = False
        self.acquiring = False
        self._finished_worker = None

    def _notify_state(self):
        with self.lock:
            self.event_seq += 1
            self.state_condition.notify_all()

    def wait_state_event(self, after_seq, timeout=1.0):
        """Wait for a lock-in state change and return (event_seq, status_dict)."""
        with self.state_condition:
            if self.event_seq <= after_seq:
                self.state_condition.wait(timeout=timeout)
            return self.event_seq, self.status()

    def status(self):
        with self.lock:
            if self.cold_session is not None and self.cold_session != self.camera.session:
                self.state["coldReady"] = False
            return dict(self.state)

    def active(self):
        return self.control_busy or (
            self.worker is not None
            and self.worker is not self._finished_worker
            and self.worker.is_alive()
        )

    def heartbeat(self):
        with self.lock:
            self.heartbeat_at = time.monotonic()
        return self.status()

    def connect(self, data=None):
        with self.lock:
            if self.active():
                raise RuntimeError("Stop acquisition before connecting a source.")
            self._connect_smu(validate_source(data or {}))
            self._release_local()
            self._notify_state()
            return self.status()

    def check_source(self, data=None):
        """Non-intrusive availability probe: verifies instrument identity with output OFF and releases local control."""
        source = validate_source(data or {})
        with self.lock:
            if self.active():
                return dict(ok=True, skipped=True, source=source,
                            sourceName=SOURCES[source]["label"])
            if self.smu is not None and self.source == source:
                try:
                    self.smu.identify()
                    self.smu.output(False)
                    self._release_local()
                    return dict(ok=True, available=True, source=source,
                                sourceName=SOURCES[source]["label"],
                                port=self.smu.port, identity=self.smu.identity)
                except LINK_ERRORS:
                    with contextlib.suppress(*LINK_ERRORS):
                        self.smu.close()
                    self.smu = None
                    self.state.update(connected=False, identity=None, port=None)
            elif self.smu is not None and self.source != source:
                with contextlib.suppress(*LINK_ERRORS):
                    self._release_source()
        device = None
        try:
            device = SOURCES[source]["discover"]()
            device.output(False)
            release = getattr(device, "release_local", None)
            if callable(release):
                with contextlib.suppress(*LINK_ERRORS):
                    release()
            return dict(ok=True, available=True, source=source,
                        sourceName=SOURCES[source]["label"],
                        port=device.port, identity=device.identity)
        except (RuntimeError, OSError, ValueError, *LINK_ERRORS) as exc:
            return dict(ok=False, available=False, source=source,
                        sourceName=SOURCES[source]["label"], error=str(exc))
        finally:
            if device is not None:
                with contextlib.suppress(*LINK_ERRORS):
                    device.close()

    def _release_local(self):
        """Restore front-panel button control once excitation output is confirmed OFF."""
        device = self.smu
        release = getattr(device, "release_local", None)
        if callable(release):
            with contextlib.suppress(*LINK_ERRORS):
                release()

    def release_port(self, port):
        """Leave a connected source on ``port`` OFF and closed so another tool can open the port."""
        with self.lock:
            if self.active():
                raise RuntimeError("Stop acquisition before using the source port.")
            if self.smu is not None and self.smu.port == port:
                self._release_source()
                self._notify_state()

    def _release_source(self):
        """Leave the previous instrument confirmed OFF and closed before selecting another."""
        device = self.smu
        if device is None:
            return
        try:
            self.safe_off()
        except LINK_ERRORS:
            self.smu = None
            with contextlib.suppress(*LINK_ERRORS):
                device.close()
            self.state.update(identity=None, port=None)
            raise
        self.smu = None
        with contextlib.suppress(*LINK_ERRORS):
            device.close()
        self.state.update(connected=False, identity=None, port=None)

    def safe_off(self, zero=True):
        """Confirm source OFF independently of a failed zero-setpoint command."""
        device = self.smu
        if device is None:
            if self.state.get("connected") and self.state.get("output") == "unknown":
                raise RuntimeError("Output state is unresolved without a source connection. Verify the front panel.")
            self.state["output"] = "not-connected"
            return
        try:
            if zero:
                try:
                    device.set_voltage(0)
                finally:
                    device.output(False)
            else:
                device.output(False)
        except LINK_ERRORS:
            self.state["output"] = "unknown"
            raise
        self.state["output"] = "off"

    def _is_simulated(self, settings=None):
        src = (settings or {}).get("source") or self.source
        return bool(src == "virtual" or getattr(self.camera, "virtual_mode", False)
                    or self.camera.status().get("simulated"))

    def _connect_smu(self, source=None):
        source = source or self.source
        if source != self.source:
            self._release_source()
            self.source = source
        if self.smu is None:
            self.smu = SOURCES[source]["discover"]()
        else:
            self.smu.identify()
        self.smu.output(False)
        with self.lock:
            now_simulated = self._is_simulated({"source": source})
            if bool(self.state.get("simulated")) != now_simulated or (now_simulated and self.state.get("saved")):
                self.cold = None
                self.cold_noise = None
                self.maps = {}
                self.directory = None
                self.state.update(
                    coldReady=False,
                    samples=0,
                    progress=0.0,
                    elapsed=0.0,
                    cyclesDone=0,
                    electrical=None,
                    electricalTrace=[],
                    trace=[],
                    revision=int(self.state.get("revision", 0)) + 1,
                )
                for key in ("runDirectory", "evaluation", "peakAmplitude", "peakPhase", "peakXY"):
                    self.state.pop(key, None)
            self.state.update(connected=True, identity=self.smu.identity, port=self.smu.port,
                              source=source, sourceName=SOURCES[source]["label"],
                              simulated=now_simulated,
                              saved=False, output="off", error=None)

    def start_workflow(self, data):
        settings = validate_settings(data)
        if settings["captureOnset"]:
            raise ValueError("First-edge evidence skips powered prechecks: connect, capture cold, then start integration.")
        settings["checkMode"] = self._check_mode(data, settings["source"])
        with self.lock:
            if self.active():
                raise RuntimeError("Another bench operation is active.")
            self.cancel_event.clear()
            self.finish_event.clear()
            self.continue_event.clear()
            self.workflow_token = secrets.token_urlsafe(18)
            self.check_record = None
            self.directory = None
            self.cold_session = None
            self._clear_record_metadata()
            self.state.update(state="connecting", stage="Verify excitation source", settings=settings,
                              source=settings["source"], sourceName=SOURCES[settings["source"]]["label"],
                              simulated=self._is_simulated(settings),
                              workflow=True, electrical=None, electricalTrace=[], error=None, warning=None,
                              coldReady=False, saved=False, samples=0, progress=0, elapsed=0, cyclesDone=0,
                              noCurrentOverride=False, noCurrentOverrideAt=None,
                              continueToken=None, checkProgress=0)
            self.state.pop("runDirectory", None)
            self.heartbeat()
            self.acquiring = True
            self._finished_worker = None
            self._notify_state()
            self.worker = threading.Thread(target=self._work, args=("workflow", settings), daemon=True)
            self.worker.start()
            return self.status()

    @staticmethod
    def _check_mode(data, source=DEFAULT_SOURCE):
        mode = data.get("checkMode", "spot")
        if mode not in ("spot", "curve"):
            raise ValueError("checkMode must be 'spot' or 'curve'.")
        if mode == "curve" and SOURCES[source].get("fixedVoltage"):
            raise ValueError(f"{SOURCES[source]['label']} has a fixed output voltage; use the spot check.")
        return mode

    def continue_workflow(self, data):
        with self.lock:
            if (self.state["state"] != "awaiting-current" or not self.active()
                    or not self.workflow_token or not self.state.get("continueToken")
                    or data.get("token") != self.workflow_token):
                raise RuntimeError("No matching no-current decision is pending.")
            if time.monotonic() - self.heartbeat_at > 8:
                raise RuntimeError("Viewer heartbeat expired; start a fresh workflow.")
            self.state.update(noCurrentOverride=True, continueToken=None,
                              noCurrentOverrideAt=datetime.now(timezone.utc).isoformat())
            self.continue_event.set()
            self._notify_state()
            return self.status()

    def _prepare_run(self, settings):
        self.run_gain = ({key: value.copy() if isinstance(value, np.ndarray) else value
                          for key, value in self.camera.gain.items()}
                         if settings["useGain"] else None)
        self.directory = None
        self.maps = dict(cold=self.cold, noise=self.cold_noise)
        with self.lock:
            self.state.update(state="starting", samples=0, progress=0, elapsed=0,
                              stopRequested=False, stopAt=None, cyclesDone=0,
                              saved=False, cameraStopped=False)
            self.state.pop("evaluation", None)
            for key in ("peakAmplitude", "peakPhase", "peakXY", "trace", "runDirectory",
                        "measuredVoltage", "measuredCurrent", "measuredPower",
                        "postShutter", "timingQuality", "onsetEvidence", "initialElectrical",
                        "medianAmplitudeUncertainty"):
                self.state.pop(key, None)
            self.state["revision"] += 1
            self._notify_state()

    def _clear_record_metadata(self):
        for key in ("storage", "exampleSchema", "rawShape", "rawDtype", "metadataShape",
                    "software", "units", "phaseConvention", "timing"):
            self.state.pop(key, None)

    def _workflow(self, settings):
        self._connect_smu(settings["source"])
        self._electrical_check_cancelled()
        with self.lock:
            self.state.update(state="connecting", stage="Connect lossless camera")
            self._notify_state()
        if not self.camera.status()["nativeRunning"]:
            if settings["source"] == "virtual" and hasattr(self.camera, "start_virtual"):
                self.camera.start_virtual()
            else:
                self.camera.start()
        session = self.camera.session
        deadline = time.monotonic() + 60
        while self.camera.reference is None or self.camera.status()["calibrating"]:
            self._check(session)
            if time.monotonic() > deadline:
                raise RuntimeError("Camera calibration readiness timed out.")
            self.cancel_event.wait(.05)
        if settings["useGain"] and self.camera.gain is None:
            raise RuntimeError("Capture gain references before enabling gain correction.")
        with self.lock:
            self.state.update(state="cooling", stage="Capture cold reference")
            self._notify_state()
        self._cold(settings, session)
        generation = self.camera.calibration_generation
        with self.lock:
            self.state.update(state="electrical", stage="Electrical check")
            self._notify_state()
        self._electrical(settings)
        self._persist_check("complete")
        if not self.state["electrical"]["currentResolved"]:
            with self.lock:
                self.state.update(state="awaiting-current", stage="No resolved current: decision required",
                                  continueToken=self.workflow_token)
                self._notify_state()
            while not self.continue_event.wait(.05):
                self._check(session)
                if self.camera.calibration_generation != generation:
                    raise RuntimeError("Calibration changed; start a fresh workflow.")
        self._check(session)
        if self.cold_session != session or self.camera.calibration_generation != generation:
            raise RuntimeError("Cold reference invalidated; start a fresh workflow.")
        with self.lock:
            self.state.update(stage="Integrate", continueToken=None)
            self._notify_state()
        self._prepare_run(settings)

    def begin(self, kind, data):
        settings = validate_settings(data)
        with self.lock:
            if self.active():
                raise RuntimeError("An acquisition is already running.")
            if self.smu is None:
                raise RuntimeError("Connect and verify the selected excitation source first.")
            if settings["source"] != self.source:
                raise RuntimeError(f"{SOURCES[settings['source']]['label']} is selected but "
                                   f"{SOURCES[self.source]['label']} is connected. Connect the selected source first.")
            camera = self.camera.status()
            if not camera["nativeRunning"]:
                raise RuntimeError("Connect the camera using Lossless raw (Python) first.")
            if kind == "run" and (self.cold is None or self.cold_session != self.camera.session):
                raise RuntimeError("Capture a new cold reference in this camera session first.")
            if kind == "run" and settings["useGain"] and self.camera.gain is None:
                raise RuntimeError("Capture two uniform-temperature references before enabling gain correction.")
            self.cancel_event.clear()
            self.finish_event.clear()
            self.heartbeat()
            self._clear_record_metadata()
            self.state.update(state="cooling" if kind == "cold" else "starting", error=None,
                              settings=settings, simulated=self._is_simulated(settings),
                              samples=0, progress=0, elapsed=0,
                              stopRequested=False, stopAt=None, cyclesDone=0, saved=False, cameraStopped=False)
            self.state.pop("evaluation", None)
            if kind == "cold":
                self.cold = None
                self.cold_raw = None
                self.maps = {}
                self.state["coldReady"] = False
            else:
                self._prepare_run(settings)
            self.state.update(workflow=False, stage=None, continueToken=None)
            self.state.pop("electricalCheck", None)
            self.acquiring = True
            self._finished_worker = None
            self._notify_state()
            self.worker = threading.Thread(target=self._work, args=(kind, settings), daemon=True)
            self.worker.start()
            return self.status()

    def measure_electrical(self, data):
        settings = validate_settings(data)
        settings["checkMode"] = self._check_mode(data, settings["source"])
        with self.lock:
            if self.active():
                raise RuntimeError("Stop acquisition before measuring the operating point.")
            if self.smu is None:
                raise RuntimeError("Connect and verify the excitation source first.")
            if settings["source"] != self.source:
                raise RuntimeError(f"{SOURCES[settings['source']]['label']} is selected but "
                                   f"{SOURCES[self.source]['label']} is connected. Connect the selected source first.")
            self.cancel_event.clear()
            self.finish_event.clear()
            self.heartbeat()
            self.electrical_return_state = self.state["state"]
            self.state.update(state="electrical", error=None, electrical=None, coldReady=False,
                              simulated=self._is_simulated(settings),
                              workflow=False, stage="Electrical check", continueToken=None, electricalTrace=[],
                              noCurrentOverride=False, noCurrentOverrideAt=None, checkProgress=0)
            self.cold_session = None
            self.acquiring = True
            self._finished_worker = None
            self._notify_state()
            self.worker = threading.Thread(target=self._work, args=("electrical", settings), daemon=True)
            self.worker.start()
            return self.status()

    def _electrical_check_cancelled(self):
        if self.cancel_event.is_set():
            raise InterruptedError("Electrical measurement cancelled.")
        if time.monotonic() - self.heartbeat_at > 8:
            raise RuntimeError("Viewer heartbeat lost; stopping electrical measurement.")

    def _electrical(self, settings):
        readings = []
        points = []
        mode = settings.get("checkMode", "spot")
        self.check_record = dict(mode=mode, status="running", sample=settings.get("sample", ""),
                                 targetVoltage=settings["voltage"], currentLimit=settings["current"],
                                 identity=self.smu.identity, source=self.source,
                                 sourceName=SOURCES[self.source]["label"], twoWire=True, points=points,
                                 rawReadings=readings, startedAt=datetime.now(timezone.utc).isoformat())
        self.smu.configure(settings["current"], settings["voltage"])
        try:
            self.smu.output(True)
            with self.lock:
                self.state["output"] = "on"
                self._notify_state()
            targets = np.linspace(0, settings["voltage"], 21) if mode == "curve" else [settings["voltage"]]
            for step, target in enumerate(targets):
                self._electrical_check_cancelled()
                self.smu.set_voltage(float(target))
                if self.cancel_event.wait(.2):
                    raise InterruptedError("Electrical measurement cancelled.")
                values = []
                for _ in range(3):
                    self._electrical_check_cancelled()
                    voltage, current = self.smu.measure()
                    if not all(math.isfinite(value) and abs(value) < 1e6 for value in (voltage, current)):
                        raise RuntimeError("Invalid or overrange electrical reading.")
                    if abs(voltage) > voltage_ceiling(self.source, target) or abs(current) > settings["current"] * 1.05:
                        raise RuntimeError("Electrical reading exceeded configured source limits.")
                    values.append((voltage, current))
                    readings.append(dict(step=step, setVoltage=float(target), voltage=voltage,
                                         current=current, timestamp=datetime.now(timezone.utc).isoformat()))
                values = np.asarray(values)
                voltage, current = np.mean(values, axis=0)
                points.append(dict(setVoltage=float(target), voltage=float(voltage), current=float(current),
                                   powerMilliwatts=float(np.mean(values[:, 0] * values[:, 1]) * 1000),
                                   compliance=bool(np.any(np.abs(values[:, 1]) >= settings["current"] * .98)),
                                   timestamp=readings[-1]["timestamp"]))
                with self.lock:
                    self.state.update(electricalTrace=list(points), checkProgress=(step + 1) / len(targets))
                    self._notify_state()
        finally:
            try:
                self.smu.set_voltage(0)
            finally:
                self.smu.output(False)
                with self.lock:
                    self.state["output"] = "off"
                    self._notify_state()
        values = np.asarray([(row["voltage"], row["current"]) for row in readings[-3:]])
        voltage, current = np.mean(values, axis=0)
        current_noise = float(np.std(values[:, 1], ddof=1) / math.sqrt(len(values)))
        usable = abs(current) > max(5e-12, 3 * current_noise) and abs(voltage) >= .0005
        with self.lock:
            self.state["electrical"] = dict(
                voltage=float(voltage), current=float(current),
                powerMilliwatts=float(np.mean(values[:, 0] * values[:, 1]) * 1000),
                resistanceOhms=float(voltage / current) if usable else None,
                resistanceNote="Operating-point V/I, two-wire; not a fitted resistance."
                if usable else "V/I unavailable: voltage/current too small or unstable; not proof of an open circuit.",
                compliance=bool(np.any(np.abs(values[:, 1]) >= settings["current"] * .98)),
                targetVoltage=settings["voltage"], currentLimit=settings["current"],
                timestamp=datetime.now(timezone.utc).isoformat(), samples=len(readings))
            self.state["electrical"].update(mode=mode, currentResolved=bool(
                abs(current) > max(5e-12, 3 * current_noise)), trace=list(points),
                compliance=any(point["compliance"] for point in points))
            self.check_record.update(result=dict(self.state["electrical"]),
                                     finishedAt=datetime.now(timezone.utc).isoformat())
            self._notify_state()

    def _persist_check(self, status, error=None):
        if self.check_record is None:
            return
        record = dict(self.check_record, status=status, error=error,
                      output=self.state["output"],
                      finishedAt=self.check_record.get("finishedAt", datetime.now(timezone.utc).isoformat()),
                      noCurrentOverride=self.state.get("noCurrentOverride", False),
                      noCurrentOverrideAt=self.state.get("noCurrentOverrideAt"))
        directory = self.output_root / "electrical-checks"
        directory.mkdir(parents=True, exist_ok=True)
        identifier = self.check_record.setdefault(
            "id", datetime.now().strftime("check-%Y%m%d-%H%M%S-%f"))
        (directory / f"{identifier}.json").write_text(
            json.dumps(record, indent=2, allow_nan=False), encoding="utf-8")
        with (directory / f"{identifier}.csv").open("w", newline="", encoding="utf-8") as stream:
            writer = csv.DictWriter(stream, fieldnames=["step", "setVoltage", "voltage", "current", "timestamp"])
            writer.writeheader()
            writer.writerows(record["rawReadings"])
        with self.lock:
            self.state["electricalCheck"] = dict(record, id=identifier)

    def _check(self, session):
        if self.cancel_event.is_set():
            raise InterruptedError("Acquisition cancelled.")
        if time.monotonic() - self.heartbeat_at > 8:
            raise RuntimeError("Viewer heartbeat lost for 8 seconds; stopping excitation output.")
        if self.camera.session != session or not self.camera.status()["nativeRunning"]:
            raise RuntimeError("Camera stopped or restarted during acquisition.")

    def _work(self, kind, settings):
        failed = None
        cancelled = False
        combined = kind == "workflow"
        with self.lock:
            self.acquiring = True
        try:
            if combined:
                self._workflow(settings)
                kind = "run"
            session = self.camera.session
            self.safe_off(zero=False)
            with self.lock:
                self.state["output"] = "off"
                self._notify_state()
            if kind == "electrical":
                self._electrical(settings)
            elif kind == "cold":
                self._cold(settings, session)
            else:
                self._run(settings, session)
                if settings["postShutter"]:
                    with self.lock:
                        self.state.update(state="postcalibration", output="off")
                        self._notify_state()
                    before = self.cold_shutter
                    before_stats = dict(self.pre_shutter_stats)
                    profile = reference_profile(settings.get("quality", "fast"))
                    after, after_stats = self.camera.recalibrate(
                        profile["shutterFrames"], profile["shutterSettleSeconds"])
                    after_details = self.camera.calibration_details(session)
                    valid = ~(self.cold_details["shutterBadPixels"] | after_details["shutterBadPixels"])
                    diagnostic = shutter_drift(before, after,
                                               before_stats.get("referenceNoiseADC", 0),
                                               after_stats["referenceNoiseADC"], valid)
                    diagnostic["stationaryReferences"] = not (
                        before_stats.get("stationarityWarning", False) or after_stats["stationarityWarning"])
                    diagnostic["measurementWarning"] = (
                        "Spatial reference changed beyond independent-noise estimate; nonlinear detector drift "
                        "may contaminate amplitude/phase. SNR alone does not distinguish systematic drift from heating."
                        if diagnostic["significant"] else
                        "No significant endpoint pattern change detected; intermediate drift is still unmeasured.")
                    np.savez_compressed(storage.data_dir(self.directory) / "post-shutter.npz", shutter=after)
                    np.savez_compressed(storage.data_dir(self.directory) / "post-shutter-frames.npz",
                                        **after_details)
                    with self.lock:
                        self.state["postShutter"] = dict(**diagnostic, calibration=after_stats)
                        self.state["coldReady"] = False
                        self._notify_state()
                    self.cold_session = None
        except InterruptedError as exc:
            cancelled = True
            _log().info("%s", exc)
        except (RuntimeError, OSError, ValueError, serial.SerialException, VisaError, np.linalg.LinAlgError) as exc:
            failed = str(exc)
            _log().exception("Lock-in acquisition failed")
        finally:
            try:
                self.safe_off(zero=False)
                self._release_local()
                with self.lock:
                    self.state["output"] = "off"
            except LINK_ERRORS as exc:
                failed = f"{failed or 'Acquisition ended'}; OUTPUT OFF NOT CONFIRMED: {exc}. Use the front-panel OUTPUT key."
                with self.lock:
                    self.state["output"] = "unknown"
                _log().exception("Could not confirm excitation output off")
            if (kind == "electrical" or combined) and self.check_record is not None:
                try:
                    self._persist_check("error" if failed else "cancelled" if cancelled else "complete", failed)
                except (OSError, ValueError, TypeError) as exc:
                    failed = f"{failed or 'Check ended'}; electrical diagnostics could not be saved: {exc}"
                    _log().exception("Electrical diagnostics persistence failed")
            camera_stopped = False
            if kind == "run" and settings.get("stopCamera"):
                try:
                    self.camera.stop()
                    camera_stopped = True
                    self.cold_session = None
                except (RuntimeError, OSError) as exc:
                    failed = f"{failed or 'Run ended'}; camera stop failed: {exc}"
                    _log().exception("Could not stop camera after measurement")
            with self.lock:
                self.acquiring = False
            terminal_state = ("error" if failed else "cancelled" if cancelled else
                              self.electrical_return_state if kind == "electrical" else
                              "ready" if kind == "cold" else "complete")
            persist_error = None
            with self.lock:
                self.state["continueToken"] = None
                self.workflow_token = None
                if combined and (failed or cancelled):
                    self.cold_session = None
                    self.state["coldReady"] = False
                if camera_stopped:
                    self.state.update(cameraStopped=True, coldReady=False)
                if kind == "run" and not failed and not cancelled:
                    self.state["progress"] = 1
                if self.directory is not None and kind == "run":
                    prev_state, prev_error = self.state.get("state"), self.state.get("error")
                    self.state.update(state=terminal_state, error=failed)
                    try:
                        self._save_summary()
                        np.savez_compressed(storage.data_dir(self.directory) / "maps.npz", **self.maps)
                    except OSError as exc:
                        persist_error = f"{failed or 'Run ended'}; failed to persist results: {exc}"
                        terminal_state = "error"
                        _log().exception("Result persistence failed")
                    finally:
                        if terminal_state == "complete":
                            self.state.update(state="postcalibration", stage="Saving report", error=prev_error)
                            self._notify_state()
                        else:
                            self.state.update(state=prev_state, error=prev_error)
            warning = None
            if kind == "run" and self.directory is not None and terminal_state == "complete":
                run_directory = self.directory
                try:
                    storage.finalize_session(run_directory, settings.get("saveMode", storage.DEFAULT_SAVE_MODE))
                except (OSError, ValueError, RuntimeError, ImportError) as exc:
                    _log().exception("Session report/metadata generation failed")
                    warning = f"Measurement saved, but report/metadata generation failed: {exc}"
            with self.lock:
                self.state.update(state=terminal_state, error=persist_error or failed)
                if warning is not None:
                    self.state["warning"] = warning
                if self.worker is threading.current_thread():
                    self._finished_worker = self.worker
                self._notify_state()

    def _cold(self, settings, session):
        until = time.monotonic() + settings["cooldown"]
        while time.monotonic() < until:
            self._check(session)
            with self.lock:
                self.state["remaining"] = max(0, until - time.monotonic())
            self.cancel_event.wait(0.05)
        profile = reference_profile(settings.get("quality", "fast"))
        if (self.camera.reference_frames, self.camera.reference_settle) != (
                profile["shutterFrames"], profile["shutterSettleSeconds"]):
            with self.lock:
                self.state["state"] = "cold"
                self._notify_state()
            self.camera.recalibrate(profile["shutterFrames"], profile["shutterSettleSeconds"])
            self._check(session)
        with self.lock:
            self.state["state"] = "cold"
            self._notify_state()
        shutter = self.camera.calibration_reference(session)
        self.pre_shutter_stats = dict(getattr(self.camera, "reference_stats", {}) or {})
        self.cold_details = self.camera.calibration_details(session)
        sequence = self.camera.status()["sequence"]
        images = []
        times = []
        started = time.monotonic()
        seconds = reference_profile(settings.get("quality", "fast"))["coldSeconds"]
        end = started + seconds
        covered = False
        while not covered:
            self._check(session)
            for sequence, stamp, image in self.camera.samples_after(sequence):
                if stamp >= end:
                    covered = True
                    break
                if stamp < started:
                    continue
                images.append(image.astype(np.float64))
                times.append(stamp)
            if time.monotonic() > end + 2:
                raise RuntimeError(f"Camera did not deliver a complete {seconds:g}-second cold reference.")
            self.cancel_event.wait(0.02)
        if len(images) < 20 * seconds:
            raise RuntimeError(f"Too few frames for {seconds:g}-second cold reference (minimum {int(20 * seconds)}).")
        if times[0] - started > 0.2 or end - times[-1] > 0.2 or np.max(np.diff(times)) > 0.2:
            raise RuntimeError(f"Camera gaps prevented a complete {seconds:g}-second cold reference.")
        cold_raw = np.mean(images, axis=0)
        self.cold_details.update(coldFrames=np.asarray(images, dtype="<u2"),
                                 coldSeconds=np.asarray(times) - started)
        cold = cold_raw - shutter + float(shutter.mean())
        noise = np.std(images, axis=0, ddof=1)
        with self.lock:
            self.cold = cold
            self.cold_raw = cold_raw
            self.cold_shutter = shutter
            self.cold_noise = noise
            self.cold_session = session
            self.maps = dict(cold=cold, noise=noise)
            self.state.update(coldReady=True, coldFrames=len(images), coldNoise=float(np.median(noise)),
                              coldDrift=float(np.mean(images[-1] - images[0]) / (times[-1] - times[0])),
                              coldAt=datetime.now(timezone.utc).isoformat(),
                              coldIntegrationSeconds=seconds, coldCalibrated=True, quality=settings.get("quality", "fast"),
                              revision=self.state["revision"] + 1, progress=1)
            self._notify_state()

    def _run(self, settings, session):
        with self.lock:
            self.state["integrationStartedAt"] = datetime.now(timezone.utc).isoformat()
        self.smu.configure(settings["current"], settings["voltage"])
        self.output_root.mkdir(parents=True, exist_ok=True)
        self.directory = self.output_root / datetime.now().strftime("lockin-%Y%m%d-%H%M%S-%f")
        self.directory.mkdir()
        (self.directory / "raw").mkdir()
        with self.lock:
            self.state["runDirectory"] = self.directory.name
        np.savez_compressed(storage.data_dir(self.directory) / "cold.npz", cold=self.cold, raw=self.cold_raw,
                            shutter=self.cold_shutter, noise=self.cold_noise,
                            **getattr(self, "cold_details", {}))
        run_gain = getattr(self, "run_gain", None)
        details = getattr(self, "cold_details", {})
        valid_pixels = ~details.get("shutterBadPixels", np.zeros(self.cold.shape, dtype=bool))
        if run_gain is not None:
            np.savez_compressed(storage.data_dir(self.directory) / "gain.npz", **run_gain)
            valid_pixels &= run_gain["valid"]
        if not np.any(valid_pixels):
            raise RuntimeError("No valid detector pixels remain after calibration.")
        np.savez_compressed(storage.data_dir(self.directory) / "valid-pixels.npz", valid=valid_pixels)
        self.fit_valid_pixels = valid_pixels
        with self.lock:
            self.state.update(shutterCalibration=getattr(self, "pre_shutter_stats", {}),
                              kelvinPerADC=(float((run_gain["highTemperature"] - run_gain["lowTemperature"]) /
                                                 np.median(run_gain["high"] - run_gain["low"]))
                                            if run_gain is not None else None),
                              gainApplied=run_gain is not None,
                              validPixelPercent=float(100 * np.mean(valid_pixels)),
                              excludedPixelIndices=np.flatnonzero(~valid_pixels).tolist(),
                              centerPixelExcluded=not bool(valid_pixels[self.cold.shape[0] // 2, self.cold.shape[1] // 2]),
                              measurementUnits="gain-normalized ADC" if run_gain else "raw ADC",
                              cameraTimestampSource="host receive; exposure latency unmeasured")
        frequency = settings["frequency"]
        infinite = settings["infinite"]
        duration = None if infinite else settings["cycles"] / frequency
        fit = HarmonicFit(self.cold.shape, frequency, duration or 1 / frequency)
        sequence = self.camera.status()["sequence"]
        start = None
        edge = 0
        previous_stamp = None
        missed = 0
        edges = deque(maxlen=10000 if infinite else None)
        traces = deque(maxlen=10000 if infinite else None)
        last_maps = 0
        last_disk_check = 0
        last_measure = -math.inf
        pending_measure = None
        frame_store = (storage.FrameStore(self.directory, self.cold.shape) if settings.get("saveMode") == "debug"
                       else storage.NullFrameStore())
        onset_generation = self.camera.calibration_generation if settings.get("captureOnset") else None
        onset_store = (storage.FrameStore(self.directory, self.cold.shape, "onset.zarr")
                       if settings.get("captureOnset") else storage.NullFrameStore())
        onset_sequence = sequence
        onset_ready = False

        def capture_pending_onset():
            nonlocal onset_sequence
            if not settings.get("captureOnset") or not onset_ready:
                return
            for onset_sequence, captured, raw_image in self.camera.samples_after(onset_sequence):
                if start is None or captured < start + 2:
                    onset_store.append(raw_image, self.camera.metadata_for(onset_sequence), onset_sequence, captured)

        with open(
            storage.data_dir(self.directory) / "samples.csv", "w", newline="", encoding="utf-8"
        ) as samples, open(storage.data_dir(self.directory) / "edges.jsonl", "w", encoding="utf-8") as edge_log, \
                contextlib.closing(frame_store), contextlib.closing(onset_store), contextlib.ExitStack() as evidence_guard:
            evidence_guard.callback(capture_pending_onset)
            writer = csv.writer(samples)
            writer.writerow(["sequence", "seconds", "mean_delta_adc", "center_delta_adc"])
            if settings.get("captureOnset"):
                baseline_start = time.monotonic()
                onset_store.root.attrs.update(
                    timing="seconds array is absolute host monotonic receive time, NOT exposure time",
                    baselineStartMonotonic=baseline_start, calibrationGeneration=onset_generation,
                    firstEdgeMonotonic=None, limitation="Command/readback bracket is not an analog electrical edge.")
                baseline_sequence = sequence
                baseline_times = []
                with self.lock:
                    self.state["stage"] = "Output-OFF first-edge baseline"
                    self._notify_state()
                self.smu.output(False)
                while time.monotonic() < baseline_start + 2:
                    self._check(session)
                    if self.camera.calibration_generation != onset_generation:
                        raise RuntimeError("Calibration changed during first-edge baseline.")
                    for baseline_sequence, stamp, image in self.camera.samples_after(baseline_sequence):
                        if stamp >= baseline_start:
                            onset_store.append(image, self.camera.metadata_for(baseline_sequence),
                                               baseline_sequence, stamp)
                            baseline_times.append(stamp)
                    self.cancel_event.wait(.01)
                if (len(baseline_times) < 40 or baseline_times[0] - baseline_start > .2
                        or baseline_start + 2 - baseline_times[-1] > .2
                        or max(np.diff(baseline_times)) > .2):
                    raise RuntimeError("Continuous first-edge baseline was not captured; output remains OFF.")
                sequence = baseline_sequence
                onset_sequence = sequence
                onset_ready = True
                onset_store.root.attrs.update(
                    timing="seconds array is absolute host monotonic receive time, NOT exposure time",
                    baselineStartMonotonic=baseline_start, baselineFrames=len(baseline_times),
                    firstEdgeMonotonic=None, limitation="Command/readback bracket is not an analog electrical edge.")
            self._check(session)
            if settings.get("captureOnset") and self.camera.calibration_generation != onset_generation:
                raise RuntimeError("Calibration changed during first-edge recording.")
            if _shutil().disk_usage(self.directory).free < 256 * 1024 * 1024:
                raise RuntimeError("Less than 256 MiB disk space remains; output remains OFF.")
            self.smu.output(True)
            with self.lock:
                self.state.update(output="on", excitationVoltage=0)
                self._notify_state()
            while True:
                capture_pending_onset()
                self._check(session)
                if settings.get("captureOnset") and self.camera.calibration_generation != onset_generation:
                    raise RuntimeError("Calibration changed during first-edge recording.")
                now = time.monotonic()
                if start is not None and self.finish_event.is_set() and not self.state["stopAt"]:
                    boundary = (math.floor((now - start) * frequency) + 1) / frequency
                    duration = min(duration, boundary) if duration is not None else boundary
                    with self.lock:
                        self.state["stopAt"] = duration
                        self._notify_state()
                if now - last_disk_check >= 1:
                    if _shutil().disk_usage(self.directory).free < 256 * 1024 * 1024:
                        raise RuntimeError("Less than 256 MiB disk space remains; stopping acquisition.")
                    last_disk_check = now
                if start is not None and duration is not None and now >= start + duration:
                    break
                if start is None or now >= start + edge / (2 * frequency):
                    requested = now if start is None else start + edge / (2 * frequency)
                    enabled = edge % 2 == 0
                    target = settings["voltage"] if enabled else 0
                    stamp, uncertainty = self.smu.set_voltage(target)
                    if start is None:
                        start = stamp
                        if settings.get("captureOnset"):
                            onset_store.root.attrs.update(firstEdgeMonotonic=start, firstEdgeBracketSeconds=uncertainty)
                            with self.lock:
                                self.state["stage"] = "Integrating; first-edge evidence recorded"
                                self.state["onsetEvidence"] = dict(
                                    path="raw/onset.zarr", firstEdgeMonotonic=start,
                                    firstEdgeBracketSeconds=uncertainty, baselineFrames=len(baseline_times),
                                    limitation="Host receive versus command/readback, not physical electrical/optical timing.")
                                self._notify_state()
                    jitter = stamp - requested
                    if abs(jitter) > min(0.25, .4 / frequency):
                        raise RuntimeError(f"Modulation edge was {jitter:.3f}s late; phase timing is unreliable.")
                    edges.append(dict(seconds=stamp - start, on=enabled, targetVoltage=target,
                                      jitter=jitter, bracket=uncertainty,
                                      earliestSeconds=stamp - start - uncertainty / 2,
                                      latestSeconds=stamp - start + uncertainty / 2,
                                      timingSource="host command/readback bracket, not measured electrical edge"))
                    edge_log.write(json.dumps(edges[-1]) + "\n")
                    edge_log.flush()
                    with self.lock:
                        self.state.update(output="on", excitationVoltage=target)
                        self._notify_state()
                    if not enabled:
                        pending_measure = None
                    elif settings.get("captureOnset") and edge == 0:
                        last_measure = stamp
                        measurement_before = time.monotonic()
                        voltage, current = self.smu.measure()
                        initial_readings = [(voltage, current), self.smu.measure(), self.smu.measure()]
                        for measured_v, measured_i in initial_readings:
                            if (abs(measured_v) > voltage_ceiling(self.source, settings["voltage"])
                                    or abs(measured_i) > settings["current"] * 1.05):
                                raise RuntimeError("Initial electrical reading exceeded source limits.")
                        initial_currents = np.asarray([item[1] for item in initial_readings])
                        current_sem = float(np.std(initial_currents, ddof=1) / math.sqrt(3))
                        with self.lock:
                            self.state["initialElectrical"] = dict(
                                readings=initial_readings, currentSEM=current_sem,
                                currentResolved=bool(abs(np.mean(initial_currents)) > max(5e-12, 3 * current_sem)))
                        if not self.state["initialElectrical"]["currentResolved"]:
                            raise RuntimeError("No resolved current at first activation; authorized experiment stopped without override.")
                        measurement_after = time.monotonic()
                        edges[-1].update(voltage=voltage, current=current, power=voltage * current,
                                         measurementEarliestSeconds=measurement_before - start,
                                         measurementLatestSeconds=measurement_after - start)
                        if abs(voltage) > voltage_ceiling(self.source, settings["voltage"]) or abs(current) > settings["current"] * 1.05:
                            raise RuntimeError("Electrical reading exceeded configured source limits.")
                        with self.lock:
                            self.state.update(measuredVoltage=voltage, measuredCurrent=current,
                                              measuredPower=voltage * current,
                                              compliance=abs(current) >= settings["current"] * 0.98)
                            self._notify_state()
                        edge_log.write(json.dumps(dict(type="measurement", **edges[-1])) + "\n")
                        edge_log.flush()
                    elif stamp - last_measure >= 1 - 1e-6:
                        last_measure = stamp
                        settle = min(0.35, 0.25 / frequency)
                        pending_measure = (edges[-1], stamp + settle)
                    edge += 1
                if pending_measure is not None and start is not None:
                    measure_edge, due_at = pending_measure
                    now_measure = time.monotonic()
                    next_edge_at = start + edge / (2 * frequency)
                    if now_measure >= next_edge_at - 0.02:
                        pending_measure = None
                    elif now_measure >= due_at:
                        pending_measure = None
                        measurement_before = now_measure
                        voltage, current = self.smu.measure()
                        measurement_after = time.monotonic()
                        measure_edge.update(voltage=voltage, current=current, power=voltage * current,
                                            measurementEarliestSeconds=measurement_before - start,
                                            measurementLatestSeconds=measurement_after - start)
                        if abs(voltage) > voltage_ceiling(self.source, settings["voltage"]) or abs(current) > settings["current"] * 1.05:
                            raise RuntimeError("Electrical reading exceeded configured source limits.")
                        with self.lock:
                            self.state.update(measuredVoltage=voltage, measuredCurrent=current,
                                              measuredPower=voltage * current,
                                              compliance=abs(current) >= settings["current"] * 0.98)
                            self._notify_state()
                        edge_log.write(json.dumps(dict(type="measurement", **measure_edge)) + "\n")
                        edge_log.flush()
                for sequence, stamp, image in self.camera.samples_after(sequence):
                    t = stamp - start
                    if t < 0 or (duration is not None and t >= duration):
                        continue
                    if previous_stamp is not None and stamp - previous_stamp > 0.2:
                        missed += 1
                    previous_stamp = stamp
                    delta = image.astype(np.float64) - self.cold_raw
                    if run_gain is not None:
                        delta *= run_gain["gain"]
                    delta[~valid_pixels] = 0
                    fit.add(t, delta)
                    frame_store.append(image, self.camera.metadata_for(sequence), sequence, t)
                    mean = float(np.mean(delta[valid_pixels]))
                    center = (float(delta[delta.shape[0] // 2, delta.shape[1] // 2])
                              if valid_pixels[delta.shape[0] // 2, delta.shape[1] // 2] else None)
                    writer.writerow([sequence, t, mean, center])
                    traces.append([t, mean, center])
                    with self.lock:
                        self.state.update(samples=fit.count, elapsed=t, progress=t / duration if duration else 0,
                                          cyclesDone=t * frequency, gaps=missed)
                    if t >= 1 / frequency and t - last_maps >= 2:
                        self._publish(fit, delta, traces, edges)
                        last_maps = t
                if now - (previous_stamp if previous_stamp is not None else start) > 1:
                    raise RuntimeError("Camera has delivered no fresh frames for one second.")
                self.cancel_event.wait(0.01)
            self.safe_off()
            with self.lock:
                self.state.update(output="off", excitationVoltage=0)
                if settings.get("captureOnset"):
                    self.state["stage"] = "Integration complete; output OFF"
                self._notify_state()
            if fit.count < duration * max(10, 4 * frequency) or missed > 0:
                raise RuntimeError("Insufficient sampling or frame gaps >200ms; inspect raw data before analysis.")
            self._publish(fit, delta, traces, edges)
            np.savez_compressed(storage.data_dir(self.directory) / "maps.npz", **self.maps)
            (storage.data_dir(self.directory) / "edges.json").write_text(json.dumps(list(edges), indent=2), encoding="utf-8")
            with self.lock:
                self.state["progress"] = 1
                self.state["runDirectory"] = self.directory.name
                self.state.update(elapsed=duration, cyclesDone=round(duration * frequency),
                                  edgeCount=edge)
                self._notify_state()

    def _publish(self, fit, delta, traces, edges):
        maps = fit.maps()
        amplitude = maps["amplitude"]
        valid = self.fit_valid_pixels
        peak = np.unravel_index(np.argmax(np.where(valid, amplitude, -np.inf)), amplitude.shape)
        quality = timing_quality(fit.frequency, edges)
        median_uncertainty = (
            float(np.median(fit.last_uncertainty[valid]))
            if getattr(fit, "last_uncertainty", None) is not None else None
        )
        with self.lock:
            self.maps = dict(cold=self.cold, delta=delta.copy(), **maps)
            self.state.update(state="running", revision=self.state["revision"] + 1,
                              peakAmplitude=float(amplitude[peak]),
                              peakPhase=float(maps["phase"][peak]) if np.isfinite(maps["phase"][peak]) else None,
                              peakXY=[int(peak[1]), int(peak[0])],
                              medianNoise=float(np.median(maps["noise"][valid])),
                              medianAmplitudeUncertainty=median_uncertainty,
                              validPhasePercent=float(np.mean(maps["snr"] >= 3) * 100),
                              maxEdgeJitter=max(abs(item["jitter"]) for item in edges),
                              timingQuality=quality,
                              medianDriftADCPerSecond=float(np.median(maps["drift"][valid])),
                              hotspots=find_hotspots(maps),
                              trace=list(traces)[::max(1, len(traces) // 300)],
                              runDirectory=self.directory.name)
            self._notify_state()

    def _save_summary(self):
        if self.state.get("workflow") and self.state.get("electricalCheck"):
            record = dict(self.state["electricalCheck"],
                          noCurrentOverride=self.state.get("noCurrentOverride", False),
                          integrationStartedAt=self.state.get("integrationStartedAt"))
            (self.directory / "electrical-check.json").write_text(
                json.dumps(record, indent=2, allow_nan=False), encoding="utf-8")
            with (self.directory / "electrical-check.csv").open("w", newline="", encoding="utf-8") as stream:
                writer = csv.DictWriter(stream, fieldnames=[
                    "step", "setVoltage", "voltage", "current", "timestamp"])
                writer.writeheader()
                writer.writerows(record["rawReadings"])
        summary = {**self.state, "units": self.state.get("measurementUnits", "raw ADC") + "; phase in degrees",
                   "phaseConvention": "y=DC+drift*t+A*sin(2*pi*f*t-lag); positive lag follows heating",
                   "timing": "host monotonic receive timestamps, not exposure hardware sync",
                   "rawShape": [self.state["samples"], *self.cold.shape], "rawDtype": "<u2"}
        summary["metadataShape"] = [self.state["samples"], 4, 256]
        summary["simulated"] = bool(self.state.get("simulated") or self._is_simulated(self.state.get("settings")))
        summary["sourceInstrument"] = SOURCES[self.source]["instrument"]
        summary["software"] = {"name": NAME, "version": VERSION}
        (storage.data_dir(self.directory) / "summary.json").write_text(json.dumps(summary, indent=2, allow_nan=False), encoding="utf-8")

    def map_bytes(self):
        with self.lock:
            if not self.maps:
                raise RuntimeError("No reference or lock-in maps available.")
            blank = np.full(self.cold.shape, np.nan)
            return b"".join(np.asarray(self.maps.get(name, blank), dtype="<f4").tobytes() for name in MAP_NAMES)

    def measurements(self):
        entries = []
        default_file = self.output_root / "lockin-default-example.json"
        default = json.loads(default_file.read_text(encoding="utf-8")) if default_file.exists() else {}
        for directory in sorted(self.output_root.glob("lockin-*"), reverse=True):
            if not directory.is_dir() or not (storage.data_dir(directory) / "summary.json").exists():
                continue
            try:
                summary = json.loads((storage.data_dir(directory) / "summary.json").read_text(encoding="utf-8"))
                if summary.get("state") != "complete":
                    continue
                required = ["cold.npz", "maps.npz"]
                if not summary.get("exampleSchema"):
                    required.extend(("samples.csv", "edges.jsonl"))
                if not all((storage.data_dir(directory) / name).is_file() for name in required):
                    continue
                settings = summary["settings"]
                evaluation_file = storage.data_dir(directory) / "evaluation.json"
                evaluation = json.loads(evaluation_file.read_text(encoding="utf-8")) if evaluation_file.exists() else {}
                is_default = directory.name == default.get("id")
                sample = settings.get("sample", "")
                label = evaluation.get("label") or (
                    default.get("label") if is_default else
                    f'{sample + " | " if sample else ""}{directory.name} | {settings["frequency"]:g} Hz / {summary["elapsed"]:g} s')
                entries.append(dict(id=directory.name, label=label, default=is_default, sample=sample,
                                    frequency=settings["frequency"], seconds=summary["elapsed"],
                                    frames=summary["samples"]))
            except (OSError, ValueError, KeyError, TypeError) as exc:
                _log().warning("Cannot list saved measurement %s: %s", directory.name, exc)
        return sorted(entries, key=lambda item: not item["default"])

    def load_measurement(self, identifier):
        if not isinstance(identifier, str) or not re.fullmatch(r"lockin-\d{8}-\d{6}-\d{6}", identifier):
            raise ValueError("Invalid saved measurement identifier.")
        with self.lock:
            if self.active():
                raise RuntimeError("Stop acquisition before loading a saved measurement.")
            if (self.state.get("output") == "unknown" and self.smu is None
                    and self.state.get("connected")):
                raise RuntimeError("Confirm excitation output OFF before loading a saved measurement.")
            directory = self.output_root / identifier
            if directory.resolve().parent != self.output_root.resolve():
                raise ValueError("Saved measurement must be inside the measurement directory.")
            summary = json.loads((storage.data_dir(directory) / "summary.json").read_text(encoding="utf-8"))
            if summary.get("state") != "complete":
                raise ValueError("Only completed measurements can be loaded for evaluation.")
            if (not isinstance(summary.get("settings"), dict)
                    or not all(key in summary["settings"] for key in ("frequency", "cycles", "current", "voltage"))
                    or summary.get("rawDtype") != "<u2"):
                raise ValueError("Saved acquisition settings or raw format are missing.")
            validate_settings(summary["settings"])
            shape = summary.get("rawShape")
            if (not isinstance(shape, list) or len(shape) != 3 or shape[1:] != [192, 256]
                    or type(shape[0]) is not int or shape[0] < 1 or shape[0] != summary.get("samples")):
                raise ValueError("Invalid measurement dimensions or sample count.")
            if (storage.data_dir(directory) / "frames.u16").is_file():
                if (storage.data_dir(directory) / "frames.u16").stat().st_size != math.prod(shape) * 2:
                    raise ValueError("Saved raw frame file is truncated or has an incorrect size.")
            elif (storage.data_dir(directory) / "frames.zarr").is_dir():
                if tuple(storage.open_frames(directory).shape) != tuple(shape):
                    raise ValueError("Saved Zarr frame store does not match the recorded dimensions.")
            with np.load(storage.data_dir(directory) / "maps.npz", allow_pickle=False) as stored:
                if not all(name in stored for name in MAP_NAMES):
                    raise ValueError("Saved measurement is missing result maps.")
                maps = {name: stored[name].astype(np.float64) for name in MAP_NAMES}
            if any(image.shape != (192, 256) for image in maps.values()):
                raise ValueError("Saved map dimensions must be 256 x 192.")
            if any(not np.isfinite(image).all() for name, image in maps.items() if name != "phase"):
                raise ValueError("Saved measurement contains nonfinite map values.")
            with np.load(storage.data_dir(directory) / "cold.npz", allow_pickle=False) as stored:
                cold_raw = stored["raw"].copy() if "raw" in stored else None
                shutter = stored["shutter"].copy() if "shutter" in stored else None
            validity_file = storage.data_dir(directory) / "valid-pixels.npz"
            if validity_file.exists():
                with np.load(validity_file, allow_pickle=False) as stored:
                    validity = stored["valid"]
                if validity.shape != (192, 256) or not np.isin(validity, [0, 1]).all():
                    raise ValueError("Invalid recorded detector-pixel mask.")
                summary["excludedPixelIndices"] = np.flatnonzero(~validity.astype(bool)).tolist()
            evaluation_file = storage.data_dir(directory) / "evaluation.json"
            evaluation = json.loads(evaluation_file.read_text(encoding="utf-8")) if evaluation_file.exists() else {}
            self.safe_off()
            self._release_local()
            self.camera.stop()
            revision = self.state["revision"] + 1
            connected = self.smu is not None
            self.state = {**summary, "state": "saved", "saved": True, "error": None,
                          "simulated": bool(summary.get("simulated")
                                            or summary.get("settings", {}).get("source") == "virtual"),
                          "connected": connected, "output": "off" if connected else "not connected",
                          "coldReady": True, "revision": revision, "runDirectory": identifier,
                          "evaluation": evaluation, "stopRequested": False, "stopAt": None,
                          "source": self.source, "sourceName": SOURCES[self.source]["label"],
                          "sources": source_catalog()}
            self.directory = directory
            self.cold = maps["cold"]
            self.cold_raw = cold_raw
            self.cold_shutter = shutter
            self.cold_noise = maps["noise"]
            self.cold_session = None
            self.maps = maps
            self._notify_state()
            return self.status()

    def save_measurement(self, data):
        with self.lock:
            if self.active() or self.directory is None or self.state["state"] not in ("complete", "saved"):
                raise RuntimeError("Complete or load a measurement before saving evaluation settings.")
            label = data.get("label", "")
            view = data.get("view", {})
            if not isinstance(label, str) or len(label) > 120 or not isinstance(view, dict):
                raise ValueError("Expected a label up to 120 characters and a view settings object.")
            payload = json.dumps(dict(label=label.strip(), view=view), allow_nan=False)
            if len(payload) > 16384:
                raise ValueError("Evaluation settings exceed 16 KiB.")
            target = storage.data_dir(self.directory) / "evaluation.json"
            temporary = target.with_suffix(".tmp")
            temporary.write_text(payload, encoding="utf-8")
            temporary.replace(target)
            if (storage.data_dir(self.directory) / "manifest.sha256").is_file():
                summary = json.loads((storage.data_dir(self.directory) / "summary.json").read_text(encoding="utf-8"))
                storage.write_manifest_and_crate(self.directory, summary,
                                                summary.get("storage", {}).get("mode", "daily"))
            archive = self.directory.with_suffix(".zip")
            if archive.exists():
                archive.unlink()
            self.state["evaluation"] = json.loads(payload)
            self._notify_state()
            return self.status()

    def finish_cycle(self):
        with self.lock:
            if not self.active() or self.state["state"] not in ("starting", "running"):
                raise RuntimeError("No integration is running.")
            self.finish_event.set()
            self.state["stopRequested"] = True
            self._notify_state()
            return self.status()

    def stop_for_camera(self):
        """Stop active bench acquisition before stopping the camera, without blocking on report generation."""
        with self.lock:
            acquiring = self.acquiring
        if acquiring:
            self.cancel()

    def cancel(self):
        self.cancel_event.set()
        worker = self.worker
        if worker is not None and worker is not self._finished_worker:
            worker.join(timeout=5)
            if worker.is_alive() and self.acquiring:
                if self._is_simulated():
                    raise RuntimeError("Simulated acquisition did not stop within 5 seconds.")
                raise RuntimeError("Acquisition did not stop. Use the excitation source front-panel OUTPUT key.")
        return self.status()

    def close(self):
        self.cancel()
        device = self.smu
        if device is not None:
            try:
                self.safe_off()
            finally:
                device.close()
