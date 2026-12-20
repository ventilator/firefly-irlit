"""EXPERIMENTAL excitation sources, not yet verified on hardware.

* Riden RD6006 / RD6006P buck supply over its USB (CH340) Modbus-RTU link.
* FNIRSI DPS-150 / DPS-150P programmable buck supply over its USB CDC (AT32 VCP) binary link.
* Firefly PicoSwitch: a Raspberry Pi Pico running ``firmware/pico/main.py`` that switches
  USB VBUS (5 V) to the DUT through a high-side switch and measures it with an INA226.

All drivers follow the lockin.py source interface (identify, check, output, configure,
set_voltage, measure, close) and raise RuntimeError on any unexpected reply so the
safe-OFF handlers in lockin.py stay in charge.
"""

import math
import struct
import time

import serial
from serial.tools import list_ports

PICO_VID = 0x2E8A
DPS150_VID = 0x2E3C
DPS150_PID = 0x5740
DPS150_BAUD = 115200
DPS150_PROTECTIONS = ("", "OVP", "OCP", "OPP", "OTP", "LVP", "REP")
RIDEN_BAUD = 115200
RIDEN_ADDRESS = 1
# Model register value -> (model name, volts per count, amps per count)
RIDEN_MODELS = {
    **{value: ("RD6006", 0.01, 0.001) for value in range(60060, 60065)},
    60065: ("RD6006P", 0.001, 0.0001),
}


def modbus_crc(frame):
    crc = 0xFFFF
    for byte in frame:
        crc ^= byte
        for _ in range(8):
            crc = (crc >> 1) ^ 0xA001 if crc & 1 else crc >> 1
    return struct.pack("<H", crc)


class RidenSupply:
    """Riden RD6006/RD6006P, Modbus RTU holding registers (EXPERIMENTAL, untested on hardware).

    Unipolar buck converter: the programmed current is a constant-current limit, the output
    can reach at most about input voltage / 1.1, and it has hardware OVP/OCP that switch the
    output off. Register map after the Riden protocol used by the open-source rd6006 tools.
    """

    MAX_VOLTAGE = 60.0
    MAX_CURRENT = 6.0
    MIN_CURRENT = 0.001
    REG_ID, REG_V_SET, REG_I_SET, REG_V_OUT, REG_I_OUT = 0, 8, 9, 10, 11
    REG_V_IN, REG_PROTECT, REG_CV_CC, REG_OUTPUT, REG_OVP, REG_OCP = 14, 16, 17, 18, 82, 83

    def __init__(self, port, address=RIDEN_ADDRESS):
        self.connection = serial.Serial(port, RIDEN_BAUD, timeout=0.5, write_timeout=1)
        self.port = port
        self.address = address
        self.identity = None
        self.model = None
        self.volt_step = self.amp_step = None

    def _transact(self, request, reply_length):
        frame = bytes([self.address]) + request
        frame += modbus_crc(frame)
        self.connection.reset_input_buffer()
        if self.connection.write(frame) != len(frame):
            raise RuntimeError("Incomplete Riden serial write.")
        self.connection.flush()
        reply = self.connection.read(5)
        if len(reply) == 5 and reply[1] == request[0] | 0x80:
            if modbus_crc(reply[:3]) != reply[3:5]:
                raise RuntimeError("Riden exception reply has a bad checksum.")
            raise RuntimeError(f"Riden rejected function {request[0]:#04x}: Modbus exception {reply[2]}.")
        reply += self.connection.read(reply_length - len(reply))
        if len(reply) != reply_length:
            raise RuntimeError(f"Riden timeout: {len(reply)} of {reply_length} reply bytes.")
        if modbus_crc(reply[:-2]) != reply[-2:]:
            raise RuntimeError("Riden reply has a bad checksum.")
        if reply[0] != self.address or reply[1] != request[0]:
            raise RuntimeError(f"Unexpected Riden reply header {reply[:2].hex()}.")
        return reply

    def read(self, register, count=1):
        reply = self._transact(struct.pack(">BHH", 0x03, register, count), 5 + 2 * count)
        if reply[2] != 2 * count:
            raise RuntimeError(f"Riden returned {reply[2]} data bytes, expected {2 * count}.")
        return list(struct.unpack(f">{count}H", reply[3:-2]))

    def write_register(self, register, value):
        value = int(round(value))
        if not 0 <= value <= 0xFFFF:
            raise ValueError(f"Riden register value {value} is out of range.")
        request = struct.pack(">BHH", 0x06, register, value)
        if self._transact(request, 8)[1:6] != request:
            raise RuntimeError(f"Riden did not echo the write to register {register}.")

    def identify(self):
        model_id, serial_high, serial_low, firmware = self.read(self.REG_ID, 4)
        if model_id not in RIDEN_MODELS:
            raise RuntimeError(f"Not a supported Riden RD6006/RD6006P (model register {model_id}).")
        self.model, self.volt_step, self.amp_step = RIDEN_MODELS[model_id]
        self.identity = f"Riden,{self.model},{(serial_high << 16) | serial_low},{firmware / 100:.2f}"
        return self.identity

    def _require_identity(self):
        if self.volt_step is None:
            self.identify()

    def check(self):
        protection = self.read(self.REG_PROTECT)[0]
        if protection:
            kind = {1: "over-voltage (OVP)", 2: "over-current (OCP)"}.get(protection, f"code {protection}")
            raise RuntimeError(f"Riden {kind} protection tripped; output is off.")

    def output(self, enabled):
        before = time.monotonic()
        self.write_register(self.REG_OUTPUT, 1 if enabled else 0)
        reply = self.read(self.REG_OUTPUT)[0]
        after = time.monotonic()
        if reply != (1 if enabled else 0):
            raise RuntimeError(f"Riden output state not confirmed: {reply}")
        return (before + after) / 2, after - before

    def configure(self, current, voltage):
        self._require_identity()
        if not (0 <= voltage <= self.MAX_VOLTAGE and self.MIN_CURRENT <= current <= self.MAX_CURRENT):
            raise ValueError(f"Riden {self.model} sources 0 to {self.MAX_VOLTAGE:g} V at "
                             f"{self.MIN_CURRENT:g} to {self.MAX_CURRENT:g} A; {voltage:g} V / {current:g} A was requested.")
        self.output(False)
        supply = self.read(self.REG_V_IN)[0] * 0.01
        if voltage > supply / 1.1:
            raise RuntimeError(f"Riden input is {supply:.2f} V; {voltage:g} V needs at least "
                               f"{voltage * 1.1:.2f} V input.")
        protection_v = min(self.MAX_VOLTAGE + 2, max(voltage * 1.2, 1.0))
        protection_i = min(self.MAX_CURRENT + 0.2, current * 1.2 + 0.01)
        for register, value in ((self.REG_V_SET, 0), (self.REG_I_SET, current / self.amp_step),
                                (self.REG_OVP, protection_v / self.volt_step),
                                (self.REG_OCP, protection_i / self.amp_step)):
            self.write_register(register, value)
        programmed, limit = self.read(self.REG_V_SET, 2)
        ovp, ocp = self.read(self.REG_OVP, 2)
        if (programmed != 0 or not math.isclose(limit * self.amp_step, current, abs_tol=self.amp_step)
                or not math.isclose(ovp * self.volt_step, protection_v, abs_tol=self.volt_step)
                or not math.isclose(ocp * self.amp_step, protection_i, abs_tol=self.amp_step)):
            raise RuntimeError("Riden source, current-limit or OVP/OCP readback differs from requested settings.")

    def set_voltage(self, voltage):
        self._require_identity()
        if not 0 <= voltage <= self.MAX_VOLTAGE:
            raise ValueError(f"Setpoint {voltage:g} V is outside the 0 to {self.MAX_VOLTAGE:g} V range.")
        before = time.monotonic()
        self.write_register(self.REG_V_SET, voltage / self.volt_step)
        reply = self.read(self.REG_V_SET)[0] * self.volt_step
        after = time.monotonic()
        if not math.isclose(reply, voltage, abs_tol=self.volt_step):
            raise RuntimeError(f"Riden voltage setpoint not confirmed: {reply}, requested {voltage}.")
        return (before + after) / 2, after - before

    def measure(self):
        self._require_identity()
        registers = self.read(self.REG_V_OUT, self.REG_PROTECT - self.REG_V_OUT + 1)
        voltage = registers[0] * self.volt_step
        current = registers[self.REG_I_OUT - self.REG_V_OUT] * self.amp_step
        protection = registers[-1]
        if protection:
            raise RuntimeError(f"Riden protection tripped (code {protection}); output is off.")
        return voltage, current

    def close(self):
        self.connection.close()


def discover_riden():
    observations = []
    ports = sorted((port for port in list_ports.comports() if port.vid is not None and port.vid != PICO_VID),
                   key=lambda port: port.vid != 0x1A86)  # CH340 bridges (the Riden's own) first
    for port in ports:
        device = None
        try:
            device = RidenSupply(port.device)
            device.identify()
            return device
        except (OSError, RuntimeError, serial.SerialException) as exc:
            observations.append(f"{port.device}: {exc}")
            if device is not None:
                device.connection.close()
    raise RuntimeError("Riden RD6006 not found on a USB-serial port (Modbus RTU, 115200 baud, address 1). "
                       + "; ".join(observations))


class PicoSwitch:
    """Firefly PicoSwitch firmware on a Raspberry Pi Pico (EXPERIMENTAL, untested on hardware).

    A fixed USB VBUS (about 5 V) output: ``VOLT`` > 0 closes the high-side switch, ``VOLT 0``
    opens it. The current setting is a latched firmware over-current trip, NOT a regulated
    limit, so the DUT needs its own current limiting (series resistor).
    """

    NOMINAL_VOLTAGE = 5.0
    MAX_CURRENT = 0.5

    def __init__(self, port):
        self.connection = serial.Serial(port, 115200, timeout=1, write_timeout=1)
        self.port = port
        self.identity = None

    def write(self, command):
        payload = (command.rstrip("\r\n") + "\n").encode("ascii")
        if self.connection.write(payload) != len(payload):
            raise RuntimeError("Incomplete PicoSwitch serial write.")
        self.connection.flush()

    def query(self, command):
        self.write(command)
        data = self.connection.read_until(b"\n")
        if not data.endswith(b"\n"):
            raise RuntimeError(f"PicoSwitch timeout or incomplete reply to {command}.")
        return data.decode("ascii", "replace").strip()

    def number(self, command):
        reply = self.query(command)
        try:
            return float(reply)
        except ValueError as exc:
            raise RuntimeError(f"Unreadable PicoSwitch reply to {command}: {reply!r}") from exc

    def identify(self):
        self.connection.reset_input_buffer()
        # A blank line flushes any partial command left by an earlier session.
        self.write("")
        time.sleep(0.05)
        self.connection.reset_input_buffer()
        self.identity = self.query("*IDN?")
        fields = [part.strip() for part in self.identity.split(",")]
        if len(fields) < 4 or fields[:2] != ["Firefly", "PicoSwitch"]:
            raise RuntimeError(f"Not a Firefly PicoSwitch (install the firmware first): {self.identity}")
        return self.identity

    def check(self):
        error = self.query("SYST:ERR?")
        if error.split(",")[0].strip() not in ("0", "+0"):
            raise RuntimeError(f"PicoSwitch error: {error}")

    def output(self, enabled):
        before = time.monotonic()
        self.write("OUTP ON" if enabled else "OUTP OFF")
        reply = self.query("OUTP?")
        after = time.monotonic()
        if reply != ("1" if enabled else "0"):
            self.check()
            raise RuntimeError(f"PicoSwitch output state not confirmed: {reply}")
        return (before + after) / 2, after - before

    def configure(self, current, voltage):
        if not math.isclose(voltage, self.NOMINAL_VOLTAGE) or not 0.001 <= current <= self.MAX_CURRENT:
            raise ValueError(f"PicoSwitch switches a fixed {self.NOMINAL_VOLTAGE:g} V with a 0.001 to "
                             f"{self.MAX_CURRENT:g} A trip; {voltage:g} V / {current:g} A was requested.")
        self.output(False)
        for command in ("*CLS", "OUTP:PROT:CLE", "VOLT 0", f"CURR {current:.6g}"):
            self.write(command)
        self.check()
        if (not math.isclose(self.number("VOLT?"), 0, abs_tol=1e-6)
                or not math.isclose(self.number("CURR?"), current, rel_tol=1e-4)):
            raise RuntimeError("PicoSwitch switch state or trip-limit readback differs from requested settings.")

    def set_voltage(self, voltage):
        if voltage != 0 and not math.isclose(voltage, self.NOMINAL_VOLTAGE):
            raise ValueError(f"PicoSwitch only switches 0 or {self.NOMINAL_VOLTAGE:g} V; {voltage:g} V requested.")
        before = time.monotonic()
        self.write(f"VOLT {voltage:.6g}")
        reply = self.number("VOLT?")
        after = time.monotonic()
        if not math.isclose(reply, voltage, abs_tol=1e-6):
            self.check()
            raise RuntimeError(f"PicoSwitch switch state not confirmed: {reply}, requested {voltage}.")
        return (before + after) / 2, after - before

    def measure(self):
        reply = self.query("MEAS?")
        try:
            voltage, current = (float(part) for part in reply.split(","))
        except ValueError as exc:
            raise RuntimeError(f"Unreadable PicoSwitch measurement: {reply!r}") from exc
        self.check()
        return voltage, current

    def close(self):
        self.connection.close()


def discover_pico():
    observations = []
    for port in list_ports.comports():
        if port.vid != PICO_VID:
            continue
        device = None
        try:
            device = PicoSwitch(port.device)
            device.identify()
            return device
        except (OSError, RuntimeError, serial.SerialException) as exc:
            observations.append(f"{port.device}: {exc}")
            if device is not None:
                device.connection.close()
    raise RuntimeError("Firefly PicoSwitch not found (Raspberry Pi USB serial, VID 2E8A). Install the "
                       "firmware from the PicoSwitch panel. " + "; ".join(observations))


def dps150_checksum(register, data):
    return (register + len(data) + sum(data)) & 0xFF


def dps150_packet(command, register, data):
    payload = bytes([data]) if isinstance(data, int) else bytes(data)
    return bytes([0xF1, command, register, len(payload), *payload, dps150_checksum(register, payload)])


class Dps150Supply:
    """FNIRSI DPS-150 / DPS-150P programmable DC buck supply over USB CDC binary protocol.

    Unipolar buck converter (0-30 V, 0-5 A, 150 W max; output cannot exceed input voltage).
    Uses the Artery AT32 Virtual COM Port (VID 0x2E3C, PID 0x5740).
    """

    HEADER_RX = 0xF0
    HEADER_TX = 0xF1
    CMD_GET = 0xA1
    CMD_BAUD = 0xB0
    CMD_SET = 0xB1
    CMD_SESSION = 0xC1

    REG_V_SET = 0xC1
    REG_I_SET = 0xC2
    REG_OVP = 0xD1
    REG_OCP = 0xD2
    REG_OPP = 0xD3
    REG_OUTPUT = 0xDB
    REG_MODEL = 0xDE
    REG_HW = 0xDF
    REG_FW = 0xE0
    REG_ALL = 0xFF

    MAX_VOLTAGE = 30.0
    MAX_CURRENT = 5.0
    MIN_CURRENT = 0.001
    MAX_POWER = 150.0

    def __init__(self, port):
        self.connection = serial.Serial(port, DPS150_BAUD, timeout=0.2, write_timeout=1)
        self.connection.dtr = False
        self.connection.rts = True
        self.port = port
        self.identity = None
        self.model = None
        self._buffer = bytearray()
        self._session_open = False

    def _send(self, frame):
        if self.connection.write(frame) != len(frame):
            raise RuntimeError("Incomplete DPS-150 serial write.")
        self.connection.flush()

    def _read_packet(self, expected_register, timeout=0.8):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            waiting = getattr(self.connection, "in_waiting", 0)
            chunk = self.connection.read(waiting if waiting else 1)
            if chunk:
                self._buffer.extend(chunk)
            i = 0
            while i <= len(self._buffer) - 6:
                if self._buffer[i] == self.HEADER_RX and self._buffer[i + 1] == self.CMD_GET:
                    reg = self._buffer[i + 2]
                    dlen = self._buffer[i + 3]
                    end = i + 4 + dlen
                    if end >= len(self._buffer):
                        break
                    payload = bytes(self._buffer[i + 4 : i + 4 + dlen])
                    if dps150_checksum(reg, payload) == self._buffer[end]:
                        del self._buffer[: end + 1]
                        if reg == expected_register:
                            return payload
                        i = 0
                        continue
                i += 1
            if i > 0:
                del self._buffer[:i]
        raise RuntimeError(f"DPS-150 timeout waiting for register 0x{expected_register:02X}.")

    def _ensure_session(self):
        if self._session_open:
            return
        self._buffer.clear()
        self.connection.reset_input_buffer()
        self._send(dps150_packet(self.CMD_SESSION, 0, 1))
        self._session_open = True
        time.sleep(0.05)
        self._send(dps150_packet(self.CMD_BAUD, 0, 5))
        time.sleep(0.05)

    def release_local(self):
        """Exit PC control mode so physical buttons and rotary knob work locally."""
        if self._session_open:
            self._send(dps150_packet(self.CMD_SESSION, 0, 0))
            self._session_open = False

    def _query(self, register, timeout=0.8):
        self._ensure_session()
        self._buffer.clear()
        self.connection.reset_input_buffer()
        self._send(dps150_packet(self.CMD_GET, register, 0))
        return self._read_packet(register, timeout=timeout)

    def _write_float(self, register, value):
        self._ensure_session()
        self._send(dps150_packet(self.CMD_SET, register, struct.pack("<f", float(value))))

    def _read_all(self):
        payload = self._query(self.REG_ALL)
        if len(payload) < 119:
            raise RuntimeError(f"DPS-150 status blob too short: {len(payload)} bytes.")
        f32 = lambda offset: struct.unpack_from("<f", payload, offset)[0]
        prot_idx = payload[108]
        protection = DPS150_PROTECTIONS[prot_idx] if prot_idx < len(DPS150_PROTECTIONS) else ""
        return {
            "input_voltage": f32(0),
            "set_voltage": f32(4),
            "set_current": f32(8),
            "output_voltage": f32(12),
            "output_current": f32(16),
            "output_power": f32(20),
            "temperature": f32(24),
            "ovp": f32(76),
            "ocp": f32(80),
            "opp": f32(84),
            "output_enabled": payload[107] == 1,
            "protection": protection,
            "mode": "CC" if payload[109] == 0 else "CV",
        }

    def identify(self):
        self._session_open = False
        self._ensure_session()
        model = self._query(self.REG_MODEL).decode("ascii", "replace").strip()
        if not model.startswith("DPS-150"):
            raise RuntimeError(f"Not a supported FNIRSI DPS-150 supply (model {model!r}).")
        hw = self._query(self.REG_HW).decode("ascii", "replace").strip()
        fw = self._query(self.REG_FW).decode("ascii", "replace").strip()
        self.model = model
        self.identity = f"FNIRSI,{model},{hw},{fw}"
        return self.identity

    def _require_identity(self):
        if self.model is None:
            self.identify()

    def _raise_if_protected(self, status):
        prot = status["protection"]
        if prot == "LVP":
            raise RuntimeError(
                f"DPS-150 low input voltage (LVP, Vin = {status['input_voltage']:.2f} V): "
                "connect a USB-C PD or DC barrel-jack power supply (5-32 V); output is off."
            )
        if prot:
            raise RuntimeError(f"DPS-150 {prot} protection tripped; output is off.")

    def check(self):
        self._raise_if_protected(self._read_all())

    def output(self, enabled):
        self._ensure_session()
        before = time.monotonic()
        self._send(dps150_packet(self.CMD_SET, self.REG_OUTPUT, 1 if enabled else 0))
        status = self._read_all()
        after = time.monotonic()
        if status["output_enabled"] != bool(enabled):
            raise RuntimeError(f"DPS-150 output state not confirmed: {status['output_enabled']}.")
        return (before + after) / 2, after - before

    def configure(self, current, voltage):
        self._require_identity()
        if not (math.isfinite(voltage) and math.isfinite(current)):
            raise ValueError("DPS-150 voltage and current must be finite numbers.")
        if not (0 <= voltage <= self.MAX_VOLTAGE and self.MIN_CURRENT <= current <= self.MAX_CURRENT):
            raise ValueError(f"FNIRSI {self.model} sources 0 to {self.MAX_VOLTAGE:g} V at "
                             f"{self.MIN_CURRENT:g} to {self.MAX_CURRENT:g} A; {voltage:g} V / {current:g} A was requested.")
        if voltage * current > self.MAX_POWER + 1e-6:
            raise ValueError(f"FNIRSI {self.model} is limited to {self.MAX_POWER:g} W; "
                             f"{voltage:g} V * {current:g} A = {voltage * current:.1f} W was requested.")
        self.output(False)
        status = self._read_all()
        supply = status["input_voltage"]
        if status["protection"] == "LVP" or supply < 5.0:
            raise RuntimeError(
                f"DPS-150 low input voltage (LVP, Vin = {supply:.2f} V): "
                "connect a USB-C PD or DC barrel-jack power supply (5-32 V)."
            )
        if voltage > supply + 0.05:
            raise RuntimeError(f"DPS-150 input is {supply:.2f} V; cannot regulate {voltage:g} V "
                               f"(buck supply requires input >= target voltage).")
        protection_v = min(self.MAX_VOLTAGE + 0.5, max(voltage * 1.2, 1.0))
        protection_i = min(self.MAX_CURRENT + 0.1, current * 1.2 + 0.01)
        protection_p = min(self.MAX_POWER, max(voltage * current * 1.25, 1.0))
        for register, value in (
            (self.REG_V_SET, 0.0),
            (self.REG_I_SET, current),
            (self.REG_OVP, protection_v),
            (self.REG_OCP, protection_i),
            (self.REG_OPP, protection_p),
        ):
            self._write_float(register, value)
        status = self._read_all()
        if (not math.isclose(status["set_voltage"], 0.0, abs_tol=0.01)
                or not math.isclose(status["set_current"], current, abs_tol=0.01)
                or not math.isclose(status["ovp"], protection_v, abs_tol=0.05)
                or not math.isclose(status["ocp"], protection_i, abs_tol=0.05)):
            raise RuntimeError("DPS-150 source, current-limit or OVP/OCP readback differs from requested settings.")

    def set_voltage(self, voltage):
        self._require_identity()
        if not math.isfinite(voltage) or not 0 <= voltage <= self.MAX_VOLTAGE:
            raise ValueError(f"Setpoint {voltage:g} V is outside the 0 to {self.MAX_VOLTAGE:g} V range.")
        before = time.monotonic()
        self._write_float(self.REG_V_SET, voltage)
        status = self._read_all()
        after = time.monotonic()
        self._raise_if_protected(status)
        if voltage > status["input_voltage"] + 0.05:
            raise RuntimeError(f"DPS-150 input is {status['input_voltage']:.2f} V; cannot supply {voltage:g} V.")
        if not math.isclose(status["set_voltage"], voltage, abs_tol=0.01):
            raise RuntimeError(f"DPS-150 voltage setpoint not confirmed: {status['set_voltage']}, requested {voltage}.")
        return (before + after) / 2, after - before

    def measure(self):
        self._require_identity()
        status = self._read_all()
        self._raise_if_protected(status)
        return status["output_voltage"], status["output_current"]

    def close(self):
        try:
            self.release_local()
        except (OSError, RuntimeError, serial.SerialException):
            pass
        finally:
            self.connection.close()


def discover_dps150():
    observations = []
    ports = [port for port in list_ports.comports() if port.vid == DPS150_VID and port.pid == DPS150_PID]
    for port in ports:
        device = None
        try:
            device = Dps150Supply(port.device)
            device.identify()
            return device
        except (OSError, RuntimeError, serial.SerialException) as exc:
            observations.append(f"{port.device}: {exc}")
            if device is not None:
                device.close()
    raise RuntimeError("FNIRSI DPS-150 / DPS-150P not found on a USB-serial port (VID 2E3C, PID 5740). "
                       + "; ".join(observations))
