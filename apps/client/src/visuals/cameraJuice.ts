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
const LAND_SPRING_OMEGA = 20.0;
const ROLL_SPRING_OMEGA = 16.0;
const FOV_SPRING_OMEGA = 10.0;
const SWAY_SPRING_OMEGA = 22.0;

const TMP_LOOK = new THREE.Vector3();

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Exact analytical critically-damped 2nd-order spring integrator.
 * Unconditionally stable across 30Hz–360Hz with zero timestep-dependent overshoot.
 */
export function stepCriticallyDampedSpring(
  state: CriticallyDampedSpringState,
  target: number,
  omega: number,
  dt: number,
): number {
  if (dt <= 0) return state.value;
  const exp = Math.exp(-omega * dt);
  const delta = state.value - target;
  const temp = (state.velocity + omega * delta) * dt;
  state.velocity = (state.velocity - omega * temp) * exp;
  state.value = target + (delta + temp) * exp;
  if (Math.abs(state.value - target) < 1e-6 && Math.abs(state.velocity) < 1e-6) {
    state.value = target;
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
  const scale = CAMERA_FEEL_SCALES[feelMode];
  if (!speedFovEnabled || scale <= 0 || speed2dUps <= SPEED_FOV_THRESHOLD_UPS) {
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
  if (streakCount < 2) return '';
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
    this.feelMode = config.feelMode ?? 'esports_full';
    this.speedFovEnabled = config.speedFovEnabled ?? true;
    this.baseFovDeg = clamp(config.baseFovDeg ?? 98, 75, 120);
    this.output.effectiveFovDeg = this.baseFovDeg;
  }

  getFeelMode(): CameraFeelMode {
    return this.feelMode;
  }

  setFeelMode(mode: CameraFeelMode): void {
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
    this.baseFovDeg = clamp(fovDeg, 75, 120);
    this.output.effectiveFovDeg = this.baseFovDeg + this.output.fovAdditiveDeg;
  }

  /**
   * Feeds raw pointer delta pixels from `pointerrawupdate`/`mousemove` without altering aim.
   */
  pushMouseDelta(dx: number, dy: number): void {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
    this.pendingMouseDx += dx;
    this.pendingMouseDy += dy;
  }

  /**
   * Injects a translational-only downward eye dip impulse on landing (ZERO pitch perturbation).
   * @param impactSpeedMps Downward impact speed in meters/second (1 m/s = 32 Q2 u/s).
   */
  notifyLanding(impactSpeedMps: number): void {
    const scale = CAMERA_FEEL_SCALES[this.feelMode];
    if (scale <= 0 || !Number.isFinite(impactSpeedMps) || impactSpeedMps < 1.1) return;

    const intensity = clamp((impactSpeedMps - 1.1) / 10.5, 0, 1);
    const maxDip = MAX_LANDING_DIP_M * scale;
    const desiredPeak = maxDip * intensity;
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
    const dt = clamp(input.dt, 0, 0.05);
    const dx = this.pendingMouseDx + (input.mouseDx ?? 0);
    const dy = this.pendingMouseDy + (input.mouseDy ?? 0);
    this.pendingMouseDx = 0;
    this.pendingMouseDy = 0;

    const scale = CAMERA_FEEL_SCALES[this.feelMode];

    // Track ground transitions even in pure_q2 so toggling feel modes mid-air never false-triggers
    if (typeof input.landingImpactMps === 'number' && input.landingImpactMps > 0) {
      this.notifyLanding(input.landingImpactMps);
    } else if (this.hasGroundSample) {
      if (!this.prevOnGround && input.onGround) {
        const impactMps = Math.abs(Math.min(input.velZ, this.peakAirDownVz)) / 32;
        if (impactMps >= 1.1) {
          this.notifyLanding(impactMps);
        }
        this.peakAirDownVz = 0;
      } else if (!input.onGround) {
        if (input.velZ < this.peakAirDownVz) {
          this.peakAirDownVz = input.velZ;
        }
      } else {
        this.peakAirDownVz = 0;
      }
    }
    this.prevOnGround = input.onGround;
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
    this.output.eyeOffsetY = clampedDip;

    // 2. Strafe roll (±0.85°) & directional crouch-slide tilt (±2.2°)
    // Q2 horizontal right vector is (sin(yaw), -cos(yaw), 0)
    const sinY = Math.sin(input.yawRad);
    const cosY = Math.cos(input.yawRad);
    const velRight = input.velX * sinY - input.velY * cosY;

    let targetRollRad: number;
    if (input.crouchSliding) {
      const slideFrac = clamp(velRight / 200, -1, 1);
      targetRollRad = -slideFrac * SLIDE_ROLL_MAX_RAD * scale + 0;
    } else {
      const strafeFrac = clamp(velRight / 320, -1, 1);
      targetRollRad = -strafeFrac * STRAFE_ROLL_MAX_RAD * scale + 0;
    }
    const rollVal = stepCriticallyDampedSpring(this.rollSpring, targetRollRad, ROLL_SPRING_OMEGA, dt);
    this.output.cameraRollRad = clamp(rollVal, -SLIDE_ROLL_MAX_RAD * scale, SLIDE_ROLL_MAX_RAD * scale) + 0;

    // 3. Optional Speed-FOV (>350 u/s -> +0..6° additive over base FOV)
    const speed2d = Math.hypot(input.velX, input.velY);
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
    const safeDt = Math.max(dt, 1 / 360);
    // Normalize flick rate (~1800 px/s reaches full crisp sway deflection)
    const flickX = clamp(dx / (1800 * safeDt), -1, 1);
    const flickY = clamp(dy / (1800 * safeDt), -1, 1);
    const strafeNorm = clamp(velRight / 320, -1, 1);

    const targetSwayX = (-flickX * 0.85 - strafeNorm * 0.35) * scale + 0;
    const targetSwayY = (flickY * 0.75 + clamp(input.velZ / 550, -0.45, 0.45)) * scale + 0;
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
  camera.position.set(eyeThree.x, eyeThree.y + juice.eyeOffsetY, eyeThree.z);
  TMP_LOOK.set(
    camera.position.x + forwardThree.x,
    camera.position.y + forwardThree.y,
    camera.position.z + forwardThree.z,
  );
  camera.up.set(0, 1, 0);
  camera.lookAt(TMP_LOOK);
  if (juice.cameraRollRad !== 0) {
    camera.rotateZ(juice.cameraRollRad);
  }
  if (Math.abs(camera.fov - juice.effectiveFovDeg) > 0.02) {
    camera.fov = juice.effectiveFovDeg;
    camera.updateProjectionMatrix();
  }
}

/**
 * Applies additive viewmodel spring sway offsets onto `fpRig.root` AFTER `fpRig.update()`.
 */
export function applyViewmodelJuice(root: THREE.Object3D, juice: CameraJuiceOutput): void {
  root.position.x += juice.viewmodelOffsetPos[0];
  root.position.y += juice.viewmodelOffsetPos[1];
  root.position.z += juice.viewmodelOffsetPos[2];
  root.rotation.x += juice.viewmodelOffsetRot[0];
  root.rotation.y += juice.viewmodelOffsetRot[1];
  root.rotation.z += juice.viewmodelOffsetRot[2];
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

  // Dirty-check caches for 0 layout reflow / 0 redundant style writes at 180Hz
  private domHmVisible = false;
  private domHmScaleKey = '';
  private domHmOpacityKey = '';
  private domHmColor = '';
  private domHmElim = false;
  private domFlashVisible = false;
  private domFlashOpacityKey = '';
  private domFlashColor = '';
  private domStreakVisible = false;
  private domStreakText = '';
  private domStreakCountText = '';
  private domStreakOpacityKey = '';
  private domStreakTransformKey = '';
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
    this.domHmScaleKey = '';
    this.domHmOpacityKey = '';
    this.domHmColor = '';
    this.domHmElim = false;
    this.domFlashVisible = false;
    this.domFlashOpacityKey = '';
    this.domFlashColor = '';
    this.domStreakVisible = false;
    this.domStreakText = '';
    this.domStreakCountText = '';
    this.domStreakOpacityKey = '';
    this.domStreakTransformKey = '';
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
  ): StreakTierName {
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

    // 3. Multi-tag streak chain (5.5s window)
    if (isElimination) {
      if (nowMs - this.lastTagMs <= STREAK_CHAIN_WINDOW_MS) {
        this.state.streakCount++;
      } else {
        this.state.streakCount = 1;
      }
      this.lastTagMs = nowMs;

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
    const clampedDt = clamp(dt, 0, 0.05);

    // Fast idle path: zero math and zero DOM writes when inactive
    if (this.hitmarkerTimer <= 0 && this.cornerFlashTimer <= 0 && this.streakDisplayTimer <= 0) {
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
        const norm = this.hitmarkerTimer / this.hitmarkerDuration;
        // Hold full opacity for first 45% of lifetime, then crisp smooth fade out
        this.state.hitmarkerOpacity = norm >= 0.55 ? 1 : clamp(norm / 0.55, 0, 1);
      }
    }

    if (this.cornerFlashTimer > 0) {
      this.cornerFlashTimer = Math.max(0, this.cornerFlashTimer - clampedDt);
      if (this.cornerFlashTimer <= 0) {
        this.state.cornerFlashOpacity = 0;
      } else {
        const norm = this.cornerFlashTimer / CORNER_FLASH_DURATION_SEC;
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
        this.state.streakOpacity = this.streakDisplayTimer < 0.35 ? this.streakDisplayTimer / 0.35 : 1;
      }
    }

    this.syncDom(false);
    return this.state;
  }

  private syncDom(force: boolean): void {
    const s = this.state;

    // 1. Hitmarker DOM
    if (this.hitmarkerEl) {
      const visible = s.hitmarkerOpacity > 0.005;
      if (force || visible !== this.domHmVisible) {
        this.domHmVisible = visible;
        if (!visible) {
          this.hitmarkerEl.style.opacity = '0';
          this.domHmOpacityKey = '0';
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
        const opKey = s.hitmarkerOpacity.toFixed(2);
        if (force || opKey !== this.domHmOpacityKey) {
          this.domHmOpacityKey = opKey;
          this.hitmarkerEl.style.opacity = opKey;
        }
        const scKey = s.hitmarkerScale.toFixed(3);
        if (force || scKey !== this.domHmScaleKey) {
          this.domHmScaleKey = scKey;
          this.hitmarkerEl.style.transform = `scale(${scKey})`;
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
          this.domFlashOpacityKey = '0';
        }
      }
      if (visible) {
        if (force || s.cornerFlashColor !== this.domFlashColor) {
          this.domFlashColor = s.cornerFlashColor;
          this.cornerFlashEl.style.setProperty('--dp3-flash-color', s.cornerFlashColor);
        }
        const opKey = s.cornerFlashOpacity.toFixed(2);
        if (force || opKey !== this.domFlashOpacityKey) {
          this.domFlashOpacityKey = opKey;
          this.cornerFlashEl.style.opacity = opKey;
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
        const countStr = `${s.streakCount}×`;
        if (force || countStr !== this.domStreakCountText) {
          this.domStreakCountText = countStr;
          this.streakCountEl.textContent = countStr;
        }
        if (force || s.hitmarkerColor !== this.domStreakColor) {
          this.domStreakColor = s.hitmarkerColor;
          this.streakPillEl.style.borderColor = s.hitmarkerColor;
          this.streakCountEl.style.color = s.hitmarkerColor;
        }
        const opKey = s.streakOpacity.toFixed(2);
        if (force || opKey !== this.domStreakOpacityKey) {
          this.domStreakOpacityKey = opKey;
          this.streakPillEl.style.opacity = opKey;
        }
        const scKey = s.streakScale.toFixed(3);
        const tfKey = this.streakFloating
          ? `translate3d(-50%,0,0) scale(${scKey})`
          : `translate3d(0,0,0) scale(${scKey})`;
        if (force || tfKey !== this.domStreakTransformKey) {
          this.domStreakTransformKey = tfKey;
          this.streakPillEl.style.transform = tfKey;
        }
      }
    }
  }
}
