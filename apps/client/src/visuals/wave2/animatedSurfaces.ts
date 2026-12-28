import * as THREE from 'three/webgpu';
import {
  Fn,
  If,
  clamp,
  cos,
  dot,
  float,
  min,
  sin,
  time,
  uniform,
  vec2,
  vec3,
  type NodeRepresentation,
  type ShaderNodeObject,
} from 'three/tsl';
import { SURF_FLOWING, SURF_LIGHT, SURF_WARP } from '@dp3/bsp';

// ============================================================================
// Round 6 Lane M — Authentic DP2 Quake 2 SURF_WARP / SURF_FLOWING &
// Emissive Torch / Lamp Breathing (WebGPU / TSL, Zero Recompiles, Zero Alloc)
//
// Invariants:
// - Strictly `'three/webgpu'` + `'three/tsl'` + `'@dp3/bsp'`.
// - ZERO top-level `If(...)`: all `If(...)` live strictly inside `Fn(...)`!
// - Pure uniform-space branch guards (`uAnimSurfaceQuality > 0.001`) so:
//   - `360Hz RAW` pays 0 animation ALU (exact `baseUv` & constant `1.0` flicker).
//   - Dawn WGSL uniformity analysis proves `dFdx`/`dFdy` and `textureSample`
//     remain 100% valid in uniform control flow!
// ============================================================================

export type AnimatedSurfacePreset = 'esports' | 'ultra' | 'raw';

export type AnimatedSurfaceKind = 'none' | 'warp_water' | 'flowing_water' | 'torch' | 'lamp';

export interface AnimatedSurfaceClassification {
  /** Quake 2 `SURF_WARP` or liquid surface (`water1..7`, `slime`, `lava`, `waterfall`, `river`, `moat`). */
  warpWater: boolean;
  /** Quake 2 `SURF_FLOWING` or directional stream/waterfall surface (`waterfall`, `river`, `stream`). */
  flowing: boolean;
  /** Warm organic flame/torch surface (`castle1` `lit3_4`, `torch`, `fire`, `flame`, `brazier`, `lava`). */
  torchFlicker: boolean;
  /** Steady floodlight / base lamp / practical fixture (`midnight2` `lit2_2`/`lit3_3`/`p_lt1`/`b_lt1`, `isLight`). */
  lampHum: boolean;
  /** True if any animated UV or emissive breathing applies to this surface. */
  isAnimated: boolean;
  /** Dominant semantic classification tag. */
  kind: AnimatedSurfaceKind;
}

export interface AnimatedWaterUvParams {
  /** Enables stronger directional `SURF_FLOWING` current drift (default `false` -> gentle pond ripple). */
  flowing?: boolean;
  /** Sinusoidal `SURF_WARP` UV ripple amplitude (default `0.032`). */
  warpAmplitude?: number;
  /** Primary wave phase speed in rad/s (default `1.85`). */
  warpSpeed?: number;
  /** Spatial wave frequency in rad per UV tile (default `5.2`). */
  warpFrequency?: number;
  /** Linear UV drift along U in tiles/sec (defaults to `-0.14` flowing, `-0.025` pond). */
  flowSpeedU?: number;
  /** Linear UV drift along V in tiles/sec (defaults to `-0.03` flowing, `0.0` pond). */
  flowSpeedV?: number;
  /** Optional override time node (defaults to `three/tsl` `time`). */
  timeNode?: NodeRepresentation;
}

export interface AnimatedEmissiveFlickerParams {
  /** `'torch'` (`±14%` multi-harmonic flame breathing) or `'lamp'` (`±3%` subtle fixture hum). */
  mode?: 'torch' | 'lamp';
  /** Modulation amplitude around `1.0` (defaults to `0.14` for `'torch'`, `0.03` for `'lamp'`). */
  amplitude?: number;
  /** Speed multiplier (default `1.0`). */
  speed?: number;
  /** Optional override time node (defaults to `three/tsl` `time`). */
  timeNode?: NodeRepresentation;
}

// ============================================================================
// LIVE QUALITY UNIFORM (ZERO SHADER RECOMPILES ON [F2] PRESET SWITCHING)
// ============================================================================

const uAnimSurfaceQuality = uniform(1.0);
let currentAnimatedSurfacePreset: AnimatedSurfacePreset = 'esports';

export function setAnimatedSurfaceQuality(preset: AnimatedSurfacePreset): void {
  currentAnimatedSurfacePreset = preset;
  if (preset === 'raw') {
    uAnimSurfaceQuality.value = 0.0;
  } else if (preset === 'ultra') {
    uAnimSurfaceQuality.value = 1.15;
  } else {
    uAnimSurfaceQuality.value = 1.0;
  }
}

export function getAnimatedSurfaceQuality(): AnimatedSurfacePreset {
  return currentAnimatedSurfacePreset;
}

export function getAnimatedSurfaceQualityUniform(): ReturnType<typeof uniform<number>> {
  return uAnimSurfaceQuality;
}

// ============================================================================
// SURFACE CLASSIFICATION (GROUNDED IN REAL DP2 BSP TEXTURES & FLAGS)
// ============================================================================

const WATER_OR_SLIME_RE =
  /(^|\/|[_-])(water\d*|waterfall\d*|slime\d*|acid\d*|river\d*|moat\d*|pool\d*|pond\d*|lake\d*|ocean\d*|sea\d*|stream\d*|creek\d*|brook\d*)($|[_.-])/;
const LAVA_RE = /(^|\/|[_-])lava\d*($|[_.-])/;
const FLOWING_RE = /(waterfall|river|stream|creek|brook|flow|current|conveyor|scroll)/;
const TORCH_RE = /(lit3_4|torch|flame|fire|brazier|ember|candle|lantern|bonfire)/;
const LAMP_RE =
  /(^|\/|[_-])(lit\d+_\d+|[pbry]_lt\d*|flood\w*|lamp\w*|light\d*|beacon\w*|neon\w*|bulb\w*|spot\d*|synth_emissive)($|[_.-])/;

/**
 * Classifies a DP2/Quake 2 world brush material into animated liquid (`SURF_WARP` / `SURF_FLOWING`)
 * and emissive breathing (`torchFlicker` / `lampHum`) categories.
 *
 * Properly prevents emissive water surfaces (e.g., `castle1`'s `pball/water7`, which carries
 * `SURF_LIGHT | SURF_WARP | SURF_FLOWING`) from misclassifying as a flickering lamp or torch!
 */
export function classifyAnimatedSurface(
  texName: string,
  isLight = false,
  surfaceFlags = 0,
): AnimatedSurfaceClassification {
  const n = (texName ?? '').replace(/\\/g, '/').toLowerCase();
  const hasWarpFlag = (surfaceFlags & SURF_WARP) !== 0;
  const hasFlowFlag = (surfaceFlags & SURF_FLOWING) !== 0;
  const hasLightFlag = (surfaceFlags & SURF_LIGHT) !== 0;

  const isWaterOrSlime = WATER_OR_SLIME_RE.test(n);
  const isLava = LAVA_RE.test(n);

  const warpWater = hasWarpFlag || isWaterOrSlime || isLava;
  const flowing = hasFlowFlag || FLOWING_RE.test(n);

  // Water/slime faces (like castle1 water7) never flicker like torches or hum like lamps
  const torchFlicker = !isWaterOrSlime && (isLava || TORCH_RE.test(n));
  const lampHum =
    !isWaterOrSlime &&
    !torchFlicker &&
    (Boolean(isLight) || (hasLightFlag && !hasWarpFlag) || LAMP_RE.test(n));

  let kind: AnimatedSurfaceKind = 'none';
  if (warpWater) {
    kind = flowing ? 'flowing_water' : 'warp_water';
  } else if (torchFlicker) {
    kind = 'torch';
  } else if (lampHum) {
    kind = 'lamp';
  }

  return {
    warpWater,
    flowing,
    torchFlicker,
    lampHum,
    isAnimated: warpWater || flowing || torchFlicker || lampHum,
    kind,
  };
}

// ============================================================================
// TSL NODE BUILDERS (100% Fn()-SAFE & DAWN UNIFORM-CONTROL-FLOW VALID!)
// ============================================================================

/**
 * Classic Quake 2 / DP2 sinusoidal `SURF_WARP` ripple + gentle `SURF_FLOWING` drift.
 *
 * - Pure `Fn()`-encapsulated TSL: safe both standalone and inside `evaluateWorldShade`.
 * - Uniform-guarded by `uAnimSurfaceQuality > 0.001`: executes 0 ripple ALU in `360Hz RAW`
 *   while keeping control flow 100% uniform for WebGPU Dawn validation!
 */
export function buildAnimatedWaterUvNode(
  baseUv: NodeRepresentation,
  params?: AnimatedWaterUvParams,
): ShaderNodeObject<THREE.Node> {
  const isFlowing = Boolean(params?.flowing);
  const amp = params?.warpAmplitude ?? 0.032;
  const speed = params?.warpSpeed ?? 1.85;
  const freq = params?.warpFrequency ?? 5.2;
  const flowU = params?.flowSpeedU ?? (isFlowing ? -0.14 : -0.025);
  const flowV = params?.flowSpeedV ?? (isFlowing ? -0.03 : 0.0);
  const tNode = params?.timeNode !== undefined ? float(params.timeNode) : time;

  const evalWaterUv = Fn(([inUv]: [ShaderNodeObject<THREE.Node>]) => {
    const outUv = vec2(inUv).toVar('dp3AnimWaterUv');

    If(uAnimSurfaceQuality.greaterThan(0.001), () => {
      const q = clamp(uAnimSurfaceQuality, float(0.0), float(1.25));
      const flowScale = min(q, float(1.0));
      const driftedU = outUv.x.add(tNode.mul(flowU).mul(flowScale));
      const driftedV = outUv.y.add(tNode.mul(flowV).mul(flowScale));

      // Classic Q2 cross-axis SURF_WARP sinusoidal ripple + subtle second harmonic
      const warpU = sin(driftedV.mul(freq).add(tNode.mul(speed)))
        .mul(0.75)
        .add(cos(driftedU.mul(freq * 0.65).sub(tNode.mul(speed * 0.72))).mul(0.25))
        .mul(amp)
        .mul(q);
      const warpV = sin(driftedU.mul(freq).add(tNode.mul(speed * 1.07)))
        .mul(0.75)
        .add(sin(driftedV.mul(freq * 0.62).add(tNode.mul(speed * 0.81))).mul(0.25))
        .mul(amp)
        .mul(q);

      outUv.assign(vec2(driftedU.add(warpU), driftedV.add(warpV)));
    });

    return outUv;
  });

  return evalWaterUv(vec2(baseUv));
}

/**
 * Warm organic multi-harmonic torch breathing (`±14%` on `castle1` torches, spatially phased by
 * `worldPos` so adjacent torches never pulse in lockstep!) + subtle steady lamp hum (`±3%` on
 * `midnight2`/`blitz` fixtures).
 *
 * - Strictly returns constant `1.0` with 0 animation ALU in `360Hz RAW` (`uAnimSurfaceQuality === 0`).
 * - Pure `Fn()`-encapsulated TSL with pure-uniform `If(...)` guard -> 100% WebGPU Dawn valid!
 */
export function buildAnimatedEmissiveFlickerNode(
  worldPos: NodeRepresentation,
  params?: AnimatedEmissiveFlickerParams,
): ShaderNodeObject<THREE.Node> {
  const mode = params?.mode ?? 'lamp';
  const defaultAmp = mode === 'torch' ? 0.14 : 0.03;
  const amp = Math.max(0, Math.min(0.45, params?.amplitude ?? defaultAmp));
  const speed = params?.speed ?? 1.0;
  const tNode = params?.timeNode !== undefined ? float(params.timeNode) : time;

  const evalFlicker = Fn(([posW]: [ShaderNodeObject<THREE.Node>]) => {
    const factor = float(1.0).toVar('dp3EmissiveBreath');

    If(uAnimSurfaceQuality.greaterThan(0.001), () => {
      // Smooth irrational spatial phase keeps each torch brush internally coherent
      // while desynchronizing adjacent torches 3-12m apart so none pulse in lockstep!
      const phase = dot(posW, vec3(0.37, 0.53, 0.29));
      const enable = clamp(uAnimSurfaceQuality, float(0.0), float(1.0));

      if (mode === 'torch') {
        // 3 incommensurate harmonics (weights sum to 1.0 -> strictly bounded within ±amp!)
        const w1 = sin(tNode.mul(2.7 * speed).add(phase));
        const w2 = sin(tNode.mul(6.3 * speed).add(phase.mul(1.73)).add(1.1));
        const w3 = cos(tNode.mul(13.1 * speed).sub(phase.mul(2.41)).add(2.3));
        const wave = w1.mul(0.52).add(w2.mul(0.32)).add(w3.mul(0.16));
        factor.assign(float(1.0).add(wave.mul(amp).mul(enable)));
      } else {
        // Subtle electrical ballast hum (weights sum to 1.0 -> strictly bounded within ±amp!)
        const w1 = sin(tNode.mul(3.4 * speed).add(phase));
        const w2 = cos(tNode.mul(9.7 * speed).add(phase.mul(1.41)));
        const wave = w1.mul(0.65).add(w2.mul(0.35));
        factor.assign(float(1.0).add(wave.mul(amp).mul(enable)));
      }
    });

    return factor;
  });

  return evalFlicker(vec3(worldPos));
}

// ============================================================================
// CPU REFERENCE EVALUATORS (ZERO-ALLOC DIAGNOSTICS & UNIT VERIFICATION)
// ============================================================================

export function evaluateAnimatedWaterUvCpu(
  u: number,
  v: number,
  timeSec: number,
  params?: Omit<AnimatedWaterUvParams, 'timeNode'>,
  out: [number, number] = [0, 0],
): [number, number] {
  const qRaw = uAnimSurfaceQuality.value;
  if (qRaw <= 0.001) {
    out[0] = u;
    out[1] = v;
    return out;
  }
  const q = Math.max(0, Math.min(1.25, qRaw));
  const flowScale = Math.min(q, 1.0);
  const isFlowing = Boolean(params?.flowing);
  const amp = params?.warpAmplitude ?? 0.032;
  const speed = params?.warpSpeed ?? 1.85;
  const freq = params?.warpFrequency ?? 5.2;
  const flowU = params?.flowSpeedU ?? (isFlowing ? -0.14 : -0.025);
  const flowV = params?.flowSpeedV ?? (isFlowing ? -0.03 : 0.0);

  const driftedU = u + timeSec * flowU * flowScale;
  const driftedV = v + timeSec * flowV * flowScale;
  const warpU =
    (Math.sin(driftedV * freq + timeSec * speed) * 0.75 +
      Math.cos(driftedU * (freq * 0.65) - timeSec * (speed * 0.72)) * 0.25) *
    amp *
    q;
  const warpV =
    (Math.sin(driftedU * freq + timeSec * (speed * 1.07)) * 0.75 +
      Math.sin(driftedV * (freq * 0.62) + timeSec * (speed * 0.81)) * 0.25) *
    amp *
    q;

  out[0] = driftedU + warpU;
  out[1] = driftedV + warpV;
  return out;
}

export function evaluateAnimatedEmissiveFlickerCpu(
  timeSec: number,
  worldPos: readonly [number, number, number],
  params?: Omit<AnimatedEmissiveFlickerParams, 'timeNode'>,
): number {
  const qRaw = uAnimSurfaceQuality.value;
  if (qRaw <= 0.001) return 1.0;

  const mode = params?.mode ?? 'lamp';
  const amp = Math.max(0, Math.min(0.45, params?.amplitude ?? (mode === 'torch' ? 0.14 : 0.03)));
  const speed = params?.speed ?? 1.0;
  const enable = Math.max(0, Math.min(1.0, qRaw));
  const phase = worldPos[0] * 0.37 + worldPos[1] * 0.53 + worldPos[2] * 0.29;

  if (mode === 'torch') {
    const w1 = Math.sin(timeSec * 2.7 * speed + phase);
    const w2 = Math.sin(timeSec * 6.3 * speed + phase * 1.73 + 1.1);
    const w3 = Math.cos(timeSec * 13.1 * speed - phase * 2.41 + 2.3);
    const wave = w1 * 0.52 + w2 * 0.32 + w3 * 0.16;
    return 1.0 + wave * amp * enable;
  }

  const w1 = Math.sin(timeSec * 3.4 * speed + phase);
  const w2 = Math.cos(timeSec * 9.7 * speed + phase * 1.41);
  const wave = w1 * 0.65 + w2 * 0.35;
  return 1.0 + wave * amp * enable;
}
