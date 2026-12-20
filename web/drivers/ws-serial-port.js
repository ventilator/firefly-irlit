// Zero-agent WebSocket byte-stream port (`ws://` / `wss://`) implementing the WebSerial port
// contract (`open()`, `readable`, `writable`, `setSignals()`, `close()`) consumed by
// `SerialByteChannel` in `web/drivers/serial-line.js`.
//
// Enables all Firefly excitation drivers (PicoSwitch, FNIRSI DPS-150/DPS-150P, Keithley 2401,
// Keysight E3640A, Riden RD6006) on iPadOS / iOS WebKit and Android browsers via a standalone
// Raspberry Pi Pico W / Pico 2 W Wi-Fi bridge with zero PC/desktop agent.

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export const WS_BRIDGE_STORAGE_KEY = "firefly.wsBridgeUrl";

/**
 * Read an unconfirmed `?ws=` / `?bridge=` URL hint from `location.search` for UI prefill only.
 * Never persisted or auto-connected without explicit user action.
 */
export function readQueryBridgeWsUrl() {
  try {
    if (typeof globalThis.location?.search === "string" && globalThis.location.search) {
      const params = new URLSearchParams(globalThis.location.search);
      const fromQuery = params.get("ws") || params.get("bridge");
      if (fromQuery && /^wss?:\/\//i.test(fromQuery.trim())) return fromQuery.trim();
    }
  } catch { /* ignore */ }
  return null;
}

export function resolveBridgeWsUrl(explicitUrl = null) {
  if (typeof explicitUrl === "string" && /^wss?:\/\//i.test(explicitUrl.trim())) {
    return explicitUrl.trim();
  }
  try {
    const stored = globalThis.localStorage?.getItem(WS_BRIDGE_STORAGE_KEY);
    if (stored && /^wss?:\/\//i.test(stored.trim())) return stored.trim();
  } catch { /* ignore */ }
  return null;
}

export class WebSocketSerialPort {
  constructor(url, options = {}) {
    if (typeof url !== "string" || !/^wss?:\/\//i.test(url.trim())) {
      throw new Error(`Invalid WebSocket bridge URL "${url}". Expected ws:// or wss://.`);
    }
    this.url = url.trim();
    this.options = options;
    this.ws = null;
    this.readable = null;
    this.writable = null;
    this._readController = null;
    this._closed = false;
    this.lastPhaseSync = null;
  }

  getInfo() {
    return { transport: "websocket", url: this.url };
  }

  async open(serialOptions = {}) {
    if (typeof globalThis.location !== "undefined"
        && globalThis.location.protocol === "https:"
        && /^ws:\/\//i.test(this.url)) {
      throw new Error(
        `Blocked insecure ws:// bridge (${this.url}) from an HTTPS page (WebKit/browser Mixed Content policy). `
        + `Open Firefly directly from the Pico W / Pico 2 W HTTP server (e.g. http://192.168.4.1/) or use a wss:// endpoint.`,
      );
    }
    const WsCtor = this.options.WebSocketImpl || globalThis.WebSocket;
    if (typeof WsCtor !== "function") {
      throw new Error("WebSocket is not available in this runtime.");
    }

    const connectTimeoutMs = this.options.connectTimeoutMs ?? 4000;
    this._closed = false;

    this.readable = new ReadableStream({
      start: (controller) => {
        this._readController = controller;
      },
      cancel: () => {
        this._closed = true;
      },
    });

    await new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WsCtor(this.url);
      ws.binaryType = "arraybuffer";
      this.ws = ws;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { ws.close(); } catch { /* ignore */ }
        reject(new Error(`Timed out connecting to Wi-Fi serial bridge (${this.url}).`));
      }, connectTimeoutMs);

      const onOpen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.options.sendConfigFrame) {
          try {
            ws.send(JSON.stringify({
              type: "serial-config",
              baudRate: serialOptions.baudRate ?? 115200,
              dataBits: serialOptions.dataBits ?? 8,
              stopBits: serialOptions.stopBits ?? 1,
              parity: serialOptions.parity ?? "none",
              flowControl: serialOptions.flowControl ?? "none",
            }));
          } catch { /* ignore */ }
        }
        resolve();
      };

      const onError = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`Cannot connect to Wi-Fi serial bridge at ${this.url}.`));
        }
      };

      const onClose = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`Wi-Fi serial bridge (${this.url}) closed during handshake.`));
        }
        if (this._readController && !this._closed) {
          this._closed = true;
          try { this._readController.close(); } catch { /* ignore */ }
        }
      };

      const onMessage = async (event) => {
        if (this._closed || !this._readController) return;
        const data = event?.data ?? event;
        if (data instanceof ArrayBuffer) {
          if (data.byteLength > 0) this._readController.enqueue(new Uint8Array(data));
          return;
        }
        if (ArrayBuffer.isView(data)) {
          if (data.byteLength > 0) {
            this._readController.enqueue(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
          }
          return;
        }
        if (typeof Blob !== "undefined" && data instanceof Blob) {
          const buf = new Uint8Array(await data.arrayBuffer());
          if (!this._closed && buf.byteLength > 0) this._readController.enqueue(buf);
          return;
        }
        if (typeof data === "string") {
          // JSON control envelopes carry Pico W hardware timer phase-sync or bridge metadata;
          // plain ASCII lines (e.g. SCPI / PicoSwitch text replies over text frames) pass through.
          const trimmed = data.trim();
          if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
            try {
              const msg = JSON.parse(trimmed);
              if (msg && typeof msg === "object" && msg.type) {
                if (msg.type === "phase-sync") this.lastPhaseSync = msg;
                if (typeof this.options.onControlMessage === "function") {
                  this.options.onControlMessage(msg);
                }
                return;
              }
            } catch { /* treat non-JSON text as serial ASCII */ }
          }
          if (data.length > 0) {
            this._readController.enqueue(textEncoder.encode(data));
          }
        }
      };

      if (typeof ws.addEventListener === "function") {
        ws.addEventListener("open", onOpen);
        ws.addEventListener("error", onError);
        ws.addEventListener("close", onClose);
        ws.addEventListener("message", onMessage);
      } else {
        ws.onopen = onOpen;
        ws.onerror = onError;
        ws.onclose = onClose;
        ws.onmessage = onMessage;
      }
    });

    this.writable = new WritableStream({
      write: async (chunk) => {
        if (!this.ws || this._closed || this.ws.readyState !== 1) {
          throw new Error("Wi-Fi serial bridge WebSocket is not open.");
        }
        const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
        if (this.options.sendAsText) {
          this.ws.send(textDecoder.decode(bytes));
        } else {
          this.ws.send(bytes);
        }
      },
      close: async () => {
        await this.close();
      },
    });
  }

  async setSignals(signals = {}) {
    if (this.ws && !this._closed && this.ws.readyState === 1 && this.options.sendConfigFrame) {
      this.ws.send(JSON.stringify({ type: "serial-signals", ...signals }));
    }
  }

  async close() {
    this._closed = true;
    try {
      if (this._readController) this._readController.close();
    } catch { /* ignore */ }
    this._readController = null;
    if (this.ws) {
      try { this.ws.close(); } catch { /* ignore */ }
      this.ws = null;
    }
  }
}
