const $ = id => document.getElementById(id);
const icons = {
  stretch: '<rect x="3" y="3" width="18" height="18" rx="3"/><path d="M12 3v18M3 12h9"/>',
  visibility: '<path d="M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5"/><rect x="7" y="7" width="10" height="10" rx="1"/>',
  trash: '<path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7"/>',
  eye: '<path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/><path class="roi-eye-slash" d="m3 3 18 18"/>',
  reset: '<path d="M3 10a9 9 0 1 1 2 8M3 3v7h7"/>',
  auto: '<path d="m12 3 2.5 6.5L21 12l-6.5 2.5L12 21l-2.5-6.5L3 12l6.5-2.5Z"/>',
  save: '<path d="M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5"/>',
  play: '<polygon points="6 4 20 12 6 20 6 4" fill="currentColor" stroke="none"/>',
  pause: '<rect x="6" y="4" width="4" height="16" rx="1" fill="currentColor" stroke="none"/><rect x="14" y="4" width="4" height="16" rx="1" fill="currentColor" stroke="none"/>',
};

export function iconSvg(name) {
  return `<svg class="control-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${icons[name]}</svg>`;
}

const icon = iconSvg;

export function decorateButton(id, name) {
  const el = $(id);
  if (!el) return;
  el.insertAdjacentHTML("afterbegin", icon(name));
  el.classList.add("icon-label-button");
}

export function decorateIconButton(id, name, label) {
  const el = $(id);
  if (!el) return;
  if (label && !el.getAttribute("aria-label")) el.setAttribute("aria-label", label);
  if (label && !el.title) el.title = label;
  el.innerHTML = icon(name);
  el.classList.add("colormap-icon-button");
}

export function decorateEyeCheckbox(id) {
  const input = $(id);
  const label = input?.closest("label.check");
  if (!input || !label) return;
  label.classList.add("eye-check");
  if (!label.querySelector("svg.control-icon")) {
    input.insertAdjacentHTML("afterend", icon("eye"));
  }
  const sync = () => { label.dataset.unchecked = String(!input.checked); };
  input.addEventListener("input", sync);
  input.addEventListener("change", sync);
  sync();
}

export function createRoiToolbar(prefix, { select, remove }) {
  const root = $(`${prefix}-roi-toolbar`);
  // Retain the existing saved-view field names and checkbox representation.
  root.innerHTML = `
    <input id="${prefix}-roi-edit" type="hidden" value="">
    <input id="${prefix}-hide-roi" type="checkbox" hidden>
    <span class="roi-toolbar-label">ROI</span>
    <div class="roi-selector" role="radiogroup" aria-label="ROI to add or edit">
      ${["stretch", "visibility"].map(kind => `
        <div class="roi-segment-group">
        <button id="${prefix}-add-${kind}" class="roi-segment" data-kind="${kind}" type="button" role="radio" aria-checked="false">
          ${icon(kind)}<span>${kind === "stretch" ? "Stretch" : "Visibility"}</span>
          <span class="roi-add-mark" aria-hidden="true">+</span>
        </button>
        <button id="${prefix}-delete-${kind}" class="roi-icon-button roi-delete" type="button" aria-label="Delete ${kind} ROI" title="Delete ${kind} ROI" disabled>${icon("trash")}</button>
        </div>`).join("")}
    </div>
    <div class="roi-toolbar-actions">
      <button id="${prefix}-toggle-roi" class="roi-icon-button" type="button" aria-label="Show ROI outlines" aria-pressed="true">${icon("eye")}</button>
    </div>
    <p id="${prefix}-roi-status" class="note" role="status"></p>`;
  const selected = $(`${prefix}-roi-edit`);
  const hidden = $(`${prefix}-hide-roi`);
  const eye = $(`${prefix}-toggle-roi`);
  const kinds = ["stretch", "visibility"];
  for (const kind of kinds) {
    $(`${prefix}-add-${kind}`).addEventListener("click", () => select(kind));
    $(`${prefix}-delete-${kind}`).addEventListener("click", () => remove(kind));
  }
  root.querySelector(".roi-selector").addEventListener("keydown", event => {
    if (event.target.getAttribute("role") !== "radio") return;
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const current = event.target.dataset.kind;
    const kind = event.key === "Home" ? kinds[0] : event.key === "End" ? kinds[1] :
      kinds[(kinds.indexOf(current) + 1) % kinds.length];
    select(kind);
    $(`${prefix}-add-${kind}`).focus({ preventScroll: true });
  });
  eye.addEventListener("click", () => {
    hidden.checked = !hidden.checked;
    hidden.dispatchEvent(new Event("input"));
  });

  function update(roiPresent) {
    if (!roiPresent[selected.value]) selected.value = "";
    for (const kind of kinds) {
      const button = $(`${prefix}-add-${kind}`);
      const active = selected.value === kind;
      button.setAttribute("aria-checked", String(active));
      button.tabIndex = active || (!selected.value && kind === kinds[0]) ? 0 : -1;
      button.dataset.present = String(roiPresent[kind]);
      button.title = `${roiPresent[kind] ? "Edit" : "Add"} ${kind} ROI: ${kind === "stretch" ? "set the color range" : "limit the colored area"}`;
      $(`${prefix}-delete-${kind}`).disabled = !roiPresent[kind];
    }
    eye.disabled = !kinds.some(kind => roiPresent[kind]);
    eye.setAttribute("aria-pressed", String(!hidden.checked));
    eye.dataset.hidden = String(hidden.checked);
    eye.title = `${hidden.checked ? "Show" : "Hide"} ROI outlines and handles; masking and color stretching stay active`;
  }
  return { update };
}
