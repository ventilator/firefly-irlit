// Keysight / Agilent E3640A single-output bench supply over RS-232 WebSerial (9600 8-N-2, DTR).

import { SerialByteChannel, selectWebSerialPort, sleep } from "./serial-line.js";

const E3640A_MODEL = "E3640A";
const RANGES = [
  ["P8V", 8.0, 3.0, 10.0],
  ["P20V", 20.0, 1.5, 22.0],
];

function isClose(a, b, relTol = 1e-3, absTol = 1e-4) {
  return Math.abs(a - b) <= Math.max(relTol * Math.max(Math.abs(a), Math.abs(b)), absTol);
}

export class E3640AWebSerial {
  constructor(port) {
    this.rawPort = port;
    this.channel = new SerialByteChannel(port, {
      baudRate: 9600,
      dataBits: 8,
      stopBits: 2,
      parity: "none",
      signals: { dataTerminalReady: true, requestToSend: true },
    });
    this.port = "WebSerial (E3640A)";
    this.identity = null;
    this.maxVoltage = 20.0;
    this._localReleased = false;
  }

  async open() {
    await this.channel.open();
    await sleep(80);
  }

  async write(command) {
    await this.channel.enqueue(() => this.channel.writeLine(command, "\n"));
  }

  async _ensureRemote() {
    if (this._localReleased) {
      await this.write("SYST:REM");
      this._localReleased = false;
    }
  }

  async releaseLocal() {
    await this.write("SYST:LOC");
    this._localReleased = true;
  }

  async query(command, timeoutMs = 3000) {
    return await this.channel.queryLine(command, timeoutMs, "\n");
  }

  async number(command) {
    const reply = await this.query(command);
    const val = Number(reply);
    if (!Number.isFinite(val)) throw new Error(`Unreadable E3640A reply to ${command}: ${reply}`);
    return val;
  }

  async identify() {
    this.channel.drainInput();
    await this.write("SYST:REM");
    this._localReleased = false;
    this.identity = await this.query("*IDN?");
    const fields = this.identity.split(",").map((s) => s.trim());
    if (fields.length < 3 || fields[1].toUpperCase() !== E3640A_MODEL) {
      throw new Error(`Not a Keysight ${E3640A_MODEL}: ${this.identity}`);
    }
    return this.identity;
  }

  async check() {
    await this._ensureRemote();
    const error = await this.query("SYST:ERR?");
    const code = error.split(",")[0].trim();
    if (code !== "0" && code !== "+0") {
      throw new Error(`Power supply SCPI error: ${error}`);
    }
  }

  async output(enabled) {
    await this._ensureRemote();
    const before = performance.now() / 1000;
    await this.write(enabled ? "OUTP ON" : "OUTP OFF");
    const reply = await this.query("OUTP?");
    const after = performance.now() / 1000;
    const valid = enabled ? ["1", "+1"] : ["0", "+0"];
    if (!valid.includes(reply)) throw new Error(`Power supply output state not confirmed: ${reply}`);
    return [(before + after) / 2, after - before];
  }

  _range(current, voltage) {
    for (const [name, maxV, maxI, prot] of RANGES) {
      if (voltage >= 0 && voltage <= maxV && current >= 0.001 && current <= maxI) {
        return [name, maxV, prot];
      }
    }
    throw new Error(`Keysight E3640A sources 0-8 V up to 3 A or 0-20 V up to 1.5 A; ${voltage} V / ${current} A requested.`);
  }

  async configure(current, voltage) {
    const [name, maxV, highest] = this._range(current, voltage);
    await this._ensureRemote();
    await this.output(false);
    await this.write("*RST");
    await sleep(60);
    const protection = Math.min(highest, Math.max(voltage * 1.2, 1.0));
    for (const cmd of [
      "*CLS",
      `VOLT:RANG ${name}`,
      "VOLT 0",
      `CURR ${Number(current.toPrecision(6))}`,
      `VOLT:PROT ${Number(protection.toPrecision(6))}`,
      "VOLT:PROT:STAT ON",
      "VOLT:PROT:CLE",
    ]) {
      await this.write(cmd);
    }
    await this.check();
    this.maxVoltage = maxV;
    const rName = await this.query("VOLT:RANG?");
    const protStat = await this.query("VOLT:PROT:STAT?");
    const programmed = await this.number("VOLT?");
    const limit = await this.number("CURR?");
    const armed = await this.number("VOLT:PROT?");
    if (rName !== name || !["1", "+1"].includes(protStat)
        || !isClose(programmed, 0, 0, 1e-4)
        || !isClose(limit, current, 1e-3, 1e-4)
        || !isClose(armed, protection, 1e-3, 1e-3)) {
      throw new Error("E3640A range, source, current-limit or OVP readback differs from requested settings.");
    }
  }

  async setVoltage(voltage) {
    if (voltage < 0 || voltage > this.maxVoltage) {
      throw new Error(`Setpoint ${voltage} V is outside the 0 to ${this.maxVoltage} V range.`);
    }
    await this._ensureRemote();
    const before = performance.now() / 1000;
    await this.write(`VOLT ${Number(voltage.toPrecision(6))}`);
    const reply = await this.number("VOLT?");
    const after = performance.now() / 1000;
    if (!isClose(reply, voltage, 1e-3, 1e-3)) {
      throw new Error(`Power supply voltage setpoint not confirmed: ${reply}, requested ${voltage}.`);
    }
    return [(before + after) / 2, after - before];
  }

  async measure() {
    await this._ensureRemote();
    const voltage = await this.number("MEAS:VOLT?");
    const current = await this.number("MEAS:CURR?");
    if (!Number.isFinite(voltage) || !Number.isFinite(current) || Math.abs(voltage) >= 1e6 || Math.abs(current) >= 1e6) {
      throw new Error("Invalid or overrange electrical reading.");
    }
    await this.check();
    return [voltage, current];
  }

  async close() {
    try {
      await this.write("OUTP OFF");
      await this.releaseLocal();
    } catch { /* ignore */ }
    await this.channel.close();
  }
}

export async function connectE3640A(portOverride = null) {
  const port = portOverride || await selectWebSerialPort();
  const dev = new E3640AWebSerial(port);
  try {
    await dev.open();
    await dev.identify();
    return dev;
  } catch (error) {
    await dev.close();
    throw error;
  }
}
