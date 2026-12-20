import unittest
import json

import numpy as np

from calibration import gain_calibration, shutter_bad_pixels, shutter_drift, shutter_statistics, temperature_preview


class CalibrationTests(unittest.TestCase):
    def test_25_frame_reference_reduces_uncorrelated_noise_and_reports_hot_pixel(self):
        rng = np.random.default_rng(7)
        stack = 6000 + rng.normal(0, 4, (25, 20, 20))
        stack[:, 0, 0] = 16383
        result = shutter_statistics(stack)
        self.assertAlmostEqual(result["medianNoiseADC"], 4, delta=.3)
        self.assertAlmostEqual(result["referenceNoiseADC"], .8, delta=.06)
        self.assertEqual(result["badPixels"], 1)
        self.assertAlmostEqual(result["expectedNoiseRatioTo3Frames"], np.sqrt(3/25))
        json.dumps(result, allow_nan=False)

    def test_stuck_noisy_and_saturated_pixels_are_flagged_but_normal_ones_are_not(self):
        rng = np.random.default_rng(3)
        stack = 6000 + rng.normal(0, 2.2, (50, 20, 20))
        stack[:, 1, 1] = 5123
        stack[:, 2, 2] += rng.normal(0, 40, 50)
        stack[:, 3, 3] = 16383
        mask = shutter_bad_pixels(stack)
        self.assertEqual({tuple(p) for p in np.argwhere(mask)}, {(1, 1), (2, 2), (3, 3)})

    def test_gain_normalizes_pixel_response_without_offset_or_temperature_invention(self):
        response = np.linspace(.8, 1.2, 400).reshape(20, 20)
        low = dict(mean=np.ones((20, 20))*6000, noise=np.ones((20, 20)), temperature=20)
        high = dict(mean=6000+100*response, noise=np.ones((20, 20)), temperature=40)
        result = gain_calibration(low, high)
        np.testing.assert_allclose(result["gain"]*response, 1)
        self.assertEqual(result["validPercent"], 100)
        high["temperature"] = 21
        with self.assertRaisesRegex(ValueError, "5 C"):
            gain_calibration(low, high)
        high["temperature"] = 40
        high["mean"] = low["mean"]
        with self.assertRaisesRegex(ValueError, "too small"):
            gain_calibration(low, high)

    def test_gain_flags_unresponsive_pixels_and_refuses_a_nonuniform_reference(self):
        low = dict(mean=np.ones((20, 20))*6000, noise=np.ones((20, 20)), temperature=20)
        high = dict(mean=low["mean"]+100, noise=np.ones((20, 20)), temperature=40)
        high["mean"][0, 0] = 6000
        result = gain_calibration(low, high)
        self.assertFalse(result["valid"][0, 0])
        self.assertTrue(np.isfinite(result["gain"]).all())
        high["mean"][:5] = 6000
        with self.assertRaisesRegex(ValueError, "5%"):
            gain_calibration(low, high)

    def test_post_shutter_separates_common_temperature_shift_from_pattern_drift(self):
        before = np.ones((20, 20))*6000
        after = before+100
        unchanged = shutter_drift(before, after, .8, .8)
        self.assertFalse(unchanged["significant"])
        self.assertEqual(unchanged["commonOffsetADC"], 100)
        after[:, 10:] += 20
        changed = shutter_drift(before, after, .8, .8)
        self.assertTrue(changed["significant"])
        self.assertAlmostEqual(changed["patternRmsADC"], 10)
        self.assertIn("original fit unchanged", changed["recommendation"].lower())
        after[0, 0] = 65535
        valid = np.ones((20, 20), dtype=bool)
        valid[0, 0] = False
        masked = shutter_drift(before, after, .8, .8, valid)
        self.assertLess(masked["patternRmsADC"], 11)

    def test_temperature_missing_metadata_is_explicit(self):
        with self.assertRaisesRegex(RuntimeError, "metadata"):
            temperature_preview(bytes(256*192*2), np.zeros((192, 256)))


if __name__ == "__main__":
    unittest.main()
