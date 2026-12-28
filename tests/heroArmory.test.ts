import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three/webgpu';
import { describe, expect, it, vi } from 'vitest';
import type { TeamColor } from '../packages/bsp/src/index.js';
import type { BarrelId, MarkerId } from '../packages/sim/src/index.js';
import {
  ANODIZED_FINISH_LIST,
  ArmoryBenchController,
  HERO_BARREL_IDS,
  HERO_MARKER_IDS,
  MARKER_FACTORY_COLORS,
  MARKER_SPRING_PROFILES,
  ViewmodelSpringRig,
  buildHeroMarkerAssembly,
  createGunsmithMaterialPalette,
} from '../apps/client/src/render/armory/index.js';
import { createFirstPersonMarkerRig } from '../apps/client/src/render/models.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const ARMORY_DIR = path.join(REPO_ROOT, 'apps', 'client', 'src', 'render', 'armory');
const MODELS_PATH = path.join(REPO_ROOT, 'apps', 'client', 'src', 'render', 'models.ts');
const STYLE_CSS_PATH = path.join(REPO_ROOT, 'apps', 'client', 'src', 'style.css');

const ALL_MARKERS: readonly MarkerId[] = [
  'autococker',
  'automag',
  'carbine',
  'pgp',
  'trracer',
  'stingray',
  'vm68',
  'spyder',
];

const ALL_BARRELS: readonly BarrelId[] = ['none', 'brass', 'chrome', 'steel'];
const ALL_TEAMS: readonly TeamColor[] = ['red', 'blue', 'purple', 'yellow'];

// ============================================================================
// 1. STATIC WEBGPU / WEBGL2 & MIT OPEN-SOURCE HYGIENE GUARDRAILS
// ============================================================================

describe('Wave 3 Armory: Static WebGPU/WebGL2 & MIT hygiene guardrails', () => {
  it('enforces clean imports, zero forbidden GPU primitives, zero hardcoded user paths, and zero armory backdrop-filter', () => {
    const expectedFiles = [
      'gunsmithMaterials.ts',
      'viewmodelSprings.ts',
      'heroMarkers.ts',
      'armoryBench.ts',
      'index.ts',
    ];
    const files = fs
      .readdirSync(ARMORY_DIR, { withFileTypes: true })
      .filter((d) => d.isFile() && d.name.endsWith('.ts'))
      .map((d) => d.name);

    for (const name of expectedFiles) {
      expect(files).toContain(name);
    }

    const inspectPaths = [...expectedFiles.map((f) => path.join(ARMORY_DIR, f)), MODELS_PATH];
    for (const fullPath of inspectPaths) {
      const src = fs.readFileSync(fullPath, 'utf8');
      const label = path.basename(fullPath);
      expect(src, `bare 'three' import in ${label}`).not.toMatch(/(?:import|export)\s+[^'"]*from\s+['"]three['"]/);
      expect(src, `hardcoded Windows user path in ${label}`).not.toMatch(/[A-Za-z]:\\Users\\/);
      expect(src, `hardcoded POSIX user path in ${label}`).not.toMatch(/\/Users\/[a-z0-9_-]+\//i);
      expect(src, `textureLoad forbidden in ${label}`).not.toMatch(/\btextureLoad\s*\(/);
      expect(src, `compute shader forbidden in ${label}`).not.toMatch(/\bcompute\s*\(/);
      expect(src, `InstancedMesh forbidden in ${label}`).not.toMatch(/\bnew\s+(?:THREE\.)?InstancedMesh\b/);
    }

    // viewmodelSprings.ts must remain 100% pure math (zero Three.js or DOM dependencies)
    const springsSrc = fs.readFileSync(path.join(ARMORY_DIR, 'viewmodelSprings.ts'), 'utf8');
    expect(springsSrc).not.toMatch(/from\s+['"]three/);
    expect(springsSrc).not.toMatch(/\bdocument\b|\bwindow\b/);

    // Armory studio CSS rules must not use heavy backdrop-filter GPU blur
    const css = fs.readFileSync(STYLE_CSS_PATH, 'utf8');
    const armoryCssStart = css.indexOf('.armory-bench-root');
    expect(armoryCssStart).toBeGreaterThan(-1);
    const armoryCssSlice = css.slice(armoryCssStart);
    expect(armoryCssSlice).not.toMatch(/backdrop-filter\s*:/i);
  });
});

// ============================================================================
// 2. GUNSMITH TSL MATERIALS (6 FINISHES, 0 SHADER RECOMPILES, WET-TO-DRY PAINT)
// ============================================================================

describe('Wave 3 Armory: Gunsmith TSL materials (gunsmithMaterials.ts)', () => {
  it('switches all 6 finishes, 8 markers, 4 teams, & 4 barrels with zero shader recompiles and finite TSL cache keys', () => {
    expect(ANODIZED_FINISH_LIST.length).toBe(6);
    expect(Object.keys(MARKER_FACTORY_COLORS).sort()).toEqual([...ALL_MARKERS].sort());

    const palette = createGunsmithMaterialPalette({
      initialMarker: 'autococker',
      initialFinish: 'factory_classic',
      initialTeamColor: 'blue',
      initialBarrel: 'chrome',
    });

    const origBodyMat = palette.anodizedBodyMat;
    const origAccentMat = palette.anodizedAccentMat;
    const origBarrelMat = palette.barrelMat;

    // Every TSL material slot must produce a finite cache key without cyclic ReferenceNode recursion
    const tslMats = [
      palette.anodizedBodyMat,
      palette.anodizedAccentMat,
      palette.chromeMachinedMat,
      palette.agedBrassMat,
      palette.castReceiverMat,
      palette.smokedPolyMat,
      palette.knurledGripMat,
      palette.braidedHoseMat,
      palette.microlineMat,
      palette.barrelMat,
    ];
    for (const mat of tslMats) {
      const m = mat as unknown as {
        colorNode?: { getCacheKey?: () => number };
        normalNode?: { getCacheKey?: () => number };
        roughnessNode?: { getCacheKey?: () => number };
        metalnessNode?: { getCacheKey?: () => number };
      };
      if (m.colorNode?.getCacheKey) expect(typeof m.colorNode.getCacheKey()).toBe('number');
      if (m.normalNode?.getCacheKey) expect(typeof m.normalNode.getCacheKey()).toBe('number');
      if (m.roughnessNode?.getCacheKey) expect(typeof m.roughnessNode.getCacheKey()).toBe('number');
      if (m.metalnessNode?.getCacheKey) expect(typeof m.metalnessNode.getCacheKey()).toBe('number');
    }

    // Cycle every finish, marker, team, and barrel — material instances MUST stay identical (0 shader recompile!)
    for (const finish of ANODIZED_FINISH_LIST) {
      palette.setFinish(finish.id);
      expect(palette.getFinish()).toBe(finish.id);
      expect(palette.anodizedBodyMat).toBe(origBodyMat);
      expect(palette.anodizedAccentMat).toBe(origAccentMat);
    }
    for (const marker of ALL_MARKERS) {
      palette.applyMarkerFactoryColors(marker);
      expect(palette.getMarker()).toBe(marker);
    }
    for (const team of ALL_TEAMS) {
      palette.setTeamColor(team);
      expect(palette.getTeamColor()).toBe(team);
    }
    for (const barrel of ALL_BARRELS) {
      palette.setBarrel(barrel);
      expect(palette.getBarrel()).toBe(barrel);
      expect(palette.barrelMat).toBe(origBarrelMat);
    }

    // Wet-to-dry paint splatter lifecycle (~22s cure)
    expect(palette.getPaintState().amount).toBe(0);
    palette.addPaintSplash('purple', 0.9);
    const fresh = palette.getPaintState();
    expect(fresh.amount).toBeGreaterThan(0.5);
    expect(fresh.cure).toBeLessThan(0.1);

    for (let i = 0; i < 240; i++) {
      palette.updatePaintCure(0.1); // 24s total
    }
    const cured = palette.getPaintState();
    expect(cured.cure).toBeGreaterThanOrEqual(0.95);

    palette.clearPaintSplash();
    expect(palette.getPaintState().amount).toBe(0);

    palette.dispose();
  });
});

// ============================================================================
// 3. ALL 8 HERO CNC CAD MARKERS & 32 MARKER x BARREL COMBOS (heroMarkers.ts)
// ============================================================================

describe('Wave 3 Armory: All 8 Hero CNC CAD markers & live barrel swaps (heroMarkers.ts)', () => {
  it('builds all 8 markers x 4 barrels within <=10 draw calls, >=2,000 tris, finite verts, & live mechanics', () => {
    expect([...HERO_MARKER_IDS].sort()).toEqual([...ALL_MARKERS].sort());
    expect([...HERO_BARREL_IDS]).toEqual([...ALL_BARRELS]);

    const palette = createGunsmithMaterialPalette();

    for (const marker of ALL_MARKERS) {
      palette.applyMarkerFactoryColors(marker);
      const asm = buildHeroMarkerAssembly(marker, palette, 'none');

      // Validate hopperAnchor contract: null ONLY on pgp, present on all other 7
      if (marker === 'pgp') {
        expect(asm.hopperAnchor).toBeNull();
      } else {
        expect(asm.hopperAnchor, `${marker} hopperAnchor`).not.toBeNull();
      }

      // Validate pump flag on pgp & trracer
      const isPump = marker === 'pgp' || marker === 'trracer';
      expect(asm.leftHandFollowsPump, `${marker} leftHandFollowsPump`).toBe(isPump);

      // Verify all 4 barrels: draw-call ceiling <= 10, rich CAD mesh >= 2,000 tris, finite muzzle tip
      const muzzleZs: number[] = [];
      for (const barrel of ALL_BARRELS) {
        asm.setBarrel(barrel);
        expect(asm.getBarrel()).toBe(barrel);

        const stats = asm.getStats();
        expect(stats.visibleMeshCount, `${marker}/${barrel} draw calls`).toBeLessThanOrEqual(10);
        expect(stats.visibleMeshCount, `${marker}/${barrel} min meshes`).toBeGreaterThanOrEqual(3);
        expect(stats.visibleTriangleCount, `${marker}/${barrel} triangles`).toBeGreaterThanOrEqual(2000);
        expect(Number.isFinite(asm.muzzleTipLocal.z)).toBe(true);
        muzzleZs.push(asm.muzzleTipLocal.z);
      }

      // Stock ('none') should never be longer than upgraded steel barrel
      expect(muzzleZs[3], `${marker} steel barrel extends >= stock`).toBeLessThanOrEqual(muzzleZs[0] + 1e-4);

      // Verify all geometry vertices are finite (0 NaNs)
      asm.root.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (!mesh.isMesh) return;
        const pos = mesh.geometry.getAttribute('position');
        if (!pos) return;
        for (let i = 0; i < pos.count * 3; i += 37) {
          expect(Number.isFinite(pos.array[i]), `${marker} finite vertex`).toBe(true);
        }
      });

      // Verify live mechanical articulation (bolt / pump / trigger / CO2 twist / PGP brass follower)
      asm.animateMechanics({ boltCycle: 0, pumpPull: 0, triggerPull: 0, co2Twist: 0, ammoRatio: 1 });
      asm.root.updateMatrixWorld(true);
      const boltZ0 = asm.boltGroup.position.z;
      const leftPos0 = new THREE.Vector3();
      asm.leftHandAnchor.getWorldPosition(leftPos0);
      const followerObj = marker === 'pgp' ? asm.root.getObjectByName('pgp_ammo_follower') : null;
      const followerZ0 = followerObj ? followerObj.position.z : 0;

      asm.animateMechanics({ boltCycle: 1, pumpPull: 1, triggerPull: 1, co2Twist: 1, ammoRatio: 0 });
      asm.root.updateMatrixWorld(true);
      const leftPos1 = new THREE.Vector3();
      asm.leftHandAnchor.getWorldPosition(leftPos1);

      if (isPump) {
        expect(leftPos1.distanceTo(leftPos0), `${marker} pump moves leftHandAnchor`).toBeGreaterThan(0.02);
      } else {
        expect(Math.abs(asm.boltGroup.position.z - boltZ0), `${marker} bolt reciprocates`).toBeGreaterThan(0.01);
      }
      if (marker === 'pgp') {
        expect(followerObj, 'pgp_ammo_follower mesh present').not.toBeNull();
        expect(Math.abs(followerObj!.position.z - followerZ0), 'pgp brass follower slides as ammo drains').toBeGreaterThan(0.1);
      }

      asm.dispose();
    }

    palette.dispose();
  });
});

// ============================================================================
// 4. 2ND-ORDER PROCEDURAL VIEWMODEL SPRINGS & <40ms INSPECT INTERRUPT
// ============================================================================

describe('Wave 3 Armory: 2nd-order springs, crouch-slide cant, & <40ms inspect interrupt (viewmodelSprings.ts)', () => {
  it('converges cleanly across all 8 markers, stays zero-GC, applies 15deg slide cant, & cancels inspect in <40ms', () => {
    for (const marker of ALL_MARKERS) {
      expect(MARKER_SPRING_PROFILES[marker], `spring profile for ${marker}`).toBeDefined();
    }
    expect(MARKER_SPRING_PROFILES.pgp.pumpAction).toBe(true);
    expect(MARKER_SPRING_PROFILES.trracer.pumpAction).toBe(true);

    const rig = new ViewmodelSpringRig('autococker');

    // Zero-GC preallocated output identity
    const out1 = rig.update(1 / 180, { speed2d: 0, onGround: true });
    const out2 = rig.update(1 / 180, { speed2d: 0, onGround: true });
    expect(out1).toBe(out2);

    // Recoil impulse + 2nd-order convergence + timestep invariance (60Hz vs 240Hz)
    const rig60 = new ViewmodelSpringRig('automag');
    const rig240 = new ViewmodelSpringRig('automag');
    rig60.triggerShot(1.0);
    rig240.triggerShot(1.0);
    let o60 = rig60.update(1 / 60, { onGround: true });
    let o240 = rig240.update(1 / 240, { onGround: true });
    for (let i = 1; i < 4; i++) o240 = rig240.update(1 / 240, { onGround: true });
    expect(o60.pos[2]).toBeGreaterThan(0.005); // kicks back in +Z
    expect(o60.pos[2]).toBeCloseTo(o240.pos[2], 3);

    // Settle over 1.5s
    for (let i = 0; i < 90; i++) o60 = rig60.update(1 / 60, { onGround: true });
    expect(Math.abs(o60.pos[2])).toBeLessThan(1e-3);
    expect(Math.abs(o60.rot[0])).toBeLessThan(1e-3);

    // Mouse look-sway & landing thump deflect and return to zero
    rig.pushLookDelta(24, -12);
    rig.notifyLanding(7.5);
    const swayed = rig.update(1 / 60, { onGround: true });
    expect(Math.abs(swayed.rot[1]) + Math.abs(swayed.pos[1])).toBeGreaterThan(0.005);

    // 15deg tactical crouch-slide cant (~0.26 rad roll)
    let slideOut = rig.update(1 / 60, { speed2d: 260, onGround: true, ducked: true, crouchSliding: true });
    for (let i = 0; i < 35; i++) {
      slideOut = rig.update(1 / 60, { speed2d: 260, onGround: true, ducked: true, crouchSliding: true });
    }
    expect(Math.abs(slideOut.rot[2])).toBeGreaterThan(0.18);

    // [F] Tournament Weapon Inspect must cancel cleanly to 0 in <= 40 ms on fire / equip / CO2 / cancel!
    for (const interruptKind of ['shot', 'cancel', 'equip', 'co2'] as const) {
      rig.reset();
      rig.triggerInspect();
      expect(rig.isInspecting()).toBe(true);
      // Step 250 ms across 5x50ms clamped frames so inspect ramps fully in
      let insp = rig.update(0.05, { onGround: true });
      for (let i = 0; i < 4; i++) insp = rig.update(0.05, { onGround: true });
      expect(insp.inspectAlpha).toBeGreaterThan(0.9);

      if (interruptKind === 'shot') rig.triggerShot(1.0);
      else if (interruptKind === 'cancel') rig.cancelInspect();
      else if (interruptKind === 'equip') rig.triggerEquip();
      else rig.triggerCo2Swap();

      // Step exactly 40 ms (4 × 10 ms) -> inspectAlpha MUST reach 0 and isInspecting() MUST be false!
      for (let step = 0; step < 4; step++) {
        insp = rig.update(0.01, { onGround: true });
      }
      expect(insp.inspectAlpha, `${interruptKind} clears inspect in <= 40ms`).toBe(0);
      expect(rig.isInspecting(), `${interruptKind} isInspecting false after <= 40ms`).toBe(false);
    }
  });
});

// ============================================================================
// 5. FIRST-PERSON HERO RIG (models.ts) & ARMORY BENCH LIFECYCLE (armoryBench.ts)
// ============================================================================

describe('Wave 3 Armory: FirstPersonMarkerRig & ArmoryBenchController headless lifecycle', () => {
  it('drives Hero SoTA & Classic MD3 styles, finishes, inspect, paint splash, & 180Hz frames in models.ts', () => {
    const fp = createFirstPersonMarkerRig('purple');
    expect(fp.getVisualStyle?.()).toBe('hero_sota');
    expect(fp.getFinish?.()).toBe('factory_classic');

    fp.setFinish?.('er33t_gold');
    expect(fp.getFinish?.()).toBe('er33t_gold');

    fp.setMarker('pgp', 'brass');
    fp.setAmmoRatio?.(0.25);
    fp.triggerInspect?.();
    expect(fp.isInspecting?.()).toBe(true);
    fp.update(0.12, 0, true, false);

    // Firing interrupts inspect cleanly within <= 40ms and cycles pump
    fp.triggerRecoil(0.03);
    for (let i = 0; i < 4; i++) fp.update(0.01, 0, true, false);
    expect(fp.isInspecting?.()).toBe(false);
    fp.pushLookDelta?.(10, -5);
    fp.notifyLanding?.(6.0);
    fp.addPaintSplash?.('blue', 0.8);

    for (let i = 0; i < 60; i++) {
      fp.update(1 / 180, 220, true, i > 30);
    }
    expect(Number.isFinite(fp.root.position.x)).toBe(true);
    expect(Number.isFinite(fp.root.position.y)).toBe(true);
    expect(Number.isFinite(fp.root.position.z)).toBe(true);

    // Toggle seamlessly to classic_md3 and back to hero_sota
    fp.setVisualStyle?.('classic_md3');
    expect(fp.getVisualStyle?.()).toBe('classic_md3');
    fp.update(1 / 180, 120, true, false);
    fp.setVisualStyle?.('hero_sota');
    expect(fp.getVisualStyle?.()).toBe('hero_sota');

    fp.clearPaintSplash?.();
    fp.dispose?.();
  });

  it('exercises full ArmoryBenchController lifecycle (open, 8 markers, 4 barrels, 6 finishes, 1P view, actions, close, dispose)', () => {
    const onClose = vi.fn();
    const onLoadoutChange = vi.fn();
    const onBenchAction = vi.fn();

    const bench = new ArmoryBenchController({
      initialMarker: 'autococker',
      initialBarrel: 'chrome',
      initialFinish: 'factory_classic',
      initialTeamColor: 'blue',
      onClose,
      onLoadoutChange,
      onBenchAction,
    });

    expect(bench.isOpen()).toBe(false);
    bench.open({ marker: 'stingray', finish: 'acid_splash', teamColor: 'purple' });
    expect(bench.isOpen()).toBe(true);

    const st0 = bench.getState();
    expect(st0.marker).toBe('stingray');
    expect(st0.finish).toBe('acid_splash');
    expect(st0.teamColor).toBe('purple');
    expect(st0.viewMode).toBe('turntable');
    expect(st0.visibleDrawCalls).toBeLessThanOrEqual(10);
    expect(st0.visibleTriangles).toBeGreaterThanOrEqual(2000);

    // Cycle all 8 markers, 4 barrels, 6 finishes, 4 teams
    for (const marker of ALL_MARKERS) {
      bench.setMarker(marker);
      const st = bench.getState();
      expect(st.marker).toBe(marker);
      expect(st.visibleDrawCalls, `bench ${marker} draw calls`).toBeLessThanOrEqual(10);
      expect(st.visibleTriangles, `bench ${marker} tris`).toBeGreaterThanOrEqual(2000);
    }
    for (const barrel of ALL_BARRELS) {
      bench.setBarrel(barrel);
      expect(bench.getState().barrel).toBe(barrel);
    }
    for (const finish of ANODIZED_FINISH_LIST) {
      bench.setFinish(finish.id);
      expect(bench.getState().finish).toBe(finish.id);
    }
    for (const team of ALL_TEAMS) {
      bench.setTeamColor(team);
      expect(bench.getState().teamColor).toBe(team);
    }

    // Orbit, zoom, reset camera, toggle 1P Combat View, and preview all bench actions
    bench.orbitBy(0.4, 0.15);
    bench.zoomBy(-0.15);
    bench.update(0.05);
    bench.resetCamera();

    bench.setViewMode('first_person');
    expect(bench.getState().viewMode).toBe('first_person');
    bench.setVisualStyle('classic_md3');
    expect(bench.getState().visualStyle).toBe('classic_md3');
    bench.setVisualStyle('hero_sota');
    expect(bench.getState().visualStyle).toBe('hero_sota');

    bench.triggerFire();
    bench.triggerPump();
    bench.triggerInspect();
    bench.triggerCo2Swap();
    bench.triggerPaintSplash('red');
    expect(bench.getState().paintAmount).toBeGreaterThan(0);

    for (let i = 0; i < 12; i++) {
      bench.update(1 / 60);
    }
    bench.clearPaintSplash();
    expect(bench.getState().paintAmount).toBe(0);

    expect(onLoadoutChange).toHaveBeenCalled();
    expect(onBenchAction).toHaveBeenCalledWith('fire');
    expect(onBenchAction).toHaveBeenCalledWith('paint_splash');

    bench.close();
    expect(bench.isOpen()).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(1);

    bench.dispose();
  });
});
