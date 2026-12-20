# Firefly ESP32-S3 USB-OTG Wireless Power-Supply Bridge

Wireless **Bluetooth LE (Nordic UART Service)** and **Wi-Fi WebSocket** bridge for controlling USB-serial laboratory power supplies (such as the **FNIRSI DPS-150 / DPS-150P**, **Riden RD6006**, **Keithley 2401**, **Keysight E3640A**, and **PicoSwitch**) directly from Firefly without a USB cable to the computer or tablet.

## No-Solder Hardware Selection (Single Built-In USB-C Port)

To use a board's **built-in USB-C receptacle** directly with a USB-OTG cable (zero soldering), pick an **ESP32-S3** board whose USB-C connector routes `D-` / `D+` straight to native **`GPIO19` / `GPIO20`** rather than through a UART bridge chip (`CP210x` / `CH34x`):

- **Seeed Studio XIAO ESP32S3** (single native USB-C on `GPIO19`/`GPIO20`, 8 MB Flash)
- **Waveshare ESP32-S3-Zero** / **ESP32-S3-Tiny** (single native USB-C on `GPIO19`/`GPIO20`, 4 MB Flash)
- **ESP32-S3 SuperMini** (single native USB-C on `GPIO19`/`GPIO20`, 4 MB Flash)
- **Adafruit QT Py ESP32-S3** (single native USB-C on `GPIO19`/`GPIO20`, 8 MB Flash)
- **Espressif ESP32-S3-USB-OTG** (dedicated USB-A Host + USB plug)

> **Why single-port `CP210x` / `CH34x` devkits cannot host OTG on that port:** On UART-bridge boards, the USB connector is wired only to the USB-to-UART IC (which is a USB *Device* only), not to the ESP32-S3's USB-OTG peripheral (`GPIO19`/`GPIO20`). Dual-USB `ESP32-S3-DevKitC-1` boards *do* work via their second connector labeled **`USB`** / **`OTG`**.

### Single-Port OTG Power-Splitter Wiring

Because a single USB-C port cannot simultaneously receive 5 V power from a wall adapter and act as a USB Host without a splitter, attach a standard **USB-C OTG Power Splitter ("Y-cable")**:

1. **USB-C Male plug** → ESP32-S3 native USB-C port (`GPIO19`/`GPIO20`)
2. **USB-C Female (Power / PD Charge leg)** → 5 V USB power adapter or power bank (powers both the ESP32-S3 and 5 V USB VBUS)
3. **USB-A Female (Host Data leg)** → USB cable to the power supply (e.g. FNIRSI DPS-150P `PC` port; connect 5–30 V DC/PD power to the DPS-150P `PD / DC IN` port as usual)

## Supported USB Power Supplies (Auto-Detected on Hot-Plug)

| Supply / Adapter | USB VID:PID | Bridge Driver | Default Line | Link-Loss Safety Interlock |
|---|---|---|---|---|
| **FNIRSI DPS-150 / DPS-150P** | `2E3C:5740` | `cdc-acm` | `115200 8N1`, `RTS=1` | Sends `REG_OUTPUT=0` (`F1 B1 DB 01 00 DC`) + unlocks local keys (`F1 C1 00 01 00 01`) |
| **Riden RD6006** | `1A86:7523` | `ch34x` | `115200 8N1` | Sends Modbus RTU `0x0012 = 0` (Output OFF) |
| **Keithley 2401 / Keysight E3640A** (FTDI / CP210x / Prolific / CH34x RS-232) | `0403:*`, `10C4:*`, `067B:*`, `1A86:*` | `ftdi` / `cp210x` / `pl2303` / `ch34x` | Configured dynamically by Firefly (`9600 8N1`) | Sends `:OUTP OFF` + `SYST:LOC` |
| **PicoSwitch** | `2E8A:*` | `cdc-acm` | `115200 8N1` | Sends `OUTP OFF` + `SYST:LOC` |

## Building & Flashing

Compile with [PlatformIO](https://platformio.org/) (targets universal `4 MB+` DIO Flash layout compatible with 4 MB, 8 MB, and 16 MB ESP32-S3 boards):

```bash
cd firmware/esp32-otg-bridge
pio run
```

Flash over USB when your native-USB ESP32-S3 board is plugged directly into your computer:

```bash
pio run -t upload
```

### Easy Re-Flashing on Single-USB-C Boards (`BOOT` Escape Hatch)

Once flashed, the firmware switches `GPIO19`/`GPIO20` into **USB-OTG Host** mode `1.2 s` after power-up. To re-flash over the same single USB-C port later:
- **Hold `BOOT` (`GPIO0`)** while plugging the board into your PC (keep held for ~1.5 seconds) — the firmware stays in **Safe USB Device Mode** (`USB_SERIAL_JTAG` active), **or**
- Send `{"cmd":"safe_boot"}` over Bluetooth LE (`6e400004-...`) before unplugging; the next boot automatically stays in PC USB mode.

## Wireless Connectivity

1. **Bluetooth LE (Zero Setup — Recommended First Step)**
   - Power the ESP32-S3; it immediately advertises as **`Firefly-ESP-XXXX`** with the Nordic UART Service (`6e400001-b5a3-f393-e0a9-e50e24dcca9e`).
   - In Firefly (**Advanced → Lock-in** or **DPS-150P Curve Tracer**), set **Connection link** to **`Bluetooth LE (Pico W / ESP32-S3)`** and click **Connect**.
   - Line baud rate and `DTR`/`RTS` are forwarded automatically via GATT control characteristic `6e400004-b5a3-f393-e0a9-e50e24dcca9e`.

2. **Wi-Fi WebSocket (`ws://<ip>/ws?token=...`, Optional for iPadOS / Safari)**
   - Provision Wi-Fi credentials wirelessly over BLE by writing JSON to `6e400004-b5a3-f393-e0a9-e50e24dcca9e`:
     ```json
     {"cmd":"wifi","mode":"sta","ssid":"YourNetwork","password":"YourPassword"}
     ```
   - Query `{"cmd":"wifi_info"}` over BLE to read the station IP and authenticated WebSocket URL (`ws://<ip>/ws?token=<csprng-token>`).
