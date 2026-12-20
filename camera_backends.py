"""Platform camera backends: Windows DirectShow and Linux V4L2."""

import contextlib
import logging
import os
import re
import shutil
import struct
import subprocess
import sys
from pathlib import Path

import cv2

LOG = logging.getLogger("thermal.camera")

# Linux V4L2 ioctl constants for UVC zoom control (non-streaming fd control).
V4L2_CID_ZOOM_ABSOLUTE = 0x009A090D
VIDIOC_S_CTRL = 0xC008561C


def _cv2():
    server_mod = sys.modules.get("web_server")
    return getattr(server_mod, "cv2", cv2)


def _subprocess():
    server_mod = sys.modules.get("web_server")
    return getattr(server_mod, "subprocess", subprocess)


class DirectShowCameraBackend:
    name = "dshow"

    @property
    def control_errors(self):
        try:
            from comtypes import COMError
            return (OSError, RuntimeError, ValueError, COMError)
        except ImportError:
            return (OSError, RuntimeError, ValueError)

    def popen_kwargs(self):
        flags = getattr(_subprocess(), "CREATE_NO_WINDOW", 0)
        return {"creationflags": flags} if flags else {}

    def prepare(self, device_index, device_name, ffmpeg, width, height, metadata_rows):
        cv2_mod = _cv2()
        subproc = _subprocess()
        cap = cv2_mod.VideoCapture(device_index, cv2_mod.CAP_DSHOW)
        if not cap.isOpened() and device_index != 0 and ffmpeg:
            cap.release()
            try:
                listed = subproc.run(
                    [ffmpeg, "-hide_banner", "-list_devices", "true", "-f", "dshow", "-i", "dummy"],
                    capture_output=True, timeout=10, **self.popen_kwargs(),
                )
            except subproc.TimeoutExpired as exc:
                raise RuntimeError("DirectShow camera enumeration timed out.") from exc
            # With exactly one named video device there is no index ambiguity.
            devices = re.findall(r'"([^"]+)" \(video\)', listed.stderr.decode("utf-8", errors="replace"))
            if devices == [device_name]:
                LOG.warning(
                    "Camera index %s unavailable; the only DirectShow camera is %s at index 0.",
                    device_index, device_name,
                )
                device_index = 0
                cap = cv2_mod.VideoCapture(0, cv2_mod.CAP_DSHOW)
        try:
            if not cap.isOpened():
                raise RuntimeError("Cannot open camera. Stop other camera applications first.")
            size = (int(cap.get(cv2_mod.CAP_PROP_FRAME_WIDTH)),
                    int(cap.get(cv2_mod.CAP_PROP_FRAME_HEIGHT)))
            if size != (width, height + metadata_rows):
                raise RuntimeError(
                    f"Device {device_index} is {size}, not a {width}x{height + metadata_rows} T2S+. "
                    "Select the correct --device-index."
                )
            if not cap.set(cv2_mod.CAP_PROP_ZOOM, 0x8004):
                raise RuntimeError("Camera rejected the vendor raw-mode command (0x8004).")
            if not cap.set(cv2_mod.CAP_PROP_ZOOM, 0x8000):
                raise RuntimeError("Camera rejected the shutter command (0x8000).")
        finally:
            cap.release()
        return device_index, device_name

    def ffmpeg_command(self, ffmpeg, device_name, width, height, metadata_rows):
        return [
            ffmpeg, "-hide_banner", "-loglevel", "error",
            "-f", "dshow", "-video_size", f"{width}x{height + metadata_rows}",
            "-pixel_format", "yuyv422", "-i", f"video={device_name}",
            "-an", "-f", "rawvideo", "-pix_fmt", "yuyv422", "pipe:1",
        ]

    @contextlib.contextmanager
    def control_session(self, device_name, device_index):
        from comtypes import CoInitialize, CoUninitialize
        from camera_control import close_shutter, open_control

        CoInitialize()
        control = None
        try:
            control = open_control(device_name)
            yield lambda: close_shutter(control)
        finally:
            control = None
            CoUninitialize()


class V4L2CameraBackend:
    name = "v4l2"
    control_errors = (OSError, RuntimeError, ValueError)

    def __init__(self, sysfs_root="/sys/class/video4linux", dev_root="/dev"):
        self.sysfs_root = Path(sysfs_root)
        self.dev_root = Path(dev_root)

    def popen_kwargs(self):
        return {}

    def _resolve_device_node(self, device_index, device_name):
        if isinstance(device_name, str) and device_name.startswith("/dev/video"):
            match = re.search(r"(\d+)$", device_name)
            return (int(match.group(1)) if match else device_index), device_name
        candidate = self.dev_root / f"video{device_index}"
        if candidate.exists():
            return device_index, str(candidate)
        if self.sysfs_root.is_dir():
            matches = []
            for entry in sorted(self.sysfs_root.glob("video*")):
                name_file = entry / "name"
                if not name_file.is_file():
                    continue
                label = name_file.read_text(encoding="utf-8", errors="replace").strip()
                if (device_name and device_name.lower() in label.lower()) or "t2s" in label.lower():
                    node = self.dev_root / entry.name
                    match = re.search(r"(\d+)$", entry.name)
                    if match and node.exists():
                        matches.append((int(match.group(1)), str(node)))
            if len(matches) == 1:
                return matches[0]
        return device_index, str(candidate)

    @staticmethod
    def set_v4l2_zoom(device_path, value):
        v4l2_ctl = shutil.which("v4l2-ctl")
        if v4l2_ctl:
            subproc = _subprocess()
            completed = subproc.run(
                [v4l2_ctl, "-d", str(device_path), f"--set-ctrl=zoom_absolute={int(value)}"],
                capture_output=True, timeout=5,
            )
            if completed.returncode == 0:
                return True
        try:
            import fcntl
        except ImportError:
            return False
        fd = os.open(device_path, os.O_RDWR | getattr(os, "O_NONBLOCK", 0))
        try:
            payload = bytearray(struct.pack("Ii", V4L2_CID_ZOOM_ABSOLUTE, int(value)))
            fcntl.ioctl(fd, VIDIOC_S_CTRL, payload, True)
            return True
        except OSError:
            return False
        finally:
            os.close(fd)

    def prepare(self, device_index, device_name, ffmpeg, width, height, metadata_rows):
        cv2_mod = _cv2()
        resolved_index, device_path = self._resolve_device_node(device_index, device_name)
        api = getattr(cv2_mod, "CAP_V4L2", getattr(cv2_mod, "CAP_ANY", 0))
        cap = cv2_mod.VideoCapture(device_path if isinstance(device_path, str) else resolved_index, api)
        if not cap.isOpened():
            cap.release()
            cap = cv2_mod.VideoCapture(resolved_index, api)
        try:
            if not cap.isOpened():
                raise RuntimeError(f"Cannot open V4L2 camera {device_path}. Check /dev/video* permissions.")
            cap.set(cv2_mod.CAP_PROP_FRAME_WIDTH, width)
            cap.set(cv2_mod.CAP_PROP_FRAME_HEIGHT, height + metadata_rows)
            size = (int(cap.get(cv2_mod.CAP_PROP_FRAME_WIDTH)),
                    int(cap.get(cv2_mod.CAP_PROP_FRAME_HEIGHT)))
            if size != (width, height + metadata_rows):
                raise RuntimeError(
                    f"Device {device_path} is {size}, not a {width}x{height + metadata_rows} T2S+. "
                    "Select the correct --device-index or --device-name /dev/videoN."
                )
            if not (cap.set(cv2_mod.CAP_PROP_ZOOM, 0x8004) or self.set_v4l2_zoom(device_path, 0x8004)):
                raise RuntimeError("Camera rejected the vendor raw-mode command (0x8004).")
            if not (cap.set(cv2_mod.CAP_PROP_ZOOM, 0x8000) or self.set_v4l2_zoom(device_path, 0x8000)):
                raise RuntimeError("Camera rejected the shutter command (0x8000).")
        finally:
            cap.release()
        return resolved_index, device_path

    def ffmpeg_command(self, ffmpeg, device_path, width, height, metadata_rows):
        target = device_path if str(device_path).startswith("/dev/") else f"/dev/video0"
        return [
            ffmpeg, "-hide_banner", "-loglevel", "error",
            "-f", "v4l2", "-input_format", "yuyv422",
            "-video_size", f"{width}x{height + metadata_rows}",
            "-i", str(target),
            "-an", "-f", "rawvideo", "-pix_fmt", "yuyv422", "pipe:1",
        ]

    @contextlib.contextmanager
    def control_session(self, device_path, device_index):
        target = device_path if str(device_path).startswith("/dev/") else f"/dev/video{device_index}"

        def trigger_shutter():
            if not self.set_v4l2_zoom(target, 0x8000):
                raise RuntimeError(f"V4L2 shutter command (0x8000) failed on {target}.")

        yield trigger_shutter


def default_camera_backend():
    return DirectShowCameraBackend() if os.name == "nt" else V4L2CameraBackend()
