//! Custom `firefly://` URI scheme registration and single-instance check.

use std::net::{SocketAddr, TcpStream};
use std::time::Duration;

/// Check whether an instance of `firefly-bridge` is already listening on `127.0.0.1:<port>`.
pub fn is_bridge_running(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    TcpStream::connect_timeout(&addr, Duration::from_millis(250)).is_ok()
}

/// Register the `firefly://` URI scheme for the current user (no admin rights required).
pub fn register_uri_scheme() -> Result<String, String> {
    let exe = std::env::current_exe()
        .map_err(|e| format!("Cannot resolve current executable path: {e}"))?;
    let exe_str = exe
        .to_str()
        .ok_or_else(|| "Executable path is not valid UTF-8.".to_string())?;

    register_platform_uri(exe_str)
}

#[cfg(windows)]
fn register_platform_uri(exe_path: &str) -> Result<String, String> {
    use windows::core::PCWSTR;
    use windows::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_WRITE,
        REG_OPTION_NON_VOLATILE, REG_SZ,
    };

    fn to_wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn set_reg_sz(subkey: &str, name: Option<&str>, value: &str) -> Result<(), String> {
        let subkey_w = to_wide(subkey);
        let mut hkey = HKEY::default();
        let status = unsafe {
            RegCreateKeyExW(
                HKEY_CURRENT_USER,
                PCWSTR(subkey_w.as_ptr()),
                0,
                PCWSTR::null(),
                REG_OPTION_NON_VOLATILE,
                KEY_WRITE,
                None,
                &mut hkey,
                None,
            )
        };
        if status.is_err() {
            return Err(format!("RegCreateKeyExW({subkey}) failed: {status:?}"));
        }
        let name_w = name.map(to_wide);
        let value_w = to_wide(value);
        let bytes = unsafe {
            std::slice::from_raw_parts(value_w.as_ptr() as *const u8, value_w.len() * 2)
        };
        let set_res = unsafe {
            RegSetValueExW(
                hkey,
                match &name_w {
                    Some(w) => PCWSTR(w.as_ptr()),
                    None => PCWSTR::null(),
                },
                0,
                REG_SZ,
                Some(bytes),
            )
        };
        unsafe {
            let _ = RegCloseKey(hkey);
        }
        if set_res.is_err() {
            return Err(format!("RegSetValueExW({subkey}) failed: {set_res:?}"));
        }
        Ok(())
    }

    set_reg_sz("Software\\Classes\\firefly", None, "URL:Firefly Local Bridge")?;
    set_reg_sz("Software\\Classes\\firefly", Some("URL Protocol"), "")?;
    set_reg_sz(
        "Software\\Classes\\firefly\\DefaultIcon",
        None,
        &format!("\"{exe_path}\",0"),
    )?;
    set_reg_sz(
        "Software\\Classes\\firefly\\shell\\open\\command",
        None,
        &format!("\"{exe_path}\" \"%1\""),
    )?;
    Ok(format!(
        "Registered HKCU\\Software\\Classes\\firefly -> \"{exe_path}\" \"%1\""
    ))
}

#[cfg(target_os = "linux")]
fn register_platform_uri(exe_path: &str) -> Result<String, String> {
    use std::fs;
    use std::path::PathBuf;
    use std::process::Command;

    let home = std::env::var("HOME").map_err(|_| "HOME environment variable not set".to_string())?;
    let apps_dir = PathBuf::from(&home).join(".local/share/applications");
    fs::create_dir_all(&apps_dir)
        .map_err(|e| format!("Failed to create {}: {e}", apps_dir.display()))?;
    let desktop_file = apps_dir.join("firefly-bridge.desktop");
    let contents = format!(
        "[Desktop Entry]\nType=Application\nName=Firefly Local Bridge\nExec=\"{exe_path}\" %u\nTerminal=false\nNoDisplay=true\nMimeType=x-scheme-handler/firefly;\n"
    );
    fs::write(&desktop_file, contents)
        .map_err(|e| format!("Failed to write {}: {e}", desktop_file.display()))?;
    let _ = Command::new("xdg-mime")
        .args(["default", "firefly-bridge.desktop", "x-scheme-handler/firefly"])
        .status();
    Ok(format!(
        "Registered {} for x-scheme-handler/firefly",
        desktop_file.display()
    ))
}

#[cfg(target_os = "macos")]
fn register_platform_uri(exe_path: &str) -> Result<String, String> {
    Ok(format!(
        "macOS URI registration is provided via the packaged FireflyBridge.app Info.plist (CFBundleURLSchemes: firefly) pointing to {exe_path}"
    ))
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
fn register_platform_uri(_exe_path: &str) -> Result<String, String> {
    Ok("Custom URI registration not implemented for this OS.".into())
}
