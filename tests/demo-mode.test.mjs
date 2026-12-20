import assert from "node:assert/strict";
import test from "node:test";

import { VirtualPcbBench, HOTSPOTS, VIRTUAL_HEIGHT, VIRTUAL_WIDTH } from "../web/virtual-bench.js";
import { VirtualPcbSource } from "../web/drivers/virtual-source.js";
import { connectWebSerialSource, isWebSerialSourceSupported } from "../web/drivers/index.js";
import { HarmonicFit, findHotspots } from "../web/lockin-math.js";
import {
  SIMULATED_BADGE_TEXT,
  SIMULATED_PLOT_WATERMARK,
  drawSimulatedCanvasBadge,
  drawSimulatedPlotWatermarkCanvas,
  isSimulatedLockInState,
  simulatedPlotWatermarkSvg,
} from "../web/watermark.js";
import { VirtualDps150, fitCapacitance, fitResistance } from "../web/dps150.js";
import { BrowserWorkerLockInTransport } from "../web/lockin-transport.js";

function pixelRmsAcrossFrames(frames, x, y, width = VIRTUAL_WIDTH) {
  const idx = y * width + x;
  const n = frames.length;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += frames[i][idx];
  const mean = sum / n;
  let sq = 0;
  for (let i = 0; i < n; i++) {
    const d = frames[i][idx] - mean;
    sq += d * d;
  }
  return Math.sqrt(sq / (n - 1));
}

test("VirtualPcbBench and VirtualPcbSource deliver 10 mA at 3.3 V (33 mW) with T2S+-matched noise", async () => {
  assert.equal(isWebSerialSourceSupported("virtual"), true);
  const regDriver = await connectWebSerialSource("virtual");
  assert.equal(regDriver.simulated, true);
  assert.match(await regDriver.identify(), /VIRTUAL-PSU-330OHM/);
  await regDriver.close();

  const bench = new VirtualPcbBench({ seed: 12345 });
  const direct = new VirtualPcbSource(bench);
  await direct.open();
  await direct.configure(0.02, 3.3);

  // Cold noise check (output off): ~2.35 ADC RMS per pixel across 80 frames.
  const coldFrames = [];
  for (let i = 0; i < 80; i++) {
    coldFrames.push(bench.nextFrame(0.04).slice());
  }
  const rmsCenter = pixelRmsAcrossFrames(coldFrames, 40, 40);
  const rmsCorner = pixelRmsAcrossFrames(coldFrames, 210, 150);
  assert.ok(rmsCenter > 1.7 && rmsCenter < 3.1, `expected ~2.35 ADC RMS, got ${rmsCenter}`);
  assert.ok(rmsCorner > 1.7 && rmsCorner < 3.1, `expected ~2.35 ADC RMS, got ${rmsCorner}`);

  // Output ON at 3.3 V, 20 mA compliance -> ~10.0 mA across 330 Ohm (33 mW).
  await direct.setVoltage(3.3);
  await direct.output(true);
  const [vOn, iOn] = await direct.measure();
  assert.ok(Math.abs(vOn - 3.3) < 0.01, `voltage=${vOn}`);
  assert.ok(Math.abs(iOn - 0.01) < 0.0005, `current=${iOn}`);
  assert.ok(Math.abs(vOn * iOn - 0.033) < 0.002, `power=${vOn * iOn}`);
  assert.equal(bench.electricalState().compliance, false);

  // Compliance clamp check at 3.3 V with 5 mA limit -> ~5 mA, ~1.65 V.
  await direct.configure(0.005, 3.3);
  await direct.setVoltage(3.3);
  await direct.output(true);
  const [vCc, iCc] = await direct.measure();
  assert.equal(bench.electricalState().compliance, true);
  assert.ok(Math.abs(iCc - 0.005) < 0.0003, `cc current=${iCc}`);
  assert.ok(Math.abs(vCc - 1.65) < 0.05, `cc voltage=${vCc}`);

  await direct.close();
  const [vOff, iOff] = await direct.open().then(() => direct.measure());
  assert.ok(vOff < 0.005);
  assert.ok(Math.abs(iOff) < 1e-4);
  await direct.close();
});

test("VirtualPcbBench lock-in simulation recovers 2 hotspots with distinct phases through HarmonicFit", () => {
  const bench = new VirtualPcbBench({ seed: 202604 });
  bench.setVoltage = 3.3;
  bench.currentLimit = 0.02;
  bench.outputEnabled = false;
  const freqHz = 0.5;
  const periodS = 1 / freqHz;
  const dt = 1 / 25;

  // Cold reference (50 frames = 2 s).
  const totalPixels = VIRTUAL_WIDTH * VIRTUAL_HEIGHT;
  const coldMean = new Float32Array(totalPixels);
  const coldSumSq = new Float64Array(totalPixels);
  const coldN = 50;
  for (let i = 0; i < coldN; i++) {
    const f = bench.nextFrame(dt);
    for (let p = 0; p < totalPixels; p++) {
      coldMean[p] += f[p];
      coldSumSq[p] += f[p] * f[p];
    }
  }
  const coldStd = new Float32Array(totalPixels);
  for (let p = 0; p < totalPixels; p++) {
    coldMean[p] /= coldN;
    const variance = Math.max(0.01, coldSumSq[p] / coldN - coldMean[p] * coldMean[p]);
    coldStd[p] = Math.sqrt(variance);
  }

  // Run 12 modulation cycles at 0.5 Hz (24 s = 600 frames at 25 Hz).
  const fit = new HarmonicFit(VIRTUAL_WIDTH, VIRTUAL_HEIGHT, freqHz, 24.0);
  const totalFrames = 12 * 50;
  for (let i = 0; i < totalFrames; i++) {
    const elapsed = i * dt;
    const phasePos = (elapsed % periodS) / periodS;
    bench.outputEnabled = phasePos < 0.5;
    const frame = bench.nextFrame(dt);
    fit.add(elapsed, frame);
  }

  const maps = fit.maps();
  const u1 = HOTSPOTS[0];
  const u2 = HOTSPOTS[1];
  const idx1 = u1.y * VIRTUAL_WIDTH + u1.x;
  const idx2 = u2.y * VIRTUAL_WIDTH + u2.x;

  const amp1 = maps.amplitude[idx1];
  const amp2 = maps.amplitude[idx2];
  const snr1 = maps.snr[idx1];
  const snr2 = maps.snr[idx2];
  const phase1 = maps.phase[idx1];
  const phase2 = maps.phase[idx2];

  assert.ok(amp1 > 4.0, `expected strong U1 amplitude, got ${amp1}`);
  assert.ok(amp2 > 1.8, `expected clear U2 amplitude, got ${amp2}`);
  assert.ok(snr1 > 12, `expected high U1 SNR, got ${snr1}`);
  assert.ok(snr2 > 6, `expected clear U2 SNR, got ${snr2}`);

  // Phase difference between fast bare die U1 (~14 deg lag) and encapsulated U2 (~92 deg lag).
  let dPhase = Math.abs(phase1 - phase2);
  if (dPhase > 180) dPhase = 360 - dPhase;
  assert.ok(dPhase > 45 && dPhase < 120, `expected distinct hotspot phases (>45 deg separation), got ${phase1.toFixed(1)} vs ${phase2.toFixed(1)} (delta=${dPhase.toFixed(1)})`);

  // Hotspot finder detects both PCB hotspots (bounding boxes include 4 px padding).
  const spots = findHotspots(maps, VIRTUAL_WIDTH, VIRTUAL_HEIGHT);
  assert.ok(spots.length >= 2, `expected >=2 hotspots, got ${spots.length}`);
  const nearSpot = (target) => spots.find((s) => (
    target.x >= s.x && target.x <= s.x + s.w && target.y >= s.y && target.y <= s.y + s.h
  ));
  assert.ok(nearSpot(u1), `missing hotspot near U1 (${u1.x}, ${u1.y})`);
  assert.ok(nearSpot(u2), `missing hotspot near U2 (${u2.x}, ${u2.y})`);
});

test("VirtualDps150 simulates 330 Ohm PCB curve trace (10 mA @ 3.3 V) and 1 mF capacitance", async () => {
  const vDps = new VirtualDps150({ rLoadOhms: 330.0, capacitanceFarads: 1.0e-3 });
  const info = await vDps.connect();
  assert.equal(vDps.simulated, true);
  assert.match(info.model, /SIMULATED/);

  await vDps.setCurrent(0.02);
  await vDps.setVoltage(3.3);
  await vDps.setOutput(true);
  const st = await vDps.readAll();
  assert.ok(Math.abs(st.outputVoltage - 3.3) < 0.01);
  assert.ok(Math.abs(st.outputCurrent - 0.01) < 0.0005);

  // Quick 8-point I-V sweep from 0 to 3.3 V fits ~330 Ohm.
  const pts = [];
  for (let k = 0; k <= 7; k++) {
    const v = (3.3 * k) / 7;
    await vDps.setVoltage(v);
    const r = await vDps.readAll();
    pts.push({ vSet: v, vOut: r.outputVoltage, iOut: r.outputCurrent, mode: r.mode });
  }
  const fitR = fitResistance(pts);
  assert.equal(fitR.status, "ok");
  assert.ok(Math.abs(fitR.rOhm - 330) < 8, `expected ~330 Ohm, got ${fitR.rOhm}`);

  // Capacitance mode charges 1.00 mF capacitor linearly under CC (15 mA -> 15 V/s).
  vDps.setLoadMode("cap");
  await vDps.safeOff();
  vDps.vCap = 0;
  await vDps.setCurrent(0.015);
  await vDps.setVoltage(5.0);
  await vDps.setOutput(true);
  const capPts = [];
  const t0 = performance.now();
  for (let i = 0; i < 16; i++) {
    const r = await vDps.readAll();
    capPts.push({ idx: i, t: (performance.now() - t0) / 1000, vOut: r.outputVoltage, iOut: r.outputCurrent, mode: r.mode });
  }
  const fitC = fitCapacitance(capPts, 5.0, 0.015, 0);
  assert.equal(fitC.status, "ok");
  assert.ok(fitC.cFarads > 0.85e-3 && fitC.cFarads < 1.15e-3, `expected ~1 mF, got ${fitC.cFarads}`);
  await vDps.disconnect();
});

test("Simulated watermark helpers stamp canvases and SVG plots non-destructively", () => {
  const calls = [];
  const mockCtx = {
    canvas: { width: 512, height: 384 },
    save() { calls.push("save"); },
    restore() { calls.push("restore"); },
    setTransform() {},
    beginPath() {},
    arc() {},
    fillRect() {},
    strokeRect() {},
    fill() {},
    stroke() {},
    measureText(txt) { return { width: txt.length * 7 }; },
    fillText(txt) { calls.push(`text:${txt}`); },
  };
  drawSimulatedCanvasBadge(mockCtx, 512, 384);
  drawSimulatedPlotWatermarkCanvas(mockCtx, { x: 40, y: 20, w: 400, h: 240 });
  assert.ok(calls.includes(`text:${SIMULATED_BADGE_TEXT}`));
  assert.ok(calls.includes(`text:${SIMULATED_PLOT_WATERMARK}`));

  const svgFrag = simulatedPlotWatermarkSvg({ x: 40, y: 12, w: 500, h: 160 });
  assert.match(svgFrag, /SIMULATED DEMO/);

  const plotSvg = simulatedPlotWatermarkSvg(75, 25, 545, 200);
  assert.match(plotSvg, /SIMULATED DEMO/);
  assert.match(plotSvg, /x="612"/);

  assert.equal(isSimulatedLockInState({ source: "virtual" }), true);
  assert.equal(isSimulatedLockInState({ simulated: true, source: "k2401" }), true);
  assert.equal(isSimulatedLockInState({ source: "k2401" }), false);
});

test("BrowserWorkerLockInTransport workflow returns promptly on zero current so Continue and Cancel work", async () => {
  const transport = new BrowserWorkerLockInTransport({ dps150: { tag: "DPS-150" } });
  let coldStarted = false;
  let lockinStarted = false;
  transport.device = {
    port: "BLE:DPS-150",
    identity: "FNIRSI DPS-150",
    simulated: false,
    configure: async () => {},
    output: async () => {},
    setVoltage: async (v) => [v, 0.001],
    measure: async () => [3.3, 0],
    releaseLocal: async () => {},
    close: async () => {},
  };
  transport.state.connected = true;
  transport.state.source = "dps150";
  transport._runElectrical = async () => {
    transport.state.state = "electrical";
    transport.state.measuredVoltage = 3.3;
    transport.state.measuredCurrent = 0;
    transport._emit();
  };
  transport._runCold = async () => { coldStarted = true; };
  transport._startLockIn = async () => { lockinStarted = true; return transport.state; };

  const waitForState = (target, timeoutMs = 1000) => new Promise((resolve, reject) => {
    if (transport.state.state === target) return resolve(transport.state);
    const timer = setTimeout(() => { unsub(); reject(new Error(`Timed out waiting for ${target}, got ${transport.state.state}`)); }, timeoutMs);
    const unsub = transport.subscribe((s) => {
      if (s.state === target) {
        clearTimeout(timer);
        unsub();
        resolve(s);
      }
    });
  });

  // 1. Cancel path: command("workflow") must return immediately before confirmation.
  await transport.command("workflow", { source: "dps150", voltage: 3.3, current: 0.05, frequency: 0.5, cycles: 5, cooldown: 0 });
  const awaiting = await waitForState("awaiting-current");
  assert.ok(awaiting.continueToken, "expected continueToken while awaiting-current");
  await transport.command("cancel");
  assert.equal(transport.state.state, "cancelled");
  assert.equal(transport.state.continueToken, null);
  assert.equal(coldStarted, false);

  // 2. Continue path: command("continue") resolves the prompt and advances into cold + lock-in.
  await transport.command("workflow", { source: "dps150", voltage: 3.3, current: 0.05, frequency: 0.5, cycles: 5, cooldown: 0 });
  const awaiting2 = await waitForState("awaiting-current");
  assert.ok(awaiting2.continueToken);
  await transport.command("continue", { token: awaiting2.continueToken });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(coldStarted, true);
  assert.equal(lockinStarted, true);
  transport.dispose();
});

