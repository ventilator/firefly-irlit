//! WebAssembly C-ABI exports for Firefly's zero-agent Rust backend (`wasm32-unknown-unknown`).
//! Provides:
//! - Linear memory allocation (`wasm_alloc`, `wasm_free`) & error string inspection
//! - Stateful lock-in session (`cold_*` & `lockin_*`) for Web Workers
//! - Stateless harmonic fit, hotspot detection, frame decoding, median/flat-field filtering
//! - Synchronous pure-Rust `FFM1` `.f32.gz` gzip codec and deterministic lossless RGBA PNG encoder

pub mod codec;
pub mod decoder;
pub mod harmonic;
pub mod hotspots;

use std::cell::RefCell;

use codec::{decode_f32_gz, encode_f32_gz, encode_png_rgba};
use decoder::{
    decode_luminance_8bit, decode_webcam_yuv16, decode_y_plane_8bit, flat_field, median_filter_3x3,
    unwrap_high_byte, YuvFormat,
};
use harmonic::{ColdAccumulator, HarmonicFit};
use hotspots::{summarize_maps, timing_quality};

struct WorkerSession {
    width: usize,
    height: usize,
    cold_acc: Option<ColdAccumulator>,
    cold_ref: Vec<f32>,
    excluded: Vec<usize>,
    fit: Option<HarmonicFit>,
    last_delta: Vec<f32>,
    output_bytes: Vec<u8>,
    output_f32: Vec<f32>,
    output_f64: Vec<f64>,
    last_error: String,
}

impl Default for WorkerSession {
    fn default() -> Self {
        Self {
            width: 256,
            height: 192,
            cold_acc: None,
            cold_ref: Vec::new(),
            excluded: Vec::new(),
            fit: None,
            last_delta: Vec::new(),
            output_bytes: Vec::new(),
            output_f32: Vec::new(),
            output_f64: Vec::new(),
            last_error: String::new(),
        }
    }
}

thread_local! {
    static SESSION: RefCell<WorkerSession> = RefCell::new(WorkerSession::default());
}

fn set_error(msg: &str) -> i32 {
    SESSION.with(|cell| {
        cell.borrow_mut().last_error = msg.to_string();
    });
    -1
}

#[no_mangle]
pub extern "C" fn wasm_abi_version() -> u32 {
    1
}

/// Allocates `size` bytes with 8-byte alignment in WASM linear memory so JS can write `u8`, `u32`, `f32`, or `f64` arrays directly.
#[no_mangle]
pub extern "C" fn wasm_alloc(size: usize) -> *mut u8 {
    if size == 0 {
        return std::ptr::NonNull::<u64>::dangling().as_ptr() as *mut u8;
    }
    let words = (size + 7) / 8;
    let mut buf = Vec::<u64>::with_capacity(words);
    let ptr = buf.as_mut_ptr() as *mut u8;
    std::mem::forget(buf);
    ptr
}

#[no_mangle]
pub extern "C" fn wasm_free(ptr: *mut u8, size: usize) {
    if ptr.is_null() || size == 0 {
        return;
    }
    let words = (size + 7) / 8;
    unsafe {
        let _ = Vec::<u64>::from_raw_parts(ptr as *mut u64, 0, words);
    }
}

#[no_mangle]
pub extern "C" fn wasm_last_error_ptr() -> *const u8 {
    SESSION.with(|cell| cell.borrow().last_error.as_ptr())
}

#[no_mangle]
pub extern "C" fn wasm_last_error_len() -> usize {
    SESSION.with(|cell| cell.borrow().last_error.len())
}

#[no_mangle]
pub extern "C" fn wasm_output_bytes_ptr() -> *const u8 {
    SESSION.with(|cell| cell.borrow().output_bytes.as_ptr())
}

#[no_mangle]
pub extern "C" fn wasm_output_bytes_len() -> usize {
    SESSION.with(|cell| cell.borrow().output_bytes.len())
}

#[no_mangle]
pub extern "C" fn wasm_output_f32_ptr() -> *const f32 {
    SESSION.with(|cell| cell.borrow().output_f32.as_ptr())
}

#[no_mangle]
pub extern "C" fn wasm_output_f32_len() -> usize {
    SESSION.with(|cell| cell.borrow().output_f32.len())
}

#[no_mangle]
pub extern "C" fn wasm_output_f64_ptr() -> *const f64 {
    SESSION.with(|cell| cell.borrow().output_f64.as_ptr())
}

#[no_mangle]
pub extern "C" fn wasm_output_f64_len() -> usize {
    SESSION.with(|cell| cell.borrow().output_f64.len())
}

// ---------------------------------------------------------------------------
// Cold Reference & Online Lock-In Worker Session
// ---------------------------------------------------------------------------

#[no_mangle]
pub extern "C" fn wasm_cold_begin(width: usize, height: usize) -> i32 {
    if width == 0 || height == 0 {
        return set_error("Invalid cold reference dimensions.");
    }
    SESSION.with(|cell| {
        let mut s = cell.borrow_mut();
        s.width = width;
        s.height = height;
        s.cold_acc = Some(ColdAccumulator::new(width, height));
    });
    0
}

#[no_mangle]
pub unsafe extern "C" fn wasm_cold_add_frame(
    t_sec: f64,
    frame_ptr: *const f32,
    frame_len: usize,
) -> i32 {
    if frame_ptr.is_null() {
        return set_error("Null frame pointer.");
    }
    let frame = unsafe { std::slice::from_raw_parts(frame_ptr, frame_len) };
    SESSION.with(|cell| {
        let mut s = cell.borrow_mut();
        match s.cold_acc.as_mut() {
            Some(acc) => acc.add_frame(t_sec, frame) as i32,
            None => 0,
        }
    })
}

/// Finalizes cold reference:
/// - `output_f32` receives `[cold (N), noise (N)]` (`2 * N` floats)
/// - `output_f64` receives `[frames, cold_noise, cold_drift, duration]` (4 doubles)
#[no_mangle]
pub extern "C" fn wasm_cold_finalize() -> i32 {
    let res = SESSION.with(|cell| {
        let s = cell.borrow();
        match s.cold_acc.as_ref() {
            Some(acc) => acc.finalize(),
            None => Err("Cold capture was not started."),
        }
    });
    match res {
        Ok(cold_res) => {
            SESSION.with(|cell| {
                let mut s = cell.borrow_mut();
                s.cold_ref = cold_res.cold.clone();
                s.output_f32.clear();
                s.output_f32.extend_from_slice(&cold_res.cold);
                s.output_f32.extend_from_slice(&cold_res.noise);
                s.output_f64.clear();
                s.output_f64.extend_from_slice(&[
                    cold_res.frames as f64,
                    cold_res.cold_noise,
                    cold_res.cold_drift,
                    cold_res.duration,
                ]);
            });
            0
        }
        Err(msg) => set_error(msg),
    }
}

#[no_mangle]
pub unsafe extern "C" fn wasm_lockin_start(
    width: usize,
    height: usize,
    frequency: f64,
    duration: f64,
    cold_ptr: *const f32,
    cold_len: usize,
    excl_ptr: *const u32,
    excl_len: usize,
) -> i32 {
    let n = width * height;
    if n == 0 || cold_ptr.is_null() || cold_len < n {
        return set_error("Missing or invalid cold reference buffer for startRun.");
    }
    let cold = unsafe { std::slice::from_raw_parts(cold_ptr, n) };
    let excl = if excl_ptr.is_null() || excl_len == 0 {
        &[][..]
    } else {
        unsafe { std::slice::from_raw_parts(excl_ptr, excl_len) }
    };
    let freq = if frequency > 0.0 { frequency } else { 0.5 };
    let dur = duration.max(1.0 / freq);

    SESSION.with(|cell| {
        let mut s = cell.borrow_mut();
        s.width = width;
        s.height = height;
        s.cold_ref.clear();
        s.cold_ref.extend_from_slice(cold);
        s.excluded = excl.iter().map(|&idx| idx as usize).collect();
        s.fit = Some(HarmonicFit::new(width, height, freq, dur));
        s.last_delta = vec![0.0_f32; n];
    });
    0
}

/// Subtracts `cold_ref`, updates `HarmonicFit`, writes `[samples, center_delta]` to `output_f64`,
/// and returns sample count (`> 0`) or `-1` on error.
#[no_mangle]
pub unsafe extern "C" fn wasm_lockin_add_frame(
    t_sec: f64,
    frame_ptr: *const f32,
    frame_len: usize,
) -> i32 {
    if frame_ptr.is_null() {
        return set_error("Null frame pointer.");
    }
    let frame = unsafe { std::slice::from_raw_parts(frame_ptr, frame_len) };
    let res = SESSION.with(|cell| {
        let mut s = cell.borrow_mut();
        let WorkerSession {
            width,
            height,
            ref cold_ref,
            ref mut fit,
            ref mut last_delta,
            ref mut output_f64,
            ..
        } = *s;
        let Some(fit_inst) = fit.as_mut() else {
            return Ok(0i32);
        };
        let n = width * height;
        if frame.len() < n || cold_ref.len() < n {
            return Err("Frame smaller than sensor dimensions.");
        }
        fit_inst.add_with_cold(t_sec, &frame[..n], cold_ref, last_delta)?;
        let center_idx = (height >> 1) * width + (width >> 1);
        let center_delta = last_delta[center_idx] as f64;
        output_f64.clear();
        output_f64.extend_from_slice(&[fit_inst.count as f64, center_delta]);
        Ok(fit_inst.count as i32)
    });
    match res {
        Ok(samples) => samples,
        Err(msg) => set_error(msg),
    }
}

/// Evaluates current lock-in maps & hotspot summary:
/// Returns:
/// - `0` if insufficient samples/phase coverage (caller treats as `null`)
/// - `1` on success:
///   - `output_f32` holds 9 planes × N pixels (`cold`, `delta`, `amplitude`, `phase`, `inphase`, `quadrature`, `noise`, `snr`, `drift`)
///   - `output_f64` holds:
///     `[samples, valid_pixel_percent, has_peak, peak_amplitude, peak_x, peak_y, has_peak_phase, peak_phase,
///       median_noise, median_uncertainty, median_drift, valid_phase_percent, hotspot_count,
///       ... for each hotspot: (x, y, w, h, pixels, amplitude, phase, peak, snr)]`
#[no_mangle]
pub extern "C" fn wasm_lockin_evaluate() -> i32 {
    SESSION.with(|cell| {
        let mut s = cell.borrow_mut();
        let Some(fit) = s.fit.as_ref() else {
            return 0;
        };
        if fit.count <= 8 || s.cold_ref.is_empty() {
            return 0;
        }
        let Ok(mut computed) = fit.maps() else {
            return 0;
        };
        let n = s.width * s.height;
        for &idx in &s.excluded {
            if idx < n {
                computed.amplitude[idx] = f32::NAN;
                computed.phase[idx] = f32::NAN;
                computed.inphase[idx] = f32::NAN;
                computed.quadrature[idx] = f32::NAN;
                computed.noise[idx] = f32::NAN;
                computed.snr[idx] = f32::NAN;
                computed.drift[idx] = f32::NAN;
            }
        }
        let summary = summarize_maps(
            &computed.amplitude,
            &computed.phase,
            &computed.inphase,
            &computed.quadrature,
            &computed.noise,
            &computed.snr,
            &computed.drift,
            Some(&computed.uncertainty),
            s.width,
            s.height,
        );
        let samples = fit.count as f64;
        let valid_pixel_percent = if n > 0 {
            100.0 * ((n.saturating_sub(s.excluded.len())) as f64) / (n as f64)
        } else {
            100.0
        };

        let cold_clone = s.cold_ref.clone();
        let delta_clone = s.last_delta.clone();
        s.output_f32.clear();
        s.output_f32.reserve(9 * n);
        s.output_f32.extend_from_slice(&cold_clone);
        s.output_f32.extend_from_slice(&delta_clone);
        s.output_f32.extend_from_slice(&computed.amplitude);
        s.output_f32.extend_from_slice(&computed.phase);
        s.output_f32.extend_from_slice(&computed.inphase);
        s.output_f32.extend_from_slice(&computed.quadrature);
        s.output_f32.extend_from_slice(&computed.noise);
        s.output_f32.extend_from_slice(&computed.snr);
        s.output_f32.extend_from_slice(&computed.drift);

        s.output_f64.clear();
        s.output_f64.extend_from_slice(&[
            samples,
            valid_pixel_percent,
            if summary.has_peak { 1.0 } else { 0.0 },
            summary.peak_amplitude,
            summary.peak_x as f64,
            summary.peak_y as f64,
            if summary.has_peak_phase { 1.0 } else { 0.0 },
            summary.peak_phase,
            summary.median_noise,
            summary.median_uncertainty,
            summary.median_drift,
            summary.valid_phase_percent,
            summary.hotspots.len() as f64,
        ]);
        for h in &summary.hotspots {
            s.output_f64.extend_from_slice(&[
                h.x as f64,
                h.y as f64,
                h.w as f64,
                h.h as f64,
                h.pixels as f64,
                h.amplitude,
                h.phase,
                h.peak,
                h.snr,
            ]);
        }
        1
    })
}

/// Stateless map summary + hotspot extraction on an existing 7-plane stack
/// (`amplitude`, `phase`, `inphase`, `quadrature`, `noise`, `snr`, `drift`, optional `uncertainty`).
#[no_mangle]
pub unsafe extern "C" fn wasm_summarize_maps(
    planes_ptr: *const f32,
    planes_len: usize,
    has_uncertainty: u32,
    width: usize,
    height: usize,
) -> i32 {
    let n = width * height;
    let needed = if has_uncertainty != 0 { 8 * n } else { 7 * n };
    if planes_ptr.is_null() || n == 0 || planes_len < needed {
        return set_error("Invalid map buffer for summarize_maps.");
    }
    let flat = unsafe { std::slice::from_raw_parts(planes_ptr, needed) };
    let unc = if has_uncertainty != 0 {
        Some(&flat[7 * n..8 * n])
    } else {
        None
    };
    let summary = summarize_maps(
        &flat[0..n],
        &flat[n..2 * n],
        &flat[2 * n..3 * n],
        &flat[3 * n..4 * n],
        &flat[4 * n..5 * n],
        &flat[5 * n..6 * n],
        &flat[6 * n..7 * n],
        unc,
        width,
        height,
    );
    SESSION.with(|cell| {
        let mut s = cell.borrow_mut();
        s.output_f64.clear();
        s.output_f64.extend_from_slice(&[
            if summary.has_peak { 1.0 } else { 0.0 },
            summary.peak_amplitude,
            summary.peak_x as f64,
            summary.peak_y as f64,
            if summary.has_peak_phase { 1.0 } else { 0.0 },
            summary.peak_phase,
            summary.median_noise,
            summary.median_uncertainty,
            summary.median_drift,
            summary.valid_phase_percent,
            summary.hotspots.len() as f64,
        ]);
        for h in &summary.hotspots {
            s.output_f64.extend_from_slice(&[
                h.x as f64,
                h.y as f64,
                h.w as f64,
                h.h as f64,
                h.pixels as f64,
                h.amplitude,
                h.phase,
                h.peak,
                h.snr,
            ]);
        }
    });
    0
}

#[no_mangle]
pub unsafe extern "C" fn wasm_timing_quality(
    frequency: f64,
    brackets_ptr: *const f64,
    jitters_ptr: *const f64,
    len: usize,
) -> i32 {
    if brackets_ptr.is_null() || jitters_ptr.is_null() || len == 0 {
        return 0;
    }
    let brackets = unsafe { std::slice::from_raw_parts(brackets_ptr, len) };
    let jitters = unsafe { std::slice::from_raw_parts(jitters_ptr, len) };
    let Some(tq) = timing_quality(frequency, brackets, jitters) else {
        return 0;
    };
    SESSION.with(|cell| {
        let mut s = cell.borrow_mut();
        s.output_f64.clear();
        s.output_f64.extend_from_slice(&[
            tq.max_readback_bracket_seconds,
            tq.serial_relative_phase_bound_degrees,
            tq.max_schedule_error_degrees,
            tq.nominal_frames_per_cycle,
            if tq.exploratory { 1.0 } else { 0.0 },
        ]);
    });
    1
}

// ---------------------------------------------------------------------------
// Sensor Frame Decoding & Spatial Filtering
// ---------------------------------------------------------------------------

#[no_mangle]
pub unsafe extern "C" fn wasm_decode_yuv16(
    bytes_ptr: *const u8,
    bytes_len: usize,
    y_offset: usize,
    y_stride: usize,
    u_offset: usize,
    u_stride: usize,
    v_offset: usize,
    v_stride: usize,
    format_code: u32,
    width: usize,
    height: usize,
) -> i32 {
    if bytes_ptr.is_null() {
        return set_error("Null frame buffer.");
    }
    let fmt = match YuvFormat::from_code(format_code) {
        Ok(f) => f,
        Err(msg) => return set_error(msg),
    };
    let bytes = unsafe { std::slice::from_raw_parts(bytes_ptr, bytes_len) };
    let res = SESSION.with(|cell| {
        let mut s = cell.borrow_mut();
        s.output_f32.resize(width * height, 0.0);
        decode_webcam_yuv16(
            bytes,
            y_offset,
            y_stride,
            u_offset,
            u_stride,
            v_offset,
            v_stride,
            fmt,
            width,
            height,
            &mut s.output_f32,
        )
    });
    match res {
        Ok(()) => 0,
        Err(msg) => set_error(msg),
    }
}

#[no_mangle]
pub unsafe extern "C" fn wasm_decode_y8(
    bytes_ptr: *const u8,
    bytes_len: usize,
    y_offset: usize,
    y_stride: usize,
    width: usize,
    height: usize,
) -> i32 {
    if bytes_ptr.is_null() {
        return set_error("Null frame buffer.");
    }
    let bytes = unsafe { std::slice::from_raw_parts(bytes_ptr, bytes_len) };
    let res = SESSION.with(|cell| {
        let mut s = cell.borrow_mut();
        s.output_f32.resize(width * height, 0.0);
        decode_y_plane_8bit(bytes, y_offset, y_stride, width, height, &mut s.output_f32)
    });
    match res {
        Ok(()) => 0,
        Err(msg) => set_error(msg),
    }
}

#[no_mangle]
pub unsafe extern "C" fn wasm_decode_rgba8(
    bytes_ptr: *const u8,
    bytes_len: usize,
    stride: usize,
    bgr: u32,
    width: usize,
    height: usize,
) -> i32 {
    if bytes_ptr.is_null() {
        return set_error("Null RGBA buffer.");
    }
    let bytes = unsafe { std::slice::from_raw_parts(bytes_ptr, bytes_len) };
    let res = SESSION.with(|cell| {
        let mut s = cell.borrow_mut();
        s.output_f32.resize(width * height, 0.0);
        decode_luminance_8bit(bytes, stride, bgr != 0, width, height, &mut s.output_f32)
    });
    match res {
        Ok(()) => 0,
        Err(msg) => set_error(msg),
    }
}

#[no_mangle]
pub unsafe extern "C" fn wasm_flat_field(
    frame_ptr: *const f32,
    ref_ptr: *const f32,
    len: usize,
) -> i32 {
    if frame_ptr.is_null() || ref_ptr.is_null() || len == 0 {
        return set_error("Invalid flat_field input.");
    }
    let frame = unsafe { std::slice::from_raw_parts(frame_ptr, len) };
    let reference = unsafe { std::slice::from_raw_parts(ref_ptr, len) };
    let res = SESSION.with(|cell| {
        let mut s = cell.borrow_mut();
        s.output_f32.resize(len, 0.0);
        flat_field(frame, reference, &mut s.output_f32)
    });
    match res {
        Ok(()) => 0,
        Err(msg) => set_error(msg),
    }
}

#[no_mangle]
pub unsafe extern "C" fn wasm_median_filter_3x3(
    frame_ptr: *const f32,
    width: usize,
    height: usize,
) -> i32 {
    let n = width * height;
    if frame_ptr.is_null() || n == 0 {
        return set_error("Invalid median_filter input.");
    }
    let frame = unsafe { std::slice::from_raw_parts(frame_ptr, n) };
    SESSION.with(|cell| {
        let mut s = cell.borrow_mut();
        s.output_f32.resize(n, 0.0);
        median_filter_3x3(frame, width, height, &mut s.output_f32);
    });
    0
}

#[no_mangle]
pub unsafe extern "C" fn wasm_unwrap_high_byte(
    frame_ptr: *const f32,
    width: usize,
    height: usize,
    passes: usize,
) -> i32 {
    let n = width * height;
    if frame_ptr.is_null() || n == 0 {
        return set_error("Invalid unwrap_high_byte input.");
    }
    let frame = unsafe { std::slice::from_raw_parts(frame_ptr, n) };
    let restored = unwrap_high_byte(frame, width, height, passes);
    SESSION.with(|cell| {
        cell.borrow_mut().output_f32 = restored;
    });
    0
}

// ---------------------------------------------------------------------------
// Binary Codecs: FFM1 .f32.gz + Lossless RGBA PNG
// ---------------------------------------------------------------------------

#[no_mangle]
pub unsafe extern "C" fn wasm_encode_f32_gz(
    flat_ptr: *const f32,
    flat_len: usize,
    channels: u32,
    height: u32,
    width: u32,
) -> i32 {
    if flat_ptr.is_null() {
        return set_error("Null float32 input.");
    }
    let flat = unsafe { std::slice::from_raw_parts(flat_ptr, flat_len) };
    match encode_f32_gz(flat, channels, height, width) {
        Ok(gz) => {
            SESSION.with(|cell| {
                cell.borrow_mut().output_bytes = gz;
            });
            0
        }
        Err(msg) => set_error(msg),
    }
}

/// Decodes `.f32.gz` into `output_f32` and writes `[channels, height, width]` into `output_f64`.
#[no_mangle]
pub unsafe extern "C" fn wasm_decode_f32_gz(gz_ptr: *const u8, gz_len: usize) -> i32 {
    if gz_ptr.is_null() {
        return set_error("Null gzip input.");
    }
    let gz = unsafe { std::slice::from_raw_parts(gz_ptr, gz_len) };
    match decode_f32_gz(gz) {
        Ok(unpacked) => {
            SESSION.with(|cell| {
                let mut s = cell.borrow_mut();
                s.output_f64.clear();
                s.output_f64.extend_from_slice(&[
                    unpacked.channels as f64,
                    unpacked.height as f64,
                    unpacked.width as f64,
                ]);
                s.output_f32 = unpacked.data;
            });
            0
        }
        Err(msg) => set_error(msg),
    }
}

#[no_mangle]
pub unsafe extern "C" fn wasm_encode_png_rgba(
    rgba_ptr: *const u8,
    rgba_len: usize,
    width: u32,
    height: u32,
) -> i32 {
    if rgba_ptr.is_null() {
        return set_error("Null RGBA input.");
    }
    let rgba = unsafe { std::slice::from_raw_parts(rgba_ptr, rgba_len) };
    match encode_png_rgba(rgba, width, height) {
        Ok(png) => {
            SESSION.with(|cell| {
                cell.borrow_mut().output_bytes = png;
            });
            0
        }
        Err(msg) => set_error(msg),
    }
}
