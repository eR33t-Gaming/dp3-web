import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three/webgpu';
import { uniform, vec3, float } from 'three/tsl';
import { describe, expect, it } from 'vitest';
import {
  BspCollider,
  BspFace,
  BspMapData,
  MASK_SHOT,
  SURF_NODRAW,
  SURF_SKY,
  Vec3,
  buildBuiltinSpeedballMap,
  createTraceResult,
} from '../packages/bsp/src/index.js';
import { WorldSnapshot } from '../packages/sim/src/index.js';

// Lane 1: Color Science & 5-Map Look Packs 2.0
import {
  DEFAULT_CDL_GRADE,
  DP2_TEAM_PAINT_LINEAR,
  GLOBAL_COLOR_GRADE_UNIFORMS,
  angularHueDeltaDeg,
  applyToneMappingForPreset,
  buildUltraAgxPunchyGradeNode,
  evalAgxPunchyCdlRgb,
  evalAgxToneMappingRgb,
  evalNeutralToneMappingRgb,
  getToneMappingForPreset,
  getToneMappingLaneName,
  rec709Luminance,
  rgbHueDegrees,
  updateColorGradeUniforms,
} from '../apps/client/src/visuals/colorGrading.js';
import {
  LOOK_PACKS,
  LOOK_PACK_UNIFORMS,
  SIGNATURE_LOOK_PACK_IDS,
  WorldSurfaceClass,
  applyLookPackSurfaceUniforms,
  applySnowLuminanceCapCpu,
  buildWorldLookPackModifiers,
  classifyWorldSurface,
  computeKaplanyanSpecularAaRoughness,
  resolveLookPack,
  setLookPackShaderQuality,
} from '../apps/client/src/visuals/lookPacks.js';

// Lane 2: BSP-Clipped Living Paint & Refracting Visor Optics
import {
  ClippedPaintDecalLayer,
  DECAL_SKIP_SURFACE_FLAGS,
  DEFAULT_DECAL_NORMAL_OFFSET,
  DEFAULT_MAX_DECAL_TRIANGLES,
  LightmapAtlasLookup,
  MAX_OBLIQUE_STRETCH,
  Q2_TO_M,
  SURFACE_PAINT_LIFETIME_SEC,
  buildBspFaceGrid,
  clipDecalToBspGrid,
  clipPolygonAgainstPlane,
  computeDecalFrame,
  isDecalReceivableFace,
  queryBspFaceGrid,
} from '../apps/client/src/visuals/bspDecalClipper.js';
import { createFirstPersonMarkerRig } from '../apps/client/src/render/models.js';
import {
  VISOR_CLEAR_CENTER_FRACTION,
  VISOR_WIPE_DURATION_SEC,
  VisorOpticsOverlay,
  computePeripheralBlobAnchor,
  computeVisorWipeSwipe,
  isInsideVisorClearZone,
} from '../apps/client/src/visuals/visorOptics.js';

// Lane 3: Smoked Live Hopper, Brushed Barrels, Reactive Flags, KTX2 BC7 & 3D Pickups
import {
  BRUSHED_BARREL_FINISHES,
  LIVE_HOPPER_BALL_COUNT,
  LIVE_HOPPER_FEEDNECK_COUNT,
  LiveHopperAssembly,
  computeFlagWaveState,
  computeVisibleHopperBalls,
  createBrushedBarrelMaterial,
  createHopperSloshState,
  createReactiveFlagMaterial,
  generateHopperBallLayout,
  patchKtx2LoaderForWebGpu,
  stepHopperSloshSpring,
} from '../apps/client/src/visuals/liveHopper.js';
import {
  ALL_PICKUP_KINDS,
  PICKUP_CATEGORY_HEX,
  PICKUP_RESPAWN_SECONDS,
  WorldPickupsSystem,
  computePickupRespawnProgress,
  decodePickupAvailability,
  getPickupKindColorHex,
  getPickupSubtypeScale,
  resolvePickupGroundZ,
} from '../apps/client/src/visuals/worldPickups.js';

// Lane 4: 180Hz Camera Juice, Action-Director Lobby Cam, Objective HUD & Capture Studio
import {
  CAMERA_FEEL_SCALES,
  CameraJuiceController,
  CombatFeedbackController,
  MAX_LANDING_DIP_M,
  SPEED_FOV_MAX_ADD_DEG,
  SPEED_FOV_THRESHOLD_UPS,
  STREAK_CHAIN_WINDOW_MS,
  computeSpeedFovAdditiveDeg,
  getStreakLabel,
  stepCriticallyDampedSpring,
} from '../apps/client/src/visuals/cameraJuice.js';
import {
  LOBBY_CAM_STANDOFF_Q2,
  LOBBY_DEFAULT_MIN_HOLD_SEC,
  clampCameraToBspSightline,
  selectActionDirectorTarget,
} from '../apps/client/src/visuals/lobbyDirector.js';
import {
  CROSSHAIR_FADE_CENTER_OPACITY,
  CROSSHAIR_FADE_FAR_OPACITY,
  CROSSHAIR_FADE_NEAR_OPACITY,
  DEFAULT_OBJECTIVE_HUD_MODE,
  MINIMAL_WAYPOINT_OPACITY,
  ObjectiveHud,
  ObjectiveProjection,
  computeBearingDegFromThree,
  computeCrosshairFadeOpacity,
  normalizeObjectiveHudMode,
  projectObjectiveToScreenInto,
} from '../apps/client/src/visuals/objectiveHud.js';
import {
  DEFAULT_CLIP_BITRATE_BPS,
  DEFAULT_CLIP_MAX_SEC,
  DISCORD_TARGET_MAX_BYTES,
  estimateWebmSizeBytes,
  selectBestWebmMimeType,
} from '../apps/client/src/visuals/captureStudio.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const VISUALS_DIR = path.join(REPO_ROOT, 'apps', 'client', 'src', 'visuals');
const FORBIDDEN_RETAIL_EXTS = new Set(['.bsp', '.tga', '.wal', '.wav', '.pak', '.md3', '.pcx']);

const EXPECTED_WAVE1_FILES = [
  'lookPacks.ts',
  'colorGrading.ts',
  'bspDecalClipper.ts',
  'visorOptics.ts',
  'liveHopper.ts',
  'worldPickups.ts',
  'cameraJuice.ts',
  'lobbyDirector.ts',
  'objectiveHud.ts',
  'captureStudio.ts',
];

function walkFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === 'node_modules' ||
      entry.name === '.git' ||
      entry.name === 'dist' ||
      entry.name === '.cache'
    ) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else out.push(full);
  }
  return out;
}

function getWave1VisualFiles(): string[] {
  if (!fs.existsSync(VISUALS_DIR)) return [];
  return fs
    .readdirSync(VISUALS_DIR, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith('.ts'))
    .map((d) => path.join(VISUALS_DIR, d.name));
}

/**
 * Helper: builds a minimal synthetic BSP map containing a 1m x 1m x 1m crate (`[0..32]` Q2 units)
 * plus a `SURF_SKY` roof and `SURF_NODRAW` trigger face to test BSP decal wrapping & filtering.
 */
function makeSyntheticCrateMap(): { map: BspMapData; crateFaces: BspFace[] } {
  const s = 32; // 32 Q2 units = 1.0 meter
  const makeFace = (
    vertices: Vec3[],
    normal: Vec3,
    texture = 'pball/crate_wood',
    surfaceFlags = 0,
  ): BspFace => {
    const texAxisU: Vec3 = Math.abs(normal[2]) > 0.9 ? [1, 0, 0] : [0, 0, 1];
    const texAxisV: Vec3 = Math.abs(normal[0]) > 0.9 ? [0, 1, 0] : [1, 0, 0];
    return {
      vertices,
      normal,
      texture,
      surfaceFlags,
      texAxisU,
      texOffsetU: 0,
      texAxisV,
      texOffsetV: 0,
      lightOffset: 0,
      lightmapMin: [0, 0],
      lightmapExtents: [3, 3],
    };
  };

  // Front face (-Y in Q2 -> +Z in Three, normal [0, -1, 0] Q2 -> [0, 0, +1] Three)
  const frontFace = makeFace(
    [
      [0, 0, 0],
      [s, 0, 0],
      [s, 0, s],
      [0, 0, s],
    ],
    [0, -1, 0],
  );
  // Right face (+X in Q2 -> +X in Three, normal [1, 0, 0] Q2 -> [+1, 0, 0] Three)
  const rightFace = makeFace(
    [
      [s, 0, 0],
      [s, s, 0],
      [s, s, s],
      [s, 0, s],
    ],
    [1, 0, 0],
  );
  // Top face (+Z in Q2 -> +Y in Three, normal [0, 0, 1] Q2 -> [0, +1, 0] Three)
  const topFace = makeFace(
    [
      [0, 0, s],
      [s, 0, s],
      [s, s, s],
      [0, s, s],
    ],
    [0, 0, 1],
  );
  // Back face (+Y in Q2 -> -Z in Three, normal [0, 1, 0] Q2 -> [0, 0, -1] Three)
  const backFace = makeFace(
    [
      [s, s, 0],
      [0, s, 0],
      [0, s, s],
      [s, s, s],
    ],
    [0, 1, 0],
  );
  // Non-renderable faces that MUST be skipped by buildBspFaceGrid
  const skyFace = makeFace(
    [
      [0, 0, 200],
      [200, 0, 200],
      [200, 200, 200],
      [0, 200, 200],
    ],
    [0, 0, -1],
    'sky1',
    SURF_SKY,
  );
  const nodrawFace = makeFace(
    [
      [0, -1, 0],
      [s, -1, 0],
      [s, -1, s],
      [0, -1, s],
    ],
    [0, -1, 0],
    'pball/crate_wood',
    SURF_NODRAW,
  );

  const crateFaces = [frontFace, rightFace, topFace, backFace];
  const map: BspMapData = {
    name: 'synthetic_crate',
    title: 'Synthetic Crate Test',
    source: 'builtin',
    bounds: { mins: [0, 0, 0], maxs: [s, s, s] },
    brushes: [],
    faces: [...crateFaces, skyFace, nodrawFace],
    spawns: [],
    flags: [],
    pickups: [],
    entities: [],
    teamColors: { 1: 'purple', 2: 'blue' },
    gamemodeHint: 'ctf',
  };
  return { map, crateFaces };
}

// ============================================================================
// 0. STATIC WEBGPU SAFETY & REPOSITORY GUARDRAILS
// ============================================================================

describe('Round 5 Static WebGPU Safety & Repository Guardrails', () => {
  it('delivers all 10 expected Wave 1 standalone modules under apps/client/src/visuals/', () => {
    const present = getWave1VisualFiles().map((f) => path.basename(f)).sort();
    for (const expected of EXPECTED_WAVE1_FILES) {
      expect(present).toContain(expected);
    }
  });

  it('contains zero bare "three" imports across apps/client/src/visuals/*.ts (must use three/webgpu or three/tsl)', () => {
    const files = getWave1VisualFiles();
    const violations: string[] = [];
    const bareThreeImport = /(?:import|export)\s+[^'"]*from\s+['"]three['"]/;

    for (const file of files) {
      const src = fs.readFileSync(file, 'utf8');
      if (bareThreeImport.test(src)) {
        violations.push(path.relative(REPO_ROOT, file));
      }
    }
    expect(violations).toEqual([]);
  });

  it('contains zero THREE.InstancedMesh usage across apps/client/src/visuals/*.ts (use InstancedBufferGeometry)', () => {
    const files = getWave1VisualFiles();
    const violations: string[] = [];
    const stripComments = (code: string) =>
      code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

    for (const file of files) {
      const cleaned = stripComments(fs.readFileSync(file, 'utf8'));
      if (/\bnew\s+(?:THREE\.)?InstancedMesh\b|\bInstancedMesh\b/.test(cleaned)) {
        violations.push(path.relative(REPO_ROOT, file));
      }
    }
    expect(violations).toEqual([]);
  });

  it('contains zero forbidden retail DP2 asset files in the repository tree', () => {
    const allFiles = walkFiles(REPO_ROOT);
    const forbidden = allFiles
      .filter((f) => FORBIDDEN_RETAIL_EXTS.has(path.extname(f).toLowerCase()))
      .map((f) => path.relative(REPO_ROOT, f));
    expect(forbidden).toEqual([]);
  });
});

// ============================================================================
// 1. LANE 1 — COLOR SCIENCE, 5-MAP LOOK PACKS 2.0 & SPECULAR AA
// ============================================================================

describe('Lane 1: Color Science, 5-Map Look Packs 2.0 & Specular AA', () => {
  it('defines all 5 signature DP2 Look Packs + clean fallback with distinct map atmospheres', () => {
    expect(SIGNATURE_LOOK_PACK_IDS).toEqual(['pbcup', 'blitz', 'castle1', 'midnight2', 'shazam33']);

    for (const id of SIGNATURE_LOOK_PACK_IDS) {
      const pack = resolveLookPack(id);
      expect(pack.id).toBe(id);
      expect(pack.exposure).toBeGreaterThan(0.8);
      expect(pack.exposure).toBeLessThan(1.4);
      expect(pack.surface.specAAStrength).toBeGreaterThanOrEqual(0.9);
      // Variant/path suffix matching resolves to the right pack
      expect(resolveLookPack(`maps/${id}_v2.bsp`).id).toBe(id);
    }

    // Fallback resolves cleanly
    expect(resolveLookPack('builtin_speedball').id).toBe('default');

    // Signature per-map visual identity invariants
    expect(LOOK_PACKS.pbcup.surface.snowLumaCap).toBeLessThan(0.85);
    expect(LOOK_PACKS.pbcup.surface.glintStrength).toBeGreaterThan(0.2);
    expect(LOOK_PACKS.blitz.surface.wetSheen).toBeGreaterThan(0.3);
    expect(LOOK_PACKS.blitz.skyDome.stadiumFloodGlows).toBe(true);
    expect(LOOK_PACKS.castle1.surface.dustCrevice).toBeGreaterThan(0.35);
    expect(LOOK_PACKS.midnight2.hemiIntensity).toBeGreaterThanOrEqual(1.1);
    expect(LOOK_PACKS.midnight2.surface.waterReflectBias).toBeGreaterThan(0.4);
    expect(LOOK_PACKS.shazam33.surface.specAAStrength).toBeGreaterThan(1.0);
  });

  it('selects NeutralToneMapping on esports/raw and AgXToneMapping fused lane on ultra', () => {
    expect(getToneMappingForPreset('esports')).toBe(THREE.NeutralToneMapping);
    expect(getToneMappingForPreset('raw')).toBe(THREE.NeutralToneMapping);
    expect(getToneMappingForPreset('ultra')).toBe(THREE.AgXToneMapping);

    expect(getToneMappingLaneName('esports')).toBe('neutral_pbr');
    expect(getToneMappingLaneName('raw')).toBe('neutral_pbr');
    expect(getToneMappingLaneName('ultra')).toBe('agx_punchy_fused');

    const fakeRenderer = { toneMapping: THREE.ACESFilmicToneMapping as THREE.ToneMapping, toneMappingExposure: 1.0 };
    expect(applyToneMappingForPreset(fakeRenderer, 'esports', 1.03)).toBe('neutral_pbr');
    expect(fakeRenderer.toneMapping).toBe(THREE.NeutralToneMapping);
    expect(GLOBAL_COLOR_GRADE_UNIFORMS.uExposure.value).toBeCloseTo(1.03, 5);

    expect(applyToneMappingForPreset(fakeRenderer, 'ultra', 1.08)).toBe('agx_punchy_fused');
    expect(fakeRenderer.toneMapping).toBe(THREE.AgXToneMapping);
    expect(GLOBAL_COLOR_GRADE_UNIFORMS.uExposure.value).toBeCloseTo(1.08, 5);
  });

  it('preserves hue purity on all 4 DP2 team paint colors with zero yellow->peach or blue->purple skew', () => {
    const colors = Object.entries(DP2_TEAM_PAINT_LINEAR);
    for (const [, rgb] of colors) {
      const refHue = rgbHueDegrees(rgb);

      // Khronos PBR Neutral must have near-zero hue shift (< 1.5 deg)
      const neutralOut = evalNeutralToneMappingRgb(rgb, 1.03);
      expect(angularHueDeltaDeg(refHue, rgbHueDegrees(neutralOut))).toBeLessThan(1.5);

      // AgX-Punchy CDL across every Look Pack must stay crisp (< 9 deg) & strictly finite in [0, 1]
      for (const id of SIGNATURE_LOOK_PACK_IDS) {
        const pack = LOOK_PACKS[id];
        const agxOut = evalAgxPunchyCdlRgb(rgb, pack.cdl, pack.exposure);
        for (const ch of agxOut) {
          expect(Number.isFinite(ch)).toBe(true);
          expect(ch).toBeGreaterThanOrEqual(0);
          expect(ch).toBeLessThanOrEqual(1);
        }
        // AgX-Punchy CDL across every Look Pack keeps paint vibrant with minimal perceptual shift (< 11 deg vs ACES's ~25-40 deg skew)
        expect(angularHueDeltaDeg(refHue, rgbHueDegrees(agxOut))).toBeLessThan(11.0);
      }
    }

    // Extreme & negative HDR inputs never produce NaN
    const negOut = evalAgxPunchyCdlRgb([-2, -0.5, 50], DEFAULT_CDL_GRADE, 1.06);
    for (const ch of negOut) {
      expect(Number.isFinite(ch)).toBe(true);
      expect(ch).toBeGreaterThanOrEqual(0);
      expect(ch).toBeLessThanOrEqual(1);
    }
    const agxBase = evalAgxToneMappingRgb([0.18, 0.18, 0.18], 1.0);
    expect(rec709Luminance(agxBase)).toBeGreaterThan(0.1);
  });

  it('caps snow luminance cleanly on pbcup and filters specular AA roughness monotonically', () => {
    const pureSnow: [number, number, number] = [1.0, 1.0, 1.0];
    const capped = applySnowLuminanceCapCpu(pureSnow, LOOK_PACKS.pbcup.surface.snowLumaCap);
    expect(rec709Luminance(capped)).toBeLessThan(0.84);
    expect(rec709Luminance(capped)).toBeGreaterThan(0.75);

    // Darker non-snow tones below cap pass through completely unattenuated
    const darkRock: [number, number, number] = [0.25, 0.22, 0.20];
    const untouched = applySnowLuminanceCapCpu(darkRock, LOOK_PACKS.pbcup.surface.snowLumaCap);
    expect(untouched[0]).toBeCloseTo(darkRock[0], 5);

    // Kaplanyan Specular AA increases roughness smoothly with screen-space normal variance
    const r0 = computeKaplanyanSpecularAaRoughness(0.18, 0.0, 1.0);
    const rMed = computeKaplanyanSpecularAaRoughness(0.18, 0.08, 1.0);
    const rHigh = computeKaplanyanSpecularAaRoughness(0.18, 0.5, 1.0);
    expect(r0).toBeCloseTo(0.18, 5);
    expect(rMed).toBeGreaterThan(r0);
    expect(rHigh).toBeGreaterThan(rMed);
    expect(rHigh).toBeLessThanOrEqual(0.98);
  });

  it('updates Look Pack uniforms in O(1) and builds cycle-free TSL nodes for all 10 surface classes', () => {
    applyLookPackSurfaceUniforms(LOOK_PACKS.pbcup, 'esports');
    expect(LOOK_PACK_UNIFORMS.uSnowLumaCap.value).toBeCloseTo(0.78, 5);
    expect(LOOK_PACK_UNIFORMS.uGlintStrength.value).toBeGreaterThan(0.2);

    setLookPackShaderQuality('raw');
    expect(LOOK_PACK_UNIFORMS.uGlintStrength.value).toBe(0);
    setLookPackShaderQuality('esports');

    updateColorGradeUniforms(LOOK_PACKS.blitz.cdl, LOOK_PACKS.blitz.exposure);
    const ultraGrade = buildUltraAgxPunchyGradeNode(vec3(0.5, 0.4, 0.3));
    expect(typeof ultraGrade.getCacheKey()).toBe('number');

    expect(classifyWorldSurface('pball/snow_ground')).toBe('snow');
    expect(classifyWorldSurface('pball/brick1_1')).toBe('brick');
    expect(classifyWorldSurface('pball/water_clear')).toBe('water');

    const classes: WorldSurfaceClass[] = [
      'snow',
      'stone',
      'brick',
      'turf',
      'wood',
      'vinyl',
      'metal',
      'water',
      'glass',
      'concrete',
    ];
    for (const surfaceClass of classes) {
      const mat = new THREE.MeshStandardNodeMaterial();
      const mods = buildWorldLookPackModifiers({
        surfaceClass,
        albedoRgb: vec3(0.8, 0.8, 0.8),
        baseRoughness: float(0.55),
        perturbedViewNormal: vec3(0, 0, 1),
        heightSample: float(0.4),
        hasHeightMap: uniform(1.0),
        camDist: float(6.0),
      });
      mat.colorNode = mods.albedoNode;
      mat.roughnessNode = mods.roughnessNode;
      mat.emissiveNode = mods.emissiveBoostNode;
      // Must compute finite cache key with zero cyclic ReferenceNode recursion!
      const key = mat.customProgramCacheKey();
      expect(typeof key).toBe('string');
      expect(key.length).toBeGreaterThan(0);
      mat.dispose();
    }
  });
});

// ============================================================================
// 2. LANE 2 — SUTHERLAND-HODGMAN BSP DECAL CLIPPER & VISOR OPTICS
// ============================================================================

describe('Lane 2: BSP-Clipped Living Paint & Refracting Visor Optics', () => {
  it('indexes solid BSP faces accurately while skipping SURF_SKY and SURF_NODRAW', () => {
    const { map } = makeSyntheticCrateMap();
    const grid = buildBspFaceGrid(map, null, 1.0);

    // 4 solid crate faces kept; SURF_SKY & SURF_NODRAW skipped
    expect(grid.faces.length).toBe(4);

    // Query near crate front-right corner returns faces cleanly without duplicates
    const hits = queryBspFaceGrid(grid, 0.7, 0.2, -0.3, 1.2, 0.8, 0.2);
    expect(hits.length).toBeGreaterThanOrEqual(2);
    expect(new Set(hits).size).toBe(hits.length);

    // Query far outside map returns empty
    const miss = queryBspFaceGrid(grid, 50, 50, 50, 55, 55, 55);
    expect(miss.length).toBe(0);

    // Round 1 #20 regression: skip transparent/netting/chainlink/glass/water faces so decals never float in sky!
    expect(DECAL_SKIP_SURFACE_FLAGS & SURF_SKY).toBeTruthy();
    expect(DECAL_SKIP_SURFACE_FLAGS & SURF_NODRAW).toBeTruthy();
    const baseSolid = map.faces[0];
    expect(isDecalReceivableFace(baseSolid)).toBe(true);
    expect(isDecalReceivableFace({ ...baseSolid, surfaceFlags: 0x10 })).toBe(false); // SURF_TRANS33
    expect(isDecalReceivableFace({ ...baseSolid, surfaceFlags: 0x20 })).toBe(false); // SURF_TRANS66
    expect(isDecalReceivableFace({ ...baseSolid, surfaceFlags: 0x08 })).toBe(false); // SURF_WARP
    expect(isDecalReceivableFace({ ...baseSolid, texture: 'pball/chainlink_fence' })).toBe(false);
    expect(isDecalReceivableFace({ ...baseSolid, texture: 'pball/pbcup_net' })).toBe(false);
    expect(isDecalReceivableFace({ ...baseSolid, texture: 'pball/glass_win' })).toBe(false);
    expect(isDecalReceivableFace({ ...baseSolid, texture: 'pball/water6' })).toBe(false);
    expect(isDecalReceivableFace({ ...baseSolid, texture: 'pball/brick1_1' })).toBe(true);
  });

  it('wraps decals cleanly around 90-degree crate corners with ZERO overhang & accurate Lump 7 lightmap UVs', () => {
    const { map, crateFaces } = makeSyntheticCrateMap();

    // Assign distinct Lump 7 atlas rects to front & right crate faces
    const atlasSize = 512;
    const slots = new Map<BspFace, { x: number; y: number; w: number; h: number }>();
    slots.set(crateFaces[0], { x: 16, y: 16, w: 32, h: 32 }); // front face
    slots.set(crateFaces[1], { x: 128, y: 64, w: 32, h: 32 }); // right face
    slots.set(crateFaces[2], { x: 256, y: 16, w: 32, h: 32 }); // top face
    slots.set(crateFaces[3], { x: 384, y: 64, w: 32, h: 32 }); // back face

    const dummyAtlasTex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
    const lookup: LightmapAtlasLookup = { texture: dummyAtlasTex, size: atlasSize, slots };
    const grid = buildBspFaceGrid(map, lookup, 1.0);

    // Shoot near the 90° vertical edge between front face (z=0, normal +Z) and right face (x=1, normal +X)
    // Crate in Three.js meters: x in [0, 1], y in [0, 1], z in [-1, 0]
    const clipped = clipDecalToBspGrid(grid, {
      origin: [0.92, 0.5, 0.0],
      normal: [0, 0, 1],
      radius: 0.35,
      normalOffset: DEFAULT_DECAL_NORMAL_OFFSET,
    });

    // Must wrap onto at least 2 perpendicular faces (front + right)
    expect(clipped.wrappedFaceCount).toBeGreaterThanOrEqual(2);
    expect(clipped.triangleCount).toBeGreaterThanOrEqual(4);

    // ZERO OVERHANG: every clipped vertex (minus its face normal offset) MUST lie strictly inside its source face AABB!
    const eps = 1e-3;
    for (let t = 0; t < clipped.triangleCount; t++) {
      const srcFaceIndex = clipped.faceIndices[t];
      const face = grid.faces.find((f) => f.faceIndex === srcFaceIndex)!;
      expect(face).toBeDefined();

      for (let v = 0; v < 3; v++) {
        const pIdx = (t * 3 + v) * 3;
        const uvIdx = (t * 3 + v) * 2;
        const x = clipped.positions[pIdx] - face.nx * DEFAULT_DECAL_NORMAL_OFFSET;
        const y = clipped.positions[pIdx + 1] - face.ny * DEFAULT_DECAL_NORMAL_OFFSET;
        const z = clipped.positions[pIdx + 2] - face.nz * DEFAULT_DECAL_NORMAL_OFFSET;

        expect(x).toBeGreaterThanOrEqual(face.minX - eps);
        expect(x).toBeLessThanOrEqual(face.maxX + eps);
        expect(y).toBeGreaterThanOrEqual(face.minY - eps);
        expect(y).toBeLessThanOrEqual(face.maxY + eps);
        expect(z).toBeGreaterThanOrEqual(face.minZ - eps);
        expect(z).toBeLessThanOrEqual(face.maxZ + eps);

        // Interpolated Lump 7 lightmap UV must stay strictly inside this face's atlas slot!
        const lmU = clipped.lmUvs[uvIdx];
        const lmV = clipped.lmUvs[uvIdx + 1];
        expect(lmU).toBeGreaterThanOrEqual(face.lmMinU - 1e-5);
        expect(lmU).toBeLessThanOrEqual(face.lmMaxU + 1e-5);
        expect(lmV).toBeGreaterThanOrEqual(face.lmMinV - 1e-5);
        expect(lmV).toBeLessThanOrEqual(face.lmMaxV + 1e-5);
      }
    }
    dummyAtlasTex.dispose();
  });

  it('clamps oblique velocity stretch to MAX_OBLIQUE_STRETCH (1.85x) and clips edges accurately', () => {
    const perp = computeDecalFrame([0, 0, 0], [0, 0, 1], 0.3, [0, 0, -1]);
    expect(perp.stretchU).toBeCloseTo(1.0, 4);
    expect(perp.obliqueFactor).toBeCloseTo(0, 4);

    // Near-parallel grazing shot (5° incidence)
    const grazing = computeDecalFrame([0, 0, 0], [0, 0, 1], 0.3, [0.996, 0, -0.087]);
    expect(grazing.obliqueFactor).toBeGreaterThan(0.8);
    expect(grazing.stretchU).toBeLessThanOrEqual(MAX_OBLIQUE_STRETCH + 1e-6);
    expect(grazing.stretchU).toBeGreaterThan(1.5);
    expect(grazing.preferObliqueVariant).toBe(true);

    // Pure Sutherland-Hodgman plane clip cuts a unit square in half and linearly interpolates lmU
    const quad = [
      { x: 0, y: 0, z: 0, lmU: 0.1, lmV: 0.2 },
      { x: 1, y: 0, z: 0, lmU: 0.5, lmV: 0.2 },
      { x: 1, y: 1, z: 0, lmU: 0.5, lmV: 0.6 },
      { x: 0, y: 1, z: 0, lmU: 0.1, lmV: 0.6 },
    ];
    // Keep x <= 0.5  <=>  -x + 0.5 >= 0
    const half = clipPolygonAgainstPlane(quad, -1, 0, 0, 0.5);
    expect(half.length).toBe(4);
    const cutVerts = half.filter((v) => Math.abs(v.x - 0.5) < 1e-5);
    expect(cutVerts.length).toBe(2);
    for (const v of cutVerts) {
      expect(v.lmU).toBeCloseTo(0.3, 5); // exact midpoint of [0.1, 0.5]
    }
  });

  it('retires only expired triangles across a ring wrap without uploading geometry', () => {
    const { map } = makeSyntheticCrateMap();
    const layer = new ClippedPaintDecalLayer({ maxTriangles: 16 });
    layer.setMap(map);
    expect(SURFACE_PAINT_LIFETIME_SEC).toBe(6);
    expect(layer.material.transparent).toBe(true);
    expect(layer.material.depthWrite).toBe(false);
    const stamp = (time: number) => {
      layer.setTime(time);
      const result = layer.addSplat({
        originThree: [0.5, 0.5, 0], normalThree: [0, 0, 1], radius: 0.1, color: 'red',
      });
      expect(result.triangleCount).toBe(2);
    };
    const { geometry } = layer;
    const meta = geometry.getAttribute('aDecalMeta') as THREE.BufferAttribute;
    const births = () => {
      const { start, count } = geometry.drawRange;
      const index = geometry.getIndex()!;
      return Array.from({ length: count / 3 }, (_, i) => meta.getX(index.getX(start + i * 3)));
    };
    for (let i = 0; i < 7; i++) stamp(0);
    stamp(2);
    stamp(4);
    expect(layer.triangleCount).toBe(16);
    expect(births()).toEqual([...Array(12).fill(0), 2, 2, 4, 4]);
    const version = meta.version;
    layer.setTime(6);
    expect(births()).toEqual([2, 2, 4, 4]);
    layer.setTime(8);
    expect(births()).toEqual([4, 4]);
    expect(meta.version).toBe(version);
    stamp(9);
    layer.setTime(10);
    expect(births()).toEqual([9, 9]);
    layer.setTime(15);
    expect(layer.triangleCount).toBe(0);
    expect(layer.mesh.visible).toBe(false);
    stamp(16);
    expect(layer.mesh.visible).toBe(true);
    expect(births()).toEqual([16, 16]);
    layer.setMap(null);
    expect(geometry.drawRange.count).toBe(0);
    expect(layer.mesh.visible).toBe(false);
    layer.dispose();
  });

  it('packs ClippedPaintDecalLayer into 1 ring-buffered BufferGeometry with <= 8 WebGPU vertex attributes', () => {
    const { map } = makeSyntheticCrateMap();
    const layer = new ClippedPaintDecalLayer({ maxTriangles: 128 });
    const attrCount = Object.keys(layer.mesh.geometry.attributes).length;
    expect(attrCount).toBeLessThanOrEqual(8);

    layer.setMap(map);
    const res = layer.addSplat({
      originThree: [0.92, 0.5, 0.0],
      normalThree: [0, 0, 1],
      radius: 0.35,
      color: 'purple',
      impactVelThree: [15, -1, -20],
      splatId: 7,
    });
    expect(res.wrappedFaceCount).toBeGreaterThanOrEqual(2);
    expect(res.triangleCount).toBeGreaterThan(0);
    expect(layer.mesh.geometry.drawRange.count).toBe(res.triangleCount * 3);

    // Cycle-free cache key check on Living Paint TSL material
    const mat = layer.mesh.material as THREE.MeshPhysicalNodeMaterial;
    expect(typeof mat.customProgramCacheKey()).toBe('string');

    // P0 180Hz Perf Guard: trimmed default ring capacity, shadow exclusion, preset quality & coalesced partial uploads!
    expect(DEFAULT_MAX_DECAL_TRIANGLES).toBeLessThanOrEqual(8192);
    expect(layer.mesh.userData.dp3NoDynamicShadow).toBe(true);
    layer.setQualityPreset('raw');
    layer.setQualityPreset('ultra');
    layer.setQualityPreset('esports');

    // Emit 25 rapid firefight splats (exceeding the old >=16 full-buffer cliff) and verify coalesced 1-2 updateRanges!
    layer.update(0.016);
    const posAttr = layer.mesh.geometry.getAttribute('position') as THREE.BufferAttribute;
    for (let i = 0; i < 25; i++) {
      layer.addSplat({
        originThree: [0.2 + (i % 5) * 0.15, 0.5, 0.0],
        normalThree: [0, 0, 1],
        radius: 0.25,
        color: i % 2 === 0 ? 'purple' : 'blue',
        splatId: 100 + i,
      });
    }
    expect(posAttr.updateRanges.length).toBeGreaterThanOrEqual(1);
    expect(posAttr.updateRanges.length).toBeLessThanOrEqual(2);
    expect(posAttr.updateRanges[0].count).toBeLessThan(posAttr.array.length);

    layer.update(0.016);
    layer.dispose();
  });

  it('keeps VisorOpticsOverlay center 65% clear zone unobstructed and syncs 0.42s [R] wipe', () => {
    expect(VISOR_CLEAR_CENTER_FRACTION).toBe(0.65);
    expect(VISOR_WIPE_DURATION_SEC).toBeCloseTo(0.42, 4);

    // Center crosshair dot is inside clear zone
    expect(isInsideVisorClearZone(0.5, 0.5, 0.02)).toBe(true);

    // Every peripheral anchor across full 360° sweep & radial range stays outside center 65%
    for (let i = 0; i < 36; i++) {
      const ang = (i / 36) * Math.PI * 2;
      for (const rT of [0, 0.5, 1.0]) {
        const blob = computePeripheralBlobAnchor(ang, rT, 0.045);
        expect(isInsideVisorClearZone(blob.nx, blob.ny, blob.radiusNorm)).toBe(false);
      }
    }

    // Wipe curve monotonic 0 -> 1
    expect(computeVisorWipeSwipe(0)).toBe(0);
    expect(computeVisorWipeSwipe(0.47)).toBeGreaterThan(0.2);
    expect(computeVisorWipeSwipe(0.47)).toBeLessThan(0.8);
    expect(computeVisorWipeSwipe(0.8)).toBe(1);

    // Standalone overlay works cleanly in Node without a DOM canvas
    const overlay = new VisorOpticsOverlay(null);
    overlay.addSplash('blue', 1.0);
    overlay.triggerWipe();
    overlay.update(0.016);
    overlay.clear();
  });
});

// ============================================================================
// 3. LANE 3 — LIVE HOPPER, BARRELS, REACTIVE FLAGS, KTX2 BC7 & 3D PICKUPS
// ============================================================================

describe('Lane 3: Smoked Live Hopper, Brushed Barrels, Reactive Flags & 3D DP2 Pickups', () => {
  it('drains hopper paintballs deterministically 48 -> 0 and packs feedneck + cavity bottom-to-top', () => {
    expect(LIVE_HOPPER_BALL_COUNT).toBe(48);
    expect(computeVisibleHopperBalls(200, 200)).toBe(48);
    expect(computeVisibleHopperBalls(100, 200)).toBe(24);
    expect(computeVisibleHopperBalls(1, 200)).toBe(1);
    expect(computeVisibleHopperBalls(0, 200)).toBe(0);
    expect(computeVisibleHopperBalls(-5, 200)).toBe(0);
    expect(computeVisibleHopperBalls(Number.NaN, 200)).toBe(0);

    const layout = generateHopperBallLayout(LIVE_HOPPER_BALL_COUNT);
    expect(layout.length).toBe(48);
    for (let i = 0; i < LIVE_HOPPER_FEEDNECK_COUNT; i++) {
      expect(layout[i].inFeedneck).toBe(true);
      // Round 1 #20 regression: every feedneck ball must stay enclosed inside opaque feedneck (no detached floating ball!)
      expect(layout[i].y).toBeGreaterThanOrEqual(0.045);
    }
    // Cavity balls sorted bottom-to-top (lowest drained last)
    expect(layout[LIVE_HOPPER_FEEDNECK_COUNT].y).toBeLessThan(layout[layout.length - 1].y);
  });

  it('keeps 2nd-order hopper rattle spring unconditionally stable across 60Hz-360Hz & settles cleanly', () => {
    for (const dt of [1 / 60, 1 / 180, 1 / 360]) {
      const state = createHopperSloshState();
      // Violent strafe + vertical jump + repeated recoil impulses
      for (let i = 0; i < 180; i++) {
        stepHopperSloshSpring(state, dt, i % 2 === 0 ? 30 : -30, -35, 3.0, 0.35);
        expect(Number.isFinite(state.offsetX)).toBe(true);
        expect(Number.isFinite(state.offsetY)).toBe(true);
        expect(Number.isFinite(state.offsetZ)).toBe(true);
        expect(Math.abs(state.offsetX)).toBeLessThanOrEqual(0.013 + 1e-6);
        expect(Math.abs(state.offsetY)).toBeLessThanOrEqual(0.012 + 1e-6);
        expect(Math.abs(state.offsetZ)).toBeLessThanOrEqual(0.018 + 1e-6);
      }
      // Settles cleanly back toward rest when input stops
      for (let i = 0; i < 600; i++) {
        stepHopperSloshSpring(state, 1 / 120, 0, 0, 0, 0.5);
      }
      expect(Math.abs(state.offsetX)).toBeLessThan(0.001);
      expect(Math.abs(state.offsetY)).toBeLessThan(0.001);
      expect(Math.abs(state.offsetZ)).toBeLessThan(0.001);
    }
  });

  it('constructs LiveHopperAssembly with InstancedBufferGeometry, smoked shell depthWrite=false, and pgp hiding', () => {
    const hopper = new LiveHopperAssembly('purple');
    const ballGeom = hopper.getBallGeometry();
    expect(ballGeom).toBeInstanceOf(THREE.InstancedBufferGeometry);
    expect(Object.keys(ballGeom.attributes).length).toBeLessThanOrEqual(8);
    expect(hopper.getShellMaterial().depthWrite).toBe(false);

    hopper.setMarker('autococker');
    expect(hopper.root.visible).toBe(true);
    hopper.update(1 / 180, 200, 200, 10, 0, 1.0, 'blue');
    expect(hopper.getVisibleBallCount()).toBe(48);
    expect(ballGeom.instanceCount).toBe(48);

    hopper.update(1 / 180, 0, 200, 0, 0, 0, 'blue');
    expect(hopper.getVisibleBallCount()).toBe(0);
    expect(ballGeom.instanceCount).toBe(0);

    // PGP pump pistol has no hopper
    hopper.setMarker('pgp');
    expect(hopper.root.visible).toBe(false);

    // Automag offsets right powerfeed
    hopper.setMarker('automag');
    expect(hopper.root.visible).toBe(true);
    expect(hopper.root.position.x).toBeGreaterThan(0.01);

    // P0 180Hz Perf Guard: idle hopper skips redundant GPU vertex buffer uploads (0 uploads at rest!)
    expect(hopper.root.userData.dp3NoDynamicShadow).toBe(true);
    for (let i = 0; i < 120; i++) {
      hopper.update(1 / 120, 200, 200, 0, 0, 0, 'blue');
    }
    const uploadsAtRest = hopper.getUploadCount();
    for (let i = 0; i < 60; i++) {
      hopper.update(1 / 180, 200, 200, 0, 0, 0, 'blue');
    }
    expect(hopper.getUploadCount()).toBe(uploadsAtRest);
    // Shot recoil immediately resumes GPU upload cleanly
    hopper.update(1 / 180, 199, 200, 0, 0, 1.5, 'blue');
    expect(hopper.getUploadCount()).toBeGreaterThan(uploadsAtRest);

    hopper.dispose();

    // P0 180Hz Perf Guard: FirstPersonMarkerRig visible draw-call budget slashed <= 32 across all markers!
    const fpRig = createFirstPersonMarkerRig('purple');
    expect(fpRig.root.userData.dp3NoDynamicShadow).toBe(true);
    const countVisibleMeshes = (root: THREE.Object3D): number => {
      let count = 0;
      const walk = (obj: THREE.Object3D) => {
        if (!obj.visible) return;
        if ((obj as THREE.Mesh).isMesh) count++;
        for (const ch of obj.children) walk(ch);
      };
      walk(root);
      return count;
    };
    fpRig.setMarker('autococker', 'chrome');
    expect(countVisibleMeshes(fpRig.root)).toBeLessThanOrEqual(32);
    fpRig.setMarker('carbine', 'brass');
    expect(countVisibleMeshes(fpRig.root)).toBeLessThanOrEqual(32);
    fpRig.setMarker('automag', 'steel');
    expect(countVisibleMeshes(fpRig.root)).toBeLessThanOrEqual(28);
    fpRig.setMarker('pgp', 'brass');
    expect(countVisibleMeshes(fpRig.root)).toBeLessThanOrEqual(22);
  });

  it('builds brushed-metal barrels, reactive CTF flag TSL, and WebGPU KTX2 BC7 detection patch', () => {
    for (const profile of ['brass', 'chrome', 'steel', 'ceramic', 'carbon'] as const) {
      expect(BRUSHED_BARREL_FINISHES[profile]).toBeDefined();
    }
    const barrel = createBrushedBarrelMaterial('steel');
    barrel.setProfile('carbon');
    expect(typeof barrel.material.customProgramCacheKey()).toBe('string');
    barrel.dispose();

    const idleWave = computeFlagWaveState(0);
    const sprintWave = computeFlagWaveState(12);
    expect(sprintWave.phaseRate).toBeGreaterThan(idleWave.phaseRate);
    expect(sprintWave.whipAmp).toBeGreaterThan(idleWave.whipAmp);
    expect(sprintWave.droop).toBeLessThan(idleWave.droop);
    const flag = createReactiveFlagMaterial(0xb65cff);
    flag.update(0.016, [8, 0, -4]);
    expect(typeof flag.material.customProgramCacheKey()).toBe('string');
    flag.dispose();

    // KTX2Loader WebGPU BC7 patch checks 'texture-compression-bc' and enables bptcSupported!
    const fakeLoader = {
      workerConfig: { bptcSupported: false, dxtSupported: false, astcSupported: false, etc2Supported: false },
      detectSupport(_r: unknown) {
        // Simulate three@0.175 resetting bptcSupported to false when querying invalid 'texture-compression-bptc'
        this.workerConfig.bptcSupported = false;
        return this;
      },
    };
    const fakeWebGpuRenderer = {
      isWebGPURenderer: true,
      backend: {
        isWebGPUBackend: true,
        device: { features: { has: (name: string) => name === 'texture-compression-bc' } },
      },
    };
    const patchRes = patchKtx2LoaderForWebGpu(fakeLoader, fakeWebGpuRenderer);
    expect(patchRes.patched).toBe(true);
    expect(patchRes.bc7Supported).toBe(true);
    expect(fakeLoader.workerConfig.bptcSupported).toBe(true);
    expect(fakeLoader.workerConfig.dxtSupported).toBe(true);

    // Calling detectSupport afterwards keeps BC7 enabled!
    fakeLoader.detectSupport(fakeWebGpuRenderer);
    expect(fakeLoader.workerConfig.bptcSupported).toBe(true);
  });

  it('instantiates all 6 DP2 pickup kinds, decodes pickupMask bits, and computes diegetic respawn rings', () => {
    expect(ALL_PICKUP_KINDS).toEqual(['marker', 'barrel', 'co2', 'hopper', 'ammo', 'grenade']);
    for (const kind of ALL_PICKUP_KINDS) {
      expect(PICKUP_RESPAWN_SECONDS[kind]).toBeGreaterThan(0);
      expect(PICKUP_CATEGORY_HEX[kind]).toBeGreaterThan(0);
      expect(getPickupKindColorHex(kind, 'default')).toBeGreaterThan(0);
      expect(getPickupSubtypeScale(kind, 'default')).toBeGreaterThan(0.5);
    }

    // pickupMask bit decoding across multiple 32-bit words
    const mask = [0b1011, 0b0010]; // bits 0,1,3 available; bit 2 taken; bit 33 available
    const decoded = decodePickupAvailability(mask, 36);
    expect(decoded[0]).toBe(1);
    expect(decoded[1]).toBe(1);
    expect(decoded[2]).toBe(0);
    expect(decoded[3]).toBe(1);
    expect(decoded[32]).toBe(0);
    expect(decoded[33]).toBe(1);

    // Diegetic floor respawn progress math
    expect(computePickupRespawnProgress(0, 15, true)).toBe(1.0);
    expect(computePickupRespawnProgress(0, 15, false)).toBe(0.0);
    expect(computePickupRespawnProgress(7.5, 15, false)).toBeCloseTo(0.5, 4);
    expect(computePickupRespawnProgress(30, 15, false)).toBeCloseTo(0.995, 4); // clamps until mask flips!

    // InstancedBufferGeometry batch verification across all 6 kinds on builtin_speedball
    const map = buildBuiltinSpeedballMap();
    const collider = new BspCollider(map);
    const pickups = new WorldPickupsSystem();
    pickups.setMap(map, collider);

    const stats = pickups.getStats();
    expect(stats.totalPickups).toBe(map.pickups.length);
    for (const kind of ALL_PICKUP_KINDS) {
      expect(stats.byKind[kind]).toBeGreaterThan(0);
    }
    expect(stats.activeDrawCalls).toBeLessThanOrEqual(7);

    // Every child mesh uses InstancedBufferGeometry with <= 8 attributes
    for (const child of pickups.group.children) {
      if (child instanceof THREE.Mesh) {
        expect(child.geometry).toBeInstanceOf(THREE.InstancedBufferGeometry);
        expect(Object.keys(child.geometry.attributes).length).toBeLessThanOrEqual(8);
      }
    }

    // Flipping pickup 0 unavailable updates availablePickups & starts radial respawn progress
    const allAvailMask = [0xffffffff, 0xffffffff];
    pickups.update(0.016, allAvailMask, map.teamColors);
    expect(pickups.getStats().availablePickups).toBe(stats.totalPickups);

    const takenMask = [0xfffffffe, 0xffffffff];
    pickups.update(0.5, takenMask, map.teamColors);
    expect(pickups.getStats().availablePickups).toBe(stats.totalPickups - 1);

    // Round 1 #20 regression: elevated pickups (>56u above ground) settle cleanly onto solid floor via -256u/-512u trace!
    const sp0 = map.spawns[0].origin;
    const highOrigin: Vec3 = [sp0[0], sp0[1], sp0[2] + 120];
    const settled = resolvePickupGroundZ(highOrigin, collider, map.bounds.mins[2]);
    expect(settled.grounded).toBe(true);
    expect(settled.floorQ2Z).toBeLessThan(highOrigin[2] - 80);
    expect(settled.floorQ2Z).toBeGreaterThanOrEqual(map.bounds.mins[2] - 2);

    // P0 180Hz Perf Guard: pickups excluded from dynamic shadows & 360Hz RAW hides transparent floor rings!
    expect(pickups.group.userData.dp3NoDynamicShadow).toBe(true);
    pickups.setQualityPreset('raw');
    expect(pickups.getQualityPreset()).toBe('raw');
    expect(pickups.getStats().activeDrawCalls).toBeLessThanOrEqual(6);
    pickups.setQualityPreset('esports');
    expect(pickups.getStats().activeDrawCalls).toBeLessThanOrEqual(7);

    pickups.dispose();
  });
});

// ============================================================================
// 4. LANE 4 — CAMERA JUICE, ACTION-DIRECTOR LOBBY CAM, OBJECTIVE HUD & CAPTURE
// ============================================================================

describe('Lane 4: Camera Juice, Action-Director Lobby Cam, Objective HUD & Capture Studio', () => {
  it('enforces pure_q2 zero roll/FOV/sway/dip and strictly 0 pitch/yaw aim interference in all modes', () => {
    expect(CAMERA_FEEL_SCALES.pure_q2).toBe(0);
    expect(CAMERA_FEEL_SCALES.subtle).toBe(0.45);
    expect(CAMERA_FEEL_SCALES.esports_full).toBe(1.0);

    // pure_q2 MUST output exact zeroes under aggressive strafing, sliding, landing & flicks
    const pureCtrl = new CameraJuiceController({ feelMode: 'pure_q2', speedFovEnabled: true, baseFovDeg: 98 });
    pureCtrl.pushMouseDelta(80, -45);
    pureCtrl.notifyLanding(9.5);
    const pureOut = pureCtrl.update({
      dt: 1 / 180,
      yawRad: 0,
      velX: 520,
      velY: 320,
      velZ: 0,
      onGround: true,
      crouchSliding: true,
      landingImpactMps: 9.5,
    });
    expect(pureOut.eyeOffsetY).toBe(0);
    expect(pureOut.cameraRollRad).toBe(0);
    expect(pureOut.cameraPitchDeltaRad).toBe(0);
    expect(pureOut.cameraYawDeltaRad).toBe(0);
    expect(pureOut.fovAdditiveDeg).toBe(0);
    expect(pureOut.effectiveFovDeg).toBe(98);
    expect(pureOut.viewmodelOffsetPos).toEqual([0, 0, 0]);
    expect(pureOut.viewmodelOffsetRot).toEqual([0, 0, 0]);

    // esports_full translational landing dip dips eyeOffsetY smoothly in [-0.075, 0] with ZERO pitch/yaw jerk!
    const fullCtrl = new CameraJuiceController({ feelMode: 'esports_full', speedFovEnabled: true, baseFovDeg: 98 });
    fullCtrl.notifyLanding(8.0);
    let minDip = 0;
    for (let i = 0; i < 40; i++) {
      const out = fullCtrl.update({
        dt: 1 / 180,
        yawRad: 0,
        velX: 0,
        velY: -260,
        velZ: 0,
        onGround: true,
        crouchSliding: false,
      });
      expect(out.cameraPitchDeltaRad).toBe(0);
      expect(out.cameraYawDeltaRad).toBe(0);
      expect(out.eyeOffsetY).toBeGreaterThanOrEqual(-MAX_LANDING_DIP_M - 1e-6);
      expect(out.eyeOffsetY).toBeLessThanOrEqual(1e-6);
      if (out.eyeOffsetY < minDip) minDip = out.eyeOffsetY;
    }
    expect(minDip).toBeLessThan(-0.01);
  });

  it('ramps >350 u/s Speed-FOV smoothly and tracks multi-tag streak progression', () => {
    expect(SPEED_FOV_THRESHOLD_UPS).toBe(350);
    expect(computeSpeedFovAdditiveDeg(300, 'esports_full', true)).toBe(0);
    expect(computeSpeedFovAdditiveDeg(350, 'esports_full', true)).toBe(0);

    const midFov = computeSpeedFovAdditiveDeg(485, 'esports_full', true);
    const maxFov = computeSpeedFovAdditiveDeg(700, 'esports_full', true);
    expect(midFov).toBeGreaterThan(0);
    expect(midFov).toBeLessThan(SPEED_FOV_MAX_ADD_DEG);
    expect(maxFov).toBeCloseTo(SPEED_FOV_MAX_ADD_DEG, 4);

    // Subtle scales 0.45x; pure_q2 or disabled yields 0
    expect(computeSpeedFovAdditiveDeg(700, 'subtle', true)).toBeCloseTo(SPEED_FOV_MAX_ADD_DEG * 0.45, 4);
    expect(computeSpeedFovAdditiveDeg(700, 'pure_q2', true)).toBe(0);
    expect(computeSpeedFovAdditiveDeg(700, 'esports_full', false)).toBe(0);

    // Critically-damped spring converges without overshoot
    const sp = { value: 0, velocity: 0 };
    for (let i = 0; i < 200; i++) {
      stepCriticallyDampedSpring(sp, 1.0, 18.0, 1 / 180);
      expect(sp.value).toBeLessThanOrEqual(1.0 + 1e-4);
    }
    expect(sp.value).toBeCloseTo(1.0, 3);

    // Streak labels & timeout window
    expect(getStreakLabel(1)).toBe('');
    expect(getStreakLabel(2)).toBe('DOUBLE TAG');
    expect(getStreakLabel(3)).toBe('TRIPLE TAG');
    expect(getStreakLabel(4)).toBe('MEGA TAG');
    expect(getStreakLabel(5)).toBe('UNSTOPPABLE');

    const fb = new CombatFeedbackController();
    fb.recordTag('purple', true, 1000);
    expect(fb.state.streakCount).toBe(1);
    fb.recordTag('purple', true, 2500);
    expect(fb.state.streakLabel).toBe('DOUBLE TAG');
    fb.recordTag('purple', true, 4000);
    expect(fb.state.streakLabel).toBe('TRIPLE TAG');
    // Beyond 5.5s chain window resets cleanly to 1
    fb.recordTag('purple', true, 4000 + STREAK_CHAIN_WINDOW_MS + 100);
    expect(fb.state.streakCount).toBe(1);
    expect(fb.state.streakLabel).toBe('');
  });

  it('clamps LobbyDirector sightlines cleanly in front of BSP walls and prioritizes flag carriers', () => {
    // 1. BSP Sightline clamp against real builtin_speedball wall
    const map = buildBuiltinSpeedballMap();
    const collider = new BspCollider(map);
    const scratch = createTraceResult();
    const outCam: Vec3 = [0, 0, 0];

    // Guaranteed open-air player eye position at spawn aiming way past outer arena wall
    const sp0 = map.spawns[0].origin;
    const targetQ2: Vec3 = [sp0[0], sp0[1], sp0[2] + 32];
    const beyondWallQ2: Vec3 = [sp0[0] + 4000, sp0[1], sp0[2] + 32];
    const clamped = clampCameraToBspSightline(collider, targetQ2, beyondWallQ2, outCam, scratch, LOBBY_CAM_STANDOFF_Q2);
    expect(clamped).toBe(true);
    expect(outCam[0]).toBeLessThan(beyondWallQ2[0]);

    // Verify sightline from target to clamped camera is now 100% clear of geometry!
    const verifyTrace = collider.traceRayInto(targetQ2, outCam, MASK_SHOT, createTraceResult());
    expect(verifyTrace.hit).toBe(false);
    expect(verifyTrace.startsolid).toBe(false);

    // 2. Exact standoff check with deterministic wall at x=100 (normal [-1, 0, 0])
    const mockWall = {
      traceRayInto(start: Vec3, end: Vec3, _mask: number, out: ReturnType<typeof createTraceResult>) {
        const dx = end[0] - start[0];
        const frac = (100 - start[0]) / dx;
        out.hit = frac >= 0 && frac <= 1;
        out.fraction = Math.max(0, Math.min(1, frac));
        out.startsolid = false;
        out.planeNormal = [-1, 0, 0];
        out.endpos = [100, start[1], start[2]];
        return out;
      },
    };
    const exactOut: Vec3 = [0, 0, 0];
    expect(clampCameraToBspSightline(mockWall, [0, 0, 0], [200, 0, 0], exactOut, createTraceResult(), 12)).toBe(true);
    expect(exactOut[0]).toBeCloseTo(88, 3); // 100 - 12u safety standoff!

    // 3. Target prioritization: flag carrier beats regular player, min hold respected
    const makePlayer = (id: string, team: 1 | 2, origin: Vec3, carryingFlagId: string | null = null) => ({
      id,
      name: id,
      team,
      isBot: true,
      alive: true,
      respawnAtMs: 0,
      origin,
      velocity: [150, 0, 0] as Vec3,
      yaw: 0,
      pitch: 0,
      ducked: false,
      onGround: true,
      crouchSliding: false,
      marker: 'autococker' as const,
      barrel: 'chrome' as const,
      ammo: 200,
      hopperMax: 200,
      co2: 100,
      grenades: 2,
      score: 0,
      kills: 0,
      deaths: 0,
      captures: 0,
      carryingFlagId,
      lastProcessedSeq: 0,
    });

    const snap: WorldSnapshot = {
      tick: 100,
      serverTimeMs: 10000,
      roomId: 'r1',
      mapName: 'pbcup',
      mapTitle: 'pbcup',
      mode: 'ctf',
      roundState: 'live',
      roundNumber: 1,
      roundEndsAtMs: 180000,
      teamColors: { 1: 'purple', 2: 'blue' },
      scores: { 1: 0, 2: 0 },
      players: [
        makePlayer('p-idle', 1, [-300, 0, 40], null),
        makePlayer('p-carrier', 2, [300, 0, 40], 'flag-1'),
      ],
      projectiles: [],
      flags: [],
      splats: [],
      rooms: [],
    };

    const pick = selectActionDirectorTarget(snap, null, 0, LOBBY_DEFAULT_MIN_HOLD_SEC);
    expect(pick.kind).toBe('flag_carrier');
    expect(pick.player?.id).toBe('p-carrier');

    // Minimum hold keeps alive target during hold window (< 4.5s)
    const held = selectActionDirectorTarget(snap, 'p-idle', 2.0, LOBBY_DEFAULT_MIN_HOLD_SEC);
    expect(held.player?.id).toBe('p-idle');
  });

  it('fades ObjectiveHud chevrons down to 0.22/0.18 near crosshair and computes exact compass bearings', () => {
    const vw = 1440;
    const vh = 900;
    const cx = vw / 2;
    const cy = vh / 2;

    // Exact center -> 0.18; near crosshair (56px) -> 0.22; far (>=160px) -> 0.94
    expect(computeCrosshairFadeOpacity(cx, cy, vw, vh)).toBeCloseTo(CROSSHAIR_FADE_CENTER_OPACITY, 4);
    expect(computeCrosshairFadeOpacity(cx + 56, cy, vw, vh)).toBeCloseTo(CROSSHAIR_FADE_NEAR_OPACITY, 4);
    expect(computeCrosshairFadeOpacity(cx + 220, cy, vw, vh)).toBeCloseTo(CROSSHAIR_FADE_FAR_OPACITY, 4);

    // Monotonically non-decreasing away from center
    let prevOp = 0;
    for (let r = 0; r <= 200; r += 10) {
      const op = computeCrosshairFadeOpacity(cx + r, cy, vw, vh);
      expect(op).toBeGreaterThanOrEqual(prevOp - 1e-6);
      prevOp = op;
    }

    // Cardinal compass bearings: North -Z = 0, East +X = 90, South +Z = 180, West -X = 270
    expect(computeBearingDegFromThree(0, -1)).toBeCloseTo(0, 4);
    expect(computeBearingDegFromThree(1, 0)).toBeCloseTo(90, 4);
    expect(computeBearingDegFromThree(0, 1)).toBeCloseTo(180, 4);
    expect(computeBearingDegFromThree(-1, 0)).toBeCloseTo(270, 4);

    // Screen projection clamps behind-camera objective to edge with offscreen=true
    const cam = new THREE.PerspectiveCamera(90, vw / vh, 0.1, 400);
    cam.position.set(0, 2, 0);
    cam.lookAt(0, 2, -10);
    cam.updateMatrixWorld(true);

    const out: ObjectiveProjection = {
      id: 'f1',
      label: 'FLAG',
      colorCss: '#3ea6ff',
      state: 'home',
      screenX: 0,
      screenY: 0,
      distanceM: 0,
      offscreen: false,
      arrowAngleDeg: 0,
      opacity: 1,
      bearingDeg: 0,
      visible: true,
    };
    // Directly ahead -> center crosshair -> fades to 0.18
    projectObjectiveToScreenInto(cam, new THREE.Vector3(0, 2, -15), vw, vh, out);
    expect(out.offscreen).toBe(false);
    expect(out.opacity).toBeCloseTo(CROSSHAIR_FADE_CENTER_OPACITY, 3);
    expect(out.distanceM).toBeCloseTo(15, 2);

    // Behind camera -> offscreen clamped
    projectObjectiveToScreenInto(cam, new THREE.Vector3(4, 2, 15), vw, vh, out);
    expect(out.offscreen).toBe(true);

    // Offscreen top-right objective must stay strictly clear of #killfeed (y >= 196)
    projectObjectiveToScreenInto(cam, new THREE.Vector3(25, 25, 2), vw, vh, out);
    expect(out.offscreen).toBe(true);
    expect(out.screenX).toBeGreaterThan(vw - 360);
    expect(out.screenY).toBeGreaterThanOrEqual(196);

    // Offscreen top-left objective must stay strictly clear of perf/graph HUD stack (y >= 226)
    projectObjectiveToScreenInto(cam, new THREE.Vector3(-25, 25, 2), vw, vh, out);
    expect(out.offscreen).toBe(true);
    expect(out.screenX).toBeLessThan(296);
    expect(out.screenY).toBeGreaterThanOrEqual(226);

    // Classic DP2 default: ObjectiveHud defaults to mode === 'off' (0 visible floating overlays, 0 projection work!)
    expect(DEFAULT_OBJECTIVE_HUD_MODE).toBe('off');
    expect(normalizeObjectiveHudMode('0')).toBe('off');
    expect(normalizeObjectiveHudMode('1')).toBe('minimal');
    expect(normalizeObjectiveHudMode('2')).toBe('full');
    expect(normalizeObjectiveHudMode('minimal')).toBe('minimal');
    expect(normalizeObjectiveHudMode('full')).toBe('full');
    expect(normalizeObjectiveHudMode('bogus')).toBe('off');

    const hud = new ObjectiveHud();
    expect(hud.getMode()).toBe('off');
    const flagSnap = {
      teamColors: { 1: 'red' as const, 2: 'blue' as const },
      players: [{ id: 'me', team: 1 as const, alive: true, origin: [0, 0, 48] as [number, number, number], ducked: false }],
      flags: [
        { id: 'f_home', team: 1 as const, origin: [0, 480, 48] as [number, number, number], state: 'home' as const, carrierId: null },
        { id: 'f_away', team: 2 as const, origin: [240, 560, 48] as [number, number, number], state: 'home' as const, carrierId: null },
      ],
    };

    // 'off' default -> zero visible floating overlays!
    hud.update(cam, flagSnap, 'me', flagSnap.teamColors, vw, vh);
    expect(hud.getProjections().filter((p) => p.visible).length).toBe(0);

    // 'minimal' opt-in -> understated ⚑ icon-only pips (opacity <= 0.55) clamped cleanly near top/edge, never over crosshair!
    expect(hud.setMode('minimal')).toBe('minimal');
    hud.update(cam, flagSnap, 'me', flagSnap.teamColors, vw, vh);
    const minVis = hud.getProjections().filter((p) => p.visible);
    expect(minVis.length).toBe(2);
    for (const p of minVis) {
      expect(p.label).toBe('⚑');
      expect(p.opacity).toBeLessThanOrEqual(MINIMAL_WAYPOINT_OPACITY + 1e-6);
      expect(Math.abs(p.screenY - cy)).toBeGreaterThan(150);
    }

    // 'full' opt-in -> classic labeled DEFEND / CAPTURE badges preserved
    expect(hud.setMode('full')).toBe('full');
    hud.update(cam, flagSnap, 'me', flagSnap.teamColors, vw, vh);
    const fullVis = hud.getProjections().filter((p) => p.visible);
    expect(fullVis.length).toBe(2);
    expect(fullVis.find((p) => p.id === 'f_home')?.label).toBe('DEFEND');
    expect(fullVis.find((p) => p.id === 'f_away')?.label).toBe('CAPTURE');

    // Switching back to 'off' immediately clears all visible projections
    expect(hud.setMode('off')).toBe('off');
    expect(hud.getProjections().filter((p) => p.visible).length).toBe(0);
    hud.unmount();
  });

  it('keeps CaptureStudio default 60fps WebM highlights strictly under the 7 MB Discord budget', () => {
    const estBytes = estimateWebmSizeBytes(DEFAULT_CLIP_MAX_SEC, DEFAULT_CLIP_BITRATE_BPS);
    expect(estBytes).toBeLessThan(DISCORD_TARGET_MAX_BYTES);

    expect(selectBestWebmMimeType((m) => m === 'video/webm;codecs=vp9')).toBe('video/webm;codecs=vp9');
    expect(selectBestWebmMimeType((m) => m === 'video/webm;codecs=vp8')).toBe('video/webm;codecs=vp8');
    expect(selectBestWebmMimeType(() => false)).toBe('video/webm');
  });
});
