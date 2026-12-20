"""Excitation edge timing and phase-bound diagnostics."""


def timing_quality(frequency, edges):
    bracket = max(item["bracket"] for item in edges)
    origin = edges[0]["bracket"]
    jitter = max(abs(item["jitter"]) for item in edges)
    serial_degrees = 360 * frequency * (bracket + origin) / 2
    return dict(
        maxReadbackBracketSeconds=bracket,
        serialRelativePhaseBoundDegrees=serial_degrees,
        maxScheduleErrorDegrees=360 * frequency * jitter,
        nominalFramesPerCycle=25 / frequency,
        absolutePhaseValidated=False,
        assessment=(
            "Exploratory phase: serial timing or sampling exceeds 5-degree / 10-frame guideline."
            if serial_degrees + 360 * frequency * jitter > 5 or 25 / frequency < 10 else
            "Serial timing meets 5-degree guideline; absolute phase still unvalidated."
        ),
        limitation=(
            "Bracket bounds command acknowledgement, not analog settling. "
            "Camera exposure/transport delay is unmeasured; no hardware synchronization."
        ),
    )
