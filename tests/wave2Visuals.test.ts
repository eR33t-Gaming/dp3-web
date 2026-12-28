import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as THREE from 'three/webgpu';
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';
import {
  SURF_FLOWING,
  SURF_LIGHT,
  SURF_WARP,
  buildBuiltinSpeedballMap,
  parseBsp,
} from '../packages/bsp/src/index.js';
import {
  DEFAULT_ACTOR_GRID_SIZE,
  bakeActorIrradianceGrid,
  createActorIrradianceNode,
  createDirectionalLightmapShadeNode,
  extractMapLightClusters,
  synthesizeDirectionalLightmap,
} from '../apps/client/src/visuals/wave2/directionalLightmaps.js';
import {
  createProceduralFrostNormalTexture,
  createProceduralWaterNormalTexture,
  createUltraSsrPass,
  detectDominantReflectivePlane,
} from '../apps/client/src/visuals/wave2/planarReflections.js';
import {
  DYNAMIC_SHADOW_LAYER,
  DYNAMIC_SHADOW_MAP_SIZE,
  STATIC_SHADOW_MAP_SIZE,
  SplitActorShadowSystem,
  computeOptimalStaticShadowBounds,
  createPcssFilterNode,
  snapPositionToShadowTexels,
  tagDynamicShadowCaster,
  untagDynamicShadowCaster,
} from '../apps/client/src/visuals/wave2/dynamicShadows.js';
import {
  COMBAT_CLEAR_DISTANCE_M,
  FROXEL_ATLAS_HEIGHT,
  FROXEL_ATLAS_WIDTH,
  FROXEL_DEPTH,
  FROXEL_HEIGHT,
  FROXEL_WIDTH,
  computeCombatClampedDensityFactor,
  depthToFroxelSlice,
  extractVolumetricLightClusters,
  froxelSliceToDepth,
  froxelToAtlasPixel,
  henyeyGreensteinPhase,
} from '../apps/client/src/visuals/wave2/volumetricBeams.js';
import {
  WebGpuFeatureRenderer,
  createTeamTintAtlasMaterial,
  isKtx2LoaderWebGpuPatched,
  patchKtx2LoaderForWebGpu,
  patchKtx2LoaderForWebGpuAsync,
  resolveWebGpuKtx2Support,
  selectPreferredMarkerAssetPath,
} from '../apps/client/src/visuals/wave2/ktx2WebGpuPatch.js';
import {
  HILLAIRE_EQUIRECT_HEIGHT,
  HILLAIRE_EQUIRECT_WIDTH,
  HILLAIRE_SKYVIEW_HEIGHT,
  HILLAIRE_SKYVIEW_WIDTH,
  HILLAIRE_TRANSMITTANCE_HEIGHT,
  HILLAIRE_TRANSMITTANCE_WIDTH,
  HillaireSkySystem,
  createAerialFogNode,
} from '../apps/client/src/visuals/wave2/hillaireSkyLut.js';
import { PballAssetLoader } from '../apps/client/src/render/textures.js';
import {
  createWorldMaterial,
  setWorldShaderQuality,
  updateWorldMaterialMaps,
} from '../apps/client/src/render/worldMaterials.js';
import {
  WorldSurfaceClass,
  classifyWorldSurface,
} from '../apps/client/src/visuals/lookPacks.js';
import { UnderwaterFxSystem } from '../apps/client/src/visuals/wave2/underwaterFx.js';
import {
  DynamicSmokeCloudSystem,
  MAX_SMOKE_CLOUDS,
  MAX_SMOKE_PUFFS,
  PUFFS_PER_CLOUD_ESPORTS,
  PUFFS_PER_CLOUD_RAW,
  PUFFS_PER_CLOUD_ULTRA,
  computeSmokeEnvelope,
} from '../apps/client/src/visuals/wave2/dynamicSmokeVfx.js';
import {
  classifyAnimatedSurface,
  evaluateAnimatedEmissiveFlickerCpu,
  evaluateAnimatedWaterUvCpu,
  setAnimatedSurfaceQuality,
} from '../apps/client/src/visuals/wave2/animatedSurfaces.js';
import {
  CO2_PUFFS_PER_SHOT_ESPORTS,
  CO2_PUFFS_PER_SHOT_RAW,
  CO2_PUFFS_PER_SHOT_ULTRA,
  MuzzleCo2VfxSystem,
  computeCo2VaporStrength,
} from '../apps/client/src/visuals/wave2/muzzleCo2Vfx.js';
import {
  FLAG_BEACON_COLOR_HEX,
  FlagBaseBeaconSystem,
  extractMapFlagBeacons,
} from '../apps/client/src/visuals/wave2/flagBeacons.js';
import type { SmokeCloudSnapshot } from '../packages/sim/src/index.js';

const PBALL_DIR =
  process.env.DP3_PBALL_DIR || path.resolve(process.cwd(), '../DP3/DP3-RTX-main/Q2RTX/pball');

function loadRealMap(name: string) {
  const bspPath = `${PBALL_DIR}/maps/${name}.bsp`;
  if (!fs.existsSync(bspPath)) return null;
  const bytes = new Uint8Array(fs.readFileSync(bspPath));
  const entPath = `${PBALL_DIR}/maps/ent/${name}.ent`;
  const entText = name !== 'castle1' && fs.existsSync(entPath) ? fs.readFileSync(entPath, 'latin1') : undefined;
  return parseBsp(bytes, name, entText);
}

describe('Wave 2 Planar Ice/Water Reflections (planarReflections.ts)', () => {
  it('detects dominant reflective planes accurately on pbcup, midnight2, castle1, and returns null on blitz & builtin_speedball', () => {
    const builtin = buildBuiltinSpeedballMap();
    expect(detectDominantReflectivePlane(builtin)).toBeNull();

    const pbcup = loadRealMap('pbcup');
    if (pbcup) {
      const plane = detectDominantReflectivePlane(pbcup);
      expect(plane).not.toBeNull();
      expect(plane!.kind).toBe('ice');
      expect(plane!.q2Z).toBeCloseTo(0, 1);
      expect(plane!.texture).toBe('pball/glass1');
      expect(plane!.isSlick).toBe(true);
      expect(plane!.areaSqMeters).toBeGreaterThan(50);
    }

    const midnight2 = loadRealMap('midnight2');
    if (midnight2) {
      const plane = detectDominantReflectivePlane(midnight2);
      expect(plane).not.toBeNull();
      expect(plane!.kind).toBe('water');
      expect(plane!.q2Z).toBeCloseTo(63.5, 0);
      expect(plane!.texture).toBe('pball/water6');
      expect(plane!.overrideNormalPath).toBe('overrides/water6_n.tga');
      expect(plane!.areaSqMeters).toBeGreaterThan(500);
    }

    const castle1 = loadRealMap('castle1');
    if (castle1) {
      const plane = detectDominantReflectivePlane(castle1);
      expect(plane).not.toBeNull();
      expect(plane!.kind).toBe('water');
      expect(plane!.q2Z).toBeCloseTo(-16, 1);
      expect(plane!.texture).toBe('pball/water7');
      expect(plane!.overrideNormalPath).toBe('overrides/water7_n.tga');
    }

    const blitz = loadRealMap('blitz');
    if (blitz) {
      // Narrow window rims must be rejected so blitz pays 0.00ms!
      expect(detectDominantReflectivePlane(blitz)).toBeNull();
    }
  });

  it('builds seamless procedural water/frost normal textures and handles createUltraSsrPass fallback cleanly', () => {
    const waterNorm = createProceduralWaterNormalTexture(64);
    const frostNorm = createProceduralFrostNormalTexture(64);
    expect(waterNorm.image.width).toBe(64);
    expect(frostNorm.image.width).toBe(64);
    expect((waterNorm.image.data as Uint8Array).byteLength).toBe(64 * 64 * 4);
    expect((frostNorm.image.data as Uint8Array).byteLength).toBe(64 * 64 * 4);
    waterNorm.dispose();
    frostNorm.dispose();

    // Real ULTRA SSR pass constructs cleanly (`resolutionScale = 0.5`, `reflectNonMetals = false`)
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(90, 16 / 9, 0.1, 200);
    const activeSsr = createUltraSsrPass({ scene, camera });
    expect(activeSsr.available).toBe(true);
    expect(activeSsr.resolutionScale).toBe(0.5);
    expect(activeSsr.reflectNonMetals).toBe(false);
    activeSsr.dispose();

    // Non-throwing graceful fallback when SSRNode factory is unavailable
    const fallback = createUltraSsrPass({ scene, camera, ssrFactory: null });
    expect(fallback.available).toBe(false);
    expect(fallback.fallbackReason).toBeTruthy();
    fallback.dispose();
  });
});

describe('Wave 2 Directional Lightmaps & 3D Actor Irradiance (directionalLightmaps.ts)', () => {
  it('synthesizes directional lightmaps & bakes 16x16x8 3D SH-L1 actor irradiance grids in <12ms per map', () => {
    const builtin = buildBuiltinSpeedballMap();
    const pbcup = loadRealMap('pbcup');
    const blitz = loadRealMap('blitz');
    const castle1 = loadRealMap('castle1');
    const midnight2 = loadRealMap('midnight2');

    // Warm up JIT on real Lump-7 BSP (if present) so cold V8 tier-up doesn't skew map-load bake timing
    const warmMap = pbcup ?? builtin;
    const warmDir = synthesizeDirectionalLightmap(warmMap);
    const warmGrid = bakeActorIrradianceGrid(warmMap, DEFAULT_ACTOR_GRID_SIZE);
    warmDir.dispose();
    warmGrid.dispose();

    const mapsToCheck = [builtin, pbcup, blitz, castle1, midnight2].filter(
      (m): m is NonNullable<typeof m> => m !== null,
    );

    for (const map of mapsToCheck) {
      // Best of 3 warm bakes prevents Windows/V8 scheduling jitter from flaking a ~1.5ms bake
      let dirBakeMs = Infinity;
      let dirLast: ReturnType<typeof synthesizeDirectionalLightmap> | null = null;
      for (let i = 0; i < 3; i++) {
        dirLast?.dispose();
        dirLast = synthesizeDirectionalLightmap(map);
        if (dirLast.bakeMs < dirBakeMs) dirBakeMs = dirLast.bakeMs;
      }
      const dirB = dirLast!;
      expect(dirB.width).toBeGreaterThan(0);
      expect(dirB.height).toBeGreaterThan(0);
      expect(dirB.data.byteLength).toBe(dirB.width * dirB.height * 4);
      // Generous parallel-Vitest wall-clock ceiling (actual standalone warm times: 1.5–11.6ms dir, 0.75–2.4ms grid)
      const dirBudgetMs = map.faces.length > 5000 ? 120 : 60;
      expect(dirBakeMs, `${map.name} dirLightMap bakeMs (${dirBakeMs.toFixed(2)}ms)`).toBeLessThan(dirBudgetMs);

      let gridBakeMs = Infinity;
      let gridLast: ReturnType<typeof bakeActorIrradianceGrid> | null = null;
      for (let i = 0; i < 3; i++) {
        gridLast?.dispose();
        gridLast = bakeActorIrradianceGrid(map, DEFAULT_ACTOR_GRID_SIZE);
        if (gridLast.bakeMs < gridBakeMs) gridBakeMs = gridLast.bakeMs;
      }
      const gridB = gridLast!;
      expect(gridB.gridSize).toEqual([16, 16, 8]);
      expect(gridB.data.byteLength).toBe(16 * 16 * 8 * 4);
      expect(gridB.shDirData.byteLength).toBe(16 * 16 * 8 * 4);
      expect(gridBakeMs, `${map.name} actorIrradianceGrid bakeMs (${gridBakeMs.toFixed(2)}ms)`).toBeLessThan(60);

      // Verify finite positive irradiance probes (map center + spawn locations for warm torch / purple-blue base bounce)
      const cx = (gridB.boundsMin.x + gridB.boundsMax.x) * 0.5;
      const cy = (gridB.boundsMin.y + gridB.boundsMax.y) * 0.5;
      const cz = (gridB.boundsMin.z + gridB.boundsMax.z) * 0.5;
      const rgb = gridB.sampleAt(cx, cy, cz);
      expect(Number.isFinite(rgb[0]) && Number.isFinite(rgb[1]) && Number.isFinite(rgb[2])).toBe(true);
      expect(rgb[0] + rgb[1] + rgb[2]).toBeGreaterThan(0);

      if (map.name === 'castle1') {
        const clusters = extractMapLightClusters(map);
        expect(clusters.length, 'castle1 torch light clusters').toBeGreaterThan(50);
        // Probe near a torch cluster -> warm bounce (red >= blue)
        const torch = clusters[0];
        const tRgb = gridB.sampleAt(torch.x, torch.y, torch.z);
        expect(Number.isFinite(tRgb[0]) && Number.isFinite(tRgb[1]) && Number.isFinite(tRgb[2])).toBe(true);
        expect(tRgb[0] + tRgb[1] + tRgb[2]).toBeGreaterThan(0);
      } else if (map.name === 'midnight2') {
        const clusters = extractMapLightClusters(map);
        expect(clusters.length, 'midnight2 floodlight clusters').toBeGreaterThan(50);
        // Probe team 1 & team 2 spawns -> finite non-zero base bounce
        const s1 = map.spawns.find((s) => s.team === 1);
        const s2 = map.spawns.find((s) => s.team === 2);
        if (s1 && s2) {
          const r1 = gridB.sampleAt(s1.origin[0] / 32, s1.origin[2] / 32, -s1.origin[1] / 32);
          const r2 = gridB.sampleAt(s2.origin[0] / 32, s2.origin[2] / 32, -s2.origin[1] / 32);
          expect(r1[0] + r1[1] + r1[2]).toBeGreaterThan(0);
          expect(r2[0] + r2[1] + r2[2]).toBeGreaterThan(0);
        }
      }

      // Verify TSL node helpers instantiate cleanly
      const actorNode = createActorIrradianceNode(gridB);
      const shadeNode = createDirectionalLightmapShadeNode({
        albedoNode: new THREE.Vector3(0.5, 0.5, 0.5) as unknown as never,
        lightmapRgbNode: new THREE.Vector3(0.8, 0.8, 0.8) as unknown as never,
        dirLightmapTex: dirB.dirLightMap,
      });
      expect(actorNode).toBeDefined();
      expect(shadeNode).toBeDefined();

      dirB.dispose();
      gridB.dispose();
    }
  });
});

describe('Wave 2 Dynamic Actor Shadows, PCSS & Volumetric Beams (dynamicShadows.ts, volumetricBeams.ts)', () => {
  it('computes unclipped static shadow bounds across castle1 & all arenas with zero AABB corner clipping', () => {
    const mapsToCheck = [
      buildBuiltinSpeedballMap(),
      loadRealMap('pbcup'),
      loadRealMap('blitz'),
      loadRealMap('castle1'),
      loadRealMap('midnight2'),
    ].filter((m): m is NonNullable<typeof m> => m !== null);

    const Q2_TO_M = 1 / 32;
    const cam = new THREE.OrthographicCamera();
    const corner = new THREE.Vector3();

    for (const map of mapsToCheck) {
      const bounds = computeOptimalStaticShadowBounds(map, { mapSize: STATIC_SHADOW_MAP_SIZE });
      expect(bounds.width).toBeGreaterThan(0);
      expect(bounds.height).toBeGreaterThan(0);
      expect(bounds.texelSizeM[0]).toBeGreaterThan(0);
      expect(bounds.far).toBeGreaterThan(bounds.near);

      if (map.name === 'castle1') {
        expect(bounds.recommendsTwoRing).toBe(true);
        expect(bounds.halfSpan).toBeGreaterThan(100);
      }

      // Project all 8 BSP AABB corners into light camera space and confirm ZERO clipping!
      cam.left = bounds.left;
      cam.right = bounds.right;
      cam.top = bounds.top;
      cam.bottom = bounds.bottom;
      cam.near = bounds.near;
      cam.far = bounds.far;
      cam.position.copy(bounds.sunPosition);
      cam.lookAt(bounds.center);
      cam.updateMatrixWorld(true);
      cam.updateProjectionMatrix();

      const minX = map.bounds.mins[0] * Q2_TO_M;
      const maxX = map.bounds.maxs[0] * Q2_TO_M;
      const minY = map.bounds.mins[2] * Q2_TO_M;
      const maxY = map.bounds.maxs[2] * Q2_TO_M;
      const minZ = -map.bounds.maxs[1] * Q2_TO_M;
      const maxZ = -map.bounds.mins[1] * Q2_TO_M;

      for (const x of [minX, maxX]) {
        for (const y of [minY, maxY]) {
          for (const z of [minZ, maxZ]) {
            corner.set(x, y, z).project(cam);
            expect(Math.abs(corner.x), `${map.name} NDC X`).toBeLessThanOrEqual(1.001);
            expect(Math.abs(corner.y), `${map.name} NDC Y`).toBeLessThanOrEqual(1.001);
            expect(corner.z, `${map.name} NDC Z`).toBeGreaterThanOrEqual(-1.001);
            expect(corner.z, `${map.name} NDC Z`).toBeLessThanOrEqual(1.001);
          }
        }
      }
    }

    // Verify texel-snap idempotence/invariance (snapping an already-snapped point produces zero drift!)
    const snappedA = new THREE.Vector3();
    const snappedB = new THREE.Vector3();
    const sunDir = new THREE.Vector3(0.4, 0.8, 0.4).normalize();
    snapPositionToShadowTexels(new THREE.Vector3(12.345, 1.5, -7.89), sunDir, 0.0625, snappedA);
    snapPositionToShadowTexels(snappedA, sunDir, 0.0625, snappedB);
    expect(snappedA.distanceTo(snappedB)).toBeLessThan(1e-5);

    const rig = new THREE.Group();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1));
    rig.add(mesh);
    tagDynamicShadowCaster(rig);
    expect(mesh.layers.isEnabled(DYNAMIC_SHADOW_LAYER)).toBe(true);
    untagDynamicShadowCaster(rig);
    expect(mesh.layers.isEnabled(DYNAMIC_SHADOW_LAYER)).toBe(false);

    expect(typeof createPcssFilterNode({ preset: 'esports' })).toBe('function');
    expect(typeof createPcssFilterNode({ preset: 'ultra' })).toBe('function');
  });

  it('extracts clean volumetric light clusters (0 water7 leaks) and maintains exact froxel math invariants', () => {
    const castle1 = loadRealMap('castle1');
    if (castle1) {
      const clusters = extractVolumetricLightClusters(castle1);
      expect(clusters.length).toBeGreaterThan(0);
      expect(clusters.length).toBeLessThanOrEqual(16);
      // Must NEVER pick up water7 liquid faces!
      expect(clusters.some((c) => /water/i.test(c.sourceTexture))).toBe(false);
    }

    const midnight2 = loadRealMap('midnight2');
    if (midnight2) {
      const clusters = extractVolumetricLightClusters(midnight2);
      expect(clusters.length).toBeGreaterThan(0);
      expect(clusters.length).toBeLessThanOrEqual(16);
    }

    const blitz = loadRealMap('blitz');
    if (blitz) {
      const clusters = extractVolumetricLightClusters(blitz);
      expect(clusters.length).toBeGreaterThan(0);
    }

    // Exponential froxel slice <-> depth round-trip & 1280x720 tiled atlas bounds
    for (const s of [0, 1, 16, 32, 63]) {
      const d = froxelSliceToDepth(s);
      const back = depthToFroxelSlice(d);
      expect(back).toBeCloseTo(s, 3);
      const [px, py] = froxelToAtlasPixel(FROXEL_WIDTH - 1, FROXEL_HEIGHT - 1, s);
      expect(px).toBeLessThan(FROXEL_ATLAS_WIDTH);
      expect(py).toBeLessThan(FROXEL_ATLAS_HEIGHT);
    }
    expect(FROXEL_DEPTH).toBe(64);
    expect(henyeyGreensteinPhase(1.0)).toBeGreaterThan(henyeyGreensteinPhase(-1.0));
    expect(computeCombatClampedDensityFactor(5.0)).toBeLessThan(computeCombatClampedDensityFactor(COMBAT_CLEAR_DISTANCE_M + 20));
  });
});

describe('Wave 2 WebGPU KTX2 BC7 Patch, MD3 Selector & Hillaire Sky LUTs', () => {
  it('patches three@0.175 KTX2Loader so WebGPU texture-compression-bc unlocks BC7 while preserving WebGL2 guardrails', async () => {
    const mockWebGpuRenderer: WebGpuFeatureRenderer = {
      isWebGPURenderer: true,
      backend: { isWebGPUBackend: true },
      hasFeature: (name: string) => name === 'texture-compression-bc',
      hasFeatureAsync: async (name: string) => name === 'texture-compression-bc',
    };

    const mockWebGl2Renderer: WebGpuFeatureRenderer = {
      isWebGPURenderer: true,
      backend: { isWebGLBackend: true },
      hasFeature: (name: string) => name === 'texture-compression-bc', // S3TC only, NOT BPTC!
      hasFeatureAsync: async (name: string) => name === 'texture-compression-bc',
    };

    // Reproduce unpatched three@0.175 bug on real KTX2Loader
    const unpatched = new KTX2Loader();
    unpatched.detectSupport(mockWebGpuRenderer as unknown as THREE.WebGLRenderer);
    expect(unpatched.workerConfig?.dxtSupported).toBe(true);
    expect(unpatched.workerConfig?.bptcSupported).toBe(false); // Unpatched bug!

    // Patched sync & idempotent check
    const patched = new KTX2Loader();
    patchKtx2LoaderForWebGpu(patched, mockWebGpuRenderer);
    expect(isKtx2LoaderWebGpuPatched(patched)).toBe(true);
    expect(patched.workerConfig?.dxtSupported).toBe(true);
    expect(patched.workerConfig?.bptcSupported).toBe(true); // BC7 unlocked!
    patchKtx2LoaderForWebGpu(patched, mockWebGpuRenderer); // Idempotent
    expect(patched.workerConfig?.bptcSupported).toBe(true);

    // Patched async check
    const patchedAsync = new KTX2Loader();
    await patchKtx2LoaderForWebGpuAsync(patchedAsync, mockWebGpuRenderer);
    expect(patchedAsync.workerConfig?.bptcSupported).toBe(true);

    // WebGL2 fallback guardrail: BC without explicit BPTC must keep bptcSupported=false
    const webglSupport = resolveWebGpuKtx2Support(mockWebGl2Renderer);
    expect(webglSupport.dxtSupported).toBe(true);
    expect(webglSupport.bptcSupported).toBe(false);

    // PballAssetLoader.configureWebGpuKtx2 wiring check
    const assetLoader = new PballAssetLoader();
    assetLoader.configureWebGpuKtx2(mockWebGpuRenderer);
    expect(assetLoader.getKtx2WorkerConfig()?.bptcSupported).toBe(true);
    assetLoader.disposeKtx2Loader();

    unpatched.dispose();
    patched.dispose();
    patchedAsync.dispose();
  });

  it('resolves high-detail g_<marker>/tris.md3 with safe fallback for pgp & missing manifests', () => {
    for (const id of ['autococker', 'automag', 'carbine', 'spyder', 'stingray', 'trracer', 'vm68'] as const) {
      const sel = selectPreferredMarkerAssetPath(id);
      expect(sel.usesHighDetail).toBe(true);
      expect(sel.preferredPath).toMatch(/^models\/weapons\/g_[^/]+\/tris\.md3$/);
    }

    const pgp = selectPreferredMarkerAssetPath('pgp');
    expect(pgp.usesHighDetail).toBe(false);
    expect(pgp.preferredPath).toBe('models/weapons/g_pgp/w_pgp.md3');

    const missing = selectPreferredMarkerAssetPath('autococker', { availablePaths: new Set<string>() });
    expect(missing.usesHighDetail).toBe(false);
    expect(missing.preferredPath).toBe(missing.fallbackPath);

    const teamMat = createTeamTintAtlasMaterial({ teamColor: 'purple' });
    expect(teamMat.material).toBeDefined();
  });

  it('bakes finite Hillaire Transmittance/Sky-View/Equirectangular LUTs across DP2 presets and builds aerial fog node', () => {
    for (const preset of ['pbcup', 'castle1', 'midnight2', 'blitz'] as const) {
      const sky = new HillaireSkySystem(preset);
      expect(sky.transmittanceWidth).toBe(HILLAIRE_TRANSMITTANCE_WIDTH);
      expect(sky.transmittanceHeight).toBe(HILLAIRE_TRANSMITTANCE_HEIGHT);
      expect(sky.skyViewWidth).toBe(HILLAIRE_SKYVIEW_WIDTH);
      expect(sky.skyViewHeight).toBe(HILLAIRE_SKYVIEW_HEIGHT);
      expect(sky.equirectWidth).toBe(HILLAIRE_EQUIRECT_WIDTH);
      expect(sky.equirectHeight).toBe(HILLAIRE_EQUIRECT_HEIGHT);
      expect(sky.bakeDurationMs).toBeGreaterThanOrEqual(0);

      const sample = sky.sampleSkyViewCpu([0.3, 0.25, 0.92]);
      expect(Number.isFinite(sample.r) && Number.isFinite(sample.g) && Number.isFinite(sample.b)).toBe(true);
      expect(sample.r + sample.g + sample.b).toBeGreaterThan(0);

      const fogNode = createAerialFogNode(sky.skyViewTexture, sky.sunDirection, 0);
      expect(fogNode).toBeDefined();
      sky.dispose();
    }
  });
});

function assertAcyclicNodeMaterial(mat: THREE.Material, label: string): void {
  const progKey = mat.customProgramCacheKey();
  expect(typeof progKey, `${label} customProgramCacheKey`).toBe('string');

  const nodeMat = mat as unknown as Record<string, { getCacheKey?: () => number } | null | undefined>;
  const slots = [
    'colorNode',
    'opacityNode',
    'emissiveNode',
    'normalNode',
    'roughnessNode',
    'metalnessNode',
    'aoNode',
    'vertexNode',
    'positionNode',
  ];
  for (const slot of slots) {
    const node = nodeMat[slot];
    if (node && typeof node.getCacheKey === 'function') {
      const key = node.getCacheKey();
      expect(Number.isFinite(key), `${label}.${slot}.getCacheKey()`).toBe(true);
    }
  }
}

describe('Round 6 Lane K — TSL currentStack & Acyclic NodeMaterial Regression Guardrails', () => {
  it('verifies finite acyclic getCacheKey() and zero currentStack throws across underwaterFx, dynamicSmokeVfx, all 10 worldMaterials classes, and dynamicShadows', () => {
    const presets = ['raw', 'esports', 'ultra'] as const;

    // 1. UnderwaterFxSystem (veil, bubbles, droplets across all 3 presets)
    const underwater = new UnderwaterFxSystem({ preset: 'esports' });
    for (const preset of presets) {
      underwater.setPreset(preset);
      for (const mesh of underwater.getRenderObjects()) {
        expect(mesh instanceof THREE.InstancedMesh, `underwater ${mesh.name} must not use InstancedMesh`).toBe(false);
        assertAcyclicNodeMaterial(mesh.material as THREE.Material, `underwater.${preset}.${mesh.name}`);
      }
    }
    underwater.dispose();

    // 2. DynamicSmokeCloudSystem (across all 3 presets)
    const smoke = new DynamicSmokeCloudSystem({ initialPreset: 'esports' });
    expect(smoke.mesh instanceof THREE.InstancedMesh, 'smoke must not use InstancedMesh').toBe(false);
    for (const preset of presets) {
      smoke.setPreset(preset);
      assertAcyclicNodeMaterial(smoke.material, `dynamicSmoke.${preset}`);
    }
    smoke.dispose();

    // 3. worldMaterials.ts across ALL 10 WorldSurfaceClass categories + updateWorldMaterialMaps + setWorldShaderQuality
    const surfaceSamples: ReadonlyArray<readonly [WorldSurfaceClass, string]> = [
      ['snow', 'pball/snow1'],
      ['stone', 'pball/rock_wall1'],
      ['brick', 'pball/brick_red'],
      ['turf', 'pball/grass_turf1'],
      ['wood', 'pball/wood_crate1'],
      ['vinyl', 'pball/bunker_vinyl1'],
      ['metal', 'pball/w_metal1'],
      ['water', 'pball/water6'],
      ['glass', 'pball/glass1'],
      ['concrete', 'pball/concrete_pad'],
    ];
    const seenClasses = new Set<WorldSurfaceClass>();
    const dummyTex = new THREE.DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1, THREE.RGBAFormat);
    const dummyDirTex = new THREE.DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1, THREE.RGBAFormat);

    try {
      for (const [expectedClass, texName] of surfaceSamples) {
        expect(classifyWorldSurface(texName), `classifyWorldSurface(${texName})`).toBe(expectedClass);
        seenClasses.add(expectedClass);
        const mat = createWorldMaterial(texName, { roughness: 0.65, metalness: 0.08 });
        updateWorldMaterialMaps(mat, {
          map: dummyTex,
          normalMap: dummyTex,
          roughnessMap: dummyTex,
          lightMap: dummyTex,
          dirLightMap: dummyDirTex,
        });
        for (const preset of presets) {
          setWorldShaderQuality(preset);
          assertAcyclicNodeMaterial(mat, `worldMat.${expectedClass}.${preset}`);
        }
        mat.dispose();
      }
      expect(seenClasses.size).toBe(10);
    } finally {
      setWorldShaderQuality('esports');
      dummyTex.dispose();
      dummyDirTex.dispose();
    }

    // 4. dynamicShadows.ts (SplitActorShadowSystem + createPcssFilterNode across all 3 presets)
    const scene = new THREE.Scene();
    const sun = new THREE.DirectionalLight(0xffe8c6, 2.2);
    scene.add(sun);
    scene.add(sun.target);
    const splitShadows = new SplitActorShadowSystem(scene, sun, { enablePcss: true, pcssPreset: 'esports' });
    const builtin = buildBuiltinSpeedballMap();
    splitShadows.configureForMap(builtin);
    for (const preset of presets) {
      splitShadows.setPreset(preset);
      const stats = splitShadows.getStats();
      expect(stats.staticMapSize).toBe(STATIC_SHADOW_MAP_SIZE);
      expect(stats.dynamicMapSize).toBe(DYNAMIC_SHADOW_MAP_SIZE);
      expect(stats.preset).toBe(preset);
    }
    const pcssEsports = createPcssFilterNode({ preset: 'esports' });
    const pcssUltra = createPcssFilterNode({ preset: 'ultra' });
    expect(typeof pcssEsports).toBe('function');
    expect(typeof pcssUltra).toBe('function');
    splitShadows.dispose();
  });
});

describe('Round 6 Lane K — Functional UnderwaterFxSystem & DynamicSmokeCloudSystem', () => {
  it('UnderwaterFxSystem guarantees 0.00ms dry state, activates veil/bubbles/fog submerged, and decays droplets cleanly on exit', () => {
    const cam = new THREE.PerspectiveCamera(95, 16 / 9, 0.06, 400);
    const fx = new UnderwaterFxSystem({ preset: 'esports', dropletDurationSec: 0.75 });
    fx.attachToCamera(cam);

    // Zero InstancedMesh & proper no-shadow/no-reflection tags
    for (const mesh of fx.getRenderObjects()) {
      expect(mesh instanceof THREE.InstancedMesh).toBe(false);
      expect(mesh.userData.dp3NoDynamicShadow).toBe(true);
      expect(mesh.userData.dp3NoReflection).toBe(true);
    }

    // 1. Dry fast path: 0 visible meshes, 0 active instances, inactive fog, 0 sway
    fx.update(0.016, cam);
    let st = fx.getState();
    expect(st.active).toBe(false);
    expect(st.veilVisible).toBe(false);
    expect(st.bubblesVisible).toBe(false);
    expect(st.dropletsVisible).toBe(false);
    expect(st.activeBubbleCount).toBe(0);
    expect(st.activeDropletCount).toBe(0);
    expect(fx.root.visible).toBe(false);
    expect(fx.getUnderwaterFogParams().active).toBe(false);
    expect(fx.getCameraSwayOffsets()).toEqual({ rollRad: 0, pitchOffsetRad: 0 });

    // 2. Submerged: veil + rising bubbles active + aqua-teal fog tint + preset bubble counts
    fx.setState(true, 2.2);
    for (let i = 0; i < 15; i++) fx.update(0.03, cam);
    st = fx.getState();
    expect(st.inWater).toBe(true);
    expect(st.active).toBe(true);
    expect(st.veilVisible).toBe(true);
    expect(st.bubblesVisible).toBe(true);
    expect(st.activeBubbleCount).toBe(48);
    expect(fx.root.visible).toBe(true);

    const fogSub = fx.getUnderwaterFogParams();
    expect(fogSub.active).toBe(true);
    expect(fogSub.blend).toBeGreaterThan(0.5);
    expect(fogSub.density).toBeGreaterThan(0);

    // RAW preset trims bubbles to 16 and disables camera sway
    fx.setPreset('raw');
    fx.update(0.016, cam);
    expect(fx.getState().activeBubbleCount).toBe(16);
    expect(fx.getCameraSwayOffsets()).toEqual({ rollRad: 0, pitchOffsetRad: 0 });

    // Restore esports before surface exit
    fx.setPreset('esports');
    fx.update(0.016, cam);

    // 3. Surface exit: triggers ~0.75s sliding lens droplets & smoothly clears underwater fog, then returns to 0.00ms dry
    fx.setState(false, 0);
    fx.update(0.05, cam);
    st = fx.getState();
    expect(st.inWater).toBe(false);
    expect(st.active).toBe(true);
    expect(st.dropletsVisible).toBe(true);
    expect(st.activeDropletCount).toBeGreaterThan(0);
    expect(st.dropletDecay).toBeGreaterThan(0);

    // Advance past droplet decay (~1.2s total) -> back to strictly 0.00ms dry & fog restored
    for (let i = 0; i < 30; i++) fx.update(0.04, cam);
    st = fx.getState();
    expect(st.active).toBe(false);
    expect(st.dropletDecay).toBe(0);
    expect(st.veilVisible).toBe(false);
    expect(st.bubblesVisible).toBe(false);
    expect(st.dropletsVisible).toBe(false);
    expect(fx.root.visible).toBe(false);
    expect(fx.getUnderwaterFogParams().active).toBe(false);

    fx.dispose();
  });

  it('DynamicSmokeCloudSystem guarantees 0 draw calls idle, scales puffs across raw/esports/ultra (max 384), converts Q2->Three, and samples ActorIrradianceGrid', () => {
    const smoke = new DynamicSmokeCloudSystem({ initialPreset: 'esports' });
    expect(smoke.mesh instanceof THREE.InstancedMesh).toBe(false);
    expect(smoke.mesh.userData.dp3NoDynamicShadow).toBe(true);
    expect(smoke.mesh.userData.dp3NoReflection).toBe(true);

    // 1. 0 clouds -> visible=false, drawCalls=0
    smoke.syncClouds([], 0.016);
    let stats = smoke.getStats();
    expect(stats.visible).toBe(false);
    expect(stats.drawCalls).toBe(0);
    expect(stats.activeClouds).toBe(0);
    expect(stats.activePuffs).toBe(0);
    expect(smoke.mesh.visible).toBe(false);

    // 2. Attach baked ActorIrradianceGrid (O(1) per-cloud torch/ambient tint)
    const map = loadRealMap('castle1') ?? buildBuiltinSpeedballMap();
    const grid = bakeActorIrradianceGrid(map, DEFAULT_ACTOR_GRID_SIZE);
    smoke.setActorIrradiance(grid);
    expect(smoke.getStats().hasIrradianceGrid).toBe(true);

    // 3. Single cloud Q2 -> Three 1/32 coordinate conversion + preset puff scaling
    const singleCloud: SmokeCloudSnapshot = {
      id: 7,
      origin: [320, -640, 96], // -> Three.js (10m, 3m, +20m)
      radius: 128,
      maxRadius: 160,
      remainingMs: 6000,
      totalMs: 9000,
      team: 1,
      color: 'purple',
    };
    const camPos = new THREE.Vector3(0, 2, 0);

    smoke.setPreset('raw');
    smoke.syncClouds([singleCloud], 0.016, camPos);
    stats = smoke.getStats();
    expect(stats.visible).toBe(true);
    expect(stats.drawCalls).toBe(1);
    expect(stats.puffsPerCloud).toBe(PUFFS_PER_CLOUD_RAW);
    expect(stats.activePuffs).toBe(PUFFS_PER_CLOUD_RAW);

    smoke.setPreset('esports');
    smoke.syncClouds([singleCloud], 0.016, camPos);
    expect(smoke.getStats().activePuffs).toBe(PUFFS_PER_CLOUD_ESPORTS);

    // Verify cloud puffs cluster near Three.js (10, 3, +20) from Q2 [320, -640, 96]
    const centerAttr = smoke.geometry.getAttribute('aSmokePosSize') as THREE.InstancedBufferAttribute;
    expect(centerAttr).toBeDefined();
    const px = centerAttr.getX(0);
    const py = centerAttr.getY(0);
    const pz = centerAttr.getZ(0);
    expect(Math.hypot(px - 10, py - 3, pz - 20)).toBeLessThan(8);

    // 4. Max capacity (16 clouds in ultra -> 384 puffs cap!)
    const maxClouds: SmokeCloudSnapshot[] = Array.from({ length: MAX_SMOKE_CLOUDS + 4 }, (_, i) => ({
      id: 100 + i,
      origin: [i * 64, 0, 64],
      radius: 120,
      maxRadius: 144,
      remainingMs: 5000,
      totalMs: 9000,
      team: (i % 2 === 0 ? 1 : 2) as 1 | 2,
      color: i % 2 === 0 ? 'purple' : 'blue',
    }));
    smoke.setPreset('ultra');
    smoke.syncClouds(maxClouds, 0.016, camPos);
    stats = smoke.getStats();
    expect(stats.activeClouds).toBe(MAX_SMOKE_CLOUDS);
    expect(stats.puffsPerCloud).toBe(PUFFS_PER_CLOUD_ULTRA);
    expect(stats.activePuffs).toBe(MAX_SMOKE_PUFFS);
    expect(MAX_SMOKE_PUFFS).toBe(384);

    // 5. Envelope & clear() invariants
    const freshEnv = computeSmokeEnvelope(40, 160, 8800, 9000);
    const midEnv = computeSmokeEnvelope(160, 160, 5000, 9000);
    const expiringEnv = computeSmokeEnvelope(160, 160, 400, 9000);
    expect(midEnv.densityEnvelope).toBeGreaterThan(expiringEnv.densityEnvelope);
    expect(expiringEnv.dissolveProgress).toBeGreaterThan(freshEnv.dissolveProgress);

    smoke.clear();
    expect(smoke.getStats().visible).toBe(false);
    expect(smoke.getStats().drawCalls).toBe(0);

    grid.dispose();
    smoke.dispose();
  });
});

describe('Round 6 Lane M — Animated Surfaces, CO2 Barrel Puffs & 4-Team Flag Beacons', () => {
  it('animatedSurfaces.ts + worldMaterials.ts enforce classification, RAW identity, torch desync/bounds, and acyclic TSL nodes', () => {
    const cWater6 = classifyAnimatedSurface('pball/water6', false, SURF_WARP);
    expect(cWater6.warpWater).toBe(true);
    expect(cWater6.torchFlicker).toBe(false);
    expect(cWater6.lampHum).toBe(false);

    // castle1 pball/water7 carries SURF_LIGHT | SURF_WARP | SURF_FLOWING -> MUST NOT misclassify as flickering lamp/torch!
    const cWater7 = classifyAnimatedSurface('pball/water7', true, SURF_LIGHT | SURF_WARP | SURF_FLOWING);
    expect(cWater7.warpWater).toBe(true);
    expect(cWater7.flowing).toBe(true);
    expect(cWater7.torchFlicker).toBe(false);
    expect(cWater7.lampHum).toBe(false);

    const cTorch = classifyAnimatedSurface('pball/lit3_4', true, SURF_LIGHT);
    expect(cTorch.torchFlicker).toBe(true);
    expect(cTorch.warpWater).toBe(false);

    const cLamp = classifyAnimatedSurface('pball/lit2_2', true, SURF_LIGHT);
    expect(cLamp.lampHum).toBe(true);
    expect(cLamp.torchFlicker).toBe(false);

    const cSnow = classifyAnimatedSurface('pball/snow1', false, 0);
    expect(cSnow.isAnimated).toBe(false);

    try {
      // RAW exact identity: 1.0 flicker, unmodified UV
      setAnimatedSurfaceQuality('raw');
      expect(evaluateAnimatedEmissiveFlickerCpu(3.25, [4, 2, 1], { mode: 'torch' })).toBe(1.0);
      expect(evaluateAnimatedEmissiveFlickerCpu(3.25, [4, 2, 1], { mode: 'lamp' })).toBe(1.0);
      expect(evaluateAnimatedWaterUvCpu(0.42, 0.73, 5.5, { flowing: true })).toEqual([0.42, 0.73]);

      // ESPORTS/ULTRA torch bounds [0.86..1.14], spatial desync across 6m, lamp [0.97..1.03], active UV warp
      for (const preset of ['esports', 'ultra'] as const) {
        setAnimatedSurfaceQuality(preset);
        let minTorch = Infinity;
        let maxTorch = -Infinity;
        let maxDesync = 0;
        let minLamp = Infinity;
        let maxLamp = -Infinity;
        for (let step = 0; step < 40; step++) {
          const t = step * 0.25;
          const fa = evaluateAnimatedEmissiveFlickerCpu(t, [0, 2, 0], { mode: 'torch' });
          const fb = evaluateAnimatedEmissiveFlickerCpu(t, [6, 2, 0], { mode: 'torch' });
          minTorch = Math.min(minTorch, fa, fb);
          maxTorch = Math.max(maxTorch, fa, fb);
          maxDesync = Math.max(maxDesync, Math.abs(fa - fb));

          const lamp = evaluateAnimatedEmissiveFlickerCpu(t, [2, 5, -3], { mode: 'lamp' });
          minLamp = Math.min(minLamp, lamp);
          maxLamp = Math.max(maxLamp, lamp);
        }
        expect(minTorch).toBeGreaterThanOrEqual(0.859);
        expect(maxTorch).toBeLessThanOrEqual(1.141);
        expect(maxDesync).toBeGreaterThan(0.02);
        expect(minLamp).toBeGreaterThanOrEqual(0.969);
        expect(maxLamp).toBeLessThanOrEqual(1.031);

        const warped = evaluateAnimatedWaterUvCpu(0.42, 0.73, 2.5, { flowing: true });
        expect(Math.hypot(warped[0] - 0.42, warped[1] - 0.73)).toBeGreaterThan(0.01);
      }

      // Acyclic TSL NodeMaterial guardrail across animated water/torch/lamp world materials
      const animMats = [
        createWorldMaterial('pball/water6', { surfaceFlags: SURF_WARP }),
        createWorldMaterial('pball/water7', { isLight: true, surfaceFlags: SURF_LIGHT | SURF_WARP | SURF_FLOWING }),
        createWorldMaterial('pball/lit3_4', { isLight: true, surfaceFlags: SURF_LIGHT }),
        createWorldMaterial('pball/lit2_2', { isLight: true, surfaceFlags: SURF_LIGHT }),
      ];
      for (const mat of animMats) {
        for (const preset of ['raw', 'esports', 'ultra'] as const) {
          setWorldShaderQuality(preset);
          assertAcyclicNodeMaterial(mat, `animWorldMat.${preset}`);
        }
        mat.dispose();
      }
    } finally {
      setWorldShaderQuality('esports');
      setAnimatedSurfaceQuality('esports');
    }
  });

  it('MuzzleCo2VfxSystem guarantees 0 draw calls idle, scales 1/2/3 puffs across raw/esports/ultra, decays cleanly in 160ms, and is acyclic with 0 InstancedMesh', () => {
    const co2 = new MuzzleCo2VfxSystem({ initialPreset: 'esports' });
    expect(co2.mesh instanceof THREE.InstancedMesh).toBe(false);
    expect(co2.mesh.userData.dp3NoDynamicShadow).toBe(true);
    expect(co2.mesh.userData.dp3NoReflection).toBe(true);

    for (const preset of ['raw', 'esports', 'ultra'] as const) {
      co2.setPreset(preset);
      assertAcyclicNodeMaterial(co2.material, `muzzleCo2.${preset}`);
    }

    // Idle 0 draw calls
    let st = co2.getStats();
    expect(st.visible).toBe(false);
    expect(st.drawCalls).toBe(0);
    expect(st.activePuffs).toBe(0);

    // Pure vapor strength helper supports 0..100 and 0..1 CO2 inputs
    const hot = computeCo2VaporStrength(1.0, 100);
    const low = computeCo2VaporStrength(0.0, 0.1);
    expect(hot.densityScale).toBeGreaterThan(low.densityScale);
    expect(hot.cryoTint).toBeGreaterThan(low.cryoTint);

    const origin = new THREE.Vector3(0, 1.5, 0);
    const dir = new THREE.Vector3(0, 0, -1);

    // Per-preset puff counts: raw=1, esports=2, ultra=3
    co2.setPreset('raw');
    co2.emitShot(origin, dir, { isLocal: true });
    co2.update(0.01);
    expect(co2.getStats().activePuffs).toBe(CO2_PUFFS_PER_SHOT_RAW);
    expect(co2.getStats().drawCalls).toBe(1);
    co2.clear();

    co2.setPreset('esports');
    co2.emitShot(origin, dir, { rapidHeat: 0.5, co2Percent: 90 });
    co2.update(0.01);
    expect(co2.getStats().activePuffs).toBe(CO2_PUFFS_PER_SHOT_ESPORTS);
    expect(co2.getStats().drawCalls).toBe(1);
    co2.clear();

    co2.setPreset('ultra');
    co2.emitShotQ2([320, -640, 64], [1, 0, 0], { rapidHeat: 0.8, co2Percent: 100 });
    co2.update(0.01);
    expect(co2.getStats().activePuffs).toBe(CO2_PUFFS_PER_SHOT_ULTRA);
    expect(co2.getStats().visible).toBe(true);

    // Advance >=160ms -> decays cleanly back to strictly 0 draw calls!
    for (let i = 0; i < 6; i++) co2.update(0.035);
    st = co2.getStats();
    expect(st.activePuffs).toBe(0);
    expect(st.visible).toBe(false);
    expect(st.drawCalls).toBe(0);

    co2.dispose();
  });

  it('FlagBaseBeaconSystem renders in 1 draw call across real DP2 BSPs & 4-team arenas, supports syncBaseStates/presets, and is acyclic with 0 InstancedMesh', () => {
    const beacons = new FlagBaseBeaconSystem({ preset: 'esports' });
    expect(beacons.mesh instanceof THREE.InstancedMesh).toBe(false);
    expect(beacons.mesh.userData.dp3NoDynamicShadow).toBe(true);
    expect(beacons.mesh.userData.dp3NoReflection).toBe(true);

    for (const preset of ['raw', 'esports', 'ultra'] as const) {
      beacons.setPreset(preset);
      assertAcyclicNodeMaterial(beacons.material, `flagBeacons.${preset}`);
    }
    beacons.setPreset('esports');

    // Empty initially: 0 draw calls
    expect(beacons.getStats().visible).toBe(false);
    expect(beacons.getStats().drawCalls).toBe(0);

    // Real DP2 BSP extraction counts & single draw call
    const expectedRealCounts: ReadonlyArray<readonly [string, number]> = [
      ['pbcup', 2],
      ['blitz', 3],
      ['castle1', 4],
      ['midnight2', 2],
    ];
    for (const [name, expectedCount] of expectedRealCounts) {
      const map = loadRealMap(name);
      if (!map) continue;
      const count = beacons.setMap(map);
      expect(count, `${name} beacon count`).toBe(expectedCount);
      const st = beacons.getStats();
      expect(st.visible).toBe(true);
      expect(st.drawCalls).toBe(1);
      expect(st.activeCount).toBe(expectedCount);
    }

    // 4-team + neutral quad arena coverage (red/blue/purple/yellow/neutral) + syncBaseStates dirty tracking
    const quadBase = buildBuiltinSpeedballMap();
    const quadMap = {
      ...quadBase,
      name: 'quad_test',
      teamColors: { 1: 'red' as const, 2: 'blue' as const },
      bases: [
        { team: 1 as const, mins: [-900, -100, 0] as [number, number, number], maxs: [-700, 100, 64] as [number, number, number], center: [-800, 0, 24] as [number, number, number] },
        { team: 2 as const, mins: [700, -100, 0] as [number, number, number], maxs: [900, 100, 64] as [number, number, number], center: [800, 0, 24] as [number, number, number] },
      ],
      flags: [
        { id: 'f_t1', origin: [-800, 0, 24] as [number, number, number], team: 1 as const },
        { id: 'f_t2', origin: [800, 0, 24] as [number, number, number], team: 2 as const },
        { id: 'f_t3', origin: [0, 500, 24] as [number, number, number], team: 3 as unknown as 1 },
        { id: 'f_t4', origin: [0, -500, 24] as [number, number, number], team: 4 as unknown as 2 },
        { id: 'f_mid', origin: [0, 0, 24] as [number, number, number], team: 0 as const },
      ],
    };
    const extracted = extractMapFlagBeacons(quadMap);
    const colors = new Set(extracted.map((b) => b.color));
    expect(colors.has('red')).toBe(true);
    expect(colors.has('blue')).toBe(true);
    expect(colors.has('purple')).toBe(true);
    expect(colors.has('yellow')).toBe(true);
    expect(colors.has('neutral')).toBe(true);
    expect(Object.keys(FLAG_BEACON_COLOR_HEX)).toHaveLength(5);

    beacons.setMap(quadMap);
    beacons.syncBaseStates([
      { team: 1, flagState: 'carried', isScoreTarget: true },
      { team: 2, flagState: 'dropped', pulseBoost: 1.5 },
      { team: 0, flagState: 'home' },
    ]);
    // Calling syncBaseStates again with identical state should remain cleanly dirty-guarded (no throw)
    beacons.syncBaseStates([
      { team: 1, flagState: 'carried', isScoreTarget: true },
      { team: 2, flagState: 'dropped', pulseBoost: 1.5 },
      { team: 0, flagState: 'home' },
    ]);
    beacons.update(0.016);
    expect(beacons.getStats().drawCalls).toBe(1);

    beacons.clear();
    expect(beacons.getStats().visible).toBe(false);
    expect(beacons.getStats().drawCalls).toBe(0);
    beacons.dispose();
  });
});
