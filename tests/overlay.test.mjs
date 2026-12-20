import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const decoder = await readFile(new URL("../web/decoder.js", import.meta.url), "utf8");
const decoderUrl = `data:text/javascript;base64,${Buffer.from(decoder).toString("base64")}`;
const source = (await readFile(new URL("../web/overlay.js", import.meta.url), "utf8"))
  .replace('"./decoder.js"', JSON.stringify(decoderUrl));
const { validRoi, roiRange, roiPercentileRange, overlayColor, overlayPixels, sensorPoint, smoothOverlay, autoOverlayLimits, overlayHistogram } =
  await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);

const roi = { x: 1, y: 0, w: 3, h: 1 };
const values = new Float32Array([999, 0, 0.5, 1, 999]);
const options = { low: 0, high: 1, opacity: 1, palette: "inferno", transparentLow: false, transparentHigh: false };
const alphas = (pixels) => [...pixels].filter((_, i) => i % 4 === 3);

test("ROI stretches only to finite values inside the rectangle", () => {
  assert.deepEqual(roiRange(values, roi, 5, 1), [0, 1]);
  assert.equal(roiRange(new Float32Array([NaN]), { x: 0, y: 0, w: 1, h: 1 }, 1, 1), null);
  assert.equal(validRoi({ x: 4, y: 0, w: 2, h: 1 }, 5, 1), false);
});

test("outside ROI is always transparent and independent endpoint checkboxes control clipping", () => {
  assert.deepEqual(alphas(overlayPixels(values, roi, 5, 1, options)), [0, 255, 255, 255, 0]);
  assert.deepEqual(alphas(overlayPixels(values, roi, 5, 1, { ...options, transparentLow: true })), [0, 0, 255, 255, 0]);
  assert.deepEqual(alphas(overlayPixels(values, roi, 5, 1, { ...options, transparentHigh: true })), [0, 255, 255, 0, 0]);
  assert.deepEqual(alphas(overlayPixels(values, roi, 5, 1, { ...options, transparentLow: true, transparentHigh: true })), [0, 0, 255, 0, 0]);
});

test("transparent ends feather smoothly and hide out-of-range values", () => {
  const v = new Float32Array([-1, 0.025, 0.5, 0.975, 2]);
  const output = overlayPixels(v, { x: 0, y: 0, w: 5, h: 1 }, 5, 1, {
    ...options, transparentLow: true, transparentHigh: true,
  });
  assert.deepEqual(alphas(output), [0, 128, 255, 127, 0]);
});

test("invalid phase stays transparent, opacity applies and invalid limits are refused", () => {
  const v = new Float32Array([NaN, 0.5]);
  assert.deepEqual(alphas(overlayPixels(v, { x: 0, y: 0, w: 2, h: 1 }, 2, 1, { ...options, opacity: 0.5 })), [0, 128]);
  assert.throws(() => overlayPixels(values, roi, 5, 1, { ...options, high: 0 }), /upper limit/);
  assert.deepEqual(overlayColor(0, "cyclic"), overlayColor(1, "cyclic"));
});

test("pointer coordinates map back to native pixels at all display rotations", () => {
  const w = 256, h = 192, x = 47.5, y = 93.5;
  for (const rotation of [0, 90, 180, 270]) {
    const angle = rotation * Math.PI / 180;
    const dw = rotation % 180 ? h : w, dh = rotation % 180 ? w : h;
    const u = ((x - w / 2) * Math.cos(angle) - (y - h / 2) * Math.sin(angle) + dw / 2) / dw;
    const v = ((x - w / 2) * Math.sin(angle) + (y - h / 2) * Math.cos(angle) + dh / 2) / dh;
    assert.deepEqual(sensorPoint(u, v, w, h, rotation), { x: 47, y: 93 });
  }
});

test("3x3 and 5x5 averaging preserve input and invalid centers with clipped edge windows", () => {
  const input = new Float32Array(49);
  input[3*7+3] = 25;
  input[0] = NaN;
  const original = input.slice();
  const three = smoothOverlay(input, 7, 7, 3);
  const five = smoothOverlay(input, 7, 7, 5);
  assert.ok(Math.abs(three[24]-25/9) < 1e-6);
  assert.equal(five[24], 1);
  assert.ok(Number.isNaN(three[0]));
  assert.deepEqual(input, original);
  const flat = smoothOverlay(new Float32Array(9).fill(7), 3, 3, 5);
  assert.ok(flat.every(v=>v===7));
  assert.equal(smoothOverlay(input, 7, 7, 1), input);
});

test("phase smoothing averages circularly across the wrap, not through zero", () => {
  const phase = new Float32Array([179, -179, 179]);
  const result = smoothOverlay(phase, 3, 1, 3, true);
  assert.ok(Math.abs(result[1]) > 179);
  const cancelled = smoothOverlay(new Float32Array([0, 180]), 2, 1, 3, true);
  assert.ok(cancelled.every(Number.isNaN));
});

test("7x7 smoothing averages the full window, clips edges and keeps excluded centers invalid", () => {
  const input = new Float32Array(81);
  input[40] = 49;
  const result = smoothOverlay(input, 9, 9, 7);
  assert.equal(result[40], 1);
  assert.equal(result[0], 0);
  input[0] = NaN;
  assert.ok(Number.isNaN(smoothOverlay(input,9,9,7)[0]));
  const phase = smoothOverlay(Float32Array.from({length:49},(_,i)=>i%2 ? -179 : 179),7,7,7,true);
  assert.ok(Math.abs(phase[24])>179);
});

test("stretch ROI sets range without becoming the overlay visibility mask", () => {
  const v = new Float32Array([0, 1, 2, 3, 4]);
  const full = {x:0,y:0,w:5,h:1};
  const [low, high] = roiRange(v, {x:1,y:0,w:2,h:1}, 5, 1);
  const rendered = overlayPixels(v, full, 5, 1, {...options, low, high});
  assert.deepEqual(alphas(rendered), [255, 255, 255, 255, 255]);
});

test("Auto suppresses a background histogram peak without letting isolated spikes set the range", () => {
  const data = Float32Array.from({length:1000}, (_, i) => i < 800 ? .1 + (i % 10) * .001
    : i < 999 ? 1 + (i % 100) / 100 : 1000);
  const limits = autoOverlayLimits(data, {x:0,y:0,w:1000,h:1}, 1000, 1);
  assert.ok(limits.low > .109 && limits.low < 1);
  assert.ok(limits.high > 1.9 && limits.high < 2);
  assert.equal(limits.transparentLow, true);
  assert.equal(limits.transparentHigh, false);
  const pixelAlpha = alphas(overlayPixels(data, {x:0,y:0,w:1000,h:1}, 1000, 1,
    {...options,...limits}));
  assert.equal(pixelAlpha[0],0);
  assert.equal(pixelAlpha[950],255);
});

test("Auto uses only finite ROI content, handles flat/empty data and preserves phase wrap", () => {
  const rect = {x:1,y:0,w:3,h:1};
  const flat = autoOverlayLimits(new Float32Array([1000,7,NaN,7,-1000]),rect,5,1);
  assert.deepEqual(flat,{low:7,high:7,transparentLow:false,transparentHigh:false});
  assert.throws(()=>autoOverlayLimits(new Float32Array([NaN]),{x:0,y:0,w:1,h:1},1,1),/No valid/);
  const phase = autoOverlayLimits(new Float32Array([-179,-178,178,179]),{x:0,y:0,w:4,h:1},4,1,true);
  assert.ok(phase.high-phase.low<60);
  assert.equal(phase.transparentLow,true);
  assert.equal(phase.transparentHigh,true);
  for (const value of [-179,-178,178,179]) {
    const unwrapped = ((value-phase.phaseCenter+180)%360+360)%360+phase.phaseCenter-180;
    assert.ok(unwrapped>phase.low && unwrapped<phase.high);
  }
});

test("phase Auto selects a dominant circular peak instead of sparse tails", () => {
  const values = Float32Array.from({length:1200},(_,i)=>i<1000 ? 35+(i%20) : -180+(i-1000)*1.8);
  const estimate = autoOverlayLimits(values,{x:0,y:0,w:1200,h:1},1200,1,true);
  assert.ok(estimate.low<=35 && estimate.high>=54);
  assert.ok(estimate.high-estimate.low<70);
  const uniform = autoOverlayLimits(Float32Array.from({length:360},(_,i)=>i-180),{x:0,y:0,w:360,h:1},360,1,true);
  assert.equal(uniform.high-uniform.low,360,"Uniform phase has no justified narrow band.");
});

test("signal-aware phase Auto prefers a reliable connected path over a larger weak background", () => {
  const width = 60, height = 30, full = {x:0,y:0,w:width,h:height};
  const phase = new Float32Array(width*height).fill(170);
  const snr = new Float32Array(width*height).fill(3.05);
  for (let x=5;x<55;x++) {phase[20*width+x]=38;snr[20*width+x]=6;}
  for (let y=5;y<20;y++) {phase[y*width+5]=38;snr[y*width+5]=6;}
  phase[0]=-90;snr[0]=10000;
  const result = autoOverlayLimits(phase,full,width,height,true,snr);
  assert.ok(result.low<38 && result.high>38);
  assert.equal(result.high-result.low,50);
  assert.equal(result.signalPixels,65);
  assert.equal(result.transparentLow,true);
  assert.equal(result.transparentHigh,true);
  const excluded = {x:10,y:0,w:10,h:10};
  snr.fill(2);
  assert.throws(()=>autoOverlayLimits(phase,excluded,width,height,true,snr),/no connected phase signal/);
});

test("signal-aware phase Auto connects phase across the seam without joining row boundaries", () => {
  const phase = Float32Array.from({length:16},(_,i)=>i%2 ? -179 : 179);
  const snr = new Float32Array(16).fill(5);
  const result = autoOverlayLimits(phase,{x:0,y:0,w:4,h:4},4,4,true,snr);
  assert.equal(result.signalPixels,16);
  assert.ok(Math.abs(result.phaseCenter)>=155);
  assert.throws(()=>autoOverlayLimits(phase,{x:0,y:0,w:4,h:1},4,4,true,snr),/no connected/);
});

test("histogram counts finite selected pixels and includes endpoints in the end bins", () => {
  const values = new Float32Array([999,0,.5,1,NaN,-999]);
  const {bins,count} = overlayHistogram(values,{x:1,y:0,w:4,h:1},6,1,0,1);
  assert.equal(count,3);
  assert.equal(bins[0],1);
  assert.equal(bins[64],1);
  assert.equal(bins[127],1);
  assert.equal(bins.reduce((a,b)=>a+b,0),count);
  assert.equal(overlayHistogram(new Float32Array([NaN]),{x:0,y:0,w:1,h:1},1,1,0,1).count,0);
  assert.throws(()=>overlayHistogram(values,{x:0,y:0,w:6,h:1},6,1,1,1),/Histogram domain/);
});

test("percentile range ignores isolated hot and dead pixels inside the ROI", () => {
  const image = Float32Array.from({ length: 400 }, (_, i) => i % 20 + 100);
  image[0] = -5000; image[399] = 90000; image[21] = NaN;
  const [low, high] = roiPercentileRange(image, { x: 0, y: 0, w: 20, h: 20 }, 20, 20);
  assert.equal(low, 100);
  assert.equal(high, 119);
  assert.deepEqual(roiPercentileRange(image, { x: 2, y: 3, w: 2, h: 1 }, 20, 20), [102, 103]);
  assert.equal(roiPercentileRange(new Float32Array([NaN]), { x: 0, y: 0, w: 1, h: 1 }, 1, 1), null);
  assert.throws(() => roiPercentileRange(image, { x: 19, y: 0, w: 2, h: 1 }, 20, 20));
});

test("grayscale palette maps limits to black and white", () => {
  assert.deepEqual(overlayColor(0, "gray"), [0, 0, 0]);
  assert.deepEqual(overlayColor(1, "gray"), [255, 255, 255]);
  assert.deepEqual(overlayColor(2, "gray"), [255, 255, 255]);
});