import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch
from urllib.error import URLError

import web_server
from app_metadata import NAME, VERSION


class LauncherTests(unittest.TestCase):
    def setUp(self):
        self.server = Mock(server_port=8765, browser_error=None)
        self.opener = Mock()
        self.response = {"application": {"name": NAME, "version": VERSION}}

    def ready(self):
        self.opener.open.return_value = io.StringIO(json.dumps(self.response))

    def test_browser_opens_only_after_successful_readiness(self):
        self.ready()
        with patch.object(web_server, "build_opener", return_value=self.opener), \
                patch.object(web_server.webbrowser, "open", return_value=True) as browser:
            web_server.open_browser_when_ready(self.server)
        self.opener.open.assert_called_once_with("http://127.0.0.1:8765/api/status", timeout=1)
        browser.assert_called_once_with("http://127.0.0.1:8765", new=2)
        self.server.shutdown.assert_not_called()

    def test_readiness_timeout_stops_backend_without_opening_browser(self):
        self.opener.open.side_effect = URLError("not ready")
        with patch.object(web_server, "build_opener", return_value=self.opener), \
                patch.object(web_server.time, "monotonic", side_effect=[0, 0, 31]), \
                patch.object(web_server.time, "sleep"), \
                patch.object(web_server.webbrowser, "open") as browser, \
                self.assertLogs("thermal", level="ERROR"):
            web_server.open_browser_when_ready(self.server)
        browser.assert_not_called()
        self.assertIn("not ready", self.server.browser_error)
        self.server.shutdown.assert_called_once()

    def test_wrong_application_or_browser_failure_is_explicit(self):
        for wrong_application in (True, False):
            with self.subTest(wrong_application=wrong_application):
                self.server.reset_mock()
                self.response["application"]["name"] = "Other" if wrong_application else NAME
                self.ready()
                with patch.object(web_server, "build_opener", return_value=self.opener), \
                        patch.object(web_server.webbrowser, "open", return_value=False) as browser, \
                        self.assertLogs("thermal", level="ERROR"):
                    web_server.open_browser_when_ready(self.server)
                if wrong_application:
                    browser.assert_not_called()
                    self.assertIn("identity", self.server.browser_error)
                else:
                    self.assertIn("default browser", self.server.browser_error)
                self.server.shutdown.assert_called_once()

    def test_occupied_port_does_not_open_browser_or_connect_camera(self):
        with patch.object(web_server.sys, "argv", ["web_server.py", "--open-browser"]), \
                patch.object(web_server, "CameraService") as camera, \
                patch.object(web_server, "ThreadingHTTPServer", side_effect=OSError("occupied")), \
                patch.object(web_server.webbrowser, "open") as browser, \
                self.assertLogs("thermal", level="ERROR"):
            self.assertEqual(web_server.main(), 1)
        browser.assert_not_called()
        camera.return_value.start.assert_not_called()

    def test_restart_does_not_reopen_browser(self):
        with patch.object(web_server.sys, "argv",
                          ["web_server.py", "--port", "8768", "--open-browser"]), \
                patch("builtins.open"), \
                patch.object(web_server.subprocess, "Popen") as spawn:
            web_server.spawn_replacement()
        self.assertEqual(spawn.call_args.args[0],
                         [web_server.sys.executable, "web_server.py", "--port", "8768"])

    def test_ctrl_c_cleans_up_backend(self):
        with patch.object(web_server.sys, "argv", ["web_server.py"]), \
                patch.object(web_server, "CameraService") as camera, \
                patch.object(web_server, "ThreadingHTTPServer") as server_class, \
                patch.object(web_server, "install_examples"), \
                patch.object(web_server, "LockInService") as lockin:
            server = server_class.return_value
            server.serve_forever.side_effect = KeyboardInterrupt
            self.assertIsNone(web_server.main())
        lockin.return_value.close.assert_called_once()
        camera.return_value.stop.assert_called_once()
        server.server_close.assert_called_once()

    @unittest.skipUnless(os.name == "nt", "Windows CMD integration")
    def test_cmd_uses_own_folder_with_spaces_and_reports_missing_setup(self):
        with tempfile.TemporaryDirectory(prefix="Firefly launcher ") as temporary:
            root = Path(temporary)
            launcher = root / "launch.cmd"
            shutil.copyfile(Path(web_server.__file__).with_name("launch.cmd"), launcher)
            command = f'"{os.environ["COMSPEC"]}" /d /s /c ""{launcher}""'
            missing = subprocess.run(
                command,
                cwd=root.parent, input="\n", capture_output=True, text=True, timeout=15)
            self.assertEqual(missing.returncode, 1)
            self.assertIn("py -m venv .venv", missing.stdout)
            scripts = root / ".venv" / "Scripts"
            scripts.mkdir(parents=True)
            shutil.copyfile(sys.executable, scripts / "python.exe")
            shutil.copyfile(sys.executable, scripts / "pythonw.exe")
            (scripts.parent / "pyvenv.cfg").write_text(
                f"home = {sys.base_prefix}\n", encoding="utf-8")
            (root / "desktop.py").write_text(
                "import pathlib\n"
                "assert pathlib.Path.cwd() == pathlib.Path(__file__).parent\n"
                "pathlib.Path('started.txt').write_text('CMD launch OK')\n", encoding="utf-8")
            success = subprocess.run(
                command,
                cwd=root.parent, capture_output=True, text=True, timeout=15)
            self.assertEqual(success.returncode, 0, success.stdout + success.stderr)
            import time
            deadline = time.monotonic() + 10
            while not (root / "started.txt").exists() and time.monotonic() < deadline:
                time.sleep(.05)
            self.assertEqual((root / "started.txt").read_text(), "CMD launch OK")
            (scripts / "python.exe").unlink()
            shutil.copyfile(sys.executable, scripts / "python.exe")
            (scripts.parent / "pyvenv.cfg").write_text("home = missing-python-directory\n")
            failure = subprocess.run(
                command,
                cwd=root.parent, input="\n", capture_output=True, text=True, timeout=15)
            self.assertEqual(failure.returncode, 1)
            self.assertIn("Firefly could not start", failure.stdout)


if __name__ == "__main__":
    unittest.main()
