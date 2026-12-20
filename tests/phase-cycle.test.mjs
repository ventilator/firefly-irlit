import test from "node:test";
import assert from "node:assert/strict";
import {reconstruct, cyclePixels, cycleLimits, cycleExportFilename} from "../web/phase-cycle.js";

test("signed fundamental has the stored quadrature convention and closed cycle", () => {
  assert.equal(reconstruct(3, 4, 0), -4);
  assert.ok(Math.abs(reconstruct(3, 4, 90) - 3) < 1e-12);
  assert.ok(Math.abs(reconstruct(3, 4, 360) + 4) < 1e-12);
  assert.ok(Math.abs(reconstruct(3, 4, 180) - 4) < 1e-12);
});

test("cold contrast is robust and fixed, and absent phase is explicitly invalid", () => {
  const cold = [...Array(100).keys(), 65535];
  const maps = {cold,inphase:cold.map(()=>1),quadrature:cold.map(()=>0),
    phase:cold.map(()=>NaN),snr:cold.map(()=>0)};
  const limits = cycleLimits(maps);
  assert.equal(limits.low, 1);
  assert.equal(limits.high, 99);
  assert.equal(limits.validCount, 0);
});

test("all cycle phases retain one fixed scale and masked background", () => {
  const maps = {cold:[0, 100, 200], inphase:[3, 3, 3], quadrature:[4, 4, 4],
    phase:[0, NaN, 0], snr:[10, 10, 0]};
  for (const angle of [0, 90, 180, 360]) {
    const result = cyclePixels(maps, angle);
    assert.equal(result.scale, 5);
    assert.equal(result.pixels[4], result.pixels[6]);
    assert.equal(result.pixels[8], result.pixels[10]);
  }
  const positive = cyclePixels(maps, 90).pixels;
  assert.ok(positive[0] > positive[2]);
  assert.deepEqual([...positive.slice(0, 4)], [130, 33, 10, 255]);
});

test("cycleExportFilename slugifies sample names for looping WebM export", () => {
  assert.equal(cycleExportFilename("", "webm"), "fundamental-cycle.webm");
  assert.equal(cycleExportFilename("  Yellow LED + 100 Ohm  ", "webm"), "yellow-led-100-ohm-fundamental-cycle.webm");
  assert.equal(cycleExportFilename("Broken PCB", "webm"), "broken-pcb-fundamental-cycle.webm");
});
