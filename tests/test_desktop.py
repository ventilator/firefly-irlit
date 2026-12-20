import json
import logging
from pathlib import Path
import queue
import socket
import tempfile
import time
import tkinter as tk
import unittest
from unittest.mock import Mock, patch
from urllib.error import HTTPError
from urllib.request import Request

import desktop
import diagnostics


class ControllerTests(unittest.TestCase):
    def test_status_poll_does_not_flash_busy_text_or_disable_buttons(self):
        window = desktop.Desktop.__new__(desktop.Desktop)
        window.busy = False
        window.events = queue.Queue()
        window.status_text = Mock()
        window.buttons = [Mock(), Mock()]
        with patch.object(desktop.threading, "Thread") as thread:
            window.run("Status", Mock(), background=True)
        self.assertTrue(window.busy)
        window.status_text.set.assert_not_called()
        for button in window.buttons:
            button.configure.assert_not_called()
        thread.return_value.start.assert_called_once()

    def test_frozen_backend_never_automatically_launches_browser_by_default(self):
        root = tk.Tk()
        root.withdraw()
        def cleanup():
            for callback in root.tk.call("after", "info"):
                root.after_cancel(callback)
            root.destroy()
        self.addCleanup(cleanup)
        controller = Mock(url=desktop.URL)
        with patch.object(desktop, "FROZEN", True), patch.object(desktop.Desktop, "run"), \
                patch.object(desktop.webbrowser, "open") as browser:
            window = desktop.Desktop(root, controller)
            self.assertFalse(window.auto_browser.get())
            window.start()
            browser.assert_not_called()

    def test_controller_rejects_mismatched_release(self):
        controller = desktop.BackendController()
        self.addCleanup(controller.job.close)
        controller.process = Mock()
        controller.process.poll.return_value = None
        with patch.object(controller, "request", return_value={
                "controllerInstance": controller.instance,
                "application": {"name": "Firefly", "version": "old"}}):
            with self.assertRaisesRegex(RuntimeError, "version mismatch"):
                controller.status()

    def test_edge_launch_uses_explicit_executable_and_owned_backend_url(self):
        window = desktop.Desktop.__new__(desktop.Desktop)
        window.controller = Mock(url="http://127.0.0.1:9876")
        executable = r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
        with patch.object(desktop, "edge_executable", return_value=executable), \
                patch.object(desktop.subprocess, "Popen") as spawn:
            window.open_edge()
            window.controller.status.assert_called_once()
            self.assertEqual(spawn.call_args.args[0], [executable, "--new-window", window.controller.url])
            self.assertNotIn("shell", spawn.call_args.kwargs)
            spawn.reset_mock()
            window.controller.status.side_effect = RuntimeError("Backend is stopped.")
            with self.assertRaisesRegex(RuntimeError, "stopped"):
                window.open_edge()
            spawn.assert_not_called()

    def test_edge_discovery_finds_install_and_reports_missing_without_default_fallback(self):
        with patch.object(desktop.shutil, "which", return_value=None), \
                patch.dict(desktop.os.environ, {"ProgramFiles(x86)": r"C:\Program Files (x86)"}, clear=True):
            with patch.object(Path, "is_file", return_value=True):
                self.assertEqual(desktop.edge_executable(),
                                 r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe")
            with patch.object(Path, "is_file", return_value=False):
                with self.assertRaisesRegex(RuntimeError, "Edge was not found"):
                    desktop.edge_executable()

    def test_never_controls_unrelated_instance(self):
        controller = desktop.BackendController()
        self.addCleanup(controller.job.close)
        controller.process = Mock()
        controller.process.poll.return_value = None
        with patch.object(controller, "request", return_value={"controllerInstance": "other"}) as request:
            with self.assertRaisesRegex(RuntimeError, "another instance"):
                controller.stop()
        request.assert_called_once_with("/api/status")
        controller.process.terminate.assert_not_called()

    def test_unknown_output_is_not_successful_shutdown(self):
        controller = desktop.BackendController()
        self.addCleanup(controller.job.close)
        controller.process = Mock()
        controller.process.poll.return_value = None
        with patch.object(controller, "status"), \
                patch.object(controller, "request", return_value={"output": "unknown"}):
            with self.assertRaisesRegex(RuntimeError, "safe shutdown"):
                controller.stop()
        controller.process.wait.assert_not_called()

    def test_occupied_port_never_spawns_or_opens_browser(self):
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            listener.listen()
            controller = desktop.BackendController(f"http://127.0.0.1:{listener.getsockname()[1]}")
            self.addCleanup(controller.job.close)
            with patch.object(desktop.subprocess, "Popen") as spawn:
                with self.assertRaisesRegex(RuntimeError, "occupied"):
                    controller.start()
            spawn.assert_not_called()

    def test_rotating_logs_are_bounded_and_preserve_traceback(self):
        with tempfile.TemporaryDirectory() as temporary, \
                patch.object(diagnostics, "LOG_ROOT", Path(temporary)):
            handler = diagnostics.file_handler("test.log")
            handler.maxBytes = 200
            logger = logging.getLogger("firefly.log-test")
            logger.setLevel(logging.INFO)
            logger.addHandler(handler)
            try:
                for i in range(30):
                    logger.info("Diagnostic message %d with bounded retention", i)
                try:
                    raise RuntimeError("visible failure")
                except RuntimeError:
                    logger.exception("Diagnostic failure")
            finally:
                logger.removeHandler(handler)
                handler.close()
            files = list(Path(temporary).iterdir())
            self.assertLessEqual(len(files), 4)
            self.assertIn("visible failure", (Path(temporary) / "test.log").read_text())

    def test_real_offline_managed_lifecycle_and_control_authorization(self):
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        controller = desktop.BackendController(f"http://127.0.0.1:{port}")
        try:
            camera, acquisition = controller.start()
            self.assertFalse(camera["nativeRunning"])
            self.assertFalse(acquisition["connected"])
            request = Request(controller.url + "/api/control/shutdown", data=b"{}")
            with self.assertRaises(HTTPError) as denied:
                controller.opener.open(request, timeout=2)
            self.assertEqual(denied.exception.code, 403)
            denied.exception.close()
            self.assertIsNone(controller.process.poll())
            with patch.object(controller, "request", wraps=controller.request) as calls:
                controller.status()
            self.assertFalse(any("heartbeat" in call.args[0] for call in calls.call_args_list))
            old_pid = controller.process.pid
            camera, acquisition = controller.restart()
            self.assertNotEqual(old_pid, controller.process.pid)
            self.assertFalse(acquisition["connected"])
            controller.request("/api/restart", post=True)
            controller.process.wait(timeout=20)
            self.assertEqual(controller.process.returncode, 75)
            controller.start()
            controller.stop()
            self.assertIsNotNone(controller.process.poll())
            controller.start()
            controller.force()
            self.assertIsNotNone(controller.process.poll())
        finally:
            if controller.process is not None and controller.process.poll() is None:
                controller.force()
            controller.job.close()

    def test_tk_window_stays_responsive_and_closes_through_safe_stop(self):
        root = tk.Tk()
        root.withdraw()
        def cleanup():
            try:
                root.destroy()
            except tk.TclError:
                pass  # The tested close action already destroyed the window.
        self.addCleanup(cleanup)
        controller = Mock(url=desktop.URL)
        controller.process.poll.return_value = None
        controller.start.return_value = ({"nativeRunning": False}, {"state": "idle", "output": "unknown"})
        with patch.object(desktop.webbrowser, "open", return_value=True), \
                patch.object(desktop.messagebox, "askyesno", return_value=True):
            window = desktop.Desktop(root, controller)
            deadline = time.monotonic() + 3
            while window.busy and time.monotonic() < deadline:
                root.update()
                time.sleep(.01)
            self.assertFalse(window.busy)
            self.assertIn("Backend running", window.status_text.get())
            edge_button = next(button for button in window.buttons if button.cget("text") == "Open in Edge")
            with patch.object(desktop.Desktop, "open_edge") as open_edge:
                edge_button.invoke()
                while window.busy and time.monotonic() < deadline:
                    root.update()
                    time.sleep(.01)
                open_edge.assert_called_once()
            window.restart()
            while window.busy and time.monotonic() < deadline:
                root.update()
                time.sleep(.01)
            controller.restart.assert_called_once()
            window.close()
            while window.busy and time.monotonic() < deadline:
                root.update()
                time.sleep(.01)
            controller.stop.assert_called_once()
            controller.job.close.assert_called_once()

    def test_real_tk_controller_starts_and_shuts_down_owned_backend(self):
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        controller = desktop.BackendController(f"http://127.0.0.1:{port}")
        root = tk.Tk()
        root.withdraw()
        try:
            with patch.object(desktop.webbrowser, "open", return_value=True), \
                    patch.object(desktop.messagebox, "askyesno", return_value=True):
                window = desktop.Desktop(root, controller)
                def finish():
                    deadline = time.monotonic() + 30
                    while window.busy and time.monotonic() < deadline:
                        root.update()
                        time.sleep(.01)
                    self.assertFalse(window.busy)
                finish()
                self.assertIn("Backend running", window.status_text.get())
                self.assertFalse(window.acquisition["connected"])
                window.restart()
                finish()
                self.assertIn("Backend running", window.status_text.get())
                window.close()
                finish()
                self.assertIsNotNone(controller.process.poll())
        finally:
            controller.job.close()
            try:
                root.destroy()
            except tk.TclError:
                pass


if __name__ == "__main__":
    unittest.main()
