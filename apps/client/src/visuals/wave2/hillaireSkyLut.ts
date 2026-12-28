import * as THREE from 'three/webgpu';
import {
  Fn,
  abs,
  asin,
  atan,
  cameraPosition,
  clamp,
  dot,
  exp,
  float,
  fog,
  length,
  max,
  mix,
  normalize,
  positionLocal,
  positionWorld,
  pow,
  sign,
  smoothstep,
  sqrt,
  texture,
  uniform,
  vec2,
  vec3,
} from 'three/tsl';

// ============================================================================
// CONSTANTS & ZERO-ALLOC IEEE-754 FLOAT16 ENCODER (UNIVERSAL WEBGPU FILTERING)
// ============================================================================

export const HILLAIRE_TRANSMITTANCE_WIDTH = 128;
export const HILLAIRE_TRANSMITTANCE_HEIGHT = 32;
export const HILLAIRE_SKYVIEW_WIDTH = 192;
export const HILLAIRE_SKYVIEW_HEIGHT = 108;
export const HILLAIRE_EQUIRECT_WIDTH = 256;
export const HILLAIRE_EQUIRECT_HEIGHT = 128;

// Earth-scale physical atmosphere radii (km) from Hillaire (EGSR 2020, Table 1)
const PLANET_RADIUS_KM = 6360.0;
const ATMOSPHERE_RADIUS_KM = 6460.0;
const HORIZON_H_KM = Math.sqrt(
  ATMOSPHERE_RADIUS_KM * ATMOSPHERE_RADIUS_KM - PLANET_RADIUS_KM * PLANET_RADIUS_KM,
);
const VIEW_ALTITUDE_KM = 0.25; // Slight elevation above sea-level avoids planet-surface grazing precision artifacts

// Sea-level scattering / absorption coefficients (km^-1)
const RAYLEIGH_SCATTER_R = 5.802e-3;
const RAYLEIGH_SCATTER_G = 13.558e-3;
const RAYLEIGH_SCATTER_B = 33.1e-3;
const RAYLEIGH_SCALE_HEIGHT_KM = 8.0;

const MIE_SCATTER_BASE = 3.996e-3;
const MIE_ABSORB_BASE = 4.4e-3;
const MIE_SCALE_HEIGHT_KM = 1.2;

const OZONE_ABSORB_R = 0.65e-3;
const OZONE_ABSORB_G = 1.881e-3;
const OZONE_ABSORB_B = 0.085e-3;

const TWO_PI = Math.PI * 2;
const HALF_PI = Math.PI * 0.5;
const INV_TWO_PI = 1 / TWO_PI;
const TWO_OVER_PI = 2 / Math.PI;
const INV_FOUR_PI = 1 / (4 * Math.PI);
const DEG_TO_RAD = Math.PI / 180;

// Reusable 4-byte scratch buffer for zero-GC IEEE-754 binary16 packing.
// HalfFloatType (rgba16float) is universally LinearFilter-compatible across ALL WebGPU
// adapters without requiring optional `'float32-filterable'`.
const _f32Scratch = new Float32Array(1);
const _u32Scratch = new Uint32Array(_f32Scratch.buffer);

function floatToHalf(val: number): number {
  if (!Number.isFinite(val)) return 0;
  const clamped = val > 65504 ? 65504 : val < -65504 ? -65504 : val;
  _f32Scratch[0] = clamped;
  const x = _u32Scratch[0];
  const signBit = (x >> 16) & 0x8000;
  let expBits = ((x >> 23) & 0xff) - 127 + 15;
  let mant = x & 0x007fffff;

  if (expBits <= 0) {
    if (expBits < -10) return signBit;
    mant = (mant | 0x00800000) >> (1 - expBits);
    return signBit | ((mant + 0x00001000) >> 13);
  }
  if (expBits >= 31) {
    return signBit | 0x7bff; // Max finite half-float (65504)
  }
  return signBit | (expBits << 10) | ((mant + 0x00001000) >> 13);
}

// ============================================================================
// PER-MAP ATMOSPHERIC PRESETS (GROUNDED IN DP3 `dp3sky_*_a.cfg` SPECS)
// ============================================================================

export type HillaireMapPresetKey = 'pbcup' | 'castle1' | 'midnight2' | 'blitz' | 'default';

export interface HillaireSkyParams {
  /** Preset label or map identifier. */
  name: string;
  /** Sun or moon elevation angle in degrees above the horizon (`-5..89`). */
  sunElevationDeg: number;
  /** Sun or moon azimuth angle in Quake 2 degrees (`0..360`, converted to Three.js `+Y` up). */
  sunAzimuthDeg: number;
  /** Linear RGB irradiance tint of the primary celestial light (matches `dp3sky_*.cfg` `sun_color_*`). */
  sunColor: [number, number, number];
  /** Radiance intensity multiplier driving sky scattering and HDR PMREM brightness. */
  sunIntensity: number;
  /** Angular radius of the sun/moon disc in degrees (for sky dome & HDR equirect PMREM highlight). */
  sunAngularRadiusDeg: number;
  /** Peak HDR disc radiance clamped safely to prevent specular fireflies in PMREM reflections. */
  sunDiscRadiance: number;
  /** Rayleigh scattering multiplier (controls sky zenith saturation & blue-hour richness). */
  rayleighScale: number;
  /** Mie aerosol density multiplier (controls horizon haze & sun corona glow). */
  mieScale: number;
  /** Henyey-Greenstein Mie forward-scattering anisotropy `g` in `[0.4, 0.92]`. */
  mieG: number;
  /** Ozone absorption multiplier (enhances warm amber/violet twilight bands at low sun angles). */
  ozoneScale: number;
  /** Analytic isotropic multi-scattering contribution keeping anti-solar sky luminous. */
  multiScatterStrength: number;
  /** Subtle lower-hemisphere ground bounce RGB (e.g. arctic snow, sandstone, night stadium turf). */
  groundAlbedo: [number, number, number];
  /** Minimum linear twilight/starlight ambient floor so night maps never crush to `#000000`. */
  nightSkyFloor: [number, number, number];
  /** Overall linear exposure scale applied to baked Sky-View & equirectangular textures. */
  exposure: number;
  /** Default aerial perspective fog parameters paired to this map's atmosphere. */
  fog: Required<AerialFogNumericParams>;
}

export interface AerialFogNumericParams {
  /** Base optical density (m^-1). Competitive sweet spot: `0.0016–0.0036`. */
  density?: number;
  /** Exponential vertical height-mist falloff above `floorY` (`exp(-max(0, y - floorY) * heightFalloff)`). */
  heightFalloff?: number;
  /** Blend `[0..1]` between global aerial haze and low-lying floor-clamped mist. */
  heightMix?: number;
  /** Fog-free close-quarters combat radius in meters (keeps point-blank silhouettes razor clear). */
  startDistance?: number;
  /** Maximum fog blend clamp `[0..1]` so distant players never dissolve into background sky. */
  maxOpacity?: number;
  /** Subtle forward Mie sun-lobe intensity added toward `sunDir`. */
  mieStrength?: number;
  /** Henyey-Greenstein forward-scattering anisotropy `g` for the aerial fog sun lobe. */
  mieG?: number;
  /** Upward horizon UV bias so downward-angled floor pixels still sample the warm horizon band. */
  horizonLift?: number;
  /** Sky-View brightness scale inside aerial perspective. */
  skyExposure?: number;
}

export interface AerialFogParams extends AerialFogNumericParams {
  /** Optional override color tint for the forward Mie sun lobe. */
  sunTint?: THREE.Color | readonly [number, number, number] | number;
}

/**
 * Empirically grounded DP3 map presets matching `Q2RTX/pball/dp3sky_*_a.cfg`:
 * - `pbcup`: 6° amber arctic dusk (`sun_azimuth 285`, `sun_elevation 6`, `rgb(1.30, 0.78, 0.50)`)
 * - `castle1`: warm sandstone sun (`sun_azimuth 115`, `sun_elevation 6`, `rgb(1.20, 1.00, 0.75)`)
 * - `midnight2`: silver-blue moonrise (`sun_azimuth 305`, `sun_elevation 8`, `rgb(0.55, 0.70, 1.00)`)
 * - `blitz`: crisp competitive stadium twilight (blue-hour contrast, minimal close-range haze)
 */
export const HILLAIRE_MAP_PRESETS: Readonly<Record<HillaireMapPresetKey, HillaireSkyParams>> = {
  pbcup: {
    name: 'pbcup',
    sunElevationDeg: 6.0,
    sunAzimuthDeg: 285.0,
    sunColor: [1.3, 0.78, 0.5],
    sunIntensity: 5.4,
    sunAngularRadiusDeg: 1.8,
    sunDiscRadiance: 18.0,
    rayleighScale: 1.15,
    mieScale: 1.35,
    mieG: 0.8,
    ozoneScale: 1.45,
    multiScatterStrength: 0.34,
    groundAlbedo: [0.58, 0.64, 0.74],
    nightSkyFloor: [0.022, 0.036, 0.068],
    exposure: 0.42,
    fog: {
      density: 0.0024,
      heightFalloff: 0.065,
      heightMix: 0.62,
      startDistance: 5.0,
      maxOpacity: 0.66,
      mieStrength: 0.42,
      mieG: 0.76,
      horizonLift: 0.035,
      skyExposure: 1.0,
    },
  },
  castle1: {
    name: 'castle1',
    sunElevationDeg: 6.0,
    sunAzimuthDeg: 115.0,
    sunColor: [1.2, 1.0, 0.75],
    sunIntensity: 4.8,
    sunAngularRadiusDeg: 1.8,
    sunDiscRadiance: 16.5,
    rayleighScale: 1.05,
    mieScale: 1.28,
    mieG: 0.78,
    ozoneScale: 1.3,
    multiScatterStrength: 0.36,
    groundAlbedo: [0.46, 0.36, 0.25],
    nightSkyFloor: [0.024, 0.032, 0.052],
    exposure: 0.46,
    fog: {
      density: 0.0021,
      heightFalloff: 0.052,
      heightMix: 0.58,
      startDistance: 6.0,
      maxOpacity: 0.62,
      mieStrength: 0.38,
      mieG: 0.74,
      horizonLift: 0.03,
      skyExposure: 1.0,
    },
  },
  midnight2: {
    name: 'midnight2',
    sunElevationDeg: 8.0,
    sunAzimuthDeg: 305.0,
    sunColor: [0.55, 0.7, 1.0],
    sunIntensity: 1.65,
    sunAngularRadiusDeg: 1.1,
    sunDiscRadiance: 9.0,
    rayleighScale: 0.82,
    mieScale: 1.12,
    mieG: 0.74,
    ozoneScale: 1.75,
    multiScatterStrength: 0.28,
    groundAlbedo: [0.14, 0.2, 0.28],
    nightSkyFloor: [0.02, 0.036, 0.078],
    exposure: 0.52,
    fog: {
      density: 0.0033,
      heightFalloff: 0.095,
      heightMix: 0.72,
      startDistance: 4.5,
      maxOpacity: 0.72,
      mieStrength: 0.3,
      mieG: 0.72,
      horizonLift: 0.04,
      skyExposure: 1.0,
    },
  },
  blitz: {
    name: 'blitz',
    sunElevationDeg: 11.0,
    sunAzimuthDeg: 215.0,
    sunColor: [0.95, 1.04, 1.24],
    sunIntensity: 3.2,
    sunAngularRadiusDeg: 1.2,
    sunDiscRadiance: 12.0,
    rayleighScale: 1.25,
    mieScale: 0.85,
    mieG: 0.76,
    ozoneScale: 1.65,
    multiScatterStrength: 0.32,
    groundAlbedo: [0.22, 0.34, 0.24],
    nightSkyFloor: [0.024, 0.044, 0.095],
    exposure: 0.45,
    fog: {
      density: 0.0018,
      heightFalloff: 0.08,
      heightMix: 0.65,
      startDistance: 6.0,
      maxOpacity: 0.52,
      mieStrength: 0.22,
      mieG: 0.75,
      horizonLift: 0.03,
      skyExposure: 1.0,
    },
  },
  default: {
    name: 'default',
    sunElevationDeg: 28.0,
    sunAzimuthDeg: 205.0,
    sunColor: [1.35, 1.22, 1.08],
    sunIntensity: 6.0,
    sunAngularRadiusDeg: 1.1,
    sunDiscRadiance: 20.0,
    rayleighScale: 1.0,
    mieScale: 1.0,
    mieG: 0.78,
    ozoneScale: 1.0,
    multiScatterStrength: 0.32,
    groundAlbedo: [0.34, 0.36, 0.34],
    nightSkyFloor: [0.02, 0.032, 0.06],
    exposure: 0.38,
    fog: {
      density: 0.002,
      heightFalloff: 0.06,
      heightMix: 0.55,
      startDistance: 6.0,
      maxOpacity: 0.58,
      mieStrength: 0.28,
      mieG: 0.76,
      horizonLift: 0.03,
      skyExposure: 1.0,
    },
  },
};

function cloneSkyParams(src: HillaireSkyParams): HillaireSkyParams {
  return {
    ...src,
    sunColor: [src.sunColor[0], src.sunColor[1], src.sunColor[2]],
    groundAlbedo: [src.groundAlbedo[0], src.groundAlbedo[1], src.groundAlbedo[2]],
    nightSkyFloor: [src.nightSkyFloor[0], src.nightSkyFloor[1], src.nightSkyFloor[2]],
    fog: { ...src.fog },
  };
}

/**
 * Resolves the tailored Hillaire atmospheric sky preset for any DP3 map name
 * (`pbcup`, `castle1`, `midnight2`, `blitz`, or `default` fallback).
 */
export function getHillaireMapPreset(mapName: string): HillaireSkyParams {
  const lower = (mapName || '').toLowerCase();
  if (lower.includes('pbcup')) return cloneSkyParams(HILLAIRE_MAP_PRESETS.pbcup);
  if (lower.includes('castle')) return cloneSkyParams(HILLAIRE_MAP_PRESETS.castle1);
  if (lower.includes('midnight') || lower.includes('mid2')) {
    return cloneSkyParams(HILLAIRE_MAP_PRESETS.midnight2);
  }
  if (lower.includes('blitz') || lower.includes('speedball') || lower.includes('builtin')) {
    return cloneSkyParams(HILLAIRE_MAP_PRESETS.blitz);
  }
  return cloneSkyParams(HILLAIRE_MAP_PRESETS.default);
}

/**
 * Parses a DP3 `dp3sky_*.cfg` text file (`sun_azimuth`, `sun_elevation`, `sun_brightness`,
 * `sun_angle`, `sun_color_r/g/b`) into partial {@link HillaireSkyParams} overrides.
 */
export function parseDp3SkyCfg(cfgText: string): Partial<HillaireSkyParams> {
  const out: Partial<HillaireSkyParams> = {};
  let r: number | undefined;
  let g: number | undefined;
  let b: number | undefined;

  const lines = cfgText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const clean = lines[i].replace(/\/\/.*$/, '').trim();
    if (!clean) continue;
    const parts = clean.split(/\s+/);
    const key = parts[0] === 'set' ? parts[1] : parts[0];
    const rawVal = parts[0] === 'set' ? parts[2] : parts[1];
    if (!key || rawVal === undefined) continue;
    const num = Number(rawVal.replace(/^"|"$/g, ''));
    if (!Number.isFinite(num)) continue;

    switch (key) {
      case 'sun_azimuth':
        out.sunAzimuthDeg = num;
        break;
      case 'sun_elevation':
        out.sunElevationDeg = num;
        break;
      case 'sun_brightness':
        out.sunIntensity = Math.max(0.2, num);
        break;
      case 'sun_angle':
        out.sunAngularRadiusDeg = Math.max(0.3, num);
        break;
      case 'sun_color_r':
        r = num;
        break;
      case 'sun_color_g':
        g = num;
        break;
      case 'sun_color_b':
        b = num;
        break;
    }
  }

  if (r !== undefined || g !== undefined || b !== undefined) {
    out.sunColor = [r ?? 1.0, g ?? 1.0, b ?? 1.0];
  }
  return out;
}

/**
 * Converts Quake 2 sky angles (`sun_elevation`, `sun_azimuth` in degrees) into a
 * normalized Three.js world-space direction vector (`+Y` up, matching `q2NormalToThree`).
 */
export function sunAnglesToDirection(
  elevationDeg: number,
  azimuthDeg: number,
  out: THREE.Vector3 = new THREE.Vector3(),
): THREE.Vector3 {
  const el = elevationDeg * DEG_TO_RAD;
  const az = azimuthDeg * DEG_TO_RAD;
  const cosEl = Math.cos(el);
  // Q2 (x = cosEl*cosAz, y = cosEl*sinAz, z = sinEl) -> Three.js (x, z, -y)
  return out.set(cosEl * Math.cos(az), Math.sin(el), -cosEl * Math.sin(az)).normalize();
}

// ============================================================================
// HILLAIRE (2020) TRANSMITTANCE & SKY-VIEW LUT BAKERS (CPU ONE-SHOT ON MAP LOAD)
// ============================================================================

function raySphereExitDistance(r: number, mu: number, radius: number): number {
  const disc = r * r * (mu * mu - 1.0) + radius * radius;
  return disc <= 0 ? 0 : Math.max(0, -r * mu + Math.sqrt(disc));
}

function raySphereHitGround(r: number, mu: number): number {
  if (mu >= 0) return -1;
  const disc = r * r * (mu * mu - 1.0) + PLANET_RADIUS_KM * PLANET_RADIUS_KM;
  if (disc < 0) return -1;
  const t = -r * mu - Math.sqrt(disc);
  return t >= 0 ? t : -1;
}

function sampleRgbaBilinear(
  data: Float32Array,
  width: number,
  height: number,
  u: number,
  v: number,
  wrapU: boolean,
  out: [number, number, number],
): void {
  const uu = wrapU ? ((u % 1) + 1) % 1 : u < 0 ? 0 : u > 1 ? 1 : u;
  const vv = v < 0 ? 0 : v > 1 ? 1 : v;
  const fx = uu * (width - 1);
  const fy = vv * (height - 1);
  const x0 = fx | 0;
  const y0 = fy | 0;
  const x1 = wrapU ? (x0 + 1) % width : x0 + 1 < width ? x0 + 1 : width - 1;
  const y1 = y0 + 1 < height ? y0 + 1 : height - 1;
  const tx = fx - x0;
  const ty = fy - y0;

  const i00 = (y0 * width + x0) << 2;
  const i10 = (y0 * width + x1) << 2;
  const i01 = (y1 * width + x0) << 2;
  const i11 = (y1 * width + x1) << 2;

  const w00 = (1 - tx) * (1 - ty);
  const w10 = tx * (1 - ty);
  const w01 = (1 - tx) * ty;
  const w11 = tx * ty;

  out[0] = data[i00] * w00 + data[i10] * w10 + data[i01] * w01 + data[i11] * w11;
  out[1] = data[i00 + 1] * w00 + data[i10 + 1] * w10 + data[i01 + 1] * w01 + data[i11 + 1] * w11;
  out[2] = data[i00 + 2] * w00 + data[i10 + 2] * w10 + data[i01 + 2] * w01 + data[i11 + 2] * w11;
}

// Precomputed azimuth trig tables (module-scoped, zero per-bake allocation)
const SKYVIEW_COS_PHI = new Float32Array(HILLAIRE_SKYVIEW_WIDTH);
const SKYVIEW_SIN_PHI = new Float32Array(HILLAIRE_SKYVIEW_WIDTH);
for (let x = 0; x < HILLAIRE_SKYVIEW_WIDTH; x++) {
  const phi = ((x + 0.5) / HILLAIRE_SKYVIEW_WIDTH - 0.5) * TWO_PI;
  SKYVIEW_COS_PHI[x] = Math.cos(phi);
  SKYVIEW_SIN_PHI[x] = Math.sin(phi);
}

const EQUIRECT_COS_PHI = new Float32Array(HILLAIRE_EQUIRECT_WIDTH);
const EQUIRECT_SIN_PHI = new Float32Array(HILLAIRE_EQUIRECT_WIDTH);
for (let x = 0; x < HILLAIRE_EQUIRECT_WIDTH; x++) {
  const phi = ((x + 0.5) / HILLAIRE_EQUIRECT_WIDTH - 0.5) * TWO_PI;
  EQUIRECT_COS_PHI[x] = Math.cos(phi);
  EQUIRECT_SIN_PHI[x] = Math.sin(phi);
}

// Preallocated per-row spherical-symmetry raymarch scratch buffers (18 steps, 0 GC!)
const SKYVIEW_STEPS = 18;
const _rowMidT = new Float32Array(SKYVIEW_STEPS);
const _rowSampleR = new Float32Array(SKYVIEW_STEPS);
const _rowInvSampleR = new Float32Array(SKYVIEW_STEPS);
const _rowHorizonCos = new Float32Array(SKYVIEW_STEPS);
const _rowTransV = new Float32Array(SKYVIEW_STEPS);
const _rowDMin = new Float32Array(SKYVIEW_STEPS);
const _rowInvDRange = new Float32Array(SKYVIEW_STEPS);
const _rowScatRr = new Float32Array(SKYVIEW_STEPS);
const _rowScatRg = new Float32Array(SKYVIEW_STEPS);
const _rowScatRb = new Float32Array(SKYVIEW_STEPS);
const _rowScatM = new Float32Array(SKYVIEW_STEPS);
const _rowIntWeightR = new Float32Array(SKYVIEW_STEPS);
const _rowIntWeightG = new Float32Array(SKYVIEW_STEPS);
const _rowIntWeightB = new Float32Array(SKYVIEW_STEPS);

export interface BakedLutBuffers {
  readonly width: number;
  readonly height: number;
  readonly floatData: Float32Array;
  readonly halfData: Uint16Array;
}

/**
 * Bakes the `128x32` Hillaire (2020) Transmittance LUT (`T(r, mu)`) once on map load.
 * Evaluates optical depth across Rayleigh, Mie, and Ozone layers in ~1 ms on CPU.
 */
export function bakeTransmittanceLut(
  params: HillaireSkyParams,
  outFloatRgba?: Float32Array,
  outHalfRgba?: Uint16Array,
): BakedLutBuffers {
  const width = HILLAIRE_TRANSMITTANCE_WIDTH;
  const height = HILLAIRE_TRANSMITTANCE_HEIGHT;
  const len = width * height * 4;
  const floatData = outFloatRgba && outFloatRgba.length === len ? outFloatRgba : new Float32Array(len);
  const halfData = outHalfRgba && outHalfRgba.length === len ? outHalfRgba : new Uint16Array(len);

  const rScale = params.rayleighScale;
  const mScale = params.mieScale;
  const oScale = params.ozoneScale;

  const sigR_r = RAYLEIGH_SCATTER_R * rScale;
  const sigR_g = RAYLEIGH_SCATTER_G * rScale;
  const sigR_b = RAYLEIGH_SCATTER_B * rScale;
  const sigM_ext = (MIE_SCATTER_BASE + MIE_ABSORB_BASE) * mScale;
  const sigO_r = OZONE_ABSORB_R * oScale;
  const sigO_g = OZONE_ABSORB_G * oScale;
  const sigO_b = OZONE_ABSORB_B * oScale;

  const STEPS = 24;
  const invSteps = 1 / STEPS;

  for (let y = 0; y < height; y++) {
    const v = (y + 0.5) / height;
    const rho = v * HORIZON_H_KM;
    const r = Math.sqrt(rho * rho + PLANET_RADIUS_KM * PLANET_RADIUS_KM);
    const dMin = ATMOSPHERE_RADIUS_KM - r;
    const dMax = rho + HORIZON_H_KM;

    for (let x = 0; x < width; x++) {
      const u = (x + 0.5) / width;
      const d = dMin + u * (dMax - dMin);
      const mu =
        d <= 1e-5
          ? 1.0
          : Math.max(-1.0, Math.min(1.0, (HORIZON_H_KM * HORIZON_H_KM - rho * rho - d * d) / (2.0 * r * d)));

      const dt = d * invSteps;
      let odR = 0;
      let odM = 0;
      let odO = 0;

      for (let s = 0; s < STEPS; s++) {
        const t = (s + 0.5) * dt;
        const sampleR = Math.sqrt(r * r + t * t + 2.0 * r * t * mu);
        const h = Math.max(0, sampleR - PLANET_RADIUS_KM);
        odR += Math.exp(-h / RAYLEIGH_SCALE_HEIGHT_KM);
        odM += Math.exp(-h / MIE_SCALE_HEIGHT_KM);
        const oz = 1.0 - Math.abs(h - 25.0) / 15.0;
        if (oz > 0) odO += oz;
      }

      odR *= dt;
      odM *= dt;
      odO *= dt;

      const tr = Math.exp(-(sigR_r * odR + sigM_ext * odM + sigO_r * odO));
      const tg = Math.exp(-(sigR_g * odR + sigM_ext * odM + sigO_g * odO));
      const tb = Math.exp(-(sigR_b * odR + sigM_ext * odM + sigO_b * odO));

      const idx = (y * width + x) << 2;
      floatData[idx] = tr;
      floatData[idx + 1] = tg;
      floatData[idx + 2] = tb;
      floatData[idx + 3] = 1.0;

      halfData[idx] = floatToHalf(tr);
      halfData[idx + 1] = floatToHalf(tg);
      halfData[idx + 2] = floatToHalf(tb);
      halfData[idx + 3] = floatToHalf(1.0);
    }
  }

  return { width, height, floatData, halfData };
}

/**
 * Bakes the `192x108` Hillaire (2020) horizon-concentrated Sky-View LUT once on map load.
 *
 * UV convention (shared identically with {@link createAerialFogNode} and sky-dome shaders):
 * - `u = atan(dir.z, dir.x) / (2*PI) + 0.5` (`RepeatWrapping`)
 * - `v = 0.5 + 0.5 * sign(lat) * sqrt(|lat| / (PI/2))` (`ClampToEdgeWrapping`)
 */
export function bakeSkyViewLut(
  params: HillaireSkyParams,
  transmittanceFloatRgba: Float32Array,
  transmittanceWidth: number = HILLAIRE_TRANSMITTANCE_WIDTH,
  transmittanceHeight: number = HILLAIRE_TRANSMITTANCE_HEIGHT,
  outFloatRgba?: Float32Array,
  outHalfRgba?: Uint16Array,
): BakedLutBuffers {
  const width = HILLAIRE_SKYVIEW_WIDTH;
  const height = HILLAIRE_SKYVIEW_HEIGHT;
  const len = width * height * 4;
  const floatData = outFloatRgba && outFloatRgba.length === len ? outFloatRgba : new Float32Array(len);
  const halfData = outHalfRgba && outHalfRgba.length === len ? outHalfRgba : new Uint16Array(len);

  const sunVec = sunAnglesToDirection(params.sunElevationDeg, params.sunAzimuthDeg);
  const sx = sunVec.x;
  const sy = sunVec.y;
  const sz = sunVec.z;

  const sunR = params.sunColor[0] * params.sunIntensity;
  const sunG = params.sunColor[1] * params.sunIntensity;
  const sunB = params.sunColor[2] * params.sunIntensity;

  const sigR_r = RAYLEIGH_SCATTER_R * params.rayleighScale;
  const sigR_g = RAYLEIGH_SCATTER_G * params.rayleighScale;
  const sigR_b = RAYLEIGH_SCATTER_B * params.rayleighScale;
  const sigM_scat = MIE_SCATTER_BASE * params.mieScale;
  const sigM_ext = (MIE_SCATTER_BASE + MIE_ABSORB_BASE) * params.mieScale;
  const sigO_r = OZONE_ABSORB_R * params.ozoneScale;
  const sigO_g = OZONE_ABSORB_G * params.ozoneScale;
  const sigO_b = OZONE_ABSORB_B * params.ozoneScale;

  const g = Math.max(0.4, Math.min(0.92, params.mieG));
  const g2 = g * g;
  const msStrength = params.multiScatterStrength;
  const expScale = params.exposure;
  const floorR = params.nightSkyFloor[0];
  const floorG = params.nightSkyFloor[1];
  const floorB = params.nightSkyFloor[2];
  const gndR = params.groundAlbedo[0];
  const gndG = params.groundAlbedo[1];
  const gndB = params.groundAlbedo[2];

  const r0 = PLANET_RADIUS_KM + VIEW_ALTITUDE_KM;
  const r0Sq = r0 * r0;
  const planetRSq = PLANET_RADIUS_KM * PLANET_RADIUS_KM;
  const atmoRSq = ATMOSPHERE_RADIUS_KM * ATMOSPHERE_RADIUS_KM;
  const invHorizonH = 1.0 / HORIZON_H_KM;

  const sunTransGround: [number, number, number] = [0, 0, 0];
  const rho0 = Math.sqrt(Math.max(0, r0Sq - planetRSq));
  const sv0 = Math.max(0, Math.min(1, rho0 * invHorizonH));
  const dMin0 = ATMOSPHERE_RADIUS_KM - r0;
  const dMax0 = rho0 + HORIZON_H_KM;
  const muSun0 = sy > -0.12 ? sy : -0.12;
  const dSun0 = raySphereExitDistance(r0, muSun0, ATMOSPHERE_RADIUS_KM);
  const su0 = Math.max(0, Math.min(1, (dSun0 - dMin0) / Math.max(1e-6, dMax0 - dMin0)));
  sampleRgbaBilinear(
    transmittanceFloatRgba,
    transmittanceWidth,
    transmittanceHeight,
    su0,
    sv0,
    false,
    sunTransGround,
  );
  const sunHorizonVis = Math.max(0.06, Math.min(1.0, (sy + 0.08) / 0.22));
  const groundBounceR = gndR * (sunR * sunTransGround[0] * sunHorizonVis * 0.22 + floorR * 1.4);
  const groundBounceG = gndG * (sunG * sunTransGround[1] * sunHorizonVis * 0.22 + floorG * 1.4);
  const groundBounceB = gndB * (sunB * sunTransGround[2] * sunHorizonVis * 0.22 + floorB * 1.4);

  const transWMinus1 = transmittanceWidth - 1;
  const transHMinus1 = transmittanceHeight - 1;
  const invSteps = 1 / SKYVIEW_STEPS;
  const invRayleighH = 1 / RAYLEIGH_SCALE_HEIGHT_KM;
  const invMieH = 1 / MIE_SCALE_HEIGHT_KM;
  const invOzoneHalf = 1 / 15.0;
  const rayleighPhaseNorm = 3.0 / (16.0 * Math.PI);
  const miePhaseNum = (1.0 - g2) * INV_FOUR_PI;
  const msBase = msStrength * INV_FOUR_PI;

  for (let y = 0; y < height; y++) {
    const v = (y + 0.5) / height;
    const sLat = 2.0 * v - 1.0;
    const lat = (sLat >= 0 ? 1 : -1) * sLat * sLat * HALF_PI;
    const cosLat = Math.cos(lat);
    const dirY = Math.sin(lat);

    const hitGround = raySphereHitGround(r0, dirY);
    const hitAtmo = raySphereExitDistance(r0, dirY, ATMOSPHERE_RADIUS_KM);
    const tMax = hitGround >= 0 ? Math.min(hitGround, hitAtmo) : hitAtmo;

    // Hoist all azimuth-invariant radial atmosphere quantities ONCE per elevation row (192x fewer exp/sqrt calls!)
    let thruR = 1.0;
    let thruG = 1.0;
    let thruB = 1.0;
    let prevT = 0;
    let activeSteps = 0;

    for (let i = 1; i <= SKYVIEW_STEPS; i++) {
      const frac = i * invSteps;
      const nextT = tMax * frac * frac;
      const dt = nextT - prevT;
      const midT = prevT + dt * 0.5;
      prevT = nextT;
      if (dt <= 1e-6) continue;

      const sampleRSq = r0Sq + midT * midT + 2.0 * r0 * midT * dirY;
      const sampleR = Math.sqrt(sampleRSq);
      const h = sampleR > PLANET_RADIUS_KM ? sampleR - PLANET_RADIUS_KM : 0;

      const dR = Math.exp(-h * invRayleighH);
      const dM = Math.exp(-h * invMieH);
      const ozRaw = 1.0 - Math.abs(h - 25.0) * invOzoneHalf;
      const dO = ozRaw > 0 ? ozRaw : 0;

      const extR = Math.max(1e-7, sigR_r * dR + sigM_ext * dM + sigO_r * dO);
      const extG = Math.max(1e-7, sigR_g * dR + sigM_ext * dM + sigO_g * dO);
      const extB = Math.max(1e-7, sigR_b * dR + sigM_ext * dM + sigO_b * dO);

      const segTrR = Math.exp(-extR * dt);
      const segTrG = Math.exp(-extG * dt);
      const segTrB = Math.exp(-extB * dt);

      const invSampleR = 1.0 / sampleR;
      const rho = Math.sqrt(Math.max(0, sampleRSq - planetRSq));
      const dMin = ATMOSPHERE_RADIUS_KM - sampleR;
      const dMax = rho + HORIZON_H_KM;

      const k = activeSteps++;
      _rowMidT[k] = midT;
      _rowSampleR[k] = sampleR;
      _rowInvSampleR[k] = invSampleR;
      _rowHorizonCos[k] = -Math.sqrt(Math.max(0, 1.0 - planetRSq * invSampleR * invSampleR));
      _rowTransV[k] = Math.max(0, Math.min(1, rho * invHorizonH)) * transHMinus1;
      _rowDMin[k] = dMin;
      _rowInvDRange[k] = 1.0 / Math.max(1e-6, dMax - dMin);
      _rowScatRr[k] = sigR_r * dR;
      _rowScatRg[k] = sigR_g * dR;
      _rowScatRb[k] = sigR_b * dR;
      _rowScatM[k] = sigM_scat * dM;
      _rowIntWeightR[k] = thruR * ((1.0 - segTrR) / extR);
      _rowIntWeightG[k] = thruG * ((1.0 - segTrG) / extG);
      _rowIntWeightB[k] = thruB * ((1.0 - segTrB) / extB);

      thruR *= segTrR;
      thruG *= segTrG;
      thruB *= segTrB;
    }

    const groundAddR = hitGround >= 0 ? thruR * groundBounceR * (0.45 + 0.55 * Math.max(0, 1.0 + dirY)) : 0;
    const groundAddG = hitGround >= 0 ? thruG * groundBounceG * (0.45 + 0.55 * Math.max(0, 1.0 + dirY)) : 0;
    const groundAddB = hitGround >= 0 ? thruB * groundBounceB * (0.45 + 0.55 * Math.max(0, 1.0 + dirY)) : 0;
    const floorWeight = 0.6 + 0.4 * (dirY > 0 ? dirY : 0);
    const addFloorR = floorR * floorWeight;
    const addFloorG = floorG * floorWeight;
    const addFloorB = floorB * floorWeight;

    const rowBaseIdx = y * width;
    const r0Sy = r0 * sy;
    const dirYSy = dirY * sy;

    for (let x = 0; x < width; x++) {
      const dirX = cosLat * SKYVIEW_COS_PHI[x];
      const dirZ = cosLat * SKYVIEW_SIN_PHI[x];

      const cosThetaRaw = dirX * sx + dirYSy + dirZ * sz;
      const cosTheta = cosThetaRaw < -1 ? -1 : cosThetaRaw > 1 ? 1 : cosThetaRaw;
      const phaseR = rayleighPhaseNorm * (1.0 + cosTheta * cosTheta);
      const mieDenom = Math.max(0.004, 1.0 + g2 - 2.0 * g * cosTheta);
      const phaseM = miePhaseNum / (mieDenom * Math.sqrt(mieDenom));

      let lumR = groundAddR;
      let lumG = groundAddG;
      let lumB = groundAddB;

      for (let k = 0; k < activeSteps; k++) {
        const midT = _rowMidT[k];
        const sampleR = _rowSampleR[k];
        const muSun = (r0Sy + midT * cosTheta) * _rowInvSampleR[k];
        const horizonCos = _rowHorizonCos[k];

        const sRaw = (muSun - (horizonCos - 0.035)) * (1 / 0.07);
        const shadowSoft = sRaw <= 0 ? 0 : sRaw >= 1 ? 1 : sRaw;

        const muClamped = muSun > horizonCos ? muSun : horizonCos;
        const disc = sampleR * sampleR * (muClamped * muClamped - 1.0) + atmoRSq;
        const dAtmo = disc <= 0 ? 0 : Math.max(0, -sampleR * muClamped + Math.sqrt(disc));
        const uRaw = (dAtmo - _rowDMin[k]) * _rowInvDRange[k];
        const fx = (uRaw < 0 ? 0 : uRaw > 1 ? 1 : uRaw) * transWMinus1;
        const fy = _rowTransV[k];

        const x0 = fx | 0;
        const y0 = fy | 0;
        const x1 = x0 + 1 < transmittanceWidth ? x0 + 1 : transWMinus1;
        const y1 = y0 + 1 < transmittanceHeight ? y0 + 1 : transHMinus1;
        const tx = fx - x0;
        const ty = fy - y0;

        const i00 = (y0 * transmittanceWidth + x0) << 2;
        const i10 = (y0 * transmittanceWidth + x1) << 2;
        const i01 = (y1 * transmittanceWidth + x0) << 2;
        const i11 = (y1 * transmittanceWidth + x1) << 2;
        const w00 = (1 - tx) * (1 - ty);
        const w10 = tx * (1 - ty);
        const w01 = (1 - tx) * ty;
        const w11 = tx * ty;

        const trR =
          transmittanceFloatRgba[i00] * w00 +
          transmittanceFloatRgba[i10] * w10 +
          transmittanceFloatRgba[i01] * w01 +
          transmittanceFloatRgba[i11] * w11;
        const trG =
          transmittanceFloatRgba[i00 + 1] * w00 +
          transmittanceFloatRgba[i10 + 1] * w10 +
          transmittanceFloatRgba[i01 + 1] * w01 +
          transmittanceFloatRgba[i11 + 1] * w11;
        const trB =
          transmittanceFloatRgba[i00 + 2] * w00 +
          transmittanceFloatRgba[i10 + 2] * w10 +
          transmittanceFloatRgba[i01 + 2] * w01 +
          transmittanceFloatRgba[i11 + 2] * w11;

        const scatRr = _rowScatRr[k];
        const scatRg = _rowScatRg[k];
        const scatRb = _rowScatRb[k];
        const scatM = _rowScatM[k];
        const scatMPhase = scatM * phaseM;

        const msLift = muSun + 0.25;
        const msFactor = msBase * (0.35 + 0.65 * (msLift > 0 ? msLift : 0));

        lumR +=
          _rowIntWeightR[k] *
          sunR *
          trR *
          (shadowSoft * (scatRr * phaseR + scatMPhase) + (scatRr + scatM) * msFactor);
        lumG +=
          _rowIntWeightG[k] *
          sunG *
          trG *
          (shadowSoft * (scatRg * phaseR + scatMPhase) + (scatRg + scatM) * msFactor);
        lumB +=
          _rowIntWeightB[k] *
          sunB *
          trB *
          (shadowSoft * (scatRb * phaseR + scatMPhase) + (scatRb + scatM) * msFactor);
      }

      const outR = lumR * expScale + addFloorR;
      const outG = lumG * expScale + addFloorG;
      const outB = lumB * expScale + addFloorB;

      const idx = (rowBaseIdx + x) << 2;
      floatData[idx] = outR > 0 ? outR : 0;
      floatData[idx + 1] = outG > 0 ? outG : 0;
      floatData[idx + 2] = outB > 0 ? outB : 0;
      floatData[idx + 3] = 1.0;

      halfData[idx] = floatToHalf(outR > 0 ? outR : 0);
      halfData[idx + 1] = floatToHalf(outG > 0 ? outG : 0);
      halfData[idx + 2] = floatToHalf(outB > 0 ? outB : 0);
      halfData[idx + 3] = 0x3c00; // exact IEEE-754 half-float 1.0
    }
  }

  return { width, height, floatData, halfData };
}

function bakeEquirectFromSkyView(
  params: HillaireSkyParams,
  skyViewFloatRgba: Float32Array,
  skyWidth: number,
  skyHeight: number,
  eqWidth: number,
  eqHeight: number,
  outHalfRgba: Uint16Array,
): void {
  const sunVec = sunAnglesToDirection(params.sunElevationDeg, params.sunAzimuthDeg);
  const sx = sunVec.x;
  const sy = sunVec.y;
  const sz = sunVec.z;

  const discCosInner = Math.cos(params.sunAngularRadiusDeg * DEG_TO_RAD);
  const discCosOuter = Math.cos(params.sunAngularRadiusDeg * 2.4 * DEG_TO_RAD);
  const invDiscSpan = 1.0 / Math.max(1e-6, discCosInner - discCosOuter);
  const discPeak = params.sunDiscRadiance * params.exposure;
  const sampleRgb: [number, number, number] = [0, 0, 0];

  for (let y = 0; y < eqHeight; y++) {
    // Equirectangular v = 0 -> nadir (-PI/2), v = 1 -> zenith (+PI/2) (flipY = false)
    const eqV = (y + 0.5) / eqHeight;
    const lat = (eqV - 0.5) * Math.PI;
    const cosLat = Math.cos(lat);
    const dirY = Math.sin(lat);
    const dirYSy = dirY * sy;

    // Map linear latitude into Hillaire's non-linear Sky-View LUT v coordinate
    const skyV = 0.5 + 0.5 * (lat >= 0 ? 1 : -1) * Math.sqrt(Math.abs(lat) * TWO_OVER_PI);
    const horizonFade = dirY > -0.02 ? Math.min(1, (dirY + 0.02) * (1 / 0.06)) : 0;
    const rowBaseIdx = y * eqWidth;

    for (let x = 0; x < eqWidth; x++) {
      const u = (x + 0.5) / eqWidth;
      const dirX = cosLat * EQUIRECT_COS_PHI[x];
      const dirZ = cosLat * EQUIRECT_SIN_PHI[x];

      sampleRgbaBilinear(skyViewFloatRgba, skyWidth, skyHeight, u, skyV, true, sampleRgb);

      let r = sampleRgb[0];
      let g = sampleRgb[1];
      let b = sampleRgb[2];

      // Add smooth HDR sun/moon disc energy for realistic metallic PMREM highlights
      if (horizonFade > 0) {
        const cosSun = dirX * sx + dirYSy + dirZ * sz;
        if (cosSun > discCosOuter) {
          const tRaw = (cosSun - discCosOuter) * invDiscSpan;
          const t = tRaw >= 1 ? 1 : tRaw;
          const boost = t * t * (3.0 - 2.0 * t) * discPeak * horizonFade;
          r += params.sunColor[0] * boost;
          g += params.sunColor[1] * boost;
          b += params.sunColor[2] * boost;
        }
      }

      const idx = (rowBaseIdx + x) << 2;
      outHalfRgba[idx] = floatToHalf(r);
      outHalfRgba[idx + 1] = floatToHalf(g);
      outHalfRgba[idx + 2] = floatToHalf(b);
      outHalfRgba[idx + 3] = 0x3c00;
    }
  }
}

// ============================================================================
// PURE TSL AERIAL PERSPECTIVE FOG NODE (REPLACES HARSH `FogExp2`, ~0.08ms!)
// ============================================================================

export type AerialFogNode = ReturnType<typeof fog>;

export interface AerialFogUniforms {
  readonly skyViewTexNode: ReturnType<typeof texture>;
  readonly uSunDir: ReturnType<typeof uniform<THREE.Vector3>>;
  readonly uSunTint: ReturnType<typeof uniform<THREE.Color>>;
  readonly uFloorY: ReturnType<typeof uniform<number>>;
  readonly uDensity: ReturnType<typeof uniform<number>>;
  readonly uHeightFalloff: ReturnType<typeof uniform<number>>;
  readonly uHeightMix: ReturnType<typeof uniform<number>>;
  readonly uStartDistance: ReturnType<typeof uniform<number>>;
  readonly uMaxOpacity: ReturnType<typeof uniform<number>>;
  readonly uMieStrength: ReturnType<typeof uniform<number>>;
  readonly uMieG: ReturnType<typeof uniform<number>>;
  readonly uHorizonLift: ReturnType<typeof uniform<number>>;
  readonly uSkyExposure: ReturnType<typeof uniform<number>>;
}

export interface AerialFogController {
  /** Native `three@0.175.0` TSL fog node ready for `(scene as SceneWithFogNode).fogNode = fogNode`. */
  readonly fogNode: AerialFogNode;
  readonly uniforms: AerialFogUniforms;
  setSkyViewTexture(tex: THREE.Texture): void;
  setSunDirection(dir: THREE.Vector3 | readonly [number, number, number]): void;
  setFloorY(floorY: number): void;
  setParams(params: AerialFogParams): void;
}

export interface SceneWithFogNode extends THREE.Scene {
  fogNode?: AerialFogNode | null;
}

function toUnitVector3(
  v: THREE.Vector3 | readonly [number, number, number],
  out: THREE.Vector3 = new THREE.Vector3(),
): THREE.Vector3 {
  if (Array.isArray(v)) {
    out.set(v[0], v[1], v[2]);
  } else {
    out.copy(v as THREE.Vector3);
  }
  if (out.lengthSq() < 1e-8) out.set(0.4, 0.3, 0.85);
  return out.normalize();
}

function resolveColorInto(
  c: THREE.Color | readonly [number, number, number] | number | undefined,
  out: THREE.Color,
): THREE.Color {
  if (c === undefined) return out;
  if (typeof c === 'number') return out.setHex(c);
  if (Array.isArray(c)) return out.setRGB(c[0], c[1], c[2]);
  return out.copy(c as THREE.Color);
}

/**
 * Builds an updatable pure-TSL aerial perspective fog controller using the baked
 * `192x108` Hillaire Sky-View LUT:
 * - Samples true sky-locked horizon color along each fragment's world view ray (zero horizon clip!).
 * - Adds a subtle Henyey-Greenstein forward Mie sun lobe when looking toward the sun/moon.
 * - Clamps fog vertically via `exp(-max(0, y - floorY) * heightFalloff)` + `maxOpacity` ceiling
 *   so combat silhouettes stay razor-crisp in `180Hz ESPORTS` (`~0.08ms` GPU).
 */
export function createAerialFogController(
  skyViewTex: THREE.Texture,
  sunDir: THREE.Vector3 | readonly [number, number, number],
  floorY: number,
  params: AerialFogParams = {},
): AerialFogController {
  const skyViewTexNode = texture(skyViewTex);
  const uSunDir = uniform(toUnitVector3(sunDir, new THREE.Vector3()));
  const uSunTint = uniform(resolveColorInto(params.sunTint, new THREE.Color(1.0, 0.86, 0.68)));
  const uFloorY = uniform(Number.isFinite(floorY) ? floorY : 0.0);
  const uDensity = uniform(Math.max(0, params.density ?? 0.0024));
  const uHeightFalloff = uniform(Math.max(0, params.heightFalloff ?? 0.065));
  const uHeightMix = uniform(Math.max(0, Math.min(1, params.heightMix ?? 0.62)));
  const uStartDistance = uniform(Math.max(0, params.startDistance ?? 5.0));
  const uMaxOpacity = uniform(Math.max(0, Math.min(0.95, params.maxOpacity ?? 0.68)));
  const uMieStrength = uniform(Math.max(0, params.mieStrength ?? 0.35));
  const uMieG = uniform(Math.max(0.2, Math.min(0.92, params.mieG ?? 0.76)));
  const uHorizonLift = uniform(Math.max(-0.2, Math.min(0.35, params.horizonLift ?? 0.035)));
  const uSkyExposure = uniform(Math.max(0.05, params.skyExposure ?? 1.0));

  const fogColorNode = Fn(() => {
    const toFrag = positionWorld.sub(cameraPosition);
    const dist = max(length(toFrag), float(0.0001));
    const viewDir = toFrag.div(dist);

    // Exact Hillaire Sky-View LUT lookup along view azimuth + horizon-clamped elevation
    const u = atan(viewDir.z, viewDir.x).mul(float(INV_TWO_PI)).add(0.5);
    const elevY = clamp(max(viewDir.y, float(0.0)).add(uHorizonLift), float(-0.999), float(0.999));
    const lat = asin(elevY);
    const v = float(0.5).add(
      float(0.5).mul(sign(lat)).mul(sqrt(max(abs(lat), float(1e-6)).mul(float(TWO_OVER_PI)))),
    );
    const skyColor = skyViewTexNode.sample(vec2(u, v)).rgb.mul(uSkyExposure);

    // Subtle forward Mie sun scattering lobe (Henyey-Greenstein phase)
    const cosTheta = clamp(dot(viewDir, uSunDir), float(-1.0), float(1.0));
    const g2 = uMieG.mul(uMieG);
    const denom = max(float(1.0).add(g2).sub(uMieG.mul(2.0).mul(cosTheta)), float(0.025));
    const hgPhase = float(1.0).sub(g2).div(pow(denom, float(1.5)).mul(float(4.0 * Math.PI)));
    const sunLobe = uSunTint.mul(clamp(hgPhase, float(0.0), float(3.2)).mul(uMieStrength));

    return skyColor.add(sunLobe);
  })();

  const fogFactorNode = Fn(() => {
    const toFrag = positionWorld.sub(cameraPosition);
    const dist = length(toFrag);
    const effDist = max(dist.sub(uStartDistance), float(0.0));

    // Exponential vertical height-mist clamp hugging valleys/floors (`midnight2` gorge, `pbcup` snow)
    const heightAboveFloor = max(positionWorld.y.sub(uFloorY), float(0.0));
    const heightAtten = exp(heightAboveFloor.mul(uHeightFalloff).negate());
    const localDensity = uDensity.mul(mix(float(1.0), heightAtten, uHeightMix));

    const factor = float(1.0).sub(exp(effDist.mul(localDensity).negate()));
    return clamp(factor, float(0.0), uMaxOpacity);
  })();

  const fogNode = fog(fogColorNode, fogFactorNode);

  return {
    fogNode,
    uniforms: {
      skyViewTexNode,
      uSunDir,
      uSunTint,
      uFloorY,
      uDensity,
      uHeightFalloff,
      uHeightMix,
      uStartDistance,
      uMaxOpacity,
      uMieStrength,
      uMieG,
      uHorizonLift,
      uSkyExposure,
    },

    setSkyViewTexture(tex: THREE.Texture): void {
      skyViewTexNode.value = tex;
    },

    setSunDirection(dir: THREE.Vector3 | readonly [number, number, number]): void {
      toUnitVector3(dir, uSunDir.value);
    },

    setFloorY(nextFloorY: number): void {
      if (Number.isFinite(nextFloorY)) uFloorY.value = nextFloorY;
    },

    setParams(next: AerialFogParams): void {
      if (next.density !== undefined) uDensity.value = Math.max(0, next.density);
      if (next.heightFalloff !== undefined) uHeightFalloff.value = Math.max(0, next.heightFalloff);
      if (next.heightMix !== undefined) uHeightMix.value = Math.max(0, Math.min(1, next.heightMix));
      if (next.startDistance !== undefined) uStartDistance.value = Math.max(0, next.startDistance);
      if (next.maxOpacity !== undefined) {
        uMaxOpacity.value = Math.max(0, Math.min(0.95, next.maxOpacity));
      }
      if (next.mieStrength !== undefined) uMieStrength.value = Math.max(0, next.mieStrength);
      if (next.mieG !== undefined) uMieG.value = Math.max(0.2, Math.min(0.92, next.mieG));
      if (next.horizonLift !== undefined) {
        uHorizonLift.value = Math.max(-0.2, Math.min(0.35, next.horizonLift));
      }
      if (next.skyExposure !== undefined) uSkyExposure.value = Math.max(0.05, next.skyExposure);
      if (next.sunTint !== undefined) resolveColorInto(next.sunTint, uSunTint.value);
    },
  };
}

/**
 * Pure TSL `scene.fogNode` factory replacing harsh `THREE.FogExp2` with sky-locked
 * Hillaire horizon aerial perspective, forward Mie sun scatter, and vertical height-mist clamp.
 */
export function createAerialFogNode(
  skyViewTex: THREE.Texture,
  sunDir: THREE.Vector3 | readonly [number, number, number],
  floorY: number,
  params?: AerialFogParams,
): AerialFogNode {
  return createAerialFogController(skyViewTex, sunDir, floorY, params).fogNode;
}

// ============================================================================
// HILLAIRE ATMOSPHERIC SKY SYSTEM (ONE-SHOT LUT BAKER + HDR PMREM + AERIAL FOG)
// ============================================================================

interface PmremEquirectCapable {
  fromEquirectangular?: (tex: THREE.Texture, rt?: THREE.RenderTarget | null) => THREE.RenderTarget;
  fromEquirectangularAsync?: (
    tex: THREE.Texture,
    rt?: THREE.RenderTarget | null,
  ) => Promise<THREE.RenderTarget>;
  dispose(): void;
}

export interface PMREMRendererLike {
  hasInitialized?: () => boolean;
  _initialized?: boolean;
}

export interface HillaireBakeResult {
  readonly presetName: string;
  readonly bakeMs: number;
  readonly sunDirection: THREE.Vector3;
  readonly transmittanceTexture: THREE.DataTexture;
  readonly skyViewTexture: THREE.DataTexture;
  readonly equirectangularTexture: THREE.DataTexture;
}

function configureLutDataTexture(
  data: Uint16Array,
  width: number,
  height: number,
  wrapS: THREE.Wrapping,
  mapping?: THREE.Mapping,
): THREE.DataTexture {
  const tex = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.HalfFloatType);
  tex.colorSpace = THREE.LinearSRGBColorSpace;
  tex.flipY = false;
  tex.generateMipmaps = false;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = wrapS;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  if (mapping !== undefined) tex.mapping = mapping;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Lightweight Hillaire (2020) Atmospheric Sky LUT System for DP3-Web:
 * - Bakes Transmittance (`128x32`) + Sky-View (`192x108`) + HDR Equirectangular (`256x128`)
 *   `HalfFloatType` `THREE.DataTexture`s ONCE on map load (zero per-frame baking!).
 * - Reuses preallocated typed buffers across map switches (zero GC churn).
 * - Exposes HDR PMREM environment generation (`buildPmremEnvironment` / `Async`),
 *   sky-locked `createAerialFogNode` / controller, and a crisp TSL sky dome material.
 */
export class HillaireSkySystem {
  readonly transmittanceWidth = HILLAIRE_TRANSMITTANCE_WIDTH;
  readonly transmittanceHeight = HILLAIRE_TRANSMITTANCE_HEIGHT;
  readonly skyViewWidth = HILLAIRE_SKYVIEW_WIDTH;
  readonly skyViewHeight = HILLAIRE_SKYVIEW_HEIGHT;
  readonly equirectWidth = HILLAIRE_EQUIRECT_WIDTH;
  readonly equirectHeight = HILLAIRE_EQUIRECT_HEIGHT;

  readonly transmittanceTexture: THREE.DataTexture;
  readonly skyViewTexture: THREE.DataTexture;
  readonly equirectangularTexture: THREE.DataTexture;
  readonly sunDirection = new THREE.Vector3(0.4, 0.3, 0.85);

  private readonly transmittanceFloat: Float32Array;
  private readonly transmittanceHalf: Uint16Array;
  private readonly skyViewFloat: Float32Array;
  private readonly skyViewHalf: Uint16Array;
  private readonly equirectHalf: Uint16Array;

  private currentParams: HillaireSkyParams;
  private lastBakeMs = 0;

  private pmremGenerator: (THREE.PMREMGenerator & PmremEquirectCapable) | null = null;
  private pmremRendererRef: unknown = null;
  private pmremTarget: THREE.RenderTarget | null = null;
  private cachedFogController: AerialFogController | null = null;
  private disposed = false;

  constructor(initialMapOrParams?: string | Partial<HillaireSkyParams>) {
    this.transmittanceFloat = new Float32Array(
      this.transmittanceWidth * this.transmittanceHeight * 4,
    );
    this.transmittanceHalf = new Uint16Array(
      this.transmittanceWidth * this.transmittanceHeight * 4,
    );
    this.skyViewFloat = new Float32Array(this.skyViewWidth * this.skyViewHeight * 4);
    this.skyViewHalf = new Uint16Array(this.skyViewWidth * this.skyViewHeight * 4);
    this.equirectHalf = new Uint16Array(this.equirectWidth * this.equirectHeight * 4);

    this.transmittanceTexture = configureLutDataTexture(
      this.transmittanceHalf,
      this.transmittanceWidth,
      this.transmittanceHeight,
      THREE.ClampToEdgeWrapping,
    );
    this.skyViewTexture = configureLutDataTexture(
      this.skyViewHalf,
      this.skyViewWidth,
      this.skyViewHeight,
      THREE.RepeatWrapping,
    );
    this.equirectangularTexture = configureLutDataTexture(
      this.equirectHalf,
      this.equirectWidth,
      this.equirectHeight,
      THREE.RepeatWrapping,
      THREE.EquirectangularReflectionMapping,
    );

    if (typeof initialMapOrParams === 'string') {
      this.currentParams = getHillaireMapPreset(initialMapOrParams);
    } else {
      this.currentParams = this.mergeParams(HILLAIRE_MAP_PRESETS.default, initialMapOrParams);
    }

    this.bake(this.currentParams);
  }

  get params(): Readonly<HillaireSkyParams> {
    return this.currentParams;
  }

  get bakeDurationMs(): number {
    return this.lastBakeMs;
  }

  get pmremEnvironmentTexture(): THREE.Texture | null {
    return this.pmremTarget?.texture ?? null;
  }

  private mergeParams(
    base: HillaireSkyParams,
    overrides?: Partial<HillaireSkyParams>,
  ): HillaireSkyParams {
    const merged = cloneSkyParams(base);
    if (!overrides) return merged;
    if (overrides.name !== undefined) merged.name = overrides.name;
    if (overrides.sunElevationDeg !== undefined) merged.sunElevationDeg = overrides.sunElevationDeg;
    if (overrides.sunAzimuthDeg !== undefined) merged.sunAzimuthDeg = overrides.sunAzimuthDeg;
    if (overrides.sunColor !== undefined) {
      merged.sunColor = [overrides.sunColor[0], overrides.sunColor[1], overrides.sunColor[2]];
    }
    if (overrides.sunIntensity !== undefined) merged.sunIntensity = overrides.sunIntensity;
    if (overrides.sunAngularRadiusDeg !== undefined) {
      merged.sunAngularRadiusDeg = overrides.sunAngularRadiusDeg;
    }
    if (overrides.sunDiscRadiance !== undefined) {
      merged.sunDiscRadiance = overrides.sunDiscRadiance;
    }
    if (overrides.rayleighScale !== undefined) merged.rayleighScale = overrides.rayleighScale;
    if (overrides.mieScale !== undefined) merged.mieScale = overrides.mieScale;
    if (overrides.mieG !== undefined) merged.mieG = overrides.mieG;
    if (overrides.ozoneScale !== undefined) merged.ozoneScale = overrides.ozoneScale;
    if (overrides.multiScatterStrength !== undefined) {
      merged.multiScatterStrength = overrides.multiScatterStrength;
    }
    if (overrides.groundAlbedo !== undefined) {
      merged.groundAlbedo = [
        overrides.groundAlbedo[0],
        overrides.groundAlbedo[1],
        overrides.groundAlbedo[2],
      ];
    }
    if (overrides.nightSkyFloor !== undefined) {
      merged.nightSkyFloor = [
        overrides.nightSkyFloor[0],
        overrides.nightSkyFloor[1],
        overrides.nightSkyFloor[2],
      ];
    }
    if (overrides.exposure !== undefined) merged.exposure = overrides.exposure;
    if (overrides.fog !== undefined) {
      merged.fog = { ...merged.fog, ...overrides.fog };
    }
    return merged;
  }

  /**
   * Bakes Transmittance (`128x32`), Sky-View (`192x108`), and HDR Equirectangular (`256x128`)
   * LUTs in-place for the named DP3 map (`pbcup`, `castle1`, `midnight2`, `blitz`, etc.).
   */
  bakeForMap(mapName: string, overrides?: Partial<HillaireSkyParams>): HillaireBakeResult {
    const preset = getHillaireMapPreset(mapName);
    const merged = this.mergeParams(preset, overrides);
    return this.bake(merged);
  }

  /**
   * Bakes all atmospheric LUTs once into the preallocated `THREE.DataTexture`s and
   * updates any attached aerial fog controller uniforms without shader recompile.
   */
  bake(overrides?: Partial<HillaireSkyParams>): HillaireBakeResult {
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this.currentParams = this.mergeParams(this.currentParams, overrides);

    sunAnglesToDirection(
      this.currentParams.sunElevationDeg,
      this.currentParams.sunAzimuthDeg,
      this.sunDirection,
    );

    bakeTransmittanceLut(
      this.currentParams,
      this.transmittanceFloat,
      this.transmittanceHalf,
    );
    bakeSkyViewLut(
      this.currentParams,
      this.transmittanceFloat,
      this.transmittanceWidth,
      this.transmittanceHeight,
      this.skyViewFloat,
      this.skyViewHalf,
    );
    bakeEquirectFromSkyView(
      this.currentParams,
      this.skyViewFloat,
      this.skyViewWidth,
      this.skyViewHeight,
      this.equirectWidth,
      this.equirectHeight,
      this.equirectHalf,
    );

    this.transmittanceTexture.needsUpdate = true;
    this.skyViewTexture.needsUpdate = true;
    this.equirectangularTexture.needsUpdate = true;

    if (this.cachedFogController) {
      this.cachedFogController.setSunDirection(this.sunDirection);
      this.cachedFogController.setParams({
        ...this.currentParams.fog,
        sunTint: this.currentParams.sunColor,
      });
    }

    const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this.lastBakeMs = Math.max(0, t1 - t0);

    return {
      presetName: this.currentParams.name,
      bakeMs: this.lastBakeMs,
      sunDirection: this.sunDirection,
      transmittanceTexture: this.transmittanceTexture,
      skyViewTexture: this.skyViewTexture,
      equirectangularTexture: this.equirectangularTexture,
    };
  }

  private getOrCreatePmrem(renderer: PMREMRendererLike): THREE.PMREMGenerator & PmremEquirectCapable {
    if (this.pmremGenerator && this.pmremRendererRef === renderer) {
      return this.pmremGenerator;
    }
    this.pmremGenerator?.dispose();
    const gen = new THREE.PMREMGenerator(
      renderer as unknown as ConstructorParameters<typeof THREE.PMREMGenerator>[0],
    ) as THREE.PMREMGenerator & PmremEquirectCapable;
    this.pmremGenerator = gen;
    this.pmremRendererRef = renderer;
    return gen;
  }

  /**
   * Generates a prefiltered HDR PMREM environment texture from the baked equirectangular
   * Hillaire sky (`scene.environment = sky.buildPmremEnvironment(renderer)`).
   * Falls back cleanly to `this.equirectangularTexture` when called without an initialized renderer.
   */
  buildPmremEnvironment(renderer?: PMREMRendererLike | null): THREE.Texture {
    if (!renderer) return this.equirectangularTexture;
    if (typeof renderer.hasInitialized === 'function' && !renderer.hasInitialized()) {
      return this.equirectangularTexture;
    }
    if (renderer._initialized === false) {
      return this.equirectangularTexture;
    }

    try {
      const pmrem = this.getOrCreatePmrem(renderer);
      if (typeof pmrem.fromEquirectangular === 'function') {
        const nextTarget = pmrem.fromEquirectangular(this.equirectangularTexture);
        this.pmremTarget?.dispose();
        this.pmremTarget = nextTarget;
        return nextTarget.texture;
      }
    } catch {
      // Graceful fallback in headless or unsupported test environments
    }
    return this.equirectangularTexture;
  }

  /**
   * Async HDR PMREM builder using `PMREMGenerator.fromEquirectangularAsync` on WebGPU.
   */
  async buildPmremEnvironmentAsync(renderer?: PMREMRendererLike | null): Promise<THREE.Texture> {
    if (!renderer) return this.equirectangularTexture;
    try {
      const pmrem = this.getOrCreatePmrem(renderer);
      if (typeof pmrem.fromEquirectangularAsync === 'function') {
        const nextTarget = await pmrem.fromEquirectangularAsync(this.equirectangularTexture);
        this.pmremTarget?.dispose();
        this.pmremTarget = nextTarget;
        return nextTarget.texture;
      }
    } catch {
      // Graceful fallback
    }
    return this.buildPmremEnvironment(renderer);
  }

  /**
   * Returns a live TSL aerial fog controller bound to this system's Sky-View LUT & sun vector.
   * Subsequent `bake()` / `bakeForMap()` calls update its uniforms in place (0 recompiles!).
   */
  getOrCreateAerialFogController(
    floorY = 0,
    overrides?: AerialFogParams,
  ): AerialFogController {
    const mergedFog: AerialFogParams = {
      ...this.currentParams.fog,
      sunTint: this.currentParams.sunColor,
      ...overrides,
    };
    if (!this.cachedFogController) {
      this.cachedFogController = createAerialFogController(
        this.skyViewTexture,
        this.sunDirection,
        floorY,
        mergedFog,
      );
    } else {
      this.cachedFogController.setFloorY(floorY);
      this.cachedFogController.setSunDirection(this.sunDirection);
      this.cachedFogController.setParams(mergedFog);
    }
    return this.cachedFogController;
  }

  /**
   * Convenience wrapper returning a pure TSL `scene.fogNode` configured for this sky system.
   */
  createAerialFogNode(floorY = 0, overrides?: AerialFogParams): AerialFogNode {
    return this.getOrCreateAerialFogController(floorY, overrides).fogNode;
  }

  /**
   * Builds a lightweight TSL `MeshBasicNodeMaterial` (`BackSide`, `fog: false`, `depthWrite: false`)
   * sampling the baked `192x108` Sky-View LUT + optional analytic sun/moon disc for a seamless sky dome.
   */
  createSkyDomeMaterial(options?: {
    includeSunDisc?: boolean;
    sunDiscBoost?: number;
  }): THREE.MeshBasicNodeMaterial {
    const includeSunDisc = options?.includeSunDisc ?? true;
    const sunDiscBoost = options?.sunDiscBoost ?? 1.0;

    const skyTexNode = texture(this.skyViewTexture);
    const uSunDir = uniform(this.sunDirection);
    const uSunTint = uniform(
      new THREE.Color(
        this.currentParams.sunColor[0],
        this.currentParams.sunColor[1],
        this.currentParams.sunColor[2],
      ),
    );
    const uDiscCosInner = uniform(Math.cos(this.currentParams.sunAngularRadiusDeg * DEG_TO_RAD));
    const uDiscCosOuter = uniform(
      Math.cos(this.currentParams.sunAngularRadiusDeg * 2.4 * DEG_TO_RAD),
    );
    const uDiscScale = uniform(
      includeSunDisc ? this.currentParams.sunDiscRadiance * this.currentParams.exposure * sunDiscBoost : 0.0,
    );

    const mat = new THREE.MeshBasicNodeMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
    });

    mat.colorNode = Fn(() => {
      const dir = normalize(positionLocal);
      const u = atan(dir.z, dir.x).mul(float(INV_TWO_PI)).add(0.5);
      const lat = asin(clamp(dir.y, float(-0.9999), float(0.9999)));
      const v = float(0.5).add(
        float(0.5).mul(sign(lat)).mul(sqrt(max(abs(lat), float(1e-6)).mul(float(TWO_OVER_PI)))),
      );
      const skyRgb = skyTexNode.sample(vec2(u, v)).rgb;

      const cosSun = dot(dir, uSunDir);
      const disc = smoothstep(uDiscCosOuter, uDiscCosInner, cosSun)
        .mul(smoothstep(float(-0.02), float(0.04), dir.y))
        .mul(uDiscScale);
      return skyRgb.add(uSunTint.mul(disc));
    })();

    return mat;
  }

  /**
   * Applies the baked HDR PMREM environment and sky-locked TSL `fogNode` onto `scene`.
   * Clears legacy `scene.fog` when installing `scene.fogNode` so `FogExp2` never double-applies.
   */
  applyToScene(
    scene: THREE.Scene,
    options?: {
      renderer?: PMREMRendererLike | null;
      floorY?: number;
      fogParams?: AerialFogParams;
      setEnvironment?: boolean;
      setFog?: boolean;
    },
  ): void {
    const setEnv = options?.setEnvironment ?? true;
    const setFog = options?.setFog ?? true;

    if (setEnv) {
      scene.environment = this.buildPmremEnvironment(options?.renderer);
    }
    if (setFog) {
      scene.fog = null;
      (scene as SceneWithFogNode).fogNode = this.createAerialFogNode(
        options?.floorY ?? 0,
        options?.fogParams,
      );
    }
  }

  /**
   * Samples the baked Sky-View LUT on CPU along world-space direction `dir` using the exact
   * same Hillaire non-linear UV mapping as the GPU shader (useful for light matching & tests).
   */
  sampleSkyViewCpu(
    dir: THREE.Vector3 | readonly [number, number, number],
    out: THREE.Color = new THREE.Color(),
  ): THREE.Color {
    const d = toUnitVector3(dir, new THREE.Vector3());
    const u = Math.atan2(d.z, d.x) * INV_TWO_PI + 0.5;
    const lat = Math.asin(Math.max(-1, Math.min(1, d.y)));
    const v = 0.5 + 0.5 * (lat >= 0 ? 1 : -1) * Math.sqrt(Math.abs(lat) * TWO_OVER_PI);
    const rgb: [number, number, number] = [0, 0, 0];
    sampleRgbaBilinear(this.skyViewFloat, this.skyViewWidth, this.skyViewHeight, u, v, true, rgb);
    return out.setRGB(rgb[0], rgb[1], rgb[2]);
  }

  /**
   * Releases all GPU textures, PMREM render targets, and generator pipelines cleanly.
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.transmittanceTexture.dispose();
    this.skyViewTexture.dispose();
    this.equirectangularTexture.dispose();
    this.pmremTarget?.dispose();
    this.pmremTarget = null;
    this.pmremGenerator?.dispose();
    this.pmremGenerator = null;
    this.pmremRendererRef = null;
  }
}
