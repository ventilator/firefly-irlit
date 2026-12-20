import json
import tempfile
import unittest
from pathlib import Path

import numpy as np

import convert_sessions
import migrate_sessions
import storage
from lockin import validate_settings


def make_session(directory, frames=None):
    rng = np.random.default_rng(1)
    maps = {name: rng.random((192, 256)) for name in ("cold", "delta", "amplitude", "phase", "inphase",
                                                      "quadrature", "noise", "snr", "drift")}
    maps["snr"] *= 6
    np.savez_compressed(directory / "maps.npz", **maps)
    summary = dict(state="complete", samples=10, elapsed=10, cyclesDone=1, gaps=0, rawShape=[10, 192, 256],
                   rawDtype="<u2", settings=dict(frequency=.1, current=.01, voltage=1, sample="Test ball"),
                   peakAmplitude=1.5, peakXY=[3, 4], peakPhase=20.0, hotspots=[])
    (directory / "summary.json").write_text(json.dumps(summary), encoding="utf-8")
    (directory / "edges.json").write_text(json.dumps([dict(on=True, power=.001, current=.001, voltage=1, jitter=.01)]))
    (directory / "samples.csv").write_text("sequence,seconds,mean_delta_adc,center_delta_adc\n" +
                                           "".join(f"{i},{i * .04},0,0\n" for i in range(10)))
    if frames is not None:
        frames.astype("<u2").tofile(directory / "frames.u16")


class StorageTests(unittest.TestCase):
    def test_save_mode_is_validated_and_defaults_to_daily(self):
        self.assertEqual(validate_settings({})["saveMode"], "daily")
        self.assertEqual(validate_settings({"saveMode": "debug"})["saveMode"], "debug")
        with self.assertRaises(ValueError):
            validate_settings({"saveMode": "everything"})

    def test_frame_store_round_trip_is_lossless_and_appendable(self):
        frames = np.random.default_rng(2).integers(0, 65535, (150, 192, 256), dtype=np.uint16)
        with tempfile.TemporaryDirectory() as tmp:
            store = storage.FrameStore(Path(tmp), (192, 256))
            for i, image in enumerate(frames):
                store.append(image, bytes(4 * 256 * 2), i, i * .04)
            store.close()
            np.testing.assert_array_equal(storage.open_frames(tmp)[:], frames)

    def test_finalize_writes_daily_products_manifest_and_crate(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            make_session(directory)
            storage.finalize_session(directory, "daily", pdf=False)
            for name in ("maps.f32.gz", "bands.json", "overlay.webp", "report.html", "report.md",
                         "report.json", "ro-crate-metadata.json", "manifest.sha256"):
                self.assertTrue((directory / name if name in storage.PORTABLE_FILES else storage.data_dir(directory) / name).is_file(), name)
            import cv2
            with np.load(storage.data_dir(directory) / "maps.npz") as stored:
                expected = stored["amplitude"].astype(np.float32)
            np.testing.assert_array_equal(storage.decode_f32_gz((directory / "maps.f32.gz").read_bytes())[1], expected)
            decoded_overlay = cv2.imdecode(np.frombuffer((directory / "overlay.webp").read_bytes(), dtype=np.uint8), cv2.IMREAD_COLOR)
            self.assertIsNotNone(decoded_overlay)
            crate = json.loads((storage.data_dir(directory) / "ro-crate-metadata.json").read_text())
            from app_metadata import NAME, VERSION
            software = next(e for e in crate["@graph"] if e["@id"] == "#software")
            self.assertEqual((software["name"], software["softwareVersion"]), (NAME, VERSION))
            report = json.loads((storage.data_dir(directory) / "report.json").read_text())
            self.assertEqual((report["software"]["name"], report["software"]["version"]), (NAME, VERSION))
            self.assertIn(f"{NAME} {VERSION}", (directory / "report.html").read_text())
            self.assertIn(f"{NAME} {VERSION}", (directory / "report.md").read_text())
            self.assertIn("File", [t for e in crate["@graph"] for t in [e["@type"]] if isinstance(t, str)])
            self.assertIn("Test ball", (directory / "report.md").read_text())
            self.assertEqual(storage.verify_manifest(directory), [])
            (directory / "overlay.webp").write_bytes(b"changed")
            self.assertEqual(storage.verify_manifest(directory), ["changed overlay.webp"])

    def test_converter_verifies_legacy_frames_and_keeps_original_until_requested(self):
        frames = np.random.default_rng(3).integers(0, 4000, (10, 192, 256), dtype=np.uint16)
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp) / "lockin-20260101-000000-000000"
            directory.mkdir()
            make_session(directory, frames)
            convert_sessions.convert(directory, "debug", False, False)
            self.assertTrue((storage.data_dir(directory) / "frames.u16").exists())
            np.testing.assert_array_equal(storage.open_frames(directory)[:], frames)
            self.assertEqual(storage.verify_manifest(directory), [])
            convert_sessions.convert(directory, "debug", True, False)
            self.assertFalse((storage.data_dir(directory) / "frames.u16").exists())
            np.testing.assert_array_equal(storage.open_frames(directory)[:], frames)
            self.assertEqual(storage.verify_manifest(directory), [])

    def test_report_images_lead_and_source_settings_are_readable_without_rounding_data(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            make_session(directory)
            summary_path = directory / "summary.json"
            summary = json.loads(summary_path.read_text())
            summary["settings"].update(voltage=1.4290000000000003, current=.030000000000000002)
            summary_path.write_text(json.dumps(summary))
            storage.finalize_session(directory, "daily", pdf=False)
            document = (directory / "report.html").read_text(encoding="utf-8")
            self.assertLess(document.index("<h2>Images"), document.index("<h2>Results"))
            self.assertEqual(document.count("<figure>"), 4)
            self.assertIn("break-before:page", document)
            self.assertIn("1.429 V set, 30 mA compliance", document)
            self.assertEqual(json.loads((directory / "raw" / "summary.json").read_text())["settings"],
                             summary["settings"])
            self.assertEqual({p.name for p in directory.iterdir()},
                             storage.PORTABLE_FILES - {"report.pdf", "phase-cycle.mp4", "phase-cycle.json", "onset-report.html"} | {"raw"})

    def test_migration_is_repeatable_and_preserves_maps(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp) / "lockin-20260101-000000-000000"
            directory.mkdir()
            make_session(directory)
            storage.finalize_session(directory, "daily", pdf=False)
            original = (directory / "maps.f32.gz").read_bytes()
            for _ in range(2):
                directory.with_suffix(".zip").write_bytes(b"outdated export")
                migrate_sessions.migrate(directory, pdf=False)
                self.assertFalse(directory.with_suffix(".zip").exists())
                self.assertEqual(storage.verify_manifest(directory), [])
                self.assertEqual((directory / "maps.f32.gz").read_bytes(), original)
            crate = json.loads((directory / "raw" / "ro-crate-metadata.json").read_text())
            self.assertEqual(crate["@context"][1], {"@base": "../"})
            root = next(e for e in crate["@graph"] if e["@id"] == "./")
            self.assertIn({"@id": "maps.f32.gz"}, root["hasPart"])

    def test_migration_collision_leaves_original_files_untouched(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            (directory / "raw").mkdir()
            for parent in (directory, directory / "raw"):
                (parent / "summary.json").write_text(parent.name)
            with self.assertRaises(FileExistsError):
                storage.organize_session(directory)
            self.assertEqual((directory / "summary.json").read_text(), directory.name)

    def test_partial_run_is_archived_without_changing_its_completion_state(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            frames = np.zeros((10, 192, 256), dtype="<u2")
            make_session(directory, frames)
            summary = json.loads((directory / "summary.json").read_text())
            summary["state"] = "cancelled"
            (directory / "summary.json").write_text(json.dumps(summary))
            result = migrate_sessions.migrate(directory, remove_legacy=True, pdf=False)
            self.assertIsNone(result["retained"])
            self.assertEqual(result["removed"][0]["file"], "frames.u16")
            self.assertEqual(json.loads((directory / "raw" / "summary.json").read_text())["state"], "cancelled")
            np.testing.assert_array_equal(storage.open_frames(directory)[:], frames)
            self.assertFalse((directory / "report.html").exists())
            self.assertEqual(storage.verify_manifest(directory), [])

    def test_cleanup_verifies_metadata_and_refuses_mismatched_duplicates(self):
        import zarr
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            frames = np.zeros((10, 192, 256), dtype="<u2")
            make_session(directory, frames)
            metadata = np.ones((10, 4, 256), dtype="<u2")
            metadata.tofile(directory / "metadata.u16")
            convert_sessions.convert(directory, "debug", False, False)
            internal = storage.data_dir(directory)
            group = zarr.open_group(str(internal / "frames.zarr"), mode="a")
            group["metadata"][0, 0, 0] = 2
            with self.assertRaisesRegex(ValueError, "metadata.u16 retained"):
                convert_sessions.remove_verified_legacy(directory)
            self.assertTrue((internal / "frames.u16").exists())
            self.assertTrue((internal / "metadata.u16").exists())
            group["metadata"][0, 0, 0] = 1
            removed = convert_sessions.remove_verified_legacy(directory)
            self.assertEqual({item["file"] for item in removed}, {"frames.u16", "metadata.u16"})
            self.assertFalse((internal / "metadata.u16").exists())

    def test_cleanup_refuses_frame_mismatch_and_missing_replacement(self):
        import zarr
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            frames = np.zeros((10, 192, 256), dtype="<u2")
            make_session(directory, frames)
            with self.assertRaisesRegex(ValueError, "no Zarr replacement"):
                convert_sessions.remove_verified_legacy(directory)
            convert_sessions.convert(directory, "debug", False, False)
            internal = storage.data_dir(directory)
            group = zarr.open_group(str(internal / "frames.zarr"), mode="a")
            group["frames"][0, 0, 0] = 1
            with self.assertRaisesRegex(ValueError, "frames.u16 retained"):
                convert_sessions.remove_verified_legacy(directory)
            self.assertTrue((internal / "frames.u16").is_file())


if __name__ == "__main__":
    unittest.main()
