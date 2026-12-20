//! macOS AVFoundation thermal camera capture via nokhwa.

use crate::calibration::{HEIGHT, PIXELS, WIDTH};
use crate::camera::CameraSource;
use nokhwa::pixel_format::RgbFormat;
use nokhwa::utils::{CameraIndex, RequestedFormat, RequestedFormatType};
use nokhwa::Camera;

pub struct MacosCamera {
    name: String,
    cam: Camera,
}

unsafe impl Send for MacosCamera {}

impl MacosCamera {
    pub fn open() -> Result<Self, String> {
        let requested = RequestedFormat::new::<RgbFormat>(RequestedFormatType::AbsoluteHighestFrameRate);
        let mut cam = Camera::new(CameraIndex::Index(0), requested)
            .map_err(|e| format!("Failed to open macOS AVFoundation camera: {e}"))?;
        cam.open_stream()
            .map_err(|e| format!("Failed to start macOS camera stream: {e}"))?;
        let name = cam.info().human_name();
        Ok(Self { name, cam })
    }
}

impl CameraSource for MacosCamera {
    fn name(&self) -> String {
        self.name.clone()
    }

    fn shutter_supported(&self) -> bool {
        false
    }

    fn close_shutter(&mut self) -> Result<(), String> {
        Err("Internal UVC shutter control is not supported via AVFoundation on macOS.".into())
    }

    fn read_frame(&mut self) -> Result<Vec<u16>, String> {
        let frame = self
            .cam
            .frame()
            .map_err(|e| format!("macOS camera frame read failed: {e}"))?;
        let raw = frame.buffer();
        let needed = PIXELS * 2;
        if raw.len() >= needed {
            let mut out = Vec::with_capacity(PIXELS);
            for chunk in raw[..needed].chunks_exact(2) {
                out.push(u16::from_le_bytes([chunk[0], chunk[1]]));
            }
            return Ok(out);
        }
        Err(format!(
            "Unsupported macOS frame buffer size ({} bytes; expected {}x{}).",
            raw.len(),
            WIDTH,
            HEIGHT
        ))
    }
}
