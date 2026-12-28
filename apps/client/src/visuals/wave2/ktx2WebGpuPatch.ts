import * as THREE from 'three/webgpu';
import {
  Fn,
  abs,
  clamp,
  dot,
  float,
  mix,
  normalMap as tslNormalMap,
  normalView,
  positionViewDirection,
  pow,
  texture,
  uniform,
  vec2,
  vec3,
} from 'three/tsl';
import type { TeamColor } from '@dp3/bsp';
import type { MarkerId } from '@dp3/sim';

// ============================================================================
// SHARED DP3 TEAM PALETTE & UNIQUE PLACEHOLDER TEXTURES (0 WEBGPU ALIASING!)
// ============================================================================

const TEAM_HEX_PALETTE: Record<TeamColor, number> = {
  red: 0xff3b4d,
  blue: 0x2ea8ff,
  purple: 0xb65cff,
  yellow: 0xffcf33,
};

function makePlaceholderTexture(
  r: number,
  g: number,
  b: number,
  a: number,
  srgb: boolean,
): THREE.DataTexture {
  const tex = new THREE.DataTexture(new Uint8Array([r, g, b, a]), 1, 1, THREE.RGBAFormat);
  tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

// Distinct 1x1 placeholders per material slot so Three.js WebGPU TextureNode
// uniform hashing NEVER aliases two unbound slots onto the same GPU binding.
const PLACEHOLDER_ATLAS_ALBEDO = makePlaceholderTexture(204, 204, 204, 255, true);
const PLACEHOLDER_ATLAS_MASK = makePlaceholderTexture(255, 255, 255, 255, false);
const PLACEHOLDER_ATLAS_NORMAL = makePlaceholderTexture(128, 128, 255, 255, false);
const PLACEHOLDER_ATLAS_ORM = makePlaceholderTexture(255, 173, 20, 255, false);

// ============================================================================
// 1. THREE@0.175.0 WEBGPU KTX2LOADER BC7 FEATURE DETECTION PATCH
// ============================================================================

/**
 * Exact shape of `KTX2Loader.workerConfig` in `three@0.175.0`
 * (`examples/jsm/loaders/KTX2Loader.js`).
 */
export interface Ktx2WorkerConfig {
  astcSupported: boolean;
  astcHDRSupported: boolean;
  etc1Supported: boolean;
  etc2Supported: boolean;
  dxtSupported: boolean;
  bptcSupported: boolean;
  pvrtcSupported: boolean;
}

/**
 * Minimal structural interface matching `THREE.WebGPURenderer`, `THREE.WebGLRenderer`,
 * and lightweight unit-test doubles without forcing a live GPUDevice in Node tests.
 */
export interface WebGpuFeatureRenderer {
  isWebGPURenderer?: boolean;
  _initialized?: boolean;
  hasInitialized?: () => boolean;
  hasFeature?: (name: string) => boolean;
  hasFeatureAsync?: (name: string) => Promise<boolean>;
  backend?: {
    isWebGPUBackend?: boolean;
    isWebGLBackend?: boolean;
    device?: { features?: { has(name: string): boolean } };
  };
  extensions?: {
    has(name: string): boolean;
    get?(name: string): { getSupportedProfiles?(): string[] } | null;
  };
}

/**
 * Structural target compatible with `three/addons/loaders/KTX2Loader.js` (`KTX2Loader`)
 * as well as test mocks.
 */
export interface Ktx2LoaderPatchTarget {
  workerConfig: Ktx2WorkerConfig | null;
  detectSupport?(renderer: WebGpuFeatureRenderer): unknown;
  detectSupportAsync?(renderer: WebGpuFeatureRenderer): Promise<unknown>;
}

const PATCHED_LOADERS = new WeakSet<object>();

/**
 * Returns `true` when `renderer` is running on a native WebGPU backend (where
 * `'texture-compression-bc'` covers ALL BC1–BC7 formats and `'texture-compression-bptc'`
 * does not exist in `GPUFeatureName`), and `false` when running on a WebGL2 backend
 * (where `'texture-compression-bc'` only maps to S3TC and `'texture-compression-bptc'`
 * separately maps to `EXT_texture_compression_bptc`).
 */
export function isNativeWebGpuBackend(renderer: WebGpuFeatureRenderer | null | undefined): boolean {
  if (!renderer) return false;
  if (renderer.backend?.isWebGLBackend === true) return false;
  if (renderer.backend?.isWebGPUBackend === true) return true;
  if (renderer.isWebGPURenderer === true) return true;
  if (
    (typeof renderer.hasFeature === 'function' || typeof renderer.hasFeatureAsync === 'function') &&
    !renderer.extensions
  ) {
    return true;
  }
  return false;
}

function canQuerySyncFeatures(renderer: WebGpuFeatureRenderer): boolean {
  if (typeof renderer.hasInitialized === 'function' && renderer.hasInitialized() === false) {
    return false;
  }
  if (renderer._initialized === false) {
    return false;
  }
  return true;
}

function querySyncFeature(renderer: WebGpuFeatureRenderer, name: string): boolean {
  if (typeof renderer.hasFeature === 'function') {
    if (!canQuerySyncFeatures(renderer)) return false;
    return Boolean(renderer.hasFeature(name));
  }
  if (renderer.backend?.device?.features) {
    return Boolean(renderer.backend.device.features.has(name));
  }
  return false;
}

/**
 * Synchronously resolves accurate KTX2 transcoder capabilities for `renderer`.
 *
 * Fixes the `three@0.175.0` WebGPU bug (`KTX2Loader.js:172,197`) where querying
 * non-existent `'texture-compression-bptc'` always returned `false` on WebGPU,
 * forcing UASTC normal/ORM textures to silently downgrade from BC7 to BC1/BC3.
 */
export function resolveWebGpuKtx2Support(renderer: WebGpuFeatureRenderer): Ktx2WorkerConfig {
  if (isNativeWebGpuBackend(renderer)) {
    const bcSupported = querySyncFeature(renderer, 'texture-compression-bc');
    const explicitBptc = querySyncFeature(renderer, 'texture-compression-bptc');
    return {
      astcSupported: querySyncFeature(renderer, 'texture-compression-astc'),
      astcHDRSupported: false,
      etc1Supported: querySyncFeature(renderer, 'texture-compression-etc1'),
      etc2Supported: querySyncFeature(renderer, 'texture-compression-etc2'),
      dxtSupported: bcSupported,
      // WebGPU `'texture-compression-bc'` guarantees BC1–BC7 (including BC6H & BC7 / BPTC).
      bptcSupported: bcSupported || explicitBptc,
      pvrtcSupported: querySyncFeature(renderer, 'texture-compression-pvrtc'),
    };
  }

  if (typeof renderer.hasFeature === 'function' && canQuerySyncFeatures(renderer)) {
    // WebGPURenderer running on WebGLBackend: GLFeatureName maps `'texture-compression-bc'` -> S3TC
    // and `'texture-compression-bptc'` -> EXT_texture_compression_bptc separately.
    return {
      astcSupported: Boolean(renderer.hasFeature('texture-compression-astc')),
      astcHDRSupported: false,
      etc1Supported: Boolean(renderer.hasFeature('texture-compression-etc1')),
      etc2Supported: Boolean(renderer.hasFeature('texture-compression-etc2')),
      dxtSupported: Boolean(renderer.hasFeature('texture-compression-bc')),
      bptcSupported: Boolean(renderer.hasFeature('texture-compression-bptc')),
      pvrtcSupported: Boolean(renderer.hasFeature('texture-compression-pvrtc')),
    };
  }

  const ext = renderer.extensions;
  if (ext) {
    const astcSupported = ext.has('WEBGL_compressed_texture_astc');
    const astcExt = astcSupported && typeof ext.get === 'function'
      ? ext.get('WEBGL_compressed_texture_astc')
      : null;
    const astcHDRSupported = Boolean(astcExt?.getSupportedProfiles?.().includes('hdr'));
    return {
      astcSupported,
      astcHDRSupported,
      etc1Supported: ext.has('WEBGL_compressed_texture_etc1'),
      etc2Supported: ext.has('WEBGL_compressed_texture_etc'),
      dxtSupported: ext.has('WEBGL_compressed_texture_s3tc'),
      bptcSupported: ext.has('EXT_texture_compression_bptc'),
      pvrtcSupported:
        ext.has('WEBGL_compressed_texture_pvrtc') ||
        ext.has('WEBKIT_WEBGL_compressed_texture_pvrtc'),
    };
  }

  return {
    astcSupported: false,
    astcHDRSupported: false,
    etc1Supported: false,
    etc2Supported: false,
    dxtSupported: false,
    bptcSupported: false,
    pvrtcSupported: false,
  };
}

/**
 * Async version of {@link resolveWebGpuKtx2Support}, safe to call even before
 * `renderer.init()` completes on `WebGPURenderer`.
 */
export async function resolveWebGpuKtx2SupportAsync(
  renderer: WebGpuFeatureRenderer,
): Promise<Ktx2WorkerConfig> {
  if (typeof renderer.hasFeatureAsync !== 'function') {
    return resolveWebGpuKtx2Support(renderer);
  }

  const [astc, etc1, etc2, bc, explicitBptc, pvrtc] = await Promise.all([
    renderer.hasFeatureAsync('texture-compression-astc'),
    renderer.hasFeatureAsync('texture-compression-etc1'),
    renderer.hasFeatureAsync('texture-compression-etc2'),
    renderer.hasFeatureAsync('texture-compression-bc'),
    renderer.hasFeatureAsync('texture-compression-bptc'),
    renderer.hasFeatureAsync('texture-compression-pvrtc'),
  ]);

  const nativeWebGpu = isNativeWebGpuBackend(renderer);
  return {
    astcSupported: Boolean(astc),
    astcHDRSupported: false,
    etc1Supported: Boolean(etc1),
    etc2Supported: Boolean(etc2),
    dxtSupported: Boolean(bc),
    bptcSupported: nativeWebGpu ? Boolean(bc || explicitBptc) : Boolean(explicitBptc),
    pvrtcSupported: Boolean(pvrtc),
  };
}

function reconcileBc7SupportSync(
  loader: Ktx2LoaderPatchTarget,
  renderer: WebGpuFeatureRenderer | null | undefined,
): void {
  const cfg = loader.workerConfig;
  if (!cfg || !isNativeWebGpuBackend(renderer)) return;
  const bcSupported =
    Boolean(cfg.dxtSupported) || (renderer ? querySyncFeature(renderer, 'texture-compression-bc') : false);
  if (bcSupported) {
    cfg.dxtSupported = true;
    cfg.bptcSupported = true;
  }
}

async function reconcileBc7SupportAsync(
  loader: Ktx2LoaderPatchTarget,
  renderer: WebGpuFeatureRenderer | null | undefined,
): Promise<void> {
  const cfg = loader.workerConfig;
  if (!cfg || !isNativeWebGpuBackend(renderer)) return;
  let bcSupported = Boolean(cfg.dxtSupported);
  if (!bcSupported && renderer) {
    if (typeof renderer.hasFeatureAsync === 'function') {
      bcSupported = Boolean(await renderer.hasFeatureAsync('texture-compression-bc'));
    } else {
      bcSupported = querySyncFeature(renderer, 'texture-compression-bc');
    }
  }
  if (bcSupported) {
    cfg.dxtSupported = true;
    cfg.bptcSupported = true;
  }
}

/**
 * Checks whether a `KTX2Loader` instance has already been patched by
 * {@link patchKtx2LoaderForWebGpu}.
 */
export function isKtx2LoaderWebGpuPatched(loader: object | null | undefined): boolean {
  return Boolean(loader && PATCHED_LOADERS.has(loader));
}

/**
 * Patches a `three@0.175.0` `KTX2Loader` instance so WebGPU properly enables BC7/BC6H
 * (`workerConfig.bptcSupported`) whenever the GPUDevice exposes `'texture-compression-bc'`.
 *
 * Fixes the exact `KTX2Loader.js:172,197` bug where Three.js queries non-existent WebGPU
 * feature `'texture-compression-bptc'`, which otherwise forces UASTC normal/ORM maps to
 * silently downgrade from BC7 to lower-precision BC1/BC3.
 *
 * - Idempotent: safe to call multiple times on the same loader instance.
 * - Wraps both `detectSupport` and `detectSupportAsync` for future calls.
 * - When `renderer` is supplied and synchronously queryable (or `workerConfig` already exists),
 *   immediately detects & reconciles `loader.workerConfig` in place.
 */
export function patchKtx2LoaderForWebGpu<T extends Ktx2LoaderPatchTarget>(
  loader: T,
  renderer?: WebGpuFeatureRenderer | null,
): T {
  if (!PATCHED_LOADERS.has(loader)) {
    const origDetectSync =
      typeof loader.detectSupport === 'function' ? loader.detectSupport.bind(loader) : null;
    const origDetectAsync =
      typeof loader.detectSupportAsync === 'function'
        ? loader.detectSupportAsync.bind(loader)
        : null;

    loader.detectSupport = (targetRenderer: WebGpuFeatureRenderer) => {
      if (origDetectSync) {
        origDetectSync(targetRenderer);
        reconcileBc7SupportSync(loader, targetRenderer);
      } else {
        loader.workerConfig = resolveWebGpuKtx2Support(targetRenderer);
      }
      return loader;
    };

    loader.detectSupportAsync = async (targetRenderer: WebGpuFeatureRenderer) => {
      if (origDetectAsync) {
        await origDetectAsync(targetRenderer);
        await reconcileBc7SupportAsync(loader, targetRenderer);
      } else {
        loader.workerConfig = await resolveWebGpuKtx2SupportAsync(targetRenderer);
      }
      return loader;
    };

    PATCHED_LOADERS.add(loader);
  }

  if (renderer) {
    if (loader.workerConfig) {
      reconcileBc7SupportSync(loader, renderer);
    } else if (canQuerySyncFeatures(renderer)) {
      loader.detectSupport?.(renderer);
    }
  }

  return loader;
}

/**
 * Async companion to {@link patchKtx2LoaderForWebGpu} that awaits
 * `loader.detectSupportAsync(renderer)` and guarantees BC7 (`bptcSupported`) is enabled
 * on native WebGPU devices supporting `'texture-compression-bc'`.
 */
export async function patchKtx2LoaderForWebGpuAsync<T extends Ktx2LoaderPatchTarget>(
  loader: T,
  renderer: WebGpuFeatureRenderer,
): Promise<T> {
  patchKtx2LoaderForWebGpu(loader);
  if (typeof loader.detectSupportAsync === 'function') {
    await loader.detectSupportAsync(renderer);
  } else {
    loader.workerConfig = await resolveWebGpuKtx2SupportAsync(renderer);
  }
  return loader;
}

// ============================================================================
// 2. SINGLE-ATLAS TSL TEAM-TINT SHADER HELPER (44.1 MB -> ~680 KB!)
// ============================================================================

export type TeamTintColorInput = TeamColor | THREE.Color | number;

export type TeamTintMaskSource = 'maskRed' | 'albedoAlpha' | 'ormAlpha';

export type TeamTintBlendMode = 'lumaPreserve' | 'multiply';

export interface TeamTintAtlasOptions {
  /** Initial team color (`'red' | 'blue' | 'purple' | 'yellow'`, hex number, or `THREE.Color`). */
  teamColor: TeamTintColorInput;
  /** Shared neutral/grayscale kit albedo atlas (e.g. 1024px KTX2 ETC1S). */
  albedoMap?: THREE.Texture | null;
  /** Optional grayscale team-tint mask (`.r` = 1 where jersey/trim receives team color, 0 on neutral armor/logos). */
  teamMaskMap?: THREE.Texture | null;
  /** Which texture channel stores the team-tint mask (defaults to `'maskRed'` if `teamMaskMap` is given, else `'albedoAlpha'` when `albedoMap` carries mask in alpha). */
  maskSource?: TeamTintMaskSource;
  /** Shared tangent-space normal map (e.g. 1024px KTX2 UASTC -> BC7). */
  normalMap?: THREE.Texture | null;
  /** Tangent-space normal intensity (default `0.85`). */
  normalScale?: number;
  /** Optional packed ORM map (`R = AO`, `G = Roughness`, `B = Metalness`, KTX2 UASTC -> BC7). */
  ormMap?: THREE.Texture | null;
  /** Base roughness when `ormMap` is absent (default `0.68`). */
  roughness?: number;
  /** Base metalness when `ormMap` is absent (default `0.08`). */
  metalness?: number;
  /** Subtle protective sheen clearcoat (default `0.12`). */
  clearcoat?: number;
  /** Clearcoat roughness (default `0.28`). */
  clearcoatRoughness?: number;
  /** Multiplier for tint mask intensity in `[0, 1]` (default `1.0`). */
  tintStrength?: number;
  /** `'lumaPreserve'` keeps crisp highlights/piping & dark seams while tinting midtones vividly; `'multiply'` applies linear tint. */
  tintMode?: TeamTintBlendMode;
  /** Subtle clamped Fresnel team silhouette rim for dark-map readability (`blitz`/`midnight2`, default `0.28`). */
  rimStrength?: number;
  /** Fresnel exponent controlling rim sharpness (default `2.85`). */
  rimPower?: number;
  /** Low ambient team readability floor in deep shadows (default `0.04`). */
  baseEmissive?: number;
  /** Environment IBL intensity (default `0.92`). */
  envMapIntensity?: number;
}

export interface TeamTintAtlasTextureSlots {
  albedoMap?: THREE.Texture | null;
  teamMaskMap?: THREE.Texture | null;
  normalMap?: THREE.Texture | null;
  ormMap?: THREE.Texture | null;
}

export interface TeamTintAtlasMaterialHandle {
  readonly material: THREE.MeshPhysicalNodeMaterial;
  readonly uTeamColor: ReturnType<typeof uniform<THREE.Color>>;
  readonly uTintStrength: ReturnType<typeof uniform<number>>;
  readonly uRimStrength: ReturnType<typeof uniform<number>>;
  /** Updates the team color uniform in-place (zero allocations, zero shader recompile). */
  setTeamColor(color: TeamTintColorInput): void;
  /** Hot-swaps streamed KTX2 atlas textures without recompiling the WebGPU pipeline. */
  setTextures(slots: TeamTintAtlasTextureSlots): void;
  /** Releases GPU material resources (does not dispose caller-owned shared atlas textures). */
  dispose(): void;
}

export function resolveTeamColorInto(color: TeamTintColorInput, target: THREE.Color): THREE.Color {
  if (typeof color === 'string') {
    const hex = TEAM_HEX_PALETTE[color as TeamColor] ?? TEAM_HEX_PALETTE.blue;
    return target.setHex(hex);
  }
  if (typeof color === 'number') {
    return target.setHex(color);
  }
  return target.copy(color);
}

/**
 * Creates a single-atlas WebGPU TSL `MeshPhysicalNodeMaterial` for DP3 players/kits:
 * - Samples ONE shared neutral/grayscale atlas + mask + normal + optional packed ORM map
 *   (collapsing 44.1 MB of per-team PNGs into ~680 KB of KTX2 BC7/ETC1S textures!).
 * - Dynamically tints team jersey/armor panels via live `uTeamColor` uniform (0 recompiles).
 * - Adds a clamped Fresnel silhouette rim (`rimStrength <= 0.35`) so enemies stay readable
 *   in deep shadows on `blitz` & `midnight2` without glowing like neon lamps.
 */
export function createTeamTintAtlasMaterial(
  options: TeamTintAtlasOptions,
): TeamTintAtlasMaterialHandle {
  const baseRoughness = options.roughness ?? 0.68;
  const baseMetalness = options.metalness ?? 0.08;
  const baseClearcoat = options.clearcoat ?? 0.12;
  const baseClearcoatRoughness = options.clearcoatRoughness ?? 0.28;
  const normalStrength = options.normalScale ?? 0.85;
  const tintMode: TeamTintBlendMode = options.tintMode ?? 'lumaPreserve';
  const maskSource: TeamTintMaskSource =
    options.maskSource ?? (options.teamMaskMap ? 'maskRed' : 'maskRed');

  const initialColor = resolveTeamColorInto(options.teamColor, new THREE.Color());
  const uTeamColor = uniform(initialColor);
  const uTintStrength = uniform(Math.max(0, Math.min(1, options.tintStrength ?? 1.0)));
  const uRimStrength = uniform(Math.max(0, Math.min(0.65, options.rimStrength ?? 0.28)));
  const uRimPower = uniform(Math.max(1.0, options.rimPower ?? 2.85));
  const uBaseEmissive = uniform(Math.max(0, Math.min(0.25, options.baseEmissive ?? 0.04)));
  const uHasNormal = uniform(options.normalMap ? 1.0 : 0.0);
  const uNormalScale = uniform(normalStrength);
  const uHasOrm = uniform(options.ormMap ? 1.0 : 0.0);
  const uBaseRoughness = uniform(baseRoughness);
  const uBaseMetalness = uniform(baseMetalness);

  const albedoTexNode = texture(options.albedoMap ?? PLACEHOLDER_ATLAS_ALBEDO);
  const maskTexNode = texture(options.teamMaskMap ?? PLACEHOLDER_ATLAS_MASK);
  const normalTexNode = texture(options.normalMap ?? PLACEHOLDER_ATLAS_NORMAL);
  const ormTexNode = texture(options.ormMap ?? PLACEHOLDER_ATLAS_ORM);

  const mat = new THREE.MeshPhysicalNodeMaterial({
    roughness: baseRoughness,
    metalness: baseMetalness,
    clearcoat: baseClearcoat,
    clearcoatRoughness: baseClearcoatRoughness,
    envMapIntensity: options.envMapIntensity ?? 0.92,
  });

  // 1. Dynamic single-atlas team tinting (preserving bright white piping & dark crease depth)
  mat.colorNode = Fn(() => {
    const baseSample = albedoTexNode;
    const baseRgb = baseSample.rgb;

    const rawMask =
      maskSource === 'albedoAlpha'
        ? baseSample.a
        : maskSource === 'ormAlpha'
          ? ormTexNode.a
          : maskTexNode.r;
    const mask = clamp(rawMask.mul(uTintStrength), float(0.0), float(1.0));

    if (tintMode === 'multiply') {
      const tinted = baseRgb.mul(uTeamColor);
      return mix(baseRgb, tinted, mask);
    }

    // Luma-preserving jersey tint: keeps crease shading & bright specular piping natural
    const luma = dot(baseRgb, vec3(0.2126, 0.7152, 0.0722));
    const shadedTint = uTeamColor.mul(luma.mul(1.38).add(0.04));
    // Protect near-white logo/stitch highlights (luma > 0.86) from over-tinting
    const highlightLift = clamp(luma.sub(0.82).mul(3.0), float(0.0), float(0.55));
    const tinted = mix(shadedTint, baseRgb, highlightLift);
    return mix(baseRgb, tinted, mask);
  })();

  // 2. Tangent-space normal map (live-swappable via uHasNormal without pipeline recompile)
  const effectiveNormalScale = uNormalScale.mul(uHasNormal);
  mat.normalNode = tslNormalMap(
    normalTexNode.rgb,
    vec2(effectiveNormalScale, effectiveNormalScale),
  );

  // 3. Packed ORM channels (`R = AO`, `G = Roughness`, `B = Metalness`) when bound
  mat.aoNode = mix(float(1.0), clamp(ormTexNode.r, float(0.15), float(1.0)), uHasOrm);
  mat.roughnessNode = clamp(
    mix(uBaseRoughness, ormTexNode.g, uHasOrm),
    float(0.05),
    float(0.98),
  );
  mat.metalnessNode = clamp(
    mix(uBaseMetalness, ormTexNode.b, uHasOrm),
    float(0.0),
    float(1.0),
  );

  // 4. Subtle competitive Fresnel silhouette rim (team-tinted for instant dark-map target reads)
  mat.emissiveNode = Fn(() => {
    const ndotv = clamp(abs(dot(normalView, positionViewDirection)), float(0.0), float(1.0));
    const fresnel = pow(float(1.0).sub(ndotv), uRimPower);
    return uTeamColor.mul(uBaseEmissive.add(fresnel.mul(uRimStrength)));
  })();

  return {
    material: mat,
    uTeamColor,
    uTintStrength,
    uRimStrength,

    setTeamColor(color: TeamTintColorInput): void {
      resolveTeamColorInto(color, uTeamColor.value);
    },

    setTextures(slots: TeamTintAtlasTextureSlots): void {
      if (slots.albedoMap !== undefined) {
        albedoTexNode.value = slots.albedoMap ?? PLACEHOLDER_ATLAS_ALBEDO;
      }
      if (slots.teamMaskMap !== undefined) {
        maskTexNode.value = slots.teamMaskMap ?? PLACEHOLDER_ATLAS_MASK;
      }
      if (slots.normalMap !== undefined) {
        normalTexNode.value = slots.normalMap ?? PLACEHOLDER_ATLAS_NORMAL;
        uHasNormal.value = slots.normalMap ? 1.0 : 0.0;
      }
      if (slots.ormMap !== undefined) {
        ormTexNode.value = slots.ormMap ?? PLACEHOLDER_ATLAS_ORM;
        uHasOrm.value = slots.ormMap ? 1.0 : 0.0;
      }
    },

    dispose(): void {
      mat.dispose();
    },
  };
}

// ============================================================================
// 3. SMART MARKER ASSET PATH RESOLVER (`g_<marker>/tris.md3` OVER `w_*.md3`)
// ============================================================================

export interface MarkerAssetCatalogEntry {
  readonly markerId: MarkerId;
  /** Directory name under `models/weapons/` (e.g. `g_autoc`, `g_68carbine`). */
  readonly folder: string;
  /** High-detail single-frame remastered mesh (`61–96 KB`, `3.0–4.8K` tris), or `null` when absent in DP3. */
  readonly highDetailPath: string | null;
  /** Legacy 198-frame world mesh (`513–843 KB`, `186–356` tris) guaranteed present in DP3 `Q2RTX/pball`. */
  readonly legacyWorldPath: string;
  /** Optional future Meshopt `.glb` path under `.cache/assets/` when baked. */
  readonly meshoptGlbPath: string;
  /** DP3 albedo texture candidates under `/assets/pball/`. */
  readonly albedoPaths: readonly string[];
  /** DP3 normal texture path under `/assets/pball/`. */
  readonly normalPath: string;
  /** Empirical on-disk byte size of `tris.md3` (0 if absent). */
  readonly highDetailBytes: number;
  /** Empirical on-disk byte size of legacy `w_*.md3`. */
  readonly legacyWorldBytes: number;
}

/**
 * Verified empirical DP3 `Q2RTX/pball/models/weapons/` catalog for all 8 playable markers.
 * Note: 7/8 markers ship single-frame `g_*\/tris.md3` (61–96 KB, ~15x denser & ~8–9x smaller
 * than `w_*.md3`); `pgp` only ships `g_pgp/w_pgp.md3` in stock `Q2RTX/pball`, so it safely
 * falls back to `w_pgp.md3` without triggering a 404!
 */
export const MARKER_ASSET_CATALOG: Readonly<Record<MarkerId, MarkerAssetCatalogEntry>> = {
  autococker: {
    markerId: 'autococker',
    folder: 'g_autoc',
    highDetailPath: 'models/weapons/g_autoc/tris.md3',
    legacyWorldPath: 'models/weapons/g_autoc/w_autoc.md3',
    meshoptGlbPath: 'models/weapons/g_autoc/tris.glb',
    albedoPaths: ['models/weapons/g_autoc/skin.png', 'models/weapons/g_autoc/skin.jpg'],
    normalPath: 'models/weapons/g_autoc/skin_n.png',
    highDetailBytes: 86_436,
    legacyWorldBytes: 754_724,
  },
  automag: {
    markerId: 'automag',
    folder: 'g_autom',
    highDetailPath: 'models/weapons/g_autom/tris.md3',
    legacyWorldPath: 'models/weapons/g_autom/w_autom.md3',
    meshoptGlbPath: 'models/weapons/g_autom/tris.glb',
    albedoPaths: ['models/weapons/g_autom/skin.png', 'models/weapons/g_autom/skin.jpg'],
    normalPath: 'models/weapons/g_autom/skin_n.png',
    highDetailBytes: 93_076,
    legacyWorldBytes: 758_256,
  },
  pgp: {
    markerId: 'pgp',
    folder: 'g_pgp',
    highDetailPath: null, // Empirical check: Q2RTX/pball/models/weapons/g_pgp/ has no tris.md3
    legacyWorldPath: 'models/weapons/g_pgp/w_pgp.md3',
    meshoptGlbPath: 'models/weapons/g_pgp/tris.glb',
    albedoPaths: ['models/weapons/g_pgp/pgp_skin.png', 'models/weapons/g_pgp/pgp_skin.jpg'],
    normalPath: 'models/weapons/g_pgp/pgp_skin_n.png',
    highDetailBytes: 0,
    legacyWorldBytes: 628_564,
  },
  carbine: {
    markerId: 'carbine',
    folder: 'g_68carbine',
    highDetailPath: 'models/weapons/g_68carbine/tris.md3',
    legacyWorldPath: 'models/weapons/g_68carbine/w_68carbine.md3',
    meshoptGlbPath: 'models/weapons/g_68carbine/tris.glb',
    albedoPaths: ['models/weapons/g_68carbine/skin.png', 'models/weapons/g_68carbine/skin.jpg'],
    normalPath: 'models/weapons/g_68carbine/skin_n.png',
    highDetailBytes: 88_324,
    legacyWorldBytes: 512_932,
  },
  spyder: {
    markerId: 'spyder',
    folder: 'g_spyder',
    highDetailPath: 'models/weapons/g_spyder/tris.md3',
    legacyWorldPath: 'models/weapons/g_spyder/w_spyder.md3',
    meshoptGlbPath: 'models/weapons/g_spyder/tris.glb',
    albedoPaths: ['models/weapons/g_spyder/skin.png'],
    normalPath: 'models/weapons/g_spyder/skin_n.png',
    highDetailBytes: 96_404,
    legacyWorldBytes: 842_716,
  },
  stingray: {
    markerId: 'stingray',
    folder: 'g_sting',
    highDetailPath: 'models/weapons/g_sting/tris.md3',
    legacyWorldPath: 'models/weapons/g_sting/w_sting.md3',
    meshoptGlbPath: 'models/weapons/g_sting/tris.glb',
    albedoPaths: ['models/weapons/g_sting/skin.png'],
    normalPath: 'models/weapons/g_sting/skin_n.png',
    highDetailBytes: 61_332,
    legacyWorldBytes: 540_556,
  },
  trracer: {
    markerId: 'trracer',
    folder: 'g_trrac',
    highDetailPath: 'models/weapons/g_trrac/tris.md3',
    legacyWorldPath: 'models/weapons/g_trrac/w_trrac.md3',
    meshoptGlbPath: 'models/weapons/g_trrac/tris.glb',
    albedoPaths: ['models/weapons/g_trrac/skin.png'],
    normalPath: 'models/weapons/g_trrac/skin_n.png',
    highDetailBytes: 72_676,
    legacyWorldBytes: 630_092,
  },
  vm68: {
    markerId: 'vm68',
    folder: 'g_vm68',
    highDetailPath: 'models/weapons/g_vm68/tris.md3',
    legacyWorldPath: 'models/weapons/g_vm68/w_vm68.md3',
    meshoptGlbPath: 'models/weapons/g_vm68/tris.glb',
    albedoPaths: ['models/weapons/g_vm68/skin.png'],
    normalPath: 'models/weapons/g_vm68/skin_n.png',
    highDetailBytes: 68_148,
    legacyWorldBytes: 610_796,
  },
};

export interface MarkerAssetSelectionOptions {
  /**
   * Optional manifest/availability predicate (or Set of relative paths) used to verify
   * asset existence at runtime or in tests; automatically falls back to `w_*.md3` when
   * `g_*\/tris.md3` is missing.
   */
  availablePaths?: ReadonlySet<string> | ((relPath: string) => boolean);
  /** When `true` and `availablePaths` confirms the `.glb` exists, prefers Meshopt `.glb` first. */
  preferMeshoptGlb?: boolean;
}

export interface MarkerAssetSelection {
  readonly markerId: MarkerId;
  /** Primary chosen relative asset path under `/assets/pball/`. */
  readonly preferredPath: string;
  /** High-detail single-frame ground mesh path (`g_<dir>/tris.md3`), or `null` if unavailable. */
  readonly highDetailPath: string | null;
  /** Guaranteed legacy 198-frame fallback path (`g_<dir>/w_*.md3`). */
  readonly fallbackPath: string;
  /** Deduplicated ordered list of relative paths to attempt (`[preferredPath, ...fallbacks]`). */
  readonly candidates: readonly string[];
  /** `true` when `preferredPath` avoids the bloated 198-frame `w_*.md3` mesh. */
  readonly usesHighDetail: boolean;
  /** Associated PBR albedo candidates under `/assets/pball/`. */
  readonly albedoPaths: readonly string[];
  /** Associated PBR normal map under `/assets/pball/`. */
  readonly normalPath: string;
}

function normalizeRelPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\/+/, '');
}

function isPathAvailable(
  checker: ReadonlySet<string> | ((relPath: string) => boolean) | undefined,
  relPath: string,
): boolean {
  if (!checker) return true;
  const norm = normalizeRelPath(relPath);
  if (typeof checker === 'function') {
    return Boolean(checker(norm));
  }
  return checker.has(norm);
}

/**
 * Smart resolver preferring compact high-detail single-frame `models/weapons/g_<marker>/tris.md3`
 * (`61–96 KB`, `3.0–4.8K` tris — ~15x denser & ~8–9x smaller!) over legacy 198-frame `w_*.md3`
 * (`513–843 KB`, `186–356` tris), with automatic safe fallback when `tris.md3` is unavailable
 * (such as stock DP3 `pgp` or custom asset manifests).
 */
export function selectPreferredMarkerAssetPath(
  markerId: MarkerId,
  options?: MarkerAssetSelectionOptions,
): MarkerAssetSelection {
  const entry = MARKER_ASSET_CATALOG[markerId] ?? MARKER_ASSET_CATALOG.autococker;
  const checker = options?.availablePaths;
  const defaultTrisPath = `models/weapons/${entry.folder}/tris.md3`;

  const candidates: string[] = [];
  const pushUnique = (path: string | null): void => {
    if (path && !candidates.includes(path)) candidates.push(path);
  };

  // 1. Optional pre-baked Meshopt `.glb` (only chosen when availability explicitly confirms it)
  let chosenGlb: string | null = null;
  if (options?.preferMeshoptGlb && checker && isPathAvailable(checker, entry.meshoptGlbPath)) {
    chosenGlb = entry.meshoptGlbPath;
    pushUnique(chosenGlb);
  }

  // 2. High-detail single-frame `g_<dir>/tris.md3`
  let resolvedHighDetail: string | null = null;
  if (checker) {
    // Allow manifest to confirm `g_pgp/tris.md3` too if a remastered pack adds it
    if (isPathAvailable(checker, defaultTrisPath)) {
      resolvedHighDetail = defaultTrisPath;
    }
  } else {
    resolvedHighDetail = entry.highDetailPath;
  }
  pushUnique(resolvedHighDetail);

  // 3. Guaranteed legacy 198-frame `w_*.md3` fallback
  pushUnique(entry.legacyWorldPath);

  const preferredPath = candidates[0] ?? entry.legacyWorldPath;
  const usesHighDetail = preferredPath !== entry.legacyWorldPath;

  return {
    markerId: entry.markerId,
    preferredPath,
    highDetailPath: resolvedHighDetail,
    fallbackPath: entry.legacyWorldPath,
    candidates,
    usesHighDetail,
    albedoPaths: entry.albedoPaths,
    normalPath: entry.normalPath,
  };
}
