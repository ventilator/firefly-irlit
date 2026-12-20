// Offline Chrome report checks; no camera or source connection.
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {pathToFileURL} from "node:url";

const report = process.argv[2];
assert.ok(report, "Usage: node tests\\report-browser.mjs <report.html> [screenshot.png]");
const profile = await mkdtemp(path.join(tmpdir(), "irlit-report-"));
const child = spawn(process.env.CHROME_PATH || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  ["--headless=new", "--remote-debugging-port=0", "--no-first-run", `--user-data-dir=${profile}`,
    pathToFileURL(path.resolve(report)).href], {stdio: "ignore"});
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let socket;
try {
  let port;
  for (let i = 0; i < 150 && !port; i++) {
    try {
      port = Number((await readFile(path.join(profile, "DevToolsActivePort"), "utf8")).split("\n")[0]);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      await delay(100);
    }
  }
  assert.ok(port, "Chrome did not start");
  const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  socket = new WebSocket(pages.find(p => p.type === "page").webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, {once: true});
    socket.addEventListener("error", reject, {once: true});
  });
  let id = 0;
  const pending = new Map();
  socket.addEventListener("message", ({data}) => {
    const message = JSON.parse(data);
    pending.get(message.id)?.(message);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const current = ++id;
    const timeout = setTimeout(() => reject(new Error(`${method} timed out`)), 15000);
    pending.set(current, message => {
      clearTimeout(timeout);
      pending.delete(current);
      if (message.error) reject(new Error(JSON.stringify(message.error)));
      else resolve(message.result);
    });
    socket.send(JSON.stringify({id: current, method, params}));
  });
  const evaluate = async expression => {
    const result = await send("Runtime.evaluate", {expression, returnByValue: true, awaitPromise: true});
    assert.equal(result.exceptionDetails, undefined);
    return result.result.value;
  };
  let ready = false;
  for (let i = 0; i < 150 && !ready; i++) {
    ready = await evaluate('document.readyState==="complete" && !!document.querySelector(".results")');
    if (!ready) await delay(100);
  }
  assert.ok(ready, "Report did not finish loading");
  await evaluate("Promise.all([...document.images].map(i=>i.decode()))");
  const layout = await evaluate(`({
    images:document.images.length,
    loaded:[...document.images].every(i=>i.complete&&i.naturalWidth>0),
    imagesEnd:document.querySelector(".grid").getBoundingClientRect().bottom,
    resultsTop:document.querySelector(".results").getBoundingClientRect().top
  })`);
  assert.equal(layout.images, 4);
  assert.ok(layout.loaded);
  assert.ok(layout.imagesEnd <= layout.resultsTop);
  await send("Emulation.setEmulatedMedia", {media: "print"});
  assert.equal(await evaluate('getComputedStyle(document.querySelector(".results")).breakBefore'), "page");
  assert.equal((await evaluate('getComputedStyle(document.querySelector(".grid")).gridTemplateColumns')).split(" ").length, 2);
  await send("Emulation.setEmulatedMedia", {media: "screen"});
  if (process.argv[3]) {
    const screenshot = await send("Page.captureScreenshot", {captureBeyondViewport: true});
    await writeFile(process.argv[3], Buffer.from(screenshot.data, "base64"));
  }
  console.log("PASS report: four decoded images before results, print page break and two-column image grid.");
  await send("Browser.close");
} finally {
  socket?.close();
  if (child.exitCode === null) await Promise.race([new Promise(r => child.once("exit", r)), delay(3000)]);
  if (child.exitCode === null) child.kill();
  await rm(profile, {recursive: true, force: true, maxRetries: 10, retryDelay: 200});
}
