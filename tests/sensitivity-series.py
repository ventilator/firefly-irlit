"""Approved overnight DUT characterization; opt-in, bounded real-hardware excitation."""

import argparse
import csv
import html
import json
import math
import shutil
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.request import Request, urlopen

import cv2
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import storage

ROOT = Path(__file__).resolve().parents[1]
BASE = "http://127.0.0.1:8765"
ACTIVE = ("electrical", "cooling", "cold", "starting", "running", "postcalibration")
EVALUATIONS = {}


def api(path, data=None):
    body = None if data is None else json.dumps(data).encode()
    with urlopen(Request(BASE + "/api/" + path, data=body,
                         headers={"Content-Type": "application/json"}), timeout=30) as response:
        return json.load(response)


def persist(path, data):
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(data, indent=2, allow_nan=False), encoding="utf-8")
    temporary.replace(path)


def bounded(voltage, current=.1):
    if not math.isfinite(voltage) or not 0 <= voltage <= 10:
        raise ValueError("Overnight voltage must be 0..10 V.")
    if not math.isfinite(current) or not 0 < current <= .1:
        raise ValueError("Overnight current compliance must be <=100 mA.")
    return dict(voltage=voltage, current=current, frequency=.1, cycles=1,
                saveMode="debug", cooldown=30, infinite=False, postShutter=True, useGain=False, stopCamera=False)


def wait_idle(timeout, expected=None):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        state = api("lockin/heartbeat", {})
        if state["state"] in ("error", "cancelled"):
            raise RuntimeError(f"Bench stopped: {state.get('error') or state['state']}")
        if state["state"] not in ACTIVE:
            if state["output"] != "off":
                raise RuntimeError("SMU output OFF not confirmed.")
            if expected and state["state"] != expected:
                raise RuntimeError(f"Unexpected final state {state['state']}; expected {expected}.")
            return state
        time.sleep(1)
    raise TimeoutError("Timed out waiting for acquisition; aborting.")


def choose_support(maps):
    snr = maps["snr"]
    amplitude = maps["amplitude"]
    valid = np.isfinite(amplitude) & np.isfinite(snr) & (snr >= 3)
    if not np.any(valid):
        return None
    # Define the hotspot core, not the entire detectable thermal halo/PCB.
    valid &= amplitude >= .5 * np.max(amplitude[valid])
    number, labels, stats, _ = cv2.connectedComponentsWithStats(valid.astype("uint8"), 8)
    candidates = []
    for index in range(1, number):
        count = int(stats[index, cv2.CC_STAT_AREA])
        if count < 6:
            continue
        mask = labels == index
        score = float(np.clip(snr[mask] - 3, 0, 7).sum())
        candidates.append((score, mask))
    return max(candidates, key=lambda item: item[0])[1] if candidates else None


def lower_power_voltage(voltage, signal_to_noise):
    if not math.isfinite(signal_to_noise) or signal_to_noise < 0:
        raise ValueError("Power adaptation requires a finite, nonnegative SNR.")
    # Ohmic heating is proportional to V². Descend faster when far above threshold.
    power_ratio = min(.5, max(.1, 3 / max(signal_to_noise, 1e-30)))
    return voltage * math.sqrt(power_ratio)


def coherent_pixel_snr(snr, mask):
    finite = mask & np.isfinite(snr)
    if np.count_nonzero(finite) < 6:
        return 0.
    lower, upper = 0., max(0., float(np.max(snr[finite])))
    for _ in range(16):
        threshold = (lower + upper) / 2
        n, _, stats, _ = cv2.connectedComponentsWithStats(
            (finite & (snr >= threshold)).astype("uint8"), 8)
        if any(stats[index, cv2.CC_STAT_AREA] >= 6 for index in range(1, n)):
            lower = threshold
        else:
            upper = threshold
    return lower


def detection_score(evaluation):
    return min(evaluation["cycleBlockSnr"], evaluation["coherentPixelSnr"])


def roi_evaluation(directory, mask):
    key = (str(directory), mask.tobytes())
    if key in EVALUATIONS:
        return EVALUATIONS[key]
    with np.load(storage.data_dir(directory) / "maps.npz") as archive:
        maps = {key: archive[key] for key in archive.files}
    summary = json.loads((storage.data_dir(directory) / "summary.json").read_text(encoding="utf-8"))
    y, x = np.where(mask)
    stamps = np.genfromtxt(storage.data_dir(directory) / "samples.csv", delimiter=",", skip_header=1, usecols=1)
    raw = storage.open_frames(directory, summary)
    with np.load(storage.data_dir(directory) / "cold.npz") as archive:
        cold = archive["raw"]
    trace = np.zeros(len(stamps))
    # Chunk reads bound temporary memory even for 20-minute recordings.
    for begin in range(0, len(stamps), 512):
        end = min(begin + 512, len(stamps))
        trace[begin:end] = np.mean(raw[begin:end][:, y, x].astype(float) - cold[y, x], axis=1)
    del raw
    frequency = summary["settings"]["frequency"]
    duration = summary["elapsed"]
    design = np.column_stack([np.ones(len(stamps)), stamps / duration,
                              np.sin(2 * np.pi * frequency * stamps),
                              np.cos(2 * np.pi * frequency * stamps)])
    coefficient = np.linalg.lstsq(design, trace, rcond=None)[0]
    cycle = np.floor(stamps * frequency).astype(int)
    # Whole-cycle blocks capture temporal correlation missed by per-frame residual SNR.
    blocks = np.unique(cycle)
    groups = np.array_split(blocks, min(20, len(blocks)))
    leave_out = []
    for group in groups:
        selected = ~np.isin(cycle, group)
        if np.count_nonzero(selected) > 20:
            leave_out.append(np.linalg.lstsq(design[selected], trace[selected], rcond=None)[0][-2:])
    if len(leave_out) < 3:
        raise RuntimeError("Too few full-cycle groups for empirical ROI uncertainty.")
    leave_out = np.asarray(leave_out)
    centered = leave_out - leave_out.mean(axis=0)
    covariance = (len(leave_out) - 1) / len(leave_out) * centered.T @ centered
    amplitude = float(np.hypot(*coefficient[-2:]))
    direction = coefficient[-2:] / max(amplitude, 1e-30)
    sigma = float(np.sqrt(max(0, direction @ covariance @ direction)))
    on = [edge for edge in json.loads((storage.data_dir(directory) / "edges.json").read_text())
          if edge.get("on") and "power" in edge]
    power = float(np.mean([edge["power"] for edge in on]))
    current = float(np.mean([edge["current"] for edge in on]))
    voltage = float(np.mean([edge["voltage"] for edge in on]))
    snr = float(np.median(maps["snr"][mask]))
    mask3 = (np.isfinite(maps["phase"]) & (maps["snr"] >= 3) & mask).astype("uint8")
    n, _, stats, _ = cv2.connectedComponentsWithStats(mask3, 8)
    connected = max((int(stats[i, cv2.CC_STAT_AREA]) for i in range(1, n)), default=0)
    result = dict(directory=directory.name, frequency=frequency, seconds=duration,
                voltage=voltage, current=current, powerMilliwatts=power * 1000,
                averagePowerMilliwatts=power * 500,
                roiAmplitudeADC=amplitude, roiPhaseDegrees=float(np.degrees(np.arctan2(-coefficient[-1], coefficient[-2]))),
                cycleBlockSigmaADC=sigma, cycleBlockSnr=amplitude / max(sigma, 1e-30),
                coherentPixelSnr=coherent_pixel_snr(maps["snr"], mask),
                medianPixelSnr=snr, connectedPixelsSnr3=connected,
                pixelSupport=int(mask.sum()), frames=summary["samples"],
                timingQuality=summary.get("timingQuality"),
                postShutter=summary.get("postShutter"),
                gaps=summary.get("gaps"), maxEdgeJitter=summary.get("maxEdgeJitter"))
    EVALUATIONS[key] = result
    return result


def confirmed_bounds(evaluations):
    bounds = []
    for seconds, prefix in ((300, "short-repeat-"), (1200, "long-repeat-")):
        repeat_trials = [r for r in evaluations if r["stage"].startswith(prefix)]
        voltages = sorted({r["targetVoltage"] for r in repeat_trials})
        for threshold in (3, 5):
            groups = []
            for voltage in voltages:
                matches = [r for r in repeat_trials if math.isclose(r["targetVoltage"], voltage, rel_tol=1e-6)]
                repeats = {r["stage"] for r in matches}
                if len(repeats) < 2 or not all(r[f"candidate{threshold}"] for r in matches):
                    continue
                phases = np.radians([r["roiPhaseDegrees"] for r in matches])
                coherence = abs(np.exp(1j * phases).mean())
                if coherence < math.cos(math.radians(22.5)):
                    continue
                groups.append(dict(targetVoltage=voltage,
                                   powerMilliwatts=float(np.mean([r["powerMilliwatts"] for r in matches])),
                                   currentMilliamp=float(np.mean([r["current"]*1000 for r in matches])),
                                   frequency=matches[0]["frequency"], phaseCoherence=float(coherence),
                                   recordings=[r["directory"] for r in matches]))
            lowest = min(groups, key=lambda item: item["powerMilliwatts"]) if groups else None
            bounds.append(dict(seconds=seconds, threshold=threshold, lowestConfirmed=lowest,
                               interpretation="Lowest independently repeated tested power; not a universal absolute limit."
                               if lowest else "No repeated detection met the coherent signal/control criteria."))
    return bounds


def comparison_gallery(destination, evaluations):
    gallery = destination / "comparison"
    gallery.mkdir(exist_ok=True)
    groups = [
        ("Frequency screen", lambda r: r["stage"].startswith("frequency"), 120.),
        ("Descending power trials", lambda r: r["stage"] == "power-ladder", .5),
        ("Independent 5-minute confirmations", lambda r: r["stage"].startswith("short-repeat-"), .5),
        ("Independent 20-minute confirmations", lambda r: r["stage"].startswith("long-repeat-"), .5),
        ("Unpowered controls", lambda r: "control" in r["stage"], .5),
    ]
    sections = []
    for title, selected, amplitude_max in groups:
        cards = []
        for record in filter(selected, evaluations):
            directory = ROOT / "output" / record["directory"]
            with np.load(storage.data_dir(directory) / "maps.npz", allow_pickle=False) as archive:
                amplitude = archive["amplitude"]
                snr = archive["snr"]
            valid_file = storage.data_dir(directory) / "valid-pixels.npz"
            if valid_file.exists():
                with np.load(valid_file, allow_pickle=False) as archive:
                    valid = archive["valid"].astype(bool)
            else:
                valid = np.isfinite(amplitude) & np.isfinite(snr)
            panels = []
            for values, maximum in ((amplitude, amplitude_max), (snr, 10.)):
                scaled = np.uint8(np.clip(np.nan_to_num(values, nan=0, posinf=maximum, neginf=0) / maximum, 0, 1) * 255)
                panel = cv2.applyColorMap(scaled, cv2.COLORMAP_INFERNO)
                panel[~valid] = (110, 110, 110)
                panels.append(panel)
            image = np.concatenate(panels, axis=1)
            name = f"{record['directory']}.png"
            if not cv2.imwrite(str(gallery / name), image):
                raise OSError(f"Cannot write comparison image {name}.")
            power = record["powerMilliwatts"]
            label = ("0 mW ON (unpowered control)" if "control" in record["stage"]
                     else f"{power:.4g} mW ON")
            clipped = float(np.mean(amplitude[valid] > amplitude_max) * 100) if np.any(valid) else 0
            cards.append(
                f'<figure class="comparison-card"><h4>{html.escape(label)}</h4>'
                f'<p>{record["seconds"]/60:g} min | {record["frequency"]:g} Hz | {html.escape(record["stage"])}</p>'
                '<div class="image-headings"><span>Amplitude (ADC)</span><span>Pixel SNR</span></div>'
                f'<a href="comparison/{name}" target="_blank" rel="noopener">'
                f'<img src="comparison/{name}" width="512" height="192" loading="lazy" '
                f'alt="{html.escape(label)}; {record["seconds"]/60:g} minute amplitude map left, pixel SNR map right"></a>'
                '<div class="image-headings"><span class="color-scale"></span><span class="color-scale"></span></div>'
                f'<div class="image-headings"><span>0 &mdash; {amplitude_max:g} ADC</span><span>0 &mdash; 10 SNR</span></div>'
                f'<figcaption>ROI block SNR <strong>{record["cycleBlockSnr"]:.2f}</strong> | '
                f'coherent pixel SNR {record["coherentPixelSnr"]:.2f}<br>'
                f'Full criterion: SNR 3 {"PASS" if record["candidate3"] else "FAIL"}; '
                f'SNR 5 {"PASS" if record["candidate5"] else "FAIL"}. '
                f'Amplitude upper-clipped: {clipped:.1f}% of valid pixels.<br>'
                f'<small>{html.escape(record["directory"])}</small></figcaption></figure>')
        if cards:
            sections.append(f'<h3>{title}</h3><div class="comparison-grid">{"".join(cards)}</div>')
    return (
        '<section id="measurement-comparison"><h2>Measurement images: compare signal against noise</h2>'
        '<p>Each card shows the <strong>full-frame fundamental amplitude on the left and pixel SNR on the right</strong>. '
        'Original derived maps, no spatial smoothing, no per-image Auto stretch and no SNR masking. '
        'All images use Inferno; gray indicates excluded detector pixels. Click an image to view it separately. '
        'Power labels are measured ON power in milliwatts; average power is half at 50% duty.</p>'
        '<p><strong>Fixed scales:</strong> frequency-screen amplitude 0–120 ADC; all power, confirmation and dark-control '
        'amplitudes 0–0.5 ADC; pixel SNR 0–10 everywhere. Values above the limit saturate: the high-power ladder '
        'images intentionally clip on the weak-signal scale. Image pixels are not normalized by input power. '
        'The SNR map uses the per-pixel residual covariance, not the cycle-block ROI uncertainty. '
        'An attractive map or pixels above SNR 3 do not override failed dark-control/repeat criteria.</p>'
        + "".join(sections) + '</section>')


def write_report(destination, records, support=None, images=False):
    evaluations = []
    if support is not None:
        for record in records:
            evaluation = roi_evaluation(ROOT / "output" / record["directory"], support)
            evaluations.append({**record, **evaluation})
    persist(destination / "results.json", evaluations)
    if evaluations:
        fields = ["stage", "directory", "frequency", "seconds", "voltage", "current",
                  "powerMilliwatts", "averagePowerMilliwatts", "roiAmplitudeADC",
                  "roiPhaseDegrees", "cycleBlockSnr", "coherentPixelSnr", "medianPixelSnr", "connectedPixelsSnr3",
                  "exceedsControls", "candidate3", "candidate5"]
        controls = [r for r in evaluations if "control" in r["stage"]]
        dark_max = max((r["roiAmplitudeADC"] for r in controls), default=math.inf)
        powered = [r for r in evaluations if "control" not in r["stage"]]
        for record in evaluations:
            record["exceedsControls"] = record["roiAmplitudeADC"] > dark_max + 3 * record["cycleBlockSigmaADC"]
            record["candidate3"] = (record["cycleBlockSnr"] >= 3 and record["connectedPixelsSnr3"] >= 6
                                    and record["exceedsControls"])
            record["candidate5"] = (record["candidate3"] and record["cycleBlockSnr"] >= 5
                                    and record["coherentPixelSnr"] >= 5)
        persist(destination / "results.json", evaluations)
        with (destination / "results.csv").open("w", newline="", encoding="utf-8") as stream:
            writer = csv.DictWriter(stream, fieldnames=fields, extrasaction="ignore")
            writer.writeheader()
            writer.writerows(evaluations)
        bounds = confirmed_bounds(evaluations)
        persist(destination / "detection-bounds.json", bounds)
        cells = []
        for r in evaluations:
            cells.append("<tr>" + "".join(f"<td>{html.escape(str(value))}</td>" for value in
                [r["stage"], r["frequency"], round(r["seconds"]), f"{r['powerMilliwatts']:.5g}",
                 f"{r['current']*1000:.5g}", f"{r['roiAmplitudeADC']:.4g}",
                 f"{r['cycleBlockSnr']:.3g}", f"{r['coherentPixelSnr']:.3g}", r["connectedPixelsSnr3"],
                 r["candidate3"], r["candidate5"]]) + "</tr>")
        limits = []
        for seconds in (300, 1200):
            hits = [r for r in powered if abs(r["seconds"] - seconds) < 2 and r["candidate3"]]
            if hits:
                best = min(hits, key=lambda r: r["powerMilliwatts"])
                limits.append(f"{seconds}s lowest passing individual trial: {best['powerMilliwatts']:.5g} mW ON, "
                              f"{best['current']*1000:.5g} mA. Repeat agreement still required.")
            else:
                limits.append(f"{seconds}s: no trial passed the conservative control comparison.")
        confirmed = []
        for bound in bounds:
            hit = bound["lowestConfirmed"]
            confirmed.append(f"{bound['seconds']}s / SNR {bound['threshold']}: " +
                             (f"repeat-confirmed tested power {hit['powerMilliwatts']:.5g} mW ON, "
                              f"{hit['currentMilliamp']:.5g} mA at {hit['frequency']:g} Hz."
                              if hit else "no repeat-confirmed detection."))
        body = "<h2>Independent repeat validation</h2><p>" + "</p><p>".join(
            html.escape(value) for value in confirmed) + "</p><h2>Exploratory individual trials</h2><p>"
        body += "</p><p>".join(html.escape(value) for value in limits) + "</p>"
        body += "<table><tr><th>Stage</th><th>Hz</th><th>s</th><th>ON mW</th><th>mA</th><th>ROI ADC</th><th>Block SNR</th><th>Coherent pixel SNR</th><th>Connected pixels</th><th>Candidate 3</th><th>Candidate 5</th></tr>" + "".join(cells) + "</table>"
        changed = sum(bool(r.get("postShutter", {}).get("significant")) for r in evaluations)
        moving = sum(r.get("postShutter", {}).get("stationaryReferences") is False for r in evaluations)
        body += (f"<p>Calibration diagnostics: {changed}/{len(evaluations)} recordings have significant "
                 f"endpoint shutter-pattern changes; {moving}/{len(evaluations)} have nonstationary shutter "
                 "references. These flags limit confidence in absolute detector stability. The raw fit is not "
                 "silently recalibrated, and empirical controls/repeats remain essential.</p>")
        overview = (f"<h2>Recorded evidence</h2><p>{len(records)} complete recordings, "
                    f"{sum(r['seconds'] for r in records)/60:g} minutes actual integration. "
                    "Power values are measured ON power; average power at 50% duty is half.</p>")
        selection_path = destination / "frequency-selection.json"
        if selection_path.exists():
            selection = json.loads(selection_path.read_text(encoding="utf-8"))
            overview += (f"<p>Selected frequency: <strong>{selection['frequency']:g} Hz</strong>, ranked by "
                         "the weaker of cycle-block SNR and six-connected-pixel SNR on the fixed hotspot core. "
                         "This is the best observed screening result, not proof of a uniquely optimal frequency.</p>")
        body = overview + body
        if images:
            body = comparison_gallery(destination, evaluations) + body
    else:
        body = f"<p>{len(records)} recordings collected. Fixed-support evaluation pending reference-frequency screen.</p>"
    document = """<!doctype html><meta charset="utf-8"><title>Overnight sensitivity study</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font:15px system-ui;max-width:1400px;margin:2em auto;padding:0 16px;background:#101723;color:#eee}td,th{padding:.5em;border:1px solid #567}table{border-collapse:collapse;display:block;overflow-x:auto}img{width:512px;max-width:100%;height:auto;image-rendering:pixelated}.comparison-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,480px),1fr));gap:20px}.comparison-card{margin:0;padding:16px;background:#172334;border:1px solid #456;border-radius:12px;min-width:0}.comparison-card h4{font-size:22px;color:#8ed3ff;margin:0 0 8px}.comparison-card p,figcaption{font-size:13px;line-height:1.6;color:#bdcde0}.comparison-card img{display:block;width:100%}.image-headings{display:grid;grid-template-columns:1fr 1fr;gap:8px;text-align:center;font-size:12px;margin:8px 0}.color-scale{height:8px;background:linear-gradient(90deg,#000004,#57106e,#bb3754,#f98e09,#fcffa4)}small{overflow-wrap:anywhere}</style>
<h1>New PCB: frequency and power sensitivity</h1>
<p>Limits 10 V / 100 mA, direct two-wire Keithley 2401 excitation, 50% duty, sample 10 cm from lens.
Raw maps, no smoothing or display Auto in detection. A fixed support is selected from powered frequency screening:
this is exploratory selection and validation must rely on separate repeats and unpowered controls.
Cycle-block jackknife estimates temporal variation, not absolute systematic error. SNR is not proof of a defect.
Phase timing at high frequency is exploratory. No radiometric Kelvin conversion has been invented.</p>
<p>Detection candidates require block SNR >=3 or >=5 and >=6 connected support pixels at the same SNR threshold,
and ROI amplitude above the maximum unpowered control plus 3 block standard errors.
These empirical sample-specific bounds are not an absolute system sensitivity.
Matched-frequency controls and repeat trials must agree before a final detection limit is claimed.</p>"""
    if support is not None:
        document += '<img src="support.png" alt="Fixed evaluation support">'
    (destination / "report.html").write_text(document + body, encoding="utf-8")
    return evaluations


class Study:
    def __init__(self, destination, resume=False):
        self.destination = destination
        self.records = (json.loads((destination / "recordings.json").read_text(encoding="utf-8"))
                        if resume else [])
        self.started = time.monotonic()
        self.integration_seconds = sum(record["seconds"] for record in self.records)

    def record(self, stage, frequency, voltage, seconds):
        matches = [record for record in self.records if record["stage"] == stage
                   and record["frequency"] == frequency
                   and math.isclose(record["targetVoltage"], voltage, rel_tol=1e-8, abs_tol=1e-10)
                   and abs(record["seconds"] - seconds) < 1]
        if matches:
            directory = ROOT / "output" / matches[0]["directory"]
            summary = json.loads((storage.data_dir(directory) / "summary.json").read_text(encoding="utf-8"))
            if summary["state"] != "complete" or not (storage.data_dir(directory) / "maps.npz").is_file():
                raise RuntimeError("Cannot resume from an incomplete saved trial.")
            print(f"REUSE {stage}: {matches[0]['directory']}", flush=True)
            return matches[0]
        if time.monotonic() - self.started > 11 * 3600:
            raise RuntimeError("Overnight 11-hour deadline reached.")
        if shutil.disk_usage(self.destination).free < 8 * 1024**3:
            raise RuntimeError("Less than 8 GiB free; stopping overnight study.")
        settings = bounded(voltage)
        settings.update(frequency=frequency, cycles=round(seconds * frequency))
        if not math.isclose(settings["cycles"] / frequency, seconds):
            raise ValueError("Trial must contain whole cycles.")
        print(f"START {stage}: {frequency:g} Hz, {voltage:.8g} V, {seconds}s", flush=True)
        persist(self.destination / "progress.json", dict(stage=stage, frequency=frequency,
                voltage=voltage, seconds=seconds, completed=self.records,
                integrationSeconds=self.integration_seconds))
        api("lockin/cold", settings)
        wait_idle(60, "ready")
        api("lockin/start", settings)
        final = wait_idle(seconds + 90, "complete")
        if final.get("gaps", 0) > 0:
            raise RuntimeError("Camera gaps detected; do not continue unattended sensitivity comparison.")
        measured_voltage = abs(final.get("measuredVoltage", 0))
        measured_current = abs(final.get("measuredCurrent", 0))
        if measured_voltage > 10.05 or measured_current > .105:
            raise RuntimeError("Measured electrical limits exceeded.")
        self.integration_seconds += final["elapsed"]
        record = dict(stage=stage, directory=final["runDirectory"], frequency=frequency,
                      seconds=final["elapsed"], targetVoltage=voltage)
        self.records.append(record)
        persist(self.destination / "recordings.json", self.records)
        print(f"SAVED {record['directory']}, integrated total {self.integration_seconds/3600:.2f}h", flush=True)
        return record

    def electrical(self, voltage, current):
        api("lockin/electrical", bounded(voltage, current))
        result = wait_idle(30)["electrical"]
        if result is None or result["voltage"] > 10.05 or abs(result["current"]) > .105:
            raise RuntimeError("Invalid preliminary electrical reading.")
        print("OPERATING POINT " + json.dumps(result), flush=True)
        return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--run-hardware", action="store_true")
    parser.add_argument("--evaluate", type=Path, help="Rebuild a completed study report from saved raw data; no hardware access.")
    parser.add_argument("--resume", type=Path, help="Resume a safely stopped study, reusing only complete saved trials.")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    if args.evaluate is not None:
        if args.run_hardware or args.resume:
            parser.error("--evaluate and --run-hardware are mutually exclusive.")
        destination = args.evaluate.resolve()
        records = json.loads((destination / "recordings.json").read_text(encoding="utf-8"))
        support = np.load(destination / "support.npy", allow_pickle=False)
        if support.dtype != bool or support.shape != (192, 256) or not np.any(support):
            raise ValueError("Invalid saved fixed evaluation support.")
        write_report(destination, records, support, images=True)
        print(f"Rebuilt saved-data report: {destination / 'report.html'}", flush=True)
        return
    if not args.run_hardware:
        parser.error("--run-hardware required: this energizes the new sample up to 10 V / 100 mA.")
    if args.resume and args.output:
        parser.error("--resume and --output are mutually exclusive.")
    destination = args.resume or args.output or ROOT / "output" / datetime.now().strftime("lockin-sensitivity-%Y%m%d-%H%M%S")
    if args.resume:
        if not (destination / "protocol.json").is_file():
            raise ValueError("Resume requires the original protocol and saved recordings.")
    else:
        destination.mkdir(parents=True, exist_ok=False)
    study = Study(destination, resume=bool(args.resume))
    support = None
    succeeded = False
    acquired = False
    try:
        if shutil.disk_usage(destination).free < 55 * 1024**3:
            raise RuntimeError("At least 55 GiB free required for the full raw-data series and reserve.")
        initial = api("lockin/status")
        if initial["state"] in ACTIVE:
            raise RuntimeError("Another bench operation is active.")
        api("lockin/connect", {})
        acquired = True
        if args.resume:
            protocol = json.loads((destination / "protocol.json").read_text(encoding="utf-8"))
            if protocol["maxVoltage"] != 10 or protocol["maxCurrent"] != .1:
                raise ValueError("Saved protocol does not match approved electrical limits.")
            reference_voltage = bounded(protocol["referenceVoltage"])["voltage"]
        else:
            first = study.electrical(.01, .01)
            resistance = first["resistanceOhms"]
            if resistance is None or resistance <= 0:
                first = study.electrical(.1, .01)
                resistance = first["resistanceOhms"]
            if resistance is None or resistance <= 0:
                raise RuntimeError("No stable ohmic operating point. Stop rather than increasing stress blindly.")
            # Start at 50 mA, then screen at an 80 mA estimate, leaving compliance headroom.
            check = study.electrical(min(10, resistance * .05), .1)
            if check["resistanceOhms"] is None or not .5 < check["resistanceOhms"] / resistance < 2:
                raise RuntimeError("Sample is not stable/ohmic enough for an unattended voltage-power ladder.")
            reference_voltage = min(10, check["resistanceOhms"] * .08)
            reference = study.electrical(reference_voltage, .1)
            persist(destination / "protocol.json", dict(
                started=datetime.now(timezone.utc).isoformat(), maxVoltage=10, maxCurrent=.1,
                userPowerCeilingW=2, achievableEnvelopeW=1, reference=reference,
                referenceVoltage=reference_voltage, workingDistanceCm=10,
                plannedIntegrationSeconds=16500, settings=bounded(reference_voltage)))
        if not api("status")["nativeRunning"]:
            api("native/start", {})
        deadline = time.monotonic() + 40
        while True:
            camera = api("status")
            if camera["error"]:
                raise RuntimeError(camera["error"])
            if camera["nativeRunning"] and not camera["calibrating"] and camera["sequence"] > 5:
                break
            if time.monotonic() > deadline:
                raise TimeoutError("Lossless camera did not become ready.")
            time.sleep(1)
        # Warm-up helps drift, but it does not count towards the four-hour integration budget.
        print("Camera warm-up: 120s", flush=True)
        for _ in range(120):
            api("lockin/heartbeat", {})
            time.sleep(1)
        study.record("control-initial-5min", .1, 0, 300)
        study.record("control-initial-20min", .1, 0, 1200)
        screen = []
        for frequency in (.05, .1, .2, .5, 1, 2, 5):
            try:
                record = study.record("frequency", frequency, reference_voltage, 300)
            except RuntimeError as error:
                if frequency != 5 or "phase timing is unreliable" not in str(error):
                    raise
                stopped = api("lockin/cancel", {})
                if stopped["output"] != "off":
                    raise RuntimeError("Output OFF not confirmed after 5 Hz timing failure.") from error
                persist(destination / "5hz-timing-failure.json", dict(error=str(error), state=stopped))
                print("5 Hz timing failed; replacing with a 0.1 Hz repeat, not claiming 5 Hz is usable.", flush=True)
                frequency = .1
                record = study.record("frequency-repeat-after-5hz-failure", frequency, reference_voltage, 300)
            with np.load(storage.data_dir(ROOT / "output" / record["directory"]) / "maps.npz") as archive:
                maps = {key: archive[key] for key in archive.files}
            mask = choose_support(maps)
            score = float(np.clip(maps["snr"][mask] - 3, 0, 7).sum()) if mask is not None else 0
            screen.append((score, record, mask, maps["cold"]))
        _, strongest, support, background = max(screen, key=lambda item: item[0])
        if support is None:
            raise RuntimeError("No coherent hotspot at reference power across the frequency screen; no defensible sensitivity ROI.")
        np.save(destination / "support.npy", support)
        gray = cv2.normalize(background, None, 0, 255, cv2.NORM_MINMAX).astype("uint8")
        image = cv2.cvtColor(gray, cv2.COLOR_GRAY2BGR)
        image[support] = (0, 200, 255)
        if not cv2.imwrite(str(destination / "support.png"), image):
            raise OSError("Cannot save fixed-support preview.")
        # Compare all frequencies on one fixed support, not independently selected per-run ROIs.
        evaluated = [roi_evaluation(ROOT / "output" / r["directory"], support)
                     for _, r, _, _ in screen]
        best = max(evaluated, key=detection_score)
        frequency = best["frequency"]
        persist(destination / "frequency-selection.json", dict(frequency=frequency, evaluations=evaluated))
        write_report(destination, study.records, support)
        ladder = []
        voltage = reference_voltage
        evaluated_ladder = {}
        for index in range(8):
            record = study.record("power-ladder", frequency, voltage, 300)
            result = roi_evaluation(ROOT / "output" / record["directory"], support)
            ladder.append((voltage, result))
            voltage = lower_power_voltage(voltage, detection_score(result))
            # Short trials guide exploration only; controls and independent repeats validate detection.
            evaluated_ladder = {r["directory"]: r for r in write_report(destination, study.records, support)}
        passing = [entry for entry in ladder if evaluated_ladder[entry[1]["directory"]]["candidate3"]]
        boundary_voltage = passing[-1][0] if passing else ladder[0][0]
        if passing:
            boundary_voltage *= math.sqrt(min(1, 4 / detection_score(passing[-1][1])))
        for repeat in range(2):
            for factor in (1, 2**(-.5), .5):
                study.record(f"long-repeat-{repeat+1}", frequency, boundary_voltage * factor, 1200)
                write_report(destination, study.records, support)
        for repeat in range(2):
            for factor in (2**.5, 1, 2**(-.5)):
                study.record(f"short-repeat-{repeat+1}", frequency,
                             min(reference_voltage, boundary_voltage * factor), 300)
                write_report(destination, study.records, support)
        study.record("control-matched-5min", frequency, 0, 300)
        study.record("control-matched-20min", frequency, 0, 1200)
        write_report(destination, study.records, support, images=True)
        if study.integration_seconds < 4 * 3600:
            raise RuntimeError("Minimum four-hour acquisition budget was not met.")
        succeeded = True
    except (OSError, ValueError, RuntimeError, TimeoutError) as error:
        persist(destination / "failure.json", dict(error=str(error), completed=study.records))
        print(f"STOPPED: {error}", flush=True)
        raise
    finally:
        if acquired:
            state = api("lockin/cancel", {})
            if state["output"] != "off":
                raise RuntimeError("OUTPUT OFF NOT CONFIRMED; use the front-panel OUTPUT key.")
            api("stop", {})
            persist(destination / "finished.json", dict(success=succeeded, output=state["output"],
                    cameraStopped=True, integrationSeconds=study.integration_seconds,
                    finished=datetime.now(timezone.utc).isoformat()))
            print(f"FINAL: output OFF, camera stopped, report {destination / 'report.html'}", flush=True)


if __name__ == "__main__":
    main()
