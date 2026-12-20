import assert from "node:assert/strict";
import { test } from "node:test";
import { FrameAccumulator, ExponentialFrameIntegrator } from "../web/integrate.js";

test("frame accumulator returns the pixel-wise mean without drift", () => {
  const sum = new FrameAccumulator(3);
  assert.throws(() => sum.mean(), /no frames/i);
  for (let i = 0; i < 126; i++) sum.add(Float32Array.of(32768 + i, 10, i % 2 ? 1 : 3));
  assert.equal(sum.count, 126);
  assert.deepEqual([...sum.mean()], [32830.5, 10, 2]);
  assert.throws(() => sum.add(new Float32Array(2)), /dimensions changed/i);
});

test("exponential frame integrator smooths live thermal frames and reports SNR gain", () => {
  const ewma = new ExponentialFrameIntegrator(2, 0.2);
  assert.equal(ewma.effectiveFrames(), 0);

  const first = ewma.add(Float32Array.of(1000, 2000));
  assert.equal(ewma.count, 1);
  assert.equal(ewma.effectiveFrames(), 1);
  assert.deepEqual([...first], [1000, 2000]);

  let settled = first;
  for (let i = 0; i < 60; i++) {
    settled = ewma.add(Float32Array.of(1000 + (i % 2 ? 20 : -20), 2100));
  }
  assert.ok(Math.abs(ewma.effectiveFrames() - 9.0) < 1e-6);
  assert.ok(Math.abs(settled[0] - 1000) < 5, `expected ~1000, got ${settled[0]}`);
  assert.ok(Math.abs(settled[1] - 2100) < 0.01, `expected ~2100, got ${settled[1]}`);
  assert.throws(() => ewma.add(new Float32Array(3)), /dimensions changed/i);

  ewma.reset();
  assert.equal(ewma.count, 0);
  assert.equal(ewma.effectiveFrames(), 0);
});

