import hashlib
import json
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import numpy as np

import example_data
import storage
from lockin import LockInService, MAP_NAMES, validate_settings

EXAMPLES = Path(__file__).resolve().parents[1] / "examples"


class ExampleDataTests(unittest.TestCase):
    def test_clean_bootstrap_loads_all_examples_and_preserves_packaged_files_on_save(self):
        hashes = {p: hashlib.sha256(p.read_bytes()).hexdigest()
                  for p in EXAMPLES.rglob("*") if p.is_file()}
        self.assertLessEqual(sum(p.stat().st_size for p in hashes), 10_000_000)
        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary) / "output"
            identifiers = example_data.install_examples(EXAMPLES, output)
            service = LockInService(Mock(session=0), output)
            self.assertEqual(len(identifiers), 3)
            self.assertEqual({e["id"] for e in service.measurements()}, set(identifiers))
            for directory in sorted(p for p in EXAMPLES.iterdir() if p.is_dir()):
                metadata, maps = example_data.read_example(directory)
                state = service.load_measurement(metadata["id"])
                self.assertTrue(state["saved"])
                self.assertIsNone(state["storage"]["frames"])
                for name in MAP_NAMES:
                    np.testing.assert_array_equal(service.maps[name], maps[name])
                with self.assertRaisesRegex(FileNotFoundError, "raw frames"):
                    storage.open_frames(output / metadata["id"])
            default = service.measurements()[0]
            self.assertTrue(default["default"])
            service.load_measurement(default["id"])
            service.save_measurement({"label": "Local view", "view": {"li-overlay-opacity": "45"}})
            example_data.install_examples(EXAMPLES, output)
            fresh = LockInService(Mock(session=0), output)
            state = fresh.load_measurement(default["id"])
            self.assertEqual(state["evaluation"]["label"], "Local view")
            self.assertEqual(state["evaluation"]["view"]["li-overlay-opacity"], "45")
            service.camera.start.assert_not_called()
        for path, digest in hashes.items():
            self.assertEqual(hashlib.sha256(path.read_bytes()).hexdigest(), digest)

    def test_bad_checksum_and_oversized_catalog_fail_before_creating_local_output(self):
        with tempfile.TemporaryDirectory() as temporary:
            catalog = Path(temporary) / "examples"
            shutil.copytree(EXAMPLES, catalog)
            output = Path(temporary) / "output"
            with patch.object(example_data, "MAX_EXAMPLE_BYTES", 1):
                with self.assertRaisesRegex(ValueError, "budget"):
                    example_data.install_examples(catalog, output)
            self.assertFalse(output.exists())
            image = next(catalog.glob("*/maps.f32.gz"))
            image.write_bytes(image.read_bytes() + b"modified")
            with self.assertRaisesRegex(ValueError, "checksum"):
                example_data.install_examples(catalog, output)
            self.assertFalse(output.exists())

    def test_truncated_or_nonfinite_maps_are_rejected(self):
        with tempfile.TemporaryDirectory() as temporary:
            source = next(p for p in EXAMPLES.iterdir() if p.is_dir())
            destination = Path(temporary) / "example"
            shutil.copytree(source, destination)
            metadata = json.loads((destination / "example.json").read_text())
            for stack, message in (
                (np.zeros((2, 192, 256), dtype=np.float32), "frame stack"),
                (np.full((len(MAP_NAMES), 192, 256), np.inf, dtype=np.float32), "map values"),
            ):
                with self.subTest(message=message):
                    encoded = storage.encode_f32_gz(stack)
                    (destination / "maps.f32.gz").write_bytes(encoded)
                    metadata["sha256"] = hashlib.sha256(encoded).hexdigest()
                    (destination / "example.json").write_text(json.dumps(metadata))
                    with self.assertRaisesRegex(ValueError, message):
                        example_data.read_example(destination)

    def test_export_uses_only_result_maps_and_allowlisted_metadata(self):
        with tempfile.TemporaryDirectory() as temporary:
            session = Path(temporary) / "lockin-20261020-120000-000001"
            session.mkdir()
            image = np.arange(192 * 256, dtype=np.float64).reshape(192, 256) / 7
            maps = {name: image.copy() for name in MAP_NAMES}
            maps["phase"][0, 0] = np.nan
            np.savez_compressed(session / "maps.npz", **maps)
            summary = dict(state="complete", elapsed=100, samples=100,
                           rawShape=[100, 192, 256], rawDtype="<u2",
                           settings=validate_settings({}), operator="PRIVATE_OPERATOR",
                           port="PRIVATE_PORT", trace=["PRIVATE_TRACE"])
            (session / "summary.json").write_text(json.dumps(summary))
            destination = Path(temporary) / "export"
            example_data.export_example(session, destination, "Result only")
            self.assertEqual({p.name for p in destination.iterdir()}, {"example.json", "maps.f32.gz"})
            self.assertNotIn("PRIVATE", (destination / "example.json").read_text())
            _, decoded = example_data.read_example(destination)
            for name in MAP_NAMES:
                np.testing.assert_array_equal(decoded[name], maps[name].astype(np.float32))
