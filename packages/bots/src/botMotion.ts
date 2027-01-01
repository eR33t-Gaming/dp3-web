// Input shaping at the fixed 64 Hz simulation rate. Only bots use this.
// Navigation still selects destinations, and pmove owns acceleration and collisions.
function clamp(value: number, limit: number): number {
  return Math.max(-limit, Math.min(limit, value));
}

// 64 Hz recurrence fitted offline to contiguous human POV turns. See tools/fitLook.mjs.
// cruise and peak are the 95th and 97.5th percentiles of observed motion, in rad/tick.
// Applying the limits to the actual inputs keeps the marker and spectator POV in sync.
const YAW = { pull: 0.0198338, inertia: 0.7884982, cruise: 0.0546031, peak: 0.0768039, acceleration: 0.0163074 };
const PITCH = { pull: 0.0202579, inertia: 0.7808752, cruise: 0.0096024, peak: 0.0125984, acceleration: 0.0029071 };

function turnStep(error: number, previous: number, axis: typeof YAW, rate: number, limit: number): number {
  // Adjust the response time as well as the ceiling. Otherwise all skill levels
  // make exactly the same small tracking corrections.
  const requested = clamp(axis.pull * rate * rate * error + (1 - (1 - axis.inertia) * rate) * previous, limit);
  // A target swap, or dropping from combat to cruise, must not instantly flip velocity.
  return previous + clamp(requested - previous, axis.acceleration);
}

export class BotMotion {
  yawStep = 0;
  pitchStep = 0;
  forward = 0;
  right = 0;
  private wishX = 0;
  private wishY = 0;
  private walking = false;
  private recentSweep = 0;
  private nextHopMs = 0;
  private crouchUntilMs = 0;
  private nextCrouchMs = 0;

  reset(): void {
    this.yawStep = this.pitchStep = this.forward = this.right = 0;
    this.crouchUntilMs = this.nextCrouchMs = 0;
    this.walking = false;
    this.recentSweep = this.wishX = this.wishY = this.nextHopMs = 0;
  }

  turn(yawError: number, pitchError: number, tracking: boolean, pace: number): void {
    // Keep turning the same way when a moving target crosses the +/-pi seam.
    if (Math.abs(yawError) > Math.PI - 0.32 && this.yawStep * yawError < 0 && Math.abs(this.yawStep) > 0.008) {
      yawError -= Math.sign(yawError) * 2 * Math.PI;
    }
    // Don't follow a string of backtracking waypoints in a full circle.
    // Let the feet go first after a long sweep. A reversal or a visible
    // opponent still gets the normal turn rate.
    const rate = tracking ? pace : 1;
    let yawLimit = tracking ? YAW.peak * rate : YAW.cruise;
    if (!tracking && yawError * this.recentSweep > 0) {
      yawLimit *= Math.max(0.27, Math.min(1, 1 - (Math.abs(this.recentSweep) - 1.85) * 1.1));
    }
    this.yawStep = turnStep(yawError, this.yawStep, YAW, rate, yawLimit);
    this.recentSweep = this.recentSweep * 0.989 + this.yawStep;
    this.pitchStep = turnStep(pitchError, this.pitchStep, PITCH, rate, tracking ? PITCH.peak * rate : PITCH.cruise);
  }

  /** Commit to a tuck. Short contact losses shouldn't toggle eye height every frame. */
  tuck(now: number, requested: boolean, slot: number, freeGround: boolean): boolean {
    if (!freeGround) {
      this.crouchUntilMs = 0;
      return false;
    }
    if (now < this.crouchUntilMs) return true;
    if (!requested || now < this.nextCrouchMs) return false;
    this.crouchUntilMs = now + 320 + (slot * 41) % 95;
    this.nextCrouchMs = now + 2180 + (slot * 137 + Math.floor(now / 64)) % 650;
    return true;
  }

  /** Blend in world space so turning the marker does not drag a runner off their lane. */
  steer(yaw: number, forward: number, right: number, freeGround: boolean): void {
    this.forward = clamp(forward, 1);
    this.right = clamp(right, 1);
    if (!freeGround) {
      this.walking = false;
      return;
    }
    const x = Math.cos(yaw), y = Math.sin(yaw);
    const dx = x * this.forward + y * this.right;
    const dy = y * this.forward - x * this.right;
    const weight = this.walking ? 0.34 : 1;
    this.wishX += (dx - this.wishX) * weight;
    this.wishY += (dy - this.wishY) * weight;
    this.walking = true;
    this.forward = clamp(x * this.wishX + y * this.wishY, 1);
    this.right = clamp(y * this.wishX - x * this.wishY, 1);
  }

  /** Optional speed hops need a runway. Never gate traversal or escape jumps here. */
  runningJump(now: number, slot: number, runway: number, along: number, urgent: boolean, opening: boolean): boolean {
    if (now < this.nextHopMs || along < 0.80 || runway < (urgent ? 170 : opening ? 240 : 330)) return false;
    const rest = urgent ? 550 : opening ? 1080 : 1590;
    this.nextHopMs = now + rest + ((slot * 137 + Math.floor(now / 64) * 31) % (urgent ? 140 : 560));
    return true;
  }
}
