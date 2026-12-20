// Headless Chromium E2E test of Demo Mode on index.html (browser-only + backend) and dps150.html.
// Never touches physical cameras, SMUs, or serial ports.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const backendBase = process.env.THERMAL_URL || "";
const browser = process.env.BROWSER_PATH || process.env.CHROME_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const webRoot = fileURLToPath(new URL("../web/", import.meta.url));
const examplesRoot = fileURLToPath(new URL("../examples/", import.meta.url));
const types = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gz": "application/gzip",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm",
};

const staticServer = createServer(async (request, response) => {
  const name = decodeURIComponent(new URL(request.url, "http://x").pathname);
  if (name.startsWith("/examples/")) {
    const rel = name.slice("/examples/".length);
    const exFile = path.join(examplesRoot, rel);
    if (!exFile.startsWith(examplesRoot)) { response.writeHead(403).end(); return; }
    try {
      const body = await readFile(exFile);
      response.writeHead(200, { "content-type": types[path.extname(exFile)] || "application/octet-stream" }).end(body);
    } catch { response.writeHead(404).end("not found"); }
    return;
  }
  const file = path.join(webRoot, name.endsWith("/") ? `${name}index.html` : name);
  if (!file.startsWith(webRoot)) { response.writeHead(403).end(); return; }
  try {
    const body = await readFile(file);
    response.writeHead(200, { "content-type": types[path.extname(file)] || "application/octet-stream" }).end(body);
  } catch { response.writeHead(404).end("not found"); }
});

await new Promise((resolve) => staticServer.listen(0, "127.0.0.1", resolve));
const staticBase = `http://127.0.0.1:${staticServer.address().port}`;

const profile = await mkdtemp(path.join(tmpdir(), "firefly-demo-"));
const child = spawn(browser, [
  ...(process.env.BROWSER_HEADLESS === "0" ? [] : ["--headless=new"]),
  "--remote-debugging-port=0",
  "--no-first-run",
  "--no-default-browser-check",
  `--user-data-dir=${profile}`,
  staticBase,
], { stdio: "ignore" });

let socket;
try {
  let port;
  for (let i = 0; i < 150 && !port; i++) {
    try { port = Number((await readFile(path.join(profile, "DevToolsActivePort"), "utf8")).split("\n")[0]); }
    catch (error) { if (!["ENOENT", "EBUSY"].includes(error.code)) throw error; await delay(100); }
  }
  assert.ok(port, `Test browser did not start: ${browser}`);
  const tabs = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const tab = tabs.find((item) => item.type === "page" && item.url.startsWith(staticBase));
  assert.ok(tab, "Application tab not found.");
  socket = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });

  let id = 0;
  const pending = new Map();
  const exceptions = [];
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
      pending.get(message.id)?.(message);
      pending.delete(message.id);
    } else if (message.method === "Runtime.exceptionThrown") {
      exceptions.push(message.params.exceptionDetails.text + " " + (message.params.exceptionDetails.exception?.description || ""));
    }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const request = ++id;
    const timeout = setTimeout(() => reject(new Error(`${method} timed out`)), 20000);
    pending.set(request, (message) => {
      clearTimeout(timeout);
      if (message.error) reject(new Error(JSON.stringify(message.error)));
      else resolve(message.result);
    });
    socket.send(JSON.stringify({ id: request, method, params }));
  });
  await send("Runtime.enable");
  await send("Page.enable");

  const evaluate = async (expression) => {
    const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    assert.equal(result.exceptionDetails, undefined, JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  const waitFor = async (expression, timeoutMs = 25000) => {
    const steps = Math.ceil(timeoutMs / 100);
    for (let i = 0; i < steps; i++) {
      try {
        if (await evaluate(expression)) return;
      } catch (err) {
        if (!/Execution context was destroyed|Cannot find context/i.test(String(err.message))) throw err;
      }
      await delay(100);
    }
    const diag = await evaluate(`JSON.stringify({
      status: document.getElementById("status")?.textContent,
      liStatus: document.getElementById("li-status")?.textContent,
      liError: document.getElementById("li-error")?.textContent,
      dpsStatus: document.getElementById("dps-status")?.textContent,
      ctFit: document.getElementById("ct-fit")?.textContent
    })`).catch(() => "n/a");
    assert.fail(`Timed out waiting for ${expression} (diag=${diag}, exceptions=${JSON.stringify(exceptions)})`);
  };

  // --- 1. Browser-only Demo Mode on index.html ---
  await waitFor(`!!document.getElementById("demo-toggle") && !!window.thermalDiagnostics && document.body.dataset.backend === "absent"`);
  // Activate Advanced mode briefly so lazy-loaded lockin-ui.js initializes, then preload a real .f32.gz recording
  // so we prove Demo Mode never leaks a prior real recording on #li-map-cold.
  await evaluate(`document.getElementById("mode-advanced").click()`);
  await waitFor(`!!window.lockinDiagnostics`);
  await evaluate(`(async () => {
    const resp = await fetch("/examples/yellow-led-3v/maps.f32.gz");
    const blob = await resp.blob();
    const dt = new DataTransfer();
    dt.items.add(new File([blob], "maps.f32.gz", { type: "application/gzip" }));
    const input = document.getElementById("li-file-f32");
    input.files = dt.files;
    input.dispatchEvent(new Event("change"));
  })()`);
  await waitFor(`window.lockinDiagnostics?.saved === true`);
  const realColdBeforeDemo = await evaluate(`document.getElementById("li-map-cold").toDataURL()`);
  await evaluate(`document.getElementById("mode-easy").click()`);
  await evaluate(`document.getElementById("demo-toggle").click()`);
  await waitFor(`!document.getElementById("demo-banner").hidden && !document.getElementById("demo-toggle").disabled && window.thermalDiagnostics?.transport === "virtual" && window.thermalDiagnostics?.frames >= 6`);
  const coldInDemoBeforeRun = await evaluate(`(() => {
    const c = document.getElementById("li-map-cold");
    const img = c.getContext("2d").getImageData(0, Math.max(0, c.height - 32), Math.min(200, c.width), 32).data;
    let redDot = 0;
    for (let i = 0; i < img.length; i += 4) {
      if (img[i] > 180 && img[i + 1] < 90 && img[i + 2] < 90 && img[i + 3] > 180) redDot++;
    }
    return { dataUrl: c.toDataURL(), redDot };
  })()`);
  assert.notEqual(coldInDemoBeforeRun.dataUrl, realColdBeforeDemo, "canvas#li-map-cold in Demo Mode must NOT retain the previous real recording");
  assert.ok(coldInDemoBeforeRun.redDot > 0, "Expected SIMULATED DEMO watermark badge on #li-map-cold immediately upon entering Demo Mode");

  const demoDefaults = await evaluate(`({
    source: document.getElementById("li-source")?.value,
    voltage: Number(document.getElementById("li-voltage")?.value),
    current: Number(document.getElementById("li-current")?.value),
    pressed: document.getElementById("demo-toggle")?.getAttribute("aria-pressed"),
  })`);
  assert.equal(demoDefaults.pressed, "true");
  assert.equal(demoDefaults.source, "virtual");
  assert.equal(demoDefaults.voltage, 3.3);
  assert.equal(demoDefaults.current, 20);

  // Verify #thermal canvas contains the red/dark SIMULATED DEMO watermark dot in bottom-left.
  const hasThermalBadge = await evaluate(`(() => {
    const c = document.getElementById("thermal");
    const ctx = c.getContext("2d");
    const img = ctx.getImageData(0, Math.max(0, c.height - 32), Math.min(200, c.width), 32).data;
    let redDotPixels = 0;
    for (let i = 0; i < img.length; i += 4) {
      if (img[i] > 180 && img[i + 1] < 90 && img[i + 2] < 90 && img[i + 3] > 200) redDotPixels++;
    }
    return redDotPixels > 0;
  })()`);
  assert.equal(hasThermalBadge, true, "Expected red dot on #thermal SIMULATED DEMO watermark badge");

  // Run fast lock-in workflow (1 Hz, 4 cycles, 0 s cooldown) in browser worker.
  await evaluate(`(() => {
    const setVal = (id, v) => {
      const el = document.getElementById(id);
      el.value = String(v);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    };
    setVal("li-cooldown", 0);
    setVal("li-frequency-slider", 0); // 10^0 = 1.0 Hz
    setVal("li-cycles", 4);
    document.getElementById("li-workflow").click();
  })()`);

  await waitFor(`window.lockinDiagnostics?.state === "complete"`, 30000);

  const lockinCheck = await evaluate(`(() => {
    const statusText = document.getElementById("li-status")?.textContent || "";
    const elecSvg = document.getElementById("li-electrical-plot")?.innerHTML || "";
    const ov = document.getElementById("li-overlay");
    const ctx = ov.getContext("2d");
    const img = ctx.getImageData(0, Math.max(0, ov.height - 32), Math.min(200, ov.width), 32).data;
    let redDot = 0;
    for (let i = 0; i < img.length; i += 4) {
      if (img[i] > 180 && img[i + 1] < 90 && img[i + 2] < 90 && img[i + 3] > 180) redDot++;
    }
    return { statusText, hasElecWatermark: elecSvg.includes("SIMULATED DEMO"), overlayRedDot: redDot };
  })()`);
  assert.equal(lockinCheck.hasElecWatermark, true, "Expected SIMULATED DEMO watermark in electrical SVG plot");
  assert.ok(lockinCheck.overlayRedDot > 0, "Expected SIMULATED DEMO badge on #li-overlay canvas");

  // Toggle Demo Mode OFF on index.html and confirm pre-demo real recording is cleanly restored.
  await evaluate(`document.getElementById("demo-toggle").click()`);
  await waitFor(`document.getElementById("demo-banner").hidden && !document.getElementById("demo-toggle").disabled && document.getElementById("demo-toggle").getAttribute("aria-pressed") === "false"`);
  const realColdAfterExit = await evaluate(`document.getElementById("li-map-cold").toDataURL()`);
  assert.equal(realColdAfterExit, realColdBeforeDemo, "Exiting Demo Mode should restore the pre-demo real recording on #li-map-cold");

  // --- 2. Standalone DPS-150P Demo Mode on dps150.html ---
  await send("Page.navigate", { url: `${staticBase}/dps150.html` });
  await waitFor(`window.dps150Ready === true && !!document.getElementById("dps-demo")`);

  await evaluate(`document.getElementById("dps-demo").click()`);
  await waitFor(`!document.getElementById("dps-demo-banner").hidden && document.getElementById("dps-identity")?.textContent?.includes("SIMULATED")`);

  // Run quick 7-step I-V curve trace up to 3.3 V with 100 ms settle.
  await evaluate(`(() => {
    const setVal = (id, v) => {
      const el = document.getElementById(id);
      el.value = String(v);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    };
    setVal("ct-start", 0.0);
    setVal("ct-stop", 3.3);
    setVal("ct-steps", 7);
    setVal("ct-settle", 100);
    document.getElementById("ct-run").click();
  })()`);

  await waitFor(`document.getElementById("ct-fit")?.textContent?.startsWith("Fit:") && !document.getElementById("ct-csv")?.disabled`, 15000);

  const dpsResult = await evaluate(`(() => {
    const fitText = document.getElementById("ct-fit")?.textContent || "";
    const c = document.getElementById("dps-plot");
    const ctx = c.getContext("2d");
    // Top-right axes area where red SIMULATED DEMO watermark is drawn.
    const img = ctx.getImageData(Math.floor(c.width * 0.55), 8, Math.floor(c.width * 0.43), 60).data;
    let redWatermarkPixels = 0;
    for (let i = 0; i < img.length; i += 4) {
      if (img[i] > 180 && img[i + 1] < 80 && img[i + 2] < 80) redWatermarkPixels++;
    }
    return { fitText, redWatermarkPixels };
  })()`);
  assert.match(dpsResult.fitText, /3[23]\d(\.\d+)?\s*(Ω|Ohm)/i, `Expected ~330 Ohm fit, got: ${dpsResult.fitText}`);
  assert.ok(dpsResult.redWatermarkPixels > 10, `Expected red SIMULATED DEMO watermark inside #dps-plot axes, got ${dpsResult.redWatermarkPixels} px`);

  // Toggle DPS-150P Demo Mode OFF cleanly.
  await evaluate(`document.getElementById("dps-demo").click()`);
  await waitFor(`document.getElementById("dps-demo-banner").hidden && document.getElementById("dps-status")?.textContent === "Disconnected"`);

  // --- 3. Optional Python Backend Demo Mode check if THERMAL_URL is provided ---
  if (backendBase) {
    await send("Page.navigate", { url: backendBase });
    await waitFor(`!!document.getElementById("demo-toggle") && !!window.thermalDiagnostics`);
    await evaluate(`document.getElementById("demo-toggle").click()`);
    await waitFor(`!document.getElementById("demo-banner").hidden && !document.getElementById("demo-toggle").disabled && window.thermalDiagnostics?.frames >= 5`, 15000);
    const backendStatus = await (await fetch(`${backendBase}/api/status`)).json();
    const lockinStatus = await (await fetch(`${backendBase}/api/lockin/status`)).json();
    assert.equal(backendStatus.simulated, true);
    assert.equal(lockinStatus.source, "virtual");
    assert.equal(lockinStatus.connected, true);
    assert.equal(lockinStatus.simulated, true);
    await evaluate(`document.getElementById("demo-toggle").click()`);
    await waitFor(`document.getElementById("demo-banner").hidden && !document.getElementById("demo-toggle").disabled`);
  }

  assert.deepEqual(exceptions, []);
  console.log("Demo Mode E2E checks passed (static browser-only index.html + dps150.html" + (backendBase ? " + Python backend" : "") + ").");
} finally {
  socket?.close();
  child.kill();
  staticServer.close();
  await delay(250);
  await rm(profile, { recursive: true, force: true }).catch(() => {});
}
