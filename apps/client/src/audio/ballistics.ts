// Geometry and timing use metres, seconds and Three.js axes. All scratch
// state is per engine and reused for every projectile.
const CAPACITY = 16;
const MAX_PASS = 4;
const ATTACK = 0.032; // Peak of the procedural flyby in foleySynth.

export class PaintPass {
  x = 0; y = 0; z = 0;
  vx = 0; vy = 0; vz = 0;
  distance = 0;
  delay = 0;
  rate = 1;
  pitchShift = 0;

  private set(dx: number, dy: number, dz: number, speed: number, time: number): boolean {
    const r2 = dx * dx + dy * dy + dz * dz;
    if (!(r2 <= MAX_PASS * MAX_PASS && speed > 0 && Number.isFinite(speed))) return false;
    this.distance = Math.sqrt(r2);
    this.rate = 0.64 + 0.36 * Math.max(0.6, Math.min(1.4, speed / 80));
    this.pitchShift = Math.min(0.14, speed / 686);
    // Never queue stale passes after a snapshot gap or slow lob.
    this.delay = Math.min(0.05, Math.max(0, time - ATTACK / this.rate));
    return true;
  }

  /** Exact segment test: accept only the interval containing closest
   * approach. The half-open interval (0,1] owns a shared endpoint once. */
  sweep(lx: number, ly: number, lz: number, ax: number, ay: number, az: number,
        bx: number, by: number, bz: number, speed: number): boolean {
    const dx = bx - ax, dy = by - ay, dz = bz - az;
    const length2 = dx * dx + dy * dy + dz * dz;
    const u = ((lx - ax) * dx + (ly - ay) * dy + (lz - az) * dz) / length2;
    if (!(u > 0 && u <= 1)) return false;
    const scale = speed / Math.sqrt(length2);
    return this.project(lx, ly, lz, ax, ay, az, dx * scale, dy * scale, dz * scale, speed);
  }

  project(lx: number, ly: number, lz: number, x: number, y: number, z: number,
          vx: number, vy: number, vz: number, speed: number): boolean {
    const t = ((lx - x) * vx + (ly - y) * vy + (lz - z) * vz) / (speed * speed);
    this.vx = vx; this.vy = vy; this.vz = vz;
    this.x = x + vx * t;
    this.y = y + vy * t;
    this.z = z + vz * t;
    return this.set(this.x - lx, this.y - ly, this.z - lz, speed, t);
  }
}

export class Ballistics {
  readonly pass = new PaintPass();
  private readonly launches = new Float64Array(CAPACITY * 4);
  private readonly bursts = new Float64Array(4 * 4);
  private launchCursor = 0;
  private burstCursor = 0;

  constructor() { this.reset(); }

  reset(): void {
    this.launches.fill(-Infinity);
    this.bursts.fill(-Infinity);
  }

  burst(x: number, y: number, z: number, ms: number): void {
    const i = this.burstCursor;
    this.bursts[i] = ms;
    this.bursts[i + 1] = x;
    this.bursts[i + 2] = y;
    this.bursts[i + 3] = z;
    this.burstCursor = (i + 4) % this.bursts.length;
  }

  /** Current snapshots label grenade paint as ordinary new balls. Only
   * suppress calls inside the small first-tick footprint of a known burst.
   * A future authoritative muzzle event can bypass this compatibility rule. */
  isFragment(x: number, y: number, z: number, ms: number): boolean {
    for (let i = 0; i < this.bursts.length; i += 4) {
      const age = ms - this.bursts[i];
      if (age < 0 || age > 95) continue; // Three waves at ~0, 31 and 62 ms.
      const dx = x - this.bursts[i + 1], dy = y - this.bursts[i + 2], dz = z - this.bursts[i + 3];
      if (dx * dx + dy * dy + dz * dz < 0.75 * 0.75) return true;
    }
    return false;
  }

  launch(x: number, y: number, z: number, ms: number): void {
    const i = this.launchCursor;
    this.launches[i] = ms;
    this.launches[i + 1] = x;
    this.launches[i + 2] = y;
    this.launches[i + 3] = z;
    this.launchCursor = (i + 4) % this.launches.length;
  }

  /** Older callers only provide the point at entry to the four-metre
   * envelope. Infer a chord only if exactly one recent report fits its
   * time of flight. In a crossfire retain the measured bearing instead. */
  near(lx: number, ly: number, lz: number, x: number, y: number, z: number,
       speed: number, ms: number): boolean {
    let match = -1;
    let factor = 0;
    for (let i = 0; i < this.launches.length; i += 4) {
      const age = (ms - this.launches[i]) / 1000;
      if (age <= 0 || age > 0.85) continue;
      const dx = x - this.launches[i + 1], dy = y - this.launches[i + 2], dz = z - this.launches[i + 3];
      const length = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (length < 1 || Math.abs(length / speed - age) > 0.026) continue;
      if ((lx - x) * dx + (ly - y) * dy + (lz - z) * dz < 0) continue;
      if (match !== -1) {
        match = -1;
        break;
      }
      match = i;
      factor = speed / length;
    }
    if (match === -1) return this.pass.project(lx, ly, lz, x, y, z, 0, 0, 0, speed);
    const vx = (x - this.launches[match + 1]) * factor;
    const vy = (y - this.launches[match + 2]) * factor;
    const vz = (z - this.launches[match + 3]) * factor;
    this.launches[match] = -Infinity;
    return this.pass.project(lx, ly, lz, x, y, z, vx, vy, vz, speed);
  }
}
