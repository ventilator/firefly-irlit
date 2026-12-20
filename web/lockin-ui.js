import { WIDTH, HEIGHT, INFERNO, displayRange } from "./decoder.js";
import {
  ensureLosslessCamera, stopLiveCamera, prepareGuidedCamera, attachGuidedPreview,
  startDemoCamera, stopDemoCamera,
} from "./app.js";
import {
  validRoi, roiRange, overlayColor, overlayPixels, sensorPoint, sensorToDisplayFraction,
  roiInteractionCursor, smoothOverlay, autoOverlayLimits, overlayHistogram,
} from "./overlay.js";
import { ElectricalPlot } from "./electrical-plot.js";
import { PhaseCycle } from "./phase-cycle.js";
import { createRoiToolbar, decorateButton, decorateIconButton, decorateEyeCheckbox } from "./roi-toolbar.js";
import { encodeF32Gz, canvasToLosslessImage } from "./f32-maps.js";
import { FILE_MAP_NAMES } from "./lockin-math.js";
import { BrowserWorkerLockInTransport } from "./lockin-transport.js";
import { drawSimulatedCanvasBadge, drawSimulatedPlotWatermarkCanvas, isSimulatedLockInState } from "./watermark.js";
import { buildPcbColdScene } from "./virtual-bench.js";
import { isWebBluetoothAvailable } from "./drivers/ble-serial-port.js";
import { WS_BRIDGE_STORAGE_KEY, resolveBridgeWsUrl } from "./drivers/ws-serial-port.js";
import {
  MICROPYTHON_VERSION, BUNDLED_FIRMWARE_VERSION,
  flashMicroPythonBrowser, installPicoFirmwareBrowser, provisionPicoNetworkBrowser,
  getAuthorizedPicoPortCount,
} from "./pico-flash-browser.js";

const $ = (id) => document.getElementById(id);
const names = ["cold", "delta", "amplitude", "phase", "inphase", "quadrature", "noise", "snr", "drift"];
const size = WIDTH * HEIGHT;
const frequencySteps = [.05, .1, .2, .3, .5, .7, 1, 1.5, 2, 3, 5];
let maps = {};
let revision = -1;
let pending = false;
let queuedState = null;
let state = {};

function catalogToUiProfile(entry) {
  return {
    tag: entry.tag,
    connect: entry.connect,
    experimental: entry.experimentalWarning || "",
    fixedVoltage: !!entry.fixedVoltage,
    maxFrequency: entry.maxFrequency,
    phaseFrequency: entry.phaseFrequency,
    ranges: entry.ranges ? entry.ranges.map(([v, a]) => [v, a * 1000]) : undefined,
    voltage: { min: entry.voltage[0], max: entry.voltage[1], label: entry.voltageUiLabel },
    current: { min: entry.current[0] * 1000, max: entry.current[1] * 1000, label: entry.currentUiLabel },
    limits: entry.limits,
    webSerialSupported: entry.webSerialSupported !== false,
  };
}

const catalogResponse = await fetch("source-catalog.json");
if (!catalogResponse.ok) throw new Error("Cannot load excitation source catalog.");
const catalogJson = await catalogResponse.json();
const SOURCE_PROFILES = Object.fromEntries(
  Object.entries(catalogJson.sources).map(([key, entry]) => [key, catalogToUiProfile(entry)]),
);

// Always run lock-in demodulation in the browser Rust/WASM Web Worker and drive instruments
// directly over WebSerial, WebBluetooth, or Wi-Fi WebSocket.
const backendMode = false;
const primaryTransport = new BrowserWorkerLockInTransport(SOURCE_PROFILES);

function isWirelessLinkSelected() {
  return $("li-source")?.value !== "virtual"
    && document.body.dataset.demo !== "true"
    && ["ble", "ws"].includes($("li-transport-mode")?.value);
}

function activeTransport() {
  return primaryTransport;
}

const electricalPlot = new ElectricalPlot($("li-electrical-plot"));
const phaseCycle = new PhaseCycle(
  $("li-phase-cycle"),
  backendMode
    ? async () => {
        const { blob, filename } = await primaryTransport.cycleVideo(Number($("rotation").value));
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url; link.download = filename; link.click();
        setTimeout(() => URL.revokeObjectURL(url), 60000);
      }
    : null,
  { getSampleName: () => $("li-sample")?.value || state?.evaluation?.label || state?.settings?.sample || "" },
);
let busy = false;
let overlayDrag = null;
let previewFrame = null;
let previewTime = 0;
let lastOverlayDraw = 0;
let listedDirectory = null;
let restoredDirectory = null;
let initialRestoreDone = false;
let wasMeasuring = false;
const fullImage = {x: 0, y: 0, w: WIDTH, h: HEIGHT};
const roiPresent = {visibility: false, stretch: false};
const roiToolbar = createRoiToolbar("li", {
  select: addRoi,
  remove: deleteRoi,
});
const phasePanel = $("li-amplitude-panel").cloneNode(true);
phasePanel.id = "li-phase-panel";
for (const element of phasePanel.querySelectorAll("[id], [for]")) {
  if (element.id) element.id = element.id.replace(/^li-/, "li-phase-");
  if (element.htmlFor) element.htmlFor = element.htmlFor.replace(/^li-/, "li-phase-");
}
phasePanel.querySelector("h3").textContent = "Phase overlay";
const phaseCheckSpan = phasePanel.querySelector("label.check span");
if (phaseCheckSpan) phaseCheckSpan.textContent = "Show phase overlay";
else phasePanel.querySelector("label.check").lastChild.textContent = " Show phase overlay";
phasePanel.querySelector("#li-phase-overlay").setAttribute("aria-label", "Phase overlay: edit linked ROI, Delete removes selected ROI");
$("li-overlay-pair").append(phasePanel);
$("li-overlay-pair").append(document.querySelector(".li-overlay-panel .overlay-roi-toolbar"));
const panels = [
  {name: "amplitude", prefix: "li-"},
  {name: "phase", prefix: "li-phase-"},
].map(panel => ({...panel, cache: {}, image: document.createElement("canvas"), manual: false}));
function panelElement(panel, id) { return $(id.replace(/^li-/, panel.prefix)); }
panelElement(panels[1], "li-overlay-palette").value = "cyclic";
panelElement(panels[1], "li-colormap-units").textContent = "Phase lag: degrees";
const panelControlIds = ["li-overlay-enabled", "li-overlay-background", "li-overlay-palette",
  "li-overlay-opacity", "li-overlay-low", "li-overlay-high", "li-overlay-low-transparent",
  "li-overlay-high-transparent", "li-overlay-smoothing"];
const viewIds = ["rotation", "palette", "smooth", "li-hide-roi",
  "li-roi-x", "li-roi-y", "li-roi-w", "li-roi-h", "li-roi-edit",
  "li-stretch-x", "li-stretch-y", "li-stretch-w", "li-stretch-h",
  ...panels.flatMap(panel => panelControlIds.map(id => id.replace(/^li-/, panel.prefix)))];
const panelDefaults = Object.fromEntries(viewIds.map(id =>
  [id, $(id).type === "checkbox" ? $(id).checked : $(id).value]));

function viewSettings() {
  return {
    ...Object.fromEntries(viewIds.map(id => [id, $(id).type === "checkbox" ? $(id).checked : $(id).value])),
    overlayVersion: 2, visibilityRoiPresent: roiPresent.visibility, stretchRoiPresent: roiPresent.stretch,
    amplitudeManualLimits: panels[0].manual, phaseManualLimits: panels[1].manual,
    phaseCenter: panels[1].phaseCenter || 0,
  };
}

const userPreferenceIds = ["rotation", "palette", "smooth"];

function restoreView(view, keepUserPreferences = false) {
  if (keepUserPreferences) view = Object.fromEntries(Object.entries(view).filter(([id]) => !userPreferenceIds.includes(id)));
  if (view.overlayVersion !== 2 && view["li-overlay-map"] === "none") {
    view = {...view, "li-overlay-enabled": false, "li-phase-overlay-enabled": false};
  }
  if (view.overlayVersion !== 2 && view["li-overlay-map"] === "phase") {
    view = {...view};
    for (const id of panelControlIds) {
      if (id in view) {
        view[id.replace(/^li-/, "li-phase-")] = view[id];
        delete view[id];
      }
    }
    view.phaseManualLimits = view["li-overlay-auto"] === false;
    view["li-overlay-auto"] = true;
  }
  for (const id of viewIds) {
    if (keepUserPreferences && userPreferenceIds.includes(id)) continue;
    const element = $(id);
    if (element.type === "checkbox") element.checked = panelDefaults[id];
    else element.value = panelDefaults[id];
  }
  for (const id of viewIds) {
    if (id.endsWith("overlay-low") || id.endsWith("overlay-high") || !(id in view)) continue;
    const element = $(id);
    if (element.type === "checkbox") element.checked = view[id] === true;
    else element.value = String(view[id]);
  }
  if (!validRoi(currentRoi(), WIDTH, HEIGHT)) {
    for (const [key, value] of Object.entries({x: 0, y: 0, w: WIDTH, h: HEIGHT})) $(`li-roi-${key}`).value = value;
  }
  if (!validRoi(stretchRoi(), WIDTH, HEIGHT)) {
    for (const [key, value] of Object.entries({x: 0, y: 0, w: WIDTH, h: HEIGHT})) $(`li-stretch-${key}`).value = value;
  }
  roiPresent.visibility = view.overlayVersion === 2 ? view.visibilityRoiPresent === true
    : ["x", "y", "w", "h"].some(key => currentRoi()[key] !== fullImage[key]);
  roiPresent.stretch = view.overlayVersion === 2 ? view.stretchRoiPresent === true
    : ["x", "y", "w", "h"].some(key => stretchRoi()[key] !== fullImage[key]);
  if (!roiPresent.visibility) writeRoi("visibility", fullImage);
  if (!roiPresent.stretch) writeRoi("stretch", fullImage);
  panels[0].manual = view.overlayVersion === 2 ? view.amplitudeManualLimits === true : view["li-overlay-auto"] === false;
  panels[1].manual = view.phaseManualLimits === true;
  panels[1].phaseCenter = Number.isFinite(view.phaseCenter) ? view.phaseCenter : 0;
  updateRoiControls();
  render();
  for (const panel of panels) {
    for (const id of ["li-overlay-low", "li-overlay-high"]) {
      const element = panelElement(panel, id);
      if (element.id in view) element.value = view[element.id];
    }
  }
  render();
  if (!keepUserPreferences) for (const id of ["rotation", "palette", "smooth"]) $(id).dispatchEvent(new Event("change"));
}

async function refreshMeasurements() {
  const entries = await activeTransport().listMeasurements();
  const selected = $("li-examples").value;
  $("li-examples").replaceChildren(new Option("Select a saved measurement...", ""));
  for (const entry of entries) $("li-examples").add(new Option(entry.label, entry.id));
  $("li-examples").value = state.saved ? state.runDirectory : selected;
}

function settings() {
  const out = {
    source: $("li-source").value,
    current: Number($("li-current").value) / 1000,
    voltage: Number($("li-voltage").value),
    frequency: Number($("li-frequency").value),
    cycles: Number($("li-cycles").value),
    infinite: $("li-infinite").checked,
    cooldown: Number($("li-cooldown").value),
    postShutter: $("li-post-shutter").checked,
    captureOnset: $("li-onset").checked,
    stopCamera: $("li-stop-camera").checked,
    useGain: $("li-use-gain").checked,
    quality: $("quality").value,
    sample: $("li-sample").value,
    saveMode: $("li-save-mode").value,
    checkMode: $("li-check-mode").value,
  };
  if (!backendMode || isWirelessLinkSelected()) {
    out.transportMode = $("li-transport-mode").value;
    out.wsUrl = $("li-ws-url").value.trim();
  }
  return out;
}

function sourceProfile() {
  return SOURCE_PROFILES[$("li-source").value] ?? SOURCE_PROFILES.k2401;
}

function allowedFrequencies() {
  const maximum = sourceProfile().maxFrequency ?? Infinity;
  return frequencySteps.filter(value => value <= maximum);
}

function initBrowserTransportDefaults() {
  const savedWs = resolveBridgeWsUrl();
  if (savedWs) $("li-ws-url").value = savedWs;
  const hasQueryWs = (() => {
    try {
      const params = new URLSearchParams(window.location.search);
      return Boolean(params.get("ws") || params.get("bridge"));
    } catch {
      return false;
    }
  })();
  const hasWebSerial = typeof navigator !== "undefined" && "serial" in navigator;
  if (hasQueryWs) {
    $("li-transport-mode").value = "ws";
  } else if (!backendMode && !hasWebSerial) {
    $("li-transport-mode").value = (!isWebBluetoothAvailable() || savedWs) ? "ws" : "ble";
  }
}

function applyTransportUi() {
  const profile = sourceProfile();
  const isVirtual = $("li-source").value === "virtual";
  const showRow = !isVirtual && profile.webSerialSupported;
  $("li-transport-row").hidden = !showRow;
  if (!showRow) {
    $("li-connect").textContent = profile.connect;
    return;
  }
  const mode = $("li-transport-mode").value;
  $("li-ws-url-wrap").hidden = mode !== "ws";
  const hasWebSerial = typeof navigator !== "undefined" && "serial" in navigator;
  const hasBle = isWebBluetoothAvailable();
  let note = "";
  if (mode === "ble") {
    $("li-connect").textContent = "1. Connect via Bluetooth LE";
    note = hasBle
      ? "Connects wirelessly to Firefly-ESP-xxxx (ESP32-S3 OTG) or Firefly-Pico-xxxx over BLE without switching Wi-Fi."
      : "Web Bluetooth (navigator.bluetooth) is unavailable in this browser (e.g. iPadOS Safari). Switch Connection link to 'Wi-Fi (WebSocket)' and use ws://<bridge-ip>/ws?token=....";
  } else if (mode === "ws") {
    $("li-connect").textContent = "1. Connect via Wi-Fi";
    const isHttps = typeof window !== "undefined" && window.location?.protocol === "https:";
    const wsVal = $("li-ws-url").value.trim();
    note = (isHttps && (!wsVal || /^ws:\/\//i.test(wsVal)))
      ? "HTTPS pages block ws:// Mixed Content in Safari/Chrome. Open http://<bridge-ip>/ directly on LAN or use wss://."
      : "Connects wirelessly to an ESP32-S3 USB-OTG bridge or Pico W over Wi-Fi WebSocket (ws://<ip>/ws?token=...).";
  } else {
    $("li-connect").textContent = profile.connect;
    if (!backendMode && !hasWebSerial) {
      note = "WebSerial is unavailable in this browser. Switch Connection link to 'Wi-Fi (WebSocket)' (iPadOS Safari) or 'Bluetooth LE' (Android/Desktop Chrome).";
    }
  }
  $("li-transport-note").textContent = note;
  $("li-transport-note").hidden = !note;
}

function applySource() {
  const profile = sourceProfile();
  $("li-source-tag").textContent = profile.tag;
  $("li-connect").textContent = profile.connect;
  $("li-source-limits").textContent = profile.limits;
  const usbTmcNote = !backendMode && !profile.webSerialSupported
    ? "USB-TMC (VISA) requires the local VISA hardware bridge; browser links (WebSerial / BLE / Wi-Fi) support DPS-150, Keithley 2401, Keysight E3640A, PicoSwitch, and Riden RD6006."
    : "";
  const noteText = [profile.experimental, usbTmcNote].filter(Boolean).join(" ");
  $("li-experimental").textContent = noteText;
  $("li-experimental").hidden = !noteText;
  $("li-pico-panel").hidden = $("li-source").value !== "pico";
  applyTransportUi();
  const curve = $("li-check-mode").querySelector('option[value="curve"]');
  curve.disabled = Boolean(profile.fixedVoltage);
  if (profile.fixedVoltage && $("li-check-mode").value === "curve") $("li-check-mode").value = "spot";
  for (const [id, range] of [["li-voltage", profile.voltage], ["li-current", profile.current]]) {
    const input = $(id);
    let maximum = range.max;
    if (id === "li-current" && profile.ranges) {
      const voltage = Math.abs(Number($("li-voltage").value));
      maximum = profile.ranges.find(([volts]) => voltage <= volts)?.[1] ?? range.max;
    }
    input.min = range.min;
    input.max = maximum;
    $(`${id}-label`).textContent = range.label;
    // Keep an out-of-range value from being submitted to an instrument that cannot produce it.
    const value = Number(input.value);
    if (Number.isFinite(value)) input.value = Math.min(maximum, Math.max(range.min, value));
  }
  const frequencies = allowedFrequencies();
  if (Number($("li-frequency").value) > frequencies.at(-1)) {
    $("li-frequency").value = frequencies.at(-1);
    $("li-frequency").dispatchEvent(new Event("input"));
  }
  updateFrequency();
}

function controls() {
  const active = ["connecting", "awaiting-current", "electrical", "cooling", "cold", "starting", "running", "postcalibration"].includes(state.state);
  const connected = state.connected;
  $("li-workflow").disabled = busy || active || $("li-onset").checked;
  $("li-onset").disabled = busy || active;
  $("li-check-mode").disabled = busy || active;
  $("li-no-current").hidden = state.state !== "awaiting-current";
  $("li-continue").disabled = busy || !state.continueToken;
  $("li-decline").disabled = busy;
  $("li-electrical").textContent = $("li-check-mode").value === "curve" ? "2. Curve trace" : "2. Measure I / P / R";
  $("li-connect").disabled = busy || active;
  $("li-electrical").disabled = busy || active || !connected;
  $("li-cold").disabled = busy || active || !connected;
  $("li-start").disabled = busy || active || !connected || !state.coldReady || state.saved;
  $("li-examples").disabled = busy || active;
  $("li-measurement-save").disabled = busy || active || !["complete", "saved"].includes(state.state);
  $("li-cancel").disabled = busy || !active;
  $("li-finish").disabled = busy || !["starting", "running"].includes(state.state) || state.stopRequested;
  $("li-finish").textContent = state.state === "complete" ? "Stopped"
    : state.state === "cancelled" ? "Stopped (aborted)"
    : state.state === "postcalibration" ? (state.stage === "Saving report" ? "Stopped; saving report..." : "Stopped; shutter check...")
    : state.stopRequested && ["starting", "running"].includes(state.state) ? "Stopping at cycle boundary..." : "Stop after current cycle";
  $("li-auto-roi").disabled = !state.hotspots?.length;
  for (const id of ["li-source", "li-transport-mode", "li-ws-url", "li-current", "li-voltage", "li-frequency", "li-cycles", "li-cooldown", "li-infinite", "li-post-shutter", "li-use-gain", "li-stop-camera", "li-sample", "li-save-mode"]) $(id).disabled = busy || active;
  $("li-frequency-slider").disabled = busy || active;
  $("li-cycles").disabled ||= $("li-infinite").checked;
  window.dispatchEvent(new CustomEvent("lockin-active", { detail: active }));
}

async function action(path) {
  busy = true;
  controls();
  $("li-error").hidden = true;
  try {
    const payload = path === "continue" ? {token: state.continueToken} : settings();
    if (path === "workflow" && (!backendMode || isWirelessLinkSelected())) {
      if (!state.connected || state.source !== payload.source) {
        await applyState(await activeTransport().command("connect", payload));
      }
      await ensureLosslessCamera();
    } else {
      if (path === "cold" || path === "start") await ensureLosslessCamera();
      if (path === "workflow") await prepareGuidedCamera();
    }
    const nextState = await activeTransport().command(path, payload);
    if (path === "start") wasMeasuring = true;
    await applyState(nextState);
  } catch (error) {
    $("li-error").textContent = error.message;
    $("li-error").hidden = false;
  } finally {
    busy = false;
    controls();
  }
}

function number(value, digits = 2) {
  return value === undefined || value === null || !Number.isFinite(value) ? "--" : value.toFixed(digits);
}

function formatConnectionError(error) {
  const detail = String(error?.message || error || "Unknown error").replace(/\.+$/, "");
  if (isSimulatedLockInState(state) || document.body.dataset.demo === "true" || $("li-source")?.value === "virtual") {
    return `Demo lock-in error: ${detail}.`;
  }
  return `Lock-in connection error: ${detail}. Output is stopped if the heartbeat is absent for 8 seconds; verify on the SMU.`;
}

async function applyState(incoming = null) {
  if (pending) {
    if (incoming) queuedState = incoming;
    return;
  }
  pending = true;
  try {
    state = incoming || await activeTransport().heartbeat();
    let shouldStopCamera = false;
    if (["starting", "running", "postcalibration"].includes(state.state)) wasMeasuring = true;
    if (wasMeasuring && ["complete", "cancelled", "error"].includes(state.state)) {
      wasMeasuring = false;
      shouldStopCamera = Boolean(state.settings?.stopCamera);
    }
    window.lockinDiagnostics = state;
    if (state.workflow && ["electrical", "awaiting-current", "starting", "running"].includes(state.state)) {
      await attachGuidedPreview();
    }
    $("li-status").textContent = [
      state.saved ? `Saved recording: ${state.runDirectory}` : state.connected
        ? `${state.sourceName || "Source"} verified on ${state.port}`
        : "Excitation source not connected / not verified",
      `State: ${state.state}${state.saved ? " (offline evaluation)" : ""}`, `Output: ${state.output}`,
      state.workflow && state.stage ? `Stage: ${state.stage}` : "",
      state.excitationVoltage !== undefined && state.excitationVoltage !== null ? `Setpoint: ${number(state.excitationVoltage, 3)} V` : "",
      state.settings ? `${number(state.settings.frequency, 2)} Hz${state.settings.infinite ? " | continuous" : ""}` : "",
      `${number(state.elapsed, 1)} s / ${number(state.cyclesDone, 2)} cycles`,
      state.stopRequested && ["starting", "running"].includes(state.state) ? `Stop at ${number(state.stopAt, 1)} s` : "",
    ].filter(Boolean).join(" | ");
    $("li-progress").value = state.state === "electrical" ? state.checkProgress || 0 : state.progress || 0;
    updateWorkflowStepper(state);
    const electrical = state.electrical;
    const simulatedState = isSimulatedLockInState(state);
    electricalPlot.update(state.electricalTrace || electrical?.trace || [], simulatedState);
    const measuring = state.state === "electrical";
    const compact = value => Number.isFinite(value) ? Number(value.toPrecision(4)).toString() : "--";
    $("li-electrical-power").textContent = measuring ? "--" : compact(electrical?.powerMilliwatts);
    $("li-electrical-resistance").textContent = measuring ? "--" : compact(electrical?.resistanceOhms);
    $("li-electrical-resistance-pill").title = electrical?.resistanceNote || "Two-wire operating-point V/I, not a fitted resistance.";
    $("li-electrical-note").textContent = measuring ? "Measuring..." : electrical ? state.coldReady ? "" : "Fresh cold reference needed" : "Not measured";
    $("li-electrical-compliance").hidden = measuring || !electrical?.compliance;
    $("li-electrical-details").hidden = measuring || !electrical;
    $("li-electrical-detail-text").textContent = electrical
      ? `${electrical.timestamp} | Measured ${number(electrical.voltage, 6)} V / ${number(electrical.current * 1000, 6)} mA | Target ${number(electrical.targetVoltage, 6)} V / limit ${number(electrical.currentLimit * 1000, 3)} mA. ${electrical.resistanceNote}${electrical.compliance ? " Current compliance active: requested voltage not reached." : ""}`
      : "";
    $("li-metrics").textContent = [
      `${state.samples || 0} samples`,
      `V: ${number(state.measuredVoltage, 4)} V`,
      `I: ${number(state.measuredCurrent * 1000, 3)} mA`,
      `P: ${number(state.measuredPower * 1000, 2)} mW`,
      state.compliance ? "Current compliance active (target voltage not guaranteed)" : "",
      `Cold: ${state.coldFrames || 0} frames${state.coldCalibrated ? `, shutter-corrected, ${number(state.coldIntegrationSeconds, 0)} s (${state.quality === "lowNoise" ? "low noise" : "fast"})` : ""}, noise ${number(state.coldNoise)} ADC, drift ${number(state.coldDrift)} ADC/s`,
      `Peak: ${number(state.peakAmplitude)} ADC @ ${state.peakXY || "--"}, lag ${number(state.peakPhase)} deg`,
      `Residual RMS: ${number(state.medianNoise)} ADC`,
      state.validPixelPercent !== undefined ? `Usable detector pixels: ${number(state.validPixelPercent, 3)}%` : "",
      state.centerPixelExcluded ? "Center pixel excluded by calibration; center trace unavailable." : "",
      state.shutterCalibration?.stationarityWarning ? "SHUTTER REFERENCE UNSTABLE: allow camera warm-up, recalibrate and repeat cold capture" : "",
      `Valid phase: ${number(state.validPhasePercent, 1)}%`,
      `Max edge jitter: ${number(state.maxEdgeJitter * 1000, 1)} ms`,
      state.timingQuality ? `Command/readback relative phase bound: ${number(state.timingQuality.serialRelativePhaseBoundDegrees, 2)} deg; ${state.timingQuality.assessment} Camera exposure latency unknown.` : "",
      state.medianDriftADCPerSecond !== undefined ? `Fitted median drift: ${number(state.medianDriftADCPerSecond, 3)} ADC/s` : "",
      state.postShutter ? `Post-run shutter: pattern RMS ${number(state.postShutter.patternRmsADC)} ADC, common shift ${number(state.postShutter.commonOffsetADC)} ADC; ${state.postShutter.significant ? "SIGNIFICANT change; recalibrated for next run" : "no significant pattern change"}. Original fit unchanged.` : "",
      state.postShutter?.measurementWarning || "",
      state.postShutter?.calibration?.stationarityWarning ? "Post-run shutter was not stationary; drift comparison is diagnostic, not a correction." : "",
      state.gainApplied ? "Measured pixel gain applied; invalid reference pixels excluded. Raw frames unchanged." : "",
      `Gaps >200 ms: ${state.gaps || 0}`,
      `Auto hot spots (SNR >=5): ${state.hotspots?.length || 0}`,
      state.settings?.frequency >= 1 ? "High-frequency phase is limited by camera latency and serial edge timing" : "",
    ].filter(Boolean).join(" | ");
    if (state.error) {
      $("li-error").hidden = false;
      $("li-error").textContent = state.error;
    }
    $("li-export").hidden = (!backendMode || isWirelessLinkSelected()) || !state.runDirectory || ["connecting", "awaiting-current", "electrical", "cooling", "cold", "starting", "running", "postcalibration"].includes(state.state);
    if (state.revision !== revision && (state.coldReady || state.samples > 0)) {
      maps = await activeTransport().getMaps(state.excludedPixelIndices || []);
      revision = state.revision;
      if (state.saved && restoredDirectory !== state.runDirectory && document.body.dataset.demo !== "true") {
        restoredDirectory = state.runDirectory;
        previewFrame = null;
        // Preserve user's saved localStorage excitation settings during initial example autoload.
        const preserveUserSettings = !initialRestoreDone && hasStoredLockinSettings();
        if (!preserveUserSettings) {
          restoringSavedState = true;
          try {
            // Runs saved before source selection existed were all made with the Keithley 2401 SMU.
            const savedSource = state.settings.source || "k2401";
            if (SOURCE_PROFILES[savedSource]) $("li-source").value = savedSource;
            for (const [id, value] of Object.entries({
              "li-current": state.settings.current*1000, "li-voltage": state.settings.voltage,
              "li-frequency": state.settings.frequency, "li-cycles": state.settings.cycles,
              "li-cooldown": state.settings.cooldown,
            })) $(id).value = value;
            applySource();
            $("li-infinite").checked = state.settings.infinite === true;
            if (state.settings.sample) { $("li-sample").value = state.settings.sample; }
            $("li-post-shutter").checked = state.settings.postShutter !== false;
            $("li-use-gain").checked = state.settings.useGain === true;
            $("li-frequency").dispatchEvent(new Event("input"));
            $("li-cooldown").dispatchEvent(new Event("input"));
          } finally {
            restoringSavedState = false;
          }
        }
        $("li-save-label").value = state.evaluation?.label || "";
        restoreView(state.evaluation?.view || {}, !initialRestoreDone);
        initialRestoreDone = true;
        for (const panel of panels) {
          const background = panelElement(panel, "li-overlay-background");
          if (!(background.id in (state.evaluation?.view || {}))) background.value = "cold";
        }
        window.dispatchEvent(new CustomEvent("thermal-saved-scene", {
          detail: { frame: maps.cold, label: state.runDirectory, simulated: isSimulatedLockInState(state) },
        }));
      }
      render();
    } else if (state.revision !== revision && isSimulatedLockInState(state) && !state.coldReady && !(state.samples > 0)) {
      maps = { cold: buildPcbColdScene() };
      revision = state.revision;
      render();
    }
    for (const panel of panels) {
      panelElement(panel, "li-save-f32").disabled = !maps.cold;
    }
    if (["complete", "saved"].includes(state.state) && listedDirectory !== state.runDirectory) {
      await refreshMeasurements();
      listedDirectory = state.runDirectory;
    }
    drawTrace(state.trace || []);
    controls();
    if (shouldStopCamera) {
      try {
        await stopLiveCamera({ skipBackendStop: Boolean(state.cameraStopped) });
      } catch (stopError) {
        $("li-error").textContent = `Camera stop warning: ${stopError.message}`;
        $("li-error").hidden = false;
      }
    }
  } catch (error) {
    $("li-error").textContent = formatConnectionError(error);
    $("li-error").hidden = false;
  } finally {
    pending = false;
    if (queuedState) {
      const next = queuedState;
      queuedState = null;
      applyState(next);
    }
  }
}

function color(value, phase) {
  const t = phase ? (value + 180) / 360 : value;
  if (phase) {
    const h = (t * 6) % 6;
    const x = 255 * (1 - Math.abs(h % 2 - 1));
    return [[255, x, 0], [x, 255, 0], [0, 255, x], [0, x, 255], [x, 0, 255], [255, 0, x]][Math.floor(h)] || [255, 0, 0];
  }
  if ($("palette").value === "gray") return [t * 255, t * 255, t * 255];
  const position = t * (INFERNO.length - 1);
  const start = Math.min(INFERNO.length - 2, Math.floor(position));
  return INFERNO[start].map((value, channel) =>
    value + (position - start) * (INFERNO[start + 1][channel] - value));
}

const MAP_SPECS = [
  { id: "li-map-cold", name: "cold", label: "li-range-cold", emptyNote: "Output OFF cold average" },
  { id: "li-map-amplitude", name: "amplitude", label: "li-range-amplitude", emptyNote: "Waiting for first cycle" },
  { id: "li-map-phase", name: "phase", label: "li-range-phase", emptyNote: "-180 to +180; black = SNR < 3" },
  { id: "li-map-delta", name: "delta", label: "li-range-delta", emptyNote: "Native sensor coordinates" },
  { id: "li-map-inphase", name: "inphase", label: "li-range-inphase", emptyNote: "Cosine component" },
  { id: "li-map-quadrature", name: "quadrature", label: "li-range-quadrature", emptyNote: "Sine component" },
  { id: "li-map-noise", name: "noise", label: "li-range-noise", emptyNote: "Unmodeled noise" },
  { id: "li-map-snr", name: "snr", label: "li-range-snr", emptyNote: "Amplitude / standard error" },
  { id: "li-map-drift", name: "drift", label: "li-range-drift", emptyNote: "Fitted linear slope" },
];
let hoverPixel = null;
let pinnedPixel = null;

function updateWorkflowStepper(curState) {
  const s = curState?.state || "idle";
  const statuses = { cold: "", check: "", integrate: "", done: "" };
  if (["cooling", "cold"].includes(s)) {
    statuses.cold = "active";
  } else if (["electrical", "awaiting-current"].includes(s)) {
    if (curState.coldReady) statuses.cold = "done";
    statuses.check = "active";
  } else if (["starting", "running", "postcalibration"].includes(s)) {
    statuses.cold = "done";
    if (curState.electrical) statuses.check = "done";
    statuses.integrate = "active";
  } else if (["complete", "saved"].includes(s)) {
    statuses.cold = "done";
    if (curState.electrical) statuses.check = "done";
    statuses.integrate = "done";
    statuses.done = "done";
  } else {
    if (curState?.coldReady) statuses.cold = "done";
    if (curState?.electrical) statuses.check = "done";
  }
  for (const el of document.querySelectorAll("#li-stepper .li-step")) {
    const st = statuses[el.dataset.step] || "";
    if (st) el.dataset.status = st;
    else delete el.dataset.status;
  }
  const etaEl = $("li-eta");
  if (!etaEl) return;
  if (["starting", "running"].includes(s)) {
    if (curState.settings?.infinite && !curState.stopRequested) {
      etaEl.textContent = "Continuous (stop anytime)";
    } else {
      const total = curState.stopRequested && Number.isFinite(curState.stopAt)
        ? curState.stopAt
        : (curState.settings ? curState.settings.cycles / Math.max(0.01, curState.settings.frequency) : 0);
      const rem = Math.max(0, Math.ceil(total - (curState.elapsed || 0)));
      etaEl.textContent = total > 0 ? `~${rem} s left` : "Integrating...";
    }
  } else if (["cooling", "cold"].includes(s)) {
    etaEl.textContent = "Capturing cold reference...";
  } else if (s === "electrical") {
    etaEl.textContent = "Checking V / I...";
  } else if (s === "postcalibration") {
    etaEl.textContent = "Post-run shutter check...";
  } else if (s === "complete") {
    etaEl.textContent = "Complete";
  } else {
    etaEl.textContent = "";
  }
}

function drawMap(id, name, label, emptyNote = "") {
  const canvas = $(id);
  if (!canvas) return;
  canvas.dataset.map = name;
  const rotation = Number($("rotation").value);
  canvas.width = rotation % 180 ? HEIGHT : WIDTH;
  canvas.height = rotation % 180 ? WIDTH : HEIGHT;
  const values = maps[name];
  if (!values) {
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#0d0a07";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    if (isSimulatedLockInState(state)) drawSimulatedCanvasBadge(ctx, canvas.width, canvas.height);
    if (emptyNote && $(label)) $(label).textContent = emptyNote;
    return;
  }
  const phase = name === "phase";
  const finite = values.filter(Number.isFinite);
  if (!finite.length) {
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#0d0a07";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    if (isSimulatedLockInState(state)) drawSimulatedCanvasBadge(ctx, canvas.width, canvas.height);
    return;
  }
  let [low, high] = phase ? [-180, 180] : displayRange(finite);
  if (name === "amplitude" || name === "noise" || name === "snr") low = 0;
  const source = document.createElement("canvas");
  source.width = WIDTH; source.height = HEIGHT;
  const ctx = source.getContext("2d");
  const image = ctx.createImageData(WIDTH, HEIGHT);
  for (let i = 0; i < size; i++) {
    const rgb = Number.isFinite(values[i])
      ? color(phase ? values[i] : Math.max(0, Math.min(1, (values[i] - low) / Math.max(1e-9, high - low))), phase)
      : [0, 0, 0];
    image.data.set([...rgb, 255], i * 4);
  }
  ctx.putImageData(image, 0, 0);
  const output = canvas.getContext("2d");
  output.translate(canvas.width / 2, canvas.height / 2);
  output.rotate(rotation * Math.PI / 180);
  output.drawImage(source, -WIDTH / 2, -HEIGHT / 2);
  if (isSimulatedLockInState(state)) {
    output.setTransform(1, 0, 0, 1, 0, 0);
    drawSimulatedCanvasBadge(output, canvas.width, canvas.height);
  }
  $(label).textContent = phase ? "-180 to +180 degrees (cyclic); black = SNR < 3" : `${number(low)} to ${number(high)} ${name === "snr" ? "" : name === "drift" ? "ADC/s" : "ADC"}${state.gainApplied && name !== "cold" && name !== "snr" ? " (gain-normalized)" : ""}`;
}

function updateMapCrosshairs() {
  const target = pinnedPixel || hoverPixel;
  const rotation = Number($("rotation").value);
  const pos = target && maps.cold ? sensorToDisplayFraction(target.x, target.y, WIDTH, HEIGHT, rotation) : null;
  for (const spec of MAP_SPECS) {
    const wrap = $(spec.id)?.parentElement;
    const ch = wrap?.querySelector(".map-crosshair");
    if (!ch) continue;
    if (!pos) {
      ch.hidden = true;
      delete ch.dataset.pinned;
      continue;
    }
    ch.hidden = false;
    ch.style.left = `${(pos.u * 100).toFixed(2)}%`;
    ch.style.top = `${(pos.v * 100).toFixed(2)}%`;
    if (pinnedPixel) ch.dataset.pinned = "true";
    else delete ch.dataset.pinned;
  }
}

function formatPixelReadout(x, y, pinned = false) {
  const i = y * WIDTH + x;
  return `Pixel (${x}, ${y})${pinned ? " [pinned]" : ""} | cold ${number(maps.cold?.[i])} ADC | amplitude ${number(maps.amplitude?.[i])} ADC | lag ${number(maps.phase?.[i])} deg | in-phase ${number(maps.inphase?.[i])} ADC | quadrature ${number(maps.quadrature?.[i])} ADC | residual ${number(maps.noise?.[i])} ADC | drift ${number(maps.drift?.[i], 3)} ADC/s | SNR ${number(maps.snr?.[i])}${state.gainApplied ? " | gain-normalized response" : ""}`;
}

function render() {
  phaseCycle.update(maps, state.settings?.frequency || .5, Number($("rotation").value),
                    !!state.runDirectory && ["complete", "saved"].includes(state.state),
                    isSimulatedLockInState(state));
  for (const spec of MAP_SPECS) {
    drawMap(spec.id, spec.name, spec.label, spec.emptyNote);
  }
  if (!maps.cold) {
    for (const panel of panels) {
      const c = panelElement(panel, "li-overlay");
      const rot = Number($("rotation").value);
      c.width = rot % 180 ? HEIGHT : WIDTH;
      c.height = rot % 180 ? WIDTH : HEIGHT;
      const ctx = c.getContext("2d");
      ctx.fillStyle = "#0d0a07";
      ctx.fillRect(0, 0, c.width, c.height);
      panelElement(panel, "li-overlay-save").disabled = true;
      panelElement(panel, "li-overlay-info").textContent = "Capture a cold reference and integrate a run to overlay its thermal response.";
    }
  }
  updateMapCrosshairs();
  roi();
  drawOverlay();
}

function currentRoi() {
  return {
    x: Number($("li-roi-x").value), y: Number($("li-roi-y").value),
    w: Number($("li-roi-w").value), h: Number($("li-roi-h").value),
  };
}

function setRoi(rectangle) {
  roiPresent.visibility = true;
  writeRoi("visibility", rectangle);
  updateRoiControls();
  roi();
  drawOverlay();
}

function writeRoi(kind, rectangle) {
  const prefix = kind === "stretch" ? "li-stretch-" : "li-roi-";
  for (const key of ["x", "y", "w", "h"]) $(prefix + key).value = rectangle[key];
}

function stretchRoi() {
  return Object.fromEntries(["x", "y", "w", "h"].map(key => [key, Number($(`li-stretch-${key}`).value)]));
}

function editedRoi() {
  const kind = $("li-roi-edit").value;
  return !roiPresent[kind] ? null : kind === "stretch" ? stretchRoi() : currentRoi();
}

function setEditedRoi(rectangle) {
  if ($("li-roi-edit").value !== "stretch") { setRoi(rectangle); return; }
  writeRoi("stretch", rectangle);
  resetRanges();
  drawOverlay();
}

function resetRanges() { for (const panel of panels) panel.manual = false; }

function updateRoiControls() {
  roiToolbar.update(roiPresent);
  $("li-stretch-controls").hidden = !roiPresent.stretch;
  $("li-roi-status").textContent =
    `${roiPresent.stretch ? "Orange ROI controls both colormap ranges." : "No orange ROI: current limits retained; Reset or Auto to recalculate."} ` +
    `${roiPresent.visibility ? "White ROI masks both overlays." : "No white ROI: full-image visibility."} ` +
    "Select an ROI and focus either image to delete with Del.";
}

function addRoi(kind) {
  $("li-hide-roi").checked = false;
  if (!roiPresent[kind]) {
    roiPresent[kind] = true;
    writeRoi(kind, {x: 64, y: 48, w: 128, h: 96});
    if (kind === "stretch") resetRanges();
  }
  $("li-roi-edit").value = kind;
  updateRoiControls();
  roi(); drawOverlay();
  $("li-overlay").focus({preventScroll: true});
}

function deleteRoi(kind = $("li-roi-edit").value) {
  if (!roiPresent[kind]) return;
  overlayDrag = null;
  roiPresent[kind] = false;
  writeRoi(kind, fullImage);
  if (kind === "stretch") for (const panel of panels) panel.manual = true;
  if ($("li-roi-edit").value === kind) $("li-roi-edit").value = "";
  updateRoiControls();
  roi(); drawOverlay();
}

function overlayLimitLabel(panel, value) {
  if (panel.name === "phase") return `${number(value, 0)} degrees`;
  if (state.kelvinPerADC > 0) return `${number(value, 4)} K (reference estimate)`;
  const slider = panelElement(panel, "li-overlay-low");
  const minimum = Number(slider.min), maximum = Number(slider.max);
  return `${number(100 * (value - minimum) / (maximum - minimum), 0)}%`;
}

function updateColorbar(panel, values, range) {
  const $ = id => panelElement(panel, id);
  const domain = values ? roiRange(values, {x: 0, y: 0, w: WIDTH, h: HEIGHT}, WIDTH, HEIGHT) : null;
  const minimum = panel.name === "phase" ? (panel.phaseCenter || 0) - 180 : Math.floor((domain?.[0] ?? 0)*1e8)/1e8;
  const maximum = panel.name === "phase" ? minimum + 360 : Math.max(Math.ceil((domain?.[1] ?? 1)*1e8)/1e8, minimum + 1e-6);
  let low = Number($("li-overlay-low").value), high = Number($("li-overlay-high").value);
  if (!panel.manual && range) {
    [low, high] = range;
    high = Math.max(high, low + (maximum-minimum)/1000);
  }
  const gap = (maximum-minimum)/1000;
  low = Math.max(minimum, Math.min(maximum-gap, low));
  high = Math.max(low+gap, Math.min(maximum, high));
  for (const [id, value] of [["li-overlay-low", low], ["li-overlay-high", high]]) {
    $(id).min = minimum; $(id).max = maximum; $(id).step = "any";
    $(id).value = value;
    $(id).setAttribute("aria-valuetext", overlayLimitLabel(panel, value));
  }
  $("li-overlay-low-value").textContent = overlayLimitLabel(panel, low);
  $("li-overlay-high-value").textContent = overlayLimitLabel(panel, high);
  $("li-colormap-units").textContent = panel.name === "phase" ? "Phase lag: whole degrees; Auto may unwrap across +/-180 (e.g. 190 degrees = -170 degrees)."
    : state.kelvinPerADC > 0 ? "Amplitude: Kelvin, estimated from the recorded two-temperature reference; not traceable calibration."
    : "Amplitude: relative display range, 0-100% of the full-image range after smoothing (not temperature or power).";
  const stops = Array.from({length: 65}, (_, i) => {
    const value = minimum+(maximum-minimum)*i/64;
    const t = (value-low)/(high-low);
    const rgb = overlayColor(t, $("li-overlay-palette").value);
    let alpha = Number($("li-overlay-opacity").value)/100;
    if ($("li-overlay-low-transparent").checked) alpha *= Math.max(0, Math.min(1, t/.05));
    if ($("li-overlay-high-transparent").checked) alpha *= Math.max(0, Math.min(1, (1-t)/.05));
    return `rgba(${rgb.join(",")},${alpha}) ${i/64*100}%`;
  });
  $("li-colormap-bar").style.background = `linear-gradient(90deg, ${stops.join(",")})`;
  const rectangle = roiPresent.stretch ? stretchRoi() : roiPresent.visibility ? currentRoi() : fullImage;
  const key = `${rectangle.x},${rectangle.y},${rectangle.w},${rectangle.h},${minimum},${maximum}`;
  if (panel.histogram?.values !== values || panel.histogram.key !== key) {
    panel.histogram = {values, key, ...overlayHistogram(values, rectangle, WIDTH, HEIGHT, minimum, maximum)};
  }
  const {bins, count} = panel.histogram;
  const histogram = $("li-overlay-histogram"), context = histogram.getContext("2d");
  context.clearRect(0, 0, histogram.width, histogram.height);
  const peak = Math.max(...bins);
  context.fillStyle = "rgba(255,255,255,0.6)";
  context.strokeStyle = "rgba(0,0,0,0.8)";
  context.lineWidth = 1;
  context.beginPath();
  context.moveTo(0, histogram.height);
  for (let i = 0; i < bins.length; i++) {
    const x = i * histogram.width / bins.length;
    const top = peak ? histogram.height * (1 - bins[i] / peak) : histogram.height;
    context.lineTo(x, top);
    context.lineTo(x + histogram.width / bins.length, top);
  }
  context.lineTo(histogram.width, histogram.height);
  context.closePath(); context.fill(); context.stroke();
  const region = roiPresent.stretch ? "orange ROI" : roiPresent.visibility ? "white ROI" : "full image";
  const description = `${count} valid pixels in ${region}; linear histogram counts, same horizontal scale as color limits.`;
  histogram.setAttribute("aria-label", description);
  $("li-histogram-info").textContent = description;
}

function drawOverlay() { for (const panel of panels) drawOverlayPanel(panel); }

function drawOverlayPanel(panel) {
  const $ = id => panelElement(panel, id);
  const kernel = Number($("li-overlay-smoothing").value);
  const smoothingLabel = kernel === 1 ? "Off" : `${kernel} x ${kernel} average`;
  $("li-overlay-smoothing-value").textContent = smoothingLabel;
  $("li-overlay-smoothing").setAttribute("aria-valuetext", smoothingLabel);
  const cold = maps.cold;
  if (!cold) return;
  const canvas = $("li-overlay");
  const rotation = Number(document.getElementById("rotation").value);
  const rectangle = roiPresent.visibility ? currentRoi() : fullImage;
  if (!validRoi(rectangle, WIDTH, HEIGHT)) {
    $("li-overlay-info").textContent = "ROI must fit inside 256 x 192 sensor pixels.";
    $("li-overlay-save").disabled = true;
    return;
  }
  const name = panel.name;
  let values = maps[name];
  if (values) {
    const scale = name === "amplitude" && state.kelvinPerADC > 0 ? state.kelvinPerADC : 1;
    const phaseCenter = panel.phaseCenter || 0;
    if (panel.cache.source !== values || panel.cache.kernel !== kernel || panel.cache.scale !== scale || panel.cache.phaseCenter !== phaseCenter) {
      const filtered = smoothOverlay(values, WIDTH, HEIGHT, kernel, name === "phase");
      panel.cache = {source: values, kernel, scale, phaseCenter,
        values: name === "phase" ? Float32Array.from(filtered,
          value => ((value - phaseCenter + 180) % 360 + 360) % 360 + phaseCenter - 180)
          : scale === 1 ? filtered : Float32Array.from(filtered, value => value*scale)};
    }
    values = panel.cache.values;
  }
  const stretch = roiPresent.stretch ? stretchRoi() : fullImage;
  if (!validRoi(stretch, WIDTH, HEIGHT)) {
    $("li-overlay-info").textContent = "Stretch ROI must fit inside 256 x 192 sensor pixels.";
    $("li-overlay-save").disabled = true;
    return;
  }
  const backgroundMode = $("li-overlay-background").value;
  const background = backgroundMode === "live" && previewFrame ? previewFrame
    : backgroundMode === "last" && maps.delta
    ? Float32Array.from(cold, (value, i) => value + (Number.isFinite(maps.delta[i]) ? maps.delta[i] : 0))
    : cold;
  const [black, white] = displayRange(background);
  const source = document.createElement("canvas");
  source.width = WIDTH; source.height = HEIGHT;
  const ctx = source.getContext("2d"), base = ctx.createImageData(WIDTH, HEIGHT);
  for (let i = 0; i < size; i++) {
    const gray = Math.max(0, Math.min(255, (background[i] - black) / (white - black) * 255));
    base.data.set([gray, gray, gray, 255], i * 4);
  }
  ctx.putImageData(base, 0, 0);
  const range = values ? roiRange(values, stretch, WIDTH, HEIGHT) : null;
  if (values) updateColorbar(panel, values, range);
  const options = {
    low: Number($("li-overlay-low").value), high: Number($("li-overlay-high").value),
    opacity: Number($("li-overlay-opacity").value) / 100,
    transparentLow: $("li-overlay-low-transparent").checked,
    transparentHigh: $("li-overlay-high-transparent").checked,
    palette: $("li-overlay-palette").value,
  };
  $("li-overlay-opacity-value").textContent = `${Math.round(options.opacity * 100)}%`;
  const colorCanvas = document.createElement("canvas");
  colorCanvas.width = WIDTH; colorCanvas.height = HEIGHT;
  if ($("li-overlay-enabled").checked && values && (range || panel.manual)) {
    try {
      const pixels = overlayPixels(values, rectangle, WIDTH, HEIGHT, options);
      colorCanvas.getContext("2d").putImageData(new ImageData(pixels, WIDTH, HEIGHT), 0, 0);
      ctx.drawImage(colorCanvas, 0, 0);
    } catch (error) {
      $("li-overlay-info").textContent = error.message;
      $("li-overlay-save").disabled = true;
      return;
    }
  }
  canvas.width = rotation % 180 ? HEIGHT : WIDTH;
  canvas.height = rotation % 180 ? WIDTH : HEIGHT;
  const output = canvas.getContext("2d");
  output.translate(canvas.width / 2, canvas.height / 2);
  output.rotate(rotation * Math.PI / 180);
  output.drawImage(source, -WIDTH / 2, -HEIGHT / 2);
  if (isSimulatedLockInState(state)) {
    output.save();
    output.setTransform(1, 0, 0, 1, 0, 0);
    drawSimulatedCanvasBadge(output, canvas.width, canvas.height);
    output.restore();
  }
  // Export the composite without the ROI editing handles.
  panel.image.width = canvas.width; panel.image.height = canvas.height;
  panel.image.getContext("2d").drawImage(canvas, 0, 0);
  output.translate(-WIDTH / 2, -HEIGHT / 2);
  const selected = document.getElementById("li-roi-edit").value;
  for (const [kind, box, color] of [
    ["visibility", rectangle, "#ffffff"],
    ["stretch", stretch, "#ffad48"],
  ]) {
    if (!roiPresent[kind] || document.getElementById("li-hide-roi").checked) continue;
    const active = selected === kind;
    output.strokeStyle = color; output.lineWidth = active ? 1 : .6;
    output.setLineDash(active ? [3, 2] : [1, 3]);
    output.strokeRect(box.x + .5, box.y + .5, box.w - 1, box.h - 1);
    output.setLineDash([]);
    if (active) {
      output.fillStyle = color;
      for (const x of [box.x, box.x+box.w-1]) for (const y of [box.y, box.y+box.h-1]) output.fillRect(x-1, y-1, 3, 3);
    }
  }
  $("li-overlay-info").textContent = `ROI (${rectangle.x}, ${rectangle.y}), ${rectangle.w} x ${rectangle.h} pixels | ${
    !$("li-overlay-enabled").checked ? "Background only" : !range && !panel.manual ? "No valid overlay values in range ROI" :
      `${name}: ${overlayLimitLabel(panel, options.low)} to ${overlayLimitLabel(panel, options.high)}`
  } | ${roiPresent.stretch ? `Stretch ROI (${stretch.x}, ${stretch.y}), ${stretch.w} x ${stretch.h}` : "Full-image stretch"}${panel.manual ? " (manual limits; move ROI or reset to recalculate)" : ""}; smoothing ${smoothingLabel} | ${backgroundMode === "live"
    ? previewFrame ? `Camera preview frame received ${new Date(previewTime).toLocaleTimeString()}` : "No preview frame yet; showing cold reference"
    : `${$("li-overlay-background").selectedOptions[0].textContent} (recorded)`}`;
  $("li-overlay-save").disabled = false;
}

function overlayPoint(event, canvas) {
  const rect = canvas.getBoundingClientRect();
  return sensorPoint((event.clientX - rect.left) / rect.width, (event.clientY - rect.top) / rect.height,
    WIDTH, HEIGHT, Number($("rotation").value));
}

window.addEventListener("thermal-frame", (event) => {
  previewFrame = event.detail;
  previewTime = Date.now();
  if (panels.some(panel => panelElement(panel, "li-overlay-background").value === "live") && performance.now() - lastOverlayDraw >= 100) {
    lastOverlayDraw = performance.now();
    drawOverlay();
  }
});
for (const panel of panels) {
const overlayCanvas = panelElement(panel, "li-overlay");
overlayCanvas.addEventListener("pointerdown", (event) => {
  if (event.button !== 0 || !maps.cold || $("li-hide-roi").checked) return;
  overlayCanvas.focus({preventScroll: true});
  const point = overlayPoint(event, overlayCanvas), rectangle = editedRoi();
  if (!rectangle || !validRoi(rectangle, WIDTH, HEIGHT)) return;
  const corners = [
    { x: rectangle.x, y: rectangle.y },
    { x: rectangle.x + rectangle.w - 1, y: rectangle.y },
    { x: rectangle.x, y: rectangle.y + rectangle.h - 1 },
    { x: rectangle.x + rectangle.w - 1, y: rectangle.y + rectangle.h - 1 },
  ];
  const corner = corners.findIndex((p) => Math.hypot(p.x - point.x, p.y - point.y) <= 5);
  const inside = point.x >= rectangle.x && point.x < rectangle.x + rectangle.w
    && point.y >= rectangle.y && point.y < rectangle.h + rectangle.y;
  const mode = event.shiftKey ? "draw" : corner >= 0 ? "resize" : inside ? "move" : "draw";
  overlayDrag = { canvas: overlayCanvas, pointer: event.pointerId, mode, start: point, rectangle,
    anchor: mode === "resize" ? corners[3 - corner] : point };
  overlayCanvas.style.cursor = mode === "move"
    ? "grabbing"
    : roiInteractionCursor(point, rectangle, WIDTH, HEIGHT, Number($("rotation").value), { h: false, v: false }, event.shiftKey);
  overlayCanvas.setPointerCapture(event.pointerId);
  event.preventDefault();
});
overlayCanvas.addEventListener("pointermove", (event) => {
  if (!overlayDrag) {
    const rectangle = editedRoi();
    overlayCanvas.style.cursor = (!maps.cold || $("li-hide-roi").checked || !rectangle)
      ? "default"
      : roiInteractionCursor(overlayPoint(event, overlayCanvas), rectangle, WIDTH, HEIGHT, Number($("rotation").value), { h: false, v: false }, event.shiftKey);
    return;
  }
  if (overlayDrag.canvas !== overlayCanvas || overlayDrag.pointer !== event.pointerId) return;
  const point = overlayPoint(event, overlayCanvas), drag = overlayDrag;
  if (drag.mode === "move") {
    setEditedRoi({ ...drag.rectangle,
      x: Math.max(0, Math.min(WIDTH - drag.rectangle.w, drag.rectangle.x + point.x - drag.start.x)),
      y: Math.max(0, Math.min(HEIGHT - drag.rectangle.h, drag.rectangle.y + point.y - drag.start.y)),
    });
  } else {
    const x = Math.min(drag.anchor.x, point.x), y = Math.min(drag.anchor.y, point.y);
    setEditedRoi({ x, y, w: Math.abs(point.x - drag.anchor.x) + 1, h: Math.abs(point.y - drag.anchor.y) + 1 });
  }
});
for (const name of ["pointerup", "pointercancel", "lostpointercapture"]) {
  overlayCanvas.addEventListener(name, () => { overlayDrag = null; });
}
}
$("li-overlay-pair").parentElement.addEventListener("keydown", event => {
  if (event.key !== "Delete" || event.target.closest("input, textarea, [contenteditable=true]")) return;
  if (!$("li-roi-edit").value) return;
  event.preventDefault();
  deleteRoi();
});

function roi() {
  if (!maps.amplitude) return;
  const x = Number($("li-roi-x").value), y = Number($("li-roi-y").value);
  const w = Number($("li-roi-w").value), h = Number($("li-roi-h").value);
  if (![x, y, w, h].every(Number.isInteger) || x < 0 || y < 0 || w < 1 || h < 1 || x + w > WIDTH || y + h > HEIGHT) {
    $("li-roi-summary").textContent = "ROI must fit inside 256 x 192 sensor pixels.";
    return;
  }
  let amplitude = 0, noise = 0, sine = 0, cosine = 0, valid = 0, usable = 0;
  for (let row = y; row < y + h; row++) for (let col = x; col < x + w; col++) {
    const i = row * WIDTH + col;
    if (!Number.isFinite(maps.amplitude[i])) continue;
    usable++;
    amplitude += maps.amplitude[i];
    noise += maps.noise[i];
    if (Number.isFinite(maps.phase[i])) {
      sine += Math.sin(maps.phase[i] * Math.PI / 180);
      cosine += Math.cos(maps.phase[i] * Math.PI / 180);
      valid++;
    }
  }
  $("li-roi-summary").textContent = `ROI ${w * h} pixels (${usable} usable) | mean amplitude ${number(amplitude / usable)} ADC | mean residual RMS ${number(noise / usable)} ADC | circular mean phase ${valid ? number(Math.atan2(sine, cosine) * 180 / Math.PI) : "--"} deg | valid phase ${valid}/${usable}`;
}

function drawTrace(trace) {
  const canvas = $("li-trace"), ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (trace.length < 2) return;
  const values = trace.flatMap((row) => row.slice(1)).filter(Number.isFinite);
  if (!values.length) return;
  const lo = Math.min(...values), hi = Math.max(lo + 1, ...values);
  ctx.fillStyle = "#b8a892"; ctx.font = "14px Segoe UI";
  ctx.fillText(`${number(hi)} ADC`, 4, 16);
  ctx.fillText(`${number(lo)} ADC`, 4, 164);
  ctx.fillText(`${number(trace.at(-1)[0], 1)} s`, 920, 174);
  for (const [column, stroke] of [[1, "#e0a445"], [2, "#86b86b"]]) {
    ctx.strokeStyle = stroke; ctx.lineWidth = 2; ctx.beginPath();
    let previous = false;
    trace.forEach((row) => {
      if (!Number.isFinite(row[column])) { previous = false; return; }
      const x = 85 + row[0] / Math.max(1, trace.at(-1)[0]) * 880;
      const y = 155 - (row[column] - lo) / (hi - lo) * 130;
      if (previous) ctx.lineTo(x, y); else ctx.moveTo(x, y);
      previous = true;
    });
    ctx.stroke();
  }
  if (isSimulatedLockInState(state)) {
    drawSimulatedPlotWatermarkCanvas(ctx, { x: 85, y: 20, w: 880, h: 135 });
  }
}

let sourceProbeSeq = 0;
async function probeSelectedSource({ showMissingError = true } = {}) {
  const seq = ++sourceProbeSeq;
  const curTransport = activeTransport();
  if (busy || document.body.dataset.demo === "true" || typeof curTransport.checkSource !== "function") return;
  const active = ["connecting", "awaiting-current", "electrical", "cooling", "cold", "starting", "running", "postcalibration"].includes(state.state);
  if (active) return;
  const source = $("li-source").value;
  const statusEl = $("li-source-status");
  if (source === "virtual") {
    if (statusEl) statusEl.textContent = "Simulated Virtual PCB Supply ready.";
    $("li-error").hidden = true;
    return;
  }
  if (statusEl) statusEl.textContent = `Checking ${sourceProfile().tag}...`;
  try {
    const res = await curTransport.checkSource(settings());
    if (seq !== sourceProbeSeq || busy || $("li-source").value !== source) return;
    if (res?.skipped) return;
    if (res?.ok) {
      $("li-error").hidden = true;
      if (statusEl) {
        statusEl.textContent = res.port
          ? `${res.sourceName || sourceProfile().tag} ready on ${res.port}`
          : (res.message || `${sourceProfile().tag} ready`);
      }
    } else if (res?.error) {
      if (statusEl) statusEl.textContent = `${res.sourceName || sourceProfile().tag} not available`;
      if (showMissingError) {
        $("li-error").textContent = res.error;
        $("li-error").hidden = false;
      }
    }
  } catch {
    if (seq !== sourceProbeSeq || busy) return;
    if (statusEl) statusEl.textContent = "";
  }
}

for (const [id, endpoint] of [["li-workflow", "workflow"], ["li-continue", "continue"], ["li-decline", "cancel"], ["li-connect", "connect"], ["li-electrical", "electrical"], ["li-cold", "cold"], ["li-start", "start"], ["li-cancel", "cancel"], ["li-finish", "finish"]]) {
  $(id).addEventListener("click", () => action(endpoint));
}
$("li-source").addEventListener("change", () => {
  applySource();
  saveLockinSettings();
  controls();
  probeSelectedSource({ showMissingError: true });
});
$("li-transport-mode").addEventListener("change", () => {
  applyTransportUi();
  saveLockinSettings();
  controls();
  revision = -1;
  applyState().catch(() => {});
  probeSelectedSource({ showMissingError: true });
});
window.addEventListener("firefly-mode", (event) => {
  if (event.detail === "advanced") {
    probeSelectedSource({ showMissingError: !state.saved });
  }
});
$("li-ws-url").addEventListener("input", () => {
  const val = $("li-ws-url").value.trim();
  if (/^wss?:\/\//i.test(val)) {
    try { localStorage.setItem(WS_BRIDGE_STORAGE_KEY, val); } catch { /* ignore */ }
  }
  applyTransportUi();
  saveLockinSettings();
});
const LOCKIN_SETTINGS_STORAGE_KEY = "firefly.lockinSettings";
let restoringSavedState = false;

function hasStoredLockinSettings() {
  try {
    return Boolean(localStorage.getItem(LOCKIN_SETTINGS_STORAGE_KEY));
  } catch {
    return false;
  }
}

function hasQueryWsOverride() {
  try {
    const params = new URLSearchParams(window.location.search);
    return Boolean(params.get("ws") || params.get("bridge"));
  } catch {
    return false;
  }
}

function saveLockinSettings() {
  if (restoringSavedState || document.body.dataset.demo === "true") return;
  try {
    const snapshot = {
      source: $("li-source").value,
      transportMode: $("li-transport-mode").value,
      wsUrl: $("li-ws-url").value.trim(),
      voltage: Number($("li-voltage").value),
      current: Number($("li-current").value),
      frequency: Number($("li-frequency").value),
      cycles: Number($("li-cycles").value),
      cooldown: Number($("li-cooldown").value),
      checkMode: $("li-check-mode").value,
      saveMode: $("li-save-mode").value,
      sample: $("li-sample").value,
      infinite: $("li-infinite").checked,
      postShutter: $("li-post-shutter").checked,
      stopCamera: $("li-stop-camera").checked,
      captureOnset: $("li-onset").checked,
      useGain: $("li-use-gain").checked,
    };
    localStorage.setItem(LOCKIN_SETTINGS_STORAGE_KEY, JSON.stringify(snapshot));
  } catch (error) {
    console.warn("Cannot save lock-in settings:", error);
  }
}

function restoreLockinSettings() {
  let saved = null;
  try {
    const raw = localStorage.getItem(LOCKIN_SETTINGS_STORAGE_KEY);
    if (raw) saved = JSON.parse(raw);
  } catch (error) {
    console.warn("Cannot restore lock-in settings:", error);
  }
  if (!saved || typeof saved !== "object") {
    try {
      const stopCam = localStorage.getItem("irlit.stopCamera");
      if (stopCam !== null) $("li-stop-camera").checked = stopCam === "true";
      const legacySample = localStorage.getItem("irlit.sample");
      if (legacySample) $("li-sample").value = legacySample;
      const legacySaveMode = localStorage.getItem("irlit.saveMode");
      if (legacySaveMode && [...$("li-save-mode").options].some(opt => opt.value === legacySaveMode)) {
        $("li-save-mode").value = legacySaveMode;
      }
      const legacyCheckMode = localStorage.getItem("firefly-check-mode");
      if (["spot", "curve"].includes(legacyCheckMode) && !(legacyCheckMode === "curve" && sourceProfile().fixedVoltage)) {
        $("li-check-mode").value = legacyCheckMode;
      }
    } catch { /* ignore */ }
    return;
  }

  if (typeof saved.source === "string" && [...$("li-source").options].some(opt => opt.value === saved.source)) {
    $("li-source").value = saved.source;
  }
  // Apply source profile bounds first so restored voltage/current/frequency aren't clamped against the wrong instrument.
  applySource();

  if (!hasQueryWsOverride()) {
    if (typeof saved.wsUrl === "string" && saved.wsUrl) {
      $("li-ws-url").value = saved.wsUrl;
    }
    if (typeof saved.transportMode === "string") {
      const opt = [...$("li-transport-mode").options].find(o => o.value === saved.transportMode && !o.disabled);
      if (opt) $("li-transport-mode").value = saved.transportMode;
    }
  }
  if (Number.isFinite(saved.voltage)) $("li-voltage").value = saved.voltage;
  if (Number.isFinite(saved.current)) $("li-current").value = saved.current;
  if (Number.isFinite(saved.frequency) && saved.frequency > 0) $("li-frequency").value = saved.frequency;
  if (Number.isFinite(saved.cycles) && saved.cycles >= 1) $("li-cycles").value = saved.cycles;
  if (Number.isFinite(saved.cooldown) && saved.cooldown >= 0) $("li-cooldown").value = saved.cooldown;
  if (["spot", "curve"].includes(saved.checkMode) && !(saved.checkMode === "curve" && sourceProfile().fixedVoltage)) {
    $("li-check-mode").value = saved.checkMode;
  }
  if (typeof saved.saveMode === "string" && [...$("li-save-mode").options].some(opt => opt.value === saved.saveMode)) {
    $("li-save-mode").value = saved.saveMode;
  }
  if (typeof saved.sample === "string") $("li-sample").value = saved.sample;
  if (typeof saved.infinite === "boolean") $("li-infinite").checked = saved.infinite;
  if (typeof saved.postShutter === "boolean") $("li-post-shutter").checked = saved.postShutter;
  if (typeof saved.stopCamera === "boolean") $("li-stop-camera").checked = saved.stopCamera;
  if (typeof saved.captureOnset === "boolean") $("li-onset").checked = saved.captureOnset;
  if (typeof saved.useGain === "boolean") $("li-use-gain").checked = saved.useGain;
}

$("li-voltage").addEventListener("change", () => {
  applySource();
  saveLockinSettings();
});
initBrowserTransportDefaults();
restoreLockinSettings();
applySource();
$("li-auto-roi").addEventListener("click", () => {
  const region = state.hotspots?.[0];
  if (!region) return;
  $("li-roi-edit").value = "visibility";
  setRoi(region);
});
function updateFrequency() {
  const frequency = Number($("li-frequency").value);
  $("li-frequency-slider").value = Math.log10(frequency);
  $("li-frequency-slider").setAttribute("aria-valuetext", `${frequency} Hz, period ${number(1 / frequency, 2)} seconds`);
  $("li-frequency-value").textContent = `${frequency} Hz / ${number(1 / frequency, 2)} s`;
  const profile = sourceProfile();
  const slowLink = profile.phaseFrequency !== undefined && frequency > profile.phaseFrequency;
  $("li-frequency-warning").textContent = slowLink
    ? `${profile.tag}: command timing limits phase accuracy above ${profile.phaseFrequency} Hz; phase is exploratory.`
    : "Few camera frames per cycle; high-frequency phase is exploratory.";
  $("li-frequency-warning").hidden = frequency < 2.5 && !slowLink;
}
$("li-frequency-slider").addEventListener("input", () => {
  const position = Number($("li-frequency-slider").value);
  const frequency = allowedFrequencies().reduce((best, next) =>
    Math.abs(Math.log10(next) - position) < Math.abs(Math.log10(best) - position) ? next : best);
  $("li-frequency").value = frequency;
  $("li-frequency").dispatchEvent(new Event("input"));
});
$("li-frequency-slider").addEventListener("keydown", event => {
  if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
  event.preventDefault();
  const steps = allowedFrequencies();
  const frequency = Number($("li-frequency").value);
  const found = steps.findIndex(value => value >= frequency);
  const index = found < 0 ? steps.length - 1 : found;
  const direction = ["ArrowRight", "ArrowUp"].includes(event.key) ? 1 : -1;
  const target = event.key === "Home" ? 0 : event.key === "End" ? steps.length - 1
    : Math.max(0, Math.min(steps.length - 1, index + direction));
  $("li-frequency").value = steps[target];
  $("li-frequency").dispatchEvent(new Event("input"));
});
function formatDuration(seconds) {
  if (seconds < 90) return `${number(seconds, 0)} s`;
  return `${number(seconds / 60, seconds < 600 ? 1 : 0)} min`;
}
function updateDuration() {
  const value = settings();
  const seconds = value.cycles / value.frequency;
  $("li-start").textContent = value.infinite ? "4. Start infinite integration" : `4. Start ${formatDuration(seconds)} integration`;
  $("li-duration").textContent = value.infinite
    ? "Acquisition time: open-ended (until stopped)"
    : `Acquisition time: ${number(seconds / 60, 2)} min (${value.cycles} cycles ÷ ${value.frequency} Hz = ${number(seconds, 0)} s), excluding the cold reference`;
}
for (const id of ["li-frequency", "li-cycles", "li-infinite"]) $(id).addEventListener("input", () => {
  updateFrequency();
  updateDuration();
  saveLockinSettings();
  controls();
});
for (const id of ["li-voltage", "li-current", "li-cooldown"]) {
  $(id).addEventListener("input", saveLockinSettings);
  $(id).addEventListener("change", saveLockinSettings);
}
for (const id of ["li-post-shutter", "li-stop-camera", "li-use-gain"]) {
  $(id).addEventListener("change", () => {
    if (id === "li-stop-camera") {
      try { localStorage.setItem("irlit.stopCamera", String($("li-stop-camera").checked)); } catch { /* ignore */ }
    }
    saveLockinSettings();
  });
}
updateDuration();
$("li-sample").addEventListener("input", () => {
  try { localStorage.setItem("irlit.sample", $("li-sample").value); } catch (error) { console.warn("Cannot save sample name", error); }
  saveLockinSettings();
});
if (!$("li-save-mode").value) $("li-save-mode").value = "daily";
$("li-save-mode").addEventListener("change", () => {
  try { localStorage.setItem("irlit.saveMode", $("li-save-mode").value); } catch (error) { console.warn("Cannot save save mode", error); }
  saveLockinSettings();
});
for (const id of ["palette", "rotation"]) $(id).addEventListener("change", render);
for (const id of ["li-roi-x", "li-roi-y", "li-roi-w", "li-roi-h"]) $(id).addEventListener("input", () => {
  roiPresent.visibility = true;
  $("li-roi-edit").value = "visibility";
  updateRoiControls();
  updateFrequency();
  roi(); drawOverlay();
});
for (const id of ["li-stretch-x", "li-stretch-y", "li-stretch-w", "li-stretch-h"]) {
  $(id).addEventListener("input", () => { resetRanges(); drawOverlay(); });
}
$("li-roi-edit").addEventListener("input", () => { updateRoiControls(); drawOverlay(); });
$("li-hide-roi").addEventListener("input", () => { overlayDrag = null; updateRoiControls(); drawOverlay(); });
async function exportCurrentMapsF32() {
  if (!maps.cold) return;
  const packed = new Float32Array(FILE_MAP_NAMES.length * size);
  FILE_MAP_NAMES.forEach((name, c) => {
    if (maps[name]) packed.set(maps[name], c * size);
  });
  const gz = await encodeF32Gz(packed, FILE_MAP_NAMES.length, HEIGHT, WIDTH);
  const blob = new Blob([gz], { type: "application/gzip" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.download = `${state.runDirectory || "lockin"}-maps.f32.gz`;
  link.href = url;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

for (const panel of panels) {
  decorateEyeCheckbox(panelElement(panel, "li-overlay-enabled").id);
  decorateIconButton(panelElement(panel, "li-overlay-range-reset").id, "reset", "Reset color limits");
  decorateIconButton(panelElement(panel, "li-overlay-auto").id, "auto", "Auto color limits");
  for (const [id, name] of [["li-overlay-save", "save"], ["li-save-f32", "save"]]) {
    decorateButton(id.replace(/^li-/, panel.prefix), name);
  }
}
for (const panel of panels) {
  const $ = id => panelElement(panel, id);
for (const id of ["li-overlay-enabled", "li-overlay-background", "li-overlay-palette",
  "li-overlay-opacity", "li-overlay-low-transparent", "li-overlay-high-transparent", "li-overlay-smoothing"]) {
  $(id).addEventListener("input", drawOverlay);
}
for (const id of ["li-overlay-low", "li-overlay-high"]) $(id).addEventListener("input", () => {
  panel.manual = true;
  const gap = (Number($(id).max)-Number($(id).min))/1000;
  if (id === "li-overlay-low") $(id).value = Math.min(Number($(id).value), Number($("li-overlay-high").value)-gap);
  else $(id).value = Math.max(Number($(id).value), Number($("li-overlay-low").value)+gap);
  drawOverlay();
});
$("li-overlay-range-reset").addEventListener("click", () => {
  panel.manual = false;
  if (panel.name === "phase") panel.phaseCenter = 0;
  drawOverlay();
});
$("li-overlay-auto").addEventListener("click", () => {
  try {
    const values = panel.cache.values;
    if (!values) throw new Error("Load a measurement before using Auto.");
    const rectangle = roiPresent.stretch ? stretchRoi() : roiPresent.visibility ? currentRoi() : fullImage;
    const estimate = autoOverlayLimits(values, rectangle, WIDTH, HEIGHT, panel.name === "phase", maps.snr);
    if (panel.name === "phase") {
      panel.phaseCenter = estimate.phaseCenter;
      panel.manual = true;
      drawOverlayPanel(panel);
    }
    for (const [id, value] of [["li-overlay-low", estimate.low], ["li-overlay-high", estimate.high]]) $(id).value = value;
    $("li-overlay-low-transparent").checked = estimate.transparentLow;
    $("li-overlay-high-transparent").checked = estimate.transparentHigh;
    panel.manual = true;
    drawOverlay();
  } catch (error) {
    $("li-overlay-info").textContent = error.message;
  }
});
$("li-overlay-save").addEventListener("click", () => {
  const { href, extension } = canvasToLosslessImage(panel.image);
  const link = document.createElement("a");
  link.download = `thermal-overlay-${panel.name}.${extension}`;
  link.href = href;
  link.click();
});
$("li-save-f32").addEventListener("click", () => {
  exportCurrentMapsF32().catch(error => {
    const errEl = document.getElementById("li-error");
    errEl.textContent = error.message;
    errEl.hidden = false;
  });
});
}
for (const spec of MAP_SPECS) {
  const mapCanvas = $(spec.id);
  if (!mapCanvas) continue;
  const pixelFromEvent = (event) => {
    const rect = mapCanvas.getBoundingClientRect();
    return sensorPoint((event.clientX - rect.left) / rect.width, (event.clientY - rect.top) / rect.height,
      WIDTH, HEIGHT, Number($("rotation").value));
  };
  mapCanvas.addEventListener("pointermove", (event) => {
    if (!maps.cold) return;
    hoverPixel = pixelFromEvent(event);
    if (!pinnedPixel) $("li-pixel").textContent = formatPixelReadout(hoverPixel.x, hoverPixel.y, false);
    updateMapCrosshairs();
  });
  mapCanvas.addEventListener("pointerleave", () => {
    hoverPixel = null;
    updateMapCrosshairs();
  });
  mapCanvas.addEventListener("click", (event) => {
    if (!maps.cold) return;
    const { x, y } = pixelFromEvent(event);
    if (pinnedPixel && pinnedPixel.x === x && pinnedPixel.y === y) {
      pinnedPixel = null;
      $("li-pixel").textContent = formatPixelReadout(x, y, false);
    } else {
      pinnedPixel = { x, y };
      $("li-pixel").textContent = formatPixelReadout(x, y, true);
    }
    updateMapCrosshairs();
  });
}
$("li-examples").addEventListener("change", async () => {
  if (!$("li-examples").value) return;
  busy = true; controls();
  $("li-error").hidden = true;
  try {
    restoredDirectory = null;
    revision = -1;
    const nextState = await activeTransport().loadMeasurement($("li-examples").value);
    await applyState(nextState);
    $("li-saved-status").textContent = `Loaded ${state.runDirectory}. Offline evaluation; no acquisition.`;
  } catch (error) {
    $("li-error").textContent = error.message; $("li-error").hidden = false;
  } finally { busy = false; controls(); }
});
$("li-load-f32").addEventListener("click", () => $("li-file-f32").click());
$("li-file-f32").addEventListener("change", async () => {
  const file = $("li-file-f32").files?.[0];
  $("li-file-f32").value = "";
  if (!file) return;
  busy = true; controls();
  $("li-error").hidden = true;
  try {
    restoredDirectory = null;
    revision = -1;
    const nextState = await activeTransport().loadLocalF32File(file, state);
    await applyState(nextState);
    await refreshMeasurements();
    $("li-saved-status").textContent = `Loaded local file ${file.name}. Browser offline evaluation; no acquisition.`;
  } catch (error) {
    $("li-error").textContent = error.message; $("li-error").hidden = false;
  } finally { busy = false; controls(); }
});
$("li-measurement-save").addEventListener("click", async () => {
  busy = true; controls();
  try {
    const nextState = await activeTransport().saveEvaluation({label: $("li-save-label").value, view: viewSettings()});
    await applyState(nextState);
    await refreshMeasurements();
    $("li-saved-status").textContent = `Saved full measurement and evaluation settings: ${state.runDirectory}`;
  } catch (error) {
    $("li-error").textContent = error.message; $("li-error").hidden = false;
  } finally { busy = false; controls(); }
});
updateRoiControls();
refreshMeasurements().catch(error => {
  $("li-saved-status").textContent = `Cannot list saved measurements: ${error.message}`;
});
primaryTransport.subscribe((nextState, err) => {
  if (backendMode && isWirelessLinkSelected()) return;
  if (err) {
    $("li-error").textContent = formatConnectionError(err);
    $("li-error").hidden = false;
    return;
  }
  if (nextState) applyState(nextState);
});
const initialStateReady = applyState();
$("li-check-mode").addEventListener("change", () => {
  try {
    localStorage.setItem("firefly-check-mode", $("li-check-mode").value);
  } catch (error) {
    $("li-error").hidden = false;
    $("li-error").textContent = `Cannot save electrical check preference: ${error.message}`;
  }
  saveLockinSettings();
  controls();
});
$("li-onset").addEventListener("change", () => {
  if ($("li-onset").checked && $("li-manual-steps")) $("li-manual-steps").open = true;
  saveLockinSettings();
  controls();
});

async function picoRequest(path, data) {
  const response = await fetch(`/api/pico/${path}`, data === undefined
    ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || `Request failed (${response.status}).`);
  return body;
}

function syncPicoWifiInputs() {
  const off = $("li-pico-wifi-mode").value === "off";
  $("li-pico-ssid-wrap").hidden = off;
  $("li-pico-password-wrap").hidden = off;
}

function renderPicoNetworkResult(status) {
  if (!status || typeof status !== "object") return;
  const parts = [];
  if (status.wifiMode === "off") {
    parts.push("Wi-Fi: Off");
  } else if (status.connected && status.wsUrl) {
    parts.push(`Wi-Fi (${status.wifiMode.toUpperCase()} "${status.ssid}"): connected — WebSocket ${status.wsUrl}`);
    $("li-ws-url").value = status.wsUrl;
    try { localStorage.setItem(WS_BRIDGE_STORAGE_KEY, status.wsUrl); } catch { /* ignore */ }
    applyTransportUi();
  } else {
    parts.push(`Wi-Fi (${status.wifiMode.toUpperCase()} "${status.ssid}"): saved to wifi.json (waiting for IP / association)`);
  }
  parts.push(`Bluetooth LE: ${status.bleEnabled ? `enabled (${status.bleName})` : "disabled"}`);
  $("li-pico-net-result").textContent = parts.join(" · ");
  $("li-pico-net-result").hidden = false;
}

async function refreshPico(message) {
  if (!backendMode) {
    $("li-pico-micropython").textContent = MICROPYTHON_VERSION;
    $("li-pico-firmware").textContent = BUNDLED_FIRMWARE_VERSION;
    const hasFsPicker = typeof window !== "undefined" && typeof window.showDirectoryPicker === "function";
    const hasWebSerial = typeof navigator !== "undefined" && "serial" in navigator;
    $("li-pico-chip-wrap").hidden = hasFsPicker;
    const authorizedCount = await getAuthorizedPicoPortCount();
    const fsNote = hasFsPicker
      ? "Step 1 writes directly to the RPI-RP2 / RP2350 BOOTSEL USB drive."
      : "Browser lacks direct folder write; Step 1 downloads a SHA-256-verified UF2 to copy onto RPI-RP2 / RP2350.";
    const serialNote = hasWebSerial
      ? `Authorized Pico USB serial ports: ${authorizedCount} (Steps 2 & 3 prompt via WebSerial if needed).`
      : "WebSerial unavailable here — use desktop Chrome/Edge once to flash/provision USB, then connect via Wi-Fi or BLE.";
    $("li-pico-status").textContent = `${message ? `${message} ` : ""}${fsNote} ${serialNote}`;
    $("li-pico-micropython-flash").disabled = false;
    $("li-pico-install").disabled = !hasWebSerial;
    $("li-pico-provision").disabled = !hasWebSerial;
    return;
  }
  try {
    const info = await picoRequest("status");
    $("li-pico-micropython").textContent = info.micropython;
    $("li-pico-firmware").textContent = info.firmware;
    $("li-pico-chip-wrap").hidden = true;
    const drives = info.bootsel.map(item => `${item.drive} (${item.chip})`).join(", ") || "none";
    const ports = info.ports.map(item => `${item.device}${item.inUse ? " (connected source)" : ""}`).join(", ") || "none";
    const missing = info.images.filter(item => !item.present).map(item => item.file);
    $("li-pico-status").textContent = `${message ? `${message} ` : ""}BOOTSEL drives: ${drives}. Pico serial ports: ${ports}.`
      + (missing.length ? ` Missing bundled image: ${missing.join(", ")}.` : "");
    $("li-pico-micropython-flash").disabled = !info.bootsel.length;
    $("li-pico-install").disabled = !info.ports.length;
    $("li-pico-provision").disabled = !info.ports.length;
  } catch (error) {
    $("li-pico-status").textContent = `Cannot read Pico status: ${error.message}`;
  }
}

function setPicoButtonsDisabled(disabled) {
  for (const id of ["li-pico-refresh", "li-pico-micropython-flash", "li-pico-install", "li-pico-provision"]) {
    $(id).disabled = disabled;
  }
}

async function releaseBrowserPicoIfConnected() {
  if ((!backendMode || isWirelessLinkSelected()) && state.connected && state.source === "pico") {
    const nextState = await activeTransport().command("disconnect", {}).catch(() => null);
    if (nextState) await applyState(nextState);
  }
}

async function picoFlashMicroPythonAction() {
  const wireless = $("li-pico-wireless").checked;
  if (backendMode) {
    if (!confirm("Copy the bundled MicroPython UF2 to the Pico in BOOTSEL mode? This replaces everything on the board.")) return;
    setPicoButtonsDisabled(true);
    $("li-pico-status").textContent = "Working; do not unplug the Pico...";
    try {
      const result = await picoRequest("micropython", { wireless });
      await new Promise(resolve => setTimeout(resolve, 3000));
      await refreshPico(`MicroPython ${result.micropython} (${result.chip}) copied to BOOTSEL drive.`);
    } catch (error) {
      await refreshPico(`Failed: ${error.message}`);
    } finally {
      $("li-pico-refresh").disabled = false;
    }
    return;
  }

  setPicoButtonsDisabled(true);
  $("li-pico-status").textContent = "Select the RPI-RP2 / RP2350 BOOTSEL USB drive...";
  try {
    const result = await flashMicroPythonBrowser({
      wireless,
      fallbackBaseChip: $("li-pico-chip").value,
      onProgress: (msg) => { $("li-pico-status").textContent = msg; },
    });
    if (result.method === "download") {
      await refreshPico(`Downloaded verified ${result.image} (${result.chip}). Drag it onto the RPI-RP2 / RP2350 drive, wait for reboot, then run Step 2.`);
    } else {
      await new Promise(resolve => setTimeout(resolve, 2500));
      await refreshPico(`MicroPython ${result.micropython} (${result.chip}) flashed! Wait 2 s for USB serial reboot, then click Step 2.`);
    }
  } catch (error) {
    if (error?.name === "AbortError") {
      await refreshPico("BOOTSEL drive selection cancelled.");
    } else {
      await refreshPico(`Failed: ${error.message}`);
    }
  } finally {
    $("li-pico-refresh").disabled = false;
  }
}

async function picoInstallFirmwareAction() {
  if (backendMode) {
    if (!confirm("Install the Firefly PicoSwitch firmware as main.py on the connected Pico? A connected PicoSwitch source is switched OFF and released first.")) return;
    setPicoButtonsDisabled(true);
    $("li-pico-status").textContent = "Uploading & SHA-256 verifying main.py on Pico...";
    try {
      const result = await picoRequest("install", {});
      await refreshPico(`Installed: ${result.identity} on ${result.port}.`);
    } catch (error) {
      await refreshPico(`Failed: ${error.message}`);
    } finally {
      $("li-pico-refresh").disabled = false;
    }
    return;
  }

  setPicoButtonsDisabled(true);
  $("li-pico-status").textContent = "Connecting to Pico USB serial port...";
  try {
    await releaseBrowserPicoIfConnected();
    const result = await installPicoFirmwareBrowser({
      onProgress: (msg) => { $("li-pico-status").textContent = msg; },
    });
    await refreshPico(`Installed & verified: ${result.identity}. Ready for Step 3 wireless setup or direct USB connection.`);
  } catch (error) {
    if (error?.name === "NotFoundError" || error?.name === "AbortError") {
      await refreshPico("Pico USB serial selection cancelled.");
    } else {
      await refreshPico(`Failed: ${error.message}`);
    }
  } finally {
    $("li-pico-refresh").disabled = false;
  }
}

async function picoProvisionNetworkAction() {
  const netConfig = {
    wifiMode: $("li-pico-wifi-mode").value,
    ssid: $("li-pico-ssid").value.trim(),
    password: $("li-pico-password").value,
    ble: $("li-pico-ble").checked,
  };
  setPicoButtonsDisabled(true);
  $("li-pico-net-result").hidden = true;
  $("li-pico-status").textContent = "Configuring Pico W Wi-Fi & BLE over USB...";
  try {
    if (backendMode) {
      const result = await picoRequest("network", netConfig);
      renderPicoNetworkResult(result.status);
      await refreshPico(`Saved wireless config on ${result.port} (${result.identity}).`);
    } else {
      await releaseBrowserPicoIfConnected();
      const result = await provisionPicoNetworkBrowser(netConfig, {
        onProgress: (msg) => { $("li-pico-status").textContent = msg; },
      });
      renderPicoNetworkResult(result.status);
      await refreshPico(`Saved wireless config (${result.identity}).`);
    }
  } catch (error) {
    if (error?.name === "NotFoundError" || error?.name === "AbortError") {
      await refreshPico("Pico USB serial selection cancelled.");
    } else {
      await refreshPico(`Wireless setup failed: ${error.message}`);
    }
  } finally {
    $("li-pico-refresh").disabled = false;
  }
}

$("li-pico-wifi-mode").addEventListener("change", syncPicoWifiInputs);
syncPicoWifiInputs();
$("li-pico-panel").addEventListener("toggle", () => { if ($("li-pico-panel").open) refreshPico(); });
$("li-pico-refresh").addEventListener("click", () => refreshPico());
$("li-pico-micropython-flash").addEventListener("click", () => picoFlashMicroPythonAction());
$("li-pico-install").addEventListener("click", () => picoInstallFirmwareAction());
$("li-pico-provision").addEventListener("click", () => picoProvisionNetworkAction());

const DEMO_SAMPLE_NAME = "Simulated 2-Hotspot PCB (Demo)";
let demoSnapshot = null;

export async function setDemoMode(enabled) {
  if (enabled) {
    await initialStateReady.catch(() => {});
    const hadRealMaps = !isSimulatedLockInState(state) && Boolean(maps?.cold);
    demoSnapshot = {
      transport: $("transport").value,
      source: $("li-source").value,
      voltage: $("li-voltage").value,
      current: $("li-current").value,
      frequency: $("li-frequency").value,
      cycles: $("li-cycles").value,
      cooldown: $("li-cooldown").value,
      infinite: $("li-infinite").checked,
      quality: $("quality")?.value,
      sample: $("li-sample").value,
      preDemoMaps: hadRealMaps ? { ...maps } : null,
      preDemoState: hadRealMaps ? structuredClone(state) : null,
      preDemoRestoredDirectory: restoredDirectory,
    };
    document.body.dataset.demo = "true";
    $("demo-toggle").setAttribute("aria-pressed", "true");
    $("demo-toggle").textContent = "Exit Demo Mode";
    $("demo-banner").hidden = false;
    $("li-source").value = "virtual";
    applySource();
    $("li-voltage").value = "3.3";
    $("li-current").value = "20";
    $("li-frequency").value = "0.5";
    $("li-cycles").value = "10";
    $("li-cooldown").value = "2";
    $("li-infinite").checked = false;
    if ($("quality")) {
      $("quality").value = "fast";
      $("quality").dispatchEvent(new Event("change"));
    }
    if (!$("li-sample").value.trim()) $("li-sample").value = DEMO_SAMPLE_NAME;
    $("li-frequency").dispatchEvent(new Event("input"));
    $("li-cooldown").dispatchEvent(new Event("input"));
    pinnedPixel = null;
    hoverPixel = null;
    for (const panel of panels) { panel.cache = {}; panel.manual = false; }
    maps = { cold: buildPcbColdScene() };
    previewFrame = maps.cold;
    revision = -1;
    render();
    await startDemoCamera();
    await action("connect");
    return;
  }

  const active = ["connecting", "awaiting-current", "electrical", "cooling", "cold", "starting", "running", "postcalibration"].includes(state.state);
  if (active) {
    await activeTransport().command("cancel", settings()).catch(() => {});
  }
  if (!backendMode || isWirelessLinkSelected()) {
    const nextState = await activeTransport().command("disconnect", {}).catch(() => null);
    if (nextState) await applyState(nextState);
  }
  delete document.body.dataset.demo;
  $("demo-toggle").setAttribute("aria-pressed", "false");
  $("demo-toggle").textContent = "Demo Mode";
  $("demo-banner").hidden = true;
  await stopDemoCamera(demoSnapshot?.transport || null);
  pinnedPixel = null;
  hoverPixel = null;
  for (const panel of panels) { panel.cache = {}; panel.manual = false; }
  if (demoSnapshot) {
    $("li-source").value = demoSnapshot.source === "virtual" ? "k2401" : demoSnapshot.source;
    applySource();
    $("li-voltage").value = demoSnapshot.voltage;
    $("li-current").value = demoSnapshot.current;
    $("li-frequency").value = demoSnapshot.frequency;
    $("li-cycles").value = demoSnapshot.cycles;
    $("li-cooldown").value = demoSnapshot.cooldown;
    $("li-infinite").checked = Boolean(demoSnapshot.infinite);
    if ($("quality") && demoSnapshot.quality) {
      $("quality").value = demoSnapshot.quality;
      $("quality").dispatchEvent(new Event("change"));
    }
    if ($("li-sample").value === DEMO_SAMPLE_NAME) $("li-sample").value = demoSnapshot.sample || "";
    $("li-frequency").dispatchEvent(new Event("input"));
    $("li-cooldown").dispatchEvent(new Event("input"));
    maps = demoSnapshot.preDemoMaps || {};
    previewFrame = maps.cold || null;
    if (demoSnapshot.preDemoState?.saved) {
      state = demoSnapshot.preDemoState;
      restoredDirectory = demoSnapshot.preDemoRestoredDirectory;
      updateWorkflowStepper(state);
    }
    revision = -1;
    demoSnapshot = null;
  } else {
    maps = {};
    previewFrame = null;
    revision = -1;
  }
  render();
  controls();
}