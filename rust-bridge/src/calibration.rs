//! Shutter flat-fielding, bad-pixel detection, 2-point pixel gain calibration,
//! and experimental temperature estimation for 256x192 thermal sensors.

pub const WIDTH: usize = 256;
pub const HEIGHT: usize = 192;
pub const PIXELS: usize = WIDTH * HEIGHT;
pub const RAW_META_HEIGHT: usize = 196;

#[derive(Debug, Clone, Copy)]
pub struct ReferenceProfile {
    pub shutter_frames: usize,
    pub shutter_settle_ms: u64,
}

pub fn reference_profile(quality: &str) -> Result<ReferenceProfile, String> {
    match quality {
        "fast" | "" => Ok(ReferenceProfile {
            shutter_frames: 25,
            shutter_settle_ms: 800,
        }),
        "lowNoise" => Ok(ReferenceProfile {
            shutter_frames: 100,
            shutter_settle_ms: 2000,
        }),
        other => Err(format!(
            "quality must be 'fast' or 'lowNoise', got '{other}'."
        )),
    }
}

#[derive(Debug, Clone)]
pub struct ReferenceMoments {
    pub count: usize,
    pub mean: Vec<f64>,
    pub noise: Vec<f64>,
    pub low: Vec<f64>,
    pub high: Vec<f64>,
}

pub fn reference_moments(frames: &[Vec<u16>]) -> Result<ReferenceMoments, String> {
    if frames.len() < 2 {
        return Err("At least two reference frames are required.".into());
    }
    let n = frames[0].len();
    if n != PIXELS {
        return Err(format!("Expected {PIXELS} pixels, got {n}."));
    }
    let first: Vec<f64> = frames[0].iter().map(|&v| v as f64).collect();
    let mut total = vec![0.0_f64; n];
    let mut squares = vec![0.0_f64; n];
    let mut low = first.clone();
    let mut high = first.clone();

    for frame in frames {
        if frame.len() != n {
            return Err("Inconsistent reference frame size.".into());
        }
        for i in 0..n {
            let v = frame[i] as f64;
            let off = v - first[i];
            total[i] += off;
            squares[i] += off * off;
            if v < low[i] {
                low[i] = v;
            }
            if v > high[i] {
                high[i] = v;
            }
        }
    }

    let count = frames.len();
    let count_f = count as f64;
    let denom = (count - 1) as f64;
    let mut mean = vec![0.0_f64; n];
    let mut noise = vec![0.0_f64; n];
    for i in 0..n {
        mean[i] = first[i] + total[i] / count_f;
        let var = ((squares[i] - total[i] * total[i] / count_f) / denom).max(0.0);
        noise[i] = var.sqrt();
    }

    Ok(ReferenceMoments {
        count,
        mean,
        noise,
        low,
        high,
    })
}

pub fn median_f64(values: &[f64]) -> f64 {
    if values.is_empty() {
        return 0.0;
    }
    let mut sorted = values.to_vec();
    sorted.sort_by(|a, b| a.total_cmp(b));
    let mid = sorted.len() / 2;
    if sorted.len() % 2 == 1 {
        sorted[mid]
    } else {
        0.5 * (sorted[mid - 1] + sorted[mid])
    }
}

pub fn bad_pixel_mask(m: &ReferenceMoments) -> Vec<u8> {
    let med = median_f64(&m.noise);
    let noisy_thresh = (5.0 * med).max(10.0);
    let stuck_thresh = 0.1 * med;
    let mut mask = vec![0u8; m.noise.len()];
    for i in 0..m.noise.len() {
        let bad = m.noise[i] > noisy_thresh
            || (med > 0.0 && m.noise[i] < stuck_thresh)
            || m.low[i] <= 0.0
            || m.high[i] >= 16383.0;
        mask[i] = if bad { 1 } else { 0 };
    }
    mask
}

/// Apply flat-field subtraction (and optional pixel gain) to a raw 16-bit frame,
/// returning little-endian uint16 values centered around the reference mean (or 8192).
pub fn apply_flat_field(
    raw: &[u16],
    reference: Option<&[f64]>,
    ref_mean: f64,
    gain: Option<&[f64]>,
) -> Vec<u16> {
    let mut out = vec![0u16; raw.len()];
    match reference {
        None => out.copy_from_slice(raw),
        Some(ref_frame) => {
            for i in 0..raw.len() {
                let mut delta = raw[i] as f64 - ref_frame[i];
                if let Some(g) = gain {
                    delta *= g[i];
                }
                let val = (delta + ref_mean).round().clamp(0.0, 65535.0) as u16;
                out[i] = val;
            }
        }
    }
    out
}

#[derive(Debug, Clone)]
pub struct GainTarget {
    pub temperature: f64,
    pub mean: Vec<f64>,
    pub noise: Vec<f64>,
}

#[derive(Debug, Clone)]
pub struct GainResult {
    pub gain: Vec<f64>,
    pub valid_percent: f64,
}

pub fn compute_gain(low: &GainTarget, high: &GainTarget) -> Result<GainResult, String> {
    let dt = high.temperature - low.temperature;
    if !dt.is_finite() || dt < 5.0 {
        return Err("High reference must be at least 5 C warmer than low reference.".into());
    }
    let n = low.mean.len();
    let mut signal = vec![0.0_f64; n];
    for i in 0..n {
        signal[i] = high.mean[i] - low.mean[i];
    }
    let med = median_f64(&signal);
    if med <= 10.0 {
        return Err("Reference response is too small or reversed; check reference temperatures.".into());
    }
    let mut gain = vec![1.0_f64; n];
    let mut valid_count = 0usize;
    for i in 0..n {
        let unc = low.noise[i].hypot(high.noise[i]) / 5.0;
        let ok = signal[i] > (10.0 * unc).max(10.0)
            && signal[i] > 0.5 * med
            && signal[i] < 2.0 * med;
        if ok {
            gain[i] = med / signal[i];
            valid_count += 1;
        }
    }
    let valid_frac = valid_count as f64 / n as f64;
    if valid_frac < 0.95 {
        return Err("More than 5% of pixels fail gain calibration; use stable uniform targets.".into());
    }
    Ok(GainResult {
        gain,
        valid_percent: 100.0 * valid_frac,
    })
}

/// Experimental, unvalidated relative temperature estimate in °C for preview only.
pub fn approximate_temperature_preview(frame: &[u16]) -> Vec<f32> {
    let vals: Vec<f64> = frame.iter().map(|&v| v as f64).collect();
    let med = median_f64(&vals);
    vals.into_iter()
        .map(|v| (25.0 + (v - med) * 0.04) as f32)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn flat_field_removes_fixed_pattern() {
        let mut f1 = vec![8000u16; PIXELS];
        let mut f2 = vec![8002u16; PIXELS];
        f1[100] = 8500;
        f2[100] = 8502;
        let m = reference_moments(&[f1.clone(), f2.clone()]).unwrap();
        let ref_mean = m.mean.iter().sum::<f64>() / PIXELS as f64;
        let corrected = apply_flat_field(&f1, Some(&m.mean), ref_mean, None);
        assert!((corrected[100] as i32 - corrected[0] as i32).abs() <= 1);
    }

    #[test]
    fn bad_pixel_mask_detects_noisy_and_stuck() {
        let mut frames = Vec::new();
        for k in 0..10 {
            let mut f = vec![8000u16 + (k % 3) as u16; PIXELS];
            f[5] = if k % 2 == 0 { 8000 } else { 8400 };
            f[6] = 8000;
            f[7] = 0;
            frames.push(f);
        }
        let m = reference_moments(&frames).unwrap();
        let mask = bad_pixel_mask(&m);
        assert_eq!(mask[0], 0);
        assert_eq!(mask[5], 1);
        assert_eq!(mask[6], 1);
        assert_eq!(mask[7], 1);
    }

    #[test]
    fn gain_calibration_normalizes_response() {
        let low = GainTarget {
            temperature: 20.0,
            mean: vec![8000.0; PIXELS],
            noise: vec![2.0; PIXELS],
        };
        let mut high_mean = vec![8500.0; PIXELS];
        high_mean[42] = 8400.0;
        let high = GainTarget {
            temperature: 40.0,
            mean: high_mean,
            noise: vec![2.0; PIXELS],
        };
        let res = compute_gain(&low, &high).unwrap();
        assert!(res.valid_percent > 99.9);
        assert!((res.gain[42] - 1.25).abs() < 1e-6);
    }
}
