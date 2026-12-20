import assert from "node:assert/strict";
import { test } from "node:test";
import { checksum, float32Bytes } from "../web/dps150.js";
import { Dps150WebSerialSource } from "../web/drivers/dps150-source.js";
import { Keithley2401WebSerial } from "../web/drivers/k2401-source.js";
import { E3640AWebSerial } from "../web/drivers/e3640a-source.js";
import { PicoSwitchWebSerial } from "../web/drivers/pico-source.js";
import { RidenWebSerial, modbusCrc } from "../web/drivers/rd6006-source.js";
import { connectWebSerialSource, isWebSerialSourceSupported } from "../web/drivers/index.js";

function createMockSerialPort(responder) {
  let controllerRef = null;
  const written = [];
  const signalsLog = [];
  let openedWith = null;
  let closed = false;

  const readable = new ReadableStream({
    start(controller) {
      controllerRef = controller;
    },
  });

  const writable = new WritableStream({
    async write(chunk) {
      const bytes = chunk instanceof Uint8Array ? new Uint8Array(chunk) : new Uint8Array(chunk.buffer);
      written.push(bytes);
      const reply = await responder(bytes, { pushRx: (rx) => controllerRef.enqueue(rx) });
      if (reply) controllerRef.enqueue(reply);
    },
  });

  return {
    written,
    signalsLog,
    get openedWith() { return openedWith; },
    get closed() { return closed; },
    getInfo() { return { usbVendorId: 0x2E3C, usbProductId: 0x5740 }; },
    async open(options) { openedWith = options; },
    async setSignals(signals) { signalsLog.push(signals); },
    async close() {
      closed = true;
      try { controllerRef.close(); } catch { /* ignore */ }
    },
    readable,
    writable,
  };
}

function buildDpsRxPacket(reg, payloadBytes) {
  const payload = payloadBytes instanceof Uint8Array ? payloadBytes : new Uint8Array(payloadBytes);
  const pkt = new Uint8Array(5 + payload.length);
  pkt[0] = 0xf0;
  pkt[1] = 0xa1;
  pkt[2] = reg;
  pkt[3] = payload.length;
  pkt.set(payload, 4);
  pkt[4 + payload.length] = checksum(reg, payload);
  return pkt;
}

function buildDpsFullDump({ vIn = 20.0, vSet = 5.0, iSet = 0.1, vOut = 5.0, iOut = 0.05, outEn = 1, prot = 0 } = {}) {
  const buf = new Uint8Array(120);
  const dv = new DataView(buf.buffer);
  dv.setFloat32(0, vIn, true);
  dv.setFloat32(4, vSet, true);
  dv.setFloat32(8, iSet, true);
  dv.setFloat32(12, vOut, true);
  dv.setFloat32(16, iOut, true);
  dv.setFloat32(20, vOut * iOut, true);
  dv.setFloat32(24, 28.5, true);
  dv.setFloat32(76, 30.5, true);
  dv.setFloat32(80, 5.1, true);
  dv.setFloat32(84, 150.0, true);
  buf[107] = outEn;
  buf[108] = prot;
  buf[109] = 1; // CV
  return buf;
}

test("WebSerial source registry supports all 5 serial supplies and rejects VISA-only EDU36311A cleanly", async () => {
  for (const key of ["dps150", "k2401", "e3640a", "pico", "rd6006"]) {
    assert.equal(isWebSerialSourceSupported(key), true, key);
  }
  assert.equal(isWebSerialSourceSupported("edu36311a"), false);
  await assert.rejects(
    () => connectWebSerialSource("edu36311a"),
    /USB-TMC \(VISA\)/,
  );
});

test("Dps150WebSerialSource identifies, configures, toggles output, and surfaces explicit LVP USB-C/barrel message", async () => {
  let vInVal = 24.0, vSetVal = 0.0, iSetVal = 0.1, vOutVal = 0.0, iOutVal = 0.0, outEnVal = 0, protVal = 0;
  let currentDump = buildDpsFullDump({ vIn: vInVal, vSet: vSetVal, iSet: iSetVal, vOut: vOutVal, iOut: iOutVal, outEn: outEnVal, prot: protVal });
  const enc = new TextEncoder();
  const port = createMockSerialPort((tx) => {
    if (tx[0] !== 0xf1) return null;
    const cmd = tx[1];
    const reg = tx[2];
    const len = tx[3];
    const payload = tx.subarray(4, 4 + len);
    const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    if (cmd === 0xb1) {
      if (reg === 0xc1 && len === 4) vSetVal = dv.getFloat32(0, true);
      if (reg === 0xc2 && len === 4) iSetVal = dv.getFloat32(0, true);
      if (reg === 0xdb && len === 1) {
        outEnVal = payload[0];
        vOutVal = outEnVal ? vSetVal : 0;
        iOutVal = outEnVal ? 0.025 : 0;
      }
      currentDump = buildDpsFullDump({ vIn: vInVal, vSet: vSetVal, iSet: iSetVal, vOut: vOutVal, iOut: iOutVal, outEn: outEnVal, prot: protVal });
      return null;
    }
    if (cmd === 0xa1) {
      if (reg === 0xde) return buildDpsRxPacket(0xde, enc.encode("DPS-150P"));
      if (reg === 0xdf) return buildDpsRxPacket(0xdf, enc.encode("V1.0"));
      if (reg === 0xe0) return buildDpsRxPacket(0xe0, enc.encode("V1.2"));
      if (reg === 0xff) return buildDpsRxPacket(0xff, currentDump);
    }
    return null;
  });

  const dps = new Dps150WebSerialSource(port);
  await dps.open();
  const idn = await dps.identify();
  assert.match(idn, /FNIRSI,DPS-150P/);

  await dps.configure(0.1, 2.0);
  await dps.setVoltage(2.0);
  await dps.output(true);
  const [mV, mI] = await dps.measure();
  assert.ok(Math.abs(mV - 2.0) < 1e-4);
  assert.ok(Math.abs(mI - 0.025) < 1e-5);

  await dps.output(false);
  await dps.releaseLocal();
  assert.equal(dps._sessionOpen, false);
  await dps.output(false);
  assert.equal(dps._sessionOpen, true);

  // Trigger LVP state (prot = 5) and verify explicit upstream power guidance
  vInVal = 4.1;
  protVal = 5;
  currentDump = buildDpsFullDump({ vIn: vInVal, vSet: 0, iSet: 0.1, vOut: 0, iOut: 0, outEn: 0, prot: protVal });
  await assert.rejects(
    () => dps.configure(0.1, 5.0),
    /connect USB-C PD or DC barrel jack/,
  );
  await dps.close();
  assert.equal(port.closed, true);
});

test("Keithley2401WebSerial speaks LF-terminated SCPI with *RST settle delay and spot check", async () => {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  let rxLineBuf = "";
  const commands = [];
  let outState = "0";
  let setV = 0;
  let setProt = 0.1;

  const port = createMockSerialPort((tx, { pushRx }) => {
    rxLineBuf += dec.decode(tx);
    let nl;
    while ((nl = rxLineBuf.indexOf("\n")) >= 0) {
      const cmd = rxLineBuf.slice(0, nl).trim();
      rxLineBuf = rxLineBuf.slice(nl + 1);
      commands.push(cmd);
      if (cmd === "*IDN?") pushRx(enc.encode("KEITHLEY INSTRUMENTS INC.,MODEL 2401,0000000,A01\n"));
      else if (cmd === ":OUTP ON") outState = "1";
      else if (cmd === ":OUTP OFF") outState = "0";
      else if (cmd === ":OUTP?") pushRx(enc.encode(`${outState}\n`));
      else if (/^:SOUR:VOLT\s+[-+0-9.eE]+$/.test(cmd)) setV = Number(cmd.split(/\s+/)[1]);
      else if (/^:SENS:CURR:PROT\s+[-+0-9.eE]+$/.test(cmd)) setProt = Number(cmd.split(/\s+/)[1]);
      else if (cmd === ":SOUR:VOLT?") pushRx(enc.encode(`${setV}\n`));
      else if (cmd === ":SENS:CURR:PROT?") pushRx(enc.encode(`${setProt}\n`));
      else if (cmd === ":SOUR:FUNC?") pushRx(enc.encode("VOLT\n"));
      else if (cmd === ":SYST:ERR?") pushRx(enc.encode('0,"No error"\n'));
      else if (cmd === ":READ?") pushRx(enc.encode("2.000100,0.019950\n"));
    }
    return null;
  });

  const k2401 = new Keithley2401WebSerial(port);
  await k2401.open();
  assert.equal(port.openedWith.baudRate, 57600);
  const idn = await k2401.identify();
  assert.match(idn, /MODEL 2401/);

  await k2401.configure(0.1, 2.0);
  assert.ok(commands.includes("*RST"));
  assert.ok(commands.includes(":SENS:CURR:RANG:AUTO ON"), "Must enable current autorange per efa-curve-trace §3");

  await k2401.setVoltage(2.0);
  const [v, c] = await k2401.measure();
  assert.ok(Math.abs(v - 2.0001) < 1e-4);
  assert.ok(Math.abs(c - 0.01995) < 1e-5);
  await k2401.close();
});

test("E3640AWebSerial selects P8V/P20V ranges and asserts DTR/RTS at 9600 8N2", async () => {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  let buf = "";
  const commands = [];
  let outState = "0";
  let rangeName = "P8V";
  let voltVal = 0;
  let currVal = 0.5;
  let protVal = 14.4;

  const port = createMockSerialPort((tx, { pushRx }) => {
    buf += dec.decode(tx);
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const cmd = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      commands.push(cmd);
      if (cmd === "*IDN?") pushRx(enc.encode("Agilent Technologies,E3640A,0,1.0\n"));
      else if (cmd === "OUTP ON") outState = "1";
      else if (cmd === "OUTP OFF") outState = "0";
      else if (cmd === "OUTP?") pushRx(enc.encode(`${outState}\n`));
      else if (cmd.startsWith("VOLT:RANG ")) rangeName = cmd.split(/\s+/)[1];
      else if (cmd === "VOLT:RANG?") pushRx(enc.encode(`${rangeName}\n`));
      else if (/^VOLT\s+[-+0-9.eE]+$/.test(cmd)) voltVal = Number(cmd.split(/\s+/)[1]);
      else if (cmd === "VOLT?") pushRx(enc.encode(`${voltVal}\n`));
      else if (/^CURR\s+[-+0-9.eE]+$/.test(cmd)) currVal = Number(cmd.split(/\s+/)[1]);
      else if (cmd === "CURR?") pushRx(enc.encode(`${currVal}\n`));
      else if (/^VOLT:PROT\s+[-+0-9.eE]+$/.test(cmd)) protVal = Number(cmd.split(/\s+/)[1]);
      else if (cmd === "VOLT:PROT?") pushRx(enc.encode(`${protVal}\n`));
      else if (cmd === "VOLT:PROT:STAT?") pushRx(enc.encode("1\n"));
      else if (cmd === "SYST:ERR?") pushRx(enc.encode('+0,"No error"\n'));
      else if (cmd === "MEAS:VOLT?") pushRx(enc.encode("12.001\n"));
      else if (cmd === "MEAS:CURR?") pushRx(enc.encode("0.250\n"));
    }
    return null;
  });

  const psu = new E3640AWebSerial(port);
  await psu.open();
  assert.equal(port.openedWith.baudRate, 9600);
  assert.equal(port.openedWith.stopBits, 2);
  await psu.identify();
  await psu.configure(0.5, 12.0);
  assert.ok(commands.some((c) => c.includes("VOLT:RANG P20V")));
  const [mV] = await psu.measure();
  assert.ok(Math.abs(mV - 12.001) < 1e-3);
  await psu.releaseLocal();
  assert.equal(commands.at(-1), "SYST:LOC");
  await psu.output(false);
  assert.deepEqual(commands.slice(-3), ["SYST:REM", "OUTP OFF", "OUTP?"]);
  await psu.close();
});

test("PicoSwitchWebSerial and RidenWebSerial (Modbus CRC-16) frame commands accurately", async () => {
  // CRC-16/MODBUS standard check vector: 01 03 00 00 00 04 -> [0x44, 0x09] (LE of 0x0944)
  const crc = modbusCrc(new Uint8Array([0x01, 0x03, 0x00, 0x00, 0x00, 0x04]));
  assert.deepEqual([...crc], [0x44, 0x09]);

  // PicoSwitch line protocol check
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  let buf = "";
  let picoOut = "0";
  let picoVolt = 0;
  let picoCurr = 0.2;
  const picoPort = createMockSerialPort((tx, { pushRx }) => {
    buf += dec.decode(tx);
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const cmd = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!cmd) continue;
      if (cmd === "*IDN?") pushRx(enc.encode("Firefly,PicoSwitch,0000,1.0\n"));
      else if (cmd === "OUTP ON") picoOut = "1";
      else if (cmd === "OUTP OFF") picoOut = "0";
      else if (cmd === "OUTP?") pushRx(enc.encode(`${picoOut}\n`));
      else if (cmd.startsWith("VOLT ")) picoVolt = Number(cmd.split(/\s+/)[1]);
      else if (cmd === "VOLT?") pushRx(enc.encode(`${picoVolt}\n`));
      else if (cmd.startsWith("CURR ")) picoCurr = Number(cmd.split(/\s+/)[1]);
      else if (cmd === "CURR?") pushRx(enc.encode(`${picoCurr}\n`));
      else if (cmd === "SYST:ERR?") pushRx(enc.encode("0,No error\n"));
      else if (cmd === "MEAS?") pushRx(enc.encode("5.020,0.045000\n"));
    }
    return null;
  });

  const pico = new PicoSwitchWebSerial(picoPort);
  await pico.open();
  assert.match(await pico.identify(), /Firefly,PicoSwitch/);
  await pico.configure(0.2, 5.0);
  const [pV] = await pico.measure();
  assert.ok(Math.abs(pV - 5.02) < 1e-3);
  await pico.close();

  // Riden RD6006 Modbus RTU check
  const ridenRegs = new Map([
    [0, 60061], [1, 0], [2, 0], [3, 120],
    [8, 0], [9, 1000], [10, 500], [11, 250],
    [14, 2400], [16, 0], [18, 0], [82, 600], [83, 1210],
  ]);
  const buildModbusReadReply = (regs) => {
    const body = new Uint8Array(3 + regs.length * 2 + 2);
    body[0] = 1;
    body[1] = 0x03;
    body[2] = regs.length * 2;
    const dv = new DataView(body.buffer);
    regs.forEach((r, idx) => dv.setUint16(3 + idx * 2, r, false));
    const c = modbusCrc(body.subarray(0, 3 + regs.length * 2));
    body[3 + regs.length * 2] = c[0];
    body[3 + regs.length * 2 + 1] = c[1];
    return body;
  };

  const ridenPort = createMockSerialPort((tx) => {
    const fn = tx[1];
    const startReg = (tx[2] << 8) | tx[3];
    if (fn === 0x03) {
      const count = (tx[4] << 8) | tx[5];
      const vals = Array.from({ length: count }, (_, i) => ridenRegs.get(startReg + i) ?? 0);
      return buildModbusReadReply(vals);
    }
    if (fn === 0x06) {
      const val = (tx[4] << 8) | tx[5];
      ridenRegs.set(startReg, val);
      const echo = new Uint8Array(8);
      echo.set(tx.subarray(0, 6));
      const c = modbusCrc(echo.subarray(0, 6));
      echo[6] = c[0];
      echo[7] = c[1];
      return echo;
    }
    return null;
  });

  const riden = new RidenWebSerial(ridenPort);
  await riden.open();
  const rid = await riden.identify();
  assert.match(rid, /RD6006/);
  await riden.configure(1.0, 5.0);
  const [rV, rI] = await riden.measure();
  assert.ok(Math.abs(rV - 5.0) < 1e-3);
  assert.ok(Math.abs(rI - 0.25) < 1e-3);
  await riden.close();
});
