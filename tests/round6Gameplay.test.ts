import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three/webgpu';
import { describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import {
  BspBrush,
  BspEntity,
  BspFace,
  BspMapData,
  BspSubModel,
  CONTENTS_SOLID,
  Vec3,
  buildBuiltinSpeedballMap,
  parseBsp,
} from '../packages/bsp/src/index.js';
import { BotDirector } from '../packages/bots/src/index.js';
import {
  BinaryDecodeContext,
  DUEL_INTERMISSION_MS,
  GRENADE_BANK_TOTAL_BALLS,
  GRENADE_FUSE_MS,
  INPUT_BIT_THROW_SMOKE,
  INSTAGIB_AMMO,
  INSTAGIB_GRAVITY,
  INSTAGIB_RESPAWN_MS,
  INSTAGIB_SPEED,
  MatchWorld,
  OP_BINARY_SNAPSHOT,
  PLAYER_MINS,
  SPLAT_SURFACE_LIST,
  SIM_TICK_RATE,
  SMOKE_CLOUD_DURATION_MS,
  SMOKE_CLOUD_EXPAND_MS,
  SMOKE_CLOUD_MAX_RADIUS,
  SMOKE_CLOUD_START_RADIUS,
  SMOKE_FUSE_MS,
  ServerMessage,
  SplatEvent,
  SplatSurface,
  decodeBinaryInput,
  decodeBinarySnapshot,
  encodeBinaryInput,
  encodeBinarySnapshot,
  isSegmentBlockedBySmoke,
} from '../packages/sim/src/index.js';
import { MapRepository } from '../apps/server/src/mapRepo.js';
import { GameRoom } from '../apps/server/src/roomManager.js';
import { createDp3Server } from '../apps/server/src/index.js';
import {
  Q2_TO_M,
  buildBspSceneInstant,
  extractFuncPlatModelIndices,
} from '../apps/client/src/render/bspMesh.js';
import type { PballAssetLoader } from '../apps/client/src/render/textures.js';
import { computeSmokeCloudAlpha } from '../apps/client/src/render/paintVfx.js';
import { Dp3NetClient } from '../apps/client/src/net/clientNet.js';

const LOCAL_PBALL_DIR =
  process.env.DP3_PBALL_DIR || path.resolve(process.cwd(), '../DP3/DP3-RTX-main/Q2RTX/pball');

function makeSolidBox(index: number, mins: Vec3, maxs: Vec3, texture: string): { brush: BspBrush; faces: BspFace[] } {
  const [x0, y0, z0] = mins;
  const [x1, y1, z1] = maxs;
  const brush: BspBrush = {
    index,
    contents: CONTENTS_SOLID,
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

  const makeFace = (vertices: Vec3[], normal: Vec3): BspFace => ({
    planeNum: 0,
    side: 0,
    texInfo: 0,
    vertices,
    uvs: vertices.map((v) => [v[0] + v[1], v[2]]),
    normal,
    surfaceFlags: 0,
    texture,
  });

  const faces: BspFace[] = [
    makeFace([[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]], [0, 0, 1]),
    makeFace([[x0, y1, z0], [x1, y1, z0], [x1, y0, z0], [x0, y0, z0]], [0, 0, -1]),
    makeFace([[x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]], [1, 0, 0]),
    makeFace([[x0, y1, z0], [x0, y0, z0], [x0, y0, z1], [x0, y1, z1]], [-1, 0, 0]),
    makeFace([[x1, y1, z0], [x0, y1, z0], [x0, y1, z1], [x1, y1, z1]], [0, 1, 0]),
    makeFace([[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]], [0, -1, 0]),
  ];

  return { brush, faces };
}

function buildDynamicFixtureMap(
  extraSubmodels: BspSubModel[],
  extraEntities: BspEntity[],
  extraBoxes: { mins: Vec3; maxs: Vec3; texture: string }[] = [],
): BspMapData {
  const base = buildBuiltinSpeedballMap();
  const brushes = [...base.brushes];
  const faces = [...base.faces];
  let nextBrushIdx = brushes.length;
  for (const box of extraBoxes) {
    const built = makeSolidBox(nextBrushIdx++, box.mins, box.maxs, box.texture);
    brushes.push(built.brush);
    faces.push(...built.faces);
  }

  // Submodel index 0 is worldspawn; dynamic submodels start at index 1
  const worldSub: BspSubModel = {
    index: 0,
    mins: base.bounds.mins,
    maxs: base.bounds.maxs,
    origin: [0, 0, 0],
    headNode: 0,
    firstFace: 0,
    numFaces: faces.length,
  };

  return {
    ...base,
    name: 'synthetic_dynamics',
    title: 'Synthetic Dynamics Arena',
    brushes,
    faces,
    submodels: [worldSub, ...extraSubmodels],
    entities: [...base.entities, ...extraEntities],
  };
}

function makeDecodeCtx(world: MatchWorld): BinaryDecodeContext {
  const meta = world.buildMetaMessage([world.getSummary(8)]);
  return {
    slotToPlayer: new Map(meta.roster.map((r) => [r.slot, r])),
    flagIds: meta.flagIds,
    platIds: meta.platIds,
    roomId: meta.roomId,
    mapName: meta.mapName,
    mapTitle: meta.mapTitle,
    mode: meta.mode,
    teamColors: meta.teamColors,
    pickupMask: meta.pickupMask,
    settings: meta.settings,
    matchOver: meta.matchOver,
    voteState: meta.voteState,
  };
}

describe('Round 6 #1 — trigger_push Jump Pads & trigger_hurt', () => {
  it('launches a player with authentic Q2/DP2 velocity, clears onGround, climbs cleanly, and enforces PUSH_ONCE + trigger_hurt', () => {
    const map = buildDynamicFixtureMap(
      [
        // *1: vertical jump pad (speed=75 => 750 u/s straight up)
        { index: 1, mins: [-640, 220, 0], maxs: [-560, 300, 32], origin: [0, 0, 0], headNode: 0, firstFace: 0, numFaces: 0 },
        // *2: directional angled jump pad (pitch=-45, yaw=0, speed=80 => forward+up 800 u/s)
        { index: 2, mins: [-340, 220, 0], maxs: [-260, 300, 32], origin: [0, 0, 0], headNode: 0, firstFace: 0, numFaces: 0 },
        // *3: PUSH_ONCE jump pad (spawnflags=1)
        { index: 3, mins: [-140, 220, 0], maxs: [-60, 300, 32], origin: [0, 0, 0], headNode: 0, firstFace: 0, numFaces: 0 },
        // *4: trigger_hurt volume
        { index: 4, mins: [220, 220, 0], maxs: [300, 300, 48], origin: [0, 0, 0], headNode: 0, firstFace: 0, numFaces: 0 },
      ],
      [
        { classname: 'trigger_push', modelIndex: 1, angle: -1, properties: { model: '*1', angle: '-1', speed: '75' } },
        { classname: 'trigger_push', modelIndex: 2, properties: { model: '*2', angles: '-45 0 0', speed: '80' } },
        { classname: 'trigger_push', modelIndex: 3, angle: -1, properties: { model: '*3', angle: '-1', speed: '65', spawnflags: '1' } },
        { classname: 'trigger_hurt', modelIndex: 4, properties: { model: '*4', dmg: '100' } },
      ],
    );

    const world = new MatchWorld('push_room', 'PushRoom', map, 'ctf');
    expect(world.dynamics.hasDynamicEntities).toBe(true);
    const p = world.addPlayer('h1', 'Jumper', false, 1);

    // 1. Enter vertical jump pad (*1) from grounded state
    p.pmove.origin = [-600, 260, 24.05];
    p.pmove.velocity = [0, 0, 0];
    p.pmove.onGround = true;

    world.step();
    expect(p.pmove.onGround).toBe(false);
    expect(p.pmove.velocity[2]).toBeCloseTo(750, 1);
    expect(p.pmove.velocity[0]).toBeCloseTo(0, 1);

    let peakZ = p.pmove.origin[2];
    for (let t = 0; t < 80; t++) {
      world.step();
      if (p.pmove.origin[2] > peakZ) peakZ = p.pmove.origin[2];
    }
    // Authentic ballistic apex for v0=750, g=800: v0^2/(2g) ≈ 351u above floor (origin z > 300)
    expect(peakZ).toBeGreaterThan(300);

    // 2. Enter angled jump pad (*2): pitch=-45 => movedir=[cos45, 0, +sin45], speed*10 = 800
    p.pmove.origin = [-300, 260, 24.05];
    p.pmove.velocity = [0, 0, 0];
    p.pmove.onGround = true;
    world.step();
    expect(p.pmove.onGround).toBe(false);
    const expectedComp = Math.SQRT1_2 * 800;
    expect(p.pmove.velocity[0]).toBeCloseTo(expectedComp, 0);
    expect(p.pmove.velocity[2]).toBeCloseTo(expectedComp, 0);

    // 3. PUSH_ONCE pad (*3) launches once, ignores re-entry, then resets on resetRound()
    p.pmove.origin = [-100, 260, 24.05];
    p.pmove.velocity = [0, 0, 0];
    p.pmove.onGround = true;
    world.step();
    expect(p.pmove.velocity[2]).toBeCloseTo(650, 1);

    p.pmove.origin = [-100, 260, 24.05];
    p.pmove.velocity = [0, 0, 0];
    p.pmove.onGround = true;
    world.step();
    expect(p.pmove.velocity[2]).toBeLessThan(100);

    world.resetRound();
    p.pmove.origin = [-100, 260, 24.05];
    p.pmove.velocity = [0, 0, 0];
    p.pmove.onGround = true;
    world.step();
    expect(p.pmove.velocity[2]).toBeCloseTo(650, 1);

    // 4. trigger_hurt (*4) eliminates an alive player cleanly
    p.pmove.origin = [260, 260, 24.05];
    p.pmove.velocity = [0, 0, 0];
    world.step();
    expect(p.alive).toBe(false);
  });

  it('preserves bot forward air momentum mid-flight on trigger_push without false stuck recovery', () => {
    const map = buildDynamicFixtureMap(
      [{ index: 1, mins: [-640, 220, 0], maxs: [-560, 300, 32], origin: [0, 0, 0], headNode: 0, firstFace: 0, numFaces: 0 }],
      [{ classname: 'trigger_push', modelIndex: 1, properties: { model: '*1', angles: '-45 0 0', speed: '80' } }],
    );
    const world = new MatchWorld('bot_push', 'BotPush', map, 'ctf');
    const bots = new BotDirector(world);
    const bot = world.addPlayer('b1', 'AirBot', true, 1);
    world.addPlayer('b2', 'Enemy', true, 2);

    bot.pmove.origin = [-600, 260, 24.05];
    bot.pmove.velocity = [0, 0, 0];
    bot.pmove.onGround = true;

    world.step(); // Launched at [+565.7, 0, +565.7]
    expect(bot.pmove.velocity[0]).toBeGreaterThan(500);
    expect(bot.pmove.velocity[2]).toBeGreaterThan(500);

    // Run 15 airborne ticks with BotDirector steering -> horizontal forward speed must NOT be braked!
    for (let t = 0; t < 15; t++) {
      bots.updateBots();
      world.step();
    }
    expect(bot.pmove.velocity[0]).toBeGreaterThan(450);
    expect(bot.pmove.origin[0]).toBeGreaterThan(-500);
  });

  it('launches cleanly on real mounted DP2 BSPs (concrete.bsp & bombsaway.bsp) when present locally', () => {
    const concretePath = `${LOCAL_PBALL_DIR}/maps/concrete.bsp`;
    const bombsawayPath = `${LOCAL_PBALL_DIR}/maps/bombsaway.bsp`;
    if (!fs.existsSync(concretePath) || !fs.existsSync(bombsawayPath)) return;

    for (const [name, bspPath] of [
      ['concrete', concretePath],
      ['bombsaway', bombsawayPath],
    ] as const) {
      const map = parseBsp(new Uint8Array(fs.readFileSync(bspPath)), name);
      const world = new MatchWorld(`real_${name}`, name, map, 'ctf');
      expect(world.dynamics.hasDynamicEntities, `${name} dynamics`).toBe(true);

      const pushEnt = map.entities.find((e) => e.classname.toLowerCase() === 'trigger_push' && e.modelIndex);
      expect(pushEnt, `${name} trigger_push entity`).toBeDefined();
      const sub = map.submodels.find((s) => s.index === pushEnt!.modelIndex)!;
      expect(sub).toBeDefined();

      const cx = (sub.mins[0] + sub.maxs[0]) * 0.5 + sub.origin[0];
      const cy = (sub.mins[1] + sub.maxs[1]) * 0.5 + sub.origin[1];
      const cz = (sub.mins[2] + sub.maxs[2]) * 0.5 + sub.origin[2];

      const p = world.addPlayer('h1', 'RealPad', false, 1);
      p.pmove.origin = [cx, cy, cz];
      p.pmove.velocity = [0, 0, 0];
      p.pmove.onGround = true;

      world.step();
      expect(p.pmove.onGround, `${name} clears onGround`).toBe(false);
      const launchSpeed = Math.hypot(p.pmove.velocity[0], p.pmove.velocity[1], p.pmove.velocity[2]);
      expect(launchSpeed, `${name} launch speed`).toBeGreaterThan(400);
      expect(p.pmove.velocity[2], `${name} upward launch`).toBeGreaterThan(200);
    }
  });
});

describe('Round 6 #2 — func_plat Elevators & Binary/JSON Snapshot Roundtrip', () => {
  function buildPlatFixtureMap(): BspMapData {
    // Modeled at TOP position z=[120..136], height=120 => bottom position z=[0..16] (resting cleanly on floor z=0!)
    return buildDynamicFixtureMap(
      [
        {
          index: 1,
          mins: [-660, 200, 120],
          maxs: [-540, 320, 136],
          origin: [0, 0, 0],
          headNode: 0,
          firstFace: 0,
          numFaces: 0,
        },
      ],
      [
        {
          classname: 'func_plat',
          modelIndex: 1,
          properties: { model: '*1', speed: '200', height: '120', wait: '0.5' },
        },
      ],
    );
  }

  it('rises bottom->up->top carrying player smoothly without clipping, waits at top, lowers down->bottom, reverses when blocked, and roundtrips binary+JSON snapshots', () => {
    const map = buildPlatFixtureMap();
    const world = new MatchWorld('plat_room', 'PlatRoom', map, 'ctf');
    const p = world.addPlayer('h1', 'Rider', false, 1);
    const decodeCtx = makeDecodeCtx(world);
    const binDecoded = world.buildSnapshot([], []);

    const assertBinaryRoundtrip = (expectedState: 'bottom' | 'up' | 'top' | 'down') => {
      const snap = world.buildSnapshot([world.getSummary(8)], []);
      expect(snap.plats?.length).toBe(1);
      const srcPlat = snap.plats![0];
      expect(srcPlat.state).toBe(expectedState);

      // JSON roundtrip
      const jsonParsed = JSON.parse(JSON.stringify(snap));
      expect(jsonParsed.plats[0].state).toBe(expectedState);
      expect(jsonParsed.plats[0].zOffset).toBeCloseTo(srcPlat.zOffset, 3);

      // Binary roundtrip
      const bin = encodeBinarySnapshot(snap, world.playerIdToSlot, true);
      expect(bin[0]).toBe(OP_BINARY_SNAPSHOT);
      decodeBinarySnapshot(bin, decodeCtx, binDecoded);
      expect(binDecoded.plats?.length).toBe(1);
      const decPlat = binDecoded.plats![0];
      expect(decPlat.id).toBe(srcPlat.id);
      expect(decPlat.modelIndex).toBe(1);
      expect(decPlat.state).toBe(expectedState);
      expect(decPlat.zOffset).toBeCloseTo(srcPlat.zOffset, 2);
      expect(decPlat.mins[2]).toBeCloseTo(srcPlat.mins[2], 2);
      expect(decPlat.maxs[2]).toBeCloseTo(srcPlat.maxs[2], 2);
      expect(decPlat.origin[2]).toBeCloseTo(srcPlat.origin[2], 2);
    };

    // Initial state: bottom (zOffset = -120, top face at z = 16)
    assertBinaryRoundtrip('bottom');
    expect(world.dynamics.getPlatSnapshots()[0].zOffset).toBeCloseTo(-120, 2);

    // Place player onto the lowered plat top face (plat top z=16, player origin z = 16 - (-24) + eps = 40.0625)
    p.pmove.origin = [-600, 260, 40.1];
    p.pmove.velocity = [0, 0, 0];
    p.pmove.onGround = true;

    // First tick transitions bottom -> up
    world.step();
    assertBinaryRoundtrip('up');
    expect(p.pmove.onGround).toBe(true);

    // Track smooth upward carry all the way to top (120u / 200 u/s = 0.6s = ~39 ticks)
    let prevZ = p.pmove.origin[2];
    let sawMidRise = false;
    for (let t = 0; t < 50; t++) {
      world.step();
      const plat = world.dynamics.getPlatSnapshots()[0];
      // Player feet must NEVER clip below plat top face!
      const feetZ = p.pmove.origin[2] + PLAYER_MINS[2];
      expect(feetZ).toBeGreaterThanOrEqual(plat.maxs[2] - 0.5);
      if (plat.state === 'up') {
        sawMidRise = true;
        expect(p.pmove.origin[2]).toBeGreaterThanOrEqual(prevZ);
      }
      prevZ = p.pmove.origin[2];
      if (plat.state === 'top') break;
    }

    expect(sawMidRise).toBe(true);
    assertBinaryRoundtrip('top');
    expect(world.dynamics.getPlatSnapshots()[0].zOffset).toBeCloseTo(0, 2);
    expect(p.pmove.origin[2] + PLAYER_MINS[2]).toBeCloseTo(136, 0);
    expect(p.pmove.onGround).toBe(true);

    // While player stays standing on top, wait extends and plat remains 'top' past wait=500ms
    for (let t = 0; t < 45; t++) world.step();
    expect(world.dynamics.getPlatSnapshots()[0].state).toBe('top');

    // Step player off plat onto turf -> wait expires -> transitions top -> down -> bottom
    p.pmove.origin = [-440, 260, 24.05];
    p.pmove.velocity = [0, 0, 0];
    let sawDown = false;
    for (let t = 0; t < 160; t++) {
      world.step();
      const st = world.dynamics.getPlatSnapshots()[0].state;
      if (st === 'down' && !sawDown) {
        sawDown = true;
        assertBinaryRoundtrip('down');
      }
      if (sawDown && st === 'bottom') break;
    }
    expect(sawDown).toBe(true);
    assertBinaryRoundtrip('bottom');
    expect(world.dynamics.getPlatSnapshots()[0].zOffset).toBeCloseTo(-120, 2);

    // Descending block reversal (Q2 plat_blocked): trigger back to top, step off, then walk underneath while descending!
    p.pmove.origin = [-600, 260, 40.1];
    for (let t = 0; t < 50; t++) {
      world.step();
      if (world.dynamics.getPlatSnapshots()[0].state === 'top') break;
    }
    expect(world.dynamics.getPlatSnapshots()[0].state).toBe('top');

    p.pmove.origin = [-440, 260, 24.05];
    for (let t = 0; t < 100; t++) {
      world.step();
      if (world.dynamics.getPlatSnapshots()[0].state === 'down') break;
    }
    expect(world.dynamics.getPlatSnapshots()[0].state).toBe('down');

    // Stand underneath the descending plat so head (z=56) blocks it -> reverses 'down' -> 'up'!
    p.pmove.origin = [-600, 260, 24.05];
    let reversedUp = false;
    for (let t = 0; t < 40; t++) {
      world.step();
      if (world.dynamics.getPlatSnapshots()[0].state === 'up') {
        reversedUp = true;
        break;
      }
    }
    expect(reversedUp).toBe(true);
  });

  it('detects func_plat entities cleanly on real mounted DP2 BSPs (concrete.bsp) when present locally', () => {
    const concretePath = `${LOCAL_PBALL_DIR}/maps/concrete.bsp`;
    if (!fs.existsSync(concretePath)) return;

    const map = parseBsp(new Uint8Array(fs.readFileSync(concretePath)), 'concrete');
    const world = new MatchWorld('real_plat', 'concrete', map, 'ctf');
    const plats = world.dynamics.getPlatSnapshots();
    expect(plats.length).toBeGreaterThan(0);
    expect(plats[0].state).toBe('bottom');
    expect(plats[0].zOffset).toBeLessThan(0);
    expect(plats[0].modelIndex).toBeGreaterThan(0);
  });
});

describe('Round 6 #3 — Spectator & Elim Chasecam', () => {
  it('auto-chases live teammates on elim death, cycles targets, auto-retargets on target death, supports free mode, roundtrips binary snapshots, and resets on new round', () => {
    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('elim_spec', 'ElimSpec', map, 'elim', {
      ruleset: 'q2_un_nerfed',
      lagCompMode: 'off',
    });

    const t1a = world.addPlayer('t1a', 'Alpha1', false, 1);
    const t1b = world.addPlayer('t1b', 'Alpha2', false, 1);
    const t2a = world.addPlayer('t2a', 'Bravo1', false, 2);
    const t2b = world.addPlayer('t2b', 'Bravo2', false, 2);

    // Place clear duel line so t2a eliminates t1a cleanly
    t1a.pmove.origin = [-220, 260, 24.05];
    t1b.pmove.origin = [-700, 260, 24.05];
    t2a.pmove.origin = [-80, 260, 24.05];
    t2b.pmove.origin = [500, 260, 24.05];
    world.switchMarker(t2a, 'carbine');
    t2a.barrel = 'steel';

    world.applyHumanInput('t2a', {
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

    for (let t = 0; t < 20 && t1a.alive; t++) world.step();
    world.applyHumanInput('t2a', {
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

    expect(t1a.alive).toBe(false);
    expect(t1a.respawnAtMs).toBe(0);
    // Auto-selects alive teammate t1b first!
    expect(t1a.spectateMode).toBe('chase');
    expect(t1a.spectateTargetId).toBe('t1b');

    // Cycle forward through all 3 live targets: t1b -> t2a -> t2b -> t1b
    world.cycleSpectate('t1a', 1);
    expect(t1a.spectateMode).toBe('chase');
    expect(t1a.spectateTargetId).toBe('t2a');

    world.cycleSpectate('t1a', 1);
    expect(t1a.spectateTargetId).toBe('t2b');

    world.cycleSpectate('t1a', -1);
    expect(t1a.spectateTargetId).toBe('t2a');

    // Binary snapshot roundtrip preserves chase mode + exact spectateTargetId!
    const ctx = makeDecodeCtx(world);
    const out = world.buildSnapshot([], []);
    {
      const snap = world.buildSnapshot([world.getSummary(8)], []);
      const bin = encodeBinarySnapshot(snap, world.playerIdToSlot, true);
      decodeBinarySnapshot(bin, ctx, out);
      const dt1a = out.players.find((pl) => pl.id === 't1a')!;
      expect(dt1a.spectateMode).toBe('chase');
      expect(dt1a.spectateTargetId).toBe('t2a');
      const dt1b = out.players.find((pl) => pl.id === 't1b')!;
      expect(dt1b.spectateMode).toBe('none');
      expect(dt1b.spectateTargetId).toBeNull();
    }

    // Kill the currently followed target (t2a) -> t1a MUST auto-retarget to a live player!
    t1b.pmove.origin = [-220, 260, 24.05];
    world.switchMarker(t1b, 'carbine');
    t1b.barrel = 'steel';
    world.applyHumanInput('t1b', {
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
    for (let t = 0; t < 20 && t2a.alive; t++) world.step();
    world.applyHumanInput('t1b', {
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

    expect(t2a.alive).toBe(false);
    expect(t1a.spectateMode).toBe('chase');
    expect(t1a.spectateTargetId).not.toBe('t2a');
    expect(t1a.spectateTargetId).not.toBeNull();
    expect(world.players.get(t1a.spectateTargetId!)?.alive).toBe(true);

    // Switch to 'free' spectate mode + binary roundtrip check
    world.setSpectateMode('t1a', 'free');
    expect(t1a.spectateMode).toBe('free');
    expect(t1a.spectateTargetId).toBeNull();
    {
      const snap = world.buildSnapshot([world.getSummary(8)], []);
      const bin = encodeBinarySnapshot(snap, world.playerIdToSlot, true);
      decodeBinarySnapshot(bin, ctx, out);
      const dt1a = out.players.find((pl) => pl.id === 't1a')!;
      expect(dt1a.spectateMode).toBe('free');
      expect(dt1a.spectateTargetId).toBeNull();
    }

    // Dead rising-edge jump toggles free -> chase, rising-edge fire cycles target
    world.applyHumanInput('t1a', {
      seq: 10,
      dtMs: 16,
      forward: 0,
      right: 0,
      yaw: 0,
      pitch: 0,
      jump: true,
      crouch: false,
      fire: false,
    });
    world.step();
    expect(t1a.spectateMode).toBe('chase');
    const beforeFireTarget = t1a.spectateTargetId;
    world.applyHumanInput('t1a', {
      seq: 11,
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
    expect(t1a.spectateTargetId).not.toBe(beforeFireTarget);

    // Eliminate last enemy (t2b) -> round intermission -> round reset restores spectateMode='none' & target=null!
    t2b.pmove.origin = [-80, 260, 24.05];
    world.applyHumanInput('t1b', {
      seq: 3,
      dtMs: 16,
      forward: 0,
      right: 0,
      yaw: 0,
      pitch: 0,
      jump: false,
      crouch: false,
      fire: true,
    });
    for (let t = 0; t < 20 && t2b.alive; t++) world.step();
    expect(t2b.alive).toBe(false);
    expect(world.roundState).toBe('intermission');

    const resetTicks = Math.ceil(((world.getRuleset().elimIntermissionMs + 200) / 1000) * SIM_TICK_RATE);
    for (let t = 0; t < resetTicks && world.roundState === 'intermission'; t++) {
      world.step();
    }
    expect(world.roundState).toBe('active');
    expect(world.roundNumber).toBe(2);
    for (const pl of [t1a, t1b, t2a, t2b]) {
      expect(pl.alive).toBe(true);
      expect(pl.spectateMode).toBe('none');
      expect(pl.spectateTargetId).toBeNull();
    }
  });

  it('handles spectate_mode and spectate_cycle cleanly over live WebSocket', async () => {
    const srv = createDp3Server({ pballDir: '__standalone__', maxPlayersPerRoom: 8 });
    await new Promise<void>((resolve) => srv.httpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      let playerId = '';
      let roomId = '';

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('WS join timeout')), 5000);
        ws.once('error', reject);
        ws.once('open', () => ws.send(JSON.stringify({ type: 'join', name: 'SpecClient', mode: 'elim', binary: true })));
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
      ws.send(JSON.stringify({ type: 'spectate_mode', mode: 'chase' }));
      await new Promise((r) => setTimeout(r, 60));
      const p = room.world.players.get(playerId)!;
      expect(p.spectateMode).toBe('chase');
      const firstTarget = p.spectateTargetId;
      expect(firstTarget).not.toBeNull();

      ws.send(JSON.stringify({ type: 'spectate_cycle', dir: 1 }));
      await new Promise((r) => setTimeout(r, 60));
      expect(p.spectateTargetId).not.toBe(firstTarget);

      ws.send(JSON.stringify({ type: 'spectate_mode', mode: 'free' }));
      await new Promise((r) => setTimeout(r, 60));
      expect(p.spectateMode).toBe('free');
      expect(p.spectateTargetId).toBeNull();

      ws.close();
    } finally {
      await srv.close();
    }
  });
});

describe('Round 6 #4 — Authentic DP2 Smoke Grenades & Bot LOS Occlusion', () => {
  it('throws bouncing smoke canister, deploys expanding smokeClouds, roundtrips binary input+snapshot, and expires cleanly', () => {
    // 1. Binary input roundtrip for throwSmoke (20B fixed, bit 32)
    const encIn = encodeBinaryInput({
      seq: 99,
      dtMs: 16,
      forward: 0,
      right: 0,
      yaw: 0.25,
      pitch: 0.1,
      jump: false,
      crouch: false,
      fire: false,
      throwSmoke: true,
    });
    expect(encIn.byteLength).toBe(20);
    expect((encIn[17] & INPUT_BIT_THROW_SMOKE) !== 0).toBe(true);
    const decIn = decodeBinaryInput(encIn);
    expect(decIn.throwSmoke).toBe(true);
    expect(decIn.throwGrenade).toBe(false);

    // 2. Disabled smoke setting starts with 0 smoke grenades
    const map = buildBuiltinSpeedballMap();
    const noSmokeWorld = new MatchWorld('no_smoke', 'NoSmoke', map, 'ctf', { smokeGrenadesEnabled: false });
    const pDisabled = noSmokeWorld.addPlayer('h0', 'NoSmoke', false, 1);
    expect(pDisabled.smokeGrenades).toBe(0);
    expect(noSmokeWorld.throwSmoke('h0')).toBe(false);

    // 3. Enabled smoke throw -> bounce -> smoke_deploy -> expanding cloud -> binary roundtrip -> expiry
    const world = new MatchWorld('smoke_room', 'SmokeRoom', map, 'ctf');
    const thrower = world.addPlayer('h1', 'Smoker', false, 1);
    expect(thrower.smokeGrenades).toBe(1);
    thrower.pmove.origin = [-620, 260, 24.05];
    thrower.pmove.velocity = [0, 0, 0];

    // Hold throwSmoke=true across 2 ticks -> edge-triggers only 1 throw
    for (let seq = 1; seq <= 2; seq++) {
      world.applyHumanInput('h1', {
        seq,
        dtMs: 16,
        forward: 0,
        right: 0,
        yaw: 0,
        pitch: 0.12,
        jump: false,
        crouch: false,
        fire: false,
        throwSmoke: true,
      });
      world.step();
    }
    expect(thrower.smokeGrenades).toBe(0);
    expect(world.grenades.length).toBe(1);
    expect(world.grenades[0].kind).toBe('smoke');

    // Verify in-flight smoke canister roundtrips cleanly through binary snapshot
    const ctx = makeDecodeCtx(world);
    const decoded = world.buildSnapshot([], []);
    {
      const snap = world.buildSnapshot([world.getSummary(8)], []);
      const bin = encodeBinarySnapshot(snap, world.playerIdToSlot, true);
      decodeBinarySnapshot(bin, ctx, decoded);
      const smokeProj = decoded.projectiles.find((pr) => pr.kind === 'smoke');
      expect(smokeProj).toBeDefined();
      expect(smokeProj!.fuseMs).toBeGreaterThan(1000);
      expect(decoded.players[0].smokeGrenades).toBe(0);
    }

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
      throwSmoke: false,
    });

    let bounceCount = 0;
    let smokeDeployCount = 0;
    let detonateCount = 0;
    let shotEventCount = 0;
    let deployTickRadius = 0;

    const fuseTicks = Math.ceil(((SMOKE_FUSE_MS + 400) / 1000) * SIM_TICK_RATE);
    for (let t = 0; t < fuseTicks; t++) {
      const { tickGrenadeEvents, tickShotEvents } = world.step();
      shotEventCount += tickShotEvents.length;
      for (const ev of tickGrenadeEvents) {
        if (ev.kind === 'bounce') bounceCount++;
        if (ev.kind === 'smoke_deploy') {
          smokeDeployCount++;
          deployTickRadius = world.smokeClouds[0]?.radius ?? 0;

          // Roundtrip smoke_deploy grenadeEvent + active smokeCloud through binary snapshot
          const snap = world.buildSnapshot([world.getSummary(8)], [], tickGrenadeEvents);
          const bin = encodeBinarySnapshot(snap, world.playerIdToSlot, true);
          decodeBinarySnapshot(bin, ctx, decoded);
          expect(decoded.grenadeEvents.some((e) => e.kind === 'smoke_deploy')).toBe(true);
          expect(decoded.smokeClouds?.length).toBe(1);
          expect(decoded.smokeClouds![0].maxRadius).toBeCloseTo(SMOKE_CLOUD_MAX_RADIUS, 1);
          expect(decoded.smokeClouds![0].color).toBe(map.teamColors[1]);
        }
        if (ev.kind === 'detonate') detonateCount++;
      }
      if (smokeDeployCount > 0) break;
    }

    expect(bounceCount).toBeGreaterThanOrEqual(1);
    expect(smokeDeployCount).toBe(1);
    expect(detonateCount).toBe(0);
    expect(shotEventCount).toBe(0);
    expect(world.smokeClouds.length).toBe(1);
    expect(deployTickRadius).toBeCloseTo(SMOKE_CLOUD_START_RADIUS, 1);

    // Advance 1050ms -> cloud expands smoothly to maxRadius (150u)
    const expandTicks = Math.ceil(((SMOKE_CLOUD_EXPAND_MS + 100) / 1000) * SIM_TICK_RATE);
    for (let t = 0; t < expandTicks; t++) world.step();
    expect(world.smokeClouds.length).toBe(1);
    expect(world.smokeClouds[0].radius).toBeCloseTo(SMOKE_CLOUD_MAX_RADIUS, 1);

    // Binary snapshot roundtrips expanded cloud radius & remainingMs accurately
    {
      const snap = world.buildSnapshot([world.getSummary(8)], []);
      const bin = encodeBinarySnapshot(snap, world.playerIdToSlot, true);
      decodeBinarySnapshot(bin, ctx, decoded);
      expect(decoded.smokeClouds?.length).toBe(1);
      expect(decoded.smokeClouds![0].radius).toBeCloseTo(SMOKE_CLOUD_MAX_RADIUS, 1);
      expect(decoded.smokeClouds![0].remainingMs).toBeGreaterThan(5000);
      expect(decoded.smokeClouds![0].remainingMs).toBeLessThan(SMOKE_CLOUD_DURATION_MS);
    }

    // Advance past 9000ms total lifetime -> smoke cloud dissipates cleanly
    const expireTicks = Math.ceil(((SMOKE_CLOUD_DURATION_MS + 200) / 1000) * SIM_TICK_RATE);
    for (let t = 0; t < expireTicks; t++) world.step();
    expect(world.smokeClouds.length).toBe(0);

    // 4. item_pballsmoke entity refills smokeGrenades cleanly
    const smokePickupMap = buildDynamicFixtureMap(
      [],
      [{ classname: 'item_pballsmoke', origin: [-500, 260, 24], properties: {} }],
    );
    const pkWorld = new MatchWorld('smoke_pk', 'SmokePk', smokePickupMap, 'ctf');
    const pkPlayer = pkWorld.addPlayer('h_pk', 'Scavenger', false, 1);
    pkPlayer.smokeGrenades = 0;
    pkPlayer.pmove.origin = [-500, 260, 24.05];
    pkPlayer.pmove.velocity = [0, 0, 0];
    pkWorld.step();
    expect(pkPlayer.smokeGrenades).toBe(1);
  });

  it('genuinely blocks world.isLineBlockedBySmoke and BotDirector line-of-sight so bots never fire through smoke', () => {
    const map = buildBuiltinSpeedballMap();

    // Geometry check first
    const dummyClouds = [{ origin: [-460, 260, 40] as Vec3, radius: 150 }];
    expect(isSegmentBlockedBySmoke([-620, 260, 46], [-300, 260, 46], dummyClouds)).toBe(true);
    expect(isSegmentBlockedBySmoke([-620, -260, 46], [-300, -260, 46], dummyClouds)).toBe(false);

    // Positive control (NO smoke): bot sees enemy across open lane y=260 and opens fire!
    let controlShots = 0;
    {
      const ctrl = new MatchWorld('bot_los_clear', 'Clear', map, 'ctf', { ruleset: 'q2_un_nerfed' });
      const bots = new BotDirector(ctrl);
      const shooterBot = ctrl.addPlayer('b1', 'Hawk', true, 1);
      const enemy = ctrl.addPlayer('e1', 'Target', false, 2);
      shooterBot.pmove.origin = [-640, 260, 24.05];
      shooterBot.yaw = 0;
      enemy.pmove.origin = [-280, 260, 24.05];

      for (let t = 0; t < 50; t++) {
        shooterBot.pmove.origin = [-640, 260, 24.05];
        shooterBot.pmove.velocity = [0, 0, 0];
        enemy.pmove.origin = [-280, 260, 24.05];
        enemy.pmove.velocity = [0, 0, 0];
        bots.updateBots();
        const { tickShotEvents } = ctrl.step();
        controlShots += tickShotEvents.filter((s) => s.shooterId === 'b1').length;
      }
    }
    expect(controlShots).toBeGreaterThan(0);

    // Smoked test: active smoke cloud centered directly between bot and enemy blocks sightline!
    let smokedShots = 0;
    {
      const smoked = new MatchWorld('bot_los_smoke', 'Smoked', map, 'ctf', { ruleset: 'q2_un_nerfed' });
      const bots = new BotDirector(smoked);
      const shooterBot = smoked.addPlayer('b1', 'Hawk', true, 1);
      const enemy = smoked.addPlayer('e1', 'Target', false, 2);
      shooterBot.smokeGrenades = 0;
      shooterBot.grenades = 0;

      smoked.smokeClouds.push({
        id: 1,
        origin: [-460, 260, 40],
        radius: SMOKE_CLOUD_MAX_RADIUS,
        maxRadius: SMOKE_CLOUD_MAX_RADIUS,
        spawnTimeMs: -2000,
        expiresAtMs: 20_000,
        totalMs: SMOKE_CLOUD_DURATION_MS,
        team: 2,
        color: 'blue',
      });

      expect(smoked.isLineBlockedBySmoke([-640, 260, 46], [-280, 260, 46])).toBe(true);

      for (let t = 0; t < 50; t++) {
        shooterBot.pmove.origin = [-640, 260, 24.05];
        shooterBot.pmove.velocity = [0, 0, 0];
        enemy.pmove.origin = [-280, 260, 24.05];
        enemy.pmove.velocity = [0, 0, 0];
        bots.updateBots();
        const { tickShotEvents } = smoked.step();
        smokedShots += tickShotEvents.filter((s) => s.shooterId === 'b1').length;
      }
    }
    expect(smokedShots).toBe(0);
  });
});

describe('Round 6 #5 — Match Intermission, Map Voting & Callvote', () => {
  it('enters intermission on scoreLimit with 3-4 curated candidates excluding current map, stands bots down, and rotates GameRoom on cast_vote', () => {
    const maps = new MapRepository('__standalone__');
    const room = new GameRoom('room-vote', 'VoteRoom', maps, 'builtin_speedball', 'instagib', 8);
    room.world.setMapPool([
      { name: 'builtin_speedball', title: 'Speedball' },
      { name: 'pbcup', title: 'PB Cup' },
      { name: 'blitz', title: 'Blitz' },
      { name: 'castle1', title: 'Castle 1' },
      { name: 'midnight2', title: 'Midnight 2' },
    ]);
    room.updateSettings({ scoreLimit: 1 });

    const sentMsgs: ServerMessage[] = [];
    room.addHuman({ id: 'h1', send: (m) => sentMsgs.push(m) }, 'Voter1');
    const human = room.world.players.get('h1')!;
    const enemy = [...room.world.players.values()].find((p) => p.team !== human.team)!;

    // Score 1 kill in instagib -> hits scoreLimit=1 -> triggers match intermission!
    human.pmove.origin = [-300, 260, 24.05];
    human.pmove.velocity = [0, 0, 0];
    enemy.pmove.origin = [-120, 260, 24.05];
    enemy.pmove.velocity = [0, 0, 0];

    room.world.applyHumanInput('h1', {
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
    for (let t = 0; t < 15 && !room.world.matchOver; t++) {
      room.world.step();
    }

    expect(room.world.matchOver).toBe(true);
    expect(room.world.roundState).toBe('intermission');
    const vs = room.world.voteState;
    expect(vs).not.toBeNull();
    expect(vs!.kind).toBe('intermission');
    expect(vs!.candidates.length).toBeGreaterThanOrEqual(3);
    expect(vs!.candidates.length).toBeLessThanOrEqual(4);
    expect(vs!.candidates.some((c) => c.mapName === 'builtin_speedball')).toBe(false);

    // Binary snapshot preserves intermission + matchOver flags!
    const ctx = makeDecodeCtx(room.world);
    const dec = room.world.buildSnapshot([], []);
    const bin = encodeBinarySnapshot(room.world.buildSnapshot([room.getSummary()], []), room.world.playerIdToSlot, true);
    decodeBinarySnapshot(bin, ctx, dec);
    expect(dec.roundState).toBe('intermission');
    expect(dec.matchOver).toBe(true);

    // Bot stand-down during intermission: bots must stop firing/throwing completely!
    room.bots.updateBots();
    for (const pl of room.world.players.values()) {
      if (pl.isBot) {
        expect(pl.firing).toBe(false);
        expect(pl.wantThrowGrenade).toBe(false);
        expect(pl.wantThrowSmoke).toBe(false);
      }
    }

    // Solo human votes for candidate #1 ('blitz') -> instant tally completion -> GameRoom rotates cleanly!
    const chosenMap = vs!.candidates[1].mapName;
    expect(room.castVote('h1', { mapName: chosenMap })).toBe(true);
    const rotated = room.flushPendingMapRotation([room.getSummary()]);
    expect(rotated).toBe(true);
    expect(room.world.matchOver).toBe(false);
    expect(room.world.roundState).toBe('active');
    expect(room.world.scores).toEqual({ 1: 0, 2: 0 });
    expect(sentMsgs.some((m) => m.type === 'welcome')).toBe(true);
  });

  it('passes mid-match callvote cleanly on solo human instant pass AND multi-human majority (and rejects minority)', () => {
    const map = buildBuiltinSpeedballMap();

    // 1. Solo human instant pass (mode + preset)
    const solo = new MatchWorld('cv_solo', 'CvSolo', map, 'ctf');
    solo.addPlayer('h1', 'Solo', false, 1);
    solo.addPlayer('b1', 'Bot1', true, 2);

    expect(solo.callVote('h1', 'preset', 'pure_q2')).toBe(true);
    expect(solo.settings.physicsPreset).toBe('pure_q2');
    expect(solo.voteState).toBeNull();

    expect(solo.callVote('h1', 'mode', 'instagib')).toBe(true);
    const soloRot = solo.consumePendingMapRotation();
    expect(soloRot).toEqual({ mapName: 'builtin_speedball', mode: 'instagib' });

    // 2. Multi-human majority (3 humans: 1 yes stays open, 2nd yes passes immediately!)
    const multi = new MatchWorld('cv_multi', 'CvMulti', map, 'ctf');
    multi.setMapPool([
      { name: 'builtin_speedball', title: 'Speedball' },
      { name: 'blitz', title: 'Blitz' },
      { name: 'pbcup', title: 'PB Cup' },
    ]);
    multi.addPlayer('h1', 'H1', false, 1);
    multi.addPlayer('h2', 'H2', false, 2);
    multi.addPlayer('h3', 'H3', false, 1);

    expect(multi.callVote('h1', 'map', 'blitz')).toBe(true);
    expect(multi.voteState?.kind).toBe('callvote');
    expect(multi.voteState?.candidates[0].votes).toBe(1);
    expect(multi.consumePendingMapRotation()).toBeNull();

    expect(multi.castVote('h2', { accept: true })).toBe(true);
    const multiRot = multi.consumePendingMapRotation();
    expect(multiRot).toEqual({ mapName: 'blitz' });

    // 3. Multi-human rejection (2 humans: 1 yes + 1 no => rejected, no rotation)
    const rejectWorld = new MatchWorld('cv_rej', 'CvRej', map, 'ctf');
    rejectWorld.addPlayer('h1', 'H1', false, 1);
    rejectWorld.addPlayer('h2', 'H2', false, 2);
    expect(rejectWorld.callVote('h1', 'mode', 'duel')).toBe(true);
    expect(rejectWorld.voteState?.kind).toBe('callvote');
    expect(rejectWorld.castVote('h2', { accept: false })).toBe(true);
    expect(rejectWorld.voteState).toBeNull();
    expect(rejectWorld.consumePendingMapRotation()).toBeNull();
  });

  it('executes live WebSocket callvote mode switch end-to-end', async () => {
    const srv = createDp3Server({ pballDir: '__standalone__', maxPlayersPerRoom: 8 });
    await new Promise<void>((resolve) => srv.httpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      let metaMode = '';

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Callvote WS timeout')), 5000);
        let joined = false;
        ws.once('error', reject);
        ws.once('open', () => ws.send(JSON.stringify({ type: 'join', name: 'Caller', binary: true })));
        ws.on('message', (raw, isBinary) => {
          if (isBinary) return;
          const msg = JSON.parse(String(raw)) as ServerMessage;
          if (msg.type === 'welcome' && !joined) {
            joined = true;
            ws.send(JSON.stringify({ type: 'callvote', kind: 'mode', value: 'instagib' }));
          } else if (msg.type === 'meta' && msg.mode === 'instagib') {
            metaMode = msg.mode;
            clearTimeout(timer);
            resolve();
          }
        });
      });

      expect(metaMode).toBe('instagib');
      ws.close();
    } finally {
      await srv.close();
    }
  });
});

describe('Round 6 #6 — Duel & Instagib Modes', () => {
  it('caps duel bot fill to 1v1 (2 players with 1 human) with fast BO9 round resets and zero flags', () => {
    const maps = new MapRepository('__standalone__');
    const room = new GameRoom('duel-room', 'DuelRoom', maps, 'builtin_speedball', 'duel', 8);

    // Warm room with 0 humans: 2 bots (1v1)
    expect(room.world.flags.length).toBe(0);
    expect(room.world.players.size).toBe(2);
    expect(room.getSummary().botCount).toBe(2);

    // 1 human joins -> 1v1 (1 human + 1 bot = 2 players total!)
    const noop = () => {};
    room.addHuman({ id: 'h1', send: noop }, 'Duelist1');
    expect(room.world.players.size).toBe(2);
    expect(room.getSummary().humanCount).toBe(1);
    expect(room.getSummary().botCount).toBe(1);

    const h1 = room.world.players.get('h1')!;
    const opponent = [...room.world.players.values()].find((p) => p.id !== 'h1')!;
    expect(opponent.team).not.toBe(h1.team);

    // 2nd human joins -> pure 1v1 humans (0 bots!)
    room.addHuman({ id: 'h2', send: noop }, 'Duelist2');
    expect(room.world.players.size).toBe(2);
    expect(room.getSummary().humanCount).toBe(2);
    expect(room.getSummary().botCount).toBe(0);

    // 3rd human joins -> 2v2 (3 humans + 1 bot = 4 total)
    room.addHuman({ id: 'h3', send: noop }, 'Duelist3');
    expect(room.world.players.size).toBe(4);
    expect(room.getSummary().humanCount).toBe(3);
    expect(room.getSummary().botCount).toBe(1);

    // Drop back to 1v1 and verify fast BO9 round resets (first to 5 wins -> intermission)
    room.removeHuman('h3');
    room.removeHuman('h2');
    expect(room.world.players.size).toBe(2);

    const w = room.world;
    const duelH1 = w.players.get('h1')!;
    const duelBot = [...w.players.values()].find((p) => p.id !== 'h1')!;
    w.switchMarker(duelH1, 'carbine');
    duelH1.barrel = 'steel';

    for (let round = 1; round <= 5; round++) {
      duelH1.pmove.origin = [-300, 260, 24.05];
      duelH1.pmove.velocity = [0, 0, 0];
      duelBot.pmove.origin = [-120, 260, 24.05];
      duelBot.pmove.velocity = [0, 0, 0];
      duelH1.nextFireMs = 0;

      w.applyHumanInput('h1', {
        seq: round * 10,
        dtMs: 16,
        forward: 0,
        right: 0,
        yaw: 0,
        pitch: 0,
        jump: false,
        crouch: false,
        fire: true,
      });
      for (let t = 0; t < 20 && duelBot.alive; t++) w.step();
      expect(duelBot.alive).toBe(false);
      expect(w.scores[duelH1.team]).toBe(round);

      if (round < 5) {
        expect(w.matchOver).toBe(false);
        expect(w.roundState).toBe('intermission');
        expect(w.roundEndMs - w.serverTimeMs).toBeLessThanOrEqual(DUEL_INTERMISSION_MS);
        const waitTicks = Math.ceil(((DUEL_INTERMISSION_MS + 100) / 1000) * SIM_TICK_RATE);
        for (let t = 0; t < waitTicks && w.roundState === 'intermission'; t++) w.step();
        expect(w.roundState).toBe('active');
        expect(w.roundNumber).toBe(round + 1);
        // Wave 2 pre-round freeze countdown on fresh Elim/Duel rounds (roundNumber > 1)
        expect(w.roundCountdownMs).toBeGreaterThan(0);
        for (let t = 0; t < 256 && w.roundCountdownMs > 0; t++) w.step();
        expect(w.roundCountdownMs).toBe(0);
      } else {
        // BO9: 5th round win ends match and opens map vote!
        expect(w.matchOver).toBe(true);
        expect(w.voteState?.kind).toBe('intermission');
      }
    }
  });

  it('runs instagib with 3200 u/s rail-paint, 120 u/s^2 gravity, infinite ammo/CO2, TDM scoring, and 1000ms respawn', () => {
    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('insta_room', 'InstaRoom', map, 'instagib');
    const shooter = world.addPlayer('h1', 'Railer', false, 1);
    const victim = world.addPlayer('h2', 'Target', false, 2);

    expect(shooter.marker).toBe('pgp');
    expect(shooter.ammo).toBe(INSTAGIB_AMMO);
    expect(world.selectMarker(shooter, 'automag')).toBe(false);
    expect(shooter.marker).toBe('pgp');

    // Fire down clear runway and inspect projectile ballistics directly
    shooter.pmove.origin = [-620, 260, 24.05];
    shooter.pmove.velocity = [0, 0, 0];
    victim.pmove.origin = [600, -260, 24.05]; // Out of line of fire for speed check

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
    world.step();

    expect(world.projectiles.length).toBe(1);
    const proj = world.projectiles[0] as unknown as {
      velocity: Vec3;
      gravity: number;
      curveAmp: number;
    };
    const speed = Math.hypot(proj.velocity[0], proj.velocity[1], proj.velocity[2]);
    expect(speed).toBeCloseTo(INSTAGIB_SPEED, -1); // 3200 u/s (accounting for 1 tick of 120 u/s^2 gravity)
    expect(proj.gravity).toBe(INSTAGIB_GRAVITY);
    expect(proj.curveAmp).toBe(0);
    // Infinite ammo & CO2!
    expect(shooter.ammo).toBe(INSTAGIB_AMMO);
    expect(shooter.co2).toBe(shooter.co2Max);

    // Now eliminate victim and verify TDM scoring + 1000ms respawn
    shooter.nextFireMs = 0;
    victim.pmove.origin = [-300, 260, 24.05];
    victim.pmove.velocity = [0, 0, 0];
    for (let t = 0; t < 15 && victim.alive; t++) world.step();

    expect(victim.alive).toBe(false);
    expect(world.scores[1]).toBe(1);
    const respawnRemaining = victim.respawnAtMs - world.serverTimeMs;
    expect(respawnRemaining).toBeLessThanOrEqual(INSTAGIB_RESPAWN_MS);
    expect(respawnRemaining).toBeGreaterThan(INSTAGIB_RESPAWN_MS - 40);

    // Advance 900ms -> still dead; advance another 200ms -> respawned cleanly!
    const ticks900 = Math.floor((900 / 1000) * SIM_TICK_RATE);
    for (let t = 0; t < ticks900; t++) world.step();
    expect(victim.alive).toBe(false);

    const ticks200 = Math.ceil((250 / 1000) * SIM_TICK_RATE);
    for (let t = 0; t < ticks200; t++) world.step();
    expect(victim.alive).toBe(true);
    expect(victim.ammo).toBe(INSTAGIB_AMMO);
  });

  it('supports joining duel and instagib rooms cleanly over live WebSocket', async () => {
    const srv = createDp3Server({ pballDir: '__standalone__', maxPlayersPerRoom: 8 });
    await new Promise<void>((resolve) => srv.httpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const openSockets: WebSocket[] = [];
    try {
      const joinMode = (mode: 'duel' | 'instagib') =>
        new Promise<{ ws: WebSocket; roomId: string; metaMode: string }>((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
          openSockets.push(ws);
          const timer = setTimeout(() => reject(new Error(`WS ${mode} join timeout`)), 5000);
          let roomId = '';
          ws.once('error', reject);
          ws.once('open', () => ws.send(JSON.stringify({ type: 'join', name: `P_${mode}`, mode, binary: true })));
          ws.on('message', (raw, isBinary) => {
            if (isBinary) return;
            const msg = JSON.parse(String(raw)) as ServerMessage;
            if (msg.type === 'welcome') roomId = msg.roomId;
            if (msg.type === 'meta' && roomId) {
              clearTimeout(timer);
              resolve({ ws, roomId, metaMode: msg.mode });
            }
          });
        });

      const duelConn = await joinMode('duel');
      expect(duelConn.metaMode).toBe('duel');
      const duelRoom = srv.manager.rooms.get(duelConn.roomId);
      expect(duelRoom, `duel room ${duelConn.roomId} must exist in manager.rooms`).toBeDefined();
      expect(duelRoom!.world.players.size).toBe(2);

      const instaConn = await joinMode('instagib');
      expect(instaConn.metaMode).toBe('instagib');
      const instaRoom = srv.manager.rooms.get(instaConn.roomId);
      expect(instaRoom, `instagib room ${instaConn.roomId} must exist in manager.rooms`).toBeDefined();
      expect(instaRoom!.world.mode).toBe('instagib');
    } finally {
      for (const s of openSockets) s.close();
      await srv.close();
    }
  });
});

describe('Round 6 #7 — Codex Lane C ShotEvents & SplatEvent.surface', () => {
  it('emits deduplicated shotEvents ONLY on marker fire and NEVER on paint grenade detonations', () => {
    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('lane_c_shots', 'LaneCShots', map, 'ctf', {
      ruleset: 'classic_dp2_golden',
    });
    const p = world.addPlayer('h1', 'AudioTest', false, 1);
    p.pmove.origin = [-620, 260, 24.05];
    p.pmove.velocity = [0, 0, 0];
    world.switchMarker(p, 'autococker');

    // 1. Single marker shot -> exactly 1 shotEvent with exact shooterId & marker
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
    const fireTick = world.step();
    expect(fireTick.tickShotEvents.length).toBe(1);
    expect(fireTick.tickShotEvents[0].shooterId).toBe('h1');
    expect(fireTick.tickShotEvents[0].marker).toBe('autococker');

    // Roundtrip shotEvents through binary snapshot
    const ctx = makeDecodeCtx(world);
    const dec = world.buildSnapshot([], []);
    const snapWithShot = world.buildSnapshot([world.getSummary(8)], [], [], fireTick.tickShotEvents);
    const binWithShot = encodeBinarySnapshot(snapWithShot, world.playerIdToSlot, true);
    decodeBinarySnapshot(binWithShot, ctx, dec);
    expect(dec.shotEvents?.length).toBe(1);
    expect(dec.shotEvents![0].id).toBe(fireTick.tickShotEvents[0].id);
    expect(dec.shotEvents![0].shooterId).toBe('h1');
    expect(dec.shotEvents![0].marker).toBe('autococker');
    expect(dec.shotEvents![0].dir[0]).toBeCloseTo(fireTick.tickShotEvents[0].dir[0], 1);

    // 2. Subsequent quiet tick emits ZERO shotEvents (deduplicated!) and binary omits shot section (22B smaller)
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
    const quietTick = world.step();
    expect(quietTick.tickShotEvents.length).toBe(0);
    const snapQuiet = world.buildSnapshot([world.getSummary(8)], [], [], quietTick.tickShotEvents);
    const binQuiet = encodeBinarySnapshot(snapQuiet, world.playerIdToSlot, true);
    expect(binWithShot.byteLength - binQuiet.byteLength).toBe(22);

    // 3. Throw paint grenade -> full 36-ball detonation burst emits ZERO shotEvents!
    world.projectiles.length = 0;
    world.applyHumanInput('h1', {
      seq: 3,
      dtMs: 16,
      forward: 0,
      right: 0,
      yaw: 0,
      pitch: 0.15,
      jump: false,
      crouch: false,
      fire: false,
      throwGrenade: true,
      grenadeCookMs: 1000,
    });
    const throwStep = world.step();
    expect(throwStep.tickShotEvents.length).toBe(0);

    world.applyHumanInput('h1', {
      seq: 4,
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

    let totalGrenadeShotEvents = 0;
    let sawDetonate = false;
    const seenShrapnel = new Set<number>();
    const maxTicks = Math.ceil(((GRENADE_FUSE_MS + 400) / 1000) * SIM_TICK_RATE);
    for (let t = 0; t < maxTicks; t++) {
      const { tickGrenadeEvents, tickShotEvents } = world.step();
      totalGrenadeShotEvents += tickShotEvents.length;
      if (tickGrenadeEvents.some((e) => e.kind === 'detonate')) sawDetonate = true;
      for (const pr of world.projectiles) seenShrapnel.add(pr.id);
    }

    expect(sawDetonate).toBe(true);
    expect(seenShrapnel.size).toBeGreaterThanOrEqual(GRENADE_BANK_TOTAL_BALLS - 4);
    expect(totalGrenadeShotEvents).toBe(0);
  });

  it('tags wall splats with accurate SplatEvent.surface and roundtrips all 9 SplatSurface values in binary snapshots', () => {
    // Build synthetic map with distinct textured target walls along clear firing lanes
    const map = buildDynamicFixtureMap(
      [],
      [],
      [
        { mins: [-400, 180, 0], maxs: [-360, 240, 96], texture: 'pball/b_brl1' },      // barrel
        { mins: [-400, 280, 0], maxs: [-360, 340, 96], texture: 'pball/brick_w1' },    // brick
        { mins: [-400, -240, 0], maxs: [-360, -180, 96], texture: 'pball/metal_wall' }, // metal_thick
      ],
    );
    const world = new MatchWorld('lane_c_surf', 'LaneCSurf', map, 'ctf', {
      ruleset: 'q2_un_nerfed',
    });
    const shooter = world.addPlayer('h1', 'SurfaceTester', false, 1);
    world.switchMarker(shooter, 'carbine');
    shooter.barrel = 'steel';

    const shootWallAndGetSurface = (y: number): SplatSurface | undefined => {
      world.projectiles.length = 0;
      shooter.nextFireMs = 0;
      shooter.pmove.origin = [-520, y, 24.05];
      shooter.pmove.velocity = [0, 0, 0];
      world.applyHumanInput('h1', {
        seq: Math.round(y + 1000),
        dtMs: 16,
        forward: 0,
        right: 0,
        yaw: 0,
        pitch: 0,
        jump: false,
        crouch: false,
        fire: true,
      });
      for (let t = 0; t < 15; t++) {
        const { tickSplats } = world.step();
        const wallSplat = tickSplats.find((s) => !s.hitPlayerId);
        if (wallSplat) return wallSplat.surface;
      }
      return undefined;
    };

    expect(shootWallAndGetSurface(210)).toBe('barrel');
    expect(shootWallAndGetSurface(310)).toBe('brick');
    expect(shootWallAndGetSurface(-210)).toBe('metal_thick');

    // Also verify builtin_speedball's own crate ('wood_plank') at [-700, 340, 0]..[-540, 420, 68]
    world.projectiles.length = 0;
    shooter.nextFireMs = 0;
    shooter.pmove.origin = [-780, 380, 24.05];
    shooter.pmove.velocity = [0, 0, 0];
    world.applyHumanInput('h1', {
      seq: 5000,
      dtMs: 16,
      forward: 0,
      right: 0,
      yaw: 0,
      pitch: 0,
      jump: false,
      crouch: false,
      fire: true,
    });
    let crateSurface: SplatSurface | undefined;
    for (let t = 0; t < 15; t++) {
      const { tickSplats } = world.step();
      const ws = tickSplats.find((s) => !s.hitPlayerId);
      if (ws) {
        crateSurface = ws.surface;
        break;
      }
    }
    expect(crateSurface).toBe('wood_plank');

    // Binary snapshot roundtrip of ALL 9 SplatSurface enum values + undefined surface (player hit)
    const syntheticSplats: SplatEvent[] = [
      ...SPLAT_SURFACE_LIST.map((surface, i) => ({
        id: 1000 + i,
        origin: [10 * i, 20, 30] as Vec3,
        normal: [1, 0, 0] as Vec3,
        color: 'purple' as const,
        radius: 14,
        shooterId: 'h1',
        surface,
      })),
      {
        id: 2000,
        origin: [0, 0, 40],
        normal: [0, 0, 1],
        color: 'blue',
        radius: 16,
        hitPlayerId: 'h1',
        shooterId: 'h1',
      },
    ];

    const ctx = makeDecodeCtx(world);
    const dec = world.buildSnapshot([], []);
    const snap = world.buildSnapshot([world.getSummary(8)], syntheticSplats);
    const bin = encodeBinarySnapshot(snap, world.playerIdToSlot, true);
    decodeBinarySnapshot(bin, ctx, dec);

    expect(dec.splats.length).toBe(SPLAT_SURFACE_LIST.length + 1);
    for (let i = 0; i < SPLAT_SURFACE_LIST.length; i++) {
      expect(dec.splats[i].surface).toBe(SPLAT_SURFACE_LIST[i]);
    }
    expect(dec.splats[SPLAT_SURFACE_LIST.length].surface).toBeUndefined();
  });
});

describe('Round 6 Phase 2 — Client Plats, Smoke VFX, Net API & Preservation Guards', () => {
  const REPO_ROOT = path.resolve(import.meta.dirname, '..');

  it('extractFuncPlatModelIndices & buildBspSceneInstant isolate func_plat submodels cleanly on synthetic & real BSPs', () => {
    const platBox = makeSolidBox(999, [-660, 200, 120], [-540, 320, 136], 'pball/plat_unique_steel');
    const base = buildBuiltinSpeedballMap();
    const firstPlatFace = base.faces.length;

    const syntheticMap: BspMapData = {
      ...base,
      name: 'synthetic_plat_client',
      title: 'Synthetic Plat Client',
      faces: [...base.faces, ...platBox.faces],
      submodels: [
        {
          index: 0,
          mins: base.bounds.mins,
          maxs: base.bounds.maxs,
          origin: [0, 0, 0],
          headNode: 0,
          firstFace: 0,
          numFaces: base.faces.length,
        },
        {
          index: 1,
          mins: [-660, 200, 120],
          maxs: [-540, 320, 136],
          origin: [0, 0, 0],
          headNode: 0,
          firstFace: firstPlatFace,
          numFaces: platBox.faces.length,
        },
        {
          index: 2,
          mins: [-300, 200, 0],
          maxs: [-220, 280, 32],
          origin: [0, 0, 0],
          headNode: 0,
          firstFace: 0,
          numFaces: 0,
        },
        {
          index: 3,
          mins: [200, 200, 96],
          maxs: [320, 320, 112],
          origin: [0, 0, 0],
          headNode: 0,
          firstFace: 0,
          numFaces: 0,
        },
        {
          index: 4,
          mins: [400, 200, 0],
          maxs: [460, 260, 64],
          origin: [0, 0, 0],
          headNode: 0,
          firstFace: 0,
          numFaces: 0,
        },
      ],
      entities: [
        ...base.entities,
        { classname: 'worldspawn', modelIndex: 0, properties: {} },
        { classname: 'func_plat', modelIndex: 1, properties: { model: '*1', height: '120', speed: '200' } },
        { classname: 'trigger_push', modelIndex: 2, properties: { model: '*2', angle: '-1', speed: '75' } },
        { classname: 'func_plat', properties: { model: '*3', height: '96' } },
        { classname: 'func_wall', modelIndex: 4, properties: { model: '*4' } },
        { classname: 'func_plat', modelIndex: 0, properties: { model: '*0' } },
        { classname: 'func_plat', modelIndex: 99, properties: { model: '*99' } },
      ],
    };

    const indices = extractFuncPlatModelIndices(syntheticMap);
    expect([...indices].sort((a, b) => a - b)).toEqual([1, 3]);
    expect(indices.has(0)).toBe(false);
    expect(indices.has(2)).toBe(false);
    expect(indices.has(4)).toBe(false);
    expect(indices.has(99)).toBe(false);

    // Verify moving plat separation & updatePlats zero-alloc transform sync in Node
    const mockLoader = {
      getStreamingMaterial: () => ({
        material: new THREE.MeshStandardNodeMaterial(),
        texWidth: 64,
        texHeight: 64,
        streamingDone: Promise.resolve(),
      }),
    } as unknown as PballAssetLoader;

    const built = buildBspSceneInstant(syntheticMap, mockLoader, {});
    expect(built.platMeshes.size).toBe(2);
    const plat1 = built.platMeshes.get(1)!;
    expect(plat1).toBeDefined();
    expect(plat1.name).toBe('func_plat_1');
    expect(plat1.matrixAutoUpdate).toBe(true);
    // Initialized at Q2 default bottom offset (-height * Q2_TO_M)
    expect(plat1.position.y).toBeCloseTo(-120 * Q2_TO_M, 5);
    // Static worldspawn meshes MUST NOT contain the plat's faces (no frozen top-position ghost!)
    const staticMeshNames = built.group.children
      .filter((c) => c.userData.dp3StaticBsp)
      .map((c) => c.name);
    expect(staticMeshNames).not.toContain('pball/plat_unique_steel');
    expect(plat1.children.some((c) => c.name === 'pball/plat_unique_steel')).toBe(true);

    // updatePlats smoothly updates Y offset and safely no-ops on undefined/empty
    built.updatePlats(undefined);
    expect(plat1.position.y).toBeCloseTo(-120 * Q2_TO_M, 5);
    built.updatePlats([
      {
        id: 'plat_1',
        modelIndex: 1,
        state: 'up',
        zOffset: -48,
        mins: [-660, 200, 72],
        maxs: [-540, 320, 88],
        origin: [0, 0, -48],
      },
    ]);
    expect(plat1.position.y).toBeCloseTo(-48 * Q2_TO_M, 5);

    // Real BSP check on concrete.bsp when present locally
    const concretePath = `${LOCAL_PBALL_DIR}/maps/concrete.bsp`;
    if (fs.existsSync(concretePath)) {
      const concrete = parseBsp(new Uint8Array(fs.readFileSync(concretePath)), 'concrete');
      const realIndices = extractFuncPlatModelIndices(concrete);
      expect(realIndices.size).toBeGreaterThan(0);
      expect(realIndices.has(0)).toBe(false);
      for (const mIdx of realIndices) {
        expect(mIdx).toBeGreaterThan(0);
        expect(
          concrete.entities.some(
            (e) =>
              e.classname.toLowerCase() === 'func_plat' &&
              (e.modelIndex === mIdx || e.properties?.model === `*${mIdx}`),
          ),
        ).toBe(true);
      }
    }
  });

  it('computeSmokeCloudAlpha fades in over first 500ms, holds 1.0 in middle, and fades out smoothly over final 2000ms', () => {
    const totalMs = 9000;

    // Clamped boundaries & invalid inputs
    expect(computeSmokeCloudAlpha(0, totalMs)).toBe(0);
    expect(computeSmokeCloudAlpha(-250, totalMs)).toBe(0);
    expect(computeSmokeCloudAlpha(totalMs, totalMs)).toBe(0);
    expect(computeSmokeCloudAlpha(totalMs + 500, totalMs)).toBe(0);
    expect(computeSmokeCloudAlpha(4000, 0)).toBe(0);
    expect(computeSmokeCloudAlpha(4000, -100)).toBe(0);
    expect(computeSmokeCloudAlpha(Number.NaN, totalMs)).toBe(0);
    expect(computeSmokeCloudAlpha(4000, Number.POSITIVE_INFINITY)).toBe(0);

    // Smooth monotonic fade-in across first 500ms (elapsed 0..500ms)
    let prevIn = 0;
    for (let elapsed = 0; elapsed <= 500; elapsed += 50) {
      const alpha = computeSmokeCloudAlpha(totalMs - elapsed, totalMs);
      expect(alpha).toBeGreaterThanOrEqual(prevIn);
      expect(alpha).toBeGreaterThanOrEqual(0);
      expect(alpha).toBeLessThanOrEqual(1);
      prevIn = alpha;
    }
    expect(computeSmokeCloudAlpha(totalMs - 100, totalMs)).toBeGreaterThan(0);
    expect(computeSmokeCloudAlpha(totalMs - 100, totalMs)).toBeLessThan(0.2);
    expect(computeSmokeCloudAlpha(totalMs - 250, totalMs)).toBeCloseTo(0.5, 4);
    expect(computeSmokeCloudAlpha(totalMs - 400, totalMs)).toBeGreaterThan(0.8);
    expect(computeSmokeCloudAlpha(totalMs - 400, totalMs)).toBeLessThan(1);

    // Steady full-opacity 1.0 plateau in the middle [elapsed >= 500ms, remaining >= 2000ms]
    for (const rem of [8500, 7000, 5000, 3000, 2000]) {
      expect(computeSmokeCloudAlpha(rem, totalMs)).toBe(1);
    }

    // Smooth monotonic fade-out across final 2000ms
    let prevOut = 1;
    for (let rem = 2000; rem >= 0; rem -= 200) {
      const alpha = computeSmokeCloudAlpha(rem, totalMs);
      expect(alpha).toBeLessThanOrEqual(prevOut);
      expect(alpha).toBeGreaterThanOrEqual(0);
      expect(alpha).toBeLessThanOrEqual(1);
      prevOut = alpha;
    }
    expect(computeSmokeCloudAlpha(1500, totalMs)).toBeGreaterThan(0.75);
    expect(computeSmokeCloudAlpha(1500, totalMs)).toBeLessThan(1);
    expect(computeSmokeCloudAlpha(1000, totalMs)).toBeCloseTo(0.5, 4);
    expect(computeSmokeCloudAlpha(500, totalMs)).toBeGreaterThan(0);
    expect(computeSmokeCloudAlpha(500, totalMs)).toBeLessThan(0.25);
  });

  it('Dp3NetClient exposes Round 6 voting & spectator APIs while preserving existing listeners and getVoteState sync', () => {
    const onOpen = vi.fn();
    const onClose = vi.fn();
    const onMessage = vi.fn();
    const onSnapshot = vi.fn();
    const client = new Dp3NetClient({ onOpen, onClose, onMessage, onSnapshot });

    expect(typeof client.castVote).toBe('function');
    expect(typeof client.callVote).toBe('function');
    expect(typeof client.voteYesNo).toBe('function');
    expect(typeof client.cycleSpectate).toBe('function');
    expect(typeof client.setSpectateMode).toBe('function');
    expect(typeof client.getVoteState).toBe('function');
    expect(client.getVoteState()).toBeNull();

    // Verify all Round 6 wire payloads via send() spy
    const sendSpy = vi.spyOn(client, 'send').mockImplementation(() => {});
    client.castVote('blitz');
    client.castVote(2);
    client.castVote({ mapName: 'pbcup', candidateIndex: 0 });
    client.voteYesNo(true);
    client.voteYesNo(false);
    client.callVote('mode', 'instagib');
    client.cycleSpectate(1);
    client.cycleSpectate(-1);
    client.setSpectateMode('chase');
    client.setSpectateMode('free');

    expect(sendSpy.mock.calls.map(([msg]) => msg)).toEqual([
      { type: 'cast_vote', mapName: 'blitz' },
      { type: 'cast_vote', candidateIndex: 2 },
      { type: 'cast_vote', mapName: 'pbcup', candidateIndex: 0 },
      { type: 'cast_vote', accept: true },
      { type: 'cast_vote', accept: false },
      { type: 'callvote', kind: 'mode', value: 'instagib' },
      { type: 'spectate_cycle', dir: 1 },
      { type: 'spectate_cycle', dir: -1 },
      { type: 'spectate_mode', mode: 'chase' },
      { type: 'spectate_mode', mode: 'free' },
    ]);
    sendSpy.mockRestore();

    // Verify existing listeners (open/message/snapshot/close) & getVoteState() sync cleanly
    const origWindow = (globalThis as Record<string, unknown>).window;
    const origWebSocket = (globalThis as Record<string, unknown>).WebSocket;
    type FakeHandler = (ev: { data?: unknown }) => void;
    const wsHandlers = new Map<string, FakeHandler[]>();
    const sentFrames: unknown[] = [];

    class FakeWebSocket {
      static OPEN = 1;
      readyState = 1;
      binaryType = 'arraybuffer';
      constructor(public readonly url: string) {}
      addEventListener(type: string, fn: FakeHandler) {
        const list = wsHandlers.get(type) ?? [];
        list.push(fn);
        wsHandlers.set(type, list);
      }
      send(data: unknown) {
        sentFrames.push(data);
      }
    }

    const emitWs = (type: string, ev: { data?: unknown } = {}) => {
      for (const fn of wsHandlers.get(type) ?? []) fn(ev);
    };

    try {
      (globalThis as Record<string, unknown>).window = {
        location: { protocol: 'http:', host: '127.0.0.1:3000' },
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: () => 2,
        clearTimeout: () => {},
      };
      (globalThis as Record<string, unknown>).WebSocket = FakeWebSocket;

      client.connect();
      emitWs('open');
      expect(onOpen).toHaveBeenCalledTimes(1);

      const sampleVote = {
        kind: 'intermission' as const,
        reason: 'Next Map Vote',
        endsAtMs: 25_000,
        candidates: [
          { mapName: 'blitz', title: 'Blitz', votes: 1 },
          { mapName: 'pbcup', title: 'PB Cup', votes: 0 },
        ],
        votesByPlayer: { h1: 0 },
      };

      emitWs('message', {
        data: JSON.stringify({
          type: 'meta',
          roomId: 'room-1',
          mapName: 'builtin_speedball',
          mapTitle: 'Speedball',
          mode: 'duel',
          teamColors: { 1: 'purple', 2: 'blue' },
          flagIds: [],
          platIds: [{ id: 'plat_1', modelIndex: 1 }],
          roster: [],
          kills: [],
          announcements: [],
          rooms: [],
          matchOver: true,
          voteState: sampleVote,
        }),
      });
      expect(onMessage).toHaveBeenCalledTimes(1);
      expect(client.getVoteState()).toEqual(sampleVote);

      emitWs('message', {
        data: JSON.stringify({
          type: 'snapshot',
          snapshot: {
            tick: 1,
            serverTimeMs: 100,
            roomId: 'room-1',
            mapName: 'builtin_speedball',
            mapTitle: 'Speedball',
            mode: 'duel',
            roundNumber: 1,
            roundState: 'intermission',
            roundTimerMs: 0,
            scores: { 1: 5, 2: 2 },
            teamColors: { 1: 'purple', 2: 'blue' },
            players: [],
            projectiles: [],
            flags: [],
            splats: [],
            grenadeEvents: [],
            kills: [],
            announcements: [],
            rooms: [],
            matchOver: true,
            voteState: sampleVote,
          },
        }),
      });
      expect(onSnapshot).toHaveBeenCalledTimes(1);
      expect(onMessage).toHaveBeenCalledTimes(2);
      expect(client.getVoteState()).toEqual(sampleVote);

      client.castVote('blitz');
      expect(sentFrames.some((f) => typeof f === 'string' && f.includes('"type":"cast_vote"') && f.includes('"blitz"'))).toBe(
        true,
      );

      emitWs('close');
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(client.getVoteState()).toBeNull();
    } finally {
      if (origWindow === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = origWindow;
      if (origWebSocket === undefined) delete (globalThis as Record<string, unknown>).WebSocket;
      else (globalThis as Record<string, unknown>).WebSocket = origWebSocket;
    }
  });

  it('preserves Codex audio, all Round 5 visual hooks, and enforces Round 6 Phase 2 source contracts across main.ts, index.html, paintVfx.ts & bspMesh.ts', () => {
    const mainSrc = fs.readFileSync(path.join(REPO_ROOT, 'apps/client/src/main.ts'), 'utf8');
    const htmlSrc = fs.readFileSync(path.join(REPO_ROOT, 'apps/client/index.html'), 'utf8');
    const paintVfxSrc = fs.readFileSync(path.join(REPO_ROOT, 'apps/client/src/render/paintVfx.ts'), 'utf8');
    const bspMeshSrc = fs.readFileSync(path.join(REPO_ROOT, 'apps/client/src/render/bspMesh.ts'), 'utf8');
    const modelsSrc = fs.readFileSync(path.join(REPO_ROOT, 'apps/client/src/render/models.ts'), 'utf8');

    // 1. main.ts preserves Codex audio hooks + ALL Round 5 visual hooks
    for (const token of [
      'playBallistics',
      'sp.surface',
      'cameraJuice',
      'lobbyDirector',
      'objectiveHud',
      'captureStudio',
      'visorOptics',
      'worldPickups',
      'syncVisualQualityPresets',
      'updateHopper',
    ]) {
      expect(mainSrc, `main.ts must preserve "${token}"`).toContain(token);
    }
    // LiveHopper is encapsulated inside FirstPersonMarkerRig (render/models.ts) and driven by main.ts updateHopper
    expect(modelsSrc, 'models.ts must preserve liveHopper wiring').toContain('liveHopper');

    // 2. main.ts wires ALL Round 6 Phase 2 hooks
    for (const token of [
      'updatePlats',
      'updateSmokeClouds',
      'spawnSmokeDeployBurst',
      'throwSmoke',
      'cycleSpectate',
      'setSpectateMode',
      'castVote',
      'voteYesNo',
    ]) {
      expect(mainSrc, `main.ts must wire Round 6 hook "${token}"`).toContain(token);
    }

    // 3. index.html contains all required Round 6 Phase 2 HUD elements & mode buttons
    for (const token of [
      'id="spectate-banner"',
      'id="smoke-val"',
      'id="intermission-vote-overlay"',
      'id="callvote-banner"',
      'data-mode="duel"',
      'data-mode="instagib"',
    ]) {
      expect(htmlSrc, `index.html must contain ${token}`).toContain(token);
    }

    // 4. paintVfx.ts & bspMesh.ts contracts + zero InstancedMesh guardrail
    expect(paintVfxSrc).toContain('export function computeSmokeCloudAlpha');
    expect(paintVfxSrc).toContain('updateSmokeClouds(');
    expect(paintVfxSrc).toContain('spawnSmokeDeployBurst(');
    expect(paintVfxSrc).toContain('ClippedPaintDecalLayer');
    expect(paintVfxSrc).not.toMatch(/\bnew\s+(?:THREE\.)?InstancedMesh\b/);

    expect(bspMeshSrc).toContain('export function extractFuncPlatModelIndices');
    expect(bspMeshSrc).toContain('platMeshes: Map<number, THREE.Group>');
    expect(bspMeshSrc).toContain('updatePlats(');
    expect(bspMeshSrc).toContain('export async function buildBspSceneGroup');
    expect(bspMeshSrc).toContain('actorIrradiance');
  });
});
