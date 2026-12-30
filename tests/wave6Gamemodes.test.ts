import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  BspBaseZone,
  BspFlagPoint,
  BspMapData,
  BspSpawnPoint,
  TeamId,
  Vec3,
  buildBuiltinSpeedballMap,
  parseBsp,
} from '../packages/bsp/src/index.js';
import {
  BinaryDecodeContext,
  GameMode,
  KOTH_CAPTURE_SEC,
  KOTH_HILL_RADIUS,
  KOTH_RESPAWN_MS,
  KOTH_TICK_MS,
  MatchWorld,
  ModeRuntimeState,
  OP_BINARY_SNAPSHOT,
  PONG_GOAL_RADIUS,
  PONG_ORB_RADIUS,
  PONG_RESPAWN_MS,
  ROUND_FLAG_MODE_STATE,
  SIEGE_ATTACKER_RESPAWN_MS,
  SIEGE_BREACH_SEC,
  SIEGE_DEFENDER_RESPAWN_MS,
  SIEGE_INTERMISSION_MS,
  SIEGE_OBJECTIVE_RADIUS,
  SIEGE_ROUND_TIME_MS,
  SIM_TICK_RATE,
  ServerMessage,
  SplatEvent,
  TDM_RESPAWN_MS,
  decodeBinarySnapshot,
  encodeBinarySnapshot,
  getEffectiveScoreLimit,
  isGameMode,
  isSpectateMode,
} from '../packages/sim/src/index.js';
import { createDp3Server } from '../apps/server/src/index.js';

const LOCAL_PBALL_DIR =
  process.env.DP3_PBALL_DIR || path.resolve(process.cwd(), '../DP3/DP3-RTX-main/Q2RTX/pball');

function makeMinimalIbspV38(entitiesText = ''): Uint8Array {
  const entBytes = new TextEncoder().encode(entitiesText ? `${entitiesText}\0` : '\0');
  const headerLen = 8 + 19 * 8; // 160 bytes
  const buf = new Uint8Array(headerLen + entBytes.byteLength);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, 0x50534249, true); // 'IBSP'
  dv.setInt32(4, 38, true); // Q2 IBSP v38
  // Lump 0 = entities
  dv.setInt32(8, headerLen, true);
  dv.setInt32(12, entBytes.byteLength, true);
  for (let i = 1; i < 19; i++) {
    dv.setInt32(8 + i * 8, headerLen + entBytes.byteLength, true);
    dv.setInt32(12 + i * 8, 0, true);
  }
  buf.set(entBytes, headerLen);
  return buf;
}

function makeDecodeCtx(world: MatchWorld): BinaryDecodeContext {
  const meta = world.buildMetaMessage([world.getSummary(8)]);
  return {
    slotToPlayer: new Map(meta.roster.map((r) => [r.slot, r])),
    flagIds: meta.flagIds,
    platIds: meta.platIds,
    doorIds: meta.doorIds,
    breakableIds: meta.breakableIds,
    roomId: meta.roomId,
    mapName: meta.mapName,
    mapTitle: meta.mapTitle,
    mode: meta.mode,
    activeTeamCount: meta.activeTeamCount,
    teamColors: meta.teamColors,
    pickupMask: meta.pickupMask,
    settings: meta.settings,
    matchOver: meta.matchOver,
    voteState: meta.voteState,
    mvpId: meta.mvpId,
    scrim: meta.scrim,
  };
}

function buildSynthetic4TeamMap(): BspMapData {
  const base = buildBuiltinSpeedballMap();
  const spawns: BspSpawnPoint[] = [
    { origin: [-900, 260, 26], yaw: 0, team: 1 },
    { origin: [-900, -260, 26], yaw: 0, team: 1 },
    { origin: [900, 260, 26], yaw: Math.PI, team: 2 },
    { origin: [900, -260, 26], yaw: Math.PI, team: 2 },
    { origin: [0, 560, 26], yaw: -Math.PI / 2, team: 3 },
    { origin: [-140, 560, 26], yaw: -Math.PI / 2, team: 3 },
    { origin: [0, -560, 26], yaw: Math.PI / 2, team: 4 },
    { origin: [140, -560, 26], yaw: Math.PI / 2, team: 4 },
  ];
  const flags: BspFlagPoint[] = [
    { id: 'flag_0', origin: [-1020, 0, 48], team: 1 },
    { id: 'flag_1', origin: [1020, 0, 48], team: 2 },
    { id: 'flag_2', origin: [0, 560, 48], team: 3 },
    { id: 'flag_3', origin: [0, -560, 48], team: 4 },
  ];
  const bases: BspBaseZone[] = [
    { team: 1, mins: [-1140, -120, 0], maxs: [-900, 120, 140], center: [-1020, 0, 48] },
    { team: 2, mins: [900, -120, 0], maxs: [1140, 120, 140], center: [1020, 0, 48] },
    { team: 3, mins: [-120, 480, 0], maxs: [120, 640, 140], center: [0, 560, 48] },
    { team: 4, mins: [-120, -640, 0], maxs: [120, -480, 140], center: [0, -560, 48] },
  ];

  return {
    ...base,
    name: 'synthetic_4team_w6',
    title: 'Synthetic 4-Team Wave 6',
    activeTeamCount: 4,
    teamColors: { 1: 'red', 2: 'blue', 3: 'yellow', 4: 'purple' },
    spawns,
    flags,
    bases,
  };
}

function buildOpenPongCourtMap(): BspMapData {
  const base = buildBuiltinSpeedballMap();
  // Keep only the arena floor + 4 perimeter walls (first 5 brushes) for an unobstructed Pong court
  const flatBrushes = base.brushes.slice(0, 5);
  return {
    ...base,
    name: 'synthetic_pong_court',
    title: 'Synthetic Open Pong Court',
    brushes: flatBrushes,
    flags: [
      { id: 'flag_t1', origin: [-700, 0, 48], team: 1 },
      { id: 'flag_t2', origin: [700, 0, 48], team: 2 },
    ],
    bases: [
      { team: 1, mins: [-800, -120, 0], maxs: [-600, 120, 140], center: [-700, 0, 48] },
      { team: 2, mins: [600, -120, 0], maxs: [800, 120, 140], center: [700, 0, 48] },
    ],
    spawns: [
      { origin: [-560, 0, 26], yaw: 0, team: 1 },
      { origin: [560, 0, 26], yaw: Math.PI, team: 2 },
    ],
  };
}

function fireCleanKill(world: MatchWorld, shooterId: string, victimId: string): void {
  const shooter = world.players.get(shooterId)!;
  const victim = world.players.get(victimId)!;
  world.switchMarker(shooter, 'carbine');
  shooter.barrel = 'steel';
  shooter.ammo = 200;
  shooter.co2 = shooter.co2Max;
  shooter.nextFireMs = 0;

  shooter.pmove.origin = [-320, 260, 24.05];
  shooter.pmove.velocity = [0, 0, 0];
  victim.pmove.origin = [-150, 260, 24.05];
  victim.pmove.velocity = [0, 0, 0];

  world.applyHumanInput(shooterId, {
    seq: world.tick + 1,
    dtMs: 16,
    forward: 0,
    right: 0,
    yaw: 0,
    pitch: 0,
    jump: false,
    crouch: false,
    fire: true,
  });

  for (let t = 0; t < 20 && victim.alive && !world.matchOver; t++) {
    world.step();
  }

  world.applyHumanInput(shooterId, {
    seq: world.tick + 2,
    dtMs: 16,
    forward: 0,
    right: 0,
    yaw: 0,
    pitch: 0,
    jump: false,
    crouch: false,
    fire: false,
  });
}

describe('Wave 6 #1 — BSP target_speaker Parsing', () => {
  it('returns empty speakers [] for builtin_speedball and validates synthetic entity override edge cases', () => {
    const builtin = buildBuiltinSpeedballMap();
    expect(Array.isArray(builtin.speakers)).toBe(true);
    expect(builtin.speakers).toEqual([]);

    const entOverride = [
      `{ "classname" "worldspawn" "message" "Speaker Test" }`,
      `{ "classname" "target_speaker" "origin" "100 -200 64" "noise" "sound\\world\\wind.wav" "spawnflags" "1" "attenuation" "2.5" "volume" "0.75" }`,
      `{ "classname" "TARGET_SPEAKER" "origin" "-50 25.5 12" "noise" "///ambient\\cricket.wav" "spawnflags" "2.9" "attenuation" "-1" "volume" "3.5" }`,
      `{ "classname" "target_speaker" "origin" "0 0 32" "noise" "world/drip.wav" "volume" "-0.4" }`,
      `{ "classname" "target_speaker" "origin" "10 20 30" "noise" "   " }`, // skipped: empty noise
      `{ "classname" "target_speaker" "noise" "world/orphan.wav" }`, // skipped: missing origin
      `{ "classname" "target_speaker" "origin" "not a vec" "noise" "world/bad.wav" }`, // skipped: bad origin
    ].join('\n');

    const parsed = parseBsp(makeMinimalIbspV38(), 'synthetic_speakers', entOverride);
    expect(parsed.speakers.length).toBe(3);

    expect(parsed.speakers[0]).toEqual({
      origin: [100, -200, 64],
      noise: 'sound/world/wind.wav',
      spawnflags: 1,
      attenuation: 2.5,
      volume: 0.75,
    });
    expect(parsed.speakers[1]).toEqual({
      origin: [-50, 25.5, 12],
      noise: 'ambient/cricket.wav',
      spawnflags: 2,
      attenuation: -1,
      volume: 1,
    });
    expect(parsed.speakers[2]).toEqual({
      origin: [0, 0, 32],
      noise: 'world/drip.wav',
      spawnflags: 0,
      attenuation: 1,
      volume: 0,
    });
  });

  it('parses exact target_speaker counts and valid metadata from real mounted DP2 BSPs when present', () => {
    const mapsDir = path.join(LOCAL_PBALL_DIR, 'maps');
    if (!fs.existsSync(mapsDir)) return;

    const expectedCounts: readonly [string, number][] = [
      ['midnight2', 19],
      ['midnight', 8],
      ['siegecastle', 3],
      ['dsc', 3],
    ];

    for (const [mapName, expectedCount] of expectedCounts) {
      const bspPath = path.join(mapsDir, `${mapName}.bsp`);
      if (!fs.existsSync(bspPath)) continue;

      const parsed = parseBsp(new Uint8Array(fs.readFileSync(bspPath)), mapName);
      expect(parsed.speakers.length, `${mapName}.bsp speaker count`).toBe(expectedCount);

      for (const sp of parsed.speakers) {
        expect(sp.noise.length, `${mapName} non-empty noise`).toBeGreaterThan(0);
        expect(sp.noise.includes('\\'), `${mapName} forward-slash noise: ${sp.noise}`).toBe(false);
        expect(sp.noise.startsWith('/'), `${mapName} trimmed leading slash: ${sp.noise}`).toBe(false);
        expect(sp.noise, `${mapName} trimmed noise`).toBe(sp.noise.trim());
        expect(sp.origin.length).toBe(3);
        expect(sp.origin.every((n) => Number.isFinite(n)), `${mapName} finite origin`).toBe(true);
        expect(Number.isInteger(sp.spawnflags), `${mapName} integer spawnflags`).toBe(true);
        expect(Number.isFinite(sp.attenuation), `${mapName} finite attenuation`).toBe(true);
        expect(sp.volume, `${mapName} volume >= 0`).toBeGreaterThanOrEqual(0);
        expect(sp.volume, `${mapName} volume <= 1`).toBeLessThanOrEqual(1);
      }
    }
  });
});

describe('Wave 6 #2 — Classic DP2 KOTH (King of the Hill)', () => {
  it('auto-derives floor-snapped hill, captures in 2.5s, pauses on contest, scores +1/1.5s, and ends at scoreLimit', () => {
    expect(isGameMode('koth')).toBe(true);
    expect(getEffectiveScoreLimit('koth')).toBe(60);

    const map = buildBuiltinSpeedballMap();

    // Default scoreLimit = 60 check
    const defaultKoth = new MatchWorld('koth_default', 'KothDefault', map, 'koth');
    const defaultSnap = defaultKoth.buildSnapshot([], []);
    expect(defaultKoth.flags.length).toBe(0);
    expect(defaultSnap.modeState?.kind).toBe('koth');
    expect(defaultSnap.modeState?.scoreLimit).toBe(60);
    expect(defaultSnap.modeState?.hillRadius).toBe(KOTH_HILL_RADIUS);
    expect(defaultSnap.modeState?.hillRadius).toBe(144);
    expect(defaultSnap.modeState?.hillOrigin).toBeDefined();
    expect(defaultSnap.modeState!.hillOrigin!.every((n) => Number.isFinite(n))).toBe(true);
    // On builtin_speedball, midfield (0, 0) snaps cleanly above the center X bunker top (z = 84 + 24 = 108)
    expect(defaultSnap.modeState!.hillOrigin![0]).toBeCloseTo(0, 1);
    expect(defaultSnap.modeState!.hillOrigin![1]).toBeCloseTo(0, 1);
    expect(defaultSnap.modeState!.hillOrigin![2]).toBeCloseTo(108, 1);

    // Full gameplay lifecycle with small scoreLimit override (3)
    const world = new MatchWorld('koth_live', 'KothLive', map, 'koth', {
      scoreLimit: 3,
      ruleset: 'q2_un_nerfed',
      lagCompMode: 'off',
    });
    const p1 = world.addPlayer('h1', 'HillKing', false, 1);
    const p2 = world.addPlayer('h2', 'Challenger', false, 2);

    const hill = world.buildSnapshot([], []).modeState!.hillOrigin!;
    const parkOutside = (pl: typeof p1, x: number) => {
      pl.pmove.origin = [x, 260, 24.05];
      pl.pmove.velocity = [0, 0, 0];
    };
    const placeOnHill = (pl: typeof p1, dx = 0) => {
      pl.pmove.origin = [hill[0] + dx, hill[1], hill[2] + 2];
      pl.pmove.velocity = [0, 0, 0];
    };

    // Place p1 on hill, p2 far away -> step 1.25s (half capture = 80 ticks)
    placeOnHill(p1, 0);
    parkOutside(p2, 600);
    for (let t = 0; t < 80; t++) {
      placeOnHill(p1, 0);
      parkOutside(p2, 600);
      world.step();
    }
    const midCap = world.buildSnapshot([], []).modeState!;
    expect(midCap.hillOwnerTeam).toBe(0);
    expect(midCap.hillCapturingTeam).toBe(1);
    expect(midCap.hillContested).toBe(false);
    expect(midCap.hillCaptureProgress!).toBeCloseTo(0.5, 1);

    // Enemy p2 enters hill -> contested! Capture progress MUST freeze completely!
    const progressBeforeContest = midCap.hillCaptureProgress!;
    for (let t = 0; t < 40; t++) {
      placeOnHill(p1, -24);
      placeOnHill(p2, 24);
      world.step();
    }
    const contestedCap = world.buildSnapshot([], []).modeState!;
    expect(contestedCap.hillContested).toBe(true);
    expect(contestedCap.hillOwnerTeam).toBe(0);
    expect(contestedCap.hillCaptureProgress!).toBeCloseTo(progressBeforeContest, 4);

    // Enemy p2 leaves hill -> remaining ~1.25s (82 ticks) finishes capture at 2.5s total!
    const remainingCapTicks = Math.ceil(((KOTH_CAPTURE_SEC * 0.5 + 0.05) * SIM_TICK_RATE));
    for (let t = 0; t < remainingCapTicks; t++) {
      placeOnHill(p1, 0);
      parkOutside(p2, 600);
      world.step();
    }
    const ownedState = world.buildSnapshot([], []).modeState!;
    expect(ownedState.hillContested).toBe(false);
    expect(ownedState.hillOwnerTeam).toBe(1);
    expect(ownedState.hillCaptureProgress).toBe(1);
    expect(world.buildMetaMessage([]).announcements.some((a) => a.kind === 'mode')).toBe(true);

    // Uncontested owner scores +1 every 1.5s (96 ticks)
    const ticksPerPoint = Math.ceil((KOTH_TICK_MS / 1000) * SIM_TICK_RATE);
    expect(world.scores[1]).toBe(0);
    for (let t = 0; t < ticksPerPoint + 1; t++) {
      placeOnHill(p1, 0);
      parkOutside(p2, 600);
      world.step();
    }
    expect(world.scores[1]).toBe(1);

    // Enemy contests owned hill for 2.0s (> 1.5s tick) -> scoring MUST pause completely!
    for (let t = 0; t < 130; t++) {
      placeOnHill(p1, -24);
      placeOnHill(p2, 24);
      world.step();
    }
    expect(world.buildSnapshot([], []).modeState!.hillContested).toBe(true);
    expect(world.scores[1]).toBe(1);

    // Verify KOTH 3000ms respawn delay on elimination
    parkOutside(p1, -600);
    parkOutside(p2, 600);
    fireCleanKill(world, 'h1', 'h2');
    expect(p2.alive).toBe(false);
    const respawnRemaining = p2.respawnAtMs - world.serverTimeMs;
    expect(respawnRemaining).toBeLessThanOrEqual(KOTH_RESPAWN_MS);
    expect(respawnRemaining).toBeGreaterThan(KOTH_RESPAWN_MS - 40);

    // Uncontested hold reaches scoreLimit = 3 -> triggers matchOver + intermission!
    for (let t = 0; t < ticksPerPoint * 3 && !world.matchOver; t++) {
      placeOnHill(p1, 0);
      if (p2.alive) parkOutside(p2, 600);
      world.step();
    }
    expect(world.scores[1]).toBe(3);
    expect(world.matchOver).toBe(true);
    expect(world.roundState).toBe('intermission');
  });
});

describe('Wave 6 #3 — Classic DP2 TDM (Team Deathmatch — 2-Team & 4-Team)', () => {
  it('scores +1 per enemy frag with 2.5s respawn on both 2-team and 4-team maps and ends at scoreLimit', () => {
    expect(isGameMode('tdm')).toBe(true);
    expect(getEffectiveScoreLimit('tdm')).toBe(25);

    // 1. 2-Team TDM: default scoreLimit=25 check + 2.5s respawn + match end at override scoreLimit=2
    const map2 = buildBuiltinSpeedballMap();
    const tdmDefault = new MatchWorld('tdm_def', 'TdmDef', map2, 'tdm');
    expect(tdmDefault.flags.length).toBe(0);
    expect(tdmDefault.buildSnapshot([], []).modeState).toEqual({ kind: 'tdm', scoreLimit: 25 });

    const tdm2 = new MatchWorld('tdm_2t', 'Tdm2T', map2, 'tdm', {
      scoreLimit: 2,
      ruleset: 'q2_un_nerfed',
      lagCompMode: 'off',
    });
    const a1 = tdm2.addPlayer('a1', 'Alpha', false, 1);
    const b1 = tdm2.addPlayer('b1', 'Bravo', false, 2);

    fireCleanKill(tdm2, 'a1', 'b1');
    expect(b1.alive).toBe(false);
    expect(tdm2.scores[1]).toBe(1);
    expect(tdm2.scores[2]).toBe(0);
    expect(tdm2.matchOver).toBe(false);

    const respawnMs = b1.respawnAtMs - tdm2.serverTimeMs;
    expect(respawnMs).toBeLessThanOrEqual(TDM_RESPAWN_MS);
    expect(respawnMs).toBeGreaterThan(TDM_RESPAWN_MS - 40);

    // Wait 2.4s -> still dead; wait another 0.2s -> respawned cleanly!
    for (let t = 0; t < Math.floor(2.35 * SIM_TICK_RATE); t++) tdm2.step();
    expect(b1.alive).toBe(false);
    for (let t = 0; t < Math.ceil(0.3 * SIM_TICK_RATE) && !b1.alive; t++) tdm2.step();
    expect(b1.alive).toBe(true);

    // Second frag hits scoreLimit = 2 -> match ends cleanly!
    fireCleanKill(tdm2, 'a1', 'b1');
    expect(tdm2.scores[1]).toBe(2);
    expect(tdm2.matchOver).toBe(true);
    expect(tdm2.roundState).toBe('intermission');
    expect(a1.kills).toBe(2);

    // 2. 4-Team TDM: all 4 teams score independently and team 3 reaching scoreLimit=2 ends match!
    const tdm4 = new MatchWorld('tdm_4t', 'Tdm4T', buildSynthetic4TeamMap(), 'tdm', {
      scoreLimit: 2,
      ruleset: 'q2_un_nerfed',
      lagCompMode: 'off',
    });
    expect(tdm4.activeTeamCount).toBe(4);
    expect(tdm4.flags.length).toBe(0);
    const q1 = tdm4.addPlayer('q1', 'Red1', false, 1);
    const q2 = tdm4.addPlayer('q2', 'Blue2', false, 2);
    const q3 = tdm4.addPlayer('q3', 'Yel3', false, 3);
    const q4 = tdm4.addPlayer('q4', 'Purp4', false, 4);
    const parkAll4 = () => {
      q1.pmove.origin = [-800, -400, 24.05];
      q2.pmove.origin = [800, -400, 24.05];
      q3.pmove.origin = [-800, 400, 24.05];
      q4.pmove.origin = [800, 400, 24.05];
    };

    parkAll4();
    fireCleanKill(tdm4, 'q3', 'q4'); // Team 3 scores 1
    expect(tdm4.scores).toEqual({ 1: 0, 2: 0, 3: 1, 4: 0 });
    expect(tdm4.matchOver).toBe(false);

    parkAll4();
    fireCleanKill(tdm4, 'q2', 'q1'); // Team 2 scores 1
    expect(tdm4.scores).toEqual({ 1: 0, 2: 1, 3: 1, 4: 0 });
    expect(tdm4.matchOver).toBe(false);

    parkAll4();
    fireCleanKill(tdm4, 'q3', 'q2'); // Team 3 scores 2 -> hits scoreLimit!
    expect(tdm4.scores).toEqual({ 1: 0, 2: 1, 3: 2, 4: 0 });
    expect(tdm4.matchOver).toBe(true);
    expect(tdm4.roundState).toBe('intermission');
  });
});

describe('Wave 6 #4 — Classic DP2 Siege', () => {
  it('supports 3.0s breach win + side swap, defender timer hold win + side swap, defender wipe win, and wave respawns', () => {
    expect(isGameMode('siege')).toBe(true);
    expect(getEffectiveScoreLimit('siege')).toBe(5);

    const map = buildBuiltinSpeedballMap();

    // 1. Default scoreLimit = 5, attacker=1, defender=2, objective at Team 2 base, 90s clock
    const world = new MatchWorld('siege_main', 'SiegeMain', map, 'siege', {
      ruleset: 'q2_un_nerfed',
      lagCompMode: 'off',
    });
    expect(world.flags.length).toBe(0);
    const initState = world.buildSnapshot([], []).modeState!;
    expect(initState.kind).toBe('siege');
    expect(initState.scoreLimit).toBe(5);
    expect(initState.attackerTeam).toBe(1);
    expect(initState.defenderTeam).toBe(2);
    expect(initState.siegeObjectiveRadius).toBe(SIEGE_OBJECTIVE_RADIUS);
    expect(initState.siegeObjectiveRadius).toBe(128);
    expect(initState.siegeTimeRemainingMs).toBe(SIEGE_ROUND_TIME_MS);
    expect(initState.siegeObjectiveOrigin).toEqual(map.bases.find((b) => b.team === 2)!.center);

    const p1 = world.addPlayer('a1', 'Breacher', false, 1);
    const p2a = world.addPlayer('d1', 'Guard1', false, 2);
    const p2b = world.addPlayer('d2', 'Guard2', false, 2);

    const placeAt = (pl: typeof p1, pos: Vec3) => {
      pl.pmove.origin = [pos[0], pos[1], pos[2]];
      pl.pmove.velocity = [0, 0, 0];
    };
    const obj1 = initState.siegeObjectiveOrigin!;

    // Verify wave respawn timers while another defender remains alive (attacker 5500ms, defender 9500ms)
    placeAt(p2b, [800, 400, 24.05]);
    fireCleanKill(world, 'a1', 'd1');
    expect(p2a.alive).toBe(false);
    expect(world.roundState).toBe('active'); // d2 still alive
    const defRespawn = p2a.respawnAtMs - world.serverTimeMs;
    expect(defRespawn).toBeLessThanOrEqual(SIEGE_DEFENDER_RESPAWN_MS);
    expect(defRespawn).toBeGreaterThan(SIEGE_DEFENDER_RESPAWN_MS - 40);

    placeAt(p2b, [-150, 260, 24.05]);
    fireCleanKill(world, 'd2', 'a1');
    expect(p1.alive).toBe(false);
    const atkRespawn = p1.respawnAtMs - world.serverTimeMs;
    expect(atkRespawn).toBeLessThanOrEqual(SIEGE_ATTACKER_RESPAWN_MS);
    expect(atkRespawn).toBeGreaterThan(SIEGE_ATTACKER_RESPAWN_MS - 40);

    // Respawn everyone cleanly by advancing wave timer
    for (let t = 0; t < Math.ceil(10 * SIM_TICK_RATE) && (!p1.alive || !p2a.alive); t++) {
      placeAt(p2b, [600, 400, 24.05]);
      world.step();
    }
    expect(p1.alive).toBe(true);
    expect(p2a.alive).toBe(true);

    // 2. Attacker enters objective for 1.5s -> breach ~0.5; Defender enters -> breach pauses!
    for (let t = 0; t < 96; t++) {
      placeAt(p1, [obj1[0], obj1[1], obj1[2] + 2]);
      placeAt(p2a, [400, 400, 24.05]);
      placeAt(p2b, [400, -400, 24.05]);
      world.step();
    }
    const midBreach = world.buildSnapshot([], []).modeState!.siegeBreachProgress!;
    expect(midBreach).toBeCloseTo(0.5, 1);

    for (let t = 0; t < 40; t++) {
      placeAt(p1, [obj1[0] - 20, obj1[1], obj1[2] + 2]);
      placeAt(p2a, [obj1[0] + 20, obj1[1], obj1[2] + 2]);
      placeAt(p2b, [400, -400, 24.05]);
      world.step();
    }
    expect(world.buildSnapshot([], []).modeState!.siegeBreachProgress!).toBeCloseTo(midBreach, 4);

    // Defender leaves -> remaining 1.5s completes 3.0s breach -> Team 1 (Attackers) wins Round 1 (+1)!
    const finishTicks = Math.ceil((SIEGE_BREACH_SEC * 0.5 + 0.1) * SIM_TICK_RATE);
    for (let t = 0; t < finishTicks && world.roundState === 'active'; t++) {
      placeAt(p1, [obj1[0], obj1[1], obj1[2] + 2]);
      placeAt(p2a, [400, 400, 24.05]);
      placeAt(p2b, [400, -400, 24.05]);
      world.step();
    }
    expect(world.scores[1]).toBe(1);
    expect(world.scores[2]).toBe(0);
    expect(world.roundState).toBe('intermission');

    // Advance past 2200ms intermission -> Round 2 swaps attackerTeam <-> defenderTeam!
    const intermTicks = Math.ceil(((SIEGE_INTERMISSION_MS + 150) / 1000) * SIM_TICK_RATE);
    for (let t = 0; t < intermTicks && world.roundState === 'intermission'; t++) {
      world.step();
    }
    expect(world.roundState).toBe('active');
    expect(world.roundNumber).toBe(2);
    // Drain 3s pre-round freeze countdown if active
    for (let t = 0; t < 210 && world.roundCountdownMs > 0; t++) world.step();
    const r2State = world.buildSnapshot([], []).modeState!;
    expect(r2State.attackerTeam).toBe(2);
    expect(r2State.defenderTeam).toBe(1);
    expect(r2State.siegeObjectiveOrigin).toEqual(map.bases.find((b) => b.team === 1)!.center);
    expect(r2State.siegeBreachProgress).toBe(0);
    expect(r2State.siegeTimeRemainingMs).toBeGreaterThan(85_000);

    // 3. Defender hold until siegeTimeRemainingMs hits 0 -> Defenders (Team 1 in Round 2!) win round (+1) and swap back!
    const holdTicks = Math.ceil(((SIEGE_ROUND_TIME_MS + 200) / 1000) * SIM_TICK_RATE);
    for (let t = 0; t < holdTicks && world.roundState === 'active'; t++) {
      // Keep everyone safely away from Team 1 objective
      placeAt(p1, [0, 400, 24.05]);
      placeAt(p2a, [400, 400, 24.05]);
      placeAt(p2b, [400, -400, 24.05]);
      world.step();
    }
    expect(world.buildSnapshot([], []).modeState!.siegeTimeRemainingMs).toBe(0);
    expect(world.scores[1]).toBe(2); // Team 1 was Defender in Round 2!
    expect(world.roundState).toBe('intermission');

    for (let t = 0; t < intermTicks && world.roundState === 'intermission'; t++) world.step();
    for (let t = 0; t < 210 && world.roundCountdownMs > 0; t++) world.step();
    expect(world.roundNumber).toBe(3);
    expect(world.buildSnapshot([], []).modeState!.attackerTeam).toBe(1);
    expect(world.buildSnapshot([], []).modeState!.defenderTeam).toBe(2);

    // 4. Eliminating ALL Defenders wins round immediately for Attackers!
    const wipeWorld = new MatchWorld('siege_wipe', 'SiegeWipe', map, 'siege', {
      scoreLimit: 1,
      ruleset: 'q2_un_nerfed',
      lagCompMode: 'off',
    });
    wipeWorld.addPlayer('atk1', 'Attacker', false, 1);
    const def1 = wipeWorld.addPlayer('def1', 'SoleDefender', false, 2);
    fireCleanKill(wipeWorld, 'atk1', 'def1');
    expect(def1.alive).toBe(false);
    // Next tick sees 0 alive defenders out of 1 total defender -> Attackers win round & scoreLimit=1 ends match!
    if (!wipeWorld.matchOver) wipeWorld.step();
    expect(wipeWorld.scores[1]).toBe(1);
    expect(wipeWorld.matchOver).toBe(true);
    expect(wipeWorld.roundState).toBe('intermission');
  });
});

describe('Wave 6 #5 — Classic DP2 Paintball Pong', () => {
  it('spawns midfield orb, bounces with gravity & damping, responds to paintball impulse + player contact, scores goals & ends at scoreLimit', () => {
    expect(isGameMode('pong')).toBe(true);
    expect(getEffectiveScoreLimit('pong')).toBe(5);

    // 1. Default builtin_speedball setup + gravity/bounce/damping + respawn check
    const builtin = buildBuiltinSpeedballMap();
    const defaultPong = new MatchWorld('pong_def', 'PongDef', builtin, 'pong', {
      ruleset: 'q2_un_nerfed',
      lagCompMode: 'off',
    });
    expect(defaultPong.flags.length).toBe(0);
    const dState = defaultPong.buildSnapshot([], []).modeState!;
    expect(dState.kind).toBe('pong');
    expect(dState.scoreLimit).toBe(5);
    expect(dState.pongRadius).toBe(PONG_ORB_RADIUS);
    expect(dState.pongRadius).toBe(32);
    expect(dState.pongGoalRadius).toBe(PONG_GOAL_RADIUS);
    expect(dState.pongGoalRadius).toBe(112);
    expect(dState.pongLastTouchTeam).toBe(0);
    expect(dState.pongOrigin![0]).toBeCloseTo(0, 1);
    expect(dState.pongOrigin![1]).toBeCloseTo(0, 1);
    // Snaps above center X bunker (z = 84) + pongRadius (32) + 8 = 124
    expect(dState.pongOrigin![2]).toBeCloseTo(124, 1);

    // Verify gravity drop & bounce restitution (orb spawns 8u above surface, drops & bounces cleanly)
    let sawNegativeVz = false;
    let sawBouncePositiveVz = false;
    for (let t = 0; t < 40; t++) {
      defaultPong.step();
      const vz = defaultPong.buildSnapshot([], []).modeState!.pongVelocity![2];
      if (vz < -20) sawNegativeVz = true;
      if (sawNegativeVz && vz > 20) {
        sawBouncePositiveVz = true;
        break;
      }
    }
    expect(sawNegativeVz).toBe(true);
    expect(sawBouncePositiveVz).toBe(true);

    // Verify 2500ms respawn delay in Pong
    const dp1 = defaultPong.addPlayer('dp1', 'P1', false, 1);
    const dp2 = defaultPong.addPlayer('dp2', 'P2', false, 2);
    fireCleanKill(defaultPong, 'dp1', 'dp2');
    expect(dp2.alive).toBe(false);
    const pongRespawn = dp2.respawnAtMs - defaultPong.serverTimeMs;
    expect(pongRespawn).toBeLessThanOrEqual(PONG_RESPAWN_MS);
    expect(pongRespawn).toBeGreaterThan(PONG_RESPAWN_MS - 40);
    expect(dp1.kills).toBe(1);

    // 2. Open court: paintball impulse -> drive into pongGoalTeam2 -> Team 1 scores +1 & orb resets to midfield; player contact nudge; scoreLimit match end!
    const court = buildOpenPongCourtMap();
    const world = new MatchWorld('pong_live', 'PongLive', court, 'pong', {
      scoreLimit: 2,
      ruleset: 'q2_un_nerfed',
      lagCompMode: 'off',
    });
    const p1 = world.addPlayer('h1', 'Striker', false, 1);
    const p2 = world.addPlayer('h2', 'Keeper', false, 2);

    const homeOrb = world.buildSnapshot([], []).modeState!.pongOrigin!;
    expect(homeOrb[0]).toBeCloseTo(0, 1);
    expect(homeOrb[1]).toBeCloseTo(0, 1);
    expect(homeOrb[2]).toBeCloseTo(PONG_ORB_RADIUS + 8, 1);

    // Park p2 out of the way, place p1 west of the orb aiming dead-on east (+X) at the orb!
    p2.pmove.origin = [0, 500, 24.05];
    p2.pmove.velocity = [0, 0, 0];
    p1.pmove.origin = [-140, 0, 24.05];
    p1.pmove.velocity = [0, 0, 0];
    world.switchMarker(p1, 'carbine');
    p1.barrel = 'steel';

    // Fire 1 clean shot into the orb and verify exact impulse (+240 u/s + Z lift) + orb splat + pongLastTouchTeam = 1!
    p1.nextFireMs = 0;
    world.applyHumanInput('h1', {
      seq: 1,
      dtMs: 16,
      forward: 0,
      right: 0,
      yaw: 0,
      pitch: 0,
      jump: false,
      crouch: false,
      fire: true,
    });
    let orbSplat: SplatEvent | undefined;
    for (let t = 0; t < 12; t++) {
      const { tickSplats } = world.step();
      if (t === 0) {
        world.applyHumanInput('h1', {
          seq: 2,
          dtMs: 16,
          forward: 0,
          right: 0,
          yaw: 0,
          pitch: 0,
          jump: false,
          crouch: false,
          fire: false,
        });
      }
      const hit = tickSplats.find((sp) => sp.shooterId === 'h1' && !sp.hitPlayerId);
      if (hit) {
        orbSplat = hit;
        break;
      }
    }
    expect(orbSplat).toBeDefined();
    const afterShot = world.buildSnapshot([], []).modeState!;
    expect(afterShot.pongLastTouchTeam).toBe(1);
    expect(afterShot.pongVelocity![0]).toBeGreaterThan(200);
    expect(afterShot.pongVelocity![2]).toBeGreaterThan(20);

    // Check horizontal damping reduces speed over free flight ticks
    const vxRightAfterShot = afterShot.pongVelocity![0];
    for (let t = 0; t < 20; t++) world.step();
    const vxAfterDamping = world.buildSnapshot([], []).modeState!.pongVelocity![0];
    expect(vxAfterDamping).toBeGreaterThan(0);
    expect(vxAfterDamping).toBeLessThan(vxRightAfterShot);

    // Repeatedly shoot the orb eastward along +X into pongGoalTeam2 ([700, 0, 48]) -> Team 1 scores +1!
    for (let step = 0; step < 300 && world.scores[1] === 0; step++) {
      const curOrb = world.buildSnapshot([], []).modeState!.pongOrigin!;
      // Stand 110u behind the orb and shoot straight at its current center!
      const dx = curOrb[0] - (curOrb[0] - 110);
      const dz = curOrb[2] - (24.05 + 22);
      p1.pmove.origin = [curOrb[0] - 110, curOrb[1], 24.05];
      p1.pmove.velocity = [0, 0, 0];
      p1.ammo = 200;
      p1.co2 = p1.co2Max;
      world.applyHumanInput('h1', {
        seq: 100 + step,
        dtMs: 16,
        forward: 0,
        right: 0,
        yaw: 0,
        pitch: Math.atan2(dz, dx),
        jump: false,
        crouch: false,
        fire: true,
      });
      world.step();
    }
    world.applyHumanInput('h1', {
      seq: 999,
      dtMs: 16,
      forward: 0,
      right: 0,
      yaw: 0,
      pitch: 0,
      jump: false,
      crouch: false,
      fire: false,
    });

    expect(world.scores[1]).toBe(1);
    expect(world.scores[2]).toBe(0);
    expect(
      world.buildMetaMessage([]).announcements.some(
        (a) => a.kind === 'mode' && a.text.toUpperCase().includes('GOAL!'),
      ),
    ).toBe(true);
    // Orb resets cleanly to midfield with 0 velocity and pongLastTouchTeam = 0!
    const afterGoal = world.buildSnapshot([], []).modeState!;
    expect(afterGoal.pongOrigin![0]).toBeCloseTo(0, 1);
    expect(afterGoal.pongOrigin![1]).toBeCloseTo(0, 1);
    expect(afterGoal.pongVelocity).toEqual([0, 0, 0]);
    expect(afterGoal.pongLastTouchTeam).toBe(0);

    // Player contact nudge: move p2 right against the east side of the orb -> pushes orb westward (-X) & records team 2!
    p1.pmove.origin = [-400, 400, 24.05];
    p2.pmove.origin = [28, 0, 24.05];
    p2.pmove.velocity = [0, 0, 0];
    world.step();
    const afterNudge = world.buildSnapshot([], []).modeState!;
    expect(afterNudge.pongLastTouchTeam).toBe(2);
    expect(afterNudge.pongVelocity![0]).toBeLessThan(-120);
    expect(afterNudge.pongVelocity![2]).toBeGreaterThan(20);

    // Drive orb into pongGoalTeam2 one more time -> hits scoreLimit = 2 -> ends match cleanly!
    p2.pmove.origin = [0, 500, 24.05];
    for (let step = 0; step < 500 && !world.matchOver; step++) {
      const ms = world.buildSnapshot([], []).modeState!;
      const curOrb = ms.pongOrigin!;
      const curVel = ms.pongVelocity!;
      // Tap the orb eastward whenever it slows down or drifts west, keeping its arc low enough to enter goal height
      const shouldShoot = curVel[0] < 240 && curOrb[2] < 110;
      const dz = curOrb[2] - (24.05 + 22);
      p1.pmove.origin = [curOrb[0] - 110, curOrb[1], 24.05];
      p1.pmove.velocity = [0, 0, 0];
      p1.ammo = 200;
      p1.co2 = p1.co2Max;
      world.applyHumanInput('h1', {
        seq: 1000 + step,
        dtMs: 16,
        forward: 0,
        right: 0,
        yaw: 0,
        pitch: Math.atan2(dz, 110),
        jump: false,
        crouch: false,
        fire: shouldShoot,
      });
      world.step();
    }
    expect(world.scores[1]).toBe(2);
    expect(world.matchOver).toBe(true);
    expect(world.roundState).toBe('intermission');
  });
});

describe('Wave 6 #6 — Binary Codec Round-Trip, Exact Byte Sizes & Atomic Truncation Guard', () => {
  it('preserves exact 400B (2-team) and 432B (4-team) quiet CTF snapshots with 0B modeState overhead', () => {
    const map2 = buildBuiltinSpeedballMap();
    const world2 = new MatchWorld('w6_bin_2t', 'Bin2T', map2, 'ctf');
    for (let i = 0; i < 8; i++) world2.addPlayer(`p${i}`, `P${i}`, i > 0);
    const snap2 = world2.buildSnapshot([world2.getSummary(8)], []);
    expect(snap2.modeState).toBeUndefined();
    const bin2 = encodeBinarySnapshot(snap2, world2.playerIdToSlot, true);
    expect(bin2[0]).toBe(OP_BINARY_SNAPSHOT);
    expect((bin2[1] & ROUND_FLAG_MODE_STATE) === 0).toBe(true);
    expect(bin2.byteLength).toBe(400);

    const world4 = new MatchWorld('w6_bin_4t', 'Bin4T', buildSynthetic4TeamMap(), 'ctf');
    for (let i = 0; i < 8; i++) world4.addPlayer(`q${i}`, `Q${i}`, i > 0);
    const snap4 = world4.buildSnapshot([world4.getSummary(8)], []);
    expect(snap4.modeState).toBeUndefined();
    const bin4 = encodeBinarySnapshot(snap4, world4.playerIdToSlot, true);
    expect((bin4[1] & ROUND_FLAG_MODE_STATE) === 0).toBe(true);
    expect(bin4.byteLength).toBe(432);
  });

  it('roundtrips modeState for koth/tdm/siege/pong + spectateMode=auto with exact tail sizes and atomic truncation safety', () => {
    expect(isSpectateMode('auto')).toBe(true);
    const map = buildBuiltinSpeedballMap();

    // Baseline 8p, 0-flag snapshot without modeState (instagib): 40 + 8*41 = 368B
    const baseNoFlagWorld = new MatchWorld('w6_base', 'BaseNoFlag', map, 'instagib');
    for (let i = 0; i < 8; i++) baseNoFlagWorld.addPlayer(`b${i}`, `B${i}`, i > 0);
    const baseNoFlagBytes = encodeBinarySnapshot(
      baseNoFlagWorld.buildSnapshot([], []),
      baseNoFlagWorld.playerIdToSlot,
      true,
    ).byteLength;
    expect(baseNoFlagBytes).toBe(368);

    const modeCases: Array<{
      mode: 'koth' | 'tdm' | 'siege' | 'pong';
      expectedTailBytes: number;
      mutate: (snap: ReturnType<MatchWorld['buildSnapshot']>) => void;
      verify: (orig: ModeRuntimeState, dec: ModeRuntimeState) => void;
    }> = [
      {
        mode: 'tdm',
        expectedTailBytes: 3,
        mutate: (s) => {
          s.modeState = { kind: 'tdm', scoreLimit: 25 };
        },
        verify: (o, d) => {
          expect(d.kind).toBe('tdm');
          expect(d.scoreLimit).toBe(o.scoreLimit);
        },
      },
      {
        mode: 'koth',
        expectedTailBytes: 20,
        mutate: (s) => {
          s.modeState = {
            kind: 'koth',
            scoreLimit: 60,
            hillOrigin: [12.5, -34.25, 108.0],
            hillRadius: 144,
            hillOwnerTeam: 2,
            hillCapturingTeam: 1,
            hillCaptureProgress: 0.6789,
            hillContested: true,
          };
        },
        verify: (o, d) => {
          expect(d.kind).toBe('koth');
          expect(d.scoreLimit).toBe(60);
          expect(d.hillOrigin![0]).toBeCloseTo(o.hillOrigin![0], 3);
          expect(d.hillOrigin![1]).toBeCloseTo(o.hillOrigin![1], 3);
          expect(d.hillOrigin![2]).toBeCloseTo(o.hillOrigin![2], 3);
          expect(d.hillRadius).toBe(144);
          expect(d.hillOwnerTeam).toBe(2);
          expect(d.hillCapturingTeam).toBe(1);
          expect(d.hillContested).toBe(true);
          expect(d.hillCaptureProgress!).toBeCloseTo(0.6789, 4);
        },
      },
      {
        mode: 'siege',
        expectedTailBytes: 24,
        mutate: (s) => {
          s.modeState = {
            kind: 'siege',
            scoreLimit: 5,
            attackerTeam: 2,
            defenderTeam: 1,
            siegeTimeRemainingMs: 47_650,
            siegeObjectiveOrigin: [-1080.0, 12.5, 100.25],
            siegeObjectiveRadius: 128,
            siegeBreachProgress: 0.4321,
          };
        },
        verify: (o, d) => {
          expect(d.kind).toBe('siege');
          expect(d.scoreLimit).toBe(5);
          expect(d.attackerTeam).toBe(2);
          expect(d.defenderTeam).toBe(1);
          expect(d.siegeTimeRemainingMs).toBe(47_650);
          expect(d.siegeObjectiveOrigin![0]).toBeCloseTo(o.siegeObjectiveOrigin![0], 3);
          expect(d.siegeObjectiveOrigin![1]).toBeCloseTo(o.siegeObjectiveOrigin![1], 3);
          expect(d.siegeObjectiveOrigin![2]).toBeCloseTo(o.siegeObjectiveOrigin![2], 3);
          expect(d.siegeObjectiveRadius).toBe(128);
          expect(d.siegeBreachProgress!).toBeCloseTo(0.4321, 4);
        },
      },
      {
        mode: 'pong',
        expectedTailBytes: 50,
        mutate: (s) => {
          s.modeState = {
            kind: 'pong',
            scoreLimit: 5,
            pongOrigin: [215.5, -48.25, 142.75],
            pongVelocity: [512.25, -184.5, 96.75],
            pongRadius: 32,
            pongLastTouchTeam: 1,
            pongGoalTeam1: [-1080, 0, 100],
            pongGoalTeam2: [1080, 0, 100],
            pongGoalRadius: 112,
          };
        },
        verify: (o, d) => {
          expect(d.kind).toBe('pong');
          expect(d.scoreLimit).toBe(5);
          for (let a = 0; a < 3; a++) {
            expect(d.pongOrigin![a]).toBeCloseTo(o.pongOrigin![a], 3);
            expect(d.pongVelocity![a]).toBeCloseTo(o.pongVelocity![a], 1);
            expect(d.pongGoalTeam1![a]).toBeCloseTo(o.pongGoalTeam1![a], 3);
            expect(d.pongGoalTeam2![a]).toBeCloseTo(o.pongGoalTeam2![a], 3);
          }
          expect(d.pongRadius).toBe(32);
          expect(d.pongLastTouchTeam).toBe(1);
          expect(d.pongGoalRadius).toBe(112);
        },
      },
    ];

    for (const tc of modeCases) {
      const world = new MatchWorld(`w6_bin_${tc.mode}`, `Bin_${tc.mode}`, map, tc.mode);
      for (let i = 0; i < 8; i++) world.addPlayer(`p${i}`, `P${i}`, i > 0);
      // Put p0 into Auto-Director spectator mode!
      world.joinTeam('p0', 0);
      world.setSpectateMode('p0', 'auto');
      const specTarget = world.players.get('p0')!.spectateTargetId;
      expect(specTarget).not.toBeNull();

      const snap = world.buildSnapshot([world.getSummary(8)], []);
      tc.mutate(snap);
      const bin = encodeBinarySnapshot(snap, world.playerIdToSlot, true);

      expect((bin[1] & ROUND_FLAG_MODE_STATE) !== 0, `${tc.mode} sets ROUND_FLAG_MODE_STATE`).toBe(true);
      expect(
        bin.byteLength - baseNoFlagBytes,
        `${tc.mode} modeState byte size`,
      ).toBe(tc.expectedTailBytes);

      const ctx = makeDecodeCtx(world);
      const decoded = world.buildSnapshot([], []);
      decodeBinarySnapshot(bin, ctx, decoded);

      expect(decoded.modeState).toBeDefined();
      tc.verify(snap.modeState!, decoded.modeState!);

      const decSpec = decoded.players.find((pl) => pl.id === 'p0')!;
      expect(decSpec.isSpectator).toBe(true);
      expect(decSpec.spectateMode).toBe('auto');
      expect(decSpec.spectateTargetId).toBe(specTarget);

      // Atomic truncation safety across EVERY single truncation length from 0 .. byteLength-1 + invalid kindIdx!
      const sentinelBase = world.buildSnapshot([], []);
      sentinelBase.tick = 424242;
      sentinelBase.scores = { 1: 7, 2: 9 };
      sentinelBase.modeState = { kind: 'tdm', scoreLimit: 99 };

      for (let cut = 0; cut < bin.byteLength; cut++) {
        const truncated = bin.subarray(0, cut);
        expect(() => decodeBinarySnapshot(truncated, ctx, sentinelBase)).not.toThrow();
        expect(sentinelBase.tick).toBe(424242);
        expect(sentinelBase.scores[1]).toBe(7);
        expect(sentinelBase.scores[2]).toBe(9);
        expect(sentinelBase.modeState).toEqual({ kind: 'tdm', scoreLimit: 99 });
      }

      // Invalid kindIdx (99) inside modeState tail -> atomic rejection without mutation!
      const badKind = bin.slice();
      badKind[baseNoFlagBytes] = 99;
      expect(() => decodeBinarySnapshot(badKind, ctx, sentinelBase)).not.toThrow();
      expect(sentinelBase.tick).toBe(424242);
      expect(sentinelBase.modeState).toEqual({ kind: 'tdm', scoreLimit: 99 });
    }

    // Combined tailExt (dropped item) + modeState round-trip check
    const combinedWorld = new MatchWorld('w6_combo', 'Combo', map, 'koth');
    const cp = combinedWorld.addPlayer('c1', 'Dropper', false, 1);
    combinedWorld.addPlayer('c2', 'Other', false, 2);
    cp.pmove.origin = [-400, 260, 24.05];
    expect(combinedWorld.dropItem('c1', 'gun')).toBe(true);
    const comboSnap = combinedWorld.buildSnapshot([], []);
    expect(comboSnap.droppedItems!.length).toBeGreaterThan(0);
    expect(comboSnap.modeState?.kind).toBe('koth');
    const comboBin = encodeBinarySnapshot(comboSnap, combinedWorld.playerIdToSlot, true);
    const comboDec = combinedWorld.buildSnapshot([], []);
    decodeBinarySnapshot(comboBin, makeDecodeCtx(combinedWorld), comboDec);
    expect(comboDec.droppedItems!.length).toBe(comboSnap.droppedItems!.length);
    expect(comboDec.modeState?.kind).toBe('koth');
    expect(comboDec.modeState?.hillRadius).toBe(144);
  });
});

describe('Wave 6 #7 — Auto-Director Scoring & Live WebSocket Server Integration', () => {
  it('auto-targets highest-action combatants/carriers across CTF, KOTH, Siege, Pong and retargets immediately on elimination', () => {
    const map = buildBuiltinSpeedballMap();

    // 1. CTF: Auto-Director prioritizes flag carrier (+100) over idle players and immediately retargets when carrier dies!
    const ctf = new MatchWorld('ad_ctf', 'AdCtf', map, 'ctf', {
      ruleset: 'q2_un_nerfed',
      lagCompMode: 'off',
    });
    const spec = ctf.addPlayer('spec', 'Director', false, 1);
    const idle = ctf.addPlayer('idle', 'IdleAlly', false, 1);
    const carrier = ctf.addPlayer('car', 'FlagRunner', false, 1);
    const enemy = ctf.addPlayer('enm', 'Hunter', false, 2);

    idle.pmove.origin = [-700, 260, 24.05];
    enemy.pmove.origin = [700, -260, 24.05];
    // Grab Team 2 flag with carrier
    const t2Flag = ctf.flags.find((f) => f.team === 2)!;
    carrier.pmove.origin = [t2Flag.origin[0], t2Flag.origin[1], t2Flag.origin[2]];
    ctf.step();
    expect(carrier.carryingFlagId).toBe(t2Flag.id);

    ctf.joinTeam('spec', 0);
    ctf.setSpectateMode('spec', 'auto');
    expect(spec.isSpectator).toBe(true);
    expect(spec.spectateMode).toBe('auto');
    expect(spec.spectateTargetId).toBe('car');

    // Eliminate carrier -> Auto-Director immediately retargets to a live active player!
    fireCleanKill(ctf, 'enm', 'car');
    expect(carrier.alive).toBe(false);
    expect(spec.spectateMode).toBe('auto');
    expect(spec.spectateTargetId).not.toBe('car');
    expect(spec.spectateTargetId).not.toBeNull();
    expect(ctf.players.get(spec.spectateTargetId!)?.alive).toBe(true);

    // 2. KOTH: Auto-Director focuses player inside the hill (+80) over players outside!
    const koth = new MatchWorld('ad_koth', 'AdKoth', map, 'koth');
    const kSpec = koth.addPlayer('ks', 'KSpec', false, 1);
    const kOut = koth.addPlayer('ko', 'Outside', false, 1);
    const kHill = koth.addPlayer('kh', 'OnHill', false, 2);
    const hillOrigin = koth.buildSnapshot([], []).modeState!.hillOrigin!;
    kOut.pmove.origin = [-800, 260, 24.05];
    kHill.pmove.origin = [hillOrigin[0], hillOrigin[1], hillOrigin[2] + 2];
    koth.joinTeam('ks', 0);
    koth.setSpectateMode('ks', 'auto');
    expect(kSpec.spectateTargetId).toBe('kh');

    // 3. Pong: Auto-Director focuses player near the midfield orb (+70) over distant player!
    const pong = new MatchWorld('ad_pong', 'AdPong', buildOpenPongCourtMap(), 'pong');
    const pSpec = pong.addPlayer('ps', 'PSpec', false, 1);
    const pFar = pong.addPlayer('pf', 'Far', false, 1);
    const pNear = pong.addPlayer('pn', 'NearOrb', false, 2);
    pFar.pmove.origin = [-650, 400, 24.05];
    pNear.pmove.origin = [80, 0, 24.05];
    pong.joinTeam('ps', 0);
    pong.setSpectateMode('ps', 'auto');
    expect(pSpec.spectateTargetId).toBe('pn');
  });

  it('rotates room through koth/tdm/siege/pong via live WS callvote mode and supports join({ spectate: true }) & spectate_mode=auto', async () => {
    const srv = createDp3Server({ pballDir: '__standalone__', maxPlayersPerRoom: 8 });
    await new Promise<void>((resolve) => srv.httpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const sockets: WebSocket[] = [];
    const waitForJson = <T extends ServerMessage['type']>(
      ws: WebSocket,
      type: T,
      predicate: (msg: Extract<ServerMessage, { type: T }>) => boolean = () => true,
    ): Promise<Extract<ServerMessage, { type: T }>> =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`WS timeout waiting for ${type}`)), 5000);
        const onMsg = (raw: WebSocket.RawData, isBinary: boolean) => {
          if (isBinary) return;
          const msg = JSON.parse(String(raw)) as ServerMessage;
          if (msg.type === type && predicate(msg as Extract<ServerMessage, { type: T }>)) {
            clearTimeout(timer);
            ws.off('message', onMsg);
            resolve(msg as Extract<ServerMessage, { type: T }>);
          }
        };
        ws.on('message', onMsg);
      });

    const waitForBinaryModeState = (
      ws: WebSocket,
      room: { world: MatchWorld },
      expectedKind: 'koth' | 'tdm' | 'siege' | 'pong',
    ): Promise<ModeRuntimeState> =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`WS binary timeout waiting for modeState=${expectedKind}`)),
          5000,
        );
        const onMsg = (raw: WebSocket.RawData, isBinary: boolean) => {
          if (!isBinary) return;
          const bytes =
            raw instanceof Buffer
              ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
              : new Uint8Array(raw as ArrayBuffer);
          if (bytes[0] !== OP_BINARY_SNAPSHOT) return;
          const ctx = makeDecodeCtx(room.world);
          const dec = room.world.buildSnapshot([], []);
          decodeBinarySnapshot(bytes, ctx, dec);
          if (dec.modeState?.kind === expectedKind) {
            clearTimeout(timer);
            ws.off('message', onMsg);
            resolve(dec.modeState);
          }
        };
        ws.on('message', onMsg);
      });

    try {
      // 1. Player joins default room and rotates through ALL 4 Wave 6 modes via live WS `callvote mode`!
      const wsPlayer = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      sockets.push(wsPlayer);
      const welcomeP = waitForJson(wsPlayer, 'welcome');
      await new Promise<void>((resolve, reject) => {
        wsPlayer.once('error', reject);
        wsPlayer.once('open', () => {
          wsPlayer.send(JSON.stringify({ type: 'join', name: 'VoteCaller', binary: true }));
          resolve();
        });
      });
      const welcome = await welcomeP;
      const room = srv.manager.rooms.get(welcome.roomId)!;
      expect(room).toBeDefined();

      const wave6Modes: readonly ('koth' | 'tdm' | 'siege' | 'pong')[] = [
        'koth',
        'tdm',
        'siege',
        'pong',
      ];
      for (const nextMode of wave6Modes) {
        const metaP = waitForJson(wsPlayer, 'meta', (m) => m.mode === nextMode);
        const binModeP = waitForBinaryModeState(wsPlayer, room, nextMode);
        wsPlayer.send(JSON.stringify({ type: 'callvote', kind: 'mode', value: nextMode }));
        const meta = await metaP;
        expect(meta.mode).toBe(nextMode);
        expect(room.world.mode).toBe(nextMode);
        const decodedModeState = await binModeP;
        expect(decodedModeState.kind).toBe(nextMode);
        expect(decodedModeState.scoreLimit).toBe(getEffectiveScoreLimit(nextMode, room.world.settings));
      }

      // 2. Live WS `spectate_mode: 'auto'` on existing player enters Auto-Director!
      const autoMetaP = waitForJson(wsPlayer, 'meta', (m) =>
        m.roster.some((r) => r.id === welcome.playerId && r.isSpectator === true),
      );
      wsPlayer.send(JSON.stringify({ type: 'spectate_mode', mode: 'auto' }));
      await autoMetaP;
      const pAfterAuto = room.world.players.get(welcome.playerId)!;
      expect(pAfterAuto.isSpectator).toBe(true);
      expect(pAfterAuto.spectateMode).toBe('auto');
      expect(pAfterAuto.spectateTargetId).not.toBeNull();
      expect(room.world.players.get(pAfterAuto.spectateTargetId!)?.alive).toBe(true);

      // 3. Voluntary broadcast viewer drops in via `join({ spectate: true })` straight into Auto-Director!
      const wsSpec = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      sockets.push(wsSpec);
      const specWelcomeP = waitForJson(wsSpec, 'welcome');
      const specMetaP = waitForJson(wsSpec, 'meta');
      await new Promise<void>((resolve, reject) => {
        wsSpec.once('error', reject);
        wsSpec.once('open', () => {
          wsSpec.send(
            JSON.stringify({
              type: 'join',
              name: 'BroadcastCam',
              roomId: welcome.roomId,
              spectate: true,
              binary: true,
            }),
          );
          resolve();
        });
      });
      const specWelcome = await specWelcomeP;
      const specMeta = await specMetaP;
      expect(specWelcome.roomId).toBe(welcome.roomId);
      const specRosterItem = specMeta.roster.find((r) => r.id === specWelcome.playerId);
      expect(specRosterItem?.isSpectator).toBe(true);

      const specPlayer = room.world.players.get(specWelcome.playerId)!;
      expect(specPlayer.isSpectator).toBe(true);
      expect(specPlayer.alive).toBe(false);
      expect(specPlayer.spectateMode).toBe('auto');
      expect(specPlayer.spectateTargetId).not.toBeNull();
      expect(room.world.players.get(specPlayer.spectateTargetId!)?.alive).toBe(true);
      // Full active combatant roster stays 8 (spectators don't steal active slots!)
      const activeCombatants = [...room.world.players.values()].filter(
        (pl) => !pl.isSpectator && !pl.manualSpectate,
      );
      expect(activeCombatants.length).toBe(8);

      // 4. Auto-Director persists across mode rotation via `switch_map` / `callvote mode`!
      const rotatedMetaP = waitForJson(wsSpec, 'meta', (m) => m.mode === ('koth' as GameMode));
      wsSpec.send(JSON.stringify({ type: 'switch_map', mapName: 'builtin_speedball', mode: 'koth' }));
      await rotatedMetaP;
      const specAfterRot = room.world.players.get(specWelcome.playerId)!;
      expect(specAfterRot.isSpectator).toBe(true);
      expect(specAfterRot.spectateMode).toBe('auto');
      expect(specAfterRot.spectateTargetId).not.toBeNull();
    } finally {
      for (const s of sockets) s.close();
      await srv.close();
    }
  });
});
