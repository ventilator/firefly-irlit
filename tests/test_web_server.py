import unittest
import http.client
import threading
from http.server import ThreadingHTTPServer
from unittest.mock import Mock, patch

import cv2
import numpy as np

from web_server import CameraService, FRAME_BYTES, HEIGHT, WIDTH, Handler, correct_frame, unpack_frame


class FrameTests(unittest.TestCase):
    def test_unpack_little_endian_and_strip_metadata(self):
        frame = np.full((196, WIDTH), 0x1234, dtype="<u2")
        frame[HEIGHT:] = 0xFFFF
        decoded = unpack_frame(frame.tobytes())
        self.assertEqual(decoded.shape, (HEIGHT, WIDTH))
        self.assertTrue(np.all(decoded == 0x1234))

    def test_reject_truncated_or_rgb_frame(self):
        for size in (0, FRAME_BYTES - 1, 256 * 196 * 3):
            with self.subTest(size=size), self.assertRaises(ValueError):
                unpack_frame(bytes(size))

    def test_flat_field_removes_fixed_pattern_preserves_signal_and_clips(self):
        reference = np.array([[100, 200], [300, 400]], dtype=np.float32)
        frame = np.array([[100, 200], [350, 65535]], dtype=np.uint16)
        corrected = correct_frame(frame, reference)
        np.testing.assert_array_equal(corrected, [[250, 250], [300, 65385]])
        self.assertEqual(corrected.dtype, np.dtype("<u2"))
        np.testing.assert_array_equal(
            correct_frame(np.array([[0, 65535]], dtype=np.uint16),
                          np.array([[65535, 0]], dtype=np.float32)),
            [[0, 65535]],
        )


class PersistentConnectionTests(unittest.TestCase):
    def test_frames_and_post_body_reuse_one_socket(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        server.camera = Mock()
        server.camera.frame.return_value = (bytes(WIDTH * HEIGHT * 2), 1, 1.0)
        server.camera.stop.return_value = None
        server.camera.status.return_value = {"nativeRunning": False}
        server.lockin = Mock()
        server.lockin.active.return_value = False
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        connection = http.client.HTTPConnection(*server.server_address, timeout=3)
        try:
            connection.connect()
            original_socket = connection.sock
            for _ in range(30):
                connection.request("GET", "/api/frame?after=0")
                response = connection.getresponse()
                self.assertEqual(response.status, 200)
                self.assertFalse(response.will_close)
                self.assertEqual(len(response.read()), WIDTH * HEIGHT * 2)
                self.assertIs(connection.sock, original_socket)
            connection.request("POST", "/api/stop", body="beacon body")
            response = connection.getresponse()
            self.assertEqual(response.status, 200)
            response.read()
            connection.request("GET", "/api/status")
            response = connection.getresponse()
            self.assertEqual(response.status, 200)
            response.read()
            self.assertIs(connection.sock, original_socket)
        finally:
            connection.close()
            server.shutdown()
            server.server_close()
            thread.join()


class CameraControlTests(unittest.TestCase):
    @patch("web_server.subprocess.run")
    @patch("web_server.cv2.VideoCapture")
    def test_missing_index_recovers_only_for_one_unambiguous_named_camera(self, capture, run):
        missing, camera = Mock(), Mock()
        missing.isOpened.return_value = False
        camera.isOpened.return_value = True
        camera.get.side_effect = [256, 196]
        camera.set.return_value = True
        capture.side_effect = [missing, camera]
        run.return_value.stderr = b'[dshow] "T2S+_A2" (video)\n'
        service = CameraService(1, "T2S+_A2", "ffmpeg")
        service._prepare()
        self.assertEqual(service.device_index, 0)
        self.assertEqual(capture.call_args.args, (0, cv2.CAP_DSHOW))
        missing.release.assert_called_once()
        camera.release.assert_called_once()
        self.assertEqual(camera.set.call_count, 2)
        for devices in (b'"other" (video)\n', b'"T2S+_A2" (video)\n"other" (video)\n'):
            capture.side_effect = None
            capture.return_value = missing
            capture.reset_mock()
            run.return_value.stderr = devices
            service = CameraService(1, "T2S+_A2", "ffmpeg")
            with self.assertRaisesRegex(RuntimeError, "Cannot open camera"):
                service._prepare()
            self.assertEqual(capture.call_count, 1)
            missing.set.assert_not_called()

    @patch("web_server.cv2.VideoCapture")
    def test_wrong_device_is_released_without_vendor_commands(self, capture):
        cap = capture.return_value
        cap.isOpened.return_value = True
        cap.get.side_effect = [640, 480]
        service = CameraService(0, "T2S+_A2", None)
        with self.assertRaisesRegex(RuntimeError, "not a 256x196 T2S"):
            service._prepare()
        cap.set.assert_not_called()
        cap.release.assert_called_once()

    @patch("web_server.cv2.VideoCapture")
    def test_rejected_vendor_command_is_reported_and_device_released(self, capture):
        cap = capture.return_value
        cap.isOpened.return_value = True
        cap.get.side_effect = [256, 196]
        cap.set.return_value = False
        with self.assertRaisesRegex(RuntimeError, "raw-mode command"):
            CameraService(1, "T2S+_A2", None)._prepare()
        cap.set.assert_called_once_with(cv2.CAP_PROP_ZOOM, 0x8004)
        cap.release.assert_called_once()

    def test_native_mode_without_ffmpeg_has_an_actionable_error(self):
        service = CameraService(1, "T2S+_A2", None)
        service._prepare = Mock()
        with self.assertRaisesRegex(RuntimeError, "FFmpeg is required"):
            service.start()
        service._prepare.assert_not_called()


if __name__ == "__main__":
    unittest.main()
