import {
  BspMapData,
  CONTENTS_SOLID,
  MASK_PLAYERSOLID,
  MASK_SHOT,
  TraceResult,
  Vec3,
} from './types.js';

const DIST_EPSILON = 0.03125; // Quake 2 exact brush trace epsilon
const GRID_CELL = 192; // Tighter 2D uniform spatial grid cell (Q2 units)

export function createTraceResult(): TraceResult {
  return {
    fraction: 1,
    endpos: [0, 0, 0],
    planeNormal: [0, 0, 1],
    surfaceFlags: 0,
    contents: 0,
    startsolid: false,
    allsolid: false,
    hit: false,
  };
}

/**
 * Structure-of-Arrays (SoA) Packed Flat-TypedArray BSP Collider.
 *
 * Eliminates all per-trace string keys, Map lookups, pointer chasing, and heap
 * allocations:
 *  - Brush AABBs stored contiguously in Float32Array (6 floats/brush)
 *  - Brush side planes packed contiguously in Float32Array (4 floats/side: nx,ny,nz,dist)
 *  - 2D uniform spatial grid stored in integer CSR arrays (cellStart + cellBrushes)
 *  - Mutable `traceBoxInto` / `traceRayInto` execute with ZERO heap allocations!
 */
export class BspCollider {
  private readonly numBrushes: number;
  // Packed [minX, minY, minZ, maxX, maxY, maxZ] * numBrushes
  private readonly brushBounds: Float32Array;
  private readonly brushContents: Int32Array;
  private readonly brushSideStart: Int32Array;
  private readonly brushSideEnd: Int32Array;

  // Packed [nx, ny, nz, dist] * totalSides (sequential L1 cache streaming!)
  private readonly sidePlanes: Float32Array;
  private readonly sideSurfFlags: Int32Array;

  // Dense 2D CSR spatial grid (zero string keys, zero Map hashes!)
  private readonly gridMinX: number;
  private readonly gridMinY: number;
  private readonly gridW: number;
  private readonly gridH: number;
  private readonly cellStart: Int32Array;
  private readonly cellBrushes: Int32Array;

  private readonly seenStamp: Int32Array;
  private stamp = 0;

  constructor(map: BspMapData) {
    const brushes = map.brushes;
    this.numBrushes = brushes.length;
    this.brushBounds = new Float32Array(this.numBrushes * 6);
    this.brushContents = new Int32Array(this.numBrushes);
    this.brushSideStart = new Int32Array(this.numBrushes);
    this.brushSideEnd = new Int32Array(this.numBrushes);
    this.seenStamp = new Int32Array(this.numBrushes);

    let totalSides = 0;
    let gMinX = Infinity;
    let gMinY = Infinity;
    let gMaxX = -Infinity;
    let gMaxY = -Infinity;

    for (let i = 0; i < this.numBrushes; i++) {
      const b = brushes[i];
      totalSides += b.sides.length;
      const o = i * 6;
      this.brushBounds[o] = b.mins[0];
      this.brushBounds[o + 1] = b.mins[1];
      this.brushBounds[o + 2] = b.mins[2];
      this.brushBounds[o + 3] = b.maxs[0];
      this.brushBounds[o + 4] = b.maxs[1];
      this.brushBounds[o + 5] = b.maxs[2];
      this.brushContents[i] = b.contents;

      const cMinX = Math.floor(b.mins[0] / GRID_CELL);
      const cMaxX = Math.floor(b.maxs[0] / GRID_CELL);
      const cMinY = Math.floor(b.mins[1] / GRID_CELL);
      const cMaxY = Math.floor(b.maxs[1] / GRID_CELL);
      if (cMinX < gMinX) gMinX = cMinX;
      if (cMaxX > gMaxX) gMaxX = cMaxX;
      if (cMinY < gMinY) gMinY = cMinY;
      if (cMaxY > gMaxY) gMaxY = cMaxY;
    }

    this.sidePlanes = new Float32Array(totalSides * 4);
    this.sideSurfFlags = new Int32Array(totalSides);

    let sideCursor = 0;
    for (let i = 0; i < this.numBrushes; i++) {
      const b = brushes[i];
      this.brushSideStart[i] = sideCursor;
      for (let s = 0; s < b.sides.length; s++) {
        const side = b.sides[s];
        const po = sideCursor * 4;
        this.sidePlanes[po] = side.plane.normal[0];
        this.sidePlanes[po + 1] = side.plane.normal[1];
        this.sidePlanes[po + 2] = side.plane.normal[2];
        this.sidePlanes[po + 3] = side.plane.dist;
        this.sideSurfFlags[sideCursor] = side.surfaceFlags;
        sideCursor++;
      }
      this.brushSideEnd[i] = sideCursor;
    }

    if (this.numBrushes === 0 || !Number.isFinite(gMinX)) {
      this.gridMinX = 0;
      this.gridMinY = 0;
      this.gridW = 1;
      this.gridH = 1;
      this.cellStart = new Int32Array(2);
      this.cellBrushes = new Int32Array(0);
      return;
    }

    // Clamp pathological sky/infinity brush spans to map world bounds + margin
    const boundMinGX = Math.floor((map.bounds.mins[0] - 512) / GRID_CELL);
    const boundMaxGX = Math.floor((map.bounds.maxs[0] + 512) / GRID_CELL);
    const boundMinGY = Math.floor((map.bounds.mins[1] - 512) / GRID_CELL);
    const boundMaxGY = Math.floor((map.bounds.maxs[1] + 512) / GRID_CELL);

    this.gridMinX = Math.max(gMinX, boundMinGX);
    this.gridMinY = Math.max(gMinY, boundMinGY);
    const clampedMaxX = Math.min(gMaxX, boundMaxGX);
    const clampedMaxY = Math.min(gMaxY, boundMaxGY);
    this.gridW = Math.max(1, clampedMaxX - this.gridMinX + 1);
    this.gridH = Math.max(1, clampedMaxY - this.gridMinY + 1);

    const numCells = this.gridW * this.gridH;
    const cellCounts = new Int32Array(numCells);

    // Pass 1: count brushes per cell
    for (let i = 0; i < this.numBrushes; i++) {
      const o = i * 6;
      const minGX = Math.max(0, Math.floor(this.brushBounds[o] / GRID_CELL) - this.gridMinX);
      const maxGX = Math.min(this.gridW - 1, Math.floor(this.brushBounds[o + 3] / GRID_CELL) - this.gridMinX);
      const minGY = Math.max(0, Math.floor(this.brushBounds[o + 1] / GRID_CELL) - this.gridMinY);
      const maxGY = Math.min(this.gridH - 1, Math.floor(this.brushBounds[o + 4] / GRID_CELL) - this.gridMinY);
      if (minGX > maxGX || minGY > maxGY) continue;
      for (let gy = minGY; gy <= maxGY; gy++) {
        const rowOff = gy * this.gridW;
        for (let gx = minGX; gx <= maxGX; gx++) {
          cellCounts[rowOff + gx]++;
        }
      }
    }

    // Prefix sum -> CSR cellStart
    this.cellStart = new Int32Array(numCells + 1);
    let totalEntries = 0;
    for (let c = 0; c < numCells; c++) {
      this.cellStart[c] = totalEntries;
      totalEntries += cellCounts[c];
    }
    this.cellStart[numCells] = totalEntries;

    // Pass 2: scatter dense brush indices into CSR cellBrushes
    this.cellBrushes = new Int32Array(totalEntries);
    const writePtr = new Int32Array(this.cellStart.subarray(0, numCells));
    for (let i = 0; i < this.numBrushes; i++) {
      const o = i * 6;
      const minGX = Math.max(0, Math.floor(this.brushBounds[o] / GRID_CELL) - this.gridMinX);
      const maxGX = Math.min(this.gridW - 1, Math.floor(this.brushBounds[o + 3] / GRID_CELL) - this.gridMinX);
      const minGY = Math.max(0, Math.floor(this.brushBounds[o + 1] / GRID_CELL) - this.gridMinY);
      const maxGY = Math.min(this.gridH - 1, Math.floor(this.brushBounds[o + 4] / GRID_CELL) - this.gridMinY);
      if (minGX > maxGX || minGY > maxGY) continue;
      for (let gy = minGY; gy <= maxGY; gy++) {
        const rowOff = gy * this.gridW;
        for (let gx = minGX; gx <= maxGX; gx++) {
          const ci = rowOff + gx;
          this.cellBrushes[writePtr[ci]++] = i;
        }
      }
    }
  }

  traceRay(start: Vec3, end: Vec3, contentMask: number = MASK_SHOT): TraceResult {
    return this.traceRayInto(start, end, contentMask, createTraceResult());
  }

  traceBox(
    mins: Vec3,
    maxs: Vec3,
    start: Vec3,
    end: Vec3,
    contentMask: number = MASK_PLAYERSOLID,
  ): TraceResult {
    return this.traceBoxInto(mins, maxs, start, end, contentMask, createTraceResult());
  }

  /**
   * Zero-allocation ray trace (specialized inner loop skipping AABB plane offset math).
   */
  traceRayInto(
    start: Vec3,
    end: Vec3,
    contentMask: number,
    out: TraceResult,
  ): TraceResult {
    return this.traceRayInternal(start, end, contentMask, out, false);
  }

  // An obstruction is final for visibility, even if a later brush is closer.
  // Keep the partial result private so full traces always resolve the nearest hit.
  private readonly visibilityTrace = createTraceResult();

  rayBlocked(start: Vec3, end: Vec3, contentMask: number = MASK_SHOT): boolean {
    return this.traceRayInternal(start, end, contentMask, this.visibilityTrace, true).hit;
  }

  private traceRayInternal(
    start: Vec3,
    end: Vec3,
    contentMask: number,
    out: TraceResult,
    anyHit: boolean,
  ): TraceResult {
    const sx = start[0];
    const sy = start[1];
    const sz = start[2];
    const ex = end[0];
    const ey = end[1];
    const ez = end[2];

    out.fraction = 1;
    out.endpos[0] = ex;
    out.endpos[1] = ey;
    out.endpos[2] = ez;
    out.planeNormal[0] = 0;
    out.planeNormal[1] = 0;
    out.planeNormal[2] = 1;
    out.surfaceFlags = 0;
    out.contents = 0;
    out.startsolid = false;
    out.allsolid = false;
    out.hit = false;

    const sweepMinX = (sx < ex ? sx : ex) - 2;
    const sweepMaxX = (sx > ex ? sx : ex) + 2;
    const sweepMinY = (sy < ey ? sy : ey) - 2;
    const sweepMaxY = (sy > ey ? sy : ey) + 2;
    const sweepMinZ = (sz < ez ? sz : ez) - 2;
    const sweepMaxZ = (sz > ez ? sz : ez) + 2;

    const minGX = Math.max(0, Math.floor(sweepMinX / GRID_CELL) - this.gridMinX);
    const maxGX = Math.min(this.gridW - 1, Math.floor(sweepMaxX / GRID_CELL) - this.gridMinX);
    const minGY = Math.max(0, Math.floor(sweepMinY / GRID_CELL) - this.gridMinY);
    const maxGY = Math.min(this.gridH - 1, Math.floor(sweepMaxY / GRID_CELL) - this.gridMinY);
    if (minGX > maxGX || minGY > maxGY) return out;

    let curStamp = ++this.stamp;
    if (curStamp === 0x7fffffff) {
      this.seenStamp.fill(0);
      curStamp = this.stamp = 1;
    }

    const bounds = this.brushBounds;
    const contentsArr = this.brushContents;
    const sideStartArr = this.brushSideStart;
    const sideEndArr = this.brushSideEnd;
    const planes = this.sidePlanes;
    const surfFlagsArr = this.sideSurfFlags;
    const cellStart = this.cellStart;
    const cellBrushes = this.cellBrushes;
    const seen = this.seenStamp;
    const gridW = this.gridW;

    for (let gy = minGY; gy <= maxGY; gy++) {
      const rowOff = gy * gridW;
      for (let gx = minGX; gx <= maxGX; gx++) {
        const ci = rowOff + gx;
        const kEnd = cellStart[ci + 1];
        for (let k = cellStart[ci]; k < kEnd; k++) {
          const bIdx = cellBrushes[k];
          if (seen[bIdx] === curStamp) continue;
          seen[bIdx] = curStamp;

          const bContents = contentsArr[bIdx];
          if ((bContents & contentMask) === 0) continue;

          const bo = bIdx * 6;
          if (
            bounds[bo + 3] < sweepMinX ||
            bounds[bo] > sweepMaxX ||
            bounds[bo + 4] < sweepMinY ||
            bounds[bo + 1] > sweepMaxY ||
            bounds[bo + 5] < sweepMinZ ||
            bounds[bo + 2] > sweepMaxZ
          ) {
            continue;
          }

          // Inline zero-alloc ray-vs-convex-brush test
          let enterFrac = -1;
          let leaveFrac = 1;
          let clipNX = 0;
          let clipNY = 0;
          let clipNZ = 1;
          let clipSurf = 0;
          let hasClip = false;
          let getout = false;
          let startout = false;
          let missed = false;

          const sEnd = sideEndArr[bIdx];
          for (let s = sideStartArr[bIdx]; s < sEnd; s++) {
            const po = s * 4;
            const nx = planes[po];
            const ny = planes[po + 1];
            const nz = planes[po + 2];
            const dist = planes[po + 3];

            const d1 = sx * nx + sy * ny + sz * nz - dist;
            const d2 = ex * nx + ey * ny + ez * nz - dist;

            if (d2 > 0) getout = true;
            if (d1 > 0) startout = true;

            if (d1 > 0 && d2 >= d1) {
              missed = true;
              break;
            }
            if (d1 <= 0 && d2 <= 0) continue;

            if (d1 > d2) {
              const f = (d1 - DIST_EPSILON) / (d1 - d2);
              if (f > enterFrac) {
                enterFrac = f;
                clipNX = nx;
                clipNY = ny;
                clipNZ = nz;
                clipSurf = surfFlagsArr[s];
                hasClip = true;
              }
            } else {
              const f = (d1 + DIST_EPSILON) / (d1 - d2);
              if (f < leaveFrac) leaveFrac = f;
            }
          }

          if (missed) continue;

          if (!startout) {
            if (anyHit) {
              out.hit = true;
              return out;
            }
            out.startsolid = true;
            if (!getout) {
              out.allsolid = true;
              out.fraction = 0;
              out.contents = bContents;
            }
            continue;
          }

          if (enterFrac < leaveFrac && enterFrac > -1 && enterFrac < out.fraction) {
            if (anyHit) {
              out.hit = true;
              return out;
            }
            out.fraction = enterFrac < 0 ? 0 : enterFrac;
            if (hasClip) {
              out.planeNormal[0] = clipNX;
              out.planeNormal[1] = clipNY;
              out.planeNormal[2] = clipNZ;
            }
            out.surfaceFlags = clipSurf;
            out.contents = bContents;
          }
        }
      }
    }

    if (out.fraction < 1) {
      out.hit = true;
      out.endpos[0] = sx + (ex - sx) * out.fraction;
      out.endpos[1] = sy + (ey - sy) * out.fraction;
      out.endpos[2] = sz + (ez - sz) * out.fraction;
    } else if (out.startsolid) {
      out.hit = true;
      out.endpos[0] = sx;
      out.endpos[1] = sy;
      out.endpos[2] = sz;
    }
    return out;
  }

  /**
   * Zero-allocation swept AABB trace (exact Quake 2 / DP2 CM_ClipBoxToBrush parity).
   */
  traceBoxInto(
    mins: Vec3,
    maxs: Vec3,
    start: Vec3,
    end: Vec3,
    contentMask: number,
    out: TraceResult,
  ): TraceResult {
    const sx = start[0];
    const sy = start[1];
    const sz = start[2];
    const ex = end[0];
    const ey = end[1];
    const ez = end[2];
    const minX = mins[0];
    const minY = mins[1];
    const minZ = mins[2];
    const maxX = maxs[0];
    const maxY = maxs[1];
    const maxZ = maxs[2];

    out.fraction = 1;
    out.endpos[0] = ex;
    out.endpos[1] = ey;
    out.endpos[2] = ez;
    out.planeNormal[0] = 0;
    out.planeNormal[1] = 0;
    out.planeNormal[2] = 1;
    out.surfaceFlags = 0;
    out.contents = 0;
    out.startsolid = false;
    out.allsolid = false;
    out.hit = false;

    const sweepMinX = (sx < ex ? sx : ex) + minX - 2;
    const sweepMaxX = (sx > ex ? sx : ex) + maxX + 2;
    const sweepMinY = (sy < ey ? sy : ey) + minY - 2;
    const sweepMaxY = (sy > ey ? sy : ey) + maxY + 2;
    const sweepMinZ = (sz < ez ? sz : ez) + minZ - 2;
    const sweepMaxZ = (sz > ez ? sz : ez) + maxZ + 2;

    const minGX = Math.max(0, Math.floor(sweepMinX / GRID_CELL) - this.gridMinX);
    const maxGX = Math.min(this.gridW - 1, Math.floor(sweepMaxX / GRID_CELL) - this.gridMinX);
    const minGY = Math.max(0, Math.floor(sweepMinY / GRID_CELL) - this.gridMinY);
    const maxGY = Math.min(this.gridH - 1, Math.floor(sweepMaxY / GRID_CELL) - this.gridMinY);
    if (minGX > maxGX || minGY > maxGY) return out;

    let curStamp = ++this.stamp;
    if (curStamp === 0x7fffffff) {
      this.seenStamp.fill(0);
      curStamp = this.stamp = 1;
    }

    const bounds = this.brushBounds;
    const contentsArr = this.brushContents;
    const sideStartArr = this.brushSideStart;
    const sideEndArr = this.brushSideEnd;
    const planes = this.sidePlanes;
    const surfFlagsArr = this.sideSurfFlags;
    const cellStart = this.cellStart;
    const cellBrushes = this.cellBrushes;
    const seen = this.seenStamp;
    const gridW = this.gridW;

    for (let gy = minGY; gy <= maxGY; gy++) {
      const rowOff = gy * gridW;
      for (let gx = minGX; gx <= maxGX; gx++) {
        const ci = rowOff + gx;
        const kEnd = cellStart[ci + 1];
        for (let k = cellStart[ci]; k < kEnd; k++) {
          const bIdx = cellBrushes[k];
          if (seen[bIdx] === curStamp) continue;
          seen[bIdx] = curStamp;

          const bContents = contentsArr[bIdx];
          if ((bContents & contentMask) === 0) continue;

          const bo = bIdx * 6;
          if (
            bounds[bo + 3] < sweepMinX ||
            bounds[bo] > sweepMaxX ||
            bounds[bo + 4] < sweepMinY ||
            bounds[bo + 1] > sweepMaxY ||
            bounds[bo + 5] < sweepMinZ ||
            bounds[bo + 2] > sweepMaxZ
          ) {
            continue;
          }

          let enterFrac = -1;
          let leaveFrac = 1;
          let clipNX = 0;
          let clipNY = 0;
          let clipNZ = 1;
          let clipSurf = 0;
          let hasClip = false;
          let getout = false;
          let startout = false;
          let missed = false;

          const sEnd = sideEndArr[bIdx];
          for (let s = sideStartArr[bIdx]; s < sEnd; s++) {
            const po = s * 4;
            const nx = planes[po];
            const ny = planes[po + 1];
            const nz = planes[po + 2];
            const ofsX = nx < 0 ? maxX : minX;
            const ofsY = ny < 0 ? maxY : minY;
            const ofsZ = nz < 0 ? maxZ : minZ;
            const dist = planes[po + 3] - (ofsX * nx + ofsY * ny + ofsZ * nz);

            const d1 = sx * nx + sy * ny + sz * nz - dist;
            const d2 = ex * nx + ey * ny + ez * nz - dist;

            if (d2 > 0) getout = true;
            if (d1 > 0) startout = true;

            if (d1 > 0 && d2 >= d1) {
              missed = true;
              break;
            }
            if (d1 <= 0 && d2 <= 0) continue;

            if (d1 > d2) {
              const f = (d1 - DIST_EPSILON) / (d1 - d2);
              if (f > enterFrac) {
                enterFrac = f;
                clipNX = nx;
                clipNY = ny;
                clipNZ = nz;
                clipSurf = surfFlagsArr[s];
                hasClip = true;
              }
            } else {
              const f = (d1 + DIST_EPSILON) / (d1 - d2);
              if (f < leaveFrac) leaveFrac = f;
            }
          }

          if (missed) continue;

          if (!startout) {
            out.startsolid = true;
            if (!getout) {
              out.allsolid = true;
              out.fraction = 0;
              out.contents = bContents;
            }
            continue;
          }

          if (enterFrac < leaveFrac && enterFrac > -1 && enterFrac < out.fraction) {
            out.fraction = enterFrac < 0 ? 0 : enterFrac;
            if (hasClip) {
              out.planeNormal[0] = clipNX;
              out.planeNormal[1] = clipNY;
              out.planeNormal[2] = clipNZ;
            }
            out.surfaceFlags = clipSurf;
            out.contents = bContents;
          }
        }
      }
    }

    if (out.fraction < 1) {
      out.hit = true;
      out.endpos[0] = sx + (ex - sx) * out.fraction;
      out.endpos[1] = sy + (ey - sy) * out.fraction;
      out.endpos[2] = sz + (ez - sz) * out.fraction;
    } else if (out.startsolid) {
      out.hit = true;
      out.endpos[0] = sx;
      out.endpos[1] = sy;
      out.endpos[2] = sz;
    }
    return out;
  }

  pointContents(point: Vec3): number {
    const px = point[0];
    const py = point[1];
    const pz = point[2];
    const gx = Math.floor(px / GRID_CELL) - this.gridMinX;
    const gy = Math.floor(py / GRID_CELL) - this.gridMinY;
    if (gx < 0 || gx >= this.gridW || gy < 0 || gy >= this.gridH) return 0;

    const ci = gy * this.gridW + gx;
    const kEnd = this.cellStart[ci + 1];
    const bounds = this.brushBounds;
    const planes = this.sidePlanes;
    let contents = 0;

    for (let k = this.cellStart[ci]; k < kEnd; k++) {
      const bIdx = this.cellBrushes[k];
      const bo = bIdx * 6;
      if (
        px < bounds[bo] ||
        px > bounds[bo + 3] ||
        py < bounds[bo + 1] ||
        py > bounds[bo + 4] ||
        pz < bounds[bo + 2] ||
        pz > bounds[bo + 5]
      ) {
        continue;
      }
      let inside = true;
      const sEnd = this.brushSideEnd[bIdx];
      for (let s = this.brushSideStart[bIdx]; s < sEnd; s++) {
        const po = s * 4;
        if (px * planes[po] + py * planes[po + 1] + pz * planes[po + 2] - planes[po + 3] > 0) {
          inside = false;
          break;
        }
      }
      if (inside) contents |= this.brushContents[bIdx];
    }
    return contents;
  }

  isSolidAt(point: Vec3): boolean {
    return (this.pointContents(point) & CONTENTS_SOLID) !== 0;
  }
}
