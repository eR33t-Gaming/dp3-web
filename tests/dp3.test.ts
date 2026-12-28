import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import { describe, expect, it } from 'vitest';
import {
  BspCollider,
  buildBuiltinSpeedballMap,
  parseBsp,
  parseMatFile,
} from '../packages/bsp/src/index.js';
import {
  MatchWorld,
  PLAYER_MINS,
  PLAYER_STAND_MAXS,
  PmoveState,
  SIM_DT,
  STAND_EYE_Z,
  ServerMessage,
  decodeBinaryInput,
  encodeBinaryInput,
  encodeBinarySnapshot,
  stepPmove,
} from '../packages/sim/src/index.js';
import { BotDirector } from '../packages/bots/src/index.js';
import { MapRepository } from '../apps/server/src/mapRepo.js';
import { RoomManager } from '../apps/server/src/roomManager.js';
import { createDp3Server } from '../apps/server/src/index.js';

describe('@dp3/bsp parser & collision', () => {
  it('builds builtin_speedball cleanly with solid floor, ramps, flags, and bases', () => {
    const map = buildBuiltinSpeedballMap();
    const collider = new BspCollider(map);

    expect(map.brushes.length).toBeGreaterThan(20);
    expect(map.faces.length).toBeGreaterThan(100);
    expect(map.flags.length).toBe(2);
    expect(map.bases.length).toBe(2);

    // Standing box drop hits floor at z = 24 (floor top is 0, player mins.z is -24)
    const tr = collider.traceBox(PLAYER_MINS, PLAYER_STAND_MAXS, [0, 200, 100], [0, 200, -50]);
    expect(tr.hit).toBe(true);
    expect(tr.planeNormal[2]).toBeGreaterThan(0.99);
    expect(tr.endpos[2]).toBeCloseTo(24, 0);
  });

  it('parses real DP2 pbcup.bsp & blitz.bsp with remastered pbcup.mat if present locally', () => {
    const pball =
      process.env.DP3_PBALL_DIR || path.resolve(process.cwd(), '../DP3/DP3-RTX-main/Q2RTX/pball');
    if (!fs.existsSync(`${pball}/maps/pbcup.bsp`)) return;

    const pbcup = parseBsp(new Uint8Array(fs.readFileSync(`${pball}/maps/pbcup.bsp`)), 'pbcup');
    expect(pbcup.source).toBe('bsp');
    expect(pbcup.teamColors).toEqual({ 1: 'purple', 2: 'blue' });
    expect(pbcup.flags.length).toBe(2);
    expect(pbcup.bases.length).toBe(2);
    expect(pbcup.spawns.length).toBeGreaterThanOrEqual(10);
    expect(pbcup.brushes.length).toBeGreaterThan(50);

    const blitz = parseBsp(new Uint8Array(fs.readFileSync(`${pball}/maps/blitz.bsp`)), 'blitz');
    expect(blitz.gamemodeHint).toBe('center_ctf');
    expect(blitz.spawns.some((s) => s.loadout?.marker === 'autococker')).toBe(true);

    const mat = parseMatFile(fs.readFileSync(`${pball}/maps/pbcup.mat`, 'utf8'));
    expect(mat['pball/b_brl1']?.textureBase).toBe('textures/dp3rm/b_brl1.tga');
    expect(mat['pball/b_brl1']?.textureNormals).toBe('textures/dp3rm/b_brl1_n.tga');
  });
});

describe('@dp3/sim jitmove physics & DP2 ballistics', () => {
  it('supports authentic DP2 strafe-jump air acceleration above 300 u/s and crouch-sliding', () => {
    const map = buildBuiltinSpeedballMap();
    const collider = new BspCollider(map);

    const state: PmoveState = {
      origin: [-700, 160, 25],
      velocity: [0, 0, 0],
      onGround: true,
      jumpHeld: false,
      ducked: false,
      rampSliding: false,
      crouchSliding: false,
      eyeHeight: STAND_EYE_Z,
    };

    // Sprint forward to max ground speed (300 u/s)
    for (let i = 0; i < 40; i++) {
      stepPmove(collider, state, { forward: 1, right: 0, yaw: 0, pitch: 0, jump: false, crouch: false }, SIM_DT);
    }
    const groundSpeed = Math.hypot(state.velocity[0], state.velocity[1]);
    expect(groundSpeed).toBeGreaterThan(285);

    // Jump + classic Q2 45° W+A diagonal air-strafe -> true Q2 PM_Accelerate(1.0) builds speed past 310 u/s!
    let yaw = 0;
    for (let i = 0; i < 38; i++) {
      const spd = Math.hypot(state.velocity[0], state.velocity[1]);
      const velAngle = spd > 1 ? Math.atan2(state.velocity[1], state.velocity[0]) : 0;
      const optAngle = Math.acos(Math.min(0.999, (300 - 300 * SIM_DT) / Math.max(300, spd)));
      yaw = velAngle + optAngle - Math.PI / 4;
      stepPmove(
        collider,
        state,
        { forward: 1, right: -1, yaw, pitch: 0, jump: i === 0, crouch: false },
        SIM_DT,
      );
    }
    const strafeSpeed = Math.hypot(state.velocity[0], state.velocity[1]);
    expect(strafeSpeed).toBeGreaterThan(310);

    // Land & hold crouch while moving forward -> triggers jitmove crouchslide!
    const slideState: PmoveState = {
      origin: [-600, 160, 24.05],
      velocity: [290, 0, 0],
      onGround: true,
      jumpHeld: false,
      ducked: false,
      rampSliding: false,
      crouchSliding: false,
      eyeHeight: STAND_EYE_Z,
    };
    stepPmove(collider, slideState, { forward: 1, right: 0, yaw: 0, pitch: 0, jump: false, crouch: true }, SIM_DT);
    expect(slideState.crouchSliding).toBe(true);
    expect(slideState.ducked).toBe(true);
  });

  it('registers 1-hit arcing paintball eliminations and produces persistent splats', () => {
    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('test-room', 'Test', map, 'ctf');
    const shooter = world.addPlayer('h1', 'Blitz', false, 1);
    const target = world.addPlayer('h2', 'Target', false, 2);

    // Place clear lane facing each other on open turf
    shooter.pmove.origin = [-300, 240, 26];
    shooter.pmove.velocity = [0, 0, 0];
    target.pmove.origin = [-60, 240, 26];
    target.pmove.velocity = [0, 0, 0];

    world.applyHumanInput('h1', {
      seq: 1,
      dtMs: 16,
      forward: 0,
      right: 0,
      yaw: 0,
      pitch: 0.02,
      jump: false,
      crouch: false,
      fire: true,
    });

    let hitSplatSeen = false;
    for (let t = 0; t < 40; t++) {
      const { tickSplats } = world.step();
      if (tickSplats.some((s) => s.hitPlayerId === 'h2')) hitSplatSeen = true;
    }

    expect(hitSplatSeen).toBe(true);
    expect(target.alive).toBe(false);
    expect(shooter.kills).toBe(1);
  });

  it('encodes and decodes zero-GC binary inputs and compact snapshots cleanly', () => {
    const encodedIn = encodeBinaryInput({
      seq: 42,
      dtMs: 16,
      forward: 1,
      right: -1,
      yaw: 1.25,
      pitch: -0.35,
      jump: true,
      crouch: false,
      fire: true,
      marker: 'automag',
    });
    expect(encodedIn.byteLength).toBe(20);
    const decodedIn = decodeBinaryInput(encodedIn);
    expect(decodedIn.seq).toBe(42);
    expect(decodedIn.jump).toBe(true);
    expect(decodedIn.fire).toBe(true);
    expect(decodedIn.crouch).toBe(false);
    expect(decodedIn.marker).toBe('automag');
    expect(decodedIn.yaw).toBeCloseTo(1.25, 4);

    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('bin-room', 'BinRoom', map, 'ctf');
    for (let i = 0; i < 8; i++) world.addPlayer(`p${i}`, `P${i}`, true);
    const snap = world.buildSnapshot([], []);
    const slotMap = new Map<string, number>();
    snap.players.forEach((p, idx) => slotMap.set(p.id, idx + 1));
    const binSnap = encodeBinarySnapshot(snap, slotMap);
    const jsonBytes = Buffer.byteLength(JSON.stringify(snap), 'utf8');
    expect(binSnap.byteLength).toBeLessThan(jsonBytes / 8);
  });
});

describe('@dp3/server live bot backfill & auto-scaling rooms', () => {
  it('starts warm with 8 bots, replaces bots 1-for-1 as humans join, and spawns Room #2 at capacity', () => {
    const maps = new MapRepository('__nonexistent_standalone__');
    const manager = new RoomManager(maps, 8);

    expect(manager.rooms.size).toBe(1);
    const r1 = manager.assignRoomForJoin();
    expect(r1.getSummary().botCount).toBe(8);
    expect(r1.getSummary().humanCount).toBe(0);

    const noopSend = () => {};
    // Join 7 humans into Room #1 -> bots drop from 8 -> 1, AND Room #2 auto-spawns warm!
    for (let i = 1; i <= 7; i++) {
      const room = manager.assignRoomForJoin();
      room.addHuman({ id: `u${i}`, send: noopSend }, `Player${i}`);
      manager.ensureWarmOverflowRoom();
    }

    expect(r1.getSummary().humanCount).toBe(7);
    expect(r1.getSummary().botCount).toBe(1);
    expect(manager.rooms.size).toBe(2);

    // 8th human fills Room #1 to 8/8 pure humans (0 bots!)
    const rFor8 = manager.assignRoomForJoin(r1.id);
    rFor8.addHuman({ id: 'u8', send: noopSend }, 'Player8');
    expect(r1.getSummary().humanCount).toBe(8);
    expect(r1.getSummary().botCount).toBe(0);

    // 9th human automatically lands in Room #2 (alive with 7 bots!)
    const rFor9 = manager.assignRoomForJoin();
    expect(rFor9.id).not.toBe(r1.id);
    rFor9.addHuman({ id: 'u9', send: noopSend }, 'Player9');
    expect(rFor9.getSummary().humanCount).toBe(1);
    expect(rFor9.getSummary().botCount).toBe(7);

    // When humans leave Room #1, bots smoothly backfill back to 8!
    r1.removeHuman('u8');
    expect(r1.getSummary().humanCount).toBe(7);
    expect(r1.getSummary().botCount).toBe(1);
  });

  it('runs a multi-second 64Hz 8-bot CTF match cleanly with zero crashes', () => {
    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('bot-test', 'BotTest', map, 'ctf');
    const bots = new BotDirector(world);
    for (let i = 0; i < 8; i++) world.addPlayer(`b${i}`, bots.nextBotCallsign(), true);

    let splats = 0;
    for (let t = 0; t < 240; t++) {
      bots.updateBots();
      splats += world.step().tickSplats.length;
    }
    expect(world.players.size).toBe(8);
    expect(splats).toBeGreaterThan(0);
  });

  it('serves live HTTP API and swaps bots cleanly across real WebSocket joins/disconnects', async () => {
    const srv = createDp3Server({ pballDir: '__nonexistent_standalone__', maxPlayersPerRoom: 8 });
    await new Promise<void>((resolve) => srv.httpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const health = (await (await fetch(`http://127.0.0.1:${port}/api/health`)).json()) as {
        ok: boolean;
        rooms: { humanCount: number; botCount: number }[];
      };
      expect(health.ok).toBe(true);
      expect(health.rooms[0].humanCount).toBe(0);
      expect(health.rooms[0].botCount).toBe(8);

      const joinWs = (name: string): Promise<{ ws: WebSocket; welcome: ServerMessage }> =>
        new Promise((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
          ws.once('error', reject);
          ws.once('open', () => ws.send(JSON.stringify({ type: 'join', name })));
          ws.on('message', (data, isBinary) => {
            if (isBinary) return;
            const msg = JSON.parse(String(data)) as ServerMessage;
            if (msg.type === 'welcome') resolve({ ws, welcome: msg });
          });
        });

      const c1 = await joinWs('Blitz');
      expect(c1.welcome.type).toBe('welcome');
      let rooms = (await (await fetch(`http://127.0.0.1:${port}/api/rooms`)).json()) as {
        rooms: { humanCount: number; botCount: number }[];
      };
      expect(rooms.rooms[0].humanCount).toBe(1);
      expect(rooms.rooms[0].botCount).toBe(7);

      const c2 = await joinWs('Crewmate');
      rooms = (await (await fetch(`http://127.0.0.1:${port}/api/rooms`)).json()) as {
        rooms: { humanCount: number; botCount: number }[];
      };
      expect(rooms.rooms[0].humanCount).toBe(2);
      expect(rooms.rooms[0].botCount).toBe(6);

      c1.ws.close();
      c2.ws.close();
      await new Promise((r) => setTimeout(r, 80));

      rooms = (await (await fetch(`http://127.0.0.1:${port}/api/rooms`)).json()) as {
        rooms: { humanCount: number; botCount: number }[];
      };
      expect(rooms.rooms[0].humanCount).toBe(0);
      expect(rooms.rooms[0].botCount).toBe(8);
    } finally {
      await srv.close();
    }
  });
});
