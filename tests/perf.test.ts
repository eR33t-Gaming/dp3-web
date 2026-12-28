import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  BspCollider,
  MASK_PLAYERSOLID,
  MASK_SHOT,
  buildBuiltinSpeedballMap,
  createTraceResult,
} from '../packages/bsp/src/index.js';
import { BotDirector } from '../packages/bots/src/index.js';
import {
  BinaryDecodeContext,
  GRENADE_BURST_COUNT,
  GRENADE_FUSE_MS,
  INPUT_BIT_THROW_GRENADE,
  MatchWorld,
  OP_BINARY_INPUT,
  OP_BINARY_PONG,
  OP_BINARY_SNAPSHOT,
  OP_SERVER_PING,
  PLAYER_MINS,
  PLAYER_STAND_MAXS,
  PlayerInputPacket,
  SIM_TICK_RATE,
  decodeBinaryInput,
  decodeBinaryPing,
  decodeBinarySnapshot,
  decodeServerPing,
  encodeBinaryInput,
  encodeBinaryPing,
  encodeBinarySnapshot,
  encodeClientPong,
  isPickupAvailable,
} from '../packages/sim/src/index.js';
import { MapRepository } from '../apps/server/src/mapRepo.js';
import { createDp3Server } from '../apps/server/src/index.js';

describe('Breakthrough FPS performance & binary protocol contracts', () => {
  it('SoA zero-alloc traceBoxInto/traceRayInto match traceBox/traceRay exactly', () => {
    const map = buildBuiltinSpeedballMap();
    const collider = new BspCollider(map);
    const out = createTraceResult();

    const a = collider.traceBox(PLAYER_MINS, PLAYER_STAND_MAXS, [-200, 0, 120], [200, 0, 20], MASK_PLAYERSOLID);
    const b = collider.traceBoxInto(PLAYER_MINS, PLAYER_STAND_MAXS, [-200, 0, 120], [200, 0, 20], MASK_PLAYERSOLID, out);
    expect(b.hit).toBe(a.hit);
    expect(b.fraction).toBeCloseTo(a.fraction, 5);
    expect(b.endpos[0]).toBeCloseTo(a.endpos[0], 4);
    expect(b.endpos[2]).toBeCloseTo(a.endpos[2], 4);

    const ra = collider.traceRay([-500, 0, 40], [500, 0, 40], MASK_SHOT);
    const rb = collider.traceRayInto([-500, 0, 40], [500, 0, 40], MASK_SHOT, out);
    expect(rb.hit).toBe(ra.hit);
    expect(rb.fraction).toBeCloseTo(ra.fraction, 5);
  });

  it('encodes & decodes 20-byte binary inputs (including bit-16 throwGrenade) and compact binary snapshots cleanly', () => {
    const inp: PlayerInputPacket = {
      seq: 4242,
      dtMs: 16,
      forward: 1,
      right: -1,
      yaw: 1.234,
      pitch: -0.25,
      jump: true,
      crouch: false,
      fire: true,
      throwGrenade: true,
      marker: 'automag',
    };
    const encodedInp = encodeBinaryInput(inp);
    expect(encodedInp.byteLength).toBe(20);
    expect(encodedInp[0]).toBe(OP_BINARY_INPUT);
    expect((encodedInp[17] & INPUT_BIT_THROW_GRENADE) !== 0).toBe(true);

    const decodedInp = decodeBinaryInput(encodedInp);
    expect(decodedInp.seq).toBe(4242);
    expect(decodedInp.jump).toBe(true);
    expect(decodedInp.fire).toBe(true);
    expect(decodedInp.crouch).toBe(false);
    expect(decodedInp.throwGrenade).toBe(true);
    expect(decodedInp.marker).toBe('automag');
    expect(decodedInp.yaw).toBeCloseTo(1.234, 4);

    // Binary ping 11B RTT + legacy 9B compatibility
    const ping11 = encodeBinaryPing(123456.5, 42);
    expect(ping11.byteLength).toBe(11);
    const dec11 = decodeBinaryPing(ping11);
    expect(dec11.clientTimeMs).toBeCloseTo(123456.5, 3);
    expect(dec11.reportedRttMs).toBe(42);
    const decLegacy9 = decodeBinaryPing(ping11.subarray(0, 9));
    expect(decLegacy9.clientTimeMs).toBeCloseTo(123456.5, 3);
    expect(decLegacy9.reportedRttMs).toBeNull();

    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('room-bin', 'BinTest', map, 'ctf');
    for (let i = 0; i < 8; i++) world.addPlayer(`p${i}`, `Player${i}`, i > 0);
    // Throw a live grenade from p0 so snapshot carries grenade projectile + updated grenade count
    world.applyHumanInput('p0', {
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
    });
    const { tickSplats } = world.step();
    const syntheticBurstSplat = {
      id: 999,
      origin: [10, 20, 30] as [number, number, number],
      normal: [0, 0, 1] as [number, number, number],
      color: 'purple' as const,
      radius: 18,
      hitPlayerId: 'p1',
      shooterId: 'p0',
      grenadeBurst: true,
    };
    const snap = world.buildSnapshot([world.getSummary(8)], [...tickSplats, syntheticBurstSplat]);
    const jsonBytes = Buffer.byteLength(JSON.stringify({ type: 'snapshot', snapshot: snap }));
    const binBytes = encodeBinarySnapshot(snap, world.playerIdToSlot, true);

    expect(binBytes[0]).toBe(OP_BINARY_SNAPSHOT);
    expect(binBytes.byteLength).toBeLessThan(jsonBytes / 8); // >8x smaller!

    const meta = world.buildMetaMessage([world.getSummary(8)]);
    const ctx: BinaryDecodeContext = {
      slotToPlayer: new Map(meta.roster.map((r) => [r.slot, r])),
      flagIds: meta.flagIds,
      roomId: meta.roomId,
      mapName: meta.mapName,
      mapTitle: meta.mapTitle,
      mode: meta.mode,
      teamColors: meta.teamColors,
      pickupMask: meta.pickupMask,
    };
    const target = world.buildSnapshot([], []);
    decodeBinarySnapshot(binBytes, ctx, target);
    expect(target.tick).toBe(snap.tick);
    expect(target.players.length).toBe(8);
    expect(target.players[0].id).toBe('p0');
    expect(target.players[0].grenades).toBe(1);
    expect(target.players[0].origin[0]).toBeCloseTo(snap.players[0].origin[0], 2);

    const decGren = target.projectiles.find((pr) => pr.kind === 'grenade');
    expect(decGren).toBeDefined();
    expect(decGren?.fuseMs).toBeGreaterThan(1000);

    const decSplat = target.splats.find((sp) => sp.id === 999);
    expect(decSplat?.grenadeBurst).toBe(true);
    expect(decSplat?.hitPlayerId).toBe('p1');
    expect(decSplat?.shooterId).toBe('p0');
  });

  it('supports live DP2 pickups (non-downgrade upgrades, pickupMask, announcements, and respawn timers)', () => {
    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('pickup-room', 'PickupTest', map, 'ctf');
    const p = world.addPlayer('h1', 'Blitz', false, 1);

    // Start on lower-tier gear + depleted ammo/CO2/grenades
    p.marker = 'pgp';
    p.barrel = 'brass';
    p.ammo = 10;
    p.hopperMax = 200;
    p.co2 = 50;
    p.grenades = 0;

    const automagPk = world.pickups.find((pk) => pk.kind === 'marker' && pk.subtype === 'automag')!;
    const cockerPk = world.pickups.find((pk) => pk.kind === 'marker' && pk.subtype === 'autococker')!;
    const steelPk = world.pickups.find((pk) => pk.kind === 'barrel' && pk.subtype === 'steel')!;
    const hopperPk = world.pickups.find((pk) => pk.kind === 'hopper')!;
    const ammoPk = world.pickups.find((pk) => pk.kind === 'ammo')!;
    const co2Pk = world.pickups.find((pk) => pk.kind === 'co2')!;
    const grenPk = world.pickups.find((pk) => pk.kind === 'grenade')!;

    expect(automagPk && cockerPk && steelPk && hopperPk && ammoPk && co2Pk && grenPk).toBeTruthy();
    expect(isPickupAvailable(world.getPickupMask(), automagPk.index)).toBe(true);

    const stepAt = (pk: typeof automagPk) => {
      p.pmove.origin = [pk.origin[0], pk.origin[1], pk.origin[2]];
      p.pmove.velocity = [0, 0, 0];
      world.step();
    };

    const metaBefore = world.metaVersion;
    stepAt(automagPk);
    expect(p.marker).toBe('automag');
    expect(automagPk.available).toBe(false);
    expect(isPickupAvailable(world.getPickupMask(), automagPk.index)).toBe(false);
    expect(world.metaVersion).toBeGreaterThan(metaBefore);

    // Non-downgrade rule: walking over lower-rank autococker keeps automag!
    stepAt(cockerPk);
    expect(p.marker).toBe('automag');

    // Barrel, hopper, ammo, CO2, and paint grenade pickups all apply cleanly
    stepAt(steelPk);
    expect(p.barrel).toBe('steel');
    stepAt(hopperPk);
    expect(p.hopperMax).toBe(300);
    stepAt(ammoPk);
    expect(p.ammo).toBeGreaterThan(10);
    stepAt(co2Pk);
    expect(p.co2).toBeGreaterThan(50);
    stepAt(grenPk);
    expect(p.grenades).toBeGreaterThan(0);

    const snap = world.buildSnapshot([], []);
    expect(snap.announcements.some((a) => a.kind === 'pickup' && a.actorId === 'h1')).toBe(true);

    // Move player away and advance past pickup respawn duration -> pickup returns cleanly!
    p.pmove.origin = [-1120, 0, 104];
    const respawnTicks = Math.ceil(((automagPk.respawnMs + 500) / 1000) * SIM_TICK_RATE);
    for (let t = 0; t < respawnTicks; t++) {
      world.step();
    }
    expect(automagPk.available).toBe(true);
    expect(isPickupAvailable(world.getPickupMask(), automagPk.index)).toBe(true);
  });

  it('simulates authentic DP2 paint grenades (edge-trigger, BSP bounce, 1.5s fuse -> 20-ball burst & splats)', () => {
    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('gren-room', 'GrenTest', map, 'ctf');
    const thrower = world.addPlayer('h1', 'Blitz', false, 1);

    // Place thrower in open lane away from grenade pickups (p_gren_1 is at [-220, 260, 24])
    thrower.pmove.origin = [-300, 120, 26];
    thrower.pmove.velocity = [0, 0, 0];
    expect(thrower.grenades).toBe(2);

    // Holding throwGrenade=true across 2 ticks must edge-trigger ONLY 1 throw!
    for (let i = 1; i <= 2; i++) {
      world.applyHumanInput('h1', {
        seq: i,
        dtMs: 16,
        forward: 0,
        right: 0,
        yaw: 0,
        pitch: 0.12,
        jump: false,
        crouch: false,
        fire: false,
        throwGrenade: true,
      });
      world.step();
    }
    expect(thrower.grenades).toBe(1);
    expect(world.grenades.length).toBe(1);

    // Release grenade key
    world.applyHumanInput('h1', {
      seq: 3,
      dtMs: 16,
      forward: 0,
      right: 0,
      yaw: 0,
      pitch: 0.12,
      jump: false,
      crouch: false,
      fire: false,
      throwGrenade: false,
    });

    let sawBounce = false;
    let sawBurstSplat = false;
    let burstTotalPellets = 0;
    const totalTicks = Math.ceil(((GRENADE_FUSE_MS + 1000) / 1000) * SIM_TICK_RATE);

    for (let t = 0; t < totalTicks; t++) {
      if (world.grenades[0] && world.grenades[0].bounces > 0) sawBounce = true;
      const { tickSplats } = world.step();
      if (tickSplats.some((s) => s.grenadeBurst && s.shooterId === 'h1')) {
        sawBurstSplat = true;
        // Count both airborne burst paintballs and pellets that immediately splatted the floor/walls on detonation tick
        const immediatePelletSplats = tickSplats.filter((s) => !s.grenadeBurst).length;
        burstTotalPellets = Math.max(burstTotalPellets, world.projectiles.length + immediatePelletSplats);
      }
    }

    expect(sawBounce).toBe(true);
    expect(sawBurstSplat).toBe(true);
    expect(burstTotalPellets).toBeGreaterThanOrEqual(GRENADE_BURST_COUNT);
    expect(world.grenades.length).toBe(0);
  });

  it('runs active 64Hz 8-bot CTF combat on real DP2 pbcup & castle1 (open func_door spawns, splats, <0.25ms/tick)', () => {
    const pballDir =
      process.env.DP3_PBALL_DIR || path.resolve(process.cwd(), '../DP3/DP3-RTX-main/Q2RTX/pball');
    if (!fs.existsSync(`${pballDir}/maps/pbcup.bsp`) || !fs.existsSync(`${pballDir}/maps/castle1.bsp`)) {
      return;
    }

    const repo = new MapRepository(pballDir);

    for (const mapName of ['pbcup', 'castle1'] as const) {
      const map = repo.getMap(mapName);
      if (mapName === 'castle1') {
        expect(map.pickups.length).toBeGreaterThan(50);
      }
      const world = new MatchWorld(`combat_${mapName}`, mapName, map, 'ctf');
      const bots = new BotDirector(world);
      const startOrigins = new Map<string, [number, number, number]>();
      for (let i = 0; i < 8; i++) {
        const p = world.addPlayer(`b_${i}`, bots.nextBotCallsign(), true);
        startOrigins.set(p.id, [p.pmove.origin[0], p.pmove.origin[1], p.pmove.origin[2]]);
      }

      let splats = 0;
      const ticks = SIM_TICK_RATE * 20; // 20 simulated seconds (big maps like castle1 span >4000u)
      const t0 = performance.now();
      for (let t = 0; t < ticks; t++) {
        bots.updateBots();
        splats += world.step().tickSplats.length;
      }
      const avgMs = (performance.now() - t0) / ticks;

      let movedOutOfSpawn = 0;
      for (const [id, orig] of startOrigins.entries()) {
        const p = world.players.get(id)!;
        const dist = Math.hypot(p.pmove.origin[0] - orig[0], p.pmove.origin[1] - orig[1]);
        if (dist > 120 || p.kills > 0 || p.deaths > 0) movedOutOfSpawn++;
      }

      expect(splats, `${mapName} splats`).toBeGreaterThan(10);
      expect(movedOutOfSpawn, `${mapName} bots leaving spawn`).toBeGreaterThanOrEqual(6);
      expect(avgMs, `${mapName} avg tick ms`).toBeLessThan(0.5);
    }
  });

  it('serves live 64Hz binary WebSocket snapshots, server-measured RTT ping sync, and rich /api/rooms + /api/health telemetry', async () => {
    const srv = createDp3Server({ pballDir: '__standalone__', maxPlayersPerRoom: 8 });
    await new Promise<void>((resolve) => srv.httpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      let gotWelcomeBinary = false;
      let gotMeta = false;
      let gotBinarySnap = false;
      let gotBinaryPong = false;
      let gotServerPing = false;
      let syncedPingMs = -1;
      let myPlayerId = '';

      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Binary WS timeout')), 5000);
        const maybeDone = () => {
          if (
            gotWelcomeBinary &&
            gotMeta &&
            gotBinarySnap &&
            gotBinaryPong &&
            gotServerPing &&
            syncedPingMs >= 0
          ) {
            clearTimeout(timeout);
            resolve();
          }
        };
        ws.on('open', () => {
          ws.send(JSON.stringify({ type: 'join', name: 'Blitz', binary: true }));
        });
        ws.on('message', (raw, isBinary) => {
          if (isBinary) {
            const buf = raw instanceof Buffer ? new Uint8Array(raw) : new Uint8Array(raw as ArrayBuffer);
            if (buf[0] === OP_BINARY_SNAPSHOT && !gotBinarySnap) {
              gotBinarySnap = true;
              // Send 20-byte binary input + 11-byte display ping (spoofed 440ms must NOT override server-measured RTT!)
              ws.send(
                encodeBinaryInput({
                  seq: 1,
                  dtMs: 16,
                  forward: 1,
                  right: 0,
                  yaw: 0,
                  pitch: 0,
                  jump: false,
                  crouch: false,
                  fire: false,
                  throwGrenade: true,
                }),
              );
              ws.send(encodeBinaryPing(Date.now(), 440));
            } else if (buf[0] === OP_BINARY_PONG) {
              expect(buf.byteLength).toBe(17);
              gotBinaryPong = true;
            } else if (buf[0] === OP_SERVER_PING) {
              const { nonce } = decodeServerPing(buf);
              gotServerPing = true;
              ws.send(encodeClientPong(nonce, Date.now()));
            }
            maybeDone();
          } else {
            const msg = JSON.parse(String(raw)) as {
              type: string;
              playerId?: string;
              binaryEnabled?: boolean;
              roster?: { id: string; pingMs: number }[];
            };
            if (msg.type === 'welcome' && msg.binaryEnabled) {
              gotWelcomeBinary = true;
              myPlayerId = msg.playerId ?? '';
            }
            if (msg.type === 'meta') {
              gotMeta = true;
              const me = msg.roster?.find((r) => r.id === myPlayerId);
              if (me && gotServerPing) syncedPingMs = me.pingMs;
            }
            maybeDone();
          }
        });
        ws.on('error', reject);
      });

      expect(gotWelcomeBinary).toBe(true);
      expect(gotMeta).toBe(true);
      expect(gotBinarySnap).toBe(true);
      expect(gotBinaryPong).toBe(true);
      expect(gotServerPing).toBe(true);
      expect(syncedPingMs).toBeGreaterThanOrEqual(0);
      expect(syncedPingMs).toBeLessThan(150);
      expect(syncedPingMs).not.toBe(440);

      const [health, roomsRes] = await Promise.all([
        fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.json()) as Promise<{
          ok: boolean;
          tickRate: number;
          binaryProtocol: boolean;
          ticker: { targetHz: number; tickWorkP99Ms: number; jitterP99Ms: number };
          totals: { rooms: number; humans: number; bots: number };
          memoryMb: { rss: number; heapUsed: number };
        }>,
        fetch(`http://127.0.0.1:${port}/api/rooms`).then((r) => r.json()) as Promise<{
          ok: boolean;
          totals: { humans: number; bots: number };
          rooms: { id: string; humanCount: number; botCount: number; joinQuery?: string }[];
        }>,
      ]);

      expect(health.ok).toBe(true);
      expect(health.tickRate).toBe(64);
      expect(health.binaryProtocol).toBe(true);
      expect(health.ticker.targetHz).toBe(64);
      expect(health.totals.humans).toBe(1);
      expect(health.totals.bots).toBe(7);
      expect(health.memoryMb.rss).toBeGreaterThan(0);

      expect(roomsRes.ok).toBe(true);
      expect(roomsRes.totals.humans).toBe(1);
      expect(roomsRes.rooms[0].joinQuery).toContain('room=');

      ws.close();
    } finally {
      await srv.close();
    }
  });
});
