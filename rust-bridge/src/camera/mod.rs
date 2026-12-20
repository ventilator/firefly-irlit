//! Platform camera abstraction and background capture / calibration manager.

pub mod virtual_cam;
#[cfg(windows)]
pub mod windows;
#[cfg(target_os = "linux")]
pub mod linux;
#[cfg(target_os = "macos")]
pub mod macos;

use crate::calibration::{
    apply_flat_field, approximate_temperature_preview, bad_pixel_mask, compute_gain,
    reference_moments, reference_profile, GainTarget, PIXELS,
};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

pub trait CameraSource: Send {
    fn name(&self) -> String;
    fn shutter_supported(&self) -> bool;
    fn close_shutter(&mut self) -> Result<(), String>;
    fn read_frame(&mut self) -> Result<Vec<u16>, String>;
}

pub fn open_native_camera() -> Result<Box<dyn CameraSource>, String> {
    #[cfg(windows)]
    {
        Ok(Box::new(windows::WindowsCamera::open()?))
    }
    #[cfg(target_os = "linux")]
    {
        Ok(Box::new(linux::LinuxCamera::open()?))
    }
    #[cfg(target_os = "macos")]
    {
        Ok(Box::new(macos::MacosCamera::open()?))
    }
    #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
    {
        Err("Native USB thermal camera capture is not supported on this OS.".into())
    }
}

pub fn native_camera_available() -> bool {
    cfg!(any(windows, target_os = "linux", target_os = "macos"))
}

#[derive(Debug, Clone)]
pub struct CameraStatus {
    pub native_available: bool,
    pub native_running: bool,
    pub simulated: bool,
    pub camera_name: String,
    pub shutter_supported: bool,
    pub bad_pixel_count: usize,
    pub gain_ready: bool,
    pub session_id: u64,
    pub calibration_generation: u64,
}

#[derive(Debug, Clone)]
pub struct FramePacket {
    pub sequence: u64,
    pub session_id: u64,
    pub calibration_generation: u64,
    pub corrected: Vec<u16>,
    pub raw: Vec<u16>,
}

struct SharedState {
    running: bool,
    simulated: bool,
    camera_name: String,
    shutter_supported: bool,
    session_id: u64,
    calibration_generation: u64,
    sequence: u64,
    latest: Option<FramePacket>,
    reference: Option<Vec<f64>>,
    reference_mean: f64,
    bad_pixels: Vec<u8>,
    low_gain_target: Option<GainTarget>,
    high_gain_target: Option<GainTarget>,
    gain: Option<Vec<f64>>,
    last_error: Option<String>,
    pending_shutter: Option<String>,
}

impl SharedState {
    fn new() -> Self {
        Self {
            running: false,
            simulated: false,
            camera_name: String::new(),
            shutter_supported: false,
            session_id: 0,
            calibration_generation: 0,
            sequence: 0,
            latest: None,
            reference: None,
            reference_mean: 8192.0,
            bad_pixels: vec![0u8; PIXELS],
            low_gain_target: None,
            high_gain_target: None,
            gain: None,
            last_error: None,
            pending_shutter: None,
        }
    }
}

pub struct CameraManager {
    state: Arc<(Mutex<SharedState>, Condvar)>,
    worker: Mutex<Option<(Arc<AtomicBool>, JoinHandle<()>)>>,
}

impl CameraManager {
    pub fn new() -> Self {
        Self {
            state: Arc::new((Mutex::new(SharedState::new()), Condvar::new())),
            worker: Mutex::new(None),
        }
    }

    pub fn status(&self) -> CameraStatus {
        let guard = self.state.0.lock().unwrap();
        CameraStatus {
            native_available: native_camera_available(),
            native_running: guard.running,
            simulated: guard.simulated,
            camera_name: guard.camera_name.clone(),
            shutter_supported: guard.shutter_supported,
            bad_pixel_count: guard.bad_pixels.iter().filter(|&&b| b != 0).count(),
            gain_ready: guard.gain.is_some(),
            session_id: guard.session_id,
            calibration_generation: guard.calibration_generation,
        }
    }

    pub fn start_native(&self) -> Result<(), String> {
        self.stop();
        let cam = open_native_camera()?;
        self.spawn_worker(cam, false)
    }

    pub fn start_virtual(&self) -> Result<(), String> {
        self.stop();
        let cam = Box::new(virtual_cam::VirtualCamera::new());
        self.spawn_worker(cam, true)
    }

    fn spawn_worker(&self, mut cam: Box<dyn CameraSource>, simulated: bool) -> Result<(), String> {
        let stop = Arc::new(AtomicBool::new(false));
        let stop_clone = stop.clone();
        let state_arc = self.state.clone();
        let cam_name = cam.name();
        let shutter_ok = cam.shutter_supported();

        {
            let mut guard = state_arc.0.lock().unwrap();
            guard.session_id += 1;
            guard.calibration_generation = 0;
            guard.sequence = 0;
            guard.running = true;
            guard.simulated = simulated;
            guard.camera_name = cam_name;
            guard.shutter_supported = shutter_ok;
            guard.latest = None;
            guard.reference = None;
            guard.reference_mean = 8192.0;
            guard.bad_pixels = vec![0u8; PIXELS];
            guard.last_error = None;
            // Trigger initial fast shutter calibration automatically on native start
            guard.pending_shutter = if shutter_ok && !simulated {
                Some("fast".to_string())
            } else {
                None
            };
        }

        let handle = thread::spawn(move || {
            while !stop_clone.load(Ordering::Relaxed) {
                let requested_shutter = {
                    let mut guard = state_arc.0.lock().unwrap();
                    guard.pending_shutter.take()
                };
                if let Some(quality) = requested_shutter {
                    if let Err(err) = run_shutter_calibration(&mut *cam, &state_arc, &stop_clone, &quality) {
                        let mut guard = state_arc.0.lock().unwrap();
                        guard.last_error = Some(err);
                    }
                    continue;
                }

                match cam.read_frame() {
                    Ok(raw) => {
                        let (lock, cvar) = &*state_arc;
                        let mut guard = lock.lock().unwrap();
                        let corrected = apply_flat_field(
                            &raw,
                            guard.reference.as_deref(),
                            guard.reference_mean,
                            guard.gain.as_deref(),
                        );
                        guard.sequence += 1;
                        let pkt = FramePacket {
                            sequence: guard.sequence,
                            session_id: guard.session_id,
                            calibration_generation: guard.calibration_generation,
                            corrected,
                            raw,
                        };
                        guard.latest = Some(pkt);
                        cvar.notify_all();
                    }
                    Err(err) => {
                        let (lock, cvar) = &*state_arc;
                        let mut guard = lock.lock().unwrap();
                        guard.running = false;
                        guard.last_error = Some(err);
                        cvar.notify_all();
                        break;
                    }
                }
            }
            let (lock, cvar) = &*state_arc;
            let mut guard = lock.lock().unwrap();
            guard.running = false;
            cvar.notify_all();
        });

        *self.worker.lock().unwrap() = Some((stop, handle));
        Ok(())
    }

    pub fn stop(&self) {
        let active = self.worker.lock().unwrap().take();
        if let Some((stop, h)) = active {
            stop.store(true, Ordering::Relaxed);
            let _ = h.join();
        }
        let (lock, cvar) = &*self.state;
        let mut guard = lock.lock().unwrap();
        guard.running = false;
        cvar.notify_all();
    }

    pub fn trigger_shutter(&self, quality: &str) -> Result<(), String> {
        let _ = reference_profile(quality)?;
        let (lock, cvar) = &*self.state;
        let mut guard = lock.lock().unwrap();
        if !guard.running {
            return Err("Camera is not running.".into());
        }
        if !guard.shutter_supported {
            return Err("Internal shutter control is not supported for this camera/OS.".into());
        }
        let prev_gen = guard.calibration_generation;
        guard.pending_shutter = Some(quality.to_string());
        let deadline = Instant::now() + Duration::from_secs(12);
        while guard.running && guard.calibration_generation == prev_gen {
            let now = Instant::now();
            if now >= deadline {
                return Err("Timed out waiting for shutter calibration.".into());
            }
            let (g, _) = cvar.wait_timeout(guard, deadline - now).unwrap();
            guard = g;
        }
        if let Some(err) = guard.last_error.clone() {
            return Err(err);
        }
        Ok(())
    }

    pub fn next_frame(&self, after_seq: u64, timeout: Duration) -> Result<FramePacket, String> {
        let (lock, cvar) = &*self.state;
        let mut guard = lock.lock().unwrap();
        let deadline = Instant::now() + timeout;
        loop {
            if let Some(pkt) = &guard.latest {
                if pkt.sequence > after_seq {
                    return Ok(pkt.clone());
                }
            }
            if !guard.running {
                return Err(guard
                    .last_error
                    .clone()
                    .unwrap_or_else(|| "Camera stream stopped.".into()));
            }
            let now = Instant::now();
            if now >= deadline {
                return Err("Timed out waiting for camera frame.".into());
            }
            let (g, _) = cvar.wait_timeout(guard, deadline - now).unwrap();
            guard = g;
        }
    }

    pub fn bad_pixels(&self) -> Vec<u8> {
        self.state.0.lock().unwrap().bad_pixels.clone()
    }

    pub fn temperature_preview(&self) -> Result<Vec<f32>, String> {
        let guard = self.state.0.lock().unwrap();
        let pkt = guard
            .latest
            .as_ref()
            .ok_or_else(|| "No camera frame available yet.".to_string())?;
        Ok(approximate_temperature_preview(&pkt.corrected))
    }

    pub fn capture_gain_target(&self, target: &str, temperature: f64) -> Result<(bool, f64), String> {
        if target != "low" && target != "high" {
            return Err("target must be 'low' or 'high'.".into());
        }
        let mut frames = Vec::with_capacity(25);
        let mut seq = self.state.0.lock().unwrap().sequence;
        for _ in 0..25 {
            let pkt = self.next_frame(seq, Duration::from_secs(3))?;
            seq = pkt.sequence;
            frames.push(pkt.raw);
        }
        let moments = reference_moments(&frames)?;
        let gt = GainTarget {
            temperature,
            mean: moments.mean,
            noise: moments.noise,
        };
        let mut guard = self.state.0.lock().unwrap();
        if target == "low" {
            guard.low_gain_target = Some(gt);
        } else {
            guard.high_gain_target = Some(gt);
        }
        if let (Some(low), Some(high)) = (&guard.low_gain_target, &guard.high_gain_target) {
            let res = compute_gain(low, high)?;
            let valid_pct = res.valid_percent;
            guard.gain = Some(res.gain);
            guard.calibration_generation += 1;
            Ok((true, valid_pct))
        } else {
            Ok((false, 0.0))
        }
    }
}

fn run_shutter_calibration(
    cam: &mut dyn CameraSource,
    state_arc: &Arc<(Mutex<SharedState>, Condvar)>,
    stop: &Arc<AtomicBool>,
    quality: &str,
) -> Result<(), String> {
    let profile = reference_profile(quality)?;
    cam.close_shutter()?;

    // Discard frames while shutter settles
    let settle_until = Instant::now() + Duration::from_millis(profile.shutter_settle_ms);
    while Instant::now() < settle_until && !stop.load(Ordering::Relaxed) {
        let _ = cam.read_frame()?;
    }

    let mut stack = Vec::with_capacity(profile.shutter_frames);
    for _ in 0..profile.shutter_frames {
        if stop.load(Ordering::Relaxed) {
            return Ok(());
        }
        stack.push(cam.read_frame()?);
    }

    let moments = reference_moments(&stack)?;
    let mask = bad_pixel_mask(&moments);
    let ref_mean = moments.mean.iter().sum::<f64>() / PIXELS as f64;

    let (lock, cvar) = &**state_arc;
    let mut guard = lock.lock().unwrap();
    guard.reference = Some(moments.mean);
    guard.reference_mean = ref_mean;
    guard.bad_pixels = mask;
    guard.calibration_generation += 1;
    guard.last_error = None;
    cvar.notify_all();
    Ok(())
}
