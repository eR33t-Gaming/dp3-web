import * as THREE from 'three/webgpu';
import {
  Fn,
  If,
  abs,
  cameraPosition,
  clamp,
  cos,
  dFdx,
  dFdy,
  dot,
  float,
  floor,
  fract,
  max,
  min,
  mix,
  normalWorld,
  normalize,
  positionViewDirection,
  positionWorld,
  pow,
  sin,
  smoothstep,
  sqrt,
  uniform,
  vec3,
} from 'three/tsl';
import {
  CdlGradeParams,
  DEFAULT_CDL_GRADE,
  GLOBAL_COLOR_GRADE_UNIFORMS,
  QualityPreset,
  RgbTuple,
  TslNodeInput,
  applyToneMappingForPreset,
  rec709Luminance,
  updateColorGradeUniforms,
} from './colorGrading.js';

export type LookPackId = 'pbcup' | 'blitz' | 'castle1' | 'midnight2' | 'shazam33' | 'default';

export const SIGNATURE_LOOK_PACK_IDS = [
  'pbcup',
  'blitz',
  'castle1',
  'midnight2',
  'shazam33',
] as const;

/**
 * Canonical Top-12 classic DP2 maps audited in the Wave 10 competitive lighting polish sweep.
 */
export const TOP_12_CLASSIC_MAPS = [
  'pbcup',
  'castle1',
  'blitz',
  'airtime',
  'propaint1',
  'midnight2',
  'pbcup_2fort5',
  'shazam44',
  'italy',
  'siegecastle',
  'pbcup_renoir',
  'carpathian',
] as const;

export type Top12ClassicMapId = (typeof TOP_12_CLASSIC_MAPS)[number];

export type WorldSurfaceClass =
  | 'snow'
  | 'stone'
  | 'brick'
  | 'turf'
  | 'wood'
  | 'vinyl'
  | 'metal'
  | 'water'
  | 'glass'
  | 'concrete';

export interface SkyDomePalette {
  zenith: string;
  upper: string;
  mid: string;
  horizon: string;
  lowHorizon: string;
  groundHaze: string;
  nadir: string;
  hazeGlowColor: string;
  hazeGlowAlpha: number;
  /** Normalized equirectangular position [u, v] in [0, 1] for primary sun/moon disc. */
  celestialPos: [number, number];
  celestialRadiusPx: number;
  celestialCoreColor: string;
  celestialMidColor: string;
  celestialCoronaColor: string;
  cirrusTint: string;
  /** 0 = daytime (no stars), 0..1 = twilight/night star density. */
  starIntensity: number;
  /** Optional multi-mast overhead stadium floodlight horizon glows (used on `blitz`). */
  stadiumFloodGlows?: boolean;
}

export interface SurfaceLookKnobs {
  /** Rec.709 luminance ceiling for snow albedo (`0.78` on `pbcup` so team paint pops like neon ink!). */
  snowLumaCap: number;
  /** Night-dew / dampness micro-sheen strength (`0.42` on `blitz`, `0.30` on `midnight2`). */
  wetSheen: number;
  /** Dusty sandstone mortar/crevice darkening & roughness boost (`0.46` on `castle1`). */
  dustCrevice: number;
  /** Distance-faded stochastic diamond snow micro-glint strength (`0.34` on `pbcup`). */
  glintStrength: number;
  /** Kaplanyan normal-variance Specular AA strength (`1.0` default, `1.12` on industrial steel). */
  specAAStrength: number;
  /** Extra water gloss & Fresnel sheen boost (`0.55` on `midnight2`). */
  waterReflectBias: number;
}

export interface MapLookPack {
  id: LookPackId;
  label: string;
  subtitle: string;
  // Directional key light (sun / moon / overhead stadium floodlights)
  sunColor: number;
  sunIntensity: number;
  /** Normalized fallback/biased key light direction in Three.js Y-up space. */
  sunDirectionBias: RgbTuple;
  /** Blend factor [0..1] between map's BSP `sunDir` (0) and the look pack's `sunDirectionBias` (1). */
  sunBiasWeight: number;
  // Hemisphere ambient bounce (figure-ground separation + competitive floor)
  hemiSkyColor: number;
  hemiGroundColor: number;
  hemiIntensity: number;
  // Opposite counter-fill light for crisp player & bunker readability
  fillColor: number;
  fillIntensity: number;
  fillDirection: RgbTuple;
  // Camera-local subtle marker studio light
  viewmodelLightColor: number;
  viewmodelLightIntensity: number;
  // Atmospheric fog, clear color & exposure
  fogColor: number;
  fogDensity: number;
  clearColor: number;
  exposure: number;
  // Retail skyCube IBL / background atmospheric tuning
  skyCubeEnvIntensity: number;
  skyCubeBackgroundIntensity: number;
  // Procedural sky dome fallback recipe
  skyDome: SkyDomePalette;
  // Per-map AgX-Punchy CDL + vibrance grade (ULTRA lane)
  cdl: CdlGradeParams;
  // Live world-material TSL shader knobs (0 shader recompiles!)
  surface: SurfaceLookKnobs;
}

export const LOOK_PACKS: Readonly<Record<LookPackId, MapLookPack>> = Object.freeze({
  pbcup: {
    id: 'pbcup',
    label: 'Arctic Alpenglow Dusk',
    subtitle: 'Capped snow albedo ceiling + crisp twilight cobalt & warm alpenglow rim',
    sunColor: 0xffd2a6,
    sunIntensity: 1.92,
    sunDirectionBias: [0.68, 0.56, 0.47],
    sunBiasWeight: 0.35,
    hemiSkyColor: 0x84b5f5,
    hemiGroundColor: 0x465266,
    hemiIntensity: 1.04,
    fillColor: 0x6f9ce6,
    fillIntensity: 0.68,
    fillDirection: [-0.65, 0.42, -0.62],
    viewmodelLightColor: 0xe6f0ff,
    viewmodelLightIntensity: 2.3,
    fogColor: 0x263854,
    fogDensity: 0.002,
    clearColor: 0x16243a,
    exposure: 1.03,
    skyCubeEnvIntensity: 0.84,
    skyCubeBackgroundIntensity: 0.94,
    skyDome: {
      zenith: '#081632',
      upper: '#163366',
      mid: '#3b6196',
      horizon: '#d97c52',
      lowHorizon: '#ffb97a',
      groundHaze: '#344662',
      nadir: '#121a28',
      hazeGlowColor: '255, 194, 146',
      hazeGlowAlpha: 0.28,
      celestialPos: [0.24, 0.47],
      celestialRadiusPx: 155,
      celestialCoreColor: 'rgba(255, 250, 234, 1.0)',
      celestialMidColor: 'rgba(255, 212, 160, 0.88)',
      celestialCoronaColor: 'rgba(232, 122, 82, 0.38)',
      cirrusTint: 'rgba(255, 206, 178, 0.11)',
      starIntensity: 0.22,
    },
    cdl: {
      slope: [1.01, 1.02, 1.05],
      offset: [-0.004, -0.002, 0.002],
      power: [1.22, 1.21, 1.19],
      saturation: 1.22,
      vibrance: 0.1,
      agxExposureScale: 0.93,
    },
    surface: {
      snowLumaCap: 0.78,
      wetSheen: 0.06,
      dustCrevice: 0.0,
      glintStrength: 0.29,
      specAAStrength: 1.0,
      waterReflectBias: 0.15,
    },
  },

  blitz: {
    id: 'blitz',
    label: 'Night Stadium Floodlights',
    subtitle: 'High-contrast cool overhead floodlights + warm amber cross-fill & wet turf sheen',
    sunColor: 0xd6e8ff,
    sunIntensity: 2.08,
    sunDirectionBias: [0.34, 0.86, 0.38],
    sunBiasWeight: 0.45,
    hemiSkyColor: 0x7398d4,
    hemiGroundColor: 0x4c443b,
    hemiIntensity: 1.1,
    fillColor: 0xffb870,
    fillIntensity: 0.76,
    fillDirection: [-0.72, 0.38, -0.58],
    viewmodelLightColor: 0xdcebff,
    viewmodelLightIntensity: 2.6,
    fogColor: 0x162133,
    fogDensity: 0.0025,
    clearColor: 0x0d1524,
    exposure: 1.08,
    skyCubeEnvIntensity: 0.88,
    skyCubeBackgroundIntensity: 0.92,
    skyDome: {
      zenith: '#050b18',
      upper: '#0c1a33',
      mid: '#1c3052',
      horizon: '#3d5478',
      lowHorizon: '#6f7e94',
      groundHaze: '#232e3f',
      nadir: '#090e18',
      hazeGlowColor: '185, 214, 255',
      hazeGlowAlpha: 0.22,
      celestialPos: [0.52, 0.31],
      celestialRadiusPx: 115,
      celestialCoreColor: 'rgba(235, 246, 255, 0.95)',
      celestialMidColor: 'rgba(170, 210, 255, 0.55)',
      celestialCoronaColor: 'rgba(110, 165, 240, 0.22)',
      cirrusTint: 'rgba(182, 206, 245, 0.08)',
      starIntensity: 0.36,
      stadiumFloodGlows: true,
    },
    cdl: {
      slope: [1.02, 1.03, 1.06],
      offset: [-0.003, -0.002, 0.002],
      power: [1.24, 1.23, 1.21],
      saturation: 1.24,
      vibrance: 0.11,
      agxExposureScale: 0.95,
    },
    surface: {
      snowLumaCap: 1.0,
      wetSheen: 0.42,
      dustCrevice: 0.08,
      glintStrength: 0.0,
      specAAStrength: 1.05,
      waterReflectBias: 0.25,
    },
  },

  castle1: {
    id: 'castle1',
    label: 'Mediterranean Sandstone Fortress',
    subtitle: 'Golden fortress sun + warm-ochre sandstone crevices & cool azure arch bounce',
    sunColor: 0xffe0aa,
    sunIntensity: 2.18,
    sunDirectionBias: [0.62, 0.64, 0.45],
    sunBiasWeight: 0.32,
    hemiSkyColor: 0x7dbdf8,
    hemiGroundColor: 0x66513c,
    hemiIntensity: 1.08,
    fillColor: 0x7cb4f0,
    fillIntensity: 0.72,
    fillDirection: [-0.66, 0.45, -0.6],
    viewmodelLightColor: 0xfff0dc,
    viewmodelLightIntensity: 2.2,
    fogColor: 0x45586e,
    fogDensity: 0.0019,
    clearColor: 0x263f5e,
    exposure: 1.05,
    skyCubeEnvIntensity: 0.92,
    skyCubeBackgroundIntensity: 1.0,
    skyDome: {
      zenith: '#11428a',
      upper: '#286dc0',
      mid: '#6aa6df',
      horizon: '#e8c896',
      lowHorizon: '#f6d9a8',
      groundHaze: '#6b6458',
      nadir: '#2c2924',
      hazeGlowColor: '255, 224, 172',
      hazeGlowAlpha: 0.24,
      celestialPos: [0.28, 0.4],
      celestialRadiusPx: 145,
      celestialCoreColor: 'rgba(255, 252, 236, 1.0)',
      celestialMidColor: 'rgba(255, 232, 170, 0.85)',
      celestialCoronaColor: 'rgba(255, 198, 114, 0.34)',
      cirrusTint: 'rgba(255, 245, 228, 0.13)',
      starIntensity: 0.0,
    },
    cdl: {
      slope: [1.05, 1.02, 0.99],
      offset: [0.002, 0.0, -0.003],
      power: [1.2, 1.21, 1.23],
      saturation: 1.21,
      vibrance: 0.09,
      agxExposureScale: 0.94,
    },
    surface: {
      snowLumaCap: 1.0,
      wetSheen: 0.04,
      dustCrevice: 0.46,
      glintStrength: 0.0,
      specAAStrength: 1.0,
      waterReflectBias: 0.12,
    },
  },

  midnight2: {
    id: 'midnight2',
    label: 'Moonlit Gorge & Water',
    subtitle: 'Silver-indigo moonlight + competitive-safe lifted ambient floor & crisp water reflections',
    sunColor: 0xb9d6ff,
    sunIntensity: 1.88,
    sunDirectionBias: [0.48, 0.76, -0.44],
    sunBiasWeight: 0.38,
    hemiSkyColor: 0x7aa2dc,
    hemiGroundColor: 0x3f4e66,
    hemiIntensity: 1.24,
    fillColor: 0x82ace8,
    fillIntensity: 0.78,
    fillDirection: [-0.58, 0.48, 0.65],
    viewmodelLightColor: 0xd9ebff,
    viewmodelLightIntensity: 2.75,
    fogColor: 0x18263b,
    fogDensity: 0.0026,
    clearColor: 0x0e1828,
    exposure: 1.13,
    skyCubeEnvIntensity: 1.05,
    skyCubeBackgroundIntensity: 1.0,
    skyDome: {
      zenith: '#060e20',
      upper: '#102042',
      mid: '#223a68',
      horizon: '#4b6491',
      lowHorizon: '#5f769e',
      groundHaze: '#1c2940',
      nadir: '#0b1220',
      hazeGlowColor: '146, 186, 245',
      hazeGlowAlpha: 0.2,
      celestialPos: [0.68, 0.33],
      celestialRadiusPx: 120,
      celestialCoreColor: 'rgba(238, 246, 255, 1.0)',
      celestialMidColor: 'rgba(182, 214, 255, 0.74)',
      celestialCoronaColor: 'rgba(116, 162, 240, 0.28)',
      cirrusTint: 'rgba(182, 212, 255, 0.1)',
      starIntensity: 0.68,
    },
    cdl: {
      slope: [0.99, 1.02, 1.07],
      offset: [0.005, 0.007, 0.011],
      power: [1.16, 1.15, 1.13],
      saturation: 1.2,
      vibrance: 0.12,
      agxExposureScale: 0.96,
    },
    surface: {
      snowLumaCap: 1.0,
      wetSheen: 0.3,
      dustCrevice: 0.05,
      glintStrength: 0.0,
      specAAStrength: 1.0,
      waterReflectBias: 0.55,
    },
  },

  shazam33: {
    id: 'shazam33',
    label: 'Late-Afternoon Industrial Steel',
    subtitle: 'Angled golden-hour key light contrasted against cool slate steel & concrete shadows',
    sunColor: 0xffc987,
    sunIntensity: 2.18,
    sunDirectionBias: [0.76, 0.48, 0.43],
    sunBiasWeight: 0.4,
    hemiSkyColor: 0x7ba4d8,
    hemiGroundColor: 0x494f58,
    hemiIntensity: 1.04,
    fillColor: 0x6f98cc,
    fillIntensity: 0.72,
    fillDirection: [-0.74, 0.36, -0.56],
    viewmodelLightColor: 0xffe8cf,
    viewmodelLightIntensity: 2.35,
    fogColor: 0x333e4f,
    fogDensity: 0.0021,
    clearColor: 0x1d2633,
    exposure: 1.05,
    skyCubeEnvIntensity: 0.95,
    skyCubeBackgroundIntensity: 0.98,
    skyDome: {
      zenith: '#142640',
      upper: '#2b486b',
      mid: '#657991',
      horizon: '#e6995c',
      lowHorizon: '#ffd08c',
      groundHaze: '#3c4552',
      nadir: '#19202a',
      hazeGlowColor: '255, 196, 134',
      hazeGlowAlpha: 0.26,
      celestialPos: [0.2, 0.46],
      celestialRadiusPx: 165,
      celestialCoreColor: 'rgba(255, 246, 220, 1.0)',
      celestialMidColor: 'rgba(255, 206, 134, 0.88)',
      celestialCoronaColor: 'rgba(235, 132, 68, 0.36)',
      cirrusTint: 'rgba(255, 208, 158, 0.13)',
      starIntensity: 0.0,
    },
    cdl: {
      slope: [1.05, 1.02, 0.98],
      offset: [-0.002, -0.001, 0.003],
      power: [1.22, 1.22, 1.21],
      saturation: 1.21,
      vibrance: 0.09,
      agxExposureScale: 0.94,
    },
    surface: {
      snowLumaCap: 0.78,
      wetSheen: 0.16,
      dustCrevice: 0.18,
      glintStrength: 0.0,
      specAAStrength: 1.12,
      waterReflectBias: 0.18,
    },
  },

  default: {
    id: 'default',
    label: 'Competitive Dusk Arena',
    subtitle: 'Balanced twilight sky contrast & clean neutral-warm figure-ground separation',
    sunColor: 0xffe6c0,
    sunIntensity: 2.12,
    sunDirectionBias: [0.58, 0.72, 0.38],
    sunBiasWeight: 0.25,
    hemiSkyColor: 0x9ec6f4,
    hemiGroundColor: 0x4c443c,
    hemiIntensity: 1.04,
    fillColor: 0x82ace6,
    fillIntensity: 0.68,
    fillDirection: [-0.62, 0.46, -0.58],
    viewmodelLightColor: 0xe4f1ff,
    viewmodelLightIntensity: 2.4,
    fogColor: 0x223040,
    fogDensity: 0.0021,
    clearColor: 0x162233,
    exposure: 1.05,
    skyCubeEnvIntensity: 0.9,
    skyCubeBackgroundIntensity: 0.98,
    skyDome: {
      zenith: '#0a1832',
      upper: '#183662',
      mid: '#4a6b94',
      horizon: '#d67848',
      lowHorizon: '#ffca7a',
      groundHaze: '#465466',
      nadir: '#10151e',
      hazeGlowColor: '255, 204, 138',
      hazeGlowAlpha: 0.24,
      celestialPos: [0.25, 0.47],
      celestialRadiusPx: 155,
      celestialCoreColor: 'rgba(255, 253, 236, 1.0)',
      celestialMidColor: 'rgba(255, 232, 175, 0.92)',
      celestialCoronaColor: 'rgba(255, 176, 98, 0.44)',
      cirrusTint: 'rgba(255, 224, 186, 0.09)',
      starIntensity: 0.1,
    },
    cdl: {
      slope: [...DEFAULT_CDL_GRADE.slope],
      offset: [...DEFAULT_CDL_GRADE.offset],
      power: [...DEFAULT_CDL_GRADE.power],
      saturation: DEFAULT_CDL_GRADE.saturation,
      vibrance: DEFAULT_CDL_GRADE.vibrance,
      agxExposureScale: DEFAULT_CDL_GRADE.agxExposureScale,
    },
    surface: {
      snowLumaCap: 0.78,
      wetSheen: 0.05,
      dustCrevice: 0.05,
      glintStrength: 0.0,
      specAAStrength: 1.0,
      waterReflectBias: 0.15,
    },
  },
});

/**
 * Indoor stone fortress refinement for `siegecastle`: preserves `id: 'castle1'` pack contract
 * while lifting dark indoor stone spawn corridors so silhouettes stay crisp without washing out courtyards.
 */
export const SIEGECASTLE_LOOK_PACK: MapLookPack = Object.freeze({
  ...LOOK_PACKS.castle1,
  label: 'Siege Fortress (Lifted Stone Corridors)',
  hemiGroundColor: 0x7a6650,
  hemiIntensity: 1.28,
  fillIntensity: 0.88,
  exposure: 1.14,
  viewmodelLightIntensity: 2.55,
  surface: Object.freeze({
    ...LOOK_PACKS.castle1.surface,
    dustCrevice: 0.22,
  }),
});

/**
 * Resolves a DP2 map name across all Top-12 classic tournament maps & variants
 * (`pbcup`, `castle1`, `blitz`, `airtime`, `propaint1`, `midnight2`, `pbcup_2fort5`,
 * `shazam44`, `italy`, `siegecastle`, `pbcup_renoir`, `carpathian`, plus `shazam33`,
 * `midnight`, `pbcup_sassault`, `kaos`, `icecap`, and `builtin_speedball` fallback)
 * to its Look Pack 2.0 competitive lighting recipe.
 */
export function resolveLookPack(mapName: string): MapLookPack {
  const raw = (mapName || '').trim().replace(/\\/g, '/').toLowerCase();
  const slashIdx = raw.lastIndexOf('/');
  const base = slashIdx >= 0 ? raw.slice(slashIdx + 1) : raw;
  const n = base.endsWith('.bsp') ? base.slice(0, -4) : base;

  // Arctic / snow-capped & alpine fortress maps (strict snowLumaCap <= 0.78 & disciplined micro-glint)
  if (
    n.includes('pbcup') ||
    n.includes('renoir') ||
    n.includes('carpathian') ||
    n.includes('icecap') ||
    n.includes('arctic') ||
    n.includes('snow')
  ) {
    return LOOK_PACKS.pbcup;
  }
  // Moonlit / dark gorge night maps (lifted competitive ambient floor + crisp water reflections)
  if (n.includes('midnight')) {
    return LOOK_PACKS.midnight2;
  }
  // Night stadium & dark-bunker arenas (lifted shadow fill + overhead floodlights)
  if (n.includes('blitz') || n.includes('kaos')) {
    return LOOK_PACKS.blitz;
  }
  // Indoor stone fortress siege map (lifted stone corridor ambient bounce & reduced dark crevice crush)
  if (n.includes('siegecastle')) {
    return SIEGECASTLE_LOOK_PACK;
  }
  // Mediterranean sandstone / fortress / siege / village / paint-arena maps (lifted arch bounce, zero crushed archways)
  if (
    n.includes('castle') ||
    n.includes('siege') ||
    n.includes('italy') ||
    n.includes('propaint')
  ) {
    return LOOK_PACKS.castle1;
  }
  // Daylight tournament speedball / industrial steel arenas (glare-capped snowLumaCap <= 0.78 + crisp figure-ground contrast)
  if (n.includes('shazam') || n.includes('airtime')) {
    return LOOK_PACKS.shazam33;
  }
  return LOOK_PACKS.default;
}

/**
 * Classifies a Quake 2 / DP2 BSP texture path into a Look Pack surface material class.
 */
export function classifyWorldSurface(texName: string): WorldSurfaceClass {
  const n = texName.replace(/\\/g, '/').toLowerCase();
  if (/glass|window/.test(n)) return 'glass';
  if (/water|river|creek|pool|pond|stream|slime/.test(n)) return 'water';
  if (/snow|ice|frost|arctic|glacier/.test(n)) return 'snow';
  if (/grass|turf|field|moss|mud|dirt|ground|soil|earth/.test(n)) return 'turf';
  if (/brick|masonry|cinder/.test(n)) return 'brick';
  if (/stone|rock|cobble|castle|dung|marble|azwall|ruin|sandstone|block|arch/.test(n)) {
    return 'stone';
  }
  if (/bunker|inflat|tarp|airball|tent|vinyl|nylon|cloth|flag|banner/.test(n)) return 'vinyl';
  if (/wood|plank|crate|box|brl|brt|barrel|log|board|pallet/.test(n)) return 'wood';
  if (/metal|steel|iron|grate|pipe|trim|vent|tech|door|ramp|plate|girder|chain|fence/.test(n)) {
    return 'metal';
  }
  return 'concrete';
}

// ============================================================================
// Live Per-Map Surface TSL Uniforms (O(1) Updates, ZERO Shader Recompiles!)
// ============================================================================

export interface LookPackSurfaceUniforms {
  uSnowLumaCap: ReturnType<typeof uniform<number>>;
  uWetSheen: ReturnType<typeof uniform<number>>;
  uDustCrevice: ReturnType<typeof uniform<number>>;
  uGlintStrength: ReturnType<typeof uniform<number>>;
  uSpecAAStrength: ReturnType<typeof uniform<number>>;
  uWaterReflectBias: ReturnType<typeof uniform<number>>;
}

export const LOOK_PACK_UNIFORMS: LookPackSurfaceUniforms = {
  uSnowLumaCap: uniform(LOOK_PACKS.default.surface.snowLumaCap),
  uWetSheen: uniform(LOOK_PACKS.default.surface.wetSheen),
  uDustCrevice: uniform(LOOK_PACKS.default.surface.dustCrevice),
  uGlintStrength: uniform(LOOK_PACKS.default.surface.glintStrength),
  uSpecAAStrength: uniform(LOOK_PACKS.default.surface.specAAStrength),
  uWaterReflectBias: uniform(LOOK_PACKS.default.surface.waterReflectBias),
};

let activeLookPack: MapLookPack = LOOK_PACKS.default;
let activeLookQuality: QualityPreset = 'esports';

export function getActiveLookPack(): MapLookPack {
  return activeLookPack;
}

function syncSurfaceUniformsFromState(): void {
  const s = activeLookPack.surface;
  // In 360Hz RAW, zero out decorative surface trig/glint uniforms so wavefront-coherent
  // uniform `If(...)` guards skip 100% of wet-sheen, crevice, and glint ALU across the arena,
  // while keeping snow luma cap & lean Kaplanyan Specular AA active for pure competitive clarity.
  const isRaw = activeLookQuality === 'raw';
  const isUltra = activeLookQuality === 'ultra';

  LOOK_PACK_UNIFORMS.uSnowLumaCap.value = s.snowLumaCap;
  LOOK_PACK_UNIFORMS.uWetSheen.value = isRaw ? 0.0 : isUltra ? s.wetSheen * 1.1 : s.wetSheen;
  LOOK_PACK_UNIFORMS.uDustCrevice.value = isRaw ? 0.0 : s.dustCrevice;
  LOOK_PACK_UNIFORMS.uGlintStrength.value = isRaw ? 0.0 : isUltra ? s.glintStrength * 1.15 : s.glintStrength;
  LOOK_PACK_UNIFORMS.uSpecAAStrength.value = isRaw ? s.specAAStrength * 0.85 : s.specAAStrength;
  LOOK_PACK_UNIFORMS.uWaterReflectBias.value = isRaw ? 0.0 : s.waterReflectBias;
}

/**
 * Updates all live world-material Look Pack uniforms (`uSnowLumaCap`, `uWetSheen`,
 * `uDustCrevice`, `uGlintStrength`, `uSpecAAStrength`, `uWaterReflectBias`) in O(1)
 * with ZERO shader recompiles!
 */
export function applyLookPackSurfaceUniforms(
  pack: MapLookPack,
  preset?: QualityPreset,
): void {
  activeLookPack = pack;
  if (preset) activeLookQuality = preset;
  syncSurfaceUniformsFromState();
}

export function setLookPackShaderQuality(preset: QualityPreset): void {
  activeLookQuality = preset;
  syncSurfaceUniformsFromState();
}

// ============================================================================
// Procedural Look-Pack Sky Dome Generator + skyCube Atmosphere Tuning
// ============================================================================

const STADIUM_FLOOD_MASTS = [0.12, 0.37, 0.62, 0.87] as const;
const _tmpSunBias = new THREE.Vector3();
const _tmpSunDir = new THREE.Vector3();

function deterministicHash(i: number): number {
  const s = Math.sin(i * 127.1 + 311.7) * 43758.5453123;
  return s - Math.floor(s);
}

/**
 * Paints an equirectangular 2D sky canvas for any MapLookPack (alpenglow dusk,
 * night stadium floodlights, Mediterranean azure, moonlit gorge, industrial golden hour).
 */
export function paintLookPackSkyCanvas(canvas: HTMLCanvasElement, pack: MapLookPack): void {
  const w = canvas.width || 1024;
  const h = canvas.height || 512;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const sky = pack.skyDome;

  // 1. Primary zenith -> horizon -> nadir atmospheric gradient
  const grad = ctx.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0.0, sky.zenith);
  grad.addColorStop(0.24, sky.upper);
  grad.addColorStop(0.42, sky.mid);
  grad.addColorStop(0.495, sky.horizon);
  grad.addColorStop(0.535, sky.lowHorizon);
  grad.addColorStop(0.585, sky.groundHaze);
  grad.addColorStop(0.75, sky.nadir);
  grad.addColorStop(1.0, sky.nadir);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);

  // 2. Deterministic crisp starfield for twilight & night maps (`midnight2`, `blitz`, `pbcup`)
  if (sky.starIntensity > 0.01) {
    const count = Math.round(140 * sky.starIntensity);
    for (let i = 0; i < count; i++) {
      const sx = deterministicHash(i * 3 + 1) * w;
      const sy = deterministicHash(i * 3 + 2) * (h * 0.42);
      const elevFade = Math.max(0, 1 - sy / (h * 0.43));
      const alpha = (0.25 + deterministicHash(i * 3 + 3) * 0.7) * sky.starIntensity * elevFade;
      const radius = deterministicHash(i * 7 + 5) > 0.85 ? 1.5 : 0.9;
      ctx.fillStyle = `rgba(224, 238, 255, ${alpha.toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(sx, sy, radius, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // 3. Horizon atmospheric scattering band
  const hazeTop = Math.round(h * 0.39);
  const hazeHeight = Math.round(h * 0.18);
  const hazeGrad = ctx.createLinearGradient(0, hazeTop, 0, hazeTop + hazeHeight);
  hazeGrad.addColorStop(0.0, `rgba(${sky.hazeGlowColor}, 0.0)`);
  hazeGrad.addColorStop(0.5, `rgba(${sky.hazeGlowColor}, ${sky.hazeGlowAlpha.toFixed(3)})`);
  hazeGrad.addColorStop(1.0, `rgba(${sky.hazeGlowColor}, 0.0)`);
  ctx.fillStyle = hazeGrad;
  ctx.fillRect(0, hazeTop, w, hazeHeight);

  // 4. Optional stadium floodlight mast glow pools along the night horizon (`blitz`)
  if (sky.stadiumFloodGlows) {
    for (let i = 0; i < STADIUM_FLOOD_MASTS.length; i++) {
      const mx = STADIUM_FLOOD_MASTS[i] * w;
      const my = h * 0.46;
      const r = h * 0.24;
      const fg = ctx.createRadialGradient(mx, my, 4, mx, my, r);
      const isWarm = i % 2 === 1;
      fg.addColorStop(0.0, isWarm ? 'rgba(255, 222, 174, 0.45)' : 'rgba(220, 240, 255, 0.56)');
      fg.addColorStop(0.35, isWarm ? 'rgba(255, 184, 112, 0.18)' : 'rgba(130, 182, 255, 0.22)');
      fg.addColorStop(1.0, 'rgba(0, 0, 0, 0.0)');
      ctx.fillStyle = fg;
      ctx.fillRect(mx - r, my - r, r * 2, r * 2);
    }
  }

  // 5. Primary sun or moon disc + multi-ring atmospheric scattering corona
  const cx = sky.celestialPos[0] * w;
  const cy = sky.celestialPos[1] * h;
  const coronaR = sky.celestialRadiusPx * (h / 512);
  const sunGrad = ctx.createRadialGradient(cx, cy, Math.max(4, coronaR * 0.04), cx, cy, coronaR);
  sunGrad.addColorStop(0.0, sky.celestialCoreColor);
  sunGrad.addColorStop(0.12, sky.celestialMidColor);
  sunGrad.addColorStop(0.36, sky.celestialCoronaColor);
  sunGrad.addColorStop(1.0, 'rgba(0, 0, 0, 0.0)');
  ctx.fillStyle = sunGrad;
  ctx.fillRect(0, 0, w, h);

  // 6. Subtle layered high-altitude cirrus cloud wisps for depth
  ctx.fillStyle = sky.cirrusTint;
  for (let i = 0; i < 18; i++) {
    const ux = ((i * 173 + 90) % 1024) * (w / 1024);
    const uy = (145 + ((i * 29) % 92)) * (h / 512);
    const rw = (64 + ((i * 47) % 114)) * (w / 1024);
    const rh = (4 + (i % 6)) * (h / 512);
    ctx.beginPath();
    ctx.ellipse(ux, uy, rw, rh, 0, 0, Math.PI * 2);
    ctx.fill();
  }
}

export function createLookPackSkyTexture(pack: MapLookPack): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 1024;
  canvas.height = 512;
  paintLookPackSkyCanvas(canvas, pack);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.needsUpdate = true;
  return tex;
}

export function createProceduralLookPackSkyDome(
  pack: MapLookPack = LOOK_PACKS.default,
): THREE.Mesh {
  const tex = createLookPackSkyTexture(pack);
  const mat = new THREE.MeshBasicMaterial({
    map: tex,
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
  });
  const dome = new THREE.Mesh(new THREE.SphereGeometry(290, 32, 20), mat);
  dome.frustumCulled = false;
  return dome;
}

/**
 * Re-paints the procedural sky dome canvas in-place for the active Look Pack
 * (zero GPU texture reallocation or leak when switching maps).
 */
export function updateProceduralSkyDome(skyDome: THREE.Mesh, pack: MapLookPack): void {
  const mat = skyDome.material as THREE.MeshBasicMaterial | undefined;
  if (!mat) return;
  const existingMap = mat.map as THREE.CanvasTexture | null;
  if (
    existingMap &&
    existingMap.image &&
    typeof (existingMap.image as HTMLCanvasElement).getContext === 'function'
  ) {
    paintLookPackSkyCanvas(existingMap.image as HTMLCanvasElement, pack);
    existingMap.needsUpdate = true;
    return;
  }
  const fresh = createLookPackSkyTexture(pack);
  mat.map = fresh;
  mat.needsUpdate = true;
}

/**
 * Binds retail `skyCube` with per-map IBL/background atmospheric tuning when present,
 * or updates and displays the procedural Look-Pack sky dome when no retail skybox exists.
 */
export function applySkyCubeAtmosphere(
  scene: THREE.Scene,
  skyCube: THREE.CubeTexture | null,
  skyDome: THREE.Mesh,
  pack: MapLookPack,
): void {
  if (skyCube) {
    scene.background = skyCube;
    scene.environment = skyCube;
    scene.environmentIntensity = pack.skyCubeEnvIntensity;
    scene.backgroundIntensity = pack.skyCubeBackgroundIntensity;
    skyDome.visible = false;
  } else {
    updateProceduralSkyDome(skyDome, pack);
    scene.background = null;
    scene.environment = null;
    scene.environmentIntensity = 1.0;
    scene.backgroundIntensity = 1.0;
    skyDome.visible = true;
  }
}

/**
 * Computes the biased sun/moon/floodlight world position around the arena center,
 * blending authentic BSP `sunDir` (if present) with the Look Pack's dramatic angle bias.
 * Pass an optional `out` vector to write in-place with zero heap allocations.
 */
export function computeLookPackSunPosition(
  pack: MapLookPack,
  center: THREE.Vector3,
  mapSunDirThree?: THREE.Vector3 | null,
  distance = 82,
  out: THREE.Vector3 = new THREE.Vector3(),
): THREE.Vector3 {
  _tmpSunBias
    .set(pack.sunDirectionBias[0], pack.sunDirectionBias[1], pack.sunDirectionBias[2])
    .normalize();

  const dir = mapSunDirThree
    ? _tmpSunDir.copy(mapSunDirThree).normalize().lerp(_tmpSunBias, pack.sunBiasWeight).normalize()
    : _tmpSunBias;

  return out.set(
    center.x + dir.x * distance,
    Math.max(center.y + 34, center.y + dir.y * distance),
    center.z + dir.z * distance,
  );
}

export interface ApplyLookPackOptions {
  mapName: string;
  scene: THREE.Scene;
  renderer: Pick<THREE.WebGPURenderer, 'toneMapping' | 'toneMappingExposure' | 'setClearColor'>;
  sunLight: THREE.DirectionalLight;
  hemiLight: THREE.HemisphereLight;
  fillLight: THREE.DirectionalLight;
  viewmodelLight?: THREE.PointLight;
  skyDome: THREE.Mesh;
  skyCube: THREE.CubeTexture | null;
  preset: QualityPreset;
  arenaCenter: THREE.Vector3;
  mapSunDirThree?: THREE.Vector3 | null;
}

/**
 * One-call Look Pack 2.0 application for `Dp3WebGpuEngine.configureLightingForMap`:
 * updates all lights, fog, clearColor, skyDome/skyCube atmosphere, live surface TSL
 * uniforms, and live ULTRA CDL + Neutral/AgX tonemapping in O(1) with ZERO shader recompiles!
 */
export function applyLookPackToEngine(opts: ApplyLookPackOptions): MapLookPack {
  const pack = resolveLookPack(opts.mapName);

  applySkyCubeAtmosphere(opts.scene, opts.skyCube, opts.skyDome, pack);

  opts.sunLight.color.setHex(pack.sunColor);
  opts.sunLight.intensity = pack.sunIntensity;
  computeLookPackSunPosition(pack, opts.arenaCenter, opts.mapSunDirThree, 82, opts.sunLight.position);

  opts.hemiLight.color.setHex(pack.hemiSkyColor);
  opts.hemiLight.groundColor.setHex(pack.hemiGroundColor);
  opts.hemiLight.intensity = pack.hemiIntensity;

  opts.fillLight.color.setHex(pack.fillColor);
  opts.fillLight.intensity = pack.fillIntensity;
  opts.fillLight.position.set(
    opts.arenaCenter.x + pack.fillDirection[0] * 56,
    opts.arenaCenter.y + Math.max(20, pack.fillDirection[1] * 56),
    opts.arenaCenter.z + pack.fillDirection[2] * 56,
  );

  if (opts.viewmodelLight) {
    opts.viewmodelLight.color.setHex(pack.viewmodelLightColor);
    opts.viewmodelLight.intensity = pack.viewmodelLightIntensity;
  }

  opts.renderer.setClearColor(pack.clearColor, 1);
  if (opts.scene.fog instanceof THREE.FogExp2) {
    opts.scene.fog.color.setHex(pack.fogColor);
    opts.scene.fog.density = pack.fogDensity;
  } else {
    opts.scene.fog = new THREE.FogExp2(pack.fogColor, pack.fogDensity);
  }

  // Sync live TSL uniforms for world shaders & ULTRA AgX-Punchy CDL grade (0 shader recompiles!)
  applyLookPackSurfaceUniforms(pack, opts.preset);
  updateColorGradeUniforms(pack.cdl, pack.exposure, GLOBAL_COLOR_GRADE_UNIFORMS);
  applyToneMappingForPreset(opts.renderer, opts.preset, pack.exposure, GLOBAL_COLOR_GRADE_UNIFORMS);

  return pack;
}

// ============================================================================
// Zero-Shimmer Kaplanyan Specular AA & Surface Material Classes (TSL Nodes)
// Drop-in builders for `apps/client/src/render/worldMaterials.ts`
// ============================================================================

type TslNode = TslNodeInput;

/**
 * Tokuyoshi & Kaplanyan (SIGGRAPH 2019 / 2021) Screen-Space Normal-Variance Specular AA.
 * Evaluates screen-space `dFdx`/`dFdy` variance of the final perturbed view-space normal
 * (plus Three.js `getGeometryRoughness()` fallback) and adds clamped GGX alpha^2 kernel
 * variance to roughness so distant brick/steel/fence edges NEVER shimmer at 180Hz-360Hz!
 *
 * IMPORTANT: Call in unconditional top-level fragment flow (never inside `If`/`Loop`).
 */
export function buildKaplanyanSpecularAaNode(
  baseRoughnessNode: TslNode,
  perturbedViewNormalNode: TslNode,
  specAaStrengthUniform: ReturnType<typeof uniform<number>> = LOOK_PACK_UNIFORMS.uSpecAAStrength,
) {
  // Hoisted top-level screen-space normal derivatives (uniform control flow!).
  // Because `perturbedViewNormalNode` already incorporates geometric curvature (`normalView`),
  // we avoid calling `getGeometryRoughness()` a second time (Three.js's BSDF already runs it!).
  const dNdX = dFdx(perturbedViewNormalNode);
  const dNdY = dFdy(perturbedViewNormalNode);
  const normalVariance = dot(dNdX, dNdX).add(dot(dNdY, dNdY));

  // Sigma^2 = 0.25 -> 2 * sigma^2 = 0.5; kappa = 0.18 prevents chalky over-roughening
  const kernelRoughness2 = min(normalVariance.mul(0.5).mul(specAaStrengthUniform), float(0.18));
  const r = clamp(float(baseRoughnessNode), float(0.06), float(0.98));
  const filteredAlpha2 = clamp(r.mul(r).add(kernelRoughness2), float(0.0036), float(0.9604));
  return clamp(sqrt(filteredAlpha2), float(0.06), float(0.98));
}

/**
 * Soft-knee snow albedo luminance ceiling (`uSnowLumaCap = 0.78` on `pbcup`):
 * preserves cool-blue arctic snow texture & shading while guaranteeing bright snow
 * never clips to blown-out white, making red/blue/purple/yellow paint pop like neon ink!
 */
export function buildSnowLuminanceCapNode(
  albedoRgbNode: TslNode,
  snowLumaCapUniform: ReturnType<typeof uniform<number>> = LOOK_PACK_UNIFORMS.uSnowLumaCap,
) {
  const rgb = vec3(albedoRgbNode);
  const luma = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
  const cap = clamp(snowLumaCapUniform, float(0.45), float(1.0));
  const excess = max(luma.sub(cap), float(0.0));
  // Smooth hyperbolic knee preserves subtle snow tonal gradients above the cap threshold
  const targetLuma = cap.add(excess.div(float(1.0).add(excess.mul(3.5))).mul(0.12));
  const scale = min(float(1.0), targetLuma.div(max(luma, float(1e-4))));
  return rgb.mul(scale);
}

/**
 * Stochastic world-space `pbcup` diamond snow micro-glints:
 * - Anchored to discrete 3D world-space crystal cells (~7cm facets) so glints NEVER
 *   swim across the viewport while strafing.
 * - Strictly distance-faded (0.6m..13.5m) & gated to upward-facing snow faces so distant
 *   snow slopes stay 100% shimmer-free at 180Hz.
 * Returns `{ glintMask, roughnessDelta, emissiveSparkle }`.
 */
export function buildSnowMicroGlintNode(
  camDistNode: TslNode,
  glintStrengthUniform: ReturnType<typeof uniform<number>> = LOOK_PACK_UNIFORMS.uGlintStrength,
  worldPosNode: TslNode = positionWorld,
  worldNormalNode: TslNode = normalWorld,
) {
  const evalGlint = Fn(() => {
    const outGlint = float(0.0).toVar('dp3SnowGlint');

    // Wavefront-coherent uniform fast-skip (0 ALU in RAW & non-snow maps!)
    If(glintStrengthUniform.greaterThan(0.004), () => {
      // Distance window: subtle crystal glints inside 13.5m, completely skipped beyond to save GPU ALU
      const dist = float(camDistNode);
      const nearIn = smoothstep(float(0.5), float(1.6), dist);
      const farOut = float(1.0).sub(smoothstep(float(4.5), float(13.5), dist));
      const wn = normalize(vec3(worldNormalNode));
      const upMask = smoothstep(float(0.45), float(0.86), wn.y);
      const gate = nearIn.mul(farOut).mul(upMask).toVar('dp3SnowGlintGate');

      If(gate.greaterThan(0.004), () => {
        const wp = vec3(worldPosNode);
        // Quantized 3D world-space micro-crystal grid (14 cells/m -> ~7cm crystals)
        const cell = floor(wp.mul(14.0));
        const h1 = fract(sin(dot(cell, vec3(127.1, 311.7, 74.7))).mul(43758.5453));
        const h2 = fract(sin(dot(cell, vec3(269.5, 183.3, 246.1))).mul(43758.5453));
        const h3 = fract(sin(dot(cell, vec3(113.5, 271.9, 124.6))).mul(43758.5453));

        // Sparse facet activation (~18% of crystal cells carry specular alignment)
        const facetN = normalize(
          wn.add(vec3(h1.sub(0.5), h2.sub(0.5).mul(0.45), h3.sub(0.5)).mul(0.82)),
        );
        const viewDirW = normalize(cameraPosition.sub(wp));
        const keyDirW = normalize(vec3(0.55, 0.72, 0.42));
        const halfVec = normalize(viewDirW.add(keyDirW));

        const ndoth = max(dot(facetN, halfVec), float(0.0));
        const sparkle = pow(max(ndoth, float(1e-5)), float(42.0));
        const densityGate = smoothstep(float(0.76), float(0.98), h3);

        outGlint.assign(sparkle.mul(densityGate).mul(gate).mul(glintStrengthUniform));
      });
    });

    return outGlint;
  });

  const glint = evalGlint();
  return {
    glintMask: glint,
    roughnessDelta: glint.mul(-0.18),
    emissiveSparkle: vec3(0.84, 0.93, 1.0).mul(glint.mul(0.26)),
  };
}

/**
 * `blitz` wet brick / turf / concrete night-dew micro-sheen:
 * Adds organic world-space damp patches with subtle capillary albedo darkening and
 * tightened specular roughness so overhead stadium floodlights catch realistic damp sheen.
 */
export function buildWetSheenNodes(
  albedoRgbNode: TslNode,
  roughnessNode: TslNode,
  wetSheenUniform: ReturnType<typeof uniform<number>> = LOOK_PACK_UNIFORMS.uWetSheen,
  worldPosNode: TslNode = positionWorld,
  worldNormalNode: TslNode = normalWorld,
) {
  const evalDamp = Fn(() => {
    const outDamp = float(0.0).toVar('dp3WetDamp');
    // Wavefront-coherent uniform fast-skip in 360Hz RAW & dry maps (0 trig ALU!)
    If(wetSheenUniform.greaterThan(0.005), () => {
      const wp = vec3(worldPosNode);
      const wn = normalize(vec3(worldNormalNode));

      // Low-frequency organic world-space moisture variation (zero UV seams across brushes)
      const w1 = sin(wp.x.mul(0.55).add(wp.z.mul(0.41))).mul(cos(wp.z.mul(0.62).sub(wp.x.mul(0.28))));
      const w2 = sin(wp.x.mul(1.75).sub(wp.z.mul(1.38)).add(wp.y.mul(0.9)));
      const patch = smoothstep(float(-0.25), float(0.68), w1.mul(0.65).add(w2.mul(0.35)));

      // Horizontal turf/ground holds stronger dew pools; vertical brick gets subtle rain sheen
      const slopeWeight = mix(float(0.58), float(1.0), smoothstep(float(0.3), float(0.85), wn.y));
      outDamp.assign(clamp(patch.mul(slopeWeight).mul(wetSheenUniform), float(0.0), float(0.85)));
    });
    return outDamp;
  });

  const damp = evalDamp();
  // Wet porous surfaces darken ~10% via internal scattering and tighten roughness sharply
  const wetAlbedo = vec3(albedoRgbNode).mul(float(1.0).sub(damp.mul(0.11)));
  const wetRough = mix(
    float(roughnessNode),
    max(float(roughnessNode).mul(0.44), float(0.15)),
    damp,
  );
  return { albedoNode: wetAlbedo, roughnessNode: wetRough, dampMask: damp };
}

/**
 * `castle1` dusty sandstone crevice darkening & roughness modulation:
 * Uses the bound `*_h.tga` height map when present (plus world-space weathered mortar fallback)
 * to settle warm ochre dust into deep stone seams while keeping raised stone faces crisp.
 */
export function buildSandstoneCreviceNodes(
  albedoRgbNode: TslNode,
  roughnessNode: TslNode,
  heightSampleNode: TslNode,
  hasHeightMapUniform: ReturnType<typeof uniform<number>>,
  dustCreviceUniform: ReturnType<typeof uniform<number>> = LOOK_PACK_UNIFORMS.uDustCrevice,
  worldPosNode: TslNode = positionWorld,
) {
  const evalCreviceWeight = Fn(() => {
    const outWeight = float(0.0).toVar('dp3DustCrevice');
    // Wavefront-coherent uniform fast-skip on `pbcup` & 360Hz RAW (0 trig ALU!)
    If(dustCreviceUniform.greaterThan(0.005), () => {
      const wp = vec3(worldPosNode);
      // Height-driven mortar cavity (low height = deep recessed seam)
      const heightCrevice = smoothstep(float(0.54), float(0.14), float(heightSampleNode));
      // Subtle procedural world-space stone weathering fallback when height map is absent
      const procWave = sin(wp.x.mul(2.4).add(wp.z.mul(1.9)))
        .mul(cos(wp.y.mul(3.1).sub(wp.x.mul(1.2))))
        .mul(0.5)
        .add(0.5);
      const procCrevice = smoothstep(float(0.42), float(0.85), procWave).mul(0.55);

      const crevice = mix(procCrevice, heightCrevice, hasHeightMapUniform);
      outWeight.assign(clamp(crevice.mul(dustCreviceUniform), float(0.0), float(0.65)));
    });
    return outWeight;
  });

  const weight = evalCreviceWeight();
  // Subtle warm-ochre crevice shading + dry dusty roughness boost inside joints
  const dustedAlbedo = vec3(albedoRgbNode).mul(
    mix(vec3(1.0, 1.0, 1.0), vec3(0.78, 0.71, 0.6), weight.mul(0.52)),
  );
  const dustedRough = clamp(
    float(roughnessNode).add(weight.mul(0.19)).sub(dustCreviceUniform.sub(weight).mul(0.04)),
    float(0.06),
    float(0.98),
  );
  return { albedoNode: dustedAlbedo, roughnessNode: dustedRough, creviceMask: weight };
}

/**
 * `midnight2` crisp water reflection bias:
 * Tightens water roughness and adds a subtle moonlit Fresnel sheen boost.
 */
export function buildWaterReflectionBiasNode(
  roughnessNode: TslNode,
  perturbedViewNormalNode: TslNode,
  waterReflectBiasUniform: ReturnType<typeof uniform<number>> = LOOK_PACK_UNIFORMS.uWaterReflectBias,
) {
  const bias = clamp(waterReflectBiasUniform, float(0.0), float(1.0));
  const waterRough = clamp(float(roughnessNode).sub(bias.mul(0.06)), float(0.05), float(0.24));
  const ndotv = clamp(abs(dot(normalize(vec3(perturbedViewNormalNode)), positionViewDirection)), float(0.0), float(1.0));
  const fresnel = pow(max(float(1.0).sub(ndotv), float(1e-5)), float(4.0));
  const moonSheen = vec3(0.52, 0.68, 0.92).mul(fresnel.mul(bias).mul(0.16));
  return { roughnessNode: waterRough, emissiveBoost: moonSheen };
}

export interface WorldLookPackModifierInputs {
  surfaceClass: WorldSurfaceClass;
  albedoRgb: TslNode;
  baseRoughness: TslNode;
  perturbedViewNormal: TslNode;
  heightSample: TslNode;
  hasHeightMap: ReturnType<typeof uniform<number>>;
  camDist: TslNode;
}

export interface WorldLookPackModifierOutputs {
  albedoNode: ReturnType<typeof vec3>;
  roughnessNode: ReturnType<typeof clamp>;
  emissiveBoostNode: ReturnType<typeof vec3>;
}

/**
 * Unified drop-in Look Pack 2.0 + Kaplanyan Specular AA node modifier for `worldMaterials.ts`.
 * Applies map-responsive surface class shading (snow luminance cap + glints, wet brick/turf
 * sheen, sandstone crevices, water reflection bias) followed by zero-shimmer Specular AA!
 */
export function buildWorldLookPackModifiers(
  inputs: WorldLookPackModifierInputs,
): WorldLookPackModifierOutputs {
  let albedo = vec3(inputs.albedoRgb);
  let rough = float(inputs.baseRoughness);
  let emissiveBoost = vec3(0.0, 0.0, 0.0);

  if (inputs.surfaceClass === 'snow') {
    albedo = vec3(buildSnowLuminanceCapNode(albedo));
    const glint = buildSnowMicroGlintNode(inputs.camDist);
    rough = clamp(rough.add(glint.roughnessDelta), float(0.08), float(0.98));
    emissiveBoost = vec3(emissiveBoost.add(glint.emissiveSparkle));
  } else if (
    inputs.surfaceClass === 'brick' ||
    inputs.surfaceClass === 'stone' ||
    inputs.surfaceClass === 'concrete'
  ) {
    const wet = buildWetSheenNodes(albedo, rough);
    albedo = vec3(wet.albedoNode);
    rough = float(wet.roughnessNode);

    const dust = buildSandstoneCreviceNodes(
      albedo,
      rough,
      inputs.heightSample,
      inputs.hasHeightMap,
    );
    albedo = vec3(dust.albedoNode);
    rough = float(dust.roughnessNode);
  } else if (inputs.surfaceClass === 'turf') {
    const wet = buildWetSheenNodes(albedo, rough);
    albedo = vec3(wet.albedoNode);
    rough = float(wet.roughnessNode);
  } else if (inputs.surfaceClass === 'water') {
    const water = buildWaterReflectionBiasNode(rough, inputs.perturbedViewNormal);
    rough = float(water.roughnessNode);
    emissiveBoost = vec3(emissiveBoost.add(water.emissiveBoost));
  }

  // Always apply Kaplanyan Specular AA last so all micro-detail & surface mods stay shimmer-free!
  const finalRough = buildKaplanyanSpecularAaNode(rough, inputs.perturbedViewNormal);

  return {
    albedoNode: albedo,
    roughnessNode: finalRough,
    emissiveBoostNode: emissiveBoost,
  };
}

// ============================================================================
// Pure CPU Reference Helpers (for Deterministic Vitest Coverage)
// ============================================================================

/**
 * CPU reference for Kaplanyan screen-space normal-variance Specular AA roughness filtering.
 */
export function computeKaplanyanSpecularAaRoughness(
  baseRoughness: number,
  normalVariance: number,
  specAaStrength = 1.0,
): number {
  const r = Math.max(0.06, Math.min(0.98, baseRoughness));
  const variance = Math.max(0, normalVariance);
  const strength = Math.max(0, specAaStrength);
  const kernelRoughness2 = Math.min(variance * 0.5 * strength, 0.18);
  const filteredAlpha2 = Math.max(0.0036, Math.min(0.9604, r * r + kernelRoughness2));
  return Math.max(0.06, Math.min(0.98, Math.sqrt(filteredAlpha2)));
}

/**
 * CPU reference for `buildSnowLuminanceCapNode` (soft-knee Rec.709 luminance ceiling).
 */
export function applySnowLuminanceCapCpu(rgb: RgbTuple, snowLumaCap: number): RgbTuple {
  const luma = rec709Luminance(rgb);
  const cap = Math.max(0.45, Math.min(1.0, snowLumaCap));
  const excess = Math.max(0, luma - cap);
  const targetLuma = cap + (excess / (1 + excess * 3.5)) * 0.12;
  const scale = Math.min(1, targetLuma / Math.max(luma, 1e-4));
  return [rgb[0] * scale, rgb[1] * scale, rgb[2] * scale];
}
