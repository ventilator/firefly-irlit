// Non-destructive "SIMULATED DEMO" visual watermarks for 2D canvases and SVG plots.
// Drawn strictly on presentation/export surfaces so raw Float32Array sensor frames,
// HarmonicFit matrices, histograms, and ROI statistics remain completely unaltered.

export const SIMULATED_BADGE_TEXT = "SIMULATED DEMO — NO HARDWARE";
export const SIMULATED_PLOT_WATERMARK = "SIMULATED DEMO";

export function isSimulatedLockInState(state) {
  if (!state) return false;
  return Boolean(
    state.simulated
    || state.source === "virtual"
    || state.settings?.source === "virtual"
    || (typeof state.port === "string" && state.port.startsWith("virtual://"))
    || (typeof window !== "undefined" && window.thermalDiagnostics?.simulated && !state.saved),
  );
}

export function drawSimulatedCanvasBadge(ctx, width, height, { compact = false } = {}) {
  if (!ctx || !(width > 0) || !(height > 0)) return;
  const label = compact || width < 210 ? "SIMULATED DEMO" : SIMULATED_BADGE_TEXT;
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  const fontSize = Math.max(9, Math.min(13, Math.round(width * 0.042)));
  ctx.font = `700 ${fontSize}px system-ui, -apple-system, Segoe UI, sans-serif`;
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  const padX = 5;
  const boxH = fontSize + 6;
  const textW = Math.ceil(ctx.measureText(label).width);
  const boxW = Math.min(width - 6, textW + padX * 2 + 8);
  const x = 3;
  const y = height - boxH - 3;

  ctx.fillStyle = "rgba(15, 23, 42, 0.78)";
  ctx.fillRect(x, y, boxW, boxH);
  ctx.strokeStyle = "rgba(248, 113, 113, 0.9)";
  ctx.lineWidth = 1;
  ctx.strokeRect(x + 0.5, y + 0.5, boxW - 1, boxH - 1);

  // Red indicator dot + crisp label
  ctx.fillStyle = "#ef4444";
  ctx.beginPath();
  ctx.arc(x + padX + 2.5, y + boxH / 2, 2.5, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = "#fecaca";
  ctx.fillText(label, x + padX + 8, y + boxH / 2 + 0.5, Math.max(20, boxW - padX * 2 - 8));
  ctx.restore();
}

export function drawSimulatedPlotWatermarkCanvas(ctx, padLeftOrRect, padTop, plotWidth, plotHeight) {
  if (!ctx) return;
  let x = padLeftOrRect;
  let y = padTop;
  let w = plotWidth;
  let h = plotHeight;
  if (padLeftOrRect && typeof padLeftOrRect === "object") {
    x = padLeftOrRect.x;
    y = padLeftOrRect.y;
    w = padLeftOrRect.w;
    h = padLeftOrRect.h;
  }
  if (!(w > 0) || !(h > 0)) return;
  ctx.save();
  ctx.font = "700 13px system-ui, -apple-system, Segoe UI, sans-serif";
  ctx.textAlign = "right";
  ctx.textBaseline = "top";
  ctx.fillStyle = "rgba(220, 38, 38, 0.85)";
  ctx.fillText(SIMULATED_PLOT_WATERMARK, x + w - 8, y + 6);
  ctx.restore();
}

export function simulatedPlotWatermarkSvg(xOrRect = 612, y = 42, plotWidth = null, plotHeight = null) {
  let tx = xOrRect;
  let ty = y;
  if (xOrRect && typeof xOrRect === "object") {
    tx = xOrRect.x + xOrRect.w - 8;
    ty = xOrRect.y + 18;
  } else if (plotWidth !== null && plotHeight !== null) {
    tx = xOrRect + plotWidth - 8;
    ty = y + 18;
  }
  return `<text x="${tx}" y="${ty}" text-anchor="end" fill="#dc2626" fill-opacity="0.88" font-size="12" font-weight="700" letter-spacing="0.05em">${SIMULATED_PLOT_WATERMARK}</text>`;
}
