// Standalone WebSerial driver & curve tracer for FNIRSI DPS-150 / DPS-150P.
// Works standalone in Chrome / Edge without a camera or local server (VID 0x2E3C / PID 0x5740).

import { drawSimulatedPlotWatermarkCanvas } from "./watermark.js";
import { BleSerialPort, isWebBluetoothAvailable } from "./drivers/ble-serial-port.js";
import { WebSocketSerialPort, WS_BRIDGE_STORAGE_KEY, resolveBridgeWsUrl } from "./drivers/ws-serial-port.js";

const DPS150_VID = 0x2E3C;
const DPS150_PID = 0x5740;
const HEADER_RX = 0xF0;
const HEADER_TX = 0xF1;
const CMD_GET = 0xA1;
const CMD_BAUD = 0xB0;
const CMD_SET = 0xB1;
const CMD_SESSION = 0xC1;

const REG_V_SET = 0xC1;
const REG_I_SET = 0xC2;
const REG_OVP = 0xD1;
const REG_OCP = 0xD2;
const REG_OPP = 0xD3;
const REG_OUTPUT = 0xDB;
const REG_MODEL = 0xDE;
const REG_HW = 0xDF;
const REG_FW = 0xE0;
const REG_ALL = 0xFF;

const PROTECTIONS = ["", "OVP", "OCP", "OPP", "OTP", "LVP", "REP"];
// Measured open-circuit current noise on DPS-150P (0-20 V, leads disconnected):
// mean 5.7 nA, std 17.1 nA (0.017 uA), peak 94.9 nA (0.095 uA).
const OPEN_NOISE_STD_A = 1.71e-8;
const OPEN_CURRENT_THRESHOLD_A = 3.0e-7; // 0.30 uA (~3x open peak; 1 MOhm @ 20 V = 20 uA)

export function checksum(reg, data) {
  let sum = reg + data.length;
  for (let i = 0; i < data.length; i++) sum += data[i];
  return sum & 0xFF;
}

export function buildPacket(cmd, reg, data) {
  const payload = typeof data === "number" ? new Uint8Array([data]) : new Uint8Array(data);
  const frame = new Uint8Array(5 + payload.length);
  frame[0] = HEADER_TX;
  frame[1] = cmd;
  frame[2] = reg;
  frame[3] = payload.length;
  frame.set(payload, 4);
  frame[4 + payload.length] = checksum(reg, payload);
  return frame;
}

export function float32Bytes(value) {
  const buf = new ArrayBuffer(4);
  new DataView(buf).setFloat32(0, value, true);
  return new Uint8Array(buf);
}

export function parseFullDump(p) {
  if (p.length < 119) throw new Error(`Status blob too short (${p.length} bytes)`);
  const dv = new DataView(p.buffer, p.byteOffset, p.byteLength);
  const f32 = off => dv.getFloat32(off, true);
  const protIdx = p[108];
  return {
    inputVoltage: f32(0),
    setVoltage: f32(4),
    setCurrent: f32(8),
    outputVoltage: f32(12),
    outputCurrent: f32(16),
    outputPower: f32(20),
    temperature: f32(24),
    ovp: f32(76),
    ocp: f32(80),
    opp: f32(84),
    outputEnabled: p[107] === 1,
    protection: protIdx < PROTECTIONS.length ? PROTECTIONS[protIdx] : "",
    mode: p[109] === 0 ? "CC" : "CV",
  };
}

export function fitResistance(points) {
  const nTotal = points.length;
  const nz = points.filter(p => Math.abs(p.vOut) >= 5e-4);
  if (nz.length < 3) return { status: "too_few", nUsed: nz.length, nTotal };

  const vMean = nz.reduce((s, p) => s + p.vOut, 0) / nz.length;
  const iMean = nz.reduce((s, p) => s + p.iOut, 0) / nz.length;
  const maxAbsI = Math.max(...nz.map(p => Math.abs(p.iOut)));
  let ssVV = 0, ssVI = 0;
  for (const p of nz) {
    ssVV += (p.vOut - vMean) ** 2;
    ssVI += (p.vOut - vMean) * (p.iOut - iMean);
  }
  const g = ssVV > 0 ? ssVI / ssVV : 0;
  const b = iMean - g * vMean;
  let rssI = 0;
  for (const p of nz) rssI += (p.iOut - (g * p.vOut + b)) ** 2;
  const sI = Math.sqrt(rssI / Math.max(nz.length - 2, 1));
  const sEff = Math.max(sI, OPEN_NOISE_STD_A);
  const sigmaG = ssVV > 0 ? sEff / Math.sqrt(ssVV) : Infinity;
  const tStat = sigmaG > 0 ? Math.abs(g) / sigmaG : 0;

  if (tStat < 3 || maxAbsI < OPEN_CURRENT_THRESHOLD_A) {
    const rFloor = Number.isFinite(sigmaG) && sigmaG > 0 ? 1 / (3 * sigmaG) : Infinity;
    return { status: "open", tStat, rFloor, maxAbsI, noiseStdA: sI, nUsed: nz.length, nTotal };
  }

  const fitPts = nz.filter(p => Math.abs(p.iOut) >= OPEN_NOISE_STD_A);
  if (fitPts.length < 3) return { status: "too_few", nUsed: fitPts.length, nTotal };
  const cMean = fitPts.reduce((s, p) => s + p.iOut, 0) / fitPts.length;
  const v2Mean = fitPts.reduce((s, p) => s + p.vOut, 0) / fitPts.length;
  let ssII = 0, ssIV = 0, ssTot = 0;
  for (const p of fitPts) {
    ssII += (p.iOut - cMean) ** 2;
    ssIV += (p.iOut - cMean) * (p.vOut - v2Mean);
    ssTot += (p.vOut - v2Mean) ** 2;
  }
  if (ssII <= 0) return { status: "open", tStat: 0, rFloor: 1 / (3 * sigmaG), maxAbsI, noiseStdA: sI, nUsed: fitPts.length, nTotal };
  const rOhm = ssIV / ssII;
  const offsetV = v2Mean - rOhm * cMean;
  let ssRes = 0;
  for (const p of fitPts) ssRes += (p.vOut - (rOhm * p.iOut + offsetV)) ** 2;
  const r2 = ssTot > 0 ? 1 - ssRes / ssTot : 0;
  const rmseV = Math.sqrt(ssRes / fitPts.length);
  return { status: "ok", rOhm, offsetV, r2, rmseV, tStat, nUsed: fitPts.length, nTotal };
}

export function fitCapacitance(samples, vTarget, iChargeA, iZeroA = 0) {
  const vLo = 0.15 * vTarget;
  const vHi = 0.85 * vTarget;
  const ramp = samples.filter(s => s.vOut >= vLo && s.vOut <= vHi);
  if (ramp.length < 3) {
    return { status: "too_few", nUsed: ramp.length, nTotal: samples.length };
  }
  const tMean = ramp.reduce((s, p) => s + p.t, 0) / ramp.length;
  const vMean = ramp.reduce((s, p) => s + p.vOut, 0) / ramp.length;
  let ssTT = 0, ssTV = 0, ssTot = 0;
  for (const p of ramp) {
    ssTT += (p.t - tMean) ** 2;
    ssTV += (p.t - tMean) * (p.vOut - vMean);
    ssTot += (p.vOut - vMean) ** 2;
  }
  if (ssTT <= 0 || ssTV <= 0) {
    return { status: "no_ramp", nUsed: ramp.length, nTotal: samples.length };
  }
  const slope = ssTV / ssTT; // dV/dt [V/s]
  const intercept = vMean - slope * tMean;
  let ssRes = 0;
  for (const p of ramp) ssRes += (p.vOut - (slope * p.t + intercept)) ** 2;
  const r2 = ssTot > 0 ? 1 - ssRes / ssTot : 0;
  const rmseV = Math.sqrt(ssRes / ramp.length);
  const iMeasMean = ramp.reduce((s, p) => s + p.iOut, 0) / ramp.length;
  const iNet = Math.max(0, iMeasMean - iZeroA);
  const iUsed = iNet >= 0.0002 ? iNet : (iMeasMean >= 0.0002 ? iMeasMean : iChargeA);
  const cFarads = iUsed / slope;
  return {
    status: "ok",
    cFarads,
    slopeVPerS: slope,
    interceptV: intercept,
    iMeasMean,
    iZeroA,
    iUsed,
    r2,
    rmseV,
    nUsed: ramp.length,
    nTotal: samples.length,
    tStart: ramp[0].t,
    tEnd: ramp[ramp.length - 1].t,
  };
}

class WebSerialDps150 {
  constructor() {
    this.port = null;
    this.reader = null;
    this.writer = null;
    this.buf = [];
    this.waiters = [];
    this.readLoopDone = null;
    this.connected = false;
    this.lastStatus = null;
    this._queue = Promise.resolve();
  }

  _enqueue(fn) {
    const next = this._queue.then(fn, fn);
    this._queue = next.catch(() => {});
    return next;
  }

  async findAuthorizedPort() {
    if (!("serial" in navigator)) return null;
    const ports = await navigator.serial.getPorts();
    return ports.find(p => {
      const info = p.getInfo ? p.getInfo() : {};
      return info.usbVendorId === DPS150_VID && info.usbProductId === DPS150_PID;
    }) || null;
  }

  async connect(existingPort = null, transportOptions = null) {
    const mode = transportOptions?.mode || "usb";
    if (existingPort) {
      this.port = existingPort;
    } else if (mode === "ble") {
      this.port = new BleSerialPort(transportOptions?.bleOptions || {});
    } else if (mode === "ws") {
      const wsUrl = resolveBridgeWsUrl(transportOptions?.wsUrl || "");
      if (!wsUrl) {
        throw new Error("Enter an ESP32-S3 OTG WebSocket URL (e.g. ws://192.168.4.1/ws?token=...) first.");
      }
      try { localStorage.setItem(WS_BRIDGE_STORAGE_KEY, wsUrl); } catch { /* ignore */ }
      this.port = new WebSocketSerialPort(wsUrl, { sendConfigFrame: true, ...(transportOptions?.wsOptions || {}) });
    } else {
      if (!("serial" in navigator)) {
        throw new Error("WebSerial is not supported in this browser. Switch Connection link to Bluetooth LE or Wi-Fi WebSocket, or use Chrome/Edge.");
      }
      this.port = await navigator.serial.requestPort({
        filters: [{ usbVendorId: DPS150_VID, usbProductId: DPS150_PID }],
      });
    }
    await this.port.open({ baudRate: 115200, dataBits: 8, stopBits: 1, parity: "none" });
    await this.port.setSignals({ dataTerminalReady: false, requestToSend: true });
    this.writer = this.port.writable.getWriter();
    this.reader = this.port.readable.getReader();
    this.buf = [];
    this.connected = true;
    this.readLoopDone = this._readLoop();

    await this._send(buildPacket(CMD_SESSION, 0, 1));
    await sleep(80);
    await this._send(buildPacket(CMD_BAUD, 0, 5));
    await sleep(80);

    const model = new TextDecoder("ascii").decode(await this.query(REG_MODEL)).trim();
    if (!model.startsWith("DPS-150")) {
      await this.disconnect();
      throw new Error(`Unsupported device model: "${model}". Expected DPS-150 or DPS-150P.`);
    }
    const hw = new TextDecoder("ascii").decode(await this.query(REG_HW)).trim();
    const fw = new TextDecoder("ascii").decode(await this.query(REG_FW)).trim();
    const status = await this.readAll();
    return { model, hw, fw, status };
  }

  async _send(frame) {
    if (!this.writer) throw new Error("Not connected.");
    await this.writer.write(frame);
  }

  async _readLoop() {
    try {
      while (this.connected) {
        const { value, done } = await this.reader.read();
        if (done) break;
        if (value) {
          for (let i = 0; i < value.length; i++) this.buf.push(value[i]);
          this._drainPackets();
        }
      }
    } catch {
      // Closed or disconnected
    }
  }

  _drainPackets() {
    let i = 0;
    while (i <= this.buf.length - 6) {
      if (this.buf[i] === HEADER_RX && this.buf[i + 1] === CMD_GET) {
        const reg = this.buf[i + 2];
        const dlen = this.buf[i + 3];
        const end = i + 4 + dlen;
        if (end >= this.buf.length) break;
        const payload = new Uint8Array(this.buf.slice(i + 4, i + 4 + dlen));
        if (checksum(reg, payload) === this.buf[end]) {
          this.buf.splice(0, end + 1);
          this._dispatch(reg, payload);
          i = 0;
          continue;
        }
      }
      i++;
    }
    if (i > 0) this.buf.splice(0, i);
  }

  _dispatch(reg, payload) {
    for (let k = 0; k < this.waiters.length; k++) {
      if (this.waiters[k].reg === reg) {
        const w = this.waiters.splice(k, 1)[0];
        clearTimeout(w.timer);
        w.resolve(payload);
        return;
      }
    }
  }

  _queryOnce(reg, timeoutMs) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex(w => w.timer === timer);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error(`Timeout waiting for register 0x${reg.toString(16)}`));
      }, timeoutMs);
      this.waiters.push({ reg, resolve, reject, timer });
      this._send(buildPacket(CMD_GET, reg, 0)).catch(err => {
        clearTimeout(timer);
        const idx = this.waiters.findIndex(w => w.timer === timer);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(err);
      });
    });
  }

  query(reg, timeoutMs = 1000) {
    return this._enqueue(async () => {
      let lastErr;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          return await this._queryOnce(reg, timeoutMs);
        } catch (err) {
          lastErr = err;
          if (!this.connected) break;
          await sleep(40);
        }
      }
      throw lastErr;
    });
  }

  async readAll() {
    const status = parseFullDump(await this.query(REG_ALL, 1200));
    this.lastStatus = status;
    return status;
  }

  _setAndPace(reg, data) {
    return this._enqueue(async () => {
      await this._send(buildPacket(CMD_SET, reg, data));
      await sleep(30);
    });
  }

  async setVoltage(v) {
    await this._setAndPace(REG_V_SET, float32Bytes(v));
  }

  async setCurrent(i) {
    await this._setAndPace(REG_I_SET, float32Bytes(i));
  }

  async setOpp(w) {
    await this._setAndPace(REG_OPP, float32Bytes(w));
  }

  async setOvp(v) {
    await this._setAndPace(REG_OVP, float32Bytes(v));
  }

  async setOcp(i) {
    await this._setAndPace(REG_OCP, float32Bytes(i));
  }

  async setOutput(on) {
    await this._setAndPace(REG_OUTPUT, on ? 1 : 0);
  }

  async safeOff() {
    if (!this.connected) return;
    await this.setVoltage(0);
    await this.setOutput(false);
  }

  async disconnect() {
    if (!this.connected && !this.port) return;
    this.connected = false;
    try {
      await this._send(buildPacket(CMD_SET, REG_V_SET, float32Bytes(0)));
      await sleep(25);
      await this._send(buildPacket(CMD_SET, REG_OUTPUT, 0));
      await sleep(25);
      await this._send(buildPacket(CMD_SESSION, 0, 0));
      await sleep(40);
    } catch { /* ignore */ }
    for (const w of this.waiters.splice(0)) {
      clearTimeout(w.timer);
      w.reject(new Error("Disconnected."));
    }
    try { await this.reader?.cancel(); } catch { /* ignore */ }
    try { this.reader?.releaseLock(); } catch { /* ignore */ }
    try { this.writer?.releaseLock(); } catch { /* ignore */ }
    try { await this.port?.close(); } catch { /* ignore */ }
    this.port = this.reader = this.writer = null;
  }
}

export class VirtualDps150 {
  constructor({ rLoadOhms = 330.0, capacitanceFarads = 1.0e-3 } = {}) {
    this.rLoadOhms = rLoadOhms;
    this.capacitanceFarads = capacitanceFarads;
    this.connected = false;
    this.simulated = true;
    this.loadMode = "resistive";
    this.vSet = 3.3;
    this.iSet = 0.02;
    this.ovp = 30.5;
    this.ocp = 5.1;
    this.opp = 150.0;
    this.outputEnabled = false;
    this.protection = 0;
    this.vCap = 0;
    this._lastMs = null;
    this.lastStatus = null;
  }

  _nowMs() {
    return typeof performance !== "undefined" ? performance.now() : Date.now();
  }

  _randn() {
    let u = 0, v = 0;
    while (u === 0) u = Math.random();
    while (v === 0) v = Math.random();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }

  setLoadMode(mode) {
    this.loadMode = mode === "cap" ? "cap" : "resistive";
    if (this.loadMode === "cap") {
      this._lastMs = this._nowMs();
    }
  }

  async findAuthorizedPort() {
    return null;
  }

  async connect() {
    this.connected = true;
    this.protection = 0;
    this.outputEnabled = false;
    this.vCap = 0;
    this._lastMs = this._nowMs();
    const status = await this.readAll();
    return {
      model: "DPS-150P (SIMULATED)",
      hw: "V1.0",
      fw: "DEMO",
      status,
    };
  }

  async readAll() {
    await sleep(25);
    const now = this._nowMs();
    const dt = this._lastMs === null ? 0.025 : Math.min(0.5, Math.max(0.001, (now - this._lastMs) / 1000));
    this._lastMs = now;

    const inputVoltage = 20.0;
    let outputVoltage = 0;
    let outputCurrent = 0;
    let ccMode = false;

    if (this.outputEnabled && this.protection === 0) {
      if (this.loadMode === "cap") {
        if (this.vSet <= 0.001) {
          this.vCap = Math.max(0, this.vCap * Math.exp(-dt / 0.06));
          outputVoltage = this.vCap;
          outputCurrent = Math.max(0, 8e-6 + this._randn() * 2e-6);
          ccMode = false;
        } else {
          const vDiff = this.vSet - this.vCap;
          if (vDiff > 0.002) {
            const iLeak = this.vCap / 2.0e6;
            const iCharge = Math.min(this.iSet, vDiff / 0.25);
            ccMode = iCharge >= this.iSet * 0.98;
            this.vCap = Math.min(this.vSet, this.vCap + ((iCharge - iLeak) / this.capacitanceFarads) * dt);
            outputVoltage = Math.max(0, this.vCap + this._randn() * 4e-4);
            outputCurrent = Math.max(0, iCharge + 8e-6 + this._randn() * 6e-6);
          } else {
            this.vCap = this.vSet;
            outputVoltage = Math.max(0, this.vSet + this._randn() * 3e-4);
            outputCurrent = Math.max(0, this.vSet / 2.0e6 + 8e-6 + this._randn() * 3e-6);
            ccMode = false;
          }
        }
      } else {
        const idealI = this.vSet / this.rLoadOhms;
        if (idealI > this.iSet) {
          ccMode = true;
          outputCurrent = Math.max(0, this.iSet + this._randn() * 1.2e-5);
          outputVoltage = Math.max(0, outputCurrent * this.rLoadOhms + this._randn() * 4e-4);
        } else {
          ccMode = false;
          outputVoltage = Math.max(0, this.vSet + this._randn() * 3.5e-4);
          outputCurrent = this.vSet <= 0
            ? Math.max(0, 5.7e-9 + this._randn() * OPEN_NOISE_STD_A)
            : Math.max(0, outputVoltage / this.rLoadOhms + this._randn() * 1.5e-5);
        }
      }

      const pRaw = outputVoltage * outputCurrent;
      if (outputVoltage > this.ovp) this.protection = 1;
      else if (outputCurrent > this.ocp) this.protection = 2;
      else if (pRaw > this.opp) this.protection = 3;
      if (this.protection !== 0) {
        this.outputEnabled = false;
        outputVoltage = 0;
        outputCurrent = 0;
      }
    } else {
      outputVoltage = 0;
      outputCurrent = Math.max(0, 5.7e-9 + this._randn() * OPEN_NOISE_STD_A);
    }

    const outputPower = outputVoltage * outputCurrent;
    const temperature = 28.4 + 0.12 * outputPower;
    const status = {
      inputVoltage,
      setVoltage: this.vSet,
      setCurrent: this.iSet,
      outputVoltage,
      outputCurrent,
      outputPower,
      temperature,
      temperatureC: temperature,
      vSet: this.vSet,
      iSet: this.iSet,
      ovp: this.ovp,
      ocp: this.ocp,
      opp: this.opp,
      otp: 85,
      lvp: 4.7,
      outputEnabled: this.outputEnabled,
      protectionCode: this.protection,
      protection: PROTECTIONS[this.protection] || "",
      mode: ccMode ? "CC" : "CV",
      simulated: true,
    };
    this.lastStatus = status;
    return status;
  }

  async setVoltage(v) {
    this.vSet = Math.max(0, Math.min(30, Number(v) || 0));
    await sleep(10);
  }

  async setCurrent(i) {
    this.iSet = Math.max(0.001, Math.min(5, Number(i) || 0.001));
    await sleep(10);
  }

  async setOpp(w) {
    this.opp = Math.max(0.5, Math.min(150, Number(w) || 150));
    await sleep(5);
  }

  async setOvp(v) {
    this.ovp = Math.max(0.5, Math.min(31, Number(v) || 30.5));
    await sleep(5);
  }

  async setOcp(i) {
    this.ocp = Math.max(0.01, Math.min(5.2, Number(i) || 5.1));
    await sleep(5);
  }

  async setOutput(on) {
    if (on) this.protection = 0;
    this.outputEnabled = Boolean(on);
    this._lastMs = this._nowMs();
    await sleep(10);
  }

  async safeOff() {
    if (!this.connected) return;
    this.vSet = 0;
    this.outputEnabled = false;
    this.vCap = 0;
    await sleep(10);
  }

  async disconnect() {
    await this.safeOff();
    this.connected = false;
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const $ = id => document.getElementById(id);

function validateConfig(v, i, opp, vin) {
  if (!Number.isFinite(v) || v < 0 || v > 30) return "Voltage must be between 0 and 30 V.";
  if (!Number.isFinite(i) || i < 0.001 || i > 5) return "Current limit must be between 0.001 and 5 A.";
  if (!Number.isFinite(opp) || opp < 1 || opp > 150) return "Power limit (OPP) must be between 1 and 150 W.";
  if (Number.isFinite(vin)) {
    if (vin < 5.0) {
      return `Low input voltage (LVP, Vin = ${vin.toFixed(2)} V): connect a USB-C PD or DC barrel-jack power supply (5–32 V). Micro-USB is for PC control only.`;
    }
    if (v > vin + 0.05) return `Requested ${v.toFixed(2)} V exceeds current input voltage (${vin.toFixed(2)} V). A buck supply cannot boost above Vin.`;
  }
  return null;
}

function formatProtectionMessage(st) {
  if (st.protection === "LVP" || (Number.isFinite(st.inputVoltage) && st.inputVoltage < 5.0)) {
    return `Low input voltage (LVP, Vin = ${st.inputVoltage.toFixed(2)} V): connect a USB-C PD or DC barrel-jack power supply (5–32 V). Micro-USB is for PC control only.`;
  }
  if (st.protection) {
    return `Protection tripped: ${st.protection}. Output is off.`;
  }
  return "";
}

function isLightTheme() {
  if (typeof document === "undefined") return false;
  const attr = document.documentElement.getAttribute("data-theme");
  if (attr === "light") return true;
  if (attr === "dark") return false;
  return Boolean(window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches);
}

function plotPalette() {
  return isLightTheme()
    ? { bg: "#fffaf2", grid: "#e6d9c5", text: "#2a2016", line: "#b8731b", dot: "#9a5d12", fit: "#3f6e2d", ts: "#3f6e2d" }
    : { bg: "#14100b", grid: "rgba(244,237,226,0.12)", text: "rgba(244,237,226,0.82)", line: "#e0a445", dot: "#f5be6b", fit: "#86b86b", ts: "#86b86b" };
}

function drawPlot(canvas, points) {
  const ctx = canvas.getContext("2d");
  const W = canvas.width, H = canvas.height;
  const pal = plotPalette();
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, W, H);

  const pad = { l: 72, r: 20, t: 18, b: 42 };
  const pw = W - pad.l - pad.r, ph = H - pad.t - pad.b;

  const peakV = points.length ? Math.max(...points.map(p => Math.abs(p.vOut))) : 0;
  const peakI = points.length ? Math.max(...points.map(p => Math.abs(p.iOut))) : 0;
  const maxV = peakV > 0 ? peakV * 1.05 : 5;
  const maxI = peakI > 0 ? peakI * 1.12 : 1e-6;

  let iScale = 1, iUnit = "A", iDec = 3;
  if (maxI < 1e-6) { iScale = 1e9; iUnit = "nA"; iDec = 1; }
  else if (maxI < 1e-3) { iScale = 1e6; iUnit = "uA"; iDec = maxI * 1e6 < 10 ? 2 : 1; }
  else if (maxI < 1) { iScale = 1e3; iUnit = "mA"; iDec = maxI * 1e3 < 10 ? 2 : 1; }

  ctx.strokeStyle = pal.grid;
  ctx.lineWidth = 1;
  ctx.font = "12px system-ui, sans-serif";
  ctx.fillStyle = pal.text;
  for (let k = 0; k <= 5; k++) {
    const y = pad.t + ph * (1 - k / 5);
    ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(pad.l + pw, y); ctx.stroke();
    ctx.textAlign = "right";
    ctx.fillText(((maxI * k / 5) * iScale).toFixed(iDec), pad.l - 8, y + 4);

    const x = pad.l + pw * (k / 5);
    ctx.beginPath(); ctx.moveTo(x, pad.t); ctx.lineTo(x, pad.t + ph); ctx.stroke();
    ctx.textAlign = "center";
    ctx.fillText((maxV * k / 5).toFixed(2), x, pad.t + ph + 18);
  }
  ctx.fillText("Measured Voltage Vout (V)", pad.l + pw / 2, H - 6);
  const isSimPlot = () => typeof document !== "undefined" && document.body?.dataset?.demo === "true";

  ctx.save();
  ctx.translate(16, pad.t + ph / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.fillText(`Measured Current Iout (${iUnit})`, 0, 0);
  ctx.restore();

  if (!points.length) {
    if (isSimPlot() || points.simulated) drawSimulatedPlotWatermarkCanvas(ctx, { x: pad.l, y: pad.t, w: pw, h: ph });
    return;
  }
  ctx.strokeStyle = pal.line;
  ctx.lineWidth = 2;
  ctx.beginPath();
  points.forEach((p, idx) => {
    const x = pad.l + (p.vOut / maxV) * pw;
    const y = pad.t + ph * (1 - Math.max(0, p.iOut) / maxI);
    if (idx === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.stroke();

  ctx.fillStyle = pal.dot;
  for (const p of points) {
    const x = pad.l + (p.vOut / maxV) * pw;
    const y = pad.t + ph * (1 - Math.max(0, p.iOut) / maxI);
    ctx.beginPath(); ctx.arc(x, y, 3.2, 0, Math.PI * 2); ctx.fill();
  }
  if (isSimPlot() || points.simulated) {
    drawSimulatedPlotWatermarkCanvas(ctx, { x: pad.l, y: pad.t, w: pw, h: ph });
  }
}

function drawCapPlot(canvas, samples, fit = null) {
  const ctx = canvas.getContext("2d");
  const W = canvas.width, H = canvas.height;
  const pal = plotPalette();
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, W, H);

  const pad = { l: 64, r: 20, t: 18, b: 42 };
  const pw = W - pad.l - pad.r, ph = H - pad.t - pad.b;

  const maxT = Math.max(0.5, ...samples.map(s => s.t)) * 1.05;
  const maxV = Math.max(1, ...samples.map(s => s.vOut)) * 1.1;

  ctx.strokeStyle = pal.grid;
  ctx.lineWidth = 1;
  ctx.font = "12px system-ui, sans-serif";
  ctx.fillStyle = pal.text;
  for (let k = 0; k <= 5; k++) {
    const y = pad.t + ph * (1 - k / 5);
    ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(pad.l + pw, y); ctx.stroke();
    ctx.textAlign = "right";
    ctx.fillText((maxV * k / 5).toFixed(2), pad.l - 8, y + 4);

    const x = pad.l + pw * (k / 5);
    ctx.beginPath(); ctx.moveTo(x, pad.t); ctx.lineTo(x, pad.t + ph); ctx.stroke();
    ctx.textAlign = "center";
    ctx.fillText((maxT * k / 5).toFixed(2), x, pad.t + ph + 18);
  }
  ctx.fillText("Charge Time t (s)", pad.l + pw / 2, H - 6);
  ctx.save();
  ctx.translate(16, pad.t + ph / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.fillText("Measured Voltage Vout (V)", 0, 0);
  ctx.restore();

  const isSimCap = () => typeof document !== "undefined" && document.body?.dataset?.demo === "true";

  if (!samples.length) {
    if (isSimCap() || samples.simulated) drawSimulatedPlotWatermarkCanvas(ctx, { x: pad.l, y: pad.t, w: pw, h: ph });
    return;
  }
  ctx.strokeStyle = pal.line;
  ctx.lineWidth = 2;
  ctx.beginPath();
  samples.forEach((s, idx) => {
    const x = pad.l + (s.t / maxT) * pw;
    const y = pad.t + ph * (1 - s.vOut / maxV);
    if (idx === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.stroke();

  if (fit && fit.status === "ok") {
    ctx.strokeStyle = pal.fit;
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 4]);
    const x1 = pad.l + (fit.tStart / maxT) * pw;
    const y1 = pad.t + ph * (1 - (fit.slopeVPerS * fit.tStart + fit.interceptV) / maxV);
    const x2 = pad.l + (fit.tEnd / maxT) * pw;
    const y2 = pad.t + ph * (1 - (fit.slopeVPerS * fit.tEnd + fit.interceptV) / maxV);
    ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
    ctx.setLineDash([]);
  }
  if (isSimCap() || samples.simulated) {
    drawSimulatedPlotWatermarkCanvas(ctx, { x: pad.l, y: pad.t, w: pw, h: ph });
  }
}

function drawTimeSeriesPlot(canvas, samples) {
  const ctx = canvas.getContext("2d");
  const W = canvas.width, H = canvas.height;
  const pal = plotPalette();
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, W, H);

  const pad = { l: 72, r: 20, t: 18, b: 42 };
  const pw = W - pad.l - pad.r, ph = H - pad.t - pad.b;

  const peakT = samples.length ? samples[samples.length - 1].t : 0;
  const peakI = samples.length ? Math.max(...samples.map(s => Math.abs(s.iOut))) : 0;
  const maxT = Math.max(1, peakT) * 1.05;
  const maxI = peakI > 0 ? peakI * 1.15 : 1e-6;

  let iScale = 1, iUnit = "A", iDec = 3;
  if (maxI < 1e-6) { iScale = 1e9; iUnit = "nA"; iDec = 1; }
  else if (maxI < 1e-3) { iScale = 1e6; iUnit = "uA"; iDec = maxI * 1e6 < 10 ? 2 : 1; }
  else if (maxI < 1) { iScale = 1e3; iUnit = "mA"; iDec = maxI * 1e3 < 10 ? 2 : 1; }

  ctx.strokeStyle = pal.grid;
  ctx.lineWidth = 1;
  ctx.font = "12px system-ui, sans-serif";
  ctx.fillStyle = pal.text;
  for (let k = 0; k <= 5; k++) {
    const y = pad.t + ph * (1 - k / 5);
    ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(pad.l + pw, y); ctx.stroke();
    ctx.textAlign = "right";
    ctx.fillText(((maxI * k / 5) * iScale).toFixed(iDec), pad.l - 8, y + 4);

    const x = pad.l + pw * (k / 5);
    ctx.beginPath(); ctx.moveTo(x, pad.t); ctx.lineTo(x, pad.t + ph); ctx.stroke();
    ctx.textAlign = "center";
    ctx.fillText((maxT * k / 5).toFixed(1), x, pad.t + ph + 18);
  }
  ctx.fillText("Elapsed Time t (s)", pad.l + pw / 2, H - 6);
  ctx.save();
  ctx.translate(16, pad.t + ph / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.fillText(`Recorded Current Iout (${iUnit})`, 0, 0);
  ctx.restore();

  const isSimTs = () => typeof document !== "undefined" && document.body?.dataset?.demo === "true";

  if (!samples.length) {
    if (isSimTs() || samples.simulated) drawSimulatedPlotWatermarkCanvas(ctx, { x: pad.l, y: pad.t, w: pw, h: ph });
    return;
  }
  ctx.strokeStyle = pal.ts;
  ctx.lineWidth = 2;
  ctx.beginPath();
  samples.forEach((s, idx) => {
    const x = pad.l + (s.t / maxT) * pw;
    const y = pad.t + ph * (1 - Math.max(0, s.iOut) / maxI);
    if (idx === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.stroke();

  if (samples.length <= 120) {
    ctx.fillStyle = pal.line;
    for (const s of samples) {
      const x = pad.l + (s.t / maxT) * pw;
      const y = pad.t + ph * (1 - Math.max(0, s.iOut) / maxI);
      ctx.beginPath(); ctx.arc(x, y, 2.5, 0, Math.PI * 2); ctx.fill();
    }
  }
  if (isSimTs() || samples.simulated) {
    drawSimulatedPlotWatermarkCanvas(ctx, { x: pad.l, y: pad.t, w: pw, h: ph });
  }
}

function formatCurrent(amps) {
  if (!Number.isFinite(amps)) return "--";
  const a = Math.abs(amps);
  if (a < 1e-6) return `${(amps * 1e9).toFixed(1)} nA`;
  if (a < 1e-3) return `${(amps * 1e6).toFixed(2)} uA`;
  if (a < 1) return `${(amps * 1e3).toFixed(2)} mA`;
  return `${amps.toFixed(4)} A`;
}

function formatOhm(ohms) {
  if (!Number.isFinite(ohms)) return "--";
  if (ohms >= 1e6) return `${(ohms / 1e6).toFixed(2)} MOhm`;
  if (ohms >= 1e3) return `${(ohms / 1e3).toFixed(2)} kOhm`;
  return `${ohms.toFixed(3)} Ohm`;
}

function formatCap(farads) {
  if (!Number.isFinite(farads)) return "--";
  if (farads >= 1e-3) return `${(farads * 1e3).toFixed(3)} mF (${(farads * 1e6).toFixed(1)} uF)`;
  return `${(farads * 1e6).toFixed(2)} uF`;
}

if (typeof document !== "undefined" && $("dps-connect")) {
  const realDps = new WebSerialDps150();
  const virtualDps = new VirtualDps150();
  let dps = realDps;
  let demoSnapshot = null;
  let pollTimer = null;
  let tracing = false;
  let abortTrace = false;
  let recording = false;
  let recStartMs = 0;
  let activePlotKind = "iv";
  let lastCapFit = null;
  let tracePoints = [];
  let capSamples = [];
  let recSamples = [];

  const showWarning = msg => {
    $("dps-warning").textContent = msg || "";
    $("dps-warning").hidden = !msg;
  };

  const AUTO_RECONNECT_KEY = "firefly.dps150.autoReconnect";
  let knownPortAvailable = false;
  if ($("dps-autoreconnect")) {
    const saved = localStorage.getItem(AUTO_RECONNECT_KEY);
    if (saved !== null) $("dps-autoreconnect").checked = saved === "true";
    $("dps-autoreconnect").addEventListener("change", () => {
      localStorage.setItem(AUTO_RECONNECT_KEY, String($("dps-autoreconnect").checked));
    });
  }

  const refreshKnownPort = async () => {
    try {
      knownPortAvailable = Boolean(await dps.findAuthorizedPort());
    } catch {
      knownPortAvailable = false;
    }
    if ($("dps-reconnect")) $("dps-reconnect").disabled = dps.connected || !knownPortAvailable;
  };

  const setConnectedUI = on => {
    $("dps-connect").disabled = on;
    if ($("dps-transport-mode")) $("dps-transport-mode").disabled = on;
    if ($("dps-ws-url")) $("dps-ws-url").disabled = on;
    const isUsb = !$("dps-transport-mode") || $("dps-transport-mode").value === "usb";
    if ($("dps-reconnect")) $("dps-reconnect").disabled = on || !isUsb || !knownPortAvailable;
    $("dps-disconnect").disabled = !on;
    for (const id of ["dps-apply", "dps-on", "dps-off", "ct-run", "cap-run"]) $(id).disabled = !on || tracing;
    $("dps-rec-start").disabled = !on || tracing || recording;
    $("dps-rec-stop").disabled = !recording;
    $("dps-rec-csv").disabled = recSamples.length === 0;
    $("ct-abort").disabled = !tracing;
    $("cap-abort").disabled = !tracing;
    $("ct-csv").disabled = tracePoints.length === 0;
    $("cap-csv").disabled = capSamples.length === 0;
  };

  const syncSliderPair = (numId, sliderId, decimals, onRelease) => {
    const num = $(numId), sl = $(sliderId);
    if (!num || !sl) return;
    num.addEventListener("input", () => {
      const v = Number(num.value);
      if (Number.isFinite(v)) sl.value = String(Math.min(Number(sl.max), Math.max(Number(sl.min), v)));
    });
    sl.addEventListener("input", () => {
      num.value = Number(sl.value).toFixed(decimals);
    });
    if (onRelease) sl.addEventListener("change", onRelease);
  };

  const applySourceSettings = async () => {
    showWarning("");
    const v = Number($("dps-vset").value);
    const i = Number($("dps-iset").value);
    const opp = Number($("dps-opp").value);
    const err = validateConfig(v, i, opp, dps.lastStatus?.inputVoltage);
    if (err) { showWarning(err); return; }
    try {
      await dps.setOpp(Math.min(150, Math.max(opp * 1.15, opp + 2.0)));
      await dps.setOvp(Math.min(30.5, Math.max(v * 1.25, v + 1.0)));
      await dps.setOcp(Math.min(5.1, Math.max(i * 1.5, i + 0.3)));
      await dps.setCurrent(i);
      await dps.setVoltage(v);
      await sleep(50);
      renderStatus(await dps.readAll());
    } catch (e) { showWarning(e.message); }
  };

  const maybeLiveApply = () => {
    if (dps.connected && !tracing && $("dps-live-apply").checked && dps.lastStatus?.outputEnabled) {
      applySourceSettings();
    }
  };

  syncSliderPair("dps-vset", "dps-vset-slider", 2, maybeLiveApply);
  syncSliderPair("dps-iset", "dps-iset-slider", 3, maybeLiveApply);
  syncSliderPair("dps-opp", "dps-opp-slider", 0, maybeLiveApply);
  syncSliderPair("ct-stop", "ct-stop-slider", 1);
  syncSliderPair("ct-imax", "ct-imax-slider", 2);
  syncSliderPair("cap-vtarget", "cap-vtarget-slider", 1);

  const updateAutoChargeCurrent = () => {
    const cUf = Number($("cap-target").value);
    const vT = Number($("cap-vtarget").value);
    const tS = Number($("cap-time").value);
    if (Number.isFinite(cUf) && Number.isFinite(vT) && Number.isFinite(tS) && cUf > 0 && vT > 0 && tS > 0) {
      // Account for DPS-150P internal parallel capacitance (~500 uF) and >=5 mA CC regulation floor.
      const iMa = Math.min(5000, Math.max(5, Math.round(((cUf + 500) * 1e-6 * vT / tS) * 1e3)));
      $("cap-icharge").value = String(iMa);
    }
  };
  for (const id of ["cap-target", "cap-vtarget", "cap-vtarget-slider", "cap-time"]) {
    $(id).addEventListener("input", updateAutoChargeCurrent);
  }
  updateAutoChargeCurrent();

  $("mode-iv").addEventListener("click", () => {
    $("panel-iv").hidden = false;
    $("panel-cap").hidden = true;
    $("mode-iv").setAttribute("aria-selected", "true");
    $("mode-cap").setAttribute("aria-selected", "false");
    activePlotKind = "iv";
    drawPlot($("dps-plot"), tracePoints);
  });
  $("mode-cap").addEventListener("click", () => {
    $("panel-iv").hidden = true;
    $("panel-cap").hidden = false;
    $("mode-cap").setAttribute("aria-selected", "true");
    $("mode-iv").setAttribute("aria-selected", "false");
    activePlotKind = "cap";
    drawCapPlot($("dps-plot"), capSamples, lastCapFit);
  });

  const renderStatus = st => {
    $("m-vout").textContent = `${st.outputVoltage.toFixed(4)} V`;
    $("m-iout").textContent = formatCurrent(st.outputCurrent);
    $("m-pout").textContent = `${st.outputPower.toFixed(3)} W`;
    $("m-vin").textContent = `${st.inputVoltage.toFixed(2)} V`;
    $("m-state").textContent = st.outputEnabled ? `ON (${st.mode})` : "OFF";
    $("m-temp").textContent = `${st.temperature.toFixed(1)} °C${st.protection ? ` / ${st.protection}` : ""}`;
    if (Number.isFinite(st.inputVoltage) && st.inputVoltage >= 5) {
      const vCap = Math.min(30, Math.floor(st.inputVoltage * 20) / 20);
      $("dps-vset-slider").max = String(vCap);
      $("ct-stop-slider").max = String(vCap);
      $("cap-vtarget-slider").max = String(vCap);
    }
    const protMsg = formatProtectionMessage(st);
    if (protMsg) {
      showWarning(protMsg);
    } else if ($("dps-warning").textContent.startsWith("Low input voltage (LVP")) {
      showWarning("");
    }
  };

  const startPolling = () => {
    clearTimeout(pollTimer);
    const schedule = () => {
      const ms = Math.max(150, Number($("dps-poll").value) || 250);
      pollTimer = setTimeout(async () => {
        if (!dps.connected) return;
        if (!tracing) {
          try {
            const st = await dps.readAll();
            renderStatus(st);
            if (recording) {
              const t = (performance.now() - recStartMs) / 1000;
              const s = {
                idx: recSamples.length,
                t,
                vSet: st.setVoltage,
                vOut: st.outputVoltage,
                iOut: st.outputCurrent,
                pOut: st.outputPower,
                mode: st.outputEnabled ? st.mode : "OFF",
              };
              recSamples.push(s);
              const rStr = s.iOut >= OPEN_CURRENT_THRESHOLD_A ? formatOhm(s.vOut / s.iOut) : "--";
              const tr = document.createElement("tr");
              tr.innerHTML = `<td>${s.idx}</td><td>${s.t.toFixed(2)} s</td><td>${s.vOut.toFixed(4)}</td><td>${formatCurrent(s.iOut)}</td><td>${s.pOut.toFixed(4)}</td><td>${rStr}</td><td>${s.mode}</td>`;
              $("ct-tbody").appendChild(tr);
              drawTimeSeriesPlot($("dps-plot"), recSamples);
              const iVals = recSamples.map(x => x.iOut);
              const iMean = iVals.reduce((a, b) => a + b, 0) / iVals.length;
              const iStd = Math.sqrt(iVals.reduce((a, b) => a + (b - iMean) ** 2, 0) / iVals.length);
              $("ct-fit").textContent = `Recording I(t): ${recSamples.length} pts (${t.toFixed(1)} s) | I_mean = ${formatCurrent(iMean)}, std = ${formatCurrent(iStd)} | Vout = ${s.vOut.toFixed(4)} V`;
              $("dps-rec-status").textContent = `Recording: ${recSamples.length} samples (${t.toFixed(1)} s), latest ${formatCurrent(s.iOut)}.`;
              $("dps-rec-csv").disabled = false;
            }
          } catch { /* transient */ }
        }
        if (dps.connected) schedule();
      }, ms);
    };
    schedule();
  };

  const applyDpsTransportUi = () => {
    const modeEl = $("dps-transport-mode");
    if (!modeEl) return;
    const mode = modeEl.value;
    if ($("dps-ws-url-wrap")) $("dps-ws-url-wrap").hidden = mode !== "ws";
    if (mode === "ble") $("dps-connect").textContent = "Connect via Bluetooth LE";
    else if (mode === "ws") $("dps-connect").textContent = "Connect via Wi-Fi";
    else $("dps-connect").textContent = "Connect DPS-150";
    if ($("dps-reconnect")) $("dps-reconnect").disabled = dps.connected || mode !== "usb" || !knownPortAvailable;
  };

  if ($("dps-ws-url")) {
    const savedWs = resolveBridgeWsUrl();
    if (savedWs) $("dps-ws-url").value = savedWs;
    $("dps-ws-url").addEventListener("input", () => {
      const val = $("dps-ws-url").value.trim();
      if (/^wss?:\/\//i.test(val)) {
        try { localStorage.setItem(WS_BRIDGE_STORAGE_KEY, val); } catch { /* ignore */ }
      }
    });
  }
  if ($("dps-transport-mode")) {
    const hasWebSerial = typeof navigator !== "undefined" && "serial" in navigator;
    if (!hasWebSerial) {
      $("dps-transport-mode").value = isWebBluetoothAvailable() ? "ble" : "ws";
    }
    $("dps-transport-mode").addEventListener("change", applyDpsTransportUi);
    applyDpsTransportUi();
  }

  const doConnect = async (existingPort = null, silent = false) => {
    if (dps.connected) return;
    showWarning("");
    try {
      $("dps-status").textContent = existingPort ? "Reconnecting..." : "Connecting...";
      const transportOptions = existingPort ? null : {
        mode: $("dps-transport-mode")?.value || "usb",
        wsUrl: $("dps-ws-url")?.value?.trim() || "",
      };
      const info = await dps.connect(existingPort, transportOptions);
      if (!transportOptions || transportOptions.mode === "usb") knownPortAvailable = true;
      $("dps-status").textContent = `Connected (${info.model})`;
      $("dps-identity").textContent = `Verified: FNIRSI ${info.model} (HW ${info.hw}, FW ${info.fw})`;
      renderStatus(info.status);
      setConnectedUI(true);
      startPolling();
    } catch (err) {
      $("dps-status").textContent = "Disconnected";
      if (!silent) showWarning(err.message);
      else $("dps-identity").textContent = `Auto-reconnect skipped: ${err.message} (if open in another tab, disconnect there first).`;
      await refreshKnownPort();
      setConnectedUI(false);
    }
  };

  $("dps-connect").addEventListener("click", () => doConnect(null, false));
  $("dps-reconnect").addEventListener("click", async () => {
    const port = await dps.findAuthorizedPort();
    if (!port) { showWarning("No previously authorized DPS-150 port found. Click Connect DPS-150."); await refreshKnownPort(); return; }
    await doConnect(port, false);
  });

  $("dps-disconnect").addEventListener("click", async () => {
    clearTimeout(pollTimer);
    abortTrace = true;
    recording = false;
    await dps.disconnect();
    $("dps-status").textContent = "Disconnected";
    $("dps-identity").textContent = "Disconnected (output set OFF).";
    await refreshKnownPort();
    setConnectedUI(false);
  });

  if ("serial" in navigator) {
    navigator.serial.addEventListener("connect", async () => {
      await refreshKnownPort();
      if (!dps.connected && $("dps-autoreconnect")?.checked) {
        const port = await dps.findAuthorizedPort();
        if (port) await doConnect(port, true);
      }
    });
    navigator.serial.addEventListener("disconnect", async () => {
      if (dps.connected) {
        clearTimeout(pollTimer);
        abortTrace = true;
        dps.connected = false;
        dps.port = dps.reader = dps.writer = null;
        $("dps-status").textContent = "Disconnected (USB unplugged)";
        $("dps-identity").textContent = "Device unplugged.";
      }
      await refreshKnownPort();
      setConnectedUI(false);
    });
    (async () => {
      await refreshKnownPort();
      if (knownPortAvailable && $("dps-autoreconnect")?.checked) {
        const port = await dps.findAuthorizedPort();
        if (port) await doConnect(port, true);
      }
    })();
  }

  $("dps-apply").addEventListener("click", applySourceSettings);

  $("dps-on").addEventListener("click", async () => {
    showWarning("");
    const v = Number($("dps-vset").value);
    const i = Number($("dps-iset").value);
    const opp = Number($("dps-opp").value);
    const err = validateConfig(v, i, opp, dps.lastStatus?.inputVoltage);
    if (err) { showWarning(err); return; }
    try {
      await dps.setOpp(Math.min(150, Math.max(opp * 1.15, opp + 2.0)));
      await dps.setOvp(Math.min(30.5, Math.max(v * 1.25, v + 1.0)));
      await dps.setOcp(Math.min(5.1, Math.max(i * 1.5, i + 0.3)));
      await dps.setCurrent(i);
      await dps.setVoltage(v);
      await dps.setOutput(true);
      await sleep(80);
      renderStatus(await dps.readAll());
    } catch (e) { showWarning(e.message); }
  });

  $("dps-off").addEventListener("click", async () => {
    try {
      await dps.safeOff();
      await sleep(60);
      renderStatus(await dps.readAll());
    } catch (e) { showWarning(e.message); }
  });

  $("dps-rec-start").addEventListener("click", () => {
    if (!dps.connected || tracing) return;
    recording = true;
    activePlotKind = "ts";
    recStartMs = performance.now();
    recSamples = [];
    recSamples.simulated = Boolean(dps.simulated);
    if (dps.setLoadMode) dps.setLoadMode("resistive");
    $("ct-tbody").innerHTML = "";
    drawTimeSeriesPlot($("dps-plot"), []);
    $("dps-rec-status").textContent = "Recording I(t) time series...";
    $("ct-fit").textContent = "Recording I(t)...";
    setConnectedUI(true);
  });

  $("dps-rec-stop").addEventListener("click", () => {
    recording = false;
    $("dps-rec-status").textContent = `Recording stopped (${recSamples.length} samples).`;
    setConnectedUI(dps.connected);
  });

  $("dps-rec-csv").addEventListener("click", () => {
    const header = "sample,time_s,v_set,v_out,i_out_a,p_out_w,mode\n";
    const body = recSamples.map(s => `${s.idx},${s.t.toFixed(4)},${s.vSet.toFixed(4)},${s.vOut.toFixed(5)},${s.iOut.toFixed(9)},${s.pOut.toFixed(7)},${s.mode}`).join("\n");
    const blob = new Blob([header + body], { type: "text/csv" });
    const a = document.createElement("a");
    const url = URL.createObjectURL(blob);
    a.href = url;
    a.download = `dps150-timeseries-${new Date().toISOString().replace(/[:.]/g, "-")}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  });

  $("ct-abort").addEventListener("click", () => { abortTrace = true; });

  $("ct-run").addEventListener("click", async () => {
    showWarning("");
    const vStart = Number($("ct-start").value);
    const vStop = Number($("ct-stop").value);
    const steps = Math.round(Number($("ct-steps").value));
    const iMax = Number($("ct-imax").value);
    const pMax = Number($("ct-pmax").value);
    const settleMs = Math.max(200, Number($("ct-settle").value) || 250);
    if (Number($("ct-settle").value) < 200) {
      $("ct-settle").value = "200";
    }

    const err = validateConfig(Math.max(vStart, vStop), iMax, pMax, dps.lastStatus?.inputVoltage);
    if (err) { showWarning(err); return; }
    if (!Number.isInteger(steps) || steps < 3 || steps > 101) { showWarning("Steps must be 3 to 101."); return; }

    recording = false;
    tracing = true;
    abortTrace = false;
    activePlotKind = "iv";
    tracePoints = [];
    tracePoints.simulated = Boolean(dps.simulated);
    if (dps.setLoadMode) dps.setLoadMode("resistive");
    $("ct-tbody").innerHTML = "";
    drawPlot($("dps-plot"), []);
    setConnectedUI(true);
    $("ct-status").textContent = "Running curve trace...";

    try {
      await dps.safeOff();
      // Give hardware OVP/OCP/OPP headroom above compliance so CC regulates cleanly without false trips.
      await dps.setOpp(Math.min(150, Math.max(pMax * 1.15, pMax + 2.0)));
      await dps.setOvp(Math.min(30.5, Math.max(Math.max(vStart, vStop) * 1.25, Math.max(vStart, vStop) + 1.0)));
      await dps.setOcp(Math.min(5.1, Math.max(iMax * 1.5, iMax + 0.3)));
      await dps.setVoltage(vStart);
      await dps.setCurrent(iMax);
      await dps.setOutput(true);
      await sleep(150);

      let lastILim = iMax;
      for (let k = 0; k < steps; k++) {
        if (abortTrace) throw new Error("Aborted by user.");
        const vTarget = vStart + (vStop - vStart) * (k / (steps - 1));
        const iLim = Math.min(iMax, Math.max(0.01, pMax / Math.max(vTarget, 0.5)));
        if (Math.abs(iLim - lastILim) > 0.0005) {
          await dps.setCurrent(iLim);
          lastILim = iLim;
        }
        await dps.setVoltage(vTarget);
        await sleep(settleMs);
        const st = await dps.readAll();
        renderStatus(st);
        if (st.protection) throw new Error(`Protection tripped (${st.protection}) at ${vTarget.toFixed(2)} V.`);
        if (st.outputVoltage * st.outputCurrent > pMax * 1.03) {
          throw new Error(`Power cap exceeded (${(st.outputVoltage * st.outputCurrent).toFixed(2)} W > ${pMax} W).`);
        }
        const pt = { step: k, vSet: vTarget, vOut: st.outputVoltage, iOut: st.outputCurrent, pOut: st.outputPower, mode: st.mode };
        tracePoints.push(pt);
        const rStr = pt.iOut >= OPEN_CURRENT_THRESHOLD_A ? formatOhm(pt.vOut / pt.iOut) : "--";
        const tr = document.createElement("tr");
        tr.innerHTML = `<td>${k}</td><td>${pt.vSet.toFixed(3)}</td><td>${pt.vOut.toFixed(4)}</td><td>${formatCurrent(pt.iOut)}</td><td>${pt.pOut.toFixed(4)}</td><td>${rStr}</td><td>${pt.mode}</td>`;
        $("ct-tbody").appendChild(tr);
        drawPlot($("dps-plot"), tracePoints);
        $("ct-status").textContent = `Step ${k + 1}/${steps}: ${pt.vOut.toFixed(3)} V, ${formatCurrent(pt.iOut)}`;
      }

      const fit = fitResistance(tracePoints);
      if (fit.status === "ok") {
        $("ct-fit").textContent = `Fit: R = ${formatOhm(fit.rOhm)}, offset = ${(fit.offsetV * 1e3).toFixed(2)} mV, R^2 = ${fit.r2.toFixed(6)}, RMSE = ${(fit.rmseV * 1e3).toFixed(2)} mV (t = ${fit.tStat.toFixed(1)}, ${fit.nUsed}/${fit.nTotal} pts)`;
      } else if (fit.status === "open") {
        $("ct-fit").textContent = `OPEN CIRCUIT: R > ${formatOhm(fit.rFloor)} (max |I| = ${(fit.maxAbsI * 1e6).toFixed(3)} uA, t = ${fit.tStat.toFixed(2)} — below 0.30 uA / 3-sigma open-noise floor).`;
      } else {
        $("ct-fit").textContent = `Not enough valid points for resistance fit (${fit.nUsed}/${fit.nTotal}).`;
      }
      $("ct-status").textContent = "Curve trace complete; output OFF.";
    } catch (e) {
      showWarning(e.message);
      $("ct-status").textContent = `Stopped: ${e.message}`;
    } finally {
      await dps.safeOff();
      try { renderStatus(await dps.readAll()); } catch { /* ignore */ }
      tracing = false;
      setConnectedUI(dps.connected);
    }
  });

  $("ct-csv").addEventListener("click", () => {
    const header = "step,v_set,v_out,i_out_a,p_out_w,mode\n";
    const body = tracePoints.map(p => `${p.step},${p.vSet.toFixed(4)},${p.vOut.toFixed(5)},${p.iOut.toFixed(9)},${p.pOut.toFixed(7)},${p.mode}`).join("\n");
    const blob = new Blob([header + body], { type: "text/csv" });
    const a = document.createElement("a");
    const url = URL.createObjectURL(blob);
    a.href = url;
    a.download = `dps150-curve-trace-${new Date().toISOString().replace(/[:.]/g, "-")}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  });

  $("cap-abort").addEventListener("click", () => { abortTrace = true; });

  $("cap-run").addEventListener("click", async () => {
    showWarning("");
    const vTarget = Number($("cap-vtarget").value);
    const iChargeA = Math.max(0.001, (Number($("cap-icharge").value) || 1) / 1000);
    const maxTimeS = Math.max(2, Math.min(60, (Number($("cap-time").value) || 2) * 3 + 2));
    const err = validateConfig(vTarget, iChargeA, Math.max(10, vTarget * iChargeA * 2), dps.lastStatus?.inputVoltage);
    if (err) { showWarning(err); return; }

    recording = false;
    tracing = true;
    abortTrace = false;
    activePlotKind = "cap";
    lastCapFit = null;
    capSamples = [];
    capSamples.simulated = Boolean(dps.simulated);
    if (dps.setLoadMode) dps.setLoadMode("cap");
    $("ct-tbody").innerHTML = "";
    drawCapPlot($("dps-plot"), []);
    setConnectedUI(true);
    $("cap-status").textContent = "Discharging capacitor to 0 V...";

    try {
      // 1. Safe discharge to 0 V
      await dps.setOvp(Math.min(30.5, Math.max(vTarget * 1.25, vTarget + 1.0)));
      await dps.setOcp(Math.min(5.1, Math.max(iChargeA * 2.0, 0.5)));
      await dps.setOpp(Math.min(150, Math.max(vTarget * iChargeA * 2.0, 10.0)));
      await dps.setCurrent(Math.min(0.5, Math.max(0.05, iChargeA)));
      await dps.setVoltage(0);
      await dps.setOutput(true);
      for (let d = 0; d < 12; d++) {
        if (abortTrace) throw new Error("Aborted by user.");
        await sleep(120);
        const st0 = await dps.readAll();
        renderStatus(st0);
        if (st0.outputVoltage < 0.05) break;
      }

      // 2. Measure steady-state zero-current offset at 0 V, then charge at I_charge
      const stZero = await dps.readAll();
      const iZeroA = stZero.outputCurrent;
      $("cap-status").textContent = `Charging at ${(iChargeA * 1e3).toFixed(1)} mA to ${vTarget.toFixed(1)} V...`;
      await dps.setCurrent(iChargeA);
      const t0 = performance.now();
      await dps.setVoltage(vTarget);

      let idx = 0;
      while (true) {
        if (abortTrace) throw new Error("Aborted by user.");
        const st = await dps.readAll();
        const t = (performance.now() - t0) / 1000;
        renderStatus(st);
        if (st.protection) throw new Error(`Protection tripped (${st.protection}) during charge.`);
        const s = { idx: idx++, t, vOut: st.outputVoltage, iOut: st.outputCurrent, mode: st.mode };
        capSamples.push(s);
        const tr = document.createElement("tr");
        tr.innerHTML = `<td>${s.idx}</td><td>${s.t.toFixed(3)} s</td><td>${s.vOut.toFixed(4)}</td><td>${formatCurrent(s.iOut)}</td><td>${(s.vOut * s.iOut).toFixed(4)}</td><td>--</td><td>${s.mode}</td>`;
        $("ct-tbody").appendChild(tr);
        drawCapPlot($("dps-plot"), capSamples);
        $("cap-status").textContent = `t = ${s.t.toFixed(2)} s | Vout = ${s.vOut.toFixed(3)} V | Iout = ${(s.iOut * 1e3).toFixed(2)} mA [${s.mode}]`;
        if (st.outputVoltage >= vTarget * 0.96 || t >= maxTimeS) break;
      }

      // Measure post-charge steady-state leakage / zero-current offset at V_target (CV)
      await sleep(300);
      const stFinal = await dps.readAll();
      const iOffset = Math.max(iZeroA, stFinal.outputCurrent);

      const fit = fitCapacitance(capSamples, vTarget, iChargeA, iOffset);
      lastCapFit = fit;
      drawCapPlot($("dps-plot"), capSamples, fit);
      if (fit.status === "ok") {
        const msg = `Capacitance: C = ${formatCap(fit.cFarads)} | dV/dt = ${fit.slopeVPerS.toFixed(3)} V/s | I_net = ${(fit.iUsed * 1e3).toFixed(2)} mA (I_meas ${(fit.iMeasMean * 1e3).toFixed(2)} mA − offset ${(fit.iZeroA * 1e3).toFixed(2)} mA) | R^2 = ${fit.r2.toFixed(5)} (${fit.nUsed}/${fit.nTotal} pts)`;
        $("ct-fit").textContent = msg;
        $("cap-status").textContent = "Complete; discharging back to 0 V and turning OFF.";
      } else {
        $("ct-fit").textContent = `Capacitance fit failed (${fit.status}, ${fit.nUsed}/${fit.nTotal} ramp pts). Try lower charge current or higher target voltage.`;
        $("cap-status").textContent = "Fit failed; discharging back to 0 V.";
      }
    } catch (e) {
      showWarning(e.message);
      $("cap-status").textContent = `Stopped: ${e.message}`;
    } finally {
      try {
        await dps.setVoltage(0);
        await sleep(400);
        await dps.setOutput(false);
        if (dps.setLoadMode) dps.setLoadMode("resistive");
        renderStatus(await dps.readAll());
      } catch { /* ignore */ }
      tracing = false;
      setConnectedUI(dps.connected);
    }
  });

  $("cap-csv").addEventListener("click", () => {
    const header = "sample,time_s,v_out,i_out,mode\n";
    const body = capSamples.map(s => `${s.idx},${s.t.toFixed(4)},${s.vOut.toFixed(5)},${s.iOut.toFixed(5)},${s.mode}`).join("\n");
    const blob = new Blob([header + body], { type: "text/csv" });
    const a = document.createElement("a");
    const url = URL.createObjectURL(blob);
    a.href = url;
    a.download = `dps150-capacitance-${new Date().toISOString().replace(/[:.]/g, "-")}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  });

  const THEME_KEY = "firefly.dps150.theme";
  const redrawActivePlot = () => {
    if (activePlotKind === "ts") {
      drawTimeSeriesPlot($("dps-plot"), recSamples);
    } else if (activePlotKind === "cap") {
      drawCapPlot($("dps-plot"), capSamples, lastCapFit);
    } else {
      drawPlot($("dps-plot"), tracePoints);
    }
  };
  const syncThemeButton = () => {
    if ($("dps-theme")) $("dps-theme").textContent = isLightTheme() ? "Dark mode" : "Light mode";
  };
  const savedTheme = localStorage.getItem(THEME_KEY);
  if (savedTheme === "light" || savedTheme === "dark") {
    document.documentElement.setAttribute("data-theme", savedTheme);
  }
  syncThemeButton();
  if ($("dps-theme")) {
    $("dps-theme").addEventListener("click", () => {
      const next = isLightTheme() ? "dark" : "light";
      document.documentElement.setAttribute("data-theme", next);
      localStorage.setItem(THEME_KEY, next);
      syncThemeButton();
      redrawActivePlot();
    });
  }
  if (window.matchMedia) {
    window.matchMedia("(prefers-color-scheme: light)").addEventListener("change", () => {
      syncThemeButton();
      redrawActivePlot();
    });
  }

  if ($("dps-demo")) {
    $("dps-demo").addEventListener("click", async () => {
      const enabling = document.body.dataset.demo !== "true";
      clearTimeout(pollTimer);
      abortTrace = true;
      recording = false;
      await dps.disconnect().catch(() => {});
      if (enabling) {
        demoSnapshot = {
          vset: $("dps-vset").value,
          iset: $("dps-iset").value,
          ctStop: $("ct-stop").value,
          ctImax: $("ct-imax").value,
        };
        document.body.dataset.demo = "true";
        $("dps-demo").setAttribute("aria-pressed", "true");
        $("dps-demo").textContent = "Exit Demo Mode";
        $("dps-demo-banner").hidden = false;
        dps = virtualDps;
        $("dps-vset").value = "3.30";
        $("dps-vset").dispatchEvent(new Event("input"));
        $("dps-iset").value = "0.020";
        $("dps-iset").dispatchEvent(new Event("input"));
        $("ct-stop").value = "3.30";
        $("ct-imax").value = "0.020";
        await doConnect(null, false);
        redrawActivePlot();
      } else {
        delete document.body.dataset.demo;
        $("dps-demo").setAttribute("aria-pressed", "false");
        $("dps-demo").textContent = "Demo Mode";
        $("dps-demo-banner").hidden = true;
        dps = realDps;
        if (demoSnapshot) {
          $("dps-vset").value = demoSnapshot.vset;
          $("dps-vset").dispatchEvent(new Event("input"));
          $("dps-iset").value = demoSnapshot.iset;
          $("dps-iset").dispatchEvent(new Event("input"));
          $("ct-stop").value = demoSnapshot.ctStop;
          $("ct-imax").value = demoSnapshot.ctImax;
          demoSnapshot = null;
        }
        $("dps-status").textContent = "Disconnected";
        $("dps-identity").textContent = "Not connected.";
        await refreshKnownPort();
        setConnectedUI(false);
        redrawActivePlot();
      }
    });
  }

  window.addEventListener("beforeunload", () => { dps.disconnect(); });
  drawPlot($("dps-plot"), []);
  window.dps150Ready = true;
}
