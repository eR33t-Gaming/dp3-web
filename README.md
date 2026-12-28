# DP3: Repainted — Open-Source WebGPU Digital Paintball

**Play Live:** [https://play.er33t.com/](https://play.er33t.com/) · **License:** [MIT](./LICENSE)

A clean-room, browser-native **Three.js WebGPU** (with automatic **WebGL2** fallback) remake of **Digital Paint: Paintball 2** (originally created by Calrathan, jitspoe, etc), engineered for **eR33t Gaming** to play smoothly on anything from **60 Hz laptops** up to **120 Hz+ / 180 Hz / 360 Hz** high-refresh displays with zero installs.

---

## Highlights

- **Zero-Install Live Drop-In:** Click `DROP IN NOW` and jump into a 64 Hz authoritative binary WebSocket match in seconds — always warmed with 8 tactical bots that smoothly vacate slots 1-for-1 as humans join and auto-spawn overflow rooms at 7/8 capacity.
- **Authentic DP2 Core (`packages/bsp`, `packages/sim`, `packages/bots`):**
  - Clean-room Quake II / DP2 `IBSP v38` parser, brush collider, Lump 7 lightmaps, `func_door` / `func_plat` dynamics, and `.mat` / `.wal` / `.md3` / `.look` loaders.
  - Faithful `jitmove` physics (strafe-jumping, ramp-sliding, crouch-sliding, double-jump ledges, underwater physics) with server-configurable presets (`q2_plus_arena`, `dp2_b48`, `pure_q2`) and rulesets (`classic_dp2_golden`, `q2_un_nerfed`, `dp2_b48_museum`).
  - Full Build-48 marker roster (**PGP, Trracer, Stingray, VM-68, Spyder SE, 68 Carbine, Autococker, Automag**), arcing ballistic paintballs, 1-hit elimination, paint & smoke grenades, pickups, mid-match map voting, and classic modes (**CTF, Center-Flag CTF, Elimination, Pong, KOTH, Siege, TDM**).
- **Inclusive High-Refresh Visual Stack (`apps/client`):**
  - Three.js `WebGPURenderer` (with automatic `WebGL2` fallback for Safari, Firefox, and older GPUs) + TSL PostProcessing with live `[F2]` **Balanced (Esports) / Ultra / Low (Max FPS)** presets — silky at native 60–100 Hz, targeting **120 Hz+** on high-refresh displays, and uncapped **180–360 Hz** on desktop rigs — plus `[F3]` GTAO, `[F4]` optional native-Hz frametime graph, `[F5]` planar ice/water reflections, `[F6]` visor optics & color grading, `[F7]`/`[F8]` per-map look packs, `[F9]` volumetric light beams, and `[F10]` Capture Studio.
  - Persistent BSP-clipped wet clearcoat paint splatters, GPU-instanced paint spray bursts & CO₂ muzzle vapor, animated water/emissive surfaces, procedural Hillaire sky LUT, and 0-frame-lag raw mouse look (`unadjustedMovement: true`).
- **BSP-Aware Acoustic Audio Engine (`apps/client/src/audio`):**
  - Off-thread `acousticWorker` raycasting real BSP surfaces for per-shot early reflections, occlusion, distant echoes, subsonic paintball fly-by whizzes, surface-material footsteps, and zero-clipping mastering DSP.
- **Developer Console & Replays:**
  - Press `~` for the Quake/DP2-style drop-down console (`cvars`, keybinds, custom crosshair editor, server presets, `callvote`) and record/scrub `.dp3demo` client replays.

---

## Quick Start (Standalone — Zero Retail Assets Needed)

Requires **Node.js 22+** (Node 24 recommended).

```bash
npm install
npm run dev
```

Open `http://127.0.0.1:5173` in Chrome or Edge (WebGPU enabled). Open a second tab to watch a bot vacate its slot so both tabs play live together on the built-in clean-room `builtin_speedball` arena.

### Optional: Mounting Real DP2 / DP3-RTX Assets (Strictly Read-Only)

This repository contains **zero retail Digital Paintball 2 / Quake II assets**. If you own a local `pball/` directory (maps, textures, models, env skies, sounds), point `DP3_PBALL_DIR` at it — DP3-Web mounts it strictly **read-only** and streams only allowlisted game assets:

```bash
# Linux / macOS
DP3_PBALL_DIR=/path/to/your/pball npm run dev

# Windows PowerShell
$env:DP3_PBALL_DIR="D:\path\to\your\pball"; npm run dev
```

Optional offline texture cache bakers (output to gitignored `.cache/` directories; requires `ffmpeg` with `libwebp`, and optionally `toktx` for BasisU `.ktx2`):

```bash
node scripts/bake-char-atlas.mjs --pball "$DP3_PBALL_DIR"
node scripts/bake-pbr-cache.mjs --pball "$DP3_PBALL_DIR"
```

---

## Controls

| Key | Action |
|---|---|
| `W A S D` | Move & Quake/DP2 strafe-jump |
| `Space` | Jump / Ledge double-jump / Ramp-slide boost |
| `Ctrl` / `C` / `Shift` | Crouch & DP2 crouch-slide |
| `Left Click` | Fire paintball marker |
| `G` / `H` | Throw Paint Grenade / Smoke Grenade |
| `1` – `8` | Switch Build-48 marker |
| `~` | Toggle Quake/DP2 Developer Console & Crosshair/Cvar controls |
| `F2` | Cycle **Balanced (Esports)** / **Ultra** / **Low (Max FPS)** |
| `F3` – `F6` | Toggle GTAO (`F3`), Shadows (`F4`), Planar Reflections (`F5`), Visor/Grading (`F6`) |
| `F7` / `F8` / `F9` / `F10` | Cycle Look Packs (`F7`/`F8`), Volumetric Beams (`F9`), Capture Studio (`F10`) |
| `Tab` | Live scoreboard (`Humans / Bots / Ping`) |
| `M` | Lobby / Live Map Switcher / Room Browser |

---

## Monorepo Architecture

```text
packages/
  bsp/        # Clean-room Quake II / DP2 IBSP v38 parser, Lump 7 lightmaps, brush collider, builtin_speedball
  sim/        # Authoritative 64 Hz physics (jitmove), markers, ballistics, grenades/smoke, binary codec, presets
  bots/       # BSP navigation graph + tactical CTF/Elimination/KOTH bot AI
apps/
  server/     # 64 Hz binary WebSocket + HTTP telemetry (/api/health, /api/rooms, /api/maps) + read-only asset streamer
  client/     # Three.js WebGPU + TSL renderer, BSP acoustic WebAudio engine, console, HUD, replay studio
deploy/       # Production systemd unit, Apache 2.4 HTTP/2+WSS vhost, operator runbook, 10-map audit
scripts/      # Local dev launcher, offline WebP/KTX2 bakers, deploy readiness & corpus audit tools
tests/        # Vitest unit, physics parity, visual shader, audio acoustics, replay, and deploy smoke suites
```

---

## Verification & Testing

```bash
npm run typecheck   # TypeScript project references across all 5 workspaces
npm test            # Full Vitest suite (physics, BSP, audio, visuals, replay, deploy readiness)
npm run build       # Production Vite client bundle + Node server build
npm run soak        # 64 Hz multi-bot server soak test
```

See [deploy/DEPLOY-PLAY-ER33T.md](./deploy/DEPLOY-PLAY-ER33T.md) for production systemd/Apache and Docker Compose deployment instructions.

---

## License & Attribution

- All source code in this repository is released under the **[MIT License](./LICENSE)**.
- Clean-room tribute to **Digital Paint: Paintball 2** (originally created by **Calrathan, jitspoe, etc**). No proprietary or retail DP2/Quake II map, texture, model, or audio assets are included in this repository.
- Bundled UI fonts (**Inter** and **JetBrains Mono**) are licensed under the SIL Open Font License 1.1; verbatim notices are shipped in `apps/client/public/licenses/`.
