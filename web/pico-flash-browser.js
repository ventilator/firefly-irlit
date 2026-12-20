// Zero-agent browser flasher, MicroPython RawRepl installer, and USB WebSerial Wi-Fi/BLE
// provisioner for Raspberry Pi Pico / Pico W / Pico 2 / Pico 2 W.
//
// Works 100% client-side from static hosting (GitLab Pages / PWA / localhost) with zero local
// desktop service:
//   Step 1: Flash official MicroPython v1.29.0 UF2 (Pico W / Pico 2 W wireless by default) onto a
//           BOOTSEL USB drive via File System Access API (`showDirectoryPicker`) with `INFO_UF2.TXT`
//           chip detection and WebCrypto SHA-256 verification, or verified direct download fallback.
//   Step 2: Upload `firmware/pico/main.py` over WebSerial MicroPython raw REPL, verify SHA-256
//           on-board, rename to `main.py`, soft-reset, and confirm `*IDN?`.
//   Step 3: Send `SYST:NET:CFG {...}` and poll `SYST:NET:STAT?` over WebSerial to join existing
//           Wi-Fi (STA) or start an Access Point (AP) and enable BLE Nordic UART Service.

import { SerialByteChannel, sleep } from "./drivers/serial-line.js";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });

export const PICO_VID = 0x2E8A;
export const MICROPYTHON_VERSION = "1.29.0";
export const BUNDLED_FIRMWARE_VERSION = "0.2.0";
export const RAW_REPL_CHUNK = 256;

export const UF2_IMAGES = {
  RP2040: {
    file: "RPI_PICO-20260824-v1.29.0.uf2",
    sha256: "e1160e602e277d85920adb5fe741435edccba9ba6ecadc85fdab75252eeff4e9",
  },
  RP2040_W: {
    file: "RPI_PICO_W-20260824-v1.29.0.uf2",
    sha256: "f918c0a082c6daf53e27998b7f990ba5f065db2e298b21a34024532a20786794",
  },
  RP2350: {
    file: "RPI_PICO2-20260824-v1.29.0.uf2",
    sha256: "6bfc5d110f293870f60150468dfeec8aec5323b57415a0b9a86e6c334e876e93",
  },
  RP2350_W: {
    file: "RPI_PICO2_W-20260824-v1.29.0.uf2",
    sha256: "c49c7ed93eb7eeaaa78436b17bd4329e5d4ccbaebc1e79503ad75e0a29c4530e",
  },
};

export function bootselChipFromInfo(infoText) {
  if (typeof infoText !== "string") return null;
  if (infoText.includes("RP2350")) return "RP2350";
  if (infoText.includes("RPI-RP2") || infoText.includes("Raspberry Pi RP2")) return "RP2040";
  return null;
}

export function resolveUf2ImageKey(baseChip, wireless = true) {
  const normalized = baseChip === "RP2350" ? "RP2350" : "RP2040";
  return wireless ? `${normalized}_W` : normalized;
}

export async function sha256Hex(bytes, subtle = globalThis.crypto?.subtle) {
  if (!subtle || typeof subtle.digest !== "function") {
    throw new Error("WebCrypto SHA-256 (crypto.subtle) is unavailable; serve Firefly over HTTPS or localhost.");
  }
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const view = u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength
    ? u8.buffer
    : u8.slice().buffer;
  const digestBuffer = await subtle.digest("SHA-256", view);
  return Array.from(new Uint8Array(digestBuffer), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function pythonBytesLiteral(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = 'b"';
  for (let i = 0; i < u8.length; i++) {
    const b = u8[i];
    if (b === 0x5C) out += "\\\\";
    else if (b === 0x22) out += '\\"';
    else if (b === 0x0A) out += "\\n";
    else if (b === 0x0D) out += "\\r";
    else if (b >= 0x20 && b < 0x7F) out += String.fromCharCode(b);
    else out += `\\x${b.toString(16).padStart(2, "0")}`;
  }
  out += '"';
  return out;
}

export async function fetchFirmwareAsset(filename, fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== "function") {
    throw new Error("Fetch API is not available to load bundled Pico firmware.");
  }
  const prefixes = ["firmware/pico", "../firmware/pico"];
  let lastStatus = null;
  for (const prefix of prefixes) {
    try {
      const response = await fetchImpl(`${prefix}/${filename}`, {
        cache: filename.endsWith(".py") ? "no-store" : "default",
      });
      if (response.ok) {
        return new Uint8Array(await response.arrayBuffer());
      }
      lastStatus = response.status;
    } catch { /* try next prefix */ }
  }
  throw new Error(
    `Cannot download bundled firmware asset "${filename}"${lastStatus ? ` (HTTP ${lastStatus})` : ""}.`,
  );
}

function defaultTriggerDownload(bytes, filename) {
  if (typeof document === "undefined") return;
  const blob = new Blob([bytes], { type: "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

export async function flashMicroPythonBrowser(options = {}) {
  const {
    wireless = true,
    fallbackBaseChip = "RP2040",
    showDirectoryPicker = globalThis.window?.showDirectoryPicker,
    fetchImpl = globalThis.fetch,
    subtle = globalThis.crypto?.subtle,
    triggerDownload = defaultTriggerDownload,
    onProgress = null,
  } = options;

  if (typeof showDirectoryPicker === "function") {
    const dirHandle = await showDirectoryPicker({ mode: "readwrite" });
    let infoText = "";
    try {
      const infoHandle = await dirHandle.getFileHandle("INFO_UF2.TXT");
      const infoFile = await infoHandle.getFile();
      infoText = await infoFile.text();
    } catch {
      throw new Error(
        "Selected folder has no INFO_UF2.TXT. Hold BOOTSEL while plugging in the Pico and select the RPI-RP2 or RP2350 USB drive.",
      );
    }
    const baseChip = bootselChipFromInfo(infoText);
    if (!baseChip) {
      throw new Error("INFO_UF2.TXT does not identify an RP2040 or RP2350 Pico bootloader drive.");
    }
    const chipKey = resolveUf2ImageKey(baseChip, wireless);
    const meta = UF2_IMAGES[chipKey];
    onProgress?.(`Downloading ${meta.file}...`);
    const uf2Bytes = await fetchFirmwareAsset(meta.file, fetchImpl);
    const actualSha = await sha256Hex(uf2Bytes, subtle);
    if (actualSha !== meta.sha256) {
      throw new Error(`Bundled ${meta.file} failed SHA-256 verification; refusing to flash.`);
    }
    onProgress?.(`Copying ${meta.file} to ${dirHandle.name || baseChip} BOOTSEL drive...`);
    try {
      const outHandle = await dirHandle.getFileHandle(meta.file, { create: true });
      const writable = await outHandle.createWritable();
      await writable.write(uf2Bytes);
      await writable.close();
    } catch (writeErr) {
      // The RP2040/RP2350 ROM bootloader unmounts immediately after the final UF2 block arrives.
      let stillMounted = false;
      try {
        await dirHandle.getFileHandle("INFO_UF2.TXT");
        stillMounted = true;
      } catch {
        stillMounted = false;
      }
      if (stillMounted) {
        throw new Error(`Writing ${meta.file} to BOOTSEL drive failed: ${writeErr.message}`);
      }
    }
    return {
      method: "filesystem",
      chip: chipKey,
      baseChip,
      wireless: Boolean(wireless),
      image: meta.file,
      micropython: MICROPYTHON_VERSION,
    };
  }

  // Fallback for browsers without File System Access API (e.g. Firefox / Safari):
  // verify SHA-256 in-browser and download the exact UF2 so the user can drag it to RPI-RP2 / RP2350.
  const baseChip = fallbackBaseChip === "RP2350" ? "RP2350" : "RP2040";
  const chipKey = resolveUf2ImageKey(baseChip, wireless);
  const meta = UF2_IMAGES[chipKey];
  onProgress?.(`Downloading & verifying ${meta.file}...`);
  const uf2Bytes = await fetchFirmwareAsset(meta.file, fetchImpl);
  const actualSha = await sha256Hex(uf2Bytes, subtle);
  if (actualSha !== meta.sha256) {
    throw new Error(`Bundled ${meta.file} failed SHA-256 verification.`);
  }
  triggerDownload(uf2Bytes, meta.file);
  return {
    method: "download",
    chip: chipKey,
    baseChip,
    wireless: Boolean(wireless),
    image: meta.file,
    micropython: MICROPYTHON_VERSION,
  };
}

export class BrowserRawRepl {
  constructor(channel, options = {}) {
    this.channel = channel;
    this.chunkDelayMs = options.chunkDelayMs ?? 10;
    this.enterDelayMs = options.enterDelayMs ?? 100;
  }

  async enter(timeoutMs = 3000) {
    await this.channel.writeBytes(new Uint8Array([0x0D, 0x03])); // \r + Ctrl-C
    await sleep(this.enterDelayMs);
    await this.channel.writeBytes(new Uint8Array([0x03])); // Ctrl-C
    await sleep(this.enterDelayMs * 2);
    this.channel.drainInput();
    await this.channel.writeBytes(new Uint8Array([0x0D, 0x01])); // \r + Ctrl-A
    await this.channel.readUntil("raw REPL; CTRL-B to exit\r\n>", timeoutMs);
  }

  async exec(code, timeoutMs = 5000) {
    const data = textEncoder.encode(code);
    for (let start = 0; start < data.length; start += RAW_REPL_CHUNK) {
      await this.channel.writeBytes(data.subarray(start, Math.min(start + RAW_REPL_CHUNK, data.length)));
      if (this.chunkDelayMs > 0) await sleep(this.chunkDelayMs);
    }
    await this.channel.writeBytes(new Uint8Array([0x04])); // Ctrl-D executes raw buffer
    const ok = await this.channel.readExact(2, timeoutMs);
    if (ok[0] !== 0x4F || ok[1] !== 0x4B) {
      throw new Error("MicroPython raw REPL did not accept the uploaded command.");
    }
    const outputBytes = await this.channel.readUntil(new Uint8Array([0x04]), timeoutMs);
    const errorBytes = await this.channel.readUntil(new Uint8Array([0x04, 0x3E]), timeoutMs);
    if (errorBytes.length > 0) {
      throw new Error(`MicroPython error: ${textDecoder.decode(errorBytes).trim()}`);
    }
    return textDecoder.decode(outputBytes).trim();
  }

  async leaveAndRestart() {
    await this.channel.writeBytes(new Uint8Array([0x02])); // Ctrl-B -> friendly REPL
    await sleep(this.enterDelayMs);
    await this.channel.writeBytes(new Uint8Array([0x04])); // Ctrl-D -> soft reset into main.py
  }
}

async function requestPicoSerialPort(portOverride = null, serialApi = globalThis.navigator?.serial) {
  if (portOverride) return portOverride;
  if (!serialApi || typeof serialApi.requestPort !== "function") {
    throw new Error(
      "WebSerial is unavailable in this browser. Use Chrome or Edge on desktop to install or USB-provision the Pico.",
    );
  }
  if (typeof serialApi.getPorts === "function") {
    try {
      const authorized = await serialApi.getPorts();
      const picoPorts = authorized.filter((p) => (p.getInfo?.()?.usbVendorId) === PICO_VID);
      if (picoPorts.length === 1) return picoPorts[0];
    } catch { /* fall through to requestPort */ }
  }
  return await serialApi.requestPort({ filters: [{ usbVendorId: PICO_VID }] });
}

export async function getAuthorizedPicoPortCount(serialApi = globalThis.navigator?.serial) {
  if (!serialApi || typeof serialApi.getPorts !== "function") return 0;
  try {
    const ports = await serialApi.getPorts();
    return ports.filter((p) => (p.getInfo?.()?.usbVendorId) === PICO_VID).length;
  } catch {
    return 0;
  }
}

export async function installPicoFirmwareBrowser(options = {}) {
  const {
    portOverride = null,
    serialApi = globalThis.navigator?.serial,
    fetchImpl = globalThis.fetch,
    subtle = globalThis.crypto?.subtle,
    settleMs = 1500,
    chunkDelayMs = 10,
    enterDelayMs = 100,
    onProgress = null,
  } = options;

  const port = await requestPicoSerialPort(portOverride, serialApi);

  onProgress?.("Loading bundled Firefly PicoSwitch firmware...");
  const sourceBytes = await fetchFirmwareAsset("main.py", fetchImpl);
  const expectedSha = await sha256Hex(sourceBytes, subtle);

  const channel = new SerialByteChannel(port, { baudRate: 115200, dataBits: 8, stopBits: 1, parity: "none" });
  await channel.open();
  try {
    const repl = new BrowserRawRepl(channel, { chunkDelayMs, enterDelayMs });
    onProgress?.("Entering MicroPython raw REPL...");
    await repl.enter();
    await repl.exec("f=open('firefly_new.py','wb')");
    const totalChunks = Math.max(1, Math.ceil(sourceBytes.length / RAW_REPL_CHUNK));
    for (let start = 0, idx = 1; start < sourceBytes.length; start += RAW_REPL_CHUNK, idx++) {
      const slice = sourceBytes.subarray(start, Math.min(start + RAW_REPL_CHUNK, sourceBytes.length));
      if (idx === 1 || idx === totalChunks || idx % 10 === 0) {
        onProgress?.(`Uploading main.py (${idx}/${totalChunks} chunks)...`);
      }
      await repl.exec(`f.write(${pythonBytesLiteral(slice)})`);
    }
    await repl.exec("f.close()");

    onProgress?.("Verifying SHA-256 on Pico...");
    const boardSha = await repl.exec(
      "import hashlib,binascii\nh=hashlib.sha256()\nf=open('firefly_new.py','rb')\n"
      + "while True:\n b=f.read(512)\n if not b: break\n h.update(b)\nf.close()\n"
      + "print(binascii.hexlify(h.digest()).decode())",
    );
    if (boardSha !== expectedSha) {
      throw new Error(`Uploaded firmware checksum mismatch (${boardSha} != ${expectedSha}); main.py left unchanged.`);
    }

    await repl.exec(
      "import os\ntry:\n os.remove('main.py')\nexcept OSError:\n pass\nos.rename('firefly_new.py','main.py')",
    );
    onProgress?.("Restarting Pico into Firefly firmware...");
    await repl.leaveAndRestart();
    await sleep(settleMs);

    channel.drainInput();
    await channel.writeLine("");
    await sleep(Math.min(50, settleMs));
    channel.drainInput();
    await channel.writeLine("*IDN?");

    let identity = "";
    const deadline = Date.now() + 3000;
    while (!identity.startsWith("Firefly,PicoSwitch") && Date.now() < deadline) {
      const remaining = Math.max(200, deadline - Date.now());
      identity = await channel.readLine(remaining);
    }
    if (!identity.startsWith("Firefly,PicoSwitch")) {
      throw new Error("Firmware uploaded, but PicoSwitch did not answer *IDN?; replug the Pico and retry.");
    }
    const fwVersion = identity.split(",")[3]?.trim() || BUNDLED_FIRMWARE_VERSION;
    return {
      identity,
      firmware: fwVersion,
      sha256: expectedSha,
    };
  } finally {
    await channel.close();
  }
}

export async function provisionPicoNetworkBrowser(config = {}, options = {}) {
  const {
    portOverride = null,
    serialApi = globalThis.navigator?.serial,
    waitMs = 8000,
    pollIntervalMs = 500,
    onProgress = null,
  } = options;

  const wifiMode = String(config.wifiMode || "sta").toLowerCase();
  const payload = {
    wifiMode,
    ssid: String(config.ssid || "").trim(),
    password: String(config.password ?? ""),
    ble: Boolean(config.ble ?? true),
  };
  if (wifiMode === "sta" && !payload.ssid) {
    throw new Error("Enter your Wi-Fi SSID to join an existing Wi-Fi network (STA mode).");
  }
  if (wifiMode === "ap" && payload.password && payload.password.length < 8) {
    throw new Error("Access Point WPA2 password must be at least 8 characters (or leave empty for an open AP).");
  }

  const port = await requestPicoSerialPort(portOverride, serialApi);
  const channel = new SerialByteChannel(port, { baudRate: 115200, dataBits: 8, stopBits: 1, parity: "none" });
  await channel.open();
  try {
    await sleep(50);
    channel.drainInput();
    await channel.writeLine("");
    await sleep(50);
    channel.drainInput();

    const identity = await channel.queryLine("*IDN?", 2000);
    if (!identity.startsWith("Firefly,PicoSwitch")) {
      throw new Error(`Connected board is not running Firefly PicoSwitch firmware (${identity}). Run Step 2 first.`);
    }
    await channel.writeLine("*CLS");
    onProgress?.("Saving wireless configuration to wifi.json on Pico...");
    await channel.writeLine(`SYST:NET:CFG ${JSON.stringify(payload)}`);
    const errReply = await channel.queryLine("SYST:ERR?", 2000);
    const errCode = errReply.split(",")[0].trim();
    if (errCode !== "0" && errCode !== "+0") {
      throw new Error(`PicoSwitch rejected network config: ${errReply}`);
    }

    let status = {};
    const deadline = Date.now() + waitMs;
    while (true) {
      const rawStat = await channel.queryLine("SYST:NET:STAT?", 2000);
      status = JSON.parse(rawStat);
      if (wifiMode === "off" || (status.connected && status.ip)) break;
      if (Date.now() >= deadline) break;
      onProgress?.(wifiMode === "sta"
        ? `Joining Wi-Fi "${payload.ssid}"...`
        : "Starting Pico W Access Point...");
      await sleep(pollIntervalMs);
    }
    return { identity, status };
  } finally {
    await channel.close();
  }
}
