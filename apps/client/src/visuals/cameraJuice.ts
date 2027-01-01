import * as THREE from 'three/webgpu';
import { TeamColor } from '@dp3/bsp';
import { TEAM_CSS } from '../render/paintVfx.js';

export type CameraFeelMode = 'esports_full' | 'subtle' | 'pure_q2';

export type StreakTierName = '' | 'DOUBLE TAG' | 'TRIPLE TAG' | 'MEGA TAG' | 'UNSTOPPABLE';

export interface CameraJuiceConfig {
  feelMode?: CameraFeelMode;
  speedFovEnabled?: boolean;
  baseFovDeg?: number;
}

export interface CameraJuiceInput {
  /** Frame delta in seconds (internally clamped to [0, 0.05]). */
  dt: number;
  /** Player horizontal look yaw in Q2 radians (+X = 0, +Y = PI/2). */
  yawRad: number;
  /** Player velocity in Quake 2 units/sec (X, Y horizontal, Z vertical). */
  velX: number;
  velY: number;
  velZ: number;
  onGround: boolean;
  crouchSliding: boolean;
  ducked?: boolean;
  /** Optional mouse delta for this frame (if not already fed via pushMouseDelta). */
  mouseDx?: number;
  mouseDy?: number;
  /** Optional explicit landing impact speed in m/s (overrides auto-detected landing). */
  landingImpactMps?: number;
}

export interface CameraJuiceOutput {
  /** Translational vertical eye dip in meters ([-0.075, 0], strictly 0 in pure_q2). */
  eyeOffsetY: number;
  /** Camera roll in radians around forward sightline (strictly 0 in pure_q2). */
  cameraRollRad: number;
  /** Strictly 0 always — guaranteed ZERO pitch aim interference! */
  readonly cameraPitchDeltaRad: 0;
  /** Strictly 0 always — guaranteed ZERO yaw aim interference! */
  readonly cameraYawDeltaRad: 0;
  /** Additive Speed-FOV above 350 u/s in degrees ([0, 6], 0 in pure_q2 or disabled). */
  fovAdditiveDeg: number;
  /** Effective camera FOV (`baseFovDeg + fovAdditiveDeg`). */
  effectiveFovDeg: number;
  /** Additive viewmodel position offset [x, y, z] in meters (camera local space). */
  viewmodelOffsetPos: [number, number, number];
  /** Additive viewmodel rotation offset [rx, ry, rz] in radians (camera local space). */
  viewmodelOffsetRot: [number, number, number];
}

export interface CriticallyDampedSpringState {
  value: number;
  velocity: number;
}

export const CAMERA_FEEL_SCALES: Record<CameraFeelMode, number> = {
  esports_full: 1.0,
  subtle: 0.45,
  pure_q2: 0.0,
};

export const MAX_LANDING_DIP_M = 0.075;
export const STRAFE_ROLL_MAX_DEG = 0.85;
export const CROUCH_SLIDE_ROLL_MAX_DEG = 2.2;
export const SPEED_FOV_THRESHOLD_UPS = 350;
export const SPEED_FOV_MAX_UPS = 620;
export const SPEED_FOV_MAX_ADD_DEG = 6.0;
export const STREAK_CHAIN_WINDOW_MS = 5500;
export const CORNER_FLASH_DURATION_SEC = 0.045;

const DEG2RAD = Math.PI / 180;
const STRAFE_ROLL_MAX_RAD = STRAFE_ROLL_MAX_DEG * DEG2RAD;
const SLIDE_ROLL_MAX_RAD = CROUCH_SLIDE_ROLL_MAX_DEG * DEG2RAD;
const LAND_SPRING_OMEGA = 22.0;
const ROLL_SPRING_OMEGA = 16.5;
const SLIDE_ROLL_SPRING_OMEGA = 19.5;
const FOV_SPRING_OMEGA = 10.0;
const SWAY_SPRING_OMEGA = 24.0;
const MAX_PENDING_MOUSE_DELTA = 2400;
const MAX_REASONABLE_VEL_UPS = 5000;

const TMP_LOOK = new THREE.Vector3();

function finiteOr(v: number | undefined, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

/**
 * NaN-safe clamp: never leaks NaN downstream (maps NaN to 0 when 0 lies in [lo, hi], else lo).
 */
function clamp(v: number, lo: number, hi: number): number {
  if (Number.isNaN(v)) {
    return lo <= 0 && hi >= 0 ? 0 : lo;
  }
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Exact analytical critically-damped 2nd-order spring integrator.
 * Unconditionally stable across 30Hz–360Hz with zero timestep-dependent overshoot,
 * zero heap allocations, and strict NaN/extreme-dt immunity.
 */
export function stepCriticallyDampedSpring(
  state: CriticallyDampedSpringState,
  target: number,
  omega: number,
  dt: number,
): number {
  const safeTarget = Number.isFinite(target) ? target : 0;
  if (!Number.isFinite(state.value)) state.value = safeTarget;
  if (!Number.isFinite(state.velocity)) state.velocity = 0;
  if (!Number.isFinite(dt) || dt <= 0 || !Number.isFinite(omega) || omega <= 0) {
    return state.value;
  }
  const x = omega * dt;
  // Smoothly settle directly to target for huge timesteps (prevents Infinity * 0 = NaN)
  if (x >= 32) {
    state.value = safeTarget;
    state.velocity = 0;
    return safeTarget;
  }
  const exp = Math.exp(-x);
  const delta = state.value - safeTarget;
  const temp = (state.velocity + omega * delta) * dt;
  const nextVel = (state.velocity - omega * temp) * exp;
  const nextVal = safeTarget + (delta + temp) * exp;
  if (!Number.isFinite(nextVal) || !Number.isFinite(nextVel)) {
    state.value = safeTarget;
    state.velocity = 0;
    return safeTarget;
  }
  state.velocity = nextVel;
  state.value = nextVal;
  if (Math.abs(state.value - safeTarget) < 1e-6 && Math.abs(state.velocity) < 1e-6) {
    state.value = safeTarget;
    state.velocity = 0;
  }
  return state.value;
}

/**
 * Pure Speed-FOV additive helper (>350 u/s -> +0..6° scaled by CameraFeelMode).
 */
export function computeSpeedFovAdditiveDeg(
  speed2dUps: number,
  feelMode: CameraFeelMode,
  speedFovEnabled: boolean,
): number {
  const scale = CAMERA_FEEL_SCALES[feelMode] ?? 0;
  if (
    !speedFovEnabled ||
    scale <= 0 ||
    !Number.isFinite(speed2dUps) ||
    speed2dUps <= SPEED_FOV_THRESHOLD_UPS
  ) {
    return 0;
  }
  const t = clamp(
    (speed2dUps - SPEED_FOV_THRESHOLD_UPS) / (SPEED_FOV_MAX_UPS - SPEED_FOV_THRESHOLD_UPS),
    0,
    1,
  );
  // Smooth ease-out curve so strafe-jump gains feel responsive right past 350 u/s
  const curved = t * (1.25 - 0.25 * t);
  return clamp(curved, 0, 1) * SPEED_FOV_MAX_ADD_DEG * scale;
}

/**
 * Pure multi-tag streak tier classifier.
 */
export function getStreakLabel(streakCount: number): StreakTierName {
  if (!Number.isFinite(streakCount) || streakCount < 2) return '';
  if (streakCount === 2) return 'DOUBLE TAG';
  if (streakCount === 3) return 'TRIPLE TAG';
  if (streakCount === 4) return 'MEGA TAG';
  return 'UNSTOPPABLE';
}

/**
 * Zero-Aim-Interference 180Hz–360Hz Camera & Viewmodel Juice Controller.
 *
 * Guarantees:
 *  - `cameraPitchDeltaRad` and `cameraYawDeltaRad` are ALWAYS strictly `0`.
 *  - `pure_q2` zeroes roll, FOV warp, viewmodel sway, and translational landing dip.
 *  - Zero per-frame heap allocations (mutates preallocated `output` struct in place).
 */
export class CameraJuiceController {
  private feelMode: CameraFeelMode;
  private speedFovEnabled: boolean;
  private baseFovDeg: number;

  // Critically-damped spring states (zero heap churn)
  private readonly landDipSpring: CriticallyDampedSpringState = { value: 0, velocity: 0 };
  private readonly rollSpring: CriticallyDampedSpringState = { value: 0, velocity: 0 };
  private readonly fovSpring: CriticallyDampedSpringState = { value: 0, velocity: 0 };
  private readonly swayXSpring: CriticallyDampedSpringState = { value: 0, velocity: 0 };
  private readonly swayYSpring: CriticallyDampedSpringState = { value: 0, velocity: 0 };
  private readonly swayRollSpring: CriticallyDampedSpringState = { value: 0, velocity: 0 };

  // Accumulated mouse deltas between frames
  private pendingMouseDx = 0;
  private pendingMouseDy = 0;

  // Ground-contact state for automatic landing impact detection
  private prevOnGround = true;
  private peakAirDownVz = 0;
  private hasGroundSample = false;

  // Preallocated output object returned by update()
  readonly output: CameraJuiceOutput = {
    eyeOffsetY: 0,
    cameraRollRad: 0,
    cameraPitchDeltaRad: 0,
    cameraYawDeltaRad: 0,
    fovAdditiveDeg: 0,
    effectiveFovDeg: 98,
    viewmodelOffsetPos: [0, 0, 0],
    viewmodelOffsetRot: [0, 0, 0],
  };

  constructor(config: CameraJuiceConfig = {}) {
    this.feelMode =
      config.feelMode && config.feelMode in CAMERA_FEEL_SCALES ? config.feelMode : 'esports_full';
    this.speedFovEnabled = config.speedFovEnabled ?? true;
    this.baseFovDeg = clamp(finiteOr(config.baseFovDeg, 98), 75, 120);
    this.output.effectiveFovDeg = this.baseFovDeg;
  }

  getFeelMode(): CameraFeelMode {
    return this.feelMode;
  }

  setFeelMode(mode: CameraFeelMode): void {
    if (!(mode in CAMERA_FEEL_SCALES)) return;
    this.feelMode = mode;
    if (mode === 'pure_q2') {
      this.resetSprings();
    }
  }

  isSpeedFovEnabled(): boolean {
    return this.speedFovEnabled;
  }

  setSpeedFovEnabled(enabled: boolean): void {
    this.speedFovEnabled = enabled;
    if (!enabled) {
      this.fovSpring.value = 0;
      this.fovSpring.velocity = 0;
      this.output.fovAdditiveDeg = 0;
      this.output.effectiveFovDeg = this.baseFovDeg;
    }
  }

  getBaseFovDeg(): number {
    return this.baseFovDeg;
  }

  setBaseFovDeg(fovDeg: number): void {
    if (!Number.isFinite(fovDeg)) return;
    this.baseFovDeg = clamp(fovDeg, 75, 120);
    this.output.effectiveFovDeg = this.baseFovDeg + this.output.fovAdditiveDeg;
  }

  /**
   * Feeds raw pointer delta pixels from `pointerrawupdate`/`mousemove` without altering aim.
   * Clamps accumulated bursts so alt-tab/high-Hz pointer batches never cause erratic sway whips.
   */
  pushMouseDelta(dx: number, dy: number): void {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
    this.pendingMouseDx = clamp(
      this.pendingMouseDx + dx,
      -MAX_PENDING_MOUSE_DELTA,
      MAX_PENDING_MOUSE_DELTA,
    );
    this.pendingMouseDy = clamp(
      this.pendingMouseDy + dy,
      -MAX_PENDING_MOUSE_DELTA,
      MAX_PENDING_MOUSE_DELTA,
    );
  }

  /**
   * Injects a translational-only downward eye dip impulse on landing (ZERO pitch perturbation).
   * Scales consecutive mid-recovery impulses cleanly by remaining depth headroom so rapid
   * bunny-hops or stair drops never flat-clip against `-MAX_LANDING_DIP_M`.
   * @param impactSpeedMps Downward impact speed in meters/second (1 m/s = 32 Q2 u/s).
   */
  notifyLanding(impactSpeedMps: number): void {
    const scale = CAMERA_FEEL_SCALES[this.feelMode] ?? 0;
    if (scale <= 0 || !Number.isFinite(impactSpeedMps) || impactSpeedMps < 1.1) return;

    if (!Number.isFinite(this.landDipSpring.value)) this.landDipSpring.value = 0;
    if (!Number.isFinite(this.landDipSpring.velocity)) this.landDipSpring.velocity = 0;

    const intensity = clamp((impactSpeedMps - 1.1) / 10.5, 0, 1);
    const maxDip = MAX_LANDING_DIP_M * scale;
    const headroom = clamp(1 + this.landDipSpring.value / Math.max(1e-4, maxDip), 0.25, 1);
    const desiredPeak = maxDip * intensity * headroom;
    // Exact analytical velocity kick so critically-damped peak equals -desiredPeak at t = 1/omega
    const kickVel = -desiredPeak * Math.E * LAND_SPRING_OMEGA;
    const minVel = -maxDip * Math.E * LAND_SPRING_OMEGA;
    this.landDipSpring.velocity = Math.max(minVel, Math.min(this.landDipSpring.velocity, kickVel));
  }

  resetSprings(): void {
    this.landDipSpring.value = 0;
    this.landDipSpring.velocity = 0;
    this.rollSpring.value = 0;
    this.rollSpring.velocity = 0;
    this.fovSpring.value = 0;
    this.fovSpring.velocity = 0;
    this.swayXSpring.value = 0;
    this.swayXSpring.velocity = 0;
    this.swayYSpring.value = 0;
    this.swayYSpring.velocity = 0;
    this.swayRollSpring.value = 0;
    this.swayRollSpring.velocity = 0;
    this.pendingMouseDx = 0;
    this.pendingMouseDy = 0;
    this.prevOnGround = true;
    this.peakAirDownVz = 0;
    this.hasGroundSample = false;

    this.output.eyeOffsetY = 0;
    this.output.cameraRollRad = 0;
    this.output.fovAdditiveDeg = 0;
    this.output.effectiveFovDeg = this.baseFovDeg;
    this.output.viewmodelOffsetPos[0] = 0;
    this.output.viewmodelOffsetPos[1] = 0;
    this.output.viewmodelOffsetPos[2] = 0;
    this.output.viewmodelOffsetRot[0] = 0;
    this.output.viewmodelOffsetRot[1] = 0;
    this.output.viewmodelOffsetRot[2] = 0;
  }

  update(input: CameraJuiceInput): CameraJuiceOutput {
    const dt = clamp(finiteOr(input.dt, 0), 0, 0.05);
    const yawRad = finiteOr(input.yawRad, 0);
    const velX = clamp(finiteOr(input.velX, 0), -MAX_REASONABLE_VEL_UPS, MAX_REASONABLE_VEL_UPS);
    const velY = clamp(finiteOr(input.velY, 0), -MAX_REASONABLE_VEL_UPS, MAX_REASONABLE_VEL_UPS);
    const velZ = clamp(finiteOr(input.velZ, 0), -MAX_REASONABLE_VEL_UPS, MAX_REASONABLE_VEL_UPS);
    const dx = clamp(
      this.pendingMouseDx + finiteOr(input.mouseDx, 0),
      -MAX_PENDING_MOUSE_DELTA,
      MAX_PENDING_MOUSE_DELTA,
    );
    const dy = clamp(
      this.pendingMouseDy + finiteOr(input.mouseDy, 0),
      -MAX_PENDING_MOUSE_DELTA,
      MAX_PENDING_MOUSE_DELTA,
    );
    this.pendingMouseDx = 0;
    this.pendingMouseDy = 0;

    const scale = CAMERA_FEEL_SCALES[this.feelMode] ?? 0;

    // Track ground transitions even in pure_q2 so toggling feel modes mid-air never false-triggers
    const explicitImpact = input.landingImpactMps;
    if (typeof explicitImpact === 'number' && Number.isFinite(explicitImpact) && explicitImpact > 0) {
      this.notifyLanding(explicitImpact);
    } else if (this.hasGroundSample) {
      if (!this.prevOnGround && input.onGround) {
        const impactMps = Math.abs(Math.min(velZ, this.peakAirDownVz)) / 32;
        if (impactMps >= 1.1) {
          this.notifyLanding(impactMps);
        }
        this.peakAirDownVz = 0;
      } else if (!input.onGround) {
        if (velZ < this.peakAirDownVz) {
          this.peakAirDownVz = velZ;
        }
      } else {
        this.peakAirDownVz = 0;
      }
    }
    this.prevOnGround = Boolean(input.onGround);
    this.hasGroundSample = true;

    // Pure Quake 2 mode: strictly zero roll, zero FOV warp, zero viewmodel sway, zero dip
    if (scale <= 0) {
      this.landDipSpring.value = 0;
      this.landDipSpring.velocity = 0;
      this.rollSpring.value = 0;
      this.rollSpring.velocity = 0;
      this.fovSpring.value = 0;
      this.fovSpring.velocity = 0;
      this.swayXSpring.value = 0;
      this.swayXSpring.velocity = 0;
      this.swayYSpring.value = 0;
      this.swayYSpring.velocity = 0;
      this.swayRollSpring.value = 0;
      this.swayRollSpring.velocity = 0;

      this.output.eyeOffsetY = 0;
      this.output.cameraRollRad = 0;
      this.output.fovAdditiveDeg = 0;
      this.output.effectiveFovDeg = this.baseFovDeg;
      this.output.viewmodelOffsetPos[0] = 0;
      this.output.viewmodelOffsetPos[1] = 0;
      this.output.viewmodelOffsetPos[2] = 0;
      this.output.viewmodelOffsetRot[0] = 0;
      this.output.viewmodelOffsetRot[1] = 0;
      this.output.viewmodelOffsetRot[2] = 0;
      return this.output;
    }

    // 1. Translational-only landing dip spring (strictly <= 0, strictly 0 pitch jerk)
    const dipRaw = stepCriticallyDampedSpring(this.landDipSpring, 0, LAND_SPRING_OMEGA, dt);
    const maxDip = MAX_LANDING_DIP_M * scale;
    const clampedDip = clamp(dipRaw, -maxDip, 0) + 0;
    this.landDipSpring.value = clampedDip;
    if (clampedDip >= 0 && this.landDipSpring.velocity > 0) {
      this.landDipSpring.velocity = 0;
    }
    this.output.eyeOffsetY = clampedDip;

    // 2. Strafe roll (±0.85°) & directional crouch-slide tilt (±2.2°)
    // Q2 horizontal right vector is (sin(yaw), -cos(yaw), 0)
    const sinY = Math.sin(yawRad);
    const cosY = Math.cos(yawRad);
    const velRight = velX * sinY - velY * cosY;

    let targetRollRad: number;
    let rollOmega: number;
    if (input.crouchSliding) {
      const slideFrac = clamp(velRight / 200, -1, 1);
      targetRollRad = -slideFrac * SLIDE_ROLL_MAX_RAD * scale + 0;
      rollOmega = SLIDE_ROLL_SPRING_OMEGA;
    } else {
      const strafeFrac = clamp(velRight / 320, -1, 1);
      targetRollRad = -strafeFrac * STRAFE_ROLL_MAX_RAD * scale + 0;
      rollOmega = ROLL_SPRING_OMEGA;
    }
    const maxRollRad = SLIDE_ROLL_MAX_RAD * scale;
    const rollVal = stepCriticallyDampedSpring(this.rollSpring, targetRollRad, rollOmega, dt);
    this.output.cameraRollRad = clamp(rollVal, -maxRollRad, maxRollRad) + 0;

    // 3. Optional Speed-FOV (>350 u/s -> +0..6° additive over base FOV)
    const speed2d = Math.hypot(velX, velY);
    const targetFovAdd = computeSpeedFovAdditiveDeg(speed2d, this.feelMode, this.speedFovEnabled);
    const fovAdd = this.speedFovEnabled
      ? clamp(
          stepCriticallyDampedSpring(this.fovSpring, targetFovAdd, FOV_SPRING_OMEGA, dt),
          0,
          SPEED_FOV_MAX_ADD_DEG * scale,
        ) + 0
      : 0;
    this.output.fovAdditiveDeg = fovAdd;
    this.output.effectiveFovDeg = this.baseFovDeg + fovAdd;

    // 4. 2nd-Order Critically-Damped Spring Viewmodel Flick Sway + Strafe Tilt (ZERO aim interference!)
    // Soft-saturated rational flick curve prevents hard-clipped jitter on 180-360Hz high-polling mice
    const safeDt = Math.max(dt, 1 / 360);
    const rawFlickX = dx / (1650 * safeDt);
    const rawFlickY = dy / (1650 * safeDt);
    const flickX = clamp(rawFlickX / (1 + 0.35 * Math.abs(rawFlickX)), -1, 1);
    const flickY = clamp(rawFlickY / (1 + 0.35 * Math.abs(rawFlickY)), -1, 1);
    const strafeNorm = clamp(velRight / 320, -1, 1);

    const targetSwayX = (-flickX * 0.85 - strafeNorm * 0.35) * scale + 0;
    const targetSwayY = (flickY * 0.75 + clamp(velZ / 550, -0.45, 0.45)) * scale + 0;
    const targetSwayRoll = (-strafeNorm * 0.65 - flickX * 0.55) * scale + 0;

    const sx = stepCriticallyDampedSpring(this.swayXSpring, targetSwayX, SWAY_SPRING_OMEGA, dt);
    const sy = stepCriticallyDampedSpring(this.swayYSpring, targetSwayY, SWAY_SPRING_OMEGA, dt);
    const sr = stepCriticallyDampedSpring(this.swayRollSpring, targetSwayRoll, SWAY_SPRING_OMEGA, dt);

    // Subtle camera-local offsets that never obscure crosshair or clip near plane (0.06m)
    this.output.viewmodelOffsetPos[0] = clamp(sx * 0.022, -0.026, 0.026) + 0;
    this.output.viewmodelOffsetPos[1] = clamp(sy * 0.016, -0.02, 0.02) + 0;
    this.output.viewmodelOffsetPos[2] = clamp(Math.abs(sx) * 0.004, 0, 0.008) + 0;

    this.output.viewmodelOffsetRot[0] = clamp(sy * 0.055, -0.065, 0.065) + 0;
    this.output.viewmodelOffsetRot[1] = clamp(-sx * 0.062, -0.072, 0.072) + 0;
    this.output.viewmodelOffsetRot[2] = clamp(sr * 0.068, -0.08, 0.08) + 0;

    return this.output;
  }
}

/**
 * Applies CameraJuiceOutput to a Three.js PerspectiveCamera with GUARANTEED zero aim-ray shift.
 * `rotateZ(roll)` rotates purely around the camera's forward axis (-Z), leaving the center
 * crosshair ray identically equal to `forwardThree`.
 */
export function applyCameraJuiceToCamera(
  camera: THREE.PerspectiveCamera,
  eyeThree: THREE.Vector3,
  forwardThree: THREE.Vector3,
  juice: CameraJuiceOutput,
): void {
  const ex = Number.isFinite(eyeThree.x) ? eyeThree.x : 0;
  const ey = (Number.isFinite(eyeThree.y) ? eyeThree.y : 0) + finiteOr(juice.eyeOffsetY, 0);
  const ez = Number.isFinite(eyeThree.z) ? eyeThree.z : 0;
  camera.position.set(ex, ey, ez);

  const fx = Number.isFinite(forwardThree.x) ? forwardThree.x : 0;
  const fy = Number.isFinite(forwardThree.y) ? forwardThree.y : 0;
  const fz = Number.isFinite(forwardThree.z) ? forwardThree.z : -1;
  const fwdLenSq = fx * fx + fy * fy + fz * fz;
  if (fwdLenSq > 1e-10) {
    TMP_LOOK.set(ex + fx, ey + fy, ez + fz);
    camera.up.set(0, 1, 0);
    camera.lookAt(TMP_LOOK);
  }

  const rollRad = finiteOr(juice.cameraRollRad, 0);
  if (rollRad !== 0) {
    camera.rotateZ(rollRad);
  }
  const effFov = juice.effectiveFovDeg;
  if (Number.isFinite(effFov)) {
    const safeFov = clamp(effFov, 75, 130);
    if (Math.abs(camera.fov - safeFov) > 0.02) {
      camera.fov = safeFov;
      camera.updateProjectionMatrix();
    }
  }
}

/**
 * Applies additive viewmodel spring sway offsets onto `fpRig.root` AFTER `fpRig.update()`.
 */
export function applyViewmodelJuice(root: THREE.Object3D, juice: CameraJuiceOutput): void {
  root.position.x += finiteOr(juice.viewmodelOffsetPos[0], 0);
  root.position.y += finiteOr(juice.viewmodelOffsetPos[1], 0);
  root.position.z += finiteOr(juice.viewmodelOffsetPos[2], 0);
  root.rotation.x += finiteOr(juice.viewmodelOffsetRot[0], 0);
  root.rotation.y += finiteOr(juice.viewmodelOffsetRot[1], 0);
  root.rotation.z += finiteOr(juice.viewmodelOffsetRot[2], 0);
}

// ============================================================================
// CombatFeedbackController: Paint-Pop Hitmarker, 45ms Outer-Corner Flash & Streaks
// ============================================================================

export interface CombatFeedbackState {
  hitmarkerScale: number;
  hitmarkerOpacity: number;
  hitmarkerColor: string;
  hitmarkerElim: boolean;
  cornerFlashOpacity: number;
  cornerFlashColor: string;
  streakCount: number;
  streakLabel: StreakTierName;
  streakOpacity: number;
  streakScale: number;
}

const COMBAT_FEEDBACK_STYLE_ID = 'dp3-combat-feedback-styles';

const COMBAT_FEEDBACK_CSS = `
.dp3-corner-flash {
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: 9;
  opacity: 0;
  will-change: opacity;
  --dp3-flash-color: #3ea6ff;
  background:
    radial-gradient(circle at 0% 0%, var(--dp3-flash-color) 0%, transparent 17%),
    radial-gradient(circle at 100% 0%, var(--dp3-flash-color) 0%, transparent 17%),
    radial-gradient(circle at 0% 100%, var(--dp3-flash-color) 0%, transparent 17%),
    radial-gradient(circle at 100% 100%, var(--dp3-flash-color) 0%, transparent 17%);
}

.dp3-streak-pill {
  pointer-events: none;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 4px 12px;
  border-radius: 999px;
  background: rgba(9, 13, 20, 0.88);
  border: 1px solid rgba(57, 211, 83, 0.65);
  box-shadow: 0 4px 18px rgba(0, 0, 0, 0.45);
  font-family: var(--font-mono, 'JetBrains Mono', ui-monospace, monospace);
  font-size: 11px;
  font-weight: 800;
  letter-spacing: 0.12em;
  color: #ffffff;
  opacity: 0;
  transform: translate3d(0, -4px, 0) scale(0.92);
  will-change: transform, opacity;
}

.dp3-streak-pill.dp3-streak-floating {
  position: fixed;
  top: 88px;
  left: 50%;
  margin-left: 0;
  z-index: 12;
}

.dp3-streak-count {
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.14);
  color: #ffffff;
}

#hitmarker.dp3-hm-tinted .hm-tick {
  background: var(--dp3-hm-color, #ff4f5e);
  box-shadow: 0 0 8px var(--dp3-hm-color, #ff4f5e), 0 0 0 1px rgba(0, 0, 0, 0.8);
}

#hitmarker.dp3-hm-elim .hm-tick {
  width: 11px;
  height: 2.5px;
  left: -5.5px;
  top: -1.25px;
  box-shadow: 0 0 12px var(--dp3-hm-color, #ff4f5e), 0 0 3px #ffffff, 0 0 0 1px rgba(0, 0, 0, 0.85);
}
`;

function ensureCombatFeedbackStyles(): void {
  if (typeof document === 'undefined' || !document.head) return;
  if (document.getElementById(COMBAT_FEEDBACK_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = COMBAT_FEEDBACK_STYLE_ID;
  style.textContent = COMBAT_FEEDBACK_CSS;
  document.head.appendChild(style);
}

/**
 * Electrifying 1-Hit Paint-Pop & Multi-Tag Streak Feedback Controller.
 *
 * - Team-tinted overshoot hitmarker: 1.38x -> 1.0x snappy critically-damped spring scale.
 * - 45ms outer-corner peripheral paint-pop flash (center 75%+ of screen 100% untouched).
 * - Compact multi-tag streak pill (`DOUBLE TAG`, `TRIPLE TAG`, `MEGA TAG`, `UNSTOPPABLE`)
 *   within a 5.5s chain, placed cleanly below top-center scoreboard (never over crosshair).
 * - Headless-safe: all state/streak logic works cleanly in Node/Vitest without DOM.
 */
export class CombatFeedbackController {
  readonly state: CombatFeedbackState = {
    hitmarkerScale: 1,
    hitmarkerOpacity: 0,
    hitmarkerColor: TEAM_CSS.blue,
    hitmarkerElim: false,
    cornerFlashOpacity: 0,
    cornerFlashColor: TEAM_CSS.blue,
    streakCount: 0,
    streakLabel: '',
    streakOpacity: 0,
    streakScale: 1,
  };

  private readonly hmScaleSpring: CriticallyDampedSpringState = { value: 1, velocity: 0 };
  private readonly streakScaleSpring: CriticallyDampedSpringState = { value: 1, velocity: 0 };
  private hitmarkerTimer = 0;
  private hitmarkerDuration = 0.22;
  private cornerFlashTimer = 0;
  private lastTagMs = -Infinity;
  private streakDisplayTimer = 0;

  // Optional bound DOM elements
  private hudRoot: HTMLElement | null = null;
  private hitmarkerEl: HTMLElement | null = null;
  private cornerFlashEl: HTMLElement | null = null;
  private streakPillEl: HTMLElement | null = null;
  private streakTextEl: HTMLElement | null = null;
  private streakCountEl: HTMLElement | null = null;
  private streakFloating = false;

  // Integer-quantized dirty-check caches for 0 layout reflow & 0 redundant string allocations at 180-360Hz
  private domHmVisible = false;
  private domHmScaleQ = -1;
  private domHmOpacityQ = -1;
  private domHmColor = '';
  private domHmElim = false;
  private domFlashVisible = false;
  private domFlashOpacityQ = -1;
  private domFlashColor = '';
  private domStreakVisible = false;
  private domStreakText = '';
  private domStreakCount = -1;
  private domStreakOpacityQ = -1;
  private domStreakScaleQ = -1;
  private domStreakFloating = false;
  private domStreakColor = '';

  mount(hudRoot: HTMLElement, existingHitmarkerEl?: HTMLElement | null): void {
    this.unmount();
    ensureCombatFeedbackStyles();
    this.hudRoot = hudRoot;
    this.hitmarkerEl =
      existingHitmarkerEl ?? (hudRoot.querySelector('#hitmarker') as HTMLElement | null);

    const flashEl = document.createElement('div');
    flashEl.className = 'dp3-corner-flash';
    flashEl.setAttribute('aria-hidden', 'true');
    hudRoot.appendChild(flashEl);
    this.cornerFlashEl = flashEl;

    const pillEl = document.createElement('div');
    pillEl.className = 'dp3-streak-pill';
    pillEl.setAttribute('aria-hidden', 'true');
    const textSpan = document.createElement('span');
    textSpan.className = 'dp3-streak-label';
    const countSpan = document.createElement('span');
    countSpan.className = 'dp3-streak-count';
    pillEl.appendChild(textSpan);
    pillEl.appendChild(countSpan);

    const topCenter = hudRoot.querySelector('.hud-top-center');
    if (topCenter) {
      topCenter.appendChild(pillEl);
      this.streakFloating = false;
    } else {
      pillEl.classList.add('dp3-streak-floating');
      hudRoot.appendChild(pillEl);
      this.streakFloating = true;
    }

    this.streakPillEl = pillEl;
    this.streakTextEl = textSpan;
    this.streakCountEl = countSpan;

    this.resetDomCaches();
    this.syncDom(true);
  }

  unmount(): void {
    if (this.cornerFlashEl && this.cornerFlashEl.parentNode) {
      this.cornerFlashEl.parentNode.removeChild(this.cornerFlashEl);
    }
    if (this.streakPillEl && this.streakPillEl.parentNode) {
      this.streakPillEl.parentNode.removeChild(this.streakPillEl);
    }
    if (this.hitmarkerEl) {
      this.hitmarkerEl.classList.remove('dp3-hm-tinted', 'dp3-hm-elim');
    }
    this.hudRoot = null;
    this.hitmarkerEl = null;
    this.cornerFlashEl = null;
    this.streakPillEl = null;
    this.streakTextEl = null;
    this.streakCountEl = null;
    this.resetDomCaches();
  }

  private resetDomCaches(): void {
    this.domHmVisible = false;
    this.domHmScaleQ = -1;
    this.domHmOpacityQ = -1;
    this.domHmColor = '';
    this.domHmElim = false;
    this.domFlashVisible = false;
    this.domFlashOpacityQ = -1;
    this.domFlashColor = '';
    this.domStreakVisible = false;
    this.domStreakText = '';
    this.domStreakCount = -1;
    this.domStreakOpacityQ = -1;
    this.domStreakScaleQ = -1;
    this.domStreakFloating = false;
    this.domStreakColor = '';
  }

  /**
   * Triggers paint-pop hit confirmation + 45ms outer-corner flash + multi-tag streak tracking.
   * @param teamColor Shooter's team paint color.
   * @param isElimination True on confirmed tag elimination (1-hit paintball tag).
   * @param nowMs Monotonic timestamp in milliseconds (e.g., `performance.now()`).
   */
  recordTag(
    teamColor: TeamColor,
    isElimination = true,
    nowMs: number = typeof performance !== 'undefined' ? performance.now() : Date.now(),
    trackLocalStreak = true,
  ): StreakTierName {
    const safeNowMs = Number.isFinite(nowMs)
      ? nowMs
      : typeof performance !== 'undefined'
        ? performance.now()
        : Date.now();
    const cssColor = TEAM_CSS[teamColor] ?? '#3ea6ff';

    // 1. Team-tinted overshoot hitmarker (1.38x -> 1.0x snappy critically-damped spring!)
    this.hmScaleSpring.value = 1.38;
    this.hmScaleSpring.velocity = -2.2;
    this.hitmarkerDuration = isElimination ? 0.24 : 0.2;
    this.hitmarkerTimer = this.hitmarkerDuration;
    this.state.hitmarkerScale = 1.38;
    this.state.hitmarkerOpacity = 1;
    this.state.hitmarkerColor = cssColor;
    this.state.hitmarkerElim = isElimination;

    // 2. Crisp 45ms outer-corner peripheral paint-pop flash
    this.cornerFlashTimer = CORNER_FLASH_DURATION_SEC;
    this.state.cornerFlashOpacity = isElimination ? 0.52 : 0.36;
    this.state.cornerFlashColor = cssColor;

    // 3. Multi-tag streak chain (5.5s window; handles non-monotonic jumps safely)
    if (isElimination && trackLocalStreak) {
      const elapsedMs = safeNowMs - this.lastTagMs;
      if (elapsedMs >= 0 && elapsedMs <= STREAK_CHAIN_WINDOW_MS) {
        this.state.streakCount++;
      } else {
        this.state.streakCount = 1;
      }
      this.lastTagMs = safeNowMs;

      const label = getStreakLabel(this.state.streakCount);
      this.state.streakLabel = label;
      if (label) {
        this.streakDisplayTimer = 2.3;
        this.streakScaleSpring.value = 1.24;
        this.streakScaleSpring.velocity = 0;
        this.state.streakScale = 1.24;
        this.state.streakOpacity = 1;
      } else {
        this.streakDisplayTimer = 0;
        this.state.streakOpacity = 0;
        this.state.streakScale = 1;
      }
    }

    this.syncDom(false);
    return this.state.streakLabel;
  }

  /** Resets active multi-tag streak (call on death, respawn, round change, or map change). */
  resetStreak(): void {
    this.lastTagMs = -Infinity;
    this.streakDisplayTimer = 0;
    this.state.streakCount = 0;
    this.state.streakLabel = '';
    this.state.streakOpacity = 0;
    this.state.streakScale = 1;
    this.syncDom(false);
  }

  clearAll(): void {
    this.hitmarkerTimer = 0;
    this.cornerFlashTimer = 0;
    this.hmScaleSpring.value = 1;
    this.hmScaleSpring.velocity = 0;
    this.state.hitmarkerOpacity = 0;
    this.state.hitmarkerScale = 1;
    this.state.cornerFlashOpacity = 0;
    this.resetStreak();
  }

  update(dt: number): CombatFeedbackState {
    const clampedDt = clamp(finiteOr(dt, 0), 0, 0.05);

    // Fast idle / zero-dt path: zero math, zero string allocs, and zero DOM writes
    if (
      clampedDt <= 0 ||
      (this.hitmarkerTimer <= 0 && this.cornerFlashTimer <= 0 && this.streakDisplayTimer <= 0)
    ) {
      return this.state;
    }

    if (this.hitmarkerTimer > 0) {
      this.hitmarkerTimer = Math.max(0, this.hitmarkerTimer - clampedDt);
      if (this.hitmarkerTimer <= 0) {
        this.state.hitmarkerOpacity = 0;
        this.state.hitmarkerScale = 1;
        this.hmScaleSpring.value = 1;
        this.hmScaleSpring.velocity = 0;
      } else {
        const sc = stepCriticallyDampedSpring(this.hmScaleSpring, 1.0, 28, clampedDt);
        this.state.hitmarkerScale = clamp(sc, 1.0, 1.45);
        const norm = this.hitmarkerTimer / Math.max(1e-4, this.hitmarkerDuration);
        // Hold full opacity for first 45% of lifetime, then crisp smooth fade out
        this.state.hitmarkerOpacity = norm >= 0.55 ? 1 : clamp(norm / 0.55, 0, 1);
      }
    }

    if (this.cornerFlashTimer > 0) {
      this.cornerFlashTimer = Math.max(0, this.cornerFlashTimer - clampedDt);
      if (this.cornerFlashTimer <= 0) {
        this.state.cornerFlashOpacity = 0;
      } else {
        const norm = clamp(this.cornerFlashTimer / CORNER_FLASH_DURATION_SEC, 0, 1);
        const peak = this.state.hitmarkerElim ? 0.52 : 0.36;
        this.state.cornerFlashOpacity = peak * norm;
      }
    }

    if (this.streakDisplayTimer > 0) {
      this.streakDisplayTimer = Math.max(0, this.streakDisplayTimer - clampedDt);
      if (this.streakDisplayTimer <= 0) {
        this.state.streakOpacity = 0;
        this.state.streakScale = 1;
      } else {
        this.state.streakScale = clamp(
          stepCriticallyDampedSpring(this.streakScaleSpring, 1.0, 20, clampedDt),
          0.95,
          1.35,
        );
        this.state.streakOpacity =
          this.streakDisplayTimer < 0.35 ? clamp(this.streakDisplayTimer / 0.35, 0, 1) : 1;
      }
    }

    this.syncDom(false);
    return this.state;
  }

  private syncDom(force: boolean): void {
    const s = this.state;

    // 1. Hitmarker DOM (integer-quantized dirty checks -> zero string allocs when unchanged!)
    if (this.hitmarkerEl) {
      const visible = s.hitmarkerOpacity > 0.005;
      if (force || visible !== this.domHmVisible) {
        this.domHmVisible = visible;
        if (!visible) {
          this.hitmarkerEl.style.opacity = '0';
          this.domHmOpacityQ = 0;
        }
      }
      if (visible) {
        if (force || s.hitmarkerColor !== this.domHmColor) {
          this.domHmColor = s.hitmarkerColor;
          this.hitmarkerEl.style.setProperty('--dp3-hm-color', s.hitmarkerColor);
          this.hitmarkerEl.classList.add('dp3-hm-tinted');
        }
        if (force || s.hitmarkerElim !== this.domHmElim) {
          this.domHmElim = s.hitmarkerElim;
          this.hitmarkerEl.classList.toggle('dp3-hm-elim', s.hitmarkerElim);
        }
        const opQ = Math.round(s.hitmarkerOpacity * 100);
        if (force || opQ !== this.domHmOpacityQ) {
          this.domHmOpacityQ = opQ;
          this.hitmarkerEl.style.opacity = (opQ * 0.01).toFixed(2);
        }
        const scQ = Math.round(s.hitmarkerScale * 1000);
        if (force || scQ !== this.domHmScaleQ) {
          this.domHmScaleQ = scQ;
          this.hitmarkerEl.style.transform = `scale(${(scQ * 0.001).toFixed(3)})`;
        }
      }
    }

    // 2. 45ms Outer-Corner Peripheral Paint-Pop Flash DOM
    if (this.cornerFlashEl) {
      const visible = s.cornerFlashOpacity > 0.005;
      if (force || visible !== this.domFlashVisible) {
        this.domFlashVisible = visible;
        if (!visible) {
          this.cornerFlashEl.style.opacity = '0';
          this.domFlashOpacityQ = 0;
        }
      }
      if (visible) {
        if (force || s.cornerFlashColor !== this.domFlashColor) {
          this.domFlashColor = s.cornerFlashColor;
          this.cornerFlashEl.style.setProperty('--dp3-flash-color', s.cornerFlashColor);
        }
        const opQ = Math.round(s.cornerFlashOpacity * 100);
        if (force || opQ !== this.domFlashOpacityQ) {
          this.domFlashOpacityQ = opQ;
          this.cornerFlashEl.style.opacity = (opQ * 0.01).toFixed(2);
        }
      }
    }

    // 3. Multi-Tag Streak Pill DOM
    if (this.streakPillEl && this.streakTextEl && this.streakCountEl) {
      const visible = s.streakOpacity > 0.005 && s.streakLabel.length > 0;
      if (force || visible !== this.domStreakVisible) {
        this.domStreakVisible = visible;
        this.streakPillEl.style.display = visible ? 'inline-flex' : 'none';
      }
      if (visible) {
        if (force || s.streakLabel !== this.domStreakText) {
          this.domStreakText = s.streakLabel;
          this.streakTextEl.textContent = s.streakLabel;
        }
        if (force || s.streakCount !== this.domStreakCount) {
          this.domStreakCount = s.streakCount;
          this.streakCountEl.textContent = `${s.streakCount}×`;
        }
        if (force || s.hitmarkerColor !== this.domStreakColor) {
          this.domStreakColor = s.hitmarkerColor;
          this.streakPillEl.style.borderColor = s.hitmarkerColor;
          this.streakCountEl.style.color = s.hitmarkerColor;
        }
        const opQ = Math.round(s.streakOpacity * 100);
        if (force || opQ !== this.domStreakOpacityQ) {
          this.domStreakOpacityQ = opQ;
          this.streakPillEl.style.opacity = (opQ * 0.01).toFixed(2);
        }
        const scQ = Math.round(s.streakScale * 1000);
        if (force || scQ !== this.domStreakScaleQ || this.streakFloating !== this.domStreakFloating) {
          this.domStreakScaleQ = scQ;
          this.domStreakFloating = this.streakFloating;
          const scStr = (scQ * 0.001).toFixed(3);
          this.streakPillEl.style.transform = this.streakFloating
            ? `translate3d(-50%,0,0) scale(${scStr})`
            : `translate3d(0,0,0) scale(${scStr})`;
        }
      }
    }
  }
}
