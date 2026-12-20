// Pixel-wise temporal mean; Float64 sums keep 16-bit ADC averages exact over minutes.
export class FrameAccumulator {
  constructor(size) {
    if (!Number.isInteger(size) || size < 1) throw new Error("Frame size must be a positive integer.");
    this.sum = new Float64Array(size);
    this.count = 0;
  }

  add(frame) {
    if (frame.length !== this.sum.length) throw new Error("Frame dimensions changed during integration.");
    for (let i = 0; i < frame.length; i++) this.sum[i] += frame[i];
    this.count++;
  }

  mean() {
    if (!this.count) throw new Error("No frames were integrated.");
    return Float32Array.from(this.sum, value => value / this.count);
  }
}

export class ExponentialFrameIntegrator {
  constructor(size, alpha = 0.1) {
    if (!Number.isInteger(size) || size < 1) throw new Error("Frame size must be a positive integer.");
    if (!Number.isFinite(alpha) || alpha <= 0 || alpha > 1) throw new RangeError(`Invalid EMA alpha: ${alpha}`);
    this.alpha = alpha;
    this.estimate = new Float64Array(size);
    this.count = 0;
  }

  add(frame) {
    if (frame.length !== this.estimate.length) throw new Error("Frame dimensions changed during integration.");
    if (this.count === 0) {
      for (let i = 0; i < frame.length; i++) this.estimate[i] = frame[i];
    } else {
      const a = this.alpha;
      const keep = 1 - a;
      for (let i = 0; i < frame.length; i++) this.estimate[i] = keep * this.estimate[i] + a * frame[i];
    }
    this.count++;
    return Float32Array.from(this.estimate);
  }

  effectiveFrames() {
    return this.count ? Math.min(this.count, (2 - this.alpha) / this.alpha) : 0;
  }

  reset() {
    this.estimate.fill(0);
    this.count = 0;
  }
}
