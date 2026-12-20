"""Calibration math; never guesses gain or temperature references from a DUT."""

import numpy as np
from irpythermal import Camera

# Reference integration profiles. "fast" is the original behaviour; "lowNoise" values come from
# the closed-shutter/open-scene study (see info.html, "Reference integration").
REFERENCE_PROFILES = {
    "fast": dict(label="Fast", shutterFrames=25, shutterSettleSeconds=0.8, coldSeconds=1.0),
    "lowNoise": dict(label="Low noise", shutterFrames=100, shutterSettleSeconds=2.0, coldSeconds=4.0),
}


def reference_profile(name):
    if name not in REFERENCE_PROFILES:
        raise ValueError(f"quality must be one of {', '.join(REFERENCE_PROFILES)}.")
    return REFERENCE_PROFILES[name]


def reference_moments(images):
    """Streaming mean/noise/extremes so long reference stacks need no float64 copy."""
    count = 0
    half = len(images) // 2
    first = total = squares = first_half = low = high = None
    for image in images:
        pixels = np.asarray(image, dtype=np.float64)
        if first is None:
            first = pixels.copy()
            total, squares, first_half = (np.zeros_like(first) for _ in range(3))
            low, high = pixels.copy(), pixels.copy()
        offset = pixels - first
        total += offset
        squares += offset * offset
        np.minimum(low, pixels, out=low)
        np.maximum(high, pixels, out=high)
        if count < half:
            first_half += offset
        count += 1
    if count < 2:
        raise ValueError("At least two reference frames are required.")
    variance = np.maximum((squares - total * total / count) / (count - 1), 0)
    return dict(count=count, mean=first + total / count, noise=np.sqrt(variance), low=low, high=high,
                firstHalf=first + first_half / half,
                secondHalf=first + (total - first_half) / (count - half))


def bad_pixel_mask(m):
    median = np.median(m["noise"])
    noisy = m["noise"] > max(5 * median, 10)
    stuck = m["noise"] < 0.1 * median
    return noisy | stuck | (m["low"] <= 0) | (m["high"] >= 16383)


def shutter_statistics(images, moments=None):
    m = moments or reference_moments(images)
    median = float(np.median(m["noise"]))
    bad = bad_pixel_mask(m)
    return dict(frames=m["count"], medianNoiseADC=median,
                referenceNoiseADC=float(median / np.sqrt(m["count"])),
                splitHalfRmsADC=float(np.sqrt(np.mean((m["secondHalf"] - m["firstHalf"])**2))),
                badPixels=int(bad.sum()),
                expectedNoiseRatioTo3Frames=float(np.sqrt(3 / m["count"])))


def shutter_bad_pixels(images, moments=None):
    return bad_pixel_mask(moments or reference_moments(images))


def gain_calibration(low, high):
    dt = high["temperature"] - low["temperature"]
    if not np.isfinite(dt) or dt < 5:
        raise ValueError("High reference must be at least 5 C warmer than low reference.")
    signal = high["mean"] - low["mean"]
    uncertainty = np.hypot(low["noise"], high["noise"]) / 5
    median = float(np.median(signal))
    if median <= 10:
        raise ValueError("Reference response is too small or reversed; check reference temperatures.")
    valid = (signal > np.maximum(10 * uncertainty, 10)) & (signal > .5 * median) & (signal < 2 * median)
    if np.mean(valid) < .95:
        raise ValueError("More than 5% of pixels fail gain calibration; use stable uniform targets.")
    gain = np.ones_like(signal)
    np.divide(median, signal, out=gain, where=valid)
    return dict(gain=gain, valid=valid, low=low["mean"], high=high["mean"],
                lowNoise=low["noise"], highNoise=high["noise"],
                lowTemperature=low["temperature"], highTemperature=high["temperature"],
                validPercent=float(100 * np.mean(valid)), units="gain-normalized ADC")


def shutter_drift(before, after, before_noise, after_noise, valid=None):
    delta = np.asarray(after, dtype=float) - before
    if valid is not None:
        delta = delta[valid]
    if delta.size == 0:
        raise RuntimeError("No valid detector pixels for post-run shutter comparison.")
    common = float(np.mean(delta))
    pattern = delta - common
    rms = float(np.sqrt(np.mean(pattern**2)))
    noise = float(np.hypot(before_noise, after_noise))
    return dict(commonOffsetADC=common, patternRmsADC=rms,
                referenceNoiseADC=noise, significant=bool(rms > max(3 * noise, 1)),
                recommendation="Use new shutter for subsequent runs; original fit unchanged. "
                "Endpoint interpolation cannot establish nonlinear drift or separate shutter-temperature changes.")


def temperature_preview(payload, reference):
    """Reuse the legacy reverse-engineered normal-range LUT, explicitly unvalidated."""
    words = np.frombuffer(payload, dtype="<u2")
    if words.size != 256 * 196:
        raise RuntimeError("Missing camera metadata for experimental temperature preview.")
    camera = Camera.__new__(Camera)
    camera.width, camera.height = 256, 192
    camera.init_parameters()
    camera.fourLinePara = 256 * 192
    camera.userArea = camera.amountPixels + 127
    camera.frame_raw_u16 = words
    camera.camera_raw = True
    camera.userOffset = 0
    try:
        with np.errstate(divide="raise", invalid="raise", over="raise"):
            _, lut = camera.info()
        corrected = words[:256*192].reshape(192, 256).astype(float) - reference + reference.mean()
        if not np.isfinite(lut).all() or np.any((corrected < 0) | (corrected >= len(lut))):
            raise ValueError("Temperature LUT is invalid or sensor values are outside its range.")
        image = lut[corrected.astype(np.int32)]
        if np.any((image < -100) | (image > 1000)):
            raise ValueError("Temperature estimates are implausible.")
        return image
    except (ValueError, FloatingPointError, ZeroDivisionError, UnicodeDecodeError) as exc:
        raise RuntimeError(f"Experimental temperature conversion unavailable: {exc}") from exc
