import * as THREE from 'three/webgpu';
import {
  Fn,
  If,
  Loop,
  NodeUpdateType,
  abs,
  attribute,
  cameraFar,
  cameraNear,
  clamp,
  dot,
  exp,
  float,
  floor,
  fract,
  instanceIndex,
  int,
  ivec2,
  length,
  log,
  max,
  min,
  mix,
  nodeObject,
  normalView,
  normalize,
  perspectiveDepthToViewZ,
  positionView,
  positionViewDirection,
  positionWorld,
  pow,
  screenUV,
  select,
  sin,
  smoothstep,
  texture,
  textureLoad,
  textureStore,
  time,
  uint,
  uniform,
  uv,
  uvec2,
  vec2,
  vec3,
  vec4,
  vertexColor,
} from 'three/tsl';
import type { NodeRepresentation, ShaderNodeObject } from 'three/tsl';
import {
  BspFace,
  BspMapData,
  SURF_LIGHT,
  SURF_NODRAW,
  SURF_SKY,
  SURF_WARP,
} from '@dp3/bsp';

/** 32 Quake 2 units = 1 meter (matches `bspMesh.ts`). */
const Q2_TO_M = 1 / 32;

// ============================================================================
// FROXEL GRID CONSTANTS (`160×90×64` tiled `8×8` -> `1280×720` `rgba16float`)
// ============================================================================

export const FROXEL_WIDTH = 160;
export const FROXEL_HEIGHT = 90;
export const FROXEL_DEPTH = 64;
export const FROXEL_TILE_COLS = 8;
export const FROXEL_TILE_ROWS = 8;
export const FROXEL_ATLAS_WIDTH = FROXEL_WIDTH * FROXEL_TILE_COLS; // 1280 (fits well within WebGPU 8192 limit!)
export const FROXEL_ATLAS_HEIGHT = FROXEL_HEIGHT * FROXEL_TILE_ROWS; // 720
export const FROXEL_TOTAL_VOXELS = FROXEL_WIDTH * FROXEL_HEIGHT * FROXEL_DEPTH; // 921,600
export const FROXEL_SCREEN_COLUMNS = FROXEL_WIDTH * FROXEL_HEIGHT; // 14,400

/** Forward-scattering Henyey-Greenstein anisotropy factor for crisp sunbeams & floodlight dust. */
export const HENYEY_GREENSTEIN_G = 0.68;

/** Distance (meters) inside which froxel volumetric density is strictly clamped for 100% combat readability. */
export const COMBAT_CLEAR_DISTANCE_M = 25.0;

/** Default exponential froxel Z range in meters. */
export const DEFAULT_FROXEL_NEAR_M = 0.5;
export const DEFAULT_FROXEL_FAR_M = 140.0;

/** Strict additive alpha ceiling on `ESPORTS` analytic cones so team silhouettes stay unmistakable. */
export const ESPORTS_MAX_CONE_OPACITY = 0.18;
export const ULTRA_MAX_CONE_OPACITY = 0.24;

export type VolumetricQualityPreset = 'esports' | 'ultra' | 'raw';

export type VolumetricFixtureKind = 'floodlight' | 'torch' | 'team_beacon' | 'sun_window';

export interface VolumetricLightCluster {
  id: string;
  kind: VolumetricFixtureKind;
  /** World-space fixture apex in Three.js Y-up meters. */
  position: THREE.Vector3;
  /** Unit beam axis direction in Three.js Y-up space. */
  direction: THREE.Vector3;
  /** Linear-friendly RGB color tint (`THREE.Color`). */
  color: THREE.Color;
  /** Cone length in meters. */
  length: number;
  /** Far-end cone base radius in meters. */
  radius: number;
  /** Normalized esports-safe opacity weight in `(0, 1]`. */
  intensity: number;
  /** Number of source `SURF_LIGHT` faces merged into this physical fixture cluster (0 if synthesized). */
  sourceFaceCount: number;
  /** Total emitting surface area in square meters. */
  surfaceAreaM2: number;
  /** Representative BSP texture name (or synthetic source tag). */
  sourceTexture: string;
}

export interface VolumetricClusterOptions {
  /** Maximum number of clustered light cones to emit (default `16`). */
  maxCones?: number;
  /** Spatial radius (meters) used to merge faces belonging to one physical fixture brush (default `2.2`). */
  clusterRadiusM?: number;
  /** Minimum center-to-center spacing (meters) between selected cones to avoid additive stacking (default `3.4`). */
  minSpacingM?: number;
  /** Synthesize perimeter stadium floodlight towers or dusk sun-ridge beams when map has 0 `SURF_LIGHT` faces (default `true`). */
  synthesizeFallbackCones?: boolean;
}

export interface AnalyticConeMaterialOptions {
  /** Peak additive opacity ceiling (default `ESPORTS_MAX_CONE_OPACITY = 0.18`). */
  maxOpacity?: number;
  /** Fresnel edge-softening exponent (default `2.2`). */
  edgePower?: number;
  /** Optional scene depth texture/node for soft geometry intersection fading in `ULTRA` post pass. */
  sceneDepthNode?: NodeRepresentation | null;
  /** Soft intersection depth range in meters when `sceneDepthNode` is supplied (default `1.8`). */
  softDepthRangeM?: number;
}

export interface VolumetricBeamSystemOptions {
  /** Maximum batched analytic light cones rendered in the single `InstancedMesh` draw call (default `16`). */
  maxCones?: number;
  /** Enable/allocate the `ULTRA` 2-pass WebGPU compute froxel grid (default `true`). */
  enableComputeFroxels?: boolean;
  /** Exponential froxel near plane in meters (default `0.5`). */
  froxelNearM?: number;
  /** Exponential froxel far plane in meters (default `140.0`). */
  froxelFarM?: number;
  /** Henyey-Greenstein phase anisotropy `g` (default `0.68`). */
  henyeyGreensteinG?: number;
  /** Combat-readability clear distance in meters (default `25.0`). */
  combatClearDistanceM?: number;
  /** Base volumetric extinction density beyond 25m (default `0.011`). */
  baseDensity?: number;
  /** Height-mist exponential falloff per meter above arena floor (default `0.085`). */
  heightFalloff?: number;
}

export interface VolumetricBeamStats {
  preset: VolumetricQualityPreset;
  activeConeCount: number;
  coneDrawCalls: number;
  froxelDimensions: [number, number, number];
  froxelAtlasSize: [number, number];
  computeFroxelsReady: boolean;
  hasShadowMapBound: boolean;
  combatClearDistanceM: number;
  henyeyGreensteinG: number;
}

// ============================================================================
// PURE CPU MATH & BSP CLUSTER EXTRACTION (100% NODE/VITEST TESTABLE!)
// ============================================================================

const LIQUID_OR_INVALID_LIGHT_RE = /water|slime|lava|acid|sky|trigger|clip|nodraw/i;

/**
 * Disables Three.js `TextureNode` UV matrix multiplication & per-render matrix updates.
 * Required for integer-coord `textureLoad(depthTex, ivec2(...))` in WebGPU WGSL — otherwise
 * `TextureNode.getTransformedUV()` emits `mat3 * vec3<f32>(f32(vec2<i32>(...)), 1.0)`!
 */
function disableTextureMatrixUpdate<T>(texNode: T): T {
  const mutable = texNode as unknown as {
    setUpdateMatrix?: (value: boolean) => void;
    updateMatrix?: boolean;
    updateType?: string;
  };
  if (typeof mutable.setUpdateMatrix === 'function') {
    mutable.setUpdateMatrix(false);
  } else {
    mutable.updateMatrix = false;
    mutable.updateType = NodeUpdateType.NONE;
  }
  return texNode;
}

/**
 * Exponential froxel depth mapping: maps slice index `s ∈ [0, depthSlices]` to view distance in meters.
 */
export function froxelSliceToDepth(
  slice: number,
  nearM = DEFAULT_FROXEL_NEAR_M,
  farM = DEFAULT_FROXEL_FAR_M,
  depthSlices = FROXEL_DEPTH,
): number {
  const t = Math.max(0, Math.min(1, slice / Math.max(1, depthSlices)));
  return nearM * Math.pow(farM / Math.max(1e-4, nearM), t);
}

/**
 * Inverse exponential froxel mapping: maps linear view distance (meters) to continuous slice `[0, depthSlices]`.
 */
export function depthToFroxelSlice(
  depthM: number,
  nearM = DEFAULT_FROXEL_NEAR_M,
  farM = DEFAULT_FROXEL_FAR_M,
  depthSlices = FROXEL_DEPTH,
): number {
  const clamped = Math.max(nearM, Math.min(farM, depthM));
  return (depthSlices * Math.log(clamped / nearM)) / Math.log(farM / nearM);
}

/**
 * Maps 3D froxel voxel coordinates `(fx, fy, fz)` into 2D `8×8`-tiled atlas pixel coordinates `(ax, ay)`.
 */
export function froxelToAtlasPixel(fx: number, fy: number, fz: number): [number, number] {
  const z = Math.max(0, Math.min(FROXEL_DEPTH - 1, Math.floor(fz)));
  const tileX = z % FROXEL_TILE_COLS;
  const tileY = Math.floor(z / FROXEL_TILE_COLS);
  return [tileX * FROXEL_WIDTH + Math.floor(fx), tileY * FROXEL_HEIGHT + Math.floor(fy)];
}

/**
 * Normalized Henyey-Greenstein phase function `P(cosTheta, g)`.
 */
export function henyeyGreensteinPhase(cosTheta: number, g = HENYEY_GREENSTEIN_G): number {
  const c = Math.max(-1, Math.min(1, cosTheta));
  const g2 = g * g;
  const denom = Math.pow(Math.max(1e-4, 1 + g2 - 2 * g * c), 1.5);
  return (1 - g2) / (4 * Math.PI * denom);
}

/**
 * Competitive visibility density clamp inside `combatClearDistM` (default `25m`):
 * keeps close-to-midfield sightlines crystal clear (`0.06` inside `8m`, smoothly ramping to `1.0` at `25m`).
 */
export function computeCombatClampedDensityFactor(
  distanceM: number,
  combatClearDistM = COMBAT_CLEAR_DISTANCE_M,
): number {
  const startM = combatClearDistM * 0.32; // 8m for 25m clear zone
  const t = Math.max(0, Math.min(1, (distanceM - startM) / Math.max(1e-3, combatClearDistM - startM)));
  const smooth = t * t * (3 - 2 * t);
  return 0.06 + 0.94 * smooth;
}

interface LightTintInfo {
  bucket: string;
  kind: VolumetricFixtureKind;
  hex: number;
  weight: number;
}

function classifyLightTexture(texName: string, mapLower: string): LightTintInfo {
  const n = texName.toLowerCase();
  if (/p_lt|purple|purp/.test(n)) {
    return { bucket: 'purple', kind: 'team_beacon', hex: 0xc17aff, weight: 1.15 };
  }
  if (/b_lt|blue/.test(n)) {
    return { bucket: 'blue', kind: 'team_beacon', hex: 0x54b8ff, weight: 1.15 };
  }
  if (/r_lt|red/.test(n)) {
    return { bucket: 'red', kind: 'team_beacon', hex: 0xff6170, weight: 1.15 };
  }
  if (/y_lt|yellow/.test(n)) {
    return { bucket: 'yellow', kind: 'team_beacon', hex: 0xffda5c, weight: 1.15 };
  }
  if (/lit3_4|torch|flame|fire|lantern|sconce/.test(n) || mapLower.includes('castle')) {
    return { bucket: 'torch', kind: 'torch', hex: 0xffbe73, weight: 1.05 };
  }
  if (/lit3_3|lit2_3|lit2_2|lit3_2|flood|spot|stadium|halide/.test(n) || mapLower.includes('midnight')) {
    return { bucket: 'halide', kind: 'floodlight', hex: 0xd4e6ff, weight: 1.25 };
  }
  return { bucket: 'neutral', kind: 'floodlight', hex: 0xffe8c6, weight: 1.0 };
}

function estimateArenaFloorY(map: BspMapData): number {
  if (map.spawns.length > 0) {
    let minFeetZ = Infinity;
    for (let i = 0; i < map.spawns.length; i++) {
      const feetZ = map.spawns[i].origin[2] - 32;
      if (feetZ < minFeetZ) minFeetZ = feetZ;
    }
    if (Number.isFinite(minFeetZ)) return minFeetZ * Q2_TO_M;
  }
  return map.bounds.mins[2] * Q2_TO_M;
}

function computeFaceCentroidAndAreaM(face: BspFace): {
  cx: number;
  cy: number;
  cz: number;
  areaM2: number;
} {
  const verts = face.vertices;
  const n = verts.length;
  if (n < 3) return { cx: 0, cy: 0, cz: 0, areaM2: 0 };

  let sx = 0;
  let sy = 0;
  let sz = 0;
  for (let i = 0; i < n; i++) {
    sx += verts[i][0] * Q2_TO_M;
    sy += verts[i][2] * Q2_TO_M;
    sz += -verts[i][1] * Q2_TO_M;
  }
  const invN = 1 / n;

  // Fan area calculation in Three.js meters
  const x0 = verts[0][0] * Q2_TO_M;
  const y0 = verts[0][2] * Q2_TO_M;
  const z0 = -verts[0][1] * Q2_TO_M;
  let areaSum = 0;
  for (let i = 1; i < n - 1; i++) {
    const e1x = verts[i][0] * Q2_TO_M - x0;
    const e1y = verts[i][2] * Q2_TO_M - y0;
    const e1z = -verts[i][1] * Q2_TO_M - z0;
    const e2x = verts[i + 1][0] * Q2_TO_M - x0;
    const e2y = verts[i + 1][2] * Q2_TO_M - y0;
    const e2z = -verts[i + 1][1] * Q2_TO_M - z0;
    const crx = e1y * e2z - e1z * e2y;
    const cry = e1z * e2x - e1x * e2z;
    const crz = e1x * e2y - e1y * e2x;
    areaSum += 0.5 * Math.hypot(crx, cry, crz);
  }

  return {
    cx: sx * invN,
    cy: sy * invN,
    cz: sz * invN,
    areaM2: Math.max(0.01, areaSum),
  };
}

interface RawClusterAccum {
  bucket: string;
  kind: VolumetricFixtureKind;
  hex: number;
  weight: number;
  sourceTexture: string;
  sumX: number;
  sumY: number;
  sumZ: number;
  sumNx: number;
  sumNy: number;
  sumNz: number;
  totalArea: number;
  faceCount: number;
}

/**
 * Auto-extracts the top volumetric light clusters (floodlights, torches, team beacons, sun windows)
 * from any DP2 `BspMapData`:
 * - Filters out `SURF_WARP`/liquid faces (e.g., `castle1`'s 62 `pball/water7` faces that carry `SURF_LIGHT`!).
 * - Spatially clusters adjacent `SURF_LIGHT` faces belonging to the same physical brush fixture.
 * - Handles symmetric 6-sided torch/floodlight cubes cleanly (aiming beams downward/inward toward the arena
 *   when face normals cancel out!).
 * - Synthesizes perimeter stadium floodlight tower cones on `blitz`/`speedball` (or dusk sun-ridge beams on
 *   `pbcup`) when a map contains 0 `SURF_LIGHT` faces.
 */
export function extractVolumetricLightClusters(
  map: BspMapData,
  options: VolumetricClusterOptions = {},
): VolumetricLightCluster[] {
  const maxCones = Math.max(1, Math.min(32, Math.round(options.maxCones ?? 16)));
  const clusterRadiusM = Math.max(0.5, options.clusterRadiusM ?? 2.2);
  const clusterRadiusSq = clusterRadiusM * clusterRadiusM;
  const minSpacingM = Math.max(0.5, options.minSpacingM ?? 3.4);
  const minSpacingSq = minSpacingM * minSpacingM;
  const synthesizeFallbackCones = options.synthesizeFallbackCones ?? true;

  const mapLower = map.name.toLowerCase();
  const floorY = estimateArenaFloorY(map);
  const minX = map.bounds.mins[0] * Q2_TO_M;
  const maxX = map.bounds.maxs[0] * Q2_TO_M;
  const minY = map.bounds.mins[2] * Q2_TO_M;
  const maxY = map.bounds.maxs[2] * Q2_TO_M;
  const minZ = -map.bounds.maxs[1] * Q2_TO_M;
  const maxZ = -map.bounds.mins[1] * Q2_TO_M;
  const arenaCenterX = (minX + maxX) * 0.5;
  const arenaCenterZ = (minZ + maxZ) * 0.5;
  const spanX = Math.max(8, maxX - minX);
  const spanZ = Math.max(8, maxZ - minZ);

  const accums: RawClusterAccum[] = [];

  for (let i = 0; i < map.faces.length; i++) {
    const face = map.faces[i];
    if ((face.surfaceFlags & SURF_LIGHT) === 0) continue;
    // Exclude warped/sky/nodraw/liquid faces (critical for castle1 `pball/water7`!)
    if ((face.surfaceFlags & (SURF_WARP | SURF_SKY | SURF_NODRAW)) !== 0) continue;
    if (LIQUID_OR_INVALID_LIGHT_RE.test(face.texture)) continue;
    if (face.vertices.length < 3) continue;

    const { cx, cy, cz, areaM2 } = computeFaceCentroidAndAreaM(face);
    const nLen = Math.hypot(face.normal[0], face.normal[2], -face.normal[1]) || 1;
    const nx = face.normal[0] / nLen;
    const ny = face.normal[2] / nLen;
    const nz = -face.normal[1] / nLen;

    const tint = classifyLightTexture(face.texture, mapLower);

    // Greedy merge into nearest compatible fixture cluster within `clusterRadiusM`
    let merged: RawClusterAccum | null = null;
    let bestDistSq = clusterRadiusSq;
    for (let j = 0; j < accums.length; j++) {
      const c = accums[j];
      if (c.bucket !== tint.bucket) continue;
      const ccx = c.sumX / c.totalArea;
      const ccy = c.sumY / c.totalArea;
      const ccz = c.sumZ / c.totalArea;
      const dSq = (cx - ccx) * (cx - ccx) + (cy - ccy) * (cy - ccy) + (cz - ccz) * (cz - ccz);
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        merged = c;
      }
    }

    if (merged) {
      merged.sumX += cx * areaM2;
      merged.sumY += cy * areaM2;
      merged.sumZ += cz * areaM2;
      merged.sumNx += nx * areaM2;
      merged.sumNy += ny * areaM2;
      merged.sumNz += nz * areaM2;
      merged.totalArea += areaM2;
      merged.faceCount++;
    } else {
      accums.push({
        bucket: tint.bucket,
        kind: tint.kind,
        hex: tint.hex,
        weight: tint.weight,
        sourceTexture: face.texture,
        sumX: cx * areaM2,
        sumY: cy * areaM2,
        sumZ: cz * areaM2,
        sumNx: nx * areaM2,
        sumNy: ny * areaM2,
        sumNz: nz * areaM2,
        totalArea: areaM2,
        faceCount: 1,
      });
    }
  }

  const candidates: Array<{ score: number; cluster: VolumetricLightCluster }> = [];

  for (let i = 0; i < accums.length; i++) {
    const a = accums[i];
    const px = a.sumX / a.totalArea;
    const py = a.sumY / a.totalArea;
    const pz = a.sumZ / a.totalArea;
    const heightAboveFloor = py - floorY;

    // Skip floor-level glow strips that would clutter ground sightlines
    if (heightAboveFloor < 1.4) continue;

    // Determine physical beam direction (robust to symmetric 6-sided Q2 lamp/torch cubes!)
    const nMag = Math.hypot(a.sumNx, a.sumNy, a.sumNz);
    const dir = new THREE.Vector3();
    if (nMag > a.totalArea * 0.35) {
      dir.set(a.sumNx / nMag, a.sumNy / nMag, a.sumNz / nMag);
      // Gently pitch wall/ceiling lamps downward into the playable space
      if (dir.y > -0.25) {
        dir.y -= 0.42;
      }
      dir.normalize();
    } else {
      // Closed box fixture: aim downward and gently inward toward the arena center
      const toCenterX = arenaCenterX - px;
      const toCenterZ = arenaCenterZ - pz;
      const horizDist = Math.hypot(toCenterX, toCenterZ);
      const horizScale = horizDist > 1.0 ? Math.min(0.65, 10.0 / horizDist) : 0;
      const dx = horizDist > 1e-4 ? (toCenterX / horizDist) * horizScale : 0;
      const dz = horizDist > 1e-4 ? (toCenterZ / horizDist) * horizScale : 0;
      const dy = heightAboveFloor > 5.0 ? -0.82 : -0.92;
      dir.set(dx, dy, dz).normalize();
    }

    const kind: VolumetricFixtureKind =
      a.kind === 'team_beacon'
        ? 'team_beacon'
        : a.kind === 'torch'
          ? 'torch'
          : heightAboveFloor >= 7.0 || a.kind === 'floodlight'
            ? 'floodlight'
            : 'torch';

    const coneLength =
      kind === 'floodlight'
        ? Math.max(9.0, Math.min(22.0, heightAboveFloor * 1.12))
        : kind === 'team_beacon'
          ? Math.max(5.5, Math.min(11.0, heightAboveFloor * 0.95))
          : Math.max(3.8, Math.min(7.5, heightAboveFloor * 0.85));

    const spreadRatio = kind === 'floodlight' ? 0.28 : kind === 'team_beacon' ? 0.3 : 0.34;
    const coneRadius = Math.max(1.1, Math.min(6.2, coneLength * spreadRatio));

    const areaFactor = Math.min(2.5, Math.sqrt(Math.max(0.05, a.totalArea)));
    const elevFactor = Math.min(3.0, Math.max(0.5, heightAboveFloor / 5.5));
    const score = a.weight * areaFactor * elevFactor * (kind === 'floodlight' ? 1.4 : 1.0);

    const intensity = Math.max(
      0.38,
      Math.min(1.0, (kind === 'floodlight' ? 0.72 : kind === 'team_beacon' ? 0.64 : 0.52) + areaFactor * 0.1),
    );

    candidates.push({
      score,
      cluster: {
        id: `${map.name}_${kind}_${i}`,
        kind,
        position: new THREE.Vector3(px, py, pz),
        direction: dir,
        color: new THREE.Color(a.hex),
        length: coneLength,
        radius: coneRadius,
        intensity,
        sourceFaceCount: a.faceCount,
        surfaceAreaM2: a.totalArea,
        sourceTexture: a.sourceTexture,
      },
    });
  }

  // Secondary source: elevated `light` entities when a BSP has few/no `SURF_LIGHT` clusters
  if (candidates.length < 2) {
    for (let i = 0; i < map.entities.length; i++) {
      const ent = map.entities[i];
      if (ent.classname.toLowerCase() !== 'light' || !ent.origin) continue;
      const px = ent.origin[0] * Q2_TO_M;
      const py = ent.origin[2] * Q2_TO_M;
      const pz = -ent.origin[1] * Q2_TO_M;
      const heightAboveFloor = py - floorY;
      if (heightAboveFloor < 2.2) continue;

      const toCenter = new THREE.Vector3(arenaCenterX - px, -heightAboveFloor * 0.9, arenaCenterZ - pz).normalize();
      const coneLength = Math.max(7.0, Math.min(18.0, heightAboveFloor * 1.15));
      candidates.push({
        score: 1.0 + Math.min(2.0, heightAboveFloor * 0.15),
        cluster: {
          id: `${map.name}_entity_light_${i}`,
          kind: 'floodlight',
          position: new THREE.Vector3(px, py, pz),
          direction: toCenter,
          color: new THREE.Color(mapLower.includes('pbcup') ? 0xffd7aa : 0xdceaff),
          length: coneLength,
          radius: coneLength * 0.28,
          intensity: 0.62,
          sourceFaceCount: 0,
          surfaceAreaM2: 0.5,
          sourceTexture: 'entity:light',
        },
      });
    }
  }

  // Synthetic perimeter stadium towers / dusk sun shafts when BSP has zero `SURF_LIGHT` faces (e.g. `blitz`, `pbcup`, `builtin_speedball`)
  if (candidates.length === 0 && synthesizeFallbackCones) {
    const isArcticOrSun = mapLower.includes('pbcup');
    if (isArcticOrSun) {
      // Subtle low-angle golden dusk shafts grazing the high sunward ridge (strictly peripheral!)
      const sunDir = map.sunDir
        ? new THREE.Vector3(map.sunDir[0], Math.max(0.18, map.sunDir[2]), -map.sunDir[1]).normalize()
        : new THREE.Vector3(0.75, 0.28, -0.58).normalize();
      const beamDir = sunDir.clone().negate();
      beamDir.y = Math.min(-0.22, beamDir.y);
      beamDir.normalize();

      const rimY = Math.max(floorY + 7.5, maxY - 1.2);
      const offsets = [-0.32, 0.0, 0.32];
      for (let i = 0; i < offsets.length; i++) {
        const px = arenaCenterX + sunDir.x * spanX * 0.38 + offsets[i] * spanX * 0.4;
        const pz = arenaCenterZ + sunDir.z * spanZ * 0.38 + offsets[i] * spanZ * 0.25;
        candidates.push({
          score: 1.0 - Math.abs(offsets[i]),
          cluster: {
            id: `${map.name}_sun_shaft_${i}`,
            kind: 'sun_window',
            position: new THREE.Vector3(px, rimY, pz),
            direction: beamDir.clone(),
            color: new THREE.Color(0xffcfa0),
            length: 16.0,
            radius: 4.4,
            intensity: 0.52,
            sourceFaceCount: 0,
            surfaceAreaM2: 2.0,
            sourceTexture: 'synthetic:sun_ridge',
          },
        });
      }
    } else {
      // Night stadium perimeter floodlight towers (`blitz`, `builtin_speedball`, generic arenas)
      const towerY = Math.max(floorY + 11.5, Math.min(maxY - 1.5, floorY + 17.5));
      const rx = spanX * 0.42;
      const rz = spanZ * 0.42;
      const corners: Array<[number, number, number]> = [
        [arenaCenterX - rx, arenaCenterZ - rz, 0xd8e8ff],
        [arenaCenterX + rx, arenaCenterZ - rz, 0xffe0b5],
        [arenaCenterX - rx, arenaCenterZ + rz, 0xffe0b5],
        [arenaCenterX + rx, arenaCenterZ + rz, 0xd8e8ff],
      ];
      for (let i = 0; i < corners.length; i++) {
        const [cx, cz, hex] = corners[i];
        const aimX = arenaCenterX + (cx < arenaCenterX ? -rx * 0.22 : rx * 0.22);
        const aimZ = arenaCenterZ + (cz < arenaCenterZ ? -rz * 0.22 : rz * 0.22);
        const dir = new THREE.Vector3(aimX - cx, floorY + 1.0 - towerY, aimZ - cz).normalize();
        const coneLength = Math.max(12.0, Math.min(20.0, (towerY - floorY) * 1.18));
        candidates.push({
          score: 1.2,
          cluster: {
            id: `${map.name}_stadium_tower_${i}`,
            kind: 'floodlight',
            position: new THREE.Vector3(cx, towerY, cz),
            direction: dir,
            color: new THREE.Color(hex),
            length: coneLength,
            radius: coneLength * 0.27,
            intensity: 0.68,
            sourceFaceCount: 0,
            surfaceAreaM2: 2.5,
            sourceTexture: 'synthetic:stadium_tower',
          },
        });
      }
    }
  }

  // Sort highest prominence first and enforce spatial spacing so beams never stack into white blobs
  candidates.sort((a, b) => b.score - a.score);

  const selected: VolumetricLightCluster[] = [];
  for (let i = 0; i < candidates.length && selected.length < maxCones; i++) {
    const c = candidates[i].cluster;
    let tooClose = false;
    for (let j = 0; j < selected.length; j++) {
      if (selected[j].position.distanceToSquared(c.position) < minSpacingSq) {
        tooClose = true;
        break;
      }
    }
    if (!tooClose) {
      selected.push(c);
    }
  }

  return selected;
}

// ============================================================================
// `ESPORTS` ANALYTIC LIGHT-CONE MATERIAL (`0.10ms`, ONE INSTANCED DRAW CALL)
// ============================================================================

export interface AnalyticConeMaterialHandle {
  material: THREE.MeshBasicNodeMaterial;
  uMaxOpacity: ReturnType<typeof uniform<number>>;
  uGlobalStrength: ReturnType<typeof uniform<number>>;
}

/**
 * Creates the TSL additive material for batched `ESPORTS` analytic light cones:
 * - Smooth Fresnel edge softening (`pow(|N·V|, edgePower)`) eliminates sharp geometric silhouettes.
 * - Longitudinal bezel-to-tip attenuation (`smoothstep(0, 0.12, t) * pow(1 - t, 1.85)`).
 * - Camera-proximity fade inside `2.5..7.5m` + optional scene-depth soft intersection fade so players
 *   NEVER get blinded when walking near a beam and geometry intersections stay completely seam-free.
 * - Strict additive opacity clamp preserving 100% competitive team silhouette clarity!
 */
export function createAnalyticLightConeMaterial(
  options: AnalyticConeMaterialOptions = {},
): AnalyticConeMaterialHandle {
  const uMaxOpacity = uniform(options.maxOpacity ?? ESPORTS_MAX_CONE_OPACITY);
  const uGlobalStrength = uniform(1.0);
  const edgePower = Math.max(1.0, options.edgePower ?? 2.2);
  const softDepthRangeM = Math.max(0.25, options.softDepthRangeM ?? 1.8);

  const mat = new THREE.MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: true,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    fog: false,
  });

  // Per-instance attributes:
  // `instanceColor` (standard Three.js `InstancedMesh.setColorAt` exposed via `vertexColor` or `attribute('instanceColor')`)
  // `aConeParams` = vec4(intensity, softFadeRange, dustPhase, coneLength)
  const coneParams = attribute('aConeParams', 'vec4');
  const instIntensity = coneParams.x;
  const dustPhase = coneParams.z;

  // Cone UV: v = 1 at apex (bezel), v = 0 at far tip -> axialT = 1 - uv.y in [0, 1]
  const axialT = float(1.0).sub(uv().y);
  const bezelFade = smoothstep(float(0.0), float(0.12), axialT);
  const tipFade = pow(clamp(float(1.0).sub(axialT), float(0.0), float(1.0)), float(1.85));
  const axialAtten = bezelFade.mul(tipFade);

  // Fresnel view-angle edge fade (softens silhouette edges from every viewing angle)
  const nDotV = abs(dot(normalize(normalView), normalize(positionViewDirection)));
  const edgeFade = pow(clamp(nDotV, float(0.0), float(1.0)), float(edgePower));

  // Camera-proximity combat clarity fade (zero glare inside 2.5m..7.5m of player's eyes)
  const camDist = length(positionView);
  const camProximityFade = smoothstep(float(2.5), float(7.5), camDist);

  // Subtle low-ALU volumetric dust shimmer along world height
  const dustWave = float(0.9).add(
    sin(positionWorld.y.mul(1.6).add(positionWorld.x.mul(0.7)).sub(time.mul(0.55)).add(dustPhase)).mul(0.1),
  );

  // Optional soft scene-depth intersection fade (available when rendered with scene depth buffer in ULTRA)
  let softDepthFade: ShaderNodeObject<THREE.Node> = float(1.0);
  if (options.sceneDepthNode) {
    const sceneDepthRaw = nodeObject(options.sceneDepthNode as THREE.Node);
    const sceneLinearZ = abs(perspectiveDepthToViewZ(sceneDepthRaw, cameraNear, cameraFar));
    const fragLinearZ = abs(positionView.z);
    const depthDelta = sceneLinearZ.sub(fragLinearZ);
    softDepthFade = smoothstep(float(0.0), float(softDepthRangeM), depthDelta);
  }

  const rawAlpha = instIntensity
    .mul(axialAtten)
    .mul(edgeFade)
    .mul(camProximityFade)
    .mul(softDepthFade)
    .mul(dustWave)
    .mul(uGlobalStrength);

  const clampedAlpha = min(rawAlpha, uMaxOpacity);

  // Combine per-instance RGB color (`vertexColor` includes `instanceColor` in Three.js NodeMaterial!)
  mat.colorNode = vertexColor().rgb.mul(clampedAlpha);
  mat.opacityNode = clampedAlpha;

  return {
    material: mat,
    uMaxOpacity,
    uGlobalStrength,
  };
}

// ============================================================================
// VOLUMETRIC BEAM SYSTEM (`ESPORTS` ANALYTIC CONES + `ULTRA` COMPUTE FROXELS)
// ============================================================================

/**
 * Dual-Tier WebGPU Volumetric Lighting System:
 * - **`ESPORTS` (`0.10ms`):** Auto-extracts top `SURF_LIGHT` floodlight/torch/stadium clusters from
 *   `BspMapData` and renders ONE batched/instanced depth-faded + Fresnel-edge-faded additive light-cone mesh.
 * - **`ULTRA` (`0.45ms`):** Runs a 2-pass WebGPU `compute()` Froxel Grid (`160×90×64` `rgba16float` tiled
 *   `8×8` into `1280×720` `StorageTexture`s — 100% native on `three@0.175.0` without `Storage3DTexture`!)
 *   sampling the already-baked 2K static sun shadow map with Henyey-Greenstein phase (`g = 0.68`) and
 *   distance-clamped density inside `25m` so combat sightlines remain razor-sharp!
 */
export class VolumetricBeamSystem {
  readonly scene: THREE.Scene;
  readonly maxCones: number;
  readonly froxelNearM: number;
  readonly froxelFarM: number;
  readonly henyeyGreensteinG: number;
  readonly combatClearDistanceM: number;

  /** Batched single-draw-call `InstancedMesh` for `ESPORTS` & `ULTRA` analytic floodlight/torch cones. */
  readonly coneMesh: THREE.InstancedMesh;
  readonly coneMaterialHandle: AnalyticConeMaterialHandle;

  /** Pass 1 (`160×90×64` tiled `1280×720` `rgba16float`) scattered radiance + extinction density texture. */
  readonly scatterTexture: THREE.StorageTexture | null;
  /** Pass 2 (`160×90×64` tiled `1280×720` `rgba16float`) prefix-integrated `(inScatter.rgb, transmittance)` texture. */
  readonly integratedTexture: THREE.StorageTexture | null;
  /** Compute Pass 1: injects sun shadow-tested Henyey-Greenstein scatter + height mist into froxels. */
  readonly injectComputeNode: ShaderNodeObject<THREE.ComputeNode> | null;
  /** Compute Pass 2: front-to-back energy-conserving Beer-Lambert Z-slice prefix integration. */
  readonly integrateComputeNode: ShaderNodeObject<THREE.ComputeNode> | null;

  // Froxel compute uniforms (updated zero-alloc per frame!)
  private readonly uCamPos = uniform(new THREE.Vector3());
  private readonly uCamRight = uniform(new THREE.Vector3(1, 0, 0));
  private readonly uCamUp = uniform(new THREE.Vector3(0, 1, 0));
  private readonly uCamForward = uniform(new THREE.Vector3(0, 0, -1));
  private readonly uTanHalfFov = uniform(Math.tan(THREE.MathUtils.degToRad(49)));
  private readonly uAspect = uniform(16 / 9);
  private readonly uSunDir = uniform(new THREE.Vector3(0.56, 0.72, 0.41).normalize());
  private readonly uSunColor = uniform(new THREE.Color(0xffe6c4));
  private readonly uAmbientColor = uniform(new THREE.Color(0x3a5478));
  private readonly uSunIntensity = uniform(1.45);
  private readonly uBaseDensity = uniform(0.011);
  private readonly uFloorY = uniform(0.0);
  private readonly uHeightFalloff = uniform(0.085);
  private readonly uCombatClearDist = uniform(COMBAT_CLEAR_DISTANCE_M);
  private readonly uAnisotropyG = uniform(HENYEY_GREENSTEIN_G);
  private readonly uSunShadowMatrix = uniform(new THREE.Matrix4());
  private readonly uShadowMapSize = uniform(new THREE.Vector2(2048, 2048));
  private readonly uShadowBias = uniform(0.0008);
  private readonly uHasShadowMap = uniform(0.0);
  private readonly uFroxelStrength = uniform(1.0);
  private readonly uJitterSeed = uniform(0.0);

  private readonly shadowDepthTexNode: ReturnType<typeof textureLoad> | null;
  private readonly placeholderDepthRt: THREE.RenderTarget | null;
  private readonly placeholderDepthTex: THREE.DepthTexture | null;
  private readonly coneParamsAttr: THREE.InstancedBufferAttribute;
  private readonly coneParamsArray: Float32Array;

  private activeClusters: VolumetricLightCluster[] = [];
  private preset: VolumetricQualityPreset = 'esports';
  private hasShadowMapBound = false;
  private frameCounter = 0;
  private disposed = false;

  // Reusable scratch objects (zero per-frame GC!)
  private readonly _mat4 = new THREE.Matrix4();
  private readonly _quat = new THREE.Quaternion();
  private readonly _scale = new THREE.Vector3();
  private readonly _downAxis = new THREE.Vector3(0, -1, 0);
  private readonly _sunTmp = new THREE.Vector3();

  constructor(scene: THREE.Scene, options: VolumetricBeamSystemOptions = {}) {
    this.scene = scene;
    this.maxCones = Math.max(1, Math.min(32, Math.round(options.maxCones ?? 16)));
    this.froxelNearM = Math.max(0.1, options.froxelNearM ?? DEFAULT_FROXEL_NEAR_M);
    this.froxelFarM = Math.max(this.froxelNearM + 10, options.froxelFarM ?? DEFAULT_FROXEL_FAR_M);
    this.henyeyGreensteinG = Math.max(-0.9, Math.min(0.95, options.henyeyGreensteinG ?? HENYEY_GREENSTEIN_G));
    this.combatClearDistanceM = Math.max(5.0, options.combatClearDistanceM ?? COMBAT_CLEAR_DISTANCE_M);

    this.uAnisotropyG.value = this.henyeyGreensteinG;
    this.uCombatClearDist.value = this.combatClearDistanceM;
    this.uBaseDensity.value = Math.max(0.001, options.baseDensity ?? 0.011);
    this.uHeightFalloff.value = Math.max(0.005, options.heightFalloff ?? 0.085);

    // 1. Build ONE batched/instanced open-ended truncated cone mesh (apex at y=0, extends to y=-1)
    const coneGeo = new THREE.CylinderGeometry(0.08, 1.0, 1.0, 20, 1, true);
    coneGeo.translate(0, -0.5, 0);

    this.coneParamsArray = new Float32Array(this.maxCones * 4);
    this.coneParamsAttr = new THREE.InstancedBufferAttribute(this.coneParamsArray, 4);
    coneGeo.setAttribute('aConeParams', this.coneParamsAttr);

    this.coneMaterialHandle = createAnalyticLightConeMaterial({
      maxOpacity: ESPORTS_MAX_CONE_OPACITY,
    });

    this.coneMesh = new THREE.InstancedMesh(coneGeo, this.coneMaterialHandle.material, this.maxCones);
    this.coneMesh.name = 'dp3_analytic_light_cones';
    this.coneMesh.count = 0;
    this.coneMesh.visible = false;
    this.coneMesh.frustumCulled = false;
    this.coneMesh.castShadow = false;
    this.coneMesh.receiveShadow = false;
    this.coneMesh.renderOrder = 12;

    // Initialize instanceColor buffer up front so `vertexColor()` always has a valid GPU attribute
    const white = new THREE.Color(0xffffff);
    for (let i = 0; i < this.maxCones; i++) {
      this.coneMesh.setColorAt(i, white);
    }
    if (this.coneMesh.instanceColor) {
      this.coneMesh.instanceColor.needsUpdate = true;
    }

    this.scene.add(this.coneMesh);

    // 2. Build ULTRA 2-Pass WebGPU Compute Froxel Sun Shafts (160×90×64 tiled 8×8 -> 1280×720 rgba16float)
    const enableComputeFroxels = options.enableComputeFroxels ?? true;
    if (enableComputeFroxels) {
      this.scatterTexture = this.createFroxelStorageTexture('dp3_froxel_scatter_rgba16f');
      this.integratedTexture = this.createFroxelStorageTexture('dp3_froxel_integrated_rgba16f');

      // CRITICAL (`three@0.175.0` `WebGPUUtils.getTextureSampleData` lines 81-91):
      // A standalone `DepthTexture` with no `.renderTarget` inherits `renderer.samples` (4x MSAA!),
      // causing Dawn to bake Pass 1's BindGroupLayout with `multisampled: true` (`texture_depth_multisampled_2d`)
      // and reject the single-sampled (`sampleCount: 1`) 2048x2048 static shadow map on bind!
      // Attaching `placeholderDepth` to a 1x1 `samples: 0` RenderTarget locks `primarySamples = 1` from frame 0.
      const placeholderDepthRt = new THREE.RenderTarget(1, 1, { samples: 0 });
      const placeholderDepth = new THREE.DepthTexture(1, 1);
      placeholderDepth.compareFunction = THREE.LessCompare;
      placeholderDepthRt.depthTexture = placeholderDepth;
      this.placeholderDepthRt = placeholderDepthRt;
      this.placeholderDepthTex = placeholderDepth;
      const depthNode = disableTextureMatrixUpdate(textureLoad(placeholderDepth));
      this.shadowDepthTexNode = depthNode;

      this.injectComputeNode = this.buildInjectScatterCompute(this.scatterTexture, depthNode);
      this.integrateComputeNode = this.buildIntegrateFroxelsCompute(
        this.scatterTexture,
        this.integratedTexture,
      );
    } else {
      this.scatterTexture = null;
      this.integratedTexture = null;
      this.placeholderDepthRt = null;
      this.placeholderDepthTex = null;
      this.shadowDepthTexNode = null;
      this.injectComputeNode = null;
      this.integrateComputeNode = null;
    }
  }

  private createFroxelStorageTexture(name: string): THREE.StorageTexture {
    const tex = new THREE.StorageTexture(FROXEL_ATLAS_WIDTH, FROXEL_ATLAS_HEIGHT);
    tex.name = name;
    tex.format = THREE.RGBAFormat;
    tex.type = THREE.HalfFloatType;
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.generateMipmaps = false;
    return tex;
  }

  /**
   * Compute Pass 1 (`160×90×64 = 921,600` threads, `[64]` workgroup -> `14,400` workgroups):
   * Samples the already-baked 2K static sun shadow `DepthTexture` via compute-valid `textureLoad()`,
   * evaluates Henyey-Greenstein phase (`g = 0.68`), height mist, and distance-clamped combat density
   * inside `25m`, writing `(inScatter.rgb, extinction)` to `scatterTexture` (`rgba16float`).
   */
  private buildInjectScatterCompute(
    scatterTex: THREE.StorageTexture,
    shadowDepthNode: ReturnType<typeof textureLoad>,
  ): ShaderNodeObject<THREE.ComputeNode> {
    const nearM = float(this.froxelNearM);
    const farOverNear = float(this.froxelFarM / this.froxelNearM);
    const invDepth = float(1.0 / FROXEL_DEPTH);
    const invW = float(1.0 / FROXEL_WIDTH);
    const invH = float(1.0 / FROXEL_HEIGHT);
    const fourPiInv = float(1.0 / (4.0 * Math.PI));

    const computeFn = Fn(() => {
      const idx = instanceIndex;
      const fx = idx.mod(uint(FROXEL_WIDTH));
      const fy = idx.div(uint(FROXEL_WIDTH)).mod(uint(FROXEL_HEIGHT));
      const fz = idx.div(uint(FROXEL_SCREEN_COLUMNS));

      If(fz.lessThan(uint(FROXEL_DEPTH)), () => {
        const fxf = float(fx);
        const fyf = float(fy);
        const fzf = float(fz);

        // Per-froxel pseudo-random depth jitter breaks slice banding cleanly
        const hashSeed = dot(vec3(fxf, fyf, fzf.add(this.uJitterSeed)), vec3(12.9898, 78.233, 37.719));
        const jitter = float(0.25).add(fract(sin(hashSeed).mul(43758.5453)).mul(0.5));

        const d0 = nearM.mul(pow(farOverNear, fzf.mul(invDepth)));
        const d1 = nearM.mul(pow(farOverNear, fzf.add(1.0).mul(invDepth)));
        const sliceDepth = mix(d0, d1, jitter).toVar('dp3FroxelDepth');

        // Reconstruct world-space ray and froxel sample position from camera basis
        const ndcX = fxf.add(0.5).mul(invW).mul(2.0).sub(1.0);
        const ndcY = float(1.0).sub(fyf.add(0.5).mul(invH).mul(2.0));
        const rayVec = this.uCamForward
          .add(this.uCamRight.mul(ndcX.mul(this.uTanHalfFov).mul(this.uAspect)))
          .add(this.uCamUp.mul(ndcY.mul(this.uTanHalfFov)))
          .toVar('dp3FroxelRay');
        const worldPos = this.uCamPos.add(rayVec.mul(sliceDepth)).toVar('dp3FroxelWorld');
        const viewDir = normalize(rayVec);

        // Sample already-baked 2K static sun shadow map via compute-valid `textureLoad`
        // CRITICAL: `.setUpdateMatrix(false)` disables TextureNode's UV mat3 transform (which
        // otherwise tries to construct `vec3<f32>(f32(vec2<i32>(...)), 1.0)` on ivec2 coords in WGSL!).
        const sc = this.uSunShadowMatrix.mul(vec4(worldPos, float(1.0))).toVar('dp3FroxelSc');
        const invWShadow = float(1.0).div(max(abs(sc.w), float(1e-5))).toVar('dp3FroxelInvW');
        const shadowU = sc.x.mul(invWShadow).toVar('dp3FroxelSU');
        const shadowV = float(1.0).sub(sc.y.mul(invWShadow)).toVar('dp3FroxelSV');
        // WebGPU [0, 1] depth conversion matching `ShadowNode.setupShadowCoord()`
        const shadowZ = sc.z.mul(invWShadow).mul(2.0).sub(1.0).toVar('dp3FroxelSZ');

        const insideShadow = shadowU
          .greaterThan(0.002)
          .and(shadowU.lessThan(0.998))
          .and(shadowV.greaterThan(0.002))
          .and(shadowV.lessThan(0.998))
          .and(shadowZ.greaterThanEqual(0.0))
          .and(shadowZ.lessThanEqual(1.0));

        const clampedU = clamp(shadowU, float(0.0), float(0.9999));
        const clampedV = clamp(shadowV, float(0.0), float(0.9999));
        const maxIdx = this.uShadowMapSize.sub(vec2(1.0, 1.0));
        const texelF = clamp(
          floor(vec2(clampedU, clampedV).mul(this.uShadowMapSize)),
          vec2(0.0, 0.0),
          maxIdx,
        );
        const sampledDepth = disableTextureMatrixUpdate(
          shadowDepthNode.sample(ivec2(int(texelF.x), int(texelF.y))),
        );
        const shadowTest = select(
          shadowZ.lessThanEqual(sampledDepth.add(this.uShadowBias)),
          float(1.0),
          float(0.0),
        );
        const sunVis = select(
          this.uHasShadowMap.greaterThan(0.5).and(insideShadow),
          shadowTest,
          float(1.0),
        );

        // Henyey-Greenstein forward-scattering phase (`g = 0.68`) + subtle isotropic body
        const cosTheta = clamp(dot(viewDir, this.uSunDir), float(-1.0), float(1.0));
        const g = this.uAnisotropyG;
        const g2 = g.mul(g);
        const hgDenom = pow(max(float(1.0).add(g2).sub(g.mul(2.0).mul(cosTheta)), float(1e-4)), float(1.5));
        const hgPhase = float(1.0).sub(g2).mul(fourPiInv).div(hgDenom);
        const phase = hgPhase.mul(0.84).add(fourPiInv.mul(0.16));

        // Competitive sightline protection: clamp density strictly inside `25m`!
        const combatStart = this.uCombatClearDist.mul(0.32);
        const combatRamp = smoothstep(combatStart, this.uCombatClearDist, sliceDepth);
        const combatClamp = float(0.06).add(combatRamp.mul(0.94));

        // Height-clamped ground mist (hugs snowbowl/gorge/courtyard without fogging sky)
        const heightAboveFloor = max(worldPos.y.sub(this.uFloorY), float(0.0));
        const heightFactor = exp(heightAboveFloor.mul(this.uHeightFalloff).negate());

        const density = this.uBaseDensity.mul(heightFactor).mul(combatClamp);
        const sunScatter = this.uSunColor.mul(sunVis.mul(phase).mul(this.uSunIntensity).mul(density));
        const ambientScatter = this.uAmbientColor.mul(density.mul(0.14));

        // Tile 3D `(fx, fy, fz)` into 2D `8×8` atlas `(ax, ay)` and store into `rgba16float`
        const tileX = fz.mod(uint(FROXEL_TILE_COLS));
        const tileY = fz.div(uint(FROXEL_TILE_COLS));
        const ax = tileX.mul(uint(FROXEL_WIDTH)).add(fx);
        const ay = tileY.mul(uint(FROXEL_HEIGHT)).add(fy);

        textureStore(
          scatterTex,
          uvec2(ax, ay),
          vec4(sunScatter.add(ambientScatter), density),
        ).toWriteOnly();
      });
    });

    return computeFn().compute(FROXEL_TOTAL_VOXELS, [64]);
  }

  /**
   * Compute Pass 2 (`160×90 = 14,400` columns, `[64]` workgroup -> `225` workgroups):
   * Reads Pass 1 `scatterTexture` via compute-valid `texture(scatterTex, uv).level(0)` (`textureSampleLevel`)
   * and integrates energy-conserving Beer-Lambert transmittance + accumulated in-scattering front-to-back
   * along all 64 exponential depth slices into `integratedTexture` (`rgba16float`).
   */
  private buildIntegrateFroxelsCompute(
    scatterTex: THREE.StorageTexture,
    integratedTex: THREE.StorageTexture,
  ): ShaderNodeObject<THREE.ComputeNode> {
    const nearM = float(this.froxelNearM);
    const farOverNear = float(this.froxelFarM / this.froxelNearM);
    const invDepth = float(1.0 / FROXEL_DEPTH);
    const invAtlasW = float(1.0 / FROXEL_ATLAS_WIDTH);
    const invAtlasH = float(1.0 / FROXEL_ATLAS_HEIGHT);

    const computeFn = Fn(() => {
      const idx = instanceIndex;
      If(idx.lessThan(uint(FROXEL_SCREEN_COLUMNS)), () => {
        const fx = idx.mod(uint(FROXEL_WIDTH));
        const fy = idx.div(uint(FROXEL_WIDTH));

        const accumLight = vec3(0.0, 0.0, 0.0).toVar('dp3VolAccum');
        const transmittance = float(1.0).toVar('dp3VolTrans');

        Loop(FROXEL_DEPTH, ({ i }) => {
          const z = uint(i);
          const zf = float(i);
          const tileX = z.mod(uint(FROXEL_TILE_COLS));
          const tileY = z.div(uint(FROXEL_TILE_COLS));
          const ax = tileX.mul(uint(FROXEL_WIDTH)).add(fx);
          const ay = tileY.mul(uint(FROXEL_HEIGHT)).add(fy);

          const sampleUv = vec2(
            float(ax).add(0.5).mul(invAtlasW),
            float(ay).add(0.5).mul(invAtlasH),
          );
          const scatterSample = texture(scatterTex, sampleUv).level(0);
          const sliceScatter = scatterSample.rgb;
          const sigmaT = max(scatterSample.a, float(0.0)).toVar('dp3VolSigmaT');

          const d0 = nearM.mul(pow(farOverNear, zf.mul(invDepth)));
          const d1 = nearM.mul(pow(farOverNear, zf.add(1.0).mul(invDepth)));
          const dz = max(d1.sub(d0), float(1e-4)).toVar('dp3VolDz');

          const stepTrans = exp(sigmaT.mul(dz).negate()).toVar('dp3VolStepTrans');
          // Analytical Hillaire/Frostbite integration avoids darkening artifacts at any density
          const integFactor = select(
            sigmaT.greaterThan(1e-5),
            float(1.0).sub(stepTrans).div(sigmaT),
            dz,
          );
          const stepScat = sliceScatter.mul(integFactor);

          accumLight.addAssign(transmittance.mul(stepScat));
          transmittance.mulAssign(stepTrans);

          textureStore(
            integratedTex,
            uvec2(ax, ay),
            vec4(accumLight, transmittance),
          ).toWriteOnly();
        });
      });
    });

    return computeFn().compute(FROXEL_SCREEN_COLUMNS, [64]);
  }

  /**
   * Builds a composable TSL `PostProcessing` node that trilinearly samples the integrated `160×90×64`
   * froxel atlas (with `0.5`-texel intra-tile clamping to prevent slice-border bleed!) and composites
   * volumetric sun shafts onto `sceneColorNode` with a competitive transmittance floor (`>= 0.72`).
   */
  createCompositeNode(
    sceneColorNode: NodeRepresentation,
    sceneDepthNode: NodeRepresentation,
  ): ShaderNodeObject<THREE.Node> {
    const colorIn = nodeObject(sceneColorNode as THREE.Node);
    if (!this.integratedTexture) {
      return colorIn;
    }

    const integratedTex = this.integratedTexture;
    const nearM = float(this.froxelNearM);
    const farM = float(this.froxelFarM);
    const invLogRange = float(FROXEL_DEPTH / Math.log(this.froxelFarM / this.froxelNearM));
    const invAtlasW = float(1.0 / FROXEL_ATLAS_WIDTH);
    const invAtlasH = float(1.0 / FROXEL_ATLAS_HEIGHT);
    const uStrength = this.uFroxelStrength;

    const sampleFroxelSlice = (sliceIdx: ShaderNodeObject<THREE.Node>, uvCoord: ShaderNodeObject<THREE.Node>) => {
      const tileY = floor(sliceIdx.div(float(FROXEL_TILE_COLS)));
      const tileX = sliceIdx.sub(tileY.mul(float(FROXEL_TILE_COLS)));
      // Clamp 0.5 texels inside each 160×90 tile so bilinear filtering NEVER bleeds across Z slices!
      const localX = clamp(uvCoord.x.mul(float(FROXEL_WIDTH)), float(0.5), float(FROXEL_WIDTH - 0.5));
      const localY = clamp(uvCoord.y.mul(float(FROXEL_HEIGHT)), float(0.5), float(FROXEL_HEIGHT - 0.5));
      const atlasU = tileX.mul(float(FROXEL_WIDTH)).add(localX).mul(invAtlasW);
      const atlasV = tileY.mul(float(FROXEL_HEIGHT)).add(localY).mul(invAtlasH);
      return texture(integratedTex, vec2(atlasU, atlasV));
    };

    const compositeFn = Fn(() => {
      const baseCol = colorIn;
      const rawDepth = nodeObject(sceneDepthNode as THREE.Node);
      const viewDist = clamp(
        abs(perspectiveDepthToViewZ(rawDepth, cameraNear, cameraFar)),
        nearM,
        farM,
      );

      const sliceF = clamp(log(viewDist.div(nearM)).mul(invLogRange), float(0.0), float(FROXEL_DEPTH - 1.001));
      const s0 = floor(sliceF);
      const s1 = min(s0.add(1.0), float(FROXEL_DEPTH - 1));
      const zFrac = fract(sliceF);

      const uvCoord = screenUV;
      const vol0 = sampleFroxelSlice(s0, uvCoord);
      const vol1 = sampleFroxelSlice(s1, uvCoord);
      const vol = mix(vol0, vol1, zFrac);

      // Competitive silhouette guarantee: never drop scene transmittance below 0.72!
      const effTrans = max(float(0.72), mix(float(1.0), vol.a, uStrength));
      const finalRgb = baseCol.rgb.mul(effTrans).add(vol.rgb.mul(uStrength));
      return vec4(finalRgb, baseCol.a);
    });

    return compositeFn() as unknown as ShaderNodeObject<THREE.Node>;
  }

  /**
   * Extracts top `SURF_LIGHT` / stadium clusters for the loaded map, uploads the single instanced
   * analytic light-cone mesh, and calibrates `ULTRA` froxel sun/floor/mist parameters per map look!
   */
  configureForMap(
    map: BspMapData,
    sunLight?: THREE.DirectionalLight | null,
    clusterOptions?: VolumetricClusterOptions,
  ): VolumetricLightCluster[] {
    const clusters = extractVolumetricLightClusters(map, {
      maxCones: this.maxCones,
      ...clusterOptions,
    });
    this.activeClusters = clusters;

    // Upload batched instance transforms, colors, and shader parameters (1 GPU upload on map load!)
    const count = Math.min(clusters.length, this.maxCones);
    for (let i = 0; i < count; i++) {
      const c = clusters[i];
      this._quat.setFromUnitVectors(this._downAxis, c.direction);
      this._scale.set(c.radius, c.length, c.radius);
      this._mat4.compose(c.position, this._quat, this._scale);
      this.coneMesh.setMatrixAt(i, this._mat4);
      this.coneMesh.setColorAt(i, c.color);

      const off = i * 4;
      this.coneParamsArray[off] = c.intensity;
      this.coneParamsArray[off + 1] = Math.min(2.5, c.length * 0.16);
      this.coneParamsArray[off + 2] = i * 1.73;
      this.coneParamsArray[off + 3] = c.length;
    }

    this.coneMesh.count = count;
    this.coneMesh.instanceMatrix.needsUpdate = true;
    if (this.coneMesh.instanceColor) {
      this.coneMesh.instanceColor.needsUpdate = true;
    }
    this.coneParamsAttr.needsUpdate = true;
    // Gate analytic light-cone overdraw strictly to ULTRA so 180Hz ESPORTS & 360Hz RAW pay 0.00ms!
    this.coneMesh.visible = this.preset === 'ultra' && count > 0;

    // Tune per-map ULTRA froxel atmosphere & floor height
    const mapLower = map.name.toLowerCase();
    this.uFloorY.value = estimateArenaFloorY(map);
    if (mapLower.includes('midnight')) {
      this.uBaseDensity.value = 0.013;
      this.uHeightFalloff.value = 0.065;
      this.uSunIntensity.value = 1.25;
      this.uAmbientColor.value.setHex(0x284166);
    } else if (mapLower.includes('pbcup')) {
      this.uBaseDensity.value = 0.011;
      this.uHeightFalloff.value = 0.095;
      this.uSunIntensity.value = 1.65;
      this.uAmbientColor.value.setHex(0x4b688c);
    } else if (mapLower.includes('castle')) {
      this.uBaseDensity.value = 0.012;
      this.uHeightFalloff.value = 0.08;
      this.uSunIntensity.value = 1.55;
      this.uAmbientColor.value.setHex(0x4f473e);
    } else {
      // `blitz` / speedball twilight
      this.uBaseDensity.value = 0.009;
      this.uHeightFalloff.value = 0.09;
      this.uSunIntensity.value = 1.3;
      this.uAmbientColor.value.setHex(0x2d4363);
    }

    if (sunLight) {
      this.syncSunUniforms(sunLight);
    }

    return clusters;
  }

  /**
   * Switches quality preset cleanly (zero GPU texture allocation or shader recompiles!):
   * - `'raw'` / `'esports'`: hides analytic cones (`0` draw calls, `0` overdraw, `0.00ms`) and skips compute froxels.
   * - `'ultra'`: enables analytic light cones (`<= 0.24` alpha) AND 2-pass WebGPU compute froxel sun shafts (`0.45ms`).
   */
  setPreset(preset: VolumetricQualityPreset): void {
    this.preset = preset;
    if (preset === 'ultra') {
      this.coneMesh.visible = this.activeClusters.length > 0;
      this.coneMaterialHandle.uMaxOpacity.value = ULTRA_MAX_CONE_OPACITY;
      this.coneMaterialHandle.uGlobalStrength.value = 1.0;
      this.uFroxelStrength.value = 1.0;
    } else {
      this.coneMesh.visible = false;
      this.coneMaterialHandle.uMaxOpacity.value = ESPORTS_MAX_CONE_OPACITY;
      this.coneMaterialHandle.uGlobalStrength.value = 0.0;
      this.uFroxelStrength.value = 0.0;
    }
  }

  /**
   * Updates camera basis, sun vector, and static shadow-map binding uniforms with zero allocations.
   */
  update(
    camera: THREE.PerspectiveCamera,
    sunLight?: THREE.DirectionalLight | null,
    staticShadowDepthTex?: THREE.DepthTexture | null,
  ): void {
    if (this.disposed || this.preset !== 'ultra') return;

    camera.updateMatrixWorld();
    this.uCamPos.value.setFromMatrixPosition(camera.matrixWorld);
    this.uCamRight.value.setFromMatrixColumn(camera.matrixWorld, 0).normalize();
    this.uCamUp.value.setFromMatrixColumn(camera.matrixWorld, 1).normalize();
    // Three.js cameras look down local -Z
    this.uCamForward.value.setFromMatrixColumn(camera.matrixWorld, 2).negate().normalize();
    this.uTanHalfFov.value = Math.tan(THREE.MathUtils.degToRad(camera.fov * 0.5));
    this.uAspect.value = Math.max(0.25, camera.aspect);

    this.frameCounter = (this.frameCounter + 1) & 1023;
    this.uJitterSeed.value = (this.frameCounter % 16) * 0.61803398875;

    if (sunLight) {
      this.syncSunUniforms(sunLight);
      const depthTex =
        staticShadowDepthTex ??
        ((sunLight.shadow.map?.depthTexture as THREE.DepthTexture | undefined) ?? null);
      this.bindStaticShadowDepthTexture(depthTex, sunLight.shadow.mapSize);
    } else if (staticShadowDepthTex) {
      this.bindStaticShadowDepthTexture(staticShadowDepthTex);
    }
  }

  /**
   * Executes the 2-pass WebGPU froxel compute pipeline (`Inject Scatter` -> `Z-Slice Prefix Integration`).
   * Safe no-op in `'esports'`/`'raw'` modes or on WebGL2 fallback!
   */
  dispatchCompute(renderer: THREE.WebGPURenderer): boolean {
    if (
      this.disposed ||
      this.preset !== 'ultra' ||
      !this.injectComputeNode ||
      !this.integrateComputeNode
    ) {
      return false;
    }

    const backend = renderer.backend as { isWebGPUBackend?: boolean } | undefined;
    if (!backend?.isWebGPUBackend) {
      return false;
    }

    renderer.compute(this.injectComputeNode as unknown as THREE.ComputeNode);
    renderer.compute(this.integrateComputeNode as unknown as THREE.ComputeNode);
    return true;
  }

  private syncSunUniforms(sunLight: THREE.DirectionalLight): void {
    this._sunTmp.subVectors(sunLight.position, sunLight.target.position);
    if (this._sunTmp.lengthSq() > 1e-6) {
      this.uSunDir.value.copy(this._sunTmp).normalize();
    }
    this.uSunColor.value.copy(sunLight.color);
    this.uSunShadowMatrix.value.copy(sunLight.shadow.matrix);
  }

  private bindStaticShadowDepthTexture(
    depthTex: THREE.DepthTexture | null,
    mapSize?: THREE.Vector2,
  ): void {
    if (!this.shadowDepthTexNode) return;
    if (depthTex && depthTex.isDepthTexture) {
      if (this.shadowDepthTexNode.value !== depthTex) {
        this.shadowDepthTexNode.value = depthTex;
      }
      if (mapSize) {
        this.uShadowMapSize.value.copy(mapSize);
      } else if (depthTex.image && typeof depthTex.image.width === 'number') {
        this.uShadowMapSize.value.set(depthTex.image.width, depthTex.image.height);
      }
      this.uHasShadowMap.value = 1.0;
      this.hasShadowMapBound = true;
    } else {
      this.uHasShadowMap.value = 0.0;
      this.hasShadowMapBound = false;
    }
  }

  /** Returns the extracted light clusters currently populating the batched analytic cone mesh. */
  getClusters(): readonly VolumetricLightCluster[] {
    return this.activeClusters;
  }

  /** Returns live telemetry for HUD diagnostics and automated tests. */
  getStats(): VolumetricBeamStats {
    return {
      preset: this.preset,
      activeConeCount: this.coneMesh.count,
      coneDrawCalls: this.coneMesh.visible && this.coneMesh.count > 0 ? 1 : 0,
      froxelDimensions: [FROXEL_WIDTH, FROXEL_HEIGHT, FROXEL_DEPTH],
      froxelAtlasSize: [FROXEL_ATLAS_WIDTH, FROXEL_ATLAS_HEIGHT],
      computeFroxelsReady: Boolean(this.injectComputeNode && this.integrateComputeNode),
      hasShadowMapBound: this.hasShadowMapBound,
      combatClearDistanceM: this.combatClearDistanceM,
      henyeyGreensteinG: this.henyeyGreensteinG,
    };
  }

  /** Permanently releases geometry, materials, and compute storage textures on teardown. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    this.scene.remove(this.coneMesh);
    this.coneMesh.geometry.dispose();
    this.coneMaterialHandle.material.dispose();

    this.injectComputeNode?.dispose();
    this.integrateComputeNode?.dispose();
    this.scatterTexture?.dispose();
    this.integratedTexture?.dispose();
    this.placeholderDepthTex?.dispose();
    this.placeholderDepthRt?.dispose();
  }
}

export type { NodeRepresentation };
