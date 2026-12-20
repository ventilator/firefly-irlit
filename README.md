# Firefly

**Try it out in your browser. Bring your own camera:** **[https://infrared.venti.blue/](https://infrared.venti.blue/)**

# Introduction

Lock In Thermography in your browser. After the idea was first presented to the public at WICMP 2025 and 39c3 2025, vibe coding arrived, which let me make huge jumps towards completion of the project after many years:

<p align="center">
  <img src="docs/guide/t2s-plus-camera.webp" alt="InfiRay T2S+ 256x192 USB-C Macro Thermal Camera" width="240" />
</p>

I bought one of these smartphone USB-C thermal cameras 2 years ago. With the help of the very talented people cited below [1], some physics knowledge, and a lot of vibe coding, I was able to build my own lock-in thermography system. Usually these systems cost large six-figure sums of money. In this repo you get it for less than 500 money units (with, of course, somewhat limited thermal and spatial resolution).

The original app for this camera was banned from the Play Store—but as the camera behaves a bit like a normal webcam, you can get away with a pure browser implementation. You can unlock full thermal resolution and convenience with an optional agent you run alongside on your OS. Without it, it's still possible to connect to serial- and Bluetooth-based power supplies.

To use it, you need one of these cameras and a programmable power supply (you can even get away with an I/O port of a microcontroller to start). I recommend the FNIRSI DPS-150 / DPS-150P as it's USB-C PD powered, cheap, and has a serial interface. The images below show a wireless setup where I use an ESP as a USB host, which relays control commands via Web Bluetooth. All thanks to vibe coding, this project could be completed after many years of experimenting and can now be used at my local repair café or for any other electrical localization needs.

![Repair café example: pinpointing a shorted SMD ceramic capacitor (C34) on a smart LED light PCB using thermal imaging](docs/guide/repair-cafe-hue-light.webp)
*Repair café fault localization: optical vs. thermal view pinpointing a shorted SMD capacitor (`C34`) on a Hue light PCB.*

### 39C3 Lightning Talk — Find Hot Devices for Cheap (Video & Slides)

[![39C3 Lightning Talk — Find Hot Devices for Cheap (DE, WebM video)](docs/39c3/39c3-talk-thumbnail.webp)](https://infrared.venti.blue/39c3/39c3-irlit-talk-de.webm)

- **Watch Video (DE, WebM):** [Play in browser (`infrared.venti.blue`)](https://infrared.venti.blue/39c3/39c3-irlit-talk-de.webm) · [Repository file (`docs/39c3/39c3-irlit-talk-de.webm`)](docs/39c3/39c3-irlit-talk-de.webm)
- **Slides (PDF):** [Find Hot Devices for Cheap — 39C3 Lightning Talk (`docs/39c3/find-hot-devices-for-cheap-39c3-lightning-talk.pdf`)](docs/39c3/find-hot-devices-for-cheap-39c3-lightning-talk.pdf)

[1] Firefly is derived from [smicbee/IRLIT-Py-Thermal](https://github.com/smicbee/IRLIT-Py-Thermal), retaining upstream T2L/T2S+ and T3S camera driver attributions (Christoph Mair, DiminDDL, Angel-1024).

# More Text

Note: The text below is LLM generated slop.

Firefly is a web application for **Infrared Lock-in Thermography (IR-LIT)** with the T2S+ USB infrared camera.
It runs in two configurations:
1. **Zero-install browser mode** on **Windows/Linux/macOS Chrome & Edge**, **Android Chrome (`USB-C OTG`)**, and **iPadOS 17+ Safari (`USB-C`, Easy Mode 8-bit viewer)** with WebRTC UVC camera capture, Web Worker lock-in & codec engine, direct **WebSerial** or wireless **ESP32-S3 USB-OTG (BLE / Wi-Fi)** and **Raspberry Pi Pico W / Pico 2 W (Wi-Fi WebSocket)** excitation bridges.
2. **Optional native Rust Local Camera Bridge** on **Windows (Media Foundation + DirectShow)**, **Linux (V4L2)**, and **macOS (AVFoundation)** for lossless 16-bit `YUY2`/`YUYV` sensor capture and automatic internal mechanical shutter flat-field calibration.
It also includes a standalone WebSerial power supply, curve tracer, capacitance meter, and time-series recorder (`web/dps150.html`) that works without a camera.

## Hardware Setup & Quick-Start Tutorial

### 1. Hardware Setup Overview

Firefly works with just a **T2S+ USB infrared camera** for Easy Mode thermal imaging, or with a compact portable bench (camera + programmable power supply + optional ESP32-S3 Bluetooth bridge) for full **Lock-in Thermography (IR-LIT)**:

| Portable Lock-in Thermography Setup | Live Acquisition & Camera Close-Up |
| :---: | :---: |
| ![Portable Firefly hardware setup showing USB battery, ESP32-S3 bridge, FNIRSI DPS-150P programmable power supply, DUT, and T2S+ infrared camera on a tripod](docs/guide/hardware.webp) | ![Live 3 V lock-in acquisition on the DUT with hot spot visible in Firefly and close-up of the tripod-mounted T2S+ camera](docs/guide/image-acquisition.webp) |
| **Setup overview:** USB power bank (**Battery**), wireless **ESP32-S3** bridge (**ESP**), **FNIRSI DPS-150P** programmable power supply, **DUT** test board, and **T2S+** infrared camera on a mini tripod. | **Live acquisition:** Power supply driving the **DUT** at **3 V (`13.86 mA`, `40 mW`)**, revealing the **Hot Spot** live in Firefly; close-up of the tripod-mounted **T2S+ Camera** (right). |

| Optical vs. Lock-in Thermography Overlay | Zero-Install In-Browser Decoding (iPadOS Safari) |
| :---: | :---: |
| ![Side-by-side comparison of normal optical camera view and infrared lock-in thermography overlay pinpointing the hot spot at the series resistor](docs/guide/comparison-optical-infrared.webp) | ![Firefly running directly in iPadOS Safari via USB-C decoding live body heat from two fingers without any native app](docs/guide/in-browser-decoding.webp) |
| **Optical vs. IR-LIT:** Normal visible-light view of the PCB (top) compared with the infrared cold reference + lock-in amplitude overlay (bottom), pinpointing the **hot spot at the resistor**. | **In-browser decoding:** Plug the T2S+ into a USB-C iPad (Safari, iPadOS 17+), Android phone (Chrome), or desktop browser — no app install required for live thermal viewing. |

### 2. Step-by-Step Browser Configuration

1. **Allow camera access (`T2S+`)** — Open Firefly, click **Connect camera**, select **`T2S+`** in the browser permission dialog, and click **Allow**.
   *(Tip: The browser's native preview shows bright green static because the T2S+ packs raw 16-bit sensor words into a YUY2 video stream — Firefly decodes this automatically.)*

   ![Browser camera permission dialog with T2S+_A2 selected and raw YUY2 green preview](docs/guide/step-1-allow-camera.webp)
   *Step 1 — Select your T2S+ camera and click **Allow**.*

2. **Uniformity (flat-field) calibration** — In zero-install browser mode, hold the lens cap (or a uniform, defocused room-temperature surface) directly in front of the lens and click **Capture reference**. Firefly averages 25 frames, removes fixed-pattern noise, and saves the reference locally on your device.
   *(Optional: If you run the native Rust **`firefly-bridge`** on desktop, Firefly uses the camera's internal mechanical shutter automatically — no lens cap needed.)*

   ![Firefly Easy Mode live view after uniformity flat-field reference capture showing clean thermal noise floor and saved reference note](docs/guide/step-2-uniformity-calibration.webp)
   *Step 2 — Uniformity calibration removes fixed-pattern noise; remove the lens cap once saved and click **Record Image** or switch to **Advanced** mode.*

3. **Optional: Connect a programmable power supply (Lock-in mode)** — Switch to the **Advanced** tab, choose your **Excitation source** (e.g. `FNIRSI DPS-150 / DPS-150P`) and **Connection link** (**USB WebSerial** or **Bluetooth LE (`ESP32-S3 OTG`)**), and pair your device (e.g. `Firefly-ESP-xxxx`).

   ![Browser Web Bluetooth pairing dialog showing Firefly-ESP-6D46 ready to pair](docs/guide/step-3-bluetooth-power-supply.webp)
   *Step 3 — Pair your wireless **ESP32-S3** Bluetooth bridge (or select a USB WebSerial port) to enable automated lock-in excitation.*

4. **Run lock-in acquisition & inspect the result maps** — Set voltage, current limit, modulation frequency (e.g. `3 V`, `20 mA`, `0.1 Hz`, `10 cycles`), and click **All-in-one: cold / check / integrate**. Firefly performs the cold reference, electrical spot check, harmonic lock-in fit, and displays the animated fundamental cycle, interactive Amplitude & Phase overlays, 9 diagnostic maps, and live thermal waveform trace:

   <details>
   <summary><strong>Click to expand full Advanced Mode application walkthrough screenshot</strong></summary>

   ![Full Firefly Advanced Mode application screenshot showing camera controls, lock-in setup, I-V check, reconstructed cycle, Amplitude/Phase overlays, 9 diagnostic maps, and thermal trace](docs/guide/step-4-application-overview.webp)
   *Step 4 — Complete Advanced Mode workflow from live acquisition and electrical check to harmonic overlays, diagnostic maps, and thermal time trace.*

   </details>

## Real Acquisition Example: Yellow LED with Series Resistor

Bundled under [`examples/yellow-led-3v/`](examples/yellow-led-3v/) and [`examples/yellow-led-2v/`](examples/yellow-led-2v/), these real T2S+ lock-in measurements (`0.1 Hz`, `10` cycles, `100 s`, driven by an FNIRSI DPS-150P) resolve both the series resistor and the yellow LED junction across a >10× electrical power span:

| Condition | Set / Measured Voltage | ON Power (`P_on`) | Frames | Peak Amplitude | Peak SNR (`Amp / SE`) | Pixels > SNR 10 |
| --- | --- | --- | --- | --- | --- | --- |
| **3.0 V** (above forward knee) | `3.00 V` / `2.946 V` (`13.83 mA`) | `40.75 mW` | `2509` | `11.53 ADC` | `130.1` | `323` |
| **2.0 V** (forward turn-on knee) | `2.00 V` / `1.980 V` (`1.92 mA`) | `3.74 mW` | `2508` | `0.64 ADC` | `7.81` | `0` (`109` > SNR 6) |

| Cold Reference & Phase-Lag Overlay (3.0 V / 40.8 mW) | Lock-in Amplitude & SNR (3.0 V / 40.8 mW) |
| :---: | :---: |
| ![Yellow LED 3.0 V cold reference and phase-lag overlay](web/led-study/tile-3v-cold-phase.png) | ![Yellow LED 3.0 V lock-in amplitude and SNR](web/led-study/tile-3v-amp-snr.png) |
| *Left: 1 s cold thermal reference. Right: cyclic phase-lag overlay separating the series resistor and LED junction.* | *Left: fundamental lock-in amplitude (`11.53 ADC` peak). Right: Amplitude / SE SNR (`130.1` peak).* |

![Yellow LED 2.0 V turn-on knee stretched amplitude and SNR](web/led-study/tile-2v-stretched-snr.png)
*2.0 V forward turn-on knee (`3.74 mW` ON power, `100 s` at `0.1 Hz`): contrast-stretched amplitude (left) and SNR map (right, peak SNR `7.81`).*

## Software

1. **Zero-install browser mode (Rust WebAssembly `firefly_wasm.wasm`, 52.4 KiB gzipped)** on **Windows/Linux/macOS Chrome & Edge**, **Android Chrome (`USB-C OTG`)**, and **iPadOS 17+ Safari (`USB-C`, Easy Mode 8-bit viewer)** with WebRTC UVC camera capture, a pure-Rust `wasm32-unknown-unknown` Web Worker lock-in & codec engine, direct **WebSerial** or wireless **ESP32-S3 USB-OTG (BLE / Wi-Fi)** and **Raspberry Pi Pico W / Pico 2 W (Wi-Fi WebSocket)** excitation bridges, and native `.f32.gz` + lossless `.webp`/`.png` files.
2. **Optional native Rust Local Camera Bridge (`firefly-bridge`, ~700 KB standalone executable, zero Python/FFmpeg)** on **Windows (Media Foundation + DirectShow)**, **Linux (V4L2)**, and **macOS (AVFoundation)** for lossless 16-bit `YUY2`/`YUYV` sensor capture and automatic internal mechanical shutter flat-field calibration. Running it once registers the `firefly://` custom URI scheme so Chrome/Edge at **`https://infrared.venti.blue/`** can launch and connect to it directly over `http://127.0.0.1:8765`.

## Software Screenshots

### Advanced Mode — Side-by-Side Amplitude & Phase Overlays (`yellow-led-3v`)
Interactive overlays over the cold reference with eye toggles, dual histogram limit sliders, inline Reset/Auto buttons, linked Stretch/Visibility ROIs, and lossless `WebP` / `.f32.gz` (`Raw`) export:

![Firefly Advanced Mode side-by-side Amplitude and Phase overlays on the Yellow LED 3.0 V dataset](docs/screenshots/lockin-yellow-led-overlay.png)

### Advanced Mode — 9-Map Lock-in Evaluation Strip (`yellow-led-3v`)
Three primary result maps (`Cold reference`, `Amplitude`, `Phase lag`) above a scrollable 6-map evaluation row (`Live minus cold`, `In-phase`, `Quadrature`, `Residual RMS`, `SNR`, `Baseline drift`) with synchronized hover/pinned crosshairs:

![Firefly 9-map Lock-in evaluation view showing primary maps and scrollable diagnostic strip](docs/screenshots/lockin-evaluation-maps.png)

### Easy Mode — Streamlined Live View & Recorded Image
Opens on first visit with one-click camera connect, live view, adjustable integration time (`1–100 s`), and an integrated Recorded Image panel with ROIs and colormap controls (shown in Demo Mode):

![Firefly Easy Mode live view and recorded image panel in Demo Mode](docs/screenshots/easy-mode.png)

### Standalone FNIRSI DPS-150P Power Supply & I-V Curve Tracer (`web/dps150.html`)
Direct WebSerial / wireless bridge voltage & current control, automated I-V curve tracing with resistance fitting, capacitance measurement, and CSV export (shown in Demo Mode):

![Firefly standalone FNIRSI DPS-150P WebSerial power supply and I-V curve tracer](docs/screenshots/dps150-standalone.png)

## Easy Mode, Advanced Mode, and Android USB-C Live View

Firefly opens in **Easy** mode on first visit and remembers your last selected tab.

- **Easy mode** shows **Connect camera**, live view, palette, rotation/flip, live averaging, live exponential integration (`1` to `64` frames with live SNR gain readout), **Save WebP**, **Record Image**, and **Raw (`.f32.gz`)** export.
- **Record Image** averages all live frames received during the selected integration time (1 to 100 s, default 5 s, minimum 10 frames) and displays the result with ROIs below the live view.
- **Live averaging** applies a rolling mean of 1 to 25 frames (default 3; 1 disables averaging). **Live integration (EWMA)** applies exponential frame integration (`alpha = 2 / (N + 1)`) for real-time noise reduction on handheld or USB-C setups. Display processing never alters recorded raw values.
- Both views apply a 3x3 median filter by default to suppress isolated hot pixels.
- Each image provides a **Fit / 1x / 2x / 4x / Full screen** size slider. Press `Esc` or click **Exit full screen** to exit full screen.
- **Advanced mode** runs lock-in demodulation entirely in the browser's Rust/WASM Web Worker and works both **with** and **without** the local camera bridge:
  - **Image Quality selector:** Choose **`Browser (8-bit WebRTC)`** (zero-install browser UVC), **`Local Bridge (16-bit + shutter)`** (lossless 16-bit YUY2 via `firefly-bridge` on `127.0.0.1:8765`), or **`Virtual PCB camera (Demo)`**.
  - **Excitation & Evaluation:** Controls serial/wireless excitation sources directly via **WebSerial**, **ESP32-S3 USB-OTG (BLE / Wi-Fi)**, or **Pico W WebSocket**, evaluates bundled `/examples/*` or uploaded `.f32.gz` files offline, and exports `.f32.gz` map stacks, lossless `.webp`/`.png` overlays, and looping **WebM** phase-cycle animations.
- **Android USB-C OTG mode (phones and tablets):** Connect the T2S+ camera to the USB-C port and open Firefly in Chrome for Android. Firefly decodes `256x192` or `256x196` UVC streams via WebCodecs (`NV12`/`I420`) or a universal 2D canvas luminance fallback, captures a 25-frame uniform flat-field reference (stored in IndexedDB per camera and pixel format), and enables live integration, multi-second frame recording, and lossless WebP / `.f32.gz` downloads without the vendor app.

### Recommended Browsers & Local Bridge

- **Desktop (Windows / Linux / macOS) — Google Chrome or Microsoft Edge (recommended):** Full WebCodecs UVC plane decoding (`NV12`/`I420`), **WebSerial** and **Web Bluetooth** for direct USB and wireless power-supply control, plus one-click connection to **`firefly-bridge`** (`127.0.0.1:8765`) for lossless 16-bit YUY2 capture and automatic shutter calibration.
- **USB-C iPad (iPadOS 17+) — Safari (Easy Mode 8-bit viewer):** Supports USB-C UVC 8-bit camera capture and offline `.f32.gz` / Demo Mode viewing. Safari on iPadOS does not support WebSerial, Web Bluetooth, or `ws://` from `https://`, so desktop Chrome/Edge is required for live hardware lock-in control.
- **Android (USB-C OTG) — Google Chrome** (e.g. LineageOS 24 with `ExternalCameraProvider`): Supports WebCodecs UVC capture and Web Bluetooth / Wi-Fi wireless bridges.
- **Note on Firefox:** Firefox works for offline `.f32.gz` / Demo Mode evaluation, but lacks WebSerial, Web Bluetooth, and raw WebCodecs camera planes, so Chrome or Edge is recommended for live hardware use.
- **Optional Local Camera Bridge (`firefly-bridge`):** Download the single-file binary for Windows, Linux, or macOS from GitHub Releases and run it once. It automatically registers the `firefly://` URI handler so clicking **Launch Bridge** inside Firefly starts `firefly-bridge` on `127.0.0.1:8765` and unlocks **Local Bridge (16-bit + shutter)** in both Easy Mode and Advanced Mode (no lens cap required).

## Demo Mode (No Hardware)

Click **Demo Mode** in the top header of `index.html` or `dps150.html` to run the full measurement and analysis pipelines without physical hardware:

- **Virtual PCB Camera (`256x192`, `25 Hz`):** Generates 16-bit raw frames with a T2S+-matched `~2.35 ADC` RMS per-pixel noise floor, `0.02 ADC/s` ambient drift, and a PCB emissivity background (FR-4 substrate, copper traces, IC packages, and mounting holes).
- **Two Phase-Resolved Hotspots:** Simulates a fast bare-die hotspot (`U1`, `tau = 80 ms`, ~`14 deg` lag at `0.5 Hz`) and a slow molded-package hotspot (`U2`, `tau1 = 450 ms`, `tau2 = 550 ms`, ~`92 deg` lag at `0.5 Hz`) heated by instantaneous electrical power `P(t) = V(t) * I(t)`.
- **Virtual Power Supply (`3.3 V`, `10 mA`):** Drives a simulated `330 Ohm` PCB load (`33 mW` ON power) and routes frames and electrical telemetry through the real live-view, frame-integration, Web Worker / Python lock-in, and curve-tracer pipelines.
- **Non-Destructive Simulation Watermark:** Renders a `"SIMULATED DEMO"` badge on live, recorded, and lock-in canvases, exported `.webp` and `.mp4` files, HTML reports, and electrical / I-V / capacitance plots while keeping raw float32 `.f32.gz` maps unmodified.

## Run Local Bridge from Source (Rust)

No Python, FFmpeg, or runtime dependencies are required. To build `firefly-bridge` locally from source (Windows, Linux, or macOS):

```bash
cd rust-bridge
cargo build --release
./target/release/firefly-bridge --web-dir ../web
```

1. On first launch, `firefly-bridge` binds to **`http://127.0.0.1:8765`** (with CORS + Private Network Access enabled for `https://infrared.venti.blue/`) and registers the **`firefly://`** custom URI scheme for your user account.
2. Open **`https://infrared.venti.blue/`** (or **`http://127.0.0.1:8765`**) in Chrome or Edge — Firefly automatically detects the running local bridge and enables **Local Bridge (16-bit + shutter)**.
3. On subsequent visits to **`https://infrared.venti.blue/`**, click **Launch Bridge** in the UI to start `firefly-bridge` via `firefly://start` without opening a terminal.

Pre-built binaries for Windows (`x64`), Linux (`x64`), and macOS (`arm64` / `x64`) are published automatically on [GitHub Releases](https://github.com/ventilator/firefly-irlit/releases/latest).

## Excitation Sources

Select the instrument in **Excitation source** before you click Connect.
Firefly verifies model identity before it enables any output.
Software limits reflect instrument capability and do not certify sample safety.
Always set sample-specific voltage and current limits, supervise active tests, and verify output OFF on the front panel when finished.

| Source | Interface | Browser WebSerial | Python Backend | Identity Check | Voltage Range | Current Limit | Max Mod. Freq. |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Keithley 2401 SMU | Serial (FTDI `0x0403`, 57600 8N1) | Yes | Yes | `MODEL 2401` | -20 to +20 V | 1 uA to 1 A | 5 Hz |
| Keysight EDU36311A CH1 | USB-TMC (PyVISA) | No (VISA) | Yes | `EDU36311A` | 0 to +6 V | 1 mA to 5 A | 5 Hz |
| Keysight E3640A | RS-232 (9600 8N2, DTR/DSR) | Yes | Yes | `E3640A` | 0 to +20 V | 3 A (<=8 V) / 1.5 A (>8 V) | 1 Hz |
| FNIRSI DPS-150 / DPS-150P | USB CDC (`2E3C:5740`, 115200 8N1) | Yes | Yes | `DPS-150` / `DPS-150P` | 0 to +30 V (<= Vin) | 1 mA to 5 A (150 W) | 1 Hz |
| Riden RD6006 / RD6006P (experimental) | USB Modbus RTU (115200, addr 1) | Yes | Yes | Model reg `60060-60065` | 0 to +60 V (<= Vin / 1.1) | 1 mA to 6 A | 1 Hz |
| PicoSwitch USB 5 V (experimental) | USB serial (`2E8A`, Firefly FW) | Yes | Yes | `Firefly,PicoSwitch,...` | Fixed ~5 V | 1 to 500 mA trip (unregulated) | 5 Hz |
| Virtual PCB Supply (Demo Mode) | In-memory (`330 Ohm` PCB bench) | Yes | Yes | `Firefly,VirtualPCB-330R,SIMULATED` | 0 to +20 V (`3.3 V` default) | 0.1 mA to 1 A (`10 mA @ 3.3 V`) | 5 Hz |

### FNIRSI DPS-150 / DPS-150P Standalone WebSerial Page (`web/dps150.html`)

Connect the DPS-150 / DPS-150P via its **Micro-USB** port (USB-C / barrel jack is power input only; no Bluetooth).
The standalone page provides:

- **Direct voltage and current source** with sliders, `1 V / 100 mA` safe defaults, buck-headroom and `LVP` input checks, and **Record `I(t)`** time-series plotting and CSV export.
- **I-V Curve Tracer** with power cap, automatic `nA / uA / mA / A` plot scaling, least-squares resistance fit (verified up to ~1 MOhm), and open-circuit detection.
- **Capacitance Mode** (constant-current charge, linear `dV/dt` fit, automatic zero-offset subtraction, and safe discharge).
- **Demo Mode** (`VirtualDps150`) to simulate a `330 Ohm` PCB load (`10 mA` at `3.3 V`) and a `1 mF` capacitor with `"SIMULATED DEMO"` plot watermarks when no USB supply is connected.
- **Reconnect / Auto-reconnect** for previously authorized WebSerial ports and **Light / Dark mode** with matching plot themes.

### Experimental Sources

- **Riden RD6006 / RD6006P:** Modbus RTU over USB; not yet verified on hardware.
- **PicoSwitch:** Raspberry Pi Pico / Pico 2 with INA226 (`0x40`) and a high-side switch on `GP15`. It does not regulate current; use an external series resistor. Install MicroPython and `firmware/pico/main.py` from the UI or with `python pico_flash.py install`. See [`firmware/pico/README.md`](firmware/pico/README.md).

## Acquisition Modes, Formats, and Architecture

- **Result map format (`maps.f32.gz`):** 16-byte `FFM1` binary header (`<4sIII`: `magic="FFM1"`, `uint32 channels`, `uint32 height`, `uint32 width`) followed by little-endian IEEE-754 `float32` `CYX` planes compressed with deterministic gzip. Decodes natively in browsers via `DecompressionStream("gzip")` (`web/f32-maps.js`) and in Python via `storage.decode_f32_gz`.
- **Image format (`.webp`):** Snapshots and overlays (`overlay.webp`, `amplitude.webp`, `phase.webp`) use lossless WebP.
- **Integrated Frames (default):** Saves `maps.f32.gz`, lossless `.webp` overlays, `session.json`, and `report.html` without raw frame stacks.
- **Debug:** Additionally saves every lossless 16-bit frame in Zarr under `output\`.
- **Bundled examples:** Three curated `maps.f32.gz` + `example.json` examples (`yellow-led-3v`, `yellow-led-2v`, `synthetic-pcb`) and `examples/index.json` live in [`examples/`](examples/README.md) (<= 10 MB total).
- **Modular layout:**
  - `drivers/` (`k2401.py`, `keysight.py`, `sources.py`, `dps150.py`, `virtual.py`) and `web/drivers/` (WebSerial + virtual counterparts and `web/source-catalog.json`).
  - `analysis/` (`harmonic_fit.py`, `hotspots.py`, `timing.py`), `web/lockin-math.js` + `web/lockin-worker.js` (parity-tested to `< 1e-5`), and `web/virtual-bench.js` + `web/watermark.js` (shared Demo Mode physics and simulation watermarks).
  - `lockin_service.py` (`LockInService` with condition-variable SSE notifications) and `camera_backends.py` (`DirectShowCameraBackend`, `V4L2CameraBackend`).

## Automated Tests & Offline Checks

Run offline unit and parity tests without hardware:

```powershell
.\.venv\Scripts\python.exe -m unittest discover -s tests -p "test_*.py"
node --test tests/*.test.mjs
```

Run headless Chrome end-to-end tests (touches no physical camera or SMU):

```powershell
# Standalone static Demo Mode E2E (runs without Python backend, or set THERMAL_URL to include backend check):
node tests\demo-browser.mjs
# With web_server.py running locally:
node tests\easy-mode-browser.mjs --layout-only
node tests\overlay-browser.mjs
```

The Python suite uses temporary data and mocked hardware. Scripts such as
`tests\live-camera.mjs` and `tests\sensitivity-series.py`
are hardware tools, **not** routine offline checks. Legacy migration/analysis
tools remain available for local archives; those archives are not in Git.

`tests\polarity-study.py` is a sample-specific hardware tool, not an offline
test: its explicit `--run-hardware` option performs four 300-second integrations
at 0.5 Hz, in order +4.2 V/10 mA, -4.2 V/10 mA, +4.2 V/20 mA,
-4.2 V/20 mA. Confirm the sample's reverse-voltage/current ratings first.
It uses fresh cold references, brief spot checks, Debug retention and verified
OFF between conditions; unresolved current stops without an automatic override.
`--evaluate output\<study-folder>` only rebuilds the local image-first comparison
from saved evidence. Fixed exploratory ROIs, common amplitude scales, measured
ON-power stability and timing/shutter warnings are retained in HTML and JSON.
One ordered run per condition cannot isolate polarity from power, drift or
sample-history effects. No recordings are published by the script.
For a separately authorized replacement-LED comparison, add `--20ma-only`
to omit both 10 mA conditions, and `--sample "Replacement LED and PCB package"`
to distinguish the new sample in session metadata and the comparison report.

Before publishing, review staged files: recordings, logs, environments,
credentials and generated exports do not belong in this repository. Only the
curated `examples` products and the documented info-page / README assets are included.

## Origin and License

Firefly is a clean import derived from [smicbee/IRLIT-Py-Thermal](https://github.com/smicbee/IRLIT-Py-Thermal), retaining upstream T2L/T2S+ and T3S camera driver attributions (Christoph Mair, DiminDDL, Angel-1024).
This software is licensed under the [GNU GPL v3](LICENSE).
The release version is defined in [`web/version.json`](web/version.json).

The [historical firefly icon](web/assets/README.md) is cropped from John Curtis's
*British Entomology*, plate 698 (1838 imprint; volume catalogued 1840), a
public-domain illustration. The original scan and source/rights attribution
are retained under `web\assets`.

