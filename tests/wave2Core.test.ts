import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  BspBaseZone,
  BspBreakableEntity,
  BspCollider,
  BspDoorEntity,
  BspEntity,
  BspFlagPoint,
  BspMapData,
  BspSpawnPoint,
  BspSubModel,
  MASK_PLAYERSOLID,
  TeamId,
  Vec3,
  buildBuiltinSpeedballMap,
  parseBsp,
} from '../packages/bsp/src/index.js';
import { BotDirector } from '../packages/bots/src/index.js';
import {
  BinaryDecodeContext,
  CO2_BOTTLE_PROFILES,
  ChatMessageEvent,
  DROPPED_ITEM_TTL_MS,
  GRENADE_FUSE_MS,
  MARKER_PROFILES,
  MatchWorld,
  OP_BINARY_SNAPSHOT,
  PLAYER_MINS,
  PLAYER_STAND_MAXS,
  ROUND_COUNTDOWN_MS,
  RULESET_PRESETS,
  SIM_TICK_RATE,
  ServerMessage,
  computeLowCo2VelocityMult,
  decodeBinaryInput,
  decodeBinarySnapshot,
  encodeBinaryInput,
  encodeBinarySnapshot,
} from '../packages/sim/src/index.js';
import { MapRepository } from '../apps/server/src/mapRepo.js';
import { ClientConnection, GameRoom } from '../apps/server/src/roomManager.js';
import { createDp3Server } from '../apps/server/src/index.js';

const LOCAL_PBALL_DIR =
  process.env.DP3_PBALL_DIR || path.resolve(process.cwd(), '../DP3/DP3-RTX-main/Q2RTX/pball');

/**
 * Builds a minimal valid Quake 2 IBSP v38 binary buffer in memory with custom entities + submodels
 * so BSP entity extraction tests run 100% deterministically even without mounted retail BSPs.
 */
function buildMinimalIbspBuffer(
  entityText: string,
  submodels: Array<{ mins: Vec3; maxs: Vec3; origin?: Vec3 }> = [
    { mins: [-1024, -1024, -64], maxs: [1024, 1024, 512] },
  ],
): Uint8Array {
  const entBytes = Buffer.from(`${entityText}\0`, 'utf8');
  const entPaddedLen = (entBytes.length + 3) & ~3;
  const modelsLen = submodels.length * 48;
  const headerLen = 8 + 19 * 8; // 160 bytes
  const entOffset = headerLen;
  const modelsOffset = entOffset + entPaddedLen;
  const totalLen = modelsOffset + modelsLen;

  const buf = new ArrayBuffer(totalLen);
  const view = new DataView(buf);
  const u8 = new Uint8Array(buf);

  // Magic "IBSP" (0x50534249 little-endian) + version 38
  view.setUint32(0, 0x50534249, true);
  view.setInt32(4, 38, true);

  // Lump 0: LUMP_ENTITIES
  view.setInt32(8 + 0 * 8, entOffset, true);
  view.setInt32(12 + 0 * 8, entBytes.length, true);
  u8.set(entBytes, entOffset);

  // Lump 13: LUMP_MODELS (48 bytes each)
  view.setInt32(8 + 13 * 8, modelsOffset, true);
  view.setInt32(12 + 13 * 8, modelsLen, true);
  for (let i = 0; i < submodels.length; i++) {
    const sm = submodels[i];
    const off = modelsOffset + i * 48;
    view.setFloat32(off + 0, sm.mins[0], true);
    view.setFloat32(off + 4, sm.mins[1], true);
    view.setFloat32(off + 8, sm.mins[2], true);
    view.setFloat32(off + 12, sm.maxs[0], true);
    view.setFloat32(off + 16, sm.maxs[1], true);
    view.setFloat32(off + 20, sm.maxs[2], true);
    const orig = sm.origin ?? [0, 0, 0];
    view.setFloat32(off + 24, orig[0], true);
    view.setFloat32(off + 28, orig[1], true);
    view.setFloat32(off + 32, orig[2], true);
    view.setInt32(off + 36, -1, true); // empty leaf headNode
    view.setInt32(off + 40, 0, true);
    view.setInt32(off + 44, 0, true);
  }

  return u8;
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
    name: 'synthetic_4team',
    title: 'Synthetic 4-Team CTF',
    activeTeamCount: 4,
    teamColors: { 1: 'red', 2: 'blue', 3: 'yellow', 4: 'purple' },
    spawns,
    flags,
    bases,
  };
}

function buildDynamicDoorBreakableMap(
  doors: BspDoorEntity[],
  breakables: BspBreakableEntity[],
  extraEntities: BspEntity[] = [],
): BspMapData {
  const base = buildBuiltinSpeedballMap();
  const submodels: BspSubModel[] = [
    {
      index: 0,
      mins: base.bounds.mins,
      maxs: base.bounds.maxs,
      origin: [0, 0, 0],
      headNode: 0,
      firstFace: 0,
      numFaces: base.faces.length,
    },
    ...doors.map((d) => ({
      index: d.modelIndex,
      mins: d.mins,
      maxs: d.maxs,
      origin: [0, 0, 0] as Vec3,
      headNode: 0,
      firstFace: 0,
      numFaces: 0,
    })),
    ...breakables.map((b) => ({
      index: b.modelIndex,
      mins: b.mins,
      maxs: b.maxs,
      origin: [0, 0, 0] as Vec3,
      headNode: 0,
      firstFace: 0,
      numFaces: 0,
    })),
  ];

  return {
    ...base,
    name: 'synthetic_doors_breakables',
    title: 'Synthetic Doors & Breakables',
    submodels,
    doors,
    breakables,
    entities: [...base.entities, ...extraEntities],
  };
}

describe('Wave 2 #1 — In-Game Text Chat Protocol (Unit + Live WS)', () => {
  it('routes all/team/spectator chat strictly, sanitizes control chars & >140 chars, ignores empty, and enforces 5-in-4s anti-spam rate limit', () => {
    const maps = new MapRepository('__standalone__');
    const room = new GameRoom('chat-room', 'ChatRoom', maps, 'builtin_speedball', 'ctf', 8);

    const inbox: Record<string, ChatMessageEvent[]> = {
      a1: [],
      a2: [],
      b1: [],
      s1: [],
      s2: [],
    };
    const makeConn = (id: string): ClientConnection => ({
      id,
      send(msg) {
        if (msg.type === 'chat') inbox[id].push(msg.event);
      },
    });

    room.addHuman(makeConn('a1'), 'AlphaOne');
    room.addHuman(makeConn('a2'), 'AlphaTwo');
    room.addHuman(makeConn('b1'), 'BravoOne');
    room.addHuman(makeConn('s1'), 'SpecOne');
    room.addHuman(makeConn('s2'), 'SpecTwo');

    // Pin exact teams + spectators
    room.joinTeam('a1', 1);
    room.joinTeam('a2', 1);
    room.joinTeam('b1', 2);
    room.joinTeam('s1', 0);
    room.joinTeam('s2', 0);

    // 1. ALL chat reaches everyone + strips control chars / collapses whitespace / truncates >140 chars
    const longRaw = `\x00\x07  hello\r\n\tworld\x1f  ${'x'.repeat(160)}`;
    const allEv = room.handleChat('a1', 'all', longRaw, 1000);
    expect(allEv).not.toBeNull();
    expect(allEv!.scope).toBe('all');
    expect(allEv!.team).toBe(1);
    expect(allEv!.teamColor).toBe(room.world.getTeamColorFor(1));
    expect(allEv!.text.startsWith('hello world xxx')).toBe(true);
    expect(allEv!.text.length).toBe(140);
    expect(/[\x00-\x1f\x7f\r\n\t]/.test(allEv!.text)).toBe(false);
    for (const id of ['a1', 'a2', 'b1', 's1', 's2']) {
      expect(inbox[id].length, `${id} receives all chat`).toBe(1);
      expect(inbox[id][0].text).toBe(allEv!.text);
    }

    // 2. Empty / whitespace / control-only messages are silently ignored
    expect(room.handleChat('a1', 'all', '   \r\n\t\x00\x1b\x7f  ', 1100)).toBeNull();
    expect(inbox.a1.length).toBe(1);

    // 3. TEAM chat from Team 1 routes STRICTLY to Team 1 (never Team 2 or spectators)
    const t1Ev = room.handleChat('a1', 'team', 'flank right lane', 1200);
    expect(t1Ev).not.toBeNull();
    expect(t1Ev!.scope).toBe('team');
    expect(inbox.a1.length).toBe(2);
    expect(inbox.a2.length).toBe(2);
    expect(inbox.b1.length).toBe(1);
    expect(inbox.s1.length).toBe(1);
    expect(inbox.s2.length).toBe(1);

    // 4. TEAM chat from voluntary Spectator routes STRICTLY to other spectators (team: 0, neutral)
    const specEv = room.handleChat('s1', 'team', 'nice flag run', 1300);
    expect(specEv).not.toBeNull();
    expect(specEv!.scope).toBe('team');
    expect(specEv!.team).toBe(0);
    expect(specEv!.teamColor).toBe('neutral');
    expect(inbox.s1.length).toBe(2);
    expect(inbox.s2.length).toBe(2);
    expect(inbox.a1.length).toBe(2);
    expect(inbox.a2.length).toBe(2);
    expect(inbox.b1.length).toBe(1);

    // 5. Anti-spam rate limit: >5 messages in 4000ms window blocked + sender-only system notice
    // a1 has sent 2 messages (at t=1000, t=1200); send 3 more (total 5) -> all accepted
    expect(room.handleChat('a1', 'all', 'msg 3', 1400)).not.toBeNull();
    expect(room.handleChat('a1', 'all', 'msg 4', 1500)).not.toBeNull();
    expect(room.handleChat('a1', 'all', 'msg 5', 1600)).not.toBeNull();

    const b1CountBeforeSpam = inbox.b1.length;
    const a1CountBeforeSpam = inbox.a1.length;
    // 6th message at t=1700 (within 4000ms of t=1000) MUST be rate-limited!
    expect(room.handleChat('a1', 'all', 'msg 6 spam', 1700)).toBeNull();
    expect(inbox.b1.length).toBe(b1CountBeforeSpam); // Others receive nothing
    expect(inbox.a1.length).toBe(a1CountBeforeSpam + 1); // Sender gets system notice
    expect(inbox.a1[inbox.a1.length - 1].scope).toBe('system');
    expect(inbox.a1[inbox.a1.length - 1].text.toLowerCase()).toContain('rate');

    // Once rolling 4000ms window passes t=1000 (t=5001), message succeeds again!
    const postWindow = room.handleChat('a1', 'all', 'recovered cleanly', 5001);
    expect(postWindow).not.toBeNull();
    expect(postWindow!.text).toBe('recovered cleanly');
  });

  it('delivers all/team chat & rate-limiting cleanly over live WebSocket and exposes GET /api/demos', async () => {
    const srv = createDp3Server({ pballDir: '__standalone__', maxPlayersPerRoom: 8 });
    await new Promise<void>((resolve) => srv.httpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const sockets: WebSocket[] = [];
    try {
      // Bonus Team 4 handoff verification: GET /api/demos endpoint
      const demosRes = (await (await fetch(`http://127.0.0.1:${port}/api/demos`)).json()) as {
        demos: unknown[];
        pballMounted: boolean;
      };
      expect(Array.isArray(demosRes.demos)).toBe(true);
      expect(typeof demosRes.pballMounted).toBe('boolean');

      const connectClient = (name: string) =>
        new Promise<{
          ws: WebSocket;
          playerId: string;
          roomId: string;
          chats: ChatMessageEvent[];
        }>((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
          sockets.push(ws);
          const chats: ChatMessageEvent[] = [];
          const timer = setTimeout(() => reject(new Error(`WS join timeout for ${name}`)), 5000);
          ws.once('error', reject);
          ws.once('open', () => ws.send(JSON.stringify({ type: 'join', name, binary: true })));
          ws.on('message', (raw, isBinary) => {
            if (isBinary) return;
            const msg = JSON.parse(String(raw)) as ServerMessage;
            if (msg.type === 'chat') chats.push(msg.event);
            if (msg.type === 'welcome') {
              clearTimeout(timer);
              resolve({ ws, playerId: msg.playerId, roomId: msg.roomId, chats });
            }
          });
        });

      const c1 = await connectClient('Alice');
      const c2 = await connectClient('Bob');
      const c3 = await connectClient('Eve');

      // Put Alice & Bob on Team 1, Eve on Team 2
      c1.ws.send(JSON.stringify({ type: 'join_team', team: 1 }));
      c2.ws.send(JSON.stringify({ type: 'join_team', team: 1 }));
      c3.ws.send(JSON.stringify({ type: 'join_team', team: 2 }));
      await new Promise((r) => setTimeout(r, 80));

      // All chat reaches Alice, Bob, Eve
      c1.ws.send(JSON.stringify({ type: 'chat', scope: 'all', text: 'glhf\n\x07everyone' }));
      await new Promise((r) => setTimeout(r, 80));
      expect(c1.chats.some((e) => e.scope === 'all' && e.text === 'glhf everyone')).toBe(true);
      expect(c2.chats.some((e) => e.scope === 'all' && e.text === 'glhf everyone')).toBe(true);
      expect(c3.chats.some((e) => e.scope === 'all' && e.text === 'glhf everyone')).toBe(true);

      // Team chat reaches Alice & Bob ONLY (NEVER Eve!)
      c1.ws.send(JSON.stringify({ type: 'chat', scope: 'team', text: 'secret t1 strat' }));
      await new Promise((r) => setTimeout(r, 80));
      expect(c1.chats.some((e) => e.scope === 'team' && e.text === 'secret t1 strat')).toBe(true);
      expect(c2.chats.some((e) => e.scope === 'team' && e.text === 'secret t1 strat')).toBe(true);
      expect(c3.chats.some((e) => e.text === 'secret t1 strat')).toBe(false);

      // Burst 5 more chats from Alice -> hits 5-in-4s limit and delivers sender-only system warning
      for (let i = 0; i < 5; i++) {
        c1.ws.send(JSON.stringify({ type: 'chat', scope: 'all', text: `burst ${i}` }));
      }
      await new Promise((r) => setTimeout(r, 80));
      expect(c1.chats.some((e) => e.scope === 'system')).toBe(true);
      expect(c2.chats.some((e) => e.scope === 'system')).toBe(false);
    } finally {
      for (const s of sockets) s.close();
      await srv.close();
    }
  });
});

describe('Wave 2 #2 — Team Switch (join_team), Scoreboard Stats & Pre-Round Countdown', () => {
  it('supports join_team (0 spectate, auto balance, 1..4 switch), drops flags cleanly, and rebalances bots', () => {
    const maps = new MapRepository('__standalone__');
    const room = new GameRoom('team-room', 'TeamRoom', maps, 'builtin_speedball', 'ctf', 8);
    const noop = () => {};
    room.addHuman({ id: 'h1', send: noop }, 'Switcher');

    const w = room.world;
    const h1 = w.players.get('h1')!;
    expect(h1.isSpectator).toBe(false);
    expect(room.getSummary().botCount).toBe(7);

    // Put h1 on Team 1 and have h1 grab Team 2's flag
    room.joinTeam('h1', 1);
    const t2Flag = w.flags.find((f) => f.team === 2)!;
    h1.pmove.origin = [t2Flag.origin[0], t2Flag.origin[1], t2Flag.origin[2]];
    w.step();
    expect(h1.carryingFlagId).toBe(t2Flag.id);
    expect(t2Flag.state).toBe('carried');

    // join_team: 0 -> voluntary Spectate: drops carried flag, sets isSpectator=true, enters chasecam, backfills bot to 8 active!
    expect(room.joinTeam('h1', 0)).toBe(true);
    expect(h1.isSpectator).toBe(true);
    expect(h1.alive).toBe(false);
    expect(h1.carryingFlagId).toBeNull();
    expect(t2Flag.state).toBe('dropped');
    expect(h1.spectateMode).toBe('chase');
    expect(h1.spectateTargetId).not.toBeNull();
    expect(room.getSummary().botCount).toBe(8);

    // join_team: 'auto' -> re-enters smallest active team cleanly, clears isSpectator, retires 1 bot
    expect(room.joinTeam('h1', 'auto')).toBe(true);
    expect(h1.isSpectator).toBe(false);
    expect(h1.alive).toBe(true);
    expect(h1.spectateMode).toBe('none');
    expect(room.getSummary().botCount).toBe(7);

    // join_team: explicit opposite team switches cleanly & keeps teams balanced (4v4)
    const targetTeam: TeamId = h1.team === 1 ? 2 : 1;
    expect(room.joinTeam('h1', targetTeam)).toBe(true);
    expect(h1.team).toBe(targetTeam);
    const activeT1 = [...w.players.values()].filter((p) => !p.isSpectator && p.team === 1).length;
    const activeT2 = [...w.players.values()].filter((p) => !p.isSpectator && p.team === 2).length;
    expect(activeT1).toBe(4);
    expect(activeT2).toBe(4);

    // Same team join_team is a no-op (returns false)
    expect(room.joinTeam('h1', targetTeam)).toBe(false);
    // Out-of-range team (3 on 2-team map) rejected cleanly
    expect(room.joinTeam('h1', 3)).toBe(false);
  });

  it('tracks returns, tag & escort assists, streak/bestStreak, aliveCounts, matchTimeRemainingMs, mvpId, and binary roundtrip', () => {
    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('stats-room', 'StatsRoom', map, 'ctf', {
      ruleset: 'q2_un_nerfed',
      lagCompMode: 'off',
      scoreLimit: 1,
      timeLimitSec: 300,
    });

    const p1 = world.addPlayer('p1', 'Carrier', false, 1);
    const p2 = world.addPlayer('p2', 'Escort', false, 1);
    const e1 = world.addPlayer('e1', 'EnemyOne', false, 2);
    const e2 = world.addPlayer('e2', 'EnemyTwo', false, 2);

    expect(world.computeAliveCounts()).toEqual({ 1: 2, 2: 2 });
    const initialRemaining = world.getMatchTimeRemainingMs();
    expect(initialRemaining).toBe(300_000);

    // 1. Damage/tag assist + streak + bestStreak
    p1.pmove.origin = [-300, 260, 24.05];
    p2.pmove.origin = [-420, 260, 24.05];
    e1.pmove.origin = [-120, 260, 24.05];
    e2.pmove.origin = [400, 260, 24.05];
    world.switchMarker(p1, 'carbine');
    p1.barrel = 'steel';

    world.recordAssistTag('e1', 'p2');
    world.applyHumanInput('p1', {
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
    for (let t = 0; t < 20 && e1.alive; t++) world.step();
    expect(e1.alive).toBe(false);
    expect(p1.kills).toBe(1);
    expect(p1.streak).toBe(1);
    expect(p1.bestStreak).toBe(1);
    expect(p2.assists).toBe(1);
    expect(world.computeAliveCounts()).toEqual({ 1: 2, 2: 1 });
    expect(world.getMatchTimeRemainingMs()).toBeLessThan(initialRemaining);

    // Second consecutive kill builds streak=2, bestStreak=2
    e2.pmove.origin = [-120, 260, 24.05];
    p1.nextFireMs = 0;
    for (let t = 0; t < 20 && e2.alive; t++) world.step();
    world.applyHumanInput('p1', {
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
    expect(e2.alive).toBe(false);
    expect(p1.streak).toBe(2);
    expect(p1.bestStreak).toBe(2);

    // Respawn e1 and eliminate p1 -> p1.streak resets to 0 while bestStreak stays 2!
    world.spawnPlayer(e1);
    e1.pmove.origin = [-120, 260, 24.05];
    p1.pmove.origin = [-300, 260, 24.05];
    world.switchMarker(e1, 'carbine');
    e1.barrel = 'steel';
    world.applyHumanInput('e1', {
      seq: 1,
      dtMs: 16,
      forward: 0,
      right: 0,
      yaw: Math.PI,
      pitch: 0,
      jump: false,
      crouch: false,
      fire: true,
    });
    for (let t = 0; t < 20 && p1.alive; t++) world.step();
    world.applyHumanInput('e1', {
      seq: 2,
      dtMs: 16,
      forward: 0,
      right: 0,
      yaw: Math.PI,
      pitch: 0,
      jump: false,
      crouch: false,
      fire: false,
    });
    expect(p1.alive).toBe(false);
    expect(p1.streak).toBe(0);
    expect(p1.bestStreak).toBe(2);

    // 2. Flag return stat: e1 grabs T1 flag, drops it -> p2 returns T1 flag -> p2.returns === 1
    world.spawnPlayer(p1);
    const t1Flag = world.flags.find((f) => f.team === 1)!;
    const t2Flag = world.flags.find((f) => f.team === 2)!;
    e1.pmove.origin = [t1Flag.origin[0], t1Flag.origin[1], t1Flag.origin[2]];
    world.step();
    expect(e1.carryingFlagId).toBe(t1Flag.id);
    world.dropItem('e1', 'flag');
    expect(t1Flag.state).toBe('dropped');
    // Move e1 away so p2 touches dropped T1 flag cleanly
    e1.pmove.origin = [600, 0, 24.05];
    p2.pmove.origin = [t1Flag.origin[0], t1Flag.origin[1], t1Flag.origin[2]];
    world.step();
    expect(t1Flag.state).toBe('home');
    expect(p2.returns).toBe(1);

    // 3. Flag escort assist + match end mvpId!
    p1.pmove.origin = [t2Flag.origin[0], t2Flag.origin[1], t2Flag.origin[2]];
    p2.pmove.origin = [t2Flag.origin[0] - 80, t2Flag.origin[1], t2Flag.origin[2]];
    world.step(); // p1 grabs T2 flag
    expect(p1.carryingFlagId).toBe(t2Flag.id);
    world.step(); // p2 escorts within 340u -> recorded in p1.escortBy

    const t1Base = map.bases.find((b) => b.team === 1)!;
    p1.pmove.origin = [t1Base.center[0], t1Base.center[1], t1Base.center[2]];
    p2.pmove.origin = [t1Base.center[0] + 60, t1Base.center[1], t1Base.center[2]];
    world.step(); // Capture! Hits scoreLimit=1 -> matchOver & mvpId computed!

    expect(p1.captures).toBe(1);
    expect(p2.assists).toBe(2); // 1 tag assist + 1 flag-escort assist!
    expect(world.matchOver).toBe(true);
    // p1 weight = 1*4 + 2*2 + 0*2 + 0 = 8; p2 weight = 0 + 0 + 1*2 + 2 = 4 -> p1 is MVP!
    expect(world.mvpId).toBe('p1');

    // Verify binary + meta snapshot roundtrip
    const snap = world.buildSnapshot([world.getSummary(8)], []);
    const ctx = makeDecodeCtx(world);
    const dec = world.buildSnapshot([], []);
    const bin = encodeBinarySnapshot(snap, world.playerIdToSlot, true);
    decodeBinarySnapshot(bin, ctx, dec);
    expect(dec.mvpId).toBe('p1');
    expect(dec.aliveCounts).toEqual(snap.aliveCounts);
    expect(dec.matchTimeRemainingMs).toBe(snap.matchTimeRemainingMs);
    const decP1 = dec.players.find((pl) => pl.id === 'p1')!;
    const decP2 = dec.players.find((pl) => pl.id === 'p2')!;
    expect(decP1.bestStreak).toBe(2);
    expect(decP1.captures).toBe(1);
    expect(decP2.returns).toBe(1);
    expect(decP2.assists).toBe(2);
  });

  it('freezes movement, firing, grenades, and bots during roundCountdownMs and releases cleanly at 0', () => {
    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('countdown-room', 'CountdownRoom', map, 'elim', {
      ruleset: 'q2_un_nerfed',
    });
    const bots = new BotDirector(world);
    const h1 = world.addPlayer('h1', 'FrozenHuman', false, 1);
    const b1 = world.addPlayer('b1', 'FrozenBot', true, 2);

    // Boot starts at 0 (never stalls initial spawn/tests)
    expect(world.roundCountdownMs).toBe(0);

    // Start explicit 3000ms countdown
    world.startRoundCountdown(ROUND_COUNTDOWN_MS);
    expect(world.roundCountdownMs).toBe(ROUND_COUNTDOWN_MS);

    h1.pmove.origin = [-400, 260, 24.05];
    h1.pmove.velocity = [0, 0, 0];
    b1.pmove.origin = [400, -260, 24.05];
    const startX = h1.pmove.origin[0];
    const startY = h1.pmove.origin[1];

    // Binary snapshot roundtrips roundCountdownMs cleanly
    {
      const snap = world.buildSnapshot([world.getSummary(8)], []);
      const bin = encodeBinarySnapshot(snap, world.playerIdToSlot, true);
      const dec = world.buildSnapshot([], []);
      decodeBinarySnapshot(bin, makeDecodeCtx(world), dec);
      expect(dec.roundCountdownMs).toBe(ROUND_COUNTDOWN_MS);
    }

    // Attempt full movement + firing + grenade + smoke while frozen
    world.applyHumanInput('h1', {
      seq: 1,
      dtMs: 16,
      forward: 1,
      right: 1,
      yaw: 0,
      pitch: 0,
      jump: false,
      crouch: false,
      fire: true,
      throwGrenade: true,
      throwSmoke: true,
    });

    for (let t = 0; t < 30; t++) {
      bots.updateBots();
      const { tickShotEvents } = world.step();
      expect(tickShotEvents.length).toBe(0);
      expect(b1.firing).toBe(false);
    }

    expect(Math.hypot(h1.pmove.origin[0] - startX, h1.pmove.origin[1] - startY)).toBeLessThan(0.01);
    expect(world.projectiles.length).toBe(0);
    expect(world.grenades.length).toBe(0);
    expect(h1.grenades).toBe(2);
    expect(h1.smokeGrenades).toBe(1);
    expect(world.roundCountdownMs).toBeGreaterThan(2000);

    // Drain remaining countdown to 0
    for (let t = 0; t < 220 && world.roundCountdownMs > 0; t++) {
      bots.updateBots();
      world.step();
    }
    expect(world.roundCountdownMs).toBe(0);

    // Once released, movement & firing work immediately!
    world.applyHumanInput('h1', {
      seq: 2,
      dtMs: 16,
      forward: 1,
      right: 0,
      yaw: 0,
      pitch: 0,
      jump: false,
      crouch: false,
      fire: true,
    });
    const postRelease = world.step();
    expect(postRelease.tickShotEvents.length).toBe(1);
    for (let t = 0; t < 8; t++) world.step();
    expect(h1.pmove.origin[0]).toBeGreaterThan(startX + 15);
  });

  it('handles join_team (0 / explicit / auto) cleanly over live WebSocket', async () => {
    const srv = createDp3Server({ pballDir: '__standalone__', maxPlayersPerRoom: 8 });
    await new Promise<void>((resolve) => srv.httpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      let playerId = '';
      let roomId = '';

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('WS join_team timeout')), 5000);
        ws.once('error', reject);
        ws.once('open', () => ws.send(JSON.stringify({ type: 'join', name: 'WsTeam', binary: true })));
        ws.on('message', (raw, isBinary) => {
          if (isBinary) return;
          const msg = JSON.parse(String(raw)) as ServerMessage;
          if (msg.type === 'welcome') {
            playerId = msg.playerId;
            roomId = msg.roomId;
            clearTimeout(timer);
            resolve();
          }
        });
      });

      const room = srv.manager.rooms.get(roomId)!;
      const p = room.world.players.get(playerId)!;

      ws.send(JSON.stringify({ type: 'join_team', team: 0 }));
      await new Promise((r) => setTimeout(r, 60));
      expect(p.isSpectator).toBe(true);
      expect(p.alive).toBe(false);

      ws.send(JSON.stringify({ type: 'join_team', team: 2 }));
      await new Promise((r) => setTimeout(r, 60));
      expect(p.isSpectator).toBe(false);
      expect(p.alive).toBe(true);
      expect(p.team).toBe(2);

      ws.send(JSON.stringify({ type: 'join_team', team: 'auto' }));
      await new Promise((r) => setTimeout(r, 60));
      expect(p.isSpectator).toBe(false);
      expect(p.alive).toBe(true);

      ws.close();
    } finally {
      await srv.close();
    }
  });
});

describe('Wave 2 #3 — True 4-Team CTF & Elim', () => {
  it('parses synthetic 4-team IBSP v38 cleanly and validates real mounted 4-team vs 2-team DP2 BSPs with 0 startsolid spawns', () => {
    // 1. Standalone deterministic 4-team IBSP v38 parser check (always runs in CI!)
    const synthEnts = [
      `{ "classname" "worldspawn" "message" "Quad Arena" "team1" "red" "team2" "blue" "team3" "yellow" "team4" "purple" }`,
      `{ "classname" "info_player_team1" "origin" "-400 0 32" "angle" "0" }`,
      `{ "classname" "info_player_team2" "origin" "400 0 32" "angle" "180" }`,
      `{ "classname" "info_player_team3" "origin" "0 400 32" "angle" "270" }`,
      `{ "classname" "info_player_team4" "origin" "0 -400 32" "angle" "90" }`,
      `{ "classname" "flag" "teamnumber" "1" "origin" "-450 0 32" }`,
      `{ "classname" "flag" "teamnumber" "2" "origin" "450 0 32" }`,
      `{ "classname" "flag" "teamnumber" "3" "origin" "0 450 32" }`,
      `{ "classname" "flag" "teamnumber" "4" "origin" "0 -450 32" }`,
    ].join('\n');
    const parsedQuad = parseBsp(buildMinimalIbspBuffer(synthEnts), 'quad_synth');
    expect(parsedQuad.activeTeamCount).toBe(4);
    expect(parsedQuad.teamColors).toEqual({ 1: 'red', 2: 'blue', 3: 'yellow', 4: 'purple' });
    for (const t of [1, 2, 3, 4] as TeamId[]) {
      expect(parsedQuad.spawns.some((s) => s.team === t)).toBe(true);
      expect(parsedQuad.flags.some((f) => f.team === t)).toBe(true);
      expect(parsedQuad.bases.some((b) => b.team === t)).toBe(true);
    }

    // 2. Real mounted DP2 BSP corpus check (skips gracefully if DP3_PBALL_DIR absent)
    if (!fs.existsSync(path.join(LOCAL_PBALL_DIR, 'maps', 'pbcup.bsp'))) return;

    // Authentic mounted 4-team CTF BSPs: shazam44, kaos, madness, winter1
    for (const mapName of ['shazam44', 'kaos', 'madness', 'winter1']) {
      const bspPath = path.join(LOCAL_PBALL_DIR, 'maps', `${mapName}.bsp`);
      if (!fs.existsSync(bspPath)) continue;
      const map = parseBsp(new Uint8Array(fs.readFileSync(bspPath)), mapName);
      expect(map.activeTeamCount, `${mapName} activeTeamCount`).toBe(4);
      const distinctColors = new Set([
        map.teamColors[1],
        map.teamColors[2],
        map.teamColors[3],
        map.teamColors[4],
      ]);
      expect(distinctColors.size, `${mapName} 4 distinct team colors`).toBe(4);
      for (const t of [1, 2, 3, 4] as TeamId[]) {
        expect(map.spawns.filter((s) => s.team === t).length, `${mapName} T${t} spawns`).toBeGreaterThan(0);
        expect(map.flags.filter((f) => f.team === t).length, `${mapName} T${t} flags`).toBeGreaterThan(0);
        expect(map.bases.filter((b) => b.team === t).length, `${mapName} T${t} bases`).toBeGreaterThan(0);
      }

      const collider = new BspCollider(map);
      let solidCount = 0;
      for (const sp of map.spawns) {
        const tr = collider.traceBox(PLAYER_MINS, PLAYER_STAND_MAXS, sp.origin, sp.origin, MASK_PLAYERSOLID);
        if (tr.startsolid || tr.allsolid) solidCount++;
      }
      expect(solidCount, `${mapName} startsolid spawns`).toBe(0);
    }

    // Authentic mounted 2-team BSPs stay activeTeamCount === 2 with 0 startsolid spawns
    for (const mapName of ['pbcup', 'blitz', 'castle1', 'midnight', 'propaint1']) {
      const bspPath = path.join(LOCAL_PBALL_DIR, 'maps', `${mapName}.bsp`);
      if (!fs.existsSync(bspPath)) continue;
      const map = parseBsp(new Uint8Array(fs.readFileSync(bspPath)), mapName);
      expect(map.activeTeamCount, `${mapName} activeTeamCount`).toBe(2);
      expect(map.teamColors[3], `${mapName} no team3 color`).toBeUndefined();
      expect(map.teamColors[4], `${mapName} no team4 color`).toBeUndefined();

      const collider = new BspCollider(map);
      let solidCount = 0;
      for (const sp of map.spawns) {
        const tr = collider.traceBox(PLAYER_MINS, PLAYER_STAND_MAXS, sp.origin, sp.origin, MASK_PLAYERSOLID);
        if (tr.startsolid || tr.allsolid) solidCount++;
      }
      expect(solidCount, `${mapName} startsolid spawns`).toBe(0);
    }
  });

  it('runs 8 bots split 2x4 across Teams 1-4, cross-team combat/captures, 4-team elim, and lossless 4-team binary roundtrip', () => {
    const quadMap = buildSynthetic4TeamMap();
    const world = new MatchWorld('quad-ctf', 'QuadCTF', quadMap, 'ctf', {
      ruleset: 'q2_un_nerfed',
      lagCompMode: 'off',
    });
    expect(world.activeTeamCount).toBe(4);

    const bots = new BotDirector(world);
    for (let i = 0; i < 8; i++) {
      world.addPlayer(`q${i}`, `QuadBot${i}`, true);
    }

    // 8 bots split strictly 2x4 across Teams 1..4
    for (const t of [1, 2, 3, 4] as TeamId[]) {
      const cnt = [...world.players.values()].filter((p) => p.team === t).length;
      expect(cnt, `Team ${t} bot count`).toBe(2);
    }

    // Cross-team combat: Team 3 eliminates Team 4 cleanly
    const t3 = [...world.players.values()].find((p) => p.team === 3)!;
    const t4 = [...world.players.values()].find((p) => p.team === 4)!;
    const t1 = [...world.players.values()].find((p) => p.team === 1)!;
    t3.isBot = false;
    t4.isBot = false;
    t1.isBot = false;
    world.switchMarker(t3, 'carbine');
    t3.barrel = 'steel';
    t3.pmove.origin = [-300, 260, 24.05];
    t3.pmove.velocity = [0, 0, 0];
    t4.pmove.origin = [-120, 260, 24.05];
    t4.pmove.velocity = [0, 0, 0];
    world.applyHumanInput(t3.id, {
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
    for (let k = 0; k < 20 && t4.alive; k++) world.step();
    world.applyHumanInput(t3.id, {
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
    expect(t4.alive).toBe(false);
    expect(t3.kills).toBe(1);

    // Cross-team flag captures: Team 3 captures Team 4's flag; Team 1 captures Team 3's flag
    const flag4 = world.flags.find((f) => f.team === 4)!;
    const base3 = quadMap.bases.find((b) => b.team === 3)!;
    t3.pmove.origin = [flag4.origin[0], flag4.origin[1], flag4.origin[2]];
    world.step();
    expect(t3.carryingFlagId).toBe(flag4.id);
    t3.pmove.origin = [base3.center[0], base3.center[1], base3.center[2]];
    world.step();
    expect(world.scores[3]).toBe(1);
    expect(t3.captures).toBe(1);

    const flag3 = world.flags.find((f) => f.team === 3)!;
    const base1 = quadMap.bases.find((b) => b.team === 1)!;
    t1.pmove.origin = [flag3.origin[0], flag3.origin[1], flag3.origin[2]];
    world.step();
    t1.pmove.origin = [base1.center[0], base1.center[1], base1.center[2]];
    world.step();
    expect(world.scores[1]).toBe(1);

    // Verify join_team 1..4 & legacy switch_team 1->2->3->4->1 on 4-team map
    expect(world.joinTeam(t1.id, 3)).toBe(true);
    expect(t1.team).toBe(3);
    world.switchTeam(t1.id);
    expect(t1.team).toBe(4);
    world.switchTeam(t1.id);
    expect(t1.team).toBe(1);

    // Binary snapshot roundtrip preserves 4-team team/scores/aliveCounts/teamColors/flags
    // Clear any in-flight projectiles/dropped items first so we also verify exact quiet 8p 4-team byte size!
    world.projectiles.length = 0;
    world.droppedItems.length = 0;
    const snap = world.buildSnapshot([world.getSummary(8)], []);
    const bin = encodeBinarySnapshot(snap, world.playerIdToSlot, true);
    const jsonBytes = Buffer.byteLength(JSON.stringify({ type: 'snapshot', snapshot: snap }), 'utf8');
    expect(bin[0]).toBe(OP_BINARY_SNAPSHOT);
    // 40B header + 8 * 41B players + 4 * 16B flags = 432B quiet 4-team snapshot (>10x smaller than JSON!)
    expect(bin.byteLength).toBe(432);
    expect(bin.byteLength).toBeLessThan(jsonBytes / 10);

    const dec = world.buildSnapshot([], []);
    decodeBinarySnapshot(bin, makeDecodeCtx(world), dec);
    expect(dec.activeTeamCount).toBe(4);
    expect(dec.scores).toEqual({ 1: 1, 2: 0, 3: 1, 4: 0 });
    expect(dec.teamColors).toEqual({ 1: 'red', 2: 'blue', 3: 'yellow', 4: 'purple' });
    expect(dec.aliveCounts).toEqual(snap.aliveCounts);
    for (const t of [1, 2, 3, 4] as TeamId[]) {
      expect(dec.players.filter((pl) => pl.team === t).length, `decoded T${t} count`).toBe(2);
    }

    // 4-Team Elimination round win: only ends when <= 1 team remains alive!
    const elim4 = new MatchWorld('quad-elim', 'QuadElim', quadMap, 'elim');
    const e1 = elim4.addPlayer('e1', 'E1', false, 1);
    const e2 = elim4.addPlayer('e2', 'E2', false, 2);
    const e3 = elim4.addPlayer('e3', 'E3', false, 3);
    const e4 = elim4.addPlayer('e4', 'E4', false, 4);
    e1.alive = false;
    e2.alive = false;
    elim4.step(); // Still 2 teams alive (T3 & T4) -> round stays active!
    expect(elim4.roundState).toBe('active');
    e4.alive = false;
    elim4.step(); // Only T3 survives -> T3 wins round!
    expect(elim4.roundState).toBe('intermission');
    expect(elim4.scores[3]).toBe(1);
    expect(e3.alive).toBe(true);

    // Real mounted 4-team 8-bot CTF soak on kaos.bsp (when mounted locally)
    const kaosPath = path.join(LOCAL_PBALL_DIR, 'maps', 'kaos.bsp');
    if (fs.existsSync(kaosPath)) {
      const kaosMap = parseBsp(new Uint8Array(fs.readFileSync(kaosPath)), 'kaos');
      const kaosWorld = new MatchWorld('real_kaos', 'kaos', kaosMap, 'ctf');
      const kaosBots = new BotDirector(kaosWorld);
      for (let i = 0; i < 8; i++) kaosWorld.addPlayer(`kb_${i}`, kaosBots.nextBotCallsign(), true);
      for (const t of [1, 2, 3, 4] as TeamId[]) {
        expect([...kaosWorld.players.values()].filter((p) => p.team === t).length).toBe(2);
      }
      let splats = 0;
      for (let tick = 0; tick < SIM_TICK_RATE * 10; tick++) {
        kaosBots.updateBots();
        splats += kaosWorld.step().tickSplats.length;
      }
      expect(splats).toBeGreaterThan(0);
      for (const p of kaosWorld.players.values()) {
        expect(Number.isFinite(p.pmove.origin[0])).toBe(true);
        expect(Number.isFinite(p.pmove.origin[2])).toBe(true);
      }
    }
    void bots;
  });
});

describe('Wave 2 #4 — Dropped Gear Physics, drop_item/empty_co2 & Authentic DP2 CO2 Spare Tiers', () => {
  it('drops upgraded gear & flag with gravity/bounce settling on elimination, sets hands_up pose, allows pickup, and despawns after 25s TTL', () => {
    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('drops-room', 'DropsRoom', map, 'ctf', {
      ruleset: 'q2_un_nerfed',
      lagCompMode: 'off',
    });

    const killer = world.addPlayer('k1', 'Killer', false, 1);
    const victim = world.addPlayer('v1', 'LoadedVictim', false, 2);
    const looter = world.addPlayer('l1', 'Looter', false, 1);

    // Load victim with upgraded gear + carried T1 flag
    world.switchMarker(victim, 'automag');
    victim.barrel = 'steel';
    victim.hopperMax = 300;
    victim.ammo = 300;
    victim.co2Spares = { g12: 0, oz7: 1, oz12: 0, oz20: 0 };

    const t1Flag = world.flags.find((f) => f.team === 1)!;
    victim.pmove.origin = [t1Flag.origin[0], t1Flag.origin[1], t1Flag.origin[2]];
    world.step();
    expect(victim.carryingFlagId).toBe(t1Flag.id);

    // Position duel on open runway (keep looter far away while victim drops)
    killer.pmove.origin = [-420, 260, 24.05];
    victim.pmove.origin = [-220, 260, 24.05];
    looter.pmove.origin = [500, -260, 24.05];
    world.switchMarker(killer, 'carbine');
    killer.barrel = 'steel';

    world.applyHumanInput('k1', {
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
    for (let t = 0; t < 20 && victim.alive; t++) world.step();
    world.applyHumanInput('k1', {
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
    expect(victim.eliminatedPose).toBe('hands_up');
    expect(victim.carryingFlagId).toBeNull();
    expect(t1Flag.state).toBe('dropped');

    // Verify all 5 dropped item kinds spawned (marker, barrel, hopper, co2, flag)
    const kinds = new Set(world.droppedItems.map((it) => it.kind));
    expect(kinds.has('marker')).toBe(true);
    expect(kinds.has('barrel')).toBe(true);
    expect(kinds.has('hopper')).toBe(true);
    expect(kinds.has('co2')).toBe(true);
    expect(kinds.has('flag')).toBe(true);

    // Step physics ticks so gravity + bounce settle all items to grounded=true
    for (let t = 0; t < 180; t++) {
      world.step();
      if (world.droppedItems.every((it) => it.grounded)) break;
    }
    expect(world.droppedItems.length).toBeGreaterThanOrEqual(5);
    expect(world.droppedItems.every((it) => it.grounded)).toBe(true);
    const settledFlagItem = world.droppedItems.find((it) => it.kind === 'flag')!;
    expect(t1Flag.origin[0]).toBeCloseTo(settledFlagItem.origin[0], 1);
    expect(t1Flag.origin[2]).toBeCloseTo(settledFlagItem.origin[2], 1);

    // Binary snapshot roundtrip preserves eliminatedPose & droppedItems
    {
      const snap = world.buildSnapshot([world.getSummary(8)], []);
      const bin = encodeBinarySnapshot(snap, world.playerIdToSlot, true);
      const dec = world.buildSnapshot([], []);
      decodeBinarySnapshot(bin, makeDecodeCtx(world), dec);
      const decVictim = dec.players.find((pl) => pl.id === 'v1')!;
      expect(decVictim.eliminatedPose).toBe('hands_up');
      expect(dec.droppedItems?.length).toBe(world.droppedItems.length);
      const decMarkerDrop = dec.droppedItems!.find((it) => it.kind === 'marker')!;
      expect(decMarkerDrop.subtype).toBe('automag');
      expect(decMarkerDrop.grounded).toBe(true);
    }

    // Looter starts with base gear and walks over dropped marker, barrel, hopper, and CO2 -> upgrades cleanly!
    looter.marker = 'pgp';
    looter.barrel = 'none';
    looter.hopperMax = 100;
    looter.ammo = 50;
    looter.co2Spares = { g12: 0, oz7: 0, oz12: 0, oz20: 0 };

    const collectTarget = (kind: 'marker' | 'barrel' | 'hopper' | 'co2') => {
      const item = world.droppedItems.find((it) => it.kind === kind)!;
      expect(item, `dropped ${kind}`).toBeDefined();
      looter.pmove.origin = [item.origin[0], item.origin[1], item.origin[2] + 18];
      looter.pmove.velocity = [0, 0, 0];
      world.step();
    };
    collectTarget('marker');
    collectTarget('barrel');
    collectTarget('hopper');
    collectTarget('co2');

    expect(looter.marker).toBe('automag');
    expect(looter.barrel).toBe('steel');
    expect(looter.hopperMax).toBe(300);
    expect(looter.co2Spares.oz7).toBe(1);

    // 25s TTL despawn check: drop a barrel manually, move everyone away, advance past DROPPED_ITEM_TTL_MS
    looter.pmove.origin = [-620, 260, 24.05];
    expect(world.dropItem('l1', 'barrel')).toBe(true);
    const droppedBarrel = world.droppedItems.find((it) => it.kind === 'barrel')!;
    expect(droppedBarrel).toBeDefined();
    looter.pmove.origin = [500, -260, 24.05];
    killer.pmove.origin = [560, -260, 24.05];

    const ttlTicks = Math.ceil(((DROPPED_ITEM_TTL_MS + 400) / 1000) * SIM_TICK_RATE);
    for (let t = 0; t < ttlTicks; t++) {
      world.step();
    }
    expect(world.droppedItems.some((it) => it.id === droppedBarrel.id)).toBe(false);
  });

  it('handles manual drop_item (gun, flag, co2, hopper, barrel) & empty_co2 in sim and over live WebSocket', async () => {
    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('manual-drop', 'ManualDrop', map, 'ctf');
    const p = world.addPlayer('h1', 'Dropper', false, 1);

    world.switchMarker(p, 'automag');
    p.barrel = 'steel';
    p.hopperMax = 300;
    p.ammo = 250;
    p.co2Spares = { g12: 1, oz7: 1, oz12: 0, oz20: 0 };
    p.pmove.origin = [-400, 260, 24.05];
    p.yaw = 0;

    // Grab enemy flag and drop it
    const t2Flag = world.flags.find((f) => f.team === 2)!;
    p.pmove.origin = [t2Flag.origin[0], t2Flag.origin[1], t2Flag.origin[2]];
    world.step();
    expect(p.carryingFlagId).toBe(t2Flag.id);
    expect(world.dropItem('h1', 'flag')).toBe(true);
    expect(p.carryingFlagId).toBeNull();
    expect(t2Flag.state).toBe('dropped');
    // Immediately stepping does NOT re-grab own dropped flag (350ms grace!)
    world.step();
    expect(p.carryingFlagId).toBeNull();

    p.pmove.origin = [-400, 260, 24.05];
    expect(world.dropItem('h1', 'gun')).toBe(true);
    expect(p.marker).not.toBe('automag');
    expect(world.droppedItems.some((it) => it.kind === 'marker' && it.subtype === 'automag')).toBe(true);

    expect(world.dropItem('h1', 'barrel')).toBe(true);
    expect(p.barrel).toBe('none');
    expect(world.droppedItems.some((it) => it.kind === 'barrel' && it.subtype === 'steel')).toBe(true);

    expect(world.dropItem('h1', 'hopper')).toBe(true);
    expect(p.hopperMax).toBe(100);
    expect(p.ammo).toBeLessThanOrEqual(100);
    expect(world.droppedItems.some((it) => it.kind === 'hopper' && it.subtype === '300')).toBe(true);

    // Drop CO2 drops highest spare first (7oz), then 12g, then loaded bottle -> noAir
    expect(world.dropItem('h1', 'co2')).toBe(true);
    expect(p.co2Spares.oz7).toBe(0);
    expect(world.droppedItems.some((it) => it.kind === 'co2' && it.subtype === '7oz')).toBe(true);

    // empty_co2 vents loaded CO2 to 0 and immediately triggers swap into remaining 12g spare!
    expect(world.emptyCo2('h1')).toBe(true);
    expect(p.co2).toBe(0);
    expect(p.co2Spares.g12).toBe(0);
    expect(p.co2SwappingMs).toBeGreaterThan(0);

    // Live WebSocket drop_item & empty_co2
    const srv = createDp3Server({ pballDir: '__standalone__', maxPlayersPerRoom: 8 });
    await new Promise<void>((resolve) => srv.httpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      let playerId = '';
      let roomId = '';
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('WS drop timeout')), 5000);
        ws.once('error', reject);
        ws.once('open', () => ws.send(JSON.stringify({ type: 'join', name: 'WsDropper', binary: true })));
        ws.on('message', (raw, isBinary) => {
          if (isBinary) return;
          const msg = JSON.parse(String(raw)) as ServerMessage;
          if (msg.type === 'welcome') {
            playerId = msg.playerId;
            roomId = msg.roomId;
            clearTimeout(timer);
            resolve();
          }
        });
      });

      const room = srv.manager.rooms.get(roomId)!;
      const wp = room.world.players.get(playerId)!;
      wp.barrel = 'steel';
      wp.co2Spares = { g12: 0, oz7: 0, oz12: 0, oz20: 0 };

      ws.send(JSON.stringify({ type: 'drop_item', kind: 'barrel' }));
      ws.send(JSON.stringify({ type: 'empty_co2' }));
      await new Promise((r) => setTimeout(r, 80));

      expect(wp.barrel).toBe('none');
      expect(wp.noAir).toBe(true);
      expect(room.world.droppedItems.some((it) => it.kind === 'barrel' && it.subtype === 'steel')).toBe(true);

      ws.close();
    } finally {
      await srv.close();
    }
  });

  it('auto-swaps CO2 spares in oz20->oz12->oz7->g12 order after co2ChangeDelayMs, blocks firing on noAir, and applies <15% velocity droop', () => {
    expect(CO2_BOTTLE_PROFILES['12g'].capacity).toBe(25);
    expect(CO2_BOTTLE_PROFILES['7oz'].capacity).toBe(80);
    expect(CO2_BOTTLE_PROFILES['12oz'].capacity).toBe(140);
    expect(CO2_BOTTLE_PROFILES['20oz'].capacity).toBe(220);

    expect(computeLowCo2VelocityMult(100)).toBe(1.0);
    expect(computeLowCo2VelocityMult(15)).toBe(1.0);
    expect(computeLowCo2VelocityMult(7.5)).toBeCloseTo(0.91, 4);
    expect(computeLowCo2VelocityMult(0)).toBeCloseTo(0.82, 4);

    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('co2-room', 'Co2Room', map, 'ctf', {
      ruleset: 'classic_dp2_golden',
      lagCompMode: 'off',
    });
    const delayMs = RULESET_PRESETS.classic_dp2_golden.co2ChangeDelayMs;
    expect(delayMs).toBeGreaterThan(0);

    const p = world.addPlayer('h1', 'AirTester', false, 1);
    world.switchMarker(p, 'autococker');
    p.barrel = 'none';
    p.pmove.origin = [-620, 260, 24.05];
    p.pmove.velocity = [0, 0, 0];

    // 1. Measure velocity droop at <15% CO2 vs 100% CO2
    const fireAndMeasureSpeed = (co2Val: number): number => {
      world.projectiles.length = 0;
      p.co2Size = '12oz';
      p.co2Max = 100;
      p.co2 = co2Val;
      p.noAir = false;
      p.co2SwappingMs = 0;
      p.nextFireMs = 0;
      p.pmove.origin = [-620, 260, 24.05];
      p.pmove.velocity = [0, 0, 0];
      world.applyHumanInput('h1', {
        seq: Math.round(co2Val * 10) + 1,
        dtMs: 16,
        forward: 0,
        right: 0,
        yaw: 0,
        pitch: 0,
        jump: false,
        crouch: false,
        fire: true,
      });
      world.step();
      world.applyHumanInput('h1', {
        seq: Math.round(co2Val * 10) + 2,
        dtMs: 16,
        forward: 0,
        right: 0,
        yaw: 0,
        pitch: 0,
        jump: false,
        crouch: false,
        fire: false,
      });
      expect(world.projectiles.length).toBe(1);
      const proj = world.projectiles[0];
      return Math.hypot(proj.velocity[0], proj.velocity[1], proj.velocity[2]);
    };

    const fullSpeed = fireAndMeasureSpeed(100);
    const lowSpeed = fireAndMeasureSpeed(5); // 5% CO2 -> ~0.88x velocity droop!
    expect(lowSpeed / fullSpeed).toBeCloseTo(computeLowCo2VelocityMult(5), 2);
    expect(lowSpeed).toBeLessThan(fullSpeed * 0.92);

    // 2. Auto-swap spare priority order: oz20 -> oz12 -> oz7 -> g12 after co2ChangeDelayMs
    p.co2Spares = { g12: 1, oz7: 1, oz12: 1, oz20: 1 };
    const expectedOrder: Array<'20oz' | '12oz' | '7oz' | '12g'> = ['20oz', '12oz', '7oz', '12g'];
    const swapTicks = Math.ceil(((delayMs + 100) / 1000) * SIM_TICK_RATE);

    for (const expectedSize of expectedOrder) {
      p.co2 = 0.5; // Last shot empties bottle and triggers auto-swap!
      p.nextFireMs = 0;
      world.applyHumanInput('h1', {
        seq: 500,
        dtMs: 16,
        forward: 0,
        right: 0,
        yaw: 0,
        pitch: 0,
        jump: false,
        crouch: false,
        fire: true,
      });
      world.step();
      expect(p.co2).toBe(0);
      expect(p.co2SwappingMs).toBeGreaterThan(0);

      // Firing while mid-swap MUST be blocked!
      p.nextFireMs = 0;
      const midSwapStep = world.step();
      expect(midSwapStep.tickShotEvents.length).toBe(0);

      world.applyHumanInput('h1', {
        seq: 501,
        dtMs: 16,
        forward: 0,
        right: 0,
        yaw: 0,
        pitch: 0,
        jump: false,
        crouch: false,
        fire: false,
      });
      for (let t = 0; t < swapTicks && p.co2SwappingMs > 0; t++) world.step();

      expect(p.co2SwappingMs).toBe(0);
      expect(p.noAir).toBe(false);
      expect(p.co2Size).toBe(expectedSize);
      expect(p.co2).toBe(CO2_BOTTLE_PROFILES[expectedSize].capacity);
    }

    // 3. Zero spares left -> exhausting final bottle sets noAir=true and blocks firing completely!
    expect(p.co2Spares).toEqual({ g12: 0, oz7: 0, oz12: 0, oz20: 0 });
    p.co2 = 0.5;
    p.nextFireMs = 0;
    world.applyHumanInput('h1', {
      seq: 600,
      dtMs: 16,
      forward: 0,
      right: 0,
      yaw: 0,
      pitch: 0,
      jump: false,
      crouch: false,
      fire: true,
    });
    world.step(); // Last shot drains CO2 to 0 -> no spares -> noAir = true!
    expect(p.noAir).toBe(true);

    // Subsequent fire attempts produce 0 shots!
    p.nextFireMs = 0;
    const blockedStep = world.step();
    expect(blockedStep.tickShotEvents.length).toBe(0);

    // Binary snapshot roundtrips noAir, co2Size, co2Spares accurately
    const snap = world.buildSnapshot([world.getSummary(8)], []);
    const bin = encodeBinarySnapshot(snap, world.playerIdToSlot, true);
    const dec = world.buildSnapshot([], []);
    decodeBinarySnapshot(bin, makeDecodeCtx(world), dec);
    const decP = dec.players.find((pl) => pl.id === 'h1')!;
    expect(decP.noAir).toBe(true);
    expect(decP.co2Size).toBe('12g');
    expect(decP.co2Spares).toEqual({ g12: 0, oz7: 0, oz12: 0, oz20: 0 });
    void MARKER_PROFILES;
  });
});

describe('Wave 2 #5 — Sliding func_door, Shattering func_breakable, func_model & info_player_intermission', () => {
  it('blocks when closed, opens smoothly on approach, holds wait, closes & reverses if blocked, and roundtrips binary snapshots', () => {
    const doorDef: BspDoorEntity = {
      id: 'door_0',
      modelIndex: 1,
      mins: [-260, 200, 0],
      maxs: [-220, 320, 96],
      origin: [-240, 260, 48],
      moveDir: [0, 0, 1],
      travelDist: 88,
      speed: 140,
      lip: 8,
      waitMs: 400,
      startOpen: false,
    };
    const map = buildDynamicDoorBreakableMap([doorDef], []);
    const world = new MatchWorld('door-room', 'DoorRoom', map, 'ctf');
    const p = world.addPlayer('h1', 'DoorWalker', false, 1);
    const ctx = makeDecodeCtx(world);
    const dec = world.buildSnapshot([], []);

    // Initially closed
    expect(world.dynamics.getDoorSnapshots().length).toBe(1);
    expect(world.dynamics.getDoorSnapshots()[0].state).toBe('closed');

    // Place player outside 56u proximity trigger (door minX=-260, player maxX = x+16 -> at x=-350 player maxX=-334, gap 74u > 56u)
    p.pmove.origin = [-350, 260, 24.05];
    p.pmove.velocity = [0, 0, 0];
    world.step();
    expect(world.dynamics.getDoorSnapshots()[0].state).toBe('closed');

    // Move player right up against closed door without triggering yet (verify active solid box blocks movement)
    const closedBoxes = world.dynamics.getActiveSolidBoxes();
    expect(closedBoxes.some((b) => b.id === 'door_0' && b.mins[2] === 0 && b.maxs[2] === 96)).toBe(true);

    // Approach within 56u proximity -> door opens smoothly 'closed' -> 'opening' -> 'open'!
    p.pmove.origin = [-296, 260, 24.05];
    world.step();
    expect(world.dynamics.getDoorSnapshots()[0].state).toBe('opening');

    // Binary snapshot roundtrip mid-opening
    {
      const snap = world.buildSnapshot([world.getSummary(8)], []);
      const bin = encodeBinarySnapshot(snap, world.playerIdToSlot, true);
      decodeBinarySnapshot(bin, ctx, dec);
      expect(dec.doors?.length).toBe(1);
      expect(dec.doors![0].id).toBe('door_0');
      expect(dec.doors![0].modelIndex).toBe(1);
      expect(dec.doors![0].state).toBe('opening');
      expect(dec.doors![0].originOffset[2]).toBeGreaterThan(0);
    }

    // Step until fully open (88u / 140 u/s ≈ 0.63s ≈ 41 ticks)
    for (let t = 0; t < 60; t++) {
      world.step();
      if (world.dynamics.getDoorSnapshots()[0].state === 'open') break;
    }
    expect(world.dynamics.getDoorSnapshots()[0].state).toBe('open');
    expect(world.dynamics.getDoorSnapshots()[0].originOffset[2]).toBeCloseTo(88, 1);

    // Player walks straight through open doorway from x=-296 -> x=-160 cleanly!
    world.applyHumanInput('h1', {
      seq: 1,
      dtMs: 16,
      forward: 1,
      right: 0,
      yaw: 0,
      pitch: 0,
      jump: false,
      crouch: false,
      fire: false,
    });
    for (let t = 0; t < 45; t++) world.step();
    expect(p.pmove.origin[0]).toBeGreaterThan(-210);

    // Move player well away from trigger -> waitMs (400ms) expires -> door enters 'closing'!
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
    p.pmove.origin = [-500, 260, 24.05];
    p.pmove.velocity = [0, 0, 0];
    let sawClosing = false;
    for (let t = 0; t < 60; t++) {
      world.step();
      if (world.dynamics.getDoorSnapshots()[0].state === 'closing') {
        sawClosing = true;
        break;
      }
    }
    expect(sawClosing).toBe(true);

    // Step underneath the closing door -> door detects player blocking it and reverses to 'opening'!
    p.pmove.origin = [-240, 260, 24.05];
    let reversed = false;
    for (let t = 0; t < 40; t++) {
      world.step();
      if (world.dynamics.getDoorSnapshots()[0].state === 'opening') {
        reversed = true;
        break;
      }
    }
    expect(reversed).toBe(true);

    // Move away again and let door complete full close back to 'closed'
    p.pmove.origin = [-500, 260, 24.05];
    for (let t = 0; t < 150; t++) {
      world.step();
      if (world.dynamics.getDoorSnapshots()[0].state === 'closed') break;
    }
    expect(world.dynamics.getDoorSnapshots()[0].state).toBe('closed');
    expect(world.dynamics.getDoorSnapshots()[0].originOffset[2]).toBeCloseTo(0, 1);
  });

  it('blocks players & paintballs with intact func_breakable, shatters on paintball & grenade blast, resets on new round, and roundtrips binary snapshots', () => {
    const glassPane: BspBreakableEntity = {
      id: 'breakable_0',
      modelIndex: 1,
      mins: [-260, 220, 0],
      maxs: [-244, 300, 96],
      origin: [-252, 260, 48],
      health: 1,
      material: 'glass',
      texture: 'pball/glass_01',
    };
    const crateBox: BspBreakableEntity = {
      id: 'breakable_1',
      modelIndex: 2,
      mins: [-140, 340, 0],
      maxs: [-80, 400, 64],
      origin: [-110, 370, 32],
      health: 2,
      material: 'crate',
      texture: 'pball/crate_01',
    };
    const map = buildDynamicDoorBreakableMap([], [glassPane, crateBox]);
    const world = new MatchWorld('brk-room', 'BrkRoom', map, 'ctf', {
      ruleset: 'q2_un_nerfed',
      lagCompMode: 'off',
    });
    const shooter = world.addPlayer('h1', 'GlassBreaker', false, 1);
    const enemy = world.addPlayer('h2', 'BehindGlass', false, 2);
    world.switchMarker(shooter, 'carbine');
    shooter.barrel = 'steel';

    // 1. Intact glass blocks player walking across x=-260
    shooter.pmove.origin = [-300, 260, 24.05];
    shooter.pmove.velocity = [0, 0, 0];
    enemy.pmove.origin = [-160, 260, 24.05];
    enemy.pmove.velocity = [0, 0, 0];

    world.applyHumanInput('h1', {
      seq: 1,
      dtMs: 16,
      forward: 1,
      right: 0,
      yaw: 0,
      pitch: 0,
      jump: false,
      crouch: false,
      fire: false,
    });
    for (let t = 0; t < 20; t++) world.step();
    // Blocked before glass face x=-260 (player maxX=+16 => origin X <= -275)
    expect(shooter.pmove.origin[0]).toBeLessThan(-270);

    // 2. First paintball hits intact glass (stopping before enemy!), shatters glass, emits BreakableShatterEvent!
    shooter.pmove.origin = [-340, 260, 24.05];
    shooter.pmove.velocity = [0, 0, 0];
    world.applyHumanInput('h1', {
      seq: 2,
      dtMs: 16,
      forward: 0,
      right: 0,
      yaw: 0,
      pitch: 0,
      jump: false,
      crouch: false,
      fire: true,
    });

    const ctx = makeDecodeCtx(world);
    const dec = world.buildSnapshot([], []);
    let sawShatter = false;

    for (let t = 0; t < 15; t++) {
      const { tickShatterEvents } = world.step();
      if (t === 0) {
        // Stop after single shot so we verify the glass stopped shot #1 before reaching enemy
        world.applyHumanInput('h1', {
          seq: 3,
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
      if (tickShatterEvents.length > 0) {
        sawShatter = true;
        expect(tickShatterEvents[0].breakableId).toBe('breakable_0');
        expect(tickShatterEvents[0].material).toBe('glass');
        expect(tickShatterEvents[0].shooterId).toBe('h1');

        // Roundtrip breakables + shatterEvents cleanly through binary snapshot!
        const snap = world.buildSnapshot([world.getSummary(8)], [], [], [], tickShatterEvents);
        const bin = encodeBinarySnapshot(snap, world.playerIdToSlot, true);
        decodeBinarySnapshot(bin, ctx, dec);
        expect(dec.breakables?.length).toBe(2);
        expect(dec.breakables![0].broken).toBe(true);
        expect(dec.breakables![0].material).toBe('glass');
        expect(dec.breakables![1].broken).toBe(false);
        expect(dec.shatterEvents?.length).toBe(1);
        expect(dec.shatterEvents![0].breakableId).toBe('breakable_0');
        expect(dec.shatterEvents![0].material).toBe('glass');
        expect(dec.shatterEvents![0].shooterId).toBe('h1');
        break;
      }
    }

    expect(sawShatter).toBe(true);
    expect(enemy.alive).toBe(true); // Intact glass absorbed shot #1!
    expect(world.dynamics.getBreakableSnapshots()[0].broken).toBe(true);

    // 3. Now broken: next shot passes straight through and eliminates enemy, AND player walks straight through!
    shooter.nextFireMs = 0;
    world.applyHumanInput('h1', {
      seq: 4,
      dtMs: 16,
      forward: 1,
      right: 0,
      yaw: 0,
      pitch: 0,
      jump: false,
      crouch: false,
      fire: true,
    });
    for (let t = 0; t < 35; t++) world.step();
    expect(enemy.alive).toBe(false);
    expect(shooter.pmove.origin[0]).toBeGreaterThan(-240); // Walked cleanly through broken glass!

    // 4. Grenade blast shatters nearby 2-HP crate!
    shooter.pmove.origin = [-220, 370, 24.05];
    shooter.pmove.velocity = [0, 0, 0];
    world.applyHumanInput('h1', {
      seq: 5,
      dtMs: 16,
      forward: 0,
      right: 0,
      yaw: 0,
      pitch: 0.05,
      jump: false,
      crouch: false,
      fire: false,
      throwGrenade: true,
      grenadeCookMs: 1200,
    });
    let sawCrateShatter = false;
    const maxGrenTicks = Math.ceil(((GRENADE_FUSE_MS + 200) / 1000) * SIM_TICK_RATE);
    for (let t = 0; t < maxGrenTicks; t++) {
      const { tickShatterEvents } = world.step();
      if (t === 0) {
        world.applyHumanInput('h1', {
          seq: 6,
          dtMs: 16,
          forward: 0,
          right: 0,
          yaw: 0,
          pitch: 0.05,
          jump: false,
          crouch: false,
          fire: false,
          throwGrenade: false,
        });
      }
      if (tickShatterEvents.some((ev) => ev.breakableId === 'breakable_1' && ev.material === 'crate')) {
        sawCrateShatter = true;
        break;
      }
    }
    expect(sawCrateShatter).toBe(true);
    expect(world.dynamics.getBreakableSnapshots()[1].broken).toBe(true);

    // 5. resetRound() restores all breakables intact with full health!
    world.resetRound();
    const resetBrks = world.dynamics.getBreakableSnapshots();
    expect(resetBrks[0].broken).toBe(false);
    expect(resetBrks[0].health).toBe(1);
    expect(resetBrks[1].broken).toBe(false);
    expect(resetBrks[1].health).toBe(2);
  });

  it('extracts func_door, func_breakable, func_model & info_player_intermission cleanly from synthetic IBSP v38 and real mounted BSPs', () => {
    // 1. Standalone deterministic IBSP v38 extraction test
    const entText = [
      `{ "classname" "worldspawn" "message" "Entity Lab" }`,
      `{ "classname" "info_player_team1" "origin" "-200 0 32" }`,
      `{ "classname" "info_player_team2" "origin" "200 0 32" }`,
      `{ "classname" "func_door" "model" "*1" "angle" "-1" "speed" "150" "lip" "8" "wait" "2" }`,
      `{ "classname" "func_breakable" "model" "*2" "texture" "pball/window_glass" }`,
      `{ "classname" "func_model" "origin" "120 40 16" "angles" "0 90 0" "model" "models/objects/barrel/tris.md2" "skin" "rust" "scale" "1.25" }`,
      `{ "classname" "info_player_intermission" "origin" "0 -300 180" "angles" "15 90 0" }`,
    ].join('\n');
    const parsed = parseBsp(
      buildMinimalIbspBuffer(entText, [
        { mins: [-1024, -1024, -64], maxs: [1024, 1024, 512] },
        { mins: [-32, -64, 0], maxs: [32, 64, 96] },
        { mins: [80, -32, 0], maxs: [96, 32, 64] },
      ]),
      'entity_lab',
    );

    expect(parsed.doors?.length).toBe(1);
    expect(parsed.doors![0].moveDir).toEqual([0, 0, 1]);
    expect(parsed.doors![0].travelDist).toBe(88);
    expect(parsed.doors![0].speed).toBe(150);
    expect(parsed.doors![0].waitMs).toBe(2000);

    expect(parsed.breakables?.length).toBe(1);
    expect(parsed.breakables![0].material).toBe('glass');
    expect(parsed.breakables![0].health).toBe(1);

    expect(parsed.funcModels?.length).toBe(1);
    expect(parsed.funcModels![0].model).toBe('models/objects/barrel/tris.md2');
    expect(parsed.funcModels![0].skin).toBe('rust');
    expect(parsed.funcModels![0].scale).toBe(1.25);
    expect(parsed.funcModels![0].angles).toEqual([0, 90, 0]);

    expect(parsed.intermission).toEqual({
      origin: [0, -300, 180],
      angles: [15, 90, 0],
    });

    // 2. Real mounted BSPs (when DP3_PBALL_DIR present)
    const midnight2Path = path.join(LOCAL_PBALL_DIR, 'maps', 'midnight2.bsp');
    if (fs.existsSync(midnight2Path)) {
      const m2 = parseBsp(new Uint8Array(fs.readFileSync(midnight2Path)), 'midnight2');
      expect(m2.funcModels?.length).toBeGreaterThan(0);
      expect(m2.intermission).toBeDefined();
    }
    const castle1Path = path.join(LOCAL_PBALL_DIR, 'maps', 'castle1.bsp');
    if (fs.existsSync(castle1Path)) {
      const c1 = parseBsp(new Uint8Array(fs.readFileSync(castle1Path)), 'castle1');
      expect(c1.doors?.length).toBe(8);
    }
    const italyPath = path.join(LOCAL_PBALL_DIR, 'maps', 'italy.bsp');
    if (fs.existsSync(italyPath)) {
      const itMap = parseBsp(new Uint8Array(fs.readFileSync(italyPath)), 'italy');
      expect(itMap.breakables?.length).toBeGreaterThan(0);
    }
  });
});

describe('Wave 2 #6 — Round-7 Input Latch Fix (throwGrenade & throwSmoke ||=)', () => {
  it('still throws paint grenade and smoke canister when a false packet arrives before the next server tick, without double-throwing', () => {
    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('latch-room', 'LatchRoom', map, 'ctf');
    const p = world.addPlayer('h1', 'TapThrower', false, 1);
    p.pmove.origin = [-400, 260, 24.05];
    p.pmove.velocity = [0, 0, 0];

    expect(p.grenades).toBe(2);
    expect(p.smokeGrenades).toBe(1);

    // 1. Tap throwGrenade: true (cooked 700ms) followed immediately by throwGrenade: false BEFORE world.step()!
    world.applyHumanInput('h1', {
      seq: 1,
      dtMs: 16,
      forward: 0,
      right: 0,
      yaw: 0,
      pitch: 0.15,
      jump: false,
      crouch: false,
      fire: false,
      throwGrenade: true,
      grenadeCookMs: 700,
    });
    world.applyHumanInput('h1', {
      seq: 2,
      dtMs: 16,
      forward: 0,
      right: 0,
      yaw: 0,
      pitch: 0.15,
      jump: false,
      crouch: false,
      fire: false,
      throwGrenade: false,
    });

    world.step();
    expect(p.grenades).toBe(1);
    expect(world.grenades.length).toBe(1);
    expect(world.grenades[0].kind).toBe('grenade');
    // Cook time preserved across the false packet (~800ms remaining fuse)
    expect(world.grenades[0].detonateAtMs - world.serverTimeMs).toBeLessThan(900);

    // Subsequent tick must NOT double-throw!
    world.step();
    expect(p.grenades).toBe(1);
    expect(world.grenades.length).toBe(1);

    // 2. Tap throwSmoke: true followed immediately by throwSmoke: false BEFORE world.step()!
    world.applyHumanInput('h1', {
      seq: 3,
      dtMs: 16,
      forward: 0,
      right: 0,
      yaw: 0,
      pitch: 0.1,
      jump: false,
      crouch: false,
      fire: false,
      throwSmoke: true,
    });
    world.applyHumanInput('h1', {
      seq: 4,
      dtMs: 16,
      forward: 0,
      right: 0,
      yaw: 0,
      pitch: 0.1,
      jump: false,
      crouch: false,
      fire: false,
      throwSmoke: false,
    });

    world.step();
    expect(p.smokeGrenades).toBe(0);
    expect(world.grenades.some((g) => g.kind === 'smoke')).toBe(true);

    // 3. Holding throwGrenade: true across 2 ticks still edge-triggers ONLY 1 throw (no regression!)
    p.nextGrenadeMs = 0;
    p.grenades = 2;
    for (let seq = 5; seq <= 6; seq++) {
      world.applyHumanInput('h1', {
        seq,
        dtMs: 16,
        forward: 0,
        right: 0,
        yaw: 0,
        pitch: 0.1,
        jump: false,
        crouch: false,
        fire: false,
        throwGrenade: true,
      });
      world.step();
    }
    expect(p.grenades).toBe(1);
  });
});

describe('Wave 2 P0 Regression (#159/#160) — Immutable Binary Frames & Atomic Truncation Guard', () => {
  it('allocates distinct unaliased ArrayBuffers across consecutive encodeBinarySnapshot, encodeBinaryInput, and GameRoom.stepRealTime sendBinary ticks', () => {
    // 1. encodeBinaryInput returns distinct immutable 20B buffers
    const in1 = encodeBinaryInput({
      seq: 11,
      dtMs: 16,
      forward: 1,
      right: 0,
      yaw: 0.5,
      pitch: 0.1,
      jump: true,
      crouch: false,
      fire: true,
    });
    const in1Copy = in1.slice();
    const in2 = encodeBinaryInput({
      seq: 99,
      dtMs: 16,
      forward: -1,
      right: 1,
      yaw: -1.2,
      pitch: -0.3,
      jump: false,
      crouch: true,
      fire: false,
    });
    expect(in1.buffer).not.toBe(in2.buffer);
    expect(Array.from(in1)).toEqual(Array.from(in1Copy));
    expect(decodeBinaryInput(in1).seq).toBe(11);
    expect(decodeBinaryInput(in2).seq).toBe(99);

    // 2. Direct encodeBinarySnapshot across consecutive ticks with differing droppedItems counts
    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('p0-direct', 'P0Direct', map, 'ctf');
    const h1 = world.addPlayer('h1', 'DropA', false, 1);
    world.switchMarker(h1, 'automag');
    h1.barrel = 'steel';
    h1.pmove.origin = [-400, 260, 24.05];

    // Tick 1: 1 dropped item (steel barrel)
    expect(world.dropItem('h1', 'barrel')).toBe(true);
    world.step();
    const snap1 = world.buildSnapshot([world.getSummary(8)], []);
    expect(snap1.droppedItems?.length).toBe(1);
    const tick1 = snap1.tick;
    const bin1 = encodeBinarySnapshot(snap1, world.playerIdToSlot);
    const bin1Before = bin1.slice();

    // Tick 2: 2 dropped items (steel barrel + automag marker)
    expect(world.dropItem('h1', 'gun')).toBe(true);
    world.step();
    const snap2 = world.buildSnapshot([world.getSummary(8)], []);
    expect(snap2.droppedItems?.length).toBe(2);
    const tick2 = snap2.tick;
    const bin2 = encodeBinarySnapshot(snap2, world.playerIdToSlot);

    expect(bin1.buffer).not.toBe(bin2.buffer);
    expect(Array.from(bin1)).toEqual(Array.from(bin1Before));

    const ctx = makeDecodeCtx(world);
    const out1 = world.buildSnapshot([], []);
    decodeBinarySnapshot(bin1, ctx, out1);
    expect(out1.tick).toBe(tick1);
    expect(out1.droppedItems?.length).toBe(1);
    expect(out1.droppedItems![0].kind).toBe('barrel');
    expect(out1.droppedItems![0].subtype).toBe('steel');

    const out2 = world.buildSnapshot([], []);
    decodeBinarySnapshot(bin2, ctx, out2);
    expect(out2.tick).toBe(tick2);
    expect(out2.droppedItems?.length).toBe(2);
    expect(out2.droppedItems!.some((it) => it.kind === 'marker' && it.subtype === 'automag')).toBe(true);

    // 3. Live GameRoom.stepRealTime binary broadcast capturing sendBinary frames across consecutive ticks
    const maps = new MapRepository('__standalone__');
    const room = new GameRoom('p0-room', 'P0Room', maps, 'builtin_speedball', 'ctf', 8);
    const capturedFrames: Uint8Array[] = [];
    const capturedCopies: Uint8Array[] = [];
    room.addHuman(
      {
        id: 'h_bin',
        binary: true,
        send() {},
        sendRawJson() {},
        sendBinary(bytes) {
          capturedFrames.push(bytes);
          capturedCopies.push(bytes.slice());
        },
      },
      'BinWatcher',
    );

    const rp = room.world.players.get('h_bin')!;
    room.world.switchMarker(rp, 'automag');
    rp.barrel = 'steel';
    rp.pmove.origin = [-400, 260, 24.05];

    const stepMs = 20; // > 15.625ms (1 tick @ 64Hz)
    const nowBase = Date.now() + 1000;
    // Prime lastTickTimeMs cleanly
    room.stepRealTime(nowBase, [room.getSummary()], 1);
    capturedFrames.length = 0;
    capturedCopies.length = 0;

    // Frame A: 1 dropped item (steel barrel)
    expect(room.dropItem('h_bin', 'barrel')).toBe(true);
    room.stepRealTime(nowBase + stepMs, [room.getSummary()], 1);
    const tickA = room.world.tick;

    // Frame B: 2 dropped items (steel barrel + automag marker)
    expect(room.dropItem('h_bin', 'gun')).toBe(true);
    room.stepRealTime(nowBase + stepMs * 2, [room.getSummary()], 1);
    const tickB = room.world.tick;

    // Frame C: quiet frame (0 dropped items)
    room.world.droppedItems.length = 0;
    room.stepRealTime(nowBase + stepMs * 3, [room.getSummary()], 1);
    const tickC = room.world.tick;

    expect(capturedFrames.length).toBe(3);
    // Distinct immutable ArrayBuffers — subsequent ticks NEVER mutate queued async sendBinary frames!
    expect(capturedFrames[0].buffer).not.toBe(capturedFrames[1].buffer);
    expect(capturedFrames[1].buffer).not.toBe(capturedFrames[2].buffer);
    expect(capturedFrames[0].buffer).not.toBe(capturedFrames[2].buffer);
    expect(Array.from(capturedFrames[0])).toEqual(Array.from(capturedCopies[0]));
    expect(Array.from(capturedFrames[1])).toEqual(Array.from(capturedCopies[1]));
    expect(Array.from(capturedFrames[2])).toEqual(Array.from(capturedCopies[2]));

    // Decode all 3 captured frames AFTER all ticks completed -> each matches its exact tick & droppedItems!
    const roomCtx = makeDecodeCtx(room.world);
    const decFrame = room.world.buildSnapshot([], []);

    decodeBinarySnapshot(capturedFrames[0], roomCtx, decFrame);
    expect(decFrame.tick).toBe(tickA);
    expect(decFrame.droppedItems?.length).toBe(1);
    expect(decFrame.droppedItems![0].kind).toBe('barrel');
    expect(decFrame.droppedItems![0].subtype).toBe('steel');

    decodeBinarySnapshot(capturedFrames[1], roomCtx, decFrame);
    expect(decFrame.tick).toBe(tickB);
    expect(decFrame.droppedItems?.length).toBe(2);
    expect(decFrame.droppedItems!.some((it) => it.kind === 'marker' && it.subtype === 'automag')).toBe(true);

    decodeBinarySnapshot(capturedFrames[2], roomCtx, decFrame);
    expect(decFrame.tick).toBe(tickC);
    expect(decFrame.droppedItems?.length).toBe(0);
  });

  it('guards decodeBinarySnapshot against truncated or corrupted wire frames without throwing RangeError or mutating base', () => {
    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('p0-trunc', 'P0Trunc', map, 'ctf');
    const h1 = world.addPlayer('h1', 'GuardOne', false, 1);
    const h2 = world.addPlayer('h2', 'GuardTwo', false, 2);
    h1.barrel = 'steel';
    h1.pmove.origin = [-400, 260, 24.05];
    h2.pmove.origin = [400, -260, 24.05];
    world.scores[1] = 3;
    world.scores[2] = 1;

    // Seed a known good baseline snapshot with 1 dropped item
    expect(world.dropItem('h1', 'barrel')).toBe(true);
    world.step();
    const validSnap = world.buildSnapshot([world.getSummary(8)], []);
    const validBin = encodeBinarySnapshot(validSnap, world.playerIdToSlot, true);
    const ctx = makeDecodeCtx(world);
    const base = world.buildSnapshot([], []);
    decodeBinarySnapshot(validBin, ctx, base);

    const baselineTick = base.tick;
    const baselinePlayerCount = base.players.length;
    const baselineDropCount = base.droppedItems?.length ?? 0;
    const baselineScores = { ...base.scores };
    expect(baselineDropCount).toBe(1);

    // Build a quiet frame (no tail) and corrupt its roundFlags |= 8 (the exact #159 browser crash vector!)
    world.droppedItems.length = 0;
    world.step();
    const quietSnap = world.buildSnapshot([world.getSummary(8)], []);
    const quietBin = encodeBinarySnapshot(quietSnap, world.playerIdToSlot, true);
    const corruptedFlagBin = quietBin.slice();
    corruptedFlagBin[1] |= 8; // Claims Wave 2 tail exists on a quiet frame with 0 tail bytes!

    // Also forge a truncated tail header (+4 bytes claiming dCount=5 with 0 dropped item bytes)
    const forgedTailHeader = new Uint8Array(quietBin.byteLength + 4);
    forgedTailHeader.set(quietBin, 0);
    forgedTailHeader[1] |= 8;
    forgedTailHeader[quietBin.byteLength] = 5; // dCount = 5 (needs 5 * 29B more!)

    const malformedPayloads: Uint8Array[] = [
      new Uint8Array(0),
      validBin.subarray(0, 12), // truncated header (<40B)
      validBin.subarray(0, 55), // truncated player body (<expectedBaseLen)
      corruptedFlagBin, // roundFlags |= 8 on quiet frame (missing 4B tail header)
      forgedTailHeader, // has 4B tail header claiming dCount=5, missing tail body
      validBin.subarray(0, validBin.byteLength - 5), // truncated valid droppedItems tail
    ];

    for (const payload of malformedPayloads) {
      expect(() => decodeBinarySnapshot(payload, ctx, base)).not.toThrow();
      expect(base.tick).toBe(baselineTick);
      expect(base.players.length).toBe(baselinePlayerCount);
      expect(base.droppedItems?.length).toBe(baselineDropCount);
      expect(base.scores).toEqual(baselineScores);
    }
  });
});
