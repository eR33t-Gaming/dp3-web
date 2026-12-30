import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import {
  BspBrush,
  BspCollider,
  BspMapData,
  CONTENTS_SOLID,
  CONTENTS_WATER,
  MASK_PLAYERSOLID,
  Vec3,
  buildBuiltinSpeedballMap,
  createTraceResult,
} from '../packages/bsp/src/index.js';
import {
  BotDirector,
  BspNavGraph,
  EDGE_WATER_EXIT,
  ModeRuntimeState,
  Wave6GoalOutput,
  chooseWave6ModeGoalInto,
  probeWaterSurfaceZ,
  snapModeGoalToClearNavInto,
  tryRampClimbStepInto,
  tryWaterExitStepInto,
} from '../packages/bots/src/index.js';
import {
  GameMode,
  MatchWorld,
  PLAYER_DUCK_MAXS,
  PLAYER_MINS,
  PLAYER_STAND_MAXS,
  SIM_TICK_RATE,
} from '../packages/sim/src/index.js';
import { MapRepository } from '../apps/server/src/mapRepo.js';

const TOP_12_CLASSIC_MAPS = [
  'pbcup',
  'castle1',
  'blitz',
  'airtime',
  'propaint1',
  'midnight2',
  'pbcup_2fort5',
  'shazam44',
  'italy',
  'siegecastle',
  'pbcup_renoir',
  'carpathian',
] as const;

function makeBoxBrush(
  index: number,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  z0: number,
  z1: number,
  contents = CONTENTS_SOLID,
): BspBrush {
  return {
    index,
    contents,
    mins: [x0, y0, z0],
    maxs: [x1, y1, z1],
    sides: [
      { plane: { normal: [1, 0, 0], dist: x1, type: 0 }, surfaceFlags: 0 },
      { plane: { normal: [-1, 0, 0], dist: -x0, type: 0 }, surfaceFlags: 0 },
      { plane: { normal: [0, 1, 0], dist: y1, type: 1 }, surfaceFlags: 0 },
      { plane: { normal: [0, -1, 0], dist: -y0, type: 1 }, surfaceFlags: 0 },
      { plane: { normal: [0, 0, 1], dist: z1, type: 2 }, surfaceFlags: 0 },
      { plane: { normal: [0, 0, -1], dist: -z0, type: 2 }, surfaceFlags: 0 },
    ],
  };
}

function makeRampBrush(
  index: number,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  zBase: number,
  zLow: number,
  zHigh: number,
): BspBrush {
  const run = x1 - x0;
  const rise = zHigh - zLow;
  const len = Math.hypot(run, rise);
  const nx = -rise / len;
  const nz = run / len;
  const slopeDist = nx * x0 + nz * zLow;
  return {
    index,
    contents: CONTENTS_SOLID,
    mins: [x0, y0, zBase],
    maxs: [x1, y1, zHigh],
    sides: [
      { plane: { normal: [1, 0, 0], dist: x1, type: 0 }, surfaceFlags: 0 },
      { plane: { normal: [-1, 0, 0], dist: -x0, type: 0 }, surfaceFlags: 0 },
      { plane: { normal: [0, 1, 0], dist: y1, type: 1 }, surfaceFlags: 0 },
      { plane: { normal: [0, -1, 0], dist: -y0, type: 1 }, surfaceFlags: 0 },
      { plane: { normal: [0, 0, -1], dist: -zBase, type: 2 }, surfaceFlags: 0 },
      { plane: { normal: [0, 0, 1], dist: zHigh, type: 2 }, surfaceFlags: 0 },
      { plane: { normal: [nx, 0, nz], dist: slopeDist, type: 3 }, surfaceFlags: 0 },
    ],
  };
}

/**
 * Clean-room synthetic moat arena (always runs offline in CI):
 * - Deep water moat in X=[-220..60], Y=[-240..240], floor Z=0, water surface Z=88
 * - Dry west bank X=[-480..-220] & dry east bank X=[60..480] at Z=104 (16u above water surface,
 *   104u above moat floor — impossible to ground-jump from the Z=0 floor, ONLY climbable by
 *   swimming up + Q2 PM_CheckWaterJump!).
 */
function buildSyntheticMoatMap(): BspMapData {
  const brushes: BspBrush[] = [
    // Moat floor & outer floor
    makeBoxBrush(0, -512, 512, -280, 280, -32, 0, CONTENTS_SOLID),
    // West dry bank (top Z = 104 -> player standing origin Z = 128)
    makeBoxBrush(1, -512, -220, -280, 280, 0, 104, CONTENTS_SOLID),
    // East dry bank (top Z = 104 -> player standing origin Z = 128)
    makeBoxBrush(2, 60, 512, -280, 280, 0, 104, CONTENTS_SOLID),
    // Water fill in moat (Z = 0..88)
    makeBoxBrush(3, -220, 60, -280, 280, 0, 88, CONTENTS_WATER),
    // Perimeter walls + high ceiling
    makeBoxBrush(4, -528, -512, -280, 280, -32, 320, CONTENTS_SOLID),
    makeBoxBrush(5, 512, 528, -280, 280, -32, 320, CONTENTS_SOLID),
    makeBoxBrush(6, -528, 528, -296, -280, -32, 320, CONTENTS_SOLID),
    makeBoxBrush(7, -528, 528, 280, 296, -32, 320, CONTENTS_SOLID),
    makeBoxBrush(8, -528, 528, -296, 296, 320, 336, CONTENTS_SOLID),
  ];

  return {
    name: 'synthetic_moat_test',
    title: 'Synthetic Moat Escape Arena',
    source: 'builtin',
    sky: 'dusk',
    gamemodeHint: 'ctf',
    teamColors: { 1: 'purple', 2: 'blue' },
    activeTeamCount: 2,
    bounds: { mins: [-528, -296, -32], maxs: [528, 296, 336] },
    faces: [],
    brushes,
    submodels: [],
    entities: [],
    spawns: [
      { origin: [-380, 0, 132], yaw: 0, team: 1 },
      { origin: [380, 0, 132], yaw: Math.PI, team: 2 },
    ],
    flags: [
      { id: 'flag_1', origin: [-420, 0, 130], team: 1 },
      { id: 'flag_2', origin: [420, 0, 130], team: 2 },
    ],
    bases: [
      { team: 1, mins: [-480, -120, 104], maxs: [-320, 120, 256], center: [-400, 0, 132] },
      { team: 2, mins: [320, -120, 104], maxs: [480, 120, 256], center: [400, 0, 132] },
    ],
    pickups: [],
    doors: [],
  };
}

/**
 * Clean-room synthetic ramp vs vertical-wall testbed:
 * - Lane Y > 0 (`Y=[40..200]`): smooth 45-degree ramp X=[0..140], Z=[0..140] -> upper deck X=[140..360], Z=140
 * - Lane Y < 0 (`Y=[-200..-40]`): sheer 56u vertical bunker wall X=[60..140], Z=[0..56]
 */
function buildSyntheticRampAndWallMap(): BspMapData {
  const brushes: BspBrush[] = [
    makeBoxBrush(0, -256, 400, -256, 256, -32, 0, CONTENTS_SOLID),
    makeRampBrush(1, 0, 140, 40, 200, 0, 0, 140),
    makeBoxBrush(2, 140, 380, 40, 200, 0, 140, CONTENTS_SOLID),
    makeBoxBrush(3, 60, 140, -200, -40, 0, 56, CONTENTS_SOLID),
  ];

  return {
    name: 'synthetic_ramp_wall_test',
    title: 'Synthetic Ramp vs Wall Arena',
    source: 'builtin',
    sky: 'dusk',
    gamemodeHint: 'ctf',
    teamColors: { 1: 'purple', 2: 'blue' },
    activeTeamCount: 2,
    bounds: { mins: [-256, -256, -32], maxs: [400, 256, 320] },
    faces: [],
    brushes,
    submodels: [],
    entities: [],
    spawns: [
      { origin: [-120, 120, 32], yaw: 0, team: 1 },
      { origin: [280, 120, 172], yaw: Math.PI, team: 2 },
    ],
    flags: [],
    bases: [],
    pickups: [],
    doors: [],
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

describe('Wave 10 — Top-12 Classic Map NavGraph, Moat/Ramp Escape & Mode Behavior Audit', () => {
  it('1. portable moat-exit heuristic probes water surface, links bank exits, and lets submerged bots swim & water-jump out cleanly', () => {
    const map = buildSyntheticMoatMap();
    const world = new MatchWorld('w10_moat_synth', 'SynthMoat', map, 'ctf');
    const collider = world.collider;

    // Water surface probe locates exact top of moat water (Z = 88) and returns NaN on dry banks
    const surfZ = probeWaterSurfaceZ(20, 0, 26, collider);
    expect(Number.isFinite(surfZ)).toBe(true);
    expect(surfZ).toBeGreaterThanOrEqual(84);
    expect(surfZ).toBeLessThanOrEqual(92);
    expect(Number.isNaN(probeWaterSurfaceZ(-380, 0, 158, collider))).toBe(true);

    // Bank exit probe climbs from moat floor (Z=26, water surface Z=88) up onto east dry bank (Z=104 -> stand Z~130)!
    const exitPos: Vec3 = [0, 0, 0];
    const exitFlags = tryWaterExitStepInto(20, 0, 26, 96, 0, collider, exitPos);
    expect(exitFlags).toBeGreaterThan(0);
    expect((exitFlags & EDGE_WATER_EXIT) !== 0).toBe(true);
    expect(exitPos[2]).toBeGreaterThanOrEqual(124);

    // Pure dry ramp climber MUST reject the 104u vertical moat wall!
    expect(tryRampClimbStepInto(20, 0, 26, 96, 0, collider, exitPos)).toBe(-1);

    // Full BspNavGraph builds a single connected component spanning west bank <-> moat <-> east bank!
    const bots = new BotDirector(world);
    const nav = bots.nav;
    expect(nav.nodes.length).toBeGreaterThan(15);
    let mainCount = 0;
    for (let i = 0; i < nav.nodes.length; i++) {
      if (nav.componentId[i] === nav.mainComponent) mainCount++;
    }
    expect(mainCount).toBe(nav.nodes.length);

    // Drop a live Team 1 bot onto the deep moat floor (Z=26) -> bot swims up and water-jumps cleanly onto east bank!
    const swimmer = world.addPlayer('b_swim', bots.nextBotCallsign(), true, 1);
    swimmer.pmove.origin = [10, 0, 26];
    swimmer.pmove.velocity = [0, 0, 0];

    let climbedOut = false;
    for (let t = 0; t < SIM_TICK_RATE * 5; t++) {
      bots.updateBots();
      world.step();
      if (swimmer.pmove.origin[2] >= 122) {
        climbedOut = true;
        break;
      }
    }
    expect(climbedOut).toBe(true);
  });

  it('2. portable multi-substep ramp probe climbs continuous 45-degree ramps across coarse 112u cells while strictly rejecting 56u vertical bunker walls', () => {
    const map = buildSyntheticRampAndWallMap();
    const collider = new BspCollider(map);
    const outPos: Vec3 = [0, 0, 0];

    // Continuous 45-degree ramp across a 112u coarse nav cell (X = -20 -> +92, clear of ramp toe at X=0!)
    const rampFlags = tryRampClimbStepInto(-20, 120, 26, 92, 120, collider, outPos);
    expect(rampFlags).toBeGreaterThanOrEqual(0);
    expect(outPos[2]).toBeGreaterThan(115);

    // Sheer 56u vertical bunker wall across the exact same 112u horizontal span MUST be rejected!
    const wallFlags = tryRampClimbStepInto(16, -120, 26, 128, -120, collider, outPos);
    expect(wallFlags).toBe(-1);

    // BspNavGraph builds a bidirectional path from lower floor up the 45-degree ramp onto the Z=140 upper deck!
    const nav = new BspNavGraph(map, collider);
    const path = nav.findPath([-100, 120, 26], [280, 120, 166]);
    expect(path.length).toBeGreaterThanOrEqual(2);
    expect(path[path.length - 1][2]).toBeGreaterThanOrEqual(150);
  });

  it('3. modeBehaviors snaps KOTH, Siege & Pong goals clear of solid curved/angled bunkers without altering open-lane goals', () => {
    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('w10_bunker_snap', 'BunkerSnap', map, 'koth');
    const bots = new BotDirector(world);
    const b1 = world.addPlayer('b1', bots.nextBotCallsign(), true, 1);
    const goal = makeEmptyGoal();
    const myNode = bots.nav.nearestNode(b1.pmove.origin);
    const myComp = myNode >= 0 ? bots.nav.componentId[myNode] : bots.nav.mainComponent;

    // Inside builtin_speedball's solid center X-bunker ([0, 0, 26]) -> MUST snap out to clear walkable nav node!
    const snapped = snapModeGoalToClearNavInto(world, bots.nav, 0, 0, 26, myComp, goal);
    expect(snapped).toBe(true);
    expect(Math.hypot(goal.goalX, goal.goalY)).toBeGreaterThan(40);

    // In unobstructed north side lane ([0, 260, 26]) -> MUST preserve exact coordinates untouched!
    const kept = snapModeGoalToClearNavInto(world, bots.nav, 0, 260, 26, myComp, goal);
    expect(kept).toBe(false);
    expect(goal.goalX).toBe(0);
    expect(goal.goalY).toBe(260);

    // Live KOTH hill centered right on the center X-bunker -> hill_rusher routes to clear exterior nav point, never stuck inside solid!
    const kothState: ModeRuntimeState = {
      kind: 'koth',
      scoreLimit: 60,
      hillOrigin: [0, 0, 26],
      hillRadius: 160,
      hillOwnerTeam: 0,
      hillContested: false,
    };
    const tr = createTraceResult();
    chooseWave6ModeGoalInto(
      {
        world,
        nav: bots.nav,
        modeKind: 'koth',
        modeState: kothState,
        bot: b1,
        players: [...world.players.values()],
        teamBaseCenters: [null, [-1080, 0, 100], [1080, 0, 100], null, null],
        arenaCenterX: 0,
        arenaCenterY: 0,
        now: 1000,
        teamOrd: 0,
        teamBotCount: 1,
        isDesignatedSweeper: false,
        assignedLane: 0,
        nextGrenadeTryMs: 0,
        nextSmokeTryMs: 0,
      },
      goal,
    );
    const checkTr = world.collider.traceBoxInto(
      PLAYER_MINS,
      PLAYER_STAND_MAXS,
      [goal.goalX, goal.goalY, goal.goalZ + 6],
      [goal.goalX, goal.goalY, goal.goalZ - 16],
      MASK_PLAYERSOLID,
      tr,
    );
    expect(checkTr.startsolid).toBe(false);
  });

  it('4. Top-12 classic DP2 maps audit: single-component navgraphs, 0 solid spawns, grounded reachable flags, and 0 river sink traps', () => {
    const repo = new MapRepository();
    const tr = createTraceResult();
    const loadedMaps: BspMapData[] = [];
    for (const name of TOP_12_CLASSIC_MAPS) {
      const m = repo.getMap(name);
      if (m) loadedMaps.push(m);
    }
    if (loadedMaps.length === 0) {
      loadedMaps.push(buildBuiltinSpeedballMap());
    }

    for (const map of loadedMaps) {
      const world = new MatchWorld(`w10_nav_${map.name}`, map.name, map, 'ctf');
      const bots = new BotDirector(world);
      const nav = bots.nav;
      const n = nav.nodes.length;
      expect(n, `${map.name}: nav nodes`).toBeGreaterThanOrEqual(120);

      // Single-component / >= 98% main-component reachability (catches pbcup_renoir narrow T-corridor spawns & castle1 water!)
      let mainCount = 0;
      for (let i = 0; i < n; i++) {
        if (nav.componentId[i] === nav.mainComponent) mainCount++;
      }
      expect(mainCount / n, `${map.name}: main component ratio`).toBeGreaterThanOrEqual(0.98);

      // Zero solid-embedded playable spawns & all playable spawns reachable in mainComponent
      const jailOrigins = map.entities
        .filter((e) => e.origin && e.properties.jail === '1')
        .map((e) => e.origin!);
      let solidSpawns = 0;
      let unreachableSpawns = 0;
      for (const s of map.spawns) {
        const isJail = jailOrigins.some(
          (j) =>
            Math.abs(j[0] - s.origin[0]) < 8 &&
            Math.abs(j[1] - s.origin[1]) < 8 &&
            Math.abs(j[2] - s.origin[2]) < 24,
        );
        if (isJail) continue;
        const r = world.collider.traceBoxInto(
          PLAYER_MINS,
          PLAYER_STAND_MAXS,
          s.origin,
          [s.origin[0], s.origin[1], s.origin[2] - 2],
          MASK_PLAYERSOLID,
          tr,
        );
        if (r.startsolid || r.allsolid) solidSpawns++;
        const nn = nav.nearestNode(s.origin);
        if (nn < 0 || nav.componentId[nn] !== nav.mainComponent) unreachableSpawns++;
      }
      expect(solidSpawns, `${map.name}: solid spawns`).toBe(0);
      expect(unreachableSpawns, `${map.name}: non-main spawns`).toBe(0);

      // All flags floor-grounded (stand, duck, or ray check) & reachable in mainComponent
      for (const fl of world.flags) {
        const rDuck = world.collider.traceBoxInto(
          PLAYER_MINS,
          PLAYER_DUCK_MAXS,
          [fl.origin[0], fl.origin[1], fl.origin[2] + 12],
          [fl.origin[0], fl.origin[1], fl.origin[2] - 256],
          MASK_PLAYERSOLID,
          tr,
        );
        const rRay = world.collider.traceRayInto(
          [fl.origin[0], fl.origin[1], fl.origin[2] + 8],
          [fl.origin[0], fl.origin[1], fl.origin[2] - 256],
          MASK_PLAYERSOLID,
          tr,
        );
        expect(rDuck.hit || rRay.hit, `${map.name}: flag ${fl.id} grounded`).toBe(true);
        const fn = nav.nearestNode(fl.origin);
        expect(fn, `${map.name}: flag ${fl.id} nav node`).toBeGreaterThanOrEqual(0);
        expect(nav.componentId[fn], `${map.name}: flag ${fl.id} in mainComponent`).toBe(nav.mainComponent);
      }

      // River/moat directed-exit verification on midnight2 (0 river sink traps!)
      if (map.name === 'midnight2' && world.flags.length > 0) {
        const rev: number[][] = Array.from({ length: n }, () => []);
        for (let u = 0; u < n; u++) {
          for (const v of nav.nodes[u].neighbors) rev[v].push(u);
        }
        const hub = nav.nearestNode(world.flags[0].origin);
        const fwd = new Uint8Array(n);
        const bwd = new Uint8Array(n);
        const q = [hub];
        fwd[hub] = 1;
        while (q.length) {
          const u = q.shift()!;
          for (const v of nav.nodes[u].neighbors) {
            if (!fwd[v]) { fwd[v] = 1; q.push(v); }
          }
        }
        q.push(hub);
        bwd[hub] = 1;
        while (q.length) {
          const u = q.shift()!;
          for (const v of rev[u]) {
            if (!bwd[v]) { bwd[v] = 1; q.push(v); }
          }
        }
        let sinkOnly = 0;
        for (let u = 0; u < n; u++) {
          if (fwd[u] && !bwd[u]) sinkOnly++;
        }
        expect(sinkOnly, 'midnight2: river sink traps').toBe(0);
      }
    }
  });

  it('5. Top-12 classic DP2 maps 8-bot simulation: 0 NaN/void, 0 permanently stuck bots, and <0.15ms/tick average AI budget', () => {
    const repo = new MapRepository();
    const scenarios: { map: BspMapData; mode: GameMode }[] = [];

    for (const name of TOP_12_CLASSIC_MAPS) {
      const m = repo.getMap(name);
      if (!m) continue;
      scenarios.push({ map: m, mode: 'ctf' });
      if (name === 'pbcup' || name === 'castle1' || name === 'midnight2') {
        scenarios.push({ map: m, mode: 'koth' });
      }
      if (name === 'siegecastle' || name === 'italy') {
        scenarios.push({ map: m, mode: 'siege' });
      }
      if (name === 'airtime' || name === 'pbcup_2fort5' || name === 'midnight2') {
        scenarios.push({ map: m, mode: 'pong' });
      }
    }
    if (scenarios.length === 0) {
      const builtin = buildBuiltinSpeedballMap();
      scenarios.push(
        { map: builtin, mode: 'ctf' },
        { map: builtin, mode: 'koth' },
        { map: builtin, mode: 'siege' },
        { map: builtin, mode: 'pong' },
      );
    }

    const ticks = SIM_TICK_RATE * 5; // 5s per scenario (320 ticks)
    let totalAiMs = 0;
    let totalTicks = 0;

    for (const { map, mode } of scenarios) {
      const world = new MatchWorld(`w10_sim_${map.name}_${mode}`, map.name, map, mode);
      const bots = new BotDirector(world);
      const teams = world.activeTeamCount === 4 ? ([1, 2, 3, 4] as const) : ([1, 2] as const);
      const perTeam = Math.floor(8 / teams.length);
      const botList = [];
      for (const t of teams) {
        for (let k = 0; k < perTeam; k++) {
          botList.push(world.addPlayer(`b_${t}_${k}`, bots.nextBotCallsign(), true, t));
        }
      }

      const prevPos = new Map<string, Vec3>();
      const windowPos = new Map<string, Vec3>();
      const travel = new Map<string, number>();
      const stallCount = new Map<string, number>();
      for (const b of botList) {
        prevPos.set(b.id, [b.pmove.origin[0], b.pmove.origin[1], b.pmove.origin[2]]);
        windowPos.set(b.id, [b.pmove.origin[0], b.pmove.origin[1], b.pmove.origin[2]]);
        travel.set(b.id, 0);
        stallCount.set(b.id, 0);
      }

      let scenarioAiMs = 0;
      for (let t = 0; t < ticks; t++) {
        const t0 = performance.now();
        bots.updateBots();
        scenarioAiMs += performance.now() - t0;
        world.step();

        for (const b of botList) {
          if (!b.alive) continue;
          const [x, y, z] = b.pmove.origin;
          expect(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z), `${map.name}/${mode} NaN`).toBe(true);
          expect(z, `${map.name}/${mode} void floor`).toBeGreaterThan(map.bounds.mins[2] - 256);
          expect(z, `${map.name}/${mode} void ceiling`).toBeLessThan(map.bounds.maxs[2] + 512);

          const pp = prevPos.get(b.id)!;
          const d = Math.hypot(x - pp[0], y - pp[1]);
          if (d < 300) travel.set(b.id, (travel.get(b.id) ?? 0) + d);
          pp[0] = x; pp[1] = y; pp[2] = z;

          if (t > 0 && t % 80 === 0) {
            const wp = windowPos.get(b.id)!;
            if (Math.hypot(x - wp[0], y - wp[1]) < 32) {
              stallCount.set(b.id, (stallCount.get(b.id) ?? 0) + 1);
            }
            wp[0] = x; wp[1] = y; wp[2] = z;
          }
        }
      }

      let permStuck = 0;
      for (const b of botList) {
        if ((stallCount.get(b.id) ?? 0) >= 3 || (travel.get(b.id) ?? 0) < 120) {
          permStuck++;
        }
      }
      expect(permStuck, `${map.name}/${mode} permanently stuck bots`).toBe(0);
      totalAiMs += scenarioAiMs;
      totalTicks += ticks;
    }

    const avgAiMsPerTick = totalAiMs / Math.max(1, totalTicks);
    expect(avgAiMsPerTick).toBeLessThan(0.15);
  });

  it('6. live water-moat drop-in escape on classic water maps (midnight2, siegecastle, pbcup_renoir)', () => {
    const repo = new MapRepository();
    const waterCases: readonly { name: string; drop: Vec3 }[] = [
      { name: 'midnight2', drop: [-820, 180, 38] },
      { name: 'siegecastle', drop: [609, 1457, -88] },
      { name: 'pbcup_renoir', drop: [-160, 208, -358] },
    ];

    let ranVaultCase = false;
    for (const tc of waterCases) {
      const map = repo.getMap(tc.name);
      if (!map) continue;
      ranVaultCase = true;

      const world = new MatchWorld(`w10_moat_${tc.name}`, tc.name, map, 'ctf');
      const bots = new BotDirector(world);
      const bot = world.addPlayer('swimmer', bots.nextBotCallsign(), true, 1);
      bot.pmove.origin = [tc.drop[0], tc.drop[1], tc.drop[2]];
      bot.pmove.velocity = [0, 0, 0];

      let exitedWater = false;
      for (let t = 0; t < SIM_TICK_RATE * 6; t++) {
        bots.updateBots();
        world.step();
        const p = bot.pmove.origin;
        const cFeet = world.collider.pointContents([p[0], p[1], p[2] - 8]);
        const cWaist = world.collider.pointContents([p[0], p[1], p[2] + 8]);
        if (((cFeet | cWaist) & CONTENTS_WATER) === 0 && p[2] > tc.drop[2] + 10) {
          exitedWater = true;
          break;
        }
      }
      expect(exitedWater, `${tc.name}: bot exited water basin onto dry land`).toBe(true);
    }

    // Portable fallback assertion if offline without local pball vault
    if (!ranVaultCase) {
      const map = buildSyntheticMoatMap();
      const world = new MatchWorld('w10_moat_fallback', 'FallbackMoat', map, 'ctf');
      const bots = new BotDirector(world);
      const bot = world.addPlayer('swimmer', bots.nextBotCallsign(), true, 1);
      bot.pmove.origin = [10, 0, 26];
      let climbed = false;
      for (let t = 0; t < SIM_TICK_RATE * 5; t++) {
        bots.updateBots();
        world.step();
        if (bot.pmove.origin[2] >= 122) {
          climbed = true;
          break;
        }
      }
      expect(climbed).toBe(true);
    }
  });
});
