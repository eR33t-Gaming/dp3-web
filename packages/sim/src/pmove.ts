import {
  BspCollider,
  CONTENTS_LADDER,
  CONTENTS_LAVA,
  CONTENTS_SLIME,
  CONTENTS_SOLID,
  CONTENTS_WATER,
  MASK_PLAYERSOLID,
  SURF_SKY,
  SURF_SLICK,
  TraceResult,
  Vec3,
  createTraceResult,
} from '@dp3/bsp';
import { PHYSICS_PRESETS, PmoveConfig } from './presets.js';
import type { PlatColliderBox } from './mapDynamics.js';

export const PLAYER_MINS: Vec3 = [-16, -16, -24];
export const PLAYER_STAND_MAXS: Vec3 = [16, 16, 32];
export const PLAYER_DUCK_MAXS: Vec3 = [16, 16, 4];
export const STAND_EYE_Z = 22;
export const DUCK_EYE_Z = -2;

export const PM_GRAVITY = 800;
export const PM_MAXSPEED = 300;
export const PM_DUCKSPEED = 100;
export const PM_STOPSPEED = 100;
export const PM_FRICTION = 6.0;
export const PM_WATERFRICTION = 1.0;
export const PM_WATERACCELERATE = 10.0;
export const PM_WATERMULT = 0.5;
export const PM_WATERSPEED = 400;
export const PM_CROUCHSLIDE_FRICTION = 1.8;
export const PM_CROUCHSLIDE_STOPSPEED = 110;
export const PM_ACCELERATE = 10.0;
export const PM_AIR_WISH_CAP = 30.0;
export const PM_JUMPVELOCITY = 270.0;
export const PM_MAXJUMPVELOCITY = 450.0;
export const PM_STEPSIZE = 18.0;
export const PM_MIN_STEP_NORMAL = 0.7;

const MASK_WATER = CONTENTS_WATER | CONTENTS_SLIME | CONTENTS_LAVA;
const STOP_EPSILON = 0.1;
const PLAT_DIST_EPSILON = 0.03125; // Matches BspCollider CM_ClipBoxToBrush epsilon
const STAND_GROW_Z = PLAYER_STAND_MAXS[2] - PLAYER_DUCK_MAXS[2]; // 28u vertical headroom needed to uncrouch
const LADDER_PITCH_RAD = (15 * Math.PI) / 180;
const WATERJUMP_MAX_TIME_SEC = 2.04; // Q2 pm_time = 255 * 8ms

export interface PmoveInput {
  forward: number; // -1..1
  right: number; // -1..1
  yaw: number; // radians, Q2 Z-up (+X = 0, +Y = PI/2)
  pitch: number; // radians, +pitch = up, -pitch = down
  jump: boolean;
  crouch: boolean;
}

export interface PmoveState {
  origin: Vec3;
  velocity: Vec3;
  onGround: boolean;
  jumpHeld: boolean;
  ducked: boolean;
  rampSliding: boolean;
  crouchSliding: boolean;
  eyeHeight: number;
  /** Last stair step-up Z delta on this tick (0 when no step-up). */
  stepDeltaZ?: number;
  /** Current water immersion level (0 = dry, 1 = feet, 2 = waist, 3 = eyes). */
  waterLevel?: number;
  /** Remaining water-ledge jump lockout timer in seconds (0 when inactive). */
  waterJumpTime?: number;
}

// Module-level zero-allocation scratch buffers (stepPmove is synchronous & non-reentrant)
const TR_A = createTraceResult();
const TR_B = createTraceResult();
const TR_C = createTraceResult();
const TR_SLIDE = createTraceResult();
const V_END: Vec3 = [0, 0, 0];
const V_PROBE: Vec3 = [0, 0, 0];
const V_PROBE2: Vec3 = [0, 0, 0];
const V_NUDGE: Vec3 = [0, 0, 0];
const V_START_O: Vec3 = [0, 0, 0];
const V_START_V: Vec3 = [0, 0, 0];
const V_DOWN_O: Vec3 = [0, 0, 0];
const V_DOWN_V: Vec3 = [0, 0, 0];
const V_STEP_O: Vec3 = [0, 0, 0];
const V_STEP_V: Vec3 = [0, 0, 0];
const V_CLIP: Vec3 = [0, 0, 0];
const V_PRIMAL_V: Vec3 = [0, 0, 0];
const V_SHRUNK_MINS: Vec3 = [0, 0, 0];
const V_SHRUNK_MAXS: Vec3 = [0, 0, 0];
const V_UNSTICK: Vec3 = [0, 0, 0];
const PLANES_X = new Float64Array(5);
const PLANES_Y = new Float64Array(5);
const PLANES_Z = new Float64Array(5);

// Module-level scratch outputs for categorizePosition, slideMove & plat traces (avoids tuple allocations)
let catGroundSurfaceFlags = 0;
let catGroundPlatVelZ = 0;
let catWaterLevel = 0;
let catWaterType = 0;
let catWaterJumpTime = 0;
let lastTracePlatVelZ = 0;
let lastSlideHitWalkableSlope = false;
let lastSlideHitSteep = false;

/**
 * Zero-allocation combined BSP + dynamic `func_plat` swept-AABB box trace.
 * When `plats` is undefined or empty, delegates straight to `collider.traceBoxInto` with zero overhead.
 */
function traceWithPlatsInto(
  collider: BspCollider,
  mins: Vec3,
  maxs: Vec3,
  start: Vec3,
  end: Vec3,
  contentMask: number,
  out: TraceResult,
  plats: readonly PlatColliderBox[] | undefined,
): TraceResult {
  lastTracePlatVelZ = 0;
  collider.traceBoxInto(mins, maxs, start, end, contentMask, out);
  if (!plats || plats.length === 0) return out;

  const sx = start[0];
  const sy = start[1];
  const sz = start[2];
  const ex = end[0];
  const ey = end[1];
  const ez = end[2];
  const minX = mins[0];
  const minY = mins[1];
  const minZ = mins[2];
  const maxX = maxs[0];
  const maxY = maxs[1];
  const maxZ = maxs[2];

  let platHit = false;
  for (let i = 0; i < plats.length; i++) {
    const plat = plats[i];
    const loX = plat.mins[0] - maxX;
    const hiX = plat.maxs[0] - minX;
    const loY = plat.mins[1] - maxY;
    const hiY = plat.maxs[1] - minY;
    const loZ = plat.mins[2] - maxZ;
    const hiZ = plat.maxs[2] - minZ;

    let enterFrac = -1;
    let leaveFrac = 1;
    let clipNX = 0;
    let clipNY = 0;
    let clipNZ = 1;
    let hasClip = false;
    let startout = false;
    let getout = false;

    // 6 axial planes of the Minkowski-expanded plat AABB (tangent d1===0 treated as outside to avoid snagging)
    // +X plane (normal +1, 0, 0)
    let d1 = sx - hiX;
    let d2 = ex - hiX;
    if (d2 >= 0) getout = true;
    if (d1 >= 0) startout = true;
    if (d1 >= 0 && d2 >= d1) continue;
    if (d1 > 0 || d2 > 0 || d1 !== d2) {
      if (d1 > d2 && d1 >= 0) {
        const f = (d1 - PLAT_DIST_EPSILON) / (d1 - d2);
        if (f > enterFrac) {
          enterFrac = f;
          clipNX = 1;
          clipNY = 0;
          clipNZ = 0;
          hasClip = true;
        }
      } else if (d2 > d1 && d2 >= 0) {
        const f = (d1 + PLAT_DIST_EPSILON) / (d1 - d2);
        if (f < leaveFrac) leaveFrac = f;
      }
    }

    // -X plane (normal -1, 0, 0)
    d1 = loX - sx;
    d2 = loX - ex;
    if (d2 >= 0) getout = true;
    if (d1 >= 0) startout = true;
    if (d1 >= 0 && d2 >= d1) continue;
    if (d1 > 0 || d2 > 0 || d1 !== d2) {
      if (d1 > d2 && d1 >= 0) {
        const f = (d1 - PLAT_DIST_EPSILON) / (d1 - d2);
        if (f > enterFrac) {
          enterFrac = f;
          clipNX = -1;
          clipNY = 0;
          clipNZ = 0;
          hasClip = true;
        }
      } else if (d2 > d1 && d2 >= 0) {
        const f = (d1 + PLAT_DIST_EPSILON) / (d1 - d2);
        if (f < leaveFrac) leaveFrac = f;
      }
    }

    // +Y plane (normal 0, +1, 0)
    d1 = sy - hiY;
    d2 = ey - hiY;
    if (d2 >= 0) getout = true;
    if (d1 >= 0) startout = true;
    if (d1 >= 0 && d2 >= d1) continue;
    if (d1 > 0 || d2 > 0 || d1 !== d2) {
      if (d1 > d2 && d1 >= 0) {
        const f = (d1 - PLAT_DIST_EPSILON) / (d1 - d2);
        if (f > enterFrac) {
          enterFrac = f;
          clipNX = 0;
          clipNY = 1;
          clipNZ = 0;
          hasClip = true;
        }
      } else if (d2 > d1 && d2 >= 0) {
        const f = (d1 + PLAT_DIST_EPSILON) / (d1 - d2);
        if (f < leaveFrac) leaveFrac = f;
      }
    }

    // -Y plane (normal 0, -1, 0)
    d1 = loY - sy;
    d2 = loY - ey;
    if (d2 >= 0) getout = true;
    if (d1 >= 0) startout = true;
    if (d1 >= 0 && d2 >= d1) continue;
    if (d1 > 0 || d2 > 0 || d1 !== d2) {
      if (d1 > d2 && d1 >= 0) {
        const f = (d1 - PLAT_DIST_EPSILON) / (d1 - d2);
        if (f > enterFrac) {
          enterFrac = f;
          clipNX = 0;
          clipNY = -1;
          clipNZ = 0;
          hasClip = true;
        }
      } else if (d2 > d1 && d2 >= 0) {
        const f = (d1 + PLAT_DIST_EPSILON) / (d1 - d2);
        if (f < leaveFrac) leaveFrac = f;
      }
    }

    // +Z plane (normal 0, 0, +1 — top surface of plat)
    d1 = sz - hiZ;
    d2 = ez - hiZ;
    if (d2 >= 0) getout = true;
    if (d1 >= 0) startout = true;
    if (d1 >= 0 && d2 >= d1) continue;
    if (d1 > 0 || d2 > 0 || d1 !== d2) {
      if (d1 > d2 && d1 >= 0) {
        const f = (d1 - PLAT_DIST_EPSILON) / (d1 - d2);
        if (f > enterFrac) {
          enterFrac = f;
          clipNX = 0;
          clipNY = 0;
          clipNZ = 1;
          hasClip = true;
        }
      } else if (d2 > d1 && d2 >= 0) {
        const f = (d1 + PLAT_DIST_EPSILON) / (d1 - d2);
        if (f < leaveFrac) leaveFrac = f;
      }
    }

    // -Z plane (normal 0, 0, -1 — underside of plat)
    d1 = loZ - sz;
    d2 = loZ - ez;
    if (d2 >= 0) getout = true;
    if (d1 >= 0) startout = true;
    if (d1 >= 0 && d2 >= d1) continue;
    if (d1 > 0 || d2 > 0 || d1 !== d2) {
      if (d1 > d2 && d1 >= 0) {
        const f = (d1 - PLAT_DIST_EPSILON) / (d1 - d2);
        if (f > enterFrac) {
          enterFrac = f;
          clipNX = 0;
          clipNY = 0;
          clipNZ = -1;
          hasClip = true;
        }
      } else if (d2 > d1 && d2 >= 0) {
        const f = (d1 + PLAT_DIST_EPSILON) / (d1 - d2);
        if (f < leaveFrac) leaveFrac = f;
      }
    }

    if (!startout) {
      out.startsolid = true;
      platHit = true;
      if (!getout) {
        out.allsolid = true;
        out.fraction = 0;
        out.contents = CONTENTS_SOLID;
      }
      continue;
    }

    if (enterFrac < leaveFrac && enterFrac > -1 && enterFrac < out.fraction) {
      out.fraction = enterFrac < 0 ? 0 : enterFrac;
      if (hasClip) {
        out.planeNormal[0] = clipNX;
        out.planeNormal[1] = clipNY;
        out.planeNormal[2] = clipNZ;
      }
      out.surfaceFlags = 0;
      out.contents = CONTENTS_SOLID;
      lastTracePlatVelZ = plat.velocityZ;
      platHit = true;
    }
  }

  if (platHit) {
    if (out.fraction < 1) {
      out.hit = true;
      out.endpos[0] = sx + (ex - sx) * out.fraction;
      out.endpos[1] = sy + (ey - sy) * out.fraction;
      out.endpos[2] = sz + (ez - sz) * out.fraction;
    } else if (out.allsolid || (out.startsolid && sx === ex && sy === ey && sz === ez)) {
      out.hit = true;
      out.endpos[0] = sx;
      out.endpos[1] = sy;
      out.endpos[2] = sz;
    }
  }
  return out;
}

const UNSTICK_EPS = 0.0625;
const UNSTICK_AXIS_PEN = new Float64Array(6);
const UNSTICK_AXIS_TARGET = new Float64Array(6);
const UNSTICK_AXIS_ORDER = new Int8Array(6);

/**
 * Zero-allocation anti-snag depenetration against dynamic solid boxes (moving `func_door`s,
 * `func_plat`s, intact `func_breakable`s). Prefers pushing along a moving box's velocity axis
 * when penetration is shallow, falling back to minimum penetration while verifying against BSP
 * so players are never trapped or shoved into solid walls.
 */
function resolveDynamicBoxOverlap(
  collider: BspCollider,
  origin: Vec3,
  maxs: Vec3,
  plats: readonly PlatColliderBox[],
): void {
  const minX = PLAYER_MINS[0];
  const minY = PLAYER_MINS[1];
  const minZ = PLAYER_MINS[2];
  const maxX = maxs[0];
  const maxY = maxs[1];
  const maxZ = maxs[2];

  for (let i = 0; i < plats.length; i++) {
    const box = plats[i];
    const loX = box.mins[0] - maxX;
    const hiX = box.maxs[0] - minX;
    const loY = box.mins[1] - maxY;
    const hiY = box.maxs[1] - minY;
    const loZ = box.mins[2] - maxZ;
    const hiZ = box.maxs[2] - minZ;

    const ox = origin[0];
    const oy = origin[1];
    const oz = origin[2];
    if (ox <= loX || ox >= hiX || oy <= loY || oy >= hiY || oz <= loZ || oz >= hiZ) {
      continue;
    }

    // 6 candidate escape faces: 0=-X, 1=+X, 2=-Y, 3=+Y, 4=-Z, 5=+Z
    UNSTICK_AXIS_PEN[0] = ox - loX;
    UNSTICK_AXIS_TARGET[0] = loX - UNSTICK_EPS;
    UNSTICK_AXIS_PEN[1] = hiX - ox;
    UNSTICK_AXIS_TARGET[1] = hiX + UNSTICK_EPS;
    UNSTICK_AXIS_PEN[2] = oy - loY;
    UNSTICK_AXIS_TARGET[2] = loY - UNSTICK_EPS;
    UNSTICK_AXIS_PEN[3] = hiY - oy;
    UNSTICK_AXIS_TARGET[3] = hiY + UNSTICK_EPS;
    UNSTICK_AXIS_PEN[4] = oz - loZ;
    UNSTICK_AXIS_TARGET[4] = loZ - UNSTICK_EPS;
    UNSTICK_AXIS_PEN[5] = hiZ - oz;
    UNSTICK_AXIS_TARGET[5] = hiZ + UNSTICK_EPS;

    for (let k = 0; k < 6; k++) UNSTICK_AXIS_ORDER[k] = k;

    // Insertion-sort 6 axes by ascending penetration depth
    for (let a = 1; a < 6; a++) {
      const idx = UNSTICK_AXIS_ORDER[a];
      const pen = UNSTICK_AXIS_PEN[idx];
      let b = a - 1;
      while (b >= 0 && UNSTICK_AXIS_PEN[UNSTICK_AXIS_ORDER[b]] > pen) {
        UNSTICK_AXIS_ORDER[b + 1] = UNSTICK_AXIS_ORDER[b];
        b--;
      }
      UNSTICK_AXIS_ORDER[b + 1] = idx;
    }

    // If box is actively moving along an axis and that travel-side push is shallow (<= 24u), try it first
    const vx = box.velocityX ?? 0;
    const vy = box.velocityY ?? 0;
    const vz = box.velocityZ;
    const ax = Math.abs(vx);
    const ay = Math.abs(vy);
    const az = Math.abs(vz);
    let preferred = -1;
    if (ax >= ay && ax >= az && ax > 1) {
      preferred = vx > 0 ? 1 : 0;
    } else if (ay >= az && ay > 1) {
      preferred = vy > 0 ? 3 : 2;
    } else if (az > 1) {
      preferred = vz > 0 ? 5 : 4;
    }
    if (preferred >= 0 && UNSTICK_AXIS_PEN[preferred] <= 24) {
      let pos = 0;
      for (; pos < 6; pos++) {
        if (UNSTICK_AXIS_ORDER[pos] === preferred) break;
      }
      for (let m = pos; m > 0; m--) {
        UNSTICK_AXIS_ORDER[m] = UNSTICK_AXIS_ORDER[m - 1];
      }
      UNSTICK_AXIS_ORDER[0] = preferred;
    }

    // Shrink BSP clearance check by 0.0625u so flush floor/wall tangents (e.g. z=24 on z=0 floor)
    // are not misclassified as solid while real wall penetration is still strictly rejected.
    V_SHRUNK_MINS[0] = minX + UNSTICK_EPS;
    V_SHRUNK_MINS[1] = minY + UNSTICK_EPS;
    V_SHRUNK_MINS[2] = minZ + UNSTICK_EPS;
    V_SHRUNK_MAXS[0] = maxX - UNSTICK_EPS;
    V_SHRUNK_MAXS[1] = maxY - UNSTICK_EPS;
    V_SHRUNK_MAXS[2] = maxZ - UNSTICK_EPS;

    for (let k = 0; k < 6; k++) {
      const axis = UNSTICK_AXIS_ORDER[k];
      V_UNSTICK[0] = ox;
      V_UNSTICK[1] = oy;
      V_UNSTICK[2] = oz;
      if (axis === 0 || axis === 1) V_UNSTICK[0] = UNSTICK_AXIS_TARGET[axis];
      else if (axis === 2 || axis === 3) V_UNSTICK[1] = UNSTICK_AXIS_TARGET[axis];
      else V_UNSTICK[2] = UNSTICK_AXIS_TARGET[axis];

      const tr = collider.traceBoxInto(
        V_SHRUNK_MINS,
        V_SHRUNK_MAXS,
        V_UNSTICK,
        V_UNSTICK,
        MASK_PLAYERSOLID,
        TR_A,
      );
      if (!tr.allsolid && !tr.startsolid) {
        origin[0] = V_UNSTICK[0];
        origin[1] = V_UNSTICK[1];
        origin[2] = V_UNSTICK[2];
        break;
      }
    }
  }
}

function clipVelocityInto(
  vx: number,
  vy: number,
  vz: number,
  nx: number,
  ny: number,
  nz: number,
  overbounce: number,
  out: Vec3,
): void {
  const backoff = (vx * nx + vy * ny + vz * nz) * overbounce;
  let ox = vx - nx * backoff;
  let oy = vy - ny * backoff;
  let oz = vz - nz * backoff;
  if (Math.abs(ox) < STOP_EPSILON) ox = 0;
  if (Math.abs(oy) < STOP_EPSILON) oy = 0;
  if (Math.abs(oz) < STOP_EPSILON) oz = 0;
  // Ensure STOP_EPSILON snapping cannot leave velocity pointing slightly back into an angled plane
  const postDot = ox * nx + oy * ny + oz * nz;
  if (postDot < 0) {
    ox -= nx * postDot;
    oy -= ny * postDot;
    oz -= nz * postDot;
  }
  out[0] = ox;
  out[1] = oy;
  out[2] = oz;
}

/**
 * Quake 2 / DP2 acceleration (used on ground AND in air with accel = 1.0 when sv_airaccelerate 0).
 */
function accelerate(
  vel: Vec3,
  wx: number,
  wy: number,
  wz: number,
  wishspeed: number,
  accel: number,
  dt: number,
): void {
  const currentspeed = vel[0] * wx + vel[1] * wy + vel[2] * wz;
  const addspeed = wishspeed - currentspeed;
  if (addspeed <= 0) return;
  let accelspeed = accel * dt * wishspeed;
  if (accelspeed > addspeed) accelspeed = addspeed;
  vel[0] += accelspeed * wx;
  vel[1] += accelspeed * wy;
  vel[2] += accelspeed * wz;
}

/**
 * QuakeWorld / CS-style air acceleration (wishspd capped at 30) — opt-in via cfg.airAccelMode === 'qw'.
 */
function airAccelerate(
  vel: Vec3,
  wx: number,
  wy: number,
  wz: number,
  wishspeed: number,
  accel: number,
  dt: number,
): void {
  const wishspd = wishspeed > PM_AIR_WISH_CAP ? PM_AIR_WISH_CAP : wishspeed;
  const currentspeed = vel[0] * wx + vel[1] * wy + vel[2] * wz;
  const addspeed = wishspd - currentspeed;
  if (addspeed <= 0) return;
  let accelspeed = accel * wishspeed * dt;
  if (accelspeed > addspeed) accelspeed = addspeed;
  vel[0] += accelspeed * wx;
  vel[1] += accelspeed * wy;
  vel[2] += accelspeed * wz;
}

function slideMove(
  collider: BspCollider,
  origin: Vec3,
  velocity: Vec3,
  mins: Vec3,
  maxs: Vec3,
  dt: number,
  cfg: Readonly<PmoveConfig>,
  jumpHeld: boolean,
  preservePrimalVel: boolean,
  plats: readonly PlatColliderBox[] | undefined,
): void {
  let numPlanes = 0;
  let planeHits = 0;
  let timeLeft = dt;
  let hitSky = false;
  const initialZVel = velocity[2];
  lastSlideHitWalkableSlope = false;
  lastSlideHitSteep = false;

  V_PRIMAL_V[0] = velocity[0];
  V_PRIMAL_V[1] = velocity[1];
  V_PRIMAL_V[2] = velocity[2];
  const primalLenSq =
    V_PRIMAL_V[0] * V_PRIMAL_V[0] +
    V_PRIMAL_V[1] * V_PRIMAL_V[1] +
    V_PRIMAL_V[2] * V_PRIMAL_V[2];
  if (primalLenSq === 0) return;

  for (let bump = 0; bump < 4; bump++) {
    V_END[0] = origin[0] + velocity[0] * timeLeft;
    V_END[1] = origin[1] + velocity[1] * timeLeft;
    V_END[2] = origin[2] + velocity[2] * timeLeft;
    const tr = traceWithPlatsInto(
      collider,
      mins,
      maxs,
      origin,
      V_END,
      MASK_PLAYERSOLID,
      TR_SLIDE,
      plats,
    );

    if (tr.allsolid) {
      velocity[2] = 0;
      return;
    }

    if (tr.fraction > 0) {
      origin[0] = tr.endpos[0];
      origin[1] = tr.endpos[1];
      origin[2] = tr.endpos[2];
      numPlanes = 0;
    }

    if (tr.fraction === 1) break;

    if ((tr.surfaceFlags & SURF_SKY) !== 0 && tr.planeNormal[2] < -0.95 && jumpHeld) {
      hitSky = true;
    }

    timeLeft -= timeLeft * tr.fraction;
    planeHits++;

    const nx = tr.planeNormal[0];
    const ny = tr.planeNormal[1];
    const nz = tr.planeNormal[2];
    if (nz < PM_MIN_STEP_NORMAL) {
      lastSlideHitSteep = true;
    } else if (nz < 0.999) {
      lastSlideHitWalkableSlope = true;
    }

    // Guard duplicate planes at fraction === 0 so float dust along a crease never fills PLANES and zeroes velocity
    let dupPlane = false;
    for (let k = 0; k < numPlanes; k++) {
      if (nx * PLANES_X[k] + ny * PLANES_Y[k] + nz * PLANES_Z[k] > 0.999) {
        dupPlane = true;
        break;
      }
    }
    if (dupPlane) {
      if (numPlanes === 2) {
        const p0x = PLANES_X[0],
          p0y = PLANES_Y[0],
          p0z = PLANES_Z[0];
        const p1x = PLANES_X[1],
          p1y = PLANES_Y[1],
          p1z = PLANES_Z[1];
        const denom = 1 + (p0x * p1x + p0y * p1y + p0z * p1z);
        if (denom > 1e-4) {
          const d0 = velocity[0] * p0x + velocity[1] * p0y + velocity[2] * p0z;
          const d1 = velocity[0] * p1x + velocity[1] * p1y + velocity[2] * p1z;
          const minD = d0 < d1 ? d0 : d1;
          const need = (minD < 0 ? -minD : 0) + 0.01;
          const s = need / denom;
          velocity[0] += (p0x + p1x) * s;
          velocity[1] += (p0y + p1y) * s;
          velocity[2] += (p0z + p1z) * s;
        }
      } else {
        const vn = velocity[0] * nx + velocity[1] * ny + velocity[2] * nz;
        const push = (vn < 0 ? -vn : 0) + 0.01;
        velocity[0] += nx * push;
        velocity[1] += ny * push;
        velocity[2] += nz * push;
      }
      continue;
    }

    if (numPlanes >= 5) {
      velocity[0] = velocity[1] = velocity[2] = 0;
      break;
    }
    PLANES_X[numPlanes] = nx;
    PLANES_Y[numPlanes] = ny;
    PLANES_Z[numPlanes] = nz;
    numPlanes++;

    let i = 0;
    for (; i < numPlanes; i++) {
      clipVelocityInto(
        velocity[0],
        velocity[1],
        velocity[2],
        PLANES_X[i],
        PLANES_Y[i],
        PLANES_Z[i],
        1.01,
        V_CLIP,
      );
      let ok = true;
      for (let j = 0; j < numPlanes; j++) {
        if (
          j !== i &&
          V_CLIP[0] * PLANES_X[j] + V_CLIP[1] * PLANES_Y[j] + V_CLIP[2] * PLANES_Z[j] < 0
        ) {
          ok = false;
          break;
        }
      }
      if (ok) {
        velocity[0] = V_CLIP[0];
        velocity[1] = V_CLIP[1];
        velocity[2] = V_CLIP[2];
        break;
      }
    }

    if (i === numPlanes) {
      if (numPlanes !== 2) {
        velocity[0] = velocity[1] = velocity[2] = 0;
        break;
      }
      const p0x = PLANES_X[0],
        p0y = PLANES_Y[0],
        p0z = PLANES_Z[0];
      const p1x = PLANES_X[1],
        p1y = PLANES_Y[1],
        p1z = PLANES_Z[1];
      const dx = p0y * p1z - p0z * p1y;
      const dy = p0z * p1x - p0x * p1z;
      const dz = p0x * p1y - p0y * p1x;
      const dirLenSq = dx * dx + dy * dy + dz * dz;
      if (dirLenSq <= 1e-6) {
        // Opposite pinch planes -> dead stop; nearly-parallel same-facing planes -> keep clipped velocity
        if (p0x * p1x + p0y * p1y + p0z * p1z < 0) {
          velocity[0] = velocity[1] = velocity[2] = 0;
          break;
        }
      } else {
        // Normalized crease projection preserves full smooth tangential speed on angled bunker lips/ramps
        const d = (dx * velocity[0] + dy * velocity[1] + dz * velocity[2]) / dirLenSq;
        velocity[0] = dx * d;
        velocity[1] = dy * d;
        velocity[2] = dz * d;

        // Prevent crease reversal/oscillation against original velocity direction
        if (
          velocity[0] * V_PRIMAL_V[0] +
            velocity[1] * V_PRIMAL_V[1] +
            velocity[2] * V_PRIMAL_V[2] <=
          0
        ) {
          velocity[0] = velocity[1] = velocity[2] = 0;
          break;
        }

        // Clear tiny negative float dust against either crease plane so the next bump glides cleanly
        const d0 = velocity[0] * p0x + velocity[1] * p0y + velocity[2] * p0z;
        const d1 = velocity[0] * p1x + velocity[1] * p1y + velocity[2] * p1z;
        if (d0 < 0 || d1 < 0) {
          const denom = 1 + (p0x * p1x + p0y * p1y + p0z * p1z);
          if (denom > 1e-4) {
            const need = (d0 < d1 ? -d0 : -d1) + 1e-4;
            const s = need / denom;
            velocity[0] += (p0x + p1x) * s;
            velocity[1] += (p0y + p1y) * s;
            velocity[2] += (p0z + p1z) * s;
          }
        }
      }
    } else if (planeHits >= 2) {
      // Multi-plane acute-corner rebound guard (prevents oscillation without halting single-plane slides)
      const primalDot =
        velocity[0] * V_PRIMAL_V[0] +
        velocity[1] * V_PRIMAL_V[1] +
        velocity[2] * V_PRIMAL_V[2];
      if (primalDot < 0) {
        const velLenSq =
          velocity[0] * velocity[0] +
          velocity[1] * velocity[1] +
          velocity[2] * velocity[2];
        if (primalDot * primalDot > 0.0001 * velLenSq * primalLenSq) {
          velocity[0] = velocity[1] = velocity[2] = 0;
          break;
        }
      }
    }
  }

  // DP2 skyglide: preserve upward velocity up to skyglideMaxVel when hitting SURF_SKY ceiling while holding jump
  if (hitSky && cfg.skyglideMaxVel > 0) {
    velocity[2] = initialZVel > cfg.skyglideMaxVel ? cfg.skyglideMaxVel : initialZVel;
  }

  // Preserve primal velocity during water-ledge climb so pool lip friction does not stall the exit
  if (preservePrimalVel) {
    velocity[0] = V_PRIMAL_V[0];
    velocity[1] = V_PRIMAL_V[1];
    velocity[2] = V_PRIMAL_V[2];
  }
}

function stepSlideMove(
  collider: BspCollider,
  state: PmoveState,
  maxs: Vec3,
  dt: number,
  stepSize: number,
  cfg: Readonly<PmoveConfig>,
  isWaterJump: boolean,
  plats: readonly PlatColliderBox[] | undefined,
): void {
  const origin = state.origin;
  const velocity = state.velocity;

  V_START_O[0] = origin[0];
  V_START_O[1] = origin[1];
  V_START_O[2] = origin[2];
  V_START_V[0] = velocity[0];
  V_START_V[1] = velocity[1];
  V_START_V[2] = velocity[2];

  slideMove(
    collider,
    origin,
    velocity,
    PLAYER_MINS,
    maxs,
    dt,
    cfg,
    state.jumpHeld,
    isWaterJump,
    plats,
  );
  V_DOWN_O[0] = origin[0];
  V_DOWN_O[1] = origin[1];
  V_DOWN_O[2] = origin[2];
  V_DOWN_V[0] = velocity[0];
  V_DOWN_V[1] = velocity[1];
  V_DOWN_V[2] = velocity[2];

  if (!Number.isFinite(stepSize) || stepSize <= 0) {
    state.stepDeltaZ = 0;
    return;
  }

  // During crouch-slide (stepSize < PM_STEPSIZE, e.g. 5u), a fast slide up a smooth 35°-45° ramp
  // can rise >5u in a single 64Hz tick (vx*dt*tan(angle) > 5u) without ever hitting a vertical stair.
  // Allow full PM_STEPSIZE slope-follow lift ONLY when V_DOWN_O hit a walkable slope with ZERO steep/vertical
  // hits, and still reject any vertical step delta > stepSize so >5u stairs remain strictly blocked.
  const slopeFollowBoost =
    !isWaterJump &&
    stepSize < PM_STEPSIZE &&
    lastSlideHitWalkableSlope &&
    !lastSlideHitSteep;
  const liftStepSize = slopeFollowBoost ? PM_STEPSIZE : stepSize;

  V_PROBE[0] = V_START_O[0];
  V_PROBE[1] = V_START_O[1];
  V_PROBE[2] = V_START_O[2] + liftStepSize;
  const upTr = traceWithPlatsInto(
    collider,
    PLAYER_MINS,
    maxs,
    V_START_O,
    V_PROBE,
    MASK_PLAYERSOLID,
    TR_A,
    plats,
  );
  if (upTr.allsolid || upTr.fraction <= 0) {
    state.stepDeltaZ = 0;
    return;
  }

  const upFrac = upTr.fraction;
  V_STEP_O[0] = upTr.endpos[0];
  V_STEP_O[1] = upTr.endpos[1];
  V_STEP_O[2] = upTr.endpos[2];
  V_STEP_V[0] = V_START_V[0];
  V_STEP_V[1] = V_START_V[1];
  V_STEP_V[2] = V_START_V[2];
  slideMove(
    collider,
    V_STEP_O,
    V_STEP_V,
    PLAYER_MINS,
    maxs,
    dt,
    cfg,
    state.jumpHeld,
    isWaterJump,
    plats,
  );

  const downMin = V_STEP_O[2] - liftStepSize * upFrac;
  let downTargetZ = downMin;
  // DP2 b33 anti-step-bounce cast (disabled in Q2+ Arena & Pure Q2 to preserve stair double-jumps)
  if (cfg.antiStepBounce && !isWaterJump && upFrac === 1 && V_START_O[2] - 1 < downMin) {
    downTargetZ = V_START_O[2] - 1;
  }

  const upEndZ = V_STEP_O[2];
  V_PROBE[0] = V_STEP_O[0];
  V_PROBE[1] = V_STEP_O[1];
  V_PROBE[2] = downTargetZ;
  let downTr: TraceResult = traceWithPlatsInto(
    collider,
    PLAYER_MINS,
    maxs,
    V_STEP_O,
    V_PROBE,
    MASK_PLAYERSOLID,
    TR_B,
    plats,
  );

  // DP2 jitclipbug: 1u shrunk-bbox retry on allsolid or steep angled walls (normal.z < 0.7) during step-down
  let usedShrunkRetry = false;
  if (
    downTr.allsolid ||
    (downTr.hit && downTr.planeNormal[2] < PM_MIN_STEP_NORMAL && !downTr.startsolid)
  ) {
    V_SHRUNK_MINS[0] = PLAYER_MINS[0] + 1;
    V_SHRUNK_MINS[1] = PLAYER_MINS[1] + 1;
    V_SHRUNK_MINS[2] = PLAYER_MINS[2];
    V_SHRUNK_MAXS[0] = maxs[0] - 1;
    V_SHRUNK_MAXS[1] = maxs[1] - 1;
    V_SHRUNK_MAXS[2] = maxs[2] - 1;
    const retryTr = traceWithPlatsInto(
      collider,
      V_SHRUNK_MINS,
      V_SHRUNK_MAXS,
      V_STEP_O,
      V_PROBE,
      MASK_PLAYERSOLID,
      TR_C,
      plats,
    );
    if (downTr.allsolid) {
      if (!retryTr.allsolid) {
        downTr = retryTr;
        usedShrunkRetry = true;
      }
    } else if (
      retryTr.hit &&
      !retryTr.allsolid &&
      (retryTr.planeNormal[2] >= PM_MIN_STEP_NORMAL || retryTr.startsolid)
    ) {
      downTr = retryTr;
      usedShrunkRetry = true;
    }
  }

  let clampedStepZ = false;
  if (!downTr.allsolid) {
    V_STEP_O[0] = downTr.endpos[0];
    V_STEP_O[1] = downTr.endpos[1];
    if (downTr.endpos[2] < downMin) {
      V_STEP_O[2] = downMin;
      clampedStepZ = true;
    } else {
      V_STEP_O[2] = downTr.endpos[2];
    }

    if (!cfg.oldSlopePhysics && V_STEP_O[2] < V_DOWN_O[2]) {
      V_STEP_O[2] = upEndZ > V_DOWN_O[2] ? V_DOWN_O[2] : upEndZ;
      clampedStepZ = true;
    }
  }

  const downDistSq = (V_DOWN_O[0] - V_START_O[0]) ** 2 + (V_DOWN_O[1] - V_START_O[1]) ** 2;
  const upDistSq = (V_STEP_O[0] - V_START_O[0]) ** 2 + (V_STEP_O[1] - V_START_O[1]) ** 2;
  const stepDiff = V_STEP_O[2] - V_DOWN_O[2];

  if (
    downTr.allsolid ||
    downDistSq >= upDistSq ||
    !downTr.hit ||
    downTr.planeNormal[2] < PM_MIN_STEP_NORMAL ||
    (slopeFollowBoost && stepDiff > stepSize + PLAT_DIST_EPSILON)
  ) {
    origin[0] = V_DOWN_O[0];
    origin[1] = V_DOWN_O[1];
    origin[2] = V_DOWN_O[2];
    velocity[0] = V_DOWN_V[0];
    velocity[1] = V_DOWN_V[1];
    velocity[2] = V_DOWN_V[2];
    state.stepDeltaZ = 0;
    return;
  }

  // Never allow shrunk-bbox retry or Z-clamping to embed the full player hull into a steep angled brush
  if (usedShrunkRetry || clampedStepZ) {
    const validTr = traceWithPlatsInto(
      collider,
      PLAYER_MINS,
      maxs,
      V_STEP_O,
      V_STEP_O,
      MASK_PLAYERSOLID,
      TR_A,
      plats,
    );
    if (validTr.allsolid || validTr.startsolid) {
      origin[0] = V_DOWN_O[0];
      origin[1] = V_DOWN_O[1];
      origin[2] = V_DOWN_O[2];
      velocity[0] = V_DOWN_V[0];
      velocity[1] = V_DOWN_V[1];
      velocity[2] = V_DOWN_V[2];
      state.stepDeltaZ = 0;
      return;
    }
  }

  if (stepDiff > 0.5 && stepDiff <= stepSize + PLAT_DIST_EPSILON) {
    state.stepDeltaZ = stepDiff > stepSize ? stepSize : stepDiff;
  } else {
    state.stepDeltaZ = 0;
  }

  origin[0] = V_STEP_O[0];
  origin[1] = V_STEP_O[1];
  origin[2] = V_STEP_O[2];
  velocity[0] = V_STEP_V[0];
  velocity[1] = V_STEP_V[1];
  // Preserve upward Z for stair double-jumps & ramp launches; clear stale downward velocity when landing
  // onto a step, and avoid keeping stale upward Z when a low ceiling stopped V_STEP_O overhead.
  if (!isWaterJump && downTr.fraction < 1 && V_DOWN_V[2] < 0) {
    velocity[2] = 0;
  } else if (!isWaterJump && upFrac < 1 && V_STEP_V[2] <= 0 && V_DOWN_V[2] > 0) {
    velocity[2] = 0;
  } else {
    velocity[2] = V_DOWN_V[2];
  }
}

function canUncrouchAt(
  collider: BspCollider,
  origin: Vec3,
  plats: readonly PlatColliderBox[] | undefined,
): boolean {
  // 1. Full standing hull occupancy check against BOTH BSP and dynamic plats/doors/breakables
  const standCheck = traceWithPlatsInto(
    collider,
    PLAYER_MINS,
    PLAYER_STAND_MAXS,
    origin,
    origin,
    MASK_PLAYERSOLID,
    TR_A,
    plats,
  );
  if (standCheck.allsolid || standCheck.startsolid || standCheck.hit) {
    return false;
  }

  // 2. Swept headroom clearance check (+28u from ducked top to standing top) catches flush-tangent
  //    dynamic plat/door undersides and thin overhead beams/bunker lips within DIST_EPSILON.
  V_PROBE[0] = origin[0];
  V_PROBE[1] = origin[1];
  V_PROBE[2] = origin[2] + STAND_GROW_Z;
  const headCheck = traceWithPlatsInto(
    collider,
    PLAYER_MINS,
    PLAYER_DUCK_MAXS,
    origin,
    V_PROBE,
    MASK_PLAYERSOLID,
    TR_B,
    plats,
  );
  return !headCheck.allsolid && !headCheck.startsolid && headCheck.fraction === 1;
}

function checkDuck(
  collider: BspCollider,
  state: PmoveState,
  inCrouch: boolean,
  cfg: Readonly<PmoveConfig>,
  plats: readonly PlatColliderBox[] | undefined,
): Vec3 {
  if (cfg.allowAirDuck) {
    if (inCrouch) {
      state.ducked = true;
    } else if (state.ducked && canUncrouchAt(collider, state.origin, plats)) {
      state.ducked = false;
    }
  } else {
    // Authentic Q2/DP2 PM_CheckDuck: ground-only ducking (blocked on rampslide),
    // keeping |vz| <= 150 tolerance so stairs/slopes do not flicker-stand.
    if (inCrouch && state.onGround && !state.rampSliding) {
      state.ducked = true;
    } else if (state.ducked && (!inCrouch || Math.abs(state.velocity[2]) > 150)) {
      if (canUncrouchAt(collider, state.origin, plats)) {
        state.ducked = false;
      }
    }
  }

  state.eyeHeight = state.ducked ? DUCK_EYE_Z : STAND_EYE_Z;
  return state.ducked ? PLAYER_DUCK_MAXS : PLAYER_STAND_MAXS;
}

function categorizePosition(
  collider: BspCollider,
  state: PmoveState,
  inForward: number,
  inRight: number,
  maxs: Vec3,
  flatFwdX: number,
  flatFwdY: number,
  rightX: number,
  rightY: number,
  cfg: Readonly<PmoveConfig>,
  plats: readonly PlatColliderBox[] | undefined,
): void {
  const origin = state.origin;
  state.rampSliding = false;
  catGroundSurfaceFlags = 0;
  catGroundPlatVelZ = 0;

  V_PROBE[0] = origin[0];
  V_PROBE[1] = origin[1];
  V_PROBE[2] = origin[2] - 0.25;

  // Uphill vz > 180 un-grounding: unconditional in Q2/oldSlopePhysics, jumpHeld escape hatch in DP2 b48
  if (state.velocity[2] > 180 && (cfg.oldSlopePhysics || state.jumpHeld)) {
    state.onGround = false;
  } else {
    let tr: TraceResult = traceWithPlatsInto(
      collider,
      PLAYER_MINS,
      maxs,
      origin,
      V_PROBE,
      MASK_PLAYERSOLID,
      TR_A,
      plats,
    );
    let groundPlatVelZ = lastTracePlatVelZ;

    // DP2 b47 r996 2-stage horizontal-deflect-then-down ledge probe (fast-skipped when straight-down already grounded)
    if (
      cfg.ledgeJumpProbe &&
      (!tr.hit || (tr.planeNormal[2] < PM_MIN_STEP_NORMAL && !tr.startsolid))
    ) {
      const inX = flatFwdX * inForward + rightX * inRight;
      const inY = flatFwdY * inForward + rightY * inRight;
      const inLen = Math.hypot(inX, inY);
      if (inLen > 0.001) {
        const dirX = inX / inLen;
        const dirY = inY / inLen;

        // Stage 1: 1u horizontal probe along input direction
        V_NUDGE[0] = origin[0] + dirX;
        V_NUDGE[1] = origin[1] + dirY;
        V_NUDGE[2] = origin[2];
        let horizTr = traceWithPlatsInto(
          collider,
          PLAYER_MINS,
          maxs,
          origin,
          V_NUDGE,
          MASK_PLAYERSOLID,
          TR_B,
          plats,
        );

        // Stage 1b: if blocked by a wall, deflect input direction along the wall plane and retry 1u
        if (horizTr.fraction < 1 && !horizTr.startsolid) {
          const nx = horizTr.planeNormal[0];
          const ny = horizTr.planeNormal[1];
          const nz = horizTr.planeNormal[2];
          const dot = nx * dirX + ny * dirY;
          const defX = dirX - nx * dot;
          const defY = dirY - ny * dot;
          const defZ = -nz * dot;
          const defLen = Math.hypot(defX, defY, defZ);
          if (defLen > 0.0001) {
            V_NUDGE[0] = origin[0] + defX / defLen;
            V_NUDGE[1] = origin[1] + defY / defLen;
            V_NUDGE[2] = origin[2] + defZ / defLen;
            horizTr = traceWithPlatsInto(
              collider,
              PLAYER_MINS,
              maxs,
              origin,
              V_NUDGE,
              MASK_PLAYERSOLID,
              TR_B,
              plats,
            );
          }
        }

        // Stage 2: straight-down -0.25u probe from deflected horizontal position (avoids clipping crate sides)
        if (!horizTr.startsolid) {
          V_PROBE2[0] = horizTr.endpos[0];
          V_PROBE2[1] = horizTr.endpos[1];
          V_PROBE2[2] = horizTr.endpos[2];
          V_NUDGE[0] = V_PROBE2[0];
          V_NUDGE[1] = V_PROBE2[1];
          V_NUDGE[2] = V_PROBE2[2] - 0.25;
          const downProbe = traceWithPlatsInto(
            collider,
            PLAYER_MINS,
            maxs,
            V_PROBE2,
            V_NUDGE,
            MASK_PLAYERSOLID,
            TR_C,
            plats,
          );
          if (
            downProbe.hit &&
            !downProbe.startsolid &&
            downProbe.planeNormal[2] >= PM_MIN_STEP_NORMAL
          ) {
            tr = downProbe;
            groundPlatVelZ = lastTracePlatVelZ;
          }
        }
      }
    }

    // DP2 jitclipbug: 1u shrunk-bbox retry on steep angled walls (normal.z < 0.7) to prevent floating wedges
    if (tr.hit && tr.planeNormal[2] < PM_MIN_STEP_NORMAL && !tr.startsolid) {
      V_SHRUNK_MINS[0] = PLAYER_MINS[0] + 1;
      V_SHRUNK_MINS[1] = PLAYER_MINS[1] + 1;
      V_SHRUNK_MINS[2] = PLAYER_MINS[2];
      V_SHRUNK_MAXS[0] = maxs[0] - 1;
      V_SHRUNK_MAXS[1] = maxs[1] - 1;
      V_SHRUNK_MAXS[2] = maxs[2];
      const shrunkTr = traceWithPlatsInto(
        collider,
        V_SHRUNK_MINS,
        V_SHRUNK_MAXS,
        origin,
        V_PROBE,
        MASK_PLAYERSOLID,
        TR_B,
        plats,
      );
      if (shrunkTr.hit && (shrunkTr.planeNormal[2] >= PM_MIN_STEP_NORMAL || shrunkTr.startsolid)) {
        tr = shrunkTr;
        groundPlatVelZ = lastTracePlatVelZ;
      }
    }

    catGroundSurfaceFlags = tr.surfaceFlags;
    if (!tr.hit || (tr.planeNormal[2] < PM_MIN_STEP_NORMAL && !tr.startsolid)) {
      state.onGround = false;
    } else {
      state.onGround = true;
      catGroundPlatVelZ = groundPlatVelZ;
      // Landing on solid ground clears waterjump (subject to waterUberDoubleJump / DP2 b34 vz<180 guard)
      if (catWaterJumpTime > 0 && (cfg.waterUberDoubleJump || state.velocity[2] < 180)) {
        catWaterJumpTime = 0;
      }
      if (!cfg.oldSlopePhysics && state.velocity[2] > 180) {
        state.rampSliding = true;
      }
    }
  }

  // Water level detection (0 = dry, 1 = feet, 2 = waist, 3 = eyes) via collider.pointContents
  catWaterLevel = 0;
  catWaterType = 0;
  const sample2 = state.eyeHeight - PLAYER_MINS[2];
  const sample1 = sample2 * 0.5;

  V_PROBE[0] = origin[0];
  V_PROBE[1] = origin[1];
  V_PROBE[2] = origin[2] + PLAYER_MINS[2] + 1;
  let cont = collider.pointContents(V_PROBE);
  if ((cont & MASK_WATER) !== 0) {
    catWaterType = cont;
    catWaterLevel = 1;
    V_PROBE[2] = origin[2] + PLAYER_MINS[2] + sample1;
    cont = collider.pointContents(V_PROBE);
    if ((cont & MASK_WATER) !== 0) {
      catWaterLevel = 2;
      V_PROBE[2] = origin[2] + PLAYER_MINS[2] + sample2;
      cont = collider.pointContents(V_PROBE);
      if ((cont & MASK_WATER) !== 0) {
        catWaterLevel = 3;
      }
    }
  }
  state.waterLevel = catWaterLevel;
}

function applyFriction(
  state: PmoveState,
  inForward: number,
  inRight: number,
  inCrouch: boolean,
  cfg: Readonly<PmoveConfig>,
  flatFwdX: number,
  flatFwdY: number,
  rightX: number,
  rightY: number,
  groundSurfaceFlags: number,
  onLadder: boolean,
  waterLevel: number,
  dt: number,
): void {
  state.crouchSliding = false;
  const vx = state.velocity[0];
  const vy = state.velocity[1];
  const vz = state.velocity[2];
  const speed = Math.hypot(vx, vy, vz);
  if (speed < 1) {
    state.velocity[0] = 0;
    state.velocity[1] = 0;
    return;
  }

  let drop = 0;

  if (
    (state.onGround && !state.rampSliding && (groundSurfaceFlags & SURF_SLICK) === 0) ||
    onLadder
  ) {
    let friction = PM_FRICTION;
    // DP2 jitmove crouch-slide: uses active crouch input + cfg.crouchSlideFriction (dry ground only)
    if (
      state.onGround &&
      !state.rampSliding &&
      !onLadder &&
      waterLevel < 2 &&
      (groundSurfaceFlags & SURF_SLICK) === 0 &&
      inCrouch &&
      cfg.crouchSlideFriction > 0
    ) {
      const speed2d = Math.hypot(vx, vy);
      if (speed2d > PM_CROUCHSLIDE_STOPSPEED) {
        const slideWishX = flatFwdX * inForward + rightX * inRight;
        const slideWishY = flatFwdY * inForward + rightY * inRight;
        if ((vx * slideWishX + vy * slideWishY) / speed2d > 0.001) {
          friction = cfg.crouchSlideFriction;
          state.crouchSliding = true;
        }
      }
    }
    const control = speed < PM_STOPSPEED ? PM_STOPSPEED : speed;
    drop += control * friction * dt;
  }

  // Water drag
  if (waterLevel > 0 && !onLadder) {
    drop += speed * PM_WATERFRICTION * waterLevel * dt;
  }

  let newspeed = speed - drop;
  if (newspeed < 0) newspeed = 0;
  const scale = newspeed / speed;
  state.velocity[0] *= scale;
  state.velocity[1] *= scale;
  state.velocity[2] *= scale;
}

/**
 * Non-interactive follow-through after a tag or wipe. Continue the arc against
 * the same hull and moving solids, then brake on the landing. Running regular
 * pmove with empty input would still allow ladders and automatic water jumps.
 * Return false when a closing solid has swallowed the pose.
 */
export function stepPassivePose(
  collider: BspCollider, state: PmoveState, dt: number, cfg: Readonly<PmoveConfig>,
  plats?: readonly PlatColliderBox[],
): boolean {
  const { origin, velocity } = state;
  state.jumpHeld = state.rampSliding = state.crouchSliding = false;
  state.waterJumpTime = state.stepDeltaZ = 0;
  checkDuck(collider, state, false, cfg, plats);
  const maxs = state.ducked ? PLAYER_DUCK_MAXS : PLAYER_STAND_MAXS;
  if (state.onGround && velocity[2] <= 0) {
    const speed = Math.hypot(velocity[0], velocity[1]);
    const brake = speed > 0 ? Math.max(0, 1 - 2100 * dt / speed) : 0;
    velocity[0] *= brake;
    velocity[1] *= brake;
    velocity[2] = 0;
  } else {
    velocity[2] -= PM_GRAVITY * dt;
  }
  slideMove(collider, origin, velocity, PLAYER_MINS, maxs, dt, cfg, false, false, plats);
  V_PROBE[0] = origin[0];
  V_PROBE[1] = origin[1];
  V_PROBE[2] = origin[2] - 0.25;
  const floor = traceWithPlatsInto(collider, PLAYER_MINS, maxs, origin, V_PROBE, MASK_PLAYERSOLID, TR_A, plats);
  if (floor.allsolid || floor.startsolid) return false;
  state.onGround = floor.hit && floor.planeNormal[2] >= PM_MIN_STEP_NORMAL && velocity[2] < 2;
  if (state.onGround) velocity[2] = 0;
  return true;
}

/**
 * Runs one deterministic, ZERO-ALLOCATION Quake 2 / DP2 jitmove physics step
 * (identical on 64Hz/128Hz server & client prediction).
 */
export function stepPmove(
  collider: BspCollider,
  state: PmoveState,
  input: PmoveInput,
  dt: number,
  cfg: Readonly<PmoveConfig> = PHYSICS_PRESETS.q2_plus_arena,
  plats?: readonly PlatColliderBox[],
): void {
  // Sanitize state against any non-finite inputs/corruption with zero heap allocations
  if (!Number.isFinite(state.origin[0])) state.origin[0] = 0;
  if (!Number.isFinite(state.origin[1])) state.origin[1] = 0;
  if (!Number.isFinite(state.origin[2])) state.origin[2] = 0;
  if (!Number.isFinite(state.velocity[0])) state.velocity[0] = 0;
  if (!Number.isFinite(state.velocity[1])) state.velocity[1] = 0;
  if (!Number.isFinite(state.velocity[2])) state.velocity[2] = 0;
  if (!Number.isFinite(state.eyeHeight)) {
    state.eyeHeight = state.ducked ? DUCK_EYE_Z : STAND_EYE_Z;
  }

  state.stepDeltaZ = 0;
  if (!Number.isFinite(dt) || dt <= 0) {
    state.waterLevel = Number.isFinite(state.waterLevel) ? state.waterLevel! : 0;
    state.waterJumpTime =
      Number.isFinite(state.waterJumpTime) && state.waterJumpTime! > 0 ? state.waterJumpTime! : 0;
    return;
  }

  const safeOriginX = state.origin[0];
  const safeOriginY = state.origin[1];
  const safeOriginZ = state.origin[2];

  // Sanitize all PmoveInput scalars (guards NaN / Infinity / out-of-range axes with zero allocs)
  const rawFwd = input.forward;
  const rawRight = input.right;
  const inForward = Number.isFinite(rawFwd) ? (rawFwd < -1 ? -1 : rawFwd > 1 ? 1 : rawFwd) : 0;
  const inRight = Number.isFinite(rawRight) ? (rawRight < -1 ? -1 : rawRight > 1 ? 1 : rawRight) : 0;
  const inYaw = Number.isFinite(input.yaw) ? input.yaw : 0;
  const inPitch = Number.isFinite(input.pitch) ? input.pitch : 0;
  const inJump = Boolean(input.jump);
  const inCrouch = Boolean(input.crouch);

  const activePlats = plats && plats.length > 0 ? plats : undefined;

  const flatFwdX = Math.cos(inYaw);
  const flatFwdY = Math.sin(inYaw);
  const rightX = flatFwdY;
  const rightY = -flatFwdX;
  const cosP = Math.cos(inPitch);
  const sinP = Math.sin(inPitch);
  const fwd3X = flatFwdX * cosP;
  const fwd3Y = flatFwdY * cosP;
  const fwd3Z = sinP;

  catWaterJumpTime =
    Number.isFinite(state.waterJumpTime) && state.waterJumpTime! > 0 ? state.waterJumpTime! : 0;

  // 0. Ensure moving dynamic boxes (doors/plats) never leave a player snagged startsolid
  if (activePlats) {
    resolveDynamicBoxOverlap(
      collider,
      state.origin,
      state.ducked ? PLAYER_DUCK_MAXS : PLAYER_STAND_MAXS,
      activePlats,
    );
  }

  // 1. Initial duck hull + first position categorization (ground, ramp, water)
  let maxs = checkDuck(collider, state, inCrouch, cfg, activePlats);
  categorizePosition(
    collider,
    state,
    inForward,
    inRight,
    maxs,
    flatFwdX,
    flatFwdY,
    rightX,
    rightY,
    cfg,
    activePlats,
  );

  // Re-evaluate duck against freshly categorized ground/rampslide state
  maxs = checkDuck(collider, state, inCrouch, cfg, activePlats);
  const wasOnGroundBeforeMove = state.onGround;

  // 2. Special movement checks: 1u ladder probe + DP2 b15 jitwaterjump 2-probe ledge climb
  let onLadder = false;
  if (catWaterJumpTime <= 0) {
    V_PROBE[0] = state.origin[0] + flatFwdX;
    V_PROBE[1] = state.origin[1] + flatFwdY;
    V_PROBE[2] = state.origin[2];
    const ladderTr = collider.traceBoxInto(
      PLAYER_MINS,
      maxs,
      state.origin,
      V_PROBE,
      CONTENTS_LADDER,
      TR_A,
    );
    if (ladderTr.fraction < 1 && (ladderTr.contents & CONTENTS_LADDER) !== 0) {
      onLadder = true;
    }

    // Hardened Q2 / DP2 jitwaterjump ledge climb:
    // - Eligible at waist-deep waterLevel === 2 (when not backing away), OR while surface-bobbing /
    //   jumping at a swimmable water edge (waterLevel === 1 && !onGround with >=12u water depth).
    // - Sweeps the player hull 14u forward to detect vertical/steep ledges (0°/45°/60°, thin rims,
    //   and dynamic solids), locates the dry walkable top up to 50u above the water surface across
    //   3 clearance heights (tunnel-safe, rejects 64u+ walls & PLAYERCLIP fences), and verifies a
    //   clear climb path before launching cleanly onto the dry lip.
    let waterJumpEligible = false;
    if (!onLadder) {
      if (catWaterLevel === 2) {
        waterJumpEligible = inForward >= 0;
      } else if (catWaterLevel === 1 && !state.onGround && (inForward > 0 || inJump)) {
        V_PROBE[0] = state.origin[0];
        V_PROBE[1] = state.origin[1];
        V_PROBE[2] = state.origin[2] - 12;
        waterJumpEligible = (collider.pointContents(V_PROBE) & MASK_WATER) !== 0;
      }
    }

    if (waterJumpEligible) {
      V_PROBE[0] = state.origin[0] + flatFwdX * 14;
      V_PROBE[1] = state.origin[1] + flatFwdY * 14;
      V_PROBE[2] = state.origin[2];
      const wallTr = traceWithPlatsInto(
        collider,
        PLAYER_MINS,
        maxs,
        state.origin,
        V_PROBE,
        MASK_PLAYERSOLID,
        TR_A,
        activePlats,
      );

      if (
        wallTr.hit &&
        !wallTr.startsolid &&
        !wallTr.allsolid &&
        wallTr.planeNormal[2] < PM_MIN_STEP_NORMAL
      ) {
        const wallEndX = wallTr.endpos[0];
        const wallEndY = wallTr.endpos[1];
        const wallNX = wallTr.planeNormal[0];
        const wallNY = wallTr.planeNormal[1];
        const wallHorizLen = Math.hypot(wallNX, wallNY);
        const normInX = wallHorizLen > 0.01 ? -wallNX / wallHorizLen : flatFwdX;
        const normInY = wallHorizLen > 0.01 ? -wallNY / wallHorizLen : flatFwdY;
        const fwdDotIn = flatFwdX * normInX + flatFwdY * normInY;

        if (fwdDotIn > 0.15) {
          // Locate exact water surface Z via 5-step zero-alloc binary search
          let wLo = state.origin[2] + PLAYER_MINS[2] + 1;
          let wHi = state.origin[2] + state.eyeHeight;
          V_NUDGE[0] = state.origin[0];
          V_NUDGE[1] = state.origin[1];
          for (let iter = 0; iter < 5; iter++) {
            const mid = 0.5 * (wLo + wHi);
            V_NUDGE[2] = mid;
            if ((collider.pointContents(V_NUDGE) & MASK_WATER) !== 0) {
              wLo = mid;
            } else {
              wHi = mid;
            }
          }
          const waterSurfaceZ = 0.5 * (wLo + wHi);

          // Step 18u perpendicularly past the ledge face (straddles even thin 8u-12u pool rims!)
          const lipX = wallEndX + normInX * 18;
          const lipY = wallEndY + normInY * 18;

          let climbable = false;
          for (let pass = 0; pass < 3; pass++) {
            const offset = pass === 0 ? 44 : pass === 1 ? 62 : 76;
            const probeTopZ = waterSurfaceZ + offset;
            if (probeTopZ <= state.origin[2] + 6) continue;

            V_PROBE[0] = lipX;
            V_PROBE[1] = lipY;
            V_PROBE[2] = probeTopZ;
            V_PROBE2[0] = lipX;
            V_PROBE2[1] = lipY;
            V_PROBE2[2] = state.origin[2] + 2;
            const lipDownTr = traceWithPlatsInto(
              collider,
              PLAYER_MINS,
              maxs,
              V_PROBE,
              V_PROBE2,
              MASK_PLAYERSOLID,
              TR_B,
              activePlats,
            );
            if (lipDownTr.startsolid || lipDownTr.allsolid) continue;
            if (!lipDownTr.hit || lipDownTr.planeNormal[2] < PM_MIN_STEP_NORMAL) break;

            const ledgeOriginZ = lipDownTr.endpos[2];
            const ledgeTopZ = ledgeOriginZ + PLAYER_MINS[2];
            const ledgeAboveWater = ledgeTopZ - waterSurfaceZ;
            const ledgeRise = ledgeOriginZ - state.origin[2];

            if (
              ledgeAboveWater >= -2 &&
              ledgeAboveWater <= 50 &&
              ledgeRise > 4 &&
              ledgeRise <= 90
            ) {
              // Ensure the detected ledge top is genuinely dry (not submerged)
              V_NUDGE[0] = lipX;
              V_NUDGE[1] = lipY;
              V_NUDGE[2] = ledgeTopZ + 2;
              if ((collider.pointContents(V_NUDGE) & MASK_WATER) === 0) {
                // Verify unobstructed upward + horizontal climb clearance (rejects overhangs & PLAYERCLIP fences)
                V_PROBE[0] = state.origin[0];
                V_PROBE[1] = state.origin[1];
                V_PROBE[2] = ledgeOriginZ;
                const upClearTr = traceWithPlatsInto(
                  collider,
                  PLAYER_MINS,
                  maxs,
                  state.origin,
                  V_PROBE,
                  MASK_PLAYERSOLID,
                  TR_C,
                  activePlats,
                );
                if (!upClearTr.startsolid && !upClearTr.allsolid && upClearTr.fraction === 1) {
                  V_PROBE2[0] = lipX;
                  V_PROBE2[1] = lipY;
                  V_PROBE2[2] = ledgeOriginZ;
                  const acrossClearTr = traceWithPlatsInto(
                    collider,
                    PLAYER_MINS,
                    maxs,
                    V_PROBE,
                    V_PROBE2,
                    MASK_PLAYERSOLID,
                    TR_C,
                    activePlats,
                  );
                  if (
                    !acrossClearTr.startsolid &&
                    !acrossClearTr.allsolid &&
                    acrossClearTr.fraction === 1
                  ) {
                    climbable = true;
                  }
                }
              }
            }
            break;
          }

          if (climbable) {
            // Blend forward look and wall-inward normal so both straight-on and 45°-60° bank exits
            // carry enough horizontal reach (~75-80 u/s) to step cleanly onto 16u-48u dry lips.
            const blendX = flatFwdX + normInX;
            const blendY = flatFwdY + normInY;
            const blendLen = Math.hypot(blendX, blendY);
            const launchSpeedXY = 78;
            if (blendLen > 0.001) {
              state.velocity[0] = (blendX / blendLen) * launchSpeedXY;
              state.velocity[1] = (blendY / blendLen) * launchSpeedXY;
            } else {
              state.velocity[0] = normInX * launchSpeedXY;
              state.velocity[1] = normInY * launchSpeedXY;
            }
            state.velocity[2] = 350;
            state.onGround = false;
            catWaterJumpTime = WATERJUMP_MAX_TIME_SEC;
          }
        }
      }
    }
  }

  // Always honor jump release even during waterjump so post-ledge / uber double-jumps are never eaten
  if (!inJump) {
    state.jumpHeld = false;
  }

  // Tick waterjump lockout timer
  if (catWaterJumpTime > 0) {
    catWaterJumpTime -= dt;
    if (catWaterJumpTime <= 0) catWaterJumpTime = 0;
  }

  // 3. Execute movement branch
  if (catWaterJumpTime > 0) {
    // Waterjump has no air steering, falls under gravity, preserves primal vel across pool lip
    if (cfg.halfGravityVerlet) {
      const halfG = 0.5 * PM_GRAVITY * dt;
      state.velocity[2] -= halfG;
      stepSlideMove(collider, state, maxs, dt, PM_STEPSIZE, cfg, true, activePlats);
      state.velocity[2] -= halfG;
    } else {
      state.velocity[2] -= PM_GRAVITY * dt;
      stepSlideMove(collider, state, maxs, dt, PM_STEPSIZE, cfg, true, activePlats);
    }
    if (state.velocity[2] < 0) {
      catWaterJumpTime = 0;
    }
  } else {
    // Check jump / water swim-up
    if (inJump && !state.jumpHeld) {
      if (catWaterLevel >= 2) {
        state.onGround = false;
        if (state.velocity[2] > -300) {
          if ((catWaterType & CONTENTS_WATER) !== 0) state.velocity[2] = 100;
          else if ((catWaterType & CONTENTS_SLIME) !== 0) state.velocity[2] = 80;
          else state.velocity[2] = 50;
        }
      } else if (state.onGround) {
        state.jumpHeld = true;
        state.onGround = false;
        const risingPlatVelZ = catGroundPlatVelZ > 0 ? catGroundPlatVelZ : 0;
        let jumpVel = PM_JUMPVELOCITY + risingPlatVelZ;
        if (Number.isFinite(cfg.maxJumpVelocity)) {
          const cap =
            risingPlatVelZ > 0
              ? Math.max(cfg.maxJumpVelocity, PM_JUMPVELOCITY + risingPlatVelZ)
              : cfg.maxJumpVelocity;
          if (state.velocity[2] > cap) {
            jumpVel = 0;
          } else if (state.velocity[2] + jumpVel > cap) {
            jumpVel = cap - state.velocity[2];
          }
        }
        if (jumpVel > 0) {
          state.velocity[2] += jumpVel;
          const minJumpVel = PM_JUMPVELOCITY + risingPlatVelZ;
          if (state.velocity[2] < minJumpVel) {
            state.velocity[2] = minJumpVel;
          }
        }
      }
    }

    const groundSurfaceFlags = catGroundSurfaceFlags;
    const waterLevel = catWaterLevel;
    applyFriction(
      state,
      inForward,
      inRight,
      inCrouch,
      cfg,
      flatFwdX,
      flatFwdY,
      rightX,
      rightY,
      groundSurfaceFlags,
      onLadder,
      waterLevel,
      dt,
    );

    if (waterLevel >= 2) {
      // PM_WaterMove: 3D swimming with gentle sink drift when idle
      let wishX = (fwd3X * inForward + rightX * inRight) * PM_MAXSPEED;
      let wishY = (fwd3Y * inForward + rightY * inRight) * PM_MAXSPEED;
      let wishZ = fwd3Z * inForward * PM_MAXSPEED;
      const upMove = inJump ? PM_MAXSPEED : inCrouch ? -PM_MAXSPEED : 0;
      if (inForward === 0 && inRight === 0 && upMove === 0) {
        wishZ -= 60;
      } else {
        wishZ += upMove;
      }

      if (onLadder && Math.abs(state.velocity[2]) <= 200) {
        if (inPitch >= LADDER_PITCH_RAD && inForward > 0) wishZ = 200;
        else if (inPitch <= -LADDER_PITCH_RAD && inForward > 0) wishZ = -200;
        else if (inJump) wishZ = 200;
        else if (inCrouch) wishZ = -200;
        else wishZ = 0;

        if (!state.onGround) {
          if (wishX < -25) wishX = -25;
          else if (wishX > 25) wishX = 25;
          if (wishY < -25) wishY = -25;
          else if (wishY > 25) wishY = 25;
        }
      }

      const rawLen = Math.hypot(wishX, wishY, wishZ);
      let wishSpeed = rawLen > PM_MAXSPEED ? PM_MAXSPEED : rawLen;
      const wx = rawLen > 0.0001 ? wishX / rawLen : 0;
      const wy = rawLen > 0.0001 ? wishY / rawLen : 0;
      const wz = rawLen > 0.0001 ? wishZ / rawLen : 0;
      wishSpeed *= PM_WATERMULT;

      accelerate(state.velocity, wx, wy, wz, wishSpeed, PM_WATERACCELERATE, dt);
      stepSlideMove(collider, state, maxs, dt, PM_STEPSIZE, cfg, false, activePlats);
    } else if (onLadder) {
      // Ladder climb: ±25 horizontal clamp ONLY when airborne, Q2 gravity decay when idle
      const maxSpeed = state.ducked ? PM_DUCKSPEED : PM_MAXSPEED;
      let wishX = (flatFwdX * inForward + rightX * inRight) * maxSpeed;
      let wishY = (flatFwdY * inForward + rightY * inRight) * maxSpeed;
      let wishZ = 0;

      if (Math.abs(state.velocity[2]) <= 200) {
        if (inPitch >= LADDER_PITCH_RAD && inForward > 0) wishZ = 200;
        else if (inPitch <= -LADDER_PITCH_RAD && inForward > 0) wishZ = -200;
        else if (inJump) wishZ = 200;
        else if (inCrouch) wishZ = -200;
        else wishZ = 0;

        if (!state.onGround) {
          if (wishX < -25) wishX = -25;
          else if (wishX > 25) wishX = 25;
          if (wishY < -25) wishY = -25;
          else if (wishY > 25) wishY = 25;
        }
      }

      const rawLen = Math.hypot(wishX, wishY, wishZ);
      const wishSpeed = rawLen > maxSpeed ? maxSpeed : rawLen;
      const wx = rawLen > 0.0001 ? wishX / rawLen : 0;
      const wy = rawLen > 0.0001 ? wishY / rawLen : 0;
      const wz = rawLen > 0.0001 ? wishZ / rawLen : 0;

      accelerate(state.velocity, wx, wy, wz, wishSpeed, PM_ACCELERATE, dt);
      if (wishZ === 0) {
        if (state.velocity[2] > 0) {
          state.velocity[2] -= PM_GRAVITY * dt;
          if (state.velocity[2] < 0) state.velocity[2] = 0;
        } else if (state.velocity[2] < 0) {
          state.velocity[2] += PM_GRAVITY * dt;
          if (state.velocity[2] > 0) state.velocity[2] = 0;
        }
      }
      stepSlideMove(collider, state, maxs, dt, PM_STEPSIZE, cfg, false, activePlats);
    } else if (state.onGround) {
      const maxSpeed = state.ducked ? PM_DUCKSPEED : PM_MAXSPEED;
      const wishX = (flatFwdX * inForward + rightX * inRight) * maxSpeed;
      const wishY = (flatFwdY * inForward + rightY * inRight) * maxSpeed;
      const rawLen = Math.hypot(wishX, wishY);
      const wishSpeed = rawLen > maxSpeed ? maxSpeed : rawLen;
      const wx = rawLen > 0.0001 ? wishX / rawLen : 0;
      const wy = rawLen > 0.0001 ? wishY / rawLen : 0;
      const slideStep =
        Number.isFinite(cfg.crouchSlideStepSize) && cfg.crouchSlideStepSize >= 0
          ? cfg.crouchSlideStepSize
          : PM_STEPSIZE;

      if (cfg.oldSlopePhysics || state.jumpHeld) {
        // Authentic Q2 / oldmovephysics 1 (plus DP2 jumpHeld escape hatch):
        // zero ground gravity for crisp downhill slope-skipping, no <150 bump clamp.
        state.velocity[2] = 0;
        accelerate(state.velocity, wx, wy, 0, wishSpeed, PM_ACCELERATE, dt);
        state.velocity[2] = 0;
        if (state.velocity[0] !== 0 || state.velocity[1] !== 0) {
          const stepSize = state.crouchSliding ? slideStep : PM_STEPSIZE;
          stepSlideMove(collider, state, maxs, dt, stepSize, cfg, false, activePlats);
        }
      } else {
        // DP2 b33-b48 jitslope / rampslide handling
        let accel = PM_ACCELERATE;
        if (state.velocity[2] > 0 && state.velocity[2] < 150) {
          state.velocity[2] = 0;
        }
        if (state.rampSliding) {
          const s2d = Math.hypot(state.velocity[0], state.velocity[1]);
          const dot = s2d > 0.01 ? (state.velocity[0] * wx + state.velocity[1] * wy) / s2d : 0;
          if (dot > 0.01) {
            accel = cfg.airAccel;
          } else {
            state.rampSliding = false;
            applyFriction(
              state,
              inForward,
              inRight,
              inCrouch,
              cfg,
              flatFwdX,
              flatFwdY,
              rightX,
              rightY,
              groundSurfaceFlags,
              false,
              waterLevel,
              dt,
            );
          }
        }
        state.velocity[2] -= PM_GRAVITY * dt;
        accelerate(state.velocity, wx, wy, 0, wishSpeed, accel, dt);
        if (state.velocity[0] !== 0 || state.velocity[1] !== 0 || state.velocity[2] !== 0) {
          const stepSize = state.crouchSliding ? slideStep : PM_STEPSIZE;
          stepSlideMove(collider, state, maxs, dt, stepSize, cfg, false, activePlats);
        }
      }
    } else {
      // Airborne movement: authentic Q2 PM_Accelerate(cfg.airAccel) or QW airAccelerate
      const maxSpeed = state.ducked ? PM_DUCKSPEED : PM_MAXSPEED;
      const wishX = (flatFwdX * inForward + rightX * inRight) * maxSpeed;
      const wishY = (flatFwdY * inForward + rightY * inRight) * maxSpeed;
      const rawLen = Math.hypot(wishX, wishY);
      const wishSpeed = rawLen > maxSpeed ? maxSpeed : rawLen;
      const wx = rawLen > 0.0001 ? wishX / rawLen : 0;
      const wy = rawLen > 0.0001 ? wishY / rawLen : 0;

      if (cfg.airAccelMode === 'qw') {
        airAccelerate(state.velocity, wx, wy, 0, wishSpeed, cfg.airAccel, dt);
      } else {
        accelerate(state.velocity, wx, wy, 0, wishSpeed, cfg.airAccel, dt);
      }

      if (cfg.halfGravityVerlet) {
        // Half-Gravity Velocity Verlet: exact 45.55u jump apex at both 64Hz and 128Hz
        const halfG = 0.5 * PM_GRAVITY * dt;
        state.velocity[2] -= halfG;
        stepSlideMove(collider, state, maxs, dt, PM_STEPSIZE, cfg, false, activePlats);
        state.velocity[2] -= halfG;
      } else {
        state.velocity[2] -= PM_GRAVITY * dt;
        stepSlideMove(collider, state, maxs, dt, PM_STEPSIZE, cfg, false, activePlats);
      }
    }
  }

  // 4. Second categorizePosition pass AFTER movement so onGround / rampSliding / waterLevel are never 1 tick stale
  categorizePosition(
    collider,
    state,
    inForward,
    inRight,
    maxs,
    flatFwdX,
    flatFwdY,
    rightX,
    rightY,
    cfg,
    activePlats,
  );

  // Reconcile duck/uncrouch against final post-move origin & ground state (low-ceiling safe, 0-tick landing duck)
  const prevDuckedPost = state.ducked;
  checkDuck(collider, state, inCrouch, cfg, activePlats);
  if (state.ducked !== prevDuckedPost && catWaterLevel >= 2) {
    V_PROBE[0] = state.origin[0];
    V_PROBE[1] = state.origin[1];
    V_PROBE[2] = state.origin[2] + state.eyeHeight;
    catWaterLevel = (collider.pointContents(V_PROBE) & MASK_WATER) !== 0 ? 3 : 2;
    state.waterLevel = catWaterLevel;
  }

  // Keep crouchSliding cleanly synchronized on landing entry, ledge exit, wall stop, or threshold decay
  if (
    !state.onGround ||
    state.rampSliding ||
    !inCrouch ||
    !state.ducked ||
    onLadder ||
    catWaterLevel >= 2 ||
    cfg.crouchSlideFriction <= 0 ||
    (catGroundSurfaceFlags & SURF_SLICK) !== 0
  ) {
    state.crouchSliding = false;
  } else {
    const postSpeed2d = Math.hypot(state.velocity[0], state.velocity[1]);
    if (postSpeed2d <= PM_CROUCHSLIDE_STOPSPEED) {
      state.crouchSliding = false;
    } else if (!wasOnGroundBeforeMove) {
      const slideWishX = flatFwdX * inForward + rightX * inRight;
      const slideWishY = flatFwdY * inForward + rightY * inRight;
      if ((state.velocity[0] * slideWishX + state.velocity[1] * slideWishY) / postSpeed2d > 0.001) {
        state.crouchSliding = true;
      }
    }
  }

  // Post-step finite invariant: pmove can NEVER emit NaN/Infinity origin or velocity
  if (!Number.isFinite(state.origin[0])) state.origin[0] = safeOriginX;
  if (!Number.isFinite(state.origin[1])) state.origin[1] = safeOriginY;
  if (!Number.isFinite(state.origin[2])) state.origin[2] = safeOriginZ;
  if (!Number.isFinite(state.velocity[0])) state.velocity[0] = 0;
  if (!Number.isFinite(state.velocity[1])) state.velocity[1] = 0;
  if (!Number.isFinite(state.velocity[2])) state.velocity[2] = 0;
  state.waterJumpTime = catWaterJumpTime;
}
