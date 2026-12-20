// Browser WebSerial, BLE NUS & Pico W Wi-Fi WebSocket excitation source registry matching web/source-catalog.json.

import { connectK2401 } from "./k2401-source.js";
import { connectE3640A } from "./e3640a-source.js";
import { connectDps150 } from "./dps150-source.js";
import { connectPicoSwitch } from "./pico-source.js";
import { connectRiden } from "./rd6006-source.js";
import { connectVirtualSource } from "./virtual-source.js";
import { WebSocketSerialPort, WS_BRIDGE_STORAGE_KEY, resolveBridgeWsUrl, readQueryBridgeWsUrl } from "./ws-serial-port.js";
import { BleSerialPort } from "./ble-serial-port.js";

export { readQueryBridgeWsUrl, resolveBridgeWsUrl, WS_BRIDGE_STORAGE_KEY };

const CONNECTORS = {
  k2401: connectK2401,
  e3640a: connectE3640A,
  dps150: connectDps150,
  pico: connectPicoSwitch,
  rd6006: connectRiden,
  virtual: connectVirtualSource,
};

export function isWebSerialSourceSupported(sourceKey) {
  return Object.prototype.hasOwnProperty.call(CONNECTORS, sourceKey);
}

export async function connectWebSerialSource(sourceKey, portOverride = null) {
  if (sourceKey === "edu36311a") {
    throw new Error(
      "Keysight EDU36311A uses USB-TMC (VISA), not USB-serial. Select a USB-serial / ESP32-S3 OTG / Pico W wireless bridge supply (DPS-150, Keithley 2401, Keysight E3640A, PicoSwitch, or Riden RD6006), or connect via a local VISA hardware service.",
    );
  }
  const connect = CONNECTORS[sourceKey];
  if (!connect) {
    throw new Error(`Unsupported browser excitation source: ${sourceKey}`);
  }
  let resolvedPort = portOverride;
  if (sourceKey !== "virtual") {
    const isOptionsObj = portOverride
      && typeof portOverride === "object"
      && typeof portOverride.open !== "function";
    if (isOptionsObj) {
      const mode = portOverride.transportMode || (portOverride.wsUrl ? "ws" : "usb");
      if (mode === "ble") {
        const bleOpts = portOverride.bleOptions
          || (portOverride.bluetooth ? { bluetooth: portOverride.bluetooth } : {});
        resolvedPort = new BleSerialPort(bleOpts);
      } else if (mode === "ws") {
        const wsUrl = resolveBridgeWsUrl(portOverride.wsUrl);
        if (!wsUrl) {
          throw new Error(
            "Enter an ESP32-S3 OTG or Pico W WebSocket URL (e.g. ws://192.168.4.1/ws?token=...) first.",
          );
        }
        try {
          globalThis.localStorage?.setItem(WS_BRIDGE_STORAGE_KEY, wsUrl);
        } catch { /* ignore */ }
        const wsOpts = {
          sendConfigFrame: sourceKey !== "pico",
          ...(portOverride.wsOptions || {}),
        };
        resolvedPort = new WebSocketSerialPort(wsUrl, wsOpts);
      } else {
        resolvedPort = null;
      }
    }
  }
  return await connect(resolvedPort);
}
