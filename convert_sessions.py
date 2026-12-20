"""Convert legacy sessions (raw frames.u16) to the Zarr/Daily session formats.

    python convert_sessions.py output                  # all sessions -> Debug (frames.zarr), originals kept
    python convert_sessions.py output --mode daily     # derived products only
    python convert_sessions.py output --remove-legacy  # delete frames.u16 after the round trip was verified
"""
import argparse
import csv
import hashlib
import json
import sys
import time
from pathlib import Path

import numpy as np

import storage

BLOCK = 256


def convert_frames(directory, summary):
    directory = storage.data_dir(directory)
    shape = tuple(summary["rawShape"])
    raw = np.memmap(directory / "frames.u16", dtype="<u2", mode="r", shape=shape)
    meta_file = directory / "metadata.u16"
    if meta_file.is_file() and meta_file.stat().st_size != shape[0] * 4 * 256 * 2:
        raise ValueError("Legacy metadata size does not match the recorded frame count.")
    meta = (np.memmap(meta_file, dtype="<u2", mode="r", shape=(shape[0], 4, 256))
            if meta_file.is_file() else None)
    sequences, seconds = [], []
    with open(directory / "samples.csv", newline="", encoding="utf-8") as stream:
        for row in csv.DictReader(stream):
            sequences.append(int(row["sequence"]))
            seconds.append(float(row["seconds"]))
    if len(sequences) != shape[0]:
        raise ValueError("Sample timestamps do not match the recorded frame count.")
    target = directory / "frames.zarr"
    if target.exists():
        raise FileExistsError("Refusing to overwrite an existing Zarr store.")
    store = storage.FrameStore(directory, shape[1:])
    zero = bytes(4 * 256 * 2)
    for i in range(shape[0]):
        store.append(raw[i], meta[i].tobytes() if meta is not None else zero, sequences[i], seconds[i])
    store.close()
    return raw, shape


def verify(directory, raw, shape):
    """Round trip: decoded frames must equal the legacy file bit for bit."""
    decoded = storage.open_frames(directory)
    if tuple(decoded.shape) != tuple(shape):
        raise RuntimeError(f"shape {decoded.shape} != {shape}")
    digest_a, digest_b = hashlib.sha256(), hashlib.sha256()
    for start in range(0, shape[0], BLOCK):
        digest_a.update(np.ascontiguousarray(raw[start:start + BLOCK]).tobytes())
        digest_b.update(np.ascontiguousarray(decoded[start:start + BLOCK], dtype="<u2").tobytes())
    if digest_a.hexdigest() != digest_b.hexdigest():
        raise RuntimeError("decoded Zarr frames differ from frames.u16")
    return digest_a.hexdigest()


def remove_verified_legacy(directory):
    """Remove only individually verified duplicates; never rely on a previous conversion."""
    import zarr

    internal = storage.data_dir(directory)
    legacy_files = [p for p in (internal / "frames.u16", internal / "metadata.u16") if p.is_file()]
    if not legacy_files:
        return []
    if not (internal / "frames.zarr").is_dir():
        raise ValueError("Legacy files retained: no Zarr replacement exists.")
    summary = json.loads((internal / "summary.json").read_text(encoding="utf-8"))
    frame_shape = tuple(summary["rawShape"])
    group = zarr.open_group(str(internal / "frames.zarr"), mode="r")
    verified = []
    # Verify all existing duplicates before deleting any file.
    for path in legacy_files:
        name = "frames" if path.name == "frames.u16" else "metadata"
        array = group[name]
        expected_shape = frame_shape if name == "frames" else (frame_shape[0], 4, 256)
        if (tuple(array.shape) != expected_shape or np.dtype(array.dtype) != np.dtype("<u2")
                or path.stat().st_size != np.prod(array.shape) * 2):
            raise ValueError(f"{path.name} retained: replacement type or size mismatch.")
        raw_digest, decoded_digest = hashlib.sha256(), hashlib.sha256()
        with path.open("rb") as stream:
            for start in range(0, array.shape[0], BLOCK):
                count = min(BLOCK, array.shape[0] - start)
                raw_digest.update(stream.read(count * int(np.prod(array.shape[1:])) * 2))
                decoded_digest.update(np.ascontiguousarray(array[start:start + count], dtype="<u2").tobytes())
        if raw_digest.digest() != decoded_digest.digest():
            raise ValueError(f"{path.name} retained: decoded Zarr data differs from the original.")
        verified.append(dict(file=path.name, bytes=path.stat().st_size, sha256=raw_digest.hexdigest()))
    for path in legacy_files:
        path.unlink()
    return verified


def convert(directory, mode, remove_legacy, pdf):
    directory = Path(directory)
    internal = storage.data_dir(directory)
    summary = json.loads((internal / "summary.json").read_text(encoding="utf-8"))
    if summary.get("state") != "complete":
        return "skipped (not complete)"
    before = sum(p.stat().st_size for p in directory.rglob("*") if p.is_file())
    note = ""
    legacy = internal / "frames.u16"
    if mode == "debug" and legacy.is_file() and not (internal / "frames.zarr").is_dir():
        raw, shape = convert_frames(directory, summary)
        sha = verify(directory, raw, shape)
        del raw
        note = f"frames verified sha256 {sha[:12]}"
    elif mode == "debug" and not legacy.is_file() and not (internal / "frames.zarr").is_dir():
        return "skipped (no frames to convert)"
    if remove_legacy:
        remove_verified_legacy(directory)
    storage.finalize_session(directory, mode, pdf=pdf)
    after = sum(p.stat().st_size for p in directory.rglob("*") if p.is_file())
    return f"{before / 2**20:.0f} MB -> {after / 2**20:.0f} MB {note}"


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("root", type=Path)
    parser.add_argument("--mode", choices=storage.SAVE_MODES, default="debug")
    parser.add_argument("--remove-legacy", action="store_true",
                        help="delete frames.u16/metadata.u16 after successful verification")
    parser.add_argument("--no-pdf", action="store_true")
    parser.add_argument("--only", help="convert one session directory name")
    args = parser.parse_args(argv)
    failures = 0
    for directory in sorted(args.root.glob("lockin-*")):
        if not directory.is_dir() or (args.only and directory.name != args.only):
            continue
        internal = storage.data_dir(directory)
        if not (internal / "summary.json").is_file() or not (internal / "maps.npz").is_file():
            print(f"{directory.name}: skipped (no summary/maps)")
            continue
        started = time.time()
        try:
            result = convert(directory, args.mode, args.remove_legacy, not args.no_pdf)
        except Exception as exc:
            failures += 1
            result = f"FAILED: {exc!r}"
        print(f"{directory.name}: {result} [{time.time() - started:.1f}s]", flush=True)
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
