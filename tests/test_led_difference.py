import importlib.util
from pathlib import Path
import unittest

import numpy as np


spec = importlib.util.spec_from_file_location("led_difference", Path(__file__).with_name("led-difference.py"))
analysis = importlib.util.module_from_spec(spec)
spec.loader.exec_module(analysis)


class LedDifferenceTests(unittest.TestCase):
    def test_recover_harmonic_despite_offset_and_drift(self):
        t = np.arange(7500) / 25
        theta = 2*np.pi*.5*t
        trace = 17+3*t/t[-1]+2*np.sin(theta)-np.cos(theta)
        result, detrended = analysis.fit_trace(t, trace)
        self.assertAlmostEqual(result["amplitudeADC"], np.sqrt(5), places=10)
        self.assertAlmostEqual(result["phaseDegrees"], np.degrees(np.arctan2(1, 2)), places=10)
        np.testing.assert_allclose(detrended, 2*np.sin(theta)-np.cos(theta), atol=1e-10)

    def test_background_subtraction_preserves_only_local_response(self):
        t = np.arange(7500) / 25
        common = 40+t/10+np.sin(2*np.pi*.5*t)
        local = .08*np.sin(2*np.pi*.5*t-.7)
        result, _ = analysis.fit_trace(t, (common+local)-common)
        self.assertAlmostEqual(result["amplitudeADC"], .08, places=10)
        self.assertAlmostEqual(result["phaseDegrees"], np.degrees(.7), places=10)


if __name__ == "__main__":
    unittest.main()
