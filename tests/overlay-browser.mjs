// Offline Chromium evaluation only: never connects to or energizes the SMU.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const base = process.env.THERMAL_URL || "http://127.0.0.1:8765";
const browser = process.env.BROWSER_PATH || process.env.CHROME_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const profile = await mkdtemp(path.join(tmpdir(), "irlit-overlay-"));
const child = spawn(browser, [...(process.env.BROWSER_HEADLESS === "0" ? [] : ["--headless=new"]), "--remote-debugging-port=0",
  "--no-first-run", "--no-default-browser-check", `--user-data-dir=${profile}`, base], {stdio: "ignore"});
let socket, send, originalEvaluation, recording;
try {
  let port;
  for (let i = 0; i < 150 && !port; i++) {
    try {
      port = Number((await readFile(path.join(profile, "DevToolsActivePort"), "utf8")).split("\n")[0]);
    } catch (error) {
      if (!["ENOENT", "EBUSY"].includes(error.code)) throw error;
      await delay(100);
    }
  }
  assert.ok(port, `Test browser did not start: ${browser}`);
  const tabs = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const tab = tabs.find(item => item.type === "page" && item.url.startsWith(base));
  assert.ok(tab, "Application tab not found.");
  socket = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, {once: true});
    socket.addEventListener("error", reject, {once: true});
  });
  let id = 0;
  const pending = new Map(), exceptions = [];
  socket.addEventListener("message", ({data}) => {
    const message = JSON.parse(data);
    if (message.id) {
      pending.get(message.id)?.(message);
      pending.delete(message.id);
    } else if (message.method === "Runtime.exceptionThrown") exceptions.push(message.params.exceptionDetails.text);
  });
  send = (method, params = {}) => new Promise((resolve, reject) => {
    const request = ++id;
    const timeout = setTimeout(() => reject(new Error(`${method} timed out`)), 10000);
    pending.set(request, message => {
      clearTimeout(timeout);
      if (message.error) reject(new Error(JSON.stringify(message.error))); else resolve(message.result);
    });
    socket.send(JSON.stringify({id: request, method, params}));
  });
  const evaluate = async expression => {
    const result = await send("Runtime.evaluate", {expression, awaitPromise: true, returnByValue: true});
    assert.equal(result.exceptionDetails, undefined, JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  const waitFor = async expression => {
    for (let i = 0; i < 150; i++) {
      try {
        if (await evaluate(expression)) return;
      } catch (err) {
        if (!/Execution context was destroyed|Cannot find context/i.test(String(err.message))) throw err;
      }
      await delay(100);
    }
    assert.fail(`Timed out waiting for ${expression}`);
  };
  const reloadSaved = async () => {
    await evaluate("window.thermalDiagnostics = null");
    await send("Page.reload", {ignoreCache: true});
    await waitFor('window.thermalDiagnostics?.transport==="saved" && !!document.getElementById("li-phase-overlay-low")');
  };
  const set = (id, value, checked = false) => evaluate(`(() => {
    const e=document.getElementById(${JSON.stringify(id)});
    e[${JSON.stringify(checked ? "checked" : "value")}]=${JSON.stringify(value)};
    e.dispatchEvent(new Event("input"));e.dispatchEvent(new Event("change"));
  })()`);
  const click = id => evaluate(`document.getElementById(${JSON.stringify(id)}).click()`);
  const roi = kind => evaluate(`Object.fromEntries(["x","y","w","h"].map(k=>
    [k,Number(document.getElementById(${JSON.stringify(kind === "stretch" ? "li-stretch-" : "li-roi-")}+k).value)]))`);
  const setRoi = (kind, rectangle) => evaluate(`(() => {
    const prefix=${JSON.stringify(kind === "stretch" ? "li-stretch-" : "li-roi-")};
    for(const [k,v] of Object.entries(${JSON.stringify(rectangle)}))document.getElementById(prefix+k).value=v;
    document.getElementById(prefix+"w").dispatchEvent(new Event("input"));
  })()`);
  const info = id => evaluate(`document.getElementById(${JSON.stringify(id)}).textContent`);
  const limits = prefix => evaluate(`["low","high"].map(k=>Number(document.getElementById(${JSON.stringify(prefix)}+"overlay-"+k).value))`);
  const pixel = (canvas, x, y) => evaluate(`Array.from(document.getElementById(${JSON.stringify(canvas)})
    .getContext("2d").getImageData(${x},${y},1,1).data)`);
  const point = (canvas, x, y, rotation) => evaluate(`(() => {
    const r=document.getElementById(${JSON.stringify(canvas)}).getBoundingClientRect();
    const a=${rotation}*Math.PI/180,w=${rotation}%180?192:256,h=${rotation}%180?256:192;
    return {x:r.left+(((${x}+.5-128)*Math.cos(a)-(${y}+.5-96)*Math.sin(a)+w/2)/w)*r.width,
      y:r.top+(((${x}+.5-128)*Math.sin(a)+(${y}+.5-96)*Math.cos(a)+h/2)/h)*r.height};
  })()`);
  const drag = async (from, to, shift = false) => {
    const modifiers = shift ? 8 : 0;
    await send("Input.dispatchMouseEvent", {type:"mousePressed", ...from, button:"left", clickCount:1, modifiers});
    await send("Input.dispatchMouseEvent", {type:"mouseMoved", ...to, button:"left", buttons:1, modifiers});
    await send("Input.dispatchMouseEvent", {type:"mouseReleased", ...to, button:"left", clickCount:1, modifiers});
  };
  const deleteOn = async canvas => {
    await evaluate(`document.getElementById(${JSON.stringify(canvas)}).focus({preventScroll:true})`);
    await send("Input.dispatchKeyEvent", {type:"keyDown", key:"Delete", code:"Delete", windowsVirtualKeyCode:46});
    await send("Input.dispatchKeyEvent", {type:"keyUp", key:"Delete", code:"Delete", windowsVirtualKeyCode:46});
  };
  const load = async () => {
    await set("li-examples", recording.id);
    await waitFor('window.lockinDiagnostics?.saved && !document.getElementById("li-examples").disabled && document.getElementById("li-saved-status").textContent.startsWith("Loaded ")');
  };
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", {width:1440,height:1100,deviceScaleFactor:1,mobile:false});
  await waitFor('document.getElementById("li-phase-overlay") && document.getElementById("li-examples").options.length>1');
  // The app starts in Easy mode; lock-in tools live in Advanced.
  assert.equal(await evaluate('document.body.dataset.mode'), "easy");
  await click("mode-advanced");
  assert.equal(await evaluate('getComputedStyle(document.querySelector(".lockin-section")).display !== "none"'), true);
  const release = await (await fetch(`${base}/version.json`)).json();
  await waitFor(`document.querySelector(".brand-version").textContent === ${JSON.stringify(`v${release.version}`)}`);
  assert.match(await evaluate('document.title'), /^Firefly/);
  await evaluate('document.querySelector(".brand-icon").decode()');
  assert.equal(await evaluate('document.querySelector(".brand-icon").naturalWidth'), 512);
  recording = await evaluate(`(async () => {
    const recordings=await(await fetch("/api/lockin/measurements")).json();
    return recordings.find(r=>r.default)||recordings[0];
  })()`);
  assert.ok(recording);
  for (const frequency of [.05,.1,.2,.3,.5,.7,1,1.5,2,3,5]) {
    await set("li-frequency-slider",String(Math.log10(frequency)));
    assert.equal(await evaluate('Number(document.getElementById("li-frequency").value)'),frequency);
    assert.match(await info("li-frequency-value"),new RegExp("^"+String(frequency).replace(".","\\.")+" Hz"));
  }
  await evaluate('document.getElementById("li-frequency-slider").focus()');
  await send("Input.dispatchKeyEvent",{type:"keyDown",key:"Home",code:"Home",windowsVirtualKeyCode:36});
  assert.equal(await evaluate('Number(document.getElementById("li-frequency").value)'),.05);
  await send("Input.dispatchKeyEvent",{type:"keyDown",key:"ArrowRight",code:"ArrowRight",windowsVirtualKeyCode:39});
  assert.equal(await evaluate('Number(document.getElementById("li-frequency").value)'),.1);
  await load();
  originalEvaluation = await evaluate("window.lockinDiagnostics.evaluation || {}");
  await waitFor('!document.getElementById("li-phase-cycle").hidden');
  assert.match(await evaluate('document.getElementById("li-phase-cycle").textContent'), /NOT measured heat-flow footage/);
  const cycleRotation = await evaluate('document.getElementById("rotation").value');
  const cycleInput = angle => evaluate(`(() => {
    const slider=document.querySelector("#li-phase-cycle input");
    slider.value=${angle};slider.dispatchEvent(new Event("input"));
    return document.querySelector("#li-phase-cycle output").textContent;
  })()`);
  assert.match(await cycleInput(90), /^90 deg/);
  const cyclePixels = () => evaluate('Array.from(document.querySelector("#li-phase-cycle canvas").getContext("2d").getImageData(0,0,10,10).data)');
  const ninety = await cyclePixels();
  await cycleInput(270);
  assert.notDeepEqual(await cyclePixels(), ninety);
  await set("rotation", "90");
  assert.deepEqual(await evaluate('(()=>{const c=document.querySelector("#li-phase-cycle canvas");return [c.width,c.height]})()'), [192,256]);
  await set("rotation", cycleRotation);
  await cycleInput(0);
  assert.equal(await evaluate('!!document.querySelector("#li-phase-cycle .li-cycle-play svg")'), true, "Play button must contain a play glyph SVG");
  await evaluate('document.querySelector("#li-phase-cycle button").click()');
  await delay(250);
  assert.ok(await evaluate('Number(document.querySelector("#li-phase-cycle input").value)>0'));
  await evaluate('document.querySelector("#li-phase-cycle button").click()');
  assert.equal(await evaluate('document.querySelector("#li-phase-cycle button").textContent'), "Play");
  assert.match(await evaluate(`(async()=>{
    const response=await fetch("/api/lockin/cycle-video",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({rotation:90})});
    if(!response.ok)throw new Error(await response.text());
    const bytes=new Uint8Array(await response.arrayBuffer());
    if(bytes.length<1000)throw new Error("Empty MP4");
    return response.headers.get("Content-Type");
  })()`), /video\/mp4/);
  // Verify client-side looping WebM animation export via compact download icon + format dropdown.
  const webmExport = await evaluate(`(async()=>{
    const btn = document.querySelector("#li-phase-cycle .li-cycle-download");
    const fmt = document.querySelector("#li-phase-cycle .li-cycle-format");
    if (!btn || btn.disabled || !fmt) throw new Error("Missing or disabled cycle download control");
    fmt.value = "webm";
    fmt.dispatchEvent(new Event("change", { bubbles: true }));
    const origCreate = URL.createObjectURL;
    const origClick = HTMLAnchorElement.prototype.click;
    let capturedBlob = null, downloadName = "";
    URL.createObjectURL = (blob) => { capturedBlob = blob; return origCreate(blob); };
    HTMLAnchorElement.prototype.click = function() { downloadName = this.download; };
    try {
      btn.click();
      const deadline = Date.now() + 8000;
      while (!capturedBlob && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
      if (!capturedBlob) throw new Error("WebM export timed out");
      const probeUrl = origCreate(capturedBlob);
      try {
        const videoMeta = await new Promise((resolve, reject) => {
          const v = document.createElement("video");
          v.muted = true;
          v.preload = "auto";
          v.onloadedmetadata = () => resolve({ width: v.videoWidth, height: v.videoHeight, duration: v.duration });
          v.onerror = () => reject(new Error("Exported WebM failed HTMLVideoElement decode"));
          v.src = probeUrl;
        });
        return { size: capturedBlob.size, type: capturedBlob.type, downloadName, formatOptions: [...fmt.options].map(o => o.value), ...videoMeta };
      } finally {
        URL.revokeObjectURL(probeUrl);
      }
    } finally {
      URL.createObjectURL = origCreate;
      HTMLAnchorElement.prototype.click = origClick;
    }
  })()`);
  assert.deepEqual(webmExport.formatOptions, ["webm", "mp4"]);
  assert.match(webmExport.type, /video\/webm/);
  assert.ok(webmExport.size > 1000, `Expected non-empty WebM loop, got ${webmExport.size} bytes`);
  assert.match(webmExport.downloadName, /fundamental-cycle\.webm$/);
  assert.equal(webmExport.width, 256);
  assert.equal(webmExport.height, 192);
  assert.ok(webmExport.duration > 1.8 && webmExport.duration < 2.2, `Expected ~2.0s 48-frame @ 24fps WebM, got ${webmExport.duration}s`);
  // Verify PSU selection immediately checks availability and places error right near #li-workflow.
  const psuCheck = await evaluate(`(async()=>{
    const origFetch = window.fetch;
    window.fetch = async (url, opts) => {
      if (String(url) === "/api/lockin/check-source") {
        return Response.json({ available: false, error: "Keithley 2401 SMU not found." });
      }
      return origFetch(url, opts);
    };
    try {
      const sel = document.getElementById("li-source");
      sel.value = "k2401";
      sel.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise(r => setTimeout(r, 150));
      const errEl = document.getElementById("li-error");
      const btnRect = document.getElementById("li-workflow").getBoundingClientRect();
      const errRect = errEl.getBoundingClientRect();
      return {
        hidden: errEl.hidden,
        text: errEl.textContent,
        distancePx: Math.abs(errRect.top - btnRect.bottom)
      };
    } finally {
      window.fetch = origFetch;
    }
  })()`);
  assert.equal(psuCheck.hidden, false);
  assert.equal(psuCheck.text, "Keithley 2401 SMU not found.");
  assert.ok(psuCheck.distancePx < 160, `Expected #li-error right near #li-workflow, got ${psuCheck.distancePx}px`);
  // Remove saved UI settings only for this test and restore them in finally.
  await evaluate(`(async () => {
    const r=await fetch("/api/lockin/save",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({view:{}})});
    if(!r.ok)throw new Error(await r.text());await r.arrayBuffer();
  })()`);
  await load();
  assert.equal(await evaluate('document.getElementById("li-overlay-auto").tagName'), "BUTTON");
  assert.match(await info("li-roi-status"), /No orange ROI.*No white ROI/);
  assert.deepEqual(await roi("visibility"), {x:0,y:0,w:256,h:192});
  const layout = await evaluate(`(() => {
    const a=document.getElementById("li-overlay").getBoundingClientRect();
    const p=document.getElementById("li-phase-overlay").getBoundingClientRect();
    const bar=document.getElementById("li-colormap-bar").getBoundingClientRect();
    const l=document.getElementById("li-overlay-low-transparent").parentElement;
    const h=document.getElementById("li-overlay-high-transparent").parentElement;
    return {sideBySide:p.left>a.right,aligned:Math.abs(a.top-p.top)<1,
      lowerLeft:l.getBoundingClientRect().right<=bar.left,upperRight:h.getBoundingClientRect().left>=bar.right,
      low:l.textContent.trim(),high:h.textContent.trim()};
  })()`);
  assert.deepEqual(layout,{sideBySide:true,aligned:true,lowerLeft:true,upperRight:true,
    low:"Lower Transparent",high:"Upper Transparent"});
  assert.equal(await info("li-overlay-low-value"), "0%");
  assert.equal(await info("li-overlay-high-value"), "100%");
  assert.match(await info("li-phase-overlay-high-value"), /^-?\d+ degrees$/);
  assert.match(await evaluate('document.getElementById("li-phase-overlay-low").getAttribute("aria-valuetext")'), /^-?\d+ degrees$/);
  assert.equal(await evaluate('document.getElementById("li-overlay-palette").value'), "inferno");
  assert.equal(await evaluate('document.getElementById("li-phase-overlay-palette").value'), "cyclic");
  const fullLimits = [await limits("li-"),await limits("li-phase-")];
  for (const prefix of ["li-","li-phase-"]) {
    assert.match(await info(prefix+"histogram-info"),/\d+ valid pixels in full image/);
    const histogramVisible = await evaluate(`(() => {
      const c=document.getElementById("${prefix}overlay-histogram");
      return [...c.getContext("2d").getImageData(0,0,c.width,c.height).data].some((v,i)=>i%4===3&&v>0);
    })()`);
    assert.equal(histogramVisible,true);
    assert.equal(await evaluate(`document.getElementById("${prefix}overlay-peek")`), null, "Redundant hold-to-peek button must be removed");
    const uiMeta = await evaluate(`(() => {
      const chk = document.getElementById("${prefix}overlay-enabled").closest("label.check");
      const bar = document.getElementById("${prefix}colormap-bar").getBoundingClientRect();
      const rst = document.getElementById("${prefix}overlay-range-reset");
      const aut = document.getElementById("${prefix}overlay-auto");
      const webp = document.getElementById("${prefix}overlay-save");
      const raw = document.getElementById("${prefix}save-f32");
      const rRect = rst.getBoundingClientRect();
      const aRect = aut.getBoundingClientRect();
      return {
        hasEyeSvg: !!chk?.querySelector("svg.control-icon"),
        resetIconOnly: rst.textContent.trim() === "" && !!rst.querySelector("svg"),
        autoIconOnly: aut.textContent.trim() === "" && !!aut.querySelector("svg"),
        inlineReset: Math.abs((rRect.top + rRect.height / 2) - (bar.top + bar.height / 2)) < 16,
        inlineAuto: Math.abs((aRect.top + aRect.height / 2) - (bar.top + bar.height / 2)) < 16,
        webpLabel: webp.textContent.trim(),
        rawLabel: raw.textContent.trim(),
      };
    })()`);
    assert.deepEqual(uiMeta, {
      hasEyeSvg: true,
      resetIconOnly: true,
      autoIconOnly: true,
      inlineReset: true,
      inlineAuto: true,
      webpLabel: "WebP",
      rawLabel: "Raw",
    });
    await set(prefix+"overlay-enabled",false,true);
    const background = await evaluate(`document.getElementById("${prefix}overlay").toDataURL()`);
    assert.equal(await evaluate(`document.getElementById("${prefix}overlay-enabled").closest("label.check").dataset.unchecked`), "true");
    await set(prefix+"overlay-enabled",true,true);
    const colored = await evaluate(`document.getElementById("${prefix}overlay").toDataURL()`);
    const coloredWebp = await evaluate(`document.getElementById("${prefix}overlay").toDataURL("image/webp", 1.0)`);
    assert.notEqual(colored,background);
    const exportedWebp = await evaluate(`(() => {
      const original=HTMLAnchorElement.prototype.click;let result;
      HTMLAnchorElement.prototype.click=function(){result=this.href;};
      try {document.getElementById("${prefix}overlay-save").click();return result;}
      finally {HTMLAnchorElement.prototype.click=original;}
    })()`);
    assert.equal(exportedWebp, coloredWebp);
  }
  // Verify renamed options, side-by-side scrollable evaluation row, and floating help-popover z-index.
  const uiExtras = await evaluate(`(async () => {
    const tr = document.getElementById("transport");
    const trLabel = document.querySelector('label[for="transport"]')?.textContent?.trim();
    const trOptions = [...tr.options].map(o => [o.value, o.textContent.trim()]);
    const saveOpt = document.querySelector('#li-save-mode option[value="daily"]')?.textContent?.trim();
    const evalIds = ["li-map-delta", "li-map-inphase", "li-map-quadrature", "li-map-noise", "li-map-snr", "li-map-drift"];
    const evalTops = evalIds.map(id => document.getElementById(id)?.getBoundingClientRect().top);
    const evalSameRow = evalTops.every(t => Number.isFinite(t) && Math.abs(t - evalTops[0]) < 2);
    const tip = document.querySelector(".heading details.help-tip") || document.querySelector("aside details.help-tip");
    tip.scrollIntoView({ block: "center" });
    tip.open = true;
    await new Promise(r => setTimeout(r, 20));
    const pop = tip.querySelector(".help-popover");
    const popStyle = getComputedStyle(pop);
    const popRect = pop.getBoundingClientRect();
    const withinViewport = popRect.left >= 0 && popRect.right <= window.innerWidth && popRect.top >= 0;
    const hitEl = document.elementFromPoint(popRect.left + Math.min(20, popRect.width / 2), popRect.top + Math.min(16, popRect.height / 2));
    const notOccluded = Boolean(hitEl && pop.contains(hitEl));
    tip.open = false;
    return {
      trLabel,
      trOptions,
      saveOpt,
      noDiagnosticSelect: document.getElementById("li-diagnostic") === null,
      evalSameRow,
      popPosition: popStyle.position,
      popZIndex: Number(popStyle.zIndex),
      withinViewport,
      notOccluded,
    };
  })()`);
  assert.equal(uiExtras.trLabel, "Image Quality");
  assert.deepEqual(uiExtras.trOptions.slice(0, 2), [
    ["browser", "Webcam (8bit lossy)"],
    ["native", "WASM (16bit lossless)"],
  ]);
  assert.equal(uiExtras.saveOpt, "Integrated Frames");
  assert.equal(uiExtras.noDiagnosticSelect, true);
  assert.equal(uiExtras.evalSameRow, true);
  assert.equal(uiExtras.popPosition, "fixed");
  assert.ok(uiExtras.popZIndex >= 2000);
  assert.equal(uiExtras.withinViewport, true);
  assert.equal(uiExtras.notOccluded, true, "help-popover must not be occluded behind camera canvases");
  console.log("PASS histograms, eye toggles, inline range icons, side-by-side evaluation row, and floating help popovers verified.");
  const rawRanges = await evaluate(`(async () => {
    const f=new Float32Array(await(await fetch("/api/lockin/maps")).arrayBuffer());
    return [2,3].map(plane=>{
      const v=f.subarray(plane*256*192,(plane+1)*256*192);let low=Infinity,high=-Infinity;
      for(let y=50;y<131;y++)for(let x=40;x<121;x++){
        const n=v[y*256+x];if(Number.isFinite(n)){low=Math.min(low,n);high=Math.max(high,n);}
      }return [low,high];
    });
  })()`);

  for (const kind of ["stretch","visibility"]) {
    await click(`li-add-${kind}`);
    for (const rotation of [0,90,180,270]) {
      await set("rotation",String(rotation));
      const canvas = rotation % 180 ? "li-phase-overlay" : "li-overlay";
      await evaluate(`document.getElementById("${canvas}").scrollIntoView({block:"center"})`);
      await drag(await point(canvas,30,40,rotation),await point(canvas,90,100,rotation),true);
      assert.deepEqual(await roi(kind),{x:30,y:40,w:61,h:61});
      await drag(await point(canvas,60,70,rotation),await point(canvas,70,80,rotation));
      assert.deepEqual(await roi(kind),{x:40,y:50,w:61,h:61});
      await drag(await point(canvas,100,110,rotation),await point(canvas,120,130,rotation));
      assert.deepEqual(await roi(kind),{x:40,y:50,w:81,h:81});
      for (const id of ["li-overlay-info","li-phase-overlay-info"]) {
        assert.match(await info(id),kind==="stretch"?/Stretch ROI \(40, 50\), 81 x 81/:/ROI \(40, 50\), 81 x 81/);
      }
    }
  }
  await set("rotation","0");
  for (const [i,prefix] of ["li-","li-phase-"].entries()) {
    const range = await limits(prefix);
    assert.ok(Math.abs(range[0]-rawRanges[i][0])<1e-6);
    assert.ok(Math.abs(range[1]-rawRanges[i][1])<1e-6);
  }
  console.log("PASS draw/move/resize either linked ROI on both canvases at all rotations; independent map-based stretch.");
  assert.match(await info("li-histogram-info"),/6561 valid pixels in orange ROI/);

  const roiBeforeHide = [await roi("stretch"),await roi("visibility")];
  const limitsBeforeHide = [await limits("li-"),await limits("li-phase-")];
  const borders = [await pixel("li-overlay",40,50),await pixel("li-phase-overlay",40,50)];
  const interiors = [await pixel("li-overlay",70,80),await pixel("li-phase-overlay",70,80)];
  await set("li-hide-roi",true,true);
  for (const [i,canvas] of ["li-overlay","li-phase-overlay"].entries()) {
    assert.notDeepEqual(await pixel(canvas,40,50),borders[i]);
    assert.deepEqual(await pixel(canvas,70,80),interiors[i]);
    assert.deepEqual(await limits(i ? "li-phase-" : "li-"),limitsBeforeHide[i]);
  }
  await evaluate('document.getElementById("li-overlay").scrollIntoView({block:"center"})');
  await drag(await point("li-overlay",70,80,0),await point("li-overlay",80,90,0));
  assert.deepEqual([await roi("stretch"),await roi("visibility")],roiBeforeHide);
  await set("li-hide-roi",false,true);
  for (const [i,canvas] of ["li-overlay","li-phase-overlay"].entries()) {
    assert.deepEqual(await pixel(canvas,40,50),borders[i]);
  }

  // Deleting white restores full visibility but keeps orange and its limits.
  await deleteOn("li-phase-overlay");
  assert.match(await info("li-roi-status"), /No white ROI/);
  assert.deepEqual(await roi("visibility"),{x:0,y:0,w:256,h:192});
  const canvas = "li-overlay";
  await set("li-overlay-enabled",false,true);
  const gray = await pixel(canvas,20,20), edgeGray = await pixel(canvas,0,0);
  await set("li-overlay-enabled",true,true);
  await set("li-overlay-low-transparent",false,true);
  await set("li-overlay-high-transparent",false,true);
  assert.notDeepEqual(await pixel(canvas,20,20),gray,"Outside orange ROI must stay colored.");
  assert.match(await info("li-phase-overlay-info"),/Stretch ROI/);
  await set("li-roi-edit","stretch");
  const retainedLimits = [await limits("li-"),await limits("li-phase-")];
  await deleteOn("li-overlay");
  assert.match(await info("li-roi-status"), /No orange ROI.*No white ROI/);
  for (const [i,prefix] of ["li-","li-phase-"].entries()) {
    assert.deepEqual(await limits(prefix),retainedLimits[i]);
    await click(prefix+"overlay-range-reset");
    assert.deepEqual(await limits(prefix),fullLimits[i]);
  }
  const phaseBeforeAuto = await limits("li-phase-");
  await click("li-overlay-auto");
  assert.deepEqual(await limits("li-phase-"),phaseBeforeAuto);
  assert.ok((await limits("li-"))[1]<fullLimits[0][1]);
  assert.equal(await evaluate('document.getElementById("li-overlay-low-transparent").checked'),true);
  assert.equal(await evaluate('document.getElementById("li-overlay-high-transparent").checked'),false);
  await click("li-phase-overlay-auto");
  assert.equal(await evaluate('document.getElementById("li-phase-overlay-low-transparent").checked'),true);
  assert.equal(await evaluate('document.getElementById("li-phase-overlay-high-transparent").checked'),true);
  const autoPhaseLimits = await limits("li-phase-");
  assert.ok(autoPhaseLimits[0]<=18 && autoPhaseLimits[1]>=59,
    "Signal-aware Auto must include the saved recording's coherent 18..59 degree track, not the background peak.");
  assert.equal(autoPhaseLimits[1]-autoPhaseLimits[0],50);
  await click("li-phase-overlay-auto");
  assert.deepEqual(await limits("li-phase-"),autoPhaseLimits,"Repeated Auto should preserve the same unwrapped band.");
  assert.match(await info("li-phase-histogram-info"),/linear histogram/);
  await set("li-overlay-enabled",false,true);
  assert.deepEqual(await pixel(canvas,0,0),edgeGray,"No ROI borders when absent.");
  await set("li-overlay-enabled",true,true);

  // A numeric field's Delete edits text, not either ROI.
  await click("li-add-stretch");
  await evaluate('document.getElementById("li-stretch-x").focus()');
  await send("Input.dispatchKeyEvent",{type:"keyDown",key:"Delete",code:"Delete",windowsVirtualKeyCode:46});
  await send("Input.dispatchKeyEvent",{type:"keyUp",key:"Delete",code:"Delete",windowsVirtualKeyCode:46});
  assert.match(await info("li-roi-status"),/Orange ROI controls/);
  await setRoi("stretch",{x:40,y:50,w:81,h:81});
  // Changing one panel must not change the other's settings or colors.
  const phaseBefore = await pixel("li-phase-overlay",70,80);
  await set("li-overlay-palette","cyclic");
  await set("li-overlay-opacity","42");
  await set("li-overlay-smoothing","5");
  assert.deepEqual(await pixel("li-phase-overlay",70,80),phaseBefore);
  assert.equal(await evaluate('document.getElementById("li-phase-overlay-smoothing").value'),"1");
  await set("li-phase-overlay-smoothing","3");
  await set("li-phase-overlay-palette","inferno");
  assert.equal(await evaluate('document.getElementById("li-overlay-palette").value'),"cyclic");
  await set("li-overlay-smoothing","7");
  assert.match(await info("li-overlay-smoothing-value"),/7 x 7/);
  assert.equal(await evaluate('document.getElementById("li-overlay-smoothing").type'),"range");
  assert.equal(await evaluate('document.getElementById("li-phase-overlay-smoothing").value'),"3");
  const phaseRange = await limits("li-phase-");
  // Drag actual amplitude slider thumbs, then reset with ROI move and Del.
  await evaluate('document.getElementById("li-colormap-bar").scrollIntoView({block:"center"})');
  const bar = await evaluate(`(() => {
    const l=document.getElementById("li-overlay-low"),h=document.getElementById("li-overlay-high"),r=l.getBoundingClientRect();
    return {x:r.left,y:r.top+r.height/2,width:r.width,min:Number(l.min),max:Number(l.max),low:Number(l.value),high:Number(h.value)};
  })()`);
  const thumb = value => ({x:bar.x+8+(bar.width-16)*(value-bar.min)/(bar.max-bar.min),y:bar.y});
  await drag(thumb(bar.low),thumb(bar.low+(bar.high-bar.low)*.2));
  assert.ok((await limits("li-"))[0]>bar.low);
  const displayedPercent = Number((await info("li-overlay-low-value")).replace("%",""));
  assert.ok(Math.abs(displayedPercent-100*((await limits("li-"))[0]-bar.min)/(bar.max-bar.min))<=.5);
  await drag(thumb(bar.high),thumb(bar.high-(bar.high-bar.low)*.2));
  assert.ok((await limits("li-"))[1]<bar.high);
  assert.deepEqual(await limits("li-phase-"),phaseRange);
  await setRoi("stretch",{x:50,y:60,w:40,h:30});
  assert.doesNotMatch(await info("li-overlay-info"), /manual limits/);
  assert.doesNotMatch(await info("li-phase-overlay-info"), /manual limits/);
  await deleteOn("li-phase-overlay");
  assert.match(await info("li-overlay-info"), /Full-image stretch/);
  assert.match(await info("li-phase-overlay-info"), /Full-image stretch/);
  console.log("PASS Del retains limits, Reset recalculates them, Auto estimates independent limits and transparency.");

  // Persist presence, linked geometry, per-panel manual limits and display controls.
  await click("li-add-stretch");
  await setRoi("stretch",{x:40,y:50,w:81,h:81});
  await click("li-add-visibility");
  await setRoi("visibility",{x:20,y:30,w:100,h:90});
  for (const prefix of ["li-","li-phase-"]) {
    const [lo,hi] = await limits(prefix);
    await set(prefix+"overlay-low",String(lo+(hi-lo)*.1));
    await set(prefix+"overlay-high",String(lo+(hi-lo)*.9));
  }
  await set("li-phase-overlay-low-transparent",false,true);
  await set("li-phase-overlay-high-transparent",true,true);
  await set("li-phase-overlay-opacity","83");
  const snapshot = () => evaluate(`Object.fromEntries([
    "li-overlay-low","li-overlay-high","li-overlay-opacity","li-overlay-palette","li-overlay-smoothing",
    "li-phase-overlay-low","li-phase-overlay-high","li-phase-overlay-opacity","li-phase-overlay-palette","li-phase-overlay-smoothing",
    "li-roi-x","li-roi-y","li-roi-w","li-roi-h","li-stretch-x","li-stretch-y","li-stretch-w","li-stretch-h"
  ].map(id=>[id,document.getElementById(id).value]))`);
  const expected = await snapshot();
  await set("li-hide-roi",true,true);
  await click("li-measurement-save");
  await waitFor('!document.getElementById("li-measurement-save").disabled && document.getElementById("li-saved-status").textContent.startsWith("Saved full measurement")');
  await reloadSaved();
  assert.deepEqual(await snapshot(),expected);
  assert.equal(await evaluate('document.getElementById("li-hide-roi").checked'),true);
  assert.match(await info("li-overlay-smoothing-value"),/7 x 7/);
  await set("li-hide-roi",false,true);
  assert.match(await info("li-roi-status"),/Orange ROI controls.*White ROI masks/);
  assert.match(await info("li-overlay-info"),/manual limits/);
  assert.match(await info("li-phase-overlay-info"),/manual limits/);
  await deleteOn("li-phase-overlay"); // Selected white restored from save.
  await set("li-roi-edit","stretch");
  await deleteOn("li-overlay");
  await click("li-measurement-save");
  await waitFor('!document.getElementById("li-measurement-save").disabled && document.getElementById("li-saved-status").textContent.startsWith("Saved full measurement")');
  await reloadSaved();
  assert.match(await info("li-roi-status"),/No orange ROI.*No white ROI/);
  assert.match(await info("li-overlay-info"),/manual limits/);
  assert.match(await info("li-phase-overlay-info"),/manual limits/);
  assert.deepEqual(await snapshot(),{...expected,
    "li-roi-x":"0","li-roi-y":"0","li-roi-w":"256","li-roi-h":"192",
    "li-stretch-x":"0","li-stretch-y":"0","li-stretch-w":"256","li-stretch-h":"192"});

  // Both panels receive the same live background, independent of overlay display.
  for (const prefix of ["li-","li-phase-"]) {
    await set(prefix+"overlay-enabled",false,true);
    await set(prefix+"overlay-background","live");
  }
  await evaluate('window.dispatchEvent(new CustomEvent("thermal-frame",{detail:Float32Array.from({length:256*192},(_,i)=>i%256)}))');
  assert.deepEqual(await pixel("li-overlay",70,80),await pixel("li-phase-overlay",70,80));
  assert.match(await info("li-phase-overlay-info"),/Camera preview frame received/);
  assert.equal(await evaluate('document.getElementById("li-start").disabled'),true);
  assert.deepEqual(exceptions,[]);
  console.log("PASS both-panel settings and optional ROI presence/absence survive saved evaluation reload; linked live backgrounds.");

  const conversion = await evaluate(`(async () => {
    const original=window.fetch;
    const low=document.getElementById("li-overlay-low"),high=document.getElementById("li-overlay-high");
    const before=[Number(low.min),Number(high.max)];
    window.fetch=async(...args)=>{
      const r=await original(...args);
      if(String(args[0])==="/api/lockin/heartbeat"){
        const s=await r.json();s.kelvinPerADC=.2;
        return new Response(JSON.stringify(s),{status:r.status,headers:r.headers});
      }return r;
    };
    await new Promise(r=>setTimeout(r,2300));
    document.getElementById("li-overlay-smoothing").dispatchEvent(new Event("input"));
    const result={before,after:[Number(low.min),Number(high.max)],
      units:document.getElementById("li-overlay-high-value").textContent,
      phase:document.getElementById("li-phase-overlay-high-value").textContent};
    window.fetch=original;
    return result;
  })()`);
  assert.match(conversion.units,/K \(reference estimate\)/);
  assert.match(conversion.phase,/degrees/);
  for (let i=0;i<2;i++) assert.ok(Math.abs(conversion.before[i]*.2-conversion.after[i])<1e-6);
  await click("li-add-stretch");
  await evaluate('document.getElementById("li-add-stretch").focus()');
  await send("Input.dispatchKeyEvent",{type:"keyDown",key:"Delete",code:"Delete",windowsVirtualKeyCode:46});
  await send("Input.dispatchKeyEvent",{type:"keyUp",key:"Delete",code:"Delete",windowsVirtualKeyCode:46});
  assert.match(await info("li-roi-status"),/No orange ROI/);
  await click("li-add-visibility");
  await click("li-add-stretch");
  const keptVisibility = await roi("visibility");
  await click("li-add-visibility");
  await click("li-delete-stretch");
  assert.deepEqual(await roi("visibility"), keptVisibility);
  assert.equal(await evaluate('document.getElementById("li-roi-edit").value'), "visibility");
  assert.equal(await evaluate('document.getElementById("li-delete-stretch").disabled'), true);
  assert.equal(await evaluate('document.getElementById("li-delete-visibility").disabled'), false);
  await click("li-delete-visibility");
  assert.match(await info("li-roi-status"),/No orange ROI.*No white ROI/);
  for (const width of [1100,1440,600]) {
    await send("Emulation.setDeviceMetricsOverride",{width,height:1000,deviceScaleFactor:1,mobile:false});
    const responsive = await evaluate(`(() => {
      const a=document.getElementById("li-amplitude-panel").getBoundingClientRect(),p=document.getElementById("li-phase-panel").getBoundingClientRect();
      const ac=document.getElementById("li-overlay").getBoundingClientRect(),pc=document.getElementById("li-phase-overlay").getBoundingClientRect();
      const toolbar=document.querySelector(".li-overlay-panel .overlay-roi-toolbar").getBoundingClientRect();
      return {stacked:p.top>=a.bottom,aligned:Math.abs(ac.top-pc.top)<1,overflow:document.documentElement.scrollWidth>innerWidth,
        toolbarAbove:toolbar.bottom<=ac.top && ac.top-toolbar.bottom<60,
        toolbarWidth:toolbar.width, imageWidth:ac.width};
    })()`);
    assert.equal(responsive.stacked,width<1000);
    if (width>=1000) assert.equal(responsive.aligned,true);
    assert.equal(responsive.overflow,false);
    assert.equal(responsive.toolbarAbove,true);
    assert.ok(responsive.toolbarWidth>=responsive.imageWidth, "Shared toolbar must span the images, not an implicit narrow grid column.");
  }
  // Migrate an old single-phase evaluation into the phase panel, not amplitude.
  await evaluate(`(async () => {
    const r=await fetch("/api/lockin/save",{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({view:{"li-overlay-map":"phase","li-overlay-palette":"inferno","li-overlay-opacity":"23",
        "li-overlay-low":"-100","li-overlay-high":"100","li-overlay-auto":false,
        "li-roi-x":"20","li-roi-y":"30","li-roi-w":"80","li-roi-h":"70"}})});
    if(!r.ok)throw new Error(await r.text());await r.arrayBuffer();
  })()`);
  await reloadSaved();
  assert.equal(await evaluate('document.getElementById("li-phase-overlay-opacity").value'),"23");
  assert.deepEqual(await limits("li-phase-"),[-100,100]);
  assert.equal(await evaluate('document.getElementById("li-overlay-opacity").value'),"70");
  assert.match(await info("li-roi-status"),/No orange ROI.*White ROI masks/);
  console.log("PASS responsive dual-overlay layout.");
  const cameraSwitch = await evaluate(`(async () => {
    const {ensureLosslessCamera}=await import("/app.js");
    const original=window.fetch, calls=[];
    const config=await(await original("/api/status")).json();
    let started=false, failStart=false;
    window.fetch=async(url,options={})=>{
      const path=String(url);
      if(path==="/api/status")return Response.json({...config,nativeRunning:started});
      if(path==="/api/stop"){calls.push("stop");started=false;return Response.json({});}
      if(path==="/api/native/start"){
        calls.push("start");
        if(failStart)return Response.json({error:"Test camera unavailable"},{status:503});
        started=true;return Response.json({});
      }
      if(path.startsWith("/api/frame?"))return new Promise((resolve,reject)=>{
        options.signal.addEventListener("abort",()=>reject(new DOMException("Aborted","AbortError")),{once:true});
      });
      if(path==="/api/lockin/cold"){calls.push("cold");return Response.json(window.lockinDiagnostics);}
      return original(url,options);
    };
    const stop=async()=>{document.getElementById("stop").click();await new Promise(r=>setTimeout(r,50));};
    try{
      document.getElementById("transport").value="browser";
      await ensureLosslessCamera();
      const transport=document.getElementById("transport").value;
      await ensureLosslessCamera();
      const starts=calls.filter(v=>v==="start").length;
      document.getElementById("li-cold").disabled=false;
      document.getElementById("li-cold").click();
      await new Promise(r=>setTimeout(r,150));
      const coldRequested=calls.includes("cold");
      await stop();failStart=true;
      let error;
      try{await ensureLosslessCamera();}catch(e){error=e.message;}
      document.getElementById("li-cold").disabled=false;
      const coldBefore=calls.filter(v=>v==="cold").length;
      document.getElementById("li-cold").click();
      await new Promise(r=>setTimeout(r,600));
      return {transport,starts,coldRequested,error,
        coldAfterFailure:calls.filter(v=>v==="cold").length-coldBefore,
        uiError:document.getElementById("li-error").textContent};
    }finally{await stop();window.fetch=original;}
  })()`);
  assert.equal(cameraSwitch.transport,"native");
  assert.equal(cameraSwitch.starts,1,"An already-running lossless camera must not restart.");
  assert.equal(cameraSwitch.coldRequested,true);
  assert.equal(cameraSwitch.error,"Test camera unavailable");
  assert.equal(cameraSwitch.coldAfterFailure,0,"Do not acquire after camera startup failure.");
  assert.equal(cameraSwitch.uiError,"Test camera unavailable");
  console.log("PASS automatic lossless transport connection, reuse and explicit startup-failure propagation (mock camera; no SMU operation).");
  const electricalUi = await evaluate(`(async () => {
    const original=window.fetch;
    const baseline=await(await original("/api/lockin/status")).json();
    let payload=null;
    const result={voltage:.04,current:.1,powerMilliwatts:4,resistanceOhms:.4,
      targetVoltage:2,currentLimit:.1,compliance:true,samples:3,timestamp:"Test only",
      resistanceNote:"Operating-point V/I, two-wire; not a fitted resistance."};
    window.fetch=async(url,options={})=>{
      if(String(url)==="/api/lockin/electrical"){
        payload=JSON.parse(options.body);
        return Response.json({...baseline,connected:true,electrical:result});
      }
      if(String(url)==="/api/lockin/heartbeat")return Response.json({...baseline,connected:true,electrical:result});
      return original(url,options);
    };
    try{
      document.getElementById("li-electrical").disabled=false;
      document.getElementById("li-voltage").value="-0.001";
      document.getElementById("li-current").value="1000";
      document.getElementById("li-electrical").click();
      await new Promise(r=>setTimeout(r,150));
      const text=document.getElementById("li-electrical-result").textContent;
      const voltage=document.getElementById("li-voltage"),current=document.getElementById("li-current");
      return {payload,text,voltageMin:voltage.min,voltageMax:voltage.max,currentMax:current.max,
        power:document.getElementById("li-electrical-power").textContent,
        resistance:document.getElementById("li-electrical-resistance").textContent,
        complianceVisible:!document.getElementById("li-electrical-compliance").hidden,
        detailsOpen:document.getElementById("li-electrical-details").open};
    }finally{window.fetch=original;}
  })()`);
  assert.equal(electricalUi.voltageMin,"-20");
  assert.equal(electricalUi.voltageMax,"20");
  assert.equal(electricalUi.currentMax,"1000");
  assert.equal(electricalUi.payload.voltage,-.001);
  assert.equal(electricalUi.payload.current,1);
  assert.equal(electricalUi.power,"4");
  assert.equal(electricalUi.resistance,"0.4");
  assert.equal(electricalUi.complianceVisible,true);
  assert.equal(electricalUi.detailsOpen,false);
  console.log("PASS electrical button sends expanded source settings and displays measured power, V/I and compliance (mock SMU).");
  const guidedUi = await evaluate(`(async () => {
    const original=window.fetch, baseline=window.lockinDiagnostics;
    const calls=[],points=Array.from({length:21},(_,i)=>({setVoltage:i/10,voltage:i/20,current:i/200,
      powerMilliwatts:i*i/4,compliance:i>15,timestamp:"2026-10-23T10:00:00Z"}));
    let phase="idle",payload,continued,decision="decision-for-this-run";
    const snapshot=()=>({...baseline,workflow:true,state:phase,stage:phase==="awaiting-current"?"No resolved current: decision required":"Integrate",
      output:"off",continueToken:phase==="awaiting-current"?decision:null,electricalTrace:points,
      electrical:{...baseline.electrical,currentResolved:false,trace:points},samples:0});
    window.fetch=async(url,options={})=>{
      const path=String(url);
      if(path==="/api/status")return Response.json({nativeRunning:false,calibrating:false});
      if(path==="/api/lockin/workflow"){calls.push("workflow");payload=JSON.parse(options.body);phase="awaiting-current";return Response.json(snapshot());}
      if(path==="/api/lockin/continue"){calls.push("continue");continued=JSON.parse(options.body);phase="starting";return Response.json(snapshot());}
      if(path==="/api/lockin/cancel"){calls.push("cancel");phase="cancelled";return Response.json(snapshot());}
      if(path==="/api/lockin/heartbeat")return Response.json(snapshot());
      return original(url,options);
    };
    try{
      const mode=document.getElementById("li-check-mode");
      mode.value="curve";mode.dispatchEvent(new Event("change"));
      document.getElementById("li-workflow").disabled=false;
      document.getElementById("li-workflow").click();
      await new Promise(r=>setTimeout(r,250));
      const paused=!document.getElementById("li-no-current").hidden;
      const blocked=document.getElementById("li-connect").disabled && document.getElementById("li-check-mode").disabled;
      const svg=document.querySelector("#li-electrical-plot svg");
      const pointsShown=svg.querySelectorAll("circle").length;
      const before=svg.querySelector("polyline").getAttribute("points");
      svg.dispatchEvent(new KeyboardEvent("keydown",{key:"+",bubbles:true}));
      const zoomed=svg.querySelector("polyline").getAttribute("points")!==before;
      const rect=svg.getBoundingClientRect();
      svg.dispatchEvent(new PointerEvent("pointermove",{clientX:rect.left+rect.width/2,clientY:rect.top+rect.height/2,bubbles:true}));
      const hover=document.querySelector('#li-electrical-plot [role="status"]').textContent;
      svg.dispatchEvent(new KeyboardEvent("keydown",{key:"r",bubbles:true}));
      const reset=svg.querySelector("polyline").getAttribute("points")===before;
      document.getElementById("li-continue").click();
      await new Promise(r=>setTimeout(r,250));
      const hiddenAfterContinue=document.getElementById("li-no-current").hidden;
      document.getElementById("li-cancel").click();
      await new Promise(r=>setTimeout(r,250));
      return {payload,continued,paused,blocked,pointsShown,zoomed,hover,reset,hiddenAfterContinue,calls,
        invalid:[...svg.querySelectorAll("*")].some(e=>[...e.attributes].some(a=>/NaN|Infinity/.test(a.value)))};
    }finally{window.fetch=original;document.getElementById("li-check-mode").value="spot";}
  })()`);
  assert.equal(guidedUi.payload.checkMode,"curve");
  assert.equal(guidedUi.paused,true);
  assert.equal(guidedUi.blocked,true);
  assert.equal(guidedUi.pointsShown,21);
  assert.equal(guidedUi.zoomed,true);
  assert.equal(guidedUi.reset,true);
  assert.match(guidedUi.hover,/V.*A/);
  assert.deepEqual(guidedUi.continued,{token:"decision-for-this-run"});
  assert.equal(guidedUi.hiddenAfterContinue,true);
  assert.deepEqual(guidedUi.calls,["workflow","continue","cancel"]);
  assert.equal(guidedUi.invalid,false);
  console.log("PASS combined workflow mode, no-current decision, exclusive controls and interactive measured I-V plot (mock hardware).");
  const completion = await evaluate(`(async () => {
    const original=window.fetch, baseline=window.lockinDiagnostics;
    let phase="running",stops=0;
    window.fetch=async(url,options)=>{
      if(String(url)==="/api/lockin/heartbeat")return Response.json({...baseline,state:phase,
        stopRequested:true,settings:{...baseline.settings,stopCamera:true},runDirectory:baseline.runDirectory});
      if(String(url)==="/api/stop"){stops++;return Response.json({});}
      return original(url,options);
    };
    try{
      await new Promise(r=>setTimeout(r,2200));
      const running=document.getElementById("li-finish").textContent;
      phase="postcalibration";
      await new Promise(r=>setTimeout(r,2200));
      const post=document.getElementById("li-finish").textContent,stopsDuringPost=stops;
      phase="complete";
      await new Promise(r=>setTimeout(r,2200));
      return {running,post,stopsDuringPost,stops,finished:document.getElementById("li-finish").textContent,
        status:document.getElementById("status").textContent};
    }finally{window.fetch=original;}
  })()`);
  assert.equal(completion.running,"Stopping at cycle boundary...");
  assert.equal(completion.post,"Stopped; shutter check...");
  assert.equal(completion.stopsDuringPost,0);
  assert.equal(completion.stops,1);
  assert.equal(completion.finished,"Stopped");
  console.log("PASS cycle-boundary completion label and camera shutdown only after post-run calibration.");
  const guideLinks=await evaluate('[...document.querySelectorAll("a.guide-link")].map(a=>a.getAttribute("href"))');
  assert.ok(guideLinks.includes("info.html") && guideLinks.includes("dps150.html"));
  await send("Page.navigate",{url:`${base}/info.html`});
  await waitFor('document.querySelectorAll(".chart svg").length===6 && document.querySelectorAll("#led-iv-table tbody tr").length===21 && document.querySelectorAll("#led-profile-table tbody tr").length===2');
  await waitFor(`document.querySelector(".brand-version").textContent === ${JSON.stringify(`v${release.version}`)}`);
  assert.match(await evaluate('document.title'), /^Firefly/);
  await evaluate('document.querySelector(".brand-icon").decode()');
  const guide=await evaluate(`(() => ({
    charts:document.querySelectorAll('svg[role="img"][aria-labelledby]').length,
    ivRows:document.querySelectorAll("#led-iv-table tbody tr").length,
    profileRows:document.querySelectorAll("#led-profile-table tbody tr").length,
    equations:document.querySelectorAll(".equation").length,
    brokenAnchors:[...document.querySelectorAll('a[href^="#"]')].filter(a=>!document.querySelector(a.getAttribute("href"))).length,
    externalResources:performance.getEntriesByType("resource").filter(r=>new URL(r.name).origin!==location.origin).length,
    hardwareRequests:performance.getEntriesByType("resource").filter(r=>new URL(r.name).pathname.startsWith("/api/")).length,
    ballStudyPresent:Boolean(document.getElementById("ball-study")),
    invalidCoordinates:[...document.querySelectorAll("svg *")].some(e=>[...e.attributes].some(a=>/NaN|Infinity/.test(a.value))),
    text:document.body.textContent
  }))()`);
  assert.equal(guide.charts,6);
  assert.equal(guide.ballStudyPresent,false,"Removed High resistive ball case study must not appear in docs.");
  assert.equal(guide.text.includes("Case Study (High resistive ball)"),false);
  assert.equal(guide.text.includes("Packaged ASIC"),false);
  assert.equal(/\bpython\b/i.test(guide.text),false);
  assert.equal(guide.ivRows,21);
  assert.equal(guide.profileRows,2);
  assert.ok(guide.equations>=10);
  assert.equal(guide.brokenAnchors,0);
  assert.equal(guide.externalResources,0,"The guide must not depend on external graph/formula services.");
  assert.equal(guide.hardwareRequests,0,"Reading documentation must not access the bench.");
  assert.equal(guide.invalidCoordinates,false);
  await waitFor('document.querySelectorAll("#case-study-gallery img").length===4');
  await evaluate('document.querySelectorAll("#case-study-gallery img").forEach(i=>{i.loading="eager"}),true');
  await waitFor('[...document.querySelectorAll("#case-study-gallery img")].every(i=>i.complete)');
  const caseStudy=await evaluate(`(() => ({
    title:document.querySelector("#case-study h2").textContent,
    images:[...document.querySelectorAll("#case-study-gallery img")].map(i=>[i.naturalWidth,i.naturalHeight]),
    captions:[...document.querySelectorAll("#case-study-gallery figcaption")].map(c=>c.textContent),
    apiRequests:performance.getEntriesByType("resource").filter(r=>new URL(r.name).pathname.startsWith("/api/")).length
  }))()`);
  assert.equal(caseStudy.title,"Case Study: Yellow LED with series resistor");
  assert.equal(caseStudy.images.length,4);
  assert.ok(caseStudy.images.every(([w,h])=>w===512&&h===192),"Case-study images must load.");
  for(const label of ["3.0 V / 40.75 mW ON","3.0 V Scene & Phase","2.0 V Knee (matched scale)","2.0 V Knee (stretched 8x)"])
    assert.ok(caseStudy.captions.some(c=>c.includes(label)),`Missing case-study label: ${label}`);
  assert.equal(caseStudy.apiRequests,0);
  await waitFor('document.querySelectorAll("#case-study .chart svg").length===4');
  const analysis=await evaluate(`(() => ({
    tables:[...document.querySelectorAll("#case-study table")].map(t=>t.tBodies[0].rows.length),
    invalid:[...document.querySelectorAll("#case-study svg *")].some(e=>[...e.attributes].some(a=>/NaN|Infinity/.test(a.value))),
    text:document.querySelector("#case-study").textContent,
    apiRequests:performance.getEntriesByType("resource").filter(r=>new URL(r.name).pathname.startsWith("/api/")).length
  }))()`);
  assert.deepEqual(analysis.tables,[2,21],"LED case-study tables must be populated.");
  assert.equal(analysis.invalid,false);
  assert.equal(analysis.apiRequests,0);
  for(const phrase of ["11.53","130.06","40.75","13.83"])
    assert.ok(analysis.text.includes(phrase),`Missing LED analysis statement: ${phrase}`);
  for(const phrase of ["Yellow LED with series resistor","40.75 mW","Illustration, not measured"])
    assert.ok(guide.text.includes(phrase),`Missing engineering evidence: ${phrase}`);
  for(const width of [390,1280]){
    await send("Emulation.setDeviceMetricsOverride",{width,height:900,deviceScaleFactor:1,mobile:false});
    assert.equal(await evaluate("document.documentElement.scrollWidth<=innerWidth"),true,`Guide overflows at ${width}px.`);
  }
  assert.equal(exceptions.length,0,exceptions.join("\\n"));
  console.log("PASS engineering guide: measured graphs, exact tables, formulas, responsive layout, accessible SVGs and no hardware/network dependencies.");
} finally {
  if (originalEvaluation) {
    const response = await fetch(`${base}/api/lockin/save`,{method:"POST",
      headers:{"Content-Type":"application/json"},body:JSON.stringify(originalEvaluation)});
    assert.ok(response.ok,"Could not restore original saved evaluation.");
    await response.arrayBuffer();
  }
  if (send && socket?.readyState === WebSocket.OPEN) {
    await send("Browser.close");
    socket.close();
  } else if (child.exitCode === null) child.kill();
  await delay(700);
  await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:300});
}
