import { SURF_NODRAW, SURF_SKY, type BspFace } from '@dp3/bsp';
import { splatSurfaceForTexture, type SplatSurface } from './soundBank.js';

const CELL = 128; // Q2 units
const TOLERANCE = 0.25;
const EDGE_EPSILON = 0.002;
const MAX_CELLS_PER_FACE = 256;
const MAX_CANDIDATES = 512;
const MATERIALS: readonly SplatSurface[] = [
  'default', 'barrel', 'brick', 'dirt', 'grass', 'metal_thick', 'metal_thin', 'wood_plank', 'wood_solid',
];

// Cell collisions only add candidates. The polygon and plane tests remain exact.
function cellKey(x: number, y: number, z: number): number {
  return ((x & 1023) << 20) | ((y & 1023) << 10) | (z & 1023);
}

/**
 * A worker builds this once per map. Only packed arrays cross the thread
 * boundary. Faces are convex, so each edge defines one inward half-space.
 */
export class SurfaceIndex {
  private readonly planes: Float64Array;
  private readonly edges: Float64Array;
  private readonly edgeStart: Uint32Array;
  private readonly materials: Uint8Array;
  private readonly keys: Uint32Array;
  private readonly offsets: Uint32Array;
  private readonly candidates: Uint32Array;
  private readonly large: Uint32Array;

  static restore(data: SurfaceIndex): SurfaceIndex {
    return Object.setPrototypeOf(data, SurfaceIndex.prototype);
  }

  constructor(faces: readonly BspFace[]) {
    const grid = new Map<number, number[]>();
    const large: number[] = [];
    const planes = this.planes = new Float64Array(faces.length * 4);
    const edges = this.edges = new Float64Array(faces.reduce((count, f) => count + f.vertices.length, 0) * 4);
    this.edgeStart = new Uint32Array(faces.length + 1);
    this.materials = new Uint8Array(faces.length);
    let edge = 0;
    let refs = 0;

    for (let i = 0; i < faces.length; i++) {
      const { vertices, normal, surfaceFlags, texture } = faces[i];
      this.edgeStart[i] = edge;
      if (vertices.length < 3 || (surfaceFlags & (SURF_SKY | SURF_NODRAW))) continue;
      const len = Math.hypot(normal[0], normal[1], normal[2]);
      if (!Number.isFinite(len) || len < 1e-8) continue;
      const nx = normal[0] / len, ny = normal[1] / len, nz = normal[2] / len;
      let x0 = Infinity, y0 = Infinity, z0 = Infinity;
      let x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
      let cx = 0, cy = 0, cz = 0;
      for (const [x, y, z] of vertices) {
        x0 = Math.min(x0, x); y0 = Math.min(y0, y); z0 = Math.min(z0, z);
        x1 = Math.max(x1, x); y1 = Math.max(y1, y); z1 = Math.max(z1, z);
        cx += x; cy += y; cz += z;
      }
      cx /= vertices.length; cy /= vertices.length; cz /= vertices.length;
      if (!Number.isFinite(cx + cy + cz)) continue;

      // Pick the inward sign using the centroid, independently of BSP winding.
      let width = 0;
      for (let j = 0; j < vertices.length; j++) {
        const a = vertices[j], b = vertices[(j + 1) % vertices.length];
        const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
        const ex = ny * dz - nz * dy, ey = nz * dx - nx * dz, ez = nx * dy - ny * dx;
        const size = Math.sqrt(ex * ex + ey * ey + ez * ez);
        if (size < 1e-8) continue;
        const side = (cx - a[0]) * ex + (cy - a[1]) * ey + (cz - a[2]) * ez;
        const scale = (side < 0 ? -1 : 1) / size;
        width = Math.max(width, Math.abs(side) / size);
        edges[edge++] = ex * scale;
        edges[edge++] = ey * scale;
        edges[edge++] = ez * scale;
        edges[edge++] = (ex * a[0] + ey * a[1] + ez * a[2]) * scale;
      }
      if (edge - this.edgeStart[i] < 12 || !(width > 1e-8)) continue;
      planes[i * 4] = nx;
      planes[i * 4 + 1] = ny;
      planes[i * 4 + 2] = nz;
      planes[i * 4 + 3] = nx * cx + ny * cy + nz * cz;
      this.materials[i] = MATERIALS.indexOf(splatSurfaceForTexture(texture, surfaceFlags));

      // Expand across cell seams for quantized/off-plane network impacts.
      x0 = Math.floor((x0 - TOLERANCE) / CELL); x1 = Math.floor((x1 + TOLERANCE) / CELL);
      y0 = Math.floor((y0 - TOLERANCE) / CELL); y1 = Math.floor((y1 + TOLERANCE) / CELL);
      z0 = Math.floor((z0 - TOLERANCE) / CELL); z1 = Math.floor((z1 + TOLERANCE) / CELL);
      const count = (x1 - x0 + 1) * (y1 - y0 + 1) * (z1 - z0 + 1);
      // Huge polygons cost one entry, never an unbounded 3D rasterization.
      if (count > MAX_CELLS_PER_FACE || refs + count > 1_048_576 ||
          !Number.isSafeInteger(x1) || !Number.isSafeInteger(y1) || !Number.isSafeInteger(z1)) {
        if (large.length <= MAX_CANDIDATES) large.push(i);
        continue;
      }
      for (let x = x0; x <= x1; x++) {
        for (let y = y0; y <= y1; y++) {
          for (let z = z0; z <= z1; z++) {
            const key = cellKey(x, y, z);
            let bucket = grid.get(key);
            if (!bucket) grid.set(key, bucket = []);
            if (bucket.length <= MAX_CANDIDATES) {
              bucket.push(i);
              refs++;
            }
          }
        }
      }
    }
    this.edgeStart[faces.length] = edge;
    this.large = Uint32Array.from(large);
    this.keys = Uint32Array.from(grid.keys()).sort();
    this.offsets = new Uint32Array(this.keys.length + 1);
    this.candidates = new Uint32Array(refs);
    for (let i = 0; i < this.keys.length; i++) {
      const bucket = grid.get(this.keys[i])!;
      this.candidates.set(bucket, this.offsets[i]);
      this.offsets[i + 1] = this.offsets[i] + bucket.length;
    }
  }

  lookup(x: number, y: number, z: number, nx = 0, ny = 0, nz = 0): SplatSurface {
    const n2 = nx * nx + ny * ny + nz * nz;
    if (!Number.isFinite(x + y + z + n2)) return 'default';
    const alignment = Math.sqrt(n2) * 0.99;
    const key = cellKey(Math.floor(x / CELL), Math.floor(y / CELL), Math.floor(z / CELL));
    let lo = 0, hi = this.keys.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.keys[mid] < key) lo = mid + 1;
      else hi = mid;
    }
    const first = this.offsets[lo];
    const end = this.keys[lo] === key ? this.offsets[lo + 1] : first;
    // An overflowed bucket is ambiguous. Never return a partial search result.
    if (end - first + this.large.length > MAX_CANDIDATES) return 'default';
    let nearest = Infinity, competing = Infinity;
    let material = 0;
    const p = this.planes, e = this.edges;
    for (let pass = 0; pass < 2; pass++) {
      const ids = pass ? this.large : this.candidates;
      const stop = pass ? ids.length : end;
      candidate: for (let j = pass ? 0 : first; j < stop; j++) {
        const id = ids[j], k = id * 4;
        if (nx * p[k] + ny * p[k + 1] + nz * p[k + 2] < alignment) continue;
        const d = Math.abs(x * p[k] + y * p[k + 1] + z * p[k + 2] - p[k + 3]);
        if (d > TOLERANCE || d > nearest + EDGE_EPSILON) continue;
        for (let a = this.edgeStart[id]; a < this.edgeStart[id + 1]; a += 4) {
          if (x * e[a] + y * e[a + 1] + z * e[a + 2] < e[a + 3] - EDGE_EPSILON) continue candidate;
        }
        if (d < nearest) {
          if (material !== this.materials[id]) competing = nearest;
          material = this.materials[id];
          nearest = d;
        } else if (material !== this.materials[id]) {
          competing = Math.min(competing, d);
        }
      }
    }
    return competing <= nearest + EDGE_EPSILON ? 'default' : MATERIALS[material];
  }
}
