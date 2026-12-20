import { simulatedPlotWatermarkSvg } from "./watermark.js";

export function engineering(value, unit) {
  const magnitude = Math.abs(value);
  const [factor, prefix] = magnitude >= 1e6 ? [1e6, "M"] : magnitude >= 1e3 ? [1e3, "k"]
    : magnitude >= 1 || magnitude === 0 ? [1, ""] : magnitude >= 1e-3 ? [1e-3, "m"]
    : magnitude >= 1e-6 ? [1e-6, "u"] : magnitude >= 1e-9 ? [1e-9, "n"] : [1e-12, "p"];
  return `${Number((value / factor).toPrecision(3))} ${prefix}${unit}`;
}

export function traceCsv(points) {
  return "setVoltage_V,measuredVoltage_V,measuredCurrent_A,power_mW,compliance,timestamp\n"
    + points.map(p => [p.setVoltage, p.voltage, p.current, p.powerMilliwatts,
      p.compliance, p.timestamp].join(",")).join("\n") + "\n";
}

export function traceBounds(points) {
  const axis = key => {
    const values = points.map(point => point[key]);
    const low = Math.min(0, ...values), high = Math.max(0, ...values);
    const padding = Math.max((high - low) * .1, key === "voltage" ? .001 : 1e-12);
    return [low - padding, high + padding];
  };
  return {x: axis("voltage"), y: axis("current")};
}

export class ElectricalPlot {
  constructor(container) {
    this.container = container;
    container.innerHTML = `<h3>Electrical connection check: measured I-V</h3>
      <p class="note">Wheel / +/-: zoom; drag: pan; double-click / R: reset. Hover for measured values. Two-wire.</p>
      <svg viewBox="0 0 640 280" tabindex="0" role="img" aria-label="Measured current versus voltage; wheel or plus/minus to zoom, drag to pan, R to reset" style="width:100%;max-height:300px;touch-action:none"></svg>
      <p class="note" role="status"></p><button type="button">Reset plot</button>
      <button type="button">Download curve CSV</button>`;
    this.svg = container.querySelector("svg");
    this.note = container.querySelector('[role="status"]');
    const [reset, csv] = container.querySelectorAll("button");
    reset.onclick = () => this.reset();
    csv.onclick = () => {
      const url = URL.createObjectURL(new Blob([traceCsv(this.points)], {type: "text/csv"}));
      const a = document.createElement("a");
      a.href = url; a.download = "electrical-curve.csv"; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    };
    this.svg.addEventListener("wheel", event => {
      event.preventDefault();
      this.zoom(event.deltaY > 0 ? 1.2 : 1 / 1.2);
    }, {passive: false});
    this.svg.addEventListener("keydown", event => {
      if (["+", "=", "-", "r", "R"].includes(event.key)) {
        event.preventDefault();
        if (event.key.toLowerCase() === "r") this.reset();
        else this.zoom(event.key === "-" ? 1.2 : 1 / 1.2);
      }
    });
    this.svg.addEventListener("dblclick", () => this.reset());
    this.svg.addEventListener("pointerdown", event => {
      this.svg.setPointerCapture(event.pointerId);
      this.drag = {x: event.clientX, y: event.clientY, bounds: structuredClone(this.bounds)};
    });
    this.svg.addEventListener("pointerup", () => { this.drag = null; });
    this.svg.addEventListener("pointercancel", () => { this.drag = null; });
    this.svg.addEventListener("pointermove", event => this.pointer(event));
    this.simulated = false;
    this.update([]);
  }

  update(points, simulated = false) {
    const nextSimulated = Boolean(simulated);
    if (JSON.stringify(points) === JSON.stringify(this.points) && this.simulated === nextSimulated) return;
    this.points = points.filter(p => Number.isFinite(p.voltage) && Number.isFinite(p.current));
    this.simulated = nextSimulated;
    this.container.hidden = !this.points.length;
    this.reset();
  }

  reset() {
    this.bounds = traceBounds(this.points);
    this.draw();
  }

  zoom(factor) {
    const original = traceBounds(this.points);
    const next = {};
    for (const key of ["x", "y"]) {
      const [low, high] = this.bounds[key], center = (low + high) / 2;
      const ratio = (high - low) * factor / (original[key][1] - original[key][0]);
      if (ratio < 1e-6 || ratio > 1e6) return;
      next[key] = [center + (low - center) * factor, center + (high - center) * factor];
    }
    this.bounds = next;
    this.draw();
  }

  pointer(event) {
    const rect = this.svg.getBoundingClientRect();
    if (this.drag) {
      for (const [key, pixels, delta] of [
        ["x", rect.width * 545 / 640, event.clientX - this.drag.x],
        ["y", -rect.height * 200 / 280, event.clientY - this.drag.y],
      ]) {
        const [low, high] = this.drag.bounds[key], shift = delta / pixels * (high - low);
        this.bounds[key] = [low - shift, high - shift];
      }
      this.draw();
    }
    const x = (event.clientX - rect.left) / rect.width * 640;
    const y = (event.clientY - rect.top) / rect.height * 280;
    const nearest = this.points.reduce((best, p) => {
      const distance = (this.x(p.voltage) - x) ** 2 + (this.y(p.current) - y) ** 2;
      return !best || distance < best.distance ? {p, distance} : best;
    }, null);
    if (nearest) {
      const p = nearest.p;
      this.note.textContent = `${engineering(p.voltage, "V")} / ${engineering(p.current, "A")} / `
        + `${engineering(p.powerMilliwatts / 1000, "W")}${p.compliance ? " | Current compliance active" : ""}`;
    }
  }

  x(value) { return 75 + (value - this.bounds.x[0]) / (this.bounds.x[1] - this.bounds.x[0]) * 545; }
  y(value) { return 225 - (value - this.bounds.y[0]) / (this.bounds.y[1] - this.bounds.y[0]) * 200; }

  draw() {
    const ticks = [];
    for (let i = 0; i <= 4; i++) {
      const x = this.bounds.x[0] + (this.bounds.x[1] - this.bounds.x[0]) * i / 4;
      const y = this.bounds.y[0] + (this.bounds.y[1] - this.bounds.y[0]) * i / 4;
      ticks.push(`<text x="${75 + 545 * i / 4}" y="244" text-anchor="middle">${engineering(x, "V")}</text>`);
      ticks.push(`<text x="67" y="${229 - 200 * i / 4}" text-anchor="end">${engineering(y, "A")}</text>`);
    }
    this.svg.innerHTML = `<defs><clipPath id="electrical-clip"><rect x="75" y="25" width="545" height="200"/></clipPath></defs>
      <g fill="currentColor" font-size="11"><path d="M75 25V225H620" fill="none" stroke="currentColor"/>
      ${ticks.join("")}<text x="340" y="270" text-anchor="middle">Measured voltage (V)</text>
      <text x="75" y="14">Measured current (A)</text></g>
      <g clip-path="url(#electrical-clip)"><polyline fill="none" stroke="#e0a445" stroke-width="2"
      points="${this.points.map(p => `${this.x(p.voltage)},${this.y(p.current)}`).join(" ")}"/>
      ${this.points.map(p => `<circle cx="${this.x(p.voltage)}" cy="${this.y(p.current)}" r="3"
      fill="${p.compliance ? "#d96552" : "#e0a445"}"/>`).join("")}</g>
      ${this.simulated ? simulatedPlotWatermarkSvg(75, 25, 545, 200) : ""}`;
  }
}
