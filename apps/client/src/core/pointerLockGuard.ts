/**
 * DP3: Repainted — Browser Pointer-Lock Cooldown & Resume Guard (`pointerLockGuard.ts`).
 *
 * Solves the Chromium/Firefox ~1.25s `Esc` → Pointer-Lock `SecurityError` cooldown friction:
 * - Tracks `lastUnlockPerfMs` and `pendingRelock` cleanly without throwing uncaught rejections.
 * - Defers premature lock requests during the Esc cooldown and seamlessly retries on the next
 *   user gesture (`pointerdown` / `click`), or via an optional single post-cooldown timer while
 *   transient user activation is still alive.
 * - Tracks `consumeResumeClick()` so clicking `RESUME MATCH` or recovering pointer lock never
 *   requires a wasted double-click or accidentally discharges a paintball shot.
 */

export const DEFAULT_POINTER_LOCK_COOLDOWN_MS = 1250;

export interface PointerLockCanvasLike {
  isConnected?: boolean;
  requestPointerLock?: (options?: { unadjustedMovement?: boolean }) => Promise<void> | void;
}

export type PointerLockRequestOutcome =
  | 'locked_requested'
  | 'deferred_cooldown'
  | 'already_locked'
  | 'unavailable';

export interface PointerLockGuardOptions {
  /** Browser-enforced Esc unlock cooldown window in ms (default `1250`). */
  cooldownMs?: number;
  /** Optional clock provider in ms (defaults to `performance.now()` / `Date.now()`). */
  now?: () => number;
  /**
   * When `true`, schedules one bounded timer right after cooldown expiry to retry pointer lock
   * while Chromium's transient user activation from clicking `RESUME MATCH` is still valid.
   * Defaults to `false` so headless unit tests remain strictly deterministic.
   */
  autoRetryOnCooldownEnd?: boolean;
}

export interface RequestLockOptions {
  /** Mark this request as originating from `RESUME MATCH` / resume gesture. */
  fromResumeClick?: boolean;
  /** Optional focus gate for browser tabs (skipped in headless Node). */
  hasFocus?: () => boolean;
}

function defaultNowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

function getErrorName(err: unknown): string {
  if (err && typeof err === 'object' && 'name' in err) {
    const name = (err as { name?: unknown }).name;
    return typeof name === 'string' ? name : '';
  }
  return '';
}

/**
 * Pure, headless-testable guard for smooth Pointer-Lock recovery across Esc cooldowns.
 */
export class PointerLockGuard {
  private readonly cooldownMs: number;
  private readonly clockNow: () => number;
  private readonly autoRetryOnCooldownEnd: boolean;

  private locked = false;
  private _lastUnlockPerfMs = Number.NEGATIVE_INFINITY;
  private _pendingRelock = false;
  private resumeClickArmed = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private lastCanvas: PointerLockCanvasLike | null = null;
  private disposed = false;

  constructor(options: PointerLockGuardOptions = {}) {
    const cd = options.cooldownMs;
    this.cooldownMs =
      typeof cd === 'number' && Number.isFinite(cd) && cd >= 0
        ? Math.round(cd)
        : DEFAULT_POINTER_LOCK_COOLDOWN_MS;
    this.clockNow = options.now ?? defaultNowMs;
    this.autoRetryOnCooldownEnd = Boolean(options.autoRetryOnCooldownEnd);
  }

  get lastUnlockPerfMs(): number {
    return this._lastUnlockPerfMs;
  }

  get pendingRelock(): boolean {
    return this._pendingRelock;
  }

  isLocked(): boolean {
    return this.locked;
  }

  isPendingRelock(): boolean {
    return this._pendingRelock;
  }

  /**
   * Notifies the guard whenever `document.pointerlockchange` fires.
   * Recording `locked = false` starts the Esc cooldown timer; `locked = true` clears all pending flags.
   */
  notifyLockChange(locked: boolean, nowMs?: number): void {
    const now = nowMs !== undefined && Number.isFinite(nowMs) ? nowMs : this.clockNow();
    if (locked) {
      this.locked = true;
      this._pendingRelock = false;
      this.resumeClickArmed = false;
      this.clearRetryTimer();
    } else {
      this.locked = false;
      this._lastUnlockPerfMs = now;
    }
  }

  /** Returns remaining milliseconds in the post-Esc browser cooldown window (`0` when ready). */
  getCooldownRemainingMs(nowMs?: number): number {
    if (this.locked || !Number.isFinite(this._lastUnlockPerfMs)) {
      return 0;
    }
    const now = nowMs !== undefined && Number.isFinite(nowMs) ? nowMs : this.clockNow();
    const elapsed = Math.max(0, now - this._lastUnlockPerfMs);
    const remaining = this.cooldownMs - elapsed;
    return remaining > 0 ? Math.ceil(remaining) : 0;
  }

  /** Marks an explicit resume click (e.g. clicking `RESUME MATCH` while menu closes). */
  markResumeClick(): void {
    this.resumeClickArmed = true;
  }

  /**
   * Atomically consumes a pending resume/relock click flag (`true` once, then `false`).
   * Callers can use this to avoid firing an accidental weapon shot on the lock-recovery click.
   */
  consumeResumeClick(): boolean {
    if (!this.resumeClickArmed) return false;
    this.resumeClickArmed = false;
    return true;
  }

  /**
   * Safely requests raw pointer lock (`unadjustedMovement: true`, falling back once on
   * `NotSupportedError`/`TypeError`) while respecting the post-Esc browser cooldown.
   *
   * - Inside the cooldown window: sets `pendingRelock = true` + `resumeClickArmed = true` and
   *   returns `'deferred_cooldown'` without triggering a `SecurityError` rejection.
   * - Outside the cooldown window: invokes `canvas.requestPointerLock(...)` safely; any async
   *   `SecurityError` rejection silently re-arms `pendingRelock = true` for the next user gesture.
   */
  requestLockWithGrace(
    canvas: PointerLockCanvasLike | null | undefined,
    nowMs?: number,
    options?: RequestLockOptions,
  ): PointerLockRequestOutcome {
    if (this.disposed) return 'unavailable';
    if (!canvas || canvas.isConnected === false || typeof canvas.requestPointerLock !== 'function') {
      return 'unavailable';
    }
    if (options?.hasFocus && !options.hasFocus()) {
      return 'unavailable';
    }

    this.lastCanvas = canvas;
    if (options?.fromResumeClick) {
      this.resumeClickArmed = true;
    }

    if (this.locked) {
      this._pendingRelock = false;
      this.resumeClickArmed = false;
      this.clearRetryTimer();
      return 'already_locked';
    }

    const now = nowMs !== undefined && Number.isFinite(nowMs) ? nowMs : this.clockNow();
    const remaining = this.getCooldownRemainingMs(now);
    if (remaining > 0) {
      this._pendingRelock = true;
      this.resumeClickArmed = true;
      if (this.autoRetryOnCooldownEnd) {
        this.scheduleCooldownRetry(canvas, remaining + 24);
      }
      return 'deferred_cooldown';
    }

    this._pendingRelock = false;
    this.clearRetryTimer();
    this.invokeSafeRequest(canvas);
    return 'locked_requested';
  }

  /**
   * Convenience hook for next `pointerdown` / `click` user gesture: retries pointer lock
   * immediately when `pendingRelock` is armed.
   */
  retryPendingOnGesture(
    canvas?: PointerLockCanvasLike | null,
    nowMs?: number,
  ): PointerLockRequestOutcome | 'idle' {
    if (!this._pendingRelock) return 'idle';
    const target = canvas ?? this.lastCanvas;
    return this.requestLockWithGrace(target, nowMs);
  }

  clearPending(): void {
    this._pendingRelock = false;
    this.resumeClickArmed = false;
    this.clearRetryTimer();
  }

  dispose(): void {
    this.disposed = true;
    this.clearPending();
    this.lastCanvas = null;
  }

  private scheduleCooldownRetry(canvas: PointerLockCanvasLike, delayMs: number): void {
    this.clearRetryTimer();
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.disposed || this.locked || !this._pendingRelock) return;
      if (canvas.isConnected === false || typeof canvas.requestPointerLock !== 'function') return;
      this.requestLockWithGrace(canvas, this.clockNow());
    }, Math.max(16, delayMs));
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private invokeSafeRequest(canvas: PointerLockCanvasLike): void {
    const req = canvas.requestPointerLock;
    if (typeof req !== 'function') return;

    const armPendingOnReject = () => {
      if (!this.disposed && !this.locked) {
        this._pendingRelock = true;
        this.resumeClickArmed = true;
      }
    };

    const runFallback = () => {
      try {
        const fb = req.call(canvas);
        if (fb && typeof fb.catch === 'function') {
          fb.catch(() => {
            armPendingOnReject();
          });
        }
      } catch {
        armPendingOnReject();
      }
    };

    try {
      const res = req.call(canvas, { unadjustedMovement: true });
      if (res && typeof res.catch === 'function') {
        res.catch((err: unknown) => {
          const name = getErrorName(err);
          if (name === 'NotSupportedError' || name === 'TypeError') {
            runFallback();
            return;
          }
          armPendingOnReject();
        });
      }
    } catch (err) {
      const name = getErrorName(err);
      if (name === 'NotSupportedError' || name === 'TypeError') {
        runFallback();
      } else {
        armPendingOnReject();
      }
    }
  }
}
