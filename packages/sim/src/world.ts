import {
  BspBaseZone,
  BspCollider,
  BspMapData,
  MASK_PLAYERSOLID,
  MASK_SHOT,
  SURF_SKY,
  TeamAliveMap,
  TeamColor,
  TeamColorsMap,
  TeamId,
  TeamScoresMap,
  Vec3,
  createTraceResult,
  getTeamColor,
  isTeamId,
} from '@dp3/bsp';
import {
  BASE_ORTHOGONAL_CURVE_AMP,
  INSTAGIB_GRAVITY,
  INSTAGIB_SPEED,
  computePaintballBallistics,
  computePaintballLaunchVelocity,
  stepPaintballInto,
} from './ballistics.js';
import { MatchMedals } from './matchMedals.js';
import {
  DynamicPlayerRef,
  MapDynamicsController,
  MapSurfaceIndex,
  PlatColliderBox,
} from './mapDynamics.js';
import {
  BARREL_PROFILES,
  BARREL_RANK,
  BarrelId,
  CO2_BOTTLE_PROFILES,
  MARKER_PROFILES,
  MARKER_RANK,
  MAX_GRENADES,
  MarkerId,
  QUICK_SLOTS,
  co2SizeToSpareKey,
  createDefaultCo2Spares,
  normalizeAmmoAmount,
  normalizeBarrelId,
  normalizeCo2BottleSize,
  normalizeHopperCapacity,
  normalizeMarkerId,
} from './markers.js';
import {
  PLAYER_DUCK_MAXS,
  PLAYER_MINS,
  PLAYER_STAND_MAXS,
  PmoveInput,
  PmoveState,
  STAND_EYE_Z,
  stepPassivePose,
  stepPmove,
} from './pmove.js';
import {
  DEFAULT_ROOM_SETTINGS,
  PHYSICS_PRESETS,
  PUBLIC_CTF,
  publicCtfRespawnMs,
  RULESET_PRESETS,
  RoomSettings,
  RulesetConfig,
  getEffectiveScoreLimit,
  getEffectiveSmokeGrenadesEnabled,
  getEffectiveTimeLimitSec,
  isLagCompMode,
  isPhysicsPresetId,
  isRulesetId,
  normalizeRoomSettings,
} from './presets.js';
import {
  AnnouncementEvent,
  BreakableShatterEvent,
  Co2BottleSize,
  Co2SpareInventory,
  DropItemKind,
  DroppedItemKind,
  DroppedItemSnapshot,
  EliminatedPose,
  FlagSnapshot,
  GameMode,
  GrenadeEvent,
  HitZone,
  KillFeedEvent,
  MapVoteState,
  MarkerHand,
  ModeRuntimeState,
  PickupKind,
  PickupSnapshot,
  PlayerInputPacket,
  PlayerSnapshot,
  ProjectileSnapshot,
  RoomSummary,
  RosterMetaItem,
  ScrimState,
  ShotEvent,
  SmokeCloudSnapshot,
  SpectateMode,
  SplatEvent,
  VoteCandidate,
  WorldSnapshot,
  getTeamScore,
  isGameMode,
  isSpectateMode,
  normalizeMarkerHand,
} from './protocol.js';

interface SolidBoxRaycastHit {
  boxId: string;
  fraction: number;
  hitPos: Vec3;
  normal: Vec3;
}

const SCRATCH_WORLD_TR = createTraceResult();
const SCRATCH_COVER_TR = createTraceResult();
const SCRATCH_NEXT_ORIGIN: Vec3 = [0, 0, 0];
const SCRATCH_PROBE_A: Vec3 = [0, 0, 0];
const SCRATCH_PROBE_B: Vec3 = [0, 0, 0];
const SCRATCH_COVER_A: Vec3 = [0, 0, 0];
const SCRATCH_COVER_B: Vec3 = [0, 0, 0];
const SCRATCH_FLAG_POS: Vec3 = [0, 0, 0];
const SCRATCH_SOLID_HIT: SolidBoxRaycastHit = {
  boxId: '',
  fraction: 1,
  hitPos: [0, 0, 0],
  normal: [0, 0, 1],
};
const PONG_PROBE_DIRS: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [Math.SQRT1_2, Math.SQRT1_2],
  [Math.SQRT1_2, -Math.SQRT1_2],
  [-Math.SQRT1_2, Math.SQRT1_2],
  [-Math.SQRT1_2, -Math.SQRT1_2],
];
const SCRATCH_HIST_ORIGIN: Vec3 = [0, 0, 0];
const SCRATCH_HIST_STATE = { origin: SCRATCH_HIST_ORIGIN, ducked: false, alive: false };
const SCRATCH_FROZEN_INPUT: PmoveInput = {
  forward: 0,
  right: 0,
  yaw: 0,
  pitch: 0,
  jump: false,
  crouch: false,
};

export const SIM_TICK_RATE = 64;
export const SIM_DT = 1 / SIM_TICK_RATE;
const LAG_HISTORY_MS = 500;
const HIST_CAP = 36; // 36 ticks @ 64Hz = 562ms lag-comp window with zero GC churn
const REWIND_DECAY_MS = 80;
export { BASE_ORTHOGONAL_CURVE_AMP, INSTAGIB_GRAVITY, INSTAGIB_SPEED };

export const GRENADE_FUSE_MS = 1500;
export const GRENADE_MAX_COOK_MS = 1450;
export const GRENADE_BURST_COUNT = 20;
export const GRENADE_BANK_TOTAL_BALLS = 36;
export const MAX_SMOKE_GRENADES = 2;
export const SMOKE_START_COUNT = 1;
export const SMOKE_FUSE_MS = 1500;
export const SMOKE_CLOUD_START_RADIUS = 28;
export const SMOKE_CLOUD_MAX_RADIUS = 150;
export const SMOKE_CLOUD_EXPAND_MS = 1000;
export const SMOKE_CLOUD_DURATION_MS = 9000;
export const DUEL_INTERMISSION_MS = 1500;
export const INSTAGIB_RESPAWN_MS = 1000;
export const INSTAGIB_AMMO = 999;
export const INTERMISSION_VOTE_MS = 15_000;
export const CALLVOTE_DURATION_MS = 20_000;
export const ROUND_COUNTDOWN_MS = 3000;
export const MAX_DROPPED_ITEMS = 48;
export const DROPPED_ITEM_TTL_MS = 25_000;

export const KOTH_HILL_RADIUS = 144;
export const KOTH_RESPAWN_MS = 3000;
export const KOTH_CAPTURE_SEC = 2.5;
export const KOTH_TICK_MS = 1500;
export const TDM_RESPAWN_MS = 2500;
export const SIEGE_OBJECTIVE_RADIUS = 128;
export const SIEGE_ROUND_TIME_MS = 90_000;
export const SIEGE_BREACH_SEC = 3.0;
export const SIEGE_ATTACKER_RESPAWN_MS = 5500;
export const SIEGE_DEFENDER_RESPAWN_MS = 9500;
export const SIEGE_INTERMISSION_MS = 2200;
export const PONG_RESPAWN_MS = 2500;
export const PONG_ORB_RADIUS = 32;
export const PONG_GOAL_RADIUS = 112;
export const PONG_ORB_GRAVITY = 320;
export const PONG_ORB_RESTITUTION = 0.78;
export const PONG_ORB_MAX_SPEED = 1400;

const PONG_ORB_MINS: Vec3 = [-PONG_ORB_RADIUS, -PONG_ORB_RADIUS, -PONG_ORB_RADIUS];
const PONG_ORB_MAXS: Vec3 = [PONG_ORB_RADIUS, PONG_ORB_RADIUS, PONG_ORB_RADIUS];
const AUTO_DIRECTOR_INTERVAL_TICKS = 256;

const DROPPED_ITEM_SELF_GRACE_MS = 350;
const DROPPED_ITEM_GRAVITY = 800;
export const SURRENDER_MS = 1500;
// Briefly show a grounded tag, independent of the respawn and pickup timers.
const PUBLIC_CTF_GROUNDED_TAG_MS = 375;
const DROPPED_ITEM_RESTITUTION = 0.35;
const DROPPED_ITEM_MINS: Vec3 = [-6, -6, -6];
const DROPPED_ITEM_MAXS: Vec3 = [6, 6, 6];
const DROPPED_ITEM_TOUCH_RADIUS = 42;
const DROPPED_ITEM_TOUCH_RAD_SQ = DROPPED_ITEM_TOUCH_RADIUS * DROPPED_ITEM_TOUCH_RADIUS;
const DROPPED_ITEM_TOUCH_Z = 52;

const ASSIST_TAG_WINDOW_MS = 3000;
const ASSIST_ESCORT_WINDOW_MS = 4000;
const ASSIST_NEAR_SPLAT_RAD_SQ = 96 * 96;
const ASSIST_GRENADE_RAD_SQ = 240 * 240;
const ASSIST_ESCORT_RAD_SQ = 340 * 340;
const BREAKABLE_GRENADE_RADIUS = 192;
const CO2_SPARE_ORDER: readonly Co2BottleSize[] = ['20oz', '12oz', '7oz', '12g'];
const MAX_CO2_SPARES_PER_TIER = 6;

export const FAN_FAVORITE_VOTE_MAPS: readonly string[] = Object.freeze([
  'pbcup',
  'blitz',
  'airtime',
  'castle1',
  'propaint1',
  'midnight2',
  'shazam44',
  'pbcup_2fort5',
]);
const FAN_FAVORITE_VOTE_MAP_SET = new Set<string>(FAN_FAVORITE_VOTE_MAPS);

const FALLBACK_VOTE_MAPS: readonly { name: string; title: string }[] = [
  { name: 'pbcup', title: 'PB Cup' },
  { name: 'blitz', title: 'Blitz' },
  { name: 'castle1', title: 'Castle 1' },
  { name: 'midnight2', title: 'Midnight 2' },
  { name: 'airtime', title: 'Airtime' },
];

function hashMapName(name: string): number {
  let h = 2166136261;
  for (let i = 0; i < name.length; i++) {
    h ^= name.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

const GRENADE_COOLDOWN_MS = 650;
const GRENADE_GRAVITY = 800;
const GRENADE_THROW_SPEED = 620;
const GRENADE_UP_BOOST = 175;
const GRENADE_MINS: Vec3 = [-4, -4, -4];
const GRENADE_MAXS: Vec3 = [4, 4, 4];

const PICKUP_CELL_SIZE = 128;
const PICKUP_TOUCH_RADIUS = 44;
const PICKUP_TOUCH_RAD_SQ = PICKUP_TOUCH_RADIUS * PICKUP_TOUCH_RADIUS;
const PICKUP_TOUCH_Z = 52;
const PICKUP_SETTLE_MINS: Vec3 = [-8, -8, -8];
const PICKUP_SETTLE_MAXS: Vec3 = [8, 8, 8];

const PICKUP_RESPAWN_MS: Record<PickupKind, number> = {
  marker: 15_000,
  barrel: 20_000,
  hopper: 20_000,
  ammo: 10_000,
  co2: 12_000,
  grenade: 18_000,
};

export interface SimPickup {
  index: number;
  id: string;
  kind: PickupKind;
  subtype: string;
  origin: Vec3;
  available: boolean;
  respawnAtMs: number;
  respawnMs: number;
}

export interface SimDroppedItem {
  id: number;
  kind: DroppedItemKind;
  subtype: string;
  team?: 0 | TeamId;
  color?: TeamColor;
  origin: Vec3;
  velocity: Vec3;
  yaw: number;
  grounded: boolean;
  spawnedAtMs: number;
  expiresAtMs: number;
  dropperId: string | null;
  flagId?: string;
}

export interface SimGrenade {
  id: number;
  kind: 'grenade' | 'smoke';
  ownerId: string;
  team: TeamId;
  color: TeamColor;
  marker: MarkerId;
  origin: Vec3;
  velocity: Vec3;
  spawnTimeMs: number;
  detonateAtMs: number;
  bounces: number;
  lastBounceNormal: Vec3;
  hasBounceNormal: boolean;
  hasWallBounce: boolean;
  ownerLagMs: number;
}

export interface SimSmokeCloud {
  id: number;
  origin: Vec3;
  radius: number;
  maxRadius: number;
  spawnTimeMs: number;
  expiresAtMs: number;
  totalMs: number;
  team: TeamId;
  color: TeamColor;
}

/**
 * Zero-allocation 3D line-segment vs sphere LOS occlusion check against active smoke clouds.
 */
export function isSegmentBlockedBySmoke(
  a: Vec3,
  b: Vec3,
  clouds: readonly Pick<SmokeCloudSnapshot, 'origin' | 'radius'>[],
): boolean {
  const n = clouds.length;
  if (n === 0) return false;
  const ax = a[0];
  const ay = a[1];
  const az = a[2];
  const abx = b[0] - ax;
  const aby = b[1] - ay;
  const abz = b[2] - az;
  const abLenSq = abx * abx + aby * aby + abz * abz;

  for (let i = 0; i < n; i++) {
    const c = clouds[i];
    const r = c.radius;
    if (r <= 0) continue;
    const cx = c.origin[0];
    const cy = c.origin[1];
    const cz = c.origin[2];
    let t = 0;
    if (abLenSq > 1e-6) {
      t = ((cx - ax) * abx + (cy - ay) * aby + (cz - az) * abz) / abLenSq;
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
    }
    const px = ax + abx * t - cx;
    const py = ay + aby * t - cy;
    const pz = az + abz * t - cz;
    if (px * px + py * py + pz * pz <= r * r) {
      return true;
    }
  }
  return false;
}

interface PendingGrenadeBurst {
  ownerId: string;
  team: TeamId;
  color: TeamColor;
  marker: MarkerId;
  origin: Vec3;
  axis: Vec3;
  waveIndex: number;
  remainingWaves: number;
  nextEmitAtMs: number;
  seedId: number;
  gravity: number;
}

export interface SimPlayer {
  slot: number;
  id: string;
  name: string;
  isBot: boolean;
  team: TeamId;
  alive: boolean;
  isSpectator: boolean;
  pmove: PmoveState;
  yaw: number;
  pitch: number;
  marker: MarkerId;
  barrel: BarrelId;
  ownedMarkers: Set<MarkerId>;
  lastInputMarker: MarkerId | undefined;
  ammo: number;
  hopperMax: number;
  co2: number;
  co2Max: number;
  co2Size: Co2BottleSize;
  co2Spares: Co2SpareInventory;
  co2SwappingMs: number;
  pendingCo2SwapSize: Co2BottleSize | null;
  noAir: boolean;
  eliminatedPose: EliminatedPose;
  surrenderUntilMs: number;
  gunHeat: number;
  grenades: number;
  smokeGrenades: number;
  nextFireMs: number;
  lastFireMs: number;
  nextGrenadeMs: number;
  nextSmokeMs: number;
  kills: number;
  deaths: number;
  captures: number;
  returns: number;
  assists: number;
  streak: number;
  bestStreak: number;
  pingMs: number;
  pingMeasured: boolean;
  lastAckSeq: number;
  carryingFlagId: string | null;
  respawnAtMs: number;
  spawnIndex: number;
  spectateMode: SpectateMode;
  spectateTargetId: string | null;
  manualSpectate: boolean;
  prevFireHeld: boolean;
  prevJumpHeld: boolean;
  pendingInput: PmoveInput;
  firing: boolean;
  fireHand: MarkerHand;
  lastHumanInputMs: number;
  wantJumpLatch: boolean;
  wantFireLatch: boolean;
  eliminatedThisRound: boolean;
  wantThrowGrenade: boolean;
  latestThrowGrenade: boolean;
  pendingGrenadeCookMs: number;
  grenadeHeld: boolean;
  wantThrowSmoke: boolean;
  latestThrowSmoke: boolean;
  smokeHeld: boolean;
  shotSeq: number;
  dynRef: DynamicPlayerRef;
  recentTaggedBy: Map<string, number>;
  escortBy: Map<string, number>;
  // Fixed-capacity typed-array lag-comp history ring (ZERO per-tick allocations!)
  histTime: Int32Array;
  histX: Float32Array;
  histY: Float32Array;
  histZ: Float32Array;
  histFlags: Uint8Array; // bit 0 = alive, bit 1 = ducked
  histHead: number;
  histCount: number;
}

interface SimProjectile {
  id: number;
  /** Launch facts for awarded tags, never used by ballistics. */
  shotSeq?: number;
  launchTimeMs?: number;
  launchX?: number;
  launchY?: number;
  launchZ?: number;
  ownerId: string;
  team: TeamId;
  color: TeamColor;
  marker: MarkerId;
  fromGrenade: boolean;
  origin: Vec3;
  velocity: Vec3;
  gravity: number;
  dragPerSec: number;
  spawnTimeMs: number;
  expiresAtMs: number;
  ageSec: number;
  curvePhase: number;
  curveAmp: number;
  curveAccelMag: number;
  curveDirH: 1 | -1;
  curveDirV: 1 | -1;
  ownerLagMs: number;
}

interface SimFlag {
  id: string;
  team: 0 | TeamId;
  homeOrigin: Vec3;
  origin: Vec3;
  state: 'home' | 'carried' | 'dropped';
  carrierId: string | null;
  droppedAtMs: number;
  dropperId: string | null;
  dropperGraceUntilMs: number;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function clampLocalOffset(v: number): number {
  const clamped = clamp(v, -63.5, 63.5);
  const rounded = Math.round(clamped * 1000) / 1000;
  return rounded === 0 ? 0 : rounded;
}

export interface ScrimConfigUpdate {
  botsEnabled?: boolean;
  teamsLocked?: boolean;
  readyRequired?: boolean;
  halftimeAtScore?: number;
  swapSides?: boolean;
  startNow?: boolean;
  resetWarmup?: boolean;
}

/**
 * Computes exact player hit zone and yaw-relative local offset `[localForward, localRight, localUp]`
 * in Q2 units clamped cleanly to `[-63.5, 63.5]`.
 */
export function computePlayerHitZone(
  hitOrigin: Vec3,
  playerOrigin: Vec3,
  playerYaw: number,
  ducked: boolean,
): { hitZone: HitZone; hitLocalOffset: Vec3 } {
  const dx = hitOrigin[0] - playerOrigin[0];
  const dy = hitOrigin[1] - playerOrigin[1];
  const dz = hitOrigin[2] - playerOrigin[2];
  const fwdX = Math.cos(playerYaw);
  const fwdY = Math.sin(playerYaw);
  const rightX = Math.sin(playerYaw);
  const rightY = -Math.cos(playerYaw);

  const localForward = clampLocalOffset(dx * fwdX + dy * fwdY);
  const localRight = clampLocalOffset(dx * rightX + dy * rightY);
  const localUp = clampLocalOffset(dz);

  let hitZone: HitZone;
  if (ducked) {
    if (localUp >= -5) hitZone = 'head';
    else if (localUp < -14) hitZone = 'leg';
    else if (localRight <= -8) hitZone = 'arm_l';
    else if (localRight >= 8) hitZone = 'arm_r';
    else hitZone = 'torso';
  } else {
    if (localUp >= 16) hitZone = 'head';
    else if (localUp < -2) hitZone = 'leg';
    else if (localRight <= -8) hitZone = 'arm_l';
    else if (localRight >= 8) hitZone = 'arm_r';
    else hitZone = 'torso';
  }

  return {
    hitZone,
    hitLocalOffset: [localForward, localRight, localUp],
  };
}

function distSq3(a: Vec3, b: Vec3): number {
  const dx = a[0] - b[0];
  const dy = a[1] - b[1];
  const dz = a[2] - b[2];
  return dx * dx + dy * dy + dz * dz;
}

function pointInBox(p: Vec3, mins: Vec3, maxs: Vec3, pad = 24): boolean {
  return (
    p[0] >= mins[0] - pad &&
    p[0] <= maxs[0] + pad &&
    p[1] >= mins[1] - pad &&
    p[1] <= maxs[1] + pad &&
    p[2] >= mins[2] - pad &&
    p[2] <= maxs[2] + pad
  );
}

/**
 * Scalar-unrolled swept segment vs expanded AABB test (slab method) — ZERO allocations!
 */
function segmentVsAabb(
  p0: Vec3,
  p1: Vec3,
  boxOrigin: Vec3,
  mins: Vec3,
  maxs: Vec3,
  ballRadius = 5,
): number | null {
  let tmin = 0;
  let tmax = 1;

  // X slab
  const sx = p0[0];
  const dx = p1[0] - sx;
  const loX = boxOrigin[0] + mins[0] - ballRadius;
  const hiX = boxOrigin[0] + maxs[0] + ballRadius;
  if (dx > -1e-6 && dx < 1e-6) {
    if (sx < loX || sx > hiX) return null;
  } else {
    const inv = 1 / dx;
    let t1 = (loX - sx) * inv;
    let t2 = (hiX - sx) * inv;
    if (t1 > t2) {
      const tmp = t1; t1 = t2; t2 = tmp;
    }
    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return null;
  }

  // Y slab
  const sy = p0[1];
  const dy = p1[1] - sy;
  const loY = boxOrigin[1] + mins[1] - ballRadius;
  const hiY = boxOrigin[1] + maxs[1] + ballRadius;
  if (dy > -1e-6 && dy < 1e-6) {
    if (sy < loY || sy > hiY) return null;
  } else {
    const inv = 1 / dy;
    let t1 = (loY - sy) * inv;
    let t2 = (hiY - sy) * inv;
    if (t1 > t2) {
      const tmp = t1; t1 = t2; t2 = tmp;
    }
    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return null;
  }

  // Z slab
  const sz = p0[2];
  const dz = p1[2] - sz;
  const loZ = boxOrigin[2] + mins[2] - ballRadius;
  const hiZ = boxOrigin[2] + maxs[2] + ballRadius;
  if (dz > -1e-6 && dz < 1e-6) {
    if (sz < loZ || sz > hiZ) return null;
  } else {
    const inv = 1 / dz;
    let t1 = (loZ - sz) * inv;
    let t2 = (hiZ - sz) * inv;
    if (t1 > t2) {
      const tmp = t1; t1 = t2; t2 = tmp;
    }
    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return null;
  }

  return tmin;
}

/**
 * Zero-allocation swept segment vs sphere intersection test returning entry fraction in [0, 1] or null.
 */
function segmentVsSphere(p0: Vec3, p1: Vec3, center: Vec3, radius: number): number | null {
  const dx = p1[0] - p0[0];
  const dy = p1[1] - p0[1];
  const dz = p1[2] - p0[2];
  const fx = p0[0] - center[0];
  const fy = p0[1] - center[1];
  const fz = p0[2] - center[2];
  const c = fx * fx + fy * fy + fz * fz - radius * radius;
  if (c <= 0) return 0;
  const a = dx * dx + dy * dy + dz * dz;
  if (a <= 1e-8) return null;
  const b = 2 * (fx * dx + fy * dy + fz * dz);
  const disc = b * b - 4 * a * c;
  if (disc < 0) return null;
  const t = (-b - Math.sqrt(disc)) / (2 * a);
  return t >= 0 && t <= 1 ? t : null;
}

/**
 * Zero-allocation ray-vs-AABB slab trace against active dynamic solid boxes (doors, plats, intact breakables).
 */
function raycastSolidBoxes(
  start: Vec3,
  end: Vec3,
  boxes: readonly PlatColliderBox[],
  skipId: string | null,
  out: SolidBoxRaycastHit,
): SolidBoxRaycastHit | null {
  const count = boxes.length;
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
    const b = boxes[i];
    if (skipId !== null && b.id === skipId) continue;

    let tEnter = -Infinity;
    let tExit = Infinity;
    let hitAxis = -1;
    let hitSign = 0;

    // X slab
    if (dx > -1e-8 && dx < 1e-8) {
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
    if (dy > -1e-8 && dy < 1e-8) {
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
    if (dz > -1e-8 && dz < 1e-8) {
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
  out.boxId = bestId;
  out.fraction = bestFrac;
  out.hitPos[0] = sx + dx * bestFrac;
  out.hitPos[1] = sy + dy * bestFrac;
  out.hitPos[2] = sz + dz * bestFrac;
  out.normal[0] = bestNX;
  out.normal[1] = bestNY;
  out.normal[2] = bestNZ;
  return out;
}

/**
 * Resolve the crosshair ray and actual launch point for both client prediction
 * and the server. Only the lateral offset changes with hand. Cover still takes
 * precedence over the selected hand, even for moving doors and breakables.
 */
export function traceMarkerShotInto(
  collider: BspCollider,
  solids: readonly PlatColliderBox[] | undefined,
  pose: Pick<PmoveState, 'origin' | 'eyeHeight'>,
  yaw: number,
  pitch: number,
  hand: MarkerHand | undefined,
  muzzle: Vec3,
  dir: Vec3,
): void {
  const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch);
  const fx = cp * cy, fy = cp * sy, fz = Math.sin(pitch);
  const ex = pose.origin[0], ey = pose.origin[1], ez = pose.origin[2] + pose.eyeHeight;
  const eye = SCRATCH_PROBE_A, end = SCRATCH_PROBE_B;
  eye[0] = ex;
  eye[1] = ey;
  eye[2] = ez;
  end[0] = ex + fx * 8192;
  end[1] = ey + fy * 8192;
  end[2] = ez + fz * 8192;
  const tr = collider.traceRayInto(eye, end, MASK_SHOT, SCRATCH_WORLD_TR);
  const dynamic = solids && raycastSolidBoxes(eye, end, solids, null, SCRATCH_SOLID_HIT);
  const hit = dynamic && dynamic.fraction < tr.fraction ? dynamic.hitPos : tr.hit ? tr.endpos : end;
  // The next trace reuses the scratch hit buffers.
  const hx = hit[0], hy = hit[1], hz = hit[2];
  const eyeDist = Math.hypot(hx - ex, hy - ey, hz - ez);
  dir[0] = fx;
  dir[1] = fy;
  dir[2] = fz;
  if (eyeDist <= 24) {
    const safe = Math.min(4, eyeDist * 0.5);
    muzzle[0] = ex + fx * safe;
    muzzle[1] = ey + fy * safe;
    muzzle[2] = ez + fz * safe;
    return;
  }

  // Q2 right is (sin(yaw), -cos(yaw), 0), independent of pitch.
  const right = hand === 2 ? 0 : hand === 1 ? -4 : 4;
  muzzle[0] = ex + fx * 18 + sy * right;
  muzzle[1] = ey + fy * 18 - cy * right;
  muzzle[2] = ez + fz * 18 - 2;
  const guard = collider.traceRayInto(eye, muzzle, MASK_SHOT, SCRATCH_WORLD_TR);
  if (guard.hit || guard.startsolid ||
      (solids && raycastSolidBoxes(eye, muzzle, solids, null, SCRATCH_SOLID_HIT))) {
    muzzle[0] = ex + fx * 6;
    muzzle[1] = ey + fy * 6;
    muzzle[2] = ez + fz * 6;
  }

  const dx = hx - muzzle[0], dy = hy - muzzle[1], dz = hz - muzzle[2];
  const len = Math.hypot(dx, dy, dz);
  if (len > 1e-4) {
    dir[0] = dx / len;
    dir[1] = dy / len;
    dir[2] = dz / len;
  }
}

export class MatchWorld {
  readonly roomId: string;
  readonly roomName: string;
  readonly map: BspMapData;
  readonly publicTagMs: number;
  readonly collider: BspCollider;
  readonly surfaceIndex: MapSurfaceIndex;
  readonly dynamics: MapDynamicsController;
  readonly activeTeamCount: 2 | 4;
  readonly teamColors: TeamColorsMap;
  mode: GameMode;
  settings: RoomSettings = { ...DEFAULT_ROOM_SETTINGS };
  tick = 0;
  serverTimeMs = 0;
  matchElapsedMs = 0;
  roundNumber = 1;
  private lastEliminationTick = -1;
  // A validated rejoin restores the same player id. Keep just the unfinished
  // public tag and the view from the sideline, never a loadout or a live body.
  private readonly pendingTags = new Map<string, { until: number; origin: Vec3; yaw: number }>();
  roundState: 'active' | 'intermission' = 'active';
  roundStartMs = 0;
  roundEndMs = 0;
  roundCountdownMs = 0;
  matchOver = false;
  mvpId: string | null = null;
  voteState: MapVoteState | null = null;
  scrim: ScrimState | null = null;
  scores: TeamScoresMap;

  readonly players = new Map<string, SimPlayer>();
  readonly playerIdToSlot = new Map<string, number>();
  readonly projectiles: SimProjectile[] = [];
  readonly grenades: SimGrenade[] = [];
  readonly smokeClouds: SimSmokeCloud[] = [];
  readonly flags: SimFlag[] = [];
  readonly pickups: SimPickup[] = [];
  readonly droppedItems: SimDroppedItem[] = [];
  metaVersion = 1;

  // Dense hot-loop arrays & spatial structures (zero iterator/GC overhead!)
  private readonly playerList: SimPlayer[] = [];
  private readonly dynPlayerRefs: DynamicPlayerRef[] = [];
  private readonly usedSlots = new Uint8Array(256);
  private readonly baseByTeam: Partial<Record<TeamId, BspBaseZone>> = {};
  private readonly hurtZones: { mins: Vec3; maxs: Vec3 }[] = [];
  private readonly pickupMask: number[] = [];
  private readonly unavailablePickups: number[] = [];
  private readonly pendingGrenadeBursts: PendingGrenadeBurst[] = [];
  private readonly hasMarkerPickups: boolean;
  private readonly voteVotes = new Map<string, number>();
  private mapPool: { name: string; title: string }[] = [];
  private voteRotationCursor = 0;
  private voteEndMs = 0;
  private halftimeResumeAtMs = 0;
  private pendingMapRotation: { mapName: string; mode?: GameMode } | null = null;

  // Flat 2D CSR spatial grid for O(1) pickup proximity checks even on 201-pickup maps like castle1
  private pickupGridMinX = 0;
  private pickupGridMinY = 0;
  private pickupGridW = 1;
  private pickupGridH = 1;
  private pickupCellStart = new Int32Array(2);
  private pickupCellIndices = new Int32Array(0);

  private nextSlot = 1;
  private nextProjId = 1;
  private nextSplatId = 1;
  private nextShotId = 1;
  private nextSmokeCloudId = 1;
  private nextDroppedItemId = 1;
  private nextEventId = 1;
  private spawnCounters: Record<TeamId, number> = { 1: 0, 2: 0, 3: 0, 4: 0 };
  private recentSplats: SplatEvent[] = [];
  private recentKills: KillFeedEvent[] = [];
  // Binary clients receive medals in metadata. A chain may settle or expire
  // without another tag or any other change to the room.
  private readonly medals = new MatchMedals(() => { this.metaVersion++; });
  private recentAnnouncements: AnnouncementEvent[] = [];

  // Classic DP2 Wave 6 Mode runtime state (KOTH / Siege / Pong)
  private hillOrigin: Vec3 = [0, 0, 24];
  private hillRadius = KOTH_HILL_RADIUS;
  private hillOwnerTeam: TeamId | 0 = 0;
  private hillCapturingTeam: TeamId | 0 = 0;
  private hillCaptureProgress = 0;
  private hillContested = false;
  private kothTickAccumMs = 0;

  private siegeAttackerTeam: TeamId = 1;
  private siegeDefenderTeam: TeamId = 2;
  private siegeTimeRemainingMs = SIEGE_ROUND_TIME_MS;
  private siegeObjectiveOrigin: Vec3 = [400, 0, 64];
  private siegeObjectiveRadius = SIEGE_OBJECTIVE_RADIUS;
  private siegeBreachProgress = 0;

  private pongHomeOrigin: Vec3 = [0, 0, 64];
  private pongOrigin: Vec3 = [0, 0, 64];
  private pongVelocity: Vec3 = [0, 0, 0];
  private pongRadius = PONG_ORB_RADIUS;
  private pongLastTouchTeam: TeamId | 0 = 0;
  private pongGoalTeam1: Vec3 = [-400, 0, 64];
  private pongGoalTeam2: Vec3 = [400, 0, 64];
  private pongGoalRadius = PONG_GOAL_RADIUS;
  private pongStuckMs = 0;

  constructor(
    roomId: string,
    roomName: string,
    map: BspMapData,
    mode: GameMode = 'ctf',
    settings?: Partial<RoomSettings>,
    mapPool?: readonly { name: string; title: string }[],
  ) {
    this.roomId = roomId;
    this.roomName = roomName;
    this.map = map;
    this.publicTagMs = publicCtfRespawnMs(map);
    this.collider = new BspCollider(map);
    this.surfaceIndex = new MapSurfaceIndex(map);
    this.dynamics = new MapDynamicsController(map);
    this.mode = mode;
    this.settings = normalizeRoomSettings(settings);

    const hasTeam34 =
      map.spawns.some((s) => s.team === 3 || s.team === 4) ||
      map.flags.some((f) => f.team === 3 || f.team === 4) ||
      map.bases.some((b) => b.team === 3 || b.team === 4);
    this.activeTeamCount = map.activeTeamCount ?? (hasTeam34 ? 4 : 2);
    this.teamColors =
      this.activeTeamCount === 4
        ? {
            1: getTeamColor(map.teamColors, 1),
            2: getTeamColor(map.teamColors, 2),
            3: getTeamColor(map.teamColors, 3),
            4: getTeamColor(map.teamColors, 4),
          }
        : {
            1: getTeamColor(map.teamColors, 1),
            2: getTeamColor(map.teamColors, 2),
          };
    this.scores = this.activeTeamCount === 4 ? { 1: 0, 2: 0, 3: 0, 4: 0 } : { 1: 0, 2: 0 };

    if (mapPool && mapPool.length > 0) {
      this.mapPool = mapPool.map((m) => ({ name: m.name, title: m.title }));
    }
    this.hasMarkerPickups = map.pickups.some((pk) => pk.kind === 'marker');
    for (const b of map.bases) {
      if (isTeamId(b.team)) {
        this.baseByTeam[b.team] = b;
      }
    }
    this.initHurtZones(map);
    this.initModeRuntimeState();
    this.resetFlags();
    this.initPickups();
  }

  getTeamColorFor(team: TeamId): TeamColor {
    return getTeamColor(this.teamColors, team);
  }

  private cloneScrimState(): ScrimState | undefined {
    if (!this.scrim) return undefined;
    return {
      ...this.scrim,
      readyPlayerIds: this.scrim.readyPlayerIds.slice(),
    };
  }

  isScrimWarmup(): boolean {
    return Boolean(this.scrim?.isScrim && this.scrim.phase === 'warmup');
  }

  private isPlayInterrupted(): boolean {
    return (
      this.matchOver ||
      this.roundState === 'intermission' ||
      this.scrim?.phase === 'halftime'
    );
  }

  private isCountdownFrozen(): boolean {
    return this.roundCountdownMs > 0 || this.scrim?.phase === 'halftime';
  }

  enableScrim(
    slug: string,
    opts?: {
      botsEnabled?: boolean;
      teamsLocked?: boolean;
      readyRequired?: boolean;
      halftimeAtScore?: number;
      hostPlayerId?: string | null;
    },
  ): ScrimState {
    let hostPlayerId: string | null;
    if (opts?.hostPlayerId !== undefined) {
      hostPlayerId = opts.hostPlayerId;
    } else {
      hostPlayerId = null;
      for (const pl of this.players.values()) {
        if (!pl.isBot) {
          hostPlayerId = pl.id;
          break;
        }
      }
    }
    const defaultHalftime = Math.max(
      1,
      Math.floor(getEffectiveScoreLimit(this.mode, this.settings) / 2),
    );
    const halftimeAtScore =
      opts?.halftimeAtScore !== undefined && Number.isFinite(opts.halftimeAtScore)
        ? Math.max(0, Math.floor(opts.halftimeAtScore))
        : defaultHalftime;
    this.halftimeResumeAtMs = 0;
    this.scrim = {
      isScrim: true,
      slug,
      hostPlayerId,
      botsEnabled: Boolean(opts?.botsEnabled),
      teamsLocked: Boolean(opts?.teamsLocked),
      readyRequired: opts?.readyRequired ?? true,
      readyPlayerIds: [],
      halftimeAtScore,
      halftimeSwapped: false,
      phase: 'warmup',
    };
    this.metaVersion++;
    return this.cloneScrimState()!;
  }

  setScrimReady(
    playerId: string,
    ready: boolean,
  ): { ok: boolean; started?: boolean; error?: string } {
    const scrim = this.scrim;
    if (!scrim || !scrim.isScrim) {
      return { ok: false, error: 'This room is not a scrim.' };
    }
    const p = this.players.get(playerId);
    if (!p || p.isBot) {
      return { ok: false, error: 'Only human players in the scrim can ready up.' };
    }
    const idx = scrim.readyPlayerIds.indexOf(playerId);
    if (ready) {
      if (idx === -1) scrim.readyPlayerIds.push(playerId);
    } else if (idx !== -1) {
      scrim.readyPlayerIds.splice(idx, 1);
    }
    this.metaVersion++;

    let started = false;
    if (scrim.phase === 'warmup' && scrim.readyRequired) {
      const allHumans: SimPlayer[] = [];
      const activeHumans: SimPlayer[] = [];
      for (let i = 0; i < this.playerList.length; i++) {
        const pl = this.playerList[i];
        if (pl.isBot) continue;
        allHumans.push(pl);
        if (!pl.isSpectator && !pl.manualSpectate) {
          activeHumans.push(pl);
        }
      }
      const eligibleHumans = activeHumans.length > 0 ? activeHumans : allHumans;
      if (
        eligibleHumans.length >= 1 &&
        eligibleHumans.every((h) => scrim.readyPlayerIds.includes(h.id))
      ) {
        this.startScrimLive();
        started = true;
      }
    }
    return { ok: true, started };
  }

  startScrimLive(): boolean {
    if (!this.scrim || !this.scrim.isScrim) return false;
    for (let t = 1 as TeamId; t <= this.activeTeamCount; t = (t + 1) as TeamId) {
      this.scores[t] = 0;
    }
    this.matchElapsedMs = 0;
    this.matchOver = false;
    this.mvpId = null;
    this.voteState = null;
    this.voteVotes.clear();
    this.pendingMapRotation = null;
    this.roundState = 'active';
    this.roundEndMs = 0;
    this.roundNumber = 1;
    this.halftimeResumeAtMs = 0;
    this.recentKills.length = 0;
    this.scrim.halftimeSwapped = false;
    this.scrim.phase = 'live';
    this.resetRound(true);
    this.startRoundCountdown(ROUND_COUNTDOWN_MS);
    this.pushAnnouncement('SCRIM LIVE — GLHF!', 'neutral', { kind: 'scrim' });
    return true;
  }

  swapScrimSides(): void {
    const teamCount = this.activeTeamCount;
    for (let i = 0; i < this.playerList.length; i++) {
      const p = this.playerList[i];
      this.dropCarriedFlag(p);
      if (!p.isSpectator && !p.manualSpectate) {
        p.team = (((p.team % teamCount) + 1) as TeamId);
      }
    }
    const prevScores: TeamScoresMap = { ...this.scores };
    for (let t = 1 as TeamId; t <= teamCount; t = (t + 1) as TeamId) {
      const nextTeam = (((t % teamCount) + 1) as TeamId);
      this.scores[nextTeam] = getTeamScore(prevScores, t);
    }
    this.resetRound();
    this.metaVersion++;
  }

  updateScrimConfig(
    actorId: string,
    cfg: ScrimConfigUpdate,
  ): { ok: boolean; error?: string; botsEnabledChanged?: boolean } {
    const scrim = this.scrim;
    if (!scrim || !scrim.isScrim) {
      return { ok: false, error: 'This room is not a scrim.' };
    }
    if (actorId !== scrim.hostPlayerId) {
      return { ok: false, error: 'Only the scrim host can change scrim settings.' };
    }

    let botsEnabledChanged = false;
    if (typeof cfg.botsEnabled === 'boolean') {
      if (scrim.botsEnabled !== cfg.botsEnabled) {
        scrim.botsEnabled = cfg.botsEnabled;
        botsEnabledChanged = true;
      }
    }
    if (typeof cfg.teamsLocked === 'boolean') {
      scrim.teamsLocked = cfg.teamsLocked;
    }
    if (typeof cfg.readyRequired === 'boolean') {
      scrim.readyRequired = cfg.readyRequired;
    }
    if (typeof cfg.halftimeAtScore === 'number' && Number.isFinite(cfg.halftimeAtScore)) {
      scrim.halftimeAtScore = Math.max(0, Math.floor(cfg.halftimeAtScore));
    }

    if (cfg.resetWarmup) {
      scrim.phase = 'warmup';
      scrim.halftimeSwapped = false;
      scrim.readyPlayerIds = [];
      this.halftimeResumeAtMs = 0;
      this.roundCountdownMs = 0;
      this.matchElapsedMs = 0;
      this.matchOver = false;
      this.mvpId = null;
      this.voteState = null;
      this.voteVotes.clear();
      this.pendingMapRotation = null;
      this.roundState = 'active';
      this.roundEndMs = 0;
      this.roundNumber = 1;
      this.recentKills.length = 0;
      for (let t = 1 as TeamId; t <= this.activeTeamCount; t = (t + 1) as TeamId) {
        this.scores[t] = 0;
      }
      this.resetRound(true);
      this.pushAnnouncement('Scrim reset to warmup.', 'neutral', { kind: 'scrim' });
    } else {
      if (cfg.swapSides) {
        this.swapScrimSides();
        this.pushAnnouncement('Scrim sides swapped!', 'neutral', { kind: 'scrim' });
      }
      if (cfg.startNow) {
        this.startScrimLive();
      }
    }

    this.metaVersion++;
    return { ok: true, botsEnabledChanged };
  }

  startRoundCountdown(ms = ROUND_COUNTDOWN_MS): void {
    const clampedMs = Number.isFinite(ms) ? Math.max(0, Math.round(ms)) : ROUND_COUNTDOWN_MS;
    this.roundCountdownMs = clampedMs;
    if (this.scrim?.isScrim && this.scrim.phase === 'halftime') {
      this.halftimeResumeAtMs = this.serverTimeMs + clampedMs;
    }
    if (clampedMs > 0) {
      // Clear any stray projectiles, grenades, pending bursts, or smoke so zero pre-breakout tags can happen
      this.projectiles.length = 0;
      this.grenades.length = 0;
      this.pendingGrenadeBursts.length = 0;
      this.smokeClouds.length = 0;

      const activeSolids = this.dynamics.hasDynamicEntities
        ? this.dynamics.getActiveSolidBoxes()
        : null;
      const smokeEnabled = getEffectiveSmokeGrenadesEnabled(this.settings);

      for (let i = 0; i < this.playerList.length; i++) {
        const p = this.playerList[i];
        this.clearPlayerInputs(p);
        p.prevFireHeld = false;
        p.prevJumpHeld = false;
        if (!p.alive) continue;

        // Zero residual velocity & movement latches and settle cleanly onto ground without moving XY
        p.pmove.velocity[0] = 0;
        p.pmove.velocity[1] = 0;
        p.pmove.velocity[2] = 0;
        p.pmove.jumpHeld = false;
        p.pmove.rampSliding = false;
        p.pmove.crouchSliding = false;
        p.pmove.stepDeltaZ = 0;
        p.pmove.waterJumpTime = 0;

        const maxs = p.pmove.ducked ? PLAYER_DUCK_MAXS : PLAYER_STAND_MAXS;
        const px = p.pmove.origin[0];
        const py = p.pmove.origin[1];
        const pz = p.pmove.origin[2];
        SCRATCH_PROBE_A[0] = px;
        SCRATCH_PROBE_A[1] = py;
        SCRATCH_PROBE_A[2] = pz + 2;
        SCRATCH_PROBE_B[0] = px;
        SCRATCH_PROBE_B[1] = py;
        SCRATCH_PROBE_B[2] = pz - 128;
        const floorTr = this.collider.traceBoxInto(
          PLAYER_MINS,
          maxs,
          SCRATCH_PROBE_A,
          SCRATCH_PROBE_B,
          MASK_PLAYERSOLID,
          SCRATCH_WORLD_TR,
        );
        let hasFloor = floorTr.hit && !floorTr.startsolid && floorTr.planeNormal[2] >= 0.7;
        let floorZ = floorTr.endpos[2];
        if (activeSolids && activeSolids.length > 0) {
          for (let si = 0; si < activeSolids.length; si++) {
            const box = activeSolids[si];
            if (
              px + maxs[0] > box.mins[0] &&
              px + PLAYER_MINS[0] < box.maxs[0] &&
              py + maxs[1] > box.mins[1] &&
              py + PLAYER_MINS[1] < box.maxs[1]
            ) {
              const topOriginZ = box.maxs[2] - PLAYER_MINS[2];
              if (topOriginZ <= pz + 2 && topOriginZ >= pz - 128 && (!hasFloor || topOriginZ > floorZ)) {
                floorZ = topOriginZ;
                hasFloor = true;
              }
            }
          }
        }
        if (hasFloor) {
          p.pmove.origin[2] = floorZ + 0.05;
          p.pmove.onGround = true;
          p.dynRef.onGround = true;
        }

        // Fresh breakout readiness: full hopper/CO2/grenades, zero heat & zero stale cooldowns
        p.gunHeat = 0;
        p.ammo = p.hopperMax;
        p.co2 = p.co2Max;
        p.co2Spares = createDefaultCo2Spares();
        p.co2SwappingMs = 0;
        p.pendingCo2SwapSize = null;
        p.noAir = false;
        p.grenades = MAX_GRENADES;
        p.smokeGrenades = smokeEnabled ? SMOKE_START_COUNT : 0;
        p.nextFireMs = 0;
        p.nextGrenadeMs = 0;
        p.nextSmokeMs = 0;
        p.recentTaggedBy.clear();
      }
    } else {
      this.roundStartMs = this.serverTimeMs;
    }
    this.metaVersion++;
  }

  recordAssistTag(victimId: string, attackerId: string): void {
    if (victimId === attackerId) return;
    const victim = this.players.get(victimId);
    const attacker = this.players.get(attackerId);
    if (!victim || !attacker || !victim.alive || victim.team === attacker.team) return;
    victim.recentTaggedBy.set(attackerId, this.serverTimeMs);
  }

  computeAliveCounts(): TeamAliveMap {
    let a1 = 0;
    let a2 = 0;
    let a3 = 0;
    let a4 = 0;
    for (let i = 0; i < this.playerList.length; i++) {
      const p = this.playerList[i];
      if (!p.alive || p.isSpectator || p.manualSpectate) continue;
      if (p.team === 1) a1++;
      else if (p.team === 2) a2++;
      else if (p.team === 3) a3++;
      else if (p.team === 4) a4++;
    }
    return this.activeTeamCount === 4
      ? { 1: a1, 2: a2, 3: a3, 4: a4 }
      : { 1: a1, 2: a2 };
  }

  getMatchTimeRemainingMs(): number {
    const timeLimitSec = getEffectiveTimeLimitSec(this.settings);
    return timeLimitSec > 0 ? Math.max(0, Math.round(timeLimitSec * 1000 - this.matchElapsedMs)) : 0;
  }

  computeMvpId(): string | null {
    let best: SimPlayer | null = null;
    let bestWeight = -1;
    for (let i = 0; i < this.playerList.length; i++) {
      const p = this.playerList[i];
      const weight = p.captures * 4 + p.kills * 2 + p.returns * 2 + p.assists;
      if (
        !best ||
        weight > bestWeight ||
        (weight === bestWeight && p.deaths < best.deaths) ||
        (weight === bestWeight && p.deaths === best.deaths && !p.isBot && best.isBot)
      ) {
        best = p;
        bestWeight = weight;
      }
    }
    return best ? best.id : null;
  }

  setMapPool(entries: readonly { name: string; title: string }[]): void {
    this.mapPool = entries.map((m) => ({ name: m.name, title: m.title }));
  }

  isLineBlockedBySmoke(a: Vec3, b: Vec3): boolean {
    return isSegmentBlockedBySmoke(a, b, this.smokeClouds);
  }

  consumePendingMapRotation(): { mapName: string; mode?: GameMode } | null {
    const rot = this.pendingMapRotation;
    this.pendingMapRotation = null;
    return rot;
  }

  private isEliminationStyleMode(): boolean {
    return this.mode === 'elim' || this.mode === 'duel';
  }

  private isRespawnMode(): boolean {
    return (
      this.mode === 'ctf' ||
      this.mode === 'instagib' ||
      this.mode === 'koth' ||
      this.mode === 'tdm' ||
      this.mode === 'siege' ||
      this.mode === 'pong'
    );
  }

  private resolveTeamAnchor(team: TeamId): Vec3 {
    const base = this.baseByTeam[team];
    if (base) {
      if (base.center) {
        return [base.center[0], base.center[1], base.center[2]];
      }
      return [
        (base.mins[0] + base.maxs[0]) * 0.5,
        (base.mins[1] + base.maxs[1]) * 0.5,
        (base.mins[2] + base.maxs[2]) * 0.5,
      ];
    }
    for (let i = 0; i < this.map.flags.length; i++) {
      const f = this.map.flags[i];
      if (f.team === team) {
        return [f.origin[0], f.origin[1], f.origin[2]];
      }
    }
    let sx = 0;
    let sy = 0;
    let sz = 0;
    let count = 0;
    for (let i = 0; i < this.map.spawns.length; i++) {
      const sp = this.map.spawns[i];
      if (sp.team === team) {
        sx += sp.origin[0];
        sy += sp.origin[1];
        sz += sp.origin[2];
        count++;
      }
    }
    if (count > 0) {
      return [sx / count, sy / count, sz / count];
    }
    if (team === 1) return [-400, 0, 64];
    if (team === 2) return [400, 0, 64];
    if (team === 3) return [0, 400, 64];
    return [0, -400, 64];
  }

  private snapPointToFloor(
    x: number,
    y: number,
    zHint: number,
    zAboveFloor: number,
    checkOrbBox = false,
  ): Vec3 {
    const startOffsets = [160, 32, 0];
    let outZ = zHint;
    for (let i = 0; i < startOffsets.length; i++) {
      SCRATCH_PROBE_A[0] = x;
      SCRATCH_PROBE_A[1] = y;
      SCRATCH_PROBE_A[2] = zHint + startOffsets[i];
      SCRATCH_PROBE_B[0] = x;
      SCRATCH_PROBE_B[1] = y;
      SCRATCH_PROBE_B[2] = zHint - 512;
      const tr = this.collider.traceRayInto(
        SCRATCH_PROBE_A,
        SCRATCH_PROBE_B,
        MASK_SHOT,
        SCRATCH_WORLD_TR,
      );
      if (tr.hit && !tr.startsolid) {
        outZ = tr.endpos[2] + zAboveFloor;
        break;
      }
    }
    if (checkOrbBox) {
      for (let lift = 0; lift <= 96; lift += 16) {
        SCRATCH_PROBE_A[0] = x;
        SCRATCH_PROBE_A[1] = y;
        SCRATCH_PROBE_A[2] = outZ + lift;
        const tr = this.collider.traceBoxInto(
          PONG_ORB_MINS,
          PONG_ORB_MAXS,
          SCRATCH_PROBE_A,
          SCRATCH_PROBE_A,
          MASK_SHOT,
          SCRATCH_WORLD_TR,
        );
        if (!tr.startsolid && !tr.allsolid) {
          outZ += lift;
          break;
        }
      }
    }
    return [x, y, outZ];
  }

  private resolveMidfieldAnchor(zAboveFloor: number, checkOrbBox = false): Vec3 {
    // 1. Neutral center flag (team === 0) if present
    for (let i = 0; i < this.map.flags.length; i++) {
      const f = this.map.flags[i];
      if (f.team === 0) {
        return this.snapPointToFloor(f.origin[0], f.origin[1], f.origin[2], zAboveFloor, checkOrbBox);
      }
    }
    // 2. Midpoint between Team 1 & Team 2 flags, bases, or spawns
    let f1: Vec3 | null = null;
    let f2: Vec3 | null = null;
    for (let i = 0; i < this.map.flags.length; i++) {
      const f = this.map.flags[i];
      if (f.team === 1 && !f1) f1 = f.origin;
      else if (f.team === 2 && !f2) f2 = f.origin;
    }
    const a1 = f1 ?? this.resolveTeamAnchor(1);
    const a2 = f2 ?? this.resolveTeamAnchor(2);
    const mx = (a1[0] + a2[0]) * 0.5;
    const my = (a1[1] + a2[1]) * 0.5;
    const mz = (a1[2] + a2[2]) * 0.5;
    return this.snapPointToFloor(mx, my, mz, zAboveFloor, checkOrbBox);
  }

  private initModeRuntimeState(): void {
    // KOTH
    this.hillOrigin = this.resolveMidfieldAnchor(24, false);
    this.hillRadius = KOTH_HILL_RADIUS;
    this.hillOwnerTeam = 0;
    this.hillCapturingTeam = 0;
    this.hillCaptureProgress = 0;
    this.hillContested = false;
    this.kothTickAccumMs = 0;

    // Siege
    this.siegeAttackerTeam = 1;
    this.siegeDefenderTeam = 2;
    this.siegeTimeRemainingMs = SIEGE_ROUND_TIME_MS;
    this.siegeObjectiveOrigin = this.resolveTeamAnchor(this.siegeDefenderTeam);
    this.siegeObjectiveRadius = SIEGE_OBJECTIVE_RADIUS;
    this.siegeBreachProgress = 0;

    // Pong
    this.pongGoalTeam1 = this.resolveTeamAnchor(1);
    this.pongGoalTeam2 = this.resolveTeamAnchor(2);
    this.pongHomeOrigin = this.resolveMidfieldAnchor(PONG_ORB_RADIUS + 8, true);
    this.pongRadius = PONG_ORB_RADIUS;
    this.pongGoalRadius = PONG_GOAL_RADIUS;
    this.resetPongOrb();
  }

  private initHurtZones(map: BspMapData): void {
    for (let i = 0; i < map.entities.length; i++) {
      const ent = map.entities[i];
      if (ent.classname.toLowerCase() !== 'trigger_hurt') continue;
      const rawFlags = ent.properties.spawnflags ?? ent.properties.SPAWNFLAGS;
      const spawnflags = rawFlags !== undefined ? Math.trunc(Number(rawFlags)) : 0;
      if (Number.isFinite(spawnflags) && (spawnflags & 1) !== 0) continue;

      let modelIndex = ent.modelIndex;
      if (modelIndex === undefined) {
        const rawModel = ent.properties.model ?? ent.properties.MODEL;
        if (typeof rawModel === 'string' && rawModel.startsWith('*')) {
          const parsed = Number(rawModel.slice(1));
          if (Number.isInteger(parsed) && parsed > 0) modelIndex = parsed;
        }
      }
      if (modelIndex !== undefined) {
        const sub =
          map.submodels[modelIndex]?.index === modelIndex
            ? map.submodels[modelIndex]
            : map.submodels.find((s) => s.index === modelIndex);
        if (sub) {
          const ox = (sub.origin[0] ?? 0) + (ent.origin?.[0] ?? 0);
          const oy = (sub.origin[1] ?? 0) + (ent.origin?.[1] ?? 0);
          const oz = (sub.origin[2] ?? 0) + (ent.origin?.[2] ?? 0);
          const x0 = sub.mins[0] + ox;
          const y0 = sub.mins[1] + oy;
          const z0 = sub.mins[2] + oz;
          const x1 = sub.maxs[0] + ox;
          const y1 = sub.maxs[1] + oy;
          const z1 = sub.maxs[2] + oz;
          this.hurtZones.push({
            mins: [Math.min(x0, x1), Math.min(y0, y1), Math.min(z0, z1)],
            maxs: [Math.max(x0, x1), Math.max(y0, y1), Math.max(z0, z1)],
          });
          continue;
        }
      }
      if (ent.origin) {
        const o = ent.origin;
        this.hurtZones.push({
          mins: [o[0] - 32, o[1] - 32, o[2] - 16],
          maxs: [o[0] + 32, o[1] + 32, o[2] + 32],
        });
      }
    }
  }

  private resetPongOrb(): void {
    this.pongOrigin[0] = this.pongHomeOrigin[0];
    this.pongOrigin[1] = this.pongHomeOrigin[1];
    this.pongOrigin[2] = this.pongHomeOrigin[2];
    this.pongVelocity[0] = 0;
    this.pongVelocity[1] = 0;
    this.pongVelocity[2] = 0;
    this.pongLastTouchTeam = 0;
    this.pongStuckMs = 0;
  }

  private clampPongVelocity(): void {
    const vx = this.pongVelocity[0];
    const vy = this.pongVelocity[1];
    const vz = this.pongVelocity[2];
    const spdSq = vx * vx + vy * vy + vz * vz;
    const maxSq = PONG_ORB_MAX_SPEED * PONG_ORB_MAX_SPEED;
    if (spdSq > maxSq) {
      const scale = PONG_ORB_MAX_SPEED / Math.sqrt(spdSq);
      this.pongVelocity[0] = vx * scale;
      this.pongVelocity[1] = vy * scale;
      this.pongVelocity[2] = vz * scale;
    }
  }

  private countHumans(): number {
    let humans = 0;
    for (let i = 0; i < this.playerList.length; i++) {
      if (!this.playerList[i].isBot) humans++;
    }
    return humans;
  }

  getRuleset(): Readonly<RulesetConfig> {
    return RULESET_PRESETS[this.settings.ruleset];
  }

  private get publicCtfRounds(): boolean {
    return this.mode === 'ctf' && !!this.settings.publicCtfRounds && !this.scrim?.isScrim;
  }

  updateSettings(partial: Partial<RoomSettings>): RoomSettings {
    const prevRuleset = this.settings.ruleset;
    // Clients can tune a preset, but only the room builder chooses the scoring format.
    this.settings = normalizeRoomSettings(
      { ...partial, publicCtfRounds: this.settings.publicCtfRounds }, this.settings,
    );
    const nextRuleset = this.getRuleset();
    const smokeEnabled = getEffectiveSmokeGrenadesEnabled(this.settings);
    if (this.settings.ruleset !== prevRuleset || !smokeEnabled) {
      for (let i = 0; i < this.playerList.length; i++) {
        const p = this.playerList[i];
        if (!nextRuleset.gunOverheat) p.gunHeat = 0;
        if (!smokeEnabled) p.smokeGrenades = 0;
        if (this.mode !== 'instagib' && !nextRuleset.pickupProgression) {
          for (let k = 0; k < QUICK_SLOTS.length; k++) {
            p.ownedMarkers.add(QUICK_SLOTS[k]);
          }
        }
      }
    }
    this.metaVersion++;
    return { ...this.settings };
  }

  private resetFlags(): void {
    this.flags.length = 0;
    if (
      this.mode === 'duel' ||
      this.mode === 'instagib' ||
      this.mode === 'koth' ||
      this.mode === 'tdm' ||
      this.mode === 'siege' ||
      this.mode === 'pong'
    ) {
      return;
    }
    for (const f of this.map.flags) {
      if (f.team > this.activeTeamCount) continue;
      this.flags.push({
        id: f.id,
        team: f.team,
        homeOrigin: [...f.origin] as Vec3,
        origin: [...f.origin] as Vec3,
        state: 'home',
        carrierId: null,
        droppedAtMs: 0,
        dropperId: null,
        dropperGraceUntilMs: 0,
      });
    }
  }

  private initPickups(): void {
    this.pickups.length = 0;
    this.unavailablePickups.length = 0;

    const raw: { id: string; kind: PickupKind; subtype: string; origin: Vec3 }[] =
      this.map.pickups.map((rp) => ({
        id: rp.id,
        kind: rp.kind,
        subtype: rp.subtype,
        origin: rp.origin,
      }));
    let smokeSeq = 0;
    for (let i = 0; i < this.map.entities.length; i++) {
      const ent = this.map.entities[i];
      if (!ent.origin) continue;
      if (ent.classname.toLowerCase() === 'item_pballsmoke') {
        raw.push({
          id: `p_smoke_${smokeSeq++}`,
          kind: 'grenade',
          subtype: 'smoke',
          origin: ent.origin,
        });
      }
    }
    const n = raw.length;
    const words = Math.ceil(n / 32);
    this.pickupMask.length = words;
    for (let w = 0; w < words; w++) this.pickupMask[w] = 0;

    let minGX = Infinity;
    let maxGX = -Infinity;
    let minGY = Infinity;
    let maxGY = -Infinity;

    for (let i = 0; i < n; i++) {
      const rp = raw[i];
      const ox = rp.origin[0];
      const oy = rp.origin[1];
      let oz = rp.origin[2];

      // Gently settle onto floor if floating slightly above geometry
      SCRATCH_PROBE_A[0] = ox;
      SCRATCH_PROBE_A[1] = oy;
      SCRATCH_PROBE_A[2] = oz + 12;
      SCRATCH_PROBE_B[0] = ox;
      SCRATCH_PROBE_B[1] = oy;
      SCRATCH_PROBE_B[2] = oz - 48;
      const tr = this.collider.traceBoxInto(
        PICKUP_SETTLE_MINS,
        PICKUP_SETTLE_MAXS,
        SCRATCH_PROBE_A,
        SCRATCH_PROBE_B,
        MASK_SHOT,
        SCRATCH_WORLD_TR,
      );
      if (tr.hit && !tr.startsolid && tr.planeNormal[2] > 0.6) {
        oz = tr.endpos[2] + 8;
      }

      const kind = rp.kind;
      this.pickups.push({
        index: i,
        id: rp.id,
        kind,
        subtype: rp.subtype,
        origin: [ox, oy, oz],
        available: true,
        respawnAtMs: 0,
        respawnMs: PICKUP_RESPAWN_MS[kind] ?? 15_000,
      });
      this.pickupMask[i >>> 5] |= 1 << (i & 31);

      const gx = Math.floor(ox / PICKUP_CELL_SIZE);
      const gy = Math.floor(oy / PICKUP_CELL_SIZE);
      if (gx < minGX) minGX = gx;
      if (gx > maxGX) maxGX = gx;
      if (gy < minGY) minGY = gy;
      if (gy > maxGY) maxGY = gy;
    }

    if (n === 0 || !Number.isFinite(minGX)) {
      this.pickupGridMinX = 0;
      this.pickupGridMinY = 0;
      this.pickupGridW = 1;
      this.pickupGridH = 1;
      this.pickupCellStart = new Int32Array(2);
      this.pickupCellIndices = new Int32Array(0);
      return;
    }

    this.pickupGridMinX = minGX;
    this.pickupGridMinY = minGY;
    this.pickupGridW = Math.max(1, maxGX - minGX + 1);
    this.pickupGridH = Math.max(1, maxGY - minGY + 1);
    const numCells = this.pickupGridW * this.pickupGridH;
    const counts = new Int32Array(numCells);

    for (let i = 0; i < n; i++) {
      const p = this.pickups[i];
      const gx = Math.floor(p.origin[0] / PICKUP_CELL_SIZE) - this.pickupGridMinX;
      const gy = Math.floor(p.origin[1] / PICKUP_CELL_SIZE) - this.pickupGridMinY;
      counts[gy * this.pickupGridW + gx]++;
    }

    this.pickupCellStart = new Int32Array(numCells + 1);
    let total = 0;
    for (let c = 0; c < numCells; c++) {
      this.pickupCellStart[c] = total;
      total += counts[c];
    }
    this.pickupCellStart[numCells] = total;

    this.pickupCellIndices = new Int32Array(total);
    const cursor = new Int32Array(this.pickupCellStart.subarray(0, numCells));
    for (let i = 0; i < n; i++) {
      const p = this.pickups[i];
      const gx = Math.floor(p.origin[0] / PICKUP_CELL_SIZE) - this.pickupGridMinX;
      const gy = Math.floor(p.origin[1] / PICKUP_CELL_SIZE) - this.pickupGridMinY;
      const ci = gy * this.pickupGridW + gx;
      this.pickupCellIndices[cursor[ci]++] = i;
    }
  }

  private resetPickups(): void {
    this.unavailablePickups.length = 0;
    for (let i = 0; i < this.pickups.length; i++) {
      const pk = this.pickups[i];
      pk.available = true;
      pk.respawnAtMs = 0;
      this.pickupMask[i >>> 5] |= 1 << (i & 31);
    }
    this.metaVersion++;
  }

  getPickupMask(): number[] {
    return this.pickupMask.slice();
  }

  getPickupSnapshots(): PickupSnapshot[] {
    return this.pickups.map((pk) => ({
      id: pk.id,
      kind: pk.kind,
      subtype: pk.subtype,
      origin: [pk.origin[0], pk.origin[1], pk.origin[2]],
      available: pk.available,
    }));
  }

  private allocateSlot(): number {
    for (let tries = 0; tries < 254; tries++) {
      const candidate = this.nextSlot++;
      if (this.nextSlot > 254) this.nextSlot = 1;
      if (this.usedSlots[candidate] === 0) {
        this.usedSlots[candidate] = 1;
        return candidate;
      }
    }
    const fallback = this.nextSlot++;
    if (this.nextSlot > 65000) this.nextSlot = 1;
    return fallback;
  }

  chooseBalancedTeam(excludePlayerId?: string): TeamId {
    const humans: [number, number, number, number, number] = [0, 0, 0, 0, 0];
    const totals: [number, number, number, number, number] = [0, 0, 0, 0, 0];
    for (let i = 0; i < this.playerList.length; i++) {
      const p = this.playerList[i];
      if (p.id === excludePlayerId || p.isSpectator || p.manualSpectate) continue;
      totals[p.team]++;
      if (!p.isBot) humans[p.team]++;
    }
    let best: TeamId = 1;
    for (let t = 2 as TeamId; t <= this.activeTeamCount; t = (t + 1) as TeamId) {
      if (
        humans[t] < humans[best] ||
        (humans[t] === humans[best] && totals[t] < totals[best])
      ) {
        best = t;
      }
    }
    return best;
  }

  addPlayer(id: string, name: string, isBot: boolean, preferredTeam?: TeamId): SimPlayer {
    const team: TeamId =
      preferredTeam && isTeamId(preferredTeam) && preferredTeam <= this.activeTeamCount
        ? preferredTeam
        : this.chooseBalancedTeam();
    const slot = this.allocateSlot();
    const initialOrigin: Vec3 = [0, 0, 64];
    const initialVelocity: Vec3 = [0, 0, 0];
    const dynRef: DynamicPlayerRef = {
      id,
      alive: false,
      origin: initialOrigin,
      velocity: initialVelocity,
      ducked: false,
      onGround: false,
    };
    const defaultCo2Size: Co2BottleSize = '12oz';
    const defaultCo2Cap = CO2_BOTTLE_PROFILES[defaultCo2Size].capacity;
    const player: SimPlayer = {
      slot,
      id,
      name,
      isBot,
      team,
      alive: false,
      isSpectator: false,
      pmove: {
        origin: initialOrigin,
        velocity: initialVelocity,
        onGround: false,
        jumpHeld: false,
        ducked: false,
        rampSliding: false,
        crouchSliding: false,
        eyeHeight: STAND_EYE_Z,
      },
      yaw: 0,
      pitch: 0,
      marker: this.mode === 'instagib' ? 'pgp' : 'autococker',
      barrel: this.mode === 'instagib' ? 'steel' : 'chrome',
      ownedMarkers: new Set<MarkerId>(this.mode === 'instagib' ? ['pgp'] : ['autococker', 'pgp']),
      lastInputMarker: undefined,
      ammo: this.mode === 'instagib' ? INSTAGIB_AMMO : 200,
      hopperMax: this.mode === 'instagib' ? INSTAGIB_AMMO : 200,
      co2: defaultCo2Cap,
      co2Max: defaultCo2Cap,
      co2Size: defaultCo2Size,
      co2Spares: createDefaultCo2Spares(),
      co2SwappingMs: 0,
      pendingCo2SwapSize: null,
      noAir: false,
      eliminatedPose: 'none',
      surrenderUntilMs: 0,
      gunHeat: 0,
      grenades: MAX_GRENADES,
      smokeGrenades: getEffectiveSmokeGrenadesEnabled(this.settings) ? SMOKE_START_COUNT : 0,
      nextFireMs: 0,
      lastFireMs: -10_000,
      nextGrenadeMs: 0,
      nextSmokeMs: 0,
      kills: 0,
      deaths: 0,
      captures: 0,
      returns: 0,
      assists: 0,
      streak: 0,
      bestStreak: 0,
      pingMs: 0,
      pingMeasured: isBot,
      lastAckSeq: 0,
      carryingFlagId: null,
      respawnAtMs: 0,
      spawnIndex: 0,
      spectateMode: 'none',
      spectateTargetId: null,
      manualSpectate: false,
      prevFireHeld: false,
      prevJumpHeld: false,
      pendingInput: { forward: 0, right: 0, yaw: 0, pitch: 0, jump: false, crouch: false },
      firing: false,
      fireHand: 0,
      lastHumanInputMs: this.serverTimeMs,
      wantJumpLatch: false,
      wantFireLatch: false,
      eliminatedThisRound: false,
      wantThrowGrenade: false,
      latestThrowGrenade: false,
      pendingGrenadeCookMs: 0,
      grenadeHeld: false,
      wantThrowSmoke: false,
      latestThrowSmoke: false,
      smokeHeld: false,
      shotSeq: 0,
      dynRef,
      recentTaggedBy: new Map(),
      escortBy: new Map(),
      histTime: new Int32Array(HIST_CAP),
      histX: new Float32Array(HIST_CAP),
      histY: new Float32Array(HIST_CAP),
      histZ: new Float32Array(HIST_CAP),
      histFlags: new Uint8Array(HIST_CAP),
      histHead: 0,
      histCount: 0,
    };
    this.players.set(id, player);
    this.playerIdToSlot.set(id, slot);
    this.playerList.push(player);
    this.dynPlayerRefs.push(dynRef);
    if (!isBot && this.scrim?.isScrim && !this.scrim.hostPlayerId) {
      this.scrim.hostPlayerId = id;
    }
    this.metaVersion++;

    // Mid-round join in elim/duel while combat is already underway -> auto-chasecam until round reset
    let midRoundInProgress = false;
    if (
      !this.isScrimWarmup() &&
      this.isEliminationStyleMode() &&
      this.roundState === 'active' &&
      this.tick > 0
    ) {
      let anyDead = false;
      const aliveByTeam: [number, number, number, number, number] = [0, 0, 0, 0, 0];
      for (let i = 0; i < this.playerList.length; i++) {
        const other = this.playerList[i];
        if (other.id === id) continue;
        if (other.alive) {
          aliveByTeam[other.team]++;
        } else if (!other.manualSpectate && !other.isSpectator) {
          anyDead = true;
        }
      }
      let aliveTeams = 0;
      for (let t = 1 as TeamId; t <= this.activeTeamCount; t = (t + 1) as TeamId) {
        if (aliveByTeam[t] > 0) aliveTeams++;
      }
      midRoundInProgress = anyDead && aliveTeams >= 2;
    }

    const tag = this.pendingTags.get(id);
    if (tag) this.pendingTags.delete(id);
    if (midRoundInProgress || this.matchOver || (this.publicCtfRounds && this.roundState !== 'active')) {
      player.alive = false;
      player.respawnAtMs = 0;
      this.assignAutoSpectate(player);
    } else if (tag && !isBot && this.publicCtfRounds && tag.until > this.serverTimeMs) {
      player.respawnAtMs = tag.until;
      player.eliminatedThisRound = true;
      player.yaw = tag.yaw;
      player.pmove.origin = player.dynRef.origin = tag.origin;
    } else {
      this.spawnPlayer(player);
    }
    return player;
  }

  removePlayer(id: string): boolean {
    const p = this.players.get(id);
    if (!p) return false;
    if (!p.isBot && this.publicCtfRounds && !p.alive && p.respawnAtMs > this.serverTimeMs) {
      for (const [key, tag] of this.pendingTags) {
        if (tag.until <= this.serverTimeMs) this.pendingTags.delete(key);
      }
      this.pendingTags.set(id, { until: p.respawnAtMs, origin: [...p.pmove.origin], yaw: p.yaw });
    }
    this.dropCarriedFlag(p);
    this.players.delete(id);
    this.medals.leave(p);
    this.playerIdToSlot.delete(id);
    if (p.slot >= 1 && p.slot < this.usedSlots.length) {
      this.usedSlots[p.slot] = 0;
    }
    const idx = this.playerList.indexOf(p);
    if (idx !== -1) {
      const last = this.playerList.length - 1;
      if (idx !== last) {
        this.playerList[idx] = this.playerList[last];
        this.dynPlayerRefs[idx] = this.dynPlayerRefs[last];
      }
      this.playerList.pop();
      this.dynPlayerRefs.pop();
    }
    this.retargetSpectatorsOf(id);
    if (this.scrim?.isScrim) {
      const readyIdx = this.scrim.readyPlayerIds.indexOf(id);
      if (readyIdx !== -1) {
        this.scrim.readyPlayerIds.splice(readyIdx, 1);
      }
      if (this.scrim.hostPlayerId === id) {
        let nextHost: string | null = null;
        for (const pl of this.players.values()) {
          if (!pl.isBot) {
            nextHost = pl.id;
            break;
          }
        }
        this.scrim.hostPlayerId = nextHost;
      }
    }
    if (this.voteVotes.delete(id) || this.voteState) {
      this.recomputeVoteTallies();
    }
    this.metaVersion++;
    return true;
  }

  /**
   * Updates authoritative `SimPlayer.pingMs` from binary/JSON ping/pong RTT measurements
   * so lag-comp rewind (`ownerLagMs`) and scoreboard ping stay live and accurate.
   */
  updatePlayerPing(playerId: string, rttMs: number): void {
    const p = this.players.get(playerId);
    if (!p || p.isBot || !Number.isFinite(rttMs) || rttMs < 0) return;
    const clamped = Math.min(999, Math.max(0, rttMs));
    const nextPing = p.pingMeasured
      ? Math.round(p.pingMs * 0.65 + clamped * 0.35)
      : Math.round(clamped);
    const prevPing = p.pingMs;
    const wasMeasured = p.pingMeasured;
    p.pingMs = nextPing;
    p.pingMeasured = true;
    if (!wasMeasured || Math.abs(nextPing - prevPing) >= 2) {
      this.metaVersion++;
    }
  }

  /**
   * Retires one bot cleanly when a human joins or teams rebalance — prioritizes bots on the target
   * (or heaviest active) team that aren't carrying a flag (and prefers already-eliminated bots first).
   */
  retireOneBot(preferredTeam?: TeamId): SimPlayer | null {
    const bots = this.playerList.filter((p) => p.isBot);
    if (bots.length === 0) return null;

    let targetTeam = preferredTeam;
    if (!targetTeam) {
      const counts: [number, number, number, number, number] = [0, 0, 0, 0, 0];
      const botCounts: [number, number, number, number, number] = [0, 0, 0, 0, 0];
      for (let i = 0; i < this.playerList.length; i++) {
        const pl = this.playerList[i];
        if (pl.isSpectator || pl.manualSpectate) continue;
        counts[pl.team]++;
        if (pl.isBot) botCounts[pl.team]++;
      }
      let maxCnt = -1;
      for (let t = 1 as TeamId; t <= this.activeTeamCount; t = (t + 1) as TeamId) {
        if (botCounts[t] > 0 && counts[t] > maxCnt) {
          maxCnt = counts[t];
          targetTeam = t;
        }
      }
    }

    bots.sort((a, b) => {
      const aTeamMatch = targetTeam && a.team === targetTeam ? 0 : 1;
      const bTeamMatch = targetTeam && b.team === targetTeam ? 0 : 1;
      if (aTeamMatch !== bTeamMatch) return aTeamMatch - bTeamMatch;
      const aCarry = a.carryingFlagId ? 1 : 0;
      const bCarry = b.carryingFlagId ? 1 : 0;
      if (aCarry !== bCarry) return aCarry - bCarry;
      const aAlive = a.alive ? 1 : 0;
      const bAlive = b.alive ? 1 : 0;
      return aAlive - bAlive;
    });
    const chosen = bots[0];
    this.removePlayer(chosen.id);
    return chosen;
  }

  private clearPlayerInputs(p: SimPlayer): void {
    p.pendingInput.forward = 0;
    p.pendingInput.right = 0;
    p.pendingInput.jump = false;
    p.pendingInput.crouch = false;
    p.firing = false;
    p.wantJumpLatch = false;
    p.wantFireLatch = false;
    p.wantThrowGrenade = false;
    p.latestThrowGrenade = false;
    p.pendingGrenadeCookMs = 0;
    p.grenadeHeld = false;
    p.wantThrowSmoke = false;
    p.latestThrowSmoke = false;
    p.smokeHeld = false;
  }

  canSpawnPlayer(p: SimPlayer): boolean {
    if (this.matchOver) return false;
    if ((this.mode === 'siege' || this.publicCtfRounds) && this.roundState !== 'active') return false;
    if (this.isEliminationStyleMode() && !this.isScrimWarmup()) {
      if (this.roundState !== 'active') return false;
      if (p.eliminatedThisRound) return false;
      if (this.roundCountdownMs <= 0 && this.serverTimeMs - this.roundStartMs > 2500) {
        return false;
      }
    }
    if (!p.alive && p.respawnAtMs > this.serverTimeMs) {
      return false;
    }
    return true;
  }

  spawnPlayer(p: SimPlayer): void {
    this.medals.spawn(p, this.serverTimeMs);
    if (p.carryingFlagId) {
      this.dropCarriedFlag(p);
    }
    const teamSpawns = this.map.spawns.filter((s) => s.team === p.team);
    const pool = teamSpawns.length > 0 ? teamSpawns : this.map.spawns;
    const idx = this.spawnCounters[p.team]++ % Math.max(1, pool.length);
    const sp = pool[idx];

    const fallbackOrigins: Record<TeamId, Vec3> = {
      1: [-400, 0, 64],
      2: [400, 0, 64],
      3: [0, 400, 64],
      4: [0, -400, 64],
    };
    const fallbackYaws: Record<TeamId, number> = {
      1: 0,
      2: Math.PI,
      3: -Math.PI / 2,
      4: Math.PI / 2,
    };
    const origin: Vec3 = sp
      ? [sp.origin[0], sp.origin[1], sp.origin[2]]
      : [...fallbackOrigins[p.team]];
    const yaw = sp ? sp.yaw : fallbackYaws[p.team];

    // Settle onto floor cleanly if spawn floats slightly above geometry
    const floorTr = this.collider.traceBox(
      PLAYER_MINS,
      PLAYER_STAND_MAXS,
      [origin[0], origin[1], origin[2] + 16],
      [origin[0], origin[1], origin[2] - 128],
    );
    if (floorTr.hit && !floorTr.startsolid) {
      origin[2] = floorTr.planeNormal[2] >= 0.7 ? floorTr.endpos[2] + 0.05 : floorTr.endpos[2] + 1;
    }

    p.alive = true;
    p.isSpectator = false;
    p.respawnAtMs = 0;
    p.carryingFlagId = null;
    p.spectateMode = 'none';
    p.spectateTargetId = null;
    p.manualSpectate = false;
    p.eliminatedPose = 'none';
    p.surrenderUntilMs = 0;
    p.prevFireHeld = false;
    p.prevJumpHeld = false;
    p.yaw = yaw;
    p.pitch = 0;
    p.pmove = {
      origin,
      velocity: [0, 0, 0],
      onGround: true,
      jumpHeld: false,
      ducked: false,
      rampSliding: false,
      crouchSliding: false,
      eyeHeight: STAND_EYE_Z,
      stepDeltaZ: 0,
      waterLevel: 0,
      waterJumpTime: 0,
    };
    p.dynRef.alive = true;
    p.dynRef.origin = p.pmove.origin;
    p.dynRef.velocity = p.pmove.velocity;
    p.dynRef.ducked = false;
    p.dynRef.onGround = true;

    const ruleset = this.getRuleset();
    p.ownedMarkers.clear();
    p.gunHeat = 0;

    const loadoutCo2Size: Co2BottleSize = sp?.loadout?.co2
      ? normalizeCo2BottleSize(sp.loadout.co2)
      : '12oz';

    if (this.mode === 'instagib') {
      p.marker = 'pgp';
      p.barrel = 'steel';
      p.hopperMax = INSTAGIB_AMMO;
      p.ammo = INSTAGIB_AMMO;
      p.co2Size = '12oz';
      p.co2Max = CO2_BOTTLE_PROFILES['12oz'].capacity;
      p.ownedMarkers.add('pgp');
    } else if (sp?.loadout) {
      // Apply authentic DP2 map GiveGun / LoadedCo2 spawn loadout if authored (e.g., blitz!)
      p.marker = normalizeMarkerId(sp.loadout.marker, p.marker);
      p.barrel = normalizeBarrelId(sp.loadout.barrel, p.barrel);
      p.hopperMax = sp.loadout.hopper && sp.loadout.hopper > 0 ? sp.loadout.hopper : 200;
      p.ammo = sp.loadout.ammo && sp.loadout.ammo > 0 ? Math.min(sp.loadout.ammo, p.hopperMax) : p.hopperMax;
      p.co2Size = loadoutCo2Size;
      p.co2Max = CO2_BOTTLE_PROFILES[loadoutCo2Size].capacity;
      p.ownedMarkers.add(p.marker);
      p.ownedMarkers.add('pgp');
      if (!ruleset.pickupProgression) {
        for (let k = 0; k < QUICK_SLOTS.length; k++) p.ownedMarkers.add(QUICK_SLOTS[k]);
      }
    } else if (!ruleset.pickupProgression) {
      // q2_un_nerfed: combat-ready spawns with instant 1-4 switching
      p.barrel = 'chrome';
      const prof = MARKER_PROFILES[p.marker];
      p.hopperMax = prof.hopperCapacity;
      p.ammo = prof.hopperCapacity;
      p.co2Size = '12oz';
      p.co2Max = CO2_BOTTLE_PROFILES['12oz'].capacity;
      for (let k = 0; k < QUICK_SLOTS.length; k++) p.ownedMarkers.add(QUICK_SLOTS[k]);
      p.ownedMarkers.add(p.marker);
    } else if (this.settings.ruleset === 'dp2_b48_museum') {
      // dp2_b48_museum: authentic retail scavenging when map places weapon_pballgun pickups
      if (this.hasMarkerPickups) {
        p.marker = 'pgp';
        p.barrel = 'none';
      } else {
        p.marker = 'autococker';
        p.barrel = 'chrome';
      }
      const prof = MARKER_PROFILES[p.marker];
      p.hopperMax = prof.hopperCapacity;
      p.ammo = prof.hopperCapacity;
      p.co2Size = '12oz';
      p.co2Max = CO2_BOTTLE_PROFILES['12oz'].capacity;
      p.ownedMarkers.add(p.marker);
      p.ownedMarkers.add('pgp');
    } else {
      // classic_dp2_golden: combat-ready starter without GiveGun, with smooth map upgrade progression
      if (!this.hasMarkerPickups) {
        p.marker = 'autococker';
        p.barrel = 'chrome';
        for (let k = 0; k < QUICK_SLOTS.length; k++) p.ownedMarkers.add(QUICK_SLOTS[k]);
      } else {
        p.marker = 'carbine';
        p.barrel = 'brass';
        p.ownedMarkers.add('carbine');
        p.ownedMarkers.add('pgp');
      }
      const prof = MARKER_PROFILES[p.marker];
      p.hopperMax = prof.hopperCapacity;
      p.ammo = prof.hopperCapacity;
      p.co2Size = '12oz';
      p.co2Max = CO2_BOTTLE_PROFILES['12oz'].capacity;
    }
    p.co2 = p.co2Max;
    p.co2Spares = createDefaultCo2Spares();
    p.co2SwappingMs = 0;
    p.pendingCo2SwapSize = null;
    p.noAir = false;
    p.grenades = MAX_GRENADES;
    p.smokeGrenades = getEffectiveSmokeGrenadesEnabled(this.settings) ? SMOKE_START_COUNT : 0;
    this.clearPlayerInputs(p);
    p.lastHumanInputMs = this.serverTimeMs;
    p.nextFireMs = 0;
    p.nextGrenadeMs = 0;
    p.nextSmokeMs = 0;
    p.recentTaggedBy.clear();
    p.escortBy.clear();
    p.histHead = 0;
    p.histCount = 0;
  }

  applyHumanInput(playerId: string, pkt: PlayerInputPacket): void {
    if (!pkt || typeof pkt !== 'object' || Array.isArray(pkt)) return;
    const p = this.players.get(playerId);
    if (!p) return;
    const safeSeq =
      typeof pkt.seq === 'number' && Number.isFinite(pkt.seq) && pkt.seq >= 0
        ? Math.trunc(pkt.seq)
        : p.lastAckSeq;
    const safeDtMs =
      typeof pkt.dtMs === 'number' && Number.isFinite(pkt.dtMs)
        ? clamp(pkt.dtMs, 0, 100)
        : 16;
    void safeDtMs;
    const fallbackYaw = Number.isFinite(p.yaw) ? p.yaw : 0;
    const fallbackPitch = Number.isFinite(p.pitch) ? clamp(p.pitch, -1.48, 1.48) : 0;

    p.lastAckSeq = Math.max(p.lastAckSeq, safeSeq);
    p.lastHumanInputMs = this.serverTimeMs;
    p.yaw = typeof pkt.yaw === 'number' && Number.isFinite(pkt.yaw) ? pkt.yaw : fallbackYaw;
    p.pitch =
      typeof pkt.pitch === 'number' && Number.isFinite(pkt.pitch)
        ? clamp(pkt.pitch, -1.48, 1.48)
        : fallbackPitch;
    p.pendingInput.forward =
      typeof pkt.forward === 'number' && Number.isFinite(pkt.forward)
        ? clamp(pkt.forward, -1, 1)
        : 0;
    p.pendingInput.right =
      typeof pkt.right === 'number' && Number.isFinite(pkt.right)
        ? clamp(pkt.right, -1, 1)
        : 0;
    p.pendingInput.yaw = p.yaw;
    p.pendingInput.pitch = p.pitch;
    const jump = Boolean(pkt.jump);
    const fire = Boolean(pkt.fire);
    const tg = Boolean(pkt.throwGrenade);
    const ts = Boolean(pkt.throwSmoke);
    p.pendingInput.jump = jump;
    p.pendingInput.crouch = Boolean(pkt.crouch);
    p.latestThrowGrenade = tg;
    p.latestThrowSmoke = ts;

    if (this.isCountdownFrozen()) {
      // During 3-2-1 breakout freeze / halftime: preserve aim & movement pre-hold (so Break! responds immediately),
      // while blocking fire/jump/grenade/smoke latches & pre-cooking so nothing misfires on frame 1 of Break!
      p.firing = false;
      p.wantFireLatch = false;
      p.wantJumpLatch = false;
      p.wantThrowGrenade = false;
      p.wantThrowSmoke = false;
      p.pendingGrenadeCookMs = 0;
      p.grenadeHeld = tg;
      p.smokeHeld = ts;
    } else {
      const wasWantThrowGrenade = p.wantThrowGrenade;
      p.firing = fire;
      p.wantJumpLatch = p.wantJumpLatch || jump;
      // A release packet can arrive before the tick that consumes a short tap.
      if (fire) p.fireHand = normalizeMarkerHand(pkt.hand);
      p.wantFireLatch = p.wantFireLatch || fire;
      // Round-7 latch fix: brief 1-frame throw taps arriving before the next tick are never overwritten by a subsequent false packet
      p.wantThrowGrenade = p.wantThrowGrenade || tg;
      p.wantThrowSmoke = p.wantThrowSmoke || ts;
      if (
        typeof pkt.grenadeCookMs === 'number' &&
        Number.isFinite(pkt.grenadeCookMs) &&
        pkt.grenadeCookMs >= 0
      ) {
        if (tg || !wasWantThrowGrenade) {
          p.pendingGrenadeCookMs = clamp(pkt.grenadeCookMs, 0, GRENADE_MAX_COOK_MS);
        }
      } else if (!wasWantThrowGrenade) {
        p.pendingGrenadeCookMs = 0;
      }
    }
    // Edge-detect pkt.marker changes so stale in-flight client packets never revert a fresh map pickup
    if (
      typeof pkt.marker === 'string' &&
      Object.prototype.hasOwnProperty.call(MARKER_PROFILES, pkt.marker) &&
      pkt.marker !== p.lastInputMarker
    ) {
      p.lastInputMarker = pkt.marker;
      if (pkt.marker !== p.marker) {
        this.selectMarker(p, pkt.marker);
      }
    }
  }

  /**
   * Player-initiated marker selection (honors ruleset pickupProgression while keeping
   * 1-4 hotkeys seamless in q2_un_nerfed and allowing switching among all owned markers).
   */
  selectMarker(p: SimPlayer, marker: MarkerId): boolean {
    if (this.mode === 'instagib' && marker !== 'pgp') {
      return false;
    }
    if (typeof marker !== 'string' || !Object.prototype.hasOwnProperty.call(MARKER_PROFILES, marker)) {
      return false;
    }
    const ruleset = this.getRuleset();
    if (ruleset.pickupProgression && !p.ownedMarkers.has(marker)) {
      return false;
    }
    this.switchMarker(p, marker);
    return true;
  }

  switchMarker(p: SimPlayer, marker: MarkerId): void {
    if (this.mode === 'instagib' && marker !== 'pgp') return;
    if (typeof marker !== 'string' || !Object.prototype.hasOwnProperty.call(MARKER_PROFILES, marker)) return;
    const prof = MARKER_PROFILES[marker];
    if (!prof) return;
    if (marker === p.marker) return;
    p.marker = marker;
    p.ownedMarkers.add(marker);
    if (this.mode === 'instagib') {
      p.hopperMax = INSTAGIB_AMMO;
      p.ammo = INSTAGIB_AMMO;
    } else {
      const newMax =
        marker === 'pgp'
          ? Math.min(p.hopperMax, prof.hopperCapacity)
          : Math.max(p.hopperMax, prof.hopperCapacity);
      p.hopperMax = newMax;
      p.ammo = Math.min(p.ammo, newMax);
    }
    this.metaVersion++;
  }

  countActiveHumansOnTeam(team: TeamId, excludePlayerId?: string): number {
    let count = 0;
    for (let i = 0; i < this.playerList.length; i++) {
      const p = this.playerList[i];
      if (
        !p.isBot &&
        !p.isSpectator &&
        !p.manualSpectate &&
        p.team === team &&
        p.id !== excludePlayerId
      ) {
        count++;
      }
    }
    return count;
  }

  private chooseBalancedTeamWithHumanCap(
    excludePlayerId: string | undefined,
    maxHumansPerTeam: number,
  ): TeamId {
    const humans: [number, number, number, number, number] = [0, 0, 0, 0, 0];
    const totals: [number, number, number, number, number] = [0, 0, 0, 0, 0];
    for (let i = 0; i < this.playerList.length; i++) {
      const p = this.playerList[i];
      if (p.id === excludePlayerId || p.isSpectator || p.manualSpectate) continue;
      totals[p.team]++;
      if (!p.isBot) humans[p.team]++;
    }
    let best: TeamId | null = null;
    for (let t = 1 as TeamId; t <= this.activeTeamCount; t = (t + 1) as TeamId) {
      if (humans[t] >= maxHumansPerTeam) continue;
      if (
        best === null ||
        humans[t] < humans[best] ||
        (humans[t] === humans[best] && totals[t] < totals[best])
      ) {
        best = t;
      }
    }
    return best ?? this.chooseBalancedTeam(excludePlayerId);
  }

  switchTeam(playerId: string, maxHumansPerTeam?: number): boolean {
    const p = this.players.get(playerId);
    if (!p) return false;
    if (
      this.scrim?.isScrim &&
      this.scrim.teamsLocked &&
      playerId !== this.scrim.hostPlayerId
    ) {
      return false;
    }
    const enforceHumanCap =
      !p.isBot &&
      typeof maxHumansPerTeam === 'number' &&
      Number.isFinite(maxHumansPerTeam) &&
      maxHumansPerTeam > 0;
    if (enforceHumanCap) {
      const maxSteps =
        p.isSpectator || p.manualSpectate ? this.activeTeamCount : this.activeTeamCount - 1;
      for (let step = 1; step <= maxSteps; step++) {
        const cand = ((((p.team - 1 + step) % this.activeTeamCount) + 1) as TeamId);
        if (this.countActiveHumansOnTeam(cand, p.id) < maxHumansPerTeam) {
          return this.joinTeam(playerId, cand, maxHumansPerTeam);
        }
      }
      return false;
    }
    const nextTeam = (((p.team % this.activeTeamCount) + 1) as TeamId);
    return this.joinTeam(playerId, nextTeam, maxHumansPerTeam);
  }

  joinTeam(
    playerId: string,
    target: 0 | TeamId | 'auto',
    maxHumansPerTeam?: number,
  ): boolean {
    const p = this.players.get(playerId);
    if (!p) return false;

    if (target === 0) {
      if (p.isSpectator && p.manualSpectate && !p.alive) return false;
      this.dropCarriedFlag(p);
      this.clearPlayerInputs(p);
      p.isSpectator = true;
      p.manualSpectate = true;
      p.alive = false;
      p.dynRef.alive = false;
      // Watching from the sidelines cannot shorten an active public tag.
      if (!this.publicCtfRounds || p.respawnAtMs <= this.serverTimeMs) p.respawnAtMs = 0;
      p.eliminatedPose = 'none';
      this.retargetSpectatorsOf(p.id);
      this.assignAutoSpectate(p);
      this.metaVersion++;
      return true;
    }

    if (
      this.scrim?.isScrim &&
      this.scrim.teamsLocked &&
      playerId !== this.scrim.hostPlayerId
    ) {
      return false;
    }

    const enforceHumanCap =
      !p.isBot &&
      typeof maxHumansPerTeam === 'number' &&
      Number.isFinite(maxHumansPerTeam) &&
      maxHumansPerTeam > 0;

    let nextTeam: TeamId;
    if (target === 'auto') {
      nextTeam = enforceHumanCap
        ? this.chooseBalancedTeamWithHumanCap(p.id, maxHumansPerTeam)
        : this.chooseBalancedTeam(p.id);
    } else {
      if (!isTeamId(target) || target > this.activeTeamCount) return false;
      if (!p.isSpectator && !p.manualSpectate && p.team === target) {
        return false;
      }
      if (enforceHumanCap && this.countActiveHumansOnTeam(target, p.id) >= maxHumansPerTeam) {
        return false;
      }
      nextTeam = target;
    }

    this.dropCarriedFlag(p);
    p.isSpectator = false;
    p.manualSpectate = false;
    p.team = nextTeam;
    if (this.canSpawnPlayer(p)) {
      p.spectateMode = 'none';
      p.spectateTargetId = null;
      this.metaVersion++;
      this.spawnPlayer(p);
    } else {
      const hadActiveRespawn = !p.alive && p.respawnAtMs > this.serverTimeMs;
      if (p.alive) {
        p.alive = false;
        p.dynRef.alive = false;
        p.eliminatedThisRound = true;
        this.retargetSpectatorsOf(p.id);
      }
      if (!hadActiveRespawn) {
        p.respawnAtMs = 0;
        this.assignAutoSpectate(p);
      }
      this.clearPlayerInputs(p);
      this.metaVersion++;
    }
    return true;
  }

  private pickInitialSpectateTarget(observer: SimPlayer, excludeId?: string): string | null {
    let fallback: string | null = null;
    for (let i = 0; i < this.playerList.length; i++) {
      const cand = this.playerList[i];
      if (!cand.alive || cand.id === observer.id || cand.id === excludeId) continue;
      if (cand.team === observer.team) return cand.id;
      if (fallback === null) fallback = cand.id;
    }
    return fallback;
  }

  private assignAutoSpectate(p: SimPlayer, excludeId?: string): void {
    const targetId = this.pickInitialSpectateTarget(p, excludeId);
    if (targetId) {
      p.spectateMode = 'chase';
      p.spectateTargetId = targetId;
    } else {
      p.spectateMode = 'free';
      p.spectateTargetId = null;
    }
  }

  private scoreAutoDirectorCandidate(cand: SimPlayer): number {
    let score = 1;
    if (cand.carryingFlagId) score += 100;
    if (this.mode === 'koth') {
      const dx = cand.pmove.origin[0] - this.hillOrigin[0];
      const dy = cand.pmove.origin[1] - this.hillOrigin[1];
      const dz = cand.pmove.origin[2] - this.hillOrigin[2];
      if (dx * dx + dy * dy <= this.hillRadius * this.hillRadius && Math.abs(dz) <= 128) {
        score += 80;
      }
    } else if (this.mode === 'siege') {
      const dx = cand.pmove.origin[0] - this.siegeObjectiveOrigin[0];
      const dy = cand.pmove.origin[1] - this.siegeObjectiveOrigin[1];
      const dz = cand.pmove.origin[2] - this.siegeObjectiveOrigin[2];
      if (
        dx * dx + dy * dy <= this.siegeObjectiveRadius * this.siegeObjectiveRadius &&
        Math.abs(dz) <= 128
      ) {
        score += 80;
      }
    } else if (this.mode === 'pong') {
      if (distSq3(cand.pmove.origin, this.pongOrigin) <= 256 * 256) {
        score += 70;
      }
    }
    if (cand.streak > 0) {
      score += 10 * cand.streak;
    }
    if (cand.lastFireMs >= 0 && this.serverTimeMs - cand.lastFireMs <= 2500) {
      score += 25;
    }
    return score;
  }

  private pickAutoDirectorTarget(observer: SimPlayer, excludeId?: string): string | null {
    let bestId: string | null = null;
    let bestScore = -1;
    for (let i = 0; i < this.playerList.length; i++) {
      const cand = this.playerList[i];
      if (!cand.alive || cand.isSpectator || cand.manualSpectate) continue;
      if (cand.id === observer.id || cand.id === excludeId) continue;
      let score = this.scoreAutoDirectorCandidate(cand);
      if (cand.id === observer.spectateTargetId) {
        score += 5;
      }
      if (score > bestScore) {
        bestScore = score;
        bestId = cand.id;
      }
    }
    return bestId;
  }

  private stepAutoDirectors(): void {
    const periodicCheck = (this.tick & (AUTO_DIRECTOR_INTERVAL_TICKS - 1)) === 0;
    const players = this.playerList;
    for (let i = 0; i < players.length; i++) {
      const obs = players[i];
      if (obs.spectateMode !== 'auto') continue;
      let needPick = periodicCheck;
      if (!needPick) {
        if (!obs.spectateTargetId) {
          needPick = true;
        } else {
          const cur = this.players.get(obs.spectateTargetId);
          if (!cur || !cur.alive || cur.isSpectator || cur.manualSpectate || cur.id === obs.id) {
            needPick = true;
          }
        }
      }
      if (needPick) {
        obs.spectateTargetId = this.pickAutoDirectorTarget(obs);
      }
    }
  }

  private retargetSpectatorsOf(departedId: string): void {
    for (let i = 0; i < this.playerList.length; i++) {
      const obs = this.playerList[i];
      if (obs.spectateTargetId !== departedId) continue;
      if (obs.spectateMode === 'auto') {
        obs.spectateTargetId = this.pickAutoDirectorTarget(obs, departedId);
      } else if (obs.spectateMode === 'chase') {
        this.assignAutoSpectate(obs, departedId);
      }
    }
  }

  cycleSpectate(playerId: string, dir: 1 | -1 = 1): void {
    const p = this.players.get(playerId);
    if (!p) return;
    if (p.alive && !p.manualSpectate && p.spectateMode === 'none') return;

    // Order alive targets deterministically: teammates first, then opponents
    const candidates: SimPlayer[] = [];
    for (let i = 0; i < this.playerList.length; i++) {
      const cand = this.playerList[i];
      if (cand.alive && cand.id !== p.id && cand.team === p.team) {
        candidates.push(cand);
      }
    }
    for (let i = 0; i < this.playerList.length; i++) {
      const cand = this.playerList[i];
      if (cand.alive && cand.id !== p.id && cand.team !== p.team) {
        candidates.push(cand);
      }
    }

    if (candidates.length === 0) {
      p.spectateMode = 'free';
      p.spectateTargetId = null;
      return;
    }

    const stepDir = dir < 0 ? -1 : 1;
    let curIdx = -1;
    if (p.spectateTargetId) {
      for (let i = 0; i < candidates.length; i++) {
        if (candidates[i].id === p.spectateTargetId) {
          curIdx = i;
          break;
        }
      }
    }
    const nextIdx =
      curIdx === -1
        ? stepDir > 0
          ? 0
          : candidates.length - 1
        : (curIdx + stepDir + candidates.length) % candidates.length;

    p.spectateMode = 'chase';
    p.spectateTargetId = candidates[nextIdx].id;
  }

  setSpectateMode(playerId: string, mode?: SpectateMode): void {
    const p = this.players.get(playerId);
    if (!p) return;

    const targetMode: SpectateMode =
      mode !== undefined && isSpectateMode(mode)
        ? mode
        : p.spectateMode === 'chase' || p.spectateMode === 'auto'
          ? 'free'
          : 'chase';

    if (targetMode === 'none') {
      const wasManual = p.manualSpectate || p.isSpectator;
      p.manualSpectate = false;
      p.isSpectator = false;
      p.spectateMode = 'none';
      p.spectateTargetId = null;
      if (
        wasManual &&
        !p.alive &&
        this.canSpawnPlayer(p) &&
        (this.isScrimWarmup() || this.isRespawnMode())
      ) {
        this.spawnPlayer(p);
      }
      this.metaVersion++;
      return;
    }

    this.dropCarriedFlag(p);
    if (p.alive) {
      this.clearPlayerInputs(p);
      p.alive = false;
      p.dynRef.alive = false;
      p.respawnAtMs = 0;
      p.manualSpectate = true;
      p.isSpectator = true;
      this.retargetSpectatorsOf(p.id);
      this.metaVersion++;
    }

    if (targetMode === 'free') {
      p.spectateMode = 'free';
      p.spectateTargetId = null;
      return;
    }

    if (targetMode === 'auto') {
      p.spectateMode = 'auto';
      p.spectateTargetId = this.pickAutoDirectorTarget(p);
      return;
    }

    // targetMode === 'chase'
    if (p.spectateTargetId) {
      const cur = this.players.get(p.spectateTargetId);
      if (cur && cur.alive && cur.id !== p.id) {
        p.spectateMode = 'chase';
        return;
      }
    }
    this.assignAutoSpectate(p);
  }

  private pushAnnouncement(
    text: string,
    accent: TeamColor | 'neutral' = 'neutral',
    extra?: {
      kind?: AnnouncementEvent['kind'];
      pickupKind?: PickupKind;
      flagAction?: AnnouncementEvent['flagAction'];
      actorId?: string;
    },
  ): void {
    this.recentAnnouncements.push({
      id: this.nextEventId++,
      text,
      accent,
      timestampMs: this.serverTimeMs,
      ...extra,
    });
    if (this.recentAnnouncements.length > 6) this.recentAnnouncements.shift();
    this.metaVersion++;
  }

  private removeDroppedFlagItems(flagId: string): void {
    const items = this.droppedItems;
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i].kind === 'flag' && items[i].flagId === flagId) {
        const last = items.length - 1;
        if (i !== last) items[i] = items[last];
        items.pop();
      }
    }
  }

  private spawnDroppedItem(
    kind: DroppedItemKind,
    subtype: string,
    origin: Vec3,
    velocity: Vec3,
    yaw: number,
    dropperId: string | null,
    extra?: { team?: 0 | TeamId; color?: TeamColor; flagId?: string; ttlMs?: number },
  ): SimDroppedItem {
    if (this.droppedItems.length >= MAX_DROPPED_ITEMS) {
      let evictIdx = 0;
      for (let i = 0; i < this.droppedItems.length; i++) {
        if (this.droppedItems[i].kind !== 'flag') {
          evictIdx = i;
          break;
        }
      }
      this.droppedItems.splice(evictIdx, 1);
    }

    const ttlMs = extra?.ttlMs ?? DROPPED_ITEM_TTL_MS;
    const item: SimDroppedItem = {
      id: this.nextDroppedItemId++,
      kind,
      subtype,
      team: extra?.team,
      color: extra?.color,
      origin: [origin[0], origin[1], origin[2]],
      velocity: [velocity[0], velocity[1], velocity[2]],
      yaw,
      grounded: false,
      spawnedAtMs: this.serverTimeMs,
      expiresAtMs: this.serverTimeMs + ttlMs,
      dropperId,
      flagId: extra?.flagId,
    };
    this.droppedItems.push(item);
    return item;
  }

  private isPointOutOfPlayableBounds(x: number, y: number, z: number): boolean {
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return true;
    const bMins = this.map.bounds.mins;
    const bMaxs = this.map.bounds.maxs;
    return (
      x < bMins[0] - 64 ||
      x > bMaxs[0] + 64 ||
      y < bMins[1] - 64 ||
      y > bMaxs[1] + 64 ||
      z < bMins[2] - 64 ||
      z > bMaxs[2] + 256
    );
  }

  private isPointInHurtZone(x: number, y: number, z: number): boolean {
    const zones = this.hurtZones;
    for (let i = 0; i < zones.length; i++) {
      const hz = zones[i];
      if (
        x + DROPPED_ITEM_MAXS[0] >= hz.mins[0] &&
        x + DROPPED_ITEM_MINS[0] <= hz.maxs[0] &&
        y + DROPPED_ITEM_MAXS[1] >= hz.mins[1] &&
        y + DROPPED_ITEM_MINS[1] <= hz.maxs[1] &&
        z + DROPPED_ITEM_MAXS[2] >= hz.mins[2] &&
        z + DROPPED_ITEM_MINS[2] <= hz.maxs[2]
      ) {
        return true;
      }
    }
    return false;
  }

  private returnFlagHome(
    fl: SimFlag,
    announceText?: string,
    accent: TeamColor | 'neutral' = 'neutral',
    actorId?: string,
  ): void {
    if (fl.carrierId) {
      const prev = this.players.get(fl.carrierId);
      if (prev && prev.carryingFlagId === fl.id) {
        prev.carryingFlagId = null;
        prev.escortBy.clear();
      }
    }
    fl.state = 'home';
    fl.carrierId = null;
    fl.droppedAtMs = 0;
    fl.dropperId = null;
    fl.dropperGraceUntilMs = 0;
    fl.origin[0] = fl.homeOrigin[0];
    fl.origin[1] = fl.homeOrigin[1];
    fl.origin[2] = fl.homeOrigin[2];
    this.removeDroppedFlagItems(fl.id);
    if (announceText) {
      this.pushAnnouncement(announceText, accent, {
        kind: 'flag',
        flagAction: 'return',
        ...(actorId ? { actorId } : {}),
      });
    }
  }

  /**
   * Validates & snaps a dropped flag cleanly out of solid geometry onto valid playable floor.
   * Returns false if the drop point is in void, out of bounds, inside trigger_hurt, or trapped in solid.
   */
  private resolveSafeDroppedFlagPosition(
    rawX: number,
    rawY: number,
    rawZ: number,
    snapToFloor: boolean,
    outPos: Vec3,
  ): boolean {
    if (this.isPointOutOfPlayableBounds(rawX, rawY, rawZ) || this.isPointInHurtZone(rawX, rawY, rawZ)) {
      return false;
    }

    let x = rawX;
    let y = rawY;
    let z = rawZ;

    // Escape solid geometry cleanly if carrier dropped against a wall, curb, or deck edge
    SCRATCH_PROBE_A[0] = x;
    SCRATCH_PROBE_A[1] = y;
    SCRATCH_PROBE_A[2] = z;
    let solidTr = this.collider.traceBoxInto(
      DROPPED_ITEM_MINS,
      DROPPED_ITEM_MAXS,
      SCRATCH_PROBE_A,
      SCRATCH_PROBE_A,
      MASK_SHOT,
      SCRATCH_WORLD_TR,
    );
    if (solidTr.startsolid || solidTr.allsolid) {
      let escaped = false;
      for (let lift = 8; lift <= 48; lift += 8) {
        SCRATCH_PROBE_A[0] = x;
        SCRATCH_PROBE_A[1] = y;
        SCRATCH_PROBE_A[2] = z + lift;
        solidTr = this.collider.traceBoxInto(
          DROPPED_ITEM_MINS,
          DROPPED_ITEM_MAXS,
          SCRATCH_PROBE_A,
          SCRATCH_PROBE_A,
          MASK_SHOT,
          SCRATCH_WORLD_TR,
        );
        if (!solidTr.startsolid && !solidTr.allsolid) {
          z += lift;
          escaped = true;
          break;
        }
      }
      if (!escaped) {
        for (let di = 0; di < 4; di++) {
          const candX = x + PONG_PROBE_DIRS[di][0] * 16;
          const candY = y + PONG_PROBE_DIRS[di][1] * 16;
          SCRATCH_PROBE_A[0] = candX;
          SCRATCH_PROBE_A[1] = candY;
          SCRATCH_PROBE_A[2] = z + 8;
          solidTr = this.collider.traceBoxInto(
            DROPPED_ITEM_MINS,
            DROPPED_ITEM_MAXS,
            SCRATCH_PROBE_A,
            SCRATCH_PROBE_A,
            MASK_SHOT,
            SCRATCH_WORLD_TR,
          );
          if (!solidTr.startsolid && !solidTr.allsolid) {
            x = candX;
            y = candY;
            z += 8;
            escaped = true;
            break;
          }
        }
      }
      if (!escaped) return false;
    }

    if (snapToFloor) {
      SCRATCH_PROBE_A[0] = x;
      SCRATCH_PROBE_A[1] = y;
      SCRATCH_PROBE_A[2] = z + 4;
      SCRATCH_PROBE_B[0] = x;
      SCRATCH_PROBE_B[1] = y;
      SCRATCH_PROBE_B[2] = z - 512;
      const floorTr = this.collider.traceBoxInto(
        DROPPED_ITEM_MINS,
        DROPPED_ITEM_MAXS,
        SCRATCH_PROBE_A,
        SCRATCH_PROBE_B,
        MASK_SHOT,
        SCRATCH_WORLD_TR,
      );
      if (!floorTr.hit) {
        return false; // Open void underneath -> return flag home safely!
      }
      if (!floorTr.startsolid) {
        x = floorTr.endpos[0];
        y = floorTr.endpos[1];
        z = floorTr.endpos[2] + 6;
      }
    }

    if (this.isPointOutOfPlayableBounds(x, y, z) || this.isPointInHurtZone(x, y, z)) {
      return false;
    }
    outPos[0] = x;
    outPos[1] = y;
    outPos[2] = z;
    return true;
  }

  private dropCarriedFlag(
    p: SimPlayer,
    withToss = false,
    tossOrigin?: Vec3,
    tossVelocity?: Vec3,
    selfGraceMs = 0,
  ): void {
    const carriedId = p.carryingFlagId;
    let foundAny = false;
    for (let fi = 0; fi < this.flags.length; fi++) {
      const fl = this.flags[fi];
      if (fl.id !== carriedId && fl.carrierId !== p.id) continue;
      foundAny = true;

      const rawX = tossOrigin ? tossOrigin[0] : p.pmove.origin[0];
      const rawY = tossOrigin ? tossOrigin[1] : p.pmove.origin[1];
      const rawZ = tossOrigin ? tossOrigin[2] : p.pmove.origin[2] + (withToss ? 16 : 0);

      this.removeDroppedFlagItems(fl.id);
      if (!this.resolveSafeDroppedFlagPosition(rawX, rawY, rawZ, !withToss, SCRATCH_FLAG_POS)) {
        fl.carrierId = null;
        this.returnFlagHome(fl, 'Flag returned to base!');
        continue;
      }

      const ox = SCRATCH_FLAG_POS[0];
      const oy = SCRATCH_FLAG_POS[1];
      const oz = SCRATCH_FLAG_POS[2];
      fl.state = 'dropped';
      fl.carrierId = null;
      fl.droppedAtMs = this.serverTimeMs;
      fl.dropperId = selfGraceMs > 0 ? p.id : null;
      fl.dropperGraceUntilMs = selfGraceMs > 0 ? this.serverTimeMs + selfGraceMs : 0;
      fl.origin = [ox, oy, oz];

      if (withToss) {
        const vel: Vec3 = tossVelocity
          ? [tossVelocity[0], tossVelocity[1], tossVelocity[2]]
          : [
              p.pmove.velocity[0] * 0.35 + Math.cos(p.yaw) * 110,
              p.pmove.velocity[1] * 0.35 + Math.sin(p.yaw) * 110,
              140,
            ];
        this.spawnDroppedItem('flag', fl.id, [ox, oy, oz], vel, p.yaw, p.id, {
          team: fl.team,
          color: fl.team !== 0 ? this.getTeamColorFor(fl.team) : undefined,
          flagId: fl.id,
          ttlMs: 18_000,
        });
      }
    }
    if (foundAny || p.carryingFlagId !== null) {
      p.carryingFlagId = null;
      p.escortBy.clear();
    }
  }

  private takeBestSpareCo2(p: SimPlayer): Co2BottleSize | null {
    for (let i = 0; i < CO2_SPARE_ORDER.length; i++) {
      const size = CO2_SPARE_ORDER[i];
      const key = co2SizeToSpareKey(size);
      if (p.co2Spares[key] > 0) {
        p.co2Spares[key]--;
        return size;
      }
    }
    return null;
  }

  private startCo2Swap(p: SimPlayer): boolean {
    if (this.mode === 'instagib') {
      p.co2 = p.co2Max;
      p.noAir = false;
      p.co2SwappingMs = 0;
      p.pendingCo2SwapSize = null;
      return true;
    }
    if (p.co2SwappingMs > 0) return true;
    const nextSize = this.takeBestSpareCo2(p);
    if (!nextSize) {
      p.noAir = true;
      p.co2SwappingMs = 0;
      p.pendingCo2SwapSize = null;
      return false;
    }
    const delayMs = Math.max(0, this.getRuleset().co2ChangeDelayMs);
    p.noAir = false;
    if (delayMs === 0) {
      const prof = CO2_BOTTLE_PROFILES[nextSize];
      p.co2Size = nextSize;
      p.co2Max = prof.capacity;
      p.co2 = prof.capacity;
      p.co2SwappingMs = 0;
      p.pendingCo2SwapSize = null;
      return true;
    }
    p.pendingCo2SwapSize = nextSize;
    p.co2SwappingMs = delayMs;
    return true;
  }

  private stepPlayerCo2Swap(p: SimPlayer): void {
    if (p.co2SwappingMs <= 0) return;
    p.co2SwappingMs = Math.max(0, p.co2SwappingMs - SIM_DT * 1000);
    if (p.co2SwappingMs === 0 && p.pendingCo2SwapSize) {
      const nextSize = p.pendingCo2SwapSize;
      p.pendingCo2SwapSize = null;
      const prof = CO2_BOTTLE_PROFILES[nextSize];
      p.co2Size = nextSize;
      p.co2Max = prof.capacity;
      p.co2 = prof.capacity;
      p.noAir = false;
    }
  }

  private collectCo2Bottle(p: SimPlayer, size: Co2BottleSize): boolean {
    const prof = CO2_BOTTLE_PROFILES[size];
    const curProf = CO2_BOTTLE_PROFILES[p.co2Size];
    // Immediately load if out of air, empty, currently swapping, or strictly larger bottle while current bottle is partially spent
    if (p.noAir || p.co2 <= 0 || p.co2SwappingMs > 0 || (prof.rank > curProf.rank && p.co2 < p.co2Max)) {
      p.co2Size = size;
      p.co2Max = prof.capacity;
      p.co2 = prof.capacity;
      p.noAir = false;
      p.co2SwappingMs = 0;
      p.pendingCo2SwapSize = null;
      return true;
    }
    const key = co2SizeToSpareKey(size);
    if (p.co2Spares[key] >= MAX_CO2_SPARES_PER_TIER) {
      return false;
    }
    p.co2Spares[key]++;
    return true;
  }

  emptyCo2(playerId: string): boolean {
    if (this.mode === 'instagib' || this.isPlayInterrupted() || this.roundCountdownMs > 0) return false;
    const p = this.players.get(playerId);
    if (!p || !p.alive) return false;
    p.co2 = 0;
    p.co2SwappingMs = 0;
    p.pendingCo2SwapSize = null;
    this.startCo2Swap(p);
    return true;
  }

  dropItem(playerId: string, kind: DropItemKind): boolean {
    if (this.isPlayInterrupted() || this.roundCountdownMs > 0) return false;
    const p = this.players.get(playerId);
    if (!p || !p.alive) return false;

    const cp = Math.cos(p.pitch);
    const sp = Math.sin(p.pitch);
    const cy = Math.cos(p.yaw);
    const sy = Math.sin(p.yaw);
    const fx = cp * cy;
    const fy = cp * sy;
    const fz = sp;

    const chestX = p.pmove.origin[0];
    const chestY = p.pmove.origin[1];
    const chestZ = p.pmove.origin[2] + 14;
    SCRATCH_PROBE_A[0] = chestX;
    SCRATCH_PROBE_A[1] = chestY;
    SCRATCH_PROBE_A[2] = chestZ;
    SCRATCH_PROBE_B[0] = chestX + fx * 18;
    SCRATCH_PROBE_B[1] = chestY + fy * 18;
    SCRATCH_PROBE_B[2] = chestZ + fz * 18;
    const tr = this.collider.traceBoxInto(
      DROPPED_ITEM_MINS,
      DROPPED_ITEM_MAXS,
      SCRATCH_PROBE_A,
      SCRATCH_PROBE_B,
      MASK_SHOT,
      SCRATCH_WORLD_TR,
    );
    const dropOrigin: Vec3 = tr.hit
      ? [tr.endpos[0] + tr.planeNormal[0] * 0.5, tr.endpos[1] + tr.planeNormal[1] * 0.5, tr.endpos[2] + tr.planeNormal[2] * 0.5]
      : [SCRATCH_PROBE_B[0], SCRATCH_PROBE_B[1], SCRATCH_PROBE_B[2]];
    const dropVel: Vec3 = [
      fx * 220 + p.pmove.velocity[0] * 0.25,
      fy * 220 + p.pmove.velocity[1] * 0.25,
      fz * 220 + 120,
    ];

    switch (kind) {
      case 'flag': {
        if (!p.carryingFlagId) return false;
        this.dropCarriedFlag(p, true, dropOrigin, dropVel, DROPPED_ITEM_SELF_GRACE_MS);
        this.metaVersion++;
        return true;
      }

      case 'gun': {
        if (this.mode === 'instagib') return false;
        if (p.marker === 'pgp' && p.ownedMarkers.size <= 1) return false;
        const droppedMarker = p.marker;
        this.spawnDroppedItem('marker', droppedMarker, dropOrigin, dropVel, p.yaw, p.id);
        p.ownedMarkers.delete(droppedMarker);
        let fallback: MarkerId = 'pgp';
        let bestRank = -1;
        for (const owned of p.ownedMarkers) {
          const r = MARKER_RANK[owned] ?? 0;
          if (r > bestRank) {
            bestRank = r;
            fallback = owned;
          }
        }
        p.ownedMarkers.add(fallback);
        p.marker = fallback;
        p.lastInputMarker = fallback;
        const prof = MARKER_PROFILES[fallback];
        if (p.hopperMax > prof.hopperCapacity && p.hopperMax <= 200) {
          p.hopperMax = prof.hopperCapacity;
          p.ammo = Math.min(p.ammo, p.hopperMax);
        }
        this.metaVersion++;
        return true;
      }

      case 'barrel': {
        if (this.mode === 'instagib' || p.barrel === 'none') return false;
        const droppedBarrel = p.barrel;
        this.spawnDroppedItem('barrel', droppedBarrel, dropOrigin, dropVel, p.yaw, p.id);
        p.barrel = 'none';
        this.metaVersion++;
        return true;
      }

      case 'hopper': {
        if (this.mode === 'instagib' || p.hopperMax <= 100) return false;
        const droppedCap = p.hopperMax;
        this.spawnDroppedItem('hopper', String(droppedCap), dropOrigin, dropVel, p.yaw, p.id);
        p.hopperMax = 100;
        p.ammo = Math.min(p.ammo, 100);
        this.metaVersion++;
        return true;
      }

      case 'co2': {
        if (this.mode === 'instagib') return false;
        const spare = this.takeBestSpareCo2(p);
        if (spare) {
          this.spawnDroppedItem('co2', spare, dropOrigin, dropVel, p.yaw, p.id);
          return true;
        }
        if (!p.noAir && p.co2 > 0) {
          const loadedSize = p.co2Size;
          this.spawnDroppedItem('co2', loadedSize, dropOrigin, dropVel, p.yaw, p.id);
          p.co2 = 0;
          p.co2SwappingMs = 0;
          p.pendingCo2SwapSize = null;
          p.noAir = true;
          return true;
        }
        return false;
      }
    }
  }

  private tryFireMarker(
    p: SimPlayer,
    tickSplats: SplatEvent[],
    tickShotEvents: ShotEvent[],
    tickShatterEvents: BreakableShatterEvent[],
  ): void {
    if (this.isPlayInterrupted() || this.roundCountdownMs > 0) return;
    if (!p.alive || !p.firing) return;
    if (this.serverTimeMs < p.nextFireMs) return;

    const isInstagib = this.mode === 'instagib';
    const ruleset = this.getRuleset();
    const prof = MARKER_PROFILES[isInstagib ? 'pgp' : p.marker];

    // Optional DP2 v1.80-b48 gun overheat/freeze (dp2_b48_museum ONLY; disabled in instagib)
    if (!isInstagib && ruleset.gunOverheat && p.gunHeat > 100) {
      p.nextFireMs = this.serverTimeMs + 120;
      return;
    }

    const preShotCo2 = p.co2;
    const preShotCo2Max = p.co2Max;

    if (isInstagib) {
      p.marker = 'pgp';
      p.ammo = INSTAGIB_AMMO;
      p.hopperMax = INSTAGIB_AMMO;
      p.co2 = p.co2Max;
      p.noAir = false;
      p.co2SwappingMs = 0;
    } else {
      if (p.co2SwappingMs > 0) {
        return;
      }
      if (p.noAir || p.co2 <= 0) {
        this.startCo2Swap(p);
        return;
      }
      if (p.ammo <= 0) {
        // Quick hopper reload pause in fast web arena flow
        p.ammo = p.hopperMax;
        p.nextFireMs = this.serverTimeMs + 950;
        return;
      }

      p.ammo = Math.max(0, p.ammo - 1);
      p.co2 = Math.max(0, p.co2 - prof.co2PerShot);
      if (p.co2 <= 0) {
        this.startCo2Swap(p);
      }
      if (ruleset.gunOverheat) {
        p.gunHeat += 11;
        if (p.gunHeat > 100) p.gunHeat += 25;
      }
    }

    p.nextFireMs = this.serverTimeMs + prof.fireIntervalMs;
    p.lastFireMs = this.serverTimeMs;
    p.shotSeq++;

    const muzzle: Vec3 = [0, 0, 0];
    const shotDir: Vec3 = [0, 0, 0];
    traceMarkerShotInto(
      this.collider,
      this.dynamics.hasDynamicEntities ? this.dynamics.getActiveSolidBoxes() : undefined,
      p.pmove, p.yaw, p.pitch, p.fireHand, muzzle, shotDir,
    );
    tickShotEvents.push({
      id: this.nextShotId++,
      shooterId: p.id,
      marker: p.marker,
      origin: muzzle,
      dir: shotDir,
    });

    const ballistics = computePaintballBallistics({
      marker: p.marker,
      barrel: p.barrel,
      ruleset,
      mode: this.mode,
      co2: preShotCo2,
      co2Max: preShotCo2Max,
      shotSeq: p.shotSeq,
    });
    const launchVelocity = computePaintballLaunchVelocity(
      shotDir,
      p.pmove.velocity,
      ballistics.speed,
      ballistics.addPlayerSpeed,
      p.pmove.onGround,
    );
    const lagCompMode = this.settings.lagCompMode;
    const cappedHalfRttMs = clamp(p.pingMs * 0.5, 0, this.settings.lagCompMaxMs);

    const proj: SimProjectile = {
      id: this.nextProjId++,
      shotSeq: p.shotSeq,
      ownerId: p.id,
      team: p.team,
      color: this.getTeamColorFor(p.team),
      marker: p.marker,
      fromGrenade: false,
      origin: [muzzle[0], muzzle[1], muzzle[2]],
      velocity: launchVelocity,
      gravity: ballistics.gravity,
      dragPerSec: ballistics.dragPerSec,
      spawnTimeMs: this.serverTimeMs,
      expiresAtMs: this.serverTimeMs + 2200,
      ageSec: 0,
      curvePhase: ballistics.curvePhase,
      curveAmp: ballistics.curveAccelMag,
      curveAccelMag: ballistics.curveAccelMag,
      curveDirH: ballistics.curveDirH,
      curveDirV: ballistics.curveDirV,
      ownerLagMs: lagCompMode === 'rewind' ? cappedHalfRttMs : 0,
    };

    // Capture the actual muzzle position before lag compensation can move the ball.
    proj.launchX = proj.origin[0];
    proj.launchY = proj.origin[1];
    proj.launchZ = proj.origin[2];

    // Bounded Forward Spawn-Advance ('forward' mode): advance marker ball along real-time BSP + real-time players, ZERO hitbox rewind!
    if (lagCompMode === 'forward' && cappedHalfRttMs > 0.5) {
      const steps = Math.max(1, Math.ceil(cappedHalfRttMs / (SIM_DT * 1000)));
      const subDt = (cappedHalfRttMs * 0.001) / steps;
      proj.launchTimeMs = this.serverTimeMs;
      proj.spawnTimeMs = this.serverTimeMs - cappedHalfRttMs;
      for (let s = 0; s < steps; s++) {
        if (!this.stepSingleProjectile(proj, subDt, tickSplats, tickShatterEvents, false)) {
          return;
        }
      }
    }

    this.projectiles.push(proj);
  }

  /**
   * Throws an authentic DP2 Paint Grenade from the player if alive, off cooldown, and carrying grenades.
   */
  throwGrenade(playerId: string, cookMs = 0): boolean {
    if (this.isPlayInterrupted() || this.roundCountdownMs > 0) return false;
    const p = this.players.get(playerId);
    if (!p || !p.alive || p.grenades <= 0 || this.serverTimeMs < p.nextGrenadeMs) return false;
    this.spawnGrenade(p, cookMs, 'grenade');
    return true;
  }

  /**
   * Throws an authentic DP2 Smoke Grenade (`item_pballsmoke`) if enabled, alive, off cooldown, and carrying smoke.
   */
  throwSmoke(playerId: string): boolean {
    if (this.isPlayInterrupted() || this.roundCountdownMs > 0) return false;
    if (!getEffectiveSmokeGrenadesEnabled(this.settings)) return false;
    const p = this.players.get(playerId);
    if (!p || !p.alive || p.smokeGrenades <= 0 || this.serverTimeMs < p.nextSmokeMs) return false;
    this.spawnGrenade(p, 0, 'smoke');
    return true;
  }

  private tryThrowGrenade(p: SimPlayer): void {
    if (this.isPlayInterrupted() || this.roundCountdownMs > 0) return;
    if (!p.wantThrowGrenade) {
      if (!p.latestThrowGrenade) {
        p.grenadeHeld = false;
        p.pendingGrenadeCookMs = 0;
      }
      return;
    }
    if (!p.grenadeHeld && p.alive && p.grenades > 0 && this.serverTimeMs >= p.nextGrenadeMs) {
      p.grenadeHeld = true;
      this.spawnGrenade(p, p.pendingGrenadeCookMs, 'grenade');
      p.pendingGrenadeCookMs = 0;
    }
    if (!p.isBot) {
      p.wantThrowGrenade = p.latestThrowGrenade;
      if (!p.latestThrowGrenade) {
        p.grenadeHeld = false;
        p.pendingGrenadeCookMs = 0;
      }
    } else {
      p.pendingGrenadeCookMs = 0;
    }
  }

  private tryThrowSmoke(p: SimPlayer): void {
    if (this.isPlayInterrupted() || this.roundCountdownMs > 0) return;
    if (!p.wantThrowSmoke) {
      if (!p.latestThrowSmoke) {
        p.smokeHeld = false;
      }
      return;
    }
    if (
      !p.smokeHeld &&
      p.alive &&
      getEffectiveSmokeGrenadesEnabled(this.settings) &&
      p.smokeGrenades > 0 &&
      this.serverTimeMs >= p.nextSmokeMs
    ) {
      p.smokeHeld = true;
      this.spawnGrenade(p, 0, 'smoke');
    }
    if (!p.isBot) {
      p.wantThrowSmoke = p.latestThrowSmoke;
      if (!p.latestThrowSmoke) {
        p.smokeHeld = false;
      }
    }
  }

  private spawnGrenade(p: SimPlayer, cookMs = 0, kind: 'grenade' | 'smoke' = 'grenade'): void {
    if (kind === 'smoke') {
      p.smokeGrenades = Math.max(0, p.smokeGrenades - 1);
      p.nextSmokeMs = this.serverTimeMs + GRENADE_COOLDOWN_MS;
    } else {
      p.grenades = Math.max(0, p.grenades - 1);
      p.nextGrenadeMs = this.serverTimeMs + GRENADE_COOLDOWN_MS;
    }

    const ruleset = this.getRuleset();
    const effectiveCookMs =
      kind === 'grenade' && ruleset.cookableBankGrenades ? clamp(cookMs, 0, GRENADE_MAX_COOK_MS) : 0;
    const fuseMs = kind === 'smoke' ? SMOKE_FUSE_MS : Math.max(50, GRENADE_FUSE_MS - effectiveCookMs);

    const cp = Math.cos(p.pitch);
    const sp = Math.sin(p.pitch);
    const cy = Math.cos(p.yaw);
    const sy = Math.sin(p.yaw);
    const fx = cp * cy;
    const fy = cp * sy;
    const fz = sp;
    const rx = sy;
    const ry = -cy;

    const ex = p.pmove.origin[0];
    const ey = p.pmove.origin[1];
    const ez = p.pmove.origin[2] + p.pmove.eyeHeight;

    SCRATCH_PROBE_A[0] = ex;
    SCRATCH_PROBE_A[1] = ey;
    SCRATCH_PROBE_A[2] = ez;
    SCRATCH_PROBE_B[0] = ex + fx * 18 + rx * 5;
    SCRATCH_PROBE_B[1] = ey + fy * 18 + ry * 5;
    SCRATCH_PROBE_B[2] = ez + fz * 18 - 3;

    const tr = this.collider.traceBoxInto(
      GRENADE_MINS,
      GRENADE_MAXS,
      SCRATCH_PROBE_A,
      SCRATCH_PROBE_B,
      MASK_SHOT,
      SCRATCH_WORLD_TR,
    );
    const ox = tr.hit ? tr.endpos[0] + tr.planeNormal[0] * 0.5 : SCRATCH_PROBE_B[0];
    const oy = tr.hit ? tr.endpos[1] + tr.planeNormal[1] * 0.5 : SCRATCH_PROBE_B[1];
    const oz = tr.hit ? tr.endpos[2] + tr.planeNormal[2] * 0.5 : SCRATCH_PROBE_B[2];

    this.grenades.push({
      id: this.nextProjId++,
      kind,
      ownerId: p.id,
      team: p.team,
      color: this.getTeamColorFor(p.team),
      marker: p.marker,
      origin: [ox, oy, oz],
      velocity: [
        fx * GRENADE_THROW_SPEED + p.pmove.velocity[0] * 0.45,
        fy * GRENADE_THROW_SPEED + p.pmove.velocity[1] * 0.45,
        fz * GRENADE_THROW_SPEED + GRENADE_UP_BOOST + p.pmove.velocity[2] * 0.25,
      ],
      spawnTimeMs: this.serverTimeMs,
      detonateAtMs: this.serverTimeMs + fuseMs,
      bounces: 0,
      lastBounceNormal: [0, 0, 1],
      hasBounceNormal: false,
      hasWallBounce: false,
      ownerLagMs: 0, // NEVER apply lag comp to paint or smoke grenades!
    });
  }

  private deploySmokeCloud(g: SimGrenade, tickGrenadeEvents: GrenadeEvent[]): void {
    SCRATCH_PROBE_A[0] = g.origin[0];
    SCRATCH_PROBE_A[1] = g.origin[1];
    SCRATCH_PROBE_A[2] = g.origin[2];
    SCRATCH_PROBE_B[0] = g.origin[0];
    SCRATCH_PROBE_B[1] = g.origin[1];
    SCRATCH_PROBE_B[2] = g.origin[2] + 10;
    const liftTr = this.collider.traceRayInto(SCRATCH_PROBE_A, SCRATCH_PROBE_B, MASK_SHOT, SCRATCH_WORLD_TR);
    const bx = liftTr.hit ? liftTr.endpos[0] : SCRATCH_PROBE_B[0];
    const by = liftTr.hit ? liftTr.endpos[1] : SCRATCH_PROBE_B[1];
    const bz = liftTr.hit ? liftTr.endpos[2] : SCRATCH_PROBE_B[2];

    tickGrenadeEvents.push({
      id: g.id,
      kind: 'smoke_deploy',
      origin: [bx, by, bz],
      color: g.color,
    });

    this.smokeClouds.push({
      id: this.nextSmokeCloudId++,
      origin: [bx, by, bz],
      radius: SMOKE_CLOUD_START_RADIUS,
      maxRadius: SMOKE_CLOUD_MAX_RADIUS,
      spawnTimeMs: this.serverTimeMs,
      expiresAtMs: this.serverTimeMs + SMOKE_CLOUD_DURATION_MS,
      totalMs: SMOKE_CLOUD_DURATION_MS,
      team: g.team,
      color: g.color,
    });
  }

  private stepSmokeClouds(): void {
    const clouds = this.smokeClouds;
    const now = this.serverTimeMs;
    for (let i = clouds.length - 1; i >= 0; i--) {
      const c = clouds[i];
      if (now >= c.expiresAtMs) {
        const last = clouds.length - 1;
        if (i !== last) clouds[i] = clouds[last];
        clouds.pop();
        continue;
      }
      const age = Math.max(0, now - c.spawnTimeMs);
      const t = age >= SMOKE_CLOUD_EXPAND_MS ? 1 : age / SMOKE_CLOUD_EXPAND_MS;
      const smooth = 1 - (1 - t) * (1 - t);
      c.radius = SMOKE_CLOUD_START_RADIUS + (c.maxRadius - SMOKE_CLOUD_START_RADIUS) * smooth;
    }
  }

  private emitBankBurstWave(
    ownerId: string,
    team: TeamId,
    color: TeamColor,
    marker: MarkerId,
    origin: Vec3,
    axis: Vec3,
    waveIndex: number,
    seedId: number,
    ballCount: number,
    gravity: number,
  ): void {
    const bx = origin[0];
    const by = origin[1];
    const bz = origin[2];

    // Normalize directional cone axis (last bounce surface normal) and construct orthonormal tangent frame
    const aLen = Math.hypot(axis[0], axis[1], axis[2]) || 1;
    const ax = axis[0] / aLen;
    const ay = axis[1] / aLen;
    const az = axis[2] / aLen;

    let t1x: number, t1y: number, t1z: number;
    if (Math.abs(az) < 0.9) {
      // h = (0, 0, 1); t1 = normalize(h x axis) = normalize((-ay, ax, 0))
      const hLen = Math.hypot(ax, ay) || 1;
      t1x = -ay / hLen;
      t1y = ax / hLen;
      t1z = 0;
    } else {
      // h = (1, 0, 0); t1 = normalize(h x axis) = normalize((0, -az, ay))
      const hLen = Math.hypot(az, ay) || 1;
      t1x = 0;
      t1y = -az / hLen;
      t1z = ay / hLen;
    }
    // t2 = axis x t1
    const t2x = ay * t1z - az * t1y;
    const t2y = az * t1x - ax * t1z;
    const t2z = ax * t1y - ay * t1x;

    const goldenAngle = 2.399963229728653;
    const baseAngle = ((seedId % 19) * 0.33) + waveIndex * 1.13;
    const coneCount = Math.floor(ballCount / 2); // Exact 50% biased along cone around last bounce normal!
    const radialCount = ballCount - coneCount;   // Exact 50% radial 360° burst!

    // 1. 50% Directional Bank-Shot Cone around last bounce normal (v1.73 corner-clearing skill!)
    for (let k = 0; k < coneCount; k++) {
      const phi = baseAngle + k * goldenAngle;
      const frac = coneCount > 1 ? k / (coneCount - 1) : 0.3;
      const theta = 0.06 + frac * 0.52; // ~3.5°..33° cone (dot >= 0.84 with bounce normal)
      const cosT = Math.cos(theta);
      const sinT = Math.sin(theta);
      const cosP = Math.cos(phi);
      const sinP = Math.sin(phi);
      const dx = ax * cosT + (t1x * cosP + t2x * sinP) * sinT;
      const dy = ay * cosT + (t1y * cosP + t2y * sinP) * sinT;
      const dz = az * cosT + (t1z * cosP + t2z * sinP) * sinT;
      const speed = 640 + (((k + waveIndex * 11) * 79 + seedId * 29) % 340);

      this.projectiles.push({
        id: this.nextProjId++,
        ownerId,
        team,
        color,
        marker,
        fromGrenade: true,
        origin: [bx + dx * 4, by + dy * 4, bz + dz * 4],
        velocity: [dx * speed, dy * speed, dz * speed],
        gravity,
        dragPerSec: 0,
        spawnTimeMs: this.serverTimeMs,
        expiresAtMs: this.serverTimeMs + 1600,
        ageSec: 0,
        curvePhase: 0,
        curveAmp: 0,
        curveAccelMag: 0,
        curveDirH: 1,
        curveDirV: 1,
        ownerLagMs: 0,
      });
    }

    // 2. 50% Radial 360° Burst
    for (let k = 0; k < radialCount; k++) {
      const azim = baseAngle + 0.5 + k * goldenAngle;
      const elev =
        k < Math.ceil(radialCount * 0.45)
          ? 0.04 + (k / Math.max(1, radialCount - 1)) * 0.28
          : 0.24 + (k / Math.max(1, radialCount - 1)) * 0.54;
      const cosE = Math.cos(elev);
      const dx = Math.cos(azim) * cosE;
      const dy = Math.sin(azim) * cosE;
      const dz = Math.sin(elev);
      const speed = 540 + (((k + waveIndex * 7) * 73 + seedId * 31) % 340);

      this.projectiles.push({
        id: this.nextProjId++,
        ownerId,
        team,
        color,
        marker,
        fromGrenade: true,
        origin: [bx + dx * 4, by + dy * 4, bz + dz * 4],
        velocity: [dx * speed, dy * speed, dz * speed],
        gravity,
        dragPerSec: 0,
        spawnTimeMs: this.serverTimeMs,
        expiresAtMs: this.serverTimeMs + 1600,
        ageSec: 0,
        curvePhase: 0,
        curveAmp: 0,
        curveAccelMag: 0,
        curveDirH: 1,
        curveDirV: 1,
        ownerLagMs: 0,
      });
    }
  }

  private detonateGrenade(
    g: SimGrenade,
    tickSplats: SplatEvent[],
    tickGrenadeEvents: GrenadeEvent[],
    tickShatterEvents: BreakableShatterEvent[],
  ): void {
    const ruleset = this.getRuleset();

    // Lift burst origin slightly off floor/wall without embedding into ceiling
    SCRATCH_PROBE_A[0] = g.origin[0];
    SCRATCH_PROBE_A[1] = g.origin[1];
    SCRATCH_PROBE_A[2] = g.origin[2];
    SCRATCH_PROBE_B[0] = g.origin[0];
    SCRATCH_PROBE_B[1] = g.origin[1];
    SCRATCH_PROBE_B[2] = g.origin[2] + 10;
    const liftTr = this.collider.traceRayInto(SCRATCH_PROBE_A, SCRATCH_PROBE_B, MASK_SHOT, SCRATCH_WORLD_TR);
    const bx = liftTr.hit ? liftTr.endpos[0] : SCRATCH_PROBE_B[0];
    const by = liftTr.hit ? liftTr.endpos[1] : SCRATCH_PROBE_B[1];
    const bz = liftTr.hit ? liftTr.endpos[2] : SCRATCH_PROBE_B[2];

    // Emit explicit detonation cue so clients trigger detonation pop ONLY on detonation (never on throw!)
    tickGrenadeEvents.push({
      id: g.id,
      kind: 'detonate',
      origin: [bx, by, bz],
      color: g.color,
    });

    // Shatter any intact func_breakable glass/crates within blast radius
    if (this.dynamics.hasDynamicEntities) {
      const beforeShatter = tickShatterEvents.length;
      this.dynamics.damageBreakablesInRadius(
        [bx, by, bz],
        BREAKABLE_GRENADE_RADIUS,
        3,
        () => this.nextEventId++,
        g.ownerId,
        g.color,
        tickShatterEvents,
      );
      if (tickShatterEvents.length > beforeShatter) {
        this.metaVersion++;
      }
    }

    // Tag nearby enemy players for damage/suppression assists
    for (let pi = 0; pi < this.playerList.length; pi++) {
      const enemy = this.playerList[pi];
      if (!enemy.alive || enemy.team === g.team || enemy.id === g.ownerId) continue;
      const dx = enemy.pmove.origin[0] - bx;
      const dy = enemy.pmove.origin[1] - by;
      const dz = enemy.pmove.origin[2] - bz;
      if (dx * dx + dy * dy + dz * dz <= ASSIST_GRENADE_RAD_SQ) {
        enemy.recentTaggedBy.set(g.ownerId, this.serverTimeMs);
      }
    }

    // Anchor detonation splat to nearest floor/surface so the pop paints immediately
    SCRATCH_PROBE_A[0] = bx;
    SCRATCH_PROBE_A[1] = by;
    SCRATCH_PROBE_A[2] = bz;
    SCRATCH_PROBE_B[0] = bx;
    SCRATCH_PROBE_B[1] = by;
    SCRATCH_PROBE_B[2] = bz - 36;
    const floorTr = this.collider.traceRayInto(SCRATCH_PROBE_A, SCRATCH_PROBE_B, MASK_SHOT, SCRATCH_WORLD_TR);
    const splatOrigin: Vec3 = floorTr.hit
      ? [floorTr.endpos[0], floorTr.endpos[1], floorTr.endpos[2]]
      : [bx, by, bz];
    const splatNormal: Vec3 = floorTr.hit
      ? [floorTr.planeNormal[0], floorTr.planeNormal[1], floorTr.planeNormal[2]]
      : [0, 0, 1];

    const burstSplat: SplatEvent = {
      id: this.nextSplatId++,
      origin: splatOrigin,
      normal: splatNormal,
      color: g.color,
      radius: 22,
      shooterId: g.ownerId,
      grenadeBurst: true,
      surface: this.surfaceIndex.lookup(splatOrigin, splatNormal),
    };
    tickSplats.push(burstSplat);
    this.recordSplat(burstSplat);

    const gravity = ruleset.ballGravity;

    if (ruleset.cookableBankGrenades) {
      // DP2 v1.73 directional bank-shot grenade: 3 rapid micro-burst ticks (20 + 8 + 8 = 36 balls, ZERO lag comp!)
      // 50% biased along cone around last bounce surface normal + 50% radial 360° burst!
      let axis: Vec3;
      if (g.hasBounceNormal) {
        axis = [g.lastBounceNormal[0], g.lastBounceNormal[1], g.lastBounceNormal[2]];
      } else {
        const vLen = Math.hypot(g.velocity[0], g.velocity[1], g.velocity[2]);
        axis = vLen > 10 ? [g.velocity[0] / vLen, g.velocity[1] / vLen, g.velocity[2] / vLen] : [0, 0, 1];
      }

      const burstOrigin: Vec3 = [bx, by, bz];
      // Wave 0 immediately (20 balls: 10 directional cone + 10 radial)
      this.emitBankBurstWave(g.ownerId, g.team, g.color, g.marker, burstOrigin, axis, 0, g.id, GRENADE_BURST_COUNT, gravity);

      // Schedule waves 1 & 2 (8 balls each = 36 total across 3 rapid micro-burst ticks!)
      this.pendingGrenadeBursts.push({
        ownerId: g.ownerId,
        team: g.team,
        color: g.color,
        marker: g.marker,
        origin: burstOrigin,
        axis,
        waveIndex: 1,
        remainingWaves: 2,
        nextEmitAtMs: this.serverTimeMs + 31,
        seedId: g.id,
        gravity,
      });
      return;
    }

    // Legacy / dp2_b48_museum single-tick 20-ball radial burst (zero lag comp!)
    const goldenAngle = 2.399963229728653;
    const baseAngle = (g.id % 19) * 0.33;
    for (let k = 0; k < GRENADE_BURST_COUNT; k++) {
      const az = baseAngle + k * goldenAngle;
      const elev =
        k < 8
          ? 0.04 + (k / 7) * 0.24
          : 0.28 + ((k - 8) / (GRENADE_BURST_COUNT - 9)) * 0.54;
      const cosE = Math.cos(elev);
      const dx = Math.cos(az) * cosE;
      const dy = Math.sin(az) * cosE;
      const dz = Math.sin(elev);
      const speed = 540 + ((k * 73 + g.id * 29) % 340);

      this.projectiles.push({
        id: this.nextProjId++,
        ownerId: g.ownerId,
        team: g.team,
        color: g.color,
        marker: g.marker,
        fromGrenade: true,
        origin: [bx + dx * 4, by + dy * 4, bz + dz * 4],
        velocity: [dx * speed, dy * speed, dz * speed],
        gravity,
        dragPerSec: 0,
        spawnTimeMs: this.serverTimeMs,
        expiresAtMs: this.serverTimeMs + 1600,
        ageSec: 0,
        curvePhase: 0,
        curveAmp: 0,
        curveAccelMag: 0,
        curveDirH: 1,
        curveDirV: 1,
        ownerLagMs: 0,
      });
    }
  }

  private stepPendingGrenadeBursts(): void {
    const bursts = this.pendingGrenadeBursts;
    for (let i = bursts.length - 1; i >= 0; i--) {
      if (this.isPlayInterrupted() || bursts.length === 0) {
        break;
      }
      if (i >= bursts.length) continue;
      const pb = bursts[i];
      if (!pb || this.serverTimeMs < pb.nextEmitAtMs) continue;
      this.emitBankBurstWave(
        pb.ownerId,
        pb.team,
        pb.color,
        pb.marker,
        pb.origin,
        pb.axis,
        pb.waveIndex,
        pb.seedId,
        8,
        pb.gravity,
      );
      pb.waveIndex++;
      pb.remainingWaves--;
      if (pb.remainingWaves <= 0 && i < bursts.length) {
        const last = bursts.length - 1;
        if (i !== last) bursts[i] = bursts[last];
        bursts.pop();
      } else {
        pb.nextEmitAtMs = this.serverTimeMs + 31;
      }
    }
  }

  private stepGrenades(
    tickSplats: SplatEvent[],
    tickGrenadeEvents: GrenadeEvent[],
    tickShatterEvents: BreakableShatterEvent[],
  ): void {
    const grens = this.grenades;
    for (let i = grens.length - 1; i >= 0; i--) {
      if (this.isPlayInterrupted() || grens.length === 0) {
        break;
      }
      if (i >= grens.length) continue;
      const g = grens[i];
      if (!g) continue;
      g.velocity[2] -= GRENADE_GRAVITY * SIM_DT;

      SCRATCH_NEXT_ORIGIN[0] = g.origin[0] + g.velocity[0] * SIM_DT;
      SCRATCH_NEXT_ORIGIN[1] = g.origin[1] + g.velocity[1] * SIM_DT;
      SCRATCH_NEXT_ORIGIN[2] = g.origin[2] + g.velocity[2] * SIM_DT;

      const tr = this.collider.traceBoxInto(
        GRENADE_MINS,
        GRENADE_MAXS,
        g.origin,
        SCRATCH_NEXT_ORIGIN,
        MASK_SHOT,
        SCRATCH_WORLD_TR,
      );

      if (tr.hit) {
        const nx = tr.planeNormal[0];
        const ny = tr.planeNormal[1];
        const nz = tr.planeNormal[2];
        g.origin[0] = tr.endpos[0] + nx * 0.25;
        g.origin[1] = tr.endpos[1] + ny * 0.25;
        g.origin[2] = tr.endpos[2] + nz * 0.25;

        let vx = g.velocity[0];
        let vy = g.velocity[1];
        let vz = g.velocity[2];
        const vn = vx * nx + vy * ny + vz * nz;
        if (vn < 0) {
          const isWallSurface = Math.abs(nz) < 0.7;
          if (isWallSurface || !g.hasWallBounce) {
            g.lastBounceNormal[0] = nx;
            g.lastBounceNormal[1] = ny;
            g.lastBounceNormal[2] = nz;
            g.hasBounceNormal = true;
            if (isWallSurface) g.hasWallBounce = true;
          }

          if (Math.abs(vn) > 35) {
            tickGrenadeEvents.push({
              id: g.id,
              kind: 'bounce',
              origin: [g.origin[0], g.origin[1], g.origin[2]],
              color: g.color,
            });
          }

          const k = 1.58 * vn; // 0.58 rubberized paint grenade restitution
          vx -= k * nx;
          vy -= k * ny;
          vz -= k * nz;
          if (nz > 0.7) {
            vx *= 0.80;
            vy *= 0.80;
            if (Math.abs(vz) < 42 && vx * vx + vy * vy < 400) {
              vx = 0;
              vy = 0;
              vz = 0;
            }
          }
          g.velocity[0] = vx;
          g.velocity[1] = vy;
          g.velocity[2] = vz;
          g.bounces++;
        }
      } else {
        g.origin[0] = SCRATCH_NEXT_ORIGIN[0];
        g.origin[1] = SCRATCH_NEXT_ORIGIN[1];
        g.origin[2] = SCRATCH_NEXT_ORIGIN[2];
      }

      if (this.serverTimeMs >= g.detonateAtMs) {
        if (g.kind === 'smoke') {
          this.deploySmokeCloud(g, tickGrenadeEvents);
        } else {
          this.detonateGrenade(g, tickSplats, tickGrenadeEvents, tickShatterEvents);
        }
        if (this.isPlayInterrupted() || grens.length === 0) {
          break;
        }
        if (i < grens.length) {
          const last = grens.length - 1;
          if (i !== last) grens[i] = grens[last];
          grens.pop();
        }
      }
    }
  }

  private tryCollectPickup(p: SimPlayer, pk: SimPickup): boolean {
    if (this.mode === 'instagib' && pk.kind !== 'grenade') {
      return false;
    }
    const accent = this.getTeamColorFor(p.team);
    switch (pk.kind) {
      case 'marker': {
        const target = normalizeMarkerId(pk.subtype, 'autococker');
        const prof = MARKER_PROFILES[target];
        p.ownedMarkers.add(target);
        if (target !== p.marker) {
          if (MARKER_RANK[target] <= MARKER_RANK[p.marker]) return false;
          p.marker = target;
          if (prof.hopperCapacity > p.hopperMax) {
            p.hopperMax = prof.hopperCapacity;
          }
          p.ammo = p.hopperMax;
          if (!p.isBot) {
            this.pushAnnouncement(`${p.name} equipped ${prof.name}!`, accent, {
              kind: 'pickup',
              pickupKind: 'marker',
              actorId: p.id,
            });
          }
          return true;
        }
        if (p.ammo < p.hopperMax) {
          p.ammo = p.hopperMax;
          return true;
        }
        return false;
      }

      case 'barrel': {
        const target = normalizeBarrelId(pk.subtype, 'chrome');
        if (BARREL_RANK[target] <= BARREL_RANK[p.barrel]) return false;
        p.barrel = target;
        if (!p.isBot) {
          this.pushAnnouncement(`${p.name} fitted ${BARREL_PROFILES[target].name} barrel!`, accent, {
            kind: 'pickup',
            pickupKind: 'barrel',
            actorId: p.id,
          });
        }
        return true;
      }

      case 'hopper': {
        const cap = normalizeHopperCapacity(pk.subtype);
        if (cap <= p.hopperMax) return false;
        p.hopperMax = cap;
        p.ammo = Math.max(p.ammo, cap);
        if (!p.isBot) {
          this.pushAnnouncement(`${p.name} equipped ${cap}-ball hopper!`, accent, {
            kind: 'pickup',
            pickupKind: 'hopper',
            actorId: p.id,
          });
        }
        return true;
      }

      case 'ammo': {
        if (p.ammo >= p.hopperMax) return false;
        const add = normalizeAmmoAmount(pk.subtype);
        p.ammo = Math.min(p.hopperMax, p.ammo + add);
        if (!p.isBot) {
          this.pushAnnouncement(`${p.name} reloaded +${add} paintballs`, accent, {
            kind: 'pickup',
            pickupKind: 'ammo',
            actorId: p.id,
          });
        }
        return true;
      }

      case 'co2': {
        const size = normalizeCo2BottleSize(pk.subtype);
        if (!this.collectCo2Bottle(p, size)) return false;
        if (!p.isBot) {
          this.pushAnnouncement(`${p.name} picked up CO2 (${size})`, accent, {
            kind: 'pickup',
            pickupKind: 'co2',
            actorId: p.id,
          });
        }
        return true;
      }

      case 'grenade': {
        const smokeEnabled = getEffectiveSmokeGrenadesEnabled(this.settings);
        const isSmokeOnly = pk.subtype.toLowerCase().includes('smoke');
        let collected = false;
        if (isSmokeOnly) {
          if (smokeEnabled && p.smokeGrenades < MAX_SMOKE_GRENADES) {
            p.smokeGrenades = Math.min(MAX_SMOKE_GRENADES, p.smokeGrenades + 1);
            collected = true;
            if (!p.isBot) {
              this.pushAnnouncement(`${p.name} picked up Smoke Grenade!`, accent, {
                kind: 'pickup',
                pickupKind: 'grenade',
                actorId: p.id,
              });
            }
          }
          return collected;
        }
        if (p.grenades < MAX_GRENADES) {
          p.grenades = Math.min(MAX_GRENADES, p.grenades + 1);
          collected = true;
        }
        if (smokeEnabled && p.smokeGrenades < MAX_SMOKE_GRENADES) {
          p.smokeGrenades = Math.min(MAX_SMOKE_GRENADES, p.smokeGrenades + 1);
          collected = true;
        }
        if (collected && !p.isBot) {
          this.pushAnnouncement(`${p.name} picked up Paint Grenade!`, accent, {
            kind: 'pickup',
            pickupKind: 'grenade',
            actorId: p.id,
          });
        }
        return collected;
      }
    }
  }

  private updatePickups(): void {
    const unavail = this.unavailablePickups;
    const now = this.serverTimeMs;
    for (let i = unavail.length - 1; i >= 0; i--) {
      const idx = unavail[i];
      const pk = this.pickups[idx];
      if (now >= pk.respawnAtMs) {
        pk.available = true;
        pk.respawnAtMs = 0;
        this.pickupMask[idx >>> 5] |= 1 << (idx & 31);
        const last = unavail.length - 1;
        if (i !== last) unavail[i] = unavail[last];
        unavail.pop();
        this.metaVersion++;
      }
    }

    const numPickups = this.pickups.length;
    if (numPickups === 0) return;

    const minX = this.pickupGridMinX;
    const minY = this.pickupGridMinY;
    const gridW = this.pickupGridW;
    const gridH = this.pickupGridH;
    const cellStart = this.pickupCellStart;
    const cellIndices = this.pickupCellIndices;
    const players = this.playerList;

    for (let pi = 0; pi < players.length; pi++) {
      const p = players[pi];
      if (!p.alive) continue;
      const px = p.pmove.origin[0];
      const py = p.pmove.origin[1];
      const pz = p.pmove.origin[2];

      const gx0 = Math.floor((px - PICKUP_TOUCH_RADIUS) / PICKUP_CELL_SIZE) - minX;
      const gx1 = Math.floor((px + PICKUP_TOUCH_RADIUS) / PICKUP_CELL_SIZE) - minX;
      const gy0 = Math.floor((py - PICKUP_TOUCH_RADIUS) / PICKUP_CELL_SIZE) - minY;
      const gy1 = Math.floor((py + PICKUP_TOUCH_RADIUS) / PICKUP_CELL_SIZE) - minY;

      const cMinX = gx0 < 0 ? 0 : gx0;
      const cMaxX = gx1 >= gridW ? gridW - 1 : gx1;
      const cMinY = gy0 < 0 ? 0 : gy0;
      const cMaxY = gy1 >= gridH ? gridH - 1 : gy1;
      if (cMinX > cMaxX || cMinY > cMaxY) continue;

      for (let gy = cMinY; gy <= cMaxY; gy++) {
        const rowOff = gy * gridW;
        for (let gx = cMinX; gx <= cMaxX; gx++) {
          const ci = rowOff + gx;
          const kEnd = cellStart[ci + 1];
          for (let k = cellStart[ci]; k < kEnd; k++) {
            const idx = cellIndices[k];
            const pk = this.pickups[idx];
            if (!pk.available) continue;
            const dx = px - pk.origin[0];
            const dy = py - pk.origin[1];
            if (dx * dx + dy * dy > PICKUP_TOUCH_RAD_SQ) continue;
            if (Math.abs(pz - pk.origin[2]) > PICKUP_TOUCH_Z) continue;

            if (this.tryCollectPickup(p, pk)) {
              pk.available = false;
              pk.respawnAtMs = now + pk.respawnMs;
              this.pickupMask[idx >>> 5] &= ~(1 << (idx & 31));
              this.unavailablePickups.push(idx);
              this.metaVersion++;
            }
          }
        }
      }
    }
  }

  private tryCollectDroppedItem(p: SimPlayer, item: SimDroppedItem): boolean {
    if (this.mode === 'instagib' && item.kind !== 'grenade' && item.kind !== 'smoke') {
      return false;
    }
    switch (item.kind) {
      case 'marker': {
        const target = normalizeMarkerId(item.subtype, 'autococker');
        const prof = MARKER_PROFILES[target];
        const wasOwned = p.ownedMarkers.has(target);
        p.ownedMarkers.add(target);
        if (target !== p.marker) {
          if (MARKER_RANK[target] <= MARKER_RANK[p.marker]) {
            return !wasOwned;
          }
          p.marker = target;
          p.lastInputMarker = target;
          if (prof.hopperCapacity > p.hopperMax) {
            p.hopperMax = prof.hopperCapacity;
          }
          p.ammo = p.hopperMax;
          return true;
        }
        if (p.ammo < p.hopperMax) {
          p.ammo = p.hopperMax;
          return true;
        }
        return false;
      }

      case 'barrel': {
        const target = normalizeBarrelId(item.subtype, 'none');
        if (BARREL_RANK[target] <= BARREL_RANK[p.barrel]) return false;
        p.barrel = target;
        return true;
      }

      case 'hopper': {
        const cap = normalizeHopperCapacity(item.subtype);
        if (cap <= p.hopperMax) return false;
        p.hopperMax = cap;
        p.ammo = Math.max(p.ammo, cap);
        return true;
      }

      case 'co2': {
        const size = normalizeCo2BottleSize(item.subtype);
        return this.collectCo2Bottle(p, size);
      }

      case 'grenade': {
        if (p.grenades >= MAX_GRENADES) return false;
        p.grenades = Math.min(MAX_GRENADES, p.grenades + 1);
        return true;
      }

      case 'smoke': {
        if (!getEffectiveSmokeGrenadesEnabled(this.settings) || p.smokeGrenades >= MAX_SMOKE_GRENADES) {
          return false;
        }
        p.smokeGrenades = Math.min(MAX_SMOKE_GRENADES, p.smokeGrenades + 1);
        return true;
      }

      case 'flag':
        return false;
    }
  }

  private stepDroppedItems(): void {
    const items = this.droppedItems;
    if (items.length === 0) return;
    const now = this.serverTimeMs;
    const players = this.playerList;
    const minVoidZ = this.map.bounds.mins[2] - 256;

    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      let backingFlag: SimFlag | undefined;
      if (it.kind === 'flag' && it.flagId) {
        for (let fi = 0; fi < this.flags.length; fi++) {
          if (this.flags[fi].id === it.flagId) {
            backingFlag = this.flags[fi];
            break;
          }
        }
        if (!backingFlag || backingFlag.state !== 'dropped') {
          const last = items.length - 1;
          if (i !== last) items[i] = items[last];
          items.pop();
          continue;
        }
      }

      const itemInvalidPos =
        it.origin[2] < minVoidZ ||
        (backingFlag !== undefined &&
          (this.isPointOutOfPlayableBounds(it.origin[0], it.origin[1], it.origin[2]) ||
            this.isPointInHurtZone(it.origin[0], it.origin[1], it.origin[2])));
      if (now >= it.expiresAtMs || itemInvalidPos) {
        const last = items.length - 1;
        if (i !== last) items[i] = items[last];
        items.pop();
        if (backingFlag) {
          this.returnFlagHome(backingFlag, 'Flag returned to base!');
        }
        continue;
      }

      if (!it.grounded) {
        it.velocity[2] -= DROPPED_ITEM_GRAVITY * SIM_DT;
        SCRATCH_NEXT_ORIGIN[0] = it.origin[0] + it.velocity[0] * SIM_DT;
        SCRATCH_NEXT_ORIGIN[1] = it.origin[1] + it.velocity[1] * SIM_DT;
        SCRATCH_NEXT_ORIGIN[2] = it.origin[2] + it.velocity[2] * SIM_DT;

        const tr = this.collider.traceBoxInto(
          DROPPED_ITEM_MINS,
          DROPPED_ITEM_MAXS,
          it.origin,
          SCRATCH_NEXT_ORIGIN,
          MASK_SHOT,
          SCRATCH_WORLD_TR,
        );

        if (tr.hit) {
          const nx = tr.planeNormal[0];
          const ny = tr.planeNormal[1];
          const nz = tr.planeNormal[2];
          it.origin[0] = tr.endpos[0] + nx * 0.25;
          it.origin[1] = tr.endpos[1] + ny * 0.25;
          it.origin[2] = tr.endpos[2] + nz * 0.25;

          let vx = it.velocity[0];
          let vy = it.velocity[1];
          let vz = it.velocity[2];
          const vn = vx * nx + vy * ny + vz * nz;
          if (vn < 0) {
            const k = (1 + DROPPED_ITEM_RESTITUTION) * vn;
            vx -= k * nx;
            vy -= k * ny;
            vz -= k * nz;
            if (nz > 0.7) {
              vx *= 0.72;
              vy *= 0.72;
              if (Math.abs(vz) < 42 && vx * vx + vy * vy < 400) {
                vx = 0;
                vy = 0;
                vz = 0;
                it.grounded = true;
              }
            }
            it.velocity[0] = vx;
            it.velocity[1] = vy;
            it.velocity[2] = vz;
          } else if (nz > 0.7 && vx * vx + vy * vy < 400 && Math.abs(vz) < 42) {
            it.velocity[0] = 0;
            it.velocity[1] = 0;
            it.velocity[2] = 0;
            it.grounded = true;
          }
        } else {
          it.origin[0] = SCRATCH_NEXT_ORIGIN[0];
          it.origin[1] = SCRATCH_NEXT_ORIGIN[1];
          it.origin[2] = SCRATCH_NEXT_ORIGIN[2];
        }

        if (backingFlag) {
          if (
            this.isPointOutOfPlayableBounds(it.origin[0], it.origin[1], it.origin[2]) ||
            this.isPointInHurtZone(it.origin[0], it.origin[1], it.origin[2])
          ) {
            const last = items.length - 1;
            if (i !== last) items[i] = items[last];
            items.pop();
            this.returnFlagHome(backingFlag, 'Flag returned to base!');
            continue;
          }
          backingFlag.origin[0] = it.origin[0];
          backingFlag.origin[1] = it.origin[1];
          backingFlag.origin[2] = it.origin[2];
        }
      }

      if (it.kind === 'flag') continue;

      // Live players touching grounded/settled dropped items pick them up (with 350ms self-drop grace)
      const ageMs = now - it.spawnedAtMs;
      for (let pi = 0; pi < players.length; pi++) {
        const p = players[pi];
        if (!p.alive) continue;
        if (p.id === it.dropperId && ageMs < DROPPED_ITEM_SELF_GRACE_MS) continue;
        if (!it.grounded && ageMs < 150) continue;
        const dx = p.pmove.origin[0] - it.origin[0];
        const dy = p.pmove.origin[1] - it.origin[1];
        if (dx * dx + dy * dy > DROPPED_ITEM_TOUCH_RAD_SQ) continue;
        if (Math.abs(p.pmove.origin[2] - it.origin[2]) > DROPPED_ITEM_TOUCH_Z) continue;

        if (this.tryCollectDroppedItem(p, it)) {
          const last = items.length - 1;
          if (i !== last) items[i] = items[last];
          items.pop();
          this.metaVersion++;
          break;
        }
      }
    }
  }

  private recordPlayerHistory(p: SimPlayer): void {
    const slot = p.histHead;
    p.histTime[slot] = this.serverTimeMs;
    p.histX[slot] = p.pmove.origin[0];
    p.histY[slot] = p.pmove.origin[1];
    p.histZ[slot] = p.pmove.origin[2];
    p.histFlags[slot] = (p.alive ? 1 : 0) | (p.pmove.ducked ? 2 : 0);
    p.histHead = slot + 1 === HIST_CAP ? 0 : slot + 1;
    if (p.histCount < HIST_CAP) p.histCount++;
  }

  private samplePlayerBoxAtTimeInto(p: SimPlayer, targetTimeMs: number): typeof SCRATCH_HIST_STATE {
    const count = p.histCount;
    if (count === 0 || targetTimeMs >= this.serverTimeMs - 4) {
      SCRATCH_HIST_ORIGIN[0] = p.pmove.origin[0];
      SCRATCH_HIST_ORIGIN[1] = p.pmove.origin[1];
      SCRATCH_HIST_ORIGIN[2] = p.pmove.origin[2];
      SCRATCH_HIST_STATE.ducked = p.pmove.ducked;
      SCRATCH_HIST_STATE.alive = p.alive;
      return SCRATCH_HIST_STATE;
    }

    const head = p.histHead;
    const hTime = p.histTime;
    const hX = p.histX;
    const hY = p.histY;
    const hZ = p.histZ;
    const hFlags = p.histFlags;
    const cutoff = this.serverTimeMs - LAG_HISTORY_MS;

    // Walk newest -> oldest
    let newerIdx = -1;
    for (let step = 1; step <= count; step++) {
      let idx = head - step;
      if (idx < 0) idx += HIST_CAP;
      const t = hTime[idx];
      if (t <= targetTimeMs || step === count || t <= cutoff) {
        let flagIdx = idx;
        if (newerIdx === -1 || t >= targetTimeMs) {
          SCRATCH_HIST_ORIGIN[0] = hX[idx];
          SCRATCH_HIST_ORIGIN[1] = hY[idx];
          SCRATCH_HIST_ORIGIN[2] = hZ[idx];
        } else {
          const nextT = hTime[newerIdx];
          const span = nextT - t;
          const alpha = span > 0 ? clamp((targetTimeMs - t) / span, 0, 1) : 0;
          SCRATCH_HIST_ORIGIN[0] = hX[idx] + (hX[newerIdx] - hX[idx]) * alpha;
          SCRATCH_HIST_ORIGIN[1] = hY[idx] + (hY[newerIdx] - hY[idx]) * alpha;
          SCRATCH_HIST_ORIGIN[2] = hZ[idx] + (hZ[newerIdx] - hZ[idx]) * alpha;
          // Pick alive/ducked flags from the nearest timestamp sample!
          flagIdx = alpha >= 0.5 ? newerIdx : idx;
        }
        const f = hFlags[flagIdx];
        SCRATCH_HIST_STATE.alive = (f & 1) !== 0;
        SCRATCH_HIST_STATE.ducked = (f & 2) !== 0;
        return SCRATCH_HIST_STATE;
      }
      newerIdx = idx;
    }

    SCRATCH_HIST_ORIGIN[0] = p.pmove.origin[0];
    SCRATCH_HIST_ORIGIN[1] = p.pmove.origin[1];
    SCRATCH_HIST_ORIGIN[2] = p.pmove.origin[2];
    SCRATCH_HIST_STATE.ducked = p.pmove.ducked;
    SCRATCH_HIST_STATE.alive = p.alive;
    return SCRATCH_HIST_STATE;
  }

  /**
   * Prevents the 6u paintball radius expansion in `segmentVsAabb` from ghost-hitting a player
   * through a thin wall, sharp bunker corner, intact breakable, or closed sliding door/plat.
   */
  private isPlayerHitOccluded(
    hx: number,
    hy: number,
    hz: number,
    boxOrigin: Vec3,
    maxs: Vec3,
  ): boolean {
    const cx = clamp(hx, boxOrigin[0] + PLAYER_MINS[0], boxOrigin[0] + maxs[0]);
    const cy = clamp(hy, boxOrigin[1] + PLAYER_MINS[1], boxOrigin[1] + maxs[1]);
    const cz = clamp(hz, boxOrigin[2] + PLAYER_MINS[2], boxOrigin[2] + maxs[2]);
    const dx = cx - hx;
    const dy = cy - hy;
    const dz = cz - hz;
    if (dx * dx + dy * dy + dz * dz <= 1e-6) {
      return false;
    }
    SCRATCH_COVER_A[0] = hx;
    SCRATCH_COVER_A[1] = hy;
    SCRATCH_COVER_A[2] = hz;
    SCRATCH_COVER_B[0] = cx;
    SCRATCH_COVER_B[1] = cy;
    SCRATCH_COVER_B[2] = cz;
    const tr = this.collider.traceRayInto(
      SCRATCH_COVER_A,
      SCRATCH_COVER_B,
      MASK_SHOT,
      SCRATCH_COVER_TR,
    );
    if (tr.hit || tr.startsolid) return true;
    if (
      this.dynamics.hasDynamicEntities &&
      raycastSolidBoxes(
        SCRATCH_COVER_A,
        SCRATCH_COVER_B,
        this.dynamics.getActiveSolidBoxes(),
        null,
        SCRATCH_SOLID_HIT,
      ) !== null
    ) {
      return true;
    }
    return false;
  }

  /**
   * Advances one ballistic paintball by `dt` seconds with swept BSP + dynamic solid + player collision.
   * Returns true if still in flight, false if it terminated on a player or solid surface.
   */
  private stepSingleProjectile(
    b: SimProjectile,
    dt: number,
    tickSplats: SplatEvent[],
    tickShatterEvents: BreakableShatterEvent[],
    allowRewind: boolean,
  ): boolean {
    if (this.isPlayInterrupted() || this.roundCountdownMs > 0) return false;
    stepPaintballInto(b.origin, b.velocity, b, dt, b.ageSec, SCRATCH_NEXT_ORIGIN, b.velocity);
    b.ageSec += dt;

    const worldTr = this.collider.traceRayInto(b.origin, SCRATCH_NEXT_ORIGIN, MASK_SHOT, SCRATCH_WORLD_TR);
    let bestFrac = worldTr.fraction;
    let hitPlayer: SimPlayer | null = null;
    let hitPlayerOriginX = 0;
    let hitPlayerOriginY = 0;
    let hitPlayerOriginZ = 0;
    let hitPlayerDucked = false;
    let hitBreakableId: string | null = null;
    let brkHitX = 0;
    let brkHitY = 0;
    let brkHitZ = 0;
    let brkNormX = 0;
    let brkNormY = 0;
    let brkNormZ = 1;
    let hitDynamicSolid = false;
    let dynHitX = 0;
    let dynHitY = 0;
    let dynHitZ = 0;
    let dynNormX = 0;
    let dynNormY = 0;
    let dynNormZ = 1;
    let hitPongOrb = false;

    // Check intact func_breakable glass/crates AND closed func_door / func_plat solid boxes BEFORE players
    if (this.dynamics.hasDynamicEntities) {
      const brkHit = this.dynamics.raycastIntactBreakable(b.origin, SCRATCH_NEXT_ORIGIN);
      if (brkHit && brkHit.fraction < bestFrac) {
        bestFrac = brkHit.fraction;
        hitBreakableId = brkHit.breakableId;
        brkHitX = brkHit.hitPos[0];
        brkHitY = brkHit.hitPos[1];
        brkHitZ = brkHit.hitPos[2];
        brkNormX = brkHit.normal[0];
        brkNormY = brkHit.normal[1];
        brkNormZ = brkHit.normal[2];
      }
      const solidHit = raycastSolidBoxes(
        b.origin,
        SCRATCH_NEXT_ORIGIN,
        this.dynamics.getActiveSolidBoxes(),
        hitBreakableId,
        SCRATCH_SOLID_HIT,
      );
      if (solidHit && solidHit.fraction < bestFrac) {
        bestFrac = solidHit.fraction;
        hitBreakableId = null;
        hitDynamicSolid = true;
        dynHitX = solidHit.hitPos[0];
        dynHitY = solidHit.hitPos[1];
        dynHitZ = solidHit.hitPos[2];
        dynNormX = solidHit.normal[0];
        dynNormY = solidHit.normal[1];
        dynNormZ = solidHit.normal[2];
      }
    }

    // In Classic DP2 Paintball Pong, test ray segment against the midfield orb sphere (radius + 6 = 38u)
    if (this.mode === 'pong') {
      const orbT = segmentVsSphere(b.origin, SCRATCH_NEXT_ORIGIN, this.pongOrigin, this.pongRadius + 6);
      if (orbT !== null && orbT < bestFrac) {
        bestFrac = orbT;
        hitPongOrb = true;
        hitBreakableId = null;
        hitDynamicSolid = false;
      }
    }

    let effectiveLagMs = 0;
    if (allowRewind && this.settings.lagCompMode === 'rewind' && !b.fromGrenade && b.ownerLagMs > 0) {
      const ageMs = Math.max(0, this.serverTimeMs - b.spawnTimeMs);
      if (ageMs < REWIND_DECAY_MS) {
        effectiveLagMs = b.ownerLagMs * (1 - ageMs / REWIND_DECAY_MS);
      }
    }

    const players = this.playerList;
    if (effectiveLagMs > 0.5) {
      const rewindTime = this.serverTimeMs - effectiveLagMs;
      for (let pi = 0; pi < players.length; pi++) {
        const target = players[pi];
        if (target.id === b.ownerId || !target.alive || target.team === b.team) continue;
        const hist = this.samplePlayerBoxAtTimeInto(target, rewindTime);
        if (!hist.alive) continue;
        const maxs = hist.ducked ? PLAYER_DUCK_MAXS : PLAYER_STAND_MAXS;
        const t = segmentVsAabb(b.origin, SCRATCH_NEXT_ORIGIN, hist.origin, PLAYER_MINS, maxs, 6);
        if (t !== null && t < bestFrac) {
          const hx = b.origin[0] + (SCRATCH_NEXT_ORIGIN[0] - b.origin[0]) * t;
          const hy = b.origin[1] + (SCRATCH_NEXT_ORIGIN[1] - b.origin[1]) * t;
          const hz = b.origin[2] + (SCRATCH_NEXT_ORIGIN[2] - b.origin[2]) * t;
          if (this.isPlayerHitOccluded(hx, hy, hz, hist.origin, maxs)) continue;
          bestFrac = t;
          hitPlayer = target;
          hitPlayerOriginX = hist.origin[0];
          hitPlayerOriginY = hist.origin[1];
          hitPlayerOriginZ = hist.origin[2];
          hitPlayerDucked = hist.ducked;
          hitBreakableId = null;
          hitDynamicSolid = false;
          hitPongOrb = false;
        }
      }
    } else {
      for (let pi = 0; pi < players.length; pi++) {
        const target = players[pi];
        if (target.id === b.ownerId || !target.alive || target.team === b.team) continue;
        const maxs = target.pmove.ducked ? PLAYER_DUCK_MAXS : PLAYER_STAND_MAXS;
        const t = segmentVsAabb(b.origin, SCRATCH_NEXT_ORIGIN, target.pmove.origin, PLAYER_MINS, maxs, 6);
        if (t !== null && t < bestFrac) {
          const hx = b.origin[0] + (SCRATCH_NEXT_ORIGIN[0] - b.origin[0]) * t;
          const hy = b.origin[1] + (SCRATCH_NEXT_ORIGIN[1] - b.origin[1]) * t;
          const hz = b.origin[2] + (SCRATCH_NEXT_ORIGIN[2] - b.origin[2]) * t;
          if (this.isPlayerHitOccluded(hx, hy, hz, target.pmove.origin, maxs)) continue;
          bestFrac = t;
          hitPlayer = target;
          hitPlayerOriginX = target.pmove.origin[0];
          hitPlayerOriginY = target.pmove.origin[1];
          hitPlayerOriginZ = target.pmove.origin[2];
          hitPlayerDucked = target.pmove.ducked;
          hitBreakableId = null;
          hitDynamicSolid = false;
          hitPongOrb = false;
        }
      }
    }

    if (hitPongOrb) {
      const hitPos: Vec3 = [
        b.origin[0] + (SCRATCH_NEXT_ORIGIN[0] - b.origin[0]) * bestFrac,
        b.origin[1] + (SCRATCH_NEXT_ORIGIN[1] - b.origin[1]) * bestFrac,
        b.origin[2] + (SCRATCH_NEXT_ORIGIN[2] - b.origin[2]) * bestFrac,
      ];
      const vLen = Math.hypot(b.velocity[0], b.velocity[1], b.velocity[2]) || 1;
      let nx = hitPos[0] - this.pongOrigin[0];
      let ny = hitPos[1] - this.pongOrigin[1];
      let nz = hitPos[2] - this.pongOrigin[2];
      const nLen = Math.hypot(nx, ny, nz);
      if (nLen > 1e-4) {
        nx /= nLen;
        ny /= nLen;
        nz /= nLen;
      } else {
        nx = -b.velocity[0] / vLen;
        ny = -b.velocity[1] / vLen;
        nz = -b.velocity[2] / vLen;
      }
      const splat: SplatEvent = {
        id: this.nextSplatId++,
        origin: hitPos,
        normal: [nx, ny, nz],
        color: b.color,
        radius: 14,
        shooterId: b.ownerId,
      };
      tickSplats.push(splat);
      this.recordSplat(splat);

      this.pongVelocity[0] += (b.velocity[0] / vLen) * 240;
      this.pongVelocity[1] += (b.velocity[1] / vLen) * 240;
      this.pongVelocity[2] += (b.velocity[2] / vLen) * 240 + 65;
      this.clampPongVelocity();
      this.pongLastTouchTeam = b.team;
      this.pongStuckMs = 0;
      return false;
    }

    if (hitPlayer) {
      const hitPos: Vec3 = [
        b.origin[0] + (SCRATCH_NEXT_ORIGIN[0] - b.origin[0]) * bestFrac,
        b.origin[1] + (SCRATCH_NEXT_ORIGIN[1] - b.origin[1]) * bestFrac,
        b.origin[2] + (SCRATCH_NEXT_ORIGIN[2] - b.origin[2]) * bestFrac,
      ];
      const vLen = Math.hypot(b.velocity[0], b.velocity[1], b.velocity[2]) || 1;
      const { hitZone, hitLocalOffset } = computePlayerHitZone(
        hitPos,
        [hitPlayerOriginX, hitPlayerOriginY, hitPlayerOriginZ],
        hitPlayer.yaw,
        hitPlayerDucked,
      );
      const splat: SplatEvent = {
        id: this.nextSplatId++,
        origin: hitPos,
        normal: [-b.velocity[0] / vLen, -b.velocity[1] / vLen, -b.velocity[2] / vLen],
        color: b.color,
        radius: 16,
        hitPlayerId: hitPlayer.id,
        shooterId: b.ownerId,
        marker: b.marker,
        fromGrenade: b.fromGrenade,
        hitZone,
        hitLocalOffset,
      };
      tickSplats.push(splat);
      this.recordSplat(splat);

      const shooter = this.players.get(b.ownerId) ?? null;
      const maskRange = hitZone === 'head' && b.launchX !== undefined && b.launchY !== undefined && b.launchZ !== undefined
        ? Math.hypot(hitPos[0] - b.launchX, hitPos[1] - b.launchY, hitPos[2] - b.launchZ)
        : 0;
      this.eliminatePlayer(hitPlayer, shooter, b.marker, b.fromGrenade ? 'grenade' : 'marker', b, maskRange);
      return false;
    }

    if (hitBreakableId) {
      const splat: SplatEvent = {
        id: this.nextSplatId++,
        origin: [brkHitX, brkHitY, brkHitZ],
        normal: [brkNormX, brkNormY, brkNormZ],
        color: b.color,
        radius: 12 + (b.id % 5) * 2.2,
        shooterId: b.ownerId,
      };
      tickSplats.push(splat);
      this.recordSplat(splat);

      const shatEv = this.dynamics.damageBreakable(
        hitBreakableId,
        1,
        this.nextEventId++,
        b.ownerId,
        b.color,
      );
      if (shatEv) {
        tickShatterEvents.push(shatEv);
        this.metaVersion++;
      }
      return false;
    }

    if (hitDynamicSolid) {
      const splatOrigin: Vec3 = [dynHitX, dynHitY, dynHitZ];
      const splatNormal: Vec3 = [dynNormX, dynNormY, dynNormZ];
      const splat: SplatEvent = {
        id: this.nextSplatId++,
        origin: splatOrigin,
        normal: splatNormal,
        color: b.color,
        radius: 12 + (b.id % 5) * 2.2,
        shooterId: b.ownerId,
        surface: this.surfaceIndex.lookup(splatOrigin, splatNormal),
      };
      tickSplats.push(splat);
      this.recordSplat(splat);
      return false;
    }

    if (worldTr.hit) {
      if ((worldTr.surfaceFlags & SURF_SKY) === 0) {
        const splatOrigin: Vec3 = [worldTr.endpos[0], worldTr.endpos[1], worldTr.endpos[2]];
        const splatNormal: Vec3 = [worldTr.planeNormal[0], worldTr.planeNormal[1], worldTr.planeNormal[2]];
        const splat: SplatEvent = {
          id: this.nextSplatId++,
          origin: splatOrigin,
          normal: splatNormal,
          color: b.color,
          radius: 12 + (b.id % 5) * 2.2,
          shooterId: b.ownerId,
          surface: this.surfaceIndex.lookup(splatOrigin, splatNormal),
        };
        tickSplats.push(splat);
        this.recordSplat(splat);

        // Near-miss suppression assist tagging within 96u of alive enemies
        for (let pi = 0; pi < players.length; pi++) {
          const enemy = players[pi];
          if (!enemy.alive || enemy.team === b.team || enemy.id === b.ownerId) continue;
          if (distSq3(enemy.pmove.origin, splatOrigin) <= ASSIST_NEAR_SPLAT_RAD_SQ) {
            enemy.recentTaggedBy.set(b.ownerId, this.serverTimeMs);
          }
        }
      }
      return false;
    }

    b.origin[0] = SCRATCH_NEXT_ORIGIN[0];
    b.origin[1] = SCRATCH_NEXT_ORIGIN[1];
    b.origin[2] = SCRATCH_NEXT_ORIGIN[2];
    return true;
  }

  resetRound(clearStats = false): void {
    if (clearStats) this.medals.resetMatch();
    else this.medals.events(this.serverTimeMs, true);
    this.roundStartMs = this.serverTimeMs;
    this.pendingTags.clear();
    this.projectiles.length = 0;
    this.grenades.length = 0;
    this.pendingGrenadeBursts.length = 0;
    this.smokeClouds.length = 0;
    this.droppedItems.length = 0;
    this.dynamics.reset();
    this.resetFlags();
    this.resetPickups();
    this.pongStuckMs = 0;
    if (this.mode === 'koth') {
      this.hillOwnerTeam = 0;
      this.hillCapturingTeam = 0;
      this.hillCaptureProgress = 0;
      this.hillContested = false;
      this.kothTickAccumMs = 0;
    } else if (this.mode === 'siege') {
      if (clearStats) {
        this.siegeAttackerTeam = 1;
        this.siegeDefenderTeam = 2;
      } else {
        const prevAtk = this.siegeAttackerTeam;
        this.siegeAttackerTeam = this.siegeDefenderTeam;
        this.siegeDefenderTeam = prevAtk;
      }
      this.siegeObjectiveOrigin = this.resolveTeamAnchor(this.siegeDefenderTeam);
      this.siegeTimeRemainingMs = SIEGE_ROUND_TIME_MS;
      this.siegeBreachProgress = 0;
    } else if (this.mode === 'pong') {
      this.resetPongOrb();
    }
    for (let i = 0; i < this.playerList.length; i++) {
      const p = this.playerList[i];
      if (clearStats) {
        p.kills = 0;
        p.deaths = 0;
        p.captures = 0;
        p.returns = 0;
        p.assists = 0;
        p.bestStreak = 0;
      }
      p.eliminatedThisRound = false;
      p.streak = 0;
      p.carryingFlagId = null;
      p.recentTaggedBy.clear();
      p.escortBy.clear();
      if (!p.manualSpectate && !p.isSpectator) {
        this.spawnPlayer(p);
      }
    }
    for (let i = 0; i < this.playerList.length; i++) {
      const p = this.playerList[i];
      if (p.manualSpectate || p.isSpectator) {
        if (p.spectateMode === 'auto') {
          p.spectateTargetId = this.pickAutoDirectorTarget(p);
        } else if (p.spectateMode === 'chase') {
          this.assignAutoSpectate(p);
        }
      }
    }
  }

  step(): {
    tickSplats: SplatEvent[];
    tickGrenadeEvents: GrenadeEvent[];
    tickShotEvents: ShotEvent[];
    tickShatterEvents: BreakableShatterEvent[];
  } {
    this.tick++;
    this.serverTimeMs = Math.round(this.tick * SIM_DT * 1000);
    const tickSplats: SplatEvent[] = [];
    const tickGrenadeEvents: GrenadeEvent[] = [];
    const tickShotEvents: ShotEvent[] = [];
    const tickShatterEvents: BreakableShatterEvent[] = [];

    // Round / Match intermission handling
    if (this.roundState === 'intermission') {
      // The last tag can catch the victim or the surviving runner mid-jump.
      // Settle both without running any more game interactions after the wipe.
      const solids = this.dynamics.getActiveSolidBoxes();
      for (const player of this.playerList) {
        if (!player.alive && player.eliminatedPose !== 'none') {
          this.settleSurrender(player, solids);
        } else if (this.publicCtfRounds && player.alive && !this.matchOver) {
          const state = player.pmove;
          if ((!state.onGround || state.velocity[0] || state.velocity[1] || state.velocity[2]) &&
              state.origin[2] >= this.map.bounds.mins[2] - 256) {
            stepPassivePose(this.collider, state, SIM_DT, PHYSICS_PRESETS[this.settings.physicsPreset], solids);
          }
        }
      }
      if (this.matchOver) {
        if (this.voteState) {
          this.voteState.remainingMs = Math.max(0, this.voteEndMs - this.serverTimeMs);
          this.voteState.humanCount = this.countHumans();
          if (this.serverTimeMs >= this.voteEndMs && !this.pendingMapRotation) {
            this.finalizeIntermissionVote();
          }
        }
        return { tickSplats, tickGrenadeEvents, tickShotEvents, tickShatterEvents };
      }
      if (this.serverTimeMs >= this.roundEndMs) {
        this.roundState = 'active';
        this.roundNumber++;
        this.resetRound();
        if (this.roundNumber > 1 && this.isEliminationStyleMode()) {
          this.startRoundCountdown(ROUND_COUNTDOWN_MS);
        } else {
          this.pushAnnouncement(`Round ${this.roundNumber} — GO!`, 'neutral', { kind: 'round' });
        }
      }
      return { tickSplats, tickGrenadeEvents, tickShotEvents, tickShatterEvents };
    }

    const wasInCountdown = this.roundCountdownMs > 0;
    if (wasInCountdown) {
      this.roundCountdownMs = Math.max(0, this.roundCountdownMs - SIM_DT * 1000);
    }
    const inCountdown = this.roundCountdownMs > 0;
    const breakoutThisTick = wasInCountdown && !inCountdown;
    if (breakoutThisTick) {
      this.roundStartMs = this.serverTimeMs;
      if (this.scrim?.isScrim && this.scrim.phase === 'halftime') {
        this.scrim.phase = 'live';
        this.halftimeResumeAtMs = 0;
      }
      this.pushAnnouncement(`Round ${this.roundNumber} — Break!`, 'neutral', { kind: 'round' });
    } else if (
      !inCountdown &&
      this.scrim?.isScrim &&
      this.scrim.phase === 'halftime' &&
      this.serverTimeMs >= this.halftimeResumeAtMs
    ) {
      this.scrim.phase = 'live';
      this.halftimeResumeAtMs = 0;
      this.metaVersion++;
    }

    if (!inCountdown && !this.isScrimWarmup() && !this.isPlayInterrupted()) {
      // Track match clock & time limit (only while round is live and not in scrim warmup/halftime)
      this.matchElapsedMs += SIM_DT * 1000;
      const timeLimitSec = getEffectiveTimeLimitSec(this.settings);
      if (timeLimitSec > 0 && this.matchElapsedMs >= timeLimitSec * 1000) {
        this.triggerMatchIntermission('Time limit reached!');
        return { tickSplats, tickGrenadeEvents, tickShotEvents, tickShatterEvents };
      }
    }

    // Tick active mid-match callvote timer
    if (this.voteState && this.voteState.kind === 'callvote') {
      this.voteState.remainingMs = Math.max(0, this.voteEndMs - this.serverTimeMs);
      this.voteState.humanCount = this.countHumans();
      if (this.serverTimeMs >= this.voteEndMs) {
        this.resolveCallvoteTimeout();
      }
    }

    const players = this.playerList;

    // Guarantee zero stray projectiles/grenades/bursts can survive or tag players during an active 3-2-1 freeze
    if (inCountdown || this.scrim?.phase === 'halftime') {
      if (this.projectiles.length > 0) this.projectiles.length = 0;
      if (this.grenades.length > 0) this.grenades.length = 0;
      if (this.pendingGrenadeBursts.length > 0) this.pendingGrenadeBursts.length = 0;
    }

    // During scrim halftime freeze, keep velocity & stale action latches cleanly neutralized until Break!
    if (this.scrim?.isScrim && this.scrim.phase === 'halftime') {
      for (let i = 0; i < players.length; i++) {
        const p = players[i];
        if (!p.isBot && this.serverTimeMs - p.lastHumanInputMs > 300) {
          p.pendingInput.forward = 0;
          p.pendingInput.right = 0;
          p.pendingInput.jump = false;
          p.firing = false;
          p.wantJumpLatch = false;
          p.wantFireLatch = false;
          p.wantThrowGrenade = false;
          p.latestThrowGrenade = false;
          p.pendingGrenadeCookMs = 0;
          p.grenadeHeld = false;
          p.wantThrowSmoke = false;
          p.latestThrowSmoke = false;
          p.smokeHeld = false;
        }
        if (p.alive) {
          p.pmove.velocity[0] = 0;
          p.pmove.velocity[1] = 0;
          if (p.pmove.onGround) p.pmove.velocity[2] = 0;
          p.pmove.jumpHeld = false;
          p.pmove.rampSliding = false;
          p.pmove.crouchSliding = false;
          p.pmove.waterJumpTime = 0;
        }
        p.firing = false;
        p.prevFireHeld = false;
        p.prevJumpHeld = false;
        p.wantJumpLatch = false;
        p.wantFireLatch = false;
        p.pendingGrenadeCookMs = 0;
        if (p.isBot) {
          p.wantThrowGrenade = false;
          p.latestThrowGrenade = false;
          p.grenadeHeld = false;
          p.wantThrowSmoke = false;
          p.latestThrowSmoke = false;
          p.smokeHeld = false;
        } else {
          p.grenadeHeld = p.latestThrowGrenade;
          p.wantThrowGrenade = false;
          p.smokeHeld = p.latestThrowSmoke;
          p.wantThrowSmoke = false;
        }
      }
      this.stepAutoDirectors();
      return { tickSplats, tickGrenadeEvents, tickShotEvents, tickShatterEvents };
    }

    const minVoidZ = this.map.bounds.mins[2] - 256;
    const pmoveCfg = PHYSICS_PRESETS[this.settings.physicsPreset];
    const ruleset = this.getRuleset();
    const recordHistory = this.settings.lagCompMode === 'rewind';
    const hasDynamics = this.dynamics.hasDynamicEntities;

    let activeSolids: readonly PlatColliderBox[] | undefined;
    if (hasDynamics) {
      for (let i = 0; i < players.length; i++) {
        const p = players[i];
        const ref = p.dynRef;
        ref.alive = p.alive;
        ref.origin = p.pmove.origin;
        ref.velocity = p.pmove.velocity;
        ref.ducked = p.pmove.ducked;
        ref.onGround = p.pmove.onGround;
      }
      this.dynamics.stepPlats(SIM_DT, this.dynPlayerRefs, this.serverTimeMs);
      this.dynamics.stepDoors(SIM_DT, this.dynPlayerRefs, this.serverTimeMs);
      for (let i = 0; i < players.length; i++) {
        const p = players[i];
        if (p.alive) {
          p.pmove.onGround = p.dynRef.onGround;
        }
      }
      activeSolids = this.dynamics.getActiveSolidBoxes();
    }

    // 1. Move all players (recording lag-comp history ONLY when opt-in 'rewind' mode is active!)
    for (let i = 0; i < players.length; i++) {
      if (this.isPlayInterrupted()) {
        break;
      }
      const p = players[i];
      if (!p.alive) {
        if (
          (this.isScrimWarmup() || this.isRespawnMode()) &&
          !p.manualSpectate &&
          !p.isSpectator &&
          p.respawnAtMs > 0 &&
          this.serverTimeMs >= p.respawnAtMs
        ) {
          this.spawnPlayer(p);
          continue;
        }
        if (p.eliminatedPose !== 'none') this.settleSurrender(p, activeSolids);
        const effectiveFire = p.firing || p.wantFireLatch;
        const effectiveJump = p.pendingInput.jump || p.wantJumpLatch;
        if (p.respawnAtMs === 0) {
          if (p.spectateMode === 'none' && !p.manualSpectate && !p.isSpectator && this.isEliminationStyleMode()) {
            this.assignAutoSpectate(p);
          }
          if (effectiveFire && !p.prevFireHeld) {
            this.cycleSpectate(p.id, 1);
          }
          if (effectiveJump && !p.prevJumpHeld) {
            this.setSpectateMode(p.id, p.spectateMode === 'chase' || p.spectateMode === 'auto' ? 'free' : 'chase');
          }
        }
        p.prevFireHeld = effectiveFire;
        p.prevJumpHeld = effectiveJump;
        p.wantFireLatch = false;
        p.wantJumpLatch = false;
        continue;
      }

      if (!p.isBot && this.serverTimeMs - p.lastHumanInputMs > 300) {
        p.pendingInput.forward = 0;
        p.pendingInput.right = 0;
        p.pendingInput.jump = false;
        p.firing = false;
        p.wantJumpLatch = false;
        p.wantFireLatch = false;
        p.wantThrowGrenade = false;
        p.latestThrowGrenade = false;
        p.pendingGrenadeCookMs = 0;
        p.grenadeHeld = false;
        p.wantThrowSmoke = false;
        p.latestThrowSmoke = false;
        p.smokeHeld = false;
      }

      const effectiveJump = p.pendingInput.jump || p.wantJumpLatch;
      const effectiveFire = p.firing || p.wantFireLatch;
      p.prevFireHeld = effectiveFire;
      p.prevJumpHeld = effectiveJump;

      if (ruleset.gunOverheat && p.gunHeat > 0) {
        p.gunHeat = Math.max(0, p.gunHeat - 40 * SIM_DT);
      }

      if (p.co2SwappingMs > 0) {
        this.stepPlayerCo2Swap(p);
      }

      if (inCountdown) {
        // Pre-round 3-2-1 breakout freeze: preserve look yaw/pitch, lock XY cleanly without drift/rubber-band,
        // and block firing, grenades, pre-cooking, and stale latches until exact-tick Break!
        const lockedX = p.pmove.origin[0];
        const lockedY = p.pmove.origin[1];
        const lockedZ = p.pmove.origin[2];
        p.pmove.velocity[0] = 0;
        p.pmove.velocity[1] = 0;
        SCRATCH_FROZEN_INPUT.yaw = p.yaw;
        SCRATCH_FROZEN_INPUT.pitch = p.pitch;
        stepPmove(this.collider, p.pmove, SCRATCH_FROZEN_INPUT, SIM_DT, pmoveCfg, activeSolids);
        if (p.pmove.origin[0] !== lockedX || p.pmove.origin[1] !== lockedY) {
          SCRATCH_PROBE_A[0] = lockedX;
          SCRATCH_PROBE_A[1] = lockedY;
          SCRATCH_PROBE_A[2] = p.pmove.origin[2];
          const maxs = p.pmove.ducked ? PLAYER_DUCK_MAXS : PLAYER_STAND_MAXS;
          const stayTr = this.collider.traceBoxInto(
            PLAYER_MINS,
            maxs,
            SCRATCH_PROBE_A,
            SCRATCH_PROBE_A,
            MASK_PLAYERSOLID,
            SCRATCH_WORLD_TR,
          );
          if (!stayTr.startsolid && !stayTr.allsolid) {
            p.pmove.origin[0] = lockedX;
            p.pmove.origin[1] = lockedY;
          } else {
            p.pmove.origin[0] = lockedX;
            p.pmove.origin[1] = lockedY;
            p.pmove.origin[2] = lockedZ;
          }
        }
        p.pmove.velocity[0] = 0;
        p.pmove.velocity[1] = 0;
        if (p.pmove.onGround) {
          p.pmove.velocity[2] = 0;
        }
        p.pmove.jumpHeld = false;
        p.pmove.rampSliding = false;
        p.pmove.crouchSliding = false;
        p.pmove.waterJumpTime = 0;
        p.firing = false;
        p.prevFireHeld = false;
        p.prevJumpHeld = false;
        p.wantJumpLatch = false;
        p.wantFireLatch = false;
        p.pendingGrenadeCookMs = 0;
        if (p.isBot) {
          p.wantThrowGrenade = false;
          p.latestThrowGrenade = false;
          p.grenadeHeld = false;
          p.wantThrowSmoke = false;
          p.latestThrowSmoke = false;
          p.smokeHeld = false;
        } else {
          p.grenadeHeld = p.latestThrowGrenade;
          p.wantThrowGrenade = false;
          p.smokeHeld = p.latestThrowSmoke;
          p.wantThrowSmoke = false;
        }
        continue;
      }

      const savedJump = p.pendingInput.jump;
      p.pendingInput.jump = effectiveJump;
      stepPmove(this.collider, p.pmove, p.pendingInput, SIM_DT, pmoveCfg, activeSolids);
      p.pendingInput.jump = savedJump;
      p.wantJumpLatch = false;

      if (hasDynamics) {
        const ref = p.dynRef;
        ref.alive = p.alive;
        ref.origin = p.pmove.origin;
        ref.velocity = p.pmove.velocity;
        ref.ducked = p.pmove.ducked;
        ref.onGround = p.pmove.onGround;
        const trig = this.dynamics.applyTriggers(ref, this.serverTimeMs);
        p.pmove.onGround = ref.onGround;
        if (trig.hurt) {
          this.eliminatePlayer(p, null, 'pgp', 'marker');
          continue;
        }
      }

      // Guard against void falls on exotic BSPs
      if (p.pmove.origin[2] < minVoidZ) {
        this.eliminatePlayer(p, null, 'pgp', 'marker');
        continue;
      }

      if (recordHistory) {
        this.recordPlayerHistory(p);
      }
      const savedFiring = p.firing;
      p.firing = effectiveFire;
      this.tryFireMarker(p, tickSplats, tickShotEvents, tickShatterEvents);
      p.firing = savedFiring;
      p.wantFireLatch = false;
      this.tryThrowGrenade(p);
      this.tryThrowSmoke(p);
    }

    if (this.isPlayInterrupted()) {
      return { tickSplats, tickGrenadeEvents, tickShotEvents, tickShatterEvents };
    }

    if (inCountdown) {
      this.stepAutoDirectors();
      return { tickSplats, tickGrenadeEvents, tickShotEvents, tickShatterEvents };
    }

    // 2. Step bouncing paint/smoke grenades, scheduled burst waves, and active smoke clouds
    if (this.grenades.length > 0) {
      this.stepGrenades(tickSplats, tickGrenadeEvents, tickShatterEvents);
    }
    if (this.pendingGrenadeBursts.length > 0) {
      this.stepPendingGrenadeBursts();
    }
    if (this.smokeClouds.length > 0) {
      this.stepSmokeClouds();
    }

    // 3. Step ballistic paintballs with swept world + breakables + authoritative real-time (or bounded rewind) hitreg
    const projs = this.projectiles;
    for (let i = projs.length - 1; i >= 0; i--) {
      if (this.isPlayInterrupted() || projs.length === 0) {
        break;
      }
      if (i >= projs.length) continue;
      const b = projs[i];
      if (!b) continue;
      const stillFlying =
        this.serverTimeMs < b.expiresAtMs &&
        this.stepSingleProjectile(b, SIM_DT, tickSplats, tickShatterEvents, true);
      if (this.isPlayInterrupted() || projs.length === 0) {
        break;
      }
      if (!stillFlying && i < projs.length) {
        const last = projs.length - 1;
        if (i !== last) projs[i] = projs[last];
        projs.pop();
      }
    }

    if (this.isPlayInterrupted()) {
      return { tickSplats, tickGrenadeEvents, tickShotEvents, tickShatterEvents };
    }

    // 4. Authentic DP2 map-placed pickups (O(1) spatial grid) & physical dropped gear
    this.updatePickups();
    if (this.droppedItems.length > 0) {
      this.stepDroppedItems();
    }

    // 5. CTF flag interactions & base captures / Elimination & Duel / Classic DP2 Modes (KOTH/Siege/Pong)
    if (!this.isPlayInterrupted()) {
      if (this.mode === 'ctf') {
        this.updateFlags();
        // Resolve after every shot and capture this tick. A disconnect or a
        // spectator change by itself must never award a round.
        if (this.publicCtfRounds && this.lastEliminationTick === this.tick &&
            !inCountdown && !this.isPlayInterrupted()) {
          this.checkEliminationRound();
        }
      } else if ((this.mode === 'elim' || this.mode === 'duel') && !this.isScrimWarmup()) {
        this.checkEliminationRound();
      } else if (this.mode === 'koth' && !this.isScrimWarmup()) {
        this.stepKoth();
      } else if (this.mode === 'siege' && !this.isScrimWarmup()) {
        this.stepSiege();
      } else if (this.mode === 'pong') {
        this.stepPongOrb(SIM_DT);
      }
    }

    this.stepAutoDirectors();

    return { tickSplats, tickGrenadeEvents, tickShotEvents, tickShatterEvents };
  }

  private recordSplat(splat: SplatEvent): void {
    this.recentSplats.push(splat);
    if (this.recentSplats.length > 64) this.recentSplats.shift();
  }

  private dropGearOnElimination(victim: SimPlayer): void {
    if (this.mode === 'instagib') return;
    const baseOrigin: Vec3 = [
      victim.pmove.origin[0],
      victim.pmove.origin[1],
      victim.pmove.origin[2] + 12,
    ];
    let dropIdx = 0;
    const spawnFanned = (kind: DroppedItemKind, subtype: string) => {
      const angle = victim.yaw + dropIdx * 1.57 + 0.35;
      const spd = 95 + (dropIdx % 3) * 20;
      const vel: Vec3 = [
        victim.pmove.velocity[0] * 0.25 + Math.cos(angle) * spd,
        victim.pmove.velocity[1] * 0.25 + Math.sin(angle) * spd,
        130 + (dropIdx % 2) * 25,
      ];
      this.spawnDroppedItem(kind, subtype, baseOrigin, vel, angle, victim.id);
      dropIdx++;
    };

    if (victim.marker !== 'pgp' && (MARKER_RANK[victim.marker] ?? 0) > 0) {
      spawnFanned('marker', victim.marker);
    }
    if (victim.barrel !== 'none') {
      spawnFanned('barrel', victim.barrel);
    }
    if (victim.hopperMax > 100) {
      spawnFanned('hopper', String(victim.hopperMax));
    }
    const spareCo2 = this.takeBestSpareCo2(victim);
    if (spareCo2) {
      spawnFanned('co2', spareCo2);
    } else if (!victim.noAir && victim.co2 > 0) {
      spawnFanned('co2', victim.co2Size);
    }
  }

  private settleSurrender(p: SimPlayer, solids?: readonly PlatColliderBox[]): void {
    // dynRef stays non-solid. No inputs, interactions, pickup or trigger passes.
    const state = p.pmove;
    const taggedAtMs = p.surrenderUntilMs - SURRENDER_MS;
    // Airborne players can finish their fall. Once down, don't leave an upright
    // target in the lane for the remainder of the airborne grace period.
    const settled = state.onGround && this.publicCtfRounds &&
      this.serverTimeMs - taggedAtMs >= PUBLIC_CTF_GROUNDED_TAG_MS;
    if (settled || p.isSpectator || p.manualSpectate || this.serverTimeMs >= p.surrenderUntilMs ||
        state.origin[2] < this.map.bounds.mins[2] - 256 ||
        !stepPassivePose(this.collider, state, SIM_DT, PHYSICS_PRESETS[this.settings.physicsPreset], solids)) {
      p.eliminatedPose = 'none';
      state.velocity[0] = state.velocity[1] = state.velocity[2] = 0;
      return;
    }
    p.eliminatedPose = state.ducked ? 'kneel' : 'hands_up';
  }

  private eliminatePlayer(
    victim: SimPlayer,
    killer: SimPlayer | null,
    marker: MarkerId,
    cause: 'marker' | 'grenade' = 'marker',
    shot?: SimProjectile,
    maskRange = 0,
  ): void {
    if (!victim.alive) return;
    this.lastEliminationTick = this.tick;
    victim.alive = false;
    victim.dynRef.alive = false;
    victim.eliminatedThisRound = true;
    victim.eliminatedPose = 'hands_up';
    victim.surrenderUntilMs = this.serverTimeMs + SURRENDER_MS;
    victim.deaths++;
    victim.streak = 0;
    victim.co2SwappingMs = 0;
    victim.pendingCo2SwapSize = null;
    this.clearPlayerInputs(victim);
    const inWarmup = this.isScrimWarmup();
    if (inWarmup) {
      victim.respawnAtMs = this.serverTimeMs + 1000;
    } else if (this.mode === 'ctf') {
      victim.respawnAtMs = this.serverTimeMs +
        (this.publicCtfRounds ? this.publicTagMs : this.getRuleset().ctfRespawnMs);
    } else if (this.mode === 'instagib') {
      victim.respawnAtMs = this.serverTimeMs + INSTAGIB_RESPAWN_MS;
    } else if (this.mode === 'koth') {
      victim.respawnAtMs = this.serverTimeMs + KOTH_RESPAWN_MS;
    } else if (this.mode === 'tdm') {
      victim.respawnAtMs = this.serverTimeMs + TDM_RESPAWN_MS;
    } else if (this.mode === 'pong') {
      victim.respawnAtMs = this.serverTimeMs + PONG_RESPAWN_MS;
    } else if (this.mode === 'siege') {
      victim.respawnAtMs =
        this.serverTimeMs +
        (victim.team === this.siegeDefenderTeam
          ? SIEGE_DEFENDER_RESPAWN_MS
          : SIEGE_ATTACKER_RESPAWN_MS);
    } else {
      victim.respawnAtMs = 0;
    }
    // Observe the carrier before dropCarriedFlag clears it. Keep posthumous
    // paint separate from the shooter's next life.
    const eligible = !inWarmup && !this.isPlayInterrupted() && !this.isCountdownFrozen();
    if (eligible) this.medals.defeat(victim, killer, this.serverTimeMs);
    if (killer && eligible) {
      const defending = !!victim.carryingFlagId && this.flags.some(
        f => f.id === victim.carryingFlagId && (f.team === 0 || f.team === killer.team) && f.carrierId === victim.id,
      );
      const alone = killer.alive && !this.playerList.some(p =>
        p !== killer && p.team === killer.team && p.alive && !p.manualSpectate && !p.isSpectator);
      this.medals.tag(killer, victim, this.serverTimeMs, cause === 'grenade' ? cause : marker, shot, maskRange, defending, alone);
    }
    this.dropCarriedFlag(victim, true);
    this.dropGearOnElimination(victim);
    this.retargetSpectatorsOf(victim.id);
    if (victim.respawnAtMs === 0) {
      this.assignAutoSpectate(victim);
    }

    if (killer && killer.id !== victim.id) {
      killer.kills++;
      killer.streak++;
      if (killer.streak > killer.bestStreak) {
        killer.bestStreak = killer.streak;
      }
      killer.gunHeat = 0; // Authentic DP2 v1.831 kill heat reset

      // Credit recent damage/tag assists within 3000ms (same-team allies other than killer)
      for (const [taggerId, ts] of victim.recentTaggedBy.entries()) {
        if (taggerId === killer.id || taggerId === victim.id) continue;
        if (this.serverTimeMs - ts > ASSIST_TAG_WINDOW_MS) continue;
        const helper = this.players.get(taggerId);
        if (helper && helper.team === killer.team) {
          helper.assists++;
        }
      }

      // If killer eliminated an enemy near a friendly flag carrier, record an escort assist timestamp
      for (let fi = 0; fi < this.flags.length; fi++) {
        const fl = this.flags[fi];
        if (fl.state === 'carried' && fl.carrierId && fl.carrierId !== killer.id) {
          const carrier = this.players.get(fl.carrierId);
          if (
            carrier &&
            carrier.alive &&
            carrier.team === killer.team &&
            distSq3(carrier.pmove.origin, victim.pmove.origin) <= ASSIST_ESCORT_RAD_SQ
          ) {
            carrier.escortBy.set(killer.id, this.serverTimeMs);
          }
        }
      }

      if (
        !inWarmup &&
        (this.mode === 'instagib' || this.mode === 'tdm') &&
        killer.team !== victim.team
      ) {
        this.scores[killer.team] = getTeamScore(this.scores, killer.team) + 1;
      }
      this.recentKills.push({
        id: this.nextEventId++,
        killerId: killer.id,
        victimId: victim.id,
        killerName: killer.name,
        killerTeam: killer.team,
        victimName: victim.name,
        victimTeam: victim.team,
        marker,
        cause,
        timestampMs: this.serverTimeMs,
      });
      if (this.recentKills.length > 8) this.recentKills.shift();
      if (
        !inWarmup &&
        (this.mode === 'instagib' || this.mode === 'tdm') &&
        !this.matchOver &&
        killer.team !== victim.team
      ) {
        this.handleTeamScoreAdvance(killer.team);
      }
    }
    victim.recentTaggedBy.clear();
    this.metaVersion++;
  }

  private formatScoreSummary(): string {
    if (this.activeTeamCount === 4) {
      return `${getTeamScore(this.scores, 1)}-${getTeamScore(this.scores, 2)}-${getTeamScore(this.scores, 3)}-${getTeamScore(this.scores, 4)}`;
    }
    return `${getTeamScore(this.scores, 1)} - ${getTeamScore(this.scores, 2)}`;
  }

  private updateFlags(): void {
    const players = this.playerList;
    for (let fi = 0; fi < this.flags.length; fi++) {
      const fl = this.flags[fi];
      if (fl.state === 'carried') {
        const carrier = fl.carrierId ? this.players.get(fl.carrierId) : undefined;
        const carrierValid =
          carrier !== undefined &&
          carrier.alive &&
          !carrier.isSpectator &&
          !carrier.manualSpectate &&
          (fl.team === 0 || carrier.team !== fl.team) &&
          carrier.carryingFlagId === fl.id;
        if (!carrierValid) {
          if (carrier && carrier.carryingFlagId === fl.id) {
            carrier.carryingFlagId = null;
            carrier.escortBy.clear();
          }
          fl.carrierId = null;
          const dropX = carrier ? carrier.pmove.origin[0] : fl.origin[0];
          const dropY = carrier ? carrier.pmove.origin[1] : fl.origin[1];
          const dropZ = carrier ? carrier.pmove.origin[2] : fl.origin[2];
          if (!this.resolveSafeDroppedFlagPosition(dropX, dropY, dropZ, true, SCRATCH_FLAG_POS)) {
            this.returnFlagHome(fl, 'Flag returned to base!');
          } else {
            fl.state = 'dropped';
            fl.droppedAtMs = this.serverTimeMs;
            fl.dropperId = null;
            fl.dropperGraceUntilMs = 0;
            fl.origin[0] = SCRATCH_FLAG_POS[0];
            fl.origin[1] = SCRATCH_FLAG_POS[1];
            fl.origin[2] = SCRATCH_FLAG_POS[2];
            this.removeDroppedFlagItems(fl.id);
          }
          continue;
        }
        fl.origin[0] = carrier.pmove.origin[0];
        fl.origin[1] = carrier.pmove.origin[1];
        fl.origin[2] = carrier.pmove.origin[2] + 34;

        // Track live same-team flag escorts within 340u (4000ms assist window on capture)
        for (let pi = 0; pi < players.length; pi++) {
          const ally = players[pi];
          if (!ally.alive || ally.id === carrier.id || ally.team !== carrier.team) continue;
          if (distSq3(ally.pmove.origin, carrier.pmove.origin) <= ASSIST_ESCORT_RAD_SQ) {
            carrier.escortBy.set(ally.id, this.serverTimeMs);
          }
        }

        // Check capture inside carrier's team base zone
        const homeBase = this.baseByTeam[carrier.team];
        if (homeBase && pointInBox(carrier.pmove.origin, homeBase.mins, homeBase.maxs, 48)) {
          if (this.isScrimWarmup()) {
            this.returnFlagHome(fl);
            continue;
          }
          const points = this.publicCtfRounds ? PUBLIC_CTF.capturePoints : 1;
          this.scores[carrier.team] = getTeamScore(this.scores, carrier.team) + points;
          carrier.captures++;
          for (const [escortId, ts] of carrier.escortBy.entries()) {
            if (escortId === carrier.id) continue;
            if (this.serverTimeMs - ts <= ASSIST_ESCORT_WINDOW_MS) {
              const ally = this.players.get(escortId);
              if (ally && ally.team === carrier.team) {
                ally.assists++;
              }
            }
          }
          this.returnFlagHome(fl);
          const teamColor = this.getTeamColorFor(carrier.team);
          this.pushAnnouncement(
            this.publicCtfRounds
              ? `${carrier.name} captured the flag for ${teamColor.toUpperCase()} +${points}!`
              : `${carrier.name} captured the flag for ${teamColor.toUpperCase()}! (${this.formatScoreSummary()})`,
            teamColor,
            { kind: 'flag', flagAction: 'capture', actorId: carrier.id },
          );
          this.medals.capture(carrier, this.serverTimeMs);
          if (this.handleTeamScoreAdvance(carrier.team)) return;
        }
        continue;
      }

      // Non-carried flags must never retain a stale carrierId
      fl.carrierId = null;

      // Return dropped flags that ended up out of playable bounds or inside trigger_hurt, or timed out (18s)
      if (fl.state === 'dropped') {
        const invalidDroppedPos =
          this.isPointOutOfPlayableBounds(fl.origin[0], fl.origin[1], fl.origin[2]) ||
          this.isPointInHurtZone(fl.origin[0], fl.origin[1], fl.origin[2]);
        if (invalidDroppedPos || this.serverTimeMs - fl.droppedAtMs > 18000) {
          this.returnFlagHome(fl, 'Flag returned to base!');
        }
      }

      // Check pickup / friendly return
      for (let pi = 0; pi < players.length; pi++) {
        const p = players[pi];
        if (!p.alive || p.isSpectator || p.manualSpectate) continue;
        if (fl.dropperId === p.id && this.serverTimeMs < fl.dropperGraceUntilMs) continue;
        if (distSq3(p.pmove.origin, fl.origin) > 64 * 64) continue;

        if (fl.team === p.team) {
          // Touch own dropped flag -> instant return & increment returns stat!
          if (fl.state === 'dropped') {
            p.returns++;
            if (!this.isScrimWarmup()) this.medals.recover(p, fl.id, fl.droppedAtMs, this.serverTimeMs);
            const teamColor = this.getTeamColorFor(p.team);
            this.returnFlagHome(
              fl,
              `${p.name} returned the ${teamColor.toUpperCase()} flag!`,
              teamColor,
              p.id,
            );
          }
        } else if (!p.carryingFlagId) {
          // Grab any enemy (fl.team !== p.team) or neutral (0) flag!
          if (fl.team === 0 && fl.state === 'dropped' && !this.isScrimWarmup()) {
            this.medals.recover(p, fl.id, fl.droppedAtMs, this.serverTimeMs);
          }
          fl.state = 'carried';
          fl.carrierId = p.id;
          fl.dropperId = null;
          fl.dropperGraceUntilMs = 0;
          this.removeDroppedFlagItems(fl.id);
          p.carryingFlagId = fl.id;
          this.medals.grab(p);
          p.escortBy.clear();
          this.pushAnnouncement(`${p.name} grabbed the flag!`, this.getTeamColorFor(p.team), {
            kind: 'flag',
            flagAction: 'grab',
            actorId: p.id,
          });
          break;
        }
      }
    }

    // Final invariant sweep: guarantee ZERO stale carryingFlagId on any player (2-team & 4-team)
    for (let pi = 0; pi < players.length; pi++) {
      const p = players[pi];
      if (!p.carryingFlagId) continue;
      let matched = false;
      for (let fi = 0; fi < this.flags.length; fi++) {
        const fl = this.flags[fi];
        if (fl.id === p.carryingFlagId && fl.state === 'carried' && fl.carrierId === p.id) {
          matched = true;
          break;
        }
      }
      if (!matched) {
        p.carryingFlagId = null;
        p.escortBy.clear();
      }
    }
  }

  private countHeldEnemyFlags(team: TeamId): number {
    let count = 0;
    for (const flag of this.flags) {
      if (flag.team === 0 || flag.team === team || flag.state !== 'carried' || !flag.carrierId) continue;
      const carrier = this.players.get(flag.carrierId);
      if (carrier?.alive && carrier.team === team && carrier.carryingFlagId === flag.id) count++;
    }
    return count;
  }

  private checkEliminationRound(): void {
    const alive: [number, number, number, number, number] = [0, 0, 0, 0, 0];
    const total: [number, number, number, number, number] = [0, 0, 0, 0, 0];
    for (let i = 0; i < this.playerList.length; i++) {
      const p = this.playerList[i];
      if (p.manualSpectate || p.isSpectator) continue;
      total[p.team]++;
      if (p.alive) alive[p.team]++;
    }

    let populatedTeams = 0;
    let survivingTeams = 0;
    let soleSurvivor: TeamId | null = null;
    for (let t = 1 as TeamId; t <= this.activeTeamCount; t = (t + 1) as TeamId) {
      if (total[t] > 0) populatedTeams++;
      if (alive[t] > 0) {
        survivingTeams++;
        soleSurvivor = t;
      }
    }
    if (populatedTeams < 2) return;
    if (survivingTeams <= 1) {
      if (survivingTeams === 1 && soleSurvivor !== null) {
        const held = this.publicCtfRounds ? this.countHeldEnemyFlags(soleSurvivor) : 0;
        const points = this.publicCtfRounds ? PUBLIC_CTF.wipePoints + held * PUBLIC_CTF.heldFlagPoints : 1;
        this.scores[soleSurvivor] = getTeamScore(this.scores, soleSurvivor) + points;
        const winColor = this.getTeamColorFor(soleSurvivor);
        const bonus = held ? ` · ${held} flag${held === 1 ? '' : 's'} held` : '';
        this.pushAnnouncement(
          this.publicCtfRounds
            ? `${winColor.toUpperCase()} wins Round ${this.roundNumber} +${points} · Team wipe${bonus}`
            : `${winColor.toUpperCase()} wins Round ${this.roundNumber}!`,
          winColor,
          { kind: 'round' },
        );
        if (this.mode !== 'duel' && alive[soleSurvivor] === 1 && total[soleSurvivor] > 1) {
          const survivor = this.playerList.find(p => p.team === soleSurvivor && p.alive && !p.manualSpectate && !p.isSpectator);
          if (survivor) this.medals.lastStand(survivor, this.serverTimeMs);
        }
        if (this.handleTeamScoreAdvance(soleSurvivor)) return;
      } else {
        this.pushAnnouncement('ROUND DRAW — DOUBLE ELIMINATION!', 'neutral', { kind: 'round' });
        if (this.checkMatchEnd()) return;
      }
      this.roundState = 'intermission';
      this.roundEndMs =
        this.serverTimeMs +
        (this.mode === 'duel' ? DUEL_INTERMISSION_MS : this.getRuleset().elimIntermissionMs);
      if (this.publicCtfRounds) {
        for (const p of this.playerList) if (!p.alive) p.respawnAtMs = 0;
      }
      this.projectiles.length = 0;
      this.grenades.length = 0;
      this.pendingGrenadeBursts.length = 0;
    }
  }

  private stepKoth(): void {
    const players = this.playerList;
    const hx = this.hillOrigin[0];
    const hy = this.hillOrigin[1];
    const hz = this.hillOrigin[2];
    const radSq = this.hillRadius * this.hillRadius;

    let teamMask = 0;
    let teamsInside = 0;
    let soleTeam: TeamId | 0 = 0;

    for (let i = 0; i < players.length; i++) {
      const p = players[i];
      if (!p.alive || p.isSpectator || p.manualSpectate) continue;
      const dx = p.pmove.origin[0] - hx;
      const dy = p.pmove.origin[1] - hy;
      const dz = p.pmove.origin[2] - hz;
      if (dx * dx + dy * dy <= radSq && Math.abs(dz) <= 128) {
        const bit = 1 << p.team;
        if ((teamMask & bit) === 0) {
          teamMask |= bit;
          teamsInside++;
          soleTeam = p.team;
        }
      }
    }

    if (teamsInside >= 2) {
      this.hillContested = true;
      return;
    }

    this.hillContested = false;

    if (teamsInside === 1 && soleTeam !== 0) {
      if (this.hillOwnerTeam !== soleTeam) {
        if (this.hillCapturingTeam !== soleTeam) {
          this.hillCaptureProgress = 0;
          this.hillCapturingTeam = soleTeam;
        }
        this.hillCaptureProgress = Math.min(1, this.hillCaptureProgress + SIM_DT / KOTH_CAPTURE_SEC);
        if (this.hillCaptureProgress >= 1 - 1e-6) {
          this.hillCaptureProgress = 1;
          this.hillOwnerTeam = soleTeam;
          this.hillCapturingTeam = 0;
          this.kothTickAccumMs = 0;
          const color = this.getTeamColorFor(soleTeam);
          this.pushAnnouncement(`${color.toUpperCase()} captured the Hill!`, color, {
            kind: 'mode',
          });
        }
      } else {
        this.hillCapturingTeam = 0;
        this.hillCaptureProgress = 1;
      }
    } else {
      // 0 teams inside: gently decay partial capture progress if not yet owned / challenged
      if (this.hillCapturingTeam !== 0 && this.hillCaptureProgress > 0) {
        this.hillCaptureProgress = Math.max(0, this.hillCaptureProgress - SIM_DT * 0.4);
        if (this.hillCaptureProgress <= 0) {
          this.hillCaptureProgress = 0;
          this.hillCapturingTeam = 0;
        }
      } else if (this.hillOwnerTeam === 0 && this.hillCaptureProgress > 0) {
        this.hillCaptureProgress = Math.max(0, this.hillCaptureProgress - SIM_DT * 0.4);
      }
    }

    if (this.hillOwnerTeam !== 0 && !this.hillContested) {
      this.kothTickAccumMs += SIM_DT * 1000;
      while (this.kothTickAccumMs >= KOTH_TICK_MS) {
        this.kothTickAccumMs -= KOTH_TICK_MS;
        const owner = this.hillOwnerTeam;
        this.scores[owner] = getTeamScore(this.scores, owner) + 1;
        this.metaVersion++;
        if (this.handleTeamScoreAdvance(owner)) return;
      }
    }
  }

  private awardSiegeRound(winnerTeam: TeamId, message: string): void {
    this.scores[winnerTeam] = getTeamScore(this.scores, winnerTeam) + 1;
    const winColor = this.getTeamColorFor(winnerTeam);
    this.pushAnnouncement(
      `${winColor.toUpperCase()}: ${message} (${this.formatScoreSummary()})`,
      winColor,
      { kind: 'mode' },
    );
    if (this.handleTeamScoreAdvance(winnerTeam)) return;
    this.roundState = 'intermission';
    this.roundEndMs = this.serverTimeMs + SIEGE_INTERMISSION_MS;
    this.projectiles.length = 0;
    this.grenades.length = 0;
    this.pendingGrenadeBursts.length = 0;
  }

  private stepSiege(): void {
    this.siegeTimeRemainingMs = Math.max(0, this.siegeTimeRemainingMs - SIM_DT * 1000);

    const players = this.playerList;
    const ox = this.siegeObjectiveOrigin[0];
    const oy = this.siegeObjectiveOrigin[1];
    const oz = this.siegeObjectiveOrigin[2];
    const radSq = this.siegeObjectiveRadius * this.siegeObjectiveRadius;
    const atkTeam = this.siegeAttackerTeam;
    const defTeam = this.siegeDefenderTeam;

    let totalDefenders = 0;
    let aliveDefenders = 0;
    let attackersInObj = 0;
    let defendersInObj = 0;

    for (let i = 0; i < players.length; i++) {
      const p = players[i];
      if (p.isSpectator || p.manualSpectate) continue;
      if (p.team === defTeam) {
        totalDefenders++;
        if (p.alive) aliveDefenders++;
      }
      if (!p.alive) continue;
      const dx = p.pmove.origin[0] - ox;
      const dy = p.pmove.origin[1] - oy;
      const dz = p.pmove.origin[2] - oz;
      if (dx * dx + dy * dy <= radSq && Math.abs(dz) <= 128) {
        if (p.team === atkTeam) attackersInObj++;
        else if (p.team === defTeam) defendersInObj++;
      }
    }

    if (totalDefenders > 0 && aliveDefenders === 0) {
      this.awardSiegeRound(atkTeam, 'Defenders eliminated — Attackers win the round!');
      return;
    }

    if (attackersInObj > 0 && defendersInObj === 0) {
      this.siegeBreachProgress = Math.min(1, this.siegeBreachProgress + SIM_DT / SIEGE_BREACH_SEC);
      if (this.siegeBreachProgress >= 1 - 1e-6) {
        this.siegeBreachProgress = 1;
        this.awardSiegeRound(atkTeam, 'Objective breached — Attackers win the round!');
        return;
      }
    } else if (attackersInObj === 0 && this.siegeBreachProgress > 0) {
      this.siegeBreachProgress = Math.max(0, this.siegeBreachProgress - SIM_DT * 0.5);
    }

    if (this.siegeTimeRemainingMs <= 0) {
      this.awardSiegeRound(defTeam, 'Time expired — Defenders hold the objective!');
    }
  }

  private stepPongOrb(dt: number): void {
    // 0. Immediate out-of-bounds / non-finite / allsolid recovery back to midfield
    if (
      this.isPointOutOfPlayableBounds(this.pongOrigin[0], this.pongOrigin[1], this.pongOrigin[2]) ||
      !Number.isFinite(this.pongVelocity[0]) ||
      !Number.isFinite(this.pongVelocity[1]) ||
      !Number.isFinite(this.pongVelocity[2])
    ) {
      this.resetPongOrb();
      return;
    }
    const startSolidCheck = this.collider.traceBoxInto(
      PONG_ORB_MINS,
      PONG_ORB_MAXS,
      this.pongOrigin,
      this.pongOrigin,
      MASK_SHOT,
      SCRATCH_WORLD_TR,
    );
    if (startSolidCheck.allsolid) {
      this.resetPongOrb();
      return;
    }

    const players = this.playerList;
    const contactDist = this.pongRadius + 24;
    const contactDistSq = contactDist * contactDist;

    // 1. Player contact nudge
    for (let i = 0; i < players.length; i++) {
      const p = players[i];
      if (!p.alive || p.isSpectator || p.manualSpectate) continue;
      const pCenterZ = p.pmove.origin[2] + (p.pmove.ducked ? -10 : 4);
      const dx = this.pongOrigin[0] - p.pmove.origin[0];
      const dy = this.pongOrigin[1] - p.pmove.origin[1];
      const dz = this.pongOrigin[2] - pCenterZ;
      if (dx * dx + dy * dy + dz * dz <= contactDistSq) {
        const hLen = Math.hypot(dx, dy);
        let ux: number;
        let uy: number;
        if (hLen > 1e-3) {
          ux = dx / hLen;
          uy = dy / hLen;
        } else {
          ux = Math.cos(p.yaw);
          uy = Math.sin(p.yaw);
        }
        this.pongVelocity[0] += ux * 160;
        this.pongVelocity[1] += uy * 160;
        this.pongVelocity[2] += 45;
        this.pongLastTouchTeam = p.team;
        this.pongStuckMs = 0;
      }
    }

    // 2. Gravity + horizontal damping
    this.pongVelocity[2] -= PONG_ORB_GRAVITY * dt;
    const damp = Math.pow(0.985, dt * 64);
    this.pongVelocity[0] *= damp;
    this.pongVelocity[1] *= damp;
    this.clampPongVelocity();

    // 3. Up to 3 slide/bounce trace iterations against BSP world
    let remainingDt = dt;
    let hadWallContact = false;
    let contactWallNX = 0;
    let contactWallNY = 0;
    for (let iter = 0; iter < 3 && remainingDt > 1e-5; iter++) {
      SCRATCH_NEXT_ORIGIN[0] = this.pongOrigin[0] + this.pongVelocity[0] * remainingDt;
      SCRATCH_NEXT_ORIGIN[1] = this.pongOrigin[1] + this.pongVelocity[1] * remainingDt;
      SCRATCH_NEXT_ORIGIN[2] = this.pongOrigin[2] + this.pongVelocity[2] * remainingDt;

      const tr = this.collider.traceBoxInto(
        PONG_ORB_MINS,
        PONG_ORB_MAXS,
        this.pongOrigin,
        SCRATCH_NEXT_ORIGIN,
        MASK_SHOT,
        SCRATCH_WORLD_TR,
      );

      if (tr.allsolid) {
        this.resetPongOrb();
        return;
      }

      if (!tr.hit) {
        this.pongOrigin[0] = SCRATCH_NEXT_ORIGIN[0];
        this.pongOrigin[1] = SCRATCH_NEXT_ORIGIN[1];
        this.pongOrigin[2] = SCRATCH_NEXT_ORIGIN[2];
        break;
      }

      const nx = tr.planeNormal[0];
      const ny = tr.planeNormal[1];
      const nz = tr.planeNormal[2];
      if (Math.abs(nz) < 0.7) {
        hadWallContact = true;
        contactWallNX += nx;
        contactWallNY += ny;
      }
      this.pongOrigin[0] = tr.endpos[0] + nx * 0.25;
      this.pongOrigin[1] = tr.endpos[1] + ny * 0.25;
      this.pongOrigin[2] = tr.endpos[2] + nz * 0.25;

      const vn =
        this.pongVelocity[0] * nx +
        this.pongVelocity[1] * ny +
        this.pongVelocity[2] * nz;
      if (vn < 0) {
        const bounce = (1 + PONG_ORB_RESTITUTION) * vn;
        this.pongVelocity[0] -= bounce * nx;
        this.pongVelocity[1] -= bounce * ny;
        this.pongVelocity[2] -= bounce * nz;
        if (nz > 0.7 && Math.abs(this.pongVelocity[2]) < 24) {
          this.pongVelocity[2] = 0;
        }
      }

      remainingDt *= Math.max(0, 1 - tr.fraction);
      if (tr.fraction <= 1e-4) break;
    }
    this.clampPongVelocity();

    // Guard against void falls or escaping map bounds
    if (this.isPointOutOfPlayableBounds(this.pongOrigin[0], this.pongOrigin[1], this.pongOrigin[2])) {
      this.resetPongOrb();
      return;
    }

    // 4. Goal check
    const goalRadSq = this.pongGoalRadius * this.pongGoalRadius;
    const dx2 = this.pongOrigin[0] - this.pongGoalTeam2[0];
    const dy2 = this.pongOrigin[1] - this.pongGoalTeam2[1];
    const dz2 = this.pongOrigin[2] - this.pongGoalTeam2[2];
    let scoringTeam: TeamId | null = null;
    if (dx2 * dx2 + dy2 * dy2 <= goalRadSq && Math.abs(dz2) <= 128) {
      scoringTeam = 1;
    } else {
      const dx1 = this.pongOrigin[0] - this.pongGoalTeam1[0];
      const dy1 = this.pongOrigin[1] - this.pongGoalTeam1[1];
      const dz1 = this.pongOrigin[2] - this.pongGoalTeam1[2];
      if (dx1 * dx1 + dy1 * dy1 <= goalRadSq && Math.abs(dz1) <= 128) {
        scoringTeam = 2;
      }
    }

    if (scoringTeam !== null) {
      this.resetPongOrb();
      if (!this.isScrimWarmup()) {
        this.scores[scoringTeam] = getTeamScore(this.scores, scoringTeam) + 1;
        const winColor = this.getTeamColorFor(scoringTeam);
        this.pushAnnouncement(
          `GOAL! ${winColor.toUpperCase()} scores! (${this.formatScoreSummary()})`,
          winColor,
          { kind: 'mode' },
        );
        this.handleTeamScoreAdvance(scoringTeam);
      }
      return;
    }

    // 5. Corner / wall anti-stuck guard (active play only; never spuriously nudges open midfield)
    if (!this.isPlayInterrupted() && !this.isScrimWarmup() && this.roundCountdownMs <= 0) {
      const vx = this.pongVelocity[0];
      const vy = this.pongVelocity[1];
      const vz = this.pongVelocity[2];
      const spdSq = vx * vx + vy * vy + vz * vz;
      if (spdSq < 144) {
        const probeDist = this.pongRadius + 24;
        const ox = this.pongOrigin[0];
        const oy = this.pongOrigin[1];
        const oz = this.pongOrigin[2];
        let wallHits = 0;
        let escX = contactWallNX;
        let escY = contactWallNY;
        const activeSolids = this.dynamics.hasDynamicEntities
          ? this.dynamics.getActiveSolidBoxes()
          : null;

        for (let di = 0; di < PONG_PROBE_DIRS.length; di++) {
          const dir = PONG_PROBE_DIRS[di];
          SCRATCH_PROBE_B[0] = ox + dir[0] * probeDist;
          SCRATCH_PROBE_B[1] = oy + dir[1] * probeDist;
          SCRATCH_PROBE_B[2] = oz;
          const tr = this.collider.traceRayInto(
            this.pongOrigin,
            SCRATCH_PROBE_B,
            MASK_SHOT,
            SCRATCH_WORLD_TR,
          );
          let hitFrac = tr.hit ? tr.fraction : 2;
          let hitNX = tr.planeNormal[0];
          let hitNY = tr.planeNormal[1];
          let hitNZ = tr.planeNormal[2];
          if (activeSolids && activeSolids.length > 0) {
            const solidHit = raycastSolidBoxes(
              this.pongOrigin,
              SCRATCH_PROBE_B,
              activeSolids,
              null,
              SCRATCH_SOLID_HIT,
            );
            if (solidHit && solidHit.fraction < hitFrac) {
              hitFrac = solidHit.fraction;
              hitNX = solidHit.normal[0];
              hitNY = solidHit.normal[1];
              hitNZ = solidHit.normal[2];
            }
          }
          if (hitFrac <= 1 && Math.abs(hitNZ) < 0.7) {
            wallHits++;
            escX += hitNX;
            escY += hitNY;
          }
        }

        if (wallHits > 0 || hadWallContact) {
          this.pongStuckMs += dt * 1000;
          if (this.pongStuckMs > 5000) {
            const wnLen = Math.hypot(escX, escY);
            const wnX = wnLen > 1e-3 ? escX / wnLen : 0;
            const wnY = wnLen > 1e-3 ? escY / wnLen : 0;
            const toMidRawX = this.pongHomeOrigin[0] - ox;
            const toMidRawY = this.pongHomeOrigin[1] - oy;
            const midLen = Math.hypot(toMidRawX, toMidRawY);
            const midX = midLen > 1e-3 ? toMidRawX / midLen : 0;
            const midY = midLen > 1e-3 ? toMidRawY / midLen : 0;

            let combX = wnLen > 1e-3 ? wnX * 0.65 + midX * 0.35 : midX;
            let combY = wnLen > 1e-3 ? wnY * 0.65 + midY * 0.35 : midY;
            let combLen = Math.hypot(combX, combY);
            if (combLen <= 1e-3 && wnLen > 1e-3) {
              combX = wnX;
              combY = wnY;
              combLen = 1;
            }
            const ux = combLen > 1e-3 ? combX / combLen : 1;
            const uy = combLen > 1e-3 ? combY / combLen : 0;

            this.pongVelocity[0] = ux * 200;
            this.pongVelocity[1] = uy * 200;
            this.pongVelocity[2] = Math.max(this.pongVelocity[2], 0) + 55;
            this.clampPongVelocity();
            this.pongStuckMs = 0;
          }
        } else {
          this.pongStuckMs = 0;
        }
      } else {
        this.pongStuckMs = 0;
      }
    } else {
      this.pongStuckMs = 0;
    }
  }

  private buildModeRuntimeState(): ModeRuntimeState | undefined {
    const scoreLimit = getEffectiveScoreLimit(this.mode, this.settings);
    if (this.mode === 'koth') {
      return {
        kind: 'koth',
        scoreLimit,
        hillOrigin: [this.hillOrigin[0], this.hillOrigin[1], this.hillOrigin[2]],
        hillRadius: this.hillRadius,
        hillOwnerTeam: this.hillOwnerTeam,
        hillCapturingTeam: this.hillCapturingTeam,
        hillCaptureProgress: this.hillCaptureProgress,
        hillContested: this.hillContested,
      };
    }
    if (this.mode === 'tdm') {
      return {
        kind: 'tdm',
        scoreLimit,
      };
    }
    if (this.mode === 'siege') {
      return {
        kind: 'siege',
        scoreLimit,
        attackerTeam: this.siegeAttackerTeam,
        defenderTeam: this.siegeDefenderTeam,
        siegeTimeRemainingMs: Math.round(this.siegeTimeRemainingMs),
        siegeObjectiveOrigin: [
          this.siegeObjectiveOrigin[0],
          this.siegeObjectiveOrigin[1],
          this.siegeObjectiveOrigin[2],
        ],
        siegeObjectiveRadius: this.siegeObjectiveRadius,
        siegeBreachProgress: this.siegeBreachProgress,
      };
    }
    if (this.mode === 'pong') {
      return {
        kind: 'pong',
        scoreLimit,
        pongOrigin: [this.pongOrigin[0], this.pongOrigin[1], this.pongOrigin[2]],
        pongVelocity: [this.pongVelocity[0], this.pongVelocity[1], this.pongVelocity[2]],
        pongRadius: this.pongRadius,
        pongLastTouchTeam: this.pongLastTouchTeam,
        pongGoalTeam1: [this.pongGoalTeam1[0], this.pongGoalTeam1[1], this.pongGoalTeam1[2]],
        pongGoalTeam2: [this.pongGoalTeam2[0], this.pongGoalTeam2[1], this.pongGoalTeam2[2]],
        pongGoalRadius: this.pongGoalRadius,
      };
    }
    return undefined;
  }

  private getLeadingTeam(): { team: TeamId | null; maxScore: number } {
    let bestTeam: TeamId | null = null;
    let bestScore = -1;
    let tied = false;
    for (let t = 1 as TeamId; t <= this.activeTeamCount; t = (t + 1) as TeamId) {
      const sc = getTeamScore(this.scores, t);
      if (sc > bestScore) {
        bestScore = sc;
        bestTeam = t;
        tied = false;
      } else if (sc === bestScore) {
        tied = true;
      }
    }
    return { team: tied ? null : bestTeam, maxScore: Math.max(0, bestScore) };
  }

  private handleTeamScoreAdvance(scoringTeam: TeamId): boolean {
    if (this.checkMatchEnd()) return true;
    if (this.checkScrimHalftime(scoringTeam)) return true;
    return false;
  }

  private checkScrimHalftime(scoringTeam: TeamId): boolean {
    const scrim = this.scrim;
    if (!scrim || !scrim.isScrim) return false;
    if (scrim.phase !== 'live' || scrim.halftimeSwapped) return false;
    const halftimeAt = scrim.halftimeAtScore ?? 0;
    if (halftimeAt <= 0) return false;
    const scoreLimit = getEffectiveScoreLimit(this.mode, this.settings);
    const teamScore = getTeamScore(this.scores, scoringTeam);
    if (teamScore < halftimeAt) return false;
    if (scoreLimit > 0 && teamScore >= scoreLimit) return false;

    scrim.phase = 'halftime';
    scrim.halftimeSwapped = true;
    this.roundState = 'active';
    if (this.isEliminationStyleMode() || this.mode === 'siege') {
      this.roundNumber++;
    }
    this.swapScrimSides();
    this.startRoundCountdown(ROUND_COUNTDOWN_MS);
    this.pushAnnouncement('HALFTIME — SIDES SWAPPED!', 'neutral', { kind: 'scrim' });
    return true;
  }

  private checkMatchEnd(): boolean {
    if (this.matchOver) return true;
    const scoreLimit = getEffectiveScoreLimit(this.mode, this.settings);
    if (scoreLimit <= 0) return false;
    let winner: TeamId | null = null;
    let topScore = -1;
    for (let t = 1 as TeamId; t <= this.activeTeamCount; t = (t + 1) as TeamId) {
      const sc = getTeamScore(this.scores, t);
      if (sc >= scoreLimit && sc > topScore) {
        topScore = sc;
        winner = t;
      }
    }
    if (winner !== null) {
      const winColor = this.getTeamColorFor(winner).toUpperCase();
      this.triggerMatchIntermission(
        `${winColor} wins the match (${this.formatScoreSummary()})!`,
      );
      return true;
    }
    return false;
  }

  buildIntermissionCandidates(): VoteCandidate[] {
    const current = this.map.name.toLowerCase();
    const seen = new Set<string>([current]);
    const candidates: VoteCandidate[] = [];

    const poolByKey = new Map<string, { name: string; title: string }>();
    const eligiblePoolOrder: { name: string; title: string; key: string }[] = [];
    for (let i = 0; i < this.mapPool.length; i++) {
      const m = this.mapPool[i];
      const key = m.name.toLowerCase();
      if (key === current || poolByKey.has(key)) continue;
      poolByKey.set(key, m);
      eligiblePoolOrder.push({ name: m.name, title: m.title, key });
    }

    const eligibleFavorites: { name: string; title: string; key: string }[] = [];
    for (let i = 0; i < FAN_FAVORITE_VOTE_MAPS.length; i++) {
      const favKey = FAN_FAVORITE_VOTE_MAPS[i];
      const entry = poolByKey.get(favKey);
      if (entry) {
        eligibleFavorites.push({ name: entry.name, title: entry.title, key: favKey });
      }
    }

    const eligibleOthers: { name: string; title: string; key: string }[] = [];
    for (let i = 0; i < eligiblePoolOrder.length; i++) {
      const entry = eligiblePoolOrder[i];
      if (!FAN_FAVORITE_VOTE_MAP_SET.has(entry.key)) {
        eligibleOthers.push(entry);
      }
    }

    const stepOffset = this.voteRotationCursor++;
    const mapHash = hashMapName(current);

    const addCandidate = (name: string, title: string, key: string): void => {
      if (candidates.length >= 4 || seen.has(key)) return;
      seen.add(key);
      candidates.push({ mapName: name, title, votes: 0 });
    };

    if (eligibleFavorites.length > 0) {
      const targetFavs =
        eligibleOthers.length > 0
          ? Math.min(3, eligibleFavorites.length)
          : Math.min(4, eligibleFavorites.length);
      const favStep = eligibleFavorites.length > 3 ? 3 : 1;
      const favStart =
        (mapHash + this.roundNumber * 3 + this.tick + stepOffset * favStep) %
        eligibleFavorites.length;
      for (let k = 0; k < targetFavs; k++) {
        const entry = eligibleFavorites[(favStart + k) % eligibleFavorites.length];
        addCandidate(entry.name, entry.title, entry.key);
      }
    }

    if (eligibleOthers.length > 0 && candidates.length < 4) {
      const otherStart =
        (mapHash + this.roundNumber + this.tick + stepOffset) % eligibleOthers.length;
      for (let k = 0; k < eligibleOthers.length && candidates.length < 4; k++) {
        const entry = eligibleOthers[(otherStart + k) % eligibleOthers.length];
        addCandidate(entry.name, entry.title, entry.key);
      }
    }

    if (eligibleFavorites.length > 0 && candidates.length < 4) {
      const favStep = eligibleFavorites.length > 3 ? 3 : 1;
      const favStart =
        (mapHash + this.roundNumber * 3 + this.tick + stepOffset * favStep) %
        eligibleFavorites.length;
      for (let k = 0; k < eligibleFavorites.length && candidates.length < 4; k++) {
        const entry = eligibleFavorites[(favStart + k) % eligibleFavorites.length];
        addCandidate(entry.name, entry.title, entry.key);
      }
    }

    for (let i = 0; i < FALLBACK_VOTE_MAPS.length && candidates.length < 4; i++) {
      const m = FALLBACK_VOTE_MAPS[i];
      addCandidate(m.name, m.title, m.name.toLowerCase());
    }

    return candidates;
  }

  private triggerMatchIntermission(reason: string): void {
    if (this.matchOver) return;
    this.matchOver = true;
    if (this.scrim?.isScrim) {
      this.scrim.phase = 'complete';
      this.halftimeResumeAtMs = 0;
    }
    this.roundState = 'intermission';
    this.roundEndMs = this.serverTimeMs + INTERMISSION_VOTE_MS;
    this.roundCountdownMs = 0;
    this.mvpId = this.computeMvpId();
    this.projectiles.length = 0;
    this.grenades.length = 0;
    this.pendingGrenadeBursts.length = 0;
    this.smokeClouds.length = 0;
    this.voteVotes.clear();
    this.voteEndMs = this.serverTimeMs + INTERMISSION_VOTE_MS;
    const candidates = this.buildIntermissionCandidates();
    this.voteState = {
      kind: 'intermission',
      reason,
      candidates,
      voterCount: 0,
      humanCount: this.countHumans(),
      remainingMs: INTERMISSION_VOTE_MS,
      totalMs: INTERMISSION_VOTE_MS,
    };
    const leader = this.getLeadingTeam();
    const accent: TeamColor | 'neutral' =
      leader.team !== null ? this.getTeamColorFor(leader.team) : 'neutral';
    this.pushAnnouncement(`${reason} Vote for the next map!`, accent, { kind: 'vote' });
    this.metaVersion++;
  }

  private finalizeIntermissionVote(): void {
    if (!this.voteState || this.voteState.kind !== 'intermission') return;
    const candidates = this.voteState.candidates;
    if (candidates.length === 0) return;
    let best = candidates[0];
    for (let i = 1; i < candidates.length; i++) {
      if (candidates[i].votes > best.votes) {
        best = candidates[i];
      }
    }
    this.voteState.winnerMap = best.mapName;
    if (best.mode) this.voteState.winnerMode = best.mode;
    this.voteState.remainingMs = 0;
    this.pendingMapRotation = {
      mapName: best.mapName,
      mode: best.mode,
    };
    this.pushAnnouncement(`Next map: ${best.title} (${best.mapName})!`, 'neutral', { kind: 'vote' });
    this.metaVersion++;
  }

  private applyNamedPreset(rawValue: string): boolean {
    const val = rawValue.trim().toLowerCase();
    if (isPhysicsPresetId(val)) {
      this.updateSettings({ physicsPreset: val });
      return true;
    }
    if (isRulesetId(val)) {
      this.updateSettings({ ruleset: val });
      return true;
    }
    if (isLagCompMode(val)) {
      this.updateSettings({ lagCompMode: val });
      return true;
    }
    if (val === 'q2' || val === 'pure') {
      this.updateSettings({ physicsPreset: 'pure_q2', ruleset: 'q2_un_nerfed' });
      return true;
    }
    if (val === 'golden' || val === 'classic') {
      this.updateSettings({ physicsPreset: 'q2_plus_arena', ruleset: 'classic_dp2_golden' });
      return true;
    }
    if (val === 'museum' || val === 'b48') {
      this.updateSettings({ physicsPreset: 'dp2_b48', ruleset: 'dp2_b48_museum' });
      return true;
    }
    return false;
  }

  private passCallvote(): void {
    if (!this.voteState || this.voteState.kind !== 'callvote') return;
    const kind = this.voteState.callvoteKind;
    const value = this.voteState.callvoteValue ?? '';
    this.voteState.remainingMs = 0;

    if (kind === 'map') {
      const match = this.mapPool.find((m) => m.name.toLowerCase() === value.toLowerCase());
      const mapName = match ? match.name : value;
      this.voteState.winnerMap = mapName;
      this.pendingMapRotation = { mapName };
      this.pushAnnouncement(`Vote passed! Switching map to ${mapName}.`, 'neutral', { kind: 'vote' });
    } else if (kind === 'mode' && isGameMode(value)) {
      this.voteState.winnerMap = this.map.name;
      this.voteState.winnerMode = value;
      this.pendingMapRotation = { mapName: this.map.name, mode: value };
      this.pushAnnouncement(`Vote passed! Switching mode to ${value.toUpperCase()}.`, 'neutral', {
        kind: 'vote',
      });
    } else if (kind === 'preset') {
      this.applyNamedPreset(value);
      this.pushAnnouncement(`Vote passed! Applied preset ${value}.`, 'neutral', { kind: 'vote' });
      this.voteState = null;
      this.voteVotes.clear();
    }
    this.metaVersion++;
  }

  private resolveCallvoteTimeout(): void {
    if (!this.voteState || this.voteState.kind !== 'callvote') return;
    const yesVotes = this.voteState.candidates[0]?.votes ?? 0;
    const humans = Math.max(1, this.countHumans());
    if (yesVotes > humans / 2) {
      this.passCallvote();
    } else {
      this.pushAnnouncement('Callvote failed (timed out).', 'neutral', { kind: 'vote' });
      this.voteState = null;
      this.voteVotes.clear();
      this.metaVersion++;
    }
  }

  private recomputeVoteTallies(): void {
    if (!this.voteState) return;
    const candidates = this.voteState.candidates;
    for (let i = 0; i < candidates.length; i++) {
      candidates[i].votes = 0;
    }

    let voterCount = 0;
    let humanVotedCount = 0;
    for (const [pid, idx] of this.voteVotes.entries()) {
      const pl = this.players.get(pid);
      if (!pl) continue;
      if (idx >= 0 && idx < candidates.length) {
        candidates[idx].votes++;
        voterCount++;
        if (!pl.isBot) humanVotedCount++;
      }
    }

    const humanCount = this.countHumans();
    this.voteState.voterCount = voterCount;
    this.voteState.humanCount = humanCount;
    this.voteState.remainingMs = Math.max(0, this.voteEndMs - this.serverTimeMs);

    if (this.voteState.kind === 'intermission') {
      if (humanCount > 0 && humanVotedCount >= humanCount && !this.pendingMapRotation) {
        this.finalizeIntermissionVote();
      }
      return;
    }

    // Mid-match callvote pass/fail evaluation
    const yesVotes = candidates[0]?.votes ?? 0;
    const noVotes = candidates[1]?.votes ?? 0;
    const effectiveHumans = Math.max(1, humanCount);
    if (yesVotes > effectiveHumans / 2) {
      this.passCallvote();
    } else if (
      noVotes > effectiveHumans / 2 ||
      (voterCount >= effectiveHumans && yesVotes <= effectiveHumans / 2)
    ) {
      this.pushAnnouncement('Callvote rejected.', 'neutral', { kind: 'vote' });
      this.voteState = null;
      this.voteVotes.clear();
    }
  }

  callVote(playerId: string, kind: 'map' | 'mode' | 'preset', rawValue: string): boolean {
    if (this.matchOver || (this.voteState && !this.voteState.winnerMap)) return false;
    if (typeof rawValue !== 'string') return false;
    const caller = this.players.get(playerId);
    if (!caller) return false;
    const value = rawValue.trim();
    if (!value) return false;

    if (kind === 'mode' && !isGameMode(value.toLowerCase())) return false;
    if (kind === 'preset') {
      const low = value.toLowerCase();
      const validPreset =
        isPhysicsPresetId(low) ||
        isRulesetId(low) ||
        isLagCompMode(low) ||
        low === 'q2' ||
        low === 'pure' ||
        low === 'golden' ||
        low === 'classic' ||
        low === 'museum' ||
        low === 'b48';
      if (!validPreset) return false;
    }

    const normalizedValue = kind === 'mode' || kind === 'preset' ? value.toLowerCase() : value;
    const humanCount = this.countHumans();
    this.voteVotes.clear();
    this.voteEndMs = this.serverTimeMs + CALLVOTE_DURATION_MS;
    this.voteState = {
      kind: 'callvote',
      reason: `${caller.name} called vote: ${kind} ${normalizedValue}`,
      candidates: [
        {
          mapName: kind === 'map' ? normalizedValue : this.map.name,
          title: `Yes (${kind}: ${normalizedValue})`,
          mode: kind === 'mode' && isGameMode(normalizedValue) ? normalizedValue : undefined,
          votes: 0,
        },
        { mapName: '__no__', title: 'No', votes: 0 },
      ],
      voterCount: 0,
      humanCount,
      remainingMs: CALLVOTE_DURATION_MS,
      totalMs: CALLVOTE_DURATION_MS,
      callvoteKind: kind,
      callvoteValue: normalizedValue,
    };
    this.voteVotes.set(playerId, 0);
    this.pushAnnouncement(`${caller.name} called vote: ${kind} ${normalizedValue}`, 'neutral', {
      kind: 'vote',
      actorId: playerId,
    });
    this.recomputeVoteTallies();
    this.metaVersion++;
    return true;
  }

  castVote(
    playerId: string,
    opts: { mapName?: string; candidateIndex?: number; accept?: boolean },
  ): boolean {
    if (!this.voteState || !opts || typeof opts !== 'object') return false;
    if (!this.players.has(playerId)) return false;

    const candidates = this.voteState.candidates;
    let idx = -1;

    if (this.voteState.kind === 'callvote') {
      if (typeof opts.accept === 'boolean') {
        idx = opts.accept ? 0 : 1;
      } else if (typeof opts.candidateIndex === 'number') {
        idx = opts.candidateIndex === 0 ? 0 : 1;
      } else if (typeof opts.mapName === 'string') {
        const low = opts.mapName.trim().toLowerCase();
        idx = low === '__no__' || low === 'no' || low === 'false' ? 1 : 0;
      } else {
        return false;
      }
    } else {
      if (
        typeof opts.candidateIndex === 'number' &&
        Number.isInteger(opts.candidateIndex) &&
        opts.candidateIndex >= 0 &&
        opts.candidateIndex < candidates.length
      ) {
        idx = opts.candidateIndex;
      } else if (typeof opts.mapName === 'string') {
        const want = opts.mapName.trim().toLowerCase();
        for (let i = 0; i < candidates.length; i++) {
          if (candidates[i].mapName.toLowerCase() === want) {
            idx = i;
            break;
          }
        }
      }
      if (idx < 0) return false;
    }

    this.voteVotes.set(playerId, idx);
    this.recomputeVoteTallies();
    this.metaVersion++;
    return true;
  }

  private cloneVoteState(): MapVoteState | null {
    const v = this.voteState;
    if (!v) return null;
    return {
      ...v,
      remainingMs: v.winnerMap ? 0 : Math.max(0, this.voteEndMs - this.serverTimeMs),
      candidates: v.candidates.map((c) => ({ ...c })),
    };
  }

  getSummary(maxPlayers: number): RoomSummary {
    let humanCount = 0;
    let botCount = 0;
    const humans: string[] = [];
    for (let i = 0; i < this.playerList.length; i++) {
      const p = this.playerList[i];
      if (p.isBot) botCount++;
      else {
        humanCount++;
        humans.push(p.name);
      }
    }
    return {
      id: this.roomId,
      name: this.roomName,
      mapName: this.map.name,
      mapTitle: this.map.title,
      mode: this.mode,
      maxPlayers,
      humanCount,
      botCount,
      activeTeamCount: this.activeTeamCount,
      scores: { ...this.scores },
      teamColors: { ...this.teamColors },
      roundNumber: this.roundNumber,
      roundState: this.roundState,
      tick: this.tick,
      joinQuery: `?room=${encodeURIComponent(this.roomId)}&map=${encodeURIComponent(this.map.name)}`,
      humans,
      settings: { ...this.settings },
      ...(this.scrim ? { scrim: this.cloneScrimState() } : {}),
    };
  }

  buildMetaMessage(rooms: RoomSummary[]) {
    const roster: RosterMetaItem[] = [];
    for (let i = 0; i < this.playerList.length; i++) {
      const p = this.playerList[i];
      roster.push({
        slot: p.slot,
        id: p.id,
        name: p.name,
        isBot: p.isBot,
        team: p.team,
        isSpectator: p.isSpectator,
        hopperMax: p.hopperMax,
        kills: p.kills,
        deaths: p.deaths,
        captures: p.captures,
        returns: p.returns,
        assists: p.assists,
        streak: p.streak,
        bestStreak: p.bestStreak,
        pingMs: p.pingMs,
      });
    }
    const plats = this.dynamics.hasDynamicEntities ? this.dynamics.getPlatSnapshots() : [];
    const doors = this.dynamics.hasDynamicEntities ? this.dynamics.getDoorSnapshots() : [];
    const breakables = this.dynamics.hasDynamicEntities ? this.dynamics.getBreakableSnapshots() : [];
    const mvpId = this.matchOver || this.roundState === 'intermission' ? (this.mvpId ?? this.computeMvpId()) : null;
    return {
      type: 'meta' as const,
      roomId: this.roomId,
      mapName: this.map.name,
      mapTitle: this.map.title,
      mode: this.mode,
      activeTeamCount: this.activeTeamCount,
      teamColors: { ...this.teamColors },
      aliveCounts: this.computeAliveCounts(),
      matchTimeRemainingMs: this.getMatchTimeRemainingMs(),
      roundCountdownMs: Math.round(this.roundCountdownMs),
      mvpId,
      settings: { ...this.settings },
      flagIds: this.flags.map((f) => f.id),
      platIds: plats.length > 0 ? plats.map((pl) => pl.id) : undefined,
      doorIds: doors.length > 0 ? doors.map((d) => d.id) : undefined,
      breakableIds: breakables.length > 0 ? breakables.map((b) => b.id) : undefined,
      roster,
      kills: this.recentKills.slice(-5),
      medals: this.medals.events(this.serverTimeMs, this.isPlayInterrupted()),
      announcements: this.recentAnnouncements.slice(-3),
      rooms,
      pickupMask: this.pickupMask.slice(),
      matchOver: this.matchOver,
      voteState: this.cloneVoteState(),
      ...(this.scrim ? { scrim: this.cloneScrimState() } : {}),
    };
  }

  buildSnapshot(
    rooms: RoomSummary[],
    tickSplats: SplatEvent[],
    tickGrenadeEvents: GrenadeEvent[] = [],
    tickShotEvents: ShotEvent[] = [],
    tickShatterEvents: BreakableShatterEvent[] = [],
  ): WorldSnapshot {
    const players: PlayerSnapshot[] = new Array(this.playerList.length);
    for (let i = 0; i < this.playerList.length; i++) {
      const p = this.playerList[i];
      players[i] = {
        id: p.id,
        name: p.name,
        isBot: p.isBot,
        team: p.team,
        alive: p.alive,
        isSpectator: p.isSpectator,
        origin: [p.pmove.origin[0], p.pmove.origin[1], p.pmove.origin[2]],
        velocity: [p.pmove.velocity[0], p.pmove.velocity[1], p.pmove.velocity[2]],
        yaw: p.yaw,
        pitch: p.pitch,
        ducked: p.pmove.ducked,
        onGround: p.pmove.onGround,
        jumpHeld: p.pmove.jumpHeld,
        rampSliding: p.pmove.rampSliding,
        crouchSliding: p.pmove.crouchSliding,
        marker: p.marker,
        barrel: p.barrel,
        ammo: p.ammo,
        hopperMax: p.hopperMax,
        co2Percent: Math.round((p.co2 / Math.max(1, p.co2Max)) * 100),
        co2Size: p.co2Size,
        co2Spares: {
          g12: p.co2Spares.g12,
          oz7: p.co2Spares.oz7,
          oz12: p.co2Spares.oz12,
          oz20: p.co2Spares.oz20,
        },
        noAir: p.noAir,
        co2SwappingMs: Math.round(p.co2SwappingMs),
        eliminatedPose: p.eliminatedPose,
        grenades: p.grenades,
        smokeGrenades: p.smokeGrenades,
        spectateMode: p.spectateMode,
        spectateTargetId: p.spectateTargetId,
        kills: p.kills,
        deaths: p.deaths,
        captures: p.captures,
        returns: p.returns,
        assists: p.assists,
        streak: p.streak,
        bestStreak: p.bestStreak,
        pingMs: p.pingMs,
        lastAckSeq: p.lastAckSeq,
        carryingFlagId: p.carryingFlagId,
        respawnMs: p.alive ? 0 : Math.max(0, p.respawnAtMs - this.serverTimeMs),
      };
    }

    const totalProjs = this.projectiles.length + this.grenades.length;
    const projectiles: ProjectileSnapshot[] = new Array(totalProjs);
    let outIdx = 0;
    for (let i = 0; i < this.projectiles.length; i++) {
      const b = this.projectiles[i];
      projectiles[outIdx++] = {
        id: b.id,
        ownerId: b.ownerId,
        team: b.team,
        color: b.color,
        origin: [b.origin[0], b.origin[1], b.origin[2]],
        velocity: [b.velocity[0], b.velocity[1], b.velocity[2]],
        kind: 'ball',
      };
    }
    for (let i = 0; i < this.grenades.length; i++) {
      const g = this.grenades[i];
      projectiles[outIdx++] = {
        id: g.id,
        ownerId: g.ownerId,
        team: g.team,
        color: g.color,
        origin: [g.origin[0], g.origin[1], g.origin[2]],
        velocity: [g.velocity[0], g.velocity[1], g.velocity[2]],
        kind: g.kind,
        fuseMs: Math.max(0, g.detonateAtMs - this.serverTimeMs),
      };
    }

    const flags: FlagSnapshot[] = new Array(this.flags.length);
    for (let i = 0; i < this.flags.length; i++) {
      const f = this.flags[i];
      flags[i] = {
        id: f.id,
        team: f.team,
        origin: [f.origin[0], f.origin[1], f.origin[2]],
        state: f.state,
        carrierId: f.carrierId,
      };
    }

    const smokeClouds: SmokeCloudSnapshot[] = new Array(this.smokeClouds.length);
    for (let i = 0; i < this.smokeClouds.length; i++) {
      const c = this.smokeClouds[i];
      smokeClouds[i] = {
        id: c.id,
        origin: [c.origin[0], c.origin[1], c.origin[2]],
        radius: c.radius,
        maxRadius: c.maxRadius,
        remainingMs: Math.max(0, c.expiresAtMs - this.serverTimeMs),
        totalMs: c.totalMs,
        team: c.team,
        color: c.color,
      };
    }

    const droppedItems: DroppedItemSnapshot[] = new Array(this.droppedItems.length);
    for (let i = 0; i < this.droppedItems.length; i++) {
      const it = this.droppedItems[i];
      droppedItems[i] = {
        id: it.id,
        kind: it.kind,
        subtype: it.subtype,
        ...(it.team !== undefined ? { team: it.team } : {}),
        ...(it.color !== undefined ? { color: it.color } : {}),
        origin: [it.origin[0], it.origin[1], it.origin[2]],
        velocity: [it.velocity[0], it.velocity[1], it.velocity[2]],
        yaw: it.yaw,
        grounded: it.grounded,
        ttlMs: Math.max(0, it.expiresAtMs - this.serverTimeMs),
      };
    }

    const plats = this.dynamics.hasDynamicEntities ? this.dynamics.getPlatSnapshots() : [];
    const doors = this.dynamics.hasDynamicEntities ? this.dynamics.getDoorSnapshots() : [];
    const breakables = this.dynamics.hasDynamicEntities ? this.dynamics.getBreakableSnapshots() : [];
    const mvpId = this.matchOver || this.roundState === 'intermission' ? (this.mvpId ?? this.computeMvpId()) : null;
    const modeState = this.buildModeRuntimeState();

    return {
      tick: this.tick,
      serverTimeMs: this.serverTimeMs,
      roomId: this.roomId,
      mapName: this.map.name,
      mapTitle: this.map.title,
      mode: this.mode,
      roundNumber: this.roundNumber,
      roundState: this.roundState,
      roundTimerMs: this.roundState === 'intermission' ? Math.max(0, this.roundEndMs - this.serverTimeMs) : 0,
      activeTeamCount: this.activeTeamCount,
      scores: { ...this.scores },
      teamColors: { ...this.teamColors },
      aliveCounts: this.computeAliveCounts(),
      matchTimeRemainingMs: this.getMatchTimeRemainingMs(),
      roundCountdownMs: Math.round(this.roundCountdownMs),
      mvpId,
      players,
      projectiles,
      flags,
      splats: tickSplats,
      grenadeEvents: tickGrenadeEvents,
      smokeClouds,
      plats,
      droppedItems,
      doors,
      breakables,
      shatterEvents: tickShatterEvents,
      shotEvents: tickShotEvents,
      matchOver: this.matchOver,
      voteState: this.cloneVoteState(),
      kills: this.recentKills.slice(-5),
      medals: this.medals.events(this.serverTimeMs, this.isPlayInterrupted()),
      announcements: this.recentAnnouncements.slice(-3),
      rooms,
      pickupMask: this.pickupMask.slice(),
      settings: { ...this.settings },
      ...(this.scrim ? { scrim: this.cloneScrimState() } : {}),
      ...(modeState ? { modeState } : {}),
    };
  }
}
