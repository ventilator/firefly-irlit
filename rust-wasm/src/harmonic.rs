//! Online 4-term harmonic + linear drift least-squares lock-in estimator and cold-reference accumulator.
//! Matches `analysis/harmonic_fit.py` and `web/lockin-math.js` to < 1e-6 relative tolerance.

use std::f64::consts::PI;

pub fn invert_4x4(matrix: &[f64; 16]) -> Result<[f64; 16], &'static str> {
    let mut a = *matrix;
    let mut inv = [0.0_f64; 16];
    inv[0] = 1.0;
    inv[5] = 1.0;
    inv[10] = 1.0;
    inv[15] = 1.0;

    for col in 0..4 {
        let mut pivot = col;
        let mut max_val = a[col * 4 + col].abs();
        for row in (col + 1)..4 {
            let v = a[row * 4 + col].abs();
            if v > max_val {
                max_val = v;
                pivot = row;
            }
        }
        if !(max_val > 1e-30) {
            return Err("Singular 4x4 Gram matrix.");
        }
        if pivot != col {
            for j in 0..4 {
                a.swap(col * 4 + j, pivot * 4 + j);
                inv.swap(col * 4 + j, pivot * 4 + j);
            }
        }
        let diag = a[col * 4 + col];
        for j in 0..4 {
            a[col * 4 + j] /= diag;
            inv[col * 4 + j] /= diag;
        }
        for row in 0..4 {
            if row == col {
                continue;
            }
            let factor = a[row * 4 + col];
            if factor == 0.0 {
                continue;
            }
            for j in 0..4 {
                a[row * 4 + j] -= factor * a[col * 4 + j];
                inv[row * 4 + j] -= factor * inv[col * 4 + j];
            }
        }
    }
    Ok(inv)
}

pub fn cond2_symmetric_4x4(gram: &[f64; 16]) -> f64 {
    let mut m = *gram;
    for _sweep in 0..32 {
        let mut p = 0usize;
        let mut q = 1usize;
        let mut max_off = 0.0_f64;
        for i in 0..4 {
            for j in (i + 1)..4 {
                let v = m[i * 4 + j].abs();
                if v > max_off {
                    max_off = v;
                    p = i;
                    q = j;
                }
            }
        }
        if max_off < 1e-15 {
            break;
        }
        let app = m[p * 4 + p];
        let aqq = m[q * 4 + q];
        let apq = m[p * 4 + q];
        let tau = (aqq - app) / (2.0 * apq);
        let t = if tau >= 0.0 {
            1.0 / (tau + (1.0 + tau * tau).sqrt())
        } else {
            -1.0 / (-tau + (1.0 + tau * tau).sqrt())
        };
        let c = 1.0 / (1.0 + t * t).sqrt();
        let s = t * c;
        for k in 0..4 {
            if k == p || k == q {
                continue;
            }
            let mkp = m[k * 4 + p];
            let mkq = m[k * 4 + q];
            let next_kp = c * mkp - s * mkq;
            let next_kq = s * mkp + c * mkq;
            m[k * 4 + p] = next_kp;
            m[p * 4 + k] = next_kp;
            m[k * 4 + q] = next_kq;
            m[q * 4 + k] = next_kq;
        }
        m[p * 4 + p] = c * c * app - 2.0 * s * c * apq + s * s * aqq;
        m[q * 4 + q] = s * s * app + 2.0 * s * c * apq + c * c * aqq;
        m[p * 4 + q] = 0.0;
        m[q * 4 + p] = 0.0;
    }
    let mut min_eig = f64::INFINITY;
    let mut max_eig = 0.0_f64;
    for i in 0..4 {
        let ev = m[i * 4 + i].abs();
        if ev < min_eig {
            min_eig = ev;
        }
        if ev > max_eig {
            max_eig = ev;
        }
    }
    if min_eig > 0.0 {
        max_eig / min_eig
    } else {
        f64::INFINITY
    }
}

pub struct ColdResult {
    pub cold: Vec<f32>,
    pub noise: Vec<f32>,
    pub frames: u32,
    pub cold_noise: f64,
    pub cold_drift: f64,
    pub duration: f64,
}

pub struct ColdAccumulator {
    pub width: usize,
    pub height: usize,
    sum: Vec<f64>,
    sum_sq: Vec<f64>,
    first: Vec<f32>,
    last: Vec<f32>,
    first_t: f64,
    last_t: f64,
    pub count: u32,
}

impl ColdAccumulator {
    pub fn new(width: usize, height: usize) -> Self {
        let n = width * height;
        Self {
            width,
            height,
            sum: vec![0.0; n],
            sum_sq: vec![0.0; n],
            first: Vec::new(),
            last: Vec::new(),
            first_t: 0.0,
            last_t: 0.0,
            count: 0,
        }
    }

    pub fn add_frame(&mut self, t_sec: f64, frame: &[f32]) -> u32 {
        let n = self.sum.len().min(frame.len());
        for i in 0..n {
            let v = frame[i] as f64;
            self.sum[i] += v;
            self.sum_sq[i] += v * v;
        }
        if self.count == 0 {
            self.first.clear();
            self.first.extend_from_slice(&frame[..n]);
            self.first_t = t_sec;
        }
        self.last.clear();
        self.last.extend_from_slice(&frame[..n]);
        self.last_t = t_sec;
        self.count += 1;
        self.count
    }

    pub fn finalize(&self) -> Result<ColdResult, &'static str> {
        if self.count < 2 {
            return Err("Insufficient frames for cold reference.");
        }
        let n = self.sum.len();
        let count_f = self.count as f64;
        let mut cold = vec![0.0_f32; n];
        let mut stds = vec![0.0_f32; n];
        let mut drift_sum = 0.0_f64;
        for i in 0..n {
            let mean = self.sum[i] / count_f;
            cold[i] = mean as f32;
            let variance = ((self.sum_sq[i] - count_f * mean * mean) / (count_f - 1.0)).max(0.0);
            stds[i] = variance.sqrt() as f32;
            drift_sum += (self.last[i] as f64) - (self.first[i] as f64);
        }
        let mut sorted_std: Vec<f64> = stds.iter().map(|&x| x as f64).collect();
        sorted_std.sort_by(|a, b| a.total_cmp(b));
        let cold_noise = sorted_std[sorted_std.len() >> 1];
        let duration = (self.last_t - self.first_t).max(0.04);
        let cold_drift = (drift_sum / (n as f64)) / duration;
        Ok(ColdResult {
            cold,
            noise: stds,
            frames: self.count,
            cold_noise,
            cold_drift,
            duration,
        })
    }
}

pub struct ComputedMaps {
    pub amplitude: Vec<f32>,
    pub phase: Vec<f32>,
    pub inphase: Vec<f32>,
    pub quadrature: Vec<f32>,
    pub noise: Vec<f32>,
    pub snr: Vec<f32>,
    pub drift: Vec<f32>,
    pub uncertainty: Vec<f32>,
}

pub struct HarmonicFit {
    pub width: usize,
    pub height: usize,
    pub size: usize,
    pub frequency: f64,
    pub duration: f64,
    pub gram: [f64; 16],
    xy0: Vec<f64>,
    xy1: Vec<f64>,
    xy2: Vec<f64>,
    xy3: Vec<f64>,
    yy: Vec<f64>,
    pub count: u32,
}

impl HarmonicFit {
    pub fn new(width: usize, height: usize, frequency: f64, duration: f64) -> Self {
        let size = width * height;
        Self {
            width,
            height,
            size,
            frequency,
            duration,
            gram: [0.0; 16],
            xy0: vec![0.0; size],
            xy1: vec![0.0; size],
            xy2: vec![0.0; size],
            xy3: vec![0.0; size],
            yy: vec![0.0; size],
            count: 0,
        }
    }

    #[inline]
    fn accumulate_row(&mut self, t: f64) -> [f64; 4] {
        if t > 2.0 * self.duration {
            let scale = self.duration / t;
            for j in 0..4 {
                self.gram[4 + j] *= scale;
            }
            for i in 0..4 {
                self.gram[i * 4 + 1] *= scale;
            }
            for v in &mut self.xy1 {
                *v *= scale;
            }
            self.duration = t;
        }
        let theta = 2.0 * PI * self.frequency * t;
        let r0 = 1.0;
        let r1 = t / self.duration;
        let (r2, r3) = theta.sin_cos();
        let row = [r0, r1, r2, r3];
        for i in 0..4 {
            for j in 0..4 {
                self.gram[i * 4 + j] += row[i] * row[j];
            }
        }
        row
    }

    pub fn add(&mut self, t: f64, image: &[f32]) -> Result<(), &'static str> {
        if image.len() != self.size {
            return Err("Frame length does not match HarmonicFit dimensions.");
        }
        let row = self.accumulate_row(t);
        let r1 = row[1];
        let r2 = row[2];
        let r3 = row[3];
        for p in 0..self.size {
            let v = image[p] as f64;
            self.xy0[p] += v;
            self.xy1[p] += r1 * v;
            self.xy2[p] += r2 * v;
            self.xy3[p] += r3 * v;
            self.yy[p] += v * v;
        }
        self.count += 1;
        Ok(())
    }

    /// Subtracts `cold_ref` from `raw_frame`, writes `last_delta`, and accumulates into the
    /// 4-term normal equations in a single memory pass.
    pub fn add_with_cold(
        &mut self,
        t: f64,
        raw_frame: &[f32],
        cold_ref: &[f32],
        last_delta: &mut [f32],
    ) -> Result<(), &'static str> {
        if raw_frame.len() < self.size || cold_ref.len() < self.size || last_delta.len() < self.size {
            return Err("Buffer length smaller than sensor dimensions.");
        }
        let row = self.accumulate_row(t);
        let r1 = row[1];
        let r2 = row[2];
        let r3 = row[3];
        for p in 0..self.size {
            let d32 = raw_frame[p] - cold_ref[p];
            last_delta[p] = d32;
            let v = d32 as f64;
            self.xy0[p] += v;
            self.xy1[p] += r1 * v;
            self.xy2[p] += r2 * v;
            self.xy3[p] += r3 * v;
            self.yy[p] += v * v;
        }
        self.count += 1;
        Ok(())
    }

    pub fn maps(&self) -> Result<ComputedMaps, &'static str> {
        if self.count <= 8 || cond2_symmetric_4x4(&self.gram) > 1e8 {
            return Err("Insufficient phase coverage for a stable harmonic fit.");
        }
        let inv = invert_4x4(&self.gram)?;
        let n = self.size;
        let dof = (self.count - 4) as f64;
        let duration = self.duration;

        let mut amplitude = vec![0.0_f32; n];
        let mut phase = vec![0.0_f32; n];
        let mut inphase = vec![0.0_f32; n];
        let mut quadrature = vec![0.0_f32; n];
        let mut noise = vec![0.0_f32; n];
        let mut snr = vec![0.0_f32; n];
        let mut drift = vec![0.0_f32; n];
        let mut uncertainty = vec![0.0_f32; n];

        let (i00, i01, i02, i03) = (inv[0], inv[1], inv[2], inv[3]);
        let (i10, i11, i12, i13) = (inv[4], inv[5], inv[6], inv[7]);
        let (i20, i21, i22, i23) = (inv[8], inv[9], inv[10], inv[11]);
        let (i30, i31, i32, i33) = (inv[12], inv[13], inv[14], inv[15]);
        let rad_to_deg = 180.0 / PI;

        for p in 0..n {
            let x0 = self.xy0[p];
            let x1 = self.xy1[p];
            let x2 = self.xy2[p];
            let x3 = self.xy3[p];

            let c0 = i00 * x0 + i01 * x1 + i02 * x2 + i03 * x3;
            let c1 = i10 * x0 + i11 * x1 + i12 * x2 + i13 * x3;
            let a = i20 * x0 + i21 * x1 + i22 * x2 + i23 * x3;
            let b = i30 * x0 + i31 * x1 + i32 * x2 + i33 * x3;

            let amp = a.hypot(b);
            let fitted_energy = c0 * x0 + c1 * x1 + a * x2 + b * x3;
            let residual = (self.yy[p] - fitted_energy).max(0.0);
            let variance = residual / dof;
            let amp_var = (a * a * i22 + b * b * i33 + 2.0 * a * b * i23) * variance
                / (amp * amp).max(1e-20);
            let unc = amp_var.max(0.0).sqrt();
            let s = amp / unc.max(1e-10);

            amplitude[p] = amp as f32;
            inphase[p] = a as f32;
            quadrature[p] = (-b) as f32;
            noise[p] = variance.sqrt() as f32;
            snr[p] = s as f32;
            drift[p] = (c1 / duration) as f32;
            uncertainty[p] = unc as f32;
            phase[p] = if s < 3.0 {
                f32::NAN
            } else {
                ((-b).atan2(a) * rad_to_deg) as f32
            };
        }

        Ok(ComputedMaps {
            amplitude,
            phase,
            inphase,
            quadrature,
            noise,
            snr,
            drift,
            uncertainty,
        })
    }
}
