"""Smoke-test the real EXE without Python, FFmpeg on PATH, internet or hardware."""

import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import tempfile
import time
import unittest
from urllib.error import URLError
from urllib.request import build_opener, ProxyHandler, Request

from app_metadata import NAME, VERSION


@unittest.skipUnless(os.environ.get("FIREFLY_EXE"), "Set FIREFLY_EXE to test the packaged Windows EXE.")
class StandaloneTests(unittest.TestCase):
    def test_self_contained_frontend_backend_and_ffmpeg(self):
        executable = Path(os.environ["FIREFLY_EXE"]).resolve()
        with tempfile.TemporaryDirectory() as temporary, socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
            probe.close()
            token = secrets.token_urlsafe(24)
            instance = secrets.token_urlsafe(18)
            env = dict(os.environ, PATH=str(Path(os.environ["SystemRoot"]) / "System32"),
                       LOCALAPPDATA=temporary, FIREFLY_CONTROL_TOKEN=token,
                       FIREFLY_INSTANCE_ID=instance)
            process = subprocess.Popen([str(executable), "--backend", "--port", str(port)],
                                       cwd=temporary, env=env)
            opener = build_opener(ProxyHandler({}))
            base = f"http://127.0.0.1:{port}"

            def request(path, data=None, authorized=False):
                headers = {"Content-Type": "application/json"}
                if authorized:
                    headers["X-Firefly-Control"] = token
                req = Request(base + path, headers=headers,
                              data=None if data is None else json.dumps(data).encode())
                return opener.open(req, timeout=90)

            try:
                status = None
                deadline = time.monotonic() + 90
                while time.monotonic() < deadline:
                    self.assertIsNone(process.poll(), "Packaged backend exited before readiness.")
                    try:
                        with request("/api/status") as response:
                            status = json.load(response)
                        break
                    except (URLError, TimeoutError):
                        time.sleep(.25)
                self.assertIsNotNone(status, "Packaged backend did not become ready.")
                self.assertEqual(status["application"], {"name": NAME, "version": VERSION})
                self.assertEqual(status["controllerInstance"], instance)
                self.assertFalse(status["nativeRunning"])
                self.assertTrue(status["nativeAvailable"])
                with request("/") as response:
                    self.assertIn(b"Firefly", response.read())
                with request("/version.json") as response:
                    self.assertEqual(json.load(response), status["application"])
                for resource in ["/roi-toolbar.js", "/viewport-fit.js", "/wasm-backend.js"]:
                    with request(resource) as response:
                        self.assertGreater(len(response.read()), 100)
                with request("/api/lockin/status") as response:
                    self.assertFalse(json.load(response)["connected"])
                with request("/api/lockin/measurements") as response:
                    examples = json.load(response)
                self.assertTrue(examples)
                example = next((item for item in examples if item.get("default")), examples[0])
                with request("/api/lockin/load", {"id": example["id"]}) as response:
                    self.assertTrue(json.load(response)["saved"])
                with request("/api/lockin/cycle-video", {"rotation": 90}) as response:
                    self.assertIn("video/mp4", response.headers["Content-Type"])
                    self.assertGreater(len(response.read()), 1000)
                self.assertTrue((Path(temporary) / "Firefly" / "output" / "logs").is_dir())
                with request("/api/control/shutdown", {}, authorized=True) as response:
                    self.assertIn(json.load(response)["output"], ["off", "not-connected"])
                self.assertEqual(process.wait(timeout=30), 0)
            finally:
                if process.poll() is None:
                    # Terminate only this test's known process tree.
                    subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"],
                                   capture_output=True, check=False)
                    process.wait(timeout=15)
                if process.returncode:
                    for log in (Path(temporary) / "Firefly" / "output" / "logs").glob("*.log"):
                        print(log.read_text(encoding="utf-8")[-5000:])


if __name__ == "__main__":
    unittest.main()
