import {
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
  PLAYER_MINS,
  PLAYER_STAND_MAXS,
  SimPlayer,
  STAND_EYE_Z,
  normalizeBarrelId,
  normalizeHopperCapacity,
  normalizeMarkerId,
} from '@dp3/sim';
import {
  BspNavGraph,
  EDGE_CROUCH,
  EDGE_DROP,
  EDGE_JUMP,
  EDGE_LADDER,
  EDGE_WATER_EXIT,
  MAX_PATH_LEN,
  NAV_GRAPH_CACHE,
} from './navGraph.js';
import { BotMotion } from './botMotion.js';
import {
  BotRole,
  BotSkillProfile,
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
  createBotSkillProfile,
  evaluateBotSkillProfileInto,
  evaluateEndgameUrgencyInto,
  evaluateHumanFlagYieldInto,
  evaluateSuppressionEconomy,
  findRolloutPowerPickupInto,
  isScrimOrMatchStandDown,
  resolveWorldBotSkillPreset,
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
const TR_LOS = createTraceResult();

const SCRATCH_P0: Vec3 = [0, 0, 0];
const SCRATCH_P1: Vec3 = [0, 0, 0];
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

export { BspNavGraph, type NavNode } from './navGraph.js';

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
  motion: BotMotion;
  coverNode: number;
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
  carriedFlagId: string | null;
  targetDistSq: number;
  hadTargetLastTick: boolean;
  firstSeenMs: number;
  noticeAtMs: number;
  reactAtMs: number;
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
  orbLosClear: boolean;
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
  private nextLaneSmokeMs = 0;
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
  private readonly activeSkillProfile: BotSkillProfile = createBotSkillProfile();
  private adaptiveSkillLevel = 0.5;
  private lastSkillUpdateMs = -1;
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
      skillPreset: this.activeSkillProfile.preset,
      effectiveSkillLevel: this.activeSkillProfile.skillLevel,
    };
  }

  /**
   * Read-only view of the currently active `sv_bot_skill` (`easy | normal | pro | adaptive`)
   * scaling profile computed for this match tick.
   */
  getActiveSkillProfile(): Readonly<BotSkillProfile> {
    return this.activeSkillProfile;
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
        motion: new BotMotion(),
        coverNode: -1,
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
        carriedFlagId: null,
        targetDistSq: Infinity,
        hadTargetLastTick: false,
        firstSeenMs: 0,
        noticeAtMs: 0,
        reactAtMs: 0,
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
        orbLosClear: false,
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
      if (!this.world.collider.rayBlocked(eye, SCRATCH_EYE_B, MASK_SHOT)) return true;
    }
    // Check head peek over waist-high bunkers within medium range (tightened slightly on dense maps for <0.15ms AI budget)
    const headPeekDistSq = this.nav.nodes.length > 650 ? 820 * 820 : 1150 * 1150;
    if (!other.pmove.ducked && distSq < headPeekDistSq) {
      SCRATCH_EYE_B[2] = oz + STAND_EYE_Z + 4;
      if (
        !this.world.isLineBlockedBySmoke(eye, SCRATCH_EYE_B) &&
        !this.isLineBlockedByDoor(eye, SCRATCH_EYE_B, doors)
      ) {
        if (!this.world.collider.rayBlocked(eye, SCRATCH_EYE_B, MASK_SHOT)) return true;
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

  private get publicTeamFlags(): boolean {
    return this.world.mode === 'ctf' && !!this.world.settings.publicCtfRounds &&
      !this.world.scrim?.isScrim && this.world.flags.length > 1;
  }

  private canScreenLane(bot: SimPlayer, mem: BotMemory, now: number): boolean {
    // One team-wide screen at a time. Don't cover a flag run or replace a
    // player's smoke while it is in flight or still hanging over a lane.
    if (now < this.nextLaneSmokeMs || !this.publicTeamFlags ||
        this.world.settings.smokeGrenadesEnabled === false || this.world.smokeClouds.length ||
        this.anyCarriers.length || this.aliveCounts[bot.team] < 2 ||
        bot.smokeGrenades <= 0 || bot.smokeHeld || now < bot.nextSmokeMs ||
        bot.pmove.ducked || !mem.muzzleClear || now - mem.firstSeenMs < 150 ||
        mem.targetDistSq < 265 * 265 || mem.targetDistSq > 850 * 850) return false;
    for (const grenade of this.world.grenades) if (grenade.kind === 'smoke') return false;
    return true;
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
    const flagRun = this.publicTeamFlags && mem.role === 'runner';
    if (!flagRun && !endgameUrgent && !isInstagib && !mem.targetId && this.findNearbyDroppedGearGoal(bot, now, SCRATCH_GOAL)) {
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
      if (!flagRun && !endgameUrgent && timeAliveMs < OPENING_ROLLOUT_DURATION_MS) {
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

    let hasHumans = false;
    for (const p of this.world.players.values()) {
      players.push(p);
      if (!p.isBot && !p.isSpectator) {
        hasHumans = true;
      }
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
          // A survivor also starts from a new spawn. Discard the previous
          // lane, cover and escape plan on the first active tick.
          mem.wasAlive = false;
          mem.motion.reset();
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
          mem.orbLosClear = false;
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

    const scanMask = isDuel ? 1 : wave6Kind === 'pong' && this.nav.nodes.length > 650 ? 7 : 3;
    const maxAcquireDistSq = isInstagib ? 3000 * 3000 : 2600 * 2600;
    const maxFireDist = isInstagib ? 2800 : 2250;
    const suppressWindowMs = isInstagib ? 420 : isDuel ? 680 : 880;

    // Evaluate `sv_bot_skill` (`easy | normal | pro | adaptive`) with zero-GC fast-path!
    const skillProfile = this.activeSkillProfile;
    const requestedSkillPreset = resolveWorldBotSkillPreset(this.world);
    const needSkillEval =
      this.lastSkillUpdateMs < 0 ||
      requestedSkillPreset !== skillProfile.preset ||
      (requestedSkillPreset === 'adaptive' &&
        (hasHumans || skillProfile.adaptiveHumanSamples > 0) &&
        (tick & 7) === 0);
    if (needSkillEval) {
      const skillDtSec =
        this.lastSkillUpdateMs >= 0 && now >= this.lastSkillUpdateMs
          ? (now - this.lastSkillUpdateMs) * 0.001
          : 0;
      this.lastSkillUpdateMs = now;
      this.adaptiveSkillLevel = evaluateBotSkillProfileInto(
        this.world,
        players,
        skillProfile,
        this.adaptiveSkillLevel,
        skillDtSec,
      );
    }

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
        mem.orbLosClear = false;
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
        mem.motion.reset();
        mem.aimErrorYaw = mem.aimErrorPitch = 0;
        mem.aimTargetYawErr = mem.aimTargetPitchErr = 0;
        mem.nextJitterMs = 0;
        mem.coverNode = -1;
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
        mem.orbLosClear = false;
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
      const previousTarget = mem.targetId ? this.world.players.get(mem.targetId) : undefined;
      if (mem.targetId) {
        const cur = previousTarget;
        if (cur && cur.alive && !cur.isSpectator && cur.team !== bot.team) {
          const dx = cur.pmove.origin[0] - bx;
          const dy = cur.pmove.origin[1] - by;
          const dz = cur.pmove.origin[2] - bz;
          const dSq = dx * dx + dy * dy + dz * dz;
          if (dSq < maxAcquireDistSq) {
            // Re-verify locked target LOS (32Hz close/standard; 16Hz at >480u on dense maps + instant O(1) smoke/door checks every tick!)
            const losMask = this.nav.nodes.length > 650 && dSq > 480 * 480 ? 3 : 1;
            if (((tick + mem.stagger) & losMask) === 0) {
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

      // Full scan every 4th tick (16Hz; 32Hz in 1v1/2v2 duel; 8Hz when already locked onto a live enemy!)
      const activeScanMask = target !== null && !isDuel ? 7 : scanMask;
      if (((tick + mem.stagger) & activeScanMask) === 0) {
        const curTargetPriority =
          target && mem.priorityThreatId === target.id
            ? 0.38
            : target?.carryingFlagId
              ? 0.45
              : 1.0;
        let bestEnemy: SimPlayer | null = target;
        // Finish a peek instead of switching between two nearly equidistant jerseys.
        // A closer threat or a flag carrier can still win the weighted comparison.
        const keepFocus = now - mem.firstSeenMs < 480 ? 0.45 : 0.70;
        let bestScore = target ? mem.targetDistSq * curTargetPriority * keepFocus : maxAcquireDistSq;
        let bestRawDistSq = target ? mem.targetDistSq : Infinity;
        const botLookX = Math.cos(bot.yaw);
        const botLookY = Math.sin(bot.yaw);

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
          // A flag or escort assignment is a routing hint, not vision behind us.
          // Allow a wider peripheral response to someone passing at arm's length.
          const facing = dx * botLookX + dy * botLookY;
          const rearLimit = dSq < 180 * 180 ? 0.36 : 0.03;
          if (facing < 0 && facing * facing > rearLimit * (dx * dx + dy * dy)) continue;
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
            // Commit to a reaction time at first sight. A later skill change,
            // range change or a blink of cover must not advance this deadline.
            mem.firstSeenMs = now;
            const publicDelay = mode === 'ctf' && this.world.settings.publicCtfRounds &&
              !this.world.scrim?.isScrim && skillProfile.preset !== 'pro'
              ? 64 + (bot.slot * 17 + tick % 47) % 48 : 0;
            const reaction = Math.max(125, computeHumanReactionMs(bot.slot, mode, isClutch,
              Math.sqrt(bestRawDistSq)) + skillProfile.reactionOffsetMs + publicDelay);
            mem.noticeAtMs = now + reaction * (0.46 - 0.24 * skillProfile.skillLevel);
            mem.reactAtMs = now + reaction;
            mem.nextJitterMs = now;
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
      } else if (mem.hadTargetLastTick && previousTarget?.alive && !previousTarget.isSpectator &&
          previousTarget.team !== bot.team && now >= mem.noticeAtMs) {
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
      // A grab, drop or cap changes the runner's destination immediately.
      // Don't spend the remainder of a repath interval circling the old flag.
      if (mem.carriedFlagId !== bot.carryingFlagId) {
        mem.carriedFlagId = bot.carryingFlagId;
        mem.nextRepathMs = 0;
      }
      // Quick staggered opportunistic detour for grounded dropped upgrades / CO2 within ~160u
      if (
        !target &&
        !(this.publicTeamFlags && mem.role === 'runner') &&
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
        hasHumans &&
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
      const directGoalDist = Math.hypot(mem.goalX - bx, mem.goalY - by);
      const approachingBase = !!bot.carryingFlagId && directGoalDist < 260 && Math.abs(mem.goalZ - bz) < 84;
      const reachRadius = Math.max(52, this.nav.cellSize * 0.52);
      while (mem.pathIdx < mem.pathLen) {
        const nid = mem.pathIds[mem.pathIdx];
        const curFlags = mem.pathFlags[mem.pathIdx];
        const dxW = this.nav.nodeX[nid] - bx;
        const dyW = this.nav.nodeY[nid] - by;
        const dWp = Math.hypot(dxW, dyW);
        const rawDzWp = this.nav.nodeZ[nid] - bz;
        const dzWp = Math.abs(rawDzWp);
        const isSpecialCur = (curFlags & (EDGE_DROP | EDGE_LADDER | EDGE_WATER_EXIT)) !== 0;
        const isSpecialNext =
          mem.pathIdx + 1 < mem.pathLen &&
          (mem.pathFlags[mem.pathIdx + 1] & (EDGE_DROP | EDGE_LADDER | EDGE_WATER_EXIT)) !== 0;
        const isSpecialSoon =
          mem.pathIdx + 2 < mem.pathLen &&
          (mem.pathFlags[mem.pathIdx + 2] & (EDGE_DROP | EDGE_LADDER | EDGE_WATER_EXIT)) !== 0;
        const isTightChoke = this.nav.coverScore[nid] >= 3 || (hasClosedDoors && isSpecialSoon);
        // At the final corner a wide reach radius can leave the runner pressing
        // into the side of the doorway until recovery hops them off the ledge.
        const tol = approachingBase && !curFlags ? 14 :
          isTightChoke ? 26 : isSpecialCur || isSpecialNext ? 42 : reachRadius;
        // Floor nodes can be far below a swimmer. Advance horizontally while
        // submerged, but keep aiming at a bank until we have actually climbed it.
        const swimming = (bot.pmove.waterLevel ?? 0) >= 2;
        const climbingOut = swimming && (curFlags & EDGE_WATER_EXIT) !== 0 && rawDzWp > 18;
        if (dWp < tol && !climbingOut && (dzWp < 80 || (swimming && rawDzWp < 0))) {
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
          ((tick + mem.stagger) & 3) === 0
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

      // Only shortcut the last turn into base when the runner actually fits.
      // A thin wall can separate a home flag from a lane just a few steps away.
      let turningIntoBase = false;
      if (approachingBase && mem.pathIdx < mem.pathLen) {
        SCRATCH_P0[0] = mem.goalX;
        SCRATCH_P0[1] = mem.goalY;
        SCRATCH_P0[2] = mem.goalZ;
        const lane = this.world.collider.traceBoxInto(
          PLAYER_MINS, PLAYER_STAND_MAXS, bot.pmove.origin, SCRATCH_P0, MASK_PLAYERSOLID, TR_LOS,
        );
        turningIntoBase = lane.hit || lane.startsolid;
        if (!turningIntoBase && directGoalDist < 180) mem.pathIdx = mem.pathLen;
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

      if (now >= mem.nextStrafeFlipMs && mem.snapState.phase === 'open') {
        mem.strafeSign = Math.sin(now * 0.011 + bot.slot * 3.7) >= 0 ? 1 : -1;
        const fastDuelFlip = target && (isDuel || isInstagib);
        const rawFlipMs = fastDuelFlip
          ? 280 + ((bot.slot * 97 + tick * 13) % 240)
          : 520 + ((bot.slot * 131 + tick * 13) % 520);
        mem.nextStrafeFlipMs = now + Math.round(rawFlipMs * skillProfile.strafeFlipMult);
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
            // Re-verify BSP raytrace to Pong orb at 16Hz (keeps dense-map Pong AI well below 0.12ms/tick!)
            if (((tick + mem.stagger) & 3) === 0) {
              const orbTr = this.world.collider.traceRayInto(SCRATCH_EYE_A, SCRATCH_EYE_B, MASK_SHOT, TR_LOS);
              mem.orbLosClear = !orbTr.hit || orbTr.fraction > 0.9;
            }
            if (mem.orbLosClear) {
              shootingPongOrb = true;
            }
          } else {
            mem.orbLosClear = false;
          }
        } else {
          mem.orbLosClear = false;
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
            // Stop laying paint down a lane once we've run past it.
            (SCRATCH_EYE_B[0] - bx) * Math.cos(bot.yaw) + (SCRATCH_EYE_B[1] - by) * Math.sin(bot.yaw) > 0 &&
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
      } else if (target && now < mem.noticeAtMs) {
        // Keep the existing sight picture briefly before reacting to a new contact.
        desiredYaw = bot.yaw;
        desiredPitch = bot.pitch;
      } else if (target && this.canScreenLane(bot, mem, now)) {
        // Aim low and let the existing turn and muzzle checks line up the
        // throw. The grenade uses the same inventory and physics as a human's.
        desiredYaw = Math.atan2(target.pmove.origin[1] - by, target.pmove.origin[0] - bx);
        desiredPitch = -0.42;
        wantSmoke = Math.abs(bot.pitch - desiredPitch) <= 0.16;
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
        const reactionMs = mem.reactAtMs - mem.firstSeenMs;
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
        SCRATCH_AIM_SPREAD.yawAmplitude *= skillProfile.spreadMult;
        SCRATCH_AIM_SPREAD.pitchAmplitude *= skillProfile.spreadMult;

        if (now >= mem.nextJitterMs) {
          const s1 = Math.sin(now * 0.017 + bot.slot * 7.3);
          const s2 = Math.cos(now * 0.023 + bot.slot * 4.7);
          mem.aimTargetYawErr = s1 * SCRATCH_AIM_SPREAD.yawAmplitude;
          mem.aimTargetPitchErr = s2 * SCRATCH_AIM_SPREAD.pitchAmplitude;
          // A small bias persists for several balls before the next correction.
          mem.nextJitterMs = now + (isInstagib ? 175 : 245) + (bot.slot * 29 + tick) % 101;
        }
        // Smooth human tracking blend instead of choppy discrete aim jumps (scaled gently by sv_bot_skill)
        const aimBlend = 0.14 * skillProfile.aimBlendMult;
        mem.aimErrorYaw += (mem.aimTargetYawErr - mem.aimErrorYaw) * aimBlend;
        mem.aimErrorPitch += (mem.aimTargetPitchErr - mem.aimErrorPitch) * aimBlend;

        const dx = predX - bx;
        const dy = predY - by;
        const dz = predZ - eyeZ;
        const horiz = Math.hypot(dx, dy) || 1;
        desiredYaw = Math.atan2(dy, dx) + mem.aimErrorYaw;
        desiredPitch = Math.max(-1.15, Math.min(1.15, Math.atan2(dz, horiz) + mem.aimErrorPitch));

        if (!bot.noAir && dist < maxFireDist && now >= mem.reactAtMs) {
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
          const sweep = Math.sin(now * 0.009 + bot.slot) * 0.028;
          desiredYaw = Math.atan2(dy, dx) + sweep;
          desiredPitch = Math.max(-1.0, Math.min(1.0, Math.atan2(dz + 0.5 * ballGravity * ft * ft, dist)));
          // A disappearing target cannot bypass the original reaction delay.
          wantFire = now >= mem.reactAtMs;

          if (
            wantFire && !isInstagib &&
            bot.grenades > 0 &&
            !bot.grenadeHeld &&
            now >= mem.nextGrenadeTryMs &&
            dist > 220 &&
            dist < 660
          ) {
            // Lob grenade slightly higher to bounce behind enemy bunker!
            desiredPitch = Math.min(0.62, desiredPitch + 0.2);
            wantGrenade = true;
            wantFire = false;
          }
        }
      }

      // Hold the last observed lane through a brief occlusion. Do not track a
      // hidden player or bypass the normal reaction, suppression or LOS rules.
      if (!target && !suppressing && !shootingPongOrb && !breakingDoorway && !wantGrenade && !wantSmoke) {
        if (now - mem.lastSeenMs < 280) {
          desiredYaw = bot.yaw;
          desiredPitch = bot.pitch;
        } else if (wpFlags === 0 && mem.pathIdx + 1 < mem.pathLen && !pauseForDoor) {
          // Look into the bend without cutting the actual path across a corner.
          const next = mem.pathIds[mem.pathIdx + 1];
          const ahead = Math.atan2(this.nav.nodeY[next] - by, this.nav.nodeX[next] - bx);
          const blend = Math.max(0, 1 - distToWp / (this.nav.cellSize * 2));
          desiredYaw += wrapAngleDelta(ahead - moveYaw) * blend;
        }
      }

      const yawDiff = wrapAngleDelta(desiredYaw - bot.yaw);
      const pitchDiff = desiredPitch - bot.pitch;
      mem.motion.turn(yawDiff, pitchDiff, !!target || wantFire || wantSmoke || wantGrenade, skillProfile.turnSpeedMult);
      const lookYaw = bot.yaw + mem.motion.yawStep;
      const lookPitch = bot.pitch + mem.motion.pitchStep;

      // Re-check the barrel before every throw and at 32 Hz during a burst.
      if ((wantFire || wantGrenade || wantSmoke) && Math.abs(yawDiff) < 0.34) {
        if (wantSmoke || wantGrenade || ((tick + mem.stagger) & 1) === 0) {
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
      // Don't empty a burst while the marker is still crossing the lane.
      const linedUp = Math.abs(yawDiff - mem.motion.yawStep) < 0.14 &&
        Math.abs(pitchDiff - mem.motion.pitchStep) < 0.12;
      let fire = wantFire && mem.muzzleClear && linedUp;

      // -----------------------------------------------------------------------
      // 5. Movement: Bunker-Peeking Snap-Shooting, Opening Strafe-Jump Rollouts & Crouch-Sliding!
      // -----------------------------------------------------------------------
      const relAngle = moveYaw - lookYaw;
      let forward = Math.cos(relAngle);
      let right = -Math.sin(relAngle);
      let wantJump = false;
      let wantCrouch = false;

      // A path node can be several metres ahead or on another floor. Start a
      // peek at the actual bunker and retain its tangent across the peek/tuck.
      let nearNode = mem.coverNode;
      if (mem.snapState.phase === 'open' || nearNode < 0 ||
          Math.abs(this.nav.nodeZ[nearNode] - bz) > 48 ||
          Math.hypot(this.nav.nodeX[nearNode] - bx, this.nav.nodeY[nearNode] - by) > this.nav.cellSize) {
        nearNode = this.nav.nearestNode(bot.pmove.origin);
        if (nearNode >= 0 && (Math.abs(this.nav.nodeZ[nearNode] - bz) > 40 ||
            Math.hypot(this.nav.nodeX[nearNode] - bx, this.nav.nodeY[nearNode] - by) > this.nav.cellSize * 0.82)) {
          nearNode = -1;
        }
        mem.coverNode = nearNode;
      }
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
        SCRATCH_SNAP_IN.runningFlagRoute = this.publicTeamFlags && mem.role === 'runner' &&
          !mem.yieldingFlagToHumanId && !mem.detourActive && !mem.priorityThreatId;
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
          // Human-paced burst cadence with skill-scaled breath/re-aim windows!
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
            skillProfile,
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
        if (now - mem.lastSeenMs >= 150 || !nearCover || shootingPongOrb) mem.snapState.phase = 'open';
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
        const lookaheadSpecialMask = EDGE_CROUCH | EDGE_LADDER | EDGE_DROP | EDGE_WATER_EXIT;
        const nearSpecialAhead =
          (wpFlags & lookaheadSpecialMask) !== 0 ||
          (mem.pathIdx + 1 < mem.pathLen && (mem.pathFlags[mem.pathIdx + 1] & lookaheadSpecialMask) !== 0) ||
          (mem.pathIdx + 2 < mem.pathLen && (mem.pathFlags[mem.pathIdx + 2] & lookaheadSpecialMask) !== 0);
        const onFlatOpenRun =
          straightAhead &&
          nearCover < 3 &&
          !nearSpecialAhead &&
          (distToWp > 32 || mem.pathIdx + 1 < mem.pathLen) &&
          distToGoal > (isRollout ? 115 : 140) &&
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
          const along = (bot.pmove.velocity[0] * moveDirX + bot.pmove.velocity[1] * moveDirY) / Math.max(1, speed2d);
          wantJump = SCRATCH_STRAFE_OUT.wantJump &&
            (now - mem.lastSeenMs > 360 || !!bot.carryingFlagId || bot.noAir) &&
            mem.motion.runningJump(now, bot.slot, distToGoal, along, !!bot.carryingFlagId || bot.noAir, isRollout);
          if (SCRATCH_STRAFE_OUT.wantJump && !wantJump) {
            // The diagonal launch input belongs only to an actual takeoff.
            forward = Math.cos(relAngle);
            right = -Math.sin(relAngle);
          }
          mem.airStrafeSign = SCRATCH_STRAFE_OUT.nextAirStrafeSign;
        }

        // Sliding func_door pause: align squarely with the doorway center so bots never clip the sliding door leaf
        // into a jamb pocket (propaint1 launch chutes, castle1/siegecastle gates!), then ease through cleanly!
        if (pauseForDoor && waitingDoor) {
          const dcx = (waitingDoor.mins[0] + waitingDoor.maxs[0]) * 0.5;
          const dcy = (waitingDoor.mins[1] + waitingDoor.maxs[1]) * 0.5;
          const toDoorYaw = Math.atan2(dcy - by, dcx - bx);
          const relDoor = toDoorYaw - lookYaw;
          const doorScale = waitingDoor.state === 'opening' ? 0.14 : 0.62;
          forward = Math.cos(relDoor) * doorScale;
          right = -Math.sin(relDoor) * (waitingDoor.state === 'opening' ? 0.35 : 0.65);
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

      // Aim for the corner after allowing for momentum carried through the turn.
      if (turningIntoBase && !target && !pauseForDoor && !breakingDoorway) {
        const brake = bot.pmove.onGround ? 0.09 : 0.27;
        const dx = toWpX - bot.pmove.velocity[0] * brake;
        const dy = toWpY - bot.pmove.velocity[1] * brake;
        // Use enough stick to overcome ground friction even on a short last step.
        const distance = Math.hypot(dx, dy);
        const scale = 1 / Math.max(distance, Math.min(205, Math.max(42, distance * 2.4)));
        forward = (dx * Math.cos(lookYaw) + dy * Math.sin(lookYaw)) * scale;
        right = (dx * Math.sin(lookYaw) - dy * Math.cos(lookYaw)) * scale;
        wantJump = false;
        mem.slideUntilMs = 0;
      }

      // Tactical posture is optional. Forced traversal, swimming and recovery below still win.
      const sliding = now < mem.slideUntilMs && bot.pmove.onGround && speed2d > 140;
      wantCrouch = mem.motion.tuck(now, wantCrouch || (!!target && sliding), bot.slot,
        bot.pmove.onGround && !pauseForDoor && !breakingDoorway && !wantJump && !isRidingPlat);
      // Slides on the route into a pickup or flag have a precise run-up of their own.
      if (!target && sliding) {
        wantCrouch = true;
        wantJump = false;
        forward = 1;
      }

      // Nav-edge traversal flags (jumps, crouch tunnels, ladders, water-moat swim-out, stuck escape)
      if ((wpFlags & EDGE_CROUCH) !== 0) {
        wantCrouch = true;
      }
      if ((wpFlags & EDGE_LADDER) !== 0) {
        wantJump = true;
        forward = 1;
      }
      const waterLevel = bot.pmove.waterLevel ?? 0;
      const inWaterExit =
        (waterLevel >= 2 && (wpZ > bz - 8 || (wpFlags & EDGE_WATER_EXIT) !== 0)) ||
        (waterLevel >= 1 && (wpFlags & EDGE_WATER_EXIT) !== 0);
      if (inWaterExit) {
        // Hold +moveup continuously so Q2 stepPmove swims up & triggers PM_CheckWaterJump over moat walls!
        wantJump = true;
        wantCrouch = false;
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

      // Crisp stuck-geometry escape: lateral sidestep + hop (+ brief V-corner back-out on repeated wedges!)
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
        if (mem.stuckCount >= 2 && inUnstuckBurst && mem.unstuckUntilMs - now > 220) {
          // Back cleanly out of V-shaped barrier/chute wedges before sidestepping around!
          forward = -0.75;
          wantJump = false;
        } else {
          forward = forward * 0.45 + 0.35;
        }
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
      // A throw uses the same eased aim as a shot. Don't consume the plan or
      // its cooldown while the marker is still rising into the launch angle.
      const throwReady = mem.muzzleClear && Math.abs(pitchDiff - mem.motion.pitchStep) < 0.10;
      bot.wantThrowGrenade = wantGrenade && throwReady && Math.abs(yawDiff) < 0.25;
      bot.wantThrowSmoke = wantSmoke && throwReady && Math.abs(yawDiff) < 0.34;
      if (bot.wantThrowSmoke) {
        mem.tacticalSmokeActive = false;
        mem.nextSmokeTryMs = now + 8500;
        if (this.publicTeamFlags) this.nextLaneSmokeMs = now + 30000;
      }
      if (bot.wantThrowGrenade) {
        mem.tacticalGrenadeActive = false;
        mem.nextGrenadeTryMs = now + (suppressing ? 6500 : 7000);
      }
      const inp = bot.pendingInput;
      const freeGround = bot.pmove.onGround && !isRidingPlat && !pauseForDoor && !breakingDoorway &&
        !wantJump && !wpFlags && !waterLevel && !inUnstuckBurst && mem.stuckCount === 0 &&
        now >= mem.slideUntilMs;
      mem.motion.steer(lookYaw, forward, right, freeGround);
      inp.forward = mem.motion.forward;
      inp.right = mem.motion.right;
      inp.yaw = lookYaw;
      inp.pitch = lookPitch;
      inp.jump = wantJump;
      inp.crouch = wantCrouch;
    }
  }
}
