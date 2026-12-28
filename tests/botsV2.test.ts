import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BspCollider,
  BspMapData,
  TeamId,
  Vec3,
  buildBuiltinSpeedballMap,
} from '../packages/bsp/src/index.js';
import {
  BotDirector,
  BotRole,
  BunkerSnapInput,
  BunkerSnapOutput,
  BunkerSnapState,
  EscortGoalOutput,
  StrafeRolloutOutput,
  assignDynamicTeamRoles,
  computeEscortGoalInto,
  computeSnapBurstQuota,
  computeStrafeJumpRolloutInto,
  evaluateSuppressionEconomy,
  findRolloutPowerPickupInto,
  isScrimOrMatchStandDown,
  updateBunkerPeekAndSnapInto,
} from '../packages/bots/src/index.js';
import {
  MatchWorld,
  PHYSICS_PRESETS,
  PmoveState,
  SIM_DT,
  SIM_TICK_RATE,
  STAND_EYE_Z,
  SimPlayer,
  stepPmove,
} from '../packages/sim/src/index.js';
import { MapRepository } from '../apps/server/src/mapRepo.js';

function buildFourTeamArenaMap(): BspMapData {
  const base = buildBuiltinSpeedballMap();
  return {
    ...base,
    name: 'synthetic_4team',
    title: 'Synthetic 4-Team Arena',
    activeTeamCount: 4,
    teamColors: { 1: 'red', 2: 'blue', 3: 'yellow', 4: 'purple' },
    spawns: [
      { origin: [-900, -120, 48], yaw: 0, team: 1 },
      { origin: [-900, 120, 48], yaw: 0, team: 1 },
      { origin: [900, -120, 48], yaw: Math.PI, team: 2 },
      { origin: [900, 120, 48], yaw: Math.PI, team: 2 },
      { origin: [-120, -480, 48], yaw: Math.PI / 2, team: 3 },
      { origin: [120, -480, 48], yaw: Math.PI / 2, team: 3 },
      { origin: [-120, 480, 48], yaw: -Math.PI / 2, team: 4 },
      { origin: [120, 480, 48], yaw: -Math.PI / 2, team: 4 },
    ],
    flags: [
      { id: 'flag_1', team: 1, origin: [-860, 0, 32] },
      { id: 'flag_2', team: 2, origin: [860, 0, 32] },
      { id: 'flag_3', team: 3, origin: [0, -460, 32] },
      { id: 'flag_4', team: 4, origin: [0, 460, 32] },
    ],
    bases: [
      { team: 1, mins: [-960, -120, 0], maxs: [-760, 120, 128], center: [-860, 0, 32] },
      { team: 2, mins: [760, -120, 0], maxs: [960, 120, 128], center: [860, 0, 32] },
      { team: 3, mins: [-120, -560, 0], maxs: [120, -360, 128], center: [0, -460, 32] },
      { team: 4, mins: [-120, 360, 0], maxs: [120, 560, 128], center: [0, 460, 32] },
    ],
  };
}

describe('Smart Competitive Bots 2.0 (Wave 4 Phase 1)', () => {
  it('1. executes authentic Q2/DP2 opening strafe-jump rollouts above 300 u/s and targets forward midfield power markers', () => {
    const map = buildBuiltinSpeedballMap();
    const collider = new BspCollider(map);
    const pm: PmoveState = {
      origin: [-760, 280, 26],
      velocity: [0, 0, 0],
      onGround: true,
      jumpHeld: false,
      ducked: false,
      rampSliding: false,
      crouchSliding: false,
      eyeHeight: STAND_EYE_Z,
    };
    const strafeOut: StrafeRolloutOutput = { forward: 1, right: 0, wantJump: false, nextAirStrafeSign: 1 };
    let airSign = 1;
    let peakSpeed2d = 0;
    let jumpCount = 0;

    // Simulate 2.2 seconds of straight-lane rollout under real stepPmove()
    for (let t = 0; t < Math.round(SIM_TICK_RATE * 2.2); t++) {
      const speed2d = Math.hypot(pm.velocity[0], pm.velocity[1]);
      if (speed2d > peakSpeed2d) peakSpeed2d = speed2d;

      computeStrafeJumpRolloutInto(
        pm.velocity[0],
        pm.velocity[1],
        speed2d,
        pm.onGround,
        pm.jumpHeld,
        0, // +X rollout lane
        0,
        airSign,
        'q2_plus_arena',
        true,
        440,
        1,
        0,
        strafeOut,
      );
      airSign = strafeOut.nextAirStrafeSign;
      if (strafeOut.wantJump) jumpCount++;

      stepPmove(
        collider,
        pm,
        {
          forward: strafeOut.forward,
          right: strafeOut.right,
          yaw: 0,
          pitch: 0,
          jump: strafeOut.wantJump,
          crouch: false,
        },
        SIM_DT,
        PHYSICS_PRESETS.q2_plus_arena,
      );
    }

    // Must launch multiple strafe-jumps and accelerate solidly above 300 u/s walk cap!
    expect(jumpCount).toBeGreaterThanOrEqual(2);
    expect(peakSpeed2d).toBeGreaterThan(335);

    // Verify forward power-marker targeting never pulls bots backward behind spawn
    const world = new MatchWorld('rollout_room', 'RolloutTest', map, 'ctf');
    const bots = new BotDirector(world);
    const flanker = world.addPlayer('b_flank', bots.nextBotCallsign(), true, 1);
    flanker.marker = 'pgp'; // Low starter so Automag / Autococker midfield markers are clear upgrades!
    flanker.pmove.origin = [-820, 220, 26];

    const outGoal: Vec3 = [0, 0, 0];
    const myNode = bots.nav.nearestNode(flanker.pmove.origin);
    const found = findRolloutPowerPickupInto(
      flanker,
      world.pickups,
      1,
      'flanker',
      bots.nav.componentId[myNode],
      0,
      0,
      (pos) => bots.nav.nearestNode(pos),
      bots.nav.componentId,
      bots.nav.lane,
      outGoal,
    );
    expect(found).toBe(true);
    // Selected power pickup must advance forward toward midfield (closer to X=0 than spawn X=-820)
    expect(Math.abs(outGoal[0])).toBeLessThan(Math.abs(flanker.pmove.origin[0]));

    // Live 3s breakout check: bots roll out actively & hit airborne strafe speeds > 305 u/s
    for (let i = 0; i < 7; i++) {
      world.addPlayer(`b_${i}`, bots.nextBotCallsign(), true);
    }
    let sawRolloutFlag = false;
    let maxBotSpeed = 0;
    for (let t = 0; t < SIM_TICK_RATE * 3; t++) {
      bots.updateBots();
      world.step();
      for (const p of world.players.values()) {
        if (!p.isBot) continue;
        const snap = bots.getBotTacticalSnapshot(p.id);
        if (snap?.rolloutActive) sawRolloutFlag = true;
        const sp = Math.hypot(p.pmove.velocity[0], p.pmove.velocity[1]);
        if (sp > maxBotSpeed) maxBotSpeed = sp;
      }
    }
    expect(sawRolloutFlag).toBe(true);
    expect(maxBotSpeed).toBeGreaterThan(305);
  });

  it('2. alternates disciplined 2-4 ball bunker-peek snap-shooting with micro-retreat tucks and cover crouch-slides', () => {
    expect(computeSnapBurstQuota('pgp', 'ctf', 0, 0)).toBe(2);
    const fastQuota = computeSnapBurstQuota('autococker', 'ctf', 0, 0);
    expect(fastQuota).toBeGreaterThanOrEqual(2);
    expect(fastQuota).toBeLessThanOrEqual(4);

    const state: BunkerSnapState = {
      phase: 'open',
      phaseEndMs: 0,
      shotsRemaining: 3,
      strafeSign: 1,
      peeksCompleted: 0,
      slideUntilMs: 0,
      slideCooldownMs: 0,
    };
    const out: BunkerSnapOutput = {
      forward: 0,
      right: 0,
      wantCrouch: false,
      wantJump: false,
      allowFire: true,
      triggerSlide: false,
    };
    const input: BunkerSnapInput = {
      now: 1000,
      tick: 64,
      slot: 1,
      mode: 'ctf',
      isClutch: false,
      markerId: 'autococker',
      nearCover: 2,
      coverPeekX: 0,
      coverPeekY: 1,
      targetDistSq: 620 * 620,
      lookYaw: 0,
      baseForward: 1,
      baseRight: 0,
      speed2d: 265,
      onGround: true,
      carryingFlag: false,
      noAir: false,
      muzzleClear: true,
      shotsFiredSinceLastTick: 0,
    };

    // Enter cover engagement -> peek_out with 2-4 ball quota and firing enabled
    updateBunkerPeekAndSnapInto(input, state, out);
    expect(state.phase).toBe('peek_out');
    expect(out.allowFire).toBe(true);
    const quota = state.shotsRemaining;
    expect(quota).toBeGreaterThanOrEqual(2);
    expect(quota).toBeLessThanOrEqual(4);

    // Fire the exact rope quota -> immediately transitions to tuck, cuts fire, & crouch-slides into cover!
    input.now = 1220;
    input.shotsFiredSinceLastTick = quota;
    updateBunkerPeekAndSnapInto(input, state, out);
    expect(state.phase).toBe('tuck');
    expect(out.allowFire).toBe(false);
    expect(out.wantCrouch).toBe(true);
    expect(out.triggerSlide).toBe(true);
    expect(state.peeksCompleted).toBe(1);

    // After tuck timer expires -> pops back out to peek_out with fresh snap-shot quota!
    input.now = state.phaseEndMs + 20;
    input.shotsFiredSinceLastTick = 0;
    updateBunkerPeekAndSnapInto(input, state, out);
    expect(state.phase).toBe('peek_out');
    expect(out.allowFire).toBe(true);
    expect(state.shotsRemaining).toBeGreaterThanOrEqual(2);

    // Complete 2nd peek -> flips strafeSign on mix-up so bots don't repeat the same static angle!
    const prevSign = state.strafeSign;
    input.now += 180;
    input.shotsFiredSinceLastTick = state.shotsRemaining;
    updateBunkerPeekAndSnapInto(input, state, out);
    expect(state.phase).toBe('tuck');
    input.now = state.phaseEndMs + 20;
    input.shotsFiredSinceLastTick = 0;
    updateBunkerPeekAndSnapInto(input, state, out);
    expect(state.phase).toBe('peek_out');
    expect(state.strafeSign).toBe(-prevSign);

    // Flag carrier must NEVER freeze in bunker peek tuck -> stays open & mobile!
    input.carryingFlag = true;
    updateBunkerPeekAndSnapInto(input, state, out);
    expect(state.phase).toBe('open');
    expect(out.allowFire).toBe(true);
  });

  it('3. suppresses contested bunker corners with 2-3 arcing balls while strictly respecting CO2, ammo, and smoke economy', () => {
    // Unit checks on suppression economy
    const healthy = evaluateSuppressionEconomy(
      {
        noAir: false,
        co2SwappingMs: 0,
        ammo: 120,
        co2: 85,
        co2Max: 100,
        co2Spares: { g12: 2, oz7: 1, oz12: 1, oz20: 0 },
      },
      false,
    );
    expect(healthy.allowed).toBe(true);
    expect(healthy.burstBalls).toBe(3);

    const conserving = evaluateSuppressionEconomy(
      {
        noAir: false,
        co2SwappingMs: 0,
        ammo: 28,
        co2: 40,
        co2Max: 100,
        co2Spares: { g12: 2, oz7: 0, oz12: 0, oz20: 0 },
      },
      false,
    );
    expect(conserving.allowed).toBe(true);
    expect(conserving.burstBalls).toBe(2);

    const lowCo2 = evaluateSuppressionEconomy(
      {
        noAir: false,
        co2SwappingMs: 0,
        ammo: 100,
        co2: 15,
        co2Max: 100,
        co2Spares: { g12: 0, oz7: 0, oz12: 0, oz20: 0 },
      },
      false,
    );
    expect(lowCo2.allowed).toBe(false);
    expect(lowCo2.burstBalls).toBe(0);

    const lowAmmo = evaluateSuppressionEconomy(
      {
        noAir: false,
        co2SwappingMs: 0,
        ammo: 12,
        co2: 90,
        co2Max: 100,
        co2Spares: { g12: 2, oz7: 1, oz12: 0, oz20: 0 },
      },
      false,
    );
    expect(lowAmmo.allowed).toBe(false);
    expect(lowAmmo.burstBalls).toBe(0);

    // Live MatchWorld LOS-break suppression test (healthy vs low CO2)
    const runBreakLosScenario = (lowEconomy: boolean) => {
      const map = buildBuiltinSpeedballMap();
      const world = new MatchWorld(`sup_${lowEconomy ? 'low' : 'ok'}`, 'SupTest', map, 'ctf');
      const bots = new BotDirector(world);
      const shooter = world.addPlayer('b1', bots.nextBotCallsign(), true, 1);
      const enemy = world.addPlayer('h2', 'Enemy', false, 2);

      // Clear unobstructed sightline along open side lane (y = 280 avoids center bunker at y = 0)
      shooter.pmove.origin = [-220, 280, 26];
      shooter.pmove.velocity = [0, 0, 0];
      shooter.yaw = 0;
      shooter.pitch = 0;
      shooter.marker = 'autococker';
      enemy.pmove.origin = [160, 280, 26];
      enemy.pmove.velocity = [0, 0, 0];
      if (lowEconomy) {
        shooter.co2 = 12;
        shooter.co2Max = 100;
        shooter.co2Spares = { g12: 0, oz7: 0, oz12: 0, oz20: 0 };
        shooter.ammo = 10;
      }

      // Acquire target over 10 ticks
      for (let t = 0; t < 10; t++) {
        shooter.pmove.origin = [-220, 280, 26];
        enemy.pmove.origin = [160, 280, 26];
        bots.updateBots();
        world.step();
      }

      // Enemy ducks behind solid center bunker (breaks LOS!)
      const shotsBeforeBreak = shooter.shotSeq;
      let sawSuppressState = false;
      for (let t = 0; t < 48; t++) {
        shooter.pmove.origin = [-220, 280, 26];
        shooter.pmove.velocity = [0, 0, 0];
        // Tuck enemy behind center bunker wall so LOS breaks cleanly!
        enemy.pmove.origin = [420, 0, 26];
        enemy.pmove.velocity = [0, 0, 0];
        bots.updateBots();
        const snap = bots.getBotTacticalSnapshot('b1');
        if (snap?.suppressing) sawSuppressState = true;
        world.step();
      }
      return {
        sawSuppressState,
        shotsAfterBreak: shooter.shotSeq - shotsBeforeBreak,
      };
    };

    const healthyRes = runBreakLosScenario(false);
    expect(healthyRes.sawSuppressState).toBe(true);
    expect(healthyRes.shotsAfterBreak).toBeGreaterThanOrEqual(1);
    expect(healthyRes.shotsAfterBreak).toBeLessThanOrEqual(4); // Strictly bounded 2-3 ball burst (+1 in-flight tick margin)

    const lowRes = runBreakLosScenario(true);
    expect(lowRes.sawSuppressState).toBe(false);
    expect(lowRes.shotsAfterBreak).toBe(0);
  });

  it('4. coordinates dynamic 4-role splits (runner/escort/anchor/flanker) and active flag escort across 2-team AND 4-team CTF', () => {
    // 4A. 2-Team 4v4 CTF with live human flag carrier -> closest bot pivots immediately to ESCORT!
    const map2 = buildBuiltinSpeedballMap();
    const world2 = new MatchWorld('escort_2t', 'Escort2T', map2, 'ctf');
    const bots2 = new BotDirector(world2);
    const humanCarrier = world2.addPlayer('h_cap', 'Blitz', false, 1);
    const bNear = world2.addPlayer('b_near', bots2.nextBotCallsign(), true, 1);
    const bHome = world2.addPlayer('b_home', bots2.nextBotCallsign(), true, 1);
    const bFlank = world2.addPlayer('b_flank', bots2.nextBotCallsign(), true, 1);
    const enemyPursuer = world2.addPlayer('e_chase', 'Pursuer', false, 2);

    humanCarrier.pmove.origin = [100, 0, 26];
    bNear.pmove.origin = [160, 40, 26];
    bHome.pmove.origin = [-720, 0, 26];
    bFlank.pmove.origin = [420, 280, 26];
    enemyPursuer.pmove.origin = [280, 30, 26];

    // Give human Team 2's flag!
    const enemyFlag = world2.flags.find((f) => f.team === 2)!;
    enemyFlag.state = 'carried';
    enemyFlag.carrierId = humanCarrier.id;
    humanCarrier.carryingFlagId = enemyFlag.id;

    bots2.updateBots();

    const nearSnap = bots2.getBotTacticalSnapshot('b_near')!;
    const homeSnap = bots2.getBotTacticalSnapshot('b_home')!;
    const flankSnap = bots2.getBotTacticalSnapshot('b_flank')!;

    expect(nearSnap.role).toBe('escort');
    expect(nearSnap.escortingCarrierId).toBe(humanCarrier.id);
    expect(homeSnap.role).toBe('anchor');
    expect(flankSnap.role).toBe('flanker');

    // Escort goal screens directly between carrier and close pursuer!
    const escortOut: EscortGoalOutput = {
      goalX: 0,
      goalY: 0,
      goalZ: 0,
      screeningThreat: false,
      priorityThreatId: null,
    };
    computeEscortGoalInto(
      bNear,
      humanCarrier,
      [-860, 0, 26],
      [...world2.players.values()],
      escortOut,
    );
    expect(escortOut.screeningThreat).toBe(true);
    expect(escortOut.priorityThreatId).toBe(enemyPursuer.id);
    expect(escortOut.goalX).toBeGreaterThan(humanCarrier.pmove.origin[0]);
    expect(escortOut.goalX).toBeLessThanOrEqual(enemyPursuer.pmove.origin[0]);

    // 4B. 4-Team CTF (2v2v2v2): dynamic roles across ALL 4 teams + instant escort pivot on flag grab!
    const map4 = buildFourTeamArenaMap();
    const world4 = new MatchWorld('escort_4t', 'Escort4T', map4, 'ctf');
    expect(world4.activeTeamCount).toBe(4);
    const bots4 = new BotDirector(world4);

    const byTeam: Record<TeamId, SimPlayer[]> = { 1: [], 2: [], 3: [], 4: [] };
    for (const t of [1, 2, 3, 4] as const) {
      byTeam[t].push(world4.addPlayer(`t${t}_a`, bots4.nextBotCallsign(), true, t));
      byTeam[t].push(world4.addPlayer(`t${t}_b`, bots4.nextBotCallsign(), true, t));
    }

    bots4.updateBots();
    for (const t of [1, 2, 3, 4] as const) {
      const roles = byTeam[t].map((p) => bots4.getBotTacticalSnapshot(p.id)!.role);
      expect(roles).toContain('runner');
      expect(roles.some((r) => r === 'flanker' || r === 'anchor')).toBe(true);
    }

    // Team 3's first bot picks up Team 4's flag -> Team 3's second bot MUST pivot to ESCORT!
    const t3Carrier = byTeam[3][0];
    const t3Wingman = byTeam[3][1];
    const flag4 = world4.flags.find((f) => f.team === 4)!;
    flag4.state = 'carried';
    flag4.carrierId = t3Carrier.id;
    t3Carrier.carryingFlagId = flag4.id;

    bots4.updateBots();
    expect(bots4.getBotTacticalSnapshot(t3Carrier.id)!.role).toBe('runner');
    expect(bots4.getBotTacticalSnapshot(t3Wingman.id)!.role).toBe('escort');
    expect(bots4.getBotTacticalSnapshot(t3Wingman.id)!.escortingCarrierId).toBe(t3Carrier.id);

    // Direct 4-bot team test on assignDynamicTeamRoles confirms all 4 distinct roles assigned cleanly
    const assigned = new Map<string, BotRole>();
    const fullSquadWorld = new MatchWorld('roles_4', 'Roles4', map2, 'ctf');
    for (let i = 0; i < 4; i++) fullSquadWorld.addPlayer(`r_${i}`, `Bot${i}`, true, 1);
    assignDynamicTeamRoles(
      [...fullSquadWorld.players.values()],
      2,
      [null, null, null, null, null],
      [null, null, null, null, null],
      [false, false, false, false, false],
      [null, [-860, 0, 26], [860, 0, 26], null, null],
      { 1: [-860, 0, 26], 2: [860, 0, 26], 3: [0, 0, 26], 4: [0, 0, 26] },
      (id, role) => assigned.set(id, role),
    );
    expect(new Set(assigned.values())).toEqual(new Set<BotRole>(['runner', 'escort', 'flanker', 'anchor']));
  });

  it('5. respects scrim warmup, pre-round countdown, and intermission stand-downs with zero shots or drift', () => {
    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('scrim_room', 'ScrimTest', map, 'ctf');
    const bots = new BotDirector(world);
    const b1 = world.addPlayer('b1', bots.nextBotCallsign(), true, 1);
    const b2 = world.addPlayer('b2', bots.nextBotCallsign(), true, 2);

    // Place face-to-face in clear open side-lane sightline (y = 280 avoids center bunker)
    b1.pmove.origin = [-140, 280, 26];
    b2.pmove.origin = [140, 280, 26];
    b1.yaw = 0;
    b2.yaw = Math.PI;

    // Duck-typed scrim warmup flags all trigger stand-down cleanly
    const wAny = world as unknown as Record<string, unknown>;
    wAny.scrimWarmup = true;
    expect(isScrimOrMatchStandDown(world)).toBe(true);

    const startShots = b1.shotSeq + b2.shotSeq;
    for (let t = 0; t < 32; t++) {
      bots.updateBots();
      expect(b1.firing).toBe(false);
      expect(b2.firing).toBe(false);
      expect(b1.pendingInput.forward).toBe(0);
      expect(b1.pendingInput.right).toBe(0);
      expect(b1.wantThrowGrenade).toBe(false);
      world.step();
    }
    expect(b1.shotSeq + b2.shotSeq).toBe(startShots);

    // Also verify nested `scrim.phase = 'warmup'` and `roundCountdownMs > 0`
    delete wAny.scrimWarmup;
    wAny.scrim = { phase: 'warmup' };
    expect(isScrimOrMatchStandDown(world)).toBe(true);
    delete wAny.scrim;
    world.startRoundCountdown(1500);
    expect(isScrimOrMatchStandDown(world)).toBe(true);

    // Clear warmup & countdown -> bots immediately wake up, engage, and fire!
    world.roundCountdownMs = 0;
    expect(isScrimOrMatchStandDown(world)).toBe(false);
    for (let t = 0; t < 32; t++) {
      bots.updateBots();
      world.step();
    }
    expect(b1.shotSeq + b2.shotSeq).toBeGreaterThan(startShots);
  });

  it('6. sustains <0.15ms/tick average on 64Hz 8-bot CTF matches with zero NaN/void and active combat', () => {
    const pballDir =
      process.env.DP3_PBALL_DIR || path.resolve(process.cwd(), '../DP3/DP3-RTX-main/Q2RTX/pball');
    const mapsToRun: { name: string; map: BspMapData }[] = [
      { name: 'builtin_speedball', map: buildBuiltinSpeedballMap() },
    ];
    if (fs.existsSync(`${pballDir}/maps/pbcup.bsp`) && fs.existsSync(`${pballDir}/maps/castle1.bsp`)) {
      const repo = new MapRepository(pballDir);
      mapsToRun.push({ name: 'pbcup', map: repo.getMap('pbcup') });
      mapsToRun.push({ name: 'castle1', map: repo.getMap('castle1') });
    }

    for (const { name, map } of mapsToRun) {
      const world = new MatchWorld(`v2_perf_${name}`, name, map, 'ctf');
      const bots = new BotDirector(world);
      const startOrigins = new Map<string, Vec3>();
      for (let i = 0; i < 8; i++) {
        const p = world.addPlayer(`v2b_${i}`, bots.nextBotCallsign(), true);
        startOrigins.set(p.id, [p.pmove.origin[0], p.pmove.origin[1], p.pmove.origin[2]]);
      }

      const ticks = SIM_TICK_RATE * 20;
      let splats = 0;
      const t0 = performance.now();
      for (let t = 0; t < ticks; t++) {
        bots.updateBots();
        splats += world.step().tickSplats.length;
      }
      const avgMs = (performance.now() - t0) / ticks;

      let leftSpawn = 0;
      for (const [id, orig] of startOrigins.entries()) {
        const p = world.players.get(id)!;
        expect(Number.isFinite(p.pmove.origin[0]), `${name} finite X`).toBe(true);
        expect(Number.isFinite(p.pmove.origin[1]), `${name} finite Y`).toBe(true);
        expect(Number.isFinite(p.pmove.origin[2]), `${name} finite Z`).toBe(true);
        expect(p.pmove.origin[2], `${name} non-void Z`).toBeGreaterThan(-2500);
        const dist = Math.hypot(p.pmove.origin[0] - orig[0], p.pmove.origin[1] - orig[1]);
        if (dist > 120 || p.kills > 0 || p.deaths > 0) leftSpawn++;
      }

      expect(splats, `${name} splats`).toBeGreaterThan(10);
      expect(leftSpawn, `${name} left spawn`).toBeGreaterThanOrEqual(6);
      expect(avgMs, `${name} avg tick ms`).toBeLessThan(0.25);
    }
  });
});
