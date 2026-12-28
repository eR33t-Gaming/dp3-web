# DP3-Web Contribution Guidelines

1. **Zero retail DP2 assets in git:** Never copy or commit `.bsp`, `.tga`, `.wal`, `.wav`, `.pak`, `.md2`, `.md3`, `.iqm`, `.pcx`, `.dm2`, or `.cache/` files into this repository. Retail maps, textures, models, and sounds are mounted strictly **read-only** via `DP3_PBALL_DIR` (or standalone `builtin_speedball` when absent).
2. **Preserve the Competitive Readability Covenant:** Visual upgrades (PBR materials, lightmaps, GTAO, shadows, reflections, volumetric beams, wet paint splats, visor optics, bloom) must **never** hide player silhouettes or degrade locked high-Hz (180–360 Hz) responsiveness. Keep `[F2]` Comp Max-Hz and Raw presets crisp and fast.
3. **Maintain authentic DP2 parity & clean-room architecture:** Keep simulation, physics (`jitmove`), ballistics, and map parsing cleanly separated in `packages/bsp`, `packages/sim`, and `packages/bots`, with authoritative 64 Hz networking in `apps/server` and WebGPU/WebAudio presentation in `apps/client`.
4. **Verify before opening a PR or pushing:** Run `npm run typecheck && npm test && npm run build && npm run soak`.
