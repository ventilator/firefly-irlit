import { drawSimulatedCanvasBadge } from "./watermark.js";

export function reconstruct(inphase, quadrature, degrees) {
  const angle = degrees * Math.PI / 180;
  return inphase * Math.sin(angle) - quadrature * Math.cos(angle);
}

export function cycleLimits(maps) {
  const count = maps.cold.length;
  let scale = 1e-6, validCount = 0;
  const finite = [];
  for (let i = 0; i < count; i++) {
    if (Number.isFinite(maps.cold[i])) finite.push(maps.cold[i]);
    if (Number.isFinite(maps.phase[i]) && maps.snr[i] >= 3) {
      const amplitude = Math.hypot(maps.inphase[i], maps.quadrature[i]);
      if (Number.isFinite(amplitude)) { scale = Math.max(scale, amplitude); validCount++; }
    }
  }
  if (!finite.length) throw new Error("No finite cold background.");
  finite.sort((a,b) => a-b);
  const percentile = fraction => {
    const position = (finite.length - 1) * fraction, index = Math.floor(position);
    return finite[index] + (finite[Math.min(index+1,finite.length-1)]-finite[index]) * (position-index);
  };
  return {low:percentile(.01), high:percentile(.99), scale:validCount ? scale : 1, validCount};
}

export function cyclePixels(maps, degrees, limits=cycleLimits(maps)) {
  const {low, high, scale} = limits;
  const count = maps.cold.length;
  const pixels = new Uint8ClampedArray(count * 4);
  for (let i = 0; i < count; i++) {
    const gray = Number.isFinite(maps.cold[i]) ? Math.max(0, Math.min(1, (maps.cold[i] - low) / Math.max(high - low, 1e-6))) * 255 : 0;
    const value = reconstruct(maps.inphase[i], maps.quadrature[i], degrees);
    const valid = Number.isFinite(maps.phase[i]) && maps.snr[i] >= 3 && Number.isFinite(value);
    const weight = valid ? Math.min(1, Math.abs(value) / scale) * .85 : 0;
    const color = value >= 0 ? [255, 65, 20] : [20, 130, 255];
    for (let channel = 0; channel < 3; channel++) pixels[i * 4 + channel] = Math.round(gray * (1 - weight) + color[channel] * weight);
    pixels[i * 4 + 3] = 255;
  }
  return {pixels, scale};
}

export function renderCycleFrameToCanvas(canvas, maps, degrees, limits = cycleLimits(maps), rotation = 0, simulated = false, scratchCanvas = null) {
  const {pixels, scale} = cyclePixels(maps, degrees, limits);
  const source = scratchCanvas || document.createElement("canvas");
  if (source.width !== 256) source.width = 256;
  if (source.height !== 192) source.height = 192;
  source.getContext("2d").putImageData(new ImageData(pixels, 256, 192), 0, 0);
  const sideways = rotation % 180 !== 0;
  const targetW = sideways ? 192 : 256;
  const targetH = sideways ? 256 : 192;
  if (canvas.width !== targetW) canvas.width = targetW;
  if (canvas.height !== targetH) canvas.height = targetH;
  const context = canvas.getContext("2d");
  context.setTransform(1, 0, 0, 1, 0, 0);
  context.clearRect(0, 0, canvas.width, canvas.height);
  context.translate(canvas.width / 2, canvas.height / 2);
  context.rotate(rotation * Math.PI / 180);
  context.drawImage(source, -128, -96);
  context.setTransform(1, 0, 0, 1, 0, 0);
  if (simulated) {
    drawSimulatedCanvasBadge(context, canvas.width, canvas.height);
  }
  return {scale};
}

export function cycleExportFilename(sample = "", ext = "webm") {
  const slug = String(sample || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return slug ? `${slug}-fundamental-cycle.${ext}` : `fundamental-cycle.${ext}`;
}

function ebmlSize(length) {
  if (length < 0x7f) return new Uint8Array([0x80 | length]);
  if (length < 0x3fff) return new Uint8Array([0x40 | (length >> 8), length & 0xff]);
  if (length < 0x1fffff) return new Uint8Array([0x20 | (length >> 16), (length >> 8) & 0xff, length & 0xff]);
  return new Uint8Array([0x10 | (length >>> 24), (length >>> 16) & 0xff, (length >>> 8) & 0xff, length & 0xff]);
}

function concatBytes(parts) {
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function ebmlElement(id, payload) {
  const body = Array.isArray(payload) ? concatBytes(payload) : payload;
  return concatBytes([new Uint8Array(id), ebmlSize(body.byteLength), body]);
}

function ebmlUint(id, value) {
  const bytes = [];
  let v = Math.max(0, Math.trunc(value));
  do {
    bytes.unshift(v & 0xff);
    v = Math.floor(v / 256);
  } while (v > 0);
  return ebmlElement(id, new Uint8Array(bytes));
}

function ebmlAscii(id, text) {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i) & 0x7f;
  return ebmlElement(id, bytes);
}

function ebmlFloat64(id, value) {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setFloat64(0, value, false);
  return ebmlElement(id, new Uint8Array(buf));
}

export function muxVp8Webm(chunks, {width, height, fps = 24}) {
  const durationMs = (chunks.length * 1000) / fps;
  const header = ebmlElement([0x1a, 0x45, 0xdf, 0xa3], [
    ebmlUint([0x42, 0x86], 1),
    ebmlUint([0x42, 0xf7], 1),
    ebmlUint([0x42, 0xf2], 4),
    ebmlUint([0x42, 0xf3], 8),
    ebmlAscii([0x42, 0x82], "webm"),
    ebmlUint([0x42, 0x87], 2),
    ebmlUint([0x42, 0x85], 2),
  ]);
  const info = ebmlElement([0x15, 0x49, 0xa9, 0x66], [
    ebmlUint([0x2a, 0xd7, 0xb1], 1_000_000),
    ebmlFloat64([0x44, 0x89], durationMs),
    ebmlAscii([0x4d, 0x80], "Firefly"),
    ebmlAscii([0x57, 0x41], "Firefly"),
  ]);
  const tracks = ebmlElement([0x16, 0x54, 0xae, 0x6b], [
    ebmlElement([0xae], [
      ebmlUint([0xd7], 1),
      ebmlUint([0x73, 0xc5], 1),
      ebmlUint([0x9c], 0),
      ebmlUint([0x83], 1),
      ebmlAscii([0x86], "V_VP8"),
      ebmlElement([0xe0], [
        ebmlUint([0xb0], width),
        ebmlUint([0xba], height),
      ]),
    ]),
  ]);
  const blocks = [ebmlUint([0xe7], 0)];
  for (let i = 0; i < chunks.length; i++) {
    const timeMs = Math.min(32767, Math.round((i * 1000) / fps));
    const head = new Uint8Array([
      0x81,
      (timeMs >> 8) & 0xff,
      timeMs & 0xff,
      chunks[i].key ? 0x80 : 0x00,
    ]);
    blocks.push(ebmlElement([0xa3], [head, chunks[i].data]));
  }
  const cluster = ebmlElement([0x1f, 0x43, 0xb6, 0x75], blocks);
  const segment = ebmlElement([0x18, 0x53, 0x80, 0x67], [info, tracks, cluster]);
  return concatBytes([header, segment]);
}

export async function exportCycleWebm(maps, {
  rotation = 0,
  simulated = false,
  fps = 24,
  frames = 48,
  sample = "",
} = {}) {
  if (!maps?.inphase || !maps?.quadrature || !maps?.cold) {
    throw new Error("No fundamental lock-in maps loaded.");
  }
  const limits = cycleLimits(maps);
  if (!limits.validCount) {
    throw new Error("No valid fundamental pixels (SNR >= 3) to export.");
  }
  if (typeof document === "undefined") {
    throw new Error("WebM animation export requires a browser environment.");
  }
  const canvas = document.createElement("canvas");
  const scratch = document.createElement("canvas");
  scratch.width = 256;
  scratch.height = 192;
  renderCycleFrameToCanvas(canvas, maps, 0, limits, rotation, simulated, scratch);

  if (typeof VideoEncoder === "function" && typeof VideoFrame === "function") {
    const encoded = [];
    let encoderError = null;
    const encoder = new VideoEncoder({
      output: (chunk) => {
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        encoded.push({data, key: chunk.type === "key"});
      },
      error: (err) => { encoderError = err; },
    });
    encoder.configure({
      codec: "vp8",
      width: canvas.width,
      height: canvas.height,
      bitrate: 1_500_000,
      framerate: fps,
    });
    const frameDurationUs = Math.round(1_000_000 / fps);
    try {
      for (let index = 0; index < frames; index++) {
        if (encoderError) throw encoderError;
        const degrees = (index / frames) * 360;
        renderCycleFrameToCanvas(canvas, maps, degrees, limits, rotation, simulated, scratch);
        const frame = new VideoFrame(canvas, {
          timestamp: index * frameDurationUs,
          duration: frameDurationUs,
        });
        try {
          encoder.encode(frame, {keyFrame: index === 0 || index % 24 === 0});
        } finally {
          frame.close();
        }
      }
      await encoder.flush();
      if (encoderError) throw encoderError;
    } finally {
      if (encoder.state !== "closed") encoder.close();
    }
    const webmBytes = muxVp8Webm(encoded, {width: canvas.width, height: canvas.height, fps});
    return {
      blob: new Blob([webmBytes], {type: "video/webm"}),
      filename: cycleExportFilename(sample, "webm"),
      frames,
      fps,
    };
  }

  if (typeof MediaRecorder === "undefined" || typeof canvas.captureStream !== "function") {
    throw new Error("WebM animation export requires WebCodecs or MediaRecorder support.");
  }
  const candidates = ["video/webm;codecs=vp8", "video/webm;codecs=vp9", "video/webm"];
  const mime = candidates.find((type) => MediaRecorder.isTypeSupported(type)) || "";
  const stream = canvas.captureStream(fps);
  const [track] = stream.getVideoTracks();
  const chunks = [];
  const recorder = new MediaRecorder(stream, {
    ...(mime ? {mimeType: mime} : {}),
    videoBitsPerSecond: 1_500_000,
  });
  recorder.addEventListener("dataavailable", (event) => {
    if (event.data && event.data.size > 0) chunks.push(event.data);
  });
  const stopped = new Promise((resolve, reject) => {
    recorder.addEventListener("stop", resolve, {once: true});
    recorder.addEventListener("error", (event) => reject(event.error || new Error("MediaRecorder failed.")), {once: true});
  });
  const frameIntervalMs = Math.max(20, Math.round(1000 / fps));
  recorder.start(100);
  try {
    for (let index = 0; index < frames; index++) {
      const degrees = (index / frames) * 360;
      renderCycleFrameToCanvas(canvas, maps, degrees, limits, rotation, simulated, scratch);
      track?.requestFrame?.();
      await new Promise((resolve) => setTimeout(resolve, frameIntervalMs));
    }
    recorder.requestData();
    recorder.stop();
    await stopped;
  } finally {
    stream.getTracks().forEach((item) => item.stop());
  }
  const blobType = (mime || "video/webm").split(";")[0];
  return {
    blob: new Blob(chunks, {type: blobType}),
    filename: cycleExportFilename(sample, "webm"),
    frames,
    fps,
  };
}

const PLAY_GLYPH = '<svg class="control-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><polygon points="6 4 20 12 6 20 6 4" fill="currentColor" stroke="none"/></svg>';
const PAUSE_GLYPH = '<svg class="control-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect x="6" y="4" width="4" height="16" rx="1" fill="currentColor" stroke="none"/><rect x="14" y="4" width="4" height="16" rx="1" fill="currentColor" stroke="none"/></svg>';
const DOWNLOAD_GLYPH = '<svg class="control-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5"/></svg>';

export class PhaseCycle {
  constructor(container, exportVideo, options = {}) {
    this.container = container;
    this.exportVideo = exportVideo;
    this.getSampleName = options.getSampleName || (() => "");
    container.innerHTML = `<div class="section-head"><h3>Reconstructed fundamental cycle</h3><details class="help-tip"><summary aria-label="About fundamental cycle reconstruction">?</summary><div class="help-popover"><p class="note">NOT measured heat-flow footage. Signed ADC oscillation; DC, drift and harmonics omitted. Zero degrees is the first heating-command midpoint, not a temperature maximum. Camera/analog latency unknown. Red: positive / blue: negative ADC relative to fitted baseline; finite phase and SNR &ge; 3 only. Cold background contrast is fixed at its 1st/99th percentiles.</p></div></details></div>
      <canvas width="256" height="192" aria-label="Reconstructed fundamental phase-cycle image"></canvas>
      <label>Phase angle <input type="range" min="0" max="360" step="1" value="0" aria-label="Reconstructed phase angle"></label>
      <output></output><div class="cycle-actions"><button type="button" class="li-cycle-play icon-label-button">${PLAY_GLYPH}<span>Play</span></button>
      <label class="cycle-speed-label">Playback speed <select class="li-cycle-speed"><option value=".25">0.25 cycles/s</option><option value=".5">0.5 cycles/s</option><option value="1">1 cycle/s</option></select></label>
      <div class="cycle-export-group" role="group" aria-label="Download cycle animation">
        <button type="button" class="li-cycle-download colormap-icon-button" aria-label="Download cycle animation" title="Download reconstructed cycle animation">${DOWNLOAD_GLYPH}</button>
        <select class="li-cycle-format" aria-label="Animation file format" title="Animation export format"><option value="webm">WebM</option><option value="mp4">MP4</option></select>
      </div></div>`;
    this.canvas = container.querySelector("canvas");
    this.slider = container.querySelector("input");
    this.output = container.querySelector("output");
    this.speed = container.querySelector(".li-cycle-speed");
    this.play = container.querySelector(".li-cycle-play");
    this.downloadButton = container.querySelector(".li-cycle-download");
    this.formatSelect = container.querySelector(".li-cycle-format");
    this.mp4Option = this.formatSelect.querySelector('option[value="mp4"]');
    if (!exportVideo && this.mp4Option) {
      this.mp4Option.disabled = true;
      this.mp4Option.textContent = "MP4 (bridge)";
    }
    this.source = document.createElement("canvas");
    this.source.width = 256; this.source.height = 192;
    this.simulated = false;
    this.canExportMp4 = false;
    this.slider.addEventListener("input", () => { this.pause(); this.draw(); });
    this.play.onclick = () => {
      if (this.playing) this.pause();
      else {
        this.playing = true;
        this.angle = Number(this.slider.value);
        this._setPlayLabel(true);
        this.last = performance.now();
        this.tick();
      }
    };
    this.formatSelect.addEventListener("change", () => this._syncExportButtons());
    this.downloadButton.onclick = async () => {
      const format = this.formatSelect.value;
      if (format === "mp4") {
        if (!exportVideo || !this.canExportMp4) return;
        this.exporting = true;
        this._syncExportButtons();
        try { await exportVideo(); }
        catch (error) { this.output.textContent = error.message; }
        finally { this.exporting = false; this._syncExportButtons(); }
        return;
      }
      this.exportingWebm = true;
      this._syncExportButtons();
      try {
        const {blob, filename} = await exportCycleWebm(this.maps, {
          rotation: this.rotation || 0,
          simulated: this.simulated,
          sample: this.getSampleName(),
        });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = filename;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 60000);
      } catch (error) {
        this.output.textContent = error.message;
      } finally {
        this.exportingWebm = false;
        this._syncExportButtons();
      }
    };
    document.addEventListener("visibilitychange", () => { if (document.hidden) this.pause(); });
  }

  _setPlayLabel(playing) {
    this.play.innerHTML = `${playing ? PAUSE_GLYPH : PLAY_GLYPH}<span>${playing ? "Pause" : "Play"}</span>`;
  }

  _syncExportButtons() {
    const hasValid = Boolean(this.limits?.validCount);
    const mp4Available = Boolean(this.exportVideo && this.canExportMp4);
    if (this.mp4Option) {
      this.mp4Option.disabled = !mp4Available;
      if (!mp4Available && this.formatSelect.value === "mp4") {
        this.formatSelect.value = "webm";
      }
    }
    const busy = Boolean(this.exporting || this.exportingWebm);
    const format = this.formatSelect.value;
    this.downloadButton.disabled = busy || !hasValid || (format === "mp4" && !mp4Available);
    this.formatSelect.disabled = busy || !hasValid;
    this.downloadButton.title = format === "mp4"
      ? "Download reconstructed cycle animation as MP4"
      : "Download reconstructed cycle animation as looping WebM";
  }

  update(maps, frequency, rotation, canExport, simulated = false) {
    if (maps.inphase && maps !== this.maps) this.limits = cycleLimits(maps);
    this.maps = maps;
    this.frequency = frequency;
    this.rotation = rotation;
    this.canExportMp4 = Boolean(canExport);
    this.simulated = Boolean(simulated);
    this.container.hidden = !maps.inphase;
    this._syncExportButtons();
    if (maps.inphase) this.draw();
  }

  draw() {
    if (!this.maps?.inphase) return;
    const degrees = Number(this.slider.value);
    const {scale} = renderCycleFrameToCanvas(
      this.canvas, this.maps, degrees, this.limits, this.rotation, this.simulated, this.source,
    );
    this.output.textContent = `${degrees.toFixed(0)} deg | nominal ${(degrees / (360 * this.frequency)).toFixed(3)} s | ${this.limits.validCount ? `signed +/-${scale.toPrecision(4)} ADC` : "No valid fundamental pixels (SNR >= 3)"}`;
  }

  pause() { this.playing = false; this._setPlayLabel(false); cancelAnimationFrame(this.frame); }
  tick() {
    if (!this.playing) return;
    const now = performance.now();
    this.angle = (this.angle + (now - this.last) * .36 * Number(this.speed.value)) % 360;
    this.slider.value = this.angle;
    this.last = now;
    this.draw();
    this.frame = requestAnimationFrame(() => this.tick());
  }
}
