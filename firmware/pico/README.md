# PicoSwitch Firmware (Experimental)

This directory contains the firmware and MicroPython images for the Firefly PicoSwitch excitation source.
Refer to the main `README.md` for wiring, safety notes, and installation steps.
This firmware is not yet verified on hardware.

## Files

| File | Description |
| --- | --- |
| `main.py` | Firefly PicoSwitch v0.2.0 MicroPython firmware (USB CDC + BLE NUS + Wi-Fi STA/AP WebSocket `/ws`, GPL v3). |
| `RPI_PICO_W-20260824-v1.29.0.uf2` | MicroPython 1.29.0 for Raspberry Pi Pico W (RP2040 + CYW43439 Wi-Fi / BLE). |
| `RPI_PICO2_W-20260824-v1.29.0.uf2` | MicroPython 1.29.0 for Raspberry Pi Pico 2 W (RP2350 Arm + CYW43439 Wi-Fi / BLE). |
| `RPI_PICO-20260824-v1.29.0.uf2` | MicroPython 1.29.0 for non-wireless Raspberry Pi Pico (RP2040). |
| `RPI_PICO2-20260824-v1.29.0.uf2` | MicroPython 1.29.0 for non-wireless Raspberry Pi Pico 2 (RP2350, Arm). |
| `MICROPYTHON-LICENSE.txt` | MicroPython MIT license for the bundled UF2 images. |

## Bundled UF2 Checksums

These UF2 files are unmodified upstream downloads for offline workstations and static browser deployments (`/firmware/pico/<file>`). Because the RP2040 and RP2350 ROM bootloaders report identical `INFO_UF2.TXT` Board-IDs for wireless (`W`) and non-wireless boards, the browser flasher defaults to the wireless (`_W`) UF2 with a checkbox to select non-wireless boards.

| Target Key | Source | SHA-256 |
| --- | --- | --- |
| `RP2040_W` | <https://micropython.org/resources/firmware/RPI_PICO_W-20260824-v1.29.0.uf2> | `f918c0a082c6daf53e27998b7f990ba5f065db2e298b21a34024532a20786794` |
| `RP2350_W` | <https://micropython.org/resources/firmware/RPI_PICO2_W-20260824-v1.29.0.uf2> | `c49c7ed93eb7eeaaa78436b17bd4329e5d4ccbaebc1e79503ad75e0a29c4530e` |
| `RP2040` | <https://micropython.org/resources/firmware/RPI_PICO-20260824-v1.29.0.uf2> | `e1160e602e277d85920adb5fe741435edccba9ba6ecadc85fdab75252eeff4e9` |
| `RP2350` | <https://micropython.org/resources/firmware/RPI_PICO2-20260824-v1.29.0.uf2> | `6bfc5d110f293870f60150468dfeec8aec5323b57415a0b9a86e6c334e876e93` |

Both `pico_flash.py` and `web/pico-flash-browser.js` verify the SHA-256 checksum before writing any UF2 image.
When you update MicroPython, replace the UF2 files and update `UF2_IMAGES` in `pico_flash.py`, `web/pico-flash-browser.js`, and the table above.

## Browser-Only Flashing & Wireless Provisioning (No Local Python Agent)

In Chrome or Edge on Windows/Linux, select **Raspberry Pi Pico / Pico W** in the Lock-In panel and open **Pico / Pico W flasher & wireless setup**:
1. **1. Flash MicroPython (BOOTSEL):** Hold `BOOTSEL` while plugging in the Pico W and pick the `RPI-RP2` / `RP2350` drive via the browser File System Access dialog (SHA-256 verified before copy; verified `.uf2` download fallback if unsupported).
2. **2. Install Firefly firmware:** Uploads `firmware/pico/main.py` over WebSerial MicroPython raw REPL, verifies its SHA-256 digest on-board, renames to `main.py`, soft-resets, and checks `*IDN?`.
3. **3. Configure Wi-Fi & BLE via USB:** Sends `SYST:NET:CFG` over USB WebSerial so the Pico W joins your existing Wi-Fi (`sta` mode — no Wi-Fi network switching needed on iPadOS Safari or desktop!) and/or advertises Bluetooth LE NUS (`Firefly-Pico-<uid4>`), persists `wifi.json`, and reports the assigned `ws://<ip>/ws` URL via `SYST:NET:STAT?`.

## USB / BLE / WebSocket Serial Command Set

Terminate each command with a newline character (`\n`). Identical framing works over USB CDC, BLE Nordic UART Service (`6e400001-b5a3-f393-e0a9-e50e24dcca9e`), and Wi-Fi WebSocket (`ws://<ip>/ws` on port 80).

| Command | Effect / Reply |
| --- | --- |
| `*IDN?` | Returns `Firefly,PicoSwitch,<unique id>,<firmware version>`. |
| `*RST`, `*CLS` | Opens the switch, clears trips, or clears the error queue. |
| `OUTP ON\|OFF`, `OUTP?` | Arms or disarms the switch (`OFF` always opens the switch). `ON` fails if the INA226 is absent or a trip is latched. |
| `VOLT <v>`, `VOLT?` | `0` opens the switch; `> 0` closes the switch when armed. Replies `5.000` when closed, `0.000` when open. |
| `CURR <a>`, `CURR?` | Sets the over-current trip level (0.001 to 0.8 A; Firefly limits this to 0.5 A). |
| `MEAS?` | Returns `<bus volts>,<amperes>` from the INA226 sensor. |
| `OUTP:PROT:TRIP?`, `OUTP:PROT:CLE` | Queries or clears the latched trip state (clear only while switch is open). |
| `SYST:NET:CFG <json>` | Saves `wifi.json` (`wifiMode`: `"sta"\|"ap"\|"off"`, `ssid`, `password`, `ble`: `true\|false`) and applies wireless settings live (standard SCPI no-reply write; check `SYST:ERR?`). |
| `SYST:NET:STAT?` | Returns single-line JSON `{wifiMode, connected, ssid, ip, wsUrl, bleEnabled, bleName}` (never echoes passwords). |
| `SYST:ERR?` | Returns `0,"No error"` or the oldest error entry. |

Press Ctrl-C to open the switch and stop the firmware (MicroPython REPL).
Reset or power-cycle the board to restart the firmware.

## Pin Assignments

- `GP15`: High-side switch enable (active high).
- `GP4` / `GP5`: I2C0 SDA / SCL to INA226 at address `0x40`.
- Onboard LED: Mirrors the switch state.
