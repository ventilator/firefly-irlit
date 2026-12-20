import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const source = await readFile(new URL("../web/decoder.js", import.meta.url), "utf8");
const {
  VALID_CAPTURE_HEIGHTS,
  decodeWebcam,
  decodeYPlane8Bit,
  decodeLuminance8Bit,
  decodeVideoFrame,
  referenceForFormat,
  flatField,
  medianFilter,
  displayRange,
  unwrapHighByte,
} = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);

test("NV12 reconstructs sensor words using padded plane strides and offsets", () => {
  const bytes = new Uint8Array(24);
  bytes.set([1, 2, 3, 4], 2);
  bytes.set([5, 6, 7, 8], 8);
  bytes.set([10, 20, 30, 40], 16);
  const result = decodeWebcam(bytes, [{ offset: 2, stride: 6 }, { offset: 16, stride: 6 }], "NV12", 4, 2);
  assert.deepEqual([...result], [2561, 5122, 7683, 10244, 2565, 5126, 7687, 10248]);
});

test("I420 uses alternating U/V high bytes and vertical subsampling", () => {
  const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 10, 30, 20, 40]);
  const result = decodeWebcam(bytes, [
    { offset: 0, stride: 4 }, { offset: 8, stride: 2 }, { offset: 10, stride: 2 },
  ], "I420", 4, 2);
  assert.deepEqual([...result], [2561, 5122, 7683, 10244, 2565, 5126, 7687, 10248]);
});

test("refuses RGB and truncated frames rather than displaying fabricated raw data", () => {
  assert.throws(() => decodeWebcam(new Uint8Array(8), [], "RGBA", 2, 2), /Unsupported/);
  assert.throws(() => decodeWebcam(new Uint8Array(1), [
    { offset: 0, stride: 2 }, { offset: 4, stride: 2 },
  ], "NV12", 2, 2), /Truncated/);
});

test("flat field removes fixed pattern without removing a scene delta", () => {
  assert.deepEqual([...flatField(new Float32Array([10, 25]), new Float32Array([10, 20]))], [15, 20]);
  assert.throws(() => flatField(new Float32Array(1), new Float32Array(2)), /dimensions/);
});

test("shutter references undergo the same vertical high-byte averaging as Chrome NV12", () => {
  const bytes = new Uint8Array([1, 10, 2, 20, 3, 13, 4, 22]);
  assert.deepEqual([...referenceForFormat(bytes, "NV12", 1, 2, 2)],
    [3073, 5378, 3075, 5380]);
  assert.deepEqual([...referenceForFormat(bytes, "I422", 1, 2, 2)],
    [2561, 5122, 3331, 5636]);
  assert.throws(() => referenceForFormat(bytes, "NV12", 2, 2, 2), /Truncated/);
  assert.throws(() => referenceForFormat(bytes, "RGBA", 1, 2, 2), /Cannot map/);
});

test("median filter suppresses isolated sensor spikes and range handles flat images", () => {
  const filtered = medianFilter(new Float32Array([1, 1, 1, 1, 99, 1, 1, 1, 1]), 3, 3);
  assert.equal(filtered[4], 1);
  assert.deepEqual(displayRange(new Float32Array([7, 7, 7])), [7, 8]);
});

test("median filter matches a sorted median for arbitrary 3x3 windows", () => {
  let seed = 7;
  const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) % 50;
  for (let trial = 0; trial < 2000; trial++) {
    const window = Float32Array.from({ length: 9 }, random);
    assert.equal(medianFilter(window, 3, 3)[4], [...window].sort((a, b) => a - b)[4]);
  }
});

test("chroma high-byte errors of exactly ±256 are restored after flat-fielding", () => {
  const width = 16, height = 12;
  const truth = Float32Array.from({ length: width * height }, (_, i) => 6400 + (i % width) * 3 + Math.floor(i / width) * 2);
  const frame = truth.slice();
  // Rows alternately gain or lose one high byte, as Chrome's two-row chroma averaging does.
  for (const i of [20, 21, 37, 70, 71, 72, 101, 150]) frame[i] += i % 2 ? 256 : -256;
  frame[90] += 1000; // a genuine hot pixel is not shifted
  const restored = unwrapHighByte(frame, width, height);
  for (let i = 0; i < truth.length; i++) if (i !== 90) assert.equal(restored[i], truth[i], `pixel ${i}`);
  assert.equal(restored[90], frame[90]);
});

test("median suppression and high-byte restoration include every edge and corner", () => {
  const width = 8, height = 6;
  for (const index of [0, 3, 7, 16, 23, 40, 43, 47]) {
    for (const delta of [-256, 256]) {
      const frame = new Float32Array(width * height).fill(6400);
      frame[index] += delta;
      assert.equal(medianFilter(frame, width, height)[index], 6400, `median at ${index}`);
      assert.equal(unwrapHighByte(frame, width, height)[index], 6400, `unwrap at ${index}`);
      assert.equal(frame[index], 6400 + delta, "Source data must be unchanged");
    }
  }
});

test("256x192 Android/Linux 8-bit YUV and RGBA universal fallback paths decode cleanly", () => {
  assert.deepEqual(VALID_CAPTURE_HEIGHTS, [196, 192]);

  // 8-bit Y plane from 192-row I420 (no 4 metadata rows -> 16-bit packed high byte unavailable)
  const yuvBytes = new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80, 128, 128, 128, 128]);
  const layout = [{ offset: 0, stride: 4 }, { offset: 8, stride: 2 }, { offset: 10, stride: 2 }];
  const yDecoded = decodeVideoFrame(yuvBytes, layout, "I420", 4, 192, 4, 2);
  assert.equal(yDecoded.bitDepth, 8);
  assert.equal(yDecoded.mode, "yuv8");
  assert.deepEqual([...yDecoded.values], [10, 20, 30, 40, 50, 60, 70, 80]);
  assert.deepEqual([...decodeYPlane8Bit(yuvBytes, layout, "I420", 4, 2)], [...yDecoded.values]);

  // RGBA 8-bit fallback (Android Chrome / Linux WebRTC color-converted path)
  const rgba = new Uint8Array([
    100, 100, 100, 255,
    200, 200, 200, 255,
    50, 50, 50, 255,
    0, 0, 0, 255,
  ]);
  const rgbaDecoded = decodeVideoFrame(rgba, [{ offset: 0, stride: 8 }], "RGBA", 2, 192, 2, 2);
  assert.equal(rgbaDecoded.bitDepth, 8);
  assert.equal(rgbaDecoded.mode, "rgb8");
  for (const [idx, expected] of [100, 200, 50, 0].entries()) {
    assert.ok(Math.abs(rgbaDecoded.values[idx] - expected) < 1e-4);
  }
  const lum = decodeLuminance8Bit(rgba, 8, "RGBA", 2, 2);
  for (const [idx, expected] of [100, 200, 50, 0].entries()) {
    assert.ok(Math.abs(lum[idx] - expected) < 1e-4);
  }

  // 196-row capture still uses full 16-bit unpacked path
  const raw16 = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 10, 30, 20, 40]);
  const full16 = decodeVideoFrame(raw16, layout, "I420", 4, 196, 4, 2);
  assert.equal(full16.bitDepth, 16);
  assert.equal(full16.mode, "yuv16");
  assert.deepEqual([...full16.values], [2561, 5122, 7683, 10244, 2565, 5126, 7687, 10248]);
});

