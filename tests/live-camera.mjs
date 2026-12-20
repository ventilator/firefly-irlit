// Opt-in hardware test. Start web_server.py first; no simulated camera is used.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const base = process.env.THERMAL_URL || "http://127.0.0.1:8765";
const chrome = process.env.CHROME_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const profile = await mkdtemp(path.join(tmpdir(), "irlit-chrome-"));
const child = spawn(chrome, [
  "--headless=new", "--remote-debugging-port=0", "--use-fake-ui-for-media-stream",
  "--no-first-run", "--no-default-browser-check", `--user-data-dir=${profile}`, base,
], { stdio: "ignore" });
let socket;
let send;
const errors = [];

try {
  let port;
  const deadline = Date.now() + 20000;
  while (!port && Date.now() < deadline) {
    try {
      port = Number((await readFile(path.join(profile, "DevToolsActivePort"), "utf8")).split("\n")[0]);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      await delay(100);
    }
  }
  assert.ok(port, "Chrome remote debugging did not start.");
  const tabs = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const tab = tabs.find((item) => item.type === "page" && item.url.startsWith(base));
  assert.ok(tab, "Chrome did not open the thermal application.");
  socket = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  let id = 0;
  const pending = new Map();
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.id) {
      pending.get(message.id)?.(message);
      pending.delete(message.id);
    } else if (message.method === "Runtime.exceptionThrown") {
      errors.push(message.params.exceptionDetails.text);
    }
  });
  send = (method, params = {}) => new Promise((resolve, reject) => {
    const request = ++id;
    const timeout = setTimeout(() => {
      pending.delete(request);
      reject(new Error(`Chrome command timed out: ${method}`));
    }, 20000);
    pending.set(request, (message) => {
      clearTimeout(timeout);
      if (message.error) reject(new Error(JSON.stringify(message.error)));
      else resolve(message.result);
    });
    socket.send(JSON.stringify({ id: request, method, params }));
  });
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", {
    width: 1440, height: 1100, deviceScaleFactor: 1, mobile: false,
  });
  const evaluate = async (expression) => {
    const response = await send("Runtime.evaluate", {
      expression, awaitPromise: true, returnByValue: true,
    });
    assert.equal(response.exceptionDetails, undefined, JSON.stringify(response.exceptionDetails));
    return response.result.value;
  };
  await delay(700);
  const waitForFrames = async (minimum) => {
    const after = Date.now();
    const until = Date.now() + 12000;
    while (Date.now() < until) {
      const state = await evaluate("window.thermalDiagnostics");
      assert.equal(state.error, null, state.error);
      if (!state.calibrating && state.frames >= minimum && state.lastFrameAt >= after) return state;
      await delay(150);
    }
    assert.fail("No live camera frames within 12 seconds.");
  };
  const sample = () => evaluate(`(() => {
    const c = document.getElementById("thermal");
    const p = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
    let hash = 0;
    for (let i = 0; i < p.length; i++) hash = (Math.imul(hash, 31) + p[i]) | 0;
    return {hash, width:c.width, height:c.height, status:document.getElementById("status").textContent};
  })()`);

  await evaluate('document.getElementById("connect").click()');
  const browser = await waitForFrames(25);
  assert.equal(browser.transport, "browser");
  assert.ok(["NV12", "I420", "I422", "I444"].includes(browser.format));
  assert.equal(browser.settings.width, 256);
  assert.equal(browser.settings.height, 196);
  assert.equal(browser.settings.resizeMode, "none");
  assert.ok(browser.range[1] - browser.range[0] > 2, "Blank decoded image.");
  const first = await sample();
  await delay(400);
  const second = await sample();
  assert.notEqual(first.hash, second.hash, "Canvas is frozen.");
  assert.equal(second.status, "Live");
  assert.equal(second.width, 256);
  assert.equal(second.height, 192);
  console.log("Browser webcam:", JSON.stringify(browser));
  if (process.env.THERMAL_FRAMERATE_PROBE === "1") {
    const limits = await evaluate(`(async () => {
      const track=document.getElementById("webcam").srcObject.getVideoTracks()[0];
      const capabilities=track.getCapabilities();
      await track.applyConstraints({frameRate:{ideal:60}});
      const ideal60=track.getSettings();
      let exact50;
      try {await track.applyConstraints({frameRate:{exact:50}});exact50="accepted";}
      catch(error) {exact50={name:error.name,constraint:error.constraint};}
      await track.applyConstraints({frameRate:{ideal:25}});
      return {capabilities,ideal60,exact50};
    })()`);
    const before = await evaluate("window.thermalDiagnostics.frames");
    const started = Date.now();
    await delay(30000);
    const after = await evaluate("window.thermalDiagnostics");
    const result = { ...limits, seconds: (Date.now()-started)/1000,
      frames: after.frames-before, displayedFps: after.fps };
    await writeFile("output\\lockin-browser-framerate.json", JSON.stringify(result,null,2));
    console.log("BROWSER FRAME-RATE PROBE:", JSON.stringify(result));
  }

  await evaluate(`(() => {
    const e=document.getElementById("rotation"); e.value="90"; e.dispatchEvent(new Event("change"));
    const p=document.getElementById("palette"); p.value="gray"; p.dispatchEvent(new Event("change"));
  })()`);
  const rotated = await sample();
  assert.equal(rotated.width, 192);
  assert.equal(rotated.height, 256);
  await evaluate('document.getElementById("calibrate").click()');
  const recalibrated = await waitForFrames(15);
  assert.equal(recalibrated.transport, "browser");
  console.log("Browser shutter recalibration: OK");

  if (process.env.THERMAL_SCREENSHOT) {
    const screenshot = await send("Page.captureScreenshot", { format: "png" });
    await writeFile(process.env.THERMAL_SCREENSHOT, Buffer.from(screenshot.data, "base64"));
  }
  await evaluate('document.getElementById("stop").click()');
  await delay(600);
  const stopped = await evaluate('({frames:window.thermalDiagnostics.frames,status:document.getElementById("status").textContent})');
  await delay(300);
  assert.equal(await evaluate("window.thermalDiagnostics.frames"), stopped.frames);
  assert.equal(stopped.status, "Disconnected");
  await send("Page.reload", { ignoreCache: true });
  await delay(700);
  assert.deepEqual(await evaluate('({rotation:document.getElementById("rotation").value,palette:document.getElementById("palette").value})'),
    { rotation: "90", palette: "gray" });
  console.log("Rotation and palette restored after reload: OK");
  await evaluate(`(() => {
    const e=document.getElementById("transport"); e.value="native"; e.dispatchEvent(new Event("change"));
    document.getElementById("connect").click();
  })()`);
  const native = await waitForFrames(25);
  assert.equal(native.transport, "native");
  assert.equal(native.format, "YUY2 / little-endian uint16");
  console.log("Lossless Python:", JSON.stringify(native));
  const calibrationStatus = await (await fetch(`${base}/api/status`)).json();
  assert.equal(calibrationStatus.shutter.frames, 25);
  assert.ok(calibrationStatus.shutter.integrationSpanSeconds >= .8);
  assert.ok(calibrationStatus.shutter.integrationSpanSeconds < 1.4);
  await evaluate(`(() => {
    const mode=document.getElementById("preview-mode");
    mode.value="temperature";mode.dispatchEvent(new Event("change"));
  })()`);
  await delay(1200);
  const temperature = await evaluate(`({
    mode:document.getElementById("preview-mode").value,
    warning:!document.getElementById("temperature-warning").hidden,
    units:document.getElementById("preview-units").textContent,
    label:document.getElementById("range-label").textContent,
    range:window.thermalDiagnostics.range
  })`);
  assert.equal(temperature.mode, "temperature");
  assert.equal(temperature.warning, true);
  assert.match(temperature.units, /UNVALIDATED/);
  assert.match(temperature.label, /C \(estimated\)/);
  assert.ok(temperature.range.every(Number.isFinite));
  console.log("EXPERIMENTAL TEMPERATURE:", JSON.stringify(temperature));
  await evaluate('document.getElementById("preview-freeze").click()');
  const frozenRange = await evaluate("window.thermalDiagnostics.range");
  await delay(700);
  assert.deepEqual(await evaluate("window.thermalDiagnostics.range"), frozenRange);
  await evaluate(`(() => {
    const mode=document.getElementById("preview-mode");mode.value="adc";mode.dispatchEvent(new Event("change"));
    document.getElementById("preview-auto").checked=true;
  })()`);
  const nativeSequence = await evaluate("window.thermalDiagnostics.sequence");
  await evaluate('document.getElementById("calibrate").click()');
  await delay(4000);
  await waitForFrames(native.frames+10);
  assert.ok((await evaluate("window.thermalDiagnostics.sequence")) > nativeSequence);
  assert.equal((await (await fetch(`${base}/api/status`)).json()).shutter.frames, 25);
  console.log("Native 25-frame shutter recalibration and frozen preview range: OK");
  await evaluate(`(() => {
    const original = window.fetch;
    let failures = 2;
    window.fetch = (...args) => {
      if (String(args[0]).startsWith("/api/frame") && failures-- > 0) {
        return Promise.reject(new TypeError("Injected transient network failure"));
      }
      return original(...args);
    };
  })()`);
  await waitForFrames(native.frames + 15);
  console.log("Transient frame-request failures recovered: OK");
  const soakSeconds = Number(process.env.THERMAL_SOAK_SECONDS || 0);
  if (soakSeconds > 0) {
    const before = await evaluate("window.thermalDiagnostics.frames");
    const until = Date.now() + soakSeconds * 1000;
    while (Date.now() < until) {
      await delay(1000);
      const state = await evaluate("window.thermalDiagnostics");
      assert.equal(state.error, null, state.error);
      assert.ok(Date.now() - state.lastFrameAt < 5000, "Live view stopped advancing.");
    }
    const after = await evaluate("window.thermalDiagnostics.frames");
    assert.ok(after - before >= soakSeconds * 15, "Sustained frame rate dropped below 15 fps.");
    console.log(`Sustained capture: ${after - before} frames over ${soakSeconds}s; no fetch failures.`);
  }
  if (process.env.THERMAL_LOCKIN_HARDWARE === "1") {
    // Explicit opt-in: this block really energizes the Keithley 2401 DUT terminals.
    const waitForLockin = async (expected, seconds) => {
      const until = Date.now() + seconds * 1000;
      while (Date.now() < until) {
        const current = await evaluate("window.lockinDiagnostics");
        assert.equal(current.error, null, current.error);
        if (current.state === expected) return current;
        await delay(300);
      }
      assert.fail(`Lock-in did not reach ${expected}.`);
    };
    await evaluate('document.getElementById("li-connect").click()');
    await delay(2500);
    const identity = await evaluate("window.lockinDiagnostics");
    assert.equal(identity.connected, true);
    assert.match(identity.identity, /MODEL 2401,/);
    await evaluate('document.getElementById("li-cooldown").value="0"; document.getElementById("li-cold").click()');
    const cold = await waitForLockin("ready", 20);
    assert.equal(cold.output, "off");
    assert.ok(cold.coldFrames >= 20);
    assert.equal(cold.coldIntegrationSeconds, 1);
    assert.equal(cold.coldCalibrated, true);
    if (process.env.THERMAL_SETPOINT_SMOKE === "1") {
      await evaluate(`(() => {
        document.getElementById("li-frequency").value="5";
        document.getElementById("li-cycles").value="50";
        document.getElementById("li-frequency").dispatchEvent(new Event("input"));
      })()`);
    } else if (process.env.THERMAL_SCIENCE_SMOKE === "1") {
      await evaluate('document.getElementById("li-cycles").value="2";document.getElementById("li-frequency").dispatchEvent(new Event("input"))');
    }
    await evaluate('document.getElementById("li-save-mode").value="debug";document.getElementById("li-start").click()');
    const result = await waitForLockin("complete", 115);
    assert.equal(result.output, "off");
    const smoke = process.env.THERMAL_SETPOINT_SMOKE === "1";
    assert.equal(result.settings.frequency, smoke ? 5 : 0.1);
    assert.equal(result.settings.excitation, "voltage-setpoint");
    assert.equal(result.settings.current, 0.1);
    assert.equal(result.settings.voltage, 2);
    const scienceSmoke = process.env.THERMAL_SCIENCE_SMOKE === "1";
    assert.equal(result.cyclesDone, smoke ? 50 : scienceSmoke ? 2 : 10);
    assert.ok(result.samples >= (smoke ? 200 : scienceSmoke ? 450 : 1000));
    assert.equal(result.gaps, 0);
    assert.ok(result.maxEdgeJitter < 0.25);
    assert.ok(result.timingQuality.serialRelativePhaseBoundDegrees > 0);
    assert.equal(result.timingQuality.absolutePhaseValidated, false);
    assert.equal(result.postShutter.calibration.frames, 25);
    assert.equal(result.coldReady, false);
    const rawDir = path.join("output",result.runDirectory,"raw");
    const savedSummary = JSON.parse(await readFile(path.join(rawDir,"summary.json"),"utf8"));
    const frames = JSON.parse(await readFile(path.join(rawDir,"frames.zarr","frames","zarr.json"),"utf8"));
    const metadata = JSON.parse(await readFile(path.join(rawDir,"frames.zarr","metadata","zarr.json"),"utf8"));
    assert.deepEqual(frames.shape, [result.samples,192,256]);
    assert.deepEqual(metadata.shape, [result.samples,4,256]);
    assert.equal(frames.data_type, "uint16");
    assert.equal(metadata.data_type, "uint16");
    assert.deepEqual(savedSummary.metadataShape,[result.samples,4,256]);
    if (smoke) assert.match(result.timingQuality.assessment,/Exploratory/);
    const mapSizes = await evaluate(`["cold","amplitude","phase"].map(name => {
      const c=document.getElementById("li-map-"+name);
      return {width:c.width,height:c.height};
    })`);
    assert.ok(mapSizes.every((s) => s.width === 192 && s.height === 256));
    console.log("REAL KEITHLEY 2401 LOCK-IN:", JSON.stringify({ ...result, trace: undefined }));
  }
  await evaluate('document.getElementById("stop").click()');
  await delay(500);
  assert.equal((await (await fetch(`${base}/api/status`)).json()).nativeRunning, false);
  assert.deepEqual(errors, [], "Uncaught browser exceptions.");
  console.log("PASS: live changing pixels, native resolution, rotation, palette, recalibration, disconnect and lossless capture.");
} finally {
  if (send && socket?.readyState === WebSocket.OPEN) {
    await send("Browser.close");
    socket.close();
  } else if (child.exitCode === null) {
    child.kill();
  }
  await delay(700);
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
