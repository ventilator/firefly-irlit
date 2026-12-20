const $ = id => document.getElementById(id);
const labels = ["Fit", "1x", "2x", "4x", "Full screen"];
const areas = { live: $("thermal").parentElement, rec: $("rec-canvas").parentElement };
const previous = { live: "0", rec: "0" };

function label(name) {
  const slider = $(`${name}-size`);
  const text = labels[Number(slider.value)];
  $(`${name}-size-value`).textContent = text;
  slider.setAttribute("aria-valuetext", text);
  window.dispatchEvent(new Event("firefly-image-size"));
}

for (const name of ["live", "rec"]) {
  const slider = $(`${name}-size`);
  slider.addEventListener("input", async () => {
    if (slider.value !== "4") {
      previous[name] = slider.value;
      label(name);
      return;
    }
    try {
      await areas[name].requestFullscreen();
      label(name);
    } catch (error) {
      slider.value = previous[name];
      label(name);
      $("error").textContent = `Cannot enter full screen: ${error.message}`;
      $("error").hidden = false;
    }
  });
  $(`${name}-fullscreen-exit`).addEventListener("click", () => document.exitFullscreen());
  label(name);
}
document.addEventListener("fullscreenchange", () => {
  for (const name of ["live", "rec"]) {
    if (document.fullscreenElement !== areas[name] && $(`${name}-size`).value === "4") {
      $(`${name}-size`).value = previous[name];
      label(name);
    }
  }
});
