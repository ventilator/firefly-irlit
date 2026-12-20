const label = document.querySelector(".brand-version");
try {
  const response = await fetch("version.json", {cache: "no-cache"});
  if (!response.ok) throw new Error(`Release metadata: HTTP ${response.status}`);
  const metadata = await response.json();
  if (typeof metadata.version !== "string" || !metadata.version)
    throw new Error("Release metadata is missing its version.");
  label.textContent = `v${metadata.version}`;
} catch (error) {
  label.textContent = "Version unavailable";
  console.error("Cannot load Firefly release metadata", error);
}
