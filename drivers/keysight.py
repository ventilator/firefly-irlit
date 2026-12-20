"""Keysight EDU36311A (USB-TMC) and E3640A (RS-232) SCPI supply drivers."""

import contextlib
import math
import sys
import time

import serial
from serial.tools import list_ports

try:
    import pyvisa
    from pyvisa.errors import Error as VisaError
except ImportError:
    pyvisa = None

    class VisaError(Exception):
        """Placeholder so link-error handling stays uniform without pyvisa installed."""


class VisaLinkError(OSError):
    """VISA failure surfaced as OSError, like serial.SerialException, so existing handlers apply."""


KEYSIGHT_MODEL = "EDU36311A"
KEYSIGHT_CHANNEL = 1
E3640A_MODEL = "E3640A"
LINK_ERRORS = (OSError, RuntimeError, serial.SerialException, VisaError)


def _pyvisa_module():
    lockin_mod = sys.modules.get("lockin")
    if lockin_mod is not None and hasattr(lockin_mod, "pyvisa"):
        return lockin_mod.pyvisa
    return pyvisa


def _serial_module():
    lockin_mod = sys.modules.get("lockin")
    return getattr(lockin_mod, "serial", serial)


def _list_ports_module():
    lockin_mod = sys.modules.get("lockin")
    return getattr(lockin_mod, "list_ports", list_ports)


class KeysightSupply:
    """Keysight EDU36311A bench supply: voltage-setpoint modulation on one output channel."""

    MAX_VOLTAGE = 6.0
    MAX_CURRENT = 5.0
    MIN_CURRENT = 0.001

    def __init__(self, resource, manager, channel=KEYSIGHT_CHANNEL):
        self.connection = manager.open_resource(resource)
        self.connection.timeout = 3000
        self.connection.read_termination = "\n"
        self.connection.write_termination = "\n"
        self.manager = manager
        self.port = resource
        self.channel = channel
        self.identity = None

    def write(self, command):
        try:
            self.connection.write(command)
        except VisaError as exc:
            raise VisaLinkError(f"VISA write failed ({command}): {exc}") from exc

    def query(self, command):
        try:
            return self.connection.query(command).strip()
        except VisaError as exc:
            raise VisaLinkError(f"VISA query failed ({command}): {exc}") from exc

    def identify(self):
        try:
            self.connection.clear()
        except VisaError as exc:
            raise VisaLinkError(f"VISA device clear failed: {exc}") from exc
        self.identity = self.query("*IDN?")
        fields = [part.strip() for part in self.identity.split(",")]
        if len(fields) < 3 or fields[1].upper() != KEYSIGHT_MODEL:
            raise RuntimeError(f"Not a Keysight {KEYSIGHT_MODEL}: {self.identity}")
        return self.identity

    def check(self):
        error = self.query("SYST:ERR?")
        if error.split(",")[0].strip() not in ("0", "+0"):
            raise RuntimeError(f"Power supply SCPI error: {error}")

    def output(self, enabled):
        before = time.monotonic()
        self.write(f"OUTP {'ON' if enabled else 'OFF'},(@{self.channel})")
        reply = self.query(f"OUTP? (@{self.channel})")
        after = time.monotonic()
        if reply not in (("1", "+1") if enabled else ("0", "+0")):
            raise RuntimeError(f"Power supply output state not confirmed: {reply}")
        return (before + after) / 2, after - before

    def _validate(self, current, voltage):
        if not 0 <= voltage <= self.MAX_VOLTAGE:
            raise ValueError(f"Keysight {KEYSIGHT_MODEL} channel {self.channel} sources "
                             f"0 to {self.MAX_VOLTAGE:g} V only; {voltage:g} V was requested.")
        if not self.MIN_CURRENT <= current <= self.MAX_CURRENT:
            raise ValueError(f"Keysight {KEYSIGHT_MODEL} channel {self.channel} limits current to "
                             f"{self.MIN_CURRENT:g} to {self.MAX_CURRENT:g} A; {current:g} A was requested.")

    def configure(self, current, voltage):
        self._validate(current, voltage)
        self.output(False)
        self.write("*RST")
        time.sleep(0.05)
        protection = min(self.MAX_VOLTAGE, max(voltage * 1.2, 1.0))
        for command in (
            "*CLS",
            f"SOUR:VOLT 0,(@{self.channel})",
            f"SOUR:CURR {current:.6g},(@{self.channel})",
            f"SOUR:VOLT:PROT:LEV {protection:.6g},(@{self.channel})",
            f"OUTP:PROT:CLE (@{self.channel})",
        ):
            self.write(command)
        self.check()
        programmed = float(self.query(f"SOUR:VOLT? (@{self.channel})"))
        limit = float(self.query(f"SOUR:CURR? (@{self.channel})"))
        armed = float(self.query(f"SOUR:VOLT:PROT:LEV? (@{self.channel})"))
        if (not math.isclose(programmed, 0, abs_tol=1e-4)
                or not math.isclose(limit, current, rel_tol=1e-3, abs_tol=1e-4)
                or not math.isclose(armed, protection, rel_tol=1e-3, abs_tol=1e-3)):
            raise RuntimeError("Power supply source, current-limit or over-voltage readback "
                               "differs from requested settings.")

    def set_voltage(self, voltage):
        if not 0 <= voltage <= self.MAX_VOLTAGE:
            raise ValueError(f"Setpoint {voltage:g} V is outside the 0 to {self.MAX_VOLTAGE:g} V channel range.")
        before = time.monotonic()
        self.write(f"SOUR:VOLT {voltage:.6g},(@{self.channel})")
        reply = float(self.query(f"SOUR:VOLT? (@{self.channel})"))
        after = time.monotonic()
        if not math.isclose(reply, voltage, rel_tol=1e-3, abs_tol=1e-3):
            raise RuntimeError(f"Power supply voltage setpoint not confirmed: {reply}, requested {voltage}.")
        return (before + after) / 2, after - before

    def measure(self):
        voltage = float(self.query(f"MEAS:VOLT? (@{self.channel})"))
        current = float(self.query(f"MEAS:CURR? (@{self.channel})"))
        if not all(math.isfinite(x) and abs(x) < 1e6 for x in (voltage, current)):
            raise RuntimeError("Invalid or overrange electrical reading.")
        self.check()
        return voltage, current

    def release_local(self):
        self.write("SYST:LOC")

    def close(self):
        try:
            if self.identity is not None:
                with contextlib.suppress(*LINK_ERRORS):
                    self.release_local()
            self.connection.close()
        finally:
            self.manager.close()


def discover_keysight():
    visa_mod = _pyvisa_module()
    if visa_mod is None:
        raise RuntimeError(f"Keysight {KEYSIGHT_MODEL} support needs PyVISA. Install it with: "
                           r".venv\Scripts\python.exe -m pip install -r requirements-web.txt")
    observations = []
    for backend in ("", "@py"):
        try:
            manager = visa_mod.ResourceManager(backend)
            resources = manager.list_resources("USB?*INSTR")
        except LINK_ERRORS + (ValueError,) as exc:
            observations.append(f"VISA backend {backend or 'default'}: {exc}")
            continue
        for resource in resources:
            device = None
            try:
                device = KeysightSupply(resource, manager)
                device.identify()
                return device
            except LINK_ERRORS + (ValueError,) as exc:
                observations.append(f"{resource}: {exc}")
                if device is not None:
                    with contextlib.suppress(*LINK_ERRORS):
                        device.connection.close()
        manager.close()
    raise RuntimeError(f"Keysight {KEYSIGHT_MODEL} not found on USB-TMC. " + "; ".join(observations))


class E3640ASupply:
    """Keysight (Agilent) E3640A single-output bench supply on RS-232."""

    BAUD = 9600
    MIN_CURRENT = 0.001
    RANGES = (("P8V", 8.0, 3.0, 10.0), ("P20V", 20.0, 1.5, 22.0))

    def __init__(self, port):
        self.connection = _serial_module().Serial(
            port, self.BAUD, bytesize=8, parity="N", stopbits=2,
            timeout=3, write_timeout=2, dsrdtr=True,
        )
        self.port = port
        self.identity = None
        self.max_voltage = self.RANGES[-1][1]

    def write(self, command):
        payload = (command.rstrip("\r\n") + "\n").encode("ascii")
        if self.connection.write(payload) != len(payload):
            raise RuntimeError("Incomplete power supply serial write.")
        self.connection.flush()

    def query(self, command):
        self.write(command)
        data = self.connection.read_until(b"\n")
        if not data.endswith(b"\n"):
            raise RuntimeError(f"Power supply timeout or incomplete reply to {command}.")
        return data.decode("ascii").strip()

    def number(self, command):
        reply = self.query(command)
        try:
            return float(reply)
        except ValueError as exc:
            raise RuntimeError(f"Unreadable power supply reply to {command}: {reply!r}") from exc

    def _ensure_remote(self):
        if getattr(self, "_local_released", False):
            self.write("SYST:REM")
            self._local_released = False

    def release_local(self):
        self.write("SYST:LOC")
        self._local_released = True

    def identify(self):
        self.connection.reset_input_buffer()
        self.write("SYST:REM")
        self._local_released = False
        self.identity = self.query("*IDN?")
        fields = [part.strip() for part in self.identity.split(",")]
        if len(fields) < 3 or fields[1].upper() != E3640A_MODEL:
            raise RuntimeError(f"Not a Keysight {E3640A_MODEL}: {self.identity}")
        return self.identity

    def check(self):
        self._ensure_remote()
        error = self.query("SYST:ERR?")
        if error.split(",")[0].strip() not in ("0", "+0"):
            raise RuntimeError(f"Power supply SCPI error: {error}")

    def output(self, enabled):
        self._ensure_remote()
        before = time.monotonic()
        self.write("OUTP ON" if enabled else "OUTP OFF")
        reply = self.query("OUTP?")
        after = time.monotonic()
        if reply not in (("1", "+1") if enabled else ("0", "+0")):
            raise RuntimeError(f"Power supply output state not confirmed: {reply}")
        return (before + after) / 2, after - before

    def _range(self, current, voltage):
        for name, max_voltage, max_current, protection in self.RANGES:
            if 0 <= voltage <= max_voltage and self.MIN_CURRENT <= current <= max_current:
                return name, max_voltage, protection
        raise ValueError(f"Keysight {E3640A_MODEL} sources 0 to 8 V at up to 3 A or 0 to 20 V at up to "
                         f"1.5 A (minimum {self.MIN_CURRENT:g} A); {voltage:g} V / {current:g} A was requested.")

    def configure(self, current, voltage):
        name, max_voltage, highest = self._range(current, voltage)
        self._ensure_remote()
        self.output(False)
        self.write("*RST")
        time.sleep(0.05)
        protection = min(highest, max(voltage * 1.2, 1.0))
        for command in (
            "*CLS", f"VOLT:RANG {name}", "VOLT 0", f"CURR {current:.6g}",
            f"VOLT:PROT {protection:.6g}", "VOLT:PROT:STAT ON", "VOLT:PROT:CLE",
        ):
            self.write(command)
        self.check()
        self.max_voltage = max_voltage
        programmed = self.number("VOLT?")
        limit = self.number("CURR?")
        armed = self.number("VOLT:PROT?")
        if (self.query("VOLT:RANG?") != name or self.query("VOLT:PROT:STAT?") not in ("1", "+1")
                or not math.isclose(programmed, 0, abs_tol=1e-4)
                or not math.isclose(limit, current, rel_tol=1e-3, abs_tol=1e-4)
                or not math.isclose(armed, protection, rel_tol=1e-3, abs_tol=1e-3)):
            raise RuntimeError("Power supply range, source, current-limit or over-voltage readback "
                               "differs from requested settings.")

    def set_voltage(self, voltage):
        max_voltage = self.max_voltage
        if not 0 <= voltage <= max_voltage:
            raise ValueError(f"Setpoint {voltage:g} V is outside the 0 to {max_voltage:g} V range.")
        self._ensure_remote()
        before = time.monotonic()
        self.write(f"VOLT {voltage:.6g}")
        reply = self.number("VOLT?")
        after = time.monotonic()
        if not math.isclose(reply, voltage, rel_tol=1e-3, abs_tol=1e-3):
            raise RuntimeError(f"Power supply voltage setpoint not confirmed: {reply}, requested {voltage}.")
        return (before + after) / 2, after - before

    def measure(self):
        self._ensure_remote()
        voltage = self.number("MEAS:VOLT?")
        current = self.number("MEAS:CURR?")
        if not all(math.isfinite(x) and abs(x) < 1e6 for x in (voltage, current)):
            raise RuntimeError("Invalid or overrange electrical reading.")
        self.check()
        return voltage, current

    def close(self):
        try:
            with contextlib.suppress(*LINK_ERRORS):
                self.release_local()
        finally:
            self.connection.close()


def discover_e3640a():
    observations = []
    for port in _list_ports_module().comports():
        if port.vid is None:
            continue
        device = None
        try:
            device = E3640ASupply(port.device)
            time.sleep(0.15)
            device.identify()
            return device
        except (OSError, RuntimeError, serial.SerialException) as exc:
            observations.append(f"{port.device}: {exc}")
            if device is not None:
                device.connection.close()
    raise RuntimeError(f"Keysight {E3640A_MODEL} not found on a USB-serial port "
                       "(9600 baud, 8N2, DTR/DSR). " + "; ".join(observations))
