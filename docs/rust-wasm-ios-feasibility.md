# Rust WebAssembly (`wasm32-unknown-unknown`) Zero-Agent Backend & Cross-Platform Hardware Architecture

## 1. Executive Summary

Yes — **Rust compiled to pure WebAssembly (`wasm32-unknown-unknown`)** cleanly replaces Firefly's Python numerical, codec, and image-processing backend inside the browser with **zero local Python/desktop agent**, shipping as a **131.5 KiB raw / 52.4 KiB gzipped** `.wasm` module (~500× smaller than a 25+ MB Pyodide bundle) that achieves **`< 1e-5` numerical parity** with `analysis/*` and processes `256×192` lock-in frames at **0.209 ms/frame (4,780 fps — 0.52% of a 25 Hz frame budget)**.

However, **WebAssembly runs inside the browser sandbox** and cannot create raw USB, serial, or UVC kernel handles on its own. Hardware compatibility therefore depends on each platform's browser I/O surface:

1. **Recent USB-C iPad (iPadOS 17+, Safari / WebKit):**
   - **USB-C Thermal Camera (`T2S+`):** Works natively via `navigator.mediaDevices.getUserMedia` (`AVCaptureDeviceTypeExternal` added in iPadOS 17) through Firefly's hardened `<video playsinline>` + 2D `<canvas>` 8-bit luminance pipeline.
   - **Excitation Power Supply:** Standard Safari / WebKit on iPadOS omits WebSerial (`navigator.serial`), WebUSB (`navigator.usb`), and Web Bluetooth (`navigator.bluetooth`). Zero-agent lock-in excitation on iPadOS requires a **Wi-Fi WebSocket** hardware bridge.
2. **Windows & Linux Desktop Browsers:**
   - **Chromium (Chrome / Edge):** Full native support — raw 16-bit `NV12`/`I420` `VideoFrame` sensor words, UVC Extension Unit (`zoom = 0x8004`) raw-sensor switch, direct **WebSerial** PSU control, plus Pico W Wi-Fi WebSocket support.
   - **Firefox / WebKit Desktop:** 8-bit `<canvas>` UVC capture + Rust WASM lock-in + Pico W Wi-Fi WebSocket PSU control.
3. **Android Test Targets (`Google Pixel 8` & `LineageOS 24`, Chrome for Android):**
   - **Stock `Google Pixel 8`:** Google's factory Pixel build omits AOSP `ExternalCameraProvider` from the camera HAL, so Chrome `getUserMedia` **does not enumerate external USB-C UVC cameras** on stock Pixel OS. Excitation PSU control works without a desktop agent via **WebUSB CDC**, **Web Bluetooth**, or **Pico W Wi-Fi WebSocket** (`navigator.serial` WebSerial is absent on Android Chrome).
   - **`LineageOS 24`:** Supports external USB-C UVC cameras in Chrome `getUserMedia` when built with `CONFIG_USB_VIDEO_CLASS=y` and AOSP `android.hardware.camera.provider@2.4-external-service` (`ExternalCameraProvider`) enabled in the device tree, alongside WebUSB CDC, Web Bluetooth, and Pico W Wi-Fi WebSocket PSU control.

To unify excitation hardware across **iPadOS 17+**, **Android (`Pixel 8` / `LineageOS 24`)**, and **Windows/Linux** with zero desktop software, this branch implements `WebSocketSerialPort` (`web/drivers/ws-serial-port.js`) and defines a **3-tier Raspberry Pi Pico W / Pico 2 W wireless bridge architecture**.

---

## 2. Target Platform & Browser Capability Matrix

*(Scope note: Recent USB-C iPads on iPadOS 17+, Windows/Linux desktop browsers, and Android targets `Google Pixel 8` + `LineageOS 24` are targeted.)*

| Capability | Windows / Linux (Chrome, Edge) | Recent USB-C iPad (iPadOS 17+, Safari / WebKit) | Android: Stock `Google Pixel 8` (Chrome) | Android: `LineageOS 24` (Chrome) |
| :--- | :--- | :--- | :--- | :--- |
| **Zero-Agent Rust WASM Backend** (`firefly_wasm.wasm` in Web Worker) | Supported (native WASM + SIMD) | Supported (WebKit WASM JIT + module Worker) | Supported (V8 WASM) | Supported (V8 WASM) |
| **USB-C `T2S+` UVC Camera in `getUserMedia`** | Supported (`256×192` / `256×196`) | Supported via `AVCaptureDeviceTypeExternal` (use powered USB-C hub if port current-limits) | **Blocked by OS HAL** (stock Pixel OS omits AOSP `ExternalCameraProvider`) | **Supported** when `CONFIG_USB_VIDEO_CLASS` + `ExternalCameraProvider` are enabled in build |
| **16-bit Raw Sensor Words (`NV12` planes + UVC `0x8004`)** | Supported (`MediaStreamTrackProcessor` + `applyConstraints({ zoom: 0x8004 })`) | Not exposed by WebKit (`VideoFrame` is opaque GPU texture; no UVC XU zoom) -> **8-bit camera-NUC luminance fallback** | N/A in `getUserMedia` on stock OS | 8-bit `NV12`/`I420` `VideoFrame` or `<canvas>` luminance (Chrome Android omits UVC `0x8004` zoom) |
| **`navigator.serial` (WebSerial)** | Supported (native CDC / UART) | Absent in WebKit | Absent on Android Chrome | Absent on Android Chrome |
| **`navigator.usb` (WebUSB)** | Supported | Absent in WebKit | Supported (USB CDC / vendor class) | Supported (USB CDC / vendor class) |
| **`navigator.bluetooth` (Web Bluetooth BLE)** | Supported | Absent in standard Safari / WebKit | Supported | Supported |
| **Wi-Fi WebSocket (`WebSocketSerialPort`)** | Supported (`ws://` on LAN HTTP or `wss://`) | **Primary PSU / Bridge Transport** (`ws://` via Pico W HTTP origin or `wss://`) | Supported | Supported |
| **Lossless Scientific Export (`.f32.gz` + Lossless Image)** | `.f32.gz` + Lossless `VP8L` `.webp` / `.png` | `.f32.gz` (Rust WASM `miniz_oxide`) + **Lossless `.png`** (WebKit lossy `VP8 ` WebP rejected) | `.f32.gz` + Lossless `VP8L` `.webp` / `.png` | `.f32.gz` + Lossless `VP8L` `.webp` / `.png` |

---

## 3. What Rust WASM Solves vs Browser Sandbox Realities

### 3.1 Responsibilities Moved from Python into `rust-wasm` (`firefly_wasm.wasm`)

| Subsystem | Python Module | Rust WASM Module (`rust-wasm/src/`) | Advantage over Python Agent / JS |
| :--- | :--- | :--- | :--- |
| **Streaming Cold Reference** | `lockin_service.py` | `harmonic.rs` (`ColdAccumulator`) | Exact `f64` Welford/sum-of-squares noise floor & linear drift without retaining frame stacks in RAM. |
| **Online Lock-in Solver** | `analysis/harmonic.py` (`HarmonicFit`) | `harmonic.rs` (`HarmonicFit`, 4×4 Gauss-Jordan in `f64`) | Solves `[sin, cos, 1, t_norm]` normal equations across 49,152 pixels in **12.06 ms** (`< 1e-5` parity with NumPy). |
| **Hotspot Peak Finder & Timing QA** | `analysis/hotspots.py` | `hotspots.rs` (`find_hotspots`, `timing_quality`) | Separable `[1,2,1]/4` Gaussian blur, exact MAD noise floor, and 8-connected component BFS in native linear memory. |
| **Raw / 8-bit Frame Decoding & Spatial Filters** | `camera_backends.py` / `web/decoder.js` | `decoder.rs` (`NV12`/`I420` 16-bit & 8-bit, `RGBA`/`BGRA` Rec.601, flat-field, 19-swap 3×3 median, `±256` high-byte unwrap) | **3.55× faster** 3×3 median filter than JS (`0.720 ms` vs `2.554 ms`) with zero GC pauses. |
| **`FFM1` `.f32.gz` & Lossless PNG Codecs** | `storage.py` (`gzip`, `Pillow`) | `codec.rs` (`miniz_oxide` pure-Rust RFC 1952 gzip + CRC32 + lossless RGBA PNG encoder) | Deterministic `.f32.gz` & true lossless `.png` independent of Safari `CompressionStream` or `<canvas>` quirks. |

### 3.2 WebKit / iPadOS 17+ Pitfalls Identified and Fixed on This Branch

1. **WebKit Lossy WebP Masquerading as Lossless (`web/f32-maps.js`):**
   - Calling `canvas.toDataURL("image/webp", 1.0)` on Chromium produces a lossless `VP8L` chunk, whereas WebKit encodes a **lossy YUV 4:2:0 `VP8 ` bitstream** even at quality `1.0`, silently altering scientific overlay pixel values and alpha edges.
   - **Fix:** Added `isLosslessWebpDataUrl()` to inspect the RIFF/WebP fourCC header (`RIFF....WEBPVP8L`). Any lossy `VP8 ` output is rejected automatically in favor of lossless `image/png` (plus `wasm_encode_rgba_png` in `rust-wasm/src/codec.rs`).
2. **Opaque GPU `VideoFrame` on iPadOS Safari (`web/app.js`):**
   - iPadOS 16.4+ defines `window.VideoFrame`, so `new VideoFrame(video)` succeeds, but for external UVC cameras `frame.format` can be `null` or `frame.copyTo()` throws `NotSupportedError`.
   - **Fix:** Hardened the capture loop in `web/app.js` with `video.readyState >= 2` gating, `loadedmetadata` readiness wait, and a `try/catch` around `VideoFrame` plane extraction that falls back seamlessly to `<canvas willReadFrequently>` `getImageData()` 8-bit luminance.
3. **iPadOS Safari Async Download Sheet & `.f32.gz` File Picker (`web/*.js`, `web/index.html`):**
   - Revoking `Blob` object URLs after `1000 ms` races iPadOS Safari's "Do you want to download...?" confirmation sheet, resulting in empty/failed saves. Extended `URL.revokeObjectURL` cleanup to `60000 ms` across all export paths and broadened `#li-file-f32` `accept=".gz,.f32.gz,application/gzip,application/x-gzip,application/octet-stream"` so iPadOS Files does not gray out `.f32.gz` archives.

---

## 4. Unified Raspberry Pi Pico W / Pico 2 W Wireless Bridge Architecture

To keep the bill of materials minimal, reuse Firefly's existing `firmware/pico/` codebase, and leverage deterministic RP2040 / RP2350 hardware peripherals (**hardware PWM**, **PIO state machines**, and **Pico-PIO-USB**), **Raspberry Pi Pico W / Pico 2 W** (`CYW43439` 2.4 GHz Wi-Fi) is selected over ESP32 as the single wireless hardware family across three progressive operating tiers:

```mermaid
flowchart LR
  subgraph Client["Zero-Agent Browser (iPadOS 17+ Safari / LineageOS 24 / Desktop)"]
    UI["Firefly PWA + UI\n(web/app.js)"]
    WASM["Web Worker\nfirefly_wasm.wasm (52.4 KiB gz)"]
    WS["WebSocketSerialPort\n(web/drivers/ws-serial-port.js)"]
    UI <--> WASM
    UI <--> WS
  end

  UVC["T2S+ USB-C Thermal Camera"] -- "USB-C UVC\n(getUserMedia)" --> UI

  subgraph Bridge["Raspberry Pi Pico W / Pico 2 W (Optional Tiers 2 & 3)"]
    WIFI["CYW43439 Wi-Fi STA/AP (/ws)\n+ Simultaneous BLE NUS"]
    PWM["RP2040/RP2350 GPIO / Switch\n+ µs Timestamp Capture"]
    USBH["TinyUSB / Pico-PIO-USB\nFull-Speed USB Host (C FW)"]
    WIFI <--> PWM
    WIFI <--> USBH
  end

  WS <== "Wi-Fi ws://<lan-ip>/ws (iPadOS/All)\nor BLE NUS Firefly-Pico-xxxx" ==> WIFI
  PWM --> T2A["Tier 2A: Direct 3.3 V GPIO\n(~2 mA Current-Limited DUT Excitation)"]
  PWM --> T2B["Tier 2B: PicoSwitch MOSFET\n+ INA226 Monitor (up to 0.5 A)"]
  USBH --> T3["Tier 3: External USB PSU\n(FNIRSI DPS-150P / SCPI / RD6006)"]
```

### Zero-Agent Browser Flashing & One-Click Wi-Fi STA / BLE Provisioning (`web/pico-flash-browser.js`)
To avoid any Wi-Fi network switching during bench work, `firmware/pico/main.py` (v0.2.0) and `web/pico-flash-browser.js` provide a complete 3-step browser setup directly inside `#li-pico-panel`:
1. **Step 1 — Flash MicroPython UF2 (`showDirectoryPicker`):** Bundles official wireless `RPI_PICO_W-20260824-v1.29.0.uf2` (`RP2040_W`) and `RPI_PICO2_W-20260824-v1.29.0.uf2` (`RP2350_W`) alongside non-wireless images under `/firmware/pico/`, verifies `INFO_UF2.TXT` + WebCrypto SHA-256, and writes directly to the BOOTSEL volume (with verified `.uf2` download fallback).
2. **Step 2 — Install `main.py` via WebSerial Raw REPL:** Enters MicroPython raw REPL over USB (`VID 0x2E8A`), chunks `firmware/pico/main.py`, verifies its SHA-256 digest on-board, renames atomically to `main.py`, soft-resets, and confirms `*IDN?`.
3. **Step 3 — Provision Wi-Fi STA/AP + BLE via USB (`SYST:NET:CFG` / `SYST:NET:STAT?`):** Sends `{wifiMode: "sta", ssid, password, ble: true}` over USB WebSerial, saves `wifi.json` on the Pico W, joins the user's existing LAN Wi-Fi, starts simultaneous **BLE Nordic UART Service (`6e400001-b5a3-f393-e0a9-e50e24dcca9e`, `Firefly-Pico-<uid4>`)** + **port 80 HTTP & RFC 6455 WebSocket (`/ws`)**, and auto-populates `ws://<ip>/ws` in Firefly:
   - **Windows / Linux / Android Chrome:** Connect directly via **Bluetooth (BLE)** (`BleSerialPort`, `web/drivers/ble-serial-port.js`) OR **Wi-Fi (`ws://<lan-ip>/ws`)** with **zero Wi-Fi switching**.
   - **iPadOS 17+ Safari:** Because WebKit omits `navigator.bluetooth`, iPadOS connects to `ws://<lan-ip>/ws` on the **same Wi-Fi network** (also **zero Wi-Fi switching** once STA is provisioned!).

### Tier 1 — No Bridge Attached (Standalone Camera + In-Browser Rust WASM)
- **Hardware:** `T2S+` USB-C camera plugged directly into a recent USB-C iPad (iPadOS 17+), `LineageOS 24` device, Windows PC, or Linux PC (no Pico W required).
- **Capabilities:**
  - Real-time thermal view with 3×3 median filtering and 25-frame uniform flat-field subtraction (persisted in IndexedDB).
  - Exponential live integration (`1–64` frames with live SNR gain readout) and multi-second boxcar integration (`Record Image`, `1–100 s`).
  - Full Hardware-Free **Demo Mode** (`VirtualPcbBench`) and offline re-evaluation of saved `.f32.gz` lock-in captures via `firefly_wasm.wasm`.

### Tier 2 — Low-Cost Direct Pico I/O or PicoSwitch Hardware-Timed Excitation
- **Hardware:**
  - **Tier 2A (Zero-extra-BOM GPIO excitation):** Bare Raspberry Pi Pico W / Pico 2 W (~$6–$7) driving the DUT through a 3.3 V GPIO pin and series current-limiting resistor (e.g., `1.5 kΩ` -> **~2.2 mA swing**, `~3–7 mW` dissipated in a low-ohmic short/rail) — sufficient to localize IC die/package micro-shorts via lock-in thermography without risking board damage.
  - **Tier 2B (`PicoSwitch` FET + `INA226` stage):** Existing `firmware/pico` high-side MOSFET switch + I²C `INA226` voltage/current/power sensor + hardware overcurrent latch up to `2.5 A`.
- **Jitter-Free Phase Synchronization:**
  - Rather than toggling `OUTP ON`/`OFF` from browser `setTimeout` ticks over Wi-Fi (which would inject `5–40 ms` of 802.11 packet jitter), the RP2040/RP2350 **hardware PWM / repeating hardware timer** toggles the excitation pin autonomously at exact `f_lockin` (`0.05–5 Hz`).
  - On each rising/falling edge, the Pico W captures `time_us_64()` and emits an out-of-band WebSocket text frame:
    ```json
    {"type":"phase-sync","edge":"rising","t_us":1250000,"freq_hz":0.5,"v_meas":4.98,"i_meas":0.0152}
    ```
  - `WebSocketSerialPort` (`web/drivers/ws-serial-port.js`) demultiplexes JSON control telemetry to `onControlMessage` while keeping raw binary/SCPI WebSocket frames on the `ReadableStream` byte channel.

### Tier 3 — High-Power External USB Power Supply Host
- **Hardware & OTG Cable Caveat (see SVG wiring diagrams in `web/info.html#wiring`):** The **same** Pico W / Pico 2 W running **C / TinyUSB Full-Speed Host** (`12 Mbps`) via either:
  - **TinyUSB Host (`tusb_host`) + Powered Micro-USB OTG Y-Cable:** Note that a plain passive `Micro-USB -> USB-A female (Buchse)` OTG adapter is **not** sufficient on its own because the Pico's onboard Schottky diode `D1` blocks `VSYS -> VBUS` and the DPS-150P `PC` port supplies 0 V; a **powered OTG Y-cable** feeds 5 V to both the Pico W and the USB-A socket with zero soldering.
  - **`Pico-PIO-USB` Dual-Port Breakout:** Bit-banged Full-Speed USB Host on `GP16`/`GP17` (via `22 Ω` series resistors) + `VBUS (Pin 40)` + `GND (Pin 38)` to a `USB-A female (Buchse)` breakout, leaving the native Micro-USB port available for 5 V power and USB diagnostics. (Note: DPS-150P still requires 5–30 V upstream power on its `PD / DC IN` port to prevent `LVP`.)
- **Supported Supplies:** Enumerates USB CDC-ACM and USB-UART (`CH340`, `CP210x`, `FT232`) supplies directly — including **FNIRSI DPS-150 / DPS-150P** (binary framing), **Keithley 2400/2401** (SCPI via USB-RS232), **Agilent E3640A**, and **Riden RD6006** (Modbus RTU).
- **Browser Transparency:** Because `WebSocketSerialPort` implements the exact `{ readable, writable, open, close }` `SerialByteChannel` contract expected by `SerialLineTransport` and `Dps150Serial`, **all five existing browser PSU drivers (`web/drivers/*`) work unmodified over Wi-Fi** on iPadOS 17+, Pixel 8, LineageOS 24, and desktop browsers (`?ws=ws://192.168.4.1/ws` or `localStorage["firefly.wsBridgeUrl"]`).

### Solving iPadOS Safari Mixed Content (`https://` -> `ws://`) Without Local Certs
Standard Safari on iPadOS blocks cleartext `ws://192.168.x.x` connections when Firefly is loaded from an `https://` origin, and does not expose Web Bluetooth in Safari. Two clean deployment modes avoid desktop agents:
1. **Pico W Self-Hosted Static App (Recommended Field / Lab AP or LAN Mode):** Firefly's entire static `web/` bundle **including `firefly_wasm.wasm` (52.4 KiB gzipped)** fits comfortably in `< 250 KiB` of the Pico W / Pico 2 W's 2 MB / 4 MB onboard flash. Serving Firefly from `http://192.168.4.1/` (SoftAP) or `http://firefly-pico.local/` (LAN STA) makes `ws://192.168.4.1/ws` **same-origin**, avoiding Mixed Content blocks while keeping Safari `getUserMedia` camera access available (or cached via PWA Service Worker). `WebSocketSerialPort` detects `https:` + `ws://` mismatches and surfaces an explicit remediation message.
2. **Intranet TLS (`wss://`):** When Firefly is launched from an `https://` static hosting URL (such as GitHub Pages), terminating `wss://` on the local network / Pico TLS stack (`mbedTLS` on RP2350 Pico 2 W) satisfies Mixed Content natively.

---

## 5. Rust WASM Prototype Architecture & Measured Benchmarks

### 5.1 Crate & Integration Layout
- **`rust-wasm/`** (`Cargo.toml`, `crate-type = ["cdylib", "rlib"]`, `opt-level = 3`, `lto = true`, `codegen-units = 1`, `strip = "symbols"`, sole dependency `miniz_oxide = "0.8"`):
  - `src/harmonic.rs`: `ColdAccumulator` and `HarmonicFit` (`f64` normal equations, `4×4` Gauss-Jordan solver, 7 float32 output maps, `UncertaintySummary`).
  - `src/hotspots.rs`: `find_hotspots` (3×3 separable blur, exact MAD noise floor, 8-connected BFS peak clustering) and `timing_quality`.
  - `src/decoder.rs`: `NV12`/`I420` 16-bit & 8-bit decoders, `RGBA`/`BGRA` Rec.601 decoder, `flat_field`, 19-comparator 3×3 `median_filter_3x3` with exact border sorting, and `unwrap_high_byte`.
  - `src/codec.rs`: `FFM1` `.f32.gz` gzip encoder/decoder (RFC 1952 + IEEE CRC32) and lossless RGBA PNG encoder.
  - `src/lib.rs`: Zero-bindgen C-ABI exports (`wasm_*`) sharing WASM linear memory directly with JS `Float32Array` / `Uint8Array` views.
- **Browser Integration (`web/`):**
  - `web/wasm/firefly_wasm.wasm`: Precompiled release binary (**134,683 B raw / 53,637 B gzipped**).
  - `web/wasm-backend.js`: Universal ESM loader (`WebAssembly.instantiateStreaming` in browsers + `fs.readFile` in Node tests) and typed-array session wrapper.
  - `web/lockin-worker.js`: Automatically initializes `FireflyWasmBackend` on worker startup with serialized FIFO RPC dispatch and transparent fallback to `web/lockin-math.js` if `.wasm` loading is unavailable.
  - `web/f32-maps.js`: Uses Rust WASM synchronous `.f32.gz` codec when registered + `VP8L` lossless WebP verification / lossless PNG fallback.
  - `web/drivers/ws-serial-port.js`: `WebSocketSerialPort` + `resolveBridgeWsUrl()` wired into `connectWebSerialSource()`.

### 5.2 Rebuilding `firefly_wasm.wasm`
```powershell
rustup target add wasm32-unknown-unknown
cargo build --manifest-path rust-wasm\Cargo.toml --target wasm32-unknown-unknown --release
Copy-Item rust-wasm\target\wasm32-unknown-unknown\release\firefly_wasm.wasm web\wasm\firefly_wasm.wasm -Force
```

### 5.3 Measured Size, Parity, and `256×192` @ 25 Hz Throughput (`Node v24`)

| Metric (`256×192` = 49,152 pixels) | Rust WASM (`firefly_wasm.wasm`) | Pure JS (`web/*.js`) | Speedup / Budget |
| :--- | :--- | :--- | :--- |
| **Artifact Size (Raw / Gzipped)** | **134,683 B (131.5 KiB) / 53,637 B (52.4 KiB)** | — | ~500× smaller than Pyodide (~25 MB) |
| **`HarmonicFit` Per-Frame Accumulation (`runFrame`)** | **0.209 ms / frame (4,780 fps)** | 0.356 ms / frame (2,809 fps) | **1.70× faster** (**0.52%** of 40 ms @ 25 Hz budget) |
| **`evaluate` (49,152 4×4 Solves + 7 Maps + Hotspots)** | **12.06 ms** | 25.82 ms | **2.14× faster** |
| **`3×3` Median Filter (`medianFilter3x3`)** | **0.720 ms / frame** | 2.554 ms / frame | **3.55× faster** |
| **Numerical Parity vs Python `analysis/*` & JS** | **Max abs diff `< 1e-5`** across all 7 maps, `uncertainty`, `hotspots`, and `timingQuality` | `< 1e-5` | Verified across `60/60` automated tests (`node --test`) |
