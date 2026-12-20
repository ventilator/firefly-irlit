// Keithley 2401 SourceMeter WebSerial driver (57600 8-N-1, LF termination).
// Follows bench-verified timing rules: 15 ms delay after *RST, explicit :SOUR:FUNC VOLT,
// :SOUR:VOLT:MODE FIXED, and :SENS:CURR:RANG:AUTO ON so compliance never clips silently.

import { SerialByteChannel, selectWebSerialPort, sleep } from "./serial-line.js";

const KEITHLEY_MODEL = "MODEL 2401";
const FTDI_VID = 0x0403;

function isClose(a, b, relTol = 1e-4, absTol = 1e-6) {
  return Math.abs(a - b) <= Math.max(relTol * Math.max(Math.abs(a), Math.abs(b)), absTol);
}

export class Keithley2401WebSerial {
  constructor(port) {
    this.rawPort = port;
    this.channel = new SerialByteChannel(port, { baudRate: 57600, dataBits: 8, stopBits: 1, parity: "none" });
    this.port = "WebSerial (K2401)";
    this.identity = null;
  }

  async open() {
    await this.channel.open();
    await sleep(80);
  }

  async write(command) {
    await this.channel.enqueue(() => this.channel.writeLine(command, "\n"));
  }

  async query(command, timeoutMs = 2000) {
    return await this.channel.queryLine(command, timeoutMs, "\n");
  }

  async identify() {
    this.channel.drainInput();
    this.identity = await this.query("*IDN?");
    const fields = this.identity.split(",").map((s) => s.trim());
    if (fields.length < 2 || fields[1] !== KEITHLEY_MODEL) {
      throw new Error(`Not a Keithley 2401 (${KEITHLEY_MODEL}): ${this.identity}`);
    }
    return this.identity;
  }

  async check() {
    const error = await this.query(":SYST:ERR?");
    const code = error.split(",")[0].trim();
    if (code !== "0" && code !== "+0") {
      throw new Error(`SMU SCPI error: ${error}`);
    }
  }

  async output(enabled) {
    const before = performance.now() / 1000;
    await this.write(enabled ? ":OUTP ON" : ":OUTP OFF");
    const reply = await this.query(":OUTP?");
    const after = performance.now() / 1000;
    const valid = enabled ? ["1", "+1"] : ["0", "+0"];
    if (!valid.includes(reply)) {
      throw new Error(`SMU output state not confirmed: ${reply}`);
    }
    return [(before + after) / 2, after - before];
  }

  async configure(current, voltage) {
    await this.output(false);
    await this.write("*RST");
    await sleep(15); // Verified >=5 ms post-*RST parser reboot settle time.
    const rangeV = Math.max(Math.abs(voltage), 0.2);
    const setup = [
      "*CLS",
      "SYST:BEEP:STAT 0",
      ":SOUR:FUNC VOLT",
      ":SOUR:VOLT:MODE FIXED",
      ":SOUR:VOLT:RANG:AUTO OFF",
      `:SOUR:VOLT:RANG ${Number(rangeV.toPrecision(8))}`,
      ":SOUR:VOLT 0",
      ":SOUR:DEL:AUTO OFF",
      ":SOUR:DEL 0",
      ":SENS:FUNC 'VOLT','CURR'",
      ":SENS:VOLT:RANG:AUTO ON",
      ":SENS:CURR:RANG:AUTO ON",
      `:SENS:CURR:PROT ${Number(current.toPrecision(8))}`,
      ":SYST:RSEN OFF",
      ":SENS:VOLT:NPLC 0.1",
      ":SENS:CURR:NPLC 0.1",
      ":TRIG:COUN 1",
      ":ARM:COUN 1",
      ":FORM:ELEM VOLT,CURR",
    ];
    for (const cmd of setup) await this.write(cmd);
    await this.check();
    const programmed = Number(await this.query(":SOUR:VOLT?"));
    const compliance = Number(await this.query(":SENS:CURR:PROT?"));
    const func = (await this.query(":SOUR:FUNC?")).replace(/^['"]|['"]$/g, "");
    if (func !== "VOLT" || !isClose(programmed, 0, 0, 1e-6) || !isClose(compliance, current, 1e-4, 1e-9)) {
      throw new Error("SMU source/compliance readback differs from requested settings.");
    }
  }

  async setVoltage(voltage) {
    const before = performance.now() / 1000;
    await this.write(`:SOUR:VOLT ${Number(voltage.toPrecision(8))}`);
    const reply = Number(await this.query(":SOUR:VOLT?"));
    const after = performance.now() / 1000;
    if (!isClose(reply, voltage, 1e-4, 1e-6)) {
      throw new Error(`SMU voltage setpoint not confirmed: ${reply}, requested ${voltage}.`);
    }
    return [(before + after) / 2, after - before];
  }

  async measure() {
    const reply = await this.query(":READ?", 3000);
    const parts = reply.split(",");
    if (parts.length !== 2) throw new Error(`Expected SMU VOLT,CURR readback, got: ${reply}`);
    const voltage = Number(parts[0]);
    const current = Number(parts[1]);
    if (!Number.isFinite(voltage) || !Number.isFinite(current) || Math.abs(voltage) >= 1e6 || Math.abs(current) >= 1e6) {
      throw new Error("Invalid or overrange electrical reading.");
    }
    await this.check();
    return [voltage, current];
  }

  async releaseLocal() {
    await this.write(":SYST:LOC");
  }

  async close() {
    try {
      await this.write(":OUTP OFF");
      await this.releaseLocal();
    } catch { /* best-effort safe-OFF */ }
    await this.channel.close();
  }
}

export async function connectK2401(portOverride = null) {
  const port = portOverride || await selectWebSerialPort([{ usbVendorId: FTDI_VID }]).catch(() => selectWebSerialPort());
  const dev = new Keithley2401WebSerial(port);
  try {
    await dev.open();
    await dev.identify();
    return dev;
  } catch (error) {
    await dev.close();
    throw error;
  }
}
