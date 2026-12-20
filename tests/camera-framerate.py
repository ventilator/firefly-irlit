"""Measure sustained unique raw frames; requires exclusive camera access, no SMU."""

import argparse
import hashlib
import json
import shutil
import sys
import time
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from web_server import CameraService


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--seconds", type=float, default=30)
    parser.add_argument("--save", type=Path)
    args = parser.parse_args()
    if not 5 <= args.seconds <= 300:
        parser.error("--seconds must be between 5 and 300")
    camera = CameraService(1, "T2S+_A2", shutil.which("ffmpeg"))
    stamps, digests = [], set()
    try:
        camera.start()
        camera.frame(-1)
        sequence = camera.status()["sequence"]
        start = time.monotonic()
        end = start + args.seconds
        while time.monotonic() < end:
            for sequence, stamp, image in camera.samples_after(sequence):
                if start <= stamp < end:
                    stamps.append(stamp)
                    digests.add(hashlib.sha256(image.tobytes()).digest())
            time.sleep(.01)
        if len(stamps) < 2:
            raise RuntimeError("Insufficient camera frames for measurement.")
        intervals = np.diff(stamps)
        result = dict(device="T2S+_A2", rawMode="256x196 YUY2", sensorShape=[192, 256],
                      seconds=args.seconds, frames=len(stamps), uniqueFrames=len(digests),
                      windowFps=len(stamps)/args.seconds,
                      timestampFps=(len(stamps)-1)/(stamps[-1]-stamps[0]),
                      intervalMsPercentiles=dict(zip(("min", "p50", "p95", "max"),
                                                    (np.percentile(intervals, [0, 50, 95, 100])*1000).tolist())),
                      gapsOver200ms=int(np.sum(intervals > .2)))
        if args.save:
            args.save.write_text(json.dumps(result, indent=2), encoding="utf-8")
        print(json.dumps(result, indent=2))
    finally:
        camera.stop()


if __name__ == "__main__":
    main()
