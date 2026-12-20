import json
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import cv2
import numpy as np

import storage
from analysis import HarmonicFit, find_hotspots
from drivers import SOURCES, VirtualPcbBench, VirtualPcbSupply, source_catalog
from lockin_service import LockInService
from web_server import CameraService


def _decode_pixels(payload: bytes) -> np.ndarray:
    arr = np.frombuffer(payload, dtype="<u2").reshape((196, 256))
    return arr[:192, :].astype(np.float32)


class VirtualDemoTests(unittest.TestCase):
    def test_virtual_source_registered_and_delivers_10ma_at_3v3(self) -> None:
        catalog = source_catalog()
        virtual_entries = [s for s in catalog if s["id"] == "virtual"]
        self.assertEqual(len(virtual_entries), 1)
        self.assertTrue(virtual_entries[0]["simulated"])
        self.assertIn("virtual", SOURCES)

        bench = VirtualPcbBench(seed=42)
        psu = VirtualPcbSupply(bench=bench)
        self.assertIn("VIRTUAL-PSU-330OHM", psu.identify())
        psu.configure(0.02, 3.3)
        psu.set_voltage(3.3)
        psu.output(True)
        v_on, i_on = psu.measure()
        self.assertAlmostEqual(v_on, 3.3, delta=0.01)
        self.assertAlmostEqual(i_on, 0.01, delta=0.0005)
        self.assertAlmostEqual(v_on * i_on, 0.033, delta=0.002)
        _, _, _, compliance = bench.electrical_state()
        self.assertFalse(compliance)

        psu.close()
        v_off, i_off = psu.measure()
        self.assertLess(v_off, 0.005)
        self.assertLess(abs(i_off), 1e-4)

    def test_virtual_bench_noise_and_two_phase_hotspots(self) -> None:
        bench = VirtualPcbBench(seed=101)
        # Shutter-closed frames expose FPN; open frames after NUC have ~2.35 ADC RMS noise.
        shutter_stack = np.stack([
            _decode_pixels(bench.next_raw_payload(shutter_closed=True, dt_sec=0.04))
            for _ in range(25)
        ], axis=0)
        fpn_offset = shutter_stack.mean(axis=0) - float(shutter_stack.mean())

        cold_stack = np.stack([
            _decode_pixels(bench.next_raw_payload(shutter_closed=False, dt_sec=0.04)) - fpn_offset
            for _ in range(60)
        ], axis=0)
        pixel_std = cold_stack.std(axis=0, ddof=1)
        median_rms = float(np.median(pixel_std))
        self.assertGreater(median_rms, 1.9)
        self.assertLess(median_rms, 2.8)

        cold_mean = cold_stack.mean(axis=0)
        bench.configure_supply(current_limit=0.02, voltage=3.3)
        bench.set_supply_voltage(3.3)
        freq = 0.5
        period = 1.0 / freq
        fit = HarmonicFit((192, 256), freq, 24.0)
        for idx in range(12 * 50):
            elapsed = idx * 0.04
            bench.set_output((elapsed % period) < (0.5 * period))
            raw = _decode_pixels(bench.next_raw_payload(shutter_closed=False, dt_sec=0.04)) - fpn_offset
            fit.add(elapsed, raw)

        maps = fit.maps()
        maps["cold"] = cold_mean
        phase_u1 = float(maps["phase"][88, 92])
        phase_u2 = float(maps["phase"][108, 168])
        delta_phase = abs(phase_u1 - phase_u2)
        if delta_phase > 180.0:
            delta_phase = 360.0 - delta_phase
        self.assertGreater(float(maps["snr"][88, 92]), 12.0)
        self.assertGreater(float(maps["snr"][108, 168]), 6.0)
        self.assertGreater(delta_phase, 45.0)
        self.assertLess(delta_phase, 120.0)

        spots = find_hotspots(maps)
        self.assertGreaterEqual(len(spots), 2)

    def test_storage_watermarks_images_and_preserves_float_maps(self) -> None:
        rng = np.random.default_rng(7)
        maps = {
            "cold": rng.normal(6400.0, 20.0, (192, 256)).astype(np.float32),
            "amplitude": np.abs(rng.normal(0.5, 2.0, (192, 256))).astype(np.float32),
            "phase": rng.uniform(-180.0, 180.0, (192, 256)).astype(np.float32),
            "snr": np.abs(rng.normal(2.0, 5.0, (192, 256))).astype(np.float32),
            "noise": np.full((192, 256), 2.35, dtype=np.float32),
            "drift": rng.normal(0.0, 0.02, (192, 256)).astype(np.float32),
            "inphase": rng.normal(0.0, 1.0, (192, 256)).astype(np.float32),
            "quadrature": rng.normal(0.0, 1.0, (192, 256)).astype(np.float32),
        }
        base_summary = {
            "elapsed": 20.0,
            "cyclesDone": 10.0,
            "samples": 500,
            "phaseConvention": "positive lag follows heating",
            "timing": "host receive time",
            "hotspots": [{"x": 92, "y": 88, "amplitude": 6.5}],
            "settings": {
                "sample": "Simulated Dual-Hotspot PCB",
                "frequency": 0.5,
                "quality": "fast",
                "voltage": 3.3,
                "current": 0.02,
                "excitation": "square",
                "source": "k2401",
            },
        }
        with tempfile.TemporaryDirectory() as tmp:
            clean_dir = Path(tmp) / "clean"
            sim_dir = Path(tmp) / "sim"
            clean_dir.mkdir()
            sim_dir.mkdir()

            np.savez_compressed(clean_dir / "maps.npz", **maps)
            (clean_dir / "summary.json").write_text(
                json.dumps(dict(base_summary, simulated=False)), encoding="utf-8"
            )
            storage.finalize_session(clean_dir, mode="daily", pdf=False)

            sim_summary = json.loads(json.dumps(base_summary))
            sim_summary["simulated"] = True
            sim_summary["settings"]["source"] = "virtual"
            np.savez_compressed(sim_dir / "maps.npz", **maps)
            (sim_dir / "summary.json").write_text(json.dumps(sim_summary), encoding="utf-8")
            storage.finalize_session(sim_dir, mode="daily", pdf=False)

            # Raw float32 maps must remain identical (non-destructive).
            clean_stack = storage.decode_f32_gz((clean_dir / "maps.f32.gz").read_bytes())
            sim_stack = storage.decode_f32_gz((sim_dir / "maps.f32.gz").read_bytes())
            np.testing.assert_array_equal(clean_stack, sim_stack)

            # Exported WebP images must differ in bottom-left badge region.
            clean_img = cv2.imread(str(clean_dir / "overlay.webp"))
            sim_img = cv2.imread(str(sim_dir / "overlay.webp"))
            self.assertIsNotNone(clean_img)
            self.assertIsNotNone(sim_img)
            self.assertFalse(np.array_equal(clean_img[-60:, :460], sim_img[-60:, :460]))

            # Report HTML states simulated content.
            report_html = (sim_dir / "report.html").read_text(encoding="utf-8")
            self.assertIn("SIMULATED DEMO", report_html)

            summary_saved = json.loads((sim_dir / "raw" / "summary.json").read_text(encoding="utf-8"))
            self.assertTrue(summary_saved["simulated"])
            self.assertEqual(storage.verify_manifest(sim_dir), [])

    def test_camera_service_virtual_and_lockin_connect(self) -> None:
        cam = CameraService(None, "Virtual PCB Camera (Demo)", None)
        try:
            status = cam.start_virtual()
            self.assertTrue(status["nativeRunning"])
            self.assertTrue(status["simulated"])
            with cam.condition:
                ready = cam.condition.wait_for(lambda: cam.sequence > 0, timeout=3.0)
            self.assertTrue(ready)
            samples = cam.samples_after(0)
            self.assertGreater(len(samples), 0)
            seq, _, raw = samples[-1]
            self.assertGreater(seq, 0)
            self.assertEqual(raw.shape, (192, 256))

            with tempfile.TemporaryDirectory() as tmp:
                lockin = LockInService(cam, Path(tmp))
                try:
                    state = lockin.connect({"source": "virtual"})
                    self.assertTrue(state["simulated"])
                    self.assertEqual(state["source"], "virtual")
                finally:
                    lockin.close()
        finally:
            cam.stop()

    def test_post_run_report_finalization_never_fails_camera_stop_or_prematurely_completes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            camera = Mock(session=1, calibration_generation=1, reference=np.zeros((2, 2)), gain=None)
            camera.status.return_value = {"nativeRunning": True, "calibrating": False, "simulated": True}
            service = LockInService(camera, tmp)
            service.heartbeat()

            entered_finalize = threading.Event()
            release_finalize = threading.Event()

            def fake_cold(settings, session):
                service.cold_session = session
                service.cold = np.zeros((2, 2))
                service.cold_raw = np.zeros((2, 2))
                service.cold_noise = np.ones((2, 2))
                service.state["coldReady"] = True

            def fake_run(settings, session):
                service.directory = service.output_root / "lockin-20261202-093858-236144"
                (service.directory / "raw").mkdir(parents=True)
                service.state.update(samples=50, elapsed=2.0, cyclesDone=1.0, integrationStartedAt="t0")
                service.maps = {
                    name: np.ones((2, 2))
                    for name in ("cold", "amplitude", "phase", "snr", "noise", "drift", "inphase", "quadrature")
                }

            def slow_finalize(directory, mode=None):
                entered_finalize.set()
                release_finalize.wait(timeout=3.0)

            with patch.object(service, "_cold", side_effect=fake_cold), \
                    patch.object(service, "_run", side_effect=fake_run), \
                    patch.object(storage, "finalize_session", side_effect=slow_finalize):
                service.start_workflow({
                    "source": "virtual",
                    "voltage": 3.3,
                    "current": 0.02,
                    "frequency": 0.5,
                    "cycles": 2,
                    "cooldown": 0,
                    "postShutter": False,
                    "stopCamera": True,
                })
                self.assertTrue(entered_finalize.wait(timeout=3.0))

                # Excitation output and camera are already stopped before report generation runs,
                # while state remains in postcalibration ("Saving report") rather than prematurely complete.
                mid_status = service.status()
                self.assertEqual(mid_status["output"], "off")
                self.assertTrue(mid_status["cameraStopped"])
                self.assertEqual(mid_status["state"], "postcalibration")
                self.assertEqual(mid_status["stage"], "Saving report")
                camera.stop.assert_called_once()

                # /api/stop (stop_for_camera) must return immediately without blocking or raising.
                t0 = time.monotonic()
                service.stop_for_camera()
                self.assertLess(time.monotonic() - t0, 0.2)

                # Even cancel() when bench acquisition has already ended must not claim SMU output failure.
                with patch.object(service.worker, "join"):
                    cancelled_status = service.cancel()
                self.assertEqual(cancelled_status["output"], "off")

                release_finalize.set()
                service.worker.join(timeout=3.0)

            final_status = service.status()
            self.assertEqual(final_status["state"], "complete")
            self.assertFalse(service.active())
            saved_summary = json.loads((service.directory / "raw" / "summary.json").read_text(encoding="utf-8"))
            self.assertEqual(saved_summary["state"], "complete")
            self.assertTrue(saved_summary["cameraStopped"])

            # If a simulated worker genuinely hangs while acquiring, cancel() avoids physical SMU wording.
            hung_worker = Mock()
            hung_worker.is_alive.return_value = True
            service.worker = hung_worker
            service.acquiring = True
            service.state["simulated"] = True
            service.state["source"] = "virtual"
            with self.assertRaisesRegex(RuntimeError, "Simulated acquisition did not stop within 5 seconds"):
                service.cancel()
            service.worker = None
            service.acquiring = False


if __name__ == "__main__":
    unittest.main()
