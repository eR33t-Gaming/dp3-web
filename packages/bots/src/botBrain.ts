import {
  BspCollider,
  BspMapData,
  CONTENTS_LADDER,
  MASK_PLAYERSOLID,
  MASK_SHOT,
  TeamId,
  Vec3,
  createTraceResult,
} from '@dp3/bsp';
import {
  BARREL_PROFILES,
  BARREL_RANK,
  DUCK_EYE_Z,
  DoorSnapshot,
  MARKER_PROFILES,
  MARKER_RANK,
  MatchWorld,
  PLAYER_DUCK_MAXS,
  PLAYER_MINS,
  PLAYER_STAND_MAXS,
  SimPlayer,
  STAND_EYE_Z,
  normalizeBarrelId,
  normalizeHopperCapacity,
  normalizeMarkerId,
} from '@dp3/sim';
import {
  BotRole,
  BotTacticalSnapshot,
  BunkerSnapInput,
  BunkerSnapOutput,
  BunkerSnapState,
  EndgameUrgencyOutput,
  EscortGoalOutput,
  FriendlySeparationOutput,
  HumanAimSpreadOutput,
  HumanFlagYieldOutput,
  OPENING_ROLLOUT_DURATION_MS,
  OpenBurstState,
  RolloutTargetKind,
  StrafeRolloutOutput,
  assignDynamicTeamRoles,
  computeEscortGoalInto,
  computeFriendlySeparationInto,
  computeHumanAimSpreadInto,
  computeHumanReactionMs,
  computeStrafeJumpRolloutInto,
  evaluateEndgameUrgencyInto,
  evaluateHumanFlagYieldInto,
  evaluateSuppressionEconomy,
  findRolloutPowerPickupInto,
  isScrimOrMatchStandDown,
  updateBunkerPeekAndSnapInto,
  updateOpenBurstCadenceInto,
} from './tacticalBehaviors.js';
import {
  ModeRuntimeState,
  PongShotPlanOutput,
  Wave6BotDiagnostics,
  Wave6GoalContext,
  Wave6GoalOutput,
  Wave6ModeKind,
  Wave6TacticalRole,
  chooseWave6ModeGoalInto,
  evaluatePongOrbShotInto,
  getPreparedTeamBotCount,
  getPreparedTeamOrd,
  getWave6ModeKind,
  isPreparedPongSweeper,
  prepareWave6TeamFrame,
  readWave6ModeState,
} from './modeBehaviors.js';

// Zero-allocation module-level scratch structures (single-threaded synchronous server tick)
const TR_A = createTraceResult();
const TR_B = createTraceResult();
const TR_C = createTraceResult();
const TR_LOS = createTraceResult();

const SCRATCH_P0: Vec3 = [0, 0, 0];
const SCRATCH_P1: Vec3 = [0, 0, 0];
const SCRATCH_P2: Vec3 = [0, 0, 0];
const SCRATCH_GOAL: Vec3 = [0, 0, 0];
const SCRATCH_EYE_A: Vec3 = [0, 0, 0];
const SCRATCH_EYE_B: Vec3 = [0, 0, 0];

const SCRATCH_STRAFE_OUT: StrafeRolloutOutput = {
  forward: 0,
  right: 0,
  wantJump: false,
  nextAirStrafeSign: 1,
};

const SCRATCH_SNAP_IN: BunkerSnapInput = {
  now: 0,
  tick: 0,
  slot: 0,
  mode: 'ctf',
  isClutch: false,
  markerId: 'autococker',
  nearCover: 0,
  coverPeekX: 0,
  coverPeekY: 0,
  targetDistSq: 0,
  lookYaw: 0,
  baseForward: 0,
  baseRight: 0,
  speed2d: 0,
  onGround: true,
  carryingFlag: false,
  noAir: false,
  muzzleClear: true,
  shotsFiredSinceLastTick: 0,
};

const SCRATCH_SNAP_OUT: BunkerSnapOutput = {
  forward: 0,
  right: 0,
  wantCrouch: false,
  wantJump: false,
  allowFire: true,
  triggerSlide: false,
};

const SCRATCH_ESCORT_OUT: EscortGoalOutput = {
  goalX: 0,
  goalY: 0,
  goalZ: 0,
  screeningThreat: false,
  priorityThreatId: null,
};

const SCRATCH_WAVE6_GOAL: Wave6GoalOutput = {
  handled: false,
  modeRole: null,
  goalX: 0,
  goalY: 0,
  goalZ: 0,
  preferredLane: 99,
  repathIntervalMs: 850,
  priorityEnemyId: null,
  grenadeTargetActive: false,
  grenadeTargetX: 0,
  grenadeTargetY: 0,
  grenadeTargetZ: 0,
  smokeTargetActive: false,
  smokeTargetX: 0,
  smokeTargetY: 0,
  smokeTargetZ: 0,
};

const SCRATCH_PONG_SHOT: PongShotPlanOutput = {
  shootOrb: false,
  aimX: 0,
  aimY: 0,
  aimZ: 0,
  pushAlignment: -1,
  distToOrb: Infinity,
};

const SCRATCH_AIM_SPREAD: HumanAimSpreadOutput = {
  yawAmplitude: 0.048,
  pitchAmplitude: 0.032,
  leadJitterScale: 1,
};

const SCRATCH_SEP_OUT: FriendlySeparationOutput = {
  sepForward: 0,
  sepRight: 0,
  active: false,
  neighborCount: 0,
  humanCrosshairYield: false,
};

const SCRATCH_ENDGAME: EndgameUrgencyOutput = {
  active: false,
  remainingMs: 0,
  teamScore: 0,
  bestEnemyScore: 0,
  scoreDeficit: 0,
};

const SCRATCH_FLAG_YIELD: HumanFlagYieldOutput = {
  shouldYield: false,
  humanId: null,
  goalX: 0,
  goalY: 0,
  goalZ: 0,
  priorityThreatId: null,
};

const STUCK_WINDOW_MS = 800;
const STUCK_DISP_MIN_U = 24;

const EDGE_JUMP = 1;
const EDGE_CROUCH = 2;
const EDGE_DROP = 4;
const EDGE_LADDER = 8;

const MAX_NAV_NODES = 2400;
const MAX_PATH_LEN = 192;
const DEG2RAD = Math.PI / 180;
const Q2_GRAVITY = 800;

const FLOOD_DIRS: readonly [number, number][] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [0.70710678, 0.70710678],
  [-0.70710678, 0.70710678],
  [0.70710678, -0.70710678],
  [-0.70710678, -0.70710678],
];

const SEED_OFFSETS: readonly [number, number, number][] = [
  [0, 0, 4],
  [0, 0, 18],
  [0, 0, 34],
  [26, 0, 8],
  [-26, 0, 8],
  [0, 26, 8],
  [0, -26, 8],
  [24, 24, 8],
  [-24, 24, 8],
  [24, -24, 8],
  [-24, -24, 8],
];

const COVER_RAY_DIRS: readonly [number, number][] = [
  [1, 0],
  [0.70710678, 0.70710678],
  [0, 1],
  [-0.70710678, 0.70710678],
  [-1, 0],
  [-0.70710678, -0.70710678],
  [0, -1],
  [0.70710678, -0.70710678],
];

const ALL_TEAMS: readonly TeamId[] = [1, 2, 3, 4];
const EMPTY_DOORS: readonly DoorSnapshot[] = [];

/**
 * Zero-allocation 3D segment-vs-AABB slab hit test.
 * Returns earliest intersection fraction in [0..1], or -1 on miss.
 */
function segmentHitsAabb(
  sx: number,
  sy: number,
  sz: number,
  ex: number,
  ey: number,
  ez: number,
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
): number {
  let tmin = 0;
  let tmax = 1;

  const dx = ex - sx;
  if (dx > -1e-6 && dx < 1e-6) {
    if (sx < minX || sx > maxX) return -1;
  } else {
    const inv = 1 / dx;
    let t1 = (minX - sx) * inv;
    let t2 = (maxX - sx) * inv;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
    }
    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return -1;
  }

  const dy = ey - sy;
  if (dy > -1e-6 && dy < 1e-6) {
    if (sy < minY || sy > maxY) return -1;
  } else {
    const inv = 1 / dy;
    let t1 = (minY - sy) * inv;
    let t2 = (maxY - sy) * inv;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
    }
    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return -1;
  }

  const dz = ez - sz;
  if (dz > -1e-6 && dz < 1e-6) {
    if (sz < minZ || sz > maxZ) return -1;
  } else {
    const inv = 1 / dz;
    let t1 = (minZ - sz) * inv;
    let t2 = (maxZ - sz) * inv;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
    }
    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return -1;
  }

  return tmin;
}

// Share immutable navgraph & A* workspace across rooms on the same cached BspMapData
const NAV_GRAPH_CACHE = new WeakMap<BspMapData, BspNavGraph>();

export interface NavNode {
  id: number;
  pos: Vec3;
  neighbors: number[];
}

interface RawEdge {
  to: number;
  cost: number;
  flags: number;
}

export class BspNavGraph {
  readonly nodes: NavNode[] = [];
  readonly cellSize: number;
  private readonly collider: BspCollider;

  // Flat SoA node attributes for cache-local zero-GC A* & tactical queries
  nodeX = new Float32Array(0);
  nodeY = new Float32Array(0);
  nodeZ = new Float32Array(0);
  coverScore = new Uint8Array(0);
  coverPeekX = new Float32Array(0);
  coverPeekY = new Float32Array(0);
  lane = new Int8Array(0); // -1 left, 0 mid, +1 right
  progress = new Float32Array(0); // 0 near team 1 -> 0.5 mid -> 1 near team 2
  componentId = new Int32Array(0);
  mainComponent = 0;

  // CSR directed adjacency graph
  private edgeStart = new Int32Array(1);
  private edgeTo = new Int32Array(0);
  private edgeCost = new Float32Array(0);
  private edgeFlags = new Uint8Array(0);

  // 2D spatial lookup grid for O(1) nearestNode()
  private gridMinX = 0;
  private gridMinY = 0;
  private gridW = 1;
  private gridH = 1;
  private gridCell = 128;
  private gridStart = new Int32Array(2);
  private gridNodes = new Int32Array(0);

  // Reusable O(1)-reset binary-heap A* typed arrays (zero per-query GC!)
  private seenStamp = new Int32Array(0);
  private closedStamp = new Int32Array(0);
  private cameFrom = new Int32Array(0);
  private cameFlags = new Uint8Array(0);
  private gScore = new Float32Array(0);
  private fScore = new Float32Array(0);
  private openHeap = new Int32Array(0);
  private searchStamp = 0;

  // Precomputed tactical node indices per lane/zone (supports both 2-team & 4-team maps!)
  readonly activeTeamCount: 2 | 4;
  readonly midfieldByLane: { [-1]: number[]; 0: number[]; 1: number[] } = { [-1]: [], 0: [], 1: [] };
  readonly defenseNodes: Record<TeamId, number[]> = { 1: [], 2: [], 3: [], 4: [] };
  readonly highGroundNodes: number[] = [];
  readonly teamAnchors: Record<TeamId, Vec3> = {
    1: [0, 0, 32],
    2: [0, 0, 32],
    3: [0, 0, 32],
    4: [0, 0, 32],
  };
  readonly axisXY: [number, number] = [1, 0];

  constructor(map: BspMapData, collider: BspCollider) {
    this.collider = collider;
    let hasFourTeams = map.activeTeamCount === 4;
    if (!hasFourTeams) {
      for (let i = 0; i < map.spawns.length && !hasFourTeams; i++) {
        if (map.spawns[i].team === 3 || map.spawns[i].team === 4) hasFourTeams = true;
      }
      for (let i = 0; i < map.flags.length && !hasFourTeams; i++) {
        if (map.flags[i].team === 3 || map.flags[i].team === 4) hasFourTeams = true;
      }
      for (let i = 0; i < map.bases.length && !hasFourTeams; i++) {
        if (map.bases[i].team === 3 || map.bases[i].team === 4) hasFourTeams = true;
      }
    }
    this.activeTeamCount = hasFourTeams ? 4 : 2;
    const [minX, minY] = map.bounds.mins;
    const [maxX, maxY] = map.bounds.maxs;
    const spanX = Math.max(256, maxX - minX);
    const spanY = Math.max(256, maxY - minY);
    const maxSpan = Math.max(512, spanX, spanY);
    const areaSpan = Math.sqrt(spanX * spanY);
    this.cellSize =
      areaSpan > 4800 ? 112 : areaSpan > 3500 ? 104 : maxSpan > 3000 ? 88 : 80;
    this.build(map, collider);
  }

  private groundPoint(
    x: number,
    y: number,
    z: number,
    collider: BspCollider,
    dropDist: number,
    out: Vec3,
  ): boolean {
    SCRATCH_P0[0] = x;
    SCRATCH_P0[1] = y;
    SCRATCH_P0[2] = z;
    SCRATCH_P1[0] = x;
    SCRATCH_P1[1] = y;
    SCRATCH_P1[2] = z - dropDist;
    const tr = collider.traceBoxInto(PLAYER_MINS, PLAYER_STAND_MAXS, SCRATCH_P0, SCRATCH_P1, MASK_PLAYERSOLID, TR_A);
    if (tr.hit && !tr.startsolid && tr.planeNormal[2] >= 0.7) {
      out[0] = tr.endpos[0];
      out[1] = tr.endpos[1];
      out[2] = tr.endpos[2] + 2;
      return true;
    }
    // Retry ducked box for low-ceiling spawns/flags/tunnels
    const trDuck = collider.traceBoxInto(PLAYER_MINS, PLAYER_DUCK_MAXS, SCRATCH_P0, SCRATCH_P1, MASK_PLAYERSOLID, TR_A);
    if (trDuck.hit && !trDuck.startsolid && trDuck.planeNormal[2] >= 0.7) {
      out[0] = trDuck.endpos[0];
      out[1] = trDuck.endpos[1];
      out[2] = trDuck.endpos[2] + 2;
      return true;
    }
    return false;
  }

  private trySubStep(
    fx: number,
    fy: number,
    fz: number,
    toX: number,
    toY: number,
    collider: BspCollider,
    outPos: Vec3,
  ): number {
    // Physics-faithful single substep:
    //  mode 0: standard walk/stair/gentle slope (PM_STEPSIZE = 18u -> lift 20u)
    //  mode 1: reliable jump / steep ramp (PM_JUMPVELOCITY = 270 -> apex 45.5u -> lift 45u)
    //  mode 2: crouch tunnel / low ceiling (PLAYER_DUCK_MAXS, lift 20u)
    // Keeps vertical bunker walls & 56u+ walls non-traversable while 2 chained substeps
    // cleanly climb continuous 40-45 deg DP2 snow/castle ramps & stair entries!
    for (let mode = 0; mode < 3; mode++) {
      const maxs = mode === 2 ? PLAYER_DUCK_MAXS : PLAYER_STAND_MAXS;
      const lift = mode === 1 ? 45 : 20;

      SCRATCH_P0[0] = fx;
      SCRATCH_P0[1] = fy;
      SCRATCH_P0[2] = fz;
      SCRATCH_P1[0] = fx;
      SCRATCH_P1[1] = fy;
      SCRATCH_P1[2] = fz + lift;
      const upTr = collider.traceBoxInto(PLAYER_MINS, maxs, SCRATCH_P0, SCRATCH_P1, MASK_PLAYERSOLID, TR_A);
      if (upTr.allsolid) continue;
      const topZ = upTr.endpos[2];

      SCRATCH_P0[0] = fx;
      SCRATCH_P0[1] = fy;
      SCRATCH_P0[2] = topZ;
      SCRATCH_P1[0] = toX;
      SCRATCH_P1[1] = toY;
      SCRATCH_P1[2] = topZ;
      const across = collider.traceBoxInto(PLAYER_MINS, maxs, SCRATCH_P0, SCRATCH_P1, MASK_PLAYERSOLID, TR_B);
      if (across.fraction < 0.94 || across.startsolid) continue;

      SCRATCH_P0[0] = toX;
      SCRATCH_P0[1] = toY;
      SCRATCH_P0[2] = topZ;
      SCRATCH_P1[0] = toX;
      SCRATCH_P1[1] = toY;
      SCRATCH_P1[2] = topZ - 520;
      const down = collider.traceBoxInto(PLAYER_MINS, maxs, SCRATCH_P0, SCRATCH_P1, MASK_PLAYERSOLID, TR_C);
      if (!down.hit || down.startsolid || down.planeNormal[2] < 0.7) continue;

      const landZ = down.endpos[2] + 2;
      const dz = landZ - fz;
      if (dz > 46) continue;

      outPos[0] = down.endpos[0];
      outPos[1] = down.endpos[1];
      outPos[2] = landZ;

      let flags = 0;
      if (mode === 2) flags |= EDGE_CROUCH;
      if (mode === 1 && dz > 18) flags |= EDGE_JUMP;
      if (dz < -72) flags |= EDGE_DROP;
      return flags;
    }
    return -1;
  }

  private tryWalkStep(
    from: Vec3,
    toX: number,
    toY: number,
    collider: BspCollider,
    outPos: Vec3,
  ): number {
    // Returns -1 if blocked, otherwise edgeFlags (>= 0)
    const fx = from[0];
    const fy = from[1];
    const fz = from[2];

    // Fast path: flat walk or low single-jump step directly across cell
    const directFlags = this.trySubStep(fx, fy, fz, toX, toY, collider, outPos);
    if (directFlags >= 0) return directFlags;

    // 2-substep ramp/stair probe (climbs continuous 35-45 deg DP2 snow/castle ramps cleanly
    // while still rejecting 56u+ vertical bunker walls!)
    const midX = (fx + toX) * 0.5;
    const midY = (fy + toY) * 0.5;
    const f1 = this.trySubStep(fx, fy, fz, midX, midY, collider, SCRATCH_P2);
    if (f1 >= 0) {
      const mx = SCRATCH_P2[0];
      const my = SCRATCH_P2[1];
      const mz = SCRATCH_P2[2];
      const f2 = this.trySubStep(mx, my, mz, toX, toY, collider, outPos);
      if (f2 >= 0) {
        return f1 | f2;
      }
    }

    // Ladder climb check (DP2 towers / upper decks, including tall midnight2 shafts)
    SCRATCH_P0[0] = fx;
    SCRATCH_P0[1] = fy;
    SCRATCH_P0[2] = fz + 8;
    SCRATCH_P1[0] = toX;
    SCRATCH_P1[1] = toY;
    SCRATCH_P1[2] = fz + 8;
    const lad = collider.traceBoxInto(PLAYER_MINS, PLAYER_STAND_MAXS, SCRATCH_P0, SCRATCH_P1, CONTENTS_LADDER, TR_A);
    if (lad.hit && (lad.contents & CONTENTS_LADDER) !== 0) {
      for (const climbH of [112, 224, 384]) {
        SCRATCH_P0[0] = fx;
        SCRATCH_P0[1] = fy;
        SCRATCH_P0[2] = fz;
        SCRATCH_P1[0] = fx;
        SCRATCH_P1[1] = fy;
        SCRATCH_P1[2] = fz + climbH;
        const up = collider.traceBoxInto(PLAYER_MINS, PLAYER_STAND_MAXS, SCRATCH_P0, SCRATCH_P1, MASK_PLAYERSOLID, TR_B);
        if (up.fraction < 0.85) continue;
        const topZ = up.endpos[2];
        SCRATCH_P0[0] = fx;
        SCRATCH_P0[1] = fy;
        SCRATCH_P0[2] = topZ;
        SCRATCH_P1[0] = toX;
        SCRATCH_P1[1] = toY;
        SCRATCH_P1[2] = topZ;
        const over = collider.traceBoxInto(PLAYER_MINS, PLAYER_STAND_MAXS, SCRATCH_P0, SCRATCH_P1, MASK_PLAYERSOLID, TR_C);
        if (over.fraction < 0.9) continue;
        if (this.groundPoint(toX, toY, topZ, collider, 84, outPos)) {
          return EDGE_LADDER | EDGE_JUMP;
        }
      }
    }

    return -1;
  }

  private build(map: BspMapData, collider: BspCollider): void {
    const cell = this.cellSize;
    const zBucket = 56;
    const cellToNode = new Map<string, number>();
    const rawAdj: RawEdge[][] = [];
    const bfsQueue: number[] = [];

    const makeKey = (x: number, y: number, z: number): string =>
      `${Math.round(x / cell)},${Math.round(y / cell)},${Math.round(z / zBucket)}`;

    const addOrGetNode = (pos: Vec3, forceNew = false): number => {
      const key = makeKey(pos[0], pos[1], pos[2]);
      const existing = cellToNode.get(key);
      if (existing !== undefined && !forceNew) return existing;
      if (this.nodes.length >= MAX_NAV_NODES) return existing ?? -1;
      const id = this.nodes.length;
      this.nodes.push({ id, pos: [pos[0], pos[1], pos[2]], neighbors: [] });
      rawAdj.push([]);
      if (existing === undefined) cellToNode.set(key, id);
      bfsQueue.push(id);
      return id;
    };

    const addEdge = (fromId: number, toId: number, flags: number, overrideCost?: number): void => {
      if (fromId === toId || fromId < 0 || toId < 0) return;
      const list = rawAdj[fromId];
      for (let i = 0; i < list.length; i++) {
        if (list[i].to === toId) {
          // Prefer non-jump / non-crouch clean edges if discovered later
          if ((flags & (EDGE_JUMP | EDGE_CROUCH)) === 0) list[i].flags = flags;
          if (overrideCost !== undefined && overrideCost < list[i].cost) list[i].cost = overrideCost;
          return;
        }
      }
      const a = this.nodes[fromId].pos;
      const b = this.nodes[toId].pos;
      const dist = Math.hypot(b[0] - a[0], b[1] - a[1], (b[2] - a[2]) * 1.15);
      const penalty =
        (flags & EDGE_LADDER ? 1.65 : 1.0) *
        (flags & EDGE_CROUCH ? 1.85 : 1.0) *
        (flags & EDGE_JUMP ? 2.4 : 1.0);
      list.push({ to: toId, cost: overrideCost ?? dist * penalty, flags });
      this.nodes[fromId].neighbors.push(toId);
    };

    const seedEntity = (origin: Vec3): number => {
      for (let i = 0; i < SEED_OFFSETS.length; i++) {
        const off = SEED_OFFSETS[i];
        if (this.groundPoint(origin[0] + off[0], origin[1] + off[1], origin[2] + off[2], collider, 192, SCRATCH_P2)) {
          return addOrGetNode(SCRATCH_P2);
        }
      }
      return -1;
    };

    // Identify sealed spectator/elimination jail spawns (`jail: "1"`, e.g. midnight / midnight2 y < -800)
    // so the playable nav graph never wastes hundreds of nodes flooding sealed spectator boxes!
    const jailOrigins: Vec3[] = [];
    let jMinX = Infinity;
    let jMaxX = -Infinity;
    let jMinY = Infinity;
    let jMaxY = -Infinity;
    let jMinZ = Infinity;
    let jMaxZ = -Infinity;
    for (let i = 0; i < map.entities.length; i++) {
      const e = map.entities[i];
      if (e.origin && e.properties.jail === '1') {
        jailOrigins.push(e.origin);
        if (e.origin[0] < jMinX) jMinX = e.origin[0];
        if (e.origin[0] > jMaxX) jMaxX = e.origin[0];
        if (e.origin[1] < jMinY) jMinY = e.origin[1];
        if (e.origin[1] > jMaxY) jMaxY = e.origin[1];
        if (e.origin[2] < jMinZ) jMinZ = e.origin[2];
        if (e.origin[2] > jMaxZ) jMaxZ = e.origin[2];
      }
    }
    const isJailOrigin = (o: Vec3): boolean => {
      for (let i = 0; i < jailOrigins.length; i++) {
        const j = jailOrigins[i];
        if (Math.abs(o[0] - j[0]) < 8 && Math.abs(o[1] - j[1]) < 8 && Math.abs(o[2] - j[2]) < 24) {
          return true;
        }
      }
      return false;
    };

    // 1. Seed balanced wavefront from BOTH teams' playable spawns, flags, bases, and sampled pickups
    const objectiveAnchors: Vec3[] = [
      ...map.flags.map((f) => f.origin),
      ...map.bases.map((b) => b.center),
    ];
    if (objectiveAnchors.length === 0) {
      for (let i = 0; i < map.spawns.length; i++) {
        const so = map.spawns[i].origin;
        if (
          !isJailOrigin(so) &&
          (jailOrigins.length === 0 ||
            so[0] < jMinX - 128 || so[0] > jMaxX + 128 ||
            so[1] < jMinY - 128 || so[1] > jMaxY + 128 ||
            so[2] < jMinZ - 128 || so[2] > jMaxZ + 128)
        ) {
          objectiveAnchors.push(so);
        }
      }
    }
    const isInJailRegion = (o: Vec3): boolean => {
      if (jailOrigins.length === 0) return false;
      if (
        o[0] < jMinX - 280 || o[0] > jMaxX + 280 ||
        o[1] < jMinY - 280 || o[1] > jMaxY + 280 ||
        o[2] < jMinZ - 280 || o[2] > jMaxZ + 280
      ) {
        return false;
      }
      let minJailSq = Infinity;
      for (let i = 0; i < jailOrigins.length; i++) {
        const j = jailOrigins[i];
        const dSq = (o[0] - j[0]) ** 2 + (o[1] - j[1]) ** 2 + (o[2] - j[2]) ** 2;
        if (dSq < minJailSq) minJailSq = dSq;
      }
      let minPlaySq = Infinity;
      for (let i = 0; i < objectiveAnchors.length; i++) {
        const a = objectiveAnchors[i];
        const dSq = (o[0] - a[0]) ** 2 + (o[1] - a[1]) ** 2 + (o[2] - a[2]) ** 2;
        if (dSq < minPlaySq) minPlaySq = dSq;
      }
      return minJailSq < minPlaySq;
    };

    const t1Spawns = map.spawns.filter((s) => s.team === 1 && !isJailOrigin(s.origin) && !isInJailRegion(s.origin));
    const t2Spawns = map.spawns.filter((s) => s.team === 2 && !isJailOrigin(s.origin) && !isInJailRegion(s.origin));
    const t3Spawns = map.spawns.filter((s) => s.team === 3 && !isJailOrigin(s.origin) && !isInJailRegion(s.origin));
    const t4Spawns = map.spawns.filter((s) => s.team === 4 && !isJailOrigin(s.origin) && !isInJailRegion(s.origin));

    const maxS = Math.max(t1Spawns.length, t2Spawns.length, t3Spawns.length, t4Spawns.length);
    for (let i = 0; i < maxS; i++) {
      if (i < t1Spawns.length) seedEntity(t1Spawns[i].origin);
      if (i < t2Spawns.length) seedEntity(t2Spawns[i].origin);
      if (i < t3Spawns.length) seedEntity(t3Spawns[i].origin);
      if (i < t4Spawns.length) seedEntity(t4Spawns[i].origin);
    }
    for (const f of map.flags) seedEntity(f.origin);
    for (const b of map.bases) seedEntity(b.center);
    const pickupStride = Math.max(1, Math.floor(map.pickups.length / 20));
    for (let i = 0; i < map.pickups.length; i += pickupStride) {
      const po = map.pickups[i].origin;
      if (!isJailOrigin(po) && !isInJailRegion(po)) {
        seedEntity(po);
      }
    }

    // 1b. Seed & wire explicit DP2 vertical/dynamic transitions BEFORE wavefront BFS:
    //     - `trigger_push` jump pads & spawn launch chutes (e.g., propaint1!)
    //     - `func_plat` elevators (bottom <-> top platforms)
    //     - `CONTENTS_LADDER` climb columns (castle1, midnight, midnight2, propaint1!)
    const targetOrigins = new Map<string, Vec3>();
    for (let i = 0; i < map.entities.length; i++) {
      const ent = map.entities[i];
      if (ent.origin && ent.properties.targetname) {
        targetOrigins.set(ent.properties.targetname, ent.origin);
      }
    }

    const pushLinks: { entryId: number; landId: number }[] = [];
    for (let i = 0; i < map.entities.length; i++) {
      const ent = map.entities[i];
      const cn = ent.classname.toLowerCase();

      if (cn === 'trigger_push') {
        const sub = ent.modelIndex !== undefined ? map.submodels[ent.modelIndex] : undefined;
        if (!sub) continue;
        const ox = (sub.origin[0] ?? 0) + (ent.origin?.[0] ?? 0);
        const oy = (sub.origin[1] ?? 0) + (ent.origin?.[1] ?? 0);
        const oz = (sub.origin[2] ?? 0) + (ent.origin?.[2] ?? 0);
        const minX = sub.mins[0] + ox;
        const minY = sub.mins[1] + oy;
        const minZ = sub.mins[2] + oz;
        const maxX = sub.maxs[0] + ox;
        const maxY = sub.maxs[1] + oy;
        const maxZ = sub.maxs[2] + oz;
        const cx = (minX + maxX) * 0.5;
        const cy = (minY + maxY) * 0.5;
        const cz = (minZ + maxZ) * 0.5;

        // Match MapDynamicsController launch velocity (target ballistic arc OR movedir * min(speed*10, 2000))
        let vx = 0;
        let vy = 0;
        let vz = 0;
        const targetPt = ent.properties.target ? targetOrigins.get(ent.properties.target) : undefined;
        const hasAngles = ent.properties.angles !== undefined || ent.angle !== undefined || ent.properties.angle !== undefined;
        if (targetPt && !hasAngles) {
          const h = Math.max(64, targetPt[2] - cz);
          const flightT = Math.sqrt((2 * h) / Q2_GRAVITY);
          vx = Math.max(-2000, Math.min(2000, (targetPt[0] - cx) / flightT));
          vy = Math.max(-2000, Math.min(2000, (targetPt[1] - cy) / flightT));
          vz = Math.min(2000, Q2_GRAVITY * flightT);
        } else {
          let mdx = 0;
          let mdy = 0;
          let mdz = 1;
          const rawAngles = ent.properties.angles?.trim().split(/\s+/);
          if (rawAngles && rawAngles.length >= 2) {
            const p = Number(rawAngles[0]);
            const y = Number(rawAngles[1]);
            if (p === 0 && y === -1) { mdx = 0; mdy = 0; mdz = 1; }
            else if (p === 0 && y === -2) { mdx = 0; mdy = 0; mdz = -1; }
            else {
              const pr = p * DEG2RAD;
              const yr = y * DEG2RAD;
              mdx = Math.cos(pr) * Math.cos(yr);
              mdy = Math.cos(pr) * Math.sin(yr);
              mdz = -Math.sin(pr);
            }
          } else {
            const ang = ent.angle ?? (ent.properties.angle !== undefined ? Number(ent.properties.angle) : undefined);
            if (ang === -1) { mdx = 0; mdy = 0; mdz = 1; }
            else if (ang === -2) { mdx = 0; mdy = 0; mdz = -1; }
            else if (ang !== undefined && Number.isFinite(ang)) {
              const rad = ang * DEG2RAD;
              mdx = Math.cos(rad);
              mdy = Math.sin(rad);
              mdz = 0;
            }
          }
          const rawSpd = ent.properties.speed !== undefined ? Number(ent.properties.speed) : 1000;
          const spd = Math.min((Number.isFinite(rawSpd) && rawSpd > 0 ? rawSpd : 1000) * 10, 2000);
          vx = mdx * spd;
          vy = mdy * spd;
          vz = mdz * spd;
        }

        // Seed entry node inside the trigger (preferring grounded spot near rear/center of chute)
        const hLen = Math.hypot(vx, vy) || 1;
        const dirX = vx / hLen;
        const dirY = vy / hLen;
        let entryId = -1;
        const entryCandidates: Vec3[] = [
          [cx, cy, Math.max(minZ + 26, cz)],
          [cx - dirX * Math.min(80, (maxX - minX) * 0.35 + (maxY - minY) * 0.35), cy - dirY * Math.min(80, (maxX - minX) * 0.35 + (maxY - minY) * 0.35), Math.max(minZ + 26, cz)],
          [cx + dirX * 40, cy + dirY * 40, Math.max(minZ + 26, cz)],
        ];
        for (let ci = 0; ci < entryCandidates.length && entryId < 0; ci++) {
          const ec = entryCandidates[ci];
          if (this.groundPoint(ec[0], ec[1], ec[2] + 16, collider, 140, SCRATCH_P2)) {
            entryId = addOrGetNode(SCRATCH_P2);
          }
        }
        if (entryId < 0) continue;

        // Trace ballistic launch trajectory from trigger exit out into arena to find exact landing node!
        const halfExtentAlong =
          Math.abs(dirX) * (maxX - minX) * 0.5 + Math.abs(dirY) * (maxY - minY) * 0.5;
        let px = cx + dirX * Math.max(0, halfExtentAlong - 12);
        let py = cy + dirY * Math.max(0, halfExtentAlong - 12);
        let pz = Math.max(minZ + 28, cz);
        let cvx = vx;
        let cvy = vy;
        let cvz = vz;
        const simDt = 0.04;
        let landed = false;
        const landPos: Vec3 = [px, py, pz];

        for (let step = 0; step < 90; step++) {
          const nx = px + cvx * simDt;
          const ny = py + cvy * simDt;
          const nz = pz + cvz * simDt - 0.5 * Q2_GRAVITY * simDt * simDt;
          cvz -= Q2_GRAVITY * simDt;
          SCRATCH_P0[0] = px;
          SCRATCH_P0[1] = py;
          SCRATCH_P0[2] = pz;
          SCRATCH_P1[0] = nx;
          SCRATCH_P1[1] = ny;
          SCRATCH_P1[2] = nz;
          const tr = collider.traceBoxInto(PLAYER_MINS, PLAYER_STAND_MAXS, SCRATCH_P0, SCRATCH_P1, MASK_PLAYERSOLID, TR_A);
          if (tr.hit) {
            if (!tr.startsolid && tr.planeNormal[2] >= 0.7) {
              landPos[0] = tr.endpos[0];
              landPos[1] = tr.endpos[1];
              landPos[2] = tr.endpos[2] + 2;
              landed = true;
              break;
            }
            // Hit a wall mid-flight -> drop straight down from impact to find arena floor below!
            if (this.groundPoint(tr.endpos[0], tr.endpos[1], tr.endpos[2] + 8, collider, 900, landPos)) {
              landed = true;
              break;
            }
            break;
          }
          px = nx;
          py = ny;
          pz = nz;
        }
        if (!landed && this.groundPoint(px, py, pz + 8, collider, 900, landPos)) {
          landed = true;
        }
        if (landed) {
          const landId = addOrGetNode(landPos);
          if (landId >= 0 && landId !== entryId) {
            addEdge(entryId, landId, EDGE_DROP, 160);
            pushLinks.push({ entryId, landId });
          }
        }
      } else if (cn === 'func_plat') {
        const sub = ent.modelIndex !== undefined ? map.submodels[ent.modelIndex] : undefined;
        if (!sub) continue;
        const ox = (sub.origin[0] ?? 0) + (ent.origin?.[0] ?? 0);
        const oy = (sub.origin[1] ?? 0) + (ent.origin?.[1] ?? 0);
        const oz = (sub.origin[2] ?? 0) + (ent.origin?.[2] ?? 0);
        const minX = sub.mins[0] + ox;
        const minY = sub.mins[1] + oy;
        const minZ = sub.mins[2] + oz;
        const maxX = sub.maxs[0] + ox;
        const maxY = sub.maxs[1] + oy;
        const maxZ = sub.maxs[2] + oz;
        const lip = ent.properties.lip !== undefined ? Number(ent.properties.lip) : 8;
        const rawH = ent.properties.height !== undefined ? Number(ent.properties.height) : 0;
        const height = Math.max(16, rawH > 0 ? rawH : maxZ - minZ - (Number.isFinite(lip) ? lip : 8));
        const cx = (minX + maxX) * 0.5;
        const cy = (minY + maxY) * 0.5;
        const hx = (maxX - minX) * 0.5 + 24;
        const hy = (maxY - minY) * 0.5 + 24;
        const botZ = maxZ - height + 26;
        const topZ = maxZ + 26;

        const sideOffsets: readonly [number, number][] = [[hx, 0], [-hx, 0], [0, hy], [0, -hy]];
        let botId = -1;
        let topId = -1;
        for (let si = 0; si < sideOffsets.length; si++) {
          const [sx, sy] = sideOffsets[si];
          if (botId < 0 && this.groundPoint(cx + sx, cy + sy, botZ + 24, collider, 120, SCRATCH_P2)) {
            if (Math.abs(SCRATCH_P2[2] - botZ) < 64) botId = addOrGetNode(SCRATCH_P2);
          }
          if (topId < 0 && this.groundPoint(cx + sx, cy + sy, topZ + 24, collider, 120, SCRATCH_P2)) {
            if (Math.abs(SCRATCH_P2[2] - topZ) < 64) topId = addOrGetNode(SCRATCH_P2);
          }
        }
        if (botId >= 0 && topId >= 0 && botId !== topId) {
          addEdge(botId, topId, EDGE_LADDER, height * 1.4);
          addEdge(topId, botId, EDGE_DROP, height * 1.2);
        }
      }
    }

    // Cluster `CONTENTS_LADDER` brushes into vertical climb columns and link bottom <-> top landings!
    const ladCols: { minX: number; maxX: number; minY: number; maxY: number; minZ: number; maxZ: number }[] = [];
    for (let i = 0; i < map.brushes.length; i++) {
      const b = map.brushes[i];
      if ((b.contents & CONTENTS_LADDER) === 0) continue;
      let merged = false;
      for (let k = 0; k < ladCols.length; k++) {
        const c = ladCols[k];
        if (b.maxs[0] >= c.minX - 48 && b.mins[0] <= c.maxX + 48 && b.maxs[1] >= c.minY - 48 && b.mins[1] <= c.maxY + 48) {
          if (b.mins[0] < c.minX) c.minX = b.mins[0];
          if (b.maxs[0] > c.maxX) c.maxX = b.maxs[0];
          if (b.mins[1] < c.minY) c.minY = b.mins[1];
          if (b.maxs[1] > c.maxY) c.maxY = b.maxs[1];
          if (b.mins[2] < c.minZ) c.minZ = b.mins[2];
          if (b.maxs[2] > c.maxZ) c.maxZ = b.maxs[2];
          merged = true;
          break;
        }
      }
      if (!merged) {
        ladCols.push({
          minX: b.mins[0], maxX: b.maxs[0],
          minY: b.mins[1], maxY: b.maxs[1],
          minZ: b.mins[2], maxZ: b.maxs[2],
        });
      }
    }
    for (let k = 0; k < ladCols.length; k++) {
      const c = ladCols[k];
      const h = c.maxZ - c.minZ;
      if (h < 48) continue;
      const cx = (c.minX + c.maxX) * 0.5;
      const cy = (c.minY + c.maxY) * 0.5;
      const rx = (c.maxX - c.minX) * 0.5 + 24;
      const ry = (c.maxY - c.minY) * 0.5 + 24;
      const probes: readonly [number, number][] = [[rx, 0], [-rx, 0], [0, ry], [0, -ry]];
      let botId = -1;
      let topId = -1;
      for (let pi = 0; pi < probes.length; pi++) {
        const [px, py] = probes[pi];
        if (botId < 0 && this.groundPoint(cx + px, cy + py, c.minZ + 48, collider, 128, SCRATCH_P2)) {
          if (Math.abs(SCRATCH_P2[2] - (c.minZ + 24)) < 72) botId = addOrGetNode(SCRATCH_P2);
        }
        if (topId < 0 && this.groundPoint(cx + px, cy + py, c.maxZ + 48, collider, 128, SCRATCH_P2)) {
          if (Math.abs(SCRATCH_P2[2] - (c.maxZ + 24)) < 72) topId = addOrGetNode(SCRATCH_P2);
        }
      }
      if (botId >= 0 && topId >= 0 && botId !== topId) {
        addEdge(botId, topId, EDGE_LADDER | EDGE_JUMP, h * 1.65);
        addEdge(topId, botId, EDGE_DROP, h * 1.15);
      }
    }
    void pushLinks;

    // 2. Wavefront BFS flood-fill (simultaneously expands both bases + flags + midfield!)
    let qHead = 0;
    const stepPos: Vec3 = [0, 0, 0];
    while (qHead < bfsQueue.length) {
      const curId = bfsQueue[qHead++];
      const curPos = this.nodes[curId].pos;

      for (let d = 0; d < FLOOD_DIRS.length; d++) {
        const dx = FLOOD_DIRS[d][0];
        const dy = FLOOD_DIRS[d][1];
        const tx = curPos[0] + dx * cell;
        const ty = curPos[1] + dy * cell;

        let flags = this.tryWalkStep(curPos, tx, ty, collider, stepPos);
        if (flags >= 0) {
          const nextId = addOrGetNode(stepPos);
          if (nextId >= 0 && nextId !== curId) {
            addEdge(curId, nextId, flags);
            // Allow reverse edge immediately if height difference is walkable (not a steep one-way drop)
            const dz = this.nodes[nextId].pos[2] - curPos[2];
            if (dz >= -68 && (flags & EDGE_DROP) === 0 && (flags & EDGE_LADDER) === 0) {
              addEdge(nextId, curId, flags);
            }
          }
        } else if (d < 4 && this.nodes.length < MAX_NAV_NODES - 48) {
          // Narrow doorway / ramp throat rescue: half-step along cardinal axis
          const hx = curPos[0] + dx * (cell * 0.56);
          const hy = curPos[1] + dy * (cell * 0.56);
          flags = this.tryWalkStep(curPos, hx, hy, collider, stepPos);
          if (flags >= 0) {
            const nextId = addOrGetNode(stepPos);
            if (nextId >= 0 && nextId !== curId) {
              addEdge(curId, nextId, flags);
              const dz = this.nodes[nextId].pos[2] - curPos[2];
              if (dz >= -68 && (flags & EDGE_DROP) === 0) {
                addEdge(nextId, curId, flags);
              }
            }
          }
        }
      }
    }

    // 3. Seal any seam between nearby nodes (e.g. off-grid entity seeds & adjacent flood tiles)
    const n = this.nodes.length;
    this.nodeX = new Float32Array(n);
    this.nodeY = new Float32Array(n);
    this.nodeZ = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      this.nodeX[i] = this.nodes[i].pos[0];
      this.nodeY[i] = this.nodes[i].pos[1];
      this.nodeZ[i] = this.nodes[i].pos[2];
    }

    this.buildSpatialGrid();

    const seamDistSq = (cell * 1.48) ** 2;
    const revPos: Vec3 = [0, 0, 0];
    for (let i = 0; i < n; i++) {
      const a = this.nodes[i].pos;
      const gx = Math.floor(a[0] / this.gridCell) - this.gridMinX;
      const gy = Math.floor(a[1] / this.gridCell) - this.gridMinY;
      for (let oy = -1; oy <= 1; oy++) {
        const cy = gy + oy;
        if (cy < 0 || cy >= this.gridH) continue;
        for (let ox = -1; ox <= 1; ox++) {
          const cx = gx + ox;
          if (cx < 0 || cx >= this.gridW) continue;
          const ci = cy * this.gridW + cx;
          for (let k = this.gridStart[ci]; k < this.gridStart[ci + 1]; k++) {
            const j = this.gridNodes[k];
            if (j <= i) continue;
            // Skip if already linked in both directions
            const hasIJ = rawAdj[i].some((e) => e.to === j);
            const hasJI = rawAdj[j].some((e) => e.to === i);
            if (hasIJ && hasJI) continue;

            const b = this.nodes[j].pos;
            const dx = b[0] - a[0];
            const dy = b[1] - a[1];
            const dz = b[2] - a[2];
            if (Math.abs(dz) > 180) continue;
            if (dx * dx + dy * dy > seamDistSq) continue;

            if (!hasIJ) {
              const f1 = this.tryWalkStep(a, b[0], b[1], collider, revPos);
              if (f1 >= 0 && Math.abs(revPos[2] - b[2]) < 48) {
                addEdge(i, j, f1);
              }
            }
            if (!hasJI) {
              const f2 = this.tryWalkStep(b, a[0], a[1], collider, revPos);
              if (f2 >= 0 && Math.abs(revPos[2] - a[2]) < 48) {
                addEdge(j, i, f2);
              }
            }
          }
        }
      }
    }

    // 3b. Fine 32u doorway/staircase micro-bridge rescue (runs ONLY if minor components exist!)
    //     Catches narrow 48-64u castle archways & crooked staircases (e.g. castle1 inner keep)
    //     that coarse 104-112u grid steps can straddle, adding compact bridge nodes cleanly.
    const labelRawComponents = (): { comp: Int32Array; mainComp: number; compCount: number } => {
      const m = this.nodes.length;
      const comp = new Int32Array(m);
      comp.fill(-1);
      const rev: number[][] = Array.from({ length: m }, () => []);
      for (let u = 0; u < m; u++) {
        const adj = rawAdj[u];
        for (let k = 0; k < adj.length; k++) rev[adj[k].to].push(u);
      }
      const bq = new Int32Array(m);
      let cc = 0;
      let mainC = 0;
      let mainSz = 0;
      for (let i = 0; i < m; i++) {
        if (comp[i] !== -1) continue;
        const cid = cc++;
        let h = 0;
        let t = 0;
        comp[i] = cid;
        bq[t++] = i;
        while (h < t) {
          const u = bq[h++];
          const adj = rawAdj[u];
          for (let k = 0; k < adj.length; k++) {
            const v = adj[k].to;
            if (comp[v] === -1) { comp[v] = cid; bq[t++] = v; }
          }
          const rList = rev[u];
          for (let k = 0; k < rList.length; k++) {
            const v = rList[k];
            if (comp[v] === -1) { comp[v] = cid; bq[t++] = v; }
          }
        }
        if (t > mainSz) { mainSz = t; mainC = cid; }
      }
      return { comp, mainComp: mainC, compCount: cc };
    };

    const initialComp = labelRawComponents();

    // Compute the strongly connected playable core (`inCore`: nodes reachable BOTH to and from
    // the main arena hub) so micro-bridges never dock onto one-way drop ledges/ramparts!
    const m0 = this.nodes.length;
    const inCore = new Uint8Array(m0);
    if (m0 > 0) {
      const revList: number[][] = Array.from({ length: m0 }, () => []);
      for (let u = 0; u < m0; u++) {
        const adj = rawAdj[u];
        for (let k = 0; k < adj.length; k++) revList[adj[k].to].push(u);
      }
      // Pick the highest-connectivity hub node inside mainComp (always inside the playable arena!)
      let hub = -1;
      let hubDeg = -1;
      for (let u = 0; u < m0; u++) {
        if (initialComp.comp[u] !== initialComp.mainComp) continue;
        const deg = rawAdj[u].length + revList[u].length;
        if (deg > hubDeg && rawAdj[u].length > 0 && revList[u].length > 0) {
          hubDeg = deg;
          hub = u;
        }
      }
      if (hub >= 0) {
        const fwd = new Uint8Array(m0);
        const rev = new Uint8Array(m0);
        const q = new Int32Array(m0);
        let h = 0;
        let t = 0;
        fwd[hub] = 1;
        q[t++] = hub;
        while (h < t) {
          const u = q[h++];
          const adj = rawAdj[u];
          for (let k = 0; k < adj.length; k++) {
            const v = adj[k].to;
            if (!fwd[v]) { fwd[v] = 1; q[t++] = v; }
          }
        }
        h = 0;
        t = 0;
        rev[hub] = 1;
        q[t++] = hub;
        while (h < t) {
          const u = q[h++];
          const rList = revList[u];
          for (let k = 0; k < rList.length; k++) {
            const v = rList[k];
            if (!rev[v]) { rev[v] = 1; q[t++] = v; }
          }
        }
        for (let u = 0; u < m0; u++) {
          if (fwd[u] && rev[u]) inCore[u] = 1;
        }
      }
    }

    // Collect rescue tasks: minor undirected components + any flag node stuck outside the strongly connected core!
    const rescueSeedGroups: number[][] = [];
    const mainCoreNodes: number[] = [];
    for (let i = 0; i < m0; i++) {
      if (inCore[i]) mainCoreNodes.push(i);
    }

    if (mainCoreNodes.length > 0 && this.nodes.length < MAX_NAV_NODES - 32) {
      const coveredComps = new Set<number>([initialComp.mainComp]);
      const rescuedFlagNodes = new Set<number>();

      for (let cid = 0; cid < initialComp.compCount; cid++) {
        if (coveredComps.has(cid)) continue;
        const compNodes: number[] = [];
        for (let i = 0; i < m0; i++) {
          if (initialComp.comp[i] === cid) compNodes.push(i);
        }
        if (compNodes.length === 0) continue;

        const seedIds: number[] = [];
        for (let fi = 0; fi < map.flags.length; fi++) {
          const fo = map.flags[fi].origin;
          let bestN = -1;
          let bestSq = 280 * 280;
          for (let k = 0; k < compNodes.length; k++) {
            const nid = compNodes[k];
            const p = this.nodes[nid].pos;
            const dSq = (p[0] - fo[0]) ** 2 + (p[1] - fo[1]) ** 2 + (p[2] - fo[2]) ** 2;
            if (dSq < bestSq) { bestSq = dSq; bestN = nid; }
          }
          if (bestN >= 0 && !seedIds.includes(bestN)) {
            seedIds.push(bestN);
            rescuedFlagNodes.add(bestN);
          }
        }
        if (seedIds.length === 0) {
          let bestN = compNodes[0];
          let bestSq = Infinity;
          const mStride = Math.max(1, Math.floor(mainCoreNodes.length / 64));
          for (let k = 0; k < compNodes.length; k++) {
            const nid = compNodes[k];
            const p = this.nodes[nid].pos;
            for (let mi = 0; mi < mainCoreNodes.length; mi += mStride) {
              const mp = this.nodes[mainCoreNodes[mi]].pos;
              const dSq = (p[0] - mp[0]) ** 2 + (p[1] - mp[1]) ** 2 + (p[2] - mp[2]) ** 2;
              if (dSq < bestSq) { bestSq = dSq; bestN = nid; }
            }
          }
          seedIds.push(bestN);
        }
        rescueSeedGroups.push(seedIds);
      }

      // Also rescue any flag node that only has one-way exits into mainComp (not yet in `inCore`)!
      for (let fi = 0; fi < map.flags.length; fi++) {
        const fo = map.flags[fi].origin;
        let bestN = -1;
        let bestSq = 280 * 280;
        for (let i = 0; i < m0; i++) {
          const p = this.nodes[i].pos;
          const dSq = (p[0] - fo[0]) ** 2 + (p[1] - fo[1]) ** 2 + (p[2] - fo[2]) ** 2;
          if (dSq < bestSq) { bestSq = dSq; bestN = i; }
        }
        if (bestN >= 0 && !inCore[bestN] && !rescuedFlagNodes.has(bestN)) {
          rescuedFlagNodes.add(bestN);
          rescueSeedGroups.push([bestN]);
        }
      }
    }

    if (rescueSeedGroups.length > 0 && this.nodes.length < MAX_NAV_NODES - 32) {
      const microStep = 32;
      const cardDirs: readonly [number, number][] = [[1, 0], [-1, 0], [0, 1], [0, -1]];
      const microOut: Vec3 = [0, 0, 0];
      const dockDistSq = Math.max(132, cell * 1.35) ** 2;

      for (let gi = 0; gi < rescueSeedGroups.length; gi++) {
        const seedIds = rescueSeedGroups[gi];

        // Run a fast bounded 32u bidirectional micro-BFS until it docks cleanly onto a strongly-connected `inCore` node!
        type MicroBridgeEntry = { pos: Vec3; prevKey: string | null; rootNodeId: number; flags: number };
        const microVis = new Map<string, MicroBridgeEntry>();
        const mq: string[] = [];
        const mKey = (p: Vec3) => `${Math.round(p[0] / microStep)},${Math.round(p[1] / microStep)},${Math.round(p[2] / 44)}`;

        for (let si = 0; si < Math.min(2, seedIds.length); si++) {
          const nid = seedIds[si];
          const p = this.nodes[nid].pos;
          const mk = mKey(p);
          if (!microVis.has(mk)) {
            microVis.set(mk, { pos: p, prevKey: null, rootNodeId: nid, flags: 0 });
            mq.push(mk);
          }
        }

        let hitKey: string | null = null;
        let hitMainNode = -1;
        let hitDockFlags = 0;
        let mh = 0;
        while (mh < mq.length && microVis.size < 1600) {
          const ck = mq[mh++];
          const cur: MicroBridgeEntry = microVis.get(ck)!;
          const cp = cur.pos;

          // Check if we arrived within 1 bidirectionally walkable step of ANY strongly-connected `inCore` node!
          const gx = Math.floor(cp[0] / this.gridCell) - this.gridMinX;
          const gy = Math.floor(cp[1] / this.gridCell) - this.gridMinY;
          for (let oy = -1; oy <= 1 && hitMainNode < 0; oy++) {
            const cy = gy + oy;
            if (cy < 0 || cy >= this.gridH) continue;
            for (let ox = -1; ox <= 1 && hitMainNode < 0; ox++) {
              const cx = gx + ox;
              if (cx < 0 || cx >= this.gridW) continue;
              const ci = cy * this.gridW + cx;
              for (let s = this.gridStart[ci]; s < this.gridStart[ci + 1]; s++) {
                const candidate = this.gridNodes[s];
                if (candidate >= m0 || !inCore[candidate]) continue;
                const mp = this.nodes[candidate].pos;
                const d2 = (mp[0] - cp[0]) ** 2 + (mp[1] - cp[1]) ** 2;
                const dockDz = mp[2] - cp[2];
                if (d2 < dockDistSq && dockDz >= -44 && dockDz <= 46) {
                  const tf = this.tryWalkStep(cp, mp[0], mp[1], collider, microOut);
                  if (tf >= 0 && (tf & EDGE_DROP) === 0 && Math.abs(microOut[2] - mp[2]) < 44) {
                    hitKey = ck;
                    hitMainNode = candidate;
                    hitDockFlags = tf;
                    break;
                  }
                }
              }
            }
          }
          if (hitMainNode >= 0) break;

          for (let d = 0; d < cardDirs.length; d++) {
            const nx = cp[0] + cardDirs[d][0] * microStep;
            const ny = cp[1] + cardDirs[d][1] * microStep;
            const fl = this.trySubStep(cp[0], cp[1], cp[2], nx, ny, collider, microOut);
            // Require bidirectional step (forbid one-way cliff drops >44u so we find real two-way archways/stairs!)
            if (fl >= 0 && (fl & EDGE_DROP) === 0 && microOut[2] - cp[2] >= -44) {
              const np: Vec3 = [microOut[0], microOut[1], microOut[2]];
              const nk = mKey(np);
              if (!microVis.has(nk)) {
                microVis.set(nk, { pos: np, prevKey: ck, rootNodeId: cur.rootNodeId, flags: fl });
                mq.push(nk);
              }
            }
          }
        }

        if (hitKey && hitMainNode >= 0) {
          // Reconstruct compact bidirectional bridge chain (keeping elevation/jump steps + every 2nd flat step)!
          const chain: { pos: Vec3; flags: number; rootNodeId: number }[] = [];
          let wk: string | null = hitKey;
          while (wk !== null) {
            const entry: MicroBridgeEntry | undefined = microVis.get(wk);
            if (!entry) break;
            chain.push({ pos: entry.pos, flags: entry.flags, rootNodeId: entry.rootNodeId });
            wk = entry.prevKey;
          }
          chain.reverse();
          let prevId = chain[0].rootNodeId;
          for (let ci = 1; ci < chain.length; ci++) {
            const dzPrev = chain[ci].pos[2] - this.nodes[prevId].pos[2];
            const mustKeep =
              ci === chain.length - 1 ||
              (ci & 1) === 0 ||
              Math.abs(dzPrev) > 18 ||
              chain[ci].flags !== 0;
            if (!mustKeep) continue;
            const nextId = addOrGetNode(chain[ci].pos, true);
            if (nextId >= 0 && nextId !== prevId) {
              addEdge(prevId, nextId, chain[ci].flags);
              const dz = this.nodes[nextId].pos[2] - this.nodes[prevId].pos[2];
              if (dz >= -44 && (chain[ci].flags & EDGE_DROP) === 0) {
                addEdge(nextId, prevId, dz < -18 ? EDGE_JUMP : (chain[ci].flags & EDGE_CROUCH));
              }
              prevId = nextId;
            }
          }
          addEdge(prevId, hitMainNode, hitDockFlags);
          const dzFinal = this.nodes[hitMainNode].pos[2] - this.nodes[prevId].pos[2];
          if (dzFinal >= -44 && (hitDockFlags & EDGE_DROP) === 0) {
            addEdge(hitMainNode, prevId, dzFinal < -18 ? EDGE_JUMP : (hitDockFlags & EDGE_CROUCH));
          }
        }
      }
    }

    // Refresh SoA node coordinates & spatial grid if micro-bridges added new nodes
    const finalN = this.nodes.length;
    if (finalN !== n) {
      this.nodeX = new Float32Array(finalN);
      this.nodeY = new Float32Array(finalN);
      this.nodeZ = new Float32Array(finalN);
      for (let i = 0; i < finalN; i++) {
        this.nodeX[i] = this.nodes[i].pos[0];
        this.nodeY[i] = this.nodes[i].pos[1];
        this.nodeZ[i] = this.nodes[i].pos[2];
      }
      this.buildSpatialGrid();
    }

    // 4. Pack CSR flat typed arrays for cache-local A*
    let totalEdges = 0;
    for (let i = 0; i < finalN; i++) totalEdges += rawAdj[i].length;
    this.edgeStart = new Int32Array(finalN + 1);
    this.edgeTo = new Int32Array(totalEdges);
    this.edgeCost = new Float32Array(totalEdges);
    this.edgeFlags = new Uint8Array(totalEdges);
    let cursor = 0;
    for (let i = 0; i < finalN; i++) {
      this.edgeStart[i] = cursor;
      const list = rawAdj[i];
      for (let k = 0; k < list.length; k++) {
        this.edgeTo[cursor] = list[k].to;
        this.edgeCost[cursor] = list[k].cost;
        this.edgeFlags[cursor] = list[k].flags;
        cursor++;
      }
    }
    this.edgeStart[finalN] = cursor;

    // 5. Allocate zero-GC A* buffers
    this.seenStamp = new Int32Array(finalN);
    this.closedStamp = new Int32Array(finalN);
    this.cameFrom = new Int32Array(finalN);
    this.cameFlags = new Uint8Array(finalN);
    this.gScore = new Float32Array(finalN);
    this.fScore = new Float32Array(finalN);
    this.openHeap = new Int32Array(finalN * 2 + 8);

    // 6. Compute connected components, cover/bunker peek vectors, and lane/midfield anchors!
    this.analyzeTopologyAndCover(map, collider);
  }

  private buildSpatialGrid(): void {
    const n = this.nodes.length;
    this.gridCell = Math.max(96, Math.round(this.cellSize * 1.4));
    if (n === 0) {
      this.gridMinX = 0;
      this.gridMinY = 0;
      this.gridW = 1;
      this.gridH = 1;
      this.gridStart = new Int32Array(2);
      this.gridNodes = new Int32Array(0);
      return;
    }

    let minGX = Infinity;
    let maxGX = -Infinity;
    let minGY = Infinity;
    let maxGY = -Infinity;
    for (let i = 0; i < n; i++) {
      const gx = Math.floor(this.nodeX[i] / this.gridCell);
      const gy = Math.floor(this.nodeY[i] / this.gridCell);
      if (gx < minGX) minGX = gx;
      if (gx > maxGX) maxGX = gx;
      if (gy < minGY) minGY = gy;
      if (gy > maxGY) maxGY = gy;
    }

    this.gridMinX = minGX;
    this.gridMinY = minGY;
    this.gridW = Math.max(1, maxGX - minGX + 1);
    this.gridH = Math.max(1, maxGY - minGY + 1);
    const numCells = this.gridW * this.gridH;
    const counts = new Int32Array(numCells);

    for (let i = 0; i < n; i++) {
      const ci = (Math.floor(this.nodeY[i] / this.gridCell) - minGY) * this.gridW + (Math.floor(this.nodeX[i] / this.gridCell) - minGX);
      counts[ci]++;
    }

    this.gridStart = new Int32Array(numCells + 1);
    let total = 0;
    for (let c = 0; c < numCells; c++) {
      this.gridStart[c] = total;
      total += counts[c];
    }
    this.gridStart[numCells] = total;

    this.gridNodes = new Int32Array(total);
    const ptr = new Int32Array(this.gridStart.subarray(0, numCells));
    for (let i = 0; i < n; i++) {
      const ci = (Math.floor(this.nodeY[i] / this.gridCell) - minGY) * this.gridW + (Math.floor(this.nodeX[i] / this.gridCell) - minGX);
      this.gridNodes[ptr[ci]++] = i;
    }
  }

  private analyzeTopologyAndCover(map: BspMapData, collider: BspCollider): void {
    const n = this.nodes.length;
    this.componentId = new Int32Array(n);
    this.componentId.fill(-1);
    this.coverScore = new Uint8Array(n);
    this.coverPeekX = new Float32Array(n);
    this.coverPeekY = new Float32Array(n);
    this.lane = new Int8Array(n);
    this.progress = new Float32Array(n);

    if (n === 0) return;

    // Undirected connected component labeling (handles one-way drop ledges cleanly)
    const revAdj: number[][] = Array.from({ length: n }, () => []);
    for (let u = 0; u < n; u++) {
      for (let e = this.edgeStart[u]; e < this.edgeStart[u + 1]; e++) {
        revAdj[this.edgeTo[e]].push(u);
      }
    }

    const q = new Int32Array(n);
    let compCount = 0;
    let largestComp = 0;
    let largestSize = 0;

    for (let i = 0; i < n; i++) {
      if (this.componentId[i] !== -1) continue;
      const cid = compCount++;
      let head = 0;
      let tail = 0;
      this.componentId[i] = cid;
      q[tail++] = i;
      while (head < tail) {
        const u = q[head++];
        for (let e = this.edgeStart[u]; e < this.edgeStart[u + 1]; e++) {
          const v = this.edgeTo[e];
          if (this.componentId[v] === -1) {
            this.componentId[v] = cid;
            q[tail++] = v;
          }
        }
        const rev = revAdj[u];
        for (let k = 0; k < rev.length; k++) {
          const v = rev[k];
          if (this.componentId[v] === -1) {
            this.componentId[v] = cid;
            q[tail++] = v;
          }
        }
      }
      if (tail > largestSize) {
        largestSize = tail;
        largestComp = cid;
      }
    }
    this.mainComponent = largestComp;

    // Compute team anchors for lane & midfield geometry
    const avgOrigin = (pts: Vec3[], fallback: Vec3): Vec3 => {
      if (pts.length === 0) return fallback;
      let sx = 0;
      let sy = 0;
      let sz = 0;
      for (let i = 0; i < pts.length; i++) {
        sx += pts[i][0];
        sy += pts[i][1];
        sz += pts[i][2];
      }
      return [sx / pts.length, sy / pts.length, sz / pts.length];
    };

    const jailEntOrigins: Vec3[] = [];
    for (let i = 0; i < map.entities.length; i++) {
      const e = map.entities[i];
      if (e.origin && e.properties.jail === '1') jailEntOrigins.push(e.origin);
    }
    const isJailSpawn = (o: Vec3): boolean => {
      for (let i = 0; i < jailEntOrigins.length; i++) {
        const j = jailEntOrigins[i];
        if (Math.abs(o[0] - j[0]) < 8 && Math.abs(o[1] - j[1]) < 8 && Math.abs(o[2] - j[2]) < 24) return true;
      }
      return false;
    };

    const collectTeamPts = (teamId: TeamId): Vec3[] => [
      ...map.bases.filter((b) => b.team === teamId).map((b) => b.center),
      ...map.flags.filter((f) => f.team === teamId).map((f) => f.origin),
      ...map.spawns.filter((s) => s.team === teamId && !isJailSpawn(s.origin)).slice(0, 4).map((s) => s.origin),
    ];

    const a1 = avgOrigin(collectTeamPts(1), [map.bounds.mins[0], 0, 32]);
    const a2 = avgOrigin(collectTeamPts(2), [map.bounds.maxs[0], 0, 32]);
    const a3 = avgOrigin(collectTeamPts(3), [0, map.bounds.mins[1], 32]);
    const a4 = avgOrigin(collectTeamPts(4), [0, map.bounds.maxs[1], 32]);
    this.teamAnchors[1] = a1;
    this.teamAnchors[2] = a2;
    this.teamAnchors[3] = a3;
    this.teamAnchors[4] = a4;

    const abX = a2[0] - a1[0];
    const abY = a2[1] - a1[1];
    const abLen = Math.hypot(abX, abY) || 1;
    const ax = abX / abLen;
    const ay = abY / abLen;
    this.axisXY[0] = ax;
    this.axisXY[1] = ay;
    const latX = -ay;
    const latY = ax;

    const isFourTeam = this.activeTeamCount === 4;
    const centerX = isFourTeam ? (a1[0] + a2[0] + a3[0] + a4[0]) * 0.25 : (a1[0] + a2[0]) * 0.5;
    const centerY = isFourTeam ? (a1[1] + a2[1] + a3[1] + a4[1]) * 0.25 : (a1[1] + a2[1]) * 0.5;
    const avgTeamRadius = isFourTeam
      ? Math.max(
          256,
          (Math.hypot(a1[0] - centerX, a1[1] - centerY) +
            Math.hypot(a2[0] - centerX, a2[1] - centerY) +
            Math.hypot(a3[0] - centerX, a3[1] - centerY) +
            Math.hypot(a4[0] - centerX, a4[1] - centerY)) *
            0.25,
        )
      : abLen * 0.5;

    // Measure lateral spread of main-component nodes to calibrate left/mid/right thirds
    const latVals = new Float32Array(n);
    let minLat = Infinity;
    let maxLat = -Infinity;
    for (let i = 0; i < n; i++) {
      const dx = this.nodeX[i] - a1[0];
      const dy = this.nodeY[i] - a1[1];
      const proj = (dx * ax + dy * ay) / abLen;
      const lat = dx * latX + dy * latY;
      this.progress[i] = proj;
      latVals[i] = lat;
      if (this.componentId[i] === largestComp) {
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
      }
    }
    const latCenter = Number.isFinite(minLat) ? (minLat + maxLat) * 0.5 : 0;
    const latHalfSpan = Math.max(120, Number.isFinite(minLat) ? (maxLat - minLat) * 0.5 : 400);

    // Precompute waist/chest bunker cover & lateral peek direction per node
    for (let i = 0; i < n; i++) {
      const relLat = (latVals[i] - latCenter) / latHalfSpan;
      const laneId: -1 | 0 | 1 = relLat < -0.26 ? -1 : relLat > 0.26 ? 1 : 0;
      this.lane[i] = laneId;

      let hits = 0;
      let wallX = 0;
      let wallY = 0;
      const nx = this.nodeX[i];
      const ny = this.nodeY[i];
      const nz = this.nodeZ[i] + 28;
      SCRATCH_P0[0] = nx;
      SCRATCH_P0[1] = ny;
      SCRATCH_P0[2] = nz;

      for (let d = 0; d < COVER_RAY_DIRS.length; d++) {
        const dx = COVER_RAY_DIRS[d][0];
        const dy = COVER_RAY_DIRS[d][1];
        SCRATCH_P1[0] = nx + dx * 76;
        SCRATCH_P1[1] = ny + dy * 76;
        SCRATCH_P1[2] = nz;
        const tr = collider.traceRayInto(SCRATCH_P0, SCRATCH_P1, MASK_SHOT, TR_A);
        if (tr.hit) {
          hits++;
          const w = 1 - tr.fraction + 0.2;
          wallX += dx * w;
          wallY += dy * w;
        }
      }
      this.coverScore[i] = hits;
      if (hits > 0 && hits < 7) {
        // Lateral peek vector runs perpendicular to the nearest bunker wall face!
        const wLen = Math.hypot(wallX, wallY) || 1;
        this.coverPeekX[i] = -wallY / wLen;
        this.coverPeekY[i] = wallX / wLen;
      }

      if (this.componentId[i] !== largestComp) continue;
      if (isFourTeam) {
        const dCenter = Math.hypot(nx - centerX, ny - centerY);
        if (dCenter <= avgTeamRadius * 0.65) {
          this.midfieldByLane[laneId].push(i);
        }
        if (dCenter <= avgTeamRadius * 0.78) {
          this.highGroundNodes.push(i);
        }
        // Assign forward bunker defense zones around each of the 4 team bases (never spawn camping!)
        let closestTeam: TeamId = 1;
        let closestDist = Infinity;
        for (let ti = 0; ti < ALL_TEAMS.length; ti++) {
          const tid = ALL_TEAMS[ti];
          const anc = this.teamAnchors[tid];
          const dT = Math.hypot(nx - anc[0], ny - anc[1]);
          if (dT < closestDist) {
            closestDist = dT;
            closestTeam = tid;
          }
        }
        if (closestDist >= avgTeamRadius * 0.2 && closestDist <= avgTeamRadius * 0.72) {
          this.defenseNodes[closestTeam].push(i);
        }
      } else {
        const p = this.progress[i];
        if (p >= 0.28 && p <= 0.72) {
          this.midfieldByLane[laneId].push(i);
        }
        if (p >= 0.22 && p <= 0.78) {
          this.highGroundNodes.push(i);
        }
        if (p >= 0.22 && p <= 0.44) {
          this.defenseNodes[1].push(i);
        } else if (p >= 0.56 && p <= 0.78) {
          this.defenseNodes[2].push(i);
        }
      }
    }

    // Prioritize cover-adjacent bunker positions at the front of each tactical list
    if (isFourTeam) {
      const sortByCenterQuality = (list: number[]) => {
        list.sort((ia, ib) => {
          const covA = this.coverScore[ia] >= 1 && this.coverScore[ia] <= 4 ? 1 : 0;
          const covB = this.coverScore[ib] >= 1 && this.coverScore[ib] <= 4 ? 1 : 0;
          if (covA !== covB) return covB - covA;
          const da = Math.hypot(this.nodeX[ia] - centerX, this.nodeY[ia] - centerY);
          const db = Math.hypot(this.nodeX[ib] - centerX, this.nodeY[ib] - centerY);
          return da - db;
        });
      };
      sortByCenterQuality(this.midfieldByLane[-1]);
      sortByCenterQuality(this.midfieldByLane[0]);
      sortByCenterQuality(this.midfieldByLane[1]);

      const idealDefDist = avgTeamRadius * 0.42;
      for (let ti = 0; ti < ALL_TEAMS.length; ti++) {
        const tid = ALL_TEAMS[ti];
        const anc = this.teamAnchors[tid];
        this.defenseNodes[tid].sort((ia, ib) => {
          const covA = this.coverScore[ia] >= 1 && this.coverScore[ia] <= 4 ? 1 : 0;
          const covB = this.coverScore[ib] >= 1 && this.coverScore[ib] <= 4 ? 1 : 0;
          if (covA !== covB) return covB - covA;
          const da = Math.abs(Math.hypot(this.nodeX[ia] - anc[0], this.nodeY[ia] - anc[1]) - idealDefDist);
          const db = Math.abs(Math.hypot(this.nodeX[ib] - anc[0], this.nodeY[ib] - anc[1]) - idealDefDist);
          return da - db;
        });
      }

      this.highGroundNodes.sort((ia, ib) => {
        const da = Math.hypot(this.nodeX[ia] - centerX, this.nodeY[ia] - centerY);
        const db = Math.hypot(this.nodeX[ib] - centerX, this.nodeY[ib] - centerY);
        const scoreA =
          this.nodeZ[ia] +
          (this.coverScore[ia] >= 1 && this.coverScore[ia] <= 4 ? 36 : 0) -
          (da / avgTeamRadius) * 140;
        const scoreB =
          this.nodeZ[ib] +
          (this.coverScore[ib] >= 1 && this.coverScore[ib] <= 4 ? 36 : 0) -
          (db / avgTeamRadius) * 140;
        return scoreB - scoreA;
      });
    } else {
      const sortByBunkerQuality = (list: number[], idealProgress: number) => {
        list.sort((ia, ib) => {
          const covA = this.coverScore[ia] >= 1 && this.coverScore[ia] <= 4 ? 1 : 0;
          const covB = this.coverScore[ib] >= 1 && this.coverScore[ib] <= 4 ? 1 : 0;
          if (covA !== covB) return covB - covA;
          return Math.abs(this.progress[ia] - idealProgress) - Math.abs(this.progress[ib] - idealProgress);
        });
      };
      sortByBunkerQuality(this.midfieldByLane[-1], 0.5);
      sortByBunkerQuality(this.midfieldByLane[0], 0.5);
      sortByBunkerQuality(this.midfieldByLane[1], 0.5);
      sortByBunkerQuality(this.defenseNodes[1], 0.35);
      sortByBunkerQuality(this.defenseNodes[2], 0.65);

      // Rank elevated midfield power angles (height + waist cover + center control) for Duel mode
      this.highGroundNodes.sort((ia, ib) => {
        const scoreA =
          this.nodeZ[ia] +
          (this.coverScore[ia] >= 1 && this.coverScore[ia] <= 4 ? 36 : 0) -
          Math.abs(this.progress[ia] - 0.5) * 180;
        const scoreB =
          this.nodeZ[ib] +
          (this.coverScore[ib] >= 1 && this.coverScore[ib] <= 4 ? 36 : 0) -
          Math.abs(this.progress[ib] - 0.5) * 180;
        return scoreB - scoreA;
      });
    }

    // Fallback if a map's geometry is asymmetric
    if (this.midfieldByLane[0].length === 0) {
      for (let i = 0; i < n; i++) {
        if (this.componentId[i] === largestComp) this.midfieldByLane[0].push(i);
      }
    }
    if (this.midfieldByLane[-1].length === 0) this.midfieldByLane[-1].push(...this.midfieldByLane[0]);
    if (this.midfieldByLane[1].length === 0) this.midfieldByLane[1].push(...this.midfieldByLane[0]);
    if (this.highGroundNodes.length === 0) this.highGroundNodes.push(...this.midfieldByLane[0]);
    if (isFourTeam) {
      for (let ti = 0; ti < ALL_TEAMS.length; ti++) {
        const tid = ALL_TEAMS[ti];
        if (this.defenseNodes[tid].length === 0) {
          this.defenseNodes[tid].push(...this.midfieldByLane[0].slice(0, 12));
        }
      }
    }
  }

  nearestNode(pos: Vec3, requiredComponent = -1): number {
    const n = this.nodes.length;
    if (n === 0) return -1;
    const px = pos[0];
    const py = pos[1];
    const pz = pos[2];

    const gx = Math.floor(px / this.gridCell) - this.gridMinX;
    const gy = Math.floor(py / this.gridCell) - this.gridMinY;

    let best = -1;
    let bestSq = Infinity;

    // Fast O(1) 3x3 spatial cell search
    for (let oy = -1; oy <= 1; oy++) {
      const cy = gy + oy;
      if (cy < 0 || cy >= this.gridH) continue;
      const row = cy * this.gridW;
      for (let ox = -1; ox <= 1; ox++) {
        const cx = gx + ox;
        if (cx < 0 || cx >= this.gridW) continue;
        const ci = row + cx;
        for (let k = this.gridStart[ci]; k < this.gridStart[ci + 1]; k++) {
          const idx = this.gridNodes[k];
          if (requiredComponent >= 0 && this.componentId[idx] !== requiredComponent) continue;
          const dx = this.nodeX[idx] - px;
          const dy = this.nodeY[idx] - py;
          const rawDz = this.nodeZ[idx] - pz;
          const dz = rawDz > 46 ? rawDz * 4.8 : rawDz * 1.7;
          const dSq = dx * dx + dy * dy + dz * dz;
          if (dSq < bestSq) {
            bestSq = dSq;
            best = idx;
          }
        }
      }
    }

    if (best !== -1) return best;

    // Rare fallback: full scan if point lies outside 3x3 neighborhood
    for (let i = 0; i < n; i++) {
      if (requiredComponent >= 0 && this.componentId[i] !== requiredComponent) continue;
      const dx = this.nodeX[i] - px;
      const dy = this.nodeY[i] - py;
      const rawDz = this.nodeZ[i] - pz;
      const dz = rawDz > 46 ? rawDz * 4.8 : rawDz * 1.7;
      const dSq = dx * dx + dy * dy + dz * dz;
      if (dSq < bestSq) {
        bestSq = dSq;
        best = i;
      }
    }
    return best;
  }

  /**
   * Picks the closest nav node with unobstructed line-of-sight from `pos` so bots never
   * anchor A* onto a node sitting behind a solid castle/bunker wall or up on an unreachable ledge!
   */
  nearestVisibleNode(pos: Vec3, requiredComponent = -1): number {
    const n = this.nodes.length;
    if (n === 0) return -1;
    const px = pos[0];
    const py = pos[1];
    const pz = pos[2];

    const gx = Math.floor(px / this.gridCell) - this.gridMinX;
    const gy = Math.floor(py / this.gridCell) - this.gridMinY;

    let bestVis = -1;
    let bestVisSq = Infinity;
    let bestAny = -1;
    let bestAnySq = Infinity;

    SCRATCH_P0[0] = px;
    SCRATCH_P0[1] = py;
    SCRATCH_P0[2] = pz + 18;

    for (let oy = -1; oy <= 1; oy++) {
      const cy = gy + oy;
      if (cy < 0 || cy >= this.gridH) continue;
      const row = cy * this.gridW;
      for (let ox = -1; ox <= 1; ox++) {
        const cx = gx + ox;
        if (cx < 0 || cx >= this.gridW) continue;
        const ci = row + cx;
        for (let k = this.gridStart[ci]; k < this.gridStart[ci + 1]; k++) {
          const idx = this.gridNodes[k];
          if (requiredComponent >= 0 && this.componentId[idx] !== requiredComponent) continue;
          const nx = this.nodeX[idx];
          const ny = this.nodeY[idx];
          const nz = this.nodeZ[idx];
          const dx = nx - px;
          const dy = ny - py;
          const rawDz = nz - pz;
          const dz = rawDz > 46 ? rawDz * 4.8 : rawDz * 1.7;
          const dSq = dx * dx + dy * dy + dz * dz;
          if (dSq < bestAnySq) {
            bestAnySq = dSq;
            bestAny = idx;
          }
          if (dSq < bestVisSq && rawDz < 56 && rawDz > -112) {
            SCRATCH_P1[0] = nx;
            SCRATCH_P1[1] = ny;
            SCRATCH_P1[2] = nz + 18;
            const tr = this.collider.traceRayInto(SCRATCH_P0, SCRATCH_P1, MASK_PLAYERSOLID, TR_A);
            if (!tr.hit) {
              bestVisSq = dSq;
              bestVis = idx;
            }
          }
        }
      }
    }

    if (bestVis !== -1) return bestVis;
    if (bestAny !== -1) return bestAny;
    return this.nearestNode(pos, requiredComponent);
  }

  /**
   * Fast O(1) spatial-grid search for a cover-adjacent nav node in `[minRadius..maxRadius]`
   * around `(cx, cy, cz)`, biased toward `(biasDirX, biasDirY)` (used by KOTH anchors & Siege defenders).
   */
  findCoverNodeInRing(
    cx: number,
    cy: number,
    cz: number,
    minRadius: number,
    maxRadius: number,
    biasDirX: number,
    biasDirY: number,
    seed: number,
    requiredComponent = -1,
  ): number {
    const n = this.nodes.length;
    if (n === 0) return -1;

    const minSq = minRadius * minRadius;
    const maxSq = maxRadius * maxRadius;
    const midR = (minRadius + maxRadius) * 0.5;
    const bLen = Math.hypot(biasDirX, biasDirY);
    const bdx = bLen > 0.001 ? biasDirX / bLen : 0;
    const bdy = bLen > 0.001 ? biasDirY / bLen : 0;

    const cellRadius = Math.max(1, Math.min(6, Math.ceil(maxRadius / this.gridCell) + 1));
    const gx = Math.floor(cx / this.gridCell) - this.gridMinX;
    const gy = Math.floor(cy / this.gridCell) - this.gridMinY;

    let bestIdx = -1;
    let bestScore = -Infinity;

    for (let oy = -cellRadius; oy <= cellRadius; oy++) {
      const cyCell = gy + oy;
      if (cyCell < 0 || cyCell >= this.gridH) continue;
      const row = cyCell * this.gridW;
      for (let ox = -cellRadius; ox <= cellRadius; ox++) {
        const cxCell = gx + ox;
        if (cxCell < 0 || cxCell >= this.gridW) continue;
        const ci = row + cxCell;
        for (let k = this.gridStart[ci]; k < this.gridStart[ci + 1]; k++) {
          const idx = this.gridNodes[k];
          if (requiredComponent >= 0 && this.componentId[idx] !== requiredComponent) continue;
          const dx = this.nodeX[idx] - cx;
          const dy = this.nodeY[idx] - cy;
          const dSq = dx * dx + dy * dy;
          if (dSq < minSq || dSq > maxSq) continue;
          const dz = this.nodeZ[idx] - cz;
          if (dz > 160 || dz < -160) continue;

          const dist = Math.sqrt(dSq) || 1;
          const cov = this.coverScore[idx];
          const covBonus = cov >= 1 && cov <= 4 ? 95 : cov >= 5 ? 35 : 0;
          const alignBonus = bLen > 0.001 ? ((dx * bdx + dy * bdy) / dist) * 70 : 0;
          const ringFit = -Math.abs(dist - midR) * 0.22;
          const elevBonus = dz > 16 ? Math.min(28, dz * 0.25) : 0;
          // Mild deterministic seed jitter spreads teammates cleanly across distinct cover spots
          const jitter = (((idx * 37 + seed * 17) & 15) - 7) * 3.5;
          const score = covBonus + alignBonus + ringFit + elevBonus + jitter;
          if (score > bestScore) {
            bestScore = score;
            bestIdx = idx;
          }
        }
      }
    }
    return bestIdx;
  }

  pickMidfieldNodeForLane(lane: -1 | 0 | 1, seed: number): number {
    const list = this.midfieldByLane[lane];
    if (list.length === 0) return -1;
    const span = Math.min(list.length, 10);
    return list[Math.abs(seed) % span];
  }

  /**
   * Zero-GC binary-heap A* writing node IDs & edge flags directly into caller's preallocated buffers.
   * Returns number of waypoints written (0 if direct move to goal).
   */
  findPathInto(
    startPos: Vec3,
    goalPos: Vec3,
    outIds: Int32Array,
    outFlags: Uint8Array,
    preferredLane: -1 | 0 | 1 | 99 = 99,
  ): number {
    const nCount = this.nodes.length;
    if (nCount === 0) return 0;

    // Copy inputs before any scratch-using helper (nearestVisibleNode uses SCRATCH_P0/P1)
    const sx = startPos[0];
    const sy = startPos[1];
    const sz = startPos[2];
    SCRATCH_GOAL[0] = goalPos[0];
    SCRATCH_GOAL[1] = goalPos[1];
    SCRATCH_GOAL[2] = goalPos[2];

    const startIdx = this.nearestVisibleNode(startPos);
    if (startIdx < 0) return 0;
    const startComp = this.componentId[startIdx];
    const goalIdx = this.nearestNode(SCRATCH_GOAL, startComp);
    if (goalIdx < 0 || startIdx === goalIdx) return 0;

    let stamp = ++this.searchStamp;
    if (stamp === 0x7fffffff) {
      this.seenStamp.fill(0);
      this.closedStamp.fill(0);
      stamp = this.searchStamp = 1;
    }

    const seen = this.seenStamp;
    const closed = this.closedStamp;
    const cameFrom = this.cameFrom;
    const cameFlags = this.cameFlags;
    const gScore = this.gScore;
    const fScore = this.fScore;
    const heap = this.openHeap;
    const nodeX = this.nodeX;
    const nodeY = this.nodeY;
    const nodeZ = this.nodeZ;
    const laneArr = this.lane;
    const edgeStart = this.edgeStart;
    const edgeTo = this.edgeTo;
    const edgeCost = this.edgeCost;
    const edgeFlags = this.edgeFlags;

    const gx = nodeX[goalIdx];
    const gy = nodeY[goalIdx];
    const gz = nodeZ[goalIdx];

    seen[startIdx] = stamp;
    cameFrom[startIdx] = -1;
    cameFlags[startIdx] = 0;
    gScore[startIdx] = 0;
    const sdx = nodeX[startIdx] - gx;
    const sdy = nodeY[startIdx] - gy;
    const sdz = nodeZ[startIdx] - gz;
    const startH = Math.sqrt(sdx * sdx + sdy * sdy + sdz * sdz);
    fScore[startIdx] = startH;

    let heapSize = 0;
    const heapCap = heap.length;
    const pushHeap = (nodeIdx: number) => {
      if (heapSize >= heapCap) return;
      let i = heapSize++;
      heap[i] = nodeIdx;
      while (i > 0) {
        const parent = (i - 1) >> 1;
        if (fScore[heap[parent]] <= fScore[heap[i]]) break;
        const tmp = heap[parent];
        heap[parent] = heap[i];
        heap[i] = tmp;
        i = parent;
      }
    };
    const popHeap = (): number => {
      const top = heap[0];
      heapSize--;
      if (heapSize > 0) {
        heap[0] = heap[heapSize];
        let i = 0;
        for (;;) {
          const l = (i << 1) + 1;
          const r = l + 1;
          let smallest = i;
          if (l < heapSize && fScore[heap[l]] < fScore[heap[smallest]]) smallest = l;
          if (r < heapSize && fScore[heap[r]] < fScore[heap[smallest]]) smallest = r;
          if (smallest === i) break;
          const tmp = heap[i];
          heap[i] = heap[smallest];
          heap[smallest] = tmp;
          i = smallest;
        }
      }
      return top;
    };

    pushHeap(startIdx);
    let bestReached = startIdx;
    let bestReachedDist = startH;
    let expansions = 0;
    const dense = nCount > 1000;
    const maxExpansions = Math.min(nCount, dense ? 1400 : 800);
    const hWeight = dense ? 1.22 : 1.15;
    const lanePenalty = this.cellSize >= 104 ? 1.05 : 1.14;

    while (heapSize > 0 && expansions < maxExpansions) {
      const current = popHeap();
      if (closed[current] === stamp) continue;
      if (current === goalIdx) {
        bestReached = current;
        break;
      }
      closed[current] = stamp;
      expansions++;

      const cdx = nodeX[current] - gx;
      const cdy = nodeY[current] - gy;
      const cdz = nodeZ[current] - gz;
      const curH = Math.sqrt(cdx * cdx + cdy * cdy + cdz * cdz);
      if (curH < bestReachedDist) {
        bestReachedDist = curH;
        bestReached = current;
      }

      const curG = gScore[current];
      const eEnd = edgeStart[current + 1];
      for (let e = edgeStart[current]; e < eEnd; e++) {
        const nb = edgeTo[e];
        if (closed[nb] === stamp) continue;
        // Subtle lane-cohesion bias spreads teammates naturally across Left / Center / Right lanes!
        let stepCost = edgeCost[e];
        if (preferredLane !== 99 && laneArr[nb] !== preferredLane) {
          stepCost *= lanePenalty;
        }
        const tentative = curG + stepCost;
        if (seen[nb] !== stamp || tentative < gScore[nb]) {
          seen[nb] = stamp;
          cameFrom[nb] = current;
          cameFlags[nb] = edgeFlags[e];
          gScore[nb] = tentative;
          const ndx = nodeX[nb] - gx;
          const ndy = nodeY[nb] - gy;
          const ndz = nodeZ[nb] - gz;
          fScore[nb] = tentative + Math.sqrt(ndx * ndx + ndy * ndy + ndz * ndz) * hWeight;
          pushHeap(nb);
        }
      }
    }

    if (bestReached === startIdx) return 0;

    // Reconstruct reversed into outIds, then reverse in-place (zero heap alloc!)
    let count = 0;
    let cur = bestReached;
    const maxOut = outIds.length;
    while (cur !== -1 && cur !== startIdx && count < maxOut) {
      outIds[count] = cur;
      outFlags[count] = cameFlags[cur];
      count++;
      cur = cameFrom[cur];
    }

    // Keep startIdx as first waypoint when bot is offset from it (>48u) so bots round doorways cleanly!
    const distToStartSq =
      (nodeX[startIdx] - sx) * (nodeX[startIdx] - sx) +
      (nodeY[startIdx] - sy) * (nodeY[startIdx] - sy) +
      (nodeZ[startIdx] - sz) * (nodeZ[startIdx] - sz) * 0.25;
    if (distToStartSq > 48 * 48 && count < maxOut) {
      outIds[count] = startIdx;
      outFlags[count] = 0;
      count++;
    }

    for (let l = 0, r = count - 1; l < r; l++, r--) {
      const ti = outIds[l];
      outIds[l] = outIds[r];
      outIds[r] = ti;
      const tf = outFlags[l];
      outFlags[l] = outFlags[r];
      outFlags[r] = tf;
    }
    return count;
  }

  findPath(startPos: Vec3, goalPos: Vec3): Vec3[] {
    const ids = new Int32Array(MAX_PATH_LEN);
    const flags = new Uint8Array(MAX_PATH_LEN);
    const count = this.findPathInto(startPos, goalPos, ids, flags);
    if (count === 0) return [goalPos];
    const path: Vec3[] = new Array(count + 1);
    for (let i = 0; i < count; i++) {
      path[i] = this.nodes[ids[i]].pos;
    }
    path[count] = goalPos;
    return path;
  }
}

const BOT_CALLSIGNS = [
  '[BOT] Blitz',
  '[BOT] Jitspoe',
  '[BOT] eR33t-Snake',
  '[BOT] DoritoKing',
  '[BOT] CockerPro',
  '[BOT] BunkerRat',
  '[BOT] RampSlide',
  '[BOT] SnapShot',
  '[BOT] MidLane',
  '[BOT] ArcticFox',
  '[BOT] PaintRope',
  '[BOT] FlagRun',
];

interface BotMemory {
  role: BotRole;
  lane: -1 | 0 | 1;
  stagger: number;
  escortCarrierId: string | null;
  priorityThreatId: string | null;
  rolloutKind: RolloutTargetKind;
  // Preallocated zero-GC path buffer
  pathIds: Int32Array;
  pathFlags: Uint8Array;
  pathLen: number;
  pathIdx: number;
  goalX: number;
  goalY: number;
  goalZ: number;
  nextRepathMs: number;
  // Breakout / tactical timing
  spawnTimeMs: number;
  wasAlive: boolean;
  // Combat, snap-shooting & CO2-gated suppression state
  targetId: string | null;
  targetDistSq: number;
  hadTargetLastTick: boolean;
  firstSeenMs: number;
  lastSeenMs: number;
  lastSeenX: number;
  lastSeenY: number;
  lastSeenZ: number;
  lastShotSeq: number;
  suppressBallsRemaining: number;
  suppressUntilMs: number;
  suppressAimOffsetX: number;
  suppressAimOffsetY: number;
  wasSuppressing: boolean;
  snapState: BunkerSnapState;
  openBurstState: OpenBurstState;
  muzzleClear: boolean;
  nextGrenadeTryMs: number;
  aimErrorYaw: number;
  aimErrorPitch: number;
  aimTargetYawErr: number;
  aimTargetPitchErr: number;
  nextJitterMs: number;
  // Movement / jitmove state
  strafeSign: number;
  nextStrafeFlipMs: number;
  airStrafeSign: number;
  wasOnGround: boolean;
  slideUntilMs: number;
  slideCooldownMs: number;
  // Stuck detection over 800ms window + crisp sidestep/jump/reroute recovery
  checkX: number;
  checkY: number;
  checkZ: number;
  prevZ: number;
  padFlightUntilMs: number;
  nextStuckCheckMs: number;
  stuckCount: number;
  unstuckUntilMs: number;
  // Wave 2: CO2 noAir, dropped gear detour, sliding door pause, and breakable shattering
  wasNoAir: boolean;
  detourActive: boolean;
  doorWaitStartMs: number;
  breakTargetActive: boolean;
  breakTargetX: number;
  breakTargetY: number;
  breakTargetZ: number;
  breakWaitStartMs: number;
  // Wave 6: KOTH / TDM / Siege / Pong tactical state (zero-GC primitive fields)
  wave6Role: Wave6TacticalRole | null;
  wave6LanePref: -1 | 0 | 1 | 99;
  wave6RepathMs: number;
  shootingPongOrb: boolean;
  nextSmokeTryMs: number;
  tacticalGrenadeActive: boolean;
  tacticalGrenadeX: number;
  tacticalGrenadeY: number;
  tacticalGrenadeZ: number;
  tacticalSmokeActive: boolean;
  tacticalSmokeX: number;
  tacticalSmokeY: number;
  tacticalSmokeZ: number;
  // Wave 9: Human-aware flag yield & final-60s endgame urgency state
  endgameUrgent: boolean;
  yieldingFlagToHumanId: string | null;
}

function wrapAngleDelta(delta: number): number {
  let d = delta;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return d;
}

export class BotDirector {
  readonly nav: BspNavGraph;
  private readonly memories = new Map<string, BotMemory>();
  private readonly playersBuf: SimPlayer[] = [];
  private readonly teamAssignCount: Record<TeamId, number> = { 1: 0, 2: 0, 3: 0, 4: 0 };
  private readonly teamBaseCenters: (Vec3 | null)[] = [null, null, null, null, null];
  private botCounter = 0;

  // Per-tick tactical role coordination caches (zero alloc, full 4-team support!)
  private readonly interceptAssigned: Record<TeamId, number> = { 1: 0, 2: 0, 3: 0, 4: 0 };
  private readonly escortAssigned: Record<TeamId, boolean> = { 1: false, 2: false, 3: false, 4: false };
  private readonly returnAssigned: Record<TeamId, boolean> = { 1: false, 2: false, 3: false, 4: false };
  private readonly aliveCounts = new Int32Array(5);
  private readonly friendlyCarriers: (SimPlayer | null)[] = [null, null, null, null, null];
  private readonly ourFlagStolenBy: (SimPlayer | null)[] = [null, null, null, null, null];
  private readonly ourFlagDropped: boolean[] = [false, false, false, false, false];
  private readonly anyCarriers: SimPlayer[] = [];
  private readonly arenaCenterX: number;
  private readonly arenaCenterY: number;
  private readonly nearestNodeBound: (pos: Vec3) => number;
  private readonly roleAssignCb: (
    botId: string,
    role: BotRole,
    lane: -1 | 0 | 1,
    escortCarrierId: string | null,
  ) => void;

  constructor(private readonly world: MatchWorld) {
    let cached = NAV_GRAPH_CACHE.get(world.map);
    if (!cached) {
      cached = new BspNavGraph(world.map, world.collider);
      NAV_GRAPH_CACHE.set(world.map, cached);
    }
    this.nav = cached;
    for (let i = 0; i < world.map.bases.length; i++) {
      const b = world.map.bases[i];
      if (!this.teamBaseCenters[b.team]) {
        this.teamBaseCenters[b.team] = b.center;
      }
    }
    const tCount = this.nav.activeTeamCount;
    let cx = 0;
    let cy = 0;
    for (let t = 1; t <= tCount; t++) {
      const anc = this.teamBaseCenters[t] ?? this.nav.teamAnchors[t as TeamId];
      cx += anc[0];
      cy += anc[1];
    }
    this.arenaCenterX = cx / tCount;
    this.arenaCenterY = cy / tCount;
    this.nearestNodeBound = (pos: Vec3) => this.nav.nearestNode(pos);
    this.roleAssignCb = (botId, role, lane, escortCarrierId) => {
      const p = this.world.players.get(botId);
      if (!p) return;
      const mem = this.getMemory(p, this.world.serverTimeMs);
      const prevEscort = mem.escortCarrierId;
      const prevRole = mem.role;
      mem.role = role;
      mem.lane = lane;
      mem.escortCarrierId = escortCarrierId;
      if (prevEscort !== escortCarrierId || (prevRole !== role && role === 'escort')) {
        // Immediately pivot pathing when a teammate grabs or drops a flag!
        mem.nextRepathMs = 0;
        mem.priorityThreatId = null;
      }
    };
  }

  /**
   * Read-only diagnostic snapshot of a bot's current tactical state (for telemetry & testing).
   */
  getBotTacticalSnapshot(botId: string): BotTacticalSnapshot | null {
    const bot = this.world.players.get(botId);
    const mem = this.memories.get(botId);
    if (!bot || !mem) return null;
    const now = this.world.serverTimeMs;
    return {
      botId,
      team: bot.team,
      role: mem.role,
      lane: mem.lane,
      rolloutActive:
        bot.alive &&
        !bot.carryingFlagId &&
        now - mem.spawnTimeMs < OPENING_ROLLOUT_DURATION_MS &&
        mem.rolloutKind !== 'none',
      rolloutKind: mem.rolloutKind,
      snapPhase: mem.snapState.phase,
      snapShotsRemaining: mem.snapState.shotsRemaining,
      suppressing: mem.wasSuppressing,
      suppressBallsRemaining: mem.suppressBallsRemaining,
      escortingCarrierId: mem.escortCarrierId,
      endgameUrgent: mem.endgameUrgent,
      yieldingFlagToHumanId: mem.yieldingFlagToHumanId,
    };
  }

  /**
   * Read-only Wave 6 diagnostic snapshot for KOTH, TDM, Siege, & Pong tactical state.
   */
  getBotWave6Diagnostics(botId: string): Wave6BotDiagnostics | null {
    const modeKind = getWave6ModeKind(String(this.world.mode));
    if (!modeKind) return null;
    const bot = this.world.players.get(botId);
    const mem = this.memories.get(botId);
    if (!bot || !mem || !mem.wave6Role) return null;
    return {
      botId,
      team: bot.team,
      modeKind,
      modeRole: mem.wave6Role,
      shootingPongOrb: mem.shootingPongOrb,
      priorityEnemyId: mem.priorityThreatId,
    };
  }

  nextBotCallsign(): string {
    const idx = this.botCounter++;
    const base = BOT_CALLSIGNS[idx % BOT_CALLSIGNS.length];
    return idx >= BOT_CALLSIGNS.length ? `${base}#${Math.floor(idx / BOT_CALLSIGNS.length) + 1}` : base;
  }

  private getMemory(bot: SimPlayer, now: number): BotMemory {
    let mem = this.memories.get(bot.id);
    if (!mem) {
      const ord = this.teamAssignCount[bot.team]++;
      // Balanced competitive 4-role squad: 0=Mid Runner, 1=Escort/Support, 2=Flanker, 3=Anchor
      const roleOrder: readonly BotRole[] = ['runner', 'escort', 'flanker', 'anchor'];
      const laneOrder: readonly (-1 | 0 | 1)[] = [0, 1, -1, 0, -1, 1];
      const initStrafeSign = ord % 2 === 0 ? 1 : -1;
      mem = {
        role: roleOrder[ord % roleOrder.length],
        lane: laneOrder[ord % laneOrder.length],
        stagger: bot.slot & 3,
        escortCarrierId: null,
        priorityThreatId: null,
        rolloutKind: 'none',
        pathIds: new Int32Array(MAX_PATH_LEN),
        pathFlags: new Uint8Array(MAX_PATH_LEN),
        pathLen: 0,
        pathIdx: 0,
        goalX: bot.pmove.origin[0],
        goalY: bot.pmove.origin[1],
        goalZ: bot.pmove.origin[2],
        nextRepathMs: 0,
        spawnTimeMs: now,
        wasAlive: false,
        targetId: null,
        targetDistSq: Infinity,
        hadTargetLastTick: false,
        firstSeenMs: 0,
        lastSeenMs: -10000,
        lastSeenX: 0,
        lastSeenY: 0,
        lastSeenZ: 0,
        lastShotSeq: bot.shotSeq,
        suppressBallsRemaining: 0,
        suppressUntilMs: 0,
        suppressAimOffsetX: 0,
        suppressAimOffsetY: 0,
        wasSuppressing: false,
        snapState: {
          phase: 'open',
          phaseEndMs: 0,
          shotsRemaining: 3,
          strafeSign: initStrafeSign,
          peeksCompleted: 0,
          slideUntilMs: 0,
          slideCooldownMs: 0,
        },
        openBurstState: {
          shotsRemaining: 4,
          pauseUntilMs: 0,
          burstsCompleted: 0,
        },
        muzzleClear: true,
        nextGrenadeTryMs: now + 3500 + (ord % 4) * 1400,
        aimErrorYaw: 0,
        aimErrorPitch: 0,
        aimTargetYawErr: 0,
        aimTargetPitchErr: 0,
        nextJitterMs: 0,
        strafeSign: initStrafeSign,
        nextStrafeFlipMs: now + 600,
        airStrafeSign: initStrafeSign,
        wasOnGround: true,
        slideUntilMs: 0,
        slideCooldownMs: 0,
        checkX: bot.pmove.origin[0],
        checkY: bot.pmove.origin[1],
        checkZ: bot.pmove.origin[2],
        prevZ: bot.pmove.origin[2],
        padFlightUntilMs: 0,
        nextStuckCheckMs: now + STUCK_WINDOW_MS,
        stuckCount: 0,
        unstuckUntilMs: 0,
        wasNoAir: false,
        detourActive: false,
        doorWaitStartMs: 0,
        breakTargetActive: false,
        breakTargetX: 0,
        breakTargetY: 0,
        breakTargetZ: 0,
        breakWaitStartMs: 0,
        wave6Role: null,
        wave6LanePref: 99,
        wave6RepathMs: 850,
        shootingPongOrb: false,
        nextSmokeTryMs: now + 2200 + (ord % 4) * 1100,
        tacticalGrenadeActive: false,
        tacticalGrenadeX: 0,
        tacticalGrenadeY: 0,
        tacticalGrenadeZ: 0,
        tacticalSmokeActive: false,
        tacticalSmokeX: 0,
        tacticalSmokeY: 0,
        tacticalSmokeZ: 0,
        endgameUrgent: false,
        yieldingFlagToHumanId: null,
      };
      this.memories.set(bot.id, mem);
    }
    return mem;
  }

  private isLineBlockedByDoor(a: Vec3, b: Vec3, doors: readonly DoorSnapshot[]): boolean {
    const n = doors.length;
    if (n === 0) return false;
    const ax = a[0];
    const ay = a[1];
    const az = a[2];
    const bx = b[0];
    const by = b[1];
    const bz = b[2];
    const rMinX = ax < bx ? ax : bx;
    const rMaxX = ax > bx ? ax : bx;
    const rMinY = ay < by ? ay : by;
    const rMaxY = ay > by ? ay : by;
    for (let i = 0; i < n; i++) {
      const d = doors[i];
      if (d.state === 'open') continue;
      if (rMaxX < d.mins[0] || rMinX > d.maxs[0] || rMaxY < d.mins[1] || rMinY > d.maxs[1]) continue;
      if (
        segmentHitsAabb(
          ax,
          ay,
          az,
          bx,
          by,
          bz,
          d.mins[0],
          d.mins[1],
          d.mins[2],
          d.maxs[0],
          d.maxs[1],
          d.maxs[2],
        ) >= 0
      ) {
        return true;
      }
    }
    return false;
  }

  private hasLineOfSight(eye: Vec3, other: SimPlayer, distSq: number, doors: readonly DoorSnapshot[]): boolean {
    const ox = other.pmove.origin[0];
    const oy = other.pmove.origin[1];
    const oz = other.pmove.origin[2];
    SCRATCH_EYE_B[0] = ox;
    SCRATCH_EYE_B[1] = oy;
    SCRATCH_EYE_B[2] = oz + (other.pmove.ducked ? 0 : 14);
    if (
      !this.world.isLineBlockedBySmoke(eye, SCRATCH_EYE_B) &&
      !this.isLineBlockedByDoor(eye, SCRATCH_EYE_B, doors)
    ) {
      const tr = this.world.collider.traceRayInto(eye, SCRATCH_EYE_B, MASK_SHOT, TR_LOS);
      if (!tr.hit) return true;
    }
    // Check head peek over waist-high bunkers within medium range
    if (!other.pmove.ducked && distSq < 1150 * 1150) {
      SCRATCH_EYE_B[2] = oz + STAND_EYE_Z + 4;
      if (
        !this.world.isLineBlockedBySmoke(eye, SCRATCH_EYE_B) &&
        !this.isLineBlockedByDoor(eye, SCRATCH_EYE_B, doors)
      ) {
        const trHead = this.world.collider.traceRayInto(eye, SCRATCH_EYE_B, MASK_SHOT, TR_LOS);
        if (!trHead.hit) return true;
      }
    }
    return false;
  }

  private findNearestCo2Goal(bot: SimPlayer, myComp: number, now: number, outGoal: Vec3): boolean {
    const bx = bot.pmove.origin[0];
    const by = bot.pmove.origin[1];
    const bz = bot.pmove.origin[2];
    let bestScore = Infinity;
    let found = false;

    const pickups = this.world.pickups;
    for (let i = 0; i < pickups.length; i++) {
      const pk = pickups[i];
      if (!pk.available || pk.kind !== 'co2') continue;
      const pn = this.nav.nearestNode(pk.origin);
      const reachable = pn < 0 || myComp < 0 || this.nav.componentId[pn] === myComp;
      const d = Math.hypot(pk.origin[0] - bx, pk.origin[1] - by, (pk.origin[2] - bz) * 1.5);
      const score = reachable ? d : d + 100000;
      if (score < bestScore) {
        bestScore = score;
        outGoal[0] = pk.origin[0];
        outGoal[1] = pk.origin[1];
        outGoal[2] = pk.origin[2];
        found = true;
      }
    }

    const dropped = this.world.droppedItems;
    for (let i = 0; i < dropped.length; i++) {
      const item = dropped[i];
      if (!item.grounded || item.kind !== 'co2') continue;
      if (item.dropperId === bot.id && now - item.spawnedAtMs < 500) continue;
      const dn = this.nav.nearestNode(item.origin);
      const reachable = dn < 0 || myComp < 0 || this.nav.componentId[dn] === myComp;
      const d = Math.hypot(item.origin[0] - bx, item.origin[1] - by, (item.origin[2] - bz) * 1.5);
      const score = reachable ? d : d + 100000;
      if (score < bestScore) {
        bestScore = score;
        outGoal[0] = item.origin[0];
        outGoal[1] = item.origin[1];
        outGoal[2] = item.origin[2];
        found = true;
      }
    }

    return found && bestScore < 100000;
  }

  private findNearbyDroppedGearGoal(bot: SimPlayer, now: number, outGoal: Vec3): boolean {
    const dropped = this.world.droppedItems;
    const count = dropped.length;
    if (count === 0) return false;

    const bx = bot.pmove.origin[0];
    const by = bot.pmove.origin[1];
    const bz = bot.pmove.origin[2];
    const curMarkerRank = MARKER_RANK[bot.marker];
    const curBarrelRank = BARREL_RANK[bot.barrel];
    const spareTotal =
      bot.co2Spares.g12 + bot.co2Spares.oz7 + bot.co2Spares.oz12 + bot.co2Spares.oz20;
    const needCo2 =
      bot.noAir ||
      (bot.co2Max > 0 && bot.co2 / bot.co2Max < 0.35) ||
      spareTotal <= 1;

    let bestDistSq = 160 * 160;
    let found = false;

    for (let i = 0; i < count; i++) {
      const item = dropped[i];
      if (!item.grounded) continue;
      if (item.dropperId === bot.id && now - item.spawnedAtMs < 600) continue;

      let desirable = false;
      if (item.kind === 'marker') {
        desirable = MARKER_RANK[normalizeMarkerId(item.subtype, 'pgp')] > curMarkerRank;
      } else if (item.kind === 'co2') {
        desirable = needCo2;
      } else if (item.kind === 'barrel') {
        desirable = BARREL_RANK[normalizeBarrelId(item.subtype, 'none')] > curBarrelRank;
      } else if (item.kind === 'hopper') {
        desirable = normalizeHopperCapacity(item.subtype) > bot.hopperMax;
      }
      if (!desirable) continue;

      const dx = item.origin[0] - bx;
      const dy = item.origin[1] - by;
      const dz = item.origin[2] - bz;
      if (dz > 64 || dz < -64) continue;
      const dSq = dx * dx + dy * dy;
      if (dSq >= bestDistSq) continue;

      // Confirm clear path so bots never slam into a wall trying to grab gear behind cover
      SCRATCH_P0[0] = bx;
      SCRATCH_P0[1] = by;
      SCRATCH_P0[2] = bz + 16;
      SCRATCH_P1[0] = item.origin[0];
      SCRATCH_P1[1] = item.origin[1];
      SCRATCH_P1[2] = item.origin[2] + 12;
      const tr = this.world.collider.traceRayInto(SCRATCH_P0, SCRATCH_P1, MASK_PLAYERSOLID, TR_A);
      if (tr.hit) continue;

      bestDistSq = dSq;
      outGoal[0] = item.origin[0];
      outGoal[1] = item.origin[1];
      outGoal[2] = item.origin[2];
      found = true;
    }

    return found;
  }

  private pickEnemyCarrierToIntercept(bot: SimPlayer): SimPlayer | null {
    const team = bot.team;
    // Priority 1: enemy carrying OUR team's own flag!
    const thief = this.ourFlagStolenBy[team];
    if (thief && thief.alive && thief.team !== team) {
      return thief;
    }

    // Priority 2: closest enemy carrying any flag (neutral center flag or rival team's flag)
    const carriers = this.anyCarriers;
    const count = carriers.length;
    if (count === 0) return null;

    const bx = bot.pmove.origin[0];
    const by = bot.pmove.origin[1];
    const isFourTeam = this.world.activeTeamCount === 4;
    let best: SimPlayer | null = null;
    let bestDistSq = isFourTeam ? 950 * 950 : Infinity;

    for (let i = 0; i < count; i++) {
      const c = carriers[i];
      if (c.team === team) continue;
      const dx = c.pmove.origin[0] - bx;
      const dy = c.pmove.origin[1] - by;
      const dSq = dx * dx + dy * dy;
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        best = c;
      }
    }
    return best;
  }

  private pickMidfieldNode(lane: -1 | 0 | 1, seed: number): number {
    const list = this.nav.midfieldByLane[lane];
    if (list.length > 0) {
      const topSpan = Math.min(list.length, 10);
      return list[Math.abs(seed) % topSpan];
    }
    return -1;
  }

  private pickHighGroundNode(seed: number): number {
    const list = this.nav.highGroundNodes;
    if (list.length > 0) {
      const topSpan = Math.min(list.length, 8);
      return list[Math.abs(seed) % topSpan];
    }
    return this.pickMidfieldNode(0, seed);
  }

  private pickCoverNode(list: readonly number[], seed: number): number {
    if (list.length === 0) return -1;
    const topSpan = Math.min(list.length, 8);
    return list[Math.abs(seed) % topSpan];
  }

  private setGoal(mem: BotMemory, x: number, y: number, z: number): void {
    mem.goalX = x;
    mem.goalY = y;
    mem.goalZ = z;
  }

  private chooseGoalInto(
    bot: SimPlayer,
    mem: BotMemory,
    players: SimPlayer[],
    now: number,
    wave6Kind: Wave6ModeKind | null = null,
    wave6State: ModeRuntimeState | null = null,
  ): void {
    const team = bot.team;
    const mode = this.world.mode;
    const isInstagib = mode === 'instagib';
    const isFourTeam = this.world.activeTeamCount === 4;
    const friendlyCarrier = this.friendlyCarriers[team];
    const bx = bot.pmove.origin[0];
    const by = bot.pmove.origin[1];
    mem.detourActive = false;
    mem.tacticalGrenadeActive = false;
    mem.tacticalSmokeActive = false;
    mem.yieldingFlagToHumanId = null;
    const endgameUrgent = evaluateEndgameUrgencyInto(this.world, team, SCRATCH_ENDGAME);
    mem.endgameUrgent = endgameUrgent;

    // 1. Carrying flag -> sprint home to OUR team's base to capture!
    if (bot.carryingFlagId) {
      const homeBase = this.teamBaseCenters[team] ?? this.nav.teamAnchors[team];
      if (homeBase) {
        this.setGoal(mem, homeBase[0], homeBase[1], homeBase[2]);
        return;
      }
    }

    // 1b. Out of CO2 (`noAir`): prioritize nearest available CO2 map pickup or grounded dropped CO2!
    if (bot.noAir && !isInstagib) {
      const myNode = this.nav.nearestNode(bot.pmove.origin);
      const myComp = myNode >= 0 ? this.nav.componentId[myNode] : this.nav.mainComponent;
      if (this.findNearestCo2Goal(bot, myComp, now, SCRATCH_GOAL)) {
        this.setGoal(mem, SCRATCH_GOAL[0], SCRATCH_GOAL[1], SCRATCH_GOAL[2]);
        return;
      }
    }

    // 1b2. Wave 6 Modes (`koth` / `tdm` / `siege` / `pong`) dedicated tactical dispatch!
    if (wave6Kind) {
      mem.priorityThreatId = null;
      mem.rolloutKind = 'none';
      const ctx: Wave6GoalContext = {
        world: this.world,
        nav: this.nav,
        modeKind: wave6Kind,
        modeState: wave6State,
        bot,
        players,
        teamBaseCenters: this.teamBaseCenters,
        arenaCenterX: this.arenaCenterX,
        arenaCenterY: this.arenaCenterY,
        now,
        teamOrd: getPreparedTeamOrd(bot.slot),
        teamBotCount: getPreparedTeamBotCount(bot.team),
        isDesignatedSweeper: isPreparedPongSweeper(bot.team, bot.slot),
        assignedLane: mem.lane,
        nextGrenadeTryMs: mem.nextGrenadeTryMs,
        nextSmokeTryMs: mem.nextSmokeTryMs,
      };
      chooseWave6ModeGoalInto(ctx, SCRATCH_WAVE6_GOAL);
      if (SCRATCH_WAVE6_GOAL.handled) {
        mem.wave6Role = SCRATCH_WAVE6_GOAL.modeRole;
        mem.wave6LanePref = SCRATCH_WAVE6_GOAL.preferredLane;
        mem.wave6RepathMs = endgameUrgent
          ? Math.max(260, Math.round(SCRATCH_WAVE6_GOAL.repathIntervalMs * 0.75))
          : SCRATCH_WAVE6_GOAL.repathIntervalMs;
        mem.priorityThreatId = SCRATCH_WAVE6_GOAL.priorityEnemyId;
        if (SCRATCH_WAVE6_GOAL.grenadeTargetActive) {
          mem.tacticalGrenadeActive = true;
          mem.tacticalGrenadeX = SCRATCH_WAVE6_GOAL.grenadeTargetX;
          mem.tacticalGrenadeY = SCRATCH_WAVE6_GOAL.grenadeTargetY;
          mem.tacticalGrenadeZ = SCRATCH_WAVE6_GOAL.grenadeTargetZ;
        }
        if (SCRATCH_WAVE6_GOAL.smokeTargetActive) {
          mem.tacticalSmokeActive = true;
          mem.tacticalSmokeX = SCRATCH_WAVE6_GOAL.smokeTargetX;
          mem.tacticalSmokeY = SCRATCH_WAVE6_GOAL.smokeTargetY;
          mem.tacticalSmokeZ = SCRATCH_WAVE6_GOAL.smokeTargetZ;
        }
        // Wave 9 Final-60s Endgame Urgency: pull passive anchors/pickup shoppers directly onto objective!
        if (
          endgameUrgent &&
          wave6Kind === 'koth' &&
          wave6State?.hillOrigin &&
          (wave6State.hillOwnerTeam !== team || wave6State.hillContested === true) &&
          SCRATCH_WAVE6_GOAL.modeRole === 'perimeter_anchor'
        ) {
          mem.wave6Role = 'hill_rusher';
          mem.wave6LanePref = 99;
          this.setGoal(
            mem,
            wave6State.hillOrigin[0],
            wave6State.hillOrigin[1],
            wave6State.hillOrigin[2],
          );
          return;
        }
        if (
          endgameUrgent &&
          wave6Kind === 'siege' &&
          wave6State?.siegeObjectiveOrigin &&
          wave6State.attackerTeam === team &&
          SCRATCH_WAVE6_GOAL.modeRole === 'siege_attacker'
        ) {
          mem.wave6Role = 'siege_breacher';
          mem.wave6LanePref = 99;
          this.setGoal(
            mem,
            wave6State.siegeObjectiveOrigin[0],
            wave6State.siegeObjectiveOrigin[1],
            wave6State.siegeObjectiveOrigin[2],
          );
          return;
        }
        if (
          endgameUrgent &&
          wave6Kind === 'tdm' &&
          SCRATCH_WAVE6_GOAL.modeRole === 'pickup_opportunist'
        ) {
          let urgentEnemy: SimPlayer | null = null;
          let urgentDistSq = Infinity;
          for (let i = 0; i < players.length; i++) {
            const p = players[i];
            if (!p.alive || p.isSpectator || p.team === team) continue;
            const dSq = (p.pmove.origin[0] - bx) ** 2 + (p.pmove.origin[1] - by) ** 2;
            if (dSq < urgentDistSq) {
              urgentDistSq = dSq;
              urgentEnemy = p;
            }
          }
          if (urgentEnemy) {
            mem.wave6Role = 'lane_hunter';
            mem.wave6LanePref = 99;
            this.setGoal(
              mem,
              urgentEnemy.pmove.origin[0],
              urgentEnemy.pmove.origin[1],
              urgentEnemy.pmove.origin[2],
            );
            return;
          }
        }
        this.setGoal(mem, SCRATCH_WAVE6_GOAL.goalX, SCRATCH_WAVE6_GOAL.goalY, SCRATCH_WAVE6_GOAL.goalZ);
        return;
      }
    } else {
      mem.wave6Role = null;
    }

    // 1c. Opportunistic nearby safe dropped upgrade / needed CO2 within ~160u (skipped during final-60s urgency!)
    if (!endgameUrgent && !isInstagib && !mem.targetId && this.findNearbyDroppedGearGoal(bot, now, SCRATCH_GOAL)) {
      mem.detourActive = true;
      this.setGoal(mem, SCRATCH_GOAL[0], SCRATCH_GOAL[1], SCRATCH_GOAL[2]);
      return;
    }

    // 2. CTF tactical coordination (coordinated escort, return, intercept, rollout & multi-team flag assault)
    mem.priorityThreatId = null;
    mem.rolloutKind = 'none';
    if (mode === 'ctf' && this.world.flags.length > 0) {
      // 2a. Dedicated ESCORT shadows & screens our live friendly flag carrier (2-team AND 4-team CTF)!
      if (mem.role === 'escort' && friendlyCarrier && friendlyCarrier.id !== bot.id) {
        this.escortAssigned[team] = true;
        computeEscortGoalInto(
          bot,
          friendlyCarrier,
          this.teamBaseCenters[team] ?? this.nav.teamAnchors[team],
          players,
          SCRATCH_ESCORT_OUT,
        );
        mem.priorityThreatId = SCRATCH_ESCORT_OUT.priorityThreatId;
        this.setGoal(mem, SCRATCH_ESCORT_OUT.goalX, SCRATCH_ESCORT_OUT.goalY, SCRATCH_ESCORT_OUT.goalZ);
        return;
      }

      // 2b. Return dropped friendly flag immediately (anchor gets first dibs!)
      if (!this.returnAssigned[team] && (mem.role === 'anchor' || this.aliveCounts[team] <= 2)) {
        for (let i = 0; i < this.world.flags.length; i++) {
          const fl = this.world.flags[i];
          if (fl.team === team && fl.state === 'dropped') {
            this.returnAssigned[team] = true;
            this.setGoal(mem, fl.origin[0], fl.origin[1], fl.origin[2]);
            return;
          }
        }
      }

      // 2c. Intercept enemy flag carrier! (Flankers & anchors collapse; never steals active escort off our carrier!)
      const maxInterceptors = isFourTeam ? 1 : 2;
      const enemyCarrier =
        this.interceptAssigned[team] < maxInterceptors ? this.pickEnemyCarrierToIntercept(bot) : null;
      if (enemyCarrier) {
        this.interceptAssigned[team]++;
        const ex = enemyCarrier.pmove.origin[0];
        const ey = enemyCarrier.pmove.origin[1];
        const ez = enemyCarrier.pmove.origin[2];
        const distToCarrier = Math.hypot(ex - bx, ey - by);
        const enemyBase = this.teamBaseCenters[enemyCarrier.team];
        if (enemyBase && distToCarrier > 360) {
          // Lead intercept point 220u ahead toward enemy capture base!
          const toBaseX = enemyBase[0] - ex;
          const toBaseY = enemyBase[1] - ey;
          const toBaseLen = Math.hypot(toBaseX, toBaseY) || 1;
          const lead = Math.min(240, toBaseLen * 0.45);
          this.setGoal(mem, ex + (toBaseX / toBaseLen) * lead, ey + (toBaseY / toBaseLen) * lead, ez);
        } else {
          this.setGoal(mem, ex, ey, ez);
        }
        return;
      }

      // 2c-fallback. Any non-escort still grabs dropped friendly flag if anchor wasn't alive
      if (!this.returnAssigned[team]) {
        for (let i = 0; i < this.world.flags.length; i++) {
          const fl = this.world.flags[i];
          if (fl.team === team && fl.state === 'dropped') {
            this.returnAssigned[team] = true;
            this.setGoal(mem, fl.origin[0], fl.origin[1], fl.origin[2]);
            return;
          }
        }
      }

      // 2c-fallback2. Safety fallback if friendly carrier exists and no escort ran yet
      if (friendlyCarrier && friendlyCarrier.id !== bot.id && !this.escortAssigned[team]) {
        this.escortAssigned[team] = true;
        computeEscortGoalInto(
          bot,
          friendlyCarrier,
          this.teamBaseCenters[team] ?? this.nav.teamAnchors[team],
          players,
          SCRATCH_ESCORT_OUT,
        );
        mem.priorityThreatId = SCRATCH_ESCORT_OUT.priorityThreatId;
        this.setGoal(mem, SCRATCH_ESCORT_OUT.goalX, SCRATCH_ESCORT_OUT.goalY, SCRATCH_ESCORT_OUT.goalZ);
        return;
      }

      // 2d. Opening Strafe-Jump Rollout (first 3.6s off spawn; bypassed during final-60s endgame urgency!):
      //     Flankers & Escorts race for midfield power markers (Carbine/Automag/Autococker) or wing bunkers;
      //     Anchors burst to forward home bunkers; Runners blast down lane toward center/enemy flag!
      const timeAliveMs = now - mem.spawnTimeMs;
      const isCenterFlag = this.world.flags.length === 1 && this.world.flags[0].team === 0;
      if (!endgameUrgent && timeAliveMs < OPENING_ROLLOUT_DURATION_MS) {
        const myNodeRoll = this.nav.nearestNode(bot.pmove.origin);
        const myCompRoll = myNodeRoll >= 0 ? this.nav.componentId[myNodeRoll] : this.nav.mainComponent;
        if (
          !isInstagib &&
          mem.role !== 'anchor' &&
          findRolloutPowerPickupInto(
            bot,
            this.world.pickups,
            mem.lane,
            mem.role,
            myCompRoll,
            this.arenaCenterX,
            this.arenaCenterY,
            this.nearestNodeBound,
            this.nav.componentId,
            this.nav.lane,
            SCRATCH_GOAL,
          )
        ) {
          mem.rolloutKind = 'power_marker';
          this.setGoal(mem, SCRATCH_GOAL[0], SCRATCH_GOAL[1], SCRATCH_GOAL[2]);
          return;
        }
        if (!isCenterFlag && mem.role !== 'runner') {
          const targetIdx =
            mem.role === 'anchor' && this.nav.defenseNodes[team].length > 0
              ? this.pickCoverNode(this.nav.defenseNodes[team], bot.slot + Math.floor(now / 12000))
              : this.pickMidfieldNode(mem.lane, bot.slot + Math.floor(now / 12000));
          if (targetIdx >= 0) {
            mem.rolloutKind = 'bunker';
            this.setGoal(
              mem,
              this.nav.nodeX[targetIdx],
              this.nav.nodeY[targetIdx],
              this.nav.nodeZ[targetIdx],
            );
            return;
          }
        }
        mem.rolloutKind = 'flag_lane';
      }

      // 2e. Anchor pushes to forward midfield bunker (NEVER camps spawn!) and collapses if ANY enemy threatens base.
      //     During final-60s endgame urgency (tied/trailing), anchors skip passive bunker cycling and commit to the flag push!
      if (mem.role === 'anchor') {
        const ownBase = this.teamBaseCenters[team];
        const intruderRadius = endgameUrgent ? 520 : 950;
        if (ownBase) {
          for (let i = 0; i < players.length; i++) {
            const p = players[i];
            if (!p.alive || p.isSpectator || p.team === team) continue;
            const dBase = Math.hypot(p.pmove.origin[0] - ownBase[0], p.pmove.origin[1] - ownBase[1]);
            if (dBase < intruderRadius) {
              this.setGoal(mem, p.pmove.origin[0], p.pmove.origin[1], p.pmove.origin[2]);
              return;
            }
          }
        }
        if (!endgameUrgent) {
          // Push to contested midfield/forward bunker node (cycles every 9s to stay active!)
          const zone = this.nav.defenseNodes[team];
          const cycle = Math.floor(now / 9000) + bot.slot;
          const idx =
            cycle % 2 === 0 || zone.length === 0
              ? this.pickMidfieldNode(mem.lane, cycle)
              : zone[cycle % Math.min(zone.length, 8)];
          if (idx >= 0) {
            this.setGoal(mem, this.nav.nodeX[idx], this.nav.nodeY[idx], this.nav.nodeZ[idx]);
            return;
          }
        }
      }

      // 2f. Runners, Escorts (pre-pickup), Flankers (& urgent Anchors) push nearest REACHABLE enemy or neutral center flag!
      const myNode = this.nav.nearestNode(bot.pmove.origin);
      const myComp = myNode >= 0 ? this.nav.componentId[myNode] : this.nav.mainComponent;
      const bzGoal = bot.pmove.origin[2];
      let bestFlagIdx = -1;
      let bestFlagScore = Infinity;
      for (let i = 0; i < this.world.flags.length; i++) {
        const fl = this.world.flags[i];
        if (fl.team === team || fl.state === 'carried') continue;
        const fn = this.nav.nearestNode(fl.origin);
        const reachable = fn >= 0 && this.nav.componentId[fn] === myComp;
        const d = Math.hypot(fl.origin[0] - bx, fl.origin[1] - by, (fl.origin[2] - bzGoal) * 1.5);
        // Strongly prefer reachable flags (prevents chasing unreachable rooms; Z-aware on multi-tier maps!)
        const score = reachable ? d : d + 100000;
        if (score < bestFlagScore) {
          bestFlagScore = score;
          bestFlagIdx = i;
        }
      }
      if (bestFlagIdx >= 0 && bestFlagScore < 100000) {
        const fl = this.world.flags[bestFlagIdx];
        // Wave 9 Human Flag-Yield Courtesy: if an alive human teammate is closer or within ~140u
        // moving toward this flag, yield the grab cleanly and flank/cover their approach lane!
        if (
          evaluateHumanFlagYieldInto(
            bot,
            fl.origin,
            players,
            this.teamBaseCenters[team] ?? this.nav.teamAnchors[team],
            SCRATCH_FLAG_YIELD,
          )
        ) {
          mem.yieldingFlagToHumanId = SCRATCH_FLAG_YIELD.humanId;
          mem.priorityThreatId = SCRATCH_FLAG_YIELD.priorityThreatId;
          this.setGoal(mem, SCRATCH_FLAG_YIELD.goalX, SCRATCH_FLAG_YIELD.goalY, SCRATCH_FLAG_YIELD.goalZ);
          return;
        }
        this.setGoal(mem, fl.origin[0], fl.origin[1], fl.origin[2]);
        return;
      }
    }

    // Find closest alive enemy across ANY opposing team (p.team !== team)
    let closestEnemy: SimPlayer | null = null;
    let minSq = Infinity;
    for (let i = 0; i < players.length; i++) {
      const p = players[i];
      if (!p.alive || p.isSpectator || p.team === team) continue;
      const dx = p.pmove.origin[0] - bx;
      const dy = p.pmove.origin[1] - by;
      const dSq = dx * dx + dy * dy;
      if (dSq < minSq) {
        minSq = dSq;
        closestEnemy = p;
      }
    }

    // 3a. ELIM mode: survival / cover / bunker-peeking (avoid suicidal midfield rushes; focused clutch when last alive!)
    if (mode === 'elim') {
      const myTeamAlive = this.aliveCounts[team];
      const isClutch = myTeamAlive === 1;
      const timeAliveMs = now - mem.spawnTimeMs;

      if (isClutch) {
        // Last alive on team: focused clutch hunting/peeking!
        if (closestEnemy) {
          // If recently spotted at medium range and near cover, work a strong flanking bunker angle;
          // otherwise stalk directly toward the enemy so clutch rounds never stall!
          if (now - mem.lastSeenMs < 4000 && minSq > 360 * 360 && minSq < 820 * 820) {
            const coverIdx = this.pickCoverNode(
              this.nav.midfieldByLane[mem.lane],
              bot.slot + Math.floor(now / 6000),
            );
            if (coverIdx >= 0) {
              this.setGoal(mem, this.nav.nodeX[coverIdx], this.nav.nodeY[coverIdx], this.nav.nodeZ[coverIdx]);
              return;
            }
          }
          this.setGoal(
            mem,
            closestEnemy.pmove.origin[0],
            closestEnemy.pmove.origin[1],
            closestEnemy.pmove.origin[2],
          );
          return;
        }
      } else {
        // Team Elim: hold cover bunkers & work flank angles rather than suicidal open midfield rushes
        if (closestEnemy && minSq < 340 * 340) {
          this.setGoal(
            mem,
            closestEnemy.pmove.origin[0],
            closestEnemy.pmove.origin[1],
            closestEnemy.pmove.origin[2],
          );
          return;
        }
        const ownZone = this.nav.defenseNodes[team];
        const cycle = Math.floor(now / 9500) + bot.slot;
        if (!endgameUrgent && ((mem.role === 'anchor' && timeAliveMs < 16000) || timeAliveMs < 3800)) {
          const defIdx =
            ownZone.length > 0
              ? this.pickCoverNode(ownZone, cycle)
              : this.pickCoverNode(this.nav.midfieldByLane[mem.lane], cycle);
          if (defIdx >= 0) {
            this.setGoal(mem, this.nav.nodeX[defIdx], this.nav.nodeY[defIdx], this.nav.nodeZ[defIdx]);
            return;
          }
        }
        // Mid-round: hold covered midfield bunker positions; shorten push delay during final-60s endgame urgency!
        const pushDelayMs = endgameUrgent
          ? mem.role === 'anchor'
            ? 6000
            : 3500
          : mem.role === 'anchor'
            ? 20000
            : 12000;
        if (timeAliveMs < pushDelayMs || !closestEnemy) {
          const coverIdx = this.pickCoverNode(this.nav.midfieldByLane[mem.lane], cycle);
          if (coverIdx >= 0) {
            this.setGoal(mem, this.nav.nodeX[coverIdx], this.nav.nodeY[coverIdx], this.nav.nodeZ[coverIdx]);
            return;
          }
        }
        if (closestEnemy) {
          this.setGoal(
            mem,
            closestEnemy.pmove.origin[0],
            closestEnemy.pmove.origin[1],
            closestEnemy.pmove.origin[2],
          );
          return;
        }
      }
    }

    // 3b. DUEL mode: aggressive 1v1 arena dueling + smart midfield / high-ground angle control (zero flag wasting!)
    if (mode === 'duel') {
      if (closestEnemy) {
        const recentContact = now - mem.lastSeenMs < 4200;
        const pressPhase = ((Math.floor(now / 5000) + bot.slot) & 1) === 1;
        if (recentContact || minSq < 680 * 680 || pressPhase) {
          this.setGoal(
            mem,
            closestEnemy.pmove.origin[0],
            closestEnemy.pmove.origin[1],
            closestEnemy.pmove.origin[2],
          );
          return;
        }
      }
      const hgIdx = this.pickHighGroundNode(bot.slot + Math.floor(now / 7000));
      if (hgIdx >= 0) {
        this.setGoal(mem, this.nav.nodeX[hgIdx], this.nav.nodeY[hgIdx], this.nav.nodeZ[hgIdx]);
        return;
      }
    }

    // 3c. INSTAGIB & skirmish fallback: aggressive frag hunting (never waits for pickups/ammo!)
    if (closestEnemy) {
      this.setGoal(
        mem,
        closestEnemy.pmove.origin[0],
        closestEnemy.pmove.origin[1],
        closestEnemy.pmove.origin[2],
      );
      return;
    }

    const midIdx = this.pickMidfieldNode(mem.lane, Math.floor(now / 6000) + bot.slot);
    if (midIdx >= 0) {
      this.setGoal(mem, this.nav.nodeX[midIdx], this.nav.nodeY[midIdx], this.nav.nodeZ[midIdx]);
    } else {
      this.setGoal(mem, 0, 0, 32);
    }
  }

  updateBots(): void {
    const now = this.world.serverTimeMs;
    const tick = this.world.tick;
    const mode = this.world.mode;
    const isElim = mode === 'elim';
    const isDuel = mode === 'duel';
    const isInstagib = mode === 'instagib';
    const wave6Kind = getWave6ModeKind(String(mode));
    const wave6State = wave6Kind ? readWave6ModeState(this.world) : null;

    // Reuse scratch player list & 4-team tactical caches (ZERO per-tick array allocation!)
    const players = this.playersBuf;
    players.length = 0;
    this.aliveCounts.fill(0);
    for (let t = 1; t <= 4; t++) {
      this.friendlyCarriers[t] = null;
      this.ourFlagStolenBy[t] = null;
      this.ourFlagDropped[t] = false;
    }
    this.anyCarriers.length = 0;

    for (const p of this.world.players.values()) {
      players.push(p);
      if (p.alive && !p.isSpectator) {
        this.aliveCounts[p.team]++;
        if (p.carryingFlagId) {
          if (!this.friendlyCarriers[p.team]) {
            this.friendlyCarriers[p.team] = p;
          }
          this.anyCarriers.push(p);
        }
      }
    }

    // Map any carried or dropped team flags (for 2-team & 4-team dynamic roles & priority interception!)
    if (this.world.flags.length > 0) {
      for (let i = 0; i < this.world.flags.length; i++) {
        const fl = this.world.flags[i];
        if (fl.team === 0) continue;
        if (fl.state === 'dropped') {
          this.ourFlagDropped[fl.team] = true;
        } else if (fl.state === 'carried' && fl.carrierId) {
          const holder = this.world.players.get(fl.carrierId);
          if (holder && holder.alive && holder.team !== fl.team) {
            this.ourFlagStolenBy[fl.team] = holder;
          }
        }
      }
    }

    // Clean retired bot memories infrequently (every 32 ticks)
    if ((tick & 31) === 0 && this.memories.size > players.length) {
      for (const id of this.memories.keys()) {
        if (!this.world.players.has(id)) this.memories.delete(id);
      }
    }

    // Intermission, Pre-Round Countdown & Scrim Warmup Stand-Down:
    // immediately hold fire/grenades/movement cleanly and re-arm crisp opening rollouts for GO!
    if (isScrimOrMatchStandDown(this.world)) {
      for (let pi = 0; pi < players.length; pi++) {
        const bot = players[pi];
        if (!bot.isBot) continue;
        bot.firing = false;
        bot.wantThrowGrenade = false;
        bot.wantThrowSmoke = false;
        const inp = bot.pendingInput;
        inp.forward = 0;
        inp.right = 0;
        inp.jump = false;
        inp.crouch = false;
        inp.yaw = bot.yaw;
        inp.pitch = bot.pitch;
        const mem = this.memories.get(bot.id);
        if (mem) {
          mem.targetId = null;
          mem.hadTargetLastTick = false;
          mem.lastSeenMs = -10000;
          mem.lastShotSeq = bot.shotSeq;
          mem.suppressBallsRemaining = 0;
          mem.suppressUntilMs = 0;
          mem.wasSuppressing = false;
          mem.snapState.phase = 'open';
          mem.openBurstState.shotsRemaining = 4;
          mem.openBurstState.pauseUntilMs = 0;
          mem.rolloutKind = 'none';
          mem.endgameUrgent = false;
          mem.yieldingFlagToHumanId = null;
          mem.stuckCount = 0;
          mem.unstuckUntilMs = 0;
          mem.padFlightUntilMs = 0;
          mem.doorWaitStartMs = 0;
          mem.breakTargetActive = false;
          mem.breakWaitStartMs = 0;
          mem.spawnTimeMs = now;
          mem.checkX = bot.pmove.origin[0];
          mem.checkY = bot.pmove.origin[1];
          mem.checkZ = bot.pmove.origin[2];
          mem.prevZ = bot.pmove.origin[2];
          mem.nextStuckCheckMs = now + STUCK_WINDOW_MS;
        }
      }
      return;
    }

    // Dynamic per-team 4-role assignment (`runner` / `escort` / `anchor` / `flanker`) for 2-team & 4-team!
    assignDynamicTeamRoles(
      players,
      this.world.activeTeamCount,
      this.friendlyCarriers,
      this.ourFlagStolenBy,
      this.ourFlagDropped,
      this.teamBaseCenters,
      this.nav.teamAnchors,
      this.roleAssignCb,
    );

    if (wave6Kind) {
      prepareWave6TeamFrame(
        players,
        this.world.activeTeamCount,
        wave6Kind,
        wave6State,
        this.teamBaseCenters,
        this.nav.teamAnchors,
      );
    }

    this.interceptAssigned[1] = 0;
    this.interceptAssigned[2] = 0;
    this.interceptAssigned[3] = 0;
    this.interceptAssigned[4] = 0;
    this.escortAssigned[1] = false;
    this.escortAssigned[2] = false;
    this.escortAssigned[3] = false;
    this.escortAssigned[4] = false;
    this.returnAssigned[1] = false;
    this.returnAssigned[2] = false;
    this.returnAssigned[3] = false;
    this.returnAssigned[4] = false;

    // Dynamic world doors & breakables (zero-GC pooled references!)
    const doors = this.world.dynamics.getDoorSnapshots();
    let hasClosedDoors = false;
    for (let di = 0; di < doors.length; di++) {
      if (doors[di].state !== 'open') {
        hasClosedDoors = true;
        break;
      }
    }
    const activeDoors: readonly DoorSnapshot[] = hasClosedDoors ? doors : EMPTY_DOORS;
    const breakables = this.world.dynamics.getBreakableSnapshots();
    let hasIntactBreakables = false;
    for (let bi = 0; bi < breakables.length; bi++) {
      if (!breakables[bi].broken) {
        hasIntactBreakables = true;
        break;
      }
    }

    const scanMask = isDuel ? 1 : 3;
    const maxAcquireDistSq = isInstagib ? 3000 * 3000 : 2600 * 2600;
    const maxFireDist = isInstagib ? 2800 : 2250;
    const suppressWindowMs = isInstagib ? 420 : isDuel ? 680 : 880;

    for (let pi = 0; pi < players.length; pi++) {
      const bot = players[pi];
      if (!bot.isBot) continue;

      const mem = this.getMemory(bot, now);
      if (!bot.alive || bot.isSpectator) {
        mem.wasAlive = false;
        mem.targetId = null;
        mem.hadTargetLastTick = false;
        mem.lastShotSeq = bot.shotSeq;
        mem.suppressBallsRemaining = 0;
        mem.suppressUntilMs = 0;
        mem.wasSuppressing = false;
        mem.snapState.phase = 'open';
        mem.rolloutKind = 'none';
        mem.priorityThreatId = null;
        mem.endgameUrgent = false;
        mem.yieldingFlagToHumanId = null;
        mem.padFlightUntilMs = 0;
        mem.doorWaitStartMs = 0;
        mem.breakTargetActive = false;
        mem.breakWaitStartMs = 0;
        mem.detourActive = false;
        mem.wasNoAir = false;
        bot.firing = false;
        bot.wantThrowGrenade = false;
        bot.wantThrowSmoke = false;
        const inp = bot.pendingInput;
        inp.forward = 0;
        inp.right = 0;
        inp.jump = false;
        inp.crouch = false;
        continue;
      }

      // Fresh respawn reset!
      if (!mem.wasAlive) {
        mem.wasAlive = true;
        mem.spawnTimeMs = now;
        mem.pathLen = 0;
        mem.pathIdx = 0;
        mem.nextRepathMs = 0;
        mem.stuckCount = 0;
        mem.targetId = null;
        mem.hadTargetLastTick = false;
        mem.lastSeenMs = -10000;
        mem.lastShotSeq = bot.shotSeq;
        mem.suppressBallsRemaining = 0;
        mem.suppressUntilMs = 0;
        mem.wasSuppressing = false;
        mem.snapState.phase = 'open';
        mem.snapState.peeksCompleted = 0;
        mem.openBurstState.shotsRemaining = 4;
        mem.openBurstState.pauseUntilMs = 0;
        mem.openBurstState.burstsCompleted = 0;
        mem.rolloutKind = 'none';
        mem.priorityThreatId = null;
        mem.endgameUrgent = false;
        mem.yieldingFlagToHumanId = null;
        mem.checkX = bot.pmove.origin[0];
        mem.checkY = bot.pmove.origin[1];
        mem.checkZ = bot.pmove.origin[2];
        mem.prevZ = bot.pmove.origin[2];
        mem.padFlightUntilMs = 0;
        mem.doorWaitStartMs = 0;
        mem.breakTargetActive = false;
        mem.breakWaitStartMs = 0;
        mem.detourActive = false;
        mem.wasNoAir = false;
        mem.unstuckUntilMs = 0;
        mem.nextStuckCheckMs = now + STUCK_WINDOW_MS;
      }

      // Exact real-shot counter via SimPlayer.shotSeq (powers 2-4 ball snap ropes & 2-3 ball suppression!)
      const shotsFiredSinceLastTick =
        bot.shotSeq >= mem.lastShotSeq ? bot.shotSeq - mem.lastShotSeq : 0;
      mem.lastShotSeq = bot.shotSeq;

      // Trigger immediate CO2 search on transition into `noAir`!
      if (bot.noAir && !mem.wasNoAir) {
        mem.nextRepathMs = 0;
      }
      mem.wasNoAir = bot.noAir;

      const myTeamAlive = this.aliveCounts[bot.team];
      const isClutch = isElim && myTeamAlive === 1;

      const bx = bot.pmove.origin[0];
      const by = bot.pmove.origin[1];
      const bz = bot.pmove.origin[2];
      const tickDeltaZ = bz - mem.prevZ;
      mem.prevZ = bz;
      const eyeZ = bz + (bot.pmove.ducked ? DUCK_EYE_Z : STAND_EYE_Z);

      // Jump pad (trigger_push) launch & func_plat vertical transit state
      if (bot.pmove.onGround) {
        mem.padFlightUntilMs = 0;
      } else if (bot.pmove.velocity[2] > 320) {
        mem.padFlightUntilMs = now + 700;
      }
      const isJumpPadAirborne =
        !bot.pmove.onGround && (bot.pmove.velocity[2] > 320 || now < mem.padFlightUntilMs);
      const isRidingPlat = bot.pmove.onGround && Math.abs(tickDeltaZ) > 0.75;
      if (isJumpPadAirborne) {
        mem.stuckCount = 0;
      }

      SCRATCH_EYE_A[0] = bx;
      SCRATCH_EYE_A[1] = by;
      SCRATCH_EYE_A[2] = eyeZ;

      // -----------------------------------------------------------------------
      // 1. Staggered zero-alloc enemy LOS acquisition & target tracking (smoke & door aware!)
      // -----------------------------------------------------------------------
      let target: SimPlayer | null = null;
      if (mem.targetId) {
        const cur = this.world.players.get(mem.targetId);
        if (cur && cur.alive && !cur.isSpectator && cur.team !== bot.team) {
          const dx = cur.pmove.origin[0] - bx;
          const dy = cur.pmove.origin[1] - by;
          const dz = cur.pmove.origin[2] - bz;
          const dSq = dx * dx + dy * dy + dz * dz;
          if (dSq < maxAcquireDistSq) {
            // Re-verify locked target LOS at 32Hz (every 2nd tick) + instant smoke check every tick
            if (((tick + mem.stagger) & 1) === 0) {
              if (this.hasLineOfSight(SCRATCH_EYE_A, cur, dSq, activeDoors)) {
                target = cur;
                mem.targetDistSq = dSq;
              } else {
                mem.targetId = null;
              }
            } else {
              SCRATCH_EYE_B[0] = cur.pmove.origin[0];
              SCRATCH_EYE_B[1] = cur.pmove.origin[1];
              SCRATCH_EYE_B[2] = cur.pmove.origin[2] + (cur.pmove.ducked ? 0 : 14);
              if (
                (this.world.isLineBlockedBySmoke(SCRATCH_EYE_A, SCRATCH_EYE_B) ||
                  this.isLineBlockedByDoor(SCRATCH_EYE_A, SCRATCH_EYE_B, activeDoors)) &&
                !this.hasLineOfSight(SCRATCH_EYE_A, cur, dSq, activeDoors)
              ) {
                mem.targetId = null;
              } else {
                target = cur;
                mem.targetDistSq = dSq;
              }
            }
          } else {
            mem.targetId = null;
          }
        } else {
          mem.targetId = null;
        }
      }

      // Full scan every 4th tick (16Hz; 32Hz in 1v1/2v2 duel!)
      if (((tick + mem.stagger) & scanMask) === 0) {
        const curTargetPriority =
          target && mem.priorityThreatId === target.id
            ? 0.38
            : target?.carryingFlagId
              ? 0.45
              : 1.0;
        let bestEnemy: SimPlayer | null = target;
        let bestScore = target ? mem.targetDistSq * curTargetPriority : maxAcquireDistSq;
        let bestRawDistSq = target ? mem.targetDistSq : Infinity;

        for (let oi = 0; oi < players.length; oi++) {
          const other = players[oi];
          if (!other.alive || other.isSpectator || other.team === bot.team) continue;
          const dx = other.pmove.origin[0] - bx;
          const dy = other.pmove.origin[1] - by;
          const dz = other.pmove.origin[2] - bz;
          const dSq = dx * dx + dy * dy + dz * dz;
          // Prioritize threats chasing our flag carrier (escort) & enemy flag carriers heavily!
          const priorityMult =
            mem.priorityThreatId === other.id ? 0.38 : other.carryingFlagId ? 0.45 : 1.0;
          const score = dSq * priorityMult;
          if (score >= bestScore) continue;
          if (this.hasLineOfSight(SCRATCH_EYE_A, other, dSq, activeDoors)) {
            bestScore = score;
            bestRawDistSq = dSq;
            bestEnemy = other;
          }
        }
        target = bestEnemy;
        if (target) {
          if (mem.targetId !== target.id) {
            mem.targetId = target.id;
            mem.firstSeenMs = now;
            mem.openBurstState.shotsRemaining = 0;
            mem.openBurstState.pauseUntilMs = 0;
            // Opportunistic crouch-slide into cover when spotting an enemy at sprint speed!
            const s2d = Math.hypot(bot.pmove.velocity[0], bot.pmove.velocity[1]);
            if (bot.pmove.onGround && s2d > 250 && bestRawDistSq < 780 * 780 && now >= mem.slideCooldownMs) {
              mem.slideUntilMs = now + 420;
              mem.slideCooldownMs = now + 2200;
            }
          }
          mem.targetDistSq = bestRawDistSq;
        } else {
          mem.targetId = null;
        }
      }

      if (target) {
        mem.lastSeenMs = now;
        mem.lastSeenX = target.pmove.origin[0];
        mem.lastSeenY = target.pmove.origin[1];
        mem.lastSeenZ = target.pmove.origin[2] + (target.pmove.ducked ? 0 : 12);
        mem.suppressBallsRemaining = 0;
        mem.suppressUntilMs = 0;
        mem.wasSuppressing = false;
      } else if (mem.hadTargetLastTick) {
        // Enemy just broke LOS behind a bunker! Arm CO2/ammo-gated 2-3 ball lane suppression burst.
        const econ = evaluateSuppressionEconomy(bot, isInstagib);
        if (econ.allowed) {
          mem.suppressBallsRemaining = econ.burstBalls;
          mem.suppressUntilMs = now + suppressWindowMs;
          // Bias pre-fire slightly toward the bunker's lateral peek edge where the opponent will re-peek!
          SCRATCH_P0[0] = mem.lastSeenX;
          SCRATCH_P0[1] = mem.lastSeenY;
          SCRATCH_P0[2] = mem.lastSeenZ;
          const enemyNode = this.nav.nearestNode(SCRATCH_P0);
          if (enemyNode >= 0 && this.nav.coverScore[enemyNode] >= 1) {
            const pSign = (bot.slot & 1) === 0 ? 1 : -1;
            mem.suppressAimOffsetX = this.nav.coverPeekX[enemyNode] * 26 * pSign;
            mem.suppressAimOffsetY = this.nav.coverPeekY[enemyNode] * 26 * pSign;
          } else {
            mem.suppressAimOffsetX = 0;
            mem.suppressAimOffsetY = 0;
          }
        } else {
          mem.suppressBallsRemaining = 0;
          mem.suppressUntilMs = 0;
        }
      }
      mem.hadTargetLastTick = target !== null;

      // -----------------------------------------------------------------------
      // 2. Objective selection & zero-GC binary-heap A* navigation
      // -----------------------------------------------------------------------
      // Quick staggered opportunistic detour for grounded dropped upgrades / CO2 within ~160u
      if (
        !target &&
        !bot.carryingFlagId &&
        !mem.endgameUrgent &&
        !bot.noAir &&
        !isInstagib &&
        !mem.detourActive &&
        this.world.droppedItems.length > 0 &&
        ((tick + mem.stagger) & 7) === 0 &&
        this.findNearbyDroppedGearGoal(bot, now, SCRATCH_GOAL)
      ) {
        mem.detourActive = true;
        this.setGoal(mem, SCRATCH_GOAL[0], SCRATCH_GOAL[1], SCRATCH_GOAL[2]);
        mem.pathLen = 0;
        mem.pathIdx = 0;
        mem.nextRepathMs = now + 750;
      }

      // Fast 16Hz Human Flag-Yield check: if bot is currently heading directly onto an enemy/neutral
      // flag and a human teammate catches up within yield range, pivot to cover immediately before touching it!
      if (
        mode === 'ctf' &&
        !bot.carryingFlagId &&
        !mem.yieldingFlagToHumanId &&
        now < mem.nextRepathMs &&
        this.world.flags.length > 0 &&
        ((tick + mem.stagger) & 3) === 0
      ) {
        for (let fi = 0; fi < this.world.flags.length; fi++) {
          const fl = this.world.flags[fi];
          if (fl.team === bot.team || fl.state === 'carried') continue;
          const gdx = mem.goalX - fl.origin[0];
          const gdy = mem.goalY - fl.origin[1];
          if (gdx * gdx + gdy * gdy <= 48 * 48) {
            if (
              evaluateHumanFlagYieldInto(
                bot,
                fl.origin,
                players,
                this.teamBaseCenters[bot.team] ?? this.nav.teamAnchors[bot.team],
                SCRATCH_FLAG_YIELD,
              )
            ) {
              mem.nextRepathMs = 0;
            }
            break;
          }
        }
      }

      if (now >= mem.nextRepathMs || (mem.pathLen === 0 && !mem.detourActive)) {
        this.chooseGoalInto(bot, mem, players, now, wave6Kind, wave6State);
        SCRATCH_P0[0] = mem.goalX;
        SCRATCH_P0[1] = mem.goalY;
        SCRATCH_P0[2] = mem.goalZ;

        if (mem.detourActive) {
          // Short direct LOS walk to nearby dropped gear (~160u)
          mem.pathLen = 0;
          mem.pathIdx = 0;
          mem.nextRepathMs = now + 750;
        } else if (wave6Kind) {
          mem.pathLen = this.nav.findPathInto(
            bot.pmove.origin,
            SCRATCH_P0,
            mem.pathIds,
            mem.pathFlags,
            mem.wave6LanePref,
          );
          mem.pathIdx = 0;
          const jitterMod = wave6Kind === 'pong' ? 140 : mem.endgameUrgent ? 260 : 360;
          mem.nextRepathMs = now + mem.wave6RepathMs + ((bot.slot * 173 + tick * 7) % jitterMod);
        } else {
          // Runners carrying flags, active escorts/human-yield cover, noAir CO2 sprints & 1v1 duelists take fastest route; else lane cohesion
          const activelyEscorting =
            (mem.role === 'escort' && mem.escortCarrierId !== null) ||
            mem.yieldingFlagToHumanId !== null;
          const lanePref =
            bot.carryingFlagId || activelyEscorting || bot.noAir || isDuel || mem.endgameUrgent
              ? 99
              : mem.lane;
          mem.pathLen = this.nav.findPathInto(bot.pmove.origin, SCRATCH_P0, mem.pathIds, mem.pathFlags, lanePref);
          mem.pathIdx = 0;
          // Stagger repath intervals so multiple bots never spike A* on the same tick (escorts & final-60s urgency track tightly!)
          let baseRepath = activelyEscorting
            ? 440
            : this.nav.nodes.length > 1000
              ? isDuel || isInstagib
                ? 1450
                : 1850
              : isDuel || isInstagib
                ? 850
                : 1100;
          let jitterMod = activelyEscorting ? 160 : 600;
          if (mem.endgameUrgent && !activelyEscorting) {
            baseRepath = Math.max(360, Math.round(baseRepath * 0.75));
            jitterMod = Math.max(160, Math.round(jitterMod * 0.75));
          }
          mem.nextRepathMs = now + baseRepath + ((bot.slot * 173 + tick * 7) % jitterMod);
        }
      }

      // Advance reached waypoints cleanly + hull-verified string-pulling (never cuts through gateposts or jump pads!)
      const reachRadius = Math.max(52, this.nav.cellSize * 0.52);
      while (mem.pathIdx < mem.pathLen) {
        const nid = mem.pathIds[mem.pathIdx];
        const curFlags = mem.pathFlags[mem.pathIdx];
        const dxW = this.nav.nodeX[nid] - bx;
        const dyW = this.nav.nodeY[nid] - by;
        const dWp = Math.hypot(dxW, dyW);
        const rawDzWp = this.nav.nodeZ[nid] - bz;
        const dzWp = Math.abs(rawDzWp);
        const isSpecialCur = (curFlags & (EDGE_DROP | EDGE_LADDER)) !== 0;
        const isSpecialNext =
          mem.pathIdx + 1 < mem.pathLen &&
          (mem.pathFlags[mem.pathIdx + 1] & (EDGE_DROP | EDGE_LADDER)) !== 0;
        const tol = isSpecialCur || isSpecialNext ? 46 : reachRadius;
        if (dWp < tol && dzWp < 80) {
          mem.pathIdx++;
          continue;
        }
        // If we already dropped cleanly below a ledge waypoint and the next waypoint is at our new floor, advance!
        if (
          mem.pathIdx + 1 < mem.pathLen &&
          dWp < 96 &&
          rawDzWp > 52 &&
          !isSpecialNext
        ) {
          const nextId = mem.pathIds[mem.pathIdx + 1];
          if (Math.abs(this.nav.nodeZ[nextId] - bz) < rawDzWp - 24) {
            mem.pathIdx++;
            continue;
          }
        }
        // Hull-verified string-pulling to pathIdx+1 straightens diagonal grid zig-zags for smooth high-speed bunny-hops
        if (
          mem.pathIdx + 1 < mem.pathLen &&
          dWp < this.nav.cellSize * 1.4 &&
          dzWp < 56 &&
          !isSpecialCur &&
          !isSpecialNext &&
          (curFlags & (EDGE_CROUCH | EDGE_JUMP)) === 0 &&
          (mem.pathFlags[mem.pathIdx + 1] & (EDGE_CROUCH | EDGE_JUMP)) === 0 &&
          ((tick + mem.stagger) & 1) === 0
        ) {
          const nextId = mem.pathIds[mem.pathIdx + 1];
          const nx = this.nav.nodeX[nextId];
          const ny = this.nav.nodeY[nextId];
          const nz = this.nav.nodeZ[nextId];
          const toNextX = nx - this.nav.nodeX[nid];
          const toNextY = ny - this.nav.nodeY[nid];
          const passedCur = dxW * toNextX + dyW * toNextY < 0;
          const flatStraight = Math.abs(nz - bz) < 28 && Math.hypot(nx - bx, ny - by) < this.nav.cellSize * 2.1;
          if (passedCur || flatStraight) {
            SCRATCH_P0[0] = bx;
            SCRATCH_P0[1] = by;
            SCRATCH_P0[2] = bz + 12;
            SCRATCH_P1[0] = nx;
            SCRATCH_P1[1] = ny;
            SCRATCH_P1[2] = nz + 12;
            const hullTr = this.world.collider.traceBoxInto(
              PLAYER_MINS,
              PLAYER_STAND_MAXS,
              SCRATCH_P0,
              SCRATCH_P1,
              MASK_PLAYERSOLID,
              TR_LOS,
            );
            if (!hullTr.hit && !hullTr.startsolid) {
              // Confirm solid floor halfway so we never shortcut over a drop pit!
              SCRATCH_P0[0] = (bx + nx) * 0.5;
              SCRATCH_P0[1] = (by + ny) * 0.5;
              SCRATCH_P0[2] = Math.max(bz, nz) + 12;
              SCRATCH_P1[0] = SCRATCH_P0[0];
              SCRATCH_P1[1] = SCRATCH_P0[1];
              SCRATCH_P1[2] = Math.min(bz, nz) - 48;
              const flrTr = this.world.collider.traceRayInto(SCRATCH_P0, SCRATCH_P1, MASK_PLAYERSOLID, TR_LOS);
              if (flrTr.hit) {
                mem.pathIdx++;
                continue;
              }
            }
          }
        }
        break;
      }

      // When close to final goal (e.g. home capture base or flag), sprint directly onto the target!
      const directGoalDist = Math.hypot(mem.goalX - bx, mem.goalY - by);
      if (bot.carryingFlagId && directGoalDist < 180 && Math.abs(mem.goalZ - bz) < 84) {
        mem.pathIdx = mem.pathLen;
      }
      if (mem.detourActive && directGoalDist < 36) {
        mem.detourActive = false;
        mem.nextRepathMs = 0;
      }
      // Once a bot reaches its opening rollout power marker or bunker (or rollout window ends),
      // immediately transition into live flag/combat pathing with zero idle pause!
      if (
        mem.rolloutKind !== 'none' &&
        ((mem.rolloutKind === 'power_marker' && directGoalDist < 60) ||
          (mem.rolloutKind === 'bunker' && directGoalDist < 72 && now - mem.spawnTimeMs > 2200) ||
          now - mem.spawnTimeMs >= OPENING_ROLLOUT_DURATION_MS)
      ) {
        mem.rolloutKind = 'none';
        mem.nextRepathMs = 0;
      }

      let wpX = mem.goalX;
      let wpY = mem.goalY;
      let wpZ = mem.goalZ;
      let wpFlags = 0;
      let curNodeIdx = -1;

      if (mem.pathIdx < mem.pathLen) {
        curNodeIdx = mem.pathIds[mem.pathIdx];
        wpX = this.nav.nodeX[curNodeIdx];
        wpY = this.nav.nodeY[curNodeIdx];
        wpZ = this.nav.nodeZ[curNodeIdx];
        wpFlags = mem.pathFlags[mem.pathIdx];
      }

      // -----------------------------------------------------------------------
      // 2b. Sliding func_door & intact func_breakable doorway probes (zero-GC!)
      // -----------------------------------------------------------------------
      const toWpX = wpX - bx;
      const toWpY = wpY - by;
      const distToWp = Math.hypot(toWpX, toWpY);
      const moveYaw = distToWp > 1 ? Math.atan2(toWpY, toWpX) : bot.yaw;
      const moveDirX = distToWp > 1 ? toWpX / distToWp : Math.cos(moveYaw);
      const moveDirY = distToWp > 1 ? toWpY / distToWp : Math.sin(moveYaw);

      let waitingDoor: DoorSnapshot | null = null;
      if (hasClosedDoors) {
        const probeEx = bx + moveDirX * 88;
        const probeEy = by + moveDirY * 88;
        const probeZ = bz + 18;
        let bestDoorFrac = 2;
        for (let di = 0; di < doors.length; di++) {
          const d = doors[di];
          if (d.state === 'open') continue;
          if (
            bx < d.mins[0] - 110 ||
            bx > d.maxs[0] + 110 ||
            by < d.mins[1] - 110 ||
            by > d.maxs[1] + 110
          ) {
            continue;
          }
          const frac = segmentHitsAabb(
            bx,
            by,
            probeZ,
            probeEx,
            probeEy,
            probeZ,
            d.mins[0] - 18,
            d.mins[1] - 18,
            d.mins[2] - 24,
            d.maxs[0] + 18,
            d.maxs[1] + 18,
            d.maxs[2] + 24,
          );
          if (frac >= 0 && frac < bestDoorFrac) {
            bestDoorFrac = frac;
            waitingDoor = d;
          }
        }
      }
      if (waitingDoor) {
        if (mem.doorWaitStartMs === 0) mem.doorWaitStartMs = now;
      } else {
        mem.doorWaitStartMs = 0;
      }
      const pauseForDoor = waitingDoor !== null && now - mem.doorWaitStartMs < 2400;

      // Check for intact func_breakable (glass / crate) blocking our doorway/path when not dueling an enemy
      if (hasIntactBreakables && !target && !bot.noAir) {
        if (mem.breakTargetActive || ((tick + mem.stagger) & 1) === 0) {
          const reach = Math.min(180, Math.max(84, distToWp));
          SCRATCH_P0[0] = bx;
          SCRATCH_P0[1] = by;
          SCRATCH_P0[2] = eyeZ;
          SCRATCH_P1[0] = bx + moveDirX * reach;
          SCRATCH_P1[1] = by + moveDirY * reach;
          SCRATCH_P1[2] = Math.abs(wpZ - bz) < 48 ? eyeZ : wpZ + 18;
          let brkHit = this.world.dynamics.raycastIntactBreakable(SCRATCH_P0, SCRATCH_P1);
          if (!brkHit) {
            // Also check knee/waist level for low crates sitting across a doorway
            SCRATCH_P0[2] = bz + 4;
            SCRATCH_P1[0] = bx + moveDirX * Math.min(128, reach);
            SCRATCH_P1[1] = by + moveDirY * Math.min(128, reach);
            SCRATCH_P1[2] = bz + 4;
            brkHit = this.world.dynamics.raycastIntactBreakable(SCRATCH_P0, SCRATCH_P1);
          }
          if (brkHit) {
            // Confirm no solid BSP wall sits in front of the breakable
            const wallTr = this.world.collider.traceRayInto(SCRATCH_P0, brkHit.hitPos, MASK_SHOT, TR_LOS);
            if (!wallTr.hit || wallTr.fraction > 0.92) {
              mem.breakTargetActive = true;
              mem.breakTargetX = brkHit.hitPos[0];
              mem.breakTargetY = brkHit.hitPos[1];
              mem.breakTargetZ = brkHit.hitPos[2];
              if (mem.breakWaitStartMs === 0) mem.breakWaitStartMs = now;
            } else {
              mem.breakTargetActive = false;
              mem.breakWaitStartMs = 0;
            }
          } else {
            mem.breakTargetActive = false;
            mem.breakWaitStartMs = 0;
          }
        }
      } else {
        mem.breakTargetActive = false;
        mem.breakWaitStartMs = 0;
      }
      const breakingDoorway = mem.breakTargetActive && now - mem.breakWaitStartMs < 1400;

      // -----------------------------------------------------------------------
      // 3. Upgraded 0.8s stuck-geometry detection & crisp sidestep/jump/reroute escape!
      // -----------------------------------------------------------------------
      const speed2d = Math.hypot(bot.pmove.velocity[0], bot.pmove.velocity[1]);
      if (now >= mem.nextStuckCheckMs) {
        const disp = Math.hypot(bx - mem.checkX, by - mem.checkY);
        const dispZ = Math.abs(bz - mem.checkZ);
        mem.checkX = bx;
        mem.checkY = by;
        mem.checkZ = bz;
        mem.nextStuckCheckMs = now + STUCK_WINDOW_MS;

        // Only count as stuck when trying to navigate (not tucking in cover, riding plat/pad, or clearing door/glass)
        const distToGoal = Math.hypot(mem.goalX - bx, mem.goalY - by);
        const verticalTransit = isJumpPadAirborne || isRidingPlat || dispZ >= 20;
        const holdingBunkerDuel = target !== null && (mem.snapState.phase !== 'open' || mem.targetDistSq <= 420 * 420);
        if (verticalTransit || pauseForDoor || breakingDoorway || holdingBunkerDuel) {
          if (isJumpPadAirborne || dispZ >= 28 || pauseForDoor || breakingDoorway) {
            mem.stuckCount = 0;
            mem.unstuckUntilMs = 0;
          }
        } else if (disp < STUCK_DISP_MIN_U && distToGoal > 72) {
          mem.stuckCount++;
          mem.strafeSign = -mem.strafeSign;
          mem.unstuckUntilMs = now + 480;
          // Immediate Stage 1 escape: skip wedged intermediate waypoint when possible
          if (mem.stuckCount === 1 && mem.pathIdx + 1 < mem.pathLen) {
            mem.pathIdx++;
          }
          if (mem.stuckCount >= 2) {
            if (bot.carryingFlagId || wave6Kind === 'pong') {
              // NEVER abandon home base capture or Pong orb! Recompute fresh shortest path & skip wedged node.
              SCRATCH_P0[0] = mem.goalX;
              SCRATCH_P0[1] = mem.goalY;
              SCRATCH_P0[2] = mem.goalZ;
              mem.pathLen = this.nav.findPathInto(bot.pmove.origin, SCRATCH_P0, mem.pathIds, mem.pathFlags, 99);
              mem.pathIdx = mem.pathLen > 1 ? 1 : 0;
            } else {
              // Reroute cleanly via a nearby unobstructed ring node or alternate midfield lane!
              const myNodeStuck = this.nav.nearestNode(bot.pmove.origin);
              const myCompStuck = myNodeStuck >= 0 ? this.nav.componentId[myNodeStuck] : this.nav.mainComponent;
              const sideAngle = moveYaw + mem.strafeSign * 1.35;
              const ringIdx = this.nav.findCoverNodeInRing(
                bx,
                by,
                bz,
                120,
                320,
                Math.cos(sideAngle),
                Math.sin(sideAngle),
                tick + bot.slot * 7,
                myCompStuck,
              );
              const altLane: -1 | 0 | 1 = mem.lane === 0 ? (mem.strafeSign > 0 ? 1 : -1) : 0;
              const altIdx = ringIdx >= 0 ? ringIdx : this.pickMidfieldNode(altLane, tick + bot.slot * 5);
              if (altIdx >= 0) {
                mem.detourActive = false;
                this.setGoal(mem, this.nav.nodeX[altIdx], this.nav.nodeY[altIdx], this.nav.nodeZ[altIdx]);
                SCRATCH_P0[0] = mem.goalX;
                SCRATCH_P0[1] = mem.goalY;
                SCRATCH_P0[2] = mem.goalZ;
                mem.pathLen = this.nav.findPathInto(bot.pmove.origin, SCRATCH_P0, mem.pathIds, mem.pathFlags, 99);
                mem.pathIdx = 0;
              }
            }
            mem.nextRepathMs = now + 900;
            if (mem.stuckCount >= 4) mem.stuckCount = 0;
          }
        } else if (disp > 64) {
          mem.stuckCount = 0;
        }
      }

      if (now >= mem.nextStrafeFlipMs) {
        mem.strafeSign = Math.sin(now * 0.011 + bot.slot * 3.7) >= 0 ? 1 : -1;
        const fastDuelFlip = target && (isDuel || isInstagib);
        mem.nextStrafeFlipMs =
          now +
          (fastDuelFlip ? 280 + ((bot.slot * 97 + tick * 13) % 240) : 520 + ((bot.slot * 131 + tick * 13) % 520));
      }

      // Alternate air-strafe direction on each landing for smooth straight bunny-hops
      if (bot.pmove.onGround && !mem.wasOnGround) {
        mem.airStrafeSign = -mem.airStrafeSign;
      }
      mem.wasOnGround = bot.pmove.onGround;

      // -----------------------------------------------------------------------
      // 4. Aiming, Ballistic Lead, Wave 6 Orb-Driving / Throws & CO2-Gated Suppression
      // -----------------------------------------------------------------------
      let desiredYaw = moveYaw;
      let desiredPitch = 0;
      let wantFire = false;
      let wantGrenade = false;
      let wantSmoke = false;
      let shootingPongOrb = false;

      if (wave6Kind === 'pong' && wave6State?.pongOrigin && !bot.noAir) {
        const hasCloseThreat = Boolean(target && mem.targetDistSq < 340 * 340);
        evaluatePongOrbShotInto(
          this.world,
          this.nav,
          wave6State,
          bot,
          mem.wave6Role === 'pong_sweeper',
          hasCloseThreat,
          this.teamBaseCenters,
          eyeZ,
          SCRATCH_PONG_SHOT,
        );
        if (SCRATCH_PONG_SHOT.shootOrb) {
          SCRATCH_EYE_B[0] = wave6State.pongOrigin[0];
          SCRATCH_EYE_B[1] = wave6State.pongOrigin[1];
          SCRATCH_EYE_B[2] = wave6State.pongOrigin[2];
          if (
            !this.world.isLineBlockedBySmoke(SCRATCH_EYE_A, SCRATCH_EYE_B) &&
            !this.isLineBlockedByDoor(SCRATCH_EYE_A, SCRATCH_EYE_B, activeDoors)
          ) {
            const orbTr = this.world.collider.traceRayInto(SCRATCH_EYE_A, SCRATCH_EYE_B, MASK_SHOT, TR_LOS);
            if (!orbTr.hit || orbTr.fraction > 0.9) {
              shootingPongOrb = true;
            }
          }
        }
      }
      mem.shootingPongOrb = shootingPongOrb;

      let suppressing = false;
      if (!shootingPongOrb && !target && !breakingDoorway && mem.suppressBallsRemaining > 0 && now < mem.suppressUntilMs) {
        if (shotsFiredSinceLastTick > 0) {
          mem.suppressBallsRemaining = Math.max(0, mem.suppressBallsRemaining - shotsFiredSinceLastTick);
        }
        const econNow = evaluateSuppressionEconomy(bot, isInstagib);
        if (mem.suppressBallsRemaining > 0 && econNow.allowed) {
          SCRATCH_EYE_B[0] = mem.lastSeenX + mem.suppressAimOffsetX;
          SCRATCH_EYE_B[1] = mem.lastSeenY + mem.suppressAimOffsetY;
          SCRATCH_EYE_B[2] = mem.lastSeenZ;
          if (
            !this.world.isLineBlockedBySmoke(SCRATCH_EYE_A, SCRATCH_EYE_B) &&
            !this.isLineBlockedByDoor(SCRATCH_EYE_A, SCRATCH_EYE_B, activeDoors)
          ) {
            suppressing = true;
          } else {
            mem.suppressBallsRemaining = 0;
          }
        } else {
          mem.suppressBallsRemaining = 0;
        }
      } else if (!target && now >= mem.suppressUntilMs) {
        mem.suppressBallsRemaining = 0;
      }
      mem.wasSuppressing = suppressing;

      if (shootingPongOrb) {
        // Drive live paintballs straight into the Pong Orb toward enemyGoal!
        const dx = SCRATCH_PONG_SHOT.aimX - bx;
        const dy = SCRATCH_PONG_SHOT.aimY - by;
        const dz = SCRATCH_PONG_SHOT.aimZ - eyeZ;
        const horiz = Math.hypot(dx, dy) || 1;
        desiredYaw = Math.atan2(dy, dx);
        desiredPitch = Math.max(-1.05, Math.min(1.05, Math.atan2(dz, horiz)));
        wantFire = true;
      } else if (
        wave6Kind === 'siege' &&
        mem.tacticalSmokeActive &&
        bot.smokeGrenades > 0 &&
        !bot.smokeHeld &&
        now >= mem.nextSmokeTryMs &&
        (!target || mem.targetDistSq > 340 * 340)
      ) {
        // Siege attacker smoke throw onto defender choke sightline!
        const dx = mem.tacticalSmokeX - bx;
        const dy = mem.tacticalSmokeY - by;
        const dz = mem.tacticalSmokeZ - eyeZ;
        const horiz = Math.hypot(dx, dy) || 1;
        desiredYaw = Math.atan2(dy, dx);
        desiredPitch = Math.max(-0.5, Math.min(0.65, Math.atan2(dz, horiz) + 0.16));
        wantSmoke = true;
        mem.tacticalSmokeActive = false;
        mem.nextSmokeTryMs = now + 8500;
      } else if (
        wave6Kind === 'koth' &&
        mem.tacticalGrenadeActive &&
        bot.grenades > 0 &&
        !bot.grenadeHeld &&
        now >= mem.nextGrenadeTryMs &&
        (!target || mem.targetDistSq > 320 * 320)
      ) {
        // KOTH flanker bank/lob paint grenade into enemy-held hill!
        const dx = mem.tacticalGrenadeX - bx;
        const dy = mem.tacticalGrenadeY - by;
        const dz = mem.tacticalGrenadeZ - eyeZ;
        const horiz = Math.hypot(dx, dy) || 1;
        desiredYaw = Math.atan2(dy, dx);
        desiredPitch = Math.max(-0.4, Math.min(0.66, Math.atan2(dz, horiz) + 0.22));
        wantGrenade = true;
        mem.tacticalGrenadeActive = false;
        mem.nextGrenadeTryMs = now + 7000;
      } else if (target) {
        const ruleset = this.world.getRuleset();
        const dist = Math.sqrt(mem.targetDistSq);
        let ballSpeed: number;
        let ballGravity: number;
        let addPlayerSpeed: number;
        let leadScale: number;
        if (isInstagib) {
          // Instagib rail-paint ballistics: 3200 u/s velocity & ultra-flat 120 u/s^2 gravity
          ballSpeed = 3200;
          ballGravity = 120;
          addPlayerSpeed = 0;
          leadScale = 0.96;
        } else {
          const prof = MARKER_PROFILES[bot.marker];
          const barrel = BARREL_PROFILES[bot.barrel];
          ballSpeed = prof.baseSpeed * barrel.speedMult * ruleset.ballSpeedMult;
          ballGravity = ruleset.ballGravity * barrel.gravityMult;
          addPlayerSpeed = ruleset.ballAddPlayerSpeed;
          leadScale = dist > 950 ? 0.82 : 0.94;
        }
        const flightTime = Math.min(isInstagib ? 0.6 : 0.75, dist / Math.max(900, ballSpeed));

        // Lead moving target + compensate for bot's own inherited ball velocity + gravity arc!
        const predX =
          target.pmove.origin[0] +
          (target.pmove.velocity[0] * leadScale - bot.pmove.velocity[0] * addPlayerSpeed) * flightTime;
        const predY =
          target.pmove.origin[1] +
          (target.pmove.velocity[1] * leadScale - bot.pmove.velocity[1] * addPlayerSpeed) * flightTime;
        const dropComp = 0.5 * ballGravity * flightTime * flightTime;
        const targetAimZ = target.pmove.ducked ? 0 : 12;
        const predZ =
          target.pmove.origin[2] +
          targetAimZ +
          target.pmove.velocity[2] * flightTime * 0.35 +
          dropComp;

        const targetSpeed2d = Math.hypot(target.pmove.velocity[0], target.pmove.velocity[1]);
        const reactionMs = computeHumanReactionMs(bot.slot, mode, isClutch, dist);
        const msSinceSeen = Math.max(0, now - mem.firstSeenMs);

        computeHumanAimSpreadInto(
          dist,
          targetSpeed2d,
          msSinceSeen,
          reactionMs,
          bot.pmove.ducked,
          mode,
          isClutch,
          SCRATCH_AIM_SPREAD,
        );

        if (now >= mem.nextJitterMs) {
          const s1 = Math.sin(now * 0.017 + bot.slot * 7.3);
          const s2 = Math.cos(now * 0.023 + bot.slot * 4.7);
          mem.aimTargetYawErr = s1 * SCRATCH_AIM_SPREAD.yawAmplitude;
          mem.aimTargetPitchErr = s2 * SCRATCH_AIM_SPREAD.pitchAmplitude;
          mem.nextJitterMs = now + (isInstagib ? 160 : 210);
        }
        // Smooth human tracking blend instead of choppy discrete aim jumps
        mem.aimErrorYaw += (mem.aimTargetYawErr - mem.aimErrorYaw) * 0.24;
        mem.aimErrorPitch += (mem.aimTargetPitchErr - mem.aimErrorPitch) * 0.24;

        const dx = predX - bx;
        const dy = predY - by;
        const dz = predZ - eyeZ;
        const horiz = Math.hypot(dx, dy) || 1;
        desiredYaw = Math.atan2(dy, dx) + mem.aimErrorYaw;
        desiredPitch = Math.max(-1.15, Math.min(1.15, Math.atan2(dz, horiz) + mem.aimErrorPitch));

        // Authentic human target-acquisition reaction ramp (150-240ms: never 0ms frame-1 insta-laser!)
        if (!bot.noAir && dist < maxFireDist && msSinceSeen >= reactionMs) {
          wantFire = true;
        }
      } else if (breakingDoorway) {
        // Shatter intact glass/crate sitting across our doorway cleanly!
        const dx = mem.breakTargetX - bx;
        const dy = mem.breakTargetY - by;
        const dz = mem.breakTargetZ - eyeZ;
        const horiz = Math.hypot(dx, dy) || 1;
        desiredYaw = Math.atan2(dy, dx);
        desiredPitch = Math.max(-1.0, Math.min(1.0, Math.atan2(dz, horiz)));
        wantFire = true;
      } else if (suppressing) {
        // Authentic DP2 lane-holding: 2–3 arcing balls across the bunker edge where enemy just ducked
        // (strictly CO2/ammo-gated!), plus occasional bouncing grenade flush when safe!
        const dx = mem.lastSeenX + mem.suppressAimOffsetX - bx;
        const dy = mem.lastSeenY + mem.suppressAimOffsetY - by;
        const dz = mem.lastSeenZ - eyeZ;
        const dist = Math.hypot(dx, dy);
        if (dist > 60 && dist < 1450) {
          let ballSpeed: number;
          let ballGravity: number;
          if (isInstagib) {
            ballSpeed = 3200;
            ballGravity = 120;
          } else {
            const ruleset = this.world.getRuleset();
            const prof = MARKER_PROFILES[bot.marker];
            const barrel = BARREL_PROFILES[bot.barrel];
            ballSpeed = prof.baseSpeed * barrel.speedMult * ruleset.ballSpeedMult;
            ballGravity = ruleset.ballGravity * barrel.gravityMult;
          }
          const ft = Math.min(0.65, dist / Math.max(900, ballSpeed));
          const sweep = Math.sin(now * 0.018 + bot.slot) * 0.038;
          desiredYaw = Math.atan2(dy, dx) + sweep;
          desiredPitch = Math.max(-1.0, Math.min(1.0, Math.atan2(dz + 0.5 * ballGravity * ft * ft, dist)));
          wantFire = true;

          if (
            !isInstagib &&
            bot.grenades > 0 &&
            !bot.grenadeHeld &&
            now >= mem.nextGrenadeTryMs &&
            dist > 220 &&
            dist < 660
          ) {
            // Lob grenade slightly higher to bounce behind enemy bunker!
            desiredPitch = Math.min(0.62, desiredPitch + 0.2);
            wantGrenade = true;
            mem.nextGrenadeTryMs = now + 6500;
          }
        }
      }

      // Smooth competitive turn speed (crisp snaps without robotic 1-tick 180 teleport)
      const maxTurn = target
        ? isInstagib
          ? 0.42
          : isDuel
            ? 0.36
            : isClutch
              ? 0.32
              : 0.28
        : isInstagib || isDuel
          ? 0.26
          : 0.2;
      const maxPitchTurn = isInstagib ? 0.26 : isDuel ? 0.22 : 0.18;
      const yawDiff = wrapAngleDelta(desiredYaw - bot.yaw);
      const lookYaw = bot.yaw + Math.max(-maxTurn, Math.min(maxTurn, yawDiff));
      const pitchDiff = desiredPitch - bot.pitch;
      const lookPitch = bot.pitch + Math.max(-maxPitchTurn, Math.min(maxPitchTurn, pitchDiff));

      // Verify gun barrel isn't blocked by our own bunker lip (checked at 32Hz when firing or throwing)
      if ((wantFire || wantGrenade || wantSmoke) && Math.abs(yawDiff) < 0.34) {
        if (((tick + mem.stagger) & 1) === 0) {
          const cp = Math.cos(lookPitch);
          SCRATCH_EYE_B[0] = bx + cp * Math.cos(lookYaw) * 44;
          SCRATCH_EYE_B[1] = by + cp * Math.sin(lookYaw) * 44;
          SCRATCH_EYE_B[2] = eyeZ + Math.sin(lookPitch) * 44;
          const clearTr = this.world.collider.traceRayInto(SCRATCH_EYE_A, SCRATCH_EYE_B, MASK_SHOT, TR_LOS);
          mem.muzzleClear = !clearTr.hit;
        }
      } else {
        wantFire = false;
      }
      let fire = wantFire && mem.muzzleClear;

      // -----------------------------------------------------------------------
      // 5. Movement: Bunker-Peeking Snap-Shooting, Opening Strafe-Jump Rollouts & Crouch-Sliding!
      // -----------------------------------------------------------------------
      const relAngle = moveYaw - lookYaw;
      let forward = Math.cos(relAngle);
      let right = -Math.sin(relAngle);
      let wantJump = false;
      let wantCrouch = false;

      const nearNode = curNodeIdx >= 0 ? curNodeIdx : this.nav.nearestNode(bot.pmove.origin);
      const nearCover = nearNode >= 0 ? this.nav.coverScore[nearNode] : 0;

      if (target && !shootingPongOrb) {
        mem.snapState.strafeSign = mem.strafeSign;
        mem.snapState.slideUntilMs = mem.slideUntilMs;
        mem.snapState.slideCooldownMs = mem.slideCooldownMs;

        SCRATCH_SNAP_IN.now = now;
        SCRATCH_SNAP_IN.tick = tick;
        SCRATCH_SNAP_IN.slot = bot.slot;
        SCRATCH_SNAP_IN.mode = mode;
        SCRATCH_SNAP_IN.isClutch = isClutch;
        SCRATCH_SNAP_IN.markerId = bot.marker;
        SCRATCH_SNAP_IN.nearCover = nearCover;
        SCRATCH_SNAP_IN.coverPeekX = nearNode >= 0 ? this.nav.coverPeekX[nearNode] : 0;
        SCRATCH_SNAP_IN.coverPeekY = nearNode >= 0 ? this.nav.coverPeekY[nearNode] : 0;
        SCRATCH_SNAP_IN.targetDistSq = mem.targetDistSq;
        SCRATCH_SNAP_IN.lookYaw = lookYaw;
        SCRATCH_SNAP_IN.baseForward = forward;
        SCRATCH_SNAP_IN.baseRight = right;
        SCRATCH_SNAP_IN.speed2d = speed2d;
        SCRATCH_SNAP_IN.onGround = bot.pmove.onGround;
        SCRATCH_SNAP_IN.carryingFlag = Boolean(bot.carryingFlagId);
        SCRATCH_SNAP_IN.noAir = bot.noAir;
        SCRATCH_SNAP_IN.muzzleClear = mem.muzzleClear;
        SCRATCH_SNAP_IN.shotsFiredSinceLastTick = shotsFiredSinceLastTick;

        updateBunkerPeekAndSnapInto(SCRATCH_SNAP_IN, mem.snapState, SCRATCH_SNAP_OUT);

        forward = SCRATCH_SNAP_OUT.forward;
        right = SCRATCH_SNAP_OUT.right;
        wantCrouch = SCRATCH_SNAP_OUT.wantCrouch;
        mem.strafeSign = mem.snapState.strafeSign;
        if (!SCRATCH_SNAP_OUT.allowFire) {
          fire = false;
        } else if (mem.snapState.phase === 'open' && fire) {
          // Human-paced 3-6 ball open-lane burst cadence with brief 140-235ms breath/re-aim windows!
          const tSpd2d = Math.hypot(target.pmove.velocity[0], target.pmove.velocity[1]);
          const burstAllowed = updateOpenBurstCadenceInto(
            now,
            bot.slot,
            mode,
            bot.marker,
            mem.targetDistSq,
            tSpd2d,
            shotsFiredSinceLastTick,
            mem.openBurstState,
          );
          if (!burstAllowed) {
            fire = false;
          }
        }
        if (SCRATCH_SNAP_OUT.triggerSlide) {
          mem.slideUntilMs = mem.snapState.slideUntilMs;
          mem.slideCooldownMs = mem.snapState.slideCooldownMs;
        }
        if ((bot.carryingFlagId || bot.noAir) && bot.pmove.onGround && !bot.pmove.jumpHeld && speed2d > 240 && distToWp > 90 && !pauseForDoor) {
          wantJump = true;
        }
      } else {
        mem.snapState.phase = 'open';
        // Opening Strafe-Jump Rollouts + Open-Field Q2/DP2 Bunny-Hopping!
        const distToGoal = Math.hypot(mem.goalX - bx, mem.goalY - by);
        const isRollout =
          !bot.carryingFlagId &&
          !bot.noAir &&
          now - mem.spawnTimeMs < OPENING_ROLLOUT_DURATION_MS &&
          distToGoal > 120;
        const maxTurnTol = isRollout ? 0.82 : 0.58;
        let straightAhead = true;
        if (mem.pathIdx + 1 < mem.pathLen) {
          const nextId = mem.pathIds[mem.pathIdx + 1];
          const segYaw = Math.atan2(this.nav.nodeY[nextId] - wpY, this.nav.nodeX[nextId] - wpX);
          if (Math.abs(wrapAngleDelta(segYaw - moveYaw)) > maxTurnTol) {
            straightAhead = false;
          }
        }
        const onFlatOpenRun =
          straightAhead &&
          (distToWp > 32 || mem.pathIdx + 1 < mem.pathLen) &&
          distToGoal > (isRollout ? 115 : 140) &&
          (wpFlags & (EDGE_CROUCH | EDGE_LADDER)) === 0 &&
          wpZ <= bz + 28;

        if (onFlatOpenRun && !isRidingPlat && !pauseForDoor && !breakingDoorway) {
          const strafeCap = this.nav.cellSize >= 104 ? 450 : 415;
          computeStrafeJumpRolloutInto(
            bot.pmove.velocity[0],
            bot.pmove.velocity[1],
            speed2d,
            bot.pmove.onGround,
            bot.pmove.jumpHeld,
            moveYaw,
            lookYaw,
            mem.airStrafeSign,
            this.world.settings.physicsPreset,
            isRollout,
            strafeCap,
            forward,
            right,
            SCRATCH_STRAFE_OUT,
          );
          forward = SCRATCH_STRAFE_OUT.forward;
          right = SCRATCH_STRAFE_OUT.right;
          wantJump = SCRATCH_STRAFE_OUT.wantJump;
          mem.airStrafeSign = SCRATCH_STRAFE_OUT.nextAirStrafeSign;
        }

        // Sliding func_door pause: ease into the 56u proximity trigger when closed, pause smoothly while opening!
        if (pauseForDoor && waitingDoor) {
          const doorScale = waitingDoor.state === 'opening' ? 0.14 : 0.62;
          forward *= doorScale;
          right *= 0.15;
          wantJump = false;
          wantCrouch = false;
        } else if (breakingDoorway) {
          // Hold steady at doorway while firing a crisp burst to shatter glass/crate!
          forward *= 0.2;
          right = 0;
          wantJump = false;
          wantCrouch = false;
        }

        // Crouch-slide cleanly into opening bunkers, power markers, or flag pickups at high speed!
        if (
          bot.pmove.onGround &&
          !isRidingPlat &&
          !pauseForDoor &&
          !breakingDoorway &&
          speed2d > (isRollout ? 235 : 260) &&
          distToGoal < (isRollout ? 175 : 165) &&
          distToGoal > 42 &&
          now >= mem.slideCooldownMs
        ) {
          mem.slideUntilMs = now + 380;
          mem.slideCooldownMs = now + 2200;
        }
      }

      // Active jitmove crouch-slide override (keep forward sprint + crouch!)
      if (now < mem.slideUntilMs && bot.pmove.onGround && speed2d > 140) {
        wantCrouch = true;
        wantJump = false;
        if (!target) forward = 1;
      }

      // Nav-edge traversal flags (jumps, crouch tunnels, ladders, stuck escape)
      if ((wpFlags & EDGE_CROUCH) !== 0) {
        wantCrouch = true;
      }
      if ((wpFlags & EDGE_LADDER) !== 0) {
        wantJump = true;
        forward = 1;
      }
      const needClimb =
        !isRidingPlat &&
        ((wpFlags & EDGE_JUMP) !== 0 || wpZ > bz + 18) &&
        bot.pmove.onGround &&
        !bot.pmove.jumpHeld &&
        ((tick + bot.slot) % 8 === 0);

      if (needClimb) wantJump = true;

      // Lightweight friendly anti-clumping separation (`minSep = 68u` bot-bot, `>= 96u` around human
      // teammates + forward crosshair corridor sidestep) so teammates fan out cleanly across lanes,
      // doorways & bunkers without body-blocking peeks or walking into a human's line of fire!
      if (
        !isRidingPlat &&
        !isJumpPadAirborne &&
        !pauseForDoor &&
        (wpFlags & EDGE_LADDER) === 0
      ) {
        computeFriendlySeparationInto(bot, players, lookYaw, SCRATCH_SEP_OUT);
        if (SCRATCH_SEP_OUT.active) {
          const sepWeight = bot.carryingFlagId
            ? 0.35
            : SCRATCH_SEP_OUT.humanCrosshairYield
              ? 0.95
              : 0.80;
          forward += SCRATCH_SEP_OUT.sepForward * sepWeight;
          right += SCRATCH_SEP_OUT.sepRight * sepWeight;
        }
      }

      // Crisp stuck-geometry escape: lateral sidestep + hop (+ brief crouch-dip on stubborn lip)
      const inUnstuckBurst = now < mem.unstuckUntilMs;
      if ((mem.stuckCount > 0 || inUnstuckBurst) && !isRidingPlat && !isJumpPadAirborne) {
        if (
          bot.pmove.onGround &&
          !bot.pmove.jumpHeld &&
          (inUnstuckBurst ? (tick + bot.slot) % 6 === 0 : (tick + bot.slot) % 10 === 0)
        ) {
          wantJump = true;
        }
        const sideBoost = inUnstuckBurst ? 0.95 : 0.85;
        forward = forward * 0.45 + 0.35;
        right = Math.max(-1, Math.min(1, right * 0.25 + mem.strafeSign * sideBoost));
        if (mem.stuckCount >= 2 && (tick & 31) < 10) {
          wantCrouch = true;
          wantJump = false;
        }
      }

      // Jump pad (trigger_push) momentum preservation: never jam reverse braking mid-flight!
      if (isJumpPadAirborne) {
        wantJump = false;
        wantCrouch = false;
        if (speed2d > 40) {
          const velYaw = Math.atan2(bot.pmove.velocity[1], bot.pmove.velocity[0]);
          const steerDelta = wrapAngleDelta(moveYaw - velYaw);
          const clampedSteer =
            velYaw + (steerDelta > 0.85 ? 0.85 : steerDelta < -0.85 ? -0.85 : steerDelta);
          const relAir = clampedSteer - lookYaw;
          forward = Math.cos(relAir);
          right = -Math.sin(relAir);
        } else {
          const relAir = moveYaw - lookYaw;
          forward = Math.cos(relAir);
          right = -Math.sin(relAir);
        }
      }

      // Mutate bot.pendingInput in place (ZERO per-tick object allocations!)
      bot.yaw = lookYaw;
      bot.pitch = lookPitch;
      bot.firing = fire;
      bot.wantThrowGrenade = wantGrenade && Math.abs(yawDiff) < 0.25 && mem.muzzleClear;
      bot.wantThrowSmoke = wantSmoke && Math.abs(yawDiff) < 0.34 && mem.muzzleClear;
      const inp = bot.pendingInput;
      inp.forward = forward < -1 ? -1 : forward > 1 ? 1 : forward;
      inp.right = right < -1 ? -1 : right > 1 ? 1 : right;
      inp.yaw = lookYaw;
      inp.pitch = lookPitch;
      inp.jump = wantJump;
      inp.crouch = wantCrouch;
    }
  }
}
