import type { Vec3 } from '@dp3/bsp';
import {
  BARREL_PROFILES,
  BarrelId,
  MARKER_PROFILES,
  MarkerId,
  computeLowCo2VelocityMult,
} from './markers.js';
import {
  RULESET_PRESETS,
  RulesetConfig,
  RulesetId,
} from './presets.js';
import type { GameMode } from './protocol.js';

/** Base orthogonal barrel curve acceleration (u/s^2) at full museum curve; scaled by ruleset.barrelCurveMult * barrel.curveMult. */
export const BASE_ORTHOGONAL_CURVE_AMP = 240;
/** Instagib launch velocity (u/s). */
export const INSTAGIB_SPEED = 3200;
/** Instagib paintball gravity (u/s^2). */
export const INSTAGIB_GRAVITY = 120;
/** Barrel curve oscillation angular frequency (rad/s). */
export const CURVE_ANGULAR_FREQ = 7.5;
/** Vertical-to-lateral orthogonal curve acceleration ratio. */
export const CURVE_VERT_SCALE = 0.45;

const SCRATCH_STEP_VEL: Vec3 = [0, 0, 0];
const SCRATCH_CURVE_ACCEL: Vec3 = [0, 0, 0];

export interface PaintballLaunchInput {
  marker: MarkerId;
  barrel: BarrelId;
  ruleset: Readonly<RulesetConfig> | RulesetId;
  mode: GameMode;
  /** Either pass co2Percent (0..100, e.g. from PlayerSnapshot) OR co2 + co2Max (from SimPlayer). */
  co2Percent?: number;
  co2?: number;
  co2Max?: number;
  /** Optional monotonically increasing shot counter for deterministic barrel curve seed (default 0). */
  shotSeq?: number;
}

/**
 * Minimal structural ballistic parameters required to step a paintball in flight.
 * Both `PaintballBallisticParams` and server `SimProjectile` satisfy this directly with zero wrapper allocation.
 */
export interface PaintballStepParams {
  gravity: number;
  dragPerSec: number;
  curveAccelMag: number;
  curvePhase?: number;
  curveDirH?: number;
  curveDirV?: number;
}

export interface PaintballBallisticParams extends PaintballStepParams {
  speed: number;
  gravity: number;
  dragPerSec: number;
  addPlayerSpeed: number;
  co2VelMult: number;
  curveAccelMag: number;
  curvePhase: number;
  curveDirH: 1 | -1;
  curveDirV: 1 | -1;
}

export interface PaintballStepState {
  origin: Vec3;
  velocity: Vec3;
  ageSec: number;
}

/**
 * Computes authoritative launch & in-flight ballistic parameters for a paintball shot.
 * Shared 1:1 between server `MatchWorld` and client prediction / trajectory extrapolation.
 */
export function computePaintballBallistics(
  input: PaintballLaunchInput,
): PaintballBallisticParams {
  const isInstagib = input.mode === 'instagib';
  const prof = MARKER_PROFILES[isInstagib ? 'pgp' : input.marker] ?? MARKER_PROFILES.autococker;
  const barrelProf = BARREL_PROFILES[input.barrel] ?? BARREL_PROFILES.chrome;
  const rulesetCfg: Readonly<RulesetConfig> =
    typeof input.ruleset === 'string'
      ? (RULESET_PRESETS[input.ruleset] ?? RULESET_PRESETS.classic_dp2_golden)
      : input.ruleset;

  let co2Pct = 100;
  if (!isInstagib) {
    if (input.co2 !== undefined && input.co2Max !== undefined) {
      const safeCo2 = Number.isFinite(input.co2) ? Math.max(0, input.co2) : 0;
      const safeMax = Number.isFinite(input.co2Max) ? Math.max(1, input.co2Max) : 1;
      co2Pct = Math.min(100, (safeCo2 / safeMax) * 100);
    } else if (input.co2Percent !== undefined) {
      co2Pct = Number.isFinite(input.co2Percent)
        ? Math.max(0, Math.min(100, input.co2Percent))
        : 100;
    }
  }

  const rulesetSpeedMult = Number.isFinite(rulesetCfg.ballSpeedMult)
    ? Math.max(0, rulesetCfg.ballSpeedMult)
    : 1;
  const rulesetGravity = Number.isFinite(rulesetCfg.ballGravity) ? rulesetCfg.ballGravity : 0;
  const rulesetDragPerSec =
    Number.isFinite(rulesetCfg.ballDragPerSec) && rulesetCfg.ballDragPerSec > 0
      ? rulesetCfg.ballDragPerSec
      : 0;
  const rulesetAddPlayerSpeed = Number.isFinite(rulesetCfg.ballAddPlayerSpeed)
    ? rulesetCfg.ballAddPlayerSpeed
    : 0;
  const rulesetCurveMult =
    Number.isFinite(rulesetCfg.barrelCurveMult) && rulesetCfg.barrelCurveMult > 0
      ? rulesetCfg.barrelCurveMult
      : 0;

  const co2VelMult = isInstagib ? 1.0 : computeLowCo2VelocityMult(co2Pct);
  const speed = isInstagib
    ? INSTAGIB_SPEED
    : prof.baseSpeed * barrelProf.speedMult * rulesetSpeedMult * co2VelMult;
  const gravity = isInstagib
    ? INSTAGIB_GRAVITY
    : rulesetGravity * barrelProf.gravityMult;
  const dragPerSec = isInstagib ? 0 : rulesetDragPerSec;
  const addPlayerSpeed = isInstagib ? 0 : rulesetAddPlayerSpeed;
  const curveAccelMag = isInstagib
    ? 0
    : BASE_ORTHOGONAL_CURVE_AMP * rulesetCurveMult * barrelProf.curveMult;

  const seq =
    input.shotSeq !== undefined && Number.isFinite(input.shotSeq)
      ? Math.trunc(input.shotSeq)
      : 0;
  const curvePhase = (((seq % 7) + 7) % 7) * 0.9;
  const curveDirH: 1 | -1 = (seq & 1) === 0 ? 1 : -1;
  const curveDirV: 1 | -1 = (seq & 2) === 0 ? 1 : -1;

  return {
    speed,
    gravity,
    dragPerSec,
    addPlayerSpeed,
    co2VelMult,
    curveAccelMag,
    curvePhase,
    curveDirH,
    curveDirV,
  };
}

/**
 * Computes initial paintball launch velocity in Q2 Z-up units/sec with optional local orthogonal
 * yaw/pitch spread and shooter velocity inheritance.
 * Zero heap allocations when `out` is provided; safe when `out` aliases `forward` or `playerVelocity`.
 */
export function computePaintballLaunchVelocity(
  forward: readonly [number, number, number],
  playerVelocity: readonly [number, number, number] | null | undefined,
  speed: number,
  addPlayerSpeed = 0,
  playerOnGround = false,
  spreadYawRad = 0,
  spreadPitchRad = 0,
  out: Vec3 = [0, 0, 0],
): Vec3 {
  const rawFx = forward[0];
  const rawFy = forward[1];
  const rawFz = forward[2];

  let dx = 1;
  let dy = 0;
  let dz = 0;
  if (Number.isFinite(rawFx) && Number.isFinite(rawFy) && Number.isFinite(rawFz)) {
    const fLen = Math.hypot(rawFx, rawFy, rawFz);
    if (fLen > 1e-8 && Number.isFinite(fLen)) {
      const invF = 1 / fLen;
      dx = rawFx * invF;
      dy = rawFy * invF;
      dz = rawFz * invF;
    }
  }

  const sy = Number.isFinite(spreadYawRad) ? spreadYawRad : 0;
  const sp = Number.isFinite(spreadPitchRad) ? spreadPitchRad : 0;
  if (sy !== 0 || sp !== 0) {
    const hLen = Math.hypot(dx, dy);
    let rx: number;
    let ry: number;
    let rz: number;
    let ux: number;
    let uy: number;
    let uz: number;

    if (hLen > 1e-4) {
      const invH = 1 / hLen;
      rx = dy * invH;
      ry = -dx * invH;
      rz = 0;
      ux = -dx * dz * invH;
      uy = -dy * dz * invH;
      uz = hLen;
    } else {
      // Orthonormal basis near +/-90 deg pitch without gimbal singularity
      const rx0 = 1 - dx * dx;
      const ry0 = -dx * dy;
      const rz0 = -dx * dz;
      const invR = 1 / Math.hypot(rx0, ry0, rz0);
      rx = rx0 * invR;
      ry = ry0 * invR;
      rz = rz0 * invR;
      const sgn = dz >= 0 ? 1 : -1;
      ux = sgn * (dy * rz - dz * ry);
      uy = sgn * (dz * rx - dx * rz);
      uz = sgn * (dx * ry - dy * rx);
    }

    const cosP = Math.cos(sp);
    const sinP = Math.sin(sp);
    const cosY = Math.cos(sy);
    const sinY = Math.sin(sy);
    const localF = cosP * cosY;
    const localR = cosP * sinY;
    const localU = sinP;

    const ndx = dx * localF + rx * localR + ux * localU;
    const ndy = dy * localF + ry * localR + uy * localU;
    const ndz = dz * localF + rz * localR + uz * localU;
    const nLen = Math.hypot(ndx, ndy, ndz);
    if (nLen > 1e-8 && Number.isFinite(nLen)) {
      const invN = 1 / nLen;
      dx = ndx * invN;
      dy = ndy * invN;
      dz = ndz * invN;
    }
  }

  const safeSpeed = Number.isFinite(speed) ? speed : 0;
  const safeAdd = Number.isFinite(addPlayerSpeed) ? addPlayerSpeed : 0;
  const pvx =
    playerVelocity && Number.isFinite(playerVelocity[0]) ? playerVelocity[0] : 0;
  const pvy =
    playerVelocity && Number.isFinite(playerVelocity[1]) ? playerVelocity[1] : 0;
  const rawPvz =
    playerVelocity && Number.isFinite(playerVelocity[2]) ? playerVelocity[2] : 0;
  const pVz = playerOnGround && rawPvz < 0 ? 0 : rawPvz;

  const ovx = dx * safeSpeed + pvx * safeAdd;
  const ovy = dy * safeSpeed + pvy * safeAdd;
  const ovz = dz * safeSpeed + pVz * safeAdd;
  out[0] = Number.isFinite(ovx) ? ovx : 0;
  out[1] = Number.isFinite(ovy) ? ovy : 0;
  out[2] = Number.isFinite(ovz) ? ovz : 0;
  return out;
}

/**
 * Computes true velocity-orthogonal barrel curve acceleration (u/s^2) with zero world-X axis bias.
 * Strictly orthogonal to `vel` across all 3D orientations including extreme +/-89..90 deg pitches.
 * Zero heap allocations when `out` is provided; safe when `out` aliases `vel`.
 */
export function computeOrthogonalCurveAccel(
  vel: readonly [number, number, number],
  curvePhaseRad: number,
  curveAccelMag: number,
  curveDirH = 1,
  curveDirV = 1,
  out: Vec3 = [0, 0, 0],
): Vec3 {
  if (
    !(curveAccelMag > 0) ||
    !Number.isFinite(curveAccelMag) ||
    !Number.isFinite(curvePhaseRad)
  ) {
    out[0] = 0;
    out[1] = 0;
    out[2] = 0;
    return out;
  }

  const vx = vel[0];
  const vy = vel[1];
  const vz = vel[2];
  if (!Number.isFinite(vx) || !Number.isFinite(vy) || !Number.isFinite(vz)) {
    out[0] = 0;
    out[1] = 0;
    out[2] = 0;
    return out;
  }

  const vLen = Math.hypot(vx, vy, vz);
  if (!(vLen > 1) || !Number.isFinite(vLen)) {
    out[0] = 0;
    out[1] = 0;
    out[2] = 0;
    return out;
  }

  const dirH = Number.isFinite(curveDirH) ? curveDirH : 1;
  const dirV = Number.isFinite(curveDirV) ? curveDirV : 1;

  const invV = 1 / vLen;
  const fx = vx * invV;
  const fy = vy * invV;
  const fz = vz * invV;
  const hLen = Math.hypot(fx, fy);

  let rx: number;
  let ry: number;
  let rz: number;
  let ux: number;
  let uy: number;
  let uz: number;

  if (hLen > 1e-4) {
    const invH = 1 / hLen;
    rx = fy * invH;
    ry = -fx * invH;
    rz = 0;
    ux = -fx * fz * invH;
    uy = -fy * fz * invH;
    uz = hLen;
  } else {
    // Exact velocity-orthogonal basis at vertical / near-vertical pitch (reduces to r=(1,0,0), u=(0,1,0) at exact +/-Z)
    const rx0 = 1 - fx * fx;
    const ry0 = -fx * fy;
    const rz0 = -fx * fz;
    const invR = 1 / Math.hypot(rx0, ry0, rz0);
    rx = rx0 * invR;
    ry = ry0 * invR;
    rz = rz0 * invR;
    const sgn = fz >= 0 ? 1 : -1;
    ux = sgn * (fy * rz - fz * ry);
    uy = sgn * (fz * rx - fx * rz);
    uz = sgn * (fx * ry - fy * rx);
  }

  const latAcc = Math.cos(curvePhaseRad) * curveAccelMag * dirH;
  const vertAcc = Math.sin(curvePhaseRad) * curveAccelMag * CURVE_VERT_SCALE * dirV;

  const ax = rx * latAcc + ux * vertAcc;
  const ay = ry * latAcc + uy * vertAcc;
  const az = rz * latAcc + uz * vertAcc;
  out[0] = Number.isFinite(ax) ? ax : 0;
  out[1] = Number.isFinite(ay) ? ay : 0;
  out[2] = Number.isFinite(az) ? az : 0;
  return out;
}

/**
 * Zero-allocation symplectic Euler paintball integration step:
 *   1. Gravity (`vz -= gravity * dtSec`)
 *   2. Exponential air drag (`vel *= exp(-dragPerSec * dtSec)`)
 *   3. Velocity-orthogonal barrel curve (`vel += curveAccel(vel, phase) * dtSec`)
 *   4. Position update (`outOrigin = origin + outVel * dtSec`)
 *
 * Safe when `outOrigin === origin` and/or `outVel === vel`.
 */
export function stepPaintballInto(
  origin: readonly [number, number, number],
  vel: readonly [number, number, number],
  params: PaintballStepParams,
  dtSec: number,
  ageSec: number,
  outOrigin: Vec3,
  outVel: Vec3,
): void {
  const ox = Number.isFinite(origin[0]) ? origin[0] : 0;
  const oy = Number.isFinite(origin[1]) ? origin[1] : 0;
  const oz = Number.isFinite(origin[2]) ? origin[2] : 0;

  let vx = Number.isFinite(vel[0]) ? vel[0] : 0;
  let vy = Number.isFinite(vel[1]) ? vel[1] : 0;
  let vz = Number.isFinite(vel[2]) ? vel[2] : 0;

  if (!(dtSec > 0) || !Number.isFinite(dtSec)) {
    outOrigin[0] = ox;
    outOrigin[1] = oy;
    outOrigin[2] = oz;
    outVel[0] = vx;
    outVel[1] = vy;
    outVel[2] = vz;
    return;
  }

  const gravity = Number.isFinite(params.gravity) ? params.gravity : 0;
  const nextVz = vz - gravity * dtSec;
  vz = Number.isFinite(nextVz) ? nextVz : 0;

  const dragPerSec = Number.isFinite(params.dragPerSec) ? params.dragPerSec : 0;
  if (dragPerSec > 0) {
    const dragExp = dragPerSec * dtSec;
    const dragScale = dragExp >= 745 ? 0 : Math.exp(-dragExp);
    vx *= dragScale;
    vy *= dragScale;
    vz *= dragScale;
  }

  const curveAccelMag = Number.isFinite(params.curveAccelMag) ? params.curveAccelMag : 0;
  if (curveAccelMag > 0) {
    const safeAge = Number.isFinite(ageSec) && ageSec > 0 ? ageSec : 0;
    const basePhase =
      params.curvePhase !== undefined && Number.isFinite(params.curvePhase)
        ? params.curvePhase
        : 0;
    const phase = basePhase + safeAge * CURVE_ANGULAR_FREQ;
    SCRATCH_STEP_VEL[0] = vx;
    SCRATCH_STEP_VEL[1] = vy;
    SCRATCH_STEP_VEL[2] = vz;
    computeOrthogonalCurveAccel(
      SCRATCH_STEP_VEL,
      phase,
      curveAccelMag,
      params.curveDirH ?? 1,
      params.curveDirV ?? 1,
      SCRATCH_CURVE_ACCEL,
    );
    const cvx = vx + SCRATCH_CURVE_ACCEL[0] * dtSec;
    const cvy = vy + SCRATCH_CURVE_ACCEL[1] * dtSec;
    const cvz = vz + SCRATCH_CURVE_ACCEL[2] * dtSec;
    vx = Number.isFinite(cvx) ? cvx : vx;
    vy = Number.isFinite(cvy) ? cvy : vy;
    vz = Number.isFinite(cvz) ? cvz : vz;
  }

  outVel[0] = Number.isFinite(vx) ? vx : 0;
  outVel[1] = Number.isFinite(vy) ? vy : 0;
  outVel[2] = Number.isFinite(vz) ? vz : 0;
  const nx = ox + outVel[0] * dtSec;
  const ny = oy + outVel[1] * dtSec;
  const nz = oz + outVel[2] * dtSec;
  outOrigin[0] = Number.isFinite(nx) ? nx : ox;
  outOrigin[1] = Number.isFinite(ny) ? ny : oy;
  outOrigin[2] = Number.isFinite(nz) ? nz : oz;
}

/**
 * Convenience zero-allocation in-place paintball integration helper.
 */
export function stepPaintballInPlace(
  origin: Vec3,
  vel: Vec3,
  params: PaintballStepParams,
  dtSec: number,
  ageSec = 0,
): void {
  stepPaintballInto(origin, vel, params, dtSec, ageSec, origin, vel);
}

/**
 * Steps paintball velocity and position by `dtSec` and returns `{ origin, velocity }`.
 * Safe when `outOrigin === origin` and/or `outVel === vel`.
 */
export function stepPaintballVelocityAndPosition(
  origin: readonly [number, number, number],
  vel: readonly [number, number, number],
  params: PaintballStepParams,
  dtSec: number,
  ageSec = 0,
  outOrigin: Vec3 = [0, 0, 0],
  outVel: Vec3 = [0, 0, 0],
): { origin: Vec3; velocity: Vec3 } {
  stepPaintballInto(origin, vel, params, dtSec, ageSec, outOrigin, outVel);
  return { origin: outOrigin, velocity: outVel };
}

/**
 * Samples a paintball trajectory from `initialAgeSec` over `totalSec` using fixed `stepDt` steps
 * (default `1 / 64` s), always including the initial state at index 0 and any exact final remainder step.
 */
export function samplePaintballTrajectory(
  origin: readonly [number, number, number],
  vel: readonly [number, number, number],
  params: PaintballStepParams,
  totalSec: number,
  stepDt = 1 / 64,
  initialAgeSec = 0,
): PaintballStepState[] {
  const ox = Number.isFinite(origin[0]) ? origin[0] : 0;
  const oy = Number.isFinite(origin[1]) ? origin[1] : 0;
  const oz = Number.isFinite(origin[2]) ? origin[2] : 0;
  const vx = Number.isFinite(vel[0]) ? vel[0] : 0;
  const vy = Number.isFinite(vel[1]) ? vel[1] : 0;
  const vz = Number.isFinite(vel[2]) ? vel[2] : 0;
  let curAge = Number.isFinite(initialAgeSec) && initialAgeSec > 0 ? initialAgeSec : 0;

  const samples: PaintballStepState[] = [
    {
      origin: [ox, oy, oz],
      velocity: [vx, vy, vz],
      ageSec: curAge,
    },
  ];

  if (!(totalSec > 0) || !Number.isFinite(totalSec)) {
    return samples;
  }

  const safeStepDt =
    Number.isFinite(stepDt) && stepDt > 0 ? Math.max(1e-6, stepDt) : 1 / 64;
  const eps = Math.min(totalSec * 0.5, 1e-11 * Math.max(1, totalSec));
  const curOrigin: Vec3 = [ox, oy, oz];
  const curVel: Vec3 = [vx, vy, vz];
  let elapsed = 0;
  let steps = 0;
  const maxSteps = 100_000;

  while (elapsed + eps < totalSec && steps < maxSteps) {
    const rem = totalSec - elapsed;
    const step = rem <= safeStepDt + eps ? rem : safeStepDt;
    stepPaintballInto(curOrigin, curVel, params, step, curAge, curOrigin, curVel);
    elapsed += step;
    curAge += step;
    steps++;
    samples.push({
      origin: [curOrigin[0], curOrigin[1], curOrigin[2]],
      velocity: [curVel[0], curVel[1], curVel[2]],
      ageSec: curAge,
    });
  }

  return samples;
}
