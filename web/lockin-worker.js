// Web Worker running cold-reference integration and online HarmonicFit off the main thread.
// Prefers the compiled pure-Rust WebAssembly backend (`firefly_wasm.wasm`) for native-class
// throughput on iPadOS 17+ WebKit, Android, and desktop browsers, with automatic JS fallback.
// Speaks { id, type, payload } -> { id, ok, result, error } RPC with BrowserLockInTransport.
import { HarmonicFit, summarizeMaps } from "./lockin-math.js";
import { loadFireflyWasm } from "./wasm-backend.js";

let wasm = null;
const wasmReady = loadFireflyWasm()
  .then((instance) => {
    wasm = instance;
    return instance;
  })
  .catch(() => null);

let width = 256;
let height = 192;
let usingWasmSession = false;
let coldSum = null;
let coldSumSq = null;
let coldFirst = null;
let coldLast = null;
let coldFirstT = 0;
let coldLastT = 0;
let coldCount = 0;

let fit = null;
let coldRef = null;
let excluded = [];
let lastDelta = null;
let wasmRunSamples = 0;
let trace = [];

function resetCold(w, h) {
  width = w;
  height = h;
  coldCount = 0;
  if (wasm) {
    wasm.beginCold(w, h);
    usingWasmSession = true;
    coldSum = null;
    coldSumSq = null;
    coldFirst = null;
    coldLast = null;
    return;
  }
  usingWasmSession = false;
  const n = w * h;
  coldSum = new Float64Array(n);
  coldSumSq = new Float64Array(n);
  coldFirst = null;
  coldLast = null;
  coldFirstT = 0;
  coldLastT = 0;
}

function handleRpc(type, payload = {}) {
  if (type === "backendInfo") {
    return {
      result: {
        engine: wasm ? "rust-wasm" : "js-fallback",
        abiVersion: wasm ? 1 : 0,
      },
      transfer: [],
    };
  }

  if (type === "beginCold") {
    resetCold(payload.width || 256, payload.height || 192);
    return { result: { ok: true, engine: usingWasmSession ? "rust-wasm" : "js-fallback" }, transfer: [] };
  }

  if (type === "coldFrame") {
    if (!payload.frameBuffer) {
      return { result: { frames: coldCount }, transfer: [] };
    }
    const frame = new Float32Array(payload.frameBuffer);
    const tSec = Number(payload.tSec) || 0;
    if (usingWasmSession && wasm) {
      coldCount = wasm.coldFrame(tSec, frame);
      return { result: { frames: coldCount }, transfer: [] };
    }
    if (!coldSum) {
      return { result: { frames: coldCount }, transfer: [] };
    }
    const n = Math.min(coldSum.length, frame.length);
    for (let i = 0; i < n; i++) {
      const v = frame[i];
      coldSum[i] += v;
      coldSumSq[i] += v * v;
    }
    if (!coldFirst) {
      coldFirst = Float32Array.from(frame);
      coldFirstT = tSec;
    }
    coldLast = Float32Array.from(frame);
    coldLastT = tSec;
    coldCount++;
    return { result: { frames: coldCount }, transfer: [] };
  }

  if (type === "finalizeCold") {
    if (usingWasmSession && wasm) {
      const finalized = wasm.finalizeCold(width, height);
      coldRef = Float32Array.from(finalized.cold);
      return {
        result: {
          coldBuffer: finalized.cold.buffer,
          noiseBuffer: finalized.noise.buffer,
          frames: finalized.frames,
          coldNoise: finalized.coldNoise,
          coldDrift: finalized.coldDrift,
          duration: finalized.duration,
        },
        transfer: [finalized.cold.buffer, finalized.noise.buffer],
      };
    }
    if (!coldSum || coldCount < 2) {
      throw new Error(`Insufficient frames (${coldCount}) for cold reference.`);
    }
    const n = coldSum.length;
    const cold = new Float32Array(n);
    const stds = new Float32Array(n);
    let driftSum = 0;
    for (let i = 0; i < n; i++) {
      const mean = coldSum[i] / coldCount;
      cold[i] = mean;
      const variance = Math.max(0, (coldSumSq[i] - coldCount * mean * mean) / (coldCount - 1));
      stds[i] = Math.sqrt(variance);
      driftSum += coldLast[i] - coldFirst[i];
    }
    const sortedStd = Float64Array.from(stds).sort();
    const coldNoise = sortedStd[sortedStd.length >> 1];
    const duration = Math.max(0.04, coldLastT - coldFirstT);
    const coldDrift = (driftSum / n) / duration;
    coldRef = Float32Array.from(cold);
    return {
      result: {
        coldBuffer: cold.buffer,
        noiseBuffer: stds.buffer,
        frames: coldCount,
        coldNoise,
        coldDrift,
        duration,
      },
      transfer: [cold.buffer, stds.buffer],
    };
  }

  if (type === "startRun") {
    width = payload.width || 256;
    height = payload.height || 192;
    if (!payload.coldBuffer) throw new Error("Missing cold reference buffer for startRun.");
    coldRef = new Float32Array(payload.coldBuffer);
    excluded = Array.isArray(payload.excludedPixelIndices) ? payload.excludedPixelIndices : [];
    const frequency = Number(payload.frequency) || 0.5;
    const duration = Math.max(1 / frequency, Number(payload.duration) || 10);
    trace = [];
    wasmRunSamples = 0;
    if (wasm) {
      wasm.startRun({ width, height, frequency, duration, cold: coldRef, excludedPixelIndices: excluded });
      usingWasmSession = true;
      fit = null;
      lastDelta = null;
      return { result: { started: true, engine: "rust-wasm" }, transfer: [] };
    }
    usingWasmSession = false;
    fit = new HarmonicFit(width, height, frequency, duration);
    lastDelta = new Float32Array(width * height);
    return { result: { started: true, engine: "js-fallback" }, transfer: [] };
  }

  if (type === "runFrame") {
    if (!coldRef || !payload.frameBuffer) {
      return { result: { samples: usingWasmSession ? wasmRunSamples : (fit ? fit.count : 0) }, transfer: [] };
    }
    const frame = new Float32Array(payload.frameBuffer);
    const tSec = Number(payload.tSec) || 0;
    if (usingWasmSession && wasm) {
      const { samples, centerDelta } = wasm.runFrame(tSec, frame);
      wasmRunSamples = samples;
      trace.push([tSec, centerDelta, Number(payload.excitationV) || 0]);
      if (trace.length > 1500) trace.splice(0, trace.length - 1500);
      return { result: { samples }, transfer: [] };
    }
    if (!fit) {
      return { result: { samples: 0 }, transfer: [] };
    }
    const n = Math.min(width * height, frame.length);
    for (let i = 0; i < n; i++) {
      lastDelta[i] = frame[i] - coldRef[i];
    }
    fit.add(tSec, lastDelta);
    const centerIdx = (height >> 1) * width + (width >> 1);
    trace.push([tSec, lastDelta[centerIdx], Number(payload.excitationV) || 0]);
    if (trace.length > 1500) trace.splice(0, trace.length - 1500);
    return { result: { samples: fit.count }, transfer: [] };
  }

  if (type === "evaluate") {
    if (usingWasmSession && wasm) {
      if (wasmRunSamples <= 8 || !coldRef) {
        return { result: null, transfer: [] };
      }
      const evaluated = wasm.evaluate(width, height);
      if (!evaluated) {
        return { result: null, transfer: [] };
      }
      const mapBuffers = {
        cold: evaluated.maps.cold.buffer,
        delta: evaluated.maps.delta.buffer,
        amplitude: evaluated.maps.amplitude.buffer,
        phase: evaluated.maps.phase.buffer,
        inphase: evaluated.maps.inphase.buffer,
        quadrature: evaluated.maps.quadrature.buffer,
        noise: evaluated.maps.noise.buffer,
        snr: evaluated.maps.snr.buffer,
        drift: evaluated.maps.drift.buffer,
      };
      return {
        result: {
          samples: evaluated.samples,
          trace: trace.slice(-600),
          validPixelPercent: evaluated.validPixelPercent,
          summary: evaluated.summary,
          mapBuffers,
          engine: "rust-wasm",
        },
        transfer: Object.values(mapBuffers),
      };
    }

    if (!fit || !coldRef || fit.count <= 8) {
      return { result: null, transfer: [] };
    }
    let computed;
    try {
      computed = fit.maps();
    } catch {
      // Insufficient phase coverage early in the first half-cycle.
      return { result: null, transfer: [] };
    }
    for (const idx of excluded) {
      if (idx >= 0 && idx < width * height) {
        computed.amplitude[idx] = NaN;
        computed.phase[idx] = NaN;
        computed.inphase[idx] = NaN;
        computed.quadrature[idx] = NaN;
        computed.noise[idx] = NaN;
        computed.snr[idx] = NaN;
        computed.drift[idx] = NaN;
      }
    }
    const summary = summarizeMaps(computed, fit.lastUncertainty, width, height);
    const coldCopy = new Float32Array(coldRef);
    const deltaCopy = new Float32Array(lastDelta);
    const mapBuffers = {
      cold: coldCopy.buffer,
      delta: deltaCopy.buffer,
      amplitude: computed.amplitude.buffer,
      phase: computed.phase.buffer,
      inphase: computed.inphase.buffer,
      quadrature: computed.quadrature.buffer,
      noise: computed.noise.buffer,
      snr: computed.snr.buffer,
      drift: computed.drift.buffer,
    };
    const transfer = Object.values(mapBuffers);
    const totalPixels = width * height;
    const validPixelPercent = totalPixels > 0 ? (100 * (totalPixels - excluded.length)) / totalPixels : 100;
    return {
      result: {
        samples: fit.count,
        trace: trace.slice(-600),
        validPixelPercent,
        summary,
        mapBuffers,
        engine: "js-fallback",
      },
      transfer,
    };
  }

  throw new Error(`Unknown lock-in worker command: ${type}`);
}

let rpcChain = Promise.resolve();

self.addEventListener("message", (event) => {
  const { id, type, payload } = event.data || {};
  rpcChain = rpcChain.then(async () => {
    await wasmReady;
    try {
      const { result, transfer } = handleRpc(type, payload);
      self.postMessage({ id, ok: true, result }, transfer);
    } catch (error) {
      self.postMessage({ id, ok: false, error: error.message || String(error) });
    }
  });
});
