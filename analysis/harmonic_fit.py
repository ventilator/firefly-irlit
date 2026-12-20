"""Online 4-term harmonic + linear drift least-squares lock-in estimator."""

import math
import numpy as np

MAP_NAMES = ("cold", "delta", "amplitude", "phase", "inphase", "quadrature", "noise", "snr", "drift")


class HarmonicFit:
    """Least squares: DC + linear drift + a*sin(wt) + b*cos(wt), at actual times."""

    def __init__(self, shape, frequency, duration):
        self.frequency = frequency
        self.duration = duration
        self.gram = np.zeros((4, 4))
        self.xy = np.zeros((4, *shape))
        self.yy = np.zeros(shape)
        self.count = 0
        self.last_uncertainty = None

    def add(self, t, image):
        if t > 2 * self.duration:
            scale = self.duration / t
            self.gram[1, :] *= scale
            self.gram[:, 1] *= scale
            self.xy[1] *= scale
            self.duration = t
        image64 = np.asarray(image, dtype=np.float64)
        theta = 2 * math.pi * self.frequency * t
        row = np.array([1, t / self.duration, math.sin(theta), math.cos(theta)])
        self.gram += np.outer(row, row)
        self.xy += row[:, None, None] * image64
        self.yy += image64 * image64
        self.count += 1

    def maps(self):
        if self.count <= 8 or np.linalg.cond(self.gram) > 1e8:
            raise RuntimeError("Insufficient phase coverage for a stable harmonic fit.")
        inverse = np.linalg.inv(self.gram)
        coefficients = np.einsum("ij,jhw->ihw", inverse, self.xy)
        a, b = coefficients[2], coefficients[3]
        amplitude = np.hypot(a, b)
        residual = np.maximum(self.yy - np.sum(coefficients * self.xy, axis=0), 0)
        variance = residual / (self.count - 4)
        amplitude_variance = (
            a * a * inverse[2, 2] + b * b * inverse[3, 3] + 2 * a * b * inverse[2, 3]
        ) * variance / np.maximum(amplitude * amplitude, 1e-20)
        uncertainty = np.sqrt(np.maximum(amplitude_variance, 0))
        self.last_uncertainty = uncertainty
        snr = amplitude / np.maximum(uncertainty, 1e-10)
        phase = np.degrees(np.arctan2(-b, a))
        phase[snr < 3] = np.nan
        return dict(amplitude=amplitude, phase=phase, inphase=a, quadrature=-b,
                    noise=np.sqrt(variance), snr=snr, drift=coefficients[1] / self.duration)
