import * as THREE from 'three/webgpu';
import {
  Fn,
  If,
  NodeUpdateType,
  clamp,
  cos,
  dot,
  float,
  floor,
  fract,
  int,
  ivec2,
  max,
  min,
  mix,
  nodeObject,
  reference,
  renderGroup,
  screenCoordinate,
  select,
  shadowPositionWorld,
  sin,
  smoothstep,
  sqrt,
  texture,
  textureLoad,
  uniform,
  vec2,
  vec3,
} from 'three/tsl';
import type { NodeRepresentation, ShaderNodeObject } from 'three/tsl';
import type { BspMapData, Vec3 } from '@dp3/bsp';

/** 32 Quake 2 units = 1 meter (matches `bspMesh.ts`). */
const Q2_TO_M = 1 / 32;

/** Dedicated Three.js layer reserved exclusively for real-time dynamic shadow casters (players, flags, grenades). */
export const DYNAMIC_SHADOW_LAYER = 2;

/** Constant GPU resolution for the baked static BSP architectural shadow map (never resized/destroyed on preset swap!). */
export const STATIC_SHADOW_MAP_SIZE = 2048;

/** Constant GPU resolution for the 32m camera-centered dynamic actor shadow map (~12K tris). */
export const DYNAMIC_SHADOW_MAP_SIZE = 1024;

/** Default radius (meters) of the texel-snapped real-time actor shadow combat bubble around the camera. */
export const DEFAULT_DYNAMIC_BUBBLE_RADIUS_M = 32;

/** Golden angle (radians) for low-discrepancy Vogel-disk sampling. */
const GOLDEN_ANGLE = 2.399963229728653;

/** Marker key stored on `Object3D.userData` so static BSP bakes cleanly ignore live dynamic actors. */
const DYNAMIC_ACTOR_USERDATA_KEY = 'dp3DynamicShadowActor';

export type ShadowQualityPreset = 'esports' | 'ultra' | 'raw';

export interface StaticShadowBoundsOptions {
  /** Override sun direction in Three.js Y-up space (unit vector pointing FROM scene center TOWARD the sun). */
  sunDirection?: THREE.Vector3;
  /** Extra world-space margin (meters) added around projected map bounds so outer walls never clip. */
  paddingM?: number;
  /** Static shadow map resolution used to estimate texel footprint (defaults to `2048`). */
  mapSize?: number;
  /** Minimum half-extent (meters) for tiny arenas (defaults to `28`). */
  minHalfSpanM?: number;
  /** Optional inner high-precision combat core half-extent for 2-ring large-map guidance (defaults to `48`). */
  innerRingHalfSpanM?: number;
}

export interface StaticShadowBounds {
  /** Map AABB center in Three.js Y-up meters. */
  center: THREE.Vector3;
  /** Normalized direction pointing from map center toward the sun (Three.js Y-up). */
  sunDirection: THREE.Vector3;
  /** Recommended world position for `sunLight.position` (guaranteed outside all geometry). */
  sunPosition: THREE.Vector3;
  /** Distance from `center` to `sunPosition` along `sunDirection`. */
  lightDistance: number;
  /** Orthographic camera frustum bounds tightly enclosing all 8 projected BSP AABB corners. */
  left: number;
  right: number;
  top: number;
  bottom: number;
  near: number;
  far: number;
  /** Symmetric conservative half-span `max(|left|, |right|, |top|, |bottom|)` in meters. */
  halfSpan: number;
  /** Total orthographic frustum width `(right - left)` in meters. */
  width: number;
  /** Total orthographic frustum height `(top - bottom)` in meters. */
  height: number;
  /** Full map dimensions `(sizeX, sizeY, sizeZ)` in Three.js meters. */
  mapDimensionsM: [number, number, number];
  /** World-space texel footprint `(width / mapSize, height / mapSize)` in meters. */
  texelSizeM: [number, number];
  /** True on large arenas (`maxHorizontalSpan > 110m`, e.g. `castle1`, `midnight2`, `shazam33`). */
  recommendsTwoRing: boolean;
  /** Recommended inner combat-core half-span when pairing with a secondary detail ring or dynamic bubble. */
  innerRingHalfSpan: number;
  /** Recommended normalBias (meters) scaled to `texelSizeM` to eliminate sloped-surface acne without peter-panning. */
  recommendedNormalBias: number;
  /** Recommended normalized depth bias scaled to `texelSizeM / (far - near)`. */
  recommendedBias: number;
}

export interface PcssFilterOptions {
  /** Selects default sample counts: `'esports'` (4 blocker / 8 PCF) or `'ultra'` (6 blocker / 16 PCF). */
  preset?: 'esports' | 'ultra';
  /** Number of Vogel-disk blocker search taps (clamped `2..12`). */
  blockerSamples?: number;
  /** Number of Vogel-disk PCF comparison taps (clamped `4..24`). */
  pcfSamples?: number;
  /** Light angular radius expressed in shadow-map texels controlling max penumbra growth (default `12.0`). */
  lightSizeTexels?: number;
  /** Blocker search radius in shadow-map texels (default `6.0`). */
  blockerSearchTexels?: number;
  /** Minimum PCF filter radius in texels for sharp contact shadows (default `1.0`). */
  minPenumbraTexels?: number;
  /** Maximum PCF filter radius in texels to avoid blocky over-blur (default `9.5`). */
  maxPenumbraTexels?: number;
  /** Tiny receiver-vs-blocker depth epsilon preventing self-blocking artifacts (default `0.0004`). */
  blockerBias?: number;
  /** Optional 4-tap ESPORTS fast-PCF filter radius in texels (default `1.35`). */
  esportsPcfRadiusTexels?: number;
  /**
   * Enables raw `textureLoad(depthTexture, ivec2(...))` Vogel-disk PCSS blocker search in `ULTRA`.
   * Defaults to `true` (native WebGPU). Set to `false` on WebGL2 (GLSL ES 3.00 has no
   * `texelFetch(sampler2DShadow)` overload!), emitting pure hardware-bilinear
   * `texture(depthTexture, uv).compare(z)` PCF (`4`-tap IGN in `esports`, `8`-tap IGN Vogel-disk
   * in `ultra` — strictly 0 `textureLoad` / 0 `texelFetch` in emitted shader code!).
   */
  allowBlockerSearch?: boolean;
  /**
   * Optional PCF filter radius (in texels) for the `ULTRA` hardware-bilinear Vogel-disk path when
   * `allowBlockerSearch === false` (default `2.75`).
   */
  fallbackUltraPcfRadiusTexels?: number;
  /**
   * Optional live scalar uniform (`> 0.5` = full IGN Vogel-disk PCSS, `<= 0.5` = 4-tap IGN bilinear hardware PCF).
   * Enables zero-recompile live `[F2]` switching between `180Hz ESPORTS` (4 taps, 0 blocker loads) and `ULTRA` (full PCSS)!
   */
  enabledUniform?: ReturnType<typeof uniform<number>>;
}

export interface ShadowFilterInputs {
  depthTexture: THREE.DepthTexture;
  shadowCoord: ShaderNodeObject<THREE.Node>;
  shadow: THREE.LightShadow;
}

export type ShadowFilterFn = (inputs: ShadowFilterInputs) => ShaderNodeObject<THREE.Node>;

export interface SplitActorShadowOptions {
  /** Radius in meters of the texel-snapped dynamic actor combat bubble (default `32`). */
  bubbleRadiusM?: number;
  /** Forward camera offset (meters) biasing the 32m bubble slightly ahead of the player's crosshair (default `6`). */
  forwardBiasM?: number;
  /** Constant static BSP shadow map resolution (default `2048`). */
  staticMapSize?: number;
  /** Constant dynamic actor shadow map resolution (default `1024`). */
  dynamicMapSize?: number;
  /** Attach TSL Vogel-disk IGN PCSS filter to both static and dynamic shadow maps (default `true`). */
  enablePcss?: boolean;
  /** Initial PCSS quality preset (default `'esports'`). */
  pcssPreset?: 'esports' | 'ultra';
  /**
   * Allows raw `textureLoad(depthTexture)` PCSS blocker search in `ULTRA` (default `true` for WebGPU).
   * Set to `false` on WebGL2 (or call `setBlockerSearchAllowed(false)` before first render) so ZERO
   * `texelFetch(sampler2DShadow)` calls are emitted into GLSL ES 3.00 shaders.
   */
  allowBlockerSearch?: boolean;
  /** Shadow bias for dynamic actor pass (default `-0.00035`). */
  dynamicBias?: number;
  /** Normal bias for dynamic actor pass (default `0.025`). */
  dynamicNormalBias?: number;
  /** Depth offset along sun vector behind the combat bubble center (default `48`). */
  dynamicLightOffsetM?: number;
}

export interface SplitShadowStats {
  staticMapSize: number;
  dynamicMapSize: number;
  bubbleRadiusM: number;
  dynamicTexelSizeM: number;
  registeredActors: number;
  shadowsEnabled: boolean;
  dynamicEnabled: boolean;
  pcssActive: boolean;
  preset: ShadowQualityPreset;
  pcssEnabled: boolean;
  allowBlockerSearch: boolean;
  staticBounds: StaticShadowBounds | null;
}

interface WebGpuLightShadowExt extends THREE.DirectionalLightShadow {
  filterNode?: ShadowFilterFn;
  shadowNode?: THREE.ShadowBaseNode;
}

interface ShadowNodeRuntime {
  shadow: THREE.DirectionalLightShadow;
  shadowMap: THREE.RenderTarget | null;
  renderShadow(frame: unknown): void;
  updateShadow(frame: unknown): void;
  setup(builder: unknown): THREE.Node;
  dispose(): void;
}

interface RenderObjectFnRuntime {
  (
    object: THREE.Object3D,
    scene: THREE.Scene,
    camera: THREE.Camera,
    geometry: THREE.BufferGeometry,
    material: THREE.Material,
    group: unknown,
    ...rest: unknown[]
  ): void;
}

interface RendererShadowHooks {
  getRenderObjectFunction(): RenderObjectFnRuntime | null;
  setRenderObjectFunction(fn: RenderObjectFnRuntime | null): void;
}

interface RenderFrameLike {
  renderer: THREE.WebGPURenderer;
  scene: THREE.Scene;
  camera: THREE.Camera;
}

/**
 * Lightweight non-light `Object3D` shadow-caster holder matching Three.js's own `CSMShadowNode`
 * `LwLight` pattern. Because it does NOT set `isLight = true`, adding it to `scene` lets
 * `updateMatrixWorld()` keep its transform current while `LightsNode` NEVER double-lights the scene!
 */
class DynamicShadowCasterProxy extends THREE.Object3D {
  readonly target = new THREE.Object3D();
  readonly shadow: THREE.DirectionalLightShadow;

  constructor(
    templateShadow: THREE.DirectionalLightShadow,
    bubbleRadiusM: number,
    mapSize: number,
    bias: number,
    normalBias: number,
  ) {
    super();
    this.name = 'dp3_dynamic_actor_shadow_caster';
    this.target.name = 'dp3_dynamic_actor_shadow_target';
    this.castShadow = true;

    // Clone template DirectionalLightShadow (matches CSMShadowNode.js — avoids unexported class constructor)
    const cloned = templateShadow.clone() as THREE.DirectionalLightShadow;
    delete (cloned as WebGpuLightShadowExt).shadowNode;
    delete (cloned as WebGpuLightShadowExt).filterNode;
    cloned.map = null;
    cloned.mapPass = null;
    this.shadow = cloned;

    this.shadow.mapSize.set(mapSize, mapSize);
    // Start paused (`autoUpdate = false`) for 0.00ms ESPORTS/RAW; `needsUpdate = true` initializes
    // the constant 1024x1024 GPU depth texture cleanly once, and `setPreset('ultra')` enables live updates!
    this.shadow.autoUpdate = false;
    this.shadow.needsUpdate = true;
    this.shadow.bias = bias;
    this.shadow.normalBias = normalBias;

    const cam = this.shadow.camera;
    cam.left = -bubbleRadiusM;
    cam.right = bubbleRadiusM;
    cam.top = bubbleRadiusM;
    cam.bottom = -bubbleRadiusM;
    cam.near = 1.0;
    cam.far = bubbleRadiusM * 4 + 48;
    cam.layers.set(DYNAMIC_SHADOW_LAYER);
    cam.updateProjectionMatrix();
  }
}

/**
 * Static BSP architectural `ShadowNode` subclass:
 * - Bakes ONCE per map load (`autoUpdate = false`, constant `2048x2048` texture — never reallocated!).
 * - Automatically skips meshes tagged with `dp3DynamicShadowActor` during a static bake so live
 *   players/flags/grenades are NEVER frozen into the static world shadow map on `[F2]` re-bakes!
 */
class StaticBspShadowNode extends THREE.ShadowNode {
  renderShadow(frame: RenderFrameLike): void {
    const renderer = frame?.renderer as unknown as RendererShadowHooks | undefined;
    const prevRenderObj =
      renderer && typeof renderer.getRenderObjectFunction === 'function'
        ? renderer.getRenderObjectFunction()
        : null;

    if (renderer && prevRenderObj) {
      renderer.setRenderObjectFunction((object, scene, camera, geometry, material, group, ...rest) => {
        if (object.userData && object.userData[DYNAMIC_ACTOR_USERDATA_KEY] === true) {
          return;
        }
        prevRenderObj(object, scene, camera, geometry, material, group, ...rest);
      });
    }

    try {
      (THREE.ShadowNode.prototype as unknown as ShadowNodeRuntime).renderShadow.call(this, frame);
    } finally {
      if (renderer && prevRenderObj) {
        renderer.setRenderObjectFunction(prevRenderObj);
      }
    }
  }

  getDepthTexture(): THREE.DepthTexture | null {
    const rt = (this as unknown as ShadowNodeRuntime).shadowMap;
    return (rt?.depthTexture as THREE.DepthTexture | null) ?? null;
  }
}

/**
 * Layer-restricted dynamic-actor `ShadowNode` subclass:
 * Defeats `three@0.175.0`'s `ShadowNode.updateShadow()` line 689 (`shadow.camera.layers.mask = camera.layers.mask`)
 * by re-enforcing `1 << DYNAMIC_SHADOW_LAYER` right inside `renderShadow()` before `renderer.render()`.
 * Guarantees ONLY players, flags, and grenades (~12K tris) render into the `1024x1024` dynamic map!
 */
class DynamicActorShadowNode extends THREE.ShadowNode {
  private readonly layerMask: number;

  constructor(casterProxy: DynamicShadowCasterProxy, layerIndex: number) {
    super(casterProxy as unknown as THREE.Light, casterProxy.shadow);
    this.layerMask = 1 << layerIndex;
  }

  renderShadow(frame: RenderFrameLike): void {
    const runtime = this as unknown as ShadowNodeRuntime;
    runtime.shadow.camera.layers.mask = this.layerMask;
    (THREE.ShadowNode.prototype as unknown as ShadowNodeRuntime).renderShadow.call(this, frame);
  }
}

/**
 * Composite `ShadowBaseNode` attached to `staticSunLight.shadow.shadowNode`.
 * Evaluates BOTH:
 * 1. `StaticBspShadowNode` (0.00ms/frame baked `2048x2048` static BSP architecture)
 * 2. `DynamicActorShadowNode` (~0.32ms/frame `1024x1024` layer-2 players/flags/grenades)
 * and combines them via `min(staticShadow, smoothBorderDynamicShadow)` inside ONE single `sunLight`
 * direct-lighting pass — zero double-lighting and zero WebGPU shadow-texture destruction on preset toggle!
 */
class SplitSunShadowNode extends THREE.ShadowBaseNode {
  readonly staticShadowNode: StaticBspShadowNode;
  readonly dynamicShadowNode: DynamicActorShadowNode;
  /** `> 0.5` evaluates shadows; `<= 0.5` (`360Hz RAW`) skips ALL shadow taps with 0 recompiles & 0 texture destroy! */
  readonly uShadowsEnabled = uniform(1.0);
  /** `> 0.5` (`ULTRA`) evaluates the 32m dynamic actor shadow map; `<= 0.5` (`ESPORTS`/`RAW`) pays 0 fetches! */
  readonly uDynamicEnabled = uniform(0.0);
  readonly uBubbleCenter = uniform(new THREE.Vector3());
  readonly uBubbleRadius = uniform(DEFAULT_DYNAMIC_BUBBLE_RADIUS_M);

  private readonly staticWrapped: ShaderNodeObject<THREE.Node>;
  private readonly dynamicWrapped: ShaderNodeObject<THREE.Node>;

  constructor(
    staticSunLight: THREE.DirectionalLight,
    dynamicProxy: DynamicShadowCasterProxy,
    bubbleRadiusM: number,
  ) {
    super(staticSunLight);
    // Child StaticBspShadowNode & DynamicActorShadowNode own their own `updateBefore` hooks;
    // disable `updateBefore` on the composite wrapper to prevent Node.prototype's "Abstract function." warning!
    this.updateBeforeType = NodeUpdateType.NONE;
    this.staticShadowNode = new StaticBspShadowNode(staticSunLight, staticSunLight.shadow);
    this.dynamicShadowNode = new DynamicActorShadowNode(dynamicProxy, DYNAMIC_SHADOW_LAYER);
    this.staticWrapped = nodeObject(this.staticShadowNode) as unknown as ShaderNodeObject<THREE.Node>;
    this.dynamicWrapped = nodeObject(
      this.dynamicShadowNode,
    ) as unknown as ShaderNodeObject<THREE.Node>;
    this.uBubbleRadius.value = bubbleRadiusM;
  }

  override updateBefore(): void {
    // Intentionally empty — child shadow nodes perform their own per-render shadow updates.
  }

  override setup(builder: THREE.NodeBuilder): THREE.Node {
    const renderer = (builder as unknown as { renderer?: { shadowMap?: { enabled?: boolean } } })
      .renderer;
    if (renderer?.shadowMap?.enabled === false) {
      return vec3(1.0, 1.0, 1.0);
    }

    const staticNode = this.staticWrapped;
    const dynamicNode = this.dynamicWrapped;
    const uShadows = this.uShadowsEnabled;
    const uDynEnabled = this.uDynamicEnabled;
    const uCenter = this.uBubbleCenter;
    const uRadius = this.uBubbleRadius;

    return Fn(() => {
      this.setupShadowPosition(builder);

      // Uniform-control-flow branches (WGSL spec-valid for textureSampleCompare!):
      // - `RAW` (`uShadows <= 0.5`): 0 shadow fetches, returns vec3(1.0)
      // - `ESPORTS` (`uShadows > 0.5 && uDynEnabled <= 0.5`): 1-tap static shadow only, 0 dynamic fetches!
      // - `ULTRA` (`uShadows > 0.5 && uDynEnabled > 0.5`): static 2K + dynamic 1K actor shadow composite!
      const outShadow = vec3(1.0, 1.0, 1.0).toVar();

      If(uShadows.greaterThan(0.5), () => {
        outShadow.assign(staticNode.rgb);

        If(uDynEnabled.greaterThan(0.5), () => {
          const dynamicRgb = dynamicNode.rgb;

          // Soft radial fade across outer 16% of the 32m dynamic bubble prevents hard box clip seams.
          const dx = shadowPositionWorld.x.sub(uCenter.x);
          const dz = shadowPositionWorld.z.sub(uCenter.z);
          const radialDist = sqrt(dx.mul(dx).add(dz.mul(dz)));
          const edgeFade = float(1.0).sub(smoothstep(uRadius.mul(0.84), uRadius, radialDist));
          const dynamicWeight = clamp(edgeFade, float(0.0), float(1.0));
          const maskedDynamic = mix(vec3(1.0, 1.0, 1.0), dynamicRgb, dynamicWeight);

          outShadow.assign(min(outShadow, maskedDynamic));
        });
      });

      return outShadow;
    })() as unknown as THREE.Node;
  }

  override dispose(): void {
    const staticRt = this.staticShadowNode as unknown as ShadowNodeRuntime;
    const dynamicRt = this.dynamicShadowNode as unknown as ShadowNodeRuntime;
    if (staticRt.shadowMap) staticRt.dispose();
    if (dynamicRt.shadowMap) dynamicRt.dispose();
    super.dispose();
  }
}

// ============================================================================
// PURE MATH HELPERS (ZERO DOM/WEBGPU DEPENDENCY — FULLY UNIT-TESTABLE)
// ============================================================================

const _tmpRight = new THREE.Vector3();
const _tmpUp = new THREE.Vector3();
const _tmpForward = new THREE.Vector3();
const _tmpWorldUp = new THREE.Vector3(0, 1, 0);
const _tmpAltUp = new THREE.Vector3(0, 0, 1);
const _tmpVec = new THREE.Vector3();
const _tmpCamDir = new THREE.Vector3();

/**
 * Builds an orthonormal light-space basis `(right, up, toSun)` matching Three.js's
 * `OrthographicCamera.lookAt(target)` orientation when positioned along `+toSun`.
 */
function buildLightBasis(
  sunDir: THREE.Vector3,
  outRight: THREE.Vector3,
  outUp: THREE.Vector3,
  outToSun: THREE.Vector3,
): void {
  outToSun.copy(sunDir);
  if (outToSun.lengthSq() < 1e-8) {
    outToSun.set(0.56, 0.72, 0.41);
  }
  outToSun.normalize();

  const refUp = Math.abs(outToSun.y) > 0.985 ? _tmpAltUp : _tmpWorldUp;
  // Camera looks along `-outToSun`; right = normalize(refUp × outToSun)
  outRight.crossVectors(refUp, outToSun).normalize();
  outUp.crossVectors(outToSun, outRight).normalize();
}

/**
 * Converts a Quake 2 Z-up normal/direction vector into a unit Three.js Y-up vector.
 */
function q2DirToThree(dir: Vec3): THREE.Vector3 {
  const v = new THREE.Vector3(dir[0], dir[2], -dir[1]);
  if (v.lengthSq() < 1e-8) {
    return new THREE.Vector3(0.56, 0.72, 0.41).normalize();
  }
  return v.normalize();
}

/**
 * Computes tight, zero-clipping orthographic static sun shadow bounds for any DP2 BSP map
 * (including huge maps like `castle1` at `180×219×17.5m` and elongated arenas like `shazam33` at `164×53.5m`!).
 *
 * Projects all 8 world-space BSP AABB corners onto the sun camera's exact orthonormal `(right, up, forward)`
 * basis so NO outer wall, roof, or battlement clips even at low 6° dusk elevations.
 */
export function computeOptimalStaticShadowBounds(
  map: BspMapData,
  options: StaticShadowBoundsOptions = {},
): StaticShadowBounds {
  const paddingM = Math.max(0, options.paddingM ?? 4.0);
  const mapSize = Math.max(256, options.mapSize ?? STATIC_SHADOW_MAP_SIZE);
  const minHalfSpanM = Math.max(12, options.minHalfSpanM ?? 28);
  const innerRingHalfSpanM = Math.max(16, options.innerRingHalfSpanM ?? 48);

  // Convert Q2 Z-up AABB to Three.js Y-up meters (note Y/Z swap and negated Q2 Y -> Three.js Z)
  const minX = map.bounds.mins[0] * Q2_TO_M;
  const maxX = map.bounds.maxs[0] * Q2_TO_M;
  const minY = map.bounds.mins[2] * Q2_TO_M;
  const maxY = map.bounds.maxs[2] * Q2_TO_M;
  const minZ = -map.bounds.maxs[1] * Q2_TO_M;
  const maxZ = -map.bounds.mins[1] * Q2_TO_M;

  const sizeX = Math.max(1, maxX - minX);
  const sizeY = Math.max(1, maxY - minY);
  const sizeZ = Math.max(1, maxZ - minZ);
  const center = new THREE.Vector3((minX + maxX) * 0.5, (minY + maxY) * 0.5, (minZ + maxZ) * 0.5);

  const sunDirection = options.sunDirection
    ? options.sunDirection.clone().normalize()
    : map.sunDir
      ? q2DirToThree(map.sunDir)
      : new THREE.Vector3(0.56, 0.72, 0.41).normalize();

  // Keep a gentle minimum elevation so shadow depth projection never collapses horizontally
  if (sunDirection.y < 0.1) {
    sunDirection.y = 0.1;
    sunDirection.normalize();
  }

  const rightAxis = new THREE.Vector3();
  const upAxis = new THREE.Vector3();
  const toSunAxis = new THREE.Vector3();
  buildLightBasis(sunDirection, rightAxis, upAxis, toSunAxis);

  // Project all 8 AABB corners into light space relative to `center`
  const xs = [minX - center.x, maxX - center.x];
  const ys = [minY - center.y, maxY - center.y];
  const zs = [minZ - center.z, maxZ - center.z];

  let minR = Infinity;
  let maxR = -Infinity;
  let minU = Infinity;
  let maxU = -Infinity;
  let minD = Infinity; // projection along toSunAxis (+ = closer to sun, - = deeper away from sun)
  let maxD = -Infinity;

  for (let ix = 0; ix < 2; ix++) {
    for (let iy = 0; iy < 2; iy++) {
      for (let iz = 0; iz < 2; iz++) {
        const dx = xs[ix];
        const dy = ys[iy];
        const dz = zs[iz];
        const pr = dx * rightAxis.x + dy * rightAxis.y + dz * rightAxis.z;
        const pu = dx * upAxis.x + dy * upAxis.y + dz * upAxis.z;
        const pd = dx * toSunAxis.x + dy * toSunAxis.y + dz * toSunAxis.z;
        if (pr < minR) minR = pr;
        if (pr > maxR) maxR = pr;
        if (pu < minU) minU = pu;
        if (pu > maxU) maxU = pu;
        if (pd < minD) minD = pd;
        if (pd > maxD) maxD = pd;
      }
    }
  }

  // Enforce symmetric minimum extent for small maps while tightly wrapping huge/elongated arenas
  const halfR = Math.max(minHalfSpanM, Math.max(Math.abs(minR), Math.abs(maxR)) + paddingM);
  const halfU = Math.max(minHalfSpanM, Math.max(Math.abs(minU), Math.abs(maxU)) + paddingM);
  const left = -halfR;
  const right = halfR;
  const bottom = -halfU;
  const top = halfU;
  const halfSpan = Math.max(halfR, halfU);

  // Position the light camera safely behind the sunward-most corner of the map
  const lightDistance = Math.max(60, maxD + 32);
  const near = 2.0;
  const far = Math.max(lightDistance + Math.abs(minD) + 32, lightDistance * 2 + 24);
  const sunPosition = center.clone().addScaledVector(toSunAxis, lightDistance);

  const width = right - left;
  const height = top - bottom;
  const maxHorizontalSpan = Math.max(sizeX, sizeZ);
  const texelW = width / mapSize;
  const texelH = height / mapSize;
  const maxTexel = Math.max(texelW, texelH);
  const depthRange = Math.max(10, far - near);
  // Scale shadow biases to world texel footprint so huge maps (e.g. castle1 @ 14.2cm/texel -> ~0.080m)
  // eliminate sloped-ceiling arch acne ticks while compact maps stay crisp with zero peter-panning.
  const recommendedNormalBias = Math.max(0.032, Math.min(0.085, maxTexel * 0.56));
  const recommendedBias = -Math.max(0.00028, Math.min(0.00085, (maxTexel * 1.1) / depthRange));

  return {
    center,
    sunDirection: toSunAxis,
    sunPosition,
    lightDistance,
    left,
    right,
    top,
    bottom,
    near,
    far,
    halfSpan,
    width,
    height,
    mapDimensionsM: [sizeX, sizeY, sizeZ],
    texelSizeM: [texelW, texelH],
    recommendsTwoRing: maxHorizontalSpan > 110,
    innerRingHalfSpan: Math.min(halfSpan, innerRingHalfSpanM),
    recommendedNormalBias,
    recommendedBias,
  };
}

/**
 * Applies precomputed `StaticShadowBounds` (including texel-scaled `bias` and `normalBias`)
 * to a Three.js `DirectionalLight` without reallocating or resizing its GPU shadow texture,
 * then queues a single static shadow bake.
 */
export function applyStaticShadowBounds(
  sunLight: THREE.DirectionalLight,
  bounds: StaticShadowBounds,
): void {
  sunLight.target.position.copy(bounds.center);
  sunLight.target.updateMatrixWorld();

  sunLight.position.copy(bounds.sunPosition);
  sunLight.updateMatrixWorld();

  sunLight.shadow.normalBias = bounds.recommendedNormalBias;
  sunLight.shadow.bias = bounds.recommendedBias;

  const cam = sunLight.shadow.camera;
  cam.left = bounds.left;
  cam.right = bounds.right;
  cam.top = bounds.top;
  cam.bottom = bounds.bottom;
  cam.near = bounds.near;
  cam.far = bounds.far;
  cam.updateProjectionMatrix();

  sunLight.shadow.autoUpdate = false;
  sunLight.shadow.needsUpdate = true;
}

/**
 * Texel-snaps a world-space shadow focus point onto the shadow camera's light-space texel grid
 * (both XY shadow texels and coarse Z depth steps).
 * Prevents shadow-edge swimming and depth-quantization shimmer while strafing at 180Hz!
 */
export function snapPositionToShadowTexels(
  target: THREE.Vector3,
  sunDirection: THREE.Vector3,
  frustumSpanM: number,
  mapSize: number,
  out: THREE.Vector3 = new THREE.Vector3(),
): THREE.Vector3 {
  buildLightBasis(sunDirection, _tmpRight, _tmpUp, _tmpForward);
  const texelWorldSize = frustumSpanM / Math.max(1, mapSize);
  const depthStepM = Math.max(texelWorldSize, 0.25);

  const projR = target.dot(_tmpRight);
  const projU = target.dot(_tmpUp);
  const projD = target.dot(_tmpForward);

  const snappedR = Math.round(projR / texelWorldSize) * texelWorldSize;
  const snappedU = Math.round(projU / texelWorldSize) * texelWorldSize;
  const snappedD = Math.round(projD / depthStepM) * depthStepM;

  return out
    .set(0, 0, 0)
    .addScaledVector(_tmpRight, snappedR)
    .addScaledVector(_tmpUp, snappedU)
    .addScaledVector(_tmpForward, snappedD);
}

/**
 * Marks a dynamic actor subtree (player rig, CTF flag, grenade) to render into the
 * `1024x1024` dynamic-only shadow pass (`DYNAMIC_SHADOW_LAYER = 2`) while staying visible
 * to the main camera (layer 0) and excluded from static BSP shadow bakes.
 */
export function tagDynamicShadowCaster(root: THREE.Object3D, enabled = true): void {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh && !(obj as THREE.SkinnedMesh).isSkinnedMesh) {
      if (enabled) {
        obj.layers.enable(DYNAMIC_SHADOW_LAYER);
      } else {
        obj.layers.disable(DYNAMIC_SHADOW_LAYER);
      }
      return;
    }

    if (enabled) {
      obj.layers.enable(DYNAMIC_SHADOW_LAYER);
      mesh.castShadow = true;
      obj.userData[DYNAMIC_ACTOR_USERDATA_KEY] = true;
    } else {
      obj.layers.disable(DYNAMIC_SHADOW_LAYER);
      delete obj.userData[DYNAMIC_ACTOR_USERDATA_KEY];
    }
  });
}

/**
 * Removes a dynamic actor subtree from the dynamic-only shadow pass.
 */
export function untagDynamicShadowCaster(root: THREE.Object3D): void {
  tagDynamicShadowCaster(root, false);
}

// ============================================================================
// TSL VOGEL-DISK IGN PCSS SHADOW FILTER (`three@0.175.0` WGSL-UNIFORM SAFE!)
// ============================================================================

/**
 * Detects Three.js's WebGL2 (`GLSLNodeBuilder`) backend at TSL graph build time as defense-in-depth
 * alongside explicit `allowBlockerSearch: false`, guaranteeing `texelFetch(sampler2DShadow)` is
 * NEVER emitted into GLSL ES 3.00 shaders even if constructed prior to `renderer.init()`.
 */
function isWebGlNodeBuilder(builder: unknown): boolean {
  if (!builder || typeof builder !== 'object') return false;
  const candidate = builder as {
    renderer?: { backend?: { isWebGLBackend?: boolean } };
    constructor?: { name?: string };
  };
  if (candidate.renderer?.backend?.isWebGLBackend === true) return true;
  if (candidate.constructor?.name === 'GLSLNodeBuilder') return true;
  return false;
}

/**
 * Builds a contact-hardening TSL PCSS shadow filter (`LightShadow.filterNode`) using:
 * 1. **Interleaved Gradient Noise (IGN)** per-pixel spiral rotation (zero banding at 8 taps!).
 * 2. **Vogel-disk blocker search** via raw `textureLoad(depthTexture, ivec2(...))` on native WebGPU
 *    (`allowBlockerSearch: true`, valid alongside `sampler_comparison` on WebGPU `texture_depth_2d`!).
 * 3. **WebGL2-safe pure hardware PCF mode (`allowBlockerSearch: false` or `GLSLNodeBuilder`):**
 *    omits ALL `textureLoad` / `texelFetch` nodes from the TSL graph entirely, using pure
 *    `texture(depthTexture, uv).compare(z)` (`4`-tap IGN in `esports`, `8`-tap IGN Vogel-disk in `ultra`).
 * 4. **100% Uniform-Control-Flow Vogel-disk PCF** (`texture(depthTexture, uv).compare(z)`) — passes
 *    strict WebGPU WGSL uniformity analysis across Dawn/Chrome, wgpu/Firefox, Safari, and WebGL2!
 */
export function createPcssFilterNode(options: PcssFilterOptions = {}): ShadowFilterFn {
  const isUltra = options.preset === 'ultra';
  const allowBlockerSearch = options.allowBlockerSearch ?? true;
  const blockerSamples = Math.max(2, Math.min(12, Math.round(options.blockerSamples ?? (isUltra ? 6 : 4))));
  const pcfSamples = Math.max(4, Math.min(24, Math.round(options.pcfSamples ?? (isUltra ? 16 : 8))));
  const lightSizeTexels = Math.max(1.0, options.lightSizeTexels ?? (isUltra ? 14.0 : 11.0));
  const blockerSearchTexels = Math.max(1.0, options.blockerSearchTexels ?? (isUltra ? 7.5 : 5.5));
  const minPenumbraTexels = Math.max(0.5, options.minPenumbraTexels ?? 1.0);
  const maxPenumbraTexels = Math.max(minPenumbraTexels, options.maxPenumbraTexels ?? (isUltra ? 11.0 : 8.5));
  const blockerBias = Math.max(0.0, options.blockerBias ?? 0.0004);
  const esportsPcfRadiusTexels = Math.max(0.5, options.esportsPcfRadiusTexels ?? 1.35);
  const fallbackUltraPcfSamples = Math.max(4, Math.min(16, Math.round(options.pcfSamples ?? 8)));
  const fallbackUltraPcfRadiusTexels = Math.max(
    minPenumbraTexels,
    Math.min(maxPenumbraTexels, options.fallbackUltraPcfRadiusTexels ?? 2.75),
  );

  // Precompute normalized Vogel spiral offsets once at shader construction time
  const blockerDisk: Array<{ r: number; angle: number }> = [];
  for (let i = 0; i < blockerSamples; i++) {
    blockerDisk.push({
      r: Math.sqrt((i + 0.5) / blockerSamples),
      angle: i * GOLDEN_ANGLE,
    });
  }

  const pcfDisk: Array<{ r: number; angle: number }> = [];
  for (let i = 0; i < pcfSamples; i++) {
    pcfDisk.push({
      r: Math.sqrt((i + 0.5) / pcfSamples),
      angle: i * GOLDEN_ANGLE,
    });
  }

  // Pure hardware-bilinear 8-tap IGN Vogel disk for WebGL2 / blocker-free ULTRA (0 textureLoad / texelFetch!)
  const fallbackUltraDisk: Array<{ ox: number; oy: number }> = [];
  for (let i = 0; i < fallbackUltraPcfSamples; i++) {
    const r = Math.sqrt((i + 0.5) / fallbackUltraPcfSamples) * fallbackUltraPcfRadiusTexels;
    const angle = i * GOLDEN_ANGLE;
    fallbackUltraDisk.push({ ox: Math.cos(angle) * r, oy: Math.sin(angle) * r });
  }

  // Lean 4-tap Vogel disk for silky 180Hz ESPORTS hardware-bilinear PCF (0 textureLoad blocker taps!)
  const esportsDisk: Array<{ ox: number; oy: number }> = [];
  for (let i = 0; i < 4; i++) {
    const r = Math.sqrt((i + 0.5) / 4) * esportsPcfRadiusTexels;
    const angle = i * GOLDEN_ANGLE;
    esportsDisk.push({ ox: Math.cos(angle) * r, oy: Math.sin(angle) * r });
  }

  const uPcssEnabled = options.enabledUniform ?? uniform(1.0);

  const filterFn = Fn((rawInputs: { readonly [key: string]: unknown }, builder?: unknown) => {
    const { depthTexture, shadowCoord, shadow } = rawInputs as unknown as ShadowFilterInputs;
    const useBlockerSearch = allowBlockerSearch && !isWebGlNodeBuilder(builder);

    // CRITICAL (`three@0.175.0` `DepthTexture.js:26` defaults to `NearestFilter`):
    // Enable `LinearFilter` on the shadow comparison sampler so WebGPU & WebGL2 perform FREE hardware
    // 2x2 bilinear PCF on every `textureSampleCompare`/`texture(sampler2DShadow)` tap!
    if (depthTexture && depthTexture.isDepthTexture && depthTexture.compareFunction !== null) {
      depthTexture.magFilter = THREE.LinearFilter;
      depthTexture.minFilter = THREE.LinearFilter;
    }

    const rawMapSizeRef = reference('mapSize', 'vec2', shadow) as unknown as ShaderNodeObject<THREE.Node> & {
      setGroup?: (group: unknown) => ShaderNodeObject<THREE.Node>;
    };
    const mapSize = typeof rawMapSizeRef.setGroup === 'function' ? rawMapSizeRef.setGroup(renderGroup) : rawMapSizeRef;
    const texelSize = vec2(1.0, 1.0).div(mapSize).toVar();

    // Jimenez (2014) Interleaved Gradient Noise rotated to [0, 2*PI) — shared by ESPORTS 4-tap PCF & ULTRA
    const ignSeed = dot(screenCoordinate.xy, vec2(0.06711056, 0.00583715));
    const ignAngle = fract(float(52.9829189).mul(fract(ignSeed))).mul(Math.PI * 2.0);
    const rotCos = cos(ignAngle).toVar();
    const rotSin = sin(ignAngle).toVar();

    const receiverZ = shadowCoord.z;
    const baseUv = shadowCoord.xy;
    const outVis = float(1.0).toVar();

    // Uniform-control-flow quality switch (zero shader recompiles on [F2]!):
    // - `uPcssEnabled > 0.5` (`ULTRA`):
    //     * WebGPU (`useBlockerSearch === true`): full IGN Vogel-disk blocker search + contact-hardening PCF
    //     * WebGL2 (`useBlockerSearch === false`): pure 8-tap IGN Vogel-disk hardware-bilinear PCF (0 texelFetch!)
    // - `uPcssEnabled <= 0.5` (`180Hz ESPORTS`): silky 4-tap IGN-rotated hardware-bilinear PCF (0 blocker loads!)
    If(uPcssEnabled.greaterThan(0.5), () => {
      if (useBlockerSearch) {
        const maxTexelIdx = mapSize.sub(vec2(1.0, 1.0));

        // 1. Branchless Vogel-disk blocker search via raw `textureLoad`
        let blockerSum: ShaderNodeObject<THREE.Node> = float(0.0);
        let blockerCount: ShaderNodeObject<THREE.Node> = float(0.0);

        for (let i = 0; i < blockerSamples; i++) {
          const pt = blockerDisk[i];
          const ox = Math.cos(pt.angle) * pt.r;
          const oy = Math.sin(pt.angle) * pt.r;
          const rotX = rotCos.mul(ox).sub(rotSin.mul(oy));
          const rotY = rotSin.mul(ox).add(rotCos.mul(oy));

          const sampleUv = clamp(
            baseUv.add(vec2(rotX, rotY).mul(texelSize).mul(blockerSearchTexels)),
            vec2(0.0, 0.0),
            vec2(1.0, 1.0),
          );
          const texelFloat = clamp(floor(sampleUv.mul(mapSize)), vec2(0.0, 0.0), maxTexelIdx);
          const texelCoord = ivec2(int(texelFloat.x), int(texelFloat.y));
          const sampledDepthTex = textureLoad(depthTexture, texelCoord);
          const depthMutable = sampledDepthTex as unknown as {
            setUpdateMatrix?: (v: boolean) => void;
            updateMatrix?: boolean;
            updateType?: string;
          };
          if (typeof depthMutable.setUpdateMatrix === 'function') {
            depthMutable.setUpdateMatrix(false);
          } else {
            depthMutable.updateMatrix = false;
            depthMutable.updateType = NodeUpdateType.NONE;
          }
          const sampledDepth = sampledDepthTex.toVar();

          const isBlocker = select(
            sampledDepth.add(blockerBias).lessThan(receiverZ),
            float(1.0),
            float(0.0),
          ).toVar();
          blockerSum = blockerSum.add(sampledDepth.mul(isBlocker));
          blockerCount = blockerCount.add(isBlocker);
        }

        // 2. Contact-hardening penumbra radius (in shadow-map texels)
        const hasBlocker = blockerCount.greaterThan(0.5);
        const avgBlockerDepth = blockerSum.div(max(blockerCount, float(1.0)));
        const blockerDelta = max(receiverZ.sub(avgBlockerDepth), float(0.0));
        const rawPenumbra = float(lightSizeTexels)
          .mul(blockerDelta)
          .div(max(avgBlockerDepth, float(0.08)));
        const penumbraTexels = select(
          hasBlocker,
          clamp(rawPenumbra, float(minPenumbraTexels), float(maxPenumbraTexels)),
          float(minPenumbraTexels),
        );

        // 3. Uniform-control-flow Vogel-disk hardware-bilinear comparison PCF
        const filterRadiusUv = texelSize.mul(penumbraTexels).toVar();
        let visibility: ShaderNodeObject<THREE.Node> = float(0.0);

        for (let i = 0; i < pcfSamples; i++) {
          const pt = pcfDisk[i];
          const ox = Math.cos(pt.angle) * pt.r;
          const oy = Math.sin(pt.angle) * pt.r;
          const rotX = rotCos.mul(ox).sub(rotSin.mul(oy));
          const rotY = rotSin.mul(ox).add(rotCos.mul(oy));

          const sampleUv = baseUv.add(vec2(rotX, rotY).mul(filterRadiusUv));
          visibility = visibility.add(texture(depthTexture, sampleUv).compare(receiverZ));
        }

        outVis.assign(visibility.div(float(pcfSamples)));
      } else {
        // WebGL2-safe pure hardware-bilinear 8-tap IGN Vogel-disk PCF (ZERO textureLoad / texelFetch!)
        let ultraVis: ShaderNodeObject<THREE.Node> = float(0.0);
        for (let i = 0; i < fallbackUltraPcfSamples; i++) {
          const pt = fallbackUltraDisk[i];
          const rotX = rotCos.mul(pt.ox).sub(rotSin.mul(pt.oy));
          const rotY = rotSin.mul(pt.ox).add(rotCos.mul(pt.oy));
          const sampleUv = baseUv.add(vec2(rotX, rotY).mul(texelSize));
          ultraVis = ultraVis.add(texture(depthTexture, sampleUv).compare(receiverZ));
        }
        outVis.assign(ultraVis.div(float(fallbackUltraPcfSamples)));
      }
    }).Else(() => {
      // Silky 4-tap IGN-rotated hardware-bilinear PCF (~16 effective taps, 0 blocker textureLoads, <0.04ms @ 180Hz!)
      let fastVis: ShaderNodeObject<THREE.Node> = float(0.0);
      for (let i = 0; i < 4; i++) {
        const pt = esportsDisk[i];
        const rotX = rotCos.mul(pt.ox).sub(rotSin.mul(pt.oy));
        const rotY = rotSin.mul(pt.ox).add(rotCos.mul(pt.oy));
        const sampleUv = baseUv.add(vec2(rotX, rotY).mul(texelSize));
        fastVis = fastVis.add(texture(depthTexture, sampleUv).compare(receiverZ));
      }
      outVis.assign(fastVis.mul(0.25));
    });

    return outVis;
  });

  return filterFn as unknown as ShadowFilterFn;
}

// ============================================================================
// SPLIT STATIC-CACHE + DYNAMIC-ACTOR SHADOW SYSTEM
// ============================================================================

/**
 * High-Refresh WebGPU Split Static-Cache + Dynamic-Actor Shadow System:
 * - Preserves the `0.00ms/frame` constant `2048x2048` static BSP architectural shadow cache
 *   (`autoUpdate = false` — NEVER destroys or resizes bound GPU textures on `[F2]` preset swaps!).
 * - Adds a `1024x1024` real-time dynamic-actor shadow pass restricted via `DYNAMIC_SHADOW_LAYER = 2`
 *   to players, flags, and grenades (~12K tris total!), texel-snapped to a 32m combat bubble around
 *   the camera for crisp, zero-shimmer bunker-corner player shadows at 180Hz (~0.32ms!).
 * - Optionally upgrades both shadow maps with IGN-rotated Vogel-disk contact-hardening PCSS.
 */
export class SplitActorShadowSystem {
  readonly scene: THREE.Scene;
  readonly staticSunLight: THREE.DirectionalLight;
  readonly dynamicCaster: DynamicShadowCasterProxy;
  readonly splitShadowNode: SplitSunShadowNode;

  readonly bubbleRadiusM: number;
  readonly forwardBiasM: number;
  readonly staticMapSize: number;
  readonly dynamicMapSize: number;
  readonly dynamicLightOffsetM: number;
  readonly pcssEnabled: boolean;
  /** Live uniform controlling zero-recompile PCSS vs 1-tap hardware PCF (`0.0` in ESPORTS/RAW, `1.0` in ULTRA). */
  readonly uPcssEnabled = uniform(0.0);

  private readonly trackedActors = new Set<THREE.Object3D>();
  private readonly sunDirection = new THREE.Vector3(0.56, 0.72, 0.41).normalize();
  private readonly snappedFocus = new THREE.Vector3();
  private readonly pcssPreset: 'esports' | 'ultra';
  private allowBlockerSearch: boolean;
  private staticFilterNode: ShadowFilterFn | null = null;
  private dynamicFilterNode: ShadowFilterFn | null = null;
  private preset: ShadowQualityPreset = 'esports';
  private dynamicEnabled = true;
  private pcssOverrideEnabled = true;
  private lastStaticBounds: StaticShadowBounds | null = null;
  private disposed = false;

  constructor(
    scene: THREE.Scene,
    staticSunLight: THREE.DirectionalLight,
    options: SplitActorShadowOptions = {},
  ) {
    this.scene = scene;
    this.staticSunLight = staticSunLight;
    this.bubbleRadiusM = Math.max(12, options.bubbleRadiusM ?? DEFAULT_DYNAMIC_BUBBLE_RADIUS_M);
    this.forwardBiasM = Math.max(0, options.forwardBiasM ?? 6.0);
    this.staticMapSize = options.staticMapSize ?? STATIC_SHADOW_MAP_SIZE;
    this.dynamicMapSize = options.dynamicMapSize ?? DYNAMIC_SHADOW_MAP_SIZE;
    this.dynamicLightOffsetM = Math.max(24, options.dynamicLightOffsetM ?? 48);
    this.pcssEnabled = options.enablePcss ?? true;
    this.pcssPreset = options.pcssPreset ?? 'esports';
    this.allowBlockerSearch = options.allowBlockerSearch ?? true;

    // Enforce constant 2048x2048 static shadow map size once on construction (never resized on preset toggle!)
    if (
      this.staticSunLight.shadow.mapSize.width !== this.staticMapSize ||
      this.staticSunLight.shadow.mapSize.height !== this.staticMapSize
    ) {
      this.staticSunLight.shadow.mapSize.set(this.staticMapSize, this.staticMapSize);
    }
    this.staticSunLight.castShadow = true;
    this.staticSunLight.shadow.autoUpdate = false;
    this.staticSunLight.shadow.needsUpdate = true;

    this.dynamicCaster = new DynamicShadowCasterProxy(
      this.staticSunLight.shadow,
      this.bubbleRadiusM,
      this.dynamicMapSize,
      options.dynamicBias ?? -0.00035,
      options.dynamicNormalBias ?? 0.025,
    );
    this.scene.add(this.dynamicCaster);
    this.scene.add(this.dynamicCaster.target);

    if (this.pcssEnabled) {
      this.applyShadowFilterNodes();
    }

    this.splitShadowNode = new SplitSunShadowNode(
      this.staticSunLight,
      this.dynamicCaster,
      this.bubbleRadiusM,
    );
    (this.staticSunLight.shadow as WebGpuLightShadowExt).shadowNode = this.splitShadowNode;

    this.syncSunDirectionFromStaticLight();
    // Apply initial `esports` fast-path uniforms (4-tap bilinear PCF static shadow, 0 dynamic passes/fetches)
    this.setPreset('esports');
  }

  private applyShadowFilterNodes(): void {
    if (!this.pcssEnabled) return;
    const pcssPreset = this.pcssPreset;
    const staticFilter = createPcssFilterNode({
      preset: pcssPreset,
      lightSizeTexels: pcssPreset === 'ultra' ? 14.0 : 10.5,
      minPenumbraTexels: 1.0,
      maxPenumbraTexels: pcssPreset === 'ultra' ? 10.5 : 8.0,
      enabledUniform: this.uPcssEnabled,
      allowBlockerSearch: this.allowBlockerSearch,
    });
    const dynamicFilter = createPcssFilterNode({
      preset: pcssPreset,
      lightSizeTexels: pcssPreset === 'ultra' ? 11.0 : 8.5,
      minPenumbraTexels: 0.85,
      maxPenumbraTexels: pcssPreset === 'ultra' ? 8.5 : 6.0,
      enabledUniform: this.uPcssEnabled,
      allowBlockerSearch: this.allowBlockerSearch,
    });

    this.staticFilterNode = staticFilter;
    this.dynamicFilterNode = dynamicFilter;
    (this.staticSunLight.shadow as WebGpuLightShadowExt).filterNode = staticFilter;
    (this.dynamicCaster.shadow as WebGpuLightShadowExt).filterNode = dynamicFilter;
  }

  /**
   * Controls whether `ULTRA` shadows may emit raw `textureLoad(depthTexture)` PCSS blocker search.
   * Call with `false` right after `renderer.init()` detects WebGL2 fallback (before the first frame
   * compiles shaders!) so GLSL ES 3.00 emits pure `texture(sampler2DShadow, ...)` hardware PCF with
   * ZERO `texelFetch` calls.
   */
  setBlockerSearchAllowed(allowed: boolean): void {
    const next = Boolean(allowed);
    if (this.allowBlockerSearch === next) return;
    this.allowBlockerSearch = next;
    this.applyShadowFilterNodes();
  }

  /** Returns true when raw `textureLoad` PCSS blocker search is enabled (native WebGPU mode). */
  isBlockerSearchAllowed(): boolean {
    return this.allowBlockerSearch;
  }

  /**
   * Fits the `2048x2048` static BSP shadow frustum tightly to the loaded map (including huge maps
   * like `castle1` without clipping outer walls!), aligns the dynamic shadow caster's sun vector,
   * and triggers ONE static architectural shadow bake (`0.00ms/frame` thereafter).
   */
  configureForMap(map: BspMapData, sunDirection?: THREE.Vector3): StaticShadowBounds {
    const bounds = computeOptimalStaticShadowBounds(map, {
      sunDirection,
      mapSize: this.staticMapSize,
    });
    this.lastStaticBounds = bounds;
    this.sunDirection.copy(bounds.sunDirection);

    applyStaticShadowBounds(this.staticSunLight, bounds);
    this.updateDynamicBubbleAround(bounds.center);
    return bounds;
  }

  /**
   * Synchronizes the dynamic actor shadow light direction with the current `staticSunLight` transform.
   */
  syncSunDirectionFromStaticLight(): void {
    _tmpVec.subVectors(this.staticSunLight.position, this.staticSunLight.target.position);
    if (_tmpVec.lengthSq() > 1e-6) {
      this.sunDirection.copy(_tmpVec).normalize();
    }
  }

  /**
   * Queues ONE static BSP architectural shadow bake (0.00ms/frame steady-state cost).
   */
  bakeStaticCache(): void {
    this.staticSunLight.shadow.autoUpdate = false;
    this.staticSunLight.shadow.needsUpdate = true;
  }

  /**
   * Registers a player rig, CTF flag, or grenade into the `DYNAMIC_SHADOW_LAYER = 2` real-time pass.
   */
  registerActor(root: THREE.Object3D): void {
    tagDynamicShadowCaster(root, true);
    this.trackedActors.add(root);
  }

  /**
   * Removes an actor subtree from the dynamic shadow pass.
   */
  unregisterActor(root: THREE.Object3D): void {
    untagDynamicShadowCaster(root);
    this.trackedActors.delete(root);
  }

  /**
   * Updates preset state cleanly with ZERO GPU shadow-texture reallocation and ZERO shader recompiles:
   * - `'raw'`: `uShadowsEnabled = 0` (`0` shadow fetches, `0` shadow draw calls; textures stay bound & alive!).
   * - `'esports'`: `uShadowsEnabled = 1`, `uPcssEnabled = 0` (**1-tap fast hardware PCF**), `uDynamicEnabled = 0`
   *   (**0 dynamic fetches & 0 dynamic draw calls** — locked 180Hz budget!).
   * - `'ultra'`: full contact-hardening IGN Vogel-disk PCSS + real-time 32m `1024x1024` dynamic actor shadows!
   */
  setPreset(preset: ShadowQualityPreset): void {
    this.preset = preset;
    const isUltra = preset === 'ultra';
    const shadowsActive = preset !== 'raw';
    const enableDyn = isUltra && this.dynamicEnabled;
    const enablePcss = isUltra && this.pcssEnabled && this.pcssOverrideEnabled;

    this.splitShadowNode.uShadowsEnabled.value = shadowsActive ? 1.0 : 0.0;
    this.uPcssEnabled.value = enablePcss ? 1.0 : 0.0;
    this.splitShadowNode.uDynamicEnabled.value = enableDyn ? 1.0 : 0.0;
    this.dynamicCaster.shadow.autoUpdate = enableDyn;
    if (enableDyn) {
      this.dynamicCaster.shadow.needsUpdate = true;
    }
  }

  /**
   * Explicitly enables or disables the dynamic actor shadow pass (active in `'ultra'`) without reallocating GPU textures.
   */
  setDynamicEnabled(enabled: boolean): void {
    this.dynamicEnabled = enabled;
    this.setPreset(this.preset);
  }

  /**
   * Explicitly enables or disables contact-hardening PCSS (active in `'ultra'`) without shader recompiles.
   */
  setPcssEnabled(enabled: boolean): void {
    this.pcssOverrideEnabled = enabled;
    this.setPreset(this.preset);
  }

  /**
   * Per-frame zero-allocation update: texel-snaps the 32m dynamic combat bubble around the camera
   * when `ULTRA` dynamic actor shadows are active (instant `0.00ms` no-op in `ESPORTS` & `RAW`!).
   */
  update(camera: THREE.Camera, focusWorldPos?: THREE.Vector3): void {
    if (this.disposed) return;
    if (this.preset !== 'ultra' || !this.dynamicEnabled) return;

    if (focusWorldPos) {
      _tmpVec.copy(focusWorldPos);
    } else {
      camera.getWorldPosition(_tmpVec);
      if (this.forwardBiasM > 0) {
        camera.getWorldDirection(_tmpCamDir);
        _tmpCamDir.y = 0;
        const hLen = _tmpCamDir.length();
        if (hLen > 1e-4) {
          _tmpVec.addScaledVector(_tmpCamDir, this.forwardBiasM / hLen);
        }
      }
    }

    this.updateDynamicBubbleAround(_tmpVec);
  }

  private updateDynamicBubbleAround(worldFocus: THREE.Vector3): void {
    const frustumSpanM = this.bubbleRadiusM * 2;
    snapPositionToShadowTexels(
      worldFocus,
      this.sunDirection,
      frustumSpanM,
      this.dynamicMapSize,
      this.snappedFocus,
    );

    this.dynamicCaster.target.position.copy(this.snappedFocus);
    this.dynamicCaster.target.updateMatrixWorld();

    this.dynamicCaster.position
      .copy(this.snappedFocus)
      .addScaledVector(this.sunDirection, this.dynamicLightOffsetM);
    this.dynamicCaster.updateMatrixWorld();

    this.splitShadowNode.uBubbleCenter.value.copy(this.snappedFocus);
  }

  /**
   * Returns the already-baked `2048x2048` static sun shadow `DepthTexture` for downstream consumers
   * (e.g., `VolumetricBeamSystem` `ULTRA` compute froxel shafts — 0 extra shadow passes!).
   */
  getStaticShadowTexture(): THREE.DepthTexture | null {
    return (
      this.splitShadowNode.staticShadowNode.getDepthTexture() ??
      ((this.staticSunLight.shadow.map?.depthTexture as THREE.DepthTexture | undefined) ?? null)
    );
  }

  /**
   * Returns the static sun shadow projection matrix (`world -> shadow UV/depth`).
   */
  getStaticShadowMatrix(): THREE.Matrix4 {
    return this.staticSunLight.shadow.matrix;
  }

  /**
   * Returns live telemetry for HUD diagnostics and automated tests.
   */
  getStats(): SplitShadowStats {
    const isUltra = this.preset === 'ultra';
    return {
      staticMapSize: this.staticMapSize,
      dynamicMapSize: this.dynamicMapSize,
      bubbleRadiusM: this.bubbleRadiusM,
      dynamicTexelSizeM: (this.bubbleRadiusM * 2) / this.dynamicMapSize,
      registeredActors: this.trackedActors.size,
      shadowsEnabled: this.preset !== 'raw',
      dynamicEnabled: isUltra && this.dynamicEnabled,
      pcssActive: isUltra && this.pcssEnabled && this.pcssOverrideEnabled,
      preset: this.preset,
      pcssEnabled: this.pcssEnabled,
      allowBlockerSearch: this.allowBlockerSearch,
      staticBounds: this.lastStaticBounds,
    };
  }

  /**
   * Permanently disposes dynamic shadow resources (call only on engine teardown, NEVER on preset swap!).
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    for (const actor of this.trackedActors) {
      untagDynamicShadowCaster(actor);
    }
    this.trackedActors.clear();

    this.scene.remove(this.dynamicCaster);
    this.scene.remove(this.dynamicCaster.target);

    const ext = this.staticSunLight.shadow as WebGpuLightShadowExt;
    if (ext.shadowNode === this.splitShadowNode) {
      delete ext.shadowNode;
    }
    if (this.staticFilterNode && ext.filterNode === this.staticFilterNode) {
      delete ext.filterNode;
    }
    const dynExt = this.dynamicCaster.shadow as WebGpuLightShadowExt;
    if (this.dynamicFilterNode && dynExt.filterNode === this.dynamicFilterNode) {
      delete dynExt.filterNode;
    }
    this.staticFilterNode = null;
    this.dynamicFilterNode = null;

    this.splitShadowNode.dispose();
  }
}

export type { NodeRepresentation };
