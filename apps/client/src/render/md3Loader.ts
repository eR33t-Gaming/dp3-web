import * as THREE from 'three/webgpu';
import type { TeamColor } from '@dp3/bsp';
import { MARKER_PROFILES, MarkerId } from '@dp3/sim';
import { selectPreferredMarkerAssetPath } from '../visuals/wave2/ktx2WebGpuPatch.js';
import { decodeTga } from './textures.js';

export const MD3_MAGIC = 'IDP3';
export const MD3_VERSION = 15;
export const MD3_XYZ_SCALE = 1 / 64;

export const MD2_MAGIC = 'IDP2';
export const MD2_VERSION = 8;

const Q2_TO_M = 1 / 32;

export type Md3ForwardAxis = '+x' | '-y' | '+y';

export interface Md3MarkerAssetSpec {
  /** Primary preferred mesh path (`g_<dir>/tris.md3` for 7/8 markers, `g_pgp/w_pgp.md3` for PGP). */
  md3Path: string;
  /** Guaranteed legacy 198-frame fallback path (`g_<dir>/w_*.md3`). */
  fallbackMd3Path: string;
  /** Verified forward barrel axis of `md3Path` in raw Q2 MD3 coordinates. */
  forwardAxis: Md3ForwardAxis;
  /** Target real-world overall marker length in meters when held in third-person hands. */
  targetLengthMeters: number;
  /** Fraction from rear end toward barrel tip where the right-hand trigger grip sits. */
  gripFromRearFrac: number;
  /** Fraction from bottom toward top where the right-hand trigger grip sits. */
  gripHeightFrac: number;
  albedoPaths: string[];
  normalPath: string;
}

/**
 * Exact DP3 read-only asset paths under `/assets/pball/` for every playable marker (third-person).
 * Uses compact high-detail single-frame `g_*\/tris.md3` (60–94 KB, 3,008–4,768 tris — ~15x denser
 * & ~9x smaller than legacy 198-frame `w_*.md3`!) with `w_pgp.md3` for PGP and graceful fallback.
 */
export const MARKER_MD3_ASSETS: Record<MarkerId, Md3MarkerAssetSpec> = {
  autococker: {
    md3Path: selectPreferredMarkerAssetPath('autococker').preferredPath,
    fallbackMd3Path: 'models/weapons/g_autoc/w_autoc.md3',
    forwardAxis: '-y',
    targetLengthMeters: 0.66,
    gripFromRearFrac: 0.34,
    gripHeightFrac: 0.34,
    albedoPaths: ['models/weapons/g_autoc/skin.png', 'models/weapons/g_autoc/skin.jpg'],
    normalPath: 'models/weapons/g_autoc/skin_n.png',
  },
  automag: {
    md3Path: selectPreferredMarkerAssetPath('automag').preferredPath,
    fallbackMd3Path: 'models/weapons/g_autom/w_autom.md3',
    forwardAxis: '-y',
    targetLengthMeters: 0.64,
    gripFromRearFrac: 0.22,
    gripHeightFrac: 0.32,
    albedoPaths: ['models/weapons/g_autom/skin.png', 'models/weapons/g_autom/skin.jpg'],
    normalPath: 'models/weapons/g_autom/skin_n.png',
  },
  pgp: {
    md3Path: selectPreferredMarkerAssetPath('pgp').preferredPath,
    fallbackMd3Path: 'models/weapons/g_pgp/w_pgp.md3',
    forwardAxis: '+x',
    targetLengthMeters: 0.36,
    gripFromRearFrac: 0.16,
    gripHeightFrac: 0.34,
    albedoPaths: ['models/weapons/g_pgp/pgp_skin.png', 'models/weapons/g_pgp/pgp_skin.jpg'],
    normalPath: 'models/weapons/g_pgp/pgp_skin_n.png',
  },
  carbine: {
    md3Path: selectPreferredMarkerAssetPath('carbine').preferredPath,
    fallbackMd3Path: 'models/weapons/g_68carbine/w_68carbine.md3',
    forwardAxis: '+y', // Empirical DP3 check: g_68carbine/tris.md3 barrel points +Y (opposite other 6!)
    targetLengthMeters: 0.62,
    gripFromRearFrac: 0.16,
    gripHeightFrac: 0.34,
    albedoPaths: ['models/weapons/g_68carbine/skin.png', 'models/weapons/g_68carbine/skin.jpg'],
    normalPath: 'models/weapons/g_68carbine/skin_n.png',
  },
  spyder: {
    md3Path: selectPreferredMarkerAssetPath('spyder').preferredPath,
    fallbackMd3Path: 'models/weapons/g_spyder/w_spyder.md3',
    forwardAxis: '-y',
    targetLengthMeters: 0.62,
    gripFromRearFrac: 0.22,
    gripHeightFrac: 0.34,
    albedoPaths: ['models/weapons/g_spyder/skin.png'],
    normalPath: 'models/weapons/g_spyder/skin_n.png',
  },
  stingray: {
    md3Path: selectPreferredMarkerAssetPath('stingray').preferredPath,
    fallbackMd3Path: 'models/weapons/g_sting/w_sting.md3',
    forwardAxis: '-y',
    targetLengthMeters: 0.58,
    gripFromRearFrac: 0.14,
    gripHeightFrac: 0.36,
    albedoPaths: ['models/weapons/g_sting/skin.png'],
    normalPath: 'models/weapons/g_sting/skin_n.png',
  },
  trracer: {
    md3Path: selectPreferredMarkerAssetPath('trracer').preferredPath,
    fallbackMd3Path: 'models/weapons/g_trrac/w_trrac.md3',
    forwardAxis: '-y',
    targetLengthMeters: 0.62,
    gripFromRearFrac: 0.14,
    gripHeightFrac: 0.36,
    albedoPaths: ['models/weapons/g_trrac/skin.png'],
    normalPath: 'models/weapons/g_trrac/skin_n.png',
  },
  vm68: {
    md3Path: selectPreferredMarkerAssetPath('vm68').preferredPath,
    fallbackMd3Path: 'models/weapons/g_vm68/w_vm68.md3',
    forwardAxis: '-y',
    targetLengthMeters: 0.66,
    gripFromRearFrac: 0.16,
    gripHeightFrac: 0.34,
    albedoPaths: ['models/weapons/g_vm68/skin.png'],
    normalPath: 'models/weapons/g_vm68/skin_n.png',
  },
};

/**
 * Locked exact paths for all 8 real DP3 first-person viewmodels under `/assets/pball/`.
 * `pgp` contains 10 real pump frames (`body`/`pump`/`hand`); `trracer` contains 5 real pump frames.
 */
export const VIEWMODEL_MD3_PATHS: Record<MarkerId, string> = {
  autococker: 'models/weapons/v_autoc/tris.md3',
  automag: 'models/weapons/v_autom/tris.md3',
  pgp: 'models/weapons/v_pgp/tris.md3',
  carbine: 'models/weapons/v_68carbine/tris.md3',
  spyder: 'models/weapons/v_spyder/tris.md3',
  stingray: 'models/weapons/v_sting/tris.md3',
  trracer: 'models/weapons/v_trrac/tris.md3',
  vm68: 'models/weapons/v_vm68/tris.md3',
};

export interface Md3ViewModelSurfaceTexSpec {
  manifestKey: string;
  albedoPaths: string[];
  normalPaths: string[];
  defaultMetalness: number;
  defaultRoughness: number;
}

export interface Md3ViewModelAssetSpec {
  md3Path: string;
  hasHopper: boolean;
  /** Default single-skin spec for unified markers (or fallback). */
  skin: Md3ViewModelSurfaceTexSpec;
  /** Optional per-surface skin overrides keyed by lowercase MD3 surface name (e.g. `v_pgp`: body/pump/hand). */
  surfaceSkins?: Record<string, Md3ViewModelSurfaceTexSpec>;
}

export const VIEWMODEL_ASSET_SPECS: Record<MarkerId, Md3ViewModelAssetSpec> = {
  autococker: {
    md3Path: VIEWMODEL_MD3_PATHS.autococker,
    hasHopper: true,
    skin: {
      manifestKey: 'autococker',
      albedoPaths: ['models/weapons/v_autoc/skin.png'],
      normalPaths: ['models/weapons/v_autoc/skin_n.png'],
      defaultMetalness: 0.44,
      defaultRoughness: 0.36,
    },
  },
  automag: {
    md3Path: VIEWMODEL_MD3_PATHS.automag,
    hasHopper: true,
    skin: {
      manifestKey: 'automag',
      albedoPaths: ['models/weapons/v_autom/skin.png'],
      normalPaths: ['models/weapons/v_autom/skin_n.png'],
      defaultMetalness: 0.52,
      defaultRoughness: 0.32,
    },
  },
  pgp: {
    md3Path: VIEWMODEL_MD3_PATHS.pgp,
    hasHopper: false,
    skin: {
      manifestKey: 'pgp_body',
      albedoPaths: ['models/weapons/v_pgp/dp3_body_base.tga', 'models/weapons/v_pgp/skin.jpg'],
      normalPaths: ['models/weapons/v_pgp/dp3_body_normal.tga'],
      defaultMetalness: 0.78,
      defaultRoughness: 0.28,
    },
    surfaceSkins: {
      body: {
        manifestKey: 'pgp_body',
        albedoPaths: ['models/weapons/v_pgp/dp3_body_base.tga', 'models/weapons/v_pgp/skin.jpg'],
        normalPaths: ['models/weapons/v_pgp/dp3_body_normal.tga'],
        defaultMetalness: 0.82,
        defaultRoughness: 0.32,
      },
      pump: {
        manifestKey: 'pgp_pump',
        albedoPaths: ['models/weapons/v_pgp/dp3_pump_base.tga', 'models/weapons/v_pgp/skin.jpg'],
        normalPaths: ['models/weapons/v_pgp/dp3_pump_normal.tga'],
        defaultMetalness: 0.72,
        defaultRoughness: 0.28,
      },
      hand: {
        manifestKey: 'pgp_hand',
        albedoPaths: ['models/weapons/v_pgp/dp3_hand_base.tga', 'models/weapons/v_pgp/skin.jpg'],
        normalPaths: ['models/weapons/v_pgp/dp3_hand_normal.tga'],
        defaultMetalness: 0.06,
        defaultRoughness: 0.76,
      },
    },
  },
  carbine: {
    md3Path: VIEWMODEL_MD3_PATHS.carbine,
    hasHopper: true,
    skin: {
      manifestKey: 'carbine',
      albedoPaths: ['models/weapons/v_68carbine/skin.png', 'models/weapons/v_68carbine/skin.jpg'],
      normalPaths: ['models/weapons/v_68carbine/skin_n.png'],
      defaultMetalness: 0.36,
      defaultRoughness: 0.42,
    },
  },
  spyder: {
    md3Path: VIEWMODEL_MD3_PATHS.spyder,
    hasHopper: true,
    skin: {
      manifestKey: 'spyder',
      albedoPaths: ['models/weapons/v_spyder/skin.png'],
      normalPaths: ['models/weapons/v_spyder/skin_n.png'],
      defaultMetalness: 0.48,
      defaultRoughness: 0.34,
    },
  },
  stingray: {
    md3Path: VIEWMODEL_MD3_PATHS.stingray,
    hasHopper: true,
    skin: {
      manifestKey: 'stingray',
      albedoPaths: ['models/weapons/v_sting/skin.png', 'models/weapons/v_sting/skin.tga'],
      normalPaths: ['models/weapons/v_sting/skin_n.png'],
      defaultMetalness: 0.32,
      defaultRoughness: 0.44,
    },
  },
  trracer: {
    md3Path: VIEWMODEL_MD3_PATHS.trracer,
    hasHopper: true,
    skin: {
      manifestKey: 'trracer',
      albedoPaths: ['models/weapons/v_trrac/skin.png', 'models/weapons/v_trrac/skin.jpg'],
      normalPaths: ['models/weapons/v_trrac/skin_n.png'],
      defaultMetalness: 0.38,
      defaultRoughness: 0.42,
    },
  },
  vm68: {
    md3Path: VIEWMODEL_MD3_PATHS.vm68,
    hasHopper: true,
    skin: {
      manifestKey: 'vm68',
      albedoPaths: ['models/weapons/v_vm68/skin.png', 'models/weapons/v_vm68/skin.jpg'],
      normalPaths: ['models/weapons/v_vm68/skin_n.png'],
      defaultMetalness: 0.42,
      defaultRoughness: 0.40,
    },
  },
};

/**
 * Locked shared item `.md3`/`.md2` path contract used by `models.ts`, `worldPickups.ts`,
 * and `droppedGearVfx.ts` (all relative to `/assets/pball/`).
 */
export const ITEM_MODEL_PATHS = {
  hopper: 'models/items/hopper/tris.md3',
  barrel: 'models/items/barrel/tris.md3',
  co2_12g: 'models/items/co2/12g/tris.md3',
  co2_7oz: 'models/items/co2/7oz/tris.md3',
  co2_12oz: 'models/items/co2/12oz/tris.md3',
  co2_20oz: 'models/items/co2/20oz/tris.md3',
  flag: 'models/items/flag/tris.md2',
  grenade_paint_air: 'models/items/grenades/paint/air.md2',
  grenade_paint_ground: 'models/items/grenades/paint/ground.md2',
  grenade_smoke_air: 'models/items/grenades/smoke/air.md2',
  grenade_smoke_ground: 'models/items/grenades/smoke/ground.md2',
} as const;

export type ItemModelKey = keyof typeof ITEM_MODEL_PATHS;

/** Verified DP2/DP3 flag skin TGA mapping for all 4 teams + neutral gold. */
export const FLAG_SKIN_PATHS: Record<TeamColor | 'neutral', string> = {
  neutral: 'models/items/flag/skin0.tga',
  red: 'models/items/flag/skin1.tga',
  blue: 'models/items/flag/skin2.tga',
  purple: 'models/items/flag/skin5.tga',
  yellow: 'models/items/flag/skin8.tga',
};

export interface CharAtlasTileRect {
  u0: number;
  v0: number;
  u1: number;
  v1: number;
}

export interface CharAtlasWeaponEntry {
  width?: number;
  height?: number;
  albedo?: string;
  normal?: string;
  albedoUrl?: string;
  normalUrl?: string;
  roughness?: number;
  metalness?: number;
}

export interface CharAtlasManifest {
  version?: number;
  atlas?: {
    width?: number;
    height?: number;
    uvOrientation?: string;
    files?: {
      albedo?: string;
      maskRough?: string;
      normal?: string;
    };
    parts?: Record<string, CharAtlasTileRect>;
    albedo?: string;
    maskRough?: string;
    normal?: string;
  };
  face?: CharAtlasWeaponEntry;
  albedo?: string;
  maskRough?: string;
  normal?: string;
  tiles?: Record<string, CharAtlasTileRect>;
  parts?: Record<string, CharAtlasTileRect>;
  rects?: Record<string, CharAtlasTileRect>;
  weapons?: Record<string, CharAtlasWeaponEntry>;
  viewmodels?: Record<string, CharAtlasWeaponEntry>;
}

let charManifestPromise: Promise<CharAtlasManifest | null> | null = null;

/**
 * Fetches `/.cache/char/manifest.json` ONCE per session (transparently ignoring 404 or
 * Vite's SPA HTML fallback when unbaked so standalone mode has zero console errors).
 */
export function loadCharAtlasManifest(): Promise<CharAtlasManifest | null> {
  if (charManifestPromise) return charManifestPromise;
  charManifestPromise = (async (): Promise<CharAtlasManifest | null> => {
    if (typeof fetch !== 'function') return null;
    try {
      const resp = await fetch('/.cache/char/manifest.json');
      if (!resp.ok) return null;
      const ctype = resp.headers.get('content-type') ?? '';
      if (ctype && !ctype.includes('json') && !ctype.includes('text/plain')) return null;
      const text = await resp.text();
      if (!text.trim().startsWith('{')) return null;
      return JSON.parse(text) as CharAtlasManifest;
    } catch {
      return null;
    }
  })();
  return charManifestPromise;
}

export function resolveCharCacheUrl(relOrAbs: string): string {
  if (relOrAbs.startsWith('/') || relOrAbs.startsWith('http://') || relOrAbs.startsWith('https://')) {
    return relOrAbs;
  }
  return `/.cache/char/${relOrAbs.replace(/^\.?\//, '')}`;
}

// ============================================================================
// MD3 (IDP3 v15) MULTI-FRAME PARSER & ZERO-GC INTERPOLATION
// ============================================================================

export interface ParsedMd3Frame {
  mins: [number, number, number];
  maxs: [number, number, number];
  localOrigin: [number, number, number];
  radius: number;
  name: string;
}

export interface ParsedMd3Tag {
  name: string;
  origin: [number, number, number];
  axis: [
    number, number, number,
    number, number, number,
    number, number, number,
  ];
}

export interface ParsedMd3Surface {
  name: string;
  numFrames: number;
  numVerts: number;
  numTriangles: number;
  shaders: string[];
  /** Vertex positions for the selected `frameIndex` (in transformed output space). */
  positions: Float32Array;
  /** Vertex normals for the selected `frameIndex` (outward-aligned in transformed space). */
  normals: Float32Array;
  /** All decoded frame vertex position arrays (`length === numFrames` when `allFrames` is true). */
  framePositions: Float32Array[];
  /** All decoded frame vertex normal arrays (`length === numFrames` when `allFrames` is true). */
  frameNormals: Float32Array[];
  uvs: Float32Array;
  indices: Uint16Array | Uint32Array;
  boundsMin: [number, number, number];
  boundsMax: [number, number, number];
}

export interface ParsedMd3Model {
  name: string;
  version: number;
  flags: number;
  numFrames: number;
  numTags: number;
  numSurfaces: number;
  frames: ParsedMd3Frame[];
  /** Tags for the selected `frameIndex` (100% backward-compatible). */
  tags: ParsedMd3Tag[];
  /** Tags across every decoded animation frame (`tagsByFrame[frame][tagIdx]`). */
  tagsByFrame: ParsedMd3Tag[][];
  surfaces: ParsedMd3Surface[];
  boundsMin: [number, number, number];
  boundsMax: [number, number, number];
  detectedForwardAxis: Md3ForwardAxis;
  scaleApplied: number;
  pivotApplied: [number, number, number];
}

/** Public alias matching Wave 2 contract (`loadViewModelMd3` / `interpolateMd3Geometry`). */
export type ParsedMd3 = ParsedMd3Model;

export interface ParseMd3Options {
  /** Animation frame index to decode into primary `positions`/`normals` (default 0). */
  frameIndex?: number;
  /** Retain all animation frames in `surface.framePositions`/`frameNormals` & `tagsByFrame` (default `true`). */
  allFrames?: boolean;
  /** Explicit scale factor applied after MD3 1/64 scaling (defaults to Q2_TO_M = 1/32, or auto-normalized when `targetLengthMeters` / oversized pickup model is detected). */
  scale?: number;
  /** Target real-world marker length along the barrel axis (meters) when normalizing pickup/world models. */
  targetLengthMeters?: number;
  /**
   * Convert Quake 2/3 coordinates into Three.js space (-Z forward, +X right, +Y up)
   * via exact right-handed rotation (det = +1). Default true.
   */
  convertToThreeRigSpace?: boolean;
  /**
   * Barrel forward axis in raw Q2 MD3 coordinates: `'+x'` (all `w_*.md3` & `v_<dir>/tris.md3`),
   * `'-y'` (6/7 `g_<dir>/tris.md3`), `'+y'` (`g_68carbine/tris.md3` & upright Q2 items matching `bspMesh`),
   * or `'auto'` (default — detects cleanly from axis & barrel taper!).
   */
  forwardAxis?: 'auto' | Md3ForwardAxis;
  /**
   * Re-anchor weapon mesh so the trigger grip sits cleanly at `(0, 0, 0)` with the barrel
   * extending straight along `-Z`. Default false.
   */
  centerToGripPivot?: boolean;
  /** Center mesh cleanly around its bounding-box center `(0, 0, 0)` (ideal for pickups/items). Default false. */
  centerToBounds?: boolean;
  /** Fraction from rear end toward barrel tip for grip pivot (default 0.22). */
  gripFromRearFrac?: number;
  /** Fraction from bottom toward top for grip pivot (default 0.34). */
  gripHeightFrac?: number;
  /**
   * Flip Quake CW triangles `(a, b, c)` to WebGPU/Three.js CCW `(a, c, b)` and align inverted
   * exporter normals to match outward CCW face normals. Default `true`.
   */
  fixWindingToCcw?: boolean;
}

function readCString(dv: DataView, offset: number, maxLen: number): string {
  const end = Math.min(dv.byteLength, offset + maxLen);
  let out = '';
  for (let i = offset; i < end; i++) {
    const code = dv.getUint8(i);
    if (code === 0) break;
    out += String.fromCharCode(code);
  }
  return out;
}

function detectWeaponForwardAxis(
  rawSurfaces: { numVerts: number; qFramePositions: Float32Array[] }[],
  qMinX: number,
  qMaxX: number,
  qMinY: number,
  qMaxY: number,
): Md3ForwardAxis {
  const spanX = qMaxX - qMinX;
  const spanY = qMaxY - qMinY;
  // Legacy `w_*.md3` world weapons and all `v_*/tris.md3` FP viewmodels run along +X
  if (spanX >= spanY * 0.85) return '+x';

  // `g_*/tris.md3` pickup models run along Y: compare Z height spread at low-25% Y vs high-25% Y.
  // The thin barrel tip always has a dramatically smaller Z height spread than the rear grip/hopper!
  const loCut = qMinY + spanY * 0.25;
  const hiCut = qMaxY - spanY * 0.25;
  let loMinZ = Infinity;
  let loMaxZ = -Infinity;
  let hiMinZ = Infinity;
  let hiMaxZ = -Infinity;
  for (let s = 0; s < rawSurfaces.length; s++) {
    const qp = rawSurfaces[s].qFramePositions[0];
    if (!qp) continue;
    const n = rawSurfaces[s].numVerts;
    for (let v = 0; v < n; v++) {
      const qy = qp[v * 3 + 1];
      const qz = qp[v * 3 + 2];
      if (qy <= loCut) {
        if (qz < loMinZ) loMinZ = qz;
        if (qz > loMaxZ) loMaxZ = qz;
      }
      if (qy >= hiCut) {
        if (qz < hiMinZ) hiMinZ = qz;
        if (qz > hiMaxZ) hiMaxZ = qz;
      }
    }
  }
  const loZSpan = Number.isFinite(loMinZ) ? loMaxZ - loMinZ : Infinity;
  const hiZSpan = Number.isFinite(hiMinZ) ? hiMaxZ - hiMinZ : Infinity;
  return loZSpan <= hiZSpan ? '-y' : '+y';
}

/**
 * Pure TypeScript Quake 3 / Digital Paintball 3 `.md3` binary parser.
 * Supports single-frame `g_*\/tris.md3`, multi-frame FP viewmodels (`v_pgp` 10 frames,
 * `v_trrac` 5 frames), 198-frame `w_*.md3`, and DP3 item `.md3` assets.
 * Zero DOM/WebGPU dependency so unit tests can validate real `.md3` files directly in Node.
 */
export function parseMd3(bytes: Uint8Array, options: ParseMd3Options = {}): ParsedMd3Model {
  if (bytes.byteLength < 108) {
    throw new Error(`Invalid MD3 buffer: too short (${bytes.byteLength} bytes)`);
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ident = readCString(dv, 0, 4);
  if (ident !== MD3_MAGIC) {
    throw new Error(`Invalid MD3 magic "${ident}" (expected "${MD3_MAGIC}")`);
  }
  const version = dv.getInt32(4, true);
  if (version !== MD3_VERSION) {
    throw new Error(`Unsupported MD3 version ${version} (expected ${MD3_VERSION})`);
  }

  const name = readCString(dv, 8, 64);
  const flags = dv.getInt32(72, true);
  const numFrames = dv.getInt32(76, true);
  const numTags = dv.getInt32(80, true);
  const numSurfaces = dv.getInt32(84, true);
  const ofsFrames = dv.getInt32(92, true);
  const ofsTags = dv.getInt32(96, true);
  const ofsSurfaces = dv.getInt32(100, true);

  if (numFrames < 0 || numTags < 0 || numSurfaces < 0) {
    throw new Error(`Invalid MD3 header counts: frames=${numFrames}, tags=${numTags}, surfaces=${numSurfaces}`);
  }

  const convertRig = options.convertToThreeRigSpace ?? true;
  const centerToGrip = options.centerToGripPivot ?? false;
  const centerToBounds = options.centerToBounds ?? false;
  const keepAllFrames = options.allFrames ?? true;
  const fixWinding = options.fixWindingToCcw ?? true;
  const targetFrame = numFrames > 0 ? Math.max(0, Math.min(numFrames - 1, options.frameIndex ?? 0)) : 0;

  // Parse frame metadata (56 bytes each)
  const frames: ParsedMd3Frame[] = [];
  if (ofsFrames > 0 && ofsFrames + numFrames * 56 <= bytes.byteLength) {
    for (let f = 0; f < numFrames; f++) {
      const o = ofsFrames + f * 56;
      frames.push({
        mins: [dv.getFloat32(o, true), dv.getFloat32(o + 4, true), dv.getFloat32(o + 8, true)],
        maxs: [dv.getFloat32(o + 12, true), dv.getFloat32(o + 16, true), dv.getFloat32(o + 20, true)],
        localOrigin: [dv.getFloat32(o + 24, true), dv.getFloat32(o + 28, true), dv.getFloat32(o + 32, true)],
        radius: dv.getFloat32(o + 36, true),
        name: readCString(dv, o + 40, 16),
      });
    }
  }

  // Parse tags for all frames (112 bytes each)
  const tagsByFrame: ParsedMd3Tag[][] = [];
  if (numTags > 0 && ofsTags > 0 && numFrames > 0) {
    const startF = keepAllFrames ? 0 : targetFrame;
    const endF = keepAllFrames ? numFrames : targetFrame + 1;
    for (let f = startF; f < endF; f++) {
      const tagFrameBase = ofsTags + f * numTags * 112;
      const frameTags: ParsedMd3Tag[] = [];
      if (tagFrameBase + numTags * 112 <= bytes.byteLength) {
        for (let t = 0; t < numTags; t++) {
          const o = tagFrameBase + t * 112;
          frameTags.push({
            name: readCString(dv, o, 64),
            origin: [dv.getFloat32(o + 64, true), dv.getFloat32(o + 68, true), dv.getFloat32(o + 72, true)],
            axis: [
              dv.getFloat32(o + 76, true), dv.getFloat32(o + 80, true), dv.getFloat32(o + 84, true),
              dv.getFloat32(o + 88, true), dv.getFloat32(o + 92, true), dv.getFloat32(o + 96, true),
              dv.getFloat32(o + 100, true), dv.getFloat32(o + 104, true), dv.getFloat32(o + 108, true),
            ],
          });
        }
      }
      tagsByFrame.push(frameTags);
    }
  }
  const tags: ParsedMd3Tag[] = keepAllFrames
    ? (tagsByFrame[targetFrame] ?? [])
    : (tagsByFrame[0] ?? []);

  // Parse surfaces in raw Q2 space first so multi-surface bounds & axis detection are exact
  let surfOff = ofsSurfaces;
  let qMinX = Infinity;
  let qMinY = Infinity;
  let qMinZ = Infinity;
  let qMaxX = -Infinity;
  let qMaxY = -Infinity;
  let qMaxZ = -Infinity;

  const twoPiOver255 = (Math.PI * 2) / 255;

  const rawSurfaces: {
    name: string;
    numFrames: number;
    numVerts: number;
    numTriangles: number;
    shaders: string[];
    qFramePositions: Float32Array[];
    qFrameNormals: Float32Array[];
    selectedSlot: number;
    uvs: Float32Array;
    indices: Uint16Array | Uint32Array;
    flipNormals: boolean;
  }[] = [];

  for (let s = 0; s < numSurfaces; s++) {
    if (surfOff < 0 || surfOff + 108 > bytes.byteLength) {
      throw new Error(`MD3 surface ${s} header out of bounds at offset ${surfOff}`);
    }
    const sIdent = readCString(dv, surfOff, 4);
    if (sIdent !== MD3_MAGIC) {
      throw new Error(`Invalid MD3 surface ${s} magic "${sIdent}"`);
    }
    const sName = readCString(dv, surfOff + 4, 64);
    const sFrames = dv.getInt32(surfOff + 72, true);
    const sShaders = dv.getInt32(surfOff + 76, true);
    const sVerts = dv.getInt32(surfOff + 80, true);
    const sTris = dv.getInt32(surfOff + 84, true);
    const ofsTris = dv.getInt32(surfOff + 88, true);
    const ofsShaders = dv.getInt32(surfOff + 92, true);
    const ofsSt = dv.getInt32(surfOff + 96, true);
    const ofsXyz = dv.getInt32(surfOff + 100, true);
    const ofsEnd = dv.getInt32(surfOff + 104, true);

    if (sVerts < 0 || sTris < 0 || ofsEnd <= 0 || surfOff + ofsEnd > bytes.byteLength) {
      throw new Error(`Invalid MD3 surface "${sName}" layout (verts=${sVerts}, tris=${sTris}, ofsEnd=${ofsEnd})`);
    }

    const shaders: string[] = [];
    for (let sh = 0; sh < sShaders; sh++) {
      const shOff = surfOff + ofsShaders + sh * 68;
      if (shOff + 64 <= bytes.byteLength) {
        shaders.push(readCString(dv, shOff, 64));
      }
    }

    const indices = sVerts <= 65535 ? new Uint16Array(sTris * 3) : new Uint32Array(sTris * 3);
    const triBase = surfOff + ofsTris;
    for (let t = 0; t < sTris; t++) {
      const to = triBase + t * 12;
      const i0 = dv.getInt32(to, true);
      const i1 = dv.getInt32(to + 4, true);
      const i2 = dv.getInt32(to + 8, true);
      // Quake 3 MD3 stores CW front-facing triangles; flip to CCW (i0, i2, i1) for WebGPU/Three.js FrontSide!
      indices[t * 3] = i0;
      indices[t * 3 + 1] = fixWinding ? i2 : i1;
      indices[t * 3 + 2] = fixWinding ? i1 : i2;
    }

    const uvs = new Float32Array(sVerts * 2);
    const stBase = surfOff + ofsSt;
    for (let v = 0; v < sVerts; v++) {
      const so = stBase + v * 8;
      uvs[v * 2] = dv.getFloat32(so, true);
      uvs[v * 2 + 1] = 1.0 - dv.getFloat32(so + 4, true);
    }

    const sFrameCount = Math.max(1, sFrames);
    const sTargetFrame = Math.min(targetFrame, sFrameCount - 1);
    const decodeStart = keepAllFrames ? 0 : sTargetFrame;
    const decodeEnd = keepAllFrames ? sFrameCount : sTargetFrame + 1;
    const selectedSlot = keepAllFrames ? sTargetFrame : 0;

    const qFramePositions: Float32Array[] = [];
    const qFrameNormals: Float32Array[] = [];

    for (let f = decodeStart; f < decodeEnd; f++) {
      const xyzBase = surfOff + ofsXyz + f * sVerts * 8;
      const qPositions = new Float32Array(sVerts * 3);
      const qNormals = new Float32Array(sVerts * 3);
      const trackBounds = f === sTargetFrame;

      for (let v = 0; v < sVerts; v++) {
        const vo = xyzBase + v * 8;
        const qx = dv.getInt16(vo, true) * MD3_XYZ_SCALE;
        const qy = dv.getInt16(vo + 2, true) * MD3_XYZ_SCALE;
        const qz = dv.getInt16(vo + 4, true) * MD3_XYZ_SCALE;
        const normWord = dv.getUint16(vo + 6, true);
        // Q2/Q3 MD3 normal byte order: byte0 = polar zenith (lat), byte1 = azimuth (lng)
        const zenith = (normWord & 0xff) * twoPiOver255;
        const azimuth = ((normWord >> 8) & 0xff) * twoPiOver255;
        const sinZenith = Math.sin(zenith);
        const nx = Math.cos(azimuth) * sinZenith;
        const ny = Math.sin(azimuth) * sinZenith;
        const nz = Math.cos(zenith);

        const p3 = v * 3;
        qPositions[p3] = qx;
        qPositions[p3 + 1] = qy;
        qPositions[p3 + 2] = qz;
        qNormals[p3] = nx;
        qNormals[p3 + 1] = ny;
        qNormals[p3 + 2] = nz;

        if (trackBounds) {
          if (qx < qMinX) qMinX = qx;
          if (qx > qMaxX) qMaxX = qx;
          if (qy < qMinY) qMinY = qy;
          if (qy > qMaxY) qMaxY = qy;
          if (qz < qMinZ) qMinZ = qz;
          if (qz > qMaxZ) qMaxZ = qz;
        }
      }

      qFramePositions.push(qPositions);
      qFrameNormals.push(qNormals);
    }

    // Check if stored vertex normals point opposite the CCW triangle face normals (common in converted
    // DP2->MD3 weapon exports like v_autoc/g_autoc whose exporter computed normals from CW triangles).
    let flipNormals = false;
    if (fixWinding && sTris > 0 && qFramePositions.length > 0) {
      const qp = qFramePositions[selectedSlot];
      const qn = qFrameNormals[selectedSlot];
      let agree = 0;
      let oppose = 0;
      for (let t = 0; t < sTris; t++) {
        const i0 = indices[t * 3] * 3;
        const i1 = indices[t * 3 + 1] * 3;
        const i2 = indices[t * 3 + 2] * 3;
        const e1x = qp[i1] - qp[i0];
        const e1y = qp[i1 + 1] - qp[i0 + 1];
        const e1z = qp[i1 + 2] - qp[i0 + 2];
        const e2x = qp[i2] - qp[i0];
        const e2y = qp[i2 + 1] - qp[i0 + 1];
        const e2z = qp[i2 + 2] - qp[i0 + 2];
        const fnx = e1y * e2z - e1z * e2y;
        const fny = e1z * e2x - e1x * e2z;
        const fnz = e1x * e2y - e1y * e2x;
        const anx = qn[i0] + qn[i1] + qn[i2];
        const any = qn[i0 + 1] + qn[i1 + 1] + qn[i2 + 1];
        const anz = qn[i0 + 2] + qn[i1 + 2] + qn[i2 + 2];
        const d = fnx * anx + fny * any + fnz * anz;
        if (d > 1e-8) agree++;
        else if (d < -1e-8) oppose++;
      }
      if (oppose > agree) flipNormals = true;
    }

    rawSurfaces.push({
      name: sName,
      numFrames: sFrameCount,
      numVerts: sVerts,
      numTriangles: sTris,
      shaders,
      qFramePositions,
      qFrameNormals,
      selectedSlot,
      uvs,
      indices,
      flipNormals,
    });
    surfOff += ofsEnd;
  }

  const resolvedFwd: Md3ForwardAxis =
    options.forwardAxis && options.forwardAxis !== 'auto'
      ? options.forwardAxis
      : Number.isFinite(qMinX)
        ? detectWeaponForwardAxis(rawSurfaces, qMinX, qMaxX, qMinY, qMaxY)
        : '+x';

  // Compute rig-space unscaled bounds on targetFrame to resolve exact scale & pivot cleanly
  let rMinX = Infinity;
  let rMaxX = -Infinity;
  let rMinY = Infinity;
  let rMaxY = -Infinity;
  let rMinZ = Infinity;
  let rMaxZ = -Infinity;

  const rotateToRig = (qx: number, qy: number, qz: number): [number, number, number] => {
    if (!convertRig) return [qx, qy, qz];
    if (resolvedFwd === '-y') {
      // -Y forward -> -Z, +Z up -> +Y, -X right -> +X (det = +1!)
      return [-qx, qz, qy];
    }
    if (resolvedFwd === '+y') {
      // +Y forward -> -Z, +Z up -> +Y, +X right -> +X (det = +1!, identical to bspMesh q2ToThree!)
      return [qx, qz, -qy];
    }
    // +X forward -> -Z, +Z up -> +Y, -Y right -> +X (det = +1!)
    return [-qy, qz, -qx];
  };

  for (let s = 0; s < rawSurfaces.length; s++) {
    const qp = rawSurfaces[s].qFramePositions[rawSurfaces[s].selectedSlot];
    if (!qp) continue;
    const n = rawSurfaces[s].numVerts;
    for (let v = 0; v < n; v++) {
      const p3 = v * 3;
      const [rx, ry, rz] = rotateToRig(qp[p3], qp[p3 + 1], qp[p3 + 2]);
      if (rx < rMinX) rMinX = rx;
      if (rx > rMaxX) rMaxX = rx;
      if (ry < rMinY) rMinY = ry;
      if (ry > rMaxY) rMaxY = ry;
      if (rz < rMinZ) rMinZ = rz;
      if (rz > rMaxZ) rMaxZ = rz;
    }
  }

  const rawLongSpan = Number.isFinite(rMinZ) ? Math.max(1e-3, rMaxZ - rMinZ) : 1;
  let effectiveScale = options.scale ?? Q2_TO_M;
  if (options.targetLengthMeters && options.targetLengthMeters > 0 && Number.isFinite(rMinZ)) {
    effectiveScale = options.targetLengthMeters / rawLongSpan;
  } else if (options.scale === undefined && centerToGrip && rawLongSpan * Q2_TO_M > 1.05) {
    // Auto-normalize 2x oversized Q2 pickup `g_*/tris.md3` meshes to authentic ~0.64m marker length!
    effectiveScale = 0.64 / rawLongSpan;
  }

  // Pivot in rig-local unscaled coords
  let pivX = 0;
  let pivY = 0;
  let pivZ = 0;
  if (centerToGrip && Number.isFinite(rMinZ)) {
    const rearFrac = options.gripFromRearFrac ?? 0.22;
    const heightFrac = options.gripHeightFrac ?? 0.34;
    pivX = (rMinX + rMaxX) * 0.5;
    pivY = rMinY + (rMaxY - rMinY) * heightFrac;
    pivZ = rMaxZ - (rMaxZ - rMinZ) * rearFrac;
  } else if (centerToBounds && Number.isFinite(rMinZ)) {
    pivX = (rMinX + rMaxX) * 0.5;
    pivY = (rMinY + rMaxY) * 0.5;
    pivZ = (rMinZ + rMaxZ) * 0.5;
  }

  const surfaces: ParsedMd3Surface[] = [];
  const globalMin: [number, number, number] = [Infinity, Infinity, Infinity];
  const globalMax: [number, number, number] = [-Infinity, -Infinity, -Infinity];

  for (let s = 0; s < rawSurfaces.length; s++) {
    const raw = rawSurfaces[s];
    const normSign = raw.flipNormals ? -1 : 1;
    const framePositions: Float32Array[] = [];
    const frameNormals: Float32Array[] = [];
    const sMin: [number, number, number] = [Infinity, Infinity, Infinity];
    const sMax: [number, number, number] = [-Infinity, -Infinity, -Infinity];

    for (let f = 0; f < raw.qFramePositions.length; f++) {
      const srcPos = raw.qFramePositions[f];
      const srcNorm = raw.qFrameNormals[f];
      const positions = new Float32Array(raw.numVerts * 3);
      const normals = new Float32Array(raw.numVerts * 3);
      const isSelected = f === raw.selectedSlot;

      for (let v = 0; v < raw.numVerts; v++) {
        const p3 = v * 3;
        const [rx, ry, rz] = rotateToRig(srcPos[p3], srcPos[p3 + 1], srcPos[p3 + 2]);
        const [tnx, tny, tnz] = rotateToRig(srcNorm[p3], srcNorm[p3 + 1], srcNorm[p3 + 2]);

        const tx = (rx - pivX) * effectiveScale;
        const ty = (ry - pivY) * effectiveScale;
        const tz = (rz - pivZ) * effectiveScale;

        positions[p3] = tx;
        positions[p3 + 1] = ty;
        positions[p3 + 2] = tz;
        normals[p3] = tnx * normSign;
        normals[p3 + 1] = tny * normSign;
        normals[p3 + 2] = tnz * normSign;

        if (isSelected) {
          if (tx < sMin[0]) sMin[0] = tx;
          if (ty < sMin[1]) sMin[1] = ty;
          if (tz < sMin[2]) sMin[2] = tz;
          if (tx > sMax[0]) sMax[0] = tx;
          if (ty > sMax[1]) sMax[1] = ty;
          if (tz > sMax[2]) sMax[2] = tz;
        }
      }

      framePositions.push(positions);
      frameNormals.push(normals);
    }

    if (sMin[0] < globalMin[0]) globalMin[0] = sMin[0];
    if (sMin[1] < globalMin[1]) globalMin[1] = sMin[1];
    if (sMin[2] < globalMin[2]) globalMin[2] = sMin[2];
    if (sMax[0] > globalMax[0]) globalMax[0] = sMax[0];
    if (sMax[1] > globalMax[1]) globalMax[1] = sMax[1];
    if (sMax[2] > globalMax[2]) globalMax[2] = sMax[2];

    const selectedPositions = framePositions[raw.selectedSlot] ?? new Float32Array(0);
    const selectedNormals = frameNormals[raw.selectedSlot] ?? new Float32Array(0);

    surfaces.push({
      name: raw.name,
      numFrames: raw.numFrames,
      numVerts: raw.numVerts,
      numTriangles: raw.numTriangles,
      shaders: raw.shaders,
      positions: selectedPositions,
      normals: selectedNormals,
      framePositions,
      frameNormals,
      uvs: raw.uvs,
      indices: raw.indices,
      boundsMin: Number.isFinite(sMin[0]) ? sMin : [0, 0, 0],
      boundsMax: Number.isFinite(sMax[0]) ? sMax : [0, 0, 0],
    });
  }

  return {
    name,
    version,
    flags,
    numFrames,
    numTags,
    numSurfaces,
    frames,
    tags,
    tagsByFrame,
    surfaces,
    boundsMin: Number.isFinite(globalMin[0]) ? globalMin : [0, 0, 0],
    boundsMax: Number.isFinite(globalMax[0]) ? globalMax : [0, 0, 0],
    detectedForwardAxis: resolvedFwd,
    scaleApplied: effectiveScale,
    pivotApplied: [pivX, pivY, pivZ],
  };
}

export function buildMd3SurfaceGeometry(
  surface: ParsedMd3Surface,
  frameIndex?: number,
  overrideIndices?: Uint16Array | Uint32Array,
): THREE.BufferGeometry {
  const fIdx =
    frameIndex !== undefined && surface.framePositions.length > 0
      ? Math.max(0, Math.min(surface.framePositions.length - 1, frameIndex | 0))
      : -1;
  const srcPos = fIdx >= 0 ? surface.framePositions[fIdx] : surface.positions;
  const srcNorm = fIdx >= 0 ? surface.frameNormals[fIdx] : surface.normals;

  // Clone mutable position/normal buffers when multi-frame so zero-GC interpolation never mutates cached frames!
  const isAnimated = surface.numFrames > 1 && surface.framePositions.length > 1;
  const posArr = isAnimated ? new Float32Array(srcPos) : srcPos;
  const normArr = isAnimated ? new Float32Array(srcNorm) : srcNorm;

  const geom = new THREE.BufferGeometry();
  const posAttr = new THREE.BufferAttribute(posArr, 3);
  const normAttr = new THREE.BufferAttribute(normArr, 3);
  if (isAnimated) {
    posAttr.setUsage(THREE.DynamicDrawUsage);
    normAttr.setUsage(THREE.DynamicDrawUsage);
  }
  geom.setAttribute('position', posAttr);
  geom.setAttribute('normal', normAttr);
  geom.setAttribute('uv', new THREE.BufferAttribute(surface.uvs, 2));
  geom.setIndex(new THREE.BufferAttribute(overrideIndices ?? surface.indices, 1));
  geom.computeBoundingBox();
  geom.computeBoundingSphere();
  return geom;
}

/**
 * Merges multi-surface MD3 meshes (e.g. `g_autoc/tris.md3` or `v_autoc/tris.md3` sharing 1 skin)
 * into a single indexed `BufferGeometry` so each marker costs strictly 1 draw call!
 */
export function buildMergedMd3Geometry(
  surfaces: ParsedMd3Surface[],
  frameIndex?: number,
  overrideIndicesPerSurface?: (Uint16Array | Uint32Array)[],
): THREE.BufferGeometry {
  if (surfaces.length === 1) {
    return buildMd3SurfaceGeometry(surfaces[0], frameIndex, overrideIndicesPerSurface?.[0]);
  }

  let totalVerts = 0;
  let totalIndices = 0;
  let isAnimated = false;
  for (let i = 0; i < surfaces.length; i++) {
    totalVerts += surfaces[i].numVerts;
    totalIndices += (overrideIndicesPerSurface?.[i] ?? surfaces[i].indices).length;
    if (surfaces[i].numFrames > 1 && surfaces[i].framePositions.length > 1) {
      isAnimated = true;
    }
  }

  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const uvs = new Float32Array(totalVerts * 2);
  const indices = totalVerts <= 65535 ? new Uint16Array(totalIndices) : new Uint32Array(totalIndices);

  let vOff = 0;
  let iOff = 0;
  for (let s = 0; s < surfaces.length; s++) {
    const surf = surfaces[s];
    const fIdx =
      frameIndex !== undefined && surf.framePositions.length > 0
        ? Math.max(0, Math.min(surf.framePositions.length - 1, frameIndex | 0))
        : -1;
    const srcPos = fIdx >= 0 ? surf.framePositions[fIdx] : surf.positions;
    const srcNorm = fIdx >= 0 ? surf.frameNormals[fIdx] : surf.normals;
    positions.set(srcPos, vOff * 3);
    normals.set(srcNorm, vOff * 3);
    uvs.set(surf.uvs, vOff * 2);
    const srcIdx = overrideIndicesPerSurface?.[s] ?? surf.indices;
    for (let k = 0; k < srcIdx.length; k++) {
      indices[iOff + k] = srcIdx[k] + vOff;
    }
    vOff += surf.numVerts;
    iOff += srcIdx.length;
  }

  const geom = new THREE.BufferGeometry();
  const posAttr = new THREE.BufferAttribute(positions, 3);
  const normAttr = new THREE.BufferAttribute(normals, 3);
  if (isAnimated) {
    posAttr.setUsage(THREE.DynamicDrawUsage);
    normAttr.setUsage(THREE.DynamicDrawUsage);
  }
  geom.setAttribute('position', posAttr);
  geom.setAttribute('normal', normAttr);
  geom.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geom.setIndex(new THREE.BufferAttribute(indices, 1));
  geom.computeBoundingBox();
  geom.computeBoundingSphere();
  return geom;
}

/**
 * Zero-GC per-surface MD3 frame vertex & normal interpolation directly into `targetGeom`.
 */
export function interpolateMd3SurfaceGeometry(
  surface: ParsedMd3Surface,
  frameA: number,
  frameB: number,
  alpha: number,
  targetGeom: THREE.BufferGeometry,
  destVertexOffset = 0,
): THREE.BufferGeometry {
  const posAttr = targetGeom.getAttribute('position') as THREE.BufferAttribute | undefined;
  const normAttr = targetGeom.getAttribute('normal') as THREE.BufferAttribute | undefined;
  if (!posAttr || !normAttr) return targetGeom;

  const frameCount = surface.framePositions.length;
  if (frameCount === 0) return targetGeom;

  const fA = Math.max(0, Math.min(frameCount - 1, frameA | 0));
  const fB = Math.max(0, Math.min(frameCount - 1, frameB | 0));
  const t = Number.isFinite(alpha) ? Math.max(0, Math.min(1, alpha)) : 0;
  const invT = 1 - t;

  const posA = surface.framePositions[fA];
  const posB = surface.framePositions[fB];
  const normA = surface.frameNormals[fA];
  const normB = surface.frameNormals[fB];
  const dstPos = posAttr.array as Float32Array;
  const dstNorm = normAttr.array as Float32Array;
  const vertCount = Math.min(surface.numVerts, Math.floor(dstPos.length / 3) - destVertexOffset);
  if (vertCount <= 0) return targetGeom;

  const base = destVertexOffset * 3;
  if (fA === fB || t <= 1e-6) {
    for (let i = 0; i < vertCount * 3; i++) {
      dstPos[base + i] = posA[i];
      dstNorm[base + i] = normA[i];
    }
  } else if (t >= 1 - 1e-6) {
    for (let i = 0; i < vertCount * 3; i++) {
      dstPos[base + i] = posB[i];
      dstNorm[base + i] = normB[i];
    }
  } else {
    for (let v = 0; v < vertCount; v++) {
      const i = v * 3;
      const d = base + i;
      dstPos[d] = posA[i] * invT + posB[i] * t;
      dstPos[d + 1] = posA[i + 1] * invT + posB[i + 1] * t;
      dstPos[d + 2] = posA[i + 2] * invT + posB[i + 2] * t;

      const nx = normA[i] * invT + normB[i] * t;
      const ny = normA[i + 1] * invT + normB[i + 1] * t;
      const nz = normA[i + 2] * invT + normB[i + 2] * t;
      const lenSq = nx * nx + ny * ny + nz * nz;
      if (lenSq > 1e-10) {
        const invLen = 1 / Math.sqrt(lenSq);
        dstNorm[d] = nx * invLen;
        dstNorm[d + 1] = ny * invLen;
        dstNorm[d + 2] = nz * invLen;
      } else {
        dstNorm[d] = normA[i];
        dstNorm[d + 1] = normA[i + 1];
        dstNorm[d + 2] = normA[i + 2];
      }
    }
  }

  posAttr.needsUpdate = true;
  normAttr.needsUpdate = true;
  return targetGeom;
}

/**
 * Zero-GC multi-frame MD3 vertex & normal interpolation (`v_pgp` 10-frame pump & `v_trrac` 5-frame pump!).
 * Works seamlessly on both single-surface geometries (`surfaceIndex` specified or 1-surface model)
 * and merged multi-surface geometries (`targetGeom` holding all surfaces concatenated).
 */
export function interpolateMd3Geometry(
  parsed: ParsedMd3Model,
  frameA: number,
  frameB: number,
  alpha: number,
  targetGeom: THREE.BufferGeometry,
  surfaceIndex?: number,
): THREE.BufferGeometry {
  if (parsed.surfaces.length === 0) return targetGeom;

  if (surfaceIndex !== undefined) {
    const surf = parsed.surfaces[surfaceIndex];
    if (surf) {
      interpolateMd3SurfaceGeometry(surf, frameA, frameB, alpha, targetGeom, 0);
    }
    return targetGeom;
  }

  if (parsed.surfaces.length === 1) {
    return interpolateMd3SurfaceGeometry(parsed.surfaces[0], frameA, frameB, alpha, targetGeom, 0);
  }

  // Merged multi-surface geometry: interpolate each surface into its contiguous vertex slice
  let vOff = 0;
  for (let s = 0; s < parsed.surfaces.length; s++) {
    const surf = parsed.surfaces[s];
    interpolateMd3SurfaceGeometry(surf, frameA, frameB, alpha, targetGeom, vOff);
    vOff += surf.numVerts;
  }
  return targetGeom;
}

export interface ViewModelHopperCutout {
  filteredIndicesPerSurface: (Uint16Array | Uint32Array)[];
  strippedTriangles: number;
  hopperCenter: [number, number, number];
  hopperBoundsMin: [number, number, number];
  hopperBoundsMax: [number, number, number];
  hopperSize: [number, number, number];
}

/**
 * Identifies and strips ONLY the static opaque hopper shell/lid/latch connected mesh islands
 * sitting on top of hopper-fed `v_<dir>/tris.md3` viewmodels (`autococker`, `automag`, `carbine`,
 * `spyder`, `stingray`, `trracer`, `vm68` — cleanly preserving receiver, barrel, feedneck,
 * hands, and vertex buffer layout for zero-GC animation!), returning the exact hopper bounds
 * so `LiveHopperAssembly` (48 live dropping paintballs!) mounts seamlessly with zero Z-fighting!
 */
export function extractViewModelHopperMask(parsed: ParsedMd3Model): ViewModelHopperCutout | null {
  if (parsed.surfaces.length === 0) return null;

  interface Island {
    surfIdx: number;
    root: number;
    tris: number;
    min: [number, number, number];
    max: [number, number, number];
  }

  const islands: Island[] = [];
  const surfFinders: ((v: number) => number)[] = [];
  let globalMinY = Infinity;
  let globalMaxY = -Infinity;

  for (let s = 0; s < parsed.surfaces.length; s++) {
    const surf = parsed.surfaces[s];
    const n = surf.numVerts;
    const pos = surf.positions;
    const idx = surf.indices;
    const parent = new Int32Array(n);
    for (let i = 0; i < n; i++) parent[i] = i;

    const find = (a: number): number => {
      let x = a;
      while (parent[x] !== x) {
        parent[x] = parent[parent[x]];
        x = parent[x];
      }
      return x;
    };
    const union = (a: number, b: number) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent[ra] = rb;
    };

    // Weld UV-split vertices sharing exact spatial coordinates (0.2mm tolerance)
    const posMap = new Map<string, number>();
    for (let i = 0; i < n; i++) {
      const p3 = i * 3;
      const py = pos[p3 + 1];
      if (py < globalMinY) globalMinY = py;
      if (py > globalMaxY) globalMaxY = py;
      const key = `${Math.round(pos[p3] * 5000)},${Math.round(py * 5000)},${Math.round(pos[p3 + 2] * 5000)}`;
      const prev = posMap.get(key);
      if (prev !== undefined) union(i, prev);
      else posMap.set(key, i);
    }

    for (let t = 0; t < idx.length; t += 3) {
      union(idx[t], idx[t + 1]);
      union(idx[t + 1], idx[t + 2]);
    }

    const groups = new Map<number, Island>();
    for (let t = 0; t < idx.length; t += 3) {
      const r = find(idx[t]);
      let g = groups.get(r);
      if (!g) {
        g = {
          surfIdx: s,
          root: r,
          tris: 0,
          min: [Infinity, Infinity, Infinity],
          max: [-Infinity, -Infinity, -Infinity],
        };
        groups.set(r, g);
      }
      g.tris++;
      for (let k = 0; k < 3; k++) {
        const vi = idx[t + k] * 3;
        const vx = pos[vi];
        const vy = pos[vi + 1];
        const vz = pos[vi + 2];
        if (vx < g.min[0]) g.min[0] = vx;
        if (vy < g.min[1]) g.min[1] = vy;
        if (vz < g.min[2]) g.min[2] = vz;
        if (vx > g.max[0]) g.max[0] = vx;
        if (vy > g.max[1]) g.max[1] = vy;
        if (vz > g.max[2]) g.max[2] = vz;
      }
    }

    surfFinders.push(find);
    for (const g of groups.values()) islands.push(g);
  }

  const ySpan = globalMaxY - globalMinY;
  if (!Number.isFinite(ySpan) || ySpan <= 0.01) return null;

  // Primary hopper shell is the largest triangle island touching the top 12% of the model's height (+Y up!)
  const topCrown = islands
    .filter((c) => c.max[1] >= globalMaxY - ySpan * 0.12)
    .sort((a, b) => b.tris - a.tris);
  const shell = topCrown[0];
  if (!shell || shell.tris < 200) return null;

  const shH = Math.max(0.01, shell.max[1] - shell.min[1]);
  const padXZ = Math.max(0.012, (shell.max[2] - shell.min[2]) * 0.08);
  const hopperRootsBySurf: Set<number>[] = parsed.surfaces.map(() => new Set<number>());

  const hMin: [number, number, number] = [Infinity, Infinity, Infinity];
  const hMax: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  let strippedTriangles = 0;

  for (let i = 0; i < islands.length; i++) {
    const c = islands[i];
    if (
      c.min[1] >= shell.min[1] - shH * 0.12 &&
      c.max[1] >= shell.min[1] + shH * 0.15 &&
      c.max[0] >= shell.min[0] - padXZ &&
      c.min[0] <= shell.max[0] + padXZ &&
      c.max[2] >= shell.min[2] - padXZ &&
      c.min[2] <= shell.max[2] + padXZ
    ) {
      hopperRootsBySurf[c.surfIdx].add(c.root);
      strippedTriangles += c.tris;
      if (c.min[0] < hMin[0]) hMin[0] = c.min[0];
      if (c.min[1] < hMin[1]) hMin[1] = c.min[1];
      if (c.min[2] < hMin[2]) hMin[2] = c.min[2];
      if (c.max[0] > hMax[0]) hMax[0] = c.max[0];
      if (c.max[1] > hMax[1]) hMax[1] = c.max[1];
      if (c.max[2] > hMax[2]) hMax[2] = c.max[2];
    }
  }

  if (strippedTriangles === 0 || !Number.isFinite(hMin[0])) return null;

  const filteredIndicesPerSurface: (Uint16Array | Uint32Array)[] = [];
  for (let s = 0; s < parsed.surfaces.length; s++) {
    const surf = parsed.surfaces[s];
    const skipRoots = hopperRootsBySurf[s];
    if (skipRoots.size === 0) {
      filteredIndicesPerSurface.push(surf.indices);
      continue;
    }
    const find = surfFinders[s];
    const src = surf.indices;
    const kept: number[] = [];
    for (let t = 0; t < src.length; t += 3) {
      if (skipRoots.has(find(src[t]))) continue;
      kept.push(src[t], src[t + 1], src[t + 2]);
    }
    filteredIndicesPerSurface.push(
      surf.numVerts <= 65535 ? new Uint16Array(kept) : new Uint32Array(kept),
    );
  }

  return {
    filteredIndicesPerSurface,
    strippedTriangles,
    hopperCenter: [
      (hMin[0] + hMax[0]) * 0.5,
      (hMin[1] + hMax[1]) * 0.5,
      (hMin[2] + hMax[2]) * 0.5,
    ],
    hopperBoundsMin: hMin,
    hopperBoundsMax: hMax,
    hopperSize: [
      hMax[0] - hMin[0],
      hMax[1] - hMin[1],
      hMax[2] - hMin[2],
    ],
  };
}

// ============================================================================
// CLEAN-ROOM QUAKE 2 MD2 (IDP2 v8) BINARY PARSER & INTERPOLATOR
// ============================================================================

export interface ParsedMd2Frame {
  name: string;
  scale: [number, number, number];
  translate: [number, number, number];
  /** Decompressed vertex positions (`numVerts * 3`) in parsed space. */
  positions: Float32Array;
  /** Clean-room smooth area-weighted outward normals (`numVerts * 3`) in parsed space. */
  normals: Float32Array;
  boundsMin: [number, number, number];
  boundsMax: [number, number, number];
}

export interface ParsedMd2 {
  version: number;
  skinWidth: number;
  skinHeight: number;
  numSkins: number;
  numVerts: number;
  numSt: number;
  numTriangles: number;
  numFrames: number;
  skins: string[];
  /** Normalized UVs (`numSt * 2`, V flipped for Three.js). */
  stCoords: Float32Array;
  /** Per-triangle vertex indices (`numTriangles * 3`, CCW when `convertToThreeSpace` is true). */
  triVertIndices: Uint16Array;
  /** Per-triangle ST/UV indices (`numTriangles * 3`, aligned with `triVertIndices`). */
  triStIndices: Uint16Array;
  frames: ParsedMd2Frame[];
  boundsMin: [number, number, number];
  boundsMax: [number, number, number];
}

export interface ParseMd2Options {
  /** Scale multiplier applied to Q2 units (default `1/32` = meters). */
  scale?: number;
  /** Convert Q2 Z-up `(qx, qy, qz)` -> Three.js Y-up `(qx, qz, -qy)` (det=+1) & CCW winding. Default `true`. */
  convertToThreeSpace?: boolean;
  /** Center all frames around frame-0 bounding-box center `(0, 0, 0)`. Default `false`. */
  centerToBounds?: boolean;
  /** Center XZ around frame-0 bbox center and ground `minY = 0` (ideal for flags!). Default `false`. */
  groundBaseY?: boolean;
}

/**
 * Clean-room MIT Quake 2 `.md2` (`IDP2` v8) binary parser for `items/flag/tris.md2` (6 wave frames)
 * and `items/grenades/{paint,smoke}/{air,ground}.md2`.
 * Computes smooth area-weighted vertex normals directly from geometry (zero GPL tables!).
 */
export function parseMd2(bytes: Uint8Array, options: ParseMd2Options = {}): ParsedMd2 {
  if (bytes.byteLength < 68) {
    throw new Error(`Invalid MD2 buffer: too short (${bytes.byteLength} bytes)`);
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ident = readCString(dv, 0, 4);
  if (ident !== MD2_MAGIC) {
    throw new Error(`Invalid MD2 magic "${ident}" (expected "${MD2_MAGIC}")`);
  }
  const version = dv.getInt32(4, true);
  if (version !== MD2_VERSION) {
    throw new Error(`Unsupported MD2 version ${version} (expected ${MD2_VERSION})`);
  }

  const skinWidth = Math.max(1, dv.getInt32(8, true));
  const skinHeight = Math.max(1, dv.getInt32(12, true));
  const frameSize = dv.getInt32(16, true);
  const numSkins = dv.getInt32(20, true);
  const numVerts = dv.getInt32(24, true);
  const numSt = dv.getInt32(28, true);
  const numTriangles = dv.getInt32(32, true);
  const numFrames = dv.getInt32(40, true);
  const ofsSkins = dv.getInt32(44, true);
  const ofsSt = dv.getInt32(48, true);
  const ofsTris = dv.getInt32(52, true);
  const ofsFrames = dv.getInt32(56, true);

  if (numVerts <= 0 || numTriangles <= 0 || numFrames <= 0 || frameSize < 40 + numVerts * 4) {
    throw new Error(
      `Invalid MD2 layout: verts=${numVerts}, tris=${numTriangles}, frames=${numFrames}, frameSize=${frameSize}`,
    );
  }
  if (ofsTris + numTriangles * 12 > bytes.byteLength || ofsFrames + numFrames * frameSize > bytes.byteLength) {
    throw new Error('MD2 buffer truncated before triangle/frame data');
  }

  const scale = options.scale ?? Q2_TO_M;
  const convertThree = options.convertToThreeSpace ?? true;
  const centerToBounds = options.centerToBounds ?? false;
  const groundBaseY = options.groundBaseY ?? false;

  const skins: string[] = [];
  for (let i = 0; i < numSkins; i++) {
    const so = ofsSkins + i * 64;
    if (so + 64 <= bytes.byteLength) {
      skins.push(readCString(dv, so, 64));
    }
  }

  const stCoords = new Float32Array(Math.max(1, numSt) * 2);
  if (ofsSt + numSt * 4 <= bytes.byteLength) {
    for (let i = 0; i < numSt; i++) {
      const o = ofsSt + i * 4;
      stCoords[i * 2] = dv.getInt16(o, true) / skinWidth;
      stCoords[i * 2 + 1] = 1.0 - dv.getInt16(o + 2, true) / skinHeight;
    }
  }

  // MD2 stores CW triangles -> flip (i0, i2, i1) for Three.js/WebGPU CCW FrontSide!
  const triVertIndices = new Uint16Array(numTriangles * 3);
  const triStIndices = new Uint16Array(numTriangles * 3);
  for (let t = 0; t < numTriangles; t++) {
    const o = ofsTris + t * 12;
    const v0 = dv.getUint16(o, true);
    const v1 = dv.getUint16(o + 2, true);
    const v2 = dv.getUint16(o + 4, true);
    const s0 = dv.getUint16(o + 6, true);
    const s1 = dv.getUint16(o + 8, true);
    const s2 = dv.getUint16(o + 10, true);
    if (convertThree) {
      triVertIndices[t * 3] = v0;
      triVertIndices[t * 3 + 1] = v2;
      triVertIndices[t * 3 + 2] = v1;
      triStIndices[t * 3] = s0;
      triStIndices[t * 3 + 1] = s2;
      triStIndices[t * 3 + 2] = s1;
    } else {
      triVertIndices[t * 3] = v0;
      triVertIndices[t * 3 + 1] = v1;
      triVertIndices[t * 3 + 2] = v2;
      triStIndices[t * 3] = s0;
      triStIndices[t * 3 + 1] = s1;
      triStIndices[t * 3 + 2] = s2;
    }
  }

  // Decode all frames first into un-centered transformed space so frame-0 pivot applies uniformly
  const rawFrames: {
    name: string;
    scale: [number, number, number];
    translate: [number, number, number];
    positions: Float32Array;
    boundsMin: [number, number, number];
    boundsMax: [number, number, number];
  }[] = [];

  for (let f = 0; f < numFrames; f++) {
    const fo = ofsFrames + f * frameSize;
    const sx = dv.getFloat32(fo, true);
    const sy = dv.getFloat32(fo + 4, true);
    const sz = dv.getFloat32(fo + 8, true);
    const tx = dv.getFloat32(fo + 12, true);
    const ty = dv.getFloat32(fo + 16, true);
    const tz = dv.getFloat32(fo + 20, true);
    const fName = readCString(dv, fo + 24, 16);

    const positions = new Float32Array(numVerts * 3);
    const fMin: [number, number, number] = [Infinity, Infinity, Infinity];
    const fMax: [number, number, number] = [-Infinity, -Infinity, -Infinity];

    for (let v = 0; v < numVerts; v++) {
      const vo = fo + 40 + v * 4;
      const qx = dv.getUint8(vo) * sx + tx;
      const qy = dv.getUint8(vo + 1) * sy + ty;
      const qz = dv.getUint8(vo + 2) * sz + tz;

      const ox = (convertThree ? qx : qx) * scale;
      const oy = (convertThree ? qz : qy) * scale;
      const oz = (convertThree ? -qy : qz) * scale;

      const p3 = v * 3;
      positions[p3] = ox;
      positions[p3 + 1] = oy;
      positions[p3 + 2] = oz;

      if (ox < fMin[0]) fMin[0] = ox;
      if (oy < fMin[1]) fMin[1] = oy;
      if (oz < fMin[2]) fMin[2] = oz;
      if (ox > fMax[0]) fMax[0] = ox;
      if (oy > fMax[1]) fMax[1] = oy;
      if (oz > fMax[2]) fMax[2] = oz;
    }

    rawFrames.push({
      name: fName,
      scale: [sx, sy, sz],
      translate: [tx, ty, tz],
      positions,
      boundsMin: fMin,
      boundsMax: fMax,
    });
  }

  let offX = 0;
  let offY = 0;
  let offZ = 0;
  if (rawFrames.length > 0) {
    const b0Min = rawFrames[0].boundsMin;
    const b0Max = rawFrames[0].boundsMax;
    if (centerToBounds) {
      offX = (b0Min[0] + b0Max[0]) * 0.5;
      offY = (b0Min[1] + b0Max[1]) * 0.5;
      offZ = (b0Min[2] + b0Max[2]) * 0.5;
    } else if (groundBaseY) {
      offX = (b0Min[0] + b0Max[0]) * 0.5;
      offY = b0Min[1];
      offZ = (b0Min[2] + b0Max[2]) * 0.5;
    }
  }

  const frames: ParsedMd2Frame[] = [];
  for (let f = 0; f < rawFrames.length; f++) {
    const rf = rawFrames[f];
    const pos = rf.positions;
    if (offX !== 0 || offY !== 0 || offZ !== 0) {
      for (let v = 0; v < numVerts; v++) {
        const p3 = v * 3;
        pos[p3] -= offX;
        pos[p3 + 1] -= offY;
        pos[p3 + 2] -= offZ;
      }
      rf.boundsMin[0] -= offX;
      rf.boundsMin[1] -= offY;
      rf.boundsMin[2] -= offZ;
      rf.boundsMax[0] -= offX;
      rf.boundsMax[1] -= offY;
      rf.boundsMax[2] -= offZ;
    }

    // Compute clean-room smooth area-weighted vertex normals from triangles
    const normals = new Float32Array(numVerts * 3);
    for (let t = 0; t < numTriangles; t++) {
      const i0 = triVertIndices[t * 3];
      const i1 = triVertIndices[t * 3 + 1];
      const i2 = triVertIndices[t * 3 + 2];
      if (i0 >= numVerts || i1 >= numVerts || i2 >= numVerts) continue;
      const p0 = i0 * 3;
      const p1 = i1 * 3;
      const p2 = i2 * 3;
      const e1x = pos[p1] - pos[p0];
      const e1y = pos[p1 + 1] - pos[p0 + 1];
      const e1z = pos[p1 + 2] - pos[p0 + 2];
      const e2x = pos[p2] - pos[p0];
      const e2y = pos[p2 + 1] - pos[p0 + 1];
      const e2z = pos[p2 + 2] - pos[p0 + 2];
      const fnx = e1y * e2z - e1z * e2y;
      const fny = e1z * e2x - e1x * e2z;
      const fnz = e1x * e2y - e1y * e2x;

      normals[p0] += fnx;
      normals[p0 + 1] += fny;
      normals[p0 + 2] += fnz;
      normals[p1] += fnx;
      normals[p1 + 1] += fny;
      normals[p1 + 2] += fnz;
      normals[p2] += fnx;
      normals[p2 + 1] += fny;
      normals[p2 + 2] += fnz;
    }

    for (let v = 0; v < numVerts; v++) {
      const p3 = v * 3;
      const lenSq =
        normals[p3] * normals[p3] +
        normals[p3 + 1] * normals[p3 + 1] +
        normals[p3 + 2] * normals[p3 + 2];
      if (lenSq > 1e-12) {
        const inv = 1 / Math.sqrt(lenSq);
        normals[p3] *= inv;
        normals[p3 + 1] *= inv;
        normals[p3 + 2] *= inv;
      } else {
        normals[p3] = 0;
        normals[p3 + 1] = 1;
        normals[p3 + 2] = 0;
      }
    }

    frames.push({
      name: rf.name,
      scale: rf.scale,
      translate: rf.translate,
      positions: pos,
      normals,
      boundsMin: rf.boundsMin,
      boundsMax: rf.boundsMax,
    });
  }

  return {
    version,
    skinWidth,
    skinHeight,
    numSkins,
    numVerts,
    numSt,
    numTriangles,
    numFrames,
    skins,
    stCoords,
    triVertIndices,
    triStIndices,
    frames,
    boundsMin: frames[0]?.boundsMin ?? [0, 0, 0],
    boundsMax: frames[0]?.boundsMax ?? [0, 0, 0],
  };
}

/**
 * Builds an indexed Three.js `BufferGeometry` from a `ParsedMd2` frame, cleanly deduplicating
 * `(vertexIndex, stIndex)` pairs and storing `userData.md2VertMap` for zero-GC frame animation.
 */
export function buildMd2Geometry(parsed: ParsedMd2, frameIndex = 0): THREE.BufferGeometry {
  const fIdx = Math.max(0, Math.min(parsed.frames.length - 1, frameIndex | 0));
  const frame = parsed.frames[fIdx];
  const triCount = parsed.numTriangles;
  const vIndices = parsed.triVertIndices;
  const sIndices = parsed.triStIndices;
  const st = parsed.stCoords;

  const pairToOut = new Map<number, number>();
  const vertMapList: number[] = [];
  const stMapList: number[] = [];
  const indices = new Uint16Array(triCount * 3);

  for (let i = 0; i < triCount * 3; i++) {
    const vi = vIndices[i];
    const si = sIndices[i];
    const key = (vi << 16) | si;
    let outIdx = pairToOut.get(key);
    if (outIdx === undefined) {
      outIdx = vertMapList.length;
      pairToOut.set(key, outIdx);
      vertMapList.push(vi);
      stMapList.push(si);
    }
    indices[i] = outIdx;
  }

  const outVerts = vertMapList.length;
  const positions = new Float32Array(outVerts * 3);
  const normals = new Float32Array(outVerts * 3);
  const uvs = new Float32Array(outVerts * 2);
  const vertMap = new Uint16Array(vertMapList);

  const fPos = frame.positions;
  const fNorm = frame.normals;
  const maxSt = Math.max(0, parsed.numSt - 1);

  for (let i = 0; i < outVerts; i++) {
    const vi = vertMap[i] * 3;
    const si = Math.min(maxSt, stMapList[i]) * 2;
    const p3 = i * 3;
    const p2 = i * 2;
    positions[p3] = fPos[vi];
    positions[p3 + 1] = fPos[vi + 1];
    positions[p3 + 2] = fPos[vi + 2];
    normals[p3] = fNorm[vi];
    normals[p3 + 1] = fNorm[vi + 1];
    normals[p3 + 2] = fNorm[vi + 2];
    uvs[p2] = st[si];
    uvs[p2 + 1] = st[si + 1];
  }

  const geom = new THREE.BufferGeometry();
  const posAttr = new THREE.BufferAttribute(positions, 3);
  const normAttr = new THREE.BufferAttribute(normals, 3);
  if (parsed.numFrames > 1) {
    posAttr.setUsage(THREE.DynamicDrawUsage);
    normAttr.setUsage(THREE.DynamicDrawUsage);
  }
  geom.setAttribute('position', posAttr);
  geom.setAttribute('normal', normAttr);
  geom.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geom.setIndex(new THREE.BufferAttribute(indices, 1));
  geom.userData.md2VertMap = vertMap;
  geom.computeBoundingBox();
  geom.computeBoundingSphere();
  return geom;
}

/**
 * Zero-GC multi-frame MD2 vertex & normal interpolation (e.g. `flag/tris.md2` 6-frame cloth wave!).
 */
export function interpolateMd2Geometry(
  parsed: ParsedMd2,
  frameA: number,
  frameB: number,
  alpha: number,
  targetGeom: THREE.BufferGeometry,
): THREE.BufferGeometry {
  const vertMap = targetGeom.userData.md2VertMap as Uint16Array | undefined;
  const posAttr = targetGeom.getAttribute('position') as THREE.BufferAttribute | undefined;
  const normAttr = targetGeom.getAttribute('normal') as THREE.BufferAttribute | undefined;
  if (!vertMap || !posAttr || !normAttr || parsed.frames.length === 0) return targetGeom;

  const fA = Math.max(0, Math.min(parsed.frames.length - 1, frameA | 0));
  const fB = Math.max(0, Math.min(parsed.frames.length - 1, frameB | 0));
  const t = Number.isFinite(alpha) ? Math.max(0, Math.min(1, alpha)) : 0;
  const invT = 1 - t;

  const posA = parsed.frames[fA].positions;
  const posB = parsed.frames[fB].positions;
  const normA = parsed.frames[fA].normals;
  const normB = parsed.frames[fB].normals;
  const dstPos = posAttr.array as Float32Array;
  const dstNorm = normAttr.array as Float32Array;

  for (let i = 0; i < vertMap.length; i++) {
    const vi = vertMap[i] * 3;
    const d = i * 3;
    dstPos[d] = posA[vi] * invT + posB[vi] * t;
    dstPos[d + 1] = posA[vi + 1] * invT + posB[vi + 1] * t;
    dstPos[d + 2] = posA[vi + 2] * invT + posB[vi + 2] * t;

    const nx = normA[vi] * invT + normB[vi] * t;
    const ny = normA[vi + 1] * invT + normB[vi + 1] * t;
    const nz = normA[vi + 2] * invT + normB[vi + 2] * t;
    const lenSq = nx * nx + ny * ny + nz * nz;
    if (lenSq > 1e-10) {
      const inv = 1 / Math.sqrt(lenSq);
      dstNorm[d] = nx * inv;
      dstNorm[d + 1] = ny * inv;
      dstNorm[d + 2] = nz * inv;
    } else {
      dstNorm[d] = normA[vi];
      dstNorm[d + 1] = normA[vi + 1];
      dstNorm[d + 2] = normA[vi + 2];
    }
  }

  posAttr.needsUpdate = true;
  normAttr.needsUpdate = true;
  return targetGeom;
}

// ============================================================================
// TEXTURE LOADERS (WEBP / PNG / JPG / TGA — ZERO UNHANDLED REJECTIONS!)
// ============================================================================

const texturePromiseCache = new Map<string, Promise<THREE.Texture | null>>();

/**
 * Loads an image URL (`.webp`, `.png`, `.jpg`) with `premultiplyAlpha: 'none'` and
 * `colorSpaceConversion: 'none'`, preserving unpremultiplied RGBA normal & roughness data on WebGPU.
 */
export function loadUnpremultipliedTextureUrl(url: string, srgb: boolean): Promise<THREE.Texture | null> {
  const key = `${srgb ? 's' : 'l'}:${url}`;
  const cached = texturePromiseCache.get(key);
  if (cached) return cached;

  const task = (async (): Promise<THREE.Texture | null> => {
    if (typeof fetch !== 'function') return null;
    try {
      const resp = await fetch(url);
      if (!resp.ok) return null;
      const ctype = resp.headers.get('content-type') ?? '';
      if (ctype.includes('text/html')) return null;
      const blob = await resp.blob();

      if (typeof createImageBitmap === 'function') {
        const bitmap = await createImageBitmap(blob, {
          premultiplyAlpha: 'none',
          colorSpaceConversion: 'none',
        });
        const tex = new THREE.Texture(bitmap);
        tex.flipY = true;
        tex.premultiplyAlpha = false;
        tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
        tex.wrapS = THREE.ClampToEdgeWrapping;
        tex.wrapT = THREE.ClampToEdgeWrapping;
        tex.generateMipmaps = true;
        tex.minFilter = THREE.LinearMipmapLinearFilter;
        tex.magFilter = THREE.LinearFilter;
        tex.anisotropy = 8;
        tex.needsUpdate = true;
        return tex;
      }

      return null;
    } catch {
      return null;
    }
  })();

  texturePromiseCache.set(key, task);
  return task;
}

/**
 * Decodes a `.tga` texture under `/assets/pball/` via our clean-room `decodeTga` decoder
 * into a cached `THREE.DataTexture` (silently returning `null` on 404 or error).
 */
export function loadDp3TgaTexture(relPath: string, srgb: boolean): Promise<THREE.Texture | null> {
  const clean = relPath.replace(/^\/+/, '');
  const url = `/assets/pball/${clean}`;
  const key = `tga:${srgb ? 's' : 'l'}:${url}`;
  const cached = texturePromiseCache.get(key);
  if (cached) return cached;

  const task = (async (): Promise<THREE.Texture | null> => {
    if (typeof fetch !== 'function') return null;
    try {
      const resp = await fetch(url);
      if (!resp.ok) return null;
      const ctype = resp.headers.get('content-type') ?? '';
      if (ctype.includes('text/html')) return null;
      const bytes = new Uint8Array(await resp.arrayBuffer());
      if (bytes.byteLength < 18) return null;
      const decoded = decodeTga(bytes);
      // decodeTga returns top-to-bottom RGBA rows while WebGPURenderer ignores DataTexture.flipY=true
      // (and MD2/MD3 UVs flip v = 1 - t expecting bottom-to-top rows). Flip rows once in JS and set
      // flipY = false so DataTexture sampling is 100% identical & right-side-up on WebGPU AND WebGL2!
      const rowBytes = decoded.width * 4;
      const flipped = new Uint8Array(decoded.data.byteLength);
      for (let y = 0; y < decoded.height; y++) {
        const srcOff = (decoded.height - 1 - y) * rowBytes;
        const dstOff = y * rowBytes;
        flipped.set(decoded.data.subarray(srcOff, srcOff + rowBytes), dstOff);
      }
      const tex = new THREE.DataTexture(flipped, decoded.width, decoded.height, THREE.RGBAFormat);
      tex.flipY = false;
      tex.premultiplyAlpha = false;
      tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
      tex.wrapS = THREE.ClampToEdgeWrapping;
      tex.wrapT = THREE.ClampToEdgeWrapping;
      tex.generateMipmaps = true;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      tex.magFilter = THREE.LinearFilter;
      tex.anisotropy = 8;
      tex.needsUpdate = true;
      return tex;
    } catch {
      return null;
    }
  })();

  texturePromiseCache.set(key, task);
  return task;
}

/**
 * Loads a DP3-RTX PNG/JPG/WEBP/TGA texture under `/assets/pball/` with `premultiplyAlpha: 'none'`
 * and `colorSpaceConversion: 'none'`.
 */
export function loadDp3AssetTexture(relPath: string, srgb: boolean): Promise<THREE.Texture | null> {
  const clean = relPath.replace(/^\/+/, '');
  if (clean.toLowerCase().endsWith('.tga')) {
    return loadDp3TgaTexture(clean, srgb);
  }
  return loadUnpremultipliedTextureUrl(`/assets/pball/${clean}`, srgb);
}

// ============================================================================
// CACHED ASYNC LOADERS (3P MARKERS, ALL-8 FP VIEWMODELS, ITEMS MD3 & MD2)
// ============================================================================

interface CachedMarkerTemplate {
  geometry: THREE.BufferGeometry;
  material: THREE.MeshStandardMaterial;
}

const markerMd3Cache = new Map<MarkerId, Promise<CachedMarkerTemplate | null>>();

/**
 * Streams and caches the real DP3 third-person marker mesh (`g_*\/tris.md3` preferred — 60–94 KB,
 * 3.0–4.8K tris — with graceful fallback to `w_*.md3`) + baked `/.cache/char/weapons/*.webp` skins
 * (falling back cleanly to `/assets/pball/models/weapons/...` PNGs when unbaked).
 *
 * Returns a fresh lightweight `THREE.Group` (strictly 1 draw call!) sharing cached GPU geometry
 * & material across all players, or `null` in standalone mode for instant procedural fallback.
 */
export async function loadThirdPersonMarkerMd3(marker: MarkerId): Promise<THREE.Group | null> {
  const spec = MARKER_MD3_ASSETS[marker];
  if (!spec || typeof fetch !== 'function') return null;

  let templatePromise = markerMd3Cache.get(marker);
  if (!templatePromise) {
    templatePromise = (async (): Promise<CachedMarkerTemplate | null> => {
      try {
        // 1. Try compact high-detail `g_*/tris.md3` first, falling back cleanly to `w_*.md3`
        const meshCandidates =
          spec.md3Path === spec.fallbackMd3Path
            ? [{ path: spec.md3Path, fwd: spec.forwardAxis }]
            : [
                { path: spec.md3Path, fwd: spec.forwardAxis },
                { path: spec.fallbackMd3Path, fwd: '+x' as Md3ForwardAxis },
              ];

        let parsed: ParsedMd3Model | null = null;
        for (const cand of meshCandidates) {
          const resp = await fetch(`/assets/pball/${cand.path}`);
          if (!resp.ok) continue;
          const bytes = new Uint8Array(await resp.arrayBuffer());
          parsed = parseMd3(bytes, {
            frameIndex: 0,
            allFrames: false,
            forwardAxis: cand.fwd,
            targetLengthMeters: spec.targetLengthMeters,
            convertToThreeRigSpace: true,
            centerToGripPivot: true,
            gripFromRearFrac: spec.gripFromRearFrac,
            gripHeightFrac: spec.gripHeightFrac,
          });
          if (parsed.surfaces.length > 0) break;
        }
        if (!parsed || parsed.surfaces.length === 0) return null;

        // 2. Prefer compact baked WebP weapon skins from `/.cache/char/manifest.json` (~40–80 KB)
        //    over raw 2 MB PNGs under `/assets/pball/models/weapons/`!
        let albedoTex: THREE.Texture | null = null;
        let normalTex: THREE.Texture | null = null;

        const manifest = await loadCharAtlasManifest();
        const wEntry = manifest?.weapons?.[marker];
        if (wEntry) {
          const bakedAlbedo = wEntry.albedoUrl ?? wEntry.albedo;
          const bakedNormal = wEntry.normalUrl ?? wEntry.normal;
          const [aTex, nTex] = await Promise.all([
            bakedAlbedo ? loadUnpremultipliedTextureUrl(resolveCharCacheUrl(bakedAlbedo), true) : Promise.resolve(null),
            bakedNormal ? loadUnpremultipliedTextureUrl(resolveCharCacheUrl(bakedNormal), false) : Promise.resolve(null),
          ]);
          albedoTex = aTex;
          normalTex = nTex;
        }

        // Graceful fallback to read-only `/assets/pball/models/weapons/` PNGs when unbaked
        if (!albedoTex) {
          for (const p of spec.albedoPaths) {
            albedoTex = await loadDp3AssetTexture(p, true);
            if (albedoTex) break;
          }
        }
        if (!normalTex) {
          normalTex = await loadDp3AssetTexture(spec.normalPath, false);
        }

        const prof = MARKER_PROFILES[marker];
        const baseColor = albedoTex
          ? new THREE.Color(0xffffff)
          : new THREE.Color(prof.bodyColor).lerp(new THREE.Color(0x6c7a8d), 0.28);

        const mat = new THREE.MeshStandardMaterial({
          color: baseColor,
          normalScale: new THREE.Vector2(0.85, 0.85),
          metalness: marker === 'pgp' ? 0.62 : 0.46,
          roughness: marker === 'pgp' ? 0.28 : 0.34,
          envMapIntensity: 1.05,
        });
        if (albedoTex) mat.map = albedoTex;
        if (normalTex) mat.normalMap = normalTex;

        const validSurfaces = parsed.surfaces.filter((s) => s.numVerts > 0 && s.numTriangles > 0);
        if (validSurfaces.length === 0) return null;

        return {
          geometry: buildMergedMd3Geometry(validSurfaces),
          material: mat,
        };
      } catch {
        return null;
      }
    })();
    markerMd3Cache.set(marker, templatePromise);
  }

  const template = await templatePromise;
  if (!template) return null;

  const group = new THREE.Group();
  group.name = `md3_${marker}`;
  const mesh = new THREE.Mesh(template.geometry, template.material);
  mesh.castShadow = false;
  mesh.receiveShadow = true;
  group.add(mesh);
  return group;
}

const viewModelMd3Cache = new Map<MarkerId, Promise<ParsedMd3 | null>>();

/**
 * Cached async loader for all 8 real DP3 first-person viewmodels (`models/weapons/v_*\/tris.md3`).
 * Retains ALL animation frames (`v_pgp` 10 frames, `v_trrac` 5 frames) in Three.js camera space!
 * Silently returns `null` on 404 or when `DP3_PBALL_DIR` is unavailable.
 */
export function loadViewModelMd3(markerId: MarkerId): Promise<ParsedMd3 | null> {
  const relPath = VIEWMODEL_MD3_PATHS[markerId];
  if (!relPath || typeof fetch !== 'function') return Promise.resolve(null);

  const cached = viewModelMd3Cache.get(markerId);
  if (cached) return cached;

  const task = (async (): Promise<ParsedMd3 | null> => {
    try {
      const resp = await fetch(`/assets/pball/${relPath}`);
      if (!resp.ok) return null;
      const ctype = resp.headers.get('content-type') ?? '';
      if (ctype.includes('text/html')) return null;
      const bytes = new Uint8Array(await resp.arrayBuffer());
      if (bytes.byteLength < 108) return null;
      const parsed = parseMd3(bytes, {
        frameIndex: 0,
        allFrames: true,
        forwardAxis: '+x',
        scale: Q2_TO_M,
        convertToThreeRigSpace: true,
        centerToGripPivot: false,
        fixWindingToCcw: true,
      });
      return parsed.surfaces.length > 0 ? parsed : null;
    } catch {
      return null;
    }
  })();

  viewModelMd3Cache.set(markerId, task);
  return task;
}

export interface LoadedViewModelMaterials {
  defaultMaterial: THREE.MeshStandardMaterial;
  bySurfaceName: Record<string, THREE.MeshStandardMaterial>;
}

const viewModelMatCache = new Map<MarkerId, Promise<LoadedViewModelMaterials | null>>();

async function buildViewModelSkinMaterial(
  markerId: MarkerId,
  texSpec: Md3ViewModelSurfaceTexSpec,
  manifest: CharAtlasManifest | null,
): Promise<THREE.MeshStandardMaterial> {
  let albedoTex: THREE.Texture | null = null;
  let normalTex: THREE.Texture | null = null;
  let manifestRough: number | undefined;
  let manifestMetal: number | undefined;

  // 1. Prefer Team 4's ultra-lean baked `/.cache/char/viewmodels/*.webp` skins (365 KB vs 36 MB raw TGAs!)
  const vmEntry = manifest?.viewmodels?.[texSpec.manifestKey];
  if (vmEntry) {
    manifestRough = vmEntry.roughness;
    manifestMetal = vmEntry.metalness;
    const bakedAlbedo = vmEntry.albedoUrl ?? vmEntry.albedo;
    const bakedNormal = vmEntry.normalUrl ?? vmEntry.normal;
    const [aTex, nTex] = await Promise.all([
      bakedAlbedo ? loadUnpremultipliedTextureUrl(resolveCharCacheUrl(bakedAlbedo), true) : Promise.resolve(null),
      bakedNormal ? loadUnpremultipliedTextureUrl(resolveCharCacheUrl(bakedNormal), false) : Promise.resolve(null),
    ]);
    albedoTex = aTex;
    normalTex = nTex;
  }

  // 2. Graceful fallback to `/assets/pball/models/weapons/v_*/...` PNG/JPG/TGA when `.cache/char/` is unbaked
  if (!albedoTex) {
    for (const p of texSpec.albedoPaths) {
      albedoTex = await loadDp3AssetTexture(p, true);
      if (albedoTex) break;
    }
  }
  if (!normalTex) {
    for (const p of texSpec.normalPaths) {
      normalTex = await loadDp3AssetTexture(p, false);
      if (normalTex) break;
    }
  }

  const prof = MARKER_PROFILES[markerId];
  const baseColor = albedoTex
    ? new THREE.Color(0xffffff)
    : new THREE.Color(prof.bodyColor).lerp(new THREE.Color(0x687689), 0.28);

  // Respect baked PBR roughness/metalness (with subtle metallic gunmetal polish floor so contours read crisply)
  const isHand = texSpec.manifestKey.endsWith('_hand');
  const roughness =
    manifestRough !== undefined
      ? isHand
        ? Math.max(0.62, Math.min(0.92, manifestRough))
        : Math.max(0.22, Math.min(0.76, manifestRough * 0.78))
      : texSpec.defaultRoughness;
  const metalness =
    manifestMetal !== undefined
      ? isHand
        ? Math.min(0.12, manifestMetal)
        : Math.max(texSpec.defaultMetalness * 0.55, Math.min(0.92, manifestMetal))
      : texSpec.defaultMetalness;

  const mat = new THREE.MeshStandardMaterial({
    color: baseColor,
    normalScale: new THREE.Vector2(0.9, 0.9),
    metalness,
    roughness,
    envMapIntensity: isHand ? 0.8 : 1.15,
  });
  if (albedoTex) mat.map = albedoTex;
  if (normalTex) mat.normalMap = normalTex;
  return mat;
}

/**
 * Cached async PBR material loader for first-person `v_*` viewmodels, preferring Team 4's baked
 * `/.cache/char/manifest.json` (`manifest.viewmodels`) WebP cache with automatic `/assets/pball/` fallback.
 */
export function loadViewModelMaterials(markerId: MarkerId): Promise<LoadedViewModelMaterials | null> {
  const spec = VIEWMODEL_ASSET_SPECS[markerId];
  if (!spec || typeof fetch !== 'function') return Promise.resolve(null);

  const cached = viewModelMatCache.get(markerId);
  if (cached) return cached;

  const task = (async (): Promise<LoadedViewModelMaterials | null> => {
    try {
      const manifest = await loadCharAtlasManifest();
      const defaultMaterial = await buildViewModelSkinMaterial(markerId, spec.skin, manifest);
      const bySurfaceName: Record<string, THREE.MeshStandardMaterial> = {};
      if (spec.surfaceSkins) {
        const entries = Object.entries(spec.surfaceSkins);
        const built = await Promise.all(
          entries.map(async ([surfName, surfSpec]) => [
            surfName.toLowerCase(),
            await buildViewModelSkinMaterial(markerId, surfSpec, manifest),
          ] as const),
        );
        for (const [k, m] of built) {
          bySurfaceName[k] = m;
        }
      }
      return { defaultMaterial, bySurfaceName };
    } catch {
      return null;
    }
  })();

  viewModelMatCache.set(markerId, task);
  return task;
}

function resolveItemModelRelPath(relPathOrKey: string): string {
  const direct = (ITEM_MODEL_PATHS as Record<string, string>)[relPathOrKey];
  return (direct ?? relPathOrKey).replace(/^\/+/, '');
}

const itemMd3ParsedCache = new Map<string, Promise<ParsedMd3 | null>>();
const itemMd3GeomCache = new Map<string, Promise<THREE.BufferGeometry | null>>();

function loadParsedItemMd3(relPathOrKey: string): Promise<ParsedMd3 | null> {
  const relPath = resolveItemModelRelPath(relPathOrKey);
  if (!relPath || typeof fetch !== 'function') return Promise.resolve(null);

  const cached = itemMd3ParsedCache.get(relPath);
  if (cached) return cached;

  const task = (async (): Promise<ParsedMd3 | null> => {
    try {
      const resp = await fetch(`/assets/pball/${relPath}`);
      if (!resp.ok) return null;
      const ctype = resp.headers.get('content-type') ?? '';
      if (ctype.includes('text/html')) return null;
      const bytes = new Uint8Array(await resp.arrayBuffer());
      if (bytes.byteLength < 108) return null;
      const parsed = parseMd3(bytes, {
        frameIndex: 0,
        allFrames: false,
        // Match bspMesh q2ToThree `(qx, qz, -qy)` so upright cylinders/hoppers/barrels stay upright!
        forwardAxis: '+y',
        scale: Q2_TO_M,
        convertToThreeRigSpace: true,
        centerToBounds: true,
        fixWindingToCcw: true,
      });
      return parsed.surfaces.length > 0 ? parsed : null;
    } catch {
      return null;
    }
  })();

  itemMd3ParsedCache.set(relPath, task);
  return task;
}

/**
 * Cached async loader for DP3 item `.md3` geometries (`hopper`, `barrel`, `co2/{12g,7oz,12oz,20oz}`).
 * Centered around `(0, 0, 0)` in Three.js Y-up meters with CCW outward winding & strictly 3 vertex
 * attributes (`position`, `normal`, `uv`) so instanced systems stay well under the 8-attribute WebGPU limit.
 * Silently returns `null` on 404 or missing `DP3_PBALL_DIR`.
 */
export function loadItemMd3(relPathOrKey: string): Promise<THREE.BufferGeometry | null> {
  const relPath = resolveItemModelRelPath(relPathOrKey);
  if (!relPath || typeof fetch !== 'function') return Promise.resolve(null);

  const cached = itemMd3GeomCache.get(relPath);
  if (cached) return cached;

  const task = (async (): Promise<THREE.BufferGeometry | null> => {
    try {
      const parsed = await loadParsedItemMd3(relPath);
      if (!parsed) return null;
      const valid = parsed.surfaces.filter((s) => s.numVerts > 0 && s.numTriangles > 0);
      if (valid.length === 0) return null;
      return buildMergedMd3Geometry(valid, 0);
    } catch {
      return null;
    }
  })();

  itemMd3GeomCache.set(relPath, task);
  return task;
}

export interface LoadedItemMd3Group {
  group: THREE.Group;
  geometry: THREE.BufferGeometry;
  material: THREE.MeshStandardMaterial;
  boundsMin: [number, number, number];
  boundsMax: [number, number, number];
  size: [number, number, number];
}

interface CachedItemMd3Template {
  geometry: THREE.BufferGeometry;
  material: THREE.MeshStandardMaterial;
  boundsMin: [number, number, number];
  boundsMax: [number, number, number];
  size: [number, number, number];
}

const itemMd3GroupCache = new Map<string, Promise<CachedItemMd3Template | null>>();

/**
 * Cached async loader returning a textured, centered, normalized `THREE.Group` + bounds for any
 * DP3 item `.md3` (`models/items/hopper/tris.md3`, `models/items/barrel/tris.md3`, `co2/*`).
 * Shares cached GPU geometry & PBR material across all spawned instances (1 draw call per item!).
 * Silently returns `null` on 404 or missing `DP3_PBALL_DIR`.
 */
export async function loadItemMd3Group(relPathOrKey: string): Promise<LoadedItemMd3Group | null> {
  const relPath = resolveItemModelRelPath(relPathOrKey);
  if (!relPath || typeof fetch !== 'function') return null;

  let tplPromise = itemMd3GroupCache.get(relPath);
  if (!tplPromise) {
    tplPromise = (async (): Promise<CachedItemMd3Template | null> => {
      try {
        const [parsed, geom] = await Promise.all([loadParsedItemMd3(relPath), loadItemMd3(relPath)]);
        if (!parsed || !geom) return null;

        const dir = relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/')) : '';
        const low = relPath.toLowerCase();
        // Prefer compact JPG/PNG skins first (9–15 KB!) before falling back to TGA!
        const albedoCandidates = dir
          ? [`${dir}/skin0.jpg`, `${dir}/skin0.png`, `${dir}/skin.png`, `${dir}/skin.jpg`, `${dir}/skin0.tga`]
          : [];
        const normalCandidates = dir
          ? [`${dir}/skin0_n.png`, `${dir}/skin_n.png`, `${dir}/skin0_n.tga`]
          : [];

        let albedoTex: THREE.Texture | null = null;
        for (const p of albedoCandidates) {
          albedoTex = await loadDp3AssetTexture(p, true);
          if (albedoTex) break;
        }
        let normalTex: THREE.Texture | null = null;
        for (const p of normalCandidates) {
          normalTex = await loadDp3AssetTexture(p, false);
          if (normalTex) break;
        }

        const isBarrel = low.includes('barrel');
        const isCo2 = low.includes('co2');
        const is12g = low.includes('12g');
        const fallbackTint = isBarrel ? 0xd0d9e6 : is12g ? 0xd8b252 : isCo2 ? 0xa3b7cc : 0x353e4e;

        const material = new THREE.MeshStandardMaterial({
          color: albedoTex ? 0xffffff : fallbackTint,
          normalScale: new THREE.Vector2(0.75, 0.75),
          metalness: isBarrel ? 0.84 : isCo2 ? 0.72 : 0.28,
          roughness: isBarrel ? 0.22 : isCo2 ? 0.26 : 0.34,
          envMapIntensity: 1.05,
        });
        if (albedoTex) material.map = albedoTex;
        if (normalTex) material.normalMap = normalTex;

        const boundsMin: [number, number, number] = [...parsed.boundsMin];
        const boundsMax: [number, number, number] = [...parsed.boundsMax];
        const size: [number, number, number] = [
          boundsMax[0] - boundsMin[0],
          boundsMax[1] - boundsMin[1],
          boundsMax[2] - boundsMin[2],
        ];
        return { geometry: geom, material, boundsMin, boundsMax, size };
      } catch {
        return null;
      }
    })();
    itemMd3GroupCache.set(relPath, tplPromise);
  }

  const tpl = await tplPromise;
  if (!tpl) return null;

  const group = new THREE.Group();
  group.name = `item_md3_${relPath.split('/').slice(-2, -1)[0] ?? 'prop'}`;
  group.userData.dp3NoDynamicShadow = true;
  group.userData.dp3NoReflection = true;

  const mesh = new THREE.Mesh(tpl.geometry, tpl.material);
  mesh.castShadow = false;
  mesh.receiveShadow = true;
  mesh.userData.dp3NoDynamicShadow = true;
  mesh.userData.dp3NoReflection = true;
  group.add(mesh);

  return {
    group,
    geometry: tpl.geometry,
    material: tpl.material,
    boundsMin: [...tpl.boundsMin],
    boundsMax: [...tpl.boundsMax],
    size: [...tpl.size],
  };
}

const parsedMd2Cache = new Map<string, Promise<ParsedMd2 | null>>();
const itemMd2GeomCache = new Map<string, Promise<THREE.BufferGeometry | null>>();

/**
 * Cached async parser for DP3 `.md2` models (`models/items/flag/tris.md2`, `grenades/*\/*.md2`).
 * Flags are grounded cleanly at `minY = 0` (pole base); grenades/props are centered at `(0, 0, 0)`.
 * Silently returns `null` on 404 or missing `DP3_PBALL_DIR`.
 */
export function loadParsedMd2(relPathOrKey: string): Promise<ParsedMd2 | null> {
  const relPath = resolveItemModelRelPath(relPathOrKey);
  if (!relPath || typeof fetch !== 'function') return Promise.resolve(null);

  const cached = parsedMd2Cache.get(relPath);
  if (cached) return cached;

  const task = (async (): Promise<ParsedMd2 | null> => {
    try {
      const resp = await fetch(`/assets/pball/${relPath}`);
      if (!resp.ok) return null;
      const ctype = resp.headers.get('content-type') ?? '';
      if (ctype.includes('text/html')) return null;
      const bytes = new Uint8Array(await resp.arrayBuffer());
      if (bytes.byteLength < 68) return null;
      const isFlag = relPath.toLowerCase().includes('/flag/');
      return parseMd2(bytes, {
        scale: Q2_TO_M,
        convertToThreeSpace: true,
        centerToBounds: !isFlag,
        groundBaseY: isFlag,
      });
    } catch {
      return null;
    }
  })();

  parsedMd2Cache.set(relPath, task);
  return task;
}

/**
 * Cached async geometry loader for DP3 item `.md2` models (`flag/tris.md2`,
 * `grenades/{paint,smoke}/{air,ground}.md2`).
 * Silently returns `null` on 404 or missing `DP3_PBALL_DIR`.
 */
export function loadItemMd2(relPathOrKey: string, frameIndex = 0): Promise<THREE.BufferGeometry | null> {
  const relPath = resolveItemModelRelPath(relPathOrKey);
  if (!relPath || typeof fetch !== 'function') return Promise.resolve(null);

  const key = `${relPath}#${frameIndex | 0}`;
  const cached = itemMd2GeomCache.get(key);
  if (cached) return cached;

  const task = (async (): Promise<THREE.BufferGeometry | null> => {
    try {
      const parsed = await loadParsedMd2(relPath);
      if (!parsed) return null;
      return buildMd2Geometry(parsed, frameIndex);
    } catch {
      return null;
    }
  })();

  itemMd2GeomCache.set(key, task);
  return task;
}
