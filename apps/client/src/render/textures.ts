import * as THREE from 'three/webgpu';
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';
import { BspMaterialDef } from '@dp3/bsp';
import {
  Ktx2LoaderPatchTarget,
  Ktx2WorkerConfig,
  WebGpuFeatureRenderer,
  isKtx2LoaderWebGpuPatched,
  patchKtx2LoaderForWebGpu,
  patchKtx2LoaderForWebGpuAsync,
} from '../visuals/wave2/ktx2WebGpuPatch.js';
import type { TextureDecodeKind } from './textureWorker.js';
import { decodeWal } from './walDecoder.js';
import {
  WorldPbrSlots,
  createWorldMaterial,
  updateWorldMaterialMaps,
} from './worldMaterials.js';

export { decodeWal } from './walDecoder.js';

export interface DecodedRgba {
  width: number;
  height: number;
  data: Uint8Array;
  roughnessData?: Uint8Array;
  isGrayscale?: boolean;
}

export interface PbrCacheChannelMap {
  albedo?: string;
  roughness?: string;
  normal?: string;
  height?: string;
  emissive?: string;
}

export interface PbrCacheEntry {
  width: number;
  height: number;
  maps?: PbrCacheChannelMap;
  ktx2?: PbrCacheChannelMap;
}

export interface PbrCacheManifest {
  version: 1;
  generatedAt: string;
  formats: string[];
  materialCount?: number;
  entries: Record<string, PbrCacheEntry>;
}

export interface Ktx2LoaderLike {
  loadAsync(url: string): Promise<THREE.CompressedTexture | THREE.Texture>;
  readonly workerConfig?: Ktx2WorkerConfig | null;
  dispose?(): void;
}

export interface ConfigureWebGpuKtx2Options {
  /** Base URL for self-hosted `basis_transcoder.{js,wasm}` (only fetched lazily if `.ktx2` is actually loaded). */
  transcoderPath?: string;
  /** Maximum Basis Universal transcoder Web Workers (default `2`). */
  workerLimit?: number;
  /** Optional custom/mock loader instance to patch and attach instead of instantiating `KTX2Loader`. */
  loader?: Ktx2LoaderLike & Ktx2LoaderPatchTarget;
}

interface WorkerPending {
  resolve: (res: DecodedRgba | null) => void;
}

const ALPHA_CUTOUT_RE = /chain|fence|net|grate|mesh|wire|leaves|bush|foliage|branch|bars|lattice/;

/**
 * Parallel Web Worker Pool for off-main-thread TGA (color + `*_h.tga` grayscale height maps),
 * DP3-RTX alpha-to-roughness splitting, and Quake 2 `.wal` decoding.
 * Transfers decoded ArrayBuffers zero-copy to the main thread so loading 60+ remastered
 * `dp3rm/*.tga` maps never stalls the 180Hz-360Hz frame loop!
 */
class TextureWorkerPool {
  private readonly workers: Worker[] = [];
  private readonly pending = new Map<number, WorkerPending>();
  private nextId = 1;
  private rr = 0;

  constructor() {
    if (typeof Worker === 'undefined') return;
    const count = Math.max(2, Math.min(6, (navigator.hardwareConcurrency || 4) >> 1));
    try {
      for (let i = 0; i < count; i++) {
        const w = new Worker(new URL('./textureWorker.ts', import.meta.url), { type: 'module' });
        w.onmessage = (ev: MessageEvent<{
          id: number;
          ok: boolean;
          width?: number;
          height?: number;
          rgba?: ArrayBuffer;
          roughness?: ArrayBuffer;
          isGrayscale?: boolean;
        }>) => {
          const msg = ev.data;
          const p = this.pending.get(msg.id);
          if (!p) return;
          this.pending.delete(msg.id);
          if (!msg.ok || !msg.rgba || !msg.width || !msg.height) {
            p.resolve(null);
            return;
          }
          p.resolve({
            width: msg.width,
            height: msg.height,
            data: new Uint8Array(msg.rgba),
            roughnessData: msg.roughness ? new Uint8Array(msg.roughness) : undefined,
            isGrayscale: msg.isGrayscale,
          });
        };
        w.onerror = () => {
          // Graceful degradation handled per-request
        };
        this.workers.push(w);
      }
    } catch {
      this.workers.length = 0;
    }
  }

  get available(): boolean {
    return this.workers.length > 0;
  }

  decode(url: string, splitRoughness: boolean, kind: TextureDecodeKind = 'tga'): Promise<DecodedRgba | null> {
    if (this.workers.length === 0) return Promise.resolve(null);
    const id = this.nextId++;
    const w = this.workers[this.rr++ % this.workers.length];
    return new Promise((resolve) => {
      this.pending.set(id, { resolve });
      w.postMessage({ id, url, splitRoughness, kind });
    });
  }
}

/**
 * Full-spec TGA decoder supporting uncompressed & RLE true-color (Types 2, 10),
 * grayscale height maps (`*_h.tga`, Types 3, 11), and 8-bit color-mapped (Types 1, 9).
 */
export function decodeTga(bytes: Uint8Array): DecodedRgba & { hasAlphaVariation: boolean } {
  if (bytes.byteLength < 18) {
    throw new Error(`Truncated TGA header (${bytes.byteLength} bytes)`);
  }

  const idLen = bytes[0];
  const colorMapType = bytes[1];
  const imageType = bytes[2];
  const colorMapLen = bytes[5] | (bytes[6] << 8);
  const colorMapDepth = bytes[7];
  const width = bytes[12] | (bytes[13] << 8);
  const height = bytes[14] | (bytes[15] << 8);
  const bpp = bytes[16];
  const descriptor = bytes[17];
  const topOrigin = (descriptor & 0x20) !== 0;
  const rightOrigin = (descriptor & 0x10) !== 0;

  const isColorMap = imageType === 1 || imageType === 9;
  const isTrueColor = imageType === 2 || imageType === 10;
  const isGray = imageType === 3 || imageType === 11;
  const isRle = imageType === 9 || imageType === 10 || imageType === 11;

  if (!isColorMap && !isTrueColor && !isGray) {
    throw new Error(`Unsupported TGA type=${imageType} bpp=${bpp}`);
  }
  if (isTrueColor && bpp !== 24 && bpp !== 32 && bpp !== 8) {
    throw new Error(`Unsupported TGA truecolor bpp=${bpp}`);
  }
  if (isGray && bpp !== 8 && bpp !== 16) {
    throw new Error(`Unsupported TGA grayscale bpp=${bpp}`);
  }
  if (isColorMap && (bpp !== 8 || colorMapType !== 1 || (colorMapDepth !== 24 && colorMapDepth !== 32))) {
    throw new Error(`Unsupported TGA colormap bpp=${bpp} depth=${colorMapDepth}`);
  }

  const cmapEntryBytes = colorMapType === 1 ? (colorMapDepth + 7) >> 3 : 0;
  const cmapOffset = 18 + idLen;
  let src = cmapOffset + colorMapLen * cmapEntryBytes;

  const pixelBytes = bpp >> 3;
  const totalPixels = width * height;
  const raw = new Uint8Array(totalPixels * 4);

  const readPixelInto = (o: number): void => {
    if (isColorMap) {
      const idx = bytes[src++];
      const co = cmapOffset + idx * cmapEntryBytes;
      raw[o + 2] = bytes[co];
      raw[o + 1] = bytes[co + 1];
      raw[o] = bytes[co + 2];
      raw[o + 3] = cmapEntryBytes === 4 ? bytes[co + 3] : 255;
    } else if (isGray || pixelBytes === 1) {
      const g = bytes[src++];
      const a = pixelBytes === 2 ? bytes[src++] : 255;
      raw[o] = g;
      raw[o + 1] = g;
      raw[o + 2] = g;
      raw[o + 3] = a;
    } else {
      raw[o + 2] = bytes[src++];
      raw[o + 1] = bytes[src++];
      raw[o] = bytes[src++];
      raw[o + 3] = pixelBytes === 4 ? bytes[src++] : 255;
    }
  };

  if (!isRle) {
    for (let i = 0; i < totalPixels; i++) {
      readPixelInto(i << 2);
    }
  } else {
    let dstPixel = 0;
    while (dstPixel < totalPixels && src < bytes.length) {
      const header = bytes[src++];
      const count = (header & 0x7f) + 1;
      if ((header & 0x80) !== 0) {
        let b = 0;
        let g = 0;
        let r = 0;
        let a = 255;
        if (isColorMap) {
          const idx = bytes[src++];
          const co = cmapOffset + idx * cmapEntryBytes;
          b = bytes[co];
          g = bytes[co + 1];
          r = bytes[co + 2];
          a = cmapEntryBytes === 4 ? bytes[co + 3] : 255;
        } else if (isGray || pixelBytes === 1) {
          b = g = r = bytes[src++];
          a = pixelBytes === 2 ? bytes[src++] : 255;
        } else {
          b = bytes[src++];
          g = bytes[src++];
          r = bytes[src++];
          a = pixelBytes === 4 ? bytes[src++] : 255;
        }
        for (let k = 0; k < count && dstPixel < totalPixels; k++) {
          const o = dstPixel++ << 2;
          raw[o] = r;
          raw[o + 1] = g;
          raw[o + 2] = b;
          raw[o + 3] = a;
        }
      } else {
        for (let k = 0; k < count && dstPixel < totalPixels; k++) {
          readPixelInto(dstPixel++ << 2);
        }
      }
    }
  }

  let out = raw;
  if (!topOrigin || rightOrigin) {
    out = new Uint8Array(raw.length);
    const rowBytes = width << 2;
    if (!rightOrigin) {
      for (let y = 0; y < height; y++) {
        out.set(raw.subarray((height - 1 - y) * rowBytes, (height - y) * rowBytes), y * rowBytes);
      }
    } else {
      for (let y = 0; y < height; y++) {
        const sy = topOrigin ? y : height - 1 - y;
        for (let x = 0; x < width; x++) {
          const sx = width - 1 - x;
          const sOff = (sy * width + sx) << 2;
          const dOff = (y * width + x) << 2;
          out[dOff] = raw[sOff];
          out[dOff + 1] = raw[sOff + 1];
          out[dOff + 2] = raw[sOff + 2];
          out[dOff + 3] = raw[sOff + 3];
        }
      }
    }
  }

  let minA = 255;
  let maxA = 0;
  if (!isGray) {
    for (let i = 3; i < out.length; i += 4) {
      const a = out[i];
      if (a < minA) minA = a;
      if (a > maxA) maxA = a;
    }
  }
  return { width, height, data: out, hasAlphaVariation: maxA - minA > 6, isGrayscale: isGray };
}

function makeDataTexture(
  rgba: Uint8Array,
  width: number,
  height: number,
  srgb: boolean,
  repeat = true,
): THREE.DataTexture {
  const tex = new THREE.DataTexture(rgba, width, height, THREE.RGBAFormat);
  tex.flipY = true;
  tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.wrapS = repeat ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
  tex.wrapT = repeat ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = 8;
  tex.needsUpdate = true;
  return tex;
}

export interface LoadedPbrMaterial {
  /**
   * Custom TSL `MeshStandardNodeMaterial` wired via `worldMaterials.ts` (POM +
   * micro-detail + IBSP Lump 7 lightmaps) with zero shader recompiles on stream!
   */
  material: THREE.MeshStandardNodeMaterial;
  texWidth: number;
  texHeight: number;
  /** Resolves once off-thread Worker HD PBR textures finish streaming onto `material`. */
  streamingDone: Promise<void>;
}

function makeProceduralCanvasTexture(
  kind: string,
  baseHex: string,
  accentHex: string,
): { map: THREE.CanvasTexture; roughness: number } {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = baseHex;
  ctx.fillRect(0, 0, 256, 256);

  if (kind.includes('turf') || kind.includes('grass')) {
    for (let i = 0; i < 2400; i++) {
      const x = Math.abs((Math.sin(i * 12.9898) * 43758.5453) % 1) * 256;
      const y = Math.abs((Math.cos(i * 78.233) * 43758.5453) % 1) * 256;
      ctx.fillStyle = i % 2 === 0 ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.09)';
      ctx.fillRect(x, y, 2, 4);
    }
    ctx.strokeStyle = 'rgba(255,255,255,0.16)';
    ctx.lineWidth = 3;
    ctx.strokeRect(4, 4, 248, 248);
  } else if (kind.includes('bunker')) {
    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.lineWidth = 1;
    for (let i = 0; i < 256; i += 16) {
      ctx.beginPath();
      ctx.moveTo(i, 0); ctx.lineTo(i, 256);
      ctx.moveTo(0, i); ctx.lineTo(256, i);
      ctx.stroke();
    }
    ctx.fillStyle = accentHex;
    ctx.fillRect(0, 114, 256, 28);
  } else if (kind.includes('wood') || kind.includes('crate')) {
    for (let y = 0; y < 256; y += 32) {
      ctx.fillStyle = y % 64 === 0 ? 'rgba(0,0,0,0.08)' : 'rgba(255,255,255,0.04)';
      ctx.fillRect(0, y, 256, 30);
      ctx.fillStyle = 'rgba(0,0,0,0.28)';
      ctx.fillRect(0, y + 30, 256, 2);
    }
    ctx.strokeStyle = 'rgba(0,0,0,0.32)';
    ctx.lineWidth = 6;
    ctx.strokeRect(6, 6, 244, 244);
  } else {
    for (let i = 0; i < 1600; i++) {
      const px = Math.abs((Math.sin(i * 41.3) * 19283.7) % 1) * 256;
      const py = Math.abs((Math.cos(i * 19.7) * 91827.3) % 1) * 256;
      ctx.fillStyle = i % 2 === 0 ? 'rgba(255,255,255,0.035)' : 'rgba(0,0,0,0.06)';
      ctx.fillRect(px, py, 3, 3);
    }
    ctx.strokeStyle = 'rgba(0,0,0,0.22)';
    ctx.lineWidth = 3;
    ctx.strokeRect(2, 2, 252, 252);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = 8;
  return { map: tex, roughness: kind.includes('bunker') ? 0.36 : 0.78 };
}

function hashColor(name: string): [string, string] {
  const n = name.toLowerCase();
  if (n.includes('turf') || n.includes('grass')) return ['#2d5a36', '#3d7448'];
  if (n.includes('bunker_team1')) return ['#4f2a75', '#8f52d6'];
  if (n.includes('bunker_team2')) return ['#1b4d85', '#3ea6ff'];
  if (n.includes('bunker_center')) return ['#2d3540', '#f0a533'];
  if (n.includes('wood') || n.includes('crate') || n.includes('box')) return ['#7c5838', '#5c3f25'];
  if (n.includes('snow') || n.includes('ice') || n.includes('arctic')) return ['#cbd5e1', '#94a3b8'];
  if (n.includes('concrete') || n.includes('wall') || n.includes('stone')) return ['#5d6570', '#414954'];
  let h = 0;
  for (let i = 0; i < n.length; i++) h = (h * 31 + n.charCodeAt(i)) & 0xffff;
  const lum = 44 + (h % 24);
  return [`hsl(${h % 360}, 18%, ${lum}%)`, `hsl(${(h + 25) % 360}, 22%, ${lum - 10}%)`];
}

function stripExtKey(relPath: string): string {
  return relPath
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\.[^./]+$/, '')
    .toLowerCase();
}

export class PballAssetLoader {
  private retailTextures?: ReadonlySet<string>;

  setRetailTextures(files?: readonly string[]): void {
    this.retailTextures = files ? new Set(files) : undefined;
  }

  private readonly matCache = new Map<string, LoadedPbrMaterial>();
  private readonly imageLoader = new THREE.TextureLoader();
  private readonly workerPool = new TextureWorkerPool();
  private readonly cacheBaseUrl: string;
  private readonly defaultKtx2TranscoderPath: string;
  private cacheManifestPromise: Promise<PbrCacheManifest | null> | null = null;
  private ktx2Loader: Ktx2LoaderLike | null = null;
  private ktx2OwnsLoader = false;
  private ktx2ConfiguredRenderer: WebGpuFeatureRenderer | null = null;
  private ktx2DetectPromise: Promise<Ktx2LoaderLike | null> | null = null;

  constructor(options?: { cacheBaseUrl?: string; ktx2TranscoderPath?: string }) {
    this.cacheBaseUrl = (options?.cacheBaseUrl ?? '/.cache/pbr').replace(/\/+$/, '');
    this.defaultKtx2TranscoderPath = options?.ktx2TranscoderPath ?? `${this.cacheBaseUrl}/basis/`;
  }

  /**
   * Returns the currently attached (and WebGPU BC7-patched) KTX2 loader, if configured.
   */
  getKtx2Loader(): Ktx2LoaderLike | null {
    return this.ktx2Loader;
  }

  /**
   * Returns the resolved KTX2 transcoder capabilities (`bptcSupported`, `dxtSupported`,
   * `astcSupported`, etc.) for diagnostics and tests, or `null` if not yet configured.
   */
  getKtx2WorkerConfig(): Ktx2WorkerConfig | null {
    const cfg = (this.ktx2Loader as Partial<Ktx2LoaderPatchTarget> | null)?.workerConfig;
    return cfg ?? null;
  }

  /**
   * Optionally attaches a configured Three.js `KTX2Loader` so pre-baked `.ktx2`
   * assets in `.cache/pbr/` are preferred automatically when present in `manifest.json`.
   * Automatically applies {@link patchKtx2LoaderForWebGpu} when the loader exposes
   * `KTX2Loader` feature-detection hooks.
   */
  setKtx2Loader(loader: Ktx2LoaderLike | null, renderer?: WebGpuFeatureRenderer | null): void {
    if (this.ktx2OwnsLoader && this.ktx2Loader && this.ktx2Loader !== loader) {
      this.ktx2Loader.dispose?.();
    }
    this.ktx2Loader = loader;
    this.ktx2OwnsLoader = false;
    this.ktx2DetectPromise = null;
    if (renderer) {
      this.ktx2ConfiguredRenderer = renderer;
    }
    if (loader && this.isPatchableKtx2Loader(loader)) {
      patchKtx2LoaderForWebGpu(loader, renderer ?? this.ktx2ConfiguredRenderer);
    }
  }

  /**
   * Idempotently configures and patches a `KTX2Loader` for `renderer` so native WebGPU
   * unlocks `'texture-compression-bc'` -> BC7/BC6H (`bptcSupported = true`) while
   * preserving separate `EXT_texture_compression_bptc` checks on WebGL2 fallback.
   *
   * Lazy-safe: instantiates `KTX2Loader` and runs feature detection only — never fetches
   * `basis_transcoder.{js,wasm}` or `.ktx2` URLs unless `manifest.json` actually lists `.ktx2` maps.
   */
  configureWebGpuKtx2(
    renderer: WebGpuFeatureRenderer,
    options?: ConfigureWebGpuKtx2Options,
  ): Ktx2LoaderLike {
    const target = this.ensurePatchedKtx2Loader(options);
    const sameRendererAndDetected =
      this.ktx2ConfiguredRenderer === renderer &&
      isKtx2LoaderWebGpuPatched(target) &&
      target.workerConfig !== null;

    if (!sameRendererAndDetected) {
      const rendererChanged =
        this.ktx2ConfiguredRenderer !== null && this.ktx2ConfiguredRenderer !== renderer;
      this.ktx2ConfiguredRenderer = renderer;
      if (rendererChanged) {
        target.workerConfig = null;
      }
      patchKtx2LoaderForWebGpu(target, renderer);
      // If the WebGPURenderer backend has not finished async init yet, kick off
      // non-blocking async feature detection so BC7 unlocks as soon as init completes.
      if (target.workerConfig === null && typeof renderer.hasFeatureAsync === 'function') {
        this.ktx2DetectPromise = patchKtx2LoaderForWebGpuAsync(target, renderer)
          .then(() => target)
          .catch(() => target);
      } else {
        this.ktx2DetectPromise = null;
      }
    }
    return target;
  }

  /**
   * Async companion to {@link configureWebGpuKtx2} awaiting `detectSupportAsync(renderer)`
   * and guaranteeing native WebGPU BC7 (`bptcSupported`) reconciliation before resolving.
   */
  async configureWebGpuKtx2Async(
    renderer: WebGpuFeatureRenderer,
    options?: ConfigureWebGpuKtx2Options,
  ): Promise<Ktx2LoaderLike> {
    const target = this.ensurePatchedKtx2Loader(options);
    if (
      this.ktx2ConfiguredRenderer === renderer &&
      isKtx2LoaderWebGpuPatched(target) &&
      target.workerConfig !== null
    ) {
      return target;
    }
    this.ktx2ConfiguredRenderer = renderer;
    const pending = patchKtx2LoaderForWebGpuAsync(target, renderer)
      .then(() => target)
      .catch(() => {
        patchKtx2LoaderForWebGpu(target, renderer);
        return target;
      });
    this.ktx2DetectPromise = pending;
    await pending;
    return target;
  }

  /**
   * Disposes any internally owned `KTX2Loader` worker pool cleanly.
   */
  disposeKtx2Loader(): void {
    if (this.ktx2OwnsLoader && this.ktx2Loader) {
      this.ktx2Loader.dispose?.();
    }
    this.ktx2Loader = null;
    this.ktx2OwnsLoader = false;
    this.ktx2ConfiguredRenderer = null;
    this.ktx2DetectPromise = null;
  }

  private isPatchableKtx2Loader(
    loader: Ktx2LoaderLike,
  ): loader is Ktx2LoaderLike & Ktx2LoaderPatchTarget {
    const candidate = loader as Partial<Ktx2LoaderPatchTarget>;
    return (
      'workerConfig' in candidate ||
      typeof candidate.detectSupport === 'function' ||
      typeof candidate.detectSupportAsync === 'function'
    );
  }

  private ensurePatchedKtx2Loader(
    options?: ConfigureWebGpuKtx2Options,
  ): Ktx2LoaderLike & Ktx2LoaderPatchTarget {
    if (options?.loader) {
      if (this.ktx2OwnsLoader && this.ktx2Loader && this.ktx2Loader !== options.loader) {
        this.ktx2Loader.dispose?.();
      }
      this.ktx2Loader = options.loader;
      this.ktx2OwnsLoader = false;
      return options.loader;
    }

    if (this.ktx2Loader && this.isPatchableKtx2Loader(this.ktx2Loader)) {
      return this.ktx2Loader;
    }

    const loader = new KTX2Loader();
    loader.setTranscoderPath(options?.transcoderPath ?? this.defaultKtx2TranscoderPath);
    loader.setWorkerLimit(Math.max(1, Math.min(4, options?.workerLimit ?? 2)));
    const typedLoader = loader as unknown as Ktx2LoaderLike & Ktx2LoaderPatchTarget;
    this.ktx2Loader = typedLoader;
    this.ktx2OwnsLoader = true;
    return typedLoader;
  }

  /**
   * Probes `/.cache/pbr/manifest.json` ONCE per session. Safely ignores 404s and
   * Vite SPA `text/html` fallbacks so missing caches incur zero warnings or retries.
   */
  private loadCacheManifest(): Promise<PbrCacheManifest | null> {
    if (this.cacheManifestPromise) return this.cacheManifestPromise;
    this.cacheManifestPromise = (async () => {
      try {
        const resp = await fetch(`${this.cacheBaseUrl}/manifest.json`);
        if (!resp.ok) return null;
        const ct = (resp.headers.get('content-type') || '').toLowerCase();
        if (ct.includes('text/html')) return null;
        const parsed = (await resp.json()) as Partial<PbrCacheManifest> | null;
        if (!parsed || parsed.version !== 1 || !parsed.entries || typeof parsed.entries !== 'object') {
          return null;
        }
        return parsed as PbrCacheManifest;
      } catch {
        return null;
      }
    })();
    return this.cacheManifestPromise;
  }

  private async loadBitmapTextureFromUrl(
    url: string,
    srgb: boolean,
  ): Promise<{ tex: THREE.Texture; width: number; height: number } | null> {
    try {
      const resp = await fetch(url);
      if (!resp.ok) return null;
      const ct = (resp.headers.get('content-type') || '').toLowerCase();
      if (ct.includes('text/html')) return null;
      const blob = await resp.blob();
      if (typeof createImageBitmap === 'function') {
        const bitmap = await createImageBitmap(blob, { imageOrientation: 'flipY' });
        const tex = new THREE.Texture(bitmap);
        tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
        tex.wrapS = THREE.RepeatWrapping;
        tex.wrapT = THREE.RepeatWrapping;
        tex.generateMipmaps = true;
        tex.minFilter = THREE.LinearMipmapLinearFilter;
        tex.magFilter = THREE.LinearFilter;
        tex.anisotropy = 8;
        tex.needsUpdate = true;
        return { tex, width: bitmap.width, height: bitmap.height };
      }
      const objUrl = URL.createObjectURL(blob);
      const tex = await this.imageLoader.loadAsync(objUrl);
      URL.revokeObjectURL(objUrl);
      tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
      tex.wrapS = THREE.RepeatWrapping;
      tex.wrapT = THREE.RepeatWrapping;
      tex.anisotropy = 8;
      const img = tex.image as { width?: number; height?: number } | undefined;
      return { tex, width: img?.width ?? 256, height: img?.height ?? 256 };
    } catch {
      return null;
    }
  }

  /**
   * Loads a single pre-baked channel from `.cache/pbr/` (`.ktx2` if a KTX2 loader is active,
   * otherwise `.webp`) with silent `null` fallback to raw `/assets/pball/` on any miss.
   */
  private async loadCachedChannel(
    entry: PbrCacheEntry | undefined,
    channel: keyof PbrCacheChannelMap,
    srgb: boolean,
  ): Promise<{ tex: THREE.Texture; width: number; height: number } | null> {
    if (!entry) return null;

    const ktxRel = entry.ktx2?.[channel];
    if (ktxRel && this.ktx2Loader) {
      if (this.ktx2DetectPromise) {
        await this.ktx2DetectPromise;
      }
      const activeLoader = this.ktx2Loader;
      const ready =
        activeLoader !== null &&
        (!this.isPatchableKtx2Loader(activeLoader) || activeLoader.workerConfig !== null);
      if (ready && activeLoader) {
        try {
          const url = `${this.cacheBaseUrl}/${ktxRel.replace(/^\/+/, '')}`;
          const tex = await activeLoader.loadAsync(url);
          tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
          tex.wrapS = THREE.RepeatWrapping;
          tex.wrapT = THREE.RepeatWrapping;
          tex.anisotropy = 8;
          tex.needsUpdate = true;
          return { tex, width: entry.width || 256, height: entry.height || 256 };
        } catch {
          // Fall through silently to WebP or raw source (zero console noise!)
        }
      }
    }

    const webpRel = entry.maps?.[channel];
    if (!webpRel) return null;
    return this.loadBitmapTextureFromUrl(`${this.cacheBaseUrl}/${webpRel.replace(/^\/+/, '')}`, srgb);
  }

  private async loadTextureUrl(
    relPath: string,
    srgb: boolean,
    preserveAlpha = false,
    decodeKind?: TextureDecodeKind,
  ): Promise<{
    tex: THREE.Texture;
    roughnessFromAlpha?: THREE.DataTexture;
    width: number;
    height: number;
  } | null> {
    const clean = relPath.replace(/^\/+/, '');
    const url = `/assets/pball/${clean}`;
    const lower = clean.toLowerCase();

    if (lower.endsWith('.wal')) {
      let decoded: DecodedRgba | null = null;
      if (this.workerPool.available) {
        decoded = await this.workerPool.decode(url, false, 'wal');
      } else {
        try {
          const resp = await fetch(url);
          if (resp.ok) {
            const wal = decodeWal(new Uint8Array(await resp.arrayBuffer()));
            decoded = { width: wal.width, height: wal.height, data: wal.data };
          }
        } catch {
          return null;
        }
      }
      if (!decoded) return null;
      const tex = makeDataTexture(decoded.data, decoded.width, decoded.height, srgb);
      return { tex, width: decoded.width, height: decoded.height };
    }

    if (lower.endsWith('.tga')) {
      // Off-main-thread Web Worker TGA decode (color + `*_h.tga` grayscale height maps)
      // + DP3 roughness split (skipped for alpha-cutout fences/grates & height maps!)
      const kind: TextureDecodeKind = decodeKind ?? 'tga';
      const splitRoughness = srgb && !preserveAlpha && kind !== 'tga-height';
      let decoded: DecodedRgba | null = null;
      if (this.workerPool.available) {
        decoded = await this.workerPool.decode(url, splitRoughness, kind);
      } else {
        try {
          const resp = await fetch(url);
          if (resp.ok) {
            const raw = decodeTga(new Uint8Array(await resp.arrayBuffer()));
            if (splitRoughness && raw.hasAlphaVariation) {
              const rough = new Uint8Array(raw.data.length);
              for (let i = 0; i < raw.data.length; i += 4) {
                const a = raw.data[i + 3];
                raw.data[i + 3] = 255;
                rough[i] = a;
                rough[i + 1] = a;
                rough[i + 2] = a;
                rough[i + 3] = 255;
              }
              decoded = { width: raw.width, height: raw.height, data: raw.data, roughnessData: rough };
            } else {
              decoded = raw;
            }
          }
        } catch {
          return null;
        }
      }
      if (!decoded) return null;
      const tex = makeDataTexture(decoded.data, decoded.width, decoded.height, srgb);
      const roughnessFromAlpha = decoded.roughnessData
        ? makeDataTexture(decoded.roughnessData, decoded.width, decoded.height, false)
        : undefined;
      return { tex, roughnessFromAlpha, width: decoded.width, height: decoded.height };
    }

    // Standard JPG/PNG/WebP decoded off-thread via createImageBitmap when supported
    return this.loadBitmapTextureFromUrl(url, srgb);
  }

  /**
   * Returns a render-ready TSL `MeshStandardNodeMaterial` IMMEDIATELY (0ms stall!) using
   * `.mat` originalWidth/Height (so UVs are exact on Frame 1!) while Workers stream
   * `.cache/pbr/` (WebP/KTX2) or full HD `dp3rm/*.tga` albedo + roughness + normal +
   * `*_h.tga` height + emissive maps (with retail `.wal` fallback) in parallel.
   */
  getStreamingMaterial(
    bspTextureName: string,
    matLookup: Record<string, BspMaterialDef>,
    usePballAssets: boolean,
  ): LoadedPbrMaterial {
    const normKey = bspTextureName.replace(/\\/g, '/').toLowerCase();
    const def = matLookup[`textures/${normKey}`] ?? matLookup[normKey];
    // Shared BSP names can resolve to different maps, surface properties and UV scales.
    // Reuse equivalent bindings even when the map's lookup object has been rebuilt.
    const cacheKey = usePballAssets
      ? JSON.stringify([
          normKey, def?.textureBase, def?.textureNormals, def?.textureHeight, def?.textureEmissive,
          def?.originalWidth, def?.originalHeight, def?.bumpScale, def?.metalnessFactor,
          def?.roughnessOverride, def?.isLight,
        ])
      : `b:${normKey}`;
    const cached = this.matCache.get(cacheKey);
    if (cached) return cached;

    const [baseHex, accentHex] = hashColor(normKey);

    if (!usePballAssets) {
      const proc = makeProceduralCanvasTexture(normKey, baseHex, accentHex);
      const mat = createWorldMaterial(normKey, {
        map: proc.map,
        roughness: proc.roughness,
        metalness: normKey.includes('metal') ? 0.65 : 0.05,
      });
      const entry: LoadedPbrMaterial = {
        material: mat,
        texWidth: 256,
        texHeight: 256,
        streamingDone: Promise.resolve(),
      };
      this.matCache.set(cacheKey, entry);
      return entry;
    }

    const isAlphaCutout = ALPHA_CUTOUT_RE.test(normKey);
    const initialRoughness =
      def?.roughnessOverride !== undefined && def.roughnessOverride >= 0 ? def.roughnessOverride : 0.72;
    const initialMetalness = def?.metalnessFactor ?? 0.04;

    // Immediate crisp tinted TSL world material on Frame 1 -> upgraded via updateWorldMaterialMaps (0 shader recompile!)
    const mat = createWorldMaterial(normKey, {
      roughness: initialRoughness,
      metalness: initialMetalness,
      bumpScale: def?.bumpScale,
      isLight: def?.isLight,
    });
    mat.color.set(baseHex);

    const texWidth = def?.originalWidth ?? 256;
    const texHeight = def?.originalHeight ?? 256;

    const retail = this.retailTextures;
    const streamingDone = (async () => {
      const manifest = await this.loadCacheManifest();
      const baseStem = def?.textureBase ? stripExtKey(def.textureBase) : `textures/${normKey}`;
      const cacheEntry = manifest?.entries[baseStem] ?? manifest?.entries[`textures/${normKey}`];

      // Launch albedo (+ optional cached roughness), normal, height (`*_h.tga`), and emissive in parallel!
      const loadBase = async (): Promise<{
        tex: THREE.Texture;
        roughnessFromAlpha?: THREE.Texture;
        width: number;
        height: number;
      } | null> => {
        if (cacheEntry) {
          const [cAlbedo, cRough] = await Promise.all([
            this.loadCachedChannel(cacheEntry, 'albedo', true),
            !isAlphaCutout ? this.loadCachedChannel(cacheEntry, 'roughness', false) : Promise.resolve(null),
          ]);
          if (cAlbedo) {
            return {
              tex: cAlbedo.tex,
              roughnessFromAlpha: cRough?.tex,
              width: cAlbedo.width,
              height: cAlbedo.height,
            };
          }
        }
        if (def?.textureBase) {
          const loaded = await this.loadTextureUrl(def.textureBase, true, isAlphaCutout, 'tga');
          if (loaded) return loaded;
        }
        // Fallback chain: standard images first, then retail Quake 2 `.wal` decoder!
        const exts = isAlphaCutout ? ['.png', '.tga', '.jpg', '.wal'] : ['.jpg', '.png', '.tga', '.wal'];
        for (const ext of exts) {
          if (retail && !retail.has(normKey + ext)) continue;
          const loaded = await this.loadTextureUrl(
            `textures/${normKey}${ext}`,
            true,
            isAlphaCutout,
            ext === '.wal' ? 'wal' : 'tga',
          );
          if (loaded) return loaded;
        }
        return null;
      };

      const loadNormal = async (): Promise<THREE.Texture | null> => {
        if (cacheEntry) {
          const cNorm = await this.loadCachedChannel(cacheEntry, 'normal', false);
          if (cNorm) return cNorm.tex;
        }
        if (!def?.textureNormals) return null;
        const loaded = await this.loadTextureUrl(def.textureNormals, false, false, 'tga');
        return loaded?.tex ?? null;
      };

      const loadHeight = async (): Promise<THREE.Texture | null> => {
        if (isAlphaCutout) return null;
        if (cacheEntry) {
          const cHeight = await this.loadCachedChannel(cacheEntry, 'height', false);
          if (cHeight) return cHeight.tex;
        }
        if (!def?.textureHeight) return null;
        const loaded = await this.loadTextureUrl(def.textureHeight, false, false, 'tga-height');
        return loaded?.tex ?? null;
      };

      const loadEmissive = async (): Promise<THREE.Texture | null> => {
        if (cacheEntry) {
          const cEm = await this.loadCachedChannel(cacheEntry, 'emissive', true);
          if (cEm) return cEm.tex;
        }
        if (!def?.textureEmissive) return null;
        const loaded = await this.loadTextureUrl(def.textureEmissive, true, false, 'tga');
        return loaded?.tex ?? null;
      };

      const [baseLoaded, normTex, heightTex, emTex] = await Promise.all([
        loadBase(),
        loadNormal(),
        loadHeight(),
        loadEmissive(),
      ]);

      if (baseLoaded) {
        mat.color.setHex(0xffffff);
        const slots: Partial<WorldPbrSlots> = {
          map: baseLoaded.tex,
          isLight: Boolean(def?.isLight),
        };
        if (baseLoaded.roughnessFromAlpha) {
          slots.roughnessMap = baseLoaded.roughnessFromAlpha;
          slots.roughness = 1.0;
        }
        if (normTex) {
          slots.normalMap = normTex;
          slots.normalScale = Math.min(1.4, Math.max(0.25, def?.bumpScale ?? 0.65));
        }
        if (heightTex) {
          slots.heightMap = heightTex;
          slots.bumpScale = def?.bumpScale ?? 0.65;
        }
        if (emTex) {
          slots.emissiveMap = emTex;
        }
        updateWorldMaterialMaps(mat, slots);
      } else {
        const proc = makeProceduralCanvasTexture(normKey, baseHex, accentHex);
        mat.color.setHex(0xffffff);
        updateWorldMaterialMaps(mat, {
          map: proc.map,
          roughness: proc.roughness,
        });
      }
    })();

    const entry: LoadedPbrMaterial = { material: mat, texWidth, texHeight, streamingDone };
    this.matCache.set(cacheKey, entry);
    return entry;
  }

  // Backward-compatible async wrapper
  async loadMaterial(
    bspTextureName: string,
    matLookup: Record<string, BspMaterialDef>,
    usePballAssets: boolean,
  ): Promise<LoadedPbrMaterial> {
    const entry = this.getStreamingMaterial(bspTextureName, matLookup, usePballAssets);
    await entry.streamingDone;
    return entry;
  }

  /**
   * Parallel 6-face DP3 skybox loader with exact Quake 2 (Z-up `sky.c`) -> Three.js `CubeTexture`
   * face mapping (`[+X,-X,+Y,-Y,+Z,-Z]` = `['lf','rt','up(+90°)','dn(-90°)','ft','bk']`)
   * so all 6 skybox seams match seamlessly to the pixel!
   */
  async loadSkyCube(skyName: string, extension?: string | null): Promise<THREE.CubeTexture | null> {
    if (!skyName || skyName === 'dusk' || extension === null) return null;
    const formats = extension ? [extension] : ['.tga', '.jpg', '.png'];
    const faceSpecs: { suf: string; rotRad: number }[] = [
      { suf: 'lf', rotRad: 0 },
      { suf: 'rt', rotRad: 0 },
      { suf: 'up', rotRad: Math.PI / 2 },
      { suf: 'dn', rotRad: -Math.PI / 2 },
      { suf: 'ft', rotRad: 0 },
      { suf: 'bk', rotRad: 0 },
    ];

    const orientCanvas = (
      src: HTMLCanvasElement | ImageBitmap,
      width: number,
      height: number,
      rotRad: number,
    ): HTMLCanvasElement | ImageBitmap => {
      if (rotRad === 0) return src;
      const out = document.createElement('canvas');
      out.width = width;
      out.height = height;
      const octx = out.getContext('2d')!;
      octx.translate(width * 0.5, height * 0.5);
      octx.rotate(rotRad);
      octx.drawImage(src, -width * 0.5, -height * 0.5, width, height);
      return out;
    };

    const loadFace = async (spec: { suf: string; rotRad: number }): Promise<HTMLCanvasElement | ImageBitmap | null> => {
      for (const ext of formats) {
        const url = `/assets/pball/env/${skyName}${spec.suf}${ext}`;
        if (ext === '.tga') {
          const dec = this.workerPool.available
            ? await this.workerPool.decode(url, false, 'tga')
            : await fetch(url)
                .then((r) => (r.ok ? r.arrayBuffer() : null))
                .then((buf) => (buf ? decodeTga(new Uint8Array(buf)) : null))
                .catch(() => null);
          if (!dec) continue;
          const c = document.createElement('canvas');
          c.width = dec.width;
          c.height = dec.height;
          const ctx = c.getContext('2d')!;
          const imgData = new ImageData(new Uint8ClampedArray(dec.data.buffer as ArrayBuffer), dec.width, dec.height);
          ctx.putImageData(imgData, 0, 0);
          return orientCanvas(c, dec.width, dec.height, spec.rotRad);
        } else {
          try {
            const resp = await fetch(url);
            if (!resp.ok) continue;
            const blob = await resp.blob();
            const bmp = await createImageBitmap(blob);
            return orientCanvas(bmp, bmp.width, bmp.height, spec.rotRad);
          } catch {
            continue;
          }
        }
      }
      return null;
    };

    const faces = await Promise.all(faceSpecs.map(loadFace));
    if (faces.some((f) => f === null)) return null;

    const cube = new THREE.CubeTexture(faces as (HTMLCanvasElement | ImageBitmap)[]);
    cube.colorSpace = THREE.SRGBColorSpace;
    cube.flipY = false;
    cube.wrapS = THREE.ClampToEdgeWrapping;
    cube.wrapT = THREE.ClampToEdgeWrapping;
    cube.generateMipmaps = true;
    cube.minFilter = THREE.LinearMipmapLinearFilter;
    cube.magFilter = THREE.LinearFilter;
    cube.needsUpdate = true;
    return cube;
  }
}
