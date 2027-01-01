/**
 * DP3: Repainted — Zero-GC 64 Hz -> 180-360 Hz Remote-Player Interpolation Engine.
 *
 * Pure TypeScript math module (zero DOM, zero Three.js imports, zero per-frame allocations):
 * - Pre-allocated pooled snapshot ring per remote player (`6` slots default, configurable >= 3).
 * - Adaptive jitter-aware interpolation delay (`~32-52 ms` nominal, bounded & slew-limited so
 *   `renderTimeMs` advances monotonically with zero rubberband reversals).
 * - Velocity-guided Cubic Hermite position interpolation so 400+ u/s strafe-jumping opponents
 *   and parabolic jump arcs glide cleanly at 180-360 Hz without chord sag or wall overshoot.
 * - Shortest-arc `±π` yaw slerp and clamped pitch interpolation.
 * - Respawn / teleport snap detection (`dist > 180u` or explicit `forceTeleport`) so players
 *   never streak across the map.
 * - Bounded short extrapolation (`<= 45 ms`) on dropped packets with speed cap & zero-NaN guards.
 */

const TWO_PI = Math.PI * 2;
const HALF_PI = Math.PI * 0.5;

export const DEFAULT_REMOTE_INTERP_RING_CAP = 10;
export const DEFAULT_INTERP_MIN_DELAY_MS = 28;
export const DEFAULT_INTERP_BASE_BINARY_MS = 32;
export const DEFAULT_INTERP_BASE_JSON_MS = 46;
export const DEFAULT_INTERP_MAX_DELAY_MS = 96;
export const DEFAULT_TELEPORT_SNAP_DIST = 180;
export const DEFAULT_MAX_EXTRAPOLATION_MS = 45;
export const DEFAULT_MAX_EXTRAPOLATION_SPEED = 900;
export const DEFAULT_MAX_CUBIC_INTERVAL_SEC = 0.25;
export const DEFAULT_MIN_CUBIC_INTERVAL_MS = 6;
export const DEFAULT_EXTRAP_RECOVERY_TAU_SEC = 0.055;
export const DEFAULT_MAX_RECOVERY_CORRECTION_U = 72;

/** Visual stance transition for a followed bot. Never modify the replay or aim. */
export class BotFollowEye {
  private id: string | null = null;
  private time = 0;
  private height = 0;
  private start = 0;
  private from = 0;
  private goal = 0;

  sample(id: string, timeMs: number, height: number, snap = false): number {
    if (this.id !== id || snap || timeMs < this.time || timeMs - this.time > 160) {
      this.id = id;
      this.height = this.from = this.goal = height;
      this.start = timeMs;
    } else if (height !== this.goal) {
      this.from = this.height;
      this.start = this.time;
      this.goal = height;
    }
    this.time = timeMs;
    const u = Math.min(1, (timeMs - this.start) / 125);
    this.height = this.from + (height - this.from) * u * u * (3 - 2 * u);
    return this.height;
  }
}

export interface RemoteStance {
  onGround: boolean;
  ducked: boolean;
  crouchSliding: boolean;
}

export interface RemoteInterpSample extends RemoteStance {
  timeMs: number;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  yaw: number;
  pitch: number;
  hasVelocity: boolean;
  teleport: boolean;
}

export interface RemoteInterpBuffer {
  readonly samples: RemoteInterpSample[];
  readonly capacity: number;
  head: number;
  count: number;
  /** Zero-GC post-extrapolation recovery filter state (smooths dropped-packet seams at 180Hz). */
  wasExtrapolating: boolean;
  lastRenderTimeMs: number;
  lastOutX: number;
  lastOutY: number;
  lastOutZ: number;
  errX: number;
  errY: number;
  errZ: number;
}

export interface RemoteInterpPose extends RemoteStance {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  yaw: number;
  pitch: number;
  extrapolatedMs: number;
  snapped: boolean;
  valid: boolean;
}

export interface RemoteInterpOptions {
  /** World-unit distance above which a snapshot jump snaps instead of interpolating (default `180`). */
  teleportThreshold?: number;
  /** Maximum bounded extrapolation window on dropped packets in ms (default `45`). */
  maxExtrapolationMs?: number;
  /** Maximum extrapolated velocity magnitude in Q2 u/s (default `900`). */
  maxExtrapolationSpeed?: number;
  /** Maximum snapshot gap (seconds) eligible for cubic Hermite evaluation (default `0.25`). */
  maxCubicIntervalSec?: number;
  /** Exponential time constant (seconds) for smoothing post-extrapolation seams (default `0.055`, `0` disables). */
  extrapRecoveryTauSec?: number;
}

export interface AdaptiveInterpClockOptions {
  minDelayMs?: number;
  baseBinaryDelayMs?: number;
  baseJsonDelayMs?: number;
  maxDelayMs?: number;
  jitterMultiplier?: number;
  /** Max upward delay slew (ms/sec). Kept < 500 so renderTime stays strictly monotonic! */
  upSlewMsPerSec?: number;
  /** Gentle downward delay recovery (ms/sec) to avoid time-compression jitter. */
  downSlewMsPerSec?: number;
  /** Maximum temporary packet-loss cushion added when inter-arrival gaps indicate drops (default `18`). */
  maxLossPaddingMs?: number;
}

export interface AdaptiveInterpClockStats {
  delayMs: number;
  targetDelayMs: number;
  jitterMs: number;
  lossPaddingMs: number;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function finiteOr(v: number | undefined, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

/** Wraps an angle in radians into `(-π, π]`. Returns `0` for non-finite inputs. */
export function wrapAngleRad(rad: number): number {
  if (!Number.isFinite(rad)) return 0;
  let a = (rad + Math.PI) % TWO_PI;
  if (a < 0) a += TWO_PI;
  a -= Math.PI;
  return a <= -Math.PI ? Math.PI : a;
}

/** Computes the shortest signed angular delta `to - from` in `[-π, π]`. */
export function shortestAngleDeltaRad(from: number, to: number): number {
  const f = Number.isFinite(from) ? from : 0;
  const t = Number.isFinite(to) ? to : f;
  let diff = (t - f) % TWO_PI;
  if (diff > Math.PI) diff -= TWO_PI;
  else if (diff < -Math.PI) diff += TWO_PI;
  return diff;
}

/** Shortest-arc angular interpolation around `±π`. */
export function lerpAngleRad(from: number, to: number, t: number): number {
  const u = Number.isFinite(t) ? clamp(t, 0, 1) : 0;
  const f = Number.isFinite(from) ? from : 0;
  return wrapAngleRad(f + shortestAngleDeltaRad(f, to) * u);
}

/** Clamps vertical view pitch safely to `[-π/2, π/2]`. */
export function clampPitchRad(rad: number): number {
  if (!Number.isFinite(rad)) return 0;
  return clamp(rad, -HALF_PI, HALF_PI);
}

/** Allocates one reusable scratch output pose struct (allocate once, reuse every frame). */
export function createRemoteInterpPose(): RemoteInterpPose {
  return {
    x: 0,
    y: 0,
    z: 0,
    vx: 0,
    vy: 0,
    vz: 0,
    yaw: 0,
    pitch: 0,
    extrapolatedMs: 0,
    onGround: true,
    ducked: false,
    crouchSliding: false,
    snapped: false,
    valid: false,
  };
}

/** Allocates a pooled, fixed-capacity snapshot ring buffer for one remote player. */
export function createRemoteInterpBuffer(
  capacity = DEFAULT_REMOTE_INTERP_RING_CAP,
): RemoteInterpBuffer {
  const cap = Math.max(3, Math.min(16, Math.round(finiteOr(capacity, DEFAULT_REMOTE_INTERP_RING_CAP))));
  const samples: RemoteInterpSample[] = new Array<RemoteInterpSample>(cap);
  for (let i = 0; i < cap; i++) {
    samples[i] = {
      timeMs: 0,
      x: 0,
      y: 0,
      z: 0,
      vx: 0,
      vy: 0,
      vz: 0,
      yaw: 0,
      pitch: 0,
      hasVelocity: false,
      onGround: true,
      ducked: false,
      crouchSliding: false,
      teleport: false,
    };
  }
  return {
    samples,
    capacity: cap,
    head: 0,
    count: 0,
    wasExtrapolating: false,
    lastRenderTimeMs: Number.NEGATIVE_INFINITY,
    lastOutX: 0,
    lastOutY: 0,
    lastOutZ: 0,
    errX: 0,
    errY: 0,
    errZ: 0,
  };
}

/** Clears a pooled buffer in-place with zero allocations. */
export function resetRemoteInterpBuffer(buf: RemoteInterpBuffer): void {
  buf.head = 0;
  buf.count = 0;
  buf.wasExtrapolating = false;
  buf.lastRenderTimeMs = Number.NEGATIVE_INFINITY;
  buf.lastOutX = 0;
  buf.lastOutY = 0;
  buf.lastOutZ = 0;
  buf.errX = 0;
  buf.errY = 0;
  buf.errZ = 0;
}

/**
 * Pushes an authoritative remote player snapshot into the pre-allocated ring (0 allocations).
 * Detects teleports/respawns (`dist > teleportThreshold` or `forceTeleport`) and ignores
 * strictly out-of-order stale timestamps so the timeline remains monotonic.
 */
export function pushRemoteInterpSample(
  buf: RemoteInterpBuffer,
  timeMs: number,
  x: number,
  y: number,
  z: number,
  yaw: number,
  pitch: number,
  vx?: number,
  vy?: number,
  vz?: number,
  forceTeleport = false,
  teleportThreshold = DEFAULT_TELEPORT_SNAP_DIST,
  stance?: Partial<RemoteStance>,
): void {
  if (!Number.isFinite(timeMs)) return;

  const cap = buf.capacity;
  const hasPrev = buf.count > 0;
  const prevIdx = hasPrev ? (buf.head + buf.count - 1) % cap : 0;
  const prev = hasPrev ? buf.samples[prevIdx] : null;

  // Reject strictly older out-of-order packets so ring timestamps remain monotonically non-decreasing.
  if (prev && timeMs < prev.timeMs) return;

  const sx = finiteOr(x, prev ? prev.x : 0);
  const sy = finiteOr(y, prev ? prev.y : 0);
  const sz = finiteOr(z, prev ? prev.z : 0);
  const syaw = wrapAngleRad(finiteOr(yaw, prev ? prev.yaw : 0));
  const spitch = clampPitchRad(finiteOr(pitch, prev ? prev.pitch : 0));

  const hasVel =
    typeof vx === 'number' &&
    Number.isFinite(vx) &&
    typeof vy === 'number' &&
    Number.isFinite(vy) &&
    typeof vz === 'number' &&
    Number.isFinite(vz);
  const svx = hasVel ? vx : 0;
  const svy = hasVel ? vy : 0;
  const svz = hasVel ? vz : 0;

  let isTeleport = Boolean(forceTeleport);
  if (!isTeleport && prev) {
    const baseThresh = finiteOr(teleportThreshold, DEFAULT_TELEPORT_SNAP_DIST);
    const gapSec = Math.max(0, (timeMs - prev.timeMs) * 0.001);
    // Allow fast strafe-jumps / jump-pads across multi-tick packet-loss gaps without false teleport snaps
    const effectiveThresh =
      gapSec > 0.06
        ? Math.min(baseThresh * 2.2, baseThresh + (gapSec - 0.06) * 950)
        : baseThresh;
    const dx = sx - prev.x;
    const dy = sy - prev.y;
    const dz = sz - prev.z;
    if (dx * dx + dy * dy + dz * dz > effectiveThresh * effectiveThresh) {
      isTeleport = true;
    }
  }

  // Same-timestamp overwrite updates newest slot in place instead of creating zero-dt duplicates.
  if (prev && timeMs === prev.timeMs) {
    prev.x = sx;
    prev.y = sy;
    prev.z = sz;
    prev.vx = svx;
    prev.vy = svy;
    prev.vz = svz;
    prev.yaw = syaw;
    prev.pitch = spitch;
    prev.hasVelocity = hasVel;
    prev.teleport = prev.teleport || isTeleport;
    copyStance(prev, stance);
    return;
  }

  const writeIdx = (buf.head + buf.count) % cap;
  if (buf.count < cap) {
    buf.count++;
  } else {
    buf.head = (buf.head + 1) % cap;
  }

  const slot = buf.samples[writeIdx];
  slot.timeMs = timeMs;
  slot.x = sx;
  slot.y = sy;
  slot.z = sz;
  slot.vx = svx;
  slot.vy = svy;
  slot.vz = svz;
  slot.yaw = syaw;
  slot.pitch = spitch;
  slot.hasVelocity = hasVel;
  slot.teleport = isTeleport;
  copyStance(slot, stance);
}

function copyStance(out: RemoteStance, stance?: Partial<RemoteStance>): void {
  out.onGround = stance?.onGround ?? true;
  out.ducked = stance?.ducked ?? false;
  out.crouchSliding = stance?.crouchSliding ?? false;
}

/**
 * Evaluates the smoothed remote player pose at `renderTimeMs` directly into `out` (0 allocations).
 *
 * - Brackets `[A, B]` using Cubic Hermite position interpolation when valid velocity/neighbor
 *   tangents exist, falling back cleanly to linear interpolation on long gaps.
 * - Snaps cleanly to `B` on respawn/teleport discontinuities (`dist > teleportThreshold`).
 * - Applies bounded short velocity extrapolation (`<= maxExtrapolationMs`, default `45 ms`)
 *   when packets are delayed or dropped.
 */
export function sampleRemoteInterpInto(
  buf: RemoteInterpBuffer,
  renderTimeMs: number,
  out: RemoteInterpPose,
  opts?: RemoteInterpOptions,
): boolean {
  const count = buf.count;
  if (count <= 0 || !Number.isFinite(renderTimeMs)) {
    out.valid = false;
    out.snapped = false;
    out.extrapolatedMs = 0;
    return false;
  }

  const samples = buf.samples;
  const head = buf.head;
  const cap = buf.capacity;
  const oldest = samples[head];
  const newestIdx = (head + count - 1) % cap;
  const newest = samples[newestIdx];

  // Single sample or render time at/before oldest buffered sample
  if (count === 1 || renderTimeMs <= oldest.timeMs) {
    out.x = oldest.x;
    copyStance(out, oldest);
    out.y = oldest.y;
    out.z = oldest.z;
    out.vx = oldest.vx;
    out.vy = oldest.vy;
    out.vz = oldest.vz;
    out.yaw = oldest.yaw;
    out.pitch = oldest.pitch;
    out.extrapolatedMs = 0;
    out.snapped = false;
    out.valid = true;
    buf.wasExtrapolating = false;
    buf.errX = 0;
    buf.errY = 0;
    buf.errZ = 0;
    buf.lastRenderTimeMs = renderTimeMs;
    buf.lastOutX = out.x;
    buf.lastOutY = out.y;
    buf.lastOutZ = out.z;
    return true;
  }

  const teleportThresh = finiteOr(opts?.teleportThreshold, DEFAULT_TELEPORT_SNAP_DIST);
  const teleportThreshSq = teleportThresh * teleportThresh;
  const maxExtrapMs = Math.max(0, finiteOr(opts?.maxExtrapolationMs, DEFAULT_MAX_EXTRAPOLATION_MS));
  const maxExtrapSpeed = Math.max(
    0,
    finiteOr(opts?.maxExtrapolationSpeed, DEFAULT_MAX_EXTRAPOLATION_SPEED),
  );
  const maxCubicIntervalSec = Math.max(
    0.01,
    finiteOr(opts?.maxCubicIntervalSec, DEFAULT_MAX_CUBIC_INTERVAL_SEC),
  );
  const recoveryTauSec = Math.max(
    0,
    finiteOr(opts?.extrapRecoveryTauSec, DEFAULT_EXTRAP_RECOVERY_TAU_SEC),
  );

  // Render time ahead of newest sample -> bounded short extrapolation (<= 45 ms default)
  if (renderTimeMs >= newest.timeMs) {
    const rawExtraMs = renderTimeMs - newest.timeMs;
    const clampedExtraMs = Math.min(rawExtraMs, maxExtrapMs);
    const extraSec = clampedExtraMs * 0.001;

    let evx = 0;
    let evy = 0;
    let evz = 0;
    if (newest.hasVelocity) {
      evx = newest.vx;
      evy = newest.vy;
      evz = newest.vz;
    } else if (count >= 2 && !newest.teleport) {
      const prev = samples[(head + count - 2) % cap];
      const dtSec = (newest.timeMs - prev.timeMs) * 0.001;
      const dx = newest.x - prev.x;
      const dy = newest.y - prev.y;
      const dz = newest.z - prev.z;
      if (
        dtSec > 0.001 &&
        dtSec <= maxCubicIntervalSec &&
        dx * dx + dy * dy + dz * dz <= teleportThreshSq
      ) {
        const invDt = 1 / dtSec;
        evx = dx * invDt;
        evy = dy * invDt;
        evz = dz * invDt;
      }
    }

    const speedSq = evx * evx + evy * evy + evz * evz;
    if (speedSq > maxExtrapSpeed * maxExtrapSpeed && speedSq > 1e-8) {
      const scale = maxExtrapSpeed / Math.sqrt(speedSq);
      evx *= scale;
      evy *= scale;
      evz *= scale;
    }

    out.x = newest.x + evx * extraSec;
    copyStance(out, newest);
    out.y = newest.y + evy * extraSec;
    out.z = newest.z + evz * extraSec;
    out.vx = evx;
    out.vy = evy;
    out.vz = evz;
    out.yaw = newest.yaw;
    out.pitch = newest.pitch;
    out.extrapolatedMs = clampedExtraMs;
    out.snapped = false;
    out.valid = true;

    buf.wasExtrapolating = clampedExtraMs > 0.5;
    buf.errX = 0;
    buf.errY = 0;
    buf.errZ = 0;
    buf.lastRenderTimeMs = renderTimeMs;
    buf.lastOutX = out.x;
    buf.lastOutY = out.y;
    buf.lastOutZ = out.z;
    return true;
  }

  // Locate bracketing interval [a, b] such that a.timeMs <= renderTimeMs <= b.timeMs
  let aPos = 0;
  let bPos = 1;
  for (let i = count - 1; i >= 1; i--) {
    const prev = samples[(head + i - 1) % cap];
    if (prev.timeMs <= renderTimeMs) {
      aPos = i - 1;
      bPos = i;
      break;
    }
  }

  const a = samples[(head + aPos) % cap];
  const b = samples[(head + bPos) % cap];
  const spanMs = b.timeMs - a.timeMs;
  const u = spanMs > 1e-4 ? clamp((renderTimeMs - a.timeMs) / spanMs, 0, 1) : 1;

  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const dz = b.z - a.z;
  const distSq = dx * dx + dy * dy + dz * dz;
  const dtSec = spanMs * 0.001;
  const effectiveTeleportThresh =
    dtSec > 0.06
      ? Math.min(teleportThresh * 2.2, teleportThresh + (dtSec - 0.06) * 950)
      : teleportThresh;

  // Respawn / teleport discontinuity -> snap cleanly instead of streaking across the map!
  if (b.teleport || distSq > effectiveTeleportThresh * effectiveTeleportThresh) {
    out.x = b.x;
    copyStance(out, b);
    out.y = b.y;
    out.z = b.z;
    out.vx = b.vx;
    out.vy = b.vy;
    out.vz = b.vz;
    out.yaw = b.yaw;
    out.pitch = b.pitch;
    out.extrapolatedMs = 0;
    out.snapped = true;
    out.valid = true;
    buf.wasExtrapolating = false;
    buf.errX = 0;
    buf.errY = 0;
    buf.errZ = 0;
    buf.lastRenderTimeMs = renderTimeMs;
    buf.lastOutX = out.x;
    buf.lastOutY = out.y;
    buf.lastOutZ = out.z;
    return true;
  }

  const chordSpeed = dtSec > 1e-4 ? Math.sqrt(distSq) / dtSec : 0;
  // Guard Cubic Hermite against arrival-clumped micro-intervals (<6ms) or jitter-compressed spikes (>1400 u/s)
  const useCubic =
    spanMs >= DEFAULT_MIN_CUBIC_INTERVAL_MS &&
    dtSec <= maxCubicIntervalSec &&
    chordSpeed <= 1400;

  if (useCubic) {
    const invDt = 1 / dtSec;
    const chordVx = dx * invDt;
    const chordVy = dy * invDt;
    const chordVz = dz * invDt;

    // Resolve endpoint velocities: authoritative snapshot velocity when available, else
    // smooth finite-difference / Catmull-Rom tangent from non-teleport neighbors.
    let v0x = chordVx;
    let v0y = chordVy;
    let v0z = chordVz;
    if (a.hasVelocity) {
      v0x = a.vx;
      v0y = a.vy;
      v0z = a.vz;
    } else if (aPos > 0 && !a.teleport) {
      const pPrev = samples[(head + aPos - 1) % cap];
      const dtPrev = (b.timeMs - pPrev.timeMs) * 0.001;
      const pdx = a.x - pPrev.x;
      const pdy = a.y - pPrev.y;
      const pdz = a.z - pPrev.z;
      if (
        dtPrev > 0.001 &&
        dtPrev <= maxCubicIntervalSec * 2.2 &&
        pdx * pdx + pdy * pdy + pdz * pdz <= teleportThreshSq
      ) {
        const invPrev = 1 / dtPrev;
        v0x = (b.x - pPrev.x) * invPrev;
        v0y = (b.y - pPrev.y) * invPrev;
        v0z = (b.z - pPrev.z) * invPrev;
      }
    }

    let v1x = chordVx;
    let v1y = chordVy;
    let v1z = chordVz;
    if (b.hasVelocity) {
      v1x = b.vx;
      v1y = b.vy;
      v1z = b.vz;
    } else if (bPos + 1 < count) {
      const pNext = samples[(head + bPos + 1) % cap];
      const dtNext = (pNext.timeMs - a.timeMs) * 0.001;
      const ndx = pNext.x - b.x;
      const ndy = pNext.y - b.y;
      const ndz = pNext.z - b.z;
      if (
        !pNext.teleport &&
        dtNext > 0.001 &&
        dtNext <= maxCubicIntervalSec * 2.2 &&
        ndx * ndx + ndy * ndy + ndz * ndz <= teleportThreshSq
      ) {
        const invNext = 1 / dtNext;
        v1x = (pNext.x - a.x) * invNext;
        v1y = (pNext.y - a.y) * invNext;
        v1z = (pNext.z - a.z) * invNext;
      }
    }

    // Soft tangent cap guards against corrupted velocity spikes while preserving real DP2 jump arcs
    const maxTangentSpeed = Math.min(1250, Math.max(chordSpeed * 2.0, 320));
    const maxTangentSpeedSq = maxTangentSpeed * maxTangentSpeed;

    const v0Sq = v0x * v0x + v0y * v0y + v0z * v0z;
    if (v0Sq > maxTangentSpeedSq && v0Sq > 1e-8) {
      const s0 = maxTangentSpeed / Math.sqrt(v0Sq);
      v0x *= s0;
      v0y *= s0;
      v0z *= s0;
    }
    const v1Sq = v1x * v1x + v1y * v1y + v1z * v1z;
    if (v1Sq > maxTangentSpeedSq && v1Sq > 1e-8) {
      const s1 = maxTangentSpeed / Math.sqrt(v1Sq);
      v1x *= s1;
      v1y *= s1;
      v1z *= s1;
    }

    const u2 = u * u;
    const u3 = u2 * u;
    const h00 = 2 * u3 - 3 * u2 + 1;
    const h10 = (u3 - 2 * u2 + u) * dtSec;
    const h01 = -2 * u3 + 3 * u2;
    const h11 = (u3 - u2) * dtSec;

    out.x = h00 * a.x + h10 * v0x + h01 * b.x + h11 * v1x;
    out.y = h00 * a.y + h10 * v0y + h01 * b.y + h11 * v1y;
    out.z = h00 * a.z + h10 * v0z + h01 * b.z + h11 * v1z;

    // Exact Hermite first derivative for smooth instantaneous speed/stride
    const dh00 = (6 * u2 - 6 * u) * invDt;
    const dh10 = 3 * u2 - 4 * u + 1;
    const dh01 = (-6 * u2 + 6 * u) * invDt;
    const dh11 = 3 * u2 - 2 * u;
    out.vx = dh00 * a.x + dh10 * v0x + dh01 * b.x + dh11 * v1x;
    out.vy = dh00 * a.y + dh10 * v0y + dh01 * b.y + dh11 * v1y;
    out.vz = dh00 * a.z + dh10 * v0z + dh01 * b.z + dh11 * v1z;
  } else {
    out.x = a.x + dx * u;
    out.y = a.y + dy * u;
    out.z = a.z + dz * u;
    if (dtSec > 1e-4) {
      const invDt = 1 / dtSec;
      out.vx = dx * invDt;
      out.vy = dy * invDt;
      out.vz = dz * invDt;
    } else {
      out.vx = b.vx;
      out.vy = b.vy;
      out.vz = b.vz;
    }
  }

  // Smooth post-extrapolation correction recovery (absorbs brief dropped-packet overshoots over ~55ms
  // without adding any steady-state latency or triggering rubber-band snaps on 180Hz displays!)
  if (recoveryTauSec > 0 && Number.isFinite(buf.lastRenderTimeMs)) {
    const frameDtSec = clamp((renderTimeMs - buf.lastRenderTimeMs) * 0.001, 0, 0.1);
    if (buf.wasExtrapolating) {
      const rx = buf.lastOutX - out.x;
      const ry = buf.lastOutY - out.y;
      const rz = buf.lastOutZ - out.z;
      const rDistSq = rx * rx + ry * ry + rz * rz;
      if (rDistSq > 0.01 && rDistSq <= DEFAULT_MAX_RECOVERY_CORRECTION_U * DEFAULT_MAX_RECOVERY_CORRECTION_U) {
        buf.errX = rx;
        buf.errY = ry;
        buf.errZ = rz;
      } else {
        buf.errX = 0;
        buf.errY = 0;
        buf.errZ = 0;
      }
      buf.wasExtrapolating = false;
    }
    const errMagSq = buf.errX * buf.errX + buf.errY * buf.errY + buf.errZ * buf.errZ;
    if (errMagSq > 1e-4) {
      const decay = frameDtSec > 0 ? Math.exp(-frameDtSec / recoveryTauSec) : 1;
      buf.errX *= decay;
      buf.errY *= decay;
      buf.errZ *= decay;
      if (buf.errX * buf.errX + buf.errY * buf.errY + buf.errZ * buf.errZ < 0.0025) {
        buf.errX = 0;
        buf.errY = 0;
        buf.errZ = 0;
      } else {
        out.x += buf.errX;
        out.y += buf.errY;
        out.z += buf.errZ;
      }
    }
  } else {
    buf.wasExtrapolating = false;
    buf.errX = 0;
    buf.errY = 0;
    buf.errZ = 0;
  }

  out.yaw = lerpAngleRad(a.yaw, b.yaw, u);
  copyStance(out, u < 0.5 ? a : b);
  out.pitch = clampPitchRad(a.pitch + (b.pitch - a.pitch) * u);
  out.extrapolatedMs = 0;
  out.snapped = false;
  out.valid = true;

  buf.lastRenderTimeMs = renderTimeMs;
  buf.lastOutX = out.x;
  buf.lastOutY = out.y;
  buf.lastOutZ = out.z;
  return true;
}

/**
 * Smooth, rubberband-free adaptive interpolation clock for 64 Hz binary & 32 Hz JSON streams.
 *
 * Tracks packet inter-arrival jitter and slews `delayMs` within `[minDelayMs, maxDelayMs]`
 * (`~32-52 ms` nominal on 64 Hz binary) with bounded upward slew so `renderTimeMs` always
 * progresses monotonically on 180-360 Hz displays.
 */
export class AdaptiveInterpClock {
  private readonly minDelayMs: number;
  private readonly baseBinaryDelayMs: number;
  private readonly baseJsonDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly jitterMultiplier: number;
  private readonly upSlewMsPerSec: number;
  private readonly downSlewMsPerSec: number;
  private readonly maxLossPaddingMs: number;

  private jitterMs = 0;
  private lossPaddingMs = 0;
  private currentDelayMs: number;
  private targetDelayMs: number;
  private lastSnapArrivalMs = -1;
  private lastRenderTimeMs = Number.NEGATIVE_INFINITY;
  private lastSimulationMs = -1;
  private offsetMs = 0;
  private targetOffsetMs = 0;

  constructor(options: AdaptiveInterpClockOptions = {}) {
    this.minDelayMs = Math.max(12, finiteOr(options.minDelayMs, DEFAULT_INTERP_MIN_DELAY_MS));
    this.baseBinaryDelayMs = Math.max(
      this.minDelayMs,
      finiteOr(options.baseBinaryDelayMs, DEFAULT_INTERP_BASE_BINARY_MS),
    );
    this.baseJsonDelayMs = Math.max(
      this.minDelayMs,
      finiteOr(options.baseJsonDelayMs, DEFAULT_INTERP_BASE_JSON_MS),
    );
    this.maxDelayMs = Math.max(
      this.baseJsonDelayMs,
      finiteOr(options.maxDelayMs, DEFAULT_INTERP_MAX_DELAY_MS),
    );
    this.jitterMultiplier = Math.max(0.5, finiteOr(options.jitterMultiplier, 2.2));
    // Clamp upward slew <= 450 ms/s so renderTime = now - delay ALWAYS advances monotonically!
    this.upSlewMsPerSec = clamp(finiteOr(options.upSlewMsPerSec, 220), 20, 450);
    this.downSlewMsPerSec = clamp(finiteOr(options.downSlewMsPerSec, 24), 5, 180);
    this.maxLossPaddingMs = clamp(finiteOr(options.maxLossPaddingMs, 18), 0, 32);
    this.currentDelayMs = this.baseBinaryDelayMs;
    this.targetDelayMs = this.baseBinaryDelayMs;
  }

  /** Resets timing & jitter state cleanly on map switch, room join, or reconnect. */
  reset(isBinary = true): void {
    this.jitterMs = 0;
    this.lossPaddingMs = 0;
    const base = isBinary ? this.baseBinaryDelayMs : this.baseJsonDelayMs;
    this.currentDelayMs = base;
    this.targetDelayMs = base;
    this.lastSnapArrivalMs = -1;
    this.lastRenderTimeMs = Number.NEGATIVE_INFINITY;
    this.lastSimulationMs = -1;
    this.offsetMs = this.targetOffsetMs = 0;
  }

  /**
   * Store poses on the simulation timeline. Two packets delivered together by the
   * socket still describe two separate 64 Hz ticks. Only the mapping between the
   * clocks should respond to delivery jitter, never the spacing of those poses.
   * Returns true when previous samples belong to a different timeline.
   */
  observeTick(simulationMs: number, arrivalMs: number, binary: boolean, jitterMs?: number): boolean {
    if (!Number.isFinite(simulationMs) || !Number.isFinite(arrivalMs)) return false;
    const measured = arrivalMs - simulationMs;
    const reset = this.lastSimulationMs < 0 || simulationMs < this.lastSimulationMs ||
      simulationMs - this.lastSimulationMs > 250 || Math.abs(measured - this.offsetMs) > 250;
    if (reset) {
      this.reset(binary);
      this.targetOffsetMs = this.offsetMs = measured;
    } else if (simulationMs === this.lastSimulationMs) {
      return false;
    } else {
      // Limit the effect of a single late/batched packet. A sustained change in
      // one-way latency still converges without rewinding the visible player.
      const gain = 1 - Math.exp((this.lastSimulationMs - simulationMs) / 400);
      this.targetOffsetMs += clamp(measured - this.targetOffsetMs, -48, 48) * gain;
    }
    this.lastSimulationMs = simulationMs;
    this.observeSnapshot(arrivalMs, binary, jitterMs);
    return reset;
  }

  /** Feeds each incoming network snapshot timestamp to adapt jitter, packet-loss padding & target delay. */
  observeSnapshot(arrivalPerfMs: number, isBinary: boolean, externalJitterMs?: number): number {
    if (!Number.isFinite(arrivalPerfMs)) return this.targetDelayMs;
    const expectedIntervalMs = isBinary ? 1000 / 64 : 1000 / 32;

    if (this.lastSnapArrivalMs >= 0) {
      const intervalMs = arrivalPerfMs - this.lastSnapArrivalMs;
      if (intervalMs > 0 && intervalMs < 250) {
        const deviation = Math.min(Math.abs(intervalMs - expectedIntervalMs), 65);
        // Asymmetric EWMA: catch spikes promptly, decay calmly
        const alpha = deviation > this.jitterMs ? 0.22 : 0.08;
        this.jitterMs += (deviation - this.jitterMs) * alpha;

        // Temporary packet-loss gap cushion: absorbs 1-2 dropped packets on 40-110ms internet links
        // without adding latency on clean LAN/zero-loss connections!
        if (intervalMs > expectedIntervalMs * 1.75) {
          this.lossPaddingMs = Math.min(this.maxLossPaddingMs, this.lossPaddingMs + 7);
        } else if (this.lossPaddingMs > 0) {
          this.lossPaddingMs = Math.max(0, this.lossPaddingMs - 0.35);
        }
      }
    }
    this.lastSnapArrivalMs = arrivalPerfMs;

    const extJit =
      typeof externalJitterMs === 'number' && Number.isFinite(externalJitterMs) && externalJitterMs >= 0
        ? externalJitterMs
        : 0;
    const effectiveJitter = Math.max(this.jitterMs, extJit);
    const base = isBinary ? this.baseBinaryDelayMs : this.baseJsonDelayMs;
    this.targetDelayMs = clamp(
      base + effectiveJitter * this.jitterMultiplier + this.lossPaddingMs,
      this.minDelayMs,
      this.maxDelayMs,
    );
    return this.targetDelayMs;
  }

  /** Advances delay smoothly for one display frame and returns monotonic `renderTimeMs`. */
  computeRenderTimeMs(nowPerfMs: number, dtSec: number): number {
    if (!Number.isFinite(nowPerfMs)) {
      return Number.isFinite(this.lastRenderTimeMs) ? this.lastRenderTimeMs : 0;
    }
    const safeDt = Number.isFinite(dtSec) ? clamp(dtSec, 0, 0.1) : 0;
    const diff = this.targetDelayMs - this.currentDelayMs;
    if (diff > 0) {
      const step = Math.min(diff, this.upSlewMsPerSec * safeDt);
      this.currentDelayMs += step;
    } else if (diff < 0) {
      const step = Math.min(-diff, this.downSlewMsPerSec * safeDt);
      this.currentDelayMs -= step;
    }

    const offsetError = this.targetOffsetMs - this.offsetMs;
    const limit = safeDt * (Math.abs(offsetError) > 20 ? 100 : 25);
    this.offsetMs += clamp(offsetError * (1 - Math.exp(-safeDt * 6)), -limit, limit);
    let renderTimeMs = nowPerfMs - this.currentDelayMs - this.offsetMs;
    // Guarantee non-decreasing renderTimeMs even across coarse frame-time jitter
    if (Number.isFinite(this.lastRenderTimeMs) && renderTimeMs < this.lastRenderTimeMs) {
      renderTimeMs = this.lastRenderTimeMs;
    }
    this.lastRenderTimeMs = renderTimeMs;
    return renderTimeMs;
  }

  getDelayMs(): number {
    return this.currentDelayMs;
  }

  getTargetDelayMs(): number {
    return this.targetDelayMs;
  }

  getJitterMs(): number {
    return this.jitterMs;
  }

  getLossPaddingMs(): number {
    return this.lossPaddingMs;
  }

  writeStatsInto(out: AdaptiveInterpClockStats): AdaptiveInterpClockStats {
    out.delayMs = this.currentDelayMs;
    out.targetDelayMs = this.targetDelayMs;
    out.jitterMs = this.jitterMs;
    out.lossPaddingMs = this.lossPaddingMs;
    return out;
  }
}
