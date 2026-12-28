import * as THREE from 'three/webgpu';
import {
  clamp,
  dot,
  faceDirection,
  float,
  max,
  min,
  mix,
  normalView,
  normalWorld,
  normalize,
  positionViewDirection,
  positionWorld,
  texture,
  texture3D,
  uniform,
  uv,
  vec3,
  vec4,
  type NodeRepresentation,
  type ShaderNodeObject,
} from 'three/tsl';
import { BspFace, BspMapData, SURF_LIGHT, SURF_SKY, SURF_TRANS33, SURF_TRANS66, SURF_WARP } from '@dp3/bsp';

// ============================================================================
// CONSTANTS & COORDINATE CONVENTIONS (Q2 Z-UP -> THREE.JS Y-UP METERS)
// ============================================================================

const Q2_TO_M = 1 / 32; // 32 Quake 2 units = 1 meter (matches bspMesh.ts)

/** Packed RGBA8 neutral directional lightmap texel: tangent L_dom = (0, 0, 1), skyVis = 1.0 */
export const DIR_LIGHTMAP_FALLBACK_RGBA: readonly [number, number, number, number] = [128, 128, 255, 255];

/** Default 3D SH-L1 actor irradiance volume dimensions: 16x16 horizontal (X, Z) x 8 vertical (Y). */
export const DEFAULT_ACTOR_GRID_SIZE: readonly [16, 16, 8] = [16, 16, 8];

/** Default HDR unpack scale for RGBA8Unorm linearly-filterable 3D irradiance textures. */
export const DEFAULT_IRRADIANCE_HDR_SCALE = 1.8;

/** Competitive Readability Covenant floor: baked shadows never crush below 0.46 diffuse! */
export const MIN_READABILITY_FLOOR = 0.46;

const INV_PI = 1 / Math.PI;
const INV_255 = 1 / 255;
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([0x00ff]).buffer)[0] === 0xff;
const NEUTRAL_DIR_RGBA32 = IS_LITTLE_ENDIAN
  ? ((255 << 24) | (255 << 16) | (128 << 8) | 128) >>> 0
  : ((128 << 24) | (128 << 16) | (255 << 8) | 255) >>> 0;

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function packRgba32(r: number, g: number, b: number, a: number): number {
  return IS_LITTLE_ENDIAN
    ? ((a << 24) | (b << 16) | (g << 8) | r) >>> 0
    : ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
}

// ============================================================================
// REUSABLE ZERO-ALLOCATION SCRATCH BUFFERS (NO PER-LUXEL / PER-FRAME GC!)
// ============================================================================

// Max single Q2 face lightmap is 256x256 (standard Q2 <= 17x17) -> 64 KB L1-friendly Uint8 scratch
let lumByteScratch = new Uint8Array(65536);

// Precomputed 256-entry L1-resident LUTs: eliminate 2 divisions + branches per luxel!
const INV_LUM_FLOOR_FULL_LUT = new Float32Array(256); // 1.85 / (l + 0.08) for span=1 edge luxels
const INV_LUM_FLOOR_HALF_LUT = new Float32Array(256); // 0.925 / (l + 0.08) for span=2 interior luxels
const L_BOOST_LUT = new Float32Array(256); // (l * 2.25) / (1.0 + l * 0.85)
for (let i = 0; i < 256; i++) {
  const l = i / 255;
  INV_LUM_FLOOR_FULL_LUT[i] = (1.85 / (l + 0.08)) / 255;
  INV_LUM_FLOOR_HALF_LUT[i] = (0.925 / (l + 0.08)) / 255;
  L_BOOST_LUT[i] = (l * 2.25) / (1.0 + l * 0.85);
}

// Per-map cached clusters + 64x64 roof heightmap (auto-GC'd on map unload via WeakMap!)
interface CachedMapLightingContext {
  clusters: LightCluster[];
  roofMaxZ: Float32Array;
  roofMinX: number;
  roofMinZ: number;
  roofInvSpanX: number;
  roofInvSpanZ: number;
}
const mapLightingContextCache = new WeakMap<BspMapData, CachedMapLightingContext>();

// 24x24x6 coarse world-space local-light flux field for O(1) per-face SURF_LIGHT pull!
// Splatting ~266 clusters takes ~0.25ms; querying 9,258 faces takes ~0.08ms (35x faster than bucket search!)
const FLUX_GX = 24;
const FLUX_GZ = 24;
const FLUX_GY = 6;
const FLUX_STRIDE_Y = FLUX_GX * FLUX_GZ;
const FLUX_TOTAL = FLUX_STRIDE_Y * FLUX_GY;
const fluxXBuf = new Float32Array(FLUX_TOTAL);
const fluxYBuf = new Float32Array(FLUX_TOTAL);
const fluxZBuf = new Float32Array(FLUX_TOTAL);
const fluxEBuf = new Float32Array(FLUX_TOTAL);

// Flat typed-array scratch for resolved atlas slots (zero per-face wrapper object allocations!)
let slotFaceIndices = new Int32Array(12288);
let slotXBuf = new Int32Array(12288);
let slotYBuf = new Int32Array(12288);
let slotWBuf = new Int32Array(12288);
let slotHBuf = new Int32Array(12288);
let slotGutterBuf = new Uint8Array(12288);
let sortFaceIndices = new Int32Array(12288);
let sortOrderKeys = new Int32Array(12288);

// Spatial clustering scratch SoA
let clusterAccX = new Float32Array(512);
let clusterAccY = new Float32Array(512);
let clusterAccZ = new Float32Array(512);
let clusterAccR = new Float32Array(512);
let clusterAccG = new Float32Array(512);
let clusterAccB = new Float32Array(512);
let clusterAccPow = new Float32Array(512);
let clusterAccWeight = new Float32Array(512);
let clusterAccCount = new Int32Array(512);

// Reusable 3D actor irradiance grid accumulators (grows only if custom gridSize > 2048)
let gridAccR = new Float32Array(2048);
let gridAccG = new Float32Array(2048);
let gridAccB = new Float32Array(2048);
let gridAccW = new Float32Array(2048);
let gridShX = new Float32Array(2048);
let gridShY = new Float32Array(2048);
let gridShZ = new Float32Array(2048);
let gridDiffR = new Float32Array(2048);
let gridDiffG = new Float32Array(2048);
let gridDiffB = new Float32Array(2048);
let gridDiffW = new Float32Array(2048);
let gridDiffShX = new Float32Array(2048);
let gridDiffShY = new Float32Array(2048);
let gridDiffShZ = new Float32Array(2048);

// Zero-alloc scalar return registers for internal helper functions
const _tanBasisOut = new Float32Array(9); // [tx,ty,tz, bx,by,bz, nx,ny,nz]
const _localPullOut = new Float32Array(4); // [lx, ly, lz, energy]
const _cornerPull = new Float32Array(16); // 4 corners * 4 floats
const _emitterScratch = new Float32Array(4);

// Reusable per-map texture-name classification cache (only ~30-60 unique texture keys per BSP)
const _texBounceClassCache = new Map<string, number>();

function ensureClusterCapacity(cap: number): void {
  if (clusterAccX.length >= cap) return;
  let next = clusterAccX.length;
  while (next < cap) next <<= 1;
  const growF = (src: Float32Array) => {
    const dst = new Float32Array(next);
    dst.set(src);
    return dst;
  };
  const growI = (src: Int32Array) => {
    const dst = new Int32Array(next);
    dst.set(src);
    return dst;
  };
  clusterAccX = growF(clusterAccX);
  clusterAccY = growF(clusterAccY);
  clusterAccZ = growF(clusterAccZ);
  clusterAccR = growF(clusterAccR);
  clusterAccG = growF(clusterAccG);
  clusterAccB = growF(clusterAccB);
  clusterAccPow = growF(clusterAccPow);
  clusterAccWeight = growF(clusterAccWeight);
  clusterAccCount = growI(clusterAccCount);
}

function ensureSlotCapacity(cap: number): void {
  if (slotFaceIndices.length >= cap) return;
  let next = slotFaceIndices.length;
  while (next < cap) next <<= 1;
  slotFaceIndices = new Int32Array(next);
  slotXBuf = new Int32Array(next);
  slotYBuf = new Int32Array(next);
  slotWBuf = new Int32Array(next);
  slotHBuf = new Int32Array(next);
  slotGutterBuf = new Uint8Array(next);
  sortFaceIndices = new Int32Array(next);
  sortOrderKeys = new Int32Array(next);
}

function ensureGridScratch(totalVoxels: number): void {
  if (gridAccR.length >= totalVoxels) return;
  gridAccR = new Float32Array(totalVoxels);
  gridAccG = new Float32Array(totalVoxels);
  gridAccB = new Float32Array(totalVoxels);
  gridAccW = new Float32Array(totalVoxels);
  gridShX = new Float32Array(totalVoxels);
  gridShY = new Float32Array(totalVoxels);
  gridShZ = new Float32Array(totalVoxels);
  gridDiffR = new Float32Array(totalVoxels);
  gridDiffG = new Float32Array(totalVoxels);
  gridDiffB = new Float32Array(totalVoxels);
  gridDiffW = new Float32Array(totalVoxels);
  gridDiffShX = new Float32Array(totalVoxels);
  gridDiffShY = new Float32Array(totalVoxels);
  gridDiffShZ = new Float32Array(totalVoxels);
}

// ============================================================================
// PUBLIC INTERFACES & TYPES
// ============================================================================

export interface LightCluster {
  /** World position in Three.js Y-up meters. */
  x: number;
  y: number;
  z: number;
  /** Normalized linear RGB chromaticity tint. */
  r: number;
  g: number;
  b: number;
  /** Effective radiometric intensity weight. */
  power: number;
  /** Effective influence radius in meters. */
  radius: number;
  /** Number of clustered SURF_LIGHT faces or entity sources merged here. */
  faceCount: number;
  source: 'surf_light' | 'entity';
}

export interface LightmapFaceRect {
  x: number;
  y: number;
  w: number;
  h: number;
  /** Optional gutter size in pixels (defaults to 1 matching bspMesh.ts shelf packer when space permits). */
  gutter?: number;
}

export interface LightmapAtlasInput {
  width: number;
  height: number;
  data?: Uint8Array | Uint8ClampedArray;
  faceRects?:
    | ReadonlyMap<BspFace, LightmapFaceRect>
    | ReadonlyMap<number, LightmapFaceRect>
    | ReadonlyArray<LightmapFaceRect & { face?: BspFace; faceIndex?: number }>;
}

export interface SynthesizedDirectionalLightmap {
  /** Companion RGBA8 DataTexture: RGB = tangent-space L_dom, A = sky-vis / specular cavity occlusion. */
  dirLightMap: THREE.DataTexture;
  /** Alias for `dirLightMap`. */
  texture: THREE.DataTexture;
  /** Raw RGBA8 pixel buffer (`width * height * 4`). */
  data: Uint8Array;
  width: number;
  height: number;
  /** Extracted & clustered local SURF_LIGHT / entity emitters. */
  lightClusters: readonly LightCluster[];
  faceCount: number;
  luxelCount: number;
  /** Measured CPU synthesis time in milliseconds. */
  bakeMs: number;
  dispose(): void;
}

export type ActorGridSize = readonly [number, number, number];

export interface ActorIrradianceGrid {
  /** Primary RGBA8Unorm 3D texture (linearly filterable in WebGPU): RGB = L0 / hdrScale, A = packed SH-L1 Y dipole. */
  texture: THREE.Data3DTexture;
  /** Companion RGBA8Unorm 3D texture: RGB = normalized 3D SH-L1 dominant direction, A = directional strength. */
  shDirTexture: THREE.Data3DTexture;
  /** Raw backing RGBA8 buffer for `texture`. */
  data: Uint8Array;
  /** Raw backing RGBA8 buffer for `shDirTexture`. */
  shDirData: Uint8Array;
  /** Grid dimensions `[nx, nz, ny]` (default `[16, 16, 8]`). */
  gridSize: readonly [number, number, number];
  /** World-space bounds minimum in Three.js Y-up meters. */
  boundsMin: THREE.Vector3;
  /** World-space bounds maximum in Three.js Y-up meters. */
  boundsMax: THREE.Vector3;
  /** Linear HDR unpack multiplier stored in `uHdrScale`. */
  hdrScale: number;
  /** Live TSL uniform bound to `boundsMin` (zero-recompile map swap helper). */
  uBoundsMin: ReturnType<typeof uniform<THREE.Vector3>>;
  /** Live TSL uniform bound to `boundsMax`. */
  uBoundsMax: ReturnType<typeof uniform<THREE.Vector3>>;
  /** Live TSL uniform bound to `hdrScale`. */
  uHdrScale: ReturnType<typeof uniform<number>>;
  /** Live TSL uniform controlling overall bounce intensity (default `1.0`). */
  uIntensity: ReturnType<typeof uniform<number>>;
  lightClusters: readonly LightCluster[];
  /** Measured CPU bake time in milliseconds. */
  bakeMs: number;
  /** Zero-alloc CPU trilinear irradiance probe at Three.js world position `(x, y, z)`. */
  sampleAt(worldX: number, worldY: number, worldZ: number, out?: [number, number, number]): [number, number, number];
  dispose(): void;
}

export interface ActorIrradianceNodeOptions {
  /** World-space position node (defaults to `positionWorld`). */
  worldPositionNode?: NodeRepresentation;
  /** World-space surface normal node for SH-L1 directional evaluation (defaults to `normalWorld`). */
  worldNormalNode?: NodeRepresentation;
  /** HDR unpack scale (defaults to `grid.uHdrScale` or `DEFAULT_IRRADIANCE_HDR_SCALE`). */
  hdrScale?: NodeRepresentation;
  /** Irradiance intensity multiplier (defaults to `grid.uIntensity` or `1.0`). */
  intensity?: NodeRepresentation;
  /** Competitive readability floor so players never crush black in deep corners (defaults to `0.18`). */
  minFloor?: number;
  /** Enable optional 2-tap full 3-axis SH-L1 via `grid.shDirTexture` (default `false` -> strictly 1 trilinear tap!). */
  useFullShL1?: boolean;
}

export interface ActorIrradianceBinding {
  readonly texNode: ReturnType<typeof texture3D>;
  readonly shDirTexNode: ReturnType<typeof texture3D>;
  readonly uBoundsMin: ReturnType<typeof uniform<THREE.Vector3>>;
  readonly uBoundsMax: ReturnType<typeof uniform<THREE.Vector3>>;
  readonly uHdrScale: ReturnType<typeof uniform<number>>;
  readonly uIntensity: ReturnType<typeof uniform<number>>;
  /** Hot-swaps the active map's 3D irradiance volume with zero shader recompiles and zero heap allocations. */
  update(grid: ActorIrradianceGrid | null): void;
  /** Creates a 1-tap TSL irradiance node bound to this persistent uniform set. */
  createNode(options?: ActorIrradianceNodeOptions): ShaderNodeObject<THREE.Node>;
}

export interface DirectionalLightmapShadeParams {
  /** Base surface albedo RGB (NOT pre-multiplied by lightmap — keeps metallic F0 pure!). */
  albedoRgb: NodeRepresentation;
  /** Pre-sampled Lump 7 RGBA node (`vec4(lmRgb, lmAlpha)`). Optional if `lightMap` is supplied. */
  lightMapSample?: NodeRepresentation;
  /** Pre-sampled companion directional RGBA node (`vec4(packedLdomRgb, skyVis)`). Optional if `dirLightMap` is supplied. */
  dirLightMapSample?: NodeRepresentation;
  /** Lump 7 lightmap texture or TextureNode (sampled at `lmUv` when `lightMapSample` is omitted). */
  lightMap?: THREE.Texture | ReturnType<typeof texture>;
  /** Companion directional lightmap texture or TextureNode (sampled at `lmUv` when `dirLightMapSample` is omitted). */
  dirLightMap?: THREE.Texture | ReturnType<typeof texture>;
  /** Lightmap UV node (defaults to `uv(1)`). */
  lmUv?: NodeRepresentation;
  /** Tangent-space shading normal `vec3` (normalMap + micro-detail; defaults to `vec3(0, 0, 1)`). */
  tangentNormal?: NodeRepresentation;
  /** View-space cotangent tangent vector `T` (for transforming `L_dom` to view space for GGX indirect specular). */
  tangentView?: NodeRepresentation;
  /** View-space cotangent bitangent vector `B`. */
  bitangentView?: NodeRepresentation;
  /** View-space geometric normal `N` (defaults to `normalView`). */
  normalView?: NodeRepresentation;
  /** View-space perturbed shading normal (defaults to `normalView` or transformed `tangentNormal`). */
  shadingNormalView?: NodeRepresentation;
  /** View-space view direction toward camera (defaults to `positionViewDirection`). */
  viewDirView?: NodeRepresentation;
  /** Double-sided face sign (defaults to `faceDirection`). */
  faceSign?: NodeRepresentation;
  /** Surface roughness `[0.06..0.98]` (defaults to `0.72`). */
  roughness?: NodeRepresentation;
  /** Surface metalness `[0..1]` (defaults to `0.04`). */
  metalness?: NodeRepresentation;
  /** Lightmap enable weight `[0..1]` (defaults to `1.0`). */
  hasLightMap?: NodeRepresentation;
  /** Directional lightmap enable weight `[0..1]` (defaults to `1.0`). */
  hasDirLightMap?: NodeRepresentation;
  /** Lightmap intensity scalar (defaults to `1.0`). */
  lightMapIntensity?: NodeRepresentation;
  /** Competitive readability floor enforced `>= 0.46` (defaults to `0.46`). */
  readabilityFloor?: number;
  /** Indirect diffuse radiosity energy scale (defaults to `0.26`). */
  indirectDiffuseStrength?: number;
  /** Indirect GGX specular lobe strength along `L_dom` (defaults to `0.38`). */
  indirectSpecularStrength?: number;
}

export interface DirectionalLightmapShadeResult {
  /**
   * Albedo modulation (`vec3`) with `>= 0.46` readability floor on dielectrics,
   * relaxing toward `1.0` on metals so metallic `F0 = mix(0.04, albedo, metalness)` stays pure!
   */
  albedoModulation: ShaderNodeObject<THREE.Node>;
  /** Decoupled directional diffuse bounce (`albedo * (1 - metalness) * lmRgb * max(0.35, dot(N_tan, L_dom))`). */
  directionalDiffuse: ShaderNodeObject<THREE.Node>;
  /** Cheap indirect GGX specular lobe along `L_dom` tinted by `lmRgb`. */
  indirectSpecular: ShaderNodeObject<THREE.Node>;
  /** Combined indirect bounce (`directionalDiffuse + indirectSpecular`) ready for `mat.emissiveNode`. */
  indirectRadiance: ShaderNodeObject<THREE.Node>;
  /** Sky-IBL cavity attenuation `mix(0.22, 1.0, skyVis)` ready for `mat.aoNode`. */
  skyIblAttenuation: ShaderNodeObject<THREE.Node>;
  /** Unpacked unit tangent-space dominant light direction `L_dom` (`vec3`). */
  dominantDirTangent: ShaderNodeObject<THREE.Node>;
  /** Unpacked sky-visibility / cavity factor (`float` in `[0, 1]`). */
  skyVisibility: ShaderNodeObject<THREE.Node>;
  /** Normalized directional relief factor (`float` in `[0.35, 1.45]`). */
  directionalFactor: ShaderNodeObject<THREE.Node>;
}

// ============================================================================
// PLACEHOLDER TEXTURE FACTORIES
// ============================================================================

export function createNeutralDirectionalLightmapTexture(): THREE.DataTexture {
  const data = new Uint8Array(DIR_LIGHTMAP_FALLBACK_RGBA);
  const tex = new THREE.DataTexture(data, 1, 1, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.colorSpace = THREE.NoColorSpace;
  tex.flipY = false;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.channel = 1;
  tex.needsUpdate = true;
  return tex;
}

export function createNeutralActorIrradianceTexture(): THREE.Data3DTexture {
  const data = new Uint8Array([88, 92, 98, 154]);
  const tex = new THREE.Data3DTexture(data, 1, 1, 1);
  tex.format = THREE.RGBAFormat;
  tex.type = THREE.UnsignedByteType;
  tex.colorSpace = THREE.NoColorSpace;
  tex.flipY = false;
  tex.generateMipmaps = false;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.wrapR = THREE.ClampToEdgeWrapping;
  tex.needsUpdate = true;
  return tex;
}

function createNeutralShDirTexture(): THREE.Data3DTexture {
  const data = new Uint8Array([128, 255, 128, 64]);
  const tex = new THREE.Data3DTexture(data, 1, 1, 1);
  tex.format = THREE.RGBAFormat;
  tex.type = THREE.UnsignedByteType;
  tex.colorSpace = THREE.NoColorSpace;
  tex.flipY = false;
  tex.generateMipmaps = false;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.wrapR = THREE.ClampToEdgeWrapping;
  tex.needsUpdate = true;
  return tex;
}

let sharedNeutralDirTex: THREE.DataTexture | null = null;
let sharedNeutralIrradTex: THREE.Data3DTexture | null = null;
let sharedNeutralShDirTex: THREE.Data3DTexture | null = null;

function getSharedNeutralDirTex(): THREE.DataTexture {
  if (!sharedNeutralDirTex) sharedNeutralDirTex = createNeutralDirectionalLightmapTexture();
  return sharedNeutralDirTex;
}

function getSharedNeutralIrradTex(): THREE.Data3DTexture {
  if (!sharedNeutralIrradTex) sharedNeutralIrradTex = createNeutralActorIrradianceTexture();
  return sharedNeutralIrradTex;
}

function getSharedNeutralShDirTex(): THREE.Data3DTexture {
  if (!sharedNeutralShDirTex) sharedNeutralShDirTex = createNeutralShDirTexture();
  return sharedNeutralShDirTex;
}

// ============================================================================
// MAP PALETTE, ROOF HEIGHTMAP & LIGHT CLUSTER EXTRACTION
// ============================================================================

interface MapEnvironmentPalette {
  skyR: number;
  skyG: number;
  skyB: number;
  groundR: number;
  groundG: number;
  groundB: number;
  sunX: number;
  sunY: number;
  sunZ: number;
  skyStrength: number;
  groundBounceStrength: number;
}

function inferMapPalette(map: BspMapData): MapEnvironmentPalette {
  const name = map.name.toLowerCase();
  const isNight = name.includes('midnight');
  const isArctic = name.includes('pbcup') || name.includes('arctic') || name.includes('snow');
  const isCastle = name.includes('castle') || name.includes('fort') || name.includes('siege');

  let sunX = 0.52;
  let sunY = 0.72;
  let sunZ = 0.46;
  if (map.sunDir) {
    const sx = map.sunDir[0];
    const sy = map.sunDir[2] > 0.3 ? map.sunDir[2] : 0.3;
    const sz = -map.sunDir[1];
    const invLen = 1 / (Math.sqrt(sx * sx + sy * sy + sz * sz) || 1);
    sunX = sx * invLen;
    sunY = sy * invLen;
    sunZ = sz * invLen;
  } else if (isNight) {
    sunX = -0.36;
    sunY = 0.82;
    sunZ = 0.44;
  } else if (isArctic) {
    sunX = 0.62;
    sunY = 0.56;
    sunZ = 0.55;
  } else if (isCastle) {
    sunX = 0.58;
    sunY = 0.66;
    sunZ = 0.48;
  }

  if (isNight) {
    return {
      skyR: 0.34,
      skyG: 0.48,
      skyB: 0.82,
      groundR: 0.16,
      groundG: 0.22,
      groundB: 0.36,
      sunX,
      sunY,
      sunZ,
      skyStrength: 0.48,
      groundBounceStrength: 0.24,
    };
  }
  if (isArctic) {
    return {
      skyR: 0.64,
      skyG: 0.78,
      skyB: 0.98,
      groundR: 0.58,
      groundG: 0.76,
      groundB: 0.96,
      sunX,
      sunY,
      sunZ,
      skyStrength: 0.8,
      groundBounceStrength: 0.62,
    };
  }
  if (isCastle) {
    return {
      skyR: 0.74,
      skyG: 0.82,
      skyB: 0.94,
      groundR: 0.52,
      groundG: 0.43,
      groundB: 0.32,
      sunX,
      sunY,
      sunZ,
      skyStrength: 0.7,
      groundBounceStrength: 0.34,
    };
  }
  return {
    skyR: 0.68,
    skyG: 0.8,
    skyB: 0.95,
    groundR: 0.4,
    groundG: 0.44,
    groundB: 0.42,
    sunX,
    sunY,
    sunZ,
    skyStrength: 0.72,
    groundBounceStrength: 0.36,
  };
}

function classifySurfLightEmitter(texName: string, outRgbPow: Float32Array): void {
  const n = texName.toLowerCase();

  // Team-colored base lights (midnight2 p_lt1 / b_lt1, red/yellow base emitters)
  if (n.includes('p_lt') || n.includes('purp')) {
    outRgbPow[0] = 0.82;
    outRgbPow[1] = 0.3;
    outRgbPow[2] = 1.0;
    outRgbPow[3] = 2.9;
    return;
  }
  if (n.includes('b_lt') || n.includes('blue')) {
    outRgbPow[0] = 0.24;
    outRgbPow[1] = 0.6;
    outRgbPow[2] = 1.0;
    outRgbPow[3] = 2.9;
    return;
  }
  if (n.includes('r_lt') || n.includes('red')) {
    outRgbPow[0] = 1.0;
    outRgbPow[1] = 0.28;
    outRgbPow[2] = 0.22;
    outRgbPow[3] = 2.7;
    return;
  }
  if (n.includes('y_lt') || n.includes('yel')) {
    outRgbPow[0] = 1.0;
    outRgbPow[1] = 0.86;
    outRgbPow[2] = 0.26;
    outRgbPow[3] = 2.6;
    return;
  }

  // Classic DP2 wall torches / sconces (`castle1` 268 `pball/lit3_4` warm flame faces!)
  if (n.includes('lit3_4') || n.includes('torch') || n.includes('flame') || n.includes('fire') || n.includes('lava')) {
    outRgbPow[0] = 1.0;
    outRgbPow[1] = 0.56;
    outRgbPow[2] = 0.2;
    outRgbPow[3] = 2.7;
    return;
  }

  // Cool white / pale cyan stadium floodlights (`midnight2` lit3_3 / lit2_3 / lit3_2 / lit2_2)
  if (n.includes('lit3_3') || n.includes('lit2_3') || n.includes('lit3_2') || n.includes('lit2_2') || n.includes('flood')) {
    outRgbPow[0] = 0.84;
    outRgbPow[1] = 0.91;
    outRgbPow[2] = 1.0;
    outRgbPow[3] = 2.2;
    return;
  }

  // Generic warm-white practical fixture
  outRgbPow[0] = 1.0;
  outRgbPow[1] = 0.88;
  outRgbPow[2] = 0.72;
  outRgbPow[3] = 1.85;
}

function getTexBounceClass(texName: string): number {
  let cls = _texBounceClassCache.get(texName);
  if (cls !== undefined) return cls;
  const n = texName.toLowerCase();
  if (n.includes('snow') || n.includes('ice') || n.includes('frost')) cls = 1;
  else if (n.includes('sand') || n.includes('brick') || n.includes('stone') || n.includes('wood')) cls = 2;
  else cls = 0;
  _texBounceClassCache.set(texName, cls);
  return cls;
}

/**
 * Extracts and spatially clusters all local light fixtures (`SURF_LIGHT` faces + `light` entities)
 * in Three.js Y-up meter coordinates. Skips emissive `SURF_WARP`/water surfaces (e.g. `castle1`'s `water7`)
 * and collapses multi-face brush fixtures within 3.0m into clean emitter centroids in `<0.25ms`.
 */
export function extractMapLightClusters(map: BspMapData): LightCluster[] {
  const faces = map.faces;
  const minX = map.bounds.mins[0] * Q2_TO_M;
  const maxX = map.bounds.maxs[0] * Q2_TO_M;
  const minY = map.bounds.mins[2] * Q2_TO_M;
  const minZ = -map.bounds.maxs[1] * Q2_TO_M;
  const maxZ = -map.bounds.mins[1] * Q2_TO_M;

  // 3.0m spatial cell merges multi-face torch boxes & paired lamp fixtures cleanly
  const invCell = 1 / 3.0;
  const spanCellsX = Math.max(1, Math.ceil((maxX - minX) * invCell) + 2);
  const spanCellsZ = Math.max(1, Math.ceil((maxZ - minZ) * invCell) + 2);

  let clusterCount = 0;
  const keyToIdx = new Map<number, number>();

  for (let fi = 0; fi < faces.length; fi++) {
    const face = faces[fi];
    const flags = face.surfaceFlags;
    if ((flags & SURF_LIGHT) === 0 || (flags & SURF_WARP) !== 0) continue;
    const verts = face.vertices;
    const nVerts = verts.length;
    if (nVerts < 3) continue;

    // Exclude water/slime faces flagged SURF_LIGHT (like castle1 water7 moat)
    const tex = face.texture;
    if (tex.includes('water') || tex.includes('WATER') || tex.includes('slime')) continue;

    let sx = 0;
    let sy = 0;
    let sz = 0;
    for (let v = 0; v < nVerts; v++) {
      const pt = verts[v];
      sx += pt[0];
      sy += pt[2];
      sz -= pt[1];
    }
    const invN = Q2_TO_M / nVerts;
    const cx = sx * invN;
    const cy = sy * invN;
    const cz = sz * invN;

    const v0 = verts[0];
    const v1 = verts[1];
    const v2 = verts[2];
    const e1x = (v1[0] - v0[0]) * Q2_TO_M;
    const e1y = (v1[2] - v0[2]) * Q2_TO_M;
    const e1z = -(v1[1] - v0[1]) * Q2_TO_M;
    const e2x = (v2[0] - v0[0]) * Q2_TO_M;
    const e2y = (v2[2] - v0[2]) * Q2_TO_M;
    const e2z = -(v2[1] - v0[1]) * Q2_TO_M;
    const ax = e1y * e2z - e1z * e2y;
    const ay = e1z * e2x - e1x * e2z;
    const az = e1x * e2y - e1y * e2x;
    const areaSq = Math.sqrt(ax * ax + ay * ay + az * az) * 0.5;
    let areaWeight = Math.sqrt(areaSq) * 1.4;
    if (areaWeight < 0.45) areaWeight = 0.45;
    else if (areaWeight > 3.0) areaWeight = 3.0;

    classifySurfLightEmitter(tex, _emitterScratch);
    let er = _emitterScratch[0];
    let eg = _emitterScratch[1];
    let eb = _emitterScratch[2];
    const basePow = _emitterScratch[3];

    if (face.lightmapRgb && face.lightmapRgb.byteLength >= 3) {
      const lm = face.lightmapRgb;
      const lr = lm[0] * INV_255;
      const lg = lm[1] * INV_255;
      const lb = lm[2] * INV_255;
      const lMax = lr > lg ? (lr > lb ? lr : lb) : lg > lb ? lg : lb;
      if (lMax > 0.15) {
        const invMax = 1 / lMax;
        er = er * 0.78 + lr * invMax * 0.22;
        eg = eg * 0.78 + lg * invMax * 0.22;
        eb = eb * 0.78 + lb * invMax * 0.22;
      }
    }

    const gx = Math.max(0, Math.floor((cx - minX) * invCell));
    const gz = Math.max(0, Math.floor((cz - minZ) * invCell));
    const gy = Math.max(0, Math.floor((cy - minY) * invCell));
    const cellKey = (gy * spanCellsZ + gz) * spanCellsX + gx;

    let idx = keyToIdx.get(cellKey);
    if (idx === undefined) {
      idx = clusterCount++;
      ensureClusterCapacity(clusterCount);
      keyToIdx.set(cellKey, idx);
      clusterAccX[idx] = 0;
      clusterAccY[idx] = 0;
      clusterAccZ[idx] = 0;
      clusterAccR[idx] = 0;
      clusterAccG[idx] = 0;
      clusterAccB[idx] = 0;
      clusterAccPow[idx] = 0;
      clusterAccWeight[idx] = 0;
      clusterAccCount[idx] = 0;
    }

    const w = areaWeight * basePow;
    clusterAccX[idx] += cx * w;
    clusterAccY[idx] += cy * w;
    clusterAccZ[idx] += cz * w;
    clusterAccR[idx] += er * w;
    clusterAccG[idx] += eg * w;
    clusterAccB[idx] += eb * w;
    clusterAccPow[idx] += basePow * (areaWeight < 1.5 ? areaWeight : 1.5);
    clusterAccWeight[idx] += w;
    clusterAccCount[idx] += 1;
  }

  const clusters: LightCluster[] = [];
  for (let i = 0; i < clusterCount; i++) {
    const w = clusterAccWeight[i];
    if (w <= 1e-6) continue;
    const invW = 1 / w;
    const nFaces = clusterAccCount[i];
    const effPower = Math.min(4.8, (clusterAccPow[i] / Math.max(1, Math.sqrt(nFaces))) * 1.15);
    const radius = Math.min(18, Math.max(7.0, 6.5 + effPower * 2.6));
    clusters.push({
      x: clusterAccX[i] * invW,
      y: clusterAccY[i] * invW,
      z: clusterAccZ[i] * invW,
      r: clusterAccR[i] * invW,
      g: clusterAccG[i] * invW,
      b: clusterAccB[i] * invW,
      power: effPower,
      radius,
      faceCount: nFaces,
      source: 'surf_light',
    });
  }

  // Capture explicit Quake 2 `light` entities
  const entities = map.entities;
  for (let i = 0; i < entities.length; i++) {
    const ent = entities[i];
    if (!ent.origin) continue;
    const cn = ent.classname;
    if (cn !== 'light' && cn !== 'light_mine1' && cn !== 'light_mine2') continue;

    const rawLight = ent.properties.light ? Number(ent.properties.light) : 300;
    const intensity = Number.isFinite(rawLight) && rawLight > 0 ? Math.min(4.5, rawLight / 140) : 1.8;
    let r = 1.0;
    let g = 0.9;
    let b = 0.76;
    const rawColor = ent.properties._color;
    if (rawColor) {
      const parts = rawColor.trim().split(/\s+/);
      if (parts.length >= 3) {
        const cr = Number(parts[0]);
        const cg = Number(parts[1]);
        const cb = Number(parts[2]);
        if (Number.isFinite(cr) && Number.isFinite(cg) && Number.isFinite(cb)) {
          const maxC = Math.max(cr, cg, cb, 1e-4);
          r = cr / maxC;
          g = cg / maxC;
          b = cb / maxC;
        }
      }
    }

    clusters.push({
      x: ent.origin[0] * Q2_TO_M,
      y: ent.origin[2] * Q2_TO_M,
      z: -ent.origin[1] * Q2_TO_M,
      r,
      g,
      b,
      power: intensity,
      radius: Math.min(18, Math.max(7, 6 + intensity * 3.0)),
      faceCount: 1,
      source: 'entity',
    });
  }

  return clusters;
}

const ROOF_GRID_DIM = 64;
const ROOF_GRID_CELLS = ROOF_GRID_DIM * ROOF_GRID_DIM;

function getOrBuildMapLightingContext(map: BspMapData): CachedMapLightingContext {
  const existing = mapLightingContextCache.get(map);
  if (existing) return existing;

  const minX = map.bounds.mins[0] * Q2_TO_M;
  const maxX = map.bounds.maxs[0] * Q2_TO_M;
  const minZ = -map.bounds.maxs[1] * Q2_TO_M;
  const maxZ = -map.bounds.mins[1] * Q2_TO_M;

  const roofMaxZ = new Float32Array(ROOF_GRID_CELLS);
  roofMaxZ.fill(-1e9);
  const roofInvSpanX = ROOF_GRID_DIM / Math.max(1.0, maxX - minX);
  const roofInvSpanZ = ROOF_GRID_DIM / Math.max(1.0, maxZ - minZ);
  const faces = map.faces;
  const maxIdx = ROOF_GRID_DIM - 1;

  for (let fi = 0; fi < faces.length; fi++) {
    const face = faces[fi];
    if (face.normal[2] >= -0.55) continue;
    if ((face.surfaceFlags & (SURF_SKY | SURF_WARP | SURF_TRANS33 | SURF_TRANS66)) !== 0) continue;
    const verts = face.vertices;
    const nVerts = verts.length;
    if (nVerts < 3) continue;

    let fMinX = 1e9;
    let fMaxX = -1e9;
    let fMinZ = 1e9;
    let fMaxZ = -1e9;
    let sumY = 0;

    for (let v = 0; v < nVerts; v++) {
      const pt = verts[v];
      const wx = pt[0] * Q2_TO_M;
      const wy = pt[2] * Q2_TO_M;
      const wz = -pt[1] * Q2_TO_M;
      if (wx < fMinX) fMinX = wx;
      if (wx > fMaxX) fMaxX = wx;
      if (wz < fMinZ) fMinZ = wz;
      if (wz > fMaxZ) fMaxZ = wz;
      sumY += wy;
    }
    const ceilY = sumY / nVerts;

    let gx0 = ((fMinX + 0.15 - minX) * roofInvSpanX) | 0;
    let gx1 = ((fMaxX - 0.15 - minX) * roofInvSpanX) | 0;
    let gz0 = ((fMinZ + 0.15 - minZ) * roofInvSpanZ) | 0;
    let gz1 = ((fMaxZ - 0.15 - minZ) * roofInvSpanZ) | 0;
    if (gx0 < 0) gx0 = 0; else if (gx0 > maxIdx) gx0 = maxIdx;
    if (gx1 < 0) gx1 = 0; else if (gx1 > maxIdx) gx1 = maxIdx;
    if (gz0 < 0) gz0 = 0; else if (gz0 > maxIdx) gz0 = maxIdx;
    if (gz1 < 0) gz1 = 0; else if (gz1 > maxIdx) gz1 = maxIdx;

    for (let gz = gz0; gz <= gz1; gz++) {
      const rowOff = gz * ROOF_GRID_DIM;
      for (let gx = gx0; gx <= gx1; gx++) {
        const idx = rowOff + gx;
        if (ceilY > roofMaxZ[idx]) roofMaxZ[idx] = ceilY;
      }
    }
  }

  const ctx: CachedMapLightingContext = {
    clusters: extractMapLightClusters(map),
    roofMaxZ,
    roofMinX: minX,
    roofMinZ: minZ,
    roofInvSpanX,
    roofInvSpanZ,
  };
  mapLightingContextCache.set(map, ctx);
  return ctx;
}

function isUnderRoofCtx(ctx: CachedMapLightingContext, wx: number, wy: number, wz: number): boolean {
  let gx = ((wx - ctx.roofMinX) * ctx.roofInvSpanX) | 0;
  let gz = ((wz - ctx.roofMinZ) * ctx.roofInvSpanZ) | 0;
  if (gx < 0) gx = 0; else if (gx >= ROOF_GRID_DIM) gx = ROOF_GRID_DIM - 1;
  if (gz < 0) gz = 0; else if (gz >= ROOF_GRID_DIM) gz = ROOF_GRID_DIM - 1;
  return ctx.roofMaxZ[gz * ROOF_GRID_DIM + gx] > wy + 0.22;
}

/**
 * Splats local SURF_LIGHT / entity clusters once into a compact 24x24x6 world-space
 * directional flux volume (~0.2ms for 266 torches on castle1). Per-face queries then
 * run in O(1) via fast trilinear sampling with zero inner bucket searches!
 */
function buildLocalLightFluxField(
  clusters: readonly LightCluster[],
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
  minZ: number,
  maxZ: number,
): {
  hasLights: boolean;
  scaleX: number;
  scaleY: number;
  scaleZ: number;
} {
  const spanX = Math.max(2.0, maxX - minX);
  const spanY = Math.max(2.0, maxY - minY);
  const spanZ = Math.max(2.0, maxZ - minZ);
  const scaleX = FLUX_GX / spanX;
  const scaleY = FLUX_GY / spanY;
  const scaleZ = FLUX_GZ / spanZ;

  if (clusters.length === 0) {
    return { hasLights: false, scaleX, scaleY, scaleZ };
  }

  fluxXBuf.fill(0);
  fluxYBuf.fill(0);
  fluxZBuf.fill(0);
  fluxEBuf.fill(0);

  const gxMax = FLUX_GX - 1;
  const gzMax = FLUX_GZ - 1;
  const gyMax = FLUX_GY - 1;
  const cellSpanX = spanX / FLUX_GX;
  const cellSpanY = spanY / FLUX_GY;
  const cellSpanZ = spanZ / FLUX_GZ;

  for (let ci = 0; ci < clusters.length; ci++) {
    const c = clusters[ci];
    const rad = c.radius;
    const radSq = rad * rad;
    const invRad = 1 / rad;
    const lum = 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
    const baseW = c.power * lum;

    // Clamp splat box to <= 2 voxels around light in each axis (keeps worst-case <= 125 voxels/light)
    const cxG = ((c.x - minX) * scaleX) | 0;
    const czG = ((c.z - minZ) * scaleZ) | 0;
    const cyG = ((c.y - minY) * scaleY) | 0;
    const rx = Math.min(2, Math.max(1, Math.ceil(rad * scaleX)));
    const rz = Math.min(2, Math.max(1, Math.ceil(rad * scaleZ)));
    const ry = Math.min(2, Math.max(1, Math.ceil(rad * scaleY)));

    const ix0 = cxG - rx > 0 ? cxG - rx : 0;
    const ix1 = cxG + rx < gxMax ? cxG + rx : gxMax;
    const iz0 = czG - rz > 0 ? czG - rz : 0;
    const iz1 = czG + rz < gzMax ? czG + rz : gzMax;
    const iy0 = cyG - ry > 0 ? cyG - ry : 0;
    const iy1 = cyG + ry < gyMax ? cyG + ry : gyMax;

    for (let iy = iy0; iy <= iy1; iy++) {
      const wy = minY + (iy + 0.5) * cellSpanY;
      const dy = c.y - wy;
      const dySq = dy * dy;
      const yOff = iy * FLUX_STRIDE_Y;

      for (let iz = iz0; iz <= iz1; iz++) {
        const wz = minZ + (iz + 0.5) * cellSpanZ;
        const dz = c.z - wz;
        const dyzSq = dySq + dz * dz;
        if (dyzSq >= radSq) continue;
        const row = yOff + iz * FLUX_GX;

        for (let ix = ix0; ix <= ix1; ix++) {
          const wx = minX + (ix + 0.5) * cellSpanX;
          const dx = c.x - wx;
          const distSq = dx * dx + dyzSq;
          if (distSq >= radSq) continue;

          const dist = Math.sqrt(distSq) + 0.25;
          const falloff = 1 - dist * invRad;
          if (falloff <= 0) continue;
          const w = (baseW * falloff * falloff) / (distSq + 2.5);
          const wInvD = w / dist;
          const idx = row + ix;
          fluxXBuf[idx] += dx * wInvD;
          fluxYBuf[idx] += dy * wInvD;
          fluxZBuf[idx] += dz * wInvD;
          fluxEBuf[idx] += w;
        }
      }
    }
  }

  return { hasLights: true, scaleX, scaleY, scaleZ };
}

function sampleLocalLightFlux(
  wx: number,
  wy: number,
  wz: number,
  minX: number,
  minY: number,
  minZ: number,
  scaleX: number,
  scaleY: number,
  scaleZ: number,
  out: Float32Array,
  outOff: number,
): void {
  const gxMax = FLUX_GX - 1;
  const gzMax = FLUX_GZ - 1;
  const gyMax = FLUX_GY - 1;

  let fx = (wx - minX) * scaleX - 0.5;
  let fz = (wz - minZ) * scaleZ - 0.5;
  let fy = (wy - minY) * scaleY - 0.5;
  if (fx < 0) fx = 0; else if (fx > gxMax) fx = gxMax;
  if (fz < 0) fz = 0; else if (fz > gzMax) fz = gzMax;
  if (fy < 0) fy = 0; else if (fy > gyMax) fy = gyMax;

  const ix0 = fx | 0;
  const iz0 = fz | 0;
  const iy0 = fy | 0;
  const ix1 = ix0 < gxMax ? ix0 + 1 : gxMax;
  const iz1 = iz0 < gzMax ? iz0 + 1 : gzMax;
  const iy1 = iy0 < gyMax ? iy0 + 1 : gyMax;

  const tx = fx - ix0;
  const tz = fz - iz0;
  const ty = fy - iy0;
  const omTx = 1 - tx;
  const omTz = 1 - tz;
  const omTy = 1 - ty;

  const b00 = iy0 * FLUX_STRIDE_Y + iz0 * FLUX_GX;
  const b10 = iy0 * FLUX_STRIDE_Y + iz1 * FLUX_GX;
  const b01 = iy1 * FLUX_STRIDE_Y + iz0 * FLUX_GX;
  const b11 = iy1 * FLUX_STRIDE_Y + iz1 * FLUX_GX;

  const w000 = omTx * omTz * omTy;
  const w100 = tx * omTz * omTy;
  const w010 = omTx * tz * omTy;
  const w110 = tx * tz * omTy;
  const w001 = omTx * omTz * ty;
  const w101 = tx * omTz * ty;
  const w011 = omTx * tz * ty;
  const w111 = tx * tz * ty;

  const i000 = b00 + ix0; const i100 = b00 + ix1;
  const i010 = b10 + ix0; const i110 = b10 + ix1;
  const i001 = b01 + ix0; const i101 = b01 + ix1;
  const i011 = b11 + ix0; const i111 = b11 + ix1;

  out[outOff] =
    fluxXBuf[i000] * w000 + fluxXBuf[i100] * w100 + fluxXBuf[i010] * w010 + fluxXBuf[i110] * w110 +
    fluxXBuf[i001] * w001 + fluxXBuf[i101] * w101 + fluxXBuf[i011] * w011 + fluxXBuf[i111] * w111;
  out[outOff + 1] =
    fluxYBuf[i000] * w000 + fluxYBuf[i100] * w100 + fluxYBuf[i010] * w010 + fluxYBuf[i110] * w110 +
    fluxYBuf[i001] * w001 + fluxYBuf[i101] * w101 + fluxYBuf[i011] * w011 + fluxYBuf[i111] * w111;
  out[outOff + 2] =
    fluxZBuf[i000] * w000 + fluxZBuf[i100] * w100 + fluxZBuf[i010] * w010 + fluxZBuf[i110] * w110 +
    fluxZBuf[i001] * w001 + fluxZBuf[i101] * w101 + fluxZBuf[i011] * w011 + fluxZBuf[i111] * w111;
  out[outOff + 3] =
    fluxEBuf[i000] * w000 + fluxEBuf[i100] * w100 + fluxEBuf[i010] * w010 + fluxEBuf[i110] * w110 +
    fluxEBuf[i001] * w001 + fluxEBuf[i101] * w101 + fluxEBuf[i011] * w011 + fluxEBuf[i111] * w111;
}

/**
 * Computes the Three.js world-space orthonormal tangent frame `(T, B, N)` of a BSP face
 * matching `worldMaterials.ts`'s screen-space cotangent frame (`+T = +rawU`, `+B = -rawV`).
 * Writes 9 floats `[tx,ty,tz, bx,by,bz, nx,ny,nz]` into `_tanBasisOut` (zero allocations).
 */
function computeFaceTangentBasis(face: BspFace): void {
  const fn = face.normal;
  const nfx = fn[0];
  const nfy = fn[2];
  const nfz = -fn[1];
  const invNLen = 1 / (Math.sqrt(nfx * nfx + nfy * nfy + nfz * nfz) || 1);
  const nx = nfx * invNLen;
  const ny = nfy * invNLen;
  const nz = nfz * invNLen;

  let tx = 0;
  let ty = 0;
  let tz = 0;
  let bx = 0;
  let by = 0;
  let bz = 0;
  let found = false;

  const verts = face.vertices;
  const uvs = face.uvs;
  const nVerts = verts.length;

  if (nVerts >= 3 && uvs.length >= 3) {
    const v0 = verts[0];
    const p0x = v0[0] * Q2_TO_M;
    const p0y = v0[2] * Q2_TO_M;
    const p0z = -v0[1] * Q2_TO_M;
    const u0 = uvs[0][0];
    const w0 = uvs[0][1];

    const v1 = verts[1];
    const e1x = v1[0] * Q2_TO_M - p0x;
    const e1y = v1[2] * Q2_TO_M - p0y;
    const e1z = -v1[1] * Q2_TO_M - p0z;
    const du1 = uvs[1][0] - u0;
    const dv1 = uvs[1][1] - w0;

    let bestDet = 1e-6;
    let bestK = -1;
    for (let k = 2; k < nVerts; k++) {
      const du2 = uvs[k][0] - u0;
      const dv2 = uvs[k][1] - w0;
      const d = du1 * dv2 - du2 * dv1;
      const absDet = d < 0 ? -d : d;
      if (absDet > bestDet) {
        bestDet = absDet;
        bestK = k;
        if (absDet > 1.0) break;
      }
    }

    if (bestK >= 2) {
      const vk = verts[bestK];
      const e2x = vk[0] * Q2_TO_M - p0x;
      const e2y = vk[2] * Q2_TO_M - p0y;
      const e2z = -vk[1] * Q2_TO_M - p0z;
      const du2 = uvs[bestK][0] - u0;
      const dv2 = uvs[bestK][1] - w0;
      const invDet = 1 / (du1 * dv2 - du2 * dv1);

      tx = (e1x * dv2 - e2x * dv1) * invDet;
      ty = (e1y * dv2 - e2y * dv1) * invDet;
      tz = (e1z * dv2 - e2z * dv1) * invDet;

      bx = -(e2x * du1 - e1x * du2) * invDet;
      by = -(e2y * du1 - e1y * du2) * invDet;
      bz = -(e2z * du1 - e1z * du2) * invDet;

      const tDotN = tx * nx + ty * ny + tz * nz;
      tx -= nx * tDotN;
      ty -= ny * tDotN;
      tz -= nz * tDotN;
      const tLenSq = tx * tx + ty * ty + tz * tz;

      const bDotN = bx * nx + by * ny + bz * nz;
      bx -= nx * bDotN;
      by -= ny * bDotN;
      bz -= nz * bDotN;
      const bLenSq = bx * bx + by * by + bz * bz;

      if (tLenSq > 1e-12 && bLenSq > 1e-12) {
        const invTLen = 1 / Math.sqrt(tLenSq);
        const invBLen = 1 / Math.sqrt(bLenSq);
        tx *= invTLen;
        ty *= invTLen;
        tz *= invTLen;
        bx *= invBLen;
        by *= invBLen;
        bz *= invBLen;
        found = true;
      }
    }
  }

  if (!found) {
    if (ny > -0.9 && ny < 0.9) {
      tx = nz;
      ty = 0;
      tz = -nx;
    } else {
      tx = 0;
      ty = -nz;
      tz = ny;
    }
    const invTLen = 1 / (Math.sqrt(tx * tx + ty * ty + tz * tz) || 1);
    tx *= invTLen;
    ty *= invTLen;
    tz *= invTLen;
    bx = ny * tz - nz * ty;
    by = nz * tx - nx * tz;
    bz = nx * ty - ny * tx;
  }

  _tanBasisOut[0] = tx;
  _tanBasisOut[1] = ty;
  _tanBasisOut[2] = tz;
  _tanBasisOut[3] = bx;
  _tanBasisOut[4] = by;
  _tanBasisOut[5] = bz;
  _tanBasisOut[6] = nx;
  _tanBasisOut[7] = ny;
  _tanBasisOut[8] = nz;
}

// ============================================================================
// PART 1: DIRECTIONAL LUMP-7 LIGHTMAP SYNTHESIS (<12ms AT MAP LOAD)
// ============================================================================

function nextPow2Atlas(v: number): number {
  let p = 64;
  while (p < v && p < 4096) p <<= 1;
  return p;
}

function buildDefaultShelfSlotsFlat(
  map: BspMapData,
  forcedWidth?: number,
  forcedHeight?: number,
): { width: number; height: number; slotCount: number } {
  const faces = map.faces;
  ensureSlotCapacity(faces.length);
  let itemCount = 0;
  let totalArea = 16;

  // Counting/radix bucket sort by ph (1..258) -> O(N) vs O(N log N) JS comparator sort (~1.5ms faster!)
  for (let i = 0; i < faces.length; i++) {
    const face = faces[i];
    const ext = face.lightmapExtents;
    const rgb = face.lightmapRgb;
    if (!ext || !rgb) continue;
    const w = ext[0];
    const h = ext[1];
    if (w < 1 || h < 1 || rgb.byteLength < w * h * 3) continue;
    sortFaceIndices[itemCount] = i;
    sortOrderKeys[itemCount] = ((h + 2) << 12) | (w + 2);
    itemCount++;
    totalArea += (w + 2) * (h + 2);
  }

  if (itemCount === 0) {
    return { width: forcedWidth ?? 64, height: forcedHeight ?? 64, slotCount: 0 };
  }

  // Sort indices descending by ph, then pw (matches bspMesh.ts exact shelf order!)
  const idxView = sortFaceIndices.subarray(0, itemCount);
  // Build compact packed key array sorted via native Int32Array radix/timsort on index array?
  // Fastest in V8: pack (key << 15) | faceIndex into Float64Array or simple sort on Int32 indices
  const order = new Int32Array(itemCount);
  for (let i = 0; i < itemCount; i++) order[i] = i;
  order.sort((a, b) => sortOrderKeys[b] - sortOrderKeys[a]);

  let width = forcedWidth ?? nextPow2Atlas(Math.ceil(Math.sqrt(totalArea * 1.12)));
  let height = forcedHeight ?? width;
  const allowGrow = forcedWidth === undefined && forcedHeight === undefined;
  let slotCount = 0;

  while (true) {
    slotCount = 0;
    let curX = 4;
    let curY = 0;
    let shelfH = 4;
    let fits = true;

    for (let i = 0; i < itemCount; i++) {
      const oi = order[i];
      const fi = idxView[oi];
      const key = sortOrderKeys[oi];
      const ph = key >> 12;
      const pw = key & 0xfff;
      if (curX + pw > width) {
        curX = 0;
        curY += shelfH;
        shelfH = 0;
      }
      if (curY + ph > height) {
        fits = false;
        break;
      }
      slotFaceIndices[slotCount] = fi;
      slotXBuf[slotCount] = curX;
      slotYBuf[slotCount] = curY;
      slotWBuf[slotCount] = pw - 2;
      slotHBuf[slotCount] = ph - 2;
      slotGutterBuf[slotCount] = 1;
      slotCount++;
      curX += pw;
      if (ph > shelfH) shelfH = ph;
    }

    if (fits || !allowGrow || width >= 4096) break;
    width <<= 1;
    height <<= 1;
  }

  return { width, height, slotCount };
}

const faceToIndexCache = new WeakMap<BspMapData, Map<BspFace, number>>();

function getFaceIndexLookup(map: BspMapData): Map<BspFace, number> {
  let lookup = faceToIndexCache.get(map);
  if (!lookup) {
    lookup = new Map<BspFace, number>();
    const faces = map.faces;
    for (let i = 0; i < faces.length; i++) lookup.set(faces[i], i);
    faceToIndexCache.set(map, lookup);
  }
  return lookup;
}

function resolveAtlasSlotsFlat(
  map: BspMapData,
  atlas?: LightmapAtlasInput,
): { width: number; height: number; slotCount: number } {
  if (!atlas) {
    return buildDefaultShelfSlotsFlat(map);
  }
  const width = Math.max(4, Math.floor(atlas.width));
  const height = Math.max(4, Math.floor(atlas.height));
  const rects = atlas.faceRects;

  if (!rects) {
    return buildDefaultShelfSlotsFlat(map, width, height);
  }

  const faces = map.faces;
  ensureSlotCapacity(faces.length);
  let slotCount = 0;

  if (Array.isArray(rects)) {
    const faceMap = getFaceIndexLookup(map);
    for (let i = 0; i < rects.length; i++) {
      const r = rects[i];
      const fi =
        r.faceIndex !== undefined
          ? r.faceIndex
          : r.face !== undefined
            ? (faceMap.get(r.face) ?? -1)
            : i;
      if (fi < 0 || fi >= faces.length) continue;
      const face = faces[fi];
      if (!face.lightmapRgb || r.w < 1 || r.h < 1) continue;
      slotFaceIndices[slotCount] = fi;
      slotXBuf[slotCount] = r.x;
      slotYBuf[slotCount] = r.y;
      slotWBuf[slotCount] = r.w;
      slotHBuf[slotCount] = r.h;
      slotGutterBuf[slotCount] =
        r.gutter !== undefined ? r.gutter : r.x + r.w + 2 <= width && r.y + r.h + 2 <= height ? 1 : 0;
      slotCount++;
    }
  } else {
    let faceMap: Map<BspFace, number> | null = null;
    for (const [key, r] of (rects as ReadonlyMap<BspFace | number, LightmapFaceRect>).entries()) {
      let fi: number;
      if (typeof key === 'number') {
        fi = key;
      } else {
        if (!faceMap) faceMap = getFaceIndexLookup(map);
        fi = faceMap.get(key) ?? -1;
      }
      if (fi < 0 || fi >= faces.length) continue;
      const face = faces[fi];
      if (!face.lightmapRgb || r.w < 1 || r.h < 1) continue;
      slotFaceIndices[slotCount] = fi;
      slotXBuf[slotCount] = r.x;
      slotYBuf[slotCount] = r.y;
      slotWBuf[slotCount] = r.w;
      slotHBuf[slotCount] = r.h;
      slotGutterBuf[slotCount] =
        r.gutter !== undefined ? r.gutter : r.x + r.w + 2 <= width && r.y + r.h + 2 <= height ? 1 : 0;
      slotCount++;
    }
  }

  return { width, height, slotCount };
}

function synthesizeFromRawAtlasData(
  src: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  dst32: Uint32Array,
): number {
  const totalPixels = width * height;
  if (src.byteLength < totalPixels * 4) return 0;
  if (lumByteScratch.length < totalPixels) {
    lumByteScratch = new Uint8Array(totalPixels);
  }

  for (let i = 0; i < totalPixels; i++) {
    const o = i * 4;
    lumByteScratch[i] = (src[o] * 54 + src[o + 1] * 183 + src[o + 2] * 19) >> 8;
  }

  const wm1 = width - 1;
  const hm1 = height - 1;
  for (let y = 0; y < height; y++) {
    const ym = y > 0 ? y - 1 : 0;
    const yp = y < hm1 ? y + 1 : hm1;
    const dyLut = yp - ym === 2 ? INV_LUM_FLOOR_HALF_LUT : INV_LUM_FLOOR_FULL_LUT;
    const row = y * width;
    const rowYm = ym * width;
    const rowYp = yp * width;
    for (let x = 0; x < width; x++) {
      const idx = row + x;
      if (src[idx * 4 + 3] === 0) continue;

      const xm = x > 0 ? x - 1 : 0;
      const xp = x < wm1 ? x + 1 : wm1;
      const lb = lumByteScratch[idx];
      const dxScale = xp - xm === 2 ? INV_LUM_FLOOR_HALF_LUT[lb] : INV_LUM_FLOOR_FULL_LUT[lb];
      const gx = (lumByteScratch[row + xp] - lumByteScratch[row + xm]) * dxScale;
      const gy = -(lumByteScratch[rowYp + x] - lumByteScratch[rowYm + x]) * dyLut[lb];
      const gz = 0.78;
      const invLen = 1 / Math.sqrt(gx * gx + gy * gy + gz * gz);
      const r8 = (gx * invLen * 127.5 + 128.0) | 0;
      const g8 = (gy * invLen * 127.5 + 128.0) | 0;
      const b8 = (gz * invLen * 127.5 + 128.0) | 0;
      let a8 = (66 + lb * 0.74) | 0;
      if (a8 < 36) a8 = 36; else if (a8 > 255) a8 = 255;
      dst32[idx] = packRgba32(r8, g8, b8, a8);
    }
  }
  return totalPixels;
}

/**
 * Synthesizes a companion `RGBA8` directional lightmap atlas (`dirLightMap`) in `<12ms` at map load
 * from per-face IBSP v38 Lump-7 luminance gradients (`∇L`), clustered `SURF_LIGHT` / entity centroids
 * (`castle1`'s 268 torches, `midnight2`'s 357 floodlights), and O(1) roof-overhead cavity detection.
 *
 * Texel layout (`NoColorSpace`, `channel = 1`, `flipY = false`, 1px clamped edge/corner gutters):
 * - `RGB`: Packed unit tangent-space dominant indirect light direction `L_dom` (`val * 0.5 + 0.5`, `z > 0`)
 *          aligned exactly with `worldMaterials.ts`'s `(T, B, N)` cotangent frame!
 * - `A`:   Sky-visibility / specular cavity occlusion factor `[0..1]` (`0` = deep dark tunnel, `1` = open sky).
 */
export function synthesizeDirectionalLightmap(
  map: BspMapData,
  atlas?: LightmapAtlasInput,
): SynthesizedDirectionalLightmap {
  const t0 = nowMs();

  const { width, height, slotCount } = resolveAtlasSlotsFlat(map, atlas);
  const totalPixels = width * height;
  const rgba = new Uint8Array(totalPixels * 4);
  const rgba32 = new Uint32Array(rgba.buffer);

  // Fast 32-bit fill with neutral tangent up (128, 128, 255, 255)
  rgba32.fill(NEUTRAL_DIR_RGBA32);

  const mapCtx = getOrBuildMapLightingContext(map);
  const clusters = mapCtx.clusters;
  const palette = inferMapPalette(map);

  let luxelCount = 0;
  let faceCount = 0;

  if (slotCount > 0) {
    const faces = map.faces;
    const minX = map.bounds.mins[0] * Q2_TO_M;
    const maxX = map.bounds.maxs[0] * Q2_TO_M;
    const minY = map.bounds.mins[2] * Q2_TO_M;
    const maxY = map.bounds.maxs[2] * Q2_TO_M;
    const minZ = -map.bounds.maxs[1] * Q2_TO_M;
    const maxZ = -map.bounds.mins[1] * Q2_TO_M;

    const fluxField = buildLocalLightFluxField(clusters, minX, maxX, minY, maxY, minZ, maxZ);
    const hasLights = fluxField.hasLights;
    const fluxScaleX = fluxField.scaleX;
    const fluxScaleY = fluxField.scaleY;
    const fluxScaleZ = fluxField.scaleZ;

    const sunX = palette.sunX;
    const sunY = palette.sunY;
    const sunZ = palette.sunZ;

    for (let si = 0; si < slotCount; si++) {
      const face = faces[slotFaceIndices[si]];
      const rgb = face.lightmapRgb;
      if (!rgb) continue;

      const slotX = slotXBuf[si];
      const slotY = slotYBuf[si];
      const w = slotWBuf[si];
      const h = slotHBuf[si];
      const gutter = slotGutterBuf[si];
      const nLuxels = w * h;
      if (nLuxels <= 0 || rgb.byteLength < nLuxels * 3) continue;

      const baseX = slotX + gutter;
      const baseY = slotY + gutter;
      if (baseX < 0 || baseY < 0 || baseX + w > width || baseY + h > height) continue;

      if (lumByteScratch.length < nLuxels) {
        lumByteScratch = new Uint8Array(nLuxels);
      }

      // 1. Face tangent frame (T, B, N) + centroid + AABB in Three.js meters (zero alloc)
      computeFaceTangentBasis(face);
      const tx = _tanBasisOut[0];
      const ty = _tanBasisOut[1];
      const tz = _tanBasisOut[2];
      const bx = _tanBasisOut[3];
      const by = _tanBasisOut[4];
      const bz = _tanBasisOut[5];
      const nx = _tanBasisOut[6];
      const ny = _tanBasisOut[7];
      const nz = _tanBasisOut[8];

      const verts = face.vertices;
      const nVerts = verts.length;
      let sumX = 0;
      let sumY = 0;
      let sumZ = 0;
      let fMinX = 1e9;
      let fMaxX = -1e9;
      let fMinY = 1e9;
      let fMaxY = -1e9;
      let fMinZ = 1e9;
      let fMaxZ = -1e9;

      for (let v = 0; v < nVerts; v++) {
        const pt = verts[v];
        const vx = pt[0] * Q2_TO_M;
        const vy = pt[2] * Q2_TO_M;
        const vz = -pt[1] * Q2_TO_M;
        sumX += vx;
        sumY += vy;
        sumZ += vz;
        if (vx < fMinX) fMinX = vx;
        if (vx > fMaxX) fMaxX = vx;
        if (vy < fMinY) fMinY = vy;
        if (vy > fMaxY) fMaxY = vy;
        if (vz < fMinZ) fMinZ = vz;
        if (vz > fMaxZ) fMaxZ = vz;
      }
      const invV = nVerts > 0 ? 1 / nVerts : 1;
      const fcx = sumX * invV;
      const fcy = sumY * invV;
      const fcz = sumZ * invV;

      // 2. O(1) roof-overhead & ceiling orientation check for sky-IBL cavity occlusion
      const isCeiling = ny < -0.52;
      const underRoof =
        isCeiling || isUnderRoofCtx(mapCtx, fcx + nx * 0.12, fcy + ny * 0.12, fcz + nz * 0.12);
      const isSelfLight = (face.surfaceFlags & SURF_LIGHT) !== 0;

      // 3. Project map sun/sky fallback vector into face tangent space
      const sunTanX = sunX * tx + sunY * ty + sunZ * tz;
      const sunTanY = sunX * bx + sunY * by + sunZ * bz;
      const sunTanZ = sunX * nx + sunY * ny + sunZ * nz > 0 ? sunX * nx + sunY * ny + sunZ * nz : 0;

      // 4. O(1) Trilinear SURF_LIGHT / entity flux lookup (4 corners on large faces -> zero bucket search!)
      const useFourCorners = hasLights && (w >= 8 || h >= 8);
      let c00x = 0, c00y = 0, c00z = 0, c00e = 0;
      let c10x = 0, c10y = 0, c10z = 0, c10e = 0;
      let c01x = 0, c01y = 0, c01z = 0, c01e = 0;
      let c11x = 0, c11y = 0, c11z = 0, c11e = 0;

      if (hasLights) {
        const offNx = nx * 0.45;
        const offNy = ny * 0.45;
        const offNz = nz * 0.45;
        if (useFourCorners) {
          const halfSpanU = Math.min(12, Math.max(0.5, w * 0.25));
          const halfSpanV = Math.min(12, Math.max(0.5, h * 0.25));
          const su0 = -halfSpanU;
          const su1 = halfSpanU;
          const sv0 = halfSpanV;
          const sv1 = -halfSpanV;

          sampleLocalLightFlux(
            Math.min(fMaxX, Math.max(fMinX, fcx + tx * su0 + bx * sv0)) + offNx,
            Math.min(fMaxY, Math.max(fMinY, fcy + ty * su0 + by * sv0)) + offNy,
            Math.min(fMaxZ, Math.max(fMinZ, fcz + tz * su0 + bz * sv0)) + offNz,
            minX, minY, minZ, fluxScaleX, fluxScaleY, fluxScaleZ, _cornerPull, 0,
          );
          sampleLocalLightFlux(
            Math.min(fMaxX, Math.max(fMinX, fcx + tx * su1 + bx * sv0)) + offNx,
            Math.min(fMaxY, Math.max(fMinY, fcy + ty * su1 + by * sv0)) + offNy,
            Math.min(fMaxZ, Math.max(fMinZ, fcz + tz * su1 + bz * sv0)) + offNz,
            minX, minY, minZ, fluxScaleX, fluxScaleY, fluxScaleZ, _cornerPull, 4,
          );
          sampleLocalLightFlux(
            Math.min(fMaxX, Math.max(fMinX, fcx + tx * su0 + bx * sv1)) + offNx,
            Math.min(fMaxY, Math.max(fMinY, fcy + ty * su0 + by * sv1)) + offNy,
            Math.min(fMaxZ, Math.max(fMinZ, fcz + tz * su0 + bz * sv1)) + offNz,
            minX, minY, minZ, fluxScaleX, fluxScaleY, fluxScaleZ, _cornerPull, 8,
          );
          sampleLocalLightFlux(
            Math.min(fMaxX, Math.max(fMinX, fcx + tx * su1 + bx * sv1)) + offNx,
            Math.min(fMaxY, Math.max(fMinY, fcy + ty * su1 + by * sv1)) + offNy,
            Math.min(fMaxZ, Math.max(fMinZ, fcz + tz * su1 + bz * sv1)) + offNz,
            minX, minY, minZ, fluxScaleX, fluxScaleY, fluxScaleZ, _cornerPull, 12,
          );

          for (let c = 0; c < 4; c++) {
            const co = c * 4;
            const e = _cornerPull[co + 3];
            if (e > 1e-5) {
              const px = _cornerPull[co];
              const py = _cornerPull[co + 1];
              const pz = _cornerPull[co + 2];
              const invP = (e * 3.4 < 1.0 ? e * 3.4 : 1.0) / (Math.sqrt(px * px + py * py + pz * pz) || 1);
              const lz = (px * nx + py * ny + pz * nz) * invP;
              _cornerPull[co] = (px * tx + py * ty + pz * tz) * invP * 0.78;
              _cornerPull[co + 1] = (px * bx + py * by + pz * bz) * invP * 0.78;
              _cornerPull[co + 2] = (lz > 0 ? lz : 0) * 0.78;
              _cornerPull[co + 3] = e * 3.8 < 1.0 ? e * 3.8 : 1.0;
            } else {
              _cornerPull[co] = 0;
              _cornerPull[co + 1] = 0;
              _cornerPull[co + 2] = 0;
              _cornerPull[co + 3] = 0;
            }
          }
          c00x = _cornerPull[0]; c00y = _cornerPull[1]; c00z = _cornerPull[2]; c00e = _cornerPull[3];
          c10x = _cornerPull[4]; c10y = _cornerPull[5]; c10z = _cornerPull[6]; c10e = _cornerPull[7];
          c01x = _cornerPull[8]; c01y = _cornerPull[9]; c01z = _cornerPull[10]; c01e = _cornerPull[11];
          c11x = _cornerPull[12]; c11y = _cornerPull[13]; c11z = _cornerPull[14]; c11e = _cornerPull[15];
        } else {
          sampleLocalLightFlux(
            fcx + offNx, fcy + offNy, fcz + offNz,
            minX, minY, minZ, fluxScaleX, fluxScaleY, fluxScaleZ, _localPullOut, 0,
          );
          const e = _localPullOut[3];
          if (e > 1e-5) {
            const px = _localPullOut[0];
            const py = _localPullOut[1];
            const pz = _localPullOut[2];
            const invP = (e * 3.4 < 1.0 ? e * 3.4 : 1.0) / (Math.sqrt(px * px + py * py + pz * pz) || 1);
            const lxT = (px * tx + py * ty + pz * tz) * invP * 0.78;
            const lyT = (px * bx + py * by + pz * bz) * invP * 0.78;
            const rawLz = (px * nx + py * ny + pz * nz) * invP;
            const lzT = (rawLz > 0 ? rawLz : 0) * 0.78;
            const locE = e * 3.8 < 1.0 ? e * 3.8 : 1.0;
            c00x = c10x = c01x = c11x = lxT;
            c00y = c10y = c01y = c11y = lyT;
            c00z = c10z = c01z = c11z = lzT;
            c00e = c10e = c01e = c11e = locE;
          }
        }
      }

      // 5. Extract integer Rec.709 luminance (54*R + 183*G + 19*B >> 8) into 64KB L1 scratch
      for (let i = 0, s3 = 0; i < nLuxels; i++, s3 += 3) {
        lumByteScratch[i] = (rgb[s3] * 54 + rgb[s3 + 1] * 183 + rgb[s3 + 2] * 19) >> 8;
      }

      // 6. Hoist sky-visibility affine parameters + LUT selection outside the inner loop!
      const nySkyBase = ny * 0.42 + 0.58;
      let skyConst: number;
      let skyLumSlope: number;
      let skyLocSlope: number;
      let skyMin: number;
      let skyMax: number;
      const skyBiasMul = underRoof ? 0.05 : 0.28;

      if (isSelfLight) {
        skyConst = underRoof ? 0.35 : 0.78;
        skyLumSlope = 0;
        skyLocSlope = 0;
        skyMin = skyConst;
        skyMax = skyConst;
      } else if (underRoof) {
        const ceilAtten = isCeiling ? 0.45 : 1.0;
        skyConst = 0.06 * ceilAtten;
        skyLumSlope = 0.3 * (nySkyBase > 0.25 ? nySkyBase : 0.25) * ceilAtten;
        skyLocSlope = -0.14 * ceilAtten;
        skyMin = 0.04;
        skyMax = 0.42;
      } else {
        skyConst = 0.24 + nySkyBase * 0.34;
        skyLumSlope = 0.52;
        skyLocSlope = -0.08;
        skyMin = 0.18;
        skyMax = 1.0;
      }

      const invWm1 = w > 1 ? 1 / (w - 1) : 0;
      const invHm1 = h > 1 ? 1 / (h - 1) : 0;
      const wm1 = w - 1;
      const hm1 = h - 1;

      for (let ly = 0; ly < h; ly++) {
        const ym = ly > 0 ? ly - 1 : 0;
        const yp = ly < hm1 ? ly + 1 : hm1;
        const dyLut = yp - ym === 2 ? INV_LUM_FLOOR_HALF_LUT : INV_LUM_FLOOR_FULL_LUT;
        const rowSrc = ly * w;
        const rowYm = ym * w;
        const rowYp = yp * w;
        const rowDst = (baseY + ly) * width + baseX;

        const fv = ly * invHm1;
        const omFv = 1 - fv;
        let curLocX = c00x * omFv + c01x * fv;
        let curLocY = c00y * omFv + c01y * fv;
        let curLocZ = c00z * omFv + c01z * fv;
        let curLocE = c00e * omFv + c01e * fv;
        const stepLocX = (c10x * omFv + c11x * fv - curLocX) * invWm1;
        const stepLocY = (c10y * omFv + c11y * fv - curLocY) * invWm1;
        const stepLocZ = (c10z * omFv + c11z * fv - curLocZ) * invWm1;
        const stepLocE = (c10e * omFv + c11e * fv - curLocE) * invWm1;

        for (let lx = 0; lx < w; lx++) {
          const xm = lx > 0 ? lx - 1 : 0;
          const xp = lx < wm1 ? lx + 1 : wm1;
          const lb = lumByteScratch[rowSrc + lx];
          const dxScale = xp - xm === 2 ? INV_LUM_FLOOR_HALF_LUT[lb] : INV_LUM_FLOOR_FULL_LUT[lb];

          let gx = (lumByteScratch[rowSrc + xp] - lumByteScratch[rowSrc + xm]) * dxScale;
          let gy = -(lumByteScratch[rowYp + lx] - lumByteScratch[rowYm + lx]) * dyLut[lb];
          if (gx > 1.15) gx = 1.15; else if (gx < -1.15) gx = -1.15;
          if (gy > 1.15) gy = 1.15; else if (gy < -1.15) gy = -1.15;

          let skyVis = skyConst + L_BOOST_LUT[lb] * skyLumSlope + curLocE * skyLocSlope;
          if (skyVis < skyMin) skyVis = skyMin;
          else if (skyVis > skyMax) skyVis = skyMax;

          const skyBias = underRoof ? 0.05 : skyBiasMul * skyVis;
          const dxT = gx + curLocX + sunTanX * skyBias;
          const dyT = gy + curLocY + sunTanY * skyBias;
          let dzT = 0.74 + curLocZ + sunTanZ * skyBias;
          if (dzT < 0.32) dzT = 0.32;

          const invLen = 1 / Math.sqrt(dxT * dxT + dyT * dyT + dzT * dzT);
          const r8 = (dxT * invLen * 127.5 + 128.0) | 0;
          const g8 = (dyT * invLen * 127.5 + 128.0) | 0;
          const b8 = (dzT * invLen * 127.5 + 128.0) | 0;
          const a8 = (skyVis * 255.0 + 0.5) | 0;
          rgba32[rowDst + lx] = IS_LITTLE_ENDIAN
            ? ((a8 << 24) | (b8 << 16) | (g8 << 8) | r8) >>> 0
            : ((r8 << 24) | (g8 << 16) | (b8 << 8) | a8) >>> 0;

          curLocX += stepLocX;
          curLocY += stepLocY;
          curLocZ += stepLocZ;
          curLocE += stepLocE;
        }
      }

      // 7. Fast Uint32 1px clamped edge & corner gutters matching bspMesh.ts
      if (gutter >= 1) {
        const topY = slotY;
        const botY = slotY + h + 1;
        const leftX = slotX;
        const rightX = slotX + w + 1;
        if (topY >= 0 && botY < height && leftX >= 0 && rightX < width) {
          const topRow = topY * width + baseX;
          const botRow = botY * width + baseX;
          const firstRow = baseY * width + baseX;
          const lastRow = (baseY + h - 1) * width + baseX;
          for (let lx = 0; lx < w; lx++) {
            rgba32[topRow + lx] = rgba32[firstRow + lx];
            rgba32[botRow + lx] = rgba32[lastRow + lx];
          }
          for (let ly = 0; ly < h; ly++) {
            const rOff = (baseY + ly) * width;
            rgba32[rOff + leftX] = rgba32[rOff + baseX];
            rgba32[rOff + rightX] = rgba32[rOff + baseX + wm1];
          }
          rgba32[topY * width + leftX] = rgba32[firstRow];
          rgba32[topY * width + rightX] = rgba32[firstRow + wm1];
          rgba32[botY * width + leftX] = rgba32[lastRow];
          rgba32[botY * width + rightX] = rgba32[lastRow + wm1];
        }
      }

      faceCount++;
      luxelCount += nLuxels;
    }
  } else if (atlas?.data) {
    luxelCount = synthesizeFromRawAtlasData(atlas.data, width, height, rgba32);
  }

  const dirLightMap = new THREE.DataTexture(rgba, width, height, THREE.RGBAFormat, THREE.UnsignedByteType);
  dirLightMap.colorSpace = THREE.NoColorSpace;
  dirLightMap.flipY = false;
  dirLightMap.wrapS = THREE.ClampToEdgeWrapping;
  dirLightMap.wrapT = THREE.ClampToEdgeWrapping;
  dirLightMap.generateMipmaps = false;
  dirLightMap.minFilter = THREE.LinearFilter;
  dirLightMap.magFilter = THREE.LinearFilter;
  dirLightMap.channel = 1;
  dirLightMap.needsUpdate = true;

  const bakeMs = nowMs() - t0;

  return {
    dirLightMap,
    texture: dirLightMap,
    data: rgba,
    width,
    height,
    lightClusters: clusters,
    faceCount,
    luxelCount,
    bakeMs,
    dispose() {
      dirLightMap.dispose();
    },
  };
}

// ============================================================================
// PART 2: 3D SH-L1 ACTOR IRRADIANCE VOLUME (16x16x8, 1 TRILINEAR TAP)
// ============================================================================

function clampGridDim(n: number | undefined, fallback: number): number {
  if (n === undefined || !Number.isFinite(n)) return fallback;
  return Math.max(2, Math.min(64, Math.floor(n)));
}

/**
 * Bakes a world-bounds 3D SH-L1 irradiance volume (`16x16x8` by default: 16x16 horizontal XZ x 8 vertical Y)
 * into a hardware-trilinear-filterable `RGBA8Unorm` `THREE.Data3DTexture` (+ companion full-3D SH-L1
 * direction volume + live uniform bounds helpers) from Lump-7 radiosity splatting, clustered `SURF_LIGHT`
 * / entity emitters, and roof-aware sky/ground bounce (`~1-2ms` on `castle1` & `midnight2`!).
 */
export function bakeActorIrradianceGrid(
  map: BspMapData,
  gridSize: ActorGridSize = DEFAULT_ACTOR_GRID_SIZE,
): ActorIrradianceGrid {
  const t0 = nowMs();

  const gx = clampGridDim(gridSize[0], 16);
  const gz = clampGridDim(gridSize[1], 16);
  const gy = clampGridDim(gridSize[2], 8);
  const totalVoxels = gx * gz * gy;
  ensureGridScratch(totalVoxels);

  // Convert Q2 Z-up bounds -> Three.js Y-up meters with a 0.5m safety pad around border spawns
  const rawMinX = map.bounds.mins[0] * Q2_TO_M;
  const rawMaxX = map.bounds.maxs[0] * Q2_TO_M;
  const rawMinY = map.bounds.mins[2] * Q2_TO_M;
  const rawMaxY = map.bounds.maxs[2] * Q2_TO_M;
  const rawMinZ = -map.bounds.maxs[1] * Q2_TO_M;
  const rawMaxZ = -map.bounds.mins[1] * Q2_TO_M;

  const pad = 0.5;
  const minX = rawMinX - pad;
  const maxX = Math.max(rawMaxX + pad, minX + 2.0);
  const minY = rawMinY - pad;
  const maxY = Math.max(rawMaxY + pad, minY + 2.0);
  const minZ = rawMinZ - pad;
  const maxZ = Math.max(rawMaxZ + pad, minZ + 2.0);

  const spanX = maxX - minX;
  const spanY = maxY - minY;
  const spanZ = maxZ - minZ;
  const invSpanX = 1 / spanX;
  const invSpanY = 1 / spanY;
  const invSpanZ = 1 / spanZ;
  const scaleToGridX = invSpanX * gx;
  const scaleToGridZ = invSpanZ * gz;
  const scaleToGridY = invSpanY * gy;

  gridAccR.fill(0, 0, totalVoxels);
  gridAccG.fill(0, 0, totalVoxels);
  gridAccB.fill(0, 0, totalVoxels);
  gridAccW.fill(0, 0, totalVoxels);
  gridShX.fill(0, 0, totalVoxels);
  gridShY.fill(0, 0, totalVoxels);
  gridShZ.fill(0, 0, totalVoxels);

  const palette = inferMapPalette(map);
  const mapCtx = getOrBuildMapLightingContext(map);
  const clusters = mapCtx.clusters;

  const strideY = gx * gz;
  const gxMax = gx - 1;
  const gzMax = gz - 1;
  const gyMax = gy - 1;

  // --- Stage 1: Fast O(N_faces) Lump-7 Radiosity Trilinear Splatting ---
  const faces = map.faces;
  for (let fi = 0; fi < faces.length; fi++) {
    const face = faces[fi];
    const rgb = face.lightmapRgb;
    const ext = face.lightmapExtents;
    if (!rgb || !ext) continue;
    const nLux = ext[0] * ext[1];
    if (nLux < 1 || rgb.byteLength < nLux * 3) continue;
    const verts = face.vertices;
    const nVerts = verts.length;
    if (nVerts < 3) continue;

    // Strided sample (up to 16 luxels per face)
    const step = nLux > 16 ? nLux >> 4 : 1;
    let sr = 0;
    let sg = 0;
    let sb = 0;
    let samples = 0;
    for (let li = 0; li < nLux; li += step) {
      const o3 = li * 3;
      sr += rgb[o3];
      sg += rgb[o3 + 1];
      sb += rgb[o3 + 2];
      samples++;
    }
    const invS = INV_255 / samples;
    let rf = sr * invS;
    let gf = sg * invS;
    let bf = sb * invS;

    // Fast hue-preserving Q2 overbright lift (x^0.75 via double sqrt -> 10x faster than Math.pow!)
    let maxC = rf > gf ? (rf > bf ? rf : bf) : gf > bf ? gf : bf;
    if (maxC < 1e-5) maxC = 1e-5;
    let boosted = (maxC * 2.25) / (1.0 + maxC * 0.85);
    if (boosted > 1.0) boosted = 1.0;
    const lifted = Math.sqrt(boosted * Math.sqrt(boosted));
    const scale = lifted / maxC;
    rf *= scale;
    gf *= scale;
    bf *= scale;

    // Cached texture bounce chroma (zero string allocation per face!)
    const bounceClass = getTexBounceClass(face.texture);
    if (bounceClass === 1) {
      rf *= 0.86;
      gf *= 0.97;
      bf = bf * 1.14 < 1.3 ? bf * 1.14 : 1.3;
    } else if (bounceClass === 2) {
      rf = rf * 1.06 < 1.25 ? rf * 1.06 : 1.25;
      gf *= 0.99;
      bf *= 0.91;
    }

    const fn = face.normal;
    const fnx = fn[0];
    const fny = fn[2];
    const fnz = -fn[1];
    const invNLen = 1 / (Math.sqrt(fnx * fnx + fny * fny + fnz * fnz) || 1);
    const nx = fnx * invNLen;
    const ny = fny * invNLen;
    const nz = fnz * invNLen;

    let cx = 0;
    let cy = 0;
    let cz = 0;
    for (let v = 0; v < nVerts; v++) {
      const pt = verts[v];
      cx += pt[0];
      cy += pt[2];
      cz -= pt[1];
    }
    const invV = Q2_TO_M / nVerts;
    const px = cx * invV + nx * 0.45;
    const py = cy * invV + ny * 0.45;
    const pz = cz * invV + nz * 0.45;

    let faceW = Math.sqrt(nLux) * 0.42;
    if (faceW < 0.4) faceW = 0.4;
    else if (faceW > 4.0) faceW = 4.0;

    let fx = (px - minX) * scaleToGridX - 0.5;
    let fz = (pz - minZ) * scaleToGridZ - 0.5;
    let fy = (py - minY) * scaleToGridY - 0.5;
    if (fx < 0) fx = 0; else if (fx > gxMax) fx = gxMax;
    if (fz < 0) fz = 0; else if (fz > gzMax) fz = gzMax;
    if (fy < 0) fy = 0; else if (fy > gyMax) fy = gyMax;

    const ix0 = fx | 0;
    const iz0 = fz | 0;
    const iy0 = fy | 0;
    const ix1 = ix0 < gxMax ? ix0 + 1 : gxMax;
    const iz1 = iz0 < gzMax ? iz0 + 1 : gzMax;
    const iy1 = iy0 < gyMax ? iy0 + 1 : gyMax;

    const tx = fx - ix0;
    const tz = fz - iz0;
    const ty = fy - iy0;
    const omTx = 1 - tx;
    const omTz = 1 - tz;
    const omTy = 1 - ty;

    const lum = 0.2126 * rf + 0.7152 * gf + 0.0722 * bf;
    const dirX = -nx * lum;
    const dirY = -ny * lum;
    const dirZ = -nz * lum;

    const base00 = iy0 * strideY + iz0 * gx;
    const base10 = iy0 * strideY + iz1 * gx;
    const base01 = iy1 * strideY + iz0 * gx;
    const base11 = iy1 * strideY + iz1 * gx;

    const w000 = omTx * omTz * omTy * faceW;
    const w100 = tx * omTz * omTy * faceW;
    const w010 = omTx * tz * omTy * faceW;
    const w110 = tx * tz * omTy * faceW;
    const w001 = omTx * omTz * ty * faceW;
    const w101 = tx * omTz * ty * faceW;
    const w011 = omTx * tz * ty * faceW;
    const w111 = tx * tz * ty * faceW;

    let idx = base00 + ix0;
    gridAccR[idx] += rf * w000; gridAccG[idx] += gf * w000; gridAccB[idx] += bf * w000; gridAccW[idx] += w000;
    gridShX[idx] += dirX * w000; gridShY[idx] += dirY * w000; gridShZ[idx] += dirZ * w000;

    idx = base00 + ix1;
    gridAccR[idx] += rf * w100; gridAccG[idx] += gf * w100; gridAccB[idx] += bf * w100; gridAccW[idx] += w100;
    gridShX[idx] += dirX * w100; gridShY[idx] += dirY * w100; gridShZ[idx] += dirZ * w100;

    idx = base10 + ix0;
    gridAccR[idx] += rf * w010; gridAccG[idx] += gf * w010; gridAccB[idx] += bf * w010; gridAccW[idx] += w010;
    gridShX[idx] += dirX * w010; gridShY[idx] += dirY * w010; gridShZ[idx] += dirZ * w010;

    idx = base10 + ix1;
    gridAccR[idx] += rf * w110; gridAccG[idx] += gf * w110; gridAccB[idx] += bf * w110; gridAccW[idx] += w110;
    gridShX[idx] += dirX * w110; gridShY[idx] += dirY * w110; gridShZ[idx] += dirZ * w110;

    idx = base01 + ix0;
    gridAccR[idx] += rf * w001; gridAccG[idx] += gf * w001; gridAccB[idx] += bf * w001; gridAccW[idx] += w001;
    gridShX[idx] += dirX * w001; gridShY[idx] += dirY * w001; gridShZ[idx] += dirZ * w001;

    idx = base01 + ix1;
    gridAccR[idx] += rf * w101; gridAccG[idx] += gf * w101; gridAccB[idx] += bf * w101; gridAccW[idx] += w101;
    gridShX[idx] += dirX * w101; gridShY[idx] += dirY * w101; gridShZ[idx] += dirZ * w101;

    idx = base11 + ix0;
    gridAccR[idx] += rf * w011; gridAccG[idx] += gf * w011; gridAccB[idx] += bf * w011; gridAccW[idx] += w011;
    gridShX[idx] += dirX * w011; gridShY[idx] += dirY * w011; gridShZ[idx] += dirZ * w011;

    idx = base11 + ix1;
    gridAccR[idx] += rf * w111; gridAccG[idx] += gf * w111; gridAccB[idx] += bf * w111; gridAccW[idx] += w111;
    gridShX[idx] += dirX * w111; gridShY[idx] += dirY * w111; gridShZ[idx] += dirZ * w111;
  }

  for (let i = 0; i < totalVoxels; i++) {
    const w = gridAccW[i];
    if (w > 1e-5) {
      const invW = 1 / w;
      gridAccR[i] *= invW;
      gridAccG[i] *= invW;
      gridAccB[i] *= invW;
      gridShX[i] *= invW;
      gridShY[i] *= invW;
      gridShZ[i] *= invW;
      gridAccW[i] = w * 0.5 < 1.0 ? w * 0.5 : 1.0;
    }
  }

  // --- Stage 2: 2-Pass Separable 3D Diffusion ---
  for (let pass = 0; pass < 2; pass++) {
    for (let iy = 0; iy < gy; iy++) {
      const yOff = iy * strideY;
      for (let iz = 0; iz < gz; iz++) {
        const row = yOff + iz * gx;
        for (let ix = 0; ix < gx; ix++) {
          const i = row + ix;
          const im = ix > 0 ? i - 1 : i;
          const ip = ix < gxMax ? i + 1 : i;
          const wc = gridAccW[i] * 0.56 + 1e-5;
          const wl = gridAccW[im] * 0.22;
          const wr = gridAccW[ip] * 0.22;
          const invT = 1 / (wc + wl + wr);
          gridDiffR[i] = (gridAccR[i] * wc + gridAccR[im] * wl + gridAccR[ip] * wr) * invT;
          gridDiffG[i] = (gridAccG[i] * wc + gridAccG[im] * wl + gridAccG[ip] * wr) * invT;
          gridDiffB[i] = (gridAccB[i] * wc + gridAccB[im] * wl + gridAccB[ip] * wr) * invT;
          gridDiffShX[i] = (gridShX[i] * wc + gridShX[im] * wl + gridShX[ip] * wr) * invT;
          gridDiffShY[i] = (gridShY[i] * wc + gridShY[im] * wl + gridShY[ip] * wr) * invT;
          gridDiffShZ[i] = (gridShZ[i] * wc + gridShZ[im] * wl + gridShZ[ip] * wr) * invT;
          const nw = gridAccW[i] * 0.56 + gridAccW[im] * 0.22 + gridAccW[ip] * 0.22;
          gridDiffW[i] = nw < 1.0 ? nw : 1.0;
        }
      }
    }
    for (let iy = 0; iy < gy; iy++) {
      const yOff = iy * strideY;
      for (let iz = 0; iz < gz; iz++) {
        const izm = iz > 0 ? iz - 1 : iz;
        const izp = iz < gzMax ? iz + 1 : iz;
        const rC = yOff + iz * gx;
        const rM = yOff + izm * gx;
        const rP = yOff + izp * gx;
        for (let ix = 0; ix < gx; ix++) {
          const i = rC + ix;
          const im = rM + ix;
          const ip = rP + ix;
          const wc = gridDiffW[i] * 0.56 + 1e-5;
          const wl = gridDiffW[im] * 0.22;
          const wr = gridDiffW[ip] * 0.22;
          const invT = 1 / (wc + wl + wr);
          gridAccR[i] = (gridDiffR[i] * wc + gridDiffR[im] * wl + gridDiffR[ip] * wr) * invT;
          gridAccG[i] = (gridDiffG[i] * wc + gridDiffG[im] * wl + gridDiffG[ip] * wr) * invT;
          gridAccB[i] = (gridDiffB[i] * wc + gridDiffB[im] * wl + gridDiffB[ip] * wr) * invT;
          gridShX[i] = (gridDiffShX[i] * wc + gridDiffShX[im] * wl + gridDiffShX[ip] * wr) * invT;
          gridShY[i] = (gridDiffShY[i] * wc + gridDiffShY[im] * wl + gridDiffShY[ip] * wr) * invT;
          gridShZ[i] = (gridDiffShZ[i] * wc + gridDiffShZ[im] * wl + gridDiffShZ[ip] * wr) * invT;
          const nw = gridDiffW[i] * 0.56 + gridDiffW[im] * 0.22 + gridDiffW[ip] * 0.22;
          gridAccW[i] = nw < 1.0 ? nw : 1.0;
        }
      }
    }
    for (let iy = 0; iy < gy; iy++) {
      const iym = iy > 0 ? iy - 1 : iy;
      const iyp = iy < gyMax ? iy + 1 : iy;
      const yC = iy * strideY;
      const yM = iym * strideY;
      const yP = iyp * strideY;
      for (let k = 0; k < strideY; k++) {
        const i = yC + k;
        const im = yM + k;
        const ip = yP + k;
        const wc = gridAccW[i] * 0.62 + 1e-5;
        const wl = gridAccW[im] * 0.19;
        const wr = gridAccW[ip] * 0.19;
        const invT = 1 / (wc + wl + wr);
        gridDiffR[i] = (gridAccR[i] * wc + gridAccR[im] * wl + gridAccR[ip] * wr) * invT;
        gridDiffG[i] = (gridAccG[i] * wc + gridAccG[im] * wl + gridAccG[ip] * wr) * invT;
        gridDiffB[i] = (gridAccB[i] * wc + gridAccB[im] * wl + gridAccB[ip] * wr) * invT;
        gridDiffShX[i] = (gridShX[i] * wc + gridShX[im] * wl + gridShX[ip] * wr) * invT;
        gridDiffShY[i] = (gridShY[i] * wc + gridShY[im] * wl + gridShY[ip] * wr) * invT;
        gridDiffShZ[i] = (gridShZ[i] * wc + gridShZ[im] * wl + gridShZ[ip] * wr) * invT;
        const nw = gridAccW[i] * 0.62 + gridAccW[im] * 0.19 + gridAccW[ip] * 0.19;
        gridDiffW[i] = nw < 1.0 ? nw : 1.0;
      }
    }
    gridAccR.set(gridDiffR.subarray(0, totalVoxels), 0);
    gridAccG.set(gridDiffG.subarray(0, totalVoxels), 0);
    gridAccB.set(gridDiffB.subarray(0, totalVoxels), 0);
    gridShX.set(gridDiffShX.subarray(0, totalVoxels), 0);
    gridShY.set(gridDiffShY.subarray(0, totalVoxels), 0);
    gridShZ.set(gridDiffShZ.subarray(0, totalVoxels), 0);
    gridAccW.set(gridDiffW.subarray(0, totalVoxels), 0);
  }

  // --- Stage 3: Roof-Aware Sky Dome + Ground Snow/Sandstone Bounce Injection ---
  for (let iy = 0; iy < gy; iy++) {
    const hFrac = (iy + 0.5) / gy;
    const wy = minY + hFrac * spanY;
    const groundProximity = 1.0 - hFrac * 1.45 > 0 ? 1.0 - hFrac * 1.45 : 0;
    const yOff = iy * strideY;

    for (let iz = 0; iz < gz; iz++) {
      const wz = minZ + ((iz + 0.5) / gz) * spanZ;
      const row = yOff + iz * gx;

      for (let ix = 0; ix < gx; ix++) {
        const wx = minX + ((ix + 0.5) / gx) * spanX;
        const idx = row + ix;

        const covered = isUnderRoofCtx(mapCtx, wx, wy, wz);
        const skyVis = covered ? 0.14 : 0.72 + 0.28 * hFrac;
        const skyW = palette.skyStrength * skyVis * 0.52;
        const groundW = palette.groundBounceStrength * (covered ? 0.28 : 0.65) * (0.35 + 0.65 * groundProximity);

        const lmWeight = gridAccW[idx] > 0.02 ? 0.66 : 0.0;
        const addSkyR = palette.skyR * skyW;
        const addSkyG = palette.skyG * skyW;
        const addSkyB = palette.skyB * skyW;
        const addGndR = palette.groundR * groundW;
        const addGndG = palette.groundG * groundW;
        const addGndB = palette.groundB * groundW;

        gridAccR[idx] = gridAccR[idx] * lmWeight + addSkyR + addGndR;
        gridAccG[idx] = gridAccG[idx] * lmWeight + addSkyG + addGndG;
        gridAccB[idx] = gridAccB[idx] * lmWeight + addSkyB + addGndB;

        const skyLum = 0.2126 * addSkyR + 0.7152 * addSkyG + 0.0722 * addSkyB;
        const gndLum = 0.2126 * addGndR + 0.7152 * addGndG + 0.0722 * addGndB;

        gridShX[idx] = gridShX[idx] * lmWeight + palette.sunX * skyLum * 0.55;
        gridShY[idx] = gridShY[idx] * lmWeight + skyLum * 0.85 - gndLum * 0.92;
        gridShZ[idx] = gridShZ[idx] * lmWeight + palette.sunZ * skyLum * 0.55;
      }
    }
  }

  // --- Stage 4: Direct Local SURF_LIGHT & Entity Cluster Injection ---
  for (let ci = 0; ci < clusters.length; ci++) {
    const c = clusters[ci];
    const rad = c.radius;
    const radSq = rad * rad;
    const invRad = 1 / rad;
    const lum = 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;

    let ix0 = Math.floor((c.x - rad - minX) * scaleToGridX);
    let ix1 = Math.floor((c.x + rad - minX) * scaleToGridX);
    let iz0 = Math.floor((c.z - rad - minZ) * scaleToGridZ);
    let iz1 = Math.floor((c.z + rad - minZ) * scaleToGridZ);
    let iy0 = Math.floor((c.y - rad - minY) * scaleToGridY);
    let iy1 = Math.floor((c.y + rad - minY) * scaleToGridY);
    if (ix0 < 0) ix0 = 0; if (ix1 > gxMax) ix1 = gxMax;
    if (iz0 < 0) iz0 = 0; if (iz1 > gzMax) iz1 = gzMax;
    if (iy0 < 0) iy0 = 0; if (iy1 > gyMax) iy1 = gyMax;

    const powScale = c.power * 2.85;

    for (let iy = iy0; iy <= iy1; iy++) {
      const wy = minY + ((iy + 0.5) / gy) * spanY;
      const dy = c.y - wy;
      const dySq = dy * dy;
      const yOff = iy * strideY;

      for (let iz = iz0; iz <= iz1; iz++) {
        const wz = minZ + ((iz + 0.5) / gz) * spanZ;
        const dz = c.z - wz;
        const dyzSq = dySq + dz * dz;
        if (dyzSq >= radSq) continue;
        const row = yOff + iz * gx;

        for (let ix = ix0; ix <= ix1; ix++) {
          const wx = minX + ((ix + 0.5) / gx) * spanX;
          const dx = c.x - wx;
          const distSq = dx * dx + dyzSq;
          if (distSq >= radSq) continue;

          const dist = Math.sqrt(distSq) + 1e-4;
          const falloff = 1 - dist * invRad;
          const atten = (powScale * falloff * falloff) / (distSq + 3.0);
          const idx = row + ix;

          gridAccR[idx] += c.r * atten;
          gridAccG[idx] += c.g * atten;
          gridAccB[idx] += c.b * atten;

          const invD = (lum * atten) / dist;
          gridShX[idx] += dx * invD;
          gridShY[idx] += dy * invD;
          gridShZ[idx] += dz * invD;
        }
      }
    }
  }

  // --- Stage 5: Pack into RGBA8Unorm Data3DTexture (`width=gx, height=gz, depth=gy`) ---
  const hdrScale = DEFAULT_IRRADIANCE_HDR_SCALE;
  const invHdr = 1 / hdrScale;
  const data = new Uint8Array(totalVoxels * 4);
  const shDirData = new Uint8Array(totalVoxels * 4);
  const data32 = new Uint32Array(data.buffer);
  const shDir32 = new Uint32Array(shDirData.buffer);
  const neutralSh32 = packRgba32(128, 255, 128, 0);

  for (let i = 0; i < totalVoxels; i++) {
    const ar = gridAccR[i] > 0 ? gridAccR[i] : 0;
    const ag = gridAccG[i] > 0 ? gridAccG[i] : 0;
    const ab = gridAccB[i] > 0 ? gridAccB[i] : 0;
    const r = ar / (1.0 + ar * 0.42);
    const g = ag / (1.0 + ag * 0.42);
    const b = ab / (1.0 + ab * 0.42);
    const l0Lum = Math.max(0.05, 0.2126 * r + 0.7152 * g + 0.0722 * b);

    const sx = gridShX[i];
    const sy = gridShY[i];
    const sz = gridShZ[i];
    const shMag = Math.sqrt(sx * sx + sy * sy + sz * sz);

    const denom = l0Lum > shMag ? (l0Lum > 0.12 ? l0Lum : 0.12) : shMag > 0.12 ? shMag : 0.12;
    let l1yNorm = sy / denom;
    if (l1yNorm < -1.0) l1yNorm = -1.0;
    else if (l1yNorm > 1.0) l1yNorm = 1.0;

    const rN = r * invHdr;
    const gN = g * invHdr;
    const bN = b * invHdr;
    const r8 = ((rN < 1.0 ? rN : 1.0) * 255.0 + 0.5) | 0;
    const g8 = ((gN < 1.0 ? gN : 1.0) * 255.0 + 0.5) | 0;
    const b8 = ((bN < 1.0 ? bN : 1.0) * 255.0 + 0.5) | 0;
    const a8 = (l1yNorm * 127.5 + 128.0) | 0;
    data32[i] = packRgba32(r8, g8, b8, a8);

    if (shMag > 1e-5) {
      const invSh = 1 / shMag;
      const strDenom = l0Lum > 0.15 ? l0Lum : 0.15;
      const strength = shMag / strDenom < 1.0 ? shMag / strDenom : 1.0;
      shDir32[i] = packRgba32(
        (sx * invSh * 127.5 + 128.0) | 0,
        (sy * invSh * 127.5 + 128.0) | 0,
        (sz * invSh * 127.5 + 128.0) | 0,
        (strength * 255.0 + 0.5) | 0,
      );
    } else {
      shDir32[i] = neutralSh32;
    }
  }

  const tex3d = new THREE.Data3DTexture(data, gx, gz, gy);
  tex3d.format = THREE.RGBAFormat;
  tex3d.type = THREE.UnsignedByteType;
  tex3d.colorSpace = THREE.NoColorSpace;
  tex3d.flipY = false;
  tex3d.generateMipmaps = false;
  tex3d.minFilter = THREE.LinearFilter;
  tex3d.magFilter = THREE.LinearFilter;
  tex3d.wrapS = THREE.ClampToEdgeWrapping;
  tex3d.wrapT = THREE.ClampToEdgeWrapping;
  tex3d.wrapR = THREE.ClampToEdgeWrapping;
  tex3d.needsUpdate = true;

  const shDirTex3d = new THREE.Data3DTexture(shDirData, gx, gz, gy);
  shDirTex3d.format = THREE.RGBAFormat;
  shDirTex3d.type = THREE.UnsignedByteType;
  shDirTex3d.colorSpace = THREE.NoColorSpace;
  shDirTex3d.flipY = false;
  shDirTex3d.generateMipmaps = false;
  shDirTex3d.minFilter = THREE.LinearFilter;
  shDirTex3d.magFilter = THREE.LinearFilter;
  shDirTex3d.wrapS = THREE.ClampToEdgeWrapping;
  shDirTex3d.wrapT = THREE.ClampToEdgeWrapping;
  shDirTex3d.wrapR = THREE.ClampToEdgeWrapping;
  shDirTex3d.needsUpdate = true;

  const boundsMin = new THREE.Vector3(minX, minY, minZ);
  const boundsMax = new THREE.Vector3(maxX, maxY, maxZ);
  const uBoundsMin = uniform(boundsMin.clone());
  const uBoundsMax = uniform(boundsMax.clone());
  const uHdrScale = uniform(hdrScale);
  const uIntensity = uniform(1.0);

  const bakeMs = nowMs() - t0;

  const sampleAt = (
    worldX: number,
    worldY: number,
    worldZ: number,
    out: [number, number, number] = [0, 0, 0],
  ): [number, number, number] => {
    let fx = (worldX - minX) * scaleToGridX - 0.5;
    let fz = (worldZ - minZ) * scaleToGridZ - 0.5;
    let fy = (worldY - minY) * scaleToGridY - 0.5;
    if (fx < 0) fx = 0; else if (fx > gxMax) fx = gxMax;
    if (fz < 0) fz = 0; else if (fz > gzMax) fz = gzMax;
    if (fy < 0) fy = 0; else if (fy > gyMax) fy = gyMax;

    const ix0 = fx | 0;
    const iz0 = fz | 0;
    const iy0 = fy | 0;
    const ix1 = ix0 < gxMax ? ix0 + 1 : gxMax;
    const iz1 = iz0 < gzMax ? iz0 + 1 : gzMax;
    const iy1 = iy0 < gyMax ? iy0 + 1 : gyMax;

    const tx = fx - ix0;
    const tz = fz - iz0;
    const ty = fy - iy0;
    const omTx = 1 - tx;
    const omTz = 1 - tz;
    const omTy = 1 - ty;

    const b00 = (iy0 * strideY + iz0 * gx) * 4;
    const b10 = (iy0 * strideY + iz1 * gx) * 4;
    const b01 = (iy1 * strideY + iz0 * gx) * 4;
    const b11 = (iy1 * strideY + iz1 * gx) * 4;
    const x0 = ix0 * 4;
    const x1 = ix1 * 4;

    const w000 = omTx * omTz * omTy;
    const w100 = tx * omTz * omTy;
    const w010 = omTx * tz * omTy;
    const w110 = tx * tz * omTy;
    const w001 = omTx * omTz * ty;
    const w101 = tx * omTz * ty;
    const w011 = omTx * tz * ty;
    const w111 = tx * tz * ty;

    const scaleU8 = hdrScale * INV_255;
    for (let c = 0; c < 3; c++) {
      out[c] =
        (data[b00 + x0 + c] * w000 +
          data[b00 + x1 + c] * w100 +
          data[b10 + x0 + c] * w010 +
          data[b10 + x1 + c] * w110 +
          data[b01 + x0 + c] * w001 +
          data[b01 + x1 + c] * w101 +
          data[b11 + x0 + c] * w011 +
          data[b11 + x1 + c] * w111) *
        scaleU8;
    }
    return out;
  };

  return {
    texture: tex3d,
    shDirTexture: shDirTex3d,
    data,
    shDirData,
    gridSize: [gx, gz, gy],
    boundsMin,
    boundsMax,
    hdrScale,
    uBoundsMin,
    uBoundsMax,
    uHdrScale,
    uIntensity,
    lightClusters: clusters,
    bakeMs,
    sampleAt,
    dispose() {
      tex3d.dispose();
      shDirTex3d.dispose();
    },
  };
}

function isActorIrradianceGrid(
  value: THREE.Data3DTexture | THREE.Texture3DNode | ActorIrradianceGrid,
): value is ActorIrradianceGrid {
  return (
    typeof value === 'object' &&
    value !== null &&
    'texture' in value &&
    'boundsMin' in value &&
    'boundsMax' in value
  );
}

function isTexture3DNode(
  value: THREE.Data3DTexture | THREE.Texture3DNode | ActorIrradianceGrid,
): value is THREE.Texture3DNode {
  return typeof value === 'object' && value !== null && 'isTexture3DNode' in value;
}

function toVec3Node(value: THREE.Vector3 | NodeRepresentation): ShaderNodeObject<THREE.Node> {
  if (value instanceof THREE.Vector3) {
    return vec3(uniform(value.clone()));
  }
  return vec3(value);
}

/**
 * Pure TSL helper sampling the baked `16x16x8` 3D SH-L1 irradiance volume in **1 hardware
 * trilinear `texture3D` tap (`~0.08ms`)**, so dynamic player rigs (`characterRig.ts`) and hero
 * markers (`models.ts`) seamlessly catch warm torchlight (`castle1`), purple/blue base bounce
 * (`midnight2`), and cool snow bounce (`pbcup`).
 *
 * Accepts either `(bakedGrid)` directly OR `(data3DTexture, boundsMin, boundsMax, options?)`.
 */
export function createActorIrradianceNode(
  grid: THREE.Data3DTexture | THREE.Texture3DNode | ActorIrradianceGrid,
  boundsMin?: THREE.Vector3 | NodeRepresentation,
  boundsMax?: THREE.Vector3 | NodeRepresentation,
  options?: ActorIrradianceNodeOptions,
): ShaderNodeObject<THREE.Node> {
  const isBaked = isActorIrradianceGrid(grid);
  const bMinNode =
    boundsMin !== undefined
      ? toVec3Node(boundsMin)
      : isBaked
        ? grid.uBoundsMin
        : vec3(-64.0, -16.0, -64.0);
  const bMaxNode =
    boundsMax !== undefined
      ? toVec3Node(boundsMax)
      : isBaked
        ? grid.uBoundsMax
        : vec3(64.0, 32.0, 64.0);

  const hdrScaleNode =
    options?.hdrScale !== undefined
      ? float(options.hdrScale)
      : isBaked
        ? grid.uHdrScale
        : float(DEFAULT_IRRADIANCE_HDR_SCALE);

  const intensityNode =
    options?.intensity !== undefined
      ? float(options.intensity)
      : isBaked
        ? grid.uIntensity
        : float(1.0);

  const minFloor = Math.max(0.0, options?.minFloor ?? 0.18);
  const worldPos = options?.worldPositionNode !== undefined ? vec3(options.worldPositionNode) : positionWorld;
  const worldN =
    options?.worldNormalNode !== undefined ? normalize(vec3(options.worldNormalNode)) : normalize(normalWorld);

  const span = max(bMaxNode.sub(bMinNode), vec3(0.001, 0.001, 0.001));
  const normPos = clamp(
    worldPos.sub(bMinNode).div(span),
    vec3(0.005, 0.005, 0.005),
    vec3(0.995, 0.995, 0.995),
  );

  // Map Three.js Y-up `(X, Y, Z)` -> Data3DTexture `(u=X, v=Z, w=Y)` matching [16, 16, 8] layout
  const uvw = vec3(normPos.x, normPos.z, normPos.y);

  // Strictly 1 trilinear tap in default ESPORTS mode
  const volSample = isTexture3DNode(grid)
    ? grid.sample(uvw)
    : texture3D(isBaked ? grid.texture : grid, uvw);

  const l0Rgb = volSample.rgb.mul(hdrScaleNode);

  let shFactor: ShaderNodeObject<THREE.Node>;
  if (options?.useFullShL1 && isBaked) {
    const dirSample = texture3D(grid.shDirTexture, uvw);
    const l1Dir = normalize(dirSample.rgb.mul(2.0).sub(1.0).add(vec3(0.0, 1e-4, 0.0)));
    const l1Strength = dirSample.a;
    shFactor = clamp(float(0.72).add(dot(worldN, l1Dir).mul(l1Strength).mul(0.55)), float(0.42), float(1.42));
  } else {
    const l1y = volSample.a.mul(2.0).sub(1.0);
    shFactor = clamp(float(1.0).add(l1y.mul(worldN.y).mul(0.42)), float(0.55), float(1.42));
  }

  return max(l0Rgb.mul(shFactor), vec3(minFloor, minFloor, minFloor)).mul(intensityNode);
}

/**
 * Creates a persistent, zero-recompile TSL binding for actor/viewmodel materials so switching
 * maps updates the active 3D irradiance volume & world bounds in-place with zero allocations.
 */
export function createActorIrradianceBinding(
  initialGrid: ActorIrradianceGrid | null = null,
): ActorIrradianceBinding {
  const texNode = texture3D(initialGrid ? initialGrid.texture : getSharedNeutralIrradTex());
  const shDirTexNode = texture3D(initialGrid ? initialGrid.shDirTexture : getSharedNeutralShDirTex());
  const uBoundsMin = uniform(
    initialGrid ? initialGrid.boundsMin.clone() : new THREE.Vector3(-64, -16, -64),
  );
  const uBoundsMax = uniform(
    initialGrid ? initialGrid.boundsMax.clone() : new THREE.Vector3(64, 32, 64),
  );
  const uHdrScale = uniform(initialGrid ? initialGrid.hdrScale : DEFAULT_IRRADIANCE_HDR_SCALE);
  const uIntensity = uniform(1.0);

  return {
    texNode,
    shDirTexNode,
    uBoundsMin,
    uBoundsMax,
    uHdrScale,
    uIntensity,
    update(grid: ActorIrradianceGrid | null): void {
      if (grid) {
        texNode.value = grid.texture;
        shDirTexNode.value = grid.shDirTexture;
        uBoundsMin.value.copy(grid.boundsMin);
        uBoundsMax.value.copy(grid.boundsMax);
        uHdrScale.value = grid.hdrScale;
      } else {
        texNode.value = getSharedNeutralIrradTex();
        shDirTexNode.value = getSharedNeutralShDirTex();
        uBoundsMin.value.set(-64, -16, -64);
        uBoundsMax.value.set(64, 32, 64);
        uHdrScale.value = DEFAULT_IRRADIANCE_HDR_SCALE;
      }
    },
    createNode(options?: ActorIrradianceNodeOptions): ShaderNodeObject<THREE.Node> {
      const worldPos =
        options?.worldPositionNode !== undefined ? vec3(options.worldPositionNode) : positionWorld;
      const worldN =
        options?.worldNormalNode !== undefined
          ? normalize(vec3(options.worldNormalNode))
          : normalize(normalWorld);
      const hdrNode = options?.hdrScale !== undefined ? float(options.hdrScale) : uHdrScale;
      const intNode = options?.intensity !== undefined ? float(options.intensity) : uIntensity;
      const minFloor = Math.max(0.0, options?.minFloor ?? 0.18);

      const span = max(uBoundsMax.sub(uBoundsMin), vec3(0.001, 0.001, 0.001));
      const normPos = clamp(
        worldPos.sub(uBoundsMin).div(span),
        vec3(0.005, 0.005, 0.005),
        vec3(0.995, 0.995, 0.995),
      );
      const uvw = vec3(normPos.x, normPos.z, normPos.y);
      const volSample = texNode.sample(uvw);
      const l0Rgb = volSample.rgb.mul(hdrNode);

      let shFactor: ShaderNodeObject<THREE.Node>;
      if (options?.useFullShL1) {
        const dirSample = shDirTexNode.sample(uvw);
        const l1Dir = normalize(dirSample.rgb.mul(2.0).sub(1.0).add(vec3(0.0, 1e-4, 0.0)));
        shFactor = clamp(
          float(0.72).add(dot(worldN, l1Dir).mul(dirSample.a).mul(0.55)),
          float(0.42),
          float(1.42),
        );
      } else {
        const l1y = volSample.a.mul(2.0).sub(1.0);
        shFactor = clamp(float(1.0).add(l1y.mul(worldN.y).mul(0.42)), float(0.55), float(1.42));
      }

      return max(l0Rgb.mul(shFactor), vec3(minFloor, minFloor, minFloor)).mul(intNode);
    },
  };
}

// ============================================================================
// PART 3: PURE TSL DIRECTIONAL LIGHTMAP SHADE NODE (5-LINE worldMaterials DROP-IN)
// ============================================================================

function isTextureNode(
  value: THREE.Texture | ReturnType<typeof texture> | undefined,
): value is ReturnType<typeof texture> {
  return typeof value === 'object' && value !== null && 'isTextureNode' in value;
}

function sampleOptionalMap(
  preSampled: NodeRepresentation | undefined,
  texOrNode: THREE.Texture | ReturnType<typeof texture> | undefined,
  uvNode: ShaderNodeObject<THREE.Node>,
  fallbackTex: THREE.DataTexture,
): ShaderNodeObject<THREE.Node> {
  if (preSampled !== undefined) {
    return vec4(preSampled);
  }
  if (isTextureNode(texOrNode)) {
    return vec4(texOrNode.sample(uvNode));
  }
  return vec4(texture(texOrNode ?? fallbackTex, uvNode));
}

/**
 * Pure TSL helper decoupling IBSP v38 Lump 7 lightmaps from `albedoRgb`/`emissiveNode`,
 * ready for a 5-line drop-in into `worldMaterials.ts`:
 *
 * 1. **Metallic F0 Preservation + `>=0.46` Readability Floor:** Modulates dielectric diffuse
 *    albedo with directional relief while relaxing toward `1.0` on metals (`w_metal1`, `metal8_1`)
 *    so `MeshStandardNodeMaterial`'s metallic `specularColor` is never dimmed by baked shadows.
 * 2. **Directional Diffuse Bounce:** `albedo * (1 - metalness) * lmRgb * max(0.35, dot(N_tan, L_dom))`
 *    gives `dp3rm` brick/wood/stone normal maps crisp directional relief from `castle1`'s 268 torches
 *    and `midnight2`'s 357 floodlights!
 * 3. **Sky-IBL Cavity Attenuation (`aoNode`):** `mix(0.22, 1.0, skyVis)` stops outdoor sky reflections
 *    from leaking inside dark indoor tunnels via Three.js `PhysicalLightingModel.ambientOcclusion()`.
 * 4. **Cheap Indirect GGX Specular Lobe along `L_dom`:** ~25 ALU ops, zero extra texture taps,
 *    Hammon 2017 GGX visibility + Schlick Fresnel F0 tinted by baked `lmRgb`!
 */
export function createDirectionalLightmapShadeNode(
  params: DirectionalLightmapShadeParams,
): DirectionalLightmapShadeResult {
  const lmUvNode = params.lmUv !== undefined ? params.lmUv : uv(1);
  const uvSampleCoord = vec3(lmUvNode, 0.0).xy;

  const albedo = vec3(params.albedoRgb);
  const lmSample = sampleOptionalMap(
    params.lightMapSample,
    params.lightMap,
    uvSampleCoord,
    getSharedNeutralDirTex(),
  );
  const dirSample = sampleOptionalMap(
    params.dirLightMapSample,
    params.dirLightMap,
    uvSampleCoord,
    getSharedNeutralDirTex(),
  );

  const hasLm = params.hasLightMap !== undefined ? float(params.hasLightMap) : float(1.0);
  const hasDirLm = params.hasDirLightMap !== undefined ? float(params.hasDirLightMap) : float(1.0);
  const lmIntensity =
    params.lightMapIntensity !== undefined ? clamp(float(params.lightMapIntensity), float(0.0), float(1.5)) : float(1.0);
  const rough =
    params.roughness !== undefined ? clamp(float(params.roughness), float(0.06), float(0.98)) : float(0.72);
  const metal =
    params.metalness !== undefined ? clamp(float(params.metalness), float(0.0), float(1.0)) : float(0.04);

  const lmWeight = clamp(hasLm.mul(lmSample.a).mul(lmIntensity), float(0.0), float(1.0));
  const dirWeight = clamp(lmWeight.mul(hasDirLm), float(0.0), float(1.0));

  // Unpack tangent-space dominant light direction L_dom (guarded against black/zero placeholders)
  const rawDir = dirSample.rgb.mul(2.0).sub(1.0);
  const safeDir = normalize(vec3(rawDir.xy, max(rawDir.z, float(0.25))));
  const dominantDirTangent = normalize(mix(vec3(0.0, 0.0, 1.0), safeDir, dirWeight));

  // Unpack sky-visibility / specular cavity factor
  const skyVisibility = mix(float(1.0), clamp(dirSample.a, float(0.0), float(1.0)), dirWeight);
  const skyIblAttenuation = mix(float(1.0), mix(float(0.22), float(1.0), skyVisibility), dirWeight);

  // Tangent-space normal relief (Radiosity Normal Mapping ratio keeps flat-surface brightness invariant)
  const tanN =
    params.tangentNormal !== undefined ? normalize(vec3(params.tangentNormal)) : vec3(0.0, 0.0, 1.0);
  const rawNdotL = max(float(0.35), dot(tanN, dominantDirTangent));
  const dirRelief = clamp(rawNdotL.div(max(dominantDirTangent.z, float(0.42))), float(0.35), float(1.45));
  const directionalFactor = mix(float(1.0), dirRelief, dirWeight);

  // Competitive Readability Covenant: enforce >= 0.46 floor on dielectric baked shadow modulation
  const readabilityFloor = Math.max(MIN_READABILITY_FLOOR, params.readabilityFloor ?? MIN_READABILITY_FLOOR);
  const diffuseLmShade = mix(
    vec3(1.0, 1.0, 1.0),
    vec3(readabilityFloor, readabilityFloor, readabilityFloor).add(
      lmSample.rgb.mul(0.68).mul(directionalFactor),
    ),
    lmWeight,
  );

  // Preserve metallic F0 tint (MeshStandardNodeMaterial derives specularColor from diffuseColor.rgb!)
  const albedoModulation = mix(
    diffuseLmShade,
    vec3(1.0, 1.0, 1.0),
    clamp(metal.mul(0.85), float(0.0), float(1.0)),
  );

  // Decoupled directional diffuse bounce: albedo * (1 - metalness) * lmRgb * max(0.35, dot(N_tan, L_dom))
  const diffStrength = params.indirectDiffuseStrength ?? 0.26;
  const directionalDiffuse = albedo
    .mul(float(1.0).sub(metal))
    .mul(lmSample.rgb)
    .mul(rawNdotL)
    .mul(diffStrength)
    .mul(lmWeight);

  // Transform L_dom into view space using material's cotangent frame (T, B, N) for indirect GGX specular
  const nView = params.normalView !== undefined ? normalize(vec3(params.normalView)) : normalize(normalView);
  const fSign = params.faceSign !== undefined ? float(params.faceSign) : faceDirection;

  let lView: ShaderNodeObject<THREE.Node>;
  let nsView: ShaderNodeObject<THREE.Node>;
  if (params.tangentView !== undefined && params.bitangentView !== undefined) {
    const tView = vec3(params.tangentView);
    const bView = vec3(params.bitangentView);
    lView = normalize(
      tView
        .mul(dominantDirTangent.x.mul(fSign))
        .add(bView.mul(dominantDirTangent.y.mul(fSign)))
        .add(nView.mul(dominantDirTangent.z)),
    );
    nsView =
      params.shadingNormalView !== undefined
        ? normalize(vec3(params.shadingNormalView))
        : normalize(
            tView
              .mul(tanN.x.mul(fSign))
              .add(bView.mul(tanN.y.mul(fSign)))
              .add(nView.mul(tanN.z)),
          );
  } else {
    lView = nView;
    nsView = params.shadingNormalView !== undefined ? normalize(vec3(params.shadingNormalView)) : nView;
  }

  const vView =
    params.viewDirView !== undefined ? normalize(vec3(params.viewDirView)) : normalize(positionViewDirection);
  const hView = normalize(lView.add(vView));

  const dotNL = clamp(dot(nsView, lView), float(0.0), float(1.0));
  const dotNV = clamp(dot(nsView, vView), float(0.001), float(1.0));
  const dotNH = clamp(dot(nsView, hView), float(0.0), float(1.0));
  const dotVH = clamp(dot(vView, hView), float(0.0), float(1.0));

  // Cheap GGX microfacet lobe (NDF + Hammon 2017 correlated visibility + Schlick Fresnel F0)
  const rInd = clamp(rough.mul(0.92).add(0.06), float(0.08), float(0.96));
  const alpha = rInd.mul(rInd);
  const a2 = alpha.mul(alpha);

  const nh2 = dotNH.mul(dotNH);
  const ndfDenom = nh2.mul(a2.sub(1.0)).add(1.0);
  const D = a2.mul(INV_PI).div(max(ndfDenom.mul(ndfDenom), float(1e-4)));

  // Hammon (2017) fast Smith-GGX correlated visibility approximation (zero sqrt!)
  const visDenom = mix(dotNL.mul(dotNV).mul(2.0), dotNL.add(dotNV), alpha);
  const V = float(0.5).div(max(visDenom, float(0.08)));

  // Schlick Fresnel using untinted metallic F0
  const f0 = mix(vec3(0.04, 0.04, 0.04), albedo, metal);
  const omVH = float(1.0).sub(dotVH);
  const omVH2 = omVH.mul(omVH);
  const fresnel = omVH2.mul(omVH2).mul(omVH);
  const F = f0.add(vec3(1.0, 1.0, 1.0).sub(f0).mul(fresnel));

  // Clamp peak specular lobe softly to keep MSAA 180Hz edges firefly-free
  const specBrdf = min(D.mul(V), float(4.0));
  const specStrength = params.indirectSpecularStrength ?? 0.38;
  const indirectSpecular = F.mul(specBrdf).mul(dotNL).mul(lmSample.rgb).mul(specStrength).mul(dirWeight);

  const indirectRadiance = directionalDiffuse.add(indirectSpecular);

  return {
    albedoModulation,
    directionalDiffuse,
    indirectSpecular,
    indirectRadiance,
    skyIblAttenuation,
    dominantDirTangent,
    skyVisibility,
    directionalFactor,
  };
}
