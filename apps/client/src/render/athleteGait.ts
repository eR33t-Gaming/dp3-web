import type { IqmPlayerClipName } from './iqmLoader.js';

/** Local-space stride and weight shift. This never moves the gameplay capsule. */
export class AthleteGait {
  forward = 0;
  side = 0;
  up = 0;
  speed = 0;
  moving = false;
  direction = 1;
  step = 0;
  hips = 0;
  flight = 0;
  compression = 0;
  private impact = 0;
  private contactTime = 1;
  private aloft = false;

  reset(): void {
    this.forward = this.side = this.up = this.speed = this.step = this.hips = this.flight = 0;
    this.compression = this.impact = 0;
    this.contactTime = 1;
    this.aloft = false;
    this.moving = false;
    this.direction = 1;
  }

  /** Three world axes, metres per second. Model faces local -Z. */
  advance(vx: number, vy: number, vz: number, yaw: number, grounded: boolean, ducked: boolean, dt: number): void {
    const sin = Math.sin(yaw), cos = Math.cos(yaw);
    const weight = 1 - Math.exp(-dt * 18);
    this.forward += (-vx * sin - vz * cos - this.forward) * weight;
    this.side += (vx * cos - vz * sin - this.side) * weight;
    if (grounded && this.aloft) {
      this.contactTime = 0;
      this.impact = Math.min(1, Math.max(0, (-this.up - 1.45) / 6.2));
    }
    this.aloft = !grounded;
    this.contactTime = grounded ? Math.min(1, this.contactTime + dt / 0.145) : 1;
    const t = this.contactTime;
    this.compression = this.impact * 6.75 * t * (1 - t) * (1 - t);
    this.up += (vy - this.up) * weight;
    // Sample the ascent, hang and reach poses by vertical velocity. A long
    // ramp launch must not play the grounded recovery halfway through the arc.
    if (!grounded) this.flight = Math.max(0, Math.min(1.95, 0.73 - this.up * 0.122));
    this.speed = Math.hypot(this.forward, this.side);
    // Separate start/stop and reverse thresholds avoid repeated restarts at a
    // bunker lip, or a 180-degree leg flip when strafing across the aim vector.
    this.moving = this.speed > (this.moving ? 0.38 : 0.74);
    if (this.forward < -this.speed * 0.56) this.direction = -1;
    else if (this.forward > this.speed * 0.22 || !this.moving) this.direction = 1;

    // A full cycle contains two footfalls. Preserve phase across shots and jumps.
    if (grounded && this.moving) {
      const hz = Math.min(3.2, this.speed / (ducked ? 1.95 : 3.52));
      this.step += this.direction * dt * hz;
      this.step -= Math.floor(this.step);
    }
    const travelAngle = Math.atan2(-this.side * this.direction, Math.abs(this.forward));
    const turn = this.moving && grounded
      ? Math.max(-0.83, Math.min(0.83, travelAngle)) * Math.min(1, this.speed / 3.5)
      : 0;
    this.hips += (turn - this.hips) * (1 - Math.exp(-dt * 11));
  }

  groundClip(ducked: boolean, firing: boolean): IqmPlayerClipName {
    // A whole-body attack plants both feet. Use the recoil overlay during travel.
    if (this.moving) return ducked ? 'crouch_walk' : 'run';
    if (ducked) return firing ? 'crouch_attack' : 'crouch_stand';
    return firing ? 'attack' : 'stand';
  }
}
