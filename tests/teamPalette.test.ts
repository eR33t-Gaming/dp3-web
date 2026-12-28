import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as THREE from 'three/webgpu';
import type { TeamColorsMap, TeamId } from '../packages/bsp/src/index.js';
import {
  CLASSIC_TEAM_HEX,
  DEFAULT_TEAM_PALETTE_MODE,
  DEFAULT_VISIBILITY_RIM_STRENGTH,
  MAX_VISIBILITY_RIM_STRENGTH,
  NEUTRAL_DISPLAY_HEX,
  TEAM_PALETTE_METADATA,
  TEAM_PALETTE_MODES,
  clampVisibilityRimStrength,
  hexToCss,
  isTeamPaletteMode,
  oklabDeltaE,
  resolvePlayerDisplayColor,
  resolveTeamDisplayHex,
  simulateColorblindRgb,
  srgbToOklab,
  srgbToRelativeLuminance,
  wcagContrastRatio,
  type TeamPaletteMode,
} from '../apps/client/src/visuals/teamPalette.js';
import {
  DEFAULT_PLAYER_IQM_URL,
  buildIqmBufferGeometry,
  createIqmSkeleton,
  parseIqm,
  registerLoadedPlayerIqm,
} from '../apps/client/src/render/iqmLoader.js';
import {
  createCharacterRig,
  createIqmAthleteMaterial,
} from '../apps/client/src/render/characterRig.js';

const PBALL_DIR =
  process.env.DP3_PBALL_DIR || path.resolve(process.cwd(), '../DP3/DP3-RTX-main/Q2RTX/pball');

function readPballBytes(relPath: string): Uint8Array | null {
  const full = path.join(PBALL_DIR, relPath);
  if (!fs.existsSync(full)) return null;
  return new Uint8Array(fs.readFileSync(full));
}

function assertAcyclicNodeMaterial(mat: THREE.Material, label: string): void {
  const progKey = mat.customProgramCacheKey();
  expect(typeof progKey, `${label} customProgramCacheKey`).toBe('string');

  const nodeMat = mat as unknown as Record<string, { getCacheKey?: () => number } | null | undefined>;
  for (const slot of [
    'colorNode',
    'opacityNode',
    'emissiveNode',
    'normalNode',
    'roughnessNode',
    'metalnessNode',
    'clearcoatNode',
    'clearcoatRoughnessNode',
    'aoNode',
    'vertexNode',
    'positionNode',
  ]) {
    const node = nodeMat[slot];
    if (node && typeof node.getCacheKey === 'function') {
      const key = node.getCacheKey();
      expect(Number.isFinite(key), `${label}.${slot}.getCacheKey()`).toBe(true);
    }
  }
}

function assertAllMeshesDepthTested(root: THREE.Object3D, label: string): number {
  let checked = 0;
  root.traverse((obj) => {
    if (!(obj as THREE.Mesh).isMesh) return;
    const matOrArr = (obj as THREE.Mesh).material;
    const mats = Array.isArray(matOrArr) ? matOrArr : [matOrArr];
    for (const m of mats) {
      if (!m) continue;
      // Strict anti-wallhack invariant: visible-only rim MUST keep depthTest === true!
      expect(m.depthTest, `${label} (${obj.name || 'mesh'}) depthTest`).toBe(true);
      checked++;
    }
  });
  return checked;
}

function compileMeshWithWgslNodeBuilder(
  mesh: THREE.Object3D,
  label: string,
): { vertexShader: string; fragmentShader: string } {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(90, 16 / 9, 0.06, 200);
  const sun = new THREE.DirectionalLight(0xffffff, 1.8);
  sun.position.set(10, 20, 10);
  scene.add(sun);
  scene.add(new THREE.HemisphereLight(0xaaccff, 0x332211, 0.8));

  const stubCanvas = {
    width: 1280,
    height: 720,
    style: {},
    getContext: () => null,
    addEventListener: () => {},
    removeEventListener: () => {},
  } as unknown as HTMLCanvasElement;

  const mockRenderer = new THREE.WebGPURenderer({ canvas: stubCanvas });
  (mockRenderer as unknown as { _initialized: boolean })._initialized = true;
  const backend = mockRenderer.backend as unknown as {
    createNodeBuilder: (obj: THREE.Object3D, r: THREE.WebGPURenderer) => {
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
  backend.compatibilityMode = false;
  backend.getMaxAnisotropy = () => 8;
  backend.hasFeature = () => false;
  backend.hasCompatibility = () => false;

  const builder = backend.createNodeBuilder(mesh, mockRenderer);
  builder.scene = scene;
  builder.camera = camera;
  builder.lightsNode = new THREE.LightsNode().setLights([sun]);
  builder.build();

  const vertexShader = String(builder.vertexShader ?? '');
  const fragmentShader = String(builder.fragmentShader ?? '');
  expect(vertexShader.length, `${label} WGSL vert`).toBeGreaterThan(100);
  expect(fragmentShader.length, `${label} WGSL frag`).toBeGreaterThan(100);
  expect(vertexShader, `${label} WGSL vert NaN/undefined`).not.toMatch(/\bundefined\b|\bNaN\b/);
  expect(fragmentShader, `${label} WGSL frag NaN/undefined`).not.toMatch(/\bundefined\b|\bNaN\b/);
  return { vertexShader, fragmentShader };
}

function compileMeshWithGlslNodeBuilder(
  mesh: THREE.Object3D,
  label: string,
): { vertexShader: string; fragmentShader: string } {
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

  const stubGl = {
    getExtension: () => null,
    getParameter: () => 8,
    MAX_TEXTURE_IMAGE_UNITS: 0x8872,
    MAX_VERTEX_TEXTURE_IMAGE_UNITS: 0x8b4c,
    MAX_COMBINED_TEXTURE_IMAGE_UNITS: 0x8b4d,
  };
  const stubCanvas = {
    width: 1280,
    height: 720,
    style: {},
    getContext: () => stubGl,
    addEventListener: () => {},
    removeEventListener: () => {},
  } as unknown as HTMLCanvasElement;

  const mockRenderer = new THREE.WebGPURenderer({ canvas: stubCanvas, forceWebGL: true });
  (mockRenderer as unknown as { _initialized: boolean })._initialized = true;
  const backend = mockRenderer.backend as unknown as {
    createNodeBuilder: (obj: THREE.Object3D, r: THREE.WebGPURenderer) => {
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
  backend.gl = stubGl;
  backend.compatibilityMode = true;
  backend.getMaxAnisotropy = () => 8;
  backend.hasFeature = () => false;
  backend.hasCompatibility = () => false;

  const builder = backend.createNodeBuilder(mesh, mockRenderer);
  builder.scene = scene;
  builder.camera = camera;
  builder.lightsNode = new THREE.LightsNode().setLights([sun]);
  builder.build();

  const vertexShader = String(builder.vertexShader ?? '');
  const fragmentShader = String(builder.fragmentShader ?? '');
  expect(vertexShader.length, `${label} GLSL vert`).toBeGreaterThan(100);
  expect(fragmentShader.length, `${label} GLSL frag`).toBeGreaterThan(100);
  expect(vertexShader, `${label} GLSL vert NaN/undefined`).not.toMatch(/\bundefined\b|\bNaN\b/);
  expect(fragmentShader, `${label} GLSL frag NaN/undefined`).not.toMatch(/\bundefined\b|\bNaN\b/);
  expect(fragmentShader, `${label} GLSL no texelFetch`).not.toContain('texelFetch');
  return { vertexShader, fragmentShader };
}

function minPairwiseOklabDeltaE(hexes: readonly number[]): number {
  let minD = Infinity;
  for (let i = 0; i < hexes.length; i++) {
    for (let j = i + 1; j < hexes.length; j++) {
      const d = oklabDeltaE(hexes[i], hexes[j]);
      if (d < minD) minD = d;
    }
  }
  return minD;
}

const PBCUP_2TEAM_COLORS: TeamColorsMap = { 1: 'purple', 2: 'blue' };
const BLITZ_2TEAM_COLORS: TeamColorsMap = { 1: 'red', 2: 'blue' };
const SHAZAM_4TEAM_COLORS: TeamColorsMap = { 1: 'yellow', 2: 'blue', 3: 'purple', 4: 'red' };
const FOUR_TEAMS: readonly TeamId[] = [1, 2, 3, 4];

describe('Wave 4 Team Palette: Modes, 2-Team/4-Team Resolution & Neutral Handling', () => {
  it('exports valid metadata, type guards, CSS formatting, and strict 0..0.35 rim clamping', () => {
    expect(DEFAULT_TEAM_PALETTE_MODE).toBe('classic_map');
    expect(MAX_VISIBILITY_RIM_STRENGTH).toBe(0.35);
    expect(DEFAULT_VISIBILITY_RIM_STRENGTH).toBeGreaterThan(0);
    expect(DEFAULT_VISIBILITY_RIM_STRENGTH).toBeLessThanOrEqual(MAX_VISIBILITY_RIM_STRENGTH);
    expect(TEAM_PALETTE_MODES).toEqual([
      'classic_map',
      'forced_high_contrast',
      'colorblind_deutan',
      'colorblind_tritan',
    ]);

    for (const mode of TEAM_PALETTE_MODES) {
      expect(isTeamPaletteMode(mode)).toBe(true);
      const meta = TEAM_PALETTE_METADATA[mode];
      expect(meta.id).toBe(mode);
      expect(meta.label.length).toBeGreaterThan(3);
      expect(meta.shortLabel.length).toBeGreaterThan(2);
      expect(meta.description.length).toBeGreaterThan(10);
    }
    expect(isTeamPaletteMode('xray_hack')).toBe(false);
    expect(isTeamPaletteMode(null)).toBe(false);

    expect(hexToCss(0x00e5ff)).toBe('#00e5ff');
    expect(hexToCss(0x000005)).toBe('#000005');
    expect(clampVisibilityRimStrength(undefined)).toBe(DEFAULT_VISIBILITY_RIM_STRENGTH);
    expect(clampVisibilityRimStrength(Number.NaN)).toBe(DEFAULT_VISIBILITY_RIM_STRENGTH);
    expect(clampVisibilityRimStrength(-1)).toBe(0);
    expect(clampVisibilityRimStrength(0)).toBe(0);
    expect(clampVisibilityRimStrength(0.22)).toBeCloseTo(0.22, 6);
    expect(clampVisibilityRimStrength(0.99)).toBe(MAX_VISIBILITY_RIM_STRENGTH);
  });

  it('resolves classic_map, forced_high_contrast, colorblind_deutan & colorblind_tritan across 2-team, 4-team & neutral', () => {
    // 1. classic_map preserves authentic DP2 map-defined team colors
    const pbT1 = resolvePlayerDisplayColor(1, 1, PBCUP_2TEAM_COLORS, 'classic_map', false);
    const pbT2 = resolvePlayerDisplayColor(2, 1, PBCUP_2TEAM_COLORS, 'classic_map', true);
    expect(pbT1.hex).toBe(CLASSIC_TEAM_HEX.purple);
    expect(pbT1.semanticColor).toBe('purple');
    expect(pbT1.isFriendly).toBe(true);
    expect(pbT1.isNeutral).toBe(false);
    expect(pbT1.rimStrength).toBe(0);
    expect(pbT2.hex).toBe(CLASSIC_TEAM_HEX.blue);
    expect(pbT2.isFriendly).toBe(false);
    expect(pbT2.rimStrength).toBe(DEFAULT_VISIBILITY_RIM_STRENGTH);

    // blitz 2-team red/blue classic_map check
    const blitzT1 = resolvePlayerDisplayColor(1, 2, BLITZ_2TEAM_COLORS, 'classic_map', false);
    const blitzT2 = resolvePlayerDisplayColor(2, 2, BLITZ_2TEAM_COLORS, 'classic_map', false);
    expect(blitzT1.hex).toBe(CLASSIC_TEAM_HEX.red);
    expect(blitzT1.isFriendly).toBe(false);
    expect(blitzT2.hex).toBe(CLASSIC_TEAM_HEX.blue);
    expect(blitzT2.isFriendly).toBe(true);

    // 2. forced_high_contrast always gives Friendly Electric Cyan (0x00e5ff) & 3 distinct enemy slots on 4-team maps
    for (const localTeam of FOUR_TEAMS) {
      const resolvedAll = FOUR_TEAMS.map((tid) =>
        resolvePlayerDisplayColor(tid, localTeam, SHAZAM_4TEAM_COLORS, 'forced_high_contrast', 0.99),
      );
      const friendly = resolvedAll[localTeam - 1];
      expect(friendly.hex).toBe(0x00e5ff);
      expect(friendly.isFriendly).toBe(true);
      expect(friendly.rimStrength).toBe(MAX_VISIBILITY_RIM_STRENGTH);

      const enemyHexes = resolvedAll.filter((r) => !r.isFriendly).map((r) => r.hex);
      expect(new Set(enemyHexes).size).toBe(3);
      expect(enemyHexes).not.toContain(0x00e5ff);
      expect(enemyHexes).toEqual([0xff4500, 0xff1eb8, 0xd8ff1a]);
    }

    // 3. colorblind_deutan & colorblind_tritan give 4 distinct colors both with localTeam and in spectator mode
    for (const mode of ['colorblind_deutan', 'colorblind_tritan'] as const) {
      const withLocal = FOUR_TEAMS.map((tid) =>
        resolvePlayerDisplayColor(tid, 2, SHAZAM_4TEAM_COLORS, mode, true),
      );
      expect(withLocal[1].isFriendly).toBe(true);
      expect(new Set(withLocal.map((r) => r.hex)).size).toBe(4);

      const spectator = FOUR_TEAMS.map((tid) =>
        resolveTeamDisplayHex(tid, SHAZAM_4TEAM_COLORS, mode, 0),
      );
      expect(new Set(spectator).size).toBe(4);
    }

    // 4. Neutral / spectator always returns NEUTRAL_DISPLAY_HEX with rimStrength === 0
    for (const neutralTeam of [0, null, undefined] as const) {
      for (const mode of TEAM_PALETTE_MODES) {
        const res = resolvePlayerDisplayColor(neutralTeam, 1, SHAZAM_4TEAM_COLORS, mode, true);
        expect(res.hex).toBe(NEUTRAL_DISPLAY_HEX);
        expect(res.css).toBe(hexToCss(NEUTRAL_DISPLAY_HEX));
        expect(res.isNeutral).toBe(true);
        expect(res.isFriendly).toBe(false);
        expect(res.semanticColor).toBe('neutral');
        expect(res.rimStrength).toBe(0);
      }
    }
  });
});

describe('Wave 4 Team Palette: Perceptual Oklab & Simulated CVD Separation Proofs', () => {
  it('validates perceptual luminance, WCAG contrast, Oklab Delta-E, and 4-team CVD separation', () => {
    expect(srgbToRelativeLuminance(0x000000)).toBeCloseTo(0, 6);
    expect(srgbToRelativeLuminance(0xffffff)).toBeCloseTo(1, 6);
    expect(wcagContrastRatio(0x000000, 0xffffff)).toBeCloseTo(21, 3);
    expect(wcagContrastRatio(0x2ea8ff, 0x2ea8ff)).toBeCloseTo(1, 6);

    const [lBlack] = srgbToOklab(0x000000);
    const [lWhite] = srgbToOklab(0xffffff);
    expect(lBlack).toBeCloseTo(0, 4);
    expect(lWhite).toBeCloseTo(1, 4);
    expect(oklabDeltaE(0x000000, 0xffffff)).toBeCloseTo(1, 4);
    expect(oklabDeltaE(0xff4500, 0xff4500)).toBeCloseTo(0, 6);

    // Every mode must maintain >= 0.20 minimum pairwise Oklab Delta-E across all 4 teams in normal vision
    for (const mode of TEAM_PALETTE_MODES) {
      const hexes = FOUR_TEAMS.map((t) => resolveTeamDisplayHex(t, SHAZAM_4TEAM_COLORS, mode, 1));
      const minNormal = minPairwiseOklabDeltaE(hexes);
      expect(minNormal, `${mode} normal 4-team min Oklab Delta-E`).toBeGreaterThanOrEqual(0.20);
    }

    // Deuteranopia-safe palette MUST preserve >= 0.22 min pairwise Delta-E under 100% severe simulated deutan CVD!
    const deutanHexes = FOUR_TEAMS.map((t) =>
      resolveTeamDisplayHex(t, SHAZAM_4TEAM_COLORS, 'colorblind_deutan', 1),
    );
    const deutanSimulated = deutanHexes.map((h) => simulateColorblindRgb(h, 'deutan'));
    const minDeutanSim = minPairwiseOklabDeltaE(deutanSimulated);
    expect(minDeutanSim, 'colorblind_deutan simulated min Delta-E').toBeGreaterThanOrEqual(0.22);

    // Tritanopia-safe palette MUST preserve >= 0.20 min pairwise Delta-E under 100% severe simulated tritan CVD!
    const tritanHexes = FOUR_TEAMS.map((t) =>
      resolveTeamDisplayHex(t, SHAZAM_4TEAM_COLORS, 'colorblind_tritan', 1),
    );
    const tritanSimulated = tritanHexes.map((h) => simulateColorblindRgb(h, 'tritan'));
    const minTritanSim = minPairwiseOklabDeltaE(tritanSimulated);
    expect(minTritanSim, 'colorblind_tritan simulated min Delta-E').toBeGreaterThanOrEqual(0.20);

    // High-contrast enemies & friendly must pop strongly against dark arena shadow backdrop (0x12161e)
    const hcHexes = FOUR_TEAMS.map((t) =>
      resolveTeamDisplayHex(t, SHAZAM_4TEAM_COLORS, 'forced_high_contrast', 1),
    );
    for (const h of hcHexes) {
      expect(wcagContrastRatio(h, 0x12161e), `high-contrast ${hexToCss(h)} vs dark wall`).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe('Wave 4 Team Palette: characterRig.ts Integration, Anti-Wallhack & Dual-Backend WGSL+GLSL', () => {
  it('applies palettes & clamped depth-tested rim on standalone procedural rig and compiles WGSL + GLSL', () => {
    const procRig = createCharacterRig('blue');
    expect(procRig.isUsingIqm?.() ?? false).toBe(false);

    // Default visibility rim is off
    expect(procRig.getVisibilityRimState?.()).toEqual({ enabled: false, strength: 0 });

    // Clamping checks: [-1..5] strictly clamped to [0..0.35], disabled resets to 0
    procRig.setVisibilityRim?.(true, 5);
    expect(procRig.getVisibilityRimState?.()).toEqual({
      enabled: true,
      strength: MAX_VISIBILITY_RIM_STRENGTH,
    });
    procRig.setVisibilityRim?.(true, -1);
    expect(procRig.getVisibilityRimState?.()).toEqual({ enabled: false, strength: 0 });
    procRig.setVisibilityRim?.(true);
    expect(procRig.getVisibilityRimState?.()).toEqual({
      enabled: true,
      strength: DEFAULT_VISIBILITY_RIM_STRENGTH,
    });
    procRig.setVisibilityRim?.(false);
    expect(procRig.getVisibilityRimState?.()).toEqual({ enabled: false, strength: 0 });

    // setDisplayColor + applyTeamPalette across all 4 modes
    procRig.setDisplayColor?.(0x00e5ff);
    procRig.setDisplayColor?.('neutral');
    for (const mode of TEAM_PALETTE_MODES) {
      const resolved = procRig.applyTeamPalette?.(2, 1, SHAZAM_4TEAM_COLORS, mode, 0.99);
      expect(resolved).toBeDefined();
      expect(resolved!.rimStrength).toBe(MAX_VISIBILITY_RIM_STRENGTH);
      expect(procRig.getVisibilityRimState?.().strength).toBe(MAX_VISIBILITY_RIM_STRENGTH);
    }

    // Anti-wallhack invariant: ALL meshes remain strictly depthTest === true!
    const meshCount = assertAllMeshesDepthTested(procRig.root, 'procRig+visibilityRim');
    expect(meshCount).toBeGreaterThan(0);

    // Dual-backend WGSL + GLSL compile on standalone procedural mesh with visibility rim active
    let procMesh: THREE.Mesh | null = null;
    procRig.root.traverse((obj) => {
      if (!procMesh && (obj as THREE.Mesh).isMesh && obj.visible) {
        const m = obj as THREE.Mesh;
        if ((m.material as THREE.MeshStandardMaterial)?.isMaterial) procMesh = m;
      }
    });
    expect(procMesh).not.toBeNull();
    assertAcyclicNodeMaterial((procMesh! as THREE.Mesh).material as THREE.Material, 'procRig+rim');
    compileMeshWithWgslNodeBuilder(procMesh!, 'ProcRigVisibilityRim-WGSL');
    compileMeshWithGlslNodeBuilder(procMesh!, 'ProcRigVisibilityRim-GLSL');

    procRig.dispose?.();
  });

  it('integrates palettes & depth-tested rim on 1-draw-call skeletal tris.iqm rig and compiles BOTH WGSL & GLSL', () => {
    const bytes = readPballBytes('players/male/tris.iqm');
    if (!bytes) return;

    const iqm = parseIqm(bytes);
    registerLoadedPlayerIqm(iqm, DEFAULT_PLAYER_IQM_URL);

    const iqmRig = createCharacterRig('purple');
    iqmRig.setPose(false, 0.3, 0.05, null, { dt: 0.016 });
    expect(iqmRig.isUsingIqm?.()).toBe(true);

    // Strictly 1 GPU SkinnedMesh body draw call and <= 7 vertex attributes
    let bodySkinned: THREE.SkinnedMesh | null = null;
    let skinnedCount = 0;
    iqmRig.root.traverse((obj) => {
      if ((obj as THREE.SkinnedMesh).isSkinnedMesh && obj.visible) {
        skinnedCount++;
        bodySkinned = obj as THREE.SkinnedMesh;
      }
    });
    expect(skinnedCount).toBe(1);
    expect(bodySkinned).not.toBeNull();
    expect(Object.keys((bodySkinned! as THREE.SkinnedMesh).geometry.attributes).length).toBeLessThanOrEqual(7);

    // Exercise setDisplayColor + applyTeamPalette across all 4 modes + neutral spectator
    for (const mode of TEAM_PALETTE_MODES) {
      const res = iqmRig.applyTeamPalette?.(3, 1, SHAZAM_4TEAM_COLORS, mode, true);
      expect(res).toBeDefined();
      expect(res!.rimStrength).toBe(DEFAULT_VISIBILITY_RIM_STRENGTH);
    }
    iqmRig.setDisplayColor?.(0xff1eb8);
    iqmRig.setVisibilityRim?.(true, 1.5);
    expect(iqmRig.getVisibilityRimState?.()).toEqual({
      enabled: true,
      strength: MAX_VISIBILITY_RIM_STRENGTH,
    });

    // Anti-wallhack invariant: every mesh including SkinnedMesh MUST have depthTest === true!
    assertAllMeshesDepthTested(iqmRig.root, 'iqmRig+visibilityRim');

    // Neutral spectator disables rim cleanly
    const neutralRes = iqmRig.applyTeamPalette?.(0, 1, SHAZAM_4TEAM_COLORS, 'forced_high_contrast', true);
    expect(neutralRes?.isNeutral).toBe(true);
    expect(iqmRig.getVisibilityRimState?.()).toEqual({ enabled: false, strength: 0 });

    // Dual-backend WGSLNodeBuilder (WebGPU) + GLSLNodeBuilder (WebGL2) compile with visibility rim ON & OFF!
    const matHandle = createIqmAthleteMaterial({ teamHex: 0x00e5ff });
    expect(matHandle.material.depthTest).toBe(true);

    const geom = buildIqmBufferGeometry(iqm);
    const skel = createIqmSkeleton(iqm);
    const testSkinned = new THREE.SkinnedMesh(geom, matHandle.material);
    testSkinned.add(skel.rootBone);
    testSkinned.bind(skel.skeleton);

    for (const rimVal of [0, MAX_VISIBILITY_RIM_STRENGTH]) {
      matHandle.uVisRimBoost.value = rimVal;
      assertAcyclicNodeMaterial(matHandle.material, `Wave4-IqmAthleteMaterial(rim=${rimVal})`);
      const wgsl = compileMeshWithWgslNodeBuilder(testSkinned, `IqmVisRim(${rimVal})-WGSL`);
      const glsl = compileMeshWithGlslNodeBuilder(testSkinned, `IqmVisRim(${rimVal})-GLSL`);
      expect(wgsl.vertexShader).toContain('vIqmRestPos');
      expect(glsl.vertexShader).toContain('vIqmRestPos');
      expect(glsl.fragmentShader).not.toContain('texelFetch');
    }

    geom.dispose();
    matHandle.material.dispose();
    iqmRig.dispose?.();
  });
});
