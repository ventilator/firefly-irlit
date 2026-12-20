# Firefly PicoSwitch firmware (EXPERIMENTAL) for MicroPython on Raspberry Pi Pico / Pico W / Pico 2 / Pico 2 W.
#
# Switches USB VBUS (about 5 V) to the DUT through a high-side switch and measures it with an
# INA226. Wiring (see README "PicoSwitch"):
#   VBUS (pin 40) -> INA226 IN+ -> 0.1 ohm shunt -> IN- -> high-side switch -> DUT+ ; DUT- -> GND
#   INA226 VBUS sense -> DUT+ ; SDA -> GP4 (pin 6) ; SCL -> GP5 (pin 7) ; VS -> 3V3 ; GND -> GND
#   GP15 (pin 20) -> switch enable, active high, 100 kOhm pull-down so the DUT stays off at boot.
#
# Text protocol on USB serial, BLE Nordic UART Service (NUS), and Wi-Fi WebSocket (/ws on port 80),
# one command per line (newline terminated):
#   *IDN?            -> Firefly,PicoSwitch,<unique id>,<version>
#   *RST / *CLS      reset (switch off, trip cleared) / clear the error queue
#   OUTP ON|OFF      arm or disarm the output; OFF always opens the switch
#   OUTP?            -> 1 or 0 (armed)
#   VOLT <v>         0 opens the switch, > 0 closes it while armed
#   VOLT?            -> applied voltage setpoint: NOMINAL while the switch is closed, else 0
#   CURR <a>, CURR?  latched over-current trip level in amperes (not a regulated limit)
#   MEAS?            -> <bus volts>,<amperes>
#   OUTP:PROT:TRIP?  -> 1 if the over-current trip latched; OUTP:PROT:CLE clears it
#   SYST:ERR?        -> 0,"No error" or <code>,"<message>" (oldest first)
#   SYST:NET:CFG <j> -> save wifi.json & apply {wifiMode:"sta"|"ap"|"off", ssid, password, ble}
#   SYST:NET:STAT?   -> JSON {wifiMode, connected, ssid, ip, wsUrl, bleEnabled, bleName}
# Ctrl-C opens the switch and drops to the MicroPython REPL (used by the Firefly installer).

import binascii
import hashlib
try:
    import ujson as json
except ImportError:
    import json

VERSION = "0.2.0"
NOMINAL = 5.0
SHUNT_OHMS = 0.1
MAX_TRIP = 0.8
INA_ADDRESS = 0x40
# Continuous shunt + bus, 4 averages, 204 us conversions: about 1.6 ms per reading.
INA_CONFIG = 0x4000 | (1 << 9) | (1 << 6) | (1 << 3) | 0x7
MAX_LINE = 512

NUS_SERVICE_UUID = "6e400001-b5a3-f393-e0a9-e50e24dcca9e"
NUS_RX_UUID = "6e400002-b5a3-f393-e0a9-e50e24dcca9e"
NUS_TX_UUID = "6e400003-b5a3-f393-e0a9-e50e24dcca9e"
# 128-bit NUS UUID in BLE little-endian AD type 0x07 order.
NUS_UUID_LE = b"\x9e\xca\xdc\x24\x0e\xe5\xa9\xe0\x93\xf3\xa3\xb5\x01\x00\x40\x6e"
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"


def ble_device_name(uid):
    suffix = (uid[-4:] if len(uid) >= 4 else uid) or "0000"
    return "Firefly-Pico-" + suffix


def _escape_html(text):
    s = str(text or "")
    return (
        s.replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
        .replace("'", "&#39;")
    )


def _generate_ws_token(uid=""):
    try:
        import os as _os
        raw = _os.urandom(16)
    except Exception:
        try:
            import uos as _os
            raw = _os.urandom(16)
        except Exception:
            import time as _time
            seed = "%s:%s" % (uid, getattr(_time, "ticks_us", _time.time)())
            raw = hashlib.sha1(seed.encode("utf-8")).digest()[:16]
    return binascii.hexlify(raw).decode("ascii")


def _extract_ws_query_token(path):
    q = path.find("?")
    if q < 0:
        return ""
    for part in path[q + 1:].split("&"):
        if part.startswith("token="):
            return part[6:].strip()
    return ""


def _origin_allowed(origin, host=""):
    if not origin:
        return True
    low = origin.strip().lower()
    if low == "null" or low.startswith("https://"):
        return True
    if low.startswith("http://127.0.0.1") or low.startswith("http://localhost") or low.startswith("http://[::1]"):
        return True
    host_only = (host or "").strip().lower().split(":")[0]
    if host_only and (low == "http://" + host_only or low.startswith("http://" + host_only + ":")):
        return True
    return False


def ws_accept_key(sec_key):
    digest = hashlib.sha1((sec_key.strip() + WS_GUID).encode("utf-8")).digest()
    return binascii.b2a_base64(digest).strip().decode("ascii")


def ws_encode_frame(payload, opcode=0x02):
    if isinstance(payload, str):
        payload = payload.encode("utf-8")
    length = len(payload)
    header = bytearray([0x80 | (opcode & 0x0F)])
    if length < 126:
        header.append(length)
    elif length < 65536:
        header.append(126)
        header.append((length >> 8) & 0xFF)
        header.append(length & 0xFF)
    else:
        raise ValueError("WebSocket frame too large")
    return bytes(header) + payload


def ws_decode_frame(buf):
    """Return (opcode, payload_bytes, consumed) or None if buf holds an incomplete frame."""
    total = len(buf)
    if total < 2:
        return None
    b0 = buf[0]
    b1 = buf[1]
    opcode = b0 & 0x0F
    masked = (b1 & 0x80) != 0
    length = b1 & 0x7F
    idx = 2
    if length == 126:
        if total < 4:
            return None
        length = (buf[2] << 8) | buf[3]
        idx = 4
    elif length == 127:
        raise ValueError("Oversized WebSocket frame")
    if length > 2048:
        raise ValueError("WebSocket payload exceeds limit")
    mask = b""
    if masked:
        if total < idx + 4:
            return None
        mask = buf[idx:idx + 4]
        idx += 4
    if total < idx + length:
        return None
    raw = buf[idx:idx + length]
    if masked:
        out = bytearray(length)
        for i in range(length):
            out[i] = raw[i] ^ mask[i & 3]
        payload = bytes(out)
    else:
        payload = bytes(raw)
    return opcode, payload, idx + length


class BleNusServer:
    """Simultaneous BLE Nordic UART Service (NUS) peripheral for Pico W / Pico 2 W."""

    _IRQ_CENTRAL_CONNECT = 1
    _IRQ_CENTRAL_DISCONNECT = 2
    _IRQ_GATTS_WRITE = 3

    def __init__(self, name, ble=None):
        self.name = name
        self._ble = ble
        self.active = False
        self._connections = set()
        self._rx_handle = None
        self._tx_handle = None
        self._rx_buf = bytearray()
        self._line_buf = ""

    def set_enabled(self, enabled):
        if not enabled:
            self.stop()
            return False
        if self.active:
            return True
        if self._ble is None:
            try:
                import bluetooth
                self._ble = bluetooth.BLE()
            except Exception:
                self._ble = None
                return False
        try:
            import bluetooth
            self._ble.active(True)
            try:
                self._ble.config(gap_name=self.name)
            except Exception:
                pass
            self._ble.irq(self._irq)
            nus = (
                bluetooth.UUID(NUS_SERVICE_UUID),
                (
                    (bluetooth.UUID(NUS_TX_UUID), bluetooth.FLAG_NOTIFY | bluetooth.FLAG_READ),
                    (bluetooth.UUID(NUS_RX_UUID), bluetooth.FLAG_WRITE | bluetooth.FLAG_WRITE_NO_RESPONSE),
                ),
            )
            ((self._tx_handle, self._rx_handle),) = self._ble.gatts_register_services((nus,))
            try:
                self._ble.gatts_set_buffer(self._rx_handle, 256, True)
            except Exception:
                pass
            self.active = True
            self._advertise()
            return True
        except Exception:
            self.active = False
            return False

    def stop(self):
        if not self._ble:
            self.active = False
            return
        try:
            self._ble.gap_advertise(None)
        except Exception:
            pass
        for conn in list(self._connections):
            try:
                self._ble.gap_disconnect(conn)
            except Exception:
                pass
        self._connections.clear()
        try:
            self._ble.active(False)
        except Exception:
            pass
        self.active = False

    def _advertise(self):
        if not self.active or not self._ble:
            return
        # Keep ADV_IND <= 31 bytes (Flags + 128-bit NUS UUID = 21 B) and put Local Name in SCAN_RSP.
        adv_data = b"\x02\x01\x06\x11\x07" + NUS_UUID_LE
        name_bytes = self.name.encode("utf-8")[:26]
        resp_data = bytes([len(name_bytes) + 1, 0x09]) + name_bytes
        try:
            self._ble.gap_advertise(100000, adv_data=adv_data, resp_data=resp_data)
        except Exception:
            pass

    def _irq(self, event, data):
        if event == self._IRQ_CENTRAL_CONNECT:
            conn_handle = data[0]
            self._connections.add(conn_handle)
        elif event == self._IRQ_CENTRAL_DISCONNECT:
            conn_handle = data[0]
            self._connections.discard(conn_handle)
            self._advertise()
        elif event == self._IRQ_GATTS_WRITE:
            value_handle = data[1]
            if value_handle == self._rx_handle and self._ble:
                chunk = self._ble.gatts_read(self._rx_handle)
                if chunk and len(self._rx_buf) + len(chunk) <= 1024:
                    self._rx_buf.extend(chunk)

    def feed_bytes(self, data):
        """Feed raw RX bytes (used by IRQ pump and unit tests)."""
        if data and len(self._rx_buf) + len(data) <= 1024:
            self._rx_buf.extend(data)

    def notify(self, text):
        if not self.active or not self._ble or not self._connections or self._tx_handle is None:
            return
        payload = (text + "\n").encode("utf-8")
        # 20-byte chunks fit default 23-byte ATT MTU without requiring client MTU negotiation.
        for start in range(0, len(payload), 20):
            part = payload[start:start + 20]
            for conn in list(self._connections):
                try:
                    self._ble.gatts_notify(conn, self._tx_handle, part)
                except Exception:
                    pass

    def step(self, controller):
        if not self._rx_buf:
            return
        raw = bytes(self._rx_buf)
        self._rx_buf = bytearray()
        for byte in raw:
            ch = chr(byte)
            if ch in ("\n", "\r"):
                if self._line_buf:
                    reply = controller.handle(self._line_buf, wireless=True)
                    self._line_buf = ""
                    if reply is not None:
                        self.notify(reply)
            elif len(self._line_buf) < MAX_LINE:
                self._line_buf += ch


class _HttpWsClient:
    def __init__(self, sock):
        self.sock = sock
        self.upgraded = False
        self.rx = bytearray()
        self.line = ""


class HttpWsServer:
    """Non-blocking HTTP status + RFC 6455 WebSocket (/ws) server on port 80."""

    def __init__(self, port=80, auth_token=None):
        self.port = port
        self.auth_token = auth_token
        self.server = None
        self.clients = []

    def start(self):
        if self.server is not None:
            return True
        try:
            import socket
            srv = socket.socket()
            try:
                srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            except Exception:
                pass
            srv.bind(("0.0.0.0", self.port))
            srv.listen(2)
            srv.setblocking(False)
            self.server = srv
            return True
        except Exception:
            self.server = None
            return False

    def stop(self):
        for client in self.clients:
            try:
                client.sock.close()
            except Exception:
                pass
        self.clients = []
        if self.server is not None:
            try:
                self.server.close()
            except Exception:
                pass
            self.server = None

    def _close_client(self, client):
        try:
            client.sock.close()
        except Exception:
            pass
        if client in self.clients:
            self.clients.remove(client)

    def _send_all(self, sock, data):
        try:
            sock.sendall(data)
            return True
        except AttributeError:
            try:
                sock.send(data)
                return True
            except Exception:
                return False
        except Exception:
            return False

    def step(self, controller, status_provider):
        if self.server is not None:
            try:
                conn, _ = self.server.accept()
                conn.setblocking(False)
                if len(self.clients) >= 3:
                    self._close_client(self.clients[0])
                self.clients.append(_HttpWsClient(conn))
            except OSError:
                pass

        for client in list(self.clients):
            try:
                chunk = client.sock.recv(512)
            except OSError:
                continue
            if not chunk:
                self._close_client(client)
                continue
            if len(client.rx) + len(chunk) > 2048:
                self._close_client(client)
                continue
            client.rx.extend(chunk)
            if not client.upgraded:
                self._handle_http(client, controller, status_provider)
            if client.upgraded and client in self.clients:
                self._handle_ws(client, controller)

    def _handle_http(self, client, controller, status_provider):
        sep = client.rx.find(b"\r\n\r\n")
        if sep < 0:
            return
        header_bytes = bytes(client.rx[:sep])
        client.rx = client.rx[sep + 4:]
        lines = header_bytes.decode("utf-8", "replace").split("\r\n")
        req_line = lines[0] if lines else ""
        parts = req_line.split(" ")
        path = parts[1] if len(parts) >= 2 else "/"
        headers = {}
        for hline in lines[1:]:
            k, _, v = hline.partition(":")
            if k:
                headers[k.strip().lower()] = v.strip()
        route = path.split("?", 1)[0]
        if headers.get("upgrade", "").lower() == "websocket" and "sec-websocket-key" in headers:
            if not _origin_allowed(headers.get("origin", ""), headers.get("host", "")):
                self._send_all(client.sock, b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
                self._close_client(client)
                return
            expected = (self.auth_token or "").strip()
            if expected:
                supplied = _extract_ws_query_token(path)
                if not supplied:
                    proto = headers.get("sec-websocket-protocol", "")
                    for item in proto.split(","):
                        trimmed = item.strip()
                        if trimmed.startswith("firefly."):
                            supplied = trimmed[8:]
                            break
                if supplied != expected:
                    self._send_all(client.sock, b"HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
                    self._close_client(client)
                    return
            accept = ws_accept_key(headers["sec-websocket-key"])
            resp = (
                "HTTP/1.1 101 Switching Protocols\r\n"
                "Upgrade: websocket\r\n"
                "Connection: Upgrade\r\n"
                "Sec-WebSocket-Accept: " + accept + "\r\n\r\n"
            ).encode("ascii")
            if self._send_all(client.sock, resp):
                client.upgraded = True
            else:
                self._close_client(client)
            return

        stat = status_provider() if status_provider else {}
        if route == "/status":
            body = json.dumps(stat).encode("utf-8")
            ctype = "application/json"
        else:
            idn = _escape_html(controller.handle("*IDN?", wireless=True) if controller else "")
            ws_ep = _escape_html(stat.get("wsUrl") or "ws://<ip>/ws")
            ble_label = _escape_html(stat.get("bleName", ""))
            body = (
                "<!doctype html><meta charset=utf-8><title>Firefly PicoSwitch</title>"
                "<body style='font-family:sans-serif;background:#14100b;color:#f2e7d3;padding:1.5rem'>"
                "<h1>Firefly PicoSwitch Wireless Bridge</h1>"
                "<p>Identity: <code>" + idn + "</code></p>"
                "<p>WebSocket endpoint: <code>" + ws_ep + "</code> (USB pairing token required)</p>"
                "<p>BLE NUS: <code>" + ble_label + "</code> ("
                + ("enabled" if stat.get("bleEnabled") else "disabled") + ")</p></body>"
            ).encode("utf-8")
            ctype = "text/html; charset=utf-8"
        resp = (
            "HTTP/1.1 200 OK\r\n"
            "Content-Type: " + ctype + "\r\n"
            "Cache-Control: no-store\r\n"
            "Content-Length: " + str(len(body)) + "\r\n"
            "Connection: close\r\n\r\n"
        ).encode("ascii") + body
        self._send_all(client.sock, resp)
        self._close_client(client)

    def _handle_ws(self, client, controller):
        while client.rx:
            try:
                parsed = ws_decode_frame(client.rx)
            except ValueError:
                self._close_client(client)
                return
            if parsed is None:
                return
            opcode, payload, consumed = parsed
            client.rx = client.rx[consumed:]
            if opcode == 0x08:  # Close
                self._send_all(client.sock, ws_encode_frame(b"", 0x08))
                self._close_client(client)
                return
            if opcode == 0x09:  # Ping -> Pong
                if not self._send_all(client.sock, ws_encode_frame(payload, 0x0A)):
                    self._close_client(client)
                    return
                continue
            if opcode in (0x00, 0x01, 0x02):
                for byte in payload:
                    ch = chr(byte)
                    if ch in ("\n", "\r"):
                        if client.line:
                            reply = controller.handle(client.line, wireless=True)
                            client.line = ""
                            if reply is not None:
                                frame = ws_encode_frame((reply + "\n").encode("utf-8"), 0x02)
                                if not self._send_all(client.sock, frame):
                                    self._close_client(client)
                                    return
                    elif len(client.line) < MAX_LINE:
                        client.line += ch


class WirelessBridge:
    """Manages Wi-Fi (STA / AP / off), wifi.json persistence, HTTP+WebSocket, and BLE NUS."""

    def __init__(self, uid="unknown", config_path=None, hardware=False, network_mod=None, ble_server=None, http_server=None):
        self.uid = uid
        self.config_path = config_path
        self.hardware = hardware
        self._network = network_mod
        self.ble_name = ble_device_name(uid)
        self.ble = ble_server or BleNusServer(self.ble_name)
        self.config = {
            "wifiMode": "off",
            "ssid": "",
            "password": "",
            "ble": True,
            "wsToken": _generate_ws_token(uid),
        }
        self.http = http_server or HttpWsServer(80, auth_token=self.config["wsToken"])
        if self.config_path:
            self._load()
        self.http.auth_token = self.config["wsToken"]
        if self.hardware:
            self.apply()

    def _load(self):
        try:
            with open(self.config_path, "r") as handle:
                saved = json.loads(handle.read())
            if isinstance(saved, dict):
                mode = str(saved.get("wifiMode", "off")).lower()
                if mode in ("sta", "ap", "off"):
                    self.config["wifiMode"] = mode
                if isinstance(saved.get("ssid"), str):
                    self.config["ssid"] = saved["ssid"][:64]
                if isinstance(saved.get("password"), str):
                    self.config["password"] = saved["password"][:64]
                if isinstance(saved.get("ble"), bool):
                    self.config["ble"] = saved["ble"]
                if isinstance(saved.get("wsToken"), str) and len(saved["wsToken"].strip()) >= 16:
                    self.config["wsToken"] = saved["wsToken"].strip()[:64]
        except Exception:
            pass

    def _save(self):
        if not self.config_path:
            return
        with open(self.config_path, "w") as handle:
            handle.write(json.dumps(self.config))

    def configure(self, update):
        if not isinstance(update, dict):
            raise ValueError("Expected JSON object")
        next_cfg = dict(self.config)
        if "wifiMode" in update:
            mode = str(update["wifiMode"]).strip().lower()
            if mode not in ("sta", "ap", "off"):
                raise ValueError("Invalid wifiMode")
            next_cfg["wifiMode"] = mode
        if "ssid" in update:
            if not isinstance(update["ssid"], str) or len(update["ssid"]) > 64:
                raise ValueError("Invalid ssid")
            next_cfg["ssid"] = update["ssid"].strip()
        if "password" in update and update["password"] is not None:
            if not isinstance(update["password"], str) or len(update["password"]) > 64:
                raise ValueError("Invalid password")
            next_cfg["password"] = update["password"]
        if "ble" in update:
            if not isinstance(update["ble"], bool):
                raise ValueError("Invalid ble flag")
            next_cfg["ble"] = update["ble"]
        if update.get("rotateToken"):
            next_cfg["wsToken"] = _generate_ws_token(self.uid)
        elif not next_cfg.get("wsToken"):
            next_cfg["wsToken"] = _generate_ws_token(self.uid)

        if next_cfg["wifiMode"] == "sta" and not next_cfg["ssid"]:
            raise ValueError("STA mode requires ssid")
        if next_cfg["wifiMode"] == "ap" and next_cfg["password"] and len(next_cfg["password"]) < 8:
            raise ValueError("AP WPA2 password must be >= 8 chars or empty")

        self.config = next_cfg
        self.http.auth_token = self.config["wsToken"]
        self._save()
        if self.hardware:
            self.apply()

    def _ensure_network_mod(self):
        if self._network is not None:
            return self._network
        try:
            import network
            self._network = network
        except ImportError:
            self._network = None
        return self._network

    def apply(self):
        self.ble.set_enabled(bool(self.config.get("ble", False)))
        net = self._ensure_network_mod()
        mode = self.config.get("wifiMode", "off")
        if net is None:
            self.http.stop()
            return
        try:
            if self._sta is None:
                self._sta = net.WLAN(net.STA_IF)
            if self._ap is None:
                self._ap = net.WLAN(net.AP_IF)
        except Exception:
            self.http.stop()
            return

        if mode == "off":
            self.http.stop()
            for iface in (self._sta, self._ap):
                try:
                    iface.disconnect()
                except Exception:
                    pass
                try:
                    iface.active(False)
                except Exception:
                    pass
            return

        if mode == "sta":
            try:
                self._ap.active(False)
            except Exception:
                pass
            try:
                self._sta.active(True)
                self._sta.connect(self.config["ssid"], self.config.get("password", ""))
            except Exception:
                pass
            self.http.start()
            return

        if mode == "ap":
            try:
                self._sta.disconnect()
            except Exception:
                pass
            try:
                self._sta.active(False)
            except Exception:
                pass
            ap_ssid = self.config["ssid"] or self.ble_name
            pw = self.config.get("password", "")
            try:
                self._ap.active(True)
                if pw:
                    try:
                        self._ap.config(ssid=ap_ssid, password=pw)
                    except TypeError:
                        self._ap.config(essid=ap_ssid, password=pw)
                else:
                    try:
                        self._ap.config(ssid=ap_ssid, security=0)
                    except TypeError:
                        self._ap.config(essid=ap_ssid, security=0)
            except Exception:
                pass
            self.http.start()

    def status(self, include_token=False):
        mode = self.config.get("wifiMode", "off")
        ssid = self.config.get("ssid", "")
        if mode == "ap" and not ssid:
            ssid = self.ble_name
        connected = False
        ip = ""
        if self.hardware:
            iface = self._sta if mode == "sta" else (self._ap if mode == "ap" else None)
            if iface is not None:
                try:
                    is_up = iface.isconnected() if mode == "sta" else iface.active()
                    cfg_ip = iface.ifconfig()[0]
                    if is_up and cfg_ip and cfg_ip != "0.0.0.0":
                        connected = True
                        ip = cfg_ip
                except Exception:
                    pass
            ble_enabled = bool(self.ble.active)
        else:
            ble_enabled = bool(self.config.get("ble", False))
        token = self.config.get("wsToken", "")
        if ip:
            ws_url = ("ws://" + ip + "/ws?token=" + token) if (include_token and token) else ("ws://" + ip + "/ws")
        else:
            ws_url = ""
        out = {
            "wifiMode": mode,
            "connected": connected,
            "ssid": ssid if mode != "off" else "",
            "ip": ip,
            "wsUrl": ws_url,
            "bleEnabled": ble_enabled,
            "bleName": self.ble_name,
        }
        if include_token and token:
            out["wsToken"] = token
        return out

    def step(self, controller):
        if self.ble.active:
            self.ble.step(controller)
        if self.http.server is not None or self.http.clients:
            self.http.step(controller, lambda: self.status(include_token=False))


class Controller:
    def __init__(self, i2c, gate, led=None, uid="unknown", net=None):
        self.i2c = i2c
        self.gate = gate
        self.led = led
        self.uid = uid
        self.net = net if net is not None else WirelessBridge(uid=uid, config_path=None, hardware=False)
        self.errors = []
        self.armed = False
        self.closed = False
        self.tripped = False
        self.trip = 0.1
        self._switch(False)
        self.ina = self._detect()

    def _switch(self, closed):
        self.gate.value(1 if closed else 0)
        self.closed = closed
        if self.led is not None:
            self.led.value(1 if closed else 0)

    def _error(self, code, message):
        if len(self.errors) < 10:
            self.errors.append('{},"{}"'.format(code, message))

    def _register(self, register):
        data = self.i2c.readfrom_mem(INA_ADDRESS, register, 2)
        return (data[0] << 8) | data[1]

    def _detect(self):
        try:
            if self._register(0xFE) != 0x5449:
                return False
            self.i2c.writeto_mem(INA_ADDRESS, 0x00, bytes([INA_CONFIG >> 8, INA_CONFIG & 0xFF]))
            return True
        except OSError:
            return False

    def read(self):
        shunt = self._register(0x01)
        if shunt & 0x8000:
            shunt -= 0x10000
        return self._register(0x02) * 0.00125, shunt * 0.0000025 / SHUNT_OHMS

    def poll(self):
        """Over-current trip; call as often as possible while the switch is closed."""
        if not self.closed:
            return
        try:
            current = self.read()[1]
        except OSError:
            self._switch(False)
            self.tripped = True
            self._error(-310, "Current sensor lost; switch opened")
            return
        if abs(current) > self.trip:
            self._switch(False)
            self.tripped = True
            self._error(-300, "Over-current trip at {:.4f} A; switch opened".format(current))

    def _number(self, text, low, high):
        value = float(text)
        if not low <= value <= high:
            raise ValueError
        return value

    def handle(self, line, wireless=False):
        line = line.strip()
        if not line:
            return None
        command, _, raw_argument = line.partition(" ")
        command = command.upper()
        raw_argument = raw_argument.strip()
        argument = raw_argument.upper()
        try:
            if command == "*IDN?":
                return "Firefly,PicoSwitch,{},{}".format(self.uid, VERSION)
            if command == "*RST":
                self.armed = self.tripped = False
                self._switch(False)
                self.trip = 0.1
            elif command == "*CLS":
                self.errors = []
            elif command == "OUTP":
                if argument in ("OFF", "0"):
                    self.armed = False
                    self._switch(False)
                elif argument in ("ON", "1"):
                    if not self.ina:
                        self._error(-241, "INA226 not detected; output refused")
                    elif self.tripped:
                        self._error(-300, "Over-current trip latched; send OUTP:PROT:CLE")
                    else:
                        self.armed = True
                else:
                    raise ValueError
            elif command == "OUTP?":
                return "1" if self.armed else "0"
            elif command == "VOLT":
                value = self._number(argument, 0, NOMINAL * 1.1)
                if value == 0:
                    self._switch(False)
                elif not self.armed:
                    self._error(-221, "Output not armed")
                elif self.tripped:
                    self._error(-300, "Over-current trip latched")
                else:
                    self._switch(True)
                    self.poll()
            elif command == "VOLT?":
                return "{:.3f}".format(NOMINAL if self.closed else 0)
            elif command == "CURR":
                self.trip = self._number(argument, 0.001, MAX_TRIP)
            elif command == "CURR?":
                return "{:.6g}".format(self.trip)
            elif command == "MEAS?":
                if not self.ina:
                    self._error(-241, "INA226 not detected")
                    return "nan,nan"
                voltage, current = self.read()
                return "{:.4f},{:.6f}".format(voltage, current)
            elif command == "OUTP:PROT:TRIP?":
                return "1" if self.tripped else "0"
            elif command == "OUTP:PROT:CLE":
                if not self.closed:
                    self.tripped = False
            elif command == "SYST:NET:CFG":
                if wireless:
                    self._error(-221, "SYST:NET:CFG requires physical USB serial")
                    return None
                if not raw_argument:
                    raise ValueError
                self.net.configure(json.loads(raw_argument))
            elif command == "SYST:NET:STAT?":
                return json.dumps(self.net.status(include_token=not wireless))
            elif command == "SYST:ERR?":
                return self.errors.pop(0) if self.errors else '0,"No error"'
            else:
                self._error(-113, "Undefined header " + command)
        except ValueError:
            self._error(-222, "Data out of range: " + line[:64])
        except OSError:
            if command == "SYST:NET:CFG":
                self._error(-310, "Filesystem error saving wifi.json")
                return None
            self._switch(False)
            self._error(-310, "Current sensor I/O error; switch opened")
            if command.endswith("?"):
                return "nan,nan" if command == "MEAS?" else "0"
        return None


def main():
    import sys
    import select
    import machine
    from machine import I2C, Pin

    gate = Pin(15, Pin.OUT, value=0)
    try:
        led = Pin("LED", Pin.OUT, value=0)
    except (TypeError, ValueError):
        led = None
    i2c = I2C(0, sda=Pin(4), scl=Pin(5), freq=400000)
    uid = "".join("{:02x}".format(byte) for byte in machine.unique_id())
    bridge = WirelessBridge(uid=uid, config_path="wifi.json", hardware=True)
    controller = Controller(i2c, gate, led, uid, net=bridge)
    poller = select.poll()
    poller.register(sys.stdin, select.POLLIN)
    buffer = ""
    try:
        while True:
            controller.poll()
            bridge.step(controller)
            while poller.poll(0):
                character = sys.stdin.read(1)
                if character in ("\n", "\r"):
                    reply = controller.handle(buffer)
                    buffer = ""
                    if reply is not None:
                        sys.stdout.write(reply + "\n")
                elif len(buffer) < MAX_LINE:
                    buffer += character
            if not bridge.http.clients and not bridge.ble.active:
                poller.poll(1 if controller.closed else 20)
            else:
                poller.poll(1 if controller.closed else 5)
    finally:
        gate.value(0)
        if led is not None:
            led.value(0)
        bridge.http.stop()
        bridge.ble.stop()


if __name__ == "__main__":
    main()
