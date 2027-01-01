import * as THREE from 'three/webgpu';
import {
  BspEntity,
  BspFace,
  BspMapData,
  BspMaterialDef,
  BspSubModel,
  SURF_LIGHT,
  SURF_NODRAW,
  SURF_SKY,
  SURF_SLICK,
  SURF_WARP,
  Vec3,
} from '@dp3/bsp';
import type { PlatSnapshot } from '@dp3/sim';
import { PballAssetLoader } from './textures.js';
import { updateWorldMaterialMaps } from './worldMaterials.js';
import {
  ActorIrradianceGrid,
  bakeActorIrradianceGrid,
  synthesizeDirectionalLightmap,
} from '../visuals/wave2/directionalLightmaps.js';

export const Q2_TO_M = 1 / 32; // 32 Quake units = 1 meter (player 56u = 1.75m)
const Q2_AREA_TO_SQM = Q2_TO_M * Q2_TO_M;

// Self-contained dominant horizontal ice/water plane detector (avoids circular ESM import
// with `planarReflections.ts`, which imports `Q2_TO_M` from this module at top level!).
const REFL_EXCLUDED_RE =
  /(^|\/|[_-])(lava|slime|acid|clip|trigger|hint|skip|chainlink|fence|grate|net|wire|sky)/;
const REFL_WATER_RE =
  /(^|\/)(water\d*($|[_.-])|river|moat|pond|lake|pool|sea|ocean|stream|creek|brook)/;
const REFL_WATERFALL_RE = /waterfall/;
const REFL_ICE_RE = /(^|\/|[_-])(ice|frost|glacier|frozen)/;
const REFL_GLASS_RE = /(^|\/|[_-])glass\d*/;
const REFL_NON_ICE_SLICK_RE =
  /(metal|steel|iron|wood|plank|brick|rock|stone|grass|dirt|turf|sew|snow|sand|crate|box|wall|roof|tile|concrete|pipe|vent|ramp)/;

interface DetectedReflectiveFaces {
  kind: 'ice' | 'water';
  faceIndices: number[];
  textures: string[];
}

function detectBspReflectiveFaces(map: BspMapData): DetectedReflectiveFaces | null {
  if (!map || !Array.isArray(map.faces) || map.faces.length === 0) return null;

  interface Cand {
    faceIndex: number;
    kind: 'ice' | 'water';
    texture: string;
    avgZ: number;
    areaQ2: number;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    nonSlickGlass: boolean;
  }
  interface Cluster {
    kind: 'ice' | 'water';
    weightedZ: number;
    totalAreaQ2: number;
    faceIndices: number[];
    textures: Set<string>;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    allNonSlickGlass: boolean;
  }

  const byKind: Record<'ice' | 'water', Cand[]> = { ice: [], water: [] };

  for (let i = 0; i < map.faces.length; i++) {
    const face = map.faces[i];
    if (!face || !face.normal || face.normal[2] < 0.95) continue;
    const flags = face.surfaceFlags;
    if ((flags & (SURF_SKY | SURF_NODRAW)) !== 0) continue;

    const verts = face.vertices;
    const n = verts.length;
    if (n < 3) continue;

    const v0 = verts[0];
    let areaQ2 = 0;
    let sumZ = v0[2];
    let minX = v0[0];
    let maxX = v0[0];
    let minY = v0[1];
    let maxY = v0[1];
    for (let k = 1; k < n; k++) {
      const v = verts[k];
      sumZ += v[2];
      if (v[0] < minX) minX = v[0];
      if (v[0] > maxX) maxX = v[0];
      if (v[1] < minY) minY = v[1];
      if (v[1] > maxY) maxY = v[1];
    }
    for (let k = 1; k < n - 1; k++) {
      const a = verts[k];
      const b = verts[k + 1];
      const e1x = a[0] - v0[0];
      const e1y = a[1] - v0[1];
      const e1z = a[2] - v0[2];
      const e2x = b[0] - v0[0];
      const e2y = b[1] - v0[1];
      const e2z = b[2] - v0[2];
      areaQ2 += 0.5 * Math.hypot(
        e1y * e2z - e1z * e2y,
        e1z * e2x - e1x * e2z,
        e1x * e2y - e1y * e2x,
      );
    }
    if (!Number.isFinite(areaQ2) || areaQ2 <= 1) continue;
    const avgZ = sumZ / n;
    if (!Number.isFinite(avgZ)) continue;

    const normTex = (face.texture || '').replace(/\\/g, '/').toLowerCase();
    if (REFL_EXCLUDED_RE.test(normTex)) continue;

    const hasSlick = (flags & SURF_SLICK) !== 0;
    const hasWarp = (flags & SURF_WARP) !== 0;
    const areaSqM = areaQ2 * Q2_AREA_TO_SQM;

    let kind: 'ice' | 'water' | null = null;
    let nonSlickGlass = false;
    if (!REFL_WATERFALL_RE.test(normTex) && (REFL_WATER_RE.test(normTex) || (hasWarp && !REFL_ICE_RE.test(normTex) && !REFL_GLASS_RE.test(normTex)))) {
      kind = 'water';
    } else if (
      REFL_ICE_RE.test(normTex) ||
      (REFL_GLASS_RE.test(normTex) && hasSlick) ||
      (hasSlick && !REFL_NON_ICE_SLICK_RE.test(normTex))
    ) {
      kind = 'ice';
    } else if (REFL_GLASS_RE.test(normTex) && !hasSlick && areaSqM >= 1.5) {
      kind = 'ice';
      nonSlickGlass = true;
    }
    if (!kind) continue;

    byKind[kind].push({
      faceIndex: i,
      kind,
      texture: normTex,
      avgZ,
      areaQ2,
      minX,
      maxX,
      minY,
      maxY,
      nonSlickGlass,
    });
  }

  const valid: Cluster[] = [];
  for (const kind of ['ice', 'water'] as const) {
    const list = byKind[kind];
    if (list.length === 0) continue;
    list.sort((a, b) => a.avgZ - b.avgZ);
    const clusters: Cluster[] = [];
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      let target: Cluster | null = null;
      let bestDist = Infinity;
      for (let j = clusters.length - 1; j >= 0; j--) {
        const cl = clusters[j];
        const dz = Math.abs(c.avgZ - cl.weightedZ);
        if (dz <= 2.5 && dz < bestDist) {
          bestDist = dz;
          target = cl;
        } else if (c.avgZ - cl.weightedZ > 2.5) {
          break;
        }
      }
      if (!target) {
        clusters.push({
          kind,
          weightedZ: c.avgZ,
          totalAreaQ2: c.areaQ2,
          faceIndices: [c.faceIndex],
          textures: new Set([c.texture]),
          minX: c.minX,
          maxX: c.maxX,
          minY: c.minY,
          maxY: c.maxY,
          allNonSlickGlass: c.nonSlickGlass,
        });
      } else {
        const nextArea = target.totalAreaQ2 + c.areaQ2;
        target.weightedZ =
          (target.weightedZ * target.totalAreaQ2 + c.avgZ * c.areaQ2) / Math.max(1e-6, nextArea);
        target.totalAreaQ2 = nextArea;
        target.faceIndices.push(c.faceIndex);
        target.textures.add(c.texture);
        if (c.minX < target.minX) target.minX = c.minX;
        if (c.maxX > target.maxX) target.maxX = c.maxX;
        if (c.minY < target.minY) target.minY = c.minY;
        if (c.maxY > target.maxY) target.maxY = c.maxY;
        target.allNonSlickGlass = target.allNonSlickGlass && c.nonSlickGlass;
      }
    }
    for (const cl of clusters) {
      const areaSqM = cl.totalAreaQ2 * Q2_AREA_TO_SQM;
      if (areaSqM < 20) continue;
      if (cl.allNonSlickGlass && areaSqM < 120) continue;
      valid.push(cl);
    }
  }

  if (valid.length === 0) return null;
  valid.sort((a, b) => b.totalAreaQ2 - a.totalAreaQ2);
  let winner = valid[0];
  if (winner.kind === 'water') {
    for (let i = 1; i < valid.length; i++) {
      const alt = valid[i];
      if (alt.kind !== 'ice') continue;
      const dz = alt.weightedZ - winner.weightedZ;
      const ox = Math.max(0, Math.min(alt.maxX, winner.maxX) - Math.max(alt.minX, winner.minX));
      const oy = Math.max(0, Math.min(alt.maxY, winner.maxY) - Math.max(alt.minY, winner.minY));
      const overlap = (ox * oy) / Math.max(1, (alt.maxX - alt.minX) * (alt.maxY - alt.minY));
      if (dz > 0 && dz <= 32 && alt.totalAreaQ2 >= winner.totalAreaQ2 * 0.65 && overlap >= 0.65) {
        winner = alt;
        break;
      }
    }
  }

  return {
    kind: winner.kind,
    faceIndices: winner.faceIndices,
    textures: Array.from(winner.textures),
  };
}

export function q2ToThree(v: Vec3): THREE.Vector3 {
  return new THREE.Vector3(v[0] * Q2_TO_M, v[2] * Q2_TO_M, -v[1] * Q2_TO_M);
}

export function q2ToThreeInto(v: Vec3, out: THREE.Vector3): THREE.Vector3 {
  return out.set(v[0] * Q2_TO_M, v[2] * Q2_TO_M, -v[1] * Q2_TO_M);
}

export function q2NormalToThree(n: Vec3): THREE.Vector3 {
  return new THREE.Vector3(n[0], n[2], -n[1]).normalize();
}

export interface BuiltBspScene {
  group: THREE.Group;
  streamingDone: Promise<void>;
  /** Per-material texture streaming promises for granular loading-curtain progress tracking. */
  streamingPromises?: readonly Promise<void>[];
  streamingTextureCount?: number;
  drawCalls: number;
  triangles: number;
  uniqueVertices?: number;
  rawVertices?: number;
  lightmapAtlasSize?: number;
  lightmapPackedFaces?: number;
  lightmapAtlas?: {
    texture: THREE.DataTexture;
    size: number;
    slots: Map<BspFace, { x: number; y: number; w: number; h: number }>;
  };
  dirLightmapTexture?: THREE.DataTexture | null;
  actorIrradiance?: ActorIrradianceGrid;
  platMeshes: Map<number, THREE.Group>;
  doorMeshes: Map<number, THREE.Group>;
  breakableMeshes: Map<number, THREE.Group>;
  updatePlats(plats: readonly PlatSnapshot[] | undefined): void;
}

export interface BspLightmapAtlasLike {
  texture: THREE.DataTexture;
  size: number;
  slots: ReadonlyMap<BspFace, { x: number; y: number; w: number; h: number }>;
}

export type DynamicSubmodelKind = 'plat' | 'door' | 'breakable';

export interface BuildBspSubmodelOptions {
  kind?: DynamicSubmodelKind;
  entity?: BspEntity;
  facesOverride?: readonly BspFace[];
  fallbackTexture?: string;
  castShadow?: boolean;
}

const DEFAULT_PLAT_LIP = 8;
const MIN_PLAT_HEIGHT = 16;
const PLAT_AABB_EPS = 2.0;

function getEntityProp(props: Record<string, string> | undefined, key: string): string | undefined {
  if (!props) return undefined;
  if (key in props) return props[key];
  const lower = key.toLowerCase();
  for (const k in props) {
    if (k.toLowerCase() === lower) return props[k];
  }
  return undefined;
}

function resolveEntityModelIndex(entity: BspEntity): number | undefined {
  if (entity.modelIndex !== undefined) {
    return Number.isInteger(entity.modelIndex) && entity.modelIndex > 0
      ? entity.modelIndex
      : undefined;
  }
  const raw = getEntityProp(entity.properties, 'model');
  if (raw && raw.startsWith('*')) {
    const idx = Number(raw.slice(1));
    if (Number.isInteger(idx) && idx > 0) return idx;
  }
  return undefined;
}

function findSubModel(map: BspMapData, modelIndex: number): BspSubModel | undefined {
  const subs = map.submodels;
  if (!Array.isArray(subs) || subs.length === 0) return undefined;
  const direct = subs[modelIndex];
  if (direct && direct.index === modelIndex) return direct;
  for (let i = 0; i < subs.length; i++) {
    if (subs[i].index === modelIndex) return subs[i];
  }
  return undefined;
}

function extractSubModelIndicesByClassnames(
  map: BspMapData,
  classnames: ReadonlySet<string>,
): Set<number> {
  const result = new Set<number>();
  if (!map || !Array.isArray(map.entities)) return result;
  const hasSubmodels = Array.isArray(map.submodels) && map.submodels.length > 0;
  for (let i = 0; i < map.entities.length; i++) {
    const ent = map.entities[i];
    if (!ent || !ent.classname) continue;
    if (!classnames.has(ent.classname.toLowerCase())) continue;
    const modelIndex = resolveEntityModelIndex(ent);
    if (modelIndex === undefined || modelIndex <= 0) continue;
    if (hasSubmodels && !findSubModel(map, modelIndex)) continue;
    result.add(modelIndex);
  }
  return result;
}

const FUNC_PLAT_CLASSES = new Set(['func_plat']);
const FUNC_DOOR_CLASSES = new Set(['func_door', 'func_door_rotating']);
const FUNC_BREAKABLE_CLASSES = new Set(['func_breakable', 'func_explosive']);

/**
 * Pure helper extracting all valid positive `func_plat` submodel indices (`> 0`),
 * strictly excluding `worldspawn` (`0`) and all non-plat entities.
 */
export function extractFuncPlatModelIndices(map: BspMapData): Set<number> {
  return extractSubModelIndicesByClassnames(map, FUNC_PLAT_CLASSES);
}

/**
 * Pure helper extracting all valid positive `func_door` / `func_door_rotating` submodel indices (`> 0`).
 */
export function extractFuncDoorModelIndices(map: BspMapData): Set<number> {
  const indices = extractSubModelIndicesByClassnames(map, FUNC_DOOR_CLASSES);
  if (Array.isArray(map?.doors)) {
    const hasSubmodels = Array.isArray(map.submodels) && map.submodels.length > 0;
    for (let i = 0; i < map.doors.length; i++) {
      const mIdx = map.doors[i]?.modelIndex;
      if (typeof mIdx === 'number' && Number.isInteger(mIdx) && mIdx > 0) {
        if (!hasSubmodels || findSubModel(map, mIdx)) indices.add(mIdx);
      }
    }
  }
  return indices;
}

/**
 * Pure helper extracting all valid positive `func_breakable` / `func_explosive` submodel indices (`> 0`).
 */
export function extractFuncBreakableModelIndices(map: BspMapData): Set<number> {
  const indices = extractSubModelIndicesByClassnames(map, FUNC_BREAKABLE_CLASSES);
  if (Array.isArray(map?.breakables)) {
    const hasSubmodels = Array.isArray(map.submodels) && map.submodels.length > 0;
    for (let i = 0; i < map.breakables.length; i++) {
      const mIdx = map.breakables[i]?.modelIndex;
      if (typeof mIdx === 'number' && Number.isInteger(mIdx) && mIdx > 0) {
        if (!hasSubmodels || findSubModel(map, mIdx)) indices.add(mIdx);
      }
    }
  }
  return indices;
}

function faceInsideSubModelAabb(face: BspFace | undefined, sm: BspSubModel): boolean {
  if (!face || !Array.isArray(face.vertices) || face.vertices.length < 3) return false;
  const ox = sm.origin?.[0] ?? 0;
  const oy = sm.origin?.[1] ?? 0;
  const oz = sm.origin?.[2] ?? 0;
  const minX0 = Math.min(sm.mins[0], sm.maxs[0]) - PLAT_AABB_EPS;
  const maxX0 = Math.max(sm.mins[0], sm.maxs[0]) + PLAT_AABB_EPS;
  const minY0 = Math.min(sm.mins[1], sm.maxs[1]) - PLAT_AABB_EPS;
  const maxY0 = Math.max(sm.mins[1], sm.maxs[1]) + PLAT_AABB_EPS;
  const minZ0 = Math.min(sm.mins[2], sm.maxs[2]) - PLAT_AABB_EPS;
  const maxZ0 = Math.max(sm.mins[2], sm.maxs[2]) + PLAT_AABB_EPS;

  let okLocal = true;
  for (let i = 0; i < face.vertices.length; i++) {
    const v = face.vertices[i];
    if (
      v[0] < minX0 ||
      v[0] > maxX0 ||
      v[1] < minY0 ||
      v[1] > maxY0 ||
      v[2] < minZ0 ||
      v[2] > maxZ0
    ) {
      okLocal = false;
      break;
    }
  }
  if (okLocal || (ox === 0 && oy === 0 && oz === 0)) return okLocal;

  for (let i = 0; i < face.vertices.length; i++) {
    const v = face.vertices[i];
    if (
      v[0] < minX0 + ox ||
      v[0] > maxX0 + ox ||
      v[1] < minY0 + oy ||
      v[1] > maxY0 + oy ||
      v[2] < minZ0 + oz ||
      v[2] > maxZ0 + oz
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Resolves which `map.faces` indices belong to each `func_plat` submodel so those faces
 * are cleanly excluded from static `worldspawn` batches and placed in moving plat groups.
 *
 * Handles:
 *  1. Real IBSP maps where `parseBsp` stripped sky/nodraw faces from `worldspawn` and appended
 *     visible solid submodel faces contiguously at the tail of `map.faces`.
 *  2. Direct `sm.firstFace .. sm.firstFace + sm.numFaces` slices (e.g. synthetic test maps).
 *  3. Maps where `parseBsp` intentionally omitted `func_plat` faces from `map.faces` (returns
 *     empty arrays per plat so caller synthesizes exact-AABB PBR elevator meshes without stealing
 *     any static world faces).
 */
function resolveDynamicSubmodelFaceIndices(
  map: BspMapData,
  targetModelIndices: Set<number>,
): { facesByModel: Map<number, number[]>; excludedFaceIndices: Set<number> } {
  const facesByModel = new Map<number, number[]>();
  const excludedFaceIndices = new Set<number>();
  if (targetModelIndices.size === 0 || !Array.isArray(map.faces) || map.faces.length === 0) {
    return { facesByModel, excludedFaceIndices };
  }

  // Tier 1: Exact contiguous tail walk matching `parseBsp`'s solidModelIndices order
  const nonWorldSolidModels: number[] = [];
  const seenSolid = new Set<number>([0]);
  if (Array.isArray(map.entities)) {
    for (let i = 0; i < map.entities.length; i++) {
      const ent = map.entities[i];
      if (!ent || !ent.classname) continue;
      const cn = ent.classname.toLowerCase();
      if (
        cn !== 'func_wall' &&
        cn !== 'func_explosive' &&
        cn !== 'func_breakable' &&
        cn !== 'func_object' &&
        cn !== 'func_plat' &&
        cn !== 'func_door' &&
        cn !== 'func_door_rotating' &&
        cn !== 'func_rotating'
      ) {
        continue;
      }
      const mIdx = resolveEntityModelIndex(ent);
      if (mIdx === undefined || mIdx <= 0 || seenSolid.has(mIdx)) continue;
      const sm = findSubModel(map, mIdx);
      if (!sm || sm.numFaces <= 0) continue;
      seenSolid.add(mIdx);
      nonWorldSolidModels.push(mIdx);
    }
  }

  if (nonWorldSolidModels.length > 0) {
    let cursor = map.faces.length;

    // Walk backwards over solid submodel candidates, cleanly skipping any submodel
    // omitted from `map.faces` (e.g. `func_door`/`func_plat` skipped by `parseBsp`)
    // without invalidating earlier valid matches like `func_explosive`!
    for (let k = nonWorldSolidModels.length - 1; k >= 0 && cursor > 0; k--) {
      const mIdx = nonWorldSolidModels[k];
      const sm = findSubModel(map, mIdx)!;

      // Exact full-count contiguous match at tail
      const exactStart = cursor - sm.numFaces;
      let matchedStart = -1;
      if (exactStart >= 0) {
        let exactOk = true;
        for (let fi = exactStart; fi < cursor; fi++) {
          if (!faceInsideSubModelAabb(map.faces[fi], sm)) {
            exactOk = false;
            break;
          }
        }
        if (exactOk) matchedStart = exactStart;
      }

      if (matchedStart < 0) continue;

      if (targetModelIndices.has(mIdx)) {
        const list: number[] = [];
        for (let fi = matchedStart; fi < cursor; fi++) {
          list.push(fi);
          excludedFaceIndices.add(fi);
        }
        facesByModel.set(mIdx, list);
      }
      cursor = matchedStart;
    }
  }

  // Tier 2: Direct `[sm.firstFace, sm.firstFace + sm.numFaces)` range check (synthetic maps / unstripped BSPs)
  for (const mIdx of targetModelIndices) {
    if (facesByModel.has(mIdx)) continue;
    const sm = findSubModel(map, mIdx);
    if (!sm || sm.numFaces <= 0) continue;
    const start = sm.firstFace;
    const end = sm.firstFace + sm.numFaces;
    if (start < 0 || end > map.faces.length) continue;

    let allInside = true;
    for (let fi = start; fi < end; fi++) {
      if (!faceInsideSubModelAabb(map.faces[fi], sm)) {
        allInside = false;
        break;
      }
    }
    if (!allInside) continue;

    const list: number[] = [];
    for (let fi = start; fi < end; fi++) {
      list.push(fi);
      excludedFaceIndices.add(fi);
    }
    facesByModel.set(mIdx, list);
  }

  return { facesByModel, excludedFaceIndices };
}

function selectDynamicSubmodelFallbackTexture(
  map: BspMapData,
  kind: DynamicSubmodelKind,
  ent?: BspEntity,
): string {
  const matHint = `${getEntityProp(ent?.properties, 'material') ?? ''} ${getEntityProp(ent?.properties, 'type') ?? ''}`.toLowerCase();
  const preferredRe =
    kind === 'door'
      ? /(door|gate|metal|steel|iron|wood|plank)/i
      : kind === 'breakable'
        ? matHint.includes('glass')
          ? /(glass|window)/i
          : matHint.includes('wood') || matHint.includes('crate')
            ? /(crate|wood|box|plank|barrel)/i
            : /(glass|crate|wood|box|metal|stone)/i
        : /(metal|steel|iron|plat|lift|elev|tread)/i;

  let preferredCand: string | null = null;
  let fallbackCand: string | null = null;
  for (let i = 0; i < map.faces.length; i++) {
    const tex = map.faces[i]?.texture;
    if (!tex) continue;
    const norm = tex.replace(/\\/g, '/').toLowerCase();
    if (/(sky|clip|trigger|water|lava|slime|light|lit|_lt)/i.test(norm)) continue;
    if (kind !== 'breakable' && /(glass|ice)/i.test(norm)) continue;
    if (!preferredCand && preferredRe.test(norm)) {
      preferredCand = tex;
      break;
    }
    if (!fallbackCand && /(concr|cement|stone|brick|wood|metal|wall|floor)/i.test(norm)) {
      fallbackCand = tex;
    }
  }
  return preferredCand ?? fallbackCand ?? 'default';
}

function synthesizePlatBoxFaces(
  sm: BspSubModel,
  ent: BspEntity | undefined,
  texture: string,
): BspFace[] {
  const ox = (sm.origin?.[0] ?? 0) + (ent?.origin?.[0] ?? 0);
  const oy = (sm.origin?.[1] ?? 0) + (ent?.origin?.[1] ?? 0);
  const oz = (sm.origin?.[2] ?? 0) + (ent?.origin?.[2] ?? 0);
  const x0 = Math.min(sm.mins[0], sm.maxs[0]) + ox;
  const x1 = Math.max(sm.mins[0], sm.maxs[0]) + ox;
  const y0 = Math.min(sm.mins[1], sm.maxs[1]) + oy;
  const y1 = Math.max(sm.mins[1], sm.maxs[1]) + oy;
  const z0 = Math.min(sm.mins[2], sm.maxs[2]) + oz;
  const z1 = Math.max(sm.mins[2], sm.maxs[2]) + oz;
  if (x1 - x0 < 0.5 || y1 - y0 < 0.5 || z1 - z0 < 0.5) return [];

  const mkFace = (vertices: Vec3[], uvs: [number, number][], normal: Vec3): BspFace => ({
    planeNum: 0,
    side: 0,
    texInfo: 0,
    vertices,
    uvs,
    normal,
    surfaceFlags: 0,
    texture,
  });

  return [
    // Top (+Z)
    mkFace(
      [
        [x0, y0, z1],
        [x1, y0, z1],
        [x1, y1, z1],
        [x0, y1, z1],
      ],
      [
        [x0, -y0],
        [x1, -y0],
        [x1, -y1],
        [x0, -y1],
      ],
      [0, 0, 1],
    ),
    // Bottom (-Z)
    mkFace(
      [
        [x0, y1, z0],
        [x1, y1, z0],
        [x1, y0, z0],
        [x0, y0, z0],
      ],
      [
        [x0, y1],
        [x1, y1],
        [x1, y0],
        [x0, y0],
      ],
      [0, 0, -1],
    ),
    // +X
    mkFace(
      [
        [x1, y0, z0],
        [x1, y1, z0],
        [x1, y1, z1],
        [x1, y0, z1],
      ],
      [
        [y0, -z0],
        [y1, -z0],
        [y1, -z1],
        [y0, -z1],
      ],
      [1, 0, 0],
    ),
    // -X
    mkFace(
      [
        [x0, y1, z0],
        [x0, y0, z0],
        [x0, y0, z1],
        [x0, y1, z1],
      ],
      [
        [-y1, -z0],
        [-y0, -z0],
        [-y0, -z1],
        [-y1, -z1],
      ],
      [-1, 0, 0],
    ),
    // +Y
    mkFace(
      [
        [x1, y1, z0],
        [x0, y1, z0],
        [x0, y1, z1],
        [x1, y1, z1],
      ],
      [
        [-x1, -z0],
        [-x0, -z0],
        [-x0, -z1],
        [-x1, -z1],
      ],
      [0, 1, 0],
    ),
    // -Y
    mkFace(
      [
        [x0, y0, z0],
        [x1, y0, z0],
        [x1, y0, z1],
        [x0, y0, z1],
      ],
      [
        [x0, -z0],
        [x1, -z0],
        [x1, -z1],
        [x0, -z1],
      ],
      [0, -1, 0],
    ),
  ];
}

function computePlatDefaultHeight(ent: BspEntity | undefined, sub: BspSubModel | undefined): number {
  const props = ent?.properties;
  const rawHeight = Number.parseFloat(getEntityProp(props, 'height') ?? '');
  if (Number.isFinite(rawHeight) && rawHeight > 0) {
    return Math.max(MIN_PLAT_HEIGHT, rawHeight);
  }
  const rawLip = Number.parseFloat(getEntityProp(props, 'lip') ?? '');
  const lip = Number.isFinite(rawLip) ? rawLip : DEFAULT_PLAT_LIP;
  const brushHeight = sub ? Math.abs(sub.maxs[2] - sub.mins[2]) : MIN_PLAT_HEIGHT;
  return Math.max(MIN_PLAT_HEIGHT, brushHeight - lip);
}

interface LightmapSlot {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface PackedLightmapAtlas {
  texture: THREE.DataTexture;
  size: number;
  packedCount: number;
  slots: Map<BspFace, LightmapSlot>;
}

function nextPow2(v: number): number {
  let p = 64;
  while (p < v && p < 4096) p <<= 1;
  return p;
}

/**
 * Shelf-packs all Quake 2 IBSP v38 Lump 7 face lightmaps into a single power-of-two
 * RGBA DataTexture with 1px clamped edge/corner gutters to eliminate bilinear seam bleed!
 *
 * - Tile (0,0)-(3,3) is reserved with alpha=0 as a fallback marker for unlit faces (`lightOffset < 0`).
 * - Applies hue-preserving Q2 overbright + perceptual gamma lift so maps look bright, rich,
 *   and competitively readable (warm torches in castle1, floodlights in midnight2, crisp bounces in pbcup/blitz).
 */
function buildLightmapAtlas(map: BspMapData): PackedLightmapAtlas | null {
  const items: { face: BspFace; w: number; h: number; pw: number; ph: number }[] = [];
  let totalArea = 16; // 4x4 unlit fallback tile

  for (let i = 0; i < map.faces.length; i++) {
    const face = map.faces[i];
    if (!face.lightmapExtents || !face.lightmapMin || !face.lightmapRgb) continue;
    const [w, h] = face.lightmapExtents;
    if (w < 1 || h < 1 || face.lightmapRgb.byteLength < w * h * 3) continue;
    const pw = w + 2; // 1px clamped gutter on each side
    const ph = h + 2;
    items.push({ face, w, h, pw, ph });
    totalArea += pw * ph;
  }

  if (items.length === 0) return null;

  // Sort tallest-first for compact ~92% shelf packing efficiency
  items.sort((a, b) => b.ph - a.ph || b.pw - a.pw);

  let size = nextPow2(Math.ceil(Math.sqrt(totalArea * 1.12)));
  const slots = new Map<BspFace, LightmapSlot>();

  while (size <= 4096) {
    slots.clear();
    // Reserve top-left 4x4 block for unlit fallback (alpha = 0)
    let curX = 4;
    let curY = 0;
    let shelfH = 4;
    let fits = true;

    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (curX + it.pw > size) {
        curX = 0;
        curY += shelfH;
        shelfH = 0;
      }
      if (curY + it.ph > size) {
        fits = false;
        break;
      }
      slots.set(it.face, { x: curX, y: curY, w: it.w, h: it.h });
      curX += it.pw;
      if (it.ph > shelfH) shelfH = it.ph;
    }

    if (fits) break;
    if (size === 4096) break;
    size <<= 1;
  }

  const rgba = new Uint8Array(size * size * 4);

  // Fill reserved 4x4 unlit fallback tile at (0,0) with white RGB + alpha=0
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 4; x++) {
      const o = (y * size + x) * 4;
      rgba[o] = 255;
      rgba[o + 1] = 255;
      rgba[o + 2] = 255;
      rgba[o + 3] = 0;
    }
  }

  const copyPixel = (dstX: number, dstY: number, srcX: number, srcY: number) => {
    const d = (dstY * size + dstX) * 4;
    const s = (srcY * size + srcX) * 4;
    rgba[d] = rgba[s];
    rgba[d + 1] = rgba[s + 1];
    rgba[d + 2] = rgba[s + 2];
    rgba[d + 3] = rgba[s + 3];
  };

  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const slot = slots.get(it.face);
    if (!slot) continue;
    const rgb = it.face.lightmapRgb!;
    const baseX = slot.x + 1;
    const baseY = slot.y + 1;

    // Blit w x h luxels with hue-preserving Q2 overbright + perceptual gamma lift
    for (let ly = 0; ly < it.h; ly++) {
      const rowDst = (baseY + ly) * size + baseX;
      const rowSrc = ly * it.w;
      for (let lx = 0; lx < it.w; lx++) {
        const sIdx = (rowSrc + lx) * 3;
        const rf = rgb[sIdx] / 255;
        const gf = rgb[sIdx + 1] / 255;
        const bf = rgb[sIdx + 2] / 255;
        const maxC = Math.max(rf, gf, bf, 1e-5);
        // Classic Q2 ~2.25x overbright with smooth highlight rolloff + 0.68 gamma lift
        const boosted = (maxC * 2.25) / (1.0 + maxC * 0.85);
        const lifted = Math.min(1.0, Math.pow(Math.min(1.0, boosted), 0.68));
        const scale = lifted / maxC;

        const dIdx = (rowDst + lx) * 4;
        rgba[dIdx] = Math.min(255, Math.round(rf * scale * 255));
        rgba[dIdx + 1] = Math.min(255, Math.round(gf * scale * 255));
        rgba[dIdx + 2] = Math.min(255, Math.round(bf * scale * 255));
        rgba[dIdx + 3] = 255; // alpha=255 marks valid baked lightmap luxel
      }
    }

    // 1px clamped gutter padding along top, bottom, left, right edges + all 4 corners
    const topY = slot.y;
    const botY = slot.y + it.h + 1;
    const leftX = slot.x;
    const rightX = slot.x + it.w + 1;

    for (let lx = 0; lx < it.w; lx++) {
      copyPixel(baseX + lx, topY, baseX + lx, baseY);
      copyPixel(baseX + lx, botY, baseX + lx, baseY + it.h - 1);
    }
    for (let ly = 0; ly < it.h; ly++) {
      copyPixel(leftX, baseY + ly, baseX, baseY + ly);
      copyPixel(rightX, baseY + ly, baseX + it.w - 1, baseY + ly);
    }
    // 4 clamped corners
    copyPixel(leftX, topY, baseX, baseY);
    copyPixel(rightX, topY, baseX + it.w - 1, baseY);
    copyPixel(leftX, botY, baseX, baseY + it.h - 1);
    copyPixel(rightX, botY, baseX + it.w - 1, baseY + it.h - 1);
  }

  const tex = new THREE.DataTexture(rgba, size, size, THREE.RGBAFormat);
  tex.colorSpace = THREE.NoColorSpace; // linear-lifted radiance — avoids double-gamma dark crush
  tex.flipY = false; // row 0 -> v = 0 identically on WebGPU & WebGL2
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false; // critical: prevents inter-tile gutter bleed at lower mips
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.channel = 1;
  tex.needsUpdate = true;

  return {
    texture: tex,
    size,
    packedCount: slots.size,
    slots,
  };
}

/**
 * Reusable BSP submodel builder for `func_door`, `func_breakable`, and `func_plat` brush entities:
 * builds compact indexed geometry inheriting the map's exact Lump 7 + Directional Lightmap +
 * Look Pack PBR world materials (using exact BSP submodel faces when present, or a clean
 * exact-AABB brush fallback when omitted from `map.faces`).
 */
export function buildBspSubmodelGroup(
  map: BspMapData,
  modelIndex: number,
  loader: PballAssetLoader,
  matLookup: Record<string, BspMaterialDef>,
  lightmapAtlas?: BspLightmapAtlasLike | null,
  dirLightmapTexture?: THREE.DataTexture | null,
  options?: BuildBspSubmodelOptions,
): THREE.Group {
  const kind: DynamicSubmodelKind = options?.kind ?? 'door';
  const sub = findSubModel(map, modelIndex);
  let ent = options?.entity;
  if (!ent && Array.isArray(map.entities)) {
    for (let i = 0; i < map.entities.length; i++) {
      const cand = map.entities[i];
      if (cand && resolveEntityModelIndex(cand) === modelIndex) {
        ent = cand;
        break;
      }
    }
  }

  const subGroup = new THREE.Group();
  subGroup.name = `func_${kind}_${modelIndex}`;
  subGroup.matrixAutoUpdate = true;
  subGroup.userData.dp3ModelIndex = modelIndex;
  subGroup.userData.dp3NoReflectiveOverride = true;
  if (kind === 'plat') subGroup.userData.dp3FuncPlat = true;
  else if (kind === 'door') subGroup.userData.dp3FuncDoor = true;
  else subGroup.userData.dp3FuncBreakable = true;
  if (ent) subGroup.userData.dp3Entity = ent;
  if (sub) {
    subGroup.userData.dp3SubModel = sub;
    subGroup.userData.dp3BoundsQ2 = {
      mins: [sub.mins[0], sub.mins[1], sub.mins[2]] as Vec3,
      maxs: [sub.maxs[0], sub.maxs[1], sub.maxs[2]] as Vec3,
    };
  }

  let faces: readonly BspFace[] = options?.facesOverride ?? [];
  if (faces.length === 0) {
    const resolved = resolveDynamicSubmodelFaceIndices(map, new Set([modelIndex]));
    const fIndices = resolved.facesByModel.get(modelIndex);
    if (fIndices && fIndices.length > 0) {
      faces = fIndices.map((fi) => map.faces[fi]);
    } else if (sub) {
      const fbTex =
        options?.fallbackTexture ?? selectDynamicSubmodelFallbackTexture(map, kind, ent);
      faces = synthesizePlatBoxFaces(sub, ent, fbTex);
    }
  }

  if (faces.length === 0) return subGroup;

  const invAtlasSize = lightmapAtlas && lightmapAtlas.size > 0 ? 1 / lightmapAtlas.size : 1;
  const fallbackLmCoord = lightmapAtlas && lightmapAtlas.size > 0 ? 2 * invAtlasSize : 0.5;
  const usePball = map.source === 'bsp';
  const castShadow = options?.castShadow ?? (kind === 'plat');

  let sunX = 0.56;
  let sunY = 0.72;
  let sunZ = 0.41;
  if (map.sunDir) {
    const sLen = Math.hypot(map.sunDir[0], map.sunDir[2], -map.sunDir[1]) || 1;
    sunX = map.sunDir[0] / sLen;
    sunY = Math.max(0.35, map.sunDir[2] / sLen);
    sunZ = -map.sunDir[1] / sLen;
  }

  const byTex = new Map<string, BspFace[]>();
  for (let i = 0; i < faces.length; i++) {
    const f = faces[i];
    const texName = f.texture || 'default';
    let list = byTex.get(texName);
    if (!list) {
      list = [];
      byTex.set(texName, list);
    }
    list.push(f);
  }

  for (const [texName, texFaces] of byTex.entries()) {
    const loaded = loader.getStreamingMaterial(texName, matLookup, usePball);
    if (lightmapAtlas) {
      updateWorldMaterialMaps(loaded.material, {
        lightMap: lightmapAtlas.texture,
        lightMapIntensity: 1.0,
        dirLightMap: dirLightmapTexture ?? null,
      });
    }

    const invW = 1 / Math.max(16, loaded.texWidth);
    const invH = 1 / Math.max(16, loaded.texHeight);

    let triCount = 0;
    let maxVerts = 0;
    for (let fi = 0; fi < texFaces.length; fi++) {
      const n = texFaces[fi].vertices.length;
      if (n >= 3) {
        triCount += n - 2;
        maxVerts += n;
      }
    }
    if (triCount === 0) continue;

    const posBuf = new Float32Array(maxVerts * 3);
    const normBuf = new Float32Array(maxVerts * 3);
    const uvBuf = new Float32Array(maxVerts * 2);
    const uv2Buf = new Float32Array(maxVerts * 2);
    const colBuf = new Float32Array(maxVerts * 3);
    const indexList = new Uint32Array(triCount * 3);
    const vertMap = new Map<string, number>();

    let uniqueCount = 0;
    let idxOff = 0;

    const addVert = (
      vx: number,
      vy: number,
      vz: number,
      nx: number,
      ny: number,
      nz: number,
      u: number,
      v: number,
      lmU: number,
      lmV: number,
      hasBakedLm: boolean,
    ): number => {
      const sunDot = nx * sunX + ny * sunY + nz * sunZ;
      const hemi = hasBakedLm ? 0.94 + 0.06 * (ny * 0.5 + 0.5) : 0.86 + 0.14 * (ny * 0.5 + 0.5);
      const dirBoost = hasBakedLm
        ? 0.97 + 0.04 * (sunDot * 0.5 + 0.5)
        : 0.94 + 0.09 * (sunDot * 0.5 + 0.5);
      const luma = Math.max(0.84, Math.min(1.03, hemi * dirBoost));

      const key =
        `${Math.round(vx * 512)},${Math.round(vy * 512)},${Math.round(vz * 512)}|` +
        `${Math.round(nx * 127)},${Math.round(ny * 127)},${Math.round(nz * 127)}|` +
        `${Math.round(u * 2048)},${Math.round(v * 2048)}|` +
        `${Math.round(lmU * 8192)},${Math.round(lmV * 8192)}`;
      const existing = vertMap.get(key);
      if (existing !== undefined) return existing;

      const id = uniqueCount++;
      vertMap.set(key, id);
      const p3 = id * 3;
      const p2 = id * 2;
      posBuf[p3] = vx;
      posBuf[p3 + 1] = vy;
      posBuf[p3 + 2] = vz;
      normBuf[p3] = nx;
      normBuf[p3 + 1] = ny;
      normBuf[p3 + 2] = nz;
      uvBuf[p2] = u;
      uvBuf[p2 + 1] = v;
      uv2Buf[p2] = lmU;
      uv2Buf[p2 + 1] = lmV;
      colBuf[p3] = luma;
      colBuf[p3 + 1] = luma;
      colBuf[p3 + 2] = luma;
      return id;
    };

    for (let fi = 0; fi < texFaces.length; fi++) {
      const face = texFaces[fi];
      const verts = face.vertices;
      const fUvs = face.uvs;
      const nVerts = verts.length;
      if (nVerts < 3) continue;

      const lmSlot = lightmapAtlas?.slots.get(face);
      const lmMin = face.lightmapMin;
      const hasBakedLm = Boolean(lmSlot && lmMin);
      const computeLmUv = (rawU: number, rawV: number): [number, number] => {
        if (!lmSlot || !lmMin) return [fallbackLmCoord, fallbackLmCoord];
        const localS = Math.max(0.5, Math.min(lmSlot.w - 0.5, (rawU - lmMin[0] * 16) / 16 + 0.5));
        const localT = Math.max(0.5, Math.min(lmSlot.h - 0.5, (rawV - lmMin[1] * 16) / 16 + 0.5));
        return [(lmSlot.x + 1 + localS) * invAtlasSize, (lmSlot.y + 1 + localT) * invAtlasSize];
      };

      const nLen = Math.hypot(face.normal[0], face.normal[2], -face.normal[1]) || 1;
      const nx = face.normal[0] / nLen;
      const ny = face.normal[2] / nLen;
      const nz = -face.normal[1] / nLen;

      const v0x = verts[0][0] * Q2_TO_M;
      const v0y = verts[0][2] * Q2_TO_M;
      const v0z = -verts[0][1] * Q2_TO_M;
      const [lm0U, lm0V] = computeLmUv(fUvs[0][0], fUvs[0][1]);
      const i0 = addVert(
        v0x,
        v0y,
        v0z,
        nx,
        ny,
        nz,
        fUvs[0][0] * invW,
        1 - fUvs[0][1] * invH,
        lm0U,
        lm0V,
        hasBakedLm,
      );

      const [lm1U, lm1V] = computeLmUv(fUvs[1][0], fUvs[1][1]);
      let prevIdx = addVert(
        verts[1][0] * Q2_TO_M,
        verts[1][2] * Q2_TO_M,
        -verts[1][1] * Q2_TO_M,
        nx,
        ny,
        nz,
        fUvs[1][0] * invW,
        1 - fUvs[1][1] * invH,
        lm1U,
        lm1V,
        hasBakedLm,
      );
      let prevX = verts[1][0] * Q2_TO_M;
      let prevY = verts[1][2] * Q2_TO_M;
      let prevZ = -verts[1][1] * Q2_TO_M;

      for (let i = 1; i < nVerts - 1; i++) {
        const v2x = verts[i + 1][0] * Q2_TO_M;
        const v2y = verts[i + 1][2] * Q2_TO_M;
        const v2z = -verts[i + 1][1] * Q2_TO_M;
        const [lm2U, lm2V] = computeLmUv(fUvs[i + 1][0], fUvs[i + 1][1]);
        const i2 = addVert(
          v2x,
          v2y,
          v2z,
          nx,
          ny,
          nz,
          fUvs[i + 1][0] * invW,
          1 - fUvs[i + 1][1] * invH,
          lm2U,
          lm2V,
          hasBakedLm,
        );

        const e1x = prevX - v0x;
        const e1y = prevY - v0y;
        const e1z = prevZ - v0z;
        const e2x = v2x - v0x;
        const e2y = v2y - v0y;
        const e2z = v2z - v0z;
        const cx = e1y * e2z - e1z * e2y;
        const cy = e1z * e2x - e1x * e2z;
        const cz = e1x * e2y - e1y * e2x;
        const flip = cx * nx + cy * ny + cz * nz < 0;

        indexList[idxOff] = i0;
        if (!flip) {
          indexList[idxOff + 1] = prevIdx;
          indexList[idxOff + 2] = i2;
        } else {
          indexList[idxOff + 1] = i2;
          indexList[idxOff + 2] = prevIdx;
        }
        idxOff += 3;

        prevIdx = i2;
        prevX = v2x;
        prevY = v2y;
        prevZ = v2z;
      }
    }

    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(posBuf.slice(0, uniqueCount * 3), 3));
    geom.setAttribute('normal', new THREE.BufferAttribute(normBuf.slice(0, uniqueCount * 3), 3));
    geom.setAttribute('uv', new THREE.BufferAttribute(uvBuf.slice(0, uniqueCount * 2), 2));
    const lmUvAttr = new THREE.BufferAttribute(uv2Buf.slice(0, uniqueCount * 2), 2);
    geom.setAttribute('uv1', lmUvAttr);
    geom.setAttribute('uv2', lmUvAttr);
    geom.setAttribute('color', new THREE.BufferAttribute(colBuf.slice(0, uniqueCount * 3), 3));

    if (uniqueCount <= 65535) {
      const idx16 = new Uint16Array(idxOff);
      for (let i = 0; i < idxOff; i++) idx16[i] = indexList[i];
      geom.setIndex(new THREE.BufferAttribute(idx16, 1));
    } else {
      geom.setIndex(new THREE.BufferAttribute(indexList.slice(0, idxOff), 1));
    }
    geom.computeBoundingBox();
    geom.computeBoundingSphere();

    const normTex = texName.replace(/\\/g, '/').toLowerCase();
    const mesh = new THREE.Mesh(geom, loaded.material);
    mesh.name = texName;
    mesh.userData.dp3TexName = normTex;
    mesh.userData.dp3NoReflectiveOverride = true;
    if (kind === 'plat') mesh.userData.dp3FuncPlat = true;
    else if (kind === 'door') mesh.userData.dp3FuncDoor = true;
    else mesh.userData.dp3FuncBreakable = true;
    mesh.castShadow = castShadow;
    mesh.receiveShadow = true;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    subGroup.add(mesh);
  }

  return subGroup;
}

/**
 * Compact Indexed BSP Geometry Compiler with Real IBSP v38 Lump 7 Lightmap Atlas,
 * Architectural Vertex AO Fallback, and Progressive TSL PBR Streaming!
 *
 * - Packs per-face Lump 7 baked lightmaps into a power-of-two RGBA DataTexture atlas
 *   with 1px clamped gutters and emits `uv1` + `uv2` lightmap UVs per vertex.
 * - Deduplicates vertices per material into compact indexed `Uint16Array`/`Uint32Array`
 *   BufferGeometries while preserving seam-free per-face lightmap UVs.
 * - Partitions dynamic `func_plat`, `func_door`, and `func_breakable`/`func_explosive`
 *   submodels cleanly into animated groups inheriting identical PBR + Lump 7 materials!
 * - Freezes `matrixAutoUpdate = false` on every static mesh (0 scene-graph overhead at 180-360Hz).
 */
export function buildBspSceneInstant(
  map: BspMapData,
  loader: Pick<PballAssetLoader, 'getStreamingMaterial'>,
  matLookup: Record<string, BspMaterialDef>,
): BuiltBspScene {
  const group = new THREE.Group();
  group.name = `map_${map.name}`;
  group.userData.dp3StaticBsp = true;
  group.matrixAutoUpdate = false;
  group.updateMatrix();

  const atlas = buildLightmapAtlas(map);
  const invAtlasSize = atlas ? 1 / atlas.size : 1;
  const fallbackLmCoord = atlas ? 2 * invAtlasSize : 0.5;

  // Wave 2: Synthesize companion directional lightmap atlas (tangent L_dom + sky-vis cavity)
  const dirLmResult = atlas
    ? synthesizeDirectionalLightmap(map, {
        width: atlas.size,
        height: atlas.size,
        faceRects: atlas.slots,
      })
    : null;
  const dirLightmapTexture = dirLmResult ? dirLmResult.dirLightMap : null;

  // Wave 2: Bake 16x16x8 3D SH-L1 actor irradiance volume for players & viewmodels (~1-2ms)
  const actorIrradiance = bakeActorIrradianceGrid(map);
  group.userData.dp3ActorIrradiance = actorIrradiance;

  // Wave 2: Detect dominant flat ice/water reflection plane & partition ONLY its faces
  // so vertical glass windows / waterfalls sharing the same texture are never replaced!
  const reflectivePlane = detectBspReflectiveFaces(map);
  const reflectiveFaceSet = reflectivePlane ? new Set<number>(reflectivePlane.faceIndices) : null;
  const reflectiveTexSet = reflectivePlane ? new Set<string>(reflectivePlane.textures) : null;

  // Round 6 & Wave 2 Team 3: Identify `func_plat`, `func_door`, and `func_breakable`/`func_explosive`
  // submodels & exclude their faces from static worldspawn batches so moving/shattering brushes
  // never leave frozen ghost duplicates!
  const platModelIndices = extractFuncPlatModelIndices(map);
  const doorModelIndices = extractFuncDoorModelIndices(map);
  const breakableModelIndices = extractFuncBreakableModelIndices(map);

  const allDynamicModelIndices = new Set<number>();
  for (const idx of platModelIndices) allDynamicModelIndices.add(idx);
  for (const idx of doorModelIndices) allDynamicModelIndices.add(idx);
  for (const idx of breakableModelIndices) allDynamicModelIndices.add(idx);

  const { facesByModel: dynamicFacesByModel, excludedFaceIndices } =
    resolveDynamicSubmodelFaceIndices(map, allDynamicModelIndices);

  const platEntityByModel = new Map<number, BspEntity>();
  const doorEntityByModel = new Map<number, BspEntity>();
  const breakableEntityByModel = new Map<number, BspEntity>();
  if (allDynamicModelIndices.size > 0 && Array.isArray(map.entities)) {
    for (let i = 0; i < map.entities.length; i++) {
      const ent = map.entities[i];
      if (!ent || !ent.classname) continue;
      const cn = ent.classname.toLowerCase();
      const mIdx = resolveEntityModelIndex(ent);
      if (mIdx === undefined || !allDynamicModelIndices.has(mIdx)) continue;
      if (FUNC_PLAT_CLASSES.has(cn) && !platEntityByModel.has(mIdx)) {
        platEntityByModel.set(mIdx, ent);
      } else if (FUNC_DOOR_CLASSES.has(cn) && !doorEntityByModel.has(mIdx)) {
        doorEntityByModel.set(mIdx, ent);
      } else if (FUNC_BREAKABLE_CLASSES.has(cn) && !breakableEntityByModel.has(mIdx)) {
        breakableEntityByModel.set(mIdx, ent);
      }
    }
  }

  interface FaceBucket {
    texName: string;
    faces: BspFace[];
    isReflectivePlane: boolean;
  }

  const buckets = new Map<string, FaceBucket>();
  for (let i = 0; i < map.faces.length; i++) {
    if (excludedFaceIndices.has(i)) continue;
    const f = map.faces[i];
    const texName = f.texture || 'default';
    const isReflectivePlane = reflectiveFaceSet !== null && reflectiveFaceSet.has(i);
    const bucketKey = isReflectivePlane ? `${texName}\0reflective` : texName;
    let bucket = buckets.get(bucketKey);
    if (!bucket) {
      bucket = { texName, faces: [], isReflectivePlane };
      buckets.set(bucketKey, bucket);
    }
    bucket.faces.push(f);
  }

  // Estimate primary ground elevation from spawns (fallback to map mins) for subtle floor-contact AO
  let floorY = map.bounds.mins[2] * Q2_TO_M;
  if (map.spawns.length > 0) {
    let minSpawnFeetZ = Infinity;
    for (let i = 0; i < map.spawns.length; i++) {
      const feetZ = map.spawns[i].origin[2] - 32;
      if (feetZ < minSpawnFeetZ) minSpawnFeetZ = feetZ;
    }
    if (Number.isFinite(minSpawnFeetZ)) {
      floorY = minSpawnFeetZ * Q2_TO_M;
    }
  }

  // Directional sun vector in Three.js Y-up space for subtle baked radiosity contrast
  let sunX = 0.56;
  let sunY = 0.72;
  let sunZ = 0.41;
  if (map.sunDir) {
    const sLen = Math.hypot(map.sunDir[0], map.sunDir[2], -map.sunDir[1]) || 1;
    sunX = map.sunDir[0] / sLen;
    sunY = Math.max(0.35, map.sunDir[2] / sLen);
    sunZ = -map.sunDir[1] / sLen;
  }

  const usePball = map.source === 'bsp';
  const streamPromises: Promise<void>[] = [];
  const updatedMaterials = new Set<THREE.Material>();
  let drawCalls = 0;
  let totalTris = 0;
  let totalUniqueVerts = 0;
  let totalRawVerts = 0;

  const buildBucketMesh = (
    bucket: FaceBucket,
    targetParent: THREE.Group,
    isStaticWorld: boolean,
    dynamicKind: DynamicSubmodelKind = 'plat',
  ): void => {
    const { texName, faces, isReflectivePlane } = bucket;
    const loaded = loader.getStreamingMaterial(texName, matLookup, usePball);
    streamPromises.push(loaded.streamingDone);

    // Wire per-map Lump 7 + companion directional lightmap atlas once per shared material
    if (!updatedMaterials.has(loaded.material)) {
      updatedMaterials.add(loaded.material);
      updateWorldMaterialMaps(loaded.material, {
        lightMap: atlas ? atlas.texture : null,
        lightMapIntensity: atlas ? 1.0 : 0.0,
        dirLightMap: dirLightmapTexture,
      });
    }

    const invW = 1 / Math.max(16, loaded.texWidth);
    const invH = 1 / Math.max(16, loaded.texHeight);

    let triCount = 0;
    let maxVerts = 0;
    for (let fi = 0; fi < faces.length; fi++) {
      const n = faces[fi].vertices.length;
      if (n >= 3) {
        triCount += n - 2;
        maxVerts += n;
      }
    }
    if (triCount === 0) return;

    // Preallocate worst-case scratch arrays, then slice to exact deduplicated count
    const posBuf = new Float32Array(maxVerts * 3);
    const normBuf = new Float32Array(maxVerts * 3);
    const uvBuf = new Float32Array(maxVerts * 2);
    const uv2Buf = new Float32Array(maxVerts * 2);
    const colBuf = new Float32Array(maxVerts * 3);
    const indexList = new Uint32Array(triCount * 3);
    const vertMap = new Map<string, number>();

    let uniqueCount = 0;
    let idxOff = 0;

    const getOrAddVertex = (
      vx: number,
      vy: number,
      vz: number,
      nx: number,
      ny: number,
      nz: number,
      u: number,
      v: number,
      lmU: number,
      lmV: number,
      isLightFace: boolean,
      hasBakedLm: boolean,
    ): number => {
      // Compute crisp architectural hemisphere + floor-contact AO (full strength on unlit/builtin;
      // gentle complementary grounding on Lump 7 lightmapped faces so corners stay sharp & bright!)
      let r: number;
      let g: number;
      let b: number;
      if (isLightFace) {
        r = 1.05;
        g = 1.04;
        b = 1.01;
      } else {
        const sunDot = nx * sunX + ny * sunY + nz * sunZ;
        const hAbove = vy - floorY;
        let groundAo = 1.0;
        if (Math.abs(ny) < 0.45 && hAbove > -0.15 && hAbove < 0.85) {
          const t = Math.max(0, Math.min(1, hAbove / 0.85));
          groundAo = hasBakedLm ? 0.94 + 0.06 * t * t : 0.87 + 0.13 * t * t;
        }

        if (hasBakedLm) {
          // Baked Lump 7 carries primary shadows & radiosity; vertex color adds subtle plane separation
          const hemi = 0.94 + 0.06 * (ny * 0.5 + 0.5);
          const dirBoost = 0.97 + 0.04 * (sunDot * 0.5 + 0.5);
          const luma = Math.max(0.89, Math.min(1.03, hemi * dirBoost * groundAo));
          const warmth = Math.max(0, sunDot) * 0.014;
          const cool = Math.max(0, -ny) * 0.016;
          r = luma * (1.0 + warmth - cool * 0.5);
          g = luma * (1.0 + warmth * 0.35);
          b = luma * (1.0 - warmth * 0.4 + cool);
        } else {
          const hemi = 0.86 + 0.14 * (ny * 0.5 + 0.5);
          const dirBoost = 0.94 + 0.09 * (sunDot * 0.5 + 0.5);
          const luma = Math.max(0.78, Math.min(1.04, hemi * dirBoost * groundAo));
          const warmth = Math.max(0, sunDot) * 0.025;
          const cool = Math.max(0, -ny) * 0.03;
          r = luma * (1.0 + warmth - cool * 0.6);
          g = luma * (1.0 + warmth * 0.4);
          b = luma * (1.0 - warmth * 0.5 + cool);
        }
      }

      // Include quantized lightmap UV in dedup key so adjacent faces never bleed atlas slots!
      const key =
        `${Math.round(vx * 512)},${Math.round(vy * 512)},${Math.round(vz * 512)}|` +
        `${Math.round(nx * 127)},${Math.round(ny * 127)},${Math.round(nz * 127)}|` +
        `${Math.round(u * 2048)},${Math.round(v * 2048)}|` +
        `${Math.round(lmU * 8192)},${Math.round(lmV * 8192)}|` +
        `${Math.round((r + g + b) * 40)}`;

      const existing = vertMap.get(key);
      if (existing !== undefined) return existing;

      const id = uniqueCount++;
      vertMap.set(key, id);
      const p3 = id * 3;
      const p2 = id * 2;
      posBuf[p3] = vx;
      posBuf[p3 + 1] = vy;
      posBuf[p3 + 2] = vz;
      normBuf[p3] = nx;
      normBuf[p3 + 1] = ny;
      normBuf[p3 + 2] = nz;
      uvBuf[p2] = u;
      uvBuf[p2 + 1] = v;
      uv2Buf[p2] = lmU;
      uv2Buf[p2 + 1] = lmV;
      colBuf[p3] = r;
      colBuf[p3 + 1] = g;
      colBuf[p3 + 2] = b;
      return id;
    };

    for (let fi = 0; fi < faces.length; fi++) {
      const face = faces[fi];
      const verts = face.vertices;
      const fUvs = face.uvs;
      const nVerts = verts.length;
      if (nVerts < 3) continue;

      const isLightFace = (face.surfaceFlags & SURF_LIGHT) !== 0;
      const lmSlot = atlas?.slots.get(face);
      const lmMin = face.lightmapMin;
      const hasBakedLm = Boolean(lmSlot && lmMin);

      const computeLmUv = (rawU: number, rawV: number): [number, number] => {
        if (!lmSlot || !lmMin) return [fallbackLmCoord, fallbackLmCoord];
        const localS = Math.max(0.5, Math.min(lmSlot.w - 0.5, (rawU - lmMin[0] * 16) / 16 + 0.5));
        const localT = Math.max(0.5, Math.min(lmSlot.h - 0.5, (rawV - lmMin[1] * 16) / 16 + 0.5));
        return [
          (lmSlot.x + 1 + localS) * invAtlasSize,
          (lmSlot.y + 1 + localT) * invAtlasSize,
        ];
      };

      // Normal in Three.js Y-up space (pure scalar — zero allocations!)
      const nLen = Math.hypot(face.normal[0], face.normal[2], -face.normal[1]) || 1;
      const nx = face.normal[0] / nLen;
      const ny = face.normal[2] / nLen;
      const nz = -face.normal[1] / nLen;

      const v0x = verts[0][0] * Q2_TO_M;
      const v0y = verts[0][2] * Q2_TO_M;
      const v0z = -verts[0][1] * Q2_TO_M;
      const [lm0U, lm0V] = computeLmUv(fUvs[0][0], fUvs[0][1]);
      const i0 = getOrAddVertex(
        v0x,
        v0y,
        v0z,
        nx,
        ny,
        nz,
        fUvs[0][0] * invW,
        1 - fUvs[0][1] * invH,
        lm0U,
        lm0V,
        isLightFace,
        hasBakedLm,
      );

      // Register remaining polygon vertices once per face (eliminates fan-center duplication!)
      const [lm1U, lm1V] = computeLmUv(fUvs[1][0], fUvs[1][1]);
      let prevIdx = getOrAddVertex(
        verts[1][0] * Q2_TO_M,
        verts[1][2] * Q2_TO_M,
        -verts[1][1] * Q2_TO_M,
        nx,
        ny,
        nz,
        fUvs[1][0] * invW,
        1 - fUvs[1][1] * invH,
        lm1U,
        lm1V,
        isLightFace,
        hasBakedLm,
      );
      let prevX = verts[1][0] * Q2_TO_M;
      let prevY = verts[1][2] * Q2_TO_M;
      let prevZ = -verts[1][1] * Q2_TO_M;

      for (let i = 1; i < nVerts - 1; i++) {
        const v2x = verts[i + 1][0] * Q2_TO_M;
        const v2y = verts[i + 1][2] * Q2_TO_M;
        const v2z = -verts[i + 1][1] * Q2_TO_M;
        const [lm2U, lm2V] = computeLmUv(fUvs[i + 1][0], fUvs[i + 1][1]);
        const i2 = getOrAddVertex(
          v2x,
          v2y,
          v2z,
          nx,
          ny,
          nz,
          fUvs[i + 1][0] * invW,
          1 - fUvs[i + 1][1] * invH,
          lm2U,
          lm2V,
          isLightFace,
          hasBakedLm,
        );

        const e1x = prevX - v0x;
        const e1y = prevY - v0y;
        const e1z = prevZ - v0z;
        const e2x = v2x - v0x;
        const e2y = v2y - v0y;
        const e2z = v2z - v0z;
        const cx = e1y * e2z - e1z * e2y;
        const cy = e1z * e2x - e1x * e2z;
        const cz = e1x * e2y - e1y * e2x;
        const flip = cx * nx + cy * ny + cz * nz < 0;

        indexList[idxOff] = i0;
        if (!flip) {
          indexList[idxOff + 1] = prevIdx;
          indexList[idxOff + 2] = i2;
        } else {
          indexList[idxOff + 1] = i2;
          indexList[idxOff + 2] = prevIdx;
        }
        idxOff += 3;

        prevIdx = i2;
        prevX = v2x;
        prevY = v2y;
        prevZ = v2z;
      }
    }

    // Compact tightly-fitted typed arrays (minimal VRAM footprint!)
    const positions = posBuf.slice(0, uniqueCount * 3);
    const normals = normBuf.slice(0, uniqueCount * 3);
    const uvs = uvBuf.slice(0, uniqueCount * 2);
    const uv2s = uv2Buf.slice(0, uniqueCount * 2);
    const colors = colBuf.slice(0, uniqueCount * 3);

    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geom.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
    geom.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    // Expose lightmap UVs on BOTH `uv1` (Three.js r151+ `uv(1)` / channel 1) and `uv2` (classic alias)
    const lmUvAttr = new THREE.BufferAttribute(uv2s, 2);
    geom.setAttribute('uv1', lmUvAttr);
    geom.setAttribute('uv2', lmUvAttr);
    geom.setAttribute('color', new THREE.BufferAttribute(colors, 3));

    if (uniqueCount <= 65535) {
      const idx16 = new Uint16Array(idxOff);
      for (let i = 0; i < idxOff; i++) idx16[i] = indexList[i];
      geom.setIndex(new THREE.BufferAttribute(idx16, 1));
    } else {
      geom.setIndex(new THREE.BufferAttribute(indexList.slice(0, idxOff), 1));
    }

    geom.computeBoundingBox();
    geom.computeBoundingSphere();

    const normTex = texName.replace(/\\/g, '/').toLowerCase();
    const mesh = new THREE.Mesh(geom, loaded.material);
    mesh.name =
      isStaticWorld && isReflectivePlane && reflectivePlane
        ? `${texName}__${reflectivePlane.kind}_plane`
        : texName;
    mesh.userData.dp3TexName = normTex;
    if (isStaticWorld) {
      mesh.userData.dp3StaticBsp = true;
      if (isReflectivePlane && reflectivePlane) {
        mesh.userData.dp3ReflectiveSurface = reflectivePlane.kind;
      } else if (reflectiveTexSet?.has(normTex)) {
        // Non-plane vertical/waterfall faces sharing a reflective texture must stay on worldMaterial
        mesh.userData.dp3NoReflectiveOverride = true;
      }
    } else {
      if (dynamicKind === 'plat') mesh.userData.dp3FuncPlat = true;
      else if (dynamicKind === 'door') mesh.userData.dp3FuncDoor = true;
      else mesh.userData.dp3FuncBreakable = true;
      mesh.userData.dp3NoReflectiveOverride = true;
    }
    // Dynamic doors/breakables skip static shadow casting so baked 2K shadows never freeze closed!
    mesh.castShadow = isStaticWorld || dynamicKind === 'plat';
    mesh.receiveShadow = true;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    targetParent.add(mesh);

    drawCalls++;
    totalTris += triCount;
    totalUniqueVerts += uniqueCount;
    totalRawVerts += triCount * 3;
  };

  for (const bucket of buckets.values()) {
    buildBucketMesh(bucket, group, true);
  }

  // Helper for assembling a dynamic brush submodel group (`func_plat`, `func_door`, `func_breakable`)
  const fallbackTexCache = new Map<DynamicSubmodelKind, string>();
  const buildDynamicGroup = (
    modelIndex: number,
    kind: DynamicSubmodelKind,
    ent: BspEntity | undefined,
    explicitTexture?: string,
  ): THREE.Group => {
    const dynGroup = new THREE.Group();
    dynGroup.name = `func_${kind}_${modelIndex}`;
    dynGroup.matrixAutoUpdate = true;
    dynGroup.userData.dp3ModelIndex = modelIndex;
    dynGroup.userData.dp3NoReflectiveOverride = true;
    if (kind === 'plat') dynGroup.userData.dp3FuncPlat = true;
    else if (kind === 'door') dynGroup.userData.dp3FuncDoor = true;
    else dynGroup.userData.dp3FuncBreakable = true;
    if (ent) dynGroup.userData.dp3Entity = ent;

    const sub = findSubModel(map, modelIndex);
    if (sub) {
      dynGroup.userData.dp3SubModel = sub;
      dynGroup.userData.dp3BoundsQ2 = {
        mins: [sub.mins[0], sub.mins[1], sub.mins[2]] as Vec3,
        maxs: [sub.maxs[0], sub.maxs[1], sub.maxs[2]] as Vec3,
      };
    }

    const faceIndices = dynamicFacesByModel.get(modelIndex);
    let dynFaces: BspFace[] = [];
    if (faceIndices && faceIndices.length > 0) {
      dynFaces = new Array<BspFace>(faceIndices.length);
      for (let i = 0; i < faceIndices.length; i++) {
        dynFaces[i] = map.faces[faceIndices[i]];
      }
    } else if (sub) {
      let fbTex = explicitTexture && explicitTexture.trim() ? explicitTexture.trim() : undefined;
      if (!fbTex) {
        fbTex = fallbackTexCache.get(kind);
        if (fbTex === undefined) {
          fbTex = selectDynamicSubmodelFallbackTexture(map, kind, ent);
          fallbackTexCache.set(kind, fbTex);
        }
      }
      dynFaces = synthesizePlatBoxFaces(sub, ent, fbTex);
    }

    if (dynFaces.length > 0) {
      const dynBuckets = new Map<string, FaceBucket>();
      for (let i = 0; i < dynFaces.length; i++) {
        const f = dynFaces[i];
        const texName = f.texture || 'default';
        let b = dynBuckets.get(texName);
        if (!b) {
          b = { texName, faces: [], isReflectivePlane: false };
          dynBuckets.set(texName, b);
        }
        b.faces.push(f);
      }
      for (const b of dynBuckets.values()) {
        buildBucketMesh(b, dynGroup, false, kind);
      }
    }

    return dynGroup;
  };

  // Build moving `func_plat` elevator groups with identical PBR materials + Lump 7 lightmaps
  const platMeshes = new Map<number, THREE.Group>();
  for (const modelIndex of platModelIndices) {
    const sub = findSubModel(map, modelIndex);
    const ent = platEntityByModel.get(modelIndex);
    const platGroup = buildDynamicGroup(modelIndex, 'plat', ent);

    // Place each `func_plat` at its Q2 default bottom resting position before first snapshot arrives
    const defaultHeight = computePlatDefaultHeight(ent, sub);
    platGroup.position.y = -defaultHeight * Q2_TO_M;
    platGroup.updateMatrix();
    group.add(platGroup);
    platMeshes.set(modelIndex, platGroup);
  }

  // Build sliding `func_door` submodel groups (driven smoothly by `WorldEntitiesVfxSystem.syncDoors`)
  const doorMetaByModel = new Map<number, NonNullable<BspMapData['doors']>[number]>();
  if (Array.isArray(map.doors)) {
    for (let i = 0; i < map.doors.length; i++) {
      doorMetaByModel.set(map.doors[i].modelIndex, map.doors[i]);
    }
  }
  const doorMeshes = new Map<number, THREE.Group>();
  for (const modelIndex of doorModelIndices) {
    if (platMeshes.has(modelIndex)) continue;
    const ent = doorEntityByModel.get(modelIndex);
    const doorGroup = buildDynamicGroup(modelIndex, 'door', ent);
    const meta = doorMetaByModel.get(modelIndex);
    if (meta) {
      doorGroup.userData.dp3DoorMeta = meta;
      doorGroup.userData.dp3BoundsQ2 = {
        mins: [meta.mins[0], meta.mins[1], meta.mins[2]] as Vec3,
        maxs: [meta.maxs[0], meta.maxs[1], meta.maxs[2]] as Vec3,
      };
    }
    doorGroup.updateMatrix();
    group.add(doorGroup);
    doorMeshes.set(modelIndex, doorGroup);
  }

  // Build shattering `func_breakable` / `func_explosive` submodel groups
  const breakMetaByModel = new Map<number, NonNullable<BspMapData['breakables']>[number]>();
  if (Array.isArray(map.breakables)) {
    for (let i = 0; i < map.breakables.length; i++) {
      breakMetaByModel.set(map.breakables[i].modelIndex, map.breakables[i]);
    }
  }
  const breakableMeshes = new Map<number, THREE.Group>();
  for (const modelIndex of breakableModelIndices) {
    if (platMeshes.has(modelIndex) || doorMeshes.has(modelIndex)) continue;
    const ent = breakableEntityByModel.get(modelIndex);
    const meta = breakMetaByModel.get(modelIndex);
    const breakGroup = buildDynamicGroup(modelIndex, 'breakable', ent, meta?.texture);
    if (meta) {
      breakGroup.userData.dp3BreakableMeta = meta;
      breakGroup.userData.dp3BoundsQ2 = {
        mins: [meta.mins[0], meta.mins[1], meta.mins[2]] as Vec3,
        maxs: [meta.maxs[0], meta.maxs[1], meta.maxs[2]] as Vec3,
      };
    }
    breakGroup.updateMatrix();
    group.add(breakGroup);
    breakableMeshes.set(modelIndex, breakGroup);
  }

  const updatePlats = (plats: readonly PlatSnapshot[] | undefined): void => {
    if (!plats || plats.length === 0 || platMeshes.size === 0) return;
    for (let i = 0; i < plats.length; i++) {
      const plat = plats[i];
      const platGroup = platMeshes.get(plat.modelIndex);
      if (!platGroup) continue;
      const targetY = plat.zOffset * Q2_TO_M;
      if (Math.abs(platGroup.position.y - targetY) > 1e-6) {
        platGroup.position.y = targetY;
      }
    }
  };

  return {
    group,
    streamingDone: Promise.all(streamPromises).then(() => undefined),
    streamingPromises: streamPromises,
    streamingTextureCount: streamPromises.length,
    drawCalls,
    triangles: totalTris,
    uniqueVertices: totalUniqueVerts,
    rawVertices: totalRawVerts,
    lightmapAtlasSize: atlas?.size ?? 0,
    lightmapPackedFaces: atlas?.packedCount ?? 0,
    lightmapAtlas: atlas
      ? {
          texture: atlas.texture,
          size: atlas.size,
          slots: atlas.slots,
        }
      : undefined,
    dirLightmapTexture,
    actorIrradiance,
    platMeshes,
    doorMeshes,
    breakableMeshes,
    updatePlats,
  };
}

// Backward-compatible async signature
export async function buildBspSceneGroup(
  map: BspMapData,
  loader: PballAssetLoader,
  matLookup: Record<string, BspMaterialDef>,
): Promise<THREE.Group> {
  const built = buildBspSceneInstant(map, loader, matLookup);
  return built.group;
}
