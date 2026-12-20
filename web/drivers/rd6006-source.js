// Riden RD6006 / RD6006P Modbus-RTU WebSerial driver (115200 8-N-1, CH340 VID 0x1A86).

import { SerialByteChannel, selectWebSerialPort } from "./serial-line.js";

const CH340_VID = 0x1A86;
const REG_ID = 0;
const REG_V_SET = 8;
const REG_I_SET = 9;
const REG_V_OUT = 10;
const REG_I_OUT = 11;
const REG_V_IN = 14;
const REG_PROTECT = 16;
const REG_OUTPUT = 18;
const REG_OVP = 82;
const REG_OCP = 83;

export function modbusCrc(bytes) {
  let crc = 0xFFFF;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i];
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 1) ? ((crc >>> 1) ^ 0xA001) : (crc >>> 1);
    }
  }
  return new Uint8Array([crc & 0xFF, (crc >>> 8) & 0xFF]);
}

function modelSpec(modelId) {
  if (modelId >= 60060 && modelId <= 60064) return ["RD6006", 0.01, 0.001];
  if (modelId === 60065) return ["RD6006P", 0.001, 0.0001];
  return null;
}

export class RidenWebSerial {
  constructor(port, address = 1) {
    this.rawPort = port;
    this.address = address;
    this.channel = new SerialByteChannel(port, { baudRate: 115200, dataBits: 8, stopBits: 1, parity: "none" });
    this.port = "WebSerial (RD6006)";
    this.identity = null;
    this.model = null;
    this.voltStep = null;
    this.ampStep = null;
  }

  async open() {
    await this.channel.open();
  }

  async _transact(pdu, replyLength) {
    return await this.channel.enqueue(async () => {
      const body = new Uint8Array(1 + pdu.length);
      body[0] = this.address;
      body.set(pdu, 1);
      const crc = modbusCrc(body);
      const frame = new Uint8Array(body.length + 2);
      frame.set(body, 0);
      frame.set(crc, body.length);
      this.channel.drainInput();
      await this.channel.writeBytes(frame);
      const head = await this.channel.readExact(5, 1000);
      if (head[1] === (pdu[0] | 0x80)) {
        const excCrc = modbusCrc(head.subarray(0, 3));
        if (excCrc[0] !== head[3] || excCrc[1] !== head[4]) {
          throw new Error("Riden exception reply has a bad checksum.");
        }
        throw new Error(`Riden rejected function 0x${pdu[0].toString(16)}: Modbus exception ${head[2]}.`);
      }
      const tail = replyLength > 5 ? await this.channel.readExact(replyLength - 5, 1000) : new Uint8Array(0);
      const reply = new Uint8Array(replyLength);
      reply.set(head, 0);
      reply.set(tail, 5);
      const expected = modbusCrc(reply.subarray(0, replyLength - 2));
      if (expected[0] !== reply[replyLength - 2] || expected[1] !== reply[replyLength - 1]) {
        throw new Error("Riden reply has a bad checksum.");
      }
      if (reply[0] !== this.address || reply[1] !== pdu[0]) {
        throw new Error("Unexpected Riden reply header.");
      }
      return reply;
    });
  }

  async readRegisters(register, count = 1) {
    const pdu = new Uint8Array([0x03, (register >> 8) & 0xFF, register & 0xFF, (count >> 8) & 0xFF, count & 0xFF]);
    const reply = await this._transact(pdu, 5 + 2 * count);
    if (reply[2] !== 2 * count) throw new Error(`Riden returned ${reply[2]} bytes, expected ${2 * count}.`);
    const dv = new DataView(reply.buffer, reply.byteOffset + 3, 2 * count);
    const values = [];
    for (let i = 0; i < count; i++) values.push(dv.getUint16(i * 2, false));
    return values;
  }

  async writeRegister(register, rawValue) {
    const val = Math.round(rawValue);
    if (val < 0 || val > 0xFFFF) throw new Error(`Riden register value ${val} out of range.`);
    const pdu = new Uint8Array([0x06, (register >> 8) & 0xFF, register & 0xFF, (val >> 8) & 0xFF, val & 0xFF]);
    const reply = await this._transact(pdu, 8);
    for (let i = 0; i < 5; i++) {
      if (reply[1 + i] !== pdu[i]) throw new Error(`Riden did not echo write to register ${register}.`);
    }
  }

  async identify() {
    const [modelId, sHi, sLo, fw] = await this.readRegisters(REG_ID, 4);
    const spec = modelSpec(modelId);
    if (!spec) throw new Error(`Not a supported Riden RD6006/RD6006P (model register ${modelId}).`);
    [this.model, this.voltStep, this.ampStep] = spec;
    const serialNum = ((sHi << 16) >>> 0) + sLo;
    this.identity = `Riden,${this.model},${serialNum},${(fw / 100).toFixed(2)}`;
    return this.identity;
  }

  async check() {
    const [prot] = await this.readRegisters(REG_PROTECT, 1);
    if (prot) {
      const kind = prot === 1 ? "over-voltage (OVP)" : prot === 2 ? "over-current (OCP)" : `code ${prot}`;
      throw new Error(`Riden ${kind} protection tripped; output is off.`);
    }
  }

  async output(enabled) {
    const before = performance.now() / 1000;
    await this.writeRegister(REG_OUTPUT, enabled ? 1 : 0);
    const [reply] = await this.readRegisters(REG_OUTPUT, 1);
    const after = performance.now() / 1000;
    if (reply !== (enabled ? 1 : 0)) throw new Error(`Riden output state not confirmed: ${reply}`);
    return [(before + after) / 2, after - before];
  }

  async configure(current, voltage) {
    if (!this.voltStep) await this.identify();
    if (voltage < 0 || voltage > 60 || current < 0.001 || current > 6) {
      throw new Error(`Riden ${this.model} sources 0-60 V at 0.001-6 A; ${voltage} V / ${current} A requested.`);
    }
    await this.output(false);
    const [vInRaw] = await this.readRegisters(REG_V_IN, 1);
    const supply = vInRaw * 0.01;
    if (voltage > supply / 1.1) {
      throw new Error(`Riden input is ${supply.toFixed(2)} V; ${voltage} V needs at least ${(voltage * 1.1).toFixed(2)} V input.`);
    }
    const protV = Math.min(62, Math.max(voltage * 1.2, 1.0));
    const protI = Math.min(6.2, current * 1.2 + 0.01);
    await this.writeRegister(REG_V_SET, 0);
    await this.writeRegister(REG_I_SET, current / this.ampStep);
    await this.writeRegister(REG_OVP, protV / this.voltStep);
    await this.writeRegister(REG_OCP, protI / this.ampStep);
    const [programmed, limit] = await this.readRegisters(REG_V_SET, 2);
    const [ovp, ocp] = await this.readRegisters(REG_OVP, 2);
    if (programmed !== 0
        || Math.abs(limit * this.ampStep - current) > this.ampStep + 1e-9
        || Math.abs(ovp * this.voltStep - protV) > this.voltStep + 1e-9
        || Math.abs(ocp * this.ampStep - protI) > this.ampStep + 1e-9) {
      throw new Error("Riden source, current-limit or OVP/OCP readback differs from requested settings.");
    }
  }

  async setVoltage(voltage) {
    if (!this.voltStep) await this.identify();
    if (voltage < 0 || voltage > 60) throw new Error(`Setpoint ${voltage} V outside 0-60 V.`);
    const before = performance.now() / 1000;
    await this.writeRegister(REG_V_SET, voltage / this.voltStep);
    const [raw] = await this.readRegisters(REG_V_SET, 1);
    const reply = raw * this.voltStep;
    const after = performance.now() / 1000;
    if (Math.abs(reply - voltage) > this.voltStep + 1e-9) {
      throw new Error(`Riden voltage setpoint not confirmed: ${reply}, requested ${voltage}.`);
    }
    return [(before + after) / 2, after - before];
  }

  async measure() {
    if (!this.voltStep) await this.identify();
    const regs = await this.readRegisters(REG_V_OUT, REG_PROTECT - REG_V_OUT + 1);
    const voltage = regs[0] * this.voltStep;
    const current = regs[REG_I_OUT - REG_V_OUT] * this.ampStep;
    const prot = regs[regs.length - 1];
    if (prot) throw new Error(`Riden protection tripped (code ${prot}); output is off.`);
    return [voltage, current];
  }

  async close() {
    try { await this.writeRegister(REG_OUTPUT, 0); } catch { /* ignore */ }
    await this.channel.close();
  }
}

export async function connectRiden(portOverride = null) {
  const port = portOverride || await selectWebSerialPort([{ usbVendorId: CH340_VID }]).catch(() => selectWebSerialPort());
  const dev = new RidenWebSerial(port);
  try {
    await dev.open();
    await dev.identify();
    return dev;
  } catch (error) {
    await dev.close();
    throw error;
  }
}
