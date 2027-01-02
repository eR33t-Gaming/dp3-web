import type { BspMapData } from '@dp3/bsp';
import {
  MIN_NIGHT_FILL_INTENSITY,
  MIN_NIGHT_HEMI_INTENSITY,
  MIN_NIGHT_SUN_INTENSITY,
  type AtmospherePresetId,
} from '../../visuals/atmospherePacks.js';

export type AirtimeTime = 'day' | 'dusk' | 'night';
export type Q2Point = readonly [number, number, number];
export type ThreePoint = [number, number, number];

export const Q2_TO_M = 1 / 32;
export const AIRTIME_MAP_NAME = 'airtime';
export const AIRTIME_FACE_COUNT = 2345;
export const AIRTIME_SUBMODEL_COUNT = 3;
export const AIRTIME_FLAG_COUNT = 2;
export const AIRTIME_BASE_COUNT = 2;
export const AIRTIME_LAYOUT_SIGNATURE = 1960440790;

export const AIRTIME_BOUNDS = Object.freeze({
  mins: Object.freeze([-2624, -1984, -64] as const),
  maxs: Object.freeze([2112, 1984, 896] as const),
});

/** Exact playable courtyard opening and overall interior wall envelope in Q2 units. */
export const AIRTIME_COURTYARD_Q2 = Object.freeze({
  minX: -1536,
  maxX: 1024,
  minY: -576,
  maxY: 576,
  minZ: 0,
  maxZ: 832,
});

export const AIRTIME_ENVELOPE_Q2 = Object.freeze({
  minX: -1728,
  maxX: 1216,
  minY: -1920,
  maxY: 1920,
  minZ: 0,
  maxZ: 736,
});

/** Exact 180-degree rotational symmetry pivot of `airtime.bsp` in Q2 units. */
export const AIRTIME_CENTER_Q2: Q2Point = Object.freeze([-256, 0, 0]);

/** All 14 visible textures present in retail `airtime.bsp`. */
export const AIRTIME_SURFACE_KEYS = [
  'metal4_7',
  'black',
  'bark1_1',
  'wizwood1_2',
  'wizwood1_3',
  'metal2',
  'b_tile',
  'r_tile',
  'lit2_3',
  'metal5_8',
  'b_flag1',
  'r_flag1',
  'b_metal1',
  'r_metal1',
] as const;

export type AirtimeSurfaceKey = (typeof AIRTIME_SURFACE_KEYS)[number];

export const AIRTIME_SURFACES: ReadonlySet<string> = new Set(
  AIRTIME_SURFACE_KEYS.map((key) => 'pball/' + key),
);

export function q2ToMetres(v: Q2Point): ThreePoint {
  return [v[0] * Q2_TO_M, v[2] * Q2_TO_M, -v[1] * Q2_TO_M];
}

export function oppositeQ2(v: Q2Point): [number, number, number] {
  return [-512 - v[0], -v[1], v[2]];
}

/**
 * Resolves the Airtime atmosphere mood from the user's saved atmosphere preset and
 * optional `?airtimeOpen=` override (`day|dusk|night`, plus `noon` alias).
 * Default (`'default'`) picks crisp `'day'` to solve Airtime's historically dark walls.
 */
export function airtimeTime(preset: AtmospherePresetId, initial?: string | null): AirtimeTime {
  if (initial === 'day' || initial === 'noon') return 'day';
  if (initial === 'dusk' || initial === 'night') return initial;
  if (preset === 'night') return 'night';
  if (preset === 'dusk') return 'dusk';
  return 'day';
}

export interface AirtimeMoodSpec {
  readonly skyCube: string;
  /** Directional key vector in Three.js Y-up space (normalized during setup). */
  readonly sunDir: readonly [number, number, number];
  readonly sunColor: number;
  readonly sunIntensity: number;
  readonly shadowIntensity: number;
  readonly hemiSkyColor: number;
  readonly hemiGroundColor: number;
  readonly hemiIntensity: number;
  readonly fillPos: readonly [number, number, number];
  readonly fillColor: number;
  readonly fillIntensity: number;
  readonly fogColor: number;
  readonly fogDensity: number;
  readonly backgroundIntensity: number;
  /** Shader ambient radiosity lift for indoor bays & shaded canyon faces. */
  readonly bounceColor: readonly [number, number, number];
  readonly bounceStrength: number;
  readonly wallLift: number;
  readonly lampGlow: number;
  readonly floodlightsOn: boolean;
}

export const AIRTIME_MOODS: Readonly<Record<AirtimeTime, AirtimeMoodSpec>> = Object.freeze({
  day: Object.freeze({
    skyCube: 'dp3sky_fields_a',
    sunDir: [-0.46, 0.78, -0.42] as const,
    sunColor: 0xfff3de,
    sunIntensity: 3.15,
    shadowIntensity: 0.72,
    hemiSkyColor: 0xd6ecff,
    hemiGroundColor: 0xb6bec6,
    hemiIntensity: 1.56,
    fillPos: [44, 34, 38] as const,
    fillColor: 0xaad0f5,
    fillIntensity: 1.08,
    fogColor: 0xc4dbec,
    fogDensity: 0.0021,
    backgroundIntensity: 1.06,
    bounceColor: [0.84, 0.91, 0.98] as const,
    bounceStrength: 0.24,
    wallLift: 0.66,
    lampGlow: 0.55,
    floodlightsOn: false,
  }),
  dusk: Object.freeze({
    skyCube: 'dp3sky_pbcup_a',
    sunDir: [-0.66, 0.52, -0.54] as const,
    sunColor: 0xffd3a3,
    sunIntensity: 2.65,
    shadowIntensity: 0.62,
    hemiSkyColor: 0xb5ceff,
    hemiGroundColor: 0xa69ba8,
    hemiIntensity: 1.68,
    fillPos: [46, 26, 36] as const,
    fillColor: 0xa6cdf8,
    fillIntensity: 1.58,
    fogColor: 0x4b5879,
    fogDensity: 0.0028,
    backgroundIntensity: 0.96,
    bounceColor: [0.88, 0.82, 0.92] as const,
    bounceStrength: 0.27,
    wallLift: 0.68,
    lampGlow: 1.35,
    floodlightsOn: true,
  }),
  night: Object.freeze({
    skyCube: 'dp3sky_mid2_a',
    sunDir: [-0.36, 0.86, -0.36] as const,
    sunColor: 0xe2efff,
    sunIntensity: Math.max(MIN_NIGHT_SUN_INTENSITY, 2.52),
    shadowIntensity: 0.54,
    hemiSkyColor: 0xa6c6f6,
    hemiGroundColor: 0x6f7e94,
    hemiIntensity: Math.max(MIN_NIGHT_HEMI_INTENSITY, 1.74),
    fillPos: [40, 28, 34] as const,
    fillColor: 0xf4e3ca,
    fillIntensity: Math.max(MIN_NIGHT_FILL_INTENSITY, 1.82),
    fogColor: 0x1e3250,
    fogDensity: 0.0032,
    backgroundIntensity: 0.98,
    bounceColor: [0.74, 0.85, 1.0] as const,
    bounceStrength: 0.30,
    wallLift: 0.72,
    lampGlow: 1.85,
    floodlightsOn: true,
  }),
});

export interface AirtimeCorridorSegment {
  readonly name: string;
  readonly kind: 'jump_arc' | 'firing_lane';
  readonly a: Q2Point;
  readonly b: Q2Point;
}

/**
 * Verified clear movement jump arcs and competitive sightlines in `airtime.bsp` (Q2 units).
 * Every added visual prop is tested against these corridors to guarantee zero occlusion.
 */
export const AIRTIME_CORRIDORS: readonly AirtimeCorridorSegment[] = Object.freeze([
  // Signature Airtime movement jump arcs
  { name: 'spine-launch-west-rise', kind: 'jump_arc', a: [-256, 0, 132], b: [-560, 0, 260] },
  { name: 'spine-launch-west-land', kind: 'jump_arc', a: [-560, 0, 260], b: [-960, 0, 200] },
  { name: 'spine-launch-east-rise', kind: 'jump_arc', a: [-256, 0, 132], b: [48, 0, 260] },
  { name: 'spine-launch-east-land', kind: 'jump_arc', a: [48, 0, 260], b: [448, 0, 200] },
  { name: 'high-ramp-red-launch', kind: 'jump_arc', a: [-64, 512, 340], b: [-256, 256, 460] },
  { name: 'high-ramp-blue-launch', kind: 'jump_arc', a: [-448, -512, 340], b: [-256, -256, 460] },
  { name: 'red-wing-ramp-to-pad', kind: 'jump_arc', a: [-1060, 128, 80], b: [-1208, 80, 210] },
  { name: 'blue-wing-ramp-to-pad', kind: 'jump_arc', a: [548, -128, 80], b: [696, -80, 210] },
  { name: 'red-base-ramp-climb', kind: 'jump_arc', a: [-1472, 1100, 256], b: [-1472, 760, 360] },
  { name: 'blue-base-ramp-climb', kind: 'jump_arc', a: [960, -1100, 256], b: [960, -760, 360] },

  // Key competitive cross-map & flag sightlines
  { name: 'mid-west-to-spine-low', kind: 'firing_lane', a: [-1100, 0, 56], b: [-420, 0, 56] },
  { name: 'mid-east-to-spine-low', kind: 'firing_lane', a: [580, 0, 56], b: [-90, 0, 56] },
  { name: 'mid-cross-high-ew', kind: 'firing_lane', a: [-1180, 0, 224], b: [668, 0, 224] },
  { name: 'mid-cross-air-ew', kind: 'firing_lane', a: [-1400, 0, 380], b: [890, 0, 380] },
  { name: 'mid-spine-ns-air', kind: 'firing_lane', a: [-256, -420, 180], b: [-256, 420, 180] },
  { name: 'mid-diag-red-to-blue-air', kind: 'firing_lane', a: [-1200, 420, 360], b: [688, -420, 360] },
  { name: 'mid-diag-west-to-east-air', kind: 'firing_lane', a: [-1100, -320, 280], b: [588, 320, 280] },
  { name: 'red-balcony-portal-view', kind: 'firing_lane', a: [-1248, 540, 360], b: [-256, 0, 360] },
  { name: 'blue-balcony-portal-view', kind: 'firing_lane', a: [736, -540, 360], b: [-256, 0, 360] },
  { name: 'red-base-yard-to-flag', kind: 'firing_lane', a: [-640, 1280, 72], b: [-640, 1740, 144] },
  { name: 'blue-base-yard-to-flag', kind: 'firing_lane', a: [128, -1280, 72], b: [128, -1740, 144] },
]);

/**
 * Deterministic layout hash covering face geometry, UVs, lightmap dimensions,
 * submodels, flags, and capture bases so edited variants cleanly fall back to stock.
 */
export function layoutSignature(map: BspMapData): number {
  let h = 2166136261;
  const add = (n: number) => {
    h = Math.imul(h ^ Math.round(n * 16), 16777619);
  };
  for (const part of map.submodels) {
    add(part.index);
    add(part.firstFace);
    add(part.numFaces);
    part.origin.forEach(add);
  }
  for (const f of map.flags) {
    add(f.team);
    f.origin.forEach(add);
  }
  for (const b of map.bases) {
    add(b.team);
    b.mins.forEach(add);
    b.maxs.forEach(add);
  }
  for (const f of map.faces) {
    add(f.surfaceFlags);
    for (let i = 0; i < f.texture.length; ++i) add(f.texture.charCodeAt(i));
    for (let j = 0; j < f.vertices.length; j++) {
      f.vertices[j].forEach(add);
      f.uvs[j].forEach(add);
    }
    f.normal.forEach(add);
    f.lightmapMin?.forEach(add);
    f.lightmapExtents?.forEach(add);
    add(f.lightmapRgb?.byteLength ?? 0);
  }
  return h >>> 0;
}

/**
 * Strict compatibility guard: accepts only the canonical `airtime.bsp` geometry and
 * material table so modified or unrelated maps sharing the filename stay stock.
 */
export function fitsAirtime(map: BspMapData): boolean {
  if (
    map.name !== AIRTIME_MAP_NAME ||
    map.source !== 'bsp' ||
    map.faces.length !== AIRTIME_FACE_COUNT ||
    map.submodels.length !== AIRTIME_SUBMODEL_COUNT ||
    map.flags.length !== AIRTIME_FLAG_COUNT ||
    map.bases.length !== AIRTIME_BASE_COUNT
  ) {
    return false;
  }
  const { mins, maxs } = map.bounds;
  if (
    mins[0] !== AIRTIME_BOUNDS.mins[0] ||
    mins[1] !== AIRTIME_BOUNDS.mins[1] ||
    mins[2] !== AIRTIME_BOUNDS.mins[2] ||
    maxs[0] !== AIRTIME_BOUNDS.maxs[0] ||
    maxs[1] !== AIRTIME_BOUNDS.maxs[1] ||
    maxs[2] !== AIRTIME_BOUNDS.maxs[2]
  ) {
    return false;
  }
  const seen = new Set<string>();
  for (const face of map.faces) {
    if (!AIRTIME_SURFACES.has(face.texture)) return false;
    seen.add(face.texture);
  }
  if (seen.size !== AIRTIME_SURFACES.size) return false;
  return layoutSignature(map) === AIRTIME_LAYOUT_SIGNATURE;
}
