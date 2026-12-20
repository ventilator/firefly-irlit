import { backendStatus } from "./backend.js";

const KEY = "firefly.mode";
const $ = id => document.getElementById(id);

export function normalizeMode(value) { return value === "advanced" ? "advanced" : "easy"; }

function storedMode() {
  try { return normalizeMode(localStorage.getItem(KEY)); }
  catch (error) { console.warn("Cannot restore interface mode", error); return "easy"; }
}

function apply(mode) {
  document.body.dataset.mode = mode;
  for (const name of ["easy", "advanced"]) {
    $(`mode-${name}`).setAttribute("aria-selected", String(mode === name));
    $(`mode-${name}`).tabIndex = mode === name ? 0 : -1;
  }
  window.dispatchEvent(new CustomEvent("firefly-mode", {detail: mode}));
}

function choose(mode) {
  if ($(`mode-${mode}`).disabled) return;
  try { localStorage.setItem(KEY, mode); } catch (error) { console.warn("Cannot save interface mode", error); }
  apply(mode);
}

for (const name of ["easy", "advanced"]) $(`mode-${name}`).addEventListener("click", () => choose(name));
$("mode-tabs").addEventListener("keydown", event => {
  if (!["ArrowLeft", "ArrowRight"].includes(event.key)) return;
  const next = document.body.dataset.mode === "easy" ? "advanced" : "easy";
  if ($(`mode-${next}`).disabled) return;
  choose(next);
  $(`mode-${next}`).focus();
  event.preventDefault();
});
apply(storedMode());
// Never hide the STOP controls of a running lock-in measurement.
window.addEventListener("lockin-active", (event) => {
  $("mode-easy").disabled = !!event.detail;
  $("mode-easy").title = event.detail ? "Finish or stop the lock-in measurement first." : "";
});

let lockinModulePromise = null;
function ensureLockinUi() {
  if (!lockinModulePromise) {
    lockinModulePromise = import("./lockin-ui.js");
  }
  return lockinModulePromise;
}

let preDemoMode = null;
let demoToggleBusy = false;
$("demo-toggle")?.addEventListener("click", async () => {
  if (demoToggleBusy) return;
  demoToggleBusy = true;
  $("demo-toggle").disabled = true;
  let versionMismatch = false;
  try {
    const st = await backendStatus;
    const backendOk = !!st?.compatible;
    versionMismatch = !!st?.available && !st.compatible;
    document.body.dataset.backend = backendOk ? "present" : "absent";
    window.fireflyBackend = backendOk;
    if (versionMismatch) return;
    const enabling = document.body.dataset.demo !== "true";
    if (enabling) {
      preDemoMode = document.body.dataset.mode || "easy";
      if (!$(`mode-advanced`).disabled && document.body.dataset.mode !== "advanced") {
        apply("advanced");
      }
      const mod = await ensureLockinUi();
      await mod.setDemoMode(true);
    } else {
      const mod = await ensureLockinUi();
      await mod.setDemoMode(false);
      if (preDemoMode && !$(`mode-${preDemoMode}`).disabled) {
        apply(preDemoMode);
      }
      preDemoMode = null;
    }
  } catch (error) {
    console.error("Demo Mode toggle error:", error);
    const errEl = document.getElementById("li-error");
    if (errEl) {
      errEl.textContent = `Demo Mode error: ${error.message}`;
      errEl.hidden = false;
    }
  } finally {
    demoToggleBusy = false;
    if (!versionMismatch) $("demo-toggle").disabled = false;
  }
});

const status = await backendStatus;
const backend = !!status?.compatible;
const mismatch = !!status?.available && !status.compatible;
document.body.dataset.backend = backend ? "present" : "absent";
window.fireflyBackend = backend;

if (backend) {
  $("backend-note").hidden = true;
  await ensureLockinUi();
} else if (mismatch) {
  $("mode-advanced").disabled = true;
  $("mode-advanced").title = "Backend version mismatch; update or restart the local Firefly server.";
  $("backend-note").textContent =
    `Version mismatch: backend ${status.version ?? "unknown"}, frontend ${status.expected}. Restart or update the local Firefly server to match this frontend.`;
  $("backend-note").hidden = false;
  if ($("connect")) $("connect").disabled = true;
  $("demo-toggle").disabled = true;
  $("demo-toggle").title = "Backend version mismatch; update or restart the local Firefly server.";
  apply("easy");
} else {
  $("mode-advanced").disabled = false;
  $("mode-advanced").title = "Browser lock-in (WebSerial + Web Worker) and offline .f32.gz evaluation.";
  $("backend-note").hidden = true;
  window.addEventListener("firefly-mode", (event) => {
    if (event.detail === "advanced") ensureLockinUi();
  });
  if (document.body.dataset.mode === "advanced") {
    await ensureLockinUi();
  }
}
