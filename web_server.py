"""Local T2S+ live view: browser webcam preview and lossless DirectShow capture."""

import argparse
import base64
import json
import logging
import os
import secrets
import socket
import shutil
import subprocess
import re
import sys
import threading
import time
import webbrowser
import zipfile
from collections import deque
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from urllib.error import URLError
from urllib.request import ProxyHandler, build_opener

from diagnostics import configure_backend

if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(levelname)s: %(message)s")
    configure_backend()

    def log_uncaught(kind, value, traceback):
        logging.getLogger("thermal").critical("Uncaught backend failure", exc_info=(kind, value, traceback))
        sys.__excepthook__(kind, value, traceback)

    sys.excepthook = log_uncaught
    threading.excepthook = lambda args: log_uncaught(
        args.exc_type, args.exc_value, args.exc_traceback)

import cv2
import storage
import numpy as np
from calibration import reference_moments, reference_profile, shutter_statistics, shutter_bad_pixels, gain_calibration, temperature_preview
from camera_backends import DirectShowCameraBackend, V4L2CameraBackend, default_camera_backend
from drivers.virtual import VIRTUAL_BENCH
from lockin import LockInService
import pico_flash
from example_data import install_examples
from app_metadata import NAME, VERSION


LOG = logging.getLogger("thermal")
WEB_ROOT = Path(__file__).with_name("web")
WIDTH, HEIGHT, METADATA_ROWS = 256, 192, 4
FRAME_BYTES = WIDTH * (HEIGHT + METADATA_ROWS) * 2
MAX_REFERENCE_FRAMES = 6000


def unpack_frame(payload):
    if len(payload) != FRAME_BYTES:
        raise ValueError(f"Expected {FRAME_BYTES} camera bytes, received {len(payload)}")
    return np.frombuffer(payload, dtype="<u2").reshape(
        HEIGHT + METADATA_ROWS, WIDTH
    )[:HEIGHT].copy()


def correct_frame(frame, reference):
    corrected = frame.astype(np.float32) - reference + float(reference.mean())
    return np.clip(corrected, 0, 65535).astype("<u2")


class CameraService:
    def __init__(self, device_index, device_name, ffmpeg, backend=None):
        self.device_index = device_index
        self.device_name = device_name
        self.ffmpeg = ffmpeg
        self.backend = backend or default_camera_backend()
        self.lock = threading.RLock()
        self.condition = threading.Condition()
        self.process = None
        self.thread = None
        self.payload = None
        self.sequence = 0
        self.error = None
        self.reference = None
        self.reference_payload = None
        self.fps = 0.0
        self.captured_at = 0.0
        self.session = 0
        self.samples = deque(maxlen=512)
        self.metadata = {}
        self.transport_frame = None
        self.reference_stats = {}
        self.reference_details = {}
        self.recalibrate_event = threading.Event()
        self.reference_frames = 25
        self.reference_settle = 0.8
        self.calibration_generation = 0
        self.gain_targets = {}
        self.gain = None
        self.virtual_mode = False
        self._virtual_stop = threading.Event()

    def status(self):
        with self.condition:
            thread = self.thread
            return {
                "device": "Virtual PCB Camera (Demo)" if self.virtual_mode else self.device_name,
                "deviceIndex": self.device_index,
                "width": WIDTH,
                "height": HEIGHT,
                "metadataRows": METADATA_ROWS,
                "nativeAvailable": self.ffmpeg is not None,
                "nativeRunning": thread is not None and thread.is_alive(),
                "simulated": self.virtual_mode,
                "sequence": self.sequence,
                "fps": round(self.fps, 1),
                "error": self.error,
                "shutter": self.reference_stats,
                "calibrating": self.recalibrate_event.is_set(),
                "referenceProfile": {"frames": self.reference_frames, "settleSeconds": self.reference_settle},
                "gainReady": self.gain is not None,
                "session": self.session,
                "calibrationGeneration": self.calibration_generation,
            }

    def _prepare(self):
        self.device_index, self.device_name = self.backend.prepare(
            self.device_index, self.device_name, self.ffmpeg, WIDTH, HEIGHT, METADATA_ROWS,
        )
        self.shutter_at = time.monotonic()

    def prepare_browser(self):
        with self.lock:
            self.start()
            try:
                with self.condition:
                    ready = self.condition.wait_for(
                        lambda: self.reference_payload is not None or self.error,
                        timeout=5,
                    )
                    if self.error:
                        raise RuntimeError(self.error)
                    if not ready:
                        raise RuntimeError("Timed out acquiring the shutter reference.")
                    reference = base64.b64encode(self.reference_payload).decode("ascii")
            finally:
                self.stop()
            return {**self.status(), "reference": reference, "referenceFrames": 25}

    def start(self):
        with self.lock:
            self.stop()
            if not self.ffmpeg:
                raise RuntimeError("FFmpeg is required for shutter calibration and raw capture; install it on PATH.")
            self._prepare()
            command = self.backend.ffmpeg_command(
                self.ffmpeg, self.device_name, WIDTH, HEIGHT, METADATA_ROWS,
            )
            with self.condition:
                self.virtual_mode = False
                self._virtual_stop.clear()
                self.session += 1
                self.samples.clear()
                self.payload = None
                self.reference = None
                self.reference_payload = None
                self.error = None
                self.fps = 0.0
                self.metadata.clear()
                self.transport_frame = None
                self.recalibrate_event.set()
                self.gain_targets.clear()
                self.gain = None
            self.process = subprocess.Popen(
                command, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                **self.backend.popen_kwargs(),
            )
            self.capture_errors = deque(maxlen=30)
            self.stderr_thread = threading.Thread(target=self._capture_stderr,
                                                   args=(self.process, self.capture_errors), daemon=True)
            self.stderr_thread.start()
            self.thread = threading.Thread(
                target=self._capture, args=(self.process,), daemon=True,
            )
            self.thread.start()

    def start_virtual(self):
        with self.lock:
            self.stop()
            VIRTUAL_BENCH.reset_thermal()
            with self.condition:
                self.virtual_mode = True
                self._virtual_stop.clear()
                self.session += 1
                self.samples.clear()
                self.payload = None
                self.reference = None
                self.reference_payload = None
                self.error = None
                self.fps = 0.0
                self.metadata.clear()
                self.transport_frame = None
                self.recalibrate_event.set()
                self.gain_targets.clear()
                self.gain = None
            self.thread = threading.Thread(target=self._capture_virtual, daemon=True)
            self.thread.start()
            return self.status()

    def _capture_virtual(self):
        references = []
        reference_metadata = []
        reference_times = []
        reference_sum = None
        collecting = False
        target, settle = 25, 0.08
        shutter_at = None
        reopen_at = None
        frame_times = deque(maxlen=126)
        next_tick = time.monotonic()
        try:
            while not self._virtual_stop.is_set():
                now = time.monotonic()
                wait = next_tick - now
                if wait > 0:
                    if self._virtual_stop.wait(wait):
                        break
                next_tick = max(time.monotonic() - 0.08, next_tick + 0.04)
                now = time.monotonic()
                shutter_closed = self.recalibrate_event.is_set()
                data = VIRTUAL_BENCH.next_raw_payload(shutter_closed=shutter_closed, dt_sec=0.04)
                frame = unpack_frame(data)
                if self.recalibrate_event.is_set() and shutter_at is None:
                    shutter_at = now
                    with self.condition:
                        target = self.reference_frames
                        settle = min(self.reference_settle, 0.08)
                    references = []
                    reference_metadata = []
                    reference_times = []
                    reference_sum = np.zeros((HEIGHT, WIDTH))
                    collecting = True
                    self.payload = None
                if shutter_at is not None and collecting:
                    if now - shutter_at < settle:
                        continue
                    references.append(frame)
                    reference_sum += frame
                    if len(references) <= 64:
                        reference_metadata.append(np.frombuffer(data, dtype="<u2")[HEIGHT * WIDTH:].copy())
                    reference_times.append(now - shutter_at)
                    if len(references) == target:
                        moments = reference_moments(references)
                        stats = shutter_statistics(references, moments)
                        stats["integrationSpanSeconds"] = reference_times[-1] - reference_times[0]
                        stats["settleSeconds"] = settle
                        half = target // 2
                        stats["stationarityWarning"] = bool(stats["splitHalfRmsADC"] > max(
                            3 * stats["medianNoiseADC"] * np.sqrt(1 / half + 1 / (target - half)), 1))
                        with self.condition:
                            self.reference = reference_sum / target
                            self.reference_stats = stats
                            self.reference_details = dict(
                                shutterFrames=np.asarray(references, dtype="<u2"),
                                shutterMetadata=np.asarray(reference_metadata, dtype="<u2"),
                                shutterSeconds=np.asarray(reference_times),
                                shutterNoise=moments["noise"],
                                shutterBadPixels=shutter_bad_pixels(references, moments))
                            self.reference_payload = b"".join(
                                sample.tobytes() for sample in references
                            ) if target <= 64 else None
                        references = []
                        collecting = False
                        reopen_at = now + 0.04
                    continue
                if reopen_at is not None and now < reopen_at:
                    continue
                if reopen_at is not None:
                    with self.condition:
                        self.calibration_generation += 1
                        self.recalibrate_event.clear()
                        self.condition.notify_all()
                    shutter_at = reopen_at = None
                corrected = correct_frame(frame, self.reference)
                with self.condition:
                    frame_times.append(now)
                    if len(frame_times) > 1:
                        self.fps = (len(frame_times) - 1) / max(1e-6, now - frame_times[0])
                    self.payload = corrected.tobytes()
                    self.sequence += 1
                    self.captured_at = time.time()
                    self.samples.append((self.sequence, now, frame))
                    self.metadata[self.sequence] = bytes(data[HEIGHT * WIDTH * 2:])
                    self.metadata.pop(self.sequence - 512, None)
                    self.transport_frame = bytes(data)
                    self.condition.notify_all()
        except Exception as exc:
            LOG.error("Virtual capture failed: %s", exc)
            with self.condition:
                self.error = str(exc)
                self.payload = None
                self.condition.notify_all()

    @staticmethod
    def _capture_stderr(process, errors):
        for raw in iter(process.stderr.readline, b""):
            line = raw.decode("utf-8", errors="replace").strip()
            errors.append(line)
            LOG.error("FFmpeg: %s", line)

    def _capture(self, process):
        references = []
        reference_metadata = []
        reference_times = []
        reference_sum = None
        collecting = False
        target, settle = 25, 0.8
        shutter_at = None
        last_close = None
        reopen_at = None
        frame_times = deque(maxlen=126)
        try:
            with self.backend.control_session(self.device_name, self.device_index) as trigger_shutter:
                while True:
                    data = bytearray()
                    while len(data) < FRAME_BYTES:
                        chunk = process.stdout.read(FRAME_BYTES - len(data))
                        if not chunk:
                            detail = "\n".join(self.capture_errors)
                            raise RuntimeError(detail or "Camera stream ended or the camera was disconnected.")
                        data.extend(chunk)
                    frame = unpack_frame(data)
                    now = time.monotonic()
                    if self.recalibrate_event.is_set() and shutter_at is None:
                        trigger_shutter()
                        shutter_at = last_close = time.monotonic()
                        with self.condition:
                            target, settle = self.reference_frames, self.reference_settle
                        references = []
                        reference_metadata = []
                        reference_times = []
                        reference_sum = np.zeros((HEIGHT, WIDTH))
                        collecting = True
                        self.payload = None
                    if shutter_at is not None and collecting:
                        if now - last_close >= 0.4:
                            trigger_shutter()
                            last_close = time.monotonic()
                        if now - shutter_at < settle:
                            continue
                        references.append(frame)
                        reference_sum += frame
                        if len(references) <= 64:
                            reference_metadata.append(np.frombuffer(data, dtype="<u2")[HEIGHT*WIDTH:].copy())
                        reference_times.append(now - shutter_at)
                        if len(references) == target:
                            moments = reference_moments(references)
                            stats = shutter_statistics(references, moments)
                            stats["integrationSpanSeconds"] = reference_times[-1] - reference_times[0]
                            stats["settleSeconds"] = settle
                            half = target // 2
                            stats["stationarityWarning"] = bool(stats["splitHalfRmsADC"] > max(
                                3 * stats["medianNoiseADC"] * np.sqrt(1/half + 1/(target - half)), 1))
                            with self.condition:
                                self.reference = reference_sum / target
                                self.reference_stats = stats
                                self.reference_details = dict(
                                    shutterFrames=np.asarray(references, dtype="<u2"),
                                    shutterMetadata=np.asarray(reference_metadata, dtype="<u2"),
                                    shutterSeconds=np.asarray(reference_times),
                                    shutterNoise=moments["noise"],
                                    shutterBadPixels=shutter_bad_pixels(references, moments))
                                self.reference_payload = b"".join(
                                    sample.tobytes() for sample in references
                                ) if target <= 64 else None
                            references = []
                            collecting = False
                            reopen_at = last_close + 1.2
                        continue
                    if reopen_at is not None and now < reopen_at:
                        continue
                    if reopen_at is not None:
                        with self.condition:
                            self.calibration_generation += 1
                            self.recalibrate_event.clear()
                            self.condition.notify_all()
                        shutter_at = reopen_at = None
                    corrected = correct_frame(frame, self.reference)
                    with self.condition:
                        frame_times.append(now)
                        if len(frame_times) > 1:
                            self.fps = (len(frame_times) - 1) / (now - frame_times[0])
                        self.payload = corrected.tobytes()
                        self.sequence += 1
                        self.captured_at = time.time()
                        self.samples.append((self.sequence, now, frame))
                        self.metadata[self.sequence] = bytes(data[HEIGHT * WIDTH * 2:])
                        self.metadata.pop(self.sequence - 512, None)
                        self.transport_frame = bytes(data)
                        self.condition.notify_all()
        except self.backend.control_errors as exc:
            if self.process is process:
                LOG.error("Capture failed: %s", exc)
                with self.condition:
                    self.error = str(exc)
                    self.payload = None
                    self.condition.notify_all()
        finally:
            if process.poll() is None:
                process.terminate()
            try:
                process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                LOG.error("Camera capture process did not exit; killing owned PID %s", process.pid)
                process.kill()
                process.wait()

    def set_reference_profile(self, frames, settle):
        if not isinstance(frames, int) or isinstance(frames, bool) or not 25 <= frames <= MAX_REFERENCE_FRAMES:
            raise ValueError(f"Shutter reference needs 25 to {MAX_REFERENCE_FRAMES} frames.")
        if not isinstance(settle, (int, float)) or isinstance(settle, bool) or not 0 <= settle <= 10:
            raise ValueError("Shutter settling time must be 0 to 10 seconds.")
        with self.condition:
            self.reference_frames, self.reference_settle = frames, float(settle)

    def recalibrate(self, frames=None, settle=None):
        if frames is not None or settle is not None:
            self.set_reference_profile(self.reference_frames if frames is None else frames,
                                       self.reference_settle if settle is None else settle)
        with self.condition:
            if not self.thread or not self.thread.is_alive():
                raise RuntimeError("Start lossless capture before shutter calibration.")
            generation = self.calibration_generation
            timeout = 8 + self.reference_settle + self.reference_frames / 20
            self.recalibrate_event.set()
            ready = self.condition.wait_for(
                lambda: self.error or self.calibration_generation > generation, timeout=timeout)
            if self.error or not ready:
                raise RuntimeError(self.error or f"Timed out collecting {self.reference_frames} shutter frames.")
            self.gain_targets.clear()
            return self.reference.copy(), dict(self.reference_stats)

    def metadata_for(self, sequence):
        with self.condition:
            if sequence not in self.metadata:
                raise RuntimeError("Camera metadata fell out of the acquisition buffer.")
            return self.metadata[sequence]

    def capture_gain_target(self, data):
        name = data.get("target")
        temperature = float(data.get("temperature", float("nan")))
        if name not in ("low", "high") or not np.isfinite(temperature) or not -20 <= temperature <= 120:
            raise ValueError("Select low/high reference and its measured temperature (-20 to 120 C).")
        if data.get("uniform") is not True:
            raise ValueError("Confirm a stable uniform reference fills the complete field of view.")
        with self.condition:
            if self.reference is None or not self.thread or not self.thread.is_alive() or self.recalibrate_event.is_set():
                raise RuntimeError("Start lossless capture and finish shutter calibration first.")
            session = self.session
            sequence = self.sequence
            shutter = self.reference.copy()
        images = []
        stamps = []
        deadline = time.monotonic() + 3
        while len(images) < 25 and time.monotonic() < deadline:
            if self.session != session or self.recalibrate_event.is_set():
                raise RuntimeError("Camera calibration changed during reference capture.")
            for sequence, stamp, frame in self.samples_after(sequence):
                images.append(frame.astype(np.float64) - shutter + shutter.mean())
                stamps.append(stamp)
                if len(images) == 25:
                    break
            time.sleep(.01)
        if len(images) != 25:
            raise RuntimeError("Did not receive 25 uniform-reference frames.")
        if np.max(np.diff(stamps)) > .2:
            raise RuntimeError("Camera gap >200 ms during uniform-reference integration.")
        stack = np.asarray(images)
        self.gain_targets[name] = dict(mean=stack.mean(axis=0), noise=stack.std(axis=0, ddof=1),
                                       temperature=temperature)
        self.gain = None
        if len(self.gain_targets) == 2:
            self.gain = gain_calibration(self.gain_targets["low"], self.gain_targets["high"])
            self.gain.update(cameraSession=session, sourceDevice=self.device_name,
                             capturedAt=time.time())
        return dict(target=name, frames=25, gainReady=self.gain is not None,
                    validPercent=self.gain["validPercent"] if self.gain else None)

    def temperature(self):
        with self.condition:
            if self.transport_frame is None or self.reference is None:
                raise RuntimeError("Temperature preview needs a running lossless camera.")
            payload, reference = self.transport_frame, self.reference.copy()
        return temperature_preview(payload, reference)

    def frame(self, after):
        with self.condition:
            def available():
                return self.error or (self.payload is not None and self.sequence > after)
            started = overall = time.monotonic()
            while True:
                ready = self.condition.wait_for(available, timeout=0.5)
                now = time.monotonic()
                # The shutter is closed during a reference, so no frames are published for several seconds.
                if self.recalibrate_event.is_set():
                    started = now
                if ready or now - started > 5 or now - overall > 60:
                    break
            if self.error:
                raise RuntimeError(self.error)
            if not ready:
                raise RuntimeError("No new camera frame within 5 seconds. Reconnect the camera.")
            return self.payload, self.sequence, self.captured_at

    def samples_after(self, sequence):
        with self.condition:
            if self.error:
                raise RuntimeError(self.error)
            if self.samples and sequence < self.samples[0][0] - 1:
                raise RuntimeError("Acquisition fell behind the camera buffer; raw frames were lost.")
            return [item for item in self.samples if item[0] > sequence]

    def calibration_reference(self, session):
        with self.condition:
            if session != self.session or self.reference is None:
                raise RuntimeError("No shutter calibration for this camera session. Reconnect the camera.")
            return self.reference.astype(np.float64).copy()

    def bad_pixels(self):
        with self.condition:
            if self.reference is None:
                raise RuntimeError("No shutter calibration yet; dead pixels are unknown.")
            return self.reference_details["shutterBadPixels"].astype(np.uint8).tobytes()

    def calibration_details(self, session):
        with self.condition:
            self.calibration_reference(session)
            return {key: value.copy() for key, value in self.reference_details.items()}

    def stop(self):
        with self.lock:
            self._virtual_stop.set()
            process, thread = self.process, self.thread
            self.process = None
            if process is not None:
                if process.poll() is None:
                    process.terminate()
                try:
                    process.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=3)
            if thread is not None:
                thread.join(timeout=3)
                if thread.is_alive():
                    raise RuntimeError("Camera capture did not stop; restart the server.")
            self.thread = None
            if process is not None:
                self.stderr_thread.join(timeout=3)
                process.stdout.close()
                process.stderr.close()
            with self.condition:
                self.virtual_mode = False
                self.payload = None
                self.condition.notify_all()


class Handler(SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(WEB_ROOT), **kwargs)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Permissions-Policy", "camera=(self), microphone=()")
        super().end_headers()

    def log_request(self, code="-", size="-"):
        if urlsplit(self.path).path not in (
            "/api/frame", "/api/lockin/status", "/api/lockin/events", "/api/lockin/maps", "/api/lockin/heartbeat",
        ) or code != HTTPStatus.OK:
            super().log_request(code, size)

    def log_message(self, format, *args):
        LOG.info("HTTP %s", format % args)

    def _send(self, status, body, content_type="application/json", headers=None):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        for key, value in (headers or {}).items():
            self.send_header(key, str(value))
        try:
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            self.close_connection = True
            LOG.info("Viewer disconnected while sending a response.")

    def _json(self, status, value):
        self._send(status, json.dumps(value).encode("utf-8"))

    def _local_request(self):
        host = self.headers.get("Host", "")
        origin = self.headers.get("Origin")
        expected = f"127.0.0.1:{self.server.server_port}"
        localhost = f"localhost:{self.server.server_port}"
        return (host in (expected, localhost)
                and (not origin or origin in (f"http://{expected}", f"http://{localhost}"))
                and self.headers.get("Sec-Fetch-Site") not in ("cross-site",))

    def do_GET(self):
        if not self._local_request():
            self._json(HTTPStatus.FORBIDDEN, {"error": "Local same-origin requests only."})
            return
        parsed = urlsplit(self.path)
        try:
            if parsed.path == "/api/status":
                self._json(HTTPStatus.OK, {**self.server.camera.status(),
                                          "application": {"name": NAME, "version": VERSION},
                                          "controllerInstance": getattr(self.server, "controller_instance", None)})
            elif parsed.path == "/api/lockin/status":
                self._json(HTTPStatus.OK, self.server.lockin.status())
            elif parsed.path == "/api/lockin/events":
                self._stream_lockin_events(parse_qs(parsed.query).get("once", ["0"])[0] == "1")
            elif parsed.path == "/api/pico/status":
                smu = self.server.lockin.smu
                self._json(HTTPStatus.OK, pico_flash.status(getattr(smu, "port", None)))
            elif parsed.path == "/api/temperature":
                image = self.server.camera.temperature()
                self._send(HTTPStatus.OK, image.astype("<f4").tobytes(), "application/octet-stream")
            elif parsed.path == "/api/badpixels":
                self._send(HTTPStatus.OK, self.server.camera.bad_pixels(), "application/octet-stream")
            elif parsed.path == "/api/lockin/maps":
                self._send(HTTPStatus.OK, self.server.lockin.map_bytes(), "application/octet-stream")
            elif parsed.path == "/api/lockin/measurements":
                self._json(HTTPStatus.OK, self.server.lockin.measurements())
            elif parsed.path == "/api/lockin/export":
                service = self.server.lockin
                if service.active() or service.directory is None:
                    raise RuntimeError("Finish or cancel the run before exporting.")
                archive = service.directory.with_suffix(".zip")
                with service.lock:
                    if not archive.exists():
                        with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=1) as bundle:
                            for file in sorted(service.directory.rglob("*")):
                                if file.is_file():
                                    bundle.write(file, file.relative_to(service.directory).as_posix())
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", "application/zip")
                self.send_header("Content-Disposition", f'attachment; filename="{archive.name}"')
                self.send_header("Content-Length", str(archive.stat().st_size))
                self.end_headers()
                with archive.open("rb") as source:
                    shutil.copyfileobj(source, self.wfile)
            elif parsed.path == "/api/frame":
                after = int(parse_qs(parsed.query).get("after", ["0"])[0])
                data, sequence, timestamp = self.server.camera.frame(after)
                self._send(HTTPStatus.OK, data, "application/octet-stream", {
                    "X-Sequence": sequence, "X-Captured-At": timestamp,
                    "X-Camera-Session": self.server.camera.session,
                    "X-Calibration-Generation": self.server.camera.calibration_generation,
                })
            elif parsed.path.startswith("/api/"):
                self._json(HTTPStatus.NOT_FOUND, {"error": "Unknown API endpoint."})
            elif parsed.path.startswith("/examples/"):
                self._serve_example_asset(parsed.path)
            elif parsed.path.startswith("/firmware/pico/"):
                self._serve_firmware_asset(parsed.path)
            else:
                super().do_GET()
        except ValueError as exc:
            self._json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
        except RuntimeError as exc:
            self._json(HTTPStatus.SERVICE_UNAVAILABLE, {"error": str(exc)})
        except OSError as exc:
            LOG.error("Measurement access failed: %s", exc)
            self._json(HTTPStatus.SERVICE_UNAVAILABLE, {"error": str(exc)})
        except (BrokenPipeError, ConnectionResetError):
            LOG.info("Viewer disconnected.")

    def _stream_lockin_events(self, once=False):
        service = self.server.lockin
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("X-Accel-Buffering", "no")
        self.send_header("Connection", "close" if once else "keep-alive")
        self.close_connection = True
        self.end_headers()
        try:
            seq = getattr(service, "event_seq", 0)
            initial = service.status()
            self.wfile.write(f"id: {seq}\nevent: status\ndata: {json.dumps(initial)}\n\n".encode("utf-8"))
            self.wfile.flush()
            if once:
                return
            while True:
                new_seq, payload = service.wait_state_event(seq, timeout=10.0)
                if new_seq != seq:
                    seq = new_seq
                    self.wfile.write(f"id: {seq}\nevent: status\ndata: {json.dumps(payload)}\n\n".encode("utf-8"))
                else:
                    self.wfile.write(b": keepalive\n\n")
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            LOG.info("Lock-in event stream client disconnected.")

    def _serve_example_asset(self, request_path):
        from runtime_paths import RESOURCE_ROOT
        examples_root = (RESOURCE_ROOT / "examples").resolve()
        rel = request_path.removeprefix("/examples/").lstrip("/")
        target = (examples_root / rel).resolve()
        if (not target.is_relative_to(examples_root) or not target.is_file()
                or target.suffix not in (".json", ".gz", ".webp")):
            self._json(HTTPStatus.NOT_FOUND, {"error": "Example asset not found."})
            return
        mime = ("application/json" if target.suffix == ".json"
                else "image/webp" if target.suffix == ".webp"
                else "application/octet-stream")
        self._send(HTTPStatus.OK, target.read_bytes(), mime)

    def _serve_firmware_asset(self, request_path):
        from runtime_paths import RESOURCE_ROOT
        firmware_root = (RESOURCE_ROOT / "firmware" / "pico").resolve()
        rel = request_path.removeprefix("/firmware/pico/").lstrip("/")
        target = (firmware_root / rel).resolve()
        if (not target.is_relative_to(firmware_root) or not target.is_file()
                or target.suffix not in (".uf2", ".py", ".txt", ".md")):
            self._json(HTTPStatus.NOT_FOUND, {"error": "Firmware asset not found."})
            return
        mime = ("application/octet-stream" if target.suffix == ".uf2"
                else "text/plain; charset=utf-8")
        self._send(HTTPStatus.OK, target.read_bytes(), mime)

    @staticmethod
    def _profile(body):
        data = json.loads(body) if body else {}
        if not isinstance(data, dict):
            raise ValueError("Expected a JSON object.")
        profile = reference_profile(data.get("quality", "fast"))
        return profile["shutterFrames"], profile["shutterSettleSeconds"]

    def do_POST(self):
        # Consume beacon/request bodies before reusing this HTTP connection.
        length = int(self.headers.get("Content-Length", "0"))
        body = self.rfile.read(length) if length else b""
        if not self._local_request():
            self._json(HTTPStatus.FORBIDDEN, {"error": "Local same-origin requests only."})
            return
        if self.path.startswith("/api/control/"):
            token = getattr(self.server, "control_token", None)
            if not token or not secrets.compare_digest(
                    token, self.headers.get("X-Firefly-Control", "")):
                self._json(HTTPStatus.FORBIDDEN, {"error": "Controller authorization required."})
                return
            try:
                if self.path not in ("/api/control/shutdown", "/api/control/camera-restart"):
                    raise ValueError("Unknown controller action.")
                stop_for_control(self.server)
                if self.path.endswith("camera-restart"):
                    try:
                        self.server.camera.start()
                        result = {"cameraRestarted": True, "output": self.server.lockin.status()["output"]}
                    finally:
                        with self.server.lockin.lock:
                            self.server.lockin.control_busy = False
                else:
                    result = {"stopping": True, "output": self.server.lockin.status()["output"]}
                    threading.Thread(target=self.server.shutdown, daemon=True).start()
                self._json(HTTPStatus.OK, result)
            except (OSError, RuntimeError, ValueError) as exc:
                LOG.exception("Controller action failed")
                self._json(HTTPStatus.SERVICE_UNAVAILABLE, {"error": str(exc)})
            return
        actions = {
            "/api/prepare": self.server.camera.prepare_browser,
            "/api/native/start": self.server.camera.start,
            "/api/virtual/start": self.server.camera.start_virtual,
            "/api/stop": self.server.camera.stop,
            "/api/calibration/shutter": lambda: self.server.camera.recalibrate(*self._profile(body)),
            "/api/calibration/gain": lambda: self.server.camera.capture_gain_target(json.loads(body)),
        }
        if self.path.startswith("/api/lockin/"):
            service = self.server.lockin
            try:
                data = json.loads(body) if body else {}
                if not isinstance(data, dict):
                    raise ValueError("Expected a JSON object.")
                if self.path == "/api/lockin/cycle-video":
                    from phase_evaluation import export_cycle
                    with service.lock:
                        if service.active() or service.directory is None or service.state["state"] not in ("complete", "saved"):
                            raise RuntimeError("Load a saved or completed measurement before exporting a video.")
                        service.control_busy = True
                        directory = service.directory
                        maps = {key: value.copy() for key, value in service.maps.items()}
                        frequency = service.state["settings"]["frequency"]
                        simulated = bool(service.state.get("simulated"))
                    try:
                        destination = export_cycle(directory, maps, frequency, data.get("rotation", 0), simulated=simulated)
                        storage.refresh_report(directory, pdf=False)
                        self._send(HTTPStatus.OK, destination.read_bytes(), "video/mp4",
                                   {"Content-Disposition": 'attachment; filename="phase-cycle.mp4"'})
                    finally:
                        with service.lock:
                            service.control_busy = False
                    return
                if self.path == "/api/lockin/connect":
                    result = service.connect(data)
                elif self.path == "/api/lockin/check-source":
                    result = service.check_source(data)
                elif self.path == "/api/lockin/electrical":
                    result = service.measure_electrical(data)
                elif self.path == "/api/lockin/workflow":
                    result = service.start_workflow(data)
                elif self.path == "/api/lockin/continue":
                    result = service.continue_workflow(data)
                elif self.path == "/api/lockin/cold":
                    result = service.begin("cold", data)
                elif self.path == "/api/lockin/start":
                    result = service.begin("run", data)
                elif self.path == "/api/lockin/load":
                    result = service.load_measurement(data.get("id"))
                elif self.path == "/api/lockin/save":
                    result = service.save_measurement(data)
                elif self.path == "/api/lockin/cancel":
                    result = service.cancel()
                elif self.path == "/api/lockin/finish":
                    result = service.finish_cycle()
                elif self.path == "/api/lockin/heartbeat":
                    result = service.heartbeat()
                else:
                    self._json(HTTPStatus.NOT_FOUND, {"error": "Unknown lock-in endpoint."})
                    return
                self._json(HTTPStatus.OK, result)
            except ValueError as exc:
                self._json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
            except (RuntimeError, OSError) as exc:
                LOG.error("Lock-in control failed: %s", exc)
                self._json(HTTPStatus.SERVICE_UNAVAILABLE, {"error": str(exc)})
            return
        if self.path in ("/api/pico/micropython", "/api/pico/install", "/api/pico/network"):
            service = self.server.lockin
            try:
                data = json.loads(body) if body else {}
                if not isinstance(data, dict):
                    raise ValueError("Expected a JSON object.")
                with service.lock:
                    if service.active():
                        raise RuntimeError("Stop the lock-in operation before flashing or provisioning a Pico.")
                    service.control_busy = True
                try:
                    if self.path.endswith("micropython"):
                        result = pico_flash.flash_micropython(
                            data.get("drive"), wireless=bool(data.get("wireless", False)))
                    else:
                        port = data.get("port")
                        if port is None:
                            ports = pico_flash.find_pico_ports()
                            port = ports[0]["device"] if len(ports) == 1 else None
                        if port is not None:
                            with service.lock:
                                service.control_busy = False
                                service.release_port(port)
                                service.control_busy = True
                        if self.path.endswith("network"):
                            result = pico_flash.configure_network(
                                data.get("config"), port=port,
                                wait_seconds=float(data.get("waitSeconds", 8.0)))
                        else:
                            result = pico_flash.install_firmware(port)
                finally:
                    with service.lock:
                        service.control_busy = False
                LOG.info("Pico %s: %s", self.path.rsplit("/", 1)[-1], result)
                self._json(HTTPStatus.OK, result)
            except ValueError as exc:
                self._json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
            except (RuntimeError, OSError) as exc:  # SerialException is an OSError
                LOG.error("Pico flashing failed: %s", exc)
                self._json(HTTPStatus.SERVICE_UNAVAILABLE, {"error": str(exc)})
            return
        action = actions.get(self.path)
        if self.path == "/api/restart":
            if getattr(self.server, "control_token", None):
                try:
                    stop_for_control(self.server)
                except (RuntimeError, OSError) as exc:
                    LOG.exception("Managed restart refused")
                    self._json(HTTPStatus.SERVICE_UNAVAILABLE, {"error": str(exc)})
                    return
                self.server.restart_requested = True
                self._json(HTTPStatus.OK, {"restarting": True})
                threading.Thread(target=self.server.shutdown, daemon=True).start()
                return
            self._json(HTTPStatus.OK, {"restarting": True})
            threading.Thread(target=restart_process, args=(self.server,), daemon=True).start()
            return
        if action is None:
            self._json(HTTPStatus.NOT_FOUND, {"error": "Unknown API endpoint."})
            return
        try:
            if self.path == "/api/stop":
                self.server.lockin.stop_for_camera()
            elif self.server.lockin.active():
                raise RuntimeError("Stop lock-in acquisition before changing camera mode or recalibrating.")
            result = action()
            if self.path == "/api/calibration/shutter":
                result = self.server.camera.status()
                self.server.lockin.cold_session = None
                self.server.lockin.state["coldReady"] = False
            self._json(HTTPStatus.OK, result if result is not None else self.server.camera.status())
        except ValueError as exc:
            self._json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
        except (RuntimeError, OSError) as exc:
            LOG.error("Camera control failed: %s", exc)
            self._json(HTTPStatus.SERVICE_UNAVAILABLE, {"error": str(exc)})


def stop_for_control(server):
    with server.lockin.lock:
        if server.lockin.control_busy:
            raise RuntimeError("Another lifecycle operation is in progress.")
        server.lockin.control_busy = True
    try:
        server.lockin.cancel()
        try:
            server.lockin.safe_off()
        except (RuntimeError, OSError) as exc:
            raise RuntimeError("OUTPUT OFF NOT CONFIRMED. Use the excitation source front-panel OUTPUT key.") from exc
        server.camera.stop()
        server.lockin.cold_session = None
        with server.lockin.lock:
            server.lockin.state["coldReady"] = False
    except (OSError, RuntimeError):
        with server.lockin.lock:
            server.lockin.control_busy = False
        raise


def restart_process(server):
    """Stop serving; main() then releases camera, SMU and port and starts a fresh process."""
    server.restart_requested = True
    time.sleep(0.5)
    server.shutdown()
    # Fallback if cleanup in main() hangs on a stuck device.
    time.sleep(10)
    spawn_replacement()
    os._exit(0)


def spawn_replacement():
    from runtime_paths import FROZEN
    arguments = [arg for arg in sys.argv[1:] if arg != "--open-browser"]
    kwargs = (
        {"creationflags": subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP}
        if os.name == "nt"
        else {"start_new_session": True}
    )
    subprocess.Popen(
        [sys.executable, *(["--backend"] if FROZEN else [sys.argv[0]]), *arguments],
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        **kwargs,
    )


def open_browser_when_ready(server, timeout=30):
    url = f"http://127.0.0.1:{server.server_port}"
    opener = build_opener(ProxyHandler({}))
    deadline = time.monotonic() + timeout
    error = "Backend readiness timed out."
    while time.monotonic() < deadline:
        try:
            with opener.open(f"{url}/api/status", timeout=1) as response:
                status = json.load(response)
            if not isinstance(status, dict) or status.get("application") != {
                    "name": NAME, "version": VERSION}:
                raise ValueError("Backend returned an unexpected application identity.")
            if not webbrowser.open(url, new=2):
                raise RuntimeError("Windows could not open the default browser.")
            return
        except (URLError, TimeoutError, OSError) as exc:
            error = f"Backend readiness failed: {exc}"
            time.sleep(0.1)
        except (ValueError, RuntimeError, webbrowser.Error) as exc:
            error = str(exc)
            break
    server.browser_error = error
    LOG.error("%s URL: %s", error, url)
    server.shutdown()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--version", action="version", version=f"{NAME} {VERSION}")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--open-browser", action="store_true",
                        help="Open the default browser after the backend is ready")
    parser.add_argument("--device-index", type=int, default=1,
                        help="Camera device index for DirectShow or V4L2 (default: 1)")
    parser.add_argument("--device-name", default="T2S+_A2",
                        help="DirectShow camera name or Linux /dev/videoN path")
    parser.add_argument("--camera-backend", choices=("auto", "dshow", "v4l2"), default="auto",
                        help="Camera capture backend (default: auto)")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(levelname)s: %(message)s")
    from runtime_paths import RESOURCE_ROOT, OUTPUT_ROOT, ffmpeg_executable
    backend = (DirectShowCameraBackend() if args.camera_backend == "dshow"
               else V4L2CameraBackend() if args.camera_backend == "v4l2"
               else default_camera_backend())
    camera = CameraService(args.device_index, args.device_name, ffmpeg_executable(), backend=backend)
    server = None
    try:
        server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler, bind_and_activate=False)
        server.allow_reuse_address = False
        if os.name == "nt":
            server.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        server.server_bind()
        server.server_activate()
    except OSError as exc:
        if server is not None:
            server.server_close()
        LOG.error("Cannot start Firefly on port %s (it may already be in use): %s",
                  args.port, exc)
        return 1
    server.camera = camera
    output = OUTPUT_ROOT
    install_examples(RESOURCE_ROOT / "examples", output)
    server.lockin = LockInService(camera, output)
    server.restart_requested = False
    server.control_token = os.environ.get("FIREFLY_CONTROL_TOKEN")
    server.controller_instance = os.environ.get("FIREFLY_INSTANCE_ID")
    server.browser_error = None
    LOG.info("%s %s: http://127.0.0.1:%s", NAME, VERSION, args.port)
    try:
        if args.open_browser:
            threading.Thread(target=open_browser_when_ready, args=(server,),
                             name="firefly-browser", daemon=True).start()
        server.serve_forever()
    except KeyboardInterrupt:
        LOG.info("Shutting down.")
    finally:
        try:
            server.lockin.close()
        finally:
            try:
                camera.stop()
            finally:
                server.server_close()
    if server.browser_error:
        return 1
    if server.restart_requested:
        if server.control_token:
            return 75
        spawn_replacement()
        os._exit(0)


if __name__ == "__main__":
    sys.exit(main())
