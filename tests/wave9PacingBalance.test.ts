import { describe, expect, it } from 'vitest';
import {
  BspBaseZone,
  BspFlagPoint,
  BspMapData,
  BspSpawnPoint,
  TeamId,
  buildBuiltinSpeedballMap,
} from '../packages/bsp/src/index.js';
import {
  DEFAULT_ROOM_SETTINGS,
  DEFAULT_TIME_LIMIT_SEC,
  DUEL_INTERMISSION_MS,
  FAN_FAVORITE_VOTE_MAPS,
  GameMode,
  MapCatalogEntry,
  MatchWorld,
  PUBLIC_ROOM_TIME_LIMIT_SEC,
  PUBLIC_SCORE_LIMITS,
  SCRIM_TIME_LIMIT_SEC,
  SIM_TICK_RATE,
  buildPublicRoomSettings,
  buildScrimRoomSettings,
  getEffectiveScoreLimit,
  getEffectiveTimeLimitSec,
  getPublicScoreLimit,
} from '../packages/sim/src/index.js';
import { MapRepository, VaultMapCatalogEntry } from '../apps/server/src/mapRepo.js';
import {
  ClientConnection,
  GameRoom,
  PUBLIC_ROOM_TIME_LIMIT_SEC as RM_PUBLIC_ROOM_TIME_LIMIT_SEC,
  PUBLIC_SCORE_LIMITS as RM_PUBLIC_SCORE_LIMITS,
  RoomManager,
  SCRIM_TIME_LIMIT_SEC as RM_SCRIM_TIME_LIMIT_SEC,
} from '../apps/server/src/roomManager.js';

function makeNoopConn(id: string): ClientConnection {
  return {
    id,
    send() {},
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
    name: 'synthetic_4team_w9',
    title: 'Synthetic 4-Team Wave 9',
    activeTeamCount: 4,
    teamColors: { 1: 'red', 2: 'blue', 3: 'yellow', 4: 'purple' },
    spawns,
    flags,
    bases,
  };
}

class SyntheticMapRepo extends MapRepository {
  private readonly customMaps: Map<string, BspMapData>;

  constructor(extraMaps: Record<string, BspMapData> = {}) {
    super('__standalone__');
    this.customMaps = new Map(Object.entries(extraMaps));
  }

  override getDefaultMapName(): string {
    return 'builtin_speedball';
  }

  override getMap(mapName: string): BspMapData {
    const custom = this.customMaps.get(mapName);
    if (custom) return custom;
    return buildBuiltinSpeedballMap();
  }

  override listCatalog(): VaultMapCatalogEntry[] {
    const out: VaultMapCatalogEntry[] = [];
    for (const m of this.customMaps.values()) {
      out.push({
        name: m.name,
        title: m.title,
        source: 'builtin',
        gamemodeHint: m.gamemodeHint,
        teamColors: m.teamColors,
        activeTeamCount: m.activeTeamCount ?? 2,
        hasRemasteredMat: false,
        recommendedSky: 'dusk',
        tags: m.activeTeamCount === 4 ? ['speedball', '4-team', 'classic'] : ['speedball', 'classic'],
      });
    }
    const builtin = buildBuiltinSpeedballMap();
    out.push({
      name: builtin.name,
      title: builtin.title,
      source: 'builtin',
      gamemodeHint: builtin.gamemodeHint,
      teamColors: builtin.teamColors,
      activeTeamCount: 2,
      hasRemasteredMat: false,
      recommendedSky: 'dusk',
      tags: ['speedball', 'classic'],
    });
    return out;
  }
}

interface TeamRosterSnapshot {
  humans: Record<TeamId, number>;
  bots: Record<TeamId, number>;
  totals: Record<TeamId, number>;
}

function getTeamRosterSnapshot(world: MatchWorld): TeamRosterSnapshot {
  const humans: Record<TeamId, number> = { 1: 0, 2: 0, 3: 0, 4: 0 };
  const bots: Record<TeamId, number> = { 1: 0, 2: 0, 3: 0, 4: 0 };
  const totals: Record<TeamId, number> = { 1: 0, 2: 0, 3: 0, 4: 0 };
  for (const p of world.players.values()) {
    if (p.isSpectator || p.manualSpectate) continue;
    totals[p.team]++;
    if (p.isBot) bots[p.team]++;
    else humans[p.team]++;
  }
  return { humans, bots, totals };
}

function drainCountdown(world: MatchWorld, maxTicks = 260): void {
  for (let t = 0; t < maxTicks && world.roundCountdownMs > 0; t++) {
    world.step();
  }
  expect(world.roundCountdownMs).toBe(0);
}

function eliminatePlayerByShot(world: MatchWorld, shooterId: string, victimId: string): void {
  world.updateSettings({ ruleset: 'q2_un_nerfed', lagCompMode: 'off' });
  const shooter = world.players.get(shooterId)!;
  const victim = world.players.get(victimId)!;
  world.switchMarker(shooter, 'carbine');
  shooter.barrel = 'steel';
  shooter.nextFireMs = 0;
  shooter.pmove.origin = [-240, 260, 24.05];
  shooter.pmove.velocity = [0, 0, 0];
  victim.pmove.origin = [-120, 260, 24.05];
  victim.pmove.velocity = [0, 0, 0];

  world.applyHumanInput(shooterId, {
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
  for (let t = 0; t < 20 && victim.alive; t++) {
    world.step();
  }
  world.applyHumanInput(shooterId, {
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
  expect(victim.alive).toBe(false);
}

describe('Wave 9 #1 — Snappy Public Defaults vs Scrim Defaults & Backwards Compatibility', () => {
  it('exports exact public/scrim pacing constants and preserves 100% backwards-compatible sim defaults', () => {
    expect(PUBLIC_ROOM_TIME_LIMIT_SEC).toBe(360);
    expect(SCRIM_TIME_LIMIT_SEC).toBe(600);
    expect(RM_PUBLIC_ROOM_TIME_LIMIT_SEC).toBe(360);
    expect(RM_SCRIM_TIME_LIMIT_SEC).toBe(600);
    expect(RM_PUBLIC_SCORE_LIMITS).toBe(PUBLIC_SCORE_LIMITS);

    const expectedPublicLimits: Record<GameMode, number> = {
      ctf: 25,
      elim: 5,
      duel: 5,
      siege: 5,
      pong: 5,
      koth: 45,
      tdm: 20,
      instagib: 20,
    };
    expect(PUBLIC_SCORE_LIMITS).toEqual(expectedPublicLimits);
    for (const [mode, limit] of Object.entries(expectedPublicLimits) as [GameMode, number][]) {
      expect(getPublicScoreLimit(mode)).toBe(limit);
      const pubSettings = buildPublicRoomSettings(mode);
      expect(pubSettings.timeLimitSec).toBe(360);
      expect(pubSettings.scoreLimit).toBe(limit);
      expect(getEffectiveTimeLimitSec(pubSettings)).toBe(360);
      expect(getEffectiveScoreLimit(mode, pubSettings)).toBe(limit);

      const scrimSettings = buildScrimRoomSettings(mode);
      expect(scrimSettings.timeLimitSec).toBe(600);
      expect(scrimSettings.scoreLimit).toBe(0);
      expect(getEffectiveTimeLimitSec(scrimSettings)).toBe(600);
    }

    // Backwards compatibility for DEFAULT_TIME_LIMIT_SEC, DEFAULT_ROOM_SETTINGS & bare MatchWorld
    expect(DEFAULT_TIME_LIMIT_SEC).toBe(600);
    expect(getEffectiveTimeLimitSec(DEFAULT_ROOM_SETTINGS)).toBe(600);
    expect(getEffectiveScoreLimit('koth', DEFAULT_ROOM_SETTINGS)).toBe(60);
    expect(getEffectiveScoreLimit('tdm', DEFAULT_ROOM_SETTINGS)).toBe(25);
    expect(getEffectiveScoreLimit('instagib', DEFAULT_ROOM_SETTINGS)).toBe(25);
    expect(getEffectiveScoreLimit('ctf', DEFAULT_ROOM_SETTINGS)).toBe(5);

    const classicExpected: Record<GameMode, number> = {
      ctf: 5,
      elim: 5,
      duel: 5,
      siege: 5,
      pong: 5,
      koth: 60,
      tdm: 25,
      instagib: 25,
    };
    const map = buildBuiltinSpeedballMap();
    for (const [mode, classicLimit] of Object.entries(classicExpected) as [GameMode, number][]) {
      const bareWorld = new MatchWorld(`bare_${mode}`, `Bare_${mode}`, map, mode);
      expect(getEffectiveTimeLimitSec(bareWorld.settings), `bare ${mode} time`).toBe(600);
      expect(getEffectiveScoreLimit(mode, bareWorld.settings), `bare ${mode} score`).toBe(classicLimit);
      const snap = bareWorld.buildSnapshot([], []);
      expect(snap.matchTimeRemainingMs, `bare ${mode} snap matchTimeRemainingMs`).toBe(600_000);
      if (snap.modeState) {
        expect(snap.modeState.scoreLimit, `bare ${mode} modeState scoreLimit`).toBe(classicLimit);
      }
    }
  });

  it('applies snappy 360s/public score limits to RoomManager public rooms, honors explicit overrides, updates defaults on mode switch, and preserves 600s/classic scrim defaults', () => {
    const maps = new SyntheticMapRepo();
    const mgr = new RoomManager(maps, 8);

    // 1. Public CTF plays to 25 points over six minutes.
    const room1 = mgr.rooms.get('room-1')!;
    expect(room1).toBeDefined();
    expect(room1.isScrim).toBe(false);
    expect(room1.world.mode).toBe('ctf');
    expect(room1.world.settings.timeLimitSec).toBe(360);
    expect(room1.world.settings.scoreLimit).toBe(25);
    expect(room1.world.settings.publicCtfRounds).toBe(true);
    expect(getEffectiveTimeLimitSec(room1.world.settings)).toBe(360);
    expect(getEffectiveScoreLimit('ctf', room1.world.settings)).toBe(25);

    // Public time limit triggers match intermission at 360s (NOT 600s)
    room1.world.matchElapsedMs = 359_900;
    room1.world.step();
    expect(room1.world.matchOver).toBe(false);
    for (let t = 0; t < 12 && !room1.world.matchOver; t++) {
      room1.world.step();
    }
    expect(room1.world.matchOver).toBe(true);

    // 2. Public createRoom for koth, tdm, instagib applies snappy 360s + 45 / 20 / 20
    const kothRoom = mgr.createRoom('pbcup', 'koth');
    expect(kothRoom.world.settings.timeLimitSec).toBe(360);
    expect(kothRoom.world.settings.scoreLimit).toBe(45);
    expect(getEffectiveScoreLimit('koth', kothRoom.world.settings)).toBe(45);
    expect(kothRoom.world.buildSnapshot([], []).modeState?.scoreLimit).toBe(45);

    const tdmRoom = mgr.createRoom('pbcup', 'tdm');
    expect(tdmRoom.world.settings.timeLimitSec).toBe(360);
    expect(tdmRoom.world.settings.scoreLimit).toBe(20);
    expect(getEffectiveScoreLimit('tdm', tdmRoom.world.settings)).toBe(20);
    expect(tdmRoom.world.buildSnapshot([], []).modeState?.scoreLimit).toBe(20);

    const instaRoom = mgr.createRoom('pbcup', 'instagib');
    expect(instaRoom.world.settings.timeLimitSec).toBe(360);
    expect(instaRoom.world.settings.scoreLimit).toBe(20);

    // Explicit overrides on public rooms are strictly respected (including timeLimitSec: 0 unlimited)
    const customPub = mgr.createRoom('pbcup', 'koth', { scoreLimit: 75, timeLimitSec: 480 });
    expect(customPub.world.settings.scoreLimit).toBe(75);
    expect(customPub.world.settings.timeLimitSec).toBe(480);
    expect(getEffectiveScoreLimit('koth', customPub.world.settings)).toBe(75);
    expect(getEffectiveTimeLimitSec(customPub.world.settings)).toBe(480);

    const unlimitedPub = mgr.createRoom('pbcup', 'ctf', { timeLimitSec: 0 });
    expect(unlimitedPub.world.settings.timeLimitSec).toBe(0);
    expect(getEffectiveTimeLimitSec(unlimitedPub.world.settings)).toBe(0);

    // 3. Mode rotation must also switch the public CTF round format off and back on.
    const rotPub = mgr.createRoom('pbcup', 'ctf');
    expect(rotPub.world.settings.scoreLimit).toBe(25);
    expect(rotPub.world.settings.timeLimitSec).toBe(360);

    expect(rotPub.switchMap('builtin_speedball', 'koth')).toBe(true);
    expect(rotPub.world.mode).toBe('koth');
    expect(rotPub.world.settings.scoreLimit).toBe(45);
    expect(rotPub.world.settings.publicCtfRounds).toBeUndefined();
    expect(rotPub.world.settings.timeLimitSec).toBe(360);

    expect(rotPub.switchMap('builtin_speedball', 'tdm')).toBe(true);
    expect(rotPub.world.mode).toBe('tdm');
    expect(rotPub.world.settings.scoreLimit).toBe(20);
    expect(rotPub.world.settings.timeLimitSec).toBe(360);

    expect(rotPub.switchMap('builtin_speedball', 'ctf')).toBe(true);
    expect(rotPub.world.mode).toBe('ctf');
    expect(rotPub.world.settings.scoreLimit).toBe(25);
    expect(rotPub.world.settings.publicCtfRounds).toBe(true);
    expect(rotPub.world.settings.timeLimitSec).toBe(360);

    // Switching modes in a public room with explicit custom scoreLimit preserves custom scoreLimit & timeLimitSec!
    const customRotPub = mgr.createRoom('pbcup', 'ctf', { scoreLimit: 12, timeLimitSec: 420 });
    expect(customRotPub.switchMap('builtin_speedball', 'koth')).toBe(true);
    expect(customRotPub.world.settings.scoreLimit).toBe(12);
    expect(customRotPub.world.settings.timeLimitSec).toBe(420);
    expect(customRotPub.switchMap('builtin_speedball', 'tdm')).toBe(true);
    expect(customRotPub.world.settings.scoreLimit).toBe(12);
    expect(customRotPub.world.settings.timeLimitSec).toBe(420);

    // 4. Private scrim rooms keep full tournament 600s and classic limits (koth: 60, tdm: 25, ctf: 5) unless customized
    const scrimCtf = mgr.createOrJoinScrim('w9-tourney-ctf', 'pbcup', 'ctf', false).room;
    expect(scrimCtf.isScrim).toBe(true);
    expect(scrimCtf.world.settings.publicCtfRounds).toBeUndefined();
    expect(getEffectiveTimeLimitSec(scrimCtf.world.settings)).toBe(600);
    expect(getEffectiveScoreLimit('ctf', scrimCtf.world.settings)).toBe(5);

    const scrimKoth = mgr.createOrJoinScrim('w9-tourney-koth', 'pbcup', 'koth', false).room;
    expect(getEffectiveTimeLimitSec(scrimKoth.world.settings)).toBe(600);
    expect(getEffectiveScoreLimit('koth', scrimKoth.world.settings)).toBe(60);
    expect(scrimKoth.world.buildSnapshot([], []).modeState?.scoreLimit).toBe(60);

    const scrimTdm = mgr.createOrJoinScrim('w9-tourney-tdm', 'pbcup', 'tdm', false).room;
    expect(getEffectiveTimeLimitSec(scrimTdm.world.settings)).toBe(600);
    expect(getEffectiveScoreLimit('tdm', scrimTdm.world.settings)).toBe(25);
    expect(scrimTdm.world.buildSnapshot([], []).modeState?.scoreLimit).toBe(25);

    // Switching mode inside a scrim stays on tournament 600s + classic limits
    expect(scrimCtf.switchMap('builtin_speedball', 'koth')).toBe(true);
    expect(getEffectiveTimeLimitSec(scrimCtf.world.settings)).toBe(600);
    expect(getEffectiveScoreLimit('koth', scrimCtf.world.settings)).toBe(60);
    expect(scrimCtf.switchMap('builtin_speedball', 'tdm')).toBe(true);
    expect(getEffectiveScoreLimit('tdm', scrimCtf.world.settings)).toBe(25);

    // Custom scrim overrides respected cleanly
    const scrimCustom = mgr.createOrJoinScrim('w9-custom-scrim', 'pbcup', 'koth', false, {
      scoreLimit: 90,
      timeLimitSec: 900,
    }).room;
    expect(getEffectiveTimeLimitSec(scrimCustom.world.settings)).toBe(900);
    expect(getEffectiveScoreLimit('koth', scrimCustom.world.settings)).toBe(90);
  });
});

describe('Wave 9 #2 — Fan-Favorite Intermission Map Vote Rotation', () => {
  const makeCatalogEntry = (name: string, title: string): MapCatalogEntry => ({
    name,
    title,
    source: 'bsp',
    gamemodeHint: 'ctf',
    teamColors: { 1: 'purple', 2: 'blue' },
    activeTeamCount: 2,
  });

  const FULL_VAULT_POOL: MapCatalogEntry[] = [
    makeCatalogEntry('pbcup', 'Arctic Paint'),
    makeCatalogEntry('blitz', 'Blitz Speedball'),
    makeCatalogEntry('airtime', 'Airtime'),
    makeCatalogEntry('castle1', 'Castle 1'),
    makeCatalogEntry('propaint1', 'ProPaint 1'),
    makeCatalogEntry('midnight2', 'Midnight 2'),
    makeCatalogEntry('shazam44', 'Shazam 44'),
    makeCatalogEntry('pbcup_2fort5', '2Fort5'),
    makeCatalogEntry('italy', 'Italy'),
    makeCatalogEntry('badlands', 'Badlands'),
    makeCatalogEntry('freedom', 'Freedom'),
    makeCatalogEntry('kaos', 'Kaos'),
    makeCatalogEntry('warhouse', 'Warhouse'),
    makeCatalogEntry('sandtrap', 'Sandtrap'),
  ];

  it('builds 4 distinct intermission candidates excluding current map, prioritizes fan favorites from a 12+ map vault, and rotates cleanly across matches', () => {
    expect(FAN_FAVORITE_VOTE_MAPS).toEqual([
      'pbcup',
      'blitz',
      'airtime',
      'castle1',
      'propaint1',
      'midnight2',
      'shazam44',
      'pbcup_2fort5',
    ]);
    const favSet = new Set<string>(FAN_FAVORITE_VOTE_MAPS);

    // 1. Live intermission trigger via match completion on `pbcup`
    const pbcupMap: BspMapData = {
      ...buildBuiltinSpeedballMap(),
      name: 'pbcup',
      title: 'Arctic Paint',
    };
    const world = new MatchWorld(
      'vote_rot',
      'VoteRot',
      pbcupMap,
      'ctf',
      buildPublicRoomSettings('ctf'),
    );
    world.setMapPool(FULL_VAULT_POOL);
    world.addPlayer('h1', 'Voter', false, 1);
    world.addPlayer('b1', 'Opponent', true, 2);

    // Trigger real intermission vote via public 360s time limit
    world.matchElapsedMs = PUBLIC_ROOM_TIME_LIMIT_SEC * 1000;
    world.step();

    expect(world.matchOver).toBe(true);
    expect(world.voteState).not.toBeNull();
    expect(world.voteState!.kind).toBe('intermission');
    const liveCandidates = world.voteState!.candidates;
    expect(liveCandidates.length).toBe(4);
    const liveNames = liveCandidates.map((c) => c.mapName);
    expect(new Set(liveNames).size).toBe(4);
    expect(liveNames).not.toContain('pbcup');

    const liveFavCount = liveNames.filter((n) => favSet.has(n)).length;
    const liveNonFavCount = liveNames.filter((n) => !favSet.has(n)).length;
    expect(liveFavCount).toBe(3);
    expect(liveNonFavCount).toBe(1);

    // 2. Successive rotations vary cleanly across fan favorites and non-favorites without repeating the same slate
    const slates: string[] = [liveNames.join(',')];
    const seenFavs = new Set<string>(liveNames.filter((n) => favSet.has(n)));
    const seenOthers = new Set<string>(liveNames.filter((n) => !favSet.has(n)));
    for (let r = 0; r < 5; r++) {
      const next = world.buildIntermissionCandidates();
      const names = next.map((c) => c.mapName);
      expect(next.length).toBe(4);
      expect(new Set(names).size).toBe(4);
      expect(names).not.toContain('pbcup');
      expect(names.filter((n) => favSet.has(n)).length).toBe(3);
      expect(names.filter((n) => !favSet.has(n)).length).toBe(1);
      slates.push(names.join(','));
      for (const n of names) {
        if (favSet.has(n)) seenFavs.add(n);
        else seenOthers.add(n);
      }
    }

    // Multiple distinct slates and broad coverage of both fan favorites and non-favorites across rotations
    expect(new Set(slates).size).toBeGreaterThanOrEqual(4);
    expect(seenFavs.size).toBeGreaterThanOrEqual(6);
    expect(seenOthers.size).toBeGreaterThanOrEqual(4);

    // 3. Different current map (non-favorite `italy`) also excludes `italy`, picks 3 favorites + 1 other
    const italyWorld = new MatchWorld('vote_italy', 'VoteItaly', {
      ...buildBuiltinSpeedballMap(),
      name: 'italy',
      title: 'Italy',
    });
    italyWorld.setMapPool(FULL_VAULT_POOL);
    const italyCandidates = italyWorld.buildIntermissionCandidates().map((c) => c.mapName);
    expect(italyCandidates.length).toBe(4);
    expect(new Set(italyCandidates).size).toBe(4);
    expect(italyCandidates).not.toContain('italy');
    expect(italyCandidates.filter((n) => favSet.has(n)).length).toBe(3);

    // 4. Tiny pool falls back cleanly to 4 distinct maps excluding current
    const tinyWorld = new MatchWorld('vote_tiny', 'VoteTiny', pbcupMap);
    tinyWorld.setMapPool([makeCatalogEntry('pbcup', 'Arctic Paint')]);
    const fallbackNames = tinyWorld.buildIntermissionCandidates().map((c) => c.mapName);
    expect(fallbackNames.length).toBe(4);
    expect(new Set(fallbackNames).size).toBe(4);
    expect(fallbackNames).not.toContain('pbcup');
  });
});

describe('Wave 9 #3 — Friend-Friendly Team Stacking via Bot Swap (2-Team, 4-Team & Duel)', () => {
  it('allows friends to stack on a 2-team 8p public room (teamCap = 4) with immediate 4v4 bot swaps, then blocks a 5th human cleanly', () => {
    const maps = new SyntheticMapRepo();
    const room = new GameRoom('pub-2t', 'Pub 2T', maps, 'builtin_speedball', 'ctf', 8);

    expect(room.getTeamHumanCap()).toBe(4);
    let snap = getTeamRosterSnapshot(room.world);
    expect([snap.totals[1], snap.totals[2]]).toEqual([4, 4]);
    expect([snap.bots[1], snap.bots[2]]).toEqual([4, 4]);

    // H1 joins T1, H2 joins T2 -> 4v4 ([1H+3B] vs [1H+3B])
    room.addHuman(makeNoopConn('h1'), 'FriendOne');
    room.addHuman(makeNoopConn('h2'), 'FriendTwo');
    expect(room.world.players.get('h1')!.team).toBe(1);
    expect(room.world.players.get('h2')!.team).toBe(2);
    snap = getTeamRosterSnapshot(room.world);
    expect([snap.humans[1], snap.bots[1], snap.humans[2], snap.bots[2]]).toEqual([1, 3, 1, 3]);

    // H2 stacks with H1 on Team 1 -> returns true, immediately swaps a bot T1 -> T2 so teams stay 4v4!
    expect(room.joinTeam('h2', 1)).toBe(true);
    expect(room.world.players.get('h1')!.team).toBe(1);
    expect(room.world.players.get('h2')!.team).toBe(1);
    snap = getTeamRosterSnapshot(room.world);
    expect([snap.humans[1], snap.bots[1], snap.totals[1]]).toEqual([2, 2, 4]);
    expect([snap.humans[2], snap.bots[2], snap.totals[2]]).toEqual([0, 4, 4]);

    // Stack H3 and H4 onto Team 1 -> [4H+0B] vs [0H+4B] (still 4v4!)
    room.addHuman(makeNoopConn('h3'), 'FriendThree');
    expect(room.world.players.get('h3')!.team).toBe(2);
    expect(room.joinTeam('h3', 1)).toBe(true);
    snap = getTeamRosterSnapshot(room.world);
    expect([snap.humans[1], snap.bots[1], snap.humans[2], snap.bots[2]]).toEqual([3, 1, 0, 4]);

    room.addHuman(makeNoopConn('h4'), 'FriendFour');
    expect(room.world.players.get('h4')!.team).toBe(2);
    expect(room.joinTeam('h4', 1)).toBe(true);
    snap = getTeamRosterSnapshot(room.world);
    expect([snap.humans[1], snap.bots[1], snap.totals[1]]).toEqual([4, 0, 4]);
    expect([snap.humans[2], snap.bots[2], snap.totals[2]]).toEqual([0, 4, 4]);

    // 5th human H5 joins -> lands on T2, and attempting to stack onto full T1 is cleanly blocked (false)!
    room.addHuman(makeNoopConn('h5'), 'FifthHuman');
    expect(room.world.players.get('h5')!.team).toBe(2);
    expect(room.joinTeam('h5', 1)).toBe(false);
    expect(room.world.players.get('h5')!.team).toBe(2);

    // switchTeam also respects teamCap = 4 cleanly!
    expect(room.switchTeam('h5')).toBe(false);
    expect(room.world.players.get('h5')!.team).toBe(2);
    snap = getTeamRosterSnapshot(room.world);
    expect([snap.humans[1], snap.bots[1], snap.totals[1]]).toEqual([4, 0, 4]);
    expect([snap.humans[2], snap.bots[2], snap.totals[2]]).toEqual([1, 3, 4]);

    // Once a slot frees up on T1 (H4 spectates), H5 can now join T1 and bots stay balanced 4v4
    expect(room.joinTeam('h4', 0)).toBe(true);
    snap = getTeamRosterSnapshot(room.world);
    expect([snap.humans[1], snap.bots[1], snap.totals[1]]).toEqual([3, 1, 4]);
    expect(room.joinTeam('h5', 1)).toBe(true);
    expect(room.world.players.get('h5')!.team).toBe(1);
    snap = getTeamRosterSnapshot(room.world);
    expect([snap.humans[1], snap.bots[1], snap.totals[1]]).toEqual([4, 0, 4]);
    expect([snap.humans[2], snap.bots[2], snap.totals[2]]).toEqual([0, 4, 4]);
  });

  it('allows friends to stack on a 4-team 8p public room (teamCap = 2) with 2v2v2v2 bot swaps, blocks a 3rd human on T1, and cycles switchTeam past full teams', () => {
    const quadMap = buildSynthetic4TeamMap();
    const maps = new SyntheticMapRepo({ synthetic_4team_w9: quadMap });
    const room = new GameRoom('pub-4t', 'Pub 4T', maps, 'synthetic_4team_w9', 'ctf', 8);

    expect(room.world.activeTeamCount).toBe(4);
    expect(room.getTeamHumanCap()).toBe(2);

    // Initial 2v2v2v2 bots
    let snap = getTeamRosterSnapshot(room.world);
    expect([snap.totals[1], snap.totals[2], snap.totals[3], snap.totals[4]]).toEqual([2, 2, 2, 2]);

    // Add H1 (T1) and H2 (T2) -> 2 humans + 6 bots (2v2v2v2)
    room.addHuman(makeNoopConn('h1'), 'QuadOne');
    room.addHuman(makeNoopConn('h2'), 'QuadTwo');
    expect(room.world.players.get('h1')!.team).toBe(1);
    expect(room.world.players.get('h2')!.team).toBe(2);
    expect(room.getSummary().botCount).toBe(6);

    // H2 stacks with H1 on Team 1 -> returns true, immediately swaps bot to preserve 2v2v2v2!
    expect(room.joinTeam('h2', 1)).toBe(true);
    expect(room.world.players.get('h1')!.team).toBe(1);
    expect(room.world.players.get('h2')!.team).toBe(1);
    snap = getTeamRosterSnapshot(room.world);
    expect([snap.humans[1], snap.bots[1], snap.totals[1]]).toEqual([2, 0, 2]);
    expect([snap.humans[2], snap.bots[2], snap.totals[2]]).toEqual([0, 2, 2]);
    expect([snap.humans[3], snap.bots[3], snap.totals[3]]).toEqual([0, 2, 2]);
    expect([snap.humans[4], snap.bots[4], snap.totals[4]]).toEqual([0, 2, 2]);

    // 3rd human H3 joins (lands on T2) -> attempting to stack onto full Team 1 is blocked (false)!
    room.addHuman(makeNoopConn('h3'), 'QuadThree');
    expect(room.world.players.get('h3')!.team).toBe(2);
    expect(room.joinTeam('h3', 1)).toBe(false);
    expect(room.world.players.get('h3')!.team).toBe(2);

    // switchTeam cycles T2 -> T3 -> T4 -> T2 (skipping full T1!), keeping 2v2v2v2 at every step!
    expect(room.switchTeam('h3')).toBe(true);
    expect(room.world.players.get('h3')!.team).toBe(3);
    snap = getTeamRosterSnapshot(room.world);
    expect([snap.totals[1], snap.totals[2], snap.totals[3], snap.totals[4]]).toEqual([2, 2, 2, 2]);

    expect(room.switchTeam('h3')).toBe(true);
    expect(room.world.players.get('h3')!.team).toBe(4);
    snap = getTeamRosterSnapshot(room.world);
    expect([snap.totals[1], snap.totals[2], snap.totals[3], snap.totals[4]]).toEqual([2, 2, 2, 2]);

    expect(room.switchTeam('h3')).toBe(true);
    expect(room.world.players.get('h3')!.team).toBe(2); // Skipped full Team 1!
    snap = getTeamRosterSnapshot(room.world);
    expect([snap.totals[1], snap.totals[2], snap.totals[3], snap.totals[4]]).toEqual([2, 2, 2, 2]);

    // Fill remaining human slots across T2, T3, T4 (8 humans total, 2 per team) -> switchTeam blocked cleanly!
    room.addHuman(makeNoopConn('h4'), 'QuadFour');
    room.addHuman(makeNoopConn('h5'), 'QuadFive');
    room.addHuman(makeNoopConn('h6'), 'QuadSix');
    room.addHuman(makeNoopConn('h7'), 'QuadSeven');
    room.addHuman(makeNoopConn('h8'), 'QuadEight');
    snap = getTeamRosterSnapshot(room.world);
    expect([snap.humans[1], snap.humans[2], snap.humans[3], snap.humans[4]]).toEqual([2, 2, 2, 2]);
    expect(room.switchTeam('h3')).toBe(false);
  });

  it('rebalances duel 2v2 bots cleanly when 2 friends stack on Team 1 and enforces duel teamCap = 2', () => {
    const maps = new SyntheticMapRepo();
    const room = new GameRoom('pub-duel', 'Pub Duel', maps, 'builtin_speedball', 'duel', 8);

    expect(room.getTeamHumanCap()).toBe(2);
    room.addHuman(makeNoopConn('d1'), 'DuelOne');
    room.addHuman(makeNoopConn('d2'), 'DuelTwo');
    expect(room.world.players.get('d1')!.team).toBe(1);
    expect(room.world.players.get('d2')!.team).toBe(2);

    // 1v1 pure humans initially
    let snap = getTeamRosterSnapshot(room.world);
    expect([snap.humans[1], snap.bots[1], snap.humans[2], snap.bots[2]]).toEqual([1, 0, 1, 0]);

    // D2 stacks with D1 on Team 1 -> bots backfill T2 to 2 so match becomes 2v2!
    expect(room.joinTeam('d2', 1)).toBe(true);
    snap = getTeamRosterSnapshot(room.world);
    expect([snap.humans[1], snap.bots[1], snap.totals[1]]).toEqual([2, 0, 2]);
    expect([snap.humans[2], snap.bots[2], snap.totals[2]]).toEqual([0, 2, 2]);

    // 3rd human D3 joins T2 and cannot stack onto full Team 1 (teamCap = 2)
    room.addHuman(makeNoopConn('d3'), 'DuelThree');
    expect(room.world.players.get('d3')!.team).toBe(2);
    expect(room.joinTeam('d3', 1)).toBe(false);
    expect(room.switchTeam('d3')).toBe(false);
  });
});

describe('Wave 9 #4 — P1-02 Elim & Duel Anti-Resurrect Preservation on Friend Team Switch', () => {
  it('switches an eliminated or past-grace player onto a friend team in active elim WITHOUT resurrecting them, keeps bots balanced 4v4, and spawns them next round', () => {
    const maps = new SyntheticMapRepo();
    const room = new GameRoom('pub-elim-p102', 'Elim P1-02', maps, 'builtin_speedball', 'elim', 8);

    room.addHuman(makeNoopConn('h1'), 'ElimAlpha');
    room.addHuman(makeNoopConn('h2'), 'ElimBravo');
    room.addHuman(makeNoopConn('h3'), 'ElimCharlie');
    // Force H1 on T1, H2 & H3 on T2 during initial grace so all 3 are alive when round goes active
    room.joinTeam('h1', 1);
    room.joinTeam('h2', 2);
    room.joinTeam('h3', 2);
    drainCountdown(room.world);

    const h1 = room.world.players.get('h1')!;
    const h2 = room.world.players.get('h2')!;
    const h3 = room.world.players.get('h3')!;
    expect(room.world.roundState).toBe('active');
    expect(h1.alive).toBe(true);
    expect(h2.alive).toBe(true);
    expect(h3.alive).toBe(true);

    // Subcase A: H2 is eliminated in active elim round -> joins friend H1 on Team 1 -> MUST NOT resurrect!
    eliminatePlayerByShot(room.world, 'h1', 'h2');
    expect(room.world.roundState).toBe('active'); // H3 + T2 bots still alive
    expect(h2.alive).toBe(false);
    expect(h2.eliminatedThisRound).toBe(true);

    expect(room.joinTeam('h2', 1)).toBe(true);
    expect(h2.team).toBe(1);
    expect(h2.alive).toBe(false);
    expect(h2.eliminatedThisRound).toBe(true);
    expect(h2.isSpectator).toBe(false);
    expect(h2.manualSpectate).toBe(false);
    expect(h2.spectateMode).not.toBe('none');

    let snap = getTeamRosterSnapshot(room.world);
    expect([snap.humans[1], snap.bots[1], snap.totals[1]]).toEqual([2, 2, 4]);
    expect([snap.humans[2], snap.bots[2], snap.totals[2]]).toEqual([1, 3, 4]);

    // Subcase B: Alive H3 switches onto friend team past the 2.5s mid-round grace -> MUST NOT respawn alive mid-round!
    const graceTicks = Math.ceil(2.7 * SIM_TICK_RATE);
    for (let t = 0; t < graceTicks && room.world.roundState === 'active'; t++) {
      room.world.step();
    }
    expect(room.world.roundState).toBe('active');
    expect(room.world.serverTimeMs - room.world.roundStartMs).toBeGreaterThan(2500);
    expect(h3.alive).toBe(true);

    expect(room.joinTeam('h3', 1)).toBe(true);
    expect(h3.team).toBe(1);
    expect(h3.alive).toBe(false);
    expect(h3.eliminatedThisRound).toBe(true);
    expect(h3.spectateMode).not.toBe('none');

    snap = getTeamRosterSnapshot(room.world);
    expect([snap.humans[1], snap.bots[1], snap.totals[1]]).toEqual([3, 1, 4]);
    expect([snap.humans[2], snap.bots[2], snap.totals[2]]).toEqual([0, 4, 4]);

    // Finish the round and step through elim intermission -> H1, H2, H3 ALL spawn alive together on Team 1 in Round 2!
    for (const p of room.world.players.values()) {
      if (p.team === 2 && p.alive) {
        p.alive = false;
        p.dynRef.alive = false;
        p.eliminatedThisRound = true;
      }
    }
    room.world.step();
    expect(room.world.roundState).toBe('intermission');
    const intermTicks = Math.ceil(((room.world.getRuleset().elimIntermissionMs + 250) / 1000) * SIM_TICK_RATE);
    for (let t = 0; t < intermTicks && room.world.roundState === 'intermission'; t++) {
      room.world.step();
    }
    expect(room.world.roundState).toBe('active');
    expect(room.world.roundNumber).toBeGreaterThanOrEqual(2);
    expect([h1.team, h2.team, h3.team]).toEqual([1, 1, 1]);
    expect([h1.alive, h2.alive, h3.alive]).toEqual([true, true, true]);
  });

  it('preserves P1-02 anti-resurrect in duel both mid-round past grace and after elimination while rebalancing 2v2 bots cleanly', () => {
    const maps = new SyntheticMapRepo();

    // 1. Mid-round past grace in active duel: switching onto friend team kills/spectates instead of resurrecting
    {
      const room = new GameRoom('pub-duel-grace', 'Duel Grace', maps, 'builtin_speedball', 'duel', 8);
      room.addHuman(makeNoopConn('d1'), 'DuelAlpha');
      room.addHuman(makeNoopConn('d2'), 'DuelBravo');
      drainCountdown(room.world);

      const graceTicks = Math.ceil(2.7 * SIM_TICK_RATE);
      for (let t = 0; t < graceTicks && room.world.roundState === 'active'; t++) {
        room.world.step();
      }
      expect(room.world.roundState).toBe('active');
      expect(room.world.serverTimeMs - room.world.roundStartMs).toBeGreaterThan(2500);

      const d2 = room.world.players.get('d2')!;
      expect(room.joinTeam('d2', 1)).toBe(true);
      expect(d2.team).toBe(1);
      expect(d2.alive).toBe(false);
      expect(d2.eliminatedThisRound).toBe(true);
      expect(d2.spectateMode).not.toBe('none');

      const snap = getTeamRosterSnapshot(room.world);
      expect([snap.humans[1], snap.bots[1], snap.totals[1]]).toEqual([2, 0, 2]);
      expect([snap.humans[2], snap.bots[2], snap.totals[2]]).toEqual([0, 2, 2]);
    }

    // 2. Post-elimination switch in duel: eliminated D2 switches onto D1's team WITHOUT resurrecting, then spawns next round
    {
      const room = new GameRoom('pub-duel-elim', 'Duel Elim', maps, 'builtin_speedball', 'duel', 8);
      room.addHuman(makeNoopConn('d1'), 'DuelOne');
      room.addHuman(makeNoopConn('d2'), 'DuelTwo');
      drainCountdown(room.world);

      const d1 = room.world.players.get('d1')!;
      const d2 = room.world.players.get('d2')!;
      eliminatePlayerByShot(room.world, 'd1', 'd2');
      expect(d2.alive).toBe(false);
      expect(d2.eliminatedThisRound).toBe(true);

      expect(room.joinTeam('d2', 1)).toBe(true);
      expect(d2.team).toBe(1);
      expect(d2.alive).toBe(false);
      expect(d2.eliminatedThisRound).toBe(true);
      expect(d2.spectateMode).not.toBe('none');

      const snap = getTeamRosterSnapshot(room.world);
      expect([snap.humans[1], snap.bots[1], snap.totals[1]]).toEqual([2, 0, 2]);
      expect([snap.humans[2], snap.bots[2], snap.totals[2]]).toEqual([0, 2, 2]);

      // Advance through duel intermission -> Round 2 starts cleanly with D1 & D2 both alive on Team 1!
      const intermTicks = Math.ceil(((DUEL_INTERMISSION_MS + 250) / 1000) * SIM_TICK_RATE);
      for (let t = 0; t < intermTicks && room.world.roundState === 'intermission'; t++) {
        room.world.step();
      }
      expect(room.world.roundState).toBe('active');
      expect(room.world.roundNumber).toBe(2);
      expect([d1.team, d2.team]).toEqual([1, 1]);
      expect([d1.alive, d2.alive]).toEqual([true, true]);
    }
  });
});
