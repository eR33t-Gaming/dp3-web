import * as THREE from 'three/webgpu';
import {
  Fn,
  PI2,
  abs,
  atan,
  attribute,
  clamp,
  cos,
  float,
  fwidth,
  length,
  max,
  mix,
  normalLocal,
  positionLocal,
  sin,
  smoothstep,
  step,
  uniform,
  uv,
  vec2,
  vec3,
} from 'three/tsl';
import {
  BspCollider,
  BspMapData,
  BspPickupKind,
  MASK_PLAYERSOLID,
  MASK_SHOT,
  TeamColorsMap,
  Vec3,
  createTraceResult,
} from '@dp3/bsp';
import {
  BARREL_PROFILES,
  Co2BottleSize,
  MARKER_PROFILES,
  MarkerId,
  isPickupAvailable,
  normalizeAmmoAmount,
  normalizeBarrelId,
  normalizeCo2Capacity,
  normalizeHopperCapacity,
  normalizeMarkerId,
} from '@dp3/sim';
import { Q2_TO_M } from '../render/bspMesh.js';
import {
  ITEM_MODEL_PATHS,
  MARKER_MD3_ASSETS,
  loadItemMd2,
  loadItemMd3,
  loadThirdPersonMarkerMd3,
} from '../render/md3Loader.js';
import { TEAM_HEX } from '../render/paintVfx.js';

// ============================================================================
// CONSTANTS & PURE HELPERS (UNIT-TESTABLE IN NODE/VITEST)
// ============================================================================

export const ALL_PICKUP_KINDS: readonly BspPickupKind[] = [
  'marker',
  'barrel',
  'co2',
  'hopper',
  'ammo',
  'grenade',
] as const;

/** Authentic DP2 respawn timers matching `packages/sim/src/world.ts` (`PICKUP_RESPAWN_MS`). */
export const PICKUP_RESPAWN_SECONDS: Record<BspPickupKind, number> = {
  marker: 15,
  barrel: 20,
  hopper: 20,
  ammo: 10,
  co2: 12,
  grenade: 18,
};

/** Competitive figure-ground category palette for diegetic floor halos & silhouettes. */
export const PICKUP_CATEGORY_HEX: Record<BspPickupKind, number> = {
  marker: 0xf5b841,
  barrel: 0x4fd1ff,
  co2: 0x38e2b5,
  hopper: 0xb078ff,
  ammo: 0x57e86b,
  grenade: 0xff6b42,
};

export type PickupCo2Tier = Co2BottleSize;

/** Normalizes any DP2 CO2 subtype string (`12g`, `7oz`, `12oz`, `20oz`, `small`/`medium`/`large`) into a canonical bottle tier. */
export function normalizePickupCo2Tier(subtype?: string): PickupCo2Tier {
  const k = (subtype ?? '').toLowerCase().trim();
  if (k === '12g' || k === 'small') return '12g';
  if (k === '7oz') return '7oz';
  if (k === '12oz' || k === 'medium') return '12oz';
  if (k === '20oz' || k === 'large') return '20oz';
  const cap = normalizeCo2Capacity(subtype);
  if (cap <= 150) return '12g';
  if (cap <= 220) return '7oz';
  if (cap >= 450) return '20oz';
  return '12oz';
}

/** Resolves a canonical geometry cache & batch key for any `(kind, subtype)` pickup pair. */
export function resolvePickupSubtypeKey(kind: BspPickupKind, subtype?: string): string {
  if (kind === 'marker') return `marker:${normalizeMarkerId(subtype)}`;
  if (kind === 'co2') return `co2:${normalizePickupCo2Tier(subtype)}`;
  if (kind === 'grenade') {
    return (subtype ?? '').toLowerCase().includes('smoke') ? 'grenade:smoke' : 'grenade:paint';
  }
  return kind;
}

export interface PickupRealModelSpec {
  subtypeKey: string;
  format: 'md3' | 'md2' | 'marker_md3';
  relPath: string;
  markerId?: MarkerId;
  targetMaxExtentMeters: number;
  tiltZ?: number;
  tiltX?: number;
  rotateY?: number;
  defaultRole: 0 | 0.5 | 1;
}

/**
 * Resolves the authentic DP2/DP3 read-only `.md3`/`.md2` asset path & real-world physical extent
 * for each pickup subtype (returns `null` for `ammo` to preserve the high-readability sculpted
 * paintball pod with visible glossy paintballs inside).
 */
export function resolvePickupRealModelSpec(
  kind: BspPickupKind,
  subtype?: string,
): PickupRealModelSpec | null {
  if (kind === 'marker') {
    const markerId = normalizeMarkerId(subtype);
    const asset = MARKER_MD3_ASSETS[markerId];
    return {
      subtypeKey: `marker:${markerId}`,
      format: 'marker_md3',
      relPath: asset.md3Path,
      markerId,
      targetMaxExtentMeters: markerId === 'pgp' ? 0.42 : markerId === 'carbine' ? 0.68 : 0.64,
      tiltZ: 0.14,
      defaultRole: 0,
    };
  }
  if (kind === 'hopper') {
    return {
      subtypeKey: 'hopper',
      format: 'md3',
      relPath: ITEM_MODEL_PATHS.hopper,
      targetMaxExtentMeters: 0.40,
      defaultRole: 0,
    };
  }
  if (kind === 'barrel') {
    return {
      subtypeKey: 'barrel',
      format: 'md3',
      relPath: ITEM_MODEL_PATHS.barrel,
      targetMaxExtentMeters: 0.66,
      tiltZ: 0.40,
      defaultRole: 0,
    };
  }
  if (kind === 'co2') {
    const tier = normalizePickupCo2Tier(subtype);
    if (tier === '12g') {
      return {
        subtypeKey: 'co2:12g',
        format: 'md3',
        relPath: ITEM_MODEL_PATHS.co2_12g,
        targetMaxExtentMeters: 0.28,
        tiltZ: 0.28,
        defaultRole: 0,
      };
    }
    if (tier === '7oz') {
      return {
        subtypeKey: 'co2:7oz',
        format: 'md3',
        relPath: ITEM_MODEL_PATHS.co2_7oz,
        targetMaxExtentMeters: 0.36,
        tiltZ: -0.32,
        defaultRole: 0,
      };
    }
    if (tier === '20oz') {
      return {
        subtypeKey: 'co2:20oz',
        format: 'md3',
        relPath: ITEM_MODEL_PATHS.co2_20oz,
        targetMaxExtentMeters: 0.56,
        tiltZ: -0.32,
        defaultRole: 0,
      };
    }
    return {
      subtypeKey: 'co2:12oz',
      format: 'md3',
      relPath: ITEM_MODEL_PATHS.co2_12oz,
      targetMaxExtentMeters: 0.46,
      tiltZ: -0.32,
      defaultRole: 0,
    };
  }
  if (kind === 'grenade') {
    const isSmoke = (subtype ?? '').toLowerCase().includes('smoke');
    return {
      subtypeKey: isSmoke ? 'grenade:smoke' : 'grenade:paint',
      format: 'md2',
      relPath: isSmoke
        ? ITEM_MODEL_PATHS.grenade_smoke_ground
        : ITEM_MODEL_PATHS.grenade_paint_ground,
      targetMaxExtentMeters: isSmoke ? 0.38 : 0.34,
      tiltZ: -0.22,
      defaultRole: 0,
    };
  }
  return null;
}

/**
 * Pure helper computing radial-fill progress (`0..1`) for a pickup floor respawn ring.
 * Immediately returns `1` when `available` is true; smoothly clamps `[0, 0.995]` while cooling down
 * so the final snap-to-1.0 only fires when authoritative `pickupMask` flips back to available!
 */
export function computePickupRespawnProgress(
  elapsedSec: number,
  respawnDurationSec: number,
  available: boolean,
): number {
  if (available) return 1.0;
  if (!Number.isFinite(elapsedSec) || elapsedSec <= 0) return 0.0;
  const dur = Number.isFinite(respawnDurationSec) && respawnDurationSec > 0 ? respawnDurationSec : 15;
  return Math.min(0.995, Math.max(0.0, elapsedSec / dur));
}

/**
 * Pure bitmask decoder mirroring `@dp3/sim` `isPickupAvailable` into a preallocated `Uint8Array`
 * (zero allocations in hot loops when `out` is reused!).
 */
export function decodePickupAvailability(
  pickupMask: number[] | undefined,
  count: number,
  out?: Uint8Array,
): Uint8Array {
  const safeCount = Math.max(0, count | 0);
  const dst = out && out.length >= safeCount ? out : new Uint8Array(safeCount);
  for (let i = 0; i < safeCount; i++) {
    dst[i] = isPickupAvailable(pickupMask, i) ? 1 : 0;
  }
  return dst;
}

/** Resolves recognizable per-subtype tint hex for each of the 6 DP2 pickup kinds. */
export function getPickupKindColorHex(
  kind: BspPickupKind,
  subtype: string,
  teamColors?: TeamColorsMap,
): number {
  if (kind === 'marker') {
    const id = normalizeMarkerId(subtype);
    const prof = MARKER_PROFILES[id];
    // Blend body & accent subtly lifted so silhouettes pop on both arctic snow and dark night maps
    if (id === 'pgp') return 0xd9b355;
    if (id === 'autococker') return 0xe0b64a;
    if (id === 'automag') return 0x4ad672;
    if (id === 'spyder') return 0x3ea875;
    if (id === 'stingray') return 0x58a6ff;
    if (id === 'carbine') return 0x9aa4af;
    if (id === 'trracer') return 0xb4c0cf;
    if (id === 'vm68') return 0x8b98a8;
    return prof.accentColor;
  }
  if (kind === 'barrel') {
    const id = normalizeBarrelId(subtype);
    return BARREL_PROFILES[id].color;
  }
  if (kind === 'co2') {
    const tier = normalizePickupCo2Tier(subtype);
    if (tier === '12g') return 0xe6b84c; // 12g brass/gold cartridge
    if (tier === '7oz') return 0x94b2cf; // 7oz compact brushed aluminum
    if (tier === '20oz') return 0x3fa8f5; // 20oz heavy tournament cyan-blue bottle
    return 0x45c8b0; // 12oz standard anodized teal tank
  }
  if (kind === 'hopper') {
    const cap = normalizeHopperCapacity(subtype);
    return cap >= 300 ? 0xa36bff : cap <= 100 ? 0x6280a6 : 0x4f9cff;
  }
  if (kind === 'ammo') {
    const c1 = teamColors ? TEAM_HEX[teamColors[1]] : undefined;
    return c1 ?? 0x57e86b;
  }
  // grenade
  const low = subtype.toLowerCase();
  if (low.includes('smoke')) return 0x8ca095;
  return 0xff6b42;
}

/** Resolves authentic physical scale hint by DP2 subtype (`12g` vs `20oz`, `vl200` vs `300`, etc.). */
export function getPickupSubtypeScale(kind: BspPickupKind, subtype: string): number {
  if (kind === 'co2') {
    const tier = normalizePickupCo2Tier(subtype);
    if (tier === '12g') return 0.72;
    if (tier === '7oz') return 0.88;
    if (tier === '20oz') return 1.18;
    return 1.0;
  }
  if (kind === 'hopper') {
    const cap = normalizeHopperCapacity(subtype);
    if (cap <= 100) return 0.86;
    if (cap >= 300) return 1.14;
    return 1.0;
  }
  if (kind === 'ammo') {
    const amt = normalizeAmmoAmount(subtype);
    if (amt <= 50) return 0.84;
    if (amt >= 200) return 1.12;
    return 1.0;
  }
  if (kind === 'marker') {
    const id = normalizeMarkerId(subtype);
    return id === 'pgp' ? 0.84 : id === 'carbine' ? 1.08 : 1.0;
  }
  return 1.0;
}

// ============================================================================
// SCULPTED MERGED 3D PICKUP GEOMETRY BUILDERS & REAL MD3/MD2 NORMALIZATION
// ============================================================================

interface ColoredPartSpec {
  geom: THREE.BufferGeometry;
  /** Local RGB multiplier (linear-ish 0..1). */
  r: number;
  g: number;
  b: number;
  /**
   * Part shading role packed into `aPartColor.w`:
   * - `0.0`: Primary subtype-tinted surface (multiplied by `aInstColor.rgb`)
   * - `0.5`: Fixed metallic/structural hardware (uses `aPartColor.rgb` directly)
   * - `1.0`: Emissive/bright accent paintballs or hazard stripe (blends `aInstColor` + glow!)
   */
  role: number;
}

const SCRATCH_PART_COL = new THREE.Color();

function part(
  geom: THREE.BufferGeometry,
  colorHex: number,
  role: 0 | 0.5 | 1,
): ColoredPartSpec {
  SCRATCH_PART_COL.setHex(colorHex);
  return { geom, r: SCRATCH_PART_COL.r, g: SCRATCH_PART_COL.g, b: SCRATCH_PART_COL.b, role };
}

/**
 * Merges multi-part pickup primitives into ONE compact non-indexed `BufferGeometry` with
 * exactly 4 base attributes (`position`, `normal`, `uv`, `aPartColor`) — combined with 3
 * instanced attributes = **7 attributes <= 8 WebGPU limit!**
 */
function mergePickupParts(parts: ColoredPartSpec[]): THREE.BufferGeometry {
  const expanded: { g: THREE.BufferGeometry; spec: ColoredPartSpec }[] = [];
  let totalVerts = 0;

  for (let i = 0; i < parts.length; i++) {
    const spec = parts[i];
    const g = spec.geom.index ? spec.geom.toNonIndexed() : spec.geom;
    if (!g.getAttribute('normal')) g.computeVertexNormals();
    totalVerts += g.getAttribute('position').count;
    expanded.push({ g, spec });
  }

  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const uvs = new Float32Array(totalVerts * 2);
  const partColors = new Float32Array(totalVerts * 4);

  let cursor = 0;
  for (let i = 0; i < expanded.length; i++) {
    const { g, spec } = expanded[i];
    const pos = g.getAttribute('position');
    const norm = g.getAttribute('normal');
    const uvAttr = g.getAttribute('uv');
    const n = pos.count;

    for (let v = 0; v < n; v++) {
      const p3 = (cursor + v) * 3;
      const p2 = (cursor + v) * 2;
      const p4 = (cursor + v) * 4;
      positions[p3] = pos.getX(v);
      positions[p3 + 1] = pos.getY(v);
      positions[p3 + 2] = pos.getZ(v);
      normals[p3] = norm.getX(v);
      normals[p3 + 1] = norm.getY(v);
      normals[p3 + 2] = norm.getZ(v);
      if (uvAttr) {
        uvs[p2] = uvAttr.getX(v);
        uvs[p2 + 1] = uvAttr.getY(v);
      }
      partColors[p4] = spec.r;
      partColors[p4 + 1] = spec.g;
      partColors[p4 + 2] = spec.b;
      partColors[p4 + 3] = spec.role;
    }

    cursor += n;
    if (g !== spec.geom) g.dispose();
    spec.geom.dispose();
  }

  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  merged.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  merged.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  merged.setAttribute('aPartColor', new THREE.BufferAttribute(partColors, 4));
  merged.computeBoundingBox();
  merged.computeBoundingSphere();
  return merged;
}

export interface NormalizePickupGeometryOptions {
  /** Target longest bounding-box dimension in meters (default: `0.45`). */
  targetMaxExtentMeters?: number;
  /** When true, aligns `minY = 0` so bottom touches ground cleanly (used for dropped flags). */
  anchorBottom?: boolean;
  /** Optional local Euler Y rotation applied after centering. */
  rotateY?: number;
  /** Optional local Euler X tilt applied after centering. */
  tiltX?: number;
  /** Optional local Euler Z tilt applied after centering. */
  tiltZ?: number;
  /** Default `aPartColor.w` shading role (`0`: primary tinted, `0.5`: hardware, `1`: accent). */
  defaultRole?: 0 | 0.5 | 1;
  /** When true, separates flagpole shaft (`role = 0.5` metallic) from cloth banner (`role = 0.0` team tinted). */
  flagPoleClassification?: boolean;
}

/**
 * Normalizes ANY real `.md3`/`.md2` `BufferGeometry` into a fresh, non-mutating, centered,
 * uniformly scaled template with exact 4 base attributes (`position`, `normal`, `uv`, `aPartColor`)
 * ready for zero-UBO `InstancedBufferGeometry` rendering (eliminating Q2's +12..+34u vertical
 * entity origin offsets baked into retail DP2 item `.md3`/`.md2` assets!).
 */
export function createNormalizedPickupGeometry(
  rawGeom: THREE.BufferGeometry,
  options: NormalizePickupGeometryOptions = {},
): THREE.BufferGeometry {
  const posAttr = rawGeom.getAttribute('position');
  if (!posAttr || posAttr.count === 0) {
    return buildHopperPickupGeometry();
  }

  const count = posAttr.count;
  const normAttr = rawGeom.getAttribute('normal');
  const uvAttr = rawGeom.getAttribute('uv');
  const targetMaxExtent = Math.max(0.05, options.targetMaxExtentMeters ?? 0.45);
  const anchorBottom = options.anchorBottom ?? false;
  const defaultRole = options.defaultRole ?? 0;

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  for (let i = 0; i < count; i++) {
    const x = posAttr.getX(i);
    const y = posAttr.getY(i);
    const z = posAttr.getZ(i);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }

  if (!Number.isFinite(minX)) {
    return buildHopperPickupGeometry();
  }

  const spanX = maxX - minX;
  const spanY = maxY - minY;
  const spanZ = maxZ - minZ;
  const maxSpan = Math.max(1e-4, spanX, spanY, spanZ);
  const scale = targetMaxExtent / maxSpan;

  const cx = (minX + maxX) * 0.5;
  const cy = anchorBottom ? minY : (minY + maxY) * 0.5;
  const cz = (minZ + maxZ) * 0.5;

  const rotY = options.rotateY ?? 0;
  const tiltX = options.tiltX ?? 0;
  const tiltZ = options.tiltZ ?? 0;
  const hasRot = rotY !== 0 || tiltX !== 0 || tiltZ !== 0;

  const cyR = Math.cos(rotY);
  const syR = Math.sin(rotY);
  const cxR = Math.cos(tiltX);
  const sxR = Math.sin(tiltX);
  const czR = Math.cos(tiltZ);
  const szR = Math.sin(tiltZ);

  const rotateVec = (vx: number, vy: number, vz: number): [number, number, number] => {
    if (!hasRot) return [vx, vy, vz];
    // Y -> X -> Z rotation order
    let x = vx * cyR + vz * syR;
    let y = vy;
    let z = -vx * syR + vz * cyR;

    const y1 = y * cxR - z * sxR;
    const z1 = y * sxR + z * cxR;
    y = y1;
    z = z1;

    const x2 = x * czR - y * szR;
    const y2 = x * szR + y * czR;
    return [x2, y2, z];
  };

  const positions = new Float32Array(count * 3);
  const normals = new Float32Array(count * 3);
  const uvs = new Float32Array(count * 2);
  const partColors = new Float32Array(count * 4);

  let outMinY = Infinity;
  let outMaxY = -Infinity;
  let outMinX = Infinity;
  let outMaxX = -Infinity;
  let outMinZ = Infinity;
  let outMaxZ = -Infinity;

  for (let i = 0; i < count; i++) {
    const rawX = posAttr.getX(i);
    const rawY = posAttr.getY(i);
    const rawZ = posAttr.getZ(i);
    const sx = (Number.isFinite(rawX) ? rawX - cx : 0) * scale;
    const sy = (Number.isFinite(rawY) ? rawY - cy : 0) * scale;
    const sz = (Number.isFinite(rawZ) ? rawZ - cz : 0) * scale;
    const [px, py, pz] = rotateVec(sx, sy, sz);

    const p3 = i * 3;
    positions[p3] = px;
    positions[p3 + 1] = py;
    positions[p3 + 2] = pz;

    if (py < outMinY) outMinY = py;
    if (py > outMaxY) outMaxY = py;
    if (px < outMinX) outMinX = px;
    if (px > outMaxX) outMaxX = px;
    if (pz < outMinZ) outMinZ = pz;
    if (pz > outMaxZ) outMaxZ = pz;

    if (normAttr) {
      const rnx = normAttr.getX(i);
      const rny = normAttr.getY(i);
      const rnz = normAttr.getZ(i);
      const [nx, ny, nz] = rotateVec(
        Number.isFinite(rnx) ? rnx : 0,
        Number.isFinite(rny) ? rny : 1,
        Number.isFinite(rnz) ? rnz : 0,
      );
      const nLen = Math.hypot(nx, ny, nz) || 1;
      normals[p3] = nx / nLen;
      normals[p3 + 1] = ny / nLen;
      normals[p3 + 2] = nz / nLen;
    } else {
      normals[p3] = 0;
      normals[p3 + 1] = 1;
      normals[p3 + 2] = 0;
    }

    if (uvAttr) {
      const u = uvAttr.getX(i);
      const v = uvAttr.getY(i);
      uvs[i * 2] = Number.isFinite(u) ? u : 0;
      uvs[i * 2 + 1] = Number.isFinite(v) ? v : 0;
    }
  }

  // Re-anchor bottom cleanly after optional tilt if `anchorBottom` was requested
  if (anchorBottom && Number.isFinite(outMinY) && Math.abs(outMinY) > 1e-5) {
    for (let i = 0; i < count; i++) {
      positions[i * 3 + 1] -= outMinY;
    }
    outMaxY -= outMinY;
    outMinY = 0;
  }

  const outSpanY = Math.max(1e-4, outMaxY - outMinY);
  const outSpanX = outMaxX - outMinX;
  const outSpanZ = outMaxZ - outMinZ;
  const flagWideAlongZ = outSpanZ >= outSpanX;
  const flagPoleCoord = flagWideAlongZ
    ? Math.abs(outMinZ) < Math.abs(outMaxZ)
      ? outMinZ + outSpanZ * 0.14
      : outMaxZ - outSpanZ * 0.14
    : Math.abs(outMinX) < Math.abs(outMaxX)
      ? outMinX + outSpanX * 0.14
      : outMaxX - outSpanX * 0.14;
  const flagPoleBand = Math.max(0.05, Math.max(outSpanX, outSpanZ) * 0.14);

  for (let i = 0; i < count; i++) {
    const p3 = i * 3;
    const p4 = i * 4;
    const px = positions[p3];
    const py = positions[p3 + 1];
    const pz = positions[p3 + 2];
    const h = Math.max(0, Math.min(1, (py - outMinY) / outSpanY));
    const shade = 0.80 + 0.24 * h;

    if (options.flagPoleClassification) {
      const distFromPole = Math.abs((flagWideAlongZ ? pz : px) - flagPoleCoord);
      const isPole = distFromPole <= flagPoleBand || h < 0.22;
      if (isPole) {
        const isFinial = h > 0.90;
        partColors[p4] = isFinial ? 0.94 : 0.84;
        partColors[p4 + 1] = isFinial ? 0.78 : 0.86;
        partColors[p4 + 2] = isFinial ? 0.34 : 0.90;
        partColors[p4 + 3] = 0.5;
      } else {
        partColors[p4] = shade;
        partColors[p4 + 1] = shade;
        partColors[p4 + 2] = shade;
        partColors[p4 + 3] = 0.0;
      }
    } else {
      partColors[p4] = shade;
      partColors[p4 + 1] = shade;
      partColors[p4 + 2] = shade;
      partColors[p4 + 3] = defaultRole;
    }
  }

  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  out.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  out.setAttribute('aPartColor', new THREE.BufferAttribute(partColors, 4));
  const idx = rawGeom.getIndex();
  if (idx) {
    out.setIndex(idx.clone());
  }
  if (!normAttr) {
    out.computeVertexNormals();
  }
  out.computeBoundingBox();
  out.computeBoundingSphere();
  return out;
}

/** 1. Authentic DP2 Marker silhouette: receiver + ported barrel + grip/ASA + mini speedball hopper. */
function buildMarkerPickupGeometry(): THREE.BufferGeometry {
  const parts: ColoredPartSpec[] = [];

  // Main anodized receiver body (tinted by marker subtype!)
  const receiver = new THREE.BoxGeometry(0.082, 0.092, 0.30);
  receiver.translate(0, 0.02, -0.02);
  parts.push(part(receiver, 0xd8e0ea, 0));

  // Top sight rail & milling accent
  const rail = new THREE.BoxGeometry(0.055, 0.022, 0.26);
  rail.translate(0, 0.074, -0.02);
  parts.push(part(rail, 0xffffff, 1));

  // Brushed chrome ported barrel extending forward
  const barrel = new THREE.CylinderGeometry(0.020, 0.023, 0.42, 8);
  barrel.rotateX(Math.PI / 2);
  barrel.translate(0, 0.032, -0.36);
  parts.push(part(barrel, 0xdce6f2, 0.5));

  // Anodized barrel breech collar
  const collar = new THREE.CylinderGeometry(0.028, 0.028, 0.052, 8);
  collar.rotateX(Math.PI / 2);
  collar.translate(0, 0.032, -0.185);
  parts.push(part(collar, 0xffffff, 0));

  // Vertical inline regulator / foregrip
  const reg = new THREE.CylinderGeometry(0.022, 0.024, 0.145, 8);
  reg.translate(0, -0.085, -0.14);
  parts.push(part(reg, 0x3b4454, 0.5));

  // 45° ergonomic grip frame + bottomline ASA
  const grip = new THREE.BoxGeometry(0.056, 0.16, 0.072);
  grip.rotateX(0.24);
  grip.translate(0, -0.095, 0.075);
  parts.push(part(grip, 0x262c36, 0.5));

  const tank = new THREE.CylinderGeometry(0.044, 0.044, 0.20, 8);
  tank.rotateX(Math.PI / 2 + 0.14);
  tank.translate(0, -0.145, 0.21);
  parts.push(part(tank, 0x364152, 0.5));

  // Iconic angled mini speedball hopper perched on top-right
  const neck = new THREE.CylinderGeometry(0.022, 0.026, 0.085, 8);
  neck.rotateZ(-0.32);
  neck.translate(0.036, 0.105, -0.04);
  parts.push(part(neck, 0x2a313e, 0.5));

  const loader = new THREE.SphereGeometry(0.086, 8, 6);
  loader.scale(0.84, 0.78, 1.48);
  loader.translate(0.068, 0.172, 0.01);
  parts.push(part(loader, 0x262e3d, 0.5));

  return mergePickupParts(parts);
}

/** 2. Fluted/ported brushed-metal barrel tube + machined anodized collar (tilted hero silhouette). */
function buildBarrelPickupGeometry(): THREE.BufferGeometry {
  const parts: ColoredPartSpec[] = [];
  const tilt = 0.44;

  const tube = new THREE.CylinderGeometry(0.032, 0.036, 0.68, 10);
  tube.rotateZ(Math.PI / 2 - tilt);
  parts.push(part(tube, 0xffffff, 0));

  // Machined anodized breech collar & threading
  const breech = new THREE.CylinderGeometry(0.048, 0.046, 0.11, 10);
  breech.rotateZ(Math.PI / 2 - tilt);
  breech.translate(-Math.cos(tilt) * 0.26, -Math.sin(tilt) * 0.26, 0);
  parts.push(part(breech, 0x2a3240, 0.5));

  const accentRing = new THREE.CylinderGeometry(0.052, 0.052, 0.032, 10);
  accentRing.rotateZ(Math.PI / 2 - tilt);
  accentRing.translate(-Math.cos(tilt) * 0.19, -Math.sin(tilt) * 0.19, 0);
  parts.push(part(accentRing, 0x6ce0ff, 1));

  // Ported spiral muzzle vents
  for (let i = 0; i < 3; i++) {
    const offset = 0.14 + i * 0.065;
    const port = new THREE.CylinderGeometry(0.0355, 0.0355, 0.018, 8);
    port.rotateZ(Math.PI / 2 - tilt);
    port.translate(Math.cos(tilt) * offset, Math.sin(tilt) * offset, 0);
    parts.push(part(port, 0x161b24, 0.5));
  }

  return mergePickupParts(parts);
}

/** 3. Pressurized metallic CO2 tank cylinder + domed shoulders + brass pin-valve neck. */
function buildCo2PickupGeometry(): THREE.BufferGeometry {
  const parts: ColoredPartSpec[] = [];
  const tilt = 0.34;

  // Main aluminum pressure cylinder
  const cyl = new THREE.CylinderGeometry(0.095, 0.095, 0.34, 10);
  cyl.translate(0, -0.02, 0);
  cyl.rotateZ(-tilt);
  parts.push(part(cyl, 0xffffff, 0));

  // Rounded pressure bottle dome + flat base boot
  const dome = new THREE.SphereGeometry(0.095, 10, 6);
  dome.scale(1, 0.72, 1);
  dome.translate(0, 0.15, 0);
  dome.rotateZ(-tilt);
  parts.push(part(dome, 0xffffff, 0));

  const boot = new THREE.CylinderGeometry(0.098, 0.096, 0.055, 10);
  boot.translate(0, -0.18, 0);
  boot.rotateZ(-tilt);
  parts.push(part(boot, 0x242a34, 0.5));

  // High-contrast CO2 pressure gauge stripe
  const stripe = new THREE.CylinderGeometry(0.0985, 0.0985, 0.048, 10);
  stripe.translate(0, 0.05, 0);
  stripe.rotateZ(-tilt);
  parts.push(part(stripe, 0x40f2c4, 1));

  // Machined brass ASA valve neck + hex nut + pin stem
  const valveNeck = new THREE.CylinderGeometry(0.032, 0.042, 0.082, 8);
  valveNeck.translate(0, 0.245, 0);
  valveNeck.rotateZ(-tilt);
  parts.push(part(valveNeck, 0xdcb44c, 0.5));

  const valveHex = new THREE.CylinderGeometry(0.046, 0.046, 0.032, 6);
  valveHex.translate(0, 0.215, 0);
  valveHex.rotateZ(-tilt);
  parts.push(part(valveHex, 0xe8c460, 0.5));

  return mergePickupParts(parts);
}

/** 4. Contoured speedball loader pod (`vl200` / `revvy` / 300rd) with feedneck & hinged lid. */
function buildHopperPickupGeometry(): THREE.BufferGeometry {
  const parts: ColoredPartSpec[] = [];

  // Contoured tear-drop speedball hopper shell
  const body = new THREE.SphereGeometry(0.155, 10, 8);
  body.scale(0.84, 0.78, 1.48);
  body.translate(0, 0.045, 0.01);
  parts.push(part(body, 0xffffff, 0));

  // Center ridge accent trim
  const ridge = new THREE.BoxGeometry(0.038, 0.048, 0.34);
  ridge.translate(0, 0.155, 0.01);
  parts.push(part(ridge, 0xc99cff, 1));

  // Raised flip-top speedfeed lid
  const lid = new THREE.CylinderGeometry(0.068, 0.072, 0.032, 10);
  lid.rotateX(-0.18);
  lid.translate(0, 0.172, 0.095);
  parts.push(part(lid, 0x28303e, 0.5));

  // Lower angled feedneck + anodized clamping ring
  const neck = new THREE.CylinderGeometry(0.044, 0.048, 0.145, 8);
  neck.rotateX(0.28);
  neck.translate(0, -0.105, -0.095);
  parts.push(part(neck, 0x262d38, 0.5));

  const clamp = new THREE.CylinderGeometry(0.056, 0.056, 0.032, 8);
  clamp.rotateX(0.28);
  clamp.translate(0, -0.14, -0.108);
  parts.push(part(clamp, 0xdcb44c, 0.5));

  return mergePickupParts(parts);
}

/** 5. Tactical 140rd paintball pod tube visibly packed with glossy colored paintballs! */
function buildAmmoPickupGeometry(): THREE.BufferGeometry {
  const parts: ColoredPartSpec[] = [];
  const tilt = 0.28;

  // Translucent-ribbed pod body collar (lower + upper frame ribs exposing paintball core!)
  const baseCap = new THREE.CylinderGeometry(0.078, 0.072, 0.085, 10);
  baseCap.translate(0, -0.165, 0);
  baseCap.rotateZ(-tilt);
  parts.push(part(baseCap, 0x272e3a, 0.5));

  const topCollar = new THREE.CylinderGeometry(0.084, 0.080, 0.065, 10);
  topCollar.translate(0, 0.145, 0);
  topCollar.rotateZ(-tilt);
  parts.push(part(topCollar, 0x2c3442, 0.5));

  // Hinged spring flip-top lid + thumb-release tab
  const lid = new THREE.CylinderGeometry(0.086, 0.086, 0.028, 10);
  lid.translate(0, 0.19, 0);
  lid.rotateZ(-tilt);
  parts.push(part(lid, 0xffffff, 0));

  const thumbTab = new THREE.BoxGeometry(0.045, 0.048, 0.032);
  thumbTab.translate(0, 0.182, 0.092);
  thumbTab.rotateZ(-tilt);
  parts.push(part(thumbTab, 0xdce4ef, 0.5));

  // Vertical ribbed pod cage rails
  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * Math.PI * 2 + Math.PI * 0.25;
    const rail = new THREE.BoxGeometry(0.018, 0.28, 0.018);
    rail.translate(Math.cos(a) * 0.076, -0.01, Math.sin(a) * 0.076);
    rail.rotateZ(-tilt);
    parts.push(part(rail, 0x353e4e, 0.5));
  }

  // Packed cluster of bright glossy paintballs shining inside the pod tube!
  const ballOffsets: [number, number, number][] = [
    [-0.034, -0.09, 0.025],
    [0.034, -0.09, -0.022],
    [0.0, -0.09, -0.036],
    [-0.032, -0.015, -0.026],
    [0.034, -0.015, 0.026],
    [0.0, -0.015, 0.034],
    [-0.032, 0.06, 0.024],
    [0.032, 0.06, -0.024],
    [0.0, 0.06, 0.0],
  ];
  for (let i = 0; i < ballOffsets.length; i++) {
    const [bx, by, bz] = ballOffsets[i];
    const b = new THREE.SphereGeometry(0.039, 6, 5);
    b.translate(bx, by, bz);
    b.rotateZ(-tilt);
    parts.push(part(b, 0xffffff, 1));
  }

  return mergePickupParts(parts);
}

/** 6. Banded DP2 paint-grenade canister with ribbed shell, safety spoon lever & pull-ring pin. */
function buildGrenadePickupGeometry(): THREE.BufferGeometry {
  const parts: ColoredPartSpec[] = [];
  const tilt = 0.24;

  // Main canister shell
  const body = new THREE.CylinderGeometry(0.088, 0.088, 0.26, 10);
  body.rotateZ(-tilt);
  parts.push(part(body, 0x2d3542, 0.5));

  // Vivid hazard / paint-fill center band
  const band = new THREE.CylinderGeometry(0.094, 0.094, 0.092, 10);
  band.rotateZ(-tilt);
  parts.push(part(band, 0xffffff, 1));

  // Top & bottom reinforced rubber endcaps
  const capTop = new THREE.CylinderGeometry(0.082, 0.090, 0.035, 10);
  capTop.translate(0, 0.145, 0);
  capTop.rotateZ(-tilt);
  parts.push(part(capTop, 0x1d232d, 0.5));

  const capBot = new THREE.CylinderGeometry(0.090, 0.082, 0.035, 10);
  capBot.translate(0, -0.145, 0);
  capBot.rotateZ(-tilt);
  parts.push(part(capBot, 0x1d232d, 0.5));

  // Fuse head + curved metallic safety spoon lever + brass pull-ring pin
  const fuseHead = new THREE.CylinderGeometry(0.034, 0.042, 0.055, 8);
  fuseHead.translate(0, 0.185, 0);
  fuseHead.rotateZ(-tilt);
  parts.push(part(fuseHead, 0x9aa6b8, 0.5));

  const spoonTop = new THREE.BoxGeometry(0.068, 0.02, 0.034);
  spoonTop.translate(0.034, 0.205, 0);
  spoonTop.rotateZ(-tilt);
  parts.push(part(spoonTop, 0xdce4ef, 0.5));

  const spoonSide = new THREE.BoxGeometry(0.02, 0.19, 0.032);
  spoonSide.translate(0.106, 0.085, 0);
  spoonSide.rotateZ(-tilt - 0.1);
  parts.push(part(spoonSide, 0xc8d2e0, 0.5));

  const pullRing = new THREE.TorusGeometry(0.036, 0.0085, 5, 8);
  pullRing.translate(-0.058, 0.195, 0);
  pullRing.rotateZ(-tilt);
  parts.push(part(pullRing, 0xe8c456, 0.5));

  return mergePickupParts(parts);
}

let cachedKindBaseGeoms: Record<BspPickupKind, THREE.BufferGeometry> | null = null;

function getSharedKindBaseGeometries(): Record<BspPickupKind, THREE.BufferGeometry> {
  if (!cachedKindBaseGeoms) {
    cachedKindBaseGeoms = {
      marker: buildMarkerPickupGeometry(),
      barrel: buildBarrelPickupGeometry(),
      co2: buildCo2PickupGeometry(),
      hopper: buildHopperPickupGeometry(),
      ammo: buildAmmoPickupGeometry(),
      grenade: buildGrenadePickupGeometry(),
    };
  }
  return cachedKindBaseGeoms;
}

/** Exposes shared procedural fallback base geometries for reuse by `droppedGearVfx.ts` & tests. */
export function getSharedPickupBaseGeometry(kind: BspPickupKind): THREE.BufferGeometry {
  return getSharedKindBaseGeometries()[kind];
}

// Module-wide normalized real `.md3`/`.md2` geometry cache (ONE shared template per subtype across the entire app!)
const realPickupGeometryCache = new Map<string, THREE.BufferGeometry>();
const realPickupLoadPromises = new Map<string, Promise<THREE.BufferGeometry | null>>();

/** Registers a pre-loaded/parsed real `.md3`/`.md2` geometry into the shared subtype cache (idempotent). */
export function registerRealPickupGeometry(
  subtypeKey: string,
  rawGeom: THREE.BufferGeometry,
  options?: NormalizePickupGeometryOptions,
): THREE.BufferGeometry {
  const existing = realPickupGeometryCache.get(subtypeKey);
  if (existing) return existing;
  const normalized = createNormalizedPickupGeometry(rawGeom, options);
  realPickupGeometryCache.set(subtypeKey, normalized);
  return normalized;
}

/** Returns a cached normalized real geometry for `subtypeKey`, or `null` if not loaded yet. */
export function getCachedRealPickupGeometry(subtypeKey: string): THREE.BufferGeometry | null {
  return realPickupGeometryCache.get(subtypeKey) ?? null;
}

/** Clears cached real pickup template geometries (primarily for deterministic unit test teardown). */
export function clearRealPickupGeometryCache(): void {
  for (const geom of realPickupGeometryCache.values()) {
    geom.dispose();
  }
  realPickupGeometryCache.clear();
  realPickupLoadPromises.clear();
}

/**
 * Optional item loader delegate (wired directly to `md3Loader.ts`'s `loadItemMd3` / `loadItemMd2`).
 * Silently resolves to `null` when unavailable so standalone mode has zero console errors.
 */
async function fetchNormalizedRealPickupGeometry(
  spec: PickupRealModelSpec,
): Promise<THREE.BufferGeometry | null> {
  const cached = realPickupGeometryCache.get(spec.subtypeKey);
  if (cached) return cached;

  let pending = realPickupLoadPromises.get(spec.subtypeKey);
  if (!pending) {
    pending = (async (): Promise<THREE.BufferGeometry | null> => {
      if (typeof fetch !== 'function') return null;
      try {
        let rawGeom: THREE.BufferGeometry | null = null;
        if (spec.format === 'marker_md3' && spec.markerId) {
          const grp = await loadThirdPersonMarkerMd3(spec.markerId);
          if (grp) {
            for (const ch of grp.children) {
              if (ch instanceof THREE.Mesh && ch.geometry) {
                rawGeom = ch.geometry;
                break;
              }
            }
          }
        } else if (spec.format === 'md3') {
          rawGeom = await loadItemMd3(spec.relPath);
        } else if (spec.format === 'md2') {
          rawGeom = await loadItemMd2(spec.relPath);
        }
        if (!rawGeom) return null;
        const normalized = createNormalizedPickupGeometry(rawGeom, {
          targetMaxExtentMeters: spec.targetMaxExtentMeters,
          tiltZ: spec.tiltZ,
          tiltX: spec.tiltX,
          rotateY: spec.rotateY,
          defaultRole: spec.defaultRole,
        });
        realPickupGeometryCache.set(spec.subtypeKey, normalized);
        return normalized;
      } catch {
        return null;
      }
    })();
    realPickupLoadPromises.set(spec.subtypeKey, pending);
  }
  return pending;
}

function createInstancedFromTemplate(
  template: THREE.BufferGeometry,
  capacity: number,
): THREE.InstancedBufferGeometry {
  const geom = new THREE.InstancedBufferGeometry();
  if (template.index) geom.setIndex(template.index);
  for (const name of Object.keys(template.attributes)) {
    geom.setAttribute(name, template.attributes[name]);
  }
  geom.instanceCount = capacity;
  return geom;
}

function replaceInstancedBaseTemplate(
  geom: THREE.InstancedBufferGeometry,
  template: THREE.BufferGeometry,
): void {
  geom.setIndex(template.index ? template.index : null);
  geom.setAttribute('position', template.attributes.position);
  geom.setAttribute('normal', template.attributes.normal);
  geom.setAttribute('uv', template.attributes.uv);
  geom.setAttribute('aPartColor', template.attributes.aPartColor);
  geom.boundingSphere = template.boundingSphere ? template.boundingSphere.clone() : null;
  geom.boundingBox = template.boundingBox ? template.boundingBox.clone() : null;
}

// ============================================================================
// WORLD PICKUPS SYSTEM (ULTRA-LOW INSTANCED DRAW CALLS + REAL MD3/MD2 UPGRADE)
// ============================================================================

interface KindBatch {
  batchKey: string;
  kind: BspPickupKind;
  subtypeKey: string | null;
  usesRealModel: boolean;
  mesh: THREE.Mesh;
  geom: THREE.InstancedBufferGeometry;
  count: number;
  /** Maps local batch index -> global `map.pickups` index. */
  globalIndices: Int32Array;
  posPhase: Float32Array;
  scaleVis: Float32Array;
  colorMeta: Float32Array;
  posPhaseAttr: THREE.InstancedBufferAttribute;
  scaleVisAttr: THREE.InstancedBufferAttribute;
  colorMetaAttr: THREE.InstancedBufferAttribute;
  scaleDirty: boolean;
}

interface TrackedPickupState {
  kind: BspPickupKind;
  subtype: string;
  subtypeKey: string;
  respawnSec: number;
  available: boolean;
  takenAtSec: number;
  visScale: number;
  batchKey: string;
  batchSlot: number;
  settledX: number;
  settledY: number;
  settledZ: number;
  floorY: number;
  phase: number;
  baseScale: number;
  colorHex: number;
  metalBoost: number;
}

const PROBE_A: Vec3 = [0, 0, 0];
const PROBE_B: Vec3 = [0, 0, 0];
const PICKUP_SETTLE_MINS: Vec3 = [-8, -8, -8];
const PICKUP_SETTLE_MAXS: Vec3 = [8, 8, 8];
const SCRATCH_TRACE = createTraceResult();
const SCRATCH_COLOR = new THREE.Color();

export const PICKUP_FLOOR_PROBE_DIST_Q2 = 256;
export const PICKUP_FLOOR_RAY_FALLBACK_DIST_Q2 = 512;

export interface GroundedPickupElevation {
  floorQ2Z: number;
  pickupQ2Z: number;
  grounded: boolean;
}

/**
 * Settles a BSP pickup entity cleanly onto solid floor / bunker-top geometry using a `-256u`
 * box sweep with a `-512u` center-ray fallback (`MASK_PLAYERSOLID`), eliminating mid-air
 * floating floor rings on maps like `pbcup` where entities spawn 68u-116u above ground!
 */
export function resolvePickupGroundZ(
  origin: Vec3,
  collider: BspCollider | null | undefined,
  minMapFloorQ2Z = -Infinity,
): GroundedPickupElevation {
  const ox = origin[0];
  const oy = origin[1];
  const oz = origin[2];
  let floorQ2Z = Math.max(minMapFloorQ2Z, oz - 16);
  let pickupQ2Z = oz;
  let grounded = false;

  if (collider) {
    PROBE_A[0] = ox;
    PROBE_A[1] = oy;
    PROBE_A[2] = oz + 12;
    PROBE_B[0] = ox;
    PROBE_B[1] = oy;
    PROBE_B[2] = oz - PICKUP_FLOOR_PROBE_DIST_Q2;
    const boxTr = collider.traceBoxInto(
      PICKUP_SETTLE_MINS,
      PICKUP_SETTLE_MAXS,
      PROBE_A,
      PROBE_B,
      MASK_SHOT,
      SCRATCH_TRACE,
    );
    if (boxTr.hit && !boxTr.startsolid && boxTr.planeNormal[2] > 0.6) {
      // Box mins.z = -8, so true floor surface is `endpos[2] - 8`
      floorQ2Z = boxTr.endpos[2] - 8;
      pickupQ2Z = floorQ2Z + 18;
      grounded = true;
    } else {
      // Fallback ray sweep catches tight crates, ledges, or >256u drop offsets
      PROBE_A[2] = oz + 4;
      PROBE_B[2] = oz - PICKUP_FLOOR_RAY_FALLBACK_DIST_Q2;
      const rayTr = collider.traceRayInto(PROBE_A, PROBE_B, MASK_PLAYERSOLID, SCRATCH_TRACE);
      if (rayTr.hit && !rayTr.startsolid && rayTr.planeNormal[2] > 0.5) {
        floorQ2Z = rayTr.endpos[2];
        pickupQ2Z = floorQ2Z + 18;
        grounded = true;
      }
    }
  }

  return { floorQ2Z, pickupQ2Z, grounded };
}

export interface WorldPickupsStats {
  totalPickups: number;
  availablePickups: number;
  activeDrawCalls: number;
  byKind: Record<BspPickupKind, number>;
  realModelsLoaded: number;
}

/**
 * High-refresh GPU-Instanced 3D DP2 World Pickups + Diegetic Floor Radial-Fill Respawn Rings.
 *
 * - Strictly uses `InstancedBufferGeometry` + `InstancedBufferAttribute` + TSL `NodeMaterial`
 *   (<= 7 vertex attributes per geometry, max 7 draw calls in procedural mode and 1 shared
 *   geometry per promoted real `.md3`/`.md2` subtype!).
 * - Zero CPU matrix math for hover/spin (driven by a single `uTime` uniform!).
 * - Zero per-frame heap allocations in `update()`.
 */
export type PickupQualityPreset = 'esports' | 'ultra' | 'raw';

export class WorldPickupsSystem {
  readonly group = new THREE.Group();

  private readonly uTime = uniform(0.0);
  private readonly pickupMat: THREE.MeshStandardNodeMaterial;
  private readonly ringMat: THREE.MeshBasicNodeMaterial;

  private simTime = 0;
  private qualityPreset: PickupQualityPreset = 'esports';
  private showFloorRings = false;
  private batches = new Map<string, KindBatch>();
  private tracked: TrackedPickupState[] = [];
  private availScratch = new Uint8Array(0);
  private lastTeam1Hex = -1;
  private mapGeneration = 0;
  private disposed = false;

  // Diegetic floor radial-fill respawn rings (1 InstancedBufferGeometry draw call for ALL pads!)
  private ringMesh: THREE.Mesh | null = null;
  private ringGeom: THREE.InstancedBufferGeometry | null = null;
  private ringPosRadius = new Float32Array(0);
  private ringColor = new Float32Array(0);
  private ringState = new Float32Array(0);
  private ringStateAttr: THREE.InstancedBufferAttribute | null = null;
  private ringPendingUpload = false;

  constructor() {
    this.group.name = 'dp2_world_pickups';
    this.group.userData.dp3NoDynamicShadow = true;
    this.group.userData.dp3NoReflection = true;
    this.group.userData.dp3NoReflectiveOverride = true;
    const uTime = this.uTime;

    // --- Shared GPU-Spinning & Hovering Metallic PBR Material for all 6 DP2 Pickup Kinds ---
    this.pickupMat = new THREE.MeshStandardNodeMaterial({
      roughness: 0.22,
      metalness: 0.56,
    });

    this.pickupMat.positionNode = Fn(() => {
      const posPhase = attribute('aInstPosPhase', 'vec4');
      const scaleVis = attribute('aInstScaleVis', 'vec4');
      const phase = posPhase.w;

      // Smooth GPU yaw spin & bobbing hover — zero CPU matrix updates at 180Hz-360Hz!
      const yaw = uTime.mul(1.45).add(phase);
      const hoverY = sin(uTime.mul(2.45).add(phase)).mul(0.085);
      const c = cos(yaw);
      const s = sin(yaw);

      const vis = scaleVis.w;
      const sp = positionLocal.mul(scaleVis.xyz).mul(vis);
      const rx = sp.x.mul(c).add(sp.z.mul(s));
      const rz = sp.z.mul(c).sub(sp.x.mul(s));

      // Rotate vertex normals identically on GPU so metallic specular sweeps crisply as pickups spin!
      const nx = normalLocal.x.mul(c).add(normalLocal.z.mul(s));
      const nz = normalLocal.z.mul(c).sub(normalLocal.x.mul(s));
      normalLocal.assign(vec3(nx, normalLocal.y, nz));

      return vec3(rx, sp.y.add(hoverY), rz).add(posPhase.xyz);
    })();

    this.pickupMat.colorNode = Fn(() => {
      const partCol = attribute('aPartColor', 'vec4');
      const instCol = attribute('aInstColor', 'vec4');
      const role = partCol.w;
      // role ~ 0: primary tinted body; role ~ 0.5: fixed metallic hardware; role ~ 1: vibrant accent/balls
      const primary = partCol.xyz.mul(instCol.xyz);
      const hardware = partCol.xyz;
      const accent = mix(partCol.xyz, instCol.xyz, float(0.65)).mul(1.15);
      const lowMix = mix(primary, hardware, smoothstep(float(0.2), float(0.45), role));
      return mix(lowMix, accent, smoothstep(float(0.65), float(0.9), role));
    })();

    this.pickupMat.metalnessNode = Fn(() => {
      const partCol = attribute('aPartColor', 'vec4');
      const instCol = attribute('aInstColor', 'vec4');
      const isAccent = smoothstep(float(0.65), float(0.9), partCol.w);
      return mix(clamp(instCol.w, float(0.15), float(0.92)), float(0.10), isAccent);
    })();

    this.pickupMat.roughnessNode = Fn(() => {
      const partCol = attribute('aPartColor', 'vec4');
      const isAccent = smoothstep(float(0.65), float(0.9), partCol.w);
      return mix(float(0.24), float(0.12), isAccent);
    })();

    this.pickupMat.emissiveNode = Fn(() => {
      const partCol = attribute('aPartColor', 'vec4');
      const instCol = attribute('aInstColor', 'vec4');
      const posPhase = attribute('aInstPosPhase', 'vec4');
      const isAccent = smoothstep(float(0.65), float(0.9), partCol.w);
      const pulse = float(0.75).add(sin(uTime.mul(3.2).add(posPhase.w)).mul(0.25));
      // Crisp readable glow on accent bands/paintballs + subtle visibility lift on dark maps
      return instCol.xyz.mul(float(0.10).add(isAccent.mul(0.36).mul(pulse)));
    })();

    // --- Shared Diegetic Floor Radial-Fill Respawn Ring TSL Material (1 draw call!) ---
    this.ringMat = new THREE.MeshBasicNodeMaterial({
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });

    this.ringMat.positionNode = Fn(() => {
      const pr = attribute('aRingPosRadius', 'vec4');
      // Plane lies flat in XZ plane at exact floor elevation pr.y
      return vec3(positionLocal.x.mul(pr.w), float(0.0), positionLocal.y.mul(pr.w)).add(pr.xyz);
    })();

    this.ringMat.colorNode = Fn(() => {
      const col = attribute('aRingColor', 'vec3');
      const st = attribute('aRingState', 'vec4');
      const avail = st.x;
      const progress = st.y;
      const p = uv().mul(2.0).sub(vec2(1.0, 1.0));
      // Clockwise sweep [0..1] starting at 12 o'clock (epsilon avoids atan2(0,0) edge case)
      const angNorm = atan(p.x.negate(), p.y.negate().add(1e-5)).div(PI2).add(0.5);
      const tipDist = abs(angNorm.sub(progress));
      const tipGlow = smoothstep(float(0.06), float(0.0), tipDist)
        .mul(float(1.0).sub(avail))
        .mul(step(float(0.02), progress));
      // Warm-white leading edge spark on radial countdown arc; crisp category tint when available
      const base = mix(col.mul(0.95), col.mul(1.22), avail);
      return mix(base, vec3(1.0, 1.0, 1.0), tipGlow.mul(0.72));
    })();

    this.ringMat.opacityNode = Fn(() => {
      const st = attribute('aRingState', 'vec4');
      const avail = st.x;
      const progress = st.y;
      const phase = st.z;

      const p = uv().mul(2.0).sub(vec2(1.0, 1.0));
      const r = length(p);
      const aa = max(fwidth(r), float(0.014));

      // Crisp outer ring SDF (`r` in 0.72..0.86)
      const outerBand = smoothstep(float(0.72).sub(aa), float(0.72).add(aa), r).mul(
        float(1.0).sub(smoothstep(float(0.86).sub(aa), float(0.86).add(aa), r)),
      );
      // Soft grounded floor halo inside ring when available
      const innerGlow = smoothstep(float(0.76), float(0.18), r).mul(0.14);
      const pulse = float(0.78).add(sin(uTime.mul(2.8).add(phase)).mul(0.22));
      const availAlpha = outerBand.mul(0.68).mul(pulse).add(innerGlow.mul(pulse));

      // Respawning state: dim track + razor-sharp radial-fill progress arc!
      const angNorm = atan(p.x.negate(), p.y.negate().add(1e-5)).div(PI2).add(0.5);
      const inArc = step(angNorm, progress);
      const arcBand = smoothstep(float(0.68).sub(aa), float(0.68).add(aa), r).mul(
        float(1.0).sub(smoothstep(float(0.88).sub(aa), float(0.88).add(aa), r)),
      );
      const trackAlpha = outerBand.mul(0.20);
      const fillAlpha = arcBand.mul(inArc).mul(0.86);
      const respawnAlpha = max(trackAlpha, fillAlpha);

      return mix(respawnAlpha, availAlpha, avail);
    })();
  }

  private clearMapMeshes(): void {
    this.mapGeneration++;
    for (const batch of this.batches.values()) {
      this.group.remove(batch.mesh);
      batch.geom.dispose();
    }
    this.batches.clear();
    if (this.ringMesh) {
      this.group.remove(this.ringMesh);
      this.ringMesh = null;
    }
    if (this.ringGeom) {
      this.ringGeom.dispose();
      this.ringGeom = null;
    }
    this.ringStateAttr = null;
    this.tracked = [];
    this.lastTeam1Hex = -1;
  }

  private createBatchFromIndices(
    batchKey: string,
    kind: BspPickupKind,
    subtypeKey: string | null,
    indices: readonly number[],
    template: THREE.BufferGeometry,
    usesRealModel: boolean,
  ): KindBatch {
    const count = indices.length;
    const geom = createInstancedFromTemplate(template, count);
    const globalIndices = new Int32Array(count);
    const posPhase = new Float32Array(count * 4);
    const scaleVis = new Float32Array(count * 4);
    const colorMeta = new Float32Array(count * 4);

    let anyVisible = false;
    for (let s = 0; s < count; s++) {
      const gi = indices[s];
      const tr = this.tracked[gi];
      globalIndices[s] = gi;
      tr.batchKey = batchKey;
      tr.batchSlot = s;

      const o = s * 4;
      posPhase[o] = tr.settledX;
      posPhase[o + 1] = tr.settledY;
      posPhase[o + 2] = tr.settledZ;
      posPhase[o + 3] = tr.phase;

      // Real subtype-specific meshes (e.g. co2/12g..20oz, g_pgp..g_carbine) already carry exact physical scale!
      const sc = usesRealModel && subtypeKey !== null ? 1.0 : tr.baseScale;
      scaleVis[o] = sc;
      scaleVis[o + 1] = sc;
      scaleVis[o + 2] = sc;
      scaleVis[o + 3] = tr.visScale;
      if (tr.visScale > 0.005) anyVisible = true;

      SCRATCH_COLOR.setHex(tr.colorHex);
      colorMeta[o] = SCRATCH_COLOR.r;
      colorMeta[o + 1] = SCRATCH_COLOR.g;
      colorMeta[o + 2] = SCRATCH_COLOR.b;
      colorMeta[o + 3] = tr.metalBoost;
    }

    const posPhaseAttr = new THREE.InstancedBufferAttribute(posPhase, 4);
    const scaleVisAttr = new THREE.InstancedBufferAttribute(scaleVis, 4);
    scaleVisAttr.setUsage(THREE.DynamicDrawUsage);
    const colorMetaAttr = new THREE.InstancedBufferAttribute(colorMeta, 4);

    geom.setAttribute('aInstPosPhase', posPhaseAttr);
    geom.setAttribute('aInstScaleVis', scaleVisAttr);
    geom.setAttribute('aInstColor', colorMetaAttr);

    const mesh = new THREE.Mesh(geom, this.pickupMat);
    mesh.name = `pickups_${batchKey.replace(/[^a-z0-9_]+/gi, '_')}`;
    mesh.frustumCulled = false;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.visible = anyVisible;
    mesh.userData.dp3NoDynamicShadow = true;
    mesh.userData.dp3NoReflection = true;
    mesh.userData.dp3NoReflectiveOverride = true;
    this.group.add(mesh);

    const batch: KindBatch = {
      batchKey,
      kind,
      subtypeKey,
      usesRealModel,
      mesh,
      geom,
      count,
      globalIndices,
      posPhase,
      scaleVis,
      colorMeta,
      posPhaseAttr,
      scaleVisAttr,
      colorMetaAttr,
      scaleDirty: false,
    };
    this.batches.set(batchKey, batch);
    return batch;
  }

  /**
   * Builds compact GPU-instanced batches for all pickups in `map.pickups` (max 6 pickup draw calls +
   * 1 floor ring draw call = 7 draw calls synchronously with procedural fallback, then seamlessly
   * promotes subtypes in the background to shared real `.md3`/`.md2` geometries when served!).
   */
  setMap(map: BspMapData, collider?: BspCollider | null): void {
    this.clearMapMeshes();
    if (this.disposed) return;

    const raw = map.pickups;
    const total = raw.length;
    if (total === 0) return;

    const gen = this.mapGeneration;
    this.availScratch = new Uint8Array(total);
    this.tracked = new Array<TrackedPickupState>(total);

    const indicesByKind: Record<BspPickupKind, number[]> = {
      marker: [],
      barrel: [],
      co2: [],
      hopper: [],
      ammo: [],
      grenade: [],
    };
    const minMapFloorQ2Z = map.bounds.mins[2];
    const minMapFloorY = minMapFloorQ2Z * Q2_TO_M;

    for (let i = 0; i < total; i++) {
      const pk = raw[i];
      const ox = pk.origin[0];
      const oy = pk.origin[1];
      const settled = resolvePickupGroundZ(pk.origin, collider, minMapFloorQ2Z);

      const threeX = ox * Q2_TO_M;
      const threeY = settled.pickupQ2Z * Q2_TO_M + 0.16;
      const threeZ = -oy * Q2_TO_M;
      const floorY = Math.max(minMapFloorY, settled.floorQ2Z * Q2_TO_M) + 0.024;
      const finalY = Math.max(floorY + 0.42, threeY);

      const list = indicesByKind[pk.kind];
      const slot = list.length;
      list.push(i);

      const metalBoost =
        pk.kind === 'barrel' ? 0.88 : pk.kind === 'co2' ? 0.78 : pk.kind === 'marker' ? 0.66 : 0.34;

      this.tracked[i] = {
        kind: pk.kind,
        subtype: pk.subtype,
        subtypeKey: resolvePickupSubtypeKey(pk.kind, pk.subtype),
        respawnSec: PICKUP_RESPAWN_SECONDS[pk.kind] ?? 15,
        available: true,
        takenAtSec: 0,
        visScale: 1.0,
        batchKey: pk.kind,
        batchSlot: slot,
        settledX: threeX,
        settledY: finalY,
        settledZ: threeZ,
        floorY,
        phase: (i * 1.6180339) % (Math.PI * 2),
        baseScale: getPickupSubtypeScale(pk.kind, pk.subtype),
        colorHex: getPickupKindColorHex(pk.kind, pk.subtype, map.teamColors),
        metalBoost,
      };
    }

    const templates = getSharedKindBaseGeometries();

    // Build 1 InstancedBufferGeometry draw call per present pickup kind (promotes to real MD3/MD2 in-place or per-subtype!)
    for (const kind of ALL_PICKUP_KINDS) {
      const list = indicesByKind[kind];
      if (list.length === 0) continue;
      this.createBatchFromIndices(kind, kind, null, list, templates[kind], false);
    }

    // Default floor rings OFF on classic DP2 maps & .dm2 demos; only build & populate when opted in!
    this.ringPendingUpload = false;
    if (this.showFloorRings) {
      this.ensureRingMeshBuilt();
    }

    // Kick off non-blocking real `.md3`/`.md2` hydration (fails silently when DP3_PBALL_DIR is absent!)
    void this.hydrateRealModelsForGeneration(gen);
  }

  private ensureRingMeshBuilt(): void {
    const total = this.tracked.length;
    if (total === 0 || this.ringMesh) return;

    const baseRingPlane = new THREE.PlaneGeometry(1, 1);
    const ringGeom = createInstancedFromTemplate(baseRingPlane, total);
    baseRingPlane.dispose();

    const ringPosRadius = new Float32Array(total * 4);
    const ringColor = new Float32Array(total * 3);
    const ringState = new Float32Array(total * 4);

    for (let i = 0; i < total; i++) {
      const tr = this.tracked[i];
      const o4 = i * 4;
      const o3 = i * 3;
      const radius = tr.kind === 'marker' ? 0.96 : tr.kind === 'barrel' ? 0.88 : 0.78;
      ringPosRadius[o4] = tr.settledX;
      ringPosRadius[o4 + 1] = tr.floorY;
      ringPosRadius[o4 + 2] = tr.settledZ;
      ringPosRadius[o4 + 3] = radius;

      SCRATCH_COLOR.setHex(PICKUP_CATEGORY_HEX[tr.kind] ?? 0x57e86b);
      ringColor[o3] = SCRATCH_COLOR.r;
      ringColor[o3 + 1] = SCRATCH_COLOR.g;
      ringColor[o3 + 2] = SCRATCH_COLOR.b;

      ringState[o4] = tr.available ? 1.0 : 0.0;
      ringState[o4 + 1] = computePickupRespawnProgress(
        this.simTime - tr.takenAtSec,
        tr.respawnSec,
        tr.available,
      );
      ringState[o4 + 2] = (i * 1.17) % (Math.PI * 2);
      ringState[o4 + 3] = 0.0;
    }

    const ringPosAttr = new THREE.InstancedBufferAttribute(ringPosRadius, 4);
    const ringColAttr = new THREE.InstancedBufferAttribute(ringColor, 3);
    const ringStateAttr = new THREE.InstancedBufferAttribute(ringState, 4);
    ringStateAttr.setUsage(THREE.DynamicDrawUsage);

    // 6 total attributes: position, normal, uv, aRingPosRadius, aRingColor, aRingState (<= 8 WebGPU limit!)
    ringGeom.setAttribute('aRingPosRadius', ringPosAttr);
    ringGeom.setAttribute('aRingColor', ringColAttr);
    ringGeom.setAttribute('aRingState', ringStateAttr);

    const ringMesh = new THREE.Mesh(ringGeom, this.ringMat);
    ringMesh.name = 'pickup_respawn_rings';
    ringMesh.frustumCulled = false;
    ringMesh.castShadow = false;
    ringMesh.receiveShadow = false;
    ringMesh.renderOrder = 1;
    ringMesh.visible = this.showFloorRings && this.qualityPreset !== 'raw';
    ringMesh.userData.dp3NoDynamicShadow = true;
    ringMesh.userData.dp3NoReflection = true;
    ringMesh.userData.dp3NoReflectiveOverride = true;
    this.group.add(ringMesh);

    this.ringMesh = ringMesh;
    this.ringGeom = ringGeom;
    this.ringPosRadius = ringPosRadius;
    this.ringColor = ringColor;
    this.ringState = ringState;
    this.ringStateAttr = ringStateAttr;
    this.ringPendingUpload = false;
  }

  /**
   * Promotes all pickups on the current map matching `subtypeKey` to a shared normalized real
   * `.md3`/`.md2` geometry (1 `InstancedBufferGeometry` draw call per unique subtype across the map;
   * zero extra draw calls when a kind has a single subtype!).
   */
  promoteSubtypeGeometry(subtypeKey: string, rawOrNormalizedGeom: THREE.BufferGeometry): boolean {
    if (this.disposed || this.tracked.length === 0) return false;

    // Locate all tracked pickup indices matching this subtypeKey
    const matchingIndices: number[] = [];
    let matchedKind: BspPickupKind | null = null;
    for (let i = 0; i < this.tracked.length; i++) {
      if (this.tracked[i].subtypeKey === subtypeKey) {
        matchingIndices.push(i);
        matchedKind = this.tracked[i].kind;
      }
    }
    if (matchingIndices.length === 0 || !matchedKind) return false;

    const spec = resolvePickupRealModelSpec(matchedKind, this.tracked[matchingIndices[0]].subtype);
    const template = rawOrNormalizedGeom.getAttribute('aPartColor')
      ? rawOrNormalizedGeom
      : registerRealPickupGeometry(subtypeKey, rawOrNormalizedGeom, {
          targetMaxExtentMeters: spec?.targetMaxExtentMeters ?? 0.45,
          tiltZ: spec?.tiltZ,
          tiltX: spec?.tiltX,
          rotateY: spec?.rotateY,
          defaultRole: spec?.defaultRole ?? 0,
        });

    // Check if an existing subtype batch already exists -> swap template in-place
    const existingSub = this.batches.get(subtypeKey);
    if (existingSub) {
      replaceInstancedBaseTemplate(existingSub.geom, template);
      existingSub.usesRealModel = true;
      return true;
    }

    // Check if the kind-level batch contains ONLY this subtype -> promote in-place (ZERO extra draw calls!)
    const kindBatch = this.batches.get(matchedKind);
    if (kindBatch && kindBatch.count === matchingIndices.length) {
      replaceInstancedBaseTemplate(kindBatch.geom, template);
      kindBatch.subtypeKey = subtypeKey;
      kindBatch.usesRealModel = true;
      for (let s = 0; s < kindBatch.count; s++) {
        const o = s * 4;
        kindBatch.scaleVis[o] = 1.0;
        kindBatch.scaleVis[o + 1] = 1.0;
        kindBatch.scaleVis[o + 2] = 1.0;
      }
      kindBatch.scaleVisAttr.needsUpdate = true;
      return true;
    }

    // Multiple subtypes share this kind -> split matching subtype into its own shared InstancedBufferGeometry
    if (kindBatch) {
      const remaining: number[] = [];
      for (let s = 0; s < kindBatch.count; s++) {
        const gi = kindBatch.globalIndices[s];
        if (this.tracked[gi].subtypeKey !== subtypeKey) {
          remaining.push(gi);
        }
      }
      this.group.remove(kindBatch.mesh);
      kindBatch.geom.dispose();
      this.batches.delete(matchedKind);

      if (remaining.length > 0) {
        const fallbackTemplate = getSharedKindBaseGeometries()[matchedKind];
        this.createBatchFromIndices(matchedKind, matchedKind, null, remaining, fallbackTemplate, false);
      }
    }

    this.createBatchFromIndices(subtypeKey, matchedKind, subtypeKey, matchingIndices, template, true);
    return true;
  }

  /**
   * Asynchronously hydrates unique real `.md3`/`.md2` pickup meshes present on the active map,
   * sharing ONE normalized geometry per subtype across all pads. Safe to await in tests or fire-and-forget.
   */
  async hydrateRealModels(): Promise<number> {
    return this.hydrateRealModelsForGeneration(this.mapGeneration);
  }

  private async hydrateRealModelsForGeneration(gen: number): Promise<number> {
    if (this.disposed || this.tracked.length === 0) return 0;

    // Collect unique specs present on the current map
    const specs = new Map<string, PickupRealModelSpec>();
    for (let i = 0; i < this.tracked.length; i++) {
      const tr = this.tracked[i];
      if (specs.has(tr.subtypeKey)) continue;
      const spec = resolvePickupRealModelSpec(tr.kind, tr.subtype);
      if (spec) specs.set(tr.subtypeKey, spec);
    }
    if (specs.size === 0) return 0;

    const results = await Promise.all(
      Array.from(specs.values()).map(async (spec) => ({
        spec,
        geom: await fetchNormalizedRealPickupGeometry(spec),
      })),
    );

    if (this.disposed || this.mapGeneration !== gen) return 0;

    let promoted = 0;
    for (const { spec, geom } of results) {
      if (!geom) continue;
      if (this.promoteSubtypeGeometry(spec.subtypeKey, geom)) {
        promoted++;
      }
    }
    return promoted;
  }

  /**
   * Toggles optional diegetic pickup floor respawn rings (default OFF for authentic classic DP2 maps & `.dm2` demos).
   */
  setShowFloorRings(enabled: boolean): void {
    this.showFloorRings = Boolean(enabled);
    if (this.showFloorRings && this.tracked.length > 0) {
      this.ensureRingMeshBuilt();
    }
    if (this.ringMesh) {
      const visible = this.showFloorRings && this.qualityPreset !== 'raw' && this.tracked.length > 0;
      this.ringMesh.visible = visible;
      if (this.ringGeom) {
        this.ringGeom.instanceCount = visible ? this.tracked.length : 0;
      }
      if (visible && this.ringStateAttr) {
        const rs = this.ringState;
        for (let i = 0; i < this.tracked.length; i++) {
          const tr = this.tracked[i];
          const o4 = i * 4;
          rs[o4] = tr.available ? 1.0 : 0.0;
          rs[o4 + 1] = computePickupRespawnProgress(
            this.simTime - tr.takenAtSec,
            tr.respawnSec,
            tr.available,
          );
        }
        this.ringPendingUpload = false;
        this.ringStateAttr.needsUpdate = true;
      }
    }
  }

  getShowFloorRings(): boolean {
    return this.showFloorRings;
  }

  /**
   * Adapts pickup visual overhead to the active quality preset:
   * hides transparent floor rings in `'raw'` (`360Hz RAW` zero floor overdraw!) and whenever
   * `showFloorRings` is disabled (default OFF!).
   */
  setQualityPreset(preset: PickupQualityPreset): void {
    this.qualityPreset = preset;
    if (this.ringMesh) {
      const visible = this.showFloorRings && preset !== 'raw' && this.tracked.length > 0;
      this.ringMesh.visible = visible;
      if (this.ringGeom) {
        this.ringGeom.instanceCount = visible ? this.tracked.length : 0;
      }
      if (visible && this.ringPendingUpload && this.ringStateAttr) {
        this.ringPendingUpload = false;
        this.ringStateAttr.needsUpdate = true;
      }
    }
  }

  /** Alias matching Wave 2 VFX systems (`setPreset('esports' | 'ultra' | 'raw')`). */
  setPreset(preset: PickupQualityPreset): void {
    this.setQualityPreset(preset);
  }

  getQualityPreset(): PickupQualityPreset {
    return this.qualityPreset;
  }

  /**
   * Zero-allocation per-frame update syncing authoritative `WorldSnapshot.pickupMask`,
   * GPU spin/hover `uTime`, smooth pop-in/out scales, and floor radial respawn arcs!
   */
  update(
    dt: number,
    pickupMask?: number[],
    teamColors?: TeamColorsMap,
  ): void {
    const safeDt = Number.isFinite(dt) ? Math.min(0.05, Math.max(0, dt)) : 0;
    this.simTime += safeDt;
    this.uTime.value = this.simTime;

    const total = this.tracked.length;
    if (total === 0) return;

    // Optional live team tint refresh for ammo pods when teamColors changes
    if (teamColors) {
      const t1Hex = TEAM_HEX[teamColors[1]];
      if (t1Hex !== this.lastTeam1Hex) {
        this.lastTeam1Hex = t1Hex;
        for (const batch of this.batches.values()) {
          if (batch.kind !== 'ammo') continue;
          SCRATCH_COLOR.setHex(t1Hex);
          const cm = batch.colorMeta;
          for (let s = 0; s < batch.count; s++) {
            const o = s * 4;
            cm[o] = SCRATCH_COLOR.r;
            cm[o + 1] = SCRATCH_COLOR.g;
            cm[o + 2] = SCRATCH_COLOR.b;
          }
          batch.colorMetaAttr.needsUpdate = true;
        }
      }
    }

    decodePickupAvailability(pickupMask, total, this.availScratch);

    const ringsActive = this.showFloorRings && this.ringMesh !== null;
    if (!this.showFloorRings && this.ringMesh) {
      this.ringMesh.visible = false;
    }

    let ringDirty = false;
    const rs = this.ringState;
    const popSpeed = Math.min(1, safeDt * 18);

    for (let i = 0; i < total; i++) {
      const tr = this.tracked[i];
      const nowAvail = this.availScratch[i] === 1;

      if (tr.available !== nowAvail) {
        tr.available = nowAvail;
        if (!nowAvail) {
          tr.takenAtSec = this.simTime;
        }
        if (ringsActive) ringDirty = true;
      }

      // Smooth pop-in / vanish scale on pickup mesh without altering instance count
      const targetVis = nowAvail ? 1.0 : 0.0;
      if (Math.abs(tr.visScale - targetVis) > 0.002) {
        tr.visScale += (targetVis - tr.visScale) * (popSpeed > 0 ? popSpeed : 1);
        if (Math.abs(tr.visScale - targetVis) <= 0.005) tr.visScale = targetVis;
        const batch = this.batches.get(tr.batchKey);
        if (batch) {
          batch.scaleVis[tr.batchSlot * 4 + 3] = tr.visScale;
          batch.scaleDirty = true;
        }
      }

      // Only write floor ring state when floor rings are explicitly opted in!
      if (ringsActive) {
        const o4 = i * 4;
        const availVal = nowAvail ? 1.0 : 0.0;
        const progVal = computePickupRespawnProgress(
          this.simTime - tr.takenAtSec,
          tr.respawnSec,
          nowAvail,
        );
        if (rs[o4] !== availVal || Math.abs(rs[o4 + 1] - progVal) > 0.001) {
          rs[o4] = availVal;
          rs[o4 + 1] = progVal;
          ringDirty = true;
        }
      }
    }

    for (const batch of this.batches.values()) {
      if (batch.scaleDirty) {
        batch.scaleDirty = false;
        batch.scaleVisAttr.needsUpdate = true;
        // Skip draw call completely if every pickup in this batch is currently taken
        let anyVisible = false;
        for (let s = 0; s < batch.count; s++) {
          if (batch.scaleVis[s * 4 + 3] > 0.005) {
            anyVisible = true;
            break;
          }
        }
        batch.mesh.visible = anyVisible;
      }
    }

    if (ringsActive && ringDirty && this.ringStateAttr) {
      if (this.qualityPreset === 'raw') {
        this.ringPendingUpload = true;
      } else {
        this.ringPendingUpload = false;
        this.ringStateAttr.needsUpdate = true;
      }
    }
  }

  /** Returns live counts & active draw calls for telemetry & automated test assertions. */
  getStats(): WorldPickupsStats {
    const byKind: Record<BspPickupKind, number> = {
      marker: 0,
      barrel: 0,
      co2: 0,
      hopper: 0,
      ammo: 0,
      grenade: 0,
    };
    let availablePickups = 0;
    for (let i = 0; i < this.tracked.length; i++) {
      const tr = this.tracked[i];
      byKind[tr.kind]++;
      if (tr.available) availablePickups++;
    }
    let activeDrawCalls = 0;
    let realModelsLoaded = 0;
    for (const b of this.batches.values()) {
      if (b.mesh.visible) activeDrawCalls++;
      if (b.usesRealModel) realModelsLoaded++;
    }
    if (this.showFloorRings && this.ringMesh && this.ringMesh.visible && this.tracked.length > 0) {
      activeDrawCalls++;
    }
    return {
      totalPickups: this.tracked.length,
      availablePickups,
      activeDrawCalls,
      byKind,
      realModelsLoaded,
    };
  }

  dispose(): void {
    this.disposed = true;
    this.clearMapMeshes();
    this.pickupMat.dispose();
    this.ringMat.dispose();
  }
}
