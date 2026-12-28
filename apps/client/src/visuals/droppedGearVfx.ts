import * as THREE from 'three/webgpu';
import {
  Fn,
  PI2,
  abs,
  atan,
  attribute,
  clamp,
  cos,
  cross,
  dot,
  float,
  fwidth,
  length,
  max,
  mix,
  normalLocal,
  normalView,
  normalize,
  positionLocal,
  positionViewDirection,
  pow,
  sin,
  smoothstep,
  uniform,
  uv,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import {
  BspCollider,
  BspMapData,
  TeamColor,
  TeamColorsMap,
  Vec3,
  getTeamColor,
  isTeamId,
} from '@dp3/bsp';
import {
  BARREL_PROFILES,
  Co2BottleSize,
  MARKER_PROFILES,
  MarkerId,
  normalizeBarrelId,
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
import {
  NormalizePickupGeometryOptions,
  createNormalizedPickupGeometry,
  getSharedPickupBaseGeometry,
  normalizePickupCo2Tier,
  resolvePickupGroundZ,
} from './worldPickups.js';

// ============================================================================
// Wave 2 Team 3 — 3D Physics-Driven Dropped Gear & Elimination VFX (WebGPU/TSL)
//
// Hard 180Hz-360Hz WebGPU invariants:
// - Strictly `'three/webgpu'` + `'three/tsl'` (ZERO bare `'three'` imports!)
// - Strictly `0` draw calls & `0.00ms` GPU cost when 0 dropped items exist!
// - Strictly `InstancedBufferGeometry` + `InstancedBufferAttribute` (<= 7 vertex
//   attributes per geometry; ZERO deprecated high-UBO matrix batching!)
// - Strictly shared `MeshStandardNodeMaterial` + `MeshBasicNodeMaterial`
//   (ZERO `MeshPhysicalNodeMaterial` bloat!)
// - ZERO top-level `If(...)` — 100% branchless `Fn(() => ...)()` TSL!
// - ALL meshes tagged `userData.dp3NoDynamicShadow = true` & `dp3NoReflection = true`!
// ============================================================================

export type DroppedGearKind =
  | 'marker'
  | 'hopper'
  | 'barrel'
  | 'co2'
  | 'ammo'
  | 'grenade'
  | 'smoke'
  | 'flag';

export type DroppedGearTeamColor = TeamColor | 'neutral';
export type DroppedGearPreset = 'esports' | 'ultra' | 'raw';

export const ALL_DROPPED_GEAR_KINDS: readonly DroppedGearKind[] = [
  'marker',
  'hopper',
  'barrel',
  'co2',
  'ammo',
  'grenade',
  'smoke',
  'flag',
] as const;

export const DEFAULT_MAX_DROPPED_GEAR = 48;
export const DEFAULT_MAX_DROP_RINGS = 64;
export const DROPPED_GEAR_DESPAWN_FADE_MS = 2000;
export const DROPPED_GEAR_DEFAULT_TTL_MS = 25_000;
export const DEFAULT_ELIM_DROP_LIFETIME_MS = 9500;
export const DROPPED_GEAR_GRAVITY_MPS2 = 800 * Q2_TO_M; // Authentic Q2 sv_gravity 800 = 25 m/s^2

/** Authentic 4-team (`red`/`blue`/`yellow`/`purple`) + neutral tournament gold palette for dropped flags & rims. */
export const DROPPED_FLAG_TEAM_HEX: Readonly<Record<DroppedGearTeamColor, number>> = Object.freeze({
  red: TEAM_HEX.red,
  blue: TEAM_HEX.blue,
  yellow: TEAM_HEX.yellow,
  purple: TEAM_HEX.purple,
  neutral: 0xffc83d,
});

export interface DroppedCo2TierVisualSpec {
  tier: Co2BottleSize;
  relPath: string;
  targetExtentMeters: number;
  proceduralScale: number;
  colorHex: number;
  ringRadiusM: number;
}

/** Distinct sizes & anodized colors for all 4 DP2 CO2 canisters (`12g`, `7oz`, `12oz`, `20oz`). */
export const DROPPED_CO2_TIER_SPECS: Readonly<Record<Co2BottleSize, DroppedCo2TierVisualSpec>> =
  Object.freeze({
    '12g': {
      tier: '12g',
      relPath: ITEM_MODEL_PATHS.co2_12g,
      targetExtentMeters: 0.28,
      proceduralScale: 0.72,
      colorHex: 0xe6b84c,
      ringRadiusM: 0.36,
    },
    '7oz': {
      tier: '7oz',
      relPath: ITEM_MODEL_PATHS.co2_7oz,
      targetExtentMeters: 0.36,
      proceduralScale: 0.88,
      colorHex: 0x94b2cf,
      ringRadiusM: 0.42,
    },
    '12oz': {
      tier: '12oz',
      relPath: ITEM_MODEL_PATHS.co2_12oz,
      targetExtentMeters: 0.46,
      proceduralScale: 1.0,
      colorHex: 0x45c8b0,
      ringRadiusM: 0.48,
    },
    '20oz': {
      tier: '20oz',
      relPath: ITEM_MODEL_PATHS.co2_20oz,
      targetExtentMeters: 0.56,
      proceduralScale: 1.18,
      colorHex: 0x3fa8f5,
      ringRadiusM: 0.56,
    },
  });

/**
 * Duck-typed snapshot contract 100% compatible with Team 1's `DroppedItemSnapshot`
 * (`packages/sim/src/protocol.ts`) as well as flexible client/test inputs!
 */
export interface DroppedGearItemInput {
  id: string | number;
  kind: DroppedGearKind;
  subtype?: string;
  origin: Vec3;
  velocity?: Vec3;
  yaw?: number;
  team?: 0 | 1 | 2 | 3 | 4 | number;
  color?: DroppedGearTeamColor | string;
  grounded?: boolean;
  /** Team 1 `DroppedItemSnapshot.ttlMs` (milliseconds remaining until despawn). */
  ttlMs?: number;
  /** Alias for `ttlMs` (milliseconds remaining until despawn). */
  remainingMs?: number;
  /** Total item lifetime in milliseconds (defaults to `25_000`). */
  totalMs?: number;
}

export interface ElimDropInput {
  playerId?: string;
  origin: Vec3;
  velocity?: Vec3;
  yaw?: number;
  team?: 0 | 1 | 2 | 3 | 4 | number;
  color?: DroppedGearTeamColor | string;
  marker?: MarkerId | string;
  /** Spawn a tumbling hopper alongside the dropped marker (auto-false for tube-fed `pgp`). */
  includeHopper?: boolean;
  hopperSubtype?: string;
  /** Spawn a subtle grounded paint-splatter halo on the floor beneath the eliminated player. */
  includeSplatHalo?: boolean;
  /** Local drop visual lifetime in milliseconds (default `9500`, fades cleanly over final 2s). */
  lifetimeMs?: number;
}

/** Duck-typed player snapshot subset compatible with `@dp3/sim` `PlayerSnapshot`. */
export interface EliminationPlayerInput {
  id: string;
  alive: boolean;
  origin: Vec3;
  velocity?: Vec3;
  yaw?: number;
  team?: 0 | 1 | 2 | 3 | 4 | number;
  color?: DroppedGearTeamColor | string;
  marker?: MarkerId | string;
  hopperMax?: number;
  isSpectator?: boolean;
}

export interface DroppedGearStats {
  preset: DroppedGearPreset;
  activeItems: number;
  serverDrops: number;
  localElimDrops: number;
  activeRingCount: number;
  activeDrawCalls: number;
  visible: boolean;
  realModelsLoaded: number;
  byKind: Record<DroppedGearKind, number>;
}

export interface DroppedGearOptions {
  preset?: DroppedGearPreset;
  maxItemsPerSubtype?: number;
  maxRings?: number;
  enableRealModels?: boolean;
}

export interface DroppedGearModelSpec {
  subtypeKey: string;
  format: 'md3' | 'md2' | 'marker_md3';
  relPath: string;
  markerId?: MarkerId;
  normalizeOptions: NormalizePickupGeometryOptions;
}

// ============================================================================
// PURE HELPERS & BALLISTIC TUMBLE PHYSICS (UNIT-TESTABLE IN NODE/VITEST)
// ============================================================================

export function resolveDroppedGearTeamColor(
  color?: string,
  team?: number,
  teamColors?: TeamColorsMap,
): DroppedGearTeamColor {
  if (color) {
    const low = color.toLowerCase().trim();
    if (low === 'red' || low === 'blue' || low === 'yellow' || low === 'purple' || low === 'neutral') {
      return low;
    }
  }
  if (team !== undefined && team !== 0 && isTeamId(team)) {
    return getTeamColor(teamColors, team);
  }
  return 'neutral';
}

export function resolveDroppedGearSubtypeKey(kind: DroppedGearKind, subtype?: string): string {
  if (kind === 'marker') return `marker:${normalizeMarkerId(subtype)}`;
  if (kind === 'co2') return `co2:${normalizePickupCo2Tier(subtype)}`;
  if (kind === 'smoke') return 'smoke';
  if (kind === 'grenade') {
    return (subtype ?? '').toLowerCase().includes('smoke') ? 'smoke' : 'grenade:paint';
  }
  if (kind === 'flag') return 'flag';
  return kind;
}

export function resolveDroppedGearModelSpec(
  kind: DroppedGearKind,
  subtype?: string,
): DroppedGearModelSpec | null {
  if (kind === 'marker') {
    const markerId = normalizeMarkerId(subtype);
    return {
      subtypeKey: `marker:${markerId}`,
      format: 'marker_md3',
      relPath: MARKER_MD3_ASSETS[markerId].md3Path,
      markerId,
      normalizeOptions: {
        targetMaxExtentMeters: markerId === 'pgp' ? 0.42 : markerId === 'carbine' ? 0.68 : 0.64,
        defaultRole: 0,
      },
    };
  }
  if (kind === 'hopper') {
    return {
      subtypeKey: 'hopper',
      format: 'md3',
      relPath: ITEM_MODEL_PATHS.hopper,
      normalizeOptions: { targetMaxExtentMeters: 0.38, defaultRole: 0 },
    };
  }
  if (kind === 'barrel') {
    return {
      subtypeKey: 'barrel',
      format: 'md3',
      relPath: ITEM_MODEL_PATHS.barrel,
      normalizeOptions: { targetMaxExtentMeters: 0.64, defaultRole: 0 },
    };
  }
  if (kind === 'co2') {
    const tier = normalizePickupCo2Tier(subtype);
    const spec = DROPPED_CO2_TIER_SPECS[tier];
    return {
      subtypeKey: `co2:${tier}`,
      format: 'md3',
      relPath: spec.relPath,
      normalizeOptions: { targetMaxExtentMeters: spec.targetExtentMeters, defaultRole: 0 },
    };
  }
  if (kind === 'smoke' || (kind === 'grenade' && (subtype ?? '').toLowerCase().includes('smoke'))) {
    return {
      subtypeKey: 'smoke',
      format: 'md2',
      relPath: ITEM_MODEL_PATHS.grenade_smoke_ground,
      normalizeOptions: { targetMaxExtentMeters: 0.36, defaultRole: 0 },
    };
  }
  if (kind === 'grenade') {
    return {
      subtypeKey: 'grenade:paint',
      format: 'md2',
      relPath: ITEM_MODEL_PATHS.grenade_paint_ground,
      normalizeOptions: { targetMaxExtentMeters: 0.32, defaultRole: 0 },
    };
  }
  if (kind === 'flag') {
    return {
      subtypeKey: 'flag',
      format: 'md2',
      relPath: ITEM_MODEL_PATHS.flag,
      normalizeOptions: {
        targetMaxExtentMeters: 1.65,
        anchorBottom: true,
        defaultRole: 0,
        flagPoleClassification: true,
      },
    };
  }
  return null;
}

export function resolveDroppedGearColorHex(
  item: Pick<DroppedGearItemInput, 'kind' | 'subtype' | 'team' | 'color'>,
  teamColors?: TeamColorsMap,
): number {
  if (item.kind === 'flag') {
    const tc = resolveDroppedGearTeamColor(item.color, item.team, teamColors);
    return DROPPED_FLAG_TEAM_HEX[tc];
  }
  if (item.kind === 'marker') {
    const id = normalizeMarkerId(item.subtype);
    const prof = MARKER_PROFILES[id];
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
  if (item.kind === 'barrel') {
    return BARREL_PROFILES[normalizeBarrelId(item.subtype)].color;
  }
  if (item.kind === 'co2') {
    return DROPPED_CO2_TIER_SPECS[normalizePickupCo2Tier(item.subtype)].colorHex;
  }
  if (item.kind === 'hopper') {
    const cap = normalizeHopperCapacity(item.subtype);
    return cap >= 300 ? 0xa36bff : cap <= 100 ? 0x6280a6 : 0x4f9cff;
  }
  if (item.kind === 'smoke') {
    return 0x7b9488;
  }
  if (item.kind === 'grenade') {
    if ((item.subtype ?? '').toLowerCase().includes('smoke')) return 0x7b9488;
    if (item.color || (item.team !== undefined && item.team !== 0)) {
      const tc = resolveDroppedGearTeamColor(item.color, item.team, teamColors);
      if (tc !== 'neutral') return DROPPED_FLAG_TEAM_HEX[tc];
    }
    return 0xff6b42;
  }
  // ammo
  const tc = resolveDroppedGearTeamColor(item.color, item.team, teamColors);
  return tc !== 'neutral' ? DROPPED_FLAG_TEAM_HEX[tc] : 0x57e86b;
}

export function resolveDroppedGearScale(kind: DroppedGearKind, subtype?: string): number {
  if (kind === 'co2') return DROPPED_CO2_TIER_SPECS[normalizePickupCo2Tier(subtype)].proceduralScale;
  if (kind === 'hopper') {
    const cap = normalizeHopperCapacity(subtype);
    return cap >= 300 ? 1.14 : cap <= 100 ? 0.86 : 1.0;
  }
  if (kind === 'marker') {
    const id = normalizeMarkerId(subtype);
    return id === 'pgp' ? 0.84 : id === 'carbine' ? 1.08 : 1.0;
  }
  if (kind === 'flag') return 1.0;
  return 0.96;
}

export function resolveDroppedGearRestHalfHeight(kind: DroppedGearKind, subtype?: string): number {
  if (kind === 'flag') return 0.02; // Bottom-anchored pole touches floor cleanly!
  if (kind === 'marker') return 0.085;
  if (kind === 'barrel') return 0.045;
  if (kind === 'hopper') return 0.135;
  if (kind === 'co2') {
    const tier = normalizePickupCo2Tier(subtype);
    return tier === '12g' ? 0.045 : tier === '20oz' ? 0.115 : 0.085;
  }
  if (kind === 'grenade' || kind === 'smoke') return 0.085;
  return 0.095;
}

export function resolveDroppedGearRingRadius(kind: DroppedGearKind, subtype?: string): number {
  if (kind === 'flag') return 0.98;
  if (kind === 'marker') return 0.62;
  if (kind === 'co2') return DROPPED_CO2_TIER_SPECS[normalizePickupCo2Tier(subtype)].ringRadiusM;
  if (kind === 'barrel') return 0.56;
  if (kind === 'hopper') return 0.50;
  return 0.44;
}

/**
 * Pure despawn fade envelope: strictly `1.0` until the final `fadeWindowMs` (default `2000ms`),
 * then smoothstep eases cleanly `1.0 -> 0.0` before despawn (`<= 0` returns `0.0`).
 */
export function computeDroppedGearDespawnAlpha(
  remainingMs?: number,
  totalMs?: number,
  fadeWindowMs = DROPPED_GEAR_DESPAWN_FADE_MS,
): number {
  if (remainingMs === undefined || !Number.isFinite(remainingMs)) return 1.0;
  if (remainingMs <= 0) return 0.0;
  const effFade =
    totalMs !== undefined && Number.isFinite(totalMs) && totalMs > 0
      ? Math.min(fadeWindowMs, totalMs * 0.45)
      : fadeWindowMs;
  if (effFade <= 0 || remainingMs >= effFade) return 1.0;
  const t = Math.max(0, Math.min(1, remainingMs / effFade));
  return t * t * (3 - 2 * t);
}

export interface BallisticDropPhysicsState {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  yaw: number;
  pitch: number;
  roll: number;
  spinX: number;
  spinY: number;
  spinZ: number;
  restPitch: number;
  restRoll: number;
  settled: boolean;
  bounces: number;
}

/**
 * Advances client-side ballistic drop tumble & floor bounce settle physics by `dtSec`
 * (zero allocations, unconditionally stable across 60Hz–360Hz!).
 */
export function stepBallisticDropPhysics(
  st: BallisticDropPhysicsState,
  dtSec: number,
  floorYThree: number,
  restHalfHeightM: number,
): void {
  const dt = Number.isFinite(dtSec) ? Math.min(0.05, Math.max(0, dtSec)) : 0;
  if (dt <= 0) return;

  const restY = floorYThree + restHalfHeightM;

  if (!st.settled) {
    st.vy -= DROPPED_GEAR_GRAVITY_MPS2 * dt;
    st.x += st.vx * dt;
    st.y += st.vy * dt;
    st.z += st.vz * dt;

    st.pitch += st.spinX * dt;
    st.yaw += st.spinY * dt;
    st.roll += st.spinZ * dt;

    if (st.y <= restY) {
      st.y = restY;
      if (Math.abs(st.vy) > 0.75 && st.bounces < 4) {
        st.vy = -st.vy * 0.36;
        st.vx *= 0.58;
        st.vz *= 0.58;
        st.spinX *= 0.45;
        st.spinY *= 0.45;
        st.spinZ *= 0.45;
        st.bounces++;
      } else {
        st.vy = 0;
        st.vx *= 0.35;
        st.vz *= 0.35;
        st.spinX = 0;
        st.spinY = 0;
        st.spinZ = 0;
        st.settled = true;
      }
    }
  } else {
    // Dampen any residual horizontal slide & smoothly ease into natural resting orientation
    const damp = Math.exp(-12 * dt);
    st.vx *= damp;
    st.vz *= damp;
    st.x += st.vx * dt;
    st.z += st.vz * dt;
    if (st.y > restY + 0.002) {
      st.y += (restY - st.y) * Math.min(1, dt * 14);
    } else {
      st.y = restY;
    }

    const align = Math.min(1, dt * 10);
    st.pitch += (st.restPitch - st.pitch) * align;
    st.roll += (st.restRoll - st.roll) * align;
  }
}

// ============================================================================
// EXTRA PROCEDURAL FALLBACK GEOMETRIES (`smoke` & `flag`) + REAL MODEL CACHE
// ============================================================================

const SCRATCH_FLAG_COL = new THREE.Color();

function mergeSimpleParts(
  parts: { geom: THREE.BufferGeometry; colorHex: number; role: 0 | 0.5 | 1 }[],
): THREE.BufferGeometry {
  const expanded: { g: THREE.BufferGeometry; r: number; gC: number; b: number; role: number }[] = [];
  let totalVerts = 0;

  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    const g = p.geom.index ? p.geom.toNonIndexed() : p.geom;
    if (!g.getAttribute('normal')) g.computeVertexNormals();
    SCRATCH_FLAG_COL.setHex(p.colorHex);
    totalVerts += g.getAttribute('position').count;
    expanded.push({
      g,
      r: SCRATCH_FLAG_COL.r,
      gC: SCRATCH_FLAG_COL.g,
      b: SCRATCH_FLAG_COL.b,
      role: p.role,
    });
  }

  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const uvs = new Float32Array(totalVerts * 2);
  const partColors = new Float32Array(totalVerts * 4);

  let cursor = 0;
  for (let i = 0; i < expanded.length; i++) {
    const item = expanded[i];
    const pos = item.g.getAttribute('position');
    const norm = item.g.getAttribute('normal');
    const uvAttr = item.g.getAttribute('uv');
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
      partColors[p4] = item.r;
      partColors[p4 + 1] = item.gC;
      partColors[p4 + 2] = item.b;
      partColors[p4 + 3] = item.role;
    }
    cursor += n;
    if (item.g !== parts[i].geom) item.g.dispose();
    parts[i].geom.dispose();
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

/** Procedural tactical DP2 smoke canister (dual vent collars + olive cylindrical shell + pin ring). */
function buildSmokeCanisterGeometry(): THREE.BufferGeometry {
  const body = new THREE.CylinderGeometry(0.072, 0.072, 0.29, 10);
  const topVent = new THREE.CylinderGeometry(0.076, 0.076, 0.042, 10);
  topVent.translate(0, 0.11, 0);
  const botVent = new THREE.CylinderGeometry(0.076, 0.076, 0.042, 10);
  botVent.translate(0, -0.11, 0);
  const stripe = new THREE.CylinderGeometry(0.075, 0.075, 0.056, 10);
  const fuse = new THREE.CylinderGeometry(0.028, 0.036, 0.048, 8);
  fuse.translate(0, 0.168, 0);
  const ring = new THREE.TorusGeometry(0.032, 0.007, 5, 8);
  ring.translate(-0.048, 0.175, 0);

  return mergeSimpleParts([
    { geom: body, colorHex: 0xffffff, role: 0 },
    { geom: topVent, colorHex: 0x262e2c, role: 0.5 },
    { geom: botVent, colorHex: 0x262e2c, role: 0.5 },
    { geom: stripe, colorHex: 0xd9e6df, role: 1 },
    { geom: fuse, colorHex: 0x9aa6b4, role: 0.5 },
    { geom: ring, colorHex: 0xe8c456, role: 0.5 },
  ]);
}

/** Procedural DP2 dropped CTF flag (bottom-anchored metallic pole + gold finial + sculpted pennant!). */
function buildDroppedFlagGeometry(): THREE.BufferGeometry {
  const pole = new THREE.CylinderGeometry(0.022, 0.026, 1.56, 8);
  pole.translate(0, 0.78, 0);

  const finial = new THREE.SphereGeometry(0.048, 8, 6);
  finial.translate(0, 1.59, 0);

  const collarTop = new THREE.CylinderGeometry(0.034, 0.034, 0.04, 8);
  collarTop.translate(0, 1.48, 0);

  const collarMid = new THREE.CylinderGeometry(0.032, 0.032, 0.04, 8);
  collarMid.translate(0, 0.96, 0);

  // Sculpted 3-panel waving flag cloth extending outward from the pole
  const clothA = new THREE.BoxGeometry(0.024, 0.52, 0.30);
  clothA.translate(0.01, 1.22, 0.16);
  const clothB = new THREE.BoxGeometry(0.022, 0.48, 0.30);
  clothB.rotateY(0.16);
  clothB.translate(0.045, 1.21, 0.43);
  const clothC = new THREE.BoxGeometry(0.020, 0.40, 0.24);
  clothC.rotateY(-0.18);
  clothC.translate(0.03, 1.20, 0.67);

  // Subtle glowing trim stripe along bottom hem of flag banner
  const trim = new THREE.BoxGeometry(0.028, 0.055, 0.76);
  trim.translate(0.025, 0.99, 0.39);

  return mergeSimpleParts([
    { geom: pole, colorHex: 0xd0d8e4, role: 0.5 },
    { geom: finial, colorHex: 0xf0c850, role: 0.5 },
    { geom: collarTop, colorHex: 0x3b4454, role: 0.5 },
    { geom: collarMid, colorHex: 0x3b4454, role: 0.5 },
    { geom: clothA, colorHex: 0xffffff, role: 0 },
    { geom: clothB, colorHex: 0xf0f4f8, role: 0 },
    { geom: clothC, colorHex: 0xe6ecf4, role: 0 },
    { geom: trim, colorHex: 0xffffff, role: 1 },
  ]);
}

let cachedSmokeGeom: THREE.BufferGeometry | null = null;
let cachedFlagGeom: THREE.BufferGeometry | null = null;

function getProceduralDroppedGeometry(kind: DroppedGearKind): THREE.BufferGeometry {
  if (kind === 'smoke') {
    if (!cachedSmokeGeom) cachedSmokeGeom = buildSmokeCanisterGeometry();
    return cachedSmokeGeom;
  }
  if (kind === 'flag') {
    if (!cachedFlagGeom) cachedFlagGeom = buildDroppedFlagGeometry();
    return cachedFlagGeom;
  }
  return getSharedPickupBaseGeometry(kind);
}

const realDroppedGeometryCache = new Map<string, THREE.BufferGeometry>();
const realDroppedLoadPromises = new Map<string, Promise<THREE.BufferGeometry | null>>();

/** Registers a real `.md3`/`.md2` geometry into the dropped-gear template cache (returns normalized geometry). */
export function registerRealDroppedGearGeometry(
  subtypeKey: string,
  rawGeom: THREE.BufferGeometry,
  options?: NormalizePickupGeometryOptions,
): THREE.BufferGeometry {
  const existing = realDroppedGeometryCache.get(subtypeKey);
  if (existing) return existing;
  const normalized = createNormalizedPickupGeometry(rawGeom, options);
  realDroppedGeometryCache.set(subtypeKey, normalized);
  return normalized;
}

/** Clears cached real dropped-gear template geometries (primarily for unit tests). */
export function clearRealDroppedGearGeometryCache(): void {
  for (const geom of realDroppedGeometryCache.values()) {
    geom.dispose();
  }
  realDroppedGeometryCache.clear();
  realDroppedLoadPromises.clear();
}

async function fetchRealDroppedGearGeometry(
  spec: DroppedGearModelSpec,
): Promise<THREE.BufferGeometry | null> {
  const cached = realDroppedGeometryCache.get(spec.subtypeKey);
  if (cached) return cached;

  let pending = realDroppedLoadPromises.get(spec.subtypeKey);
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
        const normalized = createNormalizedPickupGeometry(rawGeom, spec.normalizeOptions);
        realDroppedGeometryCache.set(spec.subtypeKey, normalized);
        return normalized;
      } catch {
        return null;
      }
    })();
    realDroppedLoadPromises.set(spec.subtypeKey, pending);
  }
  return pending;
}

function hashIdToUnit(id: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return (h & 0xffff) / 65535;
}

function qualityModeFromPreset(preset: DroppedGearPreset): number {
  if (preset === 'ultra') return 2.0;
  if (preset === 'esports') return 1.0;
  return 0.0;
}

// ============================================================================
// RUNTIME INTERNAL TYPES & SHARED ZERO-GC SCRATCH
// ============================================================================

interface DropBatch {
  subtypeKey: string;
  kind: DroppedGearKind;
  usesRealModel: boolean;
  mesh: THREE.Mesh;
  geom: THREE.InstancedBufferGeometry;
  capacity: number;
  activeCount: number;
  posScale: Float32Array;
  quat: Float32Array;
  colorMeta: Float32Array;
  posScaleAttr: THREE.InstancedBufferAttribute;
  quatAttr: THREE.InstancedBufferAttribute;
  colorMetaAttr: THREE.InstancedBufferAttribute;
}

interface DropRuntimeRecord extends BallisticDropPhysicsState {
  id: string;
  isLocal: boolean;
  kind: DroppedGearKind;
  subtype: string;
  subtypeKey: string;
  colorHex: number;
  scale: number;
  restHalfHeightM: number;
  ringRadiusM: number;
  floorYThree: number;
  lastFloorProbeX: number;
  lastFloorProbeZ: number;
  targetX: number;
  targetY: number;
  targetZ: number;
  targetYaw: number;
  lastSnapOx: number;
  lastSnapOy: number;
  lastSnapOz: number;
  lastSnapVx: number;
  lastSnapVy: number;
  lastSnapVz: number;
  lastSnapRemMs: number;
  authoritativeGrounded: boolean;
  remainingMs?: number;
  totalMs?: number;
  phase: number;
  seenStamp: number;
}

interface ElimSplatHaloRecord {
  x: number;
  y: number;
  z: number;
  radiusM: number;
  colorHex: number;
  phase: number;
  remainingMs: number;
  totalMs: number;
}

const SCRATCH_EULER = new THREE.Euler(0, 0, 0, 'YXZ');
const SCRATCH_QUAT = new THREE.Quaternion();
const SCRATCH_COLOR = new THREE.Color();

// ============================================================================
// DROPPED GEAR VFX SYSTEM (0 DRAW CALLS IDLE, ZERO InstancedMesh!)
// ============================================================================

/**
 * 3D Physics-Driven Dropped Gear & Elimination Drop Visuals for DP3-Web (WebGPU / TSL).
 *
 * - Renders dropped markers (`g_*\/tris.md3`), hoppers, barrels, 4 distinct CO2 tiers
 *   (`12g`/`7oz`/`12oz`/`20oz`), ammo pods, paint & smoke grenades, and 4-team + neutral gold flags.
 * - Strictly `0` draw calls & `0.00ms` GPU cost when 0 dropped items exist!
 * - Zero `MeshPhysicalNodeMaterial`, zero `InstancedMesh`, zero top-level `If(...)`.
 */
export class DroppedGearVfxSystem {
  readonly group: THREE.Group;
  readonly itemMaterial: THREE.MeshStandardNodeMaterial;
  readonly ringMaterial: THREE.MeshBasicNodeMaterial;

  private readonly uTime = uniform(0.0);
  private readonly uPreset = uniform(1.0); // 0 = raw, 1 = esports, 2 = ultra

  private readonly maxItemsPerSubtype: number;
  private readonly maxRings: number;
  private readonly enableRealModels: boolean;

  private readonly batches = new Map<string, DropBatch>();
  private readonly serverDrops = new Map<string, DropRuntimeRecord>();
  private readonly localDrops: DropRuntimeRecord[] = [];
  private readonly elimHalos: ElimSplatHaloRecord[] = [];
  private readonly recordPool: DropRuntimeRecord[] = [];
  private readonly prevPlayerAlive = new Map<string, boolean>();
  private readonly hydrationRequested = new Set<string>();

  // Single-draw-call InstancedBufferGeometry for ground pickup highlight rings + elimination splatter halos
  private readonly ringGeom: THREE.InstancedBufferGeometry;
  private readonly ringMesh: THREE.Mesh;
  private readonly ringPosRad: Float32Array;
  private readonly ringColor: Float32Array;
  private readonly ringState: Float32Array;
  private readonly ringPosRadAttr: THREE.InstancedBufferAttribute;
  private readonly ringColorAttr: THREE.InstancedBufferAttribute;
  private readonly ringStateAttr: THREE.InstancedBufferAttribute;

  private collider: BspCollider | null = null;
  private minMapFloorQ2Z = -Infinity;
  private teamColors: TeamColorsMap | undefined;
  private preset: DroppedGearPreset;
  private elapsedSec = 0;
  private syncStamp = 0;
  private localIdSeq = 0;
  private activeRingCount = 0;
  private disposed = false;

  constructor(options?: DroppedGearOptions) {
    this.preset = options?.preset ?? 'esports';
    this.maxItemsPerSubtype = Math.max(4, Math.min(128, Math.floor(options?.maxItemsPerSubtype ?? DEFAULT_MAX_DROPPED_GEAR)));
    this.maxRings = Math.max(8, Math.min(128, Math.floor(options?.maxRings ?? DEFAULT_MAX_DROP_RINGS)));
    this.enableRealModels = options?.enableRealModels ?? true;
    this.uPreset.value = qualityModeFromPreset(this.preset);

    this.group = new THREE.Group();
    this.group.name = 'dp3_dropped_gear_vfx';
    this.group.visible = false;
    this.group.castShadow = false;
    this.group.receiveShadow = false;
    this.group.frustumCulled = false;
    this.group.userData.dp3NoDynamicShadow = true;
    this.group.userData.dp3NoReflection = true;
    this.group.userData.dp3NoReflectiveOverride = true;

    const uTime = this.uTime;
    const uPreset = this.uPreset;

    // --- 1. Shared Branchless MeshStandardNodeMaterial for ALL 3D Dropped Gear ---
    this.itemMaterial = new THREE.MeshStandardNodeMaterial({
      roughness: 0.28,
      metalness: 0.48,
      transparent: true,
      depthWrite: true,
    });

    this.itemMaterial.positionNode = Fn(() => {
      const posScale = attribute('aInstPosScale', 'vec4');
      const q = attribute('aInstQuat', 'vec4');
      const colMeta = attribute('aInstColorMeta', 'vec4');

      const fade = clamp(colMeta.w, float(0.0), float(1.0));
      const shrink = mix(float(0.84), float(1.0), fade);
      const v = positionLocal.mul(posScale.w).mul(shrink);

      // Exact unit-quaternion rotation v' = v + 2 * cross(q.xyz, cross(q.xyz, v) + q.w * v)
      const qv = q.xyz;
      const t = cross(qv, v).mul(2.0);
      const rotPos = v.add(t.mul(q.w)).add(cross(qv, t));

      const n = normalLocal;
      const tn = cross(qv, n).mul(2.0);
      const rotNorm = n.add(tn.mul(q.w)).add(cross(qv, tn));
      normalLocal.assign(rotNorm);

      return rotPos.add(posScale.xyz);
    })();

    this.itemMaterial.colorNode = Fn(() => {
      const partCol = attribute('aPartColor', 'vec4');
      const colMeta = attribute('aInstColorMeta', 'vec4');
      const role = partCol.w;
      const primary = partCol.xyz.mul(colMeta.xyz);
      const hardware = partCol.xyz;
      const accent = mix(partCol.xyz, colMeta.xyz, float(0.65)).mul(1.15);
      const lowMix = mix(primary, hardware, smoothstep(float(0.2), float(0.45), role));
      return mix(lowMix, accent, smoothstep(float(0.65), float(0.9), role));
    })();

    this.itemMaterial.metalnessNode = Fn(() => {
      const partCol = attribute('aPartColor', 'vec4');
      const isHardware = smoothstep(float(0.2), float(0.45), partCol.w).mul(
        float(1.0).sub(smoothstep(float(0.65), float(0.9), partCol.w)),
      );
      const isAccent = smoothstep(float(0.65), float(0.9), partCol.w);
      return mix(mix(float(0.44), float(0.76), isHardware), float(0.12), isAccent);
    })();

    this.itemMaterial.roughnessNode = Fn(() => {
      const partCol = attribute('aPartColor', 'vec4');
      const isAccent = smoothstep(float(0.65), float(0.9), partCol.w);
      return mix(float(0.28), float(0.14), isAccent);
    })();

    // Subtle team/tier Fresnel rim glow + gentle pickup highlight pulse (view-space NdotV!)
    this.itemMaterial.emissiveNode = Fn(() => {
      const colMeta = attribute('aInstColorMeta', 'vec4');
      const posScale = attribute('aInstPosScale', 'vec4');
      const partCol = attribute('aPartColor', 'vec4');

      const Nv = normalize(normalView);
      const V = normalize(positionViewDirection);
      const ndv = clamp(abs(dot(Nv, V)), float(0.0), float(1.0));
      const fresnel = pow(float(1.0).sub(ndv), float(2.35));

      const phase = posScale.x.mul(1.7).add(posScale.z.mul(2.3));
      const pulse = float(0.74).add(sin(uTime.mul(3.4).add(phase)).mul(0.26));
      const isAccent = smoothstep(float(0.65), float(0.9), partCol.w);
      const qScale = mix(
        float(0.30),
        mix(float(0.64), float(0.90), smoothstep(float(1.0), float(2.0), uPreset)),
        smoothstep(float(0.0), float(1.0), uPreset),
      );
      const fade = clamp(colMeta.w, float(0.0), float(1.0));
      const glow = float(0.07).add(isAccent.mul(0.28)).add(fresnel.mul(0.54).mul(qScale));
      return colMeta.xyz.mul(glow).mul(pulse).mul(fade);
    })();

    this.itemMaterial.opacityNode = Fn(() => {
      const colMeta = attribute('aInstColorMeta', 'vec4');
      return clamp(colMeta.w, float(0.0), float(1.0));
    })();

    // --- 2. Single-Draw-Call InstancedBufferGeometry for Pickup Rings + Elim Splatter Halos ---
    const basePlane = new THREE.PlaneGeometry(1, 1);
    this.ringGeom = new THREE.InstancedBufferGeometry();
    if (basePlane.index) this.ringGeom.setIndex(basePlane.index);
    for (const key of Object.keys(basePlane.attributes)) {
      this.ringGeom.setAttribute(key, basePlane.attributes[key]);
    }
    basePlane.dispose();
    this.ringGeom.instanceCount = 0;

    this.ringPosRad = new Float32Array(this.maxRings * 4);
    this.ringColor = new Float32Array(this.maxRings * 3);
    this.ringState = new Float32Array(this.maxRings * 4);

    this.ringPosRadAttr = new THREE.InstancedBufferAttribute(this.ringPosRad, 4);
    this.ringPosRadAttr.setUsage(THREE.DynamicDrawUsage);
    this.ringColorAttr = new THREE.InstancedBufferAttribute(this.ringColor, 3);
    this.ringColorAttr.setUsage(THREE.DynamicDrawUsage);
    this.ringStateAttr = new THREE.InstancedBufferAttribute(this.ringState, 4);
    this.ringStateAttr.setUsage(THREE.DynamicDrawUsage);

    // 6 attributes total: position, normal, uv, aDropRingPosRad, aDropRingColor, aDropRingState (<= 8 WebGPU limit!)
    this.ringGeom.setAttribute('aDropRingPosRad', this.ringPosRadAttr);
    this.ringGeom.setAttribute('aDropRingColor', this.ringColorAttr);
    this.ringGeom.setAttribute('aDropRingState', this.ringStateAttr);

    this.ringMaterial = new THREE.MeshBasicNodeMaterial({
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
      fog: false,
    });

    this.ringMaterial.positionNode = Fn(() => {
      const pr = attribute('aDropRingPosRad', 'vec4');
      return vec3(positionLocal.x.mul(pr.w), float(0.0), positionLocal.y.mul(pr.w)).add(pr.xyz);
    })();

    const ringRgba = Fn(() => {
      const col = attribute('aDropRingColor', 'vec3');
      const st = attribute('aDropRingState', 'vec4'); // x = mode (0 ring, 1 elim splat), y = alpha, z = phase, w = pulseRate
      const isSplat = smoothstep(float(0.35), float(0.65), st.x);
      const fade = clamp(st.y, float(0.0), float(1.0));
      const phase = st.z;
      const pulseRate = st.w;
      const nonRaw = smoothstep(float(0.1), float(0.9), uPreset);

      const p = uv().mul(2.0).sub(vec2(1.0, 1.0));
      const r = length(p);
      const aa = max(fwidth(r), float(0.016));
      const ang = atan(p.y, p.x.add(1e-5));

      // Mode 0: Crisp pickup highlight ring with subtle rotating dash sheen
      const ringBand = smoothstep(float(0.70).sub(aa), float(0.70).add(aa), r).mul(
        float(1.0).sub(smoothstep(float(0.86).sub(aa), float(0.86).add(aa), r)),
      );
      const innerWash = smoothstep(float(0.72), float(0.15), r).mul(0.14).mul(nonRaw);
      const dash = float(0.78).add(sin(ang.mul(4.0).sub(uTime.mul(1.8).add(phase))).mul(0.22).mul(nonRaw));
      const pulse = float(0.78).add(sin(uTime.mul(pulseRate).add(phase)).mul(0.22).mul(nonRaw));
      const pickupAlpha = ringBand.mul(0.66).mul(dash).add(innerWash).mul(pulse);
      const pickupRgb = col.mul(float(1.08).add(ringBand.mul(0.18)));

      // Mode 1: Subtle organic grounded elimination paint-splatter halo!
      const lobe = sin(ang.mul(5.0).add(phase.mul(2.0)))
        .mul(0.12)
        .add(cos(ang.mul(8.0).sub(phase.mul(3.1))).mul(0.07))
        .add(sin(ang.mul(3.0).add(phase)).mul(0.08));
      const splatRadius = float(0.66).add(lobe);
      const splatCore = float(1.0).sub(smoothstep(splatRadius.sub(0.14), splatRadius.add(0.06), r));
      const splatRim = smoothstep(splatRadius.sub(0.22), splatRadius.sub(0.04), r).mul(splatCore);
      const dropletRing = smoothstep(float(0.78).sub(aa), float(0.80), r)
        .mul(float(1.0).sub(smoothstep(float(0.86), float(0.92), r)))
        .mul(smoothstep(float(0.42), float(0.85), sin(ang.mul(7.0).add(phase.mul(PI2)))));
      const splatAlpha = max(splatCore.mul(0.32).add(splatRim.mul(0.22)), dropletRing.mul(0.42)).mul(nonRaw);
      const splatRgb = col.mul(float(0.92).add(splatRim.mul(0.24)));

      const outRgb = mix(pickupRgb, splatRgb, isSplat);
      const outAlpha = clamp(mix(pickupAlpha, splatAlpha, isSplat).mul(fade), float(0.0), float(0.85));
      return vec4(outRgb, outAlpha);
    });

    const ringEvaluated = ringRgba();
    this.ringMaterial.colorNode = ringEvaluated.xyz;
    this.ringMaterial.opacityNode = ringEvaluated.w;

    this.ringMesh = new THREE.Mesh(this.ringGeom, this.ringMaterial);
    this.ringMesh.name = 'dp3_dropped_gear_rings';
    this.ringMesh.visible = false;
    this.ringMesh.frustumCulled = false;
    this.ringMesh.castShadow = false;
    this.ringMesh.receiveShadow = false;
    this.ringMesh.renderOrder = 2;
    this.ringMesh.userData.dp3NoDynamicShadow = true;
    this.ringMesh.userData.dp3NoReflection = true;
    this.ringMesh.userData.dp3NoReflectiveOverride = true;
    this.group.add(this.ringMesh);
  }

  /** Optionally binds the active map & BSP collider for exact floor bounce settling and 4-team colors. */
  setMap(map: BspMapData | null | undefined, collider?: BspCollider | null): void {
    this.collider = collider ?? null;
    this.minMapFloorQ2Z = map?.bounds?.mins?.[2] ?? -Infinity;
    this.teamColors = map?.teamColors;
    this.clear();
  }

  setCollider(collider: BspCollider | null | undefined, minMapFloorQ2Z = -Infinity): void {
    this.collider = collider ?? null;
    this.minMapFloorQ2Z = minMapFloorQ2Z;
  }

  setPreset(preset: DroppedGearPreset): void {
    this.preset = preset;
    this.uPreset.value = qualityModeFromPreset(preset);
    if (this.serverDrops.size > 0 || this.localDrops.length > 0 || this.elimHalos.length > 0) {
      this.uploadGpuBuffers();
    } else if (this.activeRingCount > 0) {
      this.ringMesh.visible = this.hasVisibleRings();
    }
  }

  setQualityPreset(preset: DroppedGearPreset): void {
    this.setPreset(preset);
  }

  getPreset(): DroppedGearPreset {
    return this.preset;
  }

  private hasVisibleRings(): boolean {
    if (this.activeRingCount <= 0) return false;
    // In RAW mode, only render flag highlight rings if present; otherwise hide ring draw call cleanly
    if (this.preset === 'raw') {
      for (const rec of this.serverDrops.values()) {
        if (rec.kind === 'flag') return true;
      }
      return false;
    }
    return true;
  }

  private acquireRecord(): DropRuntimeRecord {
    const pooled = this.recordPool.pop();
    if (pooled) return pooled;
    return {
      id: '',
      isLocal: false,
      kind: 'marker',
      subtype: '',
      subtypeKey: 'marker:autococker',
      colorHex: 0xffffff,
      scale: 1,
      restHalfHeightM: 0.085,
      ringRadiusM: 0.5,
      floorYThree: 0,
      lastFloorProbeX: 0,
      lastFloorProbeZ: 0,
      targetX: 0,
      targetY: 0,
      targetZ: 0,
      targetYaw: 0,
      lastSnapOx: NaN,
      lastSnapOy: NaN,
      lastSnapOz: NaN,
      lastSnapVx: NaN,
      lastSnapVy: NaN,
      lastSnapVz: NaN,
      lastSnapRemMs: NaN,
      authoritativeGrounded: false,
      remainingMs: undefined,
      totalMs: undefined,
      phase: 0,
      seenStamp: 0,
      x: 0,
      y: 0,
      z: 0,
      vx: 0,
      vy: 0,
      vz: 0,
      yaw: 0,
      pitch: 0,
      roll: 0,
      spinX: 0,
      spinY: 0,
      spinZ: 0,
      restPitch: 0,
      restRoll: 0,
      settled: false,
      bounces: 0,
    };
  }

  private releaseRecord(rec: DropRuntimeRecord): void {
    if (this.recordPool.length < 128) {
      this.recordPool.push(rec);
    }
  }

  private probeFloorYThree(originQ2: Vec3): number {
    if (!this.collider) {
      return originQ2[2] * Q2_TO_M;
    }
    const settled = resolvePickupGroundZ(originQ2, this.collider, this.minMapFloorQ2Z);
    return settled.grounded ? settled.floorQ2Z * Q2_TO_M : originQ2[2] * Q2_TO_M;
  }

  private ensureBatch(subtypeKey: string, kind: DroppedGearKind, subtype?: string): DropBatch {
    let batch = this.batches.get(subtypeKey);
    if (batch) return batch;

    const cachedReal = realDroppedGeometryCache.get(subtypeKey);
    const template = cachedReal ?? getProceduralDroppedGeometry(kind);
    const usesRealModel = cachedReal !== undefined;

    const geom = new THREE.InstancedBufferGeometry();
    if (template.index) geom.setIndex(template.index);
    for (const attrName of Object.keys(template.attributes)) {
      geom.setAttribute(attrName, template.attributes[attrName]);
    }
    geom.instanceCount = 0;

    const cap = this.maxItemsPerSubtype;
    const posScale = new Float32Array(cap * 4);
    const quat = new Float32Array(cap * 4);
    const colorMeta = new Float32Array(cap * 4);

    const posScaleAttr = new THREE.InstancedBufferAttribute(posScale, 4);
    posScaleAttr.setUsage(THREE.DynamicDrawUsage);
    const quatAttr = new THREE.InstancedBufferAttribute(quat, 4);
    quatAttr.setUsage(THREE.DynamicDrawUsage);
    const colorMetaAttr = new THREE.InstancedBufferAttribute(colorMeta, 4);
    colorMetaAttr.setUsage(THREE.DynamicDrawUsage);

    // 7 attributes total: position, normal, uv, aPartColor, aInstPosScale, aInstQuat, aInstColorMeta (<= 8 WebGPU limit!)
    geom.setAttribute('aInstPosScale', posScaleAttr);
    geom.setAttribute('aInstQuat', quatAttr);
    geom.setAttribute('aInstColorMeta', colorMetaAttr);

    const mesh = new THREE.Mesh(geom, this.itemMaterial);
    mesh.name = `dp3_dropped_${subtypeKey.replace(/[^a-z0-9_]+/gi, '_')}`;
    mesh.visible = false;
    mesh.frustumCulled = false;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.userData.dp3NoDynamicShadow = true;
    mesh.userData.dp3NoReflection = true;
    mesh.userData.dp3NoReflectiveOverride = true;
    this.group.add(mesh);

    batch = {
      subtypeKey,
      kind,
      usesRealModel,
      mesh,
      geom,
      capacity: cap,
      activeCount: 0,
      posScale,
      quat,
      colorMeta,
      posScaleAttr,
      quatAttr,
      colorMetaAttr,
    };
    this.batches.set(subtypeKey, batch);

    if (!usesRealModel && this.enableRealModels && !this.hydrationRequested.has(subtypeKey)) {
      const spec = resolveDroppedGearModelSpec(kind, subtype);
      if (spec) {
        this.hydrationRequested.add(subtypeKey);
        void this.hydrateSubtypeBatch(spec);
      }
    }

    return batch;
  }

  private async hydrateSubtypeBatch(spec: DroppedGearModelSpec): Promise<void> {
    const geom = await fetchRealDroppedGearGeometry(spec);
    if (!geom || this.disposed) return;
    this.promoteSubtypeGeometry(spec.subtypeKey, geom);
  }

  /**
   * Promotes an active or future dropped-gear subtype batch to a real `.md3`/`.md2` geometry
   * (zero extra draw calls; safe to call directly in Node tests with parsed real geometries!).
   */
  promoteSubtypeGeometry(subtypeKey: string, rawOrNormalizedGeom: THREE.BufferGeometry): boolean {
    if (this.disposed) return false;
    const template = rawOrNormalizedGeom.getAttribute('aPartColor')
      ? rawOrNormalizedGeom
      : registerRealDroppedGearGeometry(subtypeKey, rawOrNormalizedGeom);

    const batch = this.batches.get(subtypeKey);
    if (!batch) {
      realDroppedGeometryCache.set(subtypeKey, template);
      return true;
    }

    batch.geom.setIndex(template.index ? template.index : null);
    batch.geom.setAttribute('position', template.attributes.position);
    batch.geom.setAttribute('normal', template.attributes.normal);
    batch.geom.setAttribute('uv', template.attributes.uv);
    batch.geom.setAttribute('aPartColor', template.attributes.aPartColor);
    batch.geom.boundingSphere = template.boundingSphere ? template.boundingSphere.clone() : null;
    batch.geom.boundingBox = template.boundingBox ? template.boundingBox.clone() : null;
    batch.usesRealModel = true;
    return true;
  }

  private initRecord(
    rec: DropRuntimeRecord,
    id: string,
    isLocal: boolean,
    kind: DroppedGearKind,
    subtype: string,
    originQ2: Vec3,
    velQ2: Vec3 | undefined,
    yawRad: number,
    colorHex: number,
    grounded: boolean,
    remainingMs: number | undefined,
    totalMs: number | undefined,
  ): void {
    const h = hashIdToUnit(id);
    const subtypeKey = resolveDroppedGearSubtypeKey(kind, subtype);
    const x = originQ2[0] * Q2_TO_M;
    const y = originQ2[2] * Q2_TO_M;
    const z = -originQ2[1] * Q2_TO_M;
    const vx = (velQ2?.[0] ?? 0) * Q2_TO_M;
    const vy = (velQ2?.[2] ?? 0) * Q2_TO_M;
    const vz = -(velQ2?.[1] ?? 0) * Q2_TO_M;

    const restHalfHeightM = resolveDroppedGearRestHalfHeight(kind, subtype);
    const floorYThree = grounded ? y - restHalfHeightM : this.probeFloorYThree(originQ2);

    rec.id = id;
    rec.isLocal = isLocal;
    rec.kind = kind;
    rec.subtype = subtype;
    rec.subtypeKey = subtypeKey;
    rec.colorHex = colorHex;
    rec.scale = resolveDroppedGearScale(kind, subtype);
    rec.restHalfHeightM = restHalfHeightM;
    rec.ringRadiusM = resolveDroppedGearRingRadius(kind, subtype);
    rec.floorYThree = floorYThree;
    rec.lastFloorProbeX = x;
    rec.lastFloorProbeZ = z;
    rec.x = x;
    rec.y = Math.max(floorYThree + restHalfHeightM, y);
    rec.z = z;
    rec.targetX = rec.x;
    rec.targetY = rec.y;
    rec.targetZ = rec.z;
    rec.lastSnapOx = originQ2[0];
    rec.lastSnapOy = originQ2[1];
    rec.lastSnapOz = originQ2[2];
    rec.lastSnapVx = velQ2?.[0] ?? 0;
    rec.lastSnapVy = velQ2?.[1] ?? 0;
    rec.lastSnapVz = velQ2?.[2] ?? 0;
    rec.lastSnapRemMs = remainingMs ?? NaN;
    rec.vx = vx;
    rec.vy = vy;
    rec.vz = vz;
    rec.yaw = yawRad - Math.PI * 0.5;
    rec.targetYaw = rec.yaw;
    rec.authoritativeGrounded = grounded;
    rec.remainingMs = remainingMs;
    rec.totalMs = totalMs;
    rec.phase = h * Math.PI * 2;
    rec.bounces = 0;

    // Flags settle mostly upright with a dramatic battlefield lean; gear settles flat on its side!
    if (kind === 'flag') {
      rec.restPitch = 0.14 * (h > 0.5 ? 1 : -1);
      rec.restRoll = 0.16 * (h - 0.5);
    } else if (kind === 'marker') {
      rec.restPitch = 0.08 * (h - 0.5);
      rec.restRoll = Math.PI * 0.5 * (h > 0.5 ? 1 : -1);
    } else if (kind === 'co2' || kind === 'grenade' || kind === 'smoke') {
      rec.restPitch = Math.PI * 0.44 * (h > 0.5 ? 1 : -1);
      rec.restRoll = 0.18 * (h - 0.5);
    } else {
      rec.restPitch = 0.16 * (h - 0.5);
      rec.restRoll = 0.22 * (h - 0.5);
    }

    const speed = Math.hypot(vx, vy, vz);
    rec.settled = grounded && speed < 0.25;
    if (rec.settled) {
      rec.pitch = rec.restPitch;
      rec.roll = rec.restRoll;
      rec.spinX = 0;
      rec.spinY = 0;
      rec.spinZ = 0;
    } else {
      const spinMag = kind === 'flag' ? 1.8 : 4.2 + Math.min(6.0, speed * 0.7);
      rec.pitch = (h - 0.5) * 0.8;
      rec.roll = (0.5 - h) * 0.8;
      rec.spinX = spinMag * (h > 0.5 ? 1 : -1);
      rec.spinY = spinMag * 0.65 * (h > 0.25 ? 1 : -1);
      rec.spinZ = spinMag * 0.85 * (h > 0.7 ? -1 : 1);
    }
  }

  /**
   * Spawns a client-side local elimination physics drop (fallen marker + optional tumbling hopper +
   * subtle grounded paint-splatter halo on the floor) with zero network overhead!
   */
  spawnLocalElimDrop(input: ElimDropInput): string {
    if (this.disposed) return '';
    const lifetimeMs = Math.max(1500, input.lifetimeMs ?? DEFAULT_ELIM_DROP_LIFETIME_MS);
    const baseYaw = input.yaw ?? 0;
    const markerId = normalizeMarkerId(input.marker, 'autococker');
    const idPrefix = `elim_${++this.localIdSeq}_${input.playerId ?? 'p'}`;
    const h = hashIdToUnit(idPrefix);

    const dropColorHex = resolveDroppedGearColorHex(
      { kind: 'marker', subtype: markerId, team: input.team, color: input.color },
      this.teamColors,
    );

    // 1. Fallen marker popping upward & tumbling out of eliminated player's hands
    const markerVelQ2: Vec3 = [
      (input.velocity?.[0] ?? 0) * 0.45 + Math.cos(baseYaw + 0.65) * (72 + h * 44),
      (input.velocity?.[1] ?? 0) * 0.45 + Math.sin(baseYaw + 0.65) * (72 + h * 44),
      Math.max(40, (input.velocity?.[2] ?? 0) * 0.25 + 108),
    ];
    const markerOriginQ2: Vec3 = [input.origin[0], input.origin[1], input.origin[2] + 24];

    const markerRec = this.acquireRecord();
    this.initRecord(
      markerRec,
      `${idPrefix}_m`,
      true,
      'marker',
      markerId,
      markerOriginQ2,
      markerVelQ2,
      baseYaw,
      dropColorHex,
      false,
      lifetimeMs,
      lifetimeMs,
    );
    this.pushLocalDrop(markerRec);

    // 2. Optional tumbling hopper (auto-skipped for tube-fed PGP)
    const shouldDropHopper = input.includeHopper ?? markerId !== 'pgp';
    if (shouldDropHopper && markerId !== 'pgp') {
      const hopperSub = input.hopperSubtype ?? '200';
      const hopperColorHex = resolveDroppedGearColorHex(
        { kind: 'hopper', subtype: hopperSub, team: input.team, color: input.color },
        this.teamColors,
      );
      const hopperVelQ2: Vec3 = [
        (input.velocity?.[0] ?? 0) * 0.35 + Math.cos(baseYaw - 1.1) * (58 + h * 36),
        (input.velocity?.[1] ?? 0) * 0.35 + Math.sin(baseYaw - 1.1) * (58 + h * 36),
        Math.max(35, (input.velocity?.[2] ?? 0) * 0.2 + 96),
      ];
      const hopperRec = this.acquireRecord();
      this.initRecord(
        hopperRec,
        `${idPrefix}_h`,
        true,
        'hopper',
        hopperSub,
        markerOriginQ2,
        hopperVelQ2,
        baseYaw + 0.8,
        hopperColorHex,
        false,
        lifetimeMs,
        lifetimeMs,
      );
      this.pushLocalDrop(hopperRec);
    }

    // 3. Optional subtle grounded paint-splatter halo on the floor beneath the eliminated player
    if (input.includeSplatHalo ?? true) {
      const haloTeamCol = resolveDroppedGearTeamColor(input.color, input.team, this.teamColors);
      const haloHex = DROPPED_FLAG_TEAM_HEX[haloTeamCol];
      const floorY = this.probeFloorYThree(input.origin) + 0.022;
      if (this.elimHalos.length >= 24) {
        this.elimHalos.shift();
      }
      this.elimHalos.push({
        x: input.origin[0] * Q2_TO_M,
        y: floorY,
        z: -input.origin[1] * Q2_TO_M,
        radiusM: 0.78 + h * 0.24,
        colorHex: haloHex,
        phase: h * Math.PI * 2,
        remainingMs: lifetimeMs,
        totalMs: lifetimeMs,
      });
    }

    // Flush immediately so stats/geometry reflect the new drop even before next syncDrops
    this.uploadGpuBuffers();
    return idPrefix;
  }

  private pushLocalDrop(rec: DropRuntimeRecord): void {
    const cap = Math.min(24, this.maxItemsPerSubtype);
    if (this.localDrops.length >= cap) {
      const evicted = this.localDrops.shift();
      if (evicted) this.releaseRecord(evicted);
    }
    this.localDrops.push(rec);
  }

  /**
   * Watches a duck-typed player list (`PlayerSnapshot[]`) and automatically triggers
   * `spawnLocalElimDrop` whenever a non-spectator player transitions `alive: true -> false`.
   */
  syncEliminationMarkers(
    players: ReadonlyArray<EliminationPlayerInput> | null | undefined,
    dtSec = 0,
    teamColors?: TeamColorsMap,
  ): void {
    if (this.disposed) return;
    if (teamColors) this.teamColors = teamColors;
    if (players && players.length > 0) {
      for (let i = 0; i < players.length; i++) {
        const p = players[i];
        if (!p || p.isSpectator) continue;
        const prev = this.prevPlayerAlive.get(p.id);
        this.prevPlayerAlive.set(p.id, p.alive);
        if (prev === true && !p.alive) {
          this.spawnLocalElimDrop({
            playerId: p.id,
            origin: p.origin,
            velocity: p.velocity,
            yaw: p.yaw,
            team: p.team,
            color: p.color,
            marker: p.marker,
            includeHopper: p.marker !== 'pgp',
            hopperSubtype: p.hopperMax ? String(p.hopperMax) : '200',
          });
        }
      }
    }
    if (dtSec > 0 && (this.localDrops.length > 0 || this.elimHalos.length > 0)) {
      this.stepLocalDropsAndHalos(dtSec);
      this.uploadGpuBuffers();
    }
  }

  /**
   * Synchronizes authoritative dropped items (`DroppedItemSnapshot[]`) and advances client-side
   * ballistic tumble, ground bounce settle, pickup glow, and final-2s despawn fade at 180Hz–360Hz.
   *
   * Strictly `0` draw calls & `0.00ms` GPU cost when 0 dropped items and 0 elim drops exist!
   */
  syncDrops(
    items: ReadonlyArray<DroppedGearItemInput> | null | undefined,
    dtSec: number,
  ): void {
    if (this.disposed) return;
    const dt = Number.isFinite(dtSec) ? Math.min(0.05, Math.max(0, dtSec)) : 0;
    this.elapsedSec += dt;
    this.uTime.value = this.elapsedSec;

    const itemCount = items?.length ?? 0;

    // Fast path: strictly 0 draw calls & 0.00ms GPU work when completely idle!
    if (
      itemCount === 0 &&
      this.serverDrops.size === 0 &&
      this.localDrops.length === 0 &&
      this.elimHalos.length === 0
    ) {
      if (this.group.visible) {
        this.hideAllDrawCalls();
      }
      return;
    }

    const stamp = ++this.syncStamp;

    // 1. Reconcile authoritative server drops
    if (items && itemCount > 0) {
      for (let i = 0; i < itemCount; i++) {
        const item = items[i];
        if (!item || !item.origin) continue;

        const remMs = item.remainingMs ?? item.ttlMs;
        if (remMs !== undefined && remMs <= 0) continue;

        const key = String(item.id);
        const subtype = item.subtype ?? '';
        const colorHex = resolveDroppedGearColorHex(item, this.teamColors);
        const grounded = Boolean(item.grounded);
        const totalMs = item.totalMs ?? DROPPED_GEAR_DEFAULT_TTL_MS;
        let rec = this.serverDrops.get(key);

        if (!rec) {
          rec = this.acquireRecord();
          this.initRecord(
            rec,
            key,
            false,
            item.kind,
            subtype,
            item.origin,
            item.velocity,
            item.yaw ?? 0,
            colorHex,
            grounded,
            remMs,
            totalMs,
          );
          this.serverDrops.set(key, rec);
        } else {
          const ox = item.origin[0];
          const oy = item.origin[1];
          const oz = item.origin[2];
          const svx = item.velocity?.[0] ?? 0;
          const svy = item.velocity?.[1] ?? 0;
          const svz = item.velocity?.[2] ?? 0;
          const snapChanged =
            ox !== rec.lastSnapOx ||
            oy !== rec.lastSnapOy ||
            oz !== rec.lastSnapOz ||
            svx !== rec.lastSnapVx ||
            svy !== rec.lastSnapVy ||
            svz !== rec.lastSnapVz;

          rec.colorHex = colorHex;
          rec.totalMs = totalMs;
          rec.targetYaw = (item.yaw ?? 0) - Math.PI * 0.5;
          rec.authoritativeGrounded = grounded;

          if (remMs !== undefined && remMs !== rec.lastSnapRemMs) {
            rec.lastSnapRemMs = remMs;
            rec.remainingMs = remMs;
          }

          if (snapChanged) {
            rec.lastSnapOx = ox;
            rec.lastSnapOy = oy;
            rec.lastSnapOz = oz;
            rec.lastSnapVx = svx;
            rec.lastSnapVy = svy;
            rec.lastSnapVz = svz;

            const tx = ox * Q2_TO_M;
            const ty = oz * Q2_TO_M;
            const tz = -oy * Q2_TO_M;
            const dx = tx - rec.x;
            const dy = ty - rec.y;
            const dz = tz - rec.z;
            const distSq = dx * dx + dy * dy + dz * dz;

            rec.targetX = tx;
            rec.targetY = ty;
            rec.targetZ = tz;

            if (item.velocity) {
              rec.vx = svx * Q2_TO_M;
              rec.vy = svz * Q2_TO_M;
              rec.vz = -svy * Q2_TO_M;
            }

            if (distSq > 6.25) {
              // Hard snap on >2.5m teleport
              rec.x = tx;
              rec.y = ty;
              rec.z = tz;
              rec.floorYThree = grounded ? ty - rec.restHalfHeightM : this.probeFloorYThree(item.origin);
              rec.lastFloorProbeX = tx;
              rec.lastFloorProbeZ = tz;
            } else if (
              Math.hypot(tx - rec.lastFloorProbeX, tz - rec.lastFloorProbeZ) > 0.35
            ) {
              rec.floorYThree = grounded ? ty - rec.restHalfHeightM : this.probeFloorYThree(item.origin);
              rec.lastFloorProbeX = tx;
              rec.lastFloorProbeZ = tz;
            }
          }

          if (grounded) {
            const ty = oz * Q2_TO_M;
            rec.floorYThree = ty - rec.restHalfHeightM;
            rec.settled = true;
          }
        }
        rec.seenStamp = stamp;
      }
    }

    // 2. Evict picked-up or despawned server drops cleanly (reclaim into pool!)
    for (const [key, rec] of this.serverDrops) {
      if (rec.seenStamp !== stamp) {
        this.serverDrops.delete(key);
        this.releaseRecord(rec);
      }
    }

    // 3. Step ballistic tumble + smooth authoritative reconciliation at 180Hz
    const reconcileAlpha = dt > 0 ? 1 - Math.exp(-10 * dt) : 0;
    for (const rec of this.serverDrops.values()) {
      stepBallisticDropPhysics(rec, dt, rec.floorYThree, rec.restHalfHeightM);

      // Reconcile settled/server-tracked drops smoothly without fighting airborne ballistic arcs
      if (reconcileAlpha > 0 && (rec.authoritativeGrounded || rec.settled)) {
        rec.x += (rec.targetX - rec.x) * reconcileAlpha;
        const targetRestY = Math.max(rec.floorYThree + rec.restHalfHeightM, rec.targetY);
        rec.y += (targetRestY - rec.y) * reconcileAlpha;
        rec.z += (rec.targetZ - rec.z) * reconcileAlpha;
      }
      if (rec.remainingMs !== undefined && dt > 0) {
        // Keep smooth sub-tick despawn fade between 20-60Hz server snapshots
        rec.remainingMs = Math.max(0, rec.remainingMs - dt * 1000);
      }
    }

    // 4. Advance local elimination physics drops & splatter halos
    if (dt > 0) {
      this.stepLocalDropsAndHalos(dt);
    }

    // 5. Upload compact GPU buffers (or hide all draw calls cleanly if now empty!)
    this.uploadGpuBuffers();
  }

  /** Convenience frame step for local elimination drops when `syncDrops` is not called. */
  update(dtSec: number): void {
    this.syncDrops(null, dtSec);
  }

  private stepLocalDropsAndHalos(dtSec: number): void {
    const dtMs = dtSec * 1000;

    for (let i = this.localDrops.length - 1; i >= 0; i--) {
      const rec = this.localDrops[i];
      if (rec.remainingMs !== undefined) {
        rec.remainingMs -= dtMs;
        if (rec.remainingMs <= 0) {
          this.localDrops.splice(i, 1);
          this.releaseRecord(rec);
          continue;
        }
      }
      stepBallisticDropPhysics(rec, dtSec, rec.floorYThree, rec.restHalfHeightM);
    }

    for (let i = this.elimHalos.length - 1; i >= 0; i--) {
      const h = this.elimHalos[i];
      h.remainingMs -= dtMs;
      if (h.remainingMs <= 0) {
        this.elimHalos.splice(i, 1);
      }
    }
  }

  private hideAllDrawCalls(): void {
    for (const batch of this.batches.values()) {
      batch.activeCount = 0;
      batch.geom.instanceCount = 0;
      batch.mesh.visible = false;
    }
    this.activeRingCount = 0;
    this.ringGeom.instanceCount = 0;
    this.ringMesh.visible = false;
    this.group.visible = false;
  }

  private writeRecordToBatch(rec: DropRuntimeRecord): void {
    const alpha = computeDroppedGearDespawnAlpha(rec.remainingMs, rec.totalMs);
    if (alpha <= 0.002) return;

    const batch = this.ensureBatch(rec.subtypeKey, rec.kind, rec.subtype);
    const slot = batch.activeCount;
    if (slot >= batch.capacity) return;

    const o = slot * 4;
    // Real normalized geometries carry their exact physical extent already; procedural fallbacks use rec.scale
    const effScale = batch.usesRealModel ? 1.0 : rec.scale;
    batch.posScale[o] = rec.x;
    batch.posScale[o + 1] = rec.y;
    batch.posScale[o + 2] = rec.z;
    batch.posScale[o + 3] = effScale;

    SCRATCH_EULER.set(rec.pitch, rec.yaw, rec.roll, 'YXZ');
    SCRATCH_QUAT.setFromEuler(SCRATCH_EULER);
    batch.quat[o] = SCRATCH_QUAT.x;
    batch.quat[o + 1] = SCRATCH_QUAT.y;
    batch.quat[o + 2] = SCRATCH_QUAT.z;
    batch.quat[o + 3] = SCRATCH_QUAT.w;

    SCRATCH_COLOR.setHex(rec.colorHex);
    batch.colorMeta[o] = SCRATCH_COLOR.r;
    batch.colorMeta[o + 1] = SCRATCH_COLOR.g;
    batch.colorMeta[o + 2] = SCRATCH_COLOR.b;
    batch.colorMeta[o + 3] = alpha;

    batch.activeCount = slot + 1;

    // Ground pickup highlight ring (skip for raw non-flags & local cosmetic drops to keep visuals super clean!)
    const wantsRing =
      !rec.isLocal &&
      this.activeRingCount < this.maxRings &&
      (this.preset !== 'raw' || rec.kind === 'flag');
    if (wantsRing) {
      const rSlot = this.activeRingCount++;
      const ro4 = rSlot * 4;
      const ro3 = rSlot * 3;
      this.ringPosRad[ro4] = rec.x;
      this.ringPosRad[ro4 + 1] = rec.floorYThree + 0.026;
      this.ringPosRad[ro4 + 2] = rec.z;
      this.ringPosRad[ro4 + 3] = rec.ringRadiusM;

      this.ringColor[ro3] = SCRATCH_COLOR.r;
      this.ringColor[ro3 + 1] = SCRATCH_COLOR.g;
      this.ringColor[ro3 + 2] = SCRATCH_COLOR.b;

      this.ringState[ro4] = 0.0; // mode 0: pickup ring
      this.ringState[ro4 + 1] = alpha;
      this.ringState[ro4 + 2] = rec.phase;
      this.ringState[ro4 + 3] = rec.kind === 'flag' ? 4.4 : 2.8;
    }
  }

  private uploadGpuBuffers(): void {
    const totalCandidates =
      this.serverDrops.size + this.localDrops.length + this.elimHalos.length;
    if (totalCandidates === 0) {
      this.hideAllDrawCalls();
      return;
    }

    // Reset per-frame instance cursors
    for (const batch of this.batches.values()) {
      batch.activeCount = 0;
    }
    this.activeRingCount = 0;

    for (const rec of this.serverDrops.values()) {
      this.writeRecordToBatch(rec);
    }
    for (let i = 0; i < this.localDrops.length; i++) {
      this.writeRecordToBatch(this.localDrops[i]);
    }

    // Write subtle grounded elimination paint-splatter halos into the same single-draw-call ring buffer!
    if (this.preset !== 'raw') {
      for (let i = 0; i < this.elimHalos.length && this.activeRingCount < this.maxRings; i++) {
        const h = this.elimHalos[i];
        const alpha = computeDroppedGearDespawnAlpha(h.remainingMs, h.totalMs);
        if (alpha <= 0.002) continue;

        const rSlot = this.activeRingCount++;
        const ro4 = rSlot * 4;
        const ro3 = rSlot * 3;
        this.ringPosRad[ro4] = h.x;
        this.ringPosRad[ro4 + 1] = h.y;
        this.ringPosRad[ro4 + 2] = h.z;
        this.ringPosRad[ro4 + 3] = h.radiusM;

        SCRATCH_COLOR.setHex(h.colorHex);
        this.ringColor[ro3] = SCRATCH_COLOR.r;
        this.ringColor[ro3 + 1] = SCRATCH_COLOR.g;
        this.ringColor[ro3 + 2] = SCRATCH_COLOR.b;

        this.ringState[ro4] = 1.0; // mode 1: grounded elimination splatter halo
        this.ringState[ro4 + 1] = alpha;
        this.ringState[ro4 + 2] = h.phase;
        this.ringState[ro4 + 3] = 0.0;
      }
    }

    let anyVisible = false;
    for (const batch of this.batches.values()) {
      const n = batch.activeCount;
      batch.geom.instanceCount = n;
      batch.mesh.visible = n > 0;
      if (n > 0) {
        anyVisible = true;
        batch.posScaleAttr.clearUpdateRanges();
        batch.posScaleAttr.addUpdateRange(0, n * 4);
        batch.posScaleAttr.needsUpdate = true;

        batch.quatAttr.clearUpdateRanges();
        batch.quatAttr.addUpdateRange(0, n * 4);
        batch.quatAttr.needsUpdate = true;

        batch.colorMetaAttr.clearUpdateRanges();
        batch.colorMetaAttr.addUpdateRange(0, n * 4);
        batch.colorMetaAttr.needsUpdate = true;
      }
    }

    this.ringGeom.instanceCount = this.activeRingCount;
    this.ringMesh.visible = this.activeRingCount > 0;
    if (this.activeRingCount > 0) {
      anyVisible = true;
      const n = this.activeRingCount;
      this.ringPosRadAttr.clearUpdateRanges();
      this.ringPosRadAttr.addUpdateRange(0, n * 4);
      this.ringPosRadAttr.needsUpdate = true;

      this.ringColorAttr.clearUpdateRanges();
      this.ringColorAttr.addUpdateRange(0, n * 3);
      this.ringColorAttr.needsUpdate = true;

      this.ringStateAttr.clearUpdateRanges();
      this.ringStateAttr.addUpdateRange(0, n * 4);
      this.ringStateAttr.needsUpdate = true;
    }

    this.group.visible = anyVisible;
  }

  /** Clears all active server drops, local elimination drops, splatter halos, and player alive tracking -> 0 draw calls! */
  clear(): void {
    for (const rec of this.serverDrops.values()) {
      this.releaseRecord(rec);
    }
    this.serverDrops.clear();

    for (let i = 0; i < this.localDrops.length; i++) {
      this.releaseRecord(this.localDrops[i]);
    }
    this.localDrops.length = 0;
    this.elimHalos.length = 0;
    this.prevPlayerAlive.clear();
    this.hideAllDrawCalls();
  }

  getStats(): DroppedGearStats {
    const byKind: Record<DroppedGearKind, number> = {
      marker: 0,
      hopper: 0,
      barrel: 0,
      co2: 0,
      ammo: 0,
      grenade: 0,
      smoke: 0,
      flag: 0,
    };

    for (const rec of this.serverDrops.values()) {
      byKind[rec.kind]++;
    }
    for (let i = 0; i < this.localDrops.length; i++) {
      byKind[this.localDrops[i].kind]++;
    }

    let activeDrawCalls = 0;
    let realModelsLoaded = 0;
    for (const batch of this.batches.values()) {
      if (batch.mesh.visible && batch.activeCount > 0) activeDrawCalls++;
      if (batch.usesRealModel) realModelsLoaded++;
    }
    if (this.ringMesh.visible && this.activeRingCount > 0) {
      activeDrawCalls++;
    }

    return {
      preset: this.preset,
      activeItems: this.serverDrops.size + this.localDrops.length,
      serverDrops: this.serverDrops.size,
      localElimDrops: this.localDrops.length,
      activeRingCount: this.activeRingCount,
      activeDrawCalls,
      visible: this.group.visible && activeDrawCalls > 0,
      realModelsLoaded,
      byKind,
    };
  }

  dispose(): void {
    this.disposed = true;
    this.clear();
    for (const batch of this.batches.values()) {
      this.group.remove(batch.mesh);
      batch.geom.dispose();
    }
    this.batches.clear();
    this.group.remove(this.ringMesh);
    this.ringGeom.dispose();
    this.itemMaterial.dispose();
    this.ringMaterial.dispose();
  }
}
