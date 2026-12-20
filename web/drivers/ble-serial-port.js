// Web Bluetooth Nordic UART Service (NUS) byte-stream port implementing the WebSerial port
// contract (`open()`, `readable`, `writable`, `setSignals()`, `close()`, `getInfo()`) consumed by
// `SerialByteChannel` in `web/drivers/serial-line.js`.
//
// Connects directly to ESP32-S3 USB-OTG bridges (`Firefly-ESP-<mac4>`) and Raspberry Pi Pico W /
// Pico 2 W bridges (`Firefly-Pico-<uid4>`) over BLE NUS on Windows, Linux, macOS, and Android
// Chrome/Edge with zero Wi-Fi network switching.

export const NUS_SERVICE_UUID = "6e400001-b5a3-f393-e0a9-e50e24dcca9e";
export const NUS_RX_UUID = "6e400002-b5a3-f393-e0a9-e50e24dcca9e";
export const NUS_TX_UUID = "6e400003-b5a3-f393-e0a9-e50e24dcca9e";
export const NUS_CTRL_UUID = "6e400004-b5a3-f393-e0a9-e50e24dcca9e";

export function isWebBluetoothAvailable(bluetooth = globalThis.navigator?.bluetooth) {
  return Boolean(bluetooth && typeof bluetooth.requestDevice === "function");
}

function viewToUint8Array(value) {
  if (!value) return new Uint8Array(0);
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  return new Uint8Array(0);
}

export class BleSerialPort {
  constructor(options = {}) {
    this.options = options;
    this.device = options.device || null;
    this.server = null;
    this.rxChar = null;
    this.txChar = null;
    this.ctrlChar = null;
    this.readable = null;
    this.writable = null;
    this._readController = null;
    this._closed = false;
    this._onValueChanged = null;
    this._onDisconnected = null;
  }

  getInfo() {
    return {
      transport: "ble",
      name: this.device?.name || "BLE NUS",
      id: this.device?.id || null,
    };
  }

  async open(serialOptions = {}) {
    const bluetooth = this.options.bluetooth || globalThis.navigator?.bluetooth;
    if (!this.device) {
      if (!isWebBluetoothAvailable(bluetooth)) {
        throw new Error(
          "Web Bluetooth (navigator.bluetooth) is not available in this browser (e.g. iPadOS Safari). "
          + "Select 'Wi-Fi (WebSocket)' and connect to the ESP32-S3 OTG or Pico W IP (ws://<ip>/ws?token=...).",
        );
      }
      const filters = [{ services: [NUS_SERVICE_UUID] }];
      if (this.options.namePrefix) {
        filters.push({ namePrefix: this.options.namePrefix });
      } else {
        filters.push({ namePrefix: "Firefly-ESP-" }, { namePrefix: "Firefly-Pico-" });
      }
      this.device = await bluetooth.requestDevice({
        filters,
        optionalServices: [NUS_SERVICE_UUID],
      });
    }

    if (!this.device?.gatt) {
      throw new Error("Selected Bluetooth device does not expose a GATT server.");
    }

    this._closed = false;
    this.readable = new ReadableStream({
      start: (controller) => {
        this._readController = controller;
      },
      cancel: () => {
        this._closed = true;
      },
    });

    this.server = await this.device.gatt.connect();
    const service = await this.server.getPrimaryService(NUS_SERVICE_UUID);
    this.rxChar = await service.getCharacteristic(NUS_RX_UUID);
    this.txChar = await service.getCharacteristic(NUS_TX_UUID);
    try {
      this.ctrlChar = await service.getCharacteristic(NUS_CTRL_UUID);
    } catch {
      this.ctrlChar = null;
    }

    this._onValueChanged = (event) => {
      if (this._closed || !this._readController) return;
      const raw = event?.target?.value ?? this.txChar?.value;
      const bytes = viewToUint8Array(raw);
      if (bytes.byteLength > 0) {
        this._readController.enqueue(new Uint8Array(bytes));
      }
    };

    this._onDisconnected = () => {
      if (this._readController && !this._closed) {
        this._closed = true;
        try { this._readController.close(); } catch { /* ignore */ }
      }
    };

    if (typeof this.txChar.addEventListener === "function") {
      this.txChar.addEventListener("characteristicvaluechanged", this._onValueChanged);
    } else {
      this.txChar.oncharacteristicvaluechanged = this._onValueChanged;
    }
    if (typeof this.device.addEventListener === "function") {
      this.device.addEventListener("gattserverdisconnected", this._onDisconnected);
    }

    await this.txChar.startNotifications();

    if (this.ctrlChar) {
      await this._writeCtrlJson({
        cmd: "line",
        baudRate: serialOptions.baudRate ?? 115200,
        dataBits: serialOptions.dataBits ?? 8,
        stopBits: serialOptions.stopBits ?? 1,
        parity: serialOptions.parity ?? "none",
      }).catch(() => {});
    }

    const defaultChunk = this.ctrlChar ? 128 : 20;
    const chunkSize = Math.max(1, Number(this.options.chunkSize) || defaultChunk);
    this.writable = new WritableStream({
      write: async (chunk) => {
        if (this._closed || !this.rxChar || (this.device?.gatt && this.device.gatt.connected === false)) {
          throw new Error("Bluetooth LE NUS connection is not open.");
        }
        const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
        for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
          const slice = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.byteLength));
          const allowNoResp = !this.options.preferWriteWithResponse
            && this.rxChar.properties?.writeWithoutResponse !== false
            && typeof this.rxChar.writeValueWithoutResponse === "function";
          if (allowNoResp) {
            await this.rxChar.writeValueWithoutResponse(slice);
          } else if (typeof this.rxChar.writeValueWithResponse === "function") {
            await this.rxChar.writeValueWithResponse(slice);
          } else {
            await this.rxChar.writeValue(slice);
          }
        }
      },
      close: async () => {
        await this.close();
      },
    });
  }

  async _writeCtrlJson(obj) {
    if (!this.ctrlChar) return false;
    const payload = new TextEncoder().encode(JSON.stringify(obj));
    if (typeof this.ctrlChar.writeValueWithResponse === "function") {
      await this.ctrlChar.writeValueWithResponse(payload);
    } else if (typeof this.ctrlChar.writeValue === "function") {
      await this.ctrlChar.writeValue(payload);
    } else if (typeof this.ctrlChar.writeValueWithoutResponse === "function") {
      await this.ctrlChar.writeValueWithoutResponse(payload);
    }
    return true;
  }

  async readBridgeInfo() {
    if (!this.ctrlChar || typeof this.ctrlChar.readValue !== "function") return null;
    const raw = await this.ctrlChar.readValue();
    const text = new TextDecoder().decode(viewToUint8Array(raw));
    return JSON.parse(text);
  }

  async provisionWifi({ mode = "sta", ssid = "", password = "" } = {}) {
    if (!this.ctrlChar) {
      throw new Error("Connected BLE device does not expose the ESP32-S3 OTG control characteristic.");
    }
    await this._writeCtrlJson({ cmd: "wifi", mode, ssid, password });
    return await this.readBridgeInfo();
  }

  async setSignals(signals = {}) {
    if (this.ctrlChar) {
      await this._writeCtrlJson({ cmd: "signals", ...signals }).catch(() => {});
    }
  }

  async close() {
    this._closed = true;
    if (this.txChar) {
      try {
        if (this._onValueChanged && typeof this.txChar.removeEventListener === "function") {
          this.txChar.removeEventListener("characteristicvaluechanged", this._onValueChanged);
        }
      } catch { /* ignore */ }
      try { await this.txChar.stopNotifications(); } catch { /* ignore */ }
      this.txChar = null;
    }
    this.rxChar = null;
    this.ctrlChar = null;
    if (this.device) {
      try {
        if (this._onDisconnected && typeof this.device.removeEventListener === "function") {
          this.device.removeEventListener("gattserverdisconnected", this._onDisconnected);
        }
      } catch { /* ignore */ }
      try {
        if (this.device.gatt?.connected) this.device.gatt.disconnect();
      } catch { /* ignore */ }
    }
    this.server = null;
    try {
      if (this._readController) this._readController.close();
    } catch { /* ignore */ }
    this._readController = null;
  }
}
