"""Virtual PCB thermal camera and 3.3 V / 10 mA excitation supply for Demo Mode."""

from __future__ import annotations

import math
import threading
import time
import numpy as np

VIRTUAL_WIDTH = 256
VIRTUAL_HEIGHT = 192
VIRTUAL_METADATA_ROWS = 4
DEMO_LOAD_OHM = 330.0
DEMO_DEFAULT_VOLTAGE = 3.3
DEMO_DEFAULT_CURRENT_LIMIT = 0.02

SENSOR_PIXEL_NOISE_ADC = 2.30
SENSOR_COMMON_JITTER_ADC = 0.45
SENSOR_DRIFT_ADC_PER_SEC = 0.02

HOTSPOTS = (
    dict(id="u1", label="U1 (fast shallow die)", x=92, y=88, sigma=4.5, gain=420.0, tau1=0.08, tau2=0.0),
    dict(id="u2", label="U2 (encapsulated IC)", x=168, y=108, sigma=6.5, gain=540.0, tau1=0.36, tau2=0.30),
)


def build_pcb_cold_scene() -> np.ndarray:
    """Construct the 192x256 cold PCB scene calibrated to T2S+ ADC counts (~6278..6670 ADC)."""
    yy, xx = np.mgrid[0:VIRTUAL_HEIGHT, 0:VIRTUAL_WIDTH]
    on_board = (xx >= 16) & (xx < VIRTUAL_WIDTH - 16) & (yy >= 14) & (yy < VIRTUAL_HEIGHT - 14)
    bench_bg = 6278.0 + 3.0 * np.sin(xx * 0.08) * np.cos(yy * 0.08)
    weave = 2.8 * np.sin(xx * 0.65) * np.sin(yy * 0.65) + 4.5 * np.cos((xx + yy) * 0.045)
    scene = np.where(on_board, 6310.0 + weave, bench_bg).astype(np.float64)

    def add_rect(x0, y0, w, h, delta):
        scene[max(0, y0):min(VIRTUAL_HEIGHT, y0 + h), max(0, x0):min(VIRTUAL_WIDTH, x0 + w)] += delta

    # Board outline bevel
    add_rect(16, 14, 224, 2, 28)
    add_rect(16, 176, 224, 2, 28)
    add_rect(16, 16, 2, 160, 28)
    add_rect(238, 16, 2, 160, 28)

    # Copper power/ground traces
    add_rect(34, 86, 58, 3, 52)
    add_rect(34, 102, 134, 3, 46)
    add_rect(92, 87, 76, 3, 50)
    add_rect(128, 66, 3, 42, 42)
    add_rect(64, 102, 3, 28, 42)

    # Power header J1
    add_rect(26, 78, 12, 34, 95)
    add_rect(29, 83, 6, 7, 150)
    add_rect(29, 99, 6, 7, 150)

    # U1 QFN-16 package at (92, 88)
    add_rect(81, 77, 22, 22, 118)
    add_rect(86, 82, 12, 12, 38)
    for k in range(-2, 3):
        add_rect(78, 87 + k * 4, 3, 2, 175)
        add_rect(103, 87 + k * 4, 3, 2, 175)
        add_rect(91 + k * 4, 74, 2, 3, 175)
        add_rect(91 + k * 4, 99, 2, 3, 175)

    # U2 SOIC-8 / regulator package at (168, 108)
    add_rect(153, 97, 30, 22, 136)
    add_rect(159, 102, 18, 12, 32)
    for k in range(4):
        lx = 156 + k * 7
        add_rect(lx, 93, 3, 4, 185)
        add_rect(lx, 119, 3, 4, 185)

    # Passive SMD components
    add_rect(124, 60, 10, 6, 130)
    add_rect(124, 60, 2, 6, 95)
    add_rect(132, 60, 2, 6, 95)
    add_rect(132, 124, 10, 6, 125)
    add_rect(132, 124, 2, 6, 90)
    add_rect(140, 124, 2, 6, 90)
    add_rect(60, 128, 11, 6, 135)

    # 4 corner mounting holes
    for cx, cy in ((28, 26), (228, 26), (28, 166), (228, 166)):
        dist = np.hypot(xx - cx, yy - cy)
        scene[dist <= 7.2] = 6495.0
        scene[dist <= 3.3] = 6268.0

    return scene


def build_hotspot_kernels() -> tuple[np.ndarray, ...]:
    yy, xx = np.mgrid[0:VIRTUAL_HEIGHT, 0:VIRTUAL_WIDTH]
    kernels = []
    for spot in HOTSPOTS:
        d2 = (xx - spot["x"]) ** 2 + (yy - spot["y"]) ** 2
        kernel = np.exp(-d2 / (2.0 * spot["sigma"] ** 2))
        kernel[kernel < 1e-3] = 0.0
        kernels.append(kernel.astype(np.float64))
    return tuple(kernels)


class VirtualPcbBench:
    """Thread-safe coupled virtual PCB thermal + electrical bench."""

    def __init__(self, seed: int = 0x5EED1234):
        self.lock = threading.RLock()
        self.rng = np.random.default_rng(seed)
        self.cold_scene = build_pcb_cold_scene()
        self.kernels = build_hotspot_kernels()
        self.fpn = self.rng.normal(0.0, 14.0, size=(VIRTUAL_HEIGHT, VIRTUAL_WIDTH))
        self.load_ohm = DEMO_LOAD_OHM
        self.set_voltage = 0.0
        self.current_limit = DEMO_DEFAULT_CURRENT_LIMIT
        self.output_enabled = False
        self.u1_adc = 0.0
        self.u2_stage_a_adc = 0.0
        self.u2_adc = 0.0
        self.elapsed_sec = 0.0
        self._last_mono = None

    def reset_thermal(self):
        with self.lock:
            self.u1_adc = 0.0
            self.u2_stage_a_adc = 0.0
            self.u2_adc = 0.0
            self.elapsed_sec = 0.0
            self._last_mono = None

    def configure_supply(self, current_limit: float, voltage: float = 0.0):
        with self.lock:
            self.output_enabled = False
            self.set_voltage = float(voltage)
            self.current_limit = max(1e-6, float(current_limit))

    def set_output(self, enabled: bool):
        with self.lock:
            self.output_enabled = bool(enabled)

    def set_supply_voltage(self, voltage: float):
        with self.lock:
            self.set_voltage = float(voltage)

    def electrical_state(self, noisy: bool = False) -> tuple[float, float, float, bool]:
        with self.lock:
            if not self.output_enabled or self.set_voltage <= 0:
                v = max(0.0, float(self.rng.normal(0.0, 1.5e-4))) if noisy else 0.0
                i = max(0.0, float(self.rng.normal(0.0, 1.5e-8))) if noisy else 0.0
                return v, i, 0.0, False
            ideal_i = self.set_voltage / self.load_ohm
            compliance = ideal_i > self.current_limit + 1e-9
            base_i = self.current_limit if compliance else ideal_i
            base_v = base_i * self.load_ohm if compliance else self.set_voltage
            v = max(0.0, base_v + float(self.rng.normal(0.0, 3.5e-4))) if noisy else base_v
            i = max(0.0, base_i + float(self.rng.normal(0.0, 3.5e-6))) if noisy else base_i
            return v, i, base_v * base_i, compliance

    def step_thermal(self, dt_sec: float):
        dt = max(0.0, min(0.5, float(dt_sec)))
        if dt <= 0:
            return
        with self.lock:
            _, _, power_w, _ = self.electrical_state(noisy=False)
            h1, h2 = HOTSPOTS
            target1 = h1["gain"] * power_w
            self.u1_adc = target1 + (self.u1_adc - target1) * math.exp(-dt / h1["tau1"])

            target2 = h2["gain"] * power_w
            sub_steps = max(1, math.ceil(dt / 0.005))
            h = dt / sub_steps
            a2a = math.exp(-h / h2["tau1"])
            a2b = math.exp(-h / h2["tau2"])
            ta, tb = self.u2_stage_a_adc, self.u2_adc
            for _ in range(sub_steps):
                mid_a = target2 + (ta - target2) * math.exp(-0.5 * h / h2["tau1"])
                ta = target2 + (ta - target2) * a2a
                tb = mid_a + (tb - mid_a) * a2b
            self.u2_stage_a_adc, self.u2_adc = ta, tb
            self.elapsed_sec += dt

    def next_raw_payload(self, shutter_closed: bool = False, dt_sec: float | None = None) -> bytes:
        now = time.monotonic()
        with self.lock:
            if dt_sec is None:
                dt = 0.04 if self._last_mono is None else max(0.001, min(0.25, now - self._last_mono))
            else:
                dt = float(dt_sec)
            self._last_mono = now
            self.step_thermal(dt)

            drift = SENSOR_DRIFT_ADC_PER_SEC * self.elapsed_sec
            if shutter_closed:
                base = 6310.0 + self.fpn + drift
            else:
                base = self.cold_scene + self.fpn + drift
                if abs(self.u1_adc) > 1e-6:
                    base = base + self.u1_adc * self.kernels[0]
                if abs(self.u2_adc) > 1e-6:
                    base = base + self.u2_adc * self.kernels[1]
            common = float(self.rng.normal(0.0, SENSOR_COMMON_JITTER_ADC))
            noise = self.rng.normal(common, SENSOR_PIXEL_NOISE_ADC, size=(VIRTUAL_HEIGHT, VIRTUAL_WIDTH))
            pixels = np.clip(np.rint(base + noise), 0, 16383).astype("<u2")
            meta = np.zeros((VIRTUAL_METADATA_ROWS, VIRTUAL_WIDTH), dtype="<u2")
            return np.vstack((pixels, meta)).tobytes()


VIRTUAL_BENCH = VirtualPcbBench()


class VirtualPcbSupply:
    """Simulated 3.3 V / 10 mA PCB excitation source matching the SMU driver interface."""

    def __init__(self, bench: VirtualPcbBench | None = None):
        self.bench = bench or VIRTUAL_BENCH
        self.port = "virtual://demo-psu"
        self.identity = "FIREFLY,VIRTUAL-PSU-330OHM,SIM-01,1.0"
        self.closed = False

    def identify(self) -> str:
        return self.identity

    def check(self):
        if self.closed:
            raise RuntimeError("Virtual supply connection is closed.")

    def output(self, enabled: bool):
        before = time.monotonic()
        self.bench.set_output(bool(enabled))
        after = time.monotonic()
        return (before + after) / 2, after - before

    def configure(self, current: float, voltage: float):
        if not 0 < voltage <= 12.0:
            raise ValueError("Virtual PCB supply voltage must be within (0, 12] V.")
        if not 0 < current <= 0.5:
            raise ValueError("Virtual PCB supply current limit must be within (0, 0.5] A.")
        self.bench.configure_supply(current_limit=current, voltage=0.0)

    def set_voltage(self, voltage: float):
        if not 0 <= voltage <= 12.0:
            raise ValueError(f"Setpoint {voltage} V outside 0-12 V.")
        before = time.monotonic()
        self.bench.set_supply_voltage(voltage)
        after = time.monotonic()
        return (before + after) / 2, after - before

    def measure(self) -> tuple[float, float]:
        v, i, _, _ = self.bench.electrical_state(noisy=True)
        return v, i

    def close(self):
        self.bench.set_output(False)
        self.bench.set_supply_voltage(0.0)
        self.closed = True


def discover_virtual() -> VirtualPcbSupply:
    device = VirtualPcbSupply(VIRTUAL_BENCH)
    device.identify()
    return device
