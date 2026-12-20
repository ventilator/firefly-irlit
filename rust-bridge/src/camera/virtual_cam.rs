//! Built-in 256x192 25 Hz simulated PCB thermal camera for headless testing & demo.

use crate::calibration::{HEIGHT, PIXELS, WIDTH};
use crate::camera::CameraSource;
use std::thread;
use std::time::{Duration, Instant};

pub struct VirtualCamera {
    frame_idx: u64,
    next_tick: Instant,
    base_pattern: Vec<f32>,
    rng_state: u64,
}

impl VirtualCamera {
    pub fn new() -> Self {
        let mut base = vec![8192.0_f32; PIXELS];
        for y in 0..HEIGHT {
            for x in 0..WIDTH {
                let dx1 = x as f32 - 92.0;
                let dy1 = y as f32 - 86.0;
                let spot1 = 420.0 * (-(dx1 * dx1 + dy1 * dy1) / 140.0).exp();
                let dx2 = x as f32 - 168.0;
                let dy2 = y as f32 - 118.0;
                let spot2 = 260.0 * (-(dx2 * dx2 + dy2 * dy2) / 210.0).exp();
                base[y * WIDTH + x] += spot1 + spot2;
            }
        }
        Self {
            frame_idx: 0,
            next_tick: Instant::now(),
            base_pattern: base,
            rng_state: 0x9E37_79B9_7F4A_7C15,
        }
    }

    fn next_noise(&mut self) -> f32 {
        let mut sum = 0.0_f32;
        for _ in 0..4 {
            let mut x = self.rng_state;
            x ^= x >> 12;
            x ^= x << 25;
            x ^= x >> 27;
            self.rng_state = x;
            let u = ((x.wrapping_mul(0x2545_F491_4F6C_DD1D) >> 40) as f32) / 16_777_216.0;
            sum += u - 0.5;
        }
        sum * 4.0
    }
}

impl CameraSource for VirtualCamera {
    fn name(&self) -> String {
        "Virtual PCB Camera (256x192 25 Hz)".into()
    }

    fn shutter_supported(&self) -> bool {
        true
    }

    fn close_shutter(&mut self) -> Result<(), String> {
        Ok(())
    }

    fn read_frame(&mut self) -> Result<Vec<u16>, String> {
        let now = Instant::now();
        if self.next_tick > now {
            thread::sleep(self.next_tick - now);
        }
        self.next_tick = Instant::now() + Duration::from_millis(40);
        self.frame_idx += 1;

        let mut out = vec![0u16; PIXELS];
        for i in 0..PIXELS {
            let val = (self.base_pattern[i] + self.next_noise()).clamp(0.0, 16383.0) as u16;
            out[i] = val;
        }
        Ok(out)
    }
}
