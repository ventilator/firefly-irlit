// Easy-mode "Record Image": timed pixel-wise mean of live frames plus a display-only inspection panel.
import { WIDTH, HEIGHT, displayRange, medianFilter } from "./decoder.js";
import { FrameAccumulator } from "./integrate.js";
import { encodeF32Gz, canvasToLosslessImage } from "./f32-maps.js";
import { createRoiToolbar, decorateButton, decorateIconButton } from "./roi-toolbar.js";
import { drawSimulatedCanvasBadge } from "./watermark.js";
import {
  validRoi, roiRange, roiPercentileRange, smoothOverlay, autoOverlayLimits,
  overlayHistogram, overlayColor, overlayPixels, sensorPoint, roiInteractionCursor,
} from "./overlay.js";

const $ = (id) => document.getElementById(id);
const MIN_FRAMES = 10;
const LIVE_TIMEOUT_MS = 1500;
const size = WIDTH * HEIGHT;
const fullImage = { x: 0, y: 0, w: WIDTH, h: HEIGHT };

let lastLiveFrame = -Infinity;
let recording = null;
let recorded = null; // { values: Float32Array, frames, seconds, source, time }
let cache = { source: null, kernel: 0, values: null };
let manual = false;
let histogram = null;
let drag = null;
const roiPresent = { visibility: false, stretch: false };
const rois = { visibility: { ...fullImage }, stretch: { ...fullImage } };
const image = document.createElement("canvas");
const roiToolbar = createRoiToolbar("rec", {
  select: addRoi,
  remove: deleteRoi,
});

const liveFrame = () => window.thermalDiagnostics?.transport !== "saved";
const flips = () => ({ h: $("flip-horizontal").checked, v: $("flip-vertical").checked });
const number = (value, digits = 1) => Number.isFinite(value) ? value.toFixed(digits) : "--";

window.addEventListener("thermal-frame", (event) => {
  if (!liveFrame() || window.thermalDiagnostics?.referenceRequired) return;
  lastLiveFrame = performance.now();
  recording?.accumulator.add(event.detail);
});
window.addEventListener("thermal-reference-state", event => {
  if (event.detail.ready) return;
  lastLiveFrame = -Infinity;
  if (recording) recording.cancelled = true;
  recordControls();
});

function recordControls() {
  const live = !window.thermalDiagnostics?.referenceRequired && performance.now() - lastLiveFrame < LIVE_TIMEOUT_MS;
  $("record-image").disabled = !!recording || !live;
  $("record-cancel").hidden = !recording;
  $("record-progress").hidden = !recording;
  $("record-seconds").disabled = !!recording;
  if (!recording && !live && !recorded) $("record-status").textContent = `Connect the camera, then record a ${$("record-seconds").value} s averaged image.`;
}
setInterval(recordControls, 500);

function durationLabel() {
  const seconds = $("record-seconds").value;
  $("record-seconds-value").textContent = `${seconds} s`;
  $("record-seconds").setAttribute("aria-valuetext", `${seconds} seconds`);
  $("record-image").textContent = `Record Image (${seconds} s)`;
  $("record-image").title = `Average all frames received in ${seconds} seconds into one low-noise image`;
  recordControls();
}

async function record() {
  if (recording || window.thermalDiagnostics?.referenceRequired || performance.now() - lastLiveFrame >= LIVE_TIMEOUT_MS) return;
  const seconds = Number($("record-seconds").value);
  const duration = seconds * 1000;
  const token = { accumulator: new FrameAccumulator(size), cancelled: false };
  recording = token;
  const start = performance.now();
  recordControls();
  $("record-status").textContent = "Recording... keep the camera and scene still.";
  try {
    while (performance.now() - start < duration) {
      if (token.cancelled) { $("record-status").textContent = "Recording cancelled; previous image kept."; return; }
      const count = token.accumulator.count;
      if (count > 0) {
        const snr = Math.sqrt(count).toFixed(1);
        $("record-status").textContent = `Recording... ${count} frames (${snr}x SNR). Keep the camera and scene still.`;
      }
      $("record-progress").value = (performance.now() - start) / duration;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const { accumulator } = token;
    if (accumulator.count < MIN_FRAMES) {
      $("record-status").textContent = `Only ${accumulator.count} frames arrived in ${seconds} s (need ${MIN_FRAMES}); previous image kept. Check the camera connection.`;
      return;
    }
    $("rec-denoise").checked = $("smooth").checked;
    show(accumulator.mean(), {
      frames: accumulator.count,
      seconds: (performance.now() - start) / 1000,
      source: $("source-label").textContent,
      simulated: Boolean(window.thermalDiagnostics?.simulated),
    });
  } finally {
    if (recording === token) recording = null;
    $("record-progress").value = 0;
    recordControls();
  }
}

function show(values, meta = {}) {
  if (!(values instanceof Float32Array) || values.length !== size) throw new Error(`Recorded image must be ${WIDTH} x ${HEIGHT} values.`);
  recorded = {
    values,
    frames: meta.frames ?? 0,
    seconds: meta.seconds ?? 0,
    source: meta.source ?? "",
    simulated: Boolean(meta.simulated),
    time: new Date(),
  };
  cache = { source: null, kernel: 0, values: null };
  manual = false;
  $("rec-panel").hidden = false;
  $("rec-settings").hidden = false;
  $("rec-meta").textContent = `mean of ${recorded.frames} frames, ${number(recorded.seconds)} s | ${recorded.source} | ${recorded.time.toLocaleTimeString()}`;
  $("record-status").textContent = `Recorded ${recorded.frames} frames. Record again to replace the image.`;
  draw();
}

function displayValues() {
  const kernel = Number($("rec-smoothing").value);
  const denoise = $("rec-denoise").checked;
  if (cache.source !== recorded.values || cache.kernel !== kernel || cache.denoise !== denoise) {
    const source = denoise ? medianFilter(recorded.values) : recorded.values;
    cache = { source: recorded.values, kernel, denoise, values: smoothOverlay(source, WIDTH, HEIGHT, kernel) };
  }
  return cache.values;
}

const visibility = () => roiPresent.visibility ? rois.visibility : fullImage;
const stretch = () => roiPresent.stretch ? rois.stretch : fullImage;
const histogramRegion = () => roiPresent.stretch ? rois.stretch : roiPresent.visibility ? rois.visibility : fullImage;

function updateColorbar(values) {
  const domain = roiRange(values, fullImage, WIDTH, HEIGHT) ?? [0, 1];
  const minimum = Math.floor(domain[0]);
  const maximum = Math.max(Math.ceil(domain[1]), minimum + 1);
  const gap = (maximum - minimum) / 1000;
  let low = Number($("rec-low").value), high = Number($("rec-high").value);
  if (!manual) {
    const range = roiPercentileRange(values, stretch(), WIDTH, HEIGHT);
    if (range) [low, high] = range;
  }
  low = Math.max(minimum, Math.min(maximum - gap, low));
  high = Math.max(low + gap, Math.min(maximum, high));
  for (const [id, value] of [["rec-low", low], ["rec-high", high]]) {
    $(id).min = minimum; $(id).max = maximum; $(id).step = "any";
    $(id).value = value;
    $(id).setAttribute("aria-valuetext", `${number(value)} ADC`);
  }
  $("rec-low-value").textContent = `${number(low)} ADC`;
  $("rec-high-value").textContent = `${number(high)} ADC`;
  const stops = Array.from({ length: 65 }, (_, i) => {
    const t = (minimum + (maximum - minimum) * i / 64 - low) / (high - low);
    let alpha = Number($("rec-opacity").value) / 100;
    if ($("rec-low-transparent").checked) alpha *= Math.max(0, Math.min(1, t / .05));
    if ($("rec-high-transparent").checked) alpha *= Math.max(0, Math.min(1, (1 - t) / .05));
    return `rgba(${overlayColor(t, $("rec-palette").value).join(",")},${alpha}) ${i / 64 * 100}%`;
  });
  $("rec-histogram").parentElement.style.background = `linear-gradient(90deg, ${stops.join(",")})`;
  const region = histogramRegion();
  const key = `${region.x},${region.y},${region.w},${region.h},${minimum},${maximum}`;
  if (histogram?.values !== values || histogram.key !== key) {
    histogram = { values, key, ...overlayHistogram(values, region, WIDTH, HEIGHT, minimum, maximum) };
  }
  const canvas = $("rec-histogram"), context = canvas.getContext("2d");
  const { bins } = histogram, peak = Math.max(...bins);
  context.clearRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = "rgba(255,255,255,0.6)";
  context.strokeStyle = "rgba(0,0,0,0.8)";
  context.beginPath();
  context.moveTo(0, canvas.height);
  for (let i = 0; i < bins.length; i++) {
    const top = peak ? canvas.height * (1 - bins[i] / peak) : canvas.height;
    context.lineTo(i * canvas.width / bins.length, top);
    context.lineTo((i + 1) * canvas.width / bins.length, top);
  }
  context.lineTo(canvas.width, canvas.height);
  context.closePath(); context.fill(); context.stroke();
  canvas.setAttribute("aria-label", `${histogram.count} valid pixels in ${roiPresent.stretch ? "orange ROI" : roiPresent.visibility ? "white ROI" : "full image"}`);
  return { low, high };
}

function draw() {
  if (!recorded) return;
  const kernel = Number($("rec-smoothing").value);
  const smoothingLabel = kernel === 1 ? "Off" : `${kernel} x ${kernel}`;
  $("rec-smoothing-value").textContent = smoothingLabel;
  $("rec-smoothing").setAttribute("aria-valuetext", smoothingLabel);
  $("rec-opacity-value").textContent = `${$("rec-opacity").value}%`;
  const values = displayValues();
  const { low, high } = updateColorbar(values);
  const [black, white] = displayRange(values);
  const source = document.createElement("canvas");
  source.width = WIDTH; source.height = HEIGHT;
  const ctx = source.getContext("2d"), base = ctx.createImageData(WIDTH, HEIGHT);
  for (let i = 0; i < size; i++) {
    const gray = Math.max(0, Math.min(255, (values[i] - black) / (white - black || 1) * 255));
    base.data.set([gray, gray, gray, 255], i * 4);
  }
  ctx.putImageData(base, 0, 0);
  const color = document.createElement("canvas");
  color.width = WIDTH; color.height = HEIGHT;
  color.getContext("2d").putImageData(new ImageData(overlayPixels(values, visibility(), WIDTH, HEIGHT, {
    low, high, opacity: Number($("rec-opacity").value) / 100,
    transparentLow: $("rec-low-transparent").checked, transparentHigh: $("rec-high-transparent").checked,
    palette: $("rec-palette").value,
  }), WIDTH, HEIGHT), 0, 0);
  ctx.drawImage(color, 0, 0);

  const canvas = $("rec-canvas");
  const rotation = Number($("rotation").value);
  const { h, v } = flips();
  canvas.width = rotation % 180 ? HEIGHT : WIDTH;
  canvas.height = rotation % 180 ? WIDTH : HEIGHT;
  const output = canvas.getContext("2d");
  output.setTransform(1, 0, 0, 1, 0, 0);
  output.translate(canvas.width / 2, canvas.height / 2);
  output.scale(h ? -1 : 1, v ? -1 : 1);
  output.rotate(rotation * Math.PI / 180);
  output.drawImage(source, -WIDTH / 2, -HEIGHT / 2);
  if (recorded.simulated) {
    output.save();
    output.setTransform(1, 0, 0, 1, 0, 0);
    drawSimulatedCanvasBadge(output, canvas.width, canvas.height);
    output.restore();
  }
  // Save PNG uses the composite without ROI handles.
  image.width = canvas.width; image.height = canvas.height;
  image.getContext("2d").drawImage(canvas, 0, 0);
  output.translate(-WIDTH / 2, -HEIGHT / 2);
  const selected = $("rec-roi-edit").value;
  if (!$("rec-hide-roi").checked) for (const [kind, colorName] of [["visibility", "#ffffff"], ["stretch", "#ffad48"]]) {
    if (!roiPresent[kind]) continue;
    const box = rois[kind], active = selected === kind;
    output.strokeStyle = colorName; output.lineWidth = active ? 1 : .6;
    output.setLineDash(active ? [3, 2] : [1, 3]);
    output.strokeRect(box.x + .5, box.y + .5, box.w - 1, box.h - 1);
    output.setLineDash([]);
    if (active) {
      output.fillStyle = colorName;
      for (const x of [box.x, box.x + box.w - 1]) for (const y of [box.y, box.y + box.h - 1]) output.fillRect(x - 1, y - 1, 3, 3);
    }
  }
  const range = roiRange(recorded.values, visibility(), WIDTH, HEIGHT);
  $("rec-info").textContent = `Colors ${number(low)} to ${number(high)} ADC${manual ? " (manual)" : ""} | ` +
    `${roiPresent.stretch ? "orange ROI stretch" : "full-image stretch"} | median ${$("rec-denoise").checked ? "on" : "off"}, smoothing ${smoothingLabel} | ` +
    `${roiPresent.visibility ? "white ROI" : "full image"} raw mean ${range ? `${number(range[0])} to ${number(range[1])}` : "--"} ADC (relative, not temperature)`;
}

function updateRoiControls() {
  roiToolbar.update(roiPresent);
  $("rec-roi-status").textContent =
    `${roiPresent.stretch ? "Orange ROI sets the color range." : "No orange ROI: full-image color range."} ` +
    `${roiPresent.visibility ? "White ROI limits the colored area." : "No white ROI: full-image visibility."}`;
}

function addRoi(kind) {
  $("rec-hide-roi").checked = false;
  if (!roiPresent[kind]) {
    roiPresent[kind] = true;
    rois[kind] = { x: 64, y: 48, w: 128, h: 96 };
    if (kind === "stretch") manual = false;
  }
  $("rec-roi-edit").value = kind;
  updateRoiControls();
  draw();
  $("rec-canvas").focus({ preventScroll: true });
}

function deleteRoi(kind = $("rec-roi-edit").value) {
  if (!roiPresent[kind]) return;
  drag = null;
  roiPresent[kind] = false;
  rois[kind] = { ...fullImage };
  if (kind === "stretch") manual = false;
  if ($("rec-roi-edit").value === kind) $("rec-roi-edit").value = "";
  updateRoiControls();
  draw();
}

function setEditedRoi(rectangle) {
  const kind = $("rec-roi-edit").value;
  if (!roiPresent[kind] || !validRoi(rectangle, WIDTH, HEIGHT)) return;
  rois[kind] = rectangle;
  if (kind === "stretch") manual = false;
  draw();
}

function point(event) {
  const rect = $("rec-canvas").getBoundingClientRect();
  let u = (event.clientX - rect.left) / rect.width, v = (event.clientY - rect.top) / rect.height;
  const flip = flips();
  if (flip.h) u = 1 - u;
  if (flip.v) v = 1 - v;
  return sensorPoint(u, v, WIDTH, HEIGHT, Number($("rotation").value));
}

const canvas = $("rec-canvas");
canvas.addEventListener("pointerdown", (event) => {
  const kind = $("rec-roi-edit").value;
  if (event.button !== 0 || !recorded || !roiPresent[kind] || $("rec-hide-roi").checked) return;
  canvas.focus({ preventScroll: true });
  const p = point(event), r = rois[kind];
  const corners = [
    { x: r.x, y: r.y }, { x: r.x + r.w - 1, y: r.y },
    { x: r.x, y: r.y + r.h - 1 }, { x: r.x + r.w - 1, y: r.y + r.h - 1 },
  ];
  const corner = corners.findIndex((c) => Math.hypot(c.x - p.x, c.y - p.y) <= 5);
  const inside = p.x >= r.x && p.x < r.x + r.w && p.y >= r.y && p.y < r.y + r.h;
  const mode = event.shiftKey ? "draw" : corner >= 0 ? "resize" : inside ? "move" : "draw";
  drag = { pointer: event.pointerId, mode, start: p, rectangle: r, anchor: mode === "resize" ? corners[3 - corner] : p };
  canvas.style.cursor = mode === "move" ? "grabbing" : roiInteractionCursor(p, r, WIDTH, HEIGHT, Number($("rotation").value), flips(), event.shiftKey);
  canvas.setPointerCapture(event.pointerId);
  event.preventDefault();
});
canvas.addEventListener("pointermove", (event) => {
  if (!drag) {
    const kind = $("rec-roi-edit").value;
    canvas.style.cursor = (!recorded || !roiPresent[kind] || $("rec-hide-roi").checked)
      ? "default"
      : roiInteractionCursor(point(event), rois[kind], WIDTH, HEIGHT, Number($("rotation").value), flips(), event.shiftKey);
    return;
  }
  if (drag.pointer !== event.pointerId) return;
  const p = point(event);
  if (drag.mode === "move") {
    setEditedRoi({ ...drag.rectangle,
      x: Math.max(0, Math.min(WIDTH - drag.rectangle.w, drag.rectangle.x + p.x - drag.start.x)),
      y: Math.max(0, Math.min(HEIGHT - drag.rectangle.h, drag.rectangle.y + p.y - drag.start.y)) });
  } else {
    setEditedRoi({ x: Math.min(drag.anchor.x, p.x), y: Math.min(drag.anchor.y, p.y),
      w: Math.abs(p.x - drag.anchor.x) + 1, h: Math.abs(p.y - drag.anchor.y) + 1 });
  }
});
for (const name of ["pointerup", "pointercancel", "lostpointercapture"]) canvas.addEventListener(name, () => { drag = null; });
$("rec-panel").addEventListener("keydown", (event) => {
  if (event.key !== "Delete" || event.target.closest("input, textarea, [contenteditable=true]")) return;
  if (!$("rec-roi-edit").value) return;
  event.preventDefault();
  deleteRoi();
});

$("record-image").addEventListener("click", record);
$("record-seconds").addEventListener("input", durationLabel);
$("record-cancel").addEventListener("click", () => { if (recording) recording.cancelled = true; });
$("rec-roi-edit").addEventListener("change", () => { updateRoiControls(); draw(); });
for (const id of ["rec-palette", "rec-opacity", "rec-smoothing", "rec-denoise", "rec-low-transparent", "rec-high-transparent", "rec-hide-roi",
  "rotation", "flip-horizontal", "flip-vertical"]) {
  $(id).addEventListener("input", draw);
  $(id).addEventListener("change", draw);
}
$("rec-hide-roi").addEventListener("input", () => { drag = null; updateRoiControls(); });
for (const id of ["rec-low", "rec-high"]) $(id).addEventListener("input", () => {
  manual = true;
  const gap = (Number($(id).max) - Number($(id).min)) / 1000;
  if (id === "rec-low") $(id).value = Math.min(Number($(id).value), Number($("rec-high").value) - gap);
  else $(id).value = Math.max(Number($(id).value), Number($("rec-low").value) + gap);
  draw();
});
$("rec-reset").addEventListener("click", () => {
  manual = false;
  $("rec-low-transparent").checked = false;
  $("rec-high-transparent").checked = false;
  draw();
});
$("rec-auto").addEventListener("click", () => {
  if (!recorded) return;
  try {
    const estimate = autoOverlayLimits(displayValues(), histogramRegion(), WIDTH, HEIGHT);
    if (!(estimate.high > estimate.low)) throw new Error("Auto found no contrast in the selected region.");
    $("rec-low").value = estimate.low; $("rec-high").value = estimate.high;
    $("rec-low-transparent").checked = estimate.transparentLow;
    $("rec-high-transparent").checked = estimate.transparentHigh;
    manual = true;
    draw();
  } catch (error) {
    $("rec-info").textContent = error.message;
    $("rec-info").closest("details").open = true;
  }
});
$("rec-save").addEventListener("click", () => {
  if (!recorded) return;
  const { href, extension } = canvasToLosslessImage(image);
  const link = document.createElement("a");
  const stamp = recorded.time.toISOString().replace(/[:.]/g, "-");
  link.download = `firefly-recorded-${stamp}.${extension}`;
  link.href = href;
  link.click();
});
$("rec-save-f32")?.addEventListener("click", async () => {
  if (!recorded) return;
  try {
    const bytes = await encodeF32Gz([recorded.values], HEIGHT, WIDTH);
    const url = URL.createObjectURL(new Blob([bytes], { type: "application/gzip" }));
    const link = document.createElement("a");
    const stamp = recorded.time.toISOString().replace(/[:.]/g, "-");
    link.download = `firefly-recorded-${stamp}.f32.gz`;
    link.href = url;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  } catch (error) {
    $("rec-info").textContent = error.message;
    $("rec-info").closest("details").open = true;
  }
});

decorateIconButton("rec-reset", "reset", "Reset color limits");
decorateIconButton("rec-auto", "auto", "Auto color limits");
decorateButton("rec-save", "save");
decorateButton("rec-save-f32", "save");
updateRoiControls();
durationLabel();
// Test hook: inspect state and inject a recorded mean without camera hardware.
window.fireflyRecorded = {
  show,
  get state() { return recorded && { frames: recorded.frames, seconds: recorded.seconds, manual, roiPresent: { ...roiPresent }, rois: structuredClone(rois),
    low: Number($("rec-low").value), high: Number($("rec-high").value) }; },
  get values() { return recorded?.values; },
};
