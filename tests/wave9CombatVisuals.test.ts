import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three/webgpu';
import { buildBuiltinSpeedballMap } from '../packages/bsp/src/index.js';
import {
  createFirstPersonMarkerRig,
  normalizeHandMode,
  type ViewmodelHandMode,
} from '../apps/client/src/render/models.js';
import {
  DEFAULT_ENGINE_GAMMA,
  Dp3WebGpuEngine,
  MAX_ENGINE_GAMMA,
  MIN_ENGINE_GAMMA,
  clampEngineGamma,
} from '../apps/client/src/render/engine.js';
import { GLOBAL_COLOR_GRADE_UNIFORMS } from '../apps/client/src/visuals/colorGrading.js';
import { AtmosphereController } from '../apps/client/src/visuals/atmospherePacks.js';
import { resolveLookPack } from '../apps/client/src/visuals/lookPacks.js';
import {
  VISOR_CLEAR_CENTER_FRACTION,
  VISOR_TEAM_COLOR_HEX,
  VISOR_WIPE_DURATION_SEC,
  VisorOpticsOverlay,
  isInsideVisorClearZone,
  resolveVisorPaintHex,
} from '../apps/client/src/visuals/visorOptics.js';

function countVisibleMeshes(root: THREE.Object3D): number {
  let visibleCount = 0;
  const walk = (node: THREE.Object3D, parentVis: boolean) => {
    const vis = parentVis && node.visible;
    if (!vis) return;
    if ((node as THREE.Mesh).isMesh) {
      visibleCount++;
    }
    for (let i = 0; i < node.children.length; i++) {
      walk(node.children[i], vis);
    }
  };
  walk(root, true);
  return visibleCount;
}

function makeStubCanvas2D() {
  const counts = { clearRect: 0, clip: 0, fill: 0, stroke: 0 };
  const baseCtx: Record<string, unknown> = {
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    fillStyle: '#fff',
    strokeStyle: '#fff',
    lineWidth: 1,
    lineCap: 'round',
    lineJoin: 'round',
    shadowColor: 'transparent',
    shadowBlur: 0,
    clearRect: () => {
      counts.clearRect++;
    },
    clip: () => {
      counts.clip++;
    },
    fill: () => {
      counts.fill++;
    },
    stroke: () => {
      counts.stroke++;
    },
    createRadialGradient: () => ({ addColorStop: () => {} }),
    createLinearGradient: () => ({ addColorStop: () => {} }),
  };
  const ctx = new Proxy(baseCtx, {
    get(target, prop) {
      if (prop in target) return target[prop as string];
      return () => {};
    },
  });
  const canvas = {
    width: 1280,
    height: 720,
    clientWidth: 1280,
    clientHeight: 720,
    style: {},
    getContext: () => ctx,
    addEventListener: () => {},
    removeEventListener: () => {},
  } as unknown as HTMLCanvasElement;
  return { canvas, counts };
}

// ============================================================================
// 1. Classic DP2 `hand 0/1/2` Viewmodel Support (`models.ts`)
// ============================================================================

describe('Wave 9 Phase 1 — Classic DP2 hand 0/1/2 Viewmodel Support (models.ts)', () => {
  it('normalizes all numeric, string, alias, and invalid hand values into 0 | 1 | 2', () => {
    expect(normalizeHandMode(0)).toBe(0);
    expect(normalizeHandMode(1)).toBe(1);
    expect(normalizeHandMode(2)).toBe(2);
    expect(normalizeHandMode('0')).toBe(0);
    expect(normalizeHandMode('1')).toBe(1);
    expect(normalizeHandMode('2')).toBe(2);
    expect(normalizeHandMode('right')).toBe(0);
    expect(normalizeHandMode('LEFT')).toBe(1);
    expect(normalizeHandMode('lh')).toBe(1);
    expect(normalizeHandMode('center')).toBe(2);
    expect(normalizeHandMode('hidden')).toBe(2);
    expect(normalizeHandMode('off')).toBe(2);
    expect(normalizeHandMode('none')).toBe(2);
    expect(normalizeHandMode('invalid')).toBe(0);
    expect(normalizeHandMode(Number.NaN)).toBe(0);
    expect(normalizeHandMode(99)).toBe(0);
    expect(normalizeHandMode(null)).toBe(0);
    expect(normalizeHandMode(undefined)).toBe(0);
  });

  it('switches cleanly across hand 0 -> 1 -> 2 -> 0 on Hero SoTA & Classic MD3 with WebGPU/WebGL2 winding parity and 0 draw calls hidden', () => {
    const styles = ['hero_sota', 'classic_md3'] as const;

    for (const style of styles) {
      const rig = createFirstPersonMarkerRig('purple', { visualStyle: style });
      rig.setMarker('carbine', 'brass');
      rig.update(0.016, 0, true, false, false);

      const gunGroup = rig.root.children.find((c) => c !== rig.muzzleAnchor) as THREE.Group;
      expect(gunGroup, `${style} gunGroup`).toBeDefined();
      expect(rig.getHandMode()).toBe(0);

      // Snapshot original material.side & first indexed mesh triangle indices in hand = 0
      const baseSides = new Map<THREE.Material, THREE.Side>();
      let sampleMesh: THREE.Mesh | null = null;
      let origIndices: number[] = [];
      rig.root.traverse((obj) => {
        if (obj instanceof THREE.Mesh && obj.name !== 'fp_bolt_proxy' && obj.name !== 'fp_muzzle_flash') {
          const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
          for (const m of mats) {
            if (m && !baseSides.has(m)) baseSides.set(m, m.side);
          }
          if (!sampleMesh && obj.geometry.getIndex() && obj.geometry.getIndex()!.count >= 6) {
            sampleMesh = obj;
            origIndices = Array.from(obj.geometry.getIndex()!.array as ArrayLike<number>);
          }
        }
      });
      expect(sampleMesh, `${style} indexed sampleMesh`).not.toBeNull();
      expect(baseSides.size).toBeGreaterThan(0);

      // --- hand = 0 (Right) ---
      expect(gunGroup.visible).toBe(true);
      expect(gunGroup.scale.x).toBe(1);
      expect(rig.root.position.x).toBeGreaterThan(0.05);
      const muzzleRight = rig.getMuzzleCameraPosition!();
      expect(muzzleRight.x, `${style} hand=0 right muzzle X`).toBeGreaterThan(0);

      // --- hand = 1 (Left-mirrored) ---
      rig.setHandMode(1);
      rig.update(0.016, 0, true, false, false);
      expect(rig.getHandMode()).toBe(1);
      expect(gunGroup.visible).toBe(true);
      expect(gunGroup.scale.x).toBe(-1);
      expect(rig.root.position.x).toBeLessThan(-0.05);
      const muzzleLeft = rig.getMuzzleCameraPosition!();
      expect(muzzleLeft.x, `${style} hand=1 left muzzle X mirrored`).toBeCloseTo(-muzzleRight.x, 3);

      // WebGPU path (default autoFlip=false): triangle winding (i0, i2, i1) reversed WITHOUT mutating material.side!
      const idxAfterWebGpuMirror = Array.from(sampleMesh!.geometry.getIndex()!.array as ArrayLike<number>);
      expect(idxAfterWebGpuMirror[0]).toBe(origIndices[0]);
      expect(idxAfterWebGpuMirror[1]).toBe(origIndices[2]);
      expect(idxAfterWebGpuMirror[2]).toBe(origIndices[1]);
      for (const [m, origSide] of baseSides) {
        expect(m.side, `${style} WebGPU hand=1 preserves material.side`).toBe(origSide);
      }

      // WebGL2 onBeforeRender hook (`renderer.backend.isWebGLBackend = true`): keeps original winding for native gl.frontFace(CW)!
      const fakeWebGlRenderer = { backend: { isWebGLBackend: true } } as unknown as THREE.WebGLRenderer;
      sampleMesh!.onBeforeRender(
        fakeWebGlRenderer,
        new THREE.Scene(),
        new THREE.PerspectiveCamera(),
        sampleMesh!.geometry,
        sampleMesh!.material as THREE.Material,
        null as unknown as THREE.Group,
      );
      const idxWebGl2 = Array.from(sampleMesh!.geometry.getIndex()!.array as ArrayLike<number>);
      expect(idxWebGl2, `${style} WebGL2 hand=1 restores original winding for native CW flip`).toEqual(origIndices);

      // Switch back to WebGPU backend -> reverses again cleanly
      const fakeWebGpuRenderer = { backend: { isWebGLBackend: false } } as unknown as THREE.WebGLRenderer;
      sampleMesh!.onBeforeRender(
        fakeWebGpuRenderer,
        new THREE.Scene(),
        new THREE.PerspectiveCamera(),
        sampleMesh!.geometry,
        sampleMesh!.material as THREE.Material,
        null as unknown as THREE.Group,
      );
      expect(sampleMesh!.geometry.getIndex()!.array[1]).toBe(origIndices[2]);

      // --- hand = 2 (Hidden Q2 center-shoot: strictly 0 draw calls + X=0 centered muzzle!) ---
      rig.setHandMode(2);
      rig.triggerRecoil(0.08);
      rig.update(0.004, 0, true, false, false);
      expect(rig.getHandMode()).toBe(2);
      expect(gunGroup.visible).toBe(false);
      expect(rig.muzzleFlash.visible).toBe(false);
      expect(countVisibleMeshes(rig.root), `${style} hand=2 strictly 0 visible meshes`).toBe(0);

      const muzzleCenter = rig.getMuzzleCameraPosition!();
      expect(muzzleCenter.x, `${style} hand=2 centered X=0`).toBe(0);
      expect(Number.isFinite(muzzleCenter.y) && Number.isFinite(muzzleCenter.z)).toBe(true);

      const parentCam = new THREE.PerspectiveCamera(62, 16 / 9, 0.05, 50);
      parentCam.position.set(10, 2, -5);
      parentCam.add(rig.root);
      parentCam.updateMatrixWorld(true);
      const worldMuzzle = rig.getMuzzleWorldPosition!();
      expect(
        Number.isFinite(worldMuzzle.x) && Number.isFinite(worldMuzzle.y) && Number.isFinite(worldMuzzle.z),
        `${style} hand=2 finite muzzle world position`,
      ).toBe(true);

      // --- Restore hand = 0: bit-for-bit original indices & material.side restored! ---
      const modesCycle: ViewmodelHandMode[] = [1, 2, 0];
      for (const m of modesCycle) {
        rig.setHandMode(m);
        rig.update(0.016, 0, true, false, false);
      }
      expect(rig.getHandMode()).toBe(0);
      expect(gunGroup.visible).toBe(true);
      expect(gunGroup.scale.x).toBe(1);
      const idxRestored = Array.from(sampleMesh!.geometry.getIndex()!.array as ArrayLike<number>);
      expect(idxRestored, `${style} 0->1->2->0 bit-for-bit index restore`).toEqual(origIndices);
      for (const [m, origSide] of baseSides) {
        expect(m.side, `${style} 0->1->2->0 material.side restore`).toBe(origSide);
      }
    }
  });
});

// ============================================================================
// 2. `r_gamma` Brightness Control (`engine.ts`)
// ============================================================================

describe('Wave 9 Phase 1 — r_gamma Brightness Control (engine.ts)', () => {
  it('clamps r_gamma strictly to [0.75, 1.45] with safe 1.0 fallback', () => {
    expect(MIN_ENGINE_GAMMA).toBe(0.75);
    expect(MAX_ENGINE_GAMMA).toBe(1.45);
    expect(DEFAULT_ENGINE_GAMMA).toBe(1.0);

    expect(clampEngineGamma(1.0)).toBe(1.0);
    expect(clampEngineGamma(0.75)).toBe(0.75);
    expect(clampEngineGamma(1.45)).toBe(1.45);
    expect(clampEngineGamma(0.1)).toBe(0.75);
    expect(clampEngineGamma(-5)).toBe(0.75);
    expect(clampEngineGamma(3.0)).toBe(1.45);
    expect(clampEngineGamma('1.25')).toBe(1.25);
    expect(clampEngineGamma('0.4')).toBe(0.75);
    expect(clampEngineGamma('9.9')).toBe(1.45);
    expect(clampEngineGamma(Number.NaN)).toBe(1.0);
    expect(clampEngineGamma(Number.POSITIVE_INFINITY)).toBe(1.0);
    expect(clampEngineGamma('')).toBe(1.0);
    expect(clampEngineGamma('abc')).toBe(1.0);
    expect(clampEngineGamma(null)).toBe(1.0);
    expect(clampEngineGamma(undefined)).toBe(1.0);
  });

  it('multiplies baseExposure * gamma consistently across maps, atmospheres, and quality presets without clobbering either', () => {
    const g = globalThis as unknown as { window?: unknown; document?: unknown };
    const prevWin = g.window;
    const prevDoc = g.document;
    const stub2d = new Proxy(
      {
        createLinearGradient: () => ({ addColorStop: () => {} }),
        createRadialGradient: () => ({ addColorStop: () => {} }),
        getImageData: (_x: number, _y: number, w: number, h: number) => ({
          width: w,
          height: h,
          data: new Uint8ClampedArray(w * h * 4),
        }),
      },
      {
        get(target, prop) {
          if (prop in target) return (target as Record<string, unknown>)[prop as string];
          return () => {};
        },
      },
    );
    g.window = {
      innerWidth: 1280,
      innerHeight: 720,
      devicePixelRatio: 1,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    g.document = {
      createElement: () => ({ width: 512, height: 256, getContext: () => stub2d }),
    };

    try {
      const stubCanvas = {
        width: 1280,
        height: 720,
        clientWidth: 1280,
        clientHeight: 720,
        style: {},
        getContext: () => null,
        addEventListener: () => {},
        removeEventListener: () => {},
      } as unknown as HTMLCanvasElement;

      const engine = new Dp3WebGpuEngine(stubCanvas);
      expect(engine.getGamma()).toBe(1.0);

      const pbcupMap = { ...buildBuiltinSpeedballMap(), name: 'pbcup' };
      const midnightMap = { ...buildBuiltinSpeedballMap(), name: 'midnight2' };
      const atmo = new AtmosphereController();

      // 1. Configure pbcup & verify gamma=1.30 multiplies authentic pbcup baseExposure
      engine.configureLightingForMap(pbcupMap, null);
      const pbcupBase = resolveLookPack('pbcup').exposure;
      expect(engine.renderer.toneMappingExposure).toBeCloseTo(pbcupBase, 5);

      engine.setGamma(1.3);
      expect(engine.getGamma()).toBe(1.3);
      expect(engine.renderer.toneMappingExposure).toBeCloseTo(pbcupBase * 1.3, 5);
      expect(GLOBAL_COLOR_GRADE_UNIFORMS.uExposure.value).toBeCloseTo(pbcupBase * 1.3, 5);

      // 2. Switching map to midnight2 MUST preserve user gamma=1.30 over midnight2 baseExposure!
      engine.configureLightingForMap(midnightMap, null);
      const midBase = resolveLookPack('midnight2').exposure;
      expect(engine.getGamma()).toBe(1.3);
      expect(engine.renderer.toneMappingExposure).toBeCloseTo(midBase * 1.3, 5);

      // 3. Switching atmosphere (night -> default) & quality presets (raw -> esports -> ultra) MUST preserve gamma=1.30!
      engine.applyAtmospherePack(atmo, 'night');
      const nightBase = atmo.getOverride(undefined, undefined, resolveLookPack('midnight2')).exposure;
      expect(engine.getGamma()).toBe(1.3);
      expect(engine.renderer.toneMappingExposure).toBeCloseTo(nightBase * 1.3, 5);

      engine.setPreset('raw');
      expect(engine.getGamma()).toBe(1.3);
      expect(engine.renderer.toneMappingExposure).toBeCloseTo(nightBase * 1.3, 5);

      engine.setPreset('esports');
      expect(engine.renderer.toneMappingExposure).toBeCloseTo(nightBase * 1.3, 5);

      engine.applyAtmospherePack(atmo, 'default');
      const defBase = atmo.getOverride(undefined, undefined, resolveLookPack('midnight2')).exposure;
      expect(engine.renderer.toneMappingExposure).toBeCloseTo(defBase * 1.3, 5);

      // 4. Restoring gamma=1.0 restores exact baseExposure cleanly; NaN resets safely to 1.0!
      engine.setGamma(1.0);
      expect(engine.getGamma()).toBe(1.0);
      expect(engine.renderer.toneMappingExposure).toBeCloseTo(defBase, 5);

      engine.setGamma(Number.NaN);
      expect(engine.getGamma()).toBe(1.0);
      expect(Number.isFinite(engine.renderer.toneMappingExposure)).toBe(true);

      atmo.dispose();
    } finally {
      if (prevWin === undefined) delete g.window;
      else g.window = prevWin;
      if (prevDoc === undefined) delete g.document;
      else g.document = prevDoc;
    }
  });
});

// ============================================================================
// 3. Classic DP2 Visor Paint Splatters & Tactile Wipe (`visorOptics.ts`)
// ============================================================================

describe('Wave 9 Phase 1 — Classic DP2 Paint-on-Mask Visor Splatters & Tactile Wipe (visorOptics.ts)', () => {
  it('renders attacker-colored organic liquid splats outside 65% clear center, elongates gravity drips, clips on wipe(), and does 0 idle redraws', () => {
    // Seeded deterministic PRNG
    let seed = 0x1337beef;
    const rng = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    // Team color & custom hex resolution
    expect(resolveVisorPaintHex('red')).toBe(VISOR_TEAM_COLOR_HEX.red);
    expect(resolveVisorPaintHex('blue')).toBe(VISOR_TEAM_COLOR_HEX.blue);
    expect(resolveVisorPaintHex('purple')).toBe(VISOR_TEAM_COLOR_HEX.purple);
    expect(resolveVisorPaintHex('yellow')).toBe(VISOR_TEAM_COLOR_HEX.yellow);
    expect(resolveVisorPaintHex('#00E5FF')).toBe('#00e5ff');
    expect(resolveVisorPaintHex('0x11cc88')).toBe('#11cc88');
    expect(resolveVisorPaintHex('#0f8')).toBe('#00ff88');
    expect(resolveVisorPaintHex('not-a-color')).toBe(VISOR_TEAM_COLOR_HEX.red);

    const { canvas, counts } = makeStubCanvas2D();
    const visor = new VisorOpticsOverlay(canvas, { random: rng });

    // 1. Strictly ZERO idle redraws across 120 frames before any splash!
    expect(visor.isClean).toBe(true);
    expect(visor.getActiveSplatCount()).toBe(0);
    const redrawBefore = visor.getRedrawCount();
    const clearBefore = counts.clearRect;
    for (let i = 0; i < 120; i++) {
      visor.update(1 / 180);
    }
    expect(visor.getRedrawCount()).toBe(redrawBefore);
    expect(counts.clearRect).toBe(clearBefore);

    // 2. Splash all 4 canonical teams + custom hex #00e5ff
    visor.addSplash('red', 1.0);
    visor.addSplash('blue', 1.0);
    visor.addSplash('purple', 1.0);
    visor.addSplash('yellow', 1.0);
    visor.addSplash('#00e5ff', 1.0);

    const splats = visor.getActiveSplats();
    expect(splats.length).toBeGreaterThanOrEqual(5);
    const hexes = new Set(splats.map((s) => s.colorHex));
    expect(hexes.has(VISOR_TEAM_COLOR_HEX.red)).toBe(true);
    expect(hexes.has(VISOR_TEAM_COLOR_HEX.blue)).toBe(true);
    expect(hexes.has(VISOR_TEAM_COLOR_HEX.purple)).toBe(true);
    expect(hexes.has(VISOR_TEAM_COLOR_HEX.yellow)).toBe(true);
    expect(hexes.has('#00e5ff')).toBe(true);

    // Organic contours, splash fingers, micro-droplets, drips & strict 65% clear center zone!
    expect(VISOR_CLEAR_CENTER_FRACTION).toBe(0.65);
    let maxFingers = 0;
    let maxDroplets = 0;
    for (const s of splats) {
      expect(s.lobeCount).toBe(20);
      expect(s.fingerCount).toBeGreaterThanOrEqual(1);
      if (s.fingerCount > maxFingers) maxFingers = s.fingerCount;
      expect(s.dropletCount).toBeGreaterThanOrEqual(1);
      if (s.dropletCount > maxDroplets) maxDroplets = s.dropletCount;
      expect(s.dripCount).toBeGreaterThanOrEqual(1);
      expect(isInsideVisorClearZone(s.nx, s.ny, s.radiusNorm), 'strictly outside 65% center zone').toBe(false);
    }
    expect(maxFingers).toBeGreaterThanOrEqual(3);
    expect(maxDroplets).toBeGreaterThanOrEqual(5);

    // 3. Wet downward gravity drip elongation over time
    const maxDripT0 = Math.max(...splats.map((s) => s.dripLengthNorm));
    for (let i = 0; i < 45; i++) {
      visor.update(0.03);
    }
    const maxDripT1 = Math.max(...visor.getActiveSplats().map((s) => s.dripLengthNorm));
    expect(maxDripT1, 'wet gravity drips elongate over time').toBeGreaterThan(maxDripT0);

    // 4. Tactile horizontal squeegee wipe() sweep -> ctx.clip() + progressive wipe front + 100% clean at 0.42s!
    const clipsBeforeWipe = counts.clip;
    visor.wipe();
    expect(visor.isWiping).toBe(true);
    const fronts: number[] = [];
    for (let i = 0; i < 14; i++) {
      visor.update(0.025);
      const f = visor.getWipeFrontNorm();
      if (f >= 0) fronts.push(f);
    }
    expect(counts.clip, 'squeegee wipe uses ctx.clip() slicing').toBeGreaterThan(clipsBeforeWipe);
    expect(fronts.length).toBeGreaterThan(0);
    expect(fronts[fronts.length - 1]).toBeGreaterThanOrEqual(fronts[0]);

    // Finish wipe past VISOR_WIPE_DURATION_SEC (0.42s) -> 100% crystal clear!
    for (let i = 0; i < 10; i++) {
      visor.update(VISOR_WIPE_DURATION_SEC * 0.15);
    }
    expect(visor.isWiping).toBe(false);
    expect(visor.getActiveSplatCount()).toBe(0);
    expect(visor.isClean).toBe(true);

    // 5. Strictly ZERO redraws across 120 idle frames post-wipe!
    const redrawPostWipe = visor.getRedrawCount();
    const clearPostWipe = counts.clearRect;
    for (let i = 0; i < 120; i++) {
      visor.update(1 / 180);
    }
    expect(visor.getRedrawCount()).toBe(redrawPostWipe);
    expect(counts.clearRect).toBe(clearPostWipe);

    visor.dispose();

    // 6. Headless safety: null canvas & null 2D ctx must never throw
    expect(() => {
      const headlessA = new VisorOpticsOverlay(null);
      headlessA.addSplash('blue', 1);
      headlessA.wipe();
      headlessA.update(0.2);
      headlessA.clear();
      headlessA.dispose();

      const nullCtxCanvas = { getContext: () => null } as unknown as HTMLCanvasElement;
      const headlessB = new VisorOpticsOverlay(nullCtxCanvas);
      headlessB.addSplash('purple', 1);
      headlessB.update(0.1);
      headlessB.dispose();
    }).not.toThrow();

    // 7. Zero backdrop-filter in visorOptics.ts source (180Hz-360Hz GPU hygiene!)
    const visorSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'apps/client/src/visuals/visorOptics.ts'),
      'utf8',
    );
    expect(visorSrc).not.toMatch(/backdrop-filter/i);
  });
});

// ============================================================================
// 4. Lazy Vite Practice Code-Split Unlock (`gamemodeVfx.ts`)
// ============================================================================

describe('Wave 9 Phase 1 — Lazy Vite Practice Code-Split Unlock (gamemodeVfx.ts)', () => {
  it('has ZERO static or dynamic imports from practiceVfx or practice/ in gamemodeVfx.ts', () => {
    const src = fs.readFileSync(
      path.resolve(process.cwd(), 'apps/client/src/visuals/gamemodeVfx.ts'),
      'utf8',
    );
    expect(src).not.toMatch(/from\s+['"][^'"]*practiceVfx/i);
    expect(src).not.toMatch(/import\s*\(\s*['"][^'"]*practiceVfx/i);
    expect(src).not.toMatch(/from\s+['"][^'"]*\/practice\//i);
    expect(src).not.toMatch(/import\s*\(\s*['"][^'"]*\/practice\//i);
  });
});
