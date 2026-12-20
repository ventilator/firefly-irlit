//! Firefly Local Camera Bridge (`firefly-bridge`)
//!
//! Provides native 16-bit lossless YUY2 camera capture + internal mechanical shutter
//! calibration over `http://127.0.0.1:8765` (with CORS + Private Network Access for
//! `https://infrared.venti.blue/`) and registers the `firefly://` custom URI scheme.

mod calibration;
mod camera;
mod server;
mod uri;

use crate::camera::CameraManager;
use std::path::PathBuf;
use std::sync::Arc;

fn print_help() {
    println!(
        "firefly-bridge {} — Native 16-bit thermal camera & shutter bridge for Firefly\n\
         \n\
         USAGE:\n\
           firefly-bridge [OPTIONS] [firefly://start]\n\
         \n\
         OPTIONS:\n\
           --port <PORT>      Port to listen on (default: 8765)\n\
           --web-dir <DIR>    Optional directory to serve static web UI locally\n\
           --register-uri     Register the firefly:// custom URI scheme and exit\n\
           --no-register      Do not auto-register firefly:// on startup\n\
           -h, --help         Show this help\n",
        server::APP_VERSION
    );
}

fn main() {
    let mut port: u16 = 8765;
    let mut web_dir: Option<PathBuf> = None;
    let mut register_only = false;
    let mut no_register = false;
    let mut args = std::env::args().skip(1);

    while let Some(arg) = args.next() {
        match arg.as_str() {
            "-h" | "--help" => {
                print_help();
                return;
            }
            "--register-uri" => {
                register_only = true;
            }
            "--no-register" => {
                no_register = true;
            }
            "--port" => {
                if let Some(val) = args.next() {
                    port = val.parse().unwrap_or_else(|_| {
                        eprintln!("Invalid port: {val}");
                        std::process::exit(2);
                    });
                }
            }
            "--web-dir" => {
                if let Some(val) = args.next() {
                    web_dir = Some(PathBuf::from(val));
                }
            }
            s if s.starts_with("firefly://") => {
                // Launched via custom URI handler (e.g. firefly://start)
                eprintln!("Launched via custom URI: {s}");
            }
            other => {
                eprintln!("Ignoring unknown argument: {other}");
            }
        }
    }

    if register_only {
        match uri::register_uri_scheme() {
            Ok(msg) => {
                println!("{msg}");
                return;
            }
            Err(err) => {
                eprintln!("URI registration failed: {err}");
                std::process::exit(1);
            }
        }
    }

    if !no_register {
        if let Ok(msg) = uri::register_uri_scheme() {
            eprintln!("{msg}");
        }
    }

    // Single-instance guard: if a bridge is already listening on this port, exit cleanly.
    if uri::is_bridge_running(port) {
        eprintln!("firefly-bridge is already running on 127.0.0.1:{port}.");
        return;
    }

    // Auto-detect sibling `web/` directory when launched from a checkout
    if web_dir.is_none() {
        if let Ok(cwd) = std::env::current_dir() {
            let candidate = cwd.join("web");
            if candidate.join("index.html").is_file() {
                web_dir = Some(candidate);
            }
        }
    }

    let camera = Arc::new(CameraManager::new());
    if let Err(err) = server::run_server(port, web_dir, camera) {
        eprintln!("Server error: {err}");
        std::process::exit(1);
    }
}
