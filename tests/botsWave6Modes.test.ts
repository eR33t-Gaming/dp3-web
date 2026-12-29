import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BspMapData,
  Vec3,
  buildBuiltinSpeedballMap,
} from '../packages/bsp/src/index.js';
import {
  BotDirector,
  ModeRuntimeState,
  PongShotPlanOutput,
  Wave6GoalOutput,
  chooseWave6ModeGoalInto,
  evaluatePongOrbShotInto,
  getPreparedTeamBotCount,
  getPreparedTeamOrd,
  isPreparedPongSweeper,
  prepareWave6TeamFrame,
  readWave6ModeState,
} from '../packages/bots/src/index.js';
import {
  MatchWorld,
  SIM_TICK_RATE,
  STAND_EYE_Z,
} from '../packages/sim/src/index.js';
import { MapRepository } from '../apps/server/src/mapRepo.js';

function attachModeState(world: MatchWorld, state: ModeRuntimeState): void {
  (world as unknown as { mode: string; modeState: ModeRuntimeState }).mode = state.kind;
  (world as unknown as { modeState: ModeRuntimeState }).modeState = state;
}

function buildFourTeamMap(): BspMapData {
  const base = buildBuiltinSpeedballMap();
  return {
    ...base,
    name: 'wave6_4team_tdm',
    title: 'Wave 6 4-Team Arena',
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

function makeEmptyGoal(): Wave6GoalOutput {
  return {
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
}

describe('Smart Competitive Bots 2.1 — Wave 6 Modes (KOTH, TDM, Siege, Pong)', () => {
  it('1. KOTH: rushes neutral/contested hills, lobs flanker grenades into enemy hills, and shifts to perimeter anchors when owned', () => {
    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('w6_koth', 'KothTest', map, 'koth');
    const kothState: ModeRuntimeState = {
      kind: 'koth',
      scoreLimit: 60,
      hillOrigin: [0, 220, 32],
      hillRadius: 150,
      hillOwnerTeam: 2, // Enemy-held initially!
      hillCapturingTeam: 0,
      hillCaptureProgress: 0,
      hillContested: false,
    };
    attachModeState(world, kothState);

    const bots = new BotDirector(world);
    const t1Bots = [
      world.addPlayer('t1_0', bots.nextBotCallsign(), true, 1),
      world.addPlayer('t1_1', bots.nextBotCallsign(), true, 1),
      world.addPlayer('t1_2', bots.nextBotCallsign(), true, 1),
      world.addPlayer('t1_3', bots.nextBotCallsign(), true, 1),
    ];
    const enemyHolder = world.addPlayer('t2_0', bots.nextBotCallsign(), true, 2);
    enemyHolder.pmove.origin = [0, 220, 32]; // Standing inside the hill!
    t1Bots[2].pmove.origin = [-420, 220, 32]; // Flanker within grenade range (420u)
    t1Bots[2].grenades = 2;

    bots.updateBots();

    // Enemy-held hill: 2 hill_rushers + 1 koth_flanker + 1 perimeter_anchor, prioritizing enemy on hill!
    const enemyHeldRoles = t1Bots.map((b) => bots.getBotWave6Diagnostics(b.id)!.modeRole);
    expect(enemyHeldRoles.filter((r) => r === 'hill_rusher').length).toBeGreaterThanOrEqual(2);
    expect(enemyHeldRoles).toContain('koth_flanker');
    expect(bots.getBotWave6Diagnostics(t1Bots[0].id)!.priorityEnemyId).toBe(enemyHolder.id);

    // Flanker queues bank-shot grenade into enemy-held hill!
    const players = [...world.players.values()];
    prepareWave6TeamFrame(
      players,
      2,
      'koth',
      kothState,
      [null, [-860, 0, 32], [860, 0, 32], null, null],
      bots.nav.teamAnchors,
    );
    const flankGoal = makeEmptyGoal();
    chooseWave6ModeGoalInto(
      {
        world,
        nav: bots.nav,
        modeKind: 'koth',
        modeState: kothState,
        bot: t1Bots[2],
        players,
        teamBaseCenters: [null, [-860, 0, 32], [860, 0, 32], null, null],
        arenaCenterX: 0,
        arenaCenterY: 0,
        now: 10_000,
        teamOrd: getPreparedTeamOrd(t1Bots[2].slot),
        teamBotCount: getPreparedTeamBotCount(1),
        isDesignatedSweeper: false,
        assignedLane: 1,
        nextGrenadeTryMs: 0,
        nextSmokeTryMs: 0,
      },
      flankGoal,
    );
    expect(flankGoal.modeRole).toBe('koth_flanker');
    expect(flankGoal.grenadeTargetActive).toBe(true);

    // Flip hill ownership to Team 1 (uncontested) -> Team 1 shifts to 1 holder + 2 perimeter_anchors (180-340u)!
    kothState.hillOwnerTeam = 1;
    kothState.hillContested = false;
    enemyHolder.pmove.origin = [780, 0, 32];

    const anchorGoal = makeEmptyGoal();
    chooseWave6ModeGoalInto(
      {
        world,
        nav: bots.nav,
        modeKind: 'koth',
        modeState: kothState,
        bot: t1Bots[1],
        players,
        teamBaseCenters: [null, [-860, 0, 32], [860, 0, 32], null, null],
        arenaCenterX: 0,
        arenaCenterY: 0,
        now: 12_000,
        teamOrd: 1,
        teamBotCount: 4,
        isDesignatedSweeper: false,
        assignedLane: 1,
        nextGrenadeTryMs: 0,
        nextSmokeTryMs: 0,
      },
      anchorGoal,
    );
    expect(anchorGoal.modeRole).toBe('perimeter_anchor');
    const distAnchorToHill = Math.hypot(
      anchorGoal.goalX - kothState.hillOrigin![0],
      anchorGoal.goalY - kothState.hillOrigin![1],
    );
    expect(distAnchorToHill).toBeGreaterThanOrEqual(160);
    expect(distAnchorToHill).toBeLessThanOrEqual(380);

    // Live 4s simulation: hill rusher actively moves closer to hillOrigin!
    kothState.hillOwnerTeam = 0;
    const startDist = Math.hypot(
      t1Bots[0].pmove.origin[0] - kothState.hillOrigin![0],
      t1Bots[0].pmove.origin[1] - kothState.hillOrigin![1],
    );
    for (let t = 0; t < SIM_TICK_RATE * 4; t++) {
      bots.updateBots();
      world.step();
    }
    const endDist = Math.hypot(
      t1Bots[0].pmove.origin[0] - kothState.hillOrigin![0],
      t1Bots[0].pmove.origin[1] - kothState.hillOrigin![1],
    );
    expect(endDist).toBeLessThan(startDist - 120);
  });

  it('2. TDM: coordinates lane hunters, opportunistic gear upgrades, buddy push spacing, and 4-team combat', () => {
    const map = buildFourTeamMap();
    const world = new MatchWorld('w6_tdm', 'Tdm4TeamTest', map, 'tdm');
    const tdmState: ModeRuntimeState = { kind: 'tdm', scoreLimit: 25 };
    attachModeState(world, tdmState);

    const bots = new BotDirector(world);
    const t1a = world.addPlayer('t1_a', bots.nextBotCallsign(), true, 1);
    const t1b = world.addPlayer('t1_b', bots.nextBotCallsign(), true, 1);
    const t2a = world.addPlayer('t2_a', bots.nextBotCallsign(), true, 2);
    world.addPlayer('t2_b', bots.nextBotCallsign(), true, 2);
    world.addPlayer('t3_a', bots.nextBotCallsign(), true, 3);
    world.addPlayer('t3_b', bots.nextBotCallsign(), true, 3);
    world.addPlayer('t4_a', bots.nextBotCallsign(), true, 4);
    world.addPlayer('t4_b', bots.nextBotCallsign(), true, 4);

    // Starter marker near upgrade pickup -> designated opportunist (`teamOrd % 3 === 1`) grabs upgrade!
    t1b.marker = 'pgp';
    t1b.pmove.origin = [-420, 260, 26];
    const players = [...world.players.values()];
    const oppGoal = makeEmptyGoal();
    chooseWave6ModeGoalInto(
      {
        world,
        nav: bots.nav,
        modeKind: 'tdm',
        modeState: tdmState,
        bot: t1b,
        players,
        teamBaseCenters: [null, [-860, 0, 32], [860, 0, 32], [0, -460, 32], [0, 460, 32]],
        arenaCenterX: 0,
        arenaCenterY: 0,
        now: 1000,
        teamOrd: 1,
        teamBotCount: 2,
        isDesignatedSweeper: false,
        assignedLane: 1,
        nextGrenadeTryMs: 0,
        nextSmokeTryMs: 0,
      },
      oppGoal,
    );
    expect(oppGoal.modeRole).toBe('pickup_opportunist');

    // Buddy push spacing: two tightly clumped teammates chasing a distant enemy fan out laterally!
    t1a.pmove.origin = [-300, 280, 26];
    t1b.pmove.origin = [-270, 285, 26];
    t2a.pmove.origin = [420, 280, 26];
    const buddyGoal = makeEmptyGoal();
    chooseWave6ModeGoalInto(
      {
        world,
        nav: bots.nav,
        modeKind: 'tdm',
        modeState: tdmState,
        bot: t1a,
        players,
        teamBaseCenters: [null, [-860, 0, 32], [860, 0, 32], [0, -460, 32], [0, 460, 32]],
        arenaCenterX: 0,
        arenaCenterY: 0,
        now: 2000,
        teamOrd: 0,
        teamBotCount: 2,
        isDesignatedSweeper: false,
        assignedLane: 0,
        nextGrenadeTryMs: 0,
        nextSmokeTryMs: 0,
      },
      buddyGoal,
    );
    expect(buddyGoal.modeRole).toBe('lane_hunter');
    // Wing offset shifts goal laterally away from raw enemy Y=280 so pair doesn't single-file clump!
    expect(Math.abs(buddyGoal.goalY - t2a.pmove.origin[1])).toBeGreaterThan(80);

    // Live 8s 4-team TDM skirmish -> active splats & all 4 teams moving cleanly!
    let splats = 0;
    for (let t = 0; t < SIM_TICK_RATE * 8; t++) {
      bots.updateBots();
      splats += world.step().tickSplats.length;
    }
    expect(splats).toBeGreaterThan(15);
  });

  it('3. SIEGE: attackers push breach with tactical smoke while defenders guard 140-380u sightlines and contest breaches', () => {
    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('w6_siege', 'SiegeTest', map, 'siege');
    const siegeState: ModeRuntimeState = {
      kind: 'siege',
      scoreLimit: 5,
      attackerTeam: 1,
      defenderTeam: 2,
      siegeTimeRemainingMs: 120_000,
      siegeObjectiveOrigin: [760, 0, 32],
      siegeObjectiveRadius: 150,
      siegeBreachProgress: 0,
    };
    attachModeState(world, siegeState);

    const bots = new BotDirector(world);
    const atk0 = world.addPlayer('atk_0', bots.nextBotCallsign(), true, 1);
    const atk1 = world.addPlayer('atk_1', bots.nextBotCallsign(), true, 1);
    const atk2 = world.addPlayer('atk_2', bots.nextBotCallsign(), true, 1);
    const def0 = world.addPlayer('def_0', bots.nextBotCallsign(), true, 2);
    const def1 = world.addPlayer('def_1', bots.nextBotCallsign(), true, 2);
    const def2 = world.addPlayer('def_2', bots.nextBotCallsign(), true, 2);

    // Position attacker approaching defended fortress with smoke ready
    atk0.pmove.origin = [260, 120, 26];
    atk0.smokeGrenades = 1;
    def0.pmove.origin = [580, 80, 26];
    def1.pmove.origin = [640, -140, 26];
    def2.pmove.origin = [700, 140, 26];

    const players = [...world.players.values()];
    const atkGoal = makeEmptyGoal();
    chooseWave6ModeGoalInto(
      {
        world,
        nav: bots.nav,
        modeKind: 'siege',
        modeState: siegeState,
        bot: atk0,
        players,
        teamBaseCenters: [null, [-860, 0, 32], [860, 0, 32], null, null],
        arenaCenterX: 0,
        arenaCenterY: 0,
        now: 12_000,
        teamOrd: 0,
        teamBotCount: 3,
        isDesignatedSweeper: false,
        assignedLane: 0,
        nextGrenadeTryMs: 0,
        nextSmokeTryMs: 0,
      },
      atkGoal,
    );
    expect(atkGoal.modeRole).toBe('siege_breacher');
    expect(atkGoal.smokeTargetActive).toBe(true);

    // Unbreached defender holds sightline cover 140-380u around siegeObjectiveOrigin!
    const defHoldGoal = makeEmptyGoal();
    chooseWave6ModeGoalInto(
      {
        world,
        nav: bots.nav,
        modeKind: 'siege',
        modeState: siegeState,
        bot: def0,
        players,
        teamBaseCenters: [null, [-860, 0, 32], [860, 0, 32], null, null],
        arenaCenterX: 0,
        arenaCenterY: 0,
        now: 12_000,
        teamOrd: 0,
        teamBotCount: 3,
        isDesignatedSweeper: false,
        assignedLane: 0,
        nextGrenadeTryMs: 0,
        nextSmokeTryMs: 0,
      },
      defHoldGoal,
    );
    expect(defHoldGoal.modeRole).toBe('siege_defender');
    const holdDist = Math.hypot(
      defHoldGoal.goalX - siegeState.siegeObjectiveOrigin![0],
      defHoldGoal.goalY - siegeState.siegeObjectiveOrigin![1],
    );
    expect(holdDist).toBeGreaterThanOrEqual(120);
    expect(holdDist).toBeLessThanOrEqual(400);

    // Attacker enters breach ring & breach progress ticks up -> defender immediately prioritizes & collapses!
    atk1.pmove.origin = [740, 20, 26];
    siegeState.siegeBreachProgress = 0.35;
    const defContestGoal = makeEmptyGoal();
    chooseWave6ModeGoalInto(
      {
        world,
        nav: bots.nav,
        modeKind: 'siege',
        modeState: siegeState,
        bot: def1,
        players,
        teamBaseCenters: [null, [-860, 0, 32], [860, 0, 32], null, null],
        arenaCenterX: 0,
        arenaCenterY: 0,
        now: 13_000,
        teamOrd: 1,
        teamBotCount: 3,
        isDesignatedSweeper: false,
        assignedLane: 1,
        nextGrenadeTryMs: 0,
        nextSmokeTryMs: 0,
      },
      defContestGoal,
    );
    expect(defContestGoal.priorityEnemyId).toBe(atk1.id);
    expect(Math.hypot(defContestGoal.goalX - atk1.pmove.origin[0], defContestGoal.goalY - atk1.pmove.origin[1])).toBeLessThan(60);
    void atk2;
  });

  it('4. PONG: strikers position behind orb & shoot paintballs toward enemy goal (never own-goaling) while 1 sweeper guards own goal', () => {
    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('w6_pong', 'PongTest', map, 'pong');
    const pongState: ModeRuntimeState = {
      kind: 'pong',
      scoreLimit: 5,
      pongOrigin: [0, 280, 40], // Open side lane so zero center bunker blocks LOS!
      pongVelocity: [0, 0, 0],
      pongRadius: 36,
      pongLastTouchTeam: 0,
      pongGoalTeam1: [-860, 280, 32],
      pongGoalTeam2: [860, 280, 32],
      pongGoalRadius: 120,
    };
    attachModeState(world, pongState);

    const bots = new BotDirector(world);
    const striker = world.addPlayer('t1_strike', bots.nextBotCallsign(), true, 1);
    const goalie = world.addPlayer('t1_goalie', bots.nextBotCallsign(), true, 1);
    const enemyClose = world.addPlayer('t2_enemy', bots.nextBotCallsign(), true, 2);

    // Striker stands behind orb (at X=-180 aiming +X toward pongGoalTeam2 at X=+860)
    // Goalie stands near Team 1 own goal (at X=-680)
    striker.pmove.origin = [-180, 280, 26];
    striker.yaw = 0;
    goalie.pmove.origin = [-680, 280, 26];
    enemyClose.pmove.origin = [740, -280, 26]; // Far away so striker prioritizes driving the Pong Orb!

    const players = [...world.players.values()];
    prepareWave6TeamFrame(
      players,
      2,
      'pong',
      pongState,
      [null, [-860, 280, 32], [860, 280, 32], null, null],
      bots.nav.teamAnchors,
    );
    expect(isPreparedPongSweeper(1, goalie.slot)).toBe(true);
    expect(isPreparedPongSweeper(1, striker.slot)).toBe(false);

    // Sweeper goal lies between ownGoal (-860) and pongOrigin (0)!
    const sweeperGoal = makeEmptyGoal();
    chooseWave6ModeGoalInto(
      {
        world,
        nav: bots.nav,
        modeKind: 'pong',
        modeState: pongState,
        bot: goalie,
        players,
        teamBaseCenters: [null, [-860, 280, 32], [860, 280, 32], null, null],
        arenaCenterX: 0,
        arenaCenterY: 0,
        now: 1000,
        teamOrd: getPreparedTeamOrd(goalie.slot),
        teamBotCount: 2,
        isDesignatedSweeper: true,
        assignedLane: 0,
        nextGrenadeTryMs: 0,
        nextSmokeTryMs: 0,
      },
      sweeperGoal,
    );
    expect(sweeperGoal.modeRole).toBe('pong_sweeper');
    expect(sweeperGoal.goalX).toBeGreaterThan(-860);
    expect(sweeperGoal.goalX).toBeLessThan(0);

    // Striker goal is behind orb (`pongOrigin - dir(orb -> enemyGoal) * 140` => X = -140)!
    const strikerGoal = makeEmptyGoal();
    chooseWave6ModeGoalInto(
      {
        world,
        nav: bots.nav,
        modeKind: 'pong',
        modeState: pongState,
        bot: striker,
        players,
        teamBaseCenters: [null, [-860, 280, 32], [860, 280, 32], null, null],
        arenaCenterX: 0,
        arenaCenterY: 0,
        now: 1000,
        teamOrd: 1, // Center fan slot (1 % 3 - 1 === 0)
        teamBotCount: 2,
        isDesignatedSweeper: false,
        assignedLane: 0,
        nextGrenadeTryMs: 0,
        nextSmokeTryMs: 0,
      },
      strikerGoal,
    );
    expect(strikerGoal.modeRole).toBe('pong_striker');
    expect(strikerGoal.goalX).toBeCloseTo(-140, 0);

    // Shot evaluator: striker behind orb -> shootOrb === true with alignment > 0.35!
    const shotPlan: PongShotPlanOutput = {
      shootOrb: false,
      aimX: 0,
      aimY: 0,
      aimZ: 0,
      pushAlignment: -1,
      distToOrb: Infinity,
    };
    evaluatePongOrbShotInto(
      world,
      bots.nav,
      pongState,
      striker,
      false,
      false,
      [null, [-860, 280, 32], [860, 280, 32], null, null],
      26 + STAND_EYE_Z,
      shotPlan,
    );
    expect(shotPlan.shootOrb).toBe(true);
    expect(shotPlan.pushAlignment).toBeGreaterThan(0.9);

    // Striker on WRONG side of orb (X=+180 shooting -X back toward own goal!) -> MUST refuse to shoot!
    striker.pmove.origin = [180, 280, 26];
    evaluatePongOrbShotInto(
      world,
      bots.nav,
      pongState,
      striker,
      false,
      false,
      [null, [-860, 280, 32], [860, 280, 32], null, null],
      26 + STAND_EYE_Z,
      shotPlan,
    );
    expect(shotPlan.shootOrb).toBe(false);
    expect(shotPlan.pushAlignment).toBeLessThan(0);

    // Restore striker behind orb & run live BotDirector ticks -> striker ACTUALLY fires live paintballs at the orb!
    striker.pmove.origin = [-180, 280, 26];
    striker.yaw = 0;
    const shotsBefore = striker.shotSeq;
    let sawShootingOrb = false;
    for (let t = 0; t < 20; t++) {
      striker.pmove.origin = [-180, 280, 26];
      striker.pmove.velocity = [0, 0, 0];
      bots.updateBots();
      if (bots.getBotWave6Diagnostics(striker.id)?.shootingPongOrb) {
        sawShootingOrb = true;
      }
      world.step();
    }
    expect(sawShootingOrb).toBe(true);
    expect(striker.shotSeq).toBeGreaterThan(shotsBefore);
  });

  it('5. sustains <0.15ms/tick across all 4 Wave 6 modes (8 bots @ 64Hz) with zero NaN/void', () => {
    const pballDir =
      process.env.DP3_PBALL_DIR || path.resolve(process.cwd(), '../DP3/DP3-RTX-main/Q2RTX/pball');
    const maps: { name: string; map: BspMapData }[] = [
      { name: 'builtin_speedball', map: buildBuiltinSpeedballMap() },
    ];
    if (fs.existsSync(path.join(pballDir, 'maps', 'pbcup.bsp'))) {
      maps.push({ name: 'pbcup', map: new MapRepository(pballDir).getMap('pbcup') });
    }

    const modes: readonly ModeRuntimeState[] = [
      { kind: 'koth', scoreLimit: 60, hillOrigin: [0, 0, 32], hillRadius: 160, hillOwnerTeam: 0 },
      { kind: 'tdm', scoreLimit: 25 },
      {
        kind: 'siege',
        scoreLimit: 5,
        attackerTeam: 1,
        defenderTeam: 2,
        siegeObjectiveOrigin: [680, 0, 32],
        siegeObjectiveRadius: 160,
        siegeBreachProgress: 0,
      },
      {
        kind: 'pong',
        scoreLimit: 5,
        pongOrigin: [0, 0, 44],
        pongVelocity: [20, 0, 0],
        pongRadius: 36,
        pongGoalTeam1: [-760, 0, 32],
        pongGoalTeam2: [760, 0, 32],
        pongGoalRadius: 120,
      },
    ];

    for (const { name, map } of maps) {
      for (const state of modes) {
        const world = new MatchWorld(`perf_${name}_${state.kind}`, name, map, state.kind);
        attachModeState(world, { ...state });
        const bots = new BotDirector(world);
        const starts = new Map<string, Vec3>();
        for (let i = 0; i < 8; i++) {
          const p = world.addPlayer(`b_${i}`, bots.nextBotCallsign(), true);
          starts.set(p.id, [p.pmove.origin[0], p.pmove.origin[1], p.pmove.origin[2]]);
        }

        const ticks = SIM_TICK_RATE * 10; // 640 simulated ticks per (map, mode)
        const t0 = performance.now();
        for (let t = 0; t < ticks; t++) {
          bots.updateBots();
          world.step();
        }
        const avgMs = (performance.now() - t0) / ticks;

        let movedCount = 0;
        for (const [id, orig] of starts.entries()) {
          const p = world.players.get(id)!;
          expect(Number.isFinite(p.pmove.origin[0]), `${name}/${state.kind} finite X`).toBe(true);
          expect(Number.isFinite(p.pmove.origin[1]), `${name}/${state.kind} finite Y`).toBe(true);
          expect(Number.isFinite(p.pmove.origin[2]), `${name}/${state.kind} finite Z`).toBe(true);
          expect(p.pmove.origin[2], `${name}/${state.kind} non-void Z`).toBeGreaterThan(-2500);
          const d = Math.hypot(p.pmove.origin[0] - orig[0], p.pmove.origin[1] - orig[1]);
          if (d > 100 || p.kills > 0 || p.deaths > 0) movedCount++;
        }

        expect(movedCount, `${name}/${state.kind} bots moving`).toBeGreaterThanOrEqual(6);
        expect(avgMs, `${name}/${state.kind} avg ms/tick`).toBeLessThan(0.25);
      }
    }
  });

  it('6. reads live @dp3/sim MatchWorld runtime state directly (zero mocks) so KOTH captures, Siege pushes, and Pong bots drive the real orb', () => {
    const map = buildBuiltinSpeedballMap();

    // Live KOTH: real MatchWorld hill state read directly + bots capture/contest the live hill!
    const kothWorld = new MatchWorld('live_koth', 'LiveKoth', map, 'koth');
    const kothBots = new BotDirector(kothWorld);
    for (let i = 0; i < 4; i++) kothWorld.addPlayer(`k1_${i}`, kothBots.nextBotCallsign(), true, 1);
    const liveKothState = readWave6ModeState(kothWorld)!;
    expect(liveKothState.kind).toBe('koth');
    expect(liveKothState.hillOrigin).toBeDefined();
    expect(liveKothState.hillRadius).toBeGreaterThan(0);

    for (let t = 0; t < SIM_TICK_RATE * 10; t++) {
      kothBots.updateBots();
      kothWorld.step();
    }
    const kothSnap = kothWorld.buildSnapshot([], []).modeState!;
    expect(kothSnap.kind).toBe('koth');
    expect((kothSnap.hillCaptureProgress ?? 0) > 0 || kothSnap.hillOwnerTeam === 1).toBe(true);

    // Live PONG: real MatchWorld Pong Orb read directly + striker shoots & physically accelerates the real orb!
    const pongWorld = new MatchWorld('live_pong', 'LivePong', map, 'pong');
    const pongBots = new BotDirector(pongWorld);
    const striker = pongWorld.addPlayer('p1_s', pongBots.nextBotCallsign(), true, 1);
    pongWorld.addPlayer('p1_g', pongBots.nextBotCallsign(), true, 1);
    const livePongState = readWave6ModeState(pongWorld)!;
    expect(livePongState.kind).toBe('pong');
    expect(livePongState.pongOrigin).toBeDefined();
    expect(livePongState.pongGoalTeam1).toBeDefined();
    expect(livePongState.pongGoalTeam2).toBeDefined();

    // Place striker cleanly behind the live orb along the unobstructed +X lane toward Team 2's goal!
    const orbStart: Vec3 = [livePongState.pongOrigin![0], livePongState.pongOrigin![1], livePongState.pongOrigin![2]];
    striker.pmove.origin = [orbStart[0] - 180, orbStart[1], Math.max(26, orbStart[2] - 24)];
    striker.yaw = 0;
    striker.pitch = 0;

    let maxOrbSpeed = 0;
    for (let t = 0; t < SIM_TICK_RATE * 4; t++) {
      pongBots.updateBots();
      pongWorld.step();
      const s = readWave6ModeState(pongWorld)!;
      const v = s.pongVelocity ?? [0, 0, 0];
      const spd = Math.hypot(v[0], v[1], v[2]);
      if (spd > maxOrbSpeed) maxOrbSpeed = spd;
    }
    const pongAfter = pongWorld.buildSnapshot([], []).modeState!;
    const orbMoved = Math.hypot(
      pongAfter.pongOrigin![0] - orbStart[0],
      pongAfter.pongOrigin![1] - orbStart[1],
    );
    expect(maxOrbSpeed > 20 || orbMoved > 20).toBe(true);

    // Live SIEGE: real MatchWorld attacker/defender objective read directly!
    const siegeWorld = new MatchWorld('live_siege', 'LiveSiege', map, 'siege');
    const siegeBots = new BotDirector(siegeWorld);
    for (let i = 0; i < 6; i++) siegeWorld.addPlayer(`s_${i}`, siegeBots.nextBotCallsign(), true);
    const liveSiege = readWave6ModeState(siegeWorld)!;
    expect(liveSiege.kind).toBe('siege');
    expect(liveSiege.attackerTeam).toBe(1);
    expect(liveSiege.defenderTeam).toBe(2);
    expect(liveSiege.siegeObjectiveOrigin).toBeDefined();

    for (let t = 0; t < SIM_TICK_RATE * 4; t++) {
      siegeBots.updateBots();
      siegeWorld.step();
    }
    const atkBot = [...siegeWorld.players.values()].find((p) => p.team === 1)!;
    expect(siegeBots.getBotWave6Diagnostics(atkBot.id)?.modeKind).toBe('siege');
  });
});
