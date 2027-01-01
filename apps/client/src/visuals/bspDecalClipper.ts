import * as THREE from 'three/webgpu';
import {
  Fn,
  If,
  abs,
  attribute,
  clamp,
  cos,
  dFdx,
  dFdy,
  dot,
  exp,
  float,
  floor,
  length,
  max,
  mix,
  mod,
  normalMap as tslNormalMap,
  normalWorld,
  pow,
  sin,
  smoothstep,
  step,
  texture,
  uniform,
  uv,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import {
  BspFace,
  BspMapData,
  SURF_NODRAW,
  SURF_SKY,
  SURF_TRANS33,
  SURF_TRANS66,
  SURF_WARP,
  TeamColor,
  Vec3,
} from '@dp3/bsp';

/** Authentic Quake 2 / DP2 scale: 32 Quake units = 1 meter (player 56u = 1.75m). */
export const Q2_TO_M = 1 / 32;

/** Maximum anisotropic stretch factor for glancing oblique paintball impacts. */
export const MAX_OBLIQUE_STRETCH = 1.85;

/** Default normal offset in meters to guarantee zero z-fighting against BSP brush faces. */
export const DEFAULT_DECAL_NORMAL_OFFSET = 0.008;

/** Micro-bias increment across 32 staggered slots to eliminate z-fighting between overlapping splats. */
export const DECAL_STAGGER_STEP = 0.00045;

/** Dot-product cutoff allowing 90° wrapping around crates/bunkers/stairs while rejecting back faces. */
export const DECAL_FACE_NORMAL_DOT_MIN = -0.15;

/** Default ring-buffer capacity: 6,144 clipped triangles = 18,432 vertices (~1,000+ wrapped splats in 1 draw call). */
export const DEFAULT_MAX_DECAL_TRIANGLES = 6144;

/** Original material reference clock. Live paint traverses this curve in six seconds. */
export const DECAL_WET_HOLD_START_SEC = 8.0;
export const DECAL_DRY_COMPLETE_SEC = 25.0;

/** Wall/floor paint only. Keep a crisp hit cue, then leave a faint trace before removal. */
export const SURFACE_PAINT_LIFETIME_SEC = 6;
export function surfacePaintOpacity(age: ReturnType<typeof float>) {
  const trace = float(1).sub(smoothstep(float(0.8), float(3.8), age).mul(0.83));
  return trace.mul(float(1).sub(smoothstep(float(3.8), float(SURFACE_PAINT_LIFETIME_SEC), age)));
}

export interface DecalCureState {
  ageSec: number;
  dryness: number;
  wetness: number;
  roughness: number;
  clearcoat: number;
  clearcoatRoughness: number;
  desaturation: number;
  chalkLift: number;
}

/**
 * Samples the material's original 0–25 second reference curve. For the live shader,
 * pass elapsed seconds scaled by DECAL_DRY_COMPLETE_SEC / SURFACE_PAINT_LIFETIME_SEC.
 * The opacity fade uses unscaled time independently of the material's gloss.
 */
export function computeDecalCureState(
  ageSec: number,
  seed = 0.5,
  initialClearcoat = 0.91,
): DecalCureState {
  const age = Number.isFinite(ageSec) && ageSec > 0 ? ageSec : 0;
  const s = Number.isFinite(seed) ? Math.max(0, Math.min(1, seed)) : 0.5;
  const initCc = Number.isFinite(initialClearcoat) ? Math.max(0, Math.min(1, initialClearcoat)) : 0.91;

  const t = Math.max(
    0,
    Math.min(1, (age - DECAL_WET_HOLD_START_SEC) / (DECAL_DRY_COMPLETE_SEC - DECAL_WET_HOLD_START_SEC)),
  );
  const dryness = t * t * (3 - 2 * t);
  const wetness = 1 - dryness;

  const wetRough = 0.10 + (0.14 - 0.10) * s;
  const dryRough = 0.78 + (0.84 - 0.78) * s;

  return {
    ageSec: age,
    dryness,
    wetness,
    roughness: wetRough + (dryRough - wetRough) * dryness,
    clearcoat: initCc + (0.05 - initCc) * dryness,
    clearcoatRoughness: 0.08 + (0.58 - 0.08) * dryness,
    desaturation: 0.18 * dryness,
    chalkLift: 0.055 * dryness,
  };
}

export type DecalQualityPreset = 'esports' | 'ultra' | 'raw';

type Vec2Node = ReturnType<typeof vec2>;
type TexNode = ReturnType<typeof texture>;

/**
 * Samples a TextureNode using explicit screen-space UV gradients (`textureSampleGrad` in WGSL).
 * Safe inside non-uniform control flow (`If`) so horizontal floors and RAW mode skip extra fetches!
 */
function sampleGrad(texNode: TexNode, coord: Vec2Node, ddx: Vec2Node, ddy: Vec2Node) {
  return (texNode.sample(coord) as unknown as TexNode).grad(ddx, ddy);
}

const TEAM_RGB_HEX: Record<TeamColor, number> = {
  red: 0xff3b4d,
  blue: 0x2ea8ff,
  purple: 0xb65cff,
  yellow: 0xffcf33,
};

/** Surface flags that never receive solid surface paint decals (sky, nodraw, water/warp, translucent netting/glass). */
export const DECAL_SKIP_SURFACE_FLAGS =
  SURF_SKY | SURF_NODRAW | SURF_WARP | SURF_TRANS33 | SURF_TRANS66;

const SKIP_TEXTURE_RE =
  /(?:^e1u1\/trigger|common\/|(?:^|[/_-])(?:clip|skip|hint|origin|sky|net|netting|fence|chain|chainlink|grate|glass|window|jailbars|bars|lattice|wire|mesh|leaves|bush|foliage|water|slime|lava))/i;

/** Returns true when a BSP face is a solid opaque surface eligible to receive clipped paint decals. */
export function isDecalReceivableFace(face: Pick<BspFace, 'surfaceFlags' | 'texture'>): boolean {
  if ((face.surfaceFlags & DECAL_SKIP_SURFACE_FLAGS) !== 0) return false;
  if (face.texture && SKIP_TEXTURE_RE.test(face.texture)) return false;
  return true;
}

export interface LightmapSlotRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Minimal structural view of `bspMesh.ts` packed IBSP v38 Lump 7 lightmap atlas
 * so Phase 2 can pass `built.lightmapAtlas` straight into `buildBspFaceGrid` & `setMap`.
 */
export interface LightmapAtlasLookup {
  texture: THREE.DataTexture | THREE.Texture;
  size: number;
  slots: ReadonlyMap<BspFace, LightmapSlotRect>;
}

/**
 * Precomputed convex BSP face in Three.js Y-up meter space (`[x, z, -y] * Q2_TO_M`),
 * guaranteed CCW winding relative to `(nx, ny, nz)` with per-vertex Lump 7 lightmap UVs.
 */
export interface IndexedBspFace {
  faceIndex: number;
  /** Flat XYZ vertex positions in Three.js meters (length = vertexCount * 3). */
  vertices: Float32Array;
  /** Flat UV lightmap coordinates in atlas [0..1] space (length = vertexCount * 2). */
  lmUvs: Float32Array;
  vertexCount: number;
  nx: number;
  ny: number;
  nz: number;
  planeDist: number;
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
  hasLightmap: boolean;
  /** Clamped atlas UV bounds [minU, minV, maxU, maxV] for this face's Lump 7 slot. */
  lmMinU: number;
  lmMinV: number;
  lmMaxU: number;
  lmMaxV: number;
  surfaceFlags: number;
  texture: string;
}

/**
 * Uniform 3D spatial grid over renderable solid BSP faces using flat CSR arrays
 * and a stamp table for O(1) zero-allocation queries during firefights.
 */
export interface BspFaceGrid {
  faces: IndexedBspFace[];
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
  cellSize: number;
  invCellSize: number;
  dimX: number;
  dimY: number;
  dimZ: number;
  cellOffsets: Int32Array;
  cellCounts: Int32Array;
  cellFaceIndices: Int32Array;
  visitStamp: Uint32Array;
  queryStamp: number;
  hasLightmapAtlas: boolean;
  lightmapAtlasSize: number;
}

export interface DecalProjectionFrame {
  origin: [number, number, number];
  normal: [number, number, number];
  tangent: [number, number, number];
  bitangent: [number, number, number];
  halfU: number;
  halfV: number;
  halfDepth: number;
  stretchU: number;
  stretchV: number;
  obliqueFactor: number;
  preferObliqueVariant: boolean;
}

export interface DecalClipParams {
  origin: readonly [number, number, number];
  normal: readonly [number, number, number];
  radius: number;
  incomingDir?: readonly [number, number, number] | null;
  spinAngleRad?: number;
  normalOffset?: number;
}

export interface ClippedVertex {
  x: number;
  y: number;
  z: number;
  lmU: number;
  lmV: number;
}

export interface ClippedDecalMeshData {
  /** World-space triangle vertices (length = triangleCount * 9). */
  positions: Float32Array;
  /** World-space triangle normals (length = triangleCount * 9). */
  normals: Float32Array;
  /** Local decal UVs in [0..1] (length = triangleCount * 6). */
  uvs: Float32Array;
  /** Interpolated Lump 7 lightmap UVs (length = triangleCount * 6). */
  lmUvs: Float32Array;
  /** Per-triangle source IndexedBspFace index in `grid.faces` (length = triangleCount). */
  faceIndices: Int32Array;
  triangleCount: number;
  wrappedFaceCount: number;
  frame: DecalProjectionFrame;
}

export interface ClippedPaintDecalOptions {
  /** Max clipped triangles held in the dynamic ring buffer (default 16,384). */
  maxTriangles?: number;
  /** Shared 512x512 2x2 alpha splatter atlas (e.g., from `paintVfx.ts`). */
  alphaAtlas?: THREE.Texture | null;
  /** Shared 512x512 2x2 raised-meniscus normal atlas (e.g., from `paintVfx.ts`). */
  normalAtlas?: THREE.Texture | null;
}

export interface AddClippedSplatInput {
  /** Impact position in Three.js meters (Y-up). */
  originThree: readonly [number, number, number];
  /** Impact surface normal in Three.js meters (Y-up). */
  normalThree: readonly [number, number, number];
  /** Base splatter radius in meters (e.g., `0.24..0.55`). */
  radius: number;
  /** Team color name or RGB hex integer. */
  color: TeamColor | number;
  /** Optional incoming projectile velocity or unit travel direction in Three.js space. */
  impactVelThree?: readonly [number, number, number] | null;
  /** Optional deterministic seed ID (e.g., `SplatEvent.id`). */
  splatId?: number;
  /** Optional explicit spawn timestamp in seconds (defaults to current `uTime.value`). */
  spawnTimeSec?: number;
}

export interface AddClippedSplatResult {
  triangleCount: number;
  wrappedFaceCount: number;
  obliqueFactor: number;
}

/** Converts a Quake 2 coordinate `[x, y, z]` to Three.js meters `[x, z, -y] * Q2_TO_M`. */
export function q2PointToThreeTuple(v: readonly [number, number, number]): [number, number, number] {
  return [v[0] * Q2_TO_M, v[2] * Q2_TO_M, -v[1] * Q2_TO_M];
}

/** Converts a Quake 2 normal `[nx, ny, nz]` to a normalized Three.js Y-up normal `[nx, nz, -ny]`. */
export function q2NormalToThreeTuple(n: readonly [number, number, number]): [number, number, number] {
  const x = n[0];
  const y = n[2];
  const z = -n[1];
  const len = Math.hypot(x, y, z);
  if (len < 1e-8) return [0, 1, 0];
  return [x / len, y / len, z / len];
}

/**
 * Builds a fast uniform 3D spatial grid over all renderable solid BSP faces in `map.faces`.
 * Skips `SURF_SKY`, `SURF_NODRAW`, and compiler trigger/clip textures, converts geometry to
 * Three.js Y-up meters, normalizes CCW winding, and precomputes exact Lump 7 lightmap UVs.
 */
export function buildBspFaceGrid(
  map: BspMapData,
  lightmapLookup?: LightmapAtlasLookup | null,
  cellSizeMeters = 2.5,
): BspFaceGrid {
  const faces: IndexedBspFace[] = [];
  const atlasSize = lightmapLookup && lightmapLookup.size > 0 ? lightmapLookup.size : 0;
  const invAtlasSize = atlasSize > 0 ? 1 / atlasSize : 1;
  const fallbackLmCoord = atlasSize > 0 ? 2 * invAtlasSize : 0.5;

  let gridMinX = Infinity;
  let gridMinY = Infinity;
  let gridMinZ = Infinity;
  let gridMaxX = -Infinity;
  let gridMaxY = -Infinity;
  let gridMaxZ = -Infinity;

  for (let fi = 0; fi < map.faces.length; fi++) {
    const face = map.faces[fi];
    const verts = face.vertices;
    const nVerts = verts.length;
    if (nVerts < 3) continue;
    if (!isDecalReceivableFace(face)) continue;

    // Convert vertices to Three.js Y-up meters & compute tight face AABB
    const polyPos = new Float32Array(nVerts * 3);
    const polyLm = new Float32Array(nVerts * 2);

    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;

    const slot = lightmapLookup?.slots.get(face);
    const lmMin = face.lightmapMin;
    const hasLightmap = Boolean(slot && lmMin && atlasSize > 0);
    let lmMinU = Infinity;
    let lmMinV = Infinity;
    let lmMaxU = -Infinity;
    let lmMaxV = -Infinity;

    const fUvs = face.uvs;
    for (let i = 0; i < nVerts; i++) {
      const v = verts[i];
      const vx = v[0] * Q2_TO_M;
      const vy = v[2] * Q2_TO_M;
      const vz = -v[1] * Q2_TO_M;
      const p3 = i * 3;
      polyPos[p3] = vx;
      polyPos[p3 + 1] = vy;
      polyPos[p3 + 2] = vz;

      if (vx < minX) minX = vx;
      if (vy < minY) minY = vy;
      if (vz < minZ) minZ = vz;
      if (vx > maxX) maxX = vx;
      if (vy > maxY) maxY = vy;
      if (vz > maxZ) maxZ = vz;

      let lmU = fallbackLmCoord;
      let lmV = fallbackLmCoord;
      if (hasLightmap && slot && lmMin && fUvs && fUvs[i]) {
        const rawU = fUvs[i][0];
        const rawV = fUvs[i][1];
        const localS = Math.max(0.5, Math.min(slot.w - 0.5, (rawU - lmMin[0] * 16) / 16 + 0.5));
        const localT = Math.max(0.5, Math.min(slot.h - 0.5, (rawV - lmMin[1] * 16) / 16 + 0.5));
        lmU = (slot.x + 1 + localS) * invAtlasSize;
        lmV = (slot.y + 1 + localT) * invAtlasSize;
      }
      const p2 = i * 2;
      polyLm[p2] = lmU;
      polyLm[p2 + 1] = lmV;
      if (lmU < lmMinU) lmMinU = lmU;
      if (lmV < lmMinV) lmMinV = lmV;
      if (lmU > lmMaxU) lmMaxU = lmU;
      if (lmV > lmMaxV) lmMaxV = lmV;
    }

    // Normal in Three.js Y-up space (fallback to Newell polygon normal if input normal is degenerate)
    let nx = face.normal[0];
    let ny = face.normal[2];
    let nz = -face.normal[1];
    let nLen = Math.hypot(nx, ny, nz);

    // Newell cross sum verifies polygon area & checks CCW winding relative to face normal
    let cxSum = 0;
    let cySum = 0;
    let czSum = 0;
    const v0x = polyPos[0];
    const v0y = polyPos[1];
    const v0z = polyPos[2];
    for (let i = 1; i < nVerts - 1; i++) {
      const a3 = i * 3;
      const b3 = (i + 1) * 3;
      const e1x = polyPos[a3] - v0x;
      const e1y = polyPos[a3 + 1] - v0y;
      const e1z = polyPos[a3 + 2] - v0z;
      const e2x = polyPos[b3] - v0x;
      const e2y = polyPos[b3 + 1] - v0y;
      const e2z = polyPos[b3 + 2] - v0z;
      cxSum += e1y * e2z - e1z * e2y;
      cySum += e1z * e2x - e1x * e2z;
      czSum += e1x * e2y - e1y * e2x;
    }
    const area2Len = Math.hypot(cxSum, cySum, czSum);
    if (area2Len < 1e-8) continue; // Degenerate zero-area sliver face

    if (nLen < 1e-6) {
      nx = cxSum / area2Len;
      ny = cySum / area2Len;
      nz = czSum / area2Len;
    } else {
      nx /= nLen;
      ny /= nLen;
      nz /= nLen;
    }

    // Enforce consistent outward CCW winding so Sutherland-Hodgman & FrontSide always align!
    if (cxSum * nx + cySum * ny + czSum * nz < 0) {
      for (let l = 0, r = nVerts - 1; l < r; l++, r--) {
        const l3 = l * 3;
        const r3 = r * 3;
        let t = polyPos[l3];
        polyPos[l3] = polyPos[r3];
        polyPos[r3] = t;
        t = polyPos[l3 + 1];
        polyPos[l3 + 1] = polyPos[r3 + 1];
        polyPos[r3 + 1] = t;
        t = polyPos[l3 + 2];
        polyPos[l3 + 2] = polyPos[r3 + 2];
        polyPos[r3 + 2] = t;

        const l2 = l * 2;
        const r2 = r * 2;
        t = polyLm[l2];
        polyLm[l2] = polyLm[r2];
        polyLm[r2] = t;
        t = polyLm[l2 + 1];
        polyLm[l2 + 1] = polyLm[r2 + 1];
        polyLm[r2 + 1] = t;
      }
    }

    const planeDist = polyPos[0] * nx + polyPos[1] * ny + polyPos[2] * nz;

    faces.push({
      faceIndex: faces.length,
      vertices: polyPos,
      lmUvs: polyLm,
      vertexCount: nVerts,
      nx,
      ny,
      nz,
      planeDist,
      minX,
      minY,
      minZ,
      maxX,
      maxY,
      maxZ,
      hasLightmap,
      lmMinU,
      lmMinV,
      lmMaxU,
      lmMaxV,
      surfaceFlags: face.surfaceFlags,
      texture: face.texture,
    });

    if (minX < gridMinX) gridMinX = minX;
    if (minY < gridMinY) gridMinY = minY;
    if (minZ < gridMinZ) gridMinZ = minZ;
    if (maxX > gridMaxX) gridMaxX = maxX;
    if (maxY > gridMaxY) gridMaxY = maxY;
    if (maxZ > gridMaxZ) gridMaxZ = maxZ;
  }

  if (faces.length === 0) {
    return {
      faces,
      minX: 0,
      minY: 0,
      minZ: 0,
      maxX: 1,
      maxY: 1,
      maxZ: 1,
      cellSize: Math.max(0.5, cellSizeMeters),
      invCellSize: 1 / Math.max(0.5, cellSizeMeters),
      dimX: 1,
      dimY: 1,
      dimZ: 1,
      cellOffsets: new Int32Array(1),
      cellCounts: new Int32Array(1),
      cellFaceIndices: new Int32Array(0),
      visitStamp: new Uint32Array(0),
      queryStamp: 0,
      hasLightmapAtlas: atlasSize > 0,
      lightmapAtlasSize: atlasSize,
    };
  }

  // Slight outer margin avoids boundary floating-point misses
  const pad = 0.05;
  gridMinX -= pad;
  gridMinY -= pad;
  gridMinZ -= pad;
  gridMaxX += pad;
  gridMaxY += pad;
  gridMaxZ += pad;

  const spanX = Math.max(0.5, gridMaxX - gridMinX);
  const spanY = Math.max(0.5, gridMaxY - gridMinY);
  const spanZ = Math.max(0.5, gridMaxZ - gridMinZ);

  // Adapt cell size cleanly if map is unusually huge so total cells <= 131,072 (~1MB max)
  let cellSize = Math.max(0.5, cellSizeMeters);
  let dimX = Math.max(1, Math.ceil(spanX / cellSize));
  let dimY = Math.max(1, Math.ceil(spanY / cellSize));
  let dimZ = Math.max(1, Math.ceil(spanZ / cellSize));
  const MAX_CELLS = 131072;
  while (dimX * dimY * dimZ > MAX_CELLS) {
    cellSize *= 1.25;
    dimX = Math.max(1, Math.ceil(spanX / cellSize));
    dimY = Math.max(1, Math.ceil(spanY / cellSize));
    dimZ = Math.max(1, Math.ceil(spanZ / cellSize));
  }

  const invCellSize = 1 / cellSize;
  const totalCells = dimX * dimY * dimZ;
  const cellCounts = new Int32Array(totalCells);
  const strideZ = dimX * dimY;

  // Pass 1: count face-cell memberships
  let totalRefs = 0;
  for (let i = 0; i < faces.length; i++) {
    const f = faces[i];
    const x0 = Math.max(0, Math.min(dimX - 1, Math.floor((f.minX - gridMinX) * invCellSize)));
    const x1 = Math.max(0, Math.min(dimX - 1, Math.floor((f.maxX - gridMinX) * invCellSize)));
    const y0 = Math.max(0, Math.min(dimY - 1, Math.floor((f.minY - gridMinY) * invCellSize)));
    const y1 = Math.max(0, Math.min(dimY - 1, Math.floor((f.maxY - gridMinY) * invCellSize)));
    const z0 = Math.max(0, Math.min(dimZ - 1, Math.floor((f.minZ - gridMinZ) * invCellSize)));
    const z1 = Math.max(0, Math.min(dimZ - 1, Math.floor((f.maxZ - gridMinZ) * invCellSize)));

    for (let cz = z0; cz <= z1; cz++) {
      const zOff = cz * strideZ;
      for (let cy = y0; cy <= y1; cy++) {
        const yOff = zOff + cy * dimX;
        for (let cx = x0; cx <= x1; cx++) {
          cellCounts[yOff + cx]++;
          totalRefs++;
        }
      }
    }
  }

  // Pass 2: prefix sum -> CSR offsets
  const cellOffsets = new Int32Array(totalCells);
  const writeCursor = new Int32Array(totalCells);
  let acc = 0;
  for (let c = 0; c < totalCells; c++) {
    cellOffsets[c] = acc;
    writeCursor[c] = acc;
    acc += cellCounts[c];
  }

  // Pass 3: populate flat CSR face index list
  const cellFaceIndices = new Int32Array(totalRefs);
  for (let i = 0; i < faces.length; i++) {
    const f = faces[i];
    const x0 = Math.max(0, Math.min(dimX - 1, Math.floor((f.minX - gridMinX) * invCellSize)));
    const x1 = Math.max(0, Math.min(dimX - 1, Math.floor((f.maxX - gridMinX) * invCellSize)));
    const y0 = Math.max(0, Math.min(dimY - 1, Math.floor((f.minY - gridMinY) * invCellSize)));
    const y1 = Math.max(0, Math.min(dimY - 1, Math.floor((f.maxY - gridMinY) * invCellSize)));
    const z0 = Math.max(0, Math.min(dimZ - 1, Math.floor((f.minZ - gridMinZ) * invCellSize)));
    const z1 = Math.max(0, Math.min(dimZ - 1, Math.floor((f.maxZ - gridMinZ) * invCellSize)));

    for (let cz = z0; cz <= z1; cz++) {
      const zOff = cz * strideZ;
      for (let cy = y0; cy <= y1; cy++) {
        const yOff = zOff + cy * dimX;
        for (let cx = x0; cx <= x1; cx++) {
          const cellIdx = yOff + cx;
          cellFaceIndices[writeCursor[cellIdx]++] = i;
        }
      }
    }
  }

  return {
    faces,
    minX: gridMinX,
    minY: gridMinY,
    minZ: gridMinZ,
    maxX: gridMaxX,
    maxY: gridMaxY,
    maxZ: gridMaxZ,
    cellSize,
    invCellSize,
    dimX,
    dimY,
    dimZ,
    cellOffsets,
    cellCounts,
    cellFaceIndices,
    visitStamp: new Uint32Array(faces.length),
    queryStamp: 0,
    hasLightmapAtlas: atlasSize > 0,
    lightmapAtlasSize: atlasSize,
  };
}

/**
 * Queries all unique BSP face indices whose AABB overlaps `[minX..maxX, minY..maxY, minZ..maxZ]`.
 * Zero allocations when `outIndices` is reused across calls!
 */
export function queryBspFaceGrid(
  grid: BspFaceGrid,
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
  outIndices: number[] = [],
): number[] {
  outIndices.length = 0;
  if (grid.faces.length === 0) return outIndices;
  if (
    maxX < grid.minX ||
    minX > grid.maxX ||
    maxY < grid.minY ||
    minY > grid.maxY ||
    maxZ < grid.minZ ||
    minZ > grid.maxZ
  ) {
    return outIndices;
  }

  let stamp = (grid.queryStamp + 1) >>> 0;
  if (stamp === 0) {
    grid.visitStamp.fill(0);
    stamp = 1;
  }
  grid.queryStamp = stamp;

  const x0 = Math.max(0, Math.min(grid.dimX - 1, Math.floor((minX - grid.minX) * grid.invCellSize)));
  const x1 = Math.max(0, Math.min(grid.dimX - 1, Math.floor((maxX - grid.minX) * grid.invCellSize)));
  const y0 = Math.max(0, Math.min(grid.dimY - 1, Math.floor((minY - grid.minY) * grid.invCellSize)));
  const y1 = Math.max(0, Math.min(grid.dimY - 1, Math.floor((maxY - grid.minY) * grid.invCellSize)));
  const z0 = Math.max(0, Math.min(grid.dimZ - 1, Math.floor((minZ - grid.minZ) * grid.invCellSize)));
  const z1 = Math.max(0, Math.min(grid.dimZ - 1, Math.floor((maxZ - grid.minZ) * grid.invCellSize)));

  const strideZ = grid.dimX * grid.dimY;
  const offsets = grid.cellOffsets;
  const counts = grid.cellCounts;
  const indices = grid.cellFaceIndices;
  const visit = grid.visitStamp;
  const faces = grid.faces;

  for (let cz = z0; cz <= z1; cz++) {
    const zOff = cz * strideZ;
    for (let cy = y0; cy <= y1; cy++) {
      const yOff = zOff + cy * grid.dimX;
      for (let cx = x0; cx <= x1; cx++) {
        const cellIdx = yOff + cx;
        const start = offsets[cellIdx];
        const end = start + counts[cellIdx];
        for (let k = start; k < end; k++) {
          const fi = indices[k];
          if (visit[fi] === stamp) continue;
          visit[fi] = stamp;
          const f = faces[fi];
          if (
            f.maxX >= minX &&
            f.minX <= maxX &&
            f.maxY >= minY &&
            f.minY <= maxY &&
            f.maxZ >= minZ &&
            f.minZ <= maxZ
          ) {
            outIndices.push(fi);
          }
        }
      }
    }
  }

  return outIndices;
}

/**
 * Builds the oriented tangent projection frame `(T, B, N)` and half-extents for a splat,
 * stretching glancing oblique shots up to `1.85x` along the projected incoming shot velocity.
 */
export function computeDecalFrame(
  origin: readonly [number, number, number],
  normal: readonly [number, number, number],
  radius: number,
  incomingDir?: readonly [number, number, number] | null,
  spinAngleRad = 0,
): DecalProjectionFrame {
  const safeRadius = Math.max(0.04, radius);
  const nLen = Math.hypot(normal[0], normal[1], normal[2]);
  const nx = nLen > 1e-8 ? normal[0] / nLen : 0;
  const ny = nLen > 1e-8 ? normal[1] / nLen : 1;
  const nz = nLen > 1e-8 ? normal[2] / nLen : 0;

  let tx = 1;
  let ty = 0;
  let tz = 0;
  let bx = 0;
  let by = 1;
  let bz = 0;
  let stretchU = 1.0;
  let stretchV = 1.0;
  let obliqueFactor = 0.0;
  let usedOblique = false;

  if (incomingDir) {
    const dLen = Math.hypot(incomingDir[0], incomingDir[1], incomingDir[2]);
    if (dLen > 1e-6) {
      const dx = incomingDir[0] / dLen;
      const dy = incomingDir[1] / dLen;
      const dz = incomingDir[2] / dLen;
      const dDotN = dx * nx + dy * ny + dz * nz;
      const px = dx - nx * dDotN;
      const py = dy - ny * dDotN;
      const pz = dz - nz * dDotN;
      const pLen = Math.hypot(px, py, pz);

      if (pLen > 0.18) {
        tx = px / pLen;
        ty = py / pLen;
        tz = pz / pLen;
        // B = normalize(N x T)
        bx = ny * tz - nz * ty;
        by = nz * tx - nx * tz;
        bz = nx * ty - ny * tx;
        const bLen = Math.hypot(bx, by, bz) || 1;
        bx /= bLen;
        by /= bLen;
        bz /= bLen;

        const cosIncidence = Math.abs(dDotN);
        obliqueFactor = Math.max(0, Math.min(1, (1 - cosIncidence - 0.15) / 0.72));
        stretchU = Math.min(MAX_OBLIQUE_STRETCH, 1.0 + obliqueFactor * (MAX_OBLIQUE_STRETCH - 1.0));
        stretchV = 1.0 - obliqueFactor * 0.14;
        usedOblique = true;
      }
    }
  }

  if (!usedOblique) {
    // Deterministic orthonormal basis from surface normal + spinAngleRad
    const hx = Math.abs(ny) < 0.92 ? 0 : 1;
    const hy = Math.abs(ny) < 0.92 ? 1 : 0;
    const hz = 0;

    let t0x = hy * nz - hz * ny;
    let t0y = hz * nx - hx * nz;
    let t0z = hx * ny - hy * nx;
    const t0Len = Math.hypot(t0x, t0y, t0z) || 1;
    t0x /= t0Len;
    t0y /= t0Len;
    t0z /= t0Len;

    const b0x = ny * t0z - nz * t0y;
    const b0y = nz * t0x - nx * t0z;
    const b0z = nx * t0y - ny * t0x;

    const c = Math.cos(spinAngleRad);
    const s = Math.sin(spinAngleRad);
    tx = t0x * c + b0x * s;
    ty = t0y * c + b0y * s;
    tz = t0z * c + b0z * s;
    bx = -t0x * s + b0x * c;
    by = -t0y * s + b0y * c;
    bz = -t0z * s + b0z * c;
  }

  const halfU = safeRadius * stretchU;
  const halfV = safeRadius * stretchV;
  const halfDepth = Math.max(halfU, halfV, 0.22);

  return {
    origin: [origin[0], origin[1], origin[2]],
    normal: [nx, ny, nz],
    tangent: [tx, ty, tz],
    bitangent: [bx, by, bz],
    halfU,
    halfV,
    halfDepth,
    stretchU,
    stretchV,
    obliqueFactor,
    preferObliqueVariant: obliqueFactor >= 0.35,
  };
}

/**
 * Pure Sutherland-Hodgman single half-space clipper (`dot(P, planeN) + planeD >= 0`).
 * Interpolates 3D position and Lump 7 lightmap `(lmU, lmV)` exactly along clipped edges.
 */
export function clipPolygonAgainstPlane(
  poly: readonly ClippedVertex[],
  planeNx: number,
  planeNy: number,
  planeNz: number,
  planeD: number,
): ClippedVertex[] {
  const n = poly.length;
  if (n < 3) return [];
  const out: ClippedVertex[] = [];
  const EPS = 1e-6;

  let prev = poly[n - 1];
  let prevDist = prev.x * planeNx + prev.y * planeNy + prev.z * planeNz + planeD;
  let prevInside = prevDist >= -EPS;

  for (let i = 0; i < n; i++) {
    const curr = poly[i];
    const currDist = curr.x * planeNx + curr.y * planeNy + curr.z * planeNz + planeD;
    const currInside = currDist >= -EPS;

    if (currInside !== prevInside) {
      const denom = prevDist - currDist;
      const t = Math.abs(denom) > 1e-12 ? Math.max(0, Math.min(1, prevDist / denom)) : 0.5;
      out.push({
        x: prev.x + (curr.x - prev.x) * t,
        y: prev.y + (curr.y - prev.y) * t,
        z: prev.z + (curr.z - prev.z) * t,
        lmU: prev.lmU + (curr.lmU - prev.lmU) * t,
        lmV: prev.lmV + (curr.lmV - prev.lmV) * t,
      });
    }
    if (currInside) {
      out.push(curr);
    }

    prev = curr;
    prevDist = currDist;
    prevInside = currInside;
  }

  return out;
}

// =============================================================================
// Internal Zero-GC Ping-Pong Sutherland-Hodgman Clipping Workspace
// =============================================================================

const MAX_CLIP_POLY_VERTS = 48; // Convex BSP faces (<=32) + 6 clip planes can never exceed 48

interface ClipScratch {
  /** Flat [x, y, z, lmU, lmV] per vertex (5 floats/vert). */
  bufA: Float64Array;
  bufB: Float64Array;
  queryIndices: number[];
}

function createClipScratch(): ClipScratch {
  return {
    bufA: new Float64Array(MAX_CLIP_POLY_VERTS * 5),
    bufB: new Float64Array(MAX_CLIP_POLY_VERTS * 5),
    queryIndices: [],
  };
}

function clipBufferAgainstPlane(
  src: Float64Array,
  srcCount: number,
  dst: Float64Array,
  planeNx: number,
  planeNy: number,
  planeNz: number,
  planeD: number,
): number {
  if (srcCount < 3) return 0;
  const EPS = 1e-6;
  let dstCount = 0;

  const lastOff = (srcCount - 1) * 5;
  let px = src[lastOff];
  let py = src[lastOff + 1];
  let pz = src[lastOff + 2];
  let pu = src[lastOff + 3];
  let pv = src[lastOff + 4];
  let prevDist = px * planeNx + py * planeNy + pz * planeNz + planeD;
  let prevInside = prevDist >= -EPS;

  for (let i = 0; i < srcCount; i++) {
    const off = i * 5;
    const cx = src[off];
    const cy = src[off + 1];
    const cz = src[off + 2];
    const cu = src[off + 3];
    const cv = src[off + 4];
    const currDist = cx * planeNx + cy * planeNy + cz * planeNz + planeD;
    const currInside = currDist >= -EPS;

    if (currInside !== prevInside && dstCount < MAX_CLIP_POLY_VERTS) {
      const denom = prevDist - currDist;
      const t = Math.abs(denom) > 1e-12 ? Math.max(0, Math.min(1, prevDist / denom)) : 0.5;
      const dOff = dstCount * 5;
      dst[dOff] = px + (cx - px) * t;
      dst[dOff + 1] = py + (cy - py) * t;
      dst[dOff + 2] = pz + (cz - pz) * t;
      dst[dOff + 3] = pu + (cu - pu) * t;
      dst[dOff + 4] = pv + (cv - pv) * t;
      dstCount++;
    }
    if (currInside && dstCount < MAX_CLIP_POLY_VERTS) {
      const dOff = dstCount * 5;
      dst[dOff] = cx;
      dst[dOff + 1] = cy;
      dst[dOff + 2] = cz;
      dst[dOff + 3] = cu;
      dst[dOff + 4] = cv;
      dstCount++;
    }

    px = cx;
    py = cy;
    pz = cz;
    pu = cu;
    pv = cv;
    prevDist = currDist;
    prevInside = currInside;
  }

  return dstCount;
}

interface FaceClipCallback {
  (
    face: IndexedBspFace,
    poly: Float64Array,
    vertCount: number,
    uAxisX: number,
    uAxisY: number,
    uAxisZ: number,
    vAxisX: number,
    vAxisY: number,
    vAxisZ: number,
    invSpanU: number,
    invSpanV: number,
    downUvX: number,
    downUvY: number,
    verticality: number,
  ): void;
}

/**
 * Core zero-GC Sutherland-Hodgman 6-plane OBB clipper with exact isometric 90° corner unfolding.
 * Shared identically by both `clipDecalToBspGrid()` (pure unit-testable API) and
 * `ClippedPaintDecalLayer.addSplat()` (real-time ring-buffer hot path).
 */
function clipDecalFacesInternal(
  grid: BspFaceGrid,
  frame: DecalProjectionFrame,
  scratch: ClipScratch,
  onClippedFace: FaceClipCallback,
): number {
  const [ox, oy, oz] = frame.origin;
  const [nx, ny, nz] = frame.normal;
  const [tx, ty, tz] = frame.tangent;
  const [bx, by, bz] = frame.bitangent;
  const halfU = frame.halfU;
  const halfV = frame.halfV;
  const halfDepth = frame.halfDepth;

  // Tight conservative world-space AABB enclosing the oriented decal OBB
  const extX = Math.abs(tx) * halfU + Math.abs(bx) * halfV + Math.abs(nx) * halfDepth + 0.02;
  const extY = Math.abs(ty) * halfU + Math.abs(by) * halfV + Math.abs(ny) * halfDepth + 0.02;
  const extZ = Math.abs(tz) * halfU + Math.abs(bz) * halfV + Math.abs(nz) * halfDepth + 0.02;

  const candidates = queryBspFaceGrid(
    grid,
    ox - extX,
    oy - extY,
    oz - extZ,
    ox + extX,
    oy + extY,
    oz + extZ,
    scratch.queryIndices,
  );
  if (candidates.length === 0) return 0;

  const invSpanU = 1 / (2 * halfU);
  const invSpanV = 1 / (2 * halfV);
  const coplanarMaxDepth = Math.max(0.06, Math.min(halfDepth, Math.min(halfU, halfV) * 0.24));
  const maxWrapPlaneDist = Math.max(halfU, halfV) + 0.02;

  let wrappedFaceCount = 0;

  for (let ci = 0; ci < candidates.length; ci++) {
    const face = grid.faces[candidates[ci]];
    const fDotN = face.nx * nx + face.ny * ny + face.nz * nz;
    if (fDotN <= DECAL_FACE_NORMAL_DOT_MIN) continue;

    // Signed distance from decal origin to candidate face plane along face normal
    const signedDistO = ox * face.nx + oy * face.ny + oz * face.nz - face.planeDist;
    if (Math.abs(signedDistO) > maxWrapPlaneDist) continue;

    // Exact isometric corner-unfolding basis:
    //   cos(theta) + sin^2(theta) / (1 + cos(theta)) === 1.0 across all wrap angles 0°..90°+!
    //   At crease (ln = 0), uUnfolded === dot(P - O, T) -> seamless C0 continuity across 90° edges!
    const foldScale = 1.0 / (1.0 + Math.max(-0.14, fDotN));
    const ft = (face.nx * tx + face.ny * ty + face.nz * tz) * foldScale;
    const fb = (face.nx * bx + face.ny * by + face.nz * bz) * foldScale;

    const uAxisX = tx - nx * ft;
    const uAxisY = ty - ny * ft;
    const uAxisZ = tz - nz * ft;

    const vAxisX = bx - nx * fb;
    const vAxisY = by - ny * fb;
    const vAxisZ = bz - nz * fb;

    // Depth clip limits prevent bleeding onto parallel walls behind thin crates
    // AND prevent T-junction reflection wrap onto the hidden side of an adjacent edge!
    let posDepth = halfDepth;
    let negDepth = halfDepth;
    if (fDotN > 0.85) {
      // Nearly coplanar face: reject parallel walls behind thin cover
      posDepth = coplanarMaxDepth;
      negDepth = coplanarMaxDepth;
    } else if (signedDistO < -0.005) {
      // Convex wrap (e.g., 90° outer crate/bunker corner): extends strictly behind hit plane (ln <= 0)
      posDepth = 0.015;
    } else if (signedDistO > 0.005) {
      // Concave wrap (e.g., 90° interior wall/floor corner): extends strictly in front of hit plane (ln >= 0)
      negDepth = 0.015;
    }

    // Copy face vertices + Lump 7 lightmap UVs into scratch.bufA
    const vCount = Math.min(face.vertexCount, MAX_CLIP_POLY_VERTS);
    const fVerts = face.vertices;
    const fLm = face.lmUvs;
    const bufA = scratch.bufA;
    const bufB = scratch.bufB;
    for (let i = 0; i < vCount; i++) {
      const p3 = i * 3;
      const p2 = i * 2;
      const d5 = i * 5;
      bufA[d5] = fVerts[p3];
      bufA[d5 + 1] = fVerts[p3 + 1];
      bufA[d5 + 2] = fVerts[p3 + 2];
      bufA[d5 + 3] = fLm[p2];
      bufA[d5 + 4] = fLm[p2 + 1];
    }

    const uOrigin = ox * uAxisX + oy * uAxisY + oz * uAxisZ;
    const vOrigin = ox * vAxisX + oy * vAxisY + oz * vAxisZ;
    const nOrigin = ox * nx + oy * ny + oz * nz;

    // 6-Plane Sutherland-Hodgman OBB clip (ping-pong bufA <-> bufB, ZERO allocations!)
    let n = clipBufferAgainstPlane(bufA, vCount, bufB, -uAxisX, -uAxisY, -uAxisZ, uOrigin + halfU);
    if (n < 3) continue;
    n = clipBufferAgainstPlane(bufB, n, bufA, uAxisX, uAxisY, uAxisZ, -uOrigin + halfU);
    if (n < 3) continue;
    n = clipBufferAgainstPlane(bufA, n, bufB, -vAxisX, -vAxisY, -vAxisZ, vOrigin + halfV);
    if (n < 3) continue;
    n = clipBufferAgainstPlane(bufB, n, bufA, vAxisX, vAxisY, vAxisZ, -vOrigin + halfV);
    if (n < 3) continue;
    n = clipBufferAgainstPlane(bufA, n, bufB, -nx, -ny, -nz, nOrigin + posDepth);
    if (n < 3) continue;
    n = clipBufferAgainstPlane(bufB, n, bufA, nx, ny, nz, -nOrigin + negDepth);
    if (n < 3) continue;

    // Compute world-gravity downward direction projected into this clipped face's decal UV space!
    // World gravity G = (0, -1, 0); projection onto face plane N_f is (ny*nx, ny*ny - 1, ny*nz).
    const absFaceNy = Math.abs(face.ny);
    let downUvX = 0.0;
    let downUvY = -1.0;
    let verticality = 0.0;

    if (absFaceNy < 0.45) {
      const gx = face.ny * face.nx;
      const gy = face.ny * face.ny - 1.0;
      const gz = face.ny * face.nz;
      const gLen = Math.hypot(gx, gy, gz);
      if (gLen > 1e-4) {
        const ghx = gx / gLen;
        const ghy = gy / gLen;
        const ghz = gz / gLen;
        const du = (ghx * uAxisX + ghy * uAxisY + ghz * uAxisZ) * invSpanU;
        const dv = (ghx * vAxisX + ghy * vAxisY + ghz * vAxisZ) * invSpanV;
        const dLen = Math.hypot(du, dv);
        if (dLen > 1e-5) {
          downUvX = du / dLen;
          downUvY = dv / dLen;
          verticality = Math.max(0, Math.min(1, (0.45 - absFaceNy) / (0.45 - 0.12)));
        }
      }
    }

    wrappedFaceCount++;
    onClippedFace(
      face,
      bufA,
      n,
      uAxisX,
      uAxisY,
      uAxisZ,
      vAxisX,
      vAxisY,
      vAxisZ,
      invSpanU,
      invSpanV,
      downUvX,
      downUvY,
      verticality,
    );
  }

  return wrappedFaceCount;
}

const PURE_CLIP_SCRATCH = createClipScratch();

/**
 * Pure deterministic BSP decal clipper for unit testing (`tests/visuals.test.ts`)
 * and offline inspection. Returns tightly-packed triangle geometry strictly clipped
 * inside all touched BSP faces with exact Lump 7 lightmap UVs and zero overhang.
 */
export function clipDecalToBspGrid(
  grid: BspFaceGrid,
  params: DecalClipParams,
): ClippedDecalMeshData {
  const frame = computeDecalFrame(
    params.origin,
    params.normal,
    params.radius,
    params.incomingDir,
    params.spinAngleRad ?? 0,
  );
  const normalOffset = params.normalOffset ?? DEFAULT_DECAL_NORMAL_OFFSET;
  const [ox, oy, oz] = frame.origin;

  const posOut: number[] = [];
  const normOut: number[] = [];
  const uvOut: number[] = [];
  const lmOut: number[] = [];
  const faceIdxOut: number[] = [];

  const wrappedFaceCount = clipDecalFacesInternal(
    grid,
    frame,
    PURE_CLIP_SCRATCH,
    (face, poly, vertCount, uAx, uAy, uAz, vAx, vAy, vAz, invSpanU, invSpanV) => {
      const fnx = face.nx;
      const fny = face.ny;
      const fnz = face.nz;
      const offX = fnx * normalOffset;
      const offY = fny * normalOffset;
      const offZ = fnz * normalOffset;

      const x0 = poly[0];
      const y0 = poly[1];
      const z0 = poly[2];
      const lmU0 = poly[3];
      const lmV0 = poly[4];
      const u0 = 0.5 + ((x0 - ox) * uAx + (y0 - oy) * uAy + (z0 - oz) * uAz) * invSpanU;
      const v0 = 0.5 + ((x0 - ox) * vAx + (y0 - oy) * vAy + (z0 - oz) * vAz) * invSpanV;

      for (let i = 1; i < vertCount - 1; i++) {
        const a5 = i * 5;
        const b5 = (i + 1) * 5;
        const x1 = poly[a5];
        const y1 = poly[a5 + 1];
        const z1 = poly[a5 + 2];
        const x2 = poly[b5];
        const y2 = poly[b5 + 1];
        const z2 = poly[b5 + 2];

        // Skip degenerate micro-sliver triangles
        const e1x = x1 - x0;
        const e1y = y1 - y0;
        const e1z = z1 - z0;
        const e2x = x2 - x0;
        const e2y = y2 - y0;
        const e2z = z2 - z0;
        const cx = e1y * e2z - e1z * e2y;
        const cy = e1z * e2x - e1x * e2z;
        const cz = e1x * e2y - e1y * e2x;
        if (cx * cx + cy * cy + cz * cz < 1e-10) continue;

        const u1 = 0.5 + ((x1 - ox) * uAx + (y1 - oy) * uAy + (z1 - oz) * uAz) * invSpanU;
        const v1 = 0.5 + ((x1 - ox) * vAx + (y1 - oy) * vAy + (z1 - oz) * vAz) * invSpanV;
        const u2 = 0.5 + ((x2 - ox) * uAx + (y2 - oy) * uAy + (z2 - oz) * uAz) * invSpanU;
        const v2 = 0.5 + ((x2 - ox) * vAx + (y2 - oy) * vAy + (z2 - oz) * vAz) * invSpanV;

        posOut.push(
          x0 + offX, y0 + offY, z0 + offZ,
          x1 + offX, y1 + offY, z1 + offZ,
          x2 + offX, y2 + offY, z2 + offZ,
        );
        normOut.push(fnx, fny, fnz, fnx, fny, fnz, fnx, fny, fnz);
        uvOut.push(u0, v0, u1, v1, u2, v2);
        lmOut.push(lmU0, lmV0, poly[a5 + 3], poly[a5 + 4], poly[b5 + 3], poly[b5 + 4]);
        faceIdxOut.push(face.faceIndex);
      }
    },
  );

  return {
    positions: new Float32Array(posOut),
    normals: new Float32Array(normOut),
    uvs: new Float32Array(uvOut),
    lmUvs: new Float32Array(lmOut),
    faceIndices: new Int32Array(faceIdxOut),
    triangleCount: faceIdxOut.length,
    wrappedFaceCount,
    frame,
  };
}

// =============================================================================
// Fallback Procedural Splat Atlases (Node & Standalone Safe!)
// =============================================================================

function makeDecalPlaceholderLightmap(): THREE.DataTexture {
  const tex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 0]), 1, 1, THREE.RGBAFormat);
  tex.colorSpace = THREE.NoColorSpace;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.channel = 1;
  tex.flipY = false;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Generates a crisp standalone 2x2 alpha + raised-meniscus normal atlas if the caller
 * does not inject shared atlases from `paintVfx.ts`. Uses pure `DataTexture` in Node
 * so unit tests run cleanly without a DOM!
 */
function createFallbackSplatAtlases(): {
  alphaAtlas: THREE.DataTexture;
  normalAtlas: THREE.DataTexture;
} {
  const tile = 64;
  const size = tile * 2;
  const alphaBytes = new Uint8Array(size * size * 4);
  const heights = new Float32Array(size * size);

  for (let ty = 0; ty < 2; ty++) {
    for (let tx = 0; tx < 2; tx++) {
      const variant = ty * 2 + tx;
      for (let py = 0; py < tile; py++) {
        for (let px = 0; px < tile; px++) {
          const u = (px + 0.5) / tile - 0.5;
          const v = (py + 0.5) / tile - 0.5;
          const r = Math.hypot(u, v);
          const ang = Math.atan2(v, u);
          const wobble =
            0.055 * Math.sin(ang * (5 + variant * 2) + variant * 1.1) +
            0.032 * Math.cos(ang * (9 + variant) - variant * 0.7) +
            (variant === 1 ? Math.max(0, Math.cos(ang)) * 0.08 : 0);
          const edgeDist = 0.34 + wobble - r;
          const a = Math.max(0, Math.min(1, edgeDist * 18));
          const x = tx * tile + px;
          const y = ty * tile + py;
          const idx = y * size + x;
          const o = idx * 4;
          alphaBytes[o] = 255;
          alphaBytes[o + 1] = 255;
          alphaBytes[o + 2] = 255;
          alphaBytes[o + 3] = Math.round(a * 255);
          // Raised meniscus ridge near outer perimeter + smooth dome inside
          const rim = Math.max(0, 1 - Math.abs(edgeDist - 0.04) * 16) * a;
          heights[idx] = Math.min(1, a * 0.72 + rim * 0.35);
        }
      }
    }
  }

  const normBytes = new Uint8Array(size * size * 4);
  for (let ty = 0; ty < 2; ty++) {
    const yMin = ty * tile;
    const yMax = yMin + tile - 1;
    for (let tx = 0; tx < 2; tx++) {
      const xMin = tx * tile;
      const xMax = xMin + tile - 1;
      for (let y = yMin; y <= yMax; y++) {
        const yU = y > yMin ? y - 1 : yMin;
        const yD = y < yMax ? y + 1 : yMax;
        for (let x = xMin; x <= xMax; x++) {
          const xL = x > xMin ? x - 1 : xMin;
          const xR = x < xMax ? x + 1 : xMax;
          const dx = (heights[y * size + xL] - heights[y * size + xR]) * 3.0;
          const dy = (heights[yD * size + x] - heights[yU * size + x]) * 3.0;
          const len = Math.hypot(dx, dy, 1.0) || 1;
          const o = (y * size + x) * 4;
          normBytes[o] = Math.round(((dx / len) * 0.5 + 0.5) * 255);
          normBytes[o + 1] = Math.round(((dy / len) * 0.5 + 0.5) * 255);
          normBytes[o + 2] = Math.round(((1.0 / len) * 0.5 + 0.5) * 255);
          normBytes[o + 3] = 255;
        }
      }
    }
  }

  const alphaAtlas = new THREE.DataTexture(alphaBytes, size, size, THREE.RGBAFormat);
  alphaAtlas.colorSpace = THREE.NoColorSpace;
  alphaAtlas.generateMipmaps = true;
  alphaAtlas.minFilter = THREE.LinearMipmapLinearFilter;
  alphaAtlas.magFilter = THREE.LinearFilter;
  alphaAtlas.needsUpdate = true;

  const normalAtlas = new THREE.DataTexture(normBytes, size, size, THREE.RGBAFormat);
  normalAtlas.colorSpace = THREE.NoColorSpace;
  normalAtlas.generateMipmaps = true;
  normalAtlas.minFilter = THREE.LinearMipmapLinearFilter;
  normalAtlas.magFilter = THREE.LinearFilter;
  normalAtlas.needsUpdate = true;

  return { alphaAtlas, normalAtlas };
}

// =============================================================================
// Single Ring-Buffered Geometry + Living Wet-to-Drying Paint TSL 2.0
// =============================================================================

/**
 * Single-draw-call, MSAA-safe, zero-GC BSP-clipped paint decal layer with
 * Living Wet-to-Drying Paint TSL 2.0:
 *
 * - Strictly 7 vertex buffers (`position`, `normal`, `uv`, `uv1`, `aDecalColor`,
 *   `aDecalMeta`, `aDecalDir`) <= 8 WebGPU vertex buffer limit!
 * - Sutherland-Hodgman 6-plane OBB clipping wraps paint 90° around crates, bunkers,
 *   walls, and stairs with ZERO floating corners and ZERO z-fighting.
 * - Living TSL 2.0 shader:
 *   * Fresh hits lose their gloss and fade out over six seconds.
 *   * Gravity-aligned micro-drips creep down vertical walls (`|Ny| < 0.45`).
 *   * Subtle capillary darkening halo around outer splat rim (`alpha` band).
 *   * Full IBSP v38 Lump 7 baked lightmap integration (`uv(1)`) matching `worldMaterials.ts`
 *     Competitive Readability floor (`0.46`) so paint sits naturally inside baked shadows/torches!
 */
export class ClippedPaintDecalLayer {
  readonly mesh: THREE.Mesh;
  readonly geometry: THREE.BufferGeometry;
  readonly material: THREE.MeshPhysicalNodeMaterial;
  readonly maxTriangles: number;
  readonly maxVertices: number;

  private readonly uTime = uniform(0.0);
  private readonly uHasLightMap = uniform(0.0);
  private readonly uLightMapIntensity = uniform(1.0);
  private readonly uDecalQuality = uniform(0.75);
  private readonly lightMapTexNode: ReturnType<typeof texture>;
  private readonly placeholderLightMap: THREE.DataTexture;
  private readonly ownsFallbackAtlases: boolean;
  private readonly alphaAtlas: THREE.Texture;
  private readonly normalAtlas: THREE.Texture;

  private readonly posBuf: Float32Array;
  private readonly normBuf: Float32Array;
  private readonly uvBuf: Float32Array;
  private readonly uv1Buf: Float32Array;
  private readonly colorBuf: Float32Array;
  private readonly metaBuf: Float32Array;
  private readonly dirBuf: Float32Array;

  private readonly posAttr: THREE.BufferAttribute;
  private readonly normAttr: THREE.BufferAttribute;
  private readonly uvAttr: THREE.BufferAttribute;
  private readonly uv1Attr: THREE.BufferAttribute;
  private readonly colorAttr: THREE.BufferAttribute;
  private readonly metaAttr: THREE.BufferAttribute;
  private readonly dirAttr: THREE.BufferAttribute;

  private readonly scratch = createClipScratch();
  private readonly tmpColor = new THREE.Color();

  private grid: BspFaceGrid | null = null;
  private simTime = 0;
  private vertexCursor = 0;
  private activeVertexCount = 0;
  private splatSeq = 0;
  private qualityPreset: DecalQualityPreset = 'esports';

  // Coalesced per-frame dirty vertex ranges (at most 1 contiguous or 2 wrap-around GPU uploads!)
  private dirtyMinA = -1;
  private dirtyMaxA = -1;
  private dirtyMinB = -1;
  private dirtyMaxB = -1;

  constructor(options: ClippedPaintDecalOptions = {}) {
    this.maxTriangles = Math.max(16, options.maxTriangles ?? DEFAULT_MAX_DECAL_TRIANGLES);
    this.maxVertices = this.maxTriangles * 3;

    if (options.alphaAtlas && options.normalAtlas) {
      this.alphaAtlas = options.alphaAtlas;
      this.normalAtlas = options.normalAtlas;
      this.ownsFallbackAtlases = false;
    } else {
      const fb = createFallbackSplatAtlases();
      this.alphaAtlas = options.alphaAtlas ?? fb.alphaAtlas;
      this.normalAtlas = options.normalAtlas ?? fb.normalAtlas;
      this.ownsFallbackAtlases = true;
    }

    this.placeholderLightMap = makeDecalPlaceholderLightmap();
    this.lightMapTexNode = texture(this.placeholderLightMap);

    // Preallocate all 7 vertex attribute buffers (ZERO per-splat allocations!)
    this.posBuf = new Float32Array(this.maxVertices * 3);
    this.normBuf = new Float32Array(this.maxVertices * 3);
    this.uvBuf = new Float32Array(this.maxVertices * 2);
    this.uv1Buf = new Float32Array(this.maxVertices * 2);
    this.colorBuf = new Float32Array(this.maxVertices * 4);
    this.metaBuf = new Float32Array(this.maxVertices * 4);
    this.dirBuf = new Float32Array(this.maxVertices * 4);

    this.posAttr = new THREE.BufferAttribute(this.posBuf, 3);
    this.normAttr = new THREE.BufferAttribute(this.normBuf, 3);
    this.uvAttr = new THREE.BufferAttribute(this.uvBuf, 2);
    this.uv1Attr = new THREE.BufferAttribute(this.uv1Buf, 2);
    this.colorAttr = new THREE.BufferAttribute(this.colorBuf, 4);
    this.metaAttr = new THREE.BufferAttribute(this.metaBuf, 4);
    this.dirAttr = new THREE.BufferAttribute(this.dirBuf, 4);

    this.posAttr.setUsage(THREE.DynamicDrawUsage);
    this.normAttr.setUsage(THREE.DynamicDrawUsage);
    this.uvAttr.setUsage(THREE.DynamicDrawUsage);
    this.uv1Attr.setUsage(THREE.DynamicDrawUsage);
    this.colorAttr.setUsage(THREE.DynamicDrawUsage);
    this.metaAttr.setUsage(THREE.DynamicDrawUsage);
    this.dirAttr.setUsage(THREE.DynamicDrawUsage);

    this.geometry = new THREE.BufferGeometry();
    this.geometry.setAttribute('position', this.posAttr);
    this.geometry.setAttribute('normal', this.normAttr);
    this.geometry.setAttribute('uv', this.uvAttr);
    this.geometry.setAttribute('uv1', this.uv1Attr);
    this.geometry.setAttribute('aDecalColor', this.colorAttr);
    this.geometry.setAttribute('aDecalMeta', this.metaAttr);
    this.geometry.setAttribute('aDecalDir', this.dirAttr);
    // A mirrored index lets one draw span the end of the ring in oldest-to-newest
    // order. Expiry only moves the draw range, never copies or re-uploads vertices.
    const Index = this.maxVertices <= 65535 ? Uint16Array : Uint32Array;
    const indices = new Index(this.maxVertices * 2);
    for (let i = 0; i < this.maxVertices; i++) indices[i] = indices[i + this.maxVertices] = i;
    this.geometry.setIndex(new THREE.BufferAttribute(indices, 1));
    this.geometry.setDrawRange(0, 0);

    // --- Living Wet-to-Drying Paint TSL 2.0 Material (Single-Pass Shared Node Graph!) ---
    const uTime = this.uTime;
    const uHasLightMap = this.uHasLightMap;
    const uLightMapIntensity = this.uLightMapIntensity;
    const uDecalQuality = this.uDecalQuality;
    const lightMapTexNode = this.lightMapTexNode;
    const alphaTexNode = texture(this.alphaAtlas);
    const normalTexNode = texture(this.normalAtlas);

    const toAtlasUv = (localUv: ReturnType<typeof vec2>, variantIdx: ReturnType<typeof float>) => {
      const vIdx = clamp(floor(variantIdx.add(0.5)), float(0.0), float(3.0));
      const col = mod(vIdx, float(2.0));
      const row = floor(vIdx.mul(0.5));
      // Inset padding keeps bilinear/mip filtering strictly inside each 2x2 atlas quadrant
      const inset = float(0.005);
      const span = float(0.49);
      const clampedUv = clamp(localUv, vec2(0.0, 0.0), vec2(1.0, 1.0));
      return vec2(
        col.mul(0.5).add(inset).add(clampedUv.x.mul(span)),
        row.mul(0.5).add(inset).add(clampedUv.y.mul(span)),
      );
    };

    // Shared per-fragment TSL nodes (evaluated ONCE in WGSL across all PBR material slots!)
    const colSeedAttr = attribute('aDecalColor', 'vec4');
    const metaAttr = attribute('aDecalMeta', 'vec4');
    const dirAttr = attribute('aDecalDir', 'vec4');
    const baseUv = uv(0);
    const lmUv = uv(1);

    const age = max(float(0.0), uTime.sub(metaAttr.x));
    // Fit the original wet-to-matte curve into the shorter visible lifetime.
    const cureAge = age.mul(DECAL_DRY_COMPLETE_SEC / SURFACE_PAINT_LIFETIME_SEC);
    const dry = smoothstep(float(DECAL_WET_HOLD_START_SEC), float(DECAL_DRY_COMPLETE_SEC), cureAge);
    const wet = float(1.0).sub(dry);

    const rel = baseUv.sub(vec2(0.5, 0.5));
    const baseAtlasUv = toAtlasUv(baseUv, metaAttr.y).toVar('dp3DecalBaseUv');
    // Hoisted uniform-control-flow UV gradients enable branch-guarded textureSampleGrad!
    const dAtlasUvDx = dFdx(baseAtlasUv).toVar('dp3DecalDUvDx');
    const dAtlasUvDy = dFdy(baseAtlasUv).toVar('dp3DecalDUvDy');

    // Compute alpha + gravity-aligned vertical micro-drips (skips 2nd alpha fetch on floors & RAW mode!)
    const evalDripAndAlpha = Fn(() => {
      const baseAlpha = sampleGrad(alphaTexNode, baseAtlasUv, dAtlasUvDx, dAtlasUvDy).a.toVar('dp3DecalBaseA');
      const outAlpha = baseAlpha.toVar('dp3DecalFinalA');
      const outIsDrip = float(0.0).toVar('dp3DecalIsDrip');
      const outNormUv = baseAtlasUv.toVar('dp3DecalNormUv');

      const enableLiving = step(float(0.1), uDecalQuality);
      // Strictly ascending smoothstep(0.12, 0.45, |Ny|) inverted cleanly (GLSL ES 3.00 + WGSL spec-safe!)
      const vertMask = float(1.0)
        .sub(smoothstep(float(0.12), float(0.45), abs(normalWorld.y)))
        .mul(dirAttr.z)
        .mul(enableLiving);

      If(vertMask.greaterThan(0.01), () => {
        const dripRamp = smoothstep(float(0.0), float(1.1), age);
        const dripFreeze = float(1.0).sub(exp(age.min(float(20.0)).negate().div(float(5.2))));
        const dripProg = dripRamp.mul(dripFreeze);

        const downDir = dirAttr.xy;
        const perpDir = vec2(downDir.y.negate(), downDir.x);
        const alongDown = dot(rel, downDir);
        const across = dot(rel, perpDir);

        // 3-4 organic viscous rivulet channels seeded per splat
        const dripSeed = dirAttr.w;
        const w1 = sin(across.mul(27.0).add(dripSeed.mul(19.3)));
        const w2 = cos(across.mul(47.0).sub(dripSeed.mul(31.7)));
        const rivulet = smoothstep(float(0.28), float(0.84), w1.mul(0.62).add(w2.mul(0.38)));
        const lenMod = mix(float(0.45), float(1.0), w1.mul(0.5).add(0.5));

        const lowerZone = smoothstep(float(-0.14), float(0.10), alongDown);
        const maxEdge = max(abs(rel.x), abs(rel.y));
        const borderFade = float(1.0).sub(smoothstep(float(0.34), float(0.47), maxEdge));
        const dripPull = dripProg
          .mul(vertMask)
          .mul(rivulet)
          .mul(lenMod)
          .mul(lowerZone)
          .mul(borderFade)
          .mul(float(0.165));

        If(dripPull.greaterThan(0.004), () => {
          const dripLocalUv = clamp(
            baseUv.sub(downDir.mul(dripPull)),
            vec2(0.02, 0.02),
            vec2(0.98, 0.98),
          );
          const dripAtlasUv = toAtlasUv(dripLocalUv, metaAttr.y);
          const dripAlpha = sampleGrad(alphaTexNode, dripAtlasUv, dAtlasUvDx, dAtlasUvDy).a;
          outAlpha.assign(max(baseAlpha, dripAlpha));
          const dripMask = smoothstep(float(0.04), float(0.24), dripAlpha.sub(baseAlpha));
          outIsDrip.assign(dripMask);
          outNormUv.assign(mix(baseAtlasUv, dripAtlasUv, dripMask));
        });
      });

      return vec4(outAlpha, outIsDrip, outNormUv.x, outNormUv.y);
    });

    const decalState = evalDripAndAlpha();
    const finalAlpha = decalState.x;
    const isDrip = decalState.y;
    const sampleNormUv = vec2(decalState.z, decalState.w);

    // Single meniscus normal fetch in ESPORTS/ULTRA; 0 fetches in 360Hz RAW!
    const evalDecalNormal = Fn(() => {
      const outNorm = vec3(0.5, 0.5, 1.0).toVar('dp3DecalNorm');
      If(uDecalQuality.greaterThan(0.1), () => {
        outNorm.assign(sampleGrad(normalTexNode, sampleNormUv, dAtlasUvDx, dAtlasUvDy).xyz);
      });
      return outNorm;
    });
    const blendedAtlasNorm = evalDecalNormal();

    // Lump 7 baked lightmap sample shared across albedo + radiosity bounce (exact worldMaterials.ts floor 0.46)
    const lmSample = lightMapTexNode.sample(lmUv);
    const lmValid = uHasLightMap.mul(lmSample.a);
    const lmStrength = clamp(uLightMapIntensity, float(0.0), float(1.5));
    const lmShade = mix(
      vec3(1.0, 1.0, 1.0),
      vec3(0.46, 0.46, 0.46).add(lmSample.rgb.mul(0.68)),
      clamp(lmValid.mul(lmStrength), float(0.0), float(1.0)),
    );

    const mat = new THREE.MeshPhysicalNodeMaterial({
      transparent: true,
      depthWrite: false,
      alphaTest: 0.02,
      metalness: 0.03,
      clearcoat: 1.0,
      clearcoatRoughness: 0.08,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
      side: THREE.FrontSide,
    });

    // Suppress Three.js built-in additive IrradianceNode so Lump 7 TSL shading never double-lights
    (mat as unknown as { setupLightMap: () => null }).setupLightMap = () => null;

    const radialDist = length(rel).mul(2.0);
    // Fresh wet paint has rich saturated pigment + luminous crown rim; cured paint desaturates & lightens slightly chalky
    const wetShade = mix(float(0.86), float(1.14), smoothstep(float(0.12), float(0.80), radialDist));
    const dryShade = mix(float(0.95), float(1.04), smoothstep(float(0.16), float(0.84), radialDist));
    const bodyShade = mix(wetShade, dryShade, dry);

    const paintLuma = dot(colSeedAttr.xyz, vec3(0.2126, 0.7152, 0.0722));
    const dryDesat = mix(colSeedAttr.xyz, vec3(paintLuma, paintLuma, paintLuma), dry.mul(0.18));
    const curedPigment = mix(dryDesat, vec3(1.0, 1.0, 1.0), dry.mul(0.055));

    // Subtle capillary darkening halo around outer edge alpha band (0.20..0.72), gated by quality
    const capBand = smoothstep(float(0.18), float(0.40), finalAlpha).mul(
      float(1.0).sub(smoothstep(float(0.50), float(0.82), finalAlpha)),
    );
    const capillaryDarken = mix(
      float(1.0),
      float(0.76),
      capBand.mul(mix(float(1.0), float(0.72), dry)).mul(uDecalQuality),
    );
    const dripShade = mix(float(1.0), float(0.92), isDrip.mul(wet));

    mat.colorNode = curedPigment.mul(bodyShade).mul(capillaryDarken).mul(dripShade).mul(lmShade);

    const wetRough = mix(float(0.10), float(0.14), colSeedAttr.w);
    const dryRough = mix(float(0.78), float(0.84), colSeedAttr.w);
    mat.roughnessNode = clamp(
      mix(wetRough, dryRough, dry).sub(isDrip.mul(0.04).mul(wet)),
      float(0.08),
      float(0.86),
    );

    mat.clearcoatNode = clamp(
      mix(metaAttr.w, float(0.05), dry)
        .add(isDrip.mul(0.06).mul(wet))
        .mul(uDecalQuality),
      float(0.0),
      float(1.0),
    );
    mat.clearcoatRoughnessNode = mix(float(0.08), float(0.58), dry);

    const normalScaleScalar = mix(float(1.16), float(0.68), dry)
      .add(isDrip.mul(0.16).mul(wet))
      .mul(uDecalQuality);
    mat.normalNode = tslNormalMap(blendedAtlasNorm, vec2(normalScaleScalar, normalScaleScalar));

    mat.opacityNode = finalAlpha.mul(surfacePaintOpacity(age));

    // Subtle Lump 7 radiosity bounce matching worldMaterials.ts so decals never look flat under torches
    mat.emissiveNode = curedPigment.mul(lmSample.rgb).mul(0.16).mul(lmValid).mul(lmStrength);

    this.material = mat;
    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.name = 'clipped_paint_decals';
    this.mesh.frustumCulled = false;
    this.mesh.receiveShadow = true;
    this.mesh.visible = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.updateMatrix();
    this.mesh.userData.dp3NoDynamicShadow = true;
    this.mesh.userData.dp3NoReflectiveOverride = true;
    this.mesh.userData.dp3NoReflection = true;
  }

  /** Number of active clipped vertices currently rendered in the ring buffer. */
  get vertexCount(): number {
    return this.activeVertexCount;
  }

  /** Number of active clipped triangles currently rendered in the ring buffer. */
  get triangleCount(): number {
    return (this.activeVertexCount / 3) | 0;
  }

  /** Returns the shared curing clock uniform (`uTime`) driving wet-to-matte transitions with 0 CPU re-uploads. */
  getTimeUniform(): ReturnType<typeof uniform<number>> {
    return this.uTime;
  }

  /** Returns the current curing clock value in seconds. */
  getTime(): number {
    return this.uTime.value;
  }

  /** Returns the total geometry vertex attribute count (strictly `7 <= 7`, under WebGPU's 8-buffer limit!). */
  getVertexAttributeCount(): number {
    return Object.keys(this.geometry.attributes).length;
  }

  /** Returns the active BSP face grid, or `null` before `setMap` is called. */
  getFaceGrid(): BspFaceGrid | null {
    return this.grid;
  }

  /**
   * Indexes a newly loaded BSP map and wires its Lump 7 lightmap atlas with ZERO shader recompiles.
   * Automatically clears previous map decals.
   */
  setMap(map: BspMapData | null, lightmapLookup?: LightmapAtlasLookup | null): void {
    this.clear();
    if (!map) {
      this.grid = null;
      this.setLightmap(null, 0);
      return;
    }
    this.grid = buildBspFaceGrid(map, lightmapLookup);
    if (lightmapLookup?.texture) {
      this.setLightmap(lightmapLookup.texture, 1.0);
    } else {
      this.setLightmap(null, 0.0);
    }
  }

  /**
   * Swaps the active Lump 7 lightmap atlas texture on the TSL decal material with 0 shader recompiles.
   */
  setLightmap(tex: THREE.Texture | null, intensity = 1.0): void {
    if (tex) {
      tex.channel = 1;
      this.lightMapTexNode.value = tex;
      this.uHasLightMap.value = 1.0;
      this.uLightMapIntensity.value = intensity;
    } else {
      this.lightMapTexNode.value = this.placeholderLightMap;
      this.uHasLightMap.value = 0.0;
      this.uLightMapIntensity.value = 0.0;
    }
  }

  /** Live shader quality preset switch (`0` shader recompiles): `raw=0`, `esports=0.75`, `ultra=1.0`. */
  setQualityPreset(preset: DecalQualityPreset): void {
    this.qualityPreset = preset;
    this.uDecalQuality.value = preset === 'raw' ? 0.0 : preset === 'ultra' ? 1.0 : 0.75;
  }

  /** Returns the active quality preset on this decal layer. */
  getQualityPreset(): DecalQualityPreset {
    return this.qualityPreset;
  }

  /** Clears all active clipped splatters instantaneously (O(1)). */
  clear(): void {
    this.vertexCursor = 0;
    this.activeVertexCount = 0;
    this.resetDirtyWindow();
    this.geometry.setDrawRange(0, 0);
    this.mesh.visible = false;
    this.posAttr.clearUpdateRanges();
    this.normAttr.clearUpdateRanges();
    this.uvAttr.clearUpdateRanges();
    this.uv1Attr.clearUpdateRanges();
    this.colorAttr.clearUpdateRanges();
    this.metaAttr.clearUpdateRanges();
    this.dirAttr.clearUpdateRanges();
  }

  /** Advances live wet-to-dry & gravity micro-drip shader clock and starts a fresh upload coalescing window. */
  update(dtSec: number): void {
    const safeDt = Number.isFinite(dtSec) ? dtSec : 0;
    const dt = safeDt > 0.05 ? 0.05 : safeDt < 0 ? 0 : safeDt;
    this.setTime(this.simTime + dt);
  }

  /** Synchronizes internal clock directly with an external VFX clock and resets the per-frame coalescing window. */
  setTime(simTimeSec: number): void {
    const safeTime = Number.isFinite(simTimeSec) ? Math.max(0, simTimeSec) : this.simTime;
    this.simTime = safeTime;
    this.uTime.value = safeTime;
    this.resetDirtyWindow();
    const cutoff = safeTime - SURFACE_PAINT_LIFETIME_SEC;
    let first = this.geometry.drawRange.start;
    while (this.activeVertexCount > 0 && this.metaBuf[first * 4] <= cutoff) {
      this.activeVertexCount -= 3;
      first = (first + 3) % this.maxVertices;
    }
    if (this.activeVertexCount !== this.geometry.drawRange.count) {
      this.geometry.setDrawRange(first, this.activeVertexCount);
      this.mesh.visible = this.activeVertexCount > 0;
    }
  }

  private resetDirtyWindow(): void {
    this.dirtyMinA = -1;
    this.dirtyMaxA = -1;
    this.dirtyMinB = -1;
    this.dirtyMaxB = -1;
  }

  private recordDirtyVertices(startVert: number, vertCount: number, isWrapSegment: boolean): void {
    if (vertCount <= 0) return;
    const endVert = Math.min(this.maxVertices, startVert + vertCount);
    if (endVert <= startVert) return;

    if (!isWrapSegment && this.dirtyMinB < 0) {
      if (this.dirtyMinA < 0) {
        this.dirtyMinA = startVert;
        this.dirtyMaxA = endVert;
      } else {
        if (startVert < this.dirtyMinA) this.dirtyMinA = startVert;
        if (endVert > this.dirtyMaxA) this.dirtyMaxA = endVert;
      }
    } else {
      if (this.dirtyMinB < 0) {
        this.dirtyMinB = startVert;
        this.dirtyMaxB = endVert;
      } else {
        if (startVert < this.dirtyMinB) this.dirtyMinB = startVert;
        if (endVert > this.dirtyMaxB) this.dirtyMaxB = endVert;
      }
      // Collapse into a single full-ring range if wrapped segment overtakes primary segment
      if (this.dirtyMinA >= 0 && this.dirtyMaxB >= this.dirtyMinA) {
        this.dirtyMinA = 0;
        this.dirtyMaxA = this.maxVertices;
        this.dirtyMinB = -1;
        this.dirtyMaxB = -1;
      }
    }
  }

  private syncAttrCoalesced(attr: THREE.BufferAttribute, itemSize: number): void {
    attr.clearUpdateRanges();
    if (this.dirtyMinA >= 0 && this.dirtyMaxA > this.dirtyMinA) {
      attr.addUpdateRange(this.dirtyMinA * itemSize, (this.dirtyMaxA - this.dirtyMinA) * itemSize);
    }
    if (this.dirtyMinB >= 0 && this.dirtyMaxB > this.dirtyMinB) {
      attr.addUpdateRange(this.dirtyMinB * itemSize, (this.dirtyMaxB - this.dirtyMinB) * itemSize);
    }
    attr.needsUpdate = true;
  }

  private syncAllDirtyAttributes(): void {
    if (this.dirtyMinA < 0 && this.dirtyMinB < 0) return;
    this.syncAttrCoalesced(this.posAttr, 3);
    this.syncAttrCoalesced(this.normAttr, 3);
    this.syncAttrCoalesced(this.uvAttr, 2);
    this.syncAttrCoalesced(this.uv1Attr, 2);
    this.syncAttrCoalesced(this.colorAttr, 4);
    this.syncAttrCoalesced(this.metaAttr, 4);
    this.syncAttrCoalesced(this.dirAttr, 4);
  }

  /**
   * Projects & clips a paintball splatter onto all overlapping BSP faces in the uniform grid,
   * appending triangles directly into the preallocated single-draw-call ring buffer (ZERO GC!).
   */
  addSplat(input: AddClippedSplatInput): AddClippedSplatResult {
    const grid = this.grid;
    if (!grid || grid.faces.length === 0) {
      return { triangleCount: 0, wrappedFaceCount: 0, obliqueFactor: 0 };
    }

    const seq = this.splatSeq++;
    const sid = input.splatId ?? seq;
    const hash = ((sid * 2654435761) ^ (seq * 1597334677)) >>> 0;
    const seed = (hash & 0xffff) / 65535;
    const dripSeed = ((hash >>> 8) & 0xffff) / 65535;
    const spinAngleRad = (sid * 1.6180339887) % (Math.PI * 2);

    const frame = computeDecalFrame(
      input.originThree,
      input.normalThree,
      input.radius,
      input.impactVelThree,
      spinAngleRad,
    );

    const variantIdx = frame.preferObliqueVariant ? 1 : (hash >>> 16) & 3;
    const cureDurationSec = SURFACE_PAINT_LIFETIME_SEC;
    const initialClearcoat = 0.87 + seed * 0.08;
    const normalOffset = DEFAULT_DECAL_NORMAL_OFFSET + (seq & 31) * DECAL_STAGGER_STEP;

    const hex = typeof input.color === 'number' ? input.color : (TEAM_RGB_HEX[input.color] ?? 0x3ea6ff);
    this.tmpColor.setHex(hex);
    const cr = this.tmpColor.r;
    const cg = this.tmpColor.g;
    const cb = this.tmpColor.b;
    const birthTime =
      typeof input.spawnTimeSec === 'number' && Number.isFinite(input.spawnTimeSec)
        ? Math.max(0, input.spawnTimeSec)
        : this.uTime.value;

    const [ox, oy, oz] = frame.origin;

    const posBuf = this.posBuf;
    const normBuf = this.normBuf;
    const uvBuf = this.uvBuf;
    const uv1Buf = this.uv1Buf;
    const colorBuf = this.colorBuf;
    const metaBuf = this.metaBuf;
    const dirBuf = this.dirBuf;
    const maxVerts = this.maxVertices;

    // If WebGPU already flushed previous frame's update ranges, start a fresh coalesced window
    if (this.posAttr.updateRanges.length === 0) {
      this.resetDirtyWindow();
    }

    let emittedTris = 0;
    const firstDirtyVert = this.vertexCursor;
    let wrappedInThisSplat = false;
    let preWrapEndVert = firstDirtyVert;
    let wrappedDirtyCount = 0;

    const pushVertex = (
      px: number,
      py: number,
      pz: number,
      fnx: number,
      fny: number,
      fnz: number,
      u: number,
      v: number,
      lmU: number,
      lmV: number,
      downUvX: number,
      downUvY: number,
      verticality: number,
    ) => {
      const vi = this.vertexCursor++;
      const p3 = vi * 3;
      const p2 = vi * 2;
      const p4 = vi * 4;

      posBuf[p3] = px;
      posBuf[p3 + 1] = py;
      posBuf[p3 + 2] = pz;

      normBuf[p3] = fnx;
      normBuf[p3 + 1] = fny;
      normBuf[p3 + 2] = fnz;

      uvBuf[p2] = u;
      uvBuf[p2 + 1] = v;

      uv1Buf[p2] = lmU;
      uv1Buf[p2 + 1] = lmV;

      colorBuf[p4] = cr;
      colorBuf[p4 + 1] = cg;
      colorBuf[p4 + 2] = cb;
      colorBuf[p4 + 3] = seed;

      metaBuf[p4] = birthTime;
      metaBuf[p4 + 1] = variantIdx;
      metaBuf[p4 + 2] = cureDurationSec;
      metaBuf[p4 + 3] = initialClearcoat;

      dirBuf[p4] = downUvX;
      dirBuf[p4 + 1] = downUvY;
      dirBuf[p4 + 2] = verticality;
      dirBuf[p4 + 3] = dripSeed;
    };

    const wrappedFaceCount = clipDecalFacesInternal(
      grid,
      frame,
      this.scratch,
      (
        face,
        poly,
        vertCount,
        uAx,
        uAy,
        uAz,
        vAx,
        vAy,
        vAz,
        invSpanU,
        invSpanV,
        downUvX,
        downUvY,
        verticality,
      ) => {
        const fnx = face.nx;
        const fny = face.ny;
        const fnz = face.nz;
        const offX = fnx * normalOffset;
        const offY = fny * normalOffset;
        const offZ = fnz * normalOffset;

        const x0 = poly[0];
        const y0 = poly[1];
        const z0 = poly[2];
        const lmU0 = poly[3];
        const lmV0 = poly[4];
        const u0 = 0.5 + ((x0 - ox) * uAx + (y0 - oy) * uAy + (z0 - oz) * uAz) * invSpanU;
        const v0 = 0.5 + ((x0 - ox) * vAx + (y0 - oy) * vAy + (z0 - oz) * vAz) * invSpanV;

        for (let i = 1; i < vertCount - 1; i++) {
          const a5 = i * 5;
          const b5 = (i + 1) * 5;
          const x1 = poly[a5];
          const y1 = poly[a5 + 1];
          const z1 = poly[a5 + 2];
          const x2 = poly[b5];
          const y2 = poly[b5 + 1];
          const z2 = poly[b5 + 2];

          const e1x = x1 - x0;
          const e1y = y1 - y0;
          const e1z = z1 - z0;
          const e2x = x2 - x0;
          const e2y = y2 - y0;
          const e2z = z2 - z0;
          const cx = e1y * e2z - e1z * e2y;
          const cy = e1z * e2x - e1x * e2z;
          const cz = e1x * e2y - e1y * e2x;
          if (cx * cx + cy * cy + cz * cz < 1e-10) continue;

          // Wrap ring cleanly on triangle boundary (collapse tail to degenerate 0-area tris)
          if (this.vertexCursor + 3 > maxVerts) {
            const tailRem = maxVerts - this.vertexCursor;
            if (tailRem > 0) {
              posBuf.fill(0, this.vertexCursor * 3, maxVerts * 3);
            }
            if (!wrappedInThisSplat) {
              preWrapEndVert = maxVerts;
              wrappedInThisSplat = true;
            }
            this.vertexCursor = 0;
            wrappedDirtyCount = 0;
          }

          const u1 = 0.5 + ((x1 - ox) * uAx + (y1 - oy) * uAy + (z1 - oz) * uAz) * invSpanU;
          const v1 = 0.5 + ((x1 - ox) * vAx + (y1 - oy) * vAy + (z1 - oz) * vAz) * invSpanV;
          const u2 = 0.5 + ((x2 - ox) * uAx + (y2 - oy) * uAy + (z2 - oz) * uAz) * invSpanU;
          const v2 = 0.5 + ((x2 - ox) * vAx + (y2 - oy) * vAy + (z2 - oz) * vAz) * invSpanV;

          pushVertex(
            x0 + offX, y0 + offY, z0 + offZ,
            fnx, fny, fnz,
            u0, v0, lmU0, lmV0,
            downUvX, downUvY, verticality,
          );
          pushVertex(
            x1 + offX, y1 + offY, z1 + offZ,
            fnx, fny, fnz,
            u1, v1, poly[a5 + 3], poly[a5 + 4],
            downUvX, downUvY, verticality,
          );
          pushVertex(
            x2 + offX, y2 + offY, z2 + offZ,
            fnx, fny, fnz,
            u2, v2, poly[b5 + 3], poly[b5 + 4],
            downUvX, downUvY, verticality,
          );

          emittedTris++;
          if (wrappedInThisSplat) {
            wrappedDirtyCount += 3;
          }
        }
      },
    );

    if (emittedTris > 0) {
      if (wrappedInThisSplat) {
        if (preWrapEndVert > firstDirtyVert) {
          this.recordDirtyVertices(firstDirtyVert, preWrapEndVert - firstDirtyVert, false);
        }
        if (wrappedDirtyCount > 0) {
          this.recordDirtyVertices(0, wrappedDirtyCount, true);
        }
      } else {
        this.recordDirtyVertices(firstDirtyVert, this.vertexCursor - firstDirtyVert, false);
      }
      this.syncAllDirtyAttributes();
      this.activeVertexCount = Math.min(maxVerts, this.activeVertexCount + emittedTris * 3);
      const first = (this.vertexCursor + maxVerts - this.activeVertexCount) % maxVerts;
      this.geometry.setDrawRange(first, this.activeVertexCount);
      this.mesh.visible = true;
    }

    return {
      triangleCount: emittedTris,
      wrappedFaceCount,
      obliqueFactor: frame.obliqueFactor,
    };
  }

  /** Releases GPU buffers and internally-owned fallback textures. */
  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
    this.placeholderLightMap.dispose();
    if (this.ownsFallbackAtlases) {
      this.alphaAtlas.dispose();
      this.normalAtlas.dispose();
    }
  }
}
