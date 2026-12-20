"""Keithley 2401 SourceMeter RS-232 driver."""

import contextlib
import math
import sys
import time

import serial
from serial.tools import list_ports

KEITHLEY_MODEL = "MODEL 2401"


def _serial_module():
    lockin_mod = sys.modules.get("lockin")
    return getattr(lockin_mod, "serial", serial)


def _list_ports_module():
    lockin_mod = sys.modules.get("lockin")
    return getattr(lockin_mod, "list_ports", list_ports)


class Keithley2401:
    """Voltage-setpoint modulation for a Keithley 2401 source-measure unit."""

    def __init__(self, port):
        self.connection = _serial_module().Serial(port, 57600, timeout=1, write_timeout=1)
        self.port = port
        self.identity = None

    def write(self, command):
        payload = (command.rstrip("\r\n") + "\n").encode("ascii")
        if self.connection.write(payload) != len(payload):
            raise RuntimeError("Incomplete SMU serial write.")
        self.connection.flush()

    def query(self, command):
        self.write(command)
        data = self.connection.read_until(b"\n")
        if not data.endswith(b"\n"):
            raise RuntimeError(f"SMU timeout or incomplete reply to {command}.")
        return data.decode("ascii").strip()

    def identify(self):
        self.connection.reset_input_buffer()
        self.identity = self.query("*IDN?")
        fields = [part.strip() for part in self.identity.split(",")]
        if len(fields) < 2 or fields[1] != KEITHLEY_MODEL:
            raise RuntimeError(f"Not a Keithley 2401 ({KEITHLEY_MODEL}): {self.identity}")
        return self.identity

    def check(self):
        error = self.query(":SYST:ERR?")
        if error.split(",")[0].strip() not in ("0", "+0"):
            raise RuntimeError(f"SMU SCPI error: {error}")

    def output(self, enabled):
        before = time.monotonic()
        self.write(":OUTP ON" if enabled else ":OUTP OFF")
        reply = self.query(":OUTP?")
        after = time.monotonic()
        if reply not in (("1", "+1") if enabled else ("0", "+0")):
            raise RuntimeError(f"SMU output state not confirmed: {reply}")
        return (before + after) / 2, after - before

    def configure(self, current, voltage):
        self.output(False)
        self.write("*RST")
        time.sleep(0.01)
        for command in (
            "*CLS", "SYST:BEEP:STAT 0", ":SOUR:FUNC VOLT",
            ":SOUR:VOLT:MODE FIXED", ":SOUR:VOLT:RANG:AUTO OFF",
            f":SOUR:VOLT:RANG {max(abs(voltage), 0.2):.8g}", ":SOUR:VOLT 0",
            ":SOUR:DEL:AUTO OFF", ":SOUR:DEL 0", ":SENS:FUNC 'VOLT','CURR'",
            ":SENS:VOLT:RANG:AUTO ON", ":SENS:CURR:RANG:AUTO ON",
            f":SENS:CURR:PROT {current:.8g}", ":SYST:RSEN OFF",
            ":SENS:VOLT:NPLC 0.1", ":SENS:CURR:NPLC 0.1",
            ":TRIG:COUN 1", ":ARM:COUN 1", ":FORM:ELEM VOLT,CURR",
        ):
            self.write(command)
        self.check()
        programmed = float(self.query(":SOUR:VOLT?"))
        compliance = float(self.query(":SENS:CURR:PROT?"))
        if self.query(":SOUR:FUNC?").strip("'\"") != "VOLT" or not math.isclose(programmed, 0, abs_tol=1e-6) or not math.isclose(compliance, current, rel_tol=1e-4):
            raise RuntimeError("SMU source/compliance readback differs from requested settings.")

    def set_voltage(self, voltage):
        before = time.monotonic()
        self.write(f":SOUR:VOLT {voltage:.8g}")
        reply = float(self.query(":SOUR:VOLT?"))
        after = time.monotonic()
        if not math.isclose(reply, voltage, rel_tol=1e-4, abs_tol=1e-6):
            raise RuntimeError(f"SMU voltage setpoint not confirmed: {reply}, requested {voltage}.")
        return (before + after) / 2, after - before

    def measure(self):
        fields = self.query(":READ?").split(",")
        if len(fields) != 2:
            raise RuntimeError("Expected SMU VOLT,CURR readback.")
        voltage, current = map(float, fields)
        if not all(math.isfinite(x) and abs(x) < 1e6 for x in (voltage, current)):
            raise RuntimeError("Invalid or overrange electrical reading.")
        self.check()
        return voltage, current

    def release_local(self):
        self.write(":SYST:LOC")

    def close(self):
        try:
            with contextlib.suppress(OSError, RuntimeError, serial.SerialException):
                self.release_local()
        finally:
            self.connection.close()


def discover_k2401():
    observations = []
    for port in _list_ports_module().comports():
        if port.vid != 0x0403:
            continue
        device = None
        try:
            device = Keithley2401(port.device)
            time.sleep(0.15)
            device.identify()
            return device
        except (OSError, RuntimeError, serial.SerialException) as exc:
            observations.append(f"{port.device}: {exc}")
            if device is not None:
                device.close()
    raise RuntimeError("Keithley 2401 SMU not found. " + "; ".join(observations))
