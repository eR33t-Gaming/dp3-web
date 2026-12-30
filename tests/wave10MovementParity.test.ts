import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BspBrush,
  BspBrushSide,
  BspCollider,
  BspMapData,
  CONTENTS_PLAYERCLIP,
  CONTENTS_SOLID,
  CONTENTS_WATER,
  MASK_PLAYERSOLID,
  Vec3,
  buildBuiltinSpeedballMap,
  parseBsp,
} from '../packages/bsp/src/index.js';
import {
  DUEL_INTERMISSION_MS,
  GRENADE_FUSE_MS,
  MAX_GRENADES,
  MatchWorld,
  PHYSICS_PRESETS,
  PLAYER_DUCK_MAXS,
  PLAYER_MINS,
  PLAYER_STAND_MAXS,
  PM_CROUCHSLIDE_STOPSPEED,
  PmoveState,
  ROUND_COUNTDOWN_MS,
  SIM_DT,
  SIM_TICK_RATE,
  SMOKE_START_COUNT,
  STAND_EYE_Z,
  stepPmove,
} from '../packages/sim/src/index.js';

const LOCAL_PBALL_DIR =
  process.env.DP3_PBALL_DIR ||
  path.resolve(process.cwd(), '../DP3/DP3-RTX-main/Q2RTX/pball');

function loadLocalBspMap(mapName: string): BspMapData | null {
  const bspPath = path.join(LOCAL_PBALL_DIR, 'maps', `${mapName}.bsp`);
  if (!fs.existsSync(bspPath)) return null;
  const entPath = path.join(LOCAL_PBALL_DIR, 'maps', `${mapName}.ent`);
  const entText =
    mapName !== 'castle1' && fs.existsSync(entPath)
      ? fs.readFileSync(entPath, 'latin1')
      : undefined;
  return parseBsp(new Uint8Array(fs.readFileSync(bspPath)), mapName, entText);
}

function makeBoxBrush(
  index: number,
  mins: Vec3,
  maxs: Vec3,
  contents = CONTENTS_SOLID,
): BspBrush {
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
    contents,
    sides,
    mins: [x0, y0, z0],
    maxs: [x1, y1, z1],
  };
}

/**
 * Builds a ramp wedge brush climbing in the +X direction from (x0, z0) up to (x1, z1).
 */
function makeRampBrush(
  index: number,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  z0: number,
  z1: number,
): BspBrush {
  const dx = x1 - x0;
  const dz = z1 - z0;
  const len = Math.hypot(dx, dz);
  const nx = -dz / len;
  const nz = dx / len;
  const dist = nx * x0 + nz * z0;
  const box = makeBoxBrush(index, [x0, y0, z0], [x1, y1, z1], CONTENTS_SOLID);
  box.sides.push({
    plane: { normal: [nx, 0, nz], dist, type: 3 },
    surfaceFlags: 0,
  });
  return box;
}

/**
 * Builds an angled XY bevel bunker brush with an outward plane normal (nx, ny, 0) passing through (px, py).
 */
function makeBevelBunkerBrush(
  index: number,
  mins: Vec3,
  maxs: Vec3,
  nx: number,
  ny: number,
  px: number,
  py: number,
): BspBrush {
  const len = Math.hypot(nx, ny);
  const ux = nx / len;
  const uy = ny / len;
  const dist = ux * px + uy * py;
  const box = makeBoxBrush(index, mins, maxs, CONTENTS_SOLID);
  box.sides.push({
    plane: { normal: [ux, uy, 0], dist, type: 3 },
    surfaceFlags: 0,
  });
  return box;
}

function wrapBrushesAsMap(name: string, brushes: BspBrush[]): BspMapData {
  const base = buildBuiltinSpeedballMap();
  return {
    ...base,
    name,
    title: name,
    brushes,
    faces: [],
    doors: [],
    breakables: [],
  };
}

function createPmoveState(origin: Vec3, onGround = true): PmoveState {
  return {
    origin: [origin[0], origin[1], origin[2]],
    velocity: [0, 0, 0],
    onGround,
    jumpHeld: false,
    ducked: false,
    rampSliding: false,
    crouchSliding: false,
    eyeHeight: STAND_EYE_Z,
    stepDeltaZ: 0,
    waterLevel: 0,
    waterJumpTime: 0,
  };
}

function assertFinitePmove(state: PmoveState, label: string): void {
  expect(
    state.origin.every((v) => Number.isFinite(v)),
    `${label}: finite origin`,
  ).toBe(true);
  expect(
    state.velocity.every((v) => Number.isFinite(v)),
    `${label}: finite velocity`,
  ).toBe(true);
  expect(Number.isFinite(state.eyeHeight), `${label}: finite eyeHeight`).toBe(true);
  expect(Number.isFinite(state.stepDeltaZ ?? 0), `${label}: finite stepDeltaZ`).toBe(true);
  expect(Number.isFinite(state.waterJumpTime ?? 0), `${label}: finite waterJumpTime`).toBe(true);
}

function buildWaterPoolMap(opts: {
  ledgeHeight: number;
  poolDepth?: number;
  rimThickness?: number;
  ceilingAboveLedge?: number;
  playerclipFence?: boolean;
}): BspMapData {
  const poolDepth = opts.poolDepth ?? 96;
  const rimThickness = opts.rimThickness ?? 256;
  const ledgeH = opts.ledgeHeight;
  const waterTopZ = 0;
  const floorZ = -poolDepth;

  const brushes: BspBrush[] = [
    // Deep water floor & perimeter walls enclosing pool [-320..0] x [-256..256]
    makeBoxBrush(0, [-400, -320, floorZ - 64], [512, 320, floorZ]),
    makeBoxBrush(1, [-400, -320, floorZ], [-320, 320, 320]),
    makeBoxBrush(2, [-400, -320, floorZ], [512, -256, 320]),
    makeBoxBrush(3, [-400, 256, floorZ], [512, 320, 320]),
    makeBoxBrush(4, [448, -320, floorZ], [512, 320, 320]),
    // Solid ledge / rim on +X starting at x = 0 with top at z = ledgeH
    makeBoxBrush(5, [0, -256, floorZ], [rimThickness, 256, ledgeH]),
    // Water volume filling x in [-320..0], z in [floorZ..waterTopZ]
    makeBoxBrush(6, [-320, -256, floorZ], [0, 256, waterTopZ], CONTENTS_WATER),
  ];

  // If thin rim, place dry deck beyond the rim at z = ledgeH - 4 so player lands cleanly past thin lip
  if (rimThickness < 64) {
    brushes.push(makeBoxBrush(7, [rimThickness, -256, floorZ], [448, 256, ledgeH - 4]));
  }

  if (opts.ceilingAboveLedge !== undefined) {
    brushes.push(
      makeBoxBrush(
        8,
        [-64, -256, ledgeH + opts.ceilingAboveLedge],
        [448, 256, ledgeH + opts.ceilingAboveLedge + 64],
      ),
    );
  }

  if (opts.playerclipFence) {
    brushes.push(
      makeBoxBrush(
        9,
        [-8, -256, waterTopZ],
        [8, 256, ledgeH + 128],
        CONTENTS_PLAYERCLIP,
      ),
    );
  }

  return wrapBrushesAsMap(`synthetic_pool_${ledgeH}`, brushes);
}

describe('Wave 10 #1 — Single-Jump Apex & Double-Jump / Jump-Stack Parity (q2_plus_arena)', () => {
  it('reaches exact 45.55u single-jump apex identically at both 64Hz and 128Hz', () => {
    const map = buildBuiltinSpeedballMap();
    const collider = new BspCollider(map);
    const cfg = PHYSICS_PRESETS.q2_plus_arena;

    const measureSingleJump = (hz: number): number => {
      const dt = 1 / hz;
      const state = createPmoveState([-700, 260, 24.2]);
      for (let i = 0; i < 8; i++) {
        stepPmove(
          collider,
          state,
          { forward: 0, right: 0, yaw: 0, pitch: 0, jump: false, crouch: false },
          dt,
          cfg,
        );
      }
      expect(state.onGround).toBe(true);
      const startZ = state.origin[2];
      let peakZ = startZ;

      for (let t = 0; t < hz; t++) {
        stepPmove(
          collider,
          state,
          { forward: 0, right: 0, yaw: 0, pitch: 0, jump: t === 0, crouch: false },
          dt,
          cfg,
        );
        assertFinitePmove(state, `singleJump_${hz}hz_t${t}`);
        if (state.origin[2] > peakZ) peakZ = state.origin[2];
      }
      return peakZ - startZ;
    };

    const apex64 = measureSingleJump(64);
    const apex128 = measureSingleJump(128);

    expect(Math.abs(apex64 - 45.55)).toBeLessThanOrEqual(0.05);
    expect(Math.abs(apex128 - 45.55)).toBeLessThanOrEqual(0.05);
    expect(Math.abs(apex64 - apex128)).toBeLessThan(0.03);
  });

  it('executes zero-eaten-input consecutive double-jumps clearing authentic 84u-92u crates/bunkers and clears stale upward vz under low ceilings', () => {
    const cfg = PHYSICS_PRESETS.q2_plus_arena;

    // 1. Zero eaten jump inputs across landing ticks on flat + 12u stepped runway
    {
      const brushes: BspBrush[] = [
        makeBoxBrush(0, [-600, -256, -64], [1200, 256, 0]),
        // 3 consecutive 12u steps starting at x = 80
        makeBoxBrush(1, [80, -256, 0], [160, 256, 12]),
        makeBoxBrush(2, [160, -256, 0], [240, 256, 24]),
        makeBoxBrush(3, [240, -256, 0], [420, 256, 36]),
      ];
      const collider = new BspCollider(wrapBrushesAsMap('w10_stair_landing', brushes));
      const state = createPmoveState([-180, 0, 24.05]);

      let landedTicks = 0;
      let firedJumps = 0;
      let prevOnGround = true;

      for (let t = 0; t < 240; t++) {
        // Re-press Jump on every grounded tick (and release while airborne) -> ZERO eaten landings!
        const justLanded = state.onGround && !prevOnGround;
        if (justLanded) landedTicks++;
        const pressJump = state.onGround;
        prevOnGround = state.onGround;

        stepPmove(
          collider,
          state,
          { forward: 1, right: 0, yaw: 0, pitch: 0, jump: pressJump, crouch: false },
          SIM_DT,
          cfg,
        );
        assertFinitePmove(state, `stair_dj_t${t}`);

        if (pressJump) {
          expect(state.onGround, `tick ${t}: jump on grounded tick must never be eaten`).toBe(
            false,
          );
          expect(state.velocity[2], `tick ${t}: jumped upward velocity`).toBeGreaterThan(240);
          firedJumps++;
        }
      }
      expect(landedTicks).toBeGreaterThanOrEqual(4);
      expect(firedJumps).toBeGreaterThanOrEqual(5);
    }

    // 2. Authentic ~84u-92u double-jump crate/bunker clearance (32u step-crate -> stacked 2nd jump clears 88u bunker!)
    {
      const brushes: BspBrush[] = [
        makeBoxBrush(0, [-400, -256, -64], [600, 256, 0]),
        // 32u lower crate (hitting this while rising leaves vz > 120 u/s for authentic Q2 jump stacking!)
        makeBoxBrush(1, [40, -160, 0], [108, 160, 32]),
        // 88u upper bunker/crate right behind it (impossible with a single 45.55u jump; requires ~88u stacked DJ!)
        makeBoxBrush(2, [108, -160, 0], [280, 160, 88]),
      ];
      const collider = new BspCollider(wrapBrushesAsMap('w10_crate_stack_88', brushes));

      // Control: single jump on flat floor cannot come close to 88u bunker top (originZ = 112)
      const single = createPmoveState([-60, 0, 24.05]);
      let singleMaxZ = single.origin[2];
      for (let t = 0; t < 48; t++) {
        stepPmove(
          collider,
          single,
          { forward: 0, right: 0, yaw: 0, pitch: 0, jump: t === 0, crouch: false },
          SIM_DT,
          cfg,
        );
        if (single.origin[2] > singleMaxZ) singleMaxZ = single.origin[2];
      }
      expect(singleMaxZ - 24).toBeLessThan(46);

      // Consecutive double-jump stack onto 32u crate -> stacked 2nd jump (vz > 360 u/s) clears 88u bunker cleanly!
      const state = createPmoveState([-140, 0, 24.05]);
      for (let t = 0; t < 20; t++) {
        stepPmove(
          collider,
          state,
          { forward: 1, right: 0, yaw: 0, pitch: 0, jump: false, crouch: false },
          SIM_DT,
          cfg,
        );
      }
      let peakVz = 0;
      let peakZ = state.origin[2];
      let clearedUpperBunker = false;
      for (let t = 0; t < 120; t++) {
        // Trigger 1st jump ~48u before crate lip (x >= -26) so player lands on 32u crate while still rising (vz ~140 u/s),
        // then immediately re-press on the 32u crate tick to stack upward velocity (>380 u/s) onto the 88u bunker!
        const shouldJump = state.origin[0] >= -26 && state.onGround && !state.jumpHeld;
        stepPmove(
          collider,
          state,
          { forward: 1, right: 0, yaw: 0, pitch: 0, jump: shouldJump, crouch: false },
          SIM_DT,
          cfg,
        );
        assertFinitePmove(state, `crate_stack_t${t}`);
        if (state.velocity[2] > peakVz) peakVz = state.velocity[2];
        if (state.origin[2] > peakZ) peakZ = state.origin[2];
        if (state.origin[0] >= 108 && state.origin[2] >= 88 + 23.5 && state.onGround) {
          clearedUpperBunker = true;
          break;
        }
      }
      expect(clearedUpperBunker).toBe(true);
      expect(peakZ - 24).toBeGreaterThanOrEqual(88);
      expect(peakVz).toBeGreaterThan(340);
    }

    // 3. Low-ceiling step-up guard: stepping up under a ceiling clears stale upward V_DOWN_V[2]
    {
      const brushes: BspBrush[] = [
        makeBoxBrush(0, [-256, -256, -64], [512, 256, 0]),
        // 12u step at x = 40
        makeBoxBrush(1, [40, -256, 0], [300, 256, 12]),
        // Continuous low ceiling at z = 72 from x = -120..300 (60u above step; standing height 56u)
        makeBoxBrush(2, [-120, -256, 72], [300, 256, 120]),
      ];
      const collider = new BspCollider(wrapBrushesAsMap('w10_low_ceiling_step', brushes));
      const state = createPmoveState([-40, 0, 24.05]);
      state.velocity = [260, 0, 0];
      for (let t = 0; t < 45; t++) {
        const doJump = t === 6;
        stepPmove(
          collider,
          state,
          { forward: 1, right: 0, yaw: 0, pitch: 0, jump: doJump, crouch: false },
          SIM_DT,
          cfg,
        );
        assertFinitePmove(state, `low_ceil_t${t}`);
        // Once under the z=72 ceiling (originZ <= 40), velocity[2] must never remain stuck > 200 after head bonk
        if (state.origin[0] > 56 && state.origin[2] >= 39.5) {
          expect(state.velocity[2]).toBeLessThanOrEqual(200);
        }
      }
      expect(state.origin[0]).toBeGreaterThan(80);
    }
  });
});

describe('Wave 10 #2 — Ramp-Boost, Crouch-Slide Continuity & Steep-Slope Anti-Snag Parity', () => {
  it('projects upward ramp velocity cleanly and preserves 64Hz/128Hz crouch-slide momentum across 45° ramps while keeping >5u stairs blocked', () => {
    const cfg = PHYSICS_PRESETS.q2_plus_arena;
    const brushes: BspBrush[] = [
      makeBoxBrush(0, [-600, -256, -64], [1200, 256, 0]),
      // 45° sky-ramp rising 160u from x = 0..160
      makeRampBrush(1, 0, 160, -160, 160, 0, 160),
      // Upper deck behind ramp at z = 160
      makeBoxBrush(2, [160, -160, 0], [420, 160, 160]),
      // Separate 12u vertical stair lane at y in [180..250] (> crouchSlideStepSize = 5u)
      makeBoxBrush(3, [40, 180, 0], [200, 250, 12]),
    ];
    const collider = new BspCollider(wrapBrushesAsMap('w10_ramp_45', brushes));

    // 1. Standing run-up & strafe-speed ramp-boost launch project velocity smoothly upward
    {
      // Standard 300 u/s run projects cleanly onto 45° slope (v_z ≈ 300*0.5*1.01 = 151.5 u/s) and climbs to deck
      const state = createPmoveState([-160, 0, 24.05]);
      state.velocity = [300, 0, 0];
      let maxVz = 0;
      let maxZ = state.origin[2];
      for (let t = 0; t < 65; t++) {
        stepPmove(
          collider,
          state,
          { forward: 1, right: 0, yaw: 0, pitch: 0, jump: false, crouch: false },
          SIM_DT,
          cfg,
        );
        assertFinitePmove(state, `stand_ramp_t${t}`);
        if (state.velocity[2] > maxVz) maxVz = state.velocity[2];
        if (state.origin[2] > maxZ) maxZ = state.origin[2];
      }
      expect(maxVz).toBeGreaterThan(145);
      expect(maxZ - 24).toBeGreaterThan(158);

      // High-speed airborne strafe-jump entry (420 u/s) launches cleanly above ramp crest (vz > 200, oldSlopePhysics launch!)
      const boost = createPmoveState([-18, 0, 26], false);
      boost.velocity = [420, 0, 0];
      let boostMaxVz = 0;
      let boostMaxZ = boost.origin[2];
      for (let t = 0; t < 50; t++) {
        stepPmove(
          collider,
          boost,
          { forward: 1, right: 0, yaw: 0, pitch: 0, jump: false, crouch: false },
          SIM_DT,
          cfg,
        );
        assertFinitePmove(boost, `boost_ramp_t${t}`);
        if (boost.velocity[2] > boostMaxVz) boostMaxVz = boost.velocity[2];
        if (boost.origin[2] > boostMaxZ) boostMaxZ = boost.origin[2];
      }
      expect(boostMaxVz).toBeGreaterThan(200);
      expect(boostMaxZ - 24).toBeGreaterThan(165);
    }

    // 2. Fast 420 u/s crouch-slide up 45° ramp at BOTH 64Hz and 128Hz — zero 1-tick velocity snuff!
    const runCrouchRamp = (hz: number) => {
      const dt = 1 / hz;
      const state = createPmoveState([-24, 0, 24.05]);
      state.velocity = [420, 0, 0];
      let minSpd2d = Infinity;
      let maxSingleTickDrop = 0;
      let maxVz = 0;
      let maxZ = state.origin[2];
      let prevSpd = 420;
      let sawCrouchSlide = false;

      const ticks = Math.round(0.65 * hz);
      for (let t = 0; t < ticks; t++) {
        stepPmove(
          collider,
          state,
          { forward: 1, right: 0, yaw: 0, pitch: 0, jump: false, crouch: true },
          dt,
          cfg,
        );
        assertFinitePmove(state, `crouch_ramp_${hz}hz_t${t}`);
        if (state.crouchSliding) sawCrouchSlide = true;
        const spd2d = Math.hypot(state.velocity[0], state.velocity[1]);
        if (state.origin[0] > 0 && state.origin[0] < 152) {
          if (spd2d < minSpd2d) minSpd2d = spd2d;
          if (prevSpd - spd2d > maxSingleTickDrop) maxSingleTickDrop = prevSpd - spd2d;
        }
        if (state.velocity[2] > maxVz) maxVz = state.velocity[2];
        if (state.origin[2] > maxZ) maxZ = state.origin[2];
        prevSpd = spd2d;
      }
      return { sawCrouchSlide, minSpd2d, maxSingleTickDrop, maxVz, dZ: maxZ - 24.05 };
    };

    const r64 = runCrouchRamp(64);
    const r128 = runCrouchRamp(128);

    expect(r64.sawCrouchSlide).toBe(true);
    expect(r128.sawCrouchSlide).toBe(true);
    expect(r64.minSpd2d).toBeGreaterThan(340);
    expect(r128.minSpd2d).toBeGreaterThan(340);
    expect(r64.maxSingleTickDrop).toBeLessThan(25);
    expect(r128.maxSingleTickDrop).toBeLessThan(25);
    expect(r64.maxVz).toBeGreaterThan(320);
    expect(r64.dZ).toBeGreaterThan(158);
    expect(Math.abs(r64.dZ - r128.dZ)).toBeLessThan(20);

    // 3. Guard: vertical 12u stair (> crouchSlideStepSize = 5u) MUST stay blocked while actively crouch-sliding
    {
      const state = createPmoveState([4, 215, 24.05]);
      state.velocity = [340, 0, 0];
      let sawActiveSlideAtStair = false;
      for (let t = 0; t < 16; t++) {
        stepPmove(
          collider,
          state,
          { forward: 1, right: 0, yaw: 0, pitch: 0, jump: false, crouch: true },
          SIM_DT,
          cfg,
        );
        assertFinitePmove(state, `crouch_stair_block_t${t}`);
        if (state.crouchSliding) {
          sawActiveSlideAtStair = true;
          // While actively crouch-sliding, 12u vertical stair at x=40 blocks hull at x <= 24.1 on z=24 floor!
          expect(state.origin[0]).toBeLessThan(26);
          expect(state.origin[2]).toBeLessThan(26);
        }
      }
      expect(sawActiveSlideAtStair).toBe(true);
    }
  });

  it('glides smoothly along angled bevel bunkers while crouch-sliding and never embeds allsolid on steep 60° slopes', () => {
    const cfg = PHYSICS_PRESETS.q2_plus_arena;
    const brushes: BspBrush[] = [
      makeBoxBrush(0, [-600, -512, -64], [800, 512, 0]),
      // Angled 60° XY bevel bunker deflecting +X smoothly toward +X/-Y
      makeBevelBunkerBrush(1, [40, 60, 0], [280, 420, 96], -0.5, -Math.sqrt(3) / 2, 100, 200),
      // Steep 60° vertical wedge (normal.z = 0.5 < 0.7 PM_MIN_STEP_NORMAL) at y in [-380..-120]
      makeRampBrush(2, 60, 120, -380, -120, 0, 104),
    ];
    const collider = new BspCollider(wrapBrushesAsMap('w10_bevel_and_steep60', brushes));

    // 1. Crouch-slide along angled bevel bunker: preserves tangential speed with zero sticky lip snag
    {
      const state = createPmoveState([-40, 200, 24.05]);
      state.velocity = [360, 0, 0];
      let sawDeflectSlide = false;
      let maxTickDrop = 0;
      let prevSpd = 360;

      for (let t = 0; t < 65; t++) {
        stepPmove(
          collider,
          state,
          { forward: 1, right: 0, yaw: 0, pitch: 0, jump: false, crouch: true },
          SIM_DT,
          cfg,
        );
        assertFinitePmove(state, `bevel_slide_t${t}`);
        const spd2d = Math.hypot(state.velocity[0], state.velocity[1]);
        if (state.velocity[1] < -20 && state.origin[0] > 40) {
          sawDeflectSlide = true;
          expect(spd2d).toBeGreaterThan(PM_CROUCHSLIDE_STOPSPEED);
          if (prevSpd - spd2d > maxTickDrop) maxTickDrop = prevSpd - spd2d;
        }
        prevSpd = spd2d;
      }
      expect(sawDeflectSlide).toBe(true);
      expect(state.origin[0]).toBeGreaterThan(100);
      expect(state.origin[1]).toBeLessThan(180);
      expect(maxTickDrop).toBeLessThan(70);
    }

    // 2. Steep 60° slope (nz = 0.5 < 0.7): running, jumping, and sliding into it produces ZERO allsolid hull embeds
    {
      const state = createPmoveState([-20, -250, 24.05]);
      let embeds = 0;
      for (let t = 0; t < 96; t++) {
        stepPmove(
          collider,
          state,
          {
            forward: 1,
            right: t % 12 < 6 ? 0.4 : -0.4,
            yaw: 0,
            pitch: 0,
            jump: t % 16 === 0,
            crouch: t >= 48 && t < 72,
          },
          SIM_DT,
          cfg,
        );
        assertFinitePmove(state, `steep60_t${t}`);
        const maxs = state.ducked ? PLAYER_DUCK_MAXS : PLAYER_STAND_MAXS;
        const occ = collider.traceBox(PLAYER_MINS, maxs, state.origin, state.origin, MASK_PLAYERSOLID);
        if (occ.allsolid) embeds++;
      }
      expect(embeds).toBe(0);
    }
  });
});

describe('Wave 10 #3 — Moat / Water Exit (jitwaterjump) & Water-Ledge Uber Double-Jump Parity', () => {
  it('exits synthetic water ledges cleanly across 16u-48u heights, thin 12u rims, 45° oblique angles, shallow pools & low tunnels, while rejecting 72u walls, puddles & PLAYERCLIP fences', () => {
    const runPoolCase = (
      opts: Parameters<typeof buildWaterPoolMap>[0],
      yaw: number,
      preset: 'q2_plus_arena' | 'dp2_b48' = 'q2_plus_arena',
      startZ?: number,
      holdJumpInitially = false,
    ) => {
      const map = buildWaterPoolMap(opts);
      const collider = new BspCollider(map);
      const cfg = PHYSICS_PRESETS[preset];
      const depth = opts.poolDepth ?? 96;
      const z0 = startZ ?? Math.max(-depth + 25, -8);
      const state = createPmoveState([-48, 0, z0], false);

      let triggeredWaterJump = false;
      let exitedDry = false;
      let maxZ = z0;

      for (let t = 0; t < 160; t++) {
        stepPmove(
          collider,
          state,
          {
            forward: 1,
            right: 0,
            yaw,
            pitch: 0,
            jump: holdJumpInitially && t < 16,
            crouch: false,
          },
          SIM_DT,
          cfg,
        );
        assertFinitePmove(state, `pool_${opts.ledgeHeight}_t${t}`);
        if ((state.waterJumpTime ?? 0) > 0) triggeredWaterJump = true;
        if (state.origin[2] > maxZ) maxZ = state.origin[2];
        const expectedDryFloorZ =
          (opts.rimThickness ?? 256) < 64 ? opts.ledgeHeight - 4 : opts.ledgeHeight;
        if (
          triggeredWaterJump &&
          state.onGround &&
          (state.waterLevel ?? 0) === 0 &&
          state.origin[0] > 4 &&
          state.origin[2] >= expectedDryFloorZ + 23.5
        ) {
          exitedDry = true;
          break;
        }
      }
      return { triggeredWaterJump, exitedDry, maxZ, state };
    };

    // 1. Standard water-edge ledges 16u, 24u, 32u, 44u, 48u (fwd-only, both q2_plus_arena & dp2_b48)
    for (const ledgeHeight of [16, 24, 32, 44, 48]) {
      const res = runPoolCase({ ledgeHeight }, 0, 'q2_plus_arena');
      expect(res.triggeredWaterJump, `q2 ${ledgeHeight}u triggers jitwaterjump`).toBe(true);
      expect(res.exitedDry, `q2 ${ledgeHeight}u exits cleanly onto dry ledge`).toBe(true);
    }
    const b48Res = runPoolCase({ ledgeHeight: 36 }, 0, 'dp2_b48');
    expect(b48Res.triggeredWaterJump).toBe(true);
    expect(b48Res.exitedDry).toBe(true);

    // 2. Thin 12u pool rim, 45° oblique bank exit, shallow 24u pool, and 72u low tunnel
    const thinRim = runPoolCase({ ledgeHeight: 28, rimThickness: 12 }, 0);
    expect(thinRim.triggeredWaterJump).toBe(true);
    expect(thinRim.exitedDry).toBe(true);

    const oblique45 = runPoolCase({ ledgeHeight: 32 }, Math.PI / 4);
    expect(oblique45.triggeredWaterJump).toBe(true);
    expect(oblique45.exitedDry).toBe(true);

    const shallowPool = runPoolCase({ ledgeHeight: 24, poolDepth: 24 }, 0, 'q2_plus_arena', 1, true);
    expect(shallowPool.triggeredWaterJump).toBe(true);
    expect(shallowPool.exitedDry).toBe(true);

    const lowTunnel = runPoolCase({ ledgeHeight: 28, ceilingAboveLedge: 72 }, 0);
    expect(lowTunnel.triggeredWaterJump).toBe(true);
    expect(lowTunnel.exitedDry).toBe(true);

    // 3. Negative guards: 72u wall (>50u), 4u ankle puddle, and PLAYERCLIP fence MUST NOT trigger false waterjumps
    const tallWall = runPoolCase({ ledgeHeight: 72 }, 0);
    expect(tallWall.triggeredWaterJump).toBe(false);
    expect(tallWall.exitedDry).toBe(false);

    const puddle = runPoolCase({ ledgeHeight: 28, poolDepth: 4 }, 0, 'q2_plus_arena', 20.1, false);
    expect(puddle.triggeredWaterJump).toBe(false);

    const fence = runPoolCase({ ledgeHeight: 24, playerclipFence: true }, 0);
    expect(fence.triggeredWaterJump).toBe(false);
    expect(fence.exitedDry).toBe(false);
  });

  it('honors Jump release during waterJumpTime so landing on a 44u water lip chains an authentic uber double-jump with zero eaten inputs', () => {
    // 44u dry water lip: swimming waist-deep (z=-8, no pre-jump) triggers jitwaterjump (vz=350),
    // steps onto 44u lip while vz <= 180, and releasing Jump during waterJumpTime clears jumpHeld
    // so re-pressing Jump stacks an authentic ~400+ u/s water-ledge uber double-jump!
    const map = buildWaterPoolMap({ ledgeHeight: 44, poolDepth: 96 });
    const collider = new BspCollider(map);
    const cfg = PHYSICS_PRESETS.q2_plus_arena;

    const state = createPmoveState([-40, 0, -8], false);
    // Simulate player arriving at pool wall with jumpHeld already true from a prior jump/swim
    state.jumpHeld = true;

    let sawWaterJumpTick = -1;
    let verifiedJumpHeldCleared = false;
    let firedUberJump = false;
    let peakVz = 0;
    let peakZ = state.origin[2];

    for (let t = 0; t < 160; t++) {
      // Keep jumpHeld=true until waterJumpTime triggers, then release for 4 ticks during waterJumpTime
      // (verifying jumpHeld clears!), then press Jump so lip touchdown stacks the uber double-jump!
      let pressJump = false;
      if (sawWaterJumpTick < 0) {
        pressJump = false;
      } else if (t < sawWaterJumpTick + 4) {
        pressJump = false;
      } else if (!firedUberJump) {
        pressJump = true;
      }

      if (sawWaterJumpTick < 0) {
        // Hold stale jumpHeld=true right up until waterJumpTime triggers so the release MUST occur during waterJumpTime
        state.jumpHeld = true;
      }

      stepPmove(
        collider,
        state,
        { forward: 1, right: 0, yaw: 0, pitch: 0, jump: pressJump, crouch: false },
        SIM_DT,
        cfg,
      );
      assertFinitePmove(state, `uber_water_dj_t${t}`);

      if (sawWaterJumpTick < 0 && (state.waterJumpTime ?? 0) > 0) {
        sawWaterJumpTick = t;
      }
      if (sawWaterJumpTick >= 0 && !pressJump && (state.waterJumpTime ?? 0) > 0) {
        // Critical fix check: jumpHeld MUST clear even while waterJumpTime > 0!
        expect(state.jumpHeld).toBe(false);
        verifiedJumpHeldCleared = true;
      }
      if (
        sawWaterJumpTick >= 0 &&
        verifiedJumpHeldCleared &&
        pressJump &&
        state.origin[0] > -16 &&
        state.velocity[2] > 370
      ) {
        firedUberJump = true;
      }
      if (state.velocity[2] > peakVz) peakVz = state.velocity[2];
      if (state.origin[2] > peakZ) peakZ = state.origin[2];
    }

    expect(sawWaterJumpTick).toBeGreaterThanOrEqual(0);
    expect(verifiedJumpHeldCleared).toBe(true);
    expect(firedUberJump).toBe(true);
    // Dry 44u ledge feet = 44u -> single jump reaches 89.55u feet; uber DJ stacks ~407 u/s & ~154u feet!
    expect(peakVz).toBeGreaterThan(380);
    expect(peakZ - 24).toBeGreaterThan(140);
  });
});

describe('Wave 10 #4 — Real Mounted BSP Movement Sweeps (Conditional on LOCAL_PBALL_DIR)', () => {
  it('pbcup.bsp: executes authentic crate/bunker double-jump stack (#27) and step/floor sweep with zero embeds', () => {
    const map = loadLocalBspMap('pbcup');
    if (!map) return;

    const collider = new BspCollider(map);
    const cfg = PHYSICS_PRESETS.q2_plus_arena;

    // 1. Double-jump stack over pbcup brush #27 ([80..112, 128..136, 48..112], 64u lip above z=48 floor)
    const state = createPmoveState([24, 132, 72.1], false);
    for (let t = 0; t < 6; t++) {
      stepPmove(
        collider,
        state,
        { forward: 0, right: 0, yaw: 0, pitch: 0, jump: false, crouch: false },
        SIM_DT,
        cfg,
      );
    }
    expect(state.onGround).toBe(true);
    const startZ = state.origin[2];
    let maxZ = startZ;
    let maxVz = 0;
    let embeds = 0;

    for (let t = 0; t < 110; t++) {
      const doJump = state.onGround && !state.jumpHeld;
      stepPmove(
        collider,
        state,
        { forward: 1, right: 0, yaw: 0, pitch: 0, jump: doJump, crouch: false },
        SIM_DT,
        cfg,
      );
      assertFinitePmove(state, `pbcup_dj_t${t}`);
      if (state.origin[2] > maxZ) maxZ = state.origin[2];
      if (state.velocity[2] > maxVz) maxVz = state.velocity[2];
      const occ = collider.traceBox(
        PLAYER_MINS,
        PLAYER_STAND_MAXS,
        state.origin,
        state.origin,
        MASK_PLAYERSOLID,
      );
      if (occ.allsolid) embeds++;
    }
    expect(maxZ - startZ).toBeGreaterThan(80);
    expect(maxVz).toBeGreaterThan(250);
    expect(state.origin[0]).toBeGreaterThan(112);
    expect(embeds).toBe(0);

    // 2. Step/platform sweep across pbcup upper deck (#68 step area)
    const deckTr = collider.traceBox(
      PLAYER_MINS,
      PLAYER_STAND_MAXS,
      [-340, 520, 200],
      [-340, 520, 100],
      MASK_PLAYERSOLID,
    );
    const stepState = createPmoveState([-340, 520, deckTr.endpos[2] + 0.1], true);
    for (let t = 0; t < 60; t++) {
      stepPmove(
        collider,
        stepState,
        { forward: 1, right: 0, yaw: 0, pitch: 0, jump: false, crouch: false },
        SIM_DT,
        cfg,
      );
      assertFinitePmove(stepState, `pbcup_step_t${t}`);
    }
    expect(stepState.origin[0]).toBeGreaterThan(-160);
    expect(stepState.onGround).toBe(true);
  });

  it('castle1.bsp: climbs real castle ramps (#260/#261), exits east moat onto dry ground, and rejects PLAYERCLIP waterfall fence (#212)', () => {
    const map = loadLocalBspMap('castle1');
    if (!map) return;

    const collider = new BspCollider(map);
    const cfg = PHYSICS_PRESETS.q2_plus_arena;

    // 1. Castle ramp #260 (southward uphill) & #261 (northward uphill)
    for (const rampCase of [
      { label: 'ramp260', start: [1984, 1928, -88] as Vec3, yaw: -Math.PI / 2, minDz: 45 },
      { label: 'ramp261', start: [1456, 1560, -88] as Vec3, yaw: Math.PI / 2, minDz: 40 },
    ]) {
      const tr = collider.traceBox(
        PLAYER_MINS,
        PLAYER_STAND_MAXS,
        [rampCase.start[0], rampCase.start[1], rampCase.start[2] + 16],
        [rampCase.start[0], rampCase.start[1], rampCase.start[2] - 64],
        MASK_PLAYERSOLID,
      );
      const state = createPmoveState(
        [rampCase.start[0], rampCase.start[1], tr.endpos[2] + 0.1],
        true,
      );
      state.velocity = [Math.cos(rampCase.yaw) * 320, Math.sin(rampCase.yaw) * 320, 0];
      const z0 = state.origin[2];
      let maxZ = z0;
      let maxVz = 0;

      for (let t = 0; t < 60; t++) {
        stepPmove(
          collider,
          state,
          { forward: 1, right: 0, yaw: rampCase.yaw, pitch: 0, jump: false, crouch: false },
          SIM_DT,
          cfg,
        );
        assertFinitePmove(state, `castle1_${rampCase.label}_t${t}`);
        if (state.origin[2] > maxZ) maxZ = state.origin[2];
        if (state.velocity[2] > maxVz) maxVz = state.velocity[2];
      }
      expect(maxZ - z0, `castle1 ${rampCase.label} rise`).toBeGreaterThan(rampCase.minDz);
      expect(maxVz, `castle1 ${rampCase.label} upward vz`).toBeGreaterThan(115);
    }

    // 2. East moat dry exit (wb#477 bank climb onto dry castle yard)
    {
      const state = createPmoveState([1150, 448, -156], false);
      let exitedDry = false;
      for (let t = 0; t < 120; t++) {
        stepPmove(
          collider,
          state,
          { forward: 1, right: 0, yaw: Math.PI, pitch: 0, jump: false, crouch: false },
          SIM_DT,
          cfg,
        );
        assertFinitePmove(state, `castle1_moat_t${t}`);
        if (state.onGround && (state.waterLevel ?? 0) === 0 && state.origin[2] > -154) {
          exitedDry = true;
          break;
        }
      }
      expect(exitedDry).toBe(true);
    }

    // 3. North waterfall moat PLAYERCLIP fence (#212 at y=2976..2992): must NOT false-trigger jitwaterjump over clip fence
    {
      const state = createPmoveState([320, 3040, -24], false);
      let falseWaterJump = false;
      for (let t = 0; t < 100; t++) {
        stepPmove(
          collider,
          state,
          { forward: 1, right: 0, yaw: -Math.PI / 2, pitch: 0, jump: false, crouch: false },
          SIM_DT,
          cfg,
        );
        assertFinitePmove(state, `castle1_clip212_t${t}`);
        if ((state.waterJumpTime ?? 0) > 0) falseWaterJump = true;
      }
      expect(falseWaterJump).toBe(false);
      // Stopped cleanly on water side of #212 fence (y >= 2992 + 16 - 1)
      expect(state.origin[1]).toBeGreaterThanOrEqual(3006);
    }
  });

  it('airtime.bsp: maintains high-speed 64Hz & 128Hz crouch-slide boost up 45° sky-ramp #56 with zero velocity snuffing', () => {
    const map = loadLocalBspMap('airtime');
    if (!map) return;

    const collider = new BspCollider(map);
    const cfg = PHYSICS_PRESETS.q2_plus_arena;

    const runSkyRamp = (hz: number) => {
      const dt = 1 / hz;
      const state = createPmoveState([-1000, -128, 24.1], true);
      state.velocity = [-420, 0, 0];
      let minSpd2d = Infinity;
      let maxDrop = 0;
      let maxVz = 0;
      let maxZ = state.origin[2];
      let prevSpd = 420;

      const ticks = Math.round(0.65 * hz);
      for (let t = 0; t < ticks; t++) {
        stepPmove(
          collider,
          state,
          { forward: 1, right: 0, yaw: Math.PI, pitch: 0, jump: false, crouch: true },
          dt,
          cfg,
        );
        assertFinitePmove(state, `airtime_ramp56_${hz}hz_t${t}`);
        const spd2d = Math.hypot(state.velocity[0], state.velocity[1]);
        if (state.origin[0] < -1024 && state.origin[0] > -1200) {
          if (spd2d < minSpd2d) minSpd2d = spd2d;
          if (prevSpd - spd2d > maxDrop) maxDrop = prevSpd - spd2d;
        }
        if (state.velocity[2] > maxVz) maxVz = state.velocity[2];
        if (state.origin[2] > maxZ) maxZ = state.origin[2];
        prevSpd = spd2d;
      }
      return { minSpd2d, maxDrop, maxVz, dZ: maxZ - 24.1 };
    };

    const r64 = runSkyRamp(64);
    const r128 = runSkyRamp(128);

    expect(r64.minSpd2d).toBeGreaterThan(350);
    expect(r128.minSpd2d).toBeGreaterThan(350);
    expect(r64.maxDrop).toBeLessThan(20);
    expect(r64.maxVz).toBeGreaterThan(340);
    expect(r64.dZ).toBeGreaterThan(170);
    expect(Math.abs(r64.dZ - r128.dZ)).toBeLessThan(25);
  });

  it('blitz.bsp: executes smooth sustained speedball crouch-slides and angled bunker sweeps with zero embeds or hitching', () => {
    const map = loadLocalBspMap('blitz');
    if (!map) return;

    const collider = new BspCollider(map);
    const cfg = PHYSICS_PRESETS.q2_plus_arena;

    // 1. Open speedball lane sustained crouch-slide
    {
      const state = createPmoveState([420, 200, 16.1], true);
      state.velocity = [-350, 0, 0];
      let slideTicks = 0;
      let maxTickDrop = 0;
      let prevSpd = 350;
      for (let t = 0; t < 60; t++) {
        stepPmove(
          collider,
          state,
          { forward: 1, right: 0, yaw: Math.PI, pitch: 0, jump: false, crouch: true },
          SIM_DT,
          cfg,
        );
        assertFinitePmove(state, `blitz_lane_t${t}`);
        if (state.crouchSliding) slideTicks++;
        const spd = Math.hypot(state.velocity[0], state.velocity[1]);
        if (prevSpd - spd > maxTickDrop) maxTickDrop = prevSpd - spd;
        prevSpd = spd;
        expect(state.onGround).toBe(true);
      }
      expect(slideTicks).toBeGreaterThanOrEqual(30);
      expect(420 - state.origin[0]).toBeGreaterThan(140);
      expect(maxTickDrop).toBeLessThan(20);
    }

    // 2. Angled bunker lip crouch-slide sweep near mid-field dorito bunkers (#113/#372)
    {
      const state = createPmoveState([180, 90, 16.1], true);
      const yaw = Math.PI + 0.35;
      state.velocity = [Math.cos(yaw) * 340, Math.sin(yaw) * 340, 0];
      let embeds = 0;
      let slid = false;
      for (let t = 0; t < 45; t++) {
        stepPmove(
          collider,
          state,
          { forward: 1, right: 0, yaw, pitch: 0, jump: false, crouch: true },
          SIM_DT,
          cfg,
        );
        assertFinitePmove(state, `blitz_bunker_t${t}`);
        if (state.crouchSliding) slid = true;
        const maxs = state.ducked ? PLAYER_DUCK_MAXS : PLAYER_STAND_MAXS;
        const occ = collider.traceBox(
          PLAYER_MINS,
          maxs,
          state.origin,
          state.origin,
          MASK_PLAYERSOLID,
        );
        if (occ.allsolid) embeds++;
      }
      expect(slid).toBe(true);
      expect(embeds).toBe(0);
    }
  });

  it('midnight2.bsp: exits real river onto dry bank via jitwaterjump and sweeps steep slope #8 with zero allsolid embeds', () => {
    const map = loadLocalBspMap('midnight2');
    if (!map) return;

    const collider = new BspCollider(map);
    const cfg = PHYSICS_PRESETS.q2_plus_arena;

    // 1. River jitwaterjump exits onto dry ground (originZ >= 115, onGround === true, waterLevel === 0)
    for (const start of [
      [-780, -160, 56] as Vec3,
      [-720, -220, 56] as Vec3,
    ]) {
      const state = createPmoveState(start, false);
      let triggeredWaterJump = false;
      let exitedDry = false;
      for (let t = 0; t < 120; t++) {
        stepPmove(
          collider,
          state,
          { forward: 1, right: 0, yaw: Math.PI / 2, pitch: 0, jump: false, crouch: false },
          SIM_DT,
          cfg,
        );
        assertFinitePmove(state, `midnight2_river_t${t}`);
        if ((state.waterJumpTime ?? 0) > 0) triggeredWaterJump = true;
        if (
          triggeredWaterJump &&
          state.onGround &&
          (state.waterLevel ?? 0) === 0 &&
          state.origin[2] >= 115
        ) {
          exitedDry = true;
          break;
        }
      }
      expect(triggeredWaterJump, `midnight2 river ${start} triggered jitwaterjump`).toBe(true);
      expect(exitedDry, `midnight2 river ${start} reached dry ground`).toBe(true);
    }

    // 2. Steep angled slope #8 (nz ~ 0.51 < 0.7): zero allsolid hull embeds
    {
      const state = createPmoveState([-250, -280, 64], false);
      for (let t = 0; t < 15; t++) {
        stepPmove(
          collider,
          state,
          { forward: 0, right: 0, yaw: -Math.PI / 2, pitch: 0, jump: false, crouch: false },
          SIM_DT,
          cfg,
        );
      }
      let embeds = 0;
      for (let t = 0; t < 80; t++) {
        stepPmove(
          collider,
          state,
          { forward: 1, right: 0, yaw: -Math.PI / 2, pitch: 0, jump: t % 20 === 0, crouch: false },
          SIM_DT,
          cfg,
        );
        assertFinitePmove(state, `midnight2_slope8_t${t}`);
        const occ = collider.traceBox(
          PLAYER_MINS,
          PLAYER_STAND_MAXS,
          state.origin,
          state.origin,
          MASK_PLAYERSOLID,
        );
        if (occ.allsolid) embeds++;
      }
      expect(embeds).toBe(0);
    }
  });
});

describe('Wave 10 #5 — 3-2-1 Breakout Round Countdown Invariants (elim, duel, ctf) & P1-02 Preservation', () => {
  const COUNTDOWN_TICKS = Math.round((ROUND_COUNTDOWN_MS / 1000) * SIM_TICK_RATE); // 192 ticks @ 64Hz

  it('aligns spawns, clears stray projectiles/grenades, enforces zero XY drift / zero ammo-CO2-grenade-smoke leakage / zero tags across all 191 frozen ticks, and releases on exact tick 192 (elim, duel, ctf)', () => {
    const map = buildBuiltinSpeedballMap();
    expect(COUNTDOWN_TICKS).toBe(192);

    for (const mode of ['elim', 'duel', 'ctf'] as const) {
      const world = new MatchWorld(`w10_breakout_${mode}`, `Breakout_${mode}`, map, mode, {
        ruleset: 'classic_dp2_golden',
        lagCompMode: 'off',
        smokeGrenadesEnabled: true,
      });
      const p1 = world.addPlayer('h1', 'BreakAlpha', false, 1);
      const p2 = world.addPlayer('h2', 'BreakBravo', false, 2);

      // Drain any initial countdown so we can dirty player state & launch stray projectiles/grenades
      world.roundCountdownMs = 0;
      p1.pmove.origin = [-240, 260, 48];
      p1.pmove.velocity = [220, -140, 120];
      p1.pmove.onGround = false;
      p1.ammo = 17;
      p1.co2 = 25;
      p1.gunHeat = 0.85;
      p1.grenades = 0;
      p1.smokeGrenades = 0;
      p2.pmove.origin = [-120, 260, 24.05];
      p2.pmove.velocity = [0, 0, 0];

      // Fire a stray shot aimed straight at p2 and throw a live grenade right before triggering 3-2-1 breakout!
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
      expect(world.projectiles.length).toBeGreaterThan(0);

      // In CTF, also place p1 right beside Team 2's flag (clear above flag deck) to verify zero flag grabs during freeze!
      const t2Flag = mode === 'ctf' ? world.flags.find((f) => f.team === 2) : undefined;
      if (t2Flag) {
        p1.pmove.origin = [t2Flag.origin[0], t2Flag.origin[1], t2Flag.origin[2] + 32];
      }

      // Trigger fresh 3-2-1 breakout countdown
      world.startRoundCountdown(ROUND_COUNTDOWN_MS);
      expect(world.roundCountdownMs).toBe(ROUND_COUNTDOWN_MS);
      expect(world.projectiles.length, `${mode}: stray projectiles cleared`).toBe(0);
      expect(world.grenades.length, `${mode}: stray grenades cleared`).toBe(0);
      expect(world.smokeClouds.length, `${mode}: stray smoke cleared`).toBe(0);

      // Clean alignment & fresh loadout reset
      expect(p1.pmove.onGround, `${mode}: settled on ground`).toBe(true);
      expect(p1.pmove.velocity, `${mode}: zeroed velocity`).toEqual([0, 0, 0]);
      expect(p1.ammo, `${mode}: full fresh hopper`).toBe(p1.hopperMax);
      expect(p1.co2, `${mode}: full fresh CO2`).toBe(p1.co2Max);
      expect(p1.gunHeat, `${mode}: zero gunHeat`).toBe(0);
      expect(p1.grenades, `${mode}: full grenades`).toBe(MAX_GRENADES);
      expect(p1.smokeGrenades, `${mode}: full smoke`).toBe(SMOKE_START_COUNT);
      expect(p1.pendingGrenadeCookMs, `${mode}: zero pending cook`).toBe(0);

      const lockedX = p1.pmove.origin[0];
      const lockedY = p1.pmove.origin[1];
      const startAmmo = p1.ammo;
      const startCo2 = p1.co2;
      const startGrenades = p1.grenades;
      const startSmoke = p1.smokeGrenades;

      // Direct action calls MUST be rejected during freeze
      expect(world.throwGrenade('h1'), `${mode}: direct throwGrenade blocked`).toBe(false);
      expect(world.throwSmoke('h1'), `${mode}: direct throwSmoke blocked`).toBe(false);
      expect(world.emptyCo2('h1'), `${mode}: direct emptyCo2 blocked`).toBe(false);
      expect(world.dropItem('h1', 'grenade'), `${mode}: direct dropItem blocked`).toBe(false);

      // Spam movement, jump, fire, cooked grenade & smoke while aiming across all 191 frozen ticks!
      let seq = 10;
      for (let t = 1; t < COUNTDOWN_TICKS; t++) {
        const targetYaw = 0.05 * Math.sin(t * 0.1);
        const targetPitch = 0.03 * Math.cos(t * 0.1);
        world.applyHumanInput('h1', {
          seq: ++seq,
          dtMs: 16,
          forward: 1,
          right: 1,
          yaw: targetYaw,
          pitch: targetPitch,
          jump: true,
          crouch: false,
          fire: true,
          throwGrenade: true,
          grenadeCookMs: 1200,
          throwSmoke: true,
        });
        const res = world.step();

        expect(world.roundCountdownMs, `${mode} tick ${t}: still frozen`).toBeGreaterThan(0);
        expect(p1.yaw, `${mode} tick ${t}: yaw preserved`).toBeCloseTo(targetYaw, 5);
        expect(p1.pitch, `${mode} tick ${t}: pitch preserved`).toBeCloseTo(targetPitch, 5);
        expect(p1.pmove.origin[0], `${mode} tick ${t}: zero X drift`).toBe(lockedX);
        expect(p1.pmove.origin[1], `${mode} tick ${t}: zero Y drift`).toBe(lockedY);
        expect(p1.pmove.velocity[0], `${mode} tick ${t}: zero vx`).toBe(0);
        expect(p1.pmove.velocity[1], `${mode} tick ${t}: zero vy`).toBe(0);
        expect(p1.ammo, `${mode} tick ${t}: zero ammo burn`).toBe(startAmmo);
        expect(p1.co2, `${mode} tick ${t}: zero CO2 burn`).toBe(startCo2);
        expect(p1.gunHeat, `${mode} tick ${t}: zero gun heat`).toBe(0);
        expect(p1.grenades, `${mode} tick ${t}: zero grenade burn`).toBe(startGrenades);
        expect(p1.smokeGrenades, `${mode} tick ${t}: zero smoke burn`).toBe(startSmoke);
        expect(p1.pendingGrenadeCookMs, `${mode} tick ${t}: zero pre-cook leakage`).toBe(0);
        expect(world.projectiles.length, `${mode} tick ${t}: zero projectiles`).toBe(0);
        expect(world.grenades.length, `${mode} tick ${t}: zero grenades`).toBe(0);
        expect(world.smokeClouds.length, `${mode} tick ${t}: zero smoke clouds`).toBe(0);
        expect(res.tickSplats.length, `${mode} tick ${t}: zero splats`).toBe(0);
        expect(p2.alive, `${mode} tick ${t}: opponent untagged`).toBe(true);
        if (t2Flag) {
          expect(t2Flag.state, `${mode} tick ${t}: flag untouched during freeze`).toBe('home');
          expect(p1.carryingFlagId, `${mode} tick ${t}: no flag carry during freeze`).toBeNull();
        }
      }

      // Move p1 to open runway on tick 191 (still frozen, keeping lockedX/Y clean) before exact tick 192 release
      // Keep yaw=0, forward=1, jump=false, fire=true, throwGrenade=true, throwSmoke=true STILL held across Break!
      // (Note: reset p1 to open runway before testing exact-tick sprint so CTF base walls don't block +X!)
      p1.pmove.origin = [-400, 260, 24.05];
      p1.pmove.velocity = [0, 0, 0];
      p1.pmove.onGround = true;
      const preBreakX = p1.pmove.origin[0];

      world.applyHumanInput('h1', {
        seq: ++seq,
        dtMs: 16,
        forward: 1,
        right: 0,
        yaw: 0,
        pitch: 0,
        jump: false,
        crouch: false,
        fire: true,
        throwGrenade: true,
        grenadeCookMs: 1200,
        throwSmoke: true,
      });

      // EXACT TICK 192: roundCountdownMs hits 0 -> immediate zero-lag sprint release, zero frame-1 misfire/pre-cooked throw!
      const breakRes = world.step();
      expect(world.roundCountdownMs, `${mode}: exact tick 192 hits 0`).toBe(0);
      expect(world.roundStartMs, `${mode}: roundStartMs stamped on exact breakout tick`).toBe(
        world.serverTimeMs,
      );
      const snap = world.buildSnapshot([], []);
      expect(snap.roundCountdownMs, `${mode}: snapshot reports 0`).toBe(0);
      expect(
        snap.announcements.some((a) => a.text.includes('Break!')),
        `${mode}: Break! announcement emitted`,
      ).toBe(true);

      // Zero 1-tick lag & zero velocity spike: 1-tick ground accel from 0 @ 64Hz = PM_ACCELERATE(10) * (1/64) * 300 = 46.875 u/s -> dx ≈ 0.7324u
      expect(p1.pmove.velocity[0], `${mode}: immediate tick-192 ground acceleration`).toBeCloseTo(
        46.875,
        1,
      );
      expect(p1.pmove.origin[0] - preBreakX, `${mode}: immediate tick-192 XY displacement`).toBeCloseTo(
        46.875 * SIM_DT,
        2,
      );

      // Zero frame-1 misfire or leaked grenade/smoke from countdown-held inputs!
      expect(breakRes.tickShotEvents.length, `${mode}: zero frame-1 misfire`).toBe(0);
      expect(world.projectiles.length, `${mode}: zero frame-1 projectiles`).toBe(0);
      expect(p1.ammo, `${mode}: ammo untouched on tick 192`).toBe(startAmmo);
      expect(world.grenades.length, `${mode}: zero countdown-held grenade throw on tick 192`).toBe(0);
      expect(p1.grenades, `${mode}: grenades untouched on tick 192`).toBe(startGrenades);
      expect(p1.smokeGrenades, `${mode}: smoke untouched on tick 192`).toBe(startSmoke);

      // Continuing to hold throwGrenade/throwSmoke on tick 193 without releasing STILL must not throw!
      world.applyHumanInput('h1', {
        seq: ++seq,
        dtMs: 16,
        forward: 0,
        right: 0,
        yaw: 0,
        pitch: 0,
        jump: false,
        crouch: false,
        fire: false,
        throwGrenade: true,
        grenadeCookMs: 1200,
        throwSmoke: true,
      });
      world.step();
      expect(world.grenades.length, `${mode}: still-held grenade blocked until release`).toBe(0);
      expect(p1.grenades, `${mode}: grenade count intact while still held`).toBe(startGrenades);
      expect(p1.smokeGrenades, `${mode}: smoke count intact while still held`).toBe(startSmoke);

      // Releasing & pressing fresh uncooked grenade launches with FULL ~1500ms fuse (zero pre-cook leakage!)
      world.applyHumanInput('h1', {
        seq: ++seq,
        dtMs: 16,
        forward: 0,
        right: 0,
        yaw: 0,
        pitch: 0,
        jump: false,
        crouch: false,
        fire: false,
        throwGrenade: false,
        throwSmoke: false,
      });
      world.step();
      world.applyHumanInput('h1', {
        seq: ++seq,
        dtMs: 16,
        forward: 0,
        right: 0,
        yaw: 0,
        pitch: 0.15,
        jump: false,
        crouch: false,
        fire: false,
        throwGrenade: true,
        grenadeCookMs: 0,
        throwSmoke: false,
      });
      let detonateTicks = -1;
      for (let t = 1; t <= 130; t++) {
        const gRes = world.step();
        if (t === 1) {
          expect(p1.grenades, `${mode}: fresh grenade thrown`).toBe(startGrenades - 1);
          world.applyHumanInput('h1', {
            seq: ++seq,
            dtMs: 16,
            forward: 0,
            right: 0,
            yaw: 0,
            pitch: 0.15,
            jump: false,
            crouch: false,
            fire: false,
            throwGrenade: false,
            throwSmoke: false,
          });
        }
        if (gRes.tickGrenadeEvents.some((ev) => ev.kind === 'detonate')) {
          detonateTicks = t;
          break;
        }
      }
      const expectedFuseTicks = Math.round((GRENADE_FUSE_MS / 1000) * SIM_TICK_RATE);
      expect(detonateTicks, `${mode}: full ~1500ms fuse`).toBeGreaterThanOrEqual(
        expectedFuseTicks - 3,
      );
      expect(detonateTicks, `${mode}: full ~1500ms fuse upper bound`).toBeLessThanOrEqual(
        expectedFuseTicks + 4,
      );
    }
  });

  it('launches immediate exact-tick jump on Break!, transitions scrim halftime -> live cleanly at tick 192, and preserves P1-02 elim & duel anti-resurrect', () => {
    const map = buildBuiltinSpeedballMap();

    // 1. Holding Jump at tick 192 jumps immediately on tick 192 (zero 1-tick lag!)
    {
      const world = new MatchWorld('w10_jump_break', 'JumpBreak', map, 'ctf');
      const p1 = world.addPlayer('h1', 'Jumper', false, 1);
      world.addPlayer('h2', 'Opp', false, 2);
      world.startRoundCountdown(ROUND_COUNTDOWN_MS);
      p1.pmove.origin = [-400, 260, 24.05];
      p1.pmove.velocity = [0, 0, 0];
      p1.pmove.onGround = true;

      for (let t = 1; t < COUNTDOWN_TICKS; t++) {
        world.applyHumanInput('h1', {
          seq: t,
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
        expect(p1.pmove.onGround).toBe(true);
        expect(p1.pmove.velocity[2]).toBe(0);
      }

      // Tick 192: jump executes immediately!
      world.applyHumanInput('h1', {
        seq: COUNTDOWN_TICKS,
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
      expect(world.roundCountdownMs).toBe(0);
      expect(p1.pmove.onGround).toBe(false);
      expect(p1.pmove.velocity[2]).toBeGreaterThan(250);
    }

    // 2. Scrim halftime -> live transitions on exact tick 192 with zero stuck tick and immediate movement
    {
      const world = new MatchWorld('w10_scrim_ht', 'ScrimHT', map, 'elim');
      const p1 = world.addPlayer('h1', 'ScrimAlpha', false, 1);
      const p2 = world.addPlayer('h2', 'ScrimBravo', false, 2);
      world.enableScrim('w10-ht-test', { halftimeAtScore: 1, readyRequired: true });
      expect(world.setScrimReady('h1', true).ok).toBe(true);
      const ready2 = world.setScrimReady('h2', true);
      expect(ready2.ok).toBe(true);
      expect(ready2.started).toBe(true);
      expect(world.scrim?.phase).toBe('live');

      // Drain initial scrim live countdown
      for (let t = 0; t < COUNTDOWN_TICKS; t++) world.step();
      expect(world.roundCountdownMs).toBe(0);
      expect(world.scrim?.phase).toBe('live');

      // Win Round 1 for Team 1 -> triggers authentic halftimeAtScore=1 -> halftime + 3-2-1 breakout countdown!
      p2.alive = false;
      p2.dynRef.alive = false;
      p2.eliminatedThisRound = true;
      world.step();
      expect(world.scrim?.phase).toBe('halftime');
      expect(world.roundCountdownMs).toBe(ROUND_COUNTDOWN_MS);

      p1.pmove.origin = [-400, 260, 24.05];
      p1.pmove.velocity = [0, 0, 0];
      p1.pmove.onGround = true;

      for (let t = 1; t < COUNTDOWN_TICKS; t++) {
        world.applyHumanInput('h1', {
          seq: 100 + t,
          dtMs: 16,
          forward: 1,
          right: 0,
          yaw: 0,
          pitch: 0,
          jump: false,
          crouch: false,
          fire: true,
        });
        world.step();
        expect(world.scrim?.phase).toBe('halftime');
        expect(p1.pmove.origin[0]).toBe(-400);
        expect(world.projectiles.length).toBe(0);
      }

      // Exact tick 192: halftime -> live + immediate movement!
      world.applyHumanInput('h1', {
        seq: 100 + COUNTDOWN_TICKS,
        dtMs: 16,
        forward: 1,
        right: 0,
        yaw: 0,
        pitch: 0,
        jump: false,
        crouch: false,
        fire: false,
      });
      world.step();
      expect(world.roundCountdownMs).toBe(0);
      expect(world.scrim?.phase).toBe('live');
      expect(p1.pmove.velocity[0]).toBeGreaterThan(40);
      expect(p1.pmove.origin[0]).toBeGreaterThan(-399.5);
    }

    // 3. Elim & Duel Round 2 breakout announcement + P1-02 anti-resurrect preservation
    for (const mode of ['elim', 'duel'] as const) {
      const world = new MatchWorld(`w10_p102_${mode}`, `P102_${mode}`, map, mode, {
        ruleset: 'q2_un_nerfed',
        lagCompMode: 'off',
      });
      const p1 = world.addPlayer('h1', 'One', false, 1);
      const p2 = world.addPlayer('h2', 'Two', false, 2);
      const p3 = world.addPlayer('h3', 'Three', false, 2);
      for (let t = 0; t < COUNTDOWN_TICKS && world.roundCountdownMs > 0; t++) world.step();
      expect(world.roundState).toBe('active');
      expect(world.roundCountdownMs).toBe(0);

      // Advance past 2.5s mid-round spawn grace
      const graceTicks = Math.ceil(2.7 * SIM_TICK_RATE);
      for (let t = 0; t < graceTicks && world.roundState === 'active'; t++) world.step();
      expect(world.serverTimeMs - world.roundStartMs).toBeGreaterThan(2500);

      // P1-02 check A: mid-round past-grace team switch MUST NOT resurrect alive mid-round!
      expect(world.joinTeam('h2', 1)).toBe(true);
      expect(p2.team).toBe(1);
      expect(p2.alive).toBe(false);
      expect(p2.eliminatedThisRound).toBe(true);
      expect(p2.spectateMode).not.toBe('none');

      // Eliminate remaining Team 2 player p3 to end Round 1 -> enter intermission -> Round 2 3-2-1 countdown
      p3.alive = false;
      p3.dynRef.alive = false;
      p3.eliminatedThisRound = true;
      world.step();
      expect(world.roundState).toBe('intermission');

      // P1-02 check B: eliminated player switching teams during intermission STILL does not resurrect until Round 2 starts!
      expect(world.joinTeam('h3', 1)).toBe(true);
      expect(p3.alive).toBe(false);

      // Move p3 back to Team 2 so Round 2 has opponents on both teams
      expect(world.joinTeam('h3', 2)).toBe(true);

      const intermMs =
        mode === 'duel' ? DUEL_INTERMISSION_MS : world.getRuleset().elimIntermissionMs;
      const intermTicks = Math.ceil(((intermMs + 100) / 1000) * SIM_TICK_RATE);
      for (let t = 0; t < intermTicks && world.roundState === 'intermission'; t++) world.step();

      // Round 2 enters frozen 3-2-1 countdown cleanly: all players alive, NO premature "Round 2 — GO!" announcement!
      expect(world.roundState).toBe('active');
      expect(world.roundNumber).toBe(2);
      expect(world.roundCountdownMs).toBe(ROUND_COUNTDOWN_MS);
      expect([p1.alive, p2.alive, p3.alive]).toEqual([true, true, true]);
      const freezeSnap = world.buildSnapshot([], []);
      expect(freezeSnap.announcements.some((a) => a.text === 'Round 2 — GO!')).toBe(false);

      // Drain all 192 ticks -> Round 2 announces Break! on exact tick 192
      for (let t = 0; t < COUNTDOWN_TICKS; t++) world.step();
      expect(world.roundCountdownMs).toBe(0);
      const breakSnap = world.buildSnapshot([], []);
      expect(breakSnap.announcements.some((a) => a.text === 'Round 2 — Break!')).toBe(true);
    }
  });
});
