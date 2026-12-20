// Browser and Node.js codec for Firefly FFM1 gzipped float32 map stacks (.f32.gz)
// and verified-lossless canvas export (with Rust WASM acceleration & WebKit VP8 lossy guard).

export const FFM1_MAGIC = "FFM1";
const HEADER_BYTES = 16;

let wasmCodec = null;

export function registerF32WasmCodec(backend) {
  wasmCodec = backend || null;
}

async function pipeBytes(bytes, transform) {
  const writer = transform.writable.getWriter();
  writer.write(bytes);
  writer.close();
  const reader = transform.readable.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export function packF32Uncompressed(planesOrFlat, arg2 = 192, arg3 = 256, arg4 = undefined) {
  let channels, height, width, flatData = null, list = null;
  if (arg4 !== undefined) {
    // Called as (flatFloat32Array, channels, height, width)
    flatData = planesOrFlat;
    channels = arg2;
    height = arg3;
    width = arg4;
  } else {
    list = Array.isArray(planesOrFlat) ? planesOrFlat : [planesOrFlat];
    channels = list.length;
    height = arg2;
    width = arg3;
  }
  const pixels = height * width;
  if (channels < 1 || height < 1 || width < 1) {
    throw new Error(`Invalid FFM1 dimensions: ${channels}x${height}x${width}.`);
  }
  const raw = new ArrayBuffer(HEADER_BYTES + channels * pixels * 4);
  const header = new DataView(raw, 0, HEADER_BYTES);
  for (let i = 0; i < 4; i++) header.setUint8(i, FFM1_MAGIC.charCodeAt(i));
  header.setUint32(4, channels, true);
  header.setUint32(8, height, true);
  header.setUint32(12, width, true);
  const body = new DataView(raw, HEADER_BYTES);
  if (flatData) {
    if (flatData.length !== channels * pixels) {
      throw new Error(`Packed array has length ${flatData.length}, expected ${channels * pixels}.`);
    }
    for (let i = 0; i < flatData.length; i++) body.setFloat32(i * 4, flatData[i], true);
  } else {
    for (let c = 0; c < channels; c++) {
      const plane = list[c];
      if (!plane || plane.length !== pixels) {
        throw new Error(`Plane ${c} has length ${plane?.length}, expected ${pixels}.`);
      }
      const base = c * pixels * 4;
      for (let i = 0; i < pixels; i++) body.setFloat32(base + i * 4, plane[i], true);
    }
  }
  return new Uint8Array(raw);
}

export function unpackF32Uncompressed(bytes) {
  const view = bytes instanceof Uint8Array
    ? new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : new DataView(bytes);
  if (view.byteLength < HEADER_BYTES) throw new Error("Truncated FFM1 header.");
  const magic = String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
  if (magic !== FFM1_MAGIC) throw new Error(`Invalid FFM1 magic: ${magic}.`);
  const channels = view.getUint32(4, true);
  const height = view.getUint32(8, true);
  const width = view.getUint32(12, true);
  const pixels = height * width;
  const expected = HEADER_BYTES + channels * pixels * 4;
  if (view.byteLength !== expected) {
    throw new Error(`Truncated or corrupt FFM1 payload: expected ${expected} bytes, got ${view.byteLength}.`);
  }
  const data = new Float32Array(channels * pixels);
  for (let i = 0; i < data.length; i++) {
    data[i] = view.getFloat32(HEADER_BYTES + i * 4, true);
  }
  const planes = Array.from({ length: channels }, (_, c) => data.subarray(c * pixels, (c + 1) * pixels));
  return { channels, planes: channels, planeList: planes, height, width, data };
}

export async function encodeF32Gz(planesOrFlat, arg2 = 192, arg3 = 256, arg4 = undefined) {
  if (wasmCodec) {
    return wasmCodec.encodeF32Gz(planesOrFlat, arg2, arg3, arg4);
  }
  const uncompressed = packF32Uncompressed(planesOrFlat, arg2, arg3, arg4);
  return pipeBytes(uncompressed, new CompressionStream("gzip"));
}

export async function decodeF32Gz(gzipped) {
  const input = gzipped instanceof ArrayBuffer ? new Uint8Array(gzipped) : gzipped;
  if (wasmCodec) {
    return wasmCodec.decodeF32Gz(input);
  }
  const uncompressed = await pipeBytes(input, new DecompressionStream("gzip"));
  return unpackF32Uncompressed(uncompressed);
}

function decodeBase64Prefix(b64, maxBytes = 128) {
  const clean = b64.slice(0, Math.ceil((maxBytes * 4) / 3) + 4).replace(/[^A-Za-z0-9+/=]/g, "");
  if (typeof atob === "function") {
    const bin = atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  return Uint8Array.from(Buffer.from(clean, "base64"));
}

// Inspects RIFF WebP chunks to verify lossless `VP8L` compression and reject lossy `VP8 `
// (WebKit/Safari on iPadOS/macOS can emit lossy YUV420 `VP8 ` even when quality === 1.0).
export function isLosslessWebpDataUrl(dataUrl) {
  if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:image/webp;base64,")) {
    return false;
  }
  const b64 = dataUrl.slice("data:image/webp;base64,".length);
  let bytes;
  try {
    bytes = decodeBase64Prefix(b64, 2048);
  } catch {
    return false;
  }
  if (bytes.length < 16) return false;
  const fourcc = (off) => String.fromCharCode(bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]);
  if (fourcc(0) !== "RIFF" || fourcc(8) !== "WEBP") return false;
  let offset = 12;
  let sawVp8L = false;
  while (offset + 8 <= bytes.length) {
    const tag = fourcc(offset);
    if (tag === "VP8 ") return false;
    if (tag === "VP8L") sawVp8L = true;
    const size = (bytes[offset + 4])
      | (bytes[offset + 5] << 8)
      | (bytes[offset + 6] << 16)
      | ((bytes[offset + 7] << 24) >>> 0);
    if (tag === "VP8L") return true;
    offset += 8 + size + (size & 1);
  }
  return sawVp8L;
}

function bytesToBase64(bytes) {
  if (typeof btoa === "function") {
    let bin = "";
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      bin += String.fromCharCode(...bytes.subarray(i, i + step));
    }
    return btoa(bin);
  }
  return Buffer.from(bytes).toString("base64");
}

// Chromium encodes lossless `VP8L` WebP when toDataURL("image/webp", 1.0) is called.
// WebKit (iPadOS 17+ Safari) either falls back to PNG or emits lossy `VP8 ` WebP even at 1.0,
// so we verify the RIFF `VP8L` bitstream chunk before accepting WebP, otherwise exporting PNG.
export function canvasToLosslessImage(canvas) {
  if (typeof canvas?.toDataURL === "function") {
    const webp = canvas.toDataURL("image/webp", 1.0);
    if (isLosslessWebpDataUrl(webp)) {
      return { href: webp, extension: "webp", mimeType: "image/webp" };
    }
    const png = canvas.toDataURL("image/png");
    if (typeof png === "string" && png.startsWith("data:image/png")) {
      return { href: png, extension: "png", mimeType: "image/png" };
    }
  }
  if (wasmCodec && typeof canvas?.getContext === "function") {
    const ctx = canvas.getContext("2d");
    const img = ctx?.getImageData?.(0, 0, canvas.width, canvas.height);
    if (img?.data) {
      const pngBytes = wasmCodec.encodePngRgba(img.data, canvas.width, canvas.height);
      return {
        href: `data:image/png;base64,${bytesToBase64(pngBytes)}`,
        extension: "png",
        mimeType: "image/png",
      };
    }
  }
  throw new Error("Canvas lossless export is unavailable in this environment.");
}
