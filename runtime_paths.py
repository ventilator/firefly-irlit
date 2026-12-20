"""Separate bundled read-only resources from persistent user data."""

import os
from pathlib import Path
import shutil
import sys

FROZEN = getattr(sys, "frozen", False)
RESOURCE_ROOT = Path(__file__).resolve().parent
DATA_ROOT = (Path(os.environ.get("LOCALAPPDATA", Path.home())) / "Firefly"
             if FROZEN else RESOURCE_ROOT)
OUTPUT_ROOT = DATA_ROOT / "output"
if FROZEN:
    import libusb_package
    usb_directory = str(Path(libusb_package.get_library_path()).parent)
    os.environ["PATH"] = usb_directory + os.pathsep + os.environ.get("PATH", "")


def ffmpeg_executable():
    bundled = RESOURCE_ROOT / "bin" / "ffmpeg.exe"
    if FROZEN:
        if not bundled.is_file():
            raise RuntimeError("Bundled FFmpeg is missing. Download the complete Firefly EXE again.")
        return str(bundled)
    return shutil.which("ffmpeg")
