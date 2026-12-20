"""Opt-in real Keithley 2401 acquisitions and saved, reproducible hotspot comparison."""

import argparse
import csv
import html
import json
import sys
import time
from datetime import datetime
from pathlib import Path
from urllib.request import Request, urlopen

import cv2
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import storage

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from lockin import HarmonicFit


def api(path, data=None):
    body = None if data is None else json.dumps(data).encode()
    with urlopen(Request("http://127.0.0.1:8765/api/lockin/" + path, data=body,
                         headers={"Content-Type": "application/json"}), timeout=15) as response:
        return json.load(response)


def wait_for(target, seconds):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        state = api("heartbeat", {})
        if state["state"] == target:
            return state
        if state["state"] in ("error", "cancelled"):
            raise RuntimeError(json.dumps(state))
        time.sleep(.5)
    raise RuntimeError(f"Timed out waiting for {target}")


def evaluate(directory, destination):
    summary = json.loads((storage.data_dir(directory) / "summary.json").read_text())
    maps = dict(np.load(storage.data_dir(directory) / "maps.npz"))
    stamps = np.genfromtxt(storage.data_dir(directory) / "samples.csv", delimiter=",", skip_header=1)[:, 1]
    shape = summary["rawShape"]
    raw = storage.open_frames(directory, summary)
    if tuple(raw.shape) != tuple(shape):
        raise RuntimeError("Raw data size mismatch.")
    cold = np.load(storage.data_dir(directory) / "cold.npz")["raw"]
    # Refit a spatially distributed grid independently from the persisted raw records.
    fit = HarmonicFit(cold[::8, ::8].shape, summary["settings"]["frequency"], 120)
    for begin in range(0, len(stamps), storage.CHUNK_FRAMES):
        end = begin + storage.CHUNK_FRAMES
        for stamp, frame in zip(stamps[begin:end], raw[begin:end]):
            fit.add(stamp, frame[::8, ::8].astype(float) - cold[::8, ::8])
    np.testing.assert_allclose(fit.maps()["amplitude"], maps["amplitude"][::8, ::8], atol=1e-7)
    frequency = summary["settings"]["frequency"]
    amplitude = maps["amplitude"]
    high = max(float(np.percentile(amplitude, 99.5)), 1e-6)
    color = cv2.applyColorMap(np.uint8(np.clip(amplitude/high, 0, 1)*255), cv2.COLORMAP_INFERNO)
    gray = cv2.cvtColor(cv2.normalize(maps["cold"], None, 0, 255, cv2.NORM_MINMAX).astype("uint8"),
                        cv2.COLOR_GRAY2BGR)
    overlay = cv2.addWeighted(gray, .55, color, .45, 0)
    phase = maps["phase"]
    phase_color = cv2.applyColorMap(
        np.uint8(np.clip((np.nan_to_num(phase)+180)/360, 0, 1)*255), cv2.COLORMAP_HSV)
    phase_color[~np.isfinite(phase)] = 0
    for i, roi in enumerate(summary.get("hotspots", []), 1):
        x, y, w, h = (roi[k] for k in ("x", "y", "w", "h"))
        cv2.rectangle(overlay, (x, y), (x+w-1, y+h-1), (0, 255, 0), 1)
        cv2.putText(overlay, str(i), (x, max(10, y-2)), cv2.FONT_HERSHEY_SIMPLEX, .3, (0, 255, 0))
    for label, image in (("amplitude", color), ("phase", phase_color), ("hotspots", overlay)):
        if not cv2.imwrite(str(destination / f"{frequency:g}Hz-{label}.png"), image):
            raise OSError("Failed to save evaluation PNG.")
    edges = json.loads((storage.data_dir(directory) / "edges.json").read_text())
    on = [e for e in edges if e["on"] and "power" in e]
    intervals = np.diff([e["seconds"] for e in edges])
    result = dict(frequency=frequency, directory=directory.name, seconds=summary["elapsed"],
                  excitation=summary["settings"].get("excitation", "current-output-switching"),
                  frames=shape[0], cycles=summary["cyclesDone"], output=summary["output"],
                  gaps=summary["gaps"], maxFrameGap=float(np.max(np.diff(stamps))),
                  framesPerCycle=float(shape[0]/summary["cyclesDone"]),
                  edgeCount=len(edges), maxEdgeJitter=summary["maxEdgeJitter"],
                  medianHalfPeriod=float(np.median(intervals)),
                  maxHalfPeriodError=float(np.max(np.abs(intervals - .5/frequency))),
                  meanPower=float(np.mean([e["power"] for e in on])),
                  peakAmplitude=summary["peakAmplitude"], medianNoise=summary["medianNoise"],
                  validPhasePercent=summary["validPhasePercent"], hotspots=summary.get("hotspots", []),
                  phaseCaution="Host receive timing; unknown camera latency. 5 Hz is only ~5 frames/cycle.")
    return result, maps


def write_report(results, destination):
    fields = ["frequency", "seconds", "cycles", "frames", "framesPerCycle", "peakAmplitude",
              "medianNoise", "validPhasePercent", "maxEdgeJitter", "maxHalfPeriodError", "meanPower"]
    with (destination / "comparison.csv").open("w", newline="") as stream:
        writer = csv.DictWriter(stream, fieldnames=fields, extrasaction="ignore")
        writer.writeheader()
        writer.writerows(results)
    sections = []
    for result in results:
        frequency = result["frequency"]
        regions = "".join(
            f"<tr><td>{r['x']},{r['y']},{r['w']},{r['h']}</td><td>{r['pixels']}</td>"
            f"<td>{r['amplitude']:.3f}</td><td>{r['phase']:.1f}</td><td>{r['snr']:.1f}</td></tr>"
            for r in result["hotspots"])
        sections.append(
            f"<section><h2>{frequency:g} Hz / {result['cycles']} cycles / 120 s</h2>"
            f"<p>{result['frames']} frames; {result['framesPerCycle']:.2f} frames/cycle; "
            f"peak amplitude {result['peakAmplitude']:.3f} ADC; median residual "
            f"{result['medianNoise']:.2f} ADC; phase valid at SNR &ge;3 on "
            f"{result['validPhasePercent']:.2f}% of pixels.</p>"
            f"<p>Max edge jitter {result['maxEdgeJitter']*1000:.1f} ms; max half-period error "
            f"{result['maxHalfPeriodError']*1000:.1f} ms; ON-state power "
            f"{result['meanPower']*1000:.3f} mW. Output OFF.</p>"
            + "".join(f"<figure><img src='{frequency:g}Hz-{label}.png'><figcaption>{caption}</figcaption></figure>"
                      for label, caption in (("amplitude", "Amplitude: Inferno, 0 to 99.5th percentile per run"),
                                             ("phase", "Phase: cyclic -180 to 180 degrees; masked below SNR 3"),
                                             ("hotspots", "Cold-scene overlay with candidate ROIs")))
            + "<table><tr><th>ROI x,y,w,h</th><th>Support pixels</th><th>Coherent ADC</th>"
            "<th>Phase deg</th><th>Median pixel SNR</th></tr>"
            + (regions or "<tr><td colspan='5'>No candidate passes the detection thresholds.</td></tr>")
            + f"</table><p>Raw run: {html.escape(result['directory'])}</p></section>")
    common = destination / "common-roi.csv"
    common_html = ""
    if common.exists():
        with common.open() as stream:
            rows = list(csv.DictReader(stream))
        common_html = "<h2>Common ROI from strongest 0.1 Hz candidate</h2><table><tr>" + "".join(
            f"<th>{html.escape(key)}</th>" for key in rows[0]) + "</tr>" + "".join(
            "<tr>" + "".join(f"<td>{html.escape(value)}</td>" for value in row.values()) + "</tr>"
            for row in rows) + "</table>"
    document = (
        "<!doctype html><meta charset='utf-8'><title>Thermal frequency comparison</title>"
        "<style>body{font:16px system-ui;background:#101723;color:#eee;max-width:1200px;margin:2em auto}"
        "section{border-top:1px solid #678;padding:1em 0}figure{display:inline-block;margin:8px}"
        "img{width:320px;height:240px;image-rendering:auto}figcaption{max-width:320px;font-size:13px}"
        "td,th{border:1px solid #678;padding:.4em}table{border-collapse:collapse}</style>"
        "<h1>Lock-in frequency comparison</h1><p>Real Keithley 2401 excitation: "
        + html.escape(results[0].get("excitation", "current-output-switching"))
        + "; bounds 100 mA and 2 V, 50% duty. Each acquisition has a fresh "
        "shutter-corrected 1 s cold reference after 10 s settling. "
        "Units are ADC, not Kelvin. Phase uses host receive timestamps; absolute camera latency is "
        "unknown. At 5 Hz only about five frames/cycle are available, so that result is exploratory.</p>"
        "<p>Candidate hot spots are not proof of heating or a defect: drift, correlated noise and "
        "motion can create responses. SNR assumes independent residuals. Per-run image color ranges "
        "differ; compare numerical amplitudes, not image brightness. ROI statistics in this table use "
        "detected support pixels; common-roi.csv uses the full rectangle including its margin.</p>"
        + common_html + "".join(sections))
    (destination / "report.html").write_text(document, encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--run-hardware", action="store_true",
                        help="Energize Keithley 2401 at 100 mA / 2 V for four 120-second runs.")
    args = parser.parse_args()
    if not args.run_hardware:
        parser.error("--run-hardware is required; this test energizes the DUT.")
    root = Path(__file__).resolve().parents[1] / "output"
    destination = root / datetime.now().strftime("lockin-series-%Y%m%d-%H%M%S")
    destination.mkdir()
    results, all_maps = [], []
    try:
        initial = api("status")
        if initial["state"] not in ("ready", "complete") or initial["output"] != "off":
            raise RuntimeError("Bench must be idle with confirmed output OFF.")
        for frequency in (.1, .5, 1, 5):
            settings = dict(current=.1, voltage=2, frequency=frequency, saveMode="debug",
                            cycles=int(120*frequency), cooldown=10, infinite=False)
            print(f"START {frequency:g} Hz / 120 s", flush=True)
            api("cold", settings)
            wait_for("ready", 30)
            api("start", settings)
            state = wait_for("complete", 140)
            if state["output"] != "off":
                raise RuntimeError("Output OFF not confirmed.")
            result, maps = evaluate(root / state["runDirectory"], destination)
            results.append(result)
            all_maps.append(maps)
            (destination / "evaluation.json").write_text(json.dumps(results, indent=2))
            print(json.dumps(result), flush=True)
        # Apply one common ROI to all frequencies for a fair comparison.
        reference = results[0]["hotspots"]
        if reference:
            roi = reference[0]
            rows = []
            for result, maps in zip(results, all_maps):
                selection = np.s_[roi["y"]:roi["y"]+roi["h"], roi["x"]:roi["x"]+roi["w"]]
                a = float(np.mean(maps["inphase"][selection]))
                q = float(np.mean(maps["quadrature"][selection]))
                rows.append(dict(frequency=result["frequency"], x=roi["x"], y=roi["y"],
                                 w=roi["w"], h=roi["h"], amplitude=float(np.hypot(a, q)),
                                 phase=float(np.degrees(np.arctan2(q, a))),
                                 medianPixelSnr=float(np.median(maps["snr"][selection]))))
            with (destination / "common-roi.csv").open("w", newline="") as stream:
                writer = csv.DictWriter(stream, fieldnames=list(rows[0]))
                writer.writeheader()
                writer.writerows(rows)
        write_report(results, destination)
        print(f"SAVED {destination}", flush=True)
    finally:
        state = api("cancel", {})
        if state["output"] != "off":
            raise RuntimeError("OUTPUT OFF NOT CONFIRMED. Use the front-panel OUTPUT key.")


if __name__ == "__main__":
    main()
