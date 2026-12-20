import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { encodeF32Gz, decodeF32Gz, FFM1_MAGIC } from "../web/f32-maps.js";

test("encodeF32Gz and decodeF32Gz preserve 1-plane and 8-plane float32 arrays including NaN and -0.0", async () => {
  const single = new Float32Array([0, -0.0, 1234.5, -42.25, Number.NaN, 1e-6]);
  const gz1 = await encodeF32Gz(single, 1, 2, 3);
  assert.equal(gz1[0], 0x1f);
  assert.equal(gz1[1], 0x8b);

  const out1 = await decodeF32Gz(gz1);
  assert.equal(out1.planes, 1);
  assert.equal(out1.height, 2);
  assert.equal(out1.width, 3);
  assert.equal(out1.data[0], 0);
  assert.ok(Object.is(out1.data[1], -0.0));
  assert.equal(out1.data[2], 1234.5);
  assert.equal(out1.data[3], -42.25);
  assert.ok(Number.isNaN(out1.data[4]));
  assert.ok(Math.abs(out1.data[5] - 1e-6) < 1e-12);

  const stack = new Float32Array(8 * 4 * 5);
  for (let i = 0; i < stack.length; i++) stack[i] = i % 17 === 0 ? Number.NaN : (i - 50) * 0.125;
  const gz8 = await encodeF32Gz(stack, 8, 4, 5);
  const out8 = await decodeF32Gz(gz8);
  assert.equal(out8.planes, 8);
  assert.equal(out8.height, 4);
  assert.equal(out8.width, 5);
  for (let i = 0; i < stack.length; i++) {
    if (Number.isNaN(stack[i])) assert.ok(Number.isNaN(out8.data[i]));
    else assert.equal(out8.data[i], stack[i]);
  }
});

test("decodeF32Gz decodes bundled examples/yellow-led-3v/maps.f32.gz", async () => {
  const bytes = await readFile(new URL("../examples/yellow-led-3v/maps.f32.gz", import.meta.url));
  const decoded = await decodeF32Gz(bytes);
  assert.equal(FFM1_MAGIC, "FFM1");
  assert.equal(decoded.planes, 9);
  assert.equal(decoded.height, 192);
  assert.equal(decoded.width, 256);
  assert.equal(decoded.data.length, 9 * 192 * 256);

  // Cold plane (plane 0) and amplitude plane (plane 2 in MAP_NAMES) must have finite positive thermal values.
  const cold = decoded.data.subarray(0, 192 * 256);
  const amplitude = decoded.data.subarray(2 * 192 * 256, 3 * 192 * 256);
  let maxAmp = 0;
  let finiteCold = 0;
  for (let i = 0; i < cold.length; i++) {
    if (Number.isFinite(cold[i])) finiteCold++;
    if (Number.isFinite(amplitude[i]) && amplitude[i] > maxAmp) maxAmp = amplitude[i];
  }
  assert.equal(finiteCold, 192 * 256);
  assert.ok(maxAmp > 5.0, `expected clear yellow-led-3v hotspot amplitude, got ${maxAmp}`);
});

test("decodeF32Gz rejects non-FFM1 payloads", async () => {
  const cs = new CompressionStream("gzip");
  const writer = cs.writable.getWriter();
  writer.write(new TextEncoder().encode("NOT_FFM1_HEADER_12345678"));
  writer.close();
  const badGz = new Uint8Array(await new Response(cs.readable).arrayBuffer());
  await assert.rejects(() => decodeF32Gz(badGz), /Invalid FFM1 magic/);
});
