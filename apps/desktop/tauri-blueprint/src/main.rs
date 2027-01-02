// Optional Tauri v2 + Windows WebView2 native shell blueprint.
// Not required to run `apps/desktop/` today (the primary launcher runs directly on Node 22/24 + Edge/Chrome).
// Once `rustup` + `cargo` + Visual Studio C++ Build Tools are installed, initialize a Tauri v2 workspace
// from `apps/desktop/tauri-blueprint/` to ship a signed `.msi` / `.exe` installer with WebView2 Evergreen.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::path::PathBuf;

/// Read-only probe of standard Windows retail `pball/` directories (mirrors `apps/desktop/src/pballDiscovery.ts`).
/// Strictly read-only: never copies, mutates, or bundles retail DP2 assets.
fn probe_pball_candidates() -> Option<(PathBuf, usize)> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(env_dir) = std::env::var("DP3_PBALL_DIR") {
        if !env_dir.trim().is_empty() {
            candidates.push(PathBuf::from(env_dir));
        }
    }
    for std_path in [
        r"C:\Paintball2\pball",
        r"C:\Games\Paintball2\pball",
        r"C:\Program Files (x86)\Paintball2\pball",
    ] {
        candidates.push(PathBuf::from(std_path));
    }

    for dir in candidates {
        let maps_dir = dir.join("maps");
        if let Ok(entries) = std::fs::read_dir(&maps_dir) {
            let bsp_count = entries
                .filter_map(Result::ok)
                .filter(|e| {
                    e.path()
                        .extension()
                        .and_then(|ext| ext.to_str())
                        .map(|ext| ext.eq_ignore_ascii_case("bsp"))
                        .unwrap_or(false)
                })
                .count();
            if bsp_count > 0 {
                return Some((dir, bsp_count));
            }
        }
    }
    None
}

fn main() {
    let _detected_pball = probe_pball_candidates();
    tauri::Builder::default()
        .run(tauri::generate_context!())
        .expect("error while running DP3: Repainted Tauri v2 shell");
}
