import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as THREE from 'three/webgpu';
import type { TeamColorsMap, TeamId } from '../packages/bsp/src/index.js';
import {
  BRIGHT_SNOW_BACKDROP_HEX,
  DARK_BUNKER_BACKDROP_HEX,
  MAX_VISIBILITY_RIM_STRENGTH,
  TEAM_PALETTE_MODES,
  auditColorAgainstBackdrops,
  oklabDeltaE,
  resolveTeamDisplayHex,
  simulateColorblindRgb,
  wcagContrastRatio,
  type TeamPaletteMode,
} from '../apps/client/src/visuals/teamPalette.js';
import {
  applyLookPackSurfaceUniforms,
  applyLookPackToEngine,
  resolveLookPack,
  type LookPackId,
} from '../apps/client/src/visuals/lookPacks.js';
import {
  CROUCH_SLIDE_ROLL_MAX_DEG,
  MAX_LANDING_DIP_M,
  SPEED_FOV_MAX_ADD_DEG,
  CameraJuiceController,
  CombatFeedbackController,
  stepCriticallyDampedSpring,
  type CameraFeelMode,
} from '../apps/client/src/visuals/cameraJuice.js';
import {
  DEFAULT_PLAYER_IQM_URL,
  buildIqmBufferGeometry,
  createIqmSkeleton,
  parseIqm,
  registerLoadedPlayerIqm,
} from '../apps/client/src/render/iqmLoader.js';
import {
  PAINT_HIT_DRY_DURATION_SEC,
  createCharacterRig,
  createIqmAthleteMaterial,
} from '../apps/client/src/render/characterRig.js';

const PBALL_DIR =
  process.env.DP3_PBALL_DIR || path.resolve(process.cwd(), '../DP3/DP3-RTX-main/Q2RTX/pball');

const FOUR_TEAM_MAP_COLORS: TeamColorsMap = {
  1: 'red',
  2: 'blue',
  3: 'purple',
  4: 'yellow',
};

const ALL_TEAMS: readonly TeamId[] = [1, 2, 3, 4];

function readPballBytes(relPath: string): Uint8Array | null {
  const full = path.join(PBALL_DIR, relPath);
  if (!fs.existsSync(full)) return null;
  return new Uint8Array(fs.readFileSync(full));
}

function compileMeshDualBackend(
  obj: THREE.Object3D,
  label: string,
): {
  wgsl: { vertexShader: string; fragmentShader: string };
  glsl: { vertexShader: string; fragmentShader: string };
} {
  const g = globalThis as unknown as { ImageBitmap?: unknown };
  if (typeof g.ImageBitmap === 'undefined') {
    g.ImageBitmap = class ImageBitmapStub {};
  }

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(90, 16 / 9, 0.06, 200);
  const sun = new THREE.DirectionalLight(0xffffff, 1.8);
  sun.position.set(10, 20, 10);
  scene.add(sun);
  scene.add(new THREE.HemisphereLight(0xaaccff, 0x332211, 0.8));

  // 1. WebGPU WGSLNodeBuilder
  const wgslCanvas = {
    width: 1280,
    height: 720,
    style: {},
    getContext: () => null,
    addEventListener: () => {},
    removeEventListener: () => {},
  } as unknown as HTMLCanvasElement;
  const wgslRenderer = new THREE.WebGPURenderer({ canvas: wgslCanvas });
  (wgslRenderer as unknown as { _initialized: boolean })._initialized = true;
  const wgslBackend = wgslRenderer.backend as unknown as {
    createNodeBuilder: (o: THREE.Object3D, r: THREE.WebGPURenderer) => {
      scene: THREE.Scene;
      camera: THREE.Camera;
      lightsNode: THREE.LightsNode;
      vertexShader: string;
      fragmentShader: string;
      build: () => void;
    };
    compatibilityMode: boolean;
    getMaxAnisotropy: () => number;
    hasFeature: () => boolean;
    hasCompatibility: () => boolean;
  };
  wgslBackend.compatibilityMode = false;
  wgslBackend.getMaxAnisotropy = () => 8;
  wgslBackend.hasFeature = () => false;
  wgslBackend.hasCompatibility = () => false;

  const wgslBuilder = wgslBackend.createNodeBuilder(obj, wgslRenderer);
  wgslBuilder.scene = scene;
  wgslBuilder.camera = camera;
  wgslBuilder.lightsNode = new THREE.LightsNode().setLights([sun]);
  expect(() => wgslBuilder.build(), `${label} WGSL build`).not.toThrow();

  const wgslVert = String(wgslBuilder.vertexShader ?? '');
  const wgslFrag = String(wgslBuilder.fragmentShader ?? '');
  expect(wgslVert.length, `${label} WGSL vert`).toBeGreaterThan(100);
  expect(wgslFrag.length, `${label} WGSL frag`).toBeGreaterThan(100);
  expect(wgslVert, `${label} WGSL vert NaN/undefined`).not.toMatch(/\bundefined\b|\bNaN\b/);
  expect(wgslFrag, `${label} WGSL frag NaN/undefined`).not.toMatch(/\bundefined\b|\bNaN\b/);

  // 2. WebGL2 GLSLNodeBuilder
  const stubGl = {
    getExtension: () => null,
    getParameter: () => 8,
    MAX_TEXTURE_IMAGE_UNITS: 0x8872,
    MAX_VERTEX_TEXTURE_IMAGE_UNITS: 0x8b4c,
    MAX_COMBINED_TEXTURE_IMAGE_UNITS: 0x8b4d,
  };
  const glslCanvas = {
    width: 1280,
    height: 720,
    style: {},
    getContext: () => stubGl,
    addEventListener: () => {},
    removeEventListener: () => {},
  } as unknown as HTMLCanvasElement;
  const glslRenderer = new THREE.WebGPURenderer({ canvas: glslCanvas, forceWebGL: true });
  (glslRenderer as unknown as { _initialized: boolean })._initialized = true;
  const glslBackend = glslRenderer.backend as unknown as {
    createNodeBuilder: (o: THREE.Object3D, r: THREE.WebGPURenderer) => {
      scene: THREE.Scene;
      camera: THREE.Camera;
      lightsNode: THREE.LightsNode;
      vertexShader: string;
      fragmentShader: string;
      build: () => void;
    };
    compatibilityMode: boolean;
    getMaxAnisotropy: () => number;
    hasFeature: () => boolean;
    hasCompatibility: () => boolean;
    gl: unknown;
  };
  glslBackend.gl = stubGl;
  glslBackend.compatibilityMode = true;
  glslBackend.getMaxAnisotropy = () => 8;
  glslBackend.hasFeature = () => false;
  glslBackend.hasCompatibility = () => false;

  const glslBuilder = glslBackend.createNodeBuilder(obj, glslRenderer);
  glslBuilder.scene = scene;
  glslBuilder.camera = camera;
  glslBuilder.lightsNode = new THREE.LightsNode().setLights([sun]);
  expect(() => glslBuilder.build(), `${label} GLSL build`).not.toThrow();

  const glslVert = String(glslBuilder.vertexShader ?? '');
  const glslFrag = String(glslBuilder.fragmentShader ?? '');
  expect(glslVert.length, `${label} GLSL vert`).toBeGreaterThan(100);
  expect(glslFrag.length, `${label} GLSL frag`).toBeGreaterThan(100);
  expect(glslVert, `${label} GLSL vert NaN/undefined`).not.toMatch(/\bundefined\b|\bNaN\b/);
  expect(glslFrag, `${label} GLSL frag NaN/undefined`).not.toMatch(/\bundefined\b|\bNaN\b/);

  return {
    wgsl: { vertexShader: wgslVert, fragmentShader: wgslFrag },
    glsl: { vertexShader: glslVert, fragmentShader: glslFrag },
  };
}

// ============================================================================
// 1. Competitive Team Palette Readability (Snow + Dark Bunker + CVD)
// ============================================================================

describe('Wave 7 Phase 1 — Competitive Team Palette Readability', () => {
  it('enforces snow (#e6eef5) and dark bunker (#1a202c) contrast bounds across all 4 teams & all 4 modes', () => {
    expect(BRIGHT_SNOW_BACKDROP_HEX).toBe(0xe6eef5);
    expect(DARK_BUNKER_BACKDROP_HEX).toBe(0x1a202c);

    for (const mode of TEAM_PALETTE_MODES) {
      const hexes = ALL_TEAMS.map((team) =>
        resolveTeamDisplayHex(team, FOUR_TEAM_MAP_COLORS, mode, 1),
      );

      for (let i = 0; i < ALL_TEAMS.length; i++) {
        const hex = hexes[i];
        const label = `${mode} team ${ALL_TEAMS[i]} (0x${hex.toString(16).padStart(6, '0')})`;
        const report = auditColorAgainstBackdrops(hex);

        expect(report.hex, `${label} clean hex`).toBe(hex);
        expect(report.snowDeltaE, `${label} snowDeltaE match`).toBeCloseTo(
          oklabDeltaE(hex, BRIGHT_SNOW_BACKDROP_HEX),
          8,
        );
        expect(report.bunkerDeltaE, `${label} bunkerDeltaE match`).toBeCloseTo(
          oklabDeltaE(hex, DARK_BUNKER_BACKDROP_HEX),
          8,
        );
        expect(report.bunkerWcag, `${label} bunkerWcag match`).toBeCloseTo(
          wcagContrastRatio(hex, DARK_BUNKER_BACKDROP_HEX),
          8,
        );

        // Snow readability: >= 0.165 across all 4 modes; >= 0.20 on classic, deutan, tritan
        expect(report.snowDeltaE, `${label} snow ΔE >= 0.165`).toBeGreaterThanOrEqual(0.165);
        if (mode !== 'forced_high_contrast') {
          expect(report.snowDeltaE, `${label} snow ΔE >= 0.20`).toBeGreaterThanOrEqual(0.2);
        }

        // Dark bunker readability: WCAG >= 2.85 (>= 4.5 on classic & high-contrast), Oklab ΔE >= 0.27
        expect(report.bunkerWcag, `${label} dark bunker WCAG >= 2.85`).toBeGreaterThanOrEqual(2.85);
        if (mode === 'classic_map' || mode === 'forced_high_contrast') {
          expect(report.bunkerWcag, `${label} dark bunker WCAG >= 4.5`).toBeGreaterThanOrEqual(4.5);
        }
        expect(report.bunkerDeltaE, `${label} dark bunker ΔE >= 0.27`).toBeGreaterThanOrEqual(0.27);
      }
    }

    // Non-finite hex fallback stays clean & finite
    const nanReport = auditColorAgainstBackdrops(Number.NaN);
    expect(nanReport.hex).toBe(0);
    expect(Number.isFinite(nanReport.snowDeltaE)).toBe(true);
    expect(Number.isFinite(nanReport.bunkerWcag)).toBe(true);
  });

  it('preserves strict Machado 2009 pairwise CVD separation (deutan >= 0.22, tritan >= 0.20)', () => {
    const checkMinCvdDe = (mode: TeamPaletteMode, kind: 'deutan' | 'tritan', minRequired: number) => {
      const hexes = ALL_TEAMS.map((t) => resolveTeamDisplayHex(t, FOUR_TEAM_MAP_COLORS, mode, 1));
      let minDe = Number.POSITIVE_INFINITY;
      for (let i = 0; i < hexes.length; i++) {
        for (let j = i + 1; j < hexes.length; j++) {
          const simA = simulateColorblindRgb(hexes[i], kind);
          const simB = simulateColorblindRgb(hexes[j], kind);
          const de = oklabDeltaE(simA, simB);
          if (de < minDe) minDe = de;
        }
      }
      expect(minDe, `${mode} ${kind} min pairwise ΔE`).toBeGreaterThanOrEqual(minRequired);
    };

    checkMinCvdDe('colorblind_deutan', 'deutan', 0.22);
    checkMinCvdDe('colorblind_tritan', 'tritan', 0.2);
  });
});

// ============================================================================
// 2. Top-12 Tournament Map Lighting Balance (`lookPacks.ts`)
// ============================================================================

describe('Wave 7 Phase 1 — Top-12 Tournament Map Lighting Balance', () => {
  const TOP_12_PLUS_2: readonly { map: string; expectedPack: LookPackId; isSnow?: boolean }[] = [
    { map: 'pbcup', expectedPack: 'pbcup', isSnow: true },
    { map: 'blitz', expectedPack: 'blitz' },
    { map: 'castle1', expectedPack: 'castle1' },
    { map: 'shazam33', expectedPack: 'shazam33' },
    { map: 'midnight', expectedPack: 'midnight2' },
    { map: 'midnight2', expectedPack: 'midnight2' },
    { map: 'propaint1', expectedPack: 'castle1' },
    { map: 'pbcup_sassault', expectedPack: 'pbcup', isSnow: true },
    { map: 'airtime', expectedPack: 'shazam33' },
    { map: 'shazam44', expectedPack: 'shazam33' },
    { map: 'kaos', expectedPack: 'blitz' },
    { map: 'italy', expectedPack: 'castle1' },
    { map: 'icecap', expectedPack: 'pbcup', isSnow: true },
    { map: 'pbcup_2fort5', expectedPack: 'pbcup', isSnow: true },
  ];

  it('resolves all Top-12 (+ icecap/pbcup_2fort5) maps intentionally within competitive exposure/shadow/snow bounds', () => {
    for (const { map, expectedPack, isSnow } of TOP_12_PLUS_2) {
      const pack = resolveLookPack(map);
      expect(pack.id, `${map} resolved pack`).toBe(expectedPack);

      // Path & extension normalization must resolve identically
      expect(resolveLookPack(`maps/${map}.bsp`).id, `maps/${map}.bsp`).toBe(expectedPack);
      expect(resolveLookPack(`pball\\maps\\${map.toUpperCase()}.BSP`).id, `upper ${map}`).toBe(
        expectedPack,
      );

      // Strict competitive lighting bounds
      expect(pack.exposure, `${map} exposure >= 0.94`).toBeGreaterThanOrEqual(0.94);
      expect(pack.exposure, `${map} exposure <= 1.14`).toBeLessThanOrEqual(1.14);
      expect(pack.sunIntensity, `${map} sunIntensity >= 1.60`).toBeGreaterThanOrEqual(1.6);
      expect(pack.sunIntensity, `${map} sunIntensity <= 2.25`).toBeLessThanOrEqual(2.25);
      expect(pack.hemiIntensity, `${map} hemiIntensity >= 0.98`).toBeGreaterThanOrEqual(0.98);
      expect(pack.fillIntensity, `${map} fillIntensity >= 0.62`).toBeGreaterThanOrEqual(0.62);
      expect(pack.fogDensity, `${map} fogDensity >= 0.0008`).toBeGreaterThanOrEqual(0.0008);
      expect(pack.fogDensity, `${map} fogDensity <= 0.0030`).toBeLessThanOrEqual(0.003);

      // Snow maps: zero blinding specular glare (even at ULTRA 1.15x glint scaling!)
      if (isSnow) {
        expect(pack.surface.snowLumaCap, `${map} snowLumaCap <= 0.78`).toBeLessThanOrEqual(0.78);
        expect(pack.surface.glintStrength, `${map} glintStrength <= 0.34`).toBeLessThanOrEqual(0.34);
        expect(
          pack.surface.glintStrength * 1.15,
          `${map} ULTRA glintStrength <= 0.34`,
        ).toBeLessThanOrEqual(0.34);
      }

      // Finite CDL grading knobs
      for (const n of [
        ...pack.cdl.slope,
        ...pack.cdl.offset,
        ...pack.cdl.power,
        pack.cdl.saturation,
        pack.cdl.vibrance,
        pack.cdl.agxExposureScale,
      ]) {
        expect(Number.isFinite(n), `${map} finite cdl`).toBe(true);
      }
    }

    // Exercise applyLookPackSurfaceUniforms across quality tiers without throwing
    applyLookPackSurfaceUniforms(resolveLookPack('pbcup'), 'esports');
    applyLookPackSurfaceUniforms(resolveLookPack('midnight2'), 'ultra');
    applyLookPackSurfaceUniforms(resolveLookPack('blitz'), 'raw');
  });

  it('reuses existing THREE.FogExp2 in-place across applyLookPackToEngine calls (0 FogExp2 reallocation)', () => {
    const scene = new THREE.Scene();
    const initialFog = new THREE.FogExp2(0x112233, 0.001);
    scene.fog = initialFog;

    const sunLight = new THREE.DirectionalLight(0xffffff, 1.0);
    const hemiLight = new THREE.HemisphereLight(0xffffff, 0x222222, 1.0);
    const fillLight = new THREE.DirectionalLight(0xffffff, 0.5);
    const viewmodelLight = new THREE.PointLight(0xffffff, 1.0);
    const skyDome = new THREE.Mesh(
      new THREE.SphereGeometry(10, 8, 6),
      new THREE.MeshBasicMaterial({ color: 0x000000 }),
    );
    const skyCube = new THREE.CubeTexture();
    const renderer = {
      toneMapping: THREE.NeutralToneMapping as THREE.ToneMapping,
      toneMappingExposure: 1.0,
      setClearColor: () => {},
    };
    const center = new THREE.Vector3(10, 4, -8);

    for (const mapName of ['pbcup', 'midnight2', 'castle1', 'blitz', 'shazam33']) {
      const pack = applyLookPackToEngine({
        mapName,
        scene,
        renderer,
        sunLight,
        hemiLight,
        fillLight,
        viewmodelLight,
        skyDome,
        skyCube,
        preset: 'esports',
        arenaCenter: center,
        mapSunDirThree: new THREE.Vector3(0.4, 0.8, 0.3),
      });
      // Must mutate existing FogExp2 in-place instead of allocating a new FogExp2!
      expect(scene.fog, `${mapName} fog identity preserved`).toBe(initialFog);
      expect((scene.fog as THREE.FogExp2).density, `${mapName} fog density`).toBeCloseTo(
        pack.fogDensity,
        6,
      );
      expect((scene.fog as THREE.FogExp2).color.getHex(), `${mapName} fog hex`).toBe(pack.fogColor);
      expect(sunLight.intensity).toBe(pack.sunIntensity);
      expect(hemiLight.intensity).toBe(pack.hemiIntensity);
      expect(fillLight.intensity).toBe(pack.fillIntensity);
      expect(Number.isFinite(sunLight.position.x)).toBe(true);
      expect(Number.isFinite(sunLight.position.y)).toBe(true);
      expect(Number.isFinite(sunLight.position.z)).toBe(true);
    }

    skyDome.geometry.dispose();
    (skyDome.material as THREE.Material).dispose();
  });
});

// ============================================================================
// 3. Dual-Backend `characterRig.ts` Compilation, Anti-Wallhack & Cache Coherence
// ============================================================================

describe('Wave 7 Phase 1 — CharacterRig Dual-Backend Compilation, Anti-Wallhack & Zero-Churn', () => {
  it('enforces depthTest===true, 1 SkinnedMesh <=7 attrs, dual WGSL+GLSL compilation, palette cache coherence & splat drying', () => {
    // 1. Standalone IQM material dual-backend compilation (works even without retail pball assets)
    const iqmBytes = readPballBytes('players/male/tris.iqm');
    let hasIqm = false;
    let iqmBuiltGeo: THREE.BufferGeometry | null = null;
    if (iqmBytes) {
      const parsed = parseIqm(iqmBytes);
      registerLoadedPlayerIqm(parsed, DEFAULT_PLAYER_IQM_URL);
      iqmBuiltGeo = buildIqmBufferGeometry(parsed);
      hasIqm = true;
    }

    const rig = createCharacterRig('red');
    const resolvedDeutan = rig.applyTeamPalette(
      2,
      1,
      { 1: 'red', 2: 'blue', 3: 'purple', 4: 'yellow' },
      'colorblind_deutan',
      0.35,
    );
    expect(resolvedDeutan.hex).toBe(
      resolveTeamDisplayHex(2, FOUR_TEAM_MAP_COLORS, 'colorblind_deutan', 1),
    );
    expect(rig.getVisibilityRimState()).toEqual({ enabled: true, strength: 0.35 });

    // Oversized rim request must clamp strictly to MAX_VISIBILITY_RIM_STRENGTH (0.35)
    rig.setVisibilityRim(true, 99);
    expect(rig.getVisibilityRimState().strength).toBe(MAX_VISIBILITY_RIM_STRENGTH);

    // Repeat applyTeamPalette with fresh mapColors literal -> cached identical reference & values!
    const firstCached = rig.applyTeamPalette(
      2,
      1,
      { 1: 'red', 2: 'blue', 3: 'purple', 4: 'yellow' },
      'colorblind_deutan',
      0.35,
    );
    const secondCached = rig.applyTeamPalette(
      2,
      1,
      { 1: 'red', 2: 'blue', 3: 'purple', 4: 'yellow' },
      'colorblind_deutan',
      0.35,
    );
    expect(secondCached).toBe(firstCached);

    // Manual override MUST invalidate/override cache coherently when applyTeamPalette is called again
    rig.setDisplayColor(0x112233);
    rig.setVisibilityRim(false);
    expect(rig.getVisibilityRimState()).toEqual({ enabled: false, strength: 0 });
    const reapplied = rig.applyTeamPalette(
      2,
      1,
      { 1: 'red', 2: 'blue', 3: 'purple', 4: 'yellow' },
      'colorblind_deutan',
      0.35,
    );
    expect(reapplied.hex).toBe(firstCached.hex);
    expect(rig.getVisibilityRimState()).toEqual({ enabled: true, strength: 0.35 });

    // Add paint hit + verify wet-to-dry progression over PAINT_HIT_DRY_DURATION_SEC (12s)
    rig.addPaintHitFromOffset([0, 0, 8], 'blue', 'torso', 0.22);
    expect(rig.getPaintHitCount()).toBe(1);
    expect(rig.getPaintHits()[0].wetness).toBe(1.0);

    rig.update(PAINT_HIT_DRY_DURATION_SEC * 0.5);
    const midHit = rig.getPaintHits()[0];
    expect(midHit.wetness).toBeGreaterThan(0.1);
    expect(midHit.wetness).toBeLessThan(0.9);

    rig.update(PAINT_HIT_DRY_DURATION_SEC);
    const dryHit = rig.getPaintHits()[0];
    expect(dryHit.wetness).toBe(0);
    // Post-dry idle updates must remain stable & keep splat visible
    rig.update(5.0);
    expect(rig.getPaintHitCount()).toBe(1);
    expect(rig.getPaintHits()[0].wetness).toBe(0);

    // Strict anti-wallhack invariant (`depthTest === true` on EVERY material in the rig)
    let checkedMaterials = 0;
    let skinnedCount = 0;
    let compiledTargets = 0;
    rig.root.traverse((obj) => {
      if (!(obj as THREE.Mesh).isMesh) return;
      const mesh = obj as THREE.Mesh;
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const m of mats) {
        if (!m) continue;
        expect(m.depthTest, `${mesh.name || 'rig_mesh'} depthTest`).toBe(true);
        checkedMaterials++;
      }
      if ((mesh as THREE.SkinnedMesh).isSkinnedMesh) {
        skinnedCount++;
        const attrCount = Object.keys(mesh.geometry.attributes).length;
        expect(attrCount, `IQM SkinnedMesh attrs (${attrCount} <= 7)`).toBeLessThanOrEqual(7);
        compileMeshDualBackend(mesh, 'CharacterRig.iqmSkinnedMesh');
        compiledTargets++;
      }
    });
    expect(checkedMaterials).toBeGreaterThan(0);

    if (hasIqm && rig.isUsingIqm()) {
      expect(skinnedCount).toBe(1);
      expect(compiledTargets).toBe(1);
    }

    // Also explicitly compile a standalone procedural-path CharacterRig material + standalone IQM athlete material
    // on BOTH WGSLNodeBuilder (WebGPU) AND GLSLNodeBuilder (WebGL2)!
    const iqmHandle = createIqmAthleteMaterial({
      teamHex: resolvedDeutan.hex,
      visibilityRimStrength: 0.35,
    });
    expect(iqmHandle.material.depthTest).toBe(true);
    let testIqmMesh: THREE.Object3D;
    if (iqmBytes && iqmBuiltGeo) {
      const parsed = parseIqm(iqmBytes);
      const skel = createIqmSkeleton(parsed);
      const sm = new THREE.SkinnedMesh(iqmBuiltGeo, iqmHandle.material);
      sm.add(skel.rootBone);
      sm.bind(skel.skeleton);
      testIqmMesh = sm;
    } else {
      const fallbackGeo = new THREE.BoxGeometry(0.5, 1.7, 0.3);
      const count = fallbackGeo.getAttribute('position').count;
      fallbackGeo.setAttribute('aPartRect', new THREE.Float32BufferAttribute(new Float32Array(count * 4), 4));
      fallbackGeo.setAttribute('aPartParams', new THREE.Float32BufferAttribute(new Float32Array(count * 4), 4));
      testIqmMesh = new THREE.Mesh(fallbackGeo, iqmHandle.material);
    }
    compileMeshDualBackend(testIqmMesh, 'IqmAthleteMaterial');

    // Compile first procedural kit mesh inside rig (ensures procedural fallback compiles cleanly on BOTH backends!)
    let compiledProc = false;
    rig.root.traverse((obj) => {
      if (compiledProc) return;
      if ((obj as THREE.Mesh).isMesh && !(obj as THREE.SkinnedMesh).isSkinnedMesh) {
        const m = (obj as THREE.Mesh).material;
        if (m && (m as THREE.NodeMaterial).isNodeMaterial) {
          compileMeshDualBackend(obj, `CharacterRig.procNodeMesh(${obj.name || 'part'})`);
          compiledProc = true;
        }
      }
    });
    expect(compiledProc).toBe(true);

    // Clean clearPaintHits & dispose
    rig.clearPaintHits();
    expect(rig.getPaintHitCount()).toBe(0);
    rig.dispose();
    iqmHandle.material.dispose();
    iqmBuiltGeo?.dispose();
  });
});

// ============================================================================
// 4. Zero-NaN & Bounded Tactile Damping (`cameraJuice.ts`)
// ============================================================================

describe('Wave 7 Phase 1 — CameraJuice Zero-NaN, Bounded Damping & CombatFeedback', () => {
  const ALL_FEEL_MODES: readonly CameraFeelMode[] = ['pure_q2', 'subtle', 'esports_full'];
  const MAX_ROLL_RAD = (CROUCH_SLIDE_ROLL_MAX_DEG * Math.PI) / 180;

  it('stays strictly finite and zero-alloc across extreme/NaN dt & adversarial inputs on all feel modes', () => {
    const badDts = [0, -0.5, 10, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN, 0.016];

    for (const mode of ALL_FEEL_MODES) {
      const ctrl = new CameraJuiceController({ feelMode: mode, speedFovEnabled: true, baseFovDeg: 98 });
      const initialRef = ctrl.output;

      ctrl.pushMouseDelta(Number.NaN, Number.POSITIVE_INFINITY);
      ctrl.pushMouseDelta(50000, -50000);
      ctrl.notifyLanding(Number.NaN);
      ctrl.notifyLanding(Number.POSITIVE_INFINITY);
      ctrl.notifyLanding(999);

      for (const dt of badDts) {
        const out = ctrl.update({
          dt,
          yawRad: Number.isFinite(dt) ? dt : Number.NaN,
          velX: dt === 10 ? Number.POSITIVE_INFINITY : 99999,
          velY: Number.NaN,
          velZ: -99999,
          onGround: true,
          crouchSliding: true,
          mouseDx: Number.NaN,
          mouseDy: Number.NEGATIVE_INFINITY,
          landingImpactMps: Number.isNaN(dt) ? Number.NaN : 40,
        });

        expect(out, `${mode} zero-alloc output identity`).toBe(initialRef);
        expect(out.cameraPitchDeltaRad, `${mode} zero pitch aim interference`).toBe(0);
        expect(out.cameraYawDeltaRad, `${mode} zero yaw aim interference`).toBe(0);
        expect(Number.isFinite(out.eyeOffsetY), `${mode} finite eyeOffsetY`).toBe(true);
        expect(Number.isFinite(out.cameraRollRad), `${mode} finite cameraRollRad`).toBe(true);
        expect(Number.isFinite(out.fovAdditiveDeg), `${mode} finite fovAdditiveDeg`).toBe(true);
        expect(Number.isFinite(out.effectiveFovDeg), `${mode} finite effectiveFovDeg`).toBe(true);
        for (let i = 0; i < 3; i++) {
          expect(Number.isFinite(out.viewmodelOffsetPos[i]), `${mode} vmPos[${i}]`).toBe(true);
          expect(Number.isFinite(out.viewmodelOffsetRot[i]), `${mode} vmRot[${i}]`).toBe(true);
        }

        expect(out.eyeOffsetY).toBeLessThanOrEqual(0);
        expect(out.eyeOffsetY).toBeGreaterThanOrEqual(-MAX_LANDING_DIP_M - 1e-6);
        expect(Math.abs(out.cameraRollRad)).toBeLessThanOrEqual(MAX_ROLL_RAD + 1e-6);
        expect(out.fovAdditiveDeg).toBeGreaterThanOrEqual(0);
        expect(out.fovAdditiveDeg).toBeLessThanOrEqual(SPEED_FOV_MAX_ADD_DEG + 1e-6);

        if (mode === 'pure_q2') {
          expect(out.eyeOffsetY).toBe(0);
          expect(out.cameraRollRad).toBe(0);
          expect(out.fovAdditiveDeg).toBe(0);
          expect(out.effectiveFovDeg).toBe(98);
          expect(out.viewmodelOffsetPos).toEqual([0, 0, 0]);
          expect(out.viewmodelOffsetRot).toEqual([0, 0, 0]);
        }
      }
    }

    // Direct spring overflow / poisoned-state safety (`omega * dt >= 32` must NOT yield Infinity*0 = NaN!)
    const poisoned = { value: Number.NaN, velocity: Number.POSITIVE_INFINITY };
    expect(stepCriticallyDampedSpring(poisoned, 1.5, 22, 100)).toBe(1.5);
    expect(poisoned.velocity).toBe(0);
  });

  it('bounds 100x rapid firing/landing/strafe/slide impulses with zero positive landing bounce and clean recovery', () => {
    const ctrl = new CameraJuiceController({ feelMode: 'esports_full', speedFovEnabled: true, baseFovDeg: 100 });
    let minDipObserved = 0;
    let maxRollObserved = 0;

    for (let i = 0; i < 100; i++) {
      if (i % 4 === 0) ctrl.notifyLanding(12);
      ctrl.pushMouseDelta(i % 2 === 0 ? 140 : -140, i % 3 === 0 ? 85 : -85);
      const out = ctrl.update({
        dt: 1 / 180,
        yawRad: 0,
        velX: 520,
        velY: i < 50 ? 480 : -480,
        velZ: -120,
        onGround: true,
        crouchSliding: i >= 20 && i < 40,
      });

      expect(out.cameraPitchDeltaRad).toBe(0);
      expect(out.cameraYawDeltaRad).toBe(0);
      expect(out.eyeOffsetY).toBeLessThanOrEqual(0);
      expect(out.eyeOffsetY).toBeGreaterThanOrEqual(-MAX_LANDING_DIP_M - 1e-6);
      expect(Math.abs(out.cameraRollRad)).toBeLessThanOrEqual(MAX_ROLL_RAD + 1e-6);
      expect(out.fovAdditiveDeg).toBeGreaterThanOrEqual(0);
      expect(out.fovAdditiveDeg).toBeLessThanOrEqual(SPEED_FOV_MAX_ADD_DEG + 1e-6);

      if (out.eyeOffsetY < minDipObserved) minDipObserved = out.eyeOffsetY;
      if (Math.abs(out.cameraRollRad) > maxRollObserved) maxRollObserved = Math.abs(out.cameraRollRad);
    }

    // Confirm springs actually responded during the 100-frame burst
    expect(minDipObserved).toBeLessThan(-0.01);
    expect(maxRollObserved).toBeGreaterThan(0.002);

    // 1.5s calm idle recovery -> every spring returns cleanly to 0 with zero overshoot
    for (let i = 0; i < 270; i++) {
      const out = ctrl.update({
        dt: 1 / 180,
        yawRad: 0,
        velX: 0,
        velY: 0,
        velZ: 0,
        onGround: true,
        crouchSliding: false,
      });
      expect(out.eyeOffsetY).toBeLessThanOrEqual(0);
    }

    expect(Math.abs(ctrl.output.eyeOffsetY)).toBeLessThan(1e-4);
    expect(Math.abs(ctrl.output.cameraRollRad)).toBeLessThan(1e-4);
    expect(Math.abs(ctrl.output.fovAdditiveDeg)).toBeLessThan(1e-3);
    expect(Math.abs(ctrl.output.viewmodelOffsetPos[0])).toBeLessThan(1e-4);
    expect(Math.abs(ctrl.output.viewmodelOffsetRot[2])).toBeLessThan(1e-4);
  });

  it('handles backwards timestamps and NaN safely in CombatFeedbackController', () => {
    const fb = new CombatFeedbackController();
    expect(fb.recordTag('red', true, 10000)).toBe('');
    expect(fb.state.streakCount).toBe(1);
    expect(fb.recordTag('red', true, 12000)).toBe('DOUBLE TAG');
    expect(fb.state.streakCount).toBe(2);

    // Backwards clock jump must NOT inflate streak (resets cleanly to 1)
    expect(fb.recordTag('red', true, 5000)).toBe('');
    expect(fb.state.streakCount).toBe(1);

    // NaN timestamp & adversarial dt values must stay strictly finite
    expect(() => fb.recordTag('blue', true, Number.NaN)).not.toThrow();
    for (const dt of [Number.NaN, -1, 0, Number.POSITIVE_INFINITY, 0.05, 0.5]) {
      const st = fb.update(dt);
      expect(Number.isFinite(st.hitmarkerScale)).toBe(true);
      expect(Number.isFinite(st.hitmarkerOpacity)).toBe(true);
      expect(Number.isFinite(st.cornerFlashOpacity)).toBe(true);
      expect(Number.isFinite(st.streakScale)).toBe(true);
      expect(Number.isFinite(st.streakOpacity)).toBe(true);
    }
  });
});
