import {
  SURF_TRANS33,
  SURF_TRANS66,
  type BreakableMaterial,
  type BspEntity,
  type BspMapData,
  type TeamColor,
  type Vec3,
} from '@dp3/bsp';
import { PLAYER_DUCK_MAXS, PLAYER_MINS, PLAYER_STAND_MAXS, PM_GRAVITY } from './pmove.js';
import type {
  BreakableShatterEvent,
  BreakableSnapshot,
  DoorSnapshot,
  DoorState,
} from './protocol.js';

export type SplatSurface =
  | 'default'
  | 'barrel'
  | 'brick'
  | 'dirt'
  | 'grass'
  | 'metal_thick'
  | 'metal_thin'
  | 'wood_plank'
  | 'wood_solid';

export const SPLAT_SURFACE_LIST: readonly SplatSurface[] = [
  'default',
  'barrel',
  'brick',
  'dirt',
  'grass',
  'metal_thick',
  'metal_thin',
  'wood_plank',
  'wood_solid',
];

export interface PlatColliderBox {
  id: string;
  mins: Vec3;
  maxs: Vec3;
  velocityZ: number;
  velocityX?: number;
  velocityY?: number;
}

export interface SimFuncDoor {
  id: string;
  modelIndex: number;
  closedMins: Vec3;
  closedMaxs: Vec3;
  trigMins: Vec3;
  trigMaxs: Vec3;
  moveDir: Vec3;
  travelDist: number;
  speed: number;
  waitMs: number;
  startOpen: boolean;
  travelPos: number;
  velX: number;
  velY: number;
  velZ: number;
  state: DoorState;
  waitUntilMs: number;
}

export interface SimBreakable {
  id: string;
  modelIndex: number;
  mins: Vec3;
  maxs: Vec3;
  origin: Vec3;
  health: number;
  maxHealth: number;
  broken: boolean;
  material: BreakableMaterial;
}

export interface BreakableRaycastHit {
  breakableId: string;
  fraction: number;
  hitPos: Vec3;
  normal: Vec3;
}

export type PlatState = 'bottom' | 'up' | 'top' | 'down';

export interface PlatSnapshot {
  id: string;
  modelIndex: number;
  origin: Vec3;
  mins: Vec3;
  maxs: Vec3;
  zOffset: number;
  state: PlatState;
}

export interface DynamicPlayerRef {
  id: string;
  alive: boolean;
  origin: Vec3;
  velocity: Vec3;
  ducked: boolean;
  onGround: boolean;
}

export interface TriggerApplyResult {
  pushed: boolean;
  hurt: boolean;
  hurtDmg: number;
}

const DEG2RAD = Math.PI / 180;
const SV_MAXVELOCITY = 2000; // Q2 g_phys.c SV_CheckVelocity bound
const PUSH_FLAG_ONCE = 1; // Q2 g_trigger.c PUSH_ONCE
const HURT_FLAG_START_OFF = 1; // Q2 g_trigger.c trigger_hurt START_OFF
const HURT_FLAG_SLOW = 16; // Q2 g_trigger.c trigger_hurt SLOW (1s vs 0.1s)
const PLAT_FLAG_LOW_TRIGGER = 1; // Q2 g_func.c PLAT_LOW_TRIGGER
const DEFAULT_PUSH_SPEED = 1000; // Q2 g_trigger.c SP_trigger_push default
const DEFAULT_HURT_DMG = 5; // Q2 g_trigger.c SP_trigger_hurt default
const DEFAULT_PLAT_SPEED = 200; // Q2 g_func.c SP_func_plat (20 * 10Hz = 200 u/s)
const DEFAULT_PLAT_LIP = 8; // Q2 g_func.c SP_func_plat st.lip default
const DEFAULT_PLAT_WAIT_MS = 3000; // Q2 g_func.c plat_hit_top (3 * BASE_FRAMERATE)
const DEFAULT_DOOR_SPEED = 100; // Q2 g_func.c SP_func_door default
const DEFAULT_DOOR_LIP = 8; // Q2 g_func.c SP_func_door st.lip default
const DEFAULT_DOOR_WAIT_MS = 3000; // Q2 g_func.c SP_func_door default wait (3s)
const DOOR_TRIGGER_PAD_XY = 56; // 56u proximity trigger around closed door bounds
const DOOR_TRIGGER_PAD_Z = 24;
const DOOR_BLOCK_EPS = 0.5;
const MIN_PLAT_HEIGHT = 16;
const MIN_DOOR_TRAVEL = 8;
const PLAT_STAND_EPS = 0.0625; // > DIST_EPSILON (0.03125) so riders never snag startsolid

const FACE_INDEX_PAD = 8;
const MAX_FACE_PLANE_DIST = 12;
const MAX_FACE_AABB_DIST_SQ = 64; // 8^2
const MAX_GRID_CELLS = 65536;

const NO_TRIGGER_RESULT: TriggerApplyResult = Object.freeze({
  pushed: false,
  hurt: false,
  hurtDmg: 0,
});

const SPLAT_SURFACE_TO_INDEX: Readonly<Record<SplatSurface, number>> = {
  default: 0,
  barrel: 1,
  brick: 2,
  dirt: 3,
  grass: 4,
  metal_thick: 5,
  metal_thin: 6,
  wood_plank: 7,
  wood_solid: 8,
};

/**
 * Maps a Quake 2 / DP2 BSP texture path + surface flags to a Codex SoundEngine
 * `SplatSurface` material (1:1 parity with `apps/client/src/audio/soundBank.ts`).
 */
export function splatSurfaceForTextureName(texture: string, surfaceFlags = 0): SplatSurface {
  const transparency = surfaceFlags & (SURF_TRANS33 | SURF_TRANS66);
  if (transparency === SURF_TRANS33 || transparency === SURF_TRANS66) return 'brick';
  const normalized = texture.includes('\\') ? texture.replace(/\\/g, '/') : texture;
  const name = normalized.slice(normalized.lastIndexOf('/') + 1).toLowerCase();
  if (/snow|w_metal1/.test(name)) return 'dirt';
  if (/br[lt]|barrel|fuel|drum/.test(name)) return 'barrel';
  if (/^sew1_5$|concr|city5_3|cement/.test(name)) return 'default';
  if (/^(metal4_[678]|metal2|ut_rustedmetal1)$|tread|doorp1|green-door|acside|actop/.test(name)) {
    return 'metal_thin';
  }
  if (/met|jail|sew|grate|chain/.test(name)) return 'metal_thick';
  if (name === 'uwall1_3') return 'wood_solid';
  if (
    /door|azwall|_wood|box|woodfl|graywood|crate|^(wizwood1_[4-8]|wood1_3|woodp1_1|wood5b)$/.test(
      name,
    )
  ) {
    return 'wood_plank';
  }
  if (/arrow/.test(name)) return 'wood_solid';
  if (/_lt|glass|lit|light/.test(name)) return 'brick';
  if (/bark|logs|roof/.test(name)) return 'wood_solid';
  if (/bri[ck]|tile|wwall|city/.test(name)) return 'brick';
  if (/cliff|ground1_8|wgrnd1_08|rock|stone|marb/.test(name)) return 'default';
  if (/dung|ksplat|wood/.test(name)) return 'wood_solid';
  if (/grass1_8|grassp[23]|grave01_1|dirt/.test(name)) return 'dirt';
  if (/gras|ground|hay|jungle|swamp|wgrnd1_6/.test(name)) return 'grass';
  return name.includes('sand') && !name.includes('grave') ? 'dirt' : 'default';
}

/**
 * Packed SoA + 2D CSR spatial grid over `BspMapData.faces` for O(small bucket),
 * zero-allocation wall surface material lookups on projectile impacts.
 */
export class MapSurfaceIndex {
  private readonly numFaces: number;
  // Packed [minX, minY, minZ, maxX, maxY, maxZ] per face
  private readonly faceBounds: Float32Array;
  // Packed [nx, ny, nz, dist] per face
  private readonly facePlanes: Float32Array;
  // Pre-resolved SPLAT_SURFACE_LIST index per face
  private readonly faceSurface: Uint8Array;

  private readonly cellSize: number;
  private readonly gridMinX: number;
  private readonly gridMinY: number;
  private readonly gridW: number;
  private readonly gridH: number;
  private readonly cellStart: Int32Array;
  private readonly cellFaces: Int32Array;

  constructor(map: BspMapData) {
    const rawFaces = map.faces;
    const rawCount = rawFaces.length;
    const bounds = new Float32Array(rawCount * 6);
    const planes = new Float32Array(rawCount * 4);
    const surfaces = new Uint8Array(rawCount);

    let count = 0;
    let worldMinX = Infinity;
    let worldMinY = Infinity;
    let worldMaxX = -Infinity;
    let worldMaxY = -Infinity;

    for (let i = 0; i < rawCount; i++) {
      const face = rawFaces[i];
      const verts = face.vertices;
      if (!verts || verts.length < 3) continue;

      let nx = face.normal[0];
      let ny = face.normal[1];
      let nz = face.normal[2];
      let nLen = Math.hypot(nx, ny, nz);
      if (nLen < 1e-5) {
        const v0 = verts[0];
        const v1 = verts[1];
        const v2 = verts[2];
        const ax = v1[0] - v0[0];
        const ay = v1[1] - v0[1];
        const az = v1[2] - v0[2];
        const bx = v2[0] - v0[0];
        const by = v2[1] - v0[1];
        const bz = v2[2] - v0[2];
        nx = ay * bz - az * by;
        ny = az * bx - ax * bz;
        nz = ax * by - ay * bx;
        nLen = Math.hypot(nx, ny, nz);
        if (nLen < 1e-5) continue;
      }
      nx /= nLen;
      ny /= nLen;
      nz /= nLen;

      let minX = Infinity;
      let minY = Infinity;
      let minZ = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      let maxZ = -Infinity;
      for (let v = 0; v < verts.length; v++) {
        const p = verts[v];
        if (p[0] < minX) minX = p[0];
        if (p[0] > maxX) maxX = p[0];
        if (p[1] < minY) minY = p[1];
        if (p[1] > maxY) maxY = p[1];
        if (p[2] < minZ) minZ = p[2];
        if (p[2] > maxZ) maxZ = p[2];
      }
      if (!Number.isFinite(minX) || !Number.isFinite(maxX)) continue;

      const v0 = verts[0];
      const dist = v0[0] * nx + v0[1] * ny + v0[2] * nz;

      const bo = count * 6;
      bounds[bo] = minX;
      bounds[bo + 1] = minY;
      bounds[bo + 2] = minZ;
      bounds[bo + 3] = maxX;
      bounds[bo + 4] = maxY;
      bounds[bo + 5] = maxZ;

      const po = count * 4;
      planes[po] = nx;
      planes[po + 1] = ny;
      planes[po + 2] = nz;
      planes[po + 3] = dist;

      const surface = splatSurfaceForTextureName(face.texture, face.surfaceFlags);
      surfaces[count] = SPLAT_SURFACE_TO_INDEX[surface];

      if (minX - FACE_INDEX_PAD < worldMinX) worldMinX = minX - FACE_INDEX_PAD;
      if (maxX + FACE_INDEX_PAD > worldMaxX) worldMaxX = maxX + FACE_INDEX_PAD;
      if (minY - FACE_INDEX_PAD < worldMinY) worldMinY = minY - FACE_INDEX_PAD;
      if (maxY + FACE_INDEX_PAD > worldMaxY) worldMaxY = maxY + FACE_INDEX_PAD;

      count++;
    }

    this.numFaces = count;
    this.faceBounds = count === rawCount ? bounds : bounds.subarray(0, count * 6);
    this.facePlanes = count === rawCount ? planes : planes.subarray(0, count * 4);
    this.faceSurface = count === rawCount ? surfaces : surfaces.subarray(0, count);

    if (count === 0 || !Number.isFinite(worldMinX)) {
      this.cellSize = 128;
      this.gridMinX = 0;
      this.gridMinY = 0;
      this.gridW = 1;
      this.gridH = 1;
      this.cellStart = new Int32Array(2);
      this.cellFaces = new Int32Array(0);
      return;
    }

    // Clamp pathological outliers to map bounds + margin while respecting all valid faces
    const boundMinX = map.bounds.mins[0] - 512;
    const boundMaxX = map.bounds.maxs[0] + 512;
    const boundMinY = map.bounds.mins[1] - 512;
    const boundMaxY = map.bounds.maxs[1] + 512;
    const clampedMinX = Math.max(worldMinX, boundMinX);
    const clampedMaxX = Math.min(worldMaxX, boundMaxX);
    const clampedMinY = Math.max(worldMinY, boundMinY);
    const clampedMaxY = Math.min(worldMaxY, boundMaxY);
    const useMinX = clampedMinX <= clampedMaxX ? clampedMinX : worldMinX;
    const useMaxX = clampedMinX <= clampedMaxX ? clampedMaxX : worldMaxX;
    const useMinY = clampedMinY <= clampedMaxY ? clampedMinY : worldMinY;
    const useMaxY = clampedMinY <= clampedMaxY ? clampedMaxY : worldMaxY;

    let cellSize = 128;
    let gMinX = Math.floor(useMinX / cellSize);
    let gMaxX = Math.floor(useMaxX / cellSize);
    let gMinY = Math.floor(useMinY / cellSize);
    let gMaxY = Math.floor(useMaxY / cellSize);
    while ((gMaxX - gMinX + 1) * (gMaxY - gMinY + 1) > MAX_GRID_CELLS && cellSize < 2048) {
      cellSize *= 2;
      gMinX = Math.floor(useMinX / cellSize);
      gMaxX = Math.floor(useMaxX / cellSize);
      gMinY = Math.floor(useMinY / cellSize);
      gMaxY = Math.floor(useMaxY / cellSize);
    }

    this.cellSize = cellSize;
    this.gridMinX = gMinX;
    this.gridMinY = gMinY;
    this.gridW = Math.max(1, gMaxX - gMinX + 1);
    this.gridH = Math.max(1, gMaxY - gMinY + 1);

    const numCells = this.gridW * this.gridH;
    const cellCounts = new Int32Array(numCells);
    const invCell = 1 / cellSize;

    // Pass 1: count padded face overlaps per cell
    for (let f = 0; f < count; f++) {
      const bo = f * 6;
      const minGX = Math.max(0, Math.floor((bounds[bo] - FACE_INDEX_PAD) * invCell) - gMinX);
      const maxGX = Math.min(
        this.gridW - 1,
        Math.floor((bounds[bo + 3] + FACE_INDEX_PAD) * invCell) - gMinX,
      );
      const minGY = Math.max(0, Math.floor((bounds[bo + 1] - FACE_INDEX_PAD) * invCell) - gMinY);
      const maxGY = Math.min(
        this.gridH - 1,
        Math.floor((bounds[bo + 4] + FACE_INDEX_PAD) * invCell) - gMinY,
      );
      if (minGX > maxGX || minGY > maxGY) continue;
      for (let gy = minGY; gy <= maxGY; gy++) {
        const rowOff = gy * this.gridW;
        for (let gx = minGX; gx <= maxGX; gx++) {
          cellCounts[rowOff + gx]++;
        }
      }
    }

    // Prefix sum -> CSR cellStart
    this.cellStart = new Int32Array(numCells + 1);
    let totalEntries = 0;
    for (let c = 0; c < numCells; c++) {
      this.cellStart[c] = totalEntries;
      totalEntries += cellCounts[c];
    }
    this.cellStart[numCells] = totalEntries;

    // Pass 2: scatter dense face indices
    this.cellFaces = new Int32Array(totalEntries);
    const writePtr = new Int32Array(this.cellStart.subarray(0, numCells));
    for (let f = 0; f < count; f++) {
      const bo = f * 6;
      const minGX = Math.max(0, Math.floor((bounds[bo] - FACE_INDEX_PAD) * invCell) - gMinX);
      const maxGX = Math.min(
        this.gridW - 1,
        Math.floor((bounds[bo + 3] + FACE_INDEX_PAD) * invCell) - gMinX,
      );
      const minGY = Math.max(0, Math.floor((bounds[bo + 1] - FACE_INDEX_PAD) * invCell) - gMinY);
      const maxGY = Math.min(
        this.gridH - 1,
        Math.floor((bounds[bo + 4] + FACE_INDEX_PAD) * invCell) - gMinY,
      );
      if (minGX > maxGX || minGY > maxGY) continue;
      for (let gy = minGY; gy <= maxGY; gy++) {
        const rowOff = gy * this.gridW;
        for (let gx = minGX; gx <= maxGX; gx++) {
          const ci = rowOff + gx;
          this.cellFaces[writePtr[ci]++] = f;
        }
      }
    }
  }

  /**
   * Zero-allocation O(small bucket) wall surface lookup for a splat impact point & normal.
   */
  lookup(hitPos: Vec3, normal: Vec3): SplatSurface {
    if (this.numFaces === 0) return 'default';

    const hx = hitPos[0];
    const hy = hitPos[1];
    const hz = hitPos[2];
    const gx = Math.floor(hx / this.cellSize) - this.gridMinX;
    const gy = Math.floor(hy / this.cellSize) - this.gridMinY;
    if (gx < 0 || gx >= this.gridW || gy < 0 || gy >= this.gridH) return 'default';

    let qnx = normal[0];
    let qny = normal[1];
    let qnz = normal[2];
    const qLen = Math.hypot(qnx, qny, qnz);
    const checkNormal = qLen > 1e-5;
    if (checkNormal) {
      qnx /= qLen;
      qny /= qLen;
      qnz /= qLen;
    }

    const ci = gy * this.gridW + gx;
    const start = this.cellStart[ci];
    const end = this.cellStart[ci + 1];
    if (start >= end) return 'default';

    const cellFaces = this.cellFaces;
    const planes = this.facePlanes;
    const bounds = this.faceBounds;
    const surfaces = this.faceSurface;

    let bestScore = Infinity;
    let bestSurfIdx = 0;
    let found = false;

    for (let k = start; k < end; k++) {
      const f = cellFaces[k];
      const po = f * 4;
      const fnx = planes[po];
      const fny = planes[po + 1];
      const fnz = planes[po + 2];

      let dot = 1;
      if (checkNormal) {
        dot = fnx * qnx + fny * qny + fnz * qnz;
        if (dot <= 0.5) continue;
      }

      const planeDist = Math.abs(hx * fnx + hy * fny + hz * fnz - planes[po + 3]);
      if (planeDist > MAX_FACE_PLANE_DIST) continue;

      const bo = f * 6;
      const dx = hx < bounds[bo] ? bounds[bo] - hx : hx > bounds[bo + 3] ? hx - bounds[bo + 3] : 0;
      const dy =
        hy < bounds[bo + 1] ? bounds[bo + 1] - hy : hy > bounds[bo + 4] ? hy - bounds[bo + 4] : 0;
      const dz =
        hz < bounds[bo + 2] ? bounds[bo + 2] - hz : hz > bounds[bo + 5] ? hz - bounds[bo + 5] : 0;
      const aabbDistSq = dx * dx + dy * dy + dz * dz;
      if (aabbDistSq > MAX_FACE_AABB_DIST_SQ) continue;

      const score = planeDist * planeDist * 4 + aabbDistSq + (1 - dot) * 16;
      if (score < bestScore) {
        bestScore = score;
        bestSurfIdx = surfaces[f];
        found = true;
      }
    }

    return found ? SPLAT_SURFACE_LIST[bestSurfIdx] : 'default';
  }
}

interface PushTriggerState {
  mins: Vec3;
  maxs: Vec3;
  launchVel: Vec3;
  pushOnce: boolean;
  consumed: boolean;
  overlappingDoorIndices: number[];
}

interface HurtTriggerState {
  mins: Vec3;
  maxs: Vec3;
  dmg: number;
  cooldownMs: number;
  startOff: boolean;
  lastHurtByPlayer: Map<string, number>;
}

interface PlatEntityState {
  id: string;
  modelIndex: number;
  topMins: Vec3;
  topMaxs: Vec3;
  trigMins: Vec3;
  trigMaxs: Vec3;
  height: number;
  speed: number;
  waitMs: number;
  lowTrigger: boolean;
  zOffset: number;
  velocityZ: number;
  state: PlatState;
  waitUntilMs: number;
}

function getProp(props: Record<string, string>, key: string): string | undefined {
  if (key in props) return props[key];
  const lower = key.toLowerCase();
  for (const k in props) {
    if (k.toLowerCase() === lower) return props[k];
  }
  return undefined;
}

function parseFiniteNum(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

function parseAnglesVec3(raw: string | undefined): Vec3 | undefined {
  if (!raw) return undefined;
  const parts = raw.trim().split(/\s+/);
  if (parts.length < 2) return undefined;
  const pitch = Number(parts[0]);
  const yaw = Number(parts[1]);
  const roll = parts.length >= 3 ? Number(parts[2]) : 0;
  if (!Number.isFinite(pitch) || !Number.isFinite(yaw) || !Number.isFinite(roll)) return undefined;
  return [pitch, yaw, roll];
}

function resolveModelIndex(entity: BspEntity): number | undefined {
  if (entity.modelIndex !== undefined) return entity.modelIndex;
  const raw = getProp(entity.properties, 'model');
  if (raw && raw.startsWith('*')) {
    const idx = Number(raw.slice(1));
    if (Number.isInteger(idx) && idx > 0) return idx;
  }
  return undefined;
}

function findSubModel(map: BspMapData, modelIndex: number) {
  const direct = map.submodels[modelIndex];
  if (direct && direct.index === modelIndex) return direct;
  for (let i = 0; i < map.submodels.length; i++) {
    if (map.submodels[i].index === modelIndex) return map.submodels[i];
  }
  return direct;
}

function resolveEntityAabb(
  map: BspMapData,
  entity: BspEntity,
  allowPointFallback: boolean,
): { mins: Vec3; maxs: Vec3 } | null {
  const modelIndex = resolveModelIndex(entity);
  if (modelIndex !== undefined) {
    const sub = findSubModel(map, modelIndex);
    if (sub) {
      const ox = (sub.origin[0] ?? 0) + (entity.origin?.[0] ?? 0);
      const oy = (sub.origin[1] ?? 0) + (entity.origin?.[1] ?? 0);
      const oz = (sub.origin[2] ?? 0) + (entity.origin?.[2] ?? 0);
      const minX = sub.mins[0] + ox;
      const minY = sub.mins[1] + oy;
      const minZ = sub.mins[2] + oz;
      const maxX = sub.maxs[0] + ox;
      const maxY = sub.maxs[1] + oy;
      const maxZ = sub.maxs[2] + oz;
      return {
        mins: [Math.min(minX, maxX), Math.min(minY, maxY), Math.min(minZ, maxZ)],
        maxs: [Math.max(minX, maxX), Math.max(minY, maxY), Math.max(minZ, maxZ)],
      };
    }
  }
  if (allowPointFallback && entity.origin) {
    const o = entity.origin;
    return {
      mins: [o[0] - 32, o[1] - 32, o[2] - 16],
      maxs: [o[0] + 32, o[1] + 32, o[2] + 32],
    };
  }
  return null;
}

/**
 * Resolves Q2/DP2 `G_SetMovedir` unit vector from entity `angles` / `angle`.
 * Q2 convention: `-1` => `[0,0,1]` (UP), `-2` => `[0,0,-1]` (DOWN),
 * `angles = "pitch yaw roll"` uses Q2 `AngleVectors` (`forward.z = -sin(pitch)`).
 */
function resolveMoveDir(entity: BspEntity, defaultDir: Vec3 = [0, 0, 1]): Vec3 {
  const angles = parseAnglesVec3(getProp(entity.properties, 'angles'));
  if (angles) {
    if (angles[0] === 0 && angles[1] === -1 && angles[2] === 0) return [0, 0, 1];
    if (angles[0] === 0 && angles[1] === -2 && angles[2] === 0) return [0, 0, -1];
    const pRad = angles[0] * DEG2RAD;
    const yRad = angles[1] * DEG2RAD;
    const cp = Math.cos(pRad);
    const sp = Math.sin(pRad);
    const cy = Math.cos(yRad);
    const sy = Math.sin(yRad);
    return [cp * cy, cp * sy, -sp];
  }

  const angle = entity.angle ?? parseFiniteNum(getProp(entity.properties, 'angle'));
  if (angle !== undefined) {
    if (angle === -1) return [0, 0, 1];
    if (angle === -2) return [0, 0, -1];
    const rad = angle * DEG2RAD;
    return [Math.cos(rad), Math.sin(rad), 0];
  }

  return defaultDir;
}

function inferBreakableMaterial(texture: string, materialHint?: string): BreakableMaterial {
  const s = `${texture} ${materialHint ?? ''}`.toLowerCase();
  if (/glass|window/.test(s)) return 'glass';
  if (/crate|box/.test(s)) return 'crate';
  if (/wood|plank|barrel/.test(s)) return 'wood';
  if (/metal|steel|iron|vent/.test(s)) return 'metal';
  if (/stone|brick|rock|concrete/.test(s)) return 'stone';
  return 'default';
}

function defaultBreakableHealth(material: BreakableMaterial): number {
  if (material === 'glass') return 1;
  if (material === 'crate' || material === 'wood') return 2;
  return 3;
}

function playerOverlapsCoords(
  player: DynamicPlayerRef,
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
): boolean {
  const ox = player.origin[0];
  const oy = player.origin[1];
  const oz = player.origin[2];
  const pMaxZ = player.ducked ? PLAYER_DUCK_MAXS[2] : PLAYER_STAND_MAXS[2];
  return (
    ox + PLAYER_STAND_MAXS[0] > minX &&
    ox + PLAYER_MINS[0] < maxX &&
    oy + PLAYER_STAND_MAXS[1] > minY &&
    oy + PLAYER_MINS[1] < maxY &&
    oz + pMaxZ > minZ &&
    oz + PLAYER_MINS[2] < maxZ
  );
}

function clampAxis(v: number, limit: number): number {
  return v < -limit ? -limit : v > limit ? limit : v;
}

function aabbsOverlapStrict(aMins: Vec3, aMaxs: Vec3, bMins: Vec3, bMaxs: Vec3): boolean {
  return (
    aMaxs[0] > bMins[0] &&
    aMins[0] < bMaxs[0] &&
    aMaxs[1] > bMins[1] &&
    aMins[1] < bMaxs[1] &&
    aMaxs[2] > bMins[2] &&
    aMins[2] < bMaxs[2]
  );
}

function playerOverlapsAabb(player: DynamicPlayerRef, mins: Vec3, maxs: Vec3): boolean {
  const ox = player.origin[0];
  const oy = player.origin[1];
  const oz = player.origin[2];
  const pMaxZ = player.ducked ? PLAYER_DUCK_MAXS[2] : PLAYER_STAND_MAXS[2];
  return (
    ox + PLAYER_STAND_MAXS[0] >= mins[0] &&
    ox + PLAYER_MINS[0] <= maxs[0] &&
    oy + PLAYER_STAND_MAXS[1] >= mins[1] &&
    oy + PLAYER_MINS[1] <= maxs[1] &&
    oz + pMaxZ >= mins[2] &&
    oz + PLAYER_MINS[2] <= maxs[2]
  );
}

/**
 * Deterministic, zero-GC controller for authentic Q2/DP2 dynamic map entities:
 *  - `trigger_push` jump pads (Q2 `movedir * speed * 10` + Q3/DP2 `target` arc)
 *  - `trigger_hurt` hazard volumes
 *  - `func_plat` vertical elevators (bottom -> up -> top wait -> down -> bottom,
 *    smooth rider carry, descending block reversal, pooled collider & snapshot views)
 *  - `func_door` proximity sliding doors (closed -> opening -> open -> closing,
 *    wait extension while nearby, block reversal, pooled collider & snapshot views)
 *  - `func_breakable` / `func_explosive` destructible brush barriers (intact collider,
 *    zero-alloc slab raycast, health/shatter events, radius damage, round reset)
 */
export class MapDynamicsController {
  readonly hasDynamicEntities: boolean;

  private readonly pushTriggers: PushTriggerState[] = [];
  private readonly hurtTriggers: HurtTriggerState[] = [];
  private readonly plats: PlatEntityState[] = [];
  private readonly platBoxes: PlatColliderBox[] = [];
  private readonly platSnapshots: PlatSnapshot[] = [];
  private readonly doors: SimFuncDoor[] = [];
  private readonly doorBoxes: PlatColliderBox[] = [];
  private readonly doorSnapshots: DoorSnapshot[] = [];
  private readonly doorOverlappingPushes: number[][] = [];
  private readonly doorOpenOverlapsPush: boolean[] = [];
  private readonly doorPushPassThrough: boolean[] = [];
  private readonly breakables: SimBreakable[] = [];
  private readonly breakableById = new Map<string, number>();
  private readonly breakableBoxes: PlatColliderBox[] = [];
  private readonly breakableSnapshots: BreakableSnapshot[] = [];
  private readonly activeSolidBoxes: PlatColliderBox[] = [];
  private solidBoxesDirty = true;
  private readonly playerScratch: DynamicPlayerRef[] = [];
  private readonly rayHitScratch: BreakableRaycastHit = {
    breakableId: '',
    fraction: 1,
    hitPos: [0, 0, 0],
    normal: [0, 0, 1],
  };

  constructor(map: BspMapData) {
    // Index targetname -> origin for Q3/DP2 targeted jump pads (e.g. bombsaway, discovery)
    const targetEntities = new Map<string, { origin: Vec3; classname: string }>();
    for (let i = 0; i < map.entities.length; i++) {
      const ent = map.entities[i];
      if (!ent.origin) continue;
      const targetName = getProp(ent.properties, 'targetname');
      if (targetName) {
        targetEntities.set(targetName, {
          origin: ent.origin,
          classname: ent.classname.toLowerCase(),
        });
      }
    }

    let platSeq = 0;
    for (let i = 0; i < map.entities.length; i++) {
      const ent = map.entities[i];
      const cn = ent.classname.toLowerCase();

      if (cn === 'trigger_push') {
        const aabb = resolveEntityAabb(map, ent, true);
        if (!aabb) continue;

        const spawnflags = Math.trunc(parseFiniteNum(getProp(ent.properties, 'spawnflags')) ?? 0);
        const targetKey = getProp(ent.properties, 'target');
        const targetEnt = targetKey ? targetEntities.get(targetKey) : undefined;
        const hasExplicitDir =
          getProp(ent.properties, 'angles') !== undefined ||
          ent.angle !== undefined ||
          getProp(ent.properties, 'angle') !== undefined;

        let launchVel: Vec3;
        if (
          targetEnt &&
          (!hasExplicitDir ||
            targetEnt.classname === 'info_notnull' ||
            targetEnt.classname === 'target_position' ||
            targetEnt.classname === 'info_null')
        ) {
          // Authentic Q3/DP2 targeted jump pad ballistic solver (AimAtTarget)
          const cx = (aabb.mins[0] + aabb.maxs[0]) * 0.5;
          const cy = (aabb.mins[1] + aabb.maxs[1]) * 0.5;
          const cz = (aabb.mins[2] + aabb.maxs[2]) * 0.5;
          const rawHeight = targetEnt.origin[2] - cz;
          const height = rawHeight > 16 ? rawHeight : 64;
          const time = Math.sqrt((2 * height) / PM_GRAVITY);
          launchVel = [
            clampAxis((targetEnt.origin[0] - cx) / time, SV_MAXVELOCITY),
            clampAxis((targetEnt.origin[1] - cy) / time, SV_MAXVELOCITY),
            clampAxis(PM_GRAVITY * time, SV_MAXVELOCITY),
          ];
        } else {
          // Authentic Q2/DP2 g_trigger.c: VectorScale(movedir, speed * 10, velocity),
          // magnitude capped at SV_MAXVELOCITY (2000 u/s) preserving exact movedir direction.
          const movedir = resolveMoveDir(ent);
          const rawSpeed = parseFiniteNum(getProp(ent.properties, 'speed'));
          const q2Speed = rawSpeed !== undefined && rawSpeed > 0 ? rawSpeed : DEFAULT_PUSH_SPEED;
          const scaledSpeed = Math.min(q2Speed * 10, SV_MAXVELOCITY);
          launchVel = [
            movedir[0] * scaledSpeed,
            movedir[1] * scaledSpeed,
            movedir[2] * scaledSpeed,
          ];
        }

        this.pushTriggers.push({
          mins: aabb.mins,
          maxs: aabb.maxs,
          launchVel,
          pushOnce: (spawnflags & PUSH_FLAG_ONCE) !== 0,
          consumed: false,
          overlappingDoorIndices: [],
        });
      } else if (cn === 'trigger_hurt') {
        const aabb = resolveEntityAabb(map, ent, true);
        if (!aabb) continue;

        const spawnflags = Math.trunc(parseFiniteNum(getProp(ent.properties, 'spawnflags')) ?? 0);
        const rawDmg = parseFiniteNum(getProp(ent.properties, 'dmg'));
        const dmg = rawDmg !== undefined && rawDmg > 0 ? rawDmg : DEFAULT_HURT_DMG;
        this.hurtTriggers.push({
          mins: aabb.mins,
          maxs: aabb.maxs,
          dmg,
          cooldownMs: (spawnflags & HURT_FLAG_SLOW) !== 0 ? 1000 : 100,
          startOff: (spawnflags & HURT_FLAG_START_OFF) !== 0,
          lastHurtByPlayer: new Map(),
        });
      } else if (cn === 'func_plat') {
        const platModelIndex = resolveModelIndex(ent);
        if (platModelIndex === undefined) continue;
        const aabb = resolveEntityAabb(map, ent, false);
        if (!aabb) continue;

        const spawnflags = Math.trunc(parseFiniteNum(getProp(ent.properties, 'spawnflags')) ?? 0);
        const rawSpeed = parseFiniteNum(getProp(ent.properties, 'speed'));
        const speed = rawSpeed !== undefined && rawSpeed > 0 ? rawSpeed : DEFAULT_PLAT_SPEED;
        const rawLip = parseFiniteNum(getProp(ent.properties, 'lip'));
        const lip = rawLip !== undefined ? rawLip : DEFAULT_PLAT_LIP;
        const rawHeight = parseFiniteNum(getProp(ent.properties, 'height'));
        const brushHeight = aabb.maxs[2] - aabb.mins[2];
        const height = Math.max(
          MIN_PLAT_HEIGHT,
          rawHeight !== undefined && rawHeight > 0 ? rawHeight : brushHeight - lip,
        );
        const rawWait = parseFiniteNum(getProp(ent.properties, 'wait'));
        const waitMs =
          rawWait !== undefined && rawWait >= 0 ? rawWait * 1000 : DEFAULT_PLAT_WAIT_MS;
        const lowTrigger = (spawnflags & PLAT_FLAG_LOW_TRIGGER) !== 0;

        // Q2 plat_spawn_inside_trigger geometry (25u XY inset clamped safely for narrow brushes)
        const widthX = aabb.maxs[0] - aabb.mins[0];
        const widthY = aabb.maxs[1] - aabb.mins[1];
        const insetX = Math.min(25, Math.max(0, (widthX - 16) * 0.5));
        const insetY = Math.min(25, Math.max(0, (widthY - 16) * 0.5));
        const bottomTopZ = aabb.maxs[2] - height;
        const trigMinZ = Math.min(bottomTopZ, bottomTopZ + 8 - lip);
        const trigMaxZ = lowTrigger ? bottomTopZ + 16 : aabb.maxs[2] + 8;

        const id = `plat_${platSeq++}`;
        const plat: PlatEntityState = {
          id,
          modelIndex: platModelIndex,
          topMins: aabb.mins,
          topMaxs: aabb.maxs,
          trigMins: [aabb.mins[0] + insetX, aabb.mins[1] + insetY, trigMinZ],
          trigMaxs: [aabb.maxs[0] - insetX, aabb.maxs[1] - insetY, trigMaxZ],
          height,
          speed,
          waitMs,
          lowTrigger,
          zOffset: -height,
          velocityZ: 0,
          state: 'bottom',
          waitUntilMs: 0,
        };
        this.plats.push(plat);

        const box: PlatColliderBox = {
          id,
          mins: [0, 0, 0],
          maxs: [0, 0, 0],
          velocityZ: 0,
        };
        const snap: PlatSnapshot = {
          id,
          modelIndex: platModelIndex,
          origin: [0, 0, 0],
          mins: [0, 0, 0],
          maxs: [0, 0, 0],
          zOffset: -height,
          state: 'bottom',
        };
        this.platBoxes.push(box);
        this.platSnapshots.push(snap);
        this.syncPlatOutputs(plat, box, snap);
      }
    }

    const hasParsedDoors = Boolean(map.doors && map.doors.length > 0);
    const hasParsedBreakables = Boolean(map.breakables && map.breakables.length > 0);

    if (hasParsedDoors && map.doors) {
      for (let i = 0; i < map.doors.length; i++) {
        const d = map.doors[i];
        const dx = d.moveDir[0];
        const dy = d.moveDir[1];
        const dz = d.moveDir[2];
        const dLen = Math.hypot(dx, dy, dz);
        const moveDir: Vec3 = dLen > 1e-5 ? [dx / dLen, dy / dLen, dz / dLen] : [1, 0, 0];
        const closedMins: Vec3 = [d.mins[0], d.mins[1], d.mins[2]];
        const closedMaxs: Vec3 = [d.maxs[0], d.maxs[1], d.maxs[2]];
        const travelDist = Math.max(
          MIN_DOOR_TRAVEL,
          Number.isFinite(d.travelDist) && d.travelDist > 0 ? d.travelDist : 64,
        );
        const speed = Number.isFinite(d.speed) && d.speed > 0 ? d.speed : DEFAULT_DOOR_SPEED;
        const waitMs = Number.isFinite(d.waitMs) ? d.waitMs : DEFAULT_DOOR_WAIT_MS;
        this.registerDoor(
          d.id,
          d.modelIndex,
          closedMins,
          closedMaxs,
          moveDir,
          travelDist,
          speed,
          waitMs,
          Boolean(d.startOpen),
        );
      }
    }

    if (hasParsedBreakables && map.breakables) {
      for (let i = 0; i < map.breakables.length; i++) {
        const b = map.breakables[i];
        const mins: Vec3 = [b.mins[0], b.mins[1], b.mins[2]];
        const maxs: Vec3 = [b.maxs[0], b.maxs[1], b.maxs[2]];
        const origin: Vec3 = [b.origin[0], b.origin[1], b.origin[2]];
        const maxHealth = Math.max(
          1,
          Number.isFinite(b.health) && b.health > 0 ? b.health : defaultBreakableHealth(b.material),
        );
        this.registerBreakable(b.id, b.modelIndex, mins, maxs, origin, maxHealth, b.material);
      }
    }

    if (!hasParsedDoors || !hasParsedBreakables) {
      let doorSeq = 0;
      let breakableSeq = 0;
      for (let i = 0; i < map.entities.length; i++) {
        const ent = map.entities[i];
        const cn = ent.classname.toLowerCase();

        if (!hasParsedDoors && cn === 'func_door') {
          const modelIndex = resolveModelIndex(ent);
          if (modelIndex === undefined) continue;
          const aabb = resolveEntityAabb(map, ent, false);
          if (!aabb) continue;

          const spawnflags = Math.trunc(parseFiniteNum(getProp(ent.properties, 'spawnflags')) ?? 0);
          const rawDir = resolveMoveDir(ent, [1, 0, 0]);
          const dLen = Math.hypot(rawDir[0], rawDir[1], rawDir[2]);
          const moveDir: Vec3 =
            dLen > 1e-5 ? [rawDir[0] / dLen, rawDir[1] / dLen, rawDir[2] / dLen] : [1, 0, 0];
          const lip = parseFiniteNum(getProp(ent.properties, 'lip')) ?? DEFAULT_DOOR_LIP;
          const sizeX = aabb.maxs[0] - aabb.mins[0];
          const sizeY = aabb.maxs[1] - aabb.mins[1];
          const sizeZ = aabb.maxs[2] - aabb.mins[2];
          const travelDist = Math.max(
            MIN_DOOR_TRAVEL,
            Math.abs(sizeX * moveDir[0]) +
              Math.abs(sizeY * moveDir[1]) +
              Math.abs(sizeZ * moveDir[2]) -
              lip,
          );
          const rawSpeed = parseFiniteNum(getProp(ent.properties, 'speed'));
          const speed = rawSpeed !== undefined && rawSpeed > 0 ? rawSpeed : DEFAULT_DOOR_SPEED;
          const rawWait = parseFiniteNum(getProp(ent.properties, 'wait'));
          const waitMs =
            rawWait !== undefined ? (rawWait < 0 ? -1 : rawWait * 1000) : DEFAULT_DOOR_WAIT_MS;
          const startOpen = (spawnflags & 1) !== 0;

          this.registerDoor(
            `door_${doorSeq++}`,
            modelIndex,
            aabb.mins,
            aabb.maxs,
            moveDir,
            travelDist,
            speed,
            waitMs,
            startOpen,
          );
        } else if (!hasParsedBreakables && (cn === 'func_breakable' || cn === 'func_explosive')) {
          const modelIndex = resolveModelIndex(ent);
          if (modelIndex === undefined) continue;
          const aabb = resolveEntityAabb(map, ent, false);
          if (!aabb) continue;

          const sub = findSubModel(map, modelIndex);
          const primaryTex =
            sub && sub.numFaces > 0 && map.faces[sub.firstFace]
              ? map.faces[sub.firstFace].texture
              : '';
          const material = inferBreakableMaterial(primaryTex, getProp(ent.properties, 'material'));
          const rawHealth = parseFiniteNum(getProp(ent.properties, 'health'));
          const maxHealth =
            rawHealth !== undefined && rawHealth > 0 ? rawHealth : defaultBreakableHealth(material);
          const origin: Vec3 = [
            (aabb.mins[0] + aabb.maxs[0]) * 0.5,
            (aabb.mins[1] + aabb.maxs[1]) * 0.5,
            (aabb.mins[2] + aabb.maxs[2]) * 0.5,
          ];
          this.registerBreakable(
            `breakable_${breakableSeq++}`,
            modelIndex,
            aabb.mins,
            aabb.maxs,
            origin,
            maxHealth,
            material,
          );
        }
      }
    }

    this.rebuildSolidBoxes();

    this.hasDynamicEntities =
      this.plats.length > 0 ||
      this.doors.length > 0 ||
      this.breakables.length > 0 ||
      this.pushTriggers.length > 0 ||
      this.hurtTriggers.length > 0;
  }

  private registerDoor(
    id: string,
    modelIndex: number,
    closedMins: Vec3,
    closedMaxs: Vec3,
    moveDir: Vec3,
    travelDist: number,
    speed: number,
    waitMs: number,
    startOpen: boolean,
  ): void {
    const doorIdx = this.doors.length;
    const trigMins: Vec3 = [
      closedMins[0] - DOOR_TRIGGER_PAD_XY,
      closedMins[1] - DOOR_TRIGGER_PAD_XY,
      closedMins[2] - DOOR_TRIGGER_PAD_Z,
    ];
    const trigMaxs: Vec3 = [
      closedMaxs[0] + DOOR_TRIGGER_PAD_XY,
      closedMaxs[1] + DOOR_TRIGGER_PAD_XY,
      closedMaxs[2] + DOOR_TRIGGER_PAD_Z,
    ];

    // Detect Q2/DP2 chute doors whose closed brush overlaps a trigger_push volume (e.g. propaint1/propaint2).
    // Expanding the proximity trigger around the overlapping push volume lets the door slide open visibly
    // before launch entry, while linking push <-> door enables zero-snag clearance on high-speed transit.
    const overlappingPushes: number[] = [];
    let openOverlapsPush = false;
    if (this.pushTriggers.length > 0) {
      const openOx = moveDir[0] * travelDist;
      const openOy = moveDir[1] * travelDist;
      const openOz = moveDir[2] * travelDist;
      const openMins: Vec3 = [
        closedMins[0] + openOx,
        closedMins[1] + openOy,
        closedMins[2] + openOz,
      ];
      const openMaxs: Vec3 = [
        closedMaxs[0] + openOx,
        closedMaxs[1] + openOy,
        closedMaxs[2] + openOz,
      ];

      for (let pi = 0; pi < this.pushTriggers.length; pi++) {
        const push = this.pushTriggers[pi];
        if (!aabbsOverlapStrict(closedMins, closedMaxs, push.mins, push.maxs)) continue;
        overlappingPushes.push(pi);
        push.overlappingDoorIndices.push(doorIdx);

        if (push.mins[0] - DOOR_TRIGGER_PAD_XY < trigMins[0]) {
          trigMins[0] = push.mins[0] - DOOR_TRIGGER_PAD_XY;
        }
        if (push.mins[1] - DOOR_TRIGGER_PAD_XY < trigMins[1]) {
          trigMins[1] = push.mins[1] - DOOR_TRIGGER_PAD_XY;
        }
        if (push.mins[2] - DOOR_TRIGGER_PAD_Z < trigMins[2]) {
          trigMins[2] = push.mins[2] - DOOR_TRIGGER_PAD_Z;
        }
        if (push.maxs[0] + DOOR_TRIGGER_PAD_XY > trigMaxs[0]) {
          trigMaxs[0] = push.maxs[0] + DOOR_TRIGGER_PAD_XY;
        }
        if (push.maxs[1] + DOOR_TRIGGER_PAD_XY > trigMaxs[1]) {
          trigMaxs[1] = push.maxs[1] + DOOR_TRIGGER_PAD_XY;
        }
        if (push.maxs[2] + DOOR_TRIGGER_PAD_Z > trigMaxs[2]) {
          trigMaxs[2] = push.maxs[2] + DOOR_TRIGGER_PAD_Z;
        }

        if (!openOverlapsPush && aabbsOverlapStrict(openMins, openMaxs, push.mins, push.maxs)) {
          openOverlapsPush = true;
        }
      }
    }

    const door: SimFuncDoor = {
      id,
      modelIndex,
      closedMins,
      closedMaxs,
      trigMins,
      trigMaxs,
      moveDir,
      travelDist,
      speed,
      waitMs,
      startOpen,
      travelPos: startOpen ? travelDist : 0,
      velX: 0,
      velY: 0,
      velZ: 0,
      state: startOpen ? 'open' : 'closed',
      waitUntilMs: startOpen ? (waitMs < 0 ? Infinity : -1) : 0,
    };
    this.doors.push(door);
    this.doorOverlappingPushes.push(overlappingPushes);
    this.doorOpenOverlapsPush.push(openOverlapsPush);
    this.doorPushPassThrough.push(false);

    const box: PlatColliderBox = {
      id,
      mins: [0, 0, 0],
      maxs: [0, 0, 0],
      velocityX: 0,
      velocityY: 0,
      velocityZ: 0,
    };
    const snap: DoorSnapshot = {
      id,
      modelIndex,
      originOffset: [0, 0, 0],
      mins: [0, 0, 0],
      maxs: [0, 0, 0],
      state: door.state,
    };
    this.doorBoxes.push(box);
    this.doorSnapshots.push(snap);
    this.syncDoorOutputs(door, box, snap);
  }

  private openDoorImmediatelyForPush(doorIdx: number, nowMs: number): void {
    const door = this.doors[doorIdx];
    const needsSync =
      door.state !== 'open' ||
      door.travelPos !== door.travelDist ||
      door.velX !== 0 ||
      door.velY !== 0 ||
      door.velZ !== 0;

    door.travelPos = door.travelDist;
    door.velX = 0;
    door.velY = 0;
    door.velZ = 0;
    door.state = 'open';
    if (door.waitMs < 0) {
      door.waitUntilMs = Infinity;
    } else {
      const holdMs = nowMs + (door.waitMs > 0 ? door.waitMs : 250);
      if (holdMs > door.waitUntilMs) {
        door.waitUntilMs = holdMs;
      }
    }

    if (needsSync) {
      this.syncDoorOutputs(door, this.doorBoxes[doorIdx], this.doorSnapshots[doorIdx]);
    }
    if (this.doorOpenOverlapsPush[doorIdx] && !this.doorPushPassThrough[doorIdx]) {
      this.doorPushPassThrough[doorIdx] = true;
      this.solidBoxesDirty = true;
    }
  }

  private registerBreakable(
    id: string,
    modelIndex: number,
    mins: Vec3,
    maxs: Vec3,
    origin: Vec3,
    maxHealth: number,
    material: BreakableMaterial,
  ): void {
    const idx = this.breakables.length;
    const brk: SimBreakable = {
      id,
      modelIndex,
      mins,
      maxs,
      origin,
      health: maxHealth,
      maxHealth,
      broken: false,
      material,
    };
    this.breakables.push(brk);
    this.breakableById.set(id, idx);

    this.breakableBoxes.push({
      id,
      mins: [mins[0], mins[1], mins[2]],
      maxs: [maxs[0], maxs[1], maxs[2]],
      velocityZ: 0,
    });
    this.breakableSnapshots.push({
      id,
      modelIndex,
      mins: [mins[0], mins[1], mins[2]],
      maxs: [maxs[0], maxs[1], maxs[2]],
      broken: false,
      health: maxHealth,
      maxHealth,
      material,
    });
  }

  private syncDoorOutputs(door: SimFuncDoor, box: PlatColliderBox, snap: DoorSnapshot): void {
    const ox = door.moveDir[0] * door.travelPos;
    const oy = door.moveDir[1] * door.travelPos;
    const oz = door.moveDir[2] * door.travelPos;
    const minX = door.closedMins[0] + ox;
    const minY = door.closedMins[1] + oy;
    const minZ = door.closedMins[2] + oz;
    const maxX = door.closedMaxs[0] + ox;
    const maxY = door.closedMaxs[1] + oy;
    const maxZ = door.closedMaxs[2] + oz;

    box.mins[0] = minX;
    box.mins[1] = minY;
    box.mins[2] = minZ;
    box.maxs[0] = maxX;
    box.maxs[1] = maxY;
    box.maxs[2] = maxZ;
    box.velocityX = door.velX;
    box.velocityY = door.velY;
    box.velocityZ = door.velZ;

    snap.originOffset[0] = ox;
    snap.originOffset[1] = oy;
    snap.originOffset[2] = oz;
    snap.mins[0] = minX;
    snap.mins[1] = minY;
    snap.mins[2] = minZ;
    snap.maxs[0] = maxX;
    snap.maxs[1] = maxY;
    snap.maxs[2] = maxZ;
    snap.state = door.state;
  }

  private rebuildSolidBoxes(): void {
    const out = this.activeSolidBoxes;
    let w = 0;
    for (let i = 0; i < this.platBoxes.length; i++) {
      out[w++] = this.platBoxes[i];
    }
    for (let i = 0; i < this.doorBoxes.length; i++) {
      if (!this.doorPushPassThrough[i]) {
        out[w++] = this.doorBoxes[i];
      }
    }
    for (let i = 0; i < this.breakables.length; i++) {
      if (!this.breakables[i].broken) {
        out[w++] = this.breakableBoxes[i];
      }
    }
    out.length = w;
    this.solidBoxesDirty = false;
  }

  private syncPlatOutputs(plat: PlatEntityState, box: PlatColliderBox, snap: PlatSnapshot): void {
    const minX = plat.topMins[0];
    const minY = plat.topMins[1];
    const minZ = plat.topMins[2] + plat.zOffset;
    const maxX = plat.topMaxs[0];
    const maxY = plat.topMaxs[1];
    const maxZ = plat.topMaxs[2] + plat.zOffset;

    box.mins[0] = minX;
    box.mins[1] = minY;
    box.mins[2] = minZ;
    box.maxs[0] = maxX;
    box.maxs[1] = maxY;
    box.maxs[2] = maxZ;
    box.velocityZ = plat.velocityZ;

    snap.mins[0] = minX;
    snap.mins[1] = minY;
    snap.mins[2] = minZ;
    snap.maxs[0] = maxX;
    snap.maxs[1] = maxY;
    snap.maxs[2] = maxZ;
    snap.origin[0] = (minX + maxX) * 0.5;
    snap.origin[1] = (minY + maxY) * 0.5;
    snap.origin[2] = (minZ + maxZ) * 0.5;
    snap.zOffset = plat.zOffset;
    snap.state = plat.state;
  }

  reset(): void {
    for (let i = 0; i < this.pushTriggers.length; i++) {
      this.pushTriggers[i].consumed = false;
    }
    for (let i = 0; i < this.hurtTriggers.length; i++) {
      this.hurtTriggers[i].lastHurtByPlayer.clear();
    }
    for (let i = 0; i < this.plats.length; i++) {
      const plat = this.plats[i];
      plat.zOffset = -plat.height;
      plat.velocityZ = 0;
      plat.state = 'bottom';
      plat.waitUntilMs = 0;
      this.syncPlatOutputs(plat, this.platBoxes[i], this.platSnapshots[i]);
    }
    for (let i = 0; i < this.doors.length; i++) {
      const door = this.doors[i];
      door.travelPos = door.startOpen ? door.travelDist : 0;
      door.velX = 0;
      door.velY = 0;
      door.velZ = 0;
      door.state = door.startOpen ? 'open' : 'closed';
      door.waitUntilMs = door.startOpen ? (door.waitMs < 0 ? Infinity : -1) : 0;
      this.doorPushPassThrough[i] = false;
      this.syncDoorOutputs(door, this.doorBoxes[i], this.doorSnapshots[i]);
    }
    for (let i = 0; i < this.breakables.length; i++) {
      const brk = this.breakables[i];
      brk.health = brk.maxHealth;
      brk.broken = false;
      const snap = this.breakableSnapshots[i];
      snap.health = brk.maxHealth;
      snap.broken = false;
    }
    this.rebuildSolidBoxes();
  }

  stepPlats(dtSec: number, players: Iterable<DynamicPlayerRef>, nowMs: number): void {
    const platCount = this.plats.length;
    if (platCount === 0 || dtSec <= 0) return;

    // Drain iterable once into reusable scratch array (safe for single-use MapIterator across N plats)
    const alivePlayers = this.playerScratch;
    let playerCount = 0;
    for (const p of players) {
      if (p.alive) {
        alivePlayers[playerCount++] = p;
      }
    }

    for (let i = 0; i < platCount; i++) {
      const plat = this.plats[i];
      const oldZOffset = plat.zOffset;
      const oldTopZ = plat.topMaxs[2] + oldZOffset;
      const minX = plat.topMins[0];
      const maxX = plat.topMaxs[0];
      const minY = plat.topMins[1];
      const maxY = plat.topMaxs[1];

      // 1. State transition checks from resting states
      if (plat.state === 'bottom') {
        let triggered = false;
        for (let pi = 0; pi < playerCount; pi++) {
          const p = alivePlayers[pi];
          if (playerOverlapsAabb(p, plat.trigMins, plat.trigMaxs)) {
            triggered = true;
            break;
          }
          // Also activate if standing directly on the lowered plat top face
          const ox = p.origin[0];
          const oy = p.origin[1];
          const feetZ = p.origin[2] + PLAYER_MINS[2];
          if (
            ox + PLAYER_STAND_MAXS[0] > minX &&
            ox + PLAYER_MINS[0] < maxX &&
            oy + PLAYER_STAND_MAXS[1] > minY &&
            oy + PLAYER_MINS[1] < maxY &&
            feetZ >= oldTopZ - 4 &&
            feetZ <= oldTopZ + 8
          ) {
            triggered = true;
            break;
          }
        }
        if (triggered) {
          plat.state = 'up';
          plat.velocityZ = plat.speed;
        }
      } else if (plat.state === 'top') {
        let occupied = false;
        for (let pi = 0; pi < playerCount; pi++) {
          const p = alivePlayers[pi];
          const ox = p.origin[0];
          const oy = p.origin[1];
          const feetZ = p.origin[2] + PLAYER_MINS[2];
          if (
            ox + PLAYER_STAND_MAXS[0] > minX &&
            ox + PLAYER_MINS[0] < maxX &&
            oy + PLAYER_STAND_MAXS[1] > minY &&
            oy + PLAYER_MINS[1] < maxY &&
            feetZ >= oldTopZ - 4 &&
            feetZ <= oldTopZ + 8
          ) {
            occupied = true;
            break;
          }
          if (!plat.lowTrigger && feetZ >= oldTopZ - 8 && playerOverlapsAabb(p, plat.trigMins, plat.trigMaxs)) {
            occupied = true;
            break;
          }
        }
        if (occupied) {
          // Q2 Touch_Plat_Center: extend wait while any alive player stands on top
          const extended = nowMs + Math.min(plat.waitMs, 1000);
          if (extended > plat.waitUntilMs) {
            plat.waitUntilMs = extended;
          }
          plat.velocityZ = 0;
        } else if (nowMs >= plat.waitUntilMs) {
          plat.state = 'down';
          plat.velocityZ = -plat.speed;
        } else {
          plat.velocityZ = 0;
        }
      }

      // 2. Motion & rider carry for active travel states
      if (plat.state === 'up') {
        const nextZ = oldZOffset + plat.speed * dtSec;
        let newZOffset: number;
        if (nextZ >= 0) {
          newZOffset = 0;
          plat.state = 'top';
          plat.velocityZ = 0;
          plat.waitUntilMs = nowMs + plat.waitMs;
        } else {
          newZOffset = nextZ;
          plat.velocityZ = plat.speed;
        }

        const deltaZ = newZOffset - oldZOffset;
        const newTopZ = plat.topMaxs[2] + newZOffset;
        const minRiderOriginZ = newTopZ - PLAYER_MINS[2] + PLAT_STAND_EPS;

        if (deltaZ > 0) {
          for (let pi = 0; pi < playerCount; pi++) {
            const p = alivePlayers[pi];
            const ox = p.origin[0];
            const oy = p.origin[1];
            if (
              ox + PLAYER_STAND_MAXS[0] <= minX ||
              ox + PLAYER_MINS[0] >= maxX ||
              oy + PLAYER_STAND_MAXS[1] <= minY ||
              oy + PLAYER_MINS[1] >= maxY
            ) {
              continue;
            }
            const feetZ = p.origin[2] + PLAYER_MINS[2];
            const isStanding =
              feetZ >= oldTopZ - 4 &&
              feetZ <= oldTopZ + 4 &&
              (p.onGround || p.velocity[2] <= plat.speed + 40);
            if (isStanding) {
              p.origin[2] += deltaZ;
              if (p.origin[2] < minRiderOriginZ) {
                p.origin[2] = minRiderOriginZ;
              }
            } else if (feetZ >= oldTopZ - 4 && feetZ < newTopZ + PLAT_STAND_EPS) {
              // Rising plat caught up to an airborne player's feet: lift cleanly without clipping
              p.origin[2] = minRiderOriginZ;
            }
          }
        }
        plat.zOffset = newZOffset;
      } else if (plat.state === 'down') {
        const rawNextZ = oldZOffset - plat.speed * dtSec;
        const newZOffset = rawNextZ <= -plat.height ? -plat.height : rawNextZ;
        const newBottomZ = plat.topMins[2] + newZOffset;
        const newTopZ = plat.topMaxs[2] + newZOffset;

        // Check if any alive player underneath blocks descent (Q2 plat_blocked -> reverse up)
        let blocked = false;
        for (let pi = 0; pi < playerCount; pi++) {
          const p = alivePlayers[pi];
          const ox = p.origin[0];
          const oy = p.origin[1];
          if (
            ox + PLAYER_STAND_MAXS[0] <= minX ||
            ox + PLAYER_MINS[0] >= maxX ||
            oy + PLAYER_STAND_MAXS[1] <= minY ||
            oy + PLAYER_MINS[1] >= maxY
          ) {
            continue;
          }
          const feetZ = p.origin[2] + PLAYER_MINS[2];
          if (feetZ >= oldTopZ - 4) continue; // Rider on top, not an obstacle underneath
          const headZ = p.origin[2] + (p.ducked ? PLAYER_DUCK_MAXS[2] : PLAYER_STAND_MAXS[2]);
          if (headZ > newBottomZ && feetZ < newTopZ) {
            blocked = true;
            break;
          }
        }

        if (blocked) {
          plat.state = 'up';
          plat.velocityZ = plat.speed;
        } else {
          const deltaZ = newZOffset - oldZOffset;
          const minRiderOriginZ = newTopZ - PLAYER_MINS[2] + PLAT_STAND_EPS;
          if (deltaZ < 0) {
            for (let pi = 0; pi < playerCount; pi++) {
              const p = alivePlayers[pi];
              const ox = p.origin[0];
              const oy = p.origin[1];
              if (
                ox + PLAYER_STAND_MAXS[0] <= minX ||
                ox + PLAYER_MINS[0] >= maxX ||
                oy + PLAYER_STAND_MAXS[1] <= minY ||
                oy + PLAYER_MINS[1] >= maxY
              ) {
                continue;
              }
              const feetZ = p.origin[2] + PLAYER_MINS[2];
              const isStanding =
                feetZ >= oldTopZ - 4 &&
                feetZ <= oldTopZ + 4 &&
                (p.onGround || Math.abs(p.velocity[2]) <= 40);
              if (isStanding) {
                p.origin[2] += deltaZ;
                if (p.origin[2] < minRiderOriginZ) {
                  p.origin[2] = minRiderOriginZ;
                }
              }
            }
          }
          plat.zOffset = newZOffset;
          if (newZOffset <= -plat.height) {
            plat.state = 'bottom';
            plat.velocityZ = 0;
          } else {
            plat.velocityZ = -plat.speed;
          }
        }
      }

      this.syncPlatOutputs(plat, this.platBoxes[i], this.platSnapshots[i]);
    }

    // Release player refs without freeing array backing store
    alivePlayers.length = 0;
  }

  applyTriggers(player: DynamicPlayerRef, nowMs: number): TriggerApplyResult {
    if (!player.alive) return NO_TRIGGER_RESULT;
    const pushCount = this.pushTriggers.length;
    const hurtCount = this.hurtTriggers.length;
    if (pushCount === 0 && hurtCount === 0) return NO_TRIGGER_RESULT;

    let pushed = false;
    let hurt = false;
    let hurtDmg = 0;

    for (let i = 0; i < pushCount; i++) {
      const trig = this.pushTriggers[i];
      if (trig.consumed) continue;
      if (!playerOverlapsAabb(player, trig.mins, trig.maxs)) continue;

      player.velocity[0] = trig.launchVel[0];
      player.velocity[1] = trig.launchVel[1];
      player.velocity[2] = trig.launchVel[2];
      player.onGround = false;
      pushed = true;
      for (let di = 0; di < trig.overlappingDoorIndices.length; di++) {
        this.openDoorImmediatelyForPush(trig.overlappingDoorIndices[di], nowMs);
      }
      if (trig.pushOnce) {
        trig.consumed = true;
      }
    }

    for (let i = 0; i < hurtCount; i++) {
      const trig = this.hurtTriggers[i];
      if (trig.startOff) continue;
      if (!playerOverlapsAabb(player, trig.mins, trig.maxs)) continue;

      const lastMs = trig.lastHurtByPlayer.get(player.id) ?? -Infinity;
      if (nowMs - lastMs >= trig.cooldownMs) {
        trig.lastHurtByPlayer.set(player.id, nowMs);
        hurt = true;
        hurtDmg += trig.dmg;
      }
    }

    if (!pushed && !hurt) return NO_TRIGGER_RESULT;
    return { pushed, hurt, hurtDmg };
  }

  stepDoors(dtSec: number, players: Iterable<DynamicPlayerRef>, nowMs: number): void {
    const doorCount = this.doors.length;
    if (doorCount === 0 || dtSec <= 0) return;

    const alivePlayers = this.playerScratch;
    let playerCount = 0;
    for (const p of players) {
      if (p.alive) {
        alivePlayers[playerCount++] = p;
      }
    }

    for (let i = 0; i < doorCount; i++) {
      const door = this.doors[i];
      const pushIndices = this.doorOverlappingPushes[i];
      if (pushIndices.length > 0) {
        let inOverlappingPush = false;
        const keepPassThrough = this.doorPushPassThrough[i];
        for (let k = 0; k < pushIndices.length && !inOverlappingPush; k++) {
          const trig = this.pushTriggers[pushIndices[k]];
          if (trig.consumed && !keepPassThrough) continue;
          for (let pi = 0; pi < playerCount; pi++) {
            if (playerOverlapsAabb(alivePlayers[pi], trig.mins, trig.maxs)) {
              inOverlappingPush = true;
              break;
            }
          }
        }
        if (inOverlappingPush) {
          this.openDoorImmediatelyForPush(i, nowMs);
          continue;
        }
        if (keepPassThrough) {
          this.doorPushPassThrough[i] = false;
          this.solidBoxesDirty = true;
        }
      }

      const oldPos = door.travelPos;
      const mdx = door.moveDir[0];
      const mdy = door.moveDir[1];
      const mdz = door.moveDir[2];
      const stepDist = door.speed * dtSec;

      let nearDoor = false;
      for (let pi = 0; pi < playerCount; pi++) {
        if (playerOverlapsAabb(alivePlayers[pi], door.trigMins, door.trigMaxs)) {
          nearDoor = true;
          break;
        }
      }

      // 1. State transition checks from resting states
      if (door.state === 'closed') {
        if (nearDoor) {
          door.state = 'opening';
          door.velX = mdx * door.speed;
          door.velY = mdy * door.speed;
          door.velZ = mdz * door.speed;
        } else {
          door.velX = 0;
          door.velY = 0;
          door.velZ = 0;
        }
      } else if (door.state === 'open') {
        door.velX = 0;
        door.velY = 0;
        door.velZ = 0;
        if (door.waitMs >= 0) {
          if (door.waitUntilMs < 0) {
            door.waitUntilMs = nowMs + door.waitMs;
          }
          if (nearDoor) {
            const extended = nowMs + Math.min(door.waitMs, 1000);
            if (extended > door.waitUntilMs) {
              door.waitUntilMs = extended;
            }
          } else if (nowMs >= door.waitUntilMs) {
            door.state = 'closing';
            door.velX = -mdx * door.speed;
            door.velY = -mdy * door.speed;
            door.velZ = -mdz * door.speed;
          }
        }
      }

      // 2. Active motion states
      if (door.state === 'opening') {
        const nextPos = oldPos + stepDist;
        let newPos: number;
        if (nextPos >= door.travelDist) {
          newPos = door.travelDist;
          door.state = 'open';
          door.velX = 0;
          door.velY = 0;
          door.velZ = 0;
          door.waitUntilMs = door.waitMs < 0 ? Infinity : nowMs + door.waitMs;
        } else {
          newPos = nextPos;
          door.velX = mdx * door.speed;
          door.velY = mdy * door.speed;
          door.velZ = mdz * door.speed;
        }

        const delta = newPos - oldPos;
        if (delta > 0 && mdz > 0) {
          const oldOz = mdz * oldPos;
          const newOx = mdx * newPos;
          const newOy = mdy * newPos;
          const newOz = mdz * newPos;
          const oldMaxZ = door.closedMaxs[2] + oldOz;
          const newMinX = door.closedMins[0] + newOx;
          const newMinY = door.closedMins[1] + newOy;
          const newMaxX = door.closedMaxs[0] + newOx;
          const newMaxY = door.closedMaxs[1] + newOy;
          const newMaxZ = door.closedMaxs[2] + newOz;
          const dz = newOz - oldOz;

          for (let pi = 0; pi < playerCount; pi++) {
            const p = alivePlayers[pi];
            // Lift riders standing atop an upward-moving door cleanly; never shove players
            // along horizontal retraction axes (where BSP wall pockets cause allsolid embeds;
            // pmove's BSP-checked resolveDynamicBoxOverlap handles grazing overlaps safely).
            const ox = p.origin[0];
            const oy = p.origin[1];
            if (
              ox + PLAYER_STAND_MAXS[0] > newMinX &&
              ox + PLAYER_MINS[0] < newMaxX &&
              oy + PLAYER_STAND_MAXS[1] > newMinY &&
              oy + PLAYER_MINS[1] < newMaxY
            ) {
              const feetZ = p.origin[2] + PLAYER_MINS[2];
              const minRiderZ = newMaxZ - PLAYER_MINS[2] + PLAT_STAND_EPS;
              if (feetZ >= oldMaxZ - 4 && feetZ <= oldMaxZ + 4) {
                p.origin[2] += dz;
                if (p.origin[2] < minRiderZ) p.origin[2] = minRiderZ;
              }
            }
          }
        }
        door.travelPos = newPos;
      } else if (door.state === 'closing') {
        const nextPos = oldPos - stepDist <= 0 ? 0 : oldPos - stepDist;
        const nextOx = mdx * nextPos;
        const nextOy = mdy * nextPos;
        const nextOz = mdz * nextPos;
        const nextMinX = door.closedMins[0] + nextOx - DOOR_BLOCK_EPS;
        const nextMinY = door.closedMins[1] + nextOy - DOOR_BLOCK_EPS;
        const nextMinZ = door.closedMins[2] + nextOz - DOOR_BLOCK_EPS;
        const nextMaxX = door.closedMaxs[0] + nextOx + DOOR_BLOCK_EPS;
        const nextMaxY = door.closedMaxs[1] + nextOy + DOOR_BLOCK_EPS;
        const nextMaxZ = door.closedMaxs[2] + nextOz + DOOR_BLOCK_EPS;

        let blocked = nearDoor;
        if (!blocked) {
          for (let pi = 0; pi < playerCount; pi++) {
            const p = alivePlayers[pi];
            if (
              playerOverlapsCoords(
                p,
                nextMinX,
                nextMinY,
                nextMinZ,
                nextMaxX,
                nextMaxY,
                nextMaxZ,
              )
            ) {
              blocked = true;
              break;
            }
          }
        }

        if (blocked) {
          door.state = 'opening';
          door.velX = mdx * door.speed;
          door.velY = mdy * door.speed;
          door.velZ = mdz * door.speed;
        } else {
          door.travelPos = nextPos;
          if (nextPos <= 0) {
            door.state = 'closed';
            door.velX = 0;
            door.velY = 0;
            door.velZ = 0;
          } else {
            door.velX = -mdx * door.speed;
            door.velY = -mdy * door.speed;
            door.velZ = -mdz * door.speed;
          }
        }
      }

      this.syncDoorOutputs(door, this.doorBoxes[i], this.doorSnapshots[i]);
    }

    alivePlayers.length = 0;
  }

  raycastIntactBreakable(start: Vec3, end: Vec3): BreakableRaycastHit | null {
    const count = this.breakables.length;
    if (count === 0) return null;

    const sx = start[0];
    const sy = start[1];
    const sz = start[2];
    const dx = end[0] - sx;
    const dy = end[1] - sy;
    const dz = end[2] - sz;

    let bestFrac = 2;
    let bestId = '';
    let bestNX = 0;
    let bestNY = 0;
    let bestNZ = 1;

    for (let i = 0; i < count; i++) {
      const b = this.breakables[i];
      if (b.broken) continue;

      let tEnter = -Infinity;
      let tExit = Infinity;
      let hitAxis = -1;
      let hitSign = 0;

      // X slab
      if (Math.abs(dx) < 1e-8) {
        if (sx < b.mins[0] || sx > b.maxs[0]) continue;
      } else {
        const inv = 1 / dx;
        let t1 = (b.mins[0] - sx) * inv;
        let t2 = (b.maxs[0] - sx) * inv;
        let sign = -1;
        if (t1 > t2) {
          const tmp = t1;
          t1 = t2;
          t2 = tmp;
          sign = 1;
        }
        if (t1 > tEnter) {
          tEnter = t1;
          hitAxis = 0;
          hitSign = sign;
        }
        if (t2 < tExit) tExit = t2;
        if (tEnter > tExit) continue;
      }

      // Y slab
      if (Math.abs(dy) < 1e-8) {
        if (sy < b.mins[1] || sy > b.maxs[1]) continue;
      } else {
        const inv = 1 / dy;
        let t1 = (b.mins[1] - sy) * inv;
        let t2 = (b.maxs[1] - sy) * inv;
        let sign = -1;
        if (t1 > t2) {
          const tmp = t1;
          t1 = t2;
          t2 = tmp;
          sign = 1;
        }
        if (t1 > tEnter) {
          tEnter = t1;
          hitAxis = 1;
          hitSign = sign;
        }
        if (t2 < tExit) tExit = t2;
        if (tEnter > tExit) continue;
      }

      // Z slab
      if (Math.abs(dz) < 1e-8) {
        if (sz < b.mins[2] || sz > b.maxs[2]) continue;
      } else {
        const inv = 1 / dz;
        let t1 = (b.mins[2] - sz) * inv;
        let t2 = (b.maxs[2] - sz) * inv;
        let sign = -1;
        if (t1 > t2) {
          const tmp = t1;
          t1 = t2;
          t2 = tmp;
          sign = 1;
        }
        if (t1 > tEnter) {
          tEnter = t1;
          hitAxis = 2;
          hitSign = sign;
        }
        if (t2 < tExit) tExit = t2;
        if (tEnter > tExit) continue;
      }

      if (tExit < 0 || tEnter > 1) continue;
      const frac = tEnter < 0 ? 0 : tEnter;
      if (frac >= bestFrac) continue;

      bestFrac = frac;
      bestId = b.id;
      if (tEnter >= 0 && hitAxis >= 0) {
        bestNX = hitAxis === 0 ? hitSign : 0;
        bestNY = hitAxis === 1 ? hitSign : 0;
        bestNZ = hitAxis === 2 ? hitSign : 0;
      } else {
        // Ray started inside AABB: return outward normal opposing dominant travel axis
        const ax = Math.abs(dx);
        const ay = Math.abs(dy);
        const az = Math.abs(dz);
        if (ax >= ay && ax >= az && ax > 1e-8) {
          bestNX = dx > 0 ? -1 : 1;
          bestNY = 0;
          bestNZ = 0;
        } else if (ay >= az && ay > 1e-8) {
          bestNX = 0;
          bestNY = dy > 0 ? -1 : 1;
          bestNZ = 0;
        } else if (az > 1e-8) {
          bestNX = 0;
          bestNY = 0;
          bestNZ = dz > 0 ? -1 : 1;
        } else {
          bestNX = 0;
          bestNY = 0;
          bestNZ = 1;
        }
      }
    }

    if (bestFrac > 1) return null;
    const hit = this.rayHitScratch;
    hit.breakableId = bestId;
    hit.fraction = bestFrac;
    hit.hitPos[0] = sx + dx * bestFrac;
    hit.hitPos[1] = sy + dy * bestFrac;
    hit.hitPos[2] = sz + dz * bestFrac;
    hit.normal[0] = bestNX;
    hit.normal[1] = bestNY;
    hit.normal[2] = bestNZ;
    return hit;
  }

  damageBreakable(
    breakableId: string,
    damage: number,
    nextEventId: number,
    shooterId?: string,
    color?: TeamColor,
  ): BreakableShatterEvent | null {
    const idx = this.breakableById.get(breakableId);
    if (idx === undefined || damage <= 0) return null;
    const b = this.breakables[idx];
    if (b.broken) return null;

    b.health = Math.max(0, b.health - damage);
    const snap = this.breakableSnapshots[idx];
    snap.health = b.health;
    if (b.health > 0) return null;

    b.broken = true;
    snap.broken = true;
    this.solidBoxesDirty = true;

    const ev: BreakableShatterEvent = {
      id: nextEventId,
      breakableId: b.id,
      modelIndex: b.modelIndex,
      origin: [b.origin[0], b.origin[1], b.origin[2]],
      mins: [b.mins[0], b.mins[1], b.mins[2]],
      maxs: [b.maxs[0], b.maxs[1], b.maxs[2]],
      material: b.material,
    };
    if (shooterId !== undefined) ev.shooterId = shooterId;
    if (color !== undefined) ev.color = color;
    return ev;
  }

  damageBreakablesInRadius(
    origin: Vec3,
    radius: number,
    damage: number,
    allocId: () => number,
    shooterId?: string,
    color?: TeamColor,
    out?: BreakableShatterEvent[],
  ): void {
    const count = this.breakables.length;
    if (count === 0 || radius <= 0 || damage <= 0) return;

    const ox = origin[0];
    const oy = origin[1];
    const oz = origin[2];
    const radiusSq = radius * radius;

    for (let i = 0; i < count; i++) {
      const b = this.breakables[i];
      if (b.broken) continue;

      const cx = ox < b.mins[0] ? b.mins[0] : ox > b.maxs[0] ? b.maxs[0] : ox;
      const cy = oy < b.mins[1] ? b.mins[1] : oy > b.maxs[1] ? b.maxs[1] : oy;
      const cz = oz < b.mins[2] ? b.mins[2] : oz > b.maxs[2] ? b.maxs[2] : oz;
      const dx = ox - cx;
      const dy = oy - cy;
      const dz = oz - cz;
      if (dx * dx + dy * dy + dz * dz > radiusSq) continue;

      b.health = Math.max(0, b.health - damage);
      const snap = this.breakableSnapshots[i];
      snap.health = b.health;
      if (b.health <= 0) {
        b.broken = true;
        snap.broken = true;
        this.solidBoxesDirty = true;
        const ev: BreakableShatterEvent = {
          id: allocId(),
          breakableId: b.id,
          modelIndex: b.modelIndex,
          origin: [b.origin[0], b.origin[1], b.origin[2]],
          mins: [b.mins[0], b.mins[1], b.mins[2]],
          maxs: [b.maxs[0], b.maxs[1], b.maxs[2]],
          material: b.material,
        };
        if (shooterId !== undefined) ev.shooterId = shooterId;
        if (color !== undefined) ev.color = color;
        if (out) out.push(ev);
      }
    }
  }

  getActivePlatBoxes(): readonly PlatColliderBox[] {
    return this.platBoxes;
  }

  getActiveSolidBoxes(): readonly PlatColliderBox[] {
    if (this.solidBoxesDirty) {
      this.rebuildSolidBoxes();
    }
    return this.activeSolidBoxes;
  }

  getPlatSnapshots(): PlatSnapshot[] {
    return this.platSnapshots;
  }

  getDoorSnapshots(): DoorSnapshot[] {
    return this.doorSnapshots;
  }

  getBreakableSnapshots(): BreakableSnapshot[] {
    return this.breakableSnapshots;
  }
}
