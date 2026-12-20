"""Organize saved sessions and regenerate reports, without hardware access.

python migrate_sessions.py output --remove-legacy --log migration.json
"""
import argparse
import json
import re
from pathlib import Path

import convert_sessions
import storage


def migrate(directory, remove_legacy=False, pdf=True):
    directory = Path(directory)
    internal = storage.organize_session(directory)
    result = dict(session=directory.name, removed=[], retained=None)
    summary_path = internal / "summary.json"
    if not summary_path.is_file():
        raise ValueError(f"{directory.name}: no summary; files preserved in raw.")
    summary = json.loads(summary_path.read_text(encoding="utf-8"))
    if remove_legacy:
        try:
            if (internal / "frames.u16").is_file() and not (internal / "frames.zarr").exists():
                # Partial acquisitions can be archived without marking them complete.
                raw, shape = convert_sessions.convert_frames(directory, summary)
                convert_sessions.verify(directory, raw, shape)
                del raw
            result["removed"] = convert_sessions.remove_verified_legacy(directory)
        except (ValueError, KeyError, OSError) as exc:
            result["retained"] = str(exc)
    mode = summary.get("storage", {}).get("mode", "debug" if storage.has_frames(directory) else "daily")
    summary["storage"] = dict(schema="irlit-session/2", mode=mode,
                              frames="raw/frames.zarr" if (internal / "frames.zarr").is_dir() else
                              "raw/frames.u16" if (internal / "frames.u16").is_file() else None)
    storage._atomic_text(summary_path, json.dumps(summary, indent=2, allow_nan=False))
    if summary.get("state") == "complete":
        storage.refresh_report(directory, pdf=pdf)
    else:
        storage.write_manifest_and_crate(directory, summary, mode)
        directory.with_suffix(".zip").unlink(missing_ok=True)
    problems = storage.verify_manifest(directory)
    if problems:
        raise ValueError(f"Integrity check failed: {problems}")
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("--remove-legacy", action="store_true")
    parser.add_argument("--no-pdf", action="store_true")
    parser.add_argument("--only")
    parser.add_argument("--log", type=Path, required=True)
    args = parser.parse_args()
    results = []
    failures = 0
    for directory in sorted(args.root.iterdir()):
        if not directory.is_dir() or not re.fullmatch(r"lockin-\d{8}-\d{6}-\d{6}", directory.name):
            continue
        if args.only and directory.name != args.only:
            continue
        try:
            result = migrate(directory, args.remove_legacy, not args.no_pdf)
        except (OSError, ValueError, RuntimeError, KeyError) as exc:
            result = dict(session=directory.name, error=str(exc))
            failures += 1
        results.append(result)
        storage._atomic_text(args.log, json.dumps(results, indent=2))
        print(json.dumps(result), flush=True)
    recovered = sum(item["bytes"] for result in results for item in result.get("removed", []))
    print(f"{len(results)} sessions; {failures} failures; {recovered / 2**30:.2f} GiB recovered.", flush=True)
    return bool(failures)


if __name__ == "__main__":
    raise SystemExit(main())
