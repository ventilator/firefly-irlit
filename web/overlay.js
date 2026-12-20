import { INFERNO } from "./decoder.js";

export function validRoi(roi, width, height) {
  return [roi.x, roi.y, roi.w, roi.h].every(Number.isInteger)
    && roi.x >= 0 && roi.y >= 0 && roi.w > 0 && roi.h > 0
    && roi.x + roi.w <= width && roi.y + roi.h <= height;
}

export function roiRange(values, roi, width, height) {
  if (!validRoi(roi, width, height)) throw new Error("ROI must fit inside the sensor image.");
  let low = Infinity, high = -Infinity;
  for (let y = roi.y; y < roi.y + roi.h; y++) {
    for (let x = roi.x; x < roi.x + roi.w; x++) {
      const value = values[y * width + x];
      if (Number.isFinite(value)) {
        low = Math.min(low, value);
        high = Math.max(high, value);
      }
    }
  }
  return low === Infinity ? null : [low, high];
}

// Percentile limits ignore isolated dead/hot pixels when auto-stretching a recorded image.
export function roiPercentileRange(values, roi, width, height, lowFraction = .005, highFraction = .995) {
  if (!validRoi(roi, width, height)) throw new Error("ROI must fit inside the sensor image.");
  const samples = [];
  for (let y = roi.y; y < roi.y + roi.h; y++) for (let x = roi.x; x < roi.x + roi.w; x++) {
    const value = values[y * width + x];
    if (Number.isFinite(value)) samples.push(value);
  }
  if (!samples.length) return null;
  samples.sort((a, b) => a - b);
  const pick = fraction => samples[Math.min(samples.length - 1, Math.max(0, Math.round((samples.length - 1) * fraction)))];
  return [pick(lowFraction), pick(highFraction)];
}

export function smoothOverlay(values, width, height, kernel, phase = false) {
  if (![1, 3, 5, 7].includes(kernel)) throw new Error("Smoothing must be off, 3x3, 5x5 or 7x7.");
  if (kernel === 1) return values;
  const result = new Float32Array(values.length);
  const radius = (kernel - 1) / 2;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = y * width + x;
    // Never fill excluded/low-SNR pixels with neighboring measurements.
    if (!Number.isFinite(values[i])) { result[i] = NaN; continue; }
    let sum = 0, cosine = 0, count = 0;
    for (let dy = Math.max(0, y-radius); dy <= Math.min(height-1, y+radius); dy++) {
      for (let dx = Math.max(0, x-radius); dx <= Math.min(width-1, x+radius); dx++) {
        const value = values[dy*width+dx];
        if (!Number.isFinite(value)) continue;
        sum += phase ? Math.sin(value*Math.PI/180) : value;
        if (phase) cosine += Math.cos(value*Math.PI/180);
        count++;
      }
    }
    result[i] = phase
      ? Math.hypot(sum, cosine) < 1e-6*count ? NaN : Math.atan2(sum, cosine)*180/Math.PI
      : sum/count;
  }
  return result;
}

export function autoPhaseSignalLimits(values, snr, roi, width, height) {
  if (!validRoi(roi, width, height)) throw new Error("ROI must fit inside the sensor image.");
  if (values.length !== width * height || snr.length !== values.length) {
    throw new Error("Phase and SNR maps must have matching sensor dimensions.");
  }
  const visited = new Uint8Array(values.length), queue = new Int32Array(roi.w * roi.h);
  let bestScore = 0, bestCenter = 0, bestCount = 0;
  // Search circular 50-degree bands; reward connected evidence above the existing SNR=3 gate.
  for (let center = -180; center < 180; center += 5) {
    visited.fill(0);
    const eligible = i => Number.isFinite(values[i]) && Number.isFinite(snr[i]) && snr[i] >= 3
      && Math.abs(((values[i] - center + 180) % 360 + 360) % 360 - 180) <= 25;
    for (let y = roi.y; y < roi.y + roi.h; y++) for (let x = roi.x; x < roi.x + roi.w; x++) {
      const start = y * width + x;
      if (visited[start] || !eligible(start)) continue;
      let head = 0, tail = 1, score = 0;
      queue[0] = start; visited[start] = 1;
      while (head < tail) {
        const i = queue[head++], row = Math.floor(i / width), col = i % width;
        score += Math.min(7, snr[i] - 3);
        for (let ny = Math.max(roi.y, row - 1); ny <= Math.min(roi.y + roi.h - 1, row + 1); ny++) {
          for (let nx = Math.max(roi.x, col - 1); nx <= Math.min(roi.x + roi.w - 1, col + 1); nx++) {
            const neighbor = ny * width + nx;
            if (visited[neighbor] || !eligible(neighbor)) continue;
            visited[neighbor] = 1; queue[tail++] = neighbor;
          }
        }
      }
      // Reject isolated hot pixels; cap each pixel's influence so a spike cannot dominate a path.
      if (tail >= 6 && score > bestScore) {
        bestScore = score; bestCenter = center; bestCount = tail;
      }
    }
  }
  if (!bestCount) throw new Error("Auto found no connected phase signal (at least 6 pixels with SNR > 3). Use an ROI or manual limits.");
  return {low: bestCenter - 25, high: bestCenter + 25, phaseCenter: bestCenter,
    transparentLow: true, transparentHigh: true, signalPixels: bestCount};
}

export function autoOverlayLimits(values, roi, width, height, phase = false, snr = null) {
  if (!validRoi(roi, width, height)) throw new Error("ROI must fit inside the sensor image.");
  if (phase && snr) return autoPhaseSignalLimits(values, snr, roi, width, height);
  const samples = [];
  for (let y = roi.y; y < roi.y + roi.h; y++) for (let x = roi.x; x < roi.x + roi.w; x++) {
    const value = values[y * width + x];
    if (Number.isFinite(value)) samples.push(value);
  }
  if (!samples.length) throw new Error("No valid overlay pixels in the selected region for Auto.");
  samples.sort((a, b) => a - b);
  const quantile = fraction => {
    const position = (samples.length - 1) * fraction, index = Math.floor(position);
    return samples[index] + (samples[Math.min(index + 1, samples.length - 1)] - samples[index]) * (position - index);
  };
  let low = quantile(.01), high = quantile(.995);
  if (phase) {
    const bins = new Uint32Array(72);
    for (const value of samples) bins[Math.floor(((value + 180) % 360 + 360) % 360 / 5)]++;
    const density = Array.from(bins, (_, i) =>
      [1, 2, 3, 2, 1].reduce((sum, weight, j) => sum + weight * bins[(i + j + 70) % 72], 0) / 9);
    const peak = density.indexOf(Math.max(...density));
    const threshold = density[peak] * .2;
    let left = peak, right = peak;
    while (right - left < 71 && density[((left - 1) % 72 + 72) % 72] >= threshold) left--;
    while (right - left < 71 && density[(right + 1) % 72] >= threshold) right++;
    low = -180 + left * 5;
    high = -180 + (right + 1) * 5;
    const midpoint = (low + high) / 2;
    const phaseCenter = ((midpoint + 180) % 360 + 360) % 360 - 180;
    low += phaseCenter - midpoint;
    high += phaseCenter - midpoint;
    return {low, high, phaseCenter, transparentLow: true, transparentHigh: true};
  }
  if (high > low) {
    const bins = new Uint32Array(128);
    for (const value of samples) if (value >= low && value <= high) {
      bins[Math.min(127, Math.floor((value - low) / (high - low) * 128))]++;
    }
    let peak = 0;
    for (let i = 1; i < bins.length; i++) if (bins[i] > bins[peak]) peak = i;
    // Only suppress a low-end background peak; do not erase a dominant hot region.
    if (peak < 64) {
      let edge = peak;
      while (edge < 127 && bins[edge] >= bins[peak] * .2) edge++;
      const threshold = low + edge / 128 * (high - low);
      low = Math.min(threshold, quantile(.9));
    }
  }
  return {low, high, transparentLow: high > low, transparentHigh: false};
}

export function overlayHistogram(values, roi, width, height, minimum, maximum) {
  if (!validRoi(roi, width, height)) throw new Error("ROI must fit inside the sensor image.");
  if (!Number.isFinite(minimum) || !Number.isFinite(maximum) || maximum <= minimum) {
    throw new Error("Histogram domain must have increasing finite limits.");
  }
  const bins = new Uint32Array(128);
  let count = 0;
  for (let y = roi.y; y < roi.y + roi.h; y++) for (let x = roi.x; x < roi.x + roi.w; x++) {
    const value = values[y * width + x];
    if (!Number.isFinite(value)) continue;
    const index = Math.max(0, Math.min(127, Math.floor((value - minimum) / (maximum - minimum) * 128)));
    bins[index]++;
    count++;
  }
  return {bins, count};
}

export function overlayColor(t, palette) {
  t = Math.max(0, Math.min(1, t));
  if (palette === "gray") return [255 * t, 255 * t, 255 * t];
  if (palette === "cyclic") {
    const h = (t * 6) % 6, x = 255 * (1 - Math.abs(h % 2 - 1));
    return [[255, x, 0], [x, 255, 0], [0, 255, x], [0, x, 255], [x, 0, 255], [255, 0, x]][Math.floor(h)];
  }
  const position = t * (INFERNO.length - 1);
  const start = Math.min(INFERNO.length - 2, Math.floor(position));
  return INFERNO[start].map((value, channel) =>
    value + (position - start) * (INFERNO[start + 1][channel] - value));
}

export function overlayPixels(values, roi, width, height, options) {
  if (!validRoi(roi, width, height)) throw new Error("ROI must fit inside the sensor image.");
  const { low, high, opacity, transparentLow, transparentHigh, palette } = options;
  if (!Number.isFinite(low) || !Number.isFinite(high) || high <= low) {
    throw new Error("Colormap upper limit must be greater than the lower limit.");
  }
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let y = roi.y; y < roi.y + roi.h; y++) {
    for (let x = roi.x; x < roi.x + roi.w; x++) {
      const i = y * width + x, value = values[i];
      if (!Number.isFinite(value)) continue;
      const t = (value - low) / (high - low);
      let alpha = opacity;
      // Transparent ends include out-of-range values and feather the nearest 5%.
      if (transparentLow) alpha *= Math.max(0, Math.min(1, t / 0.05));
      if (transparentHigh) alpha *= Math.max(0, Math.min(1, (1 - t) / 0.05));
      pixels.set([...overlayColor(t, palette), 255 * alpha], i * 4);
    }
  }
  return pixels;
}

export function sensorPoint(u, v, width, height, rotation) {
  const displayWidth = rotation % 180 ? height : width;
  const displayHeight = rotation % 180 ? width : height;
  const dx = u * displayWidth - displayWidth / 2;
  const dy = v * displayHeight - displayHeight / 2;
  const angle = -rotation * Math.PI / 180;
  return {
    x: Math.max(0, Math.min(width - 1, Math.floor(dx * Math.cos(angle) - dy * Math.sin(angle) + width / 2 + 1e-9))),
    y: Math.max(0, Math.min(height - 1, Math.floor(dx * Math.sin(angle) + dy * Math.cos(angle) + height / 2 + 1e-9))),
  };
}

export function sensorToDisplayFraction(x, y, width, height, rotation) {
  const displayWidth = rotation % 180 ? height : width;
  const displayHeight = rotation % 180 ? width : height;
  const sx = (x + 0.5) - width / 2;
  const sy = (y + 0.5) - height / 2;
  const angle = (rotation || 0) * Math.PI / 180;
  const dx = sx * Math.cos(angle) - sy * Math.sin(angle);
  const dy = sx * Math.sin(angle) + sy * Math.cos(angle);
  return {
    u: (dx + displayWidth / 2) / displayWidth,
    v: (dy + displayHeight / 2) / displayHeight,
  };
}

export function roiInteractionCursor(point, roi, width, height, rotation = 0, flip = { h: false, v: false }, shiftKey = false) {
  if (!roi || !validRoi(roi, width, height)) return "default";
  if (shiftKey) return "crosshair";
  const corners = [
    { x: roi.x, y: roi.y, sx: -1, sy: -1 },
    { x: roi.x + roi.w - 1, y: roi.y, sx: 1, sy: -1 },
    { x: roi.x, y: roi.y + roi.h - 1, sx: -1, sy: 1 },
    { x: roi.x + roi.w - 1, y: roi.y + roi.h - 1, sx: 1, sy: 1 },
  ];
  const hit = corners.find((c) => Math.hypot(c.x - point.x, c.y - point.y) <= 5);
  if (hit) {
    const rad = (rotation || 0) * Math.PI / 180;
    let vx = hit.sx * Math.cos(rad) - hit.sy * Math.sin(rad);
    let vy = hit.sx * Math.sin(rad) + hit.sy * Math.cos(rad);
    if (flip?.h) vx = -vx;
    if (flip?.v) vy = -vy;
    return vx * vy >= 0 ? "nwse-resize" : "nesw-resize";
  }
  if (point.x >= roi.x && point.x < roi.x + roi.w && point.y >= roi.y && point.y < roi.y + roi.h) {
    return "move";
  }
  return "crosshair";
}
