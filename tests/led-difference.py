"""Saved-only, exploratory lower-left LED analysis. Never calls hardware APIs."""

import csv
import html
import json
from pathlib import Path
import sys

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import storage

STUDY = ROOT / "output" / "polarity-study-20261026-125145"
REGIONS = dict(led=(50, 116, 22, 22), led_wide=(43, 106, 40, 36),
               control_right=(100, 116, 22, 22), control_below=(50, 150, 22, 22),
               left_edge=(0, 120, 18, 35),
               main=(90, 41, 22, 22))


def fit_trace(t, trace, frequency=.5):
    design = np.column_stack((np.ones(len(t)), t / t[-1],
                              np.sin(2*np.pi*frequency*t), np.cos(2*np.pi*frequency*t)))
    coefficient = np.linalg.lstsq(design, trace, rcond=None)[0]
    cycle = np.floor(t*frequency).astype(int)
    groups = np.array_split(np.unique(cycle), 20)
    estimates = np.array([np.linalg.lstsq(design[~np.isin(cycle, g)],
                                        trace[~np.isin(cycle, g)], rcond=None)[0][-2:] for g in groups])
    centered = estimates-estimates.mean(axis=0)
    covariance = (len(groups)-1)/len(groups) * centered.T @ centered
    harmonic = coefficient[-2:]
    amplitude = float(np.linalg.norm(harmonic))
    direction = harmonic/max(amplitude, 1e-30)
    sigma = float(np.sqrt(max(0., direction @ covariance @ direction)))
    # The largest covariance eigenvalue gives a conservative direction-independent
    # noise scale when the fitted amplitude is close to zero.
    conservative_sigma = float(np.sqrt(max(0., np.linalg.eigvalsh(covariance).max())))
    return dict(amplitudeADC=amplitude, phaseDegrees=float(np.degrees(np.arctan2(-harmonic[1], harmonic[0]))),
                sigmaADC=sigma, blockSnr=amplitude/max(sigma, 1e-30),
                conservativeBlockSnr=amplitude/max(conservative_sigma, 1e-30),
                inphaseADC=float(harmonic[0]), quadratureADC=float(-harmonic[1]),
                driftADC=float(coefficient[1]), offsetADC=float(coefficient[0]),
                covariance= covariance.tolist()), trace-design[:, :2] @ coefficient[:2]


def signed_image(values, limit, valid):
    scaled = np.clip(np.nan_to_num(values)/max(limit, 1e-30), -1, 1)
    image = np.full((*values.shape, 3), 255., dtype=float)
    image[..., 0] -= np.maximum(scaled, 0)*255
    image[..., 1] -= np.abs(scaled)*255
    image[..., 2] -= np.maximum(-scaled, 0)*255
    image[~valid] = 100
    return image.astype("uint8")


def main():
    destination = STUDY / "led-difference"
    destination.mkdir(exist_ok=True)
    study = json.loads((STUDY / "study.json").read_text())
    datasets, statistics = [], []
    for trial in study["runs"]:
        directory = ROOT / "output" / trial["directory"]
        internal = storage.data_dir(directory)
        summary = json.loads((internal / "summary.json").read_text())
        with np.load(internal / "maps.npz") as archive:
            maps = dict(archive)
        with np.load(internal / "valid-pixels.npz") as archive:
            valid = archive["valid"].astype(bool)
        with np.load(internal / "cold.npz") as archive:
            cold_raw = archive["raw"]
        t = np.genfromtxt(internal / "samples.csv", delimiter=",", skip_header=1, usecols=1)
        frames = storage.open_frames(directory, summary)
        masks = {}
        for name, (x, y, w, h) in REGIONS.items():
            mask = np.zeros(valid.shape, dtype=bool)
            mask[y:y+h, x:x+w] = True
            masks[name] = mask & valid
        traces = {name: np.empty(len(t)) for name in masks}
        for start in range(0, len(t), 256):
            stop = min(len(t), start+256)
            chunk = frames[start:stop].astype(float)
            for name, mask in masks.items():
                traces[name][start:stop] = np.mean(chunk[:, mask]-cold_raw[mask], axis=1)
        del frames
        traces["led_minus_right"] = traces["led"]-traces["control_right"]
        traces["led_minus_below"] = traces["led"]-traces["control_below"]
        traces["led_minus_controls"] = traces["led"]-(traces["control_right"]+traces["control_below"])/2
        result, detrended = {}, {}
        for name, trace in traces.items():
            result[name], detrended[name] = fit_trace(t, trace)
            if name in masks:
                mask = masks[name]
                result[name].update(
                    medianPixelSnr=float(np.median(maps["snr"][mask])),
                    percentPixelsSnr3=float(100*np.mean(maps["snr"][mask] >= 3)),
                    meanColdADC=float(np.mean(maps["cold"][mask])),
                    meanDeltaADC=float(np.mean(maps["delta"][mask])))
        label = f'{trial["settings"]["voltage"]:+g} V'
        statistics.append(dict(label=label, directory=directory.name, regions=result,
                               timing=summary["timingQuality"], shutter=summary["postShutter"]))
        with (destination / (directory.name+"-traces.csv")).open("w", newline="") as f:
            writer = csv.writer(f)
            writer.writerow(["seconds"]+list(traces))
            writer.writerows(zip(t, *traces.values()))
        datasets.append(dict(maps=maps, valid=valid, t=t, detrended=detrended, label=label))
    positive, negative = datasets
    valid = positive["valid"] & negative["valid"]
    differences = {name: negative["maps"][name]-positive["maps"][name]
                   for name in ("cold", "delta", "amplitude", "inphase", "quadrature")}
    cold_offset = float(np.median(differences["cold"][valid]))
    differences["cold_offset_removed"] = differences["cold"]-cold_offset
    differences["complex_difference_magnitude"] = np.hypot(differences["inphase"], differences["quadrature"])
    np.savez_compressed(destination / "quantitative-differences.npz", valid=valid, **differences)
    cold_stats = {}
    for name, (x, y, w, h) in REGIONS.items():
        region = differences["cold_offset_removed"][y:y+h, x:x+w]
        cold_stats[name] = float(np.mean(region))
    figures = []
    cold_limits = np.percentile(np.concatenate([data["maps"]["cold"][valid] for data in datasets]), [1, 99])
    for data, prefix in zip(datasets, ("positive", "negative")):
        gray = np.uint8(np.clip((data["maps"]["cold"]-cold_limits[0]) /
                               (cold_limits[1]-cold_limits[0]), 0, 1)*255)
        image = cv2.cvtColor(gray, cv2.COLOR_GRAY2BGR)
        x, y, w, h = REGIONS["led"]
        cv2.rectangle(image, (x, y), (x+w-1, y+h-1), (0, 255, 255), 1)
        if not cv2.imwrite(str(destination / (prefix+"-cold.png")), image):
            raise OSError("Could not save common-scale cold image")
        figures.append(f'<figure><h3>{data["label"]}: cold image, common absolute ADC scale</h3>'
                       f'<img src="{prefix}-cold.png" width="768"><figcaption>LED core marked. '
                       f'Same limits {cold_limits[0]:.4g}..{cold_limits[1]:.4g} ADC in both images; '
                       'inter-run reference drift can dominate the brightness.</figcaption></figure>')
    for name, values in differences.items():
        limit = float(np.percentile(np.abs(values[valid]), 99))
        if name in ("amplitude", "inphase", "quadrature", "complex_difference_magnitude"):
            limit = .15
        image = signed_image(values, limit, valid)
        for region, (x, y, w, h) in REGIONS.items():
            cv2.rectangle(image, (x, y), (x+w-1, y+h-1), (0, 0, 0), 1)
            cv2.putText(image, region, (x, y-2), cv2.FONT_HERSHEY_SIMPLEX, .25, (0, 0, 0), 1)
        if not cv2.imwrite(str(destination / (name+".png")), image):
            raise OSError("Could not save difference image")
        figures.append(f'<figure><h3>{name}: negative minus positive</h3><img src="{name}.png" width="768">'
                       f'<figcaption>Blue negative, red positive; limits +/-{limit:.3g} ADC. '
                       'Quantitative arrays retain all values; display clips.</figcaption></figure>')
    # Unmasked phase is shown only as a diagnostic, alongside the SNR evidence.
    for data in datasets:
        phase = np.uint8(np.clip(np.nan_to_num(data["maps"]["phase"]+180)/360, 0, 1)*255)
        phase = cv2.applyColorMap(phase, cv2.COLORMAP_HSV)
        x, y, w, h = REGIONS["led"]
        cv2.rectangle(phase, (x, y), (x+w, y+h), (255, 255, 255), 1)
        name = ("positive" if data is positive else "negative")+"-unmasked-phase.png"
        if not cv2.imwrite(str(destination / name), phase):
            raise OSError("Could not save phase diagnostic")
        figures.append(f'<figure><h3>{data["label"]}: unmasked phase (diagnostic)</h3>'
                       f'<img src="{name}" width="768"><figcaption>Phase -180..180 degrees. '
                       'NO SNR masking: color alone is not evidence of a source.</figcaption></figure>')
    rows = []
    for result in statistics:
        for name, region in result["regions"].items():
            rows.append(f'<tr><td>{result["label"]}</td><td>{name}</td>'
                        f'<td>{region["amplitudeADC"]:.4g}</td><td>{region["sigmaADC"]:.3g}</td>'
                        f'<td>{region["blockSnr"]:.3g}</td><td>{region["conservativeBlockSnr"]:.3g}</td>'
                        f'<td>{region["phaseDegrees"]:.3g}</td></tr>')
    curves = []
    for data, color in zip(datasets, ("#2980ff", "#ff7040")):
        t, trace = data["t"], data["detrended"]["led_minus_controls"]
        bins = np.floor((t*.5 % 1)*25).astype(int)
        means = np.array([trace[bins == b].mean() for b in range(25)])
        points = " ".join(f"{40+b*24},{150-value*1500:.2f}" for b, value in enumerate(means))
        curves.append(f'<polyline points="{points}" fill="none" stroke="{color}"/>')
    plot = ('<h2>LED minus mean controls: detrended phase-folded traces</h2>'
            '<p>Blue +4.2 V, orange -4.2 V. X: one 2-second cycle; Y: +/-0.1 ADC '
            '(center zero). Plot clips outside this range; raw traces retained in CSV.</p>'
            '<svg viewBox="0 0 680 300"><path d="M40 150H650 M40 0V300" stroke="gray"/>'
            + "".join(curves) + '</svg>')
    report = dict(regions=REGIONS, coldGlobalMedianDifferenceADC=cold_offset,
                  coldDifferenceAfterGlobalOffsetRemoval=cold_stats, runs=statistics,
                  limitation="Exploratory scene-selected ROI; controls may have different emissivity. "
                  "Not temperature calibrated. Cold contrast is not proof of active heating. "
                  "Significant reference drift and serial timing errors remain.")
    (destination / "results.json").write_text(json.dumps(report, indent=2, allow_nan=False))
    (destination / "report.html").write_text(
        '<!doctype html><meta charset="utf-8"><title>Lower-left LED difference analysis</title>'
        '<style>body{font:16px system-ui;max-width:1000px;margin:2em auto;background:#101723;color:#eee}'
        'img,svg{max-width:100%;image-rendering:pixelated}td,th{padding:.4em;border:1px solid #567}'
        '.tables{break-before:page}</style><h1>Lower-left LED: saved-data difference analysis</h1>'
        '<p>Same sensor coordinates, no image registration or per-image normalization applied to subtraction. '
        'Negative-run minus positive-run quantitative arrays; a separate cold view removes only the global median offset. '
        'Cold images precede the associated powered run, so do not describe that run’s powered temperature.</p>'
        '<p><strong>The lower-left LED is visible in the cold/scene contrast. Its cold difference after '
        'global-offset removal is not a calibrated temperature change. The raw LED-minus-background '
        '0.5 Hz fits are below SNR 3 in both polarities, so these recordings do not independently resolve '
        'a second cycle-synchronous source or a meaningful LED phase. This does not establish absence of '
        'steady heating or a weaker source.</strong></p>'
        + "".join(figures) + plot
        + '<section class="tables"><h2>Raw frame harmonic fits: 0.5 Hz, DC + linear drift + sine/cosine</h2>'
        '<p>Fixed scene-selected LED core (x=50,y=116,w=22,h=22); wider ROI, left edge and nearby controls retained. '
        'Noise uses 20 whole-cycle-group jackknife fits. Background subtraction occurs before fitting; '
        'do not subtract amplitude magnitudes or average phase angles. Unresolved phase is not interpretable. '
        'Conservative SNR uses the largest quadrature covariance eigenvalue.</p>'
        '<table><tr><th>Run</th><th>ROI / difference</th><th>Amplitude ADC</th><th>sigma ADC</th>'
        '<th>Block SNR</th><th>Conservative SNR</th><th>Phase deg (unmasked)</th></tr>'
        + "".join(rows) + '</table><pre>'+html.escape(json.dumps(cold_stats, indent=2))
        + '</pre><p>'+html.escape(report["limitation"])+'</p></section>', encoding="utf-8")
    print(json.dumps(report, indent=2))
    print("REPORT", destination / "report.html")


if __name__ == "__main__":
    main()
