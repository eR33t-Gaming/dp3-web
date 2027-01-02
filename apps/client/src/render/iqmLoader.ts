import * as THREE from 'three/webgpu';
import { fitAthleteKit } from './athleteKit.js';
import type { CharAtlasTileRect } from './md3Loader.js';

export const IQM_MAGIC = 'INTERQUAKEMODEL';
export const IQM_VERSION = 2;
export const IQM_HEADER_SIZE = 124;
export const IQM_Q2_TO_M = 1 / 32;
export const IQM_DEFAULT_PLAYER_HEIGHT_M = 1.75;
export const DEFAULT_PLAYER_IQM_URL = '/assets/pball/players/male/tris.iqm';

// IQM v2 vertex array types
export const IQM_VA_POSITION = 0;
export const IQM_VA_TEXCOORD = 1;
export const IQM_VA_NORMAL = 2;
export const IQM_VA_TANGENT = 3;
export const IQM_VA_BLENDINDEXES = 4;
export const IQM_VA_BLENDWEIGHTS = 5;
export const IQM_VA_COLOR = 6;

// IQM v2 vertex array data formats
export const IQM_FMT_BYTE = 0;
export const IQM_FMT_UBYTE = 1;
export const IQM_FMT_SHORT = 2;
export const IQM_FMT_USHORT = 3;
export const IQM_FMT_INT = 4;
export const IQM_FMT_UINT = 5;
export const IQM_FMT_HALF = 6;
export const IQM_FMT_FLOAT = 7;
export const IQM_FMT_DOUBLE = 8;

export const IQM_ANIM_LOOP = 1 << 0;

export type IqmKitPart = 'jersey' | 'pants' | 'shoes' | 'gloves' | 'mask' | 'lens' | 'face';
export type IqmHitZone = 'head' | 'torso' | 'arm_l' | 'arm_r' | 'leg';

export type IqmPlayerClipName =
  | 'stand'
  | 'run'
  | 'attack'
  | 'pain'
  | 'pain1'
  | 'pain2'
  | 'pain3'
  | 'jump'
  | 'flip'
  | 'salute'
  | 'taunt'
  | 'wave'
  | 'point'
  | 'crouch_stand'
  | 'crouch_walk'
  | 'crouch_attack'
  | 'crouch_pain'
  | 'crouch_death'
  | 'elim_surrender'
  | 'elim_kneel'
  | 'death1'
  | 'death2'
  | 'death3';

export interface IqmClipDef {
  firstFrame: number;
  numFrames: number;
  fps: number;
  loop: boolean;
}

/**
 * Authentic Quake 2 / Digital Paintball 2 198-frame skeletal animation clip table
 * verified against `players/male/tris.iqm` (frames 0..197).
 */
export const IQM_PLAYER_CLIPS: Readonly<Record<IqmPlayerClipName, IqmClipDef>> = Object.freeze({
  stand: Object.freeze({ firstFrame: 0, numFrames: 40, fps: 10, loop: true }),
  run: Object.freeze({ firstFrame: 40, numFrames: 6, fps: 12, loop: true }),
  attack: Object.freeze({ firstFrame: 46, numFrames: 8, fps: 16, loop: true }),
  pain: Object.freeze({ firstFrame: 54, numFrames: 4, fps: 12, loop: false }),
  pain1: Object.freeze({ firstFrame: 54, numFrames: 4, fps: 12, loop: false }),
  pain2: Object.freeze({ firstFrame: 58, numFrames: 4, fps: 12, loop: false }),
  pain3: Object.freeze({ firstFrame: 62, numFrames: 4, fps: 12, loop: false }),
  jump: Object.freeze({ firstFrame: 66, numFrames: 6, fps: 10, loop: false }),
  flip: Object.freeze({ firstFrame: 72, numFrames: 12, fps: 10, loop: false }),
  salute: Object.freeze({ firstFrame: 84, numFrames: 11, fps: 10, loop: false }),
  taunt: Object.freeze({ firstFrame: 95, numFrames: 17, fps: 10, loop: false }),
  wave: Object.freeze({ firstFrame: 112, numFrames: 11, fps: 10, loop: true }),
  point: Object.freeze({ firstFrame: 123, numFrames: 12, fps: 10, loop: false }),
  crouch_stand: Object.freeze({ firstFrame: 135, numFrames: 19, fps: 10, loop: true }),
  crouch_walk: Object.freeze({ firstFrame: 154, numFrames: 6, fps: 10, loop: true }),
  crouch_attack: Object.freeze({ firstFrame: 160, numFrames: 9, fps: 16, loop: true }),
  crouch_pain: Object.freeze({ firstFrame: 169, numFrames: 4, fps: 12, loop: false }),
  crouch_death: Object.freeze({ firstFrame: 173, numFrames: 5, fps: 10, loop: false }),
  // Continuous raised-hand "I'M HIT!" surrender wave loop (left hand raised well above head)
  elim_surrender: Object.freeze({ firstFrame: 114, numFrames: 7, fps: 8, loop: true }),
  // Kneeling/crouched elimination surrender base pose (paired with arm-raise overlay in rig)
  elim_kneel: Object.freeze({ firstFrame: 135, numFrames: 19, fps: 6, loop: true }),
  death1: Object.freeze({ firstFrame: 178, numFrames: 6, fps: 10, loop: false }),
  death2: Object.freeze({ firstFrame: 184, numFrames: 6, fps: 10, loop: false }),
  death3: Object.freeze({ firstFrame: 190, numFrames: 8, fps: 10, loop: false }),
});

export interface IqmHeader {
  magic: string;
  version: number;
  filesize: number;
  flags: number;
  numText: number;
  ofsText: number;
  numMeshes: number;
  ofsMeshes: number;
  numVertexArrays: number;
  numVertexes: number;
  ofsVertexArrays: number;
  numTriangles: number;
  ofsTriangles: number;
  ofsAdjacency: number;
  numJoints: number;
  ofsJoints: number;
  numPoses: number;
  ofsPoses: number;
  numAnims: number;
  ofsAnims: number;
  numFrames: number;
  numFrameChannels: number;
  ofsFrames: number;
  ofsBounds: number;
  numComment: number;
  ofsComment: number;
  numExtensions: number;
  ofsExtensions: number;
}

export interface IqmMesh {
  name: string;
  material: string;
  part: IqmKitPart;
  firstVertex: number;
  numVertexes: number;
  firstTriangle: number;
  numTriangles: number;
}

export interface IqmVertexArrayDesc {
  type: number;
  flags: number;
  format: number;
  size: number;
  offset: number;
}

export interface IqmJoint {
  index: number;
  name: string;
  parent: number;
  /** Local bind translation in output (Three.js or raw Q2) space. */
  translate: [number, number, number];
  /** Local bind unit quaternion `[x, y, z, w]` in output space. */
  rotate: [number, number, number, number];
  /** Local bind scale `[sx, sy, sz]`. */
  scale: [number, number, number];
}

export interface IqmPose {
  parent: number;
  channelMask: number;
  channelOffset: Float32Array;
  channelScale: Float32Array;
}

export interface IqmAnim {
  name: string;
  firstFrame: number;
  numFrames: number;
  framerate: number;
  flags: number;
  loop: boolean;
}

export interface IqmBounds {
  bbmin: [number, number, number];
  bbmax: [number, number, number];
  xyradius: number;
  radius: number;
}

export interface IqmNamedJointIndices {
  root: number;
  pelvis: number;
  spine: number;
  spine1: number;
  neck: number;
  head: number;
  lClavicle: number;
  lUpperArm: number;
  lForearm: number;
  lHand: number;
  rClavicle: number;
  rUpperArm: number;
  rForearm: number;
  rHand: number;
  lThigh: number;
  lCalf: number;
  lFoot: number;
  rThigh: number;
  rCalf: number;
  rFoot: number;
}

export interface ParsedIqmModel {
  header: IqmHeader;
  meshes: IqmMesh[];
  vertexArrays: IqmVertexArrayDesc[];
  numVertexes: number;
  numTriangles: number;
  /** Bind-pose vertex positions (`numVertexes * 3`) in Three.js Y-up meters (or raw Q2 if disabled). */
  positions: Float32Array;
  /** Bind-pose vertex normals (`numVertexes * 3`). */
  normals: Float32Array;
  /** Vertex UVs (`numVertexes * 2`), `flipY` oriented by default (`v = 1 - rawV`). */
  uvs: Float32Array;
  /** Optional vertex tangents (`numVertexes * 4`). */
  tangents: Float32Array | null;
  /** Optional RGBA vertex colors (`numVertexes * 4`, normalized `0..1`). */
  colors: Float32Array | null;
  /** Skin bone indices (`numVertexes * 4`, `Uint16Array` for WebGPU `uvec4` compatibility). */
  blendIndexes: Uint16Array;
  /** Normalized skin weights (`numVertexes * 4`, summing to 1.0 per vertex). */
  blendWeights: Float32Array;
  /** Triangle vertex indices (`numTriangles * 3`), CCW outward in Three.js space. */
  indices: Uint16Array | Uint32Array;
  joints: IqmJoint[];
  poses: IqmPose[];
  anims: IqmAnim[];
  bounds: IqmBounds[];
  numFrames: number;
  /**
   * Pre-decoded local SRT channels across all frames in output space:
   * layout `((frame * numPoses) + joint) * 10` = `[tx, ty, tz, qx, qy, qz, qw, sx, sy, sz]`.
   * Enables strictly zero-allocation, zero-bitmask runtime pose evaluation at 180Hz!
   */
  framePoses: Float32Array;
  /** Precomputed column-major 4x4 bind-pose model matrices (`numJoints * 16`). */
  bindWorldMatrices: Float32Array;
  /** Precomputed column-major 4x4 inverse bind-pose matrices (`numJoints * 16`). */
  inverseBindMatrices: Float32Array;
  /** Output-space bind-pose bounding box min `[x, y, z]`. */
  boundsMin: [number, number, number];
  /** Output-space bind-pose bounding box max `[x, y, z]`. */
  boundsMax: [number, number, number];
  /** Scale applied from raw IQM/Q2 units to meters. */
  appliedScale: number;
  /** Vertical ground offset applied so feet sit at `y = 0`. */
  groundOffsetY: number;
  /** Estimated visor/eye height in output meters (`~1.61m` for `tris.iqm`). */
  eyeHeightMeters: number;
  /** Resolved well-known biped joint indices (`-1` if absent). */
  jointIndices: IqmNamedJointIndices;
}

export interface ParseIqmOptions {
  /** Convert Q2 Z-up (`+X` forward, `+Y` left, `+Z` up) to Three.js Y-up (`+X` right, `+Y` up, `-Z` forward) & swap CW->CCW. Default `true`. */
  convertToThreeSpace?: boolean;
  /** Explicit scale from IQM units to meters. When omitted, humanoid spans (`32..80` Q2 units) normalize to `targetHeightMeters` (`1.75m`); others use `IQM_Q2_TO_M`. */
  scale?: number;
  /** Target standing height in meters when auto-normalizing humanoid models (default `1.75`). */
  targetHeightMeters?: number;
  /** Shift vertical origin so lowest bind-pose foot vertex rests cleanly at `y = 0` (default `true`). */
  groundFeet?: boolean;
  /** Flip UV V coordinate (`1 - v`) to match Three.js `flipY = true` textures & baked atlas (default `true`). */
  flipUvY?: boolean;
}

export interface ClipFrameSample {
  frameA: number;
  frameB: number;
  alpha: number;
}

export interface IqmPoseBoneOverlay {
  /** Additive upper-body look pitch in radians (positive = look up). */
  aimPitchRad?: number;
  /** Additive upper-body counter-twist yaw in radians. */
  spineYawRad?: number;
  /** Lower-body turn into a strafe. The marker retains the player's aim. */
  travelYawRad?: number;
  /** Additive shot recoil kick (`0..1`). */
  recoilKick?: number;
  /** Elimination surrender raise (`0..1`) lifting arms/marker in "HIT! GUN UP!" posture. */
  surrenderBlend?: number;
  /** Backward-compatible alias for `surrenderBlend`. */
  surrenderWeight?: number;
  /** Kneel surrender flag (`0..1`) combining crouch knees with raised surrender hands. */
  kneelBlend?: number;
  /** Extra lateral roll tilt (for strafe/slide lean). */
  pelvisRollRad?: number;
}

export interface UnskinHitResult {
  boneIndex: number;
  hitZone: IqmHitZone;
  snapped: boolean;
}

export interface IqmSkeletonInstance {
  bones: THREE.Bone[];
  skeleton: THREE.Skeleton;
  rootBone: THREE.Bone;
  rightHandBone: THREE.Bone | null;
  leftHandBone: THREE.Bone | null;
  spineBone: THREE.Bone | null;
  headBone: THREE.Bone | null;
}

export interface LoadedPlayerIqm {
  url: string;
  model: ParsedIqmModel;
  geometry: THREE.BufferGeometry;
}

// ============================================================================
// INTERNAL MATH & BINARY DECODING HELPERS (ZERO RUNTIME ALLOCATIONS!)
// ============================================================================

const FORMAT_BYTE_SIZE = [1, 1, 2, 2, 4, 4, 2, 4, 8];

function readNullTerminated(bytes: Uint8Array, offset: number, limit: number): string {
  const end = Math.min(bytes.byteLength, offset + limit);
  let out = '';
  for (let i = offset; i < end; i++) {
    const c = bytes[i];
    if (c === 0) break;
    out += String.fromCharCode(c);
  }
  return out;
}

function decodeHalfFloat(bits: number): number {
  const sign = (bits & 0x8000) ? -1 : 1;
  const exp = (bits >> 10) & 0x1f;
  const mant = bits & 0x03ff;
  if (exp === 0) {
    return mant === 0 ? sign * 0 : sign * Math.pow(2, -14) * (mant / 1024);
  }
  if (exp === 31) {
    return mant === 0 ? sign * Infinity : NaN;
  }
  return sign * Math.pow(2, exp - 15) * (1 + mant / 1024);
}

function readTypedScalar(dv: DataView, byteOffset: number, format: number): number {
  switch (format) {
    case IQM_FMT_FLOAT:
      return dv.getFloat32(byteOffset, true);
    case IQM_FMT_UBYTE:
      return dv.getUint8(byteOffset);
    case IQM_FMT_BYTE:
      return dv.getInt8(byteOffset);
    case IQM_FMT_USHORT:
      return dv.getUint16(byteOffset, true);
    case IQM_FMT_SHORT:
      return dv.getInt16(byteOffset, true);
    case IQM_FMT_UINT:
      return dv.getUint32(byteOffset, true);
    case IQM_FMT_INT:
      return dv.getInt32(byteOffset, true);
    case IQM_FMT_HALF:
      return decodeHalfFloat(dv.getUint16(byteOffset, true));
    case IQM_FMT_DOUBLE:
      return dv.getFloat64(byteOffset, true);
    default:
      throw new Error(`Unsupported IQM vertex array format: ${format}`);
  }
}

export function classifyIqmMaterialPart(materialName: string, meshName = ''): IqmKitPart {
  const key = `${materialName} ${meshName}`.toLowerCase();
  if (key.includes('lens') || key.includes('visor') || key.includes('goggle')) return 'lens';
  if (key.includes('mask') || key.includes('helmet')) return 'mask';
  if (key.includes('face') || key.includes('head') || key.includes('skin')) return 'face';
  if (key.includes('glove') || key.includes('hand')) return 'gloves';
  if (key.includes('shoe') || key.includes('boot') || key.includes('cleat') || key.includes('foot')) return 'shoes';
  if (key.includes('pant') || key.includes('leg') || key.includes('trouser')) return 'pants';
  return 'jersey';
}

/**
 * Writes a column-major 4x4 TRS matrix `T * R * S` into `out[offset..offset+15]`.
 */
function writeTrsMatrix4(
  tx: number,
  ty: number,
  tz: number,
  qx: number,
  qy: number,
  qz: number,
  qw: number,
  sx: number,
  sy: number,
  sz: number,
  out: Float32Array,
  offset: number,
): void {
  const x2 = qx + qx;
  const y2 = qy + qy;
  const z2 = qz + qz;
  const xx = qx * x2;
  const xy = qx * y2;
  const xz = qx * z2;
  const yy = qy * y2;
  const yz = qy * z2;
  const zz = qz * z2;
  const wx = qw * x2;
  const wy = qw * y2;
  const wz = qw * z2;

  out[offset] = (1 - (yy + zz)) * sx;
  out[offset + 1] = (xy + wz) * sx;
  out[offset + 2] = (xz - wy) * sx;
  out[offset + 3] = 0;

  out[offset + 4] = (xy - wz) * sy;
  out[offset + 5] = (1 - (xx + zz)) * sy;
  out[offset + 6] = (yz + wx) * sy;
  out[offset + 7] = 0;

  out[offset + 8] = (xz + wy) * sz;
  out[offset + 9] = (yz - wx) * sz;
  out[offset + 10] = (1 - (xx + yy)) * sz;
  out[offset + 11] = 0;

  out[offset + 12] = tx;
  out[offset + 13] = ty;
  out[offset + 14] = tz;
  out[offset + 15] = 1;
}

/**
 * Column-major 4x4 matrix multiply `out[oOff] = a[aOff] * b[bOff]`.
 * Safe when `out === a` or `out === b` as long as destination slice does not alias inputs.
 */
function multiplyMat4Slices(
  a: Float32Array,
  aOff: number,
  b: Float32Array,
  bOff: number,
  out: Float32Array,
  oOff: number,
): void {
  const a00 = a[aOff], a10 = a[aOff + 1], a20 = a[aOff + 2], a30 = a[aOff + 3];
  const a01 = a[aOff + 4], a11 = a[aOff + 5], a21 = a[aOff + 6], a31 = a[aOff + 7];
  const a02 = a[aOff + 8], a12 = a[aOff + 9], a22 = a[aOff + 10], a32 = a[aOff + 11];
  const a03 = a[aOff + 12], a13 = a[aOff + 13], a23 = a[aOff + 14], a33 = a[aOff + 15];

  const b00 = b[bOff], b10 = b[bOff + 1], b20 = b[bOff + 2], b30 = b[bOff + 3];
  const b01 = b[bOff + 4], b11 = b[bOff + 5], b21 = b[bOff + 6], b31 = b[bOff + 7];
  const b02 = b[bOff + 8], b12 = b[bOff + 9], b22 = b[bOff + 10], b32 = b[bOff + 11];
  const b03 = b[bOff + 12], b13 = b[bOff + 13], b23 = b[bOff + 14], b33 = b[bOff + 15];

  out[oOff] = a00 * b00 + a01 * b10 + a02 * b20 + a03 * b30;
  out[oOff + 1] = a10 * b00 + a11 * b10 + a12 * b20 + a13 * b30;
  out[oOff + 2] = a20 * b00 + a21 * b10 + a22 * b20 + a23 * b30;
  out[oOff + 3] = a30 * b00 + a31 * b10 + a32 * b20 + a33 * b30;

  out[oOff + 4] = a00 * b01 + a01 * b11 + a02 * b21 + a03 * b31;
  out[oOff + 5] = a10 * b01 + a11 * b11 + a12 * b21 + a13 * b31;
  out[oOff + 6] = a20 * b01 + a21 * b11 + a22 * b21 + a23 * b31;
  out[oOff + 7] = a30 * b01 + a31 * b11 + a32 * b21 + a33 * b31;

  out[oOff + 8] = a00 * b02 + a01 * b12 + a02 * b22 + a03 * b32;
  out[oOff + 9] = a10 * b02 + a11 * b12 + a12 * b22 + a13 * b32;
  out[oOff + 10] = a20 * b02 + a21 * b12 + a22 * b22 + a23 * b32;
  out[oOff + 11] = a30 * b02 + a31 * b12 + a32 * b22 + a33 * b32;

  out[oOff + 12] = a00 * b03 + a01 * b13 + a02 * b23 + a03 * b33;
  out[oOff + 13] = a10 * b03 + a11 * b13 + a12 * b23 + a13 * b33;
  out[oOff + 14] = a20 * b03 + a21 * b13 + a22 * b23 + a23 * b33;
  out[oOff + 15] = a30 * b03 + a31 * b13 + a32 * b23 + a33 * b33;
}

const INV_TMP_MAT = new THREE.Matrix4();

function invertMat4Slice(src: Float32Array, sOff: number, dst: Float32Array, dOff: number): void {
  INV_TMP_MAT.fromArray(src, sOff).invert();
  INV_TMP_MAT.toArray(dst, dOff);
}

function resolveJointIndices(joints: IqmJoint[]): IqmNamedJointIndices {
  const find = (patterns: string[]): number => {
    for (let p = 0; p < patterns.length; p++) {
      const pat = patterns[p];
      for (let i = 0; i < joints.length; i++) {
        const lower = joints[i].name.trim().toLowerCase();
        if (lower === pat) return i;
      }
    }
    for (let p = 0; p < patterns.length; p++) {
      const pat = patterns[p];
      for (let i = 0; i < joints.length; i++) {
        const lower = joints[i].name.trim().toLowerCase();
        if (lower.includes(pat)) return i;
      }
    }
    return -1;
  };

  return {
    root: joints.length > 0 ? 0 : -1,
    pelvis: find(['bip01 pelvis', 'pelvis']),
    spine: find(['bip01 spine', 'spine']),
    spine1: find(['bip01 spine1', 'spine1', 'chest']),
    neck: find(['bip01 neck', 'neck']),
    head: find(['bip01 head', 'head']),
    lClavicle: find(['bip01 l clavicle', 'l clavicle', 'left_clavicle']),
    lUpperArm: find(['bip01 l upperarm', 'l upperarm', 'left_upperarm']),
    lForearm: find(['bip01 l forearm', 'l forearm', 'left_forearm']),
    lHand: find(['bip01 l hand', 'l hand', 'left_hand']),
    rClavicle: find(['bip01 r clavicle', 'r clavicle', 'right_clavicle']),
    rUpperArm: find(['bip01 r upperarm', 'r upperarm', 'right_upperarm']),
    rForearm: find(['bip01 r forearm', 'r forearm', 'right_forearm']),
    rHand: find(['bip01 r hand', 'r hand', 'right_hand']),
    lThigh: find(['bip01 l thigh', 'l thigh']),
    lCalf: find(['bip01 l calf', 'l calf']),
    lFoot: find(['bip01 l foot', 'l foot']),
    rThigh: find(['bip01 r thigh', 'r thigh']),
    rCalf: find(['bip01 r calf', 'r calf']),
    rFoot: find(['bip01 r foot', 'r foot']),
  };
}

// ============================================================================
// PURE CLEAN-ROOM IQM v2 PARSER (ZERO DOM/WEBGPU DEPENDENCY!)
// ============================================================================

/**
 * Clean-room Inter-Quake Model v2 (`.iqm`) binary parser.
 * Parses header, text table, meshes, vertex arrays, triangles, joints, poses, anims,
 * frame channels (`uint16` quantized SRT), and bounds.
 *
 * Converts Q2 Z-up (`+X` forward, `+Y` left, `+Z` up) into Three.js Y-up meters
 * (`+X` right, `+Y` up, `-Z` forward, CCW outward winding, feet grounded at `y = 0`)
 * via exact proper orthogonal similarity conjugation (`det = +1`) so every bone keeps
 * pure unit scale and skinning is mathematically invariant.
 */
export function parseIqm(bytes: Uint8Array, options: ParseIqmOptions = {}): ParsedIqmModel {
  if (bytes.byteLength < IQM_HEADER_SIZE) {
    throw new Error(`Invalid IQM buffer: too short (${bytes.byteLength} bytes, need >= ${IQM_HEADER_SIZE})`);
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // Verify exact 16-byte magic `"INTERQUAKEMODEL\0"`
  const magic = readNullTerminated(bytes, 0, 16);
  if (magic !== IQM_MAGIC || bytes[15] !== 0) {
    throw new Error(`Invalid IQM magic "${magic}" (expected "${IQM_MAGIC}\\0")`);
  }

  const version = dv.getUint32(16, true);
  if (version !== IQM_VERSION) {
    throw new Error(`Unsupported IQM version ${version} (expected ${IQM_VERSION})`);
  }

  const filesize = dv.getUint32(20, true);
  if (filesize < IQM_HEADER_SIZE || filesize > bytes.byteLength) {
    throw new Error(`Invalid IQM filesize ${filesize} for buffer of ${bytes.byteLength} bytes`);
  }

  const header: IqmHeader = {
    magic,
    version,
    filesize,
    flags: dv.getUint32(24, true),
    numText: dv.getUint32(28, true),
    ofsText: dv.getUint32(32, true),
    numMeshes: dv.getUint32(36, true),
    ofsMeshes: dv.getUint32(40, true),
    numVertexArrays: dv.getUint32(44, true),
    numVertexes: dv.getUint32(48, true),
    ofsVertexArrays: dv.getUint32(52, true),
    numTriangles: dv.getUint32(56, true),
    ofsTriangles: dv.getUint32(60, true),
    ofsAdjacency: dv.getUint32(64, true),
    numJoints: dv.getUint32(68, true),
    ofsJoints: dv.getUint32(72, true),
    numPoses: dv.getUint32(76, true),
    ofsPoses: dv.getUint32(80, true),
    numAnims: dv.getUint32(84, true),
    ofsAnims: dv.getUint32(88, true),
    numFrames: dv.getUint32(92, true),
    numFrameChannels: dv.getUint32(96, true),
    ofsFrames: dv.getUint32(100, true),
    ofsBounds: dv.getUint32(104, true),
    numComment: dv.getUint32(108, true),
    ofsComment: dv.getUint32(112, true),
    numExtensions: dv.getUint32(116, true),
    ofsExtensions: dv.getUint32(120, true),
  };

  const checkRange = (label: string, ofs: number, count: number, stride: number) => {
    if (count === 0) return;
    if (ofs > filesize || ofs + count * stride > filesize) {
      throw new Error(`IQM ${label} out of range (ofs=${ofs}, count=${count}, stride=${stride}, filesize=${filesize})`);
    }
  };

  checkRange('text', header.ofsText, header.numText, 1);
  checkRange('meshes', header.ofsMeshes, header.numMeshes, 24);
  checkRange('vertexarrays', header.ofsVertexArrays, header.numVertexArrays, 20);
  checkRange('triangles', header.ofsTriangles, header.numTriangles, 12);
  checkRange('joints', header.ofsJoints, header.numJoints, 48);
  checkRange('poses', header.ofsPoses, header.numPoses, 88);
  checkRange('anims', header.ofsAnims, header.numAnims, 20);
  checkRange('frames', header.ofsFrames, header.numFrames * header.numFrameChannels, 2);
  if (header.ofsBounds > 0) {
    checkRange('bounds', header.ofsBounds, header.numFrames, 32);
  }

  const getText = (idx: number): string => {
    if (header.numText === 0 || idx >= header.numText) return '';
    return readNullTerminated(bytes, header.ofsText + idx, header.numText - idx);
  };

  const convertThree = options.convertToThreeSpace ?? true;
  const groundFeet = options.groundFeet ?? true;
  const flipUvY = options.flipUvY ?? true;

  // 1. Parse sub-meshes
  const meshes: IqmMesh[] = [];
  for (let i = 0; i < header.numMeshes; i++) {
    const o = header.ofsMeshes + i * 24;
    const name = getText(dv.getUint32(o, true));
    const material = getText(dv.getUint32(o + 4, true));
    const firstVertex = dv.getUint32(o + 8, true);
    const numVertexes = dv.getUint32(o + 12, true);
    const firstTriangle = dv.getUint32(o + 16, true);
    const numTriangles = dv.getUint32(o + 20, true);
    if (firstVertex + numVertexes > header.numVertexes) {
      throw new Error(`IQM mesh "${name}" vertex slice out of bounds`);
    }
    if (firstTriangle + numTriangles > header.numTriangles) {
      throw new Error(`IQM mesh "${name}" triangle slice out of bounds`);
    }
    meshes.push({
      name,
      material,
      part: classifyIqmMaterialPart(material, name),
      firstVertex,
      numVertexes,
      firstTriangle,
      numTriangles,
    });
  }

  // 2. Parse vertex array descriptors
  const vertexArrays: IqmVertexArrayDesc[] = [];
  let posDesc: IqmVertexArrayDesc | null = null;
  let uvDesc: IqmVertexArrayDesc | null = null;
  let normDesc: IqmVertexArrayDesc | null = null;
  let tanDesc: IqmVertexArrayDesc | null = null;
  let bIdxDesc: IqmVertexArrayDesc | null = null;
  let bWgtDesc: IqmVertexArrayDesc | null = null;
  let colDesc: IqmVertexArrayDesc | null = null;

  for (let i = 0; i < header.numVertexArrays; i++) {
    const o = header.ofsVertexArrays + i * 20;
    const desc: IqmVertexArrayDesc = {
      type: dv.getUint32(o, true),
      flags: dv.getUint32(o + 4, true),
      format: dv.getUint32(o + 8, true),
      size: dv.getUint32(o + 12, true),
      offset: dv.getUint32(o + 16, true),
    };
    const elemSize = FORMAT_BYTE_SIZE[desc.format];
    if (!elemSize) {
      throw new Error(`Unknown IQM vertex array format ${desc.format}`);
    }
    checkRange(`vertexarray[${i}]`, desc.offset, header.numVertexes * desc.size, elemSize);
    vertexArrays.push(desc);

    if (desc.type === IQM_VA_POSITION) posDesc = desc;
    else if (desc.type === IQM_VA_TEXCOORD) uvDesc = desc;
    else if (desc.type === IQM_VA_NORMAL) normDesc = desc;
    else if (desc.type === IQM_VA_TANGENT) tanDesc = desc;
    else if (desc.type === IQM_VA_BLENDINDEXES) bIdxDesc = desc;
    else if (desc.type === IQM_VA_BLENDWEIGHTS) bWgtDesc = desc;
    else if (desc.type === IQM_VA_COLOR) colDesc = desc;
  }

  if (!posDesc || posDesc.size < 3) {
    throw new Error('IQM file is missing a valid POSITION vertex array');
  }

  const numVerts = header.numVertexes;
  const rawPositions = new Float32Array(numVerts * 3);
  let rawMinZ = Infinity;
  let rawMaxZ = -Infinity;
  {
    const elemSize = FORMAT_BYTE_SIZE[posDesc.format];
    const stride = posDesc.size * elemSize;
    for (let v = 0; v < numVerts; v++) {
      const base = posDesc.offset + v * stride;
      const x = readTypedScalar(dv, base, posDesc.format);
      const y = readTypedScalar(dv, base + elemSize, posDesc.format);
      const z = readTypedScalar(dv, base + elemSize * 2, posDesc.format);
      rawPositions[v * 3] = x;
      rawPositions[v * 3 + 1] = y;
      rawPositions[v * 3 + 2] = z;
      if (z < rawMinZ) rawMinZ = z;
      if (z > rawMaxZ) rawMaxZ = z;
    }
  }

  const rawHeight = Number.isFinite(rawMinZ) ? Math.max(1e-4, rawMaxZ - rawMinZ) : 1;
  let appliedScale: number;
  if (options.scale !== undefined) {
    appliedScale = options.scale;
  } else if (options.targetHeightMeters !== undefined && options.targetHeightMeters > 0) {
    appliedScale = options.targetHeightMeters / rawHeight;
  } else if (convertThree && rawHeight >= 32 && rawHeight <= 80) {
    // Normalize Q2/DP2 humanoid player height (53.06 Q2 units) to authentic 1.75m stature (~1.61m eye height)
    appliedScale = IQM_DEFAULT_PLAYER_HEIGHT_M / rawHeight;
  } else {
    appliedScale = convertThree ? IQM_Q2_TO_M : 1.0;
  }

  const groundOffsetY = convertThree && groundFeet && Number.isFinite(rawMinZ) ? -rawMinZ * appliedScale : 0;

  // Transform vertex positions into output space
  const positions = new Float32Array(numVerts * 3);
  const boundsMin: [number, number, number] = [Infinity, Infinity, Infinity];
  const boundsMax: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let v = 0; v < numVerts; v++) {
    const p3 = v * 3;
    const rx = rawPositions[p3];
    const ry = rawPositions[p3 + 1];
    const rz = rawPositions[p3 + 2];
    let tx: number;
    let ty: number;
    let tz: number;
    if (convertThree) {
      // Exact right-handed rotation (det = +1): Q2 +X forward -> -Z, +Y left -> -X, +Z up -> +Y
      tx = -ry * appliedScale;
      ty = rz * appliedScale + groundOffsetY;
      tz = -rx * appliedScale;
    } else {
      tx = rx * appliedScale;
      ty = ry * appliedScale;
      tz = rz * appliedScale;
    }
    positions[p3] = tx;
    positions[p3 + 1] = ty;
    positions[p3 + 2] = tz;
    if (tx < boundsMin[0]) boundsMin[0] = tx;
    if (ty < boundsMin[1]) boundsMin[1] = ty;
    if (tz < boundsMin[2]) boundsMin[2] = tz;
    if (tx > boundsMax[0]) boundsMax[0] = tx;
    if (ty > boundsMax[1]) boundsMax[1] = ty;
    if (tz > boundsMax[2]) boundsMax[2] = tz;
  }

  // Decode UVs
  const uvs = new Float32Array(numVerts * 2);
  if (uvDesc && uvDesc.size >= 2) {
    const elemSize = FORMAT_BYTE_SIZE[uvDesc.format];
    const stride = uvDesc.size * elemSize;
    for (let v = 0; v < numVerts; v++) {
      const base = uvDesc.offset + v * stride;
      const u = readTypedScalar(dv, base, uvDesc.format);
      const vv = readTypedScalar(dv, base + elemSize, uvDesc.format);
      uvs[v * 2] = u;
      uvs[v * 2 + 1] = flipUvY ? 1.0 - vv : vv;
    }
  }

  // Decode normals
  const normals = new Float32Array(numVerts * 3);
  if (normDesc && normDesc.size >= 3) {
    const elemSize = FORMAT_BYTE_SIZE[normDesc.format];
    const stride = normDesc.size * elemSize;
    for (let v = 0; v < numVerts; v++) {
      const base = normDesc.offset + v * stride;
      const nx = readTypedScalar(dv, base, normDesc.format);
      const ny = readTypedScalar(dv, base + elemSize, normDesc.format);
      const nz = readTypedScalar(dv, base + elemSize * 2, normDesc.format);
      let ox = convertThree ? -ny : nx;
      let oy = convertThree ? nz : ny;
      let oz = convertThree ? -nx : nz;
      const len = Math.hypot(ox, oy, oz);
      if (len > 1e-6) {
        const inv = 1 / len;
        ox *= inv;
        oy *= inv;
        oz *= inv;
      } else {
        ox = 0;
        oy = 1;
        oz = 0;
      }
      normals[v * 3] = ox;
      normals[v * 3 + 1] = oy;
      normals[v * 3 + 2] = oz;
    }
  } else {
    for (let v = 0; v < numVerts; v++) {
      normals[v * 3 + 1] = 1;
    }
  }

  // Decode optional tangents
  let tangents: Float32Array | null = null;
  if (tanDesc && tanDesc.size >= 4) {
    tangents = new Float32Array(numVerts * 4);
    const elemSize = FORMAT_BYTE_SIZE[tanDesc.format];
    const stride = tanDesc.size * elemSize;
    for (let v = 0; v < numVerts; v++) {
      const base = tanDesc.offset + v * stride;
      const tx = readTypedScalar(dv, base, tanDesc.format);
      const ty = readTypedScalar(dv, base + elemSize, tanDesc.format);
      const tz = readTypedScalar(dv, base + elemSize * 2, tanDesc.format);
      const tw = readTypedScalar(dv, base + elemSize * 3, tanDesc.format);
      tangents[v * 4] = convertThree ? -ty : tx;
      tangents[v * 4 + 1] = convertThree ? tz : ty;
      tangents[v * 4 + 2] = convertThree ? -tx : tz;
      tangents[v * 4 + 3] = tw;
    }
  }

  // Decode optional vertex colors
  let colors: Float32Array | null = null;
  if (colDesc && colDesc.size >= 3) {
    colors = new Float32Array(numVerts * 4);
    const elemSize = FORMAT_BYTE_SIZE[colDesc.format];
    const stride = colDesc.size * elemSize;
    const normDiv = colDesc.format === IQM_FMT_UBYTE ? 255 : colDesc.format === IQM_FMT_USHORT ? 65535 : 1;
    for (let v = 0; v < numVerts; v++) {
      const base = colDesc.offset + v * stride;
      colors[v * 4] = readTypedScalar(dv, base, colDesc.format) / normDiv;
      colors[v * 4 + 1] = readTypedScalar(dv, base + elemSize, colDesc.format) / normDiv;
      colors[v * 4 + 2] = readTypedScalar(dv, base + elemSize * 2, colDesc.format) / normDiv;
      colors[v * 4 + 3] =
        colDesc.size >= 4 ? readTypedScalar(dv, base + elemSize * 3, colDesc.format) / normDiv : 1.0;
    }
  }

  // Decode skinning blend indexes + normalized blend weights
  const blendIndexes = new Uint16Array(numVerts * 4);
  const blendWeights = new Float32Array(numVerts * 4);
  const maxJointIdx = Math.max(0, header.numJoints - 1);

  if (bIdxDesc && bIdxDesc.size >= 1) {
    const elemSize = FORMAT_BYTE_SIZE[bIdxDesc.format];
    const stride = bIdxDesc.size * elemSize;
    const comps = Math.min(4, bIdxDesc.size);
    for (let v = 0; v < numVerts; v++) {
      const base = bIdxDesc.offset + v * stride;
      for (let c = 0; c < comps; c++) {
        const idx = readTypedScalar(dv, base + c * elemSize, bIdxDesc.format) | 0;
        blendIndexes[v * 4 + c] = idx < 0 ? 0 : idx > maxJointIdx ? maxJointIdx : idx;
      }
    }
  }

  if (bWgtDesc && bWgtDesc.size >= 1) {
    const elemSize = FORMAT_BYTE_SIZE[bWgtDesc.format];
    const stride = bWgtDesc.size * elemSize;
    const comps = Math.min(4, bWgtDesc.size);
    const normDiv =
      bWgtDesc.format === IQM_FMT_UBYTE
        ? 255
        : bWgtDesc.format === IQM_FMT_USHORT
          ? 65535
          : 1;
    for (let v = 0; v < numVerts; v++) {
      const base = bWgtDesc.offset + v * stride;
      let sum = 0;
      for (let c = 0; c < comps; c++) {
        const w = Math.max(0, readTypedScalar(dv, base + c * elemSize, bWgtDesc.format) / normDiv);
        blendWeights[v * 4 + c] = w;
        sum += w;
      }
      if (sum > 1e-6) {
        const inv = 1 / sum;
        blendWeights[v * 4] *= inv;
        blendWeights[v * 4 + 1] *= inv;
        blendWeights[v * 4 + 2] *= inv;
        blendWeights[v * 4 + 3] *= inv;
      } else {
        blendWeights[v * 4] = 1;
      }
    }
  } else {
    for (let v = 0; v < numVerts; v++) {
      blendWeights[v * 4] = 1;
    }
  }

  // 3. Parse triangles (IQM uses CW winding -> swap (i0, i2, i1) for Three.js CCW outward front faces!)
  const numTris = header.numTriangles;
  const indices = numVerts <= 65535 ? new Uint16Array(numTris * 3) : new Uint32Array(numTris * 3);
  for (let t = 0; t < numTris; t++) {
    const o = header.ofsTriangles + t * 12;
    const i0 = dv.getUint32(o, true);
    const i1 = dv.getUint32(o + 4, true);
    const i2 = dv.getUint32(o + 8, true);
    if (i0 >= numVerts || i1 >= numVerts || i2 >= numVerts) {
      throw new Error(`IQM triangle ${t} index out of bounds (${i0}, ${i1}, ${i2} >= ${numVerts})`);
    }
    if (convertThree) {
      indices[t * 3] = i0;
      indices[t * 3 + 1] = i2;
      indices[t * 3 + 2] = i1;
    } else {
      indices[t * 3] = i0;
      indices[t * 3 + 1] = i1;
      indices[t * 3 + 2] = i2;
    }
  }

  // 4. Parse joints + compute Three.js-space bind world & inverse bind matrices
  const joints: IqmJoint[] = [];
  const bindWorldMatrices = new Float32Array(Math.max(1, header.numJoints) * 16);
  const inverseBindMatrices = new Float32Array(Math.max(1, header.numJoints) * 16);
  const localTmp = new Float32Array(16);

  const convertSrt = (
    isRoot: boolean,
    tx: number,
    ty: number,
    tz: number,
    qx: number,
    qy: number,
    qz: number,
    qw: number,
    sx: number,
    sy: number,
    sz: number,
  ): [number, number, number, number, number, number, number, number, number, number] => {
    // Normalize quaternion first
    const qLen = Math.hypot(qx, qy, qz, qw);
    if (qLen > 1e-8) {
      const invQ = 1 / qLen;
      qx *= invQ;
      qy *= invQ;
      qz *= invQ;
      qw *= invQ;
    } else {
      qx = 0;
      qy = 0;
      qz = 0;
      qw = 1;
    }
    if (!convertThree) {
      return [tx * appliedScale, ty * appliedScale, tz * appliedScale, qx, qy, qz, qw, sx, sy, sz];
    }
    // Exact similarity conjugation by proper rotation C_rot (x'=-y, y'=z, z'=-x, det=+1):
    // Translation rotates by C_rot (plus groundOffsetY on root only), quaternion axis rotates by C_rot!
    const otx = -ty * appliedScale;
    const oty = tz * appliedScale + (isRoot ? groundOffsetY : 0);
    const otz = -tx * appliedScale;
    const oqx = -qy;
    const oqy = qz;
    const oqz = -qx;
    const oqw = qw;
    return [otx, oty, otz, oqx, oqy, oqz, oqw, sy, sz, sx];
  };

  for (let j = 0; j < header.numJoints; j++) {
    const o = header.ofsJoints + j * 48;
    const name = getText(dv.getUint32(o, true));
    const parent = dv.getInt32(o + 4, true);
    if (parent >= j || parent < -1) {
      throw new Error(`IQM joint ${j} ("${name}") has invalid parent ${parent}`);
    }
    const rtx = dv.getFloat32(o + 8, true);
    const rty = dv.getFloat32(o + 12, true);
    const rtz = dv.getFloat32(o + 16, true);
    const rqx = dv.getFloat32(o + 20, true);
    const rqy = dv.getFloat32(o + 24, true);
    const rqz = dv.getFloat32(o + 28, true);
    const rqw = dv.getFloat32(o + 32, true);
    const rsx = dv.getFloat32(o + 36, true);
    const rsy = dv.getFloat32(o + 40, true);
    const rsz = dv.getFloat32(o + 44, true);

    const [tx, ty, tz, qx, qy, qz, qw, sx, sy, sz] = convertSrt(
      parent < 0,
      rtx,
      rty,
      rtz,
      rqx,
      rqy,
      rqz,
      rqw,
      rsx,
      rsy,
      rsz,
    );

    joints.push({
      index: j,
      name,
      parent,
      translate: [tx, ty, tz],
      rotate: [qx, qy, qz, qw],
      scale: [sx, sy, sz],
    });

    writeTrsMatrix4(tx, ty, tz, qx, qy, qz, qw, sx, sy, sz, localTmp, 0);
    if (parent >= 0) {
      multiplyMat4Slices(bindWorldMatrices, parent * 16, localTmp, 0, bindWorldMatrices, j * 16);
    } else {
      bindWorldMatrices.set(localTmp, j * 16);
    }
    invertMat4Slice(bindWorldMatrices, j * 16, inverseBindMatrices, j * 16);
  }

  // 5. Parse poses
  const poses: IqmPose[] = [];
  for (let i = 0; i < header.numPoses; i++) {
    const o = header.ofsPoses + i * 88;
    const parent = dv.getInt32(o, true);
    const channelMask = dv.getUint32(o + 4, true);
    const channelOffset = new Float32Array(10);
    const channelScale = new Float32Array(10);
    for (let k = 0; k < 10; k++) {
      channelOffset[k] = dv.getFloat32(o + 8 + k * 4, true);
      channelScale[k] = dv.getFloat32(o + 48 + k * 4, true);
    }
    poses.push({ parent, channelMask, channelOffset, channelScale });
  }

  // 6. Parse anims
  const anims: IqmAnim[] = [];
  for (let i = 0; i < header.numAnims; i++) {
    const o = header.ofsAnims + i * 20;
    const name = getText(dv.getUint32(o, true));
    const firstFrame = dv.getUint32(o + 4, true);
    const numFrames = dv.getUint32(o + 8, true);
    const framerate = dv.getFloat32(o + 12, true);
    const flags = dv.getUint32(o + 16, true);
    anims.push({
      name,
      firstFrame,
      numFrames,
      framerate,
      flags,
      loop: (flags & IQM_ANIM_LOOP) !== 0,
    });
  }

  // 7. Pre-decode all uint16 quantized frame channels into flat output-space SRT buffer!
  const numPoses = poses.length;
  const numFrames = header.numFrames;
  const framePoses = new Float32Array(numFrames * numPoses * 10);
  const rawCh = new Float32Array(10);

  for (let f = 0; f < numFrames; f++) {
    let cursor = header.ofsFrames + f * header.numFrameChannels * 2;
    for (let j = 0; j < numPoses; j++) {
      const p = poses[j];
      const mask = p.channelMask;
      const off = p.channelOffset;
      const sc = p.channelScale;
      for (let k = 0; k < 10; k++) {
        let val = off[k];
        if ((mask & (1 << k)) !== 0) {
          val += dv.getUint16(cursor, true) * sc[k];
          cursor += 2;
        }
        rawCh[k] = val;
      }
      const [tx, ty, tz, qx, qy, qz, qw, sx, sy, sz] = convertSrt(
        p.parent < 0,
        rawCh[0],
        rawCh[1],
        rawCh[2],
        rawCh[3],
        rawCh[4],
        rawCh[5],
        rawCh[6],
        rawCh[7],
        rawCh[8],
        rawCh[9],
      );
      const dst = (f * numPoses + j) * 10;
      framePoses[dst] = tx;
      framePoses[dst + 1] = ty;
      framePoses[dst + 2] = tz;
      framePoses[dst + 3] = qx;
      framePoses[dst + 4] = qy;
      framePoses[dst + 5] = qz;
      framePoses[dst + 6] = qw;
      framePoses[dst + 7] = sx;
      framePoses[dst + 8] = sy;
      framePoses[dst + 9] = sz;
    }
  }

  // 8. Parse optional per-frame bounds
  const bounds: IqmBounds[] = [];
  if (header.ofsBounds > 0 && numFrames > 0) {
    for (let f = 0; f < numFrames; f++) {
      const o = header.ofsBounds + f * 32;
      const bx0 = dv.getFloat32(o, true);
      const by0 = dv.getFloat32(o + 4, true);
      const bz0 = dv.getFloat32(o + 8, true);
      const bx1 = dv.getFloat32(o + 12, true);
      const by1 = dv.getFloat32(o + 16, true);
      const bz1 = dv.getFloat32(o + 20, true);
      const xyradius = dv.getFloat32(o + 24, true) * appliedScale;
      const radius = dv.getFloat32(o + 28, true) * appliedScale;
      if (convertThree) {
        bounds.push({
          bbmin: [-by1 * appliedScale, bz0 * appliedScale + groundOffsetY, -bx1 * appliedScale],
          bbmax: [-by0 * appliedScale, bz1 * appliedScale + groundOffsetY, -bx0 * appliedScale],
          xyradius,
          radius,
        });
      } else {
        bounds.push({
          bbmin: [bx0 * appliedScale, by0 * appliedScale, bz0 * appliedScale],
          bbmax: [bx1 * appliedScale, by1 * appliedScale, bz1 * appliedScale],
          xyradius,
          radius,
        });
      }
    }
  }

  // Estimate eye/visor height from lens sub-mesh (fallback ~91.5% of crown height)
  let eyeHeightMeters = Number.isFinite(boundsMax[1]) ? boundsMax[1] * 0.915 : 1.6;
  const lensMesh = meshes.find((m) => m.part === 'lens' && m.numVertexes > 0);
  if (lensMesh) {
    let minY = Infinity;
    let maxY = -Infinity;
    for (let v = lensMesh.firstVertex; v < lensMesh.firstVertex + lensMesh.numVertexes; v++) {
      const y = positions[v * 3 + 1];
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    if (Number.isFinite(minY)) {
      eyeHeightMeters = (minY + maxY) * 0.5;
    }
  }

  return {
    header,
    meshes,
    vertexArrays,
    numVertexes: numVerts,
    numTriangles: numTris,
    positions,
    normals,
    uvs,
    tangents,
    colors,
    blendIndexes,
    blendWeights,
    indices,
    joints,
    poses,
    anims,
    bounds,
    numFrames,
    framePoses,
    bindWorldMatrices,
    inverseBindMatrices,
    boundsMin: Number.isFinite(boundsMin[0]) ? boundsMin : [0, 0, 0],
    boundsMax: Number.isFinite(boundsMax[0]) ? boundsMax : [0, 0, 0],
    appliedScale,
    groundOffsetY,
    eyeHeightMeters,
    jointIndices: resolveJointIndices(joints),
  };
}

// ============================================================================
// ZERO-ALLOCATION SKELETAL POSE EVALUATORS (180HZ HOT PATH!)
// ============================================================================

const EVAL_LOCAL_MAT = new Float32Array(16);
const OVERLAY_QUAT = new THREE.Quaternion();
const TRAVEL_PARENT = new THREE.Quaternion();
const TRAVEL_COUNTER = new THREE.Quaternion();
const OVERLAY_EULER = new THREE.Euler(0, 0, 0, 'YXZ');

/**
 * Resolves `(frameA, frameB, alpha)` for any Q2/DP2 clip at `timeSec`.
 * Supports both `(clipName, timeSec, totalFrames, out?)` and `(iqm, clipName, timeSec, out?)`.
 * Pass `out` to guarantee zero per-frame allocations!
 */
export function sampleIqmClipFrame(
  clipName: IqmPlayerClipName,
  timeSec: number,
  totalFrames: number,
  out?: ClipFrameSample,
): ClipFrameSample;
export function sampleIqmClipFrame(
  iqm: ParsedIqmModel,
  clipName: IqmPlayerClipName,
  timeSec: number,
  out?: ClipFrameSample,
): ClipFrameSample;
export function sampleIqmClipFrame(
  clipOrModel: IqmPlayerClipName | ParsedIqmModel,
  timeOrClip: number | IqmPlayerClipName,
  totalOrTime: number,
  out: ClipFrameSample = { frameA: 0, frameB: 0, alpha: 0 },
): ClipFrameSample {
  let clipName: IqmPlayerClipName;
  let timeSec: number;
  let totalFrames: number;
  if (typeof clipOrModel === 'string') {
    clipName = clipOrModel;
    timeSec = timeOrClip as number;
    totalFrames = totalOrTime;
  } else {
    clipName = timeOrClip as IqmPlayerClipName;
    timeSec = totalOrTime;
    totalFrames = clipOrModel.numFrames;
  }

  const clip = IQM_PLAYER_CLIPS[clipName] ?? IQM_PLAYER_CLIPS.stand;
  const maxFrame = Math.max(0, totalFrames - 1);
  const first = Math.min(clip.firstFrame, maxFrame);
  const count = Math.max(1, Math.min(clip.numFrames, maxFrame - first + 1));

  if (count <= 1) {
    out.frameA = first;
    out.frameB = first;
    out.alpha = 0;
    return out;
  }

  const rawPos = Math.max(0, timeSec) * clip.fps;
  if (clip.loop) {
    const wrapped = rawPos % count;
    const i0 = Math.floor(wrapped);
    const i1 = (i0 + 1) % count;
    out.frameA = first + i0;
    out.frameB = first + i1;
    out.alpha = wrapped - i0;
  } else {
    const clamped = Math.min(count - 1, rawPos);
    const i0 = Math.floor(clamped);
    const i1 = Math.min(count - 1, i0 + 1);
    out.frameA = first + i0;
    out.frameB = first + i1;
    out.alpha = clamped - i0;
  }
  return out;
}

/**
 * Evaluates frame-blended skeletal world & skinning matrices (`outWorldMats`, `outSkinMats`)
 * between `frameA` and `frameB` at blend `alpha ∈ [0, 1]` with **strictly ZERO allocations**.
 *
 * - `outWorldMats`: `Float32Array` length `>= iqm.joints.length * 16` (column-major 4x4)
 * - `outSkinMats`: optional `Float32Array` length `>= iqm.joints.length * 16` (`world * invBind`)
 */
export function evaluateIqmPose(
  iqm: ParsedIqmModel,
  frameA: number,
  frameB: number,
  alpha: number,
  outWorldMats: Float32Array,
  outSkinMats?: Float32Array,
): void {
  const numJoints = iqm.joints.length;
  if (numJoints === 0) return;

  if (iqm.numFrames === 0 || iqm.poses.length < numJoints) {
    outWorldMats.set(iqm.bindWorldMatrices.subarray(0, numJoints * 16));
    if (outSkinMats) {
      for (let j = 0; j < numJoints; j++) {
        const o = j * 16;
        outSkinMats[o] = 1; outSkinMats[o + 1] = 0; outSkinMats[o + 2] = 0; outSkinMats[o + 3] = 0;
        outSkinMats[o + 4] = 0; outSkinMats[o + 5] = 1; outSkinMats[o + 6] = 0; outSkinMats[o + 7] = 0;
        outSkinMats[o + 8] = 0; outSkinMats[o + 9] = 0; outSkinMats[o + 10] = 1; outSkinMats[o + 11] = 0;
        outSkinMats[o + 12] = 0; outSkinMats[o + 13] = 0; outSkinMats[o + 14] = 0; outSkinMats[o + 15] = 1;
      }
    }
    return;
  }

  const maxF = iqm.numFrames - 1;
  const fA = frameA < 0 ? 0 : frameA > maxF ? maxF : frameA | 0;
  const fB = frameB < 0 ? 0 : frameB > maxF ? maxF : frameB | 0;
  const t = alpha < 0 ? 0 : alpha > 1 ? 1 : alpha;
  const invT = 1 - t;

  const poses = iqm.framePoses;
  const invBind = iqm.inverseBindMatrices;
  const stride = iqm.poses.length * 10;
  const baseA = fA * stride;
  const baseB = fB * stride;

  for (let j = 0; j < numJoints; j++) {
    const j10 = j * 10;
    const oA = baseA + j10;
    const oB = baseB + j10;

    const tx = poses[oA] * invT + poses[oB] * t;
    const ty = poses[oA + 1] * invT + poses[oB + 1] * t;
    const tz = poses[oA + 2] * invT + poses[oB + 2] * t;

    const ax = poses[oA + 3], ay = poses[oA + 4], az = poses[oA + 5], aw = poses[oA + 6];
    let bx = poses[oB + 3], by = poses[oB + 4], bz = poses[oB + 5], bw = poses[oB + 6];
    if (ax * bx + ay * by + az * bz + aw * bw < 0) {
      bx = -bx; by = -by; bz = -bz; bw = -bw;
    }
    let qx = ax * invT + bx * t;
    let qy = ay * invT + by * t;
    let qz = az * invT + bz * t;
    let qw = aw * invT + bw * t;
    const qLen = Math.hypot(qx, qy, qz, qw);
    if (qLen > 1e-8) {
      const iq = 1 / qLen;
      qx *= iq; qy *= iq; qz *= iq; qw *= iq;
    } else {
      qx = 0; qy = 0; qz = 0; qw = 1;
    }

    const sx = poses[oA + 7] * invT + poses[oB + 7] * t;
    const sy = poses[oA + 8] * invT + poses[oB + 8] * t;
    const sz = poses[oA + 9] * invT + poses[oB + 9] * t;

    writeTrsMatrix4(tx, ty, tz, qx, qy, qz, qw, sx, sy, sz, EVAL_LOCAL_MAT, 0);

    const parent = iqm.joints[j].parent;
    const j16 = j * 16;
    if (parent >= 0) {
      multiplyMat4Slices(outWorldMats, parent * 16, EVAL_LOCAL_MAT, 0, outWorldMats, j16);
    } else {
      outWorldMats.set(EVAL_LOCAL_MAT, j16);
    }

    if (outSkinMats) {
      multiplyMat4Slices(outWorldMats, j16, invBind, j16, outSkinMats, j16);
    }
  }
}

/**
 * Updates a Three.js `THREE.Bone[]` array directly from two crossfaded IQM clip samples
 * (`clipA` blended by `1 - crossfade` with `clipB` blended by `crossfade`) + optional additive
 * aim pitch, recoil kick, and elimination surrender overlays. **Strictly ZERO per-frame allocations!**
 */
export function applyIqmBlendedPoseToBones(
  iqm: ParsedIqmModel,
  sampleA: ClipFrameSample,
  sampleB: ClipFrameSample | null,
  crossfade: number,
  bones: THREE.Bone[],
  overlay?: IqmPoseBoneOverlay,
): void {
  const numJoints = Math.min(iqm.joints.length, bones.length);
  if (numJoints === 0 || iqm.numFrames === 0 || iqm.poses.length < numJoints) return;

  const maxF = iqm.numFrames - 1;
  const fA0 = Math.max(0, Math.min(maxF, sampleA.frameA | 0));
  const fA1 = Math.max(0, Math.min(maxF, sampleA.frameB | 0));
  const tA = sampleA.alpha < 0 ? 0 : sampleA.alpha > 1 ? 1 : sampleA.alpha;
  const invTA = 1 - tA;

  const useB = sampleB !== null && crossfade > 0.001;
  const cf = useB ? (crossfade > 1 ? 1 : crossfade) : 0;
  const invCf = 1 - cf;
  const fB0 = useB ? Math.max(0, Math.min(maxF, sampleB!.frameA | 0)) : fA0;
  const fB1 = useB ? Math.max(0, Math.min(maxF, sampleB!.frameB | 0)) : fA1;
  const tB = useB ? (sampleB!.alpha < 0 ? 0 : sampleB!.alpha > 1 ? 1 : sampleB!.alpha) : 0;
  const invTB = 1 - tB;

  const poses = iqm.framePoses;
  const stride = iqm.poses.length * 10;
  const bA0 = fA0 * stride;
  const bA1 = fA1 * stride;
  const bB0 = fB0 * stride;
  const bB1 = fB1 * stride;

  const ji = iqm.jointIndices;
  const aimPitch = overlay?.aimPitchRad ?? 0;
  const spineYaw = overlay?.spineYawRad ?? 0;
  const recoilKick = overlay?.recoilKick ?? 0;
  const surrender = overlay?.surrenderBlend ?? overlay?.surrenderWeight ?? 0;
  const kneel = overlay?.kneelBlend ?? 0;
  const pelvisRoll = overlay?.pelvisRollRad ?? 0;

  // For 'kneel' elimination surrender, layer the authentic artist-authored raised-hand wave
  // (`elim_surrender` frame 115) onto the left arm while legs/pelvis kneel cleanly!
  const surFrameIdx = Math.min(maxF, IQM_PLAYER_CLIPS.elim_surrender.firstFrame + 1);
  const surBase = surFrameIdx * stride;

  for (let j = 0; j < numJoints; j++) {
    const j10 = j * 10;
    const oA0 = bA0 + j10;
    const oA1 = bA1 + j10;

    let tx = poses[oA0] * invTA + poses[oA1] * tA;
    let ty = poses[oA0 + 1] * invTA + poses[oA1 + 1] * tA;
    let tz = poses[oA0 + 2] * invTA + poses[oA1 + 2] * tA;

    const a0x = poses[oA0 + 3], a0y = poses[oA0 + 4], a0z = poses[oA0 + 5], a0w = poses[oA0 + 6];
    let a1x = poses[oA1 + 3], a1y = poses[oA1 + 4], a1z = poses[oA1 + 5], a1w = poses[oA1 + 6];
    if (a0x * a1x + a0y * a1y + a0z * a1z + a0w * a1w < 0) {
      a1x = -a1x; a1y = -a1y; a1z = -a1z; a1w = -a1w;
    }
    let qx = a0x * invTA + a1x * tA;
    let qy = a0y * invTA + a1y * tA;
    let qz = a0z * invTA + a1z * tA;
    let qw = a0w * invTA + a1w * tA;
    let qLen = Math.hypot(qx, qy, qz, qw);
    if (qLen > 1e-8) {
      const iq = 1 / qLen;
      qx *= iq; qy *= iq; qz *= iq; qw *= iq;
    } else {
      qx = 0; qy = 0; qz = 0; qw = 1;
    }

    let sx = poses[oA0 + 7] * invTA + poses[oA1 + 7] * tA;
    let sy = poses[oA0 + 8] * invTA + poses[oA1 + 8] * tA;
    let sz = poses[oA0 + 9] * invTA + poses[oA1 + 9] * tA;

    if (useB) {
      const oB0 = bB0 + j10;
      const oB1 = bB1 + j10;
      const btx = poses[oB0] * invTB + poses[oB1] * tB;
      const bty = poses[oB0 + 1] * invTB + poses[oB1 + 1] * tB;
      const btz = poses[oB0 + 2] * invTB + poses[oB1 + 2] * tB;

      const c0x = poses[oB0 + 3], c0y = poses[oB0 + 4], c0z = poses[oB0 + 5], c0w = poses[oB0 + 6];
      let c1x = poses[oB1 + 3], c1y = poses[oB1 + 4], c1z = poses[oB1 + 5], c1w = poses[oB1 + 6];
      if (c0x * c1x + c0y * c1y + c0z * c1z + c0w * c1w < 0) {
        c1x = -c1x; c1y = -c1y; c1z = -c1z; c1w = -c1w;
      }
      let bqx = c0x * invTB + c1x * tB;
      let bqy = c0y * invTB + c1y * tB;
      let bqz = c0z * invTB + c1z * tB;
      let bqw = c0w * invTB + c1w * tB;
      const bLen = Math.hypot(bqx, bqy, bqz, bqw);
      if (bLen > 1e-8) {
        const ib = 1 / bLen;
        bqx *= ib; bqy *= ib; bqz *= ib; bqw *= ib;
      } else {
        bqx = 0; bqy = 0; bqz = 0; bqw = 1;
      }

      if (qx * bqx + qy * bqy + qz * bqz + qw * bqw < 0) {
        bqx = -bqx; bqy = -bqy; bqz = -bqz; bqw = -bqw;
      }
      tx = tx * invCf + btx * cf;
      ty = ty * invCf + bty * cf;
      tz = tz * invCf + btz * cf;
      qx = qx * invCf + bqx * cf;
      qy = qy * invCf + bqy * cf;
      qz = qz * invCf + bqz * cf;
      qw = qw * invCf + bqw * cf;
      qLen = Math.hypot(qx, qy, qz, qw);
      if (qLen > 1e-8) {
        const iq = 1 / qLen;
        qx *= iq; qy *= iq; qz *= iq; qw *= iq;
      }

      const bsx = poses[oB0 + 7] * invTB + poses[oB1 + 7] * tB;
      const bsy = poses[oB0 + 8] * invTB + poses[oB1 + 8] * tB;
      const bsz = poses[oB0 + 9] * invTB + poses[oB1 + 9] * tB;
      sx = sx * invCf + bsx * cf;
      sy = sy * invCf + bsy * cf;
      sz = sz * invCf + bsz * cf;
    }

    // Layer authentic raised-hand left-arm surrender pose on top of kneeling crouch!
    if (
      kneel > 0.005 &&
      (j === ji.lClavicle || j === ji.lUpperArm || j === ji.lForearm || j === ji.lHand)
    ) {
      const oS = surBase + j10;
      let sqx = poses[oS + 3], sqy = poses[oS + 4], sqz = poses[oS + 5], sqw = poses[oS + 6];
      if (qx * sqx + qy * sqy + qz * sqz + qw * sqw < 0) {
        sqx = -sqx; sqy = -sqy; sqz = -sqz; sqw = -sqw;
      }
      const k = kneel > 1 ? 1 : kneel;
      const invK = 1 - k;
      qx = qx * invK + sqx * k;
      qy = qy * invK + sqy * k;
      qz = qz * invK + sqz * k;
      qw = qw * invK + sqw * k;
      qLen = Math.hypot(qx, qy, qz, qw);
      if (qLen > 1e-8) {
        const iq = 1 / qLen;
        qx *= iq; qy *= iq; qz *= iq; qw *= iq;
      }
    }

    const bone = bones[j];
    bone.position.set(tx, ty, tz);
    bone.quaternion.set(qx, qy, qz, qw);
    bone.scale.set(sx, sy, sz);

    // Verified `bip01` local axes (from tris.iqm):
    // - spine/spine1/head: local +Y points LEFT (-X), so -Y rotation pitches forward (-Z) UP (+Y);
    //                      local +Z points DOWN (-Y), so -Z rotation yaws left (+Y).
    // - rUpperArm: local +X points forward along upper arm (-Z), local +Z points UP (+Y),
    //              local +Y points LEFT (-X), so -Y rotation lifts marker arm UP ("GUN UP!").
    if (j === ji.root && Math.abs(pelvisRoll) > 0.0005) {
      OVERLAY_EULER.set(0, 0, pelvisRoll, 'YXZ');
      OVERLAY_QUAT.setFromEuler(OVERLAY_EULER);
      bone.quaternion.premultiply(OVERLAY_QUAT);
    } else if (j === ji.spine && (Math.abs(aimPitch) > 0.001 || Math.abs(spineYaw) > 0.001 || recoilKick > 0.001)) {
      OVERLAY_EULER.set(0, -(aimPitch * 0.25 + recoilKick * 0.06), -spineYaw * 0.45, 'YXZ');
      OVERLAY_QUAT.setFromEuler(OVERLAY_EULER);
      bone.quaternion.multiply(OVERLAY_QUAT);
    } else if (j === ji.spine1 && (Math.abs(aimPitch) > 0.001 || Math.abs(spineYaw) > 0.001 || recoilKick > 0.001)) {
      OVERLAY_EULER.set(0, -(aimPitch * 0.35 + recoilKick * 0.09), -spineYaw * 0.45, 'YXZ');
      OVERLAY_QUAT.setFromEuler(OVERLAY_EULER);
      bone.quaternion.multiply(OVERLAY_QUAT);
    } else if (j === ji.head && (Math.abs(aimPitch) > 0.001 || Math.abs(spineYaw) > 0.001)) {
      OVERLAY_EULER.set(0, -aimPitch * 0.32, spineYaw * 0.25, 'YXZ');
      OVERLAY_QUAT.setFromEuler(OVERLAY_EULER);
      bone.quaternion.multiply(OVERLAY_QUAT);
    } else if (j === ji.rUpperArm && (surrender > 0.005 || kneel > 0.005)) {
      // Raise right arm ("HIT! GUN UP!") cleanly above helmet line in both 'hands_up' & 'kneel' poses
      const lift = Math.min(1, Math.max(surrender, kneel));
      OVERLAY_EULER.set(0, -lift * 1.15, lift * 0.28, 'YXZ');
      OVERLAY_QUAT.setFromEuler(OVERLAY_EULER);
      bone.quaternion.multiply(OVERLAY_QUAT);
    }
  }

  // The bip01 thighs branch at spine, the arms above spine1. Rotate the
  // stepping chain, then cancel that rotation in spine1's parent coordinates.
  const yaw = overlay?.travelYawRad ?? 0;
  if (Math.abs(yaw) > 0.001 && ji.root >= 0 && ji.pelvis >= 0 && ji.spine >= 0 && ji.spine1 >= 0 &&
      iqm.joints[ji.pelvis]?.parent === ji.root && iqm.joints[ji.spine]?.parent === ji.pelvis &&
      iqm.joints[ji.spine1]?.parent === ji.spine && bones[ji.spine1]) {
    TRAVEL_PARENT.copy(bones[ji.root].quaternion)
      .multiply(bones[ji.pelvis].quaternion).multiply(bones[ji.spine].quaternion);
    OVERLAY_QUAT.set(0, Math.sin(yaw * 0.5), 0, Math.cos(yaw * 0.5));
    bones[ji.root].quaternion.premultiply(OVERLAY_QUAT);
    TRAVEL_COUNTER.copy(TRAVEL_PARENT).invert().multiply(OVERLAY_QUAT.conjugate()).multiply(TRAVEL_PARENT);
    bones[ji.spine1].quaternion.premultiply(TRAVEL_COUNTER);
  }
}

/**
 * Ultra-fast zero-GC CPU linear blend skinning (`outPositions`, optional `outNormals`)
 * using column-major 4x4 `skinMats` produced by `evaluateIqmPose`.
 * Useful for headless verification of exact posed bounds and as a deterministic CPU fallback.
 */
export function skinIqmVerticesCpu(
  iqm: ParsedIqmModel,
  skinMats: Float32Array,
  outPositions: Float32Array,
  outNormals?: Float32Array,
): void {
  const srcPos = iqm.positions;
  const srcNorm = iqm.normals;
  const bIdx = iqm.blendIndexes;
  const bWgt = iqm.blendWeights;
  const numVerts = iqm.numVertexes;

  for (let v = 0; v < numVerts; v++) {
    const p3 = v * 3;
    const p4 = v * 4;
    const vx = srcPos[p3];
    const vy = srcPos[p3 + 1];
    const vz = srcPos[p3 + 2];

    let ox = 0, oy = 0, oz = 0;
    let onx = 0, ony = 0, onz = 0;
    const nx = outNormals ? srcNorm[p3] : 0;
    const ny = outNormals ? srcNorm[p3 + 1] : 0;
    const nz = outNormals ? srcNorm[p3 + 2] : 0;

    for (let k = 0; k < 4; k++) {
      const w = bWgt[p4 + k];
      if (w <= 0) continue;
      const m = bIdx[p4 + k] * 16;
      ox += w * (skinMats[m] * vx + skinMats[m + 4] * vy + skinMats[m + 8] * vz + skinMats[m + 12]);
      oy += w * (skinMats[m + 1] * vx + skinMats[m + 5] * vy + skinMats[m + 9] * vz + skinMats[m + 13]);
      oz += w * (skinMats[m + 2] * vx + skinMats[m + 6] * vy + skinMats[m + 10] * vz + skinMats[m + 14]);
      if (outNormals) {
        onx += w * (skinMats[m] * nx + skinMats[m + 4] * ny + skinMats[m + 8] * nz);
        ony += w * (skinMats[m + 1] * nx + skinMats[m + 5] * ny + skinMats[m + 9] * nz);
        onz += w * (skinMats[m + 2] * nx + skinMats[m + 6] * ny + skinMats[m + 10] * nz);
      }
    }

    outPositions[p3] = ox;
    outPositions[p3 + 1] = oy;
    outPositions[p3 + 2] = oz;

    if (outNormals) {
      const len = Math.hypot(onx, ony, onz);
      if (len > 1e-6) {
        const inv = 1 / len;
        outNormals[p3] = onx * inv;
        outNormals[p3 + 1] = ony * inv;
        outNormals[p3 + 2] = onz * inv;
      } else {
        outNormals[p3] = 0;
        outNormals[p3 + 1] = 1;
        outNormals[p3 + 2] = 0;
      }
    }
  }
}

// ============================================================================
// REST-POSE BONE-ZONE MAPPING & INVERSE-SKINNING HELPERS (ZERO SLIDING SPLATS!)
// ============================================================================

const UNSKIN_LOCAL_MAT = new Float32Array(16);
let unskinModelMatsScratch = new Float32Array(64 * 16);
const UNSKIN_INV_CURR = new THREE.Matrix4();
const UNSKIN_BIND_MAT = new THREE.Matrix4();
const UNSKIN_XFORM = new THREE.Matrix4();
const UNSKIN_TMP_VEC = new THREE.Vector3();

function pushUniqueValidJoint(out: number[], idx: number, numJoints: number): void {
  if (idx >= 0 && idx < numJoints && !out.includes(idx)) {
    out.push(idx);
  }
}

/**
 * Maps a logical `IqmHitZone` (`head | torso | arm_l | arm_r | leg`) to its exact
 * skeletal joint indices on `iqm` (e.g. `bip01 head`, `bip01 spine1`, `bip01 l upperarm/forearm`, etc.).
 */
export function getIqmZoneJointIndices(iqm: ParsedIqmModel, zone: IqmHitZone): number[] {
  const ji = iqm.jointIndices;
  const n = iqm.joints.length;
  const out: number[] = [];
  if (zone === 'head') {
    pushUniqueValidJoint(out, ji.head, n);
    pushUniqueValidJoint(out, ji.neck, n);
  } else if (zone === 'torso') {
    pushUniqueValidJoint(out, ji.spine1, n);
    pushUniqueValidJoint(out, ji.spine, n);
    pushUniqueValidJoint(out, ji.pelvis, n);
  } else if (zone === 'arm_l') {
    pushUniqueValidJoint(out, ji.lUpperArm, n);
    pushUniqueValidJoint(out, ji.lForearm, n);
    pushUniqueValidJoint(out, ji.lHand, n);
    pushUniqueValidJoint(out, ji.lClavicle, n);
  } else if (zone === 'arm_r') {
    pushUniqueValidJoint(out, ji.rUpperArm, n);
    pushUniqueValidJoint(out, ji.rForearm, n);
    pushUniqueValidJoint(out, ji.rHand, n);
    pushUniqueValidJoint(out, ji.rClavicle, n);
  } else {
    pushUniqueValidJoint(out, ji.lThigh, n);
    pushUniqueValidJoint(out, ji.lCalf, n);
    pushUniqueValidJoint(out, ji.lFoot, n);
    pushUniqueValidJoint(out, ji.rThigh, n);
    pushUniqueValidJoint(out, ji.rCalf, n);
    pushUniqueValidJoint(out, ji.rFoot, n);
  }
  if (out.length === 0 && n > 0) out.push(0);
  return out;
}

/**
 * Resolves the `IqmHitZone` owning a given skeletal joint index.
 */
export function resolveIqmHitZoneFromBone(iqm: ParsedIqmModel, boneIndex: number): IqmHitZone {
  const ji = iqm.jointIndices;
  if (boneIndex === ji.head || boneIndex === ji.neck) return 'head';
  if (
    boneIndex === ji.lClavicle ||
    boneIndex === ji.lUpperArm ||
    boneIndex === ji.lForearm ||
    boneIndex === ji.lHand
  ) {
    return 'arm_l';
  }
  if (
    boneIndex === ji.rClavicle ||
    boneIndex === ji.rUpperArm ||
    boneIndex === ji.rForearm ||
    boneIndex === ji.rHand
  ) {
    return 'arm_r';
  }
  if (
    boneIndex === ji.lThigh ||
    boneIndex === ji.lCalf ||
    boneIndex === ji.lFoot ||
    boneIndex === ji.rThigh ||
    boneIndex === ji.rCalf ||
    boneIndex === ji.rFoot
  ) {
    return 'leg';
  }
  const name = iqm.joints[boneIndex]?.name.toLowerCase() ?? '';
  if (name.includes('head') || name.includes('neck')) return 'head';
  if (name.includes(' l ') && (name.includes('arm') || name.includes('hand') || name.includes('finger') || name.includes('clav'))) {
    return 'arm_l';
  }
  if (name.includes(' r ') && (name.includes('arm') || name.includes('hand') || name.includes('finger') || name.includes('clav'))) {
    return 'arm_r';
  }
  if (name.includes('thigh') || name.includes('calf') || name.includes('foot') || name.includes('toe')) {
    return 'leg';
  }
  return 'torso';
}

/**
 * Computes current IQM model-space 4x4 bone matrices directly from `bones[j]` local TRS
 * (independent of world scene transform!) with zero runtime allocations.
 */
export function computeIqmBoneModelMatrices(
  iqm: ParsedIqmModel,
  bones: readonly THREE.Bone[],
  outModelMats: Float32Array,
): void {
  const numJoints = Math.min(iqm.joints.length, bones.length);
  for (let j = 0; j < numJoints; j++) {
    const b = bones[j];
    const p = b.position;
    const q = b.quaternion;
    const s = b.scale;
    writeTrsMatrix4(p.x, p.y, p.z, q.x, q.y, q.z, q.w, s.x, s.y, s.z, UNSKIN_LOCAL_MAT, 0);
    const parent = iqm.joints[j].parent;
    const j16 = j * 16;
    if (parent >= 0 && parent < j) {
      multiplyMat4Slices(outModelMats, parent * 16, UNSKIN_LOCAL_MAT, 0, outModelMats, j16);
    } else {
      outModelMats.set(UNSKIN_LOCAL_MAT, j16);
    }
  }
}

function distSqPointToSegment(
  px: number,
  py: number,
  pz: number,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
): number {
  const abx = bx - ax;
  const aby = by - ay;
  const abz = bz - az;
  const lenSq = abx * abx + aby * aby + abz * abz;
  let t = 0;
  if (lenSq > 1e-8) {
    t = ((px - ax) * abx + (py - ay) * aby + (pz - az) * abz) / lenSq;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
  }
  const dx = px - (ax + abx * t);
  const dy = py - (ay + aby * t);
  const dz = pz - (az + abz * t);
  return dx * dx + dy * dy + dz * dz;
}

function getPrimaryChildJoint(iqm: ParsedIqmModel, boneIdx: number): number {
  const ji = iqm.jointIndices;
  if (boneIdx === ji.spine) return ji.spine1;
  if (boneIdx === ji.spine1) return ji.neck;
  if (boneIdx === ji.lUpperArm) return ji.lForearm;
  if (boneIdx === ji.lForearm) return ji.lHand;
  if (boneIdx === ji.rUpperArm) return ji.rForearm;
  if (boneIdx === ji.rForearm) return ji.rHand;
  if (boneIdx === ji.lThigh) return ji.lCalf;
  if (boneIdx === ji.lCalf) return ji.lFoot;
  if (boneIdx === ji.rThigh) return ji.rCalf;
  if (boneIdx === ji.rCalf) return ji.rFoot;
  return -1;
}

/**
 * Transforms an impact point in current animated IQM model space (`y = 0` feet .. `1.75m` crown)
 * back into rigid **rest-pose model space** via `M_bind[bone] * inv(M_curr[bone]) * hitPos`
 * so skeletal paint splats NEVER slide across mask, jersey, arms, or legs during any animation!
 *
 * When `softSurfaceSnap !== false` (default `true`), hits slightly off the sculpted skin
 * (e.g. coarse Q2 bounding-box impacts) are softly anchored within `<= 0.04m` of the nearest
 * rest-pose vertex belonging to that `hitZone` while exact surface impacts stay `< 1e-6m` exact.
 */
export function unskinHitToIqmRestPose(
  iqm: ParsedIqmModel,
  bones: readonly THREE.Bone[],
  hitIqmLocalPos: THREE.Vector3,
  hitZone: IqmHitZone | undefined,
  outRestPos: THREE.Vector3,
  options?: { softSurfaceSnap?: boolean; maxSurfaceOffsetMeters?: number },
): UnskinHitResult {
  const numJoints = Math.min(iqm.joints.length, bones.length);
  if (numJoints === 0) {
    outRestPos.copy(hitIqmLocalPos);
    return { boneIndex: -1, hitZone: hitZone ?? 'torso', snapped: false };
  }

  if (unskinModelMatsScratch.length < numJoints * 16) {
    unskinModelMatsScratch = new Float32Array(numJoints * 16);
  }
  computeIqmBoneModelMatrices(iqm, bones, unskinModelMatsScratch);

  // Build candidate bone list (either restricted to explicit `hitZone` or all primary body joints)
  const candidates: number[] = hitZone
    ? getIqmZoneJointIndices(iqm, hitZone)
    : (() => {
        const all: number[] = [];
        for (const z of ['head', 'torso', 'arm_l', 'arm_r', 'leg'] as const) {
          const zJoints = getIqmZoneJointIndices(iqm, z);
          for (let i = 0; i < zJoints.length; i++) pushUniqueValidJoint(all, zJoints[i], numJoints);
        }
        return all;
      })();

  const hx = hitIqmLocalPos.x;
  const hy = hitIqmLocalPos.y;
  const hz = hitIqmLocalPos.z;

  let bestBone = candidates[0] ?? 0;
  let bestDistSq = Infinity;

  for (let i = 0; i < candidates.length; i++) {
    const j = candidates[i];
    const j16 = j * 16;
    const ax = unskinModelMatsScratch[j16 + 12];
    const ay = unskinModelMatsScratch[j16 + 13];
    const az = unskinModelMatsScratch[j16 + 14];
    const child = getPrimaryChildJoint(iqm, j);
    let dSq: number;
    if (child >= 0 && child < numJoints) {
      const c16 = child * 16;
      dSq = distSqPointToSegment(
        hx,
        hy,
        hz,
        ax,
        ay,
        az,
        unskinModelMatsScratch[c16 + 12],
        unskinModelMatsScratch[c16 + 13],
        unskinModelMatsScratch[c16 + 14],
      );
    } else {
      // Head extends ~12cm upward from `bip01 head` joint toward mask/visor crown
      const extraY = j === iqm.jointIndices.head ? 0.12 : 0;
      dSq = distSqPointToSegment(hx, hy, hz, ax, ay, az, ax, ay + extraY, az);
    }
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      bestBone = j;
    }
  }

  const resolvedZone: IqmHitZone = hitZone ?? resolveIqmHitZoneFromBone(iqm, bestBone);

  // Exact inverse skinning: p_rest = M_bind[bone] * inv(M_curr[bone]) * hitIqmLocalPos
  UNSKIN_INV_CURR.fromArray(unskinModelMatsScratch, bestBone * 16).invert();
  UNSKIN_BIND_MAT.fromArray(iqm.bindWorldMatrices, bestBone * 16);
  UNSKIN_XFORM.multiplyMatrices(UNSKIN_BIND_MAT, UNSKIN_INV_CURR);
  UNSKIN_TMP_VEC.copy(hitIqmLocalPos).applyMatrix4(UNSKIN_XFORM);

  // Optional soft zone surface anchor so coarse Q2 hitbox hits never float outside sculpted mesh
  const doSnap = options?.softSurfaceSnap ?? true;
  const maxOff = options?.maxSurfaceOffsetMeters ?? 0.04;
  let snapped = false;

  if (doSnap && iqm.numVertexes > 0) {
    const zoneJoints = getIqmZoneJointIndices(iqm, resolvedZone);
    const rx = UNSKIN_TMP_VEC.x;
    const ry = UNSKIN_TMP_VEC.y;
    const rz = UNSKIN_TMP_VEC.z;
    const pos = iqm.positions;
    const bIdx = iqm.blendIndexes;
    const bWgt = iqm.blendWeights;

    let nearestV = -1;
    let nearestDistSq = Infinity;

    for (let v = 0; v < iqm.numVertexes; v++) {
      // Check if vertex is meaningfully weighted to this hit zone
      const p4 = v * 4;
      let zoneW = 0;
      for (let k = 0; k < 4; k++) {
        const w = bWgt[p4 + k];
        if (w <= 0.15) continue;
        const jb = bIdx[p4 + k];
        if (zoneJoints.includes(jb)) {
          zoneW += w;
        }
      }
      if (zoneW < 0.25) continue;

      const p3 = v * 3;
      const dx = rx - pos[p3];
      const dy = ry - pos[p3 + 1];
      const dz = rz - pos[p3 + 2];
      const dSq = dx * dx + dy * dy + dz * dz;
      if (dSq < nearestDistSq) {
        nearestDistSq = dSq;
        nearestV = v;
      }
    }

    if (nearestV >= 0 && nearestDistSq > maxOff * maxOff) {
      const p3 = nearestV * 3;
      const dist = Math.sqrt(nearestDistSq);
      const keepFrac = Math.min(1, maxOff / dist);
      outRestPos.set(
        pos[p3] + (rx - pos[p3]) * keepFrac,
        pos[p3 + 1] + (ry - pos[p3 + 1]) * keepFrac,
        pos[p3 + 2] + (rz - pos[p3 + 2]) * keepFrac,
      );
      snapped = true;
    } else {
      outRestPos.copy(UNSKIN_TMP_VEC);
    }
  } else {
    outRestPos.copy(UNSKIN_TMP_VEC);
  }

  return { boneIndex: bestBone, hitZone: resolvedZone, snapped };
}

// ============================================================================
// REUSABLE SHARED BUFFER GEOMETRY + THREE.SKELETON BUILDERS (1 DRAW CALL!)
// ============================================================================

const DEFAULT_ATLAS_PART_RECTS: Record<Exclude<IqmKitPart, 'face'>, CharAtlasTileRect> = {
  jersey: { u0: 0.00260417, v0: 0.50390625, u1: 0.33072917, v1: 0.99609375 },
  pants: { u0: 0.3359375, v0: 0.50390625, u1: 0.6640625, v1: 0.99609375 },
  mask: { u0: 0.66927083, v0: 0.50390625, u1: 0.99739583, v1: 0.99609375 },
  lens: { u0: 0.00260417, v0: 0.00390625, u1: 0.33072917, v1: 0.49609375 },
  gloves: { u0: 0.3359375, v0: 0.00390625, u1: 0.6640625, v1: 0.49609375 },
  shoes: { u0: 0.66927083, v0: 0.00390625, u1: 0.99739583, v1: 0.49609375 },
};

/**
 * Per-part shading parameters packed into static `aPartParams` (`vec4`):
 * `[isLens, isFace, minTeamTint, rimStrength]` — enables ALL 7 IQM sub-meshes
 * (jersey, pants, shoes, gloves, face, mask, glossy visor lens) to render in
 * strictly **1 single GPU SkinnedMesh draw call** with ZERO shader branching!
 */
const PART_SHADER_PARAMS: Record<IqmKitPart, [number, number, number, number]> = {
  jersey: [0, 0, 0.0, 0.34],
  pants: [0, 0, 0.0, 0.16],
  shoes: [0, 0, 0.0, 0.12],
  gloves: [0, 0, 0.0, 0.14],
  mask: [0, 0, 0.0, 0.38],
  lens: [1, 0, 0.58, 0.52],
  face: [0, 1, 0.0, 0.08],
};

/**
 * Populates/updates static per-vertex `aPartRect` (`[u0, v0, du, dv]`) on a shared IQM
 * `BufferGeometry` whenever the baked 3x2 athlete atlas manifest resolves.
 */
export function updateIqmGeometryAtlasRects(
  geometry: THREE.BufferGeometry,
  iqm: ParsedIqmModel,
  atlasParts?: Partial<Record<Exclude<IqmKitPart, 'face'>, CharAtlasTileRect>>,
): void {
  const attr = geometry.getAttribute('aPartRect') as THREE.BufferAttribute | undefined;
  if (!attr) return;
  const arr = attr.array as Float32Array;

  for (let m = 0; m < iqm.meshes.length; m++) {
    const mesh = iqm.meshes[m];
    const endV = Math.min(iqm.numVertexes, mesh.firstVertex + mesh.numVertexes);
    let u0 = 0;
    let v0 = 0;
    let du = 1;
    let dv = 1;
    if (mesh.part !== 'face') {
      const rect = atlasParts?.[mesh.part] ?? DEFAULT_ATLAS_PART_RECTS[mesh.part];
      u0 = rect.u0;
      v0 = rect.v0;
      du = rect.u1 - rect.u0;
      dv = rect.v1 - rect.v0;
    }
    for (let v = mesh.firstVertex; v < endV; v++) {
      const o = v * 4;
      arr[o] = u0;
      arr[o + 1] = v0;
      arr[o + 2] = du;
      arr[o + 3] = dv;
    }
  }
  attr.needsUpdate = true;
}

/**
 * Builds 1 single merged indexed `THREE.BufferGeometry` for GPU `SkinnedMesh` rendering
 * across ALL sub-meshes (`defaultb_jersey`, `pants`, `shoes`, `gloves`, `default_face`,
 * `mask`, `lens`). Shared across every remote player in the match!
 */
export function buildIqmBufferGeometry(
  iqm: ParsedIqmModel,
  atlasParts?: Partial<Record<Exclude<IqmKitPart, 'face'>, CharAtlasTileRect>>,
): THREE.BufferGeometry {
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(iqm.positions, 3));
  geom.setAttribute('normal', new THREE.BufferAttribute(iqm.normals, 3));
  geom.setAttribute('uv', new THREE.BufferAttribute(iqm.uvs, 2));
  geom.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(iqm.blendIndexes, 4));
  geom.setAttribute('skinWeight', new THREE.Float32BufferAttribute(iqm.blendWeights, 4));
  if (iqm.colors) {
    geom.setAttribute('color', new THREE.Float32BufferAttribute(iqm.colors, 4));
  }

  const partRects = new Float32Array(iqm.numVertexes * 4);
  const partParams = new Float32Array(iqm.numVertexes * 4);
  // Safe default for any unreferenced vertex
  for (let v = 0; v < iqm.numVertexes; v++) {
    partRects[v * 4 + 2] = 1;
    partRects[v * 4 + 3] = 1;
    partParams[v * 4 + 3] = 0.25;
  }

  for (let m = 0; m < iqm.meshes.length; m++) {
    const mesh = iqm.meshes[m];
    const params = PART_SHADER_PARAMS[mesh.part];
    const endV = Math.min(iqm.numVertexes, mesh.firstVertex + mesh.numVertexes);
    for (let v = mesh.firstVertex; v < endV; v++) {
      const o = v * 4;
      partParams[o] = params[0];
      partParams[o + 1] = params[1];
      partParams[o + 2] = params[2];
      partParams[o + 3] = params[3];
    }
  }

  geom.setAttribute('aPartRect', new THREE.BufferAttribute(partRects, 4));
  geom.setAttribute('aPartParams', new THREE.BufferAttribute(partParams, 4));
  updateIqmGeometryAtlasRects(geom, iqm, atlasParts);

  geom.setIndex(new THREE.BufferAttribute(iqm.indices, 1));

  // Generous animated bounds so crouching, diving, or death poses never falsely frustum-cull
  const midY = (iqm.boundsMin[1] + iqm.boundsMax[1]) * 0.5;
  geom.boundingBox = new THREE.Box3(
    new THREE.Vector3(-1.2, -0.35, -1.2),
    new THREE.Vector3(1.2, Math.max(2.1, iqm.boundsMax[1] + 0.45), 1.2),
  );
  geom.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, midY, 0), 1.9);

  return geom;
}

/**
 * Instantiates a lightweight per-player `THREE.Skeleton` (26 `THREE.Bone`s + precomputed
 * exact inverse bind matrices) ready to bind to a shared `THREE.SkinnedMesh`.
 */
export function createIqmSkeleton(iqm: ParsedIqmModel): IqmSkeletonInstance {
  const numJoints = iqm.joints.length;
  const bones: THREE.Bone[] = new Array(numJoints);
  const boneInverses: THREE.Matrix4[] = new Array(numJoints);

  for (let j = 0; j < numJoints; j++) {
    const joint = iqm.joints[j];
    const bone = new THREE.Bone();
    bone.name = joint.name;
    bone.position.set(joint.translate[0], joint.translate[1], joint.translate[2]);
    bone.quaternion.set(joint.rotate[0], joint.rotate[1], joint.rotate[2], joint.rotate[3]);
    bone.scale.set(joint.scale[0], joint.scale[1], joint.scale[2]);
    bones[j] = bone;

    const inv = new THREE.Matrix4();
    inv.fromArray(iqm.inverseBindMatrices, j * 16);
    boneInverses[j] = inv;
  }

  for (let j = 0; j < numJoints; j++) {
    const parentIdx = iqm.joints[j].parent;
    if (parentIdx >= 0 && parentIdx < numJoints) {
      bones[parentIdx].add(bones[j]);
    }
  }

  const rootBone = bones[0] ?? new THREE.Bone();
  const skeleton = new THREE.Skeleton(bones, boneInverses);
  const ji = iqm.jointIndices;

  return {
    bones,
    skeleton,
    rootBone,
    rightHandBone: ji.rHand >= 0 ? bones[ji.rHand] : null,
    leftHandBone: ji.lHand >= 0 ? bones[ji.lHand] : null,
    spineBone: ji.spine1 >= 0 ? bones[ji.spine1] : ji.spine >= 0 ? bones[ji.spine] : null,
    headBone: ji.head >= 0 ? bones[ji.head] : null,
  };
}

// ============================================================================
// ASYNC CACHED BROWSER LOADER (SILENT `null` FALLBACK WHEN PBALL IS ABSENT!)
// ============================================================================

const playerIqmPromiseCache = new Map<string, Promise<LoadedPlayerIqm | null>>();
const playerIqmResolvedCache = new Map<string, LoadedPlayerIqm | null>();

/**
 * Synchronous peek at an already-loaded player IQM model (returns `undefined` while loading,
 * `null` if unavailable, or the cached `LoadedPlayerIqm` once ready).
 */
export function getCachedPlayerIqm(url = DEFAULT_PLAYER_IQM_URL): LoadedPlayerIqm | null | undefined {
  return playerIqmResolvedCache.get(url);
}

/**
 * Streams, parses, and caches `tris.iqm` ONCE per session (sharing 1 GPU `BufferGeometry`
 * across all players). Returns `null` silently on 404, network absence, or SPA HTML fallback
 * so standalone mode without `DP3_PBALL_DIR` runs with zero console errors!
 */
export function loadPlayerIqm(url = DEFAULT_PLAYER_IQM_URL): Promise<LoadedPlayerIqm | null> {
  const existing = playerIqmPromiseCache.get(url);
  if (existing) return existing;

  const task = (async (): Promise<LoadedPlayerIqm | null> => {
    if (typeof fetch !== 'function') {
      playerIqmResolvedCache.set(url, null);
      return null;
    }
    try {
      const resp = await fetch(url);
      if (!resp.ok) {
        playerIqmResolvedCache.set(url, null);
        return null;
      }
      const ctype = resp.headers.get('content-type') ?? '';
      if (ctype.includes('text/html')) {
        playerIqmResolvedCache.set(url, null);
        return null;
      }
      const bytes = new Uint8Array(await resp.arrayBuffer());
      if (bytes.byteLength < IQM_HEADER_SIZE) {
        playerIqmResolvedCache.set(url, null);
        return null;
      }
      // Quick magic sniff before throwing so unexpected fallback payloads return `null` cleanly
      if (readNullTerminated(bytes, 0, 16) !== IQM_MAGIC) {
        playerIqmResolvedCache.set(url, null);
        return null;
      }
      const model = parseIqm(bytes, {
        convertToThreeSpace: true,
        targetHeightMeters: IQM_DEFAULT_PLAYER_HEIGHT_M,
        groundFeet: true,
        flipUvY: true,
      });
      const geometry = fitAthleteKit(buildIqmBufferGeometry(model), model);
      const loaded: LoadedPlayerIqm = { url, model, geometry };
      playerIqmResolvedCache.set(url, loaded);
      return loaded;
    } catch {
      playerIqmResolvedCache.set(url, null);
      return null;
    }
  })();

  playerIqmPromiseCache.set(url, task);
  return task;
}

/**
 * Allows tests or offline callers to inject a pre-parsed IQM model into the cache without fetch.
 */
export function registerLoadedPlayerIqm(
  model: ParsedIqmModel,
  url = DEFAULT_PLAYER_IQM_URL,
  atlasParts?: Partial<Record<Exclude<IqmKitPart, 'face'>, CharAtlasTileRect>>,
): LoadedPlayerIqm {
  const geometry = fitAthleteKit(buildIqmBufferGeometry(model, atlasParts), model);
  const loaded: LoadedPlayerIqm = { url, model, geometry };
  playerIqmResolvedCache.set(url, loaded);
  playerIqmPromiseCache.set(url, Promise.resolve(loaded));
  return loaded;
}
