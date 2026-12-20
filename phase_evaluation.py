"""Measured camera-response intervals and explicitly reconstructed fundamental video."""

import csv
import base64
import html
import json
import math
from pathlib import Path
import shutil
import subprocess

import cv2
import numpy as np

import storage

LIMITATION = ("Camera host-receive time versus SMU command/readback bracket; analog settling, "
              "exposure and transport latency are unmeasured. Not visible optical timing.")
RECONSTRUCTION = ("Fitted fundamental reconstruction, NOT measured heat-flow footage. "
                  "Signed ADC oscillation; DC, drift and higher harmonics omitted. "
                  "0 degrees = first heating-command midpoint, not a temperature maximum.")


def detection_interval(times, values, bracket, frequency, sigma=5):
    times, values = np.asarray(times, float), np.asarray(values, float)
    if (len(times) != len(values) or len(times) < 25 or not np.all(np.isfinite(times))
            or not np.all(np.diff(times) > 0) or not np.all(np.isfinite(values))
            or not math.isfinite(bracket) or bracket < 0 or frequency <= 0):
        raise ValueError("Detection requires finite ordered timestamps, values and timing parameters.")
    baseline = times < -bracket / 2
    if np.count_nonzero(baseline) < 20 or np.ptp(times[baseline]) < 1:
        raise ValueError("At least one second / 20 frames of pre-command baseline is required.")
    coefficients = np.polyfit(times[baseline], values[baseline], 1)
    corrected = values - np.polyval(coefficients, times)
    noise = max(float(np.std(corrected[baseline], ddof=2)), .1)
    threshold = sigma * noise
    result = dict(detected=False, thresholdADC=threshold, baselineNoiseADC=noise,
                  baselineDriftADCPerSecond=float(coefficients[0]), sigma=sigma, persistenceFrames=3,
                  noiseFloorADC=.1, limitation=LIMITATION,
                  maxFrameGapSeconds=float(np.max(np.diff(times))),
                  baselineStationary=bool(abs(coefficients[0]) <= noise))
    eligible = np.flatnonzero(times >= -bracket / 2)
    # Detect only the first ON half-cycle, not a later periodic rise.
    for index in eligible:
        if index + 2 >= len(times) or times[index + 2] >= 1 / (2 * frequency):
            break
        if (np.all(corrected[index:index + 3] > threshold)
                and (index == 0 or corrected[index - 1] <= threshold)
                and np.max(np.diff(times[max(0, index - 1):index + 3])) <= .2):
            previous = times[index - 1] if index else -bracket / 2
            low, high = max(0., float(previous - bracket / 2)), float(times[index] + bracket / 2)
            result.update(detected=True, firstCrossingSeconds=float(times[index]),
                          confirmationSeconds=float(times[index + 2]),
                          delayBoundsSeconds=[low, high],
                          phaseBoundsDegrees=[360 * frequency * low, 360 * frequency * high])
            break
    if not result["baselineStationary"]:
        result["assessment"] = "Exploratory only: baseline drift exceeds baseline residual noise per second."
    elif not result["detected"]:
        result["assessment"] = "No persistent threshold crossing in the first ON interval; not proof of no heating."
    else:
        result["assessment"] = "Threshold camera-response interval, not physical turn-on latency."
    return result, corrected


def cycle_values(maps, angle):
    radians = math.radians(angle)
    return maps["inphase"] * math.sin(radians) - maps["quadrature"] * math.cos(radians)


def cycle_limits(maps):
    valid = np.isfinite(maps["phase"]) & (maps["snr"] >= 3)
    amplitude = np.hypot(maps["inphase"], maps["quadrature"])
    valid &= np.isfinite(amplitude)
    scale = max(float(np.max(amplitude[valid])), 1e-6) if np.any(valid) else 1
    cold = maps["cold"]
    finite = cold[np.isfinite(cold)]
    if not finite.size:
        raise ValueError("No finite cold background.")
    low, high = np.percentile(finite, [1, 99])
    return valid, scale, float(low), float(high)


def cycle_rgb(maps, angle, limits=None):
    valid, scale, low, high = cycle_limits(maps) if limits is None else limits
    cold = np.nan_to_num(maps["cold"], nan=low)
    gray = np.clip((cold - low) / max(high - low, 1e-6), 0, 1) * 255
    signed = cycle_values(maps, angle)
    weight = np.where(valid, np.clip(np.abs(signed) / scale, 0, 1) * .85, 0)
    color = np.where((signed >= 0)[..., None], [255, 65, 20], [20, 130, 255])
    rgb = gray[..., None] * (1 - weight[..., None]) + color * weight[..., None]
    return np.rint(np.nan_to_num(rgb)).astype(np.uint8)


def export_cycle(directory, maps, frequency, rotation=0, simulated=False):
    if rotation not in (0, 90, 180, 270) or not math.isfinite(frequency) or frequency <= 0:
        raise ValueError("Invalid cycle export frequency or rotation.")
    from runtime_paths import ffmpeg_executable
    ffmpeg = ffmpeg_executable()
    if not ffmpeg:
        raise RuntimeError("FFmpeg is required for MP4 export; no codec is downloaded automatically.")
    directory = Path(directory)
    destination = directory / "phase-cycle.mp4"
    temporary = directory / "phase-cycle.pending.mp4"
    frames, fps = 100, 25
    limits = cycle_limits(maps)
    if not np.any(limits[0]):
        raise RuntimeError("No finite phase / SNR >= 3 pixels are available for reconstruction.")
    output = []
    for index in range(frames):
        angle = 360 * index / frames
        rgb = np.rot90(cycle_rgb(maps, angle, limits), k=-(rotation // 90))
        if simulated:
            bgr = storage._stamp_simulated_bgr(cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR))
            rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
        rgb = cv2.resize(rgb, None, fx=2, fy=2, interpolation=cv2.INTER_NEAREST)
        canvas = np.zeros((rgb.shape[0] + 96, rgb.shape[1], 3), np.uint8)
        canvas[:rgb.shape[0]] = rgb
        for row, text in enumerate([
            "RECONSTRUCTED FUNDAMENTAL - not measured footage",
            f"{angle:.1f} deg | nominal {angle / (360 * frequency):.3f} s | {frequency:g} Hz",
            "Red: positive / blue: negative signed ADC; fixed scale",
            "0 deg: command midpoint; exposure/analog latency unknown",
        ]):
            cv2.putText(canvas, text, (5, rgb.shape[0] + 18 + 22 * row),
                        cv2.FONT_HERSHEY_SIMPLEX, .35, (255, 255, 255), 1, cv2.LINE_AA)
        output.append(canvas.tobytes())
    height, width = canvas.shape[:2]
    try:
        completed = subprocess.run(
            [ffmpeg, "-hide_banner", "-loglevel", "error", "-y", "-f", "rawvideo",
             "-pix_fmt", "rgb24", "-s", f"{width}x{height}", "-r", str(fps), "-i", "pipe:0",
             "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
             str(temporary)], input=b"".join(output), capture_output=True, timeout=90,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        if completed.returncode:
            raise RuntimeError("FFmpeg MP4 export failed: " + completed.stderr.decode("utf-8", errors="replace"))
        temporary.replace(destination)
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError("FFmpeg MP4 export timed out; incomplete video was removed.") from exc
    finally:
        temporary.unlink(missing_ok=True)
    _, scale, cold_low, cold_high = limits
    metadata = dict(schema="firefly-phase-cycle/1", frames=frames, fps=fps,
                    phaseDegrees=list(np.arange(frames) * 360 / frames),
                    frequencyHz=frequency, rotation=rotation, signedLimitADC=scale,
                    coldPercentiles=[1, 99], coldLimitsADC=[cold_low, cold_high],
                    playbackSeconds=frames/fps, physicalCycleSeconds=1/frequency,
                    limitation=RECONSTRUCTION, formula="inphase*sin(theta)-quadrature*cos(theta)",
                    temporalInterpolation="Fitted fundamental only", mask="finite phase and SNR >= 3")
    (directory / "phase-cycle.json").write_text(json.dumps(metadata, indent=2), encoding="utf-8")
    return destination


def evaluate_onset(directory, regions):
    import zarr
    if not isinstance(regions, list) or any(not isinstance(region, dict) for region in regions):
        raise ValueError("Onset regions must be a list of integer sensor rectangles.")
    directory = Path(directory)
    internal = storage.data_dir(directory)
    summary = json.loads((internal / "summary.json").read_text(encoding="utf-8"))
    store = zarr.open_group(str(internal / "onset.zarr"), mode="r")
    origin = store.attrs.get("firstEdgeMonotonic")
    if origin is None:
        raise ValueError("No first-edge origin was recorded.")
    times = np.asarray(store["seconds"][:]) - origin
    frames = np.asarray(store["frames"][:], float)
    sequences = np.asarray(store["sequence"][:])
    frequency = summary["settings"]["frequency"]
    bracket = store.attrs["firstEdgeBracketSeconds"]
    with np.load(internal / "maps.npz", allow_pickle=False) as archive:
        maps = dict(archive)
    valid = np.ones(maps["cold"].shape, bool)
    if (internal / "valid-pixels.npz").exists():
        with np.load(internal / "valid-pixels.npz", allow_pickle=False) as archive:
            valid = archive["valid"]
    records, traces = [], {}
    for number, region in enumerate(regions):
        coordinates = [region.get(key) for key in ("x", "y", "w", "h")]
        if any(type(value) is not int for value in coordinates):
            raise ValueError("ROI coordinates must be integers in native sensor pixels.")
        x, y, w, h = coordinates
        if x < 0 or y < 0 or w <= 0 or h <= 0 or x+w > frames.shape[2] or y+h > frames.shape[1]:
            raise ValueError("ROI is outside sensor bounds.")
        selected = np.zeros(valid.shape, bool)
        selected[y:y+h, x:x+w] = True
        selected &= valid
        if not np.any(selected):
            raise ValueError("ROI has no calibrated valid pixels.")
        outer = np.zeros(valid.shape, bool)
        outer[max(0,y-8):y+h+8, max(0,x-8):x+w+8] = True
        outer &= ~selected & valid & (maps["snr"] < 3)
        values = np.mean(frames[:, selected], axis=1)
        detection, corrected = detection_interval(times, values, bracket, frequency)
        control = np.mean(frames[:, outer], axis=1) if np.any(outer) else None
        control_detection = detection_interval(times, control, bracket, frequency)[0] if control is not None else None
        differential = (detection_interval(times, values-control, bracket, frequency)[0]
                        if control is not None else None)
        sensitivity = {str(sigma): detection_interval(times, values, bracket, frequency, sigma)[0]
                       for sigma in (3, 7)}
        mask = selected & np.isfinite(maps["phase"]) & (maps["snr"] >= 3)
        a = float(np.mean(maps["inphase"][mask])) if np.any(mask) else 0
        q = float(np.mean(maps["quadrature"][mask])) if np.any(mask) else 0
        label = f"Candidate {number + 1}"
        phase = math.degrees(math.atan2(q, a)) if np.any(mask) else None
        # Fit the measured ROI trace with cycle blocks to expose variability,
        # rather than assuming per-pixel fits are spatially independent.
        integration = zarr.open_group(str(internal / "frames.zarr"), mode="r")
        stamps = np.asarray(integration["seconds"][:])
        roi_values = (np.asarray([np.mean(frame[mask]) for frame in integration["frames"]])
                      if np.any(mask) else None)
        block_phases = []
        cycles = np.floor(stamps * frequency).astype(int)
        for cycle in np.unique(cycles):
            chosen = cycles == cycle
            t = stamps[chosen]
            if roi_values is None or len(t) < 20 or np.ptp(t) < .8 / frequency:
                continue
            design = np.column_stack([np.ones(len(t)), t-t.mean(),
                                      np.sin(2*np.pi*frequency*t), np.cos(2*np.pi*frequency*t)])
            coefficients = np.linalg.lstsq(design, roi_values[chosen], rcond=None)[0]
            block_phases.append(float(np.degrees(np.arctan2(-coefficients[3], coefficients[2]))))
        records.append(dict(label=label, roi=dict(x=x,y=y,w=w,h=h), onset=detection,
                            controlOnset=control_detection, fittedPhaseDegrees=phase,
                            controlDifferenceOnset=differential,
                            differenceLimitation="Secondary ROI-minus-nearby-low-SNR-control diagnostic, not the predeclared primary onset.",
                            thresholdSensitivity=sensitivity,
                            fittedComplexAmplitudeADC=float(np.hypot(a, q)),
                            medianPixelSnr=float(np.median(maps["snr"][selected])),
                            phasePixels=int(np.count_nonzero(mask)),
                            phaseSupport="Fixed same-record finite-phase/SNR>=3 subset; cycle fits use identical support.",
                            blockPhasesDegrees=block_phases,
                            phaseUncertaintyNote="Cycle-to-cycle phase variability; systematic camera latency is not removed.",
                            selection=region.get("selection", "Exploratory ROI selected from the same run's amplitude map; physical identity unconfirmed.")))
        traces[label] = values
        traces[label + " detrended"] = corrected
        if control is not None:
            traces[label + " control"] = control
            traces[label + " minus control"] = values - control
    relative, relative_variability = None, None
    if len(records) >= 2 and all(record["fittedPhaseDegrees"] is not None for record in records[:2]):
        relative = (records[1]["fittedPhaseDegrees"] - records[0]["fittedPhaseDegrees"] + 180) % 360 - 180
        first, second = [record["blockPhasesDegrees"] for record in records[:2]]
        if len(first) == len(second) and len(first) >= 3:
            differences = (np.asarray(second) - first - relative + 180) % 360 - 180 + relative
            relative_variability = dict(
                pairedCycles=len(first), meanDegrees=float(np.mean(differences)),
                cycleScatterDegrees=float(np.std(differences, ddof=1)),
                approximate95PercentMeanIntervalDegrees=[
                    float(np.mean(differences) - 1.96*np.std(differences, ddof=1)/math.sqrt(len(first))),
                    float(np.mean(differences) + 1.96*np.std(differences, ddof=1)/math.sqrt(len(first)))],
                limitation="Approximate independent-cycle interval; drift, selection bias and systematic latency excluded.")
    result = dict(schema="firefly-onset/1", frequencyHz=frequency, regions=records,
                  relativePhaseCandidate2Minus1Degrees=relative, limitation=LIMITATION,
                  relativePhaseEquivalentDelaySeconds=relative/(360*frequency) if relative is not None else None,
                  relativePhaseLimitation="Principal phase difference, modulo a period; not threshold-onset difference or proof of causal heat transport.",
                  relativePhaseCycleVariability=relative_variability,
                  selectionBias="Same-record spatial selection; exploratory, not independently confirmed.",
                  sequenceGaps=int(np.sum(np.diff(sequences) != 1)),
                  baselineAndFirstCycleFrames=len(times),
                  acquisitionTimingQuality=summary.get("timingQuality"),
                  endpointShutterDrift=summary.get("postShutter"))
    measurements = [json.loads(line) for line in (internal / "edges.jsonl").read_text(encoding="utf-8").splitlines()
                    if line.strip()] if (internal / "edges.jsonl").exists() else []
    measurements = [entry for entry in measurements if entry.get("type") == "measurement"]
    if measurements:
        powers = [entry["power"] for entry in measurements]
        result["measuredExcitation"] = dict(
            onReadings=len(powers), minPowerW=min(powers), maxPowerW=max(powers),
            medianPowerW=float(np.median(powers)), firstPowerW=powers[0], lastPowerW=powers[-1],
            lastToMedianRatio=powers[-1]/float(np.median(powers)) if np.median(powers)>0 else None,
            minVoltageV=min(entry["voltage"] for entry in measurements),
            maxVoltageV=max(entry["voltage"] for entry in measurements),
            minCurrentA=min(entry["current"] for entry in measurements),
            maxCurrentA=max(entry["current"] for entry in measurements),
            limitation="Sparse ON readbacks, not a measured instantaneous power waveform; compliance is neutral.")
    (internal / "onset-evaluation.json").write_text(json.dumps(result, indent=2, allow_nan=False), encoding="utf-8")
    with (internal / "onset-traces.csv").open("w", newline="", encoding="utf-8") as stream:
        writer = csv.writer(stream)
        writer.writerow(["hostReceiveSecondsFromCommandMidpoint", *traces])
        writer.writerows(zip(times, *traces.values()))
    write_onset_report(directory, maps, times, traces, result)
    return result


def write_onset_report(directory, maps, times, traces, result):
    image = storage.render_images(maps)["overlay"].copy()
    for index, region in enumerate(result["regions"]):
        roi = region["roi"]
        x, y, w, h = [roi[key] for key in ("x", "y", "w", "h")]
        cv2.rectangle(image, (x, y), (x+w-1, y+h-1), (0, 255, 0), 1)
        cv2.putText(image, str(index+1), (x, max(12, y-2)), cv2.FONT_HERSHEY_SIMPLEX, .4, (0, 255, 0), 1)
    success, encoded = cv2.imencode(".png", image)
    if not success:
        raise RuntimeError("Could not encode onset ROI illustration.")
    picture = base64.b64encode(encoded).decode("ascii")
    plots = []
    for record in result["regions"]:
        label = record["label"]
        corrected = traces[label + " detrended"]
        low = min(float(np.min(corrected)), -record["onset"]["thresholdADC"])
        high = max(float(np.max(corrected)), record["onset"]["thresholdADC"])
        points = " ".join(f"{40+700*(t-times.min())/np.ptp(times):.1f},{190-150*(v-low)/max(high-low,1e-6):.1f}"
                          for t, v in zip(times, corrected))
        x0 = 40 + 700 * (0-times.min()) / np.ptp(times)
        threshold_y = 190 - 150 * (record["onset"]["thresholdADC"]-low) / max(high-low,1e-6)
        plots.append(f'<h3>{html.escape(label)}: measured ROI trace, baseline line removed</h3>'
                     f'<svg viewBox="0 0 800 230" role="img" aria-label="Measured onset trace">'
                     f'<rect width="800" height="230" fill="#eee"/>'
                     f'<polyline points="{points}" fill="none" stroke="#126095"/>'
                     f'<path d="M{x0},20V200" stroke="black"/>'
                     f'<path d="M40,{threshold_y}H740" stroke="red" stroke-dasharray="4"/>'
                     f'<text x="40" y="222">Host receive time: {times.min():.3g} to {times.max():.3g} s; black = command midpoint, red = threshold</text>'
                     f'<text x="40" y="16">Measured ROI residual: {low:.3g} to {high:.3g} ADC</text></svg>')
    def bounds(values):
        return " to ".join(f"{value:.3g}" for value in values) if values else "not detected"

    rows = "".join(
        f"<tr><td>{html.escape(record['label'])}</td><td>{bounds(record['onset'].get('delayBoundsSeconds'))}</td>"
        f"<td>{bounds(record['onset'].get('phaseBoundsDegrees'))}</td>"
        f"<td>{format(record['fittedPhaseDegrees'], '.3g') if record['fittedPhaseDegrees'] is not None else 'invalid'}</td>"
        f"<td>{html.escape(record['onset']['assessment'])}</td></tr>" for record in result["regions"])
    excitation = result.get("measuredExcitation")
    power_text = ("No electrical readbacks available." if excitation is None else
                  f"{excitation['onReadings']} ON readbacks: "
                  f"{excitation['minVoltageV']:.3g} to {excitation['maxVoltageV']:.3g} V, "
                  f"{1000*excitation['minCurrentA']:.3g} to {1000*excitation['maxCurrentA']:.3g} mA. "
                  f"Power {1000*excitation['minPowerW']:.3g} to {1000*excitation['maxPowerW']:.3g} mW; "
                  f"median {1000*excitation['medianPowerW']:.3g} mW, "
                  f"first {1000*excitation['firstPowerW']:.3g} mW, last {1000*excitation['lastPowerW']:.3g} mW. "
                  "Sparse ON readbacks, not an instantaneous power waveform. Compliance is neutral.")
    quality = result.get("acquisitionTimingQuality") or {}
    quality_text = ("Timing quality unavailable." if not quality else
                   f"{quality.get('assessment', 'Not available')}; maximum schedule error "
                    f"{quality.get('maxScheduleErrorDegrees', 0):.3g} deg, serial relative phase bound "
                    f"{quality.get('serialRelativePhaseBoundDegrees', 0):.3g} deg. Absolute phase is not calibrated.")
    endpoint = result.get("endpointShutterDrift") or {}
    endpoint_text = endpoint.get("measurementWarning", "Endpoint drift evidence unavailable.")
    variability = result.get("relativePhaseCycleVariability")
    variability_text = ("Paired-cycle variability unavailable." if variability is None else
                        f"{variability['pairedCycles']} paired cycles; difference mean "
                        f"{variability['meanDegrees']:.3g} deg, cycle scatter "
                        f"{variability['cycleScatterDegrees']:.3g} deg; approximate 95% mean interval "
                        f"{bounds(variability['approximate95PercentMeanIntervalDegrees'])} deg. "
                        + variability["limitation"])
    phase = result["relativePhaseCandidate2Minus1Degrees"]
    phase_text = f"{phase:.3g}" if phase is not None else "unavailable"
    delay_text = (f"{1000*result['relativePhaseEquivalentDelaySeconds']:.3g} ms"
                  if phase is not None else "unavailable")
    selections = "".join(f"<p><b>{html.escape(record['label'])}</b>: {html.escape(record['selection'])}; "
                         f"complex amplitude {record['fittedComplexAmplitudeADC']:.3g} ADC, "
                         f"median pixel SNR {record['medianPixelSnr']:.3g}.</p>" for record in result["regions"])
    page = f"""<!doctype html><html lang="en"><meta charset="utf-8"><title>First camera-response evaluation</title>
<style>body{{font:15px system-ui;max-width:1000px;margin:2rem auto;padding:1rem}}img,video,svg{{max-width:100%}}
td,th{{border:1px solid #aaa;padding:.4rem}}table{{border-collapse:collapse}}
@media print{{.results{{break-before:page}}}}</style>
<h1>First camera-response evaluation</h1><p>Exploratory source candidates; LED/package identities unconfirmed.</p>
<img width="768" src="data:image/png;base64,{picture}" alt="Amplitude overlay and numbered candidate regions">
{''.join(plots)}<h2>Fitted fundamental reconstruction</h2><p>{RECONSTRUCTION}</p>
<video controls preload="metadata" src="phase-cycle.mp4"></video><p><a href="phase-cycle.mp4">Download MP4</a></p>
<section class="results"><h2>Timing and phase</h2><p>{LIMITATION}</p>
<p>Acquisition timing quality: {html.escape(quality_text)}<br>
Endpoint shutter diagnostics: {html.escape(endpoint_text)}</p>
<h3>Measured excitation</h3><p>{html.escape(power_text)}</p>{selections}
<table><tr><th>ROI</th><th>Camera delay bounds (s)</th><th>Onset angle bounds (deg, unwrapped)</th>
<th>Fitted harmonic phase (deg)</th><th>Assessment</th></tr>{rows}</table>
<p>5 baseline residual SD (floor 0.1 ADC), three consecutive frames. Crossing and confirmation are separate.
Baseline is linearly detrended; extrapolated onset with substantial drift is exploratory. Nearby low-SNR
control traces and control detections are retained, not subtracted to force detection.</p>
<p>Candidate 2 minus 1 fitted relative phase: {phase_text} deg (principal interval).
Equivalent principal-period lag: {delay_text}, modulo one period.
This is not the difference of first-response threshold delays or proof of causal heat transport.</p>
<p>{html.escape(variability_text)}</p>
<p>Primary onset uses the original ROI. Separate secondary ROI-minus-control
results and 3/7-SD threshold sensitivities are explicitly retained in JSON/CSV,
not substituted for the primary result. Two ROIs do not establish two spatially
resolved heat sources.</p>
<p><a href="raw/onset-evaluation.json">Full thresholds, control outcomes and phase variability</a> |
<a href="raw/onset-traces.csv">Measured traces CSV</a> | <a href="report.html">Acquisition report</a></p>
</section></html>"""
    (Path(directory) / "onset-report.html").write_text(page, encoding="utf-8")
