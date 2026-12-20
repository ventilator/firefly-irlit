"""Connected-component hotspot extraction on SNR and amplitude maps."""

import cv2
import numpy as np


def find_hotspots(maps):
    amplitude = maps["amplitude"]
    smooth = cv2.GaussianBlur(amplitude, (3, 3), 0)
    median = np.median(smooth)
    threshold = max(float(median + 6 * np.median(np.abs(smooth - median))),
                    float(np.max(smooth) * .2))
    mask = ((smooth > threshold) & (maps["snr"] >= 5)).astype(np.uint8)
    count, labels, stats, _ = cv2.connectedComponentsWithStats(mask)
    regions = []
    for label in range(1, count):
        x, y, w, h, area = map(int, stats[label])
        if area < 4:
            continue
        selected = labels == label
        a = float(np.mean(maps["inphase"][selected]))
        q = float(np.mean(maps["quadrature"][selected]))
        x0, y0 = max(0, x - 4), max(0, y - 4)
        regions.append(dict(x=x0, y=y0, w=min(amplitude.shape[1], x + w + 4) - x0,
                            h=min(amplitude.shape[0], y + h + 4) - y0, pixels=area,
                            amplitude=float(np.hypot(a, q)), phase=float(np.degrees(np.arctan2(q, a))),
                            peak=float(np.max(amplitude[selected])),
                            snr=float(np.median(maps["snr"][selected]))))
    return sorted(regions, key=lambda item: item["amplitude"], reverse=True)[:5]
