// One shared probe: static deployments run pure client-side without a local bridge server.
export function compatibleBackend(application, frontend) {
  return application?.name === frontend?.name && application?.version === frontend?.version;
}

export const backendStatus = (async () => {
  if (location.protocol === "file:") return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  try {
    const response = await fetch("/api/status", {cache: "no-store", signal: controller.signal});
    if (!response.ok) return false;
    const body = await response.json();
    const metadata = await fetch("version.json", {cache: "no-store", signal: controller.signal});
    if (!metadata.ok) throw new Error("Cannot read frontend version metadata.");
    const frontend = await metadata.json();
    return { available: true, compatible: compatibleBackend(body?.application, frontend),
      version: body?.application?.version, expected: frontend.version };
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
})();

export const backendAvailable = backendStatus.then(status => !!status?.compatible);
