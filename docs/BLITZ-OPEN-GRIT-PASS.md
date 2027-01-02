# Blitz Open — Grit & Competitive Readability Polish Spec

Surgical, line-referenced implementation checklist grounded in `#paintball` feedback on `2027-01-01-dp3-blitz-remaster` and a complete read-only forensic audit of `apps/client/src/render/blitzOpen/*`, `blitz.bsp` (`3,344` faces, bounds `[-1088, -864, -264]..[1088, 864, 576]`), `apps/client/src/render/paintVfx.ts`, and `apps/client/src/visuals/bspDecalClipper.ts`.

> **Sequencing & Zero-Conflict Guardrail:** Codex's `feat/blitz-brand` branch is actively modifying `apps/client/src/render/blitzOpen/{cover,graphics,net,rigging}.ts` on `ae36415`. Execute this checklist on a fresh branch **immediately after `feat/blitz-brand` merges** so branding anchor layouts in `cover.ts` and `graphics.ts` are preserved cleanly with zero merge conflicts.

---

## 0. Forensic Baseline (`blitz.bsp` & Current `blitzOpen/` Architecture)

Verified directly against mounted `blitz.bsp` (`Q2_TO_M = 1/32`, playing floor `y = -0.25m`, `root.position.y = -0.25` in `index.ts:47`):

| Arena Element | BSP Texture / Entity | World Coords (Three.js metres: `x, y, z`) | Current `blitzOpen` File & Handler |
| :--- | :--- | :--- | :--- |
| Playing Turf | `pball/pb_gras2` (`476` faces) | `x ∈ [-24, 24]`, `z ∈ [-18.5, 18.5]`, `y = -0.25` | `turf.ts:227-248` (`pitch()`, `1536×1184` canvas, `density = 32`) |
| Team 1 / Team 2 Spawns | `20` spawn points (`10` Red, `10` Blue) | Red `x = -22.5, z ∈ [-13.5, 13.5]`; Blue `x = +22.5, z ∈ [-13.5, 13.5]` | BSP entities (NEVER mutate) |
| Center Flag & Base Pads | `flag_0` + `r_metal1` / `b_metal1` | Flag `[0, 0.5, 0]`; metal pads `x ∈ [-1.25, 1.25], z ∈ [-1.25, 1.25]` | `turf.ts:132-141` (center rings `r = 1.51m` & `3.9m`), `index.ts:151` (`lacquer`) |
| Starting Walls | `brick1_1` (Red) / `brick2_1` (Blue) + `grave03_4` top caps | `x ∈ [±18.5, ±19.5]`, `z ∈ [-14.5, 14.5]`, `y ∈ [-0.25, 2.09]` | `cover.ts:6-94` (`padding()`, `1024×336`), `index.ts:135` (`grave03_4`) |
| Corner Bunker Barrels | `r_brl1` / `b_brl1` + `r_brt1` / `b_brt1` lids | `x ∈ [±10.06, ±11.19]`, `z ∈ [±15.9, ±17.1]`, `y ∈ [0, 1.25]` | `cover.ts:96-117` (`roadCase()`, `512×512`), `index.ts:150` (`lacquer`) |
| Glass Shield Bunkers | `glass1` (`363` faces), `wood1_1` frames, `uwall1_4` top caps, `[rb]_wood1` planks | Wing walls `x ∈ [±15.0, ±15.8]`, sideline walls `x ∈ [±8.0, ±9.0], z ∈ [±12.5, ±18.5]`, midfield mirrors `x ∈ [-3,-2], z ∈ [2,8]` & `x ∈ [2,3], z ∈ [-8,-2]` | `cover.ts:141-212` (`clearShield()`, `frameCoating()`), `index.ts:134-152` |
| Event Scoreboard (Jumbotron) | `Blitz • event screen` (both sidelines) | `10.61m × 3.53m` at `y ∈ [8.09, 11.62]`, `z = ±26.19m` | `screen.ts:18-110` (`768×256`), `terraces.ts:131, 183-189` (`MeshBasicMaterial`) |
| Floodlights & Aisle Trims | `Blitz • floodlights`, `Blitz • aisle lighting`, `Blitz • lamp diffusion` | Towers at `(±24.2, 13.83, ±23.46)`, lime strip `10.89m` at `y = 7.77` | `rigging.ts:116, 144-177` |

**Hard Performance & Compatibility Invariants (Must Hold After Every Pass):**
- **Zero** extra draw calls and **zero** new collision/BSP geometry (`fitsArena()` in `scene.ts:30-47` and `loadArena()` scratch checks stay 100% intact).
- **Zero** runtime per-frame allocations (all wear/patina baked once at load on existing canvases; scoreboard dimming is a single `color.setScalar(...)` call inside `setTime()`).
- **WebGPU + WebGL2 + Low Preset Parity:** `setLow(true)` remains functional; all newly created textures (if any shared scuff texture is added) are tracked inside `mats` in `index.ts:51-71` so `dispose()` frees 100% of GPU memory.

---

## 1. Pass 1 — Turf Wear & Scuffing Lanes (`apps/client/src/render/blitzOpen/turf.ts`)

### Current Issue
- `baseTurf()` (`turf.ts:44-76`) produces immaculate mowed alternating stripes (`mown[x]`, `stripe`) with uniform green chroma (`rgb(93, 130, 66)` baseline).
- `footprints()` (`turf.ts:80-116`) only bakes dark `#182b1f` contact shadows directly underneath bunkers (`brick[12]_1`, `[rb]_brt1`, `uwall1_4`, `grave03_4`) — there is no cleat traffic wear, slide scarring, or line erosion where players actually break out and fight.

### Surgical Implementation Checklist
Add a deterministic `wearLanes(ctx, rand)` pass inside `turf.ts` and invoke it inside `pitch()` (`turf.ts:227-234`) **after `markings(ctx, rand)` and before `footprints(ctx, meshes)`** so foot traffic naturally scuffs over the chalk lines while staying underneath bunker contact shadows:

```ts
baseTurf(ctx, rand);
markings(ctx, rand);
wearLanes(ctx, rand);   // <-- NEW: zero extra draw calls, baked into existing 1536x1184 canvas
footprints(ctx, meshes);
if (dusk) lightPool(ctx, meshes);
```

1. **Breakout Sprint Lanes (Coordinate-Exact in Turf Space: `ctx.translate(W/2, H/2); ctx.scale(density, density)`):**
   - For both team sides (`s ∈ [-1, 1]`) and both wings (`w ∈ [-1, 1]`):
     - **Outer Wing Breakout Arc:** quadratic curve from spawn edge `(s * 22.0, w * 11.5)` curving around the starting-wall wing gap `(s * 19.0, w * 16.0)` into the corner barrel pocket `(s * 11.4, w * 16.4)` and forward sideline glass bunker `(s * 8.5, w * 14.5)`. Stroke width `1.1m -> 1.6m`, soft blurred composite (`#6d6546` at `alpha 0.14`, second narrower core `#595138` at `alpha 0.11`, blur `10px`).
     - **Midfield Diagonal Push:** curve from `(s * 18.8, w * 15.2)` cutting past the wing shield gap `(s * 15.4, w * 9.5)` toward the midfield mirror cover `(s * 3.2, -s * 5.0)` and center flag ring `(0, 0)`. Width `0.95m`, `alpha 0.10–0.13` so lanes read organically without looking like painted roads.
2. **Bunker Slide & Kneel Pads (Strictly Behind Cover Pockets):**
   - Stamp organic multi-lobe crushed-turf ellipses (rotated subtly with `rand()`, `#685d40` / `#4e4a32`, `alpha 0.16–0.24`, plus 40–60 micro cleat gouge dashes `#3e352244`) behind every high-traffic gunfighting position:
     - Starting wall peek corners: `(±19.9, ±14.8)` (`rx = 1.35m, rz = 0.95m`).
     - Wing glass shield peek pockets: `(±16.2, ±14.6)`, `(±16.2, ±7.2)`, `(±16.2, 0.0)`.
     - Corner barrel pockets (`[rb]_brl1`): `(±11.4, ±16.4)` (`rx = 1.5m, rz = 1.1m`).
     - Sideline glass pockets: `(±9.3, ±13.6)`.
     - Midfield mirror cover kneel pockets: `(-3.3, 5.0)` & `(+3.3, -5.0)` (`rx = 1.2m, rz = 2.4m`).
3. **Center Flag Contested Ring (`flag_0` at `[0, 0]`):**
   - Concentric worn halo around `r = 1.45m .. 4.15m` (directly intersecting the chalk circles at `turf.ts:132-141`), overlaid with radial scuff streaks (`alpha 0.16`) so the white center circles appear realistically stepped-on and chewed up rather than freshly stenciled.
4. **Chalk Line Micro-Erosion:**
   - Along lane-crossing segments (`z = ±17.82`, `x = ±23.32`, and center ring `r = 3.9m`), stamp sparse dark-turf speckles (`#46583055`) inside `wearLanes()` so lines break naturally at high-traffic crossings.
5. **Contrast Guardrail:**
   - Keep worn turf luminance within `±12%` of base turf (`baseTurf()` RGB `(93,130,66)` -> worn dirt-olive `(102,94,64)` at max `0.24` blend) so dark-padded players and bright live paint splats never lose ground contrast.

---

## 2. Pass 2 — Weathered Cover Scuffs & Muted Battle-Scar Paint Patina (`cover.ts` + `index.ts`)

### Current Issue
- `padding(blue)` (`cover.ts:6-94`), `roadCase(blue)` (`cover.ts:96-117`), `frameCoating()` (`cover.ts:171-212`), and `clearShield()` (`cover.ts:141-169`) look freshly unpacked from shipping crates.
- Flat `lacquer()` surfaces (`index.ts:127-133`) for `grave03_4`, `uwall1_4`, `[rb]_wood1`, `[rb]_metal1`, and `[rb]_brt1` have uniform specular sheen (`roughness: 0.27–0.45`) with zero micro-scuffing.

### Competitive Readability Covenant — Baked Patina vs. Live Paint Splats
Live paint hits in [`apps/client/src/render/paintVfx.ts`](../apps/client/src/render/paintVfx.ts) (`TEAM_HEX`: red `#ff3b4d`, blue `#2ea8ff`, purple `#b65cff`, yellow `#ffcf33`) and [`apps/client/src/visuals/bspDecalClipper.ts`](../apps/client/src/visuals/bspDecalClipper.ts) (`SURFACE_PAINT_LIFETIME_SEC = 6s`, wet gloss `roughness: 0.10–0.14`, `clearcoat: 0.91`) are a core tactical feedback signal (confirming hits & enemy fire angles).

**Hard Quantitative Ceilings for ALL Baked Patina:**
- **Saturation Cap:** HSL saturation **`<= 22%`** (chalky dried pigment residue, NEVER vibrant team neon!).
  - Approved dried-patina palette: muted dusty rose `#8d6d71`, chalky slate-blue `#66798a`, faded ochre `#8d8567`, dried lilac-grey `#786d82`.
- **Opacity Cap:** Canvas fill alpha **`0.07 – 0.16`** (subtle ghosting only — NEVER solid opaque blobs!).
- **Morphology Rule:** Use **broad horizontal wipe/rag smears and chalky streaks** (as if referees wiped bunkers between tournament points), NOT crisp circular wet splat bursts with radial droplets (reserve radial star-bursts exclusively for live `bspDecalClipper.ts` decals!).
- **Silhouette Zone Protection:** Keep the central eye-level body of `padding()` (`y ∈ [72, 240]`) neutral mid-value (`L* 54–66`, max local patina delta `<= 8%`) and keep the center viewing window of `clearShield()` (`y ∈ [64, 395]`) unobstructed (`alpha <= 0.03` haze) so moving jerseys behind cover pop immediately.

### Surgical Per-Surface Checklist (Apply AFTER `feat/blitz-brand` Branding Draws)
1. **`padding(blue)` (`cover.ts:6-94`, `brick1_1` / `brick2_1`):**
   - **Kick-Zone Grime (`y ∈ [230, 336]`):** vertical gradient wash of muted turf-olive mud (`rgba(54, 56, 39, 0.0) -> rgba(46, 48, 34, 0.24)`) + scattered dry dirt flecks along the bottom seam (`y = 274..336`).
   - **Seam & Edge Rub (`x = j * 256 ± 14`, `j = 0..3`):** soft chalky scuff arcs along panel expansion seams and grommet wear rings (`y = 22, 306`).
   - **Wiped Battle-Scar Patina:** 6–8 wide, low-opacity (`0.08–0.14`) wiped cloth-smear arcs biased toward lower/upper thirds and panel corners (`y < 95` or `y > 215`), leaving the `eR33t` mid-band crisp and silhouette-friendly.
   - Bump material `roughness` slightly from `0.64 -> 0.72` (`cover.ts:93`) for authentic matte vinyl-tarp sheen.
2. **`roadCase(blue)` (`cover.ts:96-117`, `b_brl1` / `r_brl1` corner barrels):**
   - **Rib & Rim Edge Wear:** fine bright-alloy micro-scratches (`#c7d1d440`, 1–2px dashed strokes) along the four steel reinforcement bands (`y = 24, 118, 388, 492`).
   - **Lower Turf Grime (`y ∈ [445, 512]`):** olive-brown splash mist (`rgba(44, 48, 32, 0.22)`).
   - **Stencil & Body Scuffs:** subtle diagonal wear scratches (`#00000018`, `#ffffff14`) crossing the `eR33t` stencil and 3–4 faint wiped dried-paint ghosts (`alpha <= 0.14`) on the barrel belly.
   - Raise `roughness: 0.41 -> 0.52`, lower `envMapIntensity: 0.5 -> 0.42` (`cover.ts:116`) so barrels feel like scuffed steel/polymer cases rather than glossy toys.
3. **`frameCoating()` (`cover.ts:171-212`, `wood1_1` glass-box frames):**
   - **Crevice Patina:** chalky wiped paint buildup tucked strictly beside the bolt strips (`y = 44..72` and `452..480`, `alpha <= 0.12`).
   - **Edge Chipping:** tiny brushed-steel nicks (`#b5c2c738`) along vertical edges (`x ∈ [0..10]` and `[246..256]`) and subtle rain-drip streaks descending from top rivets.
   - Raise `roughness: 0.37 -> 0.46` (`cover.ts:209`).
4. **`clearShield()` (`cover.ts:141-169`, `glass1` polycarbonate panels):**
   - **Keep `y ∈ [64, 395]` optically clear** so players peeking behind glass remain razor-sharp.
   - Add faint gasket dust & dried chalky paint rub strictly in the top/bottom bezel bands (`y ∈ [0, 38]` and `y ∈ [452, 512]`, `alpha <= 0.10`) + 6–10 hairline micro-scratches (`rgba(235, 246, 255, 0.09)`) near panel corners.
5. **Shared Subtle Trim Weathering for `lacquer()` Caps (`index.ts:127-133`):**
   - Create ONE tiny shared `256×256` tileable procedural scuff-roughness canvas (`trimWeatherMap()`, tracked in `mats`) applied as `roughnessMap` (or bump/albedo micro-variation) on `grave03_4`, `uwall1_4`, and `[rb]_brt1`, with base `roughness` raised to `0.54` (`0.42` on brushed `[rb]_brt1`). Zero extra draw calls, 1 tiny shared texture.

---

## 3. Pass 3 — Visual Hierarchy & Scoreboard Luminance Fix (`screen.ts`, `terraces.ts`, `rigging.ts`, `index.ts`)

### Root Cause Forensics
In `2027-01-01-dp3-blitz-remaster`, players' eyes snap upward to the sideline jumbotron before locking onto opponents behind cover because of **four compounding luminance factors**:
1. **`terraces.ts:183-189`:** `'Blitz • event screen'` uses unlit `new T.MeshBasicMaterial({ map: eventScreen.texture, side: T.DoubleSide })` with default `color: 0xffffff` (`1.0` full-bright self-illumination) across `10.61m × 3.53m` right in the upper-center midfield sightline.
2. **`screen.ts:6-11, 21-23, 39-67`:**
   - Full-bleed high-chroma team blocks (`202×256` each = **52.6% of total screen area**) in `#d3223c` / `#0066cf` / `#dca814` / `#7737bb`, paired with near-pure white `#f8f9ee` 168px numerals and neon acid-lime `#d8ff40` 112px clock + `251×7` underline bar.
   - Very faint scanlines (`#00000021`) and **zero bezel falloff** make the entire `10.6m` board glow like a flat white/neon lightbox.
3. **`index.ts:224-284` (`setTime`):** In `dusk` and `night`, field key lighting drops dramatically (`sun.intensity: 4.45 -> 2.36`, `backgroundIntensity: 0.92 -> 0.82`), yet `'Blitz • event screen'` receives **zero time-of-day dimming**, making it the single brightest surface in the entire stadium at dusk/night!
4. **`rigging.ts:116, 148-174`:** `'Blitz • aisle lighting'` multiplies vertex colors by **`strips.color.setRGB(2.25, 2.25, 2.25)`** (including a `10.89m` acid-lime `0xc6eb53` trim strip mounted directly beneath the scoreboard at `y = 7.77`), while `'Blitz • lamp diffusion'` runs at `opacity: 0.92` additive blending.

### Surgical Implementation Checklist
1. **Calm the Scoreboard Canvas Palette & Layout (`apps/client/src/render/blitzOpen/screen.ts`):**
   - Replace full-bleed high-chroma team panels (`team()` at `screen.ts:39-49`) with **dark matte LED housing panels** (`#0d151d`) topped by a restrained `14px` team color header bar + subtle tinted wash (`22%` opacity over `#0d151d`) using calmed team colors:
     ```ts
     const colors: Record<TeamColor, string> = {
       red: '#9a2735',
       blue: '#1c5694',
       yellow: '#a6821c',
       purple: '#5d348c',
     };
     ```
   - Calm typography luminance (`screen.ts:21-23`):
     - `ink`: `'#091016'` (deeper matte LED substrate)
     - `white`: `'#f8f9ee'` -> **`'#cfd8d4'`** (off-white LED pitch, zero peak clipping)
     - `lime`: `'#d8ff40'` -> **`'#a3c94c'`** (restrained sage-lime clock readout)
   - Reduce clock underline thickness (`screen.ts:61`: `251×7` -> `196×4`, `alpha 0.72`).
   - Add **authentic LED louver/pixel-pitch mask + soft bezel vignette** at the end of `paint()` (`screen.ts:68-70`):
     - Horizontal louver lines every `3px` at `#0000004a` (up from `#00000021`) + subtle vertical pitch every `4px` at `#0000001e`.
     - Inset border shadow gradient (`18px` soft black vignette along all 4 housing edges) so the display sits *recessed inside* its graphite steel bezel rather than floating forward.
2. **Add Time-of-Day Luminance Dimming (`terraces.ts` + `index.ts`):**
   - In `terraces.ts:182-190`, keep `MeshBasicMaterial` (zero lighting/shader cost) and return `{ updateScreen: eventScreen.update, setScreenTime: (time: BlitzTime) => void }` (or expose the screen material scalar directly to `index.ts` without changing the public `BlitzView` contract!).
   - Drive the scalar from `setTime(time)` in `index.ts:224-284`:
     - `'day'`: `screenMat.color.setScalar(0.84)` (crisp anti-glare daylight board)
     - `'dusk'`: `screenMat.color.setScalar(0.58)` (balanced twilight — subordinate to players!)
     - `'night'`: `screenMat.color.setScalar(0.46)` (controlled stadium LED — readable without dominating midfield sightlines!)
3. **Restrain Competing Rigging Strip & Halo Dominance (`rigging.ts`):**
   - Dial `'Blitz • aisle lighting'` (`rigging.ts:149`) from `strips.color.setRGB(2.25, 2.25, 2.25)` -> **`strips.color.setRGB(1.18, 1.18, 1.18)`** (and soften the `10.89m` sub-scoreboard trim at `rigging.ts:116` from `0xc6eb53` -> `0x7c9844`).
   - Dial `'Blitz • floodlights'` (`rigging.ts:145`) from `setRGB(1.62, 1.77, 1.95)` -> `setRGB(1.28, 1.38, 1.50)` and `'Blitz • lamp diffusion'` (`rigging.ts:171`) `opacity: 0.92 -> 0.68` so stadium floodlights read cleanly without washing out upper sightlines.
   - Keep `graphics.ts` perimeter skirts (`printSheet()`) subordinate by shifting `lime = '#d5ff3c' -> '#b0d442'` and `ivory = '#f8f9ef' -> '#dce2da'` (post-`feat/blitz-brand` merge).

### Quantitative Visual Hierarchy Acceptance Targets

| Visual Priority Tier | Target Elements | Required Luminance / Contrast Invariant |
| :--- | :--- | :--- |
| **Tier 1 (Primary Eye Lock)** | Moving players (team jersey/mask/marker), flying paintballs, fresh wet paint decals | Peak local contrast `>= 4.5:1` against neutral cover & turf; fresh wet decals `>= 3.5:1` luminance/chroma delta over baked patina |
| **Tier 2 (Tactical Framing)** | Bunker silhouettes, clear polycarbonate edges, breakout turf lanes, center flag ring | Mid-value `L* 32–58`; zero baked patina saturation `> 22%` |
| **Tier 3 (Atmospheric Context)** | `Blitz • event screen`, stadium rigging strips, grandstands, distant park windbreak | Mean screen luminance `<= 60%` of lit player highlight in `day`, `<= 50%` in `dusk`/`night`; score & clock remain 100% legible when glanced at intentionally |

---

## 4. Synchronized 1P Gameplay Comparison Capture Spec (Pointer-Safe)

Every before/after review of this polish pass MUST capture **live first-person gameplay frames with moving players behind cover** — never empty static flythroughs alone!

### Mandatory Safety & Lock Protocol
1. Before launching any headless browser, check and acquire `headless_chrome` in `C:\Users\mrhed\Sandbox\DP3-Web-neon-coord\LOCKS.json` (only if `holder === null`), and **always** release the lock in a `finally` block.
2. Every Playwright script MUST import `safePage` / `safeContext` and `assertSafe` from `file:///C:/Users/mrhed/.codex/dp3-qa/pointer-safe.mjs`, and call `await assertSafe(page)` after navigation before issuing any keyboard/mouse input (zero Windows cursor hijacking!).
3. Run against a local DP3-Web server with mounted read-only `DP3_PBALL_DIR` (`?map=blitz&mode=ctf&blitzOpen=<mood>`), keeping bots active (`1H/7B` or spectate/live 1P with bots moving across cover lanes).

### Synchronized 3-Shot × 3-Mood Capture Matrix (`1280×720`, `Balanced` + `Low` Verification)

Capture identical before (base `feat/blitz-brand` merge commit) and after (grit-pass commit) sets for **`day`**, **`dusk`**, and **`night`** (plus `stock` control):

| Shot ID | Camera Anchor (1P Eye, Three.js `x, y, z`) | Look Target (`x, y, z`) | What It Proves |
| :--- | :--- | :--- | :--- |
| **`S1-breakout-peek`** | `(-19.2, 1.45, 14.9)` (Red right-wing breakout corner) | `(-6.0, 1.15, 12.0)` -> `(10.6, 1.1, 16.5)` | Turf breakout wear arc, starting-wall kick grime, weathered barrel/glass edges, moving enemy silhouettes peeking corner barrel |
| **`S2-midfield-hierarchy`** | `(-3.6, 1.15, 5.2)` (Crouched behind midfield glass bunker) | `(2.5, 1.25, -5.0)` (with sideline jumbotron at `z = -26.2, y = 9.8` in upper third) | **Hero hierarchy check:** eyes lock onto moving Blue player behind opposite glass cover & center flag wear ring FIRST; jumbotron is readable but visually subordinate in Day, Dusk, and Night |
| **`S3-cover-splat-contrast`** | `(-13.2, 1.40, 15.8)` (Close gunfight lane facing corner barrel) | `(-10.6, 0.85, 16.5)` (fire 3 live shots onto `r_brl1` + adjacent worn turf pad) | Baked patina (`sat <= 22%`, `alpha <= 0.16`) adds realistic grit while fresh glossy team paint splats (`paintVfx.ts` / `bspDecalClipper.ts`) pop unmistakably |

### Capture Verification Checklist & Required `tests/blitzOpen.test.ts` Additions
When executing the implementation branch:
- [ ] Save synchronized before/after PNGs + frametime/draw-call JSON receipt (`p99` ms, `renderer.info.render.calls` delta === `0`, `textures` delta `<= 1`) into a temp/artifact folder (never committed to git!).
- [ ] Extend `tests/blitzOpen.test.ts` with unit tests verifying:
  1. `'Blitz • event screen'` material luminance scalar decreases monotonically across lighting moods (`day > dusk > night`, e.g., `0.84 > 0.58 > 0.46`).
  2. `pitch()`, `padding()`, `roadCase()`, and `frameCoating()` remain 100% deterministic and dispose every owned `CanvasTexture` cleanly on `layer.dispose()`.
  3. `fitsArena(map)` & `loadArena(...)` preserve 100% of `blitz.bsp` collision brushes, spawns, flags, and `setLow(true)` toggle parity.
- [ ] Run `npm run typecheck`, `DP3_PBALL_DIR=... npx vitest run tests/blitzOpen.test.ts`, and `npm run build`.
