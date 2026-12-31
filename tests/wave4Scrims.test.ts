import { describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import {
  BspBaseZone,
  BspFlagPoint,
  BspMapData,
  BspSpawnPoint,
  TeamId,
  Vec3,
  buildBuiltinSpeedballMap,
} from '../packages/bsp/src/index.js';
import {
  BinaryDecodeContext,
  GRENADE_FUSE_MS,
  HIT_ZONE_LIST,
  HitZone,
  MARKER_PROFILES,
  MatchWorld,
  OP_BINARY_SNAPSHOT,
  ROUND_COUNTDOWN_MS,
  SCRIM_SLUG_RE,
  SIM_TICK_RATE,
  ServerMessage,
  SplatEvent,
  computePlayerHitZone,
  decodeBinarySnapshot,
  encodeBinarySnapshot,
  normalizeScrimSlug,
} from '../packages/sim/src/index.js';
import { MapRepository } from '../apps/server/src/mapRepo.js';
import {
  ClientConnection,
  GameRoom,
  RoomManager,
  SCRIM_IDLE_REAP_MS,
} from '../apps/server/src/roomManager.js';
import { createDp3Server } from '../apps/server/src/index.js';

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
    name: 'synthetic_4team_scrim',
    title: 'Synthetic 4-Team Scrim',
    activeTeamCount: 4,
    teamColors: { 1: 'red', 2: 'blue', 3: 'yellow', 4: 'purple' },
    spawns,
    flags,
    bases,
  };
}

function scoreCtfCapture(world: MatchWorld, carrierId: string): void {
  const carrier = world.players.get(carrierId)!;
  const enemyFlag = world.flags.find((f) => f.team !== carrier.team && f.team !== 0)!;
  const homeBase = world.map.bases.find((b) => b.team === carrier.team)!;
  carrier.pmove.origin = [enemyFlag.origin[0], enemyFlag.origin[1], enemyFlag.origin[2]];
  carrier.pmove.velocity = [0, 0, 0];
  world.step();
  expect(carrier.carryingFlagId).toBe(enemyFlag.id);

  carrier.pmove.origin = [homeBase.center[0], homeBase.center[1], homeBase.center[2]];
  carrier.pmove.velocity = [0, 0, 0];
  world.step();
}

describe('Wave 4 #3 — Scrim Slugs, Creation, Public Isolation & Auto-Reap', () => {
  it('validates and normalizes scrim slugs strictly against [a-z0-9-]{2,32}', () => {
    expect(SCRIM_SLUG_RE.test('pug-2026')).toBe(true);
    expect(normalizeScrimSlug('ab')).toBe('ab');
    expect(normalizeScrimSlug('  My-Pug-01  ')).toBe('my-pug-01');
    expect(normalizeScrimSlug('a'.repeat(32))).toBe('a'.repeat(32));
    expect(normalizeScrimSlug('e33t-scrim-4v4')).toBe('e33t-scrim-4v4');

    // Invalid slugs rejected cleanly
    expect(normalizeScrimSlug('a')).toBeNull();
    expect(normalizeScrimSlug('')).toBeNull();
    expect(normalizeScrimSlug('   ')).toBeNull();
    expect(normalizeScrimSlug('bad slug!')).toBeNull();
    expect(normalizeScrimSlug('../etc')).toBeNull();
    expect(normalizeScrimSlug('a'.repeat(33))).toBeNull();
    expect(normalizeScrimSlug('bad_underscore')).toBeNull();
    expect(normalizeScrimSlug('slash/slug')).toBeNull();
    expect(normalizeScrimSlug(null)).toBeNull();
    expect(normalizeScrimSlug(undefined)).toBeNull();
    expect(normalizeScrimSlug(12345)).toBeNull();
  });

  it('keeps an actual scrim out of public telemetry and completed match history', () => {
    const mgr = new RoomManager(new MapRepository('__standalone__'), 8, { enablePersistence: false });
    const before = mgr.getTelemetry();
    const { room } = mgr.createOrJoinScrim('private-team', 'builtin_speedball', 'ctf', true);
    room.addHuman(makeNoopConn('private-human'), 'PrivatePlayer');
    expect(mgr.getScrimRoom('private-team')).toBe(room);
    expect(mgr.listSummariesForRoom(room.id).some(r => r.id === room.id)).toBe(true);
    expect(mgr.getTelemetry()).toEqual(before);
    room.world.matchOver = true;
    room.removeHuman('private-human');
    expect(mgr.listRecentMatches()).toEqual([]);
    expect(mgr.getArenaLeaderboard({ includeBots: true }).totalMatchesAnalyzed).toBe(0);
    expect(mgr.matchHistory.size).toBe(0);
    expect(mgr.matchStore.updatedAtMs).toBe(0);
    expect(mgr.matchStore.getLatest()).toBeUndefined();
  });

  it('isolates private scrims from public quick-drop and room browser, and auto-reaps empty scrims strictly after 120s', () => {
    const maps = new MapRepository('__standalone__');
    const mgr = new RoomManager(maps, 8);

    expect(SCRIM_IDLE_REAP_MS).toBe(120_000);

    // 1. Explicit slug creation + deduplicated join
    const createdA = mgr.createOrJoinScrim('  Alpha-Pug  ', 'builtin_speedball', 'ctf', false);
    expect(createdA.created).toBe(true);
    expect(createdA.slug).toBe('alpha-pug');
    expect(createdA.room.isScrim).toBe(true);
    expect(createdA.room.scrimSlug).toBe('alpha-pug');
    expect(createdA.room.id).toBe('scrim-alpha-pug');
    expect(createdA.room.getSummary().botCount).toBe(0);
    expect(mgr.getScrimRoom('ALPHA-PUG')).toBe(createdA.room);

    const joinedA = mgr.createOrJoinScrim('alpha-pug');
    expect(joinedA.created).toBe(false);
    expect(joinedA.room).toBe(createdA.room);

    // Auto-generated slug creation
    const createdAuto = mgr.createOrJoinScrim(undefined, 'builtin_speedball', 'elim', false);
    expect(createdAuto.created).toBe(true);
    expect(normalizeScrimSlug(createdAuto.slug)).toBe(createdAuto.slug);
    expect(createdAuto.room.isScrim).toBe(true);

    // Invalid explicit slug throws cleanly
    expect(() => mgr.createOrJoinScrim('bad slug!')).toThrow();

    // 2. Public room browser & quick-drop NEVER return or leak private scrim rooms!
    const publicList = mgr.listSummaries(false);
    expect(publicList.some((r) => r.id === createdA.room.id)).toBe(false);
    expect(publicList.some((r) => r.id === createdAuto.room.id)).toBe(false);

    const scrimAView = mgr.listSummariesForRoom(createdA.room.id);
    expect(scrimAView.some((r) => r.id === createdA.room.id)).toBe(true);
    expect(scrimAView.some((r) => r.id === createdAuto.room.id)).toBe(false);

    // Public quick-drop ignores scrim even when explicitly requesting scrim's roomId or matching map/mode!
    const pubRoom1 = mgr.assignRoomForJoin(createdA.room.id);
    expect(pubRoom1.isScrim).toBe(false);
    expect(pubRoom1.id).not.toBe(createdA.room.id);
    const pubRoom2 = mgr.assignRoomForJoin(undefined, 'builtin_speedball', 'elim');
    expect(pubRoom2.isScrim).toBe(false);
    expect(pubRoom2.id).not.toBe(createdAuto.room.id);

    // 3. Auto-reap empty scrim strictly after >= 120_000ms (never before 120s and never while a human is inside!)
    const t0 = 1_000_000;
    createdA.room.emptySinceMs = t0;
    createdAuto.room.emptySinceMs = t0;

    // Add a human to createdAuto -> clears emptySinceMs
    createdAuto.room.addHuman(makeNoopConn('h_auto'), 'Keeper');
    expect(createdAuto.room.emptySinceMs).toBeNull();

    // At t0 + 119_999 -> neither scrim reaps!
    expect(mgr.reapIdleScrims(t0 + 119_999)).toBe(0);
    expect(mgr.getScrimRoom('alpha-pug')).toBe(createdA.room);
    expect(mgr.getScrimRoom(createdAuto.slug)).toBe(createdAuto.room);

    // At t0 + 120_000 -> empty createdA reaps cleanly, occupied createdAuto stays alive!
    expect(mgr.reapIdleScrims(t0 + 120_000)).toBe(1);
    expect(mgr.getScrimRoom('alpha-pug')).toBeNull();
    expect(mgr.rooms.has(createdA.room.id)).toBe(false);
    expect(mgr.getScrimRoom(createdAuto.slug)).toBe(createdAuto.room);

    // Human leaves createdAuto at tLeave -> does not reap before tLeave + 120_000, reaps at tLeave + 120_000
    const tLeave = t0 + 150_000;
    createdAuto.room.removeHuman('h_auto', tLeave);
    expect(createdAuto.room.emptySinceMs).toBe(tLeave);
    expect(mgr.reapIdleScrims(tLeave + 119_999)).toBe(0);
    expect(mgr.getScrimRoom(createdAuto.slug)).toBe(createdAuto.room);
    expect(mgr.reapIdleScrims(tLeave + 120_000)).toBe(1);
    expect(mgr.getScrimRoom(createdAuto.slug)).toBeNull();
    expect(mgr.rooms.has(createdAuto.room.id)).toBe(false);
  });
});

describe('Wave 4 #3 — Scrim Warmup, Bots Toggle, Host Transfer, Team Lock, Ready-Up & Countdown', () => {
  it('enforces warmup defaults, host-only bots toggle, host transfer, team lock, ready-up countdown, startNow, resetWarmup & switchMap preservation', () => {
    const maps = new MapRepository('__standalone__');
    const mgr = new RoomManager(maps, 8);
    const { room } = mgr.createOrJoinScrim('tactical-pug', 'builtin_speedball', 'ctf', false);

    // Default scrim state: warmup, botsEnabled: false, 0 bots
    expect(room.world.scrim?.isScrim).toBe(true);
    expect(room.world.scrim?.phase).toBe('warmup');
    expect(room.world.scrim?.botsEnabled).toBe(false);
    expect(room.getSummary().botCount).toBe(0);

    // Human 1 joins -> becomes host; Human 2 joins -> non-host
    room.addHuman(makeNoopConn('h1'), 'Captain');
    room.addHuman(makeNoopConn('h2'), 'Teammate');
    expect(room.world.scrim?.hostPlayerId).toBe('h1');
    expect(room.getSummary().botCount).toBe(0);

    // Non-host scrim_config rejected cleanly!
    const denied = room.updateScrimConfig('h2', { botsEnabled: true });
    expect(denied.ok).toBe(false);
    expect(denied.error).toBeTruthy();
    expect(room.world.scrim?.botsEnabled).toBe(false);
    expect(room.getSummary().botCount).toBe(0);

    // Host toggles botsEnabled: true -> backfills bots cleanly; false -> retires all bots!
    const botsOn = room.updateScrimConfig('h1', { botsEnabled: true });
    expect(botsOn.ok).toBe(true);
    expect(room.world.scrim?.botsEnabled).toBe(true);
    expect(room.getSummary().botCount).toBe(6); // 2 humans + 6 bots = 8

    const botsOff = room.updateScrimConfig('h1', { botsEnabled: false });
    expect(botsOff.ok).toBe(true);
    expect(room.world.scrim?.botsEnabled).toBe(false);
    expect(room.getSummary().botCount).toBe(0);

    // teamsLocked: true blocks non-host active team switch while allowing spectate & host team switch!
    room.joinTeam('h1', 1);
    room.joinTeam('h2', 2);
    expect(room.updateScrimConfig('h1', { teamsLocked: true }).ok).toBe(true);
    expect(room.joinTeam('h2', 1)).toBe(false);
    expect(room.world.switchTeam('h2')).toBe(false);
    expect(room.world.players.get('h2')!.team).toBe(2);
    // Non-host can still drop to spectate (team 0), and cannot re-join an active team while locked
    expect(room.joinTeam('h2', 0)).toBe(true);
    expect(room.world.players.get('h2')!.isSpectator).toBe(true);
    expect(room.joinTeam('h2', 2)).toBe(false);
    // Host CAN still switch active teams while teamsLocked: true!
    expect(room.joinTeam('h1', 2)).toBe(true);
    expect(room.world.players.get('h1')!.team).toBe(2);
    // Unlock teams and return h1->1, h2->2
    expect(room.updateScrimConfig('h1', { teamsLocked: false }).ok).toBe(true);
    expect(room.joinTeam('h1', 1)).toBe(true);
    expect(room.joinTeam('h2', 2)).toBe(true);

    // Warmup kills & flag captures do NOT increment match scores or advance matchElapsedMs!
    const w = room.world;
    const h1 = w.players.get('h1')!;
    const h2 = w.players.get('h2')!;
    w.updateSettings({ ruleset: 'q2_un_nerfed', lagCompMode: 'off' });
    w.switchMarker(h1, 'carbine');
    h1.barrel = 'steel';
    h1.pmove.origin = [-300, 260, 24.05];
    h2.pmove.origin = [-120, 260, 24.05];
    w.applyHumanInput('h1', {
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
    for (let t = 0; t < 20 && h2.alive; t++) w.step();
    w.applyHumanInput('h1', {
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
    expect(h2.alive).toBe(false);
    expect(h1.kills).toBe(1);
    expect(h2.deaths).toBe(1);
    expect(w.scores[1]).toBe(0);
    expect(w.scores[2]).toBe(0);
    expect(w.matchElapsedMs).toBe(0);

    // Fast 1000ms warmup respawn brings h2 back cleanly
    for (let t = 0; t < 70 && !h2.alive; t++) w.step();
    expect(h2.alive).toBe(true);

    // Warmup CTF capture returns flag home without incrementing match score!
    scoreCtfCapture(w, 'h1');
    expect(w.scores[1]).toBe(0);
    expect(h1.captures).toBe(0);
    expect(w.matchElapsedMs).toBe(0);

    // Ready-up: first human ready stays warmup; second human ready transitions warmup -> live with 3000ms countdown & clean reset!
    const r1 = room.setScrimReady('h1', true);
    expect(r1.ok).toBe(true);
    expect(r1.started).toBe(false);
    expect(w.scrim?.phase).toBe('warmup');
    expect(w.scrim?.readyPlayerIds).toEqual(['h1']);

    const r2 = room.setScrimReady('h2', true);
    expect(r2.ok).toBe(true);
    expect(r2.started).toBe(true);
    expect(w.scrim?.phase).toBe('live');
    expect(w.roundCountdownMs).toBe(ROUND_COUNTDOWN_MS);
    expect(w.scores[1]).toBe(0);
    expect(w.scores[2]).toBe(0);
    expect(h1.kills).toBe(0);
    expect(h2.deaths).toBe(0);
    expect(w.matchElapsedMs).toBe(0);
    expect(w.buildMetaMessage([]).announcements.some((a) => a.kind === 'scrim')).toBe(true);

    // resetWarmup returns cleanly to warmup & clears readyPlayerIds
    expect(room.updateScrimConfig('h1', { resetWarmup: true }).ok).toBe(true);
    expect(w.scrim?.phase).toBe('warmup');
    expect(w.scrim?.readyPlayerIds).toEqual([]);
    expect(w.roundCountdownMs).toBe(0);

    // startNow starts live immediately without waiting for ready-up!
    expect(room.updateScrimConfig('h1', { startNow: true }).ok).toBe(true);
    expect(w.scrim?.phase).toBe('live');
    expect(w.roundCountdownMs).toBe(ROUND_COUNTDOWN_MS);

    // Host leaving transfers hostPlayerId to next connected human (h2)!
    room.removeHuman('h1');
    expect(w.scrim?.hostPlayerId).toBe('h2');
    expect(room.updateScrimConfig('h2', { teamsLocked: true }).ok).toBe(true);
    expect(w.scrim?.teamsLocked).toBe(true);

    // switchMap preserves scrim identity, host, and config in warmup on new map!
    room.switchMap('builtin_speedball', 'elim');
    expect(room.isScrim).toBe(true);
    expect(room.world.scrim?.slug).toBe('tactical-pug');
    expect(room.world.scrim?.hostPlayerId).toBe('h2');
    expect(room.world.scrim?.teamsLocked).toBe(true);
    expect(room.world.scrim?.botsEnabled).toBe(false);
    expect(room.world.scrim?.phase).toBe('warmup');
    expect(room.getSummary().botCount).toBe(0);
  });
});

describe('Wave 4 #3 — Automatic Halftime Side Swap, Manual swapSides & Live HTTP/WS Scrim Flow', () => {
  it('triggers automatic halftime side+score swap, auto-resumes live after countdown, reaches complete at scoreLimit, and supports manual swapSides (2-team & 4-team)', () => {
    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('scrim-ht', 'ScrimHT', map, 'ctf', {
      scoreLimit: 4,
      ruleset: 'q2_un_nerfed',
      lagCompMode: 'off',
    });
    world.enableScrim('halftime-pug', {
      botsEnabled: false,
      halftimeAtScore: 2,
      hostPlayerId: 'h1',
    });

    const p1 = world.addPlayer('h1', 'SquadAlpha', false, 1);
    const p2 = world.addPlayer('h2', 'SquadBravo', false, 2);

    // Start live and drain initial 3s countdown
    expect(world.startScrimLive()).toBe(true);
    for (let t = 0; t < 200 && world.roundCountdownMs > 0; t++) world.step();
    expect(world.roundCountdownMs).toBe(0);
    expect(world.scrim?.phase).toBe('live');

    // SquadAlpha (Team 1) scores 1, SquadBravo (Team 2) scores 1 -> still live
    scoreCtfCapture(world, 'h1');
    scoreCtfCapture(world, 'h2');
    expect(world.scores[1]).toBe(1);
    expect(world.scores[2]).toBe(1);
    expect(world.scrim?.phase).toBe('live');
    expect(world.scrim?.halftimeSwapped).toBe(false);

    // SquadAlpha (Team 1) hits halftimeAtScore=2 -> enters halftime, swaps players & scores!
    scoreCtfCapture(world, 'h1');
    expect(world.scrim?.phase).toBe('halftime');
    expect(world.scrim?.halftimeSwapped).toBe(true);
    expect(p1.team).toBe(2); // SquadAlpha moved to Team 2
    expect(p2.team).toBe(1); // SquadBravo moved to Team 1
    expect(world.scores[2]).toBe(2); // SquadAlpha KEPT its 2 points!
    expect(world.scores[1]).toBe(1); // SquadBravo KEPT its 1 point!
    expect(world.roundCountdownMs).toBe(ROUND_COUNTDOWN_MS);
    expect(
      world.buildMetaMessage([]).announcements.some(
        (a) => a.kind === 'scrim' && a.text.toUpperCase().includes('HALFTIME'),
      ),
    ).toBe(true);

    // Stepping through halftime countdown automatically resumes phase === 'live'!
    for (let t = 0; t < 205 && world.scrim?.phase === 'halftime'; t++) world.step();
    expect(world.roundCountdownMs).toBe(0);
    expect(world.scrim?.phase).toBe('live');

    // Manual swapSides via updateScrimConfig swaps teams & scores back cleanly
    expect(world.updateScrimConfig('h1', { swapSides: true }).ok).toBe(true);
    expect(p1.team).toBe(1);
    expect(p2.team).toBe(2);
    expect(world.scores[1]).toBe(2);
    expect(world.scores[2]).toBe(1);

    // Score 2 more captures for SquadAlpha (now Team 1) -> hits scoreLimit=4 -> phase === 'complete'!
    scoreCtfCapture(world, 'h1');
    expect(world.scrim?.phase).toBe('live'); // Must NOT re-trigger halftime!
    scoreCtfCapture(world, 'h1');
    expect(world.matchOver).toBe(true);
    expect(world.scrim?.phase).toBe('complete');

    // 4-team swapScrimSides rotates 1->2->3->4->1 along with matching team scores!
    const quadWorld = new MatchWorld('scrim-quad', 'ScrimQuad', buildSynthetic4TeamMap(), 'ctf');
    quadWorld.enableScrim('quad-pug', { hostPlayerId: 'q1' });
    const q1 = quadWorld.addPlayer('q1', 'Q1', false, 1);
    const q2 = quadWorld.addPlayer('q2', 'Q2', false, 2);
    const q3 = quadWorld.addPlayer('q3', 'Q3', false, 3);
    const q4 = quadWorld.addPlayer('q4', 'Q4', false, 4);
    quadWorld.scores = { 1: 10, 2: 20, 3: 30, 4: 40 };
    quadWorld.swapScrimSides();
    expect([q1.team, q2.team, q3.team, q4.team]).toEqual([2, 3, 4, 1]);
    expect(quadWorld.scores).toEqual({ 1: 40, 2: 10, 3: 20, 4: 30 });
  });

  it('handles live HTTP GET /api/scrim/:slug and live WebSocket create_scrim -> join -> scrim_config -> scrim_ready end-to-end', async () => {
    const srv = createDp3Server({ pballDir: '__standalone__', maxPlayersPerRoom: 8 });
    await new Promise<void>((resolve) => srv.httpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const sockets: WebSocket[] = [];
    const waitForMsg = <T extends ServerMessage['type']>(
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

    try {
      // 1. Invalid slugs return HTTP 400
      for (const badPath of ['a', 'bad%20slug!', '..%2Fetc', 'x'.repeat(33)]) {
        const res = await fetch(`http://127.0.0.1:${port}/api/scrim/${badPath}`);
        expect(res.status, `GET /api/scrim/${badPath} -> 400`).toBe(400);
      }

      // 2. Non-existent valid slug returns 200 { exists: false, slug, room: null }
      const beforeRes = await fetch(`http://127.0.0.1:${port}/api/scrim/My-Live-Pug`);
      expect(beforeRes.status).toBe(200);
      expect(await beforeRes.json()).toEqual({
        exists: false,
        slug: 'my-live-pug',
        room: null,
      });

      // 3. Player 1 creates private scrim over live WS
      const ws1 = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      sockets.push(ws1);
      const w1WelcomePromise = waitForMsg(ws1, 'welcome');
      await new Promise<void>((resolve, reject) => {
        ws1.once('error', reject);
        ws1.once('open', () => {
          ws1.send(
            JSON.stringify({
              type: 'create_scrim',
              slug: '  My-Live-Pug ',
              mapName: 'builtin_speedball',
              mode: 'ctf',
              botsEnabled: false,
            }),
          );
          resolve();
        });
      });
      const w1Welcome = await w1WelcomePromise;
      expect(w1Welcome.roomId).toBe('scrim-my-live-pug');
      expect(w1Welcome.scrim?.isScrim).toBe(true);
      expect(w1Welcome.scrim?.slug).toBe('my-live-pug');
      expect(w1Welcome.scrim?.hostPlayerId).toBe(w1Welcome.playerId);
      expect(w1Welcome.scrim?.phase).toBe('warmup');
      expect(w1Welcome.scrim?.botsEnabled).toBe(false);

      // 4. GET /api/scrim/:slug returns { exists: true, slug, room } AND /api/rooms hides the scrim!
      const afterRes = await fetch(`http://127.0.0.1:${port}/api/scrim/my-live-pug`);
      expect(afterRes.status).toBe(200);
      const afterBody = (await afterRes.json()) as {
        exists: boolean;
        slug: string;
        room: { id: string; humanCount: number; botCount: number } | null;
      };
      expect(afterBody.exists).toBe(true);
      expect(afterBody.slug).toBe('my-live-pug');
      expect(afterBody.room?.id).toBe('scrim-my-live-pug');
      expect(afterBody.room?.humanCount).toBe(1);
      expect(afterBody.room?.botCount).toBe(0);

      const roomsBody = (await (await fetch(`http://127.0.0.1:${port}/api/rooms`)).json()) as {
        rooms: { id: string }[];
      };
      expect(roomsBody.rooms.some((r) => r.id === 'scrim-my-live-pug')).toBe(false);

      // 5. Public quick-drop player NEVER enters the private scrim room
      const wsPub = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      sockets.push(wsPub);
      const pubWelcomePromise = waitForMsg(wsPub, 'welcome');
      await new Promise<void>((resolve, reject) => {
        wsPub.once('error', reject);
        wsPub.once('open', () => {
          wsPub.send(JSON.stringify({ type: 'join', name: 'PublicQuick', binary: true }));
          resolve();
        });
      });
      const pubWelcome = await pubWelcomePromise;
      expect(pubWelcome.roomId).not.toBe('scrim-my-live-pug');
      expect(pubWelcome.scrim).toBeUndefined();

      // 6. Player 2 joins the same private scrim via join({ scrimSlug })
      const ws2 = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      sockets.push(ws2);
      const w2WelcomePromise = waitForMsg(ws2, 'welcome');
      await new Promise<void>((resolve, reject) => {
        ws2.once('error', reject);
        ws2.once('open', () => {
          ws2.send(
            JSON.stringify({
              type: 'join',
              name: 'ScrimPeer',
              scrimSlug: 'MY-LIVE-PUG',
              binary: true,
            }),
          );
          resolve();
        });
      });
      const w2Welcome = await w2WelcomePromise;
      expect(w2Welcome.roomId).toBe('scrim-my-live-pug');
      expect(w2Welcome.scrim?.hostPlayerId).toBe(w1Welcome.playerId);

      // Older clients can send only the ID from a stale private room card.
      // Neither a real ID nor an unknown one can make this player drop into a public game.
      for (const roomId of [w2Welcome.roomId, '  SCRIM-missing  ']) {
        const denied = waitForMsg(ws2, 'error');
        ws2.send(JSON.stringify({ type: 'join', name: 'ScrimPeer', roomId, spectate: true }));
        expect((await denied).message).toContain('private scrim invite');
        expect(srv.manager.getScrimRoom('my-live-pug')!.clients.has(w2Welcome.playerId)).toBe(true);
      }

      // 7. Non-host scrim_config returns error cleanly
      const nonHostErrPromise = waitForMsg(ws2, 'error');
      ws2.send(JSON.stringify({ type: 'scrim_config', botsEnabled: true }));
      const nonHostErr = await nonHostErrPromise;
      expect(nonHostErr.message.toLowerCase()).toContain('host');

      // 8. Host scrim_config toggles bots on then off and broadcasts meta
      const botsOnMeta = waitForMsg(ws2, 'meta', (m) => m.scrim?.botsEnabled === true);
      ws1.send(JSON.stringify({ type: 'scrim_config', botsEnabled: true }));
      await botsOnMeta;
      expect(srv.manager.getScrimRoom('my-live-pug')!.getSummary().botCount).toBe(6);

      const botsOffMeta = waitForMsg(ws2, 'meta', (m) => m.scrim?.botsEnabled === false);
      ws1.send(JSON.stringify({ type: 'scrim_config', botsEnabled: false }));
      await botsOffMeta;
      expect(srv.manager.getScrimRoom('my-live-pug')!.getSummary().botCount).toBe(0);

      // 9. Both players ready up -> transitions warmup -> live with countdown!
      const p1ReadyMeta = waitForMsg(
        ws2,
        'meta',
        (m) => Boolean(m.scrim?.readyPlayerIds.includes(w1Welcome.playerId)),
      );
      ws1.send(JSON.stringify({ type: 'scrim_ready', ready: true }));
      const midMeta = await p1ReadyMeta;
      expect(midMeta.scrim?.phase).toBe('warmup');

      const liveMetaPromise = waitForMsg(ws1, 'meta', (m) => m.scrim?.phase === 'live');
      ws2.send(JSON.stringify({ type: 'scrim_ready', ready: true }));
      const liveMeta = await liveMetaPromise;
      expect(liveMeta.scrim?.phase).toBe('live');
      expect(liveMeta.roundCountdownMs).toBeGreaterThan(2000);
    } finally {
      for (const s of sockets) s.close();
      await srv.close();
    }
  });
});

describe('Wave 4 #8 — Exact Hit-Location Splat Zones (Unit + Live MatchWorld)', () => {
  it('computes all 5 hit zones and exact yaw-relative hitLocalOffset signs across standing & ducked postures for yaw 0, PI/2, PI', () => {
    const origin: Vec3 = [100, -50, 24];
    const yaws = [0, Math.PI / 2, Math.PI];

    for (const yaw of yaws) {
      const fwdX = Math.cos(yaw);
      const fwdY = Math.sin(yaw);
      const rightX = Math.sin(yaw);
      const rightY = -Math.cos(yaw);

      const makeWorldHit = (lf: number, lr: number, lu: number): Vec3 => [
        origin[0] + fwdX * lf + rightX * lr,
        origin[1] + fwdY * lf + rightY * lr,
        origin[2] + lu,
      ];

      // Standing (!ducked): head >= 16, leg < -2, arm_l <= -8, arm_r >= 8, else torso
      const standingCases: Array<{ want: HitZone; local: Vec3 }> = [
        { want: 'head', local: [6, 2, 22] },
        { want: 'torso', local: [12, 3, 6] },
        { want: 'arm_l', local: [4, -12, 8] },
        { want: 'arm_r', local: [-4, 12, 8] },
        { want: 'leg', local: [5, 0, -12] },
      ];
      for (const c of standingCases) {
        const res = computePlayerHitZone(
          makeWorldHit(c.local[0], c.local[1], c.local[2]),
          origin,
          yaw,
          false,
        );
        expect(res.hitZone, `standing yaw=${yaw} want=${c.want}`).toBe(c.want);
        expect(res.hitLocalOffset[0]).toBeCloseTo(c.local[0], 2);
        expect(res.hitLocalOffset[1]).toBeCloseTo(c.local[1], 2);
        expect(res.hitLocalOffset[2]).toBeCloseTo(c.local[2], 2);
        if (c.local[1] < 0) expect(res.hitLocalOffset[1]).toBeLessThan(0);
        if (c.local[1] > 0) expect(res.hitLocalOffset[1]).toBeGreaterThan(0);
      }

      // Ducked (ducked): head >= -5, leg < -14, arm_l <= -8, arm_r >= 8, else torso
      const duckedCases: Array<{ want: HitZone; local: Vec3 }> = [
        { want: 'head', local: [5, -1, 0] },
        { want: 'torso', local: [8, 0, -9] },
        { want: 'arm_l', local: [3, -11, -10] },
        { want: 'arm_r', local: [-3, 11, -10] },
        { want: 'leg', local: [4, 2, -18] },
      ];
      for (const c of duckedCases) {
        const res = computePlayerHitZone(
          makeWorldHit(c.local[0], c.local[1], c.local[2]),
          origin,
          yaw,
          true,
        );
        expect(res.hitZone, `ducked yaw=${yaw} want=${c.want}`).toBe(c.want);
        expect(res.hitLocalOffset[0]).toBeCloseTo(c.local[0], 2);
        expect(res.hitLocalOffset[1]).toBeCloseTo(c.local[1], 2);
        expect(res.hitLocalOffset[2]).toBeCloseTo(c.local[2], 2);
      }
    }

    // Clamp check to [-63.5, 63.5]
    const extreme = computePlayerHitZone([1000, -1000, 500], [0, 0, 0], 0, false);
    expect(extreme.hitLocalOffset).toEqual([63.5, 63.5, 63.5]);
  });

  it('emits accurate hitZone & hitLocalOffset on live MatchWorld paintball and grenade hits across all 5 zones, while leaving wall splats undefined', () => {
    const map = buildBuiltinSpeedballMap();

    // 1. Live paintball hits on all 5 body zones (victim at [-120, 260, 24.05] facing West yaw=PI -> +Y is victim's RIGHT arm, -Y is victim's LEFT arm)
    // Wait: yaw=PI => fwd=(-1,0), right=(sin(PI), -cos(PI))=(0, +1). So +Y is arm_r (localRight > 0) and -Y is arm_l (localRight < 0)!
    const fireDirectShot = (
      shooterOrigin: Vec3,
      aimPitch: number,
      victimOrigin: Vec3,
      victimYaw: number,
    ): SplatEvent => {
      const w = new MatchWorld('hz-live', 'HzLive', map, 'instagib', {
        ruleset: 'q2_un_nerfed',
        lagCompMode: 'off',
      });
      const shooter = w.addPlayer('s1', 'Sniper', false, 1);
      const victim = w.addPlayer('v1', 'Dummy', false, 2);
      shooter.pmove.origin = [...shooterOrigin];
      shooter.pmove.velocity = [0, 0, 0];
      victim.pmove.origin = [...victimOrigin];
      victim.pmove.velocity = [0, 0, 0];
      victim.yaw = victimYaw;
      victim.pendingInput.yaw = victimYaw;

      w.applyHumanInput('s1', {
        seq: 1,
        dtMs: 16,
        forward: 0,
        right: 0,
        yaw: 0,
        pitch: aimPitch,
        jump: false,
        crouch: false,
        fire: true,
      });

      for (let t = 0; t < 15; t++) {
        const { tickSplats } = w.step();
        const hit = tickSplats.find((sp) => sp.hitPlayerId === 'v1');
        if (hit) return hit;
      }
      throw new Error(`Expected player hit for pitch=${aimPitch}`);
    };

    const victimPos: Vec3 = [-140, 260, 24.05];
    // Shooter eye Z = 24.05 + 22 = 46.05 (localUp = +22 at horizontal flight => 'head'!)
    const headHit = fireDirectShot([-240, 260, 24.05], 0, victimPos, Math.PI);
    expect(headHit.hitZone).toBe('head');
    expect(headHit.hitLocalOffset![2]).toBeGreaterThanOrEqual(16);

    // Distance = 100u; pitch down so ball strikes torso (~localUp = +6 => dz = -16 over 100u => atan2(-16, 100) ≈ -0.159)
    const torsoHit = fireDirectShot([-240, 260, 24.05], -0.16, victimPos, Math.PI);
    expect(torsoHit.hitZone).toBe('torso');
    expect(torsoHit.hitLocalOffset![2]).toBeGreaterThanOrEqual(-2);
    expect(torsoHit.hitLocalOffset![2]).toBeLessThan(16);

    // Aim at victim's left arm (victim yaw=PI => localRight = dy => negative dy = arm_l!)
    const armLHit = fireDirectShot([-240, 248, 24.05], -0.16, victimPos, Math.PI);
    expect(armLHit.hitZone).toBe('arm_l');
    expect(armLHit.hitLocalOffset![1]).toBeLessThanOrEqual(-8);

    // Aim at victim's right arm (victim yaw=PI => localRight = dy => positive dy = arm_r!)
    const armRHit = fireDirectShot([-240, 272, 24.05], -0.16, victimPos, Math.PI);
    expect(armRHit.hitZone).toBe('arm_r');
    expect(armRHit.hitLocalOffset![1]).toBeGreaterThanOrEqual(8);

    // Aim at victim's leg (localUp < -2 => dz = -34 over 100u => atan2(-34, 100) ≈ -0.328)
    const legHit = fireDirectShot([-240, 260, 24.05], -0.33, victimPos, Math.PI);
    expect(legHit.hitZone).toBe('leg');
    expect(legHit.hitLocalOffset![2]).toBeLessThan(-2);

    // 2. Wall splats MUST leave hitZone & hitLocalOffset undefined!
    {
      const w = new MatchWorld('wall-splat', 'WallSplat', map, 'ctf', {
        ruleset: 'q2_un_nerfed',
        lagCompMode: 'off',
      });
      const shooter = w.addPlayer('s1', 'WallPainter', false, 1);
      shooter.pmove.origin = [-1150, 260, 24.05];
      w.applyHumanInput('s1', {
        seq: 1,
        dtMs: 16,
        forward: 0,
        right: 0,
        yaw: Math.PI, // Straight into West wall x=-1280
        pitch: 0,
        jump: false,
        crouch: false,
        fire: true,
      });
      let wallSplat: SplatEvent | undefined;
      for (let t = 0; t < 15 && !wallSplat; t++) {
        const { tickSplats } = w.step();
        wallSplat = tickSplats.find((sp) => !sp.hitPlayerId);
      }
      expect(wallSplat).toBeDefined();
      expect(wallSplat!.hitZone).toBeUndefined();
      expect(wallSplat!.hitLocalOffset).toBeUndefined();
    }

    // 3. Live grenade shrapnel player hit emits hitZone & hitLocalOffset!
    {
      const w = new MatchWorld('gren-hz', 'GrenHz', map, 'ctf', {
        ruleset: 'classic_dp2_golden',
        lagCompMode: 'off',
      });
      const thrower = w.addPlayer('g1', 'Grenadier', false, 1);
      const victim = w.addPlayer('g2', 'Target', false, 2);
      thrower.pmove.origin = [-300, 260, 24.05];
      victim.pmove.origin = [-220, 260, 24.05];
      victim.pmove.velocity = [0, 0, 0];

      w.applyHumanInput('g1', {
        seq: 1,
        dtMs: 16,
        forward: 0,
        right: 0,
        yaw: 0,
        pitch: -0.65,
        jump: false,
        crouch: false,
        fire: false,
        throwGrenade: true,
        grenadeCookMs: 1250, // ~250ms fuse -> bounces off floor right at victim's feet & bursts upward through them
      });

      let grenHitSplat: SplatEvent | undefined;
      const maxTicks = Math.ceil(((GRENADE_FUSE_MS + 200) / 1000) * SIM_TICK_RATE);
      for (let t = 0; t < maxTicks && !grenHitSplat; t++) {
        const { tickSplats } = w.step();
        if (t === 0) {
          w.applyHumanInput('g1', {
            seq: 2,
            dtMs: 16,
            forward: 0,
            right: 0,
            yaw: 0,
            pitch: -0.65,
            jump: false,
            crouch: false,
            fire: false,
            throwGrenade: false,
          });
        }
        grenHitSplat = tickSplats.find((sp) => sp.hitPlayerId === 'g2');
      }

      expect(grenHitSplat).toBeDefined();
      expect(HIT_ZONE_LIST).toContain(grenHitSplat!.hitZone!);
      expect(grenHitSplat!.hitLocalOffset).toBeDefined();
      expect(grenHitSplat!.hitLocalOffset!.every((n) => Number.isFinite(n))).toBe(true);
      expect(victim.alive).toBe(false);
      expect(w.buildMetaMessage([]).kills.some((k) => k.victimName === 'Target' && k.cause === 'grenade')).toBe(true);
    }
  });
});

describe('Wave 4 #8 — Zero-Regression Binary Protocol & Atomic Bounds Guard', () => {
  it('preserves exact 400B (2-team) / 432B (4-team) quiet snapshots, 25B wall splats, and lossless 29B player-hit splats with atomic truncation guard', () => {
    // 1. Quiet 8p 2-team snapshot = exact 400B
    const map2 = buildBuiltinSpeedballMap();
    const world2 = new MatchWorld('bin-2t', 'Bin2T', map2, 'ctf');
    world2.enableScrim('bin-scrim', { hostPlayerId: 'p0' });
    for (let i = 0; i < 8; i++) world2.addPlayer(`p${i}`, `P${i}`, i > 0);
    const quiet2 = world2.buildSnapshot([world2.getSummary(8)], []);
    const binQuiet2 = encodeBinarySnapshot(quiet2, world2.playerIdToSlot, true);
    expect(binQuiet2[0]).toBe(OP_BINARY_SNAPSHOT);
    expect(binQuiet2.byteLength).toBe(400);

    // 2. Quiet 8p 4-team snapshot = exact 432B
    const world4 = new MatchWorld('bin-4t', 'Bin4T', buildSynthetic4TeamMap(), 'ctf');
    for (let i = 0; i < 8; i++) world4.addPlayer(`q${i}`, `Q${i}`, i > 0);
    const quiet4 = world4.buildSnapshot([world4.getSummary(8)], []);
    const binQuiet4 = encodeBinarySnapshot(quiet4, world4.playerIdToSlot, true);
    expect(binQuiet4.byteLength).toBe(432);

    // 3. Wall splat stays exact +25B (425B total)
    const wallSplat: SplatEvent = {
      id: 500,
      origin: [-100, 200, 48],
      normal: [1, 0, 0],
      color: 'red',
      radius: 14,
      shooterId: 'p0',
      surface: 'brick',
    };
    const snapWall = world2.buildSnapshot([world2.getSummary(8)], [wallSplat]);
    const binWall = encodeBinarySnapshot(snapWall, world2.playerIdToSlot, true);
    expect(binWall.byteLength).toBe(425);

    // 4. Single player-hit splat adds exact +4B = +29B (429B total)
    const singleHitSplat: SplatEvent = {
      id: 501,
      origin: [50, -30, 46],
      normal: [-1, 0, 0],
      color: 'blue',
      radius: 16,
      hitPlayerId: 'p1',
      shooterId: 'p0',
      hitZone: 'head',
      hitLocalOffset: [12.5, -3.5, 22.0],
    };
    const snapSingleHit = world2.buildSnapshot([world2.getSummary(8)], [singleHitSplat]);
    const binSingleHit = encodeBinarySnapshot(snapSingleHit, world2.playerIdToSlot, true);
    expect(binSingleHit.byteLength).toBe(429);

    // 5. Mixed wall + all 5 hit zones with positive/negative signed hitLocalOffset roundtrip cleanly within 0.5u tolerance!
    const zoneSplats: SplatEvent[] = [
      wallSplat,
      {
        id: 601,
        origin: [10, 20, 45],
        normal: [1, 0, 0],
        color: 'red',
        radius: 16,
        hitPlayerId: 'p1',
        shooterId: 'p0',
        hitZone: 'head',
        hitLocalOffset: [14.25, -2.75, 24.5],
      },
      {
        id: 602,
        origin: [11, 21, 35],
        normal: [0, 1, 0],
        color: 'blue',
        radius: 16,
        hitPlayerId: 'p2',
        shooterId: 'p0',
        hitZone: 'torso',
        hitLocalOffset: [-15.5, 4.0, 6.25],
      },
      {
        id: 603,
        origin: [12, 22, 34],
        normal: [0, -1, 0],
        color: 'yellow',
        radius: 16,
        hitPlayerId: 'p3',
        shooterId: 'p1',
        hitZone: 'arm_l',
        hitLocalOffset: [6.0, -14.5, 8.5],
      },
      {
        id: 604,
        origin: [13, 23, 34],
        normal: [-1, 0, 0],
        color: 'purple',
        radius: 16,
        hitPlayerId: 'p4',
        shooterId: 'p1',
        hitZone: 'arm_r',
        hitLocalOffset: [-63.5, 63.5, -0.5],
      },
      {
        id: 605,
        origin: [14, 24, 12],
        normal: [0, 0, 1],
        color: 'red',
        radius: 16,
        hitPlayerId: 'p5',
        shooterId: 'p0',
        hitZone: 'leg',
        hitLocalOffset: [0.5, -1.0, -21.75],
      },
    ];
    const snapMixed = world2.buildSnapshot([world2.getSummary(8)], zoneSplats);
    const binMixed = encodeBinarySnapshot(snapMixed, world2.playerIdToSlot, true);
    expect(binMixed.byteLength).toBe(400 + 25 + 5 * 29);

    const ctx = makeDecodeCtx(world2);
    const decoded = world2.buildSnapshot([], []);
    decodeBinarySnapshot(binMixed, ctx, decoded);
    expect(decoded.scrim?.slug).toBe('bin-scrim');
    expect(decoded.splats.length).toBe(6);

    // Wall splat stays undefined for hitZone / hitLocalOffset
    expect(decoded.splats[0].hitZone).toBeUndefined();
    expect(decoded.splats[0].hitLocalOffset).toBeUndefined();
    expect(decoded.splats[0].surface).toBe('brick');

    // All 5 hit zones roundtrip cleanly with signed hitLocalOffset within 0.5u tolerance!
    for (let i = 1; i <= 5; i++) {
      const orig = zoneSplats[i];
      const dec = decoded.splats[i];
      expect(dec.hitZone).toBe(orig.hitZone);
      expect(dec.hitPlayerId).toBe(orig.hitPlayerId);
      expect(dec.hitLocalOffset).toBeDefined();
      for (let axis = 0; axis < 3; axis++) {
        expect(Math.abs(dec.hitLocalOffset![axis] - orig.hitLocalOffset![axis])).toBeLessThanOrEqual(
          0.5,
        );
      }
    }

    // 6. Atomic truncation guard on 29B splat frames: ZERO RangeError & ZERO partial corruption of `base`!
    const baseSnap = world2.buildSnapshot([], []);
    decodeBinarySnapshot(binQuiet2, ctx, baseSnap);
    const baseTick = baseSnap.tick;
    const baseSplatCount = baseSnap.splats.length;

    // Craft a frame with next tick and truncated 29B splat payloads
    world2.step();
    const nextHitSnap = world2.buildSnapshot([world2.getSummary(8)], [singleHitSplat]);
    const nextBinHit = encodeBinarySnapshot(nextHitSnap, world2.playerIdToSlot, true);
    const nextWallSnap = world2.buildSnapshot([world2.getSummary(8)], [wallSplat]);
    const forgedWallAsHit = encodeBinarySnapshot(nextWallSnap, world2.playerIdToSlot, true).slice();
    // Flip bit 0x80 on cf of the 25B wall splat (offset = 40 + 8*41 + 2*16 + 4 = 404) without adding 4 bytes!
    forgedWallAsHit[404] |= 0x80;

    const malformedFrames: Uint8Array[] = [
      nextBinHit.subarray(0, nextBinHit.byteLength - 1),
      nextBinHit.subarray(0, nextBinHit.byteLength - 2),
      nextBinHit.subarray(0, nextBinHit.byteLength - 3),
      nextBinHit.subarray(0, nextBinHit.byteLength - 4),
      forgedWallAsHit,
      binMixed.subarray(0, binMixed.byteLength - 2),
    ];

    for (const bad of malformedFrames) {
      expect(() => decodeBinarySnapshot(bad, ctx, baseSnap)).not.toThrow();
      expect(baseSnap.tick).toBe(baseTick);
      expect(baseSnap.splats.length).toBe(baseSplatCount);
    }
  });
});

describe('Wave 4 P0/P1 Regressions (#169 / #170)', () => {
  it('P0-01: survives Instagib match end & halftime with multiple active projectiles AND isolates throwing rooms in RoomManager.tickAll', () => {
    // 1. Instagib match end with multiple active projectiles (instagib_match_end_with_multiple_active_projectiles)
    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('p0-insta', 'P0Insta', map, 'instagib', {
      scoreLimit: 1,
      lagCompMode: 'off',
    });
    const s1 = world.addPlayer('s1', 'Shot1', false, 1);
    const s2 = world.addPlayer('s2', 'Shot2', false, 1);
    const s3 = world.addPlayer('s3', 'Shot3', false, 1);
    const victim = world.addPlayer('v1', 'Victim', false, 2);

    s1.pmove.origin = [-300, 260, 24.05];
    s2.pmove.origin = [-500, -260, 24.05];
    s3.pmove.origin = [-600, 0, 24.05];
    victim.pmove.origin = [-150, 260, 24.05];

    // Fire 3 simultaneous projectiles on the same tick so multiple projectiles are active when s1's kills victim & triggers matchOver!
    for (const id of ['s1', 's2', 's3']) {
      world.applyHumanInput(id, {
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
    }
    expect(() => {
      for (let t = 0; t < 20 && !world.matchOver; t++) {
        world.step();
      }
    }).not.toThrow();
    expect(world.matchOver).toBe(true);
    expect(world.roundState).toBe('intermission');
    expect(world.projectiles.length).toBe(0);

    // 2. Instagib scrim halftime with multiple active projectiles -> zero throw!
    const htWorld = new MatchWorld('p0-ht-insta', 'P0HtInsta', map, 'instagib', {
      scoreLimit: 4,
      lagCompMode: 'off',
    });
    htWorld.enableScrim('p0-ht', { halftimeAtScore: 1, hostPlayerId: 'a1' });
    const a1 = htWorld.addPlayer('a1', 'A1', false, 1);
    const a2 = htWorld.addPlayer('a2', 'A2', false, 1);
    const b1 = htWorld.addPlayer('b1', 'B1', false, 2);
    htWorld.startScrimLive();
    for (let t = 0; t < 200 && htWorld.roundCountdownMs > 0; t++) htWorld.step();
    a1.pmove.origin = [-300, 260, 24.05];
    a2.pmove.origin = [-500, -260, 24.05];
    b1.pmove.origin = [-150, 260, 24.05];
    for (const id of ['a1', 'a2']) {
      htWorld.applyHumanInput(id, {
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
    }
    expect(() => {
      for (let t = 0; t < 20 && htWorld.scrim?.phase !== 'halftime'; t++) {
        htWorld.step();
      }
    }).not.toThrow();
    expect(htWorld.scrim?.phase).toBe('halftime');
    expect(htWorld.projectiles.length).toBe(0);

    // 3. Server tickAll catches per-room error and still advances 2nd healthy room!
    const maps = new MapRepository('__standalone__');
    const mgr = new RoomManager(maps, 8);
    const room1 = [...mgr.rooms.values()][0];
    const room2 = mgr.createRoom('builtin_speedball', 'ctf');
    room1.addHuman(makeNoopConn('bad_h'), 'BadHost');
    room2.addHuman(makeNoopConn('good_h'), 'GoodHost');

    const nowBase = Date.now() + 2000;
    mgr.tickAll(nowBase);
    const r2TickBefore = room2.world.tick;

    const origStep = room1.stepRealTime.bind(room1);
    room1.stepRealTime = () => {
      throw new Error('Simulated room1 crash');
    };
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(() => mgr.tickAll(nowBase + 25)).not.toThrow();
      expect(room2.world.tick).toBeGreaterThan(r2TickBefore);
      expect(errSpy).toHaveBeenCalled();
      expect(String(errSpy.mock.calls[0][0])).toContain('[DP3][RoomTickError]');
    } finally {
      errSpy.mockRestore();
      room1.stepRealTime = origStep;
    }
  });

  it('P1-01: neutralizes stale retained human inputs after >300ms and clears pending inputs on death, spawn, and spectate', () => {
    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('p1-01', 'P101', map, 'ctf', {
      ruleset: 'q2_un_nerfed',
      lagCompMode: 'off',
    });
    const p = world.addPlayer('h1', 'StaleInput', false, 1);
    const killer = world.addPlayer('e1', 'Killer', false, 2);
    p.pmove.origin = [-400, 260, 24.05];
    killer.pmove.origin = [400, -260, 24.05];

    // Send held movement + firing input once, then stop sending packets
    world.applyHumanInput('h1', {
      seq: 1,
      dtMs: 16,
      forward: 1,
      right: 1,
      yaw: 0,
      pitch: 0,
      jump: true,
      crouch: false,
      fire: true,
    });
    world.step();
    expect(p.firing).toBe(true);

    // Advance 25 ticks (~391ms > 300ms) with zero new input packets -> stale inputs neutralized!
    for (let t = 0; t < 25; t++) world.step();
    expect(p.pendingInput.forward).toBe(0);
    expect(p.pendingInput.right).toBe(0);
    expect(p.pendingInput.jump).toBe(false);
    expect(p.firing).toBe(false);
    expect(p.wantJumpLatch).toBe(false);
    expect(p.wantFireLatch).toBe(false);

    // Voluntary spectate neutralizes all pending inputs & latches
    world.applyHumanInput('h1', {
      seq: 2,
      dtMs: 16,
      forward: 1,
      right: -1,
      yaw: 0,
      pitch: 0,
      jump: true,
      crouch: true,
      fire: true,
      throwGrenade: true,
      throwSmoke: true,
    });
    expect(world.joinTeam('h1', 0)).toBe(true);
    expect(p.pendingInput.forward).toBe(0);
    expect(p.pendingInput.right).toBe(0);
    expect(p.pendingInput.jump).toBe(false);
    expect(p.pendingInput.crouch).toBe(false);
    expect(p.firing).toBe(false);
    expect(p.wantJumpLatch).toBe(false);
    expect(p.wantFireLatch).toBe(false);
    expect(p.wantThrowGrenade).toBe(false);
    expect(p.wantThrowSmoke).toBe(false);

    // Re-enter active team & test death neutralization
    expect(world.joinTeam('h1', 1)).toBe(true);
    p.pmove.origin = [-150, 260, 24.05];
    killer.pmove.origin = [-300, 260, 24.05];
    world.switchMarker(killer, 'carbine');
    killer.barrel = 'steel';
    world.applyHumanInput('h1', {
      seq: 3,
      dtMs: 16,
      forward: 1,
      right: 1,
      yaw: 0,
      pitch: 0,
      jump: true,
      crouch: false,
      fire: true,
    });
    world.applyHumanInput('e1', {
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
    for (let t = 0; t < 20 && p.alive; t++) world.step();
    expect(p.alive).toBe(false);
    expect(p.pendingInput.forward).toBe(0);
    expect(p.pendingInput.right).toBe(0);
    expect(p.firing).toBe(false);
    expect(p.wantJumpLatch).toBe(false);
    expect(p.wantFireLatch).toBe(false);
  });

  it('P1-02: blocks Elim/Duel mid-round resurrection via joinTeam and preserves CTF respawn timer', () => {
    const map = buildBuiltinSpeedballMap();

    // 1. Elim & Duel: dead player (eliminatedThisRound) cannot resurrect via joinTeam!
    for (const mode of ['elim', 'duel'] as const) {
      const world = new MatchWorld(`p1-02-${mode}`, 'P102', map, mode, {
        ruleset: 'q2_un_nerfed',
        lagCompMode: 'off',
      });
      const a1 = world.addPlayer('a1', 'A1', false, 1);
      const a2 = world.addPlayer('a2', 'A2', false, 1);
      const b1 = world.addPlayer('b1', 'B1', false, 2);
      const b2 = world.addPlayer('b2', 'B2', false, 2);

      // Eliminate a1 while keeping round active (a2, b1, b2 still alive)
      a1.pmove.origin = [-150, 260, 24.05];
      b1.pmove.origin = [-300, 260, 24.05];
      a2.pmove.origin = [-900, -260, 24.05];
      b2.pmove.origin = [900, -260, 24.05];
      world.switchMarker(b1, 'carbine');
      b1.barrel = 'steel';
      world.applyHumanInput('b1', {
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
      for (let t = 0; t < 20 && a1.alive; t++) world.step();
      world.applyHumanInput('b1', {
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
      expect(a1.alive).toBe(false);
      expect(a1.eliminatedThisRound).toBe(true);
      expect(world.roundState).toBe('active');

      // Dead a1 switches team mid-round -> switches team cleanly WITHOUT resurrecting!
      expect(world.joinTeam('a1', 2)).toBe(true);
      expect(a1.team).toBe(2);
      expect(a1.alive).toBe(false);
      expect(a1.spectateMode).not.toBe('none');

      // Advance >2500ms into active round -> alive b2 switching teams cannot get free respawn/loadout!
      for (let t = 0; t < 170; t++) world.step();
      expect(world.serverTimeMs - world.roundStartMs).toBeGreaterThan(2500);
      expect(b2.alive).toBe(true);
      expect(world.joinTeam('b2', 1)).toBe(true);
      expect(b2.team).toBe(1);
      expect(b2.alive).toBe(false);

      // Next round reset spawns everyone cleanly on their new teams!
      world.resetRound();
      expect(a1.alive).toBe(true);
      expect(a1.team).toBe(2);
      expect(b2.alive).toBe(true);
      expect(b2.team).toBe(1);
    }

    // 2. CTF: dead player waiting on respawnAtMs cannot bypass timer via joinTeam!
    const ctf = new MatchWorld('p1-02-ctf', 'P102Ctf', map, 'ctf', {
      ruleset: 'q2_un_nerfed',
      lagCompMode: 'off',
    });
    const h1 = ctf.addPlayer('h1', 'DeadCtf', false, 1);
    const e1 = ctf.addPlayer('e1', 'EnemyCtf', false, 2);
    h1.pmove.origin = [-150, 260, 24.05];
    e1.pmove.origin = [-300, 260, 24.05];
    ctf.switchMarker(e1, 'carbine');
    e1.barrel = 'steel';
    ctf.applyHumanInput('e1', {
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
    for (let t = 0; t < 20 && h1.alive; t++) ctf.step();
    expect(h1.alive).toBe(false);
    const respawnAtBefore = h1.respawnAtMs;
    expect(respawnAtBefore).toBeGreaterThan(ctf.serverTimeMs);

    expect(ctf.joinTeam('h1', 2)).toBe(true);
    expect(h1.team).toBe(2);
    expect(h1.alive).toBe(false);
    expect(h1.respawnAtMs).toBe(respawnAtBefore);
  });

  it('P1-05: latches discrete batched jump & fire taps arriving before the next tick without double-firing', () => {
    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('p1-05', 'P105', map, 'ctf', {
      ruleset: 'q2_un_nerfed',
      lagCompMode: 'off',
    });
    const p = world.addPlayer('h1', 'Tapper', false, 1);
    p.pmove.origin = [-400, 260, 24.05];
    p.pmove.velocity = [0, 0, 0];
    p.pmove.onGround = true;

    // Packet 1 taps jump+fire true; Packet 2 clears both to false BEFORE world.step()!
    world.applyHumanInput('h1', {
      seq: 1,
      dtMs: 16,
      forward: 0,
      right: 0,
      yaw: 0,
      pitch: 0,
      jump: true,
      crouch: false,
      fire: true,
    });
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

    const tick1 = world.step();
    expect(p.pmove.onGround).toBe(false);
    expect(p.pmove.velocity[2]).toBeGreaterThan(200);
    expect(tick1.tickShotEvents.length).toBe(1);
    expect(p.wantJumpLatch).toBe(false);
    expect(p.wantFireLatch).toBe(false);

    // Subsequent tick with no new input must NOT fire again!
    p.nextFireMs = 0;
    const tick2 = world.step();
    expect(tick2.tickShotEvents.length).toBe(0);
  });

  it('P1-06: makes same-marker switchMarker a no-op and preserves upgraded hopper & ammo without free-refilling', () => {
    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('p1-06', 'P106', map, 'ctf', {
      ruleset: 'q2_un_nerfed',
    });
    const p = world.addPlayer('h1', 'AmmoHonest', false, 1);

    // Upgrade hopper to 250 and drain ammo to 0
    world.switchMarker(p, 'carbine');
    p.hopperMax = 250;
    p.ammo = 0;
    const metaBefore = world.metaVersion;

    // 1. Same-marker switch is a pure no-op!
    world.switchMarker(p, 'carbine');
    expect(world.metaVersion).toBe(metaBefore);
    expect(p.ammo).toBe(0);
    expect(p.hopperMax).toBe(250);

    // 2. Switching to a different marker preserves upgraded 250-ball hopper and does NOT refill 0 -> 200!
    world.switchMarker(p, 'automag');
    expect(p.marker).toBe('automag');
    expect(p.hopperMax).toBe(250);
    expect(p.ammo).toBe(0);

    // 3. Partial ammo preserved cleanly across marker switch
    p.ammo = 117;
    world.switchMarker(p, 'autococker');
    expect(p.hopperMax).toBe(250);
    expect(p.ammo).toBe(117);

    // 4. Switching to PGP respects PGP's 15-ball tube cap without refilling 0 -> 200 on switch back!
    const pgpCap = MARKER_PROFILES.pgp.hopperCapacity;
    world.switchMarker(p, 'pgp');
    expect(p.hopperMax).toBe(pgpCap);
    expect(p.ammo).toBe(pgpCap);
    p.ammo = 0;
    world.switchMarker(p, 'carbine');
    expect(p.hopperMax).toBe(200);
    expect(p.ammo).toBe(0);
  });

  it('P1-04: handles live WebSocket leave_room and join({ createNew: true }) cleanly', async () => {
    const srv = createDp3Server({ pballDir: '__standalone__', maxPlayersPerRoom: 8 });
    await new Promise<void>((resolve) => srv.httpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const waitForWelcome = (ws: WebSocket) =>
      new Promise<Extract<ServerMessage, { type: 'welcome' }>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('WS welcome timeout')), 5000);
        const onMsg = (raw: WebSocket.RawData, isBinary: boolean) => {
          if (isBinary) return;
          const msg = JSON.parse(String(raw)) as ServerMessage;
          if (msg.type === 'welcome') {
            clearTimeout(timer);
            ws.off('message', onMsg);
            resolve(msg);
          }
        };
        ws.on('message', onMsg);
      });

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    try {
      // 1. Join default public room
      const firstWelcomePromise = waitForWelcome(ws);
      await new Promise<void>((resolve, reject) => {
        ws.once('error', reject);
        ws.once('open', () => {
          ws.send(JSON.stringify({ type: 'join', name: 'SessionPro', binary: true }));
          resolve();
        });
      });
      const firstWelcome = await firstWelcomePromise;
      const room1 = srv.manager.rooms.get(firstWelcome.roomId)!;
      expect(room1.humanCount).toBe(1);
      expect(room1.world.players.has(firstWelcome.playerId)).toBe(true);

      // 2. Send leave_room -> cleanly leaves room1, humanCount drops to 0, player removed!
      ws.send(JSON.stringify({ type: 'leave_room' }));
      await new Promise((r) => setTimeout(r, 80));
      expect(room1.humanCount).toBe(0);
      expect(room1.world.players.has(firstWelcome.playerId)).toBe(false);

      // Sending input while out of any room is cleanly ignored (no crash)
      ws.send(
        JSON.stringify({
          type: 'input',
          input: {
            seq: 99,
            dtMs: 16,
            forward: 1,
            right: 0,
            yaw: 0,
            pitch: 0,
            jump: false,
            crouch: false,
            fire: false,
          },
        }),
      );
      await new Promise((r) => setTimeout(r, 40));

      // 3. Rejoin with createNew: true -> allocates a brand-new distinct room in requested mode!
      const secondWelcomePromise = waitForWelcome(ws);
      ws.send(
        JSON.stringify({
          type: 'join',
          name: 'SessionPro',
          createNew: true,
          mapName: 'builtin_speedball',
          mode: 'elim',
          binary: true,
        }),
      );
      const secondWelcome = await secondWelcomePromise;
      expect(secondWelcome.roomId).not.toBe(firstWelcome.roomId);
      const room2 = srv.manager.rooms.get(secondWelcome.roomId)!;
      expect(room2.world.mode).toBe('elim');
      expect(room2.humanCount).toBe(1);
      expect(room1.humanCount).toBe(0);
    } finally {
      ws.close();
      await srv.close();
    }
  });
});
