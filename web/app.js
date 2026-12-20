import { WIDTH, HEIGHT, CAPTURE_HEIGHT, VALID_CAPTURE_HEIGHTS, INFERNO as inferno, decodeVideoFrame, decodeLuminance8Bit, referenceForFormat, flatField, medianFilter, displayRange, unwrapHighByte, CHROMA_SUBSAMPLED } from "./decoder.js";
import { backendAvailable, backendStatus, apiUrl, reprobeBackend } from "./backend.js";
import { FrameAccumulator } from "./integrate.js";
import { loadReference, saveReference } from "./reference-store.js";
import { canvasToLosslessImage } from "./f32-maps.js";
import { virtualBench } from "./virtual-bench.js";
import { drawSimulatedCanvasBadge } from "./watermark.js";

const $ = (id) => document.getElementById(id);
let backendMismatch = false;
const canvas = $("thermal");
const context = canvas.getContext("2d");
const scratch = document.createElement("canvas");
scratch.width = WIDTH;
scratch.height = HEIGHT;
const scratchContext = scratch.getContext("2d");
const video = $("webcam");
const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
let stream = null;
let generation = 0;
let callbackId = null;
let virtualTimerId = null;
let abortController = null;
let running = false;
let busy = false;
let frames = 0;
const frameTimes = [];
let fps = 0;
let latest = null;
let badMask = null;
let badMaskTried = 0;
// null until the probe resolves; false on a static host without a local hardware bridge.
let backend = null;
// Backend-free browser path only: user-captured uniform-scene reference.
let userReference = null;
let referenceCapture = null;
let browserCameraId = null;
let referenceFormat = null;
let referenceRequiresCapture = true;
let referenceStorageNote = "";
const REFERENCE_FRAMES = 25;
const captureCanvas = document.createElement("canvas");
captureCanvas.width = WIDTH;
captureCanvas.height = HEIGHT;
const captureContext = captureCanvas.getContext("2d", { willReadFrequently: true });
const easyMode = () => document.body.dataset.mode !== "advanced";

async function loadBadPixels(force = false) {
  if (!force && (badMask || performance.now() - badMaskTried < 2000)) return;
  badMaskTried = performance.now();
  try {
    const response = await fetch(apiUrl("/api/badpixels"));
    if (!response.ok) return;
    const mask = new Uint8Array(await response.arrayBuffer());
    if (mask.length !== WIDTH * HEIGHT) return;
    badMask = mask;
    const count = mask.reduce((sum, value) => sum + value, 0);
    $("dead-pixel-count").textContent = count;
    render();
  } catch (error) { console.warn("Cannot load dead-pixel mask", error); }
}

// Display only: replace flagged pixels by the median of their valid 8-neighbours.
function concealDeadPixels(source) {
  const output = source.slice();
  const values = [];
  for (let index = 0; index < badMask.length; index++) {
    if (!badMask[index]) continue;
    const x = index % WIDTH, y = (index - x) / WIDTH;
    values.length = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const nx = x + dx, ny = y + dy;
      if ((dx || dy) && nx >= 0 && nx < WIDTH && ny >= 0 && ny < HEIGHT && !badMask[ny * WIDTH + nx]) values.push(source[ny * WIDTH + nx]);
    }
    if (values.length) { values.sort((a, b) => a - b); output[index] = values[values.length >> 1]; }
  }
  return output;
}
const recent = [];
let averaged = null;

function averageWindow() { return Number($("live-average").value); }

function trimRecent() {
  while (recent.length > averageWindow()) recent.shift();
}

// Display-only temporal mean of the last N frames; measurements always receive raw frames.
function averageRecent() {
  if (recent.length === 1) return recent[0];
  const sum = new Float32Array(recent[0].length);
  for (const frame of recent) for (let i = 0; i < sum.length; i++) sum[i] += frame[i];
  for (let i = 0; i < sum.length; i++) sum[i] /= recent.length;
  return sum;
}

function liveAverageLabel() {
  const n = averageWindow();
  $("live-average-value").textContent = n === 1 ? "1 frame (off)" : `${n} frames`;
  $("live-average").setAttribute("aria-valuetext", `${n} frames`);
}
let reference = null;
let cameraConfig = null;
let lockinActive = false;
let temperatureValues = null;
let displayLimits = null;
let temperatureAt = 0;
const displayImage = scratchContext.createImageData(WIDTH, HEIGHT);
const paletteLut = Array.from({length: 256}, (_, i) => {
  const position = i / 255 * (inferno.length - 1);
  const start = Math.min(inferno.length - 2, Math.floor(position));
  return inferno[start].map((value, c) => Math.round(value + (position-start) * (inferno[start+1][c]-value)));
});

window.thermalDiagnostics = { transport: null, frames: 0, format: null, error: null };

async function api(path, method = "POST", signal, body) {
  const response = await fetch(apiUrl(path), body === undefined ? { method, signal }
    : { method, signal, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!response.ok) {
    const detail = await response.json();
    throw new Error(detail.error || `Camera request failed (${response.status}).`);
  }
  return response;
}

function status(message, live = false) {
  $("status").textContent = message;
  $("status").classList.toggle("live", live);
}

const BRIDGE_NOTE_DISMISSED_KEY = "firefly.dismissBridgeNote";

function syncBridgeBrowserNote() {
  const note = $("bridge-browser-note");
  if (!note) return;
  let dismissed = false;
  try { dismissed = localStorage.getItem(BRIDGE_NOTE_DISMISSED_KEY) === "true"; } catch { /* ignore */ }
  note.hidden = !(backend === false && !backendMismatch && !dismissed);
}

function syncTransportAvailability() {
  const nativeOption = $("transport")?.querySelector('option[value="native"]');
  if (!nativeOption) return;
  if (backend === false) {
    nativeOption.disabled = true;
    nativeOption.textContent = "Local Bridge (16-bit + shutter — not running)";
    if ($("transport").value === "native") {
      $("transport").value = "browser";
      transportNote();
    }
  } else if (backend === true) {
    nativeOption.disabled = false;
    nativeOption.textContent = "Local Bridge (16-bit + shutter)";
    let savedTransport = null;
    try { savedTransport = localStorage.getItem("irlit.transport"); } catch { /* ignore */ }
    if (!savedTransport && !running && $("transport").value === "browser") {
      $("transport").value = "native";
      transportNote();
    }
  }
  syncBridgeBrowserNote();
}

function controls() {
  $("connect").disabled = busy || running || lockinActive || backendMismatch;
  $("stop").disabled = busy || !running;
  $("calibrate").hidden = backend === false;
  $("calibrate").disabled = busy || !running || lockinActive || backend === false;
  $("snapshot").disabled = !latest;
  $("transport").disabled = busy || running || lockinActive;
  $("camera").disabled = busy || running || $("transport").value !== "browser";
  for (const id of ["gain-low", "gain-high"]) $(id).disabled = busy || lockinActive || !running || $("transport").value !== "native";
  $("browser-reference-group").hidden = !(running && backend === false && $("transport").value === "browser");
  $("browser-reference").disabled = busy || !!referenceCapture;
  $("reference-start").disabled = !running || !referenceFormat || !!referenceCapture;
  $("reference-dismiss").textContent = userReference && !referenceCapture ? "Cancel" : "Disconnect";
  $("reference-show").disabled = !userReference;
}

function browserSourceLabel() {
  if (!referenceRequiresCapture && !userReference) {
    $("source-label").textContent = "BROWSER USB-C / 8-BIT CAMERA NUC";
    $("reference-note").textContent = `On-camera shutter NUC active (8-bit USB video). Optional: capture a uniform reference for extra flat-fielding. ${referenceStorageNote}`.trim();
    return;
  }
  $("source-label").textContent = userReference ? "BROWSER WEBCAM / USER REFERENCE" : "BROWSER WEBCAM / REFERENCE REQUIRED";
  $("reference-note").textContent = userReference
    ? `Flat-field: your uniform-scene reference (not a shutter calibration). ${referenceStorageNote} Recapture if the image drifts.`
    : `Reference required: fit a lens cap or fill the view with defocused white paper, then capture. ${referenceStorageNote}`;
}

function referenceReady(ready) {
  window.thermalDiagnostics.referenceRequired = !ready;
  recent.length = 0; averaged = null; displayLimits = null;
  window.dispatchEvent(new CustomEvent("thermal-reference-state", { detail: { ready } }));
  if (!ready) {
    latest = null;
    $("snapshot").disabled = true;
    canvas.classList.remove("visible");
    $("placeholder").hidden = false;
    $("placeholder").querySelector("h2").textContent = "Uniform reference required";
    $("placeholder").querySelector("p").textContent = "Fit a lens cap or fill the view with defocused white paper, then capture a reference.";
    status("Reference required");
  }
}

function referencePrompt() {
  $("reference-title").textContent = userReference ? "Recapture uniform reference" : "Uniform reference required";
  $("reference-dismiss").textContent = userReference ? "Cancel" : "Disconnect";
  $("reference-progress").textContent = referenceStorageNote;
  $("reference-dialog").showModal();
  controls();
}

function showError(error) {
  const message = error.name === "NotReadableError"
    ? "The webcam is busy or Chrome could not open it. Close other camera tabs or applications, then reconnect."
    : error.message;
  $("error").textContent = message;
  $("error").hidden = false;
  window.thermalDiagnostics.error = message;
  status("Camera error");
}

function releaseBrowser() {
  if (virtualTimerId !== null) {
    clearInterval(virtualTimerId);
    virtualTimerId = null;
  }
  if (callbackId !== null) {
    if (video.cancelVideoFrameCallback) video.cancelVideoFrameCallback(callbackId);
    else cancelAnimationFrame(callbackId);
  }
  callbackId = null;
  if (stream) stream.getTracks().forEach((track) => track.stop());
  stream = null;
  video.srcObject = null;
}

async function stop({ skipBackendStop = false } = {}) {
  generation++;
  abortController?.abort();
  abortController = null;
  releaseBrowser();
  running = false;
  referenceCapture = null;
  $("reference-dialog").close();
  window.dispatchEvent(new CustomEvent("thermal-reference-state", { detail: { ready: false } }));
  controls();
  if (backend && !skipBackendStop) await api("/api/stop");
  status("Disconnected");
}

export async function stopLiveCamera(options = {}) {
  await stop(options);
  $("fps").textContent = "--";
  $("source-label").textContent = "CAMERA STOPPED / LAST FRAME";
  window.thermalDiagnostics.cameraStopped = true;
  status("Camera stopped");
}

window.addEventListener("thermal-saved-scene", async (event) => {
  try {
    await stop();
    $("preview-mode").value = "adc";
    displayLimits = null;
    frames = 0; frameTimes.length = 0; fps = 0;
    recent.length = 0; averaged = null;
    window.thermalDiagnostics = {
      transport: "saved",
      simulated: Boolean(event.detail.simulated),
      frames: 1,
      format: event.detail.simulated ? "Saved simulated demo scene" : "Saved calibrated scene",
      error: null,
    };
    showFrame(event.detail.frame);
    $("source-label").textContent = event.detail.simulated ? "SAVED DEMO / SIMULATED" : "SAVED MEASUREMENT / OFFLINE";
    $("frame-label").textContent = event.detail.label;
    $("fps").textContent = "--";
    status("Saved example");
    controls();
  } catch (error) { showError(error); }
});

async function devices() {
  const selected = $("camera").value;
  const cameras = (await navigator.mediaDevices.enumerateDevices())
    .filter((device) => device.kind === "videoinput" && (device.label || device.deviceId));
  $("camera").replaceChildren();
  cameras.forEach((device, index) => {
    const option = new Option(device.label || `USB Camera ${index + 1}`, device.deviceId);
    $("camera").add(option);
  });
  document.body.classList.toggle("multi-camera-browser", backend === false && cameras.length > 1);
  const preferred = cameras.find((device) => device.deviceId === selected)
    || cameras.find((device) => /T2S|3474:6002|infiray|xinfrared|thermal|tiny1|xtherm/i.test(device.label))
    || cameras.find((device) => /usb|external|uvc/i.test(device.label))
    || cameras.find((device) => !/front|back|facing front|facing back|integrated|facetime|built-in/i.test(device.label))
    || cameras[0];
  if (preferred) $("camera").value = preferred.deviceId;
  return cameras;
}

async function tryEnableVendorRawMode(track) {
  try {
    const capabilities = typeof track.getCapabilities === "function" ? track.getCapabilities() : null;
    const zoom = capabilities?.zoom;
    if (zoom && (zoom.max === undefined || zoom.max >= 0x8004)) {
      await track.applyConstraints({ advanced: [{ zoom: 0x8004 }] });
      await delay(80);
      await track.applyConstraints({ advanced: [{ zoom: 0x8000 }] }).catch(() => {});
      window.thermalDiagnostics.uvcRawEnabled = true;
    }
  } catch {
    // Mobile/UVC bridges that do not expose vendor zoom commands fall back cleanly.
  }
}

async function openThermalBrowserStream(deviceId) {
  const attempts = [
    {
      deviceId: deviceId ? { exact: deviceId } : undefined,
      width: { exact: WIDTH },
      height: { exact: CAPTURE_HEIGHT },
      frameRate: { ideal: 25 },
      resizeMode: "none",
    },
    {
      deviceId: deviceId ? { exact: deviceId } : undefined,
      width: { exact: WIDTH },
      height: { exact: HEIGHT },
      frameRate: { ideal: 25 },
      resizeMode: "none",
    },
    {
      deviceId: deviceId ? { exact: deviceId } : undefined,
      width: { ideal: WIDTH },
      height: { ideal: CAPTURE_HEIGHT },
      frameRate: { ideal: 25 },
    },
  ];
  let lastError = null;
  for (const constraints of attempts) {
    try {
      return await navigator.mediaDevices.getUserMedia({ audio: false, video: constraints });
    } catch (error) {
      lastError = error;
      if (error?.name !== "OverconstrainedError") throw error;
    }
  }
  throw new Error(
    lastError?.name === "OverconstrainedError"
      ? "Selected camera does not support 256x196 or 256x192 thermal output. Select the USB thermal camera, not the built-in RGB camera."
      : (lastError?.message || "Cannot open USB thermal camera."),
  );
}

async function connect({throwOnError = false} = {}) {
  if (busy) {
    if (throwOnError) throw new Error("A camera operation is already in progress. Wait for it to finish.");
    return;
  }
  busy = true;
  window.thermalDiagnostics.calibrating = true;
  controls();
  $("error").hidden = true;
  window.thermalDiagnostics.error = null;
  try {
    backend = await backendAvailable;
    const requestedVirtual = document.body.dataset.demo === "true" || $("transport").value === "virtual";
    if (requestedVirtual) {
      $("transport").value = "virtual";
    } else if (!backend) {
      $("transport").value = "browser";
    }
    await stop();
    // Windows releases an exclusive capture handle asynchronously after track.stop().
    await delay(requestedVirtual ? 30 : 400);
    const token = generation;
    latest = null;
    badMask = null;
    recent.length = 0; averaged = null;
    temperatureValues = null;
    reference = null;
    userReference = null;
    browserCameraId = null; referenceFormat = null; referenceStorageNote = "";
    frames = 0;
    frameTimes.length = 0;
    fps = 0;
    $("frames").textContent = "0";
    $("fps").textContent = "--";
    status("Preparing sensor...");
    cameraConfig = backend ? await (await api("/api/status", "GET")).json() : null;
    const transport = $("transport").value;
    window.thermalDiagnostics = {
      transport,
      simulated: transport === "virtual",
      frames: 0,
      format: null,
      error: null,
      calibrating: true,
    };
    if (transport === "virtual") {
      if ($("preview-mode").value === "temperature") $("preview-mode").value = "adc";
      if (backend) {
        await api("/api/virtual/start");
        if (token !== generation) { await api("/api/stop"); return; }
        running = true;
        $("source-label").textContent = "SIMULATED DEMO / 16-BIT VIRTUAL PCB";
        window.thermalDiagnostics.referenceRequired = false;
        window.dispatchEvent(new CustomEvent("thermal-reference-state", { detail: { ready: true } }));
        abortController = new AbortController();
        nativeLoop(token, abortController.signal);
      } else {
        virtualBench.resetThermalState();
        running = true;
        $("source-label").textContent = "SIMULATED DEMO / VIRTUAL PCB (25 FPS)";
        window.thermalDiagnostics.format = "VirtualFloat32-256x192";
        window.thermalDiagnostics.bitDepth = 16;
        window.thermalDiagnostics.referenceRequired = false;
        window.dispatchEvent(new CustomEvent("thermal-reference-state", { detail: { ready: true } }));
        let lastTick = performance.now();
        showFrame(virtualBench.nextFrame(0.04));
        virtualTimerId = setInterval(() => {
          if (token !== generation || !running) return;
          const now = performance.now();
          const dt = Math.min(0.2, Math.max(0.005, (now - lastTick) / 1000));
          lastTick = now;
          showFrame(virtualBench.nextFrame(dt));
        }, 40);
      }
    } else if (transport === "browser") {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error("Camera access requires HTTPS or localhost in a modern browser (USB-C iPad on iPadOS 17+, Chrome/Edge on desktop, or LineageOS 24 Android).");
      }
      let cameras = await devices();
      if (!cameras.length) {
        const permission = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        permission.getTracks().forEach((track) => track.stop());
        await delay(400);
        cameras = await devices();
      }
      const selected = cameras.find((device) => device.deviceId === $("camera").value);
      if (!selected) {
        throw new Error("No USB thermal camera detected. Connect the camera over USB-C and try again.");
      }
      if (/front|back|facing front|facing back|integrated|facetime|built-in/i.test(selected.label)
          && !/T2S|3474:6002|thermal|usb|external/i.test(selected.label)) {
        const ua = navigator.userAgent || "";
        const hint = /\bPixel\b/i.test(ua)
          ? " Stock Google Pixel OS omits AOSP ExternalCameraProvider for USB UVC cameras; use LineageOS 24 (with ExternalCameraProvider enabled), iPadOS 17+ on a USB-C iPad, or desktop Chrome/Edge."
          : "";
        throw new Error(`Select the T2S+ / USB thermal camera, not the integrated RGB camera.${hint}`);
      }
      browserCameraId = selected.deviceId;
      const calibration = null;
      if (token !== generation) return;
      const calibrationBytes = calibration
        ? Uint8Array.from(atob(calibration.reference), (value) => value.charCodeAt(0)) : null;
      const prepared = performance.now();
      await delay(100);
      stream = await openThermalBrowserStream(selected.deviceId);
      if (token !== generation) { releaseBrowser(); return; }
      const track = stream.getVideoTracks()[0];
      track.addEventListener("ended", () => fail(new Error("Webcam disconnected."), token), { once: true });
      if (!backend) await tryEnableVendorRawMode(track);
      video.srcObject = stream;
      await video.play();
      if (!video.videoWidth && video.readyState < 1) {
        await Promise.race([
          new Promise((resolve) => video.addEventListener("loadedmetadata", resolve, { once: true })),
          delay(1000),
        ]);
      }
      const settings = track.getSettings();
      const actualW = settings.width || video.videoWidth;
      const actualH = settings.height || video.videoHeight;
      if (actualW !== WIDTH || !VALID_CAPTURE_HEIGHTS.includes(actualH)) {
        throw new Error(`Unexpected webcam dimensions ${actualW}x${actualH}. Select the 256x192/196 USB thermal camera.`);
      }
      window.thermalDiagnostics.settings = settings;
      running = true;
      referenceRequiresCapture = actualH === CAPTURE_HEIGHT;
      if (calibration) $("source-label").textContent = "BROWSER WEBCAM / APPROXIMATE";
      else { referenceReady(false); browserSourceLabel(); }
      browserLoop(token, prepared, calibrationBytes, calibration?.referenceFrames);
    } else {
      await api("/api/native/start");
      if (token !== generation) { await api("/api/stop"); return; }
      running = true;
      $("source-label").textContent = "LOSSLESS 16-BIT RAW";
      abortController = new AbortController();
      nativeLoop(token, abortController.signal);
    }
    controls();
  } catch (error) {
    releaseBrowser();
    running = false;
    showError(error);
    if (throwOnError) throw error;
  } finally {
    busy = false;
    window.thermalDiagnostics.calibrating = false;
    controls();
  }
}

export async function ensureLosslessCamera() {
  const demoActive = document.body.dataset.demo === "true" || $("transport").value === "virtual";
  if (demoActive) {
    if (running && $("transport").value === "virtual") return;
    if (busy) throw new Error("A camera operation is already in progress. Wait for it to finish.");
    $("transport").value = "virtual";
    transportNote();
    await connect({ throwOnError: true });
    return;
  }
  if (!backend) {
    if (running && $("transport").value === "browser") {
      if (window.thermalDiagnostics?.referenceRequired) {
        throw new Error("Capture a uniform camera reference first (lens cap or defocused paper) before starting lock-in.");
      }
      return;
    }
    if (busy) throw new Error("A camera operation is already in progress. Wait for it to finish.");
    $("transport").value = "browser";
    transportNote();
    await connect({throwOnError: true});
    if (!running || window.thermalDiagnostics?.referenceRequired) {
      throw new Error("Connect the USB thermal camera and capture a uniform reference (if prompted) before starting lock-in.");
    }
    return;
  }
  const camera = await (await api("/api/status", "GET")).json();
  if (running && $("transport").value === "native" && camera.nativeRunning && !camera.simulated) return;
  if (busy) throw new Error("A camera operation is already in progress. Wait for it to finish.");
  $("transport").value = "native";
  transportNote();
  await connect({throwOnError: true});
  const connected = await (await api("/api/status", "GET")).json();
  if (!running || !connected.nativeRunning) throw new Error("The 16-bit raw camera capture did not start.");
}

export async function prepareGuidedCamera() {
  if (busy) throw new Error("A camera operation is already in progress.");
  if (document.body.dataset.demo === "true" || $("transport").value === "virtual") {
    await ensureLosslessCamera();
    return;
  }
  if (!backend) {
    await ensureLosslessCamera();
    return;
  }
  if (running && $("transport").value === "browser") await stopLiveCamera();
  $("transport").value = "native";
  transportNote();
}

export async function attachGuidedPreview() {
  if (!backend || running || busy) return;
  const camera = await (await api("/api/status", "GET")).json();
  if (!camera.nativeRunning || camera.calibrating) return;
  releaseBrowser();
  const token = ++generation;
  cameraConfig = camera;
  badMask = null;
  recent.length = 0; averaged = null;
  temperatureValues = null;
  frames = 0; fps = 0; frameTimes.length = 0;
  const isVirtual = Boolean(camera.simulated);
  $("transport").value = isVirtual ? "virtual" : "native";
  $("source-label").textContent = isVirtual ? "SIMULATED DEMO / 16-BIT VIRTUAL PCB" : "LOSSLESS 16-BIT RAW";
  window.thermalDiagnostics = {
    transport: isVirtual ? "virtual" : "native",
    simulated: isVirtual,
    frames: 0,
    error: null,
    calibrating: false,
  };
  running = true;
  abortController = new AbortController();
  nativeLoop(token, abortController.signal);
  controls();
}

export async function startDemoCamera() {
  $("transport").value = "virtual";
  transportNote();
  await connect({ throwOnError: true });
}

export async function stopDemoCamera(restoreTransport = null) {
  await stop();
  const nextTransport = restoreTransport && restoreTransport !== "virtual"
    ? restoreTransport
    : (backend ? "native" : "browser");
  $("transport").value = nextTransport;
  window.thermalDiagnostics = { transport: null, simulated: false, frames: 0, format: null, error: null };
  latest = null;
  canvas.classList.remove("visible");
  $("placeholder").hidden = false;
  $("placeholder").querySelector("h2").textContent = "Ready when you are";
  $("placeholder").querySelector("p").textContent = "Connect the infrared camera to begin live capture.";
  $("source-label").textContent = "THERMAL SENSOR";
  $("frame-label").textContent = "WAITING FOR CAMERA";
  $("fps").textContent = "--";
  $("frames").textContent = "0";
  transportNote();
}

async function fail(error, token) {
  if (token !== generation) return;
  try {
    await stop();
  } catch (stopError) {
    error = new Error(`${error.message} Camera cleanup also failed: ${stopError.message}`);
  }
  showError(error);
}

function browserLoop(token, prepared, calibrationBytes, calibrationCount) {
  // Only meaningful after flat-fielding; raw frames are dominated by the fixed pattern.
  const restoreHighByte = (frame, format, bitDepth) =>
    bitDepth === 16 && CHROMA_SUBSAMPLED.includes(format) ? unwrapHighByte(frame) : frame;
  const schedule = (fn) => {
    if (video.requestVideoFrameCallback) callbackId = video.requestVideoFrameCallback(fn);
    else callbackId = requestAnimationFrame(fn);
  };
  const next = () => {
    schedule(async () => {
      if (token !== generation) return;
      if (video.readyState < 2) {
        next();
        return;
      }
      let frame;
      try {
        let decodedResult;
        let formatKey;
        if (typeof window.VideoFrame === "function") {
          try {
            frame = new VideoFrame(video);
            if (frame.format) {
              if (frame.codedWidth !== WIDTH || !VALID_CAPTURE_HEIGHTS.includes(frame.codedHeight)) {
                throw new Error("Browser changed the sensor dimensions; reconnect without scaling.");
              }
              const bytes = new Uint8Array(frame.allocationSize());
              const planes = await frame.copyTo(bytes);
              if (token !== generation) return;
              decodedResult = decodeVideoFrame(bytes, planes, frame.format, frame.codedWidth, frame.codedHeight);
              formatKey = frame.codedHeight === CAPTURE_HEIGHT ? frame.format : `${frame.format}-192`;
            }
          } catch (vfError) {
            if (/sensor dimensions/i.test(vfError?.message || "")) throw vfError;
            // WebKit (iPadOS 17+ Safari) exposes VideoFrame for GPU textures where format is null
            // or copyTo() rejects with NotSupportedError; fall through cleanly to 2D canvas RGBA.
            decodedResult = null;
          }
        }
        if (!decodedResult) {
          if (video.videoWidth !== WIDTH || !VALID_CAPTURE_HEIGHTS.includes(video.videoHeight)) {
            throw new Error("Browser changed the sensor dimensions; reconnect without scaling.");
          }
          captureContext.drawImage(video, 0, 0, WIDTH, HEIGHT, 0, 0, WIDTH, HEIGHT);
          const rgba = captureContext.getImageData(0, 0, WIDTH, HEIGHT).data;
          decodedResult = {
            values: decodeLuminance8Bit(rgba, WIDTH * 4, "RGBA", WIDTH, HEIGHT),
            bitDepth: 8,
            mode: "canvas8",
            requiresReference: false,
          };
          formatKey = "CANVAS-RGBA-192";
        }
        const { values: decoded, bitDepth, requiresReference } = decodedResult;
        window.thermalDiagnostics.format = formatKey;
        window.thermalDiagnostics.bitDepth = bitDepth;
        const elapsed = performance.now() - prepared;
        if (!calibrationBytes) {
          if (referenceFormat !== formatKey) {
            referenceCapture = null;
            referenceStorageNote = "";
            referenceFormat = formatKey;
            referenceRequiresCapture = requiresReference;
            userReference = null;
            referenceReady(false);
            try {
              const saved = await loadReference(browserCameraId, referenceFormat);
              if (token !== generation) return;
              if (saved) {
                userReference = saved.values;
                referenceStorageNote = `Loaded from this device (${new Date(saved.capturedAt).toLocaleString()}).`;
              }
            } catch (error) {
              if (token !== generation) return;
              console.warn("Cannot restore camera reference", error);
              referenceStorageNote = `${error.message} Reference must be captured for this connection.`;
            }
            if (token !== generation) return;
            browserSourceLabel();
            if (userReference || !requiresReference) referenceReady(true);
            else referencePrompt();
            controls();
          }
          referenceCapture?.add(decoded);
          if (!referenceCapture && (userReference || !requiresReference)) {
            const corrected = userReference ? restoreHighByte(flatField(decoded, userReference), formatKey, bitDepth) : decoded;
            showFrame(corrected);
          } else if (referenceCapture) {
            $("reference-progress").textContent = `Capturing uniform reference: ${Math.min(referenceCapture.count, REFERENCE_FRAMES)} / ${REFERENCE_FRAMES} frames. Keep the cap or paper in place.`;
          }
        } else {
          if (!reference) reference = referenceForFormat(calibrationBytes, formatKey, calibrationCount);
          if (elapsed >= 1100) showFrame(restoreHighByte(flatField(decoded, reference), formatKey, bitDepth));
          else status("Shutter reopening...");
        }
      } catch (error) {
        await fail(error, token);
      } finally {
        frame?.close();
      }
      if (token === generation && running) next();
    });
  };
  next();
}

async function nativeLoop(token, signal) {
  let sequence = 0;
  let sensorSession = null, calibrationGeneration = null;
  let networkFailures = 0;
  try {
    status("Shutter calibration...");
    while (token === generation && running) {
      let response;
      let buffer;
      try {
        response = await api(`/api/frame?after=${sequence}`, "GET", signal);
        buffer = await response.arrayBuffer();
        networkFailures = 0;
      } catch (error) {
        if (signal.aborted || token !== generation) return;
        if (!(error instanceof TypeError)) throw error;
        if (++networkFailures > 3) {
          throw new Error("Connection to the local hardware bridge failed after 3 retries. Check that the server is running, then reconnect.");
        }
        console.warn(`Camera frame request failed; retry ${networkFailures}/3`, error);
        status(`Connection interrupted; retry ${networkFailures}/3`);
        await delay(250 * networkFailures);
        continue;
      }
      if (token !== generation) return;
      const nextSession = response.headers.get("X-Camera-Session");
      const nextCalibration = response.headers.get("X-Calibration-Generation");
      if (nextSession !== sensorSession || nextCalibration !== calibrationGeneration) {
        sensorSession = nextSession;
        calibrationGeneration = nextCalibration;
        badMask = null;
        recent.length = 0; averaged = null;
        temperatureValues = null;
      }
      if (buffer.byteLength !== WIDTH * HEIGHT * 2) throw new Error("Truncated raw sensor frame.");
      const view = new DataView(buffer);
      const decoded = Float32Array.from({ length: WIDTH * HEIGHT }, (_, i) => view.getUint16(i * 2, true));
      sequence = Number(response.headers.get("X-Sequence"));
      window.thermalDiagnostics.format = "YUY2 / little-endian uint16";
      window.thermalDiagnostics.sequence = sequence;
      if ($("preview-mode").value === "temperature" && performance.now() - temperatureAt > 500) {
        try {
          const temperatures = await api("/api/temperature", "GET", signal);
          temperatureValues = new Float32Array(await temperatures.arrayBuffer());
          if (temperatureValues.length !== WIDTH * HEIGHT) throw new Error("Truncated temperature preview.");
          temperatureAt = performance.now();
        } catch (error) {
          if (signal.aborted) return;
          $("preview-mode").value = "adc";
          displayLimits = null;
          showError(error);
        }
      }
      showFrame(decoded);
    }
  } catch (error) {
    if (error.name !== "AbortError") {
      let measurement = window.lockinDiagnostics;
      if (measurement?.settings?.stopCamera && ["starting", "running", "postcalibration"].includes(measurement.state)) {
        try {
          measurement = await (await api("/api/lockin/status", "GET")).json();
        } catch (statusError) {
          console.warn("Cannot check measurement completion after camera disconnect:", statusError);
        }
      }
      if (measurement?.settings?.stopCamera && (measurement.cameraStopped || ["postcalibration", "complete", "cancelled", "error"].includes(measurement.state))) {
        await stopLiveCamera({ skipBackendStop: Boolean(measurement.cameraStopped) });
      } else {
        await fail(error, token);
      }
    }
  }
}

function showFrame(decoded) {
  latest = decoded;
  if (!badMask && window.thermalDiagnostics.transport !== "saved" && $("transport").value === "native") loadBadPixels();
  window.dispatchEvent(new CustomEvent("thermal-frame", { detail: decoded }));
  recent.push(decoded);
  trimRecent();
  averaged = averageRecent();
  render();
  const now = performance.now();
  frameTimes.push(now);
  if (frameTimes.length > 126) frameTimes.shift();
  if (frameTimes.length > 1) {
    fps = 1000 * (frameTimes.length - 1) / (now - frameTimes[0]);
  }
  frames++;
  $("frames").textContent = frames;
  $("fps").textContent = fps.toFixed(1);
  $("frame-label").textContent = `${WIDTH} x ${HEIGHT} / FRAME ${frames}`;
  $("placeholder").hidden = true;
  canvas.classList.add("visible");
  status("Live", true);
  $("snapshot").disabled = false;
  Object.assign(window.thermalDiagnostics, { frames, fps, lastFrameAt: Date.now() });
}

function render() {
  const rotation = Number($("rotation").value);
  const width = rotation % 180 ? HEIGHT : WIDTH;
  const height = rotation % 180 ? WIDTH : HEIGHT;
  canvas.parentElement.style.aspectRatio = `${width} / ${height}`;
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width; canvas.height = height;
  }
  if (!latest) return;
  const temperature = $("preview-mode").value === "temperature";
  const source = temperature ? temperatureValues : averaged || latest;
  $("temperature-warning").hidden = !temperature;
  $("preview-units").textContent = temperature ? "ESTIMATED C / UNVALIDATED" : "NOT CALIBRATED C";
  if (!source) return;
  const cleaned = badMask && $("hide-dead").checked && !temperature ? concealDeadPixels(source) : source;
  const values = $("smooth").checked ? medianFilter(cleaned) : cleaned;
  if ($("preview-auto").checked || !displayLimits) displayLimits = displayRange(values);
  const [low, high] = displayLimits;
  window.thermalDiagnostics.range = [low, high];
  $("range-label").textContent = `${low.toFixed(temperature ? 1 : 0)} - ${high.toFixed(temperature ? 1 : 0)} ${temperature ? "C (estimated)" : "ADC"}`;
  const image = displayImage;
  const grayscale = $("palette").value === "gray";
  for (let i = 0; i < values.length; i++) {
    const intensity = Math.max(0, Math.min(1, (values[i] - low) / (high - low)));
    const color = paletteLut[Math.round(intensity * 255)];
    image.data[i*4] = grayscale ? intensity*255 : color[0];
    image.data[i*4+1] = grayscale ? intensity*255 : color[1];
    image.data[i*4+2] = grayscale ? intensity*255 : color[2];
    image.data[i*4+3] = 255;
  }
  scratchContext.putImageData(image, 0, 0);
  context.save();
  context.translate(canvas.width / 2, canvas.height / 2);
  if ($("flip-vertical").checked || $("flip-horizontal").checked)
    context.scale($("flip-horizontal").checked ? -1 : 1, $("flip-vertical").checked ? -1 : 1);
  context.rotate(rotation * Math.PI / 180);
  context.drawImage(scratch, -WIDTH / 2, -HEIGHT / 2);
  context.restore();
  if (temperature) {
    context.fillStyle = "rgba(0,0,0,0.7)"; context.fillRect(0, 0, 155, 18);
    context.fillStyle = "#fff"; context.font = "11px sans-serif";
    context.fillText("UNVALIDATED TEMPERATURE", 4, 13);
  }
  if (window.thermalDiagnostics?.simulated) {
    drawSimulatedCanvasBadge(context, canvas.width, canvas.height);
  }
  const scale = $("preview-scale").getContext("2d");
  for (let x=0; x<256; x++) {
    scale.fillStyle = grayscale ? `rgb(${x},${x},${x})` : `rgb(${paletteLut[x].join(",")})`;
    scale.fillRect(x, 0, 1, 12);
  }
  scale.clearRect(0, 12, 256, 20);
  scale.fillStyle = "#f4ede2"; scale.font = "10px sans-serif";
  scale.textAlign = "left"; scale.fillText(`${low.toFixed(1)} ${temperature ? "C" : "ADC"}`, 0, 26);
  scale.textAlign = "right"; scale.fillText(`${high.toFixed(1)} ${temperature ? "C (estimated)" : "ADC"}`, 256, 26);
}

function transportNote() {
  const mode = $("transport").value;
  $("transport-note").textContent = mode === "virtual"
    ? "Simulated 256x192 PCB thermal stream (25 Hz, ~2.35 ADC noise, 2 hotspots with distinct thermal phase lags) coupled to Virtual PCB Supply."
    : mode === "native"
      ? "Local Bridge (firefly-bridge on 127.0.0.1:8765) captures lossless 16-bit YUY2 sensor data with automatic internal shutter flat-field subtraction."
      : "Browser (8-bit WebRTC) captures the standard UVC stream directly in the browser without installing anything. 8-bit tone-mapping/NV12 makes this an approximate preview, not radiometric data.";
  controls();
}

$("connect").addEventListener("click", connect);
const QUALITY_NOTES = {
  fast: "Fast: about 2 s shutter calibration and 1 s cold average. Reference pattern noise about 0.45 ADC per pixel.",
  lowNoise: "Low noise: about 7 s shutter calibration and 4 s cold average. Reference pattern noise about 0.3 ADC (measured optimum; longer averages get worse from detector drift). The cold capture recalibrates the shutter first if needed.",
};
function quality() { return $("quality").value; }
const REFERENCE_TIMES = { fast: { shutter: 3, cold: 1 }, lowNoise: { shutter: 7.2, cold: 4 } };
function updateButtonTimes() {
  const times = REFERENCE_TIMES[quality()];
  const cooldown = Math.max(0, Number($("li-cooldown").value) || 0);
  $("calibrate").textContent = `Recalibrate (~${Math.round(times.shutter)} s)`;
  $("li-cold").textContent = `3. Capture cold reference (~${Math.round(cooldown + times.shutter + times.cold)} s)`;
}
function qualityNote() {
  $("quality-note").textContent = QUALITY_NOTES[quality()];
  $("li-cold-seconds").textContent = quality() === "lowNoise" ? "4 s" : "1 s";
  updateButtonTimes();
}
$("li-cooldown").addEventListener("input", updateButtonTimes);
try {
  const saved = localStorage.getItem("irlit.quality");
  if ([...$("quality").options].some((option) => option.value === saved)) $("quality").value = saved;
} catch (error) { console.warn("Cannot restore quality from local storage", error); }
qualityNote();
$("quality").addEventListener("change", () => {
  try { localStorage.setItem("irlit.quality", quality()); } catch (error) { console.warn("Cannot save quality", error); }
  qualityNote();
});
$("calibrate").addEventListener("click", async () => {
  if ($("transport").value !== "native") { await connect(); return; }
  busy = true; controls();
  window.thermalDiagnostics.calibrating = true;
  try {
    status(`${quality() === "lowNoise" ? "Low-noise" : "Fast"} shutter calibration...`);
    await api("/api/calibration/shutter", "POST", undefined, { quality: quality() });
    badMask = null;
    await loadBadPixels(true);
  } catch (error) { showError(error); }
  finally { busy = false; window.thermalDiagnostics.calibrating = false; controls(); }
});
$("stop").addEventListener("click", () => stop().catch(showError));
$("restart-backend").addEventListener("click", async () => {
  if (!confirm("Reset the local hardware bridge? Any running acquisition is aborted and excitation output is switched off.")) return;
  $("restart-backend").disabled = true;
  status("Restarting bridge...");
  try { await api("/api/restart"); } catch (error) {
    $("restart-backend").disabled = false;
    showError(error);
    return;
  }
  await delay(1500);
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      if ((await fetch(apiUrl("/api/status"))).ok) { location.reload(); return; }
    } catch (error) { /* server still restarting */ }
    await delay(500);
  }
  $("restart-backend").disabled = false;
  showError(new Error("Local bridge did not respond; relaunch firefly-bridge or click Launch Bridge."));
});
$("transport").addEventListener("change", transportNote);
for (const id of ["palette", "rotation", "transport"]) {
  const key = `irlit.${id}`;
  try {
    const saved = localStorage.getItem(key);
    if (saved && !(id === "transport" && saved === "virtual") && [...$(id).options].some((option) => option.value === saved)) {
      $(id).value = saved;
    }
  } catch (error) {
    console.warn(`Cannot restore ${id} from local storage`, error);
  }
  $(id).addEventListener("change", () => {
    try {
      if (!(id === "transport" && $(id).value === "virtual")) {
        localStorage.setItem(key, $(id).value);
      }
    } catch (error) {
      console.warn(`Cannot save ${id} to local storage`, error);
    }
    render();
  });
}
for (const id of ["smooth", "flip-vertical", "flip-horizontal", "hide-dead"]) {
  const key = `irlit.${id}`;
  try {
    const saved = localStorage.getItem(key);
    if (saved !== null) $(id).checked = saved === "true";
  } catch (error) { console.warn(`Cannot restore ${id} from local storage`, error); }
  $(id).addEventListener("change", () => {
    try { localStorage.setItem(key, String($(id).checked)); }
    catch (error) { console.warn(`Cannot save ${id} to local storage`, error); }
    render();
  });
}
try {
  const saved = localStorage.getItem("irlit.liveAverage");
  if (saved && Number.isInteger(Number(saved)) && Number(saved) >= 1 && Number(saved) <= 25) $("live-average").value = Number(saved);
} catch (error) { console.warn("Cannot restore live averaging", error); }
liveAverageLabel();
$("live-average").addEventListener("input", () => {
  try { localStorage.setItem("irlit.liveAverage", $("live-average").value); }
  catch (error) { console.warn("Cannot save live averaging", error); }
  liveAverageLabel();
  trimRecent();
  if (recent.length) { averaged = averageRecent(); render(); }
});
$("preview-auto").addEventListener("change", render);
$("preview-freeze").addEventListener("click", () => { $("preview-auto").checked = false; render(); });
$("preview-mode").addEventListener("change", () => {
  if ($("preview-mode").value === "temperature" &&
      ($("transport").value !== "native" || !running)) {
    $("preview-mode").value = "adc";
    showError(new Error("Experimental temperature requires a live 16-bit raw camera stream; offline examples use ADC display."));
    return;
  }
  displayLimits = null; render();
});
for (const target of ["low", "high"]) $(`gain-${target}`).addEventListener("click", async () => {
  busy = true; controls();
  try {
    const response = await fetch(apiUrl("/api/calibration/gain"), {method:"POST", headers:{"Content-Type":"application/json"},
      body:JSON.stringify({target, temperature:Number($(`gain-${target}-temperature`).value), uniform:$("gain-uniform").checked})});
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    $("gain-status").textContent = `${target} reference saved (25 frames). ${result.gainReady ? `Gain ready: ${result.validPercent.toFixed(2)}% valid pixels. Select Apply measured pixel gain for the next run.` : "Capture the other reference to calculate gain."}`;
  } catch (error) { $("gain-status").textContent = error.message; showError(error); }
  finally { busy = false; controls(); }
});
$("snapshot").addEventListener("click", () => {
  const { href, extension } = canvasToLosslessImage(canvas);
  const link = document.createElement("a");
  link.download = `thermal-${$("preview-mode").value === "temperature" ? "unvalidated-temperature-" : ""}${new Date().toISOString().replaceAll(":", "-")}.${extension}`;
  link.href = href;
  link.click();
});
window.addEventListener("pagehide", () => {
  releaseBrowser();
  if (backend) navigator.sendBeacon(apiUrl("/api/stop"));
});
$("browser-reference").addEventListener("click", referencePrompt);
$("reference-dialog").addEventListener("cancel", event => {
  event.preventDefault();
  if (!referenceCapture) $("reference-dismiss").click();
});
$("reference-dismiss").addEventListener("click", () => {
  if ((userReference || !referenceRequiresCapture) && !referenceCapture) $("reference-dialog").close();
  else stop().catch(showError);
});
$("reference-start").addEventListener("click", async () => {
  if (!running || backend !== false || !referenceFormat || referenceCapture) return;
  const token = generation;
  const cameraId = browserCameraId, format = referenceFormat;
  const capture = new FrameAccumulator(WIDTH * HEIGHT);
  referenceCapture = capture;
  referenceReady(false);
  controls();
  $("error").hidden = true;
  $("browser-reference").textContent = "Capturing reference...";
  try {
    for (let waited = 0; capture.count < REFERENCE_FRAMES && waited < 5000; waited += 50) {
      await delay(50);
      if (token !== generation || referenceCapture !== capture) return;
    }
    if (capture.count < REFERENCE_FRAMES) {
      throw new Error(`Only ${capture.count} frames arrived; reference needs ${REFERENCE_FRAMES}. Check the camera and try again.`);
    }
    const values = capture.mean();
    let storageNote;
    try {
      await saveReference(cameraId, format, values);
      storageNote = "Saved on this device for this camera. Remove the cap or paper.";
    } catch (error) {
      console.warn("Cannot save camera reference", error);
      storageNote = `Reference active, but could not be saved: ${error.message} Capture again next connection. Remove the cap or paper.`;
    }
    if (token !== generation || referenceCapture !== capture) return;
    userReference = values;
    referenceStorageNote = storageNote;
    referenceReady(true);
    browserSourceLabel();
    $("reference-dialog").close();
  } catch (error) {
    $("reference-progress").textContent = error.message;
    if (userReference || !referenceRequiresCapture) referenceReady(true);
    showError(error);
  }
  finally {
    if (referenceCapture === capture) referenceCapture = null;
    $("browser-reference").textContent = "Capture reference";
    controls();
  }
});
$("reference-show").addEventListener("click", () => {
  if (!userReference) return;
  const preview = $("reference-canvas"), ctx = preview.getContext("2d");
  const image = ctx.createImageData(WIDTH, HEIGHT);
  const [low, high] = displayRange(userReference);
  for (let i = 0; i < userReference.length; i++) {
    const gray = Math.max(0, Math.min(255, (userReference[i] - low) / (high - low) * 255));
    image.data.set([gray, gray, gray, 255], i * 4);
  }
  ctx.putImageData(image, 0, 0);
  $("reference-range").textContent = `Raw uniform reference, ${WIDTH} x ${HEIGHT}, ${low.toFixed(0)} to ${high.toFixed(0)} ADC (1-99% display stretch). A sensor pattern here is expected; it is subtracted from the live frames.`;
  $("reference-view-dialog").showModal();
});
$("reference-view-close").addEventListener("click", () => $("reference-view-dialog").close());
$("bridge-browser-note-dismiss")?.addEventListener("click", () => {
  try { localStorage.setItem(BRIDGE_NOTE_DISMISSED_KEY, "true"); } catch { /* ignore */ }
  syncBridgeBrowserNote();
});
$("launch-bridge")?.addEventListener("click", async () => {
  const btn = $("launch-bridge");
  const hint = $("bridge-launch-hint");
  btn.disabled = true;
  btn.textContent = "Launching...";
  if (hint) { hint.hidden = true; hint.textContent = ""; }
  status("Launching local bridge...");

  const connectIfReady = async () => {
    const probe = await reprobeBackend(1000);
    if (!probe?.compatible) return false;
    backend = true;
    backendMismatch = false;
    document.body.dataset.backend = "present";
    window.fireflyBackend = true;
    syncTransportAvailability();
    if (!running) {
      $("transport").value = "native";
      transportNote();
    }
    controls();
    status("Local bridge connected");
    btn.disabled = false;
    btn.textContent = "2. Launch Bridge";
    return true;
  };

  // If the user already started firefly-bridge manually, connect immediately.
  if (await connectIfReady()) return;

  // Trigger custom URI handler without navigating away from the app
  const link = document.createElement("a");
  link.href = "firefly://start";
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  link.remove();

  for (let attempt = 0; attempt < 20; attempt++) {
    await delay(500);
    if (await connectIfReady()) return;
  }
  btn.disabled = false;
  btn.textContent = "2. Launch Bridge";
  const msg = "Bridge didn't respond. First time? Download firefly-bridge and run it once to register firefly://, then click Launch Bridge again (or keep it running).";
  if (hint) {
    hint.textContent = msg;
    hint.hidden = false;
  }
  status(msg);
});
backendAvailable.then((present) => { backend = present; syncTransportAvailability(); controls(); });
backendStatus.then((state) => {
  backendMismatch = !!state?.available && !state.compatible;
  syncBridgeBrowserNote();
  controls();
});
window.addEventListener("lockin-active", (event) => {
  lockinActive = event.detail;
  controls();
});
function positionHelpPopover(tip) {
  if (!tip?.open) return;
  const summary = tip.querySelector("summary");
  const popover = tip.querySelector(".help-popover");
  if (!summary || !popover) return;
  popover.dataset.floating = "true";
  const trigger = summary.getBoundingClientRect();
  const margin = 8;
  const maxWidth = Math.min(tip.closest("aside") ? 280 : 320, Math.max(180, window.innerWidth - margin * 2));
  popover.style.width = `${maxWidth}px`;
  const popRect = popover.getBoundingClientRect();
  const popW = popRect.width || maxWidth;
  const popH = popRect.height || 120;
  const alignRight = Boolean(tip.closest("aside") || tip.classList.contains("align-right") || trigger.left > window.innerWidth * 0.55);
  let left = alignRight ? trigger.right - popW : trigger.left;
  left = Math.max(margin, Math.min(window.innerWidth - popW - margin, left));
  let top = trigger.bottom + 6;
  if (top + popH > window.innerHeight - margin && trigger.top - popH - 6 >= margin) {
    top = trigger.top - popH - 6;
  } else {
    top = Math.max(margin, Math.min(window.innerHeight - popH - margin, top));
  }
  popover.style.left = `${Math.round(left)}px`;
  popover.style.top = `${Math.round(top)}px`;
}

function refreshOpenHelpPopovers() {
  for (const tip of document.querySelectorAll("details.help-tip[open]")) {
    positionHelpPopover(tip);
  }
}

document.addEventListener("toggle", (event) => {
  const tip = event.target;
  if (!(tip instanceof HTMLDetailsElement) || !tip.classList.contains("help-tip")) return;
  const popover = tip.querySelector(".help-popover");
  if (!tip.open) {
    if (popover) {
      delete popover.dataset.floating;
      popover.style.left = "";
      popover.style.top = "";
      popover.style.width = "";
    }
    return;
  }
  for (const other of document.querySelectorAll("details.help-tip[open]")) {
    if (other !== tip) other.open = false;
  }
  positionHelpPopover(tip);
}, true);

document.addEventListener("click", (event) => {
  for (const tip of document.querySelectorAll("details.help-tip[open]")) {
    if (!tip.contains(event.target)) tip.open = false;
  }
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    for (const tip of document.querySelectorAll("details.help-tip[open]")) {
      tip.open = false;
    }
  }
});
window.addEventListener("resize", refreshOpenHelpPopovers);
window.addEventListener("scroll", refreshOpenHelpPopovers, true);
render();
transportNote();
