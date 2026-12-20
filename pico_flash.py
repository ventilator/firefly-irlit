"""Install MicroPython and the Firefly PicoSwitch firmware on a Raspberry Pi Pico (EXPERIMENTAL).

Step 1 copies the bundled MicroPython UF2 to a Pico in BOOTSEL mode (USB drive RPI-RP2 /
RP2350). Step 2 uploads ``firmware/pico/main.py`` over the MicroPython raw REPL, verifies its
SHA-256 on the board, restarts it and checks the ``*IDN?`` reply.
"""

import ctypes
import hashlib
import os
import string
import sys
import time
from pathlib import Path

import serial
from serial.tools import list_ports

from experimental_sources import PICO_VID

FIRMWARE_DIR = Path(__file__).resolve().parent / "firmware" / "pico"
MAIN_PY = FIRMWARE_DIR / "main.py"
MICROPYTHON_VERSION = "1.29.0"
# chip -> (bundled UF2, SHA-256 of the file published on micropython.org)
UF2_IMAGES = {
    "RP2040": ("RPI_PICO-20260824-v1.29.0.uf2",
               "e1160e602e277d85920adb5fe741435edccba9ba6ecadc85fdab75252eeff4e9"),
    "RP2040_W": ("RPI_PICO_W-20260824-v1.29.0.uf2",
                 "f918c0a082c6daf53e27998b7f990ba5f065db2e298b21a34024532a20786794"),
    "RP2350": ("RPI_PICO2-20260824-v1.29.0.uf2",
               "6bfc5d110f293870f60150468dfeec8aec5323b57415a0b9a86e6c334e876e93"),
    "RP2350_W": ("RPI_PICO2_W-20260824-v1.29.0.uf2",
                 "c49c7ed93eb7eeaaa78436b17bd4329e5d4ccbaebc1e79503ad75e0a29c4530e"),
}
CHUNK = 256


def firmware_version():
    for line in MAIN_PY.read_text(encoding="utf-8").splitlines():
        if line.startswith("VERSION ="):
            return line.split("=", 1)[1].strip().strip("\"'")
    raise RuntimeError("Bundled PicoSwitch firmware has no VERSION.")


def bootsel_chip(info):
    """Chip family from a BOOTSEL drive's INFO_UF2.TXT, or None when it is not a Pico."""
    if "RP2350" in info:
        return "RP2350"
    if "RPI-RP2" in info or "Raspberry Pi RP2" in info:
        return "RP2040"
    return None


def _candidate_roots():
    if sys.platform == "win32":
        kernel = ctypes.windll.kernel32
        kernel.SetErrorMode(1)  # no "insert a disk" dialogs for empty card readers
        mask = kernel.GetLogicalDrives()
        for index, letter in enumerate(string.ascii_uppercase):
            root = f"{letter}:\\"
            if mask >> index & 1 and kernel.GetDriveTypeW(root) == 2:  # DRIVE_REMOVABLE
                yield Path(root)
        return
    for base in (Path("/media"), Path("/run/media"), Path("/Volumes")):
        if base.is_dir():
            for path in base.glob("*") if base.name == "Volumes" else base.glob("*/*"):
                yield path


def find_bootsel_drives(roots=None):
    drives = []
    for root in _candidate_roots() if roots is None else roots:
        info_file = Path(root) / "INFO_UF2.TXT"
        try:
            info = info_file.read_text(encoding="ascii", errors="replace")
        except OSError:
            continue
        chip = bootsel_chip(info)
        if chip:
            drives.append(dict(drive=str(root), chip=chip, info=info.strip()))
    return drives


def find_pico_ports():
    return [dict(device=port.device, description=port.description, serial=port.serial_number)
            for port in list_ports.comports() if port.vid == PICO_VID]


def bundled_images():
    images = []
    for chip, (name, digest) in UF2_IMAGES.items():
        path = FIRMWARE_DIR / name
        images.append(dict(chip=chip, file=name, present=path.is_file(), sha256=digest))
    return images


def status(busy_port=None):
    return dict(experimental=True, micropython=MICROPYTHON_VERSION, firmware=firmware_version(),
                bootsel=find_bootsel_drives(), images=bundled_images(),
                ports=[dict(port, inUse=port["device"] == busy_port) for port in find_pico_ports()])


def flash_micropython(drive=None, roots=None, wireless=False):
    drives = find_bootsel_drives(roots)
    if drive is not None:
        drives = [item for item in drives if Path(item["drive"]) == Path(drive)]
    if not drives:
        raise RuntimeError("No Pico in BOOTSEL mode found. Hold BOOTSEL while plugging in the Pico, "
                           "wait for the RPI-RP2 / RP2350 drive, then retry.")
    if len(drives) > 1:
        raise RuntimeError("Several Picos are in BOOTSEL mode; connect only one.")
    target = drives[0]
    chip_key = f"{target['chip']}_W" if wireless else target["chip"]
    name, digest = UF2_IMAGES[chip_key]
    image = (FIRMWARE_DIR / name).read_bytes()
    if hashlib.sha256(image).hexdigest() != digest:
        raise RuntimeError(f"Bundled {name} does not match its published SHA-256; not flashing.")
    destination = Path(target["drive"]) / name
    try:
        with destination.open("wb") as handle:
            handle.write(image)
            handle.flush()
            os.fsync(handle.fileno())
    except OSError as exc:
        # The bootloader may reboot (and drop the drive) as soon as the last block arrives.
        if find_bootsel_drives(roots):
            raise RuntimeError(f"Copying {name} to {target['drive']} failed: {exc}") from exc
    return dict(chip=chip_key, baseChip=target["chip"], wireless=bool(wireless),
                image=name, micropython=MICROPYTHON_VERSION,
                note="The Pico restarts into MicroPython; install the PicoSwitch firmware next.")


class RawRepl:
    def __init__(self, connection):
        self.connection = connection

    def _until(self, marker, timeout=3.0):
        data = b""
        deadline = time.monotonic() + timeout
        while not data.endswith(marker):
            if time.monotonic() > deadline:
                raise RuntimeError(f"MicroPython raw REPL timeout waiting for {marker!r}: {data[-80:]!r}")
            data += self.connection.read(1)
        return data[:-len(marker)]

    def enter(self):
        # Ctrl-C twice stops main.py (the firmware opens the switch), Ctrl-A enters raw REPL.
        self.connection.write(b"\r\x03")
        time.sleep(0.1)
        self.connection.write(b"\x03")
        time.sleep(0.2)
        self.connection.reset_input_buffer()
        self.connection.write(b"\r\x01")
        self._until(b"raw REPL; CTRL-B to exit\r\n>")

    def exec(self, code, timeout=5.0):
        data = code.encode("utf-8")
        for start in range(0, len(data), CHUNK):
            self.connection.write(data[start:start + CHUNK])
            time.sleep(0.01)
        self.connection.write(b"\x04")
        if self.connection.read(2) != b"OK":
            raise RuntimeError("MicroPython raw REPL did not accept the code.")
        output = self._until(b"\x04", timeout)
        error = self._until(b"\x04>", timeout)
        if error:
            raise RuntimeError(f"MicroPython error: {error.decode('utf-8', 'replace').strip()}")
        return output.decode("utf-8", "replace").strip()

    def leave_and_restart(self):
        self.connection.write(b"\x02")  # back to the normal REPL ...
        time.sleep(0.1)
        self.connection.write(b"\x04")  # ... whose soft reset runs main.py


def install_firmware(port=None, connection=None, settle=1.5):
    """Upload main.py, verify it on the board and restart into the PicoSwitch firmware."""
    if connection is None:
        if port is None:
            ports = find_pico_ports()
            if not ports:
                raise RuntimeError("No Raspberry Pi Pico USB serial port found. Flash MicroPython first.")
            if len(ports) > 1:
                raise RuntimeError("Several Pico serial ports found; choose one.")
            port = ports[0]["device"]
        connection = serial.Serial(port, 115200, timeout=0.5, write_timeout=2)
    source = MAIN_PY.read_bytes()
    digest = hashlib.sha256(source).hexdigest()
    try:
        repl = RawRepl(connection)
        repl.enter()
        repl.exec("f=open('firefly_new.py','wb')")
        for start in range(0, len(source), CHUNK):
            repl.exec(f"f.write({source[start:start + CHUNK]!r})")
        repl.exec("f.close()")
        board = repl.exec(
            "import hashlib,binascii\nh=hashlib.sha256()\nf=open('firefly_new.py','rb')\n"
            "while True:\n b=f.read(512)\n if not b: break\n h.update(b)\nf.close()\n"
            "print(binascii.hexlify(h.digest()).decode())")
        if board != digest:
            raise RuntimeError(f"Uploaded firmware checksum mismatch ({board} != {digest}); main.py unchanged.")
        repl.exec("import os\ntry:\n os.remove('main.py')\nexcept OSError:\n pass\nos.rename('firefly_new.py','main.py')")
        repl.leave_and_restart()
        time.sleep(settle)
        connection.reset_input_buffer()
        connection.write(b"\n*IDN?\n")
        identity = ""
        deadline = time.monotonic() + 3
        while not identity.startswith("Firefly,PicoSwitch") and time.monotonic() < deadline:
            identity = connection.read_until(b"\n").decode("ascii", "replace").strip()
        if not identity.startswith("Firefly,PicoSwitch"):
            raise RuntimeError("Firmware installed but the PicoSwitch did not answer *IDN?; replug the Pico.")
    finally:
        connection.close()
    return dict(port=port, identity=identity, firmware=firmware_version(), sha256=digest)


def configure_network(config=None, port=None, connection=None, wait_seconds=8.0):
    """Provision Wi-Fi (STA/AP/off) and BLE on a USB-connected PicoSwitch and poll SYST:NET:STAT?."""
    import json
    if connection is None:
        if port is None:
            ports = find_pico_ports()
            if not ports:
                raise RuntimeError("No Raspberry Pi Pico USB serial port found.")
            if len(ports) > 1:
                raise RuntimeError("Several Pico serial ports found; choose one.")
            port = ports[0]["device"]
        connection = serial.Serial(port, 115200, timeout=1.0, write_timeout=2)
    try:
        connection.reset_input_buffer()
        connection.write(b"\n*IDN?\n")
        identity = ""
        deadline = time.monotonic() + 2.5
        while not identity.startswith("Firefly,PicoSwitch") and time.monotonic() < deadline:
            identity = connection.read_until(b"\n").decode("ascii", "replace").strip()
        if not identity.startswith("Firefly,PicoSwitch"):
            raise RuntimeError("Connected Pico did not answer *IDN? — install Firefly firmware first.")

        def query_line(cmd):
            connection.reset_input_buffer()
            connection.write((cmd + "\n").encode("utf-8"))
            return connection.read_until(b"\n").decode("utf-8", "replace").strip()

        if config is not None:
            if not isinstance(config, dict):
                raise ValueError("Network configuration must be a JSON object.")
            payload = json.dumps(config, separators=(",", ":"))
            connection.write(f"*CLS\nSYST:NET:CFG {payload}\n".encode("utf-8"))
            err = query_line("SYST:ERR?")
            code = err.split(",", 1)[0].strip()
            if code not in ("0", "+0"):
                raise RuntimeError(f"Pico network config rejected: {err}")

        want_sta = isinstance(config, dict) and str(config.get("wifiMode", "")).lower() == "sta" and bool(config.get("ssid"))
        poll_deadline = time.monotonic() + (max(0.5, float(wait_seconds)) if want_sta else 0.0)
        net_state = None
        while True:
            raw = query_line("SYST:NET:STAT?")
            try:
                net_state = json.loads(raw)
            except ValueError as exc:
                raise RuntimeError(f"Invalid SYST:NET:STAT? reply (update Pico firmware): {raw!r}") from exc
            if not want_sta or net_state.get("connected") or time.monotonic() >= poll_deadline:
                break
            time.sleep(0.5)
        return dict(port=port, identity=identity, **net_state)
    finally:
        connection.close()


def main():
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("status", "micropython", "install"))
    parser.add_argument("--port")
    parser.add_argument("--drive")
    parser.add_argument("--wireless", action="store_true", help="Flash wireless Pico W / Pico 2 W MicroPython image")
    args = parser.parse_args()
    if args.action == "status":
        print(status())
    elif args.action == "micropython":
        print(flash_micropython(args.drive, wireless=args.wireless))
    else:
        print(install_firmware(args.port))


if __name__ == "__main__":
    main()
