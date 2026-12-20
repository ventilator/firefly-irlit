//! Connected-component hotspot extraction, map summary statistics, and excitation timing quality.
//! Matches `analysis/hotspots.py`, `analysis/timing.py`, and `web/lockin-math.js`.

use std::f64::consts::PI;

#[derive(Clone, Debug)]
pub struct Hotspot {
    pub x: usize,
    pub y: usize,
    pub w: usize,
    pub h: usize,
    pub pixels: usize,
    pub amplitude: f64,
    pub phase: f64,
    pub peak: f64,
    pub snr: f64,
}

#[derive(Clone, Debug)]
pub struct MapSummary {
    pub has_peak: bool,
    pub peak_amplitude: f64,
    pub peak_x: usize,
    pub peak_y: usize,
    pub has_peak_phase: bool,
    pub peak_phase: f64,
    pub median_noise: f64,
    pub median_uncertainty: f64,
    pub median_drift: f64,
    pub valid_phase_percent: f64,
    pub hotspots: Vec<Hotspot>,
}

#[derive(Clone, Debug)]
pub struct TimingSummary {
    pub max_readback_bracket_seconds: f64,
    pub serial_relative_phase_bound_degrees: f64,
    pub max_schedule_error_degrees: f64,
    pub nominal_frames_per_cycle: f64,
    pub exploratory: bool,
}

pub fn median_finite(values: &[f32]) -> f64 {
    let mut finite: Vec<f64> = Vec::with_capacity(values.len());
    for &v in values {
        if v.is_finite() {
            finite.push(v as f64);
        }
    }
    if finite.is_empty() {
        return f64::NAN;
    }
    finite.sort_by(|a, b| a.total_cmp(b));
    let mid = finite.len() >> 1;
    if finite.len() & 1 == 1 {
        finite[mid]
    } else {
        0.5 * (finite[mid - 1] + finite[mid])
    }
}

#[inline]
fn reflect_101(idx: isize, limit: usize) -> usize {
    if idx < 0 {
        ((-idx) as usize).min(limit.saturating_sub(1))
    } else if (idx as usize) >= limit {
        (2 * limit as isize - 2 - idx).max(0) as usize
    } else {
        idx as usize
    }
}

pub fn gaussian_blur_3x3(src: &[f32], width: usize, height: usize) -> Vec<f32> {
    let size = width * height;
    let mut horiz = vec![0.0_f32; size];
    let mut dst = vec![0.0_f32; size];
    if width == 0 || height == 0 || src.len() < size {
        return dst;
    }

    for y in 0..height {
        let row = y * width;
        for x in 0..width {
            let xm = reflect_101(x as isize - 1, width);
            let xp = reflect_101(x as isize + 1, width);
            let l = src[row + xm];
            let c = src[row + x];
            let r = src[row + xp];
            horiz[row + x] = 0.25 * l + 0.5 * c + 0.25 * r;
        }
    }
    for y in 0..height {
        let ym = reflect_101(y as isize - 1, height) * width;
        let yc = y * width;
        let yp = reflect_101(y as isize + 1, height) * width;
        for x in 0..width {
            dst[yc + x] = 0.25 * horiz[ym + x] + 0.5 * horiz[yc + x] + 0.25 * horiz[yp + x];
        }
    }
    dst
}

pub fn find_hotspots(
    amplitude: &[f32],
    snr: &[f32],
    inphase: &[f32],
    quadrature: &[f32],
    width: usize,
    height: usize,
) -> Vec<Hotspot> {
    let size = width * height;
    if size == 0
        || amplitude.len() < size
        || snr.len() < size
        || inphase.len() < size
        || quadrature.len() < size
    {
        return Vec::new();
    }

    let clean_amp: Vec<f32> = amplitude[..size]
        .iter()
        .map(|&v| if v.is_finite() { v } else { 0.0 })
        .collect();
    let smooth = gaussian_blur_3x3(&clean_amp, width, height);
    let med = median_finite(&smooth);
    if !med.is_finite() {
        return Vec::new();
    }

    let mut abs_dev = vec![0.0_f32; size];
    let mut max_smooth = f64::NEG_INFINITY;
    for i in 0..size {
        let v = smooth[i] as f64;
        abs_dev[i] = (v - med).abs() as f32;
        if v > max_smooth {
            max_smooth = v;
        }
    }
    let mad = median_finite(&abs_dev);
    let threshold = (med + 6.0 * mad).max(max_smooth * 0.2);

    let mut mask = vec![0u8; size];
    for i in 0..size {
        if amplitude[i].is_finite() && (smooth[i] as f64) > threshold && snr[i] >= 5.0 {
            mask[i] = 1;
        }
    }

    let mut visited = vec![0u8; size];
    let mut queue = vec![0usize; size];
    let mut regions = Vec::new();

    for start in 0..size {
        if mask[start] == 0 || visited[start] != 0 {
            continue;
        }
        let mut head = 0usize;
        let mut tail = 0usize;
        queue[tail] = start;
        tail += 1;
        visited[start] = 1;

        let mut min_x = width;
        let mut max_x = 0usize;
        let mut min_y = height;
        let mut max_y = 0usize;
        let mut sum_a = 0.0_f64;
        let mut sum_q = 0.0_f64;
        let mut peak = f64::NEG_INFINITY;
        let mut snr_vals = Vec::new();

        while head < tail {
            let idx = queue[head];
            head += 1;
            let x = idx % width;
            let y = idx / width;
            if x < min_x {
                min_x = x;
            }
            if x > max_x {
                max_x = x;
            }
            if y < min_y {
                min_y = y;
            }
            if y > max_y {
                max_y = y;
            }
            sum_a += inphase[idx] as f64;
            sum_q += quadrature[idx] as f64;
            let amp_v = amplitude[idx] as f64;
            if amp_v > peak {
                peak = amp_v;
            }
            snr_vals.push(snr[idx]);

            for dy in -1isize..=1 {
                let ny = y as isize + dy;
                if ny < 0 || ny >= height as isize {
                    continue;
                }
                for dx in -1isize..=1 {
                    if dx == 0 && dy == 0 {
                        continue;
                    }
                    let nx = x as isize + dx;
                    if nx < 0 || nx >= width as isize {
                        continue;
                    }
                    let n_idx = (ny as usize) * width + (nx as usize);
                    if mask[n_idx] != 0 && visited[n_idx] == 0 {
                        visited[n_idx] = 1;
                        queue[tail] = n_idx;
                        tail += 1;
                    }
                }
            }
        }

        let area = tail;
        if area < 4 {
            continue;
        }
        let mean_a = sum_a / (area as f64);
        let mean_q = sum_q / (area as f64);
        let x0 = min_x.saturating_sub(4);
        let y0 = min_y.saturating_sub(4);
        let x1 = (max_x + 1 + 4).min(width);
        let y1 = (max_y + 1 + 4).min(height);
        regions.push(Hotspot {
            x: x0,
            y: y0,
            w: x1 - x0,
            h: y1 - y0,
            pixels: area,
            amplitude: mean_a.hypot(mean_q),
            phase: mean_q.atan2(mean_a) * (180.0 / PI),
            peak,
            snr: median_finite(&snr_vals),
        });
    }

    regions.sort_by(|a, b| b.amplitude.total_cmp(&a.amplitude));
    regions.truncate(5);
    regions
}

pub fn summarize_maps(
    amplitude: &[f32],
    phase: &[f32],
    inphase: &[f32],
    quadrature: &[f32],
    noise: &[f32],
    snr: &[f32],
    drift: &[f32],
    uncertainty: Option<&[f32]>,
    width: usize,
    height: usize,
) -> MapSummary {
    let size = width * height;
    let mut peak_idx: Option<usize> = None;
    let mut peak_amp = f64::NEG_INFINITY;
    let mut valid_amplitude = 0usize;
    let mut valid_phase = 0usize;

    for i in 0..size.min(amplitude.len()) {
        let a = amplitude[i];
        if !a.is_finite() {
            continue;
        }
        valid_amplitude += 1;
        let af = a as f64;
        if af > peak_amp {
            peak_amp = af;
            peak_idx = Some(i);
        }
        if i < phase.len() && phase[i].is_finite() {
            valid_phase += 1;
        }
    }

    let (has_peak, peak_x, peak_y, has_peak_phase, peak_phase) = match peak_idx {
        Some(idx) => {
            let px = idx % width;
            let py = idx / width;
            let pv = phase.get(idx).copied().unwrap_or(f32::NAN);
            (true, px, py, pv.is_finite(), pv as f64)
        }
        None => (false, 0, 0, false, f64::NAN),
    };

    let med_noise = median_finite(&noise[..size.min(noise.len())]);
    let med_drift = median_finite(&drift[..size.min(drift.len())]);
    let med_unc = match uncertainty {
        Some(u) if !u.is_empty() => median_finite(&u[..size.min(u.len())]),
        _ => f64::NAN,
    };

    let valid_phase_percent = if valid_amplitude > 0 {
        100.0 * (valid_phase as f64) / (valid_amplitude as f64)
    } else {
        0.0
    };

    let hotspots = find_hotspots(amplitude, snr, inphase, quadrature, width, height);

    MapSummary {
        has_peak,
        peak_amplitude: if has_peak { peak_amp } else { f64::NAN },
        peak_x,
        peak_y,
        has_peak_phase,
        peak_phase,
        median_noise: med_noise,
        median_uncertainty: med_unc,
        median_drift: med_drift,
        valid_phase_percent,
        hotspots,
    }
}

pub fn timing_quality(frequency: f64, brackets: &[f64], jitters: &[f64]) -> Option<TimingSummary> {
    let n = brackets.len().min(jitters.len());
    if n == 0 {
        return None;
    }
    let mut bracket = 0.0_f64;
    let mut jitter = 0.0_f64;
    for i in 0..n {
        if brackets[i] > bracket {
            bracket = brackets[i];
        }
        let aj = jitters[i].abs();
        if aj > jitter {
            jitter = aj;
        }
    }
    let origin = brackets[0];
    let serial_degrees = 360.0 * frequency * (bracket + origin) / 2.0;
    let schedule_degrees = 360.0 * frequency * jitter;
    let nominal_frames_per_cycle = 25.0 / frequency;
    Some(TimingSummary {
        max_readback_bracket_seconds: bracket,
        serial_relative_phase_bound_degrees: serial_degrees,
        max_schedule_error_degrees: schedule_degrees,
        nominal_frames_per_cycle,
        exploratory: (serial_degrees + schedule_degrees > 5.0) || (nominal_frames_per_cycle < 10.0),
    })
}
