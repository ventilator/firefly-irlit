"""Firefly's local Tk backend controller; never supplies an excitation heartbeat."""

import json
import logging
import os
from pathlib import Path
import queue
import secrets
import shutil
import subprocess
import sys
import threading
import time
import tkinter as tk
from tkinter import messagebox, scrolledtext, ttk
from urllib.error import HTTPError, URLError
from urllib.request import ProxyHandler, Request, build_opener
import webbrowser

from app_metadata import NAME, VERSION
from diagnostics import LOG_ROOT, file_handler
from runtime_paths import FROZEN, RESOURCE_ROOT

ROOT = RESOURCE_ROOT
LOG = logging.getLogger("firefly.desktop")
URL = "http://127.0.0.1:8765"
ERRORS = (OSError, RuntimeError, ValueError, subprocess.SubprocessError)


def edge_executable():
    found = shutil.which("msedge.exe")
    if found:
        return found
    for variable in ("ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"):
        folder = os.environ.get(variable)
        if folder:
            candidate = Path(folder) / "Microsoft" / "Edge" / "Application" / "msedge.exe"
            if candidate.is_file():
                return str(candidate)
    raise RuntimeError("Microsoft Edge was not found. Install Edge or use Open browser.")


class ProcessJob:
    """Windows closes this job on controller exit, including an unexpected exit."""

    def __init__(self):
        self.handle = None
        if os.name != "nt":
            return
        import ctypes
        from ctypes import wintypes
        class Limits(ctypes.Structure):
            _fields_ = [("process_time", ctypes.c_int64), ("job_time", ctypes.c_int64),
                        ("flags", wintypes.DWORD), ("min_working", ctypes.c_size_t),
                        ("max_working", ctypes.c_size_t), ("process_limit", wintypes.DWORD),
                        ("affinity", ctypes.c_size_t), ("priority", wintypes.DWORD),
                        ("scheduling", wintypes.DWORD)]
        class Counters(ctypes.Structure):
            _fields_ = [(name, ctypes.c_uint64) for name in
                        ("read_ops", "write_ops", "other_ops", "read_bytes", "write_bytes", "other_bytes")]
        class Extended(ctypes.Structure):
            _fields_ = [("basic", Limits), ("io", Counters),
                        ("process_memory", ctypes.c_size_t), ("job_memory", ctypes.c_size_t),
                        ("peak_process", ctypes.c_size_t), ("peak_job", ctypes.c_size_t)]
        api = ctypes.WinDLL("kernel32", use_last_error=True)
        api.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
        api.CreateJobObjectW.restype = wintypes.HANDLE
        api.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
        api.SetInformationJobObject.restype = wintypes.BOOL
        api.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
        api.AssignProcessToJobObject.restype = wintypes.BOOL
        api.CloseHandle.argtypes = [wintypes.HANDLE]
        api.CloseHandle.restype = wintypes.BOOL
        self.api = api
        self.handle = api.CreateJobObjectW(None, None)
        if not self.handle:
            raise ctypes.WinError(ctypes.get_last_error())
        limits = Extended()
        limits.basic.flags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if not api.SetInformationJobObject(self.handle, 9, ctypes.byref(limits), ctypes.sizeof(limits)):
            error = ctypes.WinError(ctypes.get_last_error())
            self.close()
            raise error

    def assign(self, process):
        if self.handle:
            import ctypes
            if not self.api.AssignProcessToJobObject(self.handle, int(process._handle)):
                raise ctypes.WinError(ctypes.get_last_error())

    def close(self):
        if self.handle:
            self.api.CloseHandle(self.handle)
            self.handle = None


class BackendController:
    def __init__(self, url=URL):
        self.url = url
        self.process = None
        self.token = secrets.token_urlsafe(32)
        self.instance = secrets.token_urlsafe(18)
        self.opener = build_opener(ProxyHandler({}))
        self.job = ProcessJob()

    def request(self, path, post=False):
        request = Request(self.url + path, data=b"{}" if post else None,
                          headers={"X-Firefly-Control": self.token, "Content-Type": "application/json"})
        try:
            with self.opener.open(request, timeout=20 if post else 2) as response:
                result = json.load(response)
                if not isinstance(result, dict):
                    raise ValueError("Backend returned an invalid JSON response shape.")
                return result
        except HTTPError as exc:
            detail = exc.read().decode("utf-8", errors="replace")
            raise RuntimeError(f"Backend refused action: {detail}") from exc
        except (URLError, TimeoutError) as exc:
            raise RuntimeError(f"Backend is not responding: {exc}") from exc

    def status(self):
        if self.process is None:
            raise RuntimeError("Backend is stopped.")
        code = self.process.poll()
        if code is not None:
            raise RuntimeError(f"Backend exited ({code}). See startup.log/backend.log.")
        status = self.request("/api/status")
        if status.get("controllerInstance") != self.instance:
            raise RuntimeError("Port belongs to another instance; it will not be controlled.")
        if status.get("application") != {"name": NAME, "version": VERSION}:
            raise RuntimeError("Frontend/backend version mismatch. Download a matching Firefly application.")
        return status, self.request("/api/lockin/status")

    def start(self):
        if self.process is not None and self.process.poll() is None:
            raise RuntimeError("This controller already owns a running backend.")
        # Bind before starting so an occupied port cannot be mistaken for readiness.
        import socket
        from urllib.parse import urlsplit
        address = urlsplit(self.url)
        with socket.socket() as probe:
            if os.name == "nt":
                probe.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            try:
                probe.bind(("127.0.0.1", address.port))
            except OSError as exc:
                raise RuntimeError(f"Port {address.port} is occupied. Stop the existing instance first.") from exc
        env = dict(os.environ, FIREFLY_CONTROL_TOKEN=self.token,
                   FIREFLY_INSTANCE_ID=self.instance, PYTHONUNBUFFERED="1")
        command = ([sys.executable, "--backend"] if FROZEN else
                   [sys.executable, str(ROOT / "web_server.py")])
        self.process = subprocess.Popen(
            [*command, "--port", str(address.port)],
            cwd=ROOT, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        try:
            self.job.assign(self.process)
        except OSError:
            self.process.terminate()
            self.process.wait(timeout=10)
            self.process.stdout.close()
            raise
        LOG.info("Started owned backend PID %s", self.process.pid)
        threading.Thread(target=self._drain, args=(self.process,), daemon=True).start()
        deadline = time.monotonic() + 45
        last_error = "Backend did not become ready."
        while time.monotonic() < deadline:
            if self.process.poll() is not None:
                raise RuntimeError(f"Backend startup failed ({self.process.returncode}). See startup.log.")
            try:
                return self.status()
            except RuntimeError as exc:
                last_error = str(exc)
                time.sleep(.15)
        raise RuntimeError(f"Startup timed out. {last_error} Use Force recovery only if needed.")

    @staticmethod
    def _drain(process):
        logger = logging.getLogger("firefly.startup")
        try:
            handler = file_handler("startup.log")
        except OSError:
            LOG.exception("Cannot create startup log")
            process.terminate()
            return
        logger.addHandler(handler)
        logger.setLevel(logging.INFO)
        logger.propagate = False
        try:
            with process.stdout:
                for raw in iter(process.stdout.readline, b""):
                    logger.info("%s", raw.decode("utf-8", errors="replace").rstrip())
        finally:
            logger.removeHandler(handler)
            handler.close()

    def stop(self):
        if self.process is None or self.process.poll() is not None:
            return
        self.status()
        result = self.request("/api/control/shutdown", post=True)
        if result.get("output") not in ("off", "not-connected"):
            raise RuntimeError("Backend did not report a safe shutdown state.")
        self.process.wait(timeout=20)
        LOG.info("Backend stopped normally (%s)", self.process.returncode)

    def restart(self):
        self.stop()
        return self.start()

    def restart_camera(self):
        self.status()
        return self.request("/api/control/camera-restart", post=True)

    def force(self):
        if self.process is not None and self.process.poll() is None:
            LOG.error("FORCE recovery of owned PID %s: OUTPUT OFF UNCONFIRMED", self.process.pid)
            if os.name == "nt":
                subprocess.run(["taskkill", "/PID", str(self.process.pid), "/T", "/F"],
                               check=True, capture_output=True,
                               creationflags=subprocess.CREATE_NO_WINDOW)
            else:
                self.process.kill()
            self.process.wait(timeout=10)


class Desktop:
    def __init__(self, root, controller=None):
        self.root = root
        self.controller = controller or BackendController()
        self.events = queue.Queue()
        self.busy = False
        self.closing = False
        self.camera = {}
        self.acquisition = {}
        root.title(f"{NAME} {VERSION} - Backend control")
        root.geometry("760x520")
        root.minsize(680, 440)
        root.protocol("WM_DELETE_WINDOW", self.close)
        root.report_callback_exception = self.callback_error
        try:
            self.icon = tk.PhotoImage(file=str(ROOT / "web" / "assets" / "firefly-icon.png"))
            root.iconphoto(True, self.icon)
        except tk.TclError:
            LOG.exception("Could not load window icon")
        style = ttk.Style(root)
        if "vista" in style.theme_names():
            style.theme_use("vista")
        style.configure("Title.TLabel", font=("Segoe UI", 22, "bold"))
        style.configure("Muted.TLabel", foreground="#536579")
        style.configure("Status.TLabel", font=("Segoe UI", 11), padding=12)
        frame = ttk.Frame(root, padding=20)
        frame.pack(fill="both", expand=True)
        ttk.Label(frame, text=f"{NAME} {VERSION}", style="Title.TLabel").pack(anchor="w")
        ttk.Label(frame, text="Offline thermal camera capture and lock-in thermography",
                  style="Muted.TLabel").pack(anchor="w")
        self.open_on_start = not FROZEN
        self.auto_browser = tk.BooleanVar(value=self.open_on_start)
        ttk.Checkbutton(frame, text="Open the bundled frontend automatically on startup",
                        variable=self.auto_browser,
                        command=lambda: setattr(self, "open_on_start", self.auto_browser.get())
                        ).pack(anchor="w", pady=(10, 0))
        self.status_text = tk.StringVar(value="Starting backend...")
        ttk.Label(frame, textvariable=self.status_text, wraplength=690,
                  style="Status.TLabel").pack(fill="x", pady=12)
        self.safety_text = tk.StringVar()
        ttk.Label(frame, textvariable=self.safety_text, foreground="#a83232", wraplength=650).pack(anchor="w")
        row = ttk.Frame(frame)
        row.pack(fill="x")
        self.buttons = []
        for label, action in [
            ("Open browser", lambda: self.run("Open browser", self.open_browser)), ("Restart backend", self.restart),
            ("Restart camera", self.restart_camera), ("Stop backend", self.stop),
        ]:
            button = ttk.Button(row, text=label, command=action)
            button.pack(side="left", padx=(0, 6))
            self.buttons.append(button)
        tools = ttk.Frame(frame)
        tools.pack(fill="x", pady=8)
        edge_button = ttk.Button(tools, text="Open in Edge",
                                 command=lambda: self.run("Open in Edge", self.open_edge))
        edge_button.pack(side="left", padx=(0, 6))
        self.buttons.append(edge_button)
        ttk.Button(tools, text="Open log folder", command=self.open_logs).pack(side="left")
        self.force_button = ttk.Button(tools, text="Force recovery...", command=self.force)
        self.force_button.pack(side="right")
        self.log = scrolledtext.ScrolledText(frame, height=10, state="disabled", wrap="word")
        self.log.pack(fill="both", expand=True)
        ttk.Label(frame, text=f"Startup never energizes a sample. Offline UI: {self.controller.url}\nLogs: {LOG_ROOT}",
                  wraplength=650).pack(anchor="w", pady=(8, 0))
        self.run("Starting backend", self.start)
        root.after(100, self.pump)
        root.after(1500, self.poll)

    def append(self, message):
        self.log.configure(state="normal")
        self.log.insert("end", message + "\n")
        if int(self.log.index("end-1c").split(".")[0]) > 250:
            self.log.delete("1.0", "50.0")
        self.log.see("end")
        self.log.configure(state="disabled")

    def run(self, label, action, background=False):
        if self.busy:
            return
        self.busy = True
        if not background:
            self.status_text.set(label + "...")
            for button in self.buttons:
                button.configure(state="disabled")
        def work():
            try:
                result = action()
                self.events.put((True, label, result))
            except ERRORS as exc:
                LOG.exception("%s failed", label)
                self.events.put((False, label, str(exc)))
        threading.Thread(target=work, daemon=True).start()

    def pump(self):
        try:
            while True:
                success, label, result = self.events.get_nowait()
                self.busy = False
                if label != "Status":
                    for button in self.buttons:
                        button.configure(state="normal")
                if success:
                    if label.startswith("Forced stop"):
                        self.safety_text.set("Output OFF was NOT confirmed. Verify the SMU front panel before restarting.")
                    if isinstance(result, tuple):
                        self.camera, self.acquisition = result
                    text = (f"Backend running | Camera: {'connected' if self.camera.get('nativeRunning') else 'disconnected'}"
                            f" | Measurement: {self.acquisition.get('state', 'idle')}"
                            f" | Output: {self.acquisition.get('output', 'unknown')}")
                    if self.controller.process is None or self.controller.process.poll() is not None:
                        text = "Backend stopped."
                    if self.camera.get("error") or self.acquisition.get("error"):
                        text += " | " + str(self.camera.get("error") or self.acquisition.get("error"))
                    if self.status_text.get() != text:
                        self.status_text.set(text)
                    if label != "Status":
                        self.append(label + ": OK")
                    if self.closing:
                        self.controller.job.close()
                        self.root.destroy()
                        return
                else:
                    self.status_text.set(str(result))
                    self.append(f"{label}: {result}")
                    if self.closing:
                        self.closing = False
                        messagebox.showerror("Shutdown not confirmed",
                                             str(result) + "\nVerify SMU output at the front panel.", parent=self.root)
        except queue.Empty:
            pass
        self.root.after(100, self.pump)

    def start(self):
        status = self.controller.start()
        if self.open_on_start:
            self.open_browser()
        return status

    def open_browser(self):
        if not webbrowser.open(self.controller.url, new=2):
            raise RuntimeError("Default browser could not be opened.")

    def open_edge(self):
        self.controller.status()
        subprocess.Popen([edge_executable(), "--new-window", self.controller.url],
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def open_logs(self):
        os.startfile(LOG_ROOT)

    def confirm_active(self, action):
        process = self.controller.process
        if process is not None and process.poll() is None:
            return messagebox.askyesno(
                action, "This cancels any active measurement and attempts verified output OFF. Continue?",
                parent=self.root)
        return True

    def restart(self):
        if self.confirm_active("Restart backend"):
            self.run("Restart backend", self.controller.restart)

    def stop(self):
        if self.confirm_active("Stop backend"):
            self.run("Stop backend", self.controller.stop)

    def restart_camera(self):
        if self.confirm_active("Restart camera"):
            self.run("Restart camera", self.controller.restart_camera)

    def close(self):
        if self.busy:
            messagebox.showinfo("Operation in progress",
                                "Wait for this operation, or use explicit Force recovery if stuck.", parent=self.root)
            return
        if self.confirm_active("Close Firefly"):
            self.closing = True
            self.run("Shutdown", self.controller.stop)

    def force(self):
        if self.busy:
            messagebox.showinfo("Operation in progress", "Wait for the bounded operation to finish first.", parent=self.root)
            return
        if messagebox.askyesno(
                "Force recovery - output state UNKNOWN",
                "First turn the SMU output OFF at its front panel. This kills only this controller's "
                "backend process tree; it CANNOT confirm electrical shutdown. Continue?", parent=self.root):
            self.run("Forced stop: OUTPUT OFF UNCONFIRMED; verify front panel", self.controller.force)

    def poll(self):
        process = self.controller.process
        if not self.busy and process is not None:
            if process.poll() == 75:
                self.run("Requested backend restart", self.controller.start)
            elif process.poll() is None:
                self.run("Status", self.controller.status, background=True)
            else:
                self.status_text.set(f"Backend stopped ({process.returncode}). See logs for unexpected failures.")
        self.root.after(2000, self.poll)

    def callback_error(self, kind, value, traceback):
        LOG.error("Desktop callback failed", exc_info=(kind, value, traceback))
        self.append(str(value))
        messagebox.showerror("Firefly control error", str(value), parent=self.root)


def main():
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--version", action="version", version=f"{NAME} {VERSION}")
    parser.parse_args()
    try:
        LOG.setLevel(logging.INFO)
        LOG.addHandler(file_handler("desktop.log"))
    except OSError as exc:
        show_startup_error(f"Cannot create diagnostic logs: {exc}")
        return 1
    try:
        root = tk.Tk()
    except tk.TclError as exc:
        LOG.exception("Cannot initialize Tcl/Tk")
        show_startup_error(f"Tcl/Tk is unavailable: {exc}")
        return 1
    try:
        Desktop(root)
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError, tk.TclError) as exc:
        LOG.exception("Cannot initialize desktop controller")
        messagebox.showerror("Firefly startup failed", f"{exc}\nSee output\\logs\\desktop.log.", parent=root)
        root.destroy()
        return 1
    root.mainloop()
    return 0


def show_startup_error(message):
    if os.name == "nt":
        import ctypes
        ctypes.windll.user32.MessageBoxW(None, message, "Firefly startup failed", 0x10)
    else:
        print(message, file=sys.stderr)


if __name__ == "__main__":
    sys.exit(main())
