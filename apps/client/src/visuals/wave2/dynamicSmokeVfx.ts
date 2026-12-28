import * as THREE from 'three/webgpu';
import {
  Fn,
  If,
  abs,
  attribute,
  cameraFar,
  cameraNear,
  cameraWorldMatrix,
  clamp,
  cos,
  dot,
  float,
  floor,
  fract,
  length,
  max,
  min,
  mix,
  nodeObject,
  normalize,
  perspectiveDepthToViewZ,
  positionLocal,
  positionView,
  positionWorld,
  pow,
  sin,
  smoothstep,
  sqrt,
  uniform,
  uv,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import type { NodeRepresentation, ShaderNodeObject } from 'three/tsl';
import type { TeamColor } from '@dp3/bsp';
import type { SmokeCloudSnapshot } from '@dp3/sim';
import type { ActorIrradianceGrid } from './directionalLightmaps.js';

/** 32 Quake 2 units = 1 meter (matches `bspMesh.ts`). */
const Q2_TO_M = 1 / 32;

/** Maximum concurrent tactical smoke clouds rendered in the single batched pass. */
export const MAX_SMOKE_CLOUDS = 16;

/** Per-preset billowy puff counts per cloud (`raw` lean -> `esports` crisp -> `ultra` dense). */
export const PUFFS_PER_CLOUD_RAW = 10;
export const PUFFS_PER_CLOUD_ESPORTS = 16;
export const PUFFS_PER_CLOUD_ULTRA = 24;

/** Maximum preallocated billboard instances (`16 clouds × 24 puffs = 384` zero-UBO instances). */
export const MAX_SMOKE_PUFFS = MAX_SMOKE_CLOUDS * PUFFS_PER_CLOUD_ULTRA;

/** Subtle team-tint blend into dense authentic DP2 gray-white tactical smoke (`~14%`). */
const TEAM_TINT_BLEND = 0.14;

/** Team RGB linear-ish tint table matching `paintVfx.ts` `TEAM_HEX`. */
const SMOKE_TEAM_RGB: Record<TeamColor, readonly [number, number, number]> = {
  red: [1.0, 0.28, 0.34],
  blue: [0.22, 0.66, 1.0],
  purple: [0.71, 0.38, 1.0],
  yellow: [1.0, 0.82, 0.24],
};

export type SmokeQualityPreset = 'esports' | 'ultra' | 'raw';

/**
 * Structural sampler interface satisfied by Wave 2's `ActorIrradianceGrid` (from `directionalLightmaps.ts`)
 * so `DynamicSmokeCloudSystem` samples baked Lump-7 torch/moon/dusk bounce at O(1) CPU cost per cloud.
 */
export interface SmokeIrradianceSampler {
  sampleAt(
    worldX: number,
    worldY: number,
    worldZ: number,
    out?: [number, number, number],
  ): [number, number, number];
}

export interface DynamicSmokeOptions {
  /** Maximum simultaneous smoke clouds (default `16`, clamped `1..32`). */
  maxClouds?: number;
  /** Maximum billowy puffs allocated per cloud (default `24`, clamped `6..32`). */
  maxPuffsPerCloud?: number;
  /** Initial quality preset (default `'esports'`). */
  initialPreset?: SmokeQualityPreset;
  /** Initial ambient smoke lighting tint (default `0x9aa6b5`). */
  ambientColor?: THREE.ColorRepresentation;
  /** Initial sun direction pointing toward the sun in Three.js Y-up space. */
  sunDirection?: THREE.Vector3;
  /** Initial sun light color tint (default `0xffe9cc`). */
  sunColor?: THREE.ColorRepresentation;
  /** Optional scene depth node for soft geometry intersection fading in `ULTRA` post pass. */
  sceneDepthNode?: NodeRepresentation | null;
  /** Soft depth-intersection fade distance in meters when `sceneDepthNode` is supplied (default `1.2`). */
  softDepthRangeM?: number;
}

export interface DynamicSmokeStats {
  preset: SmokeQualityPreset;
  activeClouds: number;
  activePuffs: number;
  maxPuffs: number;
  puffsPerCloud: number;
  visible: boolean;
  drawCalls: number;
  hasIrradianceGrid: boolean;
}

export interface SmokeEnvelopeState {
  /** Current cloud radius in meters. */
  radiusM: number;
  /** Max target radius in meters. */
  maxRadiusM: number;
  /** Normalized expansion ratio `radius / maxRadius` in `[0.15, 1.0]`. */
  expansionRatio: number;
  /** Smooth overall opacity envelope in `[0, 1]` (ramping in during burst, holding dense, fading smoothly on expire). */
  densityEnvelope: number;
  /** Dissolve progress in `[0, 1]` (`0` while dense, ramps `0 -> 1` across final 28% lifetime). */
  dissolveProgress: number;
  /** Gentle buoyant rise in meters as the cloud ages & dissipates. */
  verticalLiftM: number;
}

// ============================================================================
// PURE DETERMINISTIC CLOUD MATH (ZERO DOM/WEBGPU DEPENDENCY — UNIT-TESTABLE!)
// ============================================================================

function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

function smoothstepCpu(edge0: number, edge1: number, x: number): number {
  const denom = edge1 - edge0;
  if (Math.abs(denom) < 1e-6) return x >= edge1 ? 1 : 0;
  const t = clamp01((x - edge0) / denom);
  return t * t * (3 - 2 * t);
}

/** Deterministic integer hash -> `[0, 1)` for stable per-cloud-ID lobe layouts. */
function hash01(seed: number): number {
  let x = (seed | 0) ^ 0x9e3779b9;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b);
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
  x = (x ^ (x >>> 16)) >>> 0;
  return x / 4294967296;
}

/**
 * Evaluates the expansion, dense tactical hold, and buoyant dissolve envelope of a DP2 smoke cloud.
 */
export function computeSmokeEnvelope(
  radiusQ2: number,
  maxRadiusQ2: number,
  remainingMs: number,
  totalMs: number,
): SmokeEnvelopeState {
  const safeTotal = Math.max(1, totalMs);
  const safeRem = Math.max(0, Math.min(safeTotal, remainingMs));
  const lifeFrac = safeRem / safeTotal; // 1.0 at birth -> 0.0 at expiry
  const ageFrac = 1 - lifeFrac; // 0.0 at birth -> 1.0 at expiry

  const maxRadiusM = Math.max(0.75, maxRadiusQ2 * Q2_TO_M);
  const rawRadiusM = Math.max(0.25, radiusQ2 * Q2_TO_M);
  const expansionRatio = Math.max(0.18, Math.min(1.15, rawRadiusM / maxRadiusM));

  // Crisp burst ramp-in, dense tactical core hold, graceful final-28% dissolve
  const fadeIn = smoothstepCpu(0.0, 0.06, ageFrac);
  const dissolveProgress = 1.0 - smoothstepCpu(0.0, 0.28, lifeFrac);
  const fadeOut = 1.0 - dissolveProgress;
  const densityEnvelope = clamp01(fadeIn * Math.pow(fadeOut, 0.85));

  // Gentle thermal buoyancy lift as the tactical smoke settles and dissipates
  const verticalLiftM = maxRadiusM * (0.06 * ageFrac + 0.24 * dissolveProgress * dissolveProgress);

  return {
    radiusM: rawRadiusM,
    maxRadiusM,
    expansionRatio,
    densityEnvelope,
    dissolveProgress,
    verticalLiftM,
  };
}

/**
 * Generates deterministic local spherical puff offsets for a smoke cloud (`stride = 8` floats/puff):
 * `[dirX, dirY, dirZ, radialFrac, sizeScale, baseRotRad, swirlSpeed, seed01]`.
 * Inner lobes fill the opaque tactical core while outer lobes form a billowing silhouette rim.
 */
export function generateCloudLobeLayout(
  cloudId: number,
  puffCount: number,
  out: Float32Array,
): void {
  const n = Math.max(1, puffCount);
  const baseSeed = Math.imul(cloudId + 17, 2654435761) | 0;
  const goldenAngle = 2.399963229728653;

  for (let i = 0; i < n; i++) {
    const s0 = baseSeed + i * 73;
    const u01 = (i + 0.5) / n;

    // 32% dense inner core lobes, 68% outer billowing rim lobes
    const isCore = i < Math.max(2, Math.floor(n * 0.32));
    const yRaw = 1 - 2 * u01;
    // Slightly flatten bottom & puff upward so clouds hug arena floors naturally
    const yBiased = yRaw * 0.68 + 0.14 + (hash01(s0 + 1) - 0.5) * 0.2;
    const theta = i * goldenAngle + hash01(s0 + 2) * 1.4;
    const horiz = Math.sqrt(Math.max(0.02, 1 - yRaw * yRaw));
    const dx = Math.cos(theta) * horiz;
    const dz = Math.sin(theta) * horiz;
    const dy = yBiased;
    const invLen = 1 / Math.max(1e-4, Math.hypot(dx, dy, dz));

    const radialFrac = isCore
      ? 0.08 + hash01(s0 + 3) * 0.28
      : 0.42 + hash01(s0 + 3) * 0.44;
    const sizeScale = isCore
      ? 0.62 + hash01(s0 + 4) * 0.24
      : 0.46 + hash01(s0 + 4) * 0.24;
    const baseRot = hash01(s0 + 5) * Math.PI * 2;
    const swirlDir = (i & 1) === 0 ? 1 : -1;
    const swirlSpeed = swirlDir * (0.14 + hash01(s0 + 6) * 0.22);
    const noiseSeed = hash01(s0 + 7) * 64.0;

    const off = i * 8;
    out[off] = dx * invLen;
    out[off + 1] = dy * invLen;
    out[off + 2] = dz * invLen;
    out[off + 3] = radialFrac;
    out[off + 4] = sizeScale;
    out[off + 5] = baseRot;
    out[off + 6] = swirlSpeed;
    out[off + 7] = noiseSeed;
  }
}

function toInstancedQuadGeometry(): THREE.InstancedBufferGeometry {
  const base = new THREE.PlaneGeometry(2, 2);
  const geom = new THREE.InstancedBufferGeometry();
  const idx = base.getIndex();
  if (idx) geom.setIndex(idx);
  for (const name of Object.keys(base.attributes)) {
    geom.setAttribute(name, base.attributes[name]);
  }
  base.dispose();
  geom.instanceCount = 0;
  return geom;
}

// ============================================================================
// TSL PROCEDURAL VOLUMETRIC BILLOW NOISE (PURE WGSL, ZERO TEXTURE LOOKUPS!)
// ============================================================================

/** Smooth 2D value noise evaluated strictly inside a TSL `Fn()` stack. */
const smokeHash2D = Fn((rawInputs: { readonly [key: string]: unknown }) => {
  const p = (rawInputs as { p: ShaderNodeObject<THREE.Node> }).p;
  const h = dot(p, vec2(127.1, 311.7));
  return fract(sin(h).mul(43758.5453123));
});

const smokeNoise2D = Fn((rawInputs: { readonly [key: string]: unknown }) => {
  const p = (rawInputs as { p: ShaderNodeObject<THREE.Node> }).p;
  const i = floor(p).toVar();
  const f = fract(p).toVar();
  const u = f.mul(f).mul(vec2(3.0, 3.0).sub(f.mul(2.0))).toVar();

  const a = smokeHash2D({ p: i });
  const b = smokeHash2D({ p: i.add(vec2(1.0, 0.0)) });
  const c = smokeHash2D({ p: i.add(vec2(0.0, 1.0)) });
  const d = smokeHash2D({ p: i.add(vec2(1.0, 1.0)) });

  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
});

// ============================================================================
// DYNAMIC SMOKE CLOUD SYSTEM (ZERO `InstancedMesh`, ZERO IDLE GPU COST!)
// ============================================================================

/**
 * Depth-Softened Volumetric DP2 Tactical Smoke Cloud System:
 * - Renders up to `16` concurrent tactical smoke clouds (`384` max billowy puffs) in **ONE single
 *   `InstancedBufferGeometry` draw call** (`ZERO InstancedMesh` UBO limits!).
 * - Strictly **`0.00ms` GPU cost** when 0 clouds are active (`mesh.visible = false`, `instanceCount = 0`,
 *   zero GPU buffer uploads).
 * - Samples Wave 2's baked `16×16×8` Lump-7 `ActorIrradianceGrid` on CPU at O(1) per cloud center so
 *   smoke naturally absorbs `castle1` torch warmth, `midnight2` moonlit base glow, and `pbcup` dusk bounce!
 * - Preset-adaptive shader detail (`raw`: 10 puffs lean radial billow; `esports`: 16 puffs 2-octave FBM
 *   + top-lit volume; `ultra`: 24 puffs 3-octave FBM curl + sunward rim scatter + optional soft depth edge)
 *   with zero shader recompiles on `[F2]`!
 */
export class DynamicSmokeCloudSystem {
  readonly group: THREE.Group;
  readonly mesh: THREE.Mesh;
  readonly geometry: THREE.InstancedBufferGeometry;
  readonly material: THREE.MeshBasicNodeMaterial;

  readonly maxClouds: number;
  readonly maxPuffsPerCloud: number;
  readonly maxPuffs: number;

  // Per-instance preallocated GPU attributes (zero per-frame heap allocs!)
  private readonly posSizeArray: Float32Array;
  private readonly colorAlphaArray: Float32Array;
  private readonly animArray: Float32Array;
  private readonly posSizeAttr: THREE.InstancedBufferAttribute;
  private readonly colorAlphaAttr: THREE.InstancedBufferAttribute;
  private readonly animAttr: THREE.InstancedBufferAttribute;

  // Preallocated scratch staging & back-to-front depth sort buffers (zero per-frame GC!)
  private readonly stagePosSize: Float32Array;
  private readonly stageColorAlpha: Float32Array;
  private readonly stageAnim: Float32Array;
  private readonly sortDistSq: Float32Array;
  private readonly sortOrder: Uint16Array;
  private readonly lobeScratch: Float32Array;
  private readonly irradianceScratch: [number, number, number] = [1, 1, 1];

  // Live uniforms (zero shader recompile across presets & map lighting swaps!)
  private readonly uTime = uniform(0.0);
  private readonly uQuality = uniform(1.0); // 0 = raw, 1 = esports, 2 = ultra
  private readonly uSunDir = uniform(new THREE.Vector3(0.56, 0.72, 0.41).normalize());
  private readonly uSunColor = uniform(new THREE.Color(0xffe9cc));
  private readonly uAmbientColor = uniform(new THREE.Color(0x9aa6b5));

  // Cached per-cloud deterministic lobe layouts keyed by cloud `id`
  private readonly layoutCache = new Map<number, { count: number; data: Float32Array }>();
  private readonly seenCloudIds = new Set<number>();

  private preset: SmokeQualityPreset;
  private irradianceGrid: SmokeIrradianceSampler | null = null;
  private elapsedSec = 0;
  private activeClouds = 0;
  private activePuffs = 0;
  private disposed = false;

  constructor(options: DynamicSmokeOptions = {}) {
    this.maxClouds = Math.max(1, Math.min(32, Math.round(options.maxClouds ?? MAX_SMOKE_CLOUDS)));
    this.maxPuffsPerCloud = Math.max(
      6,
      Math.min(32, Math.round(options.maxPuffsPerCloud ?? PUFFS_PER_CLOUD_ULTRA)),
    );
    this.maxPuffs = this.maxClouds * this.maxPuffsPerCloud;
    this.preset = options.initialPreset ?? 'esports';

    if (options.ambientColor !== undefined) {
      this.uAmbientColor.value.set(options.ambientColor);
    }
    if (options.sunColor !== undefined) {
      this.uSunColor.value.set(options.sunColor);
    }
    if (options.sunDirection && options.sunDirection.lengthSq() > 1e-6) {
      this.uSunDir.value.copy(options.sunDirection).normalize();
    }

    // Allocate typed arrays once for lifetime of the system
    this.posSizeArray = new Float32Array(this.maxPuffs * 4);
    this.colorAlphaArray = new Float32Array(this.maxPuffs * 4);
    this.animArray = new Float32Array(this.maxPuffs * 4);

    this.stagePosSize = new Float32Array(this.maxPuffs * 4);
    this.stageColorAlpha = new Float32Array(this.maxPuffs * 4);
    this.stageAnim = new Float32Array(this.maxPuffs * 4);
    this.sortDistSq = new Float32Array(this.maxPuffs);
    this.sortOrder = new Uint16Array(this.maxPuffs);
    this.lobeScratch = new Float32Array(this.maxPuffsPerCloud * 8);

    this.posSizeAttr = new THREE.InstancedBufferAttribute(this.posSizeArray, 4);
    this.posSizeAttr.setUsage(THREE.DynamicDrawUsage);
    this.colorAlphaAttr = new THREE.InstancedBufferAttribute(this.colorAlphaArray, 4);
    this.colorAlphaAttr.setUsage(THREE.DynamicDrawUsage);
    this.animAttr = new THREE.InstancedBufferAttribute(this.animArray, 4);
    this.animAttr.setUsage(THREE.DynamicDrawUsage);

    this.geometry = toInstancedQuadGeometry();
    this.geometry.setAttribute('aSmokePosSize', this.posSizeAttr);
    this.geometry.setAttribute('aSmokeColorAlpha', this.colorAlphaAttr);
    this.geometry.setAttribute('aSmokeAnim', this.animAttr);

    this.material = this.buildSmokeMaterial(
      options.sceneDepthNode ?? null,
      Math.max(0.25, options.softDepthRangeM ?? 1.2),
    );

    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.name = 'dp3_dynamic_smoke_puffs';
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
    this.mesh.visible = false;
    this.mesh.renderOrder = 22;
    this.mesh.userData.dp3NoDynamicShadow = true;
    this.mesh.userData.dp3NoReflection = true;

    this.group = new THREE.Group();
    this.group.name = 'dp3_dynamic_smoke_clouds';
    this.group.userData.dp3NoDynamicShadow = true;
    this.group.userData.dp3NoReflection = true;
    this.group.add(this.mesh);

    this.setPreset(this.preset);
  }

  private buildSmokeMaterial(
    sceneDepthNode: NodeRepresentation | null,
    softDepthRangeM: number,
  ): THREE.MeshBasicNodeMaterial {
    const mat = new THREE.MeshBasicNodeMaterial({
      transparent: true,
      depthWrite: false,
      depthTest: true,
      side: THREE.DoubleSide,
      fog: true,
    });

    const uTime = this.uTime;
    const uQuality = this.uQuality;
    const uSunDir = this.uSunDir;
    const uSunColor = this.uSunColor;

    // 1. Camera-facing rotated billboard expansion strictly inside `Fn()`
    mat.positionNode = Fn(() => {
      const posSize = attribute('aSmokePosSize', 'vec4');
      const anim = attribute('aSmokeAnim', 'vec4');

      const rot = anim.x;
      const c = cos(rot);
      const s = sin(rot);
      const localX = positionLocal.x.mul(c).sub(positionLocal.y.mul(s));
      const localY = positionLocal.x.mul(s).add(positionLocal.y.mul(c));

      const camRight = normalize(cameraWorldMatrix.mul(vec4(1.0, 0.0, 0.0, 0.0)).xyz);
      const camUp = normalize(cameraWorldMatrix.mul(vec4(0.0, 1.0, 0.0, 0.0)).xyz);

      return posSize.xyz
        .add(camRight.mul(localX.mul(posSize.w)))
        .add(camUp.mul(localY.mul(posSize.w)));
    })();

    // 2. Unified volumetric billow fragment evaluation (ALL built-ins materialized BEFORE any `If`!)
    const evaluateSmokeRgba = Fn(() => {
      // Unconditionally materialize all built-ins & attributes before any uniform `If(...)`
      const fragUv = uv().toVar();
      const colAlpha = attribute('aSmokeColorAlpha', 'vec4').toVar();
      const anim = attribute('aSmokeAnim', 'vec4').toVar();
      const viewPos = positionView.toVar();
      const worldPos = positionWorld.toVar();
      const camDist = length(viewPos).toVar();

      const centered = fragUv.sub(vec2(0.5, 0.5)).mul(2.0).toVar();
      const rSq = dot(centered, centered).toVar();
      const r = sqrt(max(rSq, float(1e-5))).toVar();

      const seed = anim.y;
      const dissolve = anim.z;
      const rimLayer = anim.w;

      // Fake volumetric puff normal in billboard space + world-space sun dot
      const sphereZ = sqrt(max(float(0.0), float(1.0).sub(min(rSq, float(1.0)))));
      const camRight = normalize(cameraWorldMatrix.mul(vec4(1.0, 0.0, 0.0, 0.0)).xyz);
      const camUp = normalize(cameraWorldMatrix.mul(vec4(0.0, 1.0, 0.0, 0.0)).xyz);
      const camBack = normalize(cameraWorldMatrix.mul(vec4(0.0, 0.0, 1.0, 0.0)).xyz);
      const billowNormal = normalize(
        camRight.mul(centered.x.mul(0.85))
          .add(camUp.mul(centered.y.mul(0.85)))
          .add(camBack.mul(sphereZ.mul(0.95).add(0.15))),
      ).toVar();

      // View direction from camera toward puff world position (for ULTRA sunward rim scatter)
      const camPosW = cameraWorldMatrix.mul(vec4(0.0, 0.0, 0.0, 1.0)).xyz;
      const viewDirW = normalize(worldPos.sub(camPosW)).toVar();

      // Quality-adaptive procedural billow density & lighting (zero shader recompiles on [F2]!)
      const billowShape = float(0.0).toVar();
      const litColor = colAlpha.xyz.toVar();

      If(uQuality.lessThan(0.5), () => {
        // RAW (360Hz): ultra-lean radial billow + simple vertical top-light gradient
        const radial = pow(clamp(float(1.0).sub(r), float(0.0), float(1.0)), float(1.75));
        const topLight = float(0.82).add(clamp(centered.y.mul(0.5).add(0.5), float(0.0), float(1.0)).mul(0.26));
        billowShape.assign(radial.mul(float(1.0).sub(dissolve.mul(0.35))));
        litColor.assign(colAlpha.xyz.mul(topLight));
      }).Else(() => {
        // ESPORTS & ULTRA: swirling multi-octave procedural FBM billow noise
        const drift = vec2(uTime.mul(0.18), uTime.mul(-0.26));
        const p1 = fragUv.mul(3.1).add(vec2(seed, seed.mul(0.73))).add(drift);
        const n1 = smokeNoise2D({ p: p1 }).toVar();

        const p2 = fragUv.mul(6.4).add(vec2(seed.mul(1.37), seed.mul(0.41))).sub(drift.mul(1.4));
        const n2 = smokeNoise2D({ p: p2 }).toVar();

        const fbm = n1.mul(0.65).add(n2.mul(0.35)).toVar();

        If(uQuality.greaterThan(1.5), () => {
          // ULTRA: 3rd fine curl octave for rich billowing cloud edges
          const p3 = fragUv.mul(12.2).add(vec2(n1.mul(1.4), n2.mul(1.4))).add(drift.mul(2.1));
          const n3 = smokeNoise2D({ p: p3 });
          fbm.assign(fbm.mul(0.82).add(n3.mul(0.18)));
        });

        // Sculpt billowing silhouette: dense inner puff body, eroded wispy edge as dissolve -> 1
        const edgeWarp = r.add(fbm.sub(0.5).mul(mix(float(0.42), float(0.72), rimLayer)));
        const dissolveCut = dissolve.mul(0.48);
        const mask = float(1.0).sub(smoothstep(float(0.18).sub(dissolveCut.mul(0.35)), float(1.02).sub(dissolveCut), edgeWarp));
        const innerBody = float(1.0).sub(smoothstep(float(0.22), float(1.0), r));
        const puffDensity = clamp(mask.mul(mix(float(0.78), float(1.15), fbm)).mul(mix(float(1.0), innerBody, float(0.35))), float(0.0), float(1.0));
        billowShape.assign(puffDensity);

        // Top-lit + directional sun-wrapped volumetric shading (half-Lambert wrap prevents dark mud!)
        const nDotL = dot(billowNormal, uSunDir);
        const wrapSun = clamp(nDotL.mul(0.5).add(0.5), float(0.0), float(1.0));
        const hemiTop = clamp(billowNormal.y.mul(0.5).add(0.5), float(0.0), float(1.0));
        const coreOcclusion = mix(float(0.86), float(1.04), rimLayer);
        const shade = float(0.66)
          .add(wrapSun.mul(0.28))
          .add(hemiTop.mul(0.16))
          .mul(coreOcclusion);

        const shadedRgb = colAlpha.xyz.mul(shade).add(uSunColor.mul(wrapSun.mul(0.14))).toVar();

        If(uQuality.greaterThan(1.5), () => {
          // ULTRA: forward Henyey-Greenstein-inspired silver-lining rim scatter when backlit by sun
          const forwardSun = pow(clamp(dot(viewDirW, uSunDir), float(0.0), float(1.0)), float(3.2));
          const edgeRim = smoothstep(float(0.32), float(0.88), r).mul(rimLayer.mul(0.65).add(0.35));
          const silverLining = uSunColor.mul(forwardSun.mul(edgeRim).mul(0.42));
          shadedRgb.assign(shadedRgb.add(silverLining));
        });

        litColor.assign(shadedRgb);
      });

      // Smooth near-camera envelopment fade so walking INSIDE smoke never hard-clips the near plane!
      const nearFade = smoothstep(float(0.32), float(1.65), camDist);

      // Optional soft scene-depth intersection fade (available when wired into ULTRA post-depth pass)
      const softDepthFade = float(1.0).toVar();
      if (sceneDepthNode) {
        const rawSceneDepth = nodeObject(sceneDepthNode as THREE.Node);
        const sceneLinearZ = abs(perspectiveDepthToViewZ(rawSceneDepth, cameraNear, cameraFar));
        const fragLinearZ = abs(viewPos.z);
        softDepthFade.assign(smoothstep(float(0.0), float(softDepthRangeM), sceneLinearZ.sub(fragLinearZ)));
      }

      const finalAlpha = clamp(
        billowShape.mul(colAlpha.w).mul(nearFade).mul(softDepthFade),
        float(0.0),
        float(0.94),
      );

      return vec4(litColor, finalAlpha);
    });

    const smokeRgba = evaluateSmokeRgba().toVar();
    mat.colorNode = smokeRgba.rgb;
    mat.opacityNode = smokeRgba.a;

    return mat;
  }

  private getPuffsPerCloudForPreset(preset: SmokeQualityPreset): number {
    const rawTarget =
      preset === 'raw'
        ? PUFFS_PER_CLOUD_RAW
        : preset === 'ultra'
          ? PUFFS_PER_CLOUD_ULTRA
          : PUFFS_PER_CLOUD_ESPORTS;
    return Math.min(this.maxPuffsPerCloud, rawTarget);
  }

  private getOrCreateLobeLayout(cloudId: number, puffCount: number): Float32Array {
    const cached = this.layoutCache.get(cloudId);
    if (cached && cached.count === puffCount) {
      return cached.data;
    }
    const data = cached && cached.data.length >= puffCount * 8
      ? cached.data
      : new Float32Array(this.maxPuffsPerCloud * 8);
    generateCloudLobeLayout(cloudId, puffCount, data);
    this.layoutCache.set(cloudId, { count: puffCount, data });
    return data;
  }

  /**
   * Switches smoke visual quality preset with ZERO shader recompiles and ZERO GPU reallocations:
   * - `'raw'`: `10` puffs/cloud, ultra-lean radial billow.
   * - `'esports'`: `16` puffs/cloud, 2-octave FBM + top-lit shading.
   * - `'ultra'`: `24` puffs/cloud, 3-octave FBM curl + sunward silver-lining rim scatter.
   */
  setPreset(preset: SmokeQualityPreset): void {
    this.preset = preset;
    this.uQuality.value = preset === 'raw' ? 0.0 : preset === 'ultra' ? 2.0 : 1.0;
  }

  /**
   * Updates map-specific ambient and directional sun lighting uniforms for cohesive smoke integration.
   */
  setAmbientLighting(
    ambientColor: THREE.ColorRepresentation,
    sunDir?: THREE.Vector3,
    sunColor?: THREE.ColorRepresentation,
  ): void {
    this.uAmbientColor.value.set(ambientColor);
    if (sunDir && sunDir.lengthSq() > 1e-6) {
      this.uSunDir.value.copy(sunDir).normalize();
    }
    if (sunColor !== undefined) {
      this.uSunColor.value.set(sunColor);
    }
  }

  /**
   * Attaches Wave 2's pre-baked `16×16×8` Lump-7 `ActorIrradianceGrid` (or `null` to clear).
   * Sampled O(1) on CPU per cloud center so `castle1` smoke catches warm torchlight, `midnight2`
   * catches moonlit purple/blue base bounce, and `pbcup` catches dusk snow glow!
   */
  setActorIrradiance(grid: ActorIrradianceGrid | SmokeIrradianceSampler | null): void {
    this.irradianceGrid = grid;
  }

  /**
   * Synchronizes all active server `SmokeCloudSnapshot`s into the single batched `InstancedBufferGeometry`.
   * - Strictly `0.00ms` GPU cost when `clouds` is empty/undefined (`mesh.visible = false`, 0 uploads!).
   * - Zero per-frame heap allocations; tight `addUpdateRange(0, activePuffs * 4)` partial GPU upload.
   * - Optional `cameraPosition` sorts active puffs back-to-front via zero-GC insertion sort for pop-free blending.
   */
  syncClouds(
    clouds: readonly SmokeCloudSnapshot[] | undefined,
    dtSec: number,
    cameraPosition?: THREE.Vector3,
  ): void {
    if (this.disposed) return;

    const safeDt = Number.isFinite(dtSec) && dtSec > 0 ? Math.min(dtSec, 0.1) : 0;
    this.elapsedSec += safeDt;
    this.uTime.value = this.elapsedSec;

    const cloudCount = clouds ? Math.min(clouds.length, this.maxClouds) : 0;
    if (cloudCount === 0) {
      if (this.activePuffs !== 0 || this.mesh.visible) {
        this.activeClouds = 0;
        this.activePuffs = 0;
        this.geometry.instanceCount = 0;
        this.mesh.visible = false;
      }
      if (this.layoutCache.size > 0) {
        this.layoutCache.clear();
      }
      return;
    }

    const puffsPerCloud = this.getPuffsPerCloudForPreset(this.preset);
    const ambR = this.uAmbientColor.value.r;
    const ambG = this.uAmbientColor.value.g;
    const ambB = this.uAmbientColor.value.b;
    const hasCam = cameraPosition !== undefined;
    const camX = hasCam ? cameraPosition.x : 0;
    const camY = hasCam ? cameraPosition.y : 0;
    const camZ = hasCam ? cameraPosition.z : 0;

    this.seenCloudIds.clear();
    let puffIdx = 0;
    let renderedClouds = 0;

    for (let ci = 0; ci < cloudCount; ci++) {
      const cloud = clouds![ci];
      if (!cloud || cloud.remainingMs <= 0) continue;

      const env = computeSmokeEnvelope(cloud.radius, cloud.maxRadius, cloud.remainingMs, cloud.totalMs);
      if (env.densityEnvelope <= 0.004) continue;

      renderedClouds++;
      this.seenCloudIds.add(cloud.id);

      // Convert Q2 Z-up origin to Three.js Y-up meters
      const cx = cloud.origin[0] * Q2_TO_M;
      const cy = cloud.origin[2] * Q2_TO_M + env.verticalLiftM;
      const cz = -cloud.origin[1] * Q2_TO_M;

      // Sample O(1) baked Lump-7 irradiance at cloud center (falls back smoothly to ambient tint)
      let litR = 0.72 + ambR * 0.28;
      let litG = 0.73 + ambG * 0.27;
      let litB = 0.75 + ambB * 0.25;
      if (this.irradianceGrid) {
        const probe = this.irradianceGrid.sampleAt(cx, cy, cz, this.irradianceScratch);
        const irR = Number.isFinite(probe[0]) ? Math.max(0.32, Math.min(1.25, probe[0] * 0.72 + 0.36)) : 0.78;
        const irG = Number.isFinite(probe[1]) ? Math.max(0.32, Math.min(1.25, probe[1] * 0.72 + 0.36)) : 0.78;
        const irB = Number.isFinite(probe[2]) ? Math.max(0.32, Math.min(1.25, probe[2] * 0.72 + 0.36)) : 0.8;
        litR = irR * 0.75 + ambR * 0.25;
        litG = irG * 0.75 + ambG * 0.25;
        litB = irB * 0.75 + ambB * 0.25;
      }

      // Authentic dense tactical smoke gray-white with subtle ~14% TeamColor accent
      const teamRgb = SMOKE_TEAM_RGB[cloud.color] ?? SMOKE_TEAM_RGB.blue;
      const baseR = litR * (1 - TEAM_TINT_BLEND) + teamRgb[0] * TEAM_TINT_BLEND * 0.88;
      const baseG = litG * (1 - TEAM_TINT_BLEND) + teamRgb[1] * TEAM_TINT_BLEND * 0.88;
      const baseB = litB * (1 - TEAM_TINT_BLEND) + teamRgb[2] * TEAM_TINT_BLEND * 0.88;

      const layout = this.getOrCreateLobeLayout(cloud.id, puffsPerCloud);
      const t = this.elapsedSec;
      const spreadR = env.radiusM * 0.76;
      const puffBaseRadius = Math.max(0.55, env.radiusM * 0.62);

      for (let pi = 0; pi < puffsPerCloud && puffIdx < this.maxPuffs; pi++) {
        const lo = pi * 8;
        const dirX = layout[lo];
        const dirY = layout[lo + 1];
        const dirZ = layout[lo + 2];
        const radialFrac = layout[lo + 3];
        const sizeScale = layout[lo + 4];
        const baseRot = layout[lo + 5];
        const swirlSpeed = layout[lo + 6];
        const seed = layout[lo + 7];

        // Gentle turbulent billowing drift + outward bloom as cloud dissolves
        const phase = t * 0.85 + seed;
        const driftAmp = env.radiusM * (0.045 + 0.09 * env.dissolveProgress);
        const expandRadial = radialFrac * (1 + env.dissolveProgress * 0.32);

        const px = cx + dirX * spreadR * expandRadial + Math.sin(phase) * driftAmp;
        const py =
          cy +
          dirY * spreadR * 0.72 * expandRadial +
          Math.cos(phase * 0.73) * driftAmp * 0.65 +
          env.dissolveProgress * radialFrac * 0.45;
        const pz = cz + dirZ * spreadR * expandRadial + Math.cos(phase * 0.91) * driftAmp;

        const puffRadius = puffBaseRadius * sizeScale * (1 + env.dissolveProgress * 0.24);
        const rimLayer = clamp01((radialFrac - 0.1) / 0.76);
        // Core puffs carry strong tactical sightline occlusion; outer puffs soften the cloud rim
        const layerAlpha = (1.0 - rimLayer * 0.34) * (this.preset === 'raw' ? 0.86 : 0.78);
        const alpha = clamp01(env.densityEnvelope * layerAlpha);

        // Subtle per-puff luminance variation gives natural volumetric depth
        const lumaVar = 0.92 + (1.0 - rimLayer * 0.22) * 0.1 + Math.sin(seed * 3.1) * 0.04;

        const o4 = puffIdx * 4;
        this.stagePosSize[o4] = px;
        this.stagePosSize[o4 + 1] = py;
        this.stagePosSize[o4 + 2] = pz;
        this.stagePosSize[o4 + 3] = puffRadius;

        this.stageColorAlpha[o4] = baseR * lumaVar;
        this.stageColorAlpha[o4 + 1] = baseG * lumaVar;
        this.stageColorAlpha[o4 + 2] = baseB * lumaVar;
        this.stageColorAlpha[o4 + 3] = alpha;

        this.stageAnim[o4] = baseRot + t * swirlSpeed;
        this.stageAnim[o4 + 1] = seed;
        this.stageAnim[o4 + 2] = env.dissolveProgress;
        this.stageAnim[o4 + 3] = rimLayer;

        if (hasCam) {
          const ddx = px - camX;
          const ddy = py - camY;
          const ddz = pz - camZ;
          this.sortDistSq[puffIdx] = ddx * ddx + ddy * ddy + ddz * ddz;
          this.sortOrder[puffIdx] = puffIdx;
        }
        puffIdx++;
      }
    }

    // Evict expired cloud layout entries cleanly
    if (this.layoutCache.size > this.seenCloudIds.size + 8) {
      for (const id of this.layoutCache.keys()) {
        if (!this.seenCloudIds.has(id)) {
          this.layoutCache.delete(id);
        }
      }
    }

    this.activeClouds = renderedClouds;
    this.activePuffs = puffIdx;

    if (puffIdx === 0) {
      this.geometry.instanceCount = 0;
      this.mesh.visible = false;
      return;
    }

    if (hasCam && puffIdx > 1) {
      // Zero-GC back-to-front insertion sort (descending camera distance squared)
      const dist = this.sortDistSq;
      const order = this.sortOrder;
      for (let i = 1; i < puffIdx; i++) {
        const idx = order[i];
        const d = dist[idx];
        let j = i - 1;
        while (j >= 0 && dist[order[j]] < d) {
          order[j + 1] = order[j];
          j--;
        }
        order[j + 1] = idx;
      }

      for (let i = 0; i < puffIdx; i++) {
        const src = order[i] * 4;
        const dst = i * 4;
        this.posSizeArray[dst] = this.stagePosSize[src];
        this.posSizeArray[dst + 1] = this.stagePosSize[src + 1];
        this.posSizeArray[dst + 2] = this.stagePosSize[src + 2];
        this.posSizeArray[dst + 3] = this.stagePosSize[src + 3];

        this.colorAlphaArray[dst] = this.stageColorAlpha[src];
        this.colorAlphaArray[dst + 1] = this.stageColorAlpha[src + 1];
        this.colorAlphaArray[dst + 2] = this.stageColorAlpha[src + 2];
        this.colorAlphaArray[dst + 3] = this.stageColorAlpha[src + 3];

        this.animArray[dst] = this.stageAnim[src];
        this.animArray[dst + 1] = this.stageAnim[src + 1];
        this.animArray[dst + 2] = this.stageAnim[src + 2];
        this.animArray[dst + 3] = this.stageAnim[src + 3];
      }
    } else {
      const floatCount = puffIdx * 4;
      this.posSizeArray.set(this.stagePosSize.subarray(0, floatCount), 0);
      this.colorAlphaArray.set(this.stageColorAlpha.subarray(0, floatCount), 0);
      this.animArray.set(this.stageAnim.subarray(0, floatCount), 0);
    }

    const uploadFloats = puffIdx * 4;
    this.posSizeAttr.clearUpdateRanges();
    this.posSizeAttr.addUpdateRange(0, uploadFloats);
    this.posSizeAttr.needsUpdate = true;

    this.colorAlphaAttr.clearUpdateRanges();
    this.colorAlphaAttr.addUpdateRange(0, uploadFloats);
    this.colorAlphaAttr.needsUpdate = true;

    this.animAttr.clearUpdateRanges();
    this.animAttr.addUpdateRange(0, uploadFloats);
    this.animAttr.needsUpdate = true;

    this.geometry.instanceCount = puffIdx;
    this.mesh.visible = true;
  }

  /** Clears all active clouds immediately (`0.00ms` idle state — call on round reset / map switch). */
  clear(): void {
    this.activeClouds = 0;
    this.activePuffs = 0;
    this.geometry.instanceCount = 0;
    this.mesh.visible = false;
    this.layoutCache.clear();
    this.seenCloudIds.clear();
  }

  /** Returns live telemetry for HUD diagnostics and automated tests. */
  getStats(): DynamicSmokeStats {
    return {
      preset: this.preset,
      activeClouds: this.activeClouds,
      activePuffs: this.activePuffs,
      maxPuffs: this.maxPuffs,
      puffsPerCloud: this.getPuffsPerCloudForPreset(this.preset),
      visible: this.mesh.visible,
      drawCalls: this.mesh.visible && this.activePuffs > 0 ? 1 : 0,
      hasIrradianceGrid: this.irradianceGrid !== null,
    };
  }

  /** Permanently releases geometry and material GPU resources on teardown. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clear();
    this.group.remove(this.mesh);
    this.geometry.dispose();
    this.material.dispose();
    this.irradianceGrid = null;
  }
}

export type { ActorIrradianceGrid, NodeRepresentation, SmokeCloudSnapshot };
