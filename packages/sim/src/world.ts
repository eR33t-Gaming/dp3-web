import {
  BspBaseZone,
  BspCollider,
  BspMapData,
  MASK_SHOT,
  SURF_SKY,
  TeamColor,
  Vec3,
  createTraceResult,
} from '@dp3/bsp';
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
  MARKER_PROFILES,
  MARKER_RANK,
  MAX_GRENADES,
  MarkerId,
  QUICK_SLOTS,
  normalizeAmmoAmount,
  normalizeBarrelId,
  normalizeCo2Capacity,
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
  stepPmove,
} from './pmove.js';
import {
  DEFAULT_ROOM_SETTINGS,
  PHYSICS_PRESETS,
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
  FlagSnapshot,
  GameMode,
  GrenadeEvent,
  KillFeedEvent,
  MapVoteState,
  PickupKind,
  PickupSnapshot,
  PlayerInputPacket,
  PlayerSnapshot,
  ProjectileSnapshot,
  RoomSummary,
  RosterMetaItem,
  ShotEvent,
  SmokeCloudSnapshot,
  SpectateMode,
  SplatEvent,
  VoteCandidate,
  WorldSnapshot,
  isGameMode,
  isSpectateMode,
} from './protocol.js';

const SCRATCH_WORLD_TR = createTraceResult();
const SCRATCH_NEXT_ORIGIN: Vec3 = [0, 0, 0];
const SCRATCH_PROBE_A: Vec3 = [0, 0, 0];
const SCRATCH_PROBE_B: Vec3 = [0, 0, 0];
const SCRATCH_HIST_ORIGIN: Vec3 = [0, 0, 0];
const SCRATCH_HIST_STATE = { origin: SCRATCH_HIST_ORIGIN, ducked: false, alive: false };

export const SIM_TICK_RATE = 64;
export const SIM_DT = 1 / SIM_TICK_RATE;
const LAG_HISTORY_MS = 500;
const HIST_CAP = 36; // 36 ticks @ 64Hz = 562ms lag-comp window with zero GC churn
const REWIND_DECAY_MS = 80;
const BASE_ORTHOGONAL_CURVE_AMP = 240; // u/s^2 at full museum curve; scaled by ruleset.barrelCurveMult * barrel.curveMult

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
export const INSTAGIB_SPEED = 3200;
export const INSTAGIB_GRAVITY = 120;
export const INSTAGIB_RESPAWN_MS = 1000;
export const INSTAGIB_AMMO = 999;
export const INTERMISSION_VOTE_MS = 15_000;
export const CALLVOTE_DURATION_MS = 20_000;

const FALLBACK_VOTE_MAPS: readonly { name: string; title: string }[] = [
  { name: 'pbcup', title: 'PB Cup' },
  { name: 'blitz', title: 'Blitz' },
  { name: 'castle1', title: 'Castle 1' },
  { name: 'midnight2', title: 'Midnight 2' },
  { name: 'airtime', title: 'Airtime' },
];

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

export interface SimGrenade {
  id: number;
  kind: 'grenade' | 'smoke';
  ownerId: string;
  team: 1 | 2;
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
  team: 1 | 2;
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
  team: 1 | 2;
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
  team: 1 | 2;
  alive: boolean;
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
  gunHeat: number;
  grenades: number;
  smokeGrenades: number;
  nextFireMs: number;
  nextGrenadeMs: number;
  nextSmokeMs: number;
  kills: number;
  deaths: number;
  captures: number;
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
  wantThrowGrenade: boolean;
  pendingGrenadeCookMs: number;
  grenadeHeld: boolean;
  wantThrowSmoke: boolean;
  smokeHeld: boolean;
  shotSeq: number;
  dynRef: DynamicPlayerRef;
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
  ownerId: string;
  team: 1 | 2;
  color: TeamColor;
  marker: MarkerId;
  fromGrenade: boolean;
  origin: Vec3;
  velocity: Vec3;
  gravity: number;
  dragPerSec: number;
  spawnTimeMs: number;
  expiresAtMs: number;
  curvePhase: number;
  curveAmp: number;
  curveDirH: number;
  curveDirV: number;
  ownerLagMs: number;
}

interface SimFlag {
  id: string;
  team: 0 | 1 | 2;
  homeOrigin: Vec3;
  origin: Vec3;
  state: 'home' | 'carried' | 'dropped';
  carrierId: string | null;
  droppedAtMs: number;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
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

export class MatchWorld {
  readonly roomId: string;
  readonly roomName: string;
  readonly map: BspMapData;
  readonly collider: BspCollider;
  readonly surfaceIndex: MapSurfaceIndex;
  readonly dynamics: MapDynamicsController;
  mode: GameMode;
  settings: RoomSettings = { ...DEFAULT_ROOM_SETTINGS };
  tick = 0;
  serverTimeMs = 0;
  matchElapsedMs = 0;
  roundNumber = 1;
  roundState: 'active' | 'intermission' = 'active';
  roundEndMs = 0;
  matchOver = false;
  voteState: MapVoteState | null = null;
  scores: { 1: number; 2: number } = { 1: 0, 2: 0 };

  readonly players = new Map<string, SimPlayer>();
  readonly playerIdToSlot = new Map<string, number>();
  readonly projectiles: SimProjectile[] = [];
  readonly grenades: SimGrenade[] = [];
  readonly smokeClouds: SimSmokeCloud[] = [];
  readonly flags: SimFlag[] = [];
  readonly pickups: SimPickup[] = [];
  metaVersion = 1;

  // Dense hot-loop arrays & spatial structures (zero iterator/GC overhead!)
  private readonly playerList: SimPlayer[] = [];
  private readonly dynPlayerRefs: DynamicPlayerRef[] = [];
  private readonly usedSlots = new Uint8Array(256);
  private readonly baseByTeam: Record<1 | 2, BspBaseZone | undefined> = { 1: undefined, 2: undefined };
  private readonly pickupMask: number[] = [];
  private readonly unavailablePickups: number[] = [];
  private readonly pendingGrenadeBursts: PendingGrenadeBurst[] = [];
  private readonly hasMarkerPickups: boolean;
  private readonly voteVotes = new Map<string, number>();
  private mapPool: { name: string; title: string }[] = [];
  private voteEndMs = 0;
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
  private nextEventId = 1;
  private spawnCounters: { 1: number; 2: number } = { 1: 0, 2: 0 };
  private recentSplats: SplatEvent[] = [];
  private recentKills: KillFeedEvent[] = [];
  private recentAnnouncements: AnnouncementEvent[] = [];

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
    this.collider = new BspCollider(map);
    this.surfaceIndex = new MapSurfaceIndex(map);
    this.dynamics = new MapDynamicsController(map);
    this.mode = mode;
    this.settings = normalizeRoomSettings(settings);
    if (mapPool && mapPool.length > 0) {
      this.mapPool = mapPool.map((m) => ({ name: m.name, title: m.title }));
    }
    this.hasMarkerPickups = map.pickups.some((pk) => pk.kind === 'marker');
    for (const b of map.bases) {
      if (b.team === 1 || b.team === 2) {
        this.baseByTeam[b.team] = b;
      }
    }
    this.resetFlags();
    this.initPickups();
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

  updateSettings(partial: Partial<RoomSettings>): RoomSettings {
    const prevRuleset = this.settings.ruleset;
    this.settings = normalizeRoomSettings(partial, this.settings);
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
    if (this.mode === 'duel' || this.mode === 'instagib') return;
    for (const f of this.map.flags) {
      this.flags.push({
        id: f.id,
        team: f.team,
        homeOrigin: [...f.origin] as Vec3,
        origin: [...f.origin] as Vec3,
        state: 'home',
        carrierId: null,
        droppedAtMs: 0,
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

  chooseBalancedTeam(): 1 | 2 {
    let h1 = 0;
    let h2 = 0;
    let t1 = 0;
    let t2 = 0;
    for (let i = 0; i < this.playerList.length; i++) {
      const p = this.playerList[i];
      if (p.team === 1) {
        t1++;
        if (!p.isBot) h1++;
      } else {
        t2++;
        if (!p.isBot) h2++;
      }
    }
    if (h1 !== h2) return h1 < h2 ? 1 : 2;
    return t1 <= t2 ? 1 : 2;
  }

  addPlayer(id: string, name: string, isBot: boolean, preferredTeam?: 1 | 2): SimPlayer {
    const team = preferredTeam ?? this.chooseBalancedTeam();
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
    const player: SimPlayer = {
      slot,
      id,
      name,
      isBot,
      team,
      alive: false,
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
      co2: 300,
      co2Max: 300,
      gunHeat: 0,
      grenades: MAX_GRENADES,
      smokeGrenades: getEffectiveSmokeGrenadesEnabled(this.settings) ? SMOKE_START_COUNT : 0,
      nextFireMs: 0,
      nextGrenadeMs: 0,
      nextSmokeMs: 0,
      kills: 0,
      deaths: 0,
      captures: 0,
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
      wantThrowGrenade: false,
      pendingGrenadeCookMs: 0,
      grenadeHeld: false,
      wantThrowSmoke: false,
      smokeHeld: false,
      shotSeq: 0,
      dynRef,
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
    this.metaVersion++;

    // Mid-round join in elim/duel while combat is already underway -> auto-chasecam until round reset
    let midRoundInProgress = false;
    if (this.isEliminationStyleMode() && this.roundState === 'active' && this.tick > 0) {
      let anyDead = false;
      let alive1 = 0;
      let alive2 = 0;
      for (let i = 0; i < this.playerList.length; i++) {
        const other = this.playerList[i];
        if (other.id === id) continue;
        if (other.alive) {
          if (other.team === 1) alive1++;
          else alive2++;
        } else if (!other.manualSpectate) {
          anyDead = true;
        }
      }
      midRoundInProgress = anyDead && alive1 > 0 && alive2 > 0;
    }

    if (midRoundInProgress || this.matchOver) {
      player.alive = false;
      player.respawnAtMs = 0;
      this.assignAutoSpectate(player);
    } else {
      this.spawnPlayer(player);
    }
    return player;
  }

  removePlayer(id: string): boolean {
    const p = this.players.get(id);
    if (!p) return false;
    this.dropCarriedFlag(p);
    this.players.delete(id);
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
   * Retires one bot cleanly when a human joins — prioritizes bots on the target team
   * that aren't carrying a flag (and prefers already-eliminated bots first).
   */
  retireOneBot(preferredTeam?: 1 | 2): SimPlayer | null {
    const bots = this.playerList.filter((p) => p.isBot);
    if (bots.length === 0) return null;
    bots.sort((a, b) => {
      const aTeamMatch = preferredTeam && a.team === preferredTeam ? 0 : 1;
      const bTeamMatch = preferredTeam && b.team === preferredTeam ? 0 : 1;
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

  spawnPlayer(p: SimPlayer): void {
    const teamSpawns = this.map.spawns.filter((s) => s.team === p.team);
    const pool = teamSpawns.length > 0 ? teamSpawns : this.map.spawns;
    const idx = this.spawnCounters[p.team]++ % Math.max(1, pool.length);
    const sp = pool[idx];

    const origin: Vec3 = sp ? [sp.origin[0], sp.origin[1], sp.origin[2]] : [p.team === 1 ? -400 : 400, 0, 64];
    const yaw = sp ? sp.yaw : p.team === 1 ? 0 : Math.PI;

    // Settle onto floor cleanly if spawn floats slightly above geometry
    const floorTr = this.collider.traceBox(
      PLAYER_MINS,
      PLAYER_STAND_MAXS,
      [origin[0], origin[1], origin[2] + 16],
      [origin[0], origin[1], origin[2] - 128],
    );
    if (floorTr.hit && !floorTr.startsolid) {
      origin[2] = floorTr.endpos[2] + 1;
    }

    p.alive = true;
    p.respawnAtMs = 0;
    p.carryingFlagId = null;
    p.spectateMode = 'none';
    p.spectateTargetId = null;
    p.manualSpectate = false;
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
    };
    p.dynRef.alive = true;
    p.dynRef.origin = p.pmove.origin;
    p.dynRef.velocity = p.pmove.velocity;
    p.dynRef.ducked = false;
    p.dynRef.onGround = true;

    const ruleset = this.getRuleset();
    p.ownedMarkers.clear();
    p.gunHeat = 0;

    if (this.mode === 'instagib') {
      p.marker = 'pgp';
      p.barrel = 'steel';
      p.hopperMax = INSTAGIB_AMMO;
      p.ammo = INSTAGIB_AMMO;
      p.co2Max = 300;
      p.ownedMarkers.add('pgp');
    } else if (sp?.loadout) {
      // Apply authentic DP2 map GiveGun / LoadedCo2 spawn loadout if authored (e.g., blitz!)
      p.marker = normalizeMarkerId(sp.loadout.marker, p.marker);
      p.barrel = normalizeBarrelId(sp.loadout.barrel, p.barrel);
      p.hopperMax = sp.loadout.hopper && sp.loadout.hopper > 0 ? sp.loadout.hopper : 200;
      p.ammo = sp.loadout.ammo && sp.loadout.ammo > 0 ? Math.min(sp.loadout.ammo, p.hopperMax) : p.hopperMax;
      p.co2Max = sp.loadout.co2 ? normalizeCo2Capacity(sp.loadout.co2) : 300;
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
      p.co2Max = 300;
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
      p.co2Max = 300;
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
      p.co2Max = 300;
    }
    p.co2 = p.co2Max;
    p.grenades = MAX_GRENADES;
    p.smokeGrenades = getEffectiveSmokeGrenadesEnabled(this.settings) ? SMOKE_START_COUNT : 0;
    p.wantThrowGrenade = false;
    p.pendingGrenadeCookMs = 0;
    p.grenadeHeld = false;
    p.nextGrenadeMs = 0;
    p.wantThrowSmoke = false;
    p.smokeHeld = false;
    p.nextSmokeMs = 0;
    p.histHead = 0;
    p.histCount = 0;
  }

  applyHumanInput(playerId: string, pkt: PlayerInputPacket): void {
    const p = this.players.get(playerId);
    if (!p) return;
    p.lastAckSeq = Math.max(p.lastAckSeq, pkt.seq);
    p.yaw = pkt.yaw;
    p.pitch = clamp(pkt.pitch, -1.48, 1.48);
    p.pendingInput.forward = clamp(pkt.forward, -1, 1);
    p.pendingInput.right = clamp(pkt.right, -1, 1);
    p.pendingInput.yaw = p.yaw;
    p.pendingInput.pitch = p.pitch;
    p.pendingInput.jump = Boolean(pkt.jump);
    p.pendingInput.crouch = Boolean(pkt.crouch);
    p.firing = Boolean(pkt.fire);
    p.wantThrowGrenade = Boolean(pkt.throwGrenade);
    p.wantThrowSmoke = Boolean(pkt.throwSmoke);
    p.pendingGrenadeCookMs =
      typeof pkt.grenadeCookMs === 'number' && Number.isFinite(pkt.grenadeCookMs)
        ? clamp(pkt.grenadeCookMs, 0, GRENADE_MAX_COOK_MS)
        : 0;
    // Edge-detect pkt.marker changes so stale in-flight client packets never revert a fresh map pickup
    if (pkt.marker && pkt.marker !== p.lastInputMarker) {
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
    const ruleset = this.getRuleset();
    if (ruleset.pickupProgression && !p.ownedMarkers.has(marker)) {
      return false;
    }
    this.switchMarker(p, marker);
    return true;
  }

  switchMarker(p: SimPlayer, marker: MarkerId): void {
    if (this.mode === 'instagib' && marker !== 'pgp') return;
    const prof = MARKER_PROFILES[marker];
    if (!prof) return;
    p.marker = marker;
    p.ownedMarkers.add(marker);
    p.hopperMax = this.mode === 'instagib' ? INSTAGIB_AMMO : prof.hopperCapacity;
    p.ammo = p.hopperMax;
    this.metaVersion++;
  }

  switchTeam(playerId: string): void {
    const p = this.players.get(playerId);
    if (!p) return;
    this.dropCarriedFlag(p);
    p.manualSpectate = false;
    p.spectateMode = 'none';
    p.spectateTargetId = null;
    p.team = p.team === 1 ? 2 : 1;
    this.metaVersion++;
    this.spawnPlayer(p);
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

  private retargetSpectatorsOf(departedId: string): void {
    for (let i = 0; i < this.playerList.length; i++) {
      const obs = this.playerList[i];
      if (obs.spectateMode === 'chase' && obs.spectateTargetId === departedId) {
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
        : p.spectateMode === 'chase'
          ? 'free'
          : 'chase';

    if (targetMode === 'none') {
      const wasManual = p.manualSpectate;
      p.manualSpectate = false;
      p.spectateMode = 'none';
      p.spectateTargetId = null;
      if (wasManual && !p.alive && (this.mode === 'ctf' || this.mode === 'instagib')) {
        this.spawnPlayer(p);
      }
      return;
    }

    if (p.alive) {
      this.dropCarriedFlag(p);
      p.alive = false;
      p.respawnAtMs = 0;
      p.manualSpectate = true;
      this.retargetSpectatorsOf(p.id);
      this.metaVersion++;
    }

    if (targetMode === 'free') {
      p.spectateMode = 'free';
      p.spectateTargetId = null;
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

  private dropCarriedFlag(p: SimPlayer): void {
    if (!p.carryingFlagId) return;
    const fl = this.flags.find((f) => f.id === p.carryingFlagId);
    if (fl) {
      fl.state = 'dropped';
      fl.carrierId = null;
      fl.origin = [p.pmove.origin[0], p.pmove.origin[1], p.pmove.origin[2]];
      fl.droppedAtMs = this.serverTimeMs;
    }
    p.carryingFlagId = null;
  }

  private tryFireMarker(p: SimPlayer, tickSplats: SplatEvent[], tickShotEvents: ShotEvent[]): void {
    if (!p.alive || !p.firing) return;
    if (this.serverTimeMs < p.nextFireMs) return;

    const isInstagib = this.mode === 'instagib';
    const ruleset = this.getRuleset();
    const prof = MARKER_PROFILES[isInstagib ? 'pgp' : p.marker];
    const barrel = BARREL_PROFILES[p.barrel];

    // Optional DP2 v1.80-b48 gun overheat/freeze (dp2_b48_museum ONLY; disabled in instagib)
    if (!isInstagib && ruleset.gunOverheat && p.gunHeat > 100) {
      p.nextFireMs = this.serverTimeMs + 120;
      return;
    }

    if (isInstagib) {
      p.marker = 'pgp';
      p.ammo = INSTAGIB_AMMO;
      p.hopperMax = INSTAGIB_AMMO;
      p.co2 = p.co2Max;
    } else {
      if (p.ammo <= 0) {
        // Quick hopper reload pause in fast web arena flow
        p.ammo = p.hopperMax;
        p.nextFireMs = this.serverTimeMs + 950;
        return;
      }
      if (p.co2 <= 0) {
        p.co2 = p.co2Max;
        p.nextFireMs = this.serverTimeMs + ruleset.co2ChangeDelayMs;
        return;
      }

      p.ammo = Math.max(0, p.ammo - 1);
      p.co2 = Math.max(0, p.co2 - prof.co2PerShot);
      if (ruleset.gunOverheat) {
        p.gunHeat += 11;
        if (p.gunHeat > 100) p.gunHeat += 25;
      }
    }

    p.nextFireMs = this.serverTimeMs + prof.fireIntervalMs;
    p.shotSeq++;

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

    // True 1-trace Eye-Ray Crosshair Convergence (zero initial spread, zero crouch-for-accuracy!)
    SCRATCH_PROBE_A[0] = ex;
    SCRATCH_PROBE_A[1] = ey;
    SCRATCH_PROBE_A[2] = ez;
    SCRATCH_PROBE_B[0] = ex + fx * 8192;
    SCRATCH_PROBE_B[1] = ey + fy * 8192;
    SCRATCH_PROBE_B[2] = ez + fz * 8192;
    const eyeTr = this.collider.traceRayInto(SCRATCH_PROBE_A, SCRATCH_PROBE_B, MASK_SHOT, SCRATCH_WORLD_TR);
    const hitX = eyeTr.hit ? eyeTr.endpos[0] : SCRATCH_PROBE_B[0];
    const hitY = eyeTr.hit ? eyeTr.endpos[1] : SCRATCH_PROBE_B[1];
    const hitZ = eyeTr.hit ? eyeTr.endpos[2] : SCRATCH_PROBE_B[2];
    const eyeDist = Math.hypot(hitX - ex, hitY - ey, hitZ - ez);

    let mx: number;
    let my: number;
    let mz: number;
    let dx = fx;
    let dy = fy;
    let dz = fz;

    if (eyeDist > 24) {
      const wantMx = ex + fx * 18 + rx * 4;
      const wantMy = ey + fy * 18 + ry * 4;
      const wantMz = ez + fz * 18 - 2;

      // Guard muzzle offset against right-hand bunker corner clipping
      SCRATCH_PROBE_B[0] = wantMx;
      SCRATCH_PROBE_B[1] = wantMy;
      SCRATCH_PROBE_B[2] = wantMz;
      const muzTr = this.collider.traceRayInto(SCRATCH_PROBE_A, SCRATCH_PROBE_B, MASK_SHOT, SCRATCH_WORLD_TR);
      if (muzTr.hit) {
        mx = ex + fx * 6;
        my = ey + fy * 6;
        mz = ez + fz * 6;
      } else {
        mx = wantMx;
        my = wantMy;
        mz = wantMz;
      }

      const vx = hitX - mx;
      const vy = hitY - my;
      const vz = hitZ - mz;
      const vLen = Math.hypot(vx, vy, vz);
      if (vLen > 1e-4) {
        dx = vx / vLen;
        dy = vy / vLen;
        dz = vz / vLen;
      }
    } else {
      const safeDist = Math.min(4, eyeDist * 0.5);
      mx = ex + fx * safeDist;
      my = ey + fy * safeDist;
      mz = ez + fz * safeDist;
    }

    // Emit explicit marker fire event ONLY on actual marker shots (NEVER inside grenade bursts!)
    tickShotEvents.push({
      id: this.nextShotId++,
      shooterId: p.id,
      marker: p.marker,
      origin: [mx, my, mz],
      dir: [dx, dy, dz],
    });

    const speed = isInstagib
      ? INSTAGIB_SPEED
      : prof.baseSpeed * barrel.speedMult * ruleset.ballSpeedMult;
    const pVz = p.pmove.onGround && p.pmove.velocity[2] < 0 ? 0 : p.pmove.velocity[2];
    const addVel = isInstagib ? 0 : ruleset.ballAddPlayerSpeed;
    const curveAmp = isInstagib
      ? 0
      : BASE_ORTHOGONAL_CURVE_AMP * ruleset.barrelCurveMult * barrel.curveMult;
    const lagCompMode = this.settings.lagCompMode;
    const cappedHalfRttMs = clamp(p.pingMs * 0.5, 0, this.settings.lagCompMaxMs);

    const proj: SimProjectile = {
      id: this.nextProjId++,
      ownerId: p.id,
      team: p.team,
      color: this.map.teamColors[p.team],
      marker: p.marker,
      fromGrenade: false,
      origin: [mx, my, mz],
      velocity: [
        dx * speed + p.pmove.velocity[0] * addVel,
        dy * speed + p.pmove.velocity[1] * addVel,
        dz * speed + pVz * addVel,
      ],
      gravity: isInstagib ? INSTAGIB_GRAVITY : ruleset.ballGravity * barrel.gravityMult,
      dragPerSec: isInstagib ? 0 : ruleset.ballDragPerSec,
      spawnTimeMs: this.serverTimeMs,
      expiresAtMs: this.serverTimeMs + 2200,
      curvePhase: (p.shotSeq % 7) * 0.9,
      curveAmp,
      curveDirH: (p.shotSeq & 1) === 0 ? 1 : -1,
      curveDirV: (p.shotSeq & 2) === 0 ? 1 : -1,
      ownerLagMs: lagCompMode === 'rewind' ? cappedHalfRttMs : 0,
    };

    // Bounded Forward Spawn-Advance ('forward' mode): advance marker ball along real-time BSP + real-time players, ZERO hitbox rewind!
    if (lagCompMode === 'forward' && cappedHalfRttMs > 0.5) {
      const steps = Math.max(1, Math.ceil(cappedHalfRttMs / (SIM_DT * 1000)));
      const subDt = (cappedHalfRttMs * 0.001) / steps;
      proj.spawnTimeMs = this.serverTimeMs - cappedHalfRttMs;
      for (let s = 0; s < steps; s++) {
        if (!this.stepSingleProjectile(proj, subDt, tickSplats, false)) {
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
    const p = this.players.get(playerId);
    if (!p || !p.alive || p.grenades <= 0 || this.serverTimeMs < p.nextGrenadeMs) return false;
    this.spawnGrenade(p, cookMs, 'grenade');
    return true;
  }

  /**
   * Throws an authentic DP2 Smoke Grenade (`item_pballsmoke`) if enabled, alive, off cooldown, and carrying smoke.
   */
  throwSmoke(playerId: string): boolean {
    if (!getEffectiveSmokeGrenadesEnabled(this.settings)) return false;
    const p = this.players.get(playerId);
    if (!p || !p.alive || p.smokeGrenades <= 0 || this.serverTimeMs < p.nextSmokeMs) return false;
    this.spawnGrenade(p, 0, 'smoke');
    return true;
  }

  private tryThrowGrenade(p: SimPlayer): void {
    if (!p.wantThrowGrenade) {
      p.grenadeHeld = false;
      return;
    }
    if (p.grenadeHeld || !p.alive || p.grenades <= 0 || this.serverTimeMs < p.nextGrenadeMs) {
      return;
    }
    p.grenadeHeld = true;
    this.spawnGrenade(p, p.pendingGrenadeCookMs, 'grenade');
  }

  private tryThrowSmoke(p: SimPlayer): void {
    if (!p.wantThrowSmoke) {
      p.smokeHeld = false;
      return;
    }
    if (
      p.smokeHeld ||
      !p.alive ||
      !getEffectiveSmokeGrenadesEnabled(this.settings) ||
      p.smokeGrenades <= 0 ||
      this.serverTimeMs < p.nextSmokeMs
    ) {
      return;
    }
    p.smokeHeld = true;
    this.spawnGrenade(p, 0, 'smoke');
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
      color: this.map.teamColors[p.team],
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
    team: 1 | 2,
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
        curvePhase: 0,
        curveAmp: 0,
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
        curvePhase: 0,
        curveAmp: 0,
        curveDirH: 1,
        curveDirV: 1,
        ownerLagMs: 0,
      });
    }
  }

  private detonateGrenade(g: SimGrenade, tickSplats: SplatEvent[], tickGrenadeEvents: GrenadeEvent[]): void {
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
        curvePhase: 0,
        curveAmp: 0,
        curveDirH: 1,
        curveDirV: 1,
        ownerLagMs: 0,
      });
    }
  }

  private stepPendingGrenadeBursts(): void {
    const bursts = this.pendingGrenadeBursts;
    for (let i = bursts.length - 1; i >= 0; i--) {
      const pb = bursts[i];
      if (this.serverTimeMs < pb.nextEmitAtMs) continue;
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
      if (pb.remainingWaves <= 0) {
        const last = bursts.length - 1;
        if (i !== last) bursts[i] = bursts[last];
        bursts.pop();
      } else {
        pb.nextEmitAtMs = this.serverTimeMs + 31;
      }
    }
  }

  private stepGrenades(tickSplats: SplatEvent[], tickGrenadeEvents: GrenadeEvent[]): void {
    for (let i = this.grenades.length - 1; i >= 0; i--) {
      const g = this.grenades[i];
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
          this.detonateGrenade(g, tickSplats, tickGrenadeEvents);
        }
        const last = this.grenades.length - 1;
        if (i !== last) this.grenades[i] = this.grenades[last];
        this.grenades.pop();
      }
    }
  }

  private tryCollectPickup(p: SimPlayer, pk: SimPickup): boolean {
    if (this.mode === 'instagib' && pk.kind !== 'grenade') {
      return false;
    }
    const accent = this.map.teamColors[p.team];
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
        const cap = normalizeCo2Capacity(pk.subtype);
        if (cap <= p.co2Max && p.co2 >= p.co2Max) return false;
        if (cap > p.co2Max) p.co2Max = cap;
        p.co2 = p.co2Max;
        if (!p.isBot) {
          this.pushAnnouncement(`${p.name} topped up CO2 (${pk.subtype || '12oz'})`, accent, {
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
   * Advances one ballistic paintball by `dt` seconds with swept BSP + player collision.
   * Returns true if still in flight, false if it terminated on a player or solid wall.
   */
  private stepSingleProjectile(
    b: SimProjectile,
    dt: number,
    tickSplats: SplatEvent[],
    allowRewind: boolean,
  ): boolean {
    b.velocity[2] -= b.gravity * dt;

    if (b.dragPerSec > 0) {
      const dragScale = Math.exp(-b.dragPerSec * dt);
      b.velocity[0] *= dragScale;
      b.velocity[1] *= dragScale;
      b.velocity[2] *= dragScale;
    }

    // True velocity-orthogonal curve (zero world-X axis bias!)
    if (b.curveAmp > 0) {
      const vx = b.velocity[0];
      const vy = b.velocity[1];
      const vz = b.velocity[2];
      const vLen = Math.hypot(vx, vy, vz);
      if (vLen > 1) {
        const invV = 1 / vLen;
        const fx = vx * invV;
        const fy = vy * invV;
        const fz = vz * invV;
        const hLen = Math.hypot(fx, fy);
        let rx: number, ry: number, ux: number, uy: number, uz: number;
        if (hLen > 1e-4) {
          const invH = 1 / hLen;
          rx = fy * invH;
          ry = -fx * invH;
          ux = -fx * fz * invH;
          uy = -fy * fz * invH;
          uz = hLen;
        } else {
          rx = 1;
          ry = 0;
          ux = 0;
          uy = 1;
          uz = 0;
        }
        const ageSec = Math.max(0, (this.serverTimeMs - b.spawnTimeMs) * 0.001);
        const phase = b.curvePhase + ageSec * 7.5;
        const latAcc = Math.cos(phase) * b.curveAmp * b.curveDirH * dt;
        const vertAcc = Math.sin(phase) * b.curveAmp * 0.45 * b.curveDirV * dt;
        b.velocity[0] += rx * latAcc + ux * vertAcc;
        b.velocity[1] += ry * latAcc + uy * vertAcc;
        b.velocity[2] += uz * vertAcc;
      }
    }

    SCRATCH_NEXT_ORIGIN[0] = b.origin[0] + b.velocity[0] * dt;
    SCRATCH_NEXT_ORIGIN[1] = b.origin[1] + b.velocity[1] * dt;
    SCRATCH_NEXT_ORIGIN[2] = b.origin[2] + b.velocity[2] * dt;

    const worldTr = this.collider.traceRayInto(b.origin, SCRATCH_NEXT_ORIGIN, MASK_SHOT, SCRATCH_WORLD_TR);
    let bestFrac = worldTr.fraction;
    let hitPlayer: SimPlayer | null = null;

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
          bestFrac = t;
          hitPlayer = target;
        }
      }
    } else {
      for (let pi = 0; pi < players.length; pi++) {
        const target = players[pi];
        if (target.id === b.ownerId || !target.alive || target.team === b.team) continue;
        const maxs = target.pmove.ducked ? PLAYER_DUCK_MAXS : PLAYER_STAND_MAXS;
        const t = segmentVsAabb(b.origin, SCRATCH_NEXT_ORIGIN, target.pmove.origin, PLAYER_MINS, maxs, 6);
        if (t !== null && t < bestFrac) {
          bestFrac = t;
          hitPlayer = target;
        }
      }
    }

    if (hitPlayer) {
      const hitPos: Vec3 = [
        b.origin[0] + (SCRATCH_NEXT_ORIGIN[0] - b.origin[0]) * bestFrac,
        b.origin[1] + (SCRATCH_NEXT_ORIGIN[1] - b.origin[1]) * bestFrac,
        b.origin[2] + (SCRATCH_NEXT_ORIGIN[2] - b.origin[2]) * bestFrac,
      ];
      const vLen = Math.hypot(b.velocity[0], b.velocity[1], b.velocity[2]) || 1;
      const splat: SplatEvent = {
        id: this.nextSplatId++,
        origin: hitPos,
        normal: [-b.velocity[0] / vLen, -b.velocity[1] / vLen, -b.velocity[2] / vLen],
        color: b.color,
        radius: 16,
        hitPlayerId: hitPlayer.id,
        shooterId: b.ownerId,
      };
      tickSplats.push(splat);
      this.recordSplat(splat);

      const shooter = this.players.get(b.ownerId) ?? null;
      this.eliminatePlayer(hitPlayer, shooter, b.marker, b.fromGrenade ? 'grenade' : 'marker');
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
      }
      return false;
    }

    b.origin[0] = SCRATCH_NEXT_ORIGIN[0];
    b.origin[1] = SCRATCH_NEXT_ORIGIN[1];
    b.origin[2] = SCRATCH_NEXT_ORIGIN[2];
    return true;
  }

  resetRound(): void {
    this.projectiles.length = 0;
    this.grenades.length = 0;
    this.pendingGrenadeBursts.length = 0;
    this.smokeClouds.length = 0;
    this.dynamics.reset();
    this.resetFlags();
    this.resetPickups();
    for (let i = 0; i < this.playerList.length; i++) {
      const p = this.playerList[i];
      if (!p.manualSpectate) {
        this.spawnPlayer(p);
      }
    }
    for (let i = 0; i < this.playerList.length; i++) {
      const p = this.playerList[i];
      if (p.manualSpectate && p.spectateMode === 'chase') {
        this.assignAutoSpectate(p);
      }
    }
  }

  step(): { tickSplats: SplatEvent[]; tickGrenadeEvents: GrenadeEvent[]; tickShotEvents: ShotEvent[] } {
    this.tick++;
    this.serverTimeMs = Math.round(this.tick * SIM_DT * 1000);
    const tickSplats: SplatEvent[] = [];
    const tickGrenadeEvents: GrenadeEvent[] = [];
    const tickShotEvents: ShotEvent[] = [];

    // Round / Match intermission handling
    if (this.roundState === 'intermission') {
      if (this.matchOver) {
        if (this.voteState) {
          this.voteState.remainingMs = Math.max(0, this.voteEndMs - this.serverTimeMs);
          this.voteState.humanCount = this.countHumans();
          if (this.serverTimeMs >= this.voteEndMs && !this.pendingMapRotation) {
            this.finalizeIntermissionVote();
          }
        }
        return { tickSplats, tickGrenadeEvents, tickShotEvents };
      }
      if (this.serverTimeMs >= this.roundEndMs) {
        this.roundState = 'active';
        this.roundNumber++;
        this.resetRound();
        this.pushAnnouncement(`Round ${this.roundNumber} — GO!`, 'neutral', { kind: 'round' });
      }
      return { tickSplats, tickGrenadeEvents, tickShotEvents };
    }

    // Track match clock & time limit
    this.matchElapsedMs += SIM_DT * 1000;
    const timeLimitSec = getEffectiveTimeLimitSec(this.settings);
    if (timeLimitSec > 0 && this.matchElapsedMs >= timeLimitSec * 1000) {
      this.triggerMatchIntermission('Time limit reached!');
      return { tickSplats, tickGrenadeEvents, tickShotEvents };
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
    const minVoidZ = this.map.bounds.mins[2] - 256;
    const pmoveCfg = PHYSICS_PRESETS[this.settings.physicsPreset];
    const ruleset = this.getRuleset();
    const recordHistory = this.settings.lagCompMode === 'rewind';
    const hasDynamics = this.dynamics.hasDynamicEntities;

    let activePlats: readonly PlatColliderBox[] | undefined;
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
      for (let i = 0; i < players.length; i++) {
        const p = players[i];
        if (p.alive) {
          p.pmove.onGround = p.dynRef.onGround;
        }
      }
      activePlats = this.dynamics.getActivePlatBoxes();
    }

    // 1. Move all players (recording lag-comp history ONLY when opt-in 'rewind' mode is active!)
    for (let i = 0; i < players.length; i++) {
      const p = players[i];
      if (!p.alive) {
        if (
          (this.mode === 'ctf' || this.mode === 'instagib') &&
          !p.manualSpectate &&
          p.respawnAtMs > 0 &&
          this.serverTimeMs >= p.respawnAtMs
        ) {
          this.spawnPlayer(p);
          continue;
        }
        if (p.respawnAtMs === 0) {
          if (p.spectateMode === 'none' && !p.manualSpectate && this.isEliminationStyleMode()) {
            this.assignAutoSpectate(p);
          }
          if (p.firing && !p.prevFireHeld) {
            this.cycleSpectate(p.id, 1);
          }
          if (p.pendingInput.jump && !p.prevJumpHeld) {
            this.setSpectateMode(p.id, p.spectateMode === 'chase' ? 'free' : 'chase');
          }
        }
        p.prevFireHeld = p.firing;
        p.prevJumpHeld = p.pendingInput.jump;
        continue;
      }

      p.prevFireHeld = p.firing;
      p.prevJumpHeld = p.pendingInput.jump;

      if (ruleset.gunOverheat && p.gunHeat > 0) {
        p.gunHeat = Math.max(0, p.gunHeat - 40 * SIM_DT);
      }

      stepPmove(this.collider, p.pmove, p.pendingInput, SIM_DT, pmoveCfg, activePlats);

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
      this.tryFireMarker(p, tickSplats, tickShotEvents);
      this.tryThrowGrenade(p);
      this.tryThrowSmoke(p);
    }

    // 2. Step bouncing paint/smoke grenades, scheduled burst waves, and active smoke clouds
    if (this.grenades.length > 0) {
      this.stepGrenades(tickSplats, tickGrenadeEvents);
    }
    if (this.pendingGrenadeBursts.length > 0) {
      this.stepPendingGrenadeBursts();
    }
    if (this.smokeClouds.length > 0) {
      this.stepSmokeClouds();
    }

    // 3. Step ballistic paintballs with swept world + authoritative real-time (or bounded rewind) hitreg
    const projs = this.projectiles;
    for (let i = projs.length - 1; i >= 0; i--) {
      const b = projs[i];
      if (this.serverTimeMs >= b.expiresAtMs || !this.stepSingleProjectile(b, SIM_DT, tickSplats, true)) {
        const last = projs.length - 1;
        if (i !== last) projs[i] = projs[last];
        projs.pop();
      }
    }

    // 4. Authentic DP2 map-placed pickups (O(1) spatial grid)
    this.updatePickups();

    // 5. CTF flag interactions & base captures / Elimination & Duel win checks
    if (!this.matchOver) {
      if (this.mode === 'ctf') {
        this.updateFlags();
      } else if (this.mode === 'elim' || this.mode === 'duel') {
        this.checkEliminationRound();
      }
    }

    return { tickSplats, tickGrenadeEvents, tickShotEvents };
  }

  private recordSplat(splat: SplatEvent): void {
    this.recentSplats.push(splat);
    if (this.recentSplats.length > 64) this.recentSplats.shift();
  }

  private eliminatePlayer(
    victim: SimPlayer,
    killer: SimPlayer | null,
    marker: MarkerId,
    cause: 'marker' | 'grenade' = 'marker',
  ): void {
    if (!victim.alive) return;
    victim.alive = false;
    victim.dynRef.alive = false;
    victim.deaths++;
    victim.respawnAtMs =
      this.mode === 'ctf'
        ? this.serverTimeMs + this.getRuleset().ctfRespawnMs
        : this.mode === 'instagib'
          ? this.serverTimeMs + INSTAGIB_RESPAWN_MS
          : 0;
    this.dropCarriedFlag(victim);
    this.retargetSpectatorsOf(victim.id);
    if (victim.respawnAtMs === 0) {
      this.assignAutoSpectate(victim);
    }

    if (killer && killer.id !== victim.id) {
      killer.kills++;
      killer.gunHeat = 0; // Authentic DP2 v1.831 kill heat reset
      if (this.mode === 'instagib' && killer.team !== victim.team) {
        this.scores[killer.team]++;
      }
      this.recentKills.push({
        id: this.nextEventId++,
        killerName: killer.name,
        killerTeam: killer.team,
        victimName: victim.name,
        victimTeam: victim.team,
        marker,
        cause,
        timestampMs: this.serverTimeMs,
      });
      if (this.recentKills.length > 8) this.recentKills.shift();
      if (this.mode === 'instagib' && !this.matchOver) {
        this.checkMatchEnd();
      }
    }
    this.metaVersion++;
  }

  private updateFlags(): void {
    const players = this.playerList;
    for (let fi = 0; fi < this.flags.length; fi++) {
      const fl = this.flags[fi];
      if (fl.state === 'carried' && fl.carrierId) {
        const carrier = this.players.get(fl.carrierId);
        if (!carrier || !carrier.alive) {
          fl.state = 'dropped';
          fl.carrierId = null;
          fl.droppedAtMs = this.serverTimeMs;
          continue;
        }
        fl.origin[0] = carrier.pmove.origin[0];
        fl.origin[1] = carrier.pmove.origin[1];
        fl.origin[2] = carrier.pmove.origin[2] + 34;

        // Check capture inside carrier's team base zone
        const homeBase = this.baseByTeam[carrier.team];
        if (homeBase && pointInBox(carrier.pmove.origin, homeBase.mins, homeBase.maxs, 48)) {
          this.scores[carrier.team]++;
          carrier.captures++;
          carrier.carryingFlagId = null;
          fl.state = 'home';
          fl.carrierId = null;
          fl.origin[0] = fl.homeOrigin[0];
          fl.origin[1] = fl.homeOrigin[1];
          fl.origin[2] = fl.homeOrigin[2];
          const teamName = this.map.teamColors[carrier.team].toUpperCase();
          this.pushAnnouncement(
            `${carrier.name} captured the flag for ${teamName}! (${this.scores[1]} - ${this.scores[2]})`,
            this.map.teamColors[carrier.team],
            { kind: 'flag', flagAction: 'capture', actorId: carrier.id },
          );
          if (this.checkMatchEnd()) return;
        }
        continue;
      }

      // Auto-return dropped flags after 18 seconds
      if (fl.state === 'dropped' && this.serverTimeMs - fl.droppedAtMs > 18000) {
        fl.state = 'home';
        fl.origin[0] = fl.homeOrigin[0];
        fl.origin[1] = fl.homeOrigin[1];
        fl.origin[2] = fl.homeOrigin[2];
        this.pushAnnouncement('Flag returned to base!', 'neutral', { kind: 'flag', flagAction: 'return' });
      }

      // Check pickup / friendly return
      for (let pi = 0; pi < players.length; pi++) {
        const p = players[pi];
        if (!p.alive) continue;
        if (distSq3(p.pmove.origin, fl.origin) > 64 * 64) continue;

        if (fl.team === p.team) {
          // Touch own dropped flag -> instant return
          if (fl.state === 'dropped') {
            fl.state = 'home';
            fl.origin[0] = fl.homeOrigin[0];
            fl.origin[1] = fl.homeOrigin[1];
            fl.origin[2] = fl.homeOrigin[2];
            this.pushAnnouncement(
              `${p.name} returned the ${this.map.teamColors[p.team].toUpperCase()} flag!`,
              this.map.teamColors[p.team],
              { kind: 'flag', flagAction: 'return', actorId: p.id },
            );
          }
        } else if (!p.carryingFlagId) {
          // Grab enemy or neutral center flag!
          fl.state = 'carried';
          fl.carrierId = p.id;
          p.carryingFlagId = fl.id;
          this.pushAnnouncement(`${p.name} grabbed the flag!`, this.map.teamColors[p.team], {
            kind: 'flag',
            flagAction: 'grab',
            actorId: p.id,
          });
          break;
        }
      }
    }
  }

  private checkEliminationRound(): void {
    let alive1 = 0;
    let alive2 = 0;
    let total1 = 0;
    let total2 = 0;
    for (let i = 0; i < this.playerList.length; i++) {
      const p = this.playerList[i];
      if (p.manualSpectate) continue;
      if (p.team === 1) {
        total1++;
        if (p.alive) alive1++;
      } else {
        total2++;
        if (p.alive) alive2++;
      }
    }
    if (total1 === 0 || total2 === 0) return;
    if (alive1 === 0 || alive2 === 0) {
      if (alive1 > 0) {
        this.scores[1]++;
        this.pushAnnouncement(
          `${this.map.teamColors[1].toUpperCase()} wins Round ${this.roundNumber}!`,
          this.map.teamColors[1],
          { kind: 'round' },
        );
      } else if (alive2 > 0) {
        this.scores[2]++;
        this.pushAnnouncement(
          `${this.map.teamColors[2].toUpperCase()} wins Round ${this.roundNumber}!`,
          this.map.teamColors[2],
          { kind: 'round' },
        );
      } else {
        this.pushAnnouncement(`Round ${this.roundNumber} Draw!`, 'neutral', { kind: 'round' });
      }
      if (this.checkMatchEnd()) return;
      this.roundState = 'intermission';
      this.roundEndMs =
        this.serverTimeMs +
        (this.mode === 'duel' ? DUEL_INTERMISSION_MS : this.getRuleset().elimIntermissionMs);
    }
  }

  private checkMatchEnd(): boolean {
    if (this.matchOver) return true;
    const scoreLimit = getEffectiveScoreLimit(this.mode, this.settings);
    if (scoreLimit <= 0) return false;
    if (this.scores[1] >= scoreLimit || this.scores[2] >= scoreLimit) {
      const winTeam: 1 | 2 = this.scores[1] >= this.scores[2] ? 1 : 2;
      const winColor = this.map.teamColors[winTeam].toUpperCase();
      this.triggerMatchIntermission(
        `${winColor} wins the match (${this.scores[1]} - ${this.scores[2]})!`,
      );
      return true;
    }
    return false;
  }

  private buildIntermissionCandidates(): VoteCandidate[] {
    const current = this.map.name.toLowerCase();
    const seen = new Set<string>([current]);
    const candidates: VoteCandidate[] = [];

    for (let i = 0; i < this.mapPool.length && candidates.length < 4; i++) {
      const m = this.mapPool[i];
      const key = m.name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push({ mapName: m.name, title: m.title, votes: 0 });
    }

    for (let i = 0; i < FALLBACK_VOTE_MAPS.length && candidates.length < 4; i++) {
      const m = FALLBACK_VOTE_MAPS[i];
      const key = m.name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push({ mapName: m.name, title: m.title, votes: 0 });
    }

    return candidates;
  }

  private triggerMatchIntermission(reason: string): void {
    if (this.matchOver) return;
    this.matchOver = true;
    this.roundState = 'intermission';
    this.roundEndMs = this.serverTimeMs + INTERMISSION_VOTE_MS;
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
    const accent: TeamColor | 'neutral' =
      this.scores[1] > this.scores[2]
        ? this.map.teamColors[1]
        : this.scores[2] > this.scores[1]
          ? this.map.teamColors[2]
          : 'neutral';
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
    if (!this.voteState) return false;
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
      scores: { ...this.scores },
      teamColors: { ...this.map.teamColors },
      roundNumber: this.roundNumber,
      roundState: this.roundState,
      tick: this.tick,
      joinQuery: `?room=${encodeURIComponent(this.roomId)}&map=${encodeURIComponent(this.map.name)}`,
      humans,
      settings: { ...this.settings },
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
        hopperMax: p.hopperMax,
        kills: p.kills,
        deaths: p.deaths,
        captures: p.captures,
        pingMs: p.pingMs,
      });
    }
    const plats = this.dynamics.hasDynamicEntities ? this.dynamics.getPlatSnapshots() : [];
    return {
      type: 'meta' as const,
      roomId: this.roomId,
      mapName: this.map.name,
      mapTitle: this.map.title,
      mode: this.mode,
      teamColors: { ...this.map.teamColors },
      settings: { ...this.settings },
      flagIds: this.flags.map((f) => f.id),
      platIds: plats.length > 0 ? plats.map((pl) => pl.id) : undefined,
      roster,
      kills: this.recentKills.slice(-5),
      announcements: this.recentAnnouncements.slice(-3),
      rooms,
      pickupMask: this.pickupMask.slice(),
      matchOver: this.matchOver,
      voteState: this.cloneVoteState(),
    };
  }

  buildSnapshot(
    rooms: RoomSummary[],
    tickSplats: SplatEvent[],
    tickGrenadeEvents: GrenadeEvent[] = [],
    tickShotEvents: ShotEvent[] = [],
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
        grenades: p.grenades,
        smokeGrenades: p.smokeGrenades,
        spectateMode: p.spectateMode,
        spectateTargetId: p.spectateTargetId,
        kills: p.kills,
        deaths: p.deaths,
        captures: p.captures,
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

    const plats = this.dynamics.hasDynamicEntities ? this.dynamics.getPlatSnapshots() : [];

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
      scores: { ...this.scores },
      teamColors: { ...this.map.teamColors },
      players,
      projectiles,
      flags,
      splats: tickSplats,
      grenadeEvents: tickGrenadeEvents,
      smokeClouds,
      plats,
      shotEvents: tickShotEvents,
      matchOver: this.matchOver,
      voteState: this.cloneVoteState(),
      kills: this.recentKills.slice(-5),
      announcements: this.recentAnnouncements.slice(-3),
      rooms,
      pickupMask: this.pickupMask.slice(),
      settings: { ...this.settings },
    };
  }
}
