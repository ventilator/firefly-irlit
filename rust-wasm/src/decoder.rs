//! Sensor frame decoding (16-bit YUV, 8-bit YUV, 8-bit RGBA/BGRA WebKit canvas),
//! flat-fielding, 19-comparison 3x3 median filter, chroma high-byte unwrapping,
//! and boxcar / exponential frame integrators.

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum YuvFormat {
    Nv12 = 0,
    I420 = 1,
    I422 = 2,
    I444 = 3,
}

impl YuvFormat {
    pub fn from_code(code: u32) -> Result<Self, &'static str> {
        match code {
            0 => Ok(Self::Nv12),
            1 => Ok(Self::I420),
            2 => Ok(Self::I422),
            3 => Ok(Self::I444),
            _ => Err("Unsupported YUV format code."),
        }
    }
}

pub fn decode_webcam_yuv16(
    bytes: &[u8],
    y_offset: usize,
    y_stride: usize,
    u_offset: usize,
    u_stride: usize,
    v_offset: usize,
    v_stride: usize,
    format: YuvFormat,
    width: usize,
    height: usize,
    out: &mut [f32],
) -> Result<(), &'static str> {
    if out.len() < width * height {
        return Err("Output buffer too small.");
    }
    let v_sub = match format {
        YuvFormat::Nv12 | YuvFormat::I420 => 2,
        YuvFormat::I422 | YuvFormat::I444 => 1,
    };
    for y in 0..height {
        let cy = y / v_sub;
        let row_y_base = y_offset + y * y_stride;
        for x in 0..width {
            let high_offset = match format {
                YuvFormat::Nv12 => u_offset + cy * u_stride + x,
                YuvFormat::I420 | YuvFormat::I422 => {
                    let cx = x / 2;
                    if (x & 1) == 0 {
                        u_offset + cy * u_stride + cx
                    } else {
                        v_offset + cy * v_stride + cx
                    }
                }
                YuvFormat::I444 => {
                    if (x & 1) == 0 {
                        u_offset + cy * u_stride + x
                    } else {
                        v_offset + cy * v_stride + x
                    }
                }
            };
            let low_offset = row_y_base + x;
            if high_offset >= bytes.len() || low_offset >= bytes.len() {
                return Err("Truncated webcam frame.");
            }
            out[y * width + x] = (bytes[low_offset] as u32 + 256 * (bytes[high_offset] as u32)) as f32;
        }
    }
    Ok(())
}

pub fn decode_y_plane_8bit(
    bytes: &[u8],
    y_offset: usize,
    y_stride: usize,
    width: usize,
    height: usize,
    out: &mut [f32],
) -> Result<(), &'static str> {
    if out.len() < width * height {
        return Err("Output buffer too small.");
    }
    if height > 0 && y_offset + (height - 1) * y_stride + width > bytes.len() {
        return Err("Truncated webcam frame.");
    }
    for row in 0..height {
        let base = y_offset + row * y_stride;
        let dst_row = row * width;
        for col in 0..width {
            out[dst_row + col] = bytes[base + col] as f32;
        }
    }
    Ok(())
}

/// Decodes RGBA/RGBX (`bgr = false`) or BGRA/BGRX (`bgr = true`) 8-bit frames into BT.601 luminance.
/// Used on iOS/iPadOS WebKit where `getUserMedia` frames are extracted via `<canvas>` `getImageData`
/// or `VideoFrame` `BGRA`/`RGBA`.
pub fn decode_luminance_8bit(
    bytes: &[u8],
    stride: usize,
    bgr: bool,
    width: usize,
    height: usize,
    out: &mut [f32],
) -> Result<(), &'static str> {
    if out.len() < width * height {
        return Err("Output buffer too small.");
    }
    if stride < width * 4 || (height > 0 && (height - 1) * stride + width * 4 > bytes.len()) {
        return Err("Truncated RGB webcam frame.");
    }
    let (r_off, b_off) = if bgr { (2, 0) } else { (0, 2) };
    for row in 0..height {
        let row_offset = row * stride;
        let dst_row = row * width;
        for col in 0..width {
            let px = row_offset + col * 4;
            let r = bytes[px + r_off] as f64;
            let g = bytes[px + 1] as f64;
            let b = bytes[px + b_off] as f64;
            out[dst_row + col] = (0.299 * r + 0.587 * g + 0.114 * b) as f32;
        }
    }
    Ok(())
}

pub fn flat_field(frame: &[f32], reference: &[f32], out: &mut [f32]) -> Result<(), &'static str> {
    let n = frame.len();
    if n == 0 || reference.len() != n || out.len() < n {
        return Err("Flat-field reference dimensions do not match the sensor.");
    }
    let sum: f64 = reference.iter().map(|&v| v as f64).sum();
    let mean = sum / (n as f64);
    for i in 0..n {
        out[i] = ((frame[i] as f64) - (reference[i] as f64) + mean) as f32;
    }
    Ok(())
}

#[inline]
fn swap_if_gt(a: &mut f32, b: &mut f32) {
    if *a > *b {
        core::mem::swap(a, b);
    }
}

/// 3x3 median filter using the exact 19-comparison selection network for interior pixels
/// and exact sorted median on the 1-pixel border, matching `web/decoder.js`.
pub fn median_filter_3x3(frame: &[f32], width: usize, height: usize, out: &mut [f32]) {
    let n = width * height;
    if frame.len() < n || out.len() < n || width == 0 || height == 0 {
        return;
    }
    out[..n].copy_from_slice(&frame[..n]);

    if width >= 3 && height >= 3 {
        for y in 1..(height - 1) {
            let row = (y - 1) * width;
            for x in 1..(width - 1) {
                let a = row + x - 1;
                let b = a + width;
                let c = b + width;
                let (mut p0, mut p1, mut p2) = (frame[a], frame[a + 1], frame[a + 2]);
                let (mut p3, mut p4, mut p5) = (frame[b], frame[b + 1], frame[b + 2]);
                let (mut p6, mut p7, mut p8) = (frame[c], frame[c + 1], frame[c + 2]);

                swap_if_gt(&mut p1, &mut p2);
                swap_if_gt(&mut p4, &mut p5);
                swap_if_gt(&mut p7, &mut p8);
                swap_if_gt(&mut p0, &mut p1);
                swap_if_gt(&mut p3, &mut p4);
                swap_if_gt(&mut p6, &mut p7);
                swap_if_gt(&mut p1, &mut p2);
                swap_if_gt(&mut p4, &mut p5);
                swap_if_gt(&mut p7, &mut p8);
                if p0 > p3 {
                    p3 = p0;
                }
                if p5 > p8 {
                    p5 = p8;
                }
                swap_if_gt(&mut p4, &mut p7);
                if p3 > p6 {
                    p6 = p3;
                }
                if p1 > p4 {
                    p4 = p1;
                }
                if p2 > p5 {
                    p2 = p5;
                }
                if p4 > p7 {
                    p4 = p7;
                }
                swap_if_gt(&mut p4, &mut p2);
                if p6 > p4 {
                    p4 = p6;
                }
                if p4 > p2 {
                    p4 = p2;
                }
                out[b + 1] = p4;
            }
        }
    }

    let mut neighbors = [0.0_f32; 9];
    let mut filter_border = |x: usize, y: usize| {
        let mut count = 0usize;
        let y0 = y.saturating_sub(1);
        let y1 = (y + 1).min(height - 1);
        let x0 = x.saturating_sub(1);
        let x1 = (x + 1).min(width - 1);
        for ny in y0..=y1 {
            for nx in x0..=x1 {
                neighbors[count] = frame[ny * width + nx];
                count += 1;
            }
        }
        neighbors[..count].sort_by(|a, b| a.total_cmp(b));
        let mid = count >> 1;
        out[y * width + x] = if count % 2 == 1 {
            neighbors[mid]
        } else {
            0.5 * (neighbors[mid - 1] + neighbors[mid])
        };
    };

    for x in 0..width {
        filter_border(x, 0);
        if height > 1 {
            filter_border(x, height - 1);
        }
    }
    if height > 2 {
        for y in 1..(height - 1) {
            filter_border(0, y);
            if width > 1 {
                filter_border(width - 1, y);
            }
        }
    }
}

pub fn unwrap_high_byte(frame: &[f32], width: usize, height: usize, passes: usize) -> Vec<f32> {
    let n = width * height;
    let mut current = frame[..n].to_vec();
    let mut median = vec![0.0_f32; n];
    for _ in 0..passes {
        median_filter_3x3(&current, width, height, &mut median);
        for i in 0..n {
            let dev = current[i] - median[i];
            if (dev.abs() - 256.0).abs() < 96.0 {
                current[i] -= dev.signum() * 256.0;
            }
        }
    }
    current
}
