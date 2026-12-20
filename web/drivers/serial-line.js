// Shared WebSerial port wrapper supporting ASCII SCPI lines, Modbus RTU frames, and binary packets.
// Accepts an optional mock transport ({ write(u8), readChunk() }) for deterministic Node.js unit tests.

const encoder = new TextEncoder();
const decoder = new TextDecoder("ascii");

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class SerialByteChannel {
  constructor(port, options = {}) {
    this.port = port;
    this.options = options;
    this.reader = null;
    this.writer = null;
    this.buffer = [];
    this.waiters = [];
    this.closed = false;
    this._readLoopPromise = null;
    this._queue = Promise.resolve();
  }

  enqueue(fn) {
    const next = this._queue.then(fn, fn);
    this._queue = next.catch(() => {});
    return next;
  }

  async open() {
    if (this.port.open) {
      await this.port.open({
        baudRate: this.options.baudRate ?? 115200,
        dataBits: this.options.dataBits ?? 8,
        stopBits: this.options.stopBits ?? 1,
        parity: this.options.parity ?? "none",
        flowControl: this.options.flowControl ?? "none",
      });
    }
    if (this.options.signals && this.port.setSignals) {
      await this.port.setSignals(this.options.signals);
    }
    this.writer = this.port.writable.getWriter();
    this.reader = this.port.readable.getReader();
    this.closed = false;
    this._readLoopPromise = this._pump();
  }

  async _pump() {
    try {
      while (!this.closed) {
        const { value, done } = await this.reader.read();
        if (done) break;
        if (value && value.length) {
          for (let i = 0; i < value.length; i++) this.buffer.push(value[i]);
          this._notify();
        }
      }
    } catch {
      // Reader cancelled on close or physical disconnect.
    } finally {
      this._notifyAll(new Error("Serial port closed."));
    }
  }

  _notify() {
    for (let i = 0; i < this.waiters.length; i++) {
      const w = this.waiters[i];
      if (w.tryResolve()) {
        this.waiters.splice(i, 1);
        i--;
      }
    }
  }

  _notifyAll(error) {
    while (this.waiters.length) {
      const w = this.waiters.shift();
      clearTimeout(w.timer);
      w.reject(error);
    }
  }

  drainInput() {
    this.buffer.length = 0;
  }

  async writeBytes(bytes) {
    if (!this.writer) throw new Error("Serial port is not open.");
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    await this.writer.write(u8);
  }

  async writeLine(command, terminator = "\n") {
    const clean = String(command).replace(/[\r\n]+$/, "");
    await this.writeBytes(encoder.encode(clean + terminator));
  }

  readExact(length, timeoutMs = 1500) {
    if (this.buffer.length >= length) {
      return Promise.resolve(new Uint8Array(this.buffer.splice(0, length)));
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        tryResolve: () => {
          if (this.buffer.length < length) return false;
          clearTimeout(waiter.timer);
          resolve(new Uint8Array(this.buffer.splice(0, length)));
          return true;
        },
        reject,
        timer: setTimeout(() => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) this.waiters.splice(idx, 1);
          reject(new Error(`Serial timeout: received ${this.buffer.length} of ${length} bytes.`));
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  readUntil(marker, timeoutMs = 3000) {
    const seq = typeof marker === "string" ? encoder.encode(marker) : marker;
    const findMarker = () => {
      if (seq.length === 0) return new Uint8Array(0);
      if (this.buffer.length < seq.length) return null;
      const limit = this.buffer.length - seq.length;
      outer: for (let i = 0; i <= limit; i++) {
        for (let j = 0; j < seq.length; j++) {
          if (this.buffer[i + j] !== seq[j]) continue outer;
        }
        const matched = this.buffer.splice(0, i + seq.length);
        return new Uint8Array(matched.slice(0, i));
      }
      return null;
    };
    const immediate = findMarker();
    if (immediate !== null) return Promise.resolve(immediate);

    return new Promise((resolve, reject) => {
      const waiter = {
        tryResolve: () => {
          const found = findMarker();
          if (found === null) return false;
          clearTimeout(waiter.timer);
          resolve(found);
          return true;
        },
        reject,
        timer: setTimeout(() => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) this.waiters.splice(idx, 1);
          const tail = decoder.decode(new Uint8Array(this.buffer.slice(-80)));
          reject(new Error(`Serial timeout waiting for marker (${ JSON.stringify(tail) }).`));
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  readLine(timeoutMs = 2000) {
    const checkNewline = () => {
      const nl = this.buffer.indexOf(0x0A);
      if (nl < 0) return null;
      const lineBytes = new Uint8Array(this.buffer.splice(0, nl + 1));
      return decoder.decode(lineBytes).trim();
    };
    const immediate = checkNewline();
    if (immediate !== null) return Promise.resolve(immediate);

    return new Promise((resolve, reject) => {
      const waiter = {
        tryResolve: () => {
          const found = checkNewline();
          if (found === null) return false;
          clearTimeout(waiter.timer);
          resolve(found);
          return true;
        },
        reject,
        timer: setTimeout(() => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) this.waiters.splice(idx, 1);
          reject(new Error("Serial timeout waiting for instrument newline reply."));
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  async queryLine(command, timeoutMs = 2000, terminator = "\n") {
    return this.enqueue(async () => {
      await this.writeLine(command, terminator);
      return await this.readLine(timeoutMs);
    });
  }

  async close() {
    this.closed = true;
    try {
      if (this.reader) {
        await this.reader.cancel().catch(() => {});
        this.reader.releaseLock();
      }
    } catch { /* ignore */ }
    try {
      if (this.writer) {
        this.writer.releaseLock();
      }
    } catch { /* ignore */ }
    if (this._readLoopPromise) await this._readLoopPromise.catch(() => {});
    if (this.port?.close) await this.port.close().catch(() => {});
    this.reader = null;
    this.writer = null;
  }
}

export async function selectWebSerialPort(filters = []) {
  if (typeof navigator === "undefined" || !("serial" in navigator)) {
    throw new Error(
      "WebSerial is unavailable in this browser (e.g. iPadOS Safari / Android Chrome). "
      + "Connect via a Raspberry Pi Pico W / Pico 2 W Wi-Fi WebSocket bridge (?ws=ws://192.168.4.1/ws), "
      + "or use Chrome/Edge on Windows/Linux.",
    );
  }
  const authorized = await navigator.serial.getPorts();
  if (filters.length) {
    const match = authorized.find((port) => {
      const info = port.getInfo?.() || {};
      return filters.some((f) =>
        (f.usbVendorId === undefined || info.usbVendorId === f.usbVendorId)
        && (f.usbProductId === undefined || info.usbProductId === f.usbProductId));
    });
    if (match) return match;
  }
  return await navigator.serial.requestPort(filters.length ? { filters } : {});
}
