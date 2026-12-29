import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  BspBaseZone,
  BspBrush,
  BspBrushSide,
  BspCollider,
  BspDoorEntity,
  BspEntity,
  BspFlagPoint,
  BspMapData,
  BspSpawnPoint,
  CONTENTS_SOLID,
  MASK_PLAYERSOLID,
  MASK_SHOT,
  Vec3,
  buildBuiltinSpeedballMap,
} from '../packages/bsp/src/index.js';
import {
  DUCK_EYE_Z,
  DUEL_INTERMISSION_MS,
  MatchWorld,
  OP_BINARY_INPUT,
  PHYSICS_PRESETS,
  PLAYER_DUCK_MAXS,
  PLAYER_MINS,
  PLAYER_STAND_MAXS,
  PM_CROUCHSLIDE_STOPSPEED,
  PM_MAXSPEED,
  PM_STEPSIZE,
  PONG_ORB_RADIUS,
  PlatColliderBox,
  PmoveState,
  SIM_DT,
  SIM_TICK_RATE,
  STAND_EYE_Z,
  ServerMessage,
  stepPmove,
} from '../packages/sim/src/index.js';
import { SCRIM_IDLE_REAP_MS } from '../apps/server/src/roomManager.js';
import { createDp3Server } from '../apps/server/src/index.js';

function makeBoxBrush(index: number, mins: Vec3, maxs: Vec3): BspBrush {
  const [x0, y0, z0] = mins;
  const [x1, y1, z1] = maxs;
  const sides: BspBrushSide[] = [
    { plane: { normal: [1, 0, 0], dist: x1, type: 0 }, surfaceFlags: 0 },
    { plane: { normal: [-1, 0, 0], dist: -x0, type: 0 }, surfaceFlags: 0 },
    { plane: { normal: [0, 1, 0], dist: y1, type: 1 }, surfaceFlags: 0 },
    { plane: { normal: [0, -1, 0], dist: -y0, type: 1 }, surfaceFlags: 0 },
    { plane: { normal: [0, 0, 1], dist: z1, type: 2 }, surfaceFlags: 0 },
    { plane: { normal: [0, 0, -1], dist: -z0, type: 2 }, surfaceFlags: 0 },
  ];
  return {
    index,
    contents: CONTENTS_SOLID,
    sides,
    mins: [x0, y0, z0],
    maxs: [x1, y1, z1],
  };
}

/**
 * Builds an angled 60° bunker-lip wall brush in XY:
 * The west-facing angled plane passes through (pivotX, pivotY) with outward normal
 * `[-cos(30°), -sin(30°), 0]` (a 60° angled lip deflecting +X movement smoothly along +X/-Y).
 */
function makeAngledBunkerBrush(
  index: number,
  mins: Vec3,
  maxs: Vec3,
  nx: number,
  ny: number,
  pivotX: number,
  pivotY: number,
): BspBrush {
  const len = Math.hypot(nx, ny);
  const ux = nx / len;
  const uy = ny / len;
  const planeDist = ux * pivotX + uy * pivotY;
  const box = makeBoxBrush(index, mins, maxs);
  box.sides.push({
    plane: { normal: [ux, uy, 0], dist: planeDist, type: 3 },
    surfaceFlags: 0,
  });
  return box;
}

function createPmoveState(origin: Vec3): PmoveState {
  return {
    origin: [origin[0], origin[1], origin[2]],
    velocity: [0, 0, 0],
    onGround: true,
    jumpHeld: false,
    ducked: false,
    rampSliding: false,
    crouchSliding: false,
    eyeHeight: STAND_EYE_Z,
  };
}

function buildSyntheticPmoveArena(): BspMapData {
  const base = buildBuiltinSpeedballMap();
  const brushes: BspBrush[] = [
    // Arena floor & perimeter walls
    makeBoxBrush(0, [-1280, -768, -64], [1280, 768, 0]),
    makeBoxBrush(1, [-1312, -768, 0], [-1280, 768, 320]),
    makeBoxBrush(2, [1280, -768, 0], [1312, 768, 320]),
    makeBoxBrush(3, [-1280, -800, 0], [1280, -768, 320]),
    makeBoxBrush(4, [-1280, 768, 0], [1280, 800, 320]),
    // 4-step staircase (12u per step <= 18u PM_STEPSIZE) along y in [-120, 120]
    makeBoxBrush(5, [100, -120, 0], [160, 120, 12]),
    makeBoxBrush(6, [160, -120, 0], [220, 120, 24]),
    makeBoxBrush(7, [220, -120, 0], [280, 120, 36]),
    makeBoxBrush(8, [280, -120, 0], [420, 120, 48]),
    // Angled 60° bunker lip at y in [200, 560], x in [40, 260]:
    // outward normal [-sin(60°), -cos(60°), 0] = [-0.866, -0.5, 0] -> deflects +X cleanly along +X/-Y
    makeAngledBunkerBrush(9, [40, 200, 0], [260, 560, 96], -0.5, -Math.sqrt(3) / 2, 100, 340),
    // Low BSP ceiling tunnel at y in [-480, -240], x in [-80, 120], z in [44, 72]
    // Clearance = 44u (> duck height 28u, < stand height 56u)
    makeBoxBrush(10, [-80, -480, 44], [120, -240, 72]),
  ];

  return {
    ...base,
    name: 'synthetic_pmove_w7',
    title: 'Synthetic Wave 7 Pmove Arena',
    brushes,
    faces: [],
    doors: [],
    breakables: [],
  };
}

function buildThinWallAndDoorMap(opts: {
  includeThinWall?: boolean;
  includeDoor?: boolean;
}): BspMapData {
  const base = buildBuiltinSpeedballMap();
  const brushes: BspBrush[] = base.brushes.slice(0, 5); // Floor + 4 perimeter walls
  if (opts.includeThinWall) {
    // 4u-thick solid partition at x in [-2, 2], y in [-120, 120], z in [0, 120]
    brushes.push(makeBoxBrush(5, [-2, -120, 0], [2, 120, 120]));
  }
  const doors: BspDoorEntity[] = opts.includeDoor
    ? [
        {
          id: 'door_mid',
          modelIndex: 1,
          mins: [-4, -120, 0],
          maxs: [4, 120, 120],
          origin: [0, 0, 60],
          moveDir: [0, 1, 0],
          travelDist: 260,
          speed: 260,
          lip: 8,
          waitMs: 3000,
          startOpen: false,
        },
      ]
    : [];

  return {
    ...base,
    name: 'synthetic_cover_w7',
    title: 'Synthetic Wave 7 Cover Arena',
    brushes,
    doors,
    breakables: [],
  };
}

function buildSynthetic4TeamMap(withHurtZone = false): BspMapData {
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
  const entities: BspEntity[] = withHurtZone
    ? [
        {
          classname: 'trigger_hurt',
          properties: { dmg: '100' },
          origin: [0, 260, 24],
        },
      ]
    : [];

  return {
    ...base,
    name: 'synthetic_4team_w7',
    title: 'Synthetic 4-Team Wave 7',
    activeTeamCount: 4,
    teamColors: { 1: 'red', 2: 'blue', 3: 'yellow', 4: 'purple' },
    spawns,
    flags,
    bases,
    entities,
  };
}

function buildOpenPongCourtMap(): BspMapData {
  const base = buildBuiltinSpeedballMap();
  return {
    ...base,
    name: 'synthetic_pong_w7',
    title: 'Synthetic Open Pong Court W7',
    brushes: base.brushes.slice(0, 5), // Floor + 4 perimeter walls [-1280..1280] x [-768..768]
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

function assertFlagInvariants(world: MatchWorld, label: string): void {
  const bMins = world.map.bounds.mins;
  const bMaxs = world.map.bounds.maxs;
  for (const fl of world.flags) {
    expect(fl.origin.every((n) => Number.isFinite(n)), `${label}: flag ${fl.id} finite`).toBe(true);
    expect(fl.origin[0], `${label}: flag ${fl.id} x >= min`).toBeGreaterThanOrEqual(bMins[0] - 64);
    expect(fl.origin[0], `${label}: flag ${fl.id} x <= max`).toBeLessThanOrEqual(bMaxs[0] + 64);
    expect(fl.origin[1], `${label}: flag ${fl.id} y >= min`).toBeGreaterThanOrEqual(bMins[1] - 64);
    expect(fl.origin[1], `${label}: flag ${fl.id} y <= max`).toBeLessThanOrEqual(bMaxs[1] + 64);
    expect(fl.origin[2], `${label}: flag ${fl.id} z >= min`).toBeGreaterThanOrEqual(bMins[2] - 64);

    if (fl.state === 'carried') {
      expect(fl.carrierId, `${label}: carried flag ${fl.id} has carrierId`).not.toBeNull();
      const carrier = world.players.get(fl.carrierId!);
      expect(carrier, `${label}: carrier exists for ${fl.id}`).toBeDefined();
      expect(carrier!.alive, `${label}: carrier alive`).toBe(true);
      expect(carrier!.isSpectator, `${label}: carrier not spectator`).toBe(false);
      expect(carrier!.carryingFlagId, `${label}: carrier carryingFlagId matches`).toBe(fl.id);
      if (fl.team !== 0) {
        expect(carrier!.team, `${label}: carrier never carries own team flag`).not.toBe(fl.team);
      }
    } else {
      expect(fl.carrierId, `${label}: non-carried flag ${fl.id} carrierId null`).toBeNull();
      if (fl.state === 'dropped') {
        const tr = world.collider.traceBox([-6, -6, -6], [6, 6, 6], fl.origin, fl.origin, MASK_SHOT);
        expect(tr.allsolid, `${label}: dropped flag ${fl.id} not allsolid`).toBe(false);
        expect(tr.startsolid, `${label}: dropped flag ${fl.id} not startsolid`).toBe(false);
      }
    }
  }

  for (const p of world.players.values()) {
    if (p.carryingFlagId !== null) {
      const fl = world.flags.find((f) => f.id === p.carryingFlagId);
      expect(fl, `${label}: player ${p.id} carryingFlagId exists`).toBeDefined();
      expect(fl!.state, `${label}: player ${p.id} flag state carried`).toBe('carried');
      expect(fl!.carrierId, `${label}: player ${p.id} flag carrierId matches`).toBe(p.id);
    }
  }
}

describe('Wave 7 #1 — pmove Stair, Bunker-Lip, Crouch-Slide, Low-Ceiling & Input Hardening', () => {
  it('steps cleanly up stairs, glides smoothly along angled bunker lips, and keeps stepDeltaZ === 0 on flat floors', () => {
    const map = buildSyntheticPmoveArena();
    const collider = new BspCollider(map);
    const cfg = PHYSICS_PRESETS.q2_plus_arena;

    // 1. Flat runway: stepDeltaZ MUST stay strictly 0 on every tick
    const flatState = createPmoveState([-900, 0, 24.05]);
    for (let t = 0; t < 80; t++) {
      stepPmove(
        collider,
        flatState,
        { forward: 1, right: 0, yaw: 0, pitch: 0, jump: false, crouch: false },
        SIM_DT,
        cfg,
      );
      expect(flatState.stepDeltaZ).toBe(0);
    }
    expect(flatState.origin[0]).toBeGreaterThan(-600);

    // 2. 4-step staircase (12u steps): climbs smoothly without snagging forward speed
    const stairState = createPmoveState([0, 0, 24.05]);
    const positiveSteps: number[] = [];
    let minClimbSpeed = Infinity;
    for (let t = 0; t < 95; t++) {
      stepPmove(
        collider,
        stairState,
        { forward: 1, right: 0, yaw: 0, pitch: 0, jump: false, crouch: false },
        SIM_DT,
        cfg,
      );
      if ((stairState.stepDeltaZ ?? 0) > 0) {
        positiveSteps.push(stairState.stepDeltaZ!);
        expect(stairState.stepDeltaZ!).toBeGreaterThan(0.5);
        expect(stairState.stepDeltaZ!).toBeLessThanOrEqual(PM_STEPSIZE);
      }
      if (t > 20 && stairState.origin[0] > 80 && stairState.origin[0] < 320) {
        minClimbSpeed = Math.min(minClimbSpeed, stairState.velocity[0]);
      }
    }
    expect(stairState.origin[0]).toBeGreaterThan(300);
    expect(stairState.origin[2]).toBeGreaterThanOrEqual(48 + 24 - 0.5);
    expect(positiveSteps.length).toBeGreaterThanOrEqual(4);
    expect(minClimbSpeed).toBeGreaterThan(220);

    // 3. Angled 60° bunker lip glide: preserves smooth tangential speed without snagging or reversing
    const lipState = createPmoveState([-60, 340, 24.05]);
    // Build full run speed toward angled bunker lip
    for (let t = 0; t < 24; t++) {
      stepPmove(
        collider,
        lipState,
        { forward: 1, right: 0, yaw: 0, pitch: 0, jump: false, crouch: false },
        SIM_DT,
        cfg,
      );
    }
    let sawContactGlide = false;
    let prevX = lipState.origin[0];
    for (let t = 0; t < 75; t++) {
      stepPmove(
        collider,
        lipState,
        { forward: 1, right: 0, yaw: 0, pitch: 0, jump: false, crouch: false },
        SIM_DT,
        cfg,
      );
      const spd2d = Math.hypot(lipState.velocity[0], lipState.velocity[1]);
      expect(Number.isFinite(spd2d)).toBe(true);
      // Once brushing the angled face (deflected southward along -Y while still advancing +X)
      if (lipState.velocity[1] < -20) {
        sawContactGlide = true;
        expect(spd2d).toBeGreaterThan(150);
        expect(lipState.origin[0]).toBeGreaterThanOrEqual(prevX - 0.01);
      }
      prevX = lipState.origin[0];
    }
    expect(sawContactGlide).toBe(true);
    expect(lipState.origin[0]).toBeGreaterThan(80);
    expect(lipState.origin[1]).toBeLessThan(320);
  });

  it('transitions smoothly into and out of crouch-slides from ground run and high-speed landings without hitch, bounce, or NaN', () => {
    const map = buildBuiltinSpeedballMap();
    const collider = new BspCollider(map);
    const cfg = PHYSICS_PRESETS.q2_plus_arena;

    // 1. Ground run -> crouch-slide -> smooth deceleration below PM_CROUCHSLIDE_STOPSPEED
    const state = createPmoveState([-900, 260, 24.05]);
    for (let t = 0; t < 30; t++) {
      stepPmove(
        collider,
        state,
        { forward: 1, right: 0, yaw: 0, pitch: 0, jump: false, crouch: false },
        SIM_DT,
        cfg,
      );
    }
    let prevSpd = Math.hypot(state.velocity[0], state.velocity[1]);
    expect(prevSpd).toBeGreaterThan(290);

    let enteredSlide = false;
    let exitedSlide = false;
    for (let t = 0; t < 160; t++) {
      stepPmove(
        collider,
        state,
        { forward: 1, right: 0, yaw: 0, pitch: 0, jump: false, crouch: true },
        SIM_DT,
        cfg,
      );
      const spd = Math.hypot(state.velocity[0], state.velocity[1]);
      expect(Number.isFinite(spd)).toBe(true);
      expect(state.onGround).toBe(true); // Zero false ground-loss bounce!
      expect(state.ducked).toBe(true);
      // No single-tick velocity hitch (smooth bounded deceleration)
      expect(prevSpd - spd).toBeLessThan(20);
      if (state.crouchSliding) enteredSlide = true;
      if (enteredSlide && !state.crouchSliding && spd <= PM_CROUCHSLIDE_STOPSPEED + 1) {
        exitedSlide = true;
        break;
      }
      prevSpd = spd;
    }
    expect(enteredSlide).toBe(true);
    expect(exitedSlide).toBe(true);

    // Releasing crouch stands back up cleanly with zero velocity spike
    stepPmove(
      collider,
      state,
      { forward: 1, right: 0, yaw: 0, pitch: 0, jump: false, crouch: false },
      SIM_DT,
      cfg,
    );
    expect(state.ducked).toBe(false);
    expect(state.crouchSliding).toBe(false);
    expect(state.eyeHeight).toBe(STAND_EYE_Z);

    // 2. High-speed landing into crouch-slide enters smoothly with zero 1-tick hitch or bounce
    const landState = createPmoveState([-600, 260, 26.5]);
    landState.onGround = false;
    landState.velocity = [340, 0, -45];
    let touchedDown = false;
    for (let t = 0; t < 15; t++) {
      stepPmove(
        collider,
        landState,
        { forward: 1, right: 0, yaw: 0, pitch: 0, jump: false, crouch: true },
        SIM_DT,
        cfg,
      );
      expect(landState.origin.every((n) => Number.isFinite(n))).toBe(true);
      expect(landState.velocity.every((n) => Number.isFinite(n))).toBe(true);
      if (landState.onGround && !touchedDown) {
        touchedDown = true;
        expect(landState.ducked).toBe(true);
        expect(landState.crouchSliding).toBe(true);
        expect(landState.velocity[0]).toBeGreaterThan(280);
      } else if (touchedDown) {
        expect(landState.onGround).toBe(true);
      }
    }
    expect(touchedDown).toBe(true);
  });

  it('keeps player safely ducked under BOTH low BSP ceiling AND low dynamic func_plat/door ceiling (0 startsolid), then uncrouches cleanly once clear', () => {
    const map = buildSyntheticPmoveArena();
    const collider = new BspCollider(map);
    const cfg = PHYSICS_PRESETS.q2_plus_arena;

    // 1. Low BSP ceiling (z = 44..72 at x in [-80, 120], y in [-480, -240])
    const bspState = createPmoveState([0, -360, 24.05]);
    bspState.ducked = true;
    bspState.eyeHeight = DUCK_EYE_Z;
    // Release crouch while directly underneath low BSP ceiling
    for (let t = 0; t < 16; t++) {
      stepPmove(
        collider,
        bspState,
        { forward: 0, right: 0, yaw: 0, pitch: 0, jump: false, crouch: false },
        SIM_DT,
        cfg,
      );
      expect(bspState.ducked).toBe(true);
      expect(bspState.eyeHeight).toBe(DUCK_EYE_Z);
      const tr = collider.traceBox(
        PLAYER_MINS,
        PLAYER_DUCK_MAXS,
        bspState.origin,
        bspState.origin,
        MASK_PLAYERSOLID,
      );
      expect(tr.startsolid).toBe(false);
      expect(tr.allsolid).toBe(false);
    }

    // Crawl out past x > 140 while holding forward with crouch=false -> uncrouches cleanly once clear!
    for (let t = 0; t < 160 && bspState.origin[0] < 150; t++) {
      stepPmove(
        collider,
        bspState,
        { forward: 1, right: 0, yaw: 0, pitch: 0, jump: false, crouch: false },
        SIM_DT,
        cfg,
      );
    }
    expect(bspState.origin[0]).toBeGreaterThanOrEqual(150);
    expect(bspState.ducked).toBe(false);
    expect(bspState.eyeHeight).toBe(STAND_EYE_Z);
    const postBspTr = collider.traceBox(
      PLAYER_MINS,
      PLAYER_STAND_MAXS,
      bspState.origin,
      bspState.origin,
      MASK_PLAYERSOLID,
    );
    expect(postBspTr.startsolid).toBe(false);
    expect(postBspTr.allsolid).toBe(false);

    // 2. Low dynamic func_plat / door ceiling (both clearly low z=44 AND flush-tangent z=56.05!)
    for (const ceilingZ of [44, 56.05]) {
      const lowPlat: PlatColliderBox = {
        id: 'plat_low_roof',
        mins: [-80, -80, ceilingZ],
        maxs: [80, 80, ceilingZ + 28],
        velocityZ: 0,
      };
      const dynState = createPmoveState([-600, 0, 24.05]);
      // Shift plat over player at x=-600, y=0
      lowPlat.mins = [-680, -80, ceilingZ];
      lowPlat.maxs = [-520, 80, ceilingZ + 28];
      dynState.ducked = true;
      dynState.eyeHeight = DUCK_EYE_Z;

      for (let t = 0; t < 16; t++) {
        stepPmove(
          collider,
          dynState,
          { forward: 0, right: 0, yaw: 0, pitch: 0, jump: false, crouch: false },
          SIM_DT,
          cfg,
          [lowPlat],
        );
        expect(dynState.ducked, `stays ducked under dynamic ceiling z=${ceilingZ}`).toBe(true);
        expect(dynState.eyeHeight).toBe(DUCK_EYE_Z);
        expect(dynState.origin[2] + PLAYER_DUCK_MAXS[2]).toBeLessThan(ceilingZ);
      }

      // Raise/clear dynamic ceiling -> uncrouches cleanly on next tick with 0 startsolid!
      stepPmove(
        collider,
        dynState,
        { forward: 0, right: 0, yaw: 0, pitch: 0, jump: false, crouch: false },
        SIM_DT,
        cfg,
        [],
      );
      expect(dynState.ducked, `uncrouches after dynamic ceiling z=${ceilingZ} clears`).toBe(false);
      expect(dynState.eyeHeight).toBe(STAND_EYE_Z);
    }
  });

  it('preserves Verlet jump height (~45.55u), sv_airaccelerate 0 strafe speed, and handles dtSec<=0 / NaN inputs with 0 NaN', () => {
    const map = buildBuiltinSpeedballMap();
    const collider = new BspCollider(map);
    const cfg = PHYSICS_PRESETS.q2_plus_arena;

    // 1. Half-Gravity Verlet single-jump apex (~45.55u at 64Hz)
    const jumpState = createPmoveState([-700, 260, 24.5]);
    for (let i = 0; i < 8; i++) {
      stepPmove(
        collider,
        jumpState,
        { forward: 0, right: 0, yaw: 0, pitch: 0, jump: false, crouch: false },
        SIM_DT,
        cfg,
      );
    }
    const startZ = jumpState.origin[2];
    let maxZ = startZ;
    for (let i = 0; i < 64; i++) {
      stepPmove(
        collider,
        jumpState,
        { forward: 0, right: 0, yaw: 0, pitch: 0, jump: i === 0, crouch: false },
        SIM_DT,
        cfg,
      );
      if (jumpState.origin[2] > maxZ) maxZ = jumpState.origin[2];
    }
    expect(Math.abs(maxZ - startZ - 45.55)).toBeLessThanOrEqual(0.2);

    // 2. sv_airaccelerate 0 (airAccelMode='q2', airAccel=1.0) 45° strafe chain accelerates past 380 u/s
    expect(cfg.airAccelMode).toBe('q2');
    expect(cfg.airAccel).toBe(1.0);
    const strafeState = createPmoveState([-1020, 260, 24.05]);
    for (let i = 0; i < 32; i++) {
      stepPmove(
        collider,
        strafeState,
        { forward: 1, right: 0, yaw: 0, pitch: 0, jump: false, crouch: false },
        SIM_DT,
        cfg,
      );
    }
    let peakSpeed = Math.hypot(strafeState.velocity[0], strafeState.velocity[1]);
    let strafeSign: 1 | -1 = 1;
    let wasOnGround = strafeState.onGround;
    for (let t = 0; t < 220; t++) {
      if (strafeState.onGround && !wasOnGround) strafeSign = strafeSign === 1 ? -1 : 1;
      wasOnGround = strafeState.onGround;
      const spd = Math.hypot(strafeState.velocity[0], strafeState.velocity[1]);
      const velAngle = spd > 1 ? Math.atan2(strafeState.velocity[1], strafeState.velocity[0]) : 0;
      const optAngle = Math.acos(
        Math.min(0.999, (PM_MAXSPEED - PM_MAXSPEED * SIM_DT) / Math.max(PM_MAXSPEED, spd)),
      );
      const yaw =
        strafeSign === 1 ? velAngle + optAngle - Math.PI / 4 : velAngle - optAngle + Math.PI / 4;
      stepPmove(
        collider,
        strafeState,
        {
          forward: 1,
          right: strafeSign === 1 ? -1 : 1,
          yaw,
          pitch: 0,
          jump: strafeState.onGround && !strafeState.jumpHeld,
          crouch: false,
        },
        SIM_DT,
        cfg,
      );
      peakSpeed = Math.max(peakSpeed, Math.hypot(strafeState.velocity[0], strafeState.velocity[1]));
    }
    expect(peakSpeed).toBeGreaterThan(380);

    // 3. dtSec = 0 / negative / NaN / Infinity and NaN inputs produce 0 NaN!
    const fuzzState = createPmoveState([-600, 260, 24.05]);
    const badDts = [0, -0.016, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
    for (const dt of badDts) {
      stepPmove(
        collider,
        fuzzState,
        {
          forward: Number.NaN,
          right: Number.POSITIVE_INFINITY,
          yaw: Number.NEGATIVE_INFINITY,
          pitch: Number.NaN,
          jump: true,
          crouch: true,
        },
        dt,
        cfg,
      );
      expect(fuzzState.origin.every((n) => Number.isFinite(n))).toBe(true);
      expect(fuzzState.velocity.every((n) => Number.isFinite(n))).toBe(true);
      expect(Number.isFinite(fuzzState.eyeHeight)).toBe(true);
    }

    // Valid dt with all-NaN input + NaN-corrupted state recovers cleanly to finite values
    fuzzState.origin = [Number.NaN, Number.POSITIVE_INFINITY, Number.NaN];
    fuzzState.velocity = [Number.NaN, Number.NEGATIVE_INFINITY, Number.NaN];
    fuzzState.eyeHeight = Number.NaN;
    stepPmove(
      collider,
      fuzzState,
      {
        forward: Number.NaN,
        right: Number.NaN,
        yaw: Number.NaN,
        pitch: Number.NaN,
        jump: true,
        crouch: false,
      },
      SIM_DT,
      cfg,
    );
    expect(fuzzState.origin.every((n) => Number.isFinite(n))).toBe(true);
    expect(fuzzState.velocity.every((n) => Number.isFinite(n))).toBe(true);
    expect(Number.isFinite(fuzzState.eyeHeight)).toBe(true);
  });
});

describe('Wave 7 #2 — Simultaneous Same-Tick Elim Trades & Cover-Peeking Edge Traces', () => {
  it('registers clean simultaneous same-tick double elimination trades in CTF, TDM, Elim, and Duel (with clean 0-survivor draw round reset)', () => {
    const map = buildBuiltinSpeedballMap();

    const setupSymmetricTrade = (mode: 'ctf' | 'tdm' | 'elim' | 'duel') => {
      const world = new MatchWorld(`trade_${mode}`, `Trade_${mode}`, map, mode, {
        ruleset: 'q2_un_nerfed',
        lagCompMode: 'off',
      });
      const p1 = world.addPlayer('p1', 'Alpha', false, 1);
      const p2 = world.addPlayer('p2', 'Bravo', false, 2);
      world.switchMarker(p1, 'carbine');
      world.switchMarker(p2, 'carbine');
      p1.barrel = 'steel';
      p2.barrel = 'steel';
      p1.pmove.origin = [-220, 260, 24.05];
      p1.pmove.velocity = [0, 0, 0];
      p2.pmove.origin = [-20, 260, 24.05];
      p2.pmove.velocity = [0, 0, 0];

      // Fire BOTH head-on on the exact same tick so both paintballs arrive on the exact same tick!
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
      world.applyHumanInput('p2', {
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

      let tradeTick = -1;
      for (let t = 1; t <= 20; t++) {
        const { tickSplats } = world.step();
        if (t === 1) {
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
          world.applyHumanInput('p2', {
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
        }
        const hitP1 = tickSplats.some((s) => s.hitPlayerId === 'p1');
        const hitP2 = tickSplats.some((s) => s.hitPlayerId === 'p2');
        if (hitP1 || hitP2) {
          expect(hitP1, `${mode} tick ${t}: p1 hit on same tick`).toBe(true);
          expect(hitP2, `${mode} tick ${t}: p2 hit on same tick`).toBe(true);
          tradeTick = t;
          break;
        }
      }
      expect(tradeTick, `${mode} simultaneous trade occurred`).toBeGreaterThan(0);
      expect(p1.alive, `${mode} p1 eliminated`).toBe(false);
      expect(p2.alive, `${mode} p2 eliminated`).toBe(false);
      expect(p1.kills, `${mode} p1 credited kill`).toBe(1);
      expect(p2.kills, `${mode} p2 credited kill`).toBe(1);
      return { world, p1, p2 };
    };

    // 1. CTF & TDM trades
    setupSymmetricTrade('ctf');
    const tdm = setupSymmetricTrade('tdm');
    expect(tdm.world.scores[1]).toBe(1);
    expect(tdm.world.scores[2]).toBe(1);

    // 2. Elim & Duel trades -> 0-survivor draw round resets cleanly instead of stalling!
    for (const mode of ['elim', 'duel'] as const) {
      const { world, p1, p2 } = setupSymmetricTrade(mode);
      expect(world.roundState, `${mode} enters intermission`).toBe('intermission');
      expect(world.scores[1], `${mode} draw keeps team 1 score 0`).toBe(0);
      expect(world.scores[2], `${mode} draw keeps team 2 score 0`).toBe(0);
      expect(world.projectiles.length, `${mode} clears projectiles`).toBe(0);
      expect(
        world
          .buildMetaMessage([])
          .announcements.some((a) => a.text.includes('ROUND DRAW — DOUBLE ELIMINATION!')),
        `${mode} announces double-elim draw`,
      ).toBe(true);

      // Step past intermission -> Round 2 starts cleanly with BOTH players alive!
      const intermMs = mode === 'duel' ? DUEL_INTERMISSION_MS : world.getRuleset().elimIntermissionMs;
      const intermTicks = Math.ceil(((intermMs + 200) / 1000) * SIM_TICK_RATE);
      for (let t = 0; t < intermTicks && world.roundState === 'intermission'; t++) {
        world.step();
      }
      expect(world.roundState, `${mode} resumes active round`).toBe('active');
      expect(world.roundNumber, `${mode} advances to round 2`).toBe(2);
      expect(p1.alive, `${mode} p1 respawns for round 2`).toBe(true);
      expect(p2.alive, `${mode} p2 respawns for round 2`).toBe(true);
    }
  });

  it('prevents ghost hits through BOTH a thin 4u BSP wall AND a closed sliding func_door', () => {
    // 1. Thin 4u BSP wall (x in [-2, 2], y in [-120, 120], z in [0, 120])
    {
      const wallMap = buildThinWallAndDoorMap({ includeThinWall: true });
      const world = new MatchWorld('cover_wall', 'CoverWall', wallMap, 'ctf', {
        ruleset: 'q2_un_nerfed',
        lagCompMode: 'off',
      });
      const shooter = world.addPlayer('s1', 'Peeker', false, 1);
      const target = world.addPlayer('t1', 'BehindThinWall', false, 2);
      world.switchMarker(shooter, 'carbine');
      shooter.barrel = 'steel';

      // Pressed tightly on opposite sides of the 4u wall (muzzle +18u & 6u ball radius would bleed through if unguarded!)
      shooter.pmove.origin = [-19, 0, 24.05];
      shooter.pmove.velocity = [0, 0, 0];
      target.pmove.origin = [19, 0, 24.05];
      target.pmove.velocity = [0, 0, 0];

      world.applyHumanInput('s1', {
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

      let hits = 0;
      let wallSplats = 0;
      for (let t = 0; t < 16; t++) {
        const { tickSplats } = world.step();
        for (const sp of tickSplats) {
          if (sp.hitPlayerId === 't1') hits++;
          if (!sp.hitPlayerId && sp.shooterId === 's1') {
            wallSplats++;
            expect(sp.origin[0]).toBeLessThanOrEqual(0.5);
          }
        }
      }
      expect(hits).toBe(0);
      expect(wallSplats).toBeGreaterThanOrEqual(1);
      expect(target.alive).toBe(true);

      // Positive control: clear the wall edge at y=145 -> shot hits cleanly!
      shooter.pmove.origin = [-60, 145, 24.05];
      target.pmove.origin = [60, 145, 24.05];
      shooter.nextFireMs = 0;
      let clearHit = false;
      for (let t = 0; t < 16 && !clearHit; t++) {
        if (world.step().tickSplats.some((s) => s.hitPlayerId === 't1')) clearHit = true;
      }
      expect(clearHit).toBe(true);
      expect(target.alive).toBe(false);
    }

    // 2. Closed sliding func_door (mins: [-4,-120,0], maxs: [4,120,120], startOpen: false)
    {
      const doorMap = buildThinWallAndDoorMap({ includeDoor: true });
      const world = new MatchWorld('cover_door', 'CoverDoor', doorMap, 'ctf', {
        ruleset: 'q2_un_nerfed',
        lagCompMode: 'off',
      });
      const shooter = world.addPlayer('s1', 'DoorShooter', false, 1);
      const target = world.addPlayer('t1', 'BehindDoor', false, 2);
      world.switchMarker(shooter, 'carbine');
      shooter.barrel = 'steel';

      // Subcase A: mid-range outside 56u proximity trigger -> door stays 100% closed, blocks all shots!
      shooter.pmove.origin = [-140, 0, 24.05];
      shooter.pmove.velocity = [0, 0, 0];
      target.pmove.origin = [140, 0, 24.05];
      target.pmove.velocity = [0, 0, 0];

      world.applyHumanInput('s1', {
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

      let doorBlockedSplats = 0;
      let ghostHits = 0;
      for (let t = 0; t < 20; t++) {
        const { tickSplats } = world.step();
        const doorSnap = world.dynamics.getDoorSnapshots()[0];
        expect(doorSnap.state).toBe('closed');
        for (const sp of tickSplats) {
          if (sp.hitPlayerId === 't1') ghostHits++;
          if (!sp.hitPlayerId && sp.shooterId === 's1') {
            doorBlockedSplats++;
            expect(sp.origin[0]).toBeLessThanOrEqual(0.5);
          }
        }
      }
      expect(ghostHits).toBe(0);
      expect(doorBlockedSplats).toBeGreaterThanOrEqual(1);
      expect(target.alive).toBe(true);

      // Subcase B: pressed right up against closed door on firing tick -> muzzle guard blocks ghost hit!
      shooter.pmove.origin = [-22, 0, 24.05];
      target.pmove.origin = [22, 0, 24.05];
      shooter.nextFireMs = 0;
      const closeTick = world.step();
      expect(closeTick.tickSplats.some((s) => s.hitPlayerId === 't1')).toBe(false);
      expect(target.alive).toBe(true);

      // Positive control: let proximity trigger slide door fully open -> firing down same line hits cleanly!
      world.applyHumanInput('s1', {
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
      for (let t = 0; t < 80; t++) {
        shooter.pmove.origin = [-40, 0, 24.05];
        target.pmove.origin = [140, 0, 24.05];
        world.step();
        if (world.dynamics.getDoorSnapshots()[0].state === 'open') break;
      }
      expect(world.dynamics.getDoorSnapshots()[0].state).toBe('open');

      shooter.pmove.origin = [-140, 0, 24.05];
      target.pmove.origin = [140, 0, 24.05];
      shooter.nextFireMs = 0;
      world.applyHumanInput('s1', {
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
      let openDoorHit = false;
      for (let t = 0; t < 20 && !openDoorHit; t++) {
        if (world.step().tickSplats.some((s) => s.hitPlayerId === 't1')) openDoorHit = true;
      }
      expect(openDoorHit).toBe(true);
      expect(target.alive).toBe(false);
    }
  });
});

describe('Wave 7 #3 — 2-Team & 4-Team Flag Auto-Drop / Return Safety', () => {
  it('leaves ZERO orphaned carrierId/carryingFlagId across removePlayer, spectate, team switch, swapScrimSides, resetRound, and hurt/OOB drops on 2-team AND 4-team maps', () => {
    const configs: Array<{ label: string; map: BspMapData; teams: (1 | 2 | 3 | 4)[] }> = [
      { label: '2-team', map: buildBuiltinSpeedballMap(), teams: [1, 2] },
      { label: '4-team', map: buildSynthetic4TeamMap(true), teams: [1, 2, 3, 4] },
    ];

    for (const cfg of configs) {
      const world = new MatchWorld(`flag_${cfg.label}`, `Flag_${cfg.label}`, cfg.map, 'ctf');
      world.enableScrim(`scrim-${cfg.label}`, { hostPlayerId: 'p1', botsEnabled: false });
      world.startScrimLive();
      for (let t = 0; t < 200 && world.roundCountdownMs > 0; t++) world.step();

      const players = cfg.teams.map((tm, idx) => world.addPlayer(`p${idx + 1}`, `P${idx + 1}`, false, tm));

      const grabEnemyFlag = (carrierId: string, flagTeam: 1 | 2 | 3 | 4) => {
        const carrier = world.players.get(carrierId)!;
        const fl = world.flags.find((f) => f.team === flagTeam)!;
        carrier.pmove.origin = [fl.origin[0], fl.origin[1], fl.origin[2]];
        carrier.pmove.velocity = [0, 0, 0];
        world.step();
        expect(carrier.carryingFlagId, `${cfg.label}: grabbed team ${flagTeam} flag`).toBe(fl.id);
        expect(fl.carrierId).toBe(carrier.id);
        expect(fl.state).toBe('carried');
        // Move carrier onto open flat turf before dropping
        carrier.pmove.origin = [-400, 260, 24.05];
        carrier.pmove.velocity = [0, 0, 0];
        world.step();
        return fl;
      };

      // 1. Flag carrier disconnect (removePlayer)
      const discPlayer = world.addPlayer('disc_runner', 'Disconnecter', false, 1);
      const flDisc = grabEnemyFlag(discPlayer.id, 2);
      world.removePlayer(discPlayer.id);
      expect(flDisc.state).toBe('dropped');
      expect(flDisc.carrierId).toBeNull();
      world.step();
      assertFlagInvariants(world, `${cfg.label} removePlayer`);

      // Reset flags cleanly before next subcase
      world.resetRound();
      assertFlagInvariants(world, `${cfg.label} resetRound after removePlayer`);

      // 2. Voluntary spectate (joinTeam(0))
      const flSpec = grabEnemyFlag(players[0].id, 2);
      expect(world.joinTeam(players[0].id, 0)).toBe(true);
      expect(players[0].carryingFlagId).toBeNull();
      expect(flSpec.carrierId).toBeNull();
      expect(flSpec.state).toBe('dropped');
      world.step();
      assertFlagInvariants(world, `${cfg.label} joinTeam(0)`);
      expect(world.joinTeam(players[0].id, 1)).toBe(true);
      world.resetRound();

      // 3. Team switch (joinTeam(other)) — carrier switches directly onto the team whose flag they held!
      const flSwitch = grabEnemyFlag(players[0].id, 2);
      expect(world.joinTeam(players[0].id, 2)).toBe(true);
      expect(players[0].carryingFlagId).toBeNull();
      expect(flSwitch.carrierId).toBeNull();
      expect(flSwitch.state).toBe('dropped');
      world.step();
      assertFlagInvariants(world, `${cfg.label} joinTeam(other)`);
      expect(world.joinTeam(players[0].id, 1)).toBe(true);
      world.resetRound();

      // 4. swapScrimSides while ALL teams' flags are simultaneously carried!
      for (let i = 0; i < players.length; i++) {
        const nextTeam = cfg.teams[(i + 1) % cfg.teams.length];
        grabEnemyFlag(players[i].id, nextTeam);
      }
      assertFlagInvariants(world, `${cfg.label} before swapScrimSides`);
      world.swapScrimSides();
      for (const fl of world.flags) {
        expect(fl.state).toBe('home');
        expect(fl.carrierId).toBeNull();
      }
      for (const pl of world.players.values()) {
        expect(pl.carryingFlagId).toBeNull();
      }
      world.step();
      assertFlagInvariants(world, `${cfg.label} after swapScrimSides`);

      // 5. resetRound while flags are mixed (one carried, one dropped)
      const pFirst = world.players.get('p1')!;
      const targetTeamA = cfg.teams.find((t) => t !== pFirst.team)!;
      grabEnemyFlag(pFirst.id, targetTeamA);
      world.resetRound();
      for (const fl of world.flags) {
        expect(fl.state).toBe('home');
        expect(fl.carrierId).toBeNull();
      }
      for (const pl of world.players.values()) {
        expect(pl.carryingFlagId).toBeNull();
      }
      assertFlagInvariants(world, `${cfg.label} resetRound`);

      // 6. Drop inside out-of-bounds / trigger_hurt returns flag home safely!
      const pOob = world.players.get('p1')!;
      const enemyTeam = cfg.teams.find((t) => t !== pOob.team)!;
      const flOob = grabEnemyFlag(pOob.id, enemyTeam);
      pOob.pmove.origin = [99999, 99999, -5000];
      expect(world.joinTeam(pOob.id, 0)).toBe(true);
      expect(flOob.state).toBe('home');
      expect(flOob.carrierId).toBeNull();
      assertFlagInvariants(world, `${cfg.label} OOB auto-return`);
    }
  });
});

describe('Wave 7 #4 — Pong Orb Corner Anti-Stuck Recovery & Bounds Safety', () => {
  it('escapes a corner-stalled orb after >5s while leaving open-midfield stationary orb untouched and resetting OOB/allsolid orbs to midfield', () => {
    const court = buildOpenPongCourtMap();
    const world = new MatchWorld('pong_w7', 'PongW7', court, 'pong', {
      ruleset: 'q2_un_nerfed',
      lagCompMode: 'off',
    });
    const p1 = world.addPlayer('h1', 'Striker', false, 1);
    const p2 = world.addPlayer('h2', 'Keeper', false, 2);
    const parkPlayers = () => {
      p1.pmove.origin = [-600, -400, 24.05];
      p1.pmove.velocity = [0, 0, 0];
      p2.pmove.origin = [600, -400, 24.05];
      p2.pmove.velocity = [0, 0, 0];
    };

    const internal = world as unknown as {
      pongOrigin: Vec3;
      pongVelocity: Vec3;
      pongHomeOrigin: Vec3;
      pongStuckMs: number;
    };

    // 1. Open midfield stationary orb (>500u from any wall): NEVER spuriously nudged over 7 full seconds!
    internal.pongOrigin = [0, 0, PONG_ORB_RADIUS + 0.25];
    internal.pongVelocity = [0, 0, 0];
    internal.pongStuckMs = 0;
    for (let t = 0; t < SIM_TICK_RATE * 7; t++) {
      parkPlayers();
      world.step();
    }
    const midSnap = world.buildSnapshot([], []).modeState!;
    expect(Math.hypot(midSnap.pongOrigin![0], midSnap.pongOrigin![1])).toBeLessThan(1);
    expect(Math.hypot(midSnap.pongVelocity![0], midSnap.pongVelocity![1])).toBeLessThan(1);

    // 2. Pin/stall orb (< 12 u/s) in NW perimeter wall corner ([-1280, 768]) for > 5s -> gentle escape impulse!
    const cornerX = -1280;
    const cornerY = 768;
    internal.pongOrigin = [-1246, 734, PONG_ORB_RADIUS + 0.25];
    internal.pongVelocity = [0, 0, 0];
    internal.pongStuckMs = 0;
    const distFromCornerBefore = Math.hypot(
      internal.pongOrigin[0] - cornerX,
      internal.pongOrigin[1] - cornerY,
    );

    // First 4.5s (< 5s): should still be slow near the corner
    for (let t = 0; t < Math.floor(4.5 * SIM_TICK_RATE); t++) {
      parkPlayers();
      world.step();
    }
    const beforeEscape = world.buildSnapshot([], []).modeState!;
    expect(Math.hypot(beforeEscape.pongVelocity![0], beforeEscape.pongVelocity![1])).toBeLessThan(12);

    // Advance past 5s (another 1.5s): anti-stuck impulse fires (>50 u/s) and moves orb away from corner!
    let peakEscapeSpeed = 0;
    for (let t = 0; t < Math.ceil(1.5 * SIM_TICK_RATE); t++) {
      parkPlayers();
      world.step();
      const ms = world.buildSnapshot([], []).modeState!;
      const spd = Math.hypot(ms.pongVelocity![0], ms.pongVelocity![1], ms.pongVelocity![2]);
      if (spd > peakEscapeSpeed) peakEscapeSpeed = spd;
    }
    const afterEscape = world.buildSnapshot([], []).modeState!;
    const distFromCornerAfter = Math.hypot(
      afterEscape.pongOrigin![0] - cornerX,
      afterEscape.pongOrigin![1] - cornerY,
    );
    expect(peakEscapeSpeed).toBeGreaterThan(50);
    expect(distFromCornerAfter).toBeGreaterThan(distFromCornerBefore + 20);

    // 3. Out-of-bounds orb resets safely to midfield with zero velocity!
    internal.pongOrigin = [99999, -99999, -5000];
    internal.pongVelocity = [400, -400, -200];
    parkPlayers();
    world.step();
    const afterOob = world.buildSnapshot([], []).modeState!;
    expect(afterOob.pongOrigin![0]).toBeCloseTo(internal.pongHomeOrigin[0], 1);
    expect(afterOob.pongOrigin![1]).toBeCloseTo(internal.pongHomeOrigin[1], 1);
    expect(afterOob.pongVelocity).toEqual([0, 0, 0]);

    // 4. allsolid orb embedded inside solid bunker resets safely to midfield!
    const bunkerPong = new MatchWorld('pong_solid', 'PongSolid', buildBuiltinSpeedballMap(), 'pong');
    const bInternal = bunkerPong as unknown as {
      pongOrigin: Vec3;
      pongVelocity: Vec3;
      pongHomeOrigin: Vec3;
    };
    bInternal.pongOrigin = [0, 0, 40]; // Deep inside center X bunker [-64,-132,0]..[64,132,84]
    bInternal.pongVelocity = [0, 0, 0];
    bunkerPong.step();
    const afterSolid = bunkerPong.buildSnapshot([], []).modeState!;
    expect(afterSolid.pongOrigin![0]).toBeCloseTo(bInternal.pongHomeOrigin[0], 1);
    expect(afterSolid.pongOrigin![1]).toBeCloseTo(bInternal.pongHomeOrigin[1], 1);
    expect(afterSolid.pongOrigin![2]).toBeCloseTo(bInternal.pongHomeOrigin[2], 1);
  });
});

describe('Wave 7 #5 — Server Multi-Client Burst, Disconnect Leak Hardening & Red-Team WS Fuzz', () => {
  const waitForJson = <T extends ServerMessage['type']>(
    ws: WebSocket,
    type: T,
    predicate: (msg: Extract<ServerMessage, { type: T }>) => boolean = () => true,
    timeoutMs = 5000,
  ): Promise<Extract<ServerMessage, { type: T }>> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`WS timeout waiting for ${type}`)), timeoutMs);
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

  const connectAndWelcome = async (
    port: number,
    sockets: WebSocket[],
    payload: Record<string, unknown>,
  ): Promise<{ ws: WebSocket; welcome: Extract<ServerMessage, { type: 'welcome' }> }> => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    sockets.push(ws);
    const welcomeP = waitForJson(ws, 'welcome');
    await new Promise<void>((resolve, reject) => {
      ws.once('error', reject);
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(payload));
        resolve();
      } else {
        ws.once('open', () => {
          ws.send(JSON.stringify(payload));
          resolve();
        });
      }
    });
    const welcome = await welcomeP;
    return { ws, welcome };
  };

  it('hardens rapid switch_map bursts, overlapping callvote, rapid join_team toggles, ?spectate=1, scrims & /api/matches/recent', async () => {
    const srv = createDp3Server({ pballDir: '__standalone__', maxPlayersPerRoom: 8 });
    await new Promise<void>((resolve) => srv.httpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const sockets: WebSocket[] = [];

    try {
      // Connect 2 human clients into the same public room
      const { ws: ws1, welcome: w1 } = await connectAndWelcome(port, sockets, {
        type: 'join',
        name: 'BurstAlpha',
        binary: true,
      });
      const { ws: ws2, welcome: w2 } = await connectAndWelcome(port, sockets, {
        type: 'join',
        name: 'BurstBravo',
        roomId: w1.roomId,
        binary: true,
      });
      expect(w2.roomId).toBe(w1.roomId);
      const room = srv.manager.rooms.get(w1.roomId)!;

      // 1. Rapid duplicate burst switch_map (5x identical back-to-back) + invalid map names
      let switchWelcomes = 0;
      const countWelcome = (raw: WebSocket.RawData, isBinary: boolean) => {
        if (isBinary) return;
        const msg = JSON.parse(String(raw)) as ServerMessage;
        if (msg.type === 'welcome') switchWelcomes++;
      };
      ws1.on('message', countWelcome);

      const elimWelcomeP = waitForJson(ws1, 'welcome');
      for (let i = 0; i < 5; i++) {
        ws1.send(JSON.stringify({ type: 'switch_map', mapName: 'builtin_speedball', mode: 'elim' }));
      }
      await elimWelcomeP;
      await new Promise((r) => setTimeout(r, 90));
      ws1.off('message', countWelcome);
      expect(switchWelcomes).toBe(1);
      expect(room.world.mode).toBe('elim');
      expect(room.world.map.name).toBe('builtin_speedball');

      // Invalid map names must NOT corrupt room state or crash!
      const badMapErrP = waitForJson(ws1, 'error');
      ws1.send(JSON.stringify({ type: 'switch_map', mapName: '../../../etc/passwd', mode: 'ctf' }));
      ws1.send(JSON.stringify({ type: 'switch_map', mapName: 'nonexistent_map_xyz', mode: 'ctf' }));
      await badMapErrP;
      await new Promise((r) => setTimeout(r, 50));
      expect(room.world.map.name).toBe('builtin_speedball');
      expect(room.world.mode).toBe('elim');

      // 2. Overlapping callvote: active vote preserved and overlapping vote gets friendly error!
      const voteMetaP = waitForJson(ws2, 'meta', (m) => m.voteState?.kind === 'callvote');
      ws1.send(JSON.stringify({ type: 'callvote', kind: 'mode', value: 'koth' }));
      const voteMeta = await voteMetaP;
      expect(voteMeta.voteState?.kind).toBe('callvote');
      expect(room.world.voteState?.callvoteValue).toBe('koth');

      const overlapErrP = waitForJson(ws2, 'error');
      ws2.send(JSON.stringify({ type: 'callvote', kind: 'mode', value: 'tdm' }));
      const overlapErr = await overlapErrP;
      expect(overlapErr.message.toLowerCase()).toContain('already in progress');
      expect(room.world.voteState?.callvoteValue).toBe('koth');

      // 3. Rapid join_team toggles + idempotent redundant join_team(0) returns false & does not broadcast per-call
      const specMetaP = waitForJson(ws1, 'meta', (m) =>
        m.roster.some((r) => r.id === w1.playerId && r.isSpectator === true),
      );
      ws1.send(JSON.stringify({ type: 'join_team', team: 0 }));
      await specMetaP;
      expect(room.joinTeam(w1.playerId, 0)).toBe(false);

      let redundantMetas = 0;
      const countMeta = (raw: WebSocket.RawData, isBinary: boolean) => {
        if (isBinary) return;
        const msg = JSON.parse(String(raw)) as ServerMessage;
        if (msg.type === 'meta') redundantMetas++;
      };
      ws1.on('message', countMeta);
      ws1.send(JSON.stringify({ type: 'join_team', team: 0 }));
      ws1.send(JSON.stringify({ type: 'join_team', team: 0 }));
      ws1.send(JSON.stringify({ type: 'join_team', team: 0 }));
      ws1.send(JSON.stringify({ type: 'join_team', team: 0 }));
      ws1.send(JSON.stringify({ type: 'join_team', team: 0 }));
      await new Promise((r) => setTimeout(r, 70));
      ws1.off('message', countMeta);
      // At most 1 unrelated periodic room metaVersion tick (e.g. active callvote timer) may land in 70ms, never 5
      expect(redundantMetas).toBeLessThanOrEqual(1);

      // Burst team toggles across 1, 2, auto, 0 stay crash-free
      for (const t of [1, 1, 2, 2, 'auto', 0, 1] as const) {
        ws1.send(JSON.stringify({ type: 'join_team', team: t }));
      }
      await new Promise((r) => setTimeout(r, 70));
      expect(room.world.players.has(w1.playerId)).toBe(true);

      // 4. ?spectate=1 join + private scrim + HTTP /api/matches/recent, /api/scrim/:slug, /api/rooms, /api/health
      const { welcome: specWelcome } = await connectAndWelcome(port, sockets, {
        type: 'join',
        name: 'SpecViewer',
        roomId: w1.roomId,
        spectate: true,
        binary: true,
      });
      expect(room.world.players.get(specWelcome.playerId)?.isSpectator).toBe(true);

      const { welcome: scrimWelcome } = await connectAndWelcome(port, sockets, {
        type: 'create_scrim',
        slug: 'w7-hardening-pug',
        mapName: 'builtin_speedball',
        mode: 'ctf',
        botsEnabled: false,
      });
      expect(scrimWelcome.scrim?.slug).toBe('w7-hardening-pug');

      const [recentRes, scrimRes, roomsRes, healthRes] = await Promise.all([
        fetch(`http://127.0.0.1:${port}/api/matches/recent`),
        fetch(`http://127.0.0.1:${port}/api/scrim/w7-hardening-pug`),
        fetch(`http://127.0.0.1:${port}/api/rooms`),
        fetch(`http://127.0.0.1:${port}/api/health`),
      ]);
      expect(recentRes.status).toBe(200);
      expect(scrimRes.status).toBe(200);
      expect(roomsRes.status).toBe(200);
      expect(healthRes.status).toBe(200);
      const recentJson = (await recentRes.json()) as { ok: boolean; matches: unknown[] };
      expect(recentJson.ok).toBe(true);
      expect(Array.isArray(recentJson.matches)).toBe(true);
      const scrimJson = (await scrimRes.json()) as { exists: boolean; slug: string };
      expect(scrimJson.exists).toBe(true);
      const healthJson = (await healthRes.json()) as { ok: boolean };
      expect(healthJson.ok).toBe(true);
    } finally {
      for (const s of sockets) s.close();
      await srv.close();
    }
  });

  it('survives P0 Red-Team WS fuzz payloads (null, non-string name/mapName, bad input fields & NaN binary input) with 0 crashes & finite origins', async () => {
    // 1. Direct MatchWorld.applyHumanInput fuzzing
    const directWorld = new MatchWorld('fuzz_direct', 'FuzzDirect', buildBuiltinSpeedballMap(), 'ctf');
    const dp = directWorld.addPlayer('h1', 'FuzzTarget', false, 1);
    expect(() =>
      directWorld.applyHumanInput('h1', null as unknown as Parameters<MatchWorld['applyHumanInput']>[1]),
    ).not.toThrow();
    expect(() =>
      directWorld.applyHumanInput('h1', {
        seq: Number.NaN,
        dtMs: -999,
        forward: 'bad' as unknown as number,
        right: Number.POSITIVE_INFINITY,
        yaw: 'bad' as unknown as number,
        pitch: 'bad' as unknown as number,
        jump: true,
        crouch: true,
        fire: true,
        grenadeCookMs: Number.NaN,
      }),
    ).not.toThrow();
    for (let t = 0; t < 10; t++) directWorld.step();
    expect(dp.pmove.origin.every((n) => Number.isFinite(n))).toBe(true);
    expect(dp.pmove.velocity.every((n) => Number.isFinite(n))).toBe(true);

    // 2. Live WebSocket Red-Team fuzz payloads
    const srv = createDp3Server({ pballDir: '__standalone__', maxPlayersPerRoom: 8 });
    await new Promise<void>((resolve) => srv.httpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    try {
      const welcomeP = waitForJson(ws, 'welcome');
      await new Promise<void>((resolve, reject) => {
        ws.once('error', reject);
        ws.once('open', () => {
          // Malformed JSON frames BEFORE join
          ws.send('null');
          ws.send('[]');
          ws.send('12345');
          ws.send('"just-a-string"');
          ws.send('{not-valid-json');
          // Non-string join.name must not crash `.trim()`!
          ws.send(JSON.stringify({ type: 'join', name: 12345 }));
          resolve();
        });
      });

      const welcome = await welcomeP;
      const room = srv.manager.rooms.get(welcome.roomId)!;
      expect(room).toBeDefined();

      // Send all Red-Team malformed JSON frames while joined in room
      ws.send('null');
      ws.send(JSON.stringify({ type: 'input', input: null }));
      ws.send(
        JSON.stringify({
          type: 'input',
          input: { seq: 1, dtMs: 16, forward: 'bad', right: 0, yaw: 'bad', pitch: 'bad' },
        }),
      );
      ws.send(JSON.stringify({ type: 'switch_map', mapName: 12345 }));
      ws.send(JSON.stringify({ type: 'callvote', kind: 'map', value: 99999 }));
      ws.send(JSON.stringify({ type: 'chat', scope: 'all', text: 54321 }));

      // Forged 20-byte OP_BINARY_INPUT packet containing Float32 NaN for yaw & pitch!
      const badBin = new Uint8Array(20);
      const dv = new DataView(badBin.buffer);
      badBin[0] = OP_BINARY_INPUT;
      dv.setUint32(1, 5, true);
      dv.setUint16(5, 16, true);
      dv.setInt8(7, 127);
      dv.setInt8(8, -127);
      dv.setFloat32(9, Number.NaN, true);
      dv.setFloat32(13, Number.POSITIVE_INFINITY, true);
      badBin[17] = 0x07;
      ws.send(badBin, { binary: true });

      await new Promise((r) => setTimeout(r, 120));

      // Server remains healthy and EVERY player origin & velocity is strictly finite!
      const healthRes = await fetch(`http://127.0.0.1:${port}/api/health`);
      expect(healthRes.status).toBe(200);
      const healthJson = (await healthRes.json()) as { ok: boolean };
      expect(healthJson.ok).toBe(true);

      for (const p of room.world.players.values()) {
        expect(p.pmove.origin.every((n) => Number.isFinite(n)), `${p.id} origin finite`).toBe(true);
        expect(p.pmove.velocity.every((n) => Number.isFinite(n)), `${p.id} vel finite`).toBe(true);
      }
    } finally {
      ws.close();
      await srv.close();
    }
  });

  it('handles a 10+ concurrent WS connect + abrupt disconnect storm with 0 orphaned humans, clean overflow pruning, idle scrim reaping, and instant leak-free close()', async () => {
    const srv = createDp3Server({ pballDir: '__standalone__', maxPlayersPerRoom: 8 });
    await new Promise<void>((resolve) => srv.httpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const sockets: WebSocket[] = [];
    try {
      // Connect 10 public clients concurrently (forces overflow public room creation since maxPlayersPerRoom=8!)
      const publicJoins = Array.from({ length: 10 }, (_, idx) =>
        connectAndWelcome(port, sockets, { type: 'join', name: `Storm${idx}`, binary: true }),
      );

      // Plus 2 private scrim clients (create scrim first, then join second client cleanly)
      await connectAndWelcome(port, sockets, {
        type: 'create_scrim',
        slug: 'storm-reap-pug',
        mapName: 'builtin_speedball',
        mode: 'ctf',
        botsEnabled: false,
      });
      const scrimJoin2 = connectAndWelcome(port, sockets, {
        type: 'join',
        name: 'ScrimStorm2',
        scrimSlug: 'storm-reap-pug',
        binary: true,
      });

      await Promise.all([...publicJoins, scrimJoin2]);

      const totalBefore = [...srv.manager.rooms.values()].reduce((acc, r) => acc + r.humanCount, 0);
      expect(totalBefore).toBe(12);
      const pubRoomsBefore = [...srv.manager.rooms.values()].filter((r) => !r.isScrim).length;
      expect(pubRoomsBefore).toBeGreaterThanOrEqual(2);

      // Abruptly terminate ALL 12 sockets simultaneously!
      for (const s of sockets) {
        s.terminate();
      }
      await new Promise((r) => setTimeout(r, 180));

      // Verify 0 orphaned humans across EVERY room in roomManager!
      let totalHumansAfter = 0;
      let totalHumanSimPlayersAfter = 0;
      for (const r of srv.manager.rooms.values()) {
        totalHumansAfter += r.humanCount;
        for (const p of r.world.players.values()) {
          if (!p.isBot) totalHumanSimPlayersAfter++;
        }
      }
      expect(totalHumansAfter).toBe(0);
      expect(totalHumanSimPlayersAfter).toBe(0);

      // Overflow empty public rooms pruned back cleanly to 1 warm room!
      const pubRoomsAfter = [...srv.manager.rooms.values()].filter((r) => !r.isScrim);
      expect(pubRoomsAfter.length).toBe(1);

      // Empty scrim stamped emptySinceMs and reaps cleanly after SCRIM_IDLE_REAP_MS!
      const scrimRoom = srv.manager.getScrimRoom('storm-reap-pug');
      expect(scrimRoom).not.toBeNull();
      expect(scrimRoom!.emptySinceMs).not.toBeNull();
      expect(srv.manager.reapIdleScrims(scrimRoom!.emptySinceMs! + SCRIM_IDLE_REAP_MS)).toBe(1);
      expect(srv.manager.getScrimRoom('storm-reap-pug')).toBeNull();
    } finally {
      const closeStart = Date.now();
      await srv.close();
      const closeMs = Date.now() - closeStart;
      expect(closeMs).toBeLessThan(1000);
    }
  });
});

describe('Wave 7 #6 — Root package.json Build Ordering Guard', () => {
  it('enforces typecheck before workspace builds in root package.json scripts.build', () => {
    const pkgPath = path.resolve(process.cwd(), 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
      scripts?: Record<string, string>;
    };
    expect(pkg.scripts?.build).toBe('npm run typecheck && npm run build --workspaces --if-present');
  });
});
