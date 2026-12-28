import * as THREE from 'three/webgpu';
import {
  Fn,
  attribute,
  clamp,
  cos,
  float,
  fract,
  mix,
  positionLocal,
  pow,
  sin,
  smoothstep,
  step,
  uniform,
  uv,
  vec3,
  vec4,
} from 'three/tsl';
import {
  BspFace,
  BspMapData,
  SURF_NODRAW,
  SURF_SKY,
  TeamColor,
} from '@dp3/bsp';
import { Q2_TO_M } from '../../render/bspMesh.js';

// ============================================================================
// Round 6 Lane M — 4-Team Flag Base Ground Halos (WebGPU / TSL)
//
// Single-draw-call `InstancedBufferGeometry` + `InstancedBufferAttribute`
// rendering crisp team-colored ground capture rings (+0.035m above exact BSP
// floor, zero Z-fighting) and low-profile `ULTRA` upward perimeter shimmer
// (`height <= 0.85m`, `max shimmer alpha <= 0.26`) for 1-flag, 2-flag, and
// 4-flag DP2 arenas (`pbcup`, `blitz`, `castle1`, `midnight2`, `midnight`,
// `propaint1`).
//
// Hard three@0.175.0 WebGPU/TSL invariants:
// - Strictly `'three/webgpu'` + `'three/tsl'`
// - ZERO `InstancedMesh`
// - ZERO top-level `If(...)` (100% branchless `Fn(() => ...)()`)
// - Strictly `0.00ms` when `activeCount === 0` (`mesh.visible = false`)
// ============================================================================

export type FlagBeaconPreset = 'esports' | 'ultra' | 'raw';

export type FlagBeaconTeamColor = TeamColor | 'neutral';

export type FlagBeaconKind = 'base' | 'flag';

export interface FlagBeaconRecord {
  /** Stable identifier (`'base_team_1'`, `'flag_0'`, etc.). */
  id: string;
  /** Optional linked BSP flag id when a home flag deduplicated into a capture base. */
  linkedFlagId: string | null;
  /** Whether this pad originated from a capture base zone or standalone flag point. */
  kind: FlagBeaconKind;
  /** Team number (`0` = neutral center pad, `1..4` = team pad). */
  team: 0 | 1 | 2 | 3 | 4;
  /** Resolved semantic team color (`red`, `blue`, `purple`, `yellow`, or `neutral`). */
  color: FlagBeaconTeamColor;
  /** Resolved 24-bit RGB hex color matching DP3 team/flag palette. */
  colorHex: number;
  /** World position in Three.js Y-up meters (already lifted `+0.035m` above exact BSP floor). */
  positionThree: [number, number, number];
  /** Outer ground ring radius in meters. */
  radiusMeters: number;
  /** Max `ULTRA` upward perimeter shimmer height in meters (`<= 0.85m`). */
  haloHeightMeters: number;
}

export interface FlagBaseState {
  /** Optional beacon or linked flag id (e.g. `'flag_0'`, `'base_team_1'`). */
  id?: string;
  /** Optional team number (`0` = neutral, `1..4` = team). Matches pads on that team if `id` omitted. */
  team?: 0 | 1 | 2 | 3 | 4;
  /** Optional filter restricting match to `'base'` or `'flag'` pads. */
  kind?: FlagBeaconKind;
  /** Live flag state (`'home'`: crisp steady ring; `'carried'`: alert shimmer; `'dropped'`: urgent pulse). */
  flagState?: 'home' | 'carried' | 'dropped';
  /** True when the local player is carrying an enemy/neutral flag and can score at this base! */
  isScoreTarget?: boolean;
  /** Optional explicit pulse intensity multiplier `[0..2]`. */
  pulseBoost?: number;
  /** Optional live color override. */
  color?: FlagBeaconTeamColor;
}

export interface FlagBeaconOptions {
  /** Maximum instanced beacons supported in the single draw call (default: `16`). */
  maxBeacons?: number;
  /** Initial rendering quality preset (default: `'esports'`). */
  preset?: FlagBeaconPreset;
  /** Vertical elevation above exact BSP floor in meters to eliminate Z-fighting (default: `0.035`). */
  floorLiftMeters?: number;
  /** Horizontal deduplication radius in meters when merging overlapping base + flag pads (default: `1.5`). */
  dedupHorizontalMeters?: number;
  /** Maximum vertical shimmer halo height in meters (`ULTRA` only, clamped `<= 0.85`, default: `0.78`). */
  maxHaloHeightMeters?: number;
  /** Radial tessellation segments per beacon (default: `48`). */
  ringSegments?: number;
}

export interface FlagBeaconStats {
  preset: FlagBeaconPreset;
  activeCount: number;
  maxBeacons: number;
  visible: boolean;
  drawCalls: number;
  mapName: string | null;
  beacons: readonly FlagBeaconRecord[];
}

export const DEFAULT_MAX_FLAG_BEACONS = 16;
export const DEFAULT_BEACON_FLOOR_LIFT_M = 0.035;
export const MAX_BEACON_HALO_HEIGHT_M = 0.85;
export const MAX_BEACON_SHIMMER_ALPHA = 0.26;

/** Authentic DP3-Web team & neutral gold hex palette (harmonized with `paintVfx.ts` & CTF flags). */
export const FLAG_BEACON_COLOR_HEX: Readonly<Record<FlagBeaconTeamColor, number>> = {
  red: 0xff3b4d,
  blue: 0x2ea8ff,
  purple: 0xb65cff,
  yellow: 0xffcf33,
  neutral: 0xffc83d,
};

const NON_FLOOR_TEX_RE = /(^|\/|[_-])(trigger|clip|hint|skip|origin|nodraw|sky|playerclip)/i;

function resolveBeaconColor(
  team: number,
  teamColors?: { 1: TeamColor; 2: TeamColor; 3?: TeamColor; 4?: TeamColor },
): FlagBeaconTeamColor {
  if (team === 0) return 'neutral';
  if (team === 1) return teamColors?.[1] ?? 'red';
  if (team === 2) return teamColors?.[2] ?? 'blue';
  if (team === 3) return teamColors?.[3] ?? 'purple';
  if (team === 4) return teamColors?.[4] ?? 'yellow';
  return 'neutral';
}

function qualityModeFromPreset(preset: FlagBeaconPreset): number {
  if (preset === 'ultra') return 2.0;
  if (preset === 'esports') return 1.0;
  return 0.0;
}

// ============================================================================
// 1. Exact Convex-Polygon BSP Floor Projection (Zero Buried or Floating Rings!)
// ============================================================================

function pointInPolygonXY(face: BspFace, x: number, y: number): boolean {
  const verts = face.vertices;
  const n = verts.length;
  if (n < 3) return false;

  let hasPos = false;
  let hasNeg = false;
  const eps = 1.0; // 1 Q2 unit (~3cm) boundary tolerance for bases touching brush seams

  for (let i = 0; i < n; i++) {
    const a = verts[i];
    const b = verts[(i + 1) % n];
    const cross = (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]);
    if (cross > eps) hasPos = true;
    else if (cross < -eps) hasNeg = true;
    if (hasPos && hasNeg) return false;
  }
  return true;
}

/**
 * Projects `(q2X, q2Y)` straight down onto the highest valid upward-facing BSP floor polygon
 * inside `[zMinSearch, zMaxSearch]` (handling tilted floors via exact plane evaluation!).
 * Prevents buried base triggers (`pbcup` minsZ=128 vs floorZ=176, `blitz` minsZ=-8) and floating
 * flag pads (`blitz` origZ=16 vs floorZ=-8, `midnight2` minsZ=464 vs floorZ=448).
 */
export function resolveBspFloorZQ2(
  map: BspMapData,
  q2X: number,
  q2Y: number,
  zMaxSearch: number,
  zMinSearch: number,
  fallbackZ: number,
): number {
  if (!Array.isArray(map.faces) || map.faces.length === 0) return fallbackZ;

  let bestExactZ = -Infinity;
  let bestBboxZ = -Infinity;

  for (let i = 0; i < map.faces.length; i++) {
    const face = map.faces[i];
    if (!face || !face.normal || face.normal[2] < 0.7) continue;
    if ((face.surfaceFlags & (SURF_SKY | SURF_NODRAW)) !== 0) continue;
    if (face.texture && NON_FLOOR_TEX_RE.test(face.texture)) continue;

    const verts = face.vertices;
    const n = verts.length;
    if (n < 3) continue;

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (let k = 0; k < n; k++) {
      const v = verts[k];
      if (v[0] < minX) minX = v[0];
      if (v[0] > maxX) maxX = v[0];
      if (v[1] < minY) minY = v[1];
      if (v[1] > maxY) maxY = v[1];
    }
    if (q2X < minX - 1.5 || q2X > maxX + 1.5 || q2Y < minY - 1.5 || q2Y > maxY + 1.5) continue;

    // Exact plane height at (q2X, q2Y)
    const v0 = verts[0];
    const nz = face.normal[2];
    const planeZ =
      v0[2] - (face.normal[0] * (q2X - v0[0]) + face.normal[1] * (q2Y - v0[1])) / nz;

    if (!Number.isFinite(planeZ) || planeZ > zMaxSearch || planeZ < zMinSearch) continue;

    if (pointInPolygonXY(face, q2X, q2Y)) {
      if (planeZ > bestExactZ) bestExactZ = planeZ;
    } else if (planeZ > bestBboxZ) {
      bestBboxZ = planeZ;
    }
  }

  if (Number.isFinite(bestExactZ)) return bestExactZ;
  if (Number.isFinite(bestBboxZ)) return bestBboxZ;
  return fallbackZ;
}

/**
 * Extracts deduplicated capture bases and flag pads from any DP2 `BspMapData`
 * (2-flag `pbcup`/`midnight2`, 1-flag `blitz`, 4-flag `castle1`/`midnight`/`propaint1`,
 * plus any extra 4-team entities `teamnumber: 3 | 4`), snapped cleanly onto exact BSP floors.
 */
export function extractMapFlagBeacons(
  map: BspMapData | null | undefined,
  options?: {
    maxBeacons?: number;
    floorLiftMeters?: number;
    dedupHorizontalMeters?: number;
    maxHaloHeightMeters?: number;
  },
): FlagBeaconRecord[] {
  if (!map) return [];

  const maxBeacons = Math.max(1, Math.min(64, Math.floor(options?.maxBeacons ?? DEFAULT_MAX_FLAG_BEACONS)));
  const floorLiftM = Math.max(0.01, Math.min(0.15, options?.floorLiftMeters ?? DEFAULT_BEACON_FLOOR_LIFT_M));
  const dedupHorizM = Math.max(0.25, Math.min(4.0, options?.dedupHorizontalMeters ?? 1.5));
  const dedupHorizSq = dedupHorizM * dedupHorizM;
  const dedupVertM = 2.5;
  const maxHaloH = Math.max(0.25, Math.min(MAX_BEACON_HALO_HEIGHT_M, options?.maxHaloHeightMeters ?? 0.78));

  const records: FlagBeaconRecord[] = [];
  const baseTeamCounts = new Map<number, number>();

  const findNearbyRecord = (x: number, y: number, z: number): FlagBeaconRecord | null => {
    for (let i = 0; i < records.length; i++) {
      const r = records[i];
      const dx = r.positionThree[0] - x;
      const dz = r.positionThree[2] - z;
      const dy = Math.abs(r.positionThree[1] - y);
      if (dx * dx + dz * dz <= dedupHorizSq && dy <= dedupVertM) {
        return r;
      }
    }
    return null;
  };

  // 1. Capture bases (`map.bases`) first — they carry real horizontal footprint bounds!
  if (Array.isArray(map.bases)) {
    for (let i = 0; i < map.bases.length && records.length < maxBeacons; i++) {
      const base = map.bases[i];
      if (!base || !base.center || !base.mins || !base.maxs) continue;

      const q2X = base.center[0];
      const q2Y = base.center[1];
      const floorZQ2 = resolveBspFloorZQ2(
        map,
        q2X,
        q2Y,
        Math.max(base.center[2] + 16, base.mins[2] + 64),
        base.mins[2] - 48,
        base.mins[2],
      );

      const xThree = q2X * Q2_TO_M;
      const yThree = floorZQ2 * Q2_TO_M + floorLiftM;
      const zThree = -q2Y * Q2_TO_M;

      if (findNearbyRecord(xThree, yThree, zThree)) continue;

      const spanXM = Math.abs(base.maxs[0] - base.mins[0]) * Q2_TO_M;
      const spanZM = Math.abs(base.maxs[1] - base.mins[1]) * Q2_TO_M;
      const rawRadiusM = Math.max(spanXM, spanZM) * 0.42;
      const radiusM = Math.max(1.15, Math.min(2.35, Number.isFinite(rawRadiusM) ? rawRadiusM : 1.45));

      const team = (base.team >= 0 && base.team <= 4 ? base.team : 1) as 0 | 1 | 2 | 3 | 4;
      const color = resolveBeaconColor(team, map.teamColors);
      const teamIdx = baseTeamCounts.get(team) ?? 0;
      baseTeamCounts.set(team, teamIdx + 1);

      records.push({
        id: teamIdx === 0 ? `base_team_${team}` : `base_team_${team}_${teamIdx}`,
        linkedFlagId: null,
        kind: 'base',
        team,
        color,
        colorHex: FLAG_BEACON_COLOR_HEX[color],
        positionThree: [xThree, yThree, zThree],
        radiusMeters: radiusM,
        haloHeightMeters: maxHaloH,
      });
    }
  }

  // 2. Neutral & team flag pads (`map.flags`), deduplicated within 1.5m horizontally & 2.5m vertically
  if (Array.isArray(map.flags)) {
    for (let i = 0; i < map.flags.length; i++) {
      const fl = map.flags[i];
      if (!fl || !fl.origin) continue;

      const q2X = fl.origin[0];
      const q2Y = fl.origin[1];
      const floorZQ2 = resolveBspFloorZQ2(
        map,
        q2X,
        q2Y,
        fl.origin[2] + 8,
        fl.origin[2] - 80,
        fl.origin[2] - 16,
      );

      const xThree = q2X * Q2_TO_M;
      const yThree = floorZQ2 * Q2_TO_M + floorLiftM;
      const zThree = -q2Y * Q2_TO_M;

      const existing = findNearbyRecord(xThree, yThree, zThree);
      if (existing) {
        if (!existing.linkedFlagId) {
          existing.linkedFlagId = fl.id;
        }
        continue;
      }

      if (records.length >= maxBeacons) break;

      const team = (fl.team >= 0 && fl.team <= 4 ? fl.team : 0) as 0 | 1 | 2 | 3 | 4;
      const color = resolveBeaconColor(team, map.teamColors);
      const isNeutral = team === 0;

      records.push({
        id: fl.id || `flag_${i}`,
        linkedFlagId: fl.id || `flag_${i}`,
        kind: 'flag',
        team,
        color,
        colorHex: FLAG_BEACON_COLOR_HEX[color],
        positionThree: [xThree, yThree, zThree],
        radiusMeters: isNeutral ? 1.32 : 1.16,
        haloHeightMeters: isNeutral ? Math.min(maxHaloH, 0.82) : Math.min(maxHaloH, 0.68),
      });
    }
  }

  // 3. Extra 4-team BSP entities (`teamnumber: 3 | 4`) if present in raw entity lump
  if (Array.isArray(map.entities) && records.length < maxBeacons) {
    for (let i = 0; i < map.entities.length && records.length < maxBeacons; i++) {
      const ent = map.entities[i];
      if (!ent || !ent.origin) continue;
      const cn = (ent.classname || '').toLowerCase();
      if (!cn.includes('flag') && !cn.includes('capture')) continue;
      const tNum = ent.teamnumber ?? Number.parseInt(ent.properties?.teamnumber ?? '', 10);
      if (tNum !== 3 && tNum !== 4) continue;

      const q2X = ent.origin[0];
      const q2Y = ent.origin[1];
      const floorZQ2 = resolveBspFloorZQ2(
        map,
        q2X,
        q2Y,
        ent.origin[2] + 8,
        ent.origin[2] - 80,
        ent.origin[2] - 16,
      );
      const xThree = q2X * Q2_TO_M;
      const yThree = floorZQ2 * Q2_TO_M + floorLiftM;
      const zThree = -q2Y * Q2_TO_M;
      if (findNearbyRecord(xThree, yThree, zThree)) continue;

      const color = resolveBeaconColor(tNum, map.teamColors);
      records.push({
        id: `flag_team_${tNum}_${records.length}`,
        linkedFlagId: null,
        kind: cn.includes('capture') ? 'base' : 'flag',
        team: tNum,
        color,
        colorHex: FLAG_BEACON_COLOR_HEX[color],
        positionThree: [xThree, yThree, zThree],
        radiusMeters: 1.24,
        haloHeightMeters: Math.min(maxHaloH, 0.72),
      });
    }
  }

  return records;
}

// ============================================================================
// 2. Single-Draw-Call Combined Ground Ring + Perimeter Curtain Geometry
// ============================================================================

/**
 * Builds ONE single welded `InstancedBufferGeometry` containing BOTH:
 * - **Part A (`uv.y` in `[0.0, 1.0]`):** Flat horizontal ground annulus (`r` from `0.36` to `1.06`, `y = 0`).
 * - **Part B (`uv.y` in `[2.0, 3.0]`):** Low-profile vertical perimeter shimmer curtain (`r = 0.96`, `y` in `[0.0, 1.0]`).
 *
 * Uses 3 base attributes (`position`, `normal`, `uv`) + 3 instanced attributes (`aBeaconPosScale`,
 * `aBeaconColor`, `aBeaconState`) = **6 vertex buffers total** (<= 8 WebGPU limit, ZERO `InstancedMesh`!).
 */
function createCombinedBeaconInstancedGeometry(segments: number): THREE.InstancedBufferGeometry {
  const segs = Math.max(16, Math.min(96, Math.round(segments)));
  const ringVerts = (segs + 1) * 2;
  const curtainVerts = (segs + 1) * 2;
  const totalVerts = ringVerts + curtainVerts;

  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const uvs = new Float32Array(totalVerts * 2);
  const indices: number[] = [];

  const innerR = 0.36;
  const outerR = 1.06;
  const curtainR = 0.96;

  // Part A: Flat ground annulus (`y = 0`, `uv.y` = 0 inner .. 1 outer)
  let vCursor = 0;
  for (let i = 0; i <= segs; i++) {
    const u = i / segs;
    const angle = u * Math.PI * 2;
    const cx = Math.cos(angle);
    const sz = Math.sin(angle);

    // Inner vertex
    positions[vCursor * 3] = cx * innerR;
    positions[vCursor * 3 + 1] = 0;
    positions[vCursor * 3 + 2] = sz * innerR;
    normals[vCursor * 3] = 0;
    normals[vCursor * 3 + 1] = 1;
    normals[vCursor * 3 + 2] = 0;
    uvs[vCursor * 2] = u;
    uvs[vCursor * 2 + 1] = 0.0;
    vCursor++;

    // Outer vertex
    positions[vCursor * 3] = cx * outerR;
    positions[vCursor * 3 + 1] = 0;
    positions[vCursor * 3 + 2] = sz * outerR;
    normals[vCursor * 3] = 0;
    normals[vCursor * 3 + 1] = 1;
    normals[vCursor * 3 + 2] = 0;
    uvs[vCursor * 2] = u;
    uvs[vCursor * 2 + 1] = 1.0;
    vCursor++;
  }

  for (let i = 0; i < segs; i++) {
    const a = i * 2;
    const b = a + 1;
    const c = a + 2;
    const d = a + 3;
    indices.push(a, c, b, b, c, d);
  }

  // Part B: Low-profile upward perimeter shimmer curtain (`y` = 0..1, `uv.y` = 2.0 bottom .. 3.0 top)
  const curtainBaseVert = vCursor;
  for (let i = 0; i <= segs; i++) {
    const u = i / segs;
    const angle = u * Math.PI * 2;
    const cx = Math.cos(angle);
    const sz = Math.sin(angle);

    // Bottom edge (flush with ground ring)
    positions[vCursor * 3] = cx * curtainR;
    positions[vCursor * 3 + 1] = 0.0;
    positions[vCursor * 3 + 2] = sz * curtainR;
    normals[vCursor * 3] = cx;
    normals[vCursor * 3 + 1] = 0;
    normals[vCursor * 3 + 2] = sz;
    uvs[vCursor * 2] = u;
    uvs[vCursor * 2 + 1] = 2.0;
    vCursor++;

    // Top edge (`positionLocal.y = 1.0`, scaled in TSL by `curtainHeightM` — collapses to 0 in RAW/ESPORTS!)
    positions[vCursor * 3] = cx * curtainR;
    positions[vCursor * 3 + 1] = 1.0;
    positions[vCursor * 3 + 2] = sz * curtainR;
    normals[vCursor * 3] = cx;
    normals[vCursor * 3 + 1] = 0;
    normals[vCursor * 3 + 2] = sz;
    uvs[vCursor * 2] = u;
    uvs[vCursor * 2 + 1] = 3.0;
    vCursor++;
  }

  for (let i = 0; i < segs; i++) {
    const a = curtainBaseVert + i * 2;
    const b = a + 1;
    const c = a + 2;
    const d = a + 3;
    indices.push(a, b, c, b, d, c);
  }

  const geom = new THREE.InstancedBufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geom.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geom.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geom.setIndex(indices);
  geom.instanceCount = 0;
  return geom;
}

// ============================================================================
// 3. Branchless WebGPU / TSL Beacon Material (ZERO top-level If!)
// ============================================================================

interface BeaconMaterialHandle {
  material: THREE.MeshBasicNodeMaterial;
  uTime: ReturnType<typeof uniform<number>>;
  uQualityMode: ReturnType<typeof uniform<number>>;
}

function createFlagBeaconNodeMaterial(): BeaconMaterialHandle {
  const uTime = uniform(0.0);
  const uQualityMode = uniform(1.0); // 0 = raw, 1 = esports, 2 = ultra

  const mat = new THREE.MeshBasicNodeMaterial({
    transparent: true,
    depthTest: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -2,
    fog: false,
    toneMapped: false,
  });

  // Per-instance vertex placement:
  // - `aBeaconPosScale` = vec4(worldX, worldY, worldZ, outerRadiusM)
  // - `aBeaconColor`    = vec4(r, g, b, baseAlphaScale)
  // - `aBeaconState`    = vec4(pulseSpeed, pulseAmp, urgencyBoost, haloHeightM)
  mat.positionNode = Fn(() => {
    const localPos = positionLocal.toVar();
    const posScale = attribute('aBeaconPosScale', 'vec4');
    const state = attribute('aBeaconState', 'vec4');
    const q = clamp(uQualityMode, float(0.0), float(2.0));

    // In RAW & ESPORTS, curtainHeight collapses strictly to 0.0 -> zero-area triangles (0 fragments!)
    // In ULTRA, curtain rises cleanly up to `min(0.85, state.w)`!
    const ultraOnly = smoothstep(float(1.1), float(1.9), q);
    const clampedHeight = clamp(state.w, float(0.0), float(MAX_BEACON_HALO_HEIGHT_M));
    const curtainHeight = clampedHeight.mul(ultraOnly);

    const radius = posScale.w;
    return vec3(
      posScale.x.add(localPos.x.mul(radius)),
      posScale.y.add(localPos.y.mul(curtainHeight)),
      posScale.z.add(localPos.z.mul(radius)),
    );
  })();

  // Pure branchless fragment evaluation for both ground ring (`uv.y < 1.5`) & ULTRA perimeter curtain (`uv.y >= 1.5`)
  const beaconRgba = Fn(() => {
    const fragUv = uv().toVar();
    const colAttr = attribute('aBeaconColor', 'vec4');
    const state = attribute('aBeaconState', 'vec4');
    const t = uTime.toVar();
    const q = clamp(uQualityMode, float(0.0), float(2.0));

    const nonRaw = smoothstep(float(0.1), float(0.9), q);
    const ultraOnly = smoothstep(float(1.1), float(1.9), q);

    const isCurtain = step(float(1.5), fragUv.y);
    const ringT = clamp(fragUv.y, float(0.0), float(1.0)); // 0 inner .. 1 outer
    const haloH = clamp(fragUv.y.sub(2.0), float(0.0), float(1.0)); // 0 floor .. 1 top

    const baseRgb = colAttr.xyz;
    const baseAlphaScale = colAttr.w;
    const pulseSpeed = state.x;
    const pulseAmp = state.y;
    const urgency = clamp(state.z, float(0.0), float(1.5));

    // Rhythmic pulse (disabled to steady 1.0 in RAW for ultra-clean competitive sightlines!)
    const pulseWave = sin(t.mul(pulseSpeed)).mul(0.5).add(0.5);
    const pulseGain = float(1.0).add(pulseWave.mul(pulseAmp).mul(nonRaw));

    // --- PART A: Crisp Ground Ring (`isCurtain == 0`) ---
    // Sharp primary perimeter band around `ringT = 0.84` + delicate inner tactical tick ring at `0.52`
    const outerDist = ringT.sub(0.84).abs();
    const primaryBand = float(1.0).sub(smoothstep(float(0.035), float(0.125), outerDist));
    const crispCore = float(1.0).sub(smoothstep(float(0.012), float(0.048), outerDist));

    // Rotating subtle directional dash sheen along perimeter in ESPORTS/ULTRA
    const dashAngle = fragUv.x.mul(Math.PI * 2 * 4).sub(t.mul(1.6).mul(nonRaw));
    const dashMod = float(0.84).add(sin(dashAngle).mul(0.16).mul(nonRaw));

    // Subtle inner radial fill & inner dashed ring (suppressed in RAW -> thin clean ring only!)
    const innerRingDist = ringT.sub(0.46).abs();
    const innerRing = float(1.0)
      .sub(smoothstep(float(0.015), float(0.055), innerRingDist))
      .mul(0.28)
      .mul(nonRaw);
    const softPadWash = smoothstep(float(0.05), float(0.75), ringT)
      .mul(float(1.0).sub(smoothstep(float(0.78), float(0.98), ringT)))
      .mul(0.12)
      .mul(nonRaw);

    // Expanding capture wave ring when local player is carrying flag to score (`urgency > 0.5`)
    const wavePos = fract(t.mul(0.85));
    const scoreWave = float(1.0)
      .sub(smoothstep(float(0.02), float(0.14), ringT.sub(wavePos).abs()))
      .mul(float(1.0).sub(wavePos))
      .mul(urgency)
      .mul(0.42)
      .mul(nonRaw);

    const ringCoreLift = mix(vec3(1.0), vec3(1.22, 1.20, 1.15), crispCore.mul(0.55).add(urgency.mul(0.25)));
    const ringRgb = baseRgb.mul(ringCoreLift).mul(pulseGain);
    const ringAlphaRaw = primaryBand
      .mul(mix(float(0.62), float(0.72), nonRaw))
      .mul(dashMod)
      .add(innerRing)
      .add(softPadWash)
      .add(scoreWave);
    const ringAlpha = clamp(ringAlphaRaw.mul(pulseGain).mul(baseAlphaScale), float(0.0), float(0.86));

    // --- PART B: Low-Profile Upward Perimeter Shimmer (`isCurtain == 1`, strictly ULTRA!) ---
    // Smooth bottom + top vertical taper so silhouettes behind the capture pad stay 100% crisp!
    const bottomFade = smoothstep(float(0.0), float(0.14), haloH);
    const topFade = pow(float(1.0).sub(haloH), float(1.85));
    const risingBands = sin(haloH.mul(16.0).sub(t.mul(3.6))).mul(0.5).add(0.5);
    const angularRibbon = cos(fragUv.x.mul(Math.PI * 2 * 6).add(t.mul(1.1))).mul(0.5).add(0.5);
    const shimmerPattern = float(0.52).add(risingBands.mul(0.30)).add(angularRibbon.mul(0.18));

    const curtainRgb = mix(baseRgb, vec3(1.0, 0.99, 0.95), float(0.22).add(urgency.mul(0.16))).mul(pulseGain);
    // Hard-clamped `<= 0.26` max shimmer alpha per competitive visibility budget!
    const curtainAlpha = clamp(
      bottomFade
        .mul(topFade)
        .mul(shimmerPattern)
        .mul(float(0.22).add(urgency.mul(0.06)))
        .mul(baseAlphaScale)
        .mul(ultraOnly),
      float(0.0),
      float(MAX_BEACON_SHIMMER_ALPHA),
    );

    const outRgb = mix(ringRgb, curtainRgb, isCurtain);
    const outAlpha = mix(ringAlpha, curtainAlpha, isCurtain);
    return vec4(outRgb, outAlpha);
  });

  const evaluated = beaconRgba();
  mat.colorNode = evaluated.xyz;
  mat.opacityNode = evaluated.w;

  return {
    material: mat,
    uTime,
    uQualityMode,
  };
}

// ============================================================================
// 4. FlagBaseBeaconSystem — Single-Draw-Call 4-Team Ground Halo Controller
// ============================================================================

/**
 * Renders team-colored capture base ground halos + subtle `ULTRA` upward perimeter shimmer
 * for 1-flag, 2-flag, and 4-flag DP2 arenas in ONE single `InstancedBufferGeometry` draw call!
 */
export class FlagBaseBeaconSystem {
  /** Scene root container (add once to `scene`, tagged `dp3NoDynamicShadow` & `dp3NoReflection`). */
  readonly group: THREE.Group;
  /** Single instanced beacon mesh drawing all active base/flag ground rings & ULTRA perimeter halos. */
  readonly mesh: THREE.Mesh;
  /** Shared `InstancedBufferGeometry` (ZERO `InstancedMesh`!). */
  readonly geometry: THREE.InstancedBufferGeometry;
  /** Shared branchless TSL `MeshBasicNodeMaterial`. */
  readonly material: THREE.MeshBasicNodeMaterial;

  readonly maxBeacons: number;

  private readonly floorLiftMeters: number;
  private readonly dedupHorizontalMeters: number;
  private readonly maxHaloHeightMeters: number;

  private readonly matHandle: BeaconMaterialHandle;
  private readonly posScaleData: Float32Array;
  private readonly colorData: Float32Array;
  private readonly stateData: Float32Array;
  private readonly posScaleAttr: THREE.InstancedBufferAttribute;
  private readonly colorAttr: THREE.InstancedBufferAttribute;
  private readonly stateAttr: THREE.InstancedBufferAttribute;

  private readonly tmpColor = new THREE.Color();

  private preset: FlagBeaconPreset;
  private mapName: string | null = null;
  private records: FlagBeaconRecord[] = [];
  private activeCount = 0;
  private elapsedSec = 0;
  private disposed = false;

  constructor(options?: FlagBeaconOptions) {
    this.maxBeacons = Math.max(1, Math.min(64, Math.floor(options?.maxBeacons ?? DEFAULT_MAX_FLAG_BEACONS)));
    this.preset = options?.preset ?? 'esports';
    this.floorLiftMeters = Math.max(0.01, Math.min(0.15, options?.floorLiftMeters ?? DEFAULT_BEACON_FLOOR_LIFT_M));
    this.dedupHorizontalMeters = Math.max(0.25, Math.min(4.0, options?.dedupHorizontalMeters ?? 1.5));
    this.maxHaloHeightMeters = Math.max(
      0.25,
      Math.min(MAX_BEACON_HALO_HEIGHT_M, options?.maxHaloHeightMeters ?? 0.78),
    );

    this.geometry = createCombinedBeaconInstancedGeometry(options?.ringSegments ?? 48);

    this.posScaleData = new Float32Array(this.maxBeacons * 4);
    this.colorData = new Float32Array(this.maxBeacons * 4);
    this.stateData = new Float32Array(this.maxBeacons * 4);

    this.posScaleAttr = new THREE.InstancedBufferAttribute(this.posScaleData, 4);
    this.posScaleAttr.setUsage(THREE.DynamicDrawUsage);
    this.colorAttr = new THREE.InstancedBufferAttribute(this.colorData, 4);
    this.colorAttr.setUsage(THREE.DynamicDrawUsage);
    this.stateAttr = new THREE.InstancedBufferAttribute(this.stateData, 4);
    this.stateAttr.setUsage(THREE.DynamicDrawUsage);

    this.geometry.setAttribute('aBeaconPosScale', this.posScaleAttr);
    this.geometry.setAttribute('aBeaconColor', this.colorAttr);
    this.geometry.setAttribute('aBeaconState', this.stateAttr);

    this.matHandle = createFlagBeaconNodeMaterial();
    this.material = this.matHandle.material;
    this.matHandle.uQualityMode.value = qualityModeFromPreset(this.preset);

    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.name = 'dp3_flag_base_beacons';
    this.mesh.renderOrder = 14;
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.mesh.userData.dp3NoDynamicShadow = true;
    this.mesh.userData.dp3NoReflection = true;
    this.mesh.userData.dp3NoReflectiveOverride = true;

    this.group = new THREE.Group();
    this.group.name = 'dp3_flag_beacons_root';
    this.group.castShadow = false;
    this.group.receiveShadow = false;
    this.group.frustumCulled = false;
    this.group.userData.dp3NoDynamicShadow = true;
    this.group.userData.dp3NoReflection = true;
    this.group.userData.dp3NoReflectiveOverride = true;
    this.group.add(this.mesh);
  }

  /**
   * Extracts all capture bases & flag pads from `map` (deduplicated within `1.5m`, floor-snapped
   * to exact BSP polygons + `+0.035m` anti-Z-fight lift) and uploads instance buffers once.
   */
  setMap(map: BspMapData | null | undefined): number {
    if (this.disposed) return 0;

    if (!map) {
      this.clear();
      return 0;
    }

    this.mapName = map.name ?? null;
    this.records = extractMapFlagBeacons(map, {
      maxBeacons: this.maxBeacons,
      floorLiftMeters: this.floorLiftMeters,
      dedupHorizontalMeters: this.dedupHorizontalMeters,
      maxHaloHeightMeters: this.maxHaloHeightMeters,
    });

    this.activeCount = this.records.length;
    this.geometry.instanceCount = this.activeCount;
    this.mesh.visible = this.activeCount > 0;

    if (this.activeCount === 0) {
      return 0;
    }

    for (let i = 0; i < this.activeCount; i++) {
      const r = this.records[i];
      const o = i * 4;

      this.posScaleData[o] = r.positionThree[0];
      this.posScaleData[o + 1] = r.positionThree[1];
      this.posScaleData[o + 2] = r.positionThree[2];
      this.posScaleData[o + 3] = r.radiusMeters;

      this.tmpColor.setHex(r.colorHex);
      this.colorData[o] = this.tmpColor.r;
      this.colorData[o + 1] = this.tmpColor.g;
      this.colorData[o + 2] = this.tmpColor.b;
      this.colorData[o + 3] = 1.0;

      // Default steady home pulse (`pulseSpeed = 2.0`, `pulseAmp = 0.14`, `urgency = 0.0`, `haloHeightM`)
      this.stateData[o] = 2.0;
      this.stateData[o + 1] = 0.14;
      this.stateData[o + 2] = 0.0;
      this.stateData[o + 3] = r.haloHeightMeters;
    }

    this.uploadAttributeRange(this.posScaleAttr, this.activeCount);
    this.uploadAttributeRange(this.colorAttr, this.activeCount);
    this.uploadAttributeRange(this.stateAttr, this.activeCount);
    return this.activeCount;
  }

  /**
   * Switches rendering quality preset with ZERO shader recompiles and ZERO buffer reallocations:
   * - `'raw'`: thin crisp ground ring only (`0` pulse, `0` vertical shimmer curtain)
   * - `'esports'`: crisp ground ring + subtle pulse (`0` vertical shimmer curtain)
   * - `'ultra'`: crisp ground ring + soft shimmering upward perimeter (`height <= 0.85m`, `alpha <= 0.26`).
   */
  setPreset(preset: FlagBeaconPreset): void {
    if (this.preset === preset) return;
    this.preset = preset;
    this.matHandle.uQualityMode.value = qualityModeFromPreset(preset);
  }

  /**
   * Updates live per-base/flag visual urgency (e.g. steady home ring, dimmed/alert when carried,
   * rapid pulse when dropped, or inviting score-target wave when the local player carries a flag!).
   * Only uploads GPU attribute ranges when at least one value actually changed!
   */
  syncBaseStates(states: readonly FlagBaseState[] | null | undefined): void {
    if (this.disposed || this.activeCount === 0) return;

    let colorDirty = false;
    let stateDirty = false;

    for (let i = 0; i < this.activeCount; i++) {
      const r = this.records[i];
      let matched: FlagBaseState | null = null;

      if (states && states.length > 0) {
        // Priority 1: exact `id` or `linkedFlagId` match
        for (let s = 0; s < states.length; s++) {
          const st = states[s];
          if (st.id && (st.id === r.id || (r.linkedFlagId && st.id === r.linkedFlagId))) {
            matched = st;
            break;
          }
        }
        // Priority 2: team (+ optional kind) match
        if (!matched) {
          for (let s = 0; s < states.length; s++) {
            const st = states[s];
            if (st.id) continue;
            if (st.team !== undefined && st.team === r.team) {
              if (!st.kind || st.kind === r.kind) {
                matched = st;
                break;
              }
            }
          }
        }
      }

      let pulseSpeed = 2.0;
      let pulseAmp = 0.14;
      let urgency = 0.0;
      let alphaScale = 1.0;
      let colorHex = r.colorHex;

      if (matched) {
        if (matched.color) {
          colorHex = FLAG_BEACON_COLOR_HEX[matched.color] ?? r.colorHex;
        }
        if (matched.flagState === 'carried') {
          pulseSpeed = 3.6;
          pulseAmp = 0.24;
          urgency = 0.35;
          alphaScale = 0.72;
        } else if (matched.flagState === 'dropped') {
          pulseSpeed = 5.8;
          pulseAmp = 0.34;
          urgency = 0.75;
          alphaScale = 1.0;
        }
        if (matched.isScoreTarget) {
          pulseSpeed = Math.max(pulseSpeed, 4.6);
          pulseAmp = Math.max(pulseAmp, 0.36);
          urgency = Math.max(urgency, 1.25);
          alphaScale = 1.12;
        }
        if (matched.pulseBoost !== undefined && Number.isFinite(matched.pulseBoost)) {
          const boost = Math.max(0, Math.min(2, matched.pulseBoost));
          pulseAmp = Math.min(0.55, pulseAmp * boost);
          urgency = Math.max(urgency, Math.max(0, boost - 1.0));
        }
      }

      const o = i * 4;
      this.tmpColor.setHex(colorHex);
      if (
        Math.abs(this.colorData[o] - this.tmpColor.r) > 1e-4 ||
        Math.abs(this.colorData[o + 1] - this.tmpColor.g) > 1e-4 ||
        Math.abs(this.colorData[o + 2] - this.tmpColor.b) > 1e-4 ||
        Math.abs(this.colorData[o + 3] - alphaScale) > 1e-4
      ) {
        this.colorData[o] = this.tmpColor.r;
        this.colorData[o + 1] = this.tmpColor.g;
        this.colorData[o + 2] = this.tmpColor.b;
        this.colorData[o + 3] = alphaScale;
        colorDirty = true;
      }

      if (
        Math.abs(this.stateData[o] - pulseSpeed) > 1e-4 ||
        Math.abs(this.stateData[o + 1] - pulseAmp) > 1e-4 ||
        Math.abs(this.stateData[o + 2] - urgency) > 1e-4 ||
        Math.abs(this.stateData[o + 3] - r.haloHeightMeters) > 1e-4
      ) {
        this.stateData[o] = pulseSpeed;
        this.stateData[o + 1] = pulseAmp;
        this.stateData[o + 2] = urgency;
        this.stateData[o + 3] = r.haloHeightMeters;
        stateDirty = true;
      }
    }

    if (colorDirty) this.uploadAttributeRange(this.colorAttr, this.activeCount);
    if (stateDirty) this.uploadAttributeRange(this.stateAttr, this.activeCount);
  }

  /**
   * Advances beacon pulse & shimmer clock (`0.00ms` immediate return when `activeCount === 0`,
   * zero JS allocations, zero GPU buffer uploads).
   */
  update(dtSec: number): void {
    if (this.disposed || this.activeCount === 0) return;
    const dt = Number.isFinite(dtSec) ? Math.max(0, Math.min(0.1, dtSec)) : 0;
    this.elapsedSec += dt;
    this.matHandle.uTime.value = this.elapsedSec;
  }

  /** Hides all beacons (`0` draw calls) without destroying preallocated GPU buffers. */
  clear(): void {
    this.mapName = null;
    this.records = [];
    this.activeCount = 0;
    this.geometry.instanceCount = 0;
    this.mesh.visible = false;
  }

  /** Returns live telemetry & extracted beacon descriptors. */
  getStats(): FlagBeaconStats {
    return {
      preset: this.preset,
      activeCount: this.activeCount,
      maxBeacons: this.maxBeacons,
      visible: this.mesh.visible,
      drawCalls: this.mesh.visible && this.activeCount > 0 ? 1 : 0,
      mapName: this.mapName,
      beacons: this.records,
    };
  }

  /** Releases GPU geometry, material, and scene attachment cleanly. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clear();
    this.group.removeFromParent();
    this.geometry.dispose();
    this.material.dispose();
  }

  private uploadAttributeRange(attr: THREE.InstancedBufferAttribute, count: number): void {
    if (count <= 0) return;
    attr.clearUpdateRanges();
    attr.addUpdateRange(0, count * 4);
    attr.needsUpdate = true;
  }
}
