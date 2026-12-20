"""Record long closed-shutter and open-scene series to find the best reference integration time.

Run with the web server stopped (this process owns the camera). The SMU is never touched.
Each round stores raw uint16 frames: shutter-N.npy / scene-N.npy plus timestamps.
"""
import argparse
import json
import shutil
import sys
import time
from datetime import datetime
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from web_server import CameraService  # noqa: E402


def wait_for(condition, timeout, what):
    deadline = time.monotonic() + timeout
    while not condition():
        if time.monotonic() > deadline:
            raise RuntimeError(f"Timed out: {what}")
        time.sleep(.2)


def record_scene(camera, seconds):
    frames, stamps = [], []
    sequence = camera.status()["sequence"]
    started = time.monotonic()
    while time.monotonic() - started < seconds:
        for sequence, stamp, frame in camera.samples_after(sequence):
            frames.append(frame.astype("<u2"))
            stamps.append(stamp - started)
        time.sleep(1)
    return np.asarray(frames), np.asarray(stamps)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--device-index", type=int, default=0)
    parser.add_argument("--device-name", default="T2S+_A2")
    parser.add_argument("--rounds-minutes", type=float, nargs="+", default=[0, 40, 80])
    parser.add_argument("--seconds", type=float, default=180)
    arguments = parser.parse_args()
    destination = ROOT / "output" / datetime.now().strftime("lockin-shutter-study-%Y%m%d-%H%M%S")
    destination.mkdir(parents=True)
    camera = CameraService(arguments.device_index, arguments.device_name, shutil.which("ffmpeg"))
    log = []

    def persist(state):
        (destination / "progress.json").write_text(json.dumps(
            dict(state=state, started=started_at, rounds=log), indent=1), encoding="utf-8")

    started_at = datetime.now().astimezone().isoformat()
    try:
        camera.start()
        wait_for(lambda: camera.calibration_generation > 0 or camera.error, 60, "initial shutter calibration")
        if camera.error:
            raise RuntimeError(camera.error)
        origin = time.monotonic()
        frames_needed = int(round(arguments.seconds * 25))
        for index, minutes in enumerate(arguments.rounds_minutes):
            persist(f"waiting-for-round-{index}")
            while time.monotonic() - origin < minutes * 60:
                if camera.error:
                    raise RuntimeError(camera.error)
                time.sleep(5)
            round_start = time.monotonic() - origin
            session = camera.session
            persist(f"shutter-round-{index}")
            camera.recalibrate(frames=frames_needed, settle=0)
            details = camera.calibration_details(session)
            np.save(destination / f"shutter-{index}.npy", details["shutterFrames"])
            np.save(destination / f"shutter-{index}-seconds.npy", details["shutterSeconds"])
            stats = dict(camera.reference_stats)
            del details
            # let the shutter reopen and the scene settle before recording it
            time.sleep(10)
            persist(f"scene-round-{index}")
            scene, stamps = record_scene(camera, arguments.seconds)
            np.save(destination / f"scene-{index}.npy", scene)
            np.save(destination / f"scene-{index}-seconds.npy", stamps)
            log.append(dict(round=index, startedMinutes=round_start / 60, shutterStats=stats,
                            sceneFrames=len(scene), at=datetime.now().astimezone().isoformat()))
            del scene
            persist(f"round-{index}-done")
        persist("finished")
    except BaseException as exc:
        persist(f"failed: {exc}")
        raise
    finally:
        camera.stop()


if __name__ == "__main__":
    main()
