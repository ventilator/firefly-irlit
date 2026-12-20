import json
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import numpy as np

from lockin import LockInService, validate_settings
import storage
import web_server


class WorkflowTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.camera = Mock(session=1, calibration_generation=2, reference=np.zeros((2, 2)), gain=None)
        self.camera.status.return_value = {"nativeRunning": True, "calibrating": False}
        self.service = LockInService(self.camera, temporary.name)
        self.service.smu = Mock(identity="KEITHLEY,MODEL 2401,0000001", port="MOCK")
        self.service.smu.measure.return_value = (.5, .01)
        self.service.heartbeat()
        self.settings = validate_settings(dict(cooldown=0, postShutter=False, stopCamera=False))

    def cold(self, settings, session):
        self.service.cold_session = session
        self.service.cold = np.zeros((2, 2))
        self.service.cold_raw = np.zeros((2, 2))
        self.service.cold_noise = np.ones((2, 2))
        self.service.state["coldReady"] = True

    def wait_state(self, state):
        deadline = time.monotonic() + 3
        while self.service.status()["state"] != state and time.monotonic() < deadline:
            time.sleep(.005)
        self.assertEqual(self.service.status()["state"], state, self.service.status())

    def test_cold_first_order_and_compliance_does_not_block_integration(self):
        order = []
        self.service.smu.measure.return_value = (.04, .02)
        def cold(settings, session):
            order.append("cold")
            self.cold(settings, session)
        def measure(settings):
            self.assertTrue(self.service.state["coldReady"])
            order.append("electrical")
            original(settings)
        original = self.service._electrical
        with patch.object(self.service, "_cold", side_effect=cold), \
                patch.object(self.service, "_electrical", side_effect=measure), \
                patch.object(self.service, "_run", side_effect=lambda *args: order.append("run")), \
                patch.object(self.service.cancel_event, "wait", return_value=False):
            self.service.start_workflow(dict(cooldown=0, postShutter=False, stopCamera=False))
            self.service.worker.join(3)
        self.assertFalse(self.service.worker.is_alive())
        self.assertEqual(order, ["cold", "electrical", "run"])
        self.assertEqual(self.service.state["state"], "complete")
        self.assertTrue(self.service.state["electrical"]["compliance"])
        self.assertFalse(self.service.state["noCurrentOverride"])
        self.assertEqual(self.service.state["output"], "off")
        self.assertTrue(list((self.service.output_root / "electrical-checks").glob("*.csv")))

    def test_no_current_pause_requires_matching_per_run_token(self):
        self.service.smu.measure.return_value = (2, 0)
        with patch.object(self.service, "_cold", side_effect=self.cold), \
                patch.object(self.service, "_run") as run:
            self.service.start_workflow(dict(cooldown=0, postShutter=False, stopCamera=False))
            self.wait_state("awaiting-current")
            run.assert_not_called()
            self.assertEqual(self.service.state["output"], "off")
            with self.assertRaisesRegex(RuntimeError, "matching"):
                self.service.continue_workflow({"token": "wrong"})
            self.service.continue_workflow({"token": self.service.state["continueToken"]})
            self.service.worker.join(3)
        run.assert_called_once()
        self.assertTrue(self.service.state["noCurrentOverride"])
        with self.assertRaises(RuntimeError):
            self.service.continue_workflow({"token": "expired"})

    def test_pause_cancel_camera_change_and_heartbeat_loss_never_integrate(self):
        for failure in ("cancel", "session", "calibration", "heartbeat"):
            with self.subTest(failure=failure):
                self.service.smu.measure.return_value = (2, 0)
                self.service.heartbeat()
                with patch.object(self.service, "_cold", side_effect=self.cold), \
                        patch.object(self.service, "_run") as run:
                    self.service.start_workflow(dict(cooldown=0, postShutter=False, stopCamera=False))
                    self.wait_state("awaiting-current")
                    if failure == "cancel":
                        self.service.cancel()
                    elif failure == "session":
                        self.camera.session += 1
                    elif failure == "calibration":
                        self.camera.calibration_generation += 1
                    else:
                        self.service.heartbeat_at = time.monotonic() - 9
                    self.service.worker.join(3)
                self.assertFalse(self.service.worker.is_alive())
                run.assert_not_called()
                self.assertEqual(self.service.state["output"], "off")
                self.assertIn(self.service.state["state"], ("error", "cancelled"))

    def test_curve_has_21_signed_setpoints_and_63_raw_readings(self):
        for voltage in (-2, 0, 2):
            with self.subTest(voltage=voltage):
                settings = dict(self.settings, voltage=voltage, checkMode="curve")
                self.service.smu.reset_mock()
                target = [0]
                self.service.smu.set_voltage.side_effect = lambda value: target.__setitem__(0, value)
                self.service.smu.measure.side_effect = lambda: (target[0], target[0] / 100)
                self.service.heartbeat()
                with patch.object(self.service.cancel_event, "wait", return_value=False):
                    self.service._electrical(settings)
                targets = [call.args[0] for call in self.service.smu.set_voltage.call_args_list]
                self.assertEqual(len(targets), 22)
                self.assertEqual(targets[0], 0)
                self.assertEqual(targets[-2:], [voltage, 0])
                self.assertEqual(len(self.service.state["electrical"]["trace"]), 21)
                self.assertEqual(len(self.service.check_record["rawReadings"]), 63)
                self.assertEqual(self.service.state["electrical"]["currentResolved"], voltage != 0)
                self.assertEqual(self.service.state["output"], "off")

    def test_curve_error_and_unknown_off_are_explicit_and_persist_partial_record(self):
        self.service.smu.measure.side_effect = RuntimeError("bad reading")
        self.service.electrical_return_state = "idle"
        self.service._work("electrical", dict(self.settings, checkMode="curve"))
        self.assertEqual(self.service.state["state"], "error")
        record = json.loads(next((self.service.output_root / "electrical-checks").glob("*.json")).read_text())
        self.assertEqual(record["status"], "error")
        self.assertIn("bad reading", record["error"])
        self.assertEqual(record["output"], "off")

    def test_invalid_mode_and_active_workflow_are_rejected(self):
        with self.assertRaises(ValueError):
            self.service.start_workflow({"checkMode": "invalid"})
        self.service.worker = Mock()
        self.service.worker.is_alive.return_value = True
        with self.assertRaises(RuntimeError):
            self.service.start_workflow({})
        self.service.smu.output.assert_not_called()

    def test_invalid_readings_and_current_limit_violation_stop_the_curve(self):
        for reading in ((float("nan"), 0), (float("inf"), 0), (0, .2)):
            with self.subTest(reading=reading):
                self.service.smu.measure.side_effect = None
                self.service.smu.measure.return_value = reading
                self.service.heartbeat()
                with patch.object(self.service.cancel_event, "wait", return_value=False), \
                        self.assertRaisesRegex(RuntimeError, "reading"):
                    self.service._electrical(dict(self.settings, checkMode="curve"))
                self.service.smu.output.assert_called_with(False)

    def test_combined_results_keep_raw_check_and_report_provenance(self):
        def run(settings, session):
            self.service.directory = self.service.output_root / "lockin-test"
            self.service.directory.mkdir()
            self.service.state.update(samples=50, elapsed=2, cyclesDone=1,
                                      integrationStartedAt="integration-time")
            self.service.maps = {name: np.ones((2, 2)) for name in
                                 ("cold", "amplitude", "phase", "snr", "noise", "drift", "inphase", "quadrature")}
        with patch.object(self.service, "_cold", side_effect=self.cold), \
                patch.object(self.service, "_run", side_effect=run), \
                patch.object(self.service.cancel_event, "wait", return_value=False), \
                patch.object(storage, "write_pdf"):
            self.service.start_workflow(dict(cooldown=0, postShutter=False, stopCamera=False))
            self.service.worker.join(5)
        self.assertFalse(self.service.worker.is_alive())
        self.assertEqual(self.service.state["state"], "complete")
        self.assertNotIn("warning", {k: v for k, v in self.service.state.items() if v})
        internal = self.service.directory / "raw"
        record = json.loads((internal / "electrical-check.json").read_text())
        self.assertEqual(len(record["rawReadings"]), 3)
        self.assertEqual(len((internal / "electrical-check.csv").read_text().splitlines()), 4)
        report = json.loads((internal / "report.json").read_text())
        self.assertEqual(report["electricalCheck"]["mode"], "spot")
        self.assertIn("BEFORE", report["results"]["Electrical pre-excitation"])
        self.assertEqual(report["results"]["Integration started"], "integration-time")
        self.assertFalse(storage.has_frames(self.service.directory))
        self.assertEqual(storage.verify_manifest(self.service.directory), [])

    def test_report_explains_cold_first_and_override(self):
        self.service.state.update(
            workflow=True, noCurrentOverride=True,
            electricalCheck={"mode": "curve", "startedAt": "before", "finishedAt": "after",
                             "result": {"voltage": 1, "current": 0, "compliance": True}},
            settings=self.settings)
        rows = dict(storage._results(self.service.state, None))
        self.assertIn("BEFORE", rows["Electrical pre-excitation"])
        self.assertIn("accepted", rows["Unresolved-current override"])
        self.assertEqual(rows["Check current compliance"], "Active")

    def test_controller_shutdown_failure_does_not_claim_safe_output(self):
        server = Mock(camera=self.camera, lockin=self.service)
        self.service.smu.output.side_effect = RuntimeError("link down")
        with self.assertRaisesRegex(RuntimeError, "OUTPUT OFF NOT CONFIRMED"):
            web_server.stop_for_control(server)
        self.assertEqual(self.service.state["output"], "unknown")
        self.assertFalse(self.service.control_busy)
        self.camera.stop.assert_not_called()


if __name__ == "__main__":
    unittest.main()
