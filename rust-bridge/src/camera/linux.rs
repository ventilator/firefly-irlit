//! Native Linux V4L2 YUYV raw 16-bit capture + V4L2_CID_ZOOM_ABSOLUTE shutter trigger.

use crate::calibration::{HEIGHT, PIXELS, RAW_META_HEIGHT, WIDTH};
use crate::camera::CameraSource;
use v4l::buffer::Type;
use v4l::control::{Control, Value};
use v4l::io::mmap::Stream;
use v4l::io::traits::CaptureStream;
use v4l::video::Capture;
use v4l::{Device, FourCC};

const V4L2_CID_ZOOM_ABSOLUTE: u32 = 0x009a090d;

pub struct LinuxCamera {
    name: String,
    device: Device,
    stream: Stream<'static>,
}

// SAFETY: Owned exclusively by one dedicated capture thread.
unsafe impl Send for LinuxCamera {}

impl LinuxCamera {
    pub fn open() -> Result<Self, String> {
        for idx in 0..16 {
            let Ok(dev) = Device::new(idx) else { continue };
            let Ok(caps) = dev.query_caps() else { continue };
            let mut fmt = match dev.format() {
                Ok(f) => f,
                Err(_) => continue,
            };
            let mut matched = false;
            for target_h in [RAW_META_HEIGHT as u32, HEIGHT as u32] {
                fmt.width = WIDTH as u32;
                fmt.height = target_h;
                fmt.fourcc = FourCC::new(b"YUYV");
                if let Ok(applied) = dev.set_format(&fmt) {
                    if applied.width == WIDTH as u32
                        && (applied.height == RAW_META_HEIGHT as u32 || applied.height == HEIGHT as u32)
                        && applied.fourcc == FourCC::new(b"YUYV")
                    {
                        matched = true;
                        break;
                    }
                }
            }
            if !matched {
                continue;
            }
            let stream = Stream::with_buffers(&dev, Type::VideoCapture, 4)
                .map_err(|e| format!("Failed to start V4L2 mmap stream: {e}"))?;
            // SAFETY: `device` is kept alive in the same struct and dropped after `stream`.
            let static_stream: Stream<'static> = unsafe { std::mem::transmute(stream) };
            return Ok(Self {
                name: caps.card,
                device: dev,
                stream: static_stream,
            });
        }
        Err("No 256x196 or 256x192 YUYV V4L2 thermal camera found.".into())
    }
}

impl CameraSource for LinuxCamera {
    fn name(&self) -> String {
        self.name.clone()
    }

    fn shutter_supported(&self) -> bool {
        true
    }

    fn close_shutter(&mut self) -> Result<(), String> {
        self.device
            .set_control(Control {
                id: V4L2_CID_ZOOM_ABSOLUTE,
                value: Value::Integer(0x8000),
            })
            .map_err(|e| format!("V4L2 shutter control failed: {e}"))
    }

    fn read_frame(&mut self) -> Result<Vec<u16>, String> {
        let (buf, _meta) = self
            .stream
            .next()
            .map_err(|e| format!("V4L2 frame read failed: {e}"))?;
        let needed = PIXELS * 2;
        if buf.len() < needed {
            return Err(format!("Truncated V4L2 frame: {} < {needed} bytes.", buf.len()));
        }
        let mut out = Vec::with_capacity(PIXELS);
        for chunk in buf[..needed].chunks_exact(2) {
            out.push(u16::from_le_bytes([chunk[0], chunk[1]]));
        }
        Ok(out)
    }
}
