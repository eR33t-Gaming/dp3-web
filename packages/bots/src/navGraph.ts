import {
  BspCollider,
  BspMapData,
  CONTENTS_LADDER,
  CONTENTS_WATER,
  MASK_PLAYERSOLID,
  MASK_SHOT,
  TeamId,
  Vec3,
  createTraceResult,
} from '@dp3/bsp';
import {
  PLAYER_DUCK_MAXS,
  PLAYER_MINS,
  PLAYER_STAND_MAXS,
} from '@dp3/sim';

// Zero-allocation module-level scratch structures (single-threaded synchronous build / tick)
const TR_A = createTraceResult();
const TR_B = createTraceResult();
const TR_C = createTraceResult();

const SCRATCH_P0: Vec3 = [0, 0, 0];
const SCRATCH_P1: Vec3 = [0, 0, 0];
const SCRATCH_P2: Vec3 = [0, 0, 0];
const SCRATCH_GOAL: Vec3 = [0, 0, 0];
const SCRATCH_PROBE: Vec3 = [0, 0, 0];

export const EDGE_JUMP = 1;
export const EDGE_CROUCH = 2;
export const EDGE_DROP = 4;
export const EDGE_LADDER = 8;
export const EDGE_WATER_EXIT = 16;

export const MAX_NAV_NODES = 2400;
export const MAX_PATH_LEN = 192;

const DEG2RAD = Math.PI / 180;
const Q2_GRAVITY = 800;
const WATER_PROBE_DEPTH = 256;
const WATER_EXIT_HEIGHT = 74;

const FLOOD_DIRS: readonly [number, number][] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [0.70710678, 0.70710678],
  [-0.70710678, 0.70710678],
  [0.70710678, -0.70710678],
  [-0.70710678, -0.70710678],
];

const SEED_OFFSETS: readonly [number, number, number][] = [
  [0, 0, 4],
  [0, 0, 18],
  [0, 0, 34],
  [26, 0, 8],
  [-26, 0, 8],
  [0, 26, 8],
  [0, -26, 8],
  [24, 24, 8],
  [-24, 24, 8],
  [24, -24, 8],
  [-24, -24, 8],
];

const COVER_RAY_DIRS: readonly [number, number][] = [
  [1, 0],
  [0.70710678, 0.70710678],
  [0, 1],
  [-0.70710678, 0.70710678],
  [-1, 0],
  [-0.70710678, -0.70710678],
  [0, -1],
  [0.70710678, -0.70710678],
];

const ALL_TEAMS: readonly TeamId[] = [1, 2, 3, 4];

// Share immutable navgraph & A* workspace across rooms on the same cached BspMapData
export const NAV_GRAPH_CACHE = new WeakMap<BspMapData, BspNavGraph>();

export interface NavNode {
  id: number;
  pos: Vec3;
  neighbors: number[];
}

interface RawEdge {
  to: number;
  cost: number;
  flags: number;
}

/**
 * Probes whether `(x, y, z)` (feet or waist) sits inside `CONTENTS_WATER` and, if so,
 * ascends to locate the top water surface Z (up to `maxAscent` units).
 * Returns `NaN` if the point is not in water. Zero allocations.
 */
export function probeWaterSurfaceZ(
  x: number,
  y: number,
  z: number,
  collider: BspCollider,
  maxAscent = WATER_PROBE_DEPTH,
): number {
  SCRATCH_PROBE[0] = x;
  SCRATCH_PROBE[1] = y;
  SCRATCH_PROBE[2] = z - 8;
  const cFeet = collider.pointContents(SCRATCH_PROBE);
  SCRATCH_PROBE[2] = z + 8;
  const cWaist = collider.pointContents(SCRATCH_PROBE);
  if (((cFeet | cWaist) & CONTENTS_WATER) === 0) {
    return Number.NaN;
  }

  let lastWaterZ = (cWaist & CONTENTS_WATER) !== 0 ? z + 8 : z - 8;
  for (let dz = 16; dz <= maxAscent; dz += 16) {
    SCRATCH_PROBE[2] = lastWaterZ + 16;
    if ((collider.pointContents(SCRATCH_PROBE) & CONTENTS_WATER) === 0) {
      // Refine top surface to 4u precision
      for (let fz = lastWaterZ + 4; fz < lastWaterZ + 16; fz += 4) {
        SCRATCH_PROBE[2] = fz;
        if ((collider.pointContents(SCRATCH_PROBE) & CONTENTS_WATER) !== 0) {
          lastWaterZ = fz;
        } else {
          break;
        }
      }
      return lastWaterZ;
    }
    lastWaterZ += 16;
  }
  return lastWaterZ;
}

/**
 * Physics-faithful Q2/DP2 water-moat swim-up & water-jump bank exit probe (`castle1`,
 * `pbcup_2fort5`, `midnight2`, `siegecastle`, `pbcup_renoir`).
 *
 * When starting in `CONTENTS_WATER`, traces vertically up through the water column to
 * `min(ceilingZ, waterSurfaceZ + 72)` (matching `PM_CheckWaterJump` vault headroom),
 * steps horizontally onto the bank `(toX, toY)`, and verifies a walkable landing floor
 * (`planeNormal[2] >= 0.7`, `landZ <= waterSurfaceZ + 74`).
 * Returns `EDGE_WATER_EXIT | EDGE_JUMP` (or `EDGE_WATER_EXIT` on gentle ramp exits), or `-1` if blocked.
 */
export function tryWaterExitStepInto(
  fx: number,
  fy: number,
  fz: number,
  toX: number,
  toY: number,
  collider: BspCollider,
  outPos: Vec3,
): number {
  const surfaceZ = probeWaterSurfaceZ(fx, fy, fz, collider);
  if (!Number.isFinite(surfaceZ)) return -1;

  // Lift up to waterSurfaceZ + 72 (matches real Q2/DP2 PM_CheckWaterJump vz=350 -> 76.5u apex!)
  const desiredTopZ = Math.max(fz + 45, surfaceZ + 72);
  for (let mode = 0; mode < 2; mode++) {
    const maxs = mode === 1 ? PLAYER_DUCK_MAXS : PLAYER_STAND_MAXS;
    SCRATCH_P0[0] = fx;
    SCRATCH_P0[1] = fy;
    SCRATCH_P0[2] = fz;
    SCRATCH_P1[0] = fx;
    SCRATCH_P1[1] = fy;
    SCRATCH_P1[2] = desiredTopZ;
    const upTr = collider.traceBoxInto(PLAYER_MINS, maxs, SCRATCH_P0, SCRATCH_P1, MASK_PLAYERSOLID, TR_A);
    if (upTr.allsolid) continue;
    const topZ = upTr.endpos[2];

    SCRATCH_P0[0] = fx;
    SCRATCH_P0[1] = fy;
    SCRATCH_P0[2] = topZ;
    SCRATCH_P1[0] = toX;
    SCRATCH_P1[1] = toY;
    SCRATCH_P1[2] = topZ;
    const across = collider.traceBoxInto(PLAYER_MINS, maxs, SCRATCH_P0, SCRATCH_P1, MASK_PLAYERSOLID, TR_B);
    if (across.fraction < 0.94 || across.startsolid) continue;

    SCRATCH_P0[0] = toX;
    SCRATCH_P0[1] = toY;
    SCRATCH_P0[2] = topZ;
    SCRATCH_P1[0] = toX;
    SCRATCH_P1[1] = toY;
    SCRATCH_P1[2] = Math.min(fz - 160, topZ - 320);
    const down = collider.traceBoxInto(PLAYER_MINS, maxs, SCRATCH_P0, SCRATCH_P1, MASK_PLAYERSOLID, TR_C);
    if (!down.hit || down.startsolid || down.planeNormal[2] < 0.7) continue;

    const landZ = down.endpos[2] + 2;
    if (landZ > surfaceZ + WATER_EXIT_HEIGHT) continue;

    outPos[0] = down.endpos[0];
    outPos[1] = down.endpos[1];
    outPos[2] = landZ;

    let flags = EDGE_WATER_EXIT;
    if (mode === 1) flags |= EDGE_CROUCH;
    if (landZ > fz + 18) flags |= EDGE_JUMP;
    return flags;
  }
  return -1;
}

// Slots 0..2 are the three walk modes, 3..4 the two ramp modes.
// Each direction from a node shares the same initial vertical clearance.
type LiftHeights = (number | null)[];

function probeLift(
  x: number, y: number, z: number, maxs: Vec3, lift: number,
  collider: BspCollider, heights: LiftHeights | undefined, slot: number,
): number | null {
  const cached = heights?.[slot];
  if (cached !== undefined) return cached;
  SCRATCH_P0[0] = SCRATCH_P1[0] = x;
  SCRATCH_P0[1] = SCRATCH_P1[1] = y;
  SCRATCH_P0[2] = z;
  SCRATCH_P1[2] = z + lift;
  const up = collider.traceBoxInto(PLAYER_MINS, maxs, SCRATCH_P0, SCRATCH_P1, MASK_PLAYERSOLID, TR_A);
  const topZ = up.allsolid ? null : up.endpos[2];
  if (heights) heights[slot] = topZ;
  return topZ;
}

/**
 * Multi-substep continuous DP2 ramp & stair probe (`<= 45°` walkable slopes and `<= 18u` Q2 stair risers).
 *
 * Bridges continuous 40–45° ramps across coarse `104–112u` nav cells (`airtime`, `pbcup_2fort5`,
 * `midnight2`, `castle1`, `carpathian`) where a 2-substep probe rejects `dz = 48..56u > 46u`,
 * while STRICTLY rejecting vertical 56u+ bunker walls (`planeNormal[2] >= 0.99` and `subDz > 20`).
 * Returns edge flags (`0` or `EDGE_CROUCH`) on success, or `-1` if blocked.
 */
export function tryRampClimbStepInto(
  fx: number,
  fy: number,
  fz: number,
  toX: number,
  toY: number,
  collider: BspCollider,
  outPos: Vec3,
): number {
  return probeRamp(fx, fy, fz, toX, toY, collider, outPos);
}

function probeRamp(
  fx: number, fy: number, fz: number, toX: number, toY: number,
  collider: BspCollider, outPos: Vec3, liftZ?: LiftHeights,
): number {
  const dist2d = Math.hypot(toX - fx, toY - fy);
  if (dist2d < 24) return -1;

  const steps = Math.min(8, Math.max(3, Math.ceil(dist2d / 20)));
  const dx = (toX - fx) / steps;
  const dy = (toY - fy) / steps;

  for (let crouchMode = 0; crouchMode < 2; crouchMode++) {
    const maxs = crouchMode === 1 ? PLAYER_DUCK_MAXS : PLAYER_STAND_MAXS;
    const lift = crouchMode === 1 ? 24 : 32;
    let cx = fx;
    let cy = fy;
    let cz = fz;
    let ok = true;
    let anySlopeOrStep = false;

    for (let s = 1; s <= steps; s++) {
      const nx = s === steps ? toX : fx + dx * s;
      const ny = s === steps ? toY : fy + dy * s;

      const topZ = probeLift(cx, cy, cz, maxs, lift, collider, s === 1 ? liftZ : undefined, 3 + crouchMode);
      if (topZ === null) {
        ok = false;
        break;
      }

      SCRATCH_P0[0] = cx;
      SCRATCH_P0[1] = cy;
      SCRATCH_P0[2] = topZ;
      SCRATCH_P1[0] = nx;
      SCRATCH_P1[1] = ny;
      SCRATCH_P1[2] = topZ;
      const across = collider.traceBoxInto(PLAYER_MINS, maxs, SCRATCH_P0, SCRATCH_P1, MASK_PLAYERSOLID, TR_B);
      if (across.fraction < 0.94 || across.startsolid) {
        ok = false;
        break;
      }

      SCRATCH_P0[0] = nx;
      SCRATCH_P0[1] = ny;
      SCRATCH_P0[2] = topZ;
      SCRATCH_P1[0] = nx;
      SCRATCH_P1[1] = ny;
      SCRATCH_P1[2] = cz - 48;
      const down = collider.traceBoxInto(PLAYER_MINS, maxs, SCRATCH_P0, SCRATCH_P1, MASK_PLAYERSOLID, TR_C);
      if (!down.hit || down.startsolid || down.planeNormal[2] < 0.7) {
        ok = false;
        break;
      }

      const landZ = down.endpos[2] + 2;
      const subDz = landZ - cz;
      // Reject sheer vertical wall hops (> 20u on flat normal >= 0.99); allow Q2 stairs (<= 20u) & 45 deg slopes (<= 34u)!
      if (subDz > 34 || (subDz > 20 && down.planeNormal[2] >= 0.99)) {
        ok = false;
        break;
      }
      if (subDz > 4 || down.planeNormal[2] < 0.98) {
        anySlopeOrStep = true;
      }

      cx = down.endpos[0];
      cy = down.endpos[1];
      cz = landZ;
    }

    if (ok && anySlopeOrStep) {
      outPos[0] = cx;
      outPos[1] = cy;
      outPos[2] = cz;
      return crouchMode === 1 ? EDGE_CROUCH : 0;
    }
  }

  return -1;
}

export class BspNavGraph {
  readonly nodes: NavNode[] = [];
  readonly cellSize: number;
  private readonly collider: BspCollider;

  // Flat SoA node attributes for cache-local zero-GC A* & tactical queries
  nodeX = new Float32Array(0);
  nodeY = new Float32Array(0);
  nodeZ = new Float32Array(0);
  coverScore = new Uint8Array(0);
  coverPeekX = new Float32Array(0);
  coverPeekY = new Float32Array(0);
  lane = new Int8Array(0); // -1 left, 0 mid, +1 right
  progress = new Float32Array(0); // 0 near team 1 -> 0.5 mid -> 1 near team 2
  componentId = new Int32Array(0);
  mainComponent = 0;

  // CSR directed adjacency graph
  private edgeStart = new Int32Array(1);
  private edgeTo = new Int32Array(0);
  private edgeCost = new Float32Array(0);
  private edgeFlags = new Uint8Array(0);

  // 2D spatial lookup grid for O(1) nearestNode()
  private gridMinX = 0;
  private gridMinY = 0;
  private gridW = 1;
  private gridH = 1;
  private gridCell = 128;
  private gridStart = new Int32Array(2);
  private gridNodes = new Int32Array(0);

  // Reusable O(1)-reset binary-heap A* typed arrays (zero per-query GC!)
  private seenStamp = new Int32Array(0);
  private closedStamp = new Int32Array(0);
  private cameFrom = new Int32Array(0);
  private cameFlags = new Uint8Array(0);
  private gScore = new Float32Array(0);
  private fScore = new Float32Array(0);
  private openHeap = new Int32Array(0);
  private searchStamp = 0;

  // Precomputed tactical node indices per lane/zone (supports both 2-team & 4-team maps!)
  readonly activeTeamCount: 2 | 4;
  readonly midfieldByLane: { [-1]: number[]; 0: number[]; 1: number[] } = { [-1]: [], 0: [], 1: [] };
  readonly defenseNodes: Record<TeamId, number[]> = { 1: [], 2: [], 3: [], 4: [] };
  readonly highGroundNodes: number[] = [];
  readonly teamAnchors: Record<TeamId, Vec3> = {
    1: [0, 0, 32],
    2: [0, 0, 32],
    3: [0, 0, 32],
    4: [0, 0, 32],
  };
  readonly axisXY: [number, number] = [1, 0];

  constructor(map: BspMapData, collider: BspCollider) {
    this.collider = collider;
    let hasFourTeams = map.activeTeamCount === 4;
    if (!hasFourTeams) {
      for (let i = 0; i < map.spawns.length && !hasFourTeams; i++) {
        if (map.spawns[i].team === 3 || map.spawns[i].team === 4) hasFourTeams = true;
      }
      for (let i = 0; i < map.flags.length && !hasFourTeams; i++) {
        if (map.flags[i].team === 3 || map.flags[i].team === 4) hasFourTeams = true;
      }
      for (let i = 0; i < map.bases.length && !hasFourTeams; i++) {
        if (map.bases[i].team === 3 || map.bases[i].team === 4) hasFourTeams = true;
      }
    }
    this.activeTeamCount = hasFourTeams ? 4 : 2;
    const [minX, minY] = map.bounds.mins;
    const [maxX, maxY] = map.bounds.maxs;
    const spanX = Math.max(256, maxX - minX);
    const spanY = Math.max(256, maxY - minY);
    const maxSpan = Math.max(512, spanX, spanY);
    const areaSpan = Math.sqrt(spanX * spanY);
    this.cellSize =
      areaSpan > 4800 ? 112 : areaSpan > 3500 ? 104 : maxSpan > 3000 ? 88 : 80;
    this.build(map, collider);
  }

  private groundPoint(
    x: number,
    y: number,
    z: number,
    collider: BspCollider,
    dropDist: number,
    out: Vec3,
  ): boolean {
    SCRATCH_P0[0] = x;
    SCRATCH_P0[1] = y;
    SCRATCH_P0[2] = z;
    SCRATCH_P1[0] = x;
    SCRATCH_P1[1] = y;
    SCRATCH_P1[2] = z - dropDist;
    const tr = collider.traceBoxInto(PLAYER_MINS, PLAYER_STAND_MAXS, SCRATCH_P0, SCRATCH_P1, MASK_PLAYERSOLID, TR_A);
    if (tr.hit && !tr.startsolid && tr.planeNormal[2] >= 0.7) {
      out[0] = tr.endpos[0];
      out[1] = tr.endpos[1];
      out[2] = tr.endpos[2] + 2;
      return true;
    }
    // Retry ducked box for low-ceiling spawns/flags/tunnels
    const trDuck = collider.traceBoxInto(PLAYER_MINS, PLAYER_DUCK_MAXS, SCRATCH_P0, SCRATCH_P1, MASK_PLAYERSOLID, TR_A);
    if (trDuck.hit && !trDuck.startsolid && trDuck.planeNormal[2] >= 0.7) {
      out[0] = trDuck.endpos[0];
      out[1] = trDuck.endpos[1];
      out[2] = trDuck.endpos[2] + 2;
      return true;
    }
    return false;
  }

  private trySubStep(
    fx: number,
    fy: number,
    fz: number,
    toX: number,
    toY: number,
    collider: BspCollider,
    outPos: Vec3,
    liftZ?: LiftHeights,
  ): number {
    // Physics-faithful single substep:
    //  mode 0: standard walk/stair/gentle slope (PM_STEPSIZE = 18u -> lift 20u)
    //  mode 1: reliable jump / steep ramp (PM_JUMPVELOCITY = 270 -> apex 45.5u -> lift 45u)
    //  mode 2: crouch tunnel / low ceiling (PLAYER_DUCK_MAXS, lift 20u)
    // Keeps vertical bunker walls & 56u+ walls non-traversable while multi-substep probes
    // cleanly climb continuous 40-45 deg DP2 snow/castle ramps & stair entries!
    for (let mode = 0; mode < 3; mode++) {
      const maxs = mode === 2 ? PLAYER_DUCK_MAXS : PLAYER_STAND_MAXS;
      const lift = mode === 1 ? 45 : 20;

      const topZ = probeLift(fx, fy, fz, maxs, lift, collider, liftZ, mode);
      if (topZ === null) continue;

      SCRATCH_P0[0] = fx;
      SCRATCH_P0[1] = fy;
      SCRATCH_P0[2] = topZ;
      SCRATCH_P1[0] = toX;
      SCRATCH_P1[1] = toY;
      SCRATCH_P1[2] = topZ;
      const across = collider.traceBoxInto(PLAYER_MINS, maxs, SCRATCH_P0, SCRATCH_P1, MASK_PLAYERSOLID, TR_B);
      if (across.fraction < 0.94 || across.startsolid) continue;

      SCRATCH_P0[0] = toX;
      SCRATCH_P0[1] = toY;
      SCRATCH_P0[2] = topZ;
      SCRATCH_P1[0] = toX;
      SCRATCH_P1[1] = toY;
      SCRATCH_P1[2] = topZ - 520;
      const down = collider.traceBoxInto(PLAYER_MINS, maxs, SCRATCH_P0, SCRATCH_P1, MASK_PLAYERSOLID, TR_C);
      if (!down.hit || down.startsolid || down.planeNormal[2] < 0.7) continue;

      const landZ = down.endpos[2] + 2;
      const dz = landZ - fz;
      if (dz > 46) continue;

      outPos[0] = down.endpos[0];
      outPos[1] = down.endpos[1];
      outPos[2] = landZ;

      let flags = 0;
      if (mode === 2) flags |= EDGE_CROUCH;
      if (mode === 1 && dz > 18) flags |= EDGE_JUMP;
      if (dz < -72) flags |= EDGE_DROP;
      return flags;
    }
    return -1;
  }

  private tryWalkStep(
    from: Vec3,
    toX: number,
    toY: number,
    collider: BspCollider,
    outPos: Vec3,
    liftZ?: LiftHeights,
  ): number {
    // Returns -1 if blocked, otherwise edgeFlags (>= 0)
    const fx = from[0];
    const fy = from[1];
    const fz = from[2];

    // Fast path: flat walk or low single-jump step directly across cell
    const directFlags = this.trySubStep(fx, fy, fz, toX, toY, collider, outPos, liftZ);
    if (directFlags >= 0) return directFlags;

    // 2-substep ramp/stair probe (climbs gentle/medium ramps & stairs)
    const midX = (fx + toX) * 0.5;
    const midY = (fy + toY) * 0.5;
    const f1 = this.trySubStep(fx, fy, fz, midX, midY, collider, SCRATCH_P2, liftZ);
    if (f1 >= 0) {
      const mx = SCRATCH_P2[0];
      const my = SCRATCH_P2[1];
      const mz = SCRATCH_P2[2];
      const f2 = this.trySubStep(mx, my, mz, toX, toY, collider, outPos);
      if (f2 >= 0) {
        return f1 | f2;
      }
    }

    // 3..6-substep continuous 40-45 deg ramp/stair probe (bridges coarse 104-112u cells cleanly!)
    const rampFlags = probeRamp(fx, fy, fz, toX, toY, collider, outPos, liftZ);
    if (rampFlags >= 0) return rampFlags;

    // Deep water moat swim-up & water-jump bank exit probe (`castle1`, `pbcup_2fort5`, `midnight2`)
    const waterExitFlags = tryWaterExitStepInto(fx, fy, fz, toX, toY, collider, outPos);
    if (waterExitFlags >= 0) return waterExitFlags;

    // Ladder climb check (DP2 towers / upper decks, including tall midnight2 shafts)
    SCRATCH_P0[0] = fx;
    SCRATCH_P0[1] = fy;
    SCRATCH_P0[2] = fz + 8;
    SCRATCH_P1[0] = toX;
    SCRATCH_P1[1] = toY;
    SCRATCH_P1[2] = fz + 8;
    const lad = collider.traceBoxInto(PLAYER_MINS, PLAYER_STAND_MAXS, SCRATCH_P0, SCRATCH_P1, CONTENTS_LADDER, TR_A);
    if (lad.hit && (lad.contents & CONTENTS_LADDER) !== 0) {
      for (const climbH of [112, 224, 384, 512]) {
        SCRATCH_P0[0] = fx;
        SCRATCH_P0[1] = fy;
        SCRATCH_P0[2] = fz;
        SCRATCH_P1[0] = fx;
        SCRATCH_P1[1] = fy;
        SCRATCH_P1[2] = fz + climbH;
        const up = collider.traceBoxInto(PLAYER_MINS, PLAYER_STAND_MAXS, SCRATCH_P0, SCRATCH_P1, MASK_PLAYERSOLID, TR_B);
        if (up.fraction < 0.85) continue;
        const topZ = up.endpos[2];
        SCRATCH_P0[0] = fx;
        SCRATCH_P0[1] = fy;
        SCRATCH_P0[2] = topZ;
        SCRATCH_P1[0] = toX;
        SCRATCH_P1[1] = toY;
        SCRATCH_P1[2] = topZ;
        const over = collider.traceBoxInto(PLAYER_MINS, PLAYER_STAND_MAXS, SCRATCH_P0, SCRATCH_P1, MASK_PLAYERSOLID, TR_C);
        if (over.fraction < 0.9) continue;
        if (this.groundPoint(toX, toY, topZ, collider, 84, outPos)) {
          return EDGE_LADDER | EDGE_JUMP;
        }
      }
    }

    return -1;
  }

  private build(map: BspMapData, collider: BspCollider): void {
    const cell = this.cellSize;
    const zBucket = 56;
    const cellToNode = new Map<string, number>();
    const rawAdj: RawEdge[][] = [];
    const bfsQueue: number[] = [];

    const makeKey = (x: number, y: number, z: number): string =>
      `${Math.round(x / cell)},${Math.round(y / cell)},${Math.round(z / zBucket)}`;

    const addOrGetNode = (pos: Vec3, forceNew = false): number => {
      const key = makeKey(pos[0], pos[1], pos[2]);
      const existing = cellToNode.get(key);
      if (existing !== undefined && !forceNew) return existing;
      if (this.nodes.length >= MAX_NAV_NODES) return existing ?? -1;
      const id = this.nodes.length;
      this.nodes.push({ id, pos: [pos[0], pos[1], pos[2]], neighbors: [] });
      rawAdj.push([]);
      if (existing === undefined) cellToNode.set(key, id);
      bfsQueue.push(id);
      return id;
    };

    const addEdge = (fromId: number, toId: number, flags: number, overrideCost?: number): void => {
      if (fromId === toId || fromId < 0 || toId < 0) return;
      const list = rawAdj[fromId];
      for (let i = 0; i < list.length; i++) {
        if (list[i].to === toId) {
          // Prefer non-jump / non-crouch clean edges if discovered later
          if ((flags & (EDGE_JUMP | EDGE_CROUCH)) === 0) list[i].flags = flags;
          if (overrideCost !== undefined && overrideCost < list[i].cost) list[i].cost = overrideCost;
          return;
        }
      }
      const a = this.nodes[fromId].pos;
      const b = this.nodes[toId].pos;
      const dist = Math.hypot(b[0] - a[0], b[1] - a[1], (b[2] - a[2]) * 1.15);
      const penalty =
        (flags & EDGE_LADDER ? 1.65 : 1.0) *
        (flags & EDGE_CROUCH ? 1.85 : 1.0) *
        (flags & EDGE_WATER_EXIT ? 1.35 : 1.0) *
        (flags & EDGE_JUMP ? 2.4 : 1.0);
      list.push({ to: toId, cost: overrideCost ?? dist * penalty, flags });
      this.nodes[fromId].neighbors.push(toId);
    };

    const seedEntity = (origin: Vec3): number => {
      for (let i = 0; i < SEED_OFFSETS.length; i++) {
        const off = SEED_OFFSETS[i];
        if (this.groundPoint(origin[0] + off[0], origin[1] + off[1], origin[2] + off[2], collider, 192, SCRATCH_P2)) {
          return addOrGetNode(SCRATCH_P2);
        }
      }
      return -1;
    };

    // Identify sealed spectator/elimination jail spawns (`jail: "1"`, e.g. midnight / midnight2 y < -800)
    // so the playable nav graph never wastes hundreds of nodes flooding sealed spectator boxes!
    const jailOrigins: Vec3[] = [];
    let jMinX = Infinity;
    let jMaxX = -Infinity;
    let jMinY = Infinity;
    let jMaxY = -Infinity;
    let jMinZ = Infinity;
    let jMaxZ = -Infinity;
    for (let i = 0; i < map.entities.length; i++) {
      const e = map.entities[i];
      if (e.origin && e.properties.jail === '1') {
        jailOrigins.push(e.origin);
        if (e.origin[0] < jMinX) jMinX = e.origin[0];
        if (e.origin[0] > jMaxX) jMaxX = e.origin[0];
        if (e.origin[1] < jMinY) jMinY = e.origin[1];
        if (e.origin[1] > jMaxY) jMaxY = e.origin[1];
        if (e.origin[2] < jMinZ) jMinZ = e.origin[2];
        if (e.origin[2] > jMaxZ) jMaxZ = e.origin[2];
      }
    }
    const isJailOrigin = (o: Vec3): boolean => {
      for (let i = 0; i < jailOrigins.length; i++) {
        const j = jailOrigins[i];
        if (Math.abs(o[0] - j[0]) < 8 && Math.abs(o[1] - j[1]) < 8 && Math.abs(o[2] - j[2]) < 24) {
          return true;
        }
      }
      return false;
    };

    // 1. Seed balanced wavefront from BOTH teams' playable spawns, flags, bases, and sampled pickups
    const objectiveAnchors: Vec3[] = [
      ...map.flags.map((f) => f.origin),
      ...map.bases.map((b) => b.center),
    ];
    if (objectiveAnchors.length === 0) {
      for (let i = 0; i < map.spawns.length; i++) {
        const so = map.spawns[i].origin;
        if (
          !isJailOrigin(so) &&
          (jailOrigins.length === 0 ||
            so[0] < jMinX - 128 || so[0] > jMaxX + 128 ||
            so[1] < jMinY - 128 || so[1] > jMaxY + 128 ||
            so[2] < jMinZ - 128 || so[2] > jMaxZ + 128)
        ) {
          objectiveAnchors.push(so);
        }
      }
    }
    const isInJailRegion = (o: Vec3): boolean => {
      if (jailOrigins.length === 0) return false;
      if (
        o[0] < jMinX - 280 || o[0] > jMaxX + 280 ||
        o[1] < jMinY - 280 || o[1] > jMaxY + 280 ||
        o[2] < jMinZ - 280 || o[2] > jMaxZ + 280
      ) {
        return false;
      }
      let minJailSq = Infinity;
      for (let i = 0; i < jailOrigins.length; i++) {
        const j = jailOrigins[i];
        const dSq = (o[0] - j[0]) ** 2 + (o[1] - j[1]) ** 2 + (o[2] - j[2]) ** 2;
        if (dSq < minJailSq) minJailSq = dSq;
      }
      let minPlaySq = Infinity;
      for (let i = 0; i < objectiveAnchors.length; i++) {
        const a = objectiveAnchors[i];
        const dSq = (o[0] - a[0]) ** 2 + (o[1] - a[1]) ** 2 + (o[2] - a[2]) ** 2;
        if (dSq < minPlaySq) minPlaySq = dSq;
      }
      return minJailSq < minPlaySq;
    };

    const t1Spawns = map.spawns.filter((s) => s.team === 1 && !isJailOrigin(s.origin) && !isInJailRegion(s.origin));
    const t2Spawns = map.spawns.filter((s) => s.team === 2 && !isJailOrigin(s.origin) && !isInJailRegion(s.origin));
    const t3Spawns = map.spawns.filter((s) => s.team === 3 && !isJailOrigin(s.origin) && !isInJailRegion(s.origin));
    const t4Spawns = map.spawns.filter((s) => s.team === 4 && !isJailOrigin(s.origin) && !isInJailRegion(s.origin));

    const maxS = Math.max(t1Spawns.length, t2Spawns.length, t3Spawns.length, t4Spawns.length);
    for (let i = 0; i < maxS; i++) {
      if (i < t1Spawns.length) seedEntity(t1Spawns[i].origin);
      if (i < t2Spawns.length) seedEntity(t2Spawns[i].origin);
      if (i < t3Spawns.length) seedEntity(t3Spawns[i].origin);
      if (i < t4Spawns.length) seedEntity(t4Spawns[i].origin);
    }
    for (const f of map.flags) seedEntity(f.origin);
    for (const b of map.bases) seedEntity(b.center);
    const pickupStride = Math.max(1, Math.floor(map.pickups.length / 20));
    for (let i = 0; i < map.pickups.length; i += pickupStride) {
      const po = map.pickups[i].origin;
      if (!isJailOrigin(po) && !isInJailRegion(po)) {
        seedEntity(po);
      }
    }

    // (Playable moats & rivers flood naturally from dry banks via BFS + tryWaterExitStepInto,
    //  avoiding decorative exterior waterfalls/ponds outside playable castle walls!)

    // 1b. Seed & wire explicit DP2 vertical/dynamic transitions BEFORE wavefront BFS:
    //     - `trigger_push` jump pads & spawn launch chutes (e.g., propaint1!)
    //     - `func_plat` elevators (bottom <-> top platforms)
    //     - `CONTENTS_LADDER` climb columns (castle1, midnight, midnight2, propaint1!)
    const targetOrigins = new Map<string, Vec3>();
    for (let i = 0; i < map.entities.length; i++) {
      const ent = map.entities[i];
      if (ent.origin && ent.properties.targetname) {
        targetOrigins.set(ent.properties.targetname, ent.origin);
      }
    }

    for (let i = 0; i < map.entities.length; i++) {
      const ent = map.entities[i];
      const cn = ent.classname.toLowerCase();

      if (cn === 'trigger_push') {
        const sub = ent.modelIndex !== undefined ? map.submodels[ent.modelIndex] : undefined;
        if (!sub) continue;
        const ox = (sub.origin[0] ?? 0) + (ent.origin?.[0] ?? 0);
        const oy = (sub.origin[1] ?? 0) + (ent.origin?.[1] ?? 0);
        const oz = (sub.origin[2] ?? 0) + (ent.origin?.[2] ?? 0);
        const minX = sub.mins[0] + ox;
        const minY = sub.mins[1] + oy;
        const minZ = sub.mins[2] + oz;
        const maxX = sub.maxs[0] + ox;
        const maxY = sub.maxs[1] + oy;
        const maxZ = sub.maxs[2] + oz;
        const cx = (minX + maxX) * 0.5;
        const cy = (minY + maxY) * 0.5;
        const cz = (minZ + maxZ) * 0.5;

        // Match MapDynamicsController launch velocity (target ballistic arc OR movedir * min(speed*10, 2000))
        let vx = 0;
        let vy = 0;
        let vz = 0;
        const targetPt = ent.properties.target ? targetOrigins.get(ent.properties.target) : undefined;
        const hasAngles = ent.properties.angles !== undefined || ent.angle !== undefined || ent.properties.angle !== undefined;
        if (targetPt && !hasAngles) {
          const h = Math.max(64, targetPt[2] - cz);
          const flightT = Math.sqrt((2 * h) / Q2_GRAVITY);
          vx = Math.max(-2000, Math.min(2000, (targetPt[0] - cx) / flightT));
          vy = Math.max(-2000, Math.min(2000, (targetPt[1] - cy) / flightT));
          vz = Math.min(2000, Q2_GRAVITY * flightT);
        } else {
          let mdx = 0;
          let mdy = 0;
          let mdz = 1;
          const rawAngles = ent.properties.angles?.trim().split(/\s+/);
          if (rawAngles && rawAngles.length >= 2) {
            const p = Number(rawAngles[0]);
            const y = Number(rawAngles[1]);
            if (p === 0 && y === -1) { mdx = 0; mdy = 0; mdz = 1; }
            else if (p === 0 && y === -2) { mdx = 0; mdy = 0; mdz = -1; }
            else {
              const pr = p * DEG2RAD;
              const yr = y * DEG2RAD;
              mdx = Math.cos(pr) * Math.cos(yr);
              mdy = Math.cos(pr) * Math.sin(yr);
              mdz = -Math.sin(pr);
            }
          } else {
            const ang = ent.angle ?? (ent.properties.angle !== undefined ? Number(ent.properties.angle) : undefined);
            if (ang === -1) { mdx = 0; mdy = 0; mdz = 1; }
            else if (ang === -2) { mdx = 0; mdy = 0; mdz = -1; }
            else if (ang !== undefined && Number.isFinite(ang)) {
              const rad = ang * DEG2RAD;
              mdx = Math.cos(rad);
              mdy = Math.sin(rad);
              mdz = 0;
            }
          }
          const rawSpd = ent.properties.speed !== undefined ? Number(ent.properties.speed) : 1000;
          const spd = Math.min((Number.isFinite(rawSpd) && rawSpd > 0 ? rawSpd : 1000) * 10, 2000);
          vx = mdx * spd;
          vy = mdy * spd;
          vz = mdz * spd;
        }

        // Seed entry node inside the trigger (preferring grounded spot near rear/center of chute)
        const hLen = Math.hypot(vx, vy) || 1;
        const dirX = vx / hLen;
        const dirY = vy / hLen;
        let entryId = -1;
        const entryCandidates: Vec3[] = [
          [cx, cy, Math.max(minZ + 26, cz)],
          [cx - dirX * Math.min(80, (maxX - minX) * 0.35 + (maxY - minY) * 0.35), cy - dirY * Math.min(80, (maxX - minX) * 0.35 + (maxY - minY) * 0.35), Math.max(minZ + 26, cz)],
          [cx + dirX * 40, cy + dirY * 40, Math.max(minZ + 26, cz)],
        ];
        for (let ci = 0; ci < entryCandidates.length && entryId < 0; ci++) {
          const ec = entryCandidates[ci];
          if (this.groundPoint(ec[0], ec[1], ec[2] + 16, collider, 140, SCRATCH_P2)) {
            entryId = addOrGetNode(SCRATCH_P2);
          }
        }
        if (entryId < 0) continue;

        // Trace ballistic launch trajectory from trigger exit out into arena to find exact landing node!
        const halfExtentAlong =
          Math.abs(dirX) * (maxX - minX) * 0.5 + Math.abs(dirY) * (maxY - minY) * 0.5;
        let px = cx + dirX * Math.max(0, halfExtentAlong - 12);
        let py = cy + dirY * Math.max(0, halfExtentAlong - 12);
        let pz = Math.max(minZ + 28, cz);
        let cvx = vx;
        let cvy = vy;
        let cvz = vz;
        const simDt = 0.04;
        let landed = false;
        const landPos: Vec3 = [px, py, pz];

        for (let step = 0; step < 90; step++) {
          const nx = px + cvx * simDt;
          const ny = py + cvy * simDt;
          const nz = pz + cvz * simDt - 0.5 * Q2_GRAVITY * simDt * simDt;
          cvz -= Q2_GRAVITY * simDt;
          SCRATCH_P0[0] = px;
          SCRATCH_P0[1] = py;
          SCRATCH_P0[2] = pz;
          SCRATCH_P1[0] = nx;
          SCRATCH_P1[1] = ny;
          SCRATCH_P1[2] = nz;
          const tr = collider.traceBoxInto(PLAYER_MINS, PLAYER_STAND_MAXS, SCRATCH_P0, SCRATCH_P1, MASK_PLAYERSOLID, TR_A);
          if (tr.hit) {
            if (!tr.startsolid && tr.planeNormal[2] >= 0.7) {
              landPos[0] = tr.endpos[0];
              landPos[1] = tr.endpos[1];
              landPos[2] = tr.endpos[2] + 2;
              landed = true;
              break;
            }
            // Hit a wall mid-flight -> drop straight down from impact to find arena floor below!
            if (this.groundPoint(tr.endpos[0], tr.endpos[1], tr.endpos[2] + 8, collider, 900, landPos)) {
              landed = true;
              break;
            }
            break;
          }
          px = nx;
          py = ny;
          pz = nz;
        }
        if (!landed && this.groundPoint(px, py, pz + 8, collider, 900, landPos)) {
          landed = true;
        }
        if (landed) {
          const landId = addOrGetNode(landPos);
          if (landId >= 0 && landId !== entryId) {
            addEdge(entryId, landId, EDGE_DROP, 160);
          }
        }
      } else if (cn === 'func_plat') {
        const sub = ent.modelIndex !== undefined ? map.submodels[ent.modelIndex] : undefined;
        if (!sub) continue;
        const ox = (sub.origin[0] ?? 0) + (ent.origin?.[0] ?? 0);
        const oy = (sub.origin[1] ?? 0) + (ent.origin?.[1] ?? 0);
        const oz = (sub.origin[2] ?? 0) + (ent.origin?.[2] ?? 0);
        const minX = sub.mins[0] + ox;
        const minY = sub.mins[1] + oy;
        const minZ = sub.mins[2] + oz;
        const maxX = sub.maxs[0] + ox;
        const maxY = sub.maxs[1] + oy;
        const maxZ = sub.maxs[2] + oz;
        const lip = ent.properties.lip !== undefined ? Number(ent.properties.lip) : 8;
        const rawH = ent.properties.height !== undefined ? Number(ent.properties.height) : 0;
        const height = Math.max(16, rawH > 0 ? rawH : maxZ - minZ - (Number.isFinite(lip) ? lip : 8));
        const cx = (minX + maxX) * 0.5;
        const cy = (minY + maxY) * 0.5;
        const hx = (maxX - minX) * 0.5 + 24;
        const hy = (maxY - minY) * 0.5 + 24;
        const botZ = maxZ - height + 26;
        const topZ = maxZ + 26;

        const sideOffsets: readonly [number, number][] = [[hx, 0], [-hx, 0], [0, hy], [0, -hy]];
        let botId = -1;
        let topId = -1;
        for (let si = 0; si < sideOffsets.length; si++) {
          const [sx, sy] = sideOffsets[si];
          if (botId < 0 && this.groundPoint(cx + sx, cy + sy, botZ + 24, collider, 120, SCRATCH_P2)) {
            if (Math.abs(SCRATCH_P2[2] - botZ) < 64) botId = addOrGetNode(SCRATCH_P2);
          }
          if (topId < 0 && this.groundPoint(cx + sx, cy + sy, topZ + 24, collider, 120, SCRATCH_P2)) {
            if (Math.abs(SCRATCH_P2[2] - topZ) < 64) topId = addOrGetNode(SCRATCH_P2);
          }
        }
        if (botId >= 0 && topId >= 0 && botId !== topId) {
          addEdge(botId, topId, EDGE_LADDER, height * 1.4);
          addEdge(topId, botId, EDGE_DROP, height * 1.2);
        }
      }
    }

    // Cluster `CONTENTS_LADDER` brushes into vertical climb columns and link bottom <-> top landings!
    const ladCols: { minX: number; maxX: number; minY: number; maxY: number; minZ: number; maxZ: number }[] = [];
    for (let i = 0; i < map.brushes.length; i++) {
      const b = map.brushes[i];
      if ((b.contents & CONTENTS_LADDER) === 0) continue;
      let merged = false;
      for (let k = 0; k < ladCols.length; k++) {
        const c = ladCols[k];
        // Rungs can have vertical gaps, but their footprints must touch or overlap.
        // Merging nearby ladders can pair one ladder's approach with another's height.
        if (b.maxs[0] >= c.minX && b.mins[0] <= c.maxX && b.maxs[1] >= c.minY && b.mins[1] <= c.maxY) {
          if (b.mins[0] < c.minX) c.minX = b.mins[0];
          if (b.maxs[0] > c.maxX) c.maxX = b.maxs[0];
          if (b.mins[1] < c.minY) c.minY = b.mins[1];
          if (b.maxs[1] > c.maxY) c.maxY = b.maxs[1];
          if (b.mins[2] < c.minZ) c.minZ = b.mins[2];
          if (b.maxs[2] > c.maxZ) c.maxZ = b.maxs[2];
          merged = true;
          break;
        }
      }
      if (!merged) {
        ladCols.push({
          minX: b.mins[0], maxX: b.maxs[0],
          minY: b.mins[1], maxY: b.maxs[1],
          minZ: b.mins[2], maxZ: b.maxs[2],
        });
      }
    }
    for (let k = 0; k < ladCols.length; k++) {
      const c = ladCols[k];
      const h = c.maxZ - c.minZ;
      if (h < 48) continue;
      const cx = (c.minX + c.maxX) * 0.5;
      const cy = (c.minY + c.maxY) * 0.5;
      const rx = (c.maxX - c.minX) * 0.5 + 24;
      const ry = (c.maxY - c.minY) * 0.5 + 24;
      const probes: readonly [number, number][] = [
        [rx, 0], [-rx, 0], [0, ry], [0, -ry],
        [rx + 18, 0], [-(rx + 18), 0], [0, ry + 18], [0, -(ry + 18)],
      ];
      let botId = -1;
      let topId = -1;
      for (let pi = 0; pi < probes.length; pi++) {
        const [px, py] = probes[pi];
        if (botId < 0 && this.groundPoint(cx + px, cy + py, c.minZ + 48, collider, 128, SCRATCH_P2)) {
          if (Math.abs(SCRATCH_P2[2] - (c.minZ + 24)) < 72) botId = addOrGetNode(SCRATCH_P2);
        }
        if (topId < 0 && this.groundPoint(cx + px, cy + py, c.maxZ + 48, collider, 128, SCRATCH_P2)) {
          if (Math.abs(SCRATCH_P2[2] - (c.maxZ + 24)) < 72) topId = addOrGetNode(SCRATCH_P2);
        }
      }
      if (botId >= 0 && topId >= 0 && botId !== topId) {
        addEdge(botId, topId, EDGE_LADDER | EDGE_JUMP, h * 1.65);
        addEdge(topId, botId, EDGE_DROP, h * 1.15);
      }
    }

    // 2. Wavefront BFS flood-fill (simultaneously expands both bases + flags + midfield + water moats!)
    let qHead = 0;
    const stepPos: Vec3 = [0, 0, 0];
    const revCheckPos: Vec3 = [0, 0, 0];
    // The initial vertical trace depends only on the origin and movement mode.
    // Reuse its height (null if blocked) across outbound directions,
    // never for reverse checks or the second half of a step.
    const liftZ: LiftHeights = [];
    while (qHead < bfsQueue.length) {
      liftZ.length = 0;
      const curId = bfsQueue[qHead++];
      const curPos = this.nodes[curId].pos;

      for (let d = 0; d < FLOOD_DIRS.length; d++) {
        const dx = FLOOD_DIRS[d][0];
        const dy = FLOOD_DIRS[d][1];
        const tx = curPos[0] + dx * cell;
        const ty = curPos[1] + dy * cell;

        let flags = this.tryWalkStep(curPos, tx, ty, collider, stepPos, liftZ);
        if (flags >= 0) {
          const nextId = addOrGetNode(stepPos);
          if (nextId >= 0 && nextId !== curId) {
            addEdge(curId, nextId, flags);
            const nextPos = this.nodes[nextId].pos;
            const dz = nextPos[2] - curPos[2];
            if (dz >= -68 && (flags & (EDGE_DROP | EDGE_LADDER | EDGE_WATER_EXIT)) === 0) {
              addEdge(nextId, curId, flags);
            } else if (dz < -68 && dz >= -160 && (flags & EDGE_LADDER) === 0) {
              // Verify whether a steep ramp or water moat drop is genuinely climbable in reverse!
              const revFlags = this.tryWalkStep(nextPos, curPos[0], curPos[1], collider, revCheckPos);
              if (revFlags >= 0 && Math.abs(revCheckPos[2] - curPos[2]) < 48) {
                addEdge(nextId, curId, revFlags);
              }
            }
          }
        } else if (d < 4 && this.nodes.length < MAX_NAV_NODES - 48) {
          // Narrow doorway / ramp throat rescue: half-step along cardinal axis
          const hx = curPos[0] + dx * (cell * 0.56);
          const hy = curPos[1] + dy * (cell * 0.56);
          flags = this.tryWalkStep(curPos, hx, hy, collider, stepPos, liftZ);
          if (flags >= 0) {
            const nextId = addOrGetNode(stepPos);
            if (nextId >= 0 && nextId !== curId) {
              addEdge(curId, nextId, flags);
              const nextPos = this.nodes[nextId].pos;
              const dz = nextPos[2] - curPos[2];
              if (dz >= -68 && (flags & (EDGE_DROP | EDGE_LADDER | EDGE_WATER_EXIT)) === 0) {
                addEdge(nextId, curId, flags);
              } else if (dz < -68 && dz >= -160 && (flags & EDGE_LADDER) === 0) {
                const revFlags = this.tryWalkStep(nextPos, curPos[0], curPos[1], collider, revCheckPos);
                if (revFlags >= 0 && Math.abs(revCheckPos[2] - curPos[2]) < 48) {
                  addEdge(nextId, curId, revFlags);
                }
              }
            }
          }
        }
      }
    }

    // 3. Seal any seam between nearby nodes (e.g. off-grid entity seeds & adjacent flood tiles)
    const n = this.nodes.length;
    this.nodeX = new Float32Array(n);
    this.nodeY = new Float32Array(n);
    this.nodeZ = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      this.nodeX[i] = this.nodes[i].pos[0];
      this.nodeY[i] = this.nodes[i].pos[1];
      this.nodeZ[i] = this.nodes[i].pos[2];
    }

    this.buildSpatialGrid();

    const seamDistSq = (cell * 1.48) ** 2;
    const revPos: Vec3 = [0, 0, 0];
    for (let i = 0; i < n; i++) {
      const a = this.nodes[i].pos;
      const gx = Math.floor(a[0] / this.gridCell) - this.gridMinX;
      const gy = Math.floor(a[1] / this.gridCell) - this.gridMinY;
      for (let oy = -1; oy <= 1; oy++) {
        const cy = gy + oy;
        if (cy < 0 || cy >= this.gridH) continue;
        for (let ox = -1; ox <= 1; ox++) {
          const cx = gx + ox;
          if (cx < 0 || cx >= this.gridW) continue;
          const ci = cy * this.gridW + cx;
          for (let k = this.gridStart[ci]; k < this.gridStart[ci + 1]; k++) {
            const j = this.gridNodes[k];
            if (j <= i) continue;
            // Skip if already linked in both directions
            const hasIJ = rawAdj[i].some((e) => e.to === j);
            const hasJI = rawAdj[j].some((e) => e.to === i);
            if (hasIJ && hasJI) continue;

            const b = this.nodes[j].pos;
            const dx = b[0] - a[0];
            const dy = b[1] - a[1];
            const dz = b[2] - a[2];
            if (Math.abs(dz) > 180) continue;
            if (dx * dx + dy * dy > seamDistSq) continue;

            if (!hasIJ) {
              const f1 = this.tryWalkStep(a, b[0], b[1], collider, revPos);
              if (f1 >= 0 && Math.abs(revPos[2] - b[2]) < 48) {
                addEdge(i, j, f1);
              }
            }
            if (!hasJI) {
              const f2 = this.tryWalkStep(b, a[0], a[1], collider, revPos);
              if (f2 >= 0 && Math.abs(revPos[2] - a[2]) < 48) {
                addEdge(j, i, f2);
              }
            }
          }
        }
      }
    }

    // 3b. Fine 24u doorway/staircase/moat-exit micro-bridge rescue!
    //     Rescues:
    //       1) Disconnected minor components (e.g., narrow 48u T-corridor spawns in `pbcup_renoir` or archways in `castle1`),
    //       2) Any flag node outside the strongly connected core (`inCore`), AND
    //       3) One-way directed sink basins (`fwd && !bwd`, e.g., `midnight2` river & `pbcup_2fort5` moat/spiral ramps)
    //          so bots dropped into moats/rivers ALWAYS have a clean walkable path back out!
    const labelRawComponents = (): { comp: Int32Array; mainComp: number; compCount: number } => {
      const m = this.nodes.length;
      const comp = new Int32Array(m);
      comp.fill(-1);
      const rev: number[][] = Array.from({ length: m }, () => []);
      for (let u = 0; u < m; u++) {
        const adj = rawAdj[u];
        for (let k = 0; k < adj.length; k++) rev[adj[k].to].push(u);
      }
      const bq = new Int32Array(m);
      let cc = 0;
      let mainC = 0;
      let mainSz = 0;
      for (let i = 0; i < m; i++) {
        if (comp[i] !== -1) continue;
        const cid = cc++;
        let h = 0;
        let t = 0;
        comp[i] = cid;
        bq[t++] = i;
        while (h < t) {
          const u = bq[h++];
          const adj = rawAdj[u];
          for (let k = 0; k < adj.length; k++) {
            const v = adj[k].to;
            if (comp[v] === -1) { comp[v] = cid; bq[t++] = v; }
          }
          const rList = rev[u];
          for (let k = 0; k < rList.length; k++) {
            const v = rList[k];
            if (comp[v] === -1) { comp[v] = cid; bq[t++] = v; }
          }
        }
        if (t > mainSz) { mainSz = t; mainC = cid; }
      }
      return { comp, mainComp: mainC, compCount: cc };
    };

    const initialComp = labelRawComponents();

    // Compute the strongly connected playable core (`inCore`: nodes reachable BOTH to and from
    // the main arena hub) plus directed reach flags (`fwdCore`, `revCore`) to spot one-way sink basins!
    const m0 = this.nodes.length;
    const inCore = new Uint8Array(m0);
    const fwdCore = new Uint8Array(m0);
    const revCore = new Uint8Array(m0);
    if (m0 > 0) {
      const revList: number[][] = Array.from({ length: m0 }, () => []);
      for (let u = 0; u < m0; u++) {
        const adj = rawAdj[u];
        for (let k = 0; k < adj.length; k++) revList[adj[k].to].push(u);
      }
      let hub = -1;
      let hubDeg = -1;
      for (let u = 0; u < m0; u++) {
        if (initialComp.comp[u] !== initialComp.mainComp) continue;
        const deg = rawAdj[u].length + revList[u].length;
        if (deg > hubDeg && rawAdj[u].length > 0 && revList[u].length > 0) {
          hubDeg = deg;
          hub = u;
        }
      }
      if (hub >= 0) {
        const q = new Int32Array(m0);
        let h = 0;
        let t = 0;
        fwdCore[hub] = 1;
        q[t++] = hub;
        while (h < t) {
          const u = q[h++];
          const adj = rawAdj[u];
          for (let k = 0; k < adj.length; k++) {
            const v = adj[k].to;
            if (!fwdCore[v]) { fwdCore[v] = 1; q[t++] = v; }
          }
        }
        h = 0;
        t = 0;
        revCore[hub] = 1;
        q[t++] = hub;
        while (h < t) {
          const u = q[h++];
          const rList = revList[u];
          for (let k = 0; k < rList.length; k++) {
            const v = rList[k];
            if (!revCore[v]) { revCore[v] = 1; q[t++] = v; }
          }
        }
        for (let u = 0; u < m0; u++) {
          if (fwdCore[u] && revCore[u]) inCore[u] = 1;
        }
      }
    }

    const rescueSeedGroups: number[][] = [];
    const mainCoreNodes: number[] = [];
    for (let i = 0; i < m0; i++) {
      if (inCore[i]) mainCoreNodes.push(i);
    }

    if (mainCoreNodes.length > 0 && this.nodes.length < MAX_NAV_NODES - 32) {
      const coveredComps = new Set<number>([initialComp.mainComp]);
      const rescuedNodes = new Set<number>();

      // 3b-1: Undirected minor components (isolated spawn rooms, narrow castle keeps)
      for (let cid = 0; cid < initialComp.compCount; cid++) {
        if (coveredComps.has(cid)) continue;
        const compNodes: number[] = [];
        for (let i = 0; i < m0; i++) {
          if (initialComp.comp[i] === cid) compNodes.push(i);
        }
        if (compNodes.length === 0) continue;

        const seedIds: number[] = [];
        for (let fi = 0; fi < map.flags.length; fi++) {
          const fo = map.flags[fi].origin;
          let bestN = -1;
          let bestSq = 280 * 280;
          for (let k = 0; k < compNodes.length; k++) {
            const nid = compNodes[k];
            const p = this.nodes[nid].pos;
            const dSq = (p[0] - fo[0]) ** 2 + (p[1] - fo[1]) ** 2 + (p[2] - fo[2]) ** 2;
            if (dSq < bestSq) { bestSq = dSq; bestN = nid; }
          }
          if (bestN >= 0 && !seedIds.includes(bestN)) {
            seedIds.push(bestN);
            rescuedNodes.add(bestN);
          }
        }
        if (seedIds.length === 0) {
          let bestN = compNodes[0];
          let bestSq = Infinity;
          const mStride = Math.max(1, Math.floor(mainCoreNodes.length / 64));
          for (let k = 0; k < compNodes.length; k++) {
            const nid = compNodes[k];
            const p = this.nodes[nid].pos;
            for (let mi = 0; mi < mainCoreNodes.length; mi += mStride) {
              const mp = this.nodes[mainCoreNodes[mi]].pos;
              const dSq = (p[0] - mp[0]) ** 2 + (p[1] - mp[1]) ** 2 + (p[2] - mp[2]) ** 2;
              if (dSq < bestSq) { bestSq = dSq; bestN = nid; }
            }
          }
          seedIds.push(bestN);
          rescuedNodes.add(bestN);
        }
        rescueSeedGroups.push(seedIds);
      }

      // 3b-2: Any flag node outside `inCore`
      for (let fi = 0; fi < map.flags.length; fi++) {
        const fo = map.flags[fi].origin;
        let bestN = -1;
        let bestSq = 280 * 280;
        for (let i = 0; i < m0; i++) {
          const p = this.nodes[i].pos;
          const dSq = (p[0] - fo[0]) ** 2 + (p[1] - fo[1]) ** 2 + (p[2] - fo[2]) ** 2;
          if (dSq < bestSq) { bestSq = dSq; bestN = i; }
        }
        if (bestN >= 0 && !inCore[bestN] && !rescuedNodes.has(bestN)) {
          rescuedNodes.add(bestN);
          rescueSeedGroups.push([bestN]);
        }
      }

      // 3b-3: One-way directed sink basins (`fwdCore && !revCore`, e.g., river/moat traps!)
      // Prioritize sink entry nodes (directly entered from `inCore` with smallest drop) so we
      // seed right at the real riverbanks & moat ramps instead of under overhead bridges!
      const sinkEntryDrop = new Map<number, number>();
      for (let u = 0; u < m0; u++) {
        if (!inCore[u]) continue;
        const adj = rawAdj[u];
        const uz = this.nodes[u].pos[2];
        for (let k = 0; k < adj.length; k++) {
          const v = adj[k].to;
          if (fwdCore[v] && !revCore[v] && !rescuedNodes.has(v)) {
            const drop = Math.max(0, uz - this.nodes[v].pos[2]);
            const prev = sinkEntryDrop.get(v);
            if (prev === undefined || drop < prev) sinkEntryDrop.set(v, drop);
          }
        }
      }
      if (sinkEntryDrop.size > 0) {
        const scored: { id: number; score: number }[] = [];
        for (const [id, drop] of sinkEntryDrop) {
          scored.push({ id, score: drop });
        }
        scored.sort((a, b) => a.score - b.score);
        // Pick up to 6 spatially distinct riverbank/moat exit seeds (>= 180u apart)
        const pickedSinkSeeds: number[] = [];
        for (let k = 0; k < scored.length && pickedSinkSeeds.length < 6; k++) {
          const cand = scored[k].id;
          const cp = this.nodes[cand].pos;
          let tooClose = false;
          for (let j = 0; j < pickedSinkSeeds.length; j++) {
            const pp = this.nodes[pickedSinkSeeds[j]].pos;
            if (Math.hypot(cp[0] - pp[0], cp[1] - pp[1]) < 180) {
              tooClose = true;
              break;
            }
          }
          if (!tooClose) {
            pickedSinkSeeds.push(cand);
            rescueSeedGroups.push([cand]);
          }
        }
      }
    }

    if (rescueSeedGroups.length > 0 && this.nodes.length < MAX_NAV_NODES - 32) {
      // 24u micro-step catches narrow 48u T-corridors (`pbcup_renoir`), archways (`castle1`), and curved moat ramps!
      const microStep = 24;
      const cardDirs: readonly [number, number][] = [[1, 0], [-1, 0], [0, 1], [0, -1]];
      const microOut: Vec3 = [0, 0, 0];
      const dockDistSq = Math.max(168, cell * 1.55) ** 2;

      for (let gi = 0; gi < rescueSeedGroups.length; gi++) {
        const seedIds = rescueSeedGroups[gi];

        type MicroBridgeEntry = { pos: Vec3; prevKey: string | null; rootNodeId: number; flags: number };
        const microVis = new Map<string, MicroBridgeEntry>();
        const mq: string[] = [];
        const mKey = (p: Vec3) => `${Math.round(p[0] / microStep)},${Math.round(p[1] / microStep)},${Math.round(p[2] / 40)}`;

        for (let si = 0; si < Math.min(2, seedIds.length); si++) {
          const nid = seedIds[si];
          const p = this.nodes[nid].pos;
          const mk = mKey(p);
          if (!microVis.has(mk)) {
            microVis.set(mk, { pos: p, prevKey: null, rootNodeId: nid, flags: 0 });
            mq.push(mk);
          }
        }

        let hitKey: string | null = null;
        let hitMainNode = -1;
        let hitDockFlags = 0;
        let mh = 0;
        while (mh < mq.length && microVis.size < 1800) {
          const ck = mq[mh++];
          const cur: MicroBridgeEntry = microVis.get(ck)!;
          const cp = cur.pos;

          // Check if we arrived within 1 walkable step (or water-exit / ramp climb) of ANY `inCore` node!
          const gx = Math.floor(cp[0] / this.gridCell) - this.gridMinX;
          const gy = Math.floor(cp[1] / this.gridCell) - this.gridMinY;
          for (let oy = -1; oy <= 1 && hitMainNode < 0; oy++) {
            const cy = gy + oy;
            if (cy < 0 || cy >= this.gridH) continue;
            for (let ox = -1; ox <= 1 && hitMainNode < 0; ox++) {
              const cx = gx + ox;
              if (cx < 0 || cx >= this.gridW) continue;
              const ci = cy * this.gridW + cx;
              for (let s = this.gridStart[ci]; s < this.gridStart[ci + 1]; s++) {
                const candidate = this.gridNodes[s];
                if (candidate >= m0 || !inCore[candidate]) continue;
                const mp = this.nodes[candidate].pos;
                const d2 = (mp[0] - cp[0]) ** 2 + (mp[1] - cp[1]) ** 2;
                const dockDz = mp[2] - cp[2];
                if (d2 < dockDistSq && dockDz >= -44 && dockDz <= WATER_PROBE_DEPTH + WATER_EXIT_HEIGHT) {
                  // A swimmer can surface well above the bottom of a deep pool.
                  // Only the swim probe can authorize a climb beyond the walk
                  // search, with full headroom, crossing and landing checks.
                  const tf = dockDz > 140
                    ? tryWaterExitStepInto(cp[0], cp[1], cp[2], mp[0], mp[1], collider, microOut)
                    : this.tryWalkStep(cp, mp[0], mp[1], collider, microOut);
                  if (tf >= 0 && (tf & EDGE_DROP) === 0 && Math.abs(microOut[2] - mp[2]) < 44) {
                    hitKey = ck;
                    hitMainNode = candidate;
                    hitDockFlags = tf;
                    break;
                  }
                }
              }
            }
          }
          if (hitMainNode >= 0) break;

          for (let d = 0; d < cardDirs.length; d++) {
            const nx = cp[0] + cardDirs[d][0] * microStep;
            const ny = cp[1] + cardDirs[d][1] * microStep;
            let fl = this.trySubStep(cp[0], cp[1], cp[2], nx, ny, collider, microOut);
            if (fl < 0) {
              fl = tryWaterExitStepInto(cp[0], cp[1], cp[2], nx, ny, collider, microOut);
            }
            if (fl >= 0 && (fl & EDGE_DROP) === 0 && microOut[2] - cp[2] >= -44) {
              const np: Vec3 = [microOut[0], microOut[1], microOut[2]];
              const nk = mKey(np);
              if (!microVis.has(nk)) {
                microVis.set(nk, { pos: np, prevKey: ck, rootNodeId: cur.rootNodeId, flags: fl });
                mq.push(nk);
              }
            }
          }
        }

        if (hitKey && hitMainNode >= 0) {
          const chain: { pos: Vec3; flags: number; rootNodeId: number }[] = [];
          let wk: string | null = hitKey;
          while (wk !== null) {
            const entry: MicroBridgeEntry | undefined = microVis.get(wk);
            if (!entry) break;
            chain.push({ pos: entry.pos, flags: entry.flags, rootNodeId: entry.rootNodeId });
            wk = entry.prevKey;
          }
          chain.reverse();
          let prevId = chain[0].rootNodeId;
          for (let ci = 1; ci < chain.length; ci++) {
            const dzPrev = chain[ci].pos[2] - this.nodes[prevId].pos[2];
            const mustKeep =
              ci === chain.length - 1 ||
              (ci & 1) === 0 ||
              Math.abs(dzPrev) > 18 ||
              chain[ci].flags !== 0;
            if (!mustKeep) continue;
            const nextId = addOrGetNode(chain[ci].pos, true);
            if (nextId >= 0 && nextId !== prevId) {
              addEdge(prevId, nextId, chain[ci].flags);
              const dz = this.nodes[nextId].pos[2] - this.nodes[prevId].pos[2];
              if (dz >= -44 && (chain[ci].flags & (EDGE_DROP | EDGE_WATER_EXIT)) === 0) {
                addEdge(nextId, prevId, dz < -18 ? EDGE_JUMP : (chain[ci].flags & EDGE_CROUCH));
              }
              prevId = nextId;
            }
          }
          addEdge(prevId, hitMainNode, hitDockFlags);
          const dzFinal = this.nodes[hitMainNode].pos[2] - this.nodes[prevId].pos[2];
          if (dzFinal >= -44 && (hitDockFlags & (EDGE_DROP | EDGE_WATER_EXIT)) === 0) {
            addEdge(hitMainNode, prevId, dzFinal < -18 ? EDGE_JUMP : (hitDockFlags & EDGE_CROUCH));
          }
        }
      }
    }

    // Refresh SoA node coordinates & spatial grid if micro-bridges added new nodes
    const finalN = this.nodes.length;
    if (finalN !== n) {
      this.nodeX = new Float32Array(finalN);
      this.nodeY = new Float32Array(finalN);
      this.nodeZ = new Float32Array(finalN);
      for (let i = 0; i < finalN; i++) {
        this.nodeX[i] = this.nodes[i].pos[0];
        this.nodeY[i] = this.nodes[i].pos[1];
        this.nodeZ[i] = this.nodes[i].pos[2];
      }
      this.buildSpatialGrid();
    }

    // 4. Pack CSR flat typed arrays for cache-local A*
    let totalEdges = 0;
    for (let i = 0; i < finalN; i++) totalEdges += rawAdj[i].length;
    this.edgeStart = new Int32Array(finalN + 1);
    this.edgeTo = new Int32Array(totalEdges);
    this.edgeCost = new Float32Array(totalEdges);
    this.edgeFlags = new Uint8Array(totalEdges);
    let cursor = 0;
    for (let i = 0; i < finalN; i++) {
      this.edgeStart[i] = cursor;
      const list = rawAdj[i];
      for (let k = 0; k < list.length; k++) {
        this.edgeTo[cursor] = list[k].to;
        this.edgeCost[cursor] = list[k].cost;
        this.edgeFlags[cursor] = list[k].flags;
        cursor++;
      }
    }
    this.edgeStart[finalN] = cursor;

    // 5. Allocate zero-GC A* buffers
    this.seenStamp = new Int32Array(finalN);
    this.closedStamp = new Int32Array(finalN);
    this.cameFrom = new Int32Array(finalN);
    this.cameFlags = new Uint8Array(finalN);
    this.gScore = new Float32Array(finalN);
    this.fScore = new Float32Array(finalN);
    this.openHeap = new Int32Array(finalN * 2 + 8);

    // 6. Compute connected components, cover/bunker peek vectors, and lane/midfield anchors!
    this.analyzeTopologyAndCover(map, collider);
  }

  private buildSpatialGrid(): void {
    const n = this.nodes.length;
    this.gridCell = Math.max(96, Math.round(this.cellSize * 1.4));
    if (n === 0) {
      this.gridMinX = 0;
      this.gridMinY = 0;
      this.gridW = 1;
      this.gridH = 1;
      this.gridStart = new Int32Array(2);
      this.gridNodes = new Int32Array(0);
      return;
    }

    let minGX = Infinity;
    let maxGX = -Infinity;
    let minGY = Infinity;
    let maxGY = -Infinity;
    for (let i = 0; i < n; i++) {
      const gx = Math.floor(this.nodeX[i] / this.gridCell);
      const gy = Math.floor(this.nodeY[i] / this.gridCell);
      if (gx < minGX) minGX = gx;
      if (gx > maxGX) maxGX = gx;
      if (gy < minGY) minGY = gy;
      if (gy > maxGY) maxGY = gy;
    }

    this.gridMinX = minGX;
    this.gridMinY = minGY;
    this.gridW = Math.max(1, maxGX - minGX + 1);
    this.gridH = Math.max(1, maxGY - minGY + 1);
    const numCells = this.gridW * this.gridH;
    const counts = new Int32Array(numCells);

    for (let i = 0; i < n; i++) {
      const ci = (Math.floor(this.nodeY[i] / this.gridCell) - minGY) * this.gridW + (Math.floor(this.nodeX[i] / this.gridCell) - minGX);
      counts[ci]++;
    }

    this.gridStart = new Int32Array(numCells + 1);
    let total = 0;
    for (let c = 0; c < numCells; c++) {
      this.gridStart[c] = total;
      total += counts[c];
    }
    this.gridStart[numCells] = total;

    this.gridNodes = new Int32Array(total);
    const ptr = new Int32Array(this.gridStart.subarray(0, numCells));
    for (let i = 0; i < n; i++) {
      const ci = (Math.floor(this.nodeY[i] / this.gridCell) - minGY) * this.gridW + (Math.floor(this.nodeX[i] / this.gridCell) - minGX);
      this.gridNodes[ptr[ci]++] = i;
    }
  }

  private analyzeTopologyAndCover(map: BspMapData, collider: BspCollider): void {
    const n = this.nodes.length;
    this.componentId = new Int32Array(n);
    this.componentId.fill(-1);
    this.coverScore = new Uint8Array(n);
    this.coverPeekX = new Float32Array(n);
    this.coverPeekY = new Float32Array(n);
    this.lane = new Int8Array(n);
    this.progress = new Float32Array(n);

    if (n === 0) return;

    // Undirected connected component labeling (handles one-way drop ledges cleanly)
    const revAdj: number[][] = Array.from({ length: n }, () => []);
    for (let u = 0; u < n; u++) {
      for (let e = this.edgeStart[u]; e < this.edgeStart[u + 1]; e++) {
        revAdj[this.edgeTo[e]].push(u);
      }
    }

    const q = new Int32Array(n);
    let compCount = 0;
    let largestComp = 0;
    let largestSize = 0;

    for (let i = 0; i < n; i++) {
      if (this.componentId[i] !== -1) continue;
      const cid = compCount++;
      let head = 0;
      let tail = 0;
      this.componentId[i] = cid;
      q[tail++] = i;
      while (head < tail) {
        const u = q[head++];
        for (let e = this.edgeStart[u]; e < this.edgeStart[u + 1]; e++) {
          const v = this.edgeTo[e];
          if (this.componentId[v] === -1) {
            this.componentId[v] = cid;
            q[tail++] = v;
          }
        }
        const rev = revAdj[u];
        for (let k = 0; k < rev.length; k++) {
          const v = rev[k];
          if (this.componentId[v] === -1) {
            this.componentId[v] = cid;
            q[tail++] = v;
          }
        }
      }
      if (tail > largestSize) {
        largestSize = tail;
        largestComp = cid;
      }
    }
    this.mainComponent = largestComp;

    // Compute team anchors for lane & midfield geometry
    const avgOrigin = (pts: Vec3[], fallback: Vec3): Vec3 => {
      if (pts.length === 0) return fallback;
      let sx = 0;
      let sy = 0;
      let sz = 0;
      for (let i = 0; i < pts.length; i++) {
        sx += pts[i][0];
        sy += pts[i][1];
        sz += pts[i][2];
      }
      return [sx / pts.length, sy / pts.length, sz / pts.length];
    };

    const jailEntOrigins: Vec3[] = [];
    for (let i = 0; i < map.entities.length; i++) {
      const e = map.entities[i];
      if (e.origin && e.properties.jail === '1') jailEntOrigins.push(e.origin);
    }
    const isJailSpawn = (o: Vec3): boolean => {
      for (let i = 0; i < jailEntOrigins.length; i++) {
        const j = jailEntOrigins[i];
        if (Math.abs(o[0] - j[0]) < 8 && Math.abs(o[1] - j[1]) < 8 && Math.abs(o[2] - j[2]) < 24) return true;
      }
      return false;
    };

    const collectTeamPts = (teamId: TeamId): Vec3[] => [
      ...map.bases.filter((b) => b.team === teamId).map((b) => b.center),
      ...map.flags.filter((f) => f.team === teamId).map((f) => f.origin),
      ...map.spawns.filter((s) => s.team === teamId && !isJailSpawn(s.origin)).slice(0, 4).map((s) => s.origin),
    ];

    const a1 = avgOrigin(collectTeamPts(1), [map.bounds.mins[0], 0, 32]);
    const a2 = avgOrigin(collectTeamPts(2), [map.bounds.maxs[0], 0, 32]);
    const a3 = avgOrigin(collectTeamPts(3), [0, map.bounds.mins[1], 32]);
    const a4 = avgOrigin(collectTeamPts(4), [0, map.bounds.maxs[1], 32]);
    this.teamAnchors[1] = a1;
    this.teamAnchors[2] = a2;
    this.teamAnchors[3] = a3;
    this.teamAnchors[4] = a4;

    const abX = a2[0] - a1[0];
    const abY = a2[1] - a1[1];
    const abLen = Math.hypot(abX, abY) || 1;
    const ax = abX / abLen;
    const ay = abY / abLen;
    this.axisXY[0] = ax;
    this.axisXY[1] = ay;
    const latX = -ay;
    const latY = ax;

    const isFourTeam = this.activeTeamCount === 4;
    const centerX = isFourTeam ? (a1[0] + a2[0] + a3[0] + a4[0]) * 0.25 : (a1[0] + a2[0]) * 0.5;
    const centerY = isFourTeam ? (a1[1] + a2[1] + a3[1] + a4[1]) * 0.25 : (a1[1] + a2[1]) * 0.5;
    const avgTeamRadius = isFourTeam
      ? Math.max(
          256,
          (Math.hypot(a1[0] - centerX, a1[1] - centerY) +
            Math.hypot(a2[0] - centerX, a2[1] - centerY) +
            Math.hypot(a3[0] - centerX, a3[1] - centerY) +
            Math.hypot(a4[0] - centerX, a4[1] - centerY)) *
            0.25,
        )
      : abLen * 0.5;

    // Measure lateral spread of main-component nodes to calibrate left/mid/right thirds
    const latVals = new Float32Array(n);
    let minLat = Infinity;
    let maxLat = -Infinity;
    for (let i = 0; i < n; i++) {
      const dx = this.nodeX[i] - a1[0];
      const dy = this.nodeY[i] - a1[1];
      const proj = (dx * ax + dy * ay) / abLen;
      const lat = dx * latX + dy * latY;
      this.progress[i] = proj;
      latVals[i] = lat;
      if (this.componentId[i] === largestComp) {
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
      }
    }
    const latCenter = Number.isFinite(minLat) ? (minLat + maxLat) * 0.5 : 0;
    const latHalfSpan = Math.max(120, Number.isFinite(minLat) ? (maxLat - minLat) * 0.5 : 400);

    // Precompute waist/chest bunker cover & lateral peek direction per node
    for (let i = 0; i < n; i++) {
      const relLat = (latVals[i] - latCenter) / latHalfSpan;
      const laneId: -1 | 0 | 1 = relLat < -0.26 ? -1 : relLat > 0.26 ? 1 : 0;
      this.lane[i] = laneId;

      let hits = 0;
      let wallX = 0;
      let wallY = 0;
      const nx = this.nodeX[i];
      const ny = this.nodeY[i];
      const nz = this.nodeZ[i] + 28;
      SCRATCH_P0[0] = nx;
      SCRATCH_P0[1] = ny;
      SCRATCH_P0[2] = nz;

      for (let d = 0; d < COVER_RAY_DIRS.length; d++) {
        const dx = COVER_RAY_DIRS[d][0];
        const dy = COVER_RAY_DIRS[d][1];
        SCRATCH_P1[0] = nx + dx * 76;
        SCRATCH_P1[1] = ny + dy * 76;
        SCRATCH_P1[2] = nz;
        const tr = collider.traceRayInto(SCRATCH_P0, SCRATCH_P1, MASK_SHOT, TR_A);
        if (tr.hit) {
          hits++;
          const w = 1 - tr.fraction + 0.2;
          wallX += dx * w;
          wallY += dy * w;
        }
      }
      this.coverScore[i] = hits;
      if (hits > 0 && hits < 7) {
        // Lateral peek vector runs perpendicular to the nearest bunker wall face!
        const wLen = Math.hypot(wallX, wallY) || 1;
        this.coverPeekX[i] = -wallY / wLen;
        this.coverPeekY[i] = wallX / wLen;
      }

      if (this.componentId[i] !== largestComp) continue;
      if (isFourTeam) {
        const dCenter = Math.hypot(nx - centerX, ny - centerY);
        if (dCenter <= avgTeamRadius * 0.65) {
          this.midfieldByLane[laneId].push(i);
        }
        if (dCenter <= avgTeamRadius * 0.78) {
          this.highGroundNodes.push(i);
        }
        let closestTeam: TeamId = 1;
        let closestDist = Infinity;
        for (let ti = 0; ti < ALL_TEAMS.length; ti++) {
          const tid = ALL_TEAMS[ti];
          const anc = this.teamAnchors[tid];
          const dT = Math.hypot(nx - anc[0], ny - anc[1]);
          if (dT < closestDist) {
            closestDist = dT;
            closestTeam = tid;
          }
        }
        if (closestDist >= avgTeamRadius * 0.2 && closestDist <= avgTeamRadius * 0.72) {
          this.defenseNodes[closestTeam].push(i);
        }
      } else {
        const p = this.progress[i];
        if (p >= 0.28 && p <= 0.72) {
          this.midfieldByLane[laneId].push(i);
        }
        if (p >= 0.22 && p <= 0.78) {
          this.highGroundNodes.push(i);
        }
        if (p >= 0.22 && p <= 0.44) {
          this.defenseNodes[1].push(i);
        } else if (p >= 0.56 && p <= 0.78) {
          this.defenseNodes[2].push(i);
        }
      }
    }

    // Prioritize cover-adjacent bunker positions at the front of each tactical list
    if (isFourTeam) {
      const sortByCenterQuality = (list: number[]) => {
        list.sort((ia, ib) => {
          const covA = this.coverScore[ia] >= 1 && this.coverScore[ia] <= 4 ? 1 : 0;
          const covB = this.coverScore[ib] >= 1 && this.coverScore[ib] <= 4 ? 1 : 0;
          if (covA !== covB) return covB - covA;
          const da = Math.hypot(this.nodeX[ia] - centerX, this.nodeY[ia] - centerY);
          const db = Math.hypot(this.nodeX[ib] - centerX, this.nodeY[ib] - centerY);
          return da - db;
        });
      };
      sortByCenterQuality(this.midfieldByLane[-1]);
      sortByCenterQuality(this.midfieldByLane[0]);
      sortByCenterQuality(this.midfieldByLane[1]);

      const idealDefDist = avgTeamRadius * 0.42;
      for (let ti = 0; ti < ALL_TEAMS.length; ti++) {
        const tid = ALL_TEAMS[ti];
        const anc = this.teamAnchors[tid];
        this.defenseNodes[tid].sort((ia, ib) => {
          const covA = this.coverScore[ia] >= 1 && this.coverScore[ia] <= 4 ? 1 : 0;
          const covB = this.coverScore[ib] >= 1 && this.coverScore[ib] <= 4 ? 1 : 0;
          if (covA !== covB) return covB - covA;
          const da = Math.abs(Math.hypot(this.nodeX[ia] - anc[0], this.nodeY[ia] - anc[1]) - idealDefDist);
          const db = Math.abs(Math.hypot(this.nodeX[ib] - anc[0], this.nodeY[ib] - anc[1]) - idealDefDist);
          return da - db;
        });
      }

      this.highGroundNodes.sort((ia, ib) => {
        const da = Math.hypot(this.nodeX[ia] - centerX, this.nodeY[ia] - centerY);
        const db = Math.hypot(this.nodeX[ib] - centerX, this.nodeY[ib] - centerY);
        const scoreA =
          this.nodeZ[ia] +
          (this.coverScore[ia] >= 1 && this.coverScore[ia] <= 4 ? 36 : 0) -
          (da / avgTeamRadius) * 140;
        const scoreB =
          this.nodeZ[ib] +
          (this.coverScore[ib] >= 1 && this.coverScore[ib] <= 4 ? 36 : 0) -
          (db / avgTeamRadius) * 140;
        return scoreB - scoreA;
      });
    } else {
      const sortByBunkerQuality = (list: number[], idealProgress: number) => {
        list.sort((ia, ib) => {
          const covA = this.coverScore[ia] >= 1 && this.coverScore[ia] <= 4 ? 1 : 0;
          const covB = this.coverScore[ib] >= 1 && this.coverScore[ib] <= 4 ? 1 : 0;
          if (covA !== covB) return covB - covA;
          return Math.abs(this.progress[ia] - idealProgress) - Math.abs(this.progress[ib] - idealProgress);
        });
      };
      sortByBunkerQuality(this.midfieldByLane[-1], 0.5);
      sortByBunkerQuality(this.midfieldByLane[0], 0.5);
      sortByBunkerQuality(this.midfieldByLane[1], 0.5);
      sortByBunkerQuality(this.defenseNodes[1], 0.35);
      sortByBunkerQuality(this.defenseNodes[2], 0.65);

      // Rank elevated midfield power angles (height + waist cover + center control) for Duel mode
      this.highGroundNodes.sort((ia, ib) => {
        const scoreA =
          this.nodeZ[ia] +
          (this.coverScore[ia] >= 1 && this.coverScore[ia] <= 4 ? 36 : 0) -
          Math.abs(this.progress[ia] - 0.5) * 180;
        const scoreB =
          this.nodeZ[ib] +
          (this.coverScore[ib] >= 1 && this.coverScore[ib] <= 4 ? 36 : 0) -
          Math.abs(this.progress[ib] - 0.5) * 180;
        return scoreB - scoreA;
      });
    }

    // Fallback if a map's geometry is asymmetric
    if (this.midfieldByLane[0].length === 0) {
      for (let i = 0; i < n; i++) {
        if (this.componentId[i] === largestComp) this.midfieldByLane[0].push(i);
      }
    }
    if (this.midfieldByLane[-1].length === 0) this.midfieldByLane[-1].push(...this.midfieldByLane[0]);
    if (this.midfieldByLane[1].length === 0) this.midfieldByLane[1].push(...this.midfieldByLane[0]);
    if (this.highGroundNodes.length === 0) this.highGroundNodes.push(...this.midfieldByLane[0]);
    if (isFourTeam) {
      for (let ti = 0; ti < ALL_TEAMS.length; ti++) {
        const tid = ALL_TEAMS[ti];
        if (this.defenseNodes[tid].length === 0) {
          this.defenseNodes[tid].push(...this.midfieldByLane[0].slice(0, 12));
        }
      }
    }
  }

  nearestNode(pos: Vec3, requiredComponent = -1): number {
    const n = this.nodes.length;
    if (n === 0) return -1;
    const px = pos[0];
    const py = pos[1];
    const pz = pos[2];

    const gx = Math.floor(px / this.gridCell) - this.gridMinX;
    const gy = Math.floor(py / this.gridCell) - this.gridMinY;

    let best = -1;
    let bestSq = Infinity;

    // Fast O(1) 3x3 spatial cell search
    for (let oy = -1; oy <= 1; oy++) {
      const cy = gy + oy;
      if (cy < 0 || cy >= this.gridH) continue;
      const row = cy * this.gridW;
      for (let ox = -1; ox <= 1; ox++) {
        const cx = gx + ox;
        if (cx < 0 || cx >= this.gridW) continue;
        const ci = row + cx;
        for (let k = this.gridStart[ci]; k < this.gridStart[ci + 1]; k++) {
          const idx = this.gridNodes[k];
          if (requiredComponent >= 0 && this.componentId[idx] !== requiredComponent) continue;
          const dx = this.nodeX[idx] - px;
          const dy = this.nodeY[idx] - py;
          const rawDz = this.nodeZ[idx] - pz;
          const dz = rawDz > 46 ? rawDz * 4.8 : rawDz * 1.7;
          const dSq = dx * dx + dy * dy + dz * dz;
          if (dSq < bestSq) {
            bestSq = dSq;
            best = idx;
          }
        }
      }
    }

    if (best !== -1) return best;

    // Rare fallback: full scan if point lies outside 3x3 neighborhood
    for (let i = 0; i < n; i++) {
      if (requiredComponent >= 0 && this.componentId[i] !== requiredComponent) continue;
      const dx = this.nodeX[i] - px;
      const dy = this.nodeY[i] - py;
      const rawDz = this.nodeZ[i] - pz;
      const dz = rawDz > 46 ? rawDz * 4.8 : rawDz * 1.7;
      const dSq = dx * dx + dy * dy + dz * dz;
      if (dSq < bestSq) {
        bestSq = dSq;
        best = i;
      }
    }
    return best;
  }

  /**
   * Picks the closest nav node with unobstructed line-of-sight from `pos` so bots never
   * anchor A* onto a node sitting behind a solid castle/bunker wall or up on an unreachable ledge!
   */
  nearestVisibleNode(pos: Vec3, requiredComponent = -1): number {
    const n = this.nodes.length;
    if (n === 0) return -1;
    const px = pos[0];
    const py = pos[1];
    const pz = pos[2];

    const gx = Math.floor(px / this.gridCell) - this.gridMinX;
    const gy = Math.floor(py / this.gridCell) - this.gridMinY;

    let bestVis = -1;
    let bestVisSq = Infinity;
    let bestAny = -1;
    let bestAnySq = Infinity;
    let rayBudget = 6;

    SCRATCH_P0[0] = px;
    SCRATCH_P0[1] = py;
    SCRATCH_P0[2] = pz + 18;

    for (let oy = -1; oy <= 1; oy++) {
      const cy = gy + oy;
      if (cy < 0 || cy >= this.gridH) continue;
      const row = cy * this.gridW;
      for (let ox = -1; ox <= 1; ox++) {
        const cx = gx + ox;
        if (cx < 0 || cx >= this.gridW) continue;
        const ci = row + cx;
        for (let k = this.gridStart[ci]; k < this.gridStart[ci + 1]; k++) {
          const idx = this.gridNodes[k];
          if (requiredComponent >= 0 && this.componentId[idx] !== requiredComponent) continue;
          const nx = this.nodeX[idx];
          const ny = this.nodeY[idx];
          const nz = this.nodeZ[idx];
          const dx = nx - px;
          const dy = ny - py;
          const rawDz = nz - pz;
          const dz = rawDz > 46 ? rawDz * 4.8 : rawDz * 1.7;
          const dSq = dx * dx + dy * dy + dz * dz;
          if (dSq < bestAnySq) {
            bestAnySq = dSq;
            bestAny = idx;
          }
          if (rayBudget > 0 && dSq < bestVisSq && rawDz < 56 && rawDz > -112) {
            rayBudget--;
            SCRATCH_P1[0] = nx;
            SCRATCH_P1[1] = ny;
            SCRATCH_P1[2] = nz + 18;
            const tr = this.collider.traceRayInto(SCRATCH_P0, SCRATCH_P1, MASK_PLAYERSOLID, TR_A);
            if (!tr.hit) {
              bestVisSq = dSq;
              bestVis = idx;
            }
          }
        }
      }
    }

    if (bestVis !== -1) return bestVis;
    if (bestAny !== -1) return bestAny;
    return this.nearestNode(pos, requiredComponent);
  }

  /**
   * Fast O(1) spatial-grid search for a cover-adjacent nav node in `[minRadius..maxRadius]`
   * around `(cx, cy, cz)`, biased toward `(biasDirX, biasDirY)` (used by KOTH anchors & Siege defenders).
   * Avoids tight 6+ wall corners/doorway pockets so anchors never wedge against angled bunkers.
   */
  findCoverNodeInRing(
    cx: number,
    cy: number,
    cz: number,
    minRadius: number,
    maxRadius: number,
    biasDirX: number,
    biasDirY: number,
    seed: number,
    requiredComponent = -1,
  ): number {
    const n = this.nodes.length;
    if (n === 0) return -1;

    const minSq = minRadius * minRadius;
    const maxSq = maxRadius * maxRadius;
    const midR = (minRadius + maxRadius) * 0.5;
    const bLen = Math.hypot(biasDirX, biasDirY);
    const bdx = bLen > 0.001 ? biasDirX / bLen : 0;
    const bdy = bLen > 0.001 ? biasDirY / bLen : 0;

    const cellRadius = Math.max(1, Math.min(6, Math.ceil(maxRadius / this.gridCell) + 1));
    const gx = Math.floor(cx / this.gridCell) - this.gridMinX;
    const gy = Math.floor(cy / this.gridCell) - this.gridMinY;

    let bestIdx = -1;
    let bestScore = -Infinity;

    for (let oy = -cellRadius; oy <= cellRadius; oy++) {
      const cyCell = gy + oy;
      if (cyCell < 0 || cyCell >= this.gridH) continue;
      const row = cyCell * this.gridW;
      for (let ox = -cellRadius; ox <= cellRadius; ox++) {
        const cxCell = gx + ox;
        if (cxCell < 0 || cxCell >= this.gridW) continue;
        const ci = row + cxCell;
        for (let k = this.gridStart[ci]; k < this.gridStart[ci + 1]; k++) {
          const idx = this.gridNodes[k];
          if (requiredComponent >= 0 && this.componentId[idx] !== requiredComponent) continue;
          const dx = this.nodeX[idx] - cx;
          const dy = this.nodeY[idx] - cy;
          const dSq = dx * dx + dy * dy;
          if (dSq < minSq || dSq > maxSq) continue;
          const dz = this.nodeZ[idx] - cz;
          if (dz > 160 || dz < -160) continue;

          const dist = Math.sqrt(dSq) || 1;
          const cov = this.coverScore[idx];
          const covBonus = cov >= 1 && cov <= 4 ? 95 : cov === 5 ? 20 : cov >= 6 ? -40 : 0;
          const alignBonus = bLen > 0.001 ? ((dx * bdx + dy * bdy) / dist) * 70 : 0;
          const ringFit = -Math.abs(dist - midR) * 0.22;
          const elevBonus = dz > 16 ? Math.min(28, dz * 0.25) : 0;
          const jitter = (((idx * 37 + seed * 17) & 15) - 7) * 3.5;
          const score = covBonus + alignBonus + ringFit + elevBonus + jitter;
          if (score > bestScore) {
            bestScore = score;
            bestIdx = idx;
          }
        }
      }
    }
    return bestIdx;
  }

  pickMidfieldNodeForLane(lane: -1 | 0 | 1, seed: number): number {
    const list = this.midfieldByLane[lane];
    if (list.length === 0) return -1;
    const span = Math.min(list.length, 10);
    return list[Math.abs(seed) % span];
  }

  /**
   * Zero-GC binary-heap A* writing node IDs & edge flags directly into caller's preallocated buffers.
   * Returns number of waypoints written (0 if direct move to goal).
   */
  findPathInto(
    startPos: Vec3,
    goalPos: Vec3,
    outIds: Int32Array,
    outFlags: Uint8Array,
    preferredLane: -1 | 0 | 1 | 99 = 99,
  ): number {
    const nCount = this.nodes.length;
    if (nCount === 0) return 0;

    // Copy inputs before any scratch-using helper (nearestVisibleNode uses SCRATCH_P0/P1)
    const sx = startPos[0];
    const sy = startPos[1];
    const sz = startPos[2];
    SCRATCH_GOAL[0] = goalPos[0];
    SCRATCH_GOAL[1] = goalPos[1];
    SCRATCH_GOAL[2] = goalPos[2];

    const startIdx = this.nearestVisibleNode(startPos);
    if (startIdx < 0) return 0;
    const startComp = this.componentId[startIdx];
    const goalIdx = this.nearestNode(SCRATCH_GOAL, startComp);
    if (goalIdx < 0 || startIdx === goalIdx) return 0;

    let stamp = ++this.searchStamp;
    if (stamp === 0x7fffffff) {
      this.seenStamp.fill(0);
      this.closedStamp.fill(0);
      stamp = this.searchStamp = 1;
    }

    const seen = this.seenStamp;
    const closed = this.closedStamp;
    const cameFrom = this.cameFrom;
    const cameFlags = this.cameFlags;
    const gScore = this.gScore;
    const fScore = this.fScore;
    const heap = this.openHeap;
    const nodeX = this.nodeX;
    const nodeY = this.nodeY;
    const nodeZ = this.nodeZ;
    const laneArr = this.lane;
    const edgeStart = this.edgeStart;
    const edgeTo = this.edgeTo;
    const edgeCost = this.edgeCost;
    const edgeFlags = this.edgeFlags;

    const gx = nodeX[goalIdx];
    const gy = nodeY[goalIdx];
    const gz = nodeZ[goalIdx];

    seen[startIdx] = stamp;
    cameFrom[startIdx] = -1;
    cameFlags[startIdx] = 0;
    gScore[startIdx] = 0;
    const sdx = nodeX[startIdx] - gx;
    const sdy = nodeY[startIdx] - gy;
    const sdz = nodeZ[startIdx] - gz;
    const startH = Math.sqrt(sdx * sdx + sdy * sdy + sdz * sdz);
    fScore[startIdx] = startH;

    let heapSize = 0;
    const heapCap = heap.length;
    const pushHeap = (nodeIdx: number) => {
      if (heapSize >= heapCap) return;
      let i = heapSize++;
      heap[i] = nodeIdx;
      while (i > 0) {
        const parent = (i - 1) >> 1;
        if (fScore[heap[parent]] <= fScore[heap[i]]) break;
        const tmp = heap[parent];
        heap[parent] = heap[i];
        heap[i] = tmp;
        i = parent;
      }
    };
    const popHeap = (): number => {
      const top = heap[0];
      heapSize--;
      if (heapSize > 0) {
        heap[0] = heap[heapSize];
        let i = 0;
        for (;;) {
          const l = (i << 1) + 1;
          const r = l + 1;
          let smallest = i;
          if (l < heapSize && fScore[heap[l]] < fScore[heap[smallest]]) smallest = l;
          if (r < heapSize && fScore[heap[r]] < fScore[heap[smallest]]) smallest = r;
          if (smallest === i) break;
          const tmp = heap[i];
          heap[i] = heap[smallest];
          heap[smallest] = tmp;
          i = smallest;
        }
      }
      return top;
    };

    pushHeap(startIdx);
    let bestReached = startIdx;
    let bestReachedDist = startH;
    let expansions = 0;
    const dense = nCount > 1000;
    const maxExpansions = Math.min(nCount, dense ? 1400 : 800);
    const hWeight = dense ? 1.22 : 1.15;
    const lanePenalty = this.cellSize >= 104 ? 1.05 : 1.14;

    while (heapSize > 0 && expansions < maxExpansions) {
      const current = popHeap();
      if (closed[current] === stamp) continue;
      if (current === goalIdx) {
        bestReached = current;
        break;
      }
      closed[current] = stamp;
      expansions++;

      const cdx = nodeX[current] - gx;
      const cdy = nodeY[current] - gy;
      const cdz = nodeZ[current] - gz;
      const curH = Math.sqrt(cdx * cdx + cdy * cdy + cdz * cdz);
      if (curH < bestReachedDist) {
        bestReachedDist = curH;
        bestReached = current;
      }

      const curG = gScore[current];
      const eEnd = edgeStart[current + 1];
      for (let e = edgeStart[current]; e < eEnd; e++) {
        const nb = edgeTo[e];
        if (closed[nb] === stamp) continue;
        let stepCost = edgeCost[e];
        if (preferredLane !== 99 && laneArr[nb] !== preferredLane) {
          stepCost *= lanePenalty;
        }
        const tentative = curG + stepCost;
        if (seen[nb] !== stamp || tentative < gScore[nb]) {
          seen[nb] = stamp;
          cameFrom[nb] = current;
          cameFlags[nb] = edgeFlags[e];
          gScore[nb] = tentative;
          const ndx = nodeX[nb] - gx;
          const ndy = nodeY[nb] - gy;
          const ndz = nodeZ[nb] - gz;
          fScore[nb] = tentative + Math.sqrt(ndx * ndx + ndy * ndy + ndz * ndz) * hWeight;
          pushHeap(nb);
        }
      }
    }

    if (bestReached === startIdx) return 0;

    // Search is done. The heap has room for the whole parent chain, even on
    // routes longer than a bot's waypoint window. Retain the start of the path
    // so a short buffer never sends a bot straight at a distant wall.
    let length = 0;
    for (let cur = bestReached; cur !== -1 && cur !== startIdx; cur = cameFrom[cur]) {
      heap[length++] = cur;
    }

    // Keep startIdx as first waypoint when bot is offset from it (>48u) so bots round doorways cleanly!
    const distToStartSq =
      (nodeX[startIdx] - sx) * (nodeX[startIdx] - sx) +
      (nodeY[startIdx] - sy) * (nodeY[startIdx] - sy) +
      (nodeZ[startIdx] - sz) * (nodeZ[startIdx] - sz) * 0.25;
    if (distToStartSq > 48 * 48) heap[length++] = startIdx;
    const count = Math.min(length, outIds.length, outFlags.length);
    for (let i = 0; i < count; i++) {
      const node = heap[length - 1 - i];
      outIds[i] = node;
      outFlags[i] = cameFlags[node];
    }
    return count;
  }

  findPath(startPos: Vec3, goalPos: Vec3): Vec3[] {
    const ids = new Int32Array(MAX_PATH_LEN);
    const flags = new Uint8Array(MAX_PATH_LEN);
    const count = this.findPathInto(startPos, goalPos, ids, flags);
    if (count === 0) return [goalPos];
    const path: Vec3[] = new Array(count + 1);
    for (let i = 0; i < count; i++) {
      path[i] = this.nodes[ids[i]].pos;
    }
    path[count] = goalPos;
    return path;
  }
}
