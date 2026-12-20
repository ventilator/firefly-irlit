// Universal ESM loader & typed-array wrapper for Firefly's pure-Rust WASM backend
// (`web/wasm/firefly_wasm.wasm`, compiled from `rust-wasm/` for `wasm32-unknown-unknown`).
// Works identically in Safari/WebKit (iOS/iPadOS/macOS), Chromium, Firefox, Web Workers, and Node.js.

import { packF32Uncompressed, registerF32WasmCodec } from "./f32-maps.js";

const textDecoder = new TextDecoder();

const YUV_FORMAT_CODES = {
  NV12: 0,
  I420: 1,
  I422: 2,
  I444: 3,
};

let cachedBackend = null;
let loadingPromise = null;

async function defaultLoadWasmBytes(wasmUrl) {
  if (wasmUrl.protocol === "file:") {
    const [{ readFile }, { fileURLToPath }] = await Promise.all([
      import("node:fs/promises"),
      import("node:url"),
    ]);
    return await readFile(fileURLToPath(wasmUrl));
  }
  const response = await fetch(wasmUrl);
  if (!response.ok) {
    throw new Error(`Failed to fetch ${wasmUrl} (${response.status}).`);
  }
  return new Uint8Array(await response.arrayBuffer());
}

export class FireflyWasmBackend {
  constructor(instance) {
    this.instance = instance;
    this.exports = instance.exports;
    if (typeof this.exports.wasm_abi_version !== "function" || this.exports.wasm_abi_version() !== 1) {
      throw new Error("Incompatible firefly_wasm ABI version.");
    }
  }

  _lastError(fallback = "WASM backend operation failed.") {
    const ptr = this.exports.wasm_last_error_ptr() >>> 0;
    const len = this.exports.wasm_last_error_len() >>> 0;
    if (!ptr || !len) return fallback;
    const bytes = new Uint8Array(this.exports.memory.buffer, ptr, len);
    return textDecoder.decode(bytes) || fallback;
  }

  _alloc(byteLength) {
    if (byteLength <= 0) return { ptr: 0, size: 0 };
    const ptr = this.exports.wasm_alloc(byteLength) >>> 0;
    if (!ptr) throw new Error(`WASM out of memory allocating ${byteLength} bytes.`);
    return { ptr, size: byteLength };
  }

  _free(alloc) {
    if (alloc && alloc.ptr && alloc.size > 0) {
      this.exports.wasm_free(alloc.ptr, alloc.size);
    }
  }

  _copyInBytes(u8) {
    const src = u8 instanceof Uint8Array ? u8 : new Uint8Array(u8);
    const alloc = this._alloc(src.byteLength);
    if (alloc.size > 0) {
      new Uint8Array(this.exports.memory.buffer, alloc.ptr, src.byteLength).set(src);
    }
    return alloc;
  }

  _copyInF32(f32) {
    const src = f32 instanceof Float32Array ? f32 : Float32Array.from(f32);
    const alloc = this._alloc(src.byteLength);
    if (alloc.size > 0) {
      new Float32Array(this.exports.memory.buffer, alloc.ptr, src.length).set(src);
    }
    return alloc;
  }

  _copyInF64(f64) {
    const src = f64 instanceof Float64Array ? f64 : Float64Array.from(f64);
    const alloc = this._alloc(src.byteLength);
    if (alloc.size > 0) {
      new Float64Array(this.exports.memory.buffer, alloc.ptr, src.length).set(src);
    }
    return alloc;
  }

  _copyInU32(u32) {
    const src = u32 instanceof Uint32Array ? u32 : Uint32Array.from(u32);
    const alloc = this._alloc(src.byteLength);
    if (alloc.size > 0) {
      new Uint32Array(this.exports.memory.buffer, alloc.ptr, src.length).set(src);
    }
    return alloc;
  }

  _readOutputBytes() {
    const ptr = this.exports.wasm_output_bytes_ptr() >>> 0;
    const len = this.exports.wasm_output_bytes_len() >>> 0;
    return new Uint8Array(this.exports.memory.buffer, ptr, len).slice();
  }

  _readOutputF32() {
    const ptr = this.exports.wasm_output_f32_ptr() >>> 0;
    const len = this.exports.wasm_output_f32_len() >>> 0;
    return new Float32Array(this.exports.memory.buffer, ptr, len).slice();
  }

  _readOutputF64() {
    const ptr = this.exports.wasm_output_f64_ptr() >>> 0;
    const len = this.exports.wasm_output_f64_len() >>> 0;
    return new Float64Array(this.exports.memory.buffer, ptr, len).slice();
  }

  _parseSummaryFromF64(meta, offset = 0) {
    const hasPeak = meta[offset] !== 0;
    const peakAmplitude = hasPeak ? meta[offset + 1] : null;
    const peakX = hasPeak ? Math.round(meta[offset + 2]) : null;
    const peakY = hasPeak ? Math.round(meta[offset + 3]) : null;
    const hasPeakPhase = meta[offset + 4] !== 0;
    const peakPhase = hasPeakPhase ? meta[offset + 5] : null;
    const medNoise = meta[offset + 6];
    const medUnc = meta[offset + 7];
    const medDrift = meta[offset + 8];
    const validPhasePercent = meta[offset + 9];
    const hotspotCount = Math.max(0, Math.round(meta[offset + 10]));
    const hotspots = [];
    let cursor = offset + 11;
    for (let i = 0; i < hotspotCount && cursor + 8 < meta.length; i++, cursor += 9) {
      hotspots.push({
        x: Math.round(meta[cursor]),
        y: Math.round(meta[cursor + 1]),
        w: Math.round(meta[cursor + 2]),
        h: Math.round(meta[cursor + 3]),
        pixels: Math.round(meta[cursor + 4]),
        amplitude: meta[cursor + 5],
        phase: meta[cursor + 6],
        peak: meta[cursor + 7],
        snr: meta[cursor + 8],
      });
    }
    return {
      peakAmplitude,
      peakXY: hasPeak ? [peakX, peakY] : null,
      peakPhase,
      medianNoise: Number.isFinite(medNoise) ? medNoise : null,
      medianAmplitudeUncertainty: Number.isFinite(medUnc) ? medUnc : null,
      medianDriftADCPerSecond: Number.isFinite(medDrift) ? medDrift : null,
      validPhasePercent,
      hotspots,
    };
  }

  // --- Stateful Lock-In Session (used by lockin-worker.js) ---

  beginCold(width = 256, height = 192) {
    const rc = this.exports.wasm_cold_begin(width >>> 0, height >>> 0);
    if (rc < 0) throw new Error(this._lastError());
    return { ok: true };
  }

  coldFrame(tSec, frame) {
    const alloc = this._copyInF32(frame);
    try {
      const frames = this.exports.wasm_cold_add_frame(Number(tSec) || 0, alloc.ptr, frame.length >>> 0);
      if (frames < 0) throw new Error(this._lastError());
      return frames;
    } finally {
      this._free(alloc);
    }
  }

  finalizeCold(width = 256, height = 192) {
    const rc = this.exports.wasm_cold_finalize();
    if (rc < 0) throw new Error(this._lastError());
    const n = width * height;
    const outF32 = this._readOutputF32();
    const meta = this._readOutputF64();
    return {
      cold: outF32.slice(0, n),
      noise: outF32.slice(n, 2 * n),
      frames: Math.round(meta[0]),
      coldNoise: meta[1],
      coldDrift: meta[2],
      duration: meta[3],
    };
  }

  startRun({ width = 256, height = 192, frequency = 0.5, duration = 10, cold, excludedPixelIndices = [] }) {
    const coldAlloc = this._copyInF32(cold);
    const exclAlloc = excludedPixelIndices.length ? this._copyInU32(excludedPixelIndices) : { ptr: 0, size: 0 };
    try {
      const rc = this.exports.wasm_lockin_start(
        width >>> 0,
        height >>> 0,
        Number(frequency) || 0.5,
        Number(duration) || 10,
        coldAlloc.ptr,
        cold.length >>> 0,
        exclAlloc.ptr,
        excludedPixelIndices.length >>> 0,
      );
      if (rc < 0) throw new Error(this._lastError());
      return { started: true };
    } finally {
      this._free(exclAlloc);
      this._free(coldAlloc);
    }
  }

  runFrame(tSec, frame) {
    const alloc = this._copyInF32(frame);
    try {
      const samples = this.exports.wasm_lockin_add_frame(Number(tSec) || 0, alloc.ptr, frame.length >>> 0);
      if (samples < 0) throw new Error(this._lastError());
      const meta = this._readOutputF64();
      return { samples, centerDelta: meta[1] ?? 0 };
    } finally {
      this._free(alloc);
    }
  }

  evaluate(width = 256, height = 192) {
    const rc = this.exports.wasm_lockin_evaluate();
    if (rc < 0) throw new Error(this._lastError());
    if (rc === 0) return null;
    const n = width * height;
    const flat = this._readOutputF32();
    const meta = this._readOutputF64();
    const names = ["cold", "delta", "amplitude", "phase", "inphase", "quadrature", "noise", "snr", "drift"];
    const maps = {};
    for (let i = 0; i < names.length; i++) {
      maps[names[i]] = flat.slice(i * n, (i + 1) * n);
    }
    return {
      samples: Math.round(meta[0]),
      validPixelPercent: meta[1],
      summary: this._parseSummaryFromF64(meta, 2),
      maps,
    };
  }

  // --- Stateless Analysis, Decoding & Filtering ---

  summarizeMaps(maps, uncertainty = null, width = 256, height = 192) {
    const n = width * height;
    const hasUnc = uncertainty && uncertainty.length >= n ? 1 : 0;
    const planes = new Float32Array((hasUnc ? 8 : 7) * n);
    planes.set(maps.amplitude, 0);
    planes.set(maps.phase, n);
    planes.set(maps.inphase, 2 * n);
    planes.set(maps.quadrature, 3 * n);
    planes.set(maps.noise, 4 * n);
    planes.set(maps.snr, 5 * n);
    planes.set(maps.drift, 6 * n);
    if (hasUnc) planes.set(uncertainty, 7 * n);
    const alloc = this._copyInF32(planes);
    try {
      const rc = this.exports.wasm_summarize_maps(alloc.ptr, planes.length, hasUnc, width, height);
      if (rc < 0) throw new Error(this._lastError());
      return this._parseSummaryFromF64(this._readOutputF64(), 0);
    } finally {
      this._free(alloc);
    }
  }

  timingQuality(frequency, edgesOrBrackets, maybeJitters = null) {
    let brackets;
    let jitters;
    if (Array.isArray(edgesOrBrackets) && edgesOrBrackets.length && typeof edgesOrBrackets[0] === "object") {
      brackets = Float64Array.from(edgesOrBrackets, (e) => Number(e.bracket) || 0);
      jitters = Float64Array.from(edgesOrBrackets, (e) => Number(e.jitter) || 0);
    } else {
      brackets = edgesOrBrackets;
      jitters = maybeJitters;
    }
    if (!brackets?.length || brackets.length !== jitters?.length) return null;
    const bAlloc = this._copyInF64(brackets);
    const jAlloc = this._copyInF64(jitters);
    try {
      const rc = this.exports.wasm_timing_quality(Number(frequency), bAlloc.ptr, jAlloc.ptr, brackets.length);
      if (rc <= 0) return null;
      const meta = this._readOutputF64();
      const exploratory = meta[4] !== 0;
      return {
        maxReadbackBracketSeconds: meta[0],
        serialRelativePhaseBoundDegrees: meta[1],
        maxScheduleErrorDegrees: meta[2],
        nominalFramesPerCycle: meta[3],
        absolutePhaseValidated: false,
        assessment: exploratory
          ? "Exploratory phase: serial timing or sampling exceeds 5-degree / 10-frame guideline."
          : "Serial timing meets 5-degree guideline; absolute phase still unvalidated.",
        limitation: "Bracket bounds command acknowledgement, not analog settling. Camera exposure/transport delay is unmeasured; no hardware synchronization.",
      };
    } finally {
      this._free(jAlloc);
      this._free(bAlloc);
    }
  }

  decodeWebcamYuv16(bytes, planes, format, width = 256, height = 192) {
    const code = YUV_FORMAT_CODES[format];
    if (code === undefined) throw new Error(`Unsupported YUV format: ${format}`);
    const [y, u, v] = planes;
    const alloc = this._copyInBytes(bytes);
    try {
      const rc = this.exports.wasm_decode_yuv16(
        alloc.ptr,
        bytes.byteLength,
        y.offset >>> 0,
        y.stride >>> 0,
        (u?.offset ?? 0) >>> 0,
        (u?.stride ?? 0) >>> 0,
        (v?.offset ?? 0) >>> 0,
        (v?.stride ?? 0) >>> 0,
        code,
        width >>> 0,
        height >>> 0,
      );
      if (rc < 0) throw new Error(this._lastError());
      return this._readOutputF32();
    } finally {
      this._free(alloc);
    }
  }

  decodeLuminance8Bit(bytes, stride, format = "RGBA", width = 256, height = 192) {
    const isBgra = format.startsWith("BGR") ? 1 : 0;
    const alloc = this._copyInBytes(bytes);
    try {
      const rc = this.exports.wasm_decode_rgba8(
        alloc.ptr,
        bytes.byteLength,
        stride >>> 0,
        isBgra,
        width >>> 0,
        height >>> 0,
      );
      if (rc < 0) throw new Error(this._lastError());
      return this._readOutputF32();
    } finally {
      this._free(alloc);
    }
  }

  flatField(frame, reference) {
    const fAlloc = this._copyInF32(frame);
    const rAlloc = this._copyInF32(reference);
    try {
      const rc = this.exports.wasm_flat_field(fAlloc.ptr, rAlloc.ptr, frame.length >>> 0);
      if (rc < 0) throw new Error(this._lastError());
      return this._readOutputF32();
    } finally {
      this._free(rAlloc);
      this._free(fAlloc);
    }
  }

  medianFilter3x3(frame, width = 256, height = 192) {
    if (frame.length < width * height) throw new Error("Frame buffer smaller than width*height.");
    const alloc = this._copyInF32(frame);
    try {
      const rc = this.exports.wasm_median_filter_3x3(alloc.ptr, width >>> 0, height >>> 0);
      if (rc < 0) throw new Error(this._lastError());
      return this._readOutputF32();
    } finally {
      this._free(alloc);
    }
  }

  unwrapHighByte(frame, width = 256, height = 192, passes = 2) {
    if (frame.length < width * height) throw new Error("Frame buffer smaller than width*height.");
    const alloc = this._copyInF32(frame);
    try {
      const rc = this.exports.wasm_unwrap_high_byte(alloc.ptr, width >>> 0, height >>> 0, passes >>> 0);
      if (rc < 0) throw new Error(this._lastError());
      return this._readOutputF32();
    } finally {
      this._free(alloc);
    }
  }

  // --- Synchronous FFM1 `.f32.gz` & Lossless RGBA PNG Codecs ---

  encodeF32Gz(planesOrFlat, arg2 = 192, arg3 = 256, arg4 = undefined, level = 6) {
    const raw = packF32Uncompressed(planesOrFlat, arg2, arg3, arg4);
    const view = new DataView(raw.buffer, raw.byteOffset, 16);
    const channels = view.getUint32(4, true);
    const height = view.getUint32(8, true);
    const width = view.getUint32(12, true);
    const bodyBytes = new Uint8Array(raw.buffer, raw.byteOffset + 16, raw.byteLength - 16);
    const alloc = this._copyInBytes(bodyBytes);
    try {
      const len = this.exports.wasm_encode_f32_gz(
        alloc.ptr,
        (bodyBytes.byteLength / 4) >>> 0,
        channels,
        height,
        width,
        level >>> 0,
      );
      if (len < 0) throw new Error(this._lastError());
      return this._readOutputBytes();
    } finally {
      this._free(alloc);
    }
  }

  decodeF32Gz(gzipped) {
    const u8 = gzipped instanceof Uint8Array ? gzipped : new Uint8Array(gzipped);
    const alloc = this._copyInBytes(u8);
    try {
      const rc = this.exports.wasm_decode_f32_gz(alloc.ptr, u8.byteLength >>> 0);
      if (rc < 0) throw new Error(this._lastError());
      const meta = this._readOutputF64();
      const channels = Math.round(meta[0]);
      const height = Math.round(meta[1]);
      const width = Math.round(meta[2]);
      const pixels = height * width;
      const data = this._readOutputF32();
      const planeList = Array.from({ length: channels }, (_, c) =>
        data.subarray(c * pixels, (c + 1) * pixels),
      );
      return { channels, planes: channels, planeList, height, width, data };
    } finally {
      this._free(alloc);
    }
  }

  encodePngRgba(rgbaBytes, width, height) {
    const u8 = rgbaBytes instanceof Uint8Array
      ? rgbaBytes
      : new Uint8Array(rgbaBytes.buffer, rgbaBytes.byteOffset, rgbaBytes.byteLength);
    const alloc = this._copyInBytes(u8);
    try {
      const len = this.exports.wasm_encode_png_rgba(alloc.ptr, u8.byteLength >>> 0, width >>> 0, height >>> 0);
      if (len < 0) throw new Error(this._lastError());
      return this._readOutputBytes();
    } finally {
      this._free(alloc);
    }
  }
}

export function getFireflyWasmSync() {
  return cachedBackend;
}

export async function loadFireflyWasm(wasmBytesOrUrl = null) {
  if (!wasmBytesOrUrl && cachedBackend) return cachedBackend;
  if (!wasmBytesOrUrl && loadingPromise) return await loadingPromise;

  const instantiate = async () => {
    let bytes;
    if (wasmBytesOrUrl instanceof Uint8Array || wasmBytesOrUrl instanceof ArrayBuffer) {
      bytes = wasmBytesOrUrl;
    } else {
      const url = wasmBytesOrUrl instanceof URL
        ? wasmBytesOrUrl
        : new URL(wasmBytesOrUrl || "./wasm/firefly_wasm.wasm", import.meta.url);
      bytes = await defaultLoadWasmBytes(url);
    }
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const backend = new FireflyWasmBackend(instance);
    if (!wasmBytesOrUrl) {
      cachedBackend = backend;
      registerF32WasmCodec(backend);
    }
    return backend;
  };

  if (wasmBytesOrUrl) return await instantiate();
  loadingPromise = instantiate().catch((err) => {
    loadingPromise = null;
    throw err;
  });
  return await loadingPromise;
}
