import json
from pathlib import Path
import shutil
import tempfile
import unittest
from unittest.mock import Mock, patch

import cv2
import numpy as np
import zarr

from lockin import LockInService, validate_settings
from phase_evaluation import cycle_rgb, cycle_values, detection_interval, evaluate_onset, export_cycle
import storage


class PhaseEvaluationTests(unittest.TestCase):
    def test_delayed_step_interval_and_confirmation_are_distinct(self):
        times = np.arange(-2, 1.2, .04)
        values = 100 + .02 * times + np.where(times >= .24, 2, 0)
        result, _ = detection_interval(times, values, .02, .5)
        self.assertTrue(result["detected"])
        self.assertLessEqual(result["delayBoundsSeconds"][0], .24)
        self.assertGreaterEqual(result["delayBoundsSeconds"][1], .24)
        self.assertAlmostEqual(result["confirmationSeconds"] - result["firstCrossingSeconds"], .08)
        self.assertAlmostEqual(result["phaseBoundsDegrees"][1], result["delayBoundsSeconds"][1] * 180)
        self.assertEqual(result["noiseFloorADC"], .1)

    def test_noise_spike_nan_drift_and_gap(self):
        times = np.arange(-2, 1.2, .04)
        values = 100 + 4 * times
        result, _ = detection_interval(times, values, .02, .5)
        self.assertFalse(result["detected"])
        self.assertFalse(result["baselineStationary"])
        values = np.ones(len(times)) * 100
        values[np.argmin(abs(times - .2))] += 10
        self.assertFalse(detection_interval(times, values, .02, .5)[0]["detected"])
        values[0] = np.nan
        with self.assertRaises(ValueError):
            detection_interval(times, values, .02, .5)
        times = np.r_[np.arange(-2, 0, .04), .5, .54, .58]
        values = np.where(times >= 0, 110., 100.)
        self.assertFalse(detection_interval(times, values, .02, .5)[0]["detected"])

    def test_signed_reconstruction_mask_and_closed_endpoint(self):
        maps = dict(cold=np.array([[0., 100.], [200., 300.]]),
                    inphase=np.ones((2, 2)) * 3, quadrature=np.ones((2, 2)) * 4,
                    phase=np.array([[0., 0.], [np.nan, 0.]]), snr=np.array([[10., 10.], [10., 0.]]))
        np.testing.assert_allclose(cycle_values(maps, 0), -4)
        np.testing.assert_allclose(cycle_values(maps, 90), 3)
        np.testing.assert_allclose(cycle_values(maps, 360), cycle_values(maps, 0))
        rgb = cycle_rgb(maps, 90)
        np.testing.assert_array_equal(rgb[0, 0], [130, 33, 10])
        self.assertGreater(rgb[0, 0, 0], rgb[0, 0, 2])
        self.assertEqual(rgb[1, 0, 0], rgb[1, 0, 2])
        self.assertEqual(rgb[1, 1, 0], rgb[1, 1, 2])
        with tempfile.TemporaryDirectory() as directory:
            store = storage.FrameStore(directory, (2, 2), "onset.zarr")
            store.root.attrs.update(timing="absolute host monotonic")
            store.append(np.ones((2, 2)), bytes(2048), 42, 1234.56789)
            store.close()
            root = zarr.open_group(str(Path(directory) / "onset.zarr"), mode="r")
            self.assertEqual(root["seconds"][0], 1234.56789)
            self.assertEqual(root.attrs["seconds"], "absolute host monotonic")

    @unittest.skipUnless(shutil.which("ffmpeg"), "FFmpeg not installed")
    def test_actual_mp4_decodes_with_expected_frames_and_metadata(self):
        axis = np.arange(24 * 32).reshape(24, 32).astype(float)
        maps = dict(cold=axis, inphase=np.ones_like(axis)*3, quadrature=np.ones_like(axis)*4,
                    phase=np.zeros_like(axis), snr=np.ones_like(axis)*10)
        with tempfile.TemporaryDirectory() as directory:
            path = export_cycle(directory, maps, .5, 90)
            movie = cv2.VideoCapture(str(path))
            try:
                self.assertEqual(movie.get(cv2.CAP_PROP_FRAME_COUNT), 100)
                self.assertEqual(movie.get(cv2.CAP_PROP_FPS), 25)
                count = 0
                while movie.read()[0]:
                    count += 1
                self.assertEqual(count, 100)
            finally:
                movie.release()
            metadata = json.loads(path.with_suffix(".json").read_text())
            self.assertEqual(metadata["phaseDegrees"][-1], 356.4)
            self.assertEqual(metadata["rotation"], 90)
            self.assertIn("NOT measured", metadata["limitation"])

    def test_onset_setting_requires_bounded_debug_and_boolean(self):
        for options in (dict(saveMode="daily"), dict(infinite=True, saveMode="debug"), dict(captureOnset="true")):
            with self.assertRaises(ValueError):
                validate_settings(dict(captureOnset=True, **{k:v for k,v in options.items() if k != "captureOnset"})
                                  if "captureOnset" not in options else options)
        with tempfile.TemporaryDirectory() as directory:
            service = LockInService(Mock(), directory)
            with self.assertRaisesRegex(ValueError, "skips powered prechecks"):
                service.start_workflow(dict(captureOnset=True, saveMode="debug"))

    def simulate(self, directory, unresolved=False, command_failure=False):
        clock, sequence = [100.], [0]
        origin = [None]
        camera = Mock(session=1, calibration_generation=2)
        camera.status.return_value = {"sequence": 0}
        camera.metadata_for.return_value = bytes(2048)
        service = LockInService(camera, directory)
        service.smu = Mock()
        service.cold_raw = np.ones((2, 2)) * 100
        service.cold = service.cold_raw.copy()
        service.cold_shutter = service.cold_raw.copy()
        service.cold_noise = np.ones((2, 2))
        settings = validate_settings(dict(voltage=4.2, current=.01, frequency=.5, cycles=1,
                                         saveMode="debug", captureOnset=True))
        service.state.update(stopAt=None, settings=settings)

        def check(session):
            clock[0] += .01

        def source(voltage):
            if voltage and origin[0] is None:
                origin[0] = clock[0]
                if command_failure:
                    clock[0] += .12
                    raise RuntimeError("First command readback failed")
            return clock[0], .001

        def measure():
            clock[0] += .08
            return 4.2, 0 if unresolved else .005

        def samples(after):
            batch = []
            while 100 + (sequence[0] + 1) * .04 <= clock[0]:
                sequence[0] += 1
                stamp = 100 + sequence[0] * .04
                signal = 0 if origin[0] is None else 3 * np.sin(np.pi * (stamp - origin[0]))
                batch.append((sequence[0], stamp, np.full((2, 2), 100 + signal)))
            # CameraService supplies the same buffered frames to independent cursors.
            camera.buffer.extend(batch)
            return [sample for sample in camera.buffer if sample[0] > after]

        camera.buffer = []
        camera.samples_after.side_effect = samples
        service._check = check
        service.cancel_event = Mock()
        service.smu.set_voltage.side_effect = source
        service.smu.measure.side_effect = measure
        with patch("lockin.time.monotonic", side_effect=lambda: clock[0]):
            if unresolved or command_failure:
                with patch("lockin.LOG.exception"):
                    service._work("run", settings)
                self.assertIn("First command readback failed" if command_failure else "No resolved current",
                              service.status()["error"])
                self.assertEqual(service.status()["output"], "off")
                self.assertEqual(service.smu.output.call_args.args, (False,))
            else:
                service._run(settings, 1)
        return service

    def test_pretrigger_and_frames_captured_during_first_measurement_remain_continuous(self):
        with tempfile.TemporaryDirectory() as directory:
            service = self.simulate(directory)
            onset = zarr.open_group(str(storage.data_dir(service.directory) / "onset.zarr"), mode="r")
            times = np.asarray(onset["seconds"][:]) - onset.attrs["firstEdgeMonotonic"]
            self.assertGreaterEqual(np.count_nonzero(times < 0), 40)
            self.assertGreater(np.count_nonzero((times >= 0) & (times < .2)), 3)
            np.testing.assert_array_equal(np.diff(onset["sequence"][:]), 1)
            main = zarr.open_group(str(storage.data_dir(service.directory) / "frames.zarr"), mode="r")
            self.assertTrue(np.all(main["seconds"][:] >= 0))
            self.assertEqual(main["frames"].shape[0], service.status()["samples"])
            self.assertTrue(service.status()["initialElectrical"]["currentResolved"])
            self.assertEqual(service.status()["stage"], "Integration complete; output OFF")

    def test_unresolved_current_preserves_first_post_command_evidence_without_retry(self):
        with tempfile.TemporaryDirectory() as directory:
            service = self.simulate(directory, unresolved=True)
            onset = zarr.open_group(str(storage.data_dir(service.directory) / "onset.zarr"), mode="r")
            self.assertGreater(np.max(onset["seconds"][:]), onset.attrs["firstEdgeMonotonic"])
            self.assertEqual(service.smu.set_voltage.call_count, 1)
            self.assertFalse(service.status()["initialElectrical"]["currentResolved"])
            self.assertEqual(service.status()["state"], "error")
            self.assertTrue((storage.data_dir(service.directory) / "summary.json").exists())

    def test_failed_first_readback_retains_buffered_activation_even_without_clock_origin(self):
        with tempfile.TemporaryDirectory() as directory:
            service = self.simulate(directory, command_failure=True)
            onset = zarr.open_group(str(storage.data_dir(service.directory) / "onset.zarr"), mode="r")
            self.assertIsNone(onset.attrs["firstEdgeMonotonic"])
            self.assertGreater(np.max(onset["seconds"][:]), onset.attrs["baselineStartMonotonic"] + 2)
            np.testing.assert_array_equal(np.diff(onset["sequence"][:]), 1)
            self.assertEqual(service.status()["output"], "off")

    def test_saved_onset_roi_evaluation_keeps_traces_report_and_phase(self):
        with tempfile.TemporaryDirectory() as directory:
            service = self.simulate(directory)
            internal = storage.data_dir(service.directory)
            (internal / "summary.json").write_text(json.dumps({"settings": service.state["settings"]}))
            maps = dict(np.load(internal / "maps.npz"))
            maps["phase"][0, 1] = np.nan
            maps["snr"][0, 1] = 0
            np.savez_compressed(internal / "maps.npz", **maps)
            regions = [dict(x=0, y=0, w=1, h=1), dict(x=1, y=1, w=1, h=1)]
            result = evaluate_onset(service.directory, regions)
            self.assertEqual(len(result["regions"]), 2)
            self.assertAlmostEqual(result["relativePhaseCandidate2Minus1Degrees"], 0)
            self.assertEqual(result["regions"][0]["thresholdSensitivity"]["3"]["sigma"], 3)
            self.assertFalse(result["regions"][0]["controlDifferenceOnset"]["detected"])
            self.assertEqual(result["sequenceGaps"], 0)
            self.assertTrue((internal / "onset-traces.csv").is_file())
            self.assertIn("NOT measured heat-flow footage", (service.directory / "onset-report.html").read_text())


if __name__ == "__main__":
    unittest.main()
