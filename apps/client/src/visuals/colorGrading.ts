import * as THREE from 'three/webgpu';
import {
  Fn,
  agxToneMapping,
  clamp,
  dot,
  float,
  max,
  min,
  toOutputColorSpace,
  uniform,
  vec3,
  vec4,
} from 'three/tsl';

export type QualityPreset = 'esports' | 'ultra' | 'raw';

export type ToneMappingLane = 'neutral_pbr' | 'agx_punchy_fused';

export type RgbTuple = [number, number, number];

/** Exact Three.js r175 TSL `NodeRepresentation` type without deep internal imports. */
export type TslNodeInput = Parameters<typeof agxToneMapping>[0];

/**
 * ASC CDL v1.2 + Paint-Safe Vibrance grading parameters fused into the
 * single ULTRA fullscreen PostProcessing quad (zero extra render targets).
 */
export interface CdlGradeParams {
  /** Per-channel linear gain (neutral = [1, 1, 1]). */
  slope: RgbTuple;
  /** Per-channel shadow lift/offset (neutral = [0, 0, 0]). */
  offset: RgbTuple;
  /** Per-channel contrast exponent (AgX-Punchy baseline ~1.20-1.24). */
  power: RgbTuple;
  /** Rec.709 luminance-preserving saturation multiplier (AgX-Punchy baseline ~1.20). */
  saturation: number;
  /** Chroma-protected vibrance boost: enriches muted world tones while keeping saturated team paint hue-pure. */
  vibrance: number;
  /** Exposure calibration multiplier for AgX so toggling [F2] ESPORTS <-> ULTRA preserves mid-gray brightness. */
  agxExposureScale: number;
}

export interface ColorGradeUniforms {
  uExposure: ReturnType<typeof uniform<number>>;
  uAgxExposureScale: ReturnType<typeof uniform<number>>;
  uCdlSlope: ReturnType<typeof uniform<THREE.Vector3>>;
  uCdlOffset: ReturnType<typeof uniform<THREE.Vector3>>;
  uCdlPower: ReturnType<typeof uniform<THREE.Vector3>>;
  uSaturation: ReturnType<typeof uniform<number>>;
  uVibrance: ReturnType<typeof uniform<number>>;
}

/**
 * Calibrated AgX-Punchy baseline matching NeutralToneMapping's 0.18 mid-gray luminance
 * (~0.425 sRGB) while preserving vibrant, hue-pure red/blue/purple/yellow paintballs.
 */
export const DEFAULT_CDL_GRADE: Readonly<CdlGradeParams> = Object.freeze<CdlGradeParams>({
  slope: [1.03, 1.03, 1.03],
  offset: [-0.002, -0.002, -0.002],
  power: [1.21, 1.21, 1.21],
  saturation: 1.21,
  vibrance: 0.09,
  agxExposureScale: 0.94,
});

/**
 * Reference HDR-lit linear Rec.709 team paint swatches (red, blue, purple, yellow)
 * used to verify hue fidelity and zero ACES yellow->peach / blue->purple skew.
 */
export const DP2_TEAM_PAINT_LINEAR: Readonly<Record<'red' | 'blue' | 'purple' | 'yellow', RgbTuple>> =
  Object.freeze({
    red: [1.1, 0.08, 0.08],
    blue: [0.06, 0.36, 1.15],
    purple: [0.65, 0.09, 1.12],
    yellow: [1.2, 1.05, 0.04],
  });

/**
 * Returns the Three.js renderer tone mapping constant for each DP3 quality preset:
 * - `esports` & `raw`: `THREE.NeutralToneMapping` (Khronos PBR Neutral — zero yellow->peach
 *   or blue->purple paint skew, ~0.02ms faster than ACES, direct MSAA with zero post passes).
 * - `ultra`: `THREE.AgXToneMapping` (filmic highlight roll-off, paired with our fused
 *   AgX-Punchy CDL + vibrance quad in `PostProcessing` and clean fallback if post is unavailable).
 */
export function getToneMappingForPreset(preset: QualityPreset): THREE.ToneMapping {
  return preset === 'ultra' ? THREE.AgXToneMapping : THREE.NeutralToneMapping;
}

export function getToneMappingLaneName(preset: QualityPreset): ToneMappingLane {
  return preset === 'ultra' ? 'agx_punchy_fused' : 'neutral_pbr';
}

export function createColorGradeUniforms(
  initial: Partial<CdlGradeParams> = {},
  exposure = 1.06,
): ColorGradeUniforms {
  const slope = initial.slope ?? DEFAULT_CDL_GRADE.slope;
  const offset = initial.offset ?? DEFAULT_CDL_GRADE.offset;
  const power = initial.power ?? DEFAULT_CDL_GRADE.power;
  return {
    uExposure: uniform(exposure),
    uAgxExposureScale: uniform(initial.agxExposureScale ?? DEFAULT_CDL_GRADE.agxExposureScale),
    uCdlSlope: uniform(new THREE.Vector3(slope[0], slope[1], slope[2])),
    uCdlOffset: uniform(new THREE.Vector3(offset[0], offset[1], offset[2])),
    uCdlPower: uniform(new THREE.Vector3(power[0], power[1], power[2])),
    uSaturation: uniform(initial.saturation ?? DEFAULT_CDL_GRADE.saturation),
    uVibrance: uniform(initial.vibrance ?? DEFAULT_CDL_GRADE.vibrance),
  };
}

/**
 * Singleton live grading uniforms shared by ULTRA bloom-only & ULTRA+GTAO PostProcessing
 * quads so switching maps updates grades in O(1) with ZERO WGSL shader recompiles.
 */
export const GLOBAL_COLOR_GRADE_UNIFORMS: ColorGradeUniforms = createColorGradeUniforms(
  DEFAULT_CDL_GRADE,
  1.06,
);

/**
 * Updates live ULTRA grading uniforms in place (0 allocations, 0 shader recompiles).
 */
export function updateColorGradeUniforms(
  grade: CdlGradeParams,
  exposure?: number,
  target: ColorGradeUniforms = GLOBAL_COLOR_GRADE_UNIFORMS,
): void {
  if (exposure !== undefined && Number.isFinite(exposure)) {
    target.uExposure.value = Math.max(0.25, Math.min(2.5, exposure));
  }
  target.uAgxExposureScale.value = Math.max(0.5, Math.min(1.5, grade.agxExposureScale));
  target.uCdlSlope.value.set(
    Math.max(0.5, grade.slope[0]),
    Math.max(0.5, grade.slope[1]),
    Math.max(0.5, grade.slope[2]),
  );
  target.uCdlOffset.value.set(
    Math.max(-0.25, Math.min(0.25, grade.offset[0])),
    Math.max(-0.25, Math.min(0.25, grade.offset[1])),
    Math.max(-0.25, Math.min(0.25, grade.offset[2])),
  );
  target.uCdlPower.value.set(
    Math.max(0.5, Math.min(2.0, grade.power[0])),
    Math.max(0.5, Math.min(2.0, grade.power[1])),
    Math.max(0.5, Math.min(2.0, grade.power[2])),
  );
  target.uSaturation.value = Math.max(0.0, Math.min(2.0, grade.saturation));
  target.uVibrance.value = Math.max(-0.5, Math.min(0.5, grade.vibrance));
}

export function setColorGradeExposure(
  exposure: number,
  target: ColorGradeUniforms = GLOBAL_COLOR_GRADE_UNIFORMS,
): void {
  if (Number.isFinite(exposure)) {
    target.uExposure.value = Math.max(0.25, Math.min(2.5, exposure));
  }
}

/**
 * Configures renderer tone mapping & exposure for the active preset + keeps the
 * live ULTRA color-grade exposure uniform in sync.
 */
export function applyToneMappingForPreset(
  renderer: Pick<THREE.WebGPURenderer, 'toneMapping' | 'toneMappingExposure'>,
  preset: QualityPreset,
  exposure?: number,
  gradeUniforms: ColorGradeUniforms = GLOBAL_COLOR_GRADE_UNIFORMS,
): ToneMappingLane {
  renderer.toneMapping = getToneMappingForPreset(preset);
  if (exposure !== undefined && Number.isFinite(exposure)) {
    renderer.toneMappingExposure = exposure;
    setColorGradeExposure(exposure, gradeUniforms);
  } else {
    setColorGradeExposure(renderer.toneMappingExposure, gradeUniforms);
  }
  return getToneMappingLaneName(preset);
}

/**
 * Builds the fused ULTRA fullscreen output TSL node:
 *   HDR linear scene (+ GTAO + Bloom)
 *     -> Three.js r175 native `agxToneMapping(hdrRgb, uExposure * uAgxExposureScale)`
 *     -> Branchless NaN-safe AgX-Punchy ASC CDL (slope, offset, power)
 *     -> Rec.709 luminance-preserving saturation + chroma-protected paint-safe vibrance
 *     -> `toOutputColorSpace` (linear -> sRGB OETF via PostProcessing context)
 *
 * Designed to be assigned to `pp.outputNode` with `pp.outputColorTransform = false`
 * so everything runs inside the existing single fullscreen quad with 0 extra render targets!
 */
export function buildUltraAgxPunchyGradeNode(
  hdrColorNode: TslNodeInput,
  gradeUniforms: ColorGradeUniforms = GLOBAL_COLOR_GRADE_UNIFORMS,
) {
  const fusedGrade = Fn(() => {
    const src = vec4(hdrColorNode);
    // Clamp negative bloom/AO noise before log2 inside AgX to guarantee zero WGSL NaNs
    const hdrRgb = max(src.rgb, vec3(0.0, 0.0, 0.0));
    const effExposure = gradeUniforms.uExposure.mul(gradeUniforms.uAgxExposureScale);

    // 1. Native Three.js r175 AgX tone mapping -> display-linear Rec.709 [0, 1]
    const agxLinear = vec3(agxToneMapping(hdrRgb, effExposure)).toVar('dp3AgxLinear');

    // 2. Branchless NaN-proof ASC CDL v1.2 (slope -> offset -> power)
    const cdlBase = max(
      agxLinear.mul(gradeUniforms.uCdlSlope).add(gradeUniforms.uCdlOffset),
      vec3(1e-6, 1e-6, 1e-6),
    );
    const cdlPowered = cdlBase.pow(gradeUniforms.uCdlPower).toVar('dp3CdlPow');

    // 3. Rec.709 luminance-preserving saturation + chroma-protected paint-safe vibrance:
    //    Muted architectural tones get full vibrance enrichment while already-vivid
    //    red/blue/purple/yellow paintballs stay razor-pure with zero channel clipping.
    const luma = dot(cdlPowered, vec3(0.2126, 0.7152, 0.0722));
    const maxCh = max(cdlPowered.r, max(cdlPowered.g, cdlPowered.b));
    const minCh = min(cdlPowered.r, min(cdlPowered.g, cdlPowered.b));
    const chroma = clamp(maxCh.sub(minCh), float(0.0), float(1.0));
    const satGain = gradeUniforms.uSaturation.add(
      gradeUniforms.uVibrance.mul(float(1.0).sub(chroma)),
    );
    const gradedLinear = clamp(
      vec3(luma, luma, luma).add(cdlPowered.sub(vec3(luma, luma, luma)).mul(satGain)),
      float(0.0),
      float(1.0),
    );

    return vec4(gradedLinear, float(1.0));
  });

  // Convert display-linear Rec.709 to active renderer output color space (sRGB OETF)
  // exactly once inside the single PostProcessing fullscreen quad.
  return toOutputColorSpace(fusedGrade());
}

/**
 * Wires the fused AgX-Punchy CDL + vibrance node directly onto a Three.js `PostProcessing`
 * instance (`outputColorTransform = false`, 0 extra render targets, 0 double tonemapping).
 */
export function attachUltraColorGradeToPostProcessing(
  pp: THREE.PostProcessing,
  hdrColorNode: TslNodeInput,
  gradeUniforms: ColorGradeUniforms = GLOBAL_COLOR_GRADE_UNIFORMS,
): THREE.PostProcessing {
  pp.outputColorTransform = false;
  pp.outputNode = buildUltraAgxPunchyGradeNode(hdrColorNode, gradeUniforms);
  pp.needsUpdate = true;
  return pp;
}

// ============================================================================
// Pure CPU Reference Color-Science Evaluators (1:1 Parity with TSL/WGSL)
// Used by `tests/visuals.test.ts` to verify hue purity, monotonicity & parity!
// ============================================================================

const LINEAR_SRGB_TO_REC2020: readonly [RgbTuple, RgbTuple, RgbTuple] = [
  [0.6274039, 0.0690973, 0.0163914],
  [0.329283, 0.9195404, 0.0880133],
  [0.0433131, 0.0113623, 0.8955953],
];

const LINEAR_REC2020_TO_SRGB: readonly [RgbTuple, RgbTuple, RgbTuple] = [
  [1.660491, -0.1245505, -0.0181508],
  [-0.5876411, 1.1328999, -0.1005789],
  [-0.0728499, -0.0083494, 1.1187297],
];

const AGX_INSET_MATRIX: readonly [RgbTuple, RgbTuple, RgbTuple] = [
  [0.856627153315983, 0.137318972929847, 0.11189821299995],
  [0.0951212405381588, 0.761241990602591, 0.0767994186031903],
  [0.0482516061458583, 0.101439036467562, 0.811302368396859],
];

const AGX_OUTSET_MATRIX: readonly [RgbTuple, RgbTuple, RgbTuple] = [
  [1.1271005818144368, -0.1413297634984383, -0.14132976349843826],
  [-0.11060664309660323, 1.157823702216272, -0.11060664309660294],
  [-0.016493938717834573, -0.016493938717834257, 1.2519364065950405],
];

const AGX_MIN_EV = -12.47393;
const AGX_MAX_EV = 4.026069;

function mulColMajorMat3(m: readonly [RgbTuple, RgbTuple, RgbTuple], v: RgbTuple): RgbTuple {
  return [
    m[0][0] * v[0] + m[1][0] * v[1] + m[2][0] * v[2],
    m[0][1] * v[0] + m[1][1] * v[1] + m[2][1] * v[2],
    m[0][2] * v[0] + m[1][2] * v[1] + m[2][2] * v[2],
  ];
}

function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

function agxContrastPoly(x: number): number {
  const x2 = x * x;
  const x4 = x2 * x2;
  return (
    15.5 * x4 * x2 -
    40.14 * x4 * x +
    31.96 * x4 -
    6.868 * x2 * x +
    0.4298 * x2 +
    0.1191 * x -
    0.00232
  );
}

export function rec709Luminance(rgb: RgbTuple): number {
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}

export function linearToSrgbChannel(c: number): number {
  const clamped = clamp01(c);
  return clamped <= 0.0031308 ? clamped * 12.92 : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
}

export function linearToSrgbRgb(rgb: RgbTuple): RgbTuple {
  return [
    linearToSrgbChannel(rgb[0]),
    linearToSrgbChannel(rgb[1]),
    linearToSrgbChannel(rgb[2]),
  ];
}

/**
 * Exact Khronos PBR Neutral tone mapping operator (matches Three.js r175 `neutralToneMapping`).
 */
export function evalNeutralToneMappingRgb(rgb: RgbTuple, exposure = 1.0): RgbTuple {
  const startCompression = 0.8 - 0.04;
  const desaturation = 0.15;

  let r = Math.max(0, rgb[0]) * exposure;
  let g = Math.max(0, rgb[1]) * exposure;
  let b = Math.max(0, rgb[2]) * exposure;

  const x = Math.min(r, g, b);
  const offset = x < 0.08 ? x - 6.25 * x * x : 0.04;
  r -= offset;
  g -= offset;
  b -= offset;

  const peak = Math.max(r, g, b);
  if (peak < startCompression) {
    return [clamp01(r), clamp01(g), clamp01(b)];
  }

  const d = 1 - startCompression;
  const newPeak = 1 - (d * d) / (peak + d - startCompression);
  const scale = newPeak / peak;
  r *= scale;
  g *= scale;
  b *= scale;

  const t = 1 - 1 / (desaturation * (peak - newPeak) + 1);
  return [
    clamp01(r + (newPeak - r) * t),
    clamp01(g + (newPeak - g) * t),
    clamp01(b + (newPeak - b) * t),
  ];
}

/**
 * Exact Three.js r175 AgX tone mapping operator (returns display-linear Rec.709 in [0, 1]).
 */
export function evalAgxToneMappingRgb(rgb: RgbTuple, exposure = 1.0): RgbTuple {
  const exposed: RgbTuple = [
    Math.max(0, rgb[0]) * exposure,
    Math.max(0, rgb[1]) * exposure,
    Math.max(0, rgb[2]) * exposure,
  ];
  const rec2020 = mulColMajorMat3(LINEAR_SRGB_TO_REC2020, exposed);
  const inset = mulColMajorMat3(AGX_INSET_MATRIX, rec2020);
  const logNorm: RgbTuple = [
    clamp01((Math.log2(Math.max(inset[0], 1e-10)) - AGX_MIN_EV) / (AGX_MAX_EV - AGX_MIN_EV)),
    clamp01((Math.log2(Math.max(inset[1], 1e-10)) - AGX_MIN_EV) / (AGX_MAX_EV - AGX_MIN_EV)),
    clamp01((Math.log2(Math.max(inset[2], 1e-10)) - AGX_MIN_EV) / (AGX_MAX_EV - AGX_MIN_EV)),
  ];
  const curved: RgbTuple = [
    agxContrastPoly(logNorm[0]),
    agxContrastPoly(logNorm[1]),
    agxContrastPoly(logNorm[2]),
  ];
  const outset = mulColMajorMat3(AGX_OUTSET_MATRIX, curved);
  const linearized: RgbTuple = [
    Math.pow(Math.max(0, outset[0]), 2.2),
    Math.pow(Math.max(0, outset[1]), 2.2),
    Math.pow(Math.max(0, outset[2]), 2.2),
  ];
  const srgbLin = mulColMajorMat3(LINEAR_REC2020_TO_SRGB, linearized);
  return [clamp01(srgbLin[0]), clamp01(srgbLin[1]), clamp01(srgbLin[2])];
}

/**
 * Exact CPU parity implementation of `buildUltraAgxPunchyGradeNode` (returns display-linear RGB in [0, 1]).
 */
export function evalAgxPunchyCdlRgb(
  rgb: RgbTuple,
  grade: CdlGradeParams = DEFAULT_CDL_GRADE,
  exposure = 1.06,
): RgbTuple {
  const agx = evalAgxToneMappingRgb(rgb, exposure * grade.agxExposureScale);
  const cdl: RgbTuple = [
    Math.pow(Math.max(1e-6, agx[0] * grade.slope[0] + grade.offset[0]), grade.power[0]),
    Math.pow(Math.max(1e-6, agx[1] * grade.slope[1] + grade.offset[1]), grade.power[1]),
    Math.pow(Math.max(1e-6, agx[2] * grade.slope[2] + grade.offset[2]), grade.power[2]),
  ];
  const luma = rec709Luminance(cdl);
  const maxCh = Math.max(cdl[0], cdl[1], cdl[2]);
  const minCh = Math.min(cdl[0], cdl[1], cdl[2]);
  const chroma = clamp01(maxCh - minCh);
  const satGain = grade.saturation + grade.vibrance * (1 - chroma);
  return [
    clamp01(luma + (cdl[0] - luma) * satGain),
    clamp01(luma + (cdl[1] - luma) * satGain),
    clamp01(luma + (cdl[2] - luma) * satGain),
  ];
}

/**
 * Computes HSV hue angle in degrees [0, 360) for a linear or sRGB color triplet.
 */
export function rgbHueDegrees(rgb: RgbTuple): number {
  const [r, g, b] = rgb;
  const mx = Math.max(r, g, b);
  const mn = Math.min(r, g, b);
  const delta = mx - mn;
  if (delta < 1e-6) return 0;
  let h =
    mx === r ? ((g - b) / delta) % 6 : mx === g ? (b - r) / delta + 2 : (r - g) / delta + 4;
  h *= 60;
  if (h < 0) h += 360;
  return h;
}

/**
 * Shortest circular hue difference in degrees [0, 180].
 */
export function angularHueDeltaDeg(a: number, b: number): number {
  const diff = Math.abs(a - b) % 360;
  return diff > 180 ? 360 - diff : diff;
}
