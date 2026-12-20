import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { buildPacket, checksum, fitCapacitance, fitResistance, parseFullDump } from "../web/dps150.js";

test("dps150 binary packet framing and checksum", () => {
  const pkt = buildPacket(0xA1, 0xFF, 0);
  assert.equal(pkt.length, 6);
  assert.equal(pkt[0], 0xF1);
  assert.equal(pkt[1], 0xA1);
  assert.equal(pkt[2], 0xFF);
  assert.equal(pkt[3], 1);
  assert.equal(pkt[4], 0);
  assert.equal(pkt[5], checksum(0xFF, new Uint8Array([0])));
});

test("parseFullDump decodes 139-byte ALL blob and ignores benign startup code 10", () => {
  const payload = new Uint8Array(139);
  const dv = new DataView(payload.buffer);
  dv.setFloat32(0, 20.13, true);
  dv.setFloat32(4, 5.0, true);
  dv.setFloat32(8, 1.0, true);
  dv.setFloat32(12, 4.96, true);
  dv.setFloat32(16, 0.494, true);
  dv.setFloat32(20, 2.45, true);
  dv.setFloat32(24, 28.0, true);
  payload[107] = 1;
  payload[108] = 10; // benign startup state on DPS-150P
  payload[109] = 1;  // CV
  const st = parseFullDump(payload);
  assert.ok(Math.abs(st.inputVoltage - 20.13) < 1e-3);
  assert.ok(Math.abs(st.outputVoltage - 4.96) < 1e-3);
  assert.equal(st.outputEnabled, true);
  assert.equal(st.protection, "");
  assert.equal(st.mode, "CV");

  payload[108] = 2; // OCP
  assert.equal(parseFullDump(payload).protection, "OCP");
});

test("fitResistance resolves 10 Ohm, 840 kOhm (0-5V), 1 MOhm, and detects open circuits", () => {
  const r10 = fitResistance([0, 1, 2, 3, 4, 5].map(v => ({ vOut: v, iOut: v / 10 })));
  assert.equal(r10.status, "ok");
  assert.ok(Math.abs(r10.rOhm - 10) < 1e-6);

  const r840k = fitResistance([0, 0.5, 1, 2, 3, 4, 5].map(v => ({ vOut: v, iOut: v / 840e3 })));
  assert.equal(r840k.status, "ok");
  assert.ok(Math.abs(r840k.rOhm - 840e3) < 1);

  const r1m = fitResistance([0, 2, 5, 10, 15, 20].map(v => ({ vOut: v, iOut: v / 1e6 })));
  assert.equal(r1m.status, "ok");
  assert.ok(Math.abs(r1m.rOhm - 1e6) < 1);

  const openZero = fitResistance([0, 2, 5, 10, 15, 20].map(v => ({ vOut: v, iOut: 0 })));
  assert.equal(openZero.status, "open");
  assert.ok(Number.isFinite(openZero.rFloor));

  const openNoise = fitResistance([0, 2, 5, 10, 15, 20].map((v, k) => ({ vOut: v, iOut: k === 4 ? 0.08e-6 : 0.005e-6 })));
  assert.equal(openNoise.status, "open");
});

test("fitCapacitance computes C with zero-offset subtraction", () => {
  const samples = Array.from({ length: 40 }, (_, k) => {
    const t = k * 0.05;
    return { t, vOut: Math.min(10, 10 * t), iOut: 0.00114 };
  });
  const fit = fitCapacitance(samples, 10, 0.005, 0.00014);
  assert.equal(fit.status, "ok");
  assert.ok(Math.abs(fit.cFarads - 100e-6) < 1e-8);
});

test("every element id referenced by dps150.js exists in dps150.html", () => {
  const html = fs.readFileSync(new URL("../web/dps150.html", import.meta.url), "utf8");
  const js = fs.readFileSync(new URL("../web/dps150.js", import.meta.url), "utf8");
  const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]));
  const missing = [...new Set([...js.matchAll(/\$\("([^"]+)"\)/g)].map(m => m[1]))].filter(id => !htmlIds.has(id));
  assert.deepEqual(missing, []);
});
