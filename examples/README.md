# Portable Overlay Examples

These directories contain derived measurement results, not raw frame recordings.
Each example directory contains only `maps.f32.gz` and `example.json`, indexed by `examples/index.json` for static browser hosts.
The combined size of all three example directories must stay at or below 10,000,000 bytes.

| Example | Description |
| --- | --- |
| `yellow-led-3v` | Default selectable example: Yellow LED + 100 Ohm series resistor at 3.0 V (15.4 mW ON, 0.2 Hz, 50 s). |
| `yellow-led-2v` | Yellow LED + 100 Ohm series resistor at 2.0 V (3.34 mW ON, 0.2 Hz, 50 s). |
| `synthetic-pcb` | Synthetic two-hotspot PCB benchmark (3.3 V / 10 mA, 0.5 Hz, 40 s). |

Each `example.json` file stores source session ID, acquisition settings, units, band order, dimensions, sample count, display settings, and the `maps.f32.gz` SHA-256 checksum.
Each `example.json` file omits operator names, serial ports, absolute paths, logs, raw sensor words, frame metadata, and electrical time-series traces.
The sample count records the original acquisition length; raw frames are not included.

## `maps.f32.gz` (`FFM1`) Format

- Schema: `firefly-overlay-example/2`
- Container: Deterministic gzip stream containing a 16-byte little-endian header (`<4sIII`: `magic=b"FFM1"`, `uint32 channels`, `uint32 height`, `uint32 width`) followed by contiguous little-endian IEEE-754 `float32` (`<f4`) values.
- Axes: `CYX` (9 planes by 192 rows by 256 columns)

Channels in order:

1. `cold`: Shutter-corrected background (ADC).
2. `delta`: Last corrected scene minus cold background (ADC).
3. `amplitude`: Peak fundamental amplitude (ADC).
4. `phase`: Phase in degrees (`NaN` indicates an invalid pixel).
5. `inphase`: Fitted sine coefficient (ADC).
6. `quadrature`: Negative fitted cosine coefficient (ADC).
7. `noise`: Residual standard deviation (ADC).
8. `snr`: Amplitude divided by propagated fit uncertainty (dimensionless).
9. `drift`: Linear drift coefficient (ADC/s).

These nine bands are result channels, not time frames.
This nine-band order differs from the eight-band Daily `maps.f32.gz` export in `storage.py` (which omits `delta`).
Always read the band order from `example.json`.

```python
import json
from pathlib import Path
import storage

metadata = json.loads(Path(r"examples\yellow-led-3v\example.json").read_text(encoding="utf-8"))
stack = storage.decode_f32_gz(Path(r"examples\yellow-led-3v\maps.f32.gz").read_bytes())
maps = dict(zip(metadata["bands"], stack))
```

In browser-only mode, `web/lockin-transport.js` fetches `examples/index.json` and decodes `maps.f32.gz` directly in the browser with `DecompressionStream("gzip")` (`web/f32-maps.js`).
When the Python backend is active, it validates the schema, checksum, dimensions, and numeric values, and creates a local evaluation copy in the ignored `output/` directory without modifying bundled example files.
ZIP exports of these copies include the original files under `raw\example.f32.gz` and `raw\example.json`.

## Export a New Example

Use `example_data.py` to export result maps from a local session.
Do not copy a full session directory into `examples/`.

```powershell
.\.venv\Scripts\python.exe example_data.py <local-session> <new-example-directory> --label "Reviewed example"
```

Add `--default` to mark the initial default example.
Verify data rights before you add or publish a new example.
The GPL license of this software does not grant rights to third-party sample data.
