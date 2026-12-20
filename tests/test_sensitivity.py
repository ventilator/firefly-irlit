import importlib.util
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np

spec = importlib.util.spec_from_file_location("sensitivity", Path(__file__).with_name("sensitivity-series.py"))
study = importlib.util.module_from_spec(spec)
spec.loader.exec_module(study)


class SensitivityTests(unittest.TestCase):
    def test_comparison_gallery_preserves_fixed_scales_and_labels_measured_power(self):
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            output = root / "output"
            destination = root / "study"
            destination.mkdir()
            records = []
            for index, peak in enumerate((.25, .5)):
                directory = output / f"capture{index}"
                directory.mkdir(parents=True)
                amplitude = np.array([[.1, peak], [0, 1.]])
                np.savez(directory / "maps.npz", amplitude=amplitude, snr=np.full((2, 2), 4.))
                np.savez(directory / "valid-pixels.npz", valid=np.array([[1, 1], [0, 1]]))
                records.append(dict(directory=directory.name, stage=f"short-repeat-{index+1}",
                                    powerMilliwatts=.7727, seconds=300, frequency=.1,
                                    cycleBlockSnr=4.7, coherentPixelSnr=8.7,
                                    candidate3=True, candidate5=False))
            with patch.object(study, "ROOT", root):
                markup = study.comparison_gallery(destination, records)
            images = [study.cv2.imread(str(destination / "comparison" / f"capture{i}.png")) for i in range(2)]
            self.assertEqual(images[0].shape, (2, 4, 3))
            np.testing.assert_array_equal(images[0][0, 0], images[1][0, 0])
            np.testing.assert_array_equal(images[0][1, 0], [110, 110, 110])
            np.testing.assert_array_equal(images[0][:, 2:], images[1][:, 2:])
            self.assertIn("0.7727 mW ON", markup)
            self.assertIn("SNR 3 PASS", markup)
            self.assertIn("SNR 5 FAIL", markup)
            self.assertIn("0 &mdash; 0.5 ADC", markup)
            self.assertEqual(markup.count('class="comparison-card"'), 2)

    def test_saved_report_rebuild_never_connects_to_hardware(self):
        with tempfile.TemporaryDirectory() as root:
            directory = Path(root)
            (directory / "recordings.json").write_text("[]")
            np.save(directory / "support.npy", np.ones((192, 256), dtype=bool))
            with patch.object(study, "api") as api, patch.object(study, "write_report") as report, \
                 patch.object(study.sys, "argv", ["study", "--evaluate", str(directory)]):
                study.main()
            api.assert_not_called()
            report.assert_called_once()

    def test_full_protocol_integrates_275_minutes_and_shuts_down(self):
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            capture = root / "output" / "capture"
            capture.mkdir(parents=True)
            np.savez(capture / "maps.npz", snr=np.full((3, 4), 8.),
                     amplitude=np.ones((3, 4)), cold=np.ones((3, 4)))
            calls = []
            trials = []

            def api(path, data=None):
                calls.append(path)
                if path == "status":
                    return dict(error=None, nativeRunning=True, calibrating=False, sequence=10)
                return dict(state="ready", output="off", connected=True)

            def record(instance, stage, frequency, voltage, seconds):
                study.bounded(voltage)
                trials.append((stage, seconds))
                instance.integration_seconds += seconds
                result = dict(stage=stage, directory="capture", frequency=frequency,
                              seconds=seconds, targetVoltage=voltage)
                instance.records.append(result)
                return result

            with patch.object(study, "ROOT", root), patch.object(study, "api", side_effect=api), \
                 patch.object(study.Study, "electrical", return_value=dict(resistanceOhms=.4)), \
                 patch.object(study.Study, "record", new=record), \
                 patch.object(study, "roi_evaluation", return_value=dict(directory="capture", frequency=.1, cycleBlockSnr=6, coherentPixelSnr=6, connectedPixelsSnr3=12)), \
                 patch.object(study, "write_report", return_value=[dict(directory="capture", candidate3=True)]), patch.object(study.time, "sleep"), \
                 patch.object(study.shutil, "disk_usage") as disk, \
                 patch.object(study.sys, "argv", ["study", "--run-hardware", "--output", str(root / "study")]):
                disk.return_value.free = 100 * 1024**3
                study.main()
            self.assertEqual(sum(seconds for _, seconds in trials), 275*60)
            self.assertEqual(len(trials), 31)
            self.assertEqual(calls[-2:], ["lockin/cancel", "stop"])
            finished = json.loads((root / "study" / "finished.json").read_text())
            self.assertTrue(finished["success"])
            self.assertEqual(finished["output"], "off")

    def test_busy_bench_is_not_cancelled_by_preflight_failure(self):
        with tempfile.TemporaryDirectory() as root:
            with patch.object(study, "api", return_value=dict(state="running")) as api, \
                 patch.object(study.shutil, "disk_usage") as disk, \
                 patch.object(study.sys, "argv", ["study", "--run-hardware", "--output", str(Path(root) / "study")]):
                disk.return_value.free = 100 * 1024**3
                with self.assertRaisesRegex(RuntimeError, "Another bench"):
                    study.main()
            self.assertEqual([call.args[0] for call in api.call_args_list], ["lockin/status"])

    def test_electrical_bounds_never_exceed_approved_sample_limits(self):
        self.assertEqual(study.bounded(10)["current"], .1)
        for voltage, current in ((10.01, .1), (-.1, .1), (1, .101), (1, 0), (float("nan"), .1)):
            with self.subTest(voltage=voltage, current=current), self.assertRaises(ValueError):
                study.bounded(voltage, current)

    def test_power_ladder_spans_large_reference_signal_without_increasing_stress(self):
        self.assertAlmostEqual(study.lower_power_voltage(1, 100), np.sqrt(.1))
        self.assertAlmostEqual(study.lower_power_voltage(1, 6), np.sqrt(.5))
        self.assertAlmostEqual(study.lower_power_voltage(1, 0), np.sqrt(.5))
        with self.assertRaises(ValueError):
            study.lower_power_voltage(1, float("nan"))

    def test_adaptation_respects_visibility_not_just_averaged_roi_snr(self):
        snr = np.ones((20, 20))
        snr[5:8, 7:11] = 4
        snr[0, 0] = 1000
        coherent = study.coherent_pixel_snr(snr, np.ones_like(snr, dtype=bool))
        self.assertAlmostEqual(coherent, 4, delta=.02)
        self.assertEqual(study.detection_score(dict(cycleBlockSnr=100, coherentPixelSnr=4)), 4)

    def test_confirmed_bound_requires_independent_repeats_and_consistent_phase(self):
        def trial(stage, voltage, phase=20, detected=True):
            return dict(stage=stage, targetVoltage=voltage, candidate3=detected,
                        candidate5=False, roiPhaseDegrees=phase, powerMilliwatts=voltage**2,
                        current=voltage/100, frequency=.1, directory=f"{stage}-{voltage}")
        evaluations = [trial("short-repeat-1", .1), trial("short-repeat-2", .1),
                       trial("short-repeat-1", .05), trial("short-repeat-2", .05, 150),
                       trial("short-repeat-1", .02)]
        bounds = study.confirmed_bounds(evaluations)
        self.assertAlmostEqual(bounds[0]["lowestConfirmed"]["powerMilliwatts"], .01)
        self.assertIsNone(bounds[1]["lowestConfirmed"])
        self.assertIsNone(bounds[2]["lowestConfirmed"])
        evaluations[1]["candidate3"] = False
        self.assertIsNone(study.confirmed_bounds(evaluations)[0]["lowestConfirmed"])

    def test_report_does_not_call_roi_only_snr5_a_visible_snr5_detection(self):
        records = [dict(stage="control-matched-5min", directory="control", targetVoltage=0, seconds=300),
                   dict(stage="short-repeat-1", directory="repeat1", targetVoltage=.1, seconds=300),
                   dict(stage="short-repeat-2", directory="repeat2", targetVoltage=.1, seconds=300)]

        def evaluation(directory, mask):
            return dict(frequency=.1, seconds=300, voltage=.1, current=.001,
                        powerMilliwatts=.1, averagePowerMilliwatts=.05,
                        roiAmplitudeADC=0 if directory.name == "control" else 1,
                        roiPhaseDegrees=20, cycleBlockSigmaADC=.01, cycleBlockSnr=50,
                        medianPixelSnr=4, connectedPixelsSnr3=10, coherentPixelSnr=4)

        with tempfile.TemporaryDirectory() as root, patch.object(study, "roi_evaluation", side_effect=evaluation):
            results = study.write_report(Path(root), records, np.ones((3, 4), dtype=bool))
            self.assertTrue(results[1]["candidate3"])
            self.assertFalse(results[1]["candidate5"])
            with (Path(root) / "results.csv").open(newline="") as stream:
                rows = list(study.csv.DictReader(stream))
            self.assertEqual(rows[1]["candidate3"], "True")
            self.assertEqual(rows[1]["candidate5"], "False")
            bounds = json.loads((Path(root) / "detection-bounds.json").read_text())
            self.assertIsNotNone(bounds[0]["lowestConfirmed"])
            self.assertIsNone(bounds[1]["lowestConfirmed"])

    def test_fixed_support_prefers_connected_reliable_response_over_isolated_spikes(self):
        snr = np.zeros((20, 20))
        snr[5:8, 7:11] = 5
        snr[0, 0] = 1000
        mask = study.choose_support(dict(snr=snr, amplitude=np.ones_like(snr)))
        self.assertEqual(int(mask.sum()), 12)
        self.assertFalse(mask[0, 0])
        self.assertIsNone(study.choose_support(dict(snr=snr*0, amplitude=np.ones_like(snr))))

    def test_fixed_support_excludes_detectable_but_diluting_thermal_halo(self):
        amplitude = np.ones((20, 20))
        amplitude[5:8, 7:11] = 20
        mask = study.choose_support(dict(snr=np.full((20, 20), 8), amplitude=amplitude))
        self.assertEqual(int(mask.sum()), 12)

    def test_resume_reuses_only_complete_saved_trials_without_excitation(self):
        with tempfile.TemporaryDirectory() as root:
            directory = Path(root) / "output" / "capture"
            directory.mkdir(parents=True)
            (directory / "summary.json").write_text('{"state":"complete"}')
            np.savez(directory / "maps.npz", amplitude=np.ones((3, 4)))
            record = dict(stage="frequency", directory="capture", frequency=.1,
                          targetVoltage=1, seconds=300)
            destination = Path(root) / "study"
            destination.mkdir()
            (destination / "recordings.json").write_text(json.dumps([record]))
            with patch.object(study, "ROOT", Path(root)), patch.object(study, "api") as api:
                runner = study.Study(destination, resume=True)
                self.assertEqual(runner.record("frequency", .1, 1, 300), record)
                self.assertEqual(runner.integration_seconds, 300)
                api.assert_not_called()
                (directory / "summary.json").write_text('{"state":"error"}')
                with self.assertRaisesRegex(RuntimeError, "incomplete"):
                    runner.record("frequency", .1, 1, 300)

    def test_raw_fixed_roi_refit_and_cycle_uncertainty_use_measured_power(self):
        with tempfile.TemporaryDirectory() as root:
            directory = Path(root)
            rng = np.random.default_rng(17)
            stamps = np.arange(0, 100, .04)
            trace = 20 * np.sin(2*np.pi*.1*stamps - .4)
            frames = np.broadcast_to(1000+trace[:, None, None], (len(trace), 3, 4)).copy()
            frames += rng.normal(0, 1, frames.shape)
            frames.astype("<u2").tofile(directory / "frames.u16")
            np.savez(directory / "cold.npz", raw=np.full((3, 4), 1000))
            np.savez(directory / "maps.npz", amplitude=np.ones((3, 4))*20,
                     phase=np.ones((3, 4))*23, snr=np.ones((3, 4))*8)
            (directory / "summary.json").write_text(json.dumps(dict(
                rawShape=list(frames.shape), settings=dict(frequency=.1), elapsed=100, samples=len(trace))))
            (directory / "edges.json").write_text(json.dumps([dict(on=True, power=.002, current=.02, voltage=.1)]))
            np.savetxt(directory / "samples.csv", np.column_stack([np.arange(len(stamps)), stamps]),
                       delimiter=",", header="sequence,seconds", comments="")
            result = study.roi_evaluation(directory, np.ones((3, 4), dtype=bool))
            self.assertAlmostEqual(result["roiAmplitudeADC"], 20, delta=.1)
            self.assertAlmostEqual(result["roiPhaseDegrees"], np.degrees(.4), delta=.2)
            self.assertEqual(result["powerMilliwatts"], 2)
            self.assertEqual(result["averagePowerMilliwatts"], 1)
            self.assertGreater(result["cycleBlockSnr"], 5)
            self.assertEqual(result["connectedPixelsSnr3"], 12)
            internal = study.storage.organize_session(directory)
            store = study.storage.FrameStore(directory, (3, 4))
            for i, frame in enumerate(frames):
                store.append(frame.astype("<u2"), bytes(2048), i, stamps[i])
            store.close()
            (internal / "frames.u16").unlink()
            study.EVALUATIONS.clear()
            archived = study.roi_evaluation(directory, np.ones((3, 4), dtype=bool))
            self.assertEqual(archived["roiAmplitudeADC"], result["roiAmplitudeADC"])
            self.assertEqual(archived["cycleBlockSnr"], result["cycleBlockSnr"])
