import math
import json
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import numpy as np

import storage
from lockin import (MAP_NAMES, SOURCES, E3640ASupply, HarmonicFit, Keithley2401, KeysightSupply,
                    LockInService, VisaError, discover_e3640a, discover_keysight, find_hotspots,
                    validate_settings, timing_quality)
from web_server import CameraService


class HarmonicTests(unittest.TestCase):
    def test_continuous_fit_rescales_drift_without_losing_old_samples(self):
        fit = HarmonicFit((1, 1), .5, 2)
        for t in np.arange(0, 120, .04):
            fit.add(t, np.array([[2 + .1*t + 7*np.sin(math.pi*t - .3)]]))
        maps = fit.maps()
        self.assertAlmostEqual(maps["amplitude"][0, 0], 7, places=6)
        self.assertAlmostEqual(maps["phase"][0, 0], math.degrees(.3), places=6)
        self.assertAlmostEqual(maps["drift"][0, 0], .1, places=6)

    def test_hotspot_roi_rejects_isolated_noise_and_reports_coherent_phase(self):
        a = np.ones((40, 50))
        a[15:21, 25:31] = 20
        a[2, 2] = 100
        snr = np.ones_like(a)
        snr[15:21, 25:31] = 15
        snr[2, 2] = 30
        regions = find_hotspots(dict(amplitude=a, inphase=a, quadrature=a*0, snr=snr))
        self.assertEqual(len(regions), 1)
        self.assertLessEqual(regions[0]["x"], 25)
        self.assertGreaterEqual(regions[0]["x"] + regions[0]["w"], 31)
        self.assertEqual(regions[0]["phase"], 0)
        self.assertEqual(find_hotspots(dict(amplitude=a, inphase=a, quadrature=a, snr=a*0)), [])

    def test_recovers_peak_amplitude_phase_and_drift_at_irregular_timestamps(self):
        rng = np.random.default_rng(42)
        stamps = np.sort(rng.uniform(0, 100, 2400))
        fit = HarmonicFit((2, 2), 0.1, 100)
        amplitudes = np.array([[8, 4], [12, 6]])
        lags = np.array([[30, -70], [120, -150]])
        for t in stamps:
            image = 17 + 0.2 * t + amplitudes * np.sin(2 * math.pi * .1 * t - np.radians(lags))
            image += rng.normal(0, .2, (2, 2))
            fit.add(t, image)
        maps = fit.maps()
        np.testing.assert_allclose(maps["amplitude"], amplitudes, atol=.025)
        np.testing.assert_allclose(maps["phase"], lags, atol=.25)
        np.testing.assert_allclose(maps["drift"], .2, atol=.001)
        np.testing.assert_allclose(maps["noise"], .2, atol=.02)

    def test_masks_phase_for_a_signal_below_noise(self):
        rng = np.random.default_rng(9)
        fit = HarmonicFit((1, 1), .1, 100)
        for t in np.arange(0, 100, .04):
            fit.add(t, rng.normal(0, 10, (1, 1)))
        maps = fit.maps()
        self.assertTrue(np.isnan(maps["phase"][0, 0]))
        self.assertLess(maps["snr"][0, 0], 3)

    def test_refuses_phase_without_sufficient_coverage(self):
        fit = HarmonicFit((1, 1), .1, 100)
        for _ in range(20):
            fit.add(0, np.ones((1, 1)))
        with self.assertRaisesRegex(RuntimeError, "coverage"):
            fit.maps()


class ColdReferenceTests(unittest.TestCase):
    @patch("lockin.time.monotonic", return_value=100.0)
    def test_one_second_mean_removes_shutter_pattern_and_excludes_later_frames(self, clock):
        shutter = np.array([[1000, 2000], [3000, 4000]], dtype=float)
        scene = np.array([[0, 30], [10, 70]], dtype=float)
        camera = Mock(session=1)
        camera.reference_stats = {}
        camera.calibration_details.return_value = {}
        camera.calibration_reference.return_value = shutter
        camera.status.return_value = {"sequence": 0}
        samples = [(i + 1, 100 + i * .04, shutter + scene + (i % 2)) for i in range(25)]
        samples.append((26, 101.0, np.full((2, 2), 65000)))
        camera.samples_after.return_value = samples
        service = LockInService(camera, ".")
        service._check = Mock()
        service.cancel_event = Mock()
        service._cold({"cooldown": 0}, 1)
        expected_raw = shutter + scene + 12 / 25
        np.testing.assert_allclose(service.cold_raw, expected_raw)
        np.testing.assert_allclose(service.cold, scene + shutter.mean() + 12 / 25)
        # Corrected-frame minus corrected-cold equals raw-frame minus raw-cold.
        hot = shutter + scene + 7
        np.testing.assert_allclose(hot - service.cold_raw,
                                   hot - shutter + shutter.mean() - service.cold)
        self.assertEqual(service.status()["coldFrames"], 25)
        self.assertEqual(service.status()["coldIntegrationSeconds"], 1)
        self.assertTrue(service.status()["coldCalibrated"])
        np.testing.assert_allclose(service.maps["cold"], service.cold)
        camera.samples_after.return_value = [
            (i + 1, 100.3 + i * .035, shutter + scene) for i in range(20)
        ] + [(21, 101, shutter)]
        with self.assertRaisesRegex(RuntimeError, "Camera gaps"):
            service._cold({"cooldown": 0}, 1)

    @patch("lockin.time.monotonic", return_value=100.0)
    def test_low_noise_profile_recalibrates_shutter_and_integrates_four_seconds(self, clock):
        shutter = np.full((2, 2), 1000.0)
        camera = Mock(session=1, reference_frames=25, reference_settle=0.8)
        camera.reference_stats = {}
        camera.calibration_details.return_value = {}
        camera.calibration_reference.return_value = shutter
        camera.status.return_value = {"sequence": 0}
        camera.samples_after.return_value = (
            [(i + 1, 100 + i * .04, shutter + 5) for i in range(100)] + [(101, 104.0, shutter)])
        service = LockInService(camera, ".")
        service._check = Mock()
        service.cancel_event = Mock()
        service._cold(validate_settings(dict(cooldown=0, quality="lowNoise")), 1)
        camera.recalibrate.assert_called_once_with(100, 2.0)
        self.assertEqual(service.status()["coldIntegrationSeconds"], 4)
        self.assertEqual(service.status()["coldFrames"], 100)
        self.assertEqual(service.status()["quality"], "lowNoise")

    def test_quality_setting_is_validated(self):
        self.assertEqual(validate_settings({})["quality"], "fast")
        with self.assertRaisesRegex(ValueError, "quality"):
            validate_settings(dict(quality="slow"))

    def test_sample_name_is_trimmed_and_validated(self):
        self.assertEqual(validate_settings({})["sample"], "")
        self.assertEqual(validate_settings(dict(sample="  Broken PCB "))["sample"], "Broken PCB")
        for bad in (5, "x" * 81, "a\nb"):
            with self.assertRaisesRegex(ValueError, "sample"):
                validate_settings(dict(sample=bad))

    def test_missing_session_shutter_calibration_is_explicit(self):
        camera = CameraService(1, "T2S+_A2", None)
        with self.assertRaisesRegex(RuntimeError, "shutter calibration"):
            camera.calibration_reference(0)
        camera.reference = np.ones((2, 2))
        with self.assertRaisesRegex(RuntimeError, "shutter calibration"):
            camera.calibration_reference(1)


class SavedMeasurementTests(unittest.TestCase):
    def create_record(self, root):
        directory = Path(root) / "lockin-20261020-120000-000001"
        directory.mkdir()
        image = np.ones((192, 256))
        maps = {name: image.copy() for name in MAP_NAMES}
        maps["phase"][0, 0] = np.nan
        np.savez_compressed(directory / "maps.npz", **maps)
        np.savez_compressed(directory / "cold.npz", cold=image, raw=image+10, shutter=image*10, noise=image)
        np.zeros((12, 192, 256), dtype="<u2").tofile(directory / "frames.u16")
        summary = dict(state="complete", settings=validate_settings({}), elapsed=100, samples=12,
                       rawShape=[12, 192, 256], rawDtype="<u2", coldReady=True)
        (directory / "summary.json").write_text(json.dumps(summary))
        (directory / "samples.csv").write_text("sequence,seconds\n")
        (directory / "edges.jsonl").write_text("")
        return directory, maps

    def test_nested_daily_session_loads_and_updates_evaluation_integrity(self):
        with tempfile.TemporaryDirectory() as root:
            directory, maps = self.create_record(root)
            (directory / "frames.u16").unlink()
            storage.finalize_session(directory, "daily", pdf=False)
            service = LockInService(Mock(session=0), root)
            self.assertEqual(service.measurements()[0]["id"], directory.name)
            self.assertEqual(service.load_measurement(directory.name)["state"], "saved")
            np.testing.assert_array_equal(service.maps["amplitude"], maps["amplitude"])
            service.save_measurement(dict(label="Daily sample", view={}))
            self.assertTrue((directory / "raw" / "evaluation.json").is_file())
            self.assertEqual(storage.verify_manifest(directory), [])
            self.assertEqual(service.measurements()[0]["label"], "Daily sample")

    def test_persistent_round_trip_preserves_maps_view_and_raw_without_hardware(self):
        with tempfile.TemporaryDirectory() as root:
            directory, maps = self.create_record(root)
            validity = np.ones((192, 256), dtype=bool)
            validity[0, 0] = False
            np.savez_compressed(directory / "valid-pixels.npz", valid=validity)
            (Path(root) / "lockin-default-example.json").write_text(json.dumps(
                dict(id=directory.name, label="Default 0.1Hz / 300s")))
            service = LockInService(Mock(session=7), root)
            self.assertTrue(service.measurements()[0]["default"])
            state = service.load_measurement(directory.name)
            self.assertEqual(state["state"], "saved")
            self.assertEqual(state["output"], "not connected")
            self.assertEqual(state["excludedPixelIndices"], [0])
            np.testing.assert_array_equal(service.maps["phase"], maps["phase"])
            service.smu = Mock()
            service.camera.status.return_value = {"nativeRunning": True}
            with self.assertRaisesRegex(RuntimeError, "new cold"):
                service.begin("run", {})
            view = {"li-roi-x": "14", "li-overlay-low": ".1", "li-overlay-high": ".7",
                    "li-overlay-low-transparent": True, "li-overlay-auto": False}
            archive = directory.with_suffix(".zip")
            archive.write_bytes(b"stale cached export")
            service.save_measurement(dict(label="Named test", view=view))
            self.assertFalse(archive.exists())
            fresh = LockInService(Mock(session=0), root)
            state = fresh.load_measurement(directory.name)
            self.assertEqual(state["evaluation"], dict(label="Named test", view=view))
            self.assertEqual(fresh.measurements()[0]["label"], "Named test")
            self.assertEqual((directory / "frames.u16").stat().st_size, 12*192*256*2)
            self.assertEqual(len(fresh.map_bytes()), len(MAP_NAMES)*192*256*4)

    def test_refuses_active_load_invalid_identifiers_and_truncated_raw(self):
        with tempfile.TemporaryDirectory() as root:
            directory, _ = self.create_record(root)
            service = LockInService(Mock(session=0), root)
            for name in ("..", "..\\lockin-20261020-120000-000001", "C:\\example"):
                with self.assertRaises(ValueError):
                    service.load_measurement(name)
            service.worker = Mock()
            service.worker.is_alive.return_value = True
            with self.assertRaisesRegex(RuntimeError, "Stop acquisition"):
                service.load_measurement(directory.name)
            service.worker = None
            (directory / "frames.u16").write_bytes(b"truncated")
            with self.assertRaisesRegex(ValueError, "truncated"):
                service.load_measurement(directory.name)
            service.camera.stop.assert_not_called()


class ElectricalMeasurementTests(unittest.TestCase):
    def make_service(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        service = LockInService(Mock(session=1), temporary.name)
        service.smu = Mock(identity="KEITHLEY,MODEL 2401,0000001")
        service.smu.measure.return_value = (-.5, -.01)
        service.cancel_event.wait = Mock(return_value=False)
        service.heartbeat()
        return service

    def test_operating_point_uses_actual_readings_and_always_disables_output(self):
        service = self.make_service()
        service._electrical(validate_settings(dict(voltage=-2)))
        result = service.status()["electrical"]
        self.assertAlmostEqual(result["powerMilliwatts"], 5)
        self.assertAlmostEqual(result["resistanceOhms"], 50)
        self.assertEqual(result["samples"], 3)
        self.assertIn("not a fitted", result["resistanceNote"])
        self.assertFalse(result["compliance"])
        service.smu.configure.assert_called_once_with(.02, -2)
        self.assertEqual([call.args for call in service.smu.output.call_args_list], [(True,), (False,)])
        self.assertEqual([call.args for call in service.smu.set_voltage.call_args_list], [(-2,), (0,)])

    def test_small_unstable_current_is_not_reported_as_resistance_and_compliance_is_explicit(self):
        service = self.make_service()
        service.smu.measure.side_effect = [(2, 1e-12), (2, -1e-12), (2, 0)]
        service._electrical(validate_settings({}))
        self.assertIsNone(service.status()["electrical"]["resistanceOhms"])
        service.smu.measure.side_effect = None
        service.smu.measure.return_value = (.04, .02)
        service._electrical(validate_settings({}))
        self.assertTrue(service.status()["electrical"]["compliance"])
        self.assertAlmostEqual(service.status()["electrical"]["powerMilliwatts"], .8)

    def test_cancel_read_error_and_zero_command_failure_all_attempt_off(self):
        for failure in ("cancel", "read", "zero"):
            with self.subTest(failure=failure):
                service = self.make_service()
                if failure == "cancel":
                    service.cancel_event.wait.return_value = True
                elif failure == "read":
                    service.smu.measure.side_effect = RuntimeError("read failed")
                else:
                    service.smu.set_voltage.side_effect = [None, RuntimeError("zero failed")]
                with self.assertRaises((RuntimeError, InterruptedError)):
                    service._electrical(validate_settings({}))
                service.smu.output.assert_called_with(False)
                self.assertNotIn("electrical", service.status())

    def test_worker_does_not_need_camera_invalidates_cold_and_excludes_concurrent_operations(self):
        service = self.make_service()
        service.camera.status.return_value = {"nativeRunning": False}
        service.cold_session = 1
        service.state.update(state="ready", coldReady=True)
        service.measure_electrical(dict(voltage=-2))
        service.worker.join(3)
        self.assertFalse(service.worker.is_alive())
        self.assertEqual(service.status()["state"], "ready")
        self.assertEqual(service.status()["output"], "off")
        self.assertFalse(service.status()["coldReady"])
        self.assertIsNone(service.cold_session)
        service.camera.status.assert_not_called()
        service.worker = Mock()
        service.worker.is_alive.return_value = True
        with self.assertRaisesRegex(RuntimeError, "Stop acquisition"):
            service.measure_electrical({})

    def test_off_failure_is_not_reported_as_success(self):
        service = self.make_service()
        service.smu.output.side_effect = [None, None, RuntimeError("OFF timeout"), RuntimeError("OFF timeout")]
        service.state["state"] = "electrical"
        service.electrical_return_state = "ready"
        with self.assertLogs("thermal.lockin", level="ERROR"):
            service._work("electrical", validate_settings(dict(voltage=-2)))
        self.assertEqual(service.status()["state"], "error")
        self.assertEqual(service.status()["output"], "unknown")
        self.assertIn("OUTPUT OFF NOT CONFIRMED", service.status()["error"])

class CameraEndTests(unittest.TestCase):
    def test_camera_stop_follows_run_and_is_optional_even_on_failure(self):
        for enabled, failure in ((True, False), (False, False), (True, True)):
            with self.subTest(enabled=enabled, failure=failure):
                camera = Mock(session=1)
                service = LockInService(camera, ".")
                service.smu = Mock()
                order = []
                def run(settings, session):
                    order.append("run")
                    if failure:
                        raise RuntimeError("test run failure")
                service._run = run
                service.smu.output.side_effect = lambda value: order.append("off" if not value else "on")
                camera.stop.side_effect = lambda: order.append("camera stop")
                settings = validate_settings(dict(stopCamera=enabled, postShutter=False))
                if failure:
                    with self.assertLogs("thermal.lockin", level="ERROR"):
                        service._work("run", settings)
                else:
                    service._work("run", settings)
                if enabled:
                    self.assertEqual(order[-2:], ["off", "camera stop"])
                    self.assertTrue(service.status()["cameraStopped"])
                    self.assertFalse(service.status()["coldReady"])
                else:
                    camera.stop.assert_not_called()
                self.assertEqual(service.status()["state"], "error" if failure else "complete")


class SafetyTests(unittest.TestCase):
    def test_continuous_acquisition_finishes_at_full_cycle_and_preserves_raw(self):
        clock = [100.]
        start = [None]
        sequence = [0]
        camera = Mock(session=1)
        camera.status.return_value = {"sequence": 0}
        camera.metadata_for.return_value = bytes(4 * 256 * 2)
        with tempfile.TemporaryDirectory() as directory:
            service = LockInService(camera, directory)
            service.smu = Mock()
            service.cold_raw = np.zeros((2, 2))
            service.cold = np.ones((2, 2))*100
            service.cold_shutter = np.ones((2, 2))*100
            service.cold_noise = np.ones((2, 2))
            service.state.update(stopAt=None, settings=validate_settings(dict(frequency=1, infinite=True, saveMode="debug")))

            def output(enabled):
                if enabled and start[0] is None:
                    start[0] = clock[0]
                return clock[0], .001

            def check(session):
                clock[0] += .01
                if start[0] is not None and clock[0] - start[0] > 1.2:
                    service.finish_event.set()

            def samples(after):
                batch = []
                while start[0] + (sequence[0]+1)*.04 <= clock[0]:
                    sequence[0] += 1
                    stamp = start[0] + sequence[0]*.04
                    image = np.full((2, 2), 10+3*np.sin(2*math.pi*(stamp-start[0])))
                    batch.append((sequence[0], stamp, image))
                return batch

            service._check = check
            service.cancel_event = Mock()
            service.smu.output.return_value = (100., .001)
            service.smu.set_voltage.side_effect = lambda voltage: output(voltage > 0)
            service.smu.measure.return_value = (.04, .02)
            camera.samples_after.side_effect = samples
            with patch("lockin.time.monotonic", side_effect=lambda: clock[0]):
                service._run(service.state["settings"], 1)
            self.assertEqual(service.status()["elapsed"], 2)
            self.assertEqual(service.status()["cyclesDone"], 2)
            self.assertEqual(service.status()["stopAt"], 2)
            self.assertGreater(service.status()["samples"], 45)
            np.testing.assert_allclose(service.maps["amplitude"], 3, atol=1e-9)
            self.assertEqual(storage.open_frames(service.directory).shape,
                             (service.status()["samples"], 2, 2))
            self.assertFalse((service.directory / "frames.u16").exists())
            self.assertEqual(service.smu.output.call_args.args, (False,))
            self.assertEqual([call.args for call in service.smu.output.call_args_list], [(True,), (False,)])
            self.assertEqual([call.args[0] for call in service.smu.set_voltage.call_args_list], [3, 0, 3, 0, 0])
            import zarr
            store = zarr.open_group(str(storage.data_dir(service.directory) / "frames.zarr"), mode="r")
            self.assertEqual(store["metadata"].shape, (service.status()["samples"], 4, 256))
            original_raw = np.asarray(storage.open_frames(service.directory)[:]).tobytes()
            service.run_gain = dict(gain=np.array([[.5, 1], [2, 1]]),
                                    valid=np.array([[True, True], [True, False]]),
                                    lowTemperature=20, highTemperature=40,
                                    low=np.zeros((2, 2)), high=np.ones((2, 2))*100)
            clock[0], start[0], sequence[0] = 100., None, 0
            service.finish_event.clear()
            service.state["stopAt"] = None
            with patch("lockin.time.monotonic", side_effect=lambda: clock[0]):
                service._run(service.state["settings"], 1)
            np.testing.assert_allclose(service.maps["amplitude"], [[1.5, 3], [6, 0]], atol=1e-9)
            self.assertTrue(np.isnan(service.maps["phase"][1, 1]))
            self.assertEqual(np.asarray(storage.open_frames(service.directory)[:]).tobytes(), original_raw)
            self.assertTrue((storage.data_dir(service.directory) / "gain.npz").exists())
            self.assertEqual(service.status()["excludedPixelIndices"], [3])
            self.assertTrue(service.status()["centerPixelExcluded"])
            self.assertTrue(all(row[2] is None for row in service.status()["trace"]))
            self.assertEqual(service.status()["validPixelPercent"], 75)
            self.assertAlmostEqual(service.status()["kelvinPerADC"], .2)
            clock[0], start[0], sequence[0] = 100., None, 0
            service.finish_event.clear()
            service.state["stopAt"] = None
            service.state["settings"]["saveMode"] = "daily"
            with patch("lockin.time.monotonic", side_effect=lambda: clock[0]):
                service._run(service.state["settings"], 1)
            self.assertTrue((service.directory / "raw" / "maps.npz").is_file())
            self.assertFalse(storage.has_frames(service.directory))
            self.assertTrue((service.directory / "raw" / "samples.csv").is_file())

    def test_on_pulse_telemetry_waits_for_buck_settling_instead_of_reading_rising_edge_ramp(self):
        clock = [100.0]
        last_on_at = [None]
        sequence = [0]
        camera = Mock(session=1)
        camera.status.return_value = {"sequence": 0}
        camera.metadata_for.return_value = bytes(4 * 256 * 2)
        with tempfile.TemporaryDirectory() as directory:
            service = LockInService(camera, directory)
            service.source = "dps150"
            service.smu = Mock()
            service.cold_raw = np.zeros((2, 2))
            service.cold = np.ones((2, 2)) * 100
            service.cold_shutter = np.ones((2, 2)) * 100
            service.cold_noise = np.ones((2, 2))
            settings = validate_settings(dict(source="dps150", voltage=3.0, current=0.015, frequency=0.2, cycles=1))
            service.state.update(stopAt=None, settings=settings)

            def set_voltage(voltage):
                last_on_at[0] = clock[0] if voltage > 0 else None
                return clock[0], 0.015

            def measure():
                # Simulate DPS-150P 500 uF RC ramp + ~150 ms status ADC latency after rising edge.
                if last_on_at[0] is None or clock[0] - last_on_at[0] < 0.20:
                    return 0.007, 1e-6
                return 1.448, 0.015

            def samples(after):
                batch = []
                while 100.0 + (sequence[0] + 1) * 0.04 <= clock[0]:
                    sequence[0] += 1
                    stamp = 100.0 + sequence[0] * 0.04
                    batch.append((sequence[0], stamp, np.full((2, 2), 100.0)))
                return batch

            service._check = lambda _session: clock.__setitem__(0, clock[0] + 0.02)
            service.cancel_event = Mock()
            service.smu.output.return_value = (100.0, 0.01)
            service.smu.set_voltage.side_effect = set_voltage
            service.smu.measure.side_effect = measure
            camera.samples_after.side_effect = samples
            with patch("lockin.time.monotonic", side_effect=lambda: clock[0]):
                service._run(settings, 1)

            status = service.status()
            self.assertAlmostEqual(status["measuredVoltage"], 1.448, places=3)
            self.assertAlmostEqual(status["measuredCurrent"], 0.015, places=4)
            self.assertTrue(status["compliance"])

    def test_timing_bounds_grow_with_frequency_and_do_not_claim_absolute_accuracy(self):
        edges = [dict(bracket=.03, jitter=.02), dict(bracket=.04, jitter=.03)]
        low = timing_quality(.1, edges)
        high = timing_quality(5, edges)
        self.assertAlmostEqual(low["serialRelativePhaseBoundDegrees"], 1.26)
        self.assertAlmostEqual(high["serialRelativePhaseBoundDegrees"], 63)
        self.assertFalse(low["absolutePhaseValidated"])
        self.assertIn("Exploratory", high["assessment"])

    def test_continuous_settings_and_frequency_series(self):
        for frequency in (.1, .5, 1, 5):
            settings = validate_settings(dict(frequency=frequency, cycles=int(120*frequency)))
            self.assertEqual(settings["cycles"] / settings["frequency"], 120)
        self.assertTrue(validate_settings(dict(infinite=True, frequency=.01, cycles=9000))["infinite"])
        for item in (dict(infinite="true"), dict(frequency=5.1)):
            with self.assertRaises(ValueError):
                validate_settings(item)

    def test_graceful_stop_keeps_immediate_abort_separate(self):
        service = LockInService(Mock(session=1), ".")
        with self.assertRaisesRegex(RuntimeError, "No integration"):
            service.finish_cycle()
        service.worker = Mock()
        service.worker.is_alive.return_value = True
        service.state["state"] = "running"
        self.assertTrue(service.finish_cycle()["stopRequested"])
        self.assertTrue(service.finish_event.is_set())
        self.assertFalse(service.cancel_event.is_set())

    def test_rejects_nonfinite_and_excessive_source_requests(self):
        self.assertEqual(validate_settings({})["current"], .02)
        self.assertEqual(validate_settings({})["voltage"], 3)
        for voltage in (-20, -.000001, 0, .000001, 20):
            self.assertEqual(validate_settings(dict(voltage=voltage, current=1))["voltage"], voltage)
        for item in ({"current": 1.0001}, {"voltage": 20.1}, {"voltage": -20.1}, {"cycles": 2.5},
                     {"frequency": float("nan")}, {"cycles": 100, "frequency": .01}):
            with self.subTest(item=item), self.assertRaises(ValueError):
                validate_settings(item)

    @patch("lockin.serial.Serial")
    def test_voltage_mode_configures_zero_and_current_compliance_before_enabling(self, serial):
        device = Keithley2401("COM7")
        device.write = Mock()
        device.check = Mock()
        device.query = Mock(side_effect=["0", ".1", "VOLT"])
        device.output = Mock()
        device.configure(.1, 2)
        commands = [call.args[0] for call in device.write.call_args_list]
        for expected in (":SOUR:FUNC VOLT", ":SOUR:VOLT:MODE FIXED", ":SOUR:VOLT 0",
                         ":SENS:CURR:PROT 0.1", ":SOUR:VOLT:RANG 2"):
            self.assertIn(expected, commands)
        device.output.assert_called_once_with(False)
        device.query = Mock(return_value="2")
        device.set_voltage(2)
        device.write.assert_called_with(":SOUR:VOLT 2")
        device.query.return_value = "0"
        with self.assertRaisesRegex(RuntimeError, "setpoint not confirmed"):
            device.set_voltage(2)
        for target, source_range in ((-20, 20), (0, .2), (.000001, .2)):
            device.query = Mock(side_effect=["0", ".1", "VOLT"])
            device.configure(.1, target)
            device.write.assert_any_call(f":SOUR:VOLT:RANG {source_range:.8g}")

    @patch("lockin.serial.Serial")
    def test_identity_mismatch_never_enables_output(self, serial):
        port = serial.return_value
        port.write.side_effect = len
        port.read_until.return_value = b"KEITHLEY INSTRUMENTS INC.,MODEL 2400,0000001,A01\n"
        with self.assertRaisesRegex(RuntimeError, "Not a Keithley 2401"):
            Keithley2401("COM7").identify()
        port.write.assert_called_once_with(b"*IDN?\n")

    def test_camera_restart_requires_new_cold_reference(self):
        camera = Mock(session=2)
        camera.status.return_value = {"nativeRunning": True}
        service = LockInService(camera, ".")
        service.smu = Mock()
        service.cold = np.ones((2, 2))
        service.cold_session = 1
        with self.assertRaisesRegex(RuntimeError, "new cold"):
            service.begin("run", {})

    def test_missing_gain_refuses_start_without_leaving_ui_in_starting_state(self):
        camera = Mock(session=1, gain=None)
        camera.status.return_value = {"nativeRunning": True}
        service = LockInService(camera, ".")
        service.smu = Mock()
        service.cold = np.ones((2, 2))
        service.cold_session = 1
        with self.assertRaisesRegex(RuntimeError, "two uniform"):
            service.begin("run", {"useGain": True})
        self.assertEqual(service.status()["state"], "idle")
        self.assertFalse(service.active())

    def test_failure_and_heartbeat_loss_confirm_output_off(self):
        camera = Mock(session=1)
        camera.status.return_value = {"nativeRunning": True}
        with tempfile.TemporaryDirectory() as directory:
            service = LockInService(camera, directory)
            service.smu = Mock()
            service.heartbeat_at = time.monotonic() - 10
            with self.assertLogs("thermal.lockin", level="ERROR"):
                service._work("cold", {"cooldown": 1})
            self.assertEqual(service.status()["state"], "error")
            self.assertIn("heartbeat", service.status()["error"])
            self.assertEqual(service.status()["output"], "off")
            self.assertTrue(all(call.args == (False,) for call in service.smu.output.call_args_list))

    def test_output_off_failure_is_explicit(self):
        service = LockInService(Mock(session=1), ".")
        service.smu = Mock()
        service.smu.output.side_effect = RuntimeError("Port disconnected")
        with self.assertLogs("thermal.lockin", level="ERROR"):
            service._work("cold", {})
        self.assertEqual(service.status()["output"], "unknown")
        self.assertIn("OUTPUT OFF NOT CONFIRMED", service.status()["error"])

    def test_post_shutter_only_runs_with_output_off_and_never_rewrites_harmonic_maps(self):
        camera = Mock(session=1)
        camera.calibration_details.return_value = {"shutterBadPixels": np.zeros((2, 2), dtype=bool)}
        service = LockInService(camera, ".")
        service.smu = Mock()
        service.cold = np.zeros((2, 2))
        service.cold_shutter = np.ones((2, 2))*6000
        service.pre_shutter_stats = {"referenceNoiseADC": .8}
        service.cold_details = {"shutterBadPixels": np.zeros((2, 2), dtype=bool)}
        service.maps = {"amplitude": np.ones((2, 2))*3}

        def post(*args):
            self.assertEqual(service.smu.output.call_args.args, (False,))
            return service.cold_shutter + 20, {"referenceNoiseADC": .8, "stationarityWarning": False}

        camera.recalibrate.side_effect = post
        with tempfile.TemporaryDirectory() as root:
            service.directory = Path(root)
            service._run = Mock()
            service._work("run", {"postShutter": True, "stopCamera": True})
            self.assertEqual(service.status()["state"], "complete")
            self.assertEqual(service.status()["output"], "off")
            self.assertFalse(service.status()["coldReady"])
            np.testing.assert_array_equal(service.maps["amplitude"], np.ones((2, 2))*3)
            self.assertTrue((storage.data_dir(root) / "post-shutter.npz").exists())
            self.assertFalse(service.status()["postShutter"]["significant"])

    def test_camera_samples_preserve_timestamps_and_detect_overflow(self):
        camera = CameraService(1, "T2S+_A2", None)
        camera.samples.extend([(5, 1.0, np.ones((2, 2))), (6, 1.04, np.ones((2, 2)))])
        self.assertEqual(camera.samples_after(5)[0][:2], (6, 1.04))
        with self.assertRaisesRegex(RuntimeError, "lost"):
            camera.samples_after(1)
        camera.status()
        self.assertEqual(len(camera.samples), 2)
        self.assertEqual(camera.session, 0)

    def test_reference_readiness_is_invalidated_on_camera_restart(self):
        camera = Mock(session=2)
        service = LockInService(camera, ".")
        service.cold_session = 1
        service.state["coldReady"] = True
        self.assertFalse(service.status()["coldReady"])

    def test_cancelled_run_retains_raw_data_and_summary(self):
        camera = Mock(session=1)
        service = LockInService(camera, ".")
        service.smu = Mock()
        service.cold = np.zeros((2, 2))
        service.cancel_event.set()
        service._run = Mock(side_effect=InterruptedError("cancelled"))
        with tempfile.TemporaryDirectory() as directory:
            service.directory = Path(directory)
            service._work("run", {"stopCamera": True})
            self.assertEqual(service.status()["state"], "cancelled")
            self.assertTrue((Path(directory) / "summary.json").exists())


class KeysightSupplyTests(unittest.TestCase):
    """Keysight EDU36311A: unipolar channel limits and the shared source contract."""

    def supply(self, replies=()):
        manager = Mock()
        device = KeysightSupply("USB0::0x2A8D::0x3502::CN1::INSTR", manager, channel=1)
        device.connection.query.side_effect = list(replies)
        return device

    def test_identity_mismatch_never_enables_output(self):
        device = self.supply(["Keysight Technologies,EDU36311A,CN123,1.0"])
        self.assertIn("EDU36311A", device.identify())
        device = self.supply(["Keysight Technologies,E36313A,CN123,1.0"])
        with self.assertRaisesRegex(RuntimeError, "Not a Keysight EDU36311A"):
            device.identify()
        self.assertNotIn("OUTP ON,(@1)", [call.args[0] for call in device.connection.write.call_args_list])

    def test_configure_programs_zero_volts_and_current_limit_before_enabling(self):
        device = self.supply()
        device.write = Mock()
        device.check = Mock()
        device.query = Mock(side_effect=["+0.000E+00", "+1.000E-01", "+2.400E+00"])
        device.output = Mock()
        device.configure(.1, 2)
        commands = [call.args[0] for call in device.write.call_args_list]
        for expected in ("SOUR:VOLT 0,(@1)", "SOUR:CURR 0.1,(@1)",
                         "SOUR:VOLT:PROT:LEV 2.4,(@1)", "OUTP:PROT:CLE (@1)"):
            self.assertIn(expected, commands)
        # This model has no OVP state command; sending one raises SCPI error -113.
        self.assertNotIn("SOUR:VOLT:PROT:STAT ON,(@1)", commands)
        device.output.assert_called_once_with(False)

    def test_configure_rejects_unarmed_over_voltage_protection(self):
        device = self.supply()
        device.write = Mock()
        device.check = Mock()
        device.output = Mock()
        device.query = Mock(side_effect=["+0.000E+00", "+1.000E-01", "+6.000E+00"])
        with self.assertRaisesRegex(RuntimeError, "over-voltage readback"):
            device.configure(.1, 2)

    def test_rejects_setpoints_the_unipolar_channel_cannot_produce(self):
        device = self.supply()
        device.write = Mock()
        device.output = Mock()
        for current, voltage in ((.1, -2), (.1, 6.1), (.0001, 2), (6, 2)):
            with self.subTest(current=current, voltage=voltage), self.assertRaises(ValueError):
                device.configure(current, voltage)
        device.output.assert_not_called()
        device.write.assert_not_called()
        with self.assertRaises(ValueError):
            device.set_voltage(-1)

    def test_setpoint_and_output_states_must_be_confirmed(self):
        device = self.supply()
        device.write = Mock()
        device.query = Mock(return_value="+2.000E+00")
        self.assertEqual(len(device.set_voltage(2)), 2)
        device.write.assert_called_with("SOUR:VOLT 2,(@1)")
        device.query.return_value = "+0.000E+00"
        with self.assertRaisesRegex(RuntimeError, "setpoint not confirmed"):
            device.set_voltage(2)
        device.query.return_value = "0"
        with self.assertRaisesRegex(RuntimeError, "output state not confirmed"):
            device.output(True)

    def test_discovery_without_pyvisa_names_the_missing_dependency(self):
        with patch("lockin.pyvisa", None), self.assertRaisesRegex(RuntimeError, "PyVISA"):
            discover_keysight()

    def test_visa_errors_surface_as_os_errors_for_existing_handlers(self):
        device = self.supply()
        device.connection.query.side_effect = VisaError("link lost")
        device.connection.write.side_effect = VisaError("link lost")
        with self.assertRaises(OSError):
            device.query("OUTP? (@1)")
        with self.assertRaises(OSError):
            device.output(False)

    def test_discovery_keeps_scanning_after_a_non_matching_instrument(self):
        manager = Mock()
        manager.list_resources.return_value = ("USB0::OTHER::INSTR", "USB0::EDU::INSTR")
        other, edu = Mock(), Mock()
        other.query.return_value = "Keysight Technologies,34465A,MY1,1.0"
        edu.query.return_value = "Keysight Technologies,EDU36311A,CN1,1.0"
        manager.open_resource.side_effect = [other, edu]
        with patch("lockin.pyvisa") as visa:
            visa.ResourceManager.return_value = manager
            device = discover_keysight()
        self.assertEqual(device.port, "USB0::EDU::INSTR")
        other.close.assert_called_once_with()
        manager.close.assert_not_called()


class E3640ASupplyTests(unittest.TestCase):
    """Keysight E3640A on RS-232: remote mode, range selection and armed OVP."""

    @patch("lockin.serial.Serial")
    def supply(self, serial_class):
        device = E3640ASupply("COM26")
        serial_class.assert_called_once_with("COM26", 9600, bytesize=8, parity="N", stopbits=2,
                                             timeout=3, write_timeout=2, dsrdtr=True)
        return device

    def test_identity_requires_remote_mode_and_model(self):
        device = self.supply()
        device.write = Mock()
        device.query = Mock(return_value="Agilent Technologies,E3640A,0,2.5-6.1-2.1")
        self.assertIn("E3640A", device.identify())
        device.write.assert_called_once_with("SYST:REM")
        device.query.return_value = "Agilent Technologies,E3631A,0,2.1-5.0-1.0"
        with self.assertRaisesRegex(RuntimeError, "Not a Keysight E3640A"):
            device.identify()

    def test_configure_selects_range_and_arms_over_voltage_protection(self):
        for voltage, current, name, protection in ((3, .03, "P8V", "3.6"), (12, .5, "P20V", "14.4")):
            with self.subTest(voltage=voltage):
                device = self.supply()
                device.write = Mock()
                device.check = Mock()
                device.output = Mock()
                device.query = Mock(side_effect=["+0.0E+00", f"{current}", protection, name, "1"])
                device.configure(current, voltage)
                commands = [call.args[0] for call in device.write.call_args_list]
                for expected in (f"VOLT:RANG {name}", "VOLT 0", f"CURR {current:g}",
                                 f"VOLT:PROT {protection}", "VOLT:PROT:STAT ON"):
                    self.assertIn(expected, commands)
                device.output.assert_called_once_with(False)
                self.assertEqual(device.max_voltage, 8 if name == "P8V" else 20)

    def test_configure_rejects_disarmed_protection_and_unreachable_settings(self):
        device = self.supply()
        device.write = Mock()
        device.check = Mock()
        device.output = Mock()
        device.query = Mock(side_effect=["+0.0E+00", "0.03", "3.6", "P8V", "0"])
        with self.assertRaisesRegex(RuntimeError, "over-voltage readback"):
            device.configure(.03, 3)
        device = self.supply()
        device.write = Mock()
        device.output = Mock()
        for current, voltage in ((.03, -1), (.03, 20.5), (2, 12), (.0005, 3)):
            with self.subTest(current=current, voltage=voltage), self.assertRaises(ValueError):
                device.configure(current, voltage)
        device.write.assert_not_called()
        device.output.assert_not_called()

    def test_discovery_skips_on_board_ports_and_rejects_other_instruments(self):
        ports = [Mock(vid=None, device="COM3"), Mock(vid=0x0403, device="COM7"), Mock(vid=0x0403, device="COM26")]
        replies = {"COM7": "KEITHLEY INSTRUMENTS INC.,MODEL 2401,0000001,C32",
                   "COM26": "Agilent Technologies,E3640A,0,2.5-6.1-2.1"}

        def identify(device):
            device.identity = replies[device.port]
            if "E3640A" not in device.identity:
                raise RuntimeError("Not a Keysight E3640A")
            return device.identity

        with patch("lockin.list_ports.comports", return_value=ports), patch("lockin.serial.Serial") as serial_class, \
                patch.object(E3640ASupply, "identify", identify), patch("lockin.time.sleep"):
            device = discover_e3640a()
        self.assertEqual(device.port, "COM26")
        self.assertEqual([call.args[0] for call in serial_class.call_args_list], ["COM7", "COM26"])

    def test_corrupted_serial_reply_is_a_link_error_not_a_value_error(self):
        device = self.supply()
        device.write = Mock()
        device.query = Mock(return_value="\x00+2.3E+00")
        with self.assertRaisesRegex(RuntimeError, "Unreadable power supply reply"):
            device.set_voltage(2.3)
        with self.assertRaisesRegex(RuntimeError, "Unreadable power supply reply"):
            device.measure()

    def test_close_returns_front_panel_to_local_even_after_link_loss(self):
        device = self.supply()
        device.write = Mock(side_effect=OSError("port gone"))
        device.close()
        device.write.assert_called_once_with("SYST:LOC")
        device.connection.close.assert_called_once_with()


class SourceSelectionTests(unittest.TestCase):
    def test_per_source_limits_constrain_settings(self):
        self.assertEqual(validate_settings({})["source"], "k2401")
        self.assertEqual(validate_settings({"source": "edu36311a", "voltage": 6})["voltage"], 6)
        self.assertEqual(validate_settings({"source": "edu36311a", "voltage": 5, "current": 5})["current"], 5)
        self.assertEqual(validate_settings({"source": "e3640a", "voltage": 20, "current": .03})["voltage"], 20)
        self.assertEqual(validate_settings({"source": "e3640a", "voltage": 8, "current": 3})["current"], 3)
        self.assertEqual(validate_settings({"source": "e3640a", "voltage": 20, "current": 1.5,
                                            "frequency": 1})["frequency"], 1)
        for item in ({"source": "edu36311a", "voltage": -2}, {"source": "edu36311a", "voltage": 6.1},
                     {"source": "edu36311a", "current": .0005}, {"source": "edu36311a", "current": 5.1},
                     {"source": "k2401", "current": 1.5}, {"source": "e3640a", "voltage": -1},
                     {"source": "e3640a", "voltage": 8.1, "current": 1.6},
                     {"source": "e3640a", "voltage": 2, "current": 3.1},
                     {"source": "e3640a", "frequency": 1.5}, {"source": "unknown"}):
            with self.subTest(item=item), self.assertRaises(ValueError):
                validate_settings(item)

    def test_acquisition_refuses_a_source_other_than_the_connected_one(self):
        camera = Mock(session=1)
        camera.status.return_value = {"nativeRunning": True}
        service = LockInService(camera, ".")
        service.smu = Mock()
        service.cold = np.ones((2, 2))
        service.cold_session = 1
        with self.assertRaisesRegex(RuntimeError, "Connect the selected source first"):
            service.begin("run", {"source": "edu36311a", "voltage": 2})
        self.assertEqual(service.status()["state"], "idle")

    def test_switching_source_turns_the_previous_instrument_off_and_closes_it(self):
        service = LockInService(Mock(session=1), ".")
        previous = Mock(identity="KEITHLEY,MODEL 2401,0000001", port="COM7")
        service.smu = previous
        service.state.update(connected=True, output="off")
        replacement = Mock(identity="Keysight Technologies,EDU36311A,CN1,1.0", port="USB0::INSTR")
        with patch.dict(SOURCES["edu36311a"], {"discover": Mock(return_value=replacement)}):
            state = service.connect({"source": "edu36311a"})
        previous.set_voltage.assert_called_once_with(0)
        previous.output.assert_called_once_with(False)
        previous.close.assert_called_once_with()
        replacement.release_local.assert_called_once_with()
        self.assertEqual(state["source"], "edu36311a")
        self.assertEqual(state["identity"], replacement.identity)
        self.assertEqual(state["output"], "off")

    def test_e3640a_release_local_reenables_remote_on_next_operation(self):
        with patch("lockin.serial.Serial"):
            device = E3640ASupply("COM26")
        device.write = Mock()
        device.query = Mock(return_value="0")
        device.release_local()
        device.write.assert_called_once_with("SYST:LOC")
        device.write.reset_mock()
        device.output(False)
        self.assertEqual([call.args[0] for call in device.write.call_args_list], ["SYST:REM", "OUTP OFF"])

    def test_work_restores_local_control_after_confirming_output_off(self):
        camera = Mock(session=1)
        camera.status.return_value = {"nativeRunning": True}
        service = LockInService(camera, ".")
        smu = Mock(identity="FNIRSI,DPS-150P,V1.0,V1.6", port="COM19")
        smu.measure.return_value = (2.8, 0.015)
        service.smu = smu
        service.source = "dps150"
        service.state.update(connected=True, output="off")
        service.electrical_return_state = None
        service.heartbeat()
        with patch("lockin.time.sleep"):
            service._work("electrical", {
                "source": "dps150", "voltage": 3.0, "current": 0.015,
                "frequency": 0.2, "cycles": 2, "cooldown": 0, "checkMode": "spot",
            })
        self.assertEqual(service.status()["output"], "off")
        smu.release_local.assert_called_once_with()

    def test_failed_off_while_switching_keeps_the_unknown_output_unresolved(self):
        service = LockInService(Mock(session=1), ".")
        previous = Mock(identity="KEITHLEY,MODEL 2401,0000001", port="COM7")
        previous.output.side_effect = RuntimeError("Port disconnected")
        service.smu = previous
        service.state.update(connected=True, output="off")
        discover = Mock()
        with patch.dict(SOURCES["edu36311a"], {"discover": discover}), self.assertRaises(RuntimeError):
            service.connect({"source": "edu36311a"})
        discover.assert_not_called()
        self.assertEqual(service.source, "k2401")
        self.assertEqual(service.status()["output"], "unknown")
        with self.assertRaisesRegex(RuntimeError, "unresolved"):
            service.safe_off()

    def test_check_source_reports_missing_and_releases_probed_supply(self):
        service = LockInService(Mock(session=1), ".")
        with patch.dict(SOURCES["k2401"], {"discover": Mock(side_effect=RuntimeError("Keithley 2401 SMU not found."))}):
            missing = service.check_source({"source": "k2401"})
        self.assertFalse(missing["ok"])
        self.assertIn("Keithley 2401 SMU not found.", missing["error"])
        self.assertIsNone(service.status()["error"])

        probed = Mock(identity="KEITHLEY,MODEL 2401,0000001", port="COM7")
        with patch.dict(SOURCES["k2401"], {"discover": Mock(return_value=probed)}):
            ok = service.check_source({"source": "k2401"})
        self.assertTrue(ok["ok"])
        self.assertEqual(ok["port"], "COM7")
        probed.output.assert_called_once_with(False)
        probed.release_local.assert_called_once_with()
        probed.close.assert_called_once_with()


if __name__ == "__main__":
    unittest.main()
