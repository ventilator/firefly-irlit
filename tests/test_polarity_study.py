import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location("polarity_study", Path(__file__).with_name("polarity-study.py"))
study = importlib.util.module_from_spec(spec)
spec.loader.exec_module(study)


class PolarityStudyTests(unittest.TestCase):
    def test_replacement_pair_never_starts_10ma_trials(self):
        calls = []

        def api(path, data=None):
            if path == "lockin/workflow":
                calls.append(data)
            return dict(state="idle", identity="KEITHLEY,MODEL 2401,0000001,A01", output="off")

        def off(record, failed):
            self.assertFalse(failed)
            record["outputOffConfirmed"] = True

        with tempfile.TemporaryDirectory() as temporary, \
                patch.object(study.base, "api", side_effect=api), \
                patch.object(study, "wait_run", return_value=dict(runDirectory="mock-run")), \
                patch.object(study.base, "confirm_off", side_effect=off), \
                patch.object(study.shutil, "disk_usage", return_value=type("Disk", (), {"free": 10*1024**3})()):
            study.run(Path(temporary), study.CONDITIONS[2:], "Replacement LED and PCB package")
            record = json.loads((Path(temporary) / "study.json").read_text())
        self.assertEqual([(s["voltage"], s["current"]) for s in calls], [(4.2, .02), (-4.2, .02)])
        self.assertTrue(all(s["cycles"]/s["frequency"] == 300 for s in calls))
        self.assertTrue(all(s["sample"] == "Replacement LED and PCB package" for s in calls))
        self.assertEqual(record["sample"], "Replacement LED and PCB package")
        self.assertTrue(record["outputOffConfirmed"])


if __name__ == "__main__":
    unittest.main()
