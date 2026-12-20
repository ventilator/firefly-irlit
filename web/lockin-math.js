// Pure typed-array 4-term harmonic + linear drift least-squares lock-in estimator,
// connected-component hotspot detector, and timing diagnostics.
// Zero external dependencies; runs identically in Browser Main Thread, Web Worker, and Node.js.

export const MAP_NAMES = ["cold", "delta", "amplitude", "phase", "inphase", "quadrature", "noise", "snr", "drift"];
export const FILE_MAP_NAMES = ["cold", "amplitude", "phase", "inphase", "quadrature", "noise", "snr", "drift"];

export function invert4x4(matrix) {
  const a = Float64Array.from(matrix);
  const inv = new Float64Array(16);
  inv[0] = 1; inv[5] = 1; inv[10] = 1; inv[15] = 1;

  for (let col = 0; col < 4; col++) {
    let pivot = col;
    let maxVal = Math.abs(a[col * 4 + col]);
    for (let row = col + 1; row < 4; row++) {
      const v = Math.abs(a[row * 4 + col]);
      if (v > maxVal) { maxVal = v; pivot = row; }
    }
    if (!(maxVal > 1e-30)) throw new Error("Singular 4x4 Gram matrix.");
    if (pivot !== col) {
      for (let j = 0; j < 4; j++) {
        const ta = a[col * 4 + j]; a[col * 4 + j] = a[pivot * 4 + j]; a[pivot * 4 + j] = ta;
        const ti = inv[col * 4 + j]; inv[col * 4 + j] = inv[pivot * 4 + j]; inv[pivot * 4 + j] = ti;
      }
    }
    const diag = a[col * 4 + col];
    for (let j = 0; j < 4; j++) {
      a[col * 4 + j] /= diag;
      inv[col * 4 + j] /= diag;
    }
    for (let row = 0; row < 4; row++) {
      if (row === col) continue;
      const factor = a[row * 4 + col];
      if (factor === 0) continue;
      for (let j = 0; j < 4; j++) {
        a[row * 4 + j] -= factor * a[col * 4 + j];
        inv[row * 4 + j] -= factor * inv[col * 4 + j];
      }
    }
  }
  return inv;
}

export function cond2Symmetric4x4(gram) {
  // Exact Jacobi eigenvalue solver for 4x4 real symmetric Gram matrix (matches np.linalg.cond).
  const m = Float64Array.from(gram);
  for (let sweep = 0; sweep < 32; sweep++) {
    let p = 0, q = 1, maxOff = 0;
    for (let i = 0; i < 4; i++) {
      for (let j = i + 1; j < 4; j++) {
        const v = Math.abs(m[i * 4 + j]);
        if (v > maxOff) { maxOff = v; p = i; q = j; }
      }
    }
    if (maxOff < 1e-15) break;
    const app = m[p * 4 + p];
    const aqq = m[q * 4 + q];
    const apq = m[p * 4 + q];
    const tau = (aqq - app) / (2 * apq);
    const t = tau >= 0 ? 1 / (tau + Math.hypot(1, tau)) : -1 / (-tau + Math.hypot(1, tau));
    const c = 1 / Math.hypot(1, t);
    const s = t * c;
    for (let k = 0; k < 4; k++) {
      if (k === p || k === q) continue;
      const mkp = m[k * 4 + p];
      const mkq = m[k * 4 + q];
      m[k * 4 + p] = m[p * 4 + k] = c * mkp - s * mkq;
      m[k * 4 + q] = m[q * 4 + k] = s * mkp + c * mkq;
    }
    m[p * 4 + p] = c * c * app - 2 * s * c * apq + s * s * aqq;
    m[q * 4 + q] = s * s * app + 2 * s * c * apq + c * c * aqq;
    m[p * 4 + q] = m[q * 4 + p] = 0;
  }
  let minEig = Infinity, maxEig = 0;
  for (let i = 0; i < 4; i++) {
    const ev = Math.abs(m[i * 4 + i]);
    if (ev < minEig) minEig = ev;
    if (ev > maxEig) maxEig = ev;
  }
  return minEig > 0 ? maxEig / minEig : Infinity;
}

export class HarmonicFit {
  constructor(width, height, frequency, duration) {
    this.width = width;
    this.height = height;
    this.size = width * height;
    this.frequency = frequency;
    this.duration = duration;
    this.gram = new Float64Array(16);
    this.xy0 = new Float64Array(this.size);
    this.xy1 = new Float64Array(this.size);
    this.xy2 = new Float64Array(this.size);
    this.xy3 = new Float64Array(this.size);
    this.yy = new Float64Array(this.size);
    this.count = 0;
    this.lastUncertainty = null;
  }

  add(t, image) {
    const n = this.size;
    if (image.length !== n) throw new Error(`Expected frame of ${n} pixels, got ${image.length}.`);
    if (t > 2 * this.duration) {
      const scale = this.duration / t;
      for (let j = 0; j < 4; j++) this.gram[4 + j] *= scale;
      for (let i = 0; i < 4; i++) this.gram[i * 4 + 1] *= scale;
      for (let p = 0; p < n; p++) this.xy1[p] *= scale;
      this.duration = t;
    }
    const theta = 2 * Math.PI * this.frequency * t;
    const r0 = 1;
    const r1 = t / this.duration;
    const r2 = Math.sin(theta);
    const r3 = Math.cos(theta);
    const row = [r0, r1, r2, r3];
    for (let i = 0; i < 4; i++) {
      for (let j = 0; j < 4; j++) {
        this.gram[i * 4 + j] += row[i] * row[j];
      }
    }
    const { xy0, xy1, xy2, xy3, yy } = this;
    for (let p = 0; p < n; p++) {
      const v = image[p];
      xy0[p] += v;
      xy1[p] += r1 * v;
      xy2[p] += r2 * v;
      xy3[p] += r3 * v;
      yy[p] += v * v;
    }
    this.count++;
  }

  maps() {
    if (this.count <= 8 || cond2Symmetric4x4(this.gram) > 1e8) {
      throw new Error("Insufficient phase coverage for a stable harmonic fit.");
    }
    const inv = invert4x4(this.gram);
    const n = this.size;
    const dof = this.count - 4;
    const duration = this.duration;

    const amplitude = new Float32Array(n);
    const phase = new Float32Array(n);
    const inphase = new Float32Array(n);
    const quadrature = new Float32Array(n);
    const noise = new Float32Array(n);
    const snr = new Float32Array(n);
    const drift = new Float32Array(n);
    const uncertainty = new Float32Array(n);

    const i00 = inv[0], i01 = inv[1], i02 = inv[2], i03 = inv[3];
    const i10 = inv[4], i11 = inv[5], i12 = inv[6], i13 = inv[7];
    const i20 = inv[8], i21 = inv[9], i22 = inv[10], i23 = inv[11];
    const i30 = inv[12], i31 = inv[13], i32 = inv[14], i33 = inv[15];
    const { xy0, xy1, xy2, xy3, yy } = this;
    const radToDeg = 180 / Math.PI;

    for (let p = 0; p < n; p++) {
      const x0 = xy0[p], x1 = xy1[p], x2 = xy2[p], x3 = xy3[p];
      const c0 = i00 * x0 + i01 * x1 + i02 * x2 + i03 * x3;
      const c1 = i10 * x0 + i11 * x1 + i12 * x2 + i13 * x3;
      const a = i20 * x0 + i21 * x1 + i22 * x2 + i23 * x3;
      const b = i30 * x0 + i31 * x1 + i32 * x2 + i33 * x3;
      const amp = Math.hypot(a, b);
      const fittedEnergy = c0 * x0 + c1 * x1 + a * x2 + b * x3;
      const residual = Math.max(yy[p] - fittedEnergy, 0);
      const variance = residual / dof;
      const ampVar = (a * a * i22 + b * b * i33 + 2 * a * b * i23) * variance / Math.max(amp * amp, 1e-20);
      const unc = Math.sqrt(Math.max(ampVar, 0));
      const s = amp / Math.max(unc, 1e-10);

      amplitude[p] = amp;
      inphase[p] = a;
      quadrature[p] = -b;
      noise[p] = Math.sqrt(variance);
      snr[p] = s;
      drift[p] = c1 / duration;
      uncertainty[p] = unc;
      phase[p] = s < 3 ? NaN : Math.atan2(-b, a) * radToDeg;
    }

    this.lastUncertainty = uncertainty;
    return { amplitude, phase, inphase, quadrature, noise, snr, drift };
  }
}

export function medianFinite(values) {
  const finite = [];
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (Number.isFinite(v)) finite.push(v);
  }
  if (!finite.length) return NaN;
  const arr = Float64Array.from(finite).sort();
  const mid = arr.length >> 1;
  return arr.length & 1 ? arr[mid] : 0.5 * (arr[mid - 1] + arr[mid]);
}

export function gaussianBlur3x3(src, width = 256, height = 192) {
  // Matches cv2.GaussianBlur(src, (3, 3), 0) with BORDER_REFLECT_101 ([0.25, 0.5, 0.25]).
  const horiz = new Float32Array(width * height);
  const dst = new Float32Array(width * height);
  const reflect = (idx, limit) => (idx < 0 ? Math.min(-idx, limit - 1) : idx >= limit ? Math.max(2 * limit - 2 - idx, 0) : idx);

  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const xm = reflect(x - 1, width);
      const xp = reflect(x + 1, width);
      const l = src[row + xm], c = src[row + x], r = src[row + xp];
      horiz[row + x] = 0.25 * l + 0.5 * c + 0.25 * r;
    }
  }
  for (let y = 0; y < height; y++) {
    const ym = reflect(y - 1, height) * width;
    const yc = y * width;
    const yp = reflect(y + 1, height) * width;
    for (let x = 0; x < width; x++) {
      dst[yc + x] = 0.25 * horiz[ym + x] + 0.5 * horiz[yc + x] + 0.25 * horiz[yp + x];
    }
  }
  return dst;
}

export function findHotspots(maps, width = 256, height = 192) {
  const { amplitude, snr, inphase, quadrature } = maps;
  const size = width * height;
  // Replace NaN with 0 for smoothing if masked pixels exist, while checking finite mask.
  const cleanAmp = Float32Array.from(amplitude, (v) => (Number.isFinite(v) ? v : 0));
  const smooth = gaussianBlur3x3(cleanAmp, width, height);
  const med = medianFinite(smooth);
  if (!Number.isFinite(med)) return [];
  const absDev = new Float32Array(size);
  let maxSmooth = -Infinity;
  for (let i = 0; i < size; i++) {
    const v = smooth[i];
    absDev[i] = Math.abs(v - med);
    if (v > maxSmooth) maxSmooth = v;
  }
  const mad = medianFinite(absDev);
  const threshold = Math.max(med + 6 * mad, maxSmooth * 0.2);

  const mask = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    if (Number.isFinite(amplitude[i]) && smooth[i] > threshold && snr[i] >= 5) mask[i] = 1;
  }

  const visited = new Uint8Array(size);
  const queue = new Int32Array(size);
  const regions = [];

  for (let start = 0; start < size; start++) {
    if (!mask[start] || visited[start]) continue;
    let head = 0, tail = 0;
    queue[tail++] = start;
    visited[start] = 1;
    let minX = width, maxX = 0, minY = height, maxY = 0;
    let sumA = 0, sumQ = 0, peak = -Infinity;
    const snrVals = [];

    while (head < tail) {
      const idx = queue[head++];
      const x = idx % width;
      const y = (idx - x) / width;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      sumA += inphase[idx];
      sumQ += quadrature[idx];
      if (amplitude[idx] > peak) peak = amplitude[idx];
      snrVals.push(snr[idx]);

      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) continue;
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = x + dx;
          if (nx < 0 || nx >= width) continue;
          const nIdx = ny * width + nx;
          if (mask[nIdx] && !visited[nIdx]) {
            visited[nIdx] = 1;
            queue[tail++] = nIdx;
          }
        }
      }
    }

    const area = tail;
    if (area < 4) continue;
    const meanA = sumA / area;
    const meanQ = sumQ / area;
    const x0 = Math.max(0, minX - 4);
    const y0 = Math.max(0, minY - 4);
    const x1 = Math.min(width, maxX + 1 + 4);
    const y1 = Math.min(height, maxY + 1 + 4);
    regions.push({
      x: x0,
      y: y0,
      w: x1 - x0,
      h: y1 - y0,
      pixels: area,
      amplitude: Math.hypot(meanA, meanQ),
      phase: Math.atan2(meanQ, meanA) * (180 / Math.PI),
      peak,
      snr: medianFinite(snrVals),
    });
  }

  regions.sort((a, b) => b.amplitude - a.amplitude);
  return regions.slice(0, 5);
}

export function timingQuality(frequency, edges) {
  if (!edges?.length) return null;
  let bracket = 0;
  let jitter = 0;
  for (const item of edges) {
    if (item.bracket > bracket) bracket = item.bracket;
    const aj = Math.abs(item.jitter);
    if (aj > jitter) jitter = aj;
  }
  const origin = edges[0].bracket;
  const serialDegrees = 360 * frequency * (bracket + origin) / 2;
  const scheduleDegrees = 360 * frequency * jitter;
  const nominalFramesPerCycle = 25 / frequency;
  return {
    maxReadbackBracketSeconds: bracket,
    serialRelativePhaseBoundDegrees: serialDegrees,
    maxScheduleErrorDegrees: scheduleDegrees,
    nominalFramesPerCycle,
    absolutePhaseValidated: false,
    assessment: (serialDegrees + scheduleDegrees > 5 || nominalFramesPerCycle < 10)
      ? "Exploratory phase: serial timing or sampling exceeds 5-degree / 10-frame guideline."
      : "Serial timing meets 5-degree guideline; absolute phase still unvalidated.",
    limitation: "Bracket bounds command acknowledgement, not analog settling. Camera exposure/transport delay is unmeasured; no hardware synchronization.",
  };
}

export function summarizeMaps(maps, uncertainty = null, width = 256, height = 192) {
  const { amplitude, phase, noise, drift } = maps;
  const size = width * height;
  let peakIdx = -1;
  let peakAmp = -Infinity;
  let validAmplitude = 0;
  let validPhase = 0;
  for (let i = 0; i < size; i++) {
    const a = amplitude[i];
    if (!Number.isFinite(a)) continue;
    validAmplitude++;
    if (a > peakAmp) { peakAmp = a; peakIdx = i; }
    if (Number.isFinite(phase[i])) validPhase++;
  }
  const peakX = peakIdx >= 0 ? peakIdx % width : 0;
  const peakY = peakIdx >= 0 ? (peakIdx - peakX) / width : 0;
  const peakPhase = peakIdx >= 0 && Number.isFinite(phase[peakIdx]) ? Number(phase[peakIdx]) : null;
  const medNoise = medianFinite(noise);
  const medDrift = medianFinite(drift);
  const medUnc = uncertainty ? medianFinite(uncertainty) : null;
  return {
    peakAmplitude: peakIdx >= 0 ? Number(peakAmp) : null,
    peakXY: peakIdx >= 0 ? [peakX, peakY] : null,
    peakPhase,
    medianNoise: Number.isFinite(medNoise) ? medNoise : null,
    medianAmplitudeUncertainty: medUnc !== null && Number.isFinite(medUnc) ? medUnc : null,
    medianDriftADCPerSecond: Number.isFinite(medDrift) ? medDrift : null,
    validPhasePercent: validAmplitude > 0 ? (100 * validPhase / validAmplitude) : 0,
    hotspots: findHotspots(maps, width, height),
  };
}
