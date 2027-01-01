import { TeamId, Vec3 } from '@dp3/bsp';
import {
  BARREL_RANK,
  BOT_SKILL_PRESETS,
  type BotSkillPreset,
  DEFAULT_BOT_SKILL,
  GameMode,
  MARKER_PROFILES,
  MARKER_RANK,
  MatchWorld,
  PHYSICS_PRESETS,
  SimPickup,
  SimPlayer,
  getEffectiveBotSkill,
  getTeamScore,
  isBotSkillPreset,
  normalizeBarrelId,
  normalizeHopperCapacity,
  normalizeMarkerId,
} from '@dp3/sim';

export { BOT_SKILL_PRESETS, DEFAULT_BOT_SKILL, type BotSkillPreset };

/**
 * Competitive 4-role tactical model for both 2-team and 4-team DP2 CTF:
 * - `runner`: Primary flag assault / live flag carrier.
 * - `escort`: Actively shadows & screens the live friendly flag carrier (or wings the runner on breakout).
 * - `anchor`: Holds forward home-base defense bunker, collapses on base intruders, & returns dropped friendly flags.
 * - `flanker`: Works opposite lanes, contests power markers, & pressures enemy carriers.
 */
export type BotRole = 'runner' | 'escort' | 'anchor' | 'flanker';

export const DEFAULT_BOT_SKILL_PRESET: BotSkillPreset = DEFAULT_BOT_SKILL;

export interface BotSkillProfile {
  preset: BotSkillPreset;
  /** Continuous effective skill level in `[0.0 (easy) .. 0.5 (normal) .. 1.0 (pro)]`. */
  skillLevel: number;
  /** Additive target-acquisition reaction offset in ms (`+115` easy, `0` normal, `-25` pro). */
  reactionOffsetMs: number;
  /** Multiplier on aim yaw/pitch spread (`1.62` easy, `1.0` normal, `0.72` pro). */
  spreadMult: number;
  /** Multiplier on aim tracking smoothing blend (`0.62` easy, `1.0` normal, `1.28` pro). */
  aimBlendMult: number;
  /** Multiplier on max turn rate (`0.78` easy, `1.0` normal, `1.18` pro). */
  turnSpeedMult: number;
  /** Multiplier on burst re-aim breath duration (`1.55` easy, `1.0` normal, `0.76` pro). */
  burstPauseMult: number;
  /** Burst rope length offset (`-1` easy, `0` normal, `+1` pro). */
  burstBallDelta: number;
  /** Multiplier on strafe-flip interval (`1.35` easy, `1.0` normal, `0.84` pro). */
  strafeFlipMult: number;
  /** Count of live non-spectator humans sampled in adaptive mode. */
  adaptiveHumanSamples: number;
  /** Smoothed human performance ratio in adaptive mode (`1.0` baseline). */
  adaptiveHumanKd: number;
}

export type RolloutTargetKind = 'none' | 'power_marker' | 'bunker' | 'flag_lane';

export type SnapPeekPhase = 'open' | 'peek_out' | 'tuck';

export interface BotTacticalSnapshot {
  readonly botId: string;
  readonly team: TeamId;
  readonly role: BotRole;
  readonly lane: -1 | 0 | 1;
  readonly rolloutActive: boolean;
  readonly rolloutKind: RolloutTargetKind;
  readonly snapPhase: SnapPeekPhase;
  readonly snapShotsRemaining: number;
  readonly suppressing: boolean;
  readonly suppressBallsRemaining: number;
  readonly escortingCarrierId: string | null;
  readonly endgameUrgent?: boolean;
  readonly yieldingFlagToHumanId?: string | null;
  readonly skillPreset?: BotSkillPreset;
  readonly effectiveSkillLevel?: number;
}

export interface StrafeRolloutOutput {
  forward: number;
  right: number;
  wantJump: boolean;
  nextAirStrafeSign: number;
}

export interface BunkerSnapInput {
  now: number;
  tick: number;
  slot: number;
  mode: GameMode;
  isClutch: boolean;
  markerId: SimPlayer['marker'];
  nearCover: number;
  coverPeekX: number;
  coverPeekY: number;
  targetDistSq: number;
  lookYaw: number;
  baseForward: number;
  baseRight: number;
  speed2d: number;
  onGround: boolean;
  carryingFlag: boolean;
  runningFlagRoute?: boolean;
  noAir: boolean;
  muzzleClear: boolean;
  shotsFiredSinceLastTick: number;
}

export interface BunkerSnapState {
  phase: SnapPeekPhase;
  phaseEndMs: number;
  shotsRemaining: number;
  strafeSign: number;
  peeksCompleted: number;
  slideUntilMs: number;
  slideCooldownMs: number;
}

export interface BunkerSnapOutput {
  forward: number;
  right: number;
  wantCrouch: boolean;
  wantJump: boolean;
  allowFire: boolean;
  triggerSlide: boolean;
}

export interface SuppressionEconomyResult {
  allowed: boolean;
  burstBalls: number;
  co2Ratio: number;
}

export interface EscortGoalOutput {
  goalX: number;
  goalY: number;
  goalZ: number;
  screeningThreat: boolean;
  priorityThreatId: string | null;
}

/**
 * Narrow duck-typed view so bots gracefully respect intermission, pre-round countdowns,
 * and future or live Scrim Warmup / Ready-Up / Pause flags without breaking strict types.
 */
interface ScrimAwareWorldView {
  roundState?: string;
  roundCountdownMs?: number;
  scrimWarmup?: boolean;
  isScrimWarmup?: boolean;
  warmupActive?: boolean;
  scrimState?: string;
  matchPhase?: string;
  paused?: boolean;
  scrim?: {
    phase?: string;
    warmup?: boolean;
    readyCheck?: boolean;
    paused?: boolean;
  } | null;
}

export const OPENING_ROLLOUT_DURATION_MS = 3600;
export const SUPPRESSION_MIN_AMMO = 16;
export const SUPPRESSION_MIN_CO2_RATIO = 0.22;
export const SUPPRESSION_CONSERVE_CO2_RATIO = 0.34;
export const SUPPRESSION_HEALTHY_CO2_RATIO = 0.48;

// Preallocated zero-GC per-team scratch buckets for dynamic role assignment
const TEAM_BOTS: readonly SimPlayer[][] = [[], [], [], [], []];

function wrapDeltaRad(delta: number): number {
  let d = delta;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return d;
}

/**
 * Returns `true` when bots must stand down (hold fire, grenades, movement, & stuck counters):
 * - Intermission / post-match vote
 * - Pre-round countdown (`roundCountdownMs > 0`)
 * - Scrim warmup / ready-up / pause states
 */
export function isScrimOrMatchStandDown(world: MatchWorld): boolean {
  const w = world as unknown as ScrimAwareWorldView;
  if (w.roundState === 'intermission' || w.roundState === 'warmup' || w.roundState === 'paused' || w.roundState === 'ready') {
    return true;
  }
  if ((w.roundCountdownMs ?? 0) > 0) {
    return true;
  }
  if (w.scrimWarmup === true || w.isScrimWarmup === true || w.warmupActive === true || w.paused === true) {
    return true;
  }
  if (w.scrimState === 'warmup' || w.scrimState === 'ready_check' || w.scrimState === 'paused') {
    return true;
  }
  if (w.matchPhase === 'warmup' || w.matchPhase === 'paused') {
    return true;
  }
  const scrim = w.scrim;
  if (scrim && (scrim.warmup === true || scrim.paused === true || scrim.readyCheck === true || scrim.phase === 'warmup' || scrim.phase === 'paused')) {
    return true;
  }
  return false;
}

/**
 * Checks whether a bot has sufficient CO2 & paintball reserves to spend 2–3 arcing balls
 * on lane suppression or bunker-edge pre-firing without starving itself dry.
 */
export function evaluateSuppressionEconomy(
  bot: Pick<SimPlayer, 'noAir' | 'co2SwappingMs' | 'ammo' | 'co2' | 'co2Max' | 'co2Spares'>,
  isInstagib: boolean,
): SuppressionEconomyResult {
  if (isInstagib) {
    return { allowed: true, burstBalls: 2, co2Ratio: 1 };
  }
  if (bot.noAir || bot.co2SwappingMs > 0 || bot.ammo <= SUPPRESSION_MIN_AMMO) {
    return { allowed: false, burstBalls: 0, co2Ratio: 0 };
  }
  const co2Ratio = bot.co2Max > 0 ? bot.co2 / bot.co2Max : 0;
  const spareCount =
    bot.co2Spares.g12 + bot.co2Spares.oz7 + bot.co2Spares.oz12 + bot.co2Spares.oz20;

  if (co2Ratio < SUPPRESSION_MIN_CO2_RATIO) {
    return { allowed: false, burstBalls: 0, co2Ratio };
  }
  if (co2Ratio < SUPPRESSION_CONSERVE_CO2_RATIO && spareCount <= 1) {
    return { allowed: false, burstBalls: 0, co2Ratio };
  }
  const burstBalls =
    co2Ratio >= SUPPRESSION_HEALTHY_CO2_RATIO && bot.ammo >= 36 ? 3 : 2;
  return { allowed: true, burstBalls, co2Ratio };
}

/**
 * Computes disciplined 2–4 ball snap-shot rope budget scaled to the bot's equipped marker & mode.
 */
export function computeSnapBurstQuota(
  markerId: SimPlayer['marker'],
  mode: GameMode,
  slot: number,
  peeksCompleted: number,
): number {
  if (mode === 'instagib') return 2;
  const prof = MARKER_PROFILES[markerId];
  const rof = prof?.fireIntervalMs ?? 110;
  // Pump / slow semi markers (PGP, Stingray) snap 2 tight balls; high-ROF speedball markers rope 3-4!
  if (rof >= 220) return 2;
  const mix = (slot + peeksCompleted) % 3;
  if (mode === 'elim') return mix === 0 ? 2 : 3;
  return mix === 0 ? 4 : mix === 1 ? 3 : 2;
}

/**
 * Zero-GC dynamic per-team role assignment supporting 2-team AND 4-team CTF cleanly.
 *
 * Guarantees per team:
 * - Active friendly flag carrier (bot or human): closest alive non-carrier bot becomes `escort`,
 *   next base-closest bot becomes `anchor`, remaining become `flanker` (carrier bot itself is `runner`).
 * - No friendly carrier yet: balanced `runner` / `escort` / `anchor` / `flanker` squad split
 *   (and in 4-team 2v2v2v2 with 2 bots/team: `runner` + `flanker`, switching to `anchor` when own
 *   flag is stolen/dropped and immediately switching to `escort` when teammate picks up a flag!).
 */
export function assignDynamicTeamRoles(
  players: readonly SimPlayer[],
  activeTeamCount: 2 | 4,
  friendlyCarriers: readonly (SimPlayer | null)[],
  ourFlagStolenBy: readonly (SimPlayer | null)[],
  ourFlagDropped: readonly boolean[],
  teamBaseCenters: readonly (Vec3 | null)[],
  teamAnchors: Readonly<Record<TeamId, Vec3>>,
  setBotAssignment: (botId: string, role: BotRole, lane: -1 | 0 | 1, escortCarrierId: string | null) => void,
): void {
  const maxTeam = activeTeamCount === 4 ? 4 : 2;
  for (let t = 1; t <= maxTeam; t++) {
    TEAM_BOTS[t].length = 0;
  }

  for (let i = 0; i < players.length; i++) {
    const p = players[i];
    if (!p.isBot || !p.alive || p.isSpectator) continue;
    if (p.team >= 1 && p.team <= maxTeam) {
      TEAM_BOTS[p.team].push(p);
    }
  }

  for (let t = 1; t <= maxTeam; t++) {
    const teamId = t as TeamId;
    const bots = TEAM_BOTS[t];
    const count = bots.length;
    if (count === 0) continue;

    const carrier = friendlyCarriers[t];
    const base = teamBaseCenters[t] ?? teamAnchors[teamId];
    const homeThreatened = ourFlagStolenBy[t] !== null || ourFlagDropped[t];

    // Sort deterministically by slot so assignments don't flap randomly between identical distances
    if (count > 1) {
      for (let i = 1; i < count; i++) {
        const cur = bots[i];
        let j = i - 1;
        while (j >= 0 && bots[j].slot > cur.slot) {
          bots[j + 1] = bots[j];
          j--;
        }
        bots[j + 1] = cur;
      }
    }

    if (carrier) {
      // 1. Live friendly flag carrier (human OR bot): assign closest non-carrier bot as dedicated ESCORT!
      let escortIdx = -1;
      let bestEscortDistSq = Infinity;
      const cx = carrier.pmove.origin[0];
      const cy = carrier.pmove.origin[1];
      const cz = carrier.pmove.origin[2];

      for (let i = 0; i < count; i++) {
        const b = bots[i];
        if (b.id === carrier.id) continue;
        const dx = b.pmove.origin[0] - cx;
        const dy = b.pmove.origin[1] - cy;
        const dz = (b.pmove.origin[2] - cz) * 1.4;
        const dSq = dx * dx + dy * dy + dz * dz;
        if (dSq < bestEscortDistSq) {
          bestEscortDistSq = dSq;
          escortIdx = i;
        }
      }

      // 2. Pick closest remaining non-carrier, non-escort bot to home base as ANCHOR
      let anchorIdx = -1;
      let bestAnchorDistSq = Infinity;
      if (base) {
        for (let i = 0; i < count; i++) {
          if (i === escortIdx || bots[i].id === carrier.id) continue;
          const b = bots[i];
          const dx = b.pmove.origin[0] - base[0];
          const dy = b.pmove.origin[1] - base[1];
          const dSq = dx * dx + dy * dy;
          if (dSq < bestAnchorDistSq) {
            bestAnchorDistSq = dSq;
            anchorIdx = i;
          }
        }
      }

      let flankerCount = 0;
      for (let i = 0; i < count; i++) {
        const b = bots[i];
        if (b.id === carrier.id) {
          setBotAssignment(b.id, 'runner', 0, null);
        } else if (i === escortIdx) {
          setBotAssignment(b.id, 'escort', 0, carrier.id);
        } else if (i === anchorIdx) {
          setBotAssignment(b.id, 'anchor', 0, null);
        } else {
          const lane: -1 | 0 | 1 = (flankerCount++ & 1) === 0 ? 1 : -1;
          setBotAssignment(b.id, 'flanker', lane, null);
        }
      }
      continue;
    }

    // No live friendly carrier: crisp competitive squad split across all team sizes (1..4+ bots)
    if (count === 1) {
      setBotAssignment(bots[0].id, 'runner', 0, null);
    } else if (count === 2) {
      // Classic 4-team 2v2v2v2 or 2v2: 1 primary runner + 1 flanker (or anchor when home flag is threatened!)
      setBotAssignment(bots[0].id, 'runner', 0, null);
      setBotAssignment(bots[1].id, homeThreatened ? 'anchor' : 'flanker', homeThreatened ? 0 : (teamId & 1 ? 1 : -1), null);
    } else if (count === 3) {
      setBotAssignment(bots[0].id, 'runner', 0, null);
      setBotAssignment(bots[1].id, 'flanker', 1, null);
      setBotAssignment(bots[2].id, 'anchor', -1, null);
    } else {
      // 4+ bots/team: full competitive 4-role core (runner, escort, flanker, anchor, then alternating flankers)
      const baseRoles: readonly BotRole[] = ['runner', 'escort', 'flanker', 'anchor'];
      const baseLanes: readonly (-1 | 0 | 1)[] = [0, 1, -1, 0];
      for (let i = 0; i < count; i++) {
        const role: BotRole = i < 4 ? baseRoles[i] : 'flanker';
        const lane: -1 | 0 | 1 = i < 4 ? baseLanes[i] : (i & 1) === 0 ? 1 : -1;
        setBotAssignment(bots[i].id, role, lane, null);
      }
    }
  }
}

/**
 * Computes coordinated positioning for an active `escort` bot shadowing their team's live flag carrier.
 * - If an enemy is actively threatening/chasing the carrier within 560u, screens between carrier & threat!
 * - Otherwise runs ~140u ahead & slightly offset laterally along the carrier's route home so the escort
 *   clears corners without body-blocking the carrier's bunny-hop line.
 */
export function computeEscortGoalInto(
  bot: SimPlayer,
  carrier: SimPlayer,
  homeBase: Vec3 | null,
  players: readonly SimPlayer[],
  out: EscortGoalOutput,
): void {
  const cx = carrier.pmove.origin[0];
  const cy = carrier.pmove.origin[1];
  const cz = carrier.pmove.origin[2];

  // Scan for closest alive enemy threatening our flag carrier within 560u
  let threat: SimPlayer | null = null;
  let bestThreatSq = 560 * 560;
  for (let i = 0; i < players.length; i++) {
    const p = players[i];
    if (!p.alive || p.isSpectator || p.team === bot.team) continue;
    const dx = p.pmove.origin[0] - cx;
    const dy = p.pmove.origin[1] - cy;
    const dz = p.pmove.origin[2] - cz;
    const dSq = dx * dx + dy * dy + dz * dz * 0.5;
    if (dSq < bestThreatSq) {
      bestThreatSq = dSq;
      threat = p;
    }
  }

  const distBotToCarrier = Math.hypot(bot.pmove.origin[0] - cx, bot.pmove.origin[1] - cy);

  if (threat) {
    // Interpose ~45% of the way from carrier toward the pursuing threat to screen & engage!
    const tx = threat.pmove.origin[0];
    const ty = threat.pmove.origin[1];
    const tz = threat.pmove.origin[2];
    const dtx = tx - cx;
    const dty = ty - cy;
    const dLen = Math.hypot(dtx, dty) || 1;
    const screenDist = Math.min(180, Math.max(85, dLen * 0.45));
    out.goalX = cx + (dtx / dLen) * screenDist;
    out.goalY = cy + (dty / dLen) * screenDist;
    out.goalZ = (cz + tz) * 0.5;
    out.screeningThreat = true;
    out.priorityThreatId = threat.id;
    return;
  }

  out.screeningThreat = false;
  out.priorityThreatId = null;

  if (distBotToCarrier > 320 || !homeBase) {
    // Sprint straight to close distance onto carrier's flank
    out.goalX = cx;
    out.goalY = cy;
    out.goalZ = cz;
    return;
  }

  // Lead 135u ahead of carrier toward home base + 54u lateral wing offset so we never block their jump line!
  const dx = homeBase[0] - cx;
  const dy = homeBase[1] - cy;
  const len = Math.hypot(dx, dy) || 1;
  const fwdX = dx / len;
  const fwdY = dy / len;
  const sideSign = (bot.slot & 1) === 0 ? 1 : -1;
  const wingX = -fwdY * sideSign;
  const wingY = fwdX * sideSign;
  const lead = Math.min(155, len * 0.45);
  const wing = len > 240 ? 52 : 24;

  out.goalX = cx + fwdX * lead + wingX * wing;
  out.goalY = cy + fwdY * lead + wingY * wing;
  out.goalZ = cz;
}

/**
 * Finds a high-value midfield/lane upgrade pickup (especially power markers like Carbine/Automag/Autococker)
 * for an opening breakout rollout without derailing bots into unreachable rooms or back-base detours.
 */
export function findRolloutPowerPickupInto(
  bot: SimPlayer,
  pickups: readonly SimPickup[],
  preferredLane: -1 | 0 | 1,
  role: BotRole,
  myComp: number,
  arenaCenterX: number,
  arenaCenterY: number,
  nearestNodeFn: (pos: Vec3) => number,
  componentIdArr: Int32Array,
  laneArr: Int8Array,
  outGoal: Vec3,
): boolean {
  const n = pickups.length;
  if (n === 0 || role === 'anchor') return false;

  const bx = bot.pmove.origin[0];
  const by = bot.pmove.origin[1];
  const bz = bot.pmove.origin[2];
  const botCenterDist = Math.hypot(bx - arenaCenterX, by - arenaCenterY);
  const curMarkerRank = MARKER_RANK[bot.marker];
  const curBarrelRank = BARREL_RANK[bot.barrel];
  const maxDist = role === 'runner' ? 560 : 920;

  let bestScore = -Infinity;
  let found = false;

  for (let i = 0; i < n; i++) {
    const pk = pickups[i];
    if (!pk.available) continue;

    let value = 0;
    if (pk.kind === 'marker') {
      const rank = MARKER_RANK[normalizeMarkerId(pk.subtype, 'pgp')];
      if (rank <= curMarkerRank) continue;
      // Runners only detour for a true power marker jump (+2 tiers or top-tier Automag/Carbine)
      if (role === 'runner' && rank < curMarkerRank + 2) continue;
      value = 500 + (rank - curMarkerRank) * 140;
    } else if (role !== 'runner' && pk.kind === 'barrel') {
      const rank = BARREL_RANK[normalizeBarrelId(pk.subtype, 'none')];
      if (rank <= curBarrelRank) continue;
      value = 260 + (rank - curBarrelRank) * 70;
    } else if (role !== 'runner' && pk.kind === 'hopper') {
      const cap = normalizeHopperCapacity(pk.subtype);
      if (cap <= bot.hopperMax) continue;
      value = 240;
    } else {
      continue;
    }

    const dx = pk.origin[0] - bx;
    const dy = pk.origin[1] - by;
    const dz = pk.origin[2] - bz;
    if (dz > 128 || dz < -160) continue;
    const dist2d = Math.hypot(dx, dy);
    if (dist2d < 90 || dist2d > maxDist) continue;

    // Must advance toward midfield / arena center — NEVER pull bots backward into spawn side-closets!
    const pkCenterDist = Math.hypot(pk.origin[0] - arenaCenterX, pk.origin[1] - arenaCenterY);
    if (pkCenterDist > botCenterDist + 80) continue;

    const pNode = nearestNodeFn(pk.origin);
    if (pNode < 0) continue;
    if (myComp >= 0 && componentIdArr[pNode] !== myComp) continue;

    const laneBonus = laneArr[pNode] === preferredLane ? 160 : laneArr[pNode] === 0 ? 60 : -90;
    const forwardBonus = Math.min(180, Math.max(0, (botCenterDist - pkCenterDist) * 0.35));
    const score = value + laneBonus + forwardBonus - dist2d * 0.58;
    if (score > bestScore) {
      bestScore = score;
      outGoal[0] = pk.origin[0];
      outGoal[1] = pk.origin[1];
      outGoal[2] = pk.origin[2];
      found = true;
    }
  }

  return found && bestScore > 60;
}

/**
 * Authentic Q2/DP2 opening strafe-jump & high-speed bunny-hop kinematics solver.
 *
 * Matches `stepPmove()` (`PM_Accelerate(airAccel)` for `q2` and `airAccelerate(30)` for `qw`)
 * so bots smoothly carve opening strafe-jump arcs off spawn and accelerate cleanly to 360–445 u/s
 * without drifting into bunker walls or gateposts.
 */
export function computeStrafeJumpRolloutInto(
  velX: number,
  velY: number,
  speed2d: number,
  onGround: boolean,
  jumpHeld: boolean,
  moveYaw: number,
  lookYaw: number,
  airStrafeSign: number,
  physicsPresetId: keyof typeof PHYSICS_PRESETS,
  isRollout: boolean,
  strafeCap: number,
  baseForward: number,
  baseRight: number,
  out: StrafeRolloutOutput,
): void {
  const phys = PHYSICS_PRESETS[physicsPresetId] ?? PHYSICS_PRESETS.q2_plus_arena;
  out.forward = baseForward;
  out.right = baseRight;
  out.wantJump = false;
  out.nextAirStrafeSign = airStrafeSign;

  // During opening rollout, trigger Hop #1 early (~215 u/s) with a diagonal circle-jump launch!
  const takeoffSpeed = isRollout ? 215 : 265;
  if (onGround) {
    if (!jumpHeld && speed2d >= takeoffSpeed) {
      out.wantJump = true;
      if (isRollout && speed2d < 310) {
        // Subtle 22-deg circle-jump pre-turn off the ground gives an immediate Q2 launch boost!
        const launchAngle = moveYaw + airStrafeSign * 0.36;
        const rel = launchAngle - lookYaw;
        out.forward = Math.cos(rel);
        out.right = -Math.sin(rel);
      }
    }
    return;
  }

  // Airborne optimal strafe-jump arc: steer wish vector to the exact acceleration edge!
  const minAirSpeed = isRollout ? 190 : 260;
  if (speed2d < minAirSpeed || speed2d >= strafeCap) {
    return;
  }

  const velYaw = Math.atan2(velY, velX);
  const drift = wrapDeltaRad(velYaw - moveYaw);
  const maxDrift = isRollout ? 0.56 : 0.45;
  if (Math.abs(drift) >= maxDrift) {
    return;
  }

  const flipThresh = isRollout ? 0.085 : 0.07;
  let nextSign = airStrafeSign;
  if (drift > flipThresh) nextSign = -1;
  else if (drift < -flipThresh) nextSign = 1;
  out.nextAirStrafeSign = nextSign;

  let optAngle: number;
  if (phys.airAccelMode === 'qw') {
    // QuakeWorld airAccelerate caps wishSpeed at 30u/s -> steep ~80-86 deg optimal air-strafe!
    const wishCap = 30;
    const accelStep = Math.min(wishCap, phys.airAccel * (1 / 64) * wishCap);
    const cosA = Math.min(0.99, Math.max(0.05, (wishCap - accelStep) / Math.max(wishCap, speed2d)));
    optAngle = Math.acos(cosA);
  } else {
    // Authentic Quake 2 / DP2 PM_Accelerate(airAccel): dot(vel, wish) <= 300 - (airAccel * 300 / 64)
    const accelStep = (phys.airAccel * 300) / 64;
    const cosA = Math.min(0.995, Math.max(0.15, (300 - accelStep) / Math.max(300, speed2d)));
    optAngle = Math.acos(cosA);
  }

  const wishAngle = velYaw + nextSign * optAngle;
  const relWish = wishAngle - lookYaw;
  out.forward = Math.cos(relWish);
  out.right = -Math.sin(relWish);
}

/**
 * Updates Bunker-Peeking & Snap-Shooting state machine in place (ZERO allocations!).
 *
 * When engaging an opponent near cover (`nearCover >= 1`, beyond point-blank, not carrying flag):
 * - Alternates brief `peek_out` snap-shooting bursts (firing a disciplined 2–4 ball rope counted via
 *   actual shots fired!) with crisp `tuck` micro-retreats behind cover + crouch-slides into bunkers.
 * - Mixes up peek sides every 2–3 peeks so human opponents cannot farm a static head angle.
 */
export function updateBunkerPeekAndSnapInto(
  input: BunkerSnapInput,
  state: BunkerSnapState,
  out: BunkerSnapOutput,
): void {
  const {
    now,
    tick,
    slot,
    mode,
    isClutch,
    markerId,
    nearCover,
    coverPeekX,
    coverPeekY,
    targetDistSq,
    lookYaw,
    baseForward,
    baseRight,
    speed2d,
    onGround,
    carryingFlag,
    noAir,
    muzzleClear,
    shotsFiredSinceLastTick,
  } = input;

  out.forward = baseForward;
  out.right = baseRight;
  out.wantCrouch = false;
  out.wantJump = false;
  out.allowFire = true;
  out.triggerSlide = false;

  const isElim = mode === 'elim';
  const isDuel = mode === 'duel';
  const isInstagib = mode === 'instagib';

  // Keep running the lane while aiming. An objective runner who stops to
  // trade peeks at every contact rarely makes it past the first bunker.
  if (carryingFlag || input.runningFlagRoute || noAir) {
    state.phase = 'open';
    out.right = Math.max(-1, Math.min(1, baseRight + state.strafeSign * 0.25));
    return;
  }

  const bunkerPeekDistSq = isElim
    ? 230 * 230
    : isInstagib
      ? 260 * 260
      : isDuel
        ? 380 * 380
        : 310 * 310;

  // Near cover & outside point-blank -> active Snap-Shooting & Bunker-Peeking!
  if (nearCover >= 1 && targetDistSq > bunkerPeekDistSq) {
    if (state.phase === 'open') {
      // Enter snap-peek cycle immediately in peek_out with a fresh 2–4 ball rope quota
      state.phase = 'peek_out';
      state.shotsRemaining = computeSnapBurstQuota(markerId, mode, slot, state.peeksCompleted);
      const maxPeekMs = isInstagib ? 360 : isElim ? 440 : isDuel ? 480 : 520;
      state.phaseEndMs = now + maxPeekMs + (slot % 3) * 45;
    }

    if (state.phase === 'peek_out' && shotsFiredSinceLastTick > 0) {
      state.shotsRemaining = Math.max(0, state.shotsRemaining - shotsFiredSinceLastTick);
    }

    // Transition peek_out -> tuck when the 2–4 ball rope completes OR max exposure timer elapses
    if (state.phase === 'peek_out' && (state.shotsRemaining <= 0 || now >= state.phaseEndMs)) {
      state.phase = 'tuck';
      state.peeksCompleted++;
      const tuckMs = isInstagib
        ? 190 + (slot % 2) * 55
        : isElim
          ? isClutch
            ? 290 + (slot % 2) * 80
            : 340 + (slot % 2) * 90
          : isDuel
            ? 210 + (slot % 2) * 65
            : 230 + (slot % 2) * 80;
      state.phaseEndMs = now + tuckMs;

      // Crouch-slide cleanly into cover if retreating with speed!
      if (onGround && speed2d > 205 && now >= state.slideCooldownMs) {
        state.slideUntilMs = now + 320;
        state.slideCooldownMs = now + 1900;
        out.triggerSlide = true;
      }
    } else if (state.phase === 'tuck' && now >= state.phaseEndMs) {
      // Transition tuck -> peek_out with a fresh 2–4 ball snap quota (and periodic side mix-up!)
      state.phase = 'peek_out';
      if (state.peeksCompleted > 0 && state.peeksCompleted % 2 === 0) {
        state.strafeSign = -state.strafeSign;
      }
      state.shotsRemaining = computeSnapBurstQuota(markerId, mode, slot, state.peeksCompleted);
      const maxPeekMs = isInstagib ? 360 : isElim ? 440 : isDuel ? 480 : 520;
      state.phaseEndMs = now + maxPeekMs + (slot % 3) * 45;
    }

    const peekingOut = state.phase === 'peek_out';
    const peekDir = peekingOut ? state.strafeSign : -state.strafeSign;
    const px = coverPeekX * peekDir;
    const py = coverPeekY * peekDir;

    if (Math.abs(px) + Math.abs(py) > 0.1) {
      const peekYaw = Math.atan2(py, px);
      const pr = peekYaw - lookYaw;
      const lateralWeight = peekingOut ? 0.88 : 0.96;
      const fwdBlend = isElim ? 0.2 : 0.3;
      out.forward = Math.cos(pr) * (peekingOut ? 0.52 : 0.42) + baseForward * fwdBlend;
      out.right = -Math.sin(pr) * lateralWeight;
    } else {
      out.forward = baseForward * (isElim ? 0.22 : 0.35);
      out.right = peekDir * (peekingOut ? 0.88 : 0.95);
    }

    if (!peekingOut) {
      // Brief tuck behind bunker: cut fire cleanly and crouch behind waist cover!
      out.allowFire = false;
      const tuckCrouchDistSq = isElim ? 340 * 340 : 480 * 480;
      if (targetDistSq > tuckCrouchDistSq) {
        out.wantCrouch = true;
      }
    } else {
      out.allowFire = state.shotsRemaining > 0;
      // If barrel clipped bunker lip while peeking out, push crisply further past edge & stay upright!
      if (!muzzleClear) {
        out.right = state.strafeSign;
        out.wantCrouch = false;
      }
    }
    return;
  }

  // Open-lane duel (no nearby bunker cover or point-blank brawl)
  state.phase = 'open';
  if (isDuel) {
    out.right = Math.max(-1, Math.min(1, baseRight * 0.2 + state.strafeSign * 0.95));
    if (targetDistSq < 260 * 260) {
      out.forward = -0.45;
    } else if (targetDistSq > 720 * 720) {
      out.forward = Math.max(0.55, baseForward);
    }
  } else if (isInstagib) {
    out.right = Math.max(-1, Math.min(1, baseRight * 0.25 + state.strafeSign * 0.92));
    if (targetDistSq < 240 * 240) {
      out.forward = -0.4;
    } else if (targetDistSq > 850 * 850) {
      out.forward = Math.max(0.55, baseForward);
    }
  } else if (isElim && !isClutch) {
    out.right = Math.max(-1, Math.min(1, baseRight * 0.3 + state.strafeSign * 0.9));
    if (targetDistSq < 340 * 340) {
      out.forward = -0.5;
    } else if (targetDistSq > 1100 * 1100) {
      out.forward = Math.max(0.25, baseForward * 0.5);
    } else {
      out.forward = baseForward * 0.25;
    }
  } else {
    out.right = Math.max(-1, Math.min(1, baseRight * 0.35 + state.strafeSign * 0.9));
    if (targetDistSq < 280 * 280) {
      out.forward = -0.45;
    } else if (targetDistSq > 950 * 950) {
      out.forward = Math.max(0.5, baseForward);
    }
  }

  // Periodic crouch-dip at medium/long range tightens silhouette & dodges headshots
  if (targetDistSq > 420 * 420 && (tick + slot * 17) % 110 < 24) {
    out.wantCrouch = true;
  }
  if (!muzzleClear) {
    out.right = state.strafeSign;
    out.wantCrouch = false;
  }
}

// ---------------------------------------------------------------------------
// Wave 7 Feature-Freeze Polish: Human-Paced Aim Fairness, Bursts & Anti-Clump
// ---------------------------------------------------------------------------

export const HUMAN_REACTION_MIN_MS = 150;
export const HUMAN_REACTION_MAX_MS = 240;
export const FRIENDLY_MIN_SEP_U = 68;

export interface HumanAimSpreadOutput {
  yawAmplitude: number;
  pitchAmplitude: number;
  leadJitterScale: number;
}

export interface OpenBurstState {
  shotsRemaining: number;
  pauseUntilMs: number;
  burstsCompleted: number;
}

export interface FriendlySeparationOutput {
  sepForward: number;
  sepRight: number;
  active: boolean;
  neighborCount: number;
  humanCrosshairYield?: boolean;
}

export interface EndgameUrgencyOutput {
  active: boolean;
  remainingMs: number;
  teamScore: number;
  bestEnemyScore: number;
  scoreDeficit: number;
}

export interface HumanFlagYieldOutput {
  shouldYield: boolean;
  humanId: string | null;
  goalX: number;
  goalY: number;
  goalZ: number;
  priorityThreatId: string | null;
}

export const HUMAN_FLAG_YIELD_DIST_U = 140;
export const HUMAN_CROWD_MIN_SEP_U = 96;
export const HUMAN_CROSSHAIR_CORRIDOR_LEN_U = 210;
export const HUMAN_CROSSHAIR_HALF_WIDTH_U = 58;
export const ENDGAME_URGENCY_WINDOW_MS = 60_000;

/**
 * Computes authentic human target-acquisition reaction delay strictly in `[150..240] ms`
 * so bots NEVER 0ms frame-1 insta-laser a peeking player, while preserving natural per-bot
 * reflex variance across modes and ranges.
 */
export function computeHumanReactionMs(
  slot: number,
  mode: GameMode,
  isClutch: boolean,
  dist: number,
): number {
  const modeBase =
    mode === 'instagib'
      ? 152
      : mode === 'duel'
        ? 156
        : isClutch
          ? 162
          : 174;
  // Deterministic per-bot reflex personality (+0..36ms) + subtle far-range visual scan (+0..28ms)
  const slotJitter = ((Math.abs(slot) * 19) % 5) * 9;
  const distExtra = dist > 650 ? Math.min(28, Math.round((dist - 650) * 0.032)) : 0;
  const raw = modeBase + slotJitter + distExtra;
  return raw < HUMAN_REACTION_MIN_MS
    ? HUMAN_REACTION_MIN_MS
    : raw > HUMAN_REACTION_MAX_MS
      ? HUMAN_REACTION_MAX_MS
      : raw;
}

/**
 * Computes distance-scaled, movement-aware human aim spread & acquisition settle factor (zero-GC!).
 * - First 320ms after reaction starts wider (`1.35x -> 1.0x`), rewarding crisp human peeks.
 * - Punishes standing still in the open (`0.72x` tight) while rewarding fast strafe-jumping (`1.22x`).
 * - Gently widens at long range (`> 680u`) to prevent robotic cross-map laser beams.
 */
export function computeHumanAimSpreadInto(
  dist: number,
  targetSpeed2d: number,
  msSinceFirstSeen: number,
  reactionMs: number,
  botDucked: boolean,
  mode: GameMode,
  isClutch: boolean,
  out: HumanAimSpreadOutput,
): void {
  const duckTight = botDucked ? 0.78 : 1.0;
  const modeTight =
    mode === 'instagib' ? 0.62 : mode === 'duel' || isClutch ? 0.78 : 1.0;

  // Distance scaling: crisp up close, natural human spread at long distance
  const distFactor =
    dist < 240
      ? 0.80
      : dist <= 680
        ? 0.80 + ((dist - 240) / 440) * 0.24
        : Math.min(1.36, 1.04 + ((dist - 680) / 900) * 0.32);

  // Punish standing still (< 45 u/s) and reward fast strafe-jumping / sliding (> 260 u/s)
  const moveFactor =
    targetSpeed2d < 45
      ? 0.72
      : targetSpeed2d > 260
        ? 1.22
        : 0.72 + ((targetSpeed2d - 45) / 215) * 0.50;

  // Smooth post-reaction acquire ramp (1.35x -> 1.0x over 320ms)
  const postReactMs = Math.max(0, msSinceFirstSeen - reactionMs);
  const settleT = postReactMs >= 320 ? 1 : postReactMs / 320;
  const acquireFactor = 1.35 - 0.35 * settleT;

  const combined = duckTight * modeTight * distFactor * moveFactor * acquireFactor;
  out.yawAmplitude = 0.048 * combined;
  out.pitchAmplitude = 0.032 * combined;
  out.leadJitterScale = Math.min(1.35, distFactor * moveFactor * acquireFactor);
}

function computeOpenBurstQuota(
  slot: number,
  mode: GameMode,
  markerId: SimPlayer['marker'],
  targetDistSq: number,
  targetSpeed2d: number,
  burstsCompleted: number,
  ballDelta: number,
): number {
  let base: number;
  if (mode === 'instagib') {
    base = 3;
  } else {
    const prof = MARKER_PROFILES[markerId];
    const rof = prof?.fireIntervalMs ?? 110;
    if (rof >= 220) {
      base = 3; // Pump / slow markers fire disciplined 3-ball bursts
    } else if (targetDistSq < 280 * 280 || targetSpeed2d < 45) {
      base = 5 + ((slot + burstsCompleted) & 1); // 5..6 balls
    } else if (mode === 'elim') {
      base = 3 + ((slot + burstsCompleted) & 1); // 3..4 balls
    } else {
      base = 3 + ((slot + burstsCompleted) % 4); // 3..6 balls
    }
  }
  const adjusted = base + ballDelta;
  return adjusted < 2 ? 2 : adjusted > 7 ? 7 : adjusted;
}

/**
 * Computes human-style 3–6 ball open-lane burst cadence with brief `140–240 ms` re-aim breaths
 * so bots fire natural speedball ropes instead of continuous robotic laser beams.
 * Returns `true` if firing is permitted on this tick.
 */
export function updateOpenBurstCadenceInto(
  now: number,
  slot: number,
  mode: GameMode,
  markerId: SimPlayer['marker'],
  targetDistSq: number,
  targetSpeed2d: number,
  shotsFiredSinceLastTick: number,
  state: OpenBurstState,
  skillProfile?: Readonly<BotSkillProfile>,
): boolean {
  const ballDelta = skillProfile ? skillProfile.burstBallDelta : 0;
  const pauseMult = skillProfile ? skillProfile.burstPauseMult : 1.0;

  if (state.pauseUntilMs > 0) {
    if (now < state.pauseUntilMs) {
      return false;
    }
    state.pauseUntilMs = 0;
    state.shotsRemaining = computeOpenBurstQuota(
      slot,
      mode,
      markerId,
      targetDistSq,
      targetSpeed2d,
      state.burstsCompleted,
      ballDelta,
    );
  }

  if (state.shotsRemaining <= 0) {
    state.shotsRemaining = computeOpenBurstQuota(
      slot,
      mode,
      markerId,
      targetDistSq,
      targetSpeed2d,
      state.burstsCompleted,
      ballDelta,
    );
  }

  if (shotsFiredSinceLastTick > 0) {
    state.shotsRemaining = Math.max(0, state.shotsRemaining - shotsFiredSinceLastTick);
    if (state.shotsRemaining <= 0) {
      state.burstsCompleted++;
      // Natural human breath / re-center window: 140..235 ms (scaled smoothly by sv_bot_skill!)
      const rawBreathMs =
        mode === 'instagib' || mode === 'duel'
          ? 140 + ((slot + state.burstsCompleted) % 3) * 24
          : 160 + ((slot + state.burstsCompleted) % 4) * 24;
      const breathMs = Math.max(95, Math.round(rawBreathMs * pauseMult));
      state.pauseUntilMs = now + breathMs;
      return false;
    }
  }

  return true;
}

// ---------------------------------------------------------------------------
// Wave 11 Adaptive `sv_bot_skill` (`easy | normal | pro | adaptive`)
// ---------------------------------------------------------------------------

export function createBotSkillProfile(
  preset: BotSkillPreset = DEFAULT_BOT_SKILL_PRESET,
): BotSkillProfile {
  const out: BotSkillProfile = {
    preset,
    skillLevel: 0.5,
    reactionOffsetMs: 0,
    spreadMult: 1.0,
    aimBlendMult: 1.0,
    turnSpeedMult: 1.0,
    burstPauseMult: 1.0,
    burstBallDelta: 0,
    strafeFlipMult: 1.0,
    adaptiveHumanSamples: 0,
    adaptiveHumanKd: 1.0,
  };
  populateBotSkillProfileFromLevel(preset, preset === 'easy' ? 0 : preset === 'pro' ? 1 : 0.5, out);
  return out;
}

export function normalizeBotSkillPreset(
  value: unknown,
  fallback: BotSkillPreset = DEFAULT_BOT_SKILL_PRESET,
): BotSkillPreset {
  if (isBotSkillPreset(value)) return value;
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    if (isBotSkillPreset(v)) return v;
  }
  return fallback;
}

/**
 * Reads `RoomSettings.botSkill` via `@dp3/sim`'s `getEffectiveBotSkill` (with `sv_bot_skill`
 * fallback) safely from `MatchWorld.settings` with zero allocations and defaults to `'adaptive'`.
 */
export function resolveWorldBotSkillPreset(world: MatchWorld): BotSkillPreset {
  const s = world.settings as
    | (typeof world.settings & { sv_bot_skill?: unknown })
    | undefined;
  if (!s) return DEFAULT_BOT_SKILL_PRESET;
  if (isBotSkillPreset(s.botSkill)) return getEffectiveBotSkill(s);
  if (s.botSkill !== undefined) return normalizeBotSkillPreset(s.botSkill, DEFAULT_BOT_SKILL_PRESET);
  if (s.sv_bot_skill !== undefined) return normalizeBotSkillPreset(s.sv_bot_skill, DEFAULT_BOT_SKILL_PRESET);
  return getEffectiveBotSkill(s);
}

function lerpScalar(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/**
 * Maps continuous `skillLevel` in `[0.0 (easy) .. 0.5 (normal) .. 1.0 (pro)]` onto exact
 * human-paced combat parameters (zero-GC!). `skillLevel === 0.5` is an exact identity match
 * with Wave 7–10 `normal` tuning.
 */
export function populateBotSkillProfileFromLevel(
  preset: BotSkillPreset,
  rawSkillLevel: number,
  out: BotSkillProfile,
): void {
  const level = rawSkillLevel < 0 ? 0 : rawSkillLevel > 1 ? 1 : rawSkillLevel;
  out.preset = preset;
  out.skillLevel = level;

  if (level <= 0.5) {
    // Interpolate Easy (0.0) -> Normal (0.5)
    const t = level * 2;
    out.reactionOffsetMs = Math.round(lerpScalar(115, 0, t));
    out.spreadMult = lerpScalar(1.62, 1.0, t);
    out.aimBlendMult = lerpScalar(0.62, 1.0, t);
    out.turnSpeedMult = lerpScalar(0.78, 1.0, t);
    out.burstPauseMult = lerpScalar(1.55, 1.0, t);
    out.burstBallDelta = level < 0.28 ? -1 : 0;
    out.strafeFlipMult = lerpScalar(1.35, 1.0, t);
  } else {
    // Interpolate Normal (0.5) -> Pro (1.0)
    const t = (level - 0.5) * 2;
    out.reactionOffsetMs = Math.round(lerpScalar(0, -25, t));
    out.spreadMult = lerpScalar(1.0, 0.72, t);
    out.aimBlendMult = lerpScalar(1.0, 1.28, t);
    out.turnSpeedMult = lerpScalar(1.0, 1.18, t);
    out.burstPauseMult = lerpScalar(1.0, 0.76, t);
    out.burstBallDelta = level > 0.72 ? 1 : 0;
    out.strafeFlipMult = lerpScalar(1.0, 0.84, t);
  }
}

/**
 * Evaluates the target `BotSkillProfile` for `world` & `players` (zero-GC!).
 *
 * - `'easy'` -> `skillLevel = 0.0`
 * - `'normal'` -> `skillLevel = 0.5`
 * - `'pro'` -> `skillLevel = 1.0`
 * - `'adaptive'` -> uses a Bayesian-smoothed live human performance ratio (`(kills + 0.75*caps + 2) / (deaths + 2)`)
 *   centered at `1.0 -> 0.50 (normal)` so brand-new `0-0` lobbies start fair, struggling guests ease
 *   toward `easy`, and dominating DP2 veterans ramp smoothly up toward `pro`!
 *
 * When `previousAdaptiveLevel` and `dtSec > 0` are supplied in `'adaptive'` mode, slews
 * `skillLevel` gently (`<= 0.18 / sec`) so bots never snap difficulty abruptly mid-gunfight.
 */
export function evaluateBotSkillProfileInto(
  world: MatchWorld,
  players: readonly SimPlayer[],
  out: BotSkillProfile,
  previousAdaptiveLevel?: number,
  dtSec = 0,
): number {
  const preset = resolveWorldBotSkillPreset(world);
  out.adaptiveHumanSamples = 0;
  out.adaptiveHumanKd = 1.0;

  let targetLevel = 0.5;
  if (preset === 'easy') {
    targetLevel = 0.0;
  } else if (preset === 'normal') {
    targetLevel = 0.5;
  } else if (preset === 'pro') {
    targetLevel = 1.0;
  } else {
    // Adaptive: pace gently against live non-spectator human performance
    let humans = 0;
    let kills = 0;
    let deaths = 0;
    let captures = 0;
    for (let i = 0; i < players.length; i++) {
      const p = players[i];
      if (p.isBot || p.isSpectator) continue;
      humans++;
      kills += p.kills > 0 ? p.kills : 0;
      deaths += p.deaths > 0 ? p.deaths : 0;
      captures += p.captures > 0 ? p.captures : 0;
    }
    out.adaptiveHumanSamples = humans;
    if (humans === 0) {
      targetLevel = 0.5;
      out.adaptiveHumanKd = 1.0;
    } else {
      // Bayesian prior (+2/+2) prevents wild swings on kill #1 and centers 0-0 / 5-5 exactly at 0.50!
      const smoothedKd = (kills + captures * 0.75 + 2.0) / (deaths + 2.0);
      out.adaptiveHumanKd = smoothedKd;
      if (smoothedKd <= 1.0) {
        const u = (smoothedKd - 0.25) / 0.75;
        targetLevel = 0.5 * (u < 0 ? 0 : u > 1 ? 1 : u);
      } else {
        const u = (smoothedKd - 1.0) / 1.8;
        targetLevel = 0.5 + 0.5 * (u < 0 ? 0 : u > 1 ? 1 : u);
      }
    }

    // A hot streak in a public CTF lobby used to turn the entire field into
    // Pro opponents. Ease in below Normal and keep the top end playable.
    // Apply this before the slew limit so the previous level isn't rescaled.
    if (world.settings.publicCtfRounds && world.mode === 'ctf' && !world.scrim?.isScrim) {
      targetLevel *= 0.60;
    }

    if (
      typeof previousAdaptiveLevel === 'number' &&
      Number.isFinite(previousAdaptiveLevel) &&
      dtSec > 0
    ) {
      const maxStep = 0.18 * (dtSec > 0.25 ? 0.25 : dtSec);
      const delta = targetLevel - previousAdaptiveLevel;
      if (delta > maxStep) targetLevel = previousAdaptiveLevel + maxStep;
      else if (delta < -maxStep) targetLevel = previousAdaptiveLevel - maxStep;
    }
  }

  populateBotSkillProfileFromLevel(preset, targetLevel, out);
  return out.skillLevel;
}

/**
 * Lightweight zero-GC friendly separation steering (`minSep = 68u` bot-bot, `>= 96u` around human
 * teammates + active forward crosshair/peek corridor sidestep) so teammates fan out cleanly across
 * lanes, doorways, and bunkers instead of stacking, body-blocking peeks, or walking into a human's
 * line of fire (and automatically yield right-of-way to friendly flag carriers!).
 */
export function computeFriendlySeparationInto(
  bot: SimPlayer,
  players: readonly SimPlayer[],
  lookYaw: number,
  out: FriendlySeparationOutput,
  minSep = FRIENDLY_MIN_SEP_U,
): void {
  out.sepForward = 0;
  out.sepRight = 0;
  out.active = false;
  out.neighborCount = 0;
  out.humanCrosshairYield = false;

  const bx = bot.pmove.origin[0];
  const by = bot.pmove.origin[1];
  const bz = bot.pmove.origin[2];
  const team = bot.team;
  const botMinSepSq = minSep * minSep;
  const humanMinSep = minSep > HUMAN_CROWD_MIN_SEP_U ? minSep : HUMAN_CROWD_MIN_SEP_U;
  const humanMinSepSq = humanMinSep * humanMinSep;

  let pushX = 0;
  let pushY = 0;
  let neighbors = 0;
  let yieldedCrosshair = false;

  for (let i = 0; i < players.length; i++) {
    const mate = players[i];
    if (mate.id === bot.id || !mate.alive || mate.isSpectator || mate.team !== team) continue;
    const dz = mate.pmove.origin[2] - bz;
    if (dz > 64 || dz < -64) continue;

    const dx = bx - mate.pmove.origin[0];
    const dy = by - mate.pmove.origin[1];
    const dSq = dx * dx + dy * dy;

    if (!mate.isBot) {
      // Human-aware spacing (>= 96u bubble) + forward crosshair/peek corridor avoidance!
      const hFwdX = Math.cos(mate.yaw);
      const hFwdY = Math.sin(mate.yaw);
      const hLeftX = -hFwdY;
      const hLeftY = hFwdX;
      const along = dx * hFwdX + dy * hFwdY;
      const lateral = dx * hLeftX + dy * hLeftY;
      const absLateral = lateral < 0 ? -lateral : lateral;

      const inCrosshairCorridor =
        along > 12 &&
        along < HUMAN_CROSSHAIR_CORRIDOR_LEN_U &&
        absLateral < HUMAN_CROSSHAIR_HALF_WIDTH_U;
      const inHumanRadius = dSq < humanMinSepSq;

      if (!inHumanRadius && !inCrosshairCorridor) continue;
      neighbors++;

      if (inHumanRadius) {
        const yieldWeight = mate.carryingFlagId ? 1.35 : 1.25;
        if (dSq < 1.0) {
          const angle = (bot.slot * 1.73) % (Math.PI * 2);
          pushX += Math.cos(angle) * yieldWeight;
          pushY += Math.sin(angle) * yieldWeight;
        } else {
          const dist = Math.sqrt(dSq);
          const strength = ((humanMinSep - dist) / humanMinSep) * yieldWeight;
          const nx = dx / dist;
          const ny = dy / dist;
          // If directly inside the human's forward crosshair cone, dampen straight-down-the-barrel push
          // so the lateral sidestep cleanly clears their sightline instead of backpedaling down their lane!
          const radialScale = inCrosshairCorridor ? 0.25 : 1.0;
          pushX += nx * strength * radialScale;
          pushY += ny * strength * radialScale;

          if (!inCrosshairCorridor && dist < 44) {
            const peelSign = bot.slot < mate.slot ? 1 : -1;
            pushX += -ny * 0.35 * peelSign * strength;
            pushY += nx * 0.35 * peelSign * strength;
          }
        }
      }

      if (inCrosshairCorridor) {
        yieldedCrosshair = true;
        const stepSide =
          absLateral > 4 ? (lateral >= 0 ? 1 : -1) : (bot.slot & 1) === 0 ? 1 : -1;
        const latFactor = (HUMAN_CROSSHAIR_HALF_WIDTH_U - absLateral) / HUMAN_CROSSHAIR_HALF_WIDTH_U;
        const rangeFactor = 1 - (along / HUMAN_CROSSHAIR_CORRIDOR_LEN_U) * 0.45;
        const crossStrength = (0.60 + 0.65 * latFactor) * rangeFactor;
        pushX += hLeftX * stepSide * crossStrength;
        pushY += hLeftY * stepSide * crossStrength;
      }
      continue;
    }

    if (dSq >= botMinSepSq) continue;

    neighbors++;
    // Yield extra cleanly to friendly flag carriers!
    const yieldWeight = mate.carryingFlagId ? 1.25 : 1.0;

    if (dSq < 1.0) {
      // Exact overlap tie-breaker: peel cleanly perpendicular using deterministic slot ordering
      const angle = (bot.slot * 1.73) % (Math.PI * 2);
      pushX += Math.cos(angle) * yieldWeight;
      pushY += Math.sin(angle) * yieldWeight;
    } else {
      const dist = Math.sqrt(dSq);
      const strength = ((minSep - dist) / minSep) * yieldWeight;
      const nx = dx / dist;
      const ny = dy / dist;
      pushX += nx * strength;
      pushY += ny * strength;

      // In very close doorway encounters (< 38u), add subtle deterministic lateral peel so pair doesn't stall
      if (dist < 38) {
        const peelSign = bot.slot < mate.slot ? 1 : -1;
        pushX += -ny * 0.35 * peelSign * strength;
        pushY += nx * 0.35 * peelSign * strength;
      }
    }
  }

  if (neighbors === 0) return;

  const mag = Math.hypot(pushX, pushY);
  if (mag < 0.01) return;

  const maxMag = yieldedCrosshair ? 0.95 : 0.85;
  const cappedMag = mag > maxMag ? maxMag : mag;
  const pushYaw = Math.atan2(pushY, pushX);
  const rel = pushYaw - lookYaw;
  out.sepForward = Math.cos(rel) * cappedMag;
  out.sepRight = -Math.sin(rel) * cappedMag;
  out.active = true;
  out.neighborCount = neighbors;
  out.humanCrosshairYield = yieldedCrosshair;
}

/**
 * Evaluates whether a team is inside the final 60s endgame urgency window (`<= 60_000 ms`
 * remaining on a timed match) while tied or trailing (`teamScore <= bestEnemyScore`).
 * Zero heap allocations; works across both 2-team and 4-team rooms.
 */
export function evaluateEndgameUrgencyInto(
  world: MatchWorld,
  team: TeamId,
  out: EndgameUrgencyOutput,
): boolean {
  const overrideRemaining = (world as unknown as { matchTimeRemainingMs?: unknown }).matchTimeRemainingMs;
  let remainingMs = 0;
  if (typeof overrideRemaining === 'number' && Number.isFinite(overrideRemaining)) {
    remainingMs = overrideRemaining;
  } else if (typeof world.getMatchTimeRemainingMs === 'function') {
    remainingMs = world.getMatchTimeRemainingMs();
  }

  const maxTeam = world.activeTeamCount === 4 ? 4 : 2;
  const teamScore = getTeamScore(world.scores, team);
  let bestEnemyScore = -Infinity;
  for (let t = 1; t <= maxTeam; t++) {
    if (t === team) continue;
    const enemyScore = getTeamScore(world.scores, t as TeamId);
    if (enemyScore > bestEnemyScore) {
      bestEnemyScore = enemyScore;
    }
  }
  if (bestEnemyScore === -Infinity) bestEnemyScore = 0;

  const scoreDeficit = bestEnemyScore - teamScore;
  const active =
    remainingMs > 0 &&
    remainingMs <= ENDGAME_URGENCY_WINDOW_MS &&
    teamScore <= bestEnemyScore;

  out.active = active;
  out.remainingMs = remainingMs;
  out.teamScore = teamScore;
  out.bestEnemyScore = bestEnemyScore;
  out.scoreDeficit = scoreDeficit;
  return active;
}

/**
 * Human Flag-Yield Courtesy (zero-GC):
 * When a bot is approaching an enemy or neutral flag and an alive human teammate is either:
 * - closer to the flag (within 340u and not retreating away from it), OR
 * - within `HUMAN_FLAG_YIELD_DIST_U` (`140u`) and moving toward (or standing right beside) the flag,
 * the bot yields the pickup cleanly and pivots to an escort/cover flank screening the human's
 * approach & exit lane instead of snatching the flag out from under them!
 */
export function evaluateHumanFlagYieldInto(
  bot: SimPlayer,
  flagOrigin: Vec3,
  players: readonly SimPlayer[],
  homeBase: Vec3 | null,
  out: HumanFlagYieldOutput,
): boolean {
  out.shouldYield = false;
  out.humanId = null;
  out.goalX = flagOrigin[0];
  out.goalY = flagOrigin[1];
  out.goalZ = flagOrigin[2];
  out.priorityThreatId = null;

  const fx = flagOrigin[0];
  const fy = flagOrigin[1];
  const fz = flagOrigin[2];
  const botDist = Math.hypot(fx - bot.pmove.origin[0], fy - bot.pmove.origin[1]);

  let bestHuman: SimPlayer | null = null;
  let bestHumanDist = Infinity;

  for (let i = 0; i < players.length; i++) {
    const p = players[i];
    if (
      p.isBot ||
      !p.alive ||
      p.isSpectator ||
      p.team !== bot.team ||
      p.carryingFlagId !== null
    ) {
      continue;
    }

    const dz = p.pmove.origin[2] - fz;
    if (dz > 128 || dz < -128) continue;

    const toFx = fx - p.pmove.origin[0];
    const toFy = fy - p.pmove.origin[1];
    const humanDist = Math.hypot(toFx, toFy);
    if (humanDist > 340) continue;

    let approachSpeed = 0;
    if (humanDist > 1.0) {
      approachSpeed = (p.pmove.velocity[0] * toFx + p.pmove.velocity[1] * toFy) / humanDist;
    }

    const humanCloser = humanDist < botDist && approachSpeed >= -35;
    const humanNearAndApproaching =
      humanDist <= HUMAN_FLAG_YIELD_DIST_U && (approachSpeed > 25 || humanDist <= 72);

    if ((humanCloser || humanNearAndApproaching) && humanDist < bestHumanDist) {
      bestHumanDist = humanDist;
      bestHuman = p;
    }
  }

  if (!bestHuman) return false;

  const hx = bestHuman.pmove.origin[0];
  const hy = bestHuman.pmove.origin[1];
  const hz = bestHuman.pmove.origin[2];

  // Check if an enemy is actively threatening the human's flag grab within 520u -> screen them!
  let threat: SimPlayer | null = null;
  let bestThreatSq = 520 * 520;
  for (let i = 0; i < players.length; i++) {
    const p = players[i];
    if (!p.alive || p.isSpectator || p.team === bot.team) continue;
    const dx = p.pmove.origin[0] - hx;
    const dy = p.pmove.origin[1] - hy;
    const dz = p.pmove.origin[2] - hz;
    const dSq = dx * dx + dy * dy + dz * dz * 0.5;
    if (dSq < bestThreatSq) {
      bestThreatSq = dSq;
      threat = p;
    }
  }

  let gx: number;
  let gy: number;
  let gz = hz;

  if (threat) {
    const tx = threat.pmove.origin[0];
    const ty = threat.pmove.origin[1];
    const dtx = tx - hx;
    const dty = ty - hy;
    const dLen = Math.hypot(dtx, dty) || 1;
    // Interpose ~120..195u toward threat (outside human's 96u bubble!)
    const screenDist = Math.min(195, Math.max(120, dLen * 0.45));
    gx = hx + (dtx / dLen) * screenDist;
    gy = hy + (dty / dLen) * screenDist;
    gz = (hz + threat.pmove.origin[2]) * 0.5;
    out.priorityThreatId = threat.id;
  } else {
    // Cover flank ~145u offset along the human's exit corridor toward home base (never crowds human or steals flag!)
    let exX = homeBase ? homeBase[0] - fx : hx - fx;
    let exY = homeBase ? homeBase[1] - fy : hy - fy;
    let exLen = Math.hypot(exX, exY);
    if (exLen < 1.0) {
      exX = Math.cos(bestHuman.yaw + Math.PI);
      exY = Math.sin(bestHuman.yaw + Math.PI);
      exLen = 1.0;
    } else {
      exX /= exLen;
      exY /= exLen;
    }
    const sideSign = (bot.slot & 1) === 0 ? 1 : -1;
    const wingX = -exY * sideSign;
    const wingY = exX * sideSign;
    gx = hx + exX * 115 + wingX * 105;
    gy = hy + exY * 115 + wingY * 105;
  }

  // Safety guard: guarantee the cover/escort point stays >= 120u clear of the flag so bot never touches it!
  const dfx = gx - fx;
  const dfy = gy - fy;
  const dfDist = Math.hypot(dfx, dfy);
  if (dfDist < 120) {
    let pushX = dfDist > 1 ? dfx / dfDist : homeBase ? homeBase[0] - fx : hx - fx;
    let pushY = dfDist > 1 ? dfy / dfDist : homeBase ? homeBase[1] - fy : hy - fy;
    const pLen = Math.hypot(pushX, pushY) || 1;
    pushX /= pLen;
    pushY /= pLen;
    gx = fx + pushX * 135;
    gy = fy + pushY * 135;
  }

  out.shouldYield = true;
  out.humanId = bestHuman.id;
  out.goalX = gx;
  out.goalY = gy;
  out.goalZ = gz;
  return true;
}
