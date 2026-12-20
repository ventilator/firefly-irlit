// Shared local bridge probe: checks same-origin first, then http://127.0.0.1:8765 over CORS
// so https://infrared.venti.blue/ can connect directly to the native Rust firefly-bridge.
export const LOCAL_BRIDGE_ORIGIN = "http://127.0.0.1:8765";
export const BRIDGE_RELEASES_URL = "https://github.com/ventilator/firefly-irlit/releases/latest";

let resolvedOrigin = "";

export function apiUrl(path) {
  return `${resolvedOrigin}${path}`;
}

export function compatibleBackend(application, frontend) {
  return application?.name === frontend?.name && application?.version === frontend?.version;
}

async function probeOrigin(origin, frontend, signal) {
  try {
    const response = await fetch(`${origin}/api/status`, {
      cache: "no-store",
      mode: origin ? "cors" : "same-origin",
      signal,
    });
    if (!response.ok) return null;
    const body = await response.json();
    if (!body?.application) return null;
    return {
      available: true,
      compatible: compatibleBackend(body.application, frontend),
      version: body.application.version,
      expected: frontend.version,
      origin,
      bridge: body.bridge || "local",
    };
  } catch {
    return null;
  }
}

export async function reprobeBackend(timeoutMs = 2000) {
  if (location.protocol === "file:") return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const metadata = await fetch("version.json", { cache: "no-store", signal: controller.signal });
    if (!metadata.ok) return false;
    const frontend = await metadata.json();

    const sameOrigin = await probeOrigin("", frontend, controller.signal);
    if (sameOrigin) {
      resolvedOrigin = "";
      return sameOrigin;
    }

    if (location.origin !== LOCAL_BRIDGE_ORIGIN && !new URLSearchParams(location.search).has("nobridge")) {
      const localBridge = await probeOrigin(LOCAL_BRIDGE_ORIGIN, frontend, controller.signal);
      if (localBridge) {
        resolvedOrigin = LOCAL_BRIDGE_ORIGIN;
        return localBridge;
      }
    }
    return false;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export const backendStatus = reprobeBackend(2500);
export const backendAvailable = backendStatus.then(status => !!status?.compatible);
