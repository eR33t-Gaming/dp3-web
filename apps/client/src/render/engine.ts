import * as THREE from 'three/webgpu';
import { WebGPURenderer, PostProcessing } from 'three/webgpu';
import {
  Fn,
  abs,
  asin,
  atan,
  clamp,
  dot,
  float,
  max,
  normalize,
  pass,
  positionLocal,
  sign,
  smoothstep,
  sqrt,
  texture,
  uniform,
  vec2,
} from 'three/tsl';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { ao } from 'three/addons/tsl/display/GTAONode.js';
import { BspMapData, Vec3 } from '@dp3/bsp';
import { Q2_TO_M, q2NormalToThree, q2ToThreeInto } from './bspMesh.js';
import { setWorldShaderQuality } from './worldMaterials.js';
import {
  GLOBAL_COLOR_GRADE_UNIFORMS,
  applyToneMappingForPreset,
  attachUltraColorGradeToPostProcessing,
  setColorGradeExposure,
  updateColorGradeUniforms,
} from '../visuals/colorGrading.js';
import {
  LOOK_PACKS,
  MapLookPack,
  applyLookPackSurfaceUniforms,
  applyLookPackToEngine,
  createProceduralLookPackSkyDome,
  resolveLookPack,
  setLookPackShaderQuality,
} from '../visuals/lookPacks.js';
import {
  AerialFogController,
  HillaireSkySystem,
  SceneWithFogNode,
} from '../visuals/wave2/hillaireSkyLut.js';
import {
  DominantReflectivePlane,
  PlanarIceWaterSystem,
  updateWaterMaterial,
} from '../visuals/wave2/planarReflections.js';
import {
  DEFAULT_DYNAMIC_BUBBLE_RADIUS_M,
  DYNAMIC_SHADOW_LAYER,
  DYNAMIC_SHADOW_MAP_SIZE,
  STATIC_SHADOW_MAP_SIZE,
  SplitActorShadowSystem,
  SplitShadowStats,
  tagDynamicShadowCaster as tagDynamicShadowCasterTree,
} from '../visuals/wave2/dynamicShadows.js';
import {
  VolumetricBeamStats,
  VolumetricBeamSystem,
} from '../visuals/wave2/volumetricBeams.js';
import {
  UnderwaterFxSystem,
  type UnderwaterState,
  type UnderwaterSwayOffsets,
} from '../visuals/wave2/underwaterFx.js';
import {
  FlagBaseBeaconSystem,
  type FlagBaseState,
  type FlagBeaconStats,
} from '../visuals/wave2/flagBeacons.js';
import type { WorldEntitiesVfxSystem } from '../visuals/worldEntitiesVfx.js';
import type { AtmosphereController, AtmospherePresetId } from '../visuals/atmospherePacks.js';

export type QualityPreset = 'esports' | 'ultra' | 'raw';
export type { FlagBaseState, FlagBeaconStats, UnderwaterState, UnderwaterSwayOffsets };

export const MIN_ENGINE_GAMMA = 0.75;
export const MAX_ENGINE_GAMMA = 1.45;
export const DEFAULT_ENGINE_GAMMA = 1.0;

/**
 * Clamps user brightness/gamma multiplier (`r_gamma`) into `[0.75, 1.45]`.
 * Non-finite or unparseable values resolve cleanly to `DEFAULT_ENGINE_GAMMA` (`1.0`).
 */
export function clampEngineGamma(v: unknown): number {
  const n =
    typeof v === 'number'
      ? v
      : typeof v === 'string' && v.trim() !== ''
        ? Number(v)
        : Number.NaN;
  if (!Number.isFinite(n)) return DEFAULT_ENGINE_GAMMA;
  return n < MIN_ENGINE_GAMMA ? MIN_ENGINE_GAMMA : n > MAX_ENGINE_GAMMA ? MAX_ENGINE_GAMMA : n;
}

export interface EngineBackendCapabilities {
  backend: 'WebGPU' | 'WebGL2';
  isWebGL2: boolean;
  preset: QualityPreset;
  pixelRatioCap: number;
  effectivePixelRatio: number;
  computeFroxelsSupported: boolean;
}

export interface IntermissionViewpoint {
  originQ2: Vec3;
  anglesDeg: Vec3;
}

export interface IntermissionCameraState {
  active: boolean;
  originQ2: Vec3;
  anglesDeg: Vec3;
  positionThree: THREE.Vector3;
  quaternion: THREE.Quaternion;
}

/**
 * Pure helper extracting all DP2 `info_player_intermission` scenic victory camera
 * viewpoints from a parsed BSP map (e.g. `midnight2`'s 3 scenic viewpoints!).
 */
export function extractIntermissionViewpoints(map: BspMapData | null | undefined): IntermissionViewpoint[] {
  const out: IntermissionViewpoint[] = [];
  if (!map) return out;

  const seen = new Set<string>();
  const pushUnique = (originQ2: Vec3, anglesDeg: Vec3) => {
    const key = `${Math.round(originQ2[0])},${Math.round(originQ2[1])},${Math.round(originQ2[2])}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({
      originQ2: [originQ2[0], originQ2[1], originQ2[2]],
      anglesDeg: [anglesDeg[0], anglesDeg[1], anglesDeg[2]],
    });
  };

  if (map.intermission?.origin) {
    pushUnique(
      map.intermission.origin,
      map.intermission.angles ?? [0, 0, 0],
    );
  }

  if (!Array.isArray(map.entities)) return out;

  for (let i = 0; i < map.entities.length; i++) {
    const ent = map.entities[i];
    if (!ent || !ent.classname) continue;
    if (ent.classname.toLowerCase() !== 'info_player_intermission') continue;

    let originQ2: Vec3 | null = ent.origin ? [ent.origin[0], ent.origin[1], ent.origin[2]] : null;
    if (!originQ2 && ent.properties?.origin) {
      const parts = ent.properties.origin.trim().split(/\s+/).map(Number);
      if (parts.length >= 3 && parts.every(Number.isFinite)) {
        originQ2 = [parts[0], parts[1], parts[2]];
      }
    }
    if (!originQ2) continue;

    let anglesDeg: Vec3 = [0, 0, 0];
    if (ent.properties?.angles) {
      const parts = ent.properties.angles.trim().split(/\s+/).map(Number);
      if (parts.length >= 3 && parts.every(Number.isFinite)) {
        anglesDeg = [parts[0], parts[1], parts[2]];
      }
    } else {
      const yaw = ent.angle ?? Number.parseFloat(ent.properties?.angle ?? '0');
      anglesDeg = [0, Number.isFinite(yaw) ? yaw : 0, 0];
    }

    pushUnique(originQ2, anglesDeg);
  }

  return out;
}

function estimateMapFloorY(map: BspMapData): number {
  if (map.spawns.length > 0) {
    let minFeetZ = Infinity;
    for (let i = 0; i < map.spawns.length; i++) {
      const feetZ = map.spawns[i].origin[2] - 32;
      if (feetZ < minFeetZ) minFeetZ = feetZ;
    }
    if (Number.isFinite(minFeetZ)) return minFeetZ * Q2_TO_M;
  }
  return map.bounds.mins[2] * Q2_TO_M;
}

const DEG_TO_RAD = Math.PI / 180;
let _skyProbeCanvas: HTMLCanvasElement | null = null;
let _skyProbeCtx: CanvasRenderingContext2D | null = null;

/**
 * Detects legacy 1998 pitch-black void skyboxes (notably `pbsky3*.jpg` on `blitz` & `midnight2`
 * whose 16x16 mean Rec.709 luminance is ~0.004) while preserving all real remastered DP3 skies
 * (`dp3sky_mid2_a` ~0.097, `dp3sky_pbcup_a` ~0.206, `dp3sky_castle1_a` ~0.297, `dp3sky_fields_a` ~0.555).
 */
function isNearBlackLegacySkyCube(skyCube: THREE.CubeTexture): boolean {
  if (typeof document === 'undefined') return false;
  const imgs = (skyCube.images ?? skyCube.image) as unknown;
  if (!Array.isArray(imgs) || imgs.length < 6) return false;

  if (!_skyProbeCanvas) {
    _skyProbeCanvas = document.createElement('canvas');
    _skyProbeCanvas.width = 16;
    _skyProbeCanvas.height = 16;
    _skyProbeCtx = _skyProbeCanvas.getContext('2d', { willReadFrequently: true });
  }
  const ctx = _skyProbeCtx;
  if (!ctx) return false;

  // Sample the 4 horizon faces + zenith (skip index 3 = downward nadir)
  const faceIndices = [0, 1, 2, 4, 5];
  let totalLuma = 0;
  let sampledFaces = 0;

  for (let i = 0; i < faceIndices.length; i++) {
    const face = imgs[faceIndices[i]];
    if (!face) continue;
    try {
      ctx.clearRect(0, 0, 16, 16);
      ctx.drawImage(face as CanvasImageSource, 0, 0, 16, 16);
      const pixels = ctx.getImageData(0, 0, 16, 16).data;
      let faceSum = 0;
      for (let p = 0; p < pixels.length; p += 4) {
        faceSum += (0.2126 * pixels[p] + 0.7152 * pixels[p + 1] + 0.0722 * pixels[p + 2]) / 255;
      }
      totalLuma += faceSum / 256;
      sampledFaces++;
    } catch {
      // Ignore non-drawable faces in headless or mock environments
    }
  }

  if (sampledFaces === 0) return false;
  return totalLuma / sampledFaces < 0.025;
}

const NON_SHADOW_NAME_RE =
  /(sky|vfx|decal|splat|mist|trail|ring|glow|halo|beacon|cone|beam|pickup|shadow|visor)/i;

function isNonShadowMaterial(material: THREE.Material | THREE.Material[] | null | undefined): boolean {
  if (!material) return true;
  if (Array.isArray(material)) {
    return material.length === 0 || material.every((m) => isNonShadowMaterial(m));
  }
  return (
    material.transparent === true ||
    material.blending === THREE.AdditiveBlending ||
    material.depthWrite === false ||
    material.polygonOffset === true ||
    (typeof material.opacity === 'number' && material.opacity < 0.99)
  );
}

/**
 * High-Refresh WebGPU Engine integrating:
 * - Lane D1 Look Packs 2.0 + Neutral (ESPORTS/RAW) / Fused AgX-Punchy CDL + Vibrance (ULTRA)
 * - 180Hz ESPORTS / 360Hz RAW zero-extra-pass fast path (0 reflection pass, 0 dynamic shadow pass,
 *   0 volumetric cones, lightweight FogExp2 / no fog, 0 per-frame scene.traverse!)
 * - ULTRA / ULTRA+GTAO Wave 2 showcase: Split Static (2K) + Dynamic 32m Actor (1K) PCSS Shadows,
 *   Half-Res Planar Ice/Water Reflections, Hillaire Sky-Locked Aerial FogNode, Volumetric Cones/Froxels.
 */
export class Dp3WebGpuEngine {
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  readonly viewmodelScene = new THREE.Scene();
  readonly viewmodelCamera: THREE.PerspectiveCamera;
  readonly renderer: WebGPURenderer;
  readonly sunLight: THREE.DirectionalLight;
  readonly hemiLight: THREE.HemisphereLight;
  readonly fillLight: THREE.DirectionalLight;
  readonly viewmodelLight: THREE.PointLight;
  readonly viewmodelSunLight: THREE.DirectionalLight;
  readonly viewmodelHemiLight: THREE.HemisphereLight;
  readonly viewmodelKeyLight: THREE.DirectionalLight;
  readonly viewmodelRimLight: THREE.DirectionalLight;

  backendLabel: 'WebGPU' | 'WebGL2' = 'WebGPU';
  // Default to ultra-crisp 180Hz+ ESPORTS WebGPU (Neutral tone mapping, direct MSAA, 0 post latency!)
  preset: QualityPreset = 'esports';
  gtaoEnabled = false;

  private postProcessing: PostProcessing | null = null;
  private cachedBloomPP: PostProcessing | null = null;
  private ultraHands?: ReturnType<typeof pass>;
  private cachedBloomPass: ReturnType<typeof pass> | null = null;
  private cachedGtaoPP: PostProcessing | null = null;
  private cachedGtaoPass: ReturnType<typeof pass> | null = null;
  private cachedGtaoUsesFroxels = false;
  private ultraWarmGen = 0;
  private ultraPrewarming = false;
  private readonly ultraWarmedKeys = new Set<string>();
  private skyDome: THREE.Mesh;
  private readonly hillaireSkyDome: THREE.Mesh;
  private readonly uHillaireSunTint = uniform(new THREE.Color(1.0, 1.0, 1.0));
  private readonly uHillaireDiscCosInner = uniform(Math.cos(1.2 * DEG_TO_RAD));
  private readonly uHillaireDiscCosOuter = uniform(Math.cos(2.88 * DEG_TO_RAD));
  private readonly uHillaireDiscScale = uniform(5.4);
  private readonly uHillaireSkyGain = uniform(1.35);
  private readonly esportsFog = new THREE.FogExp2(
    LOOK_PACKS.default.fogColor,
    LOOK_PACKS.default.fogDensity,
  );
  private readonly underwaterFog = new THREE.FogExp2(0x145e72, 0.036);
  private lastFrameDrawCalls = 0;
  private rendererReady = false;
  private compilingSceneDepth = 0;

  // Lane D1, Wave 2 & Round 6 Lane K/M subsystems
  private activeLookPack: MapLookPack = LOOK_PACKS.default;
  private baseExposure = LOOK_PACKS.default.exposure;
  private gamma = DEFAULT_ENGINE_GAMMA;
  private readonly splitShadows: SplitActorShadowSystem;
  private readonly planarReflections: PlanarIceWaterSystem;
  private readonly hillaireSky: HillaireSkySystem;
  private readonly aerialFog: AerialFogController;
  private readonly volumetricBeams: VolumetricBeamSystem;
  private readonly underwaterFx: UnderwaterFxSystem;
  private readonly flagBeacons: FlagBaseBeaconSystem;
  private worldEntities: WorldEntitiesVfxSystem | null = null;
  private computeFroxelsHealthy = true;
  private underwaterActive = false;
  private underwaterInWater = false;
  private underwaterFogApplied = false;
  private lastUnderwaterNowMs = 0;
  private flagBeaconsEnabled = false;
  private hasActiveFlagBeacons = false;
  private lastBeaconNowMs = 0;
  private lastWorldEntNowMs = 0;
  private intermissionCamera: IntermissionCameraState | null = null;
  private readonly intermissionPosThree = new THREE.Vector3();
  private readonly intermissionQuat = new THREE.Quaternion();
  private readonly intermissionState: IntermissionCameraState = {
    active: false,
    originQ2: [0, 0, 0],
    anglesDeg: [0, 0, 0],
    positionThree: this.intermissionPosThree,
    quaternion: this.intermissionQuat,
  };
  private readonly tmpIntermissionEuler = new THREE.Euler(0, 0, 0, 'YXZ');

  // Map identity & zero-alloc hot-loop trackers
  private currentMapRef: BspMapData | null = null;
  private currentMapName = '';
  private currentSkyCube: THREE.CubeTexture | null = null;
  private scannedDynamicRoots = new WeakSet<THREE.Object3D>();
  private scannedReflectiveRoots = new WeakSet<THREE.Object3D>();
  private readonly reflectiveMeshes = new Map<THREE.Mesh, THREE.Material | THREE.Material[]>();
  private readonly activeDynamicShadowMeshes = new Set<THREE.Object3D>();
  private lastDynamicShadowEnabled = false;
  private ultraScanFrame = 0;
  private staticShadowBaked = false;
  private pendingReflectorEnableFrames = 0;

  // Preallocated scratch objects (zero per-frame heap allocations at 180-360Hz!)
  private readonly tmpCenter = new THREE.Vector3();
  private readonly tmpSunDir = new THREE.Vector3();
  private readonly tmpZeroMat = new THREE.Matrix4().makeScale(0, 0, 0);
  private readonly tmpInvCamQuat = new THREE.Quaternion();
  private readonly tmpVmSunDir = new THREE.Vector3();
  private readonly tmpRendererSize = new THREE.Vector2();
  private readonly tmpHiddenReflector: THREE.Object3D[] = [];
  private readonly atmosphereLightsBag: {
    sunLight: THREE.DirectionalLight;
    hemiLight: THREE.HemisphereLight;
    fillLight: THREE.DirectionalLight;
    viewmodelLight: THREE.PointLight;
  };
  private readonly atmosphereSkyBag: {
    sunTint: ReturnType<typeof uniform<THREE.Color>>;
    skyGain: ReturnType<typeof uniform<number>>;
  };
  private readonly atmosphereOptionsBag: {
    renderer: WebGPURenderer;
    arenaCenter: THREE.Vector3;
    updateLightPositions: false;
    colorGradeUniforms: typeof GLOBAL_COLOR_GRADE_UNIFORMS;
  };

  // Dirty-tracking caches for zero-redundancy viewmodel overlay light sync at 180-360Hz
  private vmLightsDirty = true;
  private vmLastCamQx = Number.NaN;
  private vmLastCamQy = Number.NaN;
  private vmLastCamQz = Number.NaN;
  private vmLastCamQw = Number.NaN;
  private vmLastSunDx = Number.NaN;
  private vmLastSunDy = Number.NaN;
  private vmLastSunDz = Number.NaN;
  private vmLastSunR = -1;
  private vmLastSunG = -1;
  private vmLastSunB = -1;
  private vmLastSunIntensity = -1;
  private vmLastHemiR = -1;
  private vmLastHemiG = -1;
  private vmLastHemiB = -1;
  private vmLastHemiGr = -1;
  private vmLastHemiGg = -1;
  private vmLastHemiGb = -1;
  private vmLastHemiIntensity = -1;
  private vmLastKeyR = -1;
  private vmLastKeyG = -1;
  private vmLastKeyB = -1;
  private vmLastKeyIntensity = -1;
  private vmLastEnvIntensity = -1;

  // Dedicated 62° no-clip viewmodel overlay & studio Gun Bench override
  private viewmodelRoot: THREE.Object3D | null = null;
  private armoryRenderOverride: ((renderer: WebGPURenderer) => void) | null = null;

  constructor(canvas: HTMLCanvasElement) {
    const aspect =
      typeof window !== 'undefined' && window.innerHeight > 0
        ? window.innerWidth / window.innerHeight
        : 16 / 9;
    this.camera = new THREE.PerspectiveCamera(98, aspect, 0.06, 440);
    this.camera.userData.dp3NoDynamicShadow = true;
    this.camera.userData.dp3NoReflection = true;
    this.scene.add(this.camera);

    // Dedicated 62° no-clip first-person viewmodel overlay camera & 3-point studio lighting
    this.viewmodelCamera = new THREE.PerspectiveCamera(62, aspect, 0.01, 6.0);
    this.viewmodelScene.add(this.viewmodelCamera);

    this.viewmodelHemiLight = new THREE.HemisphereLight(
      LOOK_PACKS.default.hemiSkyColor,
      LOOK_PACKS.default.hemiGroundColor,
      LOOK_PACKS.default.hemiIntensity * 0.92,
    );
    this.viewmodelScene.add(this.viewmodelHemiLight);

    this.viewmodelSunLight = new THREE.DirectionalLight(
      LOOK_PACKS.default.sunColor,
      Math.max(1.25, LOOK_PACKS.default.sunIntensity * 0.85),
    );
    this.viewmodelSunLight.position.set(1.4, 2.2, 1.1);
    this.viewmodelSunLight.castShadow = false;
    this.viewmodelScene.add(this.viewmodelSunLight);

    // Warm overhead-right studio key + cool edge rim so CNC anodized milling & chrome gleam even on night maps
    this.viewmodelKeyLight = new THREE.DirectionalLight(0xfff4e6, 0.88);
    this.viewmodelKeyLight.position.set(1.15, 1.35, 0.85);
    this.viewmodelKeyLight.castShadow = false;
    this.viewmodelKeyLight.updateMatrix();
    this.viewmodelKeyLight.matrixAutoUpdate = false;
    this.viewmodelScene.add(this.viewmodelKeyLight);

    this.viewmodelRimLight = new THREE.DirectionalLight(0x9ed4ff, 0.68);
    this.viewmodelRimLight.position.set(-1.35, 0.72, -1.25);
    this.viewmodelRimLight.castShadow = false;
    this.viewmodelRimLight.updateMatrix();
    this.viewmodelRimLight.matrixAutoUpdate = false;
    this.viewmodelScene.add(this.viewmodelRimLight);

    // Detached color/intensity carrier retained for LookPack & AtmospherePack compatibility
    // (kept OUT of `this.scene` / `this.camera` so world BSP & 3rd-person fragment shaders
    // never evaluate a dead dynamic PointLight at 180-360Hz!)
    this.viewmodelLight = new THREE.PointLight(0xe4f1ff, 2.4, 1.55, 2.0);
    this.viewmodelLight.position.set(0.32, 0.28, -0.1);
    this.viewmodelLight.castShadow = false;

    this.renderer = new WebGPURenderer({
      canvas,
      antialias: true,
      powerPreference: 'high-performance',
    });
    if ((this.renderer.backend as { isWebGLBackend?: boolean } | undefined)?.isWebGLBackend === true) {
      this.backendLabel = 'WebGL2';
      this.computeFroxelsHealthy = false;
    }
    this.renderer.setClearColor(LOOK_PACKS.default.clearColor, 1);
    this.renderer.setPixelRatio(this.computeEffectivePixelRatio());
    this.renderer.setSize(window.innerWidth, window.innerHeight, false);
    applyToneMappingForPreset(
      this.renderer,
      this.preset,
      this.computeEffectiveExposure(),
      GLOBAL_COLOR_GRADE_UNIFORMS,
    );
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;

    this.hemiLight = new THREE.HemisphereLight(
      LOOK_PACKS.default.hemiSkyColor,
      LOOK_PACKS.default.hemiGroundColor,
      LOOK_PACKS.default.hemiIntensity,
    );
    this.scene.add(this.hemiLight);

    this.sunLight = new THREE.DirectionalLight(
      LOOK_PACKS.default.sunColor,
      LOOK_PACKS.default.sunIntensity,
    );
    this.sunLight.position.set(42, 54, 28);
    this.sunLight.castShadow = true;
    // Constant 2048x2048 static shadow map across ALL presets — never reallocates/destroys bound GPUTexture on [F2]!
    this.sunLight.shadow.mapSize.set(STATIC_SHADOW_MAP_SIZE, STATIC_SHADOW_MAP_SIZE);
    this.sunLight.shadow.autoUpdate = false;
    this.sunLight.shadow.needsUpdate = true;
    this.sunLight.shadow.camera.near = 2;
    this.sunLight.shadow.camera.far = 260;
    const d = 68;
    this.sunLight.shadow.camera.left = -d;
    this.sunLight.shadow.camera.right = d;
    this.sunLight.shadow.camera.top = d;
    this.sunLight.shadow.camera.bottom = -d;
    this.sunLight.shadow.bias = -0.0005;
    this.sunLight.shadow.normalBias = 0.04;
    this.scene.add(this.sunLight);
    this.scene.add(this.sunLight.target);

    this.fillLight = new THREE.DirectionalLight(
      LOOK_PACKS.default.fillColor,
      LOOK_PACKS.default.fillIntensity,
    );
    this.fillLight.position.set(-36, 28, -32);
    this.scene.add(this.fillLight);

    // Procedural Look-Pack sky dome fallback (kept inactive when Hillaire sky dome or retail skyCube is active)
    this.skyDome = createProceduralLookPackSkyDome(LOOK_PACKS.default);
    this.skyDome.castShadow = false;
    this.skyDome.receiveShadow = false;
    this.skyDome.userData.dp3NoDynamicShadow = true;
    this.skyDome.userData.dp3NoReflection = true;
    this.scene.add(this.skyDome);

    // Wave 2: Split Static (2K) + Dynamic 32m Actor (1K, layer-2) PCSS Shadow System
    // Strictly gated so ESPORTS uses 4-tap bilinear static shadows (0 dynamic pass) & RAW uses 0 shadow taps!
    // On WebGL2 (`allowBlockerSearch: false`), emits pure GLSL ES 3.00 hardware PCF with 0 `texelFetch` calls.
    this.splitShadows = new SplitActorShadowSystem(this.scene, this.sunLight, {
      bubbleRadiusM: DEFAULT_DYNAMIC_BUBBLE_RADIUS_M,
      staticMapSize: STATIC_SHADOW_MAP_SIZE,
      dynamicMapSize: DYNAMIC_SHADOW_MAP_SIZE,
      enablePcss: true,
      pcssPreset: 'esports',
      allowBlockerSearch: !this.isWebGL2Backend(),
    });
    this.splitShadows.dynamicCaster.userData.dp3NoDynamicShadow = true;
    this.splitShadows.dynamicCaster.target.userData.dp3NoDynamicShadow = true;
    this.splitShadows.setPreset(this.preset);
    this.splitShadows.setDynamicEnabled(false);

    // Wave 2: Shared Planar Ice / Water Reflections (strictly ULTRA / ULTRA+GTAO; 0.00ms in ESPORTS/RAW!)
    // Uses 0.375x resolution + half-rate cadence (90Hz @ 180Hz) to keep ULTRA silky with minimal pass/mipmap overhead.
    this.planarReflections = new PlanarIceWaterSystem({
      resolution: 0.375,
      generateMipmaps: true,
      bounces: false,
      depth: true,
      autoLoadWaterNormals: true,
      enableScreenSpaceRefraction: false,
    });
    this.planarReflections.setUpdateInterval(2);

    // Wave 2: Hillaire Atmospheric Sky LUT + Sky-Locked Aerial Perspective FogNode + live TSL Sky Dome
    this.hillaireSky = new HillaireSkySystem('default');
    this.aerialFog = this.hillaireSky.getOrCreateAerialFogController(0);
    this.hillaireSkyDome = this.createLiveHillaireSkyDome();
    this.hillaireSkyDome.visible = true;
    this.skyDome.visible = false;
    this.scene.add(this.hillaireSkyDome);
    this.syncHillaireSkyDomeUniforms('default');
    this.syncFogForPreset();

    // Wave 2: Dual-Tier Volumetric Light Beams (strictly ULTRA / ULTRA+GTAO; 0 overdraw in ESPORTS/RAW!)
    this.volumetricBeams = new VolumetricBeamSystem(this.scene, {
      maxCones: 16,
      enableComputeFroxels: true,
    });
    this.volumetricBeams.coneMesh.userData.dp3NoDynamicShadow = true;
    this.volumetricBeams.coneMesh.userData.dp3NoReflection = true;
    // Start hidden until ULTRA activates cones so Three.js 0.175 InstanceNode never compiles count=0!
    this.volumetricBeams.coneMesh.visible = false;

    // Round 6 Lane K: Authentic DP2 Underwater Immersion (strictly 0.00ms when dry!)
    this.underwaterFx = new UnderwaterFxSystem({ preset: this.preset });
    this.underwaterFx.attachToCamera(this.camera);

    // Round 6 Lane M: Single-draw-call 4-Team Flag Base Ground Halos (default OFF for authentic DP2 maps & demos)
    this.flagBeacons = new FlagBaseBeaconSystem({ preset: this.preset });
    this.flagBeacons.group.visible = false;
    this.flagBeacons.mesh.visible = false;
    this.scene.add(this.flagBeacons.group);

    this.atmosphereLightsBag = {
      sunLight: this.sunLight,
      hemiLight: this.hemiLight,
      fillLight: this.fillLight,
      viewmodelLight: this.viewmodelLight,
    };
    this.atmosphereSkyBag = {
      sunTint: this.uHillaireSunTint,
      skyGain: this.uHillaireSkyGain,
    };
    this.atmosphereOptionsBag = {
      renderer: this.renderer,
      arenaCenter: this.tmpCenter,
      updateLightPositions: false,
      colorGradeUniforms: GLOBAL_COLOR_GRADE_UNIFORMS,
    };

    applyLookPackSurfaceUniforms(this.activeLookPack, this.preset);
    updateColorGradeUniforms(
      this.activeLookPack.cdl,
      this.computeEffectiveExposure(),
      GLOBAL_COLOR_GRADE_UNIFORMS,
    );

    window.addEventListener('resize', () => this.onResize());
  }

  private isWebGL2Backend(): boolean {
    const backend = this.renderer.backend as
      | { isWebGLBackend?: boolean; isWebGPUBackend?: boolean }
      | undefined;
    if (backend?.isWebGLBackend === true) return true;
    return this.backendLabel === 'WebGL2';
  }

  /**
   * Returns the maximum allowed devicePixelRatio for the active backend & preset.
   * - WebGL2 fallback (Safari/Firefox/older GPUs): strictly capped at `1.0` across ALL presets
   *   (`raw`, `esports`, `ultra`) to protect fill-rate on Retina/4K laptops.
   * - Native WebGPU: `1.0` (`raw`), `1.25` (`esports`), `1.5` (`ultra`).
   */
  getEffectivePixelRatioCap(): number {
    if (this.isWebGL2Backend()) return 1.0;
    if (this.preset === 'raw') return 1.0;
    return this.preset === 'ultra' ? 1.5 : 1.25;
  }

  private computeEffectivePixelRatio(): number {
    const rawDpr =
      typeof window !== 'undefined' && Number.isFinite(window.devicePixelRatio)
        ? Math.max(1, window.devicePixelRatio)
        : 1;
    return Math.min(rawDpr, this.getEffectivePixelRatioCap());
  }

  /** Read-only snapshot of active backend capabilities (WebGPU vs WebGL2 fallback). */
  getBackendCapabilities(): EngineBackendCapabilities {
    const isWebGL2 = this.isWebGL2Backend();
    const pixelRatioCap = this.getEffectivePixelRatioCap();
    return {
      backend: isWebGL2 ? 'WebGL2' : 'WebGPU',
      isWebGL2,
      preset: this.preset,
      pixelRatioCap,
      effectivePixelRatio: this.computeEffectivePixelRatio(),
      computeFroxelsSupported: !isWebGL2 && this.computeFroxelsHealthy,
    };
  }

  async init(): Promise<'WebGPU' | 'WebGL2'> {
    try {
      await this.renderer.init();
      this.rendererReady = true;
      const backend = this.renderer.backend as
        | { isWebGPUBackend?: boolean; isWebGLBackend?: boolean; device?: GPUDevice }
        | undefined;
      const isWebGL2 =
        backend?.isWebGLBackend === true || backend?.isWebGPUBackend !== true;
      this.backendLabel = isWebGL2 ? 'WebGL2' : 'WebGPU';
      // Configure shadow blocker search BEFORE the first frame compiles shaders so WebGL2
      // NEVER emits `texelFetch(sampler2DShadow)` into GLSL ES 3.00 world/athlete shaders!
      this.splitShadows.setBlockerSearchAllowed(!isWebGL2);

      if (isWebGL2) {
        // WebGL2 fallback has no compute shaders: cleanly disable compute froxels & cap DPR to 1.0
        this.computeFroxelsHealthy = false;
        this.cachedGtaoPP = null;
        this.cachedGtaoUsesFroxels = false;
      }

      // Surface any WebGPU validation error immediately instead of silent black frames!
      if (!isWebGL2 && backend?.device && typeof backend.device.addEventListener === 'function') {
        backend.device.addEventListener('uncapturederror', (ev: Event) => {
          const gpuErr = (ev as unknown as { error?: { message?: string } }).error;
          console.error('[DP3 WebGPU uncapturederror]', gpuErr?.message ?? ev);
        });
      }
    } catch (err) {
      console.warn('[DP3 WebGPU init fallback]', err);
      this.backendLabel = 'WebGL2';
      this.splitShadows.setBlockerSearchAllowed(false);
      this.computeFroxelsHealthy = false;
      this.cachedGtaoPP = null;
      this.cachedGtaoUsesFroxels = false;
    }
    this.rebuildPostProcessing();
    return this.backendLabel;
  }

  getActiveLookPack(): MapLookPack {
    return this.activeLookPack;
  }

  getReflectivePlane(): DominantReflectivePlane | null {
    return this.planarReflections.plane;
  }

  getSplitShadowStats(): SplitShadowStats {
    return this.splitShadows.getStats();
  }

  getVolumetricStats(): VolumetricBeamStats {
    return this.volumetricBeams.getStats();
  }

  /**
   * Updates camera submerged state (`midnight2` river / `castle1` moat) with strictly `0.00ms`
   * fast-path when dry and surface-exit droplet decay has finished.
   */
  setUnderwaterState(inWater: boolean, waterDepthMeters?: number): void {
    const nextInWater = Boolean(inWater);
    if (!nextInWater && !this.underwaterInWater && !this.underwaterActive) {
      return;
    }
    this.underwaterInWater = nextInWater;
    this.underwaterFx.setState(nextInWater, waterDepthMeters);
    if (!this.underwaterActive) {
      this.underwaterActive = true;
      this.lastUnderwaterNowMs = 0;
    }
  }

  getUnderwaterState(): UnderwaterState {
    return this.underwaterFx.getState();
  }

  getUnderwaterCameraSway(): Readonly<UnderwaterSwayOffsets> {
    return this.underwaterFx.getCameraSwayOffsets();
  }

  /** Returns whether optional CTF flag-base ground halo rings are currently enabled (default `false`). */
  isFlagBeaconsEnabled(): boolean {
    return this.flagBeaconsEnabled;
  }

  /**
   * Toggles optional CTF flag-base ground halo rings (default OFF so classic DP2 maps & `.dm2`
   * demos show zero hovering colored rings around flags/bases).
   */
  setFlagBeaconsEnabled(enabled: boolean): void {
    const next = Boolean(enabled);
    this.flagBeaconsEnabled = next;
    const show = next && this.hasActiveFlagBeacons && this.preset !== 'raw';
    this.flagBeacons.group.visible = show;
    this.flagBeacons.mesh.visible = show;
    if (!show) {
      this.lastBeaconNowMs = 0;
    }
  }

  /**
   * Syncs live CTF base/flag states (`home`, `carried`, `dropped`, `isScoreTarget`) into
   * the single-draw-call 4-team flag base ground halos (dirty-tracked, 0 GPU uploads when unchanged).
   */
  syncFlagBaseStates(states: readonly FlagBaseState[] | null | undefined): void {
    this.flagBeacons.syncBaseStates(states);
    if (!this.flagBeaconsEnabled) {
      this.flagBeacons.group.visible = false;
      this.flagBeacons.mesh.visible = false;
    }
  }

  getFlagBeaconStats(): FlagBeaconStats {
    return this.flagBeacons.getStats();
  }

  /**
   * Optionally mounts a `WorldEntitiesVfxSystem` (sliding doors, shattering breakables,
   * static `func_model` props) onto `engine.scene`, syncing quality presets and advancing
   * shatter shard physics ONLY while shards are alive (`0.00ms` idle!).
   */
  attachWorldEntities(system: WorldEntitiesVfxSystem | null): void {
    if (this.worldEntities && this.worldEntities !== system) {
      this.worldEntities.group.removeFromParent();
    }
    this.worldEntities = system;
    this.lastWorldEntNowMs = 0;
    if (system) {
      system.setPreset(this.preset);
      if (system.group.parent !== this.scene) {
        this.scene.add(system.group);
      }
    }
  }

  /**
   * Positions the camera at a DP2 `info_player_intermission` scenic victory viewpoint
   * (converting Q2 Z-up `originQ2` & `[pitchDeg, yawDeg, rollDeg]` cleanly to Three.js Y-up
   * with zero per-call heap allocations).
   */
  setIntermissionCamera(originQ2: Vec3, anglesDeg: Vec3 = [0, 0, 0]): IntermissionCameraState {
    const ox = Number.isFinite(originQ2[0]) ? originQ2[0] : 0;
    const oy = Number.isFinite(originQ2[1]) ? originQ2[1] : 0;
    const oz = Number.isFinite(originQ2[2]) ? originQ2[2] : 0;
    const pitchDeg = Number.isFinite(anglesDeg[0]) ? anglesDeg[0] : 0;
    const yawDeg = Number.isFinite(anglesDeg[1]) ? anglesDeg[1] : 0;
    const rollDeg = Number.isFinite(anglesDeg[2]) ? anglesDeg[2] : 0;

    this.intermissionState.originQ2[0] = ox;
    this.intermissionState.originQ2[1] = oy;
    this.intermissionState.originQ2[2] = oz;
    this.intermissionState.anglesDeg[0] = pitchDeg;
    this.intermissionState.anglesDeg[1] = yawDeg;
    this.intermissionState.anglesDeg[2] = rollDeg;
    q2ToThreeInto(this.intermissionState.originQ2, this.intermissionPosThree);

    // Q2 yaw=0 faces +X, yaw=90 faces +Y (= Three.js -Z); Q2 positive pitch looks downward
    this.tmpIntermissionEuler.set(
      -pitchDeg * DEG_TO_RAD,
      (yawDeg - 90) * DEG_TO_RAD,
      rollDeg * DEG_TO_RAD,
      'YXZ',
    );
    this.intermissionQuat.setFromEuler(this.tmpIntermissionEuler);
    this.intermissionState.active = true;
    this.intermissionCamera = this.intermissionState;

    this.camera.position.copy(this.intermissionPosThree);
    this.camera.quaternion.copy(this.intermissionQuat);
    return this.intermissionState;
  }

  /** Releases scenic intermission camera lock cleanly back to normal gameplay control. */
  clearIntermissionCamera(): void {
    this.intermissionState.active = false;
    this.intermissionCamera = null;
  }

  /** Returns active DP2 `info_player_intermission` camera pose, or `null` when inactive. */
  getIntermissionCamera(): Readonly<IntermissionCameraState> | null {
    return this.intermissionCamera;
  }

  private isAttachedToScene(obj: THREE.Object3D): boolean {
    let cur: THREE.Object3D | null = obj;
    while (cur) {
      if (cur === this.scene) return true;
      cur = cur.parent;
    }
    return false;
  }

  private syncDynamicShadowEnabled(force = false): void {
    const wantDynamic =
      this.preset === 'ultra' &&
      !this.ultraPrewarming &&
      this.activeDynamicShadowMeshes.size > 0;
    if (!force && wantDynamic === this.lastDynamicShadowEnabled) {
      return;
    }
    this.lastDynamicShadowEnabled = wantDynamic;
    this.splitShadows.setDynamicEnabled(wantDynamic);
  }

  private isDescendantOfCamera(obj: THREE.Object3D): boolean {
    let cur: THREE.Object3D | null = obj;
    while (cur) {
      if (cur === this.camera) return true;
      cur = cur.parent;
    }
    return false;
  }

  private isEligibleDynamicShadowMesh(obj: THREE.Object3D, requireCastShadow: boolean): boolean {
    if (
      obj === this.camera ||
      obj === this.skyDome ||
      obj === this.hillaireSkyDome ||
      obj === this.volumetricBeams.coneMesh ||
      obj === this.planarReflections.target ||
      (obj as THREE.Light).isLight ||
      (obj as THREE.InstancedMesh).isInstancedMesh ||
      (obj as THREE.Points).isPoints ||
      (obj as THREE.Line).isLine ||
      (obj as THREE.Sprite).isSprite
    ) {
      return false;
    }
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh && !(obj as THREE.SkinnedMesh).isSkinnedMesh) return false;
    if (requireCastShadow && !mesh.castShadow) return false;
    if (mesh.matrixAutoUpdate === false) return false;
    if (
      mesh.userData?.dp3StaticBsp === true ||
      mesh.userData?.dp3NoDynamicShadow === true ||
      mesh.userData?.dp3ReflectiveSurface !== undefined
    ) {
      return false;
    }
    if ((mesh.geometry as THREE.InstancedBufferGeometry | undefined)?.isInstancedBufferGeometry) {
      return false;
    }
    if (isNonShadowMaterial(mesh.material)) return false;
    if (mesh.name && NON_SHADOW_NAME_RE.test(mesh.name)) return false;
    if (this.isDescendantOfCamera(mesh)) return false;
    return true;
  }

  /**
   * Explicitly tags or untags an actor subtree (3rd-person player rig, CTF flag, grenade)
   * for the ULTRA 32m `1024x1024` real-time dynamic shadow pass (`DYNAMIC_SHADOW_LAYER = 2`).
   * Strictly rejects camera descendants (FP viewmodels), instanced VFX, particles, and transparent meshes!
   */
  tagDynamicShadowCaster(obj: THREE.Object3D, enabled = true): void {
    if (this.isDescendantOfCamera(obj)) return;

    if (!enabled) {
      obj.traverse((child) => {
        child.layers.disable(DYNAMIC_SHADOW_LAYER);
        delete child.userData.dp3DynamicShadowActor;
        this.activeDynamicShadowMeshes.delete(child);
      });
      this.syncDynamicShadowEnabled();
      this.scannedDynamicRoots.add(obj);
      return;
    }

    obj.userData.dp3NoReflection = true;
    obj.traverse((child) => {
      if (!this.isEligibleDynamicShadowMesh(child, false)) {
        child.layers.disable(DYNAMIC_SHADOW_LAYER);
        delete child.userData.dp3DynamicShadowActor;
        return;
      }
      const mesh = child as THREE.Mesh;
      mesh.castShadow = true;
      mesh.layers.enable(DYNAMIC_SHADOW_LAYER);
      mesh.userData.dp3DynamicShadowActor = true;
      this.activeDynamicShadowMeshes.add(mesh);
    });
    this.syncDynamicShadowEnabled();
    this.scannedDynamicRoots.add(obj);
  }

  /**
   * Upgrades matching flat ice/water meshes inside `root` to the active half-res
   * `PlanarIceWaterSystem` material (stored cleanly so `RAW` mode swaps back for 0.00ms cost!).
   */
  attachReflectiveSurfaces(root: THREE.Object3D): number {
    const plane = this.planarReflections.plane;
    const targetMat = this.planarReflections.material;
    if (!plane || !targetMat) return 0;

    let upgraded = 0;
    const yTol = 0.42;

    root.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh || !mesh.geometry) return;
      if (this.reflectiveMeshes.has(mesh)) return;
      if (mesh.userData?.dp3DynamicShadowActor === true) return;
      if (mesh.userData?.dp3NoReflectiveOverride === true) return;
      if (
        mesh === this.skyDome ||
        mesh === this.hillaireSkyDome ||
        mesh === this.volumetricBeams.coneMesh ||
        mesh === this.flagBeacons.mesh ||
        (this.worldEntities && mesh === this.worldEntities.shardMesh)
      ) {
        return;
      }

      const explicitKind = mesh.userData?.dp3ReflectiveSurface as 'ice' | 'water' | undefined;
      let matched = explicitKind === plane.kind;

      if (!matched) {
        const texHint = String(
          mesh.userData?.dp3TexName ??
            mesh.userData?.textureName ??
            mesh.name ??
            (mesh.material as THREE.Material | undefined)?.name ??
            '',
        ).toLowerCase();
        if (texHint) {
          matched = plane.textures.some((t) => {
            const base = t.split('/').pop() ?? t;
            return texHint.includes(t) || texHint.includes(base);
          });
        }
      }

      if (!matched) return;

      // Verify horizontal elevation proximity when matched heuristically so vertical glass windows are never replaced
      if (explicitKind !== plane.kind) {
        if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
        const bb = mesh.geometry.boundingBox;
        if (!bb) return;
        const heightSpan = bb.max.y - bb.min.y;
        const avgY = (bb.min.y + bb.max.y) * 0.5;
        if (heightSpan > yTol * 2.5 || Math.abs(avgY - plane.planeY) > yTol) {
          return;
        }
      }

      this.reflectiveMeshes.set(mesh, mesh.material);
      mesh.userData.dp3NoDynamicShadow = true;
      mesh.receiveShadow = true;
      mesh.castShadow = false;
      // Gate planar reflection override strictly to ULTRA / ULTRA+GTAO (0 draw calls in ESPORTS/RAW!)
      if (this.preset === 'ultra') {
        mesh.material = targetMat;
      }
      upgraded++;
    });

    return upgraded;
  }

  /**
   * Triggers ONE crisp static BSP architectural shadow-map bake (0.00ms redraw cost on subsequent frames!).
   */
  bakeStaticShadows(): void {
    if (this.renderer.shadowMap.enabled && this.sunLight.castShadow) {
      this.splitShadows.bakeStaticCache();
      this.staticShadowBaked = true;
    }
  }

  private syncFogForPreset(): void {
    this.underwaterFogApplied = false;
    const fogScene = this.scene as SceneWithFogNode;
    if (this.preset === 'raw') {
      // 360Hz RAW: zero fog & zero atmospheric fragment cost
      this.scene.fog = null;
      fogScene.fogNode = null;
      return;
    }
    if (this.preset === 'esports') {
      // 180Hz ESPORTS: ultra-lean native FogExp2 (~0.01ms vs Hillaire per-pixel trig/LUT)
      fogScene.fogNode = null;
      this.esportsFog.color.setHex(this.activeLookPack.fogColor);
      this.esportsFog.density = this.activeLookPack.fogDensity;
      this.scene.fog = this.esportsFog;
      return;
    }
    // ULTRA / ULTRA+GTAO: sky-locked Hillaire aerial perspective + vertical height mist!
    this.scene.fog = null;
    fogScene.fogNode = this.aerialFog.fogNode;
  }

  private syncReflectivePreset(staggerEnable = false): void {
    // Gate ReflectorNode 2nd-scene render pass strictly to ULTRA / ULTRA+GTAO (0 draw calls in ESPORTS/RAW!)
    const wantsPlanar =
      this.preset === 'ultra' &&
      !this.ultraPrewarming &&
      this.planarReflections.plane !== null;
    if (wantsPlanar && staggerEnable && !this.planarReflections.getStats().enabled) {
      // Stagger reflector pass activation by 2 frames after [F2] -> ULTRA so main PostProcessing
      // pipelines and static reflector pipelines never pile onto the same Dawn compile wave!
      this.pendingReflectorEnableFrames = 2;
      return;
    }
    this.pendingReflectorEnableFrames = 0;

    const enablePlanar = wantsPlanar;
    const presetAware = this.planarReflections as unknown as {
      setPreset?: (preset: QualityPreset) => void;
    };
    if (typeof presetAware.setPreset === 'function') {
      presetAware.setPreset(this.preset);
    }
    this.planarReflections.setEnabled(enablePlanar);
    const activeMat = this.planarReflections.material;
    for (const [mesh, originalMat] of this.reflectiveMeshes.entries()) {
      mesh.material = enablePlanar && activeMat ? activeMat : originalMat;
    }
  }

  private syncVolumetricConeInstances(): void {
    const activeCount = this.volumetricBeams.getClusters().length;
    const coneMesh = this.volumetricBeams.coneMesh;
    // Gate full-screen transparent volumetric cones strictly to ULTRA / ULTRA+GTAO!
    if (this.preset !== 'ultra' || activeCount === 0) {
      coneMesh.visible = false;
      return;
    }

    // Pad unused slots [activeCount .. maxCones - 1] with zero-scale matrices and keep
    // `coneMesh.count = maxCones` constant (16) so Three.js 0.175 `InstanceNode` always
    // compiles a fixed `array<mat4x4<f32>, 16>` UBO across all map switches (`pbcup` 1 -> `castle1` 16)!
    for (let i = activeCount; i < this.volumetricBeams.maxCones; i++) {
      coneMesh.setMatrixAt(i, this.tmpZeroMat);
    }
    coneMesh.count = this.volumetricBeams.maxCones;
    coneMesh.instanceMatrix.needsUpdate = true;
    coneMesh.visible = true;
  }

  private getOrBuildUltraPost(withGtao: boolean): PostProcessing | null {
    const canUseComputeFroxels =
      withGtao &&
      !this.isWebGL2Backend() &&
      this.computeFroxelsHealthy &&
      this.volumetricBeams.integratedTexture !== null;

    if (withGtao && this.cachedGtaoPP && this.cachedGtaoUsesFroxels === canUseComputeFroxels) {
      return this.cachedGtaoPP;
    }
    if (!withGtao && this.cachedBloomPP) return this.cachedBloomPP;

    try {
      const pp = new PostProcessing(this.renderer);
      // PostProcessing writes straight to the display. A normal render after
      // that would resolve Three's stale conversion buffer over the live map.
      // Keep the 62° hands on their own depth buffer and blend their linear,
      // premultiplied pixels after world AO/bloom, before the one output grade.
      const handPass = (this.ultraHands ??= pass(this.viewmodelScene, this.viewmodelCamera, { samples: 0 }));
      const hands = handPass.getTextureNode('output');
      const field = hands.a.oneMinus();
      if (withGtao) {
        // Single-sampled depth pass (`samples: 0`) ensures `texture_depth_2d` (not multisampled)
        // so depth-reconstructed GTAO + optional compute froxels compile with 0 MRT mismatch!
        const scenePass = pass(this.scene, this.camera, { samples: 0 });
        const sceneColor = scenePass.getTextureNode('output');
        const sceneDepth = scenePass.getTextureNode('depth');
        const aoPass = ao(sceneDepth, null as unknown as Parameters<typeof ao>[1], this.camera);
        aoPass.resolutionScale = 0.5; // 4x faster GPU GTAO for high-Hz fluidity
        aoPass.radius.value = 0.6;
        aoPass.scale.value = 1.1;

        const aoLit = sceneColor.mul(aoPass.getTextureNode());
        const litHdr = canUseComputeFroxels
          ? this.volumetricBeams.createCompositeNode(aoLit, sceneDepth)
          : aoLit;
        const bloomPass = bloom(sceneColor, 0.18, 0.32, 0.92);
        // Fused AgX-Punchy + ASC CDL + chroma-protected vibrance + sRGB OETF (0 extra RTs!)
        attachUltraColorGradeToPostProcessing(
          pp,
          litHdr.add(bloomPass).mul(field).add(hands),
          GLOBAL_COLOR_GRADE_UNIFORMS,
        );
        this.cachedGtaoPP = pp;
        this.cachedGtaoPass = scenePass;
        this.cachedGtaoUsesFroxels = canUseComputeFroxels;
      } else {
        const scenePass = pass(this.scene, this.camera);
        const sceneColor = scenePass.getTextureNode('output');
        const bloomPass = bloom(sceneColor, 0.18, 0.3, 0.92);
        // Fused AgX-Punchy + ASC CDL + chroma-protected vibrance + sRGB OETF (0 extra RTs!)
        attachUltraColorGradeToPostProcessing(
          pp,
          sceneColor.add(bloomPass).mul(field).add(hands),
          GLOBAL_COLOR_GRADE_UNIFORMS,
        );
        this.cachedBloomPP = pp;
        this.cachedBloomPass = scenePass;
      }
      return pp;
    } catch (err) {
      console.warn('[DP3 PostProcessing fallback]', err);
      return null;
    }
  }

  /**
   * Asynchronously pre-compiles all ULTRA PostProcessing (rgba16float + Hillaire fogNode) and
   * static ReflectorNode pipelines via `WebGPURenderer.compileAsync` -> `device.createRenderPipelineAsync`
   * on Dawn's multi-threaded worker pool while keeping the live screen smoothly at 180 FPS!
   * Eliminates the 4–5 second synchronous DXC compile freeze (`1 FPS` stall) when toggling `[F2]` -> `ULTRA`.
   */
  private prewarmUltraPipelinesAsync(
    pp: PostProcessing,
    scenePass: ReturnType<typeof pass> | null,
    warmKey: string,
    gen: number,
  ): void {
    const renderer = this.renderer as unknown as {
      compileAsync?: (scene: THREE.Scene, camera: THREE.Camera) => Promise<void>;
      getColorBufferType?: () => THREE.TextureDataType;
      samples?: number;
      getSize: (t: THREE.Vector2) => THREE.Vector2;
      getPixelRatio: () => number;
      getRenderTarget: () => THREE.RenderTarget | null;
      setRenderTarget: (rt: THREE.RenderTarget | null) => void;
      toneMapping: THREE.ToneMapping;
      outputColorSpace: THREE.ColorSpace;
    };
    const passRuntime = scenePass as unknown as {
      renderTarget?: THREE.RenderTarget;
      options?: { samples?: number };
      _pixelRatio?: number;
      setSize?: (w: number, h: number) => void;
    } | null;

    if (
      this.compilingSceneDepth > 0 ||
      typeof renderer.compileAsync !== 'function' ||
      !passRuntime?.renderTarget ||
      this.isWebGL2Backend()
    ) {
      this.ultraPrewarming = false;
      this.ultraWarmedKeys.add(warmKey);
      this.syncFogForPreset();
      applyToneMappingForPreset(
        this.renderer,
        'ultra',
        this.computeEffectiveExposure(),
        GLOBAL_COLOR_GRADE_UNIFORMS,
      );
      this.postProcessing = pp;
      this.syncReflectivePreset(false);
      return;
    }

    this.ultraPrewarming = true;

    // Ensure PassNode's RenderTarget has the exact format, MSAA sample count & dimensions `PassNode.setup()` uses
    // so `compileAsync` produces a 100% RenderPipeline cache hit when `PostProcessing.render()` activates!
    const size = renderer.getSize(this.tmpRendererSize);
    const pr = renderer.getPixelRatio();
    passRuntime.renderTarget.samples =
      passRuntime.options?.samples === undefined ? (renderer.samples ?? 4) : passRuntime.options.samples;
    if (typeof renderer.getColorBufferType === 'function') {
      passRuntime.renderTarget.texture.type = renderer.getColorBufferType();
    }
    passRuntime._pixelRatio = pr;
    passRuntime.setSize?.(size.width, size.height);

    const fogScene = this.scene as SceneWithFogNode;
    const savedRt = renderer.getRenderTarget();
    const savedTm = renderer.toneMapping;
    const savedCs = renderer.outputColorSpace;
    const savedFog = this.scene.fog;
    const savedFogNode = fogScene.fogNode;
    const savedStaticShadowNeedsUpdate = this.sunLight.shadow.needsUpdate;
    const savedDynShadowNeedsUpdate = this.splitShadows.dynamicCaster.shadow.needsUpdate;
    const savedDynShadowAutoUpdate = this.splitShadows.dynamicCaster.shadow.autoUpdate;

    const promises: Promise<unknown>[] = [];

    try {
      // Prevent ShadowNode.updateBefore from triggering nested shadow-map passes while
      // `compileAsync` has `_compilationPromises` active (avoids unresolved shadow pipelines!)
      this.sunLight.shadow.needsUpdate = false;
      this.splitShadows.dynamicCaster.shadow.needsUpdate = false;
      this.splitShadows.dynamicCaster.shadow.autoUpdate = false;

      // 1. Async-compile main ULTRA PassNode pipelines (`rgba16float` + `NoToneMapping` + `aerialFog.fogNode`)
      renderer.setRenderTarget(passRuntime.renderTarget);
      renderer.toneMapping = THREE.NoToneMapping;
      renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
      this.scene.fog = null;
      fogScene.fogNode = this.aerialFog.fogNode;

      // Temporarily bind planar ice/water material so it async-compiles in the same parallel wave
      const activePlanarMat = this.planarReflections.material;
      if (activePlanarMat && this.reflectiveMeshes.size > 0) {
        for (const [mesh] of this.reflectiveMeshes.entries()) {
          mesh.material = activePlanarMat;
        }
      }

      promises.push(renderer.compileAsync(this.scene, this.camera));

      // 2. Also async-compile static BSP ReflectorNode pipelines (`samples: 0, UnsignedByteType`)
      const reflBase = (this.planarReflections.reflectorNode as unknown as {
        reflector?: {
          getVirtualCamera?: (c: THREE.Camera) => THREE.Camera;
          getRenderTarget?: (c: THREE.Camera) => THREE.RenderTarget;
          resolution?: number;
        };
      } | null)?.reflector;
      if (
        this.planarReflections.plane !== null &&
        reflBase &&
        typeof reflBase.getVirtualCamera === 'function' &&
        typeof reflBase.getRenderTarget === 'function'
      ) {
        const vCam = reflBase.getVirtualCamera(this.camera);
        const reflRt = reflBase.getRenderTarget(vCam);
        if (reflRt) {
          const drawW = Math.max(2, Math.round(size.width * pr * (reflBase.resolution ?? 0.375)));
          const drawH = Math.max(2, Math.round(size.height * pr * (reflBase.resolution ?? 0.375)));
          if (reflRt.width !== drawW || reflRt.height !== drawH) {
            reflRt.setSize(drawW, drawH);
          }
          // Temporarily hide dp3NoReflection subtrees so ONLY static architecture + sky compile for reflector!
          const hiddenTemp = this.tmpHiddenReflector;
          hiddenTemp.length = 0;
          for (let i = 0; i < this.scene.children.length; i++) {
            const ch = this.scene.children[i];
            if (ch.visible && (ch === this.camera || ch.userData?.dp3NoReflection === true)) {
              ch.visible = false;
              hiddenTemp.push(ch);
            }
          }
          // Restore original world materials briefly while compiling reflector pass (matches reflector hiding its own plane!)
          for (const [mesh, origMat] of this.reflectiveMeshes.entries()) {
            mesh.material = origMat;
          }
          try {
            renderer.setRenderTarget(reflRt);
            promises.push(renderer.compileAsync(this.scene, vCam));
          } finally {
            for (let i = 0; i < hiddenTemp.length; i++) {
              hiddenTemp[i].visible = true;
            }
            hiddenTemp.length = 0;
          }
        }
      }
    } catch (err) {
      console.warn('[DP3 Ultra async prewarm fallback]', err);
    } finally {
      // Immediately restore ESPORTS render state BEFORE returning so rAF keeps running at 180 FPS!
      for (const [mesh, origMat] of this.reflectiveMeshes.entries()) {
        mesh.material = origMat;
      }
      this.sunLight.shadow.needsUpdate = savedStaticShadowNeedsUpdate;
      this.splitShadows.dynamicCaster.shadow.needsUpdate = savedDynShadowNeedsUpdate;
      this.splitShadows.dynamicCaster.shadow.autoUpdate = savedDynShadowAutoUpdate;
      renderer.setRenderTarget(savedRt);
      renderer.toneMapping = savedTm;
      renderer.outputColorSpace = savedCs;
      this.scene.fog = savedFog;
      fogScene.fogNode = savedFogNode;
    }

    void Promise.allSettled(promises).then(() => {
      if (this.ultraWarmGen !== gen) return;
      this.ultraPrewarming = false;
      if (this.preset !== 'ultra') return;
      this.ultraWarmedKeys.add(warmKey);
      this.splitShadows.setPreset('ultra');
      this.scanUltraSceneHooks();
      this.syncDynamicShadowEnabled(true);
      this.volumetricBeams.setPreset('ultra');
      this.syncVolumetricConeInstances();
      this.syncFogForPreset();
      applyToneMappingForPreset(
        this.renderer,
        'ultra',
        this.computeEffectiveExposure(),
        GLOBAL_COLOR_GRADE_UNIFORMS,
      );
      this.postProcessing = pp;
      this.syncReflectivePreset(false);
    });
  }

  rebuildPostProcessing(): void {
    this.ultraWarmGen++;
    this.ultraPrewarming = false;
    this.postProcessing = null;
    if (this.isWebGL2Backend()) {
      this.backendLabel = 'WebGL2';
      this.splitShadows.setBlockerSearchAllowed(false);
      this.computeFroxelsHealthy = false;
      if (this.cachedGtaoUsesFroxels) {
        this.cachedGtaoPP = null;
        this.cachedGtaoPass = null;
        this.cachedGtaoUsesFroxels = false;
      }
    }
    setWorldShaderQuality(this.preset);
    setLookPackShaderQuality(this.preset);
    updateColorGradeUniforms(
      this.activeLookPack.cdl,
      this.computeEffectiveExposure(),
      GLOBAL_COLOR_GRADE_UNIFORMS,
    );

    this.splitShadows.setPreset(this.preset);
    this.volumetricBeams.setPreset(this.preset);
    this.underwaterFx.setPreset(this.preset);
    this.flagBeacons.setPreset(this.preset);
    if (!this.flagBeaconsEnabled) {
      this.flagBeacons.group.visible = false;
      this.flagBeacons.mesh.visible = false;
    }
    this.worldEntities?.setPreset(this.preset);
    this.syncVolumetricConeInstances();

    if (this.preset === 'ultra') {
      this.scanUltraSceneHooks();
    }
    this.syncDynamicShadowEnabled(true);

    if (this.preset === 'raw') {
      // 360Hz RAW competitive mode: pixelRatio 1.0, zero shadow sampling, zero fog/reflections/post
      applyToneMappingForPreset(
        this.renderer,
        this.preset,
        this.computeEffectiveExposure(),
        GLOBAL_COLOR_GRADE_UNIFORMS,
      );
      this.syncFogForPreset();
      this.syncReflectivePreset(false);
      this.renderer.setPixelRatio(this.computeEffectivePixelRatio());
      this.renderer.shadowMap.enabled = false;
      return;
    }

    this.renderer.shadowMap.enabled = true;
    this.sunLight.castShadow = true;

    if (this.preset === 'esports') {
      // 180Hz+ ESPORTS WebGPU (capped to 1.0 DPR on WebGL2): Neutral PBR, direct MSAA, static 2K shadows!
      applyToneMappingForPreset(
        this.renderer,
        this.preset,
        this.computeEffectiveExposure(),
        GLOBAL_COLOR_GRADE_UNIFORMS,
      );
      this.syncFogForPreset();
      this.syncReflectivePreset(false);
      this.renderer.setPixelRatio(this.computeEffectivePixelRatio());
      if (!this.staticShadowBaked) this.bakeStaticShadows();
      return;
    }

    // ULTRA WebGPU SoTA (1.5x DPR on WebGPU, capped to 1.0 DPR + no compute froxels on WebGL2)!
    this.renderer.setPixelRatio(this.computeEffectivePixelRatio());
    if (!this.staticShadowBaked) this.bakeStaticShadows();
    const pp = this.getOrBuildUltraPost(this.gtaoEnabled);
    const scenePass = this.gtaoEnabled ? this.cachedGtaoPass : this.cachedBloomPass;
    const warmKey = `${this.currentMapName}:${this.gtaoEnabled ? 'gtao' : 'bloom'}`;

    if (
      pp &&
      this.rendererReady &&
      !this.isWebGL2Backend() &&
      !this.ultraWarmedKeys.has(warmKey)
    ) {
      // Keep the already-compiled ESPORTS direct render path active at 180 FPS (including
      // shadows & cones untouched) while Dawn async-compiles all ULTRA PostProcessing +
      // ReflectorNode pipelines in parallel across worker threads!
      this.splitShadows.setPreset('esports');
      this.lastDynamicShadowEnabled = false;
      this.splitShadows.setDynamicEnabled(false);
      this.volumetricBeams.coneMesh.visible = false;
      applyToneMappingForPreset(
        this.renderer,
        'esports',
        this.computeEffectiveExposure(),
        GLOBAL_COLOR_GRADE_UNIFORMS,
      );
      const fogScene = this.scene as SceneWithFogNode;
      fogScene.fogNode = null;
      this.esportsFog.color.setHex(this.activeLookPack.fogColor);
      this.esportsFog.density = this.activeLookPack.fogDensity;
      this.scene.fog = this.esportsFog;
      this.ultraPrewarming = true;
      this.syncReflectivePreset(false);
      this.prewarmUltraPipelinesAsync(pp, scenePass, warmKey, this.ultraWarmGen);
      return;
    }

    applyToneMappingForPreset(
      this.renderer,
      this.preset,
      this.computeEffectiveExposure(),
      GLOBAL_COLOR_GRADE_UNIFORMS,
    );
    this.syncFogForPreset();
    this.postProcessing = pp;
    this.syncReflectivePreset(false);
  }

  setPreset(next: QualityPreset): QualityPreset {
    if (this.preset === next) return this.preset;
    this.preset = next;
    this.rebuildPostProcessing();
    return this.preset;
  }

  togglePreset(): QualityPreset {
    this.preset = this.preset === 'esports' ? 'ultra' : this.preset === 'ultra' ? 'raw' : 'esports';
    this.rebuildPostProcessing();
    return this.preset;
  }

  toggleGtao(): boolean {
    this.gtaoEnabled = !this.gtaoEnabled;
    if (this.gtaoEnabled) this.preset = 'ultra';
    this.rebuildPostProcessing();
    return this.gtaoEnabled;
  }

  private computeEffectiveExposure(): number {
    return this.baseExposure * this.gamma;
  }

  private syncExposure(): void {
    const effective = this.computeEffectiveExposure();
    this.renderer.toneMappingExposure = effective;
    setColorGradeExposure(effective, GLOBAL_COLOR_GRADE_UNIFORMS);
  }

  /** Returns the active user brightness/gamma multiplier (`r_gamma`, clamped to `[0.75, 1.45]`). */
  getGamma(): number {
    return this.gamma;
  }

  /**
   * Updates live user brightness/gamma multiplier (`r_gamma`, clamped `[0.75, 1.45]`)
   * without clobbering the active map/atmosphere `baseExposure` (`0` shader recompiles,
   * `0` per-frame allocations, identical across WebGPU & WebGL2).
   */
  setGamma(gamma: number): void {
    this.gamma = clampEngineGamma(gamma);
    this.syncExposure();
  }

  setFov(fovDeg: number): void {
    if (!Number.isFinite(fovDeg)) return;
    const clamped = Math.max(75, Math.min(120, fovDeg));
    if (Math.abs(this.camera.fov - clamped) > 0.05) {
      this.camera.fov = clamped;
      this.camera.updateProjectionMatrix();
    }
  }

  /**
   * Attaches a first-person marker rig root to the dedicated 62° no-clip viewmodel overlay scene
   * so guns NEVER clip into walls or suffer fish-eye distortion at 105°–120° competitive world FOV!
   */
  attachViewmodel(root: THREE.Object3D): void {
    root.removeFromParent();
    this.viewmodelCamera.add(root);
    this.viewmodelRoot = root;
  }

  /** Sets the dedicated viewmodel overlay FOV in degrees (clamped `50..85`, default `62`). */
  setViewmodelFov(fovDeg: number): void {
    const safe = Number.isFinite(fovDeg) ? fovDeg : 62;
    const clamped = Math.max(50, Math.min(85, safe));
    if (Math.abs(this.viewmodelCamera.fov - clamped) > 0.05) {
      this.viewmodelCamera.fov = clamped;
      this.viewmodelCamera.updateProjectionMatrix();
    }
  }

  /**
   * Registers or clears a fullscreen studio render override (used by `ArmoryBenchController`
   * to render the 360° Gun Bench directly through this `WebGPURenderer` when open!).
   */
  setArmoryRenderOverride(cb: ((renderer: WebGPURenderer) => void) | null): void {
    this.armoryRenderOverride = cb;
  }

  private syncViewmodelOverlayLights(force = false): void {
    // 1. Sync real map sun compass direction into viewmodel camera space ONLY when
    // camera orientation or world sun direction changed (0 quaternion work while holding an angle!)
    const q = this.camera.quaternion;
    const qx = q.x;
    const qy = q.y;
    const qz = q.z;
    const qw = q.w;
    let sdx = this.tmpSunDir.x;
    let sdy = this.tmpSunDir.y;
    let sdz = this.tmpSunDir.z;
    if (sdx * sdx + sdy * sdy + sdz * sdz < 1e-6) {
      sdx = 0.560568;
      sdy = 0.720731;
      sdz = 0.410416;
    }

    if (
      force ||
      this.vmLightsDirty ||
      Math.abs(qx - this.vmLastCamQx) > 1e-5 ||
      Math.abs(qy - this.vmLastCamQy) > 1e-5 ||
      Math.abs(qz - this.vmLastCamQz) > 1e-5 ||
      Math.abs(qw - this.vmLastCamQw) > 1e-5 ||
      Math.abs(sdx - this.vmLastSunDx) > 1e-5 ||
      Math.abs(sdy - this.vmLastSunDy) > 1e-5 ||
      Math.abs(sdz - this.vmLastSunDz) > 1e-5
    ) {
      if (Number.isFinite(qx) && Number.isFinite(qy) && Number.isFinite(qz) && Number.isFinite(qw)) {
        this.vmLastCamQx = qx;
        this.vmLastCamQy = qy;
        this.vmLastCamQz = qz;
        this.vmLastCamQw = qw;
        this.vmLastSunDx = sdx;
        this.vmLastSunDy = sdy;
        this.vmLastSunDz = sdz;

        this.tmpInvCamQuat.set(qx, qy, qz, qw).invert();
        this.tmpVmSunDir.set(sdx, sdy, sdz).applyQuaternion(this.tmpInvCamQuat);
        const lenSq = this.tmpVmSunDir.lengthSq();
        if (lenSq > 1e-6 && Math.abs(lenSq - 1.0) > 1e-4) {
          this.tmpVmSunDir.multiplyScalar(1 / Math.sqrt(lenSq));
        }
        this.viewmodelSunLight.position.set(
          this.tmpVmSunDir.x * 3.0,
          this.tmpVmSunDir.y * 3.0,
          this.tmpVmSunDir.z * 3.0,
        );
      }
    }

    // 2. Dirty-checked color/intensity & IBL sync (skips 10+ light property writes on 99.9% of 180-360Hz frames!)
    const sunCol = this.sunLight.color;
    const sunInt = this.sunLight.intensity;
    const hemiCol = this.hemiLight.color;
    const hemiGnd = this.hemiLight.groundColor;
    const hemiInt = this.hemiLight.intensity;
    const keyCol = this.viewmodelLight.color;
    const keyInt = this.viewmodelLight.intensity;
    const envInt = Math.max(0.75, this.scene.environmentIntensity || 1.0);

    if (
      force ||
      this.vmLightsDirty ||
      sunCol.r !== this.vmLastSunR ||
      sunCol.g !== this.vmLastSunG ||
      sunCol.b !== this.vmLastSunB ||
      sunInt !== this.vmLastSunIntensity
    ) {
      this.vmLastSunR = sunCol.r;
      this.vmLastSunG = sunCol.g;
      this.vmLastSunB = sunCol.b;
      this.vmLastSunIntensity = sunInt;
      this.viewmodelSunLight.color.copy(sunCol);
      this.viewmodelSunLight.intensity = Math.max(1.15, Math.min(2.6, sunInt * 0.85));
    }

    if (
      force ||
      this.vmLightsDirty ||
      hemiCol.r !== this.vmLastHemiR ||
      hemiCol.g !== this.vmLastHemiG ||
      hemiCol.b !== this.vmLastHemiB ||
      hemiGnd.r !== this.vmLastHemiGr ||
      hemiGnd.g !== this.vmLastHemiGg ||
      hemiGnd.b !== this.vmLastHemiGb ||
      hemiInt !== this.vmLastHemiIntensity
    ) {
      this.vmLastHemiR = hemiCol.r;
      this.vmLastHemiG = hemiCol.g;
      this.vmLastHemiB = hemiCol.b;
      this.vmLastHemiGr = hemiGnd.r;
      this.vmLastHemiGg = hemiGnd.g;
      this.vmLastHemiGb = hemiGnd.b;
      this.vmLastHemiIntensity = hemiInt;
      this.viewmodelHemiLight.color.copy(hemiCol);
      this.viewmodelHemiLight.groundColor.copy(hemiGnd);
      this.viewmodelHemiLight.intensity = Math.max(0.55, hemiInt * 0.92);
    }

    if (
      force ||
      this.vmLightsDirty ||
      keyCol.r !== this.vmLastKeyR ||
      keyCol.g !== this.vmLastKeyG ||
      keyCol.b !== this.vmLastKeyB ||
      keyInt !== this.vmLastKeyIntensity
    ) {
      this.vmLastKeyR = keyCol.r;
      this.vmLastKeyG = keyCol.g;
      this.vmLastKeyB = keyCol.b;
      this.vmLastKeyIntensity = keyInt;
      this.viewmodelKeyLight.color.copy(keyCol);
      this.viewmodelKeyLight.intensity = Math.max(0.65, Math.min(1.45, keyInt * 0.36));
    }

    if (this.viewmodelScene.environment !== this.scene.environment) {
      this.viewmodelScene.environment = this.scene.environment;
    }
    if (force || this.vmLightsDirty || envInt !== this.vmLastEnvIntensity) {
      this.vmLastEnvIntensity = envInt;
      this.viewmodelScene.environmentIntensity = envInt;
    }

    this.vmLightsDirty = false;
  }

  private createLiveHillaireSkyDome(): THREE.Mesh {
    const skyTexNode = texture(this.hillaireSky.skyViewTexture);
    const uSunDir = uniform(this.hillaireSky.sunDirection);
    const mat = new THREE.MeshBasicNodeMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
    });
    mat.colorNode = Fn(() => {
      const dir = normalize(positionLocal);
      const u = atan(dir.z, dir.x).mul(float(1 / (Math.PI * 2))).add(0.5);
      const lat = asin(clamp(dir.y, float(-0.9999), float(0.9999)));
      const v = float(0.5).add(
        float(0.5).mul(sign(lat)).mul(sqrt(max(abs(lat), float(1e-6)).mul(float(2 / Math.PI)))),
      );
      const skyRgb = skyTexNode.sample(vec2(u, v)).rgb.mul(this.uHillaireSkyGain);

      const cosSun = dot(dir, uSunDir);
      const disc = smoothstep(this.uHillaireDiscCosOuter, this.uHillaireDiscCosInner, cosSun)
        .mul(smoothstep(float(-0.02), float(0.04), dir.y))
        .mul(this.uHillaireDiscScale);
      return skyRgb.add(this.uHillaireSunTint.mul(disc));
    })();

    const dome = new THREE.Mesh(new THREE.SphereGeometry(310, 32, 20), mat);
    dome.name = 'dp3_hillaire_sky_dome';
    dome.castShadow = false;
    dome.receiveShadow = false;
    dome.frustumCulled = false;
    dome.renderOrder = -1000;
    dome.userData.dp3NoDynamicShadow = true;
    return dome;
  }

  private syncHillaireSkyDomeUniforms(mapName: string): number {
    const p = this.hillaireSky.params;
    const lower = (mapName || '').toLowerCase();
    const skyGain =
      lower.includes('blitz') || lower.includes('speedball') || lower.includes('builtin')
        ? 1.55
        : lower.includes('midnight') || lower.includes('mid2')
          ? 1.4
          : 1.15;
    this.uHillaireSunTint.value.setRGB(p.sunColor[0], p.sunColor[1], p.sunColor[2]);
    this.uHillaireDiscCosInner.value = Math.cos(p.sunAngularRadiusDeg * DEG_TO_RAD);
    this.uHillaireDiscCosOuter.value = Math.cos(p.sunAngularRadiusDeg * 2.4 * DEG_TO_RAD);
    this.uHillaireDiscScale.value = p.sunDiscRadiance * p.exposure * 1.15;
    this.uHillaireSkyGain.value = skyGain;
    return skyGain;
  }

  configureLightingForMap(map: BspMapData, skyCube: THREE.CubeTexture | null): void {
    const isNewMap = map !== this.currentMapRef || map.name !== this.currentMapName;
    this.currentMapRef = map;
    this.currentMapName = map.name;
    // Reject near-black legacy skyboxes (e.g. `pbsky3*.jpg` on `blitz`/`midnight2`) so they
    // upgrade cleanly to the live Hillaire Atmospheric Sky Dome + HDR PMREM IBL instead of solid black!
    const effectiveSkyCube = skyCube && !isNearBlackLegacySkyCube(skyCube) ? skyCube : null;
    this.currentSkyCube = effectiveSkyCube;

    const cx = ((map.bounds.mins[0] + map.bounds.maxs[0]) * 0.5) * Q2_TO_M;
    const cy = ((map.bounds.mins[2] + map.bounds.maxs[2]) * 0.5) * Q2_TO_M;
    const cz = -((map.bounds.mins[1] + map.bounds.maxs[1]) * 0.5) * Q2_TO_M;
    this.tmpCenter.set(cx, cy, cz);

    const mapSunDirThree = map.sunDir ? q2NormalToThree(map.sunDir) : null;
    const pack = resolveLookPack(map.name);

    // 1. Apply Lane D1 Look Pack 2.0 (lights, skyCube/skyDome, live surface uniforms, Neutral/AgX CDL)
    this.activeLookPack = applyLookPackToEngine({
      mapName: map.name,
      scene: this.scene,
      renderer: this.renderer,
      sunLight: this.sunLight,
      hemiLight: this.hemiLight,
      fillLight: this.fillLight,
      viewmodelLight: this.viewmodelLight,
      skyDome: this.skyDome,
      skyCube: effectiveSkyCube,
      preset: this.preset,
      arenaCenter: this.tmpCenter,
      mapSunDirThree,
    });
    this.baseExposure = Number.isFinite(this.activeLookPack.exposure)
      ? this.activeLookPack.exposure
      : LOOK_PACKS.default.exposure;
    this.syncExposure();
    applyLookPackSurfaceUniforms(this.activeLookPack, this.preset);

    // 2. Fit Wave 2 Split Static (2K) + Dynamic (1K) PCSS Shadow Bounds tightly around all 8 BSP corners
    this.tmpSunDir.subVectors(this.sunLight.position, this.tmpCenter);
    if (this.tmpSunDir.lengthSq() > 1e-6) {
      this.tmpSunDir.normalize();
    } else {
      this.tmpSunDir.set(0.56, 0.72, 0.41).normalize();
    }
    this.splitShadows.configureForMap(map, this.tmpSunDir);

    const floorY = estimateMapFloorY(map);

    if (isNewMap) {
      // 3. One-shot Hillaire Atmospheric Sky LUT bake + sky-locked Aerial Perspective FogNode
      this.hillaireSky.bakeForMap(map.name);
      const skyGain = this.syncHillaireSkyDomeUniforms(map.name);
      this.aerialFog.setFloorY(floorY);
      this.aerialFog.setSunDirection(this.tmpSunDir);
      this.aerialFog.setParams({
        ...this.hillaireSky.params.fog,
        sunTint: this.hillaireSky.params.sunColor,
        skyExposure: effectiveSkyCube ? this.hillaireSky.params.fog.skyExposure : skyGain,
      });

      // 4. Deterministic Planar Ice/Water Reflection lifecycle (disposes previous map's half-res RT cleanly!)
      this.staticShadowBaked = false;
      this.pendingReflectorEnableFrames = 0;
      this.ultraWarmGen++;
      this.ultraPrewarming = false;
      this.ultraWarmedKeys.clear();
      this.reflectiveMeshes.clear();
      this.scannedReflectiveRoots = new WeakSet<THREE.Object3D>();
      this.activeDynamicShadowMeshes.clear();
      const detectedPlane = this.planarReflections.configureForMap(map, this.scene, {
        lightDir: [this.tmpSunDir.x, this.tmpSunDir.y, this.tmpSunDir.z],
      });
      if (this.planarReflections.target) {
        this.planarReflections.target.userData.dp3NoDynamicShadow = true;
      }
      if (detectedPlane) {
        this.attachReflectiveSurfaces(this.scene);
      }

      // 5. Extract batched Volumetric Light Cones & calibrate ULTRA Froxel atmosphere
      this.volumetricBeams.configureForMap(map, this.sunLight);
      this.volumetricBeams.setPreset(this.preset);
      this.syncVolumetricConeInstances();

      // 6. Reset underwater immersion cleanly on map switch (no stale droplets carried across maps!)
      if (this.underwaterActive || this.underwaterInWater) {
        this.underwaterInWater = false;
        this.underwaterFx.setState(false, 0);
        // `update()` clamps dt <= 0.1s; step 12x0.1s (1.2s > 0.75s droplet decay) to snap strictly dry!
        for (let k = 0; k < 12 && this.underwaterFx.getState().active; k++) {
          this.underwaterFx.update(0.1, this.camera);
        }
        this.underwaterActive = false;
        this.underwaterFogApplied = false;
        this.lastUnderwaterNowMs = 0;
      } else {
        this.underwaterFx.setState(false, 0);
      }

      // 7. Extract floor-snapped 4-team flag base ground halos (kept hidden unless explicitly enabled)
      const beaconCount = this.flagBeacons.setMap(map);
      this.hasActiveFlagBeacons = beaconCount > 0;
      const showBeacons =
        this.flagBeaconsEnabled && this.hasActiveFlagBeacons && this.preset !== 'raw';
      this.flagBeacons.group.visible = showBeacons;
      this.flagBeacons.mesh.visible = showBeacons;
      this.lastBeaconNowMs = 0;
      this.intermissionState.active = false;
      this.intermissionCamera = null;

      // Refresh auto-tag scanner for the newly loaded map's scene children
      this.scannedDynamicRoots = new WeakSet<THREE.Object3D>();
      if (this.preset === 'ultra') {
        this.scanUltraSceneHooks();
      }
      this.syncDynamicShadowEnabled(true);
    } else {
      // Same map (e.g. async skyCube finish): update live uniforms WITHOUT destroying planar RenderTargets!
      const skyGain = this.syncHillaireSkyDomeUniforms(map.name);
      this.aerialFog.setFloorY(floorY);
      this.aerialFog.setSunDirection(this.tmpSunDir);
      this.aerialFog.setParams({
        skyExposure: effectiveSkyCube ? this.hillaireSky.params.fog.skyExposure : skyGain,
      });
      if (this.planarReflections.plane?.kind === 'water' && this.planarReflections.material) {
        updateWaterMaterial(this.planarReflections.material, {
          lightDir: [this.tmpSunDir.x, this.tmpSunDir.y, this.tmpSunDir.z],
          lightColor: this.sunLight.color,
        });
      }
    }

    // Preserve rich retail DP3 skyCube when loaded; otherwise display the seamless live
    // Hillaire Atmospheric Sky Dome + baked HDR PMREM IBL (guarantees `blitz` NEVER renders black!)
    if (!effectiveSkyCube) {
      this.scene.background = null;
      this.skyDome.visible = false;
      this.hillaireSkyDome.visible = true;
      this.hillaireSkyDome.position.copy(this.camera.position);
      if (this.rendererReady) {
        try {
          this.scene.environment = this.hillaireSky.buildPmremEnvironment(this.renderer);
          this.scene.environmentIntensity = pack.skyCubeEnvIntensity;
        } catch (err) {
          console.warn('[DP3 PMREM environment fallback]', err);
        }
      }
    } else {
      this.skyDome.visible = false;
      this.hillaireSkyDome.visible = false;
    }

    this.syncFogForPreset();
    this.syncReflectivePreset();
    this.vmLightsDirty = true;
    this.syncViewmodelOverlayLights(true);
    this.bakeStaticShadows();
  }

  /**
   * Additive Wave 6 helper applying an opt-in Time-of-Day Atmosphere Pack override
   * (`default | noon | dusk | night`) across existing lights, fog, sky uniforms, and
   * color-grade uniforms with ZERO shader or pipeline recompiles!
   */
  applyAtmospherePack(
    controller: AtmosphereController,
    preset: AtmospherePresetId,
  ): void {
    controller.setAtmosphere(preset);
    const activeFog =
      this.scene.fog instanceof THREE.FogExp2 || this.scene.fog instanceof THREE.Fog
        ? this.scene.fog
        : this.esportsFog;
    const applied = controller.applyToScene(
      this.scene,
      this.atmosphereLightsBag,
      activeFog,
      this.atmosphereSkyBag,
      this.activeLookPack,
      this.preset,
      this.atmosphereOptionsBag,
    );
    this.baseExposure =
      applied && Number.isFinite(applied.exposure)
        ? applied.exposure
        : this.activeLookPack.exposure;
    this.syncExposure();
    this.vmLightsDirty = true;
    this.syncViewmodelOverlayLights(true);
  }

  /**
   * Throttled ULTRA-only discovery of newly added opaque dynamic shadow casters (flags, players, grenades)
   * and tagged reflective BSP meshes. NEVER runs in 180Hz ESPORTS or 360Hz RAW!
   */
  private scanUltraSceneHooks(): void {
    const children = this.scene.children;
    const hasActivePlane = this.planarReflections.plane !== null;

    // Prune detached dynamic casters (walks full parent chain so child meshes of removed rig
    // Groups never leak across long matches, keeping empty arenas at 0 dynamic shadow cost!)
    for (const mesh of this.activeDynamicShadowMeshes) {
      if (!this.isAttachedToScene(mesh)) {
        this.activeDynamicShadowMeshes.delete(mesh);
      }
    }

    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      if (!child.visible) continue;

      if (hasActivePlane && !this.scannedReflectiveRoots.has(child)) {
        this.scannedReflectiveRoots.add(child);
        if (
          child !== this.camera &&
          child !== this.skyDome &&
          child !== this.hillaireSkyDome &&
          child !== this.volumetricBeams.coneMesh &&
          child !== this.flagBeacons.group &&
          child !== this.worldEntities?.group &&
          !(child as THREE.Light).isLight
        ) {
          this.attachReflectiveSurfaces(child);
        }
      }

      if (this.scannedDynamicRoots.has(child)) continue;
      this.scannedDynamicRoots.add(child);

      // Skip lights, camera/fpRig, skyDomes, and static BSP architecture (`map_*`)
      if (
        child === this.camera ||
        child === this.skyDome ||
        child === this.hillaireSkyDome ||
        child === this.planarReflections.target ||
        (child as THREE.Light).isLight ||
        child.name.startsWith('map_') ||
        child.userData?.dp3StaticBsp === true
      ) {
        continue;
      }

      // Exclude non-architectural dynamic/VFX/actor subtrees (per-bot SkinnedMesh clearcoat shaders,
      // paintball splats, decals, tracers, pickups) from the blurred planar ice/water reflection pass
      // so ReflectorNode reflects crisp static BSP + sky WITHOUT compiling 2x duplicate DXC pipelines!
      child.userData.dp3NoReflection = true;

      if (
        child === this.volumetricBeams.coneMesh ||
        child === this.flagBeacons.group ||
        child === this.worldEntities?.group ||
        child.userData?.dp3NoDynamicShadow === true
      ) {
        continue;
      }

      // Tag ONLY opaque solid shadow-casting actors onto DYNAMIC_SHADOW_LAYER (never FP/VFX/instanced/rings!)
      child.traverse((obj) => {
        if (!this.isEligibleDynamicShadowMesh(obj, true)) return;
        obj.layers.enable(DYNAMIC_SHADOW_LAYER);
        obj.userData.dp3DynamicShadowActor = true;
        this.activeDynamicShadowMeshes.add(obj);
      });
    }

    this.syncDynamicShadowEnabled();
  }

  getDrawCalls(): number {
    return this.lastFrameDrawCalls;
  }

  getTriangles(): number {
    return Math.round(this.renderer.info?.render?.triangles ?? 0);
  }

  /**
   * Returns true while `compileSceneShaders()` (`renderer.compileAsync`) has unresolved
   * WebGPU `GPURenderPipeline` promises in flight. `render()` early-returns cleanly during
   * this window so live `switch_map` never hits `setPipeline(undefined)`!
   */
  isCompilingScene(): boolean {
    return this.compilingSceneDepth > 0;
  }

  /**
   * 100% synchronous frame render inside `requestAnimationFrame` (required by CaptureStudio & 180Hz pacing!).
   * - `ESPORTS` & `RAW`: zero scene traversal, zero dynamic shadow pass, zero reflection pass, zero post!
   * - `ULTRA` / `ULTRA+GTAO`: throttled actor scan + dynamic shadows + reflections + Bloom/GTAO/froxels.
   */
  render(): void {
    // Hard P0 WebGPU guard: never call synchronous `renderer.render` / `postProcessing.render` /
    // shadow or reflection passes while `compileSceneShaders()` (`compileAsync`) is still resolving
    // `GPURenderPipeline` handles (prevents `setPipeline(undefined)` freeze on live `switch_map`!).
    if (this.compilingSceneDepth > 0) {
      return;
    }

    // Fullscreen Gun Bench / Armory studio override bypasses world passes cleanly
    if (this.armoryRenderOverride) {
      this.armoryRenderOverride(this.renderer);
      this.lastFrameDrawCalls = this.renderer.info?.render?.drawCalls ?? 0;
      return;
    }

    if (this.intermissionCamera?.active) {
      this.camera.position.copy(this.intermissionCamera.positionThree);
      this.camera.quaternion.copy(this.intermissionCamera.quaternion);
    }

    if (this.skyDome.visible) {
      this.skyDome.position.copy(this.camera.position);
    }
    if (this.hillaireSkyDome.visible) {
      this.hillaireSkyDome.position.copy(this.camera.position);
    }

    // Lazily read monotonic clock AT MOST ONCE per frame only when an active timed subsystem needs it
    let frameNowMs = -1;

    // Strictly 0.00ms dry fast-path: single boolean skip when not submerged & exit droplets finished!
    if (this.underwaterActive) {
      frameNowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const dtSec =
        this.lastUnderwaterNowMs > 0
          ? Math.max(0, Math.min(0.1, (frameNowMs - this.lastUnderwaterNowMs) * 0.001))
          : 1 / 120;
      this.lastUnderwaterNowMs = frameNowMs;
      this.underwaterFx.update(dtSec, this.camera);

      const uwFog = this.underwaterFx.getUnderwaterFogParams();
      if (uwFog.active) {
        const fogScene = this.scene as SceneWithFogNode;
        fogScene.fogNode = null;
        this.underwaterFog.color.copy(uwFog.color);
        this.underwaterFog.density = uwFog.density;
        this.scene.fog = this.underwaterFog;
        this.underwaterFogApplied = true;
      } else if (this.underwaterFogApplied) {
        this.underwaterFogApplied = false;
        this.syncFogForPreset();
      }

      if (!this.underwaterFx.getState().active) {
        this.underwaterActive = false;
        this.lastUnderwaterNowMs = 0;
        if (this.underwaterFogApplied) {
          this.underwaterFogApplied = false;
          this.syncFogForPreset();
        }
      }
    }

    // Advance flag base beacon pulse/shimmer clock ONLY when explicitly enabled in ESPORTS/ULTRA (default OFF -> 0.00ms!)
    if (this.flagBeaconsEnabled && this.hasActiveFlagBeacons && this.preset !== 'raw') {
      if (frameNowMs < 0) {
        frameNowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
      }
      const dtSec =
        this.lastBeaconNowMs > 0
          ? Math.max(0, Math.min(0.1, (frameNowMs - this.lastBeaconNowMs) * 0.001))
          : 1 / 120;
      this.lastBeaconNowMs = frameNowMs;
      this.flagBeacons.update(dtSec);
    }

    // Advance shatter shard physics ONLY while shards are alive (single boolean check -> 0.00ms idle!)
    if (this.worldEntities?.hasActiveShards()) {
      if (frameNowMs < 0) {
        frameNowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
      }
      const dtSec =
        this.lastWorldEntNowMs > 0
          ? Math.max(0, Math.min(0.05, (frameNowMs - this.lastWorldEntNowMs) * 0.001))
          : 1 / 120;
      this.lastWorldEntNowMs = frameNowMs;
      this.worldEntities.update(dtSec);
    } else if (this.lastWorldEntNowMs !== 0) {
      this.lastWorldEntNowMs = 0;
    }

    let handsComposited = false;
    if (this.preset === 'ultra' && !this.ultraPrewarming) {
      if ((this.ultraScanFrame++ & 15) === 0) {
        this.scanUltraSceneHooks();
      }
      if (this.pendingReflectorEnableFrames > 0) {
        this.pendingReflectorEnableFrames--;
        if (this.pendingReflectorEnableFrames === 0) {
          this.scanUltraSceneHooks();
          this.syncReflectivePreset(false);
        }
      }

      // Update 32m texel-snapped real-time actor shadow bubble around player camera
      if (this.renderer.shadowMap.enabled && this.activeDynamicShadowMeshes.size > 0) {
        this.splitShadows.update(this.camera);
      }

      // Dispatch synchronous WebGPU Compute Froxel Sun Shafts right before ULTRA+GTAO PostProcessing
      if (
        this.gtaoEnabled &&
        this.postProcessing !== null &&
        this.cachedGtaoUsesFroxels &&
        this.rendererReady &&
        !this.isWebGL2Backend() &&
        this.computeFroxelsHealthy
      ) {
        try {
          const staticDepth = this.splitShadows.getStaticShadowTexture();
          this.volumetricBeams.update(this.camera, this.sunLight, staticDepth);
          this.volumetricBeams.dispatchCompute(this.renderer);
        } catch (err) {
          console.warn('[DP3 Volumetric Froxels disabled on fallback]', err);
          this.computeFroxelsHealthy = false;
          this.cachedGtaoPP = null;
          this.postProcessing = this.getOrBuildUltraPost(true);
        }
      }

      if (this.postProcessing) {
        handsComposited = true;
        if (this.viewmodelRoot?.visible) this.syncViewmodelOverlayLights();
        // The world has its own sky. Clear the otherwise empty hands pass
        // transparently, including the first frame after hiding the marker.
        const alpha = this.renderer.getClearAlpha();
        this.renderer.setClearAlpha(0);
        try {
          this.postProcessing.render();
        } finally {
          this.renderer.setClearAlpha(alpha);
        }
      } else {
        this.renderer.render(this.scene, this.camera);
      }
    } else {
      // 180Hz ESPORTS & 360Hz RAW ultra-lean direct render path
      this.renderer.render(this.scene, this.camera);
    }

    let drawCalls = this.renderer.info?.render?.drawCalls ?? 0;

    // 62° No-Clip Viewmodel Overlay Pass (depth-clear only; zero wall clipping at any world FOV!)
    if (!handsComposited && this.viewmodelRoot?.visible) {
      this.syncViewmodelOverlayLights();
      const prevAutoClear = this.renderer.autoClear;
      this.renderer.autoClear = false;
      this.renderer.clearDepth();
      this.renderer.render(this.viewmodelScene, this.viewmodelCamera);
      this.renderer.autoClear = prevAutoClear;
      const afterVm = this.renderer.info?.render?.drawCalls ?? 0;
      drawCalls = afterVm >= drawCalls ? afterVm : drawCalls + afterVm;
    }

    this.lastFrameDrawCalls = drawCalls;
  }

  /**
   * Compiles all active WebGPU/WebGL2 material & lighting pipelines ahead of first visible frame.
   * Increments the re-entrant `compilingSceneDepth` guard for the entire async compile lifetime so
   * concurrent `frameLoop` -> `render()` ticks early-return instead of racing unresolved pipelines.
   * Gracefully skips if the active backend lacks `compileAsync` or throws on an unsupported pass.
   */
  async compileSceneShaders(): Promise<boolean> {
    if (!this.rendererReady) return false;
    const rendererWithCompile = this.renderer as unknown as {
      compileAsync?: (scene: THREE.Scene, camera: THREE.Camera) => Promise<void>;
    };
    if (typeof rendererWithCompile.compileAsync !== 'function') return false;
    this.compilingSceneDepth++;
    try {
      await rendererWithCompile.compileAsync(this.scene, this.camera);
      if (this.viewmodelRoot) {
        this.syncViewmodelOverlayLights();
        await rendererWithCompile.compileAsync(this.viewmodelScene, this.viewmodelCamera);
      }
      return true;
    } catch (err) {
      console.warn('[DP3 Warmup compileAsync skipped]', err);
      return false;
    } finally {
      this.compilingSceneDepth = Math.max(0, this.compilingSceneDepth - 1);
    }
  }

  /**
   * Renders one hidden warmup frame behind the loading curtain so GPU textures upload and
   * render pipelines finish binding before the player sees Frame #1.
   */
  renderWarmupFrame(): void {
    if (!this.rendererReady || this.compilingSceneDepth > 0) return;
    this.render();
  }

  private onResize(): void {
    if (typeof window === 'undefined' || window.innerWidth <= 0 || window.innerHeight <= 0) {
      return;
    }
    const aspect = window.innerWidth / window.innerHeight;
    this.camera.aspect = aspect;
    this.camera.updateProjectionMatrix();
    this.viewmodelCamera.aspect = aspect;
    this.viewmodelCamera.updateProjectionMatrix();
    this.renderer.setPixelRatio(this.computeEffectivePixelRatio());
    this.renderer.setSize(window.innerWidth, window.innerHeight, false);
  }
}

export { tagDynamicShadowCasterTree as tagDynamicShadowCaster };
