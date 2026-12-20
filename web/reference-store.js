import { WIDTH, HEIGHT } from "./decoder.js";

const VERSION = 1;
const key = (deviceId, format) => JSON.stringify([VERSION, deviceId, format, WIDTH, HEIGHT]);

function database() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("firefly-camera-references", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("references");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("Reference storage is blocked by another tab."));
  });
}

async function transaction(mode, action) {
  const db = await database();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction("references", mode);
      const request = action(tx.objectStore("references"));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error || new Error("Reference storage transaction aborted."));
      tx.onerror = () => reject(tx.error);
    });
  } finally { db.close(); }
}

export async function loadReference(deviceId, format) {
  const saved = await transaction("readonly", store => store.get(key(deviceId, format)));
  if (!saved) return null;
  if (!(saved.values instanceof Float32Array) || saved.values.length !== WIDTH * HEIGHT ||
      !saved.values.every(Number.isFinite) || !Number.isFinite(saved.capturedAt)) {
    throw new Error("The saved camera reference is invalid. Capture a new uniform reference.");
  }
  return saved;
}

export async function saveReference(deviceId, format, values) {
  if (!deviceId || !(values instanceof Float32Array) || values.length !== WIDTH * HEIGHT ||
      !values.every(Number.isFinite)) throw new Error("Cannot save an invalid camera reference.");
  const saved = { values, capturedAt: Date.now() };
  await transaction("readwrite", store => store.put(saved, key(deviceId, format)));
  return saved;
}
