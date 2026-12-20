import ast
import hashlib
import importlib.util
import struct
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import pico_flash
from experimental_sources import (
    Dps150Supply,
    PicoSwitch,
    RidenSupply,
    discover_dps150,
    discover_pico,
    dps150_checksum,
    modbus_crc,
)
from lockin import LockInService, voltage_ceiling, validate_settings

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("picoswitch_firmware", ROOT / "firmware" / "pico" / "main.py")
firmware = importlib.util.module_from_spec(spec)
spec.loader.exec_module(firmware)


class FakeRiden:
    """Modbus-RTU register model of an RD6006 on the other end of the serial link."""

    def __init__(self, model=60062, supply_volts=24.0):
        self.registers = {0: model, 1: 0, 2: 12345, 3: 140, 14: int(supply_volts * 100)}
        self.pending = b""
        self.writes = []
        self.corrupt = False

    def reset_input_buffer(self):
        self.pending = b""

    def flush(self):
        pass

    def close(self):
        pass

    def write(self, frame):
        assert modbus_crc(frame[:-2]) == frame[-2:]
        address, function, register, value = struct.unpack(">BBHH", frame[:6])
        if function == 0x03:
            if register == 99:
                body = bytes([address, 0x83, 2])
            else:
                data = b"".join(struct.pack(">H", self.registers.get(register + i, 0)) for i in range(value))
                body = bytes([address, 3, len(data)]) + data
        else:
            self.registers[register] = value
            self.writes.append((register, value))
            if register == 18 and value == 0:
                self.registers[16] = 0
            body = frame[:6]
        reply = body + modbus_crc(body)
        self.pending += reply[:-1] + bytes([reply[-1] ^ 0xFF]) if self.corrupt else reply
        return len(frame)

    def read(self, size):
        data, self.pending = self.pending[:size], self.pending[size:]
        return data


class RidenTests(unittest.TestCase):
    def supply(self, fake):
        with patch("experimental_sources.serial.Serial", return_value=fake):
            return RidenSupply("COM9")

    def test_modbus_crc_matches_the_reference_frame(self):
        self.assertEqual(modbus_crc(bytes.fromhex("010300000003")), bytes.fromhex("05cb"))

    def test_identifies_model_scaling_and_rejects_other_devices(self):
        device = self.supply(FakeRiden())
        self.assertEqual(device.identify(), "Riden,RD6006,12345,1.40")
        self.assertEqual((device.volt_step, device.amp_step), (0.01, 0.001))
        device = self.supply(FakeRiden(model=60065))
        device.identify()
        self.assertEqual((device.model, device.volt_step, device.amp_step), ("RD6006P", 0.001, 0.0001))
        with self.assertRaisesRegex(RuntimeError, "Not a supported Riden"):
            self.supply(FakeRiden(model=60121)).identify()

    def test_configure_programs_zero_limit_and_hardware_protection(self):
        fake = FakeRiden()
        device = self.supply(fake)
        device.configure(0.03, 3.3)
        self.assertEqual(fake.writes[0], (18, 0))
        self.assertEqual(dict(fake.writes[1:]), {8: 0, 9: 30, 82: 396, 83: 46})

    def test_configure_requires_input_headroom(self):
        fake = FakeRiden(supply_volts=12)
        device = self.supply(fake)
        with self.assertRaisesRegex(RuntimeError, "needs at least"):
            device.configure(0.1, 11.5)
        self.assertEqual(fake.writes, [(18, 0)])

    def test_switching_measuring_and_protection_trip(self):
        fake = FakeRiden()
        device = self.supply(fake)
        device.output(True)
        _, bracket = device.set_voltage(5)
        self.assertEqual(fake.registers[8], 500)
        self.assertGreaterEqual(bracket, 0)
        fake.registers.update({10: 498, 11: 123})
        voltage, current = device.measure()
        self.assertAlmostEqual(voltage, 4.98)
        self.assertAlmostEqual(current, 0.123)
        fake.registers[16] = 2
        with self.assertRaisesRegex(RuntimeError, "protection tripped"):
            device.measure()
        with self.assertRaisesRegex(RuntimeError, "over-current"):
            device.check()

    def test_link_faults_are_runtime_errors(self):
        fake = FakeRiden()
        device = self.supply(fake)
        with self.assertRaisesRegex(RuntimeError, "Modbus exception 2"):
            device.read(99)
        fake.corrupt = True
        with self.assertRaisesRegex(RuntimeError, "bad checksum"):
            device.identify()
        fake.corrupt = False
        fake.write = lambda frame: len(frame)
        with self.assertRaisesRegex(RuntimeError, "timeout"):
            device.identify()


class FakeIna:
    def __init__(self, present=True):
        self.present = present
        self.shunt = 0
        self.bus = 0
        self.config = None

    def readfrom_mem(self, address, register, size):
        if not self.present:
            raise OSError(19)
        value = {0xFE: 0x5449, 0x01: self.shunt & 0xFFFF, 0x02: self.bus}[register]
        return bytes([value >> 8, value & 0xFF])

    def writeto_mem(self, address, register, data):
        self.config = (register, bytes(data))


class FakePin:
    def __init__(self):
        self.state = None

    def value(self, state):
        self.state = state


class FakePicoSerial:
    """USB serial link to the real firmware Controller."""

    def __init__(self, controller):
        self.controller = controller
        self.pending = b""

    def write(self, data):
        for line in data.decode().split("\n")[:-1]:
            reply = self.controller.handle(line)
            if reply is not None:
                self.pending += (reply + "\r\n").encode()
        return len(data)

    def read_until(self, marker):
        index = self.pending.find(marker)
        line, self.pending = (self.pending[:index + 1], self.pending[index + 1:]) if index >= 0 else (self.pending, b"")
        return line

    def reset_input_buffer(self):
        self.pending = b""

    def flush(self):
        pass

    def close(self):
        pass


class PicoSwitchTests(unittest.TestCase):
    def rig(self, present=True):
        ina, gate = FakeIna(present), FakePin()
        controller = firmware.Controller(ina, gate, FakePin(), uid="e66038b7")
        with patch("experimental_sources.serial.Serial", return_value=FakePicoSerial(controller)), \
                patch("experimental_sources.time.sleep"):
            device = PicoSwitch("COM12")
            device.identify()
        return device, controller, ina, gate

    def test_gate_is_open_at_boot_and_sensor_is_configured(self):
        _, controller, ina, gate = self.rig()
        self.assertEqual(gate.state, 0)
        self.assertEqual(ina.config, (0x00, bytes([firmware.INA_CONFIG >> 8, firmware.INA_CONFIG & 0xFF])))
        self.assertTrue(controller.ina)

    def test_host_driver_switches_and_measures_through_the_firmware(self):
        device, controller, ina, gate = self.rig()
        self.assertEqual(device.identity, f"Firefly,PicoSwitch,e66038b7,{firmware.VERSION}")
        device.configure(0.05, 5.0)
        self.assertEqual(controller.trip, 0.05)
        device.output(True)
        self.assertEqual(gate.state, 0)
        ina.shunt, ina.bus = 800, 3960  # 20 mA, 4.95 V
        device.set_voltage(5.0)
        self.assertEqual(gate.state, 1)
        voltage, current = device.measure()
        self.assertAlmostEqual(voltage, 4.95)
        self.assertAlmostEqual(current, 0.02)
        device.set_voltage(0)
        self.assertEqual(gate.state, 0)
        device.output(False)
        with self.assertRaises(ValueError):
            device.set_voltage(3.3)
        with self.assertRaises(ValueError):
            device.configure(0.05, 3.3)

    def test_over_current_trip_latches_open_and_is_reported(self):
        device, controller, ina, gate = self.rig()
        device.configure(0.05, 5.0)
        device.output(True)
        device.set_voltage(5.0)
        ina.shunt = 2400  # 60 mA
        controller.poll()
        self.assertEqual(gate.state, 0)
        with self.assertRaisesRegex(RuntimeError, "Over-current trip"):
            device.set_voltage(5.0)
        self.assertEqual(gate.state, 0)
        ina.shunt = 0
        device.configure(0.05, 5.0)
        device.output(True)
        device.set_voltage(5.0)
        self.assertEqual(gate.state, 1)

    def test_output_refused_without_current_sensor(self):
        device, controller, _, gate = self.rig(present=False)
        self.assertFalse(controller.ina)
        with self.assertRaisesRegex(RuntimeError, "INA226 not detected"):
            device.output(True)
        self.assertEqual(gate.state, 0)

    def test_discovery_requires_the_firefly_firmware(self):
        ports = [Mock(vid=0x0403, device="COM3"), Mock(vid=0x2E8A, device="COM12")]
        repl = Mock()
        repl.write.side_effect = len
        repl.read_until.return_value = b">>> \r\n"
        with patch("experimental_sources.list_ports.comports", return_value=ports), \
                patch("experimental_sources.serial.Serial", return_value=repl) as serial_class, \
                patch("experimental_sources.time.sleep"):
            with self.assertRaisesRegex(RuntimeError, "Install the firmware"):
                discover_pico()
        self.assertEqual([call.args[0] for call in serial_class.call_args_list], ["COM12"])


class FakeDps150:
    """Binary-protocol model of an FNIRSI DPS-150 / DPS-150P on the other end of the serial link."""

    def __init__(self, model="DPS-150P", hw="V1.0", fw="V1.6", supply_volts=20.13):
        self.model = model
        self.hw = hw
        self.fw = fw
        self.supply_volts = supply_volts
        self.set_v = 0.0
        self.set_i = 1.0
        self.out_v = 0.0
        self.out_i = 0.0
        self.ovp = 30.5
        self.ocp = 5.1
        self.opp = 150.0
        self.output_enabled = False
        self.protection = 0
        self.session_open = False
        self.corrupt = False
        self.pending = b""
        self.closed = False
        self.dtr = True
        self.rts = False

    @property
    def in_waiting(self):
        return len(self.pending)

    def reset_input_buffer(self):
        self.pending = b""

    def flush(self):
        pass

    def close(self):
        self.closed = True

    def _reply(self, register, payload):
        chk = dps150_checksum(register, payload)
        if self.corrupt:
            chk ^= 0xFF
        return bytes([0xF0, 0xA1, register, len(payload), *payload, chk])

    def _all_payload(self):
        buf = bytearray(139)
        struct.pack_into("<f", buf, 0, self.supply_volts)
        struct.pack_into("<f", buf, 4, self.set_v)
        struct.pack_into("<f", buf, 8, self.set_i)
        struct.pack_into("<f", buf, 12, self.out_v)
        struct.pack_into("<f", buf, 16, self.out_i)
        struct.pack_into("<f", buf, 20, self.out_v * self.out_i)
        struct.pack_into("<f", buf, 24, 28.5)
        struct.pack_into("<f", buf, 76, self.ovp)
        struct.pack_into("<f", buf, 80, self.ocp)
        struct.pack_into("<f", buf, 84, self.opp)
        buf[107] = 1 if self.output_enabled else 0
        buf[108] = self.protection
        buf[109] = 1
        struct.pack_into("<f", buf, 111, 30.0)
        struct.pack_into("<f", buf, 115, 5.1)
        return bytes(buf)

    def write(self, frame):
        assert frame[0] == 0xF1
        cmd, reg, dlen = frame[1], frame[2], frame[3]
        payload = frame[4 : 4 + dlen]
        assert frame[4 + dlen] == dps150_checksum(reg, payload)
        if cmd == 0xC1 and reg == 0:
            self.session_open = payload[0] == 1
        elif cmd == 0xB1:
            assert self.session_open, "DPS-150P ignores CMD_SET when PC session is closed"
            if reg == 0xC1:
                self.set_v = struct.unpack("<f", payload)[0]
            elif reg == 0xC2:
                self.set_i = struct.unpack("<f", payload)[0]
            elif reg == 0xD1:
                self.ovp = struct.unpack("<f", payload)[0]
            elif reg == 0xD2:
                self.ocp = struct.unpack("<f", payload)[0]
            elif reg == 0xD3:
                self.opp = struct.unpack("<f", payload)[0]
            elif reg == 0xDB:
                self.output_enabled = payload[0] == 1
                if not self.output_enabled:
                    self.protection = 0
        elif cmd == 0xA1:
            assert self.session_open, "DPS-150P ignores CMD_GET when PC session is closed"
            # Inject an unsolicited 0xC3 telemetry push before the requested reply to test filtering.
            push = struct.pack("<fff", self.out_v, self.out_i, self.out_v * self.out_i)
            self.pending += self._reply(0xC3, push)
            if reg == 0xDE:
                self.pending += self._reply(0xDE, self.model.encode("ascii"))
            elif reg == 0xDF:
                self.pending += self._reply(0xDF, self.hw.encode("ascii"))
            elif reg == 0xE0:
                self.pending += self._reply(0xE0, self.fw.encode("ascii"))
            elif reg == 0xFF:
                self.pending += self._reply(0xFF, self._all_payload())
        return len(frame)

    def read(self, size):
        data, self.pending = self.pending[:size], self.pending[size:]
        return data


class Dps150Tests(unittest.TestCase):
    def supply(self, fake):
        with patch("experimental_sources.serial.Serial", return_value=fake), \
                patch("experimental_sources.time.sleep"):
            return Dps150Supply("COM15")

    def test_identifies_model_and_rejects_other_devices(self):
        fake = FakeDps150()
        device = self.supply(fake)
        with patch("experimental_sources.time.sleep"):
            self.assertEqual(device.identify(), "FNIRSI,DPS-150P,V1.0,V1.6")
        self.assertTrue(fake.session_open)
        device.close()
        self.assertFalse(fake.session_open)
        self.assertTrue(fake.closed)
        with patch("experimental_sources.time.sleep"), self.assertRaisesRegex(RuntimeError, "Not a supported FNIRSI"):
            self.supply(FakeDps150(model="OTHER-100")).identify()

    def test_configure_programs_zero_limit_and_hardware_protection(self):
        fake = FakeDps150(supply_volts=20.13)
        device = self.supply(fake)
        with patch("experimental_sources.time.sleep"):
            device.configure(1.0, 5.0)
        self.assertFalse(fake.output_enabled)
        self.assertAlmostEqual(fake.set_v, 0.0, places=3)
        self.assertAlmostEqual(fake.set_i, 1.0, places=3)
        self.assertAlmostEqual(fake.ovp, 6.0, places=2)
        self.assertAlmostEqual(fake.ocp, 1.21, places=2)

    def test_configure_requires_input_headroom(self):
        fake = FakeDps150(supply_volts=12.0)
        device = self.supply(fake)
        with patch("experimental_sources.time.sleep"), self.assertRaisesRegex(RuntimeError, "cannot regulate"):
            device.configure(1.0, 15.0)
        self.assertFalse(fake.output_enabled)

    def test_misconfigurations_rejected(self):
        # Under-voltage input (< 5 V) / LVP guidance
        with patch("experimental_sources.time.sleep"), self.assertRaisesRegex(RuntimeError, "USB-C PD or DC barrel-jack"):
            self.supply(FakeDps150(supply_volts=3.73)).configure(0.5, 3.0)
        # LVP protection flag on check()
        fake_lvp = FakeDps150(supply_volts=3.73)
        fake_lvp.protection = 5  # LVP
        with patch("experimental_sources.time.sleep"), self.assertRaisesRegex(RuntimeError, "USB-C PD or DC barrel-jack"):
            self.supply(fake_lvp).check()
        # Non-finite values
        device = self.supply(FakeDps150())
        with patch("experimental_sources.time.sleep"), self.assertRaises(ValueError):
            device.configure(float("nan"), 5.0)
        # set_voltage above current input voltage
        fake = FakeDps150(supply_volts=12.0)
        device = self.supply(fake)
        with patch("experimental_sources.time.sleep"):
            device.identify()
        with self.assertRaisesRegex(RuntimeError, "cannot supply"):
            device.set_voltage(15.0)
        # Benign DPS-150P startup code 10 does not trigger a false protection fault
        fake.protection = 10
        device.check()

    def test_switching_measuring_and_protection_trip(self):
        fake = FakeDps150()
        device = self.supply(fake)
        with patch("experimental_sources.time.sleep"):
            device.identify()
        _, out_bracket = device.output(True)
        self.assertTrue(fake.output_enabled)
        self.assertGreaterEqual(out_bracket, 0)
        _, v_bracket = device.set_voltage(5.0)
        self.assertAlmostEqual(fake.set_v, 5.0, places=3)
        self.assertGreaterEqual(v_bracket, 0)
        fake.out_v, fake.out_i = 5.0, 0.494
        voltage, current = device.measure()
        self.assertAlmostEqual(voltage, 5.0, places=3)
        self.assertAlmostEqual(current, 0.494, places=3)
        fake.protection = 3  # OPP
        with self.assertRaisesRegex(RuntimeError, "OPP protection tripped"):
            device.measure()
        with self.assertRaisesRegex(RuntimeError, "OPP protection tripped"):
            device.check()

    def test_release_local_unlocks_buttons_and_next_command_reopens_session(self):
        fake = FakeDps150()
        device = self.supply(fake)
        with patch("experimental_sources.time.sleep"):
            device.identify()
            self.assertTrue(fake.session_open)
            device.release_local()
            self.assertFalse(fake.session_open)
            self.assertFalse(fake.closed)
            device.output(False)
            self.assertTrue(fake.session_open)
            device.release_local()
            self.assertFalse(fake.session_open)
            device.configure(0.015, 3.0)
            self.assertTrue(fake.session_open)

    def test_discovery_filters_by_vid_pid(self):
        ports = [
            Mock(vid=0x0403, pid=0x6010, device="COM13"),
            Mock(vid=0x2E3C, pid=0x5740, device="COM15"),
        ]
        fake = FakeDps150()
        with patch("experimental_sources.list_ports.comports", return_value=ports), \
                patch("experimental_sources.serial.Serial", return_value=fake) as serial_class, \
                patch("experimental_sources.time.sleep"):
            device = discover_dps150()
        self.assertEqual(device.identity, "FNIRSI,DPS-150P,V1.0,V1.6")
        self.assertEqual([call.args[0] for call in serial_class.call_args_list], ["COM15"])


class ExperimentalSettingsTests(unittest.TestCase):
    def test_source_limits(self):
        self.assertEqual(validate_settings({"source": "rd6006", "voltage": 60, "current": 6})["voltage"], 60)
        self.assertEqual(validate_settings({"source": "dps150", "voltage": 20, "current": 5})["voltage"], 20)
        self.assertEqual(validate_settings({"source": "pico", "voltage": 5, "current": .5})["current"], .5)
        for item in ({"source": "rd6006", "voltage": 61}, {"source": "rd6006", "current": 6.1},
                     {"source": "rd6006", "frequency": 2}, {"source": "dps150", "voltage": 31},
                     {"source": "dps150", "current": 5.1}, {"source": "dps150", "frequency": 2},
                     {"source": "pico", "voltage": 3.3}, {"source": "pico", "voltage": 5, "current": .6},
                     {"source": "k2401", "voltage": 21}):
            with self.subTest(item=item), self.assertRaises(ValueError):
                validate_settings(item)

    def test_fixed_voltage_source_refuses_curve_trace_and_tolerates_usb_vbus(self):
        service = LockInService(Mock(session=1), ".")
        service.smu = Mock()
        service.source = "pico"
        with self.assertRaisesRegex(ValueError, "fixed output voltage"):
            service.measure_electrical({"source": "pico", "voltage": 5, "checkMode": "curve"})
        self.assertGreater(voltage_ceiling("pico", 5), 5.25)
        self.assertLess(voltage_ceiling("k2401", 5), 5.26)


class FakeRawRepl:
    """MicroPython raw REPL that understands the installer's file-transfer statements."""

    def __init__(self, identity="Firefly,PicoSwitch,e66038b7,0.1.0"):
        self.files = {}
        self.pending = b""
        self.code = b""
        self.raw = False
        self.identity = identity
        self.closed = False

    def write(self, data):
        if data == b"\r\x01":
            self.raw, self.pending = True, b"raw REPL; CTRL-B to exit\r\n>"
        elif data == b"\x02":
            self.raw = False
        elif data == b"\x04" and self.raw:
            self.pending += b"OK" + self._run(self.code.decode()) + b"\x04\x04>"
            self.code = b""
        elif self.raw:
            self.code += data
        elif data == b"\n*IDN?\n":
            self.pending += b"MPY: soft reboot\r\n" + self.identity.encode() + b"\r\n"
        return len(data)

    def _run(self, code):
        if code.startswith("f=open("):
            self.files["firefly_new.py"] = b""
        elif code.startswith("f.write("):
            self.files["firefly_new.py"] += ast.literal_eval(code[len("f.write("):-1])
        elif code.startswith("import hashlib"):
            return hashlib.sha256(self.files["firefly_new.py"]).hexdigest().encode() + b"\r\n"
        elif code.startswith("import os"):
            self.files["main.py"] = self.files.pop("firefly_new.py")
        return b""

    def read(self, size):
        data, self.pending = self.pending[:size], self.pending[size:]
        return data

    def read_until(self, marker):
        index = self.pending.find(marker)
        line, self.pending = (self.pending[:index + 1], self.pending[index + 1:]) if index >= 0 else (self.pending, b"")
        return line

    def reset_input_buffer(self):
        if not self.raw:
            self.pending = b""

    def close(self):
        self.closed = True


class PicoFlashTests(unittest.TestCase):
    def test_bootsel_drive_detection(self):
        with tempfile.TemporaryDirectory() as first, tempfile.TemporaryDirectory() as second, \
                tempfile.TemporaryDirectory() as other:
            Path(first, "INFO_UF2.TXT").write_text("UF2 Bootloader v3.0\nModel: Raspberry Pi RP2\nBoard-ID: RPI-RP2\n")
            Path(second, "INFO_UF2.TXT").write_text("UF2 Bootloader v1.0\nModel: Raspberry Pi RP2350\nBoard-ID: RP2350\n")
            Path(other, "INFO_UF2.TXT").write_text("Board-ID: SAMD21G18A-Feather-v0\n")
            drives = pico_flash.find_bootsel_drives([first, second, other, "Z:\\missing"])
        self.assertEqual([item["chip"] for item in drives], ["RP2040", "RP2350"])

    def test_bundled_images_match_their_published_checksums(self):
        for item in pico_flash.bundled_images():
            with self.subTest(chip=item["chip"]):
                path = pico_flash.FIRMWARE_DIR / item["file"]
                self.assertEqual(hashlib.sha256(path.read_bytes()).hexdigest(), item["sha256"])

    def test_flash_copies_the_image_for_the_detected_chip(self):
        with tempfile.TemporaryDirectory() as drive:
            Path(drive, "INFO_UF2.TXT").write_text("Model: Raspberry Pi RP2350\nBoard-ID: RP2350\n")
            result = pico_flash.flash_micropython(roots=[drive])
            image = Path(drive, pico_flash.UF2_IMAGES["RP2350"][0])
            self.assertEqual(result["chip"], "RP2350")
            self.assertEqual(hashlib.sha256(image.read_bytes()).hexdigest(), pico_flash.UF2_IMAGES["RP2350"][1])
        with self.assertRaisesRegex(RuntimeError, "No Pico in BOOTSEL mode"):
            pico_flash.flash_micropython(roots=[])

    def test_install_uploads_verifies_and_restarts_the_firmware(self):
        board = FakeRawRepl()
        with patch("pico_flash.time.sleep"):
            result = pico_flash.install_firmware(port="COM12", connection=board, settle=0)
        self.assertEqual(board.files, {"main.py": pico_flash.MAIN_PY.read_bytes()})
        self.assertEqual(result["identity"], board.identity)
        self.assertTrue(board.closed)

    def test_install_refuses_a_corrupted_upload(self):
        board = FakeRawRepl()
        original = board._run

        def corrupt(code):
            if code.startswith("f.write(") and not board.files["firefly_new.py"]:
                board.files["firefly_new.py"] = b"#"
            return original(code)

        board._run = corrupt
        with patch("pico_flash.time.sleep"), self.assertRaisesRegex(RuntimeError, "checksum mismatch"):
            pico_flash.install_firmware(port="COM12", connection=board, settle=0)
        self.assertNotIn("main.py", board.files)

    def test_flash_wireless_selects_pico_w_and_pico2_w_uf2s(self):
        self.assertIn("RP2040_W", pico_flash.UF2_IMAGES)
        self.assertIn("RP2350_W", pico_flash.UF2_IMAGES)
        with tempfile.TemporaryDirectory() as rp2040_drive, tempfile.TemporaryDirectory() as rp2350_drive:
            Path(rp2040_drive, "INFO_UF2.TXT").write_text("Model: Raspberry Pi RP2\nBoard-ID: RPI-RP2\n")
            Path(rp2350_drive, "INFO_UF2.TXT").write_text("Model: Raspberry Pi RP2350\nBoard-ID: RP2350\n")
            res1 = pico_flash.flash_micropython(roots=[rp2040_drive], wireless=True)
            res2 = pico_flash.flash_micropython(roots=[rp2350_drive], wireless=True)
            self.assertEqual(res1["chip"], "RP2040_W")
            self.assertEqual(res2["chip"], "RP2350_W")
            self.assertTrue(Path(rp2040_drive, pico_flash.UF2_IMAGES["RP2040_W"][0]).is_file())
            self.assertTrue(Path(rp2350_drive, pico_flash.UF2_IMAGES["RP2350_W"][0]).is_file())


class PicoWirelessFirmwareTests(unittest.TestCase):
    @staticmethod
    def _absent_i2c():
        ina = Mock()
        ina.readfrom_mem.side_effect = OSError("no INA226")
        return ina

    def test_syst_net_cfg_and_stat_preserve_case_and_never_echo_password(self):
        import json as _json

        with tempfile.TemporaryDirectory() as tmp:
            cfg_file = str(Path(tmp, "wifi.json"))
            bridge = firmware.WirelessBridge(uid="a1b2c3d4", config_path=cfg_file, hardware=False)
            gate = Mock()
            led = Mock()
            ctrl = firmware.Controller(self._absent_i2c(), gate, led, uid="a1b2c3d4", net=bridge)

            stat0 = _json.loads(ctrl.handle("SYST:NET:STAT?"))
            self.assertEqual(stat0["bleName"], "Firefly-Pico-c3d4")
            self.assertNotIn("password", stat0)

            reply = ctrl.handle(
                'SYST:NET:CFG {"wifiMode":"sta","ssid":"MyLab_5G","password":"SecretMixedCase!99","ble":true}'
            )
            self.assertIsNone(reply)
            self.assertEqual(ctrl.handle("SYST:ERR?"), '0,"No error"')
            saved = _json.loads(Path(cfg_file).read_text(encoding="utf-8"))
            self.assertEqual(saved["ssid"], "MyLab_5G")
            self.assertEqual(saved["password"], "SecretMixedCase!99")
            self.assertTrue(saved["ble"])

            raw_stat = ctrl.handle("SYST:NET:STAT?")
            self.assertNotIn("SecretMixedCase!99", raw_stat)
            stat1 = _json.loads(raw_stat)
            self.assertEqual(stat1["wifiMode"], "sta")
            self.assertEqual(stat1["ssid"], "MyLab_5G")
            self.assertEqual(stat1["bleName"], "Firefly-Pico-c3d4")

            # Invalid wifiMode sets error queue cleanly
            self.assertIsNone(ctrl.handle('SYST:NET:CFG {"wifiMode":"bogus"}'))
            self.assertIn("-222", ctrl.handle("SYST:ERR?"))

    def test_rfc6455_websocket_accept_and_masked_frame_dispatch(self):
        # RFC 6455 section 1.3 test vector
        self.assertEqual(
            firmware.ws_accept_key("dGhlIHNhbXBsZSBub25jZQ=="),
            "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=",
        )
        # Binary opcode 0x02 frame encoding
        encoded = firmware.ws_encode_frame(b"OK\n", 0x02)
        self.assertEqual(encoded, b"\x82\x03OK\n")

        # Masked client text frame -> HttpWsServer._handle_ws -> Controller.handle("*IDN?") -> binary reply
        sent = []

        class FakeSock:
            def send(self, data):
                sent.append(bytes(data))
                return len(data)

            def close(self):
                pass

        mask = bytes([0x37, 0xFA, 0x21, 0x3D])
        payload = b"*IDN?\n"
        masked_payload = bytes(payload[i] ^ mask[i & 3] for i in range(len(payload)))
        client_frame = bytes([0x81, 0x80 | len(payload)]) + mask + masked_payload

        ctrl = firmware.Controller(self._absent_i2c(), Mock(), Mock(), uid="deadbeef")
        ws_srv = firmware.HttpWsServer(80)
        client = Mock()
        client.sock = FakeSock()
        client.rx = bytearray(client_frame)
        client.line = ""
        client.upgraded = True
        ws_srv._handle_ws(client, ctrl)
        self.assertEqual(len(sent), 1)
        self.assertEqual(sent[0][0], 0x82)  # binary WebSocket frame so WebSocketSerialPort routes to SerialByteChannel
        self.assertIn(b"Firefly,PicoSwitch,deadbeef,", sent[0])

    def test_configure_network_helper_over_serial(self):
        import json as _json

        class FakeCfgSerial:
            def __init__(self):
                self.written = []
                self.closed = False
                self._replies = [
                    b"Firefly,PicoSwitch,cafebabe,0.2.0\n",
                    b'0,"No error"\n',
                    _json.dumps({
                        "wifiMode": "sta",
                        "connected": True,
                        "ssid": "LabWiFi",
                        "ip": "192.168.1.42",
                        "wsUrl": "ws://192.168.1.42/ws",
                        "bleEnabled": True,
                        "bleName": "Firefly-Pico-cafe",
                    }).encode("utf-8") + b"\n",
                ]

            def reset_input_buffer(self):
                pass

            def write(self, data):
                self.written.append(data)
                return len(data)

            def flush(self):
                pass

            def read_until(self, marker):
                return self._replies.pop(0)

            def close(self):
                self.closed = True

        conn = FakeCfgSerial()
        with patch("pico_flash.time.sleep"):
            result = pico_flash.configure_network(
                config={"wifiMode": "sta", "ssid": "LabWiFi", "password": "pw123", "ble": True},
                connection=conn,
                wait_seconds=1.0,
            )
        status = result["network"] if isinstance(result, dict) and "network" in result else result
        self.assertTrue(status["connected"])
        self.assertEqual(status["wsUrl"], "ws://192.168.1.42/ws")
        self.assertTrue(conn.closed)


if __name__ == "__main__":
    unittest.main()
