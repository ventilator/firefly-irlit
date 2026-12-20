"""Session storage: Daily (maps only) and Debug (all frames, Zarr v3) formats.

Both formats share one layout. Daily sessions do not retain frames and cannot
recover them later; Debug adds raw/frames.zarr during acquisition:

    report.html/.md/.pdf     portable human-readable reports
    maps.f32.gz              multi-band float32 result maps (FFM1 + gzip, see bands.json)
    overlay.webp             lossless amplitude overlay over background
    raw/
        ro-crate-metadata.json   FAIR metadata (RO-Crate 1.1, JSON-LD)
        manifest.sha256          SHA-256, paths relative to session root
        summary.json, report.json, bands.json
        maps.npz, cold.npz ...   NumPy copies used by the evaluation UI
        frames.zarr              Debug only: every raw frame, lossless
"""
import base64
import gzip
import hashlib
import html
import json
import logging
import platform
import re
import shutil
import struct
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path

import cv2
import numpy as np
from app_metadata import NAME, VERSION

LOG = logging.getLogger("irlit.storage")
SAVE_MODES = ("daily", "debug")
DEFAULT_SAVE_MODE = "daily"
LICENSE = "https://creativecommons.org/licenses/by/4.0/"
CHUNK_FRAMES = 64
MAPS_MAGIC = b"FFM1"
PORTABLE_FILES = frozenset(("maps.f32.gz", "overlay.webp", "report.html", "report.md", "report.pdf",
                            "phase-cycle.mp4", "phase-cycle.json", "onset-report.html"))


def data_dir(directory):
    """Resolve internal data in nested sessions, with legacy flat-layout support."""
    directory = Path(directory)
    return directory / "raw" if (directory / "raw").is_dir() else directory


def organize_session(directory):
    """Move internal files without overwriting collisions; safe to run repeatedly."""
    directory = Path(directory)
    raw = directory / "raw"
    sources = [p for p in directory.iterdir() if p.name not in PORTABLE_FILES and p.name != "raw"]
    collisions = [p.name for p in sources if (raw / p.name).exists()]
    if collisions:
        raise FileExistsError(f"Conflicting session files in raw: {', '.join(collisions)}")
    raw.mkdir(exist_ok=True)
    for source in sources:
        source.rename(raw / source.name)
    return raw


BANDS = (
    ("background", "cold", "ADC", "Mean cold reference image (raw detector counts)"),
    ("amplitude", "amplitude", "ADC", "Lock-in amplitude of the fundamental"),
    ("phase", "phase", "degrees", "Phase lag of the fundamental; positive lag follows heating"),
    ("snr", "snr", "1", "Amplitude over its fit uncertainty"),
    ("noise", "noise", "ADC", "Per-frame residual RMS of the 4-term harmonic fit"),
    ("drift", "drift", "ADC/s", "Linear drift term of the fit"),
    ("inphase", "inphase", "ADC", "In-phase component"),
    ("quadrature", "quadrature", "ADC", "Quadrature component"),
)


class NullFrameStore:
    def append(self, image, metadata, sequence, seconds):
        pass

    def close(self):
        pass


class FrameStore:
    """Append-only lossless frame store (Zarr v3, Zstd + bit-shuffle)."""

    def __init__(self, directory, shape, name="frames.zarr"):
        import zarr
        from zarr.codecs import BloscCodec

        codec = BloscCodec(cname="zstd", clevel=5, shuffle="bitshuffle")
        self.shape = tuple(shape)
        self.root = zarr.open_group(str(data_dir(directory) / name), mode="w", zarr_format=3)
        self.frames = self.root.create_array(
            "frames", shape=(0, *self.shape), chunks=(CHUNK_FRAMES, *self.shape), dtype="<u2",
            compressors=codec, dimension_names=("time", "y", "x"))
        self.metadata = self.root.create_array(
            "metadata", shape=(0, 4, 256), chunks=(1024, 4, 256), dtype="<u2", compressors=codec,
            dimension_names=("time", "row", "word"))
        self.sequence = self.root.create_array(
            "sequence", shape=(0,), chunks=(4096,), dtype="<i8", compressors=codec, dimension_names=("time",))
        self.seconds = self.root.create_array(
            "seconds", shape=(0,), chunks=(4096,), dtype="<f8", compressors=codec, dimension_names=("time",))
        self.pending = []
        self.count = 0

    def append(self, image, metadata, sequence, seconds):
        meta = np.frombuffer(metadata, dtype="<u2")
        self.pending.append((np.asarray(image, dtype="<u2"), meta.reshape(4, 256), sequence, seconds))
        if len(self.pending) >= CHUNK_FRAMES:
            self.flush()

    def flush(self):
        if not self.pending:
            return
        images, metas, sequences, seconds = zip(*self.pending)
        start, end = self.count, self.count + len(images)
        self.frames.resize((end, *self.shape))
        self.frames[start:end] = np.stack(images)
        self.metadata.resize((end, 4, 256))
        self.metadata[start:end] = np.stack(metas)
        self.sequence.resize((end,))
        self.sequence[start:end] = np.asarray(sequences, dtype="<i8")
        self.seconds.resize((end,))
        self.seconds[start:end] = np.asarray(seconds, dtype="<f8")
        self.count = end
        self.pending = []

    def close(self):
        self.flush()
        self.root.attrs.update(
            title="Raw detector frames, lossless", frames="uint16 detector counts, dimensions time,y,x",
            seconds=self.root.attrs.get("timing", "host receive time since the first heating edge"), count=self.count)


def open_frames(directory, summary=None):
    """Raw frames as an array-like (slicing reads lazily) for Debug or legacy sessions."""
    directory = data_dir(directory)
    if (directory / "frames.zarr").is_dir():
        import zarr
        return zarr.open_group(str(directory / "frames.zarr"), mode="r")["frames"]
    if (directory / "frames.u16").is_file():
        summary = summary or json.loads((directory / "summary.json").read_text(encoding="utf-8"))
        return np.memmap(directory / "frames.u16", dtype="<u2", mode="r", shape=tuple(summary["rawShape"]))
    raise FileNotFoundError("This session was saved in Daily mode and has no raw frames.")


def has_frames(directory):
    directory = data_dir(directory)
    return (directory / "frames.zarr").is_dir() or (directory / "frames.u16").is_file()


def _atomic_text(path, text):
    temporary = path.with_name(path.name + ".tmp")
    temporary.write_text(text, encoding="utf-8")
    temporary.replace(path)


def _git_revision():
    try:
        out = subprocess.run(["git", "rev-parse", "--short", "HEAD"], capture_output=True, text=True,
                             timeout=5, cwd=Path(__file__).parent)
        return out.stdout.strip() or "unknown"
    except (OSError, subprocess.SubprocessError):
        return "unknown"


def _stack(maps):
    missing = [source for _, source, _, _ in BANDS if source not in maps]
    if missing:
        raise ValueError(f"Missing result maps: {missing}")
    return np.stack([np.asarray(maps[source], dtype=np.float32) for _, source, _, _ in BANDS])


def encode_f32_gz(stack):
    """Encode a 3D (C, H, W) float32 stack into deterministic gzipped FFM1 bytes."""
    array = np.ascontiguousarray(stack, dtype="<f4")
    if array.ndim != 3:
        raise ValueError(f"Expected 3D float32 CYX map stack, got shape {array.shape}")
    channels, height, width = array.shape
    header = struct.pack("<4sIII", MAPS_MAGIC, channels, height, width)
    return gzip.compress(header + array.tobytes(), compresslevel=6, mtime=0)


def decode_f32_gz(blob):
    """Decode gzipped FFM1 bytes into a writable (C, H, W) float32 NumPy array."""
    try:
        raw = gzip.decompress(bytes(blob))
    except (OSError, EOFError) as exc:
        raise ValueError("Invalid gzipped float32 map payload.") from exc
    if len(raw) < 16:
        raise ValueError("Truncated FFM1 float32 map header.")
    magic, channels, height, width = struct.unpack_from("<4sIII", raw, 0)
    if magic != MAPS_MAGIC or channels < 1 or height < 1 or width < 1:
        raise ValueError("Invalid FFM1 float32 map header.")
    expected = 16 + channels * height * width * 4
    if len(raw) != expected:
        raise ValueError(f"Expected {expected} bytes for ({channels}, {height}, {width}) float32 stack, got {len(raw)}.")
    return np.frombuffer(raw, dtype="<f4", offset=16).reshape((channels, height, width)).astype(np.float32, copy=True)


def write_maps(directory, stack, summary):
    bands = [dict(name=n, unit=u, description=d) for n, _, u, d in BANDS]
    (Path(directory) / "maps.f32.gz").write_bytes(encode_f32_gz(stack))
    _atomic_text(data_dir(directory) / "bands.json", json.dumps(
        dict(schema="irlit-maps/2", format="FFM1+gzip", order=bands, shape="C,Y,X",
             sample=summary.get("settings", {}).get("sample", ""),
             frequencyHz=summary.get("settings", {}).get("frequency")),
        indent=2,
    ))


def _scaled(image, valid=None, low=1, high=99):
    values = image[valid] if valid is not None and valid.any() else image.ravel()
    values = values[np.isfinite(values)]
    if values.size == 0:
        return np.zeros(image.shape)
    lo, hi = np.percentile(values, [low, high])
    return np.clip((np.nan_to_num(image) - lo) / max(hi - lo, 1e-12), 0, 1)


def _stamp_simulated_bgr(image):
    stamped = image.copy()
    h, w = stamped.shape[:2]
    box_w, box_h = min(w - 8, 224), 19
    x0, y0 = 4, max(4, h - box_h - 4)
    overlay = stamped.copy()
    cv2.rectangle(overlay, (x0, y0), (x0 + box_w, y0 + box_h), (24, 20, 16), -1)
    cv2.addWeighted(overlay, 0.80, stamped, 0.20, 0, stamped)
    cv2.rectangle(stamped, (x0, y0), (x0 + box_w, y0 + box_h), (80, 80, 239), 1)
    cv2.circle(stamped, (x0 + 9, y0 + box_h // 2), 3, (68, 68, 239), -1)
    cv2.putText(stamped, "SIMULATED DEMO - NO HW", (x0 + 16, y0 + box_h - 5),
                cv2.FONT_HERSHEY_SIMPLEX, 0.40, (202, 202, 254), 1, cv2.LINE_AA)
    return stamped


def render_images(maps, simulated=False):
    """Return BGR 8-bit previews: background, amplitude, phase, overlay (threshold SNR >= 3)."""
    cold = np.asarray(maps["cold"], dtype=np.float64)
    amplitude = np.asarray(maps["amplitude"], dtype=np.float64)
    snr = np.asarray(maps["snr"], dtype=np.float64)
    phase = np.asarray(maps["phase"], dtype=np.float64)
    gray = (_scaled(cold) * 255).astype(np.uint8)
    background = cv2.cvtColor(gray, cv2.COLOR_GRAY2BGR)
    colored = cv2.applyColorMap((_scaled(amplitude, snr >= 3, 0, 99.5) * 255).astype(np.uint8), cv2.COLORMAP_INFERNO)
    amplitude_image = colored
    angle = np.where(np.isfinite(phase), (phase + 180) / 360, 0)
    phase_image = cv2.applyColorMap((np.clip(angle, 0, 1) * 255).astype(np.uint8), cv2.COLORMAP_HSV)
    phase_image[~np.isfinite(phase)] = 0
    mask = (snr >= 3)[..., None]
    overlay = np.where(mask, (0.35 * background + 0.65 * colored).astype(np.uint8), background)
    out = dict(background=background, amplitude=amplitude_image, phase=phase_image, overlay=overlay)
    if simulated:
        out = {key: _stamp_simulated_bgr(img) for key, img in out.items()}
    return out


def _webp(image, scale=2):
    big = cv2.resize(image, None, fx=scale, fy=scale, interpolation=cv2.INTER_NEAREST)
    ok, encoded = cv2.imencode(".webp", big, [cv2.IMWRITE_WEBP_QUALITY, 101])
    if not ok:
        raise RuntimeError("Lossless WebP encoding failed.")
    return encoded.tobytes()


def _edge_electrical(directory):
    try:
        edges = json.loads((data_dir(directory) / "edges.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    on = [e for e in edges if e.get("on") and "power" in e]
    if not on:
        return {}
    return dict(meanOnPowerMilliwatt=1000 * float(np.mean([e["power"] for e in on])),
                meanOnCurrentMilliampere=1000 * float(np.mean([e["current"] for e in on])),
                meanOnVoltage=float(np.mean([e["voltage"] for e in on])),
                electricalReadings=len(on), edges=len(edges),
                maxEdgeJitterSeconds=max(abs(e.get("jitter", 0)) for e in edges))


def _size(path):
    path = Path(path)
    if path.is_dir():
        return sum(p.stat().st_size for p in path.rglob("*") if p.is_file())
    return path.stat().st_size


def _human(size):
    for unit in ("B", "KB", "MB", "GB"):
        if size < 1024 or unit == "GB":
            return f"{size:.0f} {unit}" if unit == "B" else f"{size:.1f} {unit}"
        size /= 1024


def _results(summary, electrical):
    settings = summary.get("settings", {})
    rows = [
        ("Sample", settings.get("sample") or "(not named)"),
        ("Frequency", f"{settings.get('frequency')} Hz"),
        ("Integration", f"{summary.get('elapsed', 0):.1f} s, {summary.get('cyclesDone', 0):.1f} cycles, "
                        f"{summary.get('samples')} frames"),
        ("Reference quality", settings.get("quality", "")),
    ]
    rows.append(("Source", f"{settings['voltage']:.4g} V set, {settings['current'] * 1000:.4g} mA compliance, "
                           f"{settings.get('excitation', '')}"))
    if electrical:
        rows.append(("Measured ON power", f"{electrical['meanOnPowerMilliwatt']:.4g} mW "
                     f"({electrical['meanOnVoltage']:.4g} V, {electrical['meanOnCurrentMilliampere']:.4g} mA)"))
    check = summary.get("electricalCheck")
    if summary.get("workflow") and check:
        result = check.get("result", {})
        rows += [
            ("Pre-integration check", f"{check['mode']}, {check['startedAt']} to {check.get('finishedAt', 'incomplete')}"),
            ("Electrical pre-excitation", "Cold reference captured BEFORE electrical check; check heats sample before integration. Thermal equilibrium not verified."),
            ("Check measured V / I / P",
             f"{result.get('voltage', 0):.4g} V / {result.get('current', 0) * 1000:.4g} mA / {result.get('powerMilliwatts', 0):.4g} mW"),
            ("Check current compliance", "Active" if result.get("compliance") else "Not active"),
            ("Unresolved-current override", "Explicitly accepted for this run" if summary.get("noCurrentOverride") else "Not used"),
            ("Integration started", summary.get("integrationStartedAt", "Not started")),
        ]
    peak = summary.get("peakAmplitude")
    if peak is not None:
        rows.append(("Peak amplitude", f"{peak:.4g} ADC at x={summary['peakXY'][0]}, y={summary['peakXY'][1]}"))
    if summary.get("peakPhase") is not None:
        rows.append(("Peak phase", f"{summary['peakPhase']:.1f} degrees"))
    if summary.get("medianNoise") is not None:
        rows.append(("Median residual RMS", f"{summary['medianNoise']:.4g} ADC"))
    if summary.get("medianAmplitudeUncertainty") is not None:
        rows.append(("Median amplitude uncertainty", f"{summary['medianAmplitudeUncertainty']:.4g} ADC"))
    if summary.get("validPhasePercent") is not None:
        rows.append(("Pixels with SNR >= 3", f"{summary['validPhasePercent']:.2f} %"))
    if summary.get("medianDriftADCPerSecond") is not None:
        rows.append(("Median drift", f"{summary['medianDriftADCPerSecond']:.4g} ADC/s"))
    if summary.get("timingQuality") is not None:
        rows.append(("Timing quality", str(summary["timingQuality"])))
    if electrical:
        rows.append(("Max edge jitter", f"{electrical['maxEdgeJitterSeconds'] * 1000:.1f} ms"))
    rows.append(("Frame gaps", str(summary.get("gaps", 0))))
    return rows


def write_report(directory, summary, images, mode, formats=("html", "md", "json")):
    created = datetime.now(timezone.utc).isoformat(timespec="seconds")
    electrical = _edge_electrical(directory)
    rows = _results(summary, electrical)
    hotspots = summary.get("hotspots") or []
    files = [(p.relative_to(directory).as_posix(), _human(_size(p))) for p in _content_files(directory)
             if p.name not in ("report.html", "report.md", "report.json", "report.pdf", "ro-crate-metadata.json")
             and "frames.zarr" not in p.parts]
    if (data_dir(directory) / "frames.zarr").is_dir():
        files.append(((data_dir(directory) / "frames.zarr").relative_to(directory).as_posix(),
                      _human(_size(data_dir(directory) / "frames.zarr"))))
    software = dict(name=NAME, version=VERSION, revision=_git_revision(), python=platform.python_version(),
                    numpy=np.__version__, platform=platform.platform())
    title = f"{summary.get('settings', {}).get('sample') or 'Unnamed sample'} - {directory.name}"
    is_simulated = bool(summary.get("simulated") or summary.get("settings", {}).get("source") == "virtual")
    payload = dict(schema="irlit-report/1", session=directory.name, created=created, mode=mode,
                   simulated=is_simulated, results=dict(rows),
                   hotspots=hotspots, electrical=electrical, electricalCheck=summary.get("electricalCheck"),
                   noCurrentOverride=summary.get("noCurrentOverride", False),
                   files=dict(files), software=software,
                   units="gain-normalized or raw ADC as stated in summary.json; phase in degrees",
                   phaseConvention=summary.get("phaseConvention"), timing=summary.get("timing"))
    if "json" in formats:
        _atomic_text(data_dir(directory) / "report.json", json.dumps(payload, indent=2, allow_nan=False, default=str))
    if "md" in formats:
        sim_md = ["> **SIMULATED DEMO — NO HARDWARE:** Synthetic 2-hotspot PCB thermal & 3.3 V / 10 mA excitation data.", ""] if is_simulated else []
        lines = [f"# {title}", "", *sim_md, f"Saved {created} UTC, **{mode}** mode.", "", "## Results", "",
                 "| Quantity | Value |", "|---|---|", *[f"| {k} | {v} |" for k, v in rows], ""]
        if hotspots:
            lines += ["## Hot spots", "", "| x | y | amplitude (ADC) |", "|---|---|---|",
                      *[f"| {h.get('x')} | {h.get('y')} | {h.get('amplitude', float('nan')):.4g} |"
                        for h in hotspots[:10] if isinstance(h, dict)], ""]
        lines += ["## Images", "", "![overlay](overlay.webp)", "",
                  "## Files", "", *[f"- `{n}` ({s})" for n, s in files], "",
                  "## Conventions", "", f"- Phase: {summary.get('phaseConvention')}", f"- Timing: {summary.get('timing')}",
                  f"- Software: {software['name']} {software['version']} (revision {software['revision']}), Python {software['python']}", ""]
        _atomic_text(directory / "report.md", "\n".join(lines))
    if "html" in formats:
        def figure(key, caption):
            data = base64.b64encode(_webp(images[key])).decode()
            return f'<figure><img src="data:image/webp;base64,{data}" alt="{caption}"><figcaption>{caption}</figcaption></figure>'
        table = "".join(f"<tr><th>{html.escape(str(k))}</th><td>{html.escape(str(v))}</td></tr>" for k, v in rows)
        spots = "".join(f"<tr><td>{h.get('x')}</td><td>{h.get('y')}</td><td>{h.get('amplitude', float('nan')):.4g}</td></tr>"
                        for h in hotspots[:10] if isinstance(h, dict))
        listing = "".join(f"<li><code>{html.escape(n)}</code> ({s})</li>" for n, s in files)
        sim_banner = (
            '<div style="background:#fef2f2;border:2px solid #dc2626;color:#991b1b;padding:.6rem .9rem;'
            'margin:0 0 1rem;border-radius:6px;font-weight:700">'
            'SIMULATED DEMO &mdash; NO HARDWARE: Synthetic 2-hotspot PCB thermal &amp; 3.3 V / 10 mA excitation data.'
            '</div>'
        ) if is_simulated else ""
        _atomic_text(directory / "report.html", f"""<!doctype html><html lang="en"><meta charset="utf-8">
<title>{html.escape(title)}</title>
<style>body{{font:15px system-ui,sans-serif;max-width:980px;margin:2rem auto;padding:0 1rem;color:#1b2430}}
table{{border-collapse:collapse}}th,td{{border:1px solid #c8d0da;padding:.3rem .6rem;text-align:left}}
.grid{{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:1rem}}
figure{{margin:0}}img{{width:100%;image-rendering:pixelated}}figcaption{{font-size:.85rem;color:#4a5568}}
@page{{size:A4;margin:15mm}}
@media print{{body{{margin:0;padding:0;font-size:11px}}h1{{font-size:19px;overflow-wrap:anywhere}}
.grid{{grid-template-columns:repeat(2,minmax(0,1fr));gap:4mm}}
figure{{break-inside:avoid}}.results{{break-before:page;page-break-before:always}}
th,td{{overflow-wrap:anywhere}}}}</style>
{sim_banner}<h1>{html.escape(title)}</h1><p>Saved {created} UTC &middot; <b>{mode}</b> mode &middot; {software['name']} {software['version']} &middot; revision {software['revision']}</p>
<h2>Images</h2><div class="grid">{figure('overlay', 'Overlay: amplitude where SNR &ge; 3 on the cold image')}
{figure('amplitude', 'Amplitude (inferno, 0 to 99.5th percentile of SNR &ge; 3 pixels)')}
{figure('phase', 'Phase, -180 to 180 degrees (HSV)')}{figure('background', 'Background: cold reference')}</div>
{'<h2>Fitted fundamental reconstruction</h2><p>NOT measured heat-flow footage; signed ADC component, fixed cycle scale. Zero degrees: first heating command midpoint; analog/exposure latency unknown.</p><video controls preload="metadata" src="phase-cycle.mp4"></video><p><a href="phase-cycle.mp4">Download MP4</a></p>' if (directory / 'phase-cycle.mp4').exists() else ''}
{'<p><a href="onset-report.html">First camera-response timing, measured traces and exploratory regions</a></p>' if (directory / 'onset-report.html').exists() else ''}
<section class="results"><h2>Results</h2><table>{table}</table>
{f'<h2>Hot spots</h2><table><tr><th>x</th><th>y</th><th>Amplitude (ADC)</th></tr>{spots}</table>' if spots else ''}
<h2>Files</h2><ul>{listing}</ul>
<h2>Conventions</h2><ul><li>Phase: {html.escape(str(summary.get('phaseConvention')))}</li>
<li>Timing: {html.escape(str(summary.get('timing')))}</li>
<li>Software: {software['name']} {software['version']} (revision {software['revision']}), Python {software['python']}, NumPy {software['numpy']}</li></ul>
</section></html>""")


def _chrome():
    for candidate in (r"C:\Program Files\Google\Chrome\Application\chrome.exe",
                      r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
                      r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
                      shutil.which("chrome"), shutil.which("google-chrome"), shutil.which("msedge")):
        if candidate and Path(candidate).is_file():
            return candidate
    return None


def write_pdf(directory):
    """Print report.html with headless Chrome/Edge; absence of a browser is not an error."""
    browser = _chrome()
    if browser is None:
        LOG.warning("No Chrome/Edge found; report.pdf not generated.")
        return False
    with tempfile.TemporaryDirectory() as profile:
        target = (directory / "report.pdf").resolve()
        command = [browser, "--headless=new", "--disable-gpu", f"--user-data-dir={profile}", "--no-pdf-header-footer",
                   f"--print-to-pdf={target}", (directory / "report.html").resolve().as_uri()]
        try:
            subprocess.run(command, capture_output=True, timeout=90)
        except (OSError, subprocess.SubprocessError) as exc:
            LOG.warning("PDF generation failed: %s", exc)
            return False
    return target.is_file()


def _sha256(path):
    digest = hashlib.sha256()
    with open(path, "rb") as stream:
        for block in iter(lambda: stream.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def _content_files(directory):
    skip = {"manifest.sha256"}
    return sorted((p for p in directory.rglob("*") if p.is_file() and p.name not in skip and not p.name.endswith(".tmp")
                   and p.suffix != ".zip"), key=lambda p: p.relative_to(directory).as_posix())


FORMATS = {".json": "application/json", ".jsonl": "application/x-ndjson", ".csv": "text/csv", ".png": "image/png",
           ".webp": "image/webp", ".gz": "application/gzip", ".npz": "application/zip", ".html": "text/html",
           ".md": "text/markdown", ".pdf": "application/pdf", ".u16": "application/octet-stream"}


def write_manifest_and_crate(directory, summary, mode):
    directory = Path(directory)
    internal = data_dir(directory)
    crate_id = (internal / "ro-crate-metadata.json").relative_to(directory).as_posix()
    zarr_path = internal / "frames.zarr"
    zarr_id = zarr_path.relative_to(directory).as_posix() + "/"
    settings = summary.get("settings", {})
    sample = settings.get("sample") or "Unnamed sample"
    files = [p for p in _content_files(directory) if p.name != "ro-crate-metadata.json"
             and "frames.zarr" not in p.relative_to(directory).parts]
    graph = [
        {"@id": crate_id, "@type": "CreativeWork",
         "conformsTo": {"@id": "https://w3id.org/ro/crate/1.1"}, "about": {"@id": "./"}},
        {"@id": "./", "@type": "Dataset", "name": f"IR lock-in thermography: {sample}",
         "description": f"Lock-in thermography session {directory.name} ({mode} mode) at {settings.get('frequency')} Hz.",
         "identifier": directory.name, "datePublished": datetime.now(timezone.utc).isoformat(timespec="seconds"),
         "license": {"@id": LICENSE}, "author": {"@id": "#operator"}, "creator": {"@id": "#operator"},
         "about": {"@id": "#sample"}, "instrument": [{"@id": "#camera"}, {"@id": "#source"}],
         "isBasedOn": {"@id": "#software"},
         "hasPart": [{"@id": p.relative_to(directory).as_posix()} for p in files]
                    + ([{"@id": zarr_id}] if zarr_path.is_dir() else []),
         "variableMeasured": [{"@type": "PropertyValue", "name": n, "unitText": u, "description": d}
                              for n, _, u, d in BANDS]},
        {"@id": "#operator", "@type": "Person", "name": "operator"},
        {"@id": "#sample", "@type": "Thing", "name": sample},
        {"@id": "#camera", "@type": "Thing", "name": "T2S+ USB infrared camera (reverse-engineered driver)"},
        {"@id": "#source", "@type": "Thing",
         "name": summary.get("sourceInstrument", "Keithley 2401 source-measure unit")},
        {"@id": "#software", "@type": "SoftwareApplication", "name": NAME,
         "softwareVersion": VERSION, "identifier": _git_revision()},
    ]
    for path in files:
        relative = path.relative_to(directory).as_posix()
        graph.append({"@id": relative, "@type": "File", "name": relative, "contentSize": path.stat().st_size,
                      "encodingFormat": FORMATS.get(path.suffix.lower(), "application/octet-stream"),
                      "sha256": _sha256(path)})
    if zarr_path.is_dir():
        graph.append({"@id": zarr_id, "@type": "Dataset", "name": "frames.zarr",
                      "description": "Raw uint16 detector frames, Zarr v3, Zstd + bit-shuffle, lossless",
                      "encodingFormat": "application/vnd.zarr", "contentSize": _size(zarr_path)})
    context = ["https://w3id.org/ro/crate/1.1/context", {"@base": "../"}] if internal != directory else \
        "https://w3id.org/ro/crate/1.1/context"
    _atomic_text(internal / "ro-crate-metadata.json",
                 json.dumps({"@context": context, "@graph": graph}, indent=2))
    lines = [f"{_sha256(p)}  {p.relative_to(directory).as_posix()}" for p in _content_files(directory)]
    _atomic_text(internal / "manifest.sha256", "\n".join(lines) + "\n")


def verify_manifest(directory):
    """Return the list of problems found when re-hashing a session; empty means intact."""
    directory = Path(directory)
    problems = []
    for line in (data_dir(directory) / "manifest.sha256").read_text(encoding="utf-8").splitlines():
        digest, _, name = line.partition("  ")
        target = directory / name
        if not target.resolve().is_relative_to(directory.resolve()):
            raise ValueError("Manifest path escapes session directory.")
        if not target.is_file():
            problems.append(f"missing {name}")
        elif _sha256(target) != digest:
            problems.append(f"changed {name}")
    return problems


def finalize_session(directory, mode=None, pdf=True):
    """Write all derived products of a completed session (idempotent; reads results from disk)."""
    directory = Path(directory)
    internal = organize_session(directory)
    summary = json.loads((internal / "summary.json").read_text(encoding="utf-8"))
    if mode is None:
        mode = "debug" if has_frames(directory) else DEFAULT_SAVE_MODE
    with np.load(internal / "maps.npz", allow_pickle=False) as stored:
        maps = {name: stored[name] for name in stored.files}
    write_maps(directory, _stack(maps), summary)
    is_simulated = bool(summary.get("simulated") or summary.get("settings", {}).get("source") == "virtual")
    images = render_images(maps, simulated=is_simulated)
    (directory / "overlay.webp").write_bytes(_webp(images["overlay"]))
    summary["storage"] = dict(schema="irlit-session/2", mode=mode,
                              frames="raw/frames.zarr" if (internal / "frames.zarr").is_dir() else
                                     "raw/frames.u16" if (internal / "frames.u16").is_file() else None)
    _atomic_text(internal / "summary.json", json.dumps(summary, indent=2, allow_nan=False))
    write_report(directory, summary, images, mode)
    if pdf:
        write_pdf(directory)
    write_manifest_and_crate(directory, summary, mode)
    directory.with_suffix(".zip").unlink(missing_ok=True)
    return summary["storage"]


def refresh_report(directory, pdf=True):
    """Regenerate only reports and integrity metadata, without rewriting scientific images."""
    directory = Path(directory)
    internal = data_dir(directory)
    summary = json.loads((internal / "summary.json").read_text(encoding="utf-8"))
    mode = summary.get("storage", {}).get("mode", "debug" if has_frames(directory) else "daily")
    with np.load(internal / "maps.npz", allow_pickle=False) as stored:
        maps = {name: stored[name] for name in stored.files}
    is_simulated = bool(summary.get("simulated") or summary.get("settings", {}).get("source") == "virtual")
    write_report(directory, summary, render_images(maps, simulated=is_simulated), mode)
    if pdf and not write_pdf(directory):
        raise RuntimeError(f"Could not regenerate PDF for {directory.name}")
    write_manifest_and_crate(directory, summary, mode)
    directory.with_suffix(".zip").unlink(missing_ok=True)
