import * as THREE from 'three/webgpu';
import { MARKER_PROFILES, MarkerId } from '@dp3/sim';
import { selectPreferredMarkerAssetPath } from '../visuals/wave2/ktx2WebGpuPatch.js';

export const MD3_MAGIC = 'IDP3';
export const MD3_VERSION = 15;
export const MD3_XYZ_SCALE = 1 / 64;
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
 * Exact DP3 read-only asset paths under `/assets/pball/` for every playable marker.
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

export interface CharAtlasTileRect {
  u0: number;
  v0: number;
  u1: number;
  v1: number;
}

export interface CharAtlasWeaponEntry {
  albedo?: string;
  normal?: string;
  albedoUrl?: string;
  normalUrl?: string;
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
  albedo?: string;
  maskRough?: string;
  normal?: string;
  tiles?: Record<string, CharAtlasTileRect>;
  parts?: Record<string, CharAtlasTileRect>;
  rects?: Record<string, CharAtlasTileRect>;
  weapons?: Record<string, CharAtlasWeaponEntry>;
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
  positions: Float32Array;
  normals: Float32Array;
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
  tags: ParsedMd3Tag[];
  surfaces: ParsedMd3Surface[];
  boundsMin: [number, number, number];
  boundsMax: [number, number, number];
  detectedForwardAxis: Md3ForwardAxis;
}

export interface ParseMd3Options {
  /** Animation frame index to decode into vertex arrays (default 0). */
  frameIndex?: number;
  /** Explicit scale factor applied after MD3 1/64 scaling (defaults to Q2_TO_M = 1/32, or auto-normalized when `targetLengthMeters` / oversized pickup model is detected). */
  scale?: number;
  /** Target real-world marker length along the barrel axis (meters) when normalizing pickup/world models. */
  targetLengthMeters?: number;
  /**
   * Convert Quake 2/3 weapon coordinates into Three.js rig space (-Z forward, +X right, +Y up)
   * via exact right-handed rotation (det = +1). Default true.
   */
  convertToThreeRigSpace?: boolean;
  /**
   * Barrel forward axis in raw Q2 MD3 coordinates: `'+x'` (all `w_*.md3`), `'-y'` (6/7 `g_<dir>/tris.md3`),
   * `'+y'` (`g_68carbine/tris.md3`), or `'auto'` (default — detects cleanly from axis & barrel taper!).
   */
  forwardAxis?: 'auto' | Md3ForwardAxis;
  /**
   * Re-anchor weapon mesh so the trigger grip sits cleanly at `(0, 0, 0)` with the barrel
   * extending straight along `-Z`. Default false.
   */
  centerToGripPivot?: boolean;
  /** Fraction from rear end toward barrel tip for grip pivot (default 0.22). */
  gripFromRearFrac?: number;
  /** Fraction from bottom toward top for grip pivot (default 0.34). */
  gripHeightFrac?: number;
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
  rawSurfaces: { numVerts: number; qPositions: Float32Array }[],
  qMinX: number,
  qMaxX: number,
  qMinY: number,
  qMaxY: number,
): Md3ForwardAxis {
  const spanX = qMaxX - qMinX;
  const spanY = qMaxY - qMinY;
  // Legacy `w_*.md3` world weapons always run along +X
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
    const qp = rawSurfaces[s].qPositions;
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
 * Supports both single-frame high-detail `g_*\/tris.md3` and 198-frame `w_*.md3`.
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

  // Parse tags for targetFrame (112 bytes each)
  const tags: ParsedMd3Tag[] = [];
  const tagFrameBase = ofsTags + targetFrame * numTags * 112;
  if (numTags > 0 && ofsTags > 0 && tagFrameBase + numTags * 112 <= bytes.byteLength) {
    for (let t = 0; t < numTags; t++) {
      const o = tagFrameBase + t * 112;
      tags.push({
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

  // Parse surfaces in raw Q2 space first so multi-surface bounds & axis detection are exact
  let surfOff = ofsSurfaces;
  let qMinX = Infinity;
  let qMinY = Infinity;
  let qMinZ = Infinity;
  let qMaxX = -Infinity;
  let qMaxY = -Infinity;
  let qMaxZ = -Infinity;

  const rawSurfaces: {
    name: string;
    numFrames: number;
    numVerts: number;
    numTriangles: number;
    shaders: string[];
    qPositions: Float32Array;
    qNormals: Float32Array;
    uvs: Float32Array;
    indices: Uint16Array | Uint32Array;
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
      indices[t * 3] = dv.getInt32(to, true);
      indices[t * 3 + 1] = dv.getInt32(to + 4, true);
      indices[t * 3 + 2] = dv.getInt32(to + 8, true);
    }

    const uvs = new Float32Array(sVerts * 2);
    const stBase = surfOff + ofsSt;
    for (let v = 0; v < sVerts; v++) {
      const so = stBase + v * 8;
      uvs[v * 2] = dv.getFloat32(so, true);
      uvs[v * 2 + 1] = 1.0 - dv.getFloat32(so + 4, true);
    }

    const sFrame = sFrames > 0 ? Math.min(targetFrame, sFrames - 1) : 0;
    const xyzBase = surfOff + ofsXyz + sFrame * sVerts * 8;
    const qPositions = new Float32Array(sVerts * 3);
    const qNormals = new Float32Array(sVerts * 3);
    const twoPiOver255 = (Math.PI * 2) / 255;

    for (let v = 0; v < sVerts; v++) {
      const vo = xyzBase + v * 8;
      const qx = dv.getInt16(vo, true) * MD3_XYZ_SCALE;
      const qy = dv.getInt16(vo + 2, true) * MD3_XYZ_SCALE;
      const qz = dv.getInt16(vo + 4, true) * MD3_XYZ_SCALE;
      const normWord = dv.getUint16(vo + 6, true);
      const lat = ((normWord >> 8) & 0xff) * twoPiOver255;
      const lng = (normWord & 0xff) * twoPiOver255;
      const sinLng = Math.sin(lng);
      const nx = Math.cos(lat) * sinLng;
      const ny = Math.sin(lat) * sinLng;
      const nz = Math.cos(lng);

      const p3 = v * 3;
      qPositions[p3] = qx;
      qPositions[p3 + 1] = qy;
      qPositions[p3 + 2] = qz;
      qNormals[p3] = nx;
      qNormals[p3 + 1] = ny;
      qNormals[p3 + 2] = nz;

      if (qx < qMinX) qMinX = qx;
      if (qx > qMaxX) qMaxX = qx;
      if (qy < qMinY) qMinY = qy;
      if (qy > qMaxY) qMaxY = qy;
      if (qz < qMinZ) qMinZ = qz;
      if (qz > qMaxZ) qMaxZ = qz;
    }

    rawSurfaces.push({
      name: sName,
      numFrames: sFrames,
      numVerts: sVerts,
      numTriangles: sTris,
      shaders,
      qPositions,
      qNormals,
      uvs,
      indices,
    });
    surfOff += ofsEnd;
  }

  const resolvedFwd: Md3ForwardAxis =
    options.forwardAxis && options.forwardAxis !== 'auto'
      ? options.forwardAxis
      : Number.isFinite(qMinX)
        ? detectWeaponForwardAxis(rawSurfaces, qMinX, qMaxX, qMinY, qMaxY)
        : '+x';

  // Compute rig-space unscaled bounds to resolve exact scale & grip pivot cleanly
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
      // +Y forward -> -Z, +Z up -> +Y, +X right -> +X (det = +1!)
      return [qx, qz, -qy];
    }
    // +X forward -> -Z, +Z up -> +Y, -Y right -> +X (det = +1!)
    return [-qy, qz, -qx];
  };

  for (let s = 0; s < rawSurfaces.length; s++) {
    const qp = rawSurfaces[s].qPositions;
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

  // Grip pivot in rig-local unscaled coords: rear end is +rMaxZ, barrel tip is rMinZ (-Z forward!)
  let pivX = 0;
  let pivY = 0;
  let pivZ = 0;
  if (centerToGrip && Number.isFinite(rMinZ)) {
    const rearFrac = options.gripFromRearFrac ?? 0.22;
    const heightFrac = options.gripHeightFrac ?? 0.34;
    pivX = (rMinX + rMaxX) * 0.5;
    pivY = rMinY + (rMaxY - rMinY) * heightFrac;
    pivZ = rMaxZ - (rMaxZ - rMinZ) * rearFrac;
  }

  const surfaces: ParsedMd3Surface[] = [];
  const globalMin: [number, number, number] = [Infinity, Infinity, Infinity];
  const globalMax: [number, number, number] = [-Infinity, -Infinity, -Infinity];

  for (let s = 0; s < rawSurfaces.length; s++) {
    const raw = rawSurfaces[s];
    const positions = new Float32Array(raw.numVerts * 3);
    const normals = new Float32Array(raw.numVerts * 3);
    const sMin: [number, number, number] = [Infinity, Infinity, Infinity];
    const sMax: [number, number, number] = [-Infinity, -Infinity, -Infinity];

    for (let v = 0; v < raw.numVerts; v++) {
      const p3 = v * 3;
      const [rx, ry, rz] = rotateToRig(raw.qPositions[p3], raw.qPositions[p3 + 1], raw.qPositions[p3 + 2]);
      const [tnx, tny, tnz] = rotateToRig(raw.qNormals[p3], raw.qNormals[p3 + 1], raw.qNormals[p3 + 2]);

      const tx = (rx - pivX) * effectiveScale;
      const ty = (ry - pivY) * effectiveScale;
      const tz = (rz - pivZ) * effectiveScale;

      positions[p3] = tx;
      positions[p3 + 1] = ty;
      positions[p3 + 2] = tz;
      normals[p3] = tnx;
      normals[p3 + 1] = tny;
      normals[p3 + 2] = tnz;

      if (tx < sMin[0]) sMin[0] = tx;
      if (ty < sMin[1]) sMin[1] = ty;
      if (tz < sMin[2]) sMin[2] = tz;
      if (tx > sMax[0]) sMax[0] = tx;
      if (ty > sMax[1]) sMax[1] = ty;
      if (tz > sMax[2]) sMax[2] = tz;
    }

    if (sMin[0] < globalMin[0]) globalMin[0] = sMin[0];
    if (sMin[1] < globalMin[1]) globalMin[1] = sMin[1];
    if (sMin[2] < globalMin[2]) globalMin[2] = sMin[2];
    if (sMax[0] > globalMax[0]) globalMax[0] = sMax[0];
    if (sMax[1] > globalMax[1]) globalMax[1] = sMax[1];
    if (sMax[2] > globalMax[2]) globalMax[2] = sMax[2];

    surfaces.push({
      name: raw.name,
      numFrames: raw.numFrames,
      numVerts: raw.numVerts,
      numTriangles: raw.numTriangles,
      shaders: raw.shaders,
      positions,
      normals,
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
    surfaces,
    boundsMin: Number.isFinite(globalMin[0]) ? globalMin : [0, 0, 0],
    boundsMax: Number.isFinite(globalMax[0]) ? globalMax : [0, 0, 0],
    detectedForwardAxis: resolvedFwd,
  };
}

export function buildMd3SurfaceGeometry(surface: ParsedMd3Surface): THREE.BufferGeometry {
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(surface.positions, 3));
  geom.setAttribute('normal', new THREE.BufferAttribute(surface.normals, 3));
  geom.setAttribute('uv', new THREE.BufferAttribute(surface.uvs, 2));
  geom.setIndex(new THREE.BufferAttribute(surface.indices, 1));
  geom.computeBoundingBox();
  geom.computeBoundingSphere();
  return geom;
}

/**
 * Merges multi-surface MD3 meshes (e.g. `g_autoc/tris.md3` with 3900 + 324 tris sharing 1 skin)
 * into a single indexed `BufferGeometry` so each third-person marker costs strictly 1 draw call!
 */
function buildMergedMd3Geometry(surfaces: ParsedMd3Surface[]): THREE.BufferGeometry {
  if (surfaces.length === 1) return buildMd3SurfaceGeometry(surfaces[0]);

  let totalVerts = 0;
  let totalIndices = 0;
  for (let i = 0; i < surfaces.length; i++) {
    totalVerts += surfaces[i].numVerts;
    totalIndices += surfaces[i].indices.length;
  }

  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const uvs = new Float32Array(totalVerts * 2);
  const indices = totalVerts <= 65535 ? new Uint16Array(totalIndices) : new Uint32Array(totalIndices);

  let vOff = 0;
  let iOff = 0;
  for (let s = 0; s < surfaces.length; s++) {
    const surf = surfaces[s];
    positions.set(surf.positions, vOff * 3);
    normals.set(surf.normals, vOff * 3);
    uvs.set(surf.uvs, vOff * 2);
    const srcIdx = surf.indices;
    for (let k = 0; k < srcIdx.length; k++) {
      indices[iOff + k] = srcIdx[k] + vOff;
    }
    vOff += surf.numVerts;
    iOff += srcIdx.length;
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geom.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geom.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geom.setIndex(new THREE.BufferAttribute(indices, 1));
  geom.computeBoundingBox();
  geom.computeBoundingSphere();
  return geom;
}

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
 * Loads a DP3-RTX PNG/JPG texture under `/assets/pball/` with `premultiplyAlpha: 'none'`
 * and `colorSpaceConversion: 'none'`.
 */
export function loadDp3AssetTexture(relPath: string, srgb: boolean): Promise<THREE.Texture | null> {
  return loadUnpremultipliedTextureUrl(`/assets/pball/${relPath.replace(/^\/+/, '')}`, srgb);
}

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
          map: albedoTex ?? undefined,
          normalMap: normalTex ?? undefined,
          normalScale: new THREE.Vector2(0.85, 0.85),
          metalness: marker === 'pgp' ? 0.62 : 0.46,
          roughness: marker === 'pgp' ? 0.28 : 0.34,
          envMapIntensity: 1.05,
        });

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
