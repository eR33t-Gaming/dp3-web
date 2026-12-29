import { describe, expect, it } from 'vitest';
import { Vec3, buildBuiltinSpeedballMap } from '../packages/bsp/src/index.js';
import {
  BARREL_PROFILES,
  BASE_ORTHOGONAL_CURVE_AMP,
  BarrelId,
  CURVE_ANGULAR_FREQ,
  CURVE_VERT_SCALE,
  GameMode,
  INSTAGIB_GRAVITY,
  INSTAGIB_SPEED,
  MARKER_PROFILES,
  MatchWorld,
  MarkerId,
  PaintballBallisticParams,
  PaintballStepParams,
  RULESET_IDS,
  RULESET_PRESETS,
  RulesetId,
  SIM_DT,
  computeLowCo2VelocityMult,
  computeOrthogonalCurveAccel,
  computePaintballBallistics,
  computePaintballLaunchVelocity,
  samplePaintballTrajectory,
  stepPaintballInPlace,
  stepPaintballInto,
  stepPaintballVelocityAndPosition,
} from '../packages/sim/src/index.js';
import {
  BASE_ORTHOGONAL_CURVE_AMP as WORLD_BASE_ORTHOGONAL_CURVE_AMP,
  INSTAGIB_GRAVITY as WORLD_INSTAGIB_GRAVITY,
  INSTAGIB_SPEED as WORLD_INSTAGIB_SPEED,
} from '../packages/sim/src/world.js';

const PARITY_TOLERANCE = 1e-6;
const ALL_MARKERS = Object.keys(MARKER_PROFILES) as MarkerId[];
const ALL_BARRELS = Object.keys(BARREL_PROFILES) as BarrelId[];

function vecMaxAbsDiff(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  return Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
}

function vecLen(v: readonly [number, number, number]): number {
  return Math.hypot(v[0], v[1], v[2]);
}

function vecDot(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function expectFiniteVec3(v: readonly [number, number, number], label = 'vec3'): void {
  expect(Number.isFinite(v[0]), `${label}[0] finite`).toBe(true);
  expect(Number.isFinite(v[1]), `${label}[1] finite`).toBe(true);
  expect(Number.isFinite(v[2]), `${label}[2] finite`).toBe(true);
}

interface ParityScenarioOpts {
  marker: MarkerId;
  barrel: BarrelId;
  ruleset: RulesetId;
  mode?: GameMode;
  co2Percent?: number;
  ticks?: number;
  yaw?: number;
  pitch?: number;
  shooterOrigin?: Vec3;
  shooterVel?: Vec3;
  shooterOnGround?: boolean;
  forwardInput?: number;
  rightInput?: number;
  priorShots?: number;
}

interface ParityResult {
  ticksVerified: number;
  maxOriginDriftStep: number;
  maxVelDriftStep: number;
  maxOriginDriftSample: number;
  maxVelDriftSample: number;
  launchSpeed: number;
  finalSpeed: number;
  ballistics: PaintballBallisticParams;
  initialOrigin: Vec3;
  initialVelocity: Vec3;
  finalOrigin: Vec3;
  finalVelocity: Vec3;
}

/**
 * Fires an authoritative paintball inside `MatchWorld` along an unobstructed speedball corridor
 * and compares every flight tick against BOTH `stepPaintballVelocityAndPosition` AND
 * `samplePaintballTrajectory`.
 */
function runMatchWorldParityScenario(opts: ParityScenarioOpts): ParityResult {
  const map = buildBuiltinSpeedballMap();
  const mode: GameMode = opts.mode ?? 'ctf';
  const ticks = opts.ticks ?? 24;
  const yaw = opts.yaw ?? 0;
  const pitch = opts.pitch ?? 0.2;

  const world = new MatchWorld('parity', 'Parity', map, mode, {
    ruleset: opts.ruleset,
    lagCompMode: 'off',
  });
  const shooter = world.addPlayer('p1', 'BallisticsQA', false, 1);
  if (mode !== 'instagib') {
    world.switchMarker(shooter, opts.marker);
  }
  shooter.barrel = opts.barrel;

  // Position on the completely unobstructed y=260 runway (no bunkers y in [240, 340], no ceiling)
  const origin: Vec3 = opts.shooterOrigin
    ? [opts.shooterOrigin[0], opts.shooterOrigin[1], opts.shooterOrigin[2]]
    : [-1160, 265, 24.05];
  shooter.pmove.origin = origin;
  shooter.pmove.velocity = opts.shooterVel
    ? [opts.shooterVel[0], opts.shooterVel[1], opts.shooterVel[2]]
    : [0, 0, 0];
  shooter.pmove.onGround = opts.shooterOnGround ?? true;

  if (opts.priorShots && opts.priorShots > 0) {
    shooter.shotSeq = opts.priorShots;
  }

  // Configure pre-shot CO2 percentage cleanly (co2Max defaults to 140 on 12oz bottle)
  const co2Pct = opts.co2Percent ?? 100;
  shooter.co2 = (co2Pct / 100) * shooter.co2Max;
  shooter.noAir = false;
  shooter.co2SwappingMs = 0;

  const preShotCo2 = shooter.co2;
  const preShotCo2Max = shooter.co2Max;
  const expectedShotSeq = shooter.shotSeq + 1;

  // Tick 1: apply fire input and step world (tryFireMarker spawns AND steps the ball once at ageSec=0)
  world.applyHumanInput('p1', {
    seq: 1,
    dtMs: 16,
    forward: opts.forwardInput ?? 0,
    right: opts.rightInput ?? 0,
    yaw,
    pitch,
    jump: false,
    crouch: false,
    fire: true,
  });

  const fireTickRes = world.step();
  expect(fireTickRes.tickShotEvents.length).toBe(1);
  expect(world.projectiles.length).toBe(1);

  const shotEv = fireTickRes.tickShotEvents[0];
  const worldProj = world.projectiles[0];

  // Read shooter velocity/onGround immediately after fire tick (identical to what tryFireMarker saw)
  const launchShooterVel: Vec3 = [
    shooter.pmove.velocity[0],
    shooter.pmove.velocity[1],
    shooter.pmove.velocity[2],
  ];
  const launchOnGround = shooter.pmove.onGround;

  // Compute shared ballistics from BOTH (co2, co2Max) AND co2Percent and assert they agree!
  const ballisticsFromRaw = computePaintballBallistics({
    marker: opts.marker,
    barrel: opts.barrel,
    ruleset: opts.ruleset,
    mode,
    co2: preShotCo2,
    co2Max: preShotCo2Max,
    shotSeq: expectedShotSeq,
  });
  const ballisticsFromPct = computePaintballBallistics({
    marker: opts.marker,
    barrel: opts.barrel,
    ruleset: RULESET_PRESETS[opts.ruleset],
    mode,
    co2Percent: co2Pct,
    shotSeq: expectedShotSeq,
  });

  expect(Math.abs(ballisticsFromRaw.speed - ballisticsFromPct.speed)).toBeLessThan(1e-9);
  expect(ballisticsFromRaw.gravity).toBe(ballisticsFromPct.gravity);
  expect(ballisticsFromRaw.dragPerSec).toBe(ballisticsFromPct.dragPerSec);
  expect(ballisticsFromRaw.addPlayerSpeed).toBe(ballisticsFromPct.addPlayerSpeed);
  expect(ballisticsFromRaw.curveAccelMag).toBe(ballisticsFromPct.curveAccelMag);
  expect(ballisticsFromRaw.curvePhase).toBe(ballisticsFromPct.curvePhase);
  expect(ballisticsFromRaw.curveDirH).toBe(ballisticsFromPct.curveDirH);
  expect(ballisticsFromRaw.curveDirV).toBe(ballisticsFromPct.curveDirV);

  const initialOrigin: Vec3 = [shotEv.origin[0], shotEv.origin[1], shotEv.origin[2]];
  const initialVelocity = computePaintballLaunchVelocity(
    shotEv.dir,
    launchShooterVel,
    ballisticsFromRaw.speed,
    ballisticsFromRaw.addPlayerSpeed,
    launchOnGround,
  );

  // Sample entire trajectory upfront with samplePaintballTrajectory
  const sampled = samplePaintballTrajectory(
    initialOrigin,
    initialVelocity,
    ballisticsFromRaw,
    ticks * SIM_DT,
    SIM_DT,
  );
  expect(sampled.length).toBe(ticks + 1);

  // Step client-side iteratively with stepPaintballVelocityAndPosition
  const stepOrigin: Vec3 = [initialOrigin[0], initialOrigin[1], initialOrigin[2]];
  const stepVel: Vec3 = [initialVelocity[0], initialVelocity[1], initialVelocity[2]];

  let maxOriginDriftStep = 0;
  let maxVelDriftStep = 0;
  let maxOriginDriftSample = 0;
  let maxVelDriftSample = 0;

  // Compare tick 1 (the fire tick)
  stepPaintballVelocityAndPosition(stepOrigin, stepVel, ballisticsFromRaw, SIM_DT, 0, stepOrigin, stepVel);
  maxOriginDriftStep = Math.max(maxOriginDriftStep, vecMaxAbsDiff(worldProj.origin, stepOrigin));
  maxVelDriftStep = Math.max(maxVelDriftStep, vecMaxAbsDiff(worldProj.velocity, stepVel));
  maxOriginDriftSample = Math.max(maxOriginDriftSample, vecMaxAbsDiff(worldProj.origin, sampled[1].origin));
  maxVelDriftSample = Math.max(maxVelDriftSample, vecMaxAbsDiff(worldProj.velocity, sampled[1].velocity));

  // Release fire button and compare ticks 2..ticks
  world.applyHumanInput('p1', {
    seq: 2,
    dtMs: 16,
    forward: 0,
    right: 0,
    yaw,
    pitch,
    jump: false,
    crouch: false,
    fire: false,
  });

  for (let t = 2; t <= ticks; t++) {
    world.step();
    expect(world.projectiles.length, `projectile stayed airborne at tick ${t}`).toBe(1);
    const proj = world.projectiles[0];
    const ageSecBeforeStep = (t - 1) * SIM_DT;

    stepPaintballVelocityAndPosition(
      stepOrigin,
      stepVel,
      ballisticsFromRaw,
      SIM_DT,
      ageSecBeforeStep,
      stepOrigin,
      stepVel,
    );

    const oStep = vecMaxAbsDiff(proj.origin, stepOrigin);
    const vStep = vecMaxAbsDiff(proj.velocity, stepVel);
    const oSample = vecMaxAbsDiff(proj.origin, sampled[t].origin);
    const vSample = vecMaxAbsDiff(proj.velocity, sampled[t].velocity);

    maxOriginDriftStep = Math.max(maxOriginDriftStep, oStep);
    maxVelDriftStep = Math.max(maxVelDriftStep, vStep);
    maxOriginDriftSample = Math.max(maxOriginDriftSample, oSample);
    maxVelDriftSample = Math.max(maxVelDriftSample, vSample);
  }

  expect(maxOriginDriftStep).toBeLessThan(PARITY_TOLERANCE);
  expect(maxVelDriftStep).toBeLessThan(PARITY_TOLERANCE);
  expect(maxOriginDriftSample).toBeLessThan(PARITY_TOLERANCE);
  expect(maxVelDriftSample).toBeLessThan(PARITY_TOLERANCE);

  const finalProj = world.projectiles[0];
  return {
    ticksVerified: ticks,
    maxOriginDriftStep,
    maxVelDriftStep,
    maxOriginDriftSample,
    maxVelDriftSample,
    launchSpeed: vecLen(initialVelocity),
    finalSpeed: vecLen(finalProj.velocity),
    ballistics: ballisticsFromRaw,
    initialOrigin,
    initialVelocity,
    finalOrigin: [finalProj.origin[0], finalProj.origin[1], finalProj.origin[2]],
    finalVelocity: [finalProj.velocity[0], finalProj.velocity[1], finalProj.velocity[2]],
  };
}

describe('Wave 5 Phase 1 — Shared Client/Server Ballistics Parity', () => {
  it('exports canonical ballistics constants identically from ballistics.ts and world.ts', () => {
    expect(BASE_ORTHOGONAL_CURVE_AMP).toBe(240);
    expect(INSTAGIB_SPEED).toBe(3200);
    expect(INSTAGIB_GRAVITY).toBe(120);
    expect(CURVE_ANGULAR_FREQ).toBe(7.5);
    expect(CURVE_VERT_SCALE).toBe(0.45);

    expect(WORLD_BASE_ORTHOGONAL_CURVE_AMP).toBe(BASE_ORTHOGONAL_CURVE_AMP);
    expect(WORLD_INSTAGIB_SPEED).toBe(INSTAGIB_SPEED);
    expect(WORLD_INSTAGIB_GRAVITY).toBe(INSTAGIB_GRAVITY);
  });

  it('maintains < 1e-6 origin & velocity parity with MatchWorld across ALL 8 markers x ALL 4 barrels (32 combos, 24 ticks @ 64Hz)', () => {
    expect(ALL_MARKERS.length).toBe(8);
    expect(ALL_BARRELS.length).toBe(4);

    let worstDrift = 0;

    for (const marker of ALL_MARKERS) {
      for (const barrel of ALL_BARRELS) {
        const res = runMatchWorldParityScenario({
          marker,
          barrel,
          ruleset: 'classic_dp2_golden',
          ticks: 24,
        });

        const prof = MARKER_PROFILES[marker];
        const bProf = BARREL_PROFILES[barrel];
        const rCfg = RULESET_PRESETS.classic_dp2_golden;

        expect(res.ballistics.speed).toBeCloseTo(
          prof.baseSpeed * bProf.speedMult * rCfg.ballSpeedMult,
          9,
        );
        expect(res.ballistics.gravity).toBeCloseTo(rCfg.ballGravity * bProf.gravityMult, 9);
        expect(res.ballistics.curveAccelMag).toBeCloseTo(
          BASE_ORTHOGONAL_CURVE_AMP * rCfg.barrelCurveMult * bProf.curveMult,
          9,
        );
        expect(res.launchSpeed).toBeCloseTo(res.ballistics.speed, 6);

        worstDrift = Math.max(
          worstDrift,
          res.maxOriginDriftStep,
          res.maxVelDriftStep,
          res.maxOriginDriftSample,
          res.maxVelDriftSample,
        );
      }
    }

    expect(worstDrift).toBeLessThan(PARITY_TOLERANCE);
  });

  it('matches MatchWorld low-CO2 velocity droop (< 15% CO2: 5% & 10% vs 100%) AND maintains < 1e-6 multi-tick trajectory parity', () => {
    const full = runMatchWorldParityScenario({
      marker: 'autococker',
      barrel: 'chrome',
      ruleset: 'classic_dp2_golden',
      co2Percent: 100,
      ticks: 24,
    });
    const atThreshold = runMatchWorldParityScenario({
      marker: 'autococker',
      barrel: 'chrome',
      ruleset: 'classic_dp2_golden',
      co2Percent: 15,
      ticks: 24,
    });
    const low10 = runMatchWorldParityScenario({
      marker: 'autococker',
      barrel: 'chrome',
      ruleset: 'classic_dp2_golden',
      co2Percent: 10,
      ticks: 24,
    });
    const low5 = runMatchWorldParityScenario({
      marker: 'autococker',
      barrel: 'chrome',
      ruleset: 'classic_dp2_golden',
      co2Percent: 5,
      ticks: 24,
    });

    // Exact low-CO2 droop multiplier checks: >=15% -> 1.0, 10% -> 0.94, 5% -> 0.88
    expect(full.ballistics.co2VelMult).toBe(1.0);
    expect(atThreshold.ballistics.co2VelMult).toBe(1.0);
    expect(low10.ballistics.co2VelMult).toBeCloseTo(computeLowCo2VelocityMult(10), 12);
    expect(low10.ballistics.co2VelMult).toBeCloseTo(0.94, 12);
    expect(low5.ballistics.co2VelMult).toBeCloseTo(computeLowCo2VelocityMult(5), 12);
    expect(low5.ballistics.co2VelMult).toBeCloseTo(0.88, 12);

    // Measured MatchWorld launch velocity scales proportionally to co2VelMult
    expect(atThreshold.launchSpeed / full.launchSpeed).toBeCloseTo(1.0, 9);
    expect(low10.launchSpeed / full.launchSpeed).toBeCloseTo(0.94, 9);
    expect(low5.launchSpeed / full.launchSpeed).toBeCloseTo(0.88, 9);

    // Lower CO2 travels noticeably shorter distance over 24 ticks and drops lower
    expect(low10.finalOrigin[0]).toBeLessThan(full.finalOrigin[0] - 40);
    expect(low5.finalOrigin[0]).toBeLessThan(low10.finalOrigin[0] - 40);

    // Also verify low CO2 under dp2_b48_museum (drag + full curve + low CO2 combined)
    const museumLow5 = runMatchWorldParityScenario({
      marker: 'automag',
      barrel: 'none',
      ruleset: 'dp2_b48_museum',
      co2Percent: 5,
      ticks: 24,
    });
    expect(museumLow5.ballistics.co2VelMult).toBeCloseTo(0.88, 12);
    expect(museumLow5.maxOriginDriftStep).toBeLessThan(PARITY_TOLERANCE);
    expect(museumLow5.maxVelDriftSample).toBeLessThan(PARITY_TOLERANCE);
  });

  it('maintains < 1e-6 parity across ALL 3 rulesets with moving shooter velocity inheritance, curve, drag, and multi-shot shotSeq progression', () => {
    expect(RULESET_IDS).toEqual(['classic_dp2_golden', 'q2_un_nerfed', 'dp2_b48_museum']);

    const resultsByRuleset: Record<RulesetId, ParityResult> = {} as Record<RulesetId, ParityResult>;

    for (const ruleset of RULESET_IDS) {
      // 1. Moving grounded shooter running forward + strafing right with residual downward vz (<0 clamped onGround)
      const movingGrounded = runMatchWorldParityScenario({
        marker: 'carbine',
        barrel: 'none', // max curveMult = 1.0 so curve behavior is fully exercised
        ruleset,
        ticks: 26,
        shooterVel: [260, -195, -45],
        shooterOnGround: true,
        forwardInput: 1,
        rightInput: 1,
        yaw: 0.04,
        pitch: 0.22,
      });
      resultsByRuleset[ruleset] = movingGrounded;

      // 2. Airborne falling shooter (onGround = false, vz < 0 must NOT be clamped!)
      const movingAirborne = runMatchWorldParityScenario({
        marker: 'vm68',
        barrel: 'brass',
        ruleset,
        ticks: 24,
        shooterOrigin: [-1140, 265, 160],
        shooterVel: [220, 140, -180],
        shooterOnGround: false,
        forwardInput: 1,
        rightInput: -1,
        yaw: -0.03,
        pitch: 0.25,
      });
      expect(movingAirborne.maxOriginDriftStep).toBeLessThan(PARITY_TOLERANCE);
      expect(movingAirborne.maxVelDriftSample).toBeLessThan(PARITY_TOLERANCE);

      // 3. Multi-shot shotSeq progression (exercises curvePhase mod 7 and alternating curveDirH / curveDirV)
      for (const priorShots of [0, 1, 2, 3, 6, 13]) {
        const seqRes = runMatchWorldParityScenario({
          marker: 'spyder',
          barrel: 'none',
          ruleset,
          ticks: 22,
          priorShots,
        });
        expect(seqRes.maxOriginDriftStep).toBeLessThan(PARITY_TOLERANCE);
        expect(seqRes.maxVelDriftSample).toBeLessThan(PARITY_TOLERANCE);
      }
    }

    // Verify exact per-ruleset physical characteristics:
    // classic_dp2_golden: mild curve (0.25 * 240 = 60), 0.5 player vel inheritance, 0 drag
    expect(resultsByRuleset.classic_dp2_golden.ballistics.addPlayerSpeed).toBe(0.5);
    expect(resultsByRuleset.classic_dp2_golden.ballistics.curveAccelMag).toBe(60);
    expect(resultsByRuleset.classic_dp2_golden.ballistics.dragPerSec).toBe(0);

    // q2_un_nerfed: zero curve, 0 player vel inheritance, 0 drag
    expect(resultsByRuleset.q2_un_nerfed.ballistics.addPlayerSpeed).toBe(0);
    expect(resultsByRuleset.q2_un_nerfed.ballistics.curveAccelMag).toBe(0);
    expect(resultsByRuleset.q2_un_nerfed.ballistics.dragPerSec).toBe(0);

    // dp2_b48_museum: full curve (1.0 * 240 = 240), 1.0 player vel inheritance, 1.2/s exponential air drag
    expect(resultsByRuleset.dp2_b48_museum.ballistics.addPlayerSpeed).toBe(1.0);
    expect(resultsByRuleset.dp2_b48_museum.ballistics.curveAccelMag).toBe(240);
    expect(resultsByRuleset.dp2_b48_museum.ballistics.dragPerSec).toBe(1.2);
    // Exponential drag noticeably decelerates the paintball over 26 ticks (~0.406s -> exp(-1.2 * 0.406) ~= 0.614)
    expect(resultsByRuleset.dp2_b48_museum.finalSpeed).toBeLessThan(
      resultsByRuleset.dp2_b48_museum.launchSpeed * 0.7,
    );
    // Zero-drag q2_un_nerfed preserves horizontal velocity while museum decays
    expect(resultsByRuleset.q2_un_nerfed.finalSpeed).toBeGreaterThan(
      resultsByRuleset.dp2_b48_museum.finalSpeed * 1.4,
    );
  });

  it('enforces exact instagib ballistics (3200 u/s, gravity 120, 0 drag, 0 curve, 0 vel inheritance) and < 1e-6 parity with MatchWorld', () => {
    // Even under dp2_b48_museum + stock barrel + moving shooter + 5% CO2, instagib overrides all to pure laser params
    const insta = runMatchWorldParityScenario({
      marker: 'automag',
      barrel: 'none',
      ruleset: 'dp2_b48_museum',
      mode: 'instagib',
      co2Percent: 5,
      ticks: 24,
      shooterVel: [300, -240, 120],
      shooterOnGround: false,
      forwardInput: 1,
      rightInput: 1,
      yaw: 0,
      pitch: 0.16,
    });

    expect(insta.ballistics.speed).toBe(INSTAGIB_SPEED);
    expect(insta.ballistics.speed).toBe(3200);
    expect(insta.ballistics.gravity).toBe(INSTAGIB_GRAVITY);
    expect(insta.ballistics.gravity).toBe(120);
    expect(insta.ballistics.dragPerSec).toBe(0);
    expect(insta.ballistics.curveAccelMag).toBe(0);
    expect(insta.ballistics.addPlayerSpeed).toBe(0);
    expect(insta.ballistics.co2VelMult).toBe(1.0);

    // Zero player velocity inheritance: launch speed magnitude is strictly 3200 u/s despite moving shooter
    expect(Math.abs(insta.launchSpeed - INSTAGIB_SPEED)).toBeLessThan(1e-6);
    // Exact gravity-only vertical velocity delta over 24 ticks: dvz === -120 * (24 / 64) = -45 u/s
    expect(insta.finalVelocity[2] - insta.initialVelocity[2]).toBeCloseTo(
      -INSTAGIB_GRAVITY * 24 * SIM_DT,
      9,
    );
    // Zero horizontal drag/curve: vx and vy remain bit-exact to launch
    expect(Math.abs(insta.finalVelocity[0] - insta.initialVelocity[0])).toBeLessThan(1e-9);
    expect(Math.abs(insta.finalVelocity[1] - insta.initialVelocity[1])).toBeLessThan(1e-9);
    expect(insta.maxOriginDriftStep).toBeLessThan(PARITY_TOLERANCE);
    expect(insta.maxVelDriftSample).toBeLessThan(PARITY_TOLERANCE);
  });
});

describe('Wave 5 Phase 1 — Zero-GC In-Place Aliasing, Spread Rotation & Orthogonality', () => {
  it('produces bit-identical (0 drift) results when aliasing outOrigin===origin and outVel===vel across multi-tick stepped flight', () => {
    const params = computePaintballBallistics({
      marker: 'autococker',
      barrel: 'none',
      ruleset: 'dp2_b48_museum',
      mode: 'ctf',
      co2Percent: 10,
      shotSeq: 5,
    });

    // Separate-buffer reference loop
    let refOrigin: Vec3 = [-500, 125, 68];
    let refVel: Vec3 = [1850, -640, 310];

    // In-place aliased stepPaintballVelocityAndPosition loop
    const aliasOrigin: Vec3 = [-500, 125, 68];
    const aliasVel: Vec3 = [1850, -640, 310];

    // In-place stepPaintballInPlace loop
    const inPlaceOrigin: Vec3 = [-500, 125, 68];
    const inPlaceVel: Vec3 = [1850, -640, 310];

    // Direct stepPaintballInto aliased loop
    const intoOrigin: Vec3 = [-500, 125, 68];
    const intoVel: Vec3 = [1850, -640, 310];

    for (let t = 0; t < 32; t++) {
      const ageSec = t * SIM_DT;

      const freshOutOrigin: Vec3 = [0, 0, 0];
      const freshOutVel: Vec3 = [0, 0, 0];
      const refRes = stepPaintballVelocityAndPosition(
        refOrigin,
        refVel,
        params,
        SIM_DT,
        ageSec,
        freshOutOrigin,
        freshOutVel,
      );
      refOrigin = refRes.origin;
      refVel = refRes.velocity;

      const aliasRes = stepPaintballVelocityAndPosition(
        aliasOrigin,
        aliasVel,
        params,
        SIM_DT,
        ageSec,
        aliasOrigin,
        aliasVel,
      );
      expect(aliasRes.origin).toBe(aliasOrigin);
      expect(aliasRes.velocity).toBe(aliasVel);

      stepPaintballInPlace(inPlaceOrigin, inPlaceVel, params, SIM_DT, ageSec);
      stepPaintballInto(intoOrigin, intoVel, params, SIM_DT, ageSec, intoOrigin, intoVel);

      expect(vecMaxAbsDiff(aliasOrigin, refOrigin)).toBe(0);
      expect(vecMaxAbsDiff(aliasVel, refVel)).toBe(0);
      expect(vecMaxAbsDiff(inPlaceOrigin, refOrigin)).toBe(0);
      expect(vecMaxAbsDiff(inPlaceVel, refVel)).toBe(0);
      expect(vecMaxAbsDiff(intoOrigin, refOrigin)).toBe(0);
      expect(vecMaxAbsDiff(intoVel, refVel)).toBe(0);
    }

    // Aliasing checks for computePaintballLaunchVelocity & computeOrthogonalCurveAccel
    const fwd: Vec3 = [0.6, -0.7, 0.3872983346];
    const pVel: Vec3 = [180, -90, 45];
    const refLaunch = computePaintballLaunchVelocity(fwd, pVel, 2500, 0.5, false, 0.04, -0.02);

    const aliasFwd: Vec3 = [fwd[0], fwd[1], fwd[2]];
    const retAliasFwd = computePaintballLaunchVelocity(aliasFwd, pVel, 2500, 0.5, false, 0.04, -0.02, aliasFwd);
    expect(retAliasFwd).toBe(aliasFwd);
    expect(vecMaxAbsDiff(aliasFwd, refLaunch)).toBe(0);

    const aliasPVel: Vec3 = [pVel[0], pVel[1], pVel[2]];
    const retAliasPVel = computePaintballLaunchVelocity(fwd, aliasPVel, 2500, 0.5, false, 0.04, -0.02, aliasPVel);
    expect(retAliasPVel).toBe(aliasPVel);
    expect(vecMaxAbsDiff(aliasPVel, refLaunch)).toBe(0);

    const velIn: Vec3 = [1400, -850, 420];
    const refAccel = computeOrthogonalCurveAccel(velIn, 1.7, 240, -1, 1);
    const aliasCurveVel: Vec3 = [velIn[0], velIn[1], velIn[2]];
    const retCurve = computeOrthogonalCurveAccel(aliasCurveVel, 1.7, 240, -1, 1, aliasCurveVel);
    expect(retCurve).toBe(aliasCurveVel);
    expect(vecMaxAbsDiff(aliasCurveVel, refAccel)).toBe(0);
  });

  it('rotates launch direction cleanly with spreadYawRad / spreadPitchRad while preserving exact speed magnitude (< 1e-6)', () => {
    const speed = 2650;
    const baseForwards: Vec3[] = [
      [1, 0, 0],
      [0, 1, 0],
      [-1, -1, 0.5],
      [Math.cos((89 * Math.PI) / 180), 0, Math.sin((89 * Math.PI) / 180)],
      [0, Math.cos((-89 * Math.PI) / 180), Math.sin((-89 * Math.PI) / 180)],
      [0, 0, 1],
      [0, 0, -1],
    ];
    const spreads: [number, number][] = [
      [0.05, 0],
      [-0.08, 0],
      [0, 0.06],
      [0, -0.07],
      [0.05, -0.04],
      [-0.12, 0.09],
    ];

    for (const fwd of baseForwards) {
      const fLen = vecLen(fwd);
      const unitFwd: Vec3 = [fwd[0] / fLen, fwd[1] / fLen, fwd[2] / fLen];

      for (const [sy, sp] of spreads) {
        const vel = computePaintballLaunchVelocity(fwd, null, speed, 0, false, sy, sp);
        expectFiniteVec3(vel, `spread(${sy},${sp})`);

        const mag = vecLen(vel);
        expect(Math.abs(mag - speed)).toBeLessThan(PARITY_TOLERANCE);

        // Expected angular deflection from base forward: cos(theta) = cos(sp) * cos(sy)
        const expectedCosAngle = Math.cos(sp) * Math.cos(sy);
        const actualCosAngle = vecDot(vel, unitFwd) / mag;
        expect(Math.abs(actualCosAngle - expectedCosAngle)).toBeLessThan(1e-9);
      }
    }

    // Verify cardinal sign convention on forward=[1,0,0]: right=[0,-1,0], up=[0,0,1]
    const yawPos = computePaintballLaunchVelocity([1, 0, 0], null, speed, 0, false, 0.1, 0);
    expect(yawPos[1]).toBeLessThan(0);
    expect(Math.abs(yawPos[2])).toBeLessThan(1e-12);
    const pitchPos = computePaintballLaunchVelocity([1, 0, 0], null, speed, 0, false, 0, 0.1);
    expect(pitchPos[2]).toBeGreaterThan(0);
    expect(Math.abs(pitchPos[1])).toBeLessThan(1e-12);
  });

  it('keeps computeOrthogonalCurveAccel strictly orthogonal to vel (dot === 0 within 1e-9) across arbitrary 3D orientations and extreme pitches', () => {
    const speed = 2400;
    const pitchesDeg = [-90, -89.999, -89.99, -89, -60, -30, 0, 30, 60, 89, 89.99, 89.999, 90];
    const yawsDeg = [0, 37, 90, 143, 180, -127, -90, -23];
    const phases = [0, 0.7, Math.PI / 2, 2.3, Math.PI, 4.9];

    let maxAbsDot = 0;
    let maxNormalizedDot = 0;

    for (const pitchDeg of pitchesDeg) {
      const pitchRad = (pitchDeg * Math.PI) / 180;
      for (const yawDeg of yawsDeg) {
        const yawRad = (yawDeg * Math.PI) / 180;
        const cp = Math.cos(pitchRad);
        const vel: Vec3 =
          pitchDeg === 90
            ? [0, 0, speed]
            : pitchDeg === -90
              ? [0, 0, -speed]
              : [cp * Math.cos(yawRad) * speed, cp * Math.sin(yawRad) * speed, Math.sin(pitchRad) * speed];

        for (const phase of phases) {
          for (const dirH of [1, -1] as const) {
            for (const dirV of [1, -1] as const) {
              const accel = computeOrthogonalCurveAccel(vel, phase, BASE_ORTHOGONAL_CURVE_AMP, dirH, dirV);
              expectFiniteVec3(accel, `curve(${pitchDeg},${yawDeg},${phase})`);

              const expectedMag = Math.hypot(
                Math.cos(phase) * BASE_ORTHOGONAL_CURVE_AMP,
                Math.sin(phase) * BASE_ORTHOGONAL_CURVE_AMP * CURVE_VERT_SCALE,
              );
              const actualMag = vecLen(accel);
              expect(Math.abs(actualMag - expectedMag)).toBeLessThan(1e-9);

              const dot = Math.abs(vecDot(accel, vel));
              maxAbsDot = Math.max(maxAbsDot, dot);
              if (actualMag > 0) {
                maxNormalizedDot = Math.max(maxNormalizedDot, dot / (actualMag * speed));
              }
            }
          }
        }
      }
    }

    expect(maxAbsDot).toBeLessThan(1e-9);
    expect(maxNormalizedDot).toBeLessThan(1e-12);
  });
});

describe('Wave 5 Phase 1 — Edge-Case Zero-NaN Safety', () => {
  it('handles dtSec = 0, negative dtSec, NaN dtSec, and Infinity dtSec without NaN or state corruption', () => {
    const params: PaintballStepParams = {
      gravity: 540,
      dragPerSec: 1.2,
      curveAccelMag: 240,
      curvePhase: 1.8,
      curveDirH: -1,
      curveDirV: 1,
    };
    const origin: Vec3 = [12, -34, 56];
    const vel: Vec3 = [1200, -400, 150];

    for (const badDt of [0, -0.015625, -10, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const res = stepPaintballVelocityAndPosition(origin, vel, params, badDt, 0.25);
      expectFiniteVec3(res.origin, `origin(dt=${badDt})`);
      expectFiniteVec3(res.velocity, `vel(dt=${badDt})`);
      expect(res.origin).toEqual(origin);
      expect(res.velocity).toEqual(vel);
    }

    // Also non-finite origin/velocity/params/ageSec never produce NaN
    const dirtyRes = stepPaintballVelocityAndPosition(
      [Number.NaN, Number.POSITIVE_INFINITY, 10],
      [Number.NaN, -Number.POSITIVE_INFINITY, 50],
      {
        gravity: Number.NaN,
        dragPerSec: Number.NaN,
        curveAccelMag: Number.NaN,
        curvePhase: Number.NaN,
        curveDirH: Number.NaN,
        curveDirV: Number.NaN,
      },
      SIM_DT,
      Number.NaN,
    );
    expectFiniteVec3(dirtyRes.origin, 'dirtyOrigin');
    expectFiniteVec3(dirtyRes.velocity, 'dirtyVel');
  });

  it('handles co2 = 0, co2Percent = 0, co2Max = 0, negative/NaN CO2, and negative/NaN shotSeq with zero NaN', () => {
    const cases = [
      { co2: 0, co2Max: 0, expectedMult: 0.82 },
      { co2: 0, co2Max: 140, expectedMult: 0.82 },
      { co2: 10, co2Max: 0, expectedMult: 1.0 },
      { co2Percent: 0, expectedMult: 0.82 },
      { co2Percent: -25, expectedMult: 0.82 },
      { co2Percent: 250, expectedMult: 1.0 },
      { co2Percent: Number.NaN, expectedMult: 1.0 },
      { co2: Number.NaN, co2Max: 140, expectedMult: 0.82 },
      { co2: 140, co2Max: Number.NaN, expectedMult: 1.0 },
    ];

    for (const c of cases) {
      const p = computePaintballBallistics({
        marker: 'autococker',
        barrel: 'chrome',
        ruleset: 'classic_dp2_golden',
        mode: 'ctf',
        co2: c.co2,
        co2Max: c.co2Max,
        co2Percent: c.co2Percent,
      });
      expect(Number.isFinite(p.speed)).toBe(true);
      expect(Number.isFinite(p.gravity)).toBe(true);
      expect(Number.isFinite(p.dragPerSec)).toBe(true);
      expect(Number.isFinite(p.curveAccelMag)).toBe(true);
      expect(p.co2VelMult).toBeCloseTo(c.expectedMult, 12);
    }

    for (const badSeq of [-1, -7, -15, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const p = computePaintballBallistics({
        marker: 'pgp',
        barrel: 'none',
        ruleset: 'dp2_b48_museum',
        mode: 'ctf',
        shotSeq: badSeq,
      });
      expect(Number.isFinite(p.curvePhase)).toBe(true);
      expect(p.curvePhase).toBeGreaterThanOrEqual(0);
      expect(p.curvePhase).toBeLessThan(7 * 0.9);
      expect(p.curveDirH === 1 || p.curveDirH === -1).toBe(true);
      expect(p.curveDirV === 1 || p.curveDirV === -1).toBe(true);
    }
  });

  it('handles zero velocity [0,0,0], sub-unit velocity [0.1,0,0], and non-finite velocity safely with zero NaN', () => {
    const lowVels: Vec3[] = [
      [0, 0, 0],
      [0.1, 0, 0],
      [0, -0.5, 0.5],
      [1, 0, 0],
      [Number.NaN, 100, 0],
      [Number.POSITIVE_INFINITY, 0, 0],
    ];
    const params: PaintballStepParams = {
      gravity: 540,
      dragPerSec: 1.2,
      curveAccelMag: 240,
      curvePhase: 0.9,
      curveDirH: 1,
      curveDirV: -1,
    };

    for (const vel of lowVels) {
      const accel = computeOrthogonalCurveAccel(vel, 0.9, 240, 1, -1);
      expectFiniteVec3(accel, `curveAccel(${vel.join(',')})`);
      expect(accel).toEqual([0, 0, 0]);

      const stepped = stepPaintballVelocityAndPosition([0, 0, 100], vel, params, SIM_DT, 0.1);
      expectFiniteVec3(stepped.origin, `stepOrigin(${vel.join(',')})`);
      expectFiniteVec3(stepped.velocity, `stepVel(${vel.join(',')})`);
    }
  });

  it('handles extreme pitches (+89°, -89°, +90°, -90°) and degenerate forward vectors without NaN', () => {
    const deg = (d: number) => (d * Math.PI) / 180;
    const extremeForwards: Vec3[] = [
      [Math.cos(deg(89)), 0, Math.sin(deg(89))],
      [Math.cos(deg(-89)), 0, Math.sin(deg(-89))],
      [0, 0, 1],
      [0, 0, -1],
      [1e-6, -1e-6, 1],
      [1e-6, 1e-6, -1],
      [0, 0, 0],
      [Number.NaN, 0, 1],
      [Number.POSITIVE_INFINITY, 0, 0],
    ];

    const params = computePaintballBallistics({
      marker: 'carbine',
      barrel: 'none',
      ruleset: 'dp2_b48_museum',
      mode: 'ctf',
      shotSeq: 3,
    });

    for (const fwd of extremeForwards) {
      const launch = computePaintballLaunchVelocity(fwd, [100, -50, -30], params.speed, 1.0, true, 0.03, -0.02);
      expectFiniteVec3(launch, `launch(${fwd.join(',')})`);
      expect(vecLen(launch)).toBeGreaterThan(0);

      const accel = computeOrthogonalCurveAccel(launch, 1.2, params.curveAccelMag, 1, -1);
      expectFiniteVec3(accel, `accel(${fwd.join(',')})`);
      expect(Math.abs(vecDot(accel, launch))).toBeLessThan(1e-9);

      const traj = samplePaintballTrajectory([0, 0, 200], launch, params, 20 * SIM_DT, SIM_DT);
      expect(traj.length).toBe(21);
      for (const s of traj) {
        expectFiniteVec3(s.origin, 'traj.origin');
        expectFiniteVec3(s.velocity, 'traj.velocity');
        expect(Number.isFinite(s.ageSec)).toBe(true);
      }
    }
  });

  it('validates samplePaintballTrajectory with totalSec = 0, non-divisible totalSec, initialAgeSec, and invalid stepDt', () => {
    const params = computePaintballBallistics({
      marker: 'autococker',
      barrel: 'brass',
      ruleset: 'dp2_b48_museum',
      mode: 'ctf',
      shotSeq: 2,
    });
    const startOrigin: Vec3 = [10, 20, 30];
    const startVel: Vec3 = [2000, -300, 400];

    // 1. totalSec <= 0 or non-finite returns only the initial state
    for (const badTotal of [0, -0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const res = samplePaintballTrajectory(startOrigin, startVel, params, badTotal, SIM_DT, 0.25);
      expect(res.length).toBe(1);
      expect(res[0].origin).toEqual(startOrigin);
      expect(res[0].velocity).toEqual(startVel);
      expect(res[0].ageSec).toBe(0.25);
    }

    // 2. Non-divisible totalSec = 0.1s at stepDt = 1/64 (6 full steps of 0.015625 + 1 remainder step of 0.00625)
    const nonDiv = samplePaintballTrajectory(startOrigin, startVel, params, 0.1, SIM_DT, 0);
    expect(nonDiv.length).toBe(8); // index 0 + 6 full steps + 1 remainder step
    expect(nonDiv[nonDiv.length - 1].ageSec).toBeCloseTo(0.1, 12);

    // Manually reproduce 6 full steps + 1 remainder step and assert exact 0 drift!
    const manualO: Vec3 = [startOrigin[0], startOrigin[1], startOrigin[2]];
    const manualV: Vec3 = [startVel[0], startVel[1], startVel[2]];
    let manualAge = 0;
    for (let i = 0; i < 6; i++) {
      stepPaintballInPlace(manualO, manualV, params, SIM_DT, manualAge);
      manualAge += SIM_DT;
    }
    const remDt = 0.1 - manualAge;
    expect(remDt).toBeCloseTo(0.00625, 12);
    stepPaintballInPlace(manualO, manualV, params, remDt, manualAge);

    expect(vecMaxAbsDiff(nonDiv[nonDiv.length - 1].origin, manualO)).toBeLessThan(1e-12);
    expect(vecMaxAbsDiff(nonDiv[nonDiv.length - 1].velocity, manualV)).toBeLessThan(1e-12);

    // 3. Invalid stepDt (0, negative, NaN, Infinity) falls back cleanly to 1/64
    const refDefault = samplePaintballTrajectory(startOrigin, startVel, params, 8 * SIM_DT, SIM_DT);
    for (const badStepDt of [0, -0.01, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const res = samplePaintballTrajectory(startOrigin, startVel, params, 8 * SIM_DT, badStepDt);
      expect(res.length).toBe(refDefault.length);
      expect(vecMaxAbsDiff(res[res.length - 1].origin, refDefault[refDefault.length - 1].origin)).toBe(0);
      expect(vecMaxAbsDiff(res[res.length - 1].velocity, refDefault[refDefault.length - 1].velocity)).toBe(0);
    }

    // 4. Non-zero initialAgeSec continuation matches full trajectory from 0 identically
    const full20 = samplePaintballTrajectory(startOrigin, startVel, params, 20 * SIM_DT, SIM_DT, 0);
    const mid = full20[8];
    const cont12 = samplePaintballTrajectory(mid.origin, mid.velocity, params, 12 * SIM_DT, SIM_DT, mid.ageSec);
    expect(cont12.length).toBe(13);
    expect(vecMaxAbsDiff(cont12[12].origin, full20[20].origin)).toBeLessThan(1e-12);
    expect(vecMaxAbsDiff(cont12[12].velocity, full20[20].velocity)).toBeLessThan(1e-12);
  });
});
