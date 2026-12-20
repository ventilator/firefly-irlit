export const WIDTH = 256;
export const HEIGHT = 192;
export const CAPTURE_HEIGHT = 196;
export const VALID_CAPTURE_HEIGHTS = [CAPTURE_HEIGHT, HEIGHT];
export const INFERNO = [[0, 0, 4], [31, 12, 72], [85, 15, 109], [136, 34, 106], [186, 54, 85], [227, 89, 51], [249, 140, 10], [249, 201, 50], [252, 255, 164]];

// YUY2 encodes one little-endian sensor word per pixel: Y=low byte, U/V=high.
// NV12/I420 preserve Y but average U/V vertically. Those paths are preview-only.
export function decodeWebcam(bytes, planes, format, width = WIDTH, height = HEIGHT) {
  if (!["NV12", "I420", "I422", "I444"].includes(format)) {
    throw new Error(`Unsupported webcam pixel format ${format}. Use 16-bit raw capture or a supported UVC mode.`);
  }
  const output = new Float32Array(width * height);
  const verticalSubsampling = format === "NV12" || format === "I420" ? 2 : 1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let highOffset;
      const cy = Math.floor(y / verticalSubsampling);
      if (format === "NV12") {
        highOffset = planes[1].offset + cy * planes[1].stride + (x & ~1) + (x & 1);
      } else {
        const plane = planes[1 + (x & 1)];
        const cx = format === "I444" ? x : Math.floor(x / 2);
        highOffset = plane.offset + cy * plane.stride + cx;
      }
      const lowOffset = planes[0].offset + y * planes[0].stride + x;
      if (highOffset >= bytes.length || lowOffset >= bytes.length) {
        throw new Error("Truncated webcam frame.");
      }
      output[y * width + x] = bytes[lowOffset] + 256 * bytes[highOffset];
    }
  }
  return output;
}

export function flatField(frame, reference) {
  if (frame.length !== reference.length || !frame.length) {
    throw new Error("Flat-field reference dimensions do not match the sensor.");
  }
  const mean = reference.reduce((sum, value) => sum + value, 0) / reference.length;
  return Float32Array.from(frame, (value, i) => value - reference[i] + mean);
}

export function referenceForFormat(bytes, format, count, width = WIDTH, height = HEIGHT) {
  if (!["NV12", "I420", "I422"].includes(format)) {
    throw new Error(`Cannot map the shutter reference to ${format}. Use 16-bit raw capture or a supported UVC mode.`);
  }
  const size = width * height;
  if (count < 1 || bytes.length !== count * size * 2) {
    throw new Error("Truncated shutter calibration reference.");
  }
  const output = new Float32Array(size);
  for (let frame = 0; frame < count; frame++) {
    const start = frame * size * 2;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        const offset = start + i * 2;
        let high = bytes[offset + 1];
        if (format !== "I422") {
          const paired = start + ((y ^ 1) * width + x) * 2;
          high = (high + bytes[paired + 1] + 1) >> 1;
        }
        output[i] += (bytes[offset] + high * 256) / count;
      }
    }
  }
  return output;
}

// 3x3 median via an unrolled 19-comparison selection network; it runs per live frame,
// so it avoids sort() and array swaps.
export function medianFilter(frame, width = WIDTH, height = HEIGHT) {
  const output = frame.slice();
  for (let y = 1; y < height - 1; y++) {
    const row = (y - 1) * width;
    for (let x = 1; x < width - 1; x++) {
      const a = row + x - 1, b = a + width, c = b + width;
      let p0 = frame[a], p1 = frame[a + 1], p2 = frame[a + 2];
      let p3 = frame[b], p4 = frame[b + 1], p5 = frame[b + 2];
      let p6 = frame[c], p7 = frame[c + 1], p8 = frame[c + 2], t;
      if (p1 > p2) { t = p1; p1 = p2; p2 = t; } if (p4 > p5) { t = p4; p4 = p5; p5 = t; } if (p7 > p8) { t = p7; p7 = p8; p8 = t; }
      if (p0 > p1) { t = p0; p0 = p1; p1 = t; } if (p3 > p4) { t = p3; p3 = p4; p4 = t; } if (p6 > p7) { t = p6; p6 = p7; p7 = t; }
      if (p1 > p2) { t = p1; p1 = p2; p2 = t; } if (p4 > p5) { t = p4; p4 = p5; p5 = t; } if (p7 > p8) { t = p7; p7 = p8; p8 = t; }
      if (p0 > p3) p3 = p0; if (p5 > p8) p5 = p8; if (p4 > p7) { t = p4; p4 = p7; p7 = t; }
      if (p3 > p6) p6 = p3; if (p1 > p4) p4 = p1; if (p2 > p5) p2 = p5;
      if (p4 > p7) p4 = p7; if (p4 > p2) { t = p4; p4 = p2; p2 = t; } if (p6 > p4) p4 = p6; if (p4 > p2) p4 = p2;
      output[b + 1] = p4;
    }
  }
  // The border has fewer neighbours, but must be filtered too: leaving it unchanged
  // also prevents high-byte restoration there and produces a bright speckled rim.
  const border = (x, y) => {
    const neighbors = [];
    for (let ny = Math.max(0, y - 1); ny <= Math.min(height - 1, y + 1); ny++) {
      for (let nx = Math.max(0, x - 1); nx <= Math.min(width - 1, x + 1); nx++) {
        neighbors.push(frame[ny * width + nx]);
      }
    }
    neighbors.sort((a, b) => a - b);
    const mid = neighbors.length >> 1;
    output[y * width + x] = neighbors.length % 2 ? neighbors[mid] : (neighbors[mid - 1] + neighbors[mid]) / 2;
  };
  for (let x = 0; x < width; x++) {
    border(x, 0);
    if (height > 1) border(x, height - 1);
  }
  for (let y = 1; y < height - 1; y++) {
    border(0, y);
    if (width > 1) border(width - 1, y);
  }
  return output;
}

// NV12/I420 average the chroma (high byte) of two rows, so a pixel can be off by exactly
// one high byte (±256 ADC) while its low byte stays exact. After flat-fielding removes
// the fixed pattern, such pixels stand out from their neighbours by ~256 and are restored.
export const CHROMA_SUBSAMPLED = ["NV12", "I420"];
export function unwrapHighByte(frame, width = WIDTH, height = HEIGHT, passes = 2) {
  const output = frame.slice();
  for (let pass = 0; pass < passes; pass++) {
    const median = medianFilter(output, width, height);
    for (let i = 0; i < output.length; i++) {
      const deviation = output[i] - median[i];
      if (Math.abs(Math.abs(deviation) - 256) < 96) output[i] -= Math.sign(deviation) * 256;
    }
  }
  return output;
}

export function displayRange(frame) {
  const sorted = frame.slice().sort();
  const low = sorted[Math.floor(sorted.length * 0.01)];
  const high = sorted[Math.floor(sorted.length * 0.99)];
  return [low, Math.max(low + 1, high)];
}

export function decodeYPlane8Bit(bytes, planes, format, width = WIDTH, height = HEIGHT) {
  if (!["NV12", "I420", "I422", "I444"].includes(format)) {
    throw new Error(`Unsupported webcam format ${format}.`);
  }
  const yPlane = planes?.[0];
  if (!yPlane) throw new Error("Missing YUV plane metadata.");
  if (yPlane.offset + (height - 1) * yPlane.stride + width > bytes.length) {
    throw new Error("Truncated webcam frame.");
  }
  const values = new Float32Array(width * height);
  for (let row = 0; row < height; row++) {
    const base = yPlane.offset + row * yPlane.stride;
    for (let col = 0; col < width; col++) {
      values[row * width + col] = bytes[base + col];
    }
  }
  return values;
}

export function decodeLuminance8Bit(bytes, stride = WIDTH * 4, format = "RGBA", width = WIDTH, height = HEIGHT) {
  if (!["RGBA", "RGBX", "BGRA", "BGRX"].includes(format)) {
    throw new Error(`Unsupported RGB format ${format}.`);
  }
  if (stride < width * 4 || (height - 1) * stride + width * 4 > bytes.length) {
    throw new Error("Truncated RGB webcam frame.");
  }
  const bgr = format.startsWith("BGR");
  const values = new Float32Array(width * height);
  for (let row = 0; row < height; row++) {
    const rowOffset = row * stride;
    for (let col = 0; col < width; col++) {
      const pixel = rowOffset + col * 4;
      const r = bytes[pixel + (bgr ? 2 : 0)];
      const g = bytes[pixel + 1];
      const b = bytes[pixel + (bgr ? 0 : 2)];
      values[row * width + col] = 0.299 * r + 0.587 * g + 0.114 * b;
    }
  }
  return values;
}

export function decodeVideoFrame(
  bytes,
  planes,
  format,
  codedWidth = WIDTH,
  codedHeight = CAPTURE_HEIGHT,
  width = WIDTH,
  height = HEIGHT,
) {
  if (codedWidth !== width || !VALID_CAPTURE_HEIGHTS.includes(codedHeight)) {
    throw new Error(`Expected ${width}x${CAPTURE_HEIGHT} or ${width}x${height} thermal stream, got ${codedWidth}x${codedHeight}.`);
  }
  if (["NV12", "I420", "I422", "I444"].includes(format)) {
    if (codedHeight === CAPTURE_HEIGHT) {
      return {
        values: decodeWebcam(bytes, planes, format, width, height),
        bitDepth: 16,
        mode: "yuv16",
        requiresReference: true,
      };
    }
    return {
      values: decodeYPlane8Bit(bytes, planes, format, width, height),
      bitDepth: 8,
      mode: "yuv8",
      requiresReference: false,
    };
  }
  if (["RGBA", "RGBX", "BGRA", "BGRX"].includes(format)) {
    return {
      values: decodeLuminance8Bit(bytes, planes?.[0]?.stride ?? width * 4, format, width, height),
      bitDepth: 8,
      mode: "rgb8",
      requiresReference: false,
    };
  }
  throw new Error(`Unsupported webcam format ${format}.`);
}
