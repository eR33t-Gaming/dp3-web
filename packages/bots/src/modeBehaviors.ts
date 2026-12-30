import { MASK_PLAYERSOLID, TeamId, Vec3, createTraceResult } from '@dp3/bsp';
import {
  BARREL_PROFILES,
  BARREL_RANK,
  MARKER_PROFILES,
  MARKER_RANK,
  MatchWorld,
  PLAYER_MINS,
  PLAYER_STAND_MAXS,
  SimPickup,
  SimPlayer,
  normalizeBarrelId,
  normalizeHopperCapacity,
  normalizeMarkerId,
} from '@dp3/sim';

// ---------------------------------------------------------------------------
// Locked Shared Wave 6 Mode Contract (structurally identical to @dp3/sim ModeRuntimeState!)
// ---------------------------------------------------------------------------

export type Wave6ModeKind = 'koth' | 'tdm' | 'siege' | 'pong';

export interface ModeRuntimeState {
  kind: Wave6ModeKind;
  scoreLimit: number;
  hillOrigin?: Vec3;
  hillRadius?: number;
  hillOwnerTeam?: TeamId | 0;
  hillCapturingTeam?: TeamId | 0;
  hillCaptureProgress?: number; // 0..1
  hillContested?: boolean;
  attackerTeam?: TeamId;
  defenderTeam?: TeamId;
  siegeTimeRemainingMs?: number;
  siegeObjectiveOrigin?: Vec3;
  siegeObjectiveRadius?: number;
  siegeBreachProgress?: number; // 0..1
  pongOrigin?: Vec3;
  pongVelocity?: Vec3;
  pongRadius?: number;
  pongLastTouchTeam?: TeamId | 0;
  pongGoalTeam1?: Vec3;
  pongGoalTeam2?: Vec3;
  pongGoalRadius?: number;
}

export type Wave6TacticalRole =
  | 'hill_rusher'
  | 'perimeter_anchor'
  | 'koth_flanker'
  | 'lane_hunter'
  | 'pickup_opportunist'
  | 'siege_attacker'
  | 'siege_breacher'
  | 'siege_defender'
  | 'pong_striker'
  | 'pong_sweeper';

export interface Wave6NavQuery {
  readonly activeTeamCount: 2 | 4;
  readonly nodeX: Float32Array;
  readonly nodeY: Float32Array;
  readonly nodeZ: Float32Array;
  readonly coverScore: Uint8Array;
  readonly lane: Int8Array;
  readonly componentId: Int32Array;
  readonly mainComponent: number;
  readonly teamAnchors: Readonly<Record<TeamId, Vec3>>;
  nearestNode(pos: Vec3, requiredComponent?: number): number;
  findCoverNodeInRing(
    cx: number,
    cy: number,
    cz: number,
    minRadius: number,
    maxRadius: number,
    biasDirX: number,
    biasDirY: number,
    seed: number,
    requiredComponent?: number,
  ): number;
  pickMidfieldNodeForLane(lane: -1 | 0 | 1, seed: number): number;
}

export interface Wave6GoalContext {
  readonly world: MatchWorld;
  readonly nav: Wave6NavQuery;
  readonly modeKind: Wave6ModeKind;
  readonly modeState: ModeRuntimeState | null;
  readonly bot: SimPlayer;
  readonly players: readonly SimPlayer[];
  readonly teamBaseCenters: readonly (Vec3 | null)[];
  readonly arenaCenterX: number;
  readonly arenaCenterY: number;
  readonly now: number;
  readonly teamOrd: number;
  readonly teamBotCount: number;
  readonly isDesignatedSweeper: boolean;
  readonly assignedLane: -1 | 0 | 1;
  readonly nextGrenadeTryMs: number;
  readonly nextSmokeTryMs: number;
}

export interface Wave6GoalOutput {
  handled: boolean;
  modeRole: Wave6TacticalRole | null;
  goalX: number;
  goalY: number;
  goalZ: number;
  preferredLane: -1 | 0 | 1 | 99;
  repathIntervalMs: number;
  priorityEnemyId: string | null;
  grenadeTargetActive: boolean;
  grenadeTargetX: number;
  grenadeTargetY: number;
  grenadeTargetZ: number;
  smokeTargetActive: boolean;
  smokeTargetX: number;
  smokeTargetY: number;
  smokeTargetZ: number;
}

export interface PongShotPlanOutput {
  shootOrb: boolean;
  aimX: number;
  aimY: number;
  aimZ: number;
  pushAlignment: number;
  distToOrb: number;
}

export interface Wave6BotDiagnostics {
  readonly botId: string;
  readonly team: TeamId;
  readonly modeKind: Wave6ModeKind;
  readonly modeRole: Wave6TacticalRole;
  readonly shootingPongOrb: boolean;
  readonly priorityEnemyId: string | null;
}

interface Wave6WorldView {
  mode?: string;
  modeState?: ModeRuntimeState | null;
  modeRuntimeState?: ModeRuntimeState | null;
  getModeRuntimeState?: () => ModeRuntimeState | null | undefined;
  // Live zero-GC MatchWorld runtime fields (populated by @dp3/sim initModeRuntimeState/step)
  hillOrigin?: Vec3;
  hillRadius?: number;
  hillOwnerTeam?: TeamId | 0;
  hillCapturingTeam?: TeamId | 0;
  hillCaptureProgress?: number;
  hillContested?: boolean;
  siegeAttackerTeam?: TeamId;
  siegeDefenderTeam?: TeamId;
  siegeTimeRemainingMs?: number;
  siegeObjectiveOrigin?: Vec3;
  siegeObjectiveRadius?: number;
  siegeBreachProgress?: number;
  pongOrigin?: Vec3;
  pongVelocity?: Vec3;
  pongRadius?: number;
  pongLastTouchTeam?: TeamId | 0;
  pongGoalTeam1?: Vec3;
  pongGoalTeam2?: Vec3;
  pongGoalRadius?: number;
}

// ---------------------------------------------------------------------------
// Zero-GC Per-Tick Team Roster / Ordinal Scratch Buffers
// ---------------------------------------------------------------------------

const TEAM_ORD_BY_SLOT = new Int16Array(256);
const TEAM_COUNT_BY_TEAM = new Int16Array(5);
const TEAM_SWEEPER_SLOT = new Int16Array(5);
const TEAM_BOT_SLOTS: readonly SimPlayer[][] = [[], [], [], [], []];

const LIVE_KOTH_STATE: ModeRuntimeState = { kind: 'koth', scoreLimit: 60 };
const LIVE_TDM_STATE: ModeRuntimeState = { kind: 'tdm', scoreLimit: 25 };
const LIVE_SIEGE_STATE: ModeRuntimeState = { kind: 'siege', scoreLimit: 5 };
const LIVE_PONG_STATE: ModeRuntimeState = { kind: 'pong', scoreLimit: 5 };

const PONG_STRIKER_MIN_ALIGNMENT = 0.40;
const PONG_SWEEPER_EMERGENCY_ALIGNMENT = 0.25;
const PONG_STRIKER_MAX_OWN_GOAL_ALIGN = 0.10;
const PONG_SWEEPER_MAX_OWN_GOAL_ALIGN = -0.15;

// Zero-GC scratch buffers for curved/angled bunker goal validation
const MODE_TR = createTraceResult();
const MODE_P0: Vec3 = [0, 0, 0];
const MODE_P1: Vec3 = [0, 0, 0];

/**
 * Validates that a raw mode objective goal `(gx, gy, gz)` is clear of solid curved/angled
 * bunkers, walls, and void edges; if unobstructed and floor-supported, writes it untouched,
 * otherwise snaps cleanly to the nearest walkable nav node in `myComp` (zero-GC).
 */
export function snapModeGoalToClearNavInto(
  world: MatchWorld,
  nav: Wave6NavQuery,
  gx: number,
  gy: number,
  gz: number,
  myComp: number,
  out: Wave6GoalOutput,
): boolean {
  MODE_P0[0] = gx;
  MODE_P0[1] = gy;
  MODE_P0[2] = gz + 10;
  MODE_P1[0] = gx;
  MODE_P1[1] = gy;
  MODE_P1[2] = gz - 88;
  const tr = world.collider.traceBoxInto(
    PLAYER_MINS,
    PLAYER_STAND_MAXS,
    MODE_P0,
    MODE_P1,
    MASK_PLAYERSOLID,
    MODE_TR,
  );
  if (!tr.startsolid && !tr.allsolid && tr.hit && tr.planeNormal[2] >= 0.7) {
    out.goalX = gx;
    out.goalY = gy;
    out.goalZ = gz;
    return false;
  }

  MODE_P0[2] = gz;
  const snapIdx = nav.nearestNode(MODE_P0, myComp);
  if (snapIdx >= 0) {
    out.goalX = nav.nodeX[snapIdx];
    out.goalY = nav.nodeY[snapIdx];
    out.goalZ = nav.nodeZ[snapIdx];
    return true;
  }
  out.goalX = gx;
  out.goalY = gy;
  out.goalZ = gz;
  return false;
}

// ---------------------------------------------------------------------------
// Mode Detection & Zero-GC Live MatchWorld State Extraction
// ---------------------------------------------------------------------------

export function getWave6ModeKind(mode: string): Wave6ModeKind | null {
  if (mode === 'koth' || mode === 'tdm' || mode === 'siege' || mode === 'pong') {
    return mode;
  }
  return null;
}

export function readWave6ModeState(world: MatchWorld): ModeRuntimeState | null {
  const view = world as unknown as Wave6WorldView;
  const kind = getWave6ModeKind(String(view.mode ?? ''));
  if (!kind) return null;

  const explicit =
    view.modeState ??
    (typeof view.getModeRuntimeState === 'function' ? view.getModeRuntimeState() : null) ??
    view.modeRuntimeState ??
    null;

  if (explicit && explicit.kind === kind) {
    return explicit;
  }

  // Zero-GC direct read of live MatchWorld fields (avoids buildSnapshot() object churn every 64Hz tick!)
  switch (kind) {
    case 'koth':
      LIVE_KOTH_STATE.hillOrigin = view.hillOrigin;
      LIVE_KOTH_STATE.hillRadius = view.hillRadius;
      LIVE_KOTH_STATE.hillOwnerTeam = view.hillOwnerTeam ?? 0;
      LIVE_KOTH_STATE.hillCapturingTeam = view.hillCapturingTeam ?? 0;
      LIVE_KOTH_STATE.hillCaptureProgress = view.hillCaptureProgress ?? 0;
      LIVE_KOTH_STATE.hillContested = view.hillContested === true;
      return LIVE_KOTH_STATE;
    case 'tdm':
      return LIVE_TDM_STATE;
    case 'siege':
      LIVE_SIEGE_STATE.attackerTeam = view.siegeAttackerTeam ?? 1;
      LIVE_SIEGE_STATE.defenderTeam = view.siegeDefenderTeam ?? 2;
      LIVE_SIEGE_STATE.siegeTimeRemainingMs = view.siegeTimeRemainingMs;
      LIVE_SIEGE_STATE.siegeObjectiveOrigin = view.siegeObjectiveOrigin;
      LIVE_SIEGE_STATE.siegeObjectiveRadius = view.siegeObjectiveRadius;
      LIVE_SIEGE_STATE.siegeBreachProgress = view.siegeBreachProgress ?? 0;
      return LIVE_SIEGE_STATE;
    case 'pong':
      LIVE_PONG_STATE.pongOrigin = view.pongOrigin;
      LIVE_PONG_STATE.pongVelocity = view.pongVelocity;
      LIVE_PONG_STATE.pongRadius = view.pongRadius;
      LIVE_PONG_STATE.pongLastTouchTeam = view.pongLastTouchTeam ?? 0;
      LIVE_PONG_STATE.pongGoalTeam1 = view.pongGoalTeam1;
      LIVE_PONG_STATE.pongGoalTeam2 = view.pongGoalTeam2;
      LIVE_PONG_STATE.pongGoalRadius = view.pongGoalRadius;
      return LIVE_PONG_STATE;
  }
}

/**
 * Precomputes per-team deterministic ordinals (`0..teamCount-1`) and the Pong goalie/sweeper
 * assignment (closest alive bot to own goal when a team has >= 2 alive bots) in O(N) with ZERO heap allocs.
 */
export function prepareWave6TeamFrame(
  players: readonly SimPlayer[],
  activeTeamCount: 2 | 4,
  modeKind: Wave6ModeKind,
  modeState: ModeRuntimeState | null,
  teamBaseCenters: readonly (Vec3 | null)[],
  teamAnchors: Readonly<Record<TeamId, Vec3>>,
): void {
  const maxTeam = activeTeamCount === 4 ? 4 : 2;
  TEAM_COUNT_BY_TEAM.fill(0);
  TEAM_SWEEPER_SLOT.fill(-1);
  for (let t = 1; t <= maxTeam; t++) {
    TEAM_BOT_SLOTS[t].length = 0;
  }

  for (let i = 0; i < players.length; i++) {
    const p = players[i];
    if (!p.isBot || !p.alive || p.isSpectator) continue;
    if (p.team >= 1 && p.team <= maxTeam) {
      TEAM_BOT_SLOTS[p.team].push(p);
    }
  }

  for (let t = 1; t <= maxTeam; t++) {
    const bots = TEAM_BOT_SLOTS[t];
    const count = bots.length;
    TEAM_COUNT_BY_TEAM[t] = count;
    if (count === 0) continue;

    // Insertion-sort by slot for deterministic, flap-free role assignment
    for (let i = 1; i < count; i++) {
      const cur = bots[i];
      let j = i - 1;
      while (j >= 0 && bots[j].slot > cur.slot) {
        bots[j + 1] = bots[j];
        j--;
      }
      bots[j + 1] = cur;
    }

    for (let i = 0; i < count; i++) {
      const slot = bots[i].slot;
      if (slot >= 0 && slot < TEAM_ORD_BY_SLOT.length) {
        TEAM_ORD_BY_SLOT[slot] = i;
      }
    }

    // For Pong, assign the single alive bot closest to own goal as `pong_sweeper` (when >= 2 bots on team)
    if (modeKind === 'pong' && count >= 2) {
      const ownGoal = resolvePongTeamGoal(
        t as TeamId,
        modeState,
        teamBaseCenters,
        teamAnchors,
      );
      let bestSlot = bots[count - 1].slot;
      let bestDistSq = Infinity;
      for (let i = 0; i < count; i++) {
        const b = bots[i];
        const dx = b.pmove.origin[0] - ownGoal[0];
        const dy = b.pmove.origin[1] - ownGoal[1];
        const dSq = dx * dx + dy * dy;
        if (dSq < bestDistSq) {
          bestDistSq = dSq;
          bestSlot = b.slot;
        }
      }
      TEAM_SWEEPER_SLOT[t] = bestSlot;
    }
  }
}

export function getPreparedTeamOrd(slot: number): number {
  return slot >= 0 && slot < TEAM_ORD_BY_SLOT.length ? TEAM_ORD_BY_SLOT[slot] : 0;
}

export function getPreparedTeamBotCount(team: TeamId): number {
  return team >= 1 && team <= 4 ? TEAM_COUNT_BY_TEAM[team] : 1;
}

export function isPreparedPongSweeper(team: TeamId, slot: number): boolean {
  return team >= 1 && team <= 4 && TEAM_SWEEPER_SLOT[team] === slot;
}

// ---------------------------------------------------------------------------
// Internal Helpers
// ---------------------------------------------------------------------------

function resolvePongTeamGoal(
  team: TeamId,
  modeState: ModeRuntimeState | null,
  teamBaseCenters: readonly (Vec3 | null)[],
  teamAnchors: Readonly<Record<TeamId, Vec3>>,
): Vec3 {
  if (team === 1 && modeState?.pongGoalTeam1) return modeState.pongGoalTeam1;
  if (team === 2 && modeState?.pongGoalTeam2) return modeState.pongGoalTeam2;
  return teamBaseCenters[team] ?? teamAnchors[team];
}

function resolvePongEnemyGoal(
  team: TeamId,
  modeState: ModeRuntimeState | null,
  teamBaseCenters: readonly (Vec3 | null)[],
  teamAnchors: Readonly<Record<TeamId, Vec3>>,
): Vec3 {
  const enemyTeam: TeamId = team === 1 ? 2 : 1;
  return resolvePongTeamGoal(enemyTeam, modeState, teamBaseCenters, teamAnchors);
}

function findTdmUpgradePickup(
  bot: SimPlayer,
  pickups: readonly SimPickup[],
  myComp: number,
  nav: Wave6NavQuery,
  out: Wave6GoalOutput,
): boolean {
  const n = pickups.length;
  if (n === 0) return false;

  const bx = bot.pmove.origin[0];
  const by = bot.pmove.origin[1];
  const bz = bot.pmove.origin[2];
  const curMarkerRank = MARKER_RANK[bot.marker];
  const curBarrelRank = BARREL_RANK[bot.barrel];

  let bestScore = -Infinity;
  let found = false;

  for (let i = 0; i < n; i++) {
    const pk = pickups[i];
    if (!pk.available) continue;

    let value = 0;
    if (pk.kind === 'marker') {
      const rank = MARKER_RANK[normalizeMarkerId(pk.subtype, 'pgp')];
      if (rank <= curMarkerRank) continue;
      value = 460 + (rank - curMarkerRank) * 140;
    } else if (pk.kind === 'barrel') {
      const rank = BARREL_RANK[normalizeBarrelId(pk.subtype, 'none')];
      if (rank <= curBarrelRank) continue;
      value = 280 + (rank - curBarrelRank) * 80;
    } else if (pk.kind === 'hopper') {
      const cap = normalizeHopperCapacity(pk.subtype);
      if (cap <= bot.hopperMax) continue;
      value = 260;
    } else {
      continue;
    }

    const dx = pk.origin[0] - bx;
    const dy = pk.origin[1] - by;
    const dz = pk.origin[2] - bz;
    if (dz > 128 || dz < -160) continue;
    const dist = Math.hypot(dx, dy);
    if (dist < 48 || dist > 780) continue;

    const pNode = nav.nearestNode(pk.origin);
    if (pNode < 0) continue;
    if (myComp >= 0 && nav.componentId[pNode] !== myComp) continue;

    const score = value - dist * 0.52;
    if (score > bestScore) {
      bestScore = score;
      out.goalX = pk.origin[0];
      out.goalY = pk.origin[1];
      out.goalZ = pk.origin[2];
      found = true;
    }
  }
  return found && bestScore > 80;
}

// ---------------------------------------------------------------------------
// 1. KOTH (King of the Hill): Hill Rushers, Perimeter Anchors & Flankers
// ---------------------------------------------------------------------------

function chooseKothGoalInto(ctx: Wave6GoalContext, out: Wave6GoalOutput): void {
  const { bot, nav, modeState, players, teamBaseCenters, arenaCenterX, arenaCenterY, now, teamOrd, teamBotCount } = ctx;
  const team = bot.team;
  const bx = bot.pmove.origin[0];
  const by = bot.pmove.origin[1];

  const hillX = modeState?.hillOrigin ? modeState.hillOrigin[0] : arenaCenterX;
  const hillY = modeState?.hillOrigin ? modeState.hillOrigin[1] : arenaCenterY;
  const hillZ = modeState?.hillOrigin ? modeState.hillOrigin[2] : 32;
  const hillRadius = Math.max(80, modeState?.hillRadius ?? 160);
  const hillOwner = modeState?.hillOwnerTeam ?? 0;
  const contested = modeState?.hillContested === true;
  const ownedByUs = hillOwner === team && !contested;
  const ownedByEnemy = hillOwner !== 0 && hillOwner !== team;

  // Priority target: any alive enemy contesting or standing inside the hill ring!
  const contestRadSq = (hillRadius + 96) * (hillRadius + 96);
  let hillEnemy: SimPlayer | null = null;
  let bestEnemyDistSq = Infinity;
  for (let i = 0; i < players.length; i++) {
    const p = players[i];
    if (!p.alive || p.isSpectator || p.team === team) continue;
    const dHillSq = (p.pmove.origin[0] - hillX) ** 2 + (p.pmove.origin[1] - hillY) ** 2;
    if (dHillSq <= contestRadSq) {
      const dMeSq = (p.pmove.origin[0] - bx) ** 2 + (p.pmove.origin[1] - by) ** 2;
      if (dMeSq < bestEnemyDistSq) {
        bestEnemyDistSq = dMeSq;
        hillEnemy = p;
      }
    }
  }
  if (hillEnemy) {
    out.priorityEnemyId = hillEnemy.id;
  }

  // Vector from our base toward the hill (so perimeter anchors face enemy approach side!)
  const ownBase = teamBaseCenters[team] ?? nav.teamAnchors[team];
  const awayX = hillX - ownBase[0];
  const awayY = hillY - ownBase[1];
  const awayLen = Math.hypot(awayX, awayY) || 1;
  const enemyDirX = awayX / awayLen;
  const enemyDirY = awayY / awayLen;
  const perpX = -enemyDirY;
  const perpY = enemyDirX;

  const myNode = nav.nearestNode(bot.pmove.origin);
  const myComp = myNode >= 0 ? nav.componentId[myNode] : nav.mainComponent;

  // Role assignment dynamically flips based on hill ownership!
  let role: Wave6TacticalRole;
  if (!ownedByUs) {
    // Neutral, enemy-held, or contested -> heavy rush + flanker pinch + optional overwatch anchor
    if (teamBotCount <= 2 || teamOrd === 0 || teamOrd === 1) {
      role = 'hill_rusher';
    } else if (teamOrd === 2 || (teamOrd & 1) === 0) {
      role = 'koth_flanker';
    } else {
      role = 'perimeter_anchor';
    }
  } else {
    // We OWN the hill uncontested -> 1 holder/rusher on hill + Perimeter Anchors (180-340u) + Flankers!
    if (teamOrd === 0) {
      role = 'hill_rusher';
    } else if (teamOrd === 1 || teamOrd === 3) {
      role = 'perimeter_anchor';
    } else {
      role = 'koth_flanker';
    }
  }

  out.modeRole = role;
  out.repathIntervalMs = ownedByUs ? 920 : 620;

  if (role === 'hill_rusher') {
    // Slight lateral spread inside the ring so teammates don't body-block each other,
    // snapping cleanly clear of any curved/angled center bunker sitting inside the hill!
    const spread = ((bot.slot % 3) - 1) * Math.min(44, hillRadius * 0.28);
    snapModeGoalToClearNavInto(
      ctx.world,
      nav,
      hillX + perpX * spread,
      hillY + perpY * spread,
      hillZ,
      myComp,
      out,
    );
    out.preferredLane = 99;
    return;
  }

  if (role === 'perimeter_anchor') {
    // Hold steady covered bunker sightlines 180-340u around hill watching enemy approach lanes!
    // Slower 15s hold cycle keeps anchors calm & lethal instead of pacing restlessly near spawn.
    const cycle = Math.floor(now / 15000) + bot.slot;
    const biasSign = (bot.slot & 1) === 0 ? 0.50 : -0.50;
    const coverIdx = nav.findCoverNodeInRing(
      hillX,
      hillY,
      hillZ,
      180,
      340,
      enemyDirX + perpX * biasSign,
      enemyDirY + perpY * biasSign,
      cycle,
      myComp,
    );
    if (coverIdx >= 0) {
      out.goalX = nav.nodeX[coverIdx];
      out.goalY = nav.nodeY[coverIdx];
      out.goalZ = nav.nodeZ[coverIdx];
      out.preferredLane = ctx.assignedLane;
      return;
    }
    // Fallback ring point facing enemy approach (snapped clear of curved/angled bunkers!)
    snapModeGoalToClearNavInto(
      ctx.world,
      nav,
      hillX + enemyDirX * 220 + perpX * (biasSign * 140),
      hillY + enemyDirY * 220 + perpY * (biasSign * 140),
      hillZ,
      myComp,
      out,
    );
    out.preferredLane = ctx.assignedLane;
    return;
  }

  // `koth_flanker`: pinch enemy hill defenders from an off-angle & lob bank-shot grenades into enemy-held hills!
  const flankSign = (bot.slot & 1) === 0 ? 1 : -1;
  const distToHill = Math.hypot(hillX - bx, hillY - by);
  if (
    ownedByEnemy &&
    bot.grenades > 0 &&
    !bot.grenadeHeld &&
    now >= ctx.nextGrenadeTryMs &&
    distToHill >= 240 &&
    distToHill <= 720
  ) {
    out.grenadeTargetActive = true;
    out.grenadeTargetX = hillX + perpX * flankSign * 24;
    out.grenadeTargetY = hillY + perpY * flankSign * 24;
    out.grenadeTargetZ = hillZ + 12;
  }

  const flankNode = nav.findCoverNodeInRing(
    hillX,
    hillY,
    hillZ,
    200,
    400,
    perpX * flankSign + enemyDirX * 0.35,
    perpY * flankSign + enemyDirY * 0.35,
    Math.floor(now / 7000) + bot.slot,
    myComp,
  );
  if (flankNode >= 0) {
    out.goalX = nav.nodeX[flankNode];
    out.goalY = nav.nodeY[flankNode];
    out.goalZ = nav.nodeZ[flankNode];
  } else {
    snapModeGoalToClearNavInto(
      ctx.world,
      nav,
      hillX + perpX * flankSign * 260,
      hillY + perpY * flankSign * 260,
      hillZ,
      myComp,
      out,
    );
  }
  out.preferredLane = flankSign > 0 ? 1 : -1;
}

// ---------------------------------------------------------------------------
// 2. TDM (Team Deathmatch): Lane Hunters, Pickup Opportunists & Buddy Push
// ---------------------------------------------------------------------------

function chooseTdmGoalInto(ctx: Wave6GoalContext, out: Wave6GoalOutput): void {
  const { world, nav, bot, players, now, teamOrd } = ctx;
  const team = bot.team;
  const bx = bot.pmove.origin[0];
  const by = bot.pmove.origin[1];
  const myNode = nav.nearestNode(bot.pmove.origin);
  const myComp = myNode >= 0 ? nav.componentId[myNode] : nav.mainComponent;

  // Opportunistic upgrade grab (Autococker / Chrome / 200-hopper) for designated opportunists without stalling!
  if (teamOrd % 3 === 1 && !bot.noAir && findTdmUpgradePickup(bot, world.pickups, myComp, nav, out)) {
    out.modeRole = 'pickup_opportunist';
    out.preferredLane = 99;
    out.repathIntervalMs = 820;
    return;
  }

  out.modeRole = 'lane_hunter';
  out.repathIntervalMs = 880;
  const spreadLane: -1 | 0 | 1 = teamOrd % 3 === 0 ? 0 : teamOrd % 3 === 1 ? 1 : -1;
  out.preferredLane = spreadLane;

  // Locate closest alive enemy (2-team AND 4-team!) and nearest alive teammate for Buddy Push spacing
  let closestEnemy: SimPlayer | null = null;
  let minEnemyDistSq = Infinity;
  let closestMate: SimPlayer | null = null;
  let minMateDistSq = Infinity;

  for (let i = 0; i < players.length; i++) {
    const p = players[i];
    if (!p.alive || p.isSpectator || p.id === bot.id) continue;
    const dx = p.pmove.origin[0] - bx;
    const dy = p.pmove.origin[1] - by;
    const dSq = dx * dx + dy * dy;
    if (p.team !== team) {
      if (dSq < minEnemyDistSq) {
        minEnemyDistSq = dSq;
        closestEnemy = p;
      }
    } else if (dSq < minMateDistSq) {
      minMateDistSq = dSq;
      closestMate = p;
    }
  }

  if (closestEnemy) {
    const ex = closestEnemy.pmove.origin[0];
    const ey = closestEnemy.pmove.origin[1];
    const ez = closestEnemy.pmove.origin[2];

    // Buddy push spacing: if too tightly clumped with a teammate while closing in, fan out laterally for crossfire!
    if (closestMate && minMateDistSq < 120 * 120 && minEnemyDistSq > 300 * 300) {
      const toEX = ex - bx;
      const toEY = ey - by;
      const toELen = Math.hypot(toEX, toEY) || 1;
      const wingSign = (bot.slot & 1) === 0 ? 1 : -1;
      const wingX = (-toEY / toELen) * 145 * wingSign;
      const wingY = (toEX / toELen) * 145 * wingSign;
      out.goalX = ex + wingX;
      out.goalY = ey + wingY;
      out.goalZ = ez;
      return;
    }

    out.goalX = ex;
    out.goalY = ey;
    out.goalZ = ez;
    return;
  }

  // Fallback when enemies are respawning: aggressively push lane midfield bunkers (zero spawn clustering!)
  const midIdx = nav.pickMidfieldNodeForLane(spreadLane, Math.floor(now / 6500) + bot.slot);
  if (midIdx >= 0) {
    out.goalX = nav.nodeX[midIdx];
    out.goalY = nav.nodeY[midIdx];
    out.goalZ = nav.nodeZ[midIdx];
  } else {
    out.goalX = ctx.arenaCenterX;
    out.goalY = ctx.arenaCenterY;
    out.goalZ = 32;
  }
}

// ---------------------------------------------------------------------------
// 3. SIEGE (Classic DP2 Fortress Siege): Attackers (Smoke + Breach) vs Defenders
// ---------------------------------------------------------------------------

function chooseSiegeGoalInto(ctx: Wave6GoalContext, out: Wave6GoalOutput): void {
  const { bot, nav, modeState, players, teamBaseCenters, now, teamOrd, teamBotCount } = ctx;
  const team = bot.team;
  const attackerTeam: TeamId = modeState?.attackerTeam ?? 1;
  const defenderTeam: TeamId = modeState?.defenderTeam ?? (attackerTeam === 1 ? 2 : 1);
  const objOrigin =
    modeState?.siegeObjectiveOrigin ??
    teamBaseCenters[defenderTeam] ??
    nav.teamAnchors[defenderTeam];
  const objX = objOrigin[0];
  const objY = objOrigin[1];
  const objZ = objOrigin[2];
  const objRadius = Math.max(96, modeState?.siegeObjectiveRadius ?? 160);
  const breachProgress = modeState?.siegeBreachProgress ?? 0;

  const bx = bot.pmove.origin[0];
  const by = bot.pmove.origin[1];
  const myNode = nav.nearestNode(bot.pmove.origin);
  const myComp = myNode >= 0 ? nav.componentId[myNode] : nav.mainComponent;

  const atkBase = teamBaseCenters[attackerTeam] ?? nav.teamAnchors[attackerTeam];
  const approachX = atkBase[0] - objX;
  const approachY = atkBase[1] - objY;
  const approachLen = Math.hypot(approachX, approachY) || 1;
  const towardAtkX = approachX / approachLen;
  const towardAtkY = approachY / approachLen;
  const perpX = -towardAtkY;
  const perpY = towardAtkX;

  if (team === attackerTeam) {
    // Count alive defenders so attackers stack the breach ring aggressively once defenders drop!
    let aliveDefenders = 0;
    let defenderNearObj: SimPlayer | null = null;
    let bestDefObjDistSq = 560 * 560;
    for (let i = 0; i < players.length; i++) {
      const p = players[i];
      if (!p.alive || p.isSpectator || p.team !== defenderTeam) continue;
      aliveDefenders++;
      const dSq = (p.pmove.origin[0] - objX) ** 2 + (p.pmove.origin[1] - objY) ** 2;
      if (dSq < bestDefObjDistSq) {
        bestDefObjDistSq = dSq;
        defenderNearObj = p;
      }
    }

    const distToObj = Math.hypot(objX - bx, objY - by);
    const shouldStackBreach =
      teamBotCount <= 2 ||
      teamOrd === 0 ||
      teamOrd === 1 ||
      breachProgress > 0.1 ||
      aliveDefenders <= 2 ||
      distToObj < 420;

    out.modeRole = shouldStackBreach ? 'siege_breacher' : 'siege_attacker';
    out.repathIntervalMs = 680;

    // Tactical smoke throw on choke approach when defenders are holding fortress sightlines!
    if (
      bot.smokeGrenades > 0 &&
      !bot.smokeHeld &&
      now >= ctx.nextSmokeTryMs &&
      distToObj >= 260 &&
      distToObj <= 820 &&
      defenderNearObj !== null
    ) {
      out.smokeTargetActive = true;
      out.smokeTargetX = (bx + defenderNearObj.pmove.origin[0]) * 0.52;
      out.smokeTargetY = (by + defenderNearObj.pmove.origin[1]) * 0.52;
      out.smokeTargetZ = (bot.pmove.origin[2] + defenderNearObj.pmove.origin[2]) * 0.5;
    }

    if (shouldStackBreach) {
      const spread = ((bot.slot % 3) - 1) * Math.min(48, objRadius * 0.3);
      snapModeGoalToClearNavInto(
        ctx.world,
        nav,
        objX + perpX * spread,
        objY + perpY * spread,
        objZ,
        myComp,
        out,
      );
      out.preferredLane = distToObj < 520 ? 99 : teamOrd === 0 ? 0 : (bot.slot & 1) === 0 ? 1 : -1;
    } else {
      // Secondary attacker pinches fortress from opposite wing before collapsing onto breach!
      const flankSign = (bot.slot & 1) === 0 ? 1 : -1;
      const flankIdx = nav.findCoverNodeInRing(
        objX,
        objY,
        objZ,
        220,
        420,
        perpX * flankSign + towardAtkX * 0.4,
        perpY * flankSign + towardAtkY * 0.4,
        Math.floor(now / 7000) + bot.slot,
        myComp,
      );
      if (flankIdx >= 0) {
        out.goalX = nav.nodeX[flankIdx];
        out.goalY = nav.nodeY[flankIdx];
        out.goalZ = nav.nodeZ[flankIdx];
      } else {
        snapModeGoalToClearNavInto(
          ctx.world,
          nav,
          objX + perpX * flankSign * 240,
          objY + perpY * flankSign * 240,
          objZ,
          myComp,
          out,
        );
      }
      out.preferredLane = flankSign > 0 ? 1 : -1;
    }
    return;
  }

  // DEFENDER ROLE (`siege_defender`): guard fortress sightlines (140-380u) & contest breach immediately!
  out.modeRole = 'siege_defender';
  out.repathIntervalMs = breachProgress > 0 ? 520 : 860;

  // Priority target: any alive attacker inside breach ring OR closest attacker approaching fortress (< 780u)!
  const breachAlertRadSq = (objRadius + 130) * (objRadius + 130);
  const approachAlertRadSq = 780 * 780;
  let breacher: SimPlayer | null = null;
  let bestBreachDistSq = Infinity;
  let approachingAttacker: SimPlayer | null = null;
  let bestApproachDistSq = approachAlertRadSq;
  for (let i = 0; i < players.length; i++) {
    const p = players[i];
    if (!p.alive || p.isSpectator || p.team === team) continue;
    const dObjSq = (p.pmove.origin[0] - objX) ** 2 + (p.pmove.origin[1] - objY) ** 2;
    if (dObjSq <= breachAlertRadSq && dObjSq < bestBreachDistSq) {
      bestBreachDistSq = dObjSq;
      breacher = p;
    } else if (dObjSq < bestApproachDistSq) {
      bestApproachDistSq = dObjSq;
      approachingAttacker = p;
    }
  }

  if (breacher) {
    out.priorityEnemyId = breacher.id;
  } else if (approachingAttacker) {
    out.priorityEnemyId = approachingAttacker.id;
  }

  // If fortress is actively being breached (`breachProgress > 0` or attacker in ring), collapse to contest!
  if (breachProgress > 0 || breacher !== null) {
    out.goalX = breacher ? breacher.pmove.origin[0] : objX;
    out.goalY = breacher ? breacher.pmove.origin[1] : objY;
    out.goalZ = breacher ? breacher.pmove.origin[2] : objZ;
    out.preferredLane = 99;
    return;
  }

  // Unbreached: hold steady forward cover sightlines 140-380u around siegeObjectiveOrigin
  // oriented toward the active attacker lane (or attacker base approach) — never pacing in spawn!
  let watchX = towardAtkX;
  let watchY = towardAtkY;
  if (approachingAttacker) {
    const aDx = approachingAttacker.pmove.origin[0] - objX;
    const aDy = approachingAttacker.pmove.origin[1] - objY;
    const aLen = Math.hypot(aDx, aDy) || 1;
    watchX = aDx / aLen;
    watchY = aDy / aLen;
  }
  const watchPerpX = -watchY;
  const watchPerpY = watchX;
  const angleOffset = ((teamOrd % 3) - 1) * 0.65;
  const defIdx = nav.findCoverNodeInRing(
    objX,
    objY,
    objZ,
    140,
    380,
    watchX + watchPerpX * angleOffset,
    watchY + watchPerpY * angleOffset,
    Math.floor(now / 16000) + bot.slot,
    myComp,
  );
  if (defIdx >= 0) {
    out.goalX = nav.nodeX[defIdx];
    out.goalY = nav.nodeY[defIdx];
    out.goalZ = nav.nodeZ[defIdx];
  } else {
    snapModeGoalToClearNavInto(
      ctx.world,
      nav,
      objX + watchX * 220 + watchPerpX * (angleOffset * 160),
      objY + watchY * 220 + watchPerpY * (angleOffset * 160),
      objZ,
      myComp,
      out,
    );
  }
  out.preferredLane = 99;
}

// ---------------------------------------------------------------------------
// 4. PONG (Classic DP2 Paintball Pong!): Orb-Driving Strikers & Goalie Sweeper
// ---------------------------------------------------------------------------

function choosePongGoalInto(ctx: Wave6GoalContext, out: Wave6GoalOutput): void {
  const { bot, nav, modeState, teamBaseCenters, arenaCenterX, arenaCenterY, isDesignatedSweeper, teamOrd } = ctx;
  const team = bot.team;

  const orbX = modeState?.pongOrigin ? modeState.pongOrigin[0] : arenaCenterX;
  const orbY = modeState?.pongOrigin ? modeState.pongOrigin[1] : arenaCenterY;
  const orbZ = modeState?.pongOrigin ? modeState.pongOrigin[2] : 40;
  const orbVx = modeState?.pongVelocity ? modeState.pongVelocity[0] : 0;
  const orbVy = modeState?.pongVelocity ? modeState.pongVelocity[1] : 0;

  // Short lead prediction on moving orb so bots position smoothly behind live passes
  const predX = orbX + orbVx * 0.22;
  const predY = orbY + orbVy * 0.22;

  const ownGoal = resolvePongTeamGoal(team, modeState, teamBaseCenters, nav.teamAnchors);
  const enemyGoal = resolvePongEnemyGoal(team, modeState, teamBaseCenters, nav.teamAnchors);
  const myNode = nav.nearestNode(bot.pmove.origin);
  const myComp = myNode >= 0 ? nav.componentId[myNode] : nav.mainComponent;

  out.preferredLane = 99;
  out.repathIntervalMs = nav.nodeX.length > 700 ? 520 : 380;

  if (isDesignatedSweeper) {
    // SWEEPER / GOALIE: patrol between pongOrigin and ownGoal to intercept & blast incoming pushes!
    out.modeRole = 'pong_sweeper';
    const gToOrbX = predX - ownGoal[0];
    const gToOrbY = predY - ownGoal[1];
    const gToOrbLen = Math.hypot(gToOrbX, gToOrbY) || 1;
    const dirX = gToOrbX / gToOrbLen;
    const dirY = gToOrbY / gToOrbLen;

    // Stay goal-side of the orb (at least 110u behind orb toward ownGoal, clamped 150-380u out of net)
    const desiredFromGoal = Math.min(380, Math.max(120, gToOrbLen - 135));
    snapModeGoalToClearNavInto(
      ctx.world,
      nav,
      ownGoal[0] + dirX * desiredFromGoal,
      ownGoal[1] + dirY * desiredFromGoal,
      ownGoal[2],
      myComp,
      out,
    );
    return;
  }

  // STRIKER: navigate to ideal behind-the-orb striking spot (`pongOrigin - dir(orb -> enemyGoal) * 140`)!
  out.modeRole = 'pong_striker';
  const toGoalX = enemyGoal[0] - predX;
  const toGoalY = enemyGoal[1] - predY;
  const toGoalLen = Math.hypot(toGoalX, toGoalY) || 1;
  const driveX = toGoalX / toGoalLen;
  const driveY = toGoalY / toGoalLen;
  const perpX = -driveY;
  const perpY = driveX;

  // Own-goal body-bump prevention: if striker is currently on the ENEMY-GOAL side of the orb,
  // curve wide laterally around the orb instead of running straight through it toward our own net!
  const relBotX = bot.pmove.origin[0] - predX;
  const relBotY = bot.pmove.origin[1] - predY;
  const aheadOfOrb = relBotX * driveX + relBotY * driveY;
  const lateralFromOrb = relBotX * perpX + relBotY * perpY;
  if (aheadOfOrb > -20 && Math.abs(lateralFromOrb) < 120) {
    const wrapSign =
      Math.abs(lateralFromOrb) > 12 ? (lateralFromOrb >= 0 ? 1 : -1) : (bot.slot & 1) === 0 ? 1 : -1;
    const wx1 = predX - driveX * 65 + perpX * (wrapSign * 145);
    const wy1 = predY - driveY * 65 + perpY * (wrapSign * 145);
    if (snapModeGoalToClearNavInto(ctx.world, nav, wx1, wy1, orbZ, myComp, out)) {
      // Preferred wrap flank hit a side bunker/wall -> pivot cleanly to the open opposite side!
      const wx2 = predX - driveX * 65 - perpX * (wrapSign * 145);
      const wy2 = predY - driveY * 65 - perpY * (wrapSign * 145);
      if (snapModeGoalToClearNavInto(ctx.world, nav, wx2, wy2, orbZ, myComp, out)) {
        // Both sides tight -> keep primary snapped nav point
        snapModeGoalToClearNavInto(ctx.world, nav, wx1, wy1, orbZ, myComp, out);
      }
    }
    return;
  }

  // Spread multiple strikers slightly across the behind-orb fan so they don't collide,
  // snapping clear of any curved/angled center bunker!
  const fanSlot = (teamOrd % 3) - 1;
  const lateralOffset = fanSlot * 54;
  snapModeGoalToClearNavInto(
    ctx.world,
    nav,
    predX - driveX * 140 + perpX * lateralOffset,
    predY - driveY * 140 + perpY * lateralOffset,
    orbZ,
    myComp,
    out,
  );
}

/**
 * Evaluates whether a bot in `pong` mode should aim & fire live paintballs directly at the Pong Orb.
 *
 * Strictly prevents own-goals by verifying BOTH:
 * - Shot vector aligns strongly toward `enemyGoal` (`> 0.40` striker / `> 0.25` emergency sweeper), AND
 * - Shot vector has ZERO own-goal push component (`alignToOwn <= 0.10` striker / `<= -0.15` sweeper)!
 */
export function evaluatePongOrbShotInto(
  world: MatchWorld,
  nav: Wave6NavQuery,
  modeState: ModeRuntimeState | null,
  bot: SimPlayer,
  isSweeper: boolean,
  hasCloseEnemyThreat: boolean,
  teamBaseCenters: readonly (Vec3 | null)[],
  eyeZ: number,
  out: PongShotPlanOutput,
): void {
  out.shootOrb = false;
  out.pushAlignment = -1;
  out.distToOrb = Infinity;

  if (bot.noAir || !modeState?.pongOrigin) return;
  // Switch smoothly to enemy shooter if threatened up close!
  if (hasCloseEnemyThreat) return;

  const orbX = modeState.pongOrigin[0];
  const orbY = modeState.pongOrigin[1];
  const orbZ = modeState.pongOrigin[2];
  const orbVx = modeState.pongVelocity ? modeState.pongVelocity[0] : 0;
  const orbVy = modeState.pongVelocity ? modeState.pongVelocity[1] : 0;
  const orbVz = modeState.pongVelocity ? modeState.pongVelocity[2] : 0;

  const bx = bot.pmove.origin[0];
  const by = bot.pmove.origin[1];

  const rawDx = orbX - bx;
  const rawDy = orbY - by;
  const rawDist2d = Math.hypot(rawDx, rawDy);
  out.distToOrb = rawDist2d;
  if (rawDist2d < 42 || rawDist2d > 1300) return;

  const enemyGoal = resolvePongEnemyGoal(bot.team, modeState, teamBaseCenters, nav.teamAnchors);
  const ownGoal = resolvePongTeamGoal(bot.team, modeState, teamBaseCenters, nav.teamAnchors);

  // Compute ballistic lead for the moving Pong Orb + gravity drop compensation!
  const ruleset = world.getRuleset();
  const prof = MARKER_PROFILES[bot.marker];
  const barrel = BARREL_PROFILES[bot.barrel];
  const ballSpeed = prof.baseSpeed * barrel.speedMult * ruleset.ballSpeedMult;
  const ballGravity = ruleset.ballGravity * barrel.gravityMult;
  const ft = Math.min(0.55, rawDist2d / Math.max(900, ballSpeed));

  const leadX = orbX + orbVx * ft * 0.85;
  const leadY = orbY + orbVy * ft * 0.85;
  const leadZ = orbZ + orbVz * ft * 0.45 + 0.5 * ballGravity * ft * ft;

  const shotDx = leadX - bx;
  const shotDy = leadY - by;
  const shotLen = Math.hypot(shotDx, shotDy) || 1;
  const shotDirX = shotDx / shotLen;
  const shotDirY = shotDy / shotLen;

  const oToEnemyX = enemyGoal[0] - orbX;
  const oToEnemyY = enemyGoal[1] - orbY;
  const oToEnemyLen = Math.hypot(oToEnemyX, oToEnemyY) || 1;
  const alignment = (shotDirX * oToEnemyX + shotDirY * oToEnemyY) / oToEnemyLen;
  out.pushAlignment = alignment;

  // Hard own-goal guard: compute alignment toward OUR OWN goal and reject any shot angling toward it!
  const oToOwnX = ownGoal[0] - orbX;
  const oToOwnY = ownGoal[1] - orbY;
  const oToOwnLen = Math.hypot(oToOwnX, oToOwnY) || 1;
  const alignToOwn = (shotDirX * oToOwnX + shotDirY * oToOwnY) / oToOwnLen;

  const distOrbToOwnGoal = Math.hypot(orbX - ownGoal[0], orbY - ownGoal[1]);
  const emergencyClear = isSweeper && distOrbToOwnGoal < 460;
  const minAlign = emergencyClear
    ? PONG_SWEEPER_EMERGENCY_ALIGNMENT
    : PONG_STRIKER_MIN_ALIGNMENT;
  const maxOwnAlign = emergencyClear
    ? PONG_SWEEPER_MAX_OWN_GOAL_ALIGN
    : PONG_STRIKER_MAX_OWN_GOAL_ALIGN;

  if (alignment <= minAlign || alignToOwn > maxOwnAlign) return;

  out.shootOrb = true;
  out.aimX = leadX;
  out.aimY = leadY;
  out.aimZ = Math.max(eyeZ - 320, leadZ);
}

// ---------------------------------------------------------------------------
// Unified Wave 6 Goal Dispatcher (Zero-GC!)
// ---------------------------------------------------------------------------

export function chooseWave6ModeGoalInto(
  ctx: Wave6GoalContext,
  out: Wave6GoalOutput,
): void {
  out.handled = true;
  out.modeRole = null;
  out.preferredLane = 99;
  out.repathIntervalMs = 850;
  out.priorityEnemyId = null;
  out.grenadeTargetActive = false;
  out.smokeTargetActive = false;

  switch (ctx.modeKind) {
    case 'koth':
      chooseKothGoalInto(ctx, out);
      break;
    case 'tdm':
      chooseTdmGoalInto(ctx, out);
      break;
    case 'siege':
      chooseSiegeGoalInto(ctx, out);
      break;
    case 'pong':
      choosePongGoalInto(ctx, out);
      break;
  }
}
