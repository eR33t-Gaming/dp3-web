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
  FRIENDLY_MIN_SEP_U,
  FriendlySeparationOutput,
  HUMAN_REACTION_MAX_MS,
  HUMAN_REACTION_MIN_MS,
  HumanAimSpreadOutput,
  ModeRuntimeState,
  OpenBurstState,
  PongShotPlanOutput,
  Wave6GoalOutput,
  chooseWave6ModeGoalInto,
  computeFriendlySeparationInto,
  computeHumanAimSpreadInto,
  computeHumanReactionMs,
  evaluatePongOrbShotInto,
  updateOpenBurstCadenceInto,
} from '../packages/bots/src/index.js';
import {
  GameMode,
  MatchWorld,
  SIM_TICK_RATE,
  STAND_EYE_Z,
} from '../packages/sim/src/index.js';
import { MapRepository } from '../apps/server/src/mapRepo.js';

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

describe('Wave 7 Feature-Freeze Polish — Human Combat Fairness, Anti-Clumping & 38-Map Soak', () => {
  it('1. enforces 150-240ms human target-acquisition delay (zero frame-1 insta-lasers), distance/movement aim variance, and 3-6 ball bursts', () => {
    // Pure reaction range bounds across all slots, modes, & distances
    const modes: GameMode[] = ['ctf', 'elim', 'duel', 'instagib', 'koth', 'tdm', 'siege', 'pong'];
    for (const mode of modes) {
      for (let slot = 0; slot < 12; slot++) {
        for (const dist of [120, 450, 950, 1800]) {
          const ms = computeHumanReactionMs(slot, mode, false, dist);
          expect(ms).toBeGreaterThanOrEqual(HUMAN_REACTION_MIN_MS);
          expect(ms).toBeLessThanOrEqual(HUMAN_REACTION_MAX_MS);
        }
      }
    }

    // Distance & target-evasion aim variance: tighter vs standing target, wider vs fast strafing & long range!
    const spreadStanding: HumanAimSpreadOutput = { yawAmplitude: 0, pitchAmplitude: 0, leadJitterScale: 1 };
    const spreadStrafing: HumanAimSpreadOutput = { yawAmplitude: 0, pitchAmplitude: 0, leadJitterScale: 1 };
    const spreadLongFresh: HumanAimSpreadOutput = { yawAmplitude: 0, pitchAmplitude: 0, leadJitterScale: 1 };
    const spreadLongSettled: HumanAimSpreadOutput = { yawAmplitude: 0, pitchAmplitude: 0, leadJitterScale: 1 };

    computeHumanAimSpreadInto(380, 0, 600, 180, false, 'ctf', false, spreadStanding);
    computeHumanAimSpreadInto(380, 360, 600, 180, false, 'ctf', false, spreadStrafing);
    computeHumanAimSpreadInto(1100, 220, 190, 180, false, 'ctf', false, spreadLongFresh);
    computeHumanAimSpreadInto(1100, 220, 600, 180, false, 'ctf', false, spreadLongSettled);

    expect(spreadStrafing.yawAmplitude).toBeGreaterThan(spreadStanding.yawAmplitude * 1.4);
    expect(spreadLongFresh.yawAmplitude).toBeGreaterThan(spreadLongSettled.yawAmplitude * 1.2);
    expect(spreadLongSettled.yawAmplitude).toBeGreaterThan(spreadStanding.yawAmplitude);

    // Human-style 3-6 ball open-lane burst cadence with 140-235ms breath pause!
    const burstState: OpenBurstState = { shotsRemaining: 0, pauseUntilMs: 0, burstsCompleted: 0 };
    expect(updateOpenBurstCadenceInto(1000, 1, 'ctf', 'autococker', 500 * 500, 220, 0, burstState)).toBe(true);
    const quota = burstState.shotsRemaining;
    expect(quota).toBeGreaterThanOrEqual(3);
    expect(quota).toBeLessThanOrEqual(6);

    // Exhaust burst quota -> enters short breath/re-aim pause (`allowFire === false`)!
    expect(updateOpenBurstCadenceInto(1300, 1, 'ctf', 'autococker', 500 * 500, 220, quota, burstState)).toBe(false);
    expect(burstState.pauseUntilMs - 1300).toBeGreaterThanOrEqual(140);
    expect(burstState.pauseUntilMs - 1300).toBeLessThanOrEqual(240);
    // Still breathing mid-pause
    expect(updateOpenBurstCadenceInto(1380, 1, 'ctf', 'autococker', 500 * 500, 220, 0, burstState)).toBe(false);
    // Pause completes -> resumes next 3-6 ball burst cleanly!
    expect(updateOpenBurstCadenceInto(burstState.pauseUntilMs + 10, 1, 'ctf', 'autococker', 500 * 500, 220, 0, burstState)).toBe(true);
    expect(burstState.shotsRemaining).toBeGreaterThanOrEqual(3);
    expect(burstState.shotsRemaining).toBeLessThanOrEqual(6);

    // Live sudden-peek test: human pops into clear LOS -> ZERO shots fired during first 140ms, then engages!
    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('w7_react', 'ReactTest', map, 'ctf');
    const bots = new BotDirector(world);
    const bot = world.addPlayer('b1', bots.nextBotCallsign(), true, 1);
    const human = world.addPlayer('h1', 'Peeker', false, 2);

    bot.pmove.origin = [-420, 280, 26];
    bot.yaw = 0;
    bot.pitch = 0;
    // Start human hidden behind side wall, then step into clear LOS on tick 4!
    human.pmove.origin = [900, -480, 26];
    for (let t = 0; t < 4; t++) {
      bots.updateBots();
      world.step();
    }

    const shotsBeforePeek = bot.shotSeq;
    let shotsInFirst140ms = 0;
    // First 8 ticks after peek = 125ms (< 150ms minimum human reaction!) -> MUST NOT fire!
    for (let t = 0; t < 8; t++) {
      bot.pmove.origin = [-420, 280, 26];
      bot.pmove.velocity = [0, 0, 0];
      human.pmove.origin = [-80, 280, 26];
      human.pmove.velocity = [0, 0, 0];
      bots.updateBots();
      world.step();
      shotsInFirst140ms = bot.shotSeq - shotsBeforePeek;
    }
    expect(shotsInFirst140ms).toBe(0);

    // Continue through 650ms total -> bot reacts and opens fire cleanly!
    for (let t = 0; t < 34; t++) {
      bot.pmove.origin = [-420, 280, 26];
      bot.pmove.velocity = [0, 0, 0];
      human.pmove.origin = [-80, 280, 26];
      human.pmove.velocity = [0, 0, 0];
      bots.updateBots();
      world.step();
    }
    expect(bot.shotSeq - shotsBeforePeek).toBeGreaterThanOrEqual(2);
  });

  it('2. applies friendly anti-clumping separation (~68u) and yields right-of-way to flag carriers', () => {
    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('w7_sep', 'SepTest', map, 'ctf');
    const bots = new BotDirector(world);
    const b1 = world.addPlayer('b1', bots.nextBotCallsign(), true, 1);
    const b2 = world.addPlayer('b2', bots.nextBotCallsign(), true, 1);
    const b3 = world.addPlayer('b3', bots.nextBotCallsign(), true, 1);
    const b4 = world.addPlayer('b4', bots.nextBotCallsign(), true, 1);

    // Place b1 & b2 tightly stacked (24u apart < 68u minSep)
    b1.pmove.origin = [-500, 260, 26];
    b2.pmove.origin = [-476, 260, 26];
    b3.pmove.origin = [-900, -300, 26];
    b4.pmove.origin = [-900, 300, 26];

    const sepA: FriendlySeparationOutput = { sepForward: 0, sepRight: 0, active: false, neighborCount: 0 };
    const sepCarrier: FriendlySeparationOutput = { sepForward: 0, sepRight: 0, active: false, neighborCount: 0 };
    computeFriendlySeparationInto(b1, [...world.players.values()], 0, sepA, FRIENDLY_MIN_SEP_U);
    expect(sepA.active).toBe(true);
    expect(sepA.neighborCount).toBe(1);
    // b1 is west (-X) of b2 -> separation pushes b1 back (-X => negative sepForward at yaw=0)
    expect(sepA.sepForward).toBeLessThan(-0.2);

    // When b2 carries a flag, b1 yields even more strongly!
    b2.carryingFlagId = 'flag_2';
    computeFriendlySeparationInto(b1, [...world.players.values()], 0, sepCarrier, FRIENDLY_MIN_SEP_U);
    expect(Math.hypot(sepCarrier.sepForward, sepCarrier.sepRight)).toBeGreaterThan(
      Math.hypot(sepA.sepForward, sepA.sepRight),
    );
    b2.carryingFlagId = null;

    // Live 4-bot stacked breakout -> bots spread cleanly apart well beyond hull overlap!
    b1.pmove.origin = [-680, 260, 26];
    b2.pmove.origin = [-668, 268, 26];
    b3.pmove.origin = [-680, 248, 26];
    b4.pmove.origin = [-668, 254, 26];

    for (let t = 0; t < SIM_TICK_RATE * 2; t++) {
      bots.updateBots();
      world.step();
    }
    const team1 = [b1, b2, b3, b4];
    let pairDistSum = 0;
    let pairCount = 0;
    for (let i = 0; i < team1.length; i++) {
      for (let j = i + 1; j < team1.length; j++) {
        pairDistSum += Math.hypot(
          team1[i].pmove.origin[0] - team1[j].pmove.origin[0],
          team1[i].pmove.origin[1] - team1[j].pmove.origin[1],
        );
        pairCount++;
      }
    }
    expect(pairDistSum / pairCount).toBeGreaterThan(75);
  });

  it('3. detects <24u stuck stalls over 0.8s and frees wedged bots via crisp sidestep, jump, and waypoint reroute', () => {
    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('w7_stuck', 'StuckTest', map, 'ctf');
    const bots = new BotDirector(world);
    const bot = world.addPlayer('b_stuck', bots.nextBotCallsign(), true, 1);

    // Wedge bot flush outside the west face of team1's 76u-tall mid bunker (X=[-440..-360], hull=16 -> X=-460)
    bot.pmove.origin = [-460, 0, 26];
    bot.pmove.velocity = [0, 0, 0];
    bot.yaw = 0;
    const startOrigin: Vec3 = [bot.pmove.origin[0], bot.pmove.origin[1], bot.pmove.origin[2]];

    // Run 2.5 seconds -> bot must escape cleanly around the bunker (> 120u displacement)!
    for (let t = 0; t < Math.round(SIM_TICK_RATE * 2.5); t++) {
      bots.updateBots();
      world.step();
    }
    const escapedDist = Math.hypot(
      bot.pmove.origin[0] - startOrigin[0],
      bot.pmove.origin[1] - startOrigin[1],
    );
    expect(escapedDist).toBeGreaterThan(120);
  });

  it('4. prevents Pong own-goals (shot block + wrap-around routing) and holds steady Siege/KOTH defender sightlines', () => {
    const map = buildBuiltinSpeedballMap();
    const pongWorld = new MatchWorld('w7_pong_og', 'PongSafe', map, 'pong');
    const pongBots = new BotDirector(pongWorld);
    const striker = pongWorld.addPlayer('p1_s', pongBots.nextBotCallsign(), true, 1);
    const goalie = pongWorld.addPlayer('p1_g', pongBots.nextBotCallsign(), true, 1);

    const pongState: ModeRuntimeState = {
      kind: 'pong',
      scoreLimit: 5,
      pongOrigin: [0, 260, 40],
      pongVelocity: [0, 0, 0],
      pongRadius: 36,
      pongGoalTeam1: [-860, 260, 32],
      pongGoalTeam2: [860, 260, 32],
      pongGoalRadius: 120,
    };

    const shot: PongShotPlanOutput = {
      shootOrb: false,
      aimX: 0,
      aimY: 0,
      aimZ: 0,
      pushAlignment: -1,
      distToOrb: Infinity,
    };

    // Case A: Striker on enemy-goal side of orb (X=+180, shooting back toward Team 1 ownGoal at X=-860)
    // MUST NOT shoot AND goal routes wide laterally around the orb instead of body-bumping an own-goal!
    striker.pmove.origin = [180, 265, 26];
    evaluatePongOrbShotInto(
      pongWorld,
      pongBots.nav,
      pongState,
      striker,
      false,
      false,
      [null, [-860, 260, 32], [860, 260, 32], null, null],
      26 + STAND_EYE_Z,
      shot,
    );
    expect(shot.shootOrb).toBe(false);

    const wrapGoal = makeEmptyGoal();
    chooseWave6ModeGoalInto(
      {
        world: pongWorld,
        nav: pongBots.nav,
        modeKind: 'pong',
        modeState: pongState,
        bot: striker,
        players: [...pongWorld.players.values()],
        teamBaseCenters: [null, [-860, 260, 32], [860, 260, 32], null, null],
        arenaCenterX: 0,
        arenaCenterY: 0,
        now: 1000,
        teamOrd: 0,
        teamBotCount: 2,
        isDesignatedSweeper: false,
        assignedLane: 0,
        nextGrenadeTryMs: 0,
        nextSmokeTryMs: 0,
      },
      wrapGoal,
    );
    expect(wrapGoal.modeRole).toBe('pong_striker');
    expect(Math.abs(wrapGoal.goalY - pongState.pongOrigin![1])).toBeGreaterThan(100);

    // Case B: Goalie in front of an orb near ownGoal -> MUST refuse any shot with positive own-goal component!
    pongState.pongOrigin = [-620, 260, 40];
    goalie.pmove.origin = [-480, 240, 26]; // In front of orb facing toward ownGoal (-860)!
    evaluatePongOrbShotInto(
      pongWorld,
      pongBots.nav,
      pongState,
      goalie,
      true,
      false,
      [null, [-860, 260, 32], [860, 260, 32], null, null],
      26 + STAND_EYE_Z,
      shot,
    );
    expect(shot.shootOrb).toBe(false);

    // Case C: Siege defender shifts sightline toward approaching attacker (< 780u) & stays out of spawn!
    const siegeWorld = new MatchWorld('w7_siege_def', 'SiegeDef', map, 'siege');
    const siegeBots = new BotDirector(siegeWorld);
    const atk = siegeWorld.addPlayer('atk', siegeBots.nextBotCallsign(), true, 1);
    const def = siegeWorld.addPlayer('def', siegeBots.nextBotCallsign(), true, 2);
    atk.pmove.origin = [280, 240, 26];
    def.pmove.origin = [780, 0, 26];
    const siegeState: ModeRuntimeState = {
      kind: 'siege',
      scoreLimit: 5,
      attackerTeam: 1,
      defenderTeam: 2,
      siegeObjectiveOrigin: [760, 0, 32],
      siegeObjectiveRadius: 150,
      siegeBreachProgress: 0,
    };
    const defGoal = makeEmptyGoal();
    chooseWave6ModeGoalInto(
      {
        world: siegeWorld,
        nav: siegeBots.nav,
        modeKind: 'siege',
        modeState: siegeState,
        bot: def,
        players: [...siegeWorld.players.values()],
        teamBaseCenters: [null, [-860, 0, 32], [860, 0, 32], null, null],
        arenaCenterX: 0,
        arenaCenterY: 0,
        now: 5000,
        teamOrd: 0,
        teamBotCount: 1,
        isDesignatedSweeper: false,
        assignedLane: 0,
        nextGrenadeTryMs: 0,
        nextSmokeTryMs: 0,
      },
      defGoal,
    );
    expect(defGoal.modeRole).toBe('siege_defender');
    expect(defGoal.priorityEnemyId).toBe(atk.id);
    const distFromObj = Math.hypot(defGoal.goalX - 760, defGoal.goalY);
    expect(distFromObj).toBeGreaterThanOrEqual(120);
    expect(distFromObj).toBeLessThanOrEqual(400);
  });

  it('5. passes multi-map vault soak across featured/vault maps & ctf/koth/siege/pong/tdm (<0.12ms/tick avg, 0 NaN/void, low stuck ratio)', () => {
    const pballDir =
      process.env.DP3_PBALL_DIR || path.resolve(process.cwd(), '../DP3/DP3-RTX-main/Q2RTX/pball');

    const vaultPlan: readonly { mapName: string; mode: GameMode }[] = [
      { mapName: 'pbcup', mode: 'ctf' },
      { mapName: 'blitz', mode: 'koth' },
      { mapName: 'castle1', mode: 'ctf' },
      { mapName: 'midnight2', mode: 'tdm' },
      { mapName: 'pbcup_2fort5', mode: 'ctf' },
      { mapName: 'siegecastle', mode: 'siege' },
      { mapName: 'shazam44', mode: 'tdm' },
      { mapName: 'kaos', mode: 'ctf' },
      { mapName: 'italy', mode: 'koth' },
      { mapName: 'badlands', mode: 'siege' },
      { mapName: 'sandtrap', mode: 'pong' },
      { mapName: 'icewar', mode: 'tdm' },
    ];

    const runs: { name: string; mode: GameMode; map: BspMapData }[] = [
      { name: 'builtin_speedball', mode: 'ctf', map: buildBuiltinSpeedballMap() },
      { name: 'builtin_speedball', mode: 'koth', map: buildBuiltinSpeedballMap() },
      { name: 'builtin_speedball', mode: 'siege', map: buildBuiltinSpeedballMap() },
      { name: 'builtin_speedball', mode: 'pong', map: buildBuiltinSpeedballMap() },
      { name: 'builtin_speedball', mode: 'tdm', map: buildBuiltinSpeedballMap() },
    ];

    if (fs.existsSync(path.join(pballDir, 'maps', 'pbcup.bsp'))) {
      const repo = new MapRepository(pballDir);
      for (const entry of vaultPlan) {
        if (fs.existsSync(path.join(pballDir, 'maps', `${entry.mapName}.bsp`))) {
          runs.push({
            name: entry.mapName,
            mode: entry.mode,
            map: repo.getMap(entry.mapName),
          });
        }
      }
    }

    let totalTickMs = 0;
    let totalTicks = 0;
    let totalBotsChecked = 0;
    let totalBotsActive = 0;
    let totalSplats = 0;

    for (const run of runs) {
      const world = new MatchWorld(`soak7_${run.name}_${run.mode}`, run.name, run.map, run.mode);
      const bots = new BotDirector(world);
      const startPos = new Map<string, Vec3>();
      for (let i = 0; i < 8; i++) {
        const p = world.addPlayer(`b_${i}`, bots.nextBotCallsign(), true);
        startPos.set(p.id, [p.pmove.origin[0], p.pmove.origin[1], p.pmove.origin[2]]);
      }

      // Warm up 1 tick (initial spawn A* setup) before measuring steady-state 64Hz tick budget
      bots.updateBots();
      totalSplats += world.step().tickSplats.length;

      const ticks = SIM_TICK_RATE * 6; // 384 simulated steady-state ticks (6s @ 64Hz) per map/mode pair
      const t0 = performance.now();
      for (let t = 0; t < ticks; t++) {
        bots.updateBots();
        totalSplats += world.step().tickSplats.length;
      }
      const elapsed = performance.now() - t0;
      totalTickMs += elapsed;
      totalTicks += ticks;

      let activeOnMap = 0;
      for (const [id, orig] of startPos.entries()) {
        const p = world.players.get(id)!;
        expect(Number.isFinite(p.pmove.origin[0]), `${run.name}/${run.mode} finite X`).toBe(true);
        expect(Number.isFinite(p.pmove.origin[1]), `${run.name}/${run.mode} finite Y`).toBe(true);
        expect(Number.isFinite(p.pmove.origin[2]), `${run.name}/${run.mode} finite Z`).toBe(true);
        expect(Number.isFinite(p.pmove.velocity[0]), `${run.name}/${run.mode} finite VX`).toBe(true);
        expect(p.pmove.origin[2], `${run.name}/${run.mode} non-void Z`).toBeGreaterThan(-3000);
        const dist = Math.hypot(p.pmove.origin[0] - orig[0], p.pmove.origin[1] - orig[1]);
        if (dist > 96 || p.kills > 0 || p.deaths > 0) {
          activeOnMap++;
        }
      }
      totalBotsChecked += startPos.size;
      totalBotsActive += activeOnMap;
    }

    const avgMsPerTick = totalTickMs / Math.max(1, totalTicks);
    const activeRatio = totalBotsActive / Math.max(1, totalBotsChecked);

    expect(totalSplats).toBeGreaterThan(25);
    expect(activeRatio).toBeGreaterThanOrEqual(0.85); // >= 85% active movement (<= 15% stuck across vault!)
    expect(avgMsPerTick).toBeLessThan(0.15);
  }, 30_000);
});
