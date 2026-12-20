//! Lightweight HTTP server on 127.0.0.1:8765 with strict CORS + Private Network Access
//! so https://infrared.venti.blue/ can connect directly to the local bridge.

use crate::camera::CameraManager;
use serde::Deserialize;
use serde_json::json;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::thread;
use std::time::Duration;
use tiny_http::{Header, Method, Request, Response, Server, StatusCode};

pub const APP_NAME: &str = "Firefly";
pub const APP_VERSION: &str = "0.4";

const ALLOWED_ORIGINS: &[&str] = &[
    "https://infrared.venti.blue",
    "https://ventilator.github.io",
];

pub fn is_allowed_origin(origin: &str) -> bool {
    if ALLOWED_ORIGINS.iter().any(|&o| o.eq_ignore_ascii_case(origin)) {
        return true;
    }
    origin.starts_with("http://127.0.0.1:")
        || origin == "http://127.0.0.1"
        || origin.starts_with("http://localhost:")
        || origin == "http://localhost"
}

fn cors_headers(origin: Option<&str>) -> Vec<Header> {
    let mut headers = Vec::new();
    if let Some(o) = origin {
        if is_allowed_origin(o) {
            headers.push(Header::from_bytes(&b"Access-Control-Allow-Origin"[..], o.as_bytes()).unwrap());
            headers.push(Header::from_bytes(&b"Vary"[..], &b"Origin"[..]).unwrap());
            headers.push(
                Header::from_bytes(
                    &b"Access-Control-Allow-Methods"[..],
                    &b"GET, POST, OPTIONS"[..],
                )
                .unwrap(),
            );
            headers.push(
                Header::from_bytes(
                    &b"Access-Control-Allow-Headers"[..],
                    &b"Content-Type, Access-Control-Request-Private-Network"[..],
                )
                .unwrap(),
            );
            headers.push(
                Header::from_bytes(
                    &b"Access-Control-Expose-Headers"[..],
                    &b"X-Sequence, X-Camera-Session, X-Calibration-Generation"[..],
                )
                .unwrap(),
            );
            headers.push(
                Header::from_bytes(&b"Access-Control-Allow-Private-Network"[..], &b"true"[..])
                    .unwrap(),
            );
        }
    }
    headers
}

fn add_headers<R: std::io::Read>(mut resp: Response<R>, headers: Vec<Header>) -> Response<R> {
    for h in headers {
        resp = resp.with_header(h);
    }
    resp
}

fn json_response(status: u16, body: serde_json::Value, origin: Option<&str>) -> Response<std::io::Cursor<Vec<u8>>> {
    let bytes = serde_json::to_vec(&body).unwrap_or_else(|_| b"{}".to_vec());
    let mut resp = Response::from_data(bytes)
        .with_status_code(StatusCode(status))
        .with_header(Header::from_bytes(&b"Content-Type"[..], &b"application/json; charset=utf-8"[..]).unwrap())
        .with_header(Header::from_bytes(&b"Cache-Control"[..], &b"no-store"[..]).unwrap());
    resp = add_headers(resp, cors_headers(origin));
    resp
}

fn binary_response(
    status: u16,
    bytes: Vec<u8>,
    extra: Vec<Header>,
    origin: Option<&str>,
) -> Response<std::io::Cursor<Vec<u8>>> {
    let mut resp = Response::from_data(bytes)
        .with_status_code(StatusCode(status))
        .with_header(Header::from_bytes(&b"Content-Type"[..], &b"application/octet-stream"[..]).unwrap())
        .with_header(Header::from_bytes(&b"Cache-Control"[..], &b"no-store"[..]).unwrap());
    resp = add_headers(resp, extra);
    resp = add_headers(resp, cors_headers(origin));
    resp
}

#[derive(Deserialize, Default)]
struct ShutterRequest {
    #[serde(default)]
    quality: String,
}

#[derive(Deserialize)]
struct GainRequest {
    target: String,
    temperature: f64,
}

pub fn run_server(port: u16, web_dir: Option<PathBuf>, camera: Arc<CameraManager>) -> Result<(), String> {
    let addr = format!("127.0.0.1:{port}");
    let server = Server::http(&addr).map_err(|e| format!("Failed to bind {addr}: {e}"))?;
    eprintln!("firefly-bridge listening on http://{addr}");
    if let Some(ref dir) = web_dir {
        eprintln!("Serving static web UI from {}", dir.display());
    }

    for request in server.incoming_requests() {
        let cam = camera.clone();
        let web = web_dir.clone();
        thread::spawn(move || {
            handle_request(request, &cam, web.as_deref());
        });
    }
    Ok(())
}

fn extract_origin(req: &Request) -> Option<String> {
    req.headers()
        .iter()
        .find(|h| h.field.equiv("Origin"))
        .map(|h| h.value.as_str().to_string())
}

fn read_body_string(req: &mut Request) -> String {
    let mut body = String::new();
    let _ = req.as_reader().read_to_string(&mut body);
    body
}

fn parse_query_u64(url: &str, key: &str) -> u64 {
    let Some((_, query)) = url.split_once('?') else {
        return 0;
    };
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == key {
                return v.parse::<u64>().unwrap_or(0);
            }
        }
    }
    0
}

fn handle_request(mut req: Request, camera: &CameraManager, web_dir: Option<&Path>) {
    let origin = extract_origin(&req);
    let origin_ref = origin.as_deref();
    let url = req.url().to_string();
    let path = url.split('?').next().unwrap_or("/");

    if *req.method() == Method::Options {
        let mut resp = Response::empty(StatusCode(204));
        resp = add_headers(resp, cors_headers(origin_ref));
        let _ = req.respond(resp);
        return;
    }

    let resp = match (req.method(), path) {
        (Method::Get, "/api/status") => {
            let st = camera.status();
            json_response(
                200,
                json!({
                    "application": { "name": APP_NAME, "version": APP_VERSION },
                    "bridge": "rust",
                    "nativeAvailable": st.native_available,
                    "nativeRunning": st.native_running,
                    "simulated": st.simulated,
                    "camera": st.camera_name,
                    "shutterSupported": st.shutter_supported,
                    "badPixelCount": st.bad_pixel_count,
                    "gainReady": st.gain_ready,
                    "session": st.session_id,
                    "calibrationGeneration": st.calibration_generation,
                }),
                origin_ref,
            )
        }
        (Method::Post, "/api/native/start") => match camera.start_native() {
            Ok(()) => json_response(200, json!({ "ok": true }), origin_ref),
            Err(err) => json_response(500, json!({ "error": err }), origin_ref),
        },
        (Method::Post, "/api/virtual/start") => match camera.start_virtual() {
            Ok(()) => json_response(200, json!({ "ok": true }), origin_ref),
            Err(err) => json_response(500, json!({ "error": err }), origin_ref),
        },
        (Method::Post, "/api/stop") => {
            camera.stop();
            json_response(200, json!({ "ok": true }), origin_ref)
        }
        (Method::Post, "/api/restart") => {
            camera.stop();
            json_response(200, json!({ "ok": true }), origin_ref)
        }
        (Method::Get, "/api/frame") => {
            let after = parse_query_u64(&url, "after");
            match camera.next_frame(after, Duration::from_secs(5)) {
                Ok(pkt) => {
                    let mut bytes = Vec::with_capacity(pkt.corrected.len() * 2);
                    for v in pkt.corrected {
                        bytes.extend_from_slice(&v.to_le_bytes());
                    }
                    let extra = vec![
                        Header::from_bytes(&b"X-Sequence"[..], pkt.sequence.to_string().as_bytes()).unwrap(),
                        Header::from_bytes(&b"X-Camera-Session"[..], pkt.session_id.to_string().as_bytes()).unwrap(),
                        Header::from_bytes(
                            &b"X-Calibration-Generation"[..],
                            pkt.calibration_generation.to_string().as_bytes(),
                        )
                        .unwrap(),
                    ];
                    binary_response(200, bytes, extra, origin_ref)
                }
                Err(err) => json_response(503, json!({ "error": err }), origin_ref),
            }
        }
        (Method::Get, "/api/badpixels") => {
            let mask = camera.bad_pixels();
            binary_response(200, mask, vec![], origin_ref)
        }
        (Method::Get, "/api/temperature") => match camera.temperature_preview() {
            Ok(temps) => {
                let mut bytes = Vec::with_capacity(temps.len() * 4);
                for v in temps {
                    bytes.extend_from_slice(&v.to_le_bytes());
                }
                binary_response(200, bytes, vec![], origin_ref)
            }
            Err(err) => json_response(503, json!({ "error": err }), origin_ref),
        },
        (Method::Post, "/api/calibration/shutter") => {
            let body = read_body_string(&mut req);
            let parsed: ShutterRequest = serde_json::from_str(&body).unwrap_or_default();
            match camera.trigger_shutter(&parsed.quality) {
                Ok(()) => json_response(200, json!({ "ok": true }), origin_ref),
                Err(err) => json_response(500, json!({ "error": err }), origin_ref),
            }
        }
        (Method::Post, "/api/calibration/gain") => {
            let body = read_body_string(&mut req);
            match serde_json::from_str::<GainRequest>(&body) {
                Ok(g) => match camera.capture_gain_target(&g.target, g.temperature) {
                    Ok((gain_ready, valid_percent)) => json_response(
                        200,
                        json!({ "ok": true, "gainReady": gain_ready, "validPercent": valid_percent }),
                        origin_ref,
                    ),
                    Err(err) => json_response(400, json!({ "error": err }), origin_ref),
                },
                Err(err) => json_response(400, json!({ "error": format!("Invalid JSON: {err}") }), origin_ref),
            }
        }
        (Method::Get, p) if !p.starts_with("/api/") => {
            if let Some(root) = web_dir {
                serve_static_file(root, p)
            } else {
                json_response(
                    200,
                    json!({
                        "application": { "name": APP_NAME, "version": APP_VERSION },
                        "status": "Firefly Local Bridge is running. Open https://infrared.venti.blue/ in Chrome or Edge."
                    }),
                    origin_ref,
                )
            }
        }
        _ => json_response(404, json!({ "error": "Not found" }), origin_ref),
    };

    let _ = req.respond(resp);
}

fn serve_static_file(root: &Path, url_path: &str) -> Response<std::io::Cursor<Vec<u8>>> {
    let rel = url_path.trim_start_matches('/');
    let rel = if rel.is_empty() { "index.html" } else { rel };
    if rel.contains("..") || rel.contains('\\') {
        return Response::from_string("Forbidden").with_status_code(StatusCode(403));
    }
    let full = root.join(rel);
    match fs::read(&full) {
        Ok(data) => {
            let mime = match full.extension().and_then(|e| e.to_str()).unwrap_or("") {
                "html" => "text/html; charset=utf-8",
                "js" | "mjs" => "application/javascript; charset=utf-8",
                "css" => "text/css; charset=utf-8",
                "json" => "application/json; charset=utf-8",
                "wasm" => "application/wasm",
                "png" => "image/png",
                "webp" => "image/webp",
                "jpg" | "jpeg" => "image/jpeg",
                "svg" => "image/svg+xml",
                "gz" => "application/gzip",
                _ => "application/octet-stream",
            };
            Response::from_data(data)
                .with_header(Header::from_bytes(&b"Content-Type"[..], mime.as_bytes()).unwrap())
                .with_header(Header::from_bytes(&b"Cache-Control"[..], &b"no-store"[..]).unwrap())
        }
        Err(_) => Response::from_string("Not found").with_status_code(StatusCode(404)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn origin_allowlist_checks() {
        assert!(is_allowed_origin("https://infrared.venti.blue"));
        assert!(is_allowed_origin("https://ventilator.github.io"));
        assert!(is_allowed_origin("http://127.0.0.1:8765"));
        assert!(is_allowed_origin("http://localhost:3000"));
        assert!(!is_allowed_origin("https://evil.example.com"));
        assert!(!is_allowed_origin("http://infrared.venti.blue"));
    }

    #[test]
    fn cors_headers_include_pna_and_expose_headers() {
        let headers = cors_headers(Some("https://infrared.venti.blue"));
        let names: Vec<String> = headers
            .iter()
            .map(|h| h.field.as_str().as_str().to_lowercase())
            .collect();
        assert!(names.contains(&"access-control-allow-origin".to_string()));
        assert!(names.contains(&"access-control-allow-private-network".to_string()));
        assert!(names.contains(&"access-control-expose-headers".to_string()));
    }
}
