"""One explicitly authorized 4.2 V / 10 mA experiment; never a power-search series."""

import argparse
from datetime import datetime, timezone
import json
from pathlib import Path
import shutil
import sys
import time
from urllib.request import ProxyHandler, Request, build_opener
from urllib.error import HTTPError

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from lockin import find_hotspots
from phase_evaluation import evaluate_onset, export_cycle
import numpy as np
import storage

ROOT = Path(__file__).resolve().parents[1]
SETTINGS = dict(voltage=4.2, current=.010, frequency=.5, cycles=30, infinite=False,
                cooldown=30, quality="lowNoise", saveMode="debug", useGain=False,
                postShutter=True, stopCamera=True, captureOnset=True, sample="LED and PCB package")
OPENER = build_opener(ProxyHandler({}))
BASE = "http://127.0.0.1:8765"


def api(path, data=None):
    request = Request(BASE + "/api/" + path, data=None if data is None else json.dumps(data).encode(),
                      headers={"Content-Type": "application/json"})
    try:
        with OPENER.open(request, timeout=10) as response:
            return json.load(response)
    except HTTPError as exc:
        raise RuntimeError(f"Backend HTTP {exc.code}: {exc.read().decode('utf-8', errors='replace')}") from exc


def wait(timeout, expected, stopped_camera=False):
    deadline, last = time.monotonic() + timeout, None
    while time.monotonic() < deadline:
        state = api("lockin/heartbeat", {})
        if state["state"] in ("error", "cancelled"):
            raise RuntimeError("Experiment stopped: " + str(state.get("error") or state["state"]))
        progress = (state["state"], int(state.get("elapsed", 0)))
        if progress != last:
            print(json.dumps({key: state.get(key) for key in
                              ("state", "stage", "elapsed", "samples", "output", "measuredCurrent", "measuredPower")}), flush=True)
            last = progress
        if state["state"] == expected and (not stopped_camera or state.get("cameraStopped")):
            if state["output"] != "off":
                raise RuntimeError("Terminal SMU output OFF not confirmed.")
            return state
        time.sleep(.5)
    raise TimeoutError(f"Timed out waiting for {expected}.")


def evaluate(directory, selected_regions=None):
    internal = storage.data_dir(directory)
    with np.load(internal / "maps.npz", allow_pickle=False) as archive:
        maps = dict(archive)
    summary = json.loads((internal / "summary.json").read_text(encoding="utf-8"))
    regions = find_hotspots(maps) if selected_regions is None else selected_regions
    result = evaluate_onset(directory, regions)
    export_cycle(directory, maps, summary["settings"]["frequency"])
    storage.refresh_report(directory)
    print("EVALUATION " + json.dumps(result), flush=True)
    print("REPORT " + str(directory / "onset-report.html"), flush=True)
    return result


def confirm_off(record, failed):
    try:
        api("lockin/cancel", {})
        deadline = time.monotonic() + 25
        while True:
            terminal = api("lockin/status")
            if terminal["state"] in ("idle", "ready", "complete", "saved", "cancelled", "error"):
                break
            if time.monotonic() >= deadline:
                raise RuntimeError("Cancellation did not finish.")
            time.sleep(.25)
        time.sleep(.5)
        verified = api("lockin/connect", {})
        if verified["output"] != "off":
            raise RuntimeError("OFF readback not confirmed.")
        record["outputOffConfirmed"] = True
        record["terminal"] = terminal
        if failed:
            api("stop", {})
        print("FINAL: verified Keithley 2401 output OFF.", flush=True)
    except (OSError, RuntimeError, ValueError, TimeoutError) as exc:
        record["outputOffConfirmed"] = False
        record["shutdownError"] = str(exc)
        print("OUTPUT OFF NOT CONFIRMED. Use the front-panel OUTPUT key. " + str(exc), flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--run-hardware", action="store_true")
    parser.add_argument("--evaluate", type=Path, help="Evaluate saved evidence only; no instrument calls.")
    parser.add_argument("--rois", type=Path, help="JSON list of explicit exploratory sensor ROIs; saved evaluation only.")
    args = parser.parse_args()
    if args.evaluate:
        regions = json.loads(args.rois.read_text(encoding="utf-8")) if args.rois else None
        evaluate(args.evaluate.resolve(), regions)
        return
    if args.rois:
        parser.error("--rois is for --evaluate only; it never starts an experiment.")
    if not args.run_hardware:
        parser.error("--run-hardware required; this powers the sample once at 4.2 V / 10 mA.")
    destination = ROOT / "output" / datetime.now().strftime("first-edge-%Y%m%d-%H%M%S")
    destination.mkdir()
    record = dict(settings=SETTINGS, startedUTC=datetime.now(timezone.utc).isoformat(), status="preflight")
    failed, claimed = False, False
    try:
        if shutil.disk_usage(destination).free < 1024**3:
            raise RuntimeError("At least 1 GiB free space is required before excitation.")
        state = api("lockin/status")
        if state["state"] not in ("idle", "ready", "complete", "saved", "cancelled", "error"):
            raise RuntimeError("Another bench operation is active; nothing was started.")
        claimed = True
        state = api("lockin/connect", {})
        record["identity"] = state["identity"]
        if "MODEL 2401," not in state["identity"]:
            raise RuntimeError("Unexpected Keithley 2401 identity.")
        if not api("status")["nativeRunning"]:
            api("native/start", {})
        deadline = time.monotonic() + 70
        while True:
            camera = api("status")
            if camera.get("error"):
                raise RuntimeError(camera["error"])
            if camera["nativeRunning"] and not camera["calibrating"] and camera["sequence"] > 10:
                break
            api("lockin/heartbeat", {})
            if time.monotonic() >= deadline:
                raise TimeoutError("Lossless camera did not become ready.")
            time.sleep(.5)
        api("lockin/cold", SETTINGS)
        wait(150, "ready")
        time.sleep(1)
        record["status"] = "first-activation"
        api("lockin/start", SETTINGS)
        state = wait(180, "complete", stopped_camera=True)
        record.update(status="complete", directory=state["runDirectory"], terminal=state)
        if not state.get("initialElectrical", {}).get("currentResolved"):
            raise RuntimeError("Completed run did not retain resolved first-current evidence.")
        evaluate(ROOT / "output" / state["runDirectory"])
    except (OSError, RuntimeError, ValueError, TimeoutError) as exc:
        failed = True
        record.update(status="failed", error=str(exc))
        print("STOPPED " + str(exc), flush=True)
        raise
    finally:
        if claimed:
            confirm_off(record, failed)
        record["finishedUTC"] = datetime.now(timezone.utc).isoformat()
        (destination / "experiment.json").write_text(json.dumps(record, indent=2), encoding="utf-8")
        print("EXPERIMENT RECORD " + str(destination / "experiment.json"), flush=True)
        if claimed and not record.get("outputOffConfirmed") and not failed:
            raise RuntimeError("Output OFF is unconfirmed; use the front-panel OUTPUT key.")


if __name__ == "__main__":
    main()
