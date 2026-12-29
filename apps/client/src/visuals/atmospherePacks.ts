import * as THREE from 'three/webgpu';
import { LOOK_PACKS, type MapLookPack, type SkyDomePalette } from './lookPacks.js';
import {
  DEFAULT_CDL_GRADE,
  type CdlGradeParams,
  type ColorGradeUniforms,
  type QualityPreset,
  type RgbTuple,
  updateColorGradeUniforms,
} from './colorGrading.js';

// ============================================================================
// Atmosphere / Time-of-Day Presets & Weather Mode Constants
// ============================================================================

export type AtmospherePresetId = 'default' | 'noon' | 'dusk' | 'night';

export const ATMOSPHERE_PRESET_IDS = ['default', 'noon', 'dusk', 'night'] as const;

export type WeatherModeId = 'off' | 'snow' | 'rain';

export const WEATHER_MODE_IDS = ['off', 'snow', 'rain'] as const;

/** Strict competitive visibility floor for Night Floodlights (prevents pitch-black bunkers!). */
export const MIN_NIGHT_HEMI_INTENSITY = 0.95;
export const MIN_NIGHT_SUN_INTENSITY = 1.75;
export const MIN_NIGHT_FILL_INTENSITY = 0.65;

/** Camera-centered weather wrapping volume side length in meters (`[cam - 14, cam + 14]`). */
export const WEATHER_BOX_SIZE = 28;

/** Fixed preallocated snow flake count (`480` diamond quads = `1,920` verts, `960` tris, `1` draw call via `THREE.Mesh`, 0 GC). */
export const SNOW_PARTICLE_COUNT = 480;
const SNOW_VERTICES_PER_FLAKE = 4;
const SNOW_VERTEX_COUNT = SNOW_PARTICLE_COUNT * SNOW_VERTICES_PER_FLAKE;
const SNOW_INDICES_PER_FLAKE = 6;
const SNOW_INDEX_COUNT = SNOW_PARTICLE_COUNT * SNOW_INDICES_PER_FLAKE;

/** Inner wrap span for snowflake centers (`[cam - 13.85, cam + 13.85]`) so all diamond tips stay strictly inside `[cam - 14, cam + 14]`. */
const SNOW_INNER_BOX = WEATHER_BOX_SIZE - 0.3;
const SNOW_INNER_HALF = SNOW_INNER_BOX * 0.5;

/** Fixed preallocated rain streak segment count (`840` vertices, `1` draw call via `THREE.LineSegments`, 0 GC). */
export const RAIN_SEGMENT_COUNT = 420;
const RAIN_VERTEX_COUNT = RAIN_SEGMENT_COUNT * 2;

/** Maximum per-frame delta-time step (seconds) preventing spiral spikes on tab-switch. */
const MAX_WEATHER_DT_SEC = 0.1;

/** Inner wrap span for raindrop centers so both head & slanted tail stay strictly inside `[cam - 14, cam + 14]`. */
const RAIN_INNER_BOX = WEATHER_BOX_SIZE - 1.6;
const RAIN_INNER_HALF = RAIN_INNER_BOX * 0.5;

export interface AtmospherePresetMetadata {
  id: AtmospherePresetId;
  label: string;
  shortLabel: string;
  subtitle: string;
  accentHex: string;
}

export const ATMOSPHERE_PRESET_METADATA: Readonly<
  Record<AtmospherePresetId, AtmospherePresetMetadata>
> = Object.freeze({
  default: Object.freeze({
    id: 'default',
    label: 'Map Default',
    shortLabel: 'Default',
    subtitle: 'Authentic per-map Look Pack lighting, sky, fog, and grade',
    accentHex: '#7cc4ff',
  }),
  noon: Object.freeze({
    id: 'noon',
    label: 'High Noon',
    shortLabel: 'Noon',
    subtitle: 'Crisp azure tournament daylight with capped highlights',
    accentHex: '#5cb8ff',
  }),
  dusk: Object.freeze({
    id: 'dusk',
    label: 'Golden Dusk',
    shortLabel: 'Dusk',
    subtitle: 'Amber-magenta sunset warmth balanced with cool violet shadow fill',
    accentHex: '#ffaa64',
  }),
  night: Object.freeze({
    id: 'night',
    label: 'Night Stadium',
    shortLabel: 'Night',
    subtitle: 'Starry indigo sky with competitive-floor overhead stadium floodlights',
    accentHex: '#9ec4ff',
  }),
});

export interface WeatherModeMetadata {
  id: WeatherModeId;
  label: string;
  shortLabel: string;
  subtitle: string;
}

export const WEATHER_MODE_METADATA: Readonly<Record<WeatherModeId, WeatherModeMetadata>> =
  Object.freeze({
    off: Object.freeze({
      id: 'off',
      label: 'Clear',
      shortLabel: 'Off',
      subtitle: 'No weather particles (0 draw calls, 0 CPU cost)',
    }),
    snow: Object.freeze({
      id: 'snow',
      label: 'Snowfall',
      shortLabel: 'Snow',
      subtitle: 'Crisp swirling snowfall in a 28m camera-locked volume (1 draw call)',
    }),
    rain: Object.freeze({
      id: 'rain',
      label: 'Rainfall',
      shortLabel: 'Rain',
      subtitle: 'Slanted silver-blue rain streaks in a 28m camera-locked volume (1 draw call)',
    }),
  });

export function isAtmospherePresetId(value: unknown): value is AtmospherePresetId {
  return value === 'default' || value === 'noon' || value === 'dusk' || value === 'night';
}

export function isWeatherModeId(value: unknown): value is WeatherModeId {
  return value === 'off' || value === 'snow' || value === 'rain';
}

// ============================================================================
// Pure Atmosphere Override Data & Scene Application (0 Shader Recompiles!)
// ============================================================================

export interface AtmosphereOverride {
  preset: AtmospherePresetId;
  isDefault: boolean;
  sunColor: number;
  sunIntensity: number;
  sunDirection: RgbTuple;
  hemiSkyColor: number;
  hemiGroundColor: number;
  hemiIntensity: number;
  fillColor: number;
  fillIntensity: number;
  fillDirection: RgbTuple;
  viewmodelLightColor: number;
  viewmodelLightIntensity: number;
  fogColor: number;
  fogDensity: number;
  clearColor: number;
  exposure: number;
  skyGain: number;
  skyCubeEnvIntensity: number;
  skyCubeBackgroundIntensity: number;
  skyDome: SkyDomePalette;
  cdl: CdlGradeParams;
}

export interface AtmosphereSceneLights {
  sunLight?: THREE.DirectionalLight | null;
  hemiLight?: THREE.HemisphereLight | null;
  fillLight?: THREE.DirectionalLight | null;
  viewmodelLight?: THREE.PointLight | null;
}

export interface UniformLike<T> {
  value: T;
}

export interface AtmosphereSkyUniforms {
  zenithColor?: UniformLike<THREE.Color> | null;
  upperColor?: UniformLike<THREE.Color> | null;
  midColor?: UniformLike<THREE.Color> | null;
  horizonColor?: UniformLike<THREE.Color> | null;
  groundColor?: UniformLike<THREE.Color> | null;
  sunColor?: UniformLike<THREE.Color> | null;
  sunTint?: UniformLike<THREE.Color> | null;
  sunDirection?: UniformLike<THREE.Vector3> | null;
  skyGain?: UniformLike<number> | null;
  starIntensity?: UniformLike<number> | null;
}

export interface ApplyAtmosphereOptions {
  renderer?: Pick<THREE.WebGPURenderer, 'setClearColor' | 'toneMappingExposure'> | null;
  arenaCenter?: { x: number; y: number; z: number } | null;
  sunDistance?: number;
  fillDistance?: number;
  updateLightPositions?: boolean;
  colorGradeUniforms?: ColorGradeUniforms;
}

function cloneSkyDomePalette(src: SkyDomePalette): SkyDomePalette {
  return {
    zenith: src.zenith,
    upper: src.upper,
    mid: src.mid,
    horizon: src.horizon,
    lowHorizon: src.lowHorizon,
    groundHaze: src.groundHaze,
    nadir: src.nadir,
    hazeGlowColor: src.hazeGlowColor,
    hazeGlowAlpha: src.hazeGlowAlpha,
    celestialPos: [src.celestialPos[0], src.celestialPos[1]],
    celestialRadiusPx: src.celestialRadiusPx,
    celestialCoreColor: src.celestialCoreColor,
    celestialMidColor: src.celestialMidColor,
    celestialCoronaColor: src.celestialCoronaColor,
    cirrusTint: src.cirrusTint,
    starIntensity: src.starIntensity,
    ...(src.stadiumFloodGlows !== undefined ? { stadiumFloodGlows: src.stadiumFloodGlows } : {}),
  };
}

function cloneCdlGrade(src: CdlGradeParams): CdlGradeParams {
  return {
    slope: [src.slope[0], src.slope[1], src.slope[2]],
    offset: [src.offset[0], src.offset[1], src.offset[2]],
    power: [src.power[0], src.power[1], src.power[2]],
    saturation: src.saturation,
    vibrance: src.vibrance,
    agxExposureScale: src.agxExposureScale,
  };
}

function normalizeTuple(v: RgbTuple): RgbTuple {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len <= 1e-6) return [0.56, 0.72, 0.41];
  return [v[0] / len, v[1] / len, v[2] / len];
}

const NON_DEFAULT_ATMOSPHERE_PRESETS: Readonly<
  Record<Exclude<AtmospherePresetId, 'default'>, Omit<AtmosphereOverride, 'preset' | 'isDefault'>>
> = Object.freeze({
  noon: {
    sunColor: 0xfff7ea,
    sunIntensity: 2.32,
    sunDirection: normalizeTuple([0.36, 0.89, 0.28]),
    hemiSkyColor: 0xaad4ff,
    hemiGroundColor: 0x5c6674,
    hemiIntensity: 1.12,
    fillColor: 0x8ec0f2,
    fillIntensity: 0.72,
    fillDirection: normalizeTuple([-0.52, 0.56, -0.64]),
    viewmodelLightColor: 0xf4f8ff,
    viewmodelLightIntensity: 2.15,
    fogColor: 0x8db7dc,
    fogDensity: 0.0014,
    clearColor: 0x4b87c6,
    exposure: 1.0,
    skyGain: 1.18,
    skyCubeEnvIntensity: 0.96,
    skyCubeBackgroundIntensity: 1.04,
    skyDome: {
      zenith: '#1452a8',
      upper: '#2f7ed8',
      mid: '#76b6ef',
      horizon: '#c8e4fb',
      lowHorizon: '#e1f0fc',
      groundHaze: '#7c96b0',
      nadir: '#2c3d52',
      hazeGlowColor: '220, 238, 255',
      hazeGlowAlpha: 0.2,
      celestialPos: [0.35, 0.22],
      celestialRadiusPx: 132,
      celestialCoreColor: 'rgba(255, 253, 244, 1.0)',
      celestialMidColor: 'rgba(255, 244, 212, 0.86)',
      celestialCoronaColor: 'rgba(218, 236, 255, 0.30)',
      cirrusTint: 'rgba(248, 252, 255, 0.14)',
      starIntensity: 0.0,
      stadiumFloodGlows: false,
    },
    cdl: {
      slope: [0.99, 1.0, 1.01],
      offset: [-0.002, -0.001, 0.0],
      power: [1.2, 1.2, 1.2],
      saturation: 1.18,
      vibrance: 0.08,
      agxExposureScale: 0.91,
    },
  },

  dusk: {
    sunColor: 0xffb778,
    sunIntensity: 2.16,
    sunDirection: normalizeTuple([0.76, 0.42, 0.49]),
    hemiSkyColor: 0x9aa4e8,
    hemiGroundColor: 0x4b3f4d,
    hemiIntensity: 1.08,
    fillColor: 0x7c84d6,
    fillIntensity: 0.74,
    fillDirection: normalizeTuple([-0.72, 0.44, -0.53]),
    viewmodelLightColor: 0xffe4cc,
    viewmodelLightIntensity: 2.4,
    fogColor: 0x47384d,
    fogDensity: 0.0022,
    clearColor: 0x241d34,
    exposure: 1.05,
    skyGain: 1.22,
    skyCubeEnvIntensity: 0.88,
    skyCubeBackgroundIntensity: 0.95,
    skyDome: {
      zenith: '#161b42',
      upper: '#3b2b63',
      mid: '#8e4a68',
      horizon: '#e87e4b',
      lowHorizon: '#ffc072',
      groundHaze: '#544354',
      nadir: '#191624',
      hazeGlowColor: '255, 174, 126',
      hazeGlowAlpha: 0.28,
      celestialPos: [0.22, 0.46],
      celestialRadiusPx: 162,
      celestialCoreColor: 'rgba(255, 244, 218, 1.0)',
      celestialMidColor: 'rgba(255, 194, 130, 0.88)',
      celestialCoronaColor: 'rgba(228, 110, 118, 0.36)',
      cirrusTint: 'rgba(255, 196, 178, 0.12)',
      starIntensity: 0.14,
      stadiumFloodGlows: false,
    },
    cdl: {
      slope: [1.04, 1.01, 1.0],
      offset: [0.001, 0.0, 0.003],
      power: [1.2, 1.21, 1.2],
      saturation: 1.2,
      vibrance: 0.09,
      agxExposureScale: 0.94,
    },
  },

  night: {
    sunColor: 0xdcebff,
    sunIntensity: Math.max(MIN_NIGHT_SUN_INTENSITY, 2.02),
    sunDirection: normalizeTuple([0.34, 0.86, 0.38]),
    hemiSkyColor: 0x7fa6e0,
    hemiGroundColor: 0x424c5f,
    hemiIntensity: Math.max(MIN_NIGHT_HEMI_INTENSITY, 1.14),
    fillColor: 0x9ab8e8,
    fillIntensity: Math.max(MIN_NIGHT_FILL_INTENSITY, 0.78),
    fillDirection: normalizeTuple([-0.66, 0.48, -0.58]),
    viewmodelLightColor: 0xdcebff,
    viewmodelLightIntensity: 2.65,
    fogColor: 0x18253a,
    fogDensity: 0.0024,
    clearColor: 0x0d1626,
    exposure: 1.12,
    skyGain: 1.48,
    skyCubeEnvIntensity: 0.94,
    skyCubeBackgroundIntensity: 0.92,
    skyDome: {
      zenith: '#050b1c',
      upper: '#0c1938',
      mid: '#1b2f58',
      horizon: '#3c547d',
      lowHorizon: '#637a9c',
      groundHaze: '#243147',
      nadir: '#0b101c',
      hazeGlowColor: '176, 210, 255',
      hazeGlowAlpha: 0.22,
      celestialPos: [0.64, 0.3],
      celestialRadiusPx: 118,
      celestialCoreColor: 'rgba(238, 248, 255, 1.0)',
      celestialMidColor: 'rgba(176, 214, 255, 0.68)',
      celestialCoronaColor: 'rgba(114, 168, 245, 0.26)',
      cirrusTint: 'rgba(182, 210, 248, 0.09)',
      starIntensity: 0.62,
      stadiumFloodGlows: true,
    },
    cdl: {
      slope: [1.0, 1.02, 1.06],
      offset: [0.006, 0.007, 0.01],
      power: [1.16, 1.15, 1.14],
      saturation: 1.21,
      vibrance: 0.11,
      agxExposureScale: 0.95,
    },
  },
});

/**
 * Pure atmosphere recipe resolver:
 * - `'default'` returns a freshly cloned copy of the map's authentic Look Pack lighting,
 *   `SkyDomePalette`, fog, clearColor, exposure, and `CdlGradeParams` untouched.
 * - `'noon' | 'dusk' | 'night'` returns a freshly cloned competitive-safe lighting/sky/fog/CDL override.
 */
export function getAtmosphereOverride(
  preset: AtmospherePresetId,
  baseSkyPalette?: SkyDomePalette,
  baseCdlGrade?: CdlGradeParams,
  baseLookPack?: MapLookPack,
): AtmosphereOverride {
  const safePreset: AtmospherePresetId = isAtmospherePresetId(preset) ? preset : 'default';

  if (safePreset === 'default') {
    const pack = baseLookPack ?? LOOK_PACKS.default;
    const sky = cloneSkyDomePalette(baseSkyPalette ?? pack.skyDome);
    const cdl = cloneCdlGrade(baseCdlGrade ?? pack.cdl ?? DEFAULT_CDL_GRADE);
    return {
      preset: 'default',
      isDefault: true,
      sunColor: pack.sunColor,
      sunIntensity: pack.sunIntensity,
      sunDirection: normalizeTuple(pack.sunDirectionBias),
      hemiSkyColor: pack.hemiSkyColor,
      hemiGroundColor: pack.hemiGroundColor,
      hemiIntensity: pack.hemiIntensity,
      fillColor: pack.fillColor,
      fillIntensity: pack.fillIntensity,
      fillDirection: normalizeTuple(pack.fillDirection),
      viewmodelLightColor: pack.viewmodelLightColor,
      viewmodelLightIntensity: pack.viewmodelLightIntensity,
      fogColor: pack.fogColor,
      fogDensity: pack.fogDensity,
      clearColor: pack.clearColor,
      exposure: pack.exposure,
      skyGain: pack.id === 'blitz' ? 1.55 : pack.id === 'midnight2' ? 1.4 : 1.15,
      skyCubeEnvIntensity: pack.skyCubeEnvIntensity,
      skyCubeBackgroundIntensity: pack.skyCubeBackgroundIntensity,
      skyDome: sky,
      cdl,
    };
  }

  const recipe = NON_DEFAULT_ATMOSPHERE_PRESETS[safePreset];
  return {
    preset: safePreset,
    isDefault: false,
    sunColor: recipe.sunColor,
    sunIntensity: recipe.sunIntensity,
    sunDirection: [recipe.sunDirection[0], recipe.sunDirection[1], recipe.sunDirection[2]],
    hemiSkyColor: recipe.hemiSkyColor,
    hemiGroundColor: recipe.hemiGroundColor,
    hemiIntensity: recipe.hemiIntensity,
    fillColor: recipe.fillColor,
    fillIntensity: recipe.fillIntensity,
    fillDirection: [recipe.fillDirection[0], recipe.fillDirection[1], recipe.fillDirection[2]],
    viewmodelLightColor: recipe.viewmodelLightColor,
    viewmodelLightIntensity: recipe.viewmodelLightIntensity,
    fogColor: recipe.fogColor,
    fogDensity: recipe.fogDensity,
    clearColor: recipe.clearColor,
    exposure: recipe.exposure,
    skyGain: recipe.skyGain,
    skyCubeEnvIntensity: recipe.skyCubeEnvIntensity,
    skyCubeBackgroundIntensity: recipe.skyCubeBackgroundIntensity,
    skyDome: cloneSkyDomePalette(recipe.skyDome),
    cdl: cloneCdlGrade(recipe.cdl),
  };
}

/**
 * Applies an Atmosphere / Time-of-Day preset to scene lights, fog, optional sky uniforms,
 * live ULTRA CDL uniforms, and background clear color with strictly **0 shader recompiles**.
 */
export function applyAtmosphereToScene(
  scene: THREE.Scene | null | undefined,
  lights: AtmosphereSceneLights | null | undefined,
  fog: THREE.FogExp2 | THREE.Fog | null | undefined,
  skyUniforms: AtmosphereSkyUniforms | null | undefined,
  preset: AtmospherePresetId,
  baseLookPack?: MapLookPack,
  qualityPreset?: QualityPreset,
  options?: ApplyAtmosphereOptions,
): AtmosphereOverride {
  const override = getAtmosphereOverride(
    preset,
    baseLookPack?.skyDome,
    baseLookPack?.cdl,
    baseLookPack,
  );

  // 1. Lights (zero allocations, zero shadow-map reallocations)
  if (lights) {
    if (lights.sunLight) {
      lights.sunLight.color.setHex(override.sunColor);
      lights.sunLight.intensity = override.sunIntensity;
      if (options?.updateLightPositions || options?.arenaCenter) {
        const cx = options?.arenaCenter?.x ?? lights.sunLight.target.position.x;
        const cy = options?.arenaCenter?.y ?? lights.sunLight.target.position.y;
        const cz = options?.arenaCenter?.z ?? lights.sunLight.target.position.z;
        const dist =
          options?.sunDistance && Number.isFinite(options.sunDistance) && options.sunDistance > 1
            ? options.sunDistance
            : Math.max(
                48,
                Math.hypot(
                  lights.sunLight.position.x - cx,
                  lights.sunLight.position.y - cy,
                  lights.sunLight.position.z - cz,
                ),
              );
        lights.sunLight.position.set(
          cx + override.sunDirection[0] * dist,
          Math.max(cy + 28, cy + override.sunDirection[1] * dist),
          cz + override.sunDirection[2] * dist,
        );
      }
    }

    if (lights.hemiLight) {
      lights.hemiLight.color.setHex(override.hemiSkyColor);
      lights.hemiLight.groundColor.setHex(override.hemiGroundColor);
      lights.hemiLight.intensity = override.hemiIntensity;
    }

    if (lights.fillLight) {
      lights.fillLight.color.setHex(override.fillColor);
      lights.fillLight.intensity = override.fillIntensity;
      if (options?.updateLightPositions || options?.arenaCenter) {
        const cx = options?.arenaCenter?.x ?? 0;
        const cy = options?.arenaCenter?.y ?? 0;
        const cz = options?.arenaCenter?.z ?? 0;
        const dist =
          options?.fillDistance && Number.isFinite(options.fillDistance) && options.fillDistance > 1
            ? options.fillDistance
            : 56;
        lights.fillLight.position.set(
          cx + override.fillDirection[0] * dist,
          cy + Math.max(20, override.fillDirection[1] * dist),
          cz + override.fillDirection[2] * dist,
        );
      }
    }

    if (lights.viewmodelLight) {
      lights.viewmodelLight.color.setHex(override.viewmodelLightColor);
      lights.viewmodelLight.intensity = override.viewmodelLightIntensity;
    }
  }

  // 2. Exponential / linear fog color & density
  if (fog) {
    fog.color.setHex(override.fogColor);
    if ('density' in fog && typeof fog.density === 'number') {
      fog.density = override.fogDensity;
    }
  }

  // 3. Optional live sky uniform updates (safe `.value` mutations, 0 recompiles)
  if (skyUniforms) {
    if (skyUniforms.zenithColor?.value) {
      skyUniforms.zenithColor.value.set(override.skyDome.zenith);
    }
    if (skyUniforms.upperColor?.value) {
      skyUniforms.upperColor.value.set(override.skyDome.upper);
    }
    if (skyUniforms.midColor?.value) {
      skyUniforms.midColor.value.set(override.skyDome.mid);
    }
    if (skyUniforms.horizonColor?.value) {
      skyUniforms.horizonColor.value.set(override.skyDome.horizon);
    }
    if (skyUniforms.groundColor?.value) {
      skyUniforms.groundColor.value.set(override.skyDome.groundHaze);
    }
    if (skyUniforms.sunColor?.value) {
      skyUniforms.sunColor.value.setHex(override.sunColor);
    }
    if (skyUniforms.sunTint?.value) {
      skyUniforms.sunTint.value.setHex(override.sunColor);
    }
    if (skyUniforms.sunDirection?.value) {
      skyUniforms.sunDirection.value
        .set(override.sunDirection[0], override.sunDirection[1], override.sunDirection[2])
        .normalize();
    }
    if (skyUniforms.skyGain && typeof skyUniforms.skyGain.value === 'number') {
      skyUniforms.skyGain.value = override.skyGain;
    }
    if (skyUniforms.starIntensity && typeof skyUniforms.starIntensity.value === 'number') {
      skyUniforms.starIntensity.value = override.skyDome.starIntensity;
    }
  }

  // 4. Sync live ULTRA AgX-Punchy CDL grade uniforms (0 recompiles; inactive when PostProcessing is off)
  void qualityPreset;
  updateColorGradeUniforms(override.cdl, override.exposure, options?.colorGradeUniforms);

  // 5. Scene background clear color (preserve retail CubeTexture skyboxes untouched!)
  if (scene) {
    if (scene.background instanceof THREE.Color) {
      scene.background.setHex(override.clearColor);
    } else if (scene.background === null) {
      scene.background = new THREE.Color(override.clearColor);
    } else {
      scene.backgroundIntensity = override.skyCubeBackgroundIntensity;
    }
    if (scene.environment) {
      scene.environmentIntensity = override.skyCubeEnvIntensity;
    }
  }

  // 6. Optional renderer clear color & exposure sync
  if (options?.renderer) {
    options.renderer.setClearColor(override.clearColor, 1);
    options.renderer.toneMappingExposure = override.exposure;
  }

  return override;
}

// ============================================================================
// Weather Particle Math Helpers (Deterministic, Modular, NaN-Proof, 0 GC)
// ============================================================================

function createSeededRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function positiveMod(value: number, span: number): number {
  const m = ((value % span) + span) % span;
  return m >= span || !Number.isFinite(m) ? 0 : m;
}

function wrapAroundCenter(
  baseCoord: number,
  camCoord: number,
  boxSize: number,
  halfBox: number,
): number {
  const rel = positiveMod(baseCoord - (camCoord - halfBox), boxSize);
  return camCoord - halfBox + rel;
}

function tagWeatherObject(obj: THREE.Object3D): void {
  obj.castShadow = false;
  obj.receiveShadow = false;
  obj.frustumCulled = false;
  obj.userData.dp3NoReflection = true;
  obj.userData.dp3NoDynamicShadow = true;
  obj.userData.dp3NoReflectiveOverride = true;
}

// ============================================================================
// AtmosphereController — Opt-In Time-of-Day + Zero-Idle-Cost Snow / Rain
// ============================================================================

/**
 * Self-contained Atmosphere & Weather VFX controller for DP3-Web:
 * - Opt-in Time-of-Day presets (`default`, `noon`, `dusk`, `night`) with 0 shader recompiles.
 * - Opt-in Weather modes (`off`, `snow`, `rain`):
 *   - `'off'`: strictly `0` draw calls and `0` CPU update cost (`weatherGroup.visible = false`).
 *   - `'snow'`: `1` draw call (`480` preallocated 3D fluttering diamond flakes = `1,920` verts / `960` tris
 *     on a single indexed `THREE.Mesh`, `DynamicDrawUsage`, 0 GC — crisp on WebGPU where `point-list` clamps to 1px!).
 *   - `'rain'`: `1` draw call (`420` preallocated `THREE.LineSegments` = `840` verts, `DynamicDrawUsage`, 0 GC).
 * - WebGPU + WebGL2 safe: zero `InstancedMesh`, zero custom TSL `If`, all nodes tagged `dp3NoReflection`,
 *   `dp3NoDynamicShadow`, and `dp3NoReflectiveOverride`.
 */
export class AtmosphereController {
  readonly root: THREE.Group;
  readonly weatherGroup: THREE.Group;
  readonly snowMesh: THREE.Mesh;
  readonly rainLines: THREE.LineSegments;

  private readonly snowGeometry: THREE.BufferGeometry;
  private readonly snowMaterial: THREE.MeshBasicMaterial;
  private readonly snowPositionAttr: THREE.BufferAttribute;
  private readonly snowPositions: Float32Array;
  private readonly snowBaseX: Float32Array;
  private readonly snowBaseY: Float32Array;
  private readonly snowBaseZ: Float32Array;
  private readonly snowFallSpeed: Float32Array;
  private readonly snowSwirlAmp: Float32Array;
  private readonly snowSwirlFreq: Float32Array;
  private readonly snowSwirlPhase: Float32Array;
  private readonly snowHalfSize: Float32Array;
  private readonly snowYawPhase: Float32Array;
  private readonly snowYawRate: Float32Array;
  private readonly snowPitchPhase: Float32Array;
  private readonly snowPitchRate: Float32Array;
  private readonly snowBaseTilt: Float32Array;

  private readonly rainGeometry: THREE.BufferGeometry;
  private readonly rainMaterial: THREE.LineBasicMaterial;
  private readonly rainPositionAttr: THREE.BufferAttribute;
  private readonly rainPositions: Float32Array;
  private readonly rainBaseX: Float32Array;
  private readonly rainBaseY: Float32Array;
  private readonly rainBaseZ: Float32Array;
  private readonly rainFallSpeed: Float32Array;
  private readonly rainWindX: Float32Array;
  private readonly rainWindZ: Float32Array;
  private readonly rainHalfDx: Float32Array;
  private readonly rainHalfDy: Float32Array;
  private readonly rainHalfDz: Float32Array;

  private preset: AtmospherePresetId = 'default';
  private weather: WeatherModeId = 'off';
  private snowElapsedSec = 0;
  private lastCamX = 0;
  private lastCamY = 0;
  private lastCamZ = 0;
  private disposed = false;

  constructor(parent?: THREE.Object3D) {
    this.root = new THREE.Group();
    this.root.name = 'dp3_atmosphere_root';
    tagWeatherObject(this.root);

    this.weatherGroup = new THREE.Group();
    this.weatherGroup.name = 'dp3_atmosphere_weather_group';
    this.weatherGroup.visible = false;
    tagWeatherObject(this.weatherGroup);
    this.root.add(this.weatherGroup);

    // ------------------------------------------------------------------
    // 1. Preallocated Snow Diamond Mesh (`480` flakes = `1,920` verts / `960` tris, 1 draw call)
    // ------------------------------------------------------------------
    const snowRng = createSeededRng(0x534e4f57); // 'SNOW'
    this.snowPositions = new Float32Array(SNOW_VERTEX_COUNT * 3);
    this.snowBaseX = new Float32Array(SNOW_PARTICLE_COUNT);
    this.snowBaseY = new Float32Array(SNOW_PARTICLE_COUNT);
    this.snowBaseZ = new Float32Array(SNOW_PARTICLE_COUNT);
    this.snowFallSpeed = new Float32Array(SNOW_PARTICLE_COUNT);
    this.snowSwirlAmp = new Float32Array(SNOW_PARTICLE_COUNT);
    this.snowSwirlFreq = new Float32Array(SNOW_PARTICLE_COUNT);
    this.snowSwirlPhase = new Float32Array(SNOW_PARTICLE_COUNT);
    this.snowHalfSize = new Float32Array(SNOW_PARTICLE_COUNT);
    this.snowYawPhase = new Float32Array(SNOW_PARTICLE_COUNT);
    this.snowYawRate = new Float32Array(SNOW_PARTICLE_COUNT);
    this.snowPitchPhase = new Float32Array(SNOW_PARTICLE_COUNT);
    this.snowPitchRate = new Float32Array(SNOW_PARTICLE_COUNT);
    this.snowBaseTilt = new Float32Array(SNOW_PARTICLE_COUNT);

    const snowIndices = new Uint16Array(SNOW_INDEX_COUNT);

    for (let i = 0; i < SNOW_PARTICLE_COUNT; i++) {
      this.snowBaseX[i] = snowRng() * SNOW_INNER_BOX;
      this.snowBaseY[i] = snowRng() * SNOW_INNER_BOX;
      this.snowBaseZ[i] = snowRng() * SNOW_INNER_BOX;
      this.snowFallSpeed[i] = 1.45 + snowRng() * 1.35;
      this.snowSwirlAmp[i] = 0.24 + snowRng() * 0.44;
      this.snowSwirlFreq[i] = 0.75 + snowRng() * 1.15;
      this.snowSwirlPhase[i] = snowRng() * Math.PI * 2;
      this.snowHalfSize[i] = 0.045 + snowRng() * 0.03; // 9–15cm soft snow crystal diamonds
      this.snowYawPhase[i] = snowRng() * Math.PI * 2;
      this.snowYawRate[i] = (snowRng() > 0.5 ? 1 : -1) * (0.7 + snowRng() * 1.1);
      this.snowPitchPhase[i] = snowRng() * Math.PI * 2;
      this.snowPitchRate[i] = 0.8 + snowRng() * 1.0;
      this.snowBaseTilt[i] = 0.35 + snowRng() * 0.85;

      const vBase = i * SNOW_VERTICES_PER_FLAKE;
      const iBase = i * SNOW_INDICES_PER_FLAKE;
      snowIndices[iBase] = vBase;
      snowIndices[iBase + 1] = vBase + 1;
      snowIndices[iBase + 2] = vBase + 2;
      snowIndices[iBase + 3] = vBase;
      snowIndices[iBase + 4] = vBase + 2;
      snowIndices[iBase + 5] = vBase + 3;
    }

    this.snowGeometry = new THREE.BufferGeometry();
    this.snowPositionAttr = new THREE.BufferAttribute(this.snowPositions, 3);
    this.snowPositionAttr.setUsage(THREE.DynamicDrawUsage);
    this.snowGeometry.setAttribute('position', this.snowPositionAttr);
    this.snowGeometry.setIndex(new THREE.BufferAttribute(snowIndices, 1));

    this.snowMaterial = new THREE.MeshBasicMaterial({
      color: 0xeef7ff,
      transparent: true,
      opacity: 0.78,
      depthWrite: false,
      side: THREE.DoubleSide,
      fog: false,
    });

    this.snowMesh = new THREE.Mesh(this.snowGeometry, this.snowMaterial);
    this.snowMesh.name = 'dp3_weather_snow_mesh';
    this.snowMesh.visible = false;
    this.snowMesh.renderOrder = 22;
    tagWeatherObject(this.snowMesh);
    this.weatherGroup.add(this.snowMesh);

    // ------------------------------------------------------------------
    // 2. Preallocated Rain Buffer (`420` streaks = `840` vertices, 1 draw call)
    // ------------------------------------------------------------------
    const rainRng = createSeededRng(0x5241494e); // 'RAIN'
    this.rainPositions = new Float32Array(RAIN_VERTEX_COUNT * 3);
    this.rainBaseX = new Float32Array(RAIN_SEGMENT_COUNT);
    this.rainBaseY = new Float32Array(RAIN_SEGMENT_COUNT);
    this.rainBaseZ = new Float32Array(RAIN_SEGMENT_COUNT);
    this.rainFallSpeed = new Float32Array(RAIN_SEGMENT_COUNT);
    this.rainWindX = new Float32Array(RAIN_SEGMENT_COUNT);
    this.rainWindZ = new Float32Array(RAIN_SEGMENT_COUNT);
    this.rainHalfDx = new Float32Array(RAIN_SEGMENT_COUNT);
    this.rainHalfDy = new Float32Array(RAIN_SEGMENT_COUNT);
    this.rainHalfDz = new Float32Array(RAIN_SEGMENT_COUNT);

    for (let i = 0; i < RAIN_SEGMENT_COUNT; i++) {
      this.rainBaseX[i] = rainRng() * RAIN_INNER_BOX;
      this.rainBaseY[i] = rainRng() * RAIN_INNER_BOX;
      this.rainBaseZ[i] = rainRng() * RAIN_INNER_BOX;
      const fall = 18.0 + rainRng() * 8.0;
      const wx = 1.8 + rainRng() * 0.9;
      const wz = 0.75 + rainRng() * 0.55;
      const streakSec = 0.026 + rainRng() * 0.01; // ~0.50m..0.85m crisp streaks
      this.rainFallSpeed[i] = fall;
      this.rainWindX[i] = wx;
      this.rainWindZ[i] = wz;
      // Half-streak vector pointing from drop center toward lower/downwind head
      this.rainHalfDx[i] = wx * streakSec * 0.5;
      this.rainHalfDy[i] = Math.min(0.65, fall * streakSec * 0.5);
      this.rainHalfDz[i] = wz * streakSec * 0.5;
    }

    this.rainGeometry = new THREE.BufferGeometry();
    this.rainPositionAttr = new THREE.BufferAttribute(this.rainPositions, 3);
    this.rainPositionAttr.setUsage(THREE.DynamicDrawUsage);
    this.rainGeometry.setAttribute('position', this.rainPositionAttr);

    this.rainMaterial = new THREE.LineBasicMaterial({
      color: 0xc6deff,
      transparent: true,
      opacity: 0.34,
      depthWrite: false,
      fog: false,
    });

    this.rainLines = new THREE.LineSegments(this.rainGeometry, this.rainMaterial);
    this.rainLines.name = 'dp3_weather_rain_lines';
    this.rainLines.visible = false;
    this.rainLines.renderOrder = 22;
    tagWeatherObject(this.rainLines);
    this.weatherGroup.add(this.rainLines);

    // Seed initial finite positions around origin so buffers never contain degenerate zeros
    this.writeSnowPositions(0, 0, 0, 0);
    this.writeRainPositions(0, 0, 0, 0);

    if (parent) {
      parent.add(this.root);
    }
  }

  setAtmosphere(preset: AtmospherePresetId): AtmospherePresetId {
    this.preset = isAtmospherePresetId(preset) ? preset : 'default';
    return this.preset;
  }

  getAtmosphere(): AtmospherePresetId {
    return this.preset;
  }

  setWeather(mode: WeatherModeId): WeatherModeId {
    const next: WeatherModeId = isWeatherModeId(mode) ? mode : 'off';
    if (this.disposed) {
      this.weather = 'off';
      return 'off';
    }
    this.weather = next;
    const isSnow = next === 'snow';
    const isRain = next === 'rain';
    this.snowMesh.visible = isSnow;
    this.rainLines.visible = isRain;
    this.weatherGroup.visible = isSnow || isRain;

    if (isSnow) {
      this.writeSnowPositions(this.lastCamX, this.lastCamY, this.lastCamZ, 0);
    } else if (isRain) {
      this.writeRainPositions(this.lastCamX, this.lastCamY, this.lastCamZ, 0);
    }

    return this.weather;
  }

  getWeather(): WeatherModeId {
    return this.weather;
  }

  getOverride(
    baseSky?: SkyDomePalette,
    baseCdl?: CdlGradeParams,
    baseLookPack?: MapLookPack,
  ): AtmosphereOverride {
    return getAtmosphereOverride(this.preset, baseSky, baseCdl, baseLookPack);
  }

  applyToScene(
    scene: THREE.Scene | null | undefined,
    lights: AtmosphereSceneLights | null | undefined,
    fog: THREE.FogExp2 | THREE.Fog | null | undefined,
    skyUniforms?: AtmosphereSkyUniforms | null,
    baseLookPack?: MapLookPack,
    qualityPreset?: QualityPreset,
    options?: ApplyAtmosphereOptions,
  ): AtmosphereOverride {
    return applyAtmosphereToScene(
      scene,
      lights,
      fog,
      skyUniforms,
      this.preset,
      baseLookPack,
      qualityPreset,
      options,
    );
  }

  /**
   * Advances active weather particles around `cameraPosThree` in-place with zero allocations.
   * Strictly `0` CPU work & `0` GPU buffer uploads when `weather === 'off'`.
   */
  update(
    cameraPosThree: { x: number; y: number; z: number } | null | undefined,
    dtSec: number,
  ): void {
    if (this.disposed || this.weather === 'off') return;

    const cx =
      cameraPosThree && Number.isFinite(cameraPosThree.x) ? cameraPosThree.x : this.lastCamX;
    const cy =
      cameraPosThree && Number.isFinite(cameraPosThree.y) ? cameraPosThree.y : this.lastCamY;
    const cz =
      cameraPosThree && Number.isFinite(cameraPosThree.z) ? cameraPosThree.z : this.lastCamZ;
    this.lastCamX = cx;
    this.lastCamY = cy;
    this.lastCamZ = cz;

    const dt =
      Number.isFinite(dtSec) && dtSec > 0 ? Math.min(dtSec, MAX_WEATHER_DT_SEC) : 0;

    if (this.weather === 'snow') {
      this.writeSnowPositions(cx, cy, cz, dt);
    } else if (this.weather === 'rain') {
      this.writeRainPositions(cx, cy, cz, dt);
    }
  }

  private writeSnowPositions(cx: number, cy: number, cz: number, dt: number): void {
    if (dt > 0) {
      // Keep elapsed time bounded so sin/cos precision stays razor-sharp over multi-hour sessions
      this.snowElapsedSec = (this.snowElapsedSec + dt) % 3600;
    }
    const t = this.snowElapsedSec;
    const out = this.snowPositions;

    for (let i = 0; i < SNOW_PARTICLE_COUNT; i++) {
      let bx = this.snowBaseX[i];
      let by = this.snowBaseY[i];
      let bz = this.snowBaseZ[i];

      if (dt > 0) {
        const phase = t * this.snowSwirlFreq[i] + this.snowSwirlPhase[i];
        const amp = this.snowSwirlAmp[i];
        bx = positiveMod(bx + Math.cos(phase) * amp * dt, SNOW_INNER_BOX);
        by = positiveMod(by - this.snowFallSpeed[i] * dt, SNOW_INNER_BOX);
        bz = positiveMod(bz + Math.sin(phase * 0.87) * amp * dt, SNOW_INNER_BOX);
        this.snowBaseX[i] = bx;
        this.snowBaseY[i] = by;
        this.snowBaseZ[i] = bz;
      }

      const wx = wrapAroundCenter(bx, cx, SNOW_INNER_BOX, SNOW_INNER_HALF);
      const wy = wrapAroundCenter(by, cy, SNOW_INNER_BOX, SNOW_INNER_HALF);
      const wz = wrapAroundCenter(bz, cz, SNOW_INNER_BOX, SNOW_INNER_HALF);

      // Gentle 3D fluttering tumble orientation (orthonormal diamond axes U, V; 0 heap allocs!)
      const yaw = this.snowYawPhase[i] + t * this.snowYawRate[i];
      const pitch =
        this.snowBaseTilt[i] +
        Math.sin(this.snowPitchPhase[i] + t * this.snowPitchRate[i]) * 0.42;
      const cyaw = Math.cos(yaw);
      const syaw = Math.sin(yaw);
      const cpitch = Math.cos(pitch);
      const spitch = Math.sin(pitch);

      const r = this.snowHalfSize[i];
      const ux = cyaw * r;
      const uz = syaw * r;
      const vx = -syaw * spitch * r;
      const vy = cpitch * r;
      const vz = cyaw * spitch * r;

      const idx = i * 12;
      // v0 = center + U * r
      out[idx] = wx + ux;
      out[idx + 1] = wy;
      out[idx + 2] = wz + uz;
      // v1 = center + V * r
      out[idx + 3] = wx + vx;
      out[idx + 4] = wy + vy;
      out[idx + 5] = wz + vz;
      // v2 = center - U * r
      out[idx + 6] = wx - ux;
      out[idx + 7] = wy;
      out[idx + 8] = wz - uz;
      // v3 = center - V * r
      out[idx + 9] = wx - vx;
      out[idx + 10] = wy - vy;
      out[idx + 11] = wz - vz;
    }

    this.snowPositionAttr.needsUpdate = true;
  }

  private writeRainPositions(cx: number, cy: number, cz: number, dt: number): void {
    const out = this.rainPositions;

    for (let i = 0; i < RAIN_SEGMENT_COUNT; i++) {
      let bx = this.rainBaseX[i];
      let by = this.rainBaseY[i];
      let bz = this.rainBaseZ[i];

      if (dt > 0) {
        bx = positiveMod(bx + this.rainWindX[i] * dt, RAIN_INNER_BOX);
        by = positiveMod(by - this.rainFallSpeed[i] * dt, RAIN_INNER_BOX);
        bz = positiveMod(bz + this.rainWindZ[i] * dt, RAIN_INNER_BOX);
        this.rainBaseX[i] = bx;
        this.rainBaseY[i] = by;
        this.rainBaseZ[i] = bz;
      }

      const wx = wrapAroundCenter(bx, cx, RAIN_INNER_BOX, RAIN_INNER_HALF);
      const wy = wrapAroundCenter(by, cy, RAIN_INNER_BOX, RAIN_INNER_HALF);
      const wz = wrapAroundCenter(bz, cz, RAIN_INNER_BOX, RAIN_INNER_HALF);

      const hdx = this.rainHalfDx[i];
      const hdy = this.rainHalfDy[i];
      const hdz = this.rainHalfDz[i];

      const idx = i * 6;
      // Vertex 0: upper upwind tail
      out[idx] = wx - hdx;
      out[idx + 1] = wy + hdy;
      out[idx + 2] = wz - hdz;
      // Vertex 1: lower downwind head
      out[idx + 3] = wx + hdx;
      out[idx + 4] = wy - hdy;
      out[idx + 5] = wz + hdz;
    }

    this.rainPositionAttr.needsUpdate = true;
  }

  /** Returns active weather draw call count: `0` when `'off'` (or disposed), `1` when `'snow'` or `'rain'`. */
  getActiveDrawCallCount(): number {
    if (this.disposed || !this.weatherGroup.visible) return 0;
    return this.weather === 'snow' || this.weather === 'rain' ? 1 : 0;
  }

  /** Idempotent disposal of preallocated weather GPU buffers and materials. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.weather = 'off';
    this.weatherGroup.visible = false;
    this.snowMesh.visible = false;
    this.rainLines.visible = false;
    this.root.removeFromParent();
    this.snowGeometry.dispose();
    this.snowMaterial.dispose();
    this.rainGeometry.dispose();
    this.rainMaterial.dispose();
  }
}
