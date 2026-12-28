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
import { BspMapData } from '@dp3/bsp';
import { Q2_TO_M, q2NormalToThree } from './bspMesh.js';
import { setWorldShaderQuality } from './worldMaterials.js';
import {
  GLOBAL_COLOR_GRADE_UNIFORMS,
  applyToneMappingForPreset,
  attachUltraColorGradeToPostProcessing,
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

export type QualityPreset = 'esports' | 'ultra' | 'raw';
export type { FlagBaseState, FlagBeaconStats, UnderwaterState, UnderwaterSwayOffsets };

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
  readonly renderer: WebGPURenderer;
  readonly sunLight: THREE.DirectionalLight;
  readonly hemiLight: THREE.HemisphereLight;
  readonly fillLight: THREE.DirectionalLight;
  readonly viewmodelLight: THREE.PointLight;

  backendLabel: 'WebGPU' | 'WebGL2' = 'WebGPU';
  // Default to ultra-crisp 180Hz+ ESPORTS WebGPU (Neutral tone mapping, direct MSAA, 0 post latency!)
  preset: QualityPreset = 'esports';
  gtaoEnabled = false;

  private postProcessing: PostProcessing | null = null;
  private cachedBloomPP: PostProcessing | null = null;
  private cachedGtaoPP: PostProcessing | null = null;
  private cachedGtaoUsesFroxels = false;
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

  // Lane D1, Wave 2 & Round 6 Lane K/M subsystems
  private activeLookPack: MapLookPack = LOOK_PACKS.default;
  private readonly splitShadows: SplitActorShadowSystem;
  private readonly planarReflections: PlanarIceWaterSystem;
  private readonly hillaireSky: HillaireSkySystem;
  private readonly aerialFog: AerialFogController;
  private readonly volumetricBeams: VolumetricBeamSystem;
  private readonly underwaterFx: UnderwaterFxSystem;
  private readonly flagBeacons: FlagBaseBeaconSystem;
  private computeFroxelsHealthy = true;
  private underwaterActive = false;
  private underwaterInWater = false;
  private underwaterFogApplied = false;
  private lastUnderwaterNowMs = 0;
  private hasActiveFlagBeacons = false;
  private lastBeaconNowMs = 0;

  // Map identity & zero-alloc hot-loop trackers
  private currentMapRef: BspMapData | null = null;
  private currentMapName = '';
  private currentSkyCube: THREE.CubeTexture | null = null;
  private scannedDynamicRoots = new WeakSet<THREE.Object3D>();
  private scannedReflectiveRoots = new WeakSet<THREE.Object3D>();
  private readonly reflectiveMeshes = new Map<THREE.Mesh, THREE.Material | THREE.Material[]>();
  private readonly activeDynamicShadowMeshes = new Set<THREE.Object3D>();
  private ultraScanFrame = 0;

  // Preallocated scratch objects (zero per-frame heap allocations at 180-360Hz!)
  private readonly tmpCenter = new THREE.Vector3();
  private readonly tmpSunDir = new THREE.Vector3();
  private readonly tmpZeroMat = new THREE.Matrix4().makeScale(0, 0, 0);

  constructor(canvas: HTMLCanvasElement) {
    this.camera = new THREE.PerspectiveCamera(98, window.innerWidth / window.innerHeight, 0.06, 440);
    this.camera.userData.dp3NoDynamicShadow = true;
    this.camera.userData.dp3NoReflection = true;
    this.scene.add(this.camera);

    // Subtle camera-local studio key light: gives first-person markers crisp metallic highlights
    // even under dark night skies (`pbcup`, `midnight2`) with zero impact beyond 1.55m & zero shadow cost!
    this.viewmodelLight = new THREE.PointLight(0xe4f1ff, 2.4, 1.55, 2.0);
    this.viewmodelLight.position.set(0.32, 0.28, -0.1);
    this.viewmodelLight.castShadow = false;
    this.camera.add(this.viewmodelLight);

    this.renderer = new WebGPURenderer({
      canvas,
      antialias: true,
      powerPreference: 'high-performance',
    });
    this.renderer.setClearColor(LOOK_PACKS.default.clearColor, 1);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.25));
    this.renderer.setSize(window.innerWidth, window.innerHeight, false);
    applyToneMappingForPreset(
      this.renderer,
      this.preset,
      LOOK_PACKS.default.exposure,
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
    // Strictly gated so ESPORTS uses 1-tap static shadows (0 dynamic pass) & RAW uses 0 shadow taps!
    this.splitShadows = new SplitActorShadowSystem(this.scene, this.sunLight, {
      bubbleRadiusM: DEFAULT_DYNAMIC_BUBBLE_RADIUS_M,
      staticMapSize: STATIC_SHADOW_MAP_SIZE,
      dynamicMapSize: DYNAMIC_SHADOW_MAP_SIZE,
      enablePcss: true,
      pcssPreset: 'esports',
    });
    this.splitShadows.dynamicCaster.userData.dp3NoDynamicShadow = true;
    this.splitShadows.dynamicCaster.target.userData.dp3NoDynamicShadow = true;
    this.splitShadows.setPreset(this.preset);
    this.splitShadows.setDynamicEnabled(false);

    // Wave 2: Shared Half-Res Planar Ice / Water Reflections (strictly ULTRA / ULTRA+GTAO; 0.00ms in ESPORTS/RAW!)
    this.planarReflections = new PlanarIceWaterSystem({
      resolution: 0.5,
      generateMipmaps: true,
      bounces: false,
      depth: true,
      autoLoadWaterNormals: true,
      enableScreenSpaceRefraction: false,
    });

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

    // Round 6 Lane M: Single-draw-call 4-Team Flag Base Ground Halos (0.00ms when 0 bases)
    this.flagBeacons = new FlagBaseBeaconSystem({ preset: this.preset });
    this.scene.add(this.flagBeacons.group);

    applyLookPackSurfaceUniforms(this.activeLookPack, this.preset);
    updateColorGradeUniforms(
      this.activeLookPack.cdl,
      this.activeLookPack.exposure,
      GLOBAL_COLOR_GRADE_UNIFORMS,
    );

    window.addEventListener('resize', () => this.onResize());
  }

  async init(): Promise<'WebGPU' | 'WebGL2'> {
    try {
      await this.renderer.init();
      this.rendererReady = true;
      const backend = this.renderer.backend as
        | { isWebGPUBackend?: boolean; device?: GPUDevice }
        | undefined;
      this.backendLabel = backend?.isWebGPUBackend ? 'WebGPU' : 'WebGL2';

      // Surface any WebGPU validation error immediately instead of silent black frames!
      if (backend?.device && typeof backend.device.addEventListener === 'function') {
        backend.device.addEventListener('uncapturederror', (ev: Event) => {
          const gpuErr = (ev as unknown as { error?: { message?: string } }).error;
          console.error('[DP3 WebGPU uncapturederror]', gpuErr?.message ?? ev);
        });
      }
    } catch (err) {
      console.warn('[DP3 WebGPU init fallback]', err);
      this.backendLabel = 'WebGL2';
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

  /**
   * Syncs live CTF base/flag states (`home`, `carried`, `dropped`, `isScoreTarget`) into
   * the single-draw-call 4-team flag base ground halos (dirty-tracked, 0 GPU uploads when unchanged).
   */
  syncFlagBaseStates(states: readonly FlagBaseState[] | null | undefined): void {
    this.flagBeacons.syncBaseStates(states);
  }

  getFlagBeaconStats(): FlagBeaconStats {
    return this.flagBeacons.getStats();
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
      this.splitShadows.setDynamicEnabled(
        this.preset === 'ultra' && this.activeDynamicShadowMeshes.size > 0,
      );
      this.scannedDynamicRoots.add(obj);
      return;
    }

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
    this.splitShadows.setDynamicEnabled(
      this.preset === 'ultra' && this.activeDynamicShadowMeshes.size > 0,
    );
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
        mesh === this.flagBeacons.mesh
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
      // Advance flag base beacon pulse/shimmer clock in ESPORTS/ULTRA (1 float uniform write; 0 in RAW or when 0 beacons!)
    if (this.hasActiveFlagBeacons && this.preset !== 'raw') {
      const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const dtSec =
        this.lastBeaconNowMs > 0
          ? Math.max(0, Math.min(0.1, (nowMs - this.lastBeaconNowMs) * 0.001))
          : 1 / 120;
      this.lastBeaconNowMs = nowMs;
      this.flagBeacons.update(dtSec);
    }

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

  private syncReflectivePreset(): void {
    // Gate ReflectorNode 2nd-scene render pass strictly to ULTRA / ULTRA+GTAO (0 draw calls in ESPORTS/RAW!)
    const enablePlanar = this.preset === 'ultra' && this.planarReflections.plane !== null;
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
      this.backendLabel === 'WebGPU' &&
      this.computeFroxelsHealthy &&
      this.volumetricBeams.integratedTexture !== null;

    if (withGtao && this.cachedGtaoPP && this.cachedGtaoUsesFroxels === canUseComputeFroxels) {
      return this.cachedGtaoPP;
    }
    if (!withGtao && this.cachedBloomPP) return this.cachedBloomPP;

    try {
      const pp = new PostProcessing(this.renderer);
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
          litHdr.add(bloomPass),
          GLOBAL_COLOR_GRADE_UNIFORMS,
        );
        this.cachedGtaoPP = pp;
        this.cachedGtaoUsesFroxels = canUseComputeFroxels;
      } else {
        const scenePass = pass(this.scene, this.camera);
        const sceneColor = scenePass.getTextureNode('output');
        const bloomPass = bloom(sceneColor, 0.18, 0.3, 0.92);
        // Fused AgX-Punchy + ASC CDL + chroma-protected vibrance + sRGB OETF (0 extra RTs!)
        attachUltraColorGradeToPostProcessing(
          pp,
          sceneColor.add(bloomPass),
          GLOBAL_COLOR_GRADE_UNIFORMS,
        );
        this.cachedBloomPP = pp;
      }
      return pp;
    } catch (err) {
      console.warn('[DP3 PostProcessing fallback]', err);
      return null;
    }
  }

  rebuildPostProcessing(): void {
    this.postProcessing = null;
    setWorldShaderQuality(this.preset);
    setLookPackShaderQuality(this.preset);
    applyToneMappingForPreset(
      this.renderer,
      this.preset,
      this.activeLookPack.exposure,
      GLOBAL_COLOR_GRADE_UNIFORMS,
    );
    updateColorGradeUniforms(
      this.activeLookPack.cdl,
      this.activeLookPack.exposure,
      GLOBAL_COLOR_GRADE_UNIFORMS,
    );

    this.splitShadows.setPreset(this.preset);
    this.volumetricBeams.setPreset(this.preset);
    this.underwaterFx.setPreset(this.preset);
    this.flagBeacons.setPreset(this.preset);
    this.syncVolumetricConeInstances();
    this.syncFogForPreset();

    // Advance flag base beacon pulse/shimmer clock in ESPORTS/ULTRA (1 float uniform write; 0 in RAW or when 0 beacons!)
    if (this.hasActiveFlagBeacons && this.preset !== 'raw') {
      const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const dtSec =
        this.lastBeaconNowMs > 0
          ? Math.max(0, Math.min(0.1, (nowMs - this.lastBeaconNowMs) * 0.001))
          : 1 / 120;
      this.lastBeaconNowMs = nowMs;
      this.flagBeacons.update(dtSec);
    }

    if (this.preset === 'ultra') {
      this.scanUltraSceneHooks();
    }
    this.splitShadows.setDynamicEnabled(
      this.preset === 'ultra' && this.activeDynamicShadowMeshes.size > 0,
    );
    this.syncReflectivePreset();

    if (this.preset === 'raw') {
      // 360Hz RAW competitive mode: pixelRatio 1.0, zero shadow sampling, zero fog/reflections/post
      this.renderer.setPixelRatio(1);
      this.renderer.shadowMap.enabled = false;
      return;
    }

    this.renderer.shadowMap.enabled = true;
    this.sunLight.castShadow = true;

    if (this.preset === 'esports') {
      // 180Hz+ ESPORTS WebGPU: Neutral PBR, direct MSAA, static-baked 2K 1-tap shadows, 0 extra passes!
      this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.25));
      this.bakeStaticShadows();
      return;
    }

    // ULTRA WebGPU SoTA: 1.5x DPR + fused AgX-Punchy CDL + TSL Bloom + optional half-res GTAO & froxels!
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
    this.bakeStaticShadows();
    this.postProcessing = this.getOrBuildUltraPost(this.gtaoEnabled);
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

  setFov(fovDeg: number): void {
    const clamped = Math.max(75, Math.min(120, fovDeg));
    if (Math.abs(this.camera.fov - clamped) > 0.05) {
      this.camera.fov = clamped;
      this.camera.updateProjectionMatrix();
    }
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

      // 7. Extract floor-snapped 4-team flag base ground halos (single InstancedBufferGeometry draw call!)
      const beaconCount = this.flagBeacons.setMap(map);
      this.hasActiveFlagBeacons = beaconCount > 0;
      this.lastBeaconNowMs = 0;

      // Refresh auto-tag scanner for the newly loaded map's scene children
      this.scannedDynamicRoots = new WeakSet<THREE.Object3D>();
      // Advance flag base beacon pulse/shimmer clock in ESPORTS/ULTRA (1 float uniform write; 0 in RAW or when 0 beacons!)
    if (this.hasActiveFlagBeacons && this.preset !== 'raw') {
      const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const dtSec =
        this.lastBeaconNowMs > 0
          ? Math.max(0, Math.min(0.1, (nowMs - this.lastBeaconNowMs) * 0.001))
          : 1 / 120;
      this.lastBeaconNowMs = nowMs;
      this.flagBeacons.update(dtSec);
    }

    if (this.preset === 'ultra') {
        this.scanUltraSceneHooks();
      }
      this.splitShadows.setDynamicEnabled(
        this.preset === 'ultra' && this.activeDynamicShadowMeshes.size > 0,
      );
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
      if (this.rendererReady) {
        this.scene.environment = this.hillaireSky.buildPmremEnvironment(this.renderer);
        this.scene.environmentIntensity = pack.skyCubeEnvIntensity;
      }
    } else {
      this.skyDome.visible = false;
      this.hillaireSkyDome.visible = false;
    }

    this.syncFogForPreset();
    this.syncReflectivePreset();
    this.bakeStaticShadows();
  }

  /**
   * Throttled ULTRA-only discovery of newly added opaque dynamic shadow casters (flags, players, grenades)
   * and tagged reflective BSP meshes. NEVER runs in 180Hz ESPORTS or 360Hz RAW!
   */
  private scanUltraSceneHooks(): void {
    const children = this.scene.children;
    const hasActivePlane = this.planarReflections.plane !== null;

    // Prune detached dynamic casters so empty scenes bypass the 1024² dynamic shadow pass completely
    for (const mesh of this.activeDynamicShadowMeshes) {
      if (!mesh.parent) {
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
          !(child as THREE.Light).isLight
        ) {
          this.attachReflectiveSurfaces(child);
        }
      }

      if (this.scannedDynamicRoots.has(child)) continue;
      this.scannedDynamicRoots.add(child);

      // Skip lights, camera/fpRig, skyDomes, static BSP groups (`map_*`), and excluded roots
      if (
        child === this.camera ||
        child === this.skyDome ||
        child === this.hillaireSkyDome ||
        child === this.volumetricBeams.coneMesh ||
        child === this.flagBeacons.group ||
        child === this.planarReflections.target ||
        (child as THREE.Light).isLight ||
        child.name.startsWith('map_') ||
        child.userData?.dp3StaticBsp === true ||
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

    this.splitShadows.setDynamicEnabled(
      this.preset === 'ultra' && this.activeDynamicShadowMeshes.size > 0,
    );
  }

  getDrawCalls(): number {
    return this.lastFrameDrawCalls;
  }

  getTriangles(): number {
    return Math.round(this.renderer.info?.render?.triangles ?? 0);
  }

  /**
   * 100% synchronous frame render inside `requestAnimationFrame` (required by CaptureStudio & 180Hz pacing!).
   * - `ESPORTS` & `RAW`: zero scene traversal, zero dynamic shadow pass, zero reflection pass, zero post!
   * - `ULTRA` / `ULTRA+GTAO`: throttled actor scan + dynamic shadows + reflections + Bloom/GTAO/froxels.
   */
  render(): void {
    this.skyDome.position.copy(this.camera.position);
    this.hillaireSkyDome.position.copy(this.camera.position);

    // Strictly 0.00ms dry fast-path: single boolean skip when not submerged & exit droplets finished!
    if (this.underwaterActive) {
      const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const dtSec =
        this.lastUnderwaterNowMs > 0
          ? Math.max(0, Math.min(0.1, (nowMs - this.lastUnderwaterNowMs) * 0.001))
          : 1 / 120;
      this.lastUnderwaterNowMs = nowMs;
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

    // Advance flag base beacon pulse/shimmer clock in ESPORTS/ULTRA (1 float uniform write; 0 in RAW or when 0 beacons!)
    if (this.hasActiveFlagBeacons && this.preset !== 'raw') {
      const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const dtSec =
        this.lastBeaconNowMs > 0
          ? Math.max(0, Math.min(0.1, (nowMs - this.lastBeaconNowMs) * 0.001))
          : 1 / 120;
      this.lastBeaconNowMs = nowMs;
      this.flagBeacons.update(dtSec);
    }

    if (this.preset === 'ultra') {
      if ((this.ultraScanFrame++ & 15) === 0) {
        this.scanUltraSceneHooks();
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
        this.backendLabel === 'WebGPU' &&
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
        this.postProcessing.render();
      } else {
        this.renderer.render(this.scene, this.camera);
      }
    } else {
      // 180Hz ESPORTS & 360Hz RAW ultra-lean direct render path
      this.renderer.render(this.scene, this.camera);
    }

    this.lastFrameDrawCalls = this.renderer.info?.render?.drawCalls ?? 0;
  }

  private onResize(): void {
    this.camera.aspect = window.innerWidth / window.innerHeight;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(window.innerWidth, window.innerHeight, false);
  }
}

export { tagDynamicShadowCasterTree as tagDynamicShadowCaster };
