"""Explicitly authorized LED/PCB polarity study; no automatic retries."""

import argparse
from datetime import datetime, timezone
import html
import importlib.util
import json
from pathlib import Path
import shutil
import sys
import time

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import storage
from lockin import find_hotspots


def load_helper(name, filename):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(filename))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


base = load_helper("polarity_acquisition", "first-edge-experiment.py")
analysis = load_helper("polarity_analysis", "sensitivity-series.py")
CONDITIONS = ((4.2, .010), (-4.2, .010), (4.2, .020), (-4.2, .020))
ACTIVE = ("connecting", "workflow", "electrical", "cooling", "cold", "starting", "running",
          "postcalibration", "awaiting-current")


def settings(voltage, current):
    if (voltage, current) not in CONDITIONS:
        raise ValueError("Only the four explicitly authorized conditions are allowed.")
    return dict(voltage=voltage, current=current, frequency=.5, cycles=150,
                infinite=False, cooldown=30, quality="lowNoise", saveMode="debug",
                useGain=False, postShutter=True, stopCamera=True, captureOnset=False,
                checkMode="spot", sample="LED and PCB package")


def persist(destination, record):
    analysis.persist(destination / "study.json", record)


def wait_run():
    deadline, last = time.monotonic() + 510, None
    while time.monotonic() < deadline:
        state = base.api("lockin/heartbeat", {})
        stage = (state["state"], int(state.get("elapsed", 0) // 30))
        if stage != last:
            print(json.dumps({key: state.get(key) for key in
                              ("state", "stage", "elapsed", "samples", "output",
                               "measuredVoltage", "measuredCurrent", "measuredPower")}), flush=True)
            last = stage
        if state["state"] == "awaiting-current":
            raise RuntimeError("No resolved current: stopped OFF without overriding the per-run decision.")
        if state["state"] in ("error", "cancelled"):
            raise RuntimeError(str(state.get("error") or state["state"]))
        if state["state"] == "complete" and state.get("cameraStopped"):
            if state["output"] != "off":
                raise RuntimeError("Run finished without output OFF confirmation.")
            if state.get("gaps", 0):
                raise RuntimeError("Camera gaps detected; study stopped, recording retained.")
            return state
        time.sleep(.5)
    raise TimeoutError("Bounded study run timed out.")


def run(destination, conditions=CONDITIONS, sample="LED and PCB package"):
    trials = [dict(settings(v, i), sample=sample) for v, i in conditions]
    record = dict(sample=sample, startedUTC=datetime.now(timezone.utc).isoformat(),
                  protocol=dict(conditions=trials,
                                reverseLimitsConfirmedByUser=True,
                                note="One run per condition; order and thermal history are confounded. "
                                     "Cold reference precedes brief powered spot check. No automatic override."),
                  runs=[], status="preflight")
    claimed, failed = False, True
    persist(destination, record)
    try:
        if shutil.disk_usage(destination).free < 5 * 1024**3:
            raise RuntimeError("At least 5 GiB free required.")
        if base.api("lockin/status")["state"] in ACTIVE:
            raise RuntimeError("Another bench operation is active; no operation claimed.")
        claimed = True
        verified = base.api("lockin/connect", {})
        if "MODEL 2401," not in verified["identity"] or verified["output"] != "off":
            raise RuntimeError("Keithley 2401 identity or OFF verification failed.")
        record["identity"] = verified["identity"]
        for configuration in trials:
            voltage, current = configuration["voltage"], configuration["current"]
            trial = dict(settings=configuration, status="starting")
            record["runs"].append(trial)
            record["status"] = "acquiring"
            persist(destination, record)
            print(f"CONDITION {voltage:+g} V / {current*1000:g} mA, 300 s", flush=True)
            base.api("lockin/workflow", trial["settings"])
            state = wait_run()
            trial.update(status="complete", directory=state["runDirectory"], terminal=state)
            persist(destination, record)
            # Identity and independent OFF readback before any polarity/limit change.
            verified = base.api("lockin/connect", {})
            if verified["output"] != "off":
                raise RuntimeError("Inter-run OFF confirmation failed.")
        record["status"] = "complete"
        failed = False
    except (OSError, RuntimeError, ValueError, TimeoutError) as exc:
        record.update(status="failed", error=str(exc))
        print("STUDY STOPPED: " + str(exc), flush=True)
        raise
    finally:
        if claimed:
            base.confirm_off(record, failed)
        record["finishedUTC"] = datetime.now(timezone.utc).isoformat()
        persist(destination, record)
        print("STUDY RECORD " + str(destination / "study.json"), flush=True)
        if claimed and not record.get("outputOffConfirmed") and not failed:
            raise RuntimeError("Output OFF unconfirmed: use front-panel OUTPUT key.")


def evaluate(destination):
    record = json.loads((destination / "study.json").read_text(encoding="utf-8"))
    runs = [r for r in record["runs"] if r["status"] == "complete"]
    if not runs:
        raise RuntimeError("No completed recordings to compare.")
    maps = []
    for trial in runs:
        with np.load(storage.data_dir(ROOT / "output" / trial["directory"]) / "maps.npz",
                     allow_pickle=False) as archive:
            maps.append(dict(archive))
    # Exploratory union of detections, frozen before comparing every condition.
    regions = []
    for mapping in maps:
        for candidate in find_hotspots(mapping):
            cx, cy = candidate["x"] + candidate["w"]/2, candidate["y"] + candidate["h"]/2
            if not any(r["x"] <= cx < r["x"]+r["w"] and r["y"] <= cy < r["y"]+r["h"] for r in regions):
                regions.append(candidate)
    if not regions:
        raise RuntimeError("No coherent hotspot in any condition; maps retained, no invented ROI.")
    scale = max(float(np.nanpercentile(m["amplitude"][np.isfinite(m["amplitude"])], 99.5)) for m in maps)
    cards, rows, results, quality_rows = [], [], [], []
    for trial, mapping in zip(runs, maps):
        label = f'{trial["settings"]["voltage"]:+g} V / {trial["settings"]["current"]*1000:g} mA limit'
        valid = np.isfinite(mapping["amplitude"]) & np.isfinite(mapping["phase"])
        colored = cv2.applyColorMap(
            np.uint8(np.clip(np.nan_to_num(mapping["amplitude"]) / max(scale, 1e-30), 0, 1)*255),
            cv2.COLORMAP_INFERNO)
        colored[~valid] = (110, 110, 110)
        phase = cv2.applyColorMap(
            np.uint8(np.clip(np.nan_to_num(mapping["phase"] + 180) / 360, 0, 1)*255), cv2.COLORMAP_HSV)
        phase[~valid | (mapping["snr"] < 3)] = (110, 110, 110)
        cold = mapping["cold"]
        lo, hi = np.nanpercentile(cold, [1, 99])
        gray = np.uint8(np.clip(np.nan_to_num((cold-lo)/max(hi-lo, 1e-30)), 0, 1)*255)
        background = cv2.cvtColor(gray, cv2.COLOR_GRAY2BGR)
        overlay = np.where((valid & (mapping["snr"] >= 3))[..., None],
                           (.35*background + .65*colored).astype(np.uint8), background)
        for index, roi in enumerate(regions):
            for panel in (background, overlay, colored, phase):
                x, y, w, h = (roi[k] for k in ("x", "y", "w", "h"))
                cv2.rectangle(panel, (x, y), (x+w-1, y+h-1), (255, 255, 255), 1)
                cv2.putText(panel, str(index+1), (x, max(9, y-2)), cv2.FONT_HERSHEY_SIMPLEX,
                            .3, (255, 255, 255), 1, cv2.LINE_AA)
        name = trial["directory"] + ".png"
        image = np.concatenate((np.concatenate((background, overlay), axis=1),
                                np.concatenate((colored, phase), axis=1)), axis=0)
        if not cv2.imwrite(str(destination / name), image):
            raise OSError("Could not save comparison panel.")
        cards.append(f'<figure><h2>{html.escape(label)}</h2><img src="{name}" width="768">'
                     '<figcaption>Top: cold background / amplitude overlay. Bottom: amplitude / phase '
                     '(SNR &lt;3 masked). Numbered rectangles are fixed sensor-coordinate ROIs.</figcaption>'
                     f'<a href="../{trial["directory"]}/report.html">Session report</a></figure>')
        internal = storage.data_dir(ROOT / "output" / trial["directory"])
        summary = json.loads((internal / "summary.json").read_text(encoding="utf-8"))
        timing = summary.get("timingQuality", {})
        shutter = summary.get("postShutter", {})
        quality_rows.append(
            f'<tr><td>{html.escape(label)}</td><td>{summary.get("gaps")}</td>'
            f'<td>{timing.get("maxScheduleErrorDegrees", 0):.3g}</td>'
            f'<td>{shutter.get("patternRmsADC", 0):.3g}</td>'
            f'<td>{html.escape(str(shutter.get("measurementWarning") or "See session diagnostics"))}</td></tr>')
        edges = [edge for edge in json.loads((internal / "edges.json").read_text(encoding="utf-8"))
                 if edge.get("on") and "power" in edge]
        if not edges:
            raise RuntimeError("Missing ON electrical readings; cannot compare power.")
        power = np.array([edge["power"]*1000 for edge in edges])
        entry = dict(directory=trial["directory"], settings=trial["settings"],
                     hotspots=find_hotspots(mapping), rois=[],
                     timingQuality=timing, postShutter=shutter,
                     powerOnMilliwatts=dict(mean=float(power.mean()), minimum=float(power.min()),
                                           maximum=float(power.max()),
                                           first30Seconds=float(np.mean([edge["power"]*1000 for edge in edges
                                                                         if edge["seconds"] < 30])),
                                           last30Seconds=float(np.mean([edge["power"]*1000 for edge in edges
                                                                        if edge["seconds"] >= summary["elapsed"]-30]))))
        for index, roi in enumerate(regions):
            mask = np.zeros(mapping["amplitude"].shape, dtype=bool)
            mask[roi["y"]:roi["y"]+roi["h"], roi["x"]:roi["x"]+roi["w"]] = True
            with np.load(storage.data_dir(ROOT / "output" / trial["directory"]) / "valid-pixels.npz") as archive:
                mask &= archive["valid"].astype(bool)
            result = analysis.roi_evaluation(ROOT / "output" / trial["directory"], mask)
            entry["rois"].append(dict(roi=index+1, bounds=roi, **result))
            rows.append(f'<tr><td>{html.escape(label)}</td><td>{index+1}</td>'
                        f'<td>{result["voltage"]:.3g}</td><td>{result["current"]*1000:.3g}</td>'
                        f'<td>{result["powerMilliwatts"]:.3g}</td><td>{result["roiAmplitudeADC"]:.3g}</td>'
                        f'<td>{result["roiPhaseDegrees"]:.3g}</td><td>{result["cycleBlockSnr"]:.3g}</td></tr>')
        results.append(entry)
    comparisons = []
    pairs = []
    for first, a in enumerate(results):
        for second in range(first+1, len(results)):
            b = results[second]
            av, ai = a["settings"]["voltage"], a["settings"]["current"]
            bv, bi = b["settings"]["voltage"], b["settings"]["current"]
            if ai == bi and av == -bv:
                pairs.append((first, second, f"Polarity at {ai*1000:g} mA limit"))
            elif av == bv and ai != bi:
                pairs.append((first, second, f"Current limit at {av:+g} V"))
    for first, second, description in pairs:
        changes = []
        for a, b in zip(results[first]["rois"], results[second]["rois"]):
            changes.append(dict(
                roi=a["roi"],
                amplitudeRatio=(b["roiAmplitudeADC"]/a["roiAmplitudeADC"] if a["roiAmplitudeADC"] > 0 else None),
                phaseDifferenceDegrees=(b["roiPhaseDegrees"]-a["roiPhaseDegrees"]+180) % 360-180,
                phaseResolvedByBlockNoise=min(a["cycleBlockSnr"], b["cycleBlockSnr"]) >= 3,
                systematicPhaseWarning=(
                    bool(results[first]["postShutter"].get("significant"))
                    or bool(results[second]["postShutter"].get("significant"))
                    or max(results[first]["timingQuality"].get("maxScheduleErrorDegrees", 0),
                           results[second]["timingQuality"].get("maxScheduleErrorDegrees", 0)) > 5)))
        comparisons.append(dict(description=description, first=results[first]["directory"],
                                second=results[second]["directory"],
                                powerRatio=results[second]["powerOnMilliwatts"]["mean"] /
                                results[first]["powerOnMilliwatts"]["mean"], rois=changes))
    analysis.persist(destination / "comparison.json", dict(
        amplitudeScaleADC=scale, selection="Exploratory union of detections; fixed sensor-coordinate rectangles",
        results=results, comparisons=comparisons))
    (destination / "report.html").write_text(
        '<!doctype html><meta charset="utf-8"><title>Firefly polarity/current study</title>'
        '<style>body{font:16px system-ui;max-width:1100px;margin:2em auto;background:#101723;color:#eee}'
        'img{max-width:100%;image-rendering:pixelated}td,th{padding:.5em;border:1px solid #567}'
        'a{color:#8cf}.table{break-before:page}@media print{body{background:white;color:black}}</style>'
        f'<h1>{html.escape(record["sample"])}: polarity and current-limit study</h1>'
        '<p><strong>Exploratory study: review electrical stability, shutter drift and timing '
        'diagnostics below before interpreting amplitude ratios or phase differences. '
        'High SNR does not exclude systematic errors.</strong></p>'
        f'<p>0.5 Hz, 50% duty, 300 s per condition. Common amplitude scale: 0..{scale:.3g} ADC; '
        'phase: -180..180 degrees, relative to heating command, not physical-edge timing.</p>'
        + "".join(cards) + '<section class="table"><h2>Measured results</h2>'
        '<p>Limits are not measured currents. ON power is V*I, not cycle-average power. '
        'ROI selection uses an exploratory union of detections; identical rectangles are used across runs. '
        'Low-SNR phase is not reliable. Block SNR uses whole-cycle jackknife variability. '
        'No repeats or unpowered controls: drift, order, contact changes and heating history can confound comparisons. '
        'Uncalibrated ADC amplitudes are not temperature. Review session timing and shutter diagnostics.</p>'
        '<table><tr><th>Condition</th><th>ROI</th><th>V ON</th><th>mA ON</th><th>mW ON</th>'
        '<th>Amplitude ADC</th><th>Phase deg</th><th>Block SNR</th></tr>'
        + "".join(rows) + '</table><h2>Electrical stability: ON power (mW)</h2>'
        '<table><tr><th>Condition</th><th>Mean</th><th>Min</th><th>Max</th><th>First 30 s</th>'
        '<th>Last 30 s</th></tr>'
        + "".join(f'<tr><td>{r["settings"]["voltage"]:+g} V / {r["settings"]["current"]*1000:g} mA limit</td>'
                  + "".join(f'<td>{r["powerOnMilliwatts"][key]:.3g}</td>'
                            for key in ("mean", "minimum", "maximum", "first30Seconds", "last30Seconds"))
                  + '</tr>' for r in results)
        + '</table><h2>Measurement quality</h2><table><tr><th>Condition</th><th>Frame gaps</th>'
        '<th>Max edge schedule error (deg)</th><th>Shutter change RMS (ADC)</th><th>Warning</th></tr>'
        + "".join(quality_rows)
        + '</table><h2>Pairwise comparisons</h2><p>Ratios are second/first, phase is the wrapped '
        'second-minus-first difference. Different measured power means this is not a constant-power '
        'polarity comparison; no linear amplitude/power response is assumed.</p><table>'
        '<tr><th>Comparison</th><th>Power ratio</th><th>ROI</th><th>Amplitude ratio</th>'
        '<th>Phase difference deg</th></tr>'
        + "".join(f'<tr><td>{c["description"]}</td><td>{c["powerRatio"]:.3g}</td><td>{r["roi"]}</td>'
                  + ('<td>unresolved</td><td>' if r["amplitudeRatio"] is None else
                     f'<td>{r["amplitudeRatio"]:.3g}</td><td>')
                  + (f'{r["phaseDifferenceDegrees"]:.3g}'
                     + (' (exploratory; systematic warning)' if r["systematicPhaseWarning"] else '')
                     if r["phaseResolvedByBlockNoise"] else 'unresolved')
                  + '</td></tr>' for c in comparisons for r in c["rois"])
        + '</table></section>', encoding="utf-8")
    print("COMPARISON " + str(destination / "report.html"), flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--run-hardware", action="store_true")
    parser.add_argument("--evaluate", type=Path)
    parser.add_argument("--20ma-only", dest="only_20ma", action="store_true",
                        help="Only +4.2 V then -4.2 V at 20 mA; never the 10 mA conditions.")
    parser.add_argument("--sample", default="LED and PCB package")
    args = parser.parse_args()
    if args.evaluate:
        evaluate(args.evaluate.resolve())
        return
    if not args.run_hardware:
        parser.error("--run-hardware is required; this energizes the confirmed sample.")
    destination = ROOT / "output" / datetime.now().strftime("polarity-study-%Y%m%d-%H%M%S")
    destination.mkdir()
    run(destination, CONDITIONS[2:] if args.only_20ma else CONDITIONS, args.sample)
    evaluate(destination)


if __name__ == "__main__":
    main()
