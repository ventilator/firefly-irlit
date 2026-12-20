import http.client
import json
import struct
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest import mock

import camera_backends
import lockin
import web_server


class V4L2CameraBackendTests(unittest.TestCase):
    def test_v4l2_sysfs_device_resolution_prefers_thermal_camera(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            sysfs = root / "sysfs"
            dev_dir = root / "dev"
            sysfs.mkdir()
            dev_dir.mkdir()
            for idx, name in [(0, "Integrated_Webcam_HD"), (2, "T2S+ Thermal Camera")]:
                entry = sysfs / f"video{idx}"
                entry.mkdir()
                (entry / "name").write_text(name + "\n", encoding="utf-8")
                (dev_dir / f"video{idx}").write_bytes(b"")

            backend = camera_backends.V4L2CameraBackend(sysfs_root=sysfs, dev_root=dev_dir)
            resolved_idx, resolved_node = backend._resolve_device_node(99, "T2S+")
            self.assertEqual(resolved_idx, 2)
            self.assertEqual(Path(resolved_node), dev_dir / "video2")

    def test_v4l2_set_zoom_packs_vidioc_s_ctrl_0x8004(self):
        backend = camera_backends.V4L2CameraBackend()
        calls = []

        def fake_ioctl(fd, req, buf, mutate=False):
            calls.append((fd, req, bytes(buf), mutate))
            return 0

        fake_fcntl = mock.MagicMock()
        fake_fcntl.ioctl.side_effect = fake_ioctl

        with (
            mock.patch.dict("sys.modules", {"fcntl": fake_fcntl}),
            mock.patch("shutil.which", return_value=None),
            mock.patch("os.open", return_value=42),
            mock.patch("os.close"),
        ):
            ok = backend.set_v4l2_zoom("/dev/video2", 0x8004)

        self.assertTrue(ok)
        self.assertEqual(len(calls), 1)
        _, req, payload, mutate = calls[0]
        self.assertTrue(mutate)
        self.assertEqual(req, camera_backends.VIDIOC_S_CTRL)
        ctrl_id, ctrl_val = struct.unpack("Ii", payload)
        self.assertEqual(ctrl_id, camera_backends.V4L2_CID_ZOOM_ABSOLUTE)
        self.assertEqual(ctrl_val, 0x8004)


class LockInFacadeAndSseTests(unittest.TestCase):
    def test_lockin_facade_preserves_backward_compatible_reexports(self):
        for symbol in (
            "HarmonicFit",
            "LockInService",
            "Keithley2401",
            "KeysightSupply",
            "E3640ASupply",
            "RidenSupply",
            "Dps150Supply",
            "PicoSwitch",
            "SOURCES",
            "find_hotspots",
            "timing_quality",
        ):
            self.assertTrue(hasattr(lockin, symbol), f"Missing lockin.{symbol}")

    def test_sse_lockin_events_endpoint_streams_initial_and_updated_state(self):
        with tempfile.TemporaryDirectory() as tmp:
            server = ThreadingHTTPServer(("127.0.0.1", 0), web_server.Handler)
            fake_cam = mock.MagicMock()
            fake_cam.session = 1
            server.camera = fake_cam
            server.lockin = lockin.LockInService(fake_cam, Path(tmp))
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                port = server.server_address[1]
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                conn.request("GET", "/api/lockin/events")
                resp = conn.getresponse()
                self.assertEqual(resp.status, 200)
                self.assertIn("text/event-stream", resp.getheader("Content-Type", ""))

                # Read first SSE frame
                first_line = resp.fp.readline().decode("utf-8")
                while first_line and not first_line.startswith("data: "):
                    first_line = resp.fp.readline().decode("utf-8")
                payload = json.loads(first_line[len("data: "):])
                self.assertIn("state", payload)

                # Trigger a state notification on server.lockin and verify next SSE event arrives immediately
                def notify_soon():
                    server.lockin.state["revision"] += 1
                    server.lockin._notify_state()

                threading.Timer(0.05, notify_soon).start()
                next_line = resp.fp.readline().decode("utf-8")
                while next_line and not next_line.startswith("data: "):
                    next_line = resp.fp.readline().decode("utf-8")
                payload2 = json.loads(next_line[len("data: "):])
                self.assertEqual(payload2["revision"], payload["revision"] + 1)
                conn.close()
            finally:
                server.shutdown()
                server.server_close()


if __name__ == "__main__":
    unittest.main()
