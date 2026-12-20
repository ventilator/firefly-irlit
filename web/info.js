// Engineering guide charts & Yellow LED with series resistor case study (dependency-free SVG).
const colors = {
  amber: "#e0a445",
  copper: "#d97736",
  moss: "#86b86b",
  terracotta: "#c97a63",
  sand: "#cbb89f",
};
const svgNS = "http://www.w3.org/2000/svg";

function svgElement(name, attributes = {}, text) {
  const element = document.createElementNS(svgNS, name);
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value);
  if (text !== undefined) element.textContent = text;
  return element;
}

function chart(id, {
  title,
  description,
  xRange,
  yRange,
  xTicks,
  yTicks,
  xLabel,
  yLabel,
  logX = false,
  logY = false,
  series,
  thresholds = [],
  thresholdLabel = value => `SNR ${value}`,
}) {
  const host = document.getElementById(id);
  if (!host) return;
  const width = 900, height = 340, left = 74, right = 28, top = 28, bottom = 62;
  const transform = value => (logX ? Math.log10(value) : value);
  const transformY = value => (logY ? Math.log10(value) : value);
  const x = value => left + (transform(value) - transform(xRange[0])) /
    (transform(xRange[1]) - transform(xRange[0])) * (width - left - right);
  const y = value => height - bottom - (transformY(value) - transformY(yRange[0])) /
    (transformY(yRange[1]) - transformY(yRange[0])) * (height - top - bottom);
  const svg = svgElement("svg", {
    viewBox: `0 0 ${width} ${height}`,
    role: "img",
    "aria-labelledby": `${id}-title ${id}-desc`,
  });
  svg.append(
    svgElement("title", { id: `${id}-title` }, title),
    svgElement("desc", { id: `${id}-desc` }, description),
  );
  for (const value of yTicks) {
    svg.append(
      svgElement("line", { x1: left, x2: width - right, y1: y(value), y2: y(value), stroke: "#3b3024" }),
      svgElement("text", { x: left - 12, y: y(value) + 4, "text-anchor": "end" }, value),
    );
  }
  for (const value of xTicks) {
    svg.append(
      svgElement("line", { x1: x(value), x2: x(value), y1: top, y2: height - bottom, stroke: "#2d241b" }),
      svgElement("text", { x: x(value), y: height - bottom + 23, "text-anchor": "middle" }, value),
    );
  }
  for (const value of thresholds) {
    svg.append(
      svgElement("line", {
        x1: left,
        x2: width - right,
        y1: y(value),
        y2: y(value),
        stroke: colors.sand,
        "stroke-dasharray": "5 5",
      }),
      svgElement("text", { x: width - right - 5, y: y(value) - 6, "text-anchor": "end" }, thresholdLabel(value)),
    );
  }
  svg.append(
    svgElement("text", { x: (width + left - right) / 2, y: height - 12, "text-anchor": "middle" }, xLabel),
    svgElement("text", { transform: `translate(18 ${(height + top - bottom) / 2}) rotate(-90)`, "text-anchor": "middle" }, yLabel),
  );
  for (const { points, color, name, markers = true, line = true, dash } of series) {
    if (line && points.length > 1) {
      svg.append(svgElement("polyline", {
        points: points.map(([a, b]) => `${x(a)},${y(b)}`).join(" "),
        fill: "none",
        stroke: color,
        "stroke-width": 2.5,
        "stroke-linejoin": "round",
        "stroke-linecap": "round",
        ...(dash ? { "stroke-dasharray": dash } : {}),
      }));
    }
    if (markers) {
      for (const [a, b] of points) {
        const marker = svgElement("circle", { cx: x(a), cy: y(b), r: 4, fill: color, stroke: "#18130e", "stroke-width": 1 });
        marker.append(svgElement("title", {}, `${name}: ${xLabel} ${Number(a).toPrecision(4)}, ${yLabel} ${Number(b).toPrecision(4)}`));
        svg.append(marker);
      }
    }
  }
  host.replaceChildren(svg);
}

function table(id, caption, headings, rows) {
  const host = document.getElementById(id);
  if (!host) return;
  const element = document.createElement("table");
  const label = document.createElement("caption");
  label.textContent = caption;
  element.append(label);
  const head = element.createTHead().insertRow();
  for (const heading of headings) {
    const th = document.createElement("th");
    th.scope = "col";
    th.textContent = heading;
    head.append(th);
  }
  const body = element.createTBody();
  for (const row of rows) {
    const tr = body.insertRow();
    for (const value of row) tr.insertCell().textContent = value;
  }
  host.replaceChildren(element);
}

// Physics & averaging illustrative models
const power = [], temperature = [];
const tau = 1.5, halfPeriod = 5, attenuation = Math.exp(-halfPeriod / tau);
const low = attenuation / (1 + attenuation), high = 1 / (1 + attenuation);
for (let index = 0; index <= 800; index++) {
  const t = index / 40, phase = t % 10, on = phase < 5;
  power.push([t, on ? 1 : 0]);
  temperature.push([t, on ? 1 - (1 - low) * Math.exp(-phase / tau) : high * Math.exp(-(phase - 5) / tau)]);
}
chart("waveform", {
  title: "Illustrative square-wave power and delayed thermal response",
  description: "Illustration, not measured data: periodic steady-state first-order thermal model at 0.1 Hz and 1.5-second time constant.",
  xRange: [0, 20],
  xTicks: [0, 5, 10, 15, 20],
  xLabel: "Time (s)",
  yRange: [0, 1.1],
  yTicks: [0, 0.5, 1],
  yLabel: "Normalized level",
  series: [
    { points: power, color: colors.amber, name: "Square-wave power", markers: false },
    { points: temperature, color: colors.moss, name: "First-order temperature", markers: false },
  ],
});

const ideal = [], floor = [];
for (let t = 1; t <= 25; t += 0.25) {
  ideal.push([t, Math.sqrt(5 / t)]);
  floor.push([t, Math.sqrt(0.25 + 3.75 / t)]);
}
chart("integration-model", {
  title: "Illustrative averaging benefit with and without a stationary noise floor",
  description: "Illustration, not fitted to measurements: independent noise falls as 1/sqrt(T) while a stationary drift or background floor limits gains.",
  xRange: [1, 25],
  xTicks: [1, 5, 10, 15, 20, 25],
  xLabel: "Integration time (min)",
  yRange: [0, 2.5],
  yTicks: [0, 0.5, 1, 1.5, 2, 2.5],
  yLabel: "Relative uncertainty (1.0 at 5 min)",
  series: [
    { points: ideal, color: colors.moss, name: "Ideal independent noise", markers: false },
    { points: floor, color: colors.amber, name: "With stationary floor", markers: false },
  ],
});

const ledTiles = [
  {
    file: "tile-3v-amp-snr.png",
    badge: "3.0 V / 40.75 mW ON",
    detail: "0.1 Hz · 100 s (10 cycles) · Left: lock-in amplitude (0–12 ADC, peak 11.53 ADC) · Right: pixel SNR (0–80, peak 130.1)",
  },
  {
    file: "tile-3v-cold-phase.png",
    badge: "3.0 V Scene & Phase",
    detail: "0.1 Hz · 100 s · Left: cold baseline IR scene · Right: harmonic phase lag (-180° to +180° where SNR >= 4, core +45.7°)",
  },
  {
    file: "tile-2v-amp-snr.png",
    badge: "2.0 V Knee (matched scale)",
    detail: "0.1 Hz · 100 s · ~3.74 mW ON · Same 0–12 ADC & SNR 0–80 scale as 3.0 V: sub-knee excitation disappears on the linear scale",
  },
  {
    file: "tile-2v-stretched-snr.png",
    badge: "2.0 V Knee (stretched 8x)",
    detail: "0.1 Hz · 100 s · Stretched to 0–1.5 ADC & SNR 0–10: hotspot at (81, 73) reaches only 0.40 ADC (SNR 4.03) near the noise floor",
  },
];

function renderLedGallery() {
  const host = document.getElementById("case-study-gallery");
  if (!host) return;
  const grid = document.createElement("div");
  grid.className = "case-grid";
  for (const item of ledTiles) {
    const card = document.createElement("figure");
    card.className = "case-card";
    const img = document.createElement("img");
    img.src = `led-study/${item.file}`;
    img.loading = "lazy";
    img.width = 512;
    img.height = 192;
    img.alt = `${item.badge}: ${item.detail}`;
    const cap = document.createElement("figcaption");
    const pill = document.createElement("strong");
    pill.textContent = item.badge;
    cap.append(pill, ` ${item.detail}`);
    card.append(img, cap);
    grid.append(card);
  }
  host.replaceChildren(grid);
}
renderLedGallery();

async function renderLedAnalysis() {
  let data;
  try {
    const response = await fetch("led-study/analysis.json");
    if (!response.ok) throw new Error(String(response.status));
    data = await response.json();
  } catch (_err) {
    const anchor = document.getElementById("case-analysis");
    if (anchor) anchor.insertAdjacentText("afterend", " (case-study analysis JSON could not be loaded)");
    return;
  }

  chart("led-iv-power", {
    title: "Measured 21-point I-V and P-V characterization of the yellow LED with series resistor",
    description: "Measured with FNIRSI DPS-150P from 0 to 3.0 V. Current stays below 0.02 mA until the ~1.75 V yellow LED forward knee, then rises linearly to 13.83 mA (40.75 mW) at 3.0 V.",
    xRange: [0, 3.05],
    xTicks: [0, 0.5, 1.0, 1.5, 2.0, 2.5, 3.0],
    xLabel: "Measured terminal voltage (V)",
    yRange: [0, 45],
    yTicks: [0, 10, 20, 30, 40],
    yLabel: "Current (mA) / ON power (mW)",
    series: [
      { points: data.ivCurve.map(p => [p.v, p.mA]), color: colors.moss, name: "Current (mA)" },
      { points: data.ivCurve.map(p => [p.v, p.mW]), color: colors.amber, name: "ON Power (mW)" },
    ],
  });

  const sp = data.spatialProfile;
  chart("led-spatial-profile", {
    title: "Horizontal lock-in amplitude profile through hotspot row y = 73",
    description: "Measured peak amplitude rises from 0.40 ADC at 2.0 V to 11.53 ADC at 3.0 V across the yellow LED + series resistor hotspot.",
    xRange: [-28, 28],
    xTicks: [-25, -15, -5, 0, 5, 15, 25],
    xLabel: "Horizontal pixel offset from hotspot peak (x - 81, pixels)",
    yRange: [0, 12.5],
    yTicks: [0, 3, 6, 9, 12],
    yLabel: "Lock-in amplitude (ADC, peak)",
    series: [
      { points: sp.offsetPx.map((dx, i) => [dx, sp.amp3vAdc[i]]), color: colors.amber, name: "3.0 V (40.75 mW ON)", markers: false },
      { points: sp.offsetPx.map((dx, i) => [dx, sp.amp2vAdc[i]]), color: colors.terracotta, name: "2.0 V (~3.74 mW ON)", markers: false, dash: "6 4" },
    ],
  });

  const fc = data.fundamentalCycle;
  chart("led-cycle-wave", {
    title: "Reconstructed fundamental thermal wave over one 10-second modulation cycle (0.1 Hz)",
    description: "Fundamental component y(phi) = I*sin(phi) - Q*cos(phi) at the hotspot core (81, 73), 5 pixels away in the diffusive halo, and at 2.0 V.",
    xRange: [0, 360],
    xTicks: [0, 90, 180, 270, 360],
    xLabel: "Modulation phase angle (degrees, 0-180° ON, 180-360° OFF)",
    yRange: [-13, 13],
    yTicks: [-12, -6, 0, 6, 12],
    yLabel: "Fundamental swing (ADC)",
    thresholds: [0],
    thresholdLabel: () => "Mean (0 ADC)",
    series: [
      { points: fc.phasesDeg.map((deg, i) => [deg, fc.peak3vAdc[i]]), color: colors.amber, name: "3.0 V hotspot core (81, 73)", markers: false },
      { points: fc.phasesDeg.map((deg, i) => [deg, fc.halo3vAdc[i]]), color: colors.moss, name: "3.0 V halo (+5 px)", markers: false },
      { points: fc.phasesDeg.map((deg, i) => [deg, fc.peak2vAdc[i]]), color: colors.terracotta, name: "2.0 V hotspot core", markers: false, dash: "6 4" },
    ],
  });

  const hist = data.snrHistogram;
  chart("led-snr-hist", {
    title: "Sensor-wide per-pixel SNR distribution (log10 pixel count + 1)",
    description: "At 2.0 V zero pixels exceed SNR 10; at 3.0 V 323 pixels exceed SNR 10 and the hotspot tail extends past SNR 85 (peak 130.1).",
    xRange: [0, 85],
    xTicks: [0, 10, 20, 40, 60, 80],
    xLabel: "Per-pixel SNR (last bin clips >= 85)",
    yRange: [0, 5],
    yTicks: [0, 1, 2, 3, 4, 5],
    yLabel: "log10(pixel count + 1)",
    series: [
      { points: hist.binCenters.map((b, i) => [b, Math.log10(hist.counts3v[i] + 1)]), color: colors.amber, name: "3.0 V (323 px >= SNR 10)", markers: false },
      { points: hist.binCenters.map((b, i) => [b, Math.log10(hist.counts2v[i] + 1)]), color: colors.terracotta, name: "2.0 V (0 px >= SNR 10)", markers: false, dash: "6 4" },
    ],
  });

  table(
    "led-iv-table",
    "Measured 21-point pre-lock-in electrical sweep (FNIRSI DPS-150P, 2-wire, 20 mA compliance).",
    ["Setpoint (V)", "Measured V (V)", "Measured I (mA)", "ON Power (mW)"],
    data.ivCurve.map(p => [p.setV.toFixed(2), p.v.toFixed(3), p.mA.toFixed(3), p.mW.toFixed(3)]),
  );

  table(
    "led-profile-table",
    "Measured Yellow LED with series resistor lock-in comparison (0.1 Hz, 10 cycles, 100 s).",
    ["Run", "Setpoint (V)", "Measured I (mA)", "ON Power (mW)", "Hotspot Amp (ADC)", "Hotspot SNR", "Pixels SNR >= 10"],
    data.runs.map(r => [
      r.label,
      r.setVoltage.toFixed(1),
      r.measuredCurrentMa.toFixed(2),
      r.onPowerMw.toFixed(2),
      r.hotspotAmplitudeAdc.toFixed(2),
      r.hotspotSnr.toFixed(2),
      String(r.pixelsAboveSnr10),
    ]),
  );
}
renderLedAnalysis();
