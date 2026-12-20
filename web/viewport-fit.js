const $ = id => document.getElementById(id);
const workspace = $("workspace");
const column = workspace.querySelector(".viewer-column");
const liveArea = $("thermal").parentElement;
const recordedArea = $("rec-canvas").parentElement;
let scheduled = false;

function imageWidth(canvas, area, scroll, slider, maxHeight, fitWidth) {
  const scale = [0, 1, 2, 4, 0][Number(slider.value)];
  const width = Math.floor(scale ? canvas.width * scale
    : Math.max(1, Math.min(fitWidth, maxHeight * canvas.width / canvas.height)));
  canvas.style.width = `${width}px`;
  area.style.width = `${width}px`;
  area.style.setProperty("--image-ratio", canvas.width / canvas.height);
  scroll.style.maxHeight = `${maxHeight}px`;
  return width;
}

function paneHeight(scroll, section, slider, fitHeight, available) {
  if (slider.value === "0") return fitHeight;
  const chrome = section.getBoundingClientRect().height - scroll.getBoundingClientRect().height;
  return Math.max(fitHeight, available - chrome);
}

function fit() {
  scheduled = false;
  if (document.fullscreenElement) return;
  const viewportHeight = window.visualViewport?.height ?? window.innerHeight;
  const top = workspace.getBoundingClientRect().top + window.scrollY;
  const available = Math.max(1, viewportHeight - top - 20);
  workspace.style.setProperty("--workspace-height", `${available}px`);
  const recorded = !$("rec-panel").hidden;
  $("rec-settings").hidden = !recorded;
  const wide = window.innerWidth >= 900;
  let imageHeight;
  if (wide) {
    const columnRect = column.getBoundingClientRect();
    const lastLiveBlock = recorded ? $("rec-panel") : (column.querySelector(".record-bar") || $("live-scroll"));
    const topColumnHeight = lastLiveBlock
      ? lastLiveBlock.getBoundingClientRect().bottom - columnRect.top
      : columnRect.height;
    const chrome = topColumnHeight - $("live-scroll").getBoundingClientRect().height
      - (recorded ? $("rec-scroll").getBoundingClientRect().height : 0);
    imageHeight = Math.max(1, available - chrome) / (recorded ? 2 : 1);
  } else {
    imageHeight = Math.max(96, viewportHeight * .35);
  }
  const liveWidth = imageWidth($("thermal"), liveArea, $("live-scroll"), $("live-size"),
    paneHeight($("live-scroll"), liveArea.closest(".viewer"), $("live-size"), imageHeight, available),
    liveArea.parentElement.clientWidth);
  if (recorded) {
    const fitWidth = $("live-size").value === "0" ? liveWidth : $("rec-scroll").clientWidth;
    imageWidth($("rec-canvas"), recordedArea, $("rec-scroll"), $("rec-size"),
      paneHeight($("rec-scroll"), $("rec-panel"), $("rec-size"), imageHeight, available),
      Math.min(fitWidth, $("rec-scroll").clientWidth));
  }
}

function scheduleFit() {
  if (scheduled) return;
  scheduled = true;
  requestAnimationFrame(fit);
}

const resize = new ResizeObserver(scheduleFit);
for (const element of [workspace, document.querySelector("header"), document.querySelector(".heading"),
  workspace.querySelector(".record-bar"), $("rec-roi-toolbar"), $("rec-info"),
  $("rec-panel").querySelector(".recorded-help")]) resize.observe(element);
const changes = new MutationObserver(scheduleFit);
changes.observe($("rec-panel"), { attributes: true, attributeFilter: ["hidden"] });
for (const canvas of [$("thermal"), $("rec-canvas")]) {
  changes.observe(canvas, { attributes: true, attributeFilter: ["width", "height"] });
}
window.addEventListener("resize", scheduleFit);
window.visualViewport?.addEventListener("resize", scheduleFit);
window.addEventListener("firefly-mode", scheduleFit);
window.addEventListener("firefly-image-size", scheduleFit);
document.addEventListener("fullscreenchange", scheduleFit);
scheduleFit();
