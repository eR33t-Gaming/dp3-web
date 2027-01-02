# Airtime · Movement Showcase

S8N & Toolwut’s **Airtime** (`airtime.bsp`) remains the 100% authoritative source for all
brush geometry, collision hulls, launch ramps, jump arcs, 3 brush submodels (`worldspawn` +
red/blue cap `base` triggers), 16 spawns, 48 pickups, and both CTF flags. This remaster is a
strictly clean-room, lazy-loaded client presentation with zero external or retail assets in Git.

Mount retail maps read-only via `DP3_PBALL_DIR` (containing `maps/airtime.bsp`) to preview.

| Practice URL | Atmosphere Mood | Mapped Preset |
| --- | --- | --- |
| `/?map=airtime&practice=1&airtimeOpen=day` | Crisp Tournament Daylight (Default) | `noon` / `default` |
| `/?map=airtime&practice=1&airtimeOpen=dusk` | Golden-Hour Movement Park | `dusk` |
| `/?map=airtime&practice=1&airtimeOpen=night` | Floodlit Night Showcase | `night` |
| `/?map=airtime&practice=1&airtimeOpen=stock` | Original Stock BSP Presentation | Stock |

Changing the in-game Atmosphere setting clears the one-shot `?airtimeOpen=` override cleanly.

## BSP Forensics Summary (`airtime.bsp`)

- **Bounds (Q2 units):** `[-2624, -1984, -64]` to `[2112, 1984, 896]`
- **Symmetry Pivot:** 180° rotational symmetry around `(-256, 0)` (`oppositeQ2([x, y, z]) = [-512 - x, -y, z]`)
- **Geometry:** 2,345 visible faces across 14 textures, 356 brushes, 3 submodels (`*0` worldspawn, `*1`/`*2` capture bases), 2 flags (`(-640, 1792, 112)` Red, `(128, -1792, 112)` Blue), 16 spawns, 48 pickups, 512×512 Lump 7 lightmap atlas (2,345/2,345 packed faces).
- **Historical Readability Bottlenecks Fixed:**
  - `pball/metal4_7` (722 faces, 13,255.8 m², avg lightmap luma 78.6) -> lifted architectural titanium-concrete wall cladding with subtle vertical sky-value gradient so airborne & peeking players pop.
  - `pball/black` (39 faces, 6,209.8 m², avg lightmap luma 4.9) -> sun-bleached ballast roof membrane & ribbed zinc parapet deck, eliminating the pitch-black upper skyline void.
  - `pball/metal2` (central launch spine) & `pball/metal5_8` (high mid ramps) -> brushed anodized aluminum diamond-plate with directional launch chevrons & high-vis apex coping cues.
  - `pball/b_metal1` / `pball/r_metal1` (mid landing pads, stock luma 36.6) -> high-contrast drop-zone target pads with bright white corner brackets & team borders.

## Architecture & Competitive Covenants

- **`layout.ts`**: Exact FNV-1a layout signature (`1960440790`), 14-texture compatibility guard (`fitsAirtime`), 3 mood lighting rigs (respecting `MIN_NIGHT_*` competitive floors), and 21 verified jump-arc & firing-lane sightline corridors.
- **`wear.ts`**: Deterministic clean-room desaturated patina & procedural grip / diamond-plate normal generators. Patina stays strictly chalky and low-alpha so live paintball splats pop.
- **`materials.ts`**: 100% coverage of all 14 `airtime.bsp` surfaces using branchless WebGPU + WebGL2-safe TSL `MeshStandardNodeMaterial`s, physical-scale UV re-projection (preserving `uv1`/`uv2` lightmaps, strictly `<= 6` vertex attributes), and zero-recompile mood/Low uniforms.
- **`sky.ts`**: Meridian exposure balancing + directional sky/horizon rim contrast per mood, wrapped in `try/catch` so canvas readback issues fall back cleanly to procedural sky.
- **`arenaProps.ts`**: Non-colliding exterior stadium floodlight trusses, rooftop sky arches (strictly over sealed base roofs outside the open courtyard), outer parapet catch-netting (`renderOrder = 2`), dusk/night light halos (`renderOrder = 3`), distant horizon pylons, and flush (`<= 0.025 m`) ramp/pad coping cues. All transparent props use `renderOrder > 0` so `ae36415` paint decals (`renderOrder = 0`) never Z-sort behind them.
- **`scene.ts`**: Conforms to `FieldDressing<AirtimeTime>` (`setTime`, `setLow`, `updateScreen`, `dispose`) and `withAirtimeSky` / `compileField`, with automatic stock BSP fallback on any mismatch, unmapped surface, or runtime error. `setLow(true)` immediately disables halos, netting, horizon pylons, and detail maps for 360 Hz RAW mode.

## Verification

```powershell
npm run typecheck
$env:DP3_PBALL_DIR="C:\Users\mrhed\Sandbox\DP3\DP3-RTX-main\Q2RTX\pball"
npx vitest run tests/airtime.test.ts tests/blitzOpen.test.ts
npm run build
```
