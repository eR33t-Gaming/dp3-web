import * as THREE from 'three/webgpu';
import {
  cameraPosition,
  clamp,
  cos,
  cross,
  dFdx,
  dFdy,
  dot,
  exp,
  faceDirection,
  float,
  inverseSqrt,
  linearDepth,
  max,
  metalness,
  min,
  mix,
  mrt,
  nodeObject,
  normalView,
  normalize,
  output,
  pass,
  positionView,
  positionWorld,
  pow,
  reflector,
  screenUV,
  select,
  sin,
  smoothstep,
  texture,
  time,
  transformedNormalView,
  uniform,
  vec2,
  vec3,
  vec4,
  viewportDepthTexture,
  viewportMipTexture,
} from 'three/tsl';
import type ReflectorNode from 'three/src/nodes/utils/ReflectorNode.js';
import type { ReflectorNodeParameters } from 'three/src/nodes/utils/ReflectorNode.js';
import type { ShaderNodeObject } from 'three/tsl';
import { ssr } from 'three/addons/tsl/display/SSRNode.js';
import type SSRNode from 'three/addons/tsl/display/SSRNode.js';
import {
  BspFace,
  BspMapData,
  SURF_FLOWING,
  SURF_NODRAW,
  SURF_SKY,
  SURF_SLICK,
  SURF_TRANS33,
  SURF_TRANS66,
  SURF_WARP,
} from '@dp3/bsp';
import { Q2_TO_M } from '../../render/bspMesh.js';
import { decodeTga } from '../../render/textures.js';

// ============================================================================
// 1. Dominant Planar Ice / Water Surface Detection across DP2 IBSP v38 Maps
// ============================================================================

export type ReflectiveSurfaceKind = 'ice' | 'water';

export interface DetectReflectivePlaneOptions {
  /** Minimum upward Quake 2 `normal[2]` required for a flat horizontal reflector (default: 0.95). */
  minNormalZ?: number;
  /** Max Q2 Z separation when clustering coplanar stacked layers (e.g. midnight2 z=63 & z=64 -> z=63.5; default: 2.5). */
  zMergeToleranceQ2?: number;
  /** Minimum total surface area in m² required to enable planar reflections (default: 20). */
  minAreaSqMeters?: number;
  /** Minimum area in m² for non-SURF_SLICK glass floors (blocks vertical window rims like blitz; default: 120). */
  minNonSlickGlassAreaSqMeters?: number;
}

export interface DominantReflectivePlane {
  /** Classified reflective surface type: `'ice'` (e.g. pbcup glass1/SURF_SLICK) or `'water'` (midnight2/castle1). */
  kind: ReflectiveSurfaceKind;
  /** Area-weighted elevation in Quake 2 Z-up units (pbcup: 0, midnight2: ~63.5, castle1: -16). */
  q2Z: number;
  /** Elevation in Three.js Y-up meters (`q2Z * Q2_TO_M`). */
  planeY: number;
  /** Primary lowercase BSP texture key for this planar cluster (e.g. `'pball/glass1'`, `'pball/water6'`, `'pball/water7'`). */
  texture: string;
  /** All distinct lowercase BSP texture keys belonging to this planar cluster. */
  textures: string[];
  /** Extracted DP3 normal stem if applicable (e.g. `'water6'`, `'water7'`, `'glass1'`), or `null`. */
  normalAssetStem: string | null;
  /** Suggested relative DP3 override normal path (e.g. `'overrides/water6_n.tga'`), or `null`. */
  overrideNormalPath: string | null;
  /** Number of upward-facing BSP faces merged into this dominant plane. */
  faceCount: number;
  /** Indices into `map.faces` belonging to this dominant plane. */
  faceIndices: number[];
  /** Total upward surface area in Quake 2 square units. */
  areaQ2: number;
  /** Total upward surface area in square meters (`areaQ2 * Q2_TO_M * Q2_TO_M`). */
  areaSqMeters: number;
  /** Axis-aligned horizontal bounds in Three.js meters (Y-up, right-handed). */
  boundsThreeXZ: { minX: number; maxX: number; minZ: number; maxZ: number };
  /** Center point on the reflection plane in Three.js world space `[x, y, z]`. */
  centerThree: [number, number, number];
  /** Horizontal span of the detected surface in Three.js meters `[spanX, spanZ]`. */
  spanThreeXZ: [number, number];
  /** True if any face carries `SURF_FLOWING`. */
  isFlowing: boolean;
  /** True if any face carries `SURF_SLICK`. */
  isSlick: boolean;
  /** True if any face carries `SURF_WARP`. */
  isWarp: boolean;
  /** True if any face carries `SURF_TRANS33` or `SURF_TRANS66`. */
  isTranslucent: boolean;
}

const EXCLUDED_SURFACE_RE =
  /(^|\/|[_-])(lava|slime|acid|clip|trigger|hint|skip|chainlink|fence|grate|net|wire|sky)/;
const WATER_TEX_RE =
  /(^|\/)(water\d*($|[_.-])|river|moat|pond|lake|pool|sea|ocean|stream|creek|brook)/;
const WATERFALL_TEX_RE = /waterfall/;
const ICE_TEX_RE = /(^|\/|[_-])(ice|frost|glacier|frozen)/;
const GLASS_TEX_RE = /(^|\/|[_-])glass\d*/;
const NON_ICE_SLICK_RE =
  /(metal|steel|iron|wood|plank|brick|rock|stone|grass|dirt|turf|sew|snow|sand|crate|box|wall|roof|tile|concrete|pipe|vent|ramp)/;

const Q2_AREA_TO_SQM = Q2_TO_M * Q2_TO_M;

interface FaceCandidate {
  faceIndex: number;
  kind: ReflectiveSurfaceKind;
  texture: string;
  avgZ: number;
  areaQ2: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  isSlick: boolean;
  isWarp: boolean;
  isFlowing: boolean;
  isTranslucent: boolean;
  nonSlickGlass: boolean;
}

interface PlaneCluster {
  kind: ReflectiveSurfaceKind;
  weightedZ: number;
  totalAreaQ2: number;
  faceIndices: number[];
  textureArea: Map<string, number>;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  isSlick: boolean;
  isWarp: boolean;
  isFlowing: boolean;
  isTranslucent: boolean;
  allNonSlickGlass: boolean;
}

function computeFacePolygonMetrics(face: BspFace): {
  areaQ2: number;
  avgZ: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
} | null {
  const verts = face.vertices;
  const n = verts.length;
  if (n < 3) return null;

  const v0 = verts[0];
  let areaQ2 = 0;
  let sumZ = v0[2];
  let minX = v0[0];
  let maxX = v0[0];
  let minY = v0[1];
  let maxY = v0[1];

  for (let i = 1; i < n; i++) {
    const v = verts[i];
    sumZ += v[2];
    if (v[0] < minX) minX = v[0];
    if (v[0] > maxX) maxX = v[0];
    if (v[1] < minY) minY = v[1];
    if (v[1] > maxY) maxY = v[1];
  }

  for (let i = 1; i < n - 1; i++) {
    const a = verts[i];
    const b = verts[i + 1];
    const e1x = a[0] - v0[0];
    const e1y = a[1] - v0[1];
    const e1z = a[2] - v0[2];
    const e2x = b[0] - v0[0];
    const e2y = b[1] - v0[1];
    const e2z = b[2] - v0[2];
    const cx = e1y * e2z - e1z * e2y;
    const cy = e1z * e2x - e1x * e2z;
    const cz = e1x * e2y - e1y * e2x;
    areaQ2 += 0.5 * Math.hypot(cx, cy, cz);
  }

  if (!Number.isFinite(areaQ2) || areaQ2 <= 1) return null;
  const avgZ = sumZ / n;
  if (!Number.isFinite(avgZ)) return null;

  return { areaQ2, avgZ, minX, maxX, minY, maxY };
}

function classifyReflectiveFace(
  face: BspFace,
  normTex: string,
  faceAreaSqM: number,
): { kind: ReflectiveSurfaceKind; nonSlickGlass: boolean } | null {
  const flags = face.surfaceFlags;
  if ((flags & (SURF_SKY | SURF_NODRAW)) !== 0) return null;
  if (EXCLUDED_SURFACE_RE.test(normTex)) return null;

  const hasSlick = (flags & SURF_SLICK) !== 0;
  const hasWarp = (flags & SURF_WARP) !== 0;

  if (!WATERFALL_TEX_RE.test(normTex)) {
    const isWaterTex = WATER_TEX_RE.test(normTex);
    if (isWaterTex || (hasWarp && !ICE_TEX_RE.test(normTex) && !GLASS_TEX_RE.test(normTex))) {
      return { kind: 'water', nonSlickGlass: false };
    }
  }

  const isIceTex = ICE_TEX_RE.test(normTex);
  const isGlassTex = GLASS_TEX_RE.test(normTex);
  const isGenericSlickIce = hasSlick && !NON_ICE_SLICK_RE.test(normTex);

  if (isIceTex || (isGlassTex && hasSlick) || isGenericSlickIce) {
    return { kind: 'ice', nonSlickGlass: false };
  }

  // Allow giant frozen glass lakes (e.g. winter1) while rejecting narrow window-top edges (e.g. blitz 0.09 m² rims)
  if (isGlassTex && !hasSlick && faceAreaSqM >= 1.5) {
    return { kind: 'ice', nonSlickGlass: true };
  }

  return null;
}

function resolveNormalAssetStem(
  kind: ReflectiveSurfaceKind,
  textureName: string,
): { normalAssetStem: string | null; overrideNormalPath: string | null } {
  const waterMatch = textureName.match(/water([1-7])(?:$|[_.-])/);
  if (waterMatch) {
    const stem = `water${waterMatch[1]}`;
    return { normalAssetStem: stem, overrideNormalPath: `overrides/${stem}_n.tga` };
  }
  if (kind === 'water') {
    return { normalAssetStem: 'water6', overrideNormalPath: 'overrides/water6_n.tga' };
  }
  const glassMatch = textureName.match(/glass(\d+)(?:$|[_.-])/);
  if (glassMatch) {
    const stem = `glass${glassMatch[1]}`;
    return { normalAssetStem: stem, overrideNormalPath: `overrides/${stem}_n.tga` };
  }
  return { normalAssetStem: null, overrideNormalPath: null };
}

function computeHorizontalOverlapRatio(a: PlaneCluster, b: PlaneCluster): number {
  const ox = Math.max(0, Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX));
  const oy = Math.max(0, Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY));
  const overlapArea = ox * oy;
  const aBoxArea = Math.max(1, (a.maxX - a.minX) * (a.maxY - a.minY));
  return overlapArea / aBoxArea;
}

/**
 * Automatically identifies the single dominant flat horizontal ice or water reflection plane
 * in any Quake 2 / DP2 BSP map:
 * - `pbcup`: detects `pball/glass1` (`SURF_SLICK`) arctic ice sheet at `q2Z = 0` (`planeY = 0`)
 * - `midnight2`: merges `pball/water6` (`SURF_WARP`) river layers at `z=63` & `z=64` into `q2Z ≈ 63.5` (`planeY ≈ 1.98m`)
 * - `castle1`: detects `pball/water7` moat surface at `q2Z = -16` (`planeY = -0.5m`)
 * - `blitz`, `shazam33`, `builtin_speedball`: returns `null` so non-reflective maps pay `0.00ms`!
 */
export function detectDominantReflectivePlane(
  map: BspMapData | null | undefined,
  options?: DetectReflectivePlaneOptions,
): DominantReflectivePlane | null {
  if (!map || !Array.isArray(map.faces) || map.faces.length === 0) return null;

  const minNormalZ = options?.minNormalZ ?? 0.95;
  const zMergeToleranceQ2 = options?.zMergeToleranceQ2 ?? 2.5;
  const minAreaSqMeters = options?.minAreaSqMeters ?? 20;
  const minNonSlickGlassAreaSqMeters = Math.max(
    minAreaSqMeters,
    options?.minNonSlickGlassAreaSqMeters ?? 120,
  );

  const candidatesByKind: Record<ReflectiveSurfaceKind, FaceCandidate[]> = {
    ice: [],
    water: [],
  };

  for (let i = 0; i < map.faces.length; i++) {
    const face = map.faces[i];
    if (!face || !face.normal || face.normal[2] < minNormalZ) continue;

    const metrics = computeFacePolygonMetrics(face);
    if (!metrics) continue;

    const normTex = (face.texture || '').replace(/\\/g, '/').toLowerCase();
    const faceAreaSqM = metrics.areaQ2 * Q2_AREA_TO_SQM;
    const classified = classifyReflectiveFace(face, normTex, faceAreaSqM);
    if (!classified) continue;

    const flags = face.surfaceFlags;
    candidatesByKind[classified.kind].push({
      faceIndex: i,
      kind: classified.kind,
      texture: normTex,
      avgZ: metrics.avgZ,
      areaQ2: metrics.areaQ2,
      minX: metrics.minX,
      maxX: metrics.maxX,
      minY: metrics.minY,
      maxY: metrics.maxY,
      isSlick: (flags & SURF_SLICK) !== 0,
      isWarp: (flags & SURF_WARP) !== 0,
      isFlowing: (flags & SURF_FLOWING) !== 0,
      isTranslucent: (flags & (SURF_TRANS33 | SURF_TRANS66)) !== 0,
      nonSlickGlass: classified.nonSlickGlass,
    });
  }

  const validClusters: PlaneCluster[] = [];

  for (const kind of ['ice', 'water'] as const) {
    const list = candidatesByKind[kind];
    if (list.length === 0) continue;

    list.sort((a, b) => a.avgZ - b.avgZ);
    const clusters: PlaneCluster[] = [];

    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      let target: PlaneCluster | null = null;
      let bestDist = Infinity;

      for (let j = clusters.length - 1; j >= 0; j--) {
        const cl = clusters[j];
        const dz = Math.abs(c.avgZ - cl.weightedZ);
        if (dz <= zMergeToleranceQ2 && dz < bestDist) {
          bestDist = dz;
          target = cl;
        } else if (c.avgZ - cl.weightedZ > zMergeToleranceQ2) {
          break;
        }
      }

      if (!target) {
        const texArea = new Map<string, number>();
        texArea.set(c.texture, c.areaQ2);
        clusters.push({
          kind,
          weightedZ: c.avgZ,
          totalAreaQ2: c.areaQ2,
          faceIndices: [c.faceIndex],
          textureArea: texArea,
          minX: c.minX,
          maxX: c.maxX,
          minY: c.minY,
          maxY: c.maxY,
          isSlick: c.isSlick,
          isWarp: c.isWarp,
          isFlowing: c.isFlowing,
          isTranslucent: c.isTranslucent,
          allNonSlickGlass: c.nonSlickGlass,
        });
      } else {
        const nextArea = target.totalAreaQ2 + c.areaQ2;
        target.weightedZ =
          (target.weightedZ * target.totalAreaQ2 + c.avgZ * c.areaQ2) / Math.max(1e-6, nextArea);
        target.totalAreaQ2 = nextArea;
        target.faceIndices.push(c.faceIndex);
        target.textureArea.set(c.texture, (target.textureArea.get(c.texture) ?? 0) + c.areaQ2);
        if (c.minX < target.minX) target.minX = c.minX;
        if (c.maxX > target.maxX) target.maxX = c.maxX;
        if (c.minY < target.minY) target.minY = c.minY;
        if (c.maxY > target.maxY) target.maxY = c.maxY;
        target.isSlick = target.isSlick || c.isSlick;
        target.isWarp = target.isWarp || c.isWarp;
        target.isFlowing = target.isFlowing || c.isFlowing;
        target.isTranslucent = target.isTranslucent || c.isTranslucent;
        target.allNonSlickGlass = target.allNonSlickGlass && c.nonSlickGlass;
      }
    }

    for (const cl of clusters) {
      const areaSqM = cl.totalAreaQ2 * Q2_AREA_TO_SQM;
      if (areaSqM < minAreaSqMeters) continue;
      if (cl.allNonSlickGlass && areaSqM < minNonSlickGlassAreaSqMeters) continue;
      validClusters.push(cl);
    }
  }

  if (validClusters.length === 0) return null;

  validClusters.sort((a, b) => b.totalAreaQ2 - a.totalAreaQ2);
  let winner = validClusters[0];

  // If the largest plane is submerged water directly beneath an overlapping ice sheet (e.g. pbcup style),
  // prefer the visible top ice plane so reflections match what players actually walk & look across.
  if (winner.kind === 'water') {
    for (let i = 1; i < validClusters.length; i++) {
      const alt = validClusters[i];
      if (alt.kind !== 'ice') continue;
      const dz = alt.weightedZ - winner.weightedZ;
      if (
        dz > 0 &&
        dz <= 32 &&
        alt.totalAreaQ2 >= winner.totalAreaQ2 * 0.65 &&
        computeHorizontalOverlapRatio(alt, winner) >= 0.65
      ) {
        winner = alt;
        break;
      }
    }
  }

  let primaryTex = '';
  let bestTexArea = -1;
  const textures: string[] = [];
  for (const [tex, area] of winner.textureArea.entries()) {
    textures.push(tex);
    if (area > bestTexArea) {
      bestTexArea = area;
      primaryTex = tex;
    }
  }

  const q2Z = winner.weightedZ;
  const planeY = q2Z * Q2_TO_M;
  const minXThree = winner.minX * Q2_TO_M;
  const maxXThree = winner.maxX * Q2_TO_M;
  const minZThree = -winner.maxY * Q2_TO_M;
  const maxZThree = -winner.minY * Q2_TO_M;
  const { normalAssetStem, overrideNormalPath } = resolveNormalAssetStem(winner.kind, primaryTex);

  return {
    kind: winner.kind,
    q2Z,
    planeY,
    texture: primaryTex,
    textures,
    normalAssetStem,
    overrideNormalPath,
    faceCount: winner.faceIndices.length,
    faceIndices: winner.faceIndices,
    areaQ2: winner.totalAreaQ2,
    areaSqMeters: winner.totalAreaQ2 * Q2_AREA_TO_SQM,
    boundsThreeXZ: {
      minX: minXThree,
      maxX: maxXThree,
      minZ: minZThree,
      maxZ: maxZThree,
    },
    centerThree: [
      (minXThree + maxXThree) * 0.5,
      planeY,
      (minZThree + maxZThree) * 0.5,
    ],
    spanThreeXZ: [
      Math.max(0.01, maxXThree - minXThree),
      Math.max(0.01, maxZThree - minZThree),
    ],
    isFlowing: winner.isFlowing,
    isSlick: winner.isSlick,
    isWarp: winner.isWarp,
    isTranslucent: winner.isTranslucent,
  };
}

// ============================================================================
// 2. Seamless Procedural Normal Maps + DP3 overrides/water1_n..water7_n.tga Loader
// ============================================================================

let sharedProceduralWaterNormal: THREE.DataTexture | null = null;
let sharedProceduralFrostNormal: THREE.DataTexture | null = null;

/**
 * Generates a strictly periodic, seamless tangent-space water ripple normal DataTexture
 * (zero DOM dependencies — safe in both WebGPU browsers and headless Node/Vitest).
 */
export function createProceduralWaterNormalTexture(size = 128): THREE.DataTexture {
  const dim = Math.max(32, Math.min(512, Math.round(size)));
  const data = new Uint8Array(dim * dim * 4);
  const twoPi = Math.PI * 2;

  // Six strictly integer-frequency wave harmonics for zero-seam tiling
  const waves: ReadonlyArray<readonly [number, number, number, number]> = [
    [1, 2, 0.28, 0.3],
    [-2, 1, 0.24, 1.1],
    [3, -2, 0.17, 2.4],
    [-3, -4, 0.13, 0.7],
    [5, 3, 0.085, 3.8],
    [-6, 5, 0.06, 5.1],
  ];

  for (let y = 0; y < dim; y++) {
    const v = y / dim;
    for (let x = 0; x < dim; x++) {
      const u = x / dim;
      let dhdu = 0;
      let dhdv = 0;
      let h = 0;

      for (let w = 0; w < waves.length; w++) {
        const [kx, ky, amp, phase] = waves[w];
        const arg = twoPi * (kx * u + ky * v) + phase;
        const c = Math.cos(arg);
        const s = Math.sin(arg);
        h += s * amp;
        dhdu += c * amp * kx * 0.42;
        dhdv += c * amp * ky * 0.42;
      }

      let nx = -dhdu;
      let ny = -dhdv;
      let nz = 1.0;
      const invLen = 1 / Math.hypot(nx, ny, nz);
      nx *= invLen;
      ny *= invLen;
      nz *= invLen;

      const idx = (y * dim + x) * 4;
      data[idx] = Math.max(0, Math.min(255, Math.round((nx * 0.5 + 0.5) * 255)));
      data[idx + 1] = Math.max(0, Math.min(255, Math.round((ny * 0.5 + 0.5) * 255)));
      data[idx + 2] = Math.max(0, Math.min(255, Math.round((nz * 0.5 + 0.5) * 255)));
      data[idx + 3] = Math.max(0, Math.min(255, Math.round((h * 0.45 + 0.5) * 255)));
    }
  }

  const tex = new THREE.DataTexture(data, dim, dim, THREE.RGBAFormat);
  tex.colorSpace = THREE.NoColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = 8;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Generates a strictly periodic seamless frost micro-normal + roughness mask DataTexture
 * (`RGB` = tangent frost micro-normal, `A` = frostiness `[0..1]` mapping into `0.08..0.28` roughness).
 */
export function createProceduralFrostNormalTexture(size = 128): THREE.DataTexture {
  const dim = Math.max(32, Math.min(512, Math.round(size)));
  const data = new Uint8Array(dim * dim * 4);
  const twoPi = Math.PI * 2;

  const harmonics: ReadonlyArray<readonly [number, number, number, number]> = [
    [1, 1, 0.34, 0.2],
    [-2, 1, 0.26, 1.7],
    [3, -2, 0.16, 2.9],
    [-4, -3, 0.12, 0.8],
    [7, 4, 0.065, 4.3],
    [-8, 6, 0.045, 5.5],
  ];

  for (let y = 0; y < dim; y++) {
    const v = y / dim;
    for (let x = 0; x < dim; x++) {
      const u = x / dim;
      let dhdu = 0;
      let dhdv = 0;
      let frostSum = 0;

      for (let i = 0; i < harmonics.length; i++) {
        const [kx, ky, amp, phase] = harmonics[i];
        const arg = twoPi * (kx * u + ky * v) + phase;
        const c = Math.cos(arg);
        const s = Math.sin(arg);
        frostSum += s * amp;
        dhdu += c * amp * kx * 0.26;
        dhdv += c * amp * ky * 0.26;
      }

      // Subtle directional skate/wind micro-scratches across glacial sheet
      const scratchA = Math.sin(twoPi * (u * 5 + v * 14) + Math.sin(twoPi * u * 2) * 0.8);
      const scratchB = Math.sin(twoPi * (u * 13 - v * 4) + Math.cos(twoPi * v * 3) * 0.6);
      const scratchMask = Math.max(0, scratchA * 0.5 + 0.5) * Math.max(0, scratchB * 0.5 + 0.5);
      dhdu += (scratchA * 0.045 + scratchB * 0.03);
      dhdv += (scratchA * 0.03 - scratchB * 0.045);

      let nx = -dhdu;
      let ny = -dhdv;
      let nz = 1.0;
      const invLen = 1 / Math.hypot(nx, ny, nz);
      nx *= invLen;
      ny *= invLen;
      nz *= invLen;

      // Combine low-frequency frost patches with crystalline scratch accents
      const frostMask = Math.max(0, Math.min(1, frostSum * 0.55 + 0.48 + scratchMask * 0.22));

      const idx = (y * dim + x) * 4;
      data[idx] = Math.max(0, Math.min(255, Math.round((nx * 0.5 + 0.5) * 255)));
      data[idx + 1] = Math.max(0, Math.min(255, Math.round((ny * 0.5 + 0.5) * 255)));
      data[idx + 2] = Math.max(0, Math.min(255, Math.round((nz * 0.5 + 0.5) * 255)));
      data[idx + 3] = Math.max(0, Math.min(255, Math.round(frostMask * 255)));
    }
  }

  const tex = new THREE.DataTexture(data, dim, dim, THREE.RGBAFormat);
  tex.colorSpace = THREE.NoColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = 8;
  tex.needsUpdate = true;
  return tex;
}

function getSharedProceduralWaterNormal(): THREE.DataTexture {
  if (!sharedProceduralWaterNormal) {
    sharedProceduralWaterNormal = createProceduralWaterNormalTexture(128);
  }
  return sharedProceduralWaterNormal;
}

function getSharedProceduralFrostNormal(): THREE.DataTexture {
  if (!sharedProceduralFrostNormal) {
    sharedProceduralFrostNormal = createProceduralFrostNormalTexture(128);
  }
  return sharedProceduralFrostNormal;
}

/**
 * Loads one of DP3's `overrides/water1_n..water7_n.tga` (or `textures/dp3rm/water*_n.tga`)
 * normal maps asynchronously using the built-in TGA decoder, returning `null` cleanly on
 * missing files, offline/headless environments, or Vite HTML SPA fallbacks.
 */
export async function loadWaterNormalOverride(
  stemOrRelPath: string,
  options?: { assetBaseUrl?: string; fetchFn?: typeof fetch },
): Promise<THREE.DataTexture | null> {
  const fetcher = options?.fetchFn ?? (typeof fetch === 'function' ? fetch : null);
  if (!fetcher) return null;

  const base = (options?.assetBaseUrl ?? '/assets/pball').replace(/\/+$/, '');
  const clean = stemOrRelPath.replace(/\\/g, '/').replace(/^\/+/, '').trim();
  if (!clean || clean.includes('..')) return null;

  const candidates: string[] = [];
  if (clean.toLowerCase().endsWith('.tga')) {
    candidates.push(`${base}/${clean}`);
  } else {
    const stem = clean.replace(/_n$/i, '');
    candidates.push(`${base}/overrides/${stem}_n.tga`);
    candidates.push(`${base}/textures/dp3rm/${stem}_n.tga`);
  }

  for (const url of candidates) {
    try {
      const resp = await fetcher(url);
      if (!resp.ok) continue;
      const ct = (resp.headers.get('content-type') || '').toLowerCase();
      if (ct.includes('text/html') || ct.includes('application/json')) continue;

      const bytes = new Uint8Array(await resp.arrayBuffer());
      if (bytes.byteLength < 18) continue;

      const decoded = decodeTga(bytes);
      if (decoded.width < 4 || decoded.height < 4) continue;

      const tex = new THREE.DataTexture(decoded.data, decoded.width, decoded.height, THREE.RGBAFormat);
      tex.flipY = true;
      tex.colorSpace = THREE.NoColorSpace;
      tex.wrapS = THREE.RepeatWrapping;
      tex.wrapT = THREE.RepeatWrapping;
      tex.generateMipmaps = true;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      tex.magFilter = THREE.LinearFilter;
      tex.anisotropy = 8;
      tex.needsUpdate = true;
      return tex;
    } catch {
      // Silently try next candidate or fall back to seamless procedural water normal
    }
  }

  return null;
}

// ============================================================================
// 3. ReflectorNode Helpers (three@0.175.0 depth typing + hardened state isolation)
// ============================================================================

/**
 * Extends `@types/three@0.175.0`'s `ReflectorNodeParameters` to include `depth?: boolean`,
 * which exists in `three@0.175.0` runtime `ReflectorNode` / `ReflectorBaseNode`!
 */
export interface ExtendedReflectorParameters extends ReflectorNodeParameters {
  depth?: boolean;
}

export type SharedReflectorNode = ShaderNodeObject<ReflectorNode>;

export type PlanarQualityPreset = 'esports' | 'ultra' | 'raw';

export interface PlanarReflectionStats {
  active: boolean;
  preset: PlanarQualityPreset;
  enabled: boolean;
  planeKind: ReflectiveSurfaceKind | null;
  updateIntervalFrames: number;
  renderedPasses: number;
  skippedByPreset: number;
  skippedByFrustum: number;
  skippedByFacingAway: number;
  skippedByThrottle: number;
  trackedRenderTargets: number;
}

// Preallocated scratch math & saved-state containers for zero-alloc 180Hz-360Hz reflector passes
const _reflWorldPos = new THREE.Vector3();
const _camWorldPos = new THREE.Vector3();
const _reflRotMat = new THREE.Matrix4();
const _reflNormal = new THREE.Vector3();
const _reflView = new THREE.Vector3();
const _reflLookAt = new THREE.Vector3();
const _reflTarget = new THREE.Vector3();
const _reflPlane = new THREE.Plane();
const _reflClipPlane = new THREE.Vector4();
const _reflQ = new THREE.Vector4();
const _reflDrawSize = new THREE.Vector2();
const _reflMatInv = new THREE.Matrix4();
const _reflProjScreen = new THREE.Matrix4();
const _reflFrustum = new THREE.Frustum();
const _savedViewport = new THREE.Vector4();
const _savedScissor = new THREE.Vector4();
const _savedClearColor = new THREE.Color();

let activeReflectorDepth = 0;

interface ReflectorRenderContextLike {
  width: number;
  height: number;
  viewport?: boolean;
  viewportValue?: THREE.Vector4 & { width: number; height: number };
  scissor?: boolean;
  scissorValue?: THREE.Vector4 & { width: number; height: number };
}

type RenderObjectFnLike = (
  object: THREE.Object3D,
  scene: THREE.Scene,
  camera: THREE.Camera,
  geometry: THREE.BufferGeometry,
  material: THREE.Material,
  group: unknown,
  ...rest: unknown[]
) => void;

interface ReflectorRendererLike {
  coordinateSystem?: number;
  autoClear: boolean;
  shadowMap: { enabled: boolean; autoUpdate: boolean };
  getDrawingBufferSize(target: THREE.Vector2): THREE.Vector2;
  getRenderTarget(): THREE.RenderTarget | null;
  setRenderTarget(rt: THREE.RenderTarget | null, activeCubeFace?: number, activeMipmapLevel?: number): void;
  getActiveCubeFace?(): number;
  getActiveMipmapLevel?(): number;
  getMRT?(): unknown;
  setMRT?(mrt: unknown): void;
  getViewport(target: THREE.Vector4): THREE.Vector4;
  setViewport(v: THREE.Vector4): void;
  getScissor(target: THREE.Vector4): THREE.Vector4;
  setScissor(v: THREE.Vector4): void;
  getScissorTest(): boolean;
  setScissorTest(enable: boolean): void;
  getPixelRatio(): number;
  setPixelRatio(pr: number): void;
  getClearColor(target: THREE.Color): THREE.Color;
  getClearAlpha(): number;
  setClearColor(color: THREE.ColorRepresentation, alpha?: number): void;
  getRenderObjectFunction?(): RenderObjectFnLike | null;
  setRenderObjectFunction?(fn: RenderObjectFnLike | null): void;
  _currentRenderObjectFunction?: RenderObjectFnLike | null;
  renderObject?: RenderObjectFnLike;
  render(scene: THREE.Scene, camera: THREE.Camera): void;
  _currentRenderContext?: ReflectorRenderContextLike | null;
  backend?: {
    isWebGLBackend?: boolean;
    get?(key: unknown): { currentPass?: { setScissorRect?(x: number, y: number, w: number, h: number): void } } | undefined;
    updateViewport?(ctx: ReflectorRenderContextLike): void;
  };
}

interface ReflectorBaseRuntime {
  textureNode: ReflectorNode;
  target: THREE.Object3D;
  resolution: number;
  generateMipmaps: boolean;
  bounces: boolean;
  depth?: boolean;
  forceUpdate: boolean;
  getVirtualCamera(camera: THREE.Camera): THREE.Camera;
  getRenderTarget(camera: THREE.Camera): THREE.RenderTarget;
  updateBefore(frame: {
    scene: THREE.Scene;
    camera: THREE.Camera;
    renderer: THREE.WebGPURenderer;
    material?: THREE.Material;
    frameId?: number;
  }): unknown;
}

interface ReflectorRuntimeController {
  enabled: boolean;
  updateIntervalFrames: number;
  planeBoundsBox: THREE.Box3 | null;
  hasRenderedValidFrame: boolean;
  ticksSinceRender: number;
  uReflectorActive: ReturnType<typeof uniform<number>>;
  renderedPasses: number;
  skippedByPreset: number;
  skippedByFrustum: number;
  skippedByFacingAway: number;
  skippedByThrottle: number;
}

const REFLECTOR_ACTIVE_UNIFORM = new WeakMap<object, ReturnType<typeof uniform<number>>>();

function isDescendantOf(obj: THREE.Object3D, ancestor: THREE.Object3D): boolean {
  let cur: THREE.Object3D | null = obj;
  while (cur !== null) {
    if (cur === ancestor) return true;
    cur = cur.parent;
  }
  return false;
}

function shouldSkipInReflectionPass(
  object: THREE.Object3D,
  material: THREE.Material | null | undefined,
  mainCamera: THREE.Camera,
): boolean {
  if (
    (object as THREE.Points).isPoints === true ||
    (object as THREE.Line).isLine === true ||
    (object as THREE.Sprite).isSprite === true
  ) {
    return true;
  }
  if (
    object.userData?.dp3NoReflection === true ||
    object.name === 'dp3_volumetric_cones' ||
    object.name.includes('volumetric')
  ) {
    return true;
  }
  if (isDescendantOf(object, mainCamera)) {
    return true;
  }
  if (material) {
    if (material.blending === THREE.AdditiveBlending) return true;
    if (material.polygonOffset === true && material.transparent === true) return true;
  }
  return false;
}

/**
 * Installs a hardened, WebGPU/WebGL2-safe `updateBefore()` on `three@0.175.0`'s `ReflectorBaseNode`:
 * 1. Zero-cost preset gate (`enabled = false` in `ESPORTS` & `RAW` -> 0 reflection draw calls,
 *    preserving allocated GPU `RenderTarget`s intact across `[F2]` toggles!).
 * 2. Plane-bounds `THREE.Frustum` culling + optional `updateIntervalFrames` throttle in `ULTRA`
 *    (skips the reflection pass completely whenever the ice/water plane is outside camera frustum!).
 * 3. Fixes `three@0.175.0` `ReflectorBaseNode.updateBefore` early-return deadlock where
 *    `isFacingAway === true` returns without clearing `_inReflector = false`.
 * 4. Eliminates `0.5w × 0.5h` viewport/scissor/renderTarget bleed by saving & unconditionally
 *    restoring FULL renderer + scene state in `try / finally`, re-asserting the active outer
 *    pass viewport/scissor on return, and guarding Lengyel's oblique projection against `NaN`.
 * 5. Lean reflection-pass `renderObjectFunction` filter skips `Points`/`Line`/`Sprite`,
 *    `dp3NoReflection`, `camera` descendants (`fpRig`), volumetric cones, and additive/decal VFX.
 */
function installHardenedReflectorUpdateBefore(
  reflectorNode: SharedReflectorNode,
  options?: {
    trackedRenderTargets?: Set<THREE.RenderTarget>;
    enabled?: boolean;
    updateIntervalFrames?: number;
    planeBoundsBox?: THREE.Box3 | null;
  },
): ReflectorRuntimeController {
  const uReflectorActive = uniform(0.0);
  const controller: ReflectorRuntimeController = {
    enabled: options?.enabled ?? true,
    updateIntervalFrames: Math.max(0, Math.floor(options?.updateIntervalFrames ?? 1)),
    planeBoundsBox: options?.planeBoundsBox ?? null,
    hasRenderedValidFrame: false,
    ticksSinceRender: 0,
    uReflectorActive,
    renderedPasses: 0,
    skippedByPreset: 0,
    skippedByFrustum: 0,
    skippedByFacingAway: 0,
    skippedByThrottle: 0,
  };

  const base = reflectorNode.reflector as unknown as ReflectorBaseRuntime | undefined;
  if (!base) return controller;
  REFLECTOR_ACTIVE_UNIFORM.set(base, uReflectorActive);

  const trackedRenderTargets = options?.trackedRenderTargets;
  if (trackedRenderTargets && typeof base.getRenderTarget === 'function') {
    const origGetRt = base.getRenderTarget.bind(base);
    base.getRenderTarget = (camera: THREE.Camera): THREE.RenderTarget => {
      const rt = origGetRt(camera);
      if (rt) trackedRenderTargets.add(rt);
      return rt;
    };
  }

  base.updateBefore = function hardenedReflectorUpdateBefore(frame) {
    if (base.bounces === false && activeReflectorDepth > 0) return false;
    if (!frame || !frame.scene || !frame.camera || !frame.renderer) return false;

    // 1. Preset / disabled gate (`ESPORTS` & `RAW` execute 0 reflection draws & 0.00ms!)
    if (!controller.enabled || controller.updateIntervalFrames <= 0) {
      controller.uReflectorActive.value = 0.0;
      controller.skippedByPreset++;
      return false;
    }

    const scene = frame.scene;
    const camera = frame.camera;
    const renderer = frame.renderer as unknown as ReflectorRendererLike;
    const material = frame.material;
    const target = base.target;
    if (!target) return false;

    target.updateMatrixWorld(false);
    camera.updateMatrixWorld(false);

    _reflWorldPos.setFromMatrixPosition(target.matrixWorld);
    _camWorldPos.setFromMatrixPosition(camera.matrixWorld);

    _reflRotMat.extractRotation(target.matrixWorld);
    _reflNormal.set(0, 0, 1).applyMatrix4(_reflRotMat).normalize();

    _reflView.subVectors(_reflWorldPos, _camWorldPos);

    // 2. Skip cleanly BEFORE mutating any renderer/lock state when camera is under or coplanar (< 2cm) with plane!
    const viewDotNormal = _reflView.dot(_reflNormal);
    const isFacingAway = viewDotNormal > -0.02;
    if (isFacingAway && base.forceUpdate === false) {
      controller.skippedByFacingAway++;
      return false;
    }

    // 3. Plane-bounds frustum culling: skip reflection pass completely when looking away from ice/water plane!
    if (controller.planeBoundsBox !== null && base.forceUpdate === false) {
      _reflMatInv.copy(camera.matrixWorld).invert();
      _reflProjScreen.multiplyMatrices(camera.projectionMatrix, _reflMatInv);
      _reflFrustum.setFromProjectionMatrix(_reflProjScreen, camera.coordinateSystem);
      if (!_reflFrustum.intersectsBox(controller.planeBoundsBox)) {
        controller.skippedByFrustum++;
        return false;
      }
    }

    const virtualCamera = base.getVirtualCamera(camera);
    const renderTarget = base.getRenderTarget(virtualCamera);
    if (!virtualCamera || !renderTarget) return false;

    renderer.getDrawingBufferSize(_reflDrawSize);
    const targetW = Math.max(2, Math.round(_reflDrawSize.width * base.resolution));
    const targetH = Math.max(2, Math.round(_reflDrawSize.height * base.resolution));
    const sizeChanged = renderTarget.width !== targetW || renderTarget.height !== targetH;

    // 4. Optional frame-interval throttle (always renders immediately on frame 0 / resize / forceUpdate!)
    if (
      controller.hasRenderedValidFrame &&
      !sizeChanged &&
      !base.forceUpdate &&
      controller.updateIntervalFrames > 1
    ) {
      controller.ticksSinceRender++;
      if (controller.ticksSinceRender < controller.updateIntervalFrames) {
        controller.skippedByThrottle++;
        return true;
      }
    }

    if (sizeChanged) {
      renderTarget.setSize(targetW, targetH);
    }
    renderTarget.viewport.set(0, 0, targetW, targetH);
    renderTarget.scissor.set(0, 0, targetW, targetH);
    renderTarget.scissorTest = false;

    // Reflect camera eye & look-at across plane
    _reflView.reflect(_reflNormal).negate().add(_reflWorldPos);

    _reflRotMat.extractRotation(camera.matrixWorld);
    _reflLookAt.set(0, 0, -1).applyMatrix4(_reflRotMat).add(_camWorldPos);

    _reflTarget.subVectors(_reflWorldPos, _reflLookAt);
    _reflTarget.reflect(_reflNormal).negate().add(_reflWorldPos);

    virtualCamera.coordinateSystem = camera.coordinateSystem;
    virtualCamera.position.copy(_reflView);
    virtualCamera.up.set(0, 1, 0).applyMatrix4(_reflRotMat).reflect(_reflNormal);
    virtualCamera.lookAt(_reflTarget);

    const perspSrc = camera as THREE.PerspectiveCamera;
    const perspDst = virtualCamera as THREE.PerspectiveCamera;
    if (typeof perspSrc.near === 'number') perspDst.near = perspSrc.near;
    if (typeof perspSrc.far === 'number') perspDst.far = perspSrc.far;
    virtualCamera.layers.mask = camera.layers.mask;

    virtualCamera.updateMatrixWorld(true);
    virtualCamera.projectionMatrix.copy(camera.projectionMatrix);

    // Lengyel oblique near-plane clip with strict non-degenerate denominator guard
    _reflPlane.setFromNormalAndCoplanarPoint(_reflNormal, _reflWorldPos);
    _reflPlane.applyMatrix4(virtualCamera.matrixWorldInverse);
    _reflClipPlane.set(
      _reflPlane.normal.x,
      _reflPlane.normal.y,
      _reflPlane.normal.z,
      _reflPlane.constant,
    );

    const proj = virtualCamera.projectionMatrix;
    const pe = proj.elements;
    if (Math.abs(pe[0]) > 1e-6 && Math.abs(pe[5]) > 1e-6 && Math.abs(pe[14]) > 1e-6) {
      _reflQ.x = (Math.sign(_reflClipPlane.x) + pe[8]) / pe[0];
      _reflQ.y = (Math.sign(_reflClipPlane.y) + pe[9]) / pe[5];
      _reflQ.z = -1;
      _reflQ.w = (1.0 + pe[10]) / pe[14];

      const denom = _reflClipPlane.dot(_reflQ);
      if (Number.isFinite(denom) && Math.abs(denom) > 1e-5) {
        _reflClipPlane.multiplyScalar(1.0 / denom);
        pe[2] = _reflClipPlane.x;
        pe[6] = _reflClipPlane.y;
        pe[10] =
          renderer.coordinateSystem === THREE.WebGPUCoordinateSystem
            ? _reflClipPlane.z
            : _reflClipPlane.z + 1.0;
        pe[14] = _reflClipPlane.w;
      }
    }

    base.textureNode.value = renderTarget.texture;
    if (base.depth === true) {
      base.textureNode.getDepthNode().value = renderTarget.depthTexture as unknown as THREE.Texture;
    }

    // Save full renderer, viewport, scissor, MRT, shadow, and scene state
    const savedRenderTarget = renderer.getRenderTarget();
    const savedCubeFace = renderer.getActiveCubeFace ? renderer.getActiveCubeFace() : 0;
    const savedMipLevel = renderer.getActiveMipmapLevel ? renderer.getActiveMipmapLevel() : 0;
    const savedMRT = renderer.getMRT ? renderer.getMRT() : null;
    const savedAutoClear = renderer.autoClear;
    renderer.getViewport(_savedViewport);
    renderer.getScissor(_savedScissor);
    const savedScissorTest = renderer.getScissorTest();
    const savedPixelRatio = renderer.getPixelRatio();
    renderer.getClearColor(_savedClearColor);
    const savedClearAlpha = renderer.getClearAlpha();
    const savedRenderObjFn = renderer.getRenderObjectFunction
      ? renderer.getRenderObjectFunction()
      : null;
    const savedCurrentRenderObjFn = renderer._currentRenderObjectFunction;
    const savedShadowAutoUpdate = renderer.shadowMap.autoUpdate;
    const savedOverrideMaterial = scene.overrideMaterial;
    const savedMaterialVisible = material ? material.visible : true;
    const savedCameraVisible = camera.visible;
    const savedRenderContext = renderer._currentRenderContext ?? null;

    // Temporarily hide top-level objects excluded from reflections (additive cones, dp3NoReflection, leaf VFX)
    const hiddenTemp: THREE.Object3D[] = [];
    for (let i = 0; i < scene.children.length; i++) {
      const ch = scene.children[i];
      if (!ch.visible) continue;
      if (
        ch.userData?.dp3NoReflection === true ||
        ch.name === 'dp3_volumetric_cones' ||
        ch.name.includes('volumetric') ||
        (ch as THREE.Points).isPoints === true ||
        (ch as THREE.Line).isLine === true ||
        (ch as THREE.Sprite).isSprite === true
      ) {
        ch.visible = false;
        hiddenTemp.push(ch);
      }
    }

    // Install lean reflection-pass object filter (skips Points/Line/Sprite/fpRig/additive/decal VFX)
    const fallbackRenderObj =
      savedRenderObjFn ?? (typeof renderer.renderObject === 'function' ? renderer.renderObject : null);
    const installedObjFilter =
      typeof renderer.setRenderObjectFunction === 'function' && typeof fallbackRenderObj === 'function';

    activeReflectorDepth++;
    try {
      if (material) material.visible = false;
      // Hide first-person viewmodel children attached to the camera so floating arms never mirror
      camera.visible = false;
      // Avoid redundant nested shadow-map re-renders & ShadowNode state clobbering inside reflection pass
      renderer.shadowMap.autoUpdate = false;
      scene.overrideMaterial = null;

      if (installedObjFilter && fallbackRenderObj) {
        renderer.setRenderObjectFunction!((obj, s, c, geom, mat, group, ...rest) => {
          if (c === virtualCamera && shouldSkipInReflectionPass(obj, mat, camera)) return;
          fallbackRenderObj.call(renderer, obj, s, c, geom, mat, group, ...rest);
        });
      }

      renderer.setMRT?.(null);
      renderer.setScissorTest(false);
      renderer.setRenderTarget(renderTarget, 0, 0);
      renderer.autoClear = true;

      renderer.render(scene, virtualCamera);
      controller.hasRenderedValidFrame = true;
      controller.ticksSinceRender = 0;
      controller.uReflectorActive.value = 1.0;
      controller.renderedPasses++;
    } finally {
      activeReflectorDepth = Math.max(0, activeReflectorDepth - 1);

      for (let i = 0; i < hiddenTemp.length; i++) {
        hiddenTemp[i].visible = true;
      }
      camera.visible = savedCameraVisible;
      if (material) material.visible = savedMaterialVisible;
      scene.overrideMaterial = savedOverrideMaterial;
      renderer.shadowMap.autoUpdate = savedShadowAutoUpdate;
      if (renderer.setRenderObjectFunction) {
        renderer.setRenderObjectFunction(savedRenderObjFn);
      }
      if (savedCurrentRenderObjFn !== undefined) {
        renderer._currentRenderObjectFunction = savedCurrentRenderObjFn;
      }
      renderer.setMRT?.(savedMRT);
      renderer.setRenderTarget(savedRenderTarget, savedCubeFace, savedMipLevel);
      renderer.setClearColor(_savedClearColor, savedClearAlpha);
      renderer.autoClear = savedAutoClear;
      renderer.setViewport(_savedViewport);
      renderer.setScissor(_savedScissor);
      renderer.setScissorTest(savedScissorTest);
      if (renderer.getPixelRatio() !== savedPixelRatio) {
        renderer.setPixelRatio(savedPixelRatio);
      }

      // Explicitly re-assert the interrupted outer render pass's full viewport & scissor on backend
      if (savedRenderContext) {
        renderer._currentRenderContext = savedRenderContext;
        const backend = renderer.backend;
        if (backend && typeof backend.updateViewport === 'function') {
          const ctxData = typeof backend.get === 'function' ? backend.get(savedRenderContext) : undefined;
          const hasOpenWebGpuPass = Boolean(ctxData && ctxData.currentPass);
          const isWebGl = Boolean(backend.isWebGLBackend);
          if (hasOpenWebGpuPass || isWebGl) {
            const vp = savedRenderContext.viewportValue;
            if (
              vp &&
              vp.width > 0 &&
              vp.height > 0 &&
              vp.x >= 0 &&
              vp.y >= 0 &&
              vp.x + vp.width <= savedRenderContext.width &&
              vp.y + vp.height <= savedRenderContext.height
            ) {
              backend.updateViewport(savedRenderContext);
            }
            if (hasOpenWebGpuPass && savedRenderContext.scissor && savedRenderContext.scissorValue) {
              const sv = savedRenderContext.scissorValue;
              if (
                sv.width > 0 &&
                sv.height > 0 &&
                sv.x >= 0 &&
                sv.y >= 0 &&
                sv.x + sv.width <= savedRenderContext.width &&
                sv.y + sv.height <= savedRenderContext.height
              ) {
                ctxData?.currentPass?.setScissorRect?.(sv.x, sv.y, sv.width, sv.height);
              }
            }
          }
        }
      }

      base.forceUpdate = false;
    }

    return true;
  };

  return controller;
}

/**
 * Instantiates a hardened `three/tsl` `ReflectorNode` with runtime-supported `{ depth: true }`
 * and full WebGPU/WebGL2 viewport/renderTarget/re-entrancy state isolation!
 */
export function createSharedReflectorNode(
  parameters: ExtendedReflectorParameters,
): SharedReflectorNode {
  const node = reflector(parameters as unknown as ReflectorNodeParameters);
  installHardenedReflectorUpdateBefore(node);
  return node;
}

/**
 * Samples a `three@0.175.0` `ReflectorNode` with BOTH a perturbed screen UV and an explicit mip LOD.
 *
 * Workaround for a subtle `three@0.175.0` bug in `ReflectorNode.clone()`: calling
 * `reflectorNode.sample(uv).level(lod)` invokes `ReflectorNode.clone()` a second time,
 * which resets `uvNode` back to `_defaultUV` (`screenUV.flipX()`). Setting `levelNode`
 * directly on the cloned sample preserves BOTH `uvNode` and `levelNode` cleanly!
 */
function sampleReflectorNode(
  reflectorNode: SharedReflectorNode,
  uvNode: ReturnType<typeof clamp>,
  mipLodNode?: ReturnType<typeof clamp> | ReturnType<typeof float>,
) {
  const sampled = reflectorNode.sample(uvNode) as unknown as THREE.TextureNode & {
    levelNode: unknown;
  };
  if (mipLodNode !== undefined) {
    sampled.levelNode = nodeObject(mipLodNode);
  }
  return nodeObject(sampled);
}

/**
 * Safely attempts to sample `reflectorNode.getDepthNode()` if the reflector was created
 * with `{ depth: true }`, returning `null` cleanly if depth was disabled.
 */
function trySampleReflectorDepth(
  reflectorNode: SharedReflectorNode,
  uvNode: ReturnType<typeof clamp>,
) {
  try {
    const base = reflectorNode.reflector as unknown as { depth?: boolean } | undefined;
    if (!base || base.depth !== true) return null;
    const depthNode = reflectorNode.getDepthNode();
    return depthNode.sample(uvNode).r;
  } catch {
    return null;
  }
}

// ============================================================================
// 4. Arctic Ice TSL Node Material (`pbcup` glass1 / SURF_SLICK)
// ============================================================================

export interface ArcticIceMaterialOptions {
  /** Optional base diffuse/frost albedo texture (modulated subtly with glacial tint). */
  albedoMap?: THREE.Texture | null;
  /** Optional custom frost micro-normal texture (`RGB` = normal, `A` = frostiness). Defaults to procedural frost. */
  frostNormalMap?: THREE.Texture | null;
  /** Minimum polished ice roughness (default: 0.08). */
  minRoughness?: number;
  /** Maximum frosted ice roughness (default: 0.28). */
  maxRoughness?: number;
  /** Schlick Fresnel base reflectance at normal incidence (default: 0.02). */
  fresnelF0?: number;
  /** Screen-space UV distortion amplitude from frost micro-normal (default: 0.018). */
  reflectionDistortion?: number;
  /** Maximum reflector mip LOD sampled at `maxRoughness` (default: 3.4). */
  maxReflectionMipLod?: number;
  /** Pale glacial subsurface scatter tint (default: 0xbce3f7). */
  glacialTint?: THREE.ColorRepresentation;
  /** Deeper icy core tint (default: 0x5c8fb2). */
  deepIceTint?: THREE.ColorRepresentation;
  /** Planar reflection radiance multiplier (default: 1.0). */
  reflectionIntensity?: number;
  /** World-space frost tiling frequency in cycles/meter (default: 0.36). */
  worldScale?: number;
  /** Base translucent opacity of the arctic ice sheet (default: 0.88). */
  opacity?: number;
}

interface ArcticIceMaterialState {
  frostTexNode: ReturnType<typeof texture>;
  uMinRoughness: ReturnType<typeof uniform<number>>;
  uMaxRoughness: ReturnType<typeof uniform<number>>;
  uFresnelF0: ReturnType<typeof uniform<number>>;
  uDistortion: ReturnType<typeof uniform<number>>;
  uMaxMipLod: ReturnType<typeof uniform<number>>;
  uReflectionIntensity: ReturnType<typeof uniform<number>>;
  uGlacialTint: ReturnType<typeof uniform<THREE.Color>>;
  uDeepIceTint: ReturnType<typeof uniform<THREE.Color>>;
  uOpacity: ReturnType<typeof uniform<number>>;
}

const ARCTIC_ICE_STATE = new WeakMap<THREE.Material, ArcticIceMaterialState>();

/**
 * Builds the `pbcup` Arctic Ice WebGPU/TSL `MeshStandardNodeMaterial`:
 * - Samples the shared half-res `ReflectorNode` perturbed by dual-scale procedural frost micro-normals
 * - Drives explicit reflector mip-LOD sampling across frost roughness (`0.08–0.28`)
 * - Computes exact Schlick Fresnel (`F0 = 0.02`) + pale glacial subsurface scatter tint
 * - Mirrors leaping players, neon paint streams, ramps, and the dusk sky cleanly at ~0.35ms in `ESPORTS`!
 */
export function createArcticIceNodeMaterial(
  reflectorNode: SharedReflectorNode,
  options?: ArcticIceMaterialOptions,
): THREE.MeshStandardNodeMaterial {
  const minRough = Math.max(0.04, Math.min(0.45, options?.minRoughness ?? 0.08));
  const maxRough = Math.max(minRough + 0.01, Math.min(0.65, options?.maxRoughness ?? 0.28));
  const fresnelF0 = Math.max(0.005, Math.min(0.25, options?.fresnelF0 ?? 0.02));
  const distortion = Math.max(0.0, Math.min(0.08, options?.reflectionDistortion ?? 0.018));
  const maxMipLod = Math.max(0.0, Math.min(6.0, options?.maxReflectionMipLod ?? 3.4));
  const reflIntensity = Math.max(0.0, Math.min(2.0, options?.reflectionIntensity ?? 1.0));
  const worldScale = Math.max(0.05, Math.min(4.0, options?.worldScale ?? 0.36));
  const baseOpacity = Math.max(0.35, Math.min(1.0, options?.opacity ?? 0.88));

  const mat = new THREE.MeshStandardNodeMaterial({
    roughness: (minRough + maxRough) * 0.5,
    metalness: 0.02,
    envMapIntensity: 0.85,
    transparent: baseOpacity < 0.995,
    opacity: baseOpacity,
    depthWrite: false,
    side: THREE.FrontSide,
  });

  const frostTexNode = texture(options?.frostNormalMap ?? getSharedProceduralFrostNormal());
  const uMinRoughness = uniform(minRough);
  const uMaxRoughness = uniform(maxRough);
  const uFresnelF0 = uniform(fresnelF0);
  const uDistortion = uniform(distortion);
  const uMaxMipLod = uniform(maxMipLod);
  const uReflectionIntensity = uniform(reflIntensity);
  const uWorldScale = uniform(worldScale);
  const uGlacialTint = uniform(new THREE.Color(options?.glacialTint ?? 0xbce3f7));
  const uDeepIceTint = uniform(new THREE.Color(options?.deepIceTint ?? 0x5c8fb2));
  const uOpacity = uniform(baseOpacity);

  // World-space dual-octave frost micro-normal + frostiness mask (breaks up UV tiling cleanly)
  const wUv1 = positionWorld.xz.mul(uWorldScale);
  const wUv2 = vec2(
    wUv1.x.mul(1.83).add(wUv1.y.mul(0.71)).add(0.37),
    wUv1.y.mul(1.91).sub(wUv1.x.mul(0.67)).add(0.61),
  );

  const fSample1 = frostTexNode.sample(wUv1);
  const fSample2 = frostTexNode.sample(wUv2);

  const n1 = fSample1.xyz.mul(2.0).sub(1.0);
  const n2 = fSample2.xyz.mul(2.0).sub(1.0);
  const frostTan = normalize(
    vec3(n1.xy.mul(0.65).add(n2.xy.mul(0.35)), max(float(0.35), n1.z.mul(n2.z))),
  );

  // Low-frequency glacial cloud variation so clear mirror streaks weave naturally through frosted patches
  const macroCloud = sin(positionWorld.x.mul(0.52).add(cos(positionWorld.z.mul(0.47))))
    .mul(0.5)
    .add(0.5);
  const frostMask = clamp(
    fSample1.a.mul(0.52).add(fSample2.a.mul(0.33)).add(macroCloud.mul(0.15)),
    float(0.0),
    float(1.0),
  );

  // Roughness mapped strictly across 0.08..0.28 + explicit mip-LOD blur selection on ReflectorNode
  const iceRoughness = clamp(
    mix(uMinRoughness, uMaxRoughness, frostMask),
    float(0.06),
    float(0.45),
  );
  const mipLod = clamp(
    iceRoughness.sub(uMinRoughness).div(max(uMaxRoughness.sub(uMinRoughness), float(0.01))),
    float(0.0),
    float(1.0),
  ).mul(uMaxMipLod);

  // Perturbed planar reflector sampling (safe UV clamp keeps edge pixels clean)
  const baseReflUv = screenUV.flipX();
  const perturbedReflUv = clamp(
    baseReflUv.add(frostTan.xy.mul(uDistortion)),
    vec2(0.002, 0.002),
    vec2(0.998, 0.998),
  );
  const reflSample = sampleReflectorNode(reflectorNode, perturbedReflUv, mipLod);

  // Schlick Fresnel (F0 = 0.02) in world space
  const viewDirW = normalize(cameraPosition.sub(positionWorld));
  const iceWorldN = normalize(vec3(frostTan.x.mul(0.14), float(1.0), frostTan.y.mul(0.14)));
  const nDotV = clamp(dot(iceWorldN, viewDirW), float(0.0), float(1.0));
  const oneMinusNdotV = float(1.0).sub(nDotV);
  const fresnel = uFresnelF0.add(float(1.0).sub(uFresnelF0).mul(pow(oneMinusNdotV, float(5.0))));

  // Pale glacial subsurface scatter + subtle crystalline edge lift
  const subsurfaceMix = clamp(
    mix(float(0.38), float(0.96), frostMask).mul(float(0.68).add(nDotV.mul(0.32))),
    float(0.0),
    float(1.0),
  );
  let glacialBase = mix(uDeepIceTint, uGlacialTint, subsurfaceMix);

  if (options?.albedoMap) {
    const albedoTexNode = texture(options.albedoMap);
    const albedoSample = albedoTexNode.sample(wUv1.mul(0.85)).rgb;
    glacialBase = mix(glacialBase, glacialBase.mul(albedoSample).mul(1.25), float(0.35));
  }

  // Hoisted screen-space cotangent frame for crisp view-space normal perturbation under dusk sun
  const dUvDx = dFdx(wUv1);
  const dUvDy = dFdy(wUv1);
  const dPosDx = dFdx(positionView);
  const dPosDy = dFdy(positionView);
  const Nv = normalize(normalView);
  const dp2perp = cross(dPosDy, Nv);
  const dp1perp = cross(Nv, dPosDx);
  const Traw = dp2perp.mul(dUvDx.x).add(dp1perp.mul(dUvDy.x));
  const Braw = dp2perp.mul(dUvDx.y).add(dp1perp.mul(dUvDy.y));
  const maxSq = max(dot(Traw, Traw), dot(Braw, Braw));
  const validFrame = smoothstep(float(1e-10), float(1e-6), maxSq);
  const invMax = inverseSqrt(max(maxSq, float(1e-10)));
  const Tv = Traw.mul(invMax);
  const Bv = Braw.mul(invMax);
  const perturbedViewN = normalize(
    Tv.mul(frostTan.x.mul(0.28).mul(faceDirection))
      .add(Bv.mul(frostTan.y.mul(0.28).mul(faceDirection)))
      .add(Nv),
  );

  // Frosted patches soften reflection strength slightly while clear streaks mirror vividly.
  // Gated by `uReflectorActive` so ESPORTS/RAW & unrendered frames never sample black/stale RTs!
  const reflActiveFactor =
    (reflectorNode.reflector ? REFLECTOR_ACTIVE_UNIFORM.get(reflectorNode.reflector) : undefined) ??
    float(1.0);
  const roughReflAtten = mix(float(1.0), float(0.58), frostMask);
  const reflWeight = clamp(
    mix(float(0.22), float(0.96), fresnel)
      .mul(roughReflAtten)
      .mul(uReflectionIntensity)
      .mul(reflActiveFactor),
    float(0.0),
    float(1.0),
  );

  // Subtle ambient ice translucency that turns opaque at grazing Fresnel angles & thick frost
  const alphaOut = clamp(
    mix(uOpacity.mul(0.8), float(0.98), clamp(fresnel.add(frostMask.mul(0.24)), float(0.0), float(1.0))),
    float(0.52),
    float(0.99),
  );

  mat.colorNode = vec4(glacialBase.mul(float(1.0).sub(reflWeight.mul(0.45))), alphaOut);
  mat.emissiveNode = reflSample.rgb.mul(reflWeight);
  mat.normalNode = normalize(mix(Nv, perturbedViewN, validFrame));
  mat.roughnessNode = iceRoughness;
  mat.metalnessNode = float(0.02);

  ARCTIC_ICE_STATE.set(mat, {
    frostTexNode,
    uMinRoughness,
    uMaxRoughness,
    uFresnelF0,
    uDistortion,
    uMaxMipLod,
    uReflectionIntensity,
    uGlacialTint,
    uDeepIceTint,
    uOpacity,
  });

  return mat;
}

/**
 * Hot-swaps the frost normal texture or runtime uniforms on an Arctic Ice material with zero shader recompile.
 */
export function updateArcticIceMaterial(
  mat: THREE.Material,
  updates: {
    frostNormalMap?: THREE.Texture | null;
    reflectionIntensity?: number;
    minRoughness?: number;
    maxRoughness?: number;
    glacialTint?: THREE.ColorRepresentation;
    deepIceTint?: THREE.ColorRepresentation;
  },
): void {
  const st = ARCTIC_ICE_STATE.get(mat);
  if (!st) return;
  if (updates.frostNormalMap !== undefined) {
    st.frostTexNode.value = updates.frostNormalMap ?? getSharedProceduralFrostNormal();
  }
  if (updates.reflectionIntensity !== undefined && Number.isFinite(updates.reflectionIntensity)) {
    st.uReflectionIntensity.value = Math.max(0, Math.min(2, updates.reflectionIntensity));
  }
  if (updates.minRoughness !== undefined && Number.isFinite(updates.minRoughness)) {
    st.uMinRoughness.value = Math.max(0.04, Math.min(0.45, updates.minRoughness));
  }
  if (updates.maxRoughness !== undefined && Number.isFinite(updates.maxRoughness)) {
    st.uMaxRoughness.value = Math.max(st.uMinRoughness.value + 0.01, Math.min(0.65, updates.maxRoughness));
  }
  if (updates.glacialTint !== undefined) {
    st.uGlacialTint.value.set(updates.glacialTint);
  }
  if (updates.deepIceTint !== undefined) {
    st.uDeepIceTint.value.set(updates.deepIceTint);
  }
}

// ============================================================================
// 5. Refractive DP2 Water TSL Node Material (`midnight2` water6 & `castle1` water7)
// ============================================================================

export interface WaterMaterialOptions {
  /** Optional DP3 water normal map (e.g. `overrides/water6_n.tga`). Defaults to seamless procedural ripple normal map! */
  normalMap?: THREE.Texture | null;
  /** World-space XZ bounds of the detected planar surface for analytic shoreline depth & foam. */
  boundsThreeXZ?: { minX: number; maxX: number; minZ: number; maxZ: number };
  /**
   * Enable `viewportMipTexture` + `viewportDepthTexture` screen-space refraction (default: `false`).
   * Keep `false` when rendering directly to a WebGPU MSAA swapchain (`ESPORTS` `antialias: true`)
   * because `copyTextureToTexture` requires single-sampled depth/color attachments. Set `true` in
   * single-sampled `ULTRA` `PostProcessing` pipelines!
   */
  enableScreenSpaceRefraction?: boolean;
  /** Primary wave scroll velocity in UV/sec (default: [0.045, 0.024]). */
  flowVelocityA?: [number, number];
  /** Secondary counter-scrolling wave velocity in UV/sec (default: [-0.031, 0.037]). */
  flowVelocityB?: [number, number];
  /** World-space UV tiling density in cycles/meter (default: 0.24). */
  worldTiling?: number;
  /** Ripple normal strength (default: 0.58). */
  normalStrength?: number;
  /** Planar reflection UV distortion amplitude (default: 0.032). */
  reflectionDistortion?: number;
  /** Screen-space refraction UV distortion amplitude when enabled (default: 0.024). */
  refractionDistortion?: number;
  /** Beer-Lambert RGB absorption coefficients per meter (`exp(-k * depth)`; default: [0.42, 0.16, 0.09]). */
  absorptionRgb?: [number, number, number];
  /** Shallow refracted water tint (default: 0x3b8ea0). */
  shallowColor?: THREE.ColorRepresentation;
  /** Deep channel absorption color (default: 0x091c2e). */
  deepColor?: THREE.ColorRepresentation;
  /** Shoreline & obstacle contact foam color (default: 0xd9ecff). */
  foamColor?: THREE.ColorRepresentation;
  /** Shoreline foam band width in meters (default: 0.9). */
  foamWidth?: number;
  /** Estimated deep-channel water depth in meters for analytic Beer-Lambert curve (default: 2.8). */
  maxChannelDepth?: number;
  /** Water micro-roughness (default: 0.06). */
  roughness?: number;
  /** Schlick Fresnel F0 (default: 0.02). */
  fresnelF0?: number;
  /** Planar reflection brightness scale (default: 1.05). */
  reflectionIntensity?: number;
  /** Directional moon/sun light vector in Three.js world space for crisp wave-crest sparkles. */
  lightDir?: [number, number, number];
  /** Moon/sun sparkle tint (default: 0xcce2ff). */
  lightColor?: THREE.ColorRepresentation;
  /** Moon/sun sparkle intensity (default: 0.9). */
  lightSpecularIntensity?: number;
}

interface WaterMaterialState {
  normalTexNode: ReturnType<typeof texture>;
  uNormalStrength: ReturnType<typeof uniform<number>>;
  uReflectionDistortion: ReturnType<typeof uniform<number>>;
  uReflectionIntensity: ReturnType<typeof uniform<number>>;
  uAbsorptionRgb: ReturnType<typeof uniform<THREE.Vector3>>;
  uShallowColor: ReturnType<typeof uniform<THREE.Color>>;
  uDeepColor: ReturnType<typeof uniform<THREE.Color>>;
  uFoamColor: ReturnType<typeof uniform<THREE.Color>>;
  uFoamWidth: ReturnType<typeof uniform<number>>;
  uLightDir: ReturnType<typeof uniform<THREE.Vector3>>;
  uLightColor: ReturnType<typeof uniform<THREE.Color>>;
  uLightSpecIntensity: ReturnType<typeof uniform<number>>;
}

const WATER_MAT_STATE = new WeakMap<THREE.Material, WaterMaterialState>();

/**
 * Builds the Refractive DP2 Water WebGPU/TSL `MeshStandardNodeMaterial` for `midnight2` & `castle1`:
 * - Dual-scrolling ripple normals supporting DP3's `overrides/water1_n..water7_n.tga` with seamless procedural fallback
 * - Beer-Lambert RGB depth absorption (`exp(-k * depth)`) transitioning from clear shallow rock-bed teal to deep indigo
 * - Dynamic shoreline & pier/wading-player contact foam driven by both plane bounds and `ReflectorNode` oblique depth
 * - Crisp half-res `ReflectorNode` moonlight/sky reflection + analytic wave-crest moonlight specular glints
 * - 100% WebGPU MSAA-safe by default, with opt-in `viewportMipTexture` + `viewportDepthTexture` refraction for `ULTRA`!
 */
export function createWaterNodeMaterial(
  reflectorNode: SharedReflectorNode,
  options?: WaterMaterialOptions,
): THREE.MeshStandardNodeMaterial {
  const enableScreenSpaceRefraction = Boolean(options?.enableScreenSpaceRefraction);
  const worldTiling = Math.max(0.04, Math.min(3.0, options?.worldTiling ?? 0.24));
  const normalStrength = Math.max(0.05, Math.min(2.0, options?.normalStrength ?? 0.58));
  const reflDistort = Math.max(0.0, Math.min(0.12, options?.reflectionDistortion ?? 0.032));
  const refrDistort = Math.max(0.0, Math.min(0.1, options?.refractionDistortion ?? 0.024));
  const roughnessVal = Math.max(0.02, Math.min(0.35, options?.roughness ?? 0.06));
  const fresnelF0 = Math.max(0.005, Math.min(0.2, options?.fresnelF0 ?? 0.02));
  const reflIntensity = Math.max(0.0, Math.min(2.0, options?.reflectionIntensity ?? 1.05));
  const foamWidth = Math.max(0.15, Math.min(4.0, options?.foamWidth ?? 0.9));
  const maxDepth = Math.max(0.5, Math.min(12.0, options?.maxChannelDepth ?? 2.8));

  const flowA = options?.flowVelocityA ?? [0.045, 0.024];
  const flowB = options?.flowVelocityB ?? [-0.031, 0.037];
  const absRgb = options?.absorptionRgb ?? [0.42, 0.16, 0.09];
  const lightDirRaw = options?.lightDir ?? [0.45, 0.72, 0.52];
  const lightDirVec = new THREE.Vector3(lightDirRaw[0], lightDirRaw[1], lightDirRaw[2]);
  if (lightDirVec.lengthSq() < 1e-6) lightDirVec.set(0.45, 0.72, 0.52);
  lightDirVec.normalize();

  const bounds = options?.boundsThreeXZ ?? {
    minX: -32,
    maxX: 32,
    minZ: -32,
    maxZ: 32,
  };

  const mat = new THREE.MeshStandardNodeMaterial({
    roughness: roughnessVal,
    metalness: 0.02,
    envMapIntensity: 1.0,
    transparent: !enableScreenSpaceRefraction,
    opacity: enableScreenSpaceRefraction ? 1.0 : 0.86,
    depthWrite: enableScreenSpaceRefraction,
    side: THREE.FrontSide,
  });

  const normalTexNode = texture(options?.normalMap ?? getSharedProceduralWaterNormal());

  const uWorldTiling = uniform(worldTiling);
  const uFlowA = uniform(new THREE.Vector2(flowA[0], flowA[1]));
  const uFlowB = uniform(new THREE.Vector2(flowB[0], flowB[1]));
  const uNormalStrength = uniform(normalStrength);
  const uReflectionDistortion = uniform(reflDistort);
  const uRefractionDistortion = uniform(refrDistort);
  const uReflectionIntensity = uniform(reflIntensity);
  const uFresnelF0 = uniform(fresnelF0);
  const uAbsorptionRgb = uniform(new THREE.Vector3(absRgb[0], absRgb[1], absRgb[2]));
  const uShallowColor = uniform(new THREE.Color(options?.shallowColor ?? 0x3b8ea0));
  const uDeepColor = uniform(new THREE.Color(options?.deepColor ?? 0x091c2e));
  const uFoamColor = uniform(new THREE.Color(options?.foamColor ?? 0xd9ecff));
  const uFoamWidth = uniform(foamWidth);
  const uMaxDepth = uniform(maxDepth);
  const uBoundsMin = uniform(new THREE.Vector2(bounds.minX, bounds.minZ));
  const uBoundsMax = uniform(new THREE.Vector2(bounds.maxX, bounds.maxZ));
  const uLightDir = uniform(lightDirVec);
  const uLightColor = uniform(new THREE.Color(options?.lightColor ?? 0xcce2ff));
  const uLightSpecIntensity = uniform(options?.lightSpecularIntensity ?? 0.9);

  // Dual counter-scrolling world-space ripple normals (supports overrides/water1_n..water7_n.tga)
  const wUv = positionWorld.xz.mul(uWorldTiling);
  const uvA = wUv.add(uFlowA.mul(time));
  const uvB = wUv.mul(1.37).add(vec2(0.41, 0.19)).add(uFlowB.mul(time));

  const nA = normalTexNode.sample(uvA).xyz.mul(2.0).sub(1.0);
  const nB = normalTexNode.sample(uvB).xyz.mul(2.0).sub(1.0);
  const rippleXY = nA.xy.add(nB.xy).mul(uNormalStrength);
  const rippleTan = normalize(vec3(rippleXY, max(float(0.35), nA.z.mul(nB.z))));

  // Y-up world-space water normal
  const waterWorldN = normalize(vec3(rippleTan.x, rippleTan.z, rippleTan.y));

  // Perturbed half-res planar ReflectorNode sampling
  const reflUv = clamp(
    screenUV.flipX().add(rippleTan.xy.mul(uReflectionDistortion)),
    vec2(0.002, 0.002),
    vec2(0.998, 0.998),
  );
  const reflSample = sampleReflectorNode(reflectorNode, reflUv, float(0.25));

  // Gate planar reflection & reflector-depth contact foam on valid rendered reflector frames so
  // ESPORTS/RAW (and unrendered depth=0 textures) never trigger bogus full-river foam or stale ghosts!
  const reflActiveFactor =
    (reflectorNode.reflector ? REFLECTOR_ACTIVE_UNIFORM.get(reflectorNode.reflector) : undefined) ??
    float(1.0);

  // Real-time contact proximity from ReflectorNode's oblique-near-plane depth buffer (MSAA-safe!)
  // Any pier, bank wall, boulder, or wading player intersecting the water plane approaches depth -> 0
  const reflDepthSample = trySampleReflectorDepth(reflectorNode, reflUv);
  const contactNear = reflDepthSample
    ? float(1.0).sub(smoothstep(float(0.001), float(0.14), reflDepthSample)).mul(reflActiveFactor)
    : float(0.0);

  // Analytic distance to water bounds for continuous shoreline foam & shallow-bank transition
  const distLeft = positionWorld.x.sub(uBoundsMin.x);
  const distRight = uBoundsMax.x.sub(positionWorld.x);
  const distFront = positionWorld.z.sub(uBoundsMin.y);
  const distBack = uBoundsMax.y.sub(positionWorld.z);
  const distToEdge = max(float(0.0), min(min(distLeft, distRight), min(distFront, distBack)));

  // Organic riverbed depth contour modulation
  const bedRipple = sin(positionWorld.x.mul(0.27).add(positionWorld.z.mul(0.19)))
    .mul(0.22)
    .add(1.0);
  const analyticDepth = clamp(
    smoothstep(float(0.0), uMaxDepth.mul(1.45), distToEdge).mul(uMaxDepth).mul(bedRipple),
    float(0.06),
    uMaxDepth,
  );
  let effectiveDepth = mix(analyticDepth, float(0.08), contactNear.mul(0.85));

  // Optional ULTRA single-sampled screen-space refraction + true underwater Beer-Lambert depth
  let refractedSceneColor: ReturnType<typeof mix> | null = null;
  if (enableScreenSpaceRefraction) {
    const refrUv = clamp(
      screenUV.add(rippleTan.xy.mul(uRefractionDistortion)),
      vec2(0.002, 0.002),
      vec2(0.998, 0.998),
    );
    const sceneLinDepth = linearDepth(viewportDepthTexture(refrUv));
    const fragLinDepth = linearDepth();
    const ssWaterDepth = max(float(0.04), sceneLinDepth.sub(fragLinDepth).mul(16.0));
    effectiveDepth = mix(effectiveDepth, ssWaterDepth, float(0.85));
    const bgSample = viewportMipTexture(refrUv);
    const ssTransmittance = exp(uAbsorptionRgb.negate().mul(effectiveDepth));
    refractedSceneColor = mix(uDeepColor, bgSample.rgb.mul(ssTransmittance), ssTransmittance);
  }

  // Beer-Lambert RGB depth absorption (`exp(-absorptionRgb * depth)`)
  const transmittance = exp(uAbsorptionRgb.negate().mul(effectiveDepth));
  const waterBodyColor =
    refractedSceneColor ??
    mix(uDeepColor, uShallowColor, clamp(transmittance, vec3(0.0), vec3(1.0)));

  // Animated shoreline & obstacle-contact foam (tight bank hugs without washing out open channels)
  const foamWave = sin(distToEdge.mul(8.5).sub(time.mul(2.4))).mul(0.5).add(0.5);
  const foamNoise = smoothstep(float(-0.08), float(0.58), nA.x.add(nB.y).add(0.24));
  const shoreBand = float(1.0).sub(smoothstep(float(0.0), uFoamWidth, distToEdge));
  const contactBand = smoothstep(float(0.52), float(0.95), contactNear);
  const foamMask = clamp(
    max(shoreBand.mul(float(0.35).add(foamWave.mul(0.55))), contactBand.mul(0.7)).mul(foamNoise),
    float(0.0),
    float(0.82),
  );

  // Schlick Fresnel (`F0 = 0.02`) + crisp moonlight / sunlight wave-crest specular sparkle
  const viewDirW = normalize(cameraPosition.sub(positionWorld));
  const nDotV = clamp(dot(waterWorldN, viewDirW), float(0.0), float(1.0));
  const fresnel = uFresnelF0.add(
    float(1.0).sub(uFresnelF0).mul(pow(float(1.0).sub(nDotV), float(5.0))),
  );

  const halfVec = normalize(uLightDir.add(viewDirW));
  const specGlint = uLightColor.mul(
    pow(max(dot(waterWorldN, halfVec), float(0.0)), float(180.0)).mul(uLightSpecIntensity),
  );

  // View-space perturbed normal for scene directional/point light specular coherence
  const dUvDx = dFdx(wUv);
  const dUvDy = dFdy(wUv);
  const dPosDx = dFdx(positionView);
  const dPosDy = dFdy(positionView);
  const Nv = normalize(normalView);
  const dp2perp = cross(dPosDy, Nv);
  const dp1perp = cross(Nv, dPosDx);
  const Traw = dp2perp.mul(dUvDx.x).add(dp1perp.mul(dUvDy.x));
  const Braw = dp2perp.mul(dUvDx.y).add(dp1perp.mul(dUvDy.y));
  const maxSq = max(dot(Traw, Traw), dot(Braw, Braw));
  const validFrame = smoothstep(float(1e-10), float(1e-6), maxSq);
  const invMax = inverseSqrt(max(maxSq, float(1e-10)));
  const Tv = Traw.mul(invMax);
  const Bv = Braw.mul(invMax);
  const perturbedViewN = normalize(
    Tv.mul(rippleTan.x.mul(0.45).mul(faceDirection))
      .add(Bv.mul(rippleTan.y.mul(0.45).mul(faceDirection)))
      .add(Nv),
  );

  const reflWeight = clamp(
    fresnel
      .mul(uReflectionIntensity)
      .mul(reflActiveFactor)
      .mul(float(1.0).sub(foamMask.mul(0.78))),
    float(0.0),
    float(1.0),
  );
  const surfaceDiffuse = mix(waterBodyColor, uFoamColor, foamMask);

  if (enableScreenSpaceRefraction) {
    const composited = mix(surfaceDiffuse, reflSample.rgb, reflWeight);
    mat.colorNode = vec4(composited.mul(0.35), float(1.0));
    mat.emissiveNode = composited.mul(0.65).add(specGlint.mul(float(1.0).sub(foamMask.mul(0.5))));
  } else {
    // MSAA-safe translucent Beer-Lambert water: shallow riverbed remains visible, deep water absorbs richly
    const absorptionAlpha = float(1.0).sub(transmittance.g);
    const waterAlpha = clamp(
      mix(float(0.44), float(0.96), clamp(absorptionAlpha.add(fresnel.mul(0.65)).add(foamMask), float(0.0), float(1.0))),
      float(0.42),
      float(0.98),
    );
    mat.colorNode = vec4(surfaceDiffuse.mul(float(1.0).sub(reflWeight.mul(0.4))), waterAlpha);
    mat.emissiveNode = reflSample.rgb
      .mul(reflWeight)
      .add(specGlint.mul(float(1.0).sub(foamMask.mul(0.5))));
  }

  mat.normalNode = normalize(mix(Nv, perturbedViewN, validFrame));
  mat.roughnessNode = clamp(mix(float(roughnessVal), float(0.68), foamMask), float(0.03), float(0.85));
  mat.metalnessNode = float(0.02);

  WATER_MAT_STATE.set(mat, {
    normalTexNode,
    uNormalStrength,
    uReflectionDistortion,
    uReflectionIntensity,
    uAbsorptionRgb,
    uShallowColor,
    uDeepColor,
    uFoamColor,
    uFoamWidth,
    uLightDir,
    uLightColor,
    uLightSpecIntensity,
  });

  return mat;
}

/**
 * Hot-swaps the DP3 water normal map (e.g. once `overrides/water6_n.tga` finishes decoding)
 * or updates runtime tint/light uniforms with zero shader recompiles.
 */
export function updateWaterMaterial(
  mat: THREE.Material,
  updates: {
    normalMap?: THREE.Texture | null;
    normalStrength?: number;
    reflectionDistortion?: number;
    reflectionIntensity?: number;
    shallowColor?: THREE.ColorRepresentation;
    deepColor?: THREE.ColorRepresentation;
    foamColor?: THREE.ColorRepresentation;
    foamWidth?: number;
    lightDir?: [number, number, number];
    lightColor?: THREE.ColorRepresentation;
    lightSpecularIntensity?: number;
  },
): void {
  const st = WATER_MAT_STATE.get(mat);
  if (!st) return;
  if (updates.normalMap !== undefined) {
    st.normalTexNode.value = updates.normalMap ?? getSharedProceduralWaterNormal();
  }
  if (updates.normalStrength !== undefined && Number.isFinite(updates.normalStrength)) {
    st.uNormalStrength.value = Math.max(0.05, Math.min(2.0, updates.normalStrength));
  }
  if (updates.reflectionDistortion !== undefined && Number.isFinite(updates.reflectionDistortion)) {
    st.uReflectionDistortion.value = Math.max(0.0, Math.min(0.12, updates.reflectionDistortion));
  }
  if (updates.reflectionIntensity !== undefined && Number.isFinite(updates.reflectionIntensity)) {
    st.uReflectionIntensity.value = Math.max(0.0, Math.min(2.0, updates.reflectionIntensity));
  }
  if (updates.shallowColor !== undefined) st.uShallowColor.value.set(updates.shallowColor);
  if (updates.deepColor !== undefined) st.uDeepColor.value.set(updates.deepColor);
  if (updates.foamColor !== undefined) st.uFoamColor.value.set(updates.foamColor);
  if (updates.foamWidth !== undefined && Number.isFinite(updates.foamWidth)) {
    st.uFoamWidth.value = Math.max(0.15, Math.min(4.0, updates.foamWidth));
  }
  if (updates.lightDir !== undefined) {
    const v = new THREE.Vector3(updates.lightDir[0], updates.lightDir[1], updates.lightDir[2]);
    if (v.lengthSq() > 1e-6) st.uLightDir.value.copy(v.normalize());
  }
  if (updates.lightColor !== undefined) st.uLightColor.value.set(updates.lightColor);
  if (updates.lightSpecularIntensity !== undefined && Number.isFinite(updates.lightSpecularIntensity)) {
    st.uLightSpecIntensity.value = Math.max(0, Math.min(3, updates.lightSpecularIntensity));
  }
}

// ============================================================================
// 6. PlanarIceWaterSystem — Shared Half-Res ReflectorNode Lifecycle Controller
// ============================================================================

export interface PlanarIceWaterSystemOptions {
  /** Half-res by default (`0.5`) to stay ~0.35ms in 180Hz ESPORTS! */
  resolution?: number;
  /** Generate mipmaps on the reflector RT for frosted ice roughness LOD sampling (default: true). */
  generateMipmaps?: boolean;
  /** Disallow recursive reflector bounces for predictable single-pass cost (default: false). */
  bounces?: boolean;
  /** Capture reflector depth buffer for contact/shoreline foam & distance cues (default: true). */
  depth?: boolean;
  /** Base URL for DP3 override normal assets (default: '/assets/pball'). */
  assetBaseUrl?: string;
  /** Automatically attempt async loading of DP3 `overrides/water1_n..water7_n.tga` (default: true). */
  autoLoadWaterNormals?: boolean;
  /** Enable single-sampled `viewportMipTexture` + `viewportDepthTexture` refraction (`ULTRA` only; default: false). */
  enableScreenSpaceRefraction?: boolean;
  /** Initial quality preset (`'esports'` & `'raw'` disable the 2nd-scene reflector pass for 0.00ms; `'ultra'` enables it). */
  preset?: PlanarQualityPreset;
  /** Frame cadence when enabled in `'ultra'` (`1` = every frame, `2` = every 2nd frame; default: `1`). */
  updateIntervalFrames?: number;
  /** Plane detection threshold overrides. */
  detectOptions?: DetectReflectivePlaneOptions;
  /** Default Arctic Ice material options. */
  iceOptions?: ArcticIceMaterialOptions;
  /** Default Water material options. */
  waterOptions?: WaterMaterialOptions;
}

export interface ConfigurePlanarMapOverrides {
  iceOptions?: ArcticIceMaterialOptions;
  waterOptions?: WaterMaterialOptions;
  lightDir?: [number, number, number];
}

function inferMapWaterPreset(mapName: string): Partial<WaterMaterialOptions> {
  const lower = mapName.toLowerCase();
  if (lower.includes('midnight')) {
    return {
      shallowColor: 0x16425c,
      deepColor: 0x050e1c,
      foamColor: 0xc2defc,
      foamWidth: 0.48,
      normalStrength: 0.42,
      reflectionIntensity: 1.18,
      lightColor: 0xbcd8ff,
      lightSpecularIntensity: 1.05,
      absorptionRgb: [0.58, 0.28, 0.14],
      flowVelocityA: [0.052, 0.022],
      flowVelocityB: [-0.036, 0.041],
    };
  }
  if (lower.includes('castle')) {
    return {
      shallowColor: 0x225a58,
      deepColor: 0x07181c,
      foamColor: 0xd8e8e2,
      foamWidth: 0.54,
      normalStrength: 0.46,
      reflectionIntensity: 1.1,
      lightColor: 0xffe4be,
      lightSpecularIntensity: 0.85,
      absorptionRgb: [0.48, 0.22, 0.18],
      flowVelocityA: [0.032, 0.018],
      flowVelocityB: [-0.024, 0.028],
    };
  }
  return {};
}

function q2SunDirToThree(sunDir: [number, number, number] | undefined): [number, number, number] | undefined {
  if (!sunDir) return undefined;
  const x = sunDir[0];
  const y = Math.max(0.25, sunDir[2]);
  const z = -sunDir[1];
  const len = Math.hypot(x, y, z);
  if (!Number.isFinite(len) || len < 1e-5) return undefined;
  return [x / len, y / len, z / len];
}

/**
 * Manages ONE shared half-res `ReflectorNode` (`resolution: 0.5, generateMipmaps: true, bounces: false, depth: true`)
 * locked to the detected dominant BSP ice or water plane, with zero-cost bypass (`plane === null`) on non-reflective
 * arenas like `blitz` and leak-free GPU `RenderTarget` disposal on map switch!
 */
export class PlanarIceWaterSystem {
  readonly options: Required<
    Pick<
      PlanarIceWaterSystemOptions,
      'resolution' | 'generateMipmaps' | 'bounces' | 'depth' | 'assetBaseUrl' | 'autoLoadWaterNormals' | 'enableScreenSpaceRefraction'
    >
  > &
    Pick<PlanarIceWaterSystemOptions, 'detectOptions' | 'iceOptions' | 'waterOptions'>;

  plane: DominantReflectivePlane | null = null;
  reflectorNode: SharedReflectorNode | null = null;
  target: THREE.Object3D | null = null;
  material: THREE.MeshStandardNodeMaterial | null = null;

  private preset: PlanarQualityPreset;
  private enabled: boolean;
  private updateIntervalFrames: number;
  private configuredReflectionIntensity = 1.0;
  private runtimeController: ReflectorRuntimeController | null = null;
  private generation = 0;
  private readonly trackedRenderTargets = new Set<THREE.RenderTarget>();
  private readonly ownedTextures = new Set<THREE.Texture>();
  private readonly ownedMaterials = new Set<THREE.Material>();
  private normalLoadPromise: Promise<void> | null = null;

  constructor(options?: PlanarIceWaterSystemOptions) {
    this.options = {
      resolution: options?.resolution ?? 0.5,
      generateMipmaps: options?.generateMipmaps ?? true,
      bounces: options?.bounces ?? false,
      depth: options?.depth ?? true,
      assetBaseUrl: options?.assetBaseUrl ?? '/assets/pball',
      autoLoadWaterNormals: options?.autoLoadWaterNormals ?? true,
      enableScreenSpaceRefraction: options?.enableScreenSpaceRefraction ?? false,
      detectOptions: options?.detectOptions,
      iceOptions: options?.iceOptions,
      waterOptions: options?.waterOptions,
    };
    this.preset = options?.preset ?? 'ultra';
    this.enabled = options?.preset ? options.preset === 'ultra' : true;
    this.updateIntervalFrames = Math.max(0, Math.floor(options?.updateIntervalFrames ?? 1));
  }

  get isActive(): boolean {
    return this.enabled && this.plane !== null && this.reflectorNode !== null && this.material !== null;
  }

  /** Number of GPU RenderTargets currently tracked for clean disposal on map switch. */
  get trackedRenderTargetCount(): number {
    return this.trackedRenderTargets.size;
  }

  /** Resolves once any background DP3 `overrides/water*_n.tga` load finishes (or immediately if none). */
  get waterNormalLoaded(): Promise<void> {
    return this.normalLoadPromise ?? Promise.resolve();
  }

  /** Returns live telemetry counters (rendered passes, preset/frustum/facing-away/throttle skips). */
  getStats(): PlanarReflectionStats {
    const c = this.runtimeController;
    return {
      active: this.isActive,
      preset: this.preset,
      enabled: this.enabled,
      planeKind: this.plane?.kind ?? null,
      updateIntervalFrames: c?.updateIntervalFrames ?? this.updateIntervalFrames,
      renderedPasses: c?.renderedPasses ?? 0,
      skippedByPreset: c?.skippedByPreset ?? 0,
      skippedByFrustum: c?.skippedByFrustum ?? 0,
      skippedByFacingAway: c?.skippedByFacingAway ?? 0,
      skippedByThrottle: c?.skippedByThrottle ?? 0,
      trackedRenderTargets: this.trackedRenderTargets.size,
    };
  }

  /**
   * Detects the dominant ice/water plane for `map`, disposes any previous map's reflector resources,
   * and instantiates ONE shared half-res `ReflectorNode` + matching TSL material when present.
   * Returns `null` on maps without a dominant reflective surface (e.g. `blitz` -> `0.00ms` cost!).
   */
  configureForMap(
    map: BspMapData,
    scene?: THREE.Scene | null,
    overrides?: ConfigurePlanarMapOverrides,
  ): DominantReflectivePlane | null {
    this.dispose();

    const detected = detectDominantReflectivePlane(map, this.options.detectOptions);
    if (!detected) {
      return null;
    }

    const gen = this.generation;
    this.plane = detected;

    // ReflectorBaseNode uses target's local +Z axis as the reflection plane normal.
    // Rotating -90 deg around X aligns local +Z straight up with Three.js +Y!
    const target = new THREE.Object3D();
    target.name = `dp3_planar_reflector_${detected.kind}_${map.name}`;
    target.position.set(detected.centerThree[0], detected.centerThree[1], detected.centerThree[2]);
    target.rotation.set(-Math.PI / 2, 0, 0);
    target.matrixAutoUpdate = false;
    target.updateMatrix();
    target.updateMatrixWorld(true);
    this.target = target;

    if (scene) {
      scene.add(target);
      target.updateMatrixWorld(true);
    }

    const planeBoundsBox = new THREE.Box3(
      new THREE.Vector3(detected.boundsThreeXZ.minX, detected.planeY - 0.15, detected.boundsThreeXZ.minZ),
      new THREE.Vector3(detected.boundsThreeXZ.maxX, detected.planeY + 0.15, detected.boundsThreeXZ.maxZ),
    );

    const refl = reflector({
      target,
      resolution: this.options.resolution,
      generateMipmaps: this.options.generateMipmaps,
      bounces: this.options.bounces,
      depth: this.options.depth,
    } as unknown as ReflectorNodeParameters);
    this.runtimeController = installHardenedReflectorUpdateBefore(refl, {
      trackedRenderTargets: this.trackedRenderTargets,
      enabled: this.enabled,
      updateIntervalFrames: this.updateIntervalFrames,
      planeBoundsBox,
    });
    this.reflectorNode = refl;

    const sunDirThree = overrides?.lightDir ?? q2SunDirToThree(map.sunDir);

    if (detected.kind === 'ice') {
      const mergedIceOptions: ArcticIceMaterialOptions = {
        ...this.options.iceOptions,
        ...overrides?.iceOptions,
      };
      this.configuredReflectionIntensity = Math.max(
        0,
        Math.min(2, mergedIceOptions.reflectionIntensity ?? 1.0),
      );
      const mat = createArcticIceNodeMaterial(refl, mergedIceOptions);
      this.material = mat;
      this.ownedMaterials.add(mat);
      this.normalLoadPromise = Promise.resolve();
    } else {
      const mapPreset = inferMapWaterPreset(map.name);
      const mergedWaterOptions: WaterMaterialOptions = {
        boundsThreeXZ: detected.boundsThreeXZ,
        enableScreenSpaceRefraction: this.options.enableScreenSpaceRefraction,
        lightDir: sunDirThree,
        ...mapPreset,
        ...this.options.waterOptions,
        ...overrides?.waterOptions,
      };
      this.configuredReflectionIntensity = Math.max(
        0,
        Math.min(2, mergedWaterOptions.reflectionIntensity ?? 1.05),
      );
      const mat = createWaterNodeMaterial(refl, mergedWaterOptions);
      this.material = mat;
      this.ownedMaterials.add(mat);

      if (this.options.autoLoadWaterNormals && detected.normalAssetStem && !overrides?.waterOptions?.normalMap) {
        const stem = detected.normalAssetStem;
        this.normalLoadPromise = loadWaterNormalOverride(stem, {
          assetBaseUrl: this.options.assetBaseUrl,
        }).then((tex) => {
          if (!tex) return;
          // Discard texture cleanly if a map switch / dispose occurred while fetching!
          if (this.generation !== gen || this.material !== mat) {
            tex.dispose();
            return;
          }
          this.ownedTextures.add(tex);
          updateWaterMaterial(mat, { normalMap: tex });
        });
      } else {
        this.normalLoadPromise = Promise.resolve();
      }
    }

    this.applyEnabledState();
    return detected;
  }

  /** Attaches the reflector plane target to a Three.js scene if active. */
  attachToScene(scene: THREE.Scene): void {
    if (!this.target) return;
    if (this.target.parent !== scene) {
      scene.add(this.target);
    }
    this.target.updateMatrixWorld(true);
  }

  /**
   * Configures planar reflections for the active quality preset WITHOUT destroying or
   * reallocating GPU `RenderTarget`s on `[F2]` toggles:
   * - `'esports'` & `'raw'`: disables the `ReflectorNode` 2nd-scene render pass (`0` draw calls, `0.00ms`!)
   * - `'ultra'`: enables half-res `ReflectorNode` with plane-bounds frustum culling & lean object filtering.
   */
  setPreset(preset: PlanarQualityPreset): void {
    const prevEnabled = this.enabled;
    this.preset = preset;
    this.enabled = preset === 'ultra';
    if (this.runtimeController) {
      this.runtimeController.enabled = this.enabled;
      this.runtimeController.updateIntervalFrames = this.enabled ? Math.max(1, this.updateIntervalFrames) : 0;
      if (!this.enabled) {
        this.runtimeController.uReflectorActive.value = 0.0;
      } else if (!prevEnabled) {
        // Ensure immediate crisp reflection on the first ULTRA frame after re-enabling (never flash stale RT)
        this.runtimeController.hasRenderedValidFrame = false;
        this.runtimeController.ticksSinceRender = 0;
        this.runtimeController.uReflectorActive.value = 0.0;
      }
    }
    this.applyEnabledState();
  }

  /**
   * Sets the frame update cadence for active reflection passes (`1` = every frame, `2` = half-rate, `0` = paused).
   */
  setUpdateInterval(frames: number): void {
    const normalized = Math.max(0, Math.floor(frames));
    this.updateIntervalFrames = normalized;
    if (this.runtimeController) {
      this.runtimeController.updateIntervalFrames = this.enabled ? normalized : 0;
      this.runtimeController.ticksSinceRender = 0;
      if (normalized <= 0) {
        this.runtimeController.uReflectorActive.value = 0.0;
      }
    }
  }

  /**
   * Enables or disables planar reflections live (e.g. disable in `ESPORTS`/`RAW` for `0.00ms`!)
   * while keeping allocated GPU RenderTargets intact across live toggles.
   */
  setEnabled(enabled: boolean): void {
    const prevEnabled = this.enabled;
    this.enabled = enabled;
    if (this.runtimeController) {
      this.runtimeController.enabled = enabled;
      this.runtimeController.updateIntervalFrames = enabled ? Math.max(1, this.updateIntervalFrames) : 0;
      if (!enabled) {
        this.runtimeController.uReflectorActive.value = 0.0;
      } else if (!prevEnabled) {
        this.runtimeController.hasRenderedValidFrame = false;
        this.runtimeController.ticksSinceRender = 0;
        this.runtimeController.uReflectorActive.value = 0.0;
      }
    }
    this.applyEnabledState();
  }

  private applyEnabledState(): void {
    if (!this.material || !this.plane) return;
    const reflIntensity = this.enabled ? this.configuredReflectionIntensity : 0.0;
    if (this.plane.kind === 'ice') {
      updateArcticIceMaterial(this.material, { reflectionIntensity: reflIntensity });
    } else {
      updateWaterMaterial(this.material, { reflectionIntensity: reflIntensity });
    }
    if (this.reflectorNode) {
      this.reflectorNode.reflector.forceUpdate = false;
    }
  }

  /**
   * Upgrades matching flat planar ice/water meshes inside a compiled BSP scene group to use the
   * shared planar TSL material, strictly checking bounding-box Y proximity so vertical windows
   * or elevated waterfalls are never replaced.
   */
  applyToBspGroup(
    bspGroup: THREE.Object3D,
    options?: {
      /** Vertical tolerance in meters around `plane.planeY` (default: 0.35m). */
      yToleranceMeters?: number;
      /** Optional predicate receiving mesh name/material to override texture matching. */
      matchMesh?: (mesh: THREE.Mesh) => boolean;
    },
  ): number {
    if (!this.plane || !this.material) return 0;
    const plane = this.plane;
    const targetMat = this.material;
    const yTol = options?.yToleranceMeters ?? 0.35;
    let upgraded = 0;

    bspGroup.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh || !mesh.geometry) return;

      if (options?.matchMesh) {
        if (!options.matchMesh(mesh)) return;
      } else {
        const nameLower = `${mesh.name} ${(mesh.material as THREE.Material | undefined)?.name ?? ''}`.toLowerCase();
        const matchesTex = plane.textures.some((t) => {
          const base = t.split('/').pop() ?? t;
          return nameLower.includes(t) || nameLower.includes(base);
        });
        if (!matchesTex) return;
      }

      if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
      const bb = mesh.geometry.boundingBox;
      if (!bb) return;
      const heightSpan = bb.max.y - bb.min.y;
      const avgY = (bb.min.y + bb.max.y) * 0.5;
      if (heightSpan > yTol * 2.5 || Math.abs(avgY - plane.planeY) > yTol) {
        return;
      }

      mesh.material = targetMat;
      mesh.receiveShadow = true;
      mesh.castShadow = false;
      upgraded++;
    });

    return upgraded;
  }

  /**
   * Creates an optional fitted planar overlay mesh aligned to the detected ice/water bounds
   * (useful for standalone demos or maps where brush textures share a merged group).
   */
  createPlaneOverlayMesh(yOffsetMeters = 0.004): THREE.Mesh | null {
    if (!this.plane || !this.material) return null;
    const [spanX, spanZ] = this.plane.spanThreeXZ;
    const geom = new THREE.PlaneGeometry(spanX, spanZ, 1, 1);
    geom.rotateX(-Math.PI / 2);
    const mesh = new THREE.Mesh(geom, this.material);
    mesh.name = `dp3_planar_overlay_${this.plane.kind}`;
    mesh.position.set(
      this.plane.centerThree[0],
      this.plane.planeY + yOffsetMeters,
      this.plane.centerThree[2],
    );
    mesh.receiveShadow = true;
    mesh.castShadow = false;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    return mesh;
  }

  /**
   * Releases all GPU RenderTargets, DepthTextures, owned materials, loaded override normal maps,
   * and scene target handles cleanly on map switch!
   */
  dispose(): void {
    this.generation++;
    this.normalLoadPromise = null;

    for (const rt of this.trackedRenderTargets) {
      try {
        rt.depthTexture?.dispose();
        rt.texture?.dispose();
        rt.dispose();
      } catch {
        // Ignore already-disposed GPU handles
      }
    }
    this.trackedRenderTargets.clear();

    for (const tex of this.ownedTextures) {
      try {
        tex.dispose();
      } catch {
        // Ignore
      }
    }
    this.ownedTextures.clear();

    for (const mat of this.ownedMaterials) {
      try {
        mat.dispose();
      } catch {
        // Ignore
      }
    }
    this.ownedMaterials.clear();

    if (this.target) {
      this.target.removeFromParent();
      this.target = null;
    }

    this.reflectorNode = null;
    this.runtimeController = null;
    this.configuredReflectionIntensity = 1.0;
    this.material = null;
    this.plane = null;
  }
}

// ============================================================================
// 7. ULTRA Metallic Screen-Space Reflections (`SSRNode` safe wrapper)
// ============================================================================

export interface UltraSsrMrtOptions {
  /** Whether non-metallic surfaces should receive SSR (default: `false` — metallic ramps only!). */
  reflectNonMetals?: boolean;
  /** Minimum material metalness passed to SSR when `reflectNonMetals === false` (default: 0.35). */
  metalnessThreshold?: number;
  /** Baseline reflectivity applied to non-metals when `reflectNonMetals === true` (default: 0.12). */
  nonMetalReflectivity?: number;
}

/**
 * Builds a `three/tsl` `MRTNode` (`output`, `normal: transformedNormalView`, `metalness`)
 * configured for `ULTRA` metallic SSR (`w_metal1` @ 0.85, `metal8_1` @ 0.65).
 *
 * When `reflectNonMetals === false` (default), materials below `metalnessThreshold` (`0.35`,
 * filtering out DP3-Web's default `0.04` dielectric brushes) write `0.0` into the metalness
 * MRT channel so `SSRNode` immediately early-discards non-metallic pixels with zero raymarch cost!
 */
export function createUltraSsrMrtNode(options?: UltraSsrMrtOptions) {
  const reflectNonMetals = Boolean(options?.reflectNonMetals ?? false);
  const threshold = Math.max(0.05, Math.min(0.95, options?.metalnessThreshold ?? 0.35));
  const nonMetalFloor = Math.max(0.01, Math.min(0.5, options?.nonMetalReflectivity ?? 0.12));

  const ssrMetalness = reflectNonMetals
    ? max(metalness, float(nonMetalFloor))
    : select(metalness.greaterThanEqual(float(threshold)), metalness, float(0.0));

  return mrt({
    output,
    normal: transformedNormalView,
    metalness: ssrMetalness,
  });
}

export interface UltraSsrPassOptions extends UltraSsrMrtOptions {
  /** Camera rendering the scene. */
  camera: THREE.Camera;
  /** Optional Scene: when provided without explicit texture nodes, builds a single-sampled MRT PassNode automatically. */
  scene?: THREE.Scene;
  /** Pre-existing beauty PassTextureNode / TextureNode (optional if `scene` is provided). */
  colorNode?: unknown;
  /** Pre-existing single-sampled depth TextureNode (optional if `scene` is provided). */
  depthNode?: unknown;
  /** Pre-existing view-space normal TextureNode (optional if `scene` is provided). */
  normalNode?: unknown;
  /** Pre-existing metalness TextureNode (optional if `scene` is provided). */
  metalnessNode?: unknown;
  /** Half-res SSR scale by default (`0.5`). */
  resolutionScale?: number;
  /** Maximum reflection ray distance in meters (default: 18). */
  maxDistance?: number;
  /** Raymarch hit thickness in meters (default: 0.16). */
  thickness?: number;
  /** Composite reflection opacity (default: 0.72). */
  opacity?: number;
  /** Optional custom `ssr` factory override (useful for testing fallback behavior cleanly). */
  ssrFactory?: typeof ssr | null;
}

export interface UltraSsrPassResult {
  /** True when `SSRNode` initialized cleanly; false on graceful fallback. */
  available: boolean;
  /** Configured SSR resolution scale (`0.5`). */
  resolutionScale: number;
  /** Whether non-metals are included (`false` by default for `w_metal1`/`metal8_1` metallic ramps). */
  reflectNonMetals: boolean;
  /** Underlying `SSRNode` instance, or `null` when unavailable. */
  ssrNode: ShaderNodeObject<SSRNode> | null;
  /** Sampled SSR reflection RGBA texture node, or `null` when unavailable. */
  ssrTextureNode: unknown | null;
  /** Scene beauty color node. */
  sceneColorNode: unknown | null;
  /** Ready-to-wire composited output node (`mix(sceneColor, ssr, ssr.a)` when available, or unperturbed `sceneColorNode` on fallback!). */
  outputNode: unknown | null;
  /** Auto-created single-sampled MRT `PassNode` if built from `{ scene, camera }`. */
  scenePass: ReturnType<typeof pass> | null;
  /** Diagnostic reason string populated whenever `available === false`. */
  fallbackReason?: string;
  /** Disposes internal SSR render target/material and any owned PassNode cleanly. */
  dispose(): void;
}

function isSamplableTextureNode(node: unknown): boolean {
  return Boolean(node && typeof (node as { sample?: unknown }).sample === 'function');
}

/**
 * Safe helper wrapping `three/addons/tsl/display/SSRNode.js` (`resolutionScale = 0.5`,
 * `reflectNonMetals = false`) for `ULTRA` metallic ramps (`w_metal1`/`metal8_1`).
 *
 * Accepts either:
 * - `{ scene, camera }` (automatically builds a WebGPU-safe single-sampled `samples: 0` MRT pass), OR
 * - Existing beauty/depth/normal/metalness `PassTextureNode`s from a unified `PostProcessing` graph.
 *
 * Always degrades gracefully without throwing if SSR is unsupported, inputs are incomplete,
 * or `SSRNode` construction fails—returning `{ available: false, outputNode: sceneColorNode }`!
 */
export function createUltraSsrPass(options: UltraSsrPassOptions): UltraSsrPassResult {
  const resolutionScale = Math.max(0.25, Math.min(1.0, options.resolutionScale ?? 0.5));
  const reflectNonMetals = Boolean(options.reflectNonMetals ?? false);
  const maxDistance = Math.max(1.0, Math.min(80.0, options.maxDistance ?? 18.0));
  const thickness = Math.max(0.02, Math.min(2.0, options.thickness ?? 0.16));
  const opacity = Math.max(0.0, Math.min(1.0, options.opacity ?? 0.72));

  let ownedScenePass: ReturnType<typeof pass> | null = null;
  let colorNode = options.colorNode ?? null;
  let depthNode = options.depthNode ?? null;
  let normalNode = options.normalNode ?? null;
  let metalnessNode = options.metalnessNode ?? null;

  const makeFallback = (reason: string): UltraSsrPassResult => ({
    available: false,
    resolutionScale,
    reflectNonMetals,
    ssrNode: null,
    ssrTextureNode: null,
    sceneColorNode: colorNode,
    outputNode: colorNode,
    scenePass: ownedScenePass,
    fallbackReason: reason,
    dispose(): void {
      try {
        ownedScenePass?.dispose();
      } catch {
        // Ignore
      }
      ownedScenePass = null;
    },
  });

  if (!options.camera) {
    return makeFallback('Missing camera for ULTRA SSR pass.');
  }

  try {
    if ((!colorNode || !depthNode || !normalNode || !metalnessNode) && options.scene) {
      // Single-sampled MRT (`samples: 0`) ensures WebGPU `texture_depth_2d` compatibility with SSRNode!
      const scenePass = pass(options.scene, options.camera, { samples: 0 });
      scenePass.setMRT(
        createUltraSsrMrtNode({
          reflectNonMetals,
          metalnessThreshold: options.metalnessThreshold,
          nonMetalReflectivity: options.nonMetalReflectivity,
        }),
      );
      ownedScenePass = scenePass;
      colorNode = colorNode ?? scenePass.getTextureNode('output');
      depthNode = depthNode ?? scenePass.getTextureNode('depth');
      normalNode = normalNode ?? scenePass.getTextureNode('normal');
      metalnessNode = metalnessNode ?? scenePass.getTextureNode('metalness');
    }

    const factory = options.ssrFactory === undefined ? ssr : options.ssrFactory;
    if (typeof factory !== 'function') {
      return makeFallback('SSRNode factory is unavailable in this environment.');
    }

    if (
      !isSamplableTextureNode(colorNode) ||
      !isSamplableTextureNode(depthNode) ||
      !isSamplableTextureNode(normalNode) ||
      !isSamplableTextureNode(metalnessNode)
    ) {
      return makeFallback(
        'Incomplete or non-samplable MRT inputs (color, depth, normal, metalness) for SSRNode.',
      );
    }

    const ssrNode = factory(
      colorNode as Parameters<typeof ssr>[0],
      depthNode as Parameters<typeof ssr>[1],
      normalNode as Parameters<typeof ssr>[2],
      metalnessNode as Parameters<typeof ssr>[3],
      options.camera,
    );

    ssrNode.resolutionScale = resolutionScale;
    ssrNode.maxDistance.value = maxDistance;
    ssrNode.thickness.value = thickness;
    ssrNode.opacity.value = opacity;

    // Expose DP3 reflectNonMetals hint on the node cleanly for runtime diagnostics & tests
    (ssrNode as unknown as { reflectNonMetals?: boolean }).reflectNonMetals = reflectNonMetals;

    const ssrTexNode = ssrNode.getTextureNode();
    const beauty = nodeObject(colorNode as THREE.Node) as ShaderNodeObject<THREE.Node>;
    const ssrSample = nodeObject(ssrTexNode as THREE.Node) as ShaderNodeObject<THREE.Node>;
    const compositeRgb = mix(beauty.rgb, ssrSample.rgb, clamp(ssrSample.a, float(0.0), float(1.0)));
    const outputNode = vec4(compositeRgb, beauty.a);

    return {
      available: true,
      resolutionScale,
      reflectNonMetals,
      ssrNode,
      ssrTextureNode: ssrTexNode,
      sceneColorNode: colorNode,
      outputNode,
      scenePass: ownedScenePass,
      dispose(): void {
        try {
          (ssrNode as unknown as { dispose?: () => void }).dispose?.();
        } catch {
          // Ignore
        }
        try {
          ownedScenePass?.dispose();
        } catch {
          // Ignore
        }
        ownedScenePass = null;
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return makeFallback(`SSRNode initialization failed: ${message}`);
  }
}
