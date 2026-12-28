import * as THREE from 'three/webgpu';
import {
  Fn,
  attribute,
  clamp,
  cos,
  exp,
  float,
  length,
  max,
  mix,
  pow,
  sin,
  smoothstep,
  uniform,
  uv,
  vec2,
  vec3,
  vec4,
  positionLocal,
} from 'three/tsl';

// ============================================================================
// Round 6 Lane K — Authentic DP2 Underwater Immersion (WebGPU / TSL)
//
// Strictly 0.00ms GPU cost when dry: all meshes (`veilMesh`, `bubbleMesh`,
// `dropletMesh`) are `.visible = false` with zero buffer uploads and zero
// per-frame JS allocations.
//
// WebGPU / three@0.175.0 invariants:
// - Imports strictly from `'three/webgpu'` and `'three/tsl'`.
// - ZERO `InstancedMesh` — strictly `InstancedBufferGeometry` +
//   `InstancedBufferAttribute` with tight `addUpdateRange` uploads.
// - ZERO top-level `If(...)` — pure branchless TSL inside `Fn(() => ...)()`!
// ============================================================================

export type UnderwaterQualityPreset = 'esports' | 'ultra' | 'raw';

export interface UnderwaterState {
  /** True while the player's eye camera is currently submerged in water. */
  inWater: boolean;
  /** Current reported water depth above camera in meters (`>= 0`). */
  waterDepthMeters: number;
  /** Smoothed underwater immersion factor `[0..1]`. */
  submersion: number;
  /** Remaining surface-exit lens droplet clear envelope `[0..1]` (`0` when dry). */
  dropletDecay: number;
  /** True if ANY underwater or surface-exit mesh is currently active/visible. */
  active: boolean;
  /** Active rendering quality preset (`'esports' | 'ultra' | 'raw'`). */
  preset: UnderwaterQualityPreset;
  /** Number of active rising micro-bubble instances (`0` when dry). */
  activeBubbleCount: number;
  /** Number of active sliding surface-exit lens droplet instances (`0` when dry). */
  activeDropletCount: number;
  /** Whether `veilMesh` is currently visible. */
  veilVisible: boolean;
  /** Whether `bubbleMesh` is currently visible. */
  bubblesVisible: boolean;
  /** Whether `dropletMesh` is currently visible. */
  dropletsVisible: boolean;
}

export interface UnderwaterSwayOffsets {
  /** Gentle camera roll sway in radians (`0` when dry or in `'raw'`). */
  rollRad: number;
  /** Gentle camera pitch bob offset in radians (`0` when dry or in `'raw'`). */
  pitchOffsetRad: number;
}

export interface UnderwaterFogParams {
  /** True while submerged fog tinting should blend over scene `FogExp2`. */
  active: boolean;
  /** Smooth `[0..1]` blend factor into underwater fog (drops straight to `0` on exit). */
  blend: number;
  /** Recommended DP2 underwater fog hex color (`0x0c4252`..`0x145e72`). */
  colorHex: number;
  /** Preallocated `THREE.Color` matching `colorHex` (zero-GC read-only reference). */
  color: THREE.Color;
  /** Recommended `FogExp2` density while submerged (competitively readable 18–30m view). */
  density: number;
}

export interface UnderwaterFxOptions {
  /** Initial quality preset (default: `'esports'`). */
  preset?: UnderwaterQualityPreset;
  /** Surface-exit droplet clear duration in seconds (default: `0.75`). */
  dropletDurationSec?: number;
  /** Shallow aqua tint color (default: `0x145e72`). */
  shallowTintColor?: THREE.ColorRepresentation;
  /** Deep DP2 teal absorption color (default: `0x0c4252`). */
  deepTintColor?: THREE.ColorRepresentation;
  /** Maximum center-screen veil opacity cap to preserve competitive player/flag readability (default: `0.24`). */
  maxCenterOpacity?: number;
  /** Maximum edge vignette veil opacity cap (default: `0.46`). */
  maxEdgeOpacity?: number;
}

const MAX_BUBBLES = 48;
const RAW_BUBBLES = 16;

const MAX_DROPLETS = 32;
const ESPORTS_DROPLETS = 24;
const RAW_DROPLETS = 12;

const DEFAULT_DROPLET_DURATION_SEC = 0.75;
const SUBMERGE_IN_RATE = 9.0; // Crisp ~0.11s ramp-in when diving under surface
const SUBMERGE_OUT_RATE = 12.0; // Rapid ~0.18s veil clear on surfacing; snaps cleanly to 0 before 0.75s droplet end
const DEPTH_SMOOTH_RATE = 5.5;
const DRY_EPSILON = 0.002; // Below 0.5/255 (strictly invisible 8-bit alpha) -> zero invisible tail draw calls!

const DEFAULT_SHALLOW_HEX = 0x145e72;
const DEFAULT_DEEP_HEX = 0x0c4252;

/** Deterministic fast hash `[0..1)` so bubble/droplet layouts never rely on noisy Math.random spikes. */
function hash01(seed: number): number {
  const x = Math.sin(seed * 127.1 + 311.7) * 43758.5453123;
  return x - Math.floor(x);
}

/**
 * Builds a lean `InstancedBufferGeometry` unit quad (`[-0.5, 0.5]`, `uv [0, 1]`)
 * retaining `position`, `normal`, and `uv` (3 base + 2 instanced = 5 slots <= 8 WebGPU limit,
 * preventing Three.js r175 TSL `Vertex attribute "normal" not found on geometry` warnings).
 */
function createUnitQuadInstancedGeometry(): THREE.InstancedBufferGeometry {
  const base = new THREE.PlaneGeometry(1, 1);
  const geom = new THREE.InstancedBufferGeometry();
  if (base.index) geom.setIndex(base.index);
  geom.setAttribute('position', base.attributes.position);
  geom.setAttribute('normal', base.attributes.normal);
  geom.setAttribute('uv', base.attributes.uv);
  geom.instanceCount = 0;
  base.dispose();
  return geom;
}

/** Tags an underwater overlay object so dynamic shadows, planar reflectors, and BSP swaps always skip it. */
function tagUnderwaterOverlayObject(obj: THREE.Object3D): void {
  obj.castShadow = false;
  obj.receiveShadow = false;
  obj.frustumCulled = false;
  obj.userData.dp3NoDynamicShadow = true;
  obj.userData.dp3NoReflection = true;
  obj.userData.dp3NoReflectiveOverride = true;
}

function qualityModeFromPreset(preset: UnderwaterQualityPreset): number {
  if (preset === 'ultra') return 2.0;
  if (preset === 'esports') return 1.0;
  return 0.0;
}

function activeBubblesForPreset(preset: UnderwaterQualityPreset): number {
  return preset === 'raw' ? RAW_BUBBLES : MAX_BUBBLES;
}

function activeDropletsForPreset(preset: UnderwaterQualityPreset): number {
  if (preset === 'ultra') return MAX_DROPLETS;
  if (preset === 'esports') return ESPORTS_DROPLETS;
  return RAW_DROPLETS;
}

// ============================================================================
// 1. TSL Node Materials (100% branchless Fn(() => ...)(), zero top-level If!)
// ============================================================================

interface VeilMaterialHandle {
  material: THREE.MeshBasicNodeMaterial;
  uTime: ReturnType<typeof uniform<number>>;
  uSubmersion: ReturnType<typeof uniform<number>>;
  uDepthFactor: ReturnType<typeof uniform<number>>;
  uQualityMode: ReturnType<typeof uniform<number>>;
  uShallowColor: ReturnType<typeof uniform<THREE.Color>>;
  uDeepColor: ReturnType<typeof uniform<THREE.Color>>;
}

function createUnderwaterVeilMaterial(options: {
  shallowColor: THREE.Color;
  deepColor: THREE.Color;
  maxCenterOpacity: number;
  maxEdgeOpacity: number;
}): VeilMaterialHandle {
  const uTime = uniform(0.0);
  const uSubmersion = uniform(0.0);
  const uDepthFactor = uniform(0.0);
  const uQualityMode = uniform(1.0);
  const uShallowColor = uniform(options.shallowColor.clone());
  const uDeepColor = uniform(options.deepColor.clone());
  const uMaxCenterOpacity = uniform(options.maxCenterOpacity);
  const uMaxEdgeOpacity = uniform(options.maxEdgeOpacity);

  const mat = new THREE.MeshBasicNodeMaterial({
    transparent: true,
    depthTest: false,
    depthWrite: false,
    side: THREE.DoubleSide,
    fog: false,
    toneMapped: false,
  });

  // Fullscreen NDC clip-space quad (`z = 0.0` safe in both WebGPU [0,1] and WebGL [-1,1])
  mat.vertexNode = Fn(() => {
    const pos = positionLocal.toVar();
    return vec4(pos.x.mul(2.0), pos.y.mul(2.0), float(0.0), float(1.0));
  })();

  // Unified branchless TSL color + alpha evaluation for authentic DP2 underwater depth veil
  const veilRgba = Fn(() => {
    const fragUv = uv().toVar();
    const t = uTime.toVar();
    const sub = clamp(uSubmersion, float(0.0), float(1.0));
    const depth = clamp(uDepthFactor, float(0.0), float(1.0));
    const q = clamp(uQualityMode, float(0.0), float(2.0));
    const nonRaw = smoothstep(float(0.1), float(0.9), q);
    const ultraBoost = smoothstep(float(1.1), float(1.9), q);

    // Subtle underwater wave-sway warp for caustic shimmer & aquatic edge modulation
    const swayAmp = mix(float(0.002), mix(float(0.009), float(0.014), ultraBoost), nonRaw);
    const swayX = sin(fragUv.y.mul(9.2).add(t.mul(2.1)))
      .mul(0.65)
      .add(cos(fragUv.y.mul(16.5).sub(t.mul(1.65))).mul(0.35))
      .mul(swayAmp);
    const swayY = cos(fragUv.x.mul(7.8).add(t.mul(1.85))).mul(swayAmp.mul(0.8));
    const warpedUv = fragUv.add(vec2(swayX, swayY));

    // Dual-layer refracted underwater caustic light web (strongest near upper surface glow)
    const cUvA = warpedUv.mul(vec2(6.4, 4.6)).add(vec2(t.mul(0.38), t.mul(-0.26)));
    const ridgeA = float(1.0).sub(
      sin(cUvA.x.add(cos(cUvA.y.mul(1.3).add(t.mul(0.85))).mul(1.15)))
        .mul(cos(cUvA.y.sub(sin(cUvA.x.mul(0.9).sub(t.mul(0.72))).mul(1.05))))
        .abs(),
    );
    const causticLayerA = pow(clamp(ridgeA, float(0.0), float(1.0)), float(4.2));

    const cUvB = warpedUv.mul(vec2(10.8, 7.9)).add(vec2(t.mul(-0.44), t.mul(0.31)));
    const ridgeB = float(1.0).sub(
      cos(cUvB.x.sub(sin(cUvB.y.mul(1.1).sub(t.mul(0.95))).mul(0.95)))
        .mul(sin(cUvB.y.add(cos(cUvB.x.mul(1.2).add(t.mul(0.62))).mul(0.85))))
        .abs(),
    );
    const causticLayerB = pow(clamp(ridgeB, float(0.0), float(1.0)), float(5.0));

    const upperSurfaceFade = smoothstep(float(0.08), float(0.94), warpedUv.y);
    const causticBlend = mix(
      causticLayerA.mul(0.35),
      causticLayerA.mul(0.72).add(causticLayerB.mul(0.48).mul(ultraBoost)),
      nonRaw,
    )
      .mul(upperSurfaceFade)
      .mul(float(1.0).sub(depth.mul(0.42)));

    // Radial depth-scaled edge vignette (keeps center crosshair ultra-clear for competitive play!)
    const centered = warpedUv.sub(vec2(0.5, 0.5)).mul(vec2(1.15, 1.0));
    const radialDist = clamp(length(centered).mul(1.42), float(0.0), float(1.35));
    const edgeMask = smoothstep(float(0.32), float(1.18), radialDist);

    // Authentic DP2 aqua-teal palette: brighter turquoise overhead, deeper river/moat teal at depth & edges
    const baseAqua = mix(uShallowColor, uDeepColor, clamp(depth.mul(0.78).add(float(1.0).sub(fragUv.y).mul(0.28)), float(0.0), float(1.0)));
    const deepCornerTint = uDeepColor.mul(0.55);
    const causticGlowColor = vec3(0.42, 0.86, 0.94);

    // Subtle refraction wave sheen along screen perimeter in ESPORTS/ULTRA
    const rimShimmer = smoothstep(float(0.68), float(1.18), radialDist)
      .mul(sin(fragUv.y.mul(22.0).add(t.mul(3.4))).mul(0.5).add(0.5))
      .mul(0.08)
      .mul(nonRaw);

    const rgb = mix(baseAqua, deepCornerTint, edgeMask.mul(0.45))
      .add(causticGlowColor.mul(causticBlend.mul(0.22)))
      .add(vec3(0.18, 0.62, 0.72).mul(rimShimmer));

    const centerAlpha = mix(uMaxCenterOpacity.mul(0.62), uMaxCenterOpacity, depth);
    const edgeAlpha = mix(uMaxEdgeOpacity.mul(0.66), uMaxEdgeOpacity, depth);
    const presetAlphaScale = mix(float(0.74), float(1.0), nonRaw);
    const rawAlpha = mix(centerAlpha, edgeAlpha, edgeMask)
      .add(causticBlend.mul(0.045))
      .mul(presetAlphaScale);
    const alpha = clamp(rawAlpha.mul(sub), float(0.0), float(0.52));

    return vec4(rgb, alpha);
  });

  const evaluated = veilRgba();
  mat.colorNode = evaluated.xyz;
  mat.opacityNode = evaluated.w;

  return {
    material: mat,
    uTime,
    uSubmersion,
    uDepthFactor,
    uQualityMode,
    uShallowColor,
    uDeepColor,
  };
}

interface BubbleMaterialHandle {
  material: THREE.MeshBasicNodeMaterial;
  uTime: ReturnType<typeof uniform<number>>;
  uSubmersion: ReturnType<typeof uniform<number>>;
  uQualityMode: ReturnType<typeof uniform<number>>;
}

function createUnderwaterBubbleMaterial(): BubbleMaterialHandle {
  const uTime = uniform(0.0);
  const uSubmersion = uniform(0.0);
  const uQualityMode = uniform(1.0);

  const mat = new THREE.MeshBasicNodeMaterial({
    transparent: true,
    depthTest: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    fog: false,
    toneMapped: false,
  });

  // Camera-local billboarded rising bubbles in true 3D perspective space (zero InstancedMesh!)
  mat.positionNode = Fn(() => {
    const localPos = positionLocal.toVar();
    const posRad = attribute('aBubblePosRadius', 'vec4');
    const meta = attribute('aBubbleMeta', 'vec4');
    const t = uTime.toVar();

    const phase = t.mul(3.6).add(meta.y);
    const wobbleX = float(1.0).add(sin(phase).mul(0.09));
    const wobbleY = float(1.0).sub(sin(phase).mul(0.075));
    const r = posRad.w;

    return vec3(
      posRad.x.add(localPos.x.mul(r).mul(wobbleX)),
      posRad.y.add(localPos.y.mul(r).mul(wobbleY)),
      posRad.z,
    );
  })();

  const bubbleRgba = Fn(() => {
    const qUv = uv().toVar();
    const meta = attribute('aBubbleMeta', 'vec4');
    const sub = clamp(uSubmersion, float(0.0), float(1.0));
    const q = clamp(uQualityMode, float(0.0), float(2.0));
    const nonRaw = smoothstep(float(0.1), float(0.9), q);

    const p = qUv.sub(vec2(0.5, 0.5)).mul(2.0);
    const r = length(p);
    const circleMask = float(1.0).sub(smoothstep(float(0.84), float(1.0), r));

    // Glassy Fresnel rim + translucent hollow aqua core
    const rim = pow(clamp(r, float(0.0), float(1.0)), float(2.8));
    // Crisp upper-left caustic specular dot + soft lower internal bounce crescent
    const specDist = length(p.sub(vec2(-0.32, 0.34)));
    const specDot = exp(specDist.mul(specDist).mul(-24.0)).mul(1.15);
    const bottomBounce = exp(length(p.sub(vec2(0.18, -0.44))).pow(float(2.0)).mul(-9.0))
      .mul(0.38)
      .mul(nonRaw);

    const coreColor = vec3(0.48, 0.86, 0.96);
    const rimColor = vec3(0.84, 0.97, 1.0);
    const rgb = mix(coreColor, rimColor, clamp(rim.mul(0.75).add(specDot), float(0.0), float(1.0)))
      .add(vec3(0.55, 0.92, 1.0).mul(bottomBounce));

    const bodyAlpha = mix(float(0.08), float(0.58), rim).add(specDot.mul(0.55)).add(bottomBounce.mul(0.25));
    const alpha = clamp(bodyAlpha.mul(circleMask).mul(meta.x).mul(meta.w).mul(sub), float(0.0), float(0.82));

    return vec4(rgb, alpha);
  });

  const evaluated = bubbleRgba();
  mat.colorNode = evaluated.xyz;
  mat.opacityNode = evaluated.w;

  return {
    material: mat,
    uTime,
    uSubmersion,
    uQualityMode,
  };
}

interface DropletMaterialHandle {
  material: THREE.MeshBasicNodeMaterial;
  uDropletDecay: ReturnType<typeof uniform<number>>;
  uQualityMode: ReturnType<typeof uniform<number>>;
}

function createSurfaceExitDropletMaterial(): DropletMaterialHandle {
  const uDropletDecay = uniform(0.0);
  const uQualityMode = uniform(1.0);

  const mat = new THREE.MeshBasicNodeMaterial({
    transparent: true,
    depthTest: false,
    depthWrite: false,
    side: THREE.DoubleSide,
    fog: false,
    toneMapped: false,
  });

  // NDC clip-space sliding lens droplets (aspect-corrected on CPU, zero InstancedMesh!)
  mat.vertexNode = Fn(() => {
    const localPos = positionLocal.toVar();
    const rect = attribute('aDropRect', 'vec4'); // (ndcX, ndcY, halfW, halfH)
    const x = rect.x.add(localPos.x.mul(rect.z).mul(2.0));
    const y = rect.y.add(localPos.y.mul(rect.w).mul(2.0));
    return vec4(x, y, float(0.0), float(1.0));
  })();

  const dropletRgba = Fn(() => {
    const qUv = uv().toVar();
    const meta = attribute('aDropMeta', 'vec4'); // (alpha, streakElongation, shimmer, tint)
    const decay = clamp(uDropletDecay, float(0.0), float(1.0));
    const q = clamp(uQualityMode, float(0.0), float(2.0));
    const nonRaw = smoothstep(float(0.1), float(0.9), q);

    // Teardrop shape: narrower tapering trail on top (+Y), plump beaded meniscus on bottom (-Y)
    const centered = qUv.sub(vec2(0.5, 0.5)).mul(2.0);
    const taper = mix(float(1.0), float(1.55), smoothstep(float(-0.2), float(0.95), centered.y));
    const shaped = vec2(centered.x.mul(taper), centered.y);
    const d = length(shaped);

    const dropMask = float(1.0).sub(smoothstep(float(0.76), float(1.0), d));
    const meniscusRim = smoothstep(float(0.48), float(0.92), d).mul(dropMask);

    // Bright refracted lower-bead highlight + crisp upper specular gleam
    const lowerRefract = exp(length(centered.sub(vec2(0.05, -0.42))).pow(float(2.0)).mul(-11.0));
    const topSpec = exp(length(centered.sub(vec2(-0.22, 0.24))).pow(float(2.0)).mul(-20.0)).mul(nonRaw);

    const waterTint = mix(vec3(0.58, 0.88, 0.96), vec3(0.86, 0.97, 1.0), meta.w);
    const rgb = waterTint
      .mul(float(0.82).add(meniscusRim.mul(0.32)))
      .add(vec3(0.92, 0.99, 1.0).mul(lowerRefract.mul(0.55).add(topSpec.mul(0.45))));

    const rawAlpha = mix(float(0.07), float(0.42), meniscusRim)
      .add(lowerRefract.mul(0.28))
      .add(topSpec.mul(0.22));
    const alpha = clamp(rawAlpha.mul(dropMask).mul(meta.x).mul(decay), float(0.0), float(0.58));

    return vec4(rgb, alpha);
  });

  const evaluated = dropletRgba();
  mat.colorNode = evaluated.xyz;
  mat.opacityNode = evaluated.w;

  return {
    material: mat,
    uDropletDecay,
    uQualityMode,
  };
}

// ============================================================================
// 2. UnderwaterFxSystem — Zero-GC Camera-Attached Underwater Immersion Controller
// ============================================================================

interface BubbleSlot {
  x: number;
  y: number;
  z: number;
  radius: number;
  riseSpeed: number;
  driftPhase: number;
  driftAmp: number;
  ageSec: number;
  lifeSec: number;
  alphaScale: number;
}

interface DropletSlot {
  ndcX: number;
  ndcY: number;
  radiusNdc: number;
  slideSpeed: number;
  accel: number;
  delaySec: number;
  alphaScale: number;
  tint: number;
  shimmer: number;
}

/**
 * Authentic DP2 Underwater Immersion System (`midnight2` river / `castle1` moat):
 * - **Strictly `0.00ms` GPU cost when dry:** all meshes (`veilMesh`, `bubbleMesh`, `dropletMesh`)
 *   and `root` stay `.visible = false` with zero buffer uploads and zero per-frame allocations!
 * - **When submerged:** subtle competitively readable DP2 aqua-teal veil (`0x0c4252`..`0x145e72`)
 *   with animated caustic shimmer, gentle wave-sway modulation, depth-scaled edge vignette, and
 *   rising 3D micro-bubbles (`InstancedBufferGeometry`, ZERO `InstancedMesh`!).
 * - **On surface exit:** clean `~0.75s` sliding lens-droplet clear keeping center crosshair clear,
 *   then automatically hides back to `0.00ms` dry cost!
 */
export class UnderwaterFxSystem {
  /** Camera-attached group holding `veilMesh`, `bubbleMesh`, and `dropletMesh`. */
  readonly root: THREE.Group;
  /** Fullscreen clip-space DP2 aqua-teal depth & caustic shimmer veil (`renderOrder = 900`). */
  readonly veilMesh: THREE.Mesh;
  /** Rising 3D camera-local micro-bubbles via `InstancedBufferGeometry` (`renderOrder = 901`). */
  readonly bubbleMesh: THREE.Mesh;
  /** Surface-exit sliding lens water droplets via `InstancedBufferGeometry` (`renderOrder = 902`). */
  readonly dropletMesh: THREE.Mesh;

  private readonly veilGeom: THREE.PlaneGeometry;
  private readonly veilHandle: VeilMaterialHandle;

  private readonly bubbleGeom: THREE.InstancedBufferGeometry;
  private readonly bubbleHandle: BubbleMaterialHandle;
  private readonly bubblePosRadiusData = new Float32Array(MAX_BUBBLES * 4);
  private readonly bubbleMetaData = new Float32Array(MAX_BUBBLES * 4);
  private readonly bubblePosRadiusAttr: THREE.InstancedBufferAttribute;
  private readonly bubbleMetaAttr: THREE.InstancedBufferAttribute;
  private readonly bubbles: BubbleSlot[] = [];

  private readonly dropletGeom: THREE.InstancedBufferGeometry;
  private readonly dropletHandle: DropletMaterialHandle;
  private readonly dropletRectData = new Float32Array(MAX_DROPLETS * 4);
  private readonly dropletMetaData = new Float32Array(MAX_DROPLETS * 4);
  private readonly dropletRectAttr: THREE.InstancedBufferAttribute;
  private readonly dropletMetaAttr: THREE.InstancedBufferAttribute;
  private readonly droplets: DropletSlot[] = [];

  private readonly shallowColor: THREE.Color;
  private readonly deepColor: THREE.Color;
  private readonly dropletDurationSec: number;

  private preset: UnderwaterQualityPreset;
  private attachedCamera: THREE.PerspectiveCamera | null = null;
  private disposed = false;

  // Dynamic simulation state
  private inWater = false;
  private targetWaterDepthMeters = 0;
  private smoothedWaterDepthMeters = 0;
  private submersion = 0;
  private dropletDecay = 0;
  private dropletElapsedSec = 0;
  private elapsedTimeSec = 0;
  private seedCounter = 1;
  private activeBubbleCount = 0;
  private activeDropletCount = 0;

  // Preallocated scratch & read-only return objects (zero per-frame GC!)
  private readonly tmpInvQuat = new THREE.Quaternion();
  private readonly tmpWorldUpLocal = new THREE.Vector3(0, 1, 0);
  private readonly renderObjectsList: THREE.Mesh[];
  private readonly swayOffsets: UnderwaterSwayOffsets = { rollRad: 0, pitchOffsetRad: 0 };
  private readonly fogParams: UnderwaterFogParams;

  constructor(options?: UnderwaterFxOptions) {
    this.preset = options?.preset ?? 'esports';
    this.dropletDurationSec = Math.max(0.25, Math.min(2.5, options?.dropletDurationSec ?? DEFAULT_DROPLET_DURATION_SEC));
    this.shallowColor = new THREE.Color(options?.shallowTintColor ?? DEFAULT_SHALLOW_HEX);
    this.deepColor = new THREE.Color(options?.deepTintColor ?? DEFAULT_DEEP_HEX);
    const maxCenterOpacity = Math.max(0.08, Math.min(0.4, options?.maxCenterOpacity ?? 0.23));
    const maxEdgeOpacity = Math.max(maxCenterOpacity + 0.05, Math.min(0.55, options?.maxEdgeOpacity ?? 0.44));

    this.fogParams = {
      active: false,
      blend: 0,
      colorHex: this.shallowColor.getHex(),
      color: this.shallowColor.clone(),
      density: 0,
    };

    // 0. Root container (attached cleanly to PerspectiveCamera)
    this.root = new THREE.Group();
    this.root.name = 'dp3_underwater_fx_root';
    tagUnderwaterOverlayObject(this.root);
    this.root.visible = false;

    // 1. Fullscreen DP2 aqua-teal depth & caustic veil (retain `normal` so Three.js TSL emits 0 warnings)
    this.veilGeom = new THREE.PlaneGeometry(1, 1);
    this.veilHandle = createUnderwaterVeilMaterial({
      shallowColor: this.shallowColor,
      deepColor: this.deepColor,
      maxCenterOpacity,
      maxEdgeOpacity,
    });
    this.veilMesh = new THREE.Mesh(this.veilGeom, this.veilHandle.material);
    this.veilMesh.name = 'dp3_underwater_veil';
    this.veilMesh.renderOrder = 900;
    tagUnderwaterOverlayObject(this.veilMesh);
    this.veilMesh.visible = false;
    this.root.add(this.veilMesh);

    // 2. Rising 3D micro-bubbles (`InstancedBufferGeometry` + `InstancedBufferAttribute`, ZERO `InstancedMesh`!)
    this.bubbleGeom = createUnitQuadInstancedGeometry();
    this.bubblePosRadiusAttr = new THREE.InstancedBufferAttribute(this.bubblePosRadiusData, 4);
    this.bubblePosRadiusAttr.setUsage(THREE.DynamicDrawUsage);
    this.bubbleMetaAttr = new THREE.InstancedBufferAttribute(this.bubbleMetaData, 4);
    this.bubbleMetaAttr.setUsage(THREE.DynamicDrawUsage);
    this.bubbleGeom.setAttribute('aBubblePosRadius', this.bubblePosRadiusAttr);
    this.bubbleGeom.setAttribute('aBubbleMeta', this.bubbleMetaAttr);

    this.bubbleHandle = createUnderwaterBubbleMaterial();
    this.bubbleMesh = new THREE.Mesh(this.bubbleGeom, this.bubbleHandle.material);
    this.bubbleMesh.name = 'dp3_underwater_bubbles';
    this.bubbleMesh.renderOrder = 901;
    tagUnderwaterOverlayObject(this.bubbleMesh);
    this.bubbleMesh.visible = false;
    this.root.add(this.bubbleMesh);

    for (let i = 0; i < MAX_BUBBLES; i++) {
      this.bubbles.push({
        x: 0,
        y: 0,
        z: -1.5,
        radius: 0.02,
        riseSpeed: 0.45,
        driftPhase: 0,
        driftAmp: 0.08,
        ageSec: 0,
        lifeSec: 2.0,
        alphaScale: 0.7,
      });
    }

    // 3. Surface-exit sliding lens droplets (`InstancedBufferGeometry` + `InstancedBufferAttribute`, ZERO `InstancedMesh`!)
    this.dropletGeom = createUnitQuadInstancedGeometry();
    this.dropletRectAttr = new THREE.InstancedBufferAttribute(this.dropletRectData, 4);
    this.dropletRectAttr.setUsage(THREE.DynamicDrawUsage);
    this.dropletMetaAttr = new THREE.InstancedBufferAttribute(this.dropletMetaData, 4);
    this.dropletMetaAttr.setUsage(THREE.DynamicDrawUsage);
    this.dropletGeom.setAttribute('aDropRect', this.dropletRectAttr);
    this.dropletGeom.setAttribute('aDropMeta', this.dropletMetaAttr);

    this.dropletHandle = createSurfaceExitDropletMaterial();
    this.dropletMesh = new THREE.Mesh(this.dropletGeom, this.dropletHandle.material);
    this.dropletMesh.name = 'dp3_underwater_droplets';
    this.dropletMesh.renderOrder = 902;
    tagUnderwaterOverlayObject(this.dropletMesh);
    this.dropletMesh.visible = false;
    this.root.add(this.dropletMesh);

    for (let i = 0; i < MAX_DROPLETS; i++) {
      this.droplets.push({
        ndcX: 0,
        ndcY: 0,
        radiusNdc: 0.025,
        slideSpeed: 0.4,
        accel: 0.9,
        delaySec: 0,
        alphaScale: 0.8,
        tint: 0.5,
        shimmer: 0,
      });
    }

    this.renderObjectsList = [this.veilMesh, this.bubbleMesh, this.dropletMesh];
    this.syncPresetUniforms();
  }

  /**
   * Attaches the underwater overlay group cleanly to `camera` (or detaches when `null`).
   * Safe and idempotent to call across map switches or camera swaps.
   */
  attachToCamera(camera: THREE.PerspectiveCamera | null): void {
    if (this.disposed) return;
    if (camera === null) {
      this.root.removeFromParent();
      this.attachedCamera = null;
      return;
    }
    if (this.attachedCamera !== camera || this.root.parent !== camera) {
      this.root.removeFromParent();
      this.root.position.set(0, 0, 0);
      this.root.quaternion.identity();
      this.root.scale.set(1, 1, 1);
      camera.add(this.root);
      this.attachedCamera = camera;
    }
  }

  /**
   * Switches rendering quality preset with ZERO shader recompiles and ZERO buffer reallocations.
   */
  setPreset(preset: UnderwaterQualityPreset): void {
    if (this.preset === preset) return;
    this.preset = preset;
    this.syncPresetUniforms();
  }

  /**
   * Updates the player camera's submerged state and optional depth beneath the water surface (in meters).
   * Transitioning `true -> false` automatically triggers the `~0.75s` surface-exit droplet clear!
   */
  setState(inWater: boolean, waterDepthMeters?: number): void {
    if (this.disposed) return;

    const wasInWater = this.inWater;
    const nextInWater = Boolean(inWater);
    this.inWater = nextInWater;

    if (nextInWater) {
      const depth =
        waterDepthMeters !== undefined && Number.isFinite(waterDepthMeters)
          ? Math.max(0, waterDepthMeters)
          : Math.max(0.6, this.targetWaterDepthMeters || 1.0);
      this.targetWaterDepthMeters = depth;

      if (!wasInWater) {
        // Fresh submersion: clear lingering exit droplets and seed immediate bubble field
        this.dropletDecay = 0;
        this.dropletElapsedSec = 0;
        this.dropletMesh.visible = false;
        this.dropletGeom.instanceCount = 0;
        this.activeDropletCount = 0;
        this.smoothedWaterDepthMeters = depth;
        this.seedBubbleField(true);
      }
    } else {
      this.targetWaterDepthMeters = 0;
      if (wasInWater) {
        // Clean surface exit: trigger ~0.75s sliding lens droplet clear
        this.dropletDecay = 1.0;
        this.dropletElapsedSec = 0;
        this.seedExitDroplets();
      }
    }
  }

  /**
   * Advances underwater caustics, rising micro-bubbles, surface-exit droplets, sway offsets,
   * and underwater fog tinting. Strictly returns early (`0.00ms`, zero buffer uploads, zero GC)
   * whenever dry and droplet clear has completed!
   */
  update(dtSec: number, camera: THREE.PerspectiveCamera): void {
    if (this.disposed) return;

    if (camera && this.attachedCamera !== camera && this.root.parent !== camera) {
      this.attachToCamera(camera);
    }

    const dt = Number.isFinite(dtSec) ? Math.max(0, Math.min(0.1, dtSec)) : 0;

    // Fast 0.00ms dry early-exit: zero uniforms, zero uploads, zero draw calls!
    if (!this.inWater && this.submersion <= DRY_EPSILON && this.dropletDecay <= DRY_EPSILON) {
      this.enforceDryHiddenState();
      return;
    }

    this.elapsedTimeSec += dt;

    // 1. Smoothly track submersion & depth
    if (this.inWater) {
      const alphaIn = dt > 0 ? 1 - Math.exp(-SUBMERGE_IN_RATE * dt) : 1;
      this.submersion += (1 - this.submersion) * alphaIn;
      if (1 - this.submersion < DRY_EPSILON) this.submersion = 1;

      const depthAlpha = dt > 0 ? 1 - Math.exp(-DEPTH_SMOOTH_RATE * dt) : 1;
      this.smoothedWaterDepthMeters += (this.targetWaterDepthMeters - this.smoothedWaterDepthMeters) * depthAlpha;
    } else {
      const alphaOut = dt > 0 ? 1 - Math.exp(-SUBMERGE_OUT_RATE * dt) : 1;
      this.submersion += (0 - this.submersion) * alphaOut;
      if (this.submersion <= DRY_EPSILON) {
        this.submersion = 0;
        this.smoothedWaterDepthMeters = 0;
      }
    }

    // 2. Advance surface-exit droplet decay (~0.75s slide-down & clear)
    if (!this.inWater && this.dropletDecay > 0) {
      this.dropletElapsedSec += dt;
      const tNorm = Math.min(1, this.dropletElapsedSec / this.dropletDurationSec);
      // Smooth ease-out fade so droplets stay crisp mid-slide and vanish cleanly by duration end
      this.dropletDecay = tNorm >= 1 ? 0 : (1 - tNorm) * (1 - tNorm * 0.35);
      if (this.dropletDecay <= DRY_EPSILON) {
        this.dropletDecay = 0;
      }
    } else if (this.inWater) {
      this.dropletDecay = 0;
    }

    // Check if everything just finished fading to dry on this exact tick
    if (!this.inWater && this.submersion <= DRY_EPSILON && this.dropletDecay <= DRY_EPSILON) {
      this.enforceDryHiddenState();
      return;
    }

    this.root.visible = true;

    // 3. Update underwater veil uniforms & visibility
    const depthFactor = Math.max(0, Math.min(1, this.smoothedWaterDepthMeters / 3.5));
    const showVeil = this.submersion > DRY_EPSILON;
    this.veilMesh.visible = showVeil;
    if (showVeil) {
      this.veilHandle.uTime.value = this.elapsedTimeSec;
      this.veilHandle.uSubmersion.value = this.submersion;
      this.veilHandle.uDepthFactor.value = depthFactor;
    }

    // 4. Update rising 3D micro-bubbles (strictly when submerged; zero uploads when hidden!)
    const showBubbles = this.inWater || this.submersion > 0.04;
    if (showBubbles) {
      this.updateBubbles(dt, camera);
      this.bubbleHandle.uTime.value = this.elapsedTimeSec;
      this.bubbleHandle.uSubmersion.value = this.submersion;
      this.bubbleMesh.visible = this.activeBubbleCount > 0;
    } else {
      this.bubbleMesh.visible = false;
      this.bubbleGeom.instanceCount = 0;
      this.activeBubbleCount = 0;
    }

    // 5. Update sliding surface-exit lens droplets (strictly during ~0.75s post-exit window!)
    const showDroplets = !this.inWater && this.dropletDecay > DRY_EPSILON;
    if (showDroplets) {
      const aspect =
        camera && Number.isFinite(camera.aspect) && camera.aspect > 0.25 ? camera.aspect : 16 / 9;
      this.updateDroplets(dt, aspect);
      this.dropletHandle.uDropletDecay.value = this.dropletDecay;
      this.dropletMesh.visible = this.activeDropletCount > 0;
    } else {
      this.dropletMesh.visible = false;
      this.dropletGeom.instanceCount = 0;
      this.activeDropletCount = 0;
    }

    // 6. Update non-destructive camera sway offsets (`0` in RAW or dry!)
    if (showVeil && this.preset !== 'raw') {
      const swayScale = this.submersion * (this.preset === 'ultra' ? 1.0 : 0.78);
      this.swayOffsets.rollRad =
        (Math.sin(this.elapsedTimeSec * 1.45) * 0.0085 + Math.cos(this.elapsedTimeSec * 0.82) * 0.0025) *
        swayScale;
      this.swayOffsets.pitchOffsetRad =
        (Math.sin(this.elapsedTimeSec * 1.12 + 0.7) * 0.0045 + Math.cos(this.elapsedTimeSec * 2.05) * 0.0015) *
        swayScale;
    } else {
      this.swayOffsets.rollRad = 0;
      this.swayOffsets.pitchOffsetRad = 0;
    }

    // 7. Update underwater FogExp2 recommendation (instant clean restore when dry!)
    if (showVeil) {
      this.fogParams.active = true;
      this.fogParams.blend = this.submersion;
      this.fogParams.color.copy(this.shallowColor).lerp(this.deepColor, depthFactor * 0.85);
      this.fogParams.colorHex = this.fogParams.color.getHex();
      const baseDensity = 0.034 + depthFactor * 0.032;
      const presetFogScale = this.preset === 'raw' ? 0.75 : 1.0;
      this.fogParams.density = baseDensity * presetFogScale * this.submersion;
    } else {
      this.fogParams.active = false;
      this.fogParams.blend = 0;
      this.fogParams.density = 0;
    }
  }

  /** Returns a clean snapshot of current underwater immersion, droplet decay, and visibility telemetry. */
  getState(): UnderwaterState {
    return {
      inWater: this.inWater,
      waterDepthMeters: this.smoothedWaterDepthMeters,
      submersion: this.submersion,
      dropletDecay: this.dropletDecay,
      active: this.veilMesh.visible || this.bubbleMesh.visible || this.dropletMesh.visible,
      preset: this.preset,
      activeBubbleCount: this.activeBubbleCount,
      activeDropletCount: this.activeDropletCount,
      veilVisible: this.veilMesh.visible,
      bubblesVisible: this.bubbleMesh.visible,
      dropletsVisible: this.dropletMesh.visible,
    };
  }

  /** Returns the three camera-attached render meshes (`[veilMesh, bubbleMesh, dropletMesh]`). */
  getRenderObjects(): THREE.Mesh[] {
    return this.renderObjectsList;
  }

  /**
   * Returns optional subtle non-destructive underwater camera sway offsets (`{ rollRad, pitchOffsetRad }`)
   * without directly mutating camera Euler angles (returns `0, 0` when dry or in `'raw'`).
   */
  getCameraSwayOffsets(): Readonly<UnderwaterSwayOffsets> {
    return this.swayOffsets;
  }

  /**
   * Returns optional underwater `FogExp2` tint/density parameters so `engine.ts` can smoothly
   * tint scene fog while submerged and restore the arena fog immediately upon surfacing.
   */
  getUnderwaterFogParams(): Readonly<UnderwaterFogParams> {
    return this.fogParams;
  }

  /** Releases all GPU geometries, materials, and camera attachment cleanly. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.enforceDryHiddenState();
    this.root.removeFromParent();
    this.attachedCamera = null;

    this.veilGeom.dispose();
    this.veilHandle.material.dispose();

    this.bubbleGeom.dispose();
    this.bubbleHandle.material.dispose();

    this.dropletGeom.dispose();
    this.dropletHandle.material.dispose();
  }

  // --------------------------------------------------------------------------
  // Internal Zero-GC Simulation Helpers
  // --------------------------------------------------------------------------

  private syncPresetUniforms(): void {
    const q = qualityModeFromPreset(this.preset);
    this.veilHandle.uQualityMode.value = q;
    this.bubbleHandle.uQualityMode.value = q;
    this.dropletHandle.uQualityMode.value = q;
  }

  private enforceDryHiddenState(): void {
    this.submersion = 0;
    this.smoothedWaterDepthMeters = 0;
    this.dropletDecay = 0;
    this.activeBubbleCount = 0;
    this.activeDropletCount = 0;

    this.veilMesh.visible = false;
    this.bubbleMesh.visible = false;
    this.dropletMesh.visible = false;
    this.root.visible = false;

    this.bubbleGeom.instanceCount = 0;
    this.dropletGeom.instanceCount = 0;

    this.swayOffsets.rollRad = 0;
    this.swayOffsets.pitchOffsetRad = 0;

    this.fogParams.active = false;
    this.fogParams.blend = 0;
    this.fogParams.density = 0;
  }

  private resetBubbleSlot(slot: BubbleSlot, index: number, staggerFullHeight: boolean): void {
    const s = this.seedCounter++ * 1.37 + index * 19.73;
    const h0 = hash01(s + 1.1);
    const h1 = hash01(s + 2.3);
    const h2 = hash01(s + 3.7);
    const h3 = hash01(s + 5.1);
    const h4 = hash01(s + 7.9);
    const h5 = hash01(s + 11.3);

    // Depth strictly outside camera.near (0.1m) & FP viewmodel barrel zone
    const z = -(0.65 + h0 * 2.45);
    const spanX = 0.65 + Math.abs(z) * 0.72;
    const spanY = 0.48 + Math.abs(z) * 0.45;

    // Gentle peripheral bias keeps dead-center crosshair crisp while surrounding the viewer naturally
    let x = (h1 * 2 - 1) * spanX;
    if (Math.abs(x) < 0.14) {
      x += x >= 0 ? 0.14 : -0.14;
    }

    slot.x = x;
    slot.y = staggerFullHeight ? (h2 * 2 - 1) * spanY : -spanY - h2 * 0.35;
    slot.z = z;
    slot.radius = 0.011 + h3 * h3 * 0.032; // Mostly delicate micro-bubbles with occasional medium pearlescent bubbles
    slot.riseSpeed = 0.34 + h4 * 0.56;
    slot.driftPhase = h5 * Math.PI * 2;
    slot.driftAmp = 0.05 + h3 * 0.11;
    slot.lifeSec = 1.65 + h4 * 1.9;
    slot.ageSec = staggerFullHeight ? h5 * slot.lifeSec : 0;
    slot.alphaScale = 0.55 + h1 * 0.4;
  }

  private seedBubbleField(staggerFullHeight: boolean): void {
    for (let i = 0; i < MAX_BUBBLES; i++) {
      this.resetBubbleSlot(this.bubbles[i], i, staggerFullHeight);
    }
  }

  private updateBubbles(dt: number, camera: THREE.PerspectiveCamera): void {
    const count = activeBubblesForPreset(this.preset);
    this.activeBubbleCount = count;

    // Project world +Y into camera-local space so bubbles genuinely stream toward the water surface above!
    if (camera) {
      this.tmpInvQuat.copy(camera.quaternion).invert();
      this.tmpWorldUpLocal.set(0, 1, 0).applyQuaternion(this.tmpInvQuat);
    } else {
      this.tmpWorldUpLocal.set(0, 1, 0);
    }

    const upX = this.tmpWorldUpLocal.x;
    const upY = this.tmpWorldUpLocal.y;
    const upZ = this.tmpWorldUpLocal.z;
    const posBuf = this.bubblePosRadiusData;
    const metaBuf = this.bubbleMetaData;
    const t = this.elapsedTimeSec;

    for (let i = 0; i < count; i++) {
      const b = this.bubbles[i];
      b.ageSec += dt;

      const wobble = Math.sin(t * 2.6 + b.driftPhase) * b.driftAmp;
      b.x += (upX * b.riseSpeed + wobble) * dt;
      b.y += upY * b.riseSpeed * dt;
      b.z += upZ * b.riseSpeed * dt;

      const maxSpanY = 0.65 + Math.abs(b.z) * 0.52;
      if (b.ageSec >= b.lifeSec || b.y > maxSpanY || b.z > -0.35 || b.z < -3.6) {
        this.resetBubbleSlot(b, i, false);
      }

      const lifeT = b.ageSec / Math.max(0.1, b.lifeSec);
      const fadeIn = Math.min(1, lifeT * 5.0);
      const fadeOut = Math.min(1, (1 - lifeT) * 3.5);
      const depthFade = Math.max(0, Math.min(1, (Math.abs(b.z) - 0.38) * 1.4)) *
        Math.max(0, Math.min(1, (3.45 - Math.abs(b.z)) * 0.7));

      const o = i * 4;
      posBuf[o] = b.x;
      posBuf[o + 1] = b.y;
      posBuf[o + 2] = b.z;
      posBuf[o + 3] = b.radius;

      metaBuf[o] = b.alphaScale * fadeIn * fadeOut;
      metaBuf[o + 1] = b.driftPhase;
      metaBuf[o + 2] = b.driftAmp;
      metaBuf[o + 3] = depthFade;
    }

    this.bubbleGeom.instanceCount = count;
    if (count > 0) {
      this.bubblePosRadiusAttr.clearUpdateRanges();
      this.bubblePosRadiusAttr.addUpdateRange(0, count * 4);
      this.bubblePosRadiusAttr.needsUpdate = true;

      this.bubbleMetaAttr.clearUpdateRanges();
      this.bubbleMetaAttr.addUpdateRange(0, count * 4);
      this.bubbleMetaAttr.needsUpdate = true;
    }
  }

  private seedExitDroplets(): void {
    for (let i = 0; i < MAX_DROPLETS; i++) {
      const s = this.seedCounter++ * 2.13 + i * 31.17;
      const h0 = hash01(s + 0.7);
      const h1 = hash01(s + 1.9);
      const h2 = hash01(s + 3.3);
      const h3 = hash01(s + 4.7);
      const h4 = hash01(s + 6.1);

      // Ring distribution around viewport keeping center crosshair (r < 0.32 NDC) crystal clear!
      const angle = (i / MAX_DROPLETS) * Math.PI * 2 + (h0 - 0.5) * 0.42;
      const rad = 0.42 + h1 * 0.54;
      let ndcX = Math.cos(angle) * rad * 1.04;
      let ndcY = Math.sin(angle) * rad * 0.94 + 0.12;
      const centerDist = Math.hypot(ndcX, ndcY);
      if (centerDist < 0.34) {
        const push = 0.34 / Math.max(0.01, centerDist);
        ndcX *= push;
        ndcY *= push;
      }
      ndcX = Math.max(-0.95, Math.min(0.95, ndcX));
      ndcY = Math.max(-0.75, Math.min(0.94, ndcY));

      const d = this.droplets[i];
      d.ndcX = ndcX;
      d.ndcY = ndcY;
      d.radiusNdc = 0.018 + h2 * h2 * 0.032;
      d.slideSpeed = 0.22 + h3 * 0.48;
      d.accel = 0.65 + h4 * 1.15;
      d.delaySec = h0 * 0.12;
      d.alphaScale = 0.58 + h3 * 0.38;
      d.tint = h4;
      d.shimmer = h1 * Math.PI * 2;
    }
  }

  private updateDroplets(dt: number, aspect: number): void {
    const count = activeDropletsForPreset(this.preset);
    this.activeDropletCount = count;

    const invAspect = 1 / Math.max(0.5, aspect);
    const rectBuf = this.dropletRectData;
    const metaBuf = this.dropletMetaData;
    const elapsed = this.dropletElapsedSec;

    for (let i = 0; i < count; i++) {
      const d = this.droplets[i];
      const activeT = Math.max(0, elapsed - d.delaySec);
      const speed = d.slideSpeed + d.accel * activeT;
      if (activeT > 0) {
        d.ndcY -= speed * dt;
        // Subtle organic lateral lens meander as droplet slides downward
        d.ndcX += Math.sin(activeT * 9.0 + d.shimmer) * 0.035 * dt;
      }

      // Elongate vertically into a sleek running streak as speed builds
      const streak = 1.15 + Math.min(1.35, activeT * 1.9);
      const halfW = d.radiusNdc * invAspect;
      const halfH = d.radiusNdc * streak;

      // Hide droplets that slid cleanly off bottom of lens & keep dead-center crosshair unobscured
      const onScreenFade = d.ndcY < -1.15 ? 0 : Math.min(1, (d.ndcY + 1.15) * 3.0);
      const centerDist = Math.hypot(d.ndcX, d.ndcY);
      const crosshairClearFade = Math.max(0.15, Math.min(1, (centerDist - 0.16) / 0.18));

      const o = i * 4;
      rectBuf[o] = d.ndcX;
      rectBuf[o + 1] = d.ndcY;
      rectBuf[o + 2] = halfW;
      rectBuf[o + 3] = halfH;

      metaBuf[o] = d.alphaScale * onScreenFade * crosshairClearFade;
      metaBuf[o + 1] = streak;
      metaBuf[o + 2] = d.shimmer;
      metaBuf[o + 3] = d.tint;
    }

    this.dropletGeom.instanceCount = count;
    if (count > 0) {
      this.dropletRectAttr.clearUpdateRanges();
      this.dropletRectAttr.addUpdateRange(0, count * 4);
      this.dropletRectAttr.needsUpdate = true;

      this.dropletMetaAttr.clearUpdateRanges();
      this.dropletMetaAttr.addUpdateRange(0, count * 4);
      this.dropletMetaAttr.needsUpdate = true;
    }
  }
}
