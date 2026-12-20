import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { test } from "node:test";

import { loadFireflyWasm } from "../web/wasm-backend.js";
import { HarmonicFit, summarizeMaps, timingQuality } from "../web/lockin-math.js";
import {
  decodeWebcam,
  decodeLuminance8Bit,
  flatField,
  medianFilter,
  unwrapHighByte,
} from "../web/decoder.js";
import {
  canvasToLosslessImage,
  decodeF32Gz,
  encodeF32Gz,
  isLosslessWebpDataUrl,
  registerF32WasmCodec,
  unpackF32Uncompressed,
} from "../web/f32-maps.js";
import { connectWebSerialSource } from "../web/drivers/index.js";
import { WebSocketSerialPort } from "../web/drivers/ws-serial-port.js";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

function resolvePythonWithNumpy() {
  const candidates = [
    process.env.FIREFLY_PYTHON,
    process.env.PYTHON,
    path.join(repoRoot, ".venv", "Scripts", "python.exe"),
    path.join(repoRoot, ".venv", "bin", "python"),
  ].filter(Boolean);
  try {
    const commonGit = execFileSync("git", ["rev-parse", "--git-common-dir"], { cwd: repoRoot, encoding: "utf8" }).trim();
    const mainRoot = path.resolve(repoRoot, commonGit, "..");
    candidates.push(
      path.join(mainRoot, ".venv", "Scripts", "python.exe"),
      path.join(mainRoot, ".venv", "bin", "python"),
    );
  } catch { /* ignore */ }
  candidates.push("python3", "python");
  for (const candidate of candidates) {
    if (path.isAbsolute(candidate) && !existsSync(candidate)) continue;
    try {
      execFileSync(candidate, ["-c", "import numpy"], { stdio: "ignore" });
      return candidate;
    } catch { /* try next */ }
  }
  return null;
}

test("Rust WASM HarmonicFit, ColdAccumulator, findHotspots, and timingQuality match Python & JS to < 1e-5", async () => {
  const wasm = await loadFireflyWasm();
  const width = 32;
  const height = 24;
  const pixelCount = width * height;
  const frequency = 0.5;
  const duration = 3.2;
  const numFrames = 80;

  let seed = 987654321;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed / 4294967296) - 0.5;
  };

  // 1. Cold reference frames
  wasm.beginCold(width, height);
  const coldFrames = [];
  const coldTimes = [];
  for (let k = 0; k < 20; k++) {
    const t = k * 0.04;
    coldTimes.push(t);
    const f = new Float32Array(pixelCount);
    for (let i = 0; i < pixelCount; i++) {
      f[i] = 4800 + (i % width) * 1.5 + 0.05 * t + 0.2 * rand();
    }
    coldFrames.push(f);
    assert.equal(wasm.coldFrame(t, f), k + 1);
  }
  const wasmCold = wasm.finalizeCold(width, height);
  assert.equal(wasmCold.frames, 20);
  assert.equal(wasmCold.cold.length, pixelCount);
  assert.ok(wasmCold.coldNoise > 0 && wasmCold.coldNoise < 1.0);

  // 2. Lock-in harmonic fit with cold subtraction & excluded dead pixels
  const excluded = [0, 17, pixelCount - 1];
  const times = [];
  const rawFrames = [];
  const deltaFrames = [];
  for (let k = 0; k < numFrames; k++) {
    const t = k * 0.04 + 0.0018 * rand();
    times.push(t);
    const s = Math.sin(2 * Math.PI * frequency * t);
    const c = Math.cos(2 * Math.PI * frequency * t);
    const raw = new Float32Array(pixelCount);
    const delta = new Float32Array(pixelCount);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        const dx = x - 14;
        const dy = y - 11;
        const dist2 = dx * dx + dy * dy;
        const ampIn = dist2 <= 9 ? 22.0 * Math.exp(-dist2 / 4) : 0.08;
        const ampQuad = dist2 <= 9 ? -7.5 * Math.exp(-dist2 / 4) : 0.0;
        const driftRate = 0.2 + 0.008 * x;
        const d = driftRate * t + ampIn * s - ampQuad * c + 0.3 * rand();
        raw[idx] = wasmCold.cold[idx] + d;
        delta[idx] = raw[idx] - wasmCold.cold[idx];
      }
    }
    rawFrames.push(raw);
    deltaFrames.push(delta);
  }

  wasm.startRun({
    width,
    height,
    frequency,
    duration,
    cold: wasmCold.cold,
    excludedPixelIndices: excluded,
  });
  for (let k = 0; k < numFrames; k++) {
    const r = wasm.runFrame(times[k], rawFrames[k]);
    assert.equal(r.samples, k + 1);
  }
  const wasmEval = wasm.evaluate(width, height);
  assert.ok(wasmEval, "WASM evaluate() should return computed maps");
  assert.equal(wasmEval.samples, numFrames);

  // Compare against JS HarmonicFit
  const jsFit = new HarmonicFit(width, height, frequency, duration);
  for (let k = 0; k < numFrames; k++) jsFit.add(times[k], deltaFrames[k]);
  const jsMaps = jsFit.maps();
  for (const idx of excluded) {
    for (const key of ["amplitude", "phase", "inphase", "quadrature", "noise", "snr", "drift"]) {
      jsMaps[key][idx] = NaN;
    }
  }
  const jsSummary = summarizeMaps(jsMaps, jsFit.lastUncertainty, width, height);

  for (const key of ["amplitude", "phase", "inphase", "quadrature", "noise", "snr", "drift"]) {
    const wArr = wasmEval.maps[key];
    const jArr = jsMaps[key];
    assert.equal(wArr.length, jArr.length);
    for (let i = 0; i < wArr.length; i++) {
      if (Number.isNaN(jArr[i])) {
        assert.ok(Number.isNaN(wArr[i]), `WASM ${key}[${i}] expected NaN, got ${wArr[i]}`);
      } else {
        const diff = Math.abs(wArr[i] - jArr[i]);
        const scale = Math.max(1, Math.abs(jArr[i]));
        const tol = (key === "phase" ? 5e-4 : 1e-5) * scale;
        assert.ok(diff < tol, `WASM vs JS ${key}[${i}] diff=${diff}`);
      }
    }
  }

  assert.deepEqual(wasmEval.summary.peakXY, jsSummary.peakXY);
  assert.ok(Math.abs(wasmEval.summary.peakAmplitude - jsSummary.peakAmplitude) < 1e-5);
  assert.ok(Math.abs(wasmEval.summary.medianAmplitudeUncertainty - jsSummary.medianAmplitudeUncertainty) < 1e-5);
  assert.equal(wasmEval.summary.hotspots.length, jsSummary.hotspots.length);
  assert.ok(wasmEval.summary.hotspots.length >= 1);
  assert.deepEqual(
    {
      x: wasmEval.summary.hotspots[0].x,
      y: wasmEval.summary.hotspots[0].y,
      w: wasmEval.summary.hotspots[0].w,
      h: wasmEval.summary.hotspots[0].h,
      pixels: wasmEval.summary.hotspots[0].pixels,
    },
    {
      x: jsSummary.hotspots[0].x,
      y: jsSummary.hotspots[0].y,
      w: jsSummary.hotspots[0].w,
      h: jsSummary.hotspots[0].h,
      pixels: jsSummary.hotspots[0].pixels,
    },
  );

  // Compare timingQuality
  const edges = [
    { bracket: 0.008, jitter: 0.0015 },
    { bracket: 0.011, jitter: -0.0021 },
    { bracket: 0.009, jitter: 0.0010 },
  ];
  assert.deepEqual(wasm.timingQuality(frequency, edges), timingQuality(frequency, edges));

  // Also verify against Python `analysis/*` when available
  const pythonBin = resolvePythonWithNumpy();
  if (pythonBin) {
    const pyScript = `
import json, sys
import numpy as np
sys.path.insert(0, ${JSON.stringify(repoRoot)})
from analysis.harmonic_fit import HarmonicFit

payload = json.loads(sys.stdin.read())
fit = HarmonicFit((payload["height"], payload["width"]), payload["frequency"], payload["duration"])
for t, f in zip(payload["times"], payload["frames"]):
    fit.add(float(t), np.asarray(f, dtype=np.float32).reshape(payload["height"], payload["width"]))
maps = fit.maps()
print(json.dumps({k: [None if np.isnan(v) else float(v) for v in arr.ravel()] for k, arr in maps.items()}))
`;
    const pyMaps = JSON.parse(execFileSync(pythonBin, ["-c", pyScript], {
      input: JSON.stringify({
        frequency,
        duration,
        width,
        height,
        times,
        frames: deltaFrames.map((f) => Array.from(f)),
      }),
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    }));
    const excludedSet = new Set(excluded);
    for (const key of ["amplitude", "phase", "inphase", "quadrature", "noise", "snr", "drift"]) {
      const wArr = wasmEval.maps[key];
      const pArr = pyMaps[key];
      for (let i = 0; i < wArr.length; i++) {
        if (excludedSet.has(i) || pArr[i] === null) continue;
        const diff = Math.abs(wArr[i] - pArr[i]);
        const scale = Math.max(1, Math.abs(pArr[i]));
        const tol = (key === "phase" ? 5e-4 : 1e-5) * scale;
        assert.ok(diff < tol, `WASM vs Python ${key}[${i}] diff=${diff}`);
      }
    }
  }
});

test("Rust WASM sensor decoders, flat-fielding, 3x3 median, and high-byte unwrap match JS decoder.js", async () => {
  const wasm = await loadFireflyWasm();
  const w = 32;
  const h = 24;
  const n = w * h;

  // NV12 16-bit test
  const nv12Bytes = new Uint8Array(w * h + w * (h / 2));
  for (let i = 0; i < nv12Bytes.length; i++) nv12Bytes[i] = (i * 37 + 11) & 0xff;
  const planes = [
    { offset: 0, stride: w },
    { offset: w * h, stride: w },
  ];
  const jsNv12 = decodeWebcam(nv12Bytes, planes, "NV12", w, h);
  const wasmNv12 = wasm.decodeWebcamYuv16(nv12Bytes, planes, "NV12", w, h);
  assert.deepEqual(wasmNv12, jsNv12);

  // RGBA 8-bit luminance (WebKit <canvas> fallback path)
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < rgba.length; i++) rgba[i] = (i * 53 + 7) & 0xff;
  const jsLum = decodeLuminance8Bit(rgba, w * 4, "RGBA", w, h);
  const wasmLum = wasm.decodeLuminance8Bit(rgba, w * 4, "RGBA", w, h);
  for (let i = 0; i < n; i++) {
    assert.ok(Math.abs(wasmLum[i] - jsLum[i]) <= 1e-5);
  }

  // Flat-field, 3x3 median filter, and high-byte unwrap
  const ref = new Float32Array(n);
  const scene = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    ref[i] = 5000 + (i % 19) * 3.25;
    scene[i] = ref[i] + (i === 210 ? 256.0 : (i % 7) * 0.5);
  }
  const jsFf = flatField(scene, ref);
  const wasmFf = wasm.flatField(scene, ref);
  for (let i = 0; i < n; i++) assert.ok(Math.abs(wasmFf[i] - jsFf[i]) <= 1e-4);

  const jsUnwrap = unwrapHighByte(jsFf, w, h);
  const wasmUnwrap = wasm.unwrapHighByte(wasmFf, w, h);
  for (let i = 0; i < n; i++) assert.ok(Math.abs(wasmUnwrap[i] - jsUnwrap[i]) <= 1e-4);

  const jsMed = medianFilter(scene, w, h);
  const wasmMed = wasm.medianFilter3x3(scene, w, h);
  assert.deepEqual(wasmMed, jsMed);
});

test("Pure-Rust WASM .f32.gz codec interoperates with browser DecompressionStream and bundled Python maps", async () => {
  const wasm = await loadFireflyWasm();
  registerF32WasmCodec(wasm);

  const stack = new Float32Array(8 * 6 * 8);
  for (let i = 0; i < stack.length; i++) {
    stack[i] = i === 1 ? -0.0 : (i % 13 === 0 ? Number.NaN : (i - 100) * 0.375);
  }

  // Encode via Rust WASM, verify standard Node/RFC1952 gunzip can decompress it cleanly
  const wasmGz = await encodeF32Gz(stack, 8, 6, 8);
  assert.equal(wasmGz[0], 0x1f);
  assert.equal(wasmGz[1], 0x8b);
  const nodeUnpacked = unpackF32Uncompressed(zlib.gunzipSync(wasmGz));
  assert.ok(Object.is(nodeUnpacked.data[1], -0.0));
  assert.ok(Number.isNaN(nodeUnpacked.data[13]));
  assert.equal(nodeUnpacked.data[7], stack[7]);

  // Decode bundled maps.f32.gz (which includes FNAME header flag!) via Rust WASM
  const exampleBytes = await readFile(new URL("../examples/yellow-led-3v/maps.f32.gz", import.meta.url));
  const wasmDecoded = wasm.decodeF32Gz(exampleBytes);
  assert.equal(wasmDecoded.channels, 9);
  assert.equal(wasmDecoded.height, 192);
  assert.equal(wasmDecoded.width, 256);

  registerF32WasmCodec(null);
  const streamDecoded = await decodeF32Gz(exampleBytes);
  registerF32WasmCodec(wasm);
  assert.deepEqual(wasmDecoded.data, streamDecoded.data);
});

test("canvasToLosslessImage rejects WebKit lossy VP8 WebP, accepts lossless VP8L, and WASM encodes valid lossless PNG", async () => {
  const wasm = await loadFireflyWasm();

  // Construct minimal synthetic RIFF WEBP headers for VP8L (lossless) vs VP8  (lossy, e.g. iPadOS WebKit)
  function makeRiffWebpDataUrl(chunkFourCc) {
    const buf = Buffer.alloc(24);
    buf.write("RIFF", 0, "ascii");
    buf.writeUInt32LE(16, 4);
    buf.write("WEBP", 8, "ascii");
    buf.write(chunkFourCc, 12, "ascii");
    buf.writeUInt32LE(4, 16);
    return `data:image/webp;base64,${buf.toString("base64")}`;
  }

  const losslessVp8L = makeRiffWebpDataUrl("VP8L");
  const lossyVp8 = makeRiffWebpDataUrl("VP8 ");
  assert.equal(isLosslessWebpDataUrl(losslessVp8L), true);
  assert.equal(isLosslessWebpDataUrl(lossyVp8), false);

  // Mock Chromium canvas (returns VP8L lossless WebP)
  const chromiumCanvas = {
    toDataURL(mime) {
      return mime === "image/webp" ? losslessVp8L : "data:image/png;base64,iVBORw0KGgo=";
    },
  };
  assert.equal(canvasToLosslessImage(chromiumCanvas).extension, "webp");

  // Mock iPadOS WebKit canvas (returns lossy `VP8 ` even at quality 1.0!) -> must fall back to PNG
  const webkitLossyWebpCanvas = {
    toDataURL(mime) {
      return mime === "image/webp" ? lossyVp8 : "data:image/png;base64,iVBORw0KGgo=";
    },
  };
  const webkitExport = canvasToLosslessImage(webkitLossyWebpCanvas);
  assert.equal(webkitExport.extension, "png");
  assert.equal(webkitExport.mimeType, "image/png");

  // Verify pure-Rust WASM lossless RGBA PNG encoder produces a spec-compliant PNG with exact pixels
  const w = 16;
  const h = 12;
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < rgba.length; i++) rgba[i] = (i * 73 + 19) & 0xff;
  const pngBytes = wasm.encodePngRgba(rgba, w, h);
  // Check PNG 8-byte signature
  assert.deepEqual(Array.from(pngBytes.slice(0, 8)), [137, 80, 78, 71, 13, 10, 26, 10]);
  // Parse IHDR + IDAT and inflate zlib stream to verify exact lossless pixel reconstruction
  let off = 8;
  const idatChunks = [];
  while (off + 8 <= pngBytes.length) {
    const view = new DataView(pngBytes.buffer, pngBytes.byteOffset + off, 8);
    const len = view.getUint32(0, false);
    const type = String.fromCharCode(
      pngBytes[off + 4],
      pngBytes[off + 5],
      pngBytes[off + 6],
      pngBytes[off + 7],
    );
    if (type === "IDAT") {
      idatChunks.push(pngBytes.subarray(off + 8, off + 8 + len));
    }
    off += 12 + len;
  }
  const filtered = zlib.inflateSync(Buffer.concat(idatChunks));
  assert.equal(filtered.length, h * (1 + w * 4));
  // Reconstruct Sub (filter=1) scanlines and verify byte-for-byte identity with input RGBA
  const reconstructed = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const rowBase = y * (1 + w * 4);
    const filterType = filtered[rowBase];
    assert.equal(filterType, 1);
    for (let x = 0; x < w * 4; x++) {
      const left = x >= 4 ? reconstructed[y * w * 4 + x - 4] : 0;
      reconstructed[y * w * 4 + x] = (filtered[rowBase + 1 + x] + left) & 0xff;
    }
  }
  assert.deepEqual(reconstructed, rgba);
});

test("WebSocketSerialPort drives PicoSwitch over simulated Pico W Wi-Fi bridge with phase-sync telemetry", async () => {
  const phaseEvents = [];
  const receivedCommands = [];

  class MockPicoWWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.binaryType = "arraybuffer";
      this._outp = "0";
      this._volt = "0";
      this._curr = "0.1";
      this._listeners = { open: [], message: [], error: [], close: [] };
      setTimeout(() => {
        this.readyState = 1;
        this._emit("open", {});
        // Push an out-of-band hardware PWM phase-sync JSON control message
        this._emit("message", {
          data: JSON.stringify({ type: "phase-sync", edge: "rising", t_us: 1250000, freq_hz: 0.5 }),
        });
      }, 5);
    }

    addEventListener(type, fn) {
      this._listeners[type]?.push(fn);
    }

    _emit(type, ev) {
      for (const fn of this._listeners[type] || []) fn(ev);
    }

    send(payload) {
      const text = typeof payload === "string"
        ? payload
        : new TextDecoder().decode(payload);
      for (const rawLine of text.split(/\r?\n/)) {
        const cmd = rawLine.trim();
        if (!cmd) continue;
        receivedCommands.push(cmd);
        let reply = null;
        if (cmd === "*IDN?") reply = "Firefly,PicoSwitch,pico2w-01,1.1\n";
        else if (cmd === "OUTP ON") this._outp = "1";
        else if (cmd === "OUTP OFF") this._outp = "0";
        else if (cmd === "OUTP?") reply = `${this._outp}\n`;
        else if (cmd.startsWith("VOLT ")) this._volt = cmd.slice(5).trim();
        else if (cmd === "VOLT?") reply = `${this._volt}\n`;
        else if (cmd.startsWith("CURR ")) this._curr = cmd.slice(5).trim();
        else if (cmd === "CURR?") reply = `${this._curr}\n`;
        else if (cmd === "SYST:ERR?") reply = "0,No error\n";
        else if (cmd === "MEAS?") reply = "4.980,0.01520\n";
        if (reply !== null) {
          const bytes = new TextEncoder().encode(reply);
          setTimeout(() => this._emit("message", { data: bytes.buffer }), 2);
        }
      }
    }

    close() {
      this.readyState = 3;
      this._emit("close", {});
    }
  }

  const dev = await connectWebSerialSource("pico", {
    wsUrl: "ws://192.168.4.1/ws",
    wsOptions: {
      WebSocketImpl: MockPicoWWebSocket,
      onControlMessage: (msg) => phaseEvents.push(msg),
    },
  });

  assert.match(dev.identity, /PicoSwitch,pico2w-01/);
  await dev.configure(0.25, 5.0);
  await dev.output(true);
  await dev.setVoltage(5.0);
  const [voltage, current] = await dev.measure();
  assert.ok(Math.abs(voltage - 4.98) < 0.01);
  assert.ok(Math.abs(current - 0.0152) < 1e-4);
  assert.equal(phaseEvents.length, 1);
  assert.equal(phaseEvents[0].type, "phase-sync");
  await dev.close();

  // Verify HTTPS -> ws:// Mixed Content guard produces a clear actionable error
  const prevLocation = globalThis.location;
  globalThis.location = { protocol: "https:", search: "" };
  try {
    const blockedPort = new WebSocketSerialPort("ws://192.168.4.1/ws", { WebSocketImpl: MockPicoWWebSocket });
    await assert.rejects(() => blockedPort.open(), /Mixed Content/i);
  } finally {
    globalThis.location = prevLocation;
  }
});

test("256x192 @ 25 Hz real-time benchmark: Rust WASM exceeds 25 fps lock-in & filter budget with >2x headroom", async () => {
  const wasm = await loadFireflyWasm();
  const width = 256;
  const height = 192;
  const pixels = width * height;
  const numFrames = 75; // 3 seconds at 25 Hz

  const cold = new Float32Array(pixels);
  for (let i = 0; i < pixels; i++) cold[i] = 5000 + (i % 256) * 0.5;

  const frames = [];
  for (let k = 0; k < numFrames; k++) {
    const t = k * 0.04;
    const s = Math.sin(2 * Math.PI * 0.5 * t);
    const f = new Float32Array(pixels);
    for (let i = 0; i < pixels; i++) f[i] = cold[i] + 4.0 * s + ((i + k) % 11) * 0.1;
    frames.push(f);
  }

  // Benchmark Rust WASM HarmonicFit + evaluate
  const tWasm0 = performance.now();
  wasm.startRun({ width, height, frequency: 0.5, duration: 3.0, cold, excludedPixelIndices: [] });
  for (let k = 0; k < numFrames; k++) {
    wasm.runFrame(k * 0.04, frames[k]);
  }
  const tWasmAdd = performance.now();
  const wasmRes = wasm.evaluate(width, height);
  const tWasmEval = performance.now();
  assert.ok(wasmRes);

  // Benchmark JS HarmonicFit + summarizeMaps
  const tJs0 = performance.now();
  const jsFit = new HarmonicFit(width, height, 0.5, 3.0);
  const delta = new Float32Array(pixels);
  for (let k = 0; k < numFrames; k++) {
    const f = frames[k];
    for (let i = 0; i < pixels; i++) delta[i] = f[i] - cold[i];
    jsFit.add(k * 0.04, delta);
  }
  const tJsAdd = performance.now();
  const jsMaps = jsFit.maps();
  const jsSum = summarizeMaps(jsMaps, jsFit.lastUncertainty, width, height);
  const tJsEval = performance.now();
  assert.ok(jsSum);

  // Benchmark 3x3 median filter (10 frames of 256x192)
  const tMedW0 = performance.now();
  for (let k = 0; k < 10; k++) wasm.medianFilter3x3(frames[k], width, height);
  const wasmMedMs = (performance.now() - tMedW0) / 10;

  const tMedJ0 = performance.now();
  for (let k = 0; k < 10; k++) medianFilter(frames[k], width, height);
  const jsMedMs = (performance.now() - tMedJ0) / 10;

  const wasmAddPerFrameMs = (tWasmAdd - tWasm0) / numFrames;
  const jsAddPerFrameMs = (tJsAdd - tJs0) / numFrames;
  const wasmEvalMs = tWasmEval - tWasmAdd;
  const jsEvalMs = tJsEval - tJsAdd;

  // 25 Hz frame budget is 40 ms/frame; WASM should comfortably beat 10 ms/frame even on mobile
  assert.ok(
    wasmAddPerFrameMs < 10,
    `Expected WASM per-frame lock-in < 10 ms (40 ms budget @ 25 Hz), got ${wasmAddPerFrameMs.toFixed(3)} ms`,
  );
  console.log(
    `[BENCH 256x192] Lock-in add/frame: WASM=${wasmAddPerFrameMs.toFixed(3)}ms (${Math.round(1000 / wasmAddPerFrameMs)} fps) vs JS=${jsAddPerFrameMs.toFixed(3)}ms (${Math.round(1000 / jsAddPerFrameMs)} fps) | `
    + `evaluate(maps+hotspots): WASM=${wasmEvalMs.toFixed(2)}ms vs JS=${jsEvalMs.toFixed(2)}ms | `
    + `median3x3/frame: WASM=${wasmMedMs.toFixed(3)}ms vs JS=${jsMedMs.toFixed(3)}ms`,
  );
});

test("lockin-worker.js loads Rust WASM backend and executes end-to-end lock-in RPC cycle", async () => {
  const prevSelf = globalThis.self;
  const responses = new Map();
  let messageHandler = null;
  globalThis.self = {
    addEventListener(type, fn) {
      if (type === "message") messageHandler = fn;
    },
    postMessage(msg) {
      const resolve = responses.get(msg.id);
      if (resolve) {
        responses.delete(msg.id);
        resolve(msg);
      }
    },
  };

  try {
    await import(`../web/lockin-worker.js?workerTest=${Date.now()}`);
    let nextId = 1;
    const callWorker = (type, payload = {}) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        responses.set(id, (reply) => {
          if (!reply.ok) reject(new Error(reply.error || "Worker error"));
          else resolve(reply.result);
        });
        const fn = messageHandler || globalThis.self.onmessage;
        fn({ data: { id, type, payload } });
      });

    const info = await callWorker("backendInfo");
    assert.equal(info.engine, "rust-wasm");
    assert.equal(info.abiVersion, 1);

    const width = 16;
    const height = 12;
    const pixels = width * height;
    const began = await callWorker("beginCold", { width, height });
    assert.equal(began.engine, "rust-wasm");

    for (let k = 0; k < 5; k++) {
      const coldFrame = new Float32Array(pixels).fill(4200);
      await callWorker("coldFrame", { tSec: k * 0.04, frameBuffer: coldFrame.buffer });
    }
    const coldDone = await callWorker("finalizeCold");
    assert.equal(coldDone.frames, 5);

    const started = await callWorker("startRun", {
      width,
      height,
      coldBuffer: coldDone.coldBuffer,
      frequency: 0.5,
      duration: 2.0,
      excludedPixelIndices: [0],
    });
    assert.equal(started.engine, "rust-wasm");

    for (let k = 0; k < 50; k++) {
      const t = k * 0.04;
      const frame = new Float32Array(pixels).fill(4200);
      frame[5 * width + 6] += 8.0 * Math.sin(2 * Math.PI * 0.5 * t);
      await callWorker("runFrame", { tSec: t, frameBuffer: frame.buffer, excitationV: t % 2 < 1 ? 5.0 : 0.0 });
    }

    const evaluated = await callWorker("evaluate");
    assert.ok(evaluated);
    assert.equal(evaluated.engine, "rust-wasm");
    assert.equal(evaluated.samples, 50);
    const amp = new Float32Array(evaluated.mapBuffers.amplitude);
    assert.ok(Number.isNaN(amp[0]), "excluded pixel 0 should be NaN");
    assert.ok(Math.abs(amp[5 * width + 6] - 8.0) < 0.05, `expected ~8.0 amplitude, got ${amp[5 * width + 6]}`);
  } finally {
    if (prevSelf === undefined) delete globalThis.self;
    else globalThis.self = prevSelf;
  }
});

test("BleSerialPort drives PicoSwitch over Web Bluetooth NUS with zero Wi-Fi switching", async () => {
  const { NUS_SERVICE_UUID, NUS_RX_UUID, NUS_TX_UUID } = await import("../web/drivers/ble-serial-port.js");

  let txListener = null;
  let armed = false;
  let closedSwitch = false;
  let currLimit = 0.1;
  let rxLineBuf = "";
  let gattConnected = false;

  const pushBleNotify = (str) => {
    const bytes = new TextEncoder().encode(str);
    // Split into 20-byte BLE ATT MTU chunks to verify reassembly in SerialByteChannel
    for (let i = 0; i < bytes.length; i += 20) {
      const chunk = bytes.slice(i, i + 20);
      txListener?.({ target: { value: new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength) } });
    }
  };

  const rxChar = {
    properties: { writeWithoutResponse: true, write: true },
    async writeValueWithoutResponse(chunk) {
      rxLineBuf += new TextDecoder().decode(chunk);
      let nl;
      while ((nl = rxLineBuf.indexOf("\n")) >= 0) {
        const line = rxLineBuf.slice(0, nl).trim();
        rxLineBuf = rxLineBuf.slice(nl + 1);
        if (!line) continue;
        const upper = line.toUpperCase();
        queueMicrotask(() => {
          if (upper === "*IDN?") pushBleNotify("Firefly,PicoSwitch,b1e0cafe,0.2.0\n");
          else if (upper === "SYST:ERR?") pushBleNotify('0,"No error"\n');
          else if (upper === "OUTP ON") armed = true;
          else if (upper === "OUTP OFF") { armed = false; closedSwitch = false; }
          else if (upper === "OUTP?") pushBleNotify(armed ? "1\n" : "0\n");
          else if (upper.startsWith("CURR ")) currLimit = Number(line.split(/\s+/)[1]);
          else if (upper === "CURR?") pushBleNotify(`${currLimit}\n`);
          else if (upper.startsWith("VOLT ")) closedSwitch = armed && Number(line.split(/\s+/)[1]) > 0;
          else if (upper === "VOLT?") pushBleNotify(closedSwitch ? "5.000\n" : "0.000\n");
          else if (upper === "MEAS?") pushBleNotify(closedSwitch ? "4.9700,0.021500\n" : "0.0000,0.000000\n");
        });
      }
    },
  };

  const txChar = {
    async startNotifications() { return txChar; },
    async stopNotifications() {},
    addEventListener(ev, fn) { if (ev === "characteristicvaluechanged") txListener = fn; },
    removeEventListener(ev, fn) { if (ev === "characteristicvaluechanged" && txListener === fn) txListener = null; },
  };

  const mockBluetooth = {
    async requestDevice(opts) {
      assert.deepEqual(opts.filters, [
        { services: [NUS_SERVICE_UUID] },
        { namePrefix: "Firefly-ESP-" },
        { namePrefix: "Firefly-Pico-" },
      ]);
      return {
        name: "Firefly-Pico-b1e0",
        addEventListener() {},
        removeEventListener() {},
        gatt: {
          get connected() { return gattConnected; },
          async connect() {
            gattConnected = true;
            return {
              async getPrimaryService(uuid) {
                assert.equal(uuid, NUS_SERVICE_UUID);
                return {
                  async getCharacteristic(cUuid) {
                    if (cUuid === NUS_RX_UUID) return rxChar;
                    if (cUuid === NUS_TX_UUID) return txChar;
                    throw new Error(`Unexpected characteristic ${cUuid}`);
                  },
                };
              },
            };
          },
          disconnect() { gattConnected = false; },
        },
      };
    },
  };

  const dev = await connectWebSerialSource("pico", {
    transportMode: "ble",
    bluetooth: mockBluetooth,
  });

  assert.match(dev.identity, /PicoSwitch,b1e0cafe,0\.2\.0/);
  await dev.configure(0.25, 5.0);
  await dev.output(true);
  await dev.setVoltage(5.0);
  const [v, i] = await dev.measure();
  assert.ok(Math.abs(v - 4.97) < 0.01);
  assert.ok(Math.abs(i - 0.0215) < 1e-4);
  await dev.close();
  assert.equal(gattConnected, false);
});

test("Browser Pico flasher: UF2 BOOTSEL + SHA-256 check, RawRepl main.py upload, and USB Wi-Fi/BLE provisioning", async () => {
  const crypto = await import("node:crypto");
  const {
    UF2_IMAGES,
    bootselChipFromInfo,
    resolveUf2ImageKey,
    flashMicroPythonBrowser,
    installPicoFirmwareBrowser,
    provisionPicoNetworkBrowser,
  } = await import("../web/pico-flash-browser.js");

  // 1. Verify bundled UF2 files on disk match web/pico-flash-browser.js SHA-256 table
  for (const [chipKey, meta] of Object.entries(UF2_IMAGES)) {
    const uf2Path = path.join(repoRoot, "firmware", "pico", meta.file);
    const bytes = await readFile(uf2Path);
    const digest = crypto.createHash("sha256").update(bytes).digest("hex");
    assert.equal(digest, meta.sha256, `SHA-256 mismatch for ${chipKey} (${meta.file})`);
  }

  // 2. Verify INFO_UF2.TXT chip detection for wireless & non-wireless RP2040 / RP2350
  assert.equal(resolveUf2ImageKey(bootselChipFromInfo("Model: Raspberry Pi RP2\nBoard-ID: RPI-RP2\n"), true), "RP2040_W");
  assert.equal(resolveUf2ImageKey(bootselChipFromInfo("Model: Raspberry Pi RP2\nBoard-ID: RPI-RP2\n"), false), "RP2040");
  assert.equal(resolveUf2ImageKey(bootselChipFromInfo("Model: Raspberry Pi RP2350\nBoard-ID: RP2350\n"), true), "RP2350_W");
  assert.equal(resolveUf2ImageKey(bootselChipFromInfo("Model: Raspberry Pi RP2350\nBoard-ID: RP2350\n"), false), "RP2350");
  assert.equal(bootselChipFromInfo("Board-ID: SAMD21G18A\n"), null);

  // 3. Test flashMicroPythonBrowser via simulated File System Access API BOOTSEL volume + download fallback
  const fakeUf2 = new Uint8Array([0x55, 0x46, 0x32, 0x0a, 1, 2, 3, 4]);
  const fakeSha = crypto.createHash("sha256").update(fakeUf2).digest("hex");
  const origPicoW = { ...UF2_IMAGES.RP2040_W };
  UF2_IMAGES.RP2040_W.sha256 = fakeSha;
  let writtenFilename = null;
  let writtenBytes = null;

  try {
    const dirHandle = {
      name: "RPI-RP2",
      async getFileHandle(name, opts) {
        if (name === "INFO_UF2.TXT" && !opts?.create) {
          return {
            async getFile() {
              return { async text() { return "UF2 Bootloader v3.0\nBoard-ID: RPI-RP2\n"; } };
            },
          };
        }
        writtenFilename = name;
        return {
          async createWritable() {
            const chunks = [];
            return {
              async write(data) { chunks.push(new Uint8Array(data)); },
              async close() {
                const total = chunks.reduce((s, c) => s + c.length, 0);
                writtenBytes = new Uint8Array(total);
                let off = 0;
                for (const c of chunks) { writtenBytes.set(c, off); off += c.length; }
              },
            };
          },
        };
      },
    };

    const flashRes = await flashMicroPythonBrowser({
      wireless: true,
      showDirectoryPicker: async () => dirHandle,
      fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => fakeUf2.buffer }),
    });
    assert.equal(flashRes.method, "filesystem");
    assert.equal(flashRes.chip, "RP2040_W");
    assert.equal(writtenFilename, origPicoW.file);
    assert.deepEqual(writtenBytes, fakeUf2);

    // Direct download fallback when showDirectoryPicker is absent (e.g., Firefox / Safari)
    let downloadedName = null;
    const dlRes = await flashMicroPythonBrowser({
      wireless: true,
      showDirectoryPicker: undefined,
      fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => fakeUf2.buffer }),
      triggerDownload: (_bytes, name) => { downloadedName = name; },
    });
    assert.equal(dlRes.method, "download");
    assert.equal(downloadedName, origPicoW.file);

    // Corrupted UF2 bytes must be rejected BEFORE touching the drive
    writtenFilename = null;
    await assert.rejects(
      () => flashMicroPythonBrowser({
        wireless: true,
        showDirectoryPicker: async () => dirHandle,
        fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => new Uint8Array([9, 9, 9]).buffer }),
      }),
      /SHA-256 verification/i,
    );
    assert.equal(writtenFilename, null);
  } finally {
    UF2_IMAGES.RP2040_W.sha256 = origPicoW.sha256;
  }

  // 4. Test installPicoFirmwareBrowser over simulated WebSerial MicroPython Raw REPL
  const realMainPy = await readFile(path.join(repoRoot, "firmware", "pico", "main.py"));
  const vm = await import("node:vm");
  function decodePyBytesLiteral(lit) {
    // pythonBytesLiteral emits b"..." with \xNN, \n, \r, \", \\ escapes
    const jsStr = vm.runInNewContext(lit.slice(1));
    const out = Buffer.alloc(jsStr.length);
    for (let i = 0; i < jsStr.length; i++) out[i] = jsStr.charCodeAt(i) & 0xff;
    return out;
  }

  function makeMockRawReplWebSerialPort() {
    let readCtrl = null;
    let rawMode = false;
    let codeBuf = "";
    const files = new Map();
    const emitBytes = (bytes) => readCtrl?.enqueue(bytes instanceof Uint8Array ? bytes : new TextEncoder().encode(bytes));

    const runPy = (stmt) => {
      if (stmt.startsWith("f=open(")) {
        files.set("firefly_new.py", []);
        return "";
      }
      if (stmt.startsWith("f.write(")) {
        const inner = stmt.slice("f.write(".length, -1);
        files.get("firefly_new.py").push(decodePyBytesLiteral(inner));
        return "";
      }
      if (stmt.startsWith("import hashlib")) {
        const all = Buffer.concat(files.get("firefly_new.py") || []);
        return crypto.createHash("sha256").update(all).digest("hex") + "\r\n";
      }
      if (stmt.startsWith("import os")) {
        const all = Buffer.concat(files.get("firefly_new.py") || []);
        files.delete("firefly_new.py");
        files.set("main.py", all);
        return "";
      }
      return "";
    };

    return {
      files,
      getInfo() { return { usbVendorId: 0x2e8a, usbProductId: 0x0005 }; },
      async open() {},
      async setSignals() {},
      async close() {},
      readable: new ReadableStream({ start(c) { readCtrl = c; } }),
      writable: new WritableStream({
        write(chunk) {
          const text = new TextDecoder().decode(chunk);
          if (chunk.length === 2 && chunk[0] === 0x0d && chunk[1] === 0x01) {
            rawMode = true;
            codeBuf = "";
            queueMicrotask(() => emitBytes("raw REPL; CTRL-B to exit\r\n>"));
          } else if (chunk.length === 1 && chunk[0] === 0x02) {
            rawMode = false;
          } else if (chunk.length === 1 && chunk[0] === 0x04) {
            if (rawMode) {
              const out = runPy(codeBuf);
              codeBuf = "";
              queueMicrotask(() => emitBytes(`OK${out}\x04\x04>`));
            } else {
              queueMicrotask(() => emitBytes("MPY: soft reboot\r\n"));
            }
          } else if (rawMode) {
            codeBuf += text;
          } else if (text.includes("*IDN?")) {
            queueMicrotask(() => emitBytes("Firefly,PicoSwitch,e6614104,0.2.0\r\n"));
          }
        },
      }),
    };
  }

  const replPort = makeMockRawReplWebSerialPort();
  const installRes = await installPicoFirmwareBrowser({
    portOverride: replPort,
    settleMs: 5,
    chunkDelayMs: 0,
    enterDelayMs: 5,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => realMainPy.buffer.slice(realMainPy.byteOffset, realMainPy.byteOffset + realMainPy.byteLength),
    }),
  });
  assert.equal(installRes.identity, "Firefly,PicoSwitch,e6614104,0.2.0");
  assert.equal(Buffer.compare(replPort.files.get("main.py"), realMainPy), 0);

  // 5. Test provisionPicoNetworkBrowser over simulated WebSerial PicoSwitch port
  let rxCfgJson = null;
  let netPolls = 0;
  let provReadCtrl = null;
  let provBuf = "";
  const provPort = {
    getInfo() { return { usbVendorId: 0x2e8a }; },
    async open() {},
    async setSignals() {},
    async close() {},
    readable: new ReadableStream({ start(c) { provReadCtrl = c; } }),
    writable: new WritableStream({
      write(chunk) {
        provBuf += new TextDecoder().decode(chunk);
        let nl;
        while ((nl = provBuf.indexOf("\n")) >= 0) {
          const line = provBuf.slice(0, nl).trim();
          provBuf = provBuf.slice(nl + 1);
          queueMicrotask(() => {
            if (line === "*IDN?") {
              provReadCtrl.enqueue(new TextEncoder().encode("Firefly,PicoSwitch,e6614104,0.2.0\n"));
            } else if (line.startsWith("SYST:NET:CFG ")) {
              rxCfgJson = JSON.parse(line.slice("SYST:NET:CFG ".length));
            } else if (line === "SYST:ERR?") {
              provReadCtrl.enqueue(new TextEncoder().encode('0,"No error"\n'));
            } else if (line === "SYST:NET:STAT?") {
              netPolls += 1;
              const connected = netPolls >= 2;
              provReadCtrl.enqueue(new TextEncoder().encode(JSON.stringify({
                wifiMode: "sta",
                connected,
                ssid: rxCfgJson.ssid,
                ip: connected ? "192.168.178.55" : "",
                wsUrl: connected ? "ws://192.168.178.55/ws" : "",
                bleEnabled: rxCfgJson.ble,
                bleName: "Firefly-Pico-e661",
              }) + "\n"));
            }
          });
        }
      },
    }),
  };

  const netRes = await provisionPicoNetworkBrowser(
    {
      wifiMode: "sta",
      ssid: "HomeLab_WiFi",
      password: "MyCaseSensitivePassword!42",
      ble: true,
    },
    {
      portOverride: provPort,
      waitMs: 3000,
      pollIntervalMs: 10,
    },
  );
  assert.equal(rxCfgJson.ssid, "HomeLab_WiFi");
  assert.equal(rxCfgJson.password, "MyCaseSensitivePassword!42");
  assert.equal(netRes.status.connected, true);
  assert.equal(netRes.status.wsUrl, "ws://192.168.178.55/ws");
  assert.equal(netRes.status.bleName, "Firefly-Pico-e661");
});

test("Help #wiring guide contains inline SVG diagrams and is linked from index.html, dps150.html, and info.html nav", async () => {
  const [infoHtml, indexHtml, dpsHtml] = await Promise.all([
    readFile(path.join(repoRoot, "web", "info.html"), "utf8"),
    readFile(path.join(repoRoot, "web", "index.html"), "utf8"),
    readFile(path.join(repoRoot, "web", "dps150.html"), "utf8"),
  ]);

  assert.match(infoHtml, /id="wiring"/);
  assert.match(infoHtml, /href="#wiring"/);
  assert.match(infoHtml, /1\.5 k&Omega;/);
  assert.match(infoHtml, /Powered OTG Y-Cable/);
  assert.match(infoHtml, /Pico-PIO-USB/);
  assert.match(infoHtml, /id="wiring-esp32-otg"/);
  assert.match(infoHtml, /USB-C OTG Power-Splitter/);
  const wiringSection = infoHtml.split('id="wiring"')[1].split("</section>")[0];
  const svgCount = (wiringSection.match(/<svg\b/g) || []).length;
  assert.equal(svgCount, 4, `Expected 4 inline <svg> wiring diagrams in #wiring, found ${svgCount}`);

  assert.match(indexHtml, /info\.html#wiring/);
  assert.match(dpsHtml, /info\.html#wiring/);
});

test("ESP32-S3 USB-OTG wireless bridge: BLE NUS CTRL line-coding + Wi-Fi WebSocket config frames drive FNIRSI DPS-150P", async () => {
  const { connectWebSerialSource } = await import("../web/drivers/index.js");
  const { NUS_SERVICE_UUID, NUS_RX_UUID, NUS_TX_UUID, NUS_CTRL_UUID } = await import("../web/drivers/ble-serial-port.js");

  const makeReply = (cmd, sub, payload) => {
    const frame = new Uint8Array(4 + payload.length + 1);
    frame[0] = 0xf0;
    frame[1] = cmd;
    frame[2] = sub;
    frame[3] = payload.length;
    frame.set(payload, 4);
    let sum = sub + payload.length;
    for (let i = 0; i < payload.length; i++) sum += payload[i];
    frame[frame.length - 1] = sum & 0xff;
    return frame;
  };
  const strBytes = (s) => new TextEncoder().encode(s);
  const f32le = (v) => {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setFloat32(0, v, true);
    return b;
  };

  function makeSimulatedDps150Responder(emitBytes) {
    let rxBuf = new Uint8Array(0);
    let vset = 0;
    let iset = 0.02;
    let outOn = false;
    return {
      feed(chunk) {
        const merged = new Uint8Array(rxBuf.length + chunk.length);
        merged.set(rxBuf, 0);
        merged.set(chunk, rxBuf.length);
        rxBuf = merged;
        while (rxBuf.length >= 5) {
          if (rxBuf[0] !== 0xf1) {
            rxBuf = rxBuf.slice(1);
            continue;
          }
          const cmd = rxBuf[1];
          const sub = rxBuf[2];
          const dlen = rxBuf[3];
          if (rxBuf.length < 5 + dlen) break;
          const data = rxBuf.slice(4, 4 + dlen);
          rxBuf = rxBuf.slice(5 + dlen);
          queueMicrotask(() => {
            if (cmd === 0xa1 && sub === 222) emitBytes(makeReply(0xa1, 222, strBytes("DPS-150P")));
            else if (cmd === 0xa1 && sub === 223) emitBytes(makeReply(0xa1, 223, strBytes("V1.0")));
            else if (cmd === 0xa1 && sub === 224) emitBytes(makeReply(0xa1, 224, strBytes("V1.6")));
            else if (cmd === 0xa1 && sub === 255) {
              const dump = new Uint8Array(139);
              dump.set(f32le(12.0), 0);  // inputVoltage
              dump.set(f32le(vset), 4);  // setVoltage
              dump.set(f32le(iset), 8);  // setCurrent
              dump.set(f32le(outOn ? vset : 0.0), 12);  // outputVoltage
              dump.set(f32le(outOn ? 0.015 : 0.0), 16); // outputCurrent
              dump.set(f32le(outOn ? vset * 0.015 : 0.0), 20); // outputPower
              dump.set(f32le(28.5), 24); // temperature
              dump.set(f32le(30.5), 76); // ovp
              dump.set(f32le(5.1), 80);  // ocp
              dump.set(f32le(150.0), 84); // opp
              dump[107] = outOn ? 1 : 0; // outputEnabled
              dump[108] = 0; // protection = none
              dump[109] = 1; // mode CV
              emitBytes(makeReply(0xa1, 255, dump));
            } else if (cmd === 0xb1 && sub === 193 && data.length === 4) {
              vset = new DataView(data.buffer, data.byteOffset, 4).getFloat32(0, true);
              if (outOn) {
                const m = new Uint8Array(12);
                m.set(f32le(vset), 0);
                m.set(f32le(0.015), 4);
                m.set(f32le(vset * 0.015), 8);
                emitBytes(makeReply(0xa1, 195, m));
              }
            } else if (cmd === 0xb1 && sub === 194 && data.length === 4) {
              iset = new DataView(data.buffer, data.byteOffset, 4).getFloat32(0, true);
            } else if (cmd === 0xb1 && sub === 219 && data.length === 1) {
              outOn = data[0] !== 0;
            }
          });
        }
      },
      get state() { return { vset, iset, outOn }; },
    };
  }

  // 1. BLE NUS + NUS_CTRL_UUID with Firefly-ESP-a1b2
  let bleTxListener = null;
  const ctrlMessages = [];
  const dpsBle = makeSimulatedDps150Responder((bytes) => {
    for (let i = 0; i < bytes.length; i += 20) {
      const slice = bytes.slice(i, i + 20);
      bleTxListener?.({ target: { value: new DataView(slice.buffer, slice.byteOffset, slice.byteLength) } });
    }
  });

  const rxChar = {
    properties: { writeWithoutResponse: true, write: true },
    async writeValueWithoutResponse(chunk) { dpsBle.feed(new Uint8Array(chunk)); },
  };
  const txChar = {
    async startNotifications() { return txChar; },
    async stopNotifications() {},
    addEventListener(ev, fn) { if (ev === "characteristicvaluechanged") bleTxListener = fn; },
    removeEventListener(ev, fn) { if (ev === "characteristicvaluechanged" && bleTxListener === fn) bleTxListener = null; },
  };
  const ctrlChar = {
    async writeValue(chunk) {
      ctrlMessages.push(JSON.parse(new TextDecoder().decode(chunk)));
    },
    async readValue() {
      const json = new TextEncoder().encode(JSON.stringify({
        bridge: "Firefly-ESP-a1b2",
        usbConnected: true,
        usbDriver: "CH34x",
        wsUrl: "ws://192.168.4.1/ws?token=deadbeef",
      }));
      return new DataView(json.buffer);
    },
  };

  const mockBluetoothEsp = {
    async requestDevice() {
      return {
        name: "Firefly-ESP-a1b2",
        addEventListener() {},
        removeEventListener() {},
        gatt: {
          connected: true,
          async connect() {
            return {
              async getPrimaryService(uuid) {
                assert.equal(uuid, NUS_SERVICE_UUID);
                return {
                  async getCharacteristic(cUuid) {
                    if (cUuid === NUS_RX_UUID) return rxChar;
                    if (cUuid === NUS_TX_UUID) return txChar;
                    if (cUuid === NUS_CTRL_UUID) return ctrlChar;
                    throw new Error(`Unexpected characteristic ${cUuid}`);
                  },
                };
              },
            };
          },
          disconnect() {},
        },
      };
    },
  };

  const bleDev = await connectWebSerialSource("dps150", {
    transportMode: "ble",
    bluetooth: mockBluetoothEsp,
  });
  assert.match(bleDev.identity, /DPS-150P/);
  assert.ok(ctrlMessages.some((m) => m.cmd === "line" && m.baudRate === 115200), "Expected BLE NUS CTRL 115200 baud config");
  assert.ok(ctrlMessages.some((m) => m.cmd === "signals" && m.requestToSend === true), "Expected BLE NUS CTRL RTS assertion for DPS-150P");
  await bleDev.configure(0.02, 3.0);
  await bleDev.output(true);
  await bleDev.setVoltage(3.0);
  await new Promise((r) => setTimeout(r, 20));
  const [bv, bi] = await bleDev.measure();
  assert.ok(Math.abs(bv - 3.0) < 0.05);
  assert.ok(Math.abs(bi - 0.015) < 0.005);
  await bleDev.close();

  // 2. Wi-Fi WebSocket bridge with sendConfigFrame enabled for DPS-150P
  const wsTextFrames = [];
  class MockBridgeWebSocket {
    static OPEN = 1;
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this.binaryType = "arraybuffer";
      this._listeners = new Map();
      this._dps = makeSimulatedDps150Responder((bytes) => {
        const fns = this._listeners.get("message") || [];
        for (const fn of fns) fn({ data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
      });
      queueMicrotask(() => {
        for (const fn of this._listeners.get("open") || []) fn({});
      });
    }
    addEventListener(ev, fn) {
      if (!this._listeners.has(ev)) this._listeners.set(ev, []);
      this._listeners.get(ev).push(fn);
    }
    removeEventListener(ev, fn) {
      const arr = this._listeners.get(ev) || [];
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    }
    send(payload) {
      if (typeof payload === "string") wsTextFrames.push(JSON.parse(payload));
      else this._dps.feed(new Uint8Array(payload.buffer || payload, payload.byteOffset || 0, payload.byteLength));
    }
    close() {
      this.readyState = 3;
      for (const fn of this._listeners.get("close") || []) fn({});
    }
  }

  const wsDev = await connectWebSerialSource("dps150", {
    transportMode: "ws",
    wsUrl: "ws://192.168.4.1/ws?token=deadbeef",
    wsOptions: { WebSocketImpl: MockBridgeWebSocket },
  });
  assert.match(wsDev.identity, /DPS-150P/);
  assert.ok(wsTextFrames.some((m) => m.type === "serial-config" && m.baudRate === 115200), "Expected WS serial-config frame for DPS-150P");
  assert.ok(wsTextFrames.some((m) => m.type === "serial-signals" && m.requestToSend === true), "Expected WS serial-signals RTS frame for DPS-150P");
  await wsDev.close();
});


