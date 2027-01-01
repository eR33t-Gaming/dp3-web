import type { BspMapData } from '@dp3/bsp';
import type { GameMode } from './protocol.js';

export type LagCompMode = 'off' | 'forward' | 'rewind';

export type PhysicsPresetId = 'q2_plus_arena' | 'dp2_b48' | 'pure_q2';

export type RulesetId = 'classic_dp2_golden' | 'q2_un_nerfed' | 'dp2_b48_museum';

export const LAG_COMP_MODES: readonly LagCompMode[] = Object.freeze([
  'off',
  'forward',
  'rewind',
]);

export const PHYSICS_PRESET_IDS: readonly PhysicsPresetId[] = Object.freeze([
  'q2_plus_arena',
  'dp2_b48',
  'pure_q2',
]);

export const RULESET_IDS: readonly RulesetId[] = Object.freeze([
  'classic_dp2_golden',
  'q2_un_nerfed',
  'dp2_b48_museum',
]);

export type BotSkillPreset = 'easy' | 'normal' | 'pro' | 'adaptive';

export const BOT_SKILL_PRESETS: readonly BotSkillPreset[] = Object.freeze([
  'easy',
  'normal',
  'pro',
  'adaptive',
]);

export const DEFAULT_BOT_SKILL: BotSkillPreset = 'adaptive';

export interface BotSkillTuning {
  reactionMs: number;
  aimSpreadRad: number;
  leadFactor: number;
  fireRateScale: number;
  strafeSkill: number;
  grenadeSkill: number;
}

export const BOT_SKILL_TUNING: Readonly<
  Record<Exclude<BotSkillPreset, 'adaptive'>, Readonly<BotSkillTuning>>
> = Object.freeze({
  easy: Object.freeze({
    reactionMs: 360,
    aimSpreadRad: 0.14,
    leadFactor: 0.35,
    fireRateScale: 0.58,
    strafeSkill: 0.35,
    grenadeSkill: 0.25,
  }),
  normal: Object.freeze({
    reactionMs: 210,
    aimSpreadRad: 0.075,
    leadFactor: 0.70,
    fireRateScale: 0.82,
    strafeSkill: 0.70,
    grenadeSkill: 0.65,
  }),
  pro: Object.freeze({
    reactionMs: 95,
    aimSpreadRad: 0.028,
    leadFactor: 0.96,
    fireRateScale: 1.0,
    strafeSkill: 0.96,
    grenadeSkill: 0.95,
  }),
});

export const MAX_LAG_COMP_MS = 80;

export interface PmoveConfig {
  /** 'q2' = authentic Q2/DP2 PM_Accelerate(airAccel); 'qw' = QuakeWorld airAccelerate(wishCap=30). */
  airAccelMode: 'q2' | 'qw';
  /** Air acceleration scalar (1.0 for Q2/DP2, 10.0 for QW). */
  airAccel: number;
  /** true = Q2/oldmovephysics 1 (free uphill vz>180 launch, zero ground gravity downhill slope-skip, no <150 clamp). */
  oldSlopePhysics: boolean;
  /** Cap on stacked jump vertical velocity (Infinity in Q2 / q2_plus_arena, 450 in DP2 b33-b48). */
  maxJumpVelocity: number;
  /** Crouch-slide friction (1.8 for DP2 speedball slide, 0 to disable crouch-sliding for pure Q2). */
  crouchSlideFriction: number;
  /** Maximum stair step height while crouch-sliding (5 in DP2, 18 in pure Q2). */
  crouchSlideStepSize: number;
  /** Max upward Z velocity preserved when hitting SURF_SKY while jump is held (0 = stock Q2, 200 = DP2 b48). */
  skyglideMaxVel: number;
  /** true = DP2 b47 r996 2-stage horizontal-deflect-then-down ledge double-jump probe. */
  ledgeJumpProbe: boolean;
  /** false = stock Q2 (preserves stair double-jumps); true = DP2 b33 start_o-1 anti-step-bounce cast. */
  antiStepBounce: boolean;
  /** true = Velocity Verlet half-gravity split for exact 45.55u jump apex at both 64Hz and 128Hz. */
  halfGravityVerlet: boolean;
  /** false = authentic Q2/DP2 ground-only ducking (with |vz|<=150 slope tolerance). */
  allowAirDuck: boolean;
  /** true = Q2/DP2 b15 water-ledge double-jump; false = DP2 b34 vz>=180 waterjump guard. */
  waterUberDoubleJump: boolean;
}

export const PHYSICS_PRESETS: Readonly<Record<PhysicsPresetId, Readonly<PmoveConfig>>> = Object.freeze({
  q2_plus_arena: Object.freeze({
    airAccelMode: 'q2',
    airAccel: 1.0,
    oldSlopePhysics: true,
    maxJumpVelocity: Infinity,
    crouchSlideFriction: 1.8,
    crouchSlideStepSize: 5,
    skyglideMaxVel: 0,
    ledgeJumpProbe: true,
    antiStepBounce: false,
    halfGravityVerlet: true,
    allowAirDuck: false,
    waterUberDoubleJump: true,
  }),
  dp2_b48: Object.freeze({
    airAccelMode: 'q2',
    airAccel: 1.0,
    oldSlopePhysics: false,
    maxJumpVelocity: 450,
    crouchSlideFriction: 1.8,
    crouchSlideStepSize: 5,
    skyglideMaxVel: 200,
    ledgeJumpProbe: true,
    antiStepBounce: true,
    halfGravityVerlet: true,
    allowAirDuck: false,
    waterUberDoubleJump: false,
  }),
  pure_q2: Object.freeze({
    airAccelMode: 'q2',
    airAccel: 1.0,
    oldSlopePhysics: true,
    maxJumpVelocity: Infinity,
    crouchSlideFriction: 0,
    crouchSlideStepSize: 18,
    skyglideMaxVel: 0,
    ledgeJumpProbe: true,
    antiStepBounce: false,
    halfGravityVerlet: true,
    allowAirDuck: false,
    waterUberDoubleJump: true,
  }),
});

export interface RulesetConfig {
  /** Multiplier on authentic 2250-2750 u/s marker projectile speeds. */
  ballSpeedMult: number;
  /** Base paintball gravity in u/s^2 (scaled by barrel gravityMult). */
  ballGravity: number;
  /** Fraction of shooter velocity inherited by launched paintballs (0.0 .. 1.0). */
  ballAddPlayerSpeed: number;
  /** Multiplier on orthogonal barrel curve (0.0 = laser, 0.25 = mild classic, 1.0 = full b48). */
  barrelCurveMult: number;
  /** Exponential paintball air drag per second (0 = none, 1.2 = b48 drag). */
  ballDragPerSec: number;
  /** Enable DP2 v1.80-b48 gun heat/freeze penalty. */
  gunOverheat: boolean;
  /** CO2 bottle swap delay in milliseconds. */
  co2ChangeDelayMs: number;
  /** Whether map weapon/barrel/CO2/hopper pickup progression is active. */
  pickupProgression: boolean;
  /** Enable cookable DP2 v1.73 directional surface-normal bank-shot paint grenades. */
  cookableBankGrenades: boolean;
  /** CTF respawn delay in milliseconds. */
  ctfRespawnMs: number;
  /** Elimination round intermission delay in milliseconds. */
  elimIntermissionMs: number;
}

export const RULESET_PRESETS: Readonly<Record<RulesetId, Readonly<RulesetConfig>>> = Object.freeze({
  classic_dp2_golden: Object.freeze({
    ballSpeedMult: 1.0,
    ballGravity: 540,
    ballAddPlayerSpeed: 0.5,
    barrelCurveMult: 0.25,
    ballDragPerSec: 0,
    gunOverheat: false,
    co2ChangeDelayMs: 900,
    pickupProgression: true,
    cookableBankGrenades: true,
    ctfRespawnMs: 2000,
    elimIntermissionMs: 2200,
  }),
  q2_un_nerfed: Object.freeze({
    ballSpeedMult: 1.0,
    ballGravity: 540,
    ballAddPlayerSpeed: 0.0,
    barrelCurveMult: 0.0,
    ballDragPerSec: 0,
    gunOverheat: false,
    co2ChangeDelayMs: 650,
    pickupProgression: false,
    cookableBankGrenades: true,
    ctfRespawnMs: 1800,
    elimIntermissionMs: 1800,
  }),
  dp2_b48_museum: Object.freeze({
    ballSpeedMult: 0.95,
    ballGravity: 560,
    ballAddPlayerSpeed: 1.0,
    barrelCurveMult: 1.0,
    ballDragPerSec: 1.2,
    gunOverheat: true,
    co2ChangeDelayMs: 5000,
    pickupProgression: true,
    cookableBankGrenades: false,
    ctfRespawnMs: 2800,
    elimIntermissionMs: 3200,
  }),
});

export interface RoomSettings {
  /** Server-owned, present only in a public capture-the-flag room. */
  publicCtfRounds?: true;
  lagCompMode: LagCompMode;
  lagCompMaxMs: number;
  physicsPreset: PhysicsPresetId;
  ruleset: RulesetId;
  /** Enable authentic DP2 smoke grenades (default true when omitted). */
  smokeGrenadesEnabled?: boolean;
  /** Match score limit (0 or omitted = auto per mode: KOTH 60, TDM/Instagib 25, CTF/Elim/Duel/Siege/Pong 5). */
  scoreLimit?: number;
  /** Match time limit in seconds (omitted = 600s; 0 = unlimited). */
  timeLimitSec?: number;
  /** Bot skill preset (omitted = 'adaptive' via getEffectiveBotSkill). */
  botSkill?: BotSkillPreset;
}

export const DEFAULT_SMOKE_GRENADES_ENABLED = true;
export const DEFAULT_SCORE_LIMIT = 0;
export const DEFAULT_TIME_LIMIT_SEC = 600;
export const PUBLIC_ROOM_TIME_LIMIT_SEC = 360;
export const SCRIM_TIME_LIMIT_SEC = 600;

export const PUBLIC_CTF = Object.freeze({
  respawnMs: 10000,
  wipePoints: 1,
  heldFlagPoints: 3,
  capturePoints: 5,
  scoreLimit: 25,
});

// Calibrated by route length, unopposed flag returns and 4v4 capture pace.
// Midnight2, for example, has nearby bases separated by a long winding path.
const PUBLIC_TAG_TIERS: ReadonlyArray<readonly [number, readonly string[]]> = [
  [PUBLIC_CTF.respawnMs, [
    'blitz', 'builtin_speedball', 'icecap', 'icewar', 'madness', 'paintballmadness',
    'psychosity', 'siegecastle', 'totus', 'wararena',
  ]],
  [30_000, [
    'airtime', 'castle1', 'dsc', 'fort20', 'fortress', 'hillside', 'kalcastle', 'midnight',
    'midnight2', 'mirage', 'pbcup', 'pbcup_gladiator', 'propaint1', 'psychotic', 'shazam44', 'warhouse',
  ]],
  [45_000, [
    'encounter', 'freedom', 'italy', 'moonlit', 'pbcup_sassault', 'propaint2', 'sandtrap',
    'shazam33', 'ub_4cliff', 'ub_cliff',
  ]],
  [60_000, ['badlands', 'kaos', 'pbcup_2fort5']],
];

/** Public tags last until this deadline or the next round, whichever comes first. */
export function publicCtfRespawnMs(map: Pick<BspMapData, 'name' | 'bases' | 'flags'>): number {
  const name = map.name.toLowerCase();
  for (const [ms, maps] of PUBLIC_TAG_TIERS) if (maps.includes(name)) return ms;
  // Custom maps have no match data yet. Estimate from the playable distance
  // between a flag and an opposing base, ignoring distant skybox geometry.
  let run = 0;
  for (const flag of map.flags) {
    for (const base of map.bases) {
      if (base.team === flag.team) continue;
      const a = flag.origin, b = base.center;
      run = Math.max(run, Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]));
    }
  }
  return run <= 2200 ? PUBLIC_CTF.respawnMs : run <= 4400 ? 30_000 : run <= 6000 ? 45_000 : 60_000;
}

export const PUBLIC_SCORE_LIMITS: Readonly<Record<GameMode, number>> = Object.freeze({
  ctf: PUBLIC_CTF.scoreLimit,
  elim: 5,
  duel: 5,
  siege: 5,
  pong: 5,
  koth: 45,
  tdm: 20,
  instagib: 20,
});

export const DEFAULT_ROOM_SETTINGS: Readonly<RoomSettings> = Object.freeze({
  lagCompMode: 'off',
  lagCompMaxMs: 40,
  physicsPreset: 'q2_plus_arena',
  ruleset: 'classic_dp2_golden',
});

export function getPublicScoreLimit(mode: GameMode): number {
  return PUBLIC_SCORE_LIMITS[mode] ?? 5;
}

export function buildPublicRoomSettings(
  mode: GameMode,
  overrides?: Partial<RoomSettings> | null,
): RoomSettings {
  return normalizeRoomSettings({ ...overrides, publicCtfRounds: mode === 'ctf' ? true : undefined }, {
    ...DEFAULT_ROOM_SETTINGS,
    scoreLimit: getPublicScoreLimit(mode),
    timeLimitSec: PUBLIC_ROOM_TIME_LIMIT_SEC,
  });
}

export function buildScrimRoomSettings(
  mode: GameMode,
  overrides?: Partial<RoomSettings> | null,
): RoomSettings {
  void mode;
  return normalizeRoomSettings({ ...overrides, publicCtfRounds: undefined }, {
    ...DEFAULT_ROOM_SETTINGS,
    scoreLimit: DEFAULT_SCORE_LIMIT,
    timeLimitSec: SCRIM_TIME_LIMIT_SEC,
  });
}

export function getEffectiveSmokeGrenadesEnabled(settings?: Readonly<RoomSettings> | null): boolean {
  return settings?.smokeGrenadesEnabled !== false;
}

export function getEffectiveScoreLimit(
  mode: GameMode,
  settings?: Readonly<RoomSettings> | null,
): number {
  if (settings && typeof settings.scoreLimit === 'number' && Number.isFinite(settings.scoreLimit) && settings.scoreLimit > 0) {
    return Math.round(settings.scoreLimit);
  }
  if (mode === 'ctf' && settings?.publicCtfRounds) return PUBLIC_CTF.scoreLimit;
  if (mode === 'koth') return 60;
  if (mode === 'tdm' || mode === 'instagib') return 25;
  return 5;
}

export function getEffectiveTimeLimitSec(settings?: Readonly<RoomSettings> | null): number {
  if (settings && typeof settings.timeLimitSec === 'number' && Number.isFinite(settings.timeLimitSec)) {
    return Math.max(0, Math.round(settings.timeLimitSec));
  }
  return DEFAULT_TIME_LIMIT_SEC;
}

export function isBotSkillPreset(value: unknown): value is BotSkillPreset {
  return value === 'easy' || value === 'normal' || value === 'pro' || value === 'adaptive';
}

export function getEffectiveBotSkill(settings?: Readonly<RoomSettings> | null): BotSkillPreset {
  return settings && isBotSkillPreset(settings.botSkill) ? settings.botSkill : DEFAULT_BOT_SKILL;
}

function roundTuningFloat(value: number): number {
  return Math.round(value * 10000) / 10000;
}

export function resolveBotSkillTuning(
  preset: BotSkillPreset,
  adaptiveFactor = 0.5,
): BotSkillTuning {
  if (preset === 'easy' || preset === 'normal' || preset === 'pro') {
    return { ...BOT_SKILL_TUNING[preset] };
  }

  const f =
    typeof adaptiveFactor === 'number' && Number.isFinite(adaptiveFactor)
      ? Math.max(0, Math.min(1, adaptiveFactor))
      : 0.5;
  const from = f <= 0.5 ? BOT_SKILL_TUNING.easy : BOT_SKILL_TUNING.normal;
  const to = f <= 0.5 ? BOT_SKILL_TUNING.normal : BOT_SKILL_TUNING.pro;
  const t = f <= 0.5 ? f * 2 : (f - 0.5) * 2;

  return {
    reactionMs: Math.round(from.reactionMs + (to.reactionMs - from.reactionMs) * t),
    aimSpreadRad: roundTuningFloat(from.aimSpreadRad + (to.aimSpreadRad - from.aimSpreadRad) * t),
    leadFactor: roundTuningFloat(from.leadFactor + (to.leadFactor - from.leadFactor) * t),
    fireRateScale: roundTuningFloat(
      from.fireRateScale + (to.fireRateScale - from.fireRateScale) * t,
    ),
    strafeSkill: roundTuningFloat(from.strafeSkill + (to.strafeSkill - from.strafeSkill) * t),
    grenadeSkill: roundTuningFloat(from.grenadeSkill + (to.grenadeSkill - from.grenadeSkill) * t),
  };
}

export function isLagCompMode(value: unknown): value is LagCompMode {
  return value === 'off' || value === 'forward' || value === 'rewind';
}

export function isPhysicsPresetId(value: unknown): value is PhysicsPresetId {
  return value === 'q2_plus_arena' || value === 'dp2_b48' || value === 'pure_q2';
}

export function isRulesetId(value: unknown): value is RulesetId {
  return value === 'classic_dp2_golden' || value === 'q2_un_nerfed' || value === 'dp2_b48_museum';
}

export function normalizeRoomSettings(
  partial?: Partial<RoomSettings> | null,
  base: Readonly<RoomSettings> = DEFAULT_ROOM_SETTINGS,
): RoomSettings {
  const lagCompMode: LagCompMode =
    partial && isLagCompMode(partial.lagCompMode) ? partial.lagCompMode : base.lagCompMode;
  const rawMax =
    partial && typeof partial.lagCompMaxMs === 'number' && Number.isFinite(partial.lagCompMaxMs)
      ? partial.lagCompMaxMs
      : base.lagCompMaxMs;
  const lagCompMaxMs = Math.round(Math.max(0, Math.min(MAX_LAG_COMP_MS, rawMax)));
  const physicsPreset: PhysicsPresetId =
    partial && isPhysicsPresetId(partial.physicsPreset)
      ? partial.physicsPreset
      : base.physicsPreset;
  const ruleset: RulesetId =
    partial && isRulesetId(partial.ruleset) ? partial.ruleset : base.ruleset;

  const out: RoomSettings = {
    lagCompMode,
    lagCompMaxMs,
    physicsPreset,
    ruleset,
  };
  if (partial?.publicCtfRounds === true) out.publicCtfRounds = true;

  if (partial && typeof partial.smokeGrenadesEnabled === 'boolean') {
    out.smokeGrenadesEnabled = partial.smokeGrenadesEnabled;
  } else if (typeof base.smokeGrenadesEnabled === 'boolean') {
    out.smokeGrenadesEnabled = base.smokeGrenadesEnabled;
  }

  if (partial && typeof partial.scoreLimit === 'number' && Number.isFinite(partial.scoreLimit)) {
    out.scoreLimit = Math.round(Math.max(0, Math.min(200, partial.scoreLimit)));
  } else if (typeof base.scoreLimit === 'number' && Number.isFinite(base.scoreLimit)) {
    out.scoreLimit = Math.round(Math.max(0, Math.min(200, base.scoreLimit)));
  }

  if (partial && typeof partial.timeLimitSec === 'number' && Number.isFinite(partial.timeLimitSec)) {
    out.timeLimitSec = Math.round(Math.max(0, Math.min(3600, partial.timeLimitSec)));
  } else if (typeof base.timeLimitSec === 'number' && Number.isFinite(base.timeLimitSec)) {
    out.timeLimitSec = Math.round(Math.max(0, Math.min(3600, base.timeLimitSec)));
  }

  if (partial && isBotSkillPreset(partial.botSkill)) {
    out.botSkill = partial.botSkill;
  } else if (isBotSkillPreset(base.botSkill)) {
    out.botSkill = base.botSkill;
  }

  return out;
}
