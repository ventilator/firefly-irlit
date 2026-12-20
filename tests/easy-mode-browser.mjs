// Offline Chromium check of Easy mode: no camera, SMU or power supply is touched.
// THERMAL_URL must point at a running web_server.py; a static copy of web/ is served here.
// --layout-only skips timed recording when checking display/ROI changes.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const base = process.env.THERMAL_URL || "http://127.0.0.1:8765";
const browser = process.env.BROWSER_PATH || process.env.CHROME_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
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
let mismatchedBackend = false;

// Static host without /api, like GitLab Pages.
const staticServer = createServer(async (request, response) => {
  const name = decodeURIComponent(new URL(request.url, "http://x").pathname);
  if (name === "/api/status" && mismatchedBackend) {
    response.writeHead(200, {"content-type": "application/json"}).end(JSON.stringify({
      application: {name: "Firefly", version: "old"},
    }));
    return;
  }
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
await new Promise(resolve => staticServer.listen(0, "127.0.0.1", resolve));
const staticBase = `http://127.0.0.1:${staticServer.address().port}`;

const profile = await mkdtemp(path.join(tmpdir(), "firefly-easy-"));
const child = spawn(browser, [...(process.env.BROWSER_HEADLESS === "0" ? [] : ["--headless=new"]), "--remote-debugging-port=0",
  "--no-first-run", "--no-default-browser-check", `--user-data-dir=${profile}`, base], { stdio: "ignore" });
let socket;
try {
  let port;
  for (let i = 0; i < 150 && !port; i++) {
    try { port = Number((await readFile(path.join(profile, "DevToolsActivePort"), "utf8")).split("\n")[0]); }
    catch (error) { if (!["ENOENT", "EBUSY"].includes(error.code)) throw error; await delay(100); }
  }
  assert.ok(port, `Test browser did not start: ${browser}`);
  const tabs = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const tab = tabs.find(item => item.type === "page" && item.url.startsWith(base));
  assert.ok(tab, "Application tab not found.");
  socket = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  let id = 0;
  const pending = new Map(), exceptions = [], requests = [];
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) { pending.get(message.id)?.(message); pending.delete(message.id); }
    else if (message.method === "Runtime.exceptionThrown") exceptions.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
    else if (message.method === "Network.requestWillBeSent") requests.push(message.params.request.url);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const request = ++id;
    const timeout = setTimeout(() => reject(new Error(`${method} timed out`)), 15000);
    pending.set(request, message => {
      clearTimeout(timeout);
      if (message.error) reject(new Error(JSON.stringify(message.error))); else resolve(message.result);
    });
    socket.send(JSON.stringify({ id: request, method, params }));
  });
  const evaluate = async (expression, userGesture = false) => {
    const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture });
    assert.equal(result.exceptionDetails, undefined, JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  const waitFor = async (expression, tries = 150) => {
    for (let i = 0; i < tries; i++) { if (await evaluate(expression)) return; await delay(100); }
    assert.fail(`Timed out waiting for ${expression}`);
  };
  const visible = selector => evaluate(`(() => { const e=document.querySelector(${JSON.stringify(selector)});
    return !!e && !e.hidden && getComputedStyle(e).display !== "none" && e.getClientRects().length > 0; })()`);
  const click = id => evaluate(`document.getElementById(${JSON.stringify(id)}).click()`);
  const set = (id, value) => evaluate(`(() => { const e=document.getElementById(${JSON.stringify(id)});
    e.value=${JSON.stringify(value)}; e.dispatchEvent(new Event("input")); e.dispatchEvent(new Event("change")); })()`);
  const navigate = async url => {
    await send("Page.navigate", { url });
    await waitFor(`location.href.startsWith(${JSON.stringify(url)}) && document.readyState === "complete" && !!document.body.dataset.backend`);
  };
  await send("Runtime.enable");
  await send("Page.enable");
  await send("Network.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1100, deviceScaleFactor: 1, mobile: false });

  // 1. First visit with backend: Easy mode shows only the essentials.
  await waitFor('document.body?.dataset.backend === "present"');
  await waitFor('!!window.lockinDiagnostics');
  if (await evaluate('!!window.lockinDiagnostics.saved')) {
    await waitFor('window.thermalDiagnostics.transport === "saved"');
  }
  assert.equal(await evaluate("document.body.dataset.mode"), "easy");
  assert.equal(await evaluate('document.getElementById("mode-easy").getAttribute("aria-selected")'), "true");
  assert.equal(await evaluate('document.querySelector(".brand-description").textContent'), "Record thermal images from T2+ cameras, optionally with lock-in thermography.");
  assert.equal(await evaluate('document.body.textContent.includes("See the invisible.") || document.body.textContent.includes("THERMAL LAB")'), false);
  for (const selector of ["#connect", "#stop", "#transport", "#calibrate", "#palette", "#rotation", "#flip-vertical", "#snapshot", "#record-image", "#live-average", "#live-size", "#thermal-frame-area, .image-area"]) {
    assert.ok(await visible(selector), `${selector} should be visible in Easy mode`);
  }
  assert.equal(await evaluate('document.getElementById("transport").value'), "native", "Easy mode with local bridge should default to WASM (16bit lossless)");
  assert.equal(await visible("#bridge-browser-note"), false, "Browser recommendation note should stay hidden when local bridge is present");
  for (const selector of [".lockin-section", "#camera", "#restart-backend", "#gain-low", "#li-examples", "#preview-mode"]) {
    assert.equal(await visible(selector), false, `${selector} should be hidden in Easy mode`);
  }
  assert.equal(await evaluate('document.getElementById("record-image").disabled'), true, "Record needs live frames");
  assert.equal(await visible("#rec-panel"), false);
  assert.equal(await visible("#backend-note"), false);
  assert.deepEqual(await evaluate('["min", "max", "step", "value"].map(key => document.getElementById("record-seconds")[key])'), ["1", "100", "1", "5"]);
  assert.deepEqual(await evaluate('["min", "max", "step", "value"].map(key => document.getElementById("live-average")[key])'), ["1", "25", "1", "3"]);
  for (const frames of ["1", "25", "3"]) {
    await set("live-average", frames);
    assert.match(await evaluate('document.getElementById("live-average-value").textContent'), new RegExp(`^${frames} frame`));
  }
  assert.equal(await evaluate('document.getElementById("rec-add-stretch").closest("section").id'), "rec-panel", "Lock-in UI must not adopt the recorded toolbar");

  // 2. Record Image: mean of synthetic live frames over 5 s.
  if (!process.argv.includes("--layout-only")) {
    // Saved scenes are never recorded; simulate a live transport.
    await evaluate(`window.thermalDiagnostics = { transport: "browser", frames: 0 }; window.__feed = setInterval(() => {
      const frame = new Float32Array(256*192);
      const step = (window.__step = (window.__step || 0) + 1) % 2;
      for (let i = 0; i < frame.length; i++) frame[i] = 1000 + (i % 256) + (step ? 10 : -10);
      window.dispatchEvent(new CustomEvent("thermal-frame", { detail: frame }));
    }, 40)`);
    await waitFor('!document.getElementById("record-image").disabled');
    await click("record-image");
    assert.equal(await evaluate('document.getElementById("record-seconds").disabled'), true);
    await waitFor('!!window.fireflyRecorded.state', 90);
    await evaluate("clearInterval(window.__feed)");
    const state = await evaluate("window.fireflyRecorded.state");
    assert.ok(state.frames >= 100 && state.frames <= 135, `5 s at 25 fps, got ${state.frames}`);
    assert.ok(state.seconds >= 5 && state.seconds < 6, `default integration took ${state.seconds} s`);
    const sample = await evaluate("[0, 128, 255].map(i => window.fireflyRecorded.values[i])");
    for (const [i, x] of [[0, 0], [1, 128], [2, 255]]) assert.ok(Math.abs(sample[i] - (1000 + x)) <= 10 / state.frames * 2 + 1e-3, `pixel ${x}: ${sample[i]}`);
    assert.ok(await visible("#rec-panel"));
    assert.ok(await visible("#rec-canvas"));
    assert.ok(state.low >= 1000 && state.high <= 1256 && state.high > state.low, JSON.stringify(state));
    assert.ok((await evaluate('Array.from(document.getElementById("rec-canvas").getContext("2d").getImageData(250,96,1,1).data)'))[3] === 255);
    assert.match(await evaluate('document.getElementById("rec-meta").textContent'), /mean of \d+ frames/);

    // Both slider endpoints change the actual integration duration.
    for (const seconds of [1, 100]) {
      await set("record-seconds", String(seconds));
      assert.equal(await evaluate('document.getElementById("record-seconds-value").textContent'), `${seconds} s`);
      assert.equal(await evaluate('document.getElementById("record-image").textContent'), `Record Image (${seconds} s)`);
      await evaluate(`window.__feed = setInterval(() => window.dispatchEvent(new CustomEvent("thermal-frame",
        {detail: new Float32Array(256*192).fill(1234)})), 40)`);
      await waitFor('!document.getElementById("record-image").disabled');
      await click("record-image");
      await waitFor('!document.getElementById("record-seconds").disabled', seconds * 12 + 100);
      await evaluate("clearInterval(window.__feed)");
      const timed = await evaluate("window.fireflyRecorded.state");
      assert.ok(timed.seconds >= seconds && timed.seconds < seconds + 1, `${seconds} s integration took ${timed.seconds}`);
      assert.ok(timed.frames >= seconds * 20, `${seconds} s integration received ${timed.frames} frames`);
      assert.equal(await evaluate("window.fireflyRecorded.values[0]"), 1234);
    }
    const previous = await evaluate("window.fireflyRecorded.state");
    await evaluate(`window.dispatchEvent(new CustomEvent("thermal-frame", {detail:new Float32Array(256*192)}))`);
    await waitFor('!document.getElementById("record-image").disabled');
    await click("record-image");
    await click("record-cancel");
    await waitFor('!document.getElementById("record-seconds").disabled');
    assert.match(await evaluate('document.getElementById("record-status").textContent'), /cancelled/);
    assert.equal((await evaluate("window.fireflyRecorded.state")).frames, previous.frames);

    // Too few frames keeps the previous image.
    await set("record-seconds", "1");
    await evaluate(`for (let n = 0; n < 3; n++) window.dispatchEvent(new CustomEvent("thermal-frame", { detail: new Float32Array(256*192) }))`);
    await waitFor('!document.getElementById("record-image").disabled');
    await click("record-image");
    await waitFor('document.getElementById("record-status").textContent.startsWith("Only ")', 90);
    assert.equal((await evaluate("window.fireflyRecorded.state")).frames, previous.frames);
    assert.match(await evaluate('document.getElementById("record-status").textContent'), /in 1 s/);
  }

  // 3. Inspection tools on a known image.
  await evaluate(`window.fireflyRecorded.show(Float32Array.from({length: 256*192}, (_, i) => i % 256 < 128 ? 100 : 200 + (i % 256)), { frames: 125, seconds: 5, source: "TEST" })`);
  await click("rec-add-stretch");
  let recorded = await evaluate("window.fireflyRecorded.state");
  assert.equal(recorded.roiPresent.stretch, true);
  assert.deepEqual(recorded.rois.stretch, { x: 64, y: 48, w: 128, h: 96 });
  assert.equal(await evaluate('document.getElementById("rec-add-stretch").getAttribute("aria-checked")'), "true");
  const roiBeforeHide = recorded.rois;
  await click("rec-toggle-roi");
  assert.equal(await evaluate('document.getElementById("rec-hide-roi").checked'), true);
  assert.equal(await evaluate('document.getElementById("rec-toggle-roi").getAttribute("aria-pressed")'), "false");
  assert.deepEqual((await evaluate("window.fireflyRecorded.state")).rois, roiBeforeHide);
  assert.equal(await evaluate("window.fireflyRecorded.values[100]"), 100);
  await click("rec-toggle-roi");
  assert.equal(await evaluate('document.getElementById("rec-hide-roi").checked'), false);
  await evaluate('document.getElementById("rec-add-stretch").focus()');
  await send("Input.dispatchKeyEvent", { type:"keyDown", key:"ArrowRight", code:"ArrowRight", windowsVirtualKeyCode:39 });
  await send("Input.dispatchKeyEvent", { type:"keyUp", key:"ArrowRight", code:"ArrowRight", windowsVirtualKeyCode:39 });
  assert.equal(await evaluate('document.getElementById("rec-roi-edit").value'), "visibility");
  assert.equal(await evaluate('document.activeElement.id'), "rec-add-visibility");
  assert.equal((await evaluate("window.fireflyRecorded.state")).roiPresent.visibility, true);
  await click("rec-add-stretch");
  await click("rec-delete-visibility");
  assert.equal((await evaluate("window.fireflyRecorded.state")).roiPresent.visibility, false);
  assert.equal((await evaluate("window.fireflyRecorded.state")).roiPresent.stretch, true);
  assert.equal(await evaluate('document.getElementById("rec-roi-edit").value'), "stretch");
  await click("rec-add-stretch");
  await evaluate('document.getElementById("rec-add-stretch").focus()');
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 });
  assert.equal((await evaluate("window.fireflyRecorded.state")).roiPresent.stretch, false);
  await click("rec-auto");
  recorded = await evaluate("window.fireflyRecorded.state");
  assert.equal(recorded.manual, true);
  await set("rec-low", 150);
  assert.equal((await evaluate("window.fireflyRecorded.state")).low, 150);
  await click("rec-reset");
  assert.equal((await evaluate("window.fireflyRecorded.state")).manual, false);
  await set("rec-palette", "gray");
  const gray = await evaluate('Array.from(document.getElementById("rec-canvas").getContext("2d").getImageData(250,10,1,1).data)');
  assert.ok(gray[0] === gray[1] && gray[1] === gray[2], `grayscale pixel ${gray}`);
  await set("rotation", "90");
  assert.deepEqual(await evaluate('[document.getElementById("rec-canvas").width, document.getElementById("rec-canvas").height]'), [192, 256]);
  await set("rotation", "0");

  // Live and recorded images have the same aspect ratio; portrait previews
  // must fit inside the clipping container, including on narrow screens.
  await evaluate(`window.dispatchEvent(new CustomEvent("thermal-saved-scene",
    {detail:{frame:window.fireflyRecorded.values, label:"GEOMETRY TEST"}}))`);
  await waitFor('document.getElementById("thermal").classList.contains("visible")');
  for (const [width, height] of [[375,812], [900,600], [933,1169], [1280,720], [1440,900]]) {
    await send("Emulation.setDeviceMetricsOverride", {width, height, deviceScaleFactor:1, mobile:false});
    for (const angle of [0, 90, 180, 270]) {
      await set("rotation", String(angle));
      await delay(150);
      const geometry = await evaluate(`(() => {
        const live=document.getElementById("thermal"), saved=document.getElementById("rec-canvas");
        const area=live.parentElement.getBoundingClientRect(), l=live.getBoundingClientRect(), s=saved.getBoundingClientRect();
        const pixels=live.getContext("2d").getImageData(0,0,live.width,live.height).data;
        return {live:[live.width,live.height], saved:[saved.width,saved.height],
          liveRatio:l.width/l.height, savedRatio:s.width/s.height,
          fits:l.left>=area.left-1 && l.right<=area.right+1 && l.top>=area.top-1 && l.bottom<=area.bottom+1,
          fills:Math.abs(l.width-area.width)<1 && Math.abs(l.height-area.height)<1,
          opaque:pixels.every((value,i)=>i%4!==3 || value===255)};
      })()`);
      const dims = angle % 180 ? [192,256] : [256,192];
      assert.deepEqual(geometry.live, dims);
      assert.deepEqual(geometry.saved, dims);
      assert.ok(Math.abs(geometry.liveRatio-dims[0]/dims[1])<.001, JSON.stringify(geometry));
      assert.ok(Math.abs(geometry.savedRatio-geometry.liveRatio)<.001, JSON.stringify(geometry));
      assert.ok(geometry.fits && geometry.fills && geometry.opaque, `clipped preview at ${width}px / ${angle} degrees: ${JSON.stringify(geometry)}`);
      const fit = await evaluate(`(() => {
        const rect=id=>{const r=document.getElementById(id).getBoundingClientRect();return {width:r.width,height:r.height,bottom:r.bottom,top:r.top}};
        return {workspace:rect("workspace"),live:rect("thermal"),recorded:rect("rec-canvas"),
          record:rect("record-image"),connect:rect("connect"),rotation:rect("rotation"),save:rect("rec-save"),panel:rect("rec-panel"),
          toolbar:rect("rec-roi-toolbar"),controls:document.querySelector(".recorded-controls .overlay-controls").getBoundingClientRect().height,
          colorWidth:document.querySelector(".recorded-controls .colormap-bar").getBoundingClientRect().width};
      })()`);
      if (width >= 900) {
        assert.ok(fit.workspace.bottom <= height + 1, `Workspace does not fit ${width}x${height} / ${angle}: ${JSON.stringify(fit)}`);
        assert.ok(fit.live.height >= 64 && fit.recorded.height >= 64, `Images too small: ${JSON.stringify(fit)}`);
        assert.ok(fit.controls >= 20, `Image adjustments inaccessible: ${JSON.stringify(fit)}`);
        assert.ok(fit.colorWidth >= 200, `Color slider squeezed: ${JSON.stringify(fit)}`);
        assert.ok(Math.abs(fit.recorded.width - fit.live.width) <= 1, `Recorded image must match preview size: ${JSON.stringify(fit)}`);
        for (const id of ["record","connect","rotation"]) assert.ok(fit[id].top >= 0 && fit[id].bottom <= height, `Basic control ${id} is off-screen: ${JSON.stringify(fit)}`);
      } else {
        assert.ok(fit.live.height <= height * .36 && fit.recorded.height <= height * .36, `Mobile images exceed viewport cap: ${JSON.stringify(fit)}`);
      }
    }
    assert.equal(await evaluate(`(() => {
      const toolbar=document.getElementById("rec-roi-toolbar").getBoundingClientRect();
      return [...document.querySelectorAll("#rec-roi-toolbar button")].every(button=>{
        const r=button.getBoundingClientRect();
        return r.left>=toolbar.left && r.right<=toolbar.right && r.top>=toolbar.top && r.bottom<=toolbar.bottom;
      });
    })()`), true, `ROI toolbar overflows at ${width}px`);
    assert.equal(await visible(".brand-description"), true, "Description stays visible on narrow screens");
  }
  // At the reported viewport the color handles must be wide enough to drag with a mouse.
  await send("Emulation.setDeviceMetricsOverride", { width: 933, height: 1169, deviceScaleFactor: 1, mobile: false });
  await evaluate('document.querySelector(".workspace > aside").scrollTop=100000');
  await delay(150);
  const thumb = await evaluate(`(() => {
    const e=document.getElementById("rec-high"), r=e.getBoundingClientRect();
    return {x:r.left+8+(Number(e.value)-Number(e.min))/(Number(e.max)-Number(e.min))*(r.width-16),
      y:r.top+r.height/2,value:Number(e.value)};
  })()`);
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: thumb.x, y: thumb.y });
  await send("Input.dispatchMouseEvent", { type: "mousePressed", x: thumb.x, y: thumb.y, button: "left", clickCount: 1 });
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: thumb.x - 25, y: thumb.y, button: "left", buttons: 1 });
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: thumb.x - 25, y: thumb.y, button: "left", clickCount: 1 });
  assert.ok(await evaluate(`Number(document.getElementById("rec-high").value)<${thumb.value}`), "Upper color limit responds to dragging");
  await click("rec-reset");
  await evaluate('window.scrollTo(0,0);document.querySelector(".workspace > aside").scrollTop=0');
  // Both display canvases follow the same flip settings; data stays in sensor coordinates.
  for (const angle of [0,90,180,270]) {
    await set("rotation", String(angle));
    const samples = () => evaluate(`["thermal","rec-canvas"].map(id=>{
      const c=document.getElementById(id),ctx=c.getContext("2d");
      return [[10,10],[c.width-11,10],[10,c.height-11],[c.width-11,c.height-11]]
        .map(([x,y])=>Array.from(ctx.getImageData(x,y,1,1).data));
    })`);
    const baseline = await samples();
    for (const [horizontal,vertical] of [[true,false],[false,true],[true,true]]) {
      await evaluate(`for (const [id,value] of [["flip-horizontal",${horizontal}],["flip-vertical",${vertical}]]) {
        const e=document.getElementById(id);e.checked=value;e.dispatchEvent(new Event("change"));
      }`);
      const actual = await samples();
      for (let canvas=0; canvas<2; canvas++) for (let corner=0; corner<4; corner++) {
        assert.deepEqual(actual[canvas][corner], baseline[canvas][corner ^ (horizontal?1:0) ^ (vertical?2:0)], `flip mismatch: ${angle} / ${horizontal},${vertical}`);
      }
      assert.equal(await evaluate("window.fireflyRecorded.values[100]"),100);
    }
    await evaluate(`for (const id of ["flip-horizontal","flip-vertical"]) {
      const e=document.getElementById(id);e.checked=false;e.dispatchEvent(new Event("change"));
    }`);
  }
  await set("rotation", "0");
  assert.equal(await evaluate('document.getElementById("rec-settings").parentElement.tagName'), "ASIDE");
  assert.equal(await evaluate('document.getElementById("rec-settings").previousElementSibling.className'), "metrics");
  for (const name of ["live", "rec"]) {
    const canvasId = name === "live" ? "thermal" : "rec-canvas";
    for (const [step, scale] of [["1", 1], ["2", 2], ["3", 4]]) {
      await set(`${name}-size`, step);
      await delay(150);
      assert.equal(await evaluate(`document.getElementById("${canvasId}").getBoundingClientRect().width`), 256 * scale);
      assert.ok(await evaluate('document.documentElement.scrollWidth <= innerWidth'), "Zoom scrolls within image area, not the whole page");
    }
    await evaluate(`(() => {
      const e=document.getElementById("${name}-size"); e.value="4"; e.dispatchEvent(new Event("input"));
    })()`, true);
    await waitFor(`document.fullscreenElement === document.getElementById("${canvasId}").parentElement`);
    const full = await evaluate(`(() => {
      const c=document.getElementById("${canvasId}"), r=c.getBoundingClientRect();
      return {width:r.width,height:r.height,ratio:c.width/c.height,vw:innerWidth,vh:innerHeight};
    })()`);
    assert.ok(full.width <= full.vw + 1 && full.height <= full.vh + 1, JSON.stringify(full));
    assert.ok(Math.abs(full.width / full.height - full.ratio) < .001, JSON.stringify(full));
    await click(`${name}-fullscreen-exit`);
    await waitFor(`!document.fullscreenElement && document.getElementById("${name}-size").value === "3"`);
    assert.equal(await evaluate(`document.getElementById("${name}-size").value`), "3", "Exit restores previous size");
    await set(`${name}-size`, "0");
  }
  // Recorded display uses the same median as live, without modifying the integrated data.
  await evaluate(`(() => {
    window.__mean=window.fireflyRecorded.values;
    const f=new Float32Array(256*192).fill(6400); f[0]=6656; f[2570]=6656;
    window.fireflyRecorded.show(f); document.getElementById("rec-denoise").checked=true;
    document.getElementById("rec-denoise").dispatchEvent(new Event("change"));
  })()`);
  assert.equal(await evaluate("window.fireflyRecorded.values[0]"), 6656);
  assert.equal(await evaluate("window.fireflyRecorded.values[2570]"), 6656);
  assert.deepEqual(await evaluate(`(() => {
    const ctx=document.getElementById("rec-canvas").getContext("2d");
    return [0,2570].map(i=>[...ctx.getImageData(i%256,Math.floor(i/256),1,1).data]);
  })()`), await evaluate(`(() => {
    const ctx=document.getElementById("rec-canvas").getContext("2d");
    return [0,1].map(()=>[...ctx.getImageData(20,20,1,1).data]);
  })()`));
  await evaluate("window.fireflyRecorded.show(window.__mean);delete window.__mean");
  await evaluate('window.__mean=window.fireflyRecorded.values; window.fireflyRecorded.show(new Float32Array(256*192).fill(NaN))');
  await click("rec-auto");
  assert.ok(await evaluate('document.querySelector(".recorded-help").open'), "Auto errors must reveal image details");
  assert.match(await evaluate('document.getElementById("rec-info").textContent'), /No valid overlay pixels/);
  await evaluate('document.querySelector(".recorded-help").open=false; window.fireflyRecorded.show(window.__mean,{frames:125,seconds:5,source:"TEST"}); delete window.__mean');
  // A 2x portrait image fits this screen: expand its pane instead of capping it to half-height.
  await send("Emulation.setDeviceMetricsOverride", { width: 933, height: 1169, deviceScaleFactor: 1, mobile: false });
  await set("rotation", "90");
  for (const name of ["live", "rec"]) {
    await set(`${name}-size`, "2");
    await delay(200);
    const pane = await evaluate(`(() => {
      const e=document.getElementById("${name}-scroll");
      return {clientWidth:e.clientWidth,clientHeight:e.clientHeight,width:e.scrollWidth,height:e.scrollHeight};
    })()`);
    assert.ok(pane.width <= pane.clientWidth + 1 && pane.height <= pane.clientHeight + 1, `Unnecessary scrollbars at 2x: ${JSON.stringify(pane)}`);
    await set(`${name}-size`, "0");
  }
  await set("rotation", "0");
  await evaluate("window.scrollTo(0,0)");
  await send("Emulation.setDeviceMetricsOverride",{width:1280,height:720,deviceScaleFactor:1,mobile:false});
  await delay(150);
  const withRecorded = await evaluate('document.getElementById("thermal").getBoundingClientRect().height');
  await evaluate('document.getElementById("rec-panel").hidden=true');
  await delay(150);
  assert.ok(await evaluate('document.getElementById("thermal").getBoundingClientRect().height') > withRecorded, "Preview grows when no recorded panel is present");
  assert.ok(await evaluate('document.getElementById("workspace").getBoundingClientRect().bottom') <= 720);

  // 4. Advanced tab is remembered across reloads.
  await click("mode-advanced");
  assert.ok(await visible(".lockin-section"));
  assert.ok(await visible("#transport"));
  await navigate(base);
  assert.equal(await evaluate("document.body.dataset.mode"), "advanced");
  await click("mode-easy");
  await navigate(base);
  assert.equal(await evaluate("document.body.dataset.mode"), "easy");

  // 5. Static host without backend: Easy mode has no backend traffic beyond probe; Advanced lazy-loads browser lock-in & .f32.gz.
  requests.length = 0;
  await navigate(`${staticBase}/index.html?nobridge=1`);
  assert.equal(await evaluate("document.body.dataset.backend"), "absent");
  assert.equal(await evaluate("document.body.dataset.mode"), "easy");
  assert.equal(await evaluate('document.getElementById("mode-advanced").disabled'), false);
  assert.equal(await visible("#backend-note"), false, "No Python backend banner on static Rust WASM host");
  assert.equal(await visible("#transport"), true, "Image Quality selector should be visible in Easy mode on static host");
  assert.equal(await evaluate('document.querySelector("#transport option[value=native]").disabled'), true, "WASM 16-bit bridge option should be disabled when local bridge is absent");
  assert.equal(await visible("#calibrate"), false, "Bridge shutter Recalibrate button should be hidden when local bridge is absent");
  assert.equal(await visible("#bridge-browser-note"), true, "Dismissible browser recommendation note should appear when local bridge is absent");
  assert.match(await evaluate('document.getElementById("bridge-browser-note").textContent'), /Chrome.*Edge/i);
  await click("bridge-browser-note-dismiss");
  assert.equal(await visible("#bridge-browser-note"), false, "Dismissing browser recommendation note should hide it immediately");
  assert.equal(await evaluate('localStorage.getItem("firefly.dismissBridgeNote")'), "true", "Dismissal should persist in localStorage");
  assert.equal(await evaluate('document.querySelector(".backend-download")'), null, "Legacy Python download box removed");
  assert.equal(await evaluate('getComputedStyle(document.documentElement).getPropertyValue("--bg").trim()'), "#14100b", "Warm dark earth theme");
  assert.ok(await visible("#connect"));
  assert.equal(await visible("#browser-reference-group"), false, "Reference capture appears only while streaming");
  await delay(2500);
  const api = requests.filter(url => url.startsWith(staticBase) && new URL(url).pathname.startsWith("/api/"));
  assert.deepEqual(api.map(url => new URL(url).pathname), ["/api/status"], `unexpected backend calls: ${api}`);
  assert.equal(await evaluate("typeof window.lockinDiagnostics"), "undefined", "lock-in UI lazy-loads only when entering Advanced mode");

  // Unlock Advanced on static host and verify bundled .f32.gz offline evaluation, defaults, layout, PSU check, and WebM loop export.
  await click("mode-advanced");
  assert.equal(await evaluate("document.body.dataset.mode"), "advanced");
  await waitFor('window.lockinDiagnostics?.saved === true && document.getElementById("li-examples").options.length > 1');
  assert.ok(await visible(".lockin-section"));
  const advLayout = await evaluate(`(() => {
    const ws = document.getElementById("workspace").getBoundingClientRect();
    const li = document.querySelector(".lockin-section");
    const liRect = li.getBoundingClientRect();
    const panels = [...document.querySelectorAll(".workspace > aside > section.panel")].slice(0, 2).map(el => el.getBoundingClientRect());
    return {
      parentId: li.parentElement.id,
      wsWidth: ws.width,
      liWidth: liRect.width,
      liLeft: liRect.left,
      wsLeft: ws.left,
      asideSideBySide: panels.length === 2 && Math.abs(panels[0].top - panels[1].top) <= 2 && panels[1].left >= panels[0].right
    };
  })()`);
  assert.equal(advLayout.parentId, "workspace");
  assert.ok(Math.abs(advLayout.liWidth - advLayout.wsWidth) <= 1, `Lock-in must span full workspace width: ${JSON.stringify(advLayout)}`);
  assert.equal(advLayout.asideSideBySide, true, `Acquisition and Display should sit side-by-side on Row 1: ${JSON.stringify(advLayout)}`);
  assert.equal(await evaluate('document.getElementById("li-sample").placeholder'), "Broken PCB");
  assert.equal(await evaluate('document.getElementById("li-save-f32").disabled'), false);
  assert.equal(await evaluate('document.getElementById("li-export").hidden'), true);
  // Selecting VISA-only EDU36311A on static host immediately surfaces availability error near All-in-one button.
  await set("li-source", "edu36311a");
  await waitFor('!document.getElementById("li-error").hidden');
  assert.match(await evaluate('document.getElementById("li-error").textContent'), /EDU36311A.*USB-TMC/i);
  await set("li-source", "k2401");
  // Verify client-side looping WebM export via compact download icon + format dropdown on reconstructed fundamental cycle.
  const webmCheck = await evaluate(`(async () => {
    const btn = document.querySelector("#li-phase-cycle .li-cycle-download");
    const fmt = document.querySelector("#li-phase-cycle .li-cycle-format");
    return { buttonVisible: !!btn && !btn.disabled, format: fmt?.value, options: fmt ? [...fmt.options].map(o => o.textContent) : [] };
  })()`);
  assert.equal(webmCheck.buttonVisible, true);
  assert.equal(webmCheck.format, "webm");
  assert.match(webmCheck.options.join(" "), /WebM/i);
  const apiAfterAdvanced = requests.filter(url => url.startsWith(staticBase) && new URL(url).pathname.startsWith("/api/"));
  assert.deepEqual(apiAfterAdvanced.map(url => new URL(url).pathname), ["/api/status"], `browser lock-in must not call /api/*: ${apiAfterAdvanced}`);
  await click("mode-easy");
  assert.equal(await evaluate("document.body.dataset.mode"), "easy");

  // Simulate a T2S+ camera to exercise the backend-free connection and reference capture.
  const fakeCamera = `(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 256; canvas.height = 196;
    const ctx = canvas.getContext("2d");
    let frame = 0;
    const paint = () => {
      ctx.fillStyle = frame++ % 2 ? "#808080" : "#909090";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    };
    paint();
    window.fakeCameraTimer = setInterval(paint, 40);
    navigator.mediaDevices.enumerateDevices = async () => [
      {kind: "videoinput", label: "T2S+ simulated", deviceId: window.fakeCameraId || "fake-t2s"}
    ];
    navigator.mediaDevices.getUserMedia = async () => canvas.captureStream(25);
    // Canvas streams are BGRA; supply the I420 layout produced by a supported webcam.
    window.VideoFrame = class {
      codedWidth = 256;
      codedHeight = 196;
      format = window.fakeFormat || "I420";
      allocationSize() { return 256 * 196 * 3 / 2; }
      async copyTo(bytes) {
        bytes.fill(128);
        return [
          {offset: 0, stride: 256},
          {offset: 256 * 196, stride: 128},
          {offset: 256 * 196 * 5 / 4, stride: 128}
        ];
      }
      close() {}
    };
  })()`;
  await evaluate(fakeCamera);
  await click("connect");
  await waitFor('document.getElementById("reference-dialog").open || !!window.thermalDiagnostics.error');
  assert.equal(await evaluate("window.thermalDiagnostics.error"), null);
  assert.equal(await evaluate('document.getElementById("source-label").textContent'), "BROWSER WEBCAM / REFERENCE REQUIRED");
  assert.match(await evaluate('document.getElementById("reference-instructions").textContent'), /lens cap.*defocused/s);
  assert.equal(await visible("#browser-reference-group"), true);
  await delay(300);
  assert.equal(await evaluate("window.thermalDiagnostics.frames"), 0, "No uncorrected frames are published");
  assert.equal(await evaluate('document.getElementById("record-image").disabled'), true);
  assert.equal(await evaluate('document.getElementById("snapshot").disabled'), true);
  await click("reference-start");
  await waitFor('document.getElementById("source-label").textContent.includes("USER REFERENCE") || !!window.thermalDiagnostics.error');
  assert.equal(await evaluate("window.thermalDiagnostics.error"), null);
  assert.match(await evaluate('document.getElementById("reference-note").textContent'), /your uniform-scene reference/);
  await waitFor("window.thermalDiagnostics.frames > 0");
  assert.equal(await evaluate('document.getElementById("reference-dialog").open'), false);
  await click("reference-show");
  assert.equal(await evaluate('document.getElementById("reference-view-dialog").open'), true);
  assert.match(await evaluate('document.getElementById("reference-range").textContent'), /Raw uniform reference/);
  await click("reference-view-close");
  await set("record-seconds", "1");
  await waitFor('!document.getElementById("record-image").disabled');
  await click("record-image");
  await waitFor('!!window.fireflyRecorded.state');
  assert.ok((await evaluate("window.fireflyRecorded.state")).frames >= 10);
  // Starting a replacement reference invalidates a running recording.
  await click("record-image");
  await click("browser-reference");
  await click("reference-start");
  await waitFor('!document.getElementById("reference-dialog").open');
  assert.match(await evaluate('document.getElementById("record-status").textContent'), /cancelled/);
  await click("stop");
  // Reload tests actual persistence, rather than a reference left in JS memory.
  const injection = await send("Page.addScriptToEvaluateOnNewDocument", { source: fakeCamera });
  await navigate(`${staticBase}/index.html?stored-reference&nobridge=1`);
  await click("connect");
  await waitFor("window.thermalDiagnostics.frames > 0 || !!window.thermalDiagnostics.error");
  assert.equal(await evaluate("window.thermalDiagnostics.error"), null);
  assert.equal(await evaluate('document.getElementById("reference-dialog").open'), false);
  assert.match(await evaluate('document.getElementById("reference-note").textContent'), /Loaded from this device/);
  await click("stop");
  await evaluate('window.fakeCameraId="another-t2s";document.getElementById("camera").value=""');
  await click("connect");
  await waitFor('document.getElementById("reference-dialog").open');
  assert.equal(await evaluate("window.thermalDiagnostics.frames"), 0, "Another camera must not reuse the reference");
  await click("reference-dismiss");
  await evaluate('window.fakeCameraId="fake-t2s";window.fakeFormat="NV12";document.getElementById("camera").value=""');
  await click("connect");
  await waitFor('document.getElementById("reference-dialog").open');
  assert.equal(await evaluate("window.thermalDiagnostics.frames"), 0, "A different pixel format needs a new reference");
  // Quota/blocked storage must be explicit, not a successful-looking persistent save.
  await evaluate('window.indexedDB.open=()=>{throw new Error("Storage unavailable (test)")}');
  await click("reference-start");
  await waitFor('!document.getElementById("reference-dialog").open');
  assert.match(await evaluate('document.getElementById("reference-note").textContent'), /could not be saved.*Storage unavailable/);
  await click("stop");
  await send("Page.removeScriptToEvaluateOnNewDocument", { identifier: injection.identifier });
  await evaluate("clearInterval(window.fakeCameraTimer)");

  // Verify lock-in settings persist in localStorage across reload.
  await navigate(`${staticBase}/index.html?settings-save&nobridge=1`);
  await click("mode-advanced");
  await waitFor('document.getElementById("li-source") !== null && window.lockinDiagnostics?.saved === true');
  await evaluate(`(() => {
    const set = (id, val, ev = "change") => {
      const el = document.getElementById(id);
      el.value = val;
      el.dispatchEvent(new Event(ev, { bubbles: true }));
    };
    set("li-source", "dps150", "change");
    set("li-voltage", "5.5", "change");
    set("li-current", "250", "change");
    set("li-cycles", "15", "input");
  })()`);
  await navigate(`${staticBase}/index.html?settings-restore&nobridge=1`);
  await click("mode-advanced");
  await waitFor('document.getElementById("li-source") !== null && window.lockinDiagnostics?.saved === true');
  assert.equal(await evaluate('document.getElementById("li-source").value'), "dps150", "Excitation source should persist");
  assert.equal(await evaluate('Number(document.getElementById("li-voltage").value)'), 5.5, "Voltage should persist");
  assert.equal(await evaluate('Number(document.getElementById("li-current").value)'), 250, "Current limit should persist");
  assert.equal(await evaluate('Number(document.getElementById("li-cycles").value)'), 15, "Integration cycles should persist");

  mismatchedBackend = true;
  await navigate(`${staticBase}/index.html?mismatch`);
  await waitFor('document.getElementById("backend-note").textContent.includes("Version mismatch")');
  assert.equal(await evaluate('document.getElementById("connect").disabled'), true);
  assert.equal(await evaluate('document.getElementById("mode-advanced").disabled'), true);
  assert.match(await evaluate('document.getElementById("backend-note").textContent'), /backend old/);
  assert.equal(await evaluate("typeof window.lockinDiagnostics"), "undefined");

  assert.deepEqual(exceptions, []);
  console.log("Easy mode browser test passed.");
} finally {
  socket?.close();
  child.kill();
  staticServer.close();
  await delay(500);
  await rm(profile, { recursive: true, force: true }).catch(() => {});
}
