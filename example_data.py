"""Portable result-only examples; never reads or writes a sensor frame series."""

import argparse
import hashlib
import json
import math
import re
import shutil
import tempfile
from pathlib import Path

import numpy as np

import storage
from lockin import MAP_NAMES, validate_settings

SCHEMA = "firefly-overlay-example/1"
MAPS_FILENAME = "maps.f32.gz"
MAX_EXAMPLE_BYTES = 10_000_000
UPSTREAM = "https://github.com/smicbee/IRLIT-Py-Thermal"
UNITS = {
    "cold": "ADC", "delta": "ADC", "amplitude": "ADC", "phase": "degrees",
    "inphase": "ADC", "quadrature": "ADC", "noise": "ADC", "snr": "1", "drift": "ADC/s",
}


def read_example(directory):
    directory = Path(directory)
    metadata = json.loads((directory / "example.json").read_text(encoding="utf-8"))
    if (metadata.get("schema") != SCHEMA
            or not re.fullmatch(r"lockin-\d{8}-\d{6}-\d{6}", metadata.get("id", ""))
            or metadata.get("bands") != list(MAP_NAMES)):
        raise ValueError(f"Invalid overlay example schema, identifier or bands: {directory}")
    if (not isinstance(metadata.get("label"), str) or not metadata["label"].strip()
            or len(metadata["label"]) > 120 or type(metadata.get("default")) is not bool):
        raise ValueError(f"Invalid overlay example label/default: {directory}")
    blob = (directory / MAPS_FILENAME).read_bytes()
    if hashlib.sha256(blob).hexdigest() != metadata.get("sha256"):
        raise ValueError(f"Overlay example map checksum differs: {directory}")
    summary = metadata["summary"]
    shape = summary.get("rawShape")
    if (summary.get("state") != "complete" or summary.get("rawDtype") != "<u2"
            or type(summary.get("samples")) is not int or summary["samples"] < 1
            or shape != [summary["samples"], 192, 256]
            or not isinstance(summary.get("elapsed"), (int, float))
            or not math.isfinite(summary["elapsed"]) or summary["elapsed"] <= 0):
        raise ValueError(f"Invalid overlay example acquisition provenance: {directory}")
    validate_settings(summary["settings"])
    stack = storage.decode_f32_gz(blob)
    if stack.dtype != np.dtype("float32") or stack.shape != (len(MAP_NAMES), 192, 256):
        raise ValueError(f"Expected float32 CYX result maps, not a frame stack: {directory}")
    maps = dict(zip(MAP_NAMES, stack))
    if any(np.isinf(image).any() or (name != "phase" and not np.isfinite(image).all())
           for name, image in maps.items()):
        raise ValueError(f"Invalid overlay example map values: {directory}")
    indices = metadata.get("excludedPixelIndices", [])
    if (not isinstance(indices, list)
            or any(type(i) is not int or not 0 <= i < 192 * 256 for i in indices)):
        raise ValueError(f"Invalid overlay example pixel mask: {directory}")
    evaluation = metadata.get("evaluation", {})
    if not isinstance(evaluation, dict) or not isinstance(evaluation.get("view", {}), dict):
        raise ValueError(f"Invalid overlay example evaluation: {directory}")
    return metadata, maps


def install_examples(examples_root, output_root):
    """Materialize writable, ignored evaluation copies; never overwrite local sessions."""
    examples_root, output_root = Path(examples_root), Path(output_root)
    directories = sorted(p for p in examples_root.iterdir() if p.is_dir())
    if not 2 <= len(directories) <= 3:
        raise ValueError("Expected two or three bundled overlay examples.")
    size = sum(p.stat().st_size for p in examples_root.rglob("*") if p.is_file())
    if size > MAX_EXAMPLE_BYTES:
        raise ValueError("Bundled overlay examples exceed the 10 MB budget.")
    if any({p.name for p in d.iterdir()} != {MAPS_FILENAME, "example.json"} for d in directories):
        raise ValueError(f"Bundled examples may contain only {MAPS_FILENAME} and example.json.")
    loaded = [read_example(d) for d in directories]
    identifiers = [metadata["id"] for metadata, _ in loaded]
    if len(set(identifiers)) != len(identifiers) or sum(m["default"] for m, _ in loaded) != 1:
        raise ValueError("Examples must have unique identifiers and exactly one default.")
    output_root.mkdir(parents=True, exist_ok=True)
    for source, (metadata, maps) in zip(directories, loaded):
        target = output_root / metadata["id"]
        if target.exists():
            internal = storage.data_dir(target)
            if not all((internal / name).is_file() for name in ("summary.json", "maps.npz", "cold.npz")):
                raise FileExistsError(f"An incomplete local session blocks example installation: {target}")
            continue
        with tempfile.TemporaryDirectory(prefix=".example-", dir=output_root) as temporary:
            staging = Path(temporary) / metadata["id"]
            raw = staging / "raw"
            raw.mkdir(parents=True)
            summary = {**metadata["summary"], "exampleSchema": SCHEMA,
                       "storage": {"schema": "irlit-session/2", "mode": "daily", "frames": None}}
            (raw / "summary.json").write_text(json.dumps(summary, indent=2, allow_nan=False), encoding="utf-8")
            np.savez_compressed(raw / "maps.npz", **maps)
            np.savez_compressed(raw / "cold.npz", cold=maps["cold"], noise=maps["noise"])
            evaluation = {**metadata.get("evaluation", {}), "label": metadata["label"]}
            (raw / "evaluation.json").write_text(json.dumps(evaluation, indent=2), encoding="utf-8")
            if metadata.get("excludedPixelIndices"):
                valid = np.ones((192, 256), dtype=bool)
                valid.flat[metadata["excludedPixelIndices"]] = False
                np.savez_compressed(raw / "valid-pixels.npz", valid=valid)
            shutil.copyfile(source / MAPS_FILENAME, raw / "example.f32.gz")
            shutil.copyfile(source / "example.json", raw / "example.json")
            staging.rename(target)
    default_file = output_root / "lockin-default-example.json"
    if not default_file.exists():
        metadata = next(m for m, _ in loaded if m["default"])
        default_file.write_text(json.dumps({"id": metadata["id"], "label": metadata["label"]}), encoding="utf-8")
    return identifiers


def export_example(session, destination, label, default=False):
    """Explicit allowlist export: maps and reviewed metadata, never traces or raw frames."""
    session, destination = Path(session), Path(destination)
    raw = storage.data_dir(session)
    original = json.loads((raw / "summary.json").read_text(encoding="utf-8"))
    summary = {name: original[name] for name in (
        "state", "elapsed", "samples", "rawShape", "rawDtype", "units", "phaseConvention", "timing",
    ) if name in original}
    summary["settings"] = validate_settings(original["settings"])
    summary["settings"]["saveMode"] = "daily"
    with np.load(raw / "maps.npz", allow_pickle=False) as stored:
        stack = np.stack([np.asarray(stored[name], dtype=np.float32) for name in MAP_NAMES])
    destination.mkdir(parents=True, exist_ok=False)
    encoded = storage.encode_f32_gz(stack)
    (destination / MAPS_FILENAME).write_bytes(encoded)
    metadata = dict(schema=SCHEMA, id=session.name, label=label, default=default,
                    bands=list(MAP_NAMES), units=UNITS, summary=summary,
                    provenance={"repository": UPSTREAM, "session": session.name,
                                "note": "Result maps only; float32 as served by the web API. No raw frames or traces."},
                    sha256=hashlib.sha256(encoded).hexdigest())
    evaluation_file = raw / "evaluation.json"
    if evaluation_file.exists():
        evaluation = json.loads(evaluation_file.read_text(encoding="utf-8"))
        metadata["evaluation"] = {"view": evaluation.get("view", {})}
    validity_file = raw / "valid-pixels.npz"
    if validity_file.exists():
        with np.load(validity_file, allow_pickle=False) as stored:
            metadata["excludedPixelIndices"] = np.flatnonzero(~stored["valid"].astype(bool)).tolist()
    (destination / "example.json").write_text(json.dumps(metadata, indent=2, allow_nan=False), encoding="utf-8")
    _, decoded = read_example(destination)
    for index, name in enumerate(MAP_NAMES):
        np.testing.assert_array_equal(decoded[name], stack[index])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("session", type=Path)
    parser.add_argument("destination", type=Path)
    parser.add_argument("--label", required=True)
    parser.add_argument("--default", action="store_true")
    args = parser.parse_args()
    export_example(args.session, args.destination, args.label, args.default)
