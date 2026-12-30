/**
 * Pure, Zero-GC Client Player Input State Machine (`inputState.ts`).
 *
 * Extracted for headless testability and clean `main.ts` integration (Wave 9):
 * - Bitmask-backed hold axes (`forward`, `back`, `moveleft`, `moveright`, `moveup`, `movedown`,
 *   `attack`, `grenade`), accepting both bare names and Quake 2 `+cmd` prefixes.
 * - First-class Toggle Crouch (`cl_toggle_crouch`): rising-edge-only toggle on `+movedown`
 *   (immune to OS key auto-repeat!), auto-stands on death/respawn/`resetAll()`/optional jump,
 *   and immediately clears latched crouch if toggled back to classic Hold Crouch mode.
 * - Reliable `||=` per-tick edge latches (`pendingJump`, `pendingFire`, `pendingGrenade`,
 *   `pendingSmoke`, `pendingWipeVisor`) consumed strictly on `substepIndex === 0` so rapid
 *   1-frame taps never drop between 64 Hz ticks and never double-fire on multi-substep 60 Hz frames.
 * - Zero heap allocations in hot-loop methods (`setActionHeld`, `latch`, `writeMoveAxesInto`,
 *   `consumeTickLatchesInto`, `computeJumpCommand`, `resetAll`) — safe at 60–360 Hz.
 */

export type InputHoldAction =
  | 'forward'
  | 'back'
  | 'moveleft'
  | 'moveright'
  | 'moveup'
  | 'movedown'
  | 'attack'
  | 'grenade';

export type InputLatchAction = 'jump' | 'fire' | 'grenade' | 'smoke' | 'wipeVisor';

export interface MoveAxesOutput {
  forward: number;
  right: number;
  jumpHeld: boolean;
  crouch: boolean;
  fireHeld: boolean;
  grenadeHeld: boolean;
}

export interface TickLatchesOutput {
  jump: boolean;
  fire: boolean;
  grenade: boolean;
  grenadeCookMs: number;
  smoke: boolean;
  wipeVisor: boolean;
}

export interface PlayerInputStateOptions {
  /** When `true`, pressing `+movedown` toggles crouch ON/OFF on rising edge instead of hold. */
  toggleCrouch?: boolean;
  /** Optional accessibility/QoL flag: jumping while toggle-crouched automatically stands up. */
  jumpUncrouches?: boolean;
}

const BIT_FORWARD = 1 << 0;
const BIT_BACK = 1 << 1;
const BIT_MOVELEFT = 1 << 2;
const BIT_MOVERIGHT = 1 << 3;
const BIT_MOVEUP = 1 << 4;
const BIT_MOVEDOWN = 1 << 5;
const BIT_ATTACK = 1 << 6;
const BIT_GRENADE = 1 << 7;

export function createMoveAxesOutput(): MoveAxesOutput {
  return {
    forward: 0,
    right: 0,
    jumpHeld: false,
    crouch: false,
    fireHeld: false,
    grenadeHeld: false,
  };
}

export function createTickLatchesOutput(): TickLatchesOutput {
  return {
    jump: false,
    fire: false,
    grenade: false,
    grenadeCookMs: 0,
    smoke: false,
    wipeVisor: false,
  };
}

/**
 * Normalizes a Quake 2 / DP2 `+cmd` string or bare action identifier into a canonical
 * `InputHoldAction` without allocating temporary arrays or regexes.
 */
export function normalizeHoldAction(raw: string): InputHoldAction | null {
  if (!raw) return null;
  let s = raw.trim().toLowerCase();
  if (s.charCodeAt(0) === 43 /* '+' */) {
    s = s.slice(1);
  }
  switch (s) {
    case 'forward':
      return 'forward';
    case 'back':
      return 'back';
    case 'moveleft':
      return 'moveleft';
    case 'moveright':
      return 'moveright';
    case 'moveup':
    case 'jump':
      return 'moveup';
    case 'movedown':
    case 'crouch':
      return 'movedown';
    case 'attack':
    case 'fire':
      return 'attack';
    case 'grenade':
      return 'grenade';
    default:
      return null;
  }
}

function actionToBit(action: InputHoldAction): number {
  switch (action) {
    case 'forward':
      return BIT_FORWARD;
    case 'back':
      return BIT_BACK;
    case 'moveleft':
      return BIT_MOVELEFT;
    case 'moveright':
      return BIT_MOVERIGHT;
    case 'moveup':
      return BIT_MOVEUP;
    case 'movedown':
      return BIT_MOVEDOWN;
    case 'attack':
      return BIT_ATTACK;
    case 'grenade':
      return BIT_GRENADE;
  }
}

export class PlayerInputState {
  private heldMask = 0;

  // Toggle Crouch (`cl_toggle_crouch`) state
  private toggleCrouch: boolean;
  private jumpUncrouches: boolean;
  private crouchToggled = false;

  // Strict `||=` per-tick edge latches (preserved across frames until substep 0 consumes them)
  private pendingJump = false;
  private pendingFire = false;
  private pendingGrenade = false;
  private pendingGrenadeCookMs = 0;
  private pendingSmoke = false;
  private pendingWipeVisor = false;

  // Q2 rapid-tap jump pulse tracking (prevents dropped scroll-wheel / sub-15.6ms bhops)
  private lastSentJump = false;
  private jumpReleasedSinceTick = false;

  constructor(options?: PlayerInputStateOptions) {
    this.toggleCrouch = options?.toggleCrouch === true;
    this.jumpUncrouches = options?.jumpUncrouches === true;
  }

  /**
   * Enables or disables Toggle Crouch (`cl_toggle_crouch`).
   * Switching Toggle Crouch OFF immediately clears any latched toggle state so the player
   * is never stuck crouched.
   */
  setToggleCrouch(enabled: boolean): void {
    const next = enabled === true;
    if (this.toggleCrouch === next) return;
    this.toggleCrouch = next;
    if (!next) {
      this.crouchToggled = false;
    }
  }

  isToggleCrouchEnabled(): boolean {
    return this.toggleCrouch;
  }

  setJumpUncrouches(enabled: boolean): void {
    this.jumpUncrouches = enabled === true;
  }

  isJumpUncrouchesEnabled(): boolean {
    return this.jumpUncrouches;
  }

  /**
   * Updates a continuous hold action (`forward`, `+movedown`, `+moveup`, `+attack`, etc.).
   *
   * - On `+movedown` rising edge (`held && !wasHeld && !isRepeat`) when `toggleCrouch` is enabled:
   *   flips `crouchToggled` ON/OFF (completely immune to OS key auto-repeat!).
   * - On `+moveup` rising edge (`held && !wasHeld && !isRepeat`): latches `pendingJump` (`||=`)
   *   and optionally clears `crouchToggled` if `jumpUncrouches` is enabled.
   * - On `+moveup` falling edge (`!held && wasHeld`): records `jumpReleasedSinceTick = true`.
   * - On `+attack` rising edge (`held && !wasHeld && !isRepeat`): latches `pendingFire` (`||=`).
   *
   * Returns `true` if `action` resolved to a known hold action, `false` otherwise.
   */
  setActionHeld(action: InputHoldAction | string, held: boolean, isRepeat = false): boolean {
    const normalized = normalizeHoldAction(action);
    if (!normalized) return false;

    const bit = actionToBit(normalized);
    const wasHeld = (this.heldMask & bit) !== 0;

    if (held) {
      this.heldMask |= bit;
      if (!wasHeld && !isRepeat) {
        if (normalized === 'movedown' && this.toggleCrouch) {
          this.crouchToggled = !this.crouchToggled;
        } else if (normalized === 'moveup') {
          this.pendingJump = true;
          if (this.jumpUncrouches && this.crouchToggled) {
            this.crouchToggled = false;
          }
        } else if (normalized === 'attack') {
          this.pendingFire = true;
        }
      }
    } else {
      this.heldMask &= ~bit;
      if (wasHeld && normalized === 'moveup') {
        this.jumpReleasedSinceTick = true;
      }
    }
    return true;
  }

  isHeld(action: InputHoldAction | string): boolean {
    const normalized = normalizeHoldAction(action);
    if (!normalized) return false;
    return (this.heldMask & actionToBit(normalized)) !== 0;
  }

  /**
   * Returns effective crouch state for the current tick:
   * - Toggle Crouch ON: returns `crouchToggled`.
   * - Classic Hold Crouch: returns whether `+movedown` is currently held.
   */
  isCrouchActive(): boolean {
    return this.toggleCrouch ? this.crouchToggled : (this.heldMask & BIT_MOVEDOWN) !== 0;
  }

  isCrouchToggled(): boolean {
    return this.crouchToggled;
  }

  /**
   * Explicitly records a `||=` edge latch (e.g., `mwheeldown` jump tap, quick mouse click,
   * released cooked grenade, smoke throw, or visor wipe). Never clears an existing pending latch.
   */
  latch(action: InputLatchAction, grenadeCookMs = 0): void {
    switch (action) {
      case 'jump':
        this.pendingJump = true;
        if (this.jumpUncrouches && this.crouchToggled) {
          this.crouchToggled = false;
        }
        break;
      case 'fire':
        this.pendingFire = true;
        break;
      case 'grenade':
        this.pendingGrenade = true;
        if (Number.isFinite(grenadeCookMs) && grenadeCookMs > 0) {
          this.pendingGrenadeCookMs = Math.round(grenadeCookMs);
        } else if (this.pendingGrenadeCookMs < 0) {
          this.pendingGrenadeCookMs = 0;
        }
        break;
      case 'smoke':
        this.pendingSmoke = true;
        break;
      case 'wipeVisor':
        this.pendingWipeVisor = true;
        break;
    }
  }

  /**
   * Records that all bound `+moveup` keys were released since the last tick (for rapid Q2 re-taps).
   */
  markJumpReleased(): void {
    this.jumpReleasedSinceTick = true;
  }

  hasPendingLatches(): boolean {
    return (
      this.pendingJump ||
      this.pendingFire ||
      this.pendingGrenade ||
      this.pendingSmoke ||
      this.pendingWipeVisor
    );
  }

  /**
   * Writes current continuous movement & combat hold axes into a caller-owned reusable object
   * with zero heap allocations. Opposing axes (`forward` + `back`, `moveleft` + `moveright`)
   * cleanly cancel to `0`.
   */
  writeMoveAxesInto(out: MoveAxesOutput): MoveAxesOutput {
    const m = this.heldMask;
    let forward = 0;
    if ((m & BIT_FORWARD) !== 0) forward += 1;
    if ((m & BIT_BACK) !== 0) forward -= 1;

    let right = 0;
    if ((m & BIT_MOVERIGHT) !== 0) right += 1;
    if ((m & BIT_MOVELEFT) !== 0) right -= 1;

    out.forward = forward;
    out.right = right;
    out.jumpHeld = (m & BIT_MOVEUP) !== 0;
    out.crouch = this.isCrouchActive();
    out.fireHeld = (m & BIT_ATTACK) !== 0;
    out.grenadeHeld = (m & BIT_GRENADE) !== 0;
    return out;
  }

  /**
   * Consumes pending `||=` edge latches strictly on `substepIndex === 0` into `out` (zero-GC).
   * On subsequent fixed-tick substeps within the same render frame (`substepIndex > 0`, e.g.
   * 60 Hz 2-substep catch-up), writes all `false`/`0` without double-firing or dropping newly
   * queued taps.
   */
  consumeTickLatchesInto(out: TickLatchesOutput, substepIndex = 0): TickLatchesOutput {
    if (substepIndex === 0) {
      out.jump = this.pendingJump;
      out.fire = this.pendingFire;
      out.grenade = this.pendingGrenade;
      out.grenadeCookMs = this.pendingGrenade ? this.pendingGrenadeCookMs : 0;
      out.smoke = this.pendingSmoke;
      out.wipeVisor = this.pendingWipeVisor;

      this.pendingJump = false;
      this.pendingFire = false;
      this.pendingGrenade = false;
      this.pendingGrenadeCookMs = 0;
      this.pendingSmoke = false;
      this.pendingWipeVisor = false;
    } else {
      out.jump = false;
      out.fire = false;
      out.grenade = false;
      out.grenadeCookMs = 0;
      out.smoke = false;
      out.wipeVisor = false;
    }
    return out;
  }

  /**
   * Resolves the authoritative per-tick `pkt.jump` boolean matching Quake 2 `stepPmove()`
   * edge-detection semantics:
   * - If jump was sent on the previous tick AND released + rapidly re-tapped before this tick,
   *   emits one `false` release tick so `stepPmove` observes the falling edge, and preserves a
   *   1-frame tap in `pendingJump` so the re-tap fires cleanly on the next tick.
   */
  computeJumpCommand(jumpHeld: boolean, jumpLatched: boolean): boolean {
    let jumpCmd: boolean;
    if (this.lastSentJump && this.jumpReleasedSinceTick && jumpLatched) {
      jumpCmd = false;
      this.jumpReleasedSinceTick = false;
      if (!jumpHeld) {
        this.pendingJump = true;
      }
    } else {
      jumpCmd = jumpHeld || jumpLatched;
      this.jumpReleasedSinceTick = false;
    }
    this.lastSentJump = jumpCmd;
    return jumpCmd;
  }

  /**
   * Called on local player elimination: clears toggle crouch and pending combat/jump latches
   * so the player never spawns crouched or fires a stale pre-death shot/grenade.
   */
  onDeath(): void {
    this.crouchToggled = false;
    this.pendingJump = false;
    this.pendingFire = false;
    this.pendingGrenade = false;
    this.pendingGrenadeCookMs = 0;
    this.pendingSmoke = false;
    this.pendingWipeVisor = false;
    this.lastSentJump = false;
    this.jumpReleasedSinceTick = false;
  }

  /**
   * Called on local player respawn: ensures player spawns standing upright cleanly while
   * preserving any intentionally held movement directions (e.g., holding W off spawn).
   */
  onRespawn(): void {
    this.crouchToggled = false;
    this.pendingFire = false;
    this.pendingGrenade = false;
    this.pendingGrenadeCookMs = 0;
    this.pendingSmoke = false;
    this.pendingWipeVisor = false;
  }

  /**
   * Full neutral reset (`P1-01` stale-input watchdog compliance): clears every held axis,
   * toggle crouch state, pending edge latch, and jump pulse flag.
   * Call on window `blur`, `visibilitychange` (hidden), pointer-lock loss, chat/console/menu open,
   * or room disconnect.
   */
  resetAll(): void {
    this.heldMask = 0;
    this.crouchToggled = false;
    this.pendingJump = false;
    this.pendingFire = false;
    this.pendingGrenade = false;
    this.pendingGrenadeCookMs = 0;
    this.pendingSmoke = false;
    this.pendingWipeVisor = false;
    this.lastSentJump = false;
    this.jumpReleasedSinceTick = false;
  }
}
