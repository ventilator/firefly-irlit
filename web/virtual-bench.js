// Physically coupled virtual PCB thermal camera + 3.3 V / 10 mA bench supply model.
// Calibrated to real T2S+ sensor recordings (cold ~6310 ADC, residual noise ~2.35 ADC RMS,
// slow drift ~0.02 ADC/s) and driven in real time by instantaneous supply power P(t) = V(t) * I(t).

export const VIRTUAL_WIDTH = 256;
export const VIRTUAL_HEIGHT = 192;
export const VIRTUAL_PIXELS = VIRTUAL_WIDTH * VIRTUAL_HEIGHT;

// 3.3 V across 330 Ohm = 10.00 mA (33.0 mW).
export const DEMO_LOAD_OHM = 330.0;
export const DEMO_DEFAULT_VOLTAGE = 3.3;
export const DEMO_DEFAULT_CURRENT_LIMIT = 0.02; // 20 mA limit so 10 mA runs in CV without clipping
export const DEMO_CAPACITANCE_FARADS = 100e-6; // 100 uF for standalone DPS-150P capacitance demo

// Calibrated T2S+ detector noise & drift (matches examples/*/maps.f32.gz: median noise 2.30-2.51 ADC).
export const SENSOR_PIXEL_NOISE_ADC = 2.30;
export const SENSOR_COMMON_JITTER_ADC = 0.45;
export const SENSOR_DRIFT_ADC_PER_SEC = 0.02;

// Hotspot 1: U1 exposed QFN die / shunt (fast single-pole RC, small phase lag ~14 deg @ 0.5 Hz).
// Hotspot 2: U2 encapsulated regulator package (2-stage diffusive RC, large phase lag ~92 deg @ 0.5 Hz).
export const HOTSPOTS = Object.freeze([
  {
    id: "u1",
    label: "U1 (fast shallow die)",
    x: 92,
    y: 88,
    sigmaPx: 4.5,
    gainAdcPerWatt: 420.0,
    tau1Sec: 0.08,
    tau2Sec: 0.0,
  },
  {
    id: "u2",
    label: "U2 (encapsulated IC)",
    x: 168,
    y: 108,
    sigmaPx: 6.5,
    gainAdcPerWatt: 540.0,
    tau1Sec: 0.36,
    tau2Sec: 0.30,
  },
]);

export function createPrng(seed = 0x5eed1234) {
  let state = seed >>> 0;
  const uniform = () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  let spare = null;
  const normal = () => {
    if (spare !== null) {
      const val = spare;
      spare = null;
      return val;
    }
    const u1 = Math.max(1e-12, uniform());
    const u2 = uniform();
    const mag = Math.sqrt(-2.0 * Math.log(u1));
    const ang = 2.0 * Math.PI * u2;
    spare = mag * Math.sin(ang);
    return mag * Math.cos(ang);
  };
  return { uniform, normal };
}

function addRect(scene, x0, y0, w, h, deltaAdc) {
  const xStart = Math.max(0, Math.floor(x0));
  const yStart = Math.max(0, Math.floor(y0));
  const xEnd = Math.min(VIRTUAL_WIDTH, Math.ceil(x0 + w));
  const yEnd = Math.min(VIRTUAL_HEIGHT, Math.ceil(y0 + h));
  for (let y = yStart; y < yEnd; y++) {
    const row = y * VIRTUAL_WIDTH;
    for (let x = xStart; x < xEnd; x++) {
      scene[row + x] += deltaAdc;
    }
  }
}

export function buildPcbColdScene() {
  const scene = new Float32Array(VIRTUAL_PIXELS);
  // Bench background around PCB ~6278 ADC; FR-4 board ~6310 ADC (median ~6314 ADC).
  for (let y = 0; y < VIRTUAL_HEIGHT; y++) {
    const onBoardY = y >= 14 && y < VIRTUAL_HEIGHT - 14;
    for (let x = 0; x < VIRTUAL_WIDTH; x++) {
      const onBoardX = x >= 16 && x < VIRTUAL_WIDTH - 16;
      const idx = y * VIRTUAL_WIDTH + x;
      if (!onBoardX || !onBoardY) {
        scene[idx] = 6278.0 + 3.0 * Math.sin(x * 0.08) * Math.cos(y * 0.08);
      } else {
        const weave = 2.8 * Math.sin(x * 0.65) * Math.sin(y * 0.65)
          + 4.5 * Math.cos((x + y) * 0.045);
        scene[idx] = 6310.0 + weave;
      }
    }
  }

  // PCB board outline bevel
  addRect(scene, 16, 14, 224, 2, 28);
  addRect(scene, 16, 176, 224, 2, 28);
  addRect(scene, 16, 16, 2, 160, 28);
  addRect(scene, 238, 16, 2, 160, 28);

  // Copper power/ground traces connecting J1 -> U1 -> passives -> U2
  addRect(scene, 34, 86, 58, 3, 52);    // +3V3 rail to U1
  addRect(scene, 34, 102, 134, 3, 46);  // GND return bus
  addRect(scene, 92, 87, 76, 3, 50);    // interconnect U1 -> U2
  addRect(scene, 128, 66, 3, 42, 42);   // decoupling branch
  addRect(scene, 64, 102, 3, 28, 42);   // sense branch

  // Left 2-pin power header J1
  addRect(scene, 26, 78, 12, 34, 95);
  addRect(scene, 29, 83, 6, 7, 150);
  addRect(scene, 29, 99, 6, 7, 150);

  // U1 package (QFN-16 centered at 92, 88) + pin pads
  addRect(scene, 81, 77, 22, 22, 118);
  addRect(scene, 86, 82, 12, 12, 38);
  for (let k = -2; k <= 2; k++) {
    addRect(scene, 78, 87 + k * 4, 3, 2, 175);
    addRect(scene, 103, 87 + k * 4, 3, 2, 175);
    addRect(scene, 91 + k * 4, 74, 2, 3, 175);
    addRect(scene, 91 + k * 4, 99, 2, 3, 175);
  }

  // U2 package (SOIC-8 / regulator centered at 168, 108) + gull-wing leads
  addRect(scene, 153, 97, 30, 22, 136);
  addRect(scene, 159, 102, 18, 12, 32);
  for (let k = 0; k < 4; k++) {
    const lx = 156 + k * 7;
    addRect(scene, lx, 93, 3, 4, 185);
    addRect(scene, lx, 119, 3, 4, 185);
  }

  // Passive SMD components (C1, C2, R1)
  addRect(scene, 124, 60, 10, 6, 130);
  addRect(scene, 124, 60, 2, 6, 95);
  addRect(scene, 132, 60, 2, 6, 95);

  addRect(scene, 132, 124, 10, 6, 125);
  addRect(scene, 132, 124, 2, 6, 90);
  addRect(scene, 140, 124, 2, 6, 90);

  addRect(scene, 60, 128, 11, 6, 135);

  // 4 corner mounting holes (copper annulus + dark bore)
  for (const [cx, cy] of [[28, 26], [228, 26], [28, 166], [228, 166]]) {
    for (let y = cy - 8; y <= cy + 8; y++) {
      for (let x = cx - 8; x <= cx + 8; x++) {
        const r = Math.hypot(x - cx, y - cy);
        const idx = y * VIRTUAL_WIDTH + x;
        if (r <= 3.3) scene[idx] = 6268.0;
        else if (r <= 7.2) scene[idx] = 6495.0;
      }
    }
  }

  return scene;
}

export function buildHotspotSpatialKernels() {
  return HOTSPOTS.map((spot) => {
    const kernel = new Float32Array(VIRTUAL_PIXELS);
    const inv2Sigma2 = 1.0 / (2.0 * spot.sigmaPx * spot.sigmaPx);
    const radius = Math.ceil(spot.sigmaPx * 4.2);
    const x0 = Math.max(0, spot.x - radius);
    const x1 = Math.min(VIRTUAL_WIDTH - 1, spot.x + radius);
    const y0 = Math.max(0, spot.y - radius);
    const y1 = Math.min(VIRTUAL_HEIGHT - 1, spot.y + radius);
    const indices = [];
    const weights = [];
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const d2 = (x - spot.x) ** 2 + (y - spot.y) ** 2;
        const w = Math.exp(-d2 * inv2Sigma2);
        if (w >= 1e-3) {
          const idx = y * VIRTUAL_WIDTH + x;
          kernel[idx] = w;
          indices.push(idx);
          weights.push(w);
        }
      }
    }
    return {
      ...spot,
      kernel,
      indices: Int32Array.from(indices),
      weights: Float32Array.from(weights),
    };
  });
}

export class VirtualPcbBench {
  constructor({ seed = 0x5eed1234 } = {}) {
    this.prng = createPrng(seed);
    this.coldScene = buildPcbColdScene();
    this.kernels = buildHotspotSpatialKernels();
    this.loadResistanceOhm = DEMO_LOAD_OHM;
    this.setVoltage = 0.0;
    this.currentLimit = DEMO_DEFAULT_CURRENT_LIMIT;
    this.outputEnabled = false;
    this.ovp = 15.0;
    this.ocp = 0.5;
    this.opp = 10.0;
    this.protection = "";

    // Thermal RC state [u1, u2_stageA, u2_stageB] in ADC counts at peak center
    this.u1Adc = 0.0;
    this.u2StageAAdc = 0.0;
    this.u2Adc = 0.0;
    this.elapsedSec = 0.0;
    this.lastStepMs = null;
  }

  resetThermalState() {
    this.u1Adc = 0.0;
    this.u2StageAAdc = 0.0;
    this.u2Adc = 0.0;
    this.elapsedSec = 0.0;
    this.lastStepMs = null;
  }

  electricalState({ noisy = false } = {}) {
    if (!this.outputEnabled || this.protection || this.setVoltage <= 0) {
      const vNoise = noisy ? this.prng.normal() * 1.5e-4 : 0;
      const iNoise = noisy ? this.prng.normal() * 1.5e-8 : 0;
      return {
        outputVoltage: Math.max(0, vNoise),
        outputCurrent: Math.max(0, iNoise),
        powerWatts: 0.0,
        compliance: false,
        mode: "CV",
      };
    }
    const idealCurrent = this.setVoltage / this.loadResistanceOhm;
    const compliance = idealCurrent > this.currentLimit + 1e-9;
    const baseCurrent = compliance ? this.currentLimit : idealCurrent;
    const baseVoltage = compliance ? baseCurrent * this.loadResistanceOhm : this.setVoltage;
    const vOut = noisy ? Math.max(0, baseVoltage + this.prng.normal() * 3.5e-4) : baseVoltage;
    const iOut = noisy ? Math.max(0, baseCurrent + this.prng.normal() * 3.5e-6) : baseCurrent;
    return {
      outputVoltage: vOut,
      outputCurrent: iOut,
      powerWatts: baseVoltage * baseCurrent,
      compliance,
      mode: compliance ? "CC" : "CV",
    };
  }

  stepThermal(dtSec) {
    const dt = Math.max(0, Math.min(0.5, Number(dtSec) || 0));
    if (dt <= 0) return;
    const { powerWatts } = this.electricalState({ noisy: false });
    const [h1, h2] = HOTSPOTS;

    // Hotspot 1: exact 1-pole exponential integration dT1/dt = (G1*P - T1)/tau1
    const target1 = h1.gainAdcPerWatt * powerWatts;
    const a1 = Math.exp(-dt / h1.tau1Sec);
    this.u1Adc = target1 + (this.u1Adc - target1) * a1;

    // Hotspot 2: 2-stage cascaded RC diffusion dTa/dt = (G2*P - Ta)/tau2a, dTb/dt = (Ta - Tb)/tau2b
    const target2 = h2.gainAdcPerWatt * powerWatts;
    const subSteps = Math.max(1, Math.ceil(dt / 0.005));
    const h = dt / subSteps;
    const a2a = Math.exp(-h / h2.tau1Sec);
    const a2b = Math.exp(-h / h2.tau2Sec);
    let ta = this.u2StageAAdc;
    let tb = this.u2Adc;
    for (let s = 0; s < subSteps; s++) {
      const midA = target2 + (ta - target2) * Math.exp(-0.5 * h / h2.tau1Sec);
      ta = target2 + (ta - target2) * a2a;
      tb = midA + (tb - midA) * a2b;
    }
    this.u2StageAAdc = ta;
    this.u2Adc = tb;
    this.elapsedSec += dt;
  }

  renderCleanFrame() {
    const out = Float32Array.from(this.coldScene);
    const drift = SENSOR_DRIFT_ADC_PER_SEC * this.elapsedSec;
    if (drift !== 0) {
      for (let i = 0; i < VIRTUAL_PIXELS; i++) out[i] += drift;
    }
    const amps = [this.u1Adc, this.u2Adc];
    for (let k = 0; k < this.kernels.length; k++) {
      const amp = amps[k];
      if (Math.abs(amp) < 1e-6) continue;
      const { indices, weights } = this.kernels[k];
      for (let j = 0; j < indices.length; j++) {
        out[indices[j]] += amp * weights[j];
      }
    }
    return out;
  }

  nextFrame(dtSec = null, nowMs = (typeof performance !== "undefined" ? performance.now() : Date.now())) {
    let dt = dtSec;
    if (dt === null || dt === undefined) {
      dt = this.lastStepMs === null ? 0.04 : Math.max(0.001, Math.min(0.25, (nowMs - this.lastStepMs) / 1000));
    }
    this.lastStepMs = nowMs;
    this.stepThermal(dt);

    const frame = this.renderCleanFrame();
    const commonOffset = this.prng.normal() * SENSOR_COMMON_JITTER_ADC;
    for (let i = 0; i < VIRTUAL_PIXELS; i++) {
      frame[i] += commonOffset + this.prng.normal() * SENSOR_PIXEL_NOISE_ADC;
    }
    return frame;
  }
}

// Singleton bench shared between the browser virtual camera loop and virtual power supply driver.
export const virtualBench = new VirtualPcbBench();
