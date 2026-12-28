import type { WorldSnapshot } from '@dp3/sim';
import type { SoundEngine } from './soundEngine.js';

type Frame = Pick<WorldSnapshot, 'mapName' | 'roomId' | 'tick' | 'roundNumber' | 'shotEvents' | 'projectiles'>;
type Output = Pick<SoundEngine, 'playMarkerShot' | 'playPaintSegment'>;

// Binary snapshots carry at most 255 projectiles. Two sparse tables keep
// consecutive samples independent of decoder reuse and array reordering.
const SLOTS = 512;
class Tracks {
  readonly ids = new Float64Array(SLOTS);
  readonly xyz = new Float64Array(SLOTS * 3);
  readonly passed = new Uint8Array(SLOTS);

  constructor() { this.ids.fill(-1); }

  slot(id: number): number {
    let i = id & (SLOTS - 1);
    while (this.ids[i] !== -1 && this.ids[i] !== id) i = (i + 1) & (SLOTS - 1);
    return i;
  }
}

export class SnapshotBallistics {
  private previous = new Tracks();
  private current = new Tracks();
  private readonly from = { x: 0, y: 0, z: 0 };
  private readonly to = { x: 0, y: 0, z: 0 };
  private map = '';
  private room = '';
  private player: string | null = null;
  private tick = -1;
  private round = -1;
  private lastShot = -1;

  reset(): void {
    this.previous.ids.fill(-1);
    this.lastShot = this.tick = -1;
  }

  accept(snap: Frame, localId: string | null, alive: boolean, output: Output): void {
    if (snap.roomId !== this.room || snap.mapName !== this.map || localId !== this.player ||
        snap.roundNumber !== this.round) {
      this.reset();
      this.room = snap.roomId;
      this.map = snap.mapName;
      this.player = localId;
      this.round = snap.roundNumber;
    }
    if (!localId || snap.tick <= this.tick) return;
    const gap = snap.tick - this.tick;
    this.tick = snap.tick;

    // The simulation assigns sequential uint32 IDs, even to paint that
    // breaks before its first snapshot. Never replay local prediction.
    const shots = snap.shotEvents;
    if (shots) {
      for (let i = 0; i < shots.length; i++) {
        const shot = shots[i];
        const delta = (shot.id - this.lastShot) >>> 0;
        if (this.lastShot !== -1 && (!delta || delta >= 0x80000000)) continue;
        this.lastShot = shot.id;
        if (shot.shooterId === localId) continue;
        this.from.x = shot.origin[0] / 32;
        this.from.y = shot.origin[2] / 32;
        this.from.z = -shot.origin[1] / 32;
        output.playMarkerShot(shot.marker, 0.26, this.from, 'muzzle');
      }
    }

    const prev = this.previous, next = this.current;
    next.ids.fill(-1);
    if (alive) {
      const balls = snap.projectiles;
      for (let i = 0; i < balls.length && i < 255; i++) {
        const b = balls[i];
        if (b.ownerId === localId || (b.kind && b.kind !== 'ball')) continue;
        const k = next.slot(b.id);
        if (next.ids[k] !== -1) continue;
        next.ids[k] = b.id;
        const x = b.origin[0] / 32, y = b.origin[2] / 32, z = -b.origin[1] / 32;
        next.xyz[3 * k] = x;
        next.xyz[3 * k + 1] = y;
        next.xyz[3 * k + 2] = z;
        next.passed[k] = 0;
        const j = prev.slot(b.id);
        // Do not invent a path through a stall or a missing projectile.
        if (gap > 4 || prev.ids[j] !== b.id) continue;
        if (prev.passed[j]) {
          next.passed[k] = 1;
          continue;
        }
        this.from.x = prev.xyz[3 * j];
        this.from.y = prev.xyz[3 * j + 1];
        this.from.z = prev.xyz[3 * j + 2];
        this.to.x = x;
        this.to.y = y;
        this.to.z = z;
        const v = b.velocity;
        const speed = Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]) / 32;
        if (output.playPaintSegment(this.from, this.to, speed)) next.passed[k] = 1;
      }
    }
    this.current = prev;
    this.previous = next;
  }
}
