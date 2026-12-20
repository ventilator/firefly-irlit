"""Build a self-contained offline EXE; run with the Windows build environment."""

import argparse
import hashlib
import importlib.metadata
import json
from pathlib import Path
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from app_metadata import VERSION


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ffmpeg", type=Path, required=True, help="Redistributable FFmpeg build")
    parser.add_argument("--ffmpeg-notices", type=Path, required=True,
                        help="Folder containing the unmodified FFmpeg LICENSE and README.txt")
    args = parser.parse_args()
    if sys.platform != "win32":
        parser.error("Build this Windows EXE on Windows.")
    if not args.ffmpeg.is_file():
        parser.error("FFmpeg executable not found.")
    for name in ["LICENSE", "README.txt"]:
        if not (args.ffmpeg_notices / name).is_file():
            parser.error(f"FFmpeg distribution is missing {name}.")
    build = ROOT / "build" / "standalone"
    build.mkdir(parents=True, exist_ok=True)
    licenses = build / "licenses"
    licenses.mkdir(exist_ok=True)
    components = []
    for distribution in importlib.metadata.distributions():
        name = distribution.metadata["Name"]
        if name.lower() in {"pip", "setuptools", "pyinstaller", "pyinstaller-hooks-contrib", "pillow"}:
            continue
        components.append(f"{name} {distribution.version}: {distribution.metadata.get('Home-page', '')}")
        for file in distribution.files or []:
            if any(word in str(file).lower() for word in ("license", "copying", "notice")) and ".dist-info" in str(file):
                source = Path(distribution.locate_file(file))
                if source.is_file():
                    destination = licenses / name / str(file).split(".dist-info", 1)[1].lstrip("/\\")
                    destination.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(source, destination)
    shutil.copy2(ROOT / "LICENSE", licenses / "FIREFLY-GPL-3.txt")
    shutil.copytree(args.ffmpeg_notices, licenses / "ffmpeg", dirs_exist_ok=True,
                    ignore=shutil.ignore_patterns("bin", "doc", "presets"))
    python_license = Path(sys.base_prefix) / "LICENSE.txt"
    if python_license.is_file():
        shutil.copy2(python_license, licenses / "PYTHON-LICENSE.txt")
    (licenses / "COMPONENTS.txt").write_text(
        "Firefly source: see repository README.md and LICENSE\n"
        "Bundled FFmpeg: https://www.gyan.dev/ffmpeg/builds/ (see ffmpeg/README.txt).\n"
        "Corresponding source/build scripts: https://github.com/GyanD/codexffmpeg\n"
        "FFmpeg source: https://ffmpeg.org/download.html#get-sources\n\n" + "\n".join(sorted(components)),
        encoding="utf-8")
    from PIL import Image
    icon = build / "firefly.ico"
    Image.open(ROOT / "web" / "assets" / "firefly-icon.png").save(icon, sizes=[
        (16, 16), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
    metadata = build / "version-info.txt"
    version = tuple([int(part) for part in VERSION.split(".")] + [0] * (4 - len(VERSION.split("."))))
    metadata.write_text(
        "VSVersionInfo(ffi=FixedFileInfo(filevers=" + repr(version) +
        ",prodvers=" + repr(version) + ",mask=0x3f,flags=0,OS=0x40004,fileType=1,subtype=0,date=(0,0)),"
        "kids=[StringFileInfo([StringTable('040904B0',[StringStruct('CompanyName','Firefly contributors'),"
        "StringStruct('FileDescription','Firefly offline thermal camera application'),"
        f"StringStruct('FileVersion','{VERSION}'),StringStruct('ProductName','Firefly'),"
        f"StringStruct('ProductVersion','{VERSION}'),StringStruct('LegalCopyright','GPL-3.0; see bundled licenses')"
        "])]),VarFileInfo([VarStruct('Translation',[1033,1200])])])", encoding="utf-8")
    name = f"Firefly-{VERSION}-Windows-x64"
    command = [sys.executable, "-m", "PyInstaller", "--noconfirm", "--clean", "--onefile",
               "--windowed", "--name", name, "--icon", str(icon), "--version-file", str(metadata),
               "--distpath", str(ROOT / "dist"), "--workpath", str(build / "pyinstaller"),
               "--specpath", str(build), "--add-binary", f"{args.ffmpeg.resolve()};bin"]
    for source, target in [(ROOT / "web", "web"), (ROOT / "examples", "examples"),
                           (ROOT / "firmware", "firmware"), (licenses, "licenses"), (ROOT / "README.md", ".")]:
        command.extend(["--add-data", f"{source};{target}"])
    for module in ["zarr", "numcodecs", "pyvisa_py", "comtypes", "libusb_package"]:
        command.extend(["--collect-all", module])
    command.extend(["--hidden-import", "serial.tools.list_ports_windows", str(ROOT / "firefly.py")])
    subprocess.run(command, cwd=ROOT, check=True)
    executable = ROOT / "dist" / f"{name}.exe"
    with executable.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    (ROOT / "dist" / f"{name}.exe.sha256").write_text(f"{digest}  {name}.exe\n", encoding="ascii")
    print(json.dumps({"file": str(executable), "version": VERSION,
                      "sha256": digest, "size": executable.stat().st_size}))


if __name__ == "__main__":
    main()
