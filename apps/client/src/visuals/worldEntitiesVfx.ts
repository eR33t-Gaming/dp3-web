import * as THREE from 'three/webgpu';
import {
  Fn,
  attribute,
  clamp,
  cross,
  dot,
  float,
  max,
  mix,
  normalLocal,
  normalize,
  positionLocal,
  positionViewDirection,
  pow,
  uniform,
  vec3,
  vec4,
} from 'three/tsl';
import {
  type BreakableMaterial,
  type BspBreakableEntity,
  type BspDoorEntity,
  type BspEntity,
  type BspMapData,
  type BspSubModel,
  type Vec3,
} from '@dp3/bsp';
import type {
  BreakableShatterEvent,
  BreakableSnapshot,
  DoorSnapshot,
} from '@dp3/sim';
import { Q2_TO_M, type BuiltBspScene } from '../render/bspMesh.js';
import { decodeTga } from '../render/textures.js';

// ============================================================================
// Wave 2 Team 3 — World Brush Entities & Static Map Props VFX (WebGPU / TSL)
//
// 1. Smooth 180Hz sliding `func_door` submodel interpolation (0 allocs/frame!)
// 2. Shattering `func_breakable` / `func_explosive` glass, wood/crate, metal,
//    and stone bursts via ZERO-UBO `InstancedBufferGeometry` +
//    `InstancedBufferAttribute` (**strictly 0 draw calls & 0.00ms idle**!)
// 3. `func_model` static `.md2` / `.md3` map props (`midnight2` cave ferns,
//    trees, barrels, fixtures) with automatic Q2 `.pcx` -> `.png`/`.jpg`/`.tga`
//    skin resolution and 0-error standalone fallback!
//
// Hard three@0.175.0 WebGPU/TSL invariants:
// - Strictly `'three/webgpu'` + `'three/tsl'`
// - ZERO `InstancedMesh`
// - ZERO top-level `If(...)` (100% branchless `Fn(() => ...)()`, built-ins hoisted!)
// ============================================================================

export type WorldEntitiesPreset = 'esports' | 'ultra' | 'raw';

export type BreakableMaterialKind = 'glass' | 'wood' | 'metal' | 'stone';
export type { BreakableMaterial, BreakableShatterEvent, BreakableSnapshot, DoorSnapshot };

export interface DoorSnapshotInput {
  id?: string | number;
  modelIndex: number;
  /** Authoritative Q2 Z-up displacement offset `[dx, dy, dz]` from closed rest position. */
  originOffset?: Vec3;
  /** Optional alias for `originOffset`. */
  offset?: Vec3;
  /** Optional Q2 world bounds from `DoorSnapshot`. */
  mins?: Vec3;
  maxs?: Vec3;
  /** Normalized `[0..1]` open fraction (used as fallback when `originOffset` is omitted). */
  openFraction?: number;
  /** Optional door state label (`'closed' | 'opening' | 'open' | 'closing'`). */
  state?: string;
}

export interface BreakableSnapshotInput {
  id?: string | number;
  modelIndex: number;
  /** Optional Q2 world bounds from `BreakableSnapshot`. */
  mins?: Vec3;
  maxs?: Vec3;
  /** True when shattered/destroyed. */
  broken?: boolean;
  /** Optional inverse boolean (`false` when shattered). */
  intact?: boolean;
  /** Optional remaining hit points (`<= 0` triggers shatter). */
  hp?: number;
  /** Optional alias for `hp` (matches `@dp3/sim` `BreakableSnapshot.health`). */
  health?: number;
  /** Optional max health from `BreakableSnapshot`. */
  maxHealth?: number;
  /** Optional explicit impact/center position in Q2 Z-up units. */
  origin?: Vec3;
  /** Optional material kind hint (matches `@dp3/bsp` `BreakableMaterial`). */
  material?: BreakableMaterial | BreakableMaterialKind | string;
  /** Optional alias for `material`. */
  materialKind?: BreakableMaterial | BreakableMaterialKind | string;
}

export interface FuncModelSpec {
  index: number;
  /** Normalized forward-slash relative path under `/assets/pball/` (e.g. `'models/plants/bigleaf2.md2'`). */
  modelPath: string;
  /** Optional explicit skin override from `BspFuncModelEntity.skin` / entity properties. */
  skinPath?: string;
  /** World origin in Quake 2 Z-up units. */
  originQ2: Vec3;
  /** Quake 2 Euler angles `[pitchDeg, yawDeg, rollDeg]`. */
  anglesDeg: Vec3;
  /** Uniform prop scale factor (default `1.0`). */
  scale: number;
}

export interface WorldEntitiesStats {
  preset: WorldEntitiesPreset;
  doorCount: number;
  breakableCount: number;
  brokenCount: number;
  propCount: number;
  loadedPropCount: number;
  activeShards: number;
  maxShards: number;
  shardsVisible: boolean;
  shardDrawCalls: number;
}

export interface WorldEntitiesVfxOptions {
  preset?: WorldEntitiesPreset;
  maxShards?: number;
  assetBaseUrl?: string;
}

export const DEFAULT_MAX_SHARDS = 192;
const DEG_TO_RAD = Math.PI / 180;
const GRAVITY_MPS2 = 14.8;
const MD2_MAGIC = 0x32504449; // 'IDP2' little-endian
const MD2_VERSION = 8;
const MD3_MAGIC = 0x33504449; // 'IDP3' little-endian
const MD3_VERSION = 15;
const MD3_XYZ_SCALE = 1 / 64;

function getPropCI(props: Record<string, string> | undefined, key: string): string | undefined {
  if (!props) return undefined;
  if (key in props) return props[key];
  const lower = key.toLowerCase();
  for (const k in props) {
    if (k.toLowerCase() === lower) return props[k];
  }
  return undefined;
}

function parseVec3String(raw: string | undefined): Vec3 | null {
  if (!raw) return null;
  const parts = raw.trim().split(/\s+/);
  if (parts.length < 3) return null;
  const x = Number.parseFloat(parts[0]);
  const y = Number.parseFloat(parts[1]);
  const z = Number.parseFloat(parts[2]);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  return [x, y, z];
}

function deterministicRand(seed: number): number {
  const s = Math.sin(seed * 127.1 + 311.7) * 43758.5453123;
  return s - Math.floor(s);
}

/**
 * Normalizes a Quake 2 / DP2 `func_model` path (converting Windows backslashes and stripping
 * leading slashes / traversal segments) so it safely maps onto `/assets/pball/<relPath>`.
 */
export function normalizePropAssetPath(rawPath: string | undefined): string | null {
  if (!rawPath) return null;
  const cleaned = rawPath
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^\/+/, '')
    .replace(/^pball\//i, '');
  if (!cleaned || cleaned.includes('..')) return null;
  return cleaned;
}

/**
 * Normalizes a `@dp3/bsp` `BreakableMaterial` (`'glass' | 'crate' | 'wood' | 'metal' | 'stone' | 'default'`)
 * onto one of the four shard physics/shading archetypes (`'glass' | 'wood' | 'metal' | 'stone'`).
 */
export function normalizeBreakableMaterialKind(
  material?: BreakableMaterial | BreakableMaterialKind | string | null,
): BreakableMaterialKind | null {
  if (!material) return null;
  const lower = String(material).trim().toLowerCase();
  if (lower === 'glass') return 'glass';
  if (lower === 'wood' || lower === 'crate') return 'wood';
  if (lower === 'metal') return 'metal';
  if (lower === 'stone') return 'stone';
  return null;
}

/**
 * Pure helper extracting all `func_model` static prop placements from a parsed BSP map
 * (preferring Team 1's pre-parsed `map.funcModels` when populated and falling back cleanly
 * to `map.entities` — e.g. `midnight2`'s 14 `models/plants/bigleaf2.md2` ferns!).
 */
export function extractFuncModelSpecs(map: BspMapData | null | undefined): FuncModelSpec[] {
  const out: FuncModelSpec[] = [];
  if (!map) return out;

  if (Array.isArray(map.funcModels) && map.funcModels.length > 0) {
    for (let i = 0; i < map.funcModels.length; i++) {
      const fm = map.funcModels[i];
      const modelPath = normalizePropAssetPath(fm?.model);
      if (!modelPath) continue;
      const skinPath = normalizePropAssetPath(fm.skin) ?? undefined;
      const scaleRaw = fm.scale ?? 1.0;
      const scale =
        Number.isFinite(scaleRaw) && scaleRaw > 0.05 && scaleRaw <= 16 ? scaleRaw : 1.0;
      out.push({
        index: out.length,
        modelPath,
        skinPath,
        originQ2: [fm.origin[0], fm.origin[1], fm.origin[2]],
        anglesDeg: [fm.angles[0], fm.angles[1], fm.angles[2]],
        scale,
      });
    }
    if (out.length > 0) return out;
  }

  if (!Array.isArray(map.entities)) return out;

  for (let i = 0; i < map.entities.length; i++) {
    const ent = map.entities[i];
    if (!ent || !ent.classname) continue;
    if (ent.classname.toLowerCase() !== 'func_model') continue;

    const modelPath = normalizePropAssetPath(getPropCI(ent.properties, 'model'));
    if (!modelPath) continue;
    const skinPath = normalizePropAssetPath(getPropCI(ent.properties, 'skin')) ?? undefined;

    const originQ2: Vec3 =
      ent.origin ??
      parseVec3String(getPropCI(ent.properties, 'origin')) ??
      [0, 0, 0];

    const parsedAngles = parseVec3String(getPropCI(ent.properties, 'angles'));
    let anglesDeg: Vec3;
    if (parsedAngles) {
      anglesDeg = parsedAngles;
    } else {
      const yawRaw =
        ent.angle ??
        Number.parseFloat(getPropCI(ent.properties, 'angle') ?? '0');
      anglesDeg = [0, Number.isFinite(yawRaw) ? yawRaw : 0, 0];
    }

    const scaleRaw = Number.parseFloat(getPropCI(ent.properties, 'scale') ?? '1');
    const scale =
      Number.isFinite(scaleRaw) && scaleRaw > 0.05 && scaleRaw <= 16 ? scaleRaw : 1.0;

    out.push({
      index: out.length,
      modelPath,
      skinPath,
      originQ2,
      anglesDeg,
      scale,
    });
  }

  return out;
}

/**
 * Infers shatter shard physics & shading material (`glass`, `wood`, `metal`, `stone`)
 * from `func_breakable`/`func_explosive` entity properties or bound texture names.
 */
export function inferBreakableMaterialKind(
  ent?: BspEntity | null,
  textureHint?: string | null,
): BreakableMaterialKind {
  const explicit = `${getPropCI(ent?.properties, 'material') ?? ''} ${getPropCI(ent?.properties, 'type') ?? ''} ${textureHint ?? ''}`.toLowerCase();
  if (/(glass|window|pane|ice|crystal|mirror)/i.test(explicit)) return 'glass';
  if (/(wood|crate|box|plank|barrel|log|board|timber|pallet)/i.test(explicit)) return 'wood';
  if (/(metal|steel|iron|grate|vent|pipe|plate|tin|mesh)/i.test(explicit)) return 'metal';
  if (/(stone|rock|brick|concrete|cement|marble|tile|wall)/i.test(explicit)) return 'stone';
  return 'glass';
}

/**
 * Computes a Quake 2 `func_door` linear slide displacement in Q2 Z-up units from entity
 * `angle` (`-1` up, `-2` down, or yaw degrees), `lip` (default `8`), and `openFraction [0..1]`.
 */
export function computeDoorSlideOffsetQ2(
  ent: BspEntity | undefined,
  sub: BspSubModel | undefined,
  openFraction: number,
  out: Vec3 = [0, 0, 0],
): Vec3 {
  const frac = Math.max(0, Math.min(1, Number.isFinite(openFraction) ? openFraction : 0));
  if (frac <= 1e-5 || !sub) {
    out[0] = 0;
    out[1] = 0;
    out[2] = 0;
    return out;
  }

  const rawAngle =
    ent?.angle ?? Number.parseFloat(getPropCI(ent?.properties, 'angle') ?? '0');
  const angle = Number.isFinite(rawAngle) ? rawAngle : 0;
  const rawLip = Number.parseFloat(getPropCI(ent?.properties, 'lip') ?? '8');
  const lip = Number.isFinite(rawLip) ? rawLip : 8;

  let dx = 0;
  let dy = 0;
  let dz = 0;
  if (angle === -1) {
    dz = 1;
  } else if (angle === -2) {
    dz = -1;
  } else {
    const rad = angle * DEG_TO_RAD;
    dx = Math.cos(rad);
    dy = Math.sin(rad);
  }

  const sx = Math.abs(sub.maxs[0] - sub.mins[0]);
  const sy = Math.abs(sub.maxs[1] - sub.mins[1]);
  const sz = Math.abs(sub.maxs[2] - sub.mins[2]);
  const travel = Math.max(4, Math.abs(dx) * sx + Math.abs(dy) * sy + Math.abs(dz) * sz - lip);

  out[0] = dx * travel * frac;
  out[1] = dy * travel * frac;
  out[2] = dz * travel * frac;
  return out;
}

/**
 * Converts Quake 2 entity Euler angles `[pitchDeg, yawDeg, rollDeg]` (Z-up) into a
 * Three.js Y-up `Quaternion` cleanly matching both horizontal `angle` and upside-down
 * `angles = "0 180 180"` prop placements!
 */
export function q2EntityAnglesToThreeQuaternion(
  anglesDeg: Vec3,
  out: THREE.Quaternion = new THREE.Quaternion(),
): THREE.Quaternion {
  const pitchRad = anglesDeg[0] * DEG_TO_RAD;
  const yawRad = anglesDeg[1] * DEG_TO_RAD;
  const rollRad = anglesDeg[2] * DEG_TO_RAD;

  // Quake 2 `AngleVectors` basis in Q2 Z-up space:
  const sp = Math.sin(pitchRad);
  const cp = Math.cos(pitchRad);
  const sy = Math.sin(yawRad);
  const cy = Math.cos(yawRad);
  const sr = Math.sin(rollRad);
  const cr = Math.cos(rollRad);

  // Q2 forward (+X local), left (+Y local = -right), up (+Z local)
  const fx = cp * cy;
  const fy = cp * sy;
  const fz = -sp;

  const rx = -sr * sp * cy + cr * sy;
  const ry = -sr * sp * sy - cr * cy;
  const rz = -sr * cp;

  const ux = cr * sp * cy + sr * sy;
  const uy = cr * sp * sy - sr * cy;
  const uz = cr * cp;

  // Map Q2 (x, y, z) -> Three.js (x, z, -y) for each local model axis:
  // Local +X -> Q2 +X (forward), Local +Y -> Q2 +Z (up), Local +Z -> Q2 -Y (right)
  const m = _tmpPropMat4.makeBasis(
    _tmpAxisX.set(fx, fz, -fy).normalize(),
    _tmpAxisY.set(ux, uz, -uy).normalize(),
    _tmpAxisZ.set(rx, rz, -ry).normalize(),
  );
  return out.setFromRotationMatrix(m);
}

const _tmpPropMat4 = new THREE.Matrix4();
const _tmpAxisX = new THREE.Vector3();
const _tmpAxisY = new THREE.Vector3();
const _tmpAxisZ = new THREE.Vector3();

// ============================================================================
// CLEAN-ROOM STATIC PROP PARSERS (IDP2 MD2 & IDP3 MD3) FOR `func_model`
// ============================================================================

export interface ParsedPropGeometry {
  geometry: THREE.BufferGeometry;
  skinPaths: string[];
  format: 'md2' | 'md3';
  triangleCount: number;
}

function readAsciiString(bytes: Uint8Array, offset: number, maxLen: number): string {
  let end = offset;
  const limit = Math.min(bytes.byteLength, offset + maxLen);
  while (end < limit && bytes[end] !== 0) end++;
  let s = '';
  for (let i = offset; i < end; i++) s += String.fromCharCode(bytes[i]);
  return s;
}

/**
 * Clean-room Quake 2 MD2 (`IDP2` v8) frame-0 parser for `func_model` map props
 * (e.g. `midnight2`'s `models/plants/bigleaf2.md2`, converted cleanly into Three.js Y-up meters).
 */
export function parsePropMd2(bytes: Uint8Array): ParsedPropGeometry | null {
  if (bytes.byteLength < 68) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== MD2_MAGIC || view.getInt32(4, true) !== MD2_VERSION) {
    return null;
  }

  const skinWidth = Math.max(1, view.getInt32(8, true));
  const skinHeight = Math.max(1, view.getInt32(12, true));
  const numSkins = Math.max(0, view.getInt32(20, true));
  const numVerts = Math.max(0, view.getInt32(24, true));
  const numSt = Math.max(0, view.getInt32(28, true));
  const numTris = Math.max(0, view.getInt32(32, true));
  const numFrames = Math.max(0, view.getInt32(40, true));
  const offSkins = view.getInt32(44, true);
  const offSt = view.getInt32(48, true);
  const offTris = view.getInt32(52, true);
  const offFrames = view.getInt32(56, true);

  if (numVerts < 3 || numTris < 1 || numFrames < 1) return null;
  if (offFrames + 40 + numVerts * 4 > bytes.byteLength) return null;
  if (offTris + numTris * 12 > bytes.byteLength) return null;
  if (offSt + numSt * 4 > bytes.byteLength) return null;

  const skinPaths: string[] = [];
  for (let i = 0; i < numSkins; i++) {
    const so = offSkins + i * 64;
    if (so + 64 <= bytes.byteLength) {
      const sp = normalizePropAssetPath(readAsciiString(bytes, so, 64));
      if (sp) skinPaths.push(sp);
    }
  }

  // Decode frame 0 quantized vertices -> Three.js Y-up meters
  const sx = view.getFloat32(offFrames, true);
  const sy = view.getFloat32(offFrames + 4, true);
  const sz = view.getFloat32(offFrames + 8, true);
  const tx = view.getFloat32(offFrames + 12, true);
  const ty = view.getFloat32(offFrames + 16, true);
  const tz = view.getFloat32(offFrames + 20, true);

  const vertPos = new Float32Array(numVerts * 3);
  const vBase = offFrames + 40;
  for (let i = 0; i < numVerts; i++) {
    const o = vBase + i * 4;
    const qx = bytes[o] * sx + tx;
    const qy = bytes[o + 1] * sy + ty;
    const qz = bytes[o + 2] * sz + tz;
    vertPos[i * 3] = qx * Q2_TO_M;
    vertPos[i * 3 + 1] = qz * Q2_TO_M;
    vertPos[i * 3 + 2] = -qy * Q2_TO_M;
  }

  const stU = new Float32Array(numSt);
  const stV = new Float32Array(numSt);
  for (let i = 0; i < numSt; i++) {
    const o = offSt + i * 4;
    stU[i] = view.getInt16(o, true) / skinWidth;
    stV[i] = 1 - view.getInt16(o + 2, true) / skinHeight;
  }

  const positions = new Float32Array(numTris * 9);
  const uvs = new Float32Array(numTris * 6);
  let outTri = 0;
  for (let t = 0; t < numTris; t++) {
    const o = offTris + t * 12;
    const vi0 = view.getUint16(o, true);
    const vi1 = view.getUint16(o + 2, true);
    const vi2 = view.getUint16(o + 4, true);
    const ti0 = view.getUint16(o + 6, true);
    const ti1 = view.getUint16(o + 8, true);
    const ti2 = view.getUint16(o + 10, true);
    if (vi0 >= numVerts || vi1 >= numVerts || vi2 >= numVerts) continue;

    // Reverse Q2 CW triangle winding -> Three.js CCW outward winding
    const pBase = outTri * 9;
    const uBase = outTri * 6;
    const vs = [vi0, vi2, vi1];
    const ts = [ti0, ti2, ti1];
    for (let k = 0; k < 3; k++) {
      const vi = vs[k] * 3;
      positions[pBase + k * 3] = vertPos[vi];
      positions[pBase + k * 3 + 1] = vertPos[vi + 1];
      positions[pBase + k * 3 + 2] = vertPos[vi + 2];
      const ti = ts[k];
      uvs[uBase + k * 2] = ti < numSt ? stU[ti] : 0;
      uvs[uBase + k * 2 + 1] = ti < numSt ? stV[ti] : 0;
    }
    outTri++;
  }

  if (outTri === 0) return null;
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions.subarray(0, outTri * 9), 3));
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs.subarray(0, outTri * 6), 2));
  geometry.computeVertexNormals();
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();

  return { geometry, skinPaths, format: 'md2', triangleCount: outTri };
}

/**
 * Clean-room Quake 3 / DP3 MD3 (`IDP3` v15) frame-0 parser for `func_model` static props.
 */
export function parsePropMd3(bytes: Uint8Array): ParsedPropGeometry | null {
  if (bytes.byteLength < 108) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== MD3_MAGIC || view.getInt32(4, true) !== MD3_VERSION) {
    return null;
  }

  const numSurfaces = view.getInt32(84, true);
  let surfOff = view.getInt32(100, true);
  if (numSurfaces <= 0 || surfOff < 108 || surfOff >= bytes.byteLength) return null;

  const skinPaths: string[] = [];
  const posChunks: Float32Array[] = [];
  const uvChunks: Float32Array[] = [];
  let totalVerts = 0;

  for (let s = 0; s < numSurfaces; s++) {
    if (surfOff + 108 > bytes.byteLength) break;
    if (view.getUint32(surfOff, true) !== MD3_MAGIC) break;
    const numShaders = view.getInt32(surfOff + 76, true);
    const numVerts = view.getInt32(surfOff + 80, true);
    const numTris = view.getInt32(surfOff + 84, true);
    const offTris = surfOff + view.getInt32(surfOff + 88, true);
    const offShaders = surfOff + view.getInt32(surfOff + 92, true);
    const offSt = surfOff + view.getInt32(surfOff + 96, true);
    const offXyz = surfOff + view.getInt32(surfOff + 100, true);
    const surfEnd = surfOff + view.getInt32(surfOff + 104, true);

    for (let sh = 0; sh < numShaders; sh++) {
      const sho = offShaders + sh * 68;
      if (sho + 64 <= bytes.byteLength) {
        const sp = normalizePropAssetPath(readAsciiString(bytes, sho, 64));
        if (sp) skinPaths.push(sp);
      }
    }

    if (
      numVerts >= 3 &&
      numTris >= 1 &&
      offTris + numTris * 12 <= bytes.byteLength &&
      offSt + numVerts * 8 <= bytes.byteLength &&
      offXyz + numVerts * 8 <= bytes.byteLength
    ) {
      const pArr = new Float32Array(numTris * 9);
      const uArr = new Float32Array(numTris * 6);
      let validTris = 0;
      for (let t = 0; t < numTris; t++) {
        const to = offTris + t * 12;
        const i0 = view.getInt32(to, true);
        const i1 = view.getInt32(to + 4, true);
        const i2 = view.getInt32(to + 8, true);
        if (i0 < 0 || i1 < 0 || i2 < 0 || i0 >= numVerts || i1 >= numVerts || i2 >= numVerts) {
          continue;
        }
        const indices = [i0, i2, i1];
        for (let k = 0; k < 3; k++) {
          const vi = indices[k];
          const vo = offXyz + vi * 8;
          const qx = view.getInt16(vo, true) * MD3_XYZ_SCALE;
          const qy = view.getInt16(vo + 2, true) * MD3_XYZ_SCALE;
          const qz = view.getInt16(vo + 4, true) * MD3_XYZ_SCALE;
          pArr[validTris * 9 + k * 3] = qx * Q2_TO_M;
          pArr[validTris * 9 + k * 3 + 1] = qz * Q2_TO_M;
          pArr[validTris * 9 + k * 3 + 2] = -qy * Q2_TO_M;

          const uo = offSt + vi * 8;
          uArr[validTris * 6 + k * 2] = view.getFloat32(uo, true);
          uArr[validTris * 6 + k * 2 + 1] = 1 - view.getFloat32(uo + 4, true);
        }
        validTris++;
      }
      if (validTris > 0) {
        posChunks.push(pArr.subarray(0, validTris * 9));
        uvChunks.push(uArr.subarray(0, validTris * 6));
        totalVerts += validTris * 3;
      }
    }

    surfOff = surfEnd;
  }

  if (totalVerts < 3) return null;
  const mergedPos = new Float32Array(totalVerts * 3);
  const mergedUv = new Float32Array(totalVerts * 2);
  let pOff = 0;
  let uOff = 0;
  for (let i = 0; i < posChunks.length; i++) {
    mergedPos.set(posChunks[i], pOff);
    mergedUv.set(uvChunks[i], uOff);
    pOff += posChunks[i].length;
    uOff += uvChunks[i].length;
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(mergedPos, 3));
  geometry.setAttribute('uv', new THREE.BufferAttribute(mergedUv, 2));
  geometry.computeVertexNormals();
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();

  return { geometry, skinPaths, format: 'md3', triangleCount: totalVerts / 3 };
}

// ============================================================================
// ZERO-UBO `InstancedBufferGeometry` SHATTER SHARD / SPLINTER TSL SHADER
// ============================================================================

interface ShardSlot {
  active: boolean;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  floorY: number;
  qx: number;
  qy: number;
  qz: number;
  qw: number;
  wx: number;
  wy: number;
  wz: number;
  scaleX: number;
  scaleY: number;
  scaleZ: number;
  r: number;
  g: number;
  b: number;
  alpha: number;
  specGlint: number;
  ageSec: number;
  lifeSec: number;
  restitution: number;
}

/** Builds a crisp beveled angular wedge/shard base geometry (zero `InstancedMesh`!). */
function createShardInstancedGeometry(): THREE.InstancedBufferGeometry {
  // Asymmetric faceted diamond-wedge reads simultaneously as glass shard, wood splinter, or stone chip!
  const base = new THREE.OctahedronGeometry(0.5, 0);
  const geom = new THREE.InstancedBufferGeometry();
  if (base.index) geom.setIndex(base.index);
  geom.setAttribute('position', base.attributes.position);
  geom.setAttribute('normal', base.attributes.normal);
  geom.instanceCount = 0;
  base.dispose();
  return geom;
}

/**
 * Pure branchless TSL shard/splinter material (`Fn()`-safe, ZERO top-level `If(...)`,
 * all built-ins hoisted unconditionally at top level, 6 total vertex attributes <= 8 limit!).
 */
function createShatterShardMaterial(): {
  material: THREE.MeshBasicNodeMaterial;
  uQuality: ReturnType<typeof uniform<number>>;
} {
  const uQuality = uniform(1.0); // 0 = raw, 1 = esports, 2 = ultra

  const mat = new THREE.MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });

  // Quaternion vector rotation: v' = v + 2 * cross(q.xyz, cross(q.xyz, v) + q.w * v)
  mat.positionNode = Fn(() => {
    const posScale = attribute('aShardPosScale', 'vec4'); // xyz = world pos, w = uniform scale
    const quat = attribute('aShardQuat', 'vec4'); // xyzw = unit rotation quaternion
    const shapeMeta = attribute('aShardMeta', 'vec4'); // xyz = anisotropic aspect, w = specGlint

    const scaledLocal = positionLocal.mul(shapeMeta.xyz).mul(posScale.w);
    const qv = quat.xyz;
    const t = cross(qv, scaledLocal).mul(2.0);
    const rotated = scaledLocal.add(t.mul(quat.w)).add(cross(qv, t));
    return rotated.add(posScale.xyz);
  })();

  mat.colorNode = Fn(() => {
    // Hoist view direction unconditionally at top-level (zero conditional-var bugs!)
    const V = normalize(positionViewDirection);
    const colAlpha = attribute('aShardColorAlpha', 'vec4');
    const quat = attribute('aShardQuat', 'vec4');
    const shapeMeta = attribute('aShardMeta', 'vec4');

    const nLoc = normalize(normalLocal);
    const qv = quat.xyz;
    const tn = cross(qv, nLoc).mul(2.0);
    const nWorld = normalize(nLoc.add(tn.mul(quat.w)).add(cross(qv, tn)));

    // Crisp hemisphere + directional rim highlight + glass crystalline facet glint!
    const sunDir = normalize(vec3(0.55, 0.75, 0.36));
    const nDotL = max(dot(nWorld, sunDir), float(0.0));
    const hemi = nWorld.y.mul(0.28).add(0.72);
    const lit = colAlpha.rgb.mul(hemi.add(nDotL.mul(0.58)));

    const rim = pow(clamp(float(1.0).sub(max(dot(nWorld, V), float(0.0))), float(0.0), float(1.0)), float(2.5));
    const specBoost = shapeMeta.w.mul(float(0.45).add(uQuality.mul(0.22)));
    const glint = vec3(0.92, 0.98, 1.0).mul(rim.mul(specBoost).add(pow(nDotL, float(14.0)).mul(specBoost)));
    return lit.add(glint);
  })();

  mat.opacityNode = Fn(() => {
    const colAlpha = attribute('aShardColorAlpha', 'vec4');
    return clamp(colAlpha.w, float(0.0), float(1.0));
  })();

  return { material: mat, uQuality };
}

// ============================================================================
// MAIN SYSTEM: `WorldEntitiesVfxSystem`
// ============================================================================

interface TrackedDoor {
  modelIndex: number;
  group: THREE.Group;
  entity?: BspEntity;
  subModel?: BspSubModel;
  doorMeta?: BspDoorEntity;
  curX: number;
  curY: number;
  curZ: number;
  initialized: boolean;
}

interface TrackedBreakable {
  modelIndex: number;
  group: THREE.Group;
  entity?: BspEntity;
  materialKind: BreakableMaterialKind;
  boundsQ2?: { mins: Vec3; maxs: Vec3 };
  centerQ2: Vec3;
  broken: boolean;
  lastShatterMs: number;
}

interface CachedPropAsset {
  geometry: THREE.BufferGeometry;
  material: THREE.MeshStandardMaterial;
  dispose(): void;
}

export class WorldEntitiesVfxSystem {
  readonly group = new THREE.Group();
  readonly propsGroup = new THREE.Group();
  readonly shardMesh: THREE.Mesh;
  readonly shardGeometry: THREE.InstancedBufferGeometry;
  readonly shardMaterial: THREE.MeshBasicNodeMaterial;

  private readonly maxShards: number;
  private readonly assetBaseUrl: string;
  private preset: WorldEntitiesPreset;
  private readonly shardQualityUniform: ReturnType<typeof uniform<number>>;

  // Preallocated typed buffers for zero-GC shard bursts
  private readonly shardPosScaleData: Float32Array;
  private readonly shardQuatData: Float32Array;
  private readonly shardColorAlphaData: Float32Array;
  private readonly shardMetaData: Float32Array;
  private readonly shardPosScaleAttr: THREE.InstancedBufferAttribute;
  private readonly shardQuatAttr: THREE.InstancedBufferAttribute;
  private readonly shardColorAlphaAttr: THREE.InstancedBufferAttribute;
  private readonly shardMetaAttr: THREE.InstancedBufferAttribute;
  private readonly shards: ShardSlot[] = [];
  private activeShardCount = 0;
  private shardSpawnCursor = 0;
  private shatterSeed = 1;

  // Bound BSP dynamic submodels
  private readonly doors = new Map<number, TrackedDoor>();
  private readonly breakables = new Map<number, TrackedBreakable>();
  private readonly seenShatterEventIds = new Set<number>();
  private brokenCount = 0;

  // Static `func_model` prop state & shared cache
  private readonly propAssetCache = new Map<string, Promise<CachedPropAsset | null>>();
  private readonly ownedPropAssets = new Set<CachedPropAsset>();
  private readonly propInstances: THREE.Mesh[] = [];
  private propLoadGeneration = 0;
  private declaredPropCount = 0;

  private readonly tmpSlideQ2: Vec3 = [0, 0, 0];
  private disposed = false;

  constructor(options?: WorldEntitiesVfxOptions) {
    this.preset = options?.preset ?? 'esports';
    this.maxShards = Math.max(24, Math.min(512, options?.maxShards ?? DEFAULT_MAX_SHARDS));
    this.assetBaseUrl = (options?.assetBaseUrl ?? '/assets/pball').replace(/\/+$/, '');

    this.group.name = 'dp3_world_entities_vfx';
    this.group.userData.dp3NoDynamicShadow = true;
    this.group.userData.dp3NoReflection = true;

    this.propsGroup.name = 'dp3_func_model_props';
    this.propsGroup.matrixAutoUpdate = false;
    this.propsGroup.updateMatrix();
    this.propsGroup.userData.dp3StaticBsp = true;
    this.propsGroup.userData.dp3NoDynamicShadow = true;
    this.group.add(this.propsGroup);

    // Zero-UBO `InstancedBufferGeometry` shatter shard layer (strictly 0 draw calls when idle!)
    this.shardGeometry = createShardInstancedGeometry();
    this.shardPosScaleData = new Float32Array(this.maxShards * 4);
    this.shardQuatData = new Float32Array(this.maxShards * 4);
    this.shardColorAlphaData = new Float32Array(this.maxShards * 4);
    this.shardMetaData = new Float32Array(this.maxShards * 4);

    this.shardPosScaleAttr = new THREE.InstancedBufferAttribute(this.shardPosScaleData, 4);
    this.shardPosScaleAttr.setUsage(THREE.DynamicDrawUsage);
    this.shardQuatAttr = new THREE.InstancedBufferAttribute(this.shardQuatData, 4);
    this.shardQuatAttr.setUsage(THREE.DynamicDrawUsage);
    this.shardColorAlphaAttr = new THREE.InstancedBufferAttribute(this.shardColorAlphaData, 4);
    this.shardColorAlphaAttr.setUsage(THREE.DynamicDrawUsage);
    this.shardMetaAttr = new THREE.InstancedBufferAttribute(this.shardMetaData, 4);
    this.shardMetaAttr.setUsage(THREE.DynamicDrawUsage);

    this.shardGeometry.setAttribute('aShardPosScale', this.shardPosScaleAttr);
    this.shardGeometry.setAttribute('aShardQuat', this.shardQuatAttr);
    this.shardGeometry.setAttribute('aShardColorAlpha', this.shardColorAlphaAttr);
    this.shardGeometry.setAttribute('aShardMeta', this.shardMetaAttr);

    const handle = createShatterShardMaterial();
    this.shardMaterial = handle.material;
    this.shardQualityUniform = handle.uQuality;
    this.syncPresetUniforms();

    this.shardMesh = new THREE.Mesh(this.shardGeometry, this.shardMaterial);
    this.shardMesh.name = 'dp3_breakable_shards';
    this.shardMesh.visible = false;
    this.shardMesh.frustumCulled = false;
    this.shardMesh.castShadow = false;
    this.shardMesh.receiveShadow = false;
    this.shardMesh.renderOrder = 23;
    this.shardMesh.userData.dp3NoDynamicShadow = true;
    this.shardMesh.userData.dp3NoReflection = true;
    this.group.add(this.shardMesh);

    for (let i = 0; i < this.maxShards; i++) {
      this.shards.push({
        active: false,
        x: 0,
        y: 0,
        z: 0,
        vx: 0,
        vy: 0,
        vz: 0,
        floorY: 0,
        qx: 0,
        qy: 0,
        qz: 0,
        qw: 1,
        wx: 0,
        wy: 0,
        wz: 0,
        scaleX: 1,
        scaleY: 1,
        scaleZ: 1,
        r: 0.85,
        g: 0.94,
        b: 1.0,
        alpha: 0.85,
        specGlint: 0.9,
        ageSec: 0,
        lifeSec: 1.3,
        restitution: 0.32,
      });
    }
  }

  /** Fast O(1) check used by `engine.ts` to skip `update()` completely (`0.00ms`) when idle! */
  hasActiveShards(): boolean {
    return this.activeShardCount > 0;
  }

  /** Switches rendering quality preset with ZERO shader recompiles. */
  setPreset(preset: WorldEntitiesPreset): void {
    if (this.preset === preset) return;
    this.preset = preset;
    this.syncPresetUniforms();
  }

  private syncPresetUniforms(): void {
    this.shardQualityUniform.value =
      this.preset === 'ultra' ? 2.0 : this.preset === 'esports' ? 1.0 : 0.0;
  }

  /**
   * Binds `doorMeshes` & `breakableMeshes` from `buildBspSceneInstant(...)` for live
   * 180Hz door sliding and breakable shattering.
   */
  bindBspScene(
    built: Pick<BuiltBspScene, 'doorMeshes' | 'breakableMeshes'> | null | undefined,
    map?: BspMapData | null,
  ): void {
    this.doors.clear();
    this.breakables.clear();
    this.seenShatterEventIds.clear();
    this.brokenCount = 0;
    this.clearShards();

    if (!built) return;

    const doorMetaByModel = new Map<number, BspDoorEntity>();
    if (Array.isArray(map?.doors)) {
      for (let i = 0; i < map.doors.length; i++) {
        doorMetaByModel.set(map.doors[i].modelIndex, map.doors[i]);
      }
    }
    const breakMetaByModel = new Map<number, BspBreakableEntity>();
    if (Array.isArray(map?.breakables)) {
      for (let i = 0; i < map.breakables.length; i++) {
        breakMetaByModel.set(map.breakables[i].modelIndex, map.breakables[i]);
      }
    }

    if (built.doorMeshes) {
      for (const [modelIndex, doorGroup] of built.doorMeshes.entries()) {
        const ent = doorGroup.userData?.dp3Entity as BspEntity | undefined;
        const sub =
          (doorGroup.userData?.dp3SubModel as BspSubModel | undefined) ??
          map?.submodels?.[modelIndex];
        const doorMeta =
          doorMetaByModel.get(modelIndex) ??
          (doorGroup.userData?.dp3DoorMeta as BspDoorEntity | undefined);
        this.doors.set(modelIndex, {
          modelIndex,
          group: doorGroup,
          entity: ent,
          subModel: sub,
          doorMeta,
          curX: doorGroup.position.x,
          curY: doorGroup.position.y,
          curZ: doorGroup.position.z,
          initialized: false,
        });
      }
    }

    if (built.breakableMeshes) {
      for (const [modelIndex, breakGroup] of built.breakableMeshes.entries()) {
        const ent = breakGroup.userData?.dp3Entity as BspEntity | undefined;
        const breakMeta =
          breakMetaByModel.get(modelIndex) ??
          (breakGroup.userData?.dp3BreakableMeta as BspBreakableEntity | undefined);
        const boundsQ2 =
          (breakMeta
            ? {
                mins: [breakMeta.mins[0], breakMeta.mins[1], breakMeta.mins[2]] as Vec3,
                maxs: [breakMeta.maxs[0], breakMeta.maxs[1], breakMeta.maxs[2]] as Vec3,
              }
            : undefined) ??
          (breakGroup.userData?.dp3BoundsQ2 as { mins: Vec3; maxs: Vec3 } | undefined);
        let texHint = breakMeta?.texture ?? '';
        if (!texHint) {
          breakGroup.traverse((obj) => {
            if (!texHint && obj.userData?.dp3TexName) {
              texHint = String(obj.userData.dp3TexName);
            }
          });
        }
        const materialKind =
          normalizeBreakableMaterialKind(breakMeta?.material) ??
          inferBreakableMaterialKind(ent, texHint);
        const centerQ2: Vec3 = breakMeta
          ? [breakMeta.origin[0], breakMeta.origin[1], breakMeta.origin[2]]
          : boundsQ2
            ? [
                (boundsQ2.mins[0] + boundsQ2.maxs[0]) * 0.5,
                (boundsQ2.mins[1] + boundsQ2.maxs[1]) * 0.5,
                (boundsQ2.mins[2] + boundsQ2.maxs[2]) * 0.5,
              ]
            : ent?.origin
              ? [ent.origin[0], ent.origin[1], ent.origin[2]]
              : [0, 0, 0];

        breakGroup.visible = true;
        this.breakables.set(modelIndex, {
          modelIndex,
          group: breakGroup,
          entity: ent,
          materialKind,
          boundsQ2,
          centerQ2,
          broken: false,
          lastShatterMs: -1e9,
        });
      }
    }
  }

  /**
   * Smoothly interpolates sliding `func_door` submodel groups from authoritative snapshots
   * at 180Hz with ZERO per-frame heap allocations!
   */
  syncDoors(doors: readonly DoorSnapshotInput[] | null | undefined, dtSec: number): void {
    if (this.disposed || !doors || doors.length === 0 || this.doors.size === 0) return;
    const dt = Number.isFinite(dtSec) ? Math.max(0, Math.min(0.1, dtSec)) : 0;
    const lerpAlpha = dt > 0 ? 1 - Math.exp(-24 * dt) : 1;

    for (let i = 0; i < doors.length; i++) {
      const snap = doors[i];
      const tracked = this.doors.get(snap.modelIndex);
      if (!tracked) continue;

      const rawOff = snap.originOffset ?? snap.offset;
      let oxQ2: number;
      let oyQ2: number;
      let ozQ2: number;
      if (rawOff) {
        oxQ2 = rawOff[0];
        oyQ2 = rawOff[1];
        ozQ2 = rawOff[2];
      } else if (tracked.doorMeta) {
        const frac = Math.max(0, Math.min(1, snap.openFraction ?? 0));
        const dist = tracked.doorMeta.travelDist * frac;
        oxQ2 = tracked.doorMeta.moveDir[0] * dist;
        oyQ2 = tracked.doorMeta.moveDir[1] * dist;
        ozQ2 = tracked.doorMeta.moveDir[2] * dist;
      } else {
        computeDoorSlideOffsetQ2(tracked.entity, tracked.subModel, snap.openFraction ?? 0, this.tmpSlideQ2);
        oxQ2 = this.tmpSlideQ2[0];
        oyQ2 = this.tmpSlideQ2[1];
        ozQ2 = this.tmpSlideQ2[2];
      }

      const targetX = oxQ2 * Q2_TO_M;
      const targetY = ozQ2 * Q2_TO_M;
      const targetZ = -oyQ2 * Q2_TO_M;

      const dx = targetX - tracked.curX;
      const dy = targetY - tracked.curY;
      const dz = targetZ - tracked.curZ;
      const distSq = dx * dx + dy * dy + dz * dz;

      if (!tracked.initialized || distSq > 16.0 || distSq < 1e-8) {
        tracked.curX = targetX;
        tracked.curY = targetY;
        tracked.curZ = targetZ;
        tracked.initialized = true;
      } else {
        tracked.curX += dx * lerpAlpha;
        tracked.curY += dy * lerpAlpha;
        tracked.curZ += dz * lerpAlpha;
      }

      tracked.group.position.set(tracked.curX, tracked.curY, tracked.curZ);
    }
  }

  /**
   * Syncs `func_breakable` / `func_explosive` intact/broken states, automatically hiding broken
   * submodel groups and triggering dramatic material-matched shard/splinter shatter bursts!
   */
  syncBreakables(
    breakables: readonly BreakableSnapshotInput[] | null | undefined,
    dtSec: number,
  ): void {
    if (this.disposed) return;

    if (breakables && breakables.length > 0 && this.breakables.size > 0) {
      let nextBroken = 0;
      for (let i = 0; i < breakables.length; i++) {
        const snap = breakables[i];
        const tracked = this.breakables.get(snap.modelIndex);
        if (!tracked) continue;

        const hpVal = snap.hp ?? snap.health;
        const isBroken =
          snap.broken === true ||
          snap.intact === false ||
          (hpVal !== undefined && Number.isFinite(hpVal) && hpVal <= 0);

        if (isBroken && !tracked.broken) {
          tracked.broken = true;
          tracked.group.visible = false;
          const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
          tracked.lastShatterMs = nowMs;
          const matKind =
            normalizeBreakableMaterialKind(snap.material ?? snap.materialKind) ??
            tracked.materialKind;
          const boundsQ2 =
            snap.mins && snap.maxs ? { mins: snap.mins, maxs: snap.maxs } : tracked.boundsQ2;
          const originQ2 = snap.origin ?? tracked.centerQ2;
          this.triggerBreakableShatter(originQ2, matKind, boundsQ2);
        } else if (!isBroken && tracked.broken) {
          tracked.broken = false;
          tracked.group.visible = true;
        }
        if (tracked.broken) nextBroken++;
      }
      this.brokenCount = nextBroken;
    }

    if (this.activeShardCount > 0) {
      this.update(dtSec);
    }
  }

  /**
   * Consumes `@dp3/sim` `WorldSnapshot.shatterEvents` (`BreakableShatterEvent[]`), deduplicating
   * by `event.id` and avoiding double-bursts when paired with `syncBreakables(...)`!
   */
  processShatterEvents(events: readonly BreakableShatterEvent[] | null | undefined): number {
    if (this.disposed || !events || events.length === 0) return 0;
    const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    let totalSpawned = 0;

    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      if (!ev || this.seenShatterEventIds.has(ev.id)) continue;
      this.seenShatterEventIds.add(ev.id);
      if (this.seenShatterEventIds.size > 256) {
        const oldest = this.seenShatterEventIds.values().next().value;
        if (oldest !== undefined) this.seenShatterEventIds.delete(oldest);
      }

      const tracked = this.breakables.get(ev.modelIndex);
      if (tracked) {
        const justShatteredBySync = tracked.broken && nowMs - tracked.lastShatterMs < 250;
        if (!tracked.broken) {
          tracked.broken = true;
          tracked.group.visible = false;
          this.brokenCount++;
        }
        if (justShatteredBySync) continue;
        tracked.lastShatterMs = nowMs;
      }

      const matKind =
        normalizeBreakableMaterialKind(ev.material) ?? tracked?.materialKind ?? 'glass';
      const boundsQ2 =
        ev.mins && ev.maxs ? { mins: ev.mins, maxs: ev.maxs } : tracked?.boundsQ2;
      totalSpawned += this.triggerBreakableShatter(ev.origin, matKind, boundsQ2);
    }

    return totalSpawned;
  }

  /**
   * Triggers a dramatic zero-UBO shatter burst (`glass` crystalline shards, `wood`/`crate` splinters,
   * `metal` plates, or `stone` chunks) at `originQ2` (Quake 2 Z-up coordinates).
   */
  triggerBreakableShatter(
    originQ2: Vec3,
    materialKind: BreakableMaterial | BreakableMaterialKind = 'glass',
    boundsQ2?: { mins: Vec3; maxs: Vec3 } | null,
  ): number {
    if (this.disposed) return 0;
    const resolvedMaterial: BreakableMaterialKind =
      normalizeBreakableMaterialKind(materialKind) ?? 'glass';

    const count =
      this.preset === 'ultra' ? 32 : this.preset === 'esports' ? 20 : 10;

    const cx = originQ2[0] * Q2_TO_M;
    const cy = originQ2[2] * Q2_TO_M;
    const cz = -originQ2[1] * Q2_TO_M;

    let halfX = 0.45;
    let halfY = 0.55;
    let halfZ = 0.45;
    let floorY = cy - 0.95;
    if (boundsQ2) {
      halfX = Math.max(0.12, Math.min(2.2, Math.abs(boundsQ2.maxs[0] - boundsQ2.mins[0]) * 0.5 * Q2_TO_M));
      halfY = Math.max(0.12, Math.min(2.2, Math.abs(boundsQ2.maxs[2] - boundsQ2.mins[2]) * 0.5 * Q2_TO_M));
      halfZ = Math.max(0.12, Math.min(2.2, Math.abs(boundsQ2.maxs[1] - boundsQ2.mins[1]) * 0.5 * Q2_TO_M));
      floorY = Math.min(boundsQ2.mins[2], boundsQ2.maxs[2]) * Q2_TO_M + 0.03;
    }

    const baseSeed = this.shatterSeed++ * 97;
    for (let i = 0; i < count; i++) {
      const slotIdx = this.shardSpawnCursor % this.maxShards;
      this.shardSpawnCursor++;
      const s = this.shards[slotIdx];
      const r0 = deterministicRand(baseSeed + i * 7 + 1);
      const r1 = deterministicRand(baseSeed + i * 7 + 2);
      const r2 = deterministicRand(baseSeed + i * 7 + 3);
      const r3 = deterministicRand(baseSeed + i * 7 + 4);
      const r4 = deterministicRand(baseSeed + i * 7 + 5);
      const r5 = deterministicRand(baseSeed + i * 7 + 6);

      s.active = true;
      s.x = cx + (r0 * 2 - 1) * halfX;
      s.y = cy + (r1 * 2 - 1) * halfY;
      s.z = cz + (r2 * 2 - 1) * halfZ;
      s.floorY = floorY;

      const az = r3 * Math.PI * 2;
      const spd = 2.0 + r4 * 4.4;
      s.vx = Math.cos(az) * spd;
      s.vz = Math.sin(az) * spd;
      s.vy = 1.6 + r5 * 3.8;

      // Initial random orientation & tumble spin
      s.qx = r0 - 0.5;
      s.qy = r1 - 0.5;
      s.qz = r2 - 0.5;
      s.qw = 1.0;
      const qInv = 1 / Math.hypot(s.qx, s.qy, s.qz, s.qw);
      s.qx *= qInv;
      s.qy *= qInv;
      s.qz *= qInv;
      s.qw *= qInv;

      s.wx = (r3 - 0.5) * 16;
      s.wy = (r4 - 0.5) * 16;
      s.wz = (r5 - 0.5) * 16;
      s.ageSec = 0;

      if (resolvedMaterial === 'glass') {
        const sz = 0.09 + r0 * 0.14;
        s.scaleX = sz * (1.2 + r1 * 0.9);
        s.scaleY = sz * (0.22 + r2 * 0.16); // thin crystalline glass shard
        s.scaleZ = sz * (0.85 + r3 * 0.7);
        s.r = 0.76 + r4 * 0.22;
        s.g = 0.91 + r4 * 0.09;
        s.b = 0.98;
        s.alpha = 0.78;
        s.specGlint = 1.15;
        s.lifeSec = 1.05 + r5 * 0.55;
        s.restitution = 0.36;
      } else if (resolvedMaterial === 'wood') {
        const sz = 0.11 + r0 * 0.15;
        s.scaleX = sz * (2.1 + r1 * 1.1); // elongated splinter
        s.scaleY = sz * (0.28 + r2 * 0.2);
        s.scaleZ = sz * (0.35 + r3 * 0.25);
        const tone = 0.75 + r4 * 0.35;
        s.r = 0.58 * tone;
        s.g = 0.38 * tone;
        s.b = 0.21 * tone;
        s.alpha = 0.96;
        s.specGlint = 0.18;
        s.lifeSec = 1.2 + r5 * 0.6;
        s.restitution = 0.26;
      } else if (resolvedMaterial === 'metal') {
        const sz = 0.09 + r0 * 0.12;
        s.scaleX = sz * (1.3 + r1 * 0.6);
        s.scaleY = sz * 0.2;
        s.scaleZ = sz * (1.0 + r2 * 0.5);
        const tone = 0.55 + r4 * 0.32;
        s.r = tone * 0.92;
        s.g = tone * 0.96;
        s.b = tone * 1.04;
        s.alpha = 0.98;
        s.specGlint = 0.95;
        s.lifeSec = 1.15 + r5 * 0.5;
        s.restitution = 0.42;
      } else {
        // stone / concrete chunk
        const sz = 0.1 + r0 * 0.14;
        s.scaleX = sz * (0.9 + r1 * 0.5);
        s.scaleY = sz * (0.75 + r2 * 0.45);
        s.scaleZ = sz * (0.85 + r3 * 0.5);
        const tone = 0.62 + r4 * 0.28;
        s.r = tone * 1.02;
        s.g = tone * 0.94;
        s.b = tone * 0.82;
        s.alpha = 0.98;
        s.specGlint = 0.12;
        s.lifeSec = 1.25 + r5 * 0.55;
        s.restitution = 0.24;
      }
    }

    this.uploadActiveShards(0);
    return count;
  }

  /**
   * Advances active shatter shard gravity, spin, floor bounce, and fade.
   * Returns immediately (`0.00ms`, zero buffer uploads) when no shards are alive!
   */
  update(dtSec: number): void {
    if (this.disposed || this.activeShardCount === 0) return;
    const dt = Number.isFinite(dtSec) ? Math.max(0, Math.min(0.05, dtSec)) : 0;
    this.uploadActiveShards(dt);
  }

  private uploadActiveShards(dt: number): void {
    let alive = 0;

    for (let i = 0; i < this.maxShards; i++) {
      const s = this.shards[i];
      if (!s.active) continue;

      if (dt > 0) {
        s.ageSec += dt;
        if (s.ageSec >= s.lifeSec) {
          s.active = false;
          continue;
        }
        s.vy -= GRAVITY_MPS2 * dt;
        s.x += s.vx * dt;
        s.y += s.vy * dt;
        s.z += s.vz * dt;

        if (s.y <= s.floorY) {
          s.y = s.floorY;
          if (s.vy < -0.45) {
            s.vy = -s.vy * s.restitution;
            s.vx *= 0.68;
            s.vz *= 0.68;
            s.wx *= 0.65;
            s.wy *= 0.65;
            s.wz *= 0.65;
          } else {
            s.vy = 0;
            s.vx *= 0.78;
            s.vz *= 0.78;
            s.wx *= 0.7;
            s.wy *= 0.7;
            s.wz *= 0.7;
          }
        }

        // First-order quaternion integration: q' = normalize(q + 0.5 * dt * (w * q))
        const hdt = 0.5 * dt;
        const dqx = hdt * (s.wx * s.qw + s.wy * s.qz - s.wz * s.qy);
        const dqy = hdt * (s.wy * s.qw + s.wz * s.qx - s.wx * s.qz);
        const dqz = hdt * (s.wz * s.qw + s.wx * s.qy - s.wy * s.qx);
        const dqw = hdt * (-s.wx * s.qx - s.wy * s.qy - s.wz * s.qz);
        s.qx += dqx;
        s.qy += dqy;
        s.qz += dqz;
        s.qw += dqw;
        const invQ = 1 / (Math.hypot(s.qx, s.qy, s.qz, s.qw) || 1);
        s.qx *= invQ;
        s.qy *= invQ;
        s.qz *= invQ;
        s.qw *= invQ;
      }

      const lifeFrac = s.ageSec / Math.max(0.05, s.lifeSec);
      const fade = lifeFrac > 0.65 ? Math.max(0, 1 - (lifeFrac - 0.65) / 0.35) : 1.0;
      const scaleFade = 0.55 + 0.45 * fade;

      const o = alive * 4;
      this.shardPosScaleData[o] = s.x;
      this.shardPosScaleData[o + 1] = s.y;
      this.shardPosScaleData[o + 2] = s.z;
      this.shardPosScaleData[o + 3] = scaleFade;

      this.shardQuatData[o] = s.qx;
      this.shardQuatData[o + 1] = s.qy;
      this.shardQuatData[o + 2] = s.qz;
      this.shardQuatData[o + 3] = s.qw;

      this.shardColorAlphaData[o] = s.r;
      this.shardColorAlphaData[o + 1] = s.g;
      this.shardColorAlphaData[o + 2] = s.b;
      this.shardColorAlphaData[o + 3] = s.alpha * fade;

      this.shardMetaData[o] = s.scaleX;
      this.shardMetaData[o + 1] = s.scaleY;
      this.shardMetaData[o + 2] = s.scaleZ;
      this.shardMetaData[o + 3] = s.specGlint;
      alive++;
    }

    this.activeShardCount = alive;
    this.shardGeometry.instanceCount = alive;
    this.shardMesh.visible = alive > 0;

    if (alive > 0) {
      const count = alive * 4;
      this.shardPosScaleAttr.clearUpdateRanges();
      this.shardPosScaleAttr.addUpdateRange(0, count);
      this.shardPosScaleAttr.needsUpdate = true;

      this.shardQuatAttr.clearUpdateRanges();
      this.shardQuatAttr.addUpdateRange(0, count);
      this.shardQuatAttr.needsUpdate = true;

      this.shardColorAlphaAttr.clearUpdateRanges();
      this.shardColorAlphaAttr.addUpdateRange(0, count);
      this.shardColorAlphaAttr.needsUpdate = true;

      this.shardMetaAttr.clearUpdateRanges();
      this.shardMetaAttr.addUpdateRange(0, count);
      this.shardMetaAttr.needsUpdate = true;
    }
  }

  private clearShards(): void {
    for (let i = 0; i < this.maxShards; i++) {
      this.shards[i].active = false;
    }
    this.activeShardCount = 0;
    this.shardGeometry.instanceCount = 0;
    this.shardMesh.visible = false;
  }

  /**
   * Extracts `classname === 'func_model'` static map props (e.g. `midnight2`'s 14 hanging/floor
   * `bigleaf2.md2` ferns) and mounts cached `.md2`/`.md3` meshes with automatic Q2 skin fallback.
   * Gracefully returns `0` with zero console errors when running standalone without `/assets/pball/`.
   */
  async loadMapProps(map: BspMapData | null | undefined): Promise<number> {
    if (this.disposed) return 0;
    this.clearProps();
    const gen = this.propLoadGeneration;

    const specs = extractFuncModelSpecs(map);
    this.declaredPropCount = specs.length;
    if (specs.length === 0 || typeof fetch !== 'function') return 0;

    const uniqueKeys = new Map<string, { modelPath: string; skinPath?: string }>();
    for (let i = 0; i < specs.length; i++) {
      const sp = specs[i];
      const key = `${sp.modelPath}\0${sp.skinPath ?? ''}`;
      if (!uniqueKeys.has(key)) {
        uniqueKeys.set(key, { modelPath: sp.modelPath, skinPath: sp.skinPath });
      }
    }
    const loadedEntries = await Promise.all(
      Array.from(uniqueKeys.entries()).map(
        async ([key, req]) =>
          [key, await this.getOrLoadPropAsset(req.modelPath, req.skinPath)] as const,
      ),
    );
    if (this.disposed || this.propLoadGeneration !== gen) return 0;

    const assetMap = new Map<string, CachedPropAsset>();
    for (const [key, asset] of loadedEntries) {
      if (asset) assetMap.set(key, asset);
    }

    let mounted = 0;
    const quat = new THREE.Quaternion();
    for (let i = 0; i < specs.length; i++) {
      const spec = specs[i];
      const asset = assetMap.get(`${spec.modelPath}\0${spec.skinPath ?? ''}`);
      if (!asset) continue;

      const mesh = new THREE.Mesh(asset.geometry, asset.material);
      mesh.name = `func_model_${i}_${spec.modelPath}`;
      mesh.position.set(
        spec.originQ2[0] * Q2_TO_M,
        spec.originQ2[2] * Q2_TO_M,
        -spec.originQ2[1] * Q2_TO_M,
      );
      q2EntityAnglesToThreeQuaternion(spec.anglesDeg, quat);
      mesh.quaternion.copy(quat);
      if (Math.abs(spec.scale - 1) > 1e-4) {
        mesh.scale.setScalar(spec.scale);
      }
      mesh.castShadow = false;
      mesh.receiveShadow = true;
      mesh.matrixAutoUpdate = false;
      mesh.updateMatrix();
      mesh.userData.dp3StaticBsp = true;
      mesh.userData.dp3NoDynamicShadow = true;
      mesh.userData.dp3NoReflectiveOverride = true;

      this.propsGroup.add(mesh);
      this.propInstances.push(mesh);
      mounted++;
    }

    return mounted;
  }

  private getOrLoadPropAsset(
    relPath: string,
    explicitSkinPath?: string,
  ): Promise<CachedPropAsset | null> {
    const cacheKey = `${relPath}\0${explicitSkinPath ?? ''}`;
    const existing = this.propAssetCache.get(cacheKey);
    if (existing) return existing;

    const promise = (async (): Promise<CachedPropAsset | null> => {
      try {
        const resp = await fetch(`${this.assetBaseUrl}/${relPath}`);
        if (!resp.ok) return null;
        const bytes = new Uint8Array(await resp.arrayBuffer());
        const lower = relPath.toLowerCase();
        const parsed = lower.endsWith('.md3')
          ? parsePropMd3(bytes)
          : lower.endsWith('.md2')
            ? parsePropMd2(bytes)
            : parsePropMd3(bytes) ?? parsePropMd2(bytes);
        if (!parsed) return null;

        const skinCandidates = explicitSkinPath
          ? [explicitSkinPath, ...parsed.skinPaths]
          : parsed.skinPaths;
        const tex = await this.loadPropSkinTexture(skinCandidates, relPath);
        const isFoliage = /(plant|leaf|fern|tree|bush|grass|vine|foliage)/i.test(relPath);
        const material = new THREE.MeshStandardMaterial({
          map: tex ?? null,
          color: tex ? 0xffffff : isFoliage ? 0x3b6e3a : 0x8b8e94,
          roughness: isFoliage ? 0.84 : 0.72,
          metalness: isFoliage ? 0.02 : 0.08,
          side: isFoliage ? THREE.DoubleSide : THREE.FrontSide,
          alphaTest: isFoliage && tex ? 0.35 : 0,
        });

        const asset: CachedPropAsset = {
          geometry: parsed.geometry,
          material,
          dispose() {
            parsed.geometry.dispose();
            tex?.dispose();
            material.dispose();
          },
        };
        this.ownedPropAssets.add(asset);
        return asset;
      } catch {
        return null;
      }
    })();

    this.propAssetCache.set(cacheKey, promise);
    return promise;
  }

  private async loadPropSkinTexture(
    skinPaths: readonly string[],
    modelRelPath: string,
  ): Promise<THREE.Texture | null> {
    if (typeof fetch !== 'function') return null;

    const candidates: string[] = [];
    const pushBase = (raw: string) => {
      const stem = raw.replace(/\.(pcx|tga|png|jpg|jpeg|webp)$/i, '');
      // Retail DP2/DP3 prop dirs (`models/plants`, `models/props`, `models/paint`) ship `.jpg` skins
      // (e.g. `models/plants/leaf02.jpg`), so probe `.jpg` first to avoid needless 404 console noise!
      for (const ext of ['.jpg', '.png', '.webp', '.tga']) {
        const cand = `${stem}${ext}`;
        if (!candidates.includes(cand)) candidates.push(cand);
      }
    };

    for (let i = 0; i < skinPaths.length; i++) {
      pushBase(skinPaths[i]);
    }
    const dir = modelRelPath.includes('/')
      ? modelRelPath.slice(0, modelRelPath.lastIndexOf('/'))
      : '';
    if (dir) {
      pushBase(`${dir}/skin`);
    }

    for (let i = 0; i < candidates.length; i++) {
      const rel = candidates[i];
      try {
        const resp = await fetch(`${this.assetBaseUrl}/${rel}`);
        if (!resp.ok) continue;
        const ctype = resp.headers.get('content-type') ?? '';
        if (ctype.includes('text/html')) continue;

        if (rel.endsWith('.tga')) {
          const decoded = decodeTga(new Uint8Array(await resp.arrayBuffer()));
          const tex = new THREE.DataTexture(
            decoded.data,
            decoded.width,
            decoded.height,
            THREE.RGBAFormat,
          );
          tex.colorSpace = THREE.SRGBColorSpace;
          tex.flipY = false;
          tex.generateMipmaps = true;
          tex.minFilter = THREE.LinearMipmapLinearFilter;
          tex.magFilter = THREE.LinearFilter;
          tex.needsUpdate = true;
          return tex;
        }

        if (typeof createImageBitmap === 'function') {
          const blob = await resp.blob();
          const bmp = await createImageBitmap(blob);
          const tex = new THREE.Texture(bmp);
          tex.colorSpace = THREE.SRGBColorSpace;
          tex.generateMipmaps = true;
          tex.minFilter = THREE.LinearMipmapLinearFilter;
          tex.magFilter = THREE.LinearFilter;
          tex.needsUpdate = true;
          return tex;
        }
      } catch {
        // Silently try next extension candidate
      }
    }

    return null;
  }

  private clearProps(): void {
    this.propLoadGeneration++;
    for (let i = 0; i < this.propInstances.length; i++) {
      this.propsGroup.remove(this.propInstances[i]);
    }
    this.propInstances.length = 0;
    this.declaredPropCount = 0;
  }

  /** Resets all active shards, props, and entity bindings cleanly on map switch. */
  clear(): void {
    this.clearShards();
    this.clearProps();
    this.doors.clear();
    this.breakables.clear();
    this.seenShatterEventIds.clear();
    this.brokenCount = 0;
  }

  getStats(): WorldEntitiesStats {
    return {
      preset: this.preset,
      doorCount: this.doors.size,
      breakableCount: this.breakables.size,
      brokenCount: this.brokenCount,
      propCount: this.declaredPropCount,
      loadedPropCount: this.propInstances.length,
      activeShards: this.activeShardCount,
      maxShards: this.maxShards,
      shardsVisible: this.shardMesh.visible,
      shardDrawCalls: this.shardMesh.visible && this.activeShardCount > 0 ? 1 : 0,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clear();
    this.group.removeFromParent();
    this.shardGeometry.dispose();
    this.shardMaterial.dispose();
    for (const asset of this.ownedPropAssets) {
      try {
        asset.dispose();
      } catch {
        // Ignore already-disposed handles
      }
    }
    this.ownedPropAssets.clear();
    this.propAssetCache.clear();
  }
}
