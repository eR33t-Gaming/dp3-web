import {
  BspCollider, CONTENTS_WINDOW, MASK_SHOT, SURF_SKY, createTraceResult, type Vec3,
} from '@dp3/bsp';
import { SurfaceIndex } from './surfaceIndex.js';
import type { SplatSurface } from './soundBank.js';

export interface AcousticGeometry {
  collider: BspCollider;
  surfaces: SurfaceIndex;
}

export function restoreGeometry(data: AcousticGeometry): AcousticGeometry {
  // Structured clone strips prototypes. The collider is a packed set of
  // typed arrays/scalars from our own worker running this same BSP build.
  Object.setPrototypeOf(data.collider, BspCollider.prototype);
  data.surfaces = SurfaceIndex.restore(data.surfaces);
  return data;
}

const SOUND_SPEED = 343;
const UNITS = 32;
const MAX_RAYS = 24;
const DETAIL_RAYS = MAX_RAYS - 8; // Reserve direct checks during bursts.
const AXES = [1, 0, 0, -1, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 1] as const;

function setPoint(out: Vec3, x: number, y: number, z: number): void {
  out[0] = x;
  out[1] = y;
  out[2] = z;
}

function length(x: number, y: number, z: number): number {
  return Math.sqrt(x * x + y * y + z * z);
}

// Metres, Three.js Y up. A single mutable result is consumed synchronously
// by the mixer, including the specular return's arrival point and time.
export class AcousticPath {
  delay = 0;
  gain = 1;
  cutoff = Infinity;
  blocked = false;
  readonly reflection = { x: 0, y: 0, z: 0, delay: 0, gain: 0, cutoff: 0 };
}

export class Propagation {
  private worker?: Worker;
  private geometry?: AcousticGeometry;
  private readonly listener: Vec3 = [0, 0, 0];
  private readonly source: Vec3 = [0, 0, 0];
  private readonly probe: Vec3 = [0, 0, 0];
  private readonly trace = createTraceResult();
  private readonly path = new AcousticPath();
  private budgetStart = -Infinity;
  private rays = 0;

  constructor(geometry?: AcousticGeometry) {
    this.geometry = geometry;
  }

  setMap(name: string, entityOverlay?: string): void {
    this.worker?.terminate();
    this.worker = undefined;
    this.geometry = undefined;
    this.budgetStart = -Infinity;
    if (!name || typeof Worker === 'undefined') return;
    try {
      const worker = new Worker(new URL('./acousticWorker.ts', import.meta.url), { type: 'module' });
      this.worker = worker;
      const finish = (data: AcousticGeometry | null) => {
        if (worker !== this.worker) return;
        worker.terminate();
        this.worker = undefined;
        if (data) this.geometry = restoreGeometry(data);
      };
      worker.onmessage = (ev: MessageEvent<AcousticGeometry | null>) => finish(ev.data);
      worker.onerror = () => finish(null);
      worker.onmessageerror = () => finish(null);
      worker.postMessage(entityOverlay === undefined ? name : { name, entityOverlay });
    } catch {
      this.worker?.terminate();
      this.worker = undefined;
    }
  }

  surface(x: number, y: number, z: number): SplatSurface | undefined {
    return this.geometry?.surfaces.lookup(x * UNITS, -z * UNITS, y * UNITS);
  }

  clearFlight(x: number, y: number, z: number, endX: number, endY: number, endZ: number): boolean {
    if (!this.geometry || (x === endX && y === endY && z === endZ)) return true;
    if (this.rays >= MAX_RAYS) return false;
    setPoint(this.probe, x * UNITS, -z * UNITS, y * UNITS);
    setPoint(this.source, endX * UNITS, -endZ * UNITS, endY * UNITS);
    return !this.ray(this.probe, this.source);
  }

  private ray(from: Vec3, to: Vec3): boolean {
    this.rays++;
    const hit = this.geometry!.collider.traceRayInto(from, to, MASK_SHOT, this.trace);
    return hit.hit || hit.startsolid;
  }

  /** Called on sound emission only. Distant volleys shed reflection probes
   * first. No worker messages, ray casts, or per-voice loops in updateListener. */
  sample(lx: number, ly: number, lz: number, x: number, y: number, z: number,
         meters: number, reflect: boolean, now: number): AcousticPath {
    const out = this.path;
    out.gain = 1;
    out.cutoff = Infinity;
    out.delay = meters / SOUND_SPEED;
    out.blocked = false;
    out.reflection.gain = 0;
    if (!this.geometry) return out;

    if (now - this.budgetStart >= 8) {
      this.budgetStart = now;
      this.rays = 0;
    }
    if (this.rays >= MAX_RAYS) return out;
    setPoint(this.listener, lx * UNITS, -lz * UNITS, ly * UNITS);
    setPoint(this.source, x * UNITS, -z * UNITS, y * UNITS);
    if (meters > 0.15 && this.ray(this.listener, this.source)) {
      // The wall a splat sits on isn't an obstruction. Allow for the BSP
      // trace epsilon and small errors from snapshot quantization.
      if (this.trace.startsolid || (1 - this.trace.fraction) * meters > 0.035) {
        this.obstruction(meters);
        return out;
      }
    }
    if (reflect && meters < 26 && this.rays <= DETAIL_RAYS - 7) this.firstReturn(meters);
    return out;
  }

  private obstruction(meters: number): void {
    const out = this.path;
    out.blocked = true;
    if ((this.trace.contents & CONTENTS_WINDOW) !== 0) {
      out.gain = 0.68;
      out.cutoff = 4300;
      return;
    }
    out.gain = 0.29;
    out.cutoff = 1150;
    if (this.rays > DETAIL_RAYS - 6 || this.trace.startsolid) return;

    // Probe around the two edges and above low bunker cover. Keep the
    // direct bearing intact, only leak highs on a clear two-leg path.
    const a = this.listener;
    const b = this.source;
    const px = this.trace.endpos[0], py = this.trace.endpos[1], pz = this.trace.endpos[2];
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const scale = 1.2 * UNITS / Math.max(1, Math.sqrt(dx * dx + dy * dy));
    for (let i = -1; i <= 1; i++) {
      const x = px - i * dy * scale;
      const y = py + i * dx * scale;
      const z = pz + (i === 0 ? UNITS : 0);
      setPoint(this.probe, x, y, z);
      if (this.ray(a, this.probe) || this.ray(this.probe, b)) continue;
      const detour = (length(x - a[0], y - a[1], z - a[2]) + length(x - b[0], y - b[1], z - b[2])) / UNITS;
      out.delay = Math.max(meters, detour) / SOUND_SPEED;
      out.gain = 0.55;
      out.cutoff = 2900;
      return;
    }
  }

  private firstReturn(meters: number): void {
    const a = this.listener, b = this.source;
    const t = this.trace;
    const ret = this.path.reflection;
    let best = Infinity;
    let nx = 0, ny = 0, nz = 0, plane = 0;

    // Find a nearby wall or ceiling with both endpoints on its front side.
    // Skip the ground and sky, and avoid sub-4ms comb-filtering copies.
    for (let i = 0; i < AXES.length; i += 3) {
      const range = 11 * UNITS;
      setPoint(this.probe, a[0] + AXES[i] * range, a[1] + AXES[i + 1] * range, a[2] + AXES[i + 2] * range);
      if (!this.ray(a, this.probe) || t.startsolid || (t.surfaceFlags & SURF_SKY)) continue;
      const n = t.planeNormal;
      const h = t.endpos;
      const d = n[0] * h[0] + n[1] * h[1] + n[2] * h[2];
      const fromSource = n[0] * b[0] + n[1] * b[1] + n[2] * b[2] - d;
      if (fromSource < 2) continue;
      const imageDistance = length(b[0] - a[0] - 2 * fromSource * n[0],
        b[1] - a[1] - 2 * fromSource * n[1], b[2] - a[2] - 2 * fromSource * n[2]) / UNITS;
      if (imageDistance < meters + 1.4 || imageDistance >= best || imageDistance > meters + 24) continue;
      best = imageDistance;
      nx = n[0]; ny = n[1]; nz = n[2]; plane = d;
    }
    if (!Number.isFinite(best)) return;

    // Mirror the emitter, intersect the image ray with the candidate plane,
    // then verify the finite face and both legs (no echoes across doorways).
    const da = nx * a[0] + ny * a[1] + nz * a[2] - plane;
    const db = nx * b[0] + ny * b[1] + nz * b[2] - plane;
    const f = da / (da + db);
    const x = a[0] + f * (b[0] - 2 * db * nx - a[0]);
    const y = a[1] + f * (b[1] - 2 * db * ny - a[1]);
    const z = a[2] + f * (b[2] - 2 * db * nz - a[2]);
    setPoint(this.probe, x - nx, y - ny, z - nz);
    if (!this.ray(a, this.probe) || t.startsolid || (t.surfaceFlags & SURF_SKY) ||
        nx * t.planeNormal[0] + ny * t.planeNormal[1] + nz * t.planeNormal[2] < 0.995 ||
        Math.abs(nx * t.endpos[0] + ny * t.endpos[1] + nz * t.endpos[2] - plane) > 0.25) return;
    setPoint(this.probe, x + nx, y + ny, z + nz);
    if (meters > 0 && this.ray(b, this.probe)) return;

    const surface = this.geometry!.surfaces.lookup(x, y, z, nx, ny, nz);
    const soft = surface === 'dirt' || surface === 'grass';
    const wood = surface === 'wood_plank' || surface === 'wood_solid';
    ret.x = x / UNITS;
    ret.y = z / UNITS;
    ret.z = -y / UNITS;
    ret.delay = best / SOUND_SPEED;
    ret.gain = (soft ? 0.05 : wood ? 0.105 : 0.16) * Math.max(3.5, meters) / Math.max(3.5, best);
    ret.cutoff = soft ? 1700 : wood ? 3500 : 5800;
  }
}
