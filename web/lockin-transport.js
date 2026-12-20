// Unified transport layer for Firefly lock-in thermography:
// 1. HttpSseLockInTransport — talks to local hardware bridge (/api/lockin/* + SSE /api/lockin/events)
// 2. BrowserWorkerLockInTransport — runs 100% in-browser via Web Worker (lockin-worker.js),
//    WebSerial excitation drivers (web/drivers/*), and static/local .f32.gz maps.

import { WIDTH, HEIGHT } from "./decoder.js";
import { decodeF32Gz } from "./f32-maps.js";
import { MAP_NAMES, FILE_MAP_NAMES, summarizeMaps, timingQuality } from "./lockin-math.js";
import { connectWebSerialSource } from "./drivers/index.js";
import { sleep } from "./drivers/serial-line.js";
import { exportCycleWebm } from "./phase-cycle.js";

const PIXELS = WIDTH * HEIGHT;
const EVAL_STORAGE_PREFIX = "firefly.eval.";

export function mapsFromF32Stack(decoded) {
  const { channels, height, width, data } = decoded;
  if (width !== WIDTH || height !== HEIGHT) {
    throw new Error(`Expected ${WIDTH}x${HEIGHT} maps, got ${width}x${height}.`);
  }
  const plane = (c) => data.slice(c * PIXELS, (c + 1) * PIXELS);
  if (channels === MAP_NAMES.length) {
    return Object.fromEntries(MAP_NAMES.map((name, idx) => [name, plane(idx)]));
  }
  if (channels === FILE_MAP_NAMES.length) {
    const out = { delta: new Float32Array(PIXELS) };
    FILE_MAP_NAMES.forEach((name, idx) => { out[name] = plane(idx); });
    return out;
  }
  if (channels === 1) {
    const cold = plane(0);
    const zero = () => new Float32Array(PIXELS);
    const nan = Float32Array.from({ length: PIXELS }, () => NaN);
    return {
      cold,
      delta: zero(),
      amplitude: zero(),
      phase: nan,
      inphase: zero(),
      quadrature: zero(),
      noise: zero(),
      snr: zero(),
      drift: zero(),
    };
  }
  throw new Error(`Unsupported .f32.gz channel count (${channels}); expected 1, 8, or 9 planes.`);
}

export class HttpSseLockInTransport {
  constructor() {
    this.mode = "backend";
    this.listeners = new Set();
    this.eventSource = null;
    this.heartbeatTimer = null;
    this.localOverrideMaps = null;
    this.localOverrideRevision = null;
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      this._onPageHide = () => this.dispose();
      window.addEventListener("pagehide", this._onPageHide);
      window.addEventListener("beforeunload", this._onPageHide);
    }
  }

  _openEventSource() {
    if (this.eventSource || !this.listeners.size || typeof EventSource !== "function") return;
    try {
      const handleSseEvent = (event) => {
        try {
          const nextState = JSON.parse(event.data);
          if (this.localOverrideRevision !== null && nextState.revision !== this.localOverrideRevision) {
            this.localOverrideMaps = null;
            this.localOverrideRevision = null;
          }
          this._emit(nextState);
        } catch { /* ignore malformed event */ }
      };
      this.eventSource = new EventSource("/api/lockin/events");
      this.eventSource.addEventListener("status", handleSseEvent);
      this.eventSource.addEventListener("message", handleSseEvent);
    } catch {
      this.eventSource = null;
    }
  }

  subscribe(listener) {
    this.listeners.add(listener);
    if (!this.eventSource && typeof EventSource === "function") {
      if (typeof document !== "undefined" && document.readyState !== "complete" && typeof window !== "undefined") {
        window.addEventListener("load", () => this._openEventSource(), { once: true });
      } else {
        this._openEventSource();
      }
    }
    if (!this.heartbeatTimer) {
      // Keep the local bridge's 8 s excitation safety watchdog alive and recover if SSE drops.
      this.heartbeatTimer = setInterval(() => {
        this.heartbeat().catch((err) => this._emitError(err));
      }, 2000);
    }
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) this.dispose();
    };
  }

  dispose() {
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  _emit(state) {
    for (const fn of this.listeners) fn(state, null);
  }

  _emitError(error) {
    for (const fn of this.listeners) fn(null, error);
  }

  async _request(path, data) {
    const response = await fetch(`/api/lockin/${path}`, data === undefined
      ? {}
      : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });
    if (!response.ok) {
      let detail = `Request failed (${response.status}).`;
      try { detail = (await response.json()).error || detail; } catch { /* ignore */ }
      throw new Error(detail);
    }
    return response;
  }

  async heartbeat() {
    const state = await (await this._request("heartbeat", {})).json();
    if (this.localOverrideMaps && this.localOverrideRevision === state.revision) {
      return state;
    }
    this._emit(state);
    return state;
  }

  async listMeasurements() {
    return await (await this._request("measurements")).json();
  }

  async loadMeasurement(id) {
    this.localOverrideMaps = null;
    this.localOverrideRevision = null;
    const state = await (await this._request("load", { id })).json();
    this._emit(state);
    return state;
  }

  async saveEvaluation(payload) {
    const state = await (await this._request("save", payload)).json();
    this._emit(state);
    return state;
  }

  async command(path, payload) {
    this.localOverrideMaps = null;
    this.localOverrideRevision = null;
    const state = await (await this._request(path, payload)).json();
    this._emit(state);
    return state;
  }

  async checkSource(payload) {
    return await (await this._request("check-source", payload)).json();
  }

  async getMaps(excludedPixelIndices = []) {
    if (this.localOverrideMaps) return this.localOverrideMaps;
    const buffer = await (await this._request("maps")).arrayBuffer();
    if (buffer.byteLength !== MAP_NAMES.length * PIXELS * 4) {
      throw new Error("Incomplete lock-in map response.");
    }
    const view = new DataView(buffer);
    const out = Object.fromEntries(MAP_NAMES.map((name, plane) => [
      name,
      Float32Array.from({ length: PIXELS }, (_, i) => view.getFloat32((plane * PIXELS + i) * 4, true)),
    ]));
    for (const index of excludedPixelIndices) {
      for (const name of MAP_NAMES) if (name !== "cold") out[name][index] = NaN;
    }
    return out;
  }

  async loadLocalF32File(file, currentState = {}) {
    const buffer = await file.arrayBuffer();
    const decoded = await decodeF32Gz(buffer);
    const loadedMaps = mapsFromF32Stack(decoded);
    const summary = summarizeMaps(loadedMaps, []);
    const nextRevision = (currentState.revision ?? 0) + 1000;
    this.localOverrideMaps = loadedMaps;
    this.localOverrideRevision = nextRevision;
    const synthetic = {
      ...currentState,
      state: "saved",
      saved: true,
      output: "OFF",
      runDirectory: file.name,
      coldReady: true,
      samples: currentState.samples || 1,
      revision: nextRevision,
      excludedPixelIndices: [],
      settings: currentState.settings || {
        source: "k2401", current: 0.02, voltage: 3, frequency: 0.5, cycles: 30, cooldown: 5,
      },
      evaluation: { label: file.name, view: {} },
      ...summary,
    };
    this._emit(synthetic);
    return synthetic;
  }

  async cycleVideo(rotation) {
    const response = await this._request("cycle-video", { rotation });
    return { blob: await response.blob(), filename: "phase-cycle.mp4" };
  }
}

export class BrowserWorkerLockInTransport {
  constructor(sourceCatalog = {}) {
    this.mode = "browser";
    this.sourceCatalog = sourceCatalog;
    this.listeners = new Set();
    this.worker = null;
    this.workerPending = new Map();
    this.workerReqId = 0;
    this.device = null;
    this.examplesIndex = null;
    this.localEntries = new Map();
    this.maps = {};
    this.runAbort = null;
    this.continueResolver = null;
    this.frameListener = null;
    this.latestThermalFrame = null;
    this.state = {
      state: "idle",
      connected: false,
      source: "dps150",
      sourceName: "",
      port: null,
      identity: null,
      output: "OFF",
      coldReady: false,
      coldFrames: 0,
      coldNoise: null,
      coldDrift: null,
      coldIntegrationSeconds: 0,
      coldCalibrated: false,
      samples: 0,
      elapsed: 0,
      cyclesDone: 0,
      progress: 0,
      checkProgress: 0,
      stopRequested: false,
      stopAt: null,
      saved: false,
      runDirectory: null,
      revision: 0,
      trace: [],
      hotspots: [],
      excludedPixelIndices: [],
      validPixelPercent: 100,
      error: null,
    };
    this._autoloadPromise = null;
    this._autoloadAborted = false;
  }

  _ensureWorker() {
    if (this.worker) return this.worker;
    this.worker = new Worker(new URL("./lockin-worker.js", import.meta.url), { type: "module" });
    this.worker.addEventListener("message", (event) => {
      const { id, ok, result, error } = event.data || {};
      const entry = this.workerPending.get(id);
      if (!entry) return;
      this.workerPending.delete(id);
      if (ok) entry.resolve(result);
      else entry.reject(new Error(error || "Worker error"));
    });
    return this.worker;
  }

  _callWorker(type, payload = {}, transfer = []) {
    const worker = this._ensureWorker();
    const id = ++this.workerReqId;
    return new Promise((resolve, reject) => {
      this.workerPending.set(id, { resolve, reject });
      worker.postMessage({ id, type, payload }, transfer);
    });
  }

  subscribe(listener) {
    this.listeners.add(listener);
    if (!this.frameListener && typeof window !== "undefined") {
      this.frameListener = (event) => {
        this.latestThermalFrame = event.detail;
      };
      window.addEventListener("thermal-frame", this.frameListener);
    }
    if (!this._autoloadPromise) {
      this._autoloadPromise = this._autoloadDefaultExample().catch(() => {
        this._emit();
      });
    } else {
      this._emit();
    }
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispose() {
    this._cancelActiveRun();
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    if (this.frameListener && typeof window !== "undefined") {
      window.removeEventListener("thermal-frame", this.frameListener);
      this.frameListener = null;
    }
    if (this.device) {
      this.device.close().catch(() => {});
      this.device = null;
    }
  }

  _emit() {
    const snapshot = { ...this.state };
    for (const fn of this.listeners) fn(snapshot, null);
    return snapshot;
  }

  async heartbeat() {
    if (this._autoloadPromise) await this._autoloadPromise;
    return this._emit();
  }

  async _fetchExamplesIndex() {
    if (this.examplesIndex) return this.examplesIndex;
    for (const prefix of ["examples", "../examples"]) {
      try {
        const res = await fetch(`${prefix}/index.json`, { cache: "no-store" });
        if (res.ok) {
          const body = await res.json();
          if (Array.isArray(body?.examples)) {
            this.examplesIndex = { prefix, examples: body.examples };
            return this.examplesIndex;
          }
        }
      } catch { /* try next prefix */ }
    }
    this.examplesIndex = { prefix: "examples", examples: [] };
    return this.examplesIndex;
  }

  async _autoloadDefaultExample() {
    const { examples } = await this._fetchExamplesIndex();
    const def = examples.find((e) => e.default) || examples[0];
    if (def && !this._autoloadAborted && this.state.state === "idle" && !this.state.runDirectory && !this.state.connected) {
      await this.loadMeasurement(def.id, { onlyIfIdle: true });
    } else {
      this._emit();
    }
  }

  _storedEvaluation(id) {
    try {
      const raw = localStorage.getItem(`${EVAL_STORAGE_PREFIX}${id}`);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  async listMeasurements() {
    const { examples } = await this._fetchExamplesIndex();
    const list = examples.map((entry) => {
      const savedEval = this._storedEvaluation(entry.id);
      return {
        id: entry.id,
        label: savedEval?.label || entry.label,
        default: !!entry.default,
      };
    });
    for (const [id, entry] of this.localEntries.entries()) {
      if (!list.some((item) => item.id === id)) {
        const savedEval = this._storedEvaluation(id);
        list.unshift({ id, label: savedEval?.label || entry.label, default: false });
      }
    }
    return list;
  }

  async loadMeasurement(id, { onlyIfIdle = false } = {}) {
    if (!onlyIfIdle) this._autoloadAborted = true;
    if (this.localEntries.has(id)) {
      if (onlyIfIdle && (this._autoloadAborted || this.state.state !== "idle" || this.state.connected)) {
        return this._emit();
      }
      const item = this.localEntries.get(id);
      this.maps = item.maps;
      const savedEval = this._storedEvaluation(id) || item.evaluation;
      Object.assign(this.state, item.stateSnapshot, {
        state: "saved",
        saved: true,
        output: "OFF",
        runDirectory: id,
        evaluation: savedEval,
        revision: this.state.revision + 1,
        error: null,
      });
      return this._emit();
    }

    const { prefix, examples } = await this._fetchExamplesIndex();
    const found = examples.find((e) => e.id === id);
    if (!found) throw new Error(`Measurement ${id} not found.`);
    const [metaRes, mapRes] = await Promise.all([
      fetch(`${prefix}/${found.slug}/example.json`),
      fetch(`${prefix}/${found.slug}/maps.f32.gz`),
    ]);
    if (!metaRes.ok || !mapRes.ok) {
      throw new Error(`Cannot fetch bundled example ${found.slug}.`);
    }
    const metadata = await metaRes.json();
    const decoded = await decodeF32Gz(await mapRes.arrayBuffer());
    if (onlyIfIdle && (this._autoloadAborted || this.state.state !== "idle" || this.state.connected)) {
      return this._emit();
    }
    const loadedMaps = mapsFromF32Stack(decoded);
    const excluded = metadata.excludedPixelIndices || [];
    for (const idx of excluded) {
      for (const name of MAP_NAMES) if (name !== "cold") loadedMaps[name][idx] = NaN;
    }
    this.maps = loadedMaps;
    const summaryStats = summarizeMaps(loadedMaps, excluded);
    const storedEval = this._storedEvaluation(id);
    const evaluation = {
      label: storedEval?.label || metadata.label,
      view: storedEval?.view || metadata.evaluation?.view || {},
    };
    Object.assign(this.state, {
      state: "saved",
      saved: true,
      output: "OFF",
      runDirectory: metadata.id,
      coldReady: true,
      coldFrames: 0,
      samples: metadata.summary?.samples || 0,
      elapsed: metadata.summary?.elapsed || 0,
      cyclesDone: (metadata.summary?.elapsed || 0) * (metadata.summary?.settings?.frequency || 0.5),
      progress: 1,
      settings: metadata.summary?.settings || {},
      simulated: Boolean(metadata.summary?.simulated || metadata.summary?.settings?.source === "virtual"),
      evaluation,
      excludedPixelIndices: excluded,
      trace: [],
      revision: this.state.revision + 1,
      error: null,
      ...summaryStats,
    });
    return this._emit();
  }

  async loadLocalF32File(file) {
    const decoded = await decodeF32Gz(await file.arrayBuffer());
    const loadedMaps = mapsFromF32Stack(decoded);
    const summaryStats = summarizeMaps(loadedMaps, []);
    const id = file.name.replace(/\.f32\.gz$/i, "") || file.name;
    const evaluation = this._storedEvaluation(id) || { label: file.name, view: {} };
    const settings = this.state.settings || {
      source: this.state.source || "dps150",
      current: 0.1,
      voltage: 1.0,
      frequency: 0.5,
      cycles: 30,
      cooldown: 5,
    };
    this.maps = loadedMaps;
    const snapshot = {
      state: "saved",
      saved: true,
      output: "OFF",
      runDirectory: id,
      coldReady: true,
      samples: 1,
      elapsed: 0,
      cyclesDone: 0,
      progress: 1,
      settings,
      simulated: false,
      evaluation,
      excludedPixelIndices: [],
      trace: [],
      ...summaryStats,
    };
    this.localEntries.set(id, { label: evaluation.label, maps: loadedMaps, evaluation, stateSnapshot: snapshot });
    Object.assign(this.state, snapshot, { revision: this.state.revision + 1, error: null });
    return this._emit();
  }

  async saveEvaluation({ label, view }) {
    const id = this.state.runDirectory || `browser-${Date.now()}`;
    const evaluation = { label: label || id, view: view || {} };
    try {
      localStorage.setItem(`${EVAL_STORAGE_PREFIX}${id}`, JSON.stringify(evaluation));
    } catch (error) {
      throw new Error(`Cannot store evaluation in browser storage: ${error.message}`);
    }
    this.state.evaluation = evaluation;
    this.state.runDirectory = id;
    if (this.state.state === "complete") this.state.state = "saved";
    this.state.saved = true;
    if (this.localEntries.has(id)) {
      this.localEntries.get(id).evaluation = evaluation;
      this.localEntries.get(id).label = evaluation.label;
    } else if (this.maps.cold) {
      this.localEntries.set(id, {
        label: evaluation.label,
        maps: this.maps,
        evaluation,
        stateSnapshot: { ...this.state },
      });
    }
    return this._emit();
  }

  async getMaps() {
    return this.maps;
  }

  _cancelActiveRun() {
    if (this.runAbort) {
      this.runAbort.abort();
      this.runAbort = null;
    }
    if (this.continueResolver) {
      this.continueResolver(false);
      this.continueResolver = null;
    }
  }

  async command(path, payload = {}) {
    this._autoloadAborted = true;
    this.state.error = null;
    if (path === "connect") return await this._connectSource(payload);
    if (path === "electrical") return await this._runElectrical(payload);
    if (path === "cold") return await this._runCold(payload);
    if (path === "start") return await this._startLockIn(payload);
    if (path === "workflow") return await this._startWorkflow(payload);
    if (path === "continue") {
      if (this.continueResolver && payload.token && payload.token === this.state.continueToken) {
        const resolve = this.continueResolver;
        this.continueResolver = null;
        this.state.continueToken = null;
        resolve(true);
      }
      return this._emit();
    }
    if (path === "finish") {
      if (["starting", "running"].includes(this.state.state) && !this.state.stopRequested) {
        const freq = this.state.settings?.frequency || 0.5;
        const nextCycle = Math.max(1, Math.ceil((this.state.elapsed || 0.01) * freq));
        this.state.stopRequested = true;
        this.state.stopAt = nextCycle / freq;
      }
      return this._emit();
    }
    if (path === "cancel") {
      this._cancelActiveRun();
      if (this.device) {
        try { await this.device.setVoltage(0); } catch { /* ignore */ }
        try { await this.device.output(false); } catch { /* ignore */ }
        try { await this.device.releaseLocal?.(); } catch { /* ignore */ }
      }
      Object.assign(this.state, {
        state: "cancelled",
        output: "OFF",
        excitationVoltage: 0,
        stopRequested: false,
        continueToken: null,
        workflow: false,
      });
      return this._emit();
    }
    if (path === "disconnect") {
      this._cancelActiveRun();
      if (this.device) {
        await this.device.close().catch(() => {});
        this.device = null;
      }
      Object.assign(this.state, {
        state: "idle",
        connected: false,
        source: null,
        sourceName: null,
        port: null,
        identity: null,
        simulated: false,
        output: "OFF",
        excitationVoltage: 0,
        stopRequested: false,
        continueToken: null,
        workflow: false,
      });
      return this._emit();
    }
    throw new Error(`Unsupported browser lock-in action: ${path}`);
  }

  async _connectSource(settings) {
    const sourceKey = settings.source || "dps150";
    if (this.device) {
      await this.device.close().catch(() => {});
      this.device = null;
    }
    Object.assign(this.state, { state: "connecting", connected: false, error: null });
    this._emit();
    try {
      let portOption = null;
      if (settings.transportMode) {
        portOption = {
          transportMode: settings.transportMode,
          wsUrl: settings.wsUrl || "",
        };
      } else if (settings.wsUrl) {
        portOption = { wsUrl: settings.wsUrl };
      }
      const dev = await connectWebSerialSource(sourceKey, portOption);
      await dev.output(false).catch(() => {});
      if (!this.state.workflow) {
        await dev.releaseLocal?.().catch(() => {});
      }
      this.device = dev;
      const profile = this.sourceCatalog[sourceKey] || {};
      const nowSimulated = Boolean(dev.simulated || sourceKey === "virtual");
      if (Boolean(this.state.simulated) !== nowSimulated || (nowSimulated && this.state.saved)) {
        this.cold = null;
        this.coldNoise = null;
        this.maps = {};
        this.directory = null;
        Object.assign(this.state, {
          coldReady: false,
          samples: 0,
          progress: 0,
          elapsed: 0,
          cyclesDone: 0,
          electrical: null,
          electricalTrace: [],
          trace: [],
          revision: (this.state.revision || 0) + 1,
        });
        for (const key of ["runDirectory", "evaluation", "peakAmplitude", "peakPhase", "peakXY"]) {
          delete this.state[key];
        }
      }
      Object.assign(this.state, {
        state: "ready",
        connected: true,
        source: sourceKey,
        sourceName: profile.tag || sourceKey.toUpperCase(),
        port: dev.port,
        identity: dev.identity,
        simulated: nowSimulated,
        output: "OFF",
        saved: false,
      });
      return this._emit();
    } catch (error) {
      Object.assign(this.state, { state: "error", connected: false, error: error.message });
      this._emit();
      throw error;
    }
  }

  async _runElectrical(settings) {
    if (!this.device) throw new Error("Connect an excitation source first.");
    const mode = settings.checkMode === "curve" ? "curve" : "spot";
    const targetV = Number(settings.voltage);
    const limitA = Number(settings.current);
    Object.assign(this.state, {
      state: "electrical",
      saved: false,
      checkProgress: 0,
      electricalTrace: [],
      error: null,
    });
    this._emit();

    const trace = [];
    let finalV = 0;
    let finalI = 0;
    try {
      await this.device.configure(limitA, targetV);
      await this.device.output(true);
      this.state.output = "ON";
      this._emit();
      if (mode === "curve") {
        const steps = 10;
        for (let step = 1; step <= steps; step++) {
          const v = (targetV * step) / steps;
          await this.device.setVoltage(v);
          await sleep(120);
          const [mv, mi] = await this.device.measure();
          finalV = mv;
          finalI = mi;
          trace.push({ step, setpoint: v, voltage: mv, current: mi });
          this.state.electricalTrace = [...trace];
          this.state.checkProgress = step / steps;
          this._emit();
        }
      } else {
        await this.device.setVoltage(targetV);
        await sleep(300);
        [finalV, finalI] = await this.device.measure();
        trace.push({ step: 1, setpoint: targetV, voltage: finalV, current: finalI });
        this.state.electricalTrace = [...trace];
        this.state.checkProgress = 1;
      }
    } finally {
      try { await this.device.setVoltage(0); } catch { /* ignore */ }
      try { await this.device.output(false); } catch { /* ignore */ }
      if (!this.state.workflow) {
        try { await this.device.releaseLocal?.(); } catch { /* ignore */ }
      }
      this.state.output = "OFF";
    }

    const compliance = Math.abs(finalV) < Math.abs(targetV) * 0.95 && Math.abs(finalI) >= limitA * 0.92;
    const resistanceOhms = Math.abs(finalI) > 1e-6 ? Math.abs(finalV / finalI) : null;
    this.state.electrical = {
      timestamp: new Date().toLocaleTimeString(),
      voltage: finalV,
      current: finalI,
      targetVoltage: targetV,
      currentLimit: limitA,
      powerMilliwatts: Math.abs(finalV * finalI) * 1000,
      resistanceOhms,
      resistanceNote: "Two-wire operating-point V/I over WebSerial.",
      compliance,
      trace,
    };
    this.state.measuredVoltage = finalV;
    this.state.measuredCurrent = finalI;
    this.state.measuredPower = Math.abs(finalV * finalI);
    this.state.compliance = compliance;
    this.state.coldReady = false;
    this.state.state = "ready";
    return this._emit();
  }

  async _runCold(settings) {
    if (!this.device) throw new Error("Connect an excitation source first.");
    const abort = new AbortController();
    this.runAbort = abort;
    try {
      await this.device.setVoltage(0).catch(() => {});
      await this.device.output(false);
      this.state.output = "OFF";
      this.state.saved = false;
      const cooldown = Math.max(0, Number(settings.cooldown) || 0);
      if (cooldown > 0) {
        this.state.state = "cooling";
        this.state.progress = 0;
        this._emit();
        const t0 = performance.now();
        while ((performance.now() - t0) / 1000 < cooldown) {
          if (abort.signal.aborted) return this.state;
          this.state.progress = Math.min(1, (performance.now() - t0) / (cooldown * 1000));
          this._emit();
          await sleep(200);
        }
      }

      const durationSec = settings.quality === "lowNoise" ? 4.0 : 1.0;
      this.state.state = "cold";
      this.state.progress = 0;
      this._emit();
      await this._callWorker("beginCold");

      const startAt = performance.now();
      let count = 0;
      const onFrame = (event) => {
        const copy = new Float32Array(event.detail);
        const tSec = (performance.now() - startAt) / 1000;
        count++;
        this._callWorker("coldFrame", { frameBuffer: copy.buffer, tSec }, [copy.buffer]).catch(() => {});
      };
      window.addEventListener("thermal-frame", onFrame);
      try {
        while ((performance.now() - startAt) / 1000 < durationSec) {
          if (abort.signal.aborted) return this.state;
          this.state.progress = Math.min(1, (performance.now() - startAt) / (durationSec * 1000));
          this._emit();
          await sleep(100);
        }
      } finally {
        window.removeEventListener("thermal-frame", onFrame);
      }

      if (count < 2) {
        throw new Error(`Only ${count} camera frames arrived during cold reference capture. Connect the USB thermal camera first.`);
      }

      const coldRes = await this._callWorker("finalizeCold");
      const cold = new Float32Array(coldRes.coldBuffer);
      const noise = new Float32Array(coldRes.noiseBuffer);
      const zero = () => new Float32Array(PIXELS);
      this.maps = {
        cold,
        delta: zero(),
        amplitude: zero(),
        phase: Float32Array.from({ length: PIXELS }, () => NaN),
        inphase: zero(),
        quadrature: zero(),
        noise,
        snr: zero(),
        drift: zero(),
      };
      Object.assign(this.state, {
        state: "ready",
        coldReady: true,
        coldFrames: coldRes.frames,
        coldNoise: coldRes.coldNoise,
        coldDrift: coldRes.coldDrift,
        coldIntegrationSeconds: coldRes.duration,
        coldCalibrated: true,
        quality: settings.quality,
        samples: 0,
        revision: this.state.revision + 1,
      });
      return this._emit();
    } finally {
      if (this.runAbort === abort) this.runAbort = null;
      if (!this.state.workflow) {
        await this.device?.releaseLocal?.().catch(() => {});
      }
    }
  }

  async _startLockIn(settings) {
    if (!this.device) throw new Error("Connect an excitation source first.");
    if (!this.state.coldReady || !this.maps.cold) throw new Error("Capture a cold reference before starting lock-in integration.");
    const frequency = Number(settings.frequency) || 0.5;
    const totalCycles = Number(settings.cycles) || 30;
    const infinite = !!settings.infinite;
    const targetDuration = infinite ? Infinity : totalCycles / frequency;
    const targetV = Number(settings.voltage);
    const limitA = Number(settings.current);

    await this.device.configure(limitA, targetV);
    const coldCopy = new Float32Array(this.maps.cold);
    await this._callWorker("startRun", {
      frequency,
      coldBuffer: coldCopy.buffer,
      excludedPixelIndices: [],
    }, [coldCopy.buffer]);

    const runId = `browser-lockin-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    Object.assign(this.state, {
      state: "starting",
      saved: false,
      settings: { ...settings },
      simulated: Boolean(this.device?.simulated || settings.source === "virtual"),
      samples: 0,
      elapsed: 0,
      cyclesDone: 0,
      progress: 0,
      stopRequested: false,
      stopAt: null,
      runDirectory: null,
      maxEdgeJitter: 0,
      gaps: 0,
      trace: [],
    });
    this._emit();

    const abort = new AbortController();
    this.runAbort = abort;
    // Run asynchronously so command("start") returns promptly, matching the backend contract.
    this._executeLockInLoop({ abort, settings, frequency, targetDuration, targetV, runId }).catch((error) => {
      Object.assign(this.state, { state: "error", output: "OFF", error: error.message });
      this._emit();
    });
    return this._emit();
  }

  async _executeLockInLoop({ abort, settings, frequency, targetDuration, targetV, runId }) {
    const halfPeriod = 0.5 / frequency;
    let maxJitter = 0;
    let gaps = 0;
    let lastFrameAt = null;
    let startAt = 0;
    let currentHigh = false;

    const onFrame = (event) => {
      if (!startAt || abort.signal.aborted) return;
      const now = performance.now();
      if (lastFrameAt !== null && now - lastFrameAt > 200) gaps++;
      lastFrameAt = now;
      const tSec = (now - startAt) / 1000;
      const copy = new Float32Array(event.detail);
      this._callWorker("runFrame", {
        frameBuffer: copy.buffer,
        tSec,
        excitationV: currentHigh ? targetV : 0,
      }, [copy.buffer]).catch(() => {});
    };

    try {
      await this.device.output(true);
      this.state.output = "ON";
      startAt = performance.now();
      this.state.state = "running";
      window.addEventListener("thermal-frame", onFrame);

      let edgeIndex = 0;
      let lastEvalAt = 0;
      let lastMeasScheduledAt = -Infinity;
      let pendingMeasDueAt = null;
      const edges = [];

      while (!abort.signal.aborted) {
        const elapsed = (performance.now() - startAt) / 1000;
        const effectiveEnd = this.state.stopRequested && this.state.stopAt ? Math.min(targetDuration, this.state.stopAt) : targetDuration;
        if (elapsed >= effectiveEnd) break;

        const desiredHigh = Math.floor(elapsed / halfPeriod) % 2 === 0;
        if (edgeIndex === 0 || desiredHigh !== currentHigh) {
          const expectedEdge = edgeIndex * halfPeriod;
          const nextV = desiredHigh ? targetV : 0;
          const [, span] = await this.device.setVoltage(nextV);
          const actualEdge = (performance.now() - startAt) / 1000;
          const edgeJitter = edgeIndex > 0 ? actualEdge - expectedEdge : 0;
          edges.push({ bracket: Number(span) || 0, jitter: edgeJitter });
          if (edgeIndex > 0) {
            maxJitter = Math.max(maxJitter, Math.abs(edgeJitter), (Number(span) || 0) * 0.5);
          }
          currentHigh = desiredHigh;
          this.state.excitationVoltage = nextV;
          if (!desiredHigh) {
            pendingMeasDueAt = null;
          } else if (actualEdge - lastMeasScheduledAt >= 0.99) {
            lastMeasScheduledAt = actualEdge;
            pendingMeasDueAt = actualEdge + Math.min(0.35, halfPeriod * 0.5);
          }
          edgeIndex++;
        }

        const nextEdgeElapsed = edgeIndex * halfPeriod;
        if (currentHigh && pendingMeasDueAt !== null && elapsed >= pendingMeasDueAt && elapsed < nextEdgeElapsed - 0.02) {
          pendingMeasDueAt = null;
          try {
            const [mv, mi] = await this.device.measure();
            this.state.measuredVoltage = mv;
            this.state.measuredCurrent = mi;
            this.state.measuredPower = Math.abs(mv * mi);
            this.state.compliance = Math.abs(mv) < Math.abs(targetV) * 0.95 && Math.abs(mi) >= settings.current * 0.92;
          } catch { /* keep modulating if one telemetry read times out */ }
        }

        this.state.elapsed = elapsed;
        this.state.cyclesDone = elapsed * frequency;
        this.state.progress = Number.isFinite(effectiveEnd) ? Math.min(1, elapsed / effectiveEnd) : 0;
        this.state.maxEdgeJitter = maxJitter;
        this.state.gaps = gaps;
        this.state.timingQuality = timingQuality(frequency, edges);

        if (elapsed - lastEvalAt >= 1.2) {
          lastEvalAt = elapsed;
          await this._pullWorkerEvaluation();
        } else {
          this._emit();
        }
        await sleep(Math.min(40, Math.max(10, halfPeriod * 250)));
      }

      await this.device.setVoltage(0).catch(() => {});
      await this.device.output(false).catch(() => {});
      this.state.output = "OFF";
      this.state.excitationVoltage = 0;

      if (!abort.signal.aborted) {
        const finalElapsed = (performance.now() - startAt) / 1000;
        this.state.elapsed = finalElapsed;
        this.state.cyclesDone = finalElapsed * frequency;
        this.state.progress = 1;
        await this._pullWorkerEvaluation();
        this.state.state = "complete";
        this.state.runDirectory = runId;
        this.state.workflow = false;
        this.localEntries.set(runId, {
          label: settings.sample ? `${settings.sample} (${frequency} Hz)` : runId,
          maps: this.maps,
          evaluation: { label: settings.sample || runId, view: {} },
          stateSnapshot: { ...this.state },
        });
        this._emit();
      }
    } finally {
      window.removeEventListener("thermal-frame", onFrame);
      await this.device?.setVoltage(0).catch(() => {});
      await this.device?.output(false).catch(() => {});
      await this.device?.releaseLocal?.().catch(() => {});
      this.state.output = "OFF";
      if (this.runAbort === abort) this.runAbort = null;
    }
  }

  async _pullWorkerEvaluation() {
    const evalRes = await this._callWorker("evaluate");
    if (!evalRes) return;
    const newMaps = {};
    for (const name of MAP_NAMES) {
      newMaps[name] = new Float32Array(evalRes.mapBuffers[name]);
    }
    this.maps = newMaps;
    Object.assign(this.state, {
      samples: evalRes.samples,
      trace: evalRes.trace,
      validPixelPercent: evalRes.validPixelPercent,
      revision: this.state.revision + 1,
      ...evalRes.summary,
    });
    this._emit();
  }

  async _startWorkflow(settings) {
    this._cancelActiveRun();
    Object.assign(this.state, {
      workflow: true,
      saved: false,
      settings: { ...settings },
      simulated: Boolean(this.device?.simulated || settings.source === "virtual"),
      elapsed: 0,
      cyclesDone: 0,
      samples: 0,
      progress: 0,
      continueToken: null,
    });
    if (!this.state.connected || this.state.source !== settings.source) {
      this.state.stage = "connect";
      try {
        await this._connectSource(settings);
      } catch (error) {
        this.state.workflow = false;
        await this.device?.releaseLocal?.().catch(() => {});
        throw error;
      }
    }
    const abort = new AbortController();
    this.runAbort = abort;
    // Run asynchronously so command("workflow") returns promptly, keeping Continue/Cancel/Abort enabled.
    this._executeWorkflowPipeline(settings, abort).catch((error) => {
      if (abort.signal.aborted) return;
      Object.assign(this.state, {
        state: "error",
        output: "OFF",
        workflow: false,
        continueToken: null,
        error: error.message,
      });
      this._emit();
    });
    return this._emit();
  }

  async _executeWorkflowPipeline(settings, abort) {
    try {
      if (abort.signal.aborted) return;
      this.state.stage = "electrical";
      await this._runElectrical(settings);
      if (abort.signal.aborted) return;
      if (Math.abs(this.state.measuredCurrent || 0) < 5e-4) {
        const token = `confirm-${Date.now()}`;
        this.state.state = "awaiting-current";
        this.state.continueToken = token;
        this._emit();
        const proceed = await new Promise((resolve) => { this.continueResolver = resolve; });
        if (!proceed || abort.signal.aborted) {
          this.state.workflow = false;
          this.state.continueToken = null;
          await this.device?.releaseLocal?.().catch(() => {});
          return;
        }
      }
      if (abort.signal.aborted) return;
      this.state.stage = "cold";
      await this._runCold(settings);
      if (abort.signal.aborted) return;
      this.state.stage = "lockin";
      await this._startLockIn(settings);
    } catch (error) {
      this.state.workflow = false;
      this.state.continueToken = null;
      await this.device?.releaseLocal?.().catch(() => {});
      throw error;
    } finally {
      if (this.runAbort === abort) this.runAbort = null;
    }
  }

  async checkSource(payload = {}) {
    const source = payload.source || "k2401";
    const profile = this.sourceCatalog?.[source];
    const sourceName = profile?.label || profile?.tag || source;
    if (source === "virtual") {
      return { ok: true, available: true, source, sourceName, message: "Simulated Virtual PCB Supply ready." };
    }
    if (profile && profile.webSerialSupported === false) {
      return {
        ok: false,
        available: false,
        source,
        sourceName,
        error: `${sourceName} uses USB-TMC (VISA) and requires the local hardware bridge.`,
      };
    }
    const mode = payload.transportMode || "usb";
    if (mode === "ws") {
      if (!payload.wsUrl) {
        return {
          ok: false,
          available: false,
          source,
          sourceName,
          error: "Enter an ESP32-S3 OTG or Pico W WebSocket URL (ws://...) to connect over Wi-Fi.",
        };
      }
      return { ok: true, available: true, source, sourceName, message: `${sourceName}: Wi-Fi link configured.` };
    }
    if (mode === "ble") {
      if (typeof navigator === "undefined" || !navigator.bluetooth) {
        return {
          ok: false,
          available: false,
          source,
          sourceName,
          error: `${sourceName} not available: Web Bluetooth is unsupported in this browser.`,
        };
      }
      return { ok: true, available: true, source, sourceName, message: `${sourceName}: Bluetooth LE ready.` };
    }
    if (typeof navigator === "undefined" || !navigator.serial) {
      return {
        ok: false,
        available: false,
        source,
        sourceName,
        error: `${sourceName} not available: WebSerial requires Chrome or Edge.`,
      };
    }
    if (this.state.connected && this.state.source === source) {
      return {
        ok: true,
        available: true,
        authorized: true,
        source,
        sourceName,
        port: this.state.port,
        identity: this.state.identity,
      };
    }
    try {
      const ports = await navigator.serial.getPorts();
      if (Array.isArray(profile?.usbFilters) && profile.usbFilters.length > 0) {
        const matched = ports.some((port) => {
          const info = port.getInfo?.() || {};
          return profile.usbFilters.some((f) =>
            (f.usbVendorId === undefined || info.usbVendorId === f.usbVendorId)
            && (f.usbProductId === undefined || info.usbProductId === f.usbProductId));
        });
        if (matched) {
          return { ok: true, available: true, authorized: true, source, sourceName, message: `${sourceName}: USB port detected.` };
        }
      } else if (ports.length > 0) {
        return { ok: true, available: true, authorized: true, source, sourceName, message: `${sourceName}: serial port available.` };
      }
      return { ok: true, available: true, authorized: false, source, sourceName, message: `${sourceName}: select USB port on Connect.` };
    } catch {
      return { ok: true, available: true, authorized: false, source, sourceName, message: `${sourceName}: select USB port on Connect.` };
    }
  }

  async cycleVideo(rotation = 0) {
    return await exportCycleWebm(this.maps, {
      rotation,
      simulated: Boolean(this.state.simulated),
      sample: this.state.settings?.sample || "",
    });
  }
}
