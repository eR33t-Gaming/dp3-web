# DP3: Repainted — Standalone Windows Desktop Client (`apps/desktop`)

Zero-bloat, immediately runnable Windows desktop launcher & standalone game shell for **DP3: Repainted** (`https://play.er33t.com`), requiring **zero Rust**, **zero Electron 250 MB downloads**, and **zero retail assets in git**.

It launches DP3 inside a dedicated, chromeless Chromium/Edge standalone game window (`--app=`) backed by an isolated profile directory, high-refresh WebGPU compositor flags, strictly read-only local `pball/` auto-discovery, one-click private scrim joining, and a built-in local 64 Hz LAN / offline practice host bridge.

---

## Why This Architecture?

| Pain Point in Regular Browser Tabs | How `apps/desktop` Solves It |
|---|---|
| Browser tabs, address bar, Edge sidebar, extensions & accidental `Ctrl+W` | Launches in dedicated `--app=` standalone game window with extensions, sync, sidebar, and background throttling disabled |
| Clearing Edge/Chrome cookies logs out your 30-day Discord callsign (`__Host-dp3`) | Isolated `--user-data-dir` under `%LOCALAPPDATA%\DP3-Repainted\profile` keeps `__Host-dp3` & DP3 binds separate from daily browsing |
| Desktop 120–360 Hz frame caps / background throttling | Enables WebGPU (`--enable-unsafe-webgpu`) + unlocked frame pacing (`--disable-frame-rate-limit --disable-gpu-vsync`) by default (pass `--vsync` for locked laptop VSync) |
| Manually typing `DP3_PBALL_DIR` for local LAN / offline practice | Automatically probes & validates local `pball/` directories **strictly read-only** and spawns `@dp3/server` + local HTTP/WS proxy with clean teardown on exit |
| Pasting scrim invites safely | Strict URL & scrim code sanitizer allowlists `https://play.er33t.com`, `127.0.0.1`/`localhost`, and private RFC 1918 LAN IPs only (zero command/flag injection) |
| Zero extra build toolchain | Runs right now on Windows with Node 22/24 + already-installed Microsoft Edge (or Chrome/Brave), while keeping a ready-to-drop-in Tauri v2 + WebView2 packaging blueprint |

---

## Quick Start (Windows PowerShell / Command Prompt)

### 1. Check Installed Runtimes & Local `pball/` Mounts (Read-Only)

```powershell
npm run desktop -- doctor
```

Detects Microsoft Edge (`msedge.exe`), Google Chrome (`chrome.exe`), Brave, Edge **WebView2 Evergreen Runtime**, and probes local `pball/` folders in priority order without modifying a single file.

### 2. Launch Live `play.er33t.com` (One Command)

```powershell
# Default: play.er33t.com, unlocked FPS, WebGPU enabled, isolated Discord session profile
npm run desktop -- live

# Direct map/mode + netgraph + Blitz Open dusk lighting + fullscreen
npm run desktop -- live --map blitz --mode ctf --netgraph --blitz-open dusk --fullscreen

# Dry-run (prints exact sanitized URL, profile dir, and Chromium flags without opening a window)
npm run desktop -- live --map airtime --netgraph --dry-run
```

### 3. Join a Private Scrim (Invite URL or Scrim Code)

```powershell
# Paste full invite URL from Discord/teammate
npm run desktop -- scrim "https://play.er33t.com/?scrim=er33t-vs-dop"

# Or bare scrim code / LAN host invite URL
npm run desktop -- scrim er33t-vs-dop --netgraph
npm run desktop -- scrim "http://192.168.1.42:27955/?scrim=lan-cup"
```

### 4. Host Local LAN / Offline Practice (Read-Only `pball/`)

```powershell
# Starts local 64 Hz @dp3/server with auto-detected read-only DP3_PBALL_DIR
# Serves compiled apps/client/dist (or Vite dev fallback) and tears everything down on window close
npm run desktop -- local --map pbcup --practice

# Allow teammates on the same Wi-Fi/LAN to connect (binds proxy on 0.0.0.0:27955)
npm run desktop -- local --lan --bot-skill pro
```

### 5. Open the Interactive Desktop Launcher Hub

```powershell
npm run desktop -- launcher
# Or double-click / run directly:
apps\desktop\bin\dp3-desktop.cmd launcher
```

Spins up a loopback-only (`127.0.0.1`) launcher window with live `pball/` & runtime diagnostics and one-click Live, Scrim, and Local LAN launch cards.

---

## Create a Windows Desktop Shortcut (`.lnk`)

Always preview first with `--dry-run` (writes **zero** files):

```powershell
# Preview shortcut plan without creating any file
npm run desktop:shortcut -- --dry-run

# Create Desktop shortcut for live play.er33t.com (with netgraph & fullscreen)
npm run desktop:shortcut -- --name "DP3 Repainted" --netgraph --fullscreen

# Create Desktop shortcut for the interactive Launcher Hub
npm run desktop:shortcut -- --name "DP3 Launcher" --shortcut-profile launcher

# Direct PowerShell script dry-run
pwsh -NoProfile -NonInteractive -File apps\desktop\scripts\create-shortcut.ps1 -DryRun
```

---

## Strictly Read-Only `pball/` Auto-Discovery

The launcher checks the following locations in order and selects the first readable directory containing at least one `.bsp` map under `maps/`:

1. `--pball-dir <path>` CLI override
2. `DP3_PBALL_DIR` environment variable
3. `C:\Paintball2\pball`
4. `C:\Games\Paintball2\pball`
5. `C:\Program Files (x86)\Paintball2\pball`
6. `C:\Users\mrhed\Sandbox\DP3\DP3-RTX-main\Q2RTX\pball` (and repo-relative `../DP3/DP3-RTX-main/Q2RTX/pball`)

**Read-only guarantee:** `pballDiscovery.ts` uses only `statSync`, `accessSync(R_OK)`, and `readdirSync`. It **never** creates, copies, extracts, or writes retail DP2 files. When no retail `pball/` is found, local mode runs cleanly on the built-in clean-room `builtin_speedball` arena.

---

## Input, Esc & Pointer-Lock Ergonomics

- **Why `--app=` feels cleaner than a browser tab:** No tab bar, bookmarks bar, Edge sidebar (`--disable-features=msEdgeSidebarV2,EdgeCollections`), or extension popups competing for focus; `Ctrl+W` still closes the window if explicitly pressed, but there are no adjacent tabs to accidentally click during flick shots.
- **`Esc` vs `M` in-match:** Chromium intentionally reserves `Esc` (or hold-`Esc` in Keyboard Lock) as a user-safety escape hatch from Pointer Lock. Press **`M`** to open/close the DP3 Lobby, Map Vault, Armory, and Settings cleanly without fighting browser pointer-lock cooldowns; press **`Esc`** once whenever you intentionally want your Windows cursor back.
- **Multi-monitor rigs & high-DPI laptops:** Launch with `--fullscreen` (or press `F11` in the window) to prevent cursor drift onto adjacent monitors. Pass `--raw-dpi` (`--force-device-scale-factor=1`) on 125%–150% scaled Windows laptops for crisp 1:1 native pixel rendering.
- **High-refresh (120–360 Hz) vs 60 Hz laptops:** `--fps-unlock` (`--disable-frame-rate-limit --disable-gpu-vsync`) is enabled by default for lowest click-to-photon latency. Laptop players who prefer lower thermals/fan noise can pass `--vsync` (`--no-fps-unlock`).
- **GPU Backend override:** Default lets Chromium pick optimal Dawn/ANGLE (`auto`). If a driver prefers explicit ANGLE selection, pass `--gpu-backend d3d11`, `--gpu-backend d3d11on12`, or `--gpu-backend vulkan`.

---

## Security Boundaries

- **Zero shell execution:** All browser, server, Vite, and PowerShell child processes are launched via `spawn(..., { shell: false })` or `execFile` with explicit typed argument arrays — never string-concatenated command lines.
- **Strict origin allowlist:** Only `https://play.er33t.com`, loopback (`127.0.0.1` / `localhost`), and private RFC 1918 LAN IPv4 addresses (`10.x.x.x`, `172.16-31.x.x`, `192.168.x.x`) are accepted. Dangerous URI schemes (`javascript:`, `file:`, `data:`, `edge:`, `chrome:`, `ms-msdt:`), external/lookalike domains, link-local metadata IPs (`169.254.x.x`), URL credentials, path traversal (`..` / `%2e%2e`), control characters, quotes, shell metacharacters, and leading `-` flag injections are rejected before any URL or argument array is built.
- **Loopback Launcher Hub hardening:** `--launcher` binds strictly to `127.0.0.1`, verifies loopback `Host`/`Origin` headers, sets a nonce-based `Content-Security-Policy`, and requires a random per-session `X-DP3-Launcher-Token` header on `POST /api/launcher/launch`.

---

## Packaging & Tauri v2 + WebView2 Native Roadmap

When Rust (`rustup` / `cargo`) and Visual Studio C++ Build Tools are installed on a release-signing PC, [`apps/desktop/tauri-blueprint/`](./tauri-blueprint/) provides a ready-to-wire **Tauri v2** native Windows shell (`tauri.conf.json`, `Cargo.toml`, `src/main.rs`) targeting the Windows **Edge WebView2 Evergreen Runtime** (already detected by `npm run desktop -- doctor`):

1. **Single signed `.msi` / `.exe` installer** (~6–10 MB using system WebView2 instead of shipping a 250 MB Electron runtime).
2. **Native Win32 Raw Input / `ClipCursor` / `WM_INPUT` hook option:** Allows true native `Esc` menu routing without Chromium's pointer-lock cooldown banner.
3. **Custom `dp3://scrim/<slug>` protocol handler:** Lets Discord links open scrims directly into the standalone Windows client in one click.
4. **Embedded read-only `pball/` probe & optional bundled local server sidecar:** Reuses the exact same read-only `pball/` discovery rules defined in `src/pballDiscovery.ts`.
