// FNIRSI DPS-150 / DPS-150P WebSerial excitation driver implementing Firefly's lock-in source contract.
// Reuses bench-verified packet framing and status parsing from ../dps150.js.

import { checksum, buildPacket, float32Bytes, parseFullDump } from "../dps150.js";
import { SerialByteChannel, selectWebSerialPort, sleep } from "./serial-line.js";

const DPS150_VID = 0x2E3C;
const DPS150_PID = 0x5740;
const HEADER_RX = 0xF0;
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

const ascii = new TextDecoder("ascii");

function formatProtectionError(prot, inputVoltage) {
  if (prot === "LVP") {
    return `DPS-150P low-voltage protection (LVP, input ${inputVoltage.toFixed(2)} V): connect USB-C PD or DC barrel jack upstream power.`;
  }
  return `DPS-150P ${prot} protection active; output is off.`;
}

export class Dps150WebSerialSource {
  constructor(port) {
    this.rawPort = port;
    this.channel = new SerialByteChannel(port, {
      baudRate: 115200,
      dataBits: 8,
      stopBits: 1,
      parity: "none",
      signals: { dataTerminalReady: false, requestToSend: true },
    });
    this.port = "WebSerial (DPS-150)";
    this.identity = null;
    this.model = null;
    this._sessionOpen = false;
  }

  async _openSessionRaw() {
    if (this._sessionOpen) return;
    await this.channel.writeBytes(buildPacket(CMD_SESSION, 0, 1));
    await sleep(60);
    await this.channel.writeBytes(buildPacket(CMD_BAUD, 0, 5));
    await sleep(60);
    this.channel.drainInput();
    this._sessionOpen = true;
  }

  async open() {
    await this.channel.open();
    await this.channel.enqueue(() => this._openSessionRaw());
  }

  async releaseLocal() {
    await this.channel.enqueue(async () => {
      if (!this._sessionOpen) return;
      await this.channel.writeBytes(buildPacket(CMD_SESSION, 0, 0));
      this._sessionOpen = false;
    });
  }

  async _readRegisterPacket(expectedReg, timeoutMs = 1500) {
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
      const b0 = await this.channel.readExact(1, Math.max(50, deadline - performance.now()));
      if (b0[0] !== HEADER_RX) continue;
      const hdr = await this.channel.readExact(3, 500);
      if (hdr[0] !== CMD_GET) continue;
      const reg = hdr[1];
      const len = hdr[2];
      const rest = await this.channel.readExact(len + 1, 800);
      const payload = rest.subarray(0, len);
      const rxCrc = rest[len];
      if (checksum(reg, payload) !== rxCrc) continue;
      if (reg === expectedReg) return payload;
    }
    throw new Error(`DPS-150 timeout waiting for register 0x${expectedReg.toString(16)}.`);
  }

  async queryRegister(reg, timeoutMs = 1500) {
    return await this.channel.enqueue(async () => {
      await this._openSessionRaw();
      await this.channel.writeBytes(buildPacket(CMD_GET, reg, 0));
      return await this._readRegisterPacket(reg, timeoutMs);
    });
  }

  async setRegister(reg, data) {
    await this.channel.enqueue(async () => {
      await this._openSessionRaw();
      await this.channel.writeBytes(buildPacket(CMD_SET, reg, data));
    });
  }

  async readStatus() {
    const dump = await this.queryRegister(REG_ALL, 1800);
    return parseFullDump(dump);
  }

  async identify() {
    const model = ascii.decode(await this.queryRegister(REG_MODEL)).replace(/\0/g, "").trim();
    if (!model.startsWith("DPS-150")) {
      throw new Error(`Not an FNIRSI DPS-150/DPS-150P: ${model}`);
    }
    const hw = ascii.decode(await this.queryRegister(REG_HW)).replace(/\0/g, "").trim();
    const fw = ascii.decode(await this.queryRegister(REG_FW)).replace(/\0/g, "").trim();
    this.model = model;
    this.identity = `FNIRSI,${model},${hw},${fw}`;
    return this.identity;
  }

  async check() {
    const status = await this.readStatus();
    if (status.protection) {
      throw new Error(formatProtectionError(status.protection, status.inputVoltage));
    }
    if (status.inputVoltage < 4.5) {
      throw new Error(`DPS-150P upstream input voltage too low (${status.inputVoltage.toFixed(2)} V): connect USB-C PD or DC barrel jack.`);
    }
    return status;
  }

  async output(enabled) {
    const before = performance.now() / 1000;
    await this.setRegister(REG_OUTPUT, enabled ? 1 : 0);
    const status = await this.readStatus();
    const after = performance.now() / 1000;
    if (status.protection) {
      throw new Error(formatProtectionError(status.protection, status.inputVoltage));
    }
    if (status.outputEnabled !== enabled) {
      throw new Error(`DPS-150 output state not confirmed (expected ${enabled ? "ON" : "OFF"}).`);
    }
    return [(before + after) / 2, after - before];
  }

  async configure(current, voltage) {
    if (voltage < 0 || voltage > 30 || current < 0.001 || current > 5) {
      throw new Error(`DPS-150 sources 0-30 V at 0.001-5 A; ${voltage} V / ${current} A requested.`);
    }
    await this.output(false);
    const status = await this.check();
    if (voltage > status.inputVoltage - 0.15) {
      throw new Error(`Requested ${voltage} V exceeds DPS-150 upstream input (${status.inputVoltage.toFixed(2)} V). Connect higher-voltage USB-C PD or DC barrel jack.`);
    }
    const ovp = Math.min(30.5, Math.max(voltage * 1.2, 2.0));
    const ocp = Math.min(5.1, Math.max(current * 1.2 + 0.02, 0.05));
    const opp = Math.min(150.0, Math.max(ovp * ocp * 1.1, 5.0));
    await this.setRegister(REG_V_SET, float32Bytes(0));
    await this.setRegister(REG_I_SET, float32Bytes(current));
    await this.setRegister(REG_OVP, float32Bytes(ovp));
    await this.setRegister(REG_OCP, float32Bytes(ocp));
    await this.setRegister(REG_OPP, float32Bytes(opp));
    const verify = await this.readStatus();
    if (Math.abs(verify.setVoltage) > 0.02 || Math.abs(verify.setCurrent - current) > 0.02) {
      throw new Error("DPS-150 voltage or current-limit readback differs from requested settings.");
    }
  }

  async setVoltage(voltage) {
    if (voltage < 0 || voltage > 30) throw new Error(`Setpoint ${voltage} V outside 0-30 V.`);
    const before = performance.now() / 1000;
    await this.setRegister(REG_V_SET, float32Bytes(voltage));
    const status = await this.readStatus();
    const after = performance.now() / 1000;
    if (status.protection) {
      throw new Error(formatProtectionError(status.protection, status.inputVoltage));
    }
    if (Math.abs(status.setVoltage - voltage) > 0.02) {
      throw new Error(`DPS-150 setpoint not confirmed: ${status.setVoltage.toFixed(3)} V vs ${voltage} V.`);
    }
    return [(before + after) / 2, after - before];
  }

  async measure() {
    const status = await this.check();
    return [status.outputVoltage, status.outputCurrent];
  }

  async close() {
    try {
      await this.setRegister(REG_OUTPUT, 0);
      await this.releaseLocal();
    } catch { /* ignore */ }
    await this.channel.close();
  }
}

export async function connectDps150(portOverride = null) {
  const port = portOverride || await selectWebSerialPort([{ usbVendorId: DPS150_VID, usbProductId: DPS150_PID }]);
  const dev = new Dps150WebSerialSource(port);
  try {
    await dev.open();
    await dev.identify();
    return dev;
  } catch (error) {
    await dev.close();
    throw error;
  }
}
