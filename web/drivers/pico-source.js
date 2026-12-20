// Firefly PicoSwitch WebSerial driver (Raspberry Pi Pico USB CDC, VID 0x2E8A, 115200 8-N-1).

import { SerialByteChannel, selectWebSerialPort, sleep } from "./serial-line.js";

const PICO_VID = 0x2E8A;
const NOMINAL_VOLTAGE = 5.0;
const MAX_CURRENT = 0.5;

export class PicoSwitchWebSerial {
  constructor(port) {
    this.rawPort = port;
    this.channel = new SerialByteChannel(port, { baudRate: 115200, dataBits: 8, stopBits: 1, parity: "none" });
    const info = typeof port?.getInfo === "function" ? port.getInfo() : null;
    this.port = info?.transport === "ble"
      ? `Bluetooth LE (${info.name || "PicoSwitch"})`
      : info?.transport === "websocket"
        ? `Wi-Fi (${info.url})`
        : "WebSerial (PicoSwitch)";
    this.identity = null;
  }

  async open() {
    await this.channel.open();
    const info = typeof this.rawPort?.getInfo === "function" ? this.rawPort.getInfo() : null;
    if (info?.transport === "ble") {
      this.port = `Bluetooth LE (${info.name || "PicoSwitch"})`;
    }
    await sleep(50);
  }

  async write(command) {
    await this.channel.enqueue(() => this.channel.writeLine(command, "\n"));
  }

  async query(command, timeoutMs = 1500) {
    return await this.channel.queryLine(command, timeoutMs, "\n");
  }

  async number(command) {
    const reply = await this.query(command);
    const val = Number(reply);
    if (!Number.isFinite(val)) throw new Error(`Unreadable PicoSwitch reply to ${command}: ${reply}`);
    return val;
  }

  async identify() {
    this.channel.drainInput();
    await this.write("");
    await sleep(50);
    this.channel.drainInput();
    this.identity = await this.query("*IDN?");
    const fields = this.identity.split(",").map((s) => s.trim());
    if (fields.length < 4 || fields[0] !== "Firefly" || fields[1] !== "PicoSwitch") {
      throw new Error(`Not a Firefly PicoSwitch (install firmware first): ${this.identity}`);
    }
    return this.identity;
  }

  async check() {
    const error = await this.query("SYST:ERR?");
    const code = error.split(",")[0].trim();
    if (code !== "0" && code !== "+0") throw new Error(`PicoSwitch error: ${error}`);
  }

  async output(enabled) {
    const before = performance.now() / 1000;
    await this.write(enabled ? "OUTP ON" : "OUTP OFF");
    const reply = await this.query("OUTP?");
    const after = performance.now() / 1000;
    if (reply !== (enabled ? "1" : "0")) {
      await this.check();
      throw new Error(`PicoSwitch output state not confirmed: ${reply}`);
    }
    return [(before + after) / 2, after - before];
  }

  async configure(current, voltage) {
    if (Math.abs(voltage - NOMINAL_VOLTAGE) > 1e-4 || current < 0.001 || current > MAX_CURRENT) {
      throw new Error(`PicoSwitch switches fixed 5 V with a 0.001 to 0.5 A trip; ${voltage} V / ${current} A requested.`);
    }
    await this.output(false);
    for (const cmd of ["*CLS", "OUTP:PROT:CLE", "VOLT 0", `CURR ${Number(current.toPrecision(6))}`]) {
      await this.write(cmd);
    }
    await this.check();
    const vRead = await this.number("VOLT?");
    const iRead = await this.number("CURR?");
    if (Math.abs(vRead) > 1e-6 || Math.abs(iRead - current) > Math.max(1e-4 * current, 1e-6)) {
      throw new Error("PicoSwitch switch state or trip-limit readback differs from requested settings.");
    }
  }

  async setVoltage(voltage) {
    if (voltage !== 0 && Math.abs(voltage - NOMINAL_VOLTAGE) > 1e-4) {
      throw new Error(`PicoSwitch only switches 0 or 5 V; ${voltage} V requested.`);
    }
    const before = performance.now() / 1000;
    await this.write(`VOLT ${Number(voltage.toPrecision(6))}`);
    const reply = await this.number("VOLT?");
    const after = performance.now() / 1000;
    if (Math.abs(reply - voltage) > 1e-6) {
      await this.check();
      throw new Error(`PicoSwitch switch state not confirmed: ${reply}, requested ${voltage}.`);
    }
    return [(before + after) / 2, after - before];
  }

  async measure() {
    const reply = await this.query("MEAS?");
    const parts = reply.split(",");
    const voltage = Number(parts[0]);
    const current = Number(parts[1]);
    if (!Number.isFinite(voltage) || !Number.isFinite(current)) {
      throw new Error(`Unreadable PicoSwitch measurement: ${reply}`);
    }
    await this.check();
    return [voltage, current];
  }

  async close() {
    try { await this.write("OUTP OFF"); } catch { /* ignore */ }
    await this.channel.close();
  }
}

export async function connectPicoSwitch(portOverride = null) {
  const port = portOverride || await selectWebSerialPort([{ usbVendorId: PICO_VID }]);
  const dev = new PicoSwitchWebSerial(port);
  try {
    await dev.open();
    await dev.identify();
    return dev;
  } catch (error) {
    await dev.close();
    throw error;
  }
}
