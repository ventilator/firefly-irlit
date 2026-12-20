import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { HarmonicFit, findHotspots, timingQuality, summarizeMaps } from "../web/lockin-math.js";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
function resolvePythonWithNumpy() {
  const candidates = [
    process.env.FIREFLY_PYTHON,
    process.env.PYTHON,
    path.join(repoRoot, ".venv", "Scripts", "python.exe"),
    path.join(repoRoot, ".venv", "bin", "python"),
  ].filter(Boolean);
  try {
    const commonGit = execFileSync("git", ["rev-parse", "--git-common-dir"], { cwd: repoRoot, encoding: "utf8" }).trim();
    const mainRoot = path.resolve(repoRoot, commonGit, "..");
    candidates.push(
      path.join(mainRoot, ".venv", "Scripts", "python.exe"),
      path.join(mainRoot, ".venv", "bin", "python"),
    );
  } catch { /* ignore when not a git worktree */ }
  candidates.push("python3", "python");
  for (const candidate of candidates) {
    if (path.isAbsolute(candidate) && !existsSync(candidate)) continue;
    try {
      execFileSync(candidate, ["-c", "import numpy"], { stdio: "ignore" });
      return candidate;
    } catch { /* try next */ }
  }
  throw new Error("No Python interpreter with numpy found; set FIREFLY_PYTHON.");
}
const pythonBin = resolvePythonWithNumpy();

test("HarmonicFit, findHotspots, and timingQuality match Python analysis/* to < 1e-5", () => {
  const width = 32;
  const height = 24;
  const pixelCount = width * height;
  const frequency = 0.5;
  const numFrames = 80;

  // Deterministic PRNG for noisy drifting sinusoid frames with an injected hotspot around (16, 12)
  let seed = 424242;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed / 4294967296) - 0.5;
  };

  const times = [];
  const frames = [];
  for (let k = 0; k < numFrames; k++) {
    const t = k * 0.04 + 0.002 * rand();
    times.push(t);
    const s = Math.sin(2 * Math.PI * frequency * t);
    const c = Math.cos(2 * Math.PI * frequency * t);
    const frame = new Float32Array(pixelCount);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const dx = x - 16;
        const dy = y - 12;
        const dist2 = dx * dx + dy * dy;
        const ampIn = dist2 <= 9 ? 18.0 * Math.exp(-dist2 / 4) : 0.1;
        const ampQuad = dist2 <= 9 ? -6.5 * Math.exp(-dist2 / 4) : 0.0;
        const driftRate = 0.25 + 0.01 * x;
        const noise = 0.35 * rand();
        frame[y * width + x] = 5000 + driftRate * t + ampIn * s - ampQuad * c + noise;
      }
    }
    frames.push(frame);
  }

  const edges = [
    { bracket: 0.008, jitter: 0.0015 },
    { bracket: 0.011, jitter: -0.0021 },
    { bracket: 0.009, jitter: 0.0010 },
  ];

  // JS evaluation
  const duration = 3.2;
  const jsFit = new HarmonicFit(width, height, frequency, duration);
  for (let k = 0; k < numFrames; k++) jsFit.add(times[k], frames[k]);
  const jsMaps = jsFit.maps();
  assert.ok(jsMaps, "JS HarmonicFit should solve cleanly");
  const jsSummary = summarizeMaps(jsMaps, jsFit.lastUncertainty, width, height);
  const jsTiming = timingQuality(frequency, edges);
  const jsHotspots = findHotspots(jsMaps, width, height);

  // Python evaluation on the exact same frames & timestamps
  const pyScript = `
import json, sys
import numpy as np
sys.path.insert(0, ${JSON.stringify(repoRoot)})
from analysis.harmonic_fit import HarmonicFit
from analysis.hotspots import find_hotspots
from analysis.timing import timing_quality

payload = json.loads(sys.stdin.read())
fit = HarmonicFit((payload["height"], payload["width"]), payload["frequency"], payload["duration"])
for t, f in zip(payload["times"], payload["frames"]):
    fit.add(float(t), np.asarray(f, dtype=np.float32).reshape(payload["height"], payload["width"]))
maps = fit.maps()
hotspots = find_hotspots(maps)
tq = timing_quality(payload["frequency"], payload["edges"])
out = {
    "maps": {k: [None if np.isnan(v) else float(v) for v in arr.ravel()] for k, arr in maps.items()},
    "uncertainty": [None if np.isnan(v) else float(v) for v in fit.last_uncertainty.ravel()],
    "medUncertainty": float(np.nanmedian(fit.last_uncertainty)),
    "hotspots": hotspots,
    "timing": tq,
}
print(json.dumps(out))
`;

  const pyRaw = execFileSync(pythonBin, ["-c", pyScript], {
    input: JSON.stringify({
      frequency,
      duration,
      width,
      height,
      times,
      frames: frames.map((f) => Array.from(f)),
      edges,
    }),
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  const py = JSON.parse(pyRaw);

  for (const key of ["amplitude", "phase", "inphase", "quadrature", "noise", "snr", "drift"]) {
    const jsArr = jsMaps[key];
    const pyArr = py.maps[key];
    assert.equal(jsArr.length, pyArr.length);
    for (let i = 0; i < jsArr.length; i++) {
      if (pyArr[i] === null) {
        assert.ok(Number.isNaN(jsArr[i]), `${key}[${i}] expected NaN, got ${jsArr[i]}`);
      } else {
        const diff = Math.abs(jsArr[i] - pyArr[i]);
        const scale = Math.max(1, Math.abs(pyArr[i]));
        const tol = (key === "phase" ? 5e-4 : 1e-5) * scale;
        assert.ok(diff < tol, `${key}[${i}] mismatch: JS=${jsArr[i]} vs PY=${pyArr[i]} (diff=${diff})`);
      }
    }
  }

  assert.ok(Math.abs(jsSummary.medianAmplitudeUncertainty - py.medUncertainty) < 1e-5);
  assert.equal(jsHotspots.length, py.hotspots.length);
  assert.ok(jsHotspots.length >= 1, "Injected hotspot at (16, 12) must be detected");
  assert.deepEqual(
    { x: jsHotspots[0].x, y: jsHotspots[0].y, w: jsHotspots[0].w, h: jsHotspots[0].h, pixels: jsHotspots[0].pixels },
    { x: py.hotspots[0].x, y: py.hotspots[0].y, w: py.hotspots[0].w, h: py.hotspots[0].h, pixels: py.hotspots[0].pixels },
  );
  assert.ok(Math.abs(jsHotspots[0].amplitude - py.hotspots[0].amplitude) < 1e-4);
  assert.ok(Math.abs(jsTiming.serialRelativePhaseBoundDegrees - py.timing.serialRelativePhaseBoundDegrees) < 1e-9);
  assert.equal(jsTiming.assessment, py.timing.assessment);
});
