# DP3: Repainted — Open-Source WebGPU Digital Paintball

**Play Live:** [https://play.er33t.com/](https://play.er33t.com/) · **License:** [MIT](./LICENSE)

A clean-room, browser-native **Three.js WebGPU** (with automatic **WebGL2** fallback) remake of **Digital Paint: Paintball 2** (originally created by Calrathan, jitspoe, etc), engineered for **eR33t Gaming** to run smoothly from **60 Hz laptops** up to **120 Hz+ / 180 Hz / 360 Hz** high-refresh displays with zero installs.

---

## Highlights

- **Play in the browser.** Click `Play Now` to join a 64 Hz match. Players replace bots as they join. The server opens additional rooms as needed, and the client retries brief disconnects.
- **38 arenas and 8 game modes**
  - Full clean-room Quake II / DP2 `IBSP v38` parser, brush collider, Lump 7 lightmaps, `func_door` / `func_plat` / `func_breakable` / `trigger_push` dynamics, and `.mat` / `.wal` / `.md3` / `.iqm` / `.look` loaders.
  - The full catalog includes 37 classic DP2 maps and the standalone `builtin_speedball` arena. The featured rotation includes `pbcup`, `blitz`, `castle1`, `shazam33`, `midnight`, `midnight2`, `propaint1`, `pbcup_sassault`, `airtime`, `shazam44`, `kaos` and `italy`.
  - **8 Classic & Competitive Modes:** **CTF** (2-Team, 4-Team & Center-Flag), **Elimination**, **1v1 Duel**, **Instagib**, **KOTH**, **TDM**, **Siege**, and **Pong**, with mid-match map voting and snappy 6-minute public pacing.
- **Verified DP2 Movement & Ballistics (`packages/sim`):**
  - Faithful `jitmove` physics: 45.55u single jumps, crate/bunker double-jumps, 45° ramp-boosts, speedball crouch-sliding, `jitwaterjump` moat exits, and 3-2-1 breakout countdowns across `q2_plus_arena`, `dp2_b48`, and `pure_q2` physics presets + `classic_dp2_golden`, `q2_un_nerfed`, and `dp2_b48_museum` rulesets.
  - Full Build-48 marker roster (**PGP, Trracer, Stingray, VM-68, Spyder SE, 68 Carbine, Autococker, Automag**), arcing ballistic paintballs, 1-hit elimination, cookable bank-shot paint grenades, volumetric smoke grenades, dropped gear pickups, and CO₂ tank swaps.
- **Public CTF.** Capturing earns 5 points and play continues. A wipe ends the round and pays 1 point plus 3 per enemy flag still held. Public matches default to 25 points or six minutes. Scrim scoring stays separate.
  - A tag lasts until the next round or the arena timer expires. Blitz uses 10 seconds, PBCup, Airtime and Castle1 use 30, Propaint2 uses 45 and 2Fort5 uses 60. See [the arena list](packages/sim/src/presets.ts).
  - `hand 0` fires from the right, `hand 1` from the left and `hand 2` from the center with the marker hidden. Refresh an older tab to use the new offsets.
- **Adaptive Human-Paced Bots (`packages/bots`):**
  - Single-component BSP navgraphs (`navGraph.ts`) with water-moat swim-outs, 45° ramp climbing, and `< 0.15 ms/tick` 8-bot AI budget.
  - Turn acceleration, braking and tracking use a [small offline fit](packages/bots/tools/fitLook.mjs) to first-person demo motion. Navigation and tactics still run locally at 64 Hz. No player recording, model service or inference API is required in play.
  - The server defaults to adaptive difficulty. Set `SV_BOT_SKILL` or `DP3_BOT_SKILL` to `easy`, `normal`, `pro` or `adaptive`. Room and scrim creation messages can override the default with `botSkill`. The browser console has no `sv_bot_skill` command.
- **Hero WebGPU Visuals & Inclusive 60–360 Hz Pacing (`apps/client`):**
  - Three.js `WebGPURenderer` (with automatic `WebGL2` fallback for Safari, Firefox, and older GPUs) + `[F2]` **Balanced (Esports) / Ultra / Low (Max FPS)** presets, `[F3]` GTAO, `[F4]` native-Hz frametime sparkline, grounded contact shadows, bone-tracked jersey splats, smaller BSP-clipped hits that fade to keep lanes readable, DP2 visor splatters & wipe (`R`), feathered CO₂ muzzle vapor, and per-map Look Packs.
  - **Hero WebGPU Armory & 3D Gun Bench** with 8 CNC markers, anodized finishes, and classic `hand` viewmodel handedness (`Right / Left / Hidden`).
  - Zero-GC 64 Hz → 180–360 Hz Cubic Hermite remote-player interpolation (`remoteInterp.ts`) tuned for real `40–110 ms` internet ping, jitter, and packet-loss smoothing.
- **BSP-Aware Acoustic Audio Engine (`apps/client/src/audio`):**
  - Off-thread `acousticWorker` raycasting real BSP geometry for per-shot early reflections, wall occlusion, distant canyon echoes, subsonic paintball fly-by whizzes, surface-material footsteps, 3D map soundscapes, and zero-clipping mastering DSP.
- **Demo Theater 2.0, Solo Practice, Scrims & Community Tools:**
  - **Demo Theater 2.0:** Record `.dp3demo` matches or load classic Quake II / DP2 `.dm2` demos with full 3D spatial sound, Free Cam / 1st-Person / 3rd-Person views, timeline scrubbing, and shareable `&pov=` moment URLs.
  - **Solo Practice Mode:** Live 3D ballistic grenade arcs, `K`/`L` jump checkpoints, and instant movement/nade warmup.
  - **Private Scrims and spectating.** An invite link or code grants access to the room. Keep it within your team. Spectators can use free cam or follow a player. The mobile layout tests simulate Pixel 11 portrait and landscape viewports.
  - **Public stats.** `/api/live-status` lists public rooms and counts only those rooms. `/api/stats/summary` aggregates public matches. Private results remain in server storage and are excluded from public history, detail pages and rankings.
  - **Weapon accuracy.** Each weapon's `shotsFired` includes historical shots. Only shots with recorded per-weapon hit counts contribute to `measuredShots` and the accuracy percentage. When no shots were measured, `accuracyPct` is `null`.
  - **Match review.** Inspect 32×32 post-match heatmaps or enable playtest telemetry with `?playtest=1` or `cl_playtest_hud 1`.

---

## Quick Start (Standalone — Zero Retail Assets Needed)

Requires **Node.js 22+** (Node 24 recommended).

```bash
npm install
npm run dev
```

Open `http://127.0.0.1:5173` in Chrome or Edge (WebGPU enabled, or any modern WebGL2 browser). Open a second tab to watch a bot vacate its slot so both tabs play live together on the built-in clean-room `builtin_speedball` arena.

### Optional: Mounting Real DP2 / DP3-RTX Assets (Strictly Read-Only)

This repository contains **zero retail Digital Paintball 2 / Quake II assets**. If you own a local `pball/` directory (maps, textures, models, env skies, sounds), point `DP3_PBALL_DIR` at it — **DP3: Repainted** mounts it strictly **read-only** and streams only allowlisted game assets:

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

## Default Controls & Console

All binds, mouse sensitivity, Invert Mouse (`m_invert` / `m_pitch`), Toggle Crouch (`cl_toggle_crouch`), Viewmodel Hand (`hand 0|1|2`), and Crosshair Studio settings persist automatically in your browser and export cleanly to `autoexec.cfg` from the **Controls** menu.

| Key | Action |
|---|---|
| `W A S D` | Move & Quake/DP2 strafe-jump |
| `Space` / `RMB` / `MWheelDown` | Jump / Ledge double-jump / Ramp-slide boost |
| `Ctrl` / `C` | Crouch & DP2 crouch-slide (Hold or Toggle via `cl_toggle_crouch`) |
| `Left Click` | Fire paintball marker |
| `R` / `F` | Wipe paint off visor / Inspect marker |
| `G` / `H` | Cook & throw Paint Grenade / Throw Smoke Grenade |
| `1` – `8` | Switch Build-48 marker slot |
| `J` / `B` / `N` | Drop flag / Drop marker / Swap CO₂ tank |
| `K` / `L` | Solo Practice: Save / Load jump checkpoint |
| `Y` / `U` | All chat / Team chat |
| `V` (hold) | Team voice in multiplayer. While spectating, tap to switch camera view. |
| `Tab` | Live scoreboard (`Humans / Bots / Ping / Mode`) |
| `M` / `Esc` | Lobby / Map Vault / Armory / Scrims / Demo Theater |
| `~` | Developer console for settings and key bindings |
| `F2` / `F3` / `F4` | Cycle Quality Preset / Toggle GTAO / Toggle Native-Hz Frametime Graph |
| `F5` / `F6` | Vote Yes / Vote No |
| `F8` / `F9` / `F10` | Record Clip / Screenshot / Toggle Clean HUD |

### Team voice

Hold **V** to talk. Allow microphone access when prompted and look for **TEAM · You**. If the browser takes focus for permission, return to the match and hold the key again. Releasing the key, leaving gameplay, changing teams or losing focus closes the microphone. Joining a match never opens it.

- **Settings → Display & Audio** has push-to-talk, listen-only and off modes, incoming volume and mute buttons for individual teammates.
- **Settings → Controls & Crosshair** lets you rebind Team Voice to a key or mouse button. The console equivalent is `bind v +voicerecord`.
- Only teammates in the same live match can hear you. Voice pauses while spectating, watching a demo or playing solo. The server relays audio over the match connection and keeps it out of snapshots, demos and match history.

Use HTTPS or localhost with a browser that supports microphone input and AudioWorklet. See [deployment checks](deploy/DEPLOY-PLAY-ER33T.md) for the microphone policy.

### Field Medals

[Listen to all 14 calls](https://play.er33t.com/medals/) in a sample case without joining a game. A direct link like [Perfect](https://play.er33t.com/medals/#perfect) starts on that medal. Audio waits for a tap and the sample leaves your real case untouched.

Open **Medals** in the lobby or pause menu. Pick a badge to see its rule, hear its call or track it for your next game. The medal row on the match results opens the same case.

- Tag different opponents in one life with at most two seconds between tags. Two earn **Double Kill**, three **Triple Kill**, four **Overkill** and five or more **Mega Kill**. Only the highest tier counts. A repeat opponent cannot extend a chain. Streaks reward 8, 15 and 25 tags in one life with **Killing Spree**, **Rampage** and **Unstoppable**.
- **Perfect** takes three different eliminations with your first three balls. **Marksman** requires a mask hit from at least 1,280 map units away. Earn **Reversal** by hitting your attacker’s mask with your last ball at least 0.15 seconds after they tag you. **Shutdown** ends a streak of eight or more.
- Stop the carrier of your flag or the neutral flag and recover that drop yourself within two seconds for **Interception**. Tag two different defenders while carrying the flag and capture it on that run for **Breakthrough**. Win a wipe as the last teammate alive with at least two solo tags for **Last Stand**.
- **Highlights** keeps doubles silent and leaves nine seconds between calls unless you earn a higher exceptional medal. **All medals** includes doubles. **Off** silences match calls. Preview any medal in the case. Team voice takes priority.
- The server awards medals without changing the score. Multiplayer counts, best chain and the tracked goal stay in this browser. Solo practice, warmups, watching and replays don't add to the collection.

---

## Monorepo Architecture

```text
packages/
  bsp/        # Clean-room Quake II / DP2 IBSP v38 parser, Lump 7 lightmaps, brush collider, builtin_speedball
  sim/        # Authoritative 64 Hz physics (jitmove), markers, ballistics, dynamics, 8 modes, binary codec, presets
  bots/       # Extracted BspNavGraph (navGraph.ts), adaptive tactical bots (tacticalBehaviors.ts, modeBehaviors.ts, botBrain.ts)
apps/
  server/     # 64 Hz binary WebSocket, 38-map read-only vault streamer, scrims, match analytics, persistent leaderboard store
  client/     # Three.js WebGPU/WebGL2 renderer, Hero Armory, BSP acoustic audio, Demo Theater 2.0, Practice, Console & HUD
deploy/       # Production systemd unit, Apache 2.4 HTTP/2+WSS vhost, operator runbook
scripts/      # Local dev launcher, offline WebP/KTX2 bakers, deploy readiness & corpus audit tools
tests/        # 53+ Vitest suites (physics parity, Top-12 nav audits, high-ping interp, audio, visuals, replay, security)
```

---

## Verification & Testing

```bash
npm run typecheck   # TypeScript project references across all 5 workspaces
npm test            # Full Vitest suite (physics, BSP, bots, high-ping interp, audio, visuals, replay)
npm run build       # Production Vite client bundle + Node server build
npm run soak        # 64 Hz multi-bot server soak test
```

See [deploy/DEPLOY-PLAY-ER33T.md](./deploy/DEPLOY-PLAY-ER33T.md) for production systemd/Apache and Docker Compose deployment instructions.

---

## License & Attribution

- All source code in this repository is released under the **[MIT License](./LICENSE)**.
- Clean-room tribute to **Digital Paint: Paintball 2** (originally created by **Calrathan, jitspoe, etc**). No proprietary or retail DP2/Quake II map, texture, model, or audio assets are included in this repository.
- Bundled UI fonts **Inter**, **JetBrains Mono**, **Chakra Petch** and **Space Grotesk** use the SIL Open Font License 1.1. See the notices in `apps/client/public/licenses/`.
