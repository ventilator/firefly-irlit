"""Analyse closed-shutter and open-scene series: settling, pattern Allan deviation, reference aging.

Reads output/lockin-shutter-study-*/ (see shutter-study.py) and writes a compact JSON summary.
Pattern error = spatial RMS (after removing the common mode) of a window-mean image.
"""
import argparse
import json
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
MAX_PAIRS = 40


def valid_mask(frames):
    stride = max(1, len(frames) // 200)
    sample = np.asarray(frames[::stride], dtype=np.float64)
    noise = sample.std(axis=0, ddof=1)
    return ~((noise > max(5 * np.median(noise), 10)) | np.any((sample <= 0) | (sample >= 16383), axis=0))


def window_mean(frames, start, count, mask):
    total = np.zeros(int(mask.sum()))
    for begin in range(start, start + count, 256):
        end = min(begin + 256, start + count)
        total += np.asarray(frames[begin:end], dtype=np.float64)[:, mask].sum(axis=0)
    return total / count


def frame_noise(frames, mask, start):
    """Per-pixel white-noise sigma from successive differences (immune to slow drift)."""
    stop = min(len(frames), start + 600)
    block = np.asarray(frames[start:stop], dtype=np.float64)[:, mask]
    return float(np.median(np.sqrt(np.mean(np.diff(block, axis=0) ** 2, axis=0) / 2)))


def pattern_rms(image):
    return float(np.sqrt(np.mean((image - image.mean()) ** 2)))


def pattern_allan(frames, mask, start, sigma, rate, sizes):
    """sigma_p(N): pattern error of an N-frame mean, from adjacent non-overlapping window pairs."""
    points = []
    available = len(frames) - start
    for size in sizes:
        pairs = min(MAX_PAIRS, available // (2 * size))
        if pairs < 1:
            continue
        spread = np.linspace(0, available - 2 * size, pairs).astype(int)
        values = []
        for offset in spread:
            first = window_mean(frames, start + offset, size, mask)
            second = window_mean(frames, start + offset + size, size, mask)
            values.append(pattern_rms(first - second) ** 2 / 2)
        points.append(dict(frames=size, seconds=size / rate, pairs=int(pairs),
                           sigmaPattern=float(np.sqrt(np.mean(values))),
                           white=float(sigma / np.sqrt(size))))
    return points


def common_mode_allan(trace, rate, sizes):
    points = []
    for size in sizes:
        count = len(trace) // size
        if count < 3:
            continue
        means = trace[:count * size].reshape(count, size).mean(axis=1)
        points.append(dict(frames=size, seconds=size / rate,
                           deviation=float(np.sqrt(np.mean(np.diff(means) ** 2) / 2))))
    return points


def settling(frames, seconds, mask, sigma):
    """Pattern and common-mode distance of 1 s windows from the late-series mean."""
    rate = len(frames) / seconds[-1]
    late_start = len(frames) // 2
    late = window_mean(frames, late_start, len(frames) - late_start, mask)
    late_count = len(frames) - late_start
    step = max(1, int(round(rate)))
    curve = []
    for begin in range(0, late_start - step, step):
        image = window_mean(frames, begin, step, mask)
        difference = image - late
        pattern = max(pattern_rms(difference) ** 2 - sigma ** 2 / step - sigma ** 2 / late_count, 0) ** .5
        curve.append(dict(seconds=float(seconds[begin]), pattern=float(pattern),
                          common=float(difference.mean())))
    return curve


def aging(frames, mask, start, sigma, rate, reference_frames, test_frames):
    """Pattern change between the first reference window and later windows (reference age)."""
    reference = window_mean(frames, start, reference_frames, mask)
    curve = []
    begin = start + reference_frames
    while begin + test_frames <= len(frames):
        test = window_mean(frames, begin, test_frames, mask)
        excess = pattern_rms(test - reference) ** 2 - sigma ** 2 * (1 / reference_frames + 1 / test_frames)
        curve.append(dict(ageSeconds=(begin + test_frames / 2 - start - reference_frames / 2) / rate,
                          pattern=float(max(excess, 0) ** .5)))
        begin += test_frames * 2
    return curve


def sizes_for(count):
    sizes, size = [], 1
    while size <= count // 2:
        sizes.append(size)
        size = int(round(size * 1.6)) if size >= 4 else size + 1
    return sorted(set(sizes))


def analyse_series(path, seconds_path, settle_frames, label):
    frames = np.load(path, mmap_mode="r")
    seconds = np.load(seconds_path)
    rate = (len(frames) - 1) / (seconds[-1] - seconds[0])
    mask = valid_mask(frames)
    start = min(settle_frames, len(frames) // 4)
    sigma = frame_noise(frames, mask, start)
    sizes = sizes_for(len(frames) - start)
    trace = np.asarray(frames, dtype=np.float64)[:, mask].mean(axis=1) if len(frames) < 1500 else \
        np.concatenate([np.asarray(frames[i:i + 500], dtype=np.float64)[:, mask].mean(axis=1)
                        for i in range(0, len(frames), 500)])
    result = dict(label=label, frames=len(frames), rate=float(rate), frameSigmaADC=sigma,
                  validPixels=int(mask.sum()),
                  pattern=pattern_allan(frames, mask, start, sigma, rate, sizes),
                  commonMode=common_mode_allan(trace[start:], rate, sizes))
    if "shutter" in label:
        result["settling"] = settling(frames, seconds, mask, sigma_late(frames, mask))
        result["aging"] = aging(frames, mask, start, sigma, rate, min(250, len(frames) // 6),
                                min(125, len(frames) // 12))
        result["commonModeTrace"] = [[float(seconds[i]), float(trace[i:i + 25].mean())]
                                     for i in range(0, len(trace) - 25, 25)]
    else:
        result["aging"] = aging(frames, mask, 0, sigma, rate, min(250, len(frames) // 6),
                                min(125, len(frames) // 12))
    return result


def sigma_late(frames, mask):
    return frame_noise(frames, mask, len(frames) // 2)


def optimum(points, tolerance=1.1):
    best = min(points, key=lambda p: p["sigmaPattern"])
    knee = next(p for p in points if p["sigmaPattern"] <= best["sigmaPattern"] * tolerance)
    return dict(best=best, knee=knee)


def analyse(study, settle_seconds):
    progress = json.loads((study / "progress.json").read_text(encoding="utf-8"))
    rounds = []
    for entry in progress["rounds"]:
        index = entry["round"]
        shutter = analyse_series(study / f"shutter-{index}.npy", study / f"shutter-{index}-seconds.npy",
                                 int(settle_seconds * 25), f"shutter round {index}")
        scene = analyse_series(study / f"scene-{index}.npy", study / f"scene-{index}-seconds.npy",
                               0, f"scene round {index}")
        rounds.append(dict(round=index, startedMinutes=entry["startedMinutes"],
                           shutter=shutter, scene=scene,
                           shutterOptimum=optimum(shutter["pattern"]), sceneOptimum=optimum(scene["pattern"])))
    return dict(settleSecondsUsed=settle_seconds, rounds=rounds)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("study", type=Path)
    parser.add_argument("--settle-seconds", type=float, default=5)
    parser.add_argument("--output", type=Path)
    arguments = parser.parse_args()
    result = analyse(arguments.study, arguments.settle_seconds)
    target = arguments.output or arguments.study / "analysis.json"
    target.write_text(json.dumps(result, separators=(",", ":")), encoding="utf-8")
    for r in result["rounds"]:
        print(f"round {r['round']}: shutter best {r['shutterOptimum']['best']['seconds']:.1f}s "
              f"({r['shutterOptimum']['best']['sigmaPattern']:.3f} ADC), knee {r['shutterOptimum']['knee']['seconds']:.1f}s; "
              f"scene best {r['sceneOptimum']['best']['seconds']:.1f}s "
              f"({r['sceneOptimum']['best']['sigmaPattern']:.3f} ADC), knee {r['sceneOptimum']['knee']['seconds']:.1f}s")
    print("Wrote", target)


if __name__ == "__main__":
    main()
