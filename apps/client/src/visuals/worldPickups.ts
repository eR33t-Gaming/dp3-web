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
  TeamColor,
  Vec3,
  createTraceResult,
} from '@dp3/bsp';
import {
  BARREL_PROFILES,
  MARKER_PROFILES,
  isPickupAvailable,
  normalizeAmmoAmount,
  normalizeBarrelId,
  normalizeCo2Capacity,
  normalizeHopperCapacity,
  normalizeMarkerId,
} from '@dp3/sim';
import { Q2_TO_M } from '../render/bspMesh.js';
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
  teamColors?: { 1: TeamColor; 2: TeamColor },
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
    return prof.accentColor;
  }
  if (kind === 'barrel') {
    const id = normalizeBarrelId(subtype);
    return BARREL_PROFILES[id].color;
  }
  if (kind === 'co2') {
    const cap = normalizeCo2Capacity(subtype);
    if (cap <= 150) return 0xd8a848; // 12g brass/gold cartridge vibe
    if (cap >= 450) return 0x52c6e8; // 20oz heavy tournament bottle
    return 0x9bb2c9; // 7oz / 12oz brushed aluminum cylinder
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
  if (low.includes('smoke')) return 0xb8c7d9;
  return 0xff6b42;
}

/** Resolves authentic physical scale hint by DP2 subtype (`12g` vs `20oz`, `vl200` vs `300`, etc.). */
export function getPickupSubtypeScale(kind: BspPickupKind, subtype: string): number {
  if (kind === 'co2') {
    const cap = normalizeCo2Capacity(subtype);
    if (cap <= 150) return 0.74;
    if (cap <= 220) return 0.88;
    if (cap >= 450) return 1.16;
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
// SCULPTED MERGED 3D PICKUP GEOMETRY BUILDERS (1 DRAW CALL PER KIND!)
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
 * instanced attributes (`aInstPosPhase`, `aInstScaleVis`, `aInstColor`) = **7 attributes <= 8 WebGPU limit!**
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
  merged.computeBoundingSphere();
  return merged;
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

// ============================================================================
// WORLD PICKUPS SYSTEM (MAX 7 INSTANCED DRAW CALLS TOTAL!)
// ============================================================================

interface KindBatch {
  kind: BspPickupKind;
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
  respawnSec: number;
  available: boolean;
  takenAtSec: number;
  visScale: number;
  batchKind: BspPickupKind;
  batchSlot: number;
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
}

/**
 * High-refresh GPU-Instanced 3D DP2 World Pickups + Diegetic Floor Radial-Fill Respawn Rings.
 *
 * - Strictly uses `InstancedBufferGeometry` + `InstancedBufferAttribute` + TSL `NodeMaterial`
 *   (<= 7 vertex attributes per geometry, max 7 draw calls total across 200+ pads!).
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
  private batches: Partial<Record<BspPickupKind, KindBatch>> = {};
  private tracked: TrackedPickupState[] = [];
  private availScratch = new Uint8Array(0);
  private lastTeam1Hex = -1;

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
      const tipGlow = smoothstep(float(0.06), float(0.0), tipDist).mul(float(1.0).sub(avail)).mul(step(float(0.02), progress));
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
    for (const kind of ALL_PICKUP_KINDS) {
      const batch = this.batches[kind];
      if (!batch) continue;
      this.group.remove(batch.mesh);
      batch.geom.dispose();
    }
    this.batches = {};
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

  /**
   * Builds compact GPU-instanced batches for all pickups in `map.pickups` (max 6 pickup draw calls +
   * 1 floor ring draw call = 7 draw calls total regardless of pickup count!).
   */
  setMap(map: BspMapData, collider?: BspCollider | null): void {
    this.clearMapMeshes();
    const raw = map.pickups;
    const total = raw.length;
    if (total === 0) return;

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
    const settledX = new Float32Array(total);
    const settledY = new Float32Array(total);
    const settledZ = new Float32Array(total);
    const floorYArr = new Float32Array(total);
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

      settledX[i] = threeX;
      settledY[i] = Math.max(floorY + 0.42, threeY);
      settledZ[i] = threeZ;
      floorYArr[i] = floorY;

      const list = indicesByKind[pk.kind];
      const slot = list.length;
      list.push(i);

      this.tracked[i] = {
        kind: pk.kind,
        subtype: pk.subtype,
        respawnSec: PICKUP_RESPAWN_SECONDS[pk.kind] ?? 15,
        available: true,
        takenAtSec: 0,
        visScale: 1.0,
        batchKind: pk.kind,
        batchSlot: slot,
      };
    }

    const templates = getSharedKindBaseGeometries();

    // Build 1 InstancedBufferGeometry draw call per present pickup kind
    for (const kind of ALL_PICKUP_KINDS) {
      const list = indicesByKind[kind];
      const count = list.length;
      if (count === 0) continue;

      const geom = createInstancedFromTemplate(templates[kind], count);
      const globalIndices = new Int32Array(count);
      const posPhase = new Float32Array(count * 4);
      const scaleVis = new Float32Array(count * 4);
      const colorMeta = new Float32Array(count * 4);

      const metalBoost = kind === 'barrel' ? 0.88 : kind === 'co2' ? 0.78 : kind === 'marker' ? 0.66 : 0.34;

      for (let s = 0; s < count; s++) {
        const gi = list[s];
        const pk = raw[gi];
        globalIndices[s] = gi;

        const o = s * 4;
        posPhase[o] = settledX[gi];
        posPhase[o + 1] = settledY[gi];
        posPhase[o + 2] = settledZ[gi];
        posPhase[o + 3] = (gi * 1.6180339) % (Math.PI * 2);

        const sc = getPickupSubtypeScale(kind, pk.subtype);
        scaleVis[o] = sc;
        scaleVis[o + 1] = sc;
        scaleVis[o + 2] = sc;
        scaleVis[o + 3] = 1.0;

        SCRATCH_COLOR.setHex(getPickupKindColorHex(kind, pk.subtype, map.teamColors));
        colorMeta[o] = SCRATCH_COLOR.r;
        colorMeta[o + 1] = SCRATCH_COLOR.g;
        colorMeta[o + 2] = SCRATCH_COLOR.b;
        colorMeta[o + 3] = metalBoost;
      }

      const posPhaseAttr = new THREE.InstancedBufferAttribute(posPhase, 4);
      const scaleVisAttr = new THREE.InstancedBufferAttribute(scaleVis, 4);
      scaleVisAttr.setUsage(THREE.DynamicDrawUsage);
      const colorMetaAttr = new THREE.InstancedBufferAttribute(colorMeta, 4);

      geom.setAttribute('aInstPosPhase', posPhaseAttr);
      geom.setAttribute('aInstScaleVis', scaleVisAttr);
      geom.setAttribute('aInstColor', colorMetaAttr);

      const mesh = new THREE.Mesh(geom, this.pickupMat);
      mesh.name = `pickups_${kind}`;
      mesh.frustumCulled = false;
      this.group.add(mesh);

      this.batches[kind] = {
        kind,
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
    }

    // Build 1 InstancedBufferGeometry draw call for ALL diegetic floor radial-fill respawn rings!
    const baseRingPlane = new THREE.PlaneGeometry(1, 1);
    const ringGeom = createInstancedFromTemplate(baseRingPlane, total);
    baseRingPlane.dispose();

    const ringPosRadius = new Float32Array(total * 4);
    const ringColor = new Float32Array(total * 3);
    const ringState = new Float32Array(total * 4);

    for (let i = 0; i < total; i++) {
      const pk = raw[i];
      const o4 = i * 4;
      const o3 = i * 3;
      const radius = pk.kind === 'marker' ? 0.96 : pk.kind === 'barrel' ? 0.88 : 0.78;
      ringPosRadius[o4] = settledX[i];
      ringPosRadius[o4 + 1] = floorYArr[i];
      ringPosRadius[o4 + 2] = settledZ[i];
      ringPosRadius[o4 + 3] = radius;

      SCRATCH_COLOR.setHex(PICKUP_CATEGORY_HEX[pk.kind] ?? 0x57e86b);
      ringColor[o3] = SCRATCH_COLOR.r;
      ringColor[o3 + 1] = SCRATCH_COLOR.g;
      ringColor[o3 + 2] = SCRATCH_COLOR.b;

      ringState[o4] = 1.0; // available
      ringState[o4 + 1] = 1.0; // progress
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
    ringMesh.renderOrder = 1;
    ringMesh.visible = this.qualityPreset !== 'raw';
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
   * Adapts pickup visual overhead to the active quality preset:
   * hides transparent floor rings in `'raw'` (`360Hz RAW` zero floor overdraw!),
   * keeping crisp radial-fill respawn rings active in `'esports'` & `'ultra'`.
   */
  setQualityPreset(preset: PickupQualityPreset): void {
    this.qualityPreset = preset;
    if (this.ringMesh) {
      this.ringMesh.visible = preset !== 'raw' && this.tracked.length > 0;
      if (this.ringMesh.visible && this.ringPendingUpload && this.ringStateAttr) {
        this.ringPendingUpload = false;
        this.ringStateAttr.needsUpdate = true;
      }
    }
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
    teamColors?: { 1: TeamColor; 2: TeamColor },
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
        const ammoBatch = this.batches.ammo;
        if (ammoBatch) {
          SCRATCH_COLOR.setHex(t1Hex);
          const cm = ammoBatch.colorMeta;
          for (let s = 0; s < ammoBatch.count; s++) {
            const o = s * 4;
            cm[o] = SCRATCH_COLOR.r;
            cm[o + 1] = SCRATCH_COLOR.g;
            cm[o + 2] = SCRATCH_COLOR.b;
          }
          ammoBatch.colorMetaAttr.needsUpdate = true;
        }
      }
    }

    decodePickupAvailability(pickupMask, total, this.availScratch);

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
        ringDirty = true;
      }

      // Smooth pop-in / vanish scale on pickup mesh without altering instance count
      const targetVis = nowAvail ? 1.0 : 0.0;
      if (Math.abs(tr.visScale - targetVis) > 0.002) {
        tr.visScale += (targetVis - tr.visScale) * (popSpeed > 0 ? popSpeed : 1);
        if (Math.abs(tr.visScale - targetVis) <= 0.005) tr.visScale = targetVis;
        const batch = this.batches[tr.batchKind];
        if (batch) {
          batch.scaleVis[tr.batchSlot * 4 + 3] = tr.visScale;
          batch.scaleDirty = true;
        }
      }

      // Update floor ring availability & radial-fill respawn arc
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

    for (const kind of ALL_PICKUP_KINDS) {
      const batch = this.batches[kind];
      if (!batch) continue;
      if (batch.scaleDirty) {
        batch.scaleDirty = false;
        batch.scaleVisAttr.needsUpdate = true;
        // Skip draw call completely if every pickup of this kind is currently taken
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

    if (ringDirty && this.ringStateAttr) {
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
    for (const kind of ALL_PICKUP_KINDS) {
      const b = this.batches[kind];
      if (b && b.mesh.visible) activeDrawCalls++;
    }
    if (this.ringMesh && this.ringMesh.visible && this.tracked.length > 0) {
      activeDrawCalls++;
    }
    return {
      totalPickups: this.tracked.length,
      availablePickups,
      activeDrawCalls,
      byKind,
    };
  }

  dispose(): void {
    this.clearMapMeshes();
    this.pickupMat.dispose();
    this.ringMat.dispose();
  }
}
