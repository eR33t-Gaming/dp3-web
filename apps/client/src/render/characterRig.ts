import * as THREE from 'three/webgpu';
import {
  Fn,
  abs,
  attribute,
  clamp,
  cos,
  dot,
  float,
  length,
  max,
  mix,
  normalMap,
  normalView,
  positionLocal,
  positionViewDirection,
  pow,
  sin,
  skinning,
  smoothstep,
  texture,
  time,
  uniform,
  uv,
  varying,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import { TeamColor, TeamColorsMap, TeamId, Vec3 } from '@dp3/bsp';
import { EliminatedPose, HitZone, MARKER_PROFILES, MarkerId } from '@dp3/sim';
import {
  CLASSIC_TEAM_HEX,
  DEFAULT_VISIBILITY_RIM_STRENGTH,
  ResolvedPlayerDisplayColor,
  TeamPaletteMode,
  clampVisibilityRimStrength,
  resolvePlayerDisplayColor,
  resolveTeamDisplayHex,
} from '../visuals/teamPalette.js';
import {
  CharAtlasManifest,
  CharAtlasTileRect,
  loadCharAtlasManifest,
  loadDp3AssetTexture,
  loadThirdPersonMarkerMd3,
  loadUnpremultipliedTextureUrl,
  resolveCharCacheUrl,
} from './md3Loader.js';
import {
  ClipFrameSample,
  IQM_Q2_TO_M,
  IQM_PLAYER_CLIPS,
  IqmPlayerClipName,
  IqmPoseBoneOverlay,
  IqmSkeletonInstance,
  LoadedPlayerIqm,
  applyIqmBlendedPoseToBones,
  createIqmSkeleton,
  getCachedPlayerIqm,
  loadPlayerIqm,
  sampleIqmClipFrame,
  unskinHitToIqmRestPose,
  updateIqmGeometryAtlasRects,
} from './iqmLoader.js';
import { TEAM_HEX } from './paintVfx.js';
import { AthleteStance } from './athleteStance.js';
import { AthleteGait } from './athleteGait.js';

export type RigTeamColor = TeamColor | 'neutral';
export type CharacterHitZone = HitZone;
export type PaintHitColorInput = number | TeamColor | THREE.Color;

export const MAX_CHARACTER_PAINT_HITS = 8;
export const PAINT_HIT_DRY_DURATION_SEC = 12;
const PAINT_HIT_DRIP_GROW_SEC = 2.5;

export interface CharacterPaintHitRecord {
  slot: number;
  /** Rigid rest-pose coordinates in IQM model space (`y=0` feet .. `1.75m` crown, `-Z` forward). */
  restPos: [number, number, number];
  /** Original rig-local coordinates (`root` space, `y=-0.75` feet) at the moment of impact. */
  localPos: [number, number, number];
  /** Resolved hit zone (`head` | `torso` | `arm_l` | `arm_r` | `leg`). */
  hitZone: CharacterHitZone;
  /** Resolved IQM bone index that anchored this splat (`-1` in standalone procedural mode). */
  boneIndex: number;
  /** Splat radius in meters (`0.08..0.40`). */
  radius: number;
  /** Paint pigment color as packed 24-bit hex (`0xRRGGBB`). */
  colorHex: number;
  /** Elapsed age in seconds since impact (`0..∞`). */
  ageSec: number;
  /** Wetness factor (`1.0` fresh glossy -> `0.0` matte dried over `PAINT_HIT_DRY_DURATION_SEC = 12s`). */
  wetness: number;
  /** Deterministic seed angle for organic lobes & micro-satellites. */
  seed: number;
}

export interface CharacterPaintHitInput {
  localPos: THREE.Vector3 | [number, number, number];
  color: PaintHitColorInput;
  radius?: number;
  hitZone?: CharacterHitZone;
}

const HIT_ZONE_TO_CODE: Record<CharacterHitZone, number> = {
  torso: 0,
  head: 1,
  arm_l: 2,
  arm_r: 3,
  leg: 4,
};

function resolvePaintColorHex(color: PaintHitColorInput): number {
  if (typeof color === 'number') {
    return Number.isFinite(color) ? color & 0xffffff : 0xff3b4d;
  }
  if (typeof color === 'string') {
    return TEAM_HEX[color] ?? 0xff3b4d;
  }
  return color.getHex();
}

function inferHitZoneFromRigLocal(lx: number, ly: number): CharacterHitZone {
  if (ly >= 0.56) return 'head';
  if (ly <= -0.08) return 'leg';
  if (lx <= -0.20) return 'arm_l';
  if (lx >= 0.20) return 'arm_r';
  return 'torso';
}

/**
 * Converts a `@dp3/sim` `SplatEvent.hitLocalOffset` (`[localForward, localRight, localUp]` in Q2 units
 * relative to the victim's origin & yaw) into `characterRig.ts` rig-local Three.js meters
 * (`+X` right, `+Y` up with feet at `-0.75m` and crown at `+1.0m`, `-Z` forward!).
 */
export function convertHitLocalOffsetToRigLocal(
  hitLocalOffset: Vec3,
  out: THREE.Vector3 = new THREE.Vector3(),
): THREE.Vector3 {
  const localForward = hitLocalOffset[0];
  const localRight = hitLocalOffset[1];
  const localUp = hitLocalOffset[2];
  return out.set(
    localRight * IQM_Q2_TO_M,
    localUp * IQM_Q2_TO_M,
    -localForward * IQM_Q2_TO_M,
  );
}

export interface ThirdPersonPoseExtra {
  /** Authoritative or sampled map velocity in Q2 units/s (Z up). */
  velocity?: [number, number, number];
  onGround?: boolean;
  marker?: MarkerId;
  alive?: boolean;
  /** Optional explicit DP2 elimination posture (`'none' | 'hands_up' | 'kneel'`). */
  eliminatedPose?: EliminatedPose;
  /** Optional firing hint to play crisp Q2/DP2 attack / crouch_attack clips. */
  firing?: boolean;
  /** Optional spectator flag (renders neutral tint when set). */
  isSpectator?: boolean;
  dt?: number;
}

export interface VisibilityRimState {
  enabled: boolean;
  strength: number;
}

export interface ThirdPersonPlayerRig {
  root: THREE.Group;
  /** Settled when the starting marker model or its procedural fallback is ready. */
  readonly initialMarkerReady?: Promise<void>;
  setTeamColor(color: RigTeamColor): void;
  /**
   * Sets an explicit resolved 24-bit RGB display hex (or semantic `RigTeamColor`) for jersey, mask,
   * visor, pods, and silhouette rim with 0 shader recompiles. Keeps `setTeamColor()` 100% compatible!
   */
  setDisplayColor(color: number | RigTeamColor): void;
  /**
   * Toggles the **visible-only** (`depthTest === true` ALWAYS — ZERO wallhack/x-ray!) grazing Fresnel
   * jersey/mask silhouette clarity rim boost, strictly clamped to `[0, 0.35]`.
   */
  setVisibilityRim(enabled: boolean, strength?: number): void;
  /** Returns current visible-only silhouette rim state (`enabled` + clamped `strength` in `[0, 0.35]`). */
  getVisibilityRimState(): VisibilityRimState;
  /**
   * Convenience helper resolving & applying a `TeamPaletteMode` (`classic_map`, `forced_high_contrast`,
   * `colorblind_deutan`, `colorblind_tritan`) + optional depth-tested high-contrast rim boost.
   */
  applyTeamPalette(
    playerTeam: TeamId | 0 | null | undefined,
    localTeam: TeamId | 0 | null | undefined,
    mapColors: TeamColorsMap | undefined,
    mode: TeamPaletteMode,
    highContrastRim?: boolean | number,
  ): ResolvedPlayerDisplayColor;
  setPose(
    ducked: boolean,
    stridePhase: number,
    pitch: number,
    carryingFlagColor: RigTeamColor | null,
    extra?: ThirdPersonPoseExtra,
  ): void;
  /** Steps wet-to-dry paint splat drying (`12s`) and gravity drip elongation (`2.5s`) zero-alloc. */
  update?(dtSec: number): void;
  /**
   * Stamps a persistent rest-pose-tracked wet-to-dry glossy paint splat onto the athlete
   * (`MAX_CHARACTER_PAINT_HITS = 8`, ring-buffer recycle). Backward-compatible with `(localPos, color)` & `(localPos, color, radius)`.
   */
  addPaintHit(
    localPos: THREE.Vector3 | [number, number, number],
    color: PaintHitColorInput,
    radius?: number,
    hitZone?: CharacterHitZone,
  ): void;
  /**
   * Stamps a persistent paint splat directly from a `@dp3/sim` Q2 `SplatEvent.hitLocalOffset`
   * (`[localForward, localRight, localUp]` in Q2 units, scaled by `1/32` into rig-local meters).
   */
  addPaintHitFromOffset?(
    hitLocalOffset: Vec3,
    color: PaintHitColorInput,
    hitZone?: CharacterHitZone,
    radius?: number,
  ): void;
  /** Clears all stamped wet/dry paint-splat hits (auto-invoked on respawn teleports & round resets). */
  clearPaintHits(): void;
  /** Returns the current number of active persistent paint splats on this athlete (`0..8`). */
  getPaintHitCount(): number;
  /** Returns a read-only list of active persistent paint splat records (`0..8`). */
  getPaintHits(): readonly CharacterPaintHitRecord[];
  /** Switches the third-person marker (upgrades seamlessly to cached DP3 `g_<dir>/tris.md3` when available). */
  setActiveMarker(marker: MarkerId): void;
  /** Kicks the third-person marker & upper shoulders with damped shot recoil. */
  triggerRecoil(kick?: number): void;
  /** Drives optional tag-out "HIT! GUN UP!" surrender posture when eliminated. */
  setAlive(alive: boolean): void;
  /** Sets explicit elimination surrender posture (`'none' | 'hands_up' | 'kneel'`) on both IQM and procedural rigs. */
  setEliminatedPose?(mode: EliminatedPose): void;
  /** Returns the world matrix of the right-hand marker grip mount (barrel `-Z`, up `+Y`, right `+X`). */
  getRightHandWorldMatrix?(out?: THREE.Matrix4): THREE.Matrix4 | null;
  /** Returns `true` once promoted to the skeletal `players/male/tris.iqm` mesh. */
  isUsingIqm?(): boolean;
  /** Disposes per-rig materials cleanly. */
  dispose?(): void;
}

export type RemoteAthleteRig = ThirdPersonPlayerRig;

type KitPartName = 'jersey' | 'pants' | 'mask' | 'lens' | 'gloves' | 'shoes';

const NEUTRAL_HEX = 0xcbd5e1;
const NEUTRAL_FLAG_GOLD_HEX = 0xf5c542;
/** Authentic DP2 back-harness flagpole tilt (~14° backward away from carrier's helmet & shoulders). */
const CARRIED_FLAG_TILT_RAD = 0.244;
const CARRIED_FLAG_PHASE_WRAP = Math.PI * 400;

function resolveRigColorHex(color: RigTeamColor): number {
  if (color === 'neutral') return NEUTRAL_HEX;
  return CLASSIC_TEAM_HEX[color] ?? TEAM_HEX[color] ?? NEUTRAL_HEX;
}

function toBaseTeamColor(color: RigTeamColor): TeamColor {
  return color === 'neutral' ? 'blue' : color;
}

const TEAM_CODE: Record<TeamColor, 'r' | 'b' | 'p' | 'y'> = {
  red: 'r',
  blue: 'b',
  purple: 'p',
  yellow: 'y',
};

const TEAM_RGB_CSS: Record<RigTeamColor, { main: string; bright: string; dark: string }> = {
  red: { main: '#df3342', bright: '#ff6b78', dark: '#5e141c' },
  blue: { main: '#248ae6', bright: '#66c0ff', dark: '#103760' },
  purple: { main: '#9a4ae8', bright: '#c98aff', dark: '#3f1966' },
  yellow: { main: '#e2b222', bright: '#ffe16b', dark: '#5e470c' },
  neutral: { main: '#9fb0c4', bright: '#dde7f2', dark: '#3b4654' },
};

// ============================================================================
// SINGLE-ATLAS GPU-TINTED TEXTURE STREAMER (270 KB SHARED ACROSS ALL 4 TEAMS!)
// ============================================================================

interface CharAtlasManifestWithFace extends CharAtlasManifest {
  face?: {
    albedo?: string;
    normal?: string;
    roughness?: number;
    metalness?: number;
  };
}

export interface SharedAthleteAtlas {
  albedoTex: THREE.Texture;
  maskRoughTex: THREE.Texture;
  normalTex: THREE.Texture;
  parts: Record<KitPartName, CharAtlasTileRect>;
  /** Optional 33 KB baked `face_albedo.webp` (or `/assets/pball/players/male/default_face.png`) for `tris.iqm` `default_face`. */
  faceAlbedoTex?: THREE.Texture | null;
  /** Optional baked `face_normal.webp` (or `default_face_n.png`) for `tris.iqm` `default_face`. */
  faceNormalTex?: THREE.Texture | null;
  faceRoughness?: number;
  faceMetalness?: number;
}

let sharedAtlasPromise: Promise<SharedAthleteAtlas | null> | null = null;
let resolvedSharedAtlas: SharedAthleteAtlas | null | undefined; // undefined = pending

function makeUnique1x1Texture(r: number, g: number, b: number, a: number, srgb: boolean): THREE.DataTexture {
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

// Dedicated 1x1 placeholder textures (each unique UUID — NEVER aliases TextureNode bindings!)
const PLACEHOLDER_MASK_ROUGH = makeUnique1x1Texture(0, 178, 12, 255, false);
const PLACEHOLDER_IQM_ALBEDO = makeUnique1x1Texture(208, 212, 218, 255, true);
const PLACEHOLDER_IQM_MASK_ROUGH = makeUnique1x1Texture(185, 172, 14, 255, false);
const PLACEHOLDER_IQM_NORMAL = makeUnique1x1Texture(128, 128, 255, 255, false);
const PLACEHOLDER_FACE_ALBEDO = makeUnique1x1Texture(198, 154, 126, 255, true);
const PLACEHOLDER_FACE_NORMAL = makeUnique1x1Texture(128, 128, 255, 255, false);

/**
 * Streams the single 3x2 baked character atlas (`/.cache/char/athlete_{albedo,mask_rough,normal}.webp`,
 * ~270 KB total vs 41+ MB of per-team PNGs!) + optional 33 KB `face_{albedo,normal}.webp`
 * ONCE across all 4 teams & all players.
 * Returns `null` cleanly if unbaked so standalone / raw PNG fallback stays 100% intact.
 */
export function loadSharedAthleteAtlas(): Promise<SharedAthleteAtlas | null> {
  if (sharedAtlasPromise) return sharedAtlasPromise;
  sharedAtlasPromise = (async (): Promise<SharedAthleteAtlas | null> => {
    const manifest = (await loadCharAtlasManifest()) as CharAtlasManifestWithFace | null;
    const files = manifest?.atlas?.files;
    const parts = manifest?.atlas?.parts ?? manifest?.parts ?? manifest?.tiles ?? manifest?.rects;
    const albedoFile = files?.albedo ?? manifest?.atlas?.albedo ?? manifest?.albedo;
    const maskRoughFile = files?.maskRough ?? manifest?.atlas?.maskRough ?? manifest?.maskRough;
    const normalFile = files?.normal ?? manifest?.atlas?.normal ?? manifest?.normal;

    if (!albedoFile || !maskRoughFile || !normalFile || !parts) {
      resolvedSharedAtlas = null;
      return null;
    }

    const requiredParts: KitPartName[] = ['jersey', 'pants', 'mask', 'lens', 'gloves', 'shoes'];
    for (let i = 0; i < requiredParts.length; i++) {
      if (!parts[requiredParts[i]]) {
        resolvedSharedAtlas = null;
        return null;
      }
    }

    const faceSpec = manifest?.face;
    const faceAlbedoTask = faceSpec?.albedo
      ? loadUnpremultipliedTextureUrl(resolveCharCacheUrl(faceSpec.albedo), true)
      : loadDp3AssetTexture('players/male/default_face.png', true);
    const faceNormalTask = faceSpec?.normal
      ? loadUnpremultipliedTextureUrl(resolveCharCacheUrl(faceSpec.normal), false)
      : loadDp3AssetTexture('players/male/default_face_n.png', false);

    const [albedoTex, maskRoughTex, normalTex, faceAlbedoTex, faceNormalTex] = await Promise.all([
      loadUnpremultipliedTextureUrl(resolveCharCacheUrl(albedoFile), true),
      loadUnpremultipliedTextureUrl(resolveCharCacheUrl(maskRoughFile), false),
      loadUnpremultipliedTextureUrl(resolveCharCacheUrl(normalFile), false),
      faceAlbedoTask,
      faceNormalTask,
    ]);

    if (!albedoTex || !maskRoughTex || !normalTex) {
      resolvedSharedAtlas = null;
      return null;
    }

    resolvedSharedAtlas = {
      albedoTex,
      maskRoughTex,
      normalTex,
      parts: {
        jersey: parts.jersey,
        pants: parts.pants,
        mask: parts.mask,
        lens: parts.lens,
        gloves: parts.gloves,
        shoes: parts.shoes,
      },
      faceAlbedoTex: faceAlbedoTex ?? null,
      faceNormalTex: faceNormalTex ?? null,
      faceRoughness: faceSpec?.roughness ?? 0.722,
      faceMetalness: faceSpec?.metalness ?? 0.0,
    };
    return resolvedSharedAtlas;
  })();
  return sharedAtlasPromise;
}

// ============================================================================
// SHARED PROCEDURAL FALLBACK + ATLAS-BACKED TEAM KIT TEXTURES (FOR FP GLOVES!)
// ============================================================================

export interface TeamKitTextures {
  jersey: THREE.Texture;
  jerseyNormal: THREE.Texture;
  pants: THREE.Texture;
  pantsNormal: THREE.Texture;
  mask: THREE.Texture;
  maskNormal: THREE.Texture;
  lens: THREE.Texture;
  gloves: THREE.Texture;
  glovesNormal: THREE.Texture;
  shoes: THREE.Texture;
  shoesNormal: THREE.Texture;
  streamed: boolean;
}

interface TeamKitEntry {
  textures: TeamKitTextures;
  listeners: Set<(tex: TeamKitTextures) => void>;
}

const teamKitCache = new Map<TeamColor, TeamKitEntry>();

function makeCanvasTexture(
  canvas: HTMLCanvasElement,
  srgb: boolean,
  repeat = false,
): THREE.CanvasTexture {
  const tex = new THREE.CanvasTexture(canvas);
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

function createNeutralDataTexture(r: number, g: number, b: number, srgb: boolean): THREE.DataTexture {
  const data = new Uint8Array([r, g, b, 255, r, g, b, 255, r, g, b, 255, r, g, b, 255]);
  const tex = new THREE.DataTexture(data, 2, 2, THREE.RGBAFormat);
  tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function makeFabricNormalCanvas(
  size: number,
  pattern: 'hex' | 'cordura' | 'polymer' | 'kevlar',
): THREE.Texture {
  if (typeof document === 'undefined') {
    return createNeutralDataTexture(128, 128, 255, false);
  }
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return createNeutralDataTexture(128, 128, 255, false);

  const img = ctx.createImageData(size, size);
  const d = img.data;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let nx = 0;
      let ny = 0;
      if (pattern === 'hex') {
        const fx = (x % 8) / 8;
        const fy = ((y + ((x >> 3) & 1) * 4) % 8) / 8;
        nx = Math.sin(fx * Math.PI * 2) * 0.24;
        ny = Math.sin(fy * Math.PI * 2) * 0.24;
      } else if (pattern === 'cordura') {
        const weave = ((x >> 2) + (y >> 2)) & 1 ? 1 : -1;
        nx = Math.sin((x % 4) * Math.PI * 0.5) * 0.18 * weave;
        ny = Math.cos((y % 4) * Math.PI * 0.5) * 0.18 * weave;
      } else if (pattern === 'kevlar') {
        const diag = ((x + y) % 6) / 6;
        nx = Math.sin(diag * Math.PI * 2) * 0.26;
        ny = Math.cos(((x - y + 600) % 6) / 6 * Math.PI * 2) * 0.22;
      } else {
        const h1 = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453;
        const h2 = Math.sin(x * 39.346 + y * 11.135) * 24634.6345;
        nx = ((h1 - Math.floor(h1)) - 0.5) * 0.14;
        ny = ((h2 - Math.floor(h2)) - 0.5) * 0.14;
      }
      const nz = Math.sqrt(Math.max(0.01, 1 - nx * nx - ny * ny));
      const idx = (y * size + x) * 4;
      d[idx] = Math.round((nx * 0.5 + 0.5) * 255);
      d[idx + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      d[idx + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      d[idx + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return makeCanvasTexture(canvas, false, true);
}

/**
 * Generates crisp 4-quadrant procedural jersey matching DP3's `default*_jersey.png` atlas layout.
 */
function makeProceduralJerseyTexture(color: RigTeamColor): THREE.Texture {
  const pal = TEAM_RGB_CSS[color];
  if (typeof document === 'undefined') {
    const c = new THREE.Color(resolveRigColorHex(color));
    return createNeutralDataTexture(Math.round(c.r * 255), Math.round(c.g * 255), Math.round(c.b * 255), true);
  }
  const s = 512;
  const canvas = document.createElement('canvas');
  canvas.width = s;
  canvas.height = s;
  const ctx = canvas.getContext('2d');
  if (!ctx) return createNeutralDataTexture(128, 128, 200, true);

  ctx.fillStyle = '#1b2028';
  ctx.fillRect(0, 0, s, s);

  ctx.fillStyle = 'rgba(255,255,255,0.035)';
  for (let y = 0; y < s; y += 8) {
    for (let x = (y % 16 === 0 ? 0 : 4); x < s; x += 8) {
      ctx.fillRect(x, y, 3, 3);
    }
  }

  // Bottom-left quadrant (canvas y: 256..512, x: 0..256): FRONT CHEST
  const chestGrad = ctx.createLinearGradient(30, 260, 226, 500);
  chestGrad.addColorStop(0, pal.bright);
  chestGrad.addColorStop(0.55, pal.main);
  chestGrad.addColorStop(1, pal.dark);
  ctx.fillStyle = chestGrad;
  ctx.beginPath();
  ctx.moveTo(48, 272);
  ctx.lineTo(208, 272);
  ctx.lineTo(232, 370);
  ctx.lineTo(188, 496);
  ctx.lineTo(68, 496);
  ctx.lineTo(24, 370);
  ctx.closePath();
  ctx.fill();

  ctx.strokeStyle = '#e5edf7';
  ctx.lineWidth = 5;
  ctx.stroke();

  ctx.fillStyle = '#191f28';
  ctx.beginPath();
  ctx.ellipse(128, 360, 56, 72, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = pal.bright;
  ctx.lineWidth = 4;
  ctx.stroke();

  ctx.fillStyle = '#eef4fb';
  ctx.font = '900 54px "Arial Black", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('dp', 128, 354);

  ctx.fillStyle = pal.main;
  for (let i = 0; i < 3; i++) {
    ctx.fillRect(92, 400 + i * 22, 72, 13);
  }

  // Top-right quadrant (canvas y: 0..256, x: 256..512): BACK PANEL
  ctx.fillStyle = pal.main;
  ctx.beginPath();
  ctx.moveTo(298, 18);
  ctx.lineTo(470, 18);
  ctx.lineTo(484, 140);
  ctx.lineTo(444, 240);
  ctx.lineTo(324, 240);
  ctx.lineTo(284, 140);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = '#dce6f2';
  ctx.lineWidth = 4;
  ctx.stroke();
  ctx.fillStyle = pal.dark;
  for (let i = -1; i <= 1; i++) {
    ctx.beginPath();
    ctx.ellipse(384 + i * 26, 134, 12, 76, 0, 0, Math.PI * 2);
    ctx.fill();
  }

  // Top-left & Bottom-right quadrants: SLEEVES + SHOULDER STRIPES
  const drawSleeve = (ox: number, oy: number) => {
    ctx.fillStyle = pal.main;
    ctx.fillRect(ox + 68, oy + 12, 120, 232);
    ctx.fillStyle = '#dfe7f2';
    ctx.fillRect(ox + 92, oy + 16, 72, 48);
    ctx.fillStyle = '#1d242e';
    ctx.fillRect(ox + 96, oy + 82, 64, 28);
    ctx.fillRect(ox + 96, oy + 128, 64, 28);
    ctx.strokeStyle = '#e5edf7';
    ctx.lineWidth = 4;
    ctx.strokeRect(ox + 68, oy + 12, 120, 232);
  };
  drawSleeve(0, 0);
  drawSleeve(256, 256);

  return makeCanvasTexture(canvas, true, false);
}

function makeProceduralPantsTexture(color: RigTeamColor): THREE.Texture {
  const pal = TEAM_RGB_CSS[color];
  if (typeof document === 'undefined') {
    return createNeutralDataTexture(32, 38, 48, true);
  }
  const s = 256;
  const canvas = document.createElement('canvas');
  canvas.width = s;
  canvas.height = s;
  const ctx = canvas.getContext('2d');
  if (!ctx) return createNeutralDataTexture(32, 38, 48, true);

  ctx.fillStyle = '#1b2029';
  ctx.fillRect(0, 0, s, s);
  ctx.fillStyle = pal.main;
  ctx.fillRect(36, 0, 68, s);
  ctx.fillRect(152, 0, 68, s);
  ctx.fillStyle = '#252c38';
  ctx.fillRect(46, 98, 52, 76);
  ctx.fillRect(158, 98, 52, 76);
  ctx.fillStyle = '#d4dde9';
  ctx.fillRect(52, 108, 40, 24);
  ctx.fillRect(164, 108, 40, 24);
  ctx.strokeStyle = '#d7e0ec';
  ctx.lineWidth = 2;
  ctx.strokeRect(36, 2, 68, s - 4);
  ctx.strokeRect(152, 2, 68, s - 4);

  return makeCanvasTexture(canvas, true, false);
}

function makeProceduralMaskTexture(color: RigTeamColor): THREE.Texture {
  const pal = TEAM_RGB_CSS[color];
  if (typeof document === 'undefined') {
    return createNeutralDataTexture(26, 30, 38, true);
  }
  const w = 512;
  const h = 256;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return createNeutralDataTexture(26, 30, 38, true);

  ctx.fillStyle = '#1c222c';
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = pal.main;
  ctx.fillRect(0, 0, w, 98);
  ctx.fillStyle = '#161b23';
  ctx.fillRect(108, 22, 296, 62);

  ctx.fillStyle = '#252c36';
  ctx.fillRect(96, 96, 320, 148);
  ctx.fillStyle = '#0a0d12';
  for (let col = -7; col <= 7; col++) {
    const x = w * 0.5 + col * 16;
    const rows = Math.abs(col) < 4 ? 3 : 2;
    for (let r = 0; r < rows; r++) {
      ctx.fillRect(x - 3, 120 + r * 30, 6, 20);
    }
  }
  for (const side of [28, w - 88]) {
    ctx.fillStyle = '#12161d';
    for (let i = 0; i < 4; i++) {
      ctx.fillRect(side + i * 14, 24, 7, 46);
    }
  }
  return makeCanvasTexture(canvas, true, false);
}

function makeProceduralLensTexture(color: RigTeamColor): THREE.Texture {
  const pal = TEAM_RGB_CSS[color];
  if (typeof document === 'undefined') {
    const c = new THREE.Color(resolveRigColorHex(color));
    return createNeutralDataTexture(Math.round(c.r * 255), Math.round(c.g * 255), Math.round(c.b * 255), true);
  }
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  if (!ctx) return createNeutralDataTexture(100, 180, 255, true);

  const grad = ctx.createLinearGradient(0, 0, 256, 128);
  grad.addColorStop(0.0, pal.dark);
  grad.addColorStop(0.32, pal.main);
  grad.addColorStop(0.55, pal.bright);
  grad.addColorStop(0.78, pal.main);
  grad.addColorStop(1.0, pal.dark);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 256, 128);

  const sheen = ctx.createLinearGradient(0, 14, 0, 62);
  sheen.addColorStop(0, 'rgba(255,255,255,0.42)');
  sheen.addColorStop(0.5, 'rgba(255,255,255,0.08)');
  sheen.addColorStop(1, 'rgba(255,255,255,0.0)');
  ctx.fillStyle = sheen;
  ctx.fillRect(0, 14, 256, 48);

  return makeCanvasTexture(canvas, true, false);
}

function makeProceduralGlovesTexture(color: RigTeamColor): THREE.Texture {
  const pal = TEAM_RGB_CSS[color];
  if (typeof document === 'undefined') {
    return createNeutralDataTexture(42, 48, 58, true);
  }
  const s = 256;
  const canvas = document.createElement('canvas');
  canvas.width = s;
  canvas.height = s;
  const ctx = canvas.getContext('2d');
  if (!ctx) return createNeutralDataTexture(42, 48, 58, true);

  ctx.fillStyle = '#242a34';
  ctx.fillRect(0, 0, s, s);
  ctx.fillStyle = pal.main;
  ctx.fillRect(16, 14, 96, 104);
  ctx.fillRect(144, 14, 96, 104);
  ctx.fillStyle = '#e5edf7';
  for (let i = 0; i < 4; i++) {
    ctx.fillRect(24 + i * 22, 48, 14, 20);
    ctx.fillRect(152 + i * 22, 48, 14, 20);
  }
  ctx.fillStyle = '#171c24';
  ctx.fillRect(0, 134, s, 122);
  ctx.strokeStyle = 'rgba(255,255,255,0.08)';
  for (let y = 144; y < s; y += 12) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(s, y);
    ctx.stroke();
  }
  return makeCanvasTexture(canvas, true, false);
}

function makeProceduralShoesTexture(color: RigTeamColor): THREE.Texture {
  const pal = TEAM_RGB_CSS[color];
  if (typeof document === 'undefined') {
    return createNeutralDataTexture(30, 34, 42, true);
  }
  const s = 256;
  const canvas = document.createElement('canvas');
  canvas.width = s;
  canvas.height = s;
  const ctx = canvas.getContext('2d');
  if (!ctx) return createNeutralDataTexture(30, 34, 42, true);

  ctx.fillStyle = '#1e242e';
  ctx.fillRect(0, 0, s, s);
  ctx.fillStyle = pal.main;
  ctx.fillRect(0, 20, s, 38);
  ctx.fillRect(0, s - 58, s, 38);
  ctx.fillStyle = '#d7e0ec';
  ctx.fillRect(0, 56, s, 8);
  ctx.fillRect(0, s - 66, s, 8);
  return makeCanvasTexture(canvas, true, false);
}

let sharedFabricNormals: {
  hex: THREE.Texture;
  cordura: THREE.Texture;
  polymer: THREE.Texture;
  kevlar: THREE.Texture;
} | null = null;

function getFallbackNormals() {
  if (!sharedFabricNormals) {
    sharedFabricNormals = {
      hex: makeFabricNormalCanvas(128, 'hex'),
      cordura: makeFabricNormalCanvas(128, 'cordura'),
      polymer: makeFabricNormalCanvas(128, 'polymer'),
      kevlar: makeFabricNormalCanvas(128, 'kevlar'),
    };
  }
  return sharedFabricNormals;
}

/**
 * Crops & team-tints a single tile (`jersey` or `gloves`) directly from the already-loaded
 * 3x2 baked single atlas (0 extra HTTP fetches!) so `models.ts` first-person gloves & sleeves
 * never trigger legacy 44 MB `/assets/pball/players/male/default*` PNG downloads!
 */
function extractTintedTileFromAtlas(
  atlas: SharedAthleteAtlas,
  part: KitPartName,
  color: TeamColor,
): { albedo: THREE.Texture; normal: THREE.Texture } | null {
  if (typeof document === 'undefined') return null;
  const aImg = atlas.albedoTex.image as CanvasImageSource & { width?: number; height?: number };
  const mImg = atlas.maskRoughTex.image as CanvasImageSource & { width?: number; height?: number };
  const nImg = atlas.normalTex.image as CanvasImageSource & { width?: number; height?: number };
  const aw = aImg?.width ?? 0;
  const ah = aImg?.height ?? 0;
  if (aw < 16 || ah < 16) return null;

  const rect = atlas.parts[part];
  const sx = Math.max(0, Math.round(rect.u0 * aw));
  const sy = Math.max(0, Math.round((1 - rect.v1) * ah));
  const sw = Math.max(1, Math.round((rect.u1 - rect.u0) * aw));
  const sh = Math.max(1, Math.round((rect.v1 - rect.v0) * ah));
  const outSize = 512;

  const albCanvas = document.createElement('canvas');
  albCanvas.width = outSize;
  albCanvas.height = outSize;
  const aCtx = albCanvas.getContext('2d');

  const maskCanvas = document.createElement('canvas');
  maskCanvas.width = outSize;
  maskCanvas.height = outSize;
  const mCtx = maskCanvas.getContext('2d');

  const normCanvas = document.createElement('canvas');
  normCanvas.width = outSize;
  normCanvas.height = outSize;
  const nCtx = normCanvas.getContext('2d');

  if (!aCtx || !mCtx || !nCtx) return null;

  aCtx.drawImage(aImg, sx, sy, sw, sh, 0, 0, outSize, outSize);
  mCtx.drawImage(mImg, sx, sy, sw, sh, 0, 0, outSize, outSize);
  nCtx.drawImage(nImg, sx, sy, sw, sh, 0, 0, outSize, outSize);

  const aData = aCtx.getImageData(0, 0, outSize, outSize);
  const mData = mCtx.getImageData(0, 0, outSize, outSize).data;
  const px = aData.data;

  // Match GPU TSL linear team tinting (`baseRgb * uTeamColor * 1.18`) in exact sRGB->Linear->sRGB space
  const teamCol = new THREE.Color(TEAM_HEX[color]);
  const tr = teamCol.r * 1.18;
  const tg = teamCol.g * 1.18;
  const tb = teamCol.b * 1.18;
  const inv255 = 1 / 255;

  for (let i = 0; i < px.length; i += 4) {
    const mask = mData[i] * inv255;
    if (mask <= 0.004) continue;
    const invM = 1 - mask;
    const sr = px[i] * inv255;
    const sg = px[i + 1] * inv255;
    const sb = px[i + 2] * inv255;
    const lr = Math.pow(sr, 2.2);
    const lg = Math.pow(sg, 2.2);
    const lb = Math.pow(sb, 2.2);
    const outR = Math.min(1, lr * invM + lr * tr * mask);
    const outG = Math.min(1, lg * invM + lg * tg * mask);
    const outB = Math.min(1, lb * invM + lb * tb * mask);
    px[i] = Math.round(Math.pow(outR, 1 / 2.2) * 255);
    px[i + 1] = Math.round(Math.pow(outG, 1 / 2.2) * 255);
    px[i + 2] = Math.round(Math.pow(outB, 1 / 2.2) * 255);
    px[i + 3] = 255;
  }
  aCtx.putImageData(aData, 0, 0);

  return {
    albedo: makeCanvasTexture(albCanvas, true, false),
    normal: makeCanvasTexture(normCanvas, false, false),
  };
}

/**
 * Returns immediately usable procedural PBR kit textures for `color` while upgrading
 * transparently from the single 270 KB baked `/.cache/char/` atlas (zero legacy 44 MB PNG fetches!),
 * or falling back to read-only `/assets/pball/players/male/default{r,b,p,y}_*.png` when unbaked.
 * Used directly by `models.ts` for first-person gloves & jersey sleeves!
 */
export function acquireTeamKitTextures(
  color: TeamColor,
  onUpgrade?: (tex: TeamKitTextures) => void,
): TeamKitTextures {
  let entry = teamKitCache.get(color);
  if (!entry) {
    const norms = getFallbackNormals();
    const textures: TeamKitTextures = {
      jersey: makeProceduralJerseyTexture(color),
      jerseyNormal: norms.hex,
      pants: makeProceduralPantsTexture(color),
      pantsNormal: norms.cordura,
      mask: makeProceduralMaskTexture(color),
      maskNormal: norms.polymer,
      lens: makeProceduralLensTexture(color),
      gloves: makeProceduralGlovesTexture(color),
      glovesNormal: norms.kevlar,
      shoes: makeProceduralShoesTexture(color),
      shoesNormal: norms.cordura,
      streamed: false,
    };
    entry = { textures, listeners: new Set() };
    teamKitCache.set(color, entry);

    // Prefer single baked 270 KB atlas (zero legacy PNG downloads!); fallback to raw PNGs only if unbaked
    void loadSharedAthleteAtlas().then(async (atlas) => {
      if (atlas) {
        const jTile = extractTintedTileFromAtlas(atlas, 'jersey', color);
        const gTile = extractTintedTileFromAtlas(atlas, 'gloves', color);
        let changed = false;
        if (jTile) {
          entry!.textures.jersey = jTile.albedo;
          entry!.textures.jerseyNormal = jTile.normal;
          changed = true;
        }
        if (gTile) {
          entry!.textures.gloves = gTile.albedo;
          entry!.textures.glovesNormal = gTile.normal;
          changed = true;
        }
        entry!.textures.streamed = changed;
        if (changed) {
          for (const cb of entry!.listeners) cb(entry!.textures);
        }
        return;
      }

      // Unbaked fallback: stream raw read-only DP3 player PNGs
      const code = TEAM_CODE[color];
      const base = `players/male/default${code}`;
      const [j, jn, p, pn, m, mn, l, g, gn, s, sn] = await Promise.all([
        loadDp3AssetTexture(`${base}_jersey.png`, true),
        loadDp3AssetTexture(`${base}_jersey_n.png`, false),
        loadDp3AssetTexture(`${base}_pants.png`, true),
        loadDp3AssetTexture(`${base}_pants_n.png`, false),
        loadDp3AssetTexture(`${base}_mask.png`, true),
        loadDp3AssetTexture(`${base}_mask_n.png`, false),
        loadDp3AssetTexture(`${base}_lens.png`, true),
        loadDp3AssetTexture(`${base}_gloves.png`, true),
        loadDp3AssetTexture(`${base}_gloves_n.png`, false),
        loadDp3AssetTexture(`${base}_shoes.png`, true),
        loadDp3AssetTexture(`${base}_shoes_n.png`, false),
      ]);
      let changed = false;
      if (j) { entry!.textures.jersey = j; changed = true; }
      if (jn) { entry!.textures.jerseyNormal = jn; changed = true; }
      if (p) { entry!.textures.pants = p; changed = true; }
      if (pn) { entry!.textures.pantsNormal = pn; changed = true; }
      if (m) { entry!.textures.mask = m; changed = true; }
      if (mn) { entry!.textures.maskNormal = mn; changed = true; }
      if (l) { entry!.textures.lens = l; changed = true; }
      if (g) { entry!.textures.gloves = g; changed = true; }
      if (gn) { entry!.textures.glovesNormal = gn; changed = true; }
      if (s) { entry!.textures.shoes = s; changed = true; }
      if (sn) { entry!.textures.shoesNormal = sn; changed = true; }
      entry!.textures.streamed = changed;
      if (changed) {
        for (const cb of entry!.listeners) cb(entry!.textures);
      }
    });
  }

  if (onUpgrade) {
    entry.listeners.add(onUpgrade);
  }
  return entry.textures;
}

// ============================================================================
// SCULPTED ANATOMY GEOMETRY BUILDERS (MERGED ONCE GLOBALLY FOR LOW DRAW CALLS!)
// ============================================================================

function remapGeometryUvs(
  geom: THREE.BufferGeometry,
  u0: number,
  v0: number,
  u1: number,
  v1: number,
): THREE.BufferGeometry {
  const attr = geom.getAttribute('uv');
  if (!attr) return geom;
  const du = u1 - u0;
  const dv = v1 - v0;
  for (let i = 0; i < attr.count; i++) {
    attr.setXY(i, u0 + attr.getX(i) * du, v0 + attr.getY(i) * dv);
  }
  attr.needsUpdate = true;
  return geom;
}

function mergeNormalizedGeometries(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const expanded: THREE.BufferGeometry[] = [];
  let totalVerts = 0;
  for (let i = 0; i < parts.length; i++) {
    const g = parts[i].index ? parts[i].toNonIndexed() : parts[i];
    if (!g.getAttribute('normal')) g.computeVertexNormals();
    const pos = g.getAttribute('position');
    totalVerts += pos.count;
    expanded.push(g);
  }

  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const uvs = new Float32Array(totalVerts * 2);

  let cursor = 0;
  for (let i = 0; i < expanded.length; i++) {
    const g = expanded[i];
    const pos = g.getAttribute('position');
    const norm = g.getAttribute('normal');
    const uvAttr = g.getAttribute('uv');
    const n = pos.count;
    for (let v = 0; v < n; v++) {
      const p3 = (cursor + v) * 3;
      const p2 = (cursor + v) * 2;
      positions[p3] = pos.getX(v);
      positions[p3 + 1] = pos.getY(v);
      positions[p3 + 2] = pos.getZ(v);
      normals[p3] = norm.getX(v);
      normals[p3 + 1] = norm.getY(v);
      normals[p3 + 2] = norm.getZ(v);
      if (uvAttr) {
        uvs[p2] = uvAttr.getX(v);
        uvs[p2 + 1] = uvAttr.getY(v);
      }
    }
    cursor += n;
  }

  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  merged.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  merged.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  merged.computeBoundingBox();
  merged.computeBoundingSphere();
  return merged;
}

/**
 * Sculpted athletic tournament paintball torso + angled padded shoulder armor + collar.
 * Front maps cleanly left-to-right onto `default*_jersey` chest (unmirrored `dp` logo!),
 * back onto spine ribs, shoulder pads onto white/silver tournament sleeve stripes.
 */
function buildSculptedTorsoGeometry(): THREE.BufferGeometry {
  const rings = [
    { y: 0.0, rx: 0.165, rzFront: 0.115, rzBack: 0.115, zOff: 0.0 },
    { y: 0.1, rx: 0.16, rzFront: 0.12, rzBack: 0.118, zOff: 0.0 },
    { y: 0.22, rx: 0.185, rzFront: 0.138, rzBack: 0.132, zOff: -0.004 },
    { y: 0.36, rx: 0.225, rzFront: 0.155, rzBack: 0.142, zOff: -0.008 },
    { y: 0.48, rx: 0.235, rzFront: 0.145, rzBack: 0.135, zOff: -0.005 },
    { y: 0.545, rx: 0.145, rzFront: 0.105, rzBack: 0.105, zOff: 0.0 },
    { y: 0.575, rx: 0.088, rzFront: 0.088, rzBack: 0.088, zOff: 0.0 },
  ];

  const segs = 20;
  const posList: number[] = [];
  const uvList: number[] = [];

  const buildHalf = (isFront: boolean) => {
    const halfSegs = segs / 2;
    const gridPos: [number, number, number][][] = [];
    const gridUv: [number, number][][] = [];

    for (let r = 0; r < rings.length; r++) {
      const ring = rings[r];
      const vFrac = r / (rings.length - 1);
      const rowPos: [number, number, number][] = [];
      const rowUv: [number, number][] = [];
      for (let s = 0; s <= halfSegs; s++) {
        const uFrac = s / halfSegs;
        const ang = isFront ? -uFrac * Math.PI : Math.PI - uFrac * Math.PI;
        const cx = Math.cos(ang);
        const sz = Math.sin(ang);
        const pecBoost = isFront && r === 3 ? 1.0 + 0.08 * Math.sin(uFrac * Math.PI) : 1.0;
        const rz = (sz < 0 ? ring.rzFront : ring.rzBack) * pecBoost;
        const px = cx * ring.rx;
        const py = ring.y;
        const pz = sz * rz + ring.zOff;
        rowPos.push([px, py, pz]);

        if (isFront) {
          // Map cleanly left-to-right onto DP3 front chest (`u: 0.08..0.48, v: 0.03..0.48`) so `dp` reads unmirrored
          rowUv.push([0.08 + uFrac * 0.4, 0.03 + vFrac * 0.45]);
        } else {
          // Map cleanly onto DP3 back panel (`u: 0.54..0.96, v: 0.52..0.97`)
          rowUv.push([0.54 + uFrac * 0.42, 0.52 + vFrac * 0.45]);
        }
      }
      gridPos.push(rowPos);
      gridUv.push(rowUv);
    }

    for (let r = 0; r < rings.length - 1; r++) {
      for (let s = 0; s < halfSegs; s++) {
        const a = gridPos[r][s];
        const b = gridPos[r][s + 1];
        const c = gridPos[r + 1][s + 1];
        const d = gridPos[r + 1][s];
        const ua = gridUv[r][s];
        const ub = gridUv[r][s + 1];
        const uc = gridUv[r + 1][s + 1];
        const ud = gridUv[r + 1][s];

        // Outward CCW winding (front chest -> -Z, back spine -> +Z)
        posList.push(...a, ...b, ...c, ...a, ...c, ...d);
        uvList.push(...ua, ...ub, ...uc, ...ua, ...uc, ...ud);
      }
    }
  };

  buildHalf(true);
  buildHalf(false);

  const torsoCore = new THREE.BufferGeometry();
  torsoCore.setAttribute('position', new THREE.Float32BufferAttribute(posList, 3));
  torsoCore.setAttribute('uv', new THREE.Float32BufferAttribute(uvList, 2));
  torsoCore.computeVertexNormals();

  const parts: THREE.BufferGeometry[] = [torsoCore];
  for (const side of [-1, 1]) {
    const pad = new THREE.SphereGeometry(0.112, 12, 10);
    pad.scale(0.95, 0.78, 1.12);
    pad.rotateZ(side * -0.26);
    pad.translate(side * 0.245, 0.455, -0.008);
    remapGeometryUvs(pad, 0.6, 0.06, 0.92, 0.44);
    parts.push(pad);
  }

  const collar = new THREE.CylinderGeometry(0.088, 0.105, 0.055, 14);
  collar.translate(0, 0.585, 0);
  remapGeometryUvs(collar, 0.22, 0.42, 0.36, 0.48);
  parts.push(collar);

  return mergeNormalizedGeometries(parts);
}

function buildHarnessBeltGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const waistBand = new THREE.CylinderGeometry(0.184, 0.186, 0.13, 18);
  waistBand.scale(1.0, 1.0, 0.78);
  waistBand.translate(0, 0.075, 0.02);
  parts.push(waistBand);

  const packBody = new THREE.BoxGeometry(0.36, 0.175, 0.105);
  packBody.translate(0, 0.095, 0.155);
  parts.push(packBody);

  const xOffs = [-0.128, -0.043, 0.043, 0.128];
  const tilts = [0.16, 0.05, -0.05, -0.16];
  for (let i = 0; i < 4; i++) {
    const sleeve = new THREE.CylinderGeometry(0.039, 0.036, 0.155, 10);
    sleeve.rotateZ(tilts[i]);
    sleeve.translate(xOffs[i], 0.095, 0.198);
    parts.push(sleeve);
  }
  return mergeNormalizedGeometries(parts);
}

function buildPodsGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const xOffs = [-0.128, -0.043, 0.043, 0.128];
  const tilts = [0.16, 0.05, -0.05, -0.16];
  for (let i = 0; i < 4; i++) {
    const tube = new THREE.CylinderGeometry(0.034, 0.031, 0.235, 10);
    tube.rotateZ(tilts[i]);
    tube.translate(xOffs[i], 0.092, 0.205);
    parts.push(tube);

    const lid = new THREE.CylinderGeometry(0.037, 0.035, 0.026, 10);
    lid.rotateZ(tilts[i]);
    lid.translate(xOffs[i] - Math.sin(tilts[i]) * 0.12, 0.092 + Math.cos(tilts[i]) * 0.12, 0.205);
    parts.push(lid);
  }
  return mergeNormalizedGeometries(parts);
}

function buildMaskShellGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];

  const cranium = new THREE.SphereGeometry(0.155, 16, 12);
  cranium.scale(0.96, 1.06, 1.06);
  cranium.translate(0, 0.145, 0.012);
  remapGeometryUvs(cranium, 0.34, 0.78, 0.66, 0.96);
  parts.push(cranium);

  const strap = new THREE.CylinderGeometry(0.158, 0.158, 0.048, 16, 1, true, -Math.PI * 0.62, Math.PI * 1.24);
  strap.translate(0, 0.155, 0.014);
  remapGeometryUvs(strap, 0.36, 0.04, 0.64, 0.18);
  parts.push(strap);

  const brow = new THREE.CylinderGeometry(0.166, 0.178, 0.042, 16, 1, false, Math.PI * 0.62, Math.PI * 0.76);
  brow.rotateX(-0.16);
  brow.translate(0, 0.226, -0.028);
  remapGeometryUvs(brow, 0.26, 0.72, 0.74, 0.88);
  parts.push(brow);

  const jaw = new THREE.CylinderGeometry(0.152, 0.105, 0.132, 16, 3, false, Math.PI * 0.56, Math.PI * 0.88);
  const jPos = jaw.getAttribute('position');
  for (let i = 0; i < jPos.count; i++) {
    const x = jPos.getX(i);
    const y = jPos.getY(i);
    const z = jPos.getZ(i);
    const centerFactor = Math.max(0, 1 - Math.abs(x) / 0.15);
    const chinPinch = y < 0 ? 1 + (y / 0.066) * 0.15 : 1;
    jPos.setXYZ(i, x * chinPinch, y - centerFactor * 0.015, z - centerFactor * 0.048);
  }
  jaw.computeVertexNormals();
  jaw.translate(0, 0.048, -0.025);
  remapGeometryUvs(jaw, 0.22, 0.24, 0.78, 0.64);
  parts.push(jaw);

  for (const side of [-1, 1]) {
    const ear = new THREE.BoxGeometry(0.036, 0.115, 0.135);
    ear.rotateY(side * 0.22);
    ear.rotateZ(side * 0.12);
    ear.translate(side * 0.148, 0.105, -0.008);
    remapGeometryUvs(ear, side < 0 ? 0.02 : 0.78, 0.66, side < 0 ? 0.22 : 0.98, 0.95);
    parts.push(ear);
  }

  return mergeNormalizedGeometries(parts);
}

function buildVisorLensGeometry(): THREE.BufferGeometry {
  const lens = new THREE.CylinderGeometry(
    0.162,
    0.158,
    0.094,
    18,
    4,
    false,
    Math.PI * 0.62,
    Math.PI * 0.76,
  );
  const pos = lens.getAttribute('position');
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const center = Math.max(0, 1 - Math.abs(x) / 0.16);
    const bulge = 1 + 0.055 * (1 - (y / 0.047) * (y / 0.047));
    const noseCut = y < -0.022 ? center * 0.016 : 0;
    pos.setXYZ(i, x * bulge, y + noseCut, z * bulge - center * 0.016);
  }
  lens.computeVertexNormals();
  lens.translate(0, 0.152, -0.022);
  remapGeometryUvs(lens, 0.06, 0.14, 0.94, 0.86);
  return lens;
}

function buildUpperArmGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const bicep = new THREE.CylinderGeometry(0.064, 0.053, 0.26, 12);
  bicep.translate(0, -0.135, 0);
  remapGeometryUvs(bicep, 0.18, 0.56, 0.48, 0.96);
  parts.push(bicep);

  const elbowPad = new THREE.SphereGeometry(0.056, 10, 8);
  elbowPad.scale(0.96, 1.05, 1.08);
  elbowPad.translate(0, -0.265, 0.008);
  remapGeometryUvs(elbowPad, 0.24, 0.62, 0.42, 0.8);
  parts.push(elbowPad);

  return mergeNormalizedGeometries(parts);
}

function buildForearmGloveGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const forearm = new THREE.CylinderGeometry(0.051, 0.04, 0.195, 10);
  forearm.translate(0, -0.098, 0);
  remapGeometryUvs(forearm, 0.12, 0.06, 0.44, 0.44);
  parts.push(forearm);

  const cuff = new THREE.CylinderGeometry(0.044, 0.044, 0.036, 10);
  cuff.translate(0, -0.195, 0);
  remapGeometryUvs(cuff, 0.12, 0.54, 0.44, 0.68);
  parts.push(cuff);

  const palm = new THREE.BoxGeometry(0.066, 0.072, 0.082);
  palm.translate(0, -0.242, -0.01);
  remapGeometryUvs(palm, 0.08, 0.54, 0.44, 0.96);
  parts.push(palm);

  const knuckles = new THREE.SphereGeometry(0.04, 10, 8);
  knuckles.scale(0.95, 0.72, 1.12);
  knuckles.translate(0, -0.264, -0.025);
  remapGeometryUvs(knuckles, 0.56, 0.58, 0.92, 0.96);
  parts.push(knuckles);

  return mergeNormalizedGeometries(parts);
}

function buildThighGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const hipCap = new THREE.SphereGeometry(0.092, 10, 8);
  hipCap.scale(0.95, 0.88, 1.02);
  remapGeometryUvs(hipCap, 0.14, 0.74, 0.42, 0.96);
  parts.push(hipCap);

  const quad = new THREE.CylinderGeometry(0.092, 0.072, 0.35, 12);
  quad.translate(0, -0.175, 0);
  remapGeometryUvs(quad, 0.14, 0.34, 0.44, 0.96);
  parts.push(quad);

  const kneePad = new THREE.SphereGeometry(0.074, 10, 8);
  kneePad.scale(0.95, 1.14, 1.08);
  kneePad.translate(0, -0.355, -0.016);
  remapGeometryUvs(kneePad, 0.16, 0.36, 0.4, 0.62);
  parts.push(kneePad);

  return mergeNormalizedGeometries(parts);
}

function buildShinGeometry(): THREE.BufferGeometry {
  const calf = new THREE.CylinderGeometry(0.068, 0.054, 0.315, 12);
  calf.translate(0, -0.155, 0.004);
  remapGeometryUvs(calf, 0.56, 0.04, 0.86, 0.58);
  return calf;
}

function buildCleatGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const ankle = new THREE.CylinderGeometry(0.054, 0.058, 0.06, 10);
  ankle.translate(0, -0.01, 0.005);
  remapGeometryUvs(ankle, 0.1, 0.1, 0.4, 0.45);
  parts.push(ankle);

  const shoeUpper = new THREE.BoxGeometry(0.098, 0.068, 0.215);
  shoeUpper.translate(0, -0.024, -0.048);
  remapGeometryUvs(shoeUpper, 0.08, 0.06, 0.92, 0.42);
  parts.push(shoeUpper);

  const toe = new THREE.SphereGeometry(0.052, 10, 8);
  toe.scale(0.94, 0.64, 1.28);
  toe.translate(0, -0.032, -0.145);
  remapGeometryUvs(toe, 0.18, 0.72, 0.82, 0.96);
  parts.push(toe);

  const sole = new THREE.BoxGeometry(0.104, 0.018, 0.248);
  sole.translate(0, -0.051, -0.058);
  remapGeometryUvs(sole, 0.3, 0.44, 0.7, 0.6);
  parts.push(sole);

  return mergeNormalizedGeometries(parts);
}

interface SharedRigGeometries {
  torso: THREE.BufferGeometry;
  harnessBelt: THREE.BufferGeometry;
  pods: THREE.BufferGeometry;
  maskShell: THREE.BufferGeometry;
  visorLens: THREE.BufferGeometry;
  upperArm: THREE.BufferGeometry;
  forearmGlove: THREE.BufferGeometry;
  thigh: THREE.BufferGeometry;
  shin: THREE.BufferGeometry;
  cleat: THREE.BufferGeometry;
  flagPole: THREE.BufferGeometry;
  flagCollar: THREE.BufferGeometry;
  flagFinial: THREE.BufferGeometry;
  flagCloth: THREE.BufferGeometry;
}

let cachedGeoms: SharedRigGeometries | null = null;

function getSharedRigGeometries(): SharedRigGeometries {
  if (!cachedGeoms) {
    cachedGeoms = {
      torso: buildSculptedTorsoGeometry(),
      harnessBelt: buildHarnessBeltGeometry(),
      pods: buildPodsGeometry(),
      maskShell: buildMaskShellGeometry(),
      visorLens: buildVisorLensGeometry(),
      upperArm: buildUpperArmGeometry(),
      forearmGlove: buildForearmGloveGeometry(),
      thigh: buildThighGeometry(),
      shin: buildShinGeometry(),
      cleat: buildCleatGeometry(),
      flagPole: new THREE.CylinderGeometry(0.022, 0.022, 1.25, 10),
      flagCollar: new THREE.CylinderGeometry(0.032, 0.025, 0.044, 10),
      flagFinial: new THREE.SphereGeometry(0.036, 10, 8),
      flagCloth: new THREE.PlaneGeometry(0.76, 0.46, 10, 4),
    };
  }
  return cachedGeoms;
}

// ============================================================================
// UNIFIED SINGLE-ATLAS TSL PHYSICAL MATERIALS (GPU TEAM-TINT + 8 WET-TO-DRY HITS!)
// ============================================================================

export interface PaintHitUniforms {
  /** 8 slots: `xyz = rest-pose (or limb-local) impact pos`, `w = splat radius (m)` */
  pos: ReturnType<typeof uniform<THREE.Vector4>>[];
  /** 8 slots: `xyz = linear RGB pigment`, `w = active (0 | 1)` */
  col: ReturnType<typeof uniform<THREE.Vector4>>[];
  /** 8 slots: `x = wetness (1..0)`, `y = gravity drip length (m)`, `z = sin(seed)`, `w = cos(seed)` */
  meta: ReturnType<typeof uniform<THREE.Vector4>>[];
  /** Optional 8-slot zone filter code (`0=torso, 1=head, 2=arm_l, 3=arm_r, 4=leg`) for procedural limbs */
  zone?: ReturnType<typeof uniform<number>>[];
}

function createPaintHitUniforms(withZones: boolean): PaintHitUniforms {
  const pos: ReturnType<typeof uniform<THREE.Vector4>>[] = [];
  const col: ReturnType<typeof uniform<THREE.Vector4>>[] = [];
  const meta: ReturnType<typeof uniform<THREE.Vector4>>[] = [];
  const zone: ReturnType<typeof uniform<number>>[] | undefined = withZones ? [] : undefined;
  for (let i = 0; i < MAX_CHARACTER_PAINT_HITS; i++) {
    pos.push(uniform(new THREE.Vector4(0, 0, 0, 0)));
    col.push(uniform(new THREE.Vector4(1, 0, 0, 0)));
    meta.push(uniform(new THREE.Vector4(0, 0, 0, 1)));
    if (zone) zone.push(uniform(-1));
  }
  return { pos, col, meta, zone };
}

// Reusable TSL shader function emitted ONCE in WGSL & GLSL (keeps 8-slot fragment shader compact & fast-compiling!)
const evalOrganicSplatMaskFn = Fn(
  ([p, uPos, uMeta]: [
    ReturnType<typeof vec3>,
    ReturnType<typeof vec4>,
    ReturnType<typeof vec4>,
  ]) => {
    const d = p.sub(uPos.xyz);
    const dist = length(d);
    const rad = max(uPos.w, float(0.0001));

    // Rotate horizontal coordinates by per-slot `(cosSeed, sinSeed)` for unique organic splat shapes
    const rx = d.x.mul(uMeta.w).sub(d.z.mul(uMeta.z));
    const rz = d.x.mul(uMeta.z).add(d.z.mul(uMeta.w));
    const ry = d.y;

    const invDist = float(1.0).div(max(dist, float(0.0005)));
    const ux = rx.mul(invDist);
    const uy = ry.mul(invDist);
    const uz = rz.mul(invDist);

    // Jagged multi-frequency splatter lobes
    const lobe = float(1.0)
      .add(sin(ux.mul(7.0).add(uy.mul(5.0))).mul(cos(uz.mul(6.0).sub(uy.mul(4.0)))).mul(0.26))
      .add(sin(ux.mul(17.0).sub(uz.mul(13.0)).add(uy.mul(11.0))).mul(0.11));
    const coreMask = float(1.0).sub(smoothstep(rad.mul(0.56), rad.mul(lobe), dist));

    // Crisp micro-satellite specks just outside the splat rim
    const satRing = abs(dist.sub(rad.mul(1.26)));
    const satWave = sin(ux.mul(13.0).add(uz.mul(9.0))).mul(cos(uy.mul(15.0).sub(ux.mul(7.0))));
    const satMask = smoothstep(float(0.68), float(0.88), satWave)
      .mul(float(1.0).sub(smoothstep(rad.mul(0.08), rad.mul(0.24), satRing)))
      .mul(0.88);

    // Downward `-Y` rest-pose gravity drip streak elongating while wet (~2.5s)
    const dripLen = max(uMeta.y, float(0.0001));
    const below = clamp(ry.negate().div(dripLen), float(0.0), float(1.0));
    const isBelow = smoothstep(float(0.014), float(-0.014), ry);
    const meander = sin(below.mul(7.5).add(uMeta.z.mul(4.0))).mul(rad.mul(0.09));
    const dripHoriz = length(vec2(rx.sub(meander), rz));
    const dripWidth = rad.mul(
      mix(float(0.24), float(0.13), below).add(smoothstep(float(0.76), float(0.95), below).mul(0.07)),
    );
    const dripMask = isBelow
      .mul(float(1.0).sub(smoothstep(float(0.85), float(1.0), below)))
      .mul(float(1.0).sub(smoothstep(dripWidth.mul(0.45), dripWidth, dripHoriz)))
      .mul(smoothstep(float(0.002), float(0.015), uMeta.y));

    return clamp(max(max(coreMask, satMask), dripMask), float(0.0), float(1.0));
  },
).setLayout({
  name: 'dp3EvalOrganicSplatMask',
  type: 'float',
  inputs: [
    { name: 'p', type: 'vec3' },
    { name: 'uPos', type: 'vec4' },
    { name: 'uMeta', type: 'vec4' },
  ],
});

const evalSplatWetWeightFn = Fn(
  ([p, uPos, uMeta]: [
    ReturnType<typeof vec3>,
    ReturnType<typeof vec4>,
    ReturnType<typeof vec4>,
  ]) => {
    const d = p.sub(uPos.xyz);
    const rad = max(uPos.w, float(0.0001));
    const coreW = float(1.0).sub(smoothstep(rad.mul(0.45), rad.mul(1.45), length(d)));
    const dripLen = max(uMeta.y, float(0.0001));
    const below = clamp(d.y.negate().div(dripLen), float(0.0), float(1.0));
    const dripW = smoothstep(float(0.015), float(-0.015), d.y)
      .mul(float(1.0).sub(smoothstep(float(0.85), float(1.0), below)))
      .mul(float(1.0).sub(smoothstep(rad.mul(0.1), rad.mul(0.32), length(vec2(d.x, d.z)))))
      .mul(smoothstep(float(0.002), float(0.015), uMeta.y));
    return max(coreW, dripW);
  },
).setLayout({
  name: 'dp3EvalSplatWetWeight',
  type: 'float',
  inputs: [
    { name: 'p', type: 'vec3' },
    { name: 'uPos', type: 'vec4' },
    { name: 'uMeta', type: 'vec4' },
  ],
});

/**
 * Shared branchless 8-slot organic paint-splat TSL evaluator (100% WebGPU WGSL + WebGL2 GLSL safe,
 * ZERO `If(...)` statements!):
 * - Deterministic per-slot rotated multi-frequency splatter lobes
 * - Micro-satellite droplets scattered outside main splat rim
 * - Downward `-Y` rest-pose gravity drip streak elongating over first `2.5s` while wet
 * - Per-pixel accumulated `paintRgb`, `coverage`, and `wetness` (`1.0` glossy wet -> `0.0` matte dried over `12s`)!
 */
function buildOrganicPaintHitNodes(
  samplePosNode: ReturnType<typeof vec3>,
  hits: PaintHitUniforms,
  zoneFilterCode?: number,
) {
  const evalColorCov = Fn(() => {
    let paintRgb = vec3(0.0, 0.0, 0.0);
    let maxCov = float(0.0);
    for (let i = 0; i < MAX_CHARACTER_PAINT_HITS; i++) {
      let m = evalOrganicSplatMaskFn(samplePosNode, hits.pos[i], hits.meta[i]).mul(hits.col[i].w);
      if (zoneFilterCode !== undefined && hits.zone) {
        const zoneMatch = float(1.0).sub(
          clamp(abs(hits.zone[i].sub(float(zoneFilterCode))).mul(2.0), float(0.0), float(1.0)),
        );
        m = m.mul(zoneMatch);
      }
      paintRgb = mix(paintRgb, hits.col[i].xyz, m);
      maxCov = max(maxCov, m);
    }
    return vec4(paintRgb, clamp(maxCov, float(0.0), float(1.0)));
  });

  const evalWetness = Fn(() => {
    let wetAccum = float(0.0);
    let wSum = float(0.0);
    for (let i = 0; i < MAX_CHARACTER_PAINT_HITS; i++) {
      let w = evalSplatWetWeightFn(samplePosNode, hits.pos[i], hits.meta[i]).mul(hits.col[i].w);
      if (zoneFilterCode !== undefined && hits.zone) {
        const zoneMatch = float(1.0).sub(
          clamp(abs(hits.zone[i].sub(float(zoneFilterCode))).mul(2.0), float(0.0), float(1.0)),
        );
        w = w.mul(zoneMatch);
      }
      wetAccum = wetAccum.add(w.mul(hits.meta[i].x));
      wSum = wSum.add(w);
    }
    return clamp(wetAccum.div(max(wSum, float(0.0001))), float(0.0), float(1.0));
  });

  return {
    colorCov: evalColorCov(),
    wetness: evalWetness(),
  };
}

interface KitPartMaterialHandle {
  part: KitPartName;
  material: THREE.MeshPhysicalNodeMaterial;
  albedoNode: ReturnType<typeof texture>;
  maskRoughNode: ReturnType<typeof texture>;
  normalTexNode: ReturnType<typeof texture> | null;
  uTeamColor: ReturnType<typeof uniform<THREE.Color>>;
  uUvRect: ReturnType<typeof uniform<THREE.Vector4>>;
  uAtlasMode: ReturnType<typeof uniform<number>>;
  uVisRimBoost: ReturnType<typeof uniform<number>>;
}

/**
 * Builds a single-atlas-capable WebGPU/WebGL2 TSL `MeshPhysicalNodeMaterial` supporting:
 * 1. Seamless zero-recompile upgrade from standalone procedural / per-team textures (`uAtlasMode = 0`)
 *    to the shared 3x2 baked character atlas (`uAtlasMode = 1`, `uUvRect = [u0, v0, du, dv]`).
 * 2. Pixel-accurate GPU team tinting driven by `maskRough.r` + DP3 roughness/metalness.
 * 3. Subtle competitive Fresnel rim readability + 8 zone-anchored wet-to-dry organic paint-splat slots!
 */
function createKitPartMaterial(opts: {
  part: KitPartName;
  initialAlbedo: THREE.Texture;
  initialNormal: THREE.Texture | null;
  normalScale: number;
  teamHex: number;
  baseRoughness: number;
  baseMetalness: number;
  baseClearcoat: number;
  baseClearcoatRoughness: number;
  baseEmissive: number;
  rimStrength: number;
  iridescence?: number;
  minTeamTint?: number;
  tintBoost?: number;
  minAtlasMetalness?: number;
  localOffset?: [number, number, number];
  zoneCode?: number;
  hits?: PaintHitUniforms;
}): KitPartMaterialHandle {
  const mat = new THREE.MeshPhysicalNodeMaterial({
    roughness: opts.baseRoughness,
    metalness: opts.baseMetalness,
    clearcoat: opts.baseClearcoat,
    clearcoatRoughness: opts.baseClearcoatRoughness,
    iridescence: opts.iridescence ?? 0,
    iridescenceIOR: 1.45,
    envMapIntensity: opts.iridescence ? 1.35 : 0.92,
    depthTest: true,
  });

  const uUvRect = uniform(new THREE.Vector4(0, 0, 1, 1));
  const uAtlasMode = uniform(0.0);
  const uTeamColor = uniform(new THREE.Color(opts.teamHex));
  const uVisRimBoost = uniform(0.0);

  // Sub-rect atlas UV (identity `[0,0,1,1]` in fallback mode -> exact `[u0,v0,du,dv]` in single-atlas mode!)
  const sampleUv = uv().mul(uUvRect.zw).add(uUvRect.xy);

  const albedoNode = texture(opts.initialAlbedo, sampleUv);
  const maskRoughNode = texture(PLACEHOLDER_MASK_ROUGH, sampleUv);
  const normalTexNode = opts.initialNormal ? texture(opts.initialNormal, sampleUv) : null;

  if (normalTexNode) {
    mat.normalNode = normalMap(normalTexNode.rgb, vec2(opts.normalScale, opts.normalScale));
  }

  const minTeamTint = opts.minTeamTint ?? 0.0;
  const tintBoost = opts.tintBoost ?? 1.18;
  const minAtlasMetalness = opts.minAtlasMetalness ?? opts.baseMetalness;

  // Compute GPU team-tinted kit albedo + extracted DP3 roughness/metalness when single atlas is active
  const evalKitRgb = Fn(() => {
    const baseRgb = albedoNode.rgb;
    const rawMask = maskRoughNode.r;
    const effMask = minTeamTint > 0 ? max(rawMask, float(minTeamTint)) : rawMask;
    const tinted = baseRgb.mul(uTeamColor).mul(float(tintBoost));
    return mix(baseRgb, tinted, effMask.mul(uAtlasMode));
  });

  const kitRoughNode = mix(
    float(opts.baseRoughness),
    clamp(maskRoughNode.g, float(0.07), float(0.94)),
    uAtlasMode,
  );
  const kitMetalNode = mix(
    float(opts.baseMetalness),
    max(float(minAtlasMetalness), maskRoughNode.b),
    uAtlasMode,
  );
  mat.metalnessNode = kitMetalNode;

  if (opts.hits) {
    const off = opts.localOffset ?? [0, 0, 0];
    const sampleP = positionLocal.add(vec3(off[0], off[1], off[2]));
    const { colorCov: hitEval, wetness: hitWet } = buildOrganicPaintHitNodes(
      sampleP,
      opts.hits,
      opts.zoneCode,
    );

    mat.colorNode = Fn(() => {
      const kitRgb = evalKitRgb();
      const paintPigment = hitEval.xyz.mul(mix(float(1.02), float(1.16), hitWet));
      return mix(kitRgb, paintPigment, hitEval.w);
    })();

    mat.roughnessNode = mix(kitRoughNode, mix(float(0.5), float(0.08), hitWet), hitEval.w);
    mat.clearcoatNode = mix(float(opts.baseClearcoat), mix(float(0.18), float(1.0), hitWet), hitEval.w);
    mat.clearcoatRoughnessNode = mix(
      float(opts.baseClearcoatRoughness),
      mix(float(0.42), float(0.04), hitWet),
      hitEval.w,
    );

    mat.emissiveNode = Fn(() => {
      const viewDir = positionViewDirection;
      const viewNorm = normalView;
      const ndotv = clamp(abs(dot(viewNorm, viewDir)), float(0.0), float(1.0));
      const fresnelBase = float(1.0).sub(ndotv);
      const rim = pow(fresnelBase, float(2.75));
      const edgeFocus = smoothstep(float(0.16), float(0.92), fresnelBase);
      const silhouetteRim = pow(fresnelBase, float(2.35)).mul(edgeFocus).mul(uVisRimBoost);
      const wetGlint = pow(fresnelBase, float(4.0)).mul(hitWet).mul(0.28);
      const rimGlow = uTeamColor.mul(
        float(opts.baseEmissive).add(rim.mul(opts.rimStrength * 0.88)).add(silhouetteRim),
      );
      const paintEm = hitEval.xyz.mul(mix(float(0.08), float(0.22), hitWet)).add(vec3(wetGlint, wetGlint, wetGlint));
      return mix(rimGlow, paintEm, hitEval.w);
    })();
  } else {
    mat.colorNode = evalKitRgb();
    mat.roughnessNode = kitRoughNode;
    mat.emissiveNode = Fn(() => {
      const viewDir = positionViewDirection;
      const viewNorm = normalView;
      const ndotv = clamp(abs(dot(viewNorm, viewDir)), float(0.0), float(1.0));
      const fresnelBase = float(1.0).sub(ndotv);
      const rim = pow(fresnelBase, float(2.9));
      const edgeFocus = smoothstep(float(0.16), float(0.92), fresnelBase);
      const silhouetteRim = pow(fresnelBase, float(2.35)).mul(edgeFocus).mul(uVisRimBoost);
      return uTeamColor.mul(
        float(opts.baseEmissive).add(rim.mul(opts.rimStrength * 0.88)).add(silhouetteRim),
      );
    })();
  }

  return {
    part: opts.part,
    material: mat,
    albedoNode,
    maskRoughNode,
    normalTexNode,
    uTeamColor,
    uUvRect,
    uAtlasMode,
    uVisRimBoost,
  };
}

// Three r175 gives each buffer node a unique GLSL block name. A new bone
// reference per kit then forces another full skin + paint shader link for
// every player. Reuse only the layout reference for this shared IQM geometry.
// Three resolves skeleton.boneMatrices against the current object on each draw.
const iqmBoneReferences = new WeakMap<THREE.BufferGeometry, {
  count: number;
  reference: ReturnType<typeof skinning>['boneMatricesNode'];
}>();

class IqmKitMaterial extends THREE.MeshPhysicalNodeMaterial {
  override setupPosition(builder: Parameters<THREE.MeshPhysicalNodeMaterial['setupPosition']>[0]) {
    const player = builder.object;
    const gl = (builder.renderer?.backend as { isWebGLBackend?: boolean } | undefined)?.isWebGLBackend;
    if (!gl || !(player instanceof THREE.SkinnedMesh) || this.displacementMap || this.positionNode ||
        Object.keys(player.geometry.morphAttributes).length > 0) {
      return super.setupPosition(builder);
    }
    const node = skinning(player);
    const count = player.skeleton.bones.length;
    const shared = iqmBoneReferences.get(player.geometry);
    if (shared && shared.count === count) node.boneMatricesNode = shared.reference;
    else iqmBoneReferences.set(player.geometry, { count, reference: node.boneMatricesNode });
    node.append();
    return positionLocal;
  }
}

export interface IqmAthleteMaterialHandle {
  material: THREE.MeshPhysicalNodeMaterial;
  albedoNode: ReturnType<typeof texture>;
  maskRoughNode: ReturnType<typeof texture>;
  normalTexNode: ReturnType<typeof texture>;
  faceAlbedoNode: ReturnType<typeof texture>;
  faceNormalNode: ReturnType<typeof texture>;
  uTeamColor: ReturnType<typeof uniform<THREE.Color>>;
  uAtlasMode: ReturnType<typeof uniform<number>>;
  uFaceRoughness: ReturnType<typeof uniform<number>>;
  uFaceMetalness: ReturnType<typeof uniform<number>>;
  uVisRimBoost: ReturnType<typeof uniform<number>>;
  applyAtlas(atlas: SharedAthleteAtlas): void;
}

/**
 * Builds the 1-draw-call GPU-skinned TSL `MeshPhysicalNodeMaterial` for `players/male/tris.iqm`:
 * - Drives ALL 7 IQM sub-meshes (`jersey`, `pants`, `shoes`, `gloves`, `face`, `mask`, `lens`)
 *   in strictly **1 single `SkinnedMesh` draw call** using per-vertex `aPartRect` & `aPartParams`!
 * - Passes pre-skinning rest-pose coordinates via `varying(attribute('position', 'vec3'), 'vIqmRestPos')`
 *   (0 extra vertex buffers, strictly `7 <= 8` vertex attributes in BOTH WebGPU & WebGL2!) so all
 *   **8 persistent wet-to-dry paint splats** (`MAX_CHARACTER_PAINT_HITS = 8`) with jagged lobes,
 *   micro-satellites, & downward `-Y` gravity drips stick **rigidly** to mask/jersey/limbs with ZERO sliding!
 * - Zero `If(...)` statements (`Fn()`-safe branchless `mix`), finite acyclic `getCacheKey()`,
 *   instant GPU team tinting for ALL 4 team colors (`red`/`blue`/`yellow`/`purple`) + `neutral` +
 *   arbitrary hex palettes (`setDisplayColor`), depth-tested visible-only Fresnel silhouette boost
 *   (`uVisRimBoost`, strictly clamped `0..0.35`, `depthTest === true` ALWAYS!), and 33 KB `face` PBR!
 */
export function createIqmAthleteMaterial(opts: {
  teamHex: number;
  hits?: PaintHitUniforms;
  atlas?: SharedAthleteAtlas | null;
  visibilityRimStrength?: number;
}): IqmAthleteMaterialHandle {
  const mat = new IqmKitMaterial({
    roughness: 0.66,
    metalness: 0.08,
    clearcoat: 0.16,
    clearcoatRoughness: 0.38,
    iridescence: 0.28,
    iridescenceIOR: 1.45,
    envMapIntensity: 1.0,
    depthTest: true,
  });

  const hits: PaintHitUniforms = opts.hits ?? createPaintHitUniforms(false);

  const uTeamColor = uniform(new THREE.Color(opts.teamHex));
  const uAtlasMode = uniform(opts.atlas ? 1.0 : 0.0);
  const uFaceRoughness = uniform(opts.atlas?.faceRoughness ?? 0.722);
  const uFaceMetalness = uniform(opts.atlas?.faceMetalness ?? 0.0);
  const uVisRimBoost = uniform(
    opts.visibilityRimStrength !== undefined ? clampVisibilityRimStrength(opts.visibilityRimStrength) : 0.0,
  );

  const aPartRect = attribute('aPartRect', 'vec4');
  const aPartParams = attribute('aPartParams', 'vec4');
  // Pre-skinning rest-pose vertex position (`y=0` feet .. `1.75m` crown) -> ZERO sliding during animations!
  const vIqmRestPos = varying(attribute('position', 'vec3'), 'vIqmRestPos');
  const isLens = aPartParams.x;
  const isFace = aPartParams.y;
  const isSolid = clamp(aPartParams.z.negate(), float(0), float(1));
  const minTeamTint = max(float(0), aPartParams.z);
  // Fabric zones keep bright jersey panels while separating the soft armour
  // from the boots and lower face even with the placeholder atlas.
  const guard = smoothstep(float(0.35), float(0.375), aPartParams.w);
  const shoe = float(1).sub(smoothstep(float(0.125), float(0.14), aPartParams.w));
  const rimWeight = aPartParams.w;

  const baseUv = uv();
  const atlasUv = mix(baseUv.mul(aPartRect.zw).add(aPartRect.xy), baseUv, isSolid);

  const albedoNode = texture(opts.atlas?.albedoTex ?? PLACEHOLDER_IQM_ALBEDO, atlasUv);
  const maskRoughNode = texture(opts.atlas?.maskRoughTex ?? PLACEHOLDER_IQM_MASK_ROUGH, atlasUv);
  const normalTexNode = texture(opts.atlas?.normalTex ?? PLACEHOLDER_IQM_NORMAL, atlasUv);
  const faceAlbedoNode = texture(opts.atlas?.faceAlbedoTex ?? PLACEHOLDER_FACE_ALBEDO, baseUv);
  const faceNormalNode = texture(opts.atlas?.faceNormalTex ?? PLACEHOLDER_FACE_NORMAL, baseUv);

  // Branchless tangent normal blend across 6 atlas kit parts + default_face
  mat.normalNode = normalMap(
    mix(mix(normalTexNode.rgb, faceNormalNode.rgb, isFace), vec3(0.5, 0.5, 1.0), max(isSolid, isLens)),
    vec2(0.75, 0.75),
  );

  // The webbing follows the existing skin weights of the shirt and trousers.
  const waist = abs(vIqmRestPos.y.sub(0.97));
  const webbing = float(1).sub(smoothstep(float(0.042), float(0.048), waist))
    .mul(float(1).sub(isSolid));

  // 8-slot rest-pose organic wet-to-dry paint-splat evaluator (ZERO branching, WebGPU + WebGL2 identical!)
  const { colorCov: hitEval, wetness: hitWet } = buildOrganicPaintHitNodes(vIqmRestPos, hits);

  mat.colorNode = Fn(() => {
    const baseRgb = albedoNode.rgb;
    const effMask = max(maskRoughNode.r, minTeamTint);
    const tintBoost = mix(float(1.18), float(1.32), isLens);
    const tintedKit = baseRgb.mul(uTeamColor).mul(tintBoost);
    // Even before atlas resolves (`uAtlasMode = 0`), keep crisp team silhouette via placeholder mask
    const maskBlend = mix(effMask.mul(0.75), effMask, uAtlasMode);
    const softGoods = mix(baseRgb, tintedKit, maskBlend);
    const chinGuard = guard.mul(float(1).sub(smoothstep(float(1.55), float(1.591), vIqmRestPos.y)));
    const graphite = vec3(0.028, 0.039, 0.055).add(baseRgb.mul(vec3(0.12, 0.15, 0.22)));
    const seam = smoothstep(float(0.027), float(0.031), waist)
      .mul(float(1).sub(smoothstep(float(0.033), float(0.036), waist)));
    const band = mix(vec3(0.014,0.023,0.038), vec3(0.103,0.133,0.17), seam);
    const softKit = mix(mix(softGoods, graphite, max(chinGuard.mul(0.985), shoe.mul(0.89))), band, webbing);
    const solid = mix(aPartRect.xyz, uTeamColor.mul(0.94), aPartRect.w);
    const kitRgb = mix(mix(softKit, solid, isSolid), vec3(0.008, 0.021, 0.035), isLens);
    const bodyRgb = mix(kitRgb, faceAlbedoNode.rgb, isFace);
    const paintPigment = hitEval.xyz.mul(mix(float(1.02), float(1.16), hitWet));
    return mix(bodyRgb, paintPigment, hitEval.w);
  })();

  mat.roughnessNode = Fn(() => {
    const atlasRough = mix(float(0.66), clamp(maskRoughNode.g, float(0.07), float(0.94)), uAtlasMode);
    const kitOrLens = mix(atlasRough, float(0.08), isLens);
    const bodyRough = mix(mix(kitOrLens, uFaceRoughness, isFace), float(0.55), isSolid);
    return mix(bodyRough, mix(float(0.5), float(0.08), hitWet), hitEval.w);
  })();

  mat.metalnessNode = Fn(() => {
    const atlasMetal = mix(float(0.06), maskRoughNode.b, uAtlasMode);
    const kitOrLens = mix(atlasMetal, max(float(0.72), maskRoughNode.b), isLens);
    return mix(mix(kitOrLens, uFaceMetalness, isFace), float(0.095), isSolid);
  })();

  mat.clearcoatNode = Fn(() => {
    const baseCc = mix(mix(float(0.14), float(1.0), isLens), float(0.04), isFace);
    return mix(baseCc, mix(float(0.18), float(1.0), hitWet), hitEval.w);
  })();

  mat.clearcoatRoughnessNode = Fn(() => {
    const baseCcR = mix(float(0.42), float(0.03), isLens);
    return mix(baseCcR, mix(float(0.42), float(0.04), hitWet), hitEval.w);
  })();

  mat.emissiveNode = Fn(() => {
    const viewDir = positionViewDirection;
    const viewNorm = normalView;
    const ndotv = clamp(abs(dot(viewNorm, viewDir)), float(0.0), float(1.0));
    const fresnelBase = float(1.0).sub(ndotv);
    const nonFace = float(1.0).sub(isFace);
    // Focus silhouette clarity cleanly on jersey & mask without tinting `default_face` or washing out bright snow
    const kitEmphasis = smoothstep(float(0.16), float(0.38), rimWeight);
    const ambientFloor = mix(mix(float(0.032), float(0.068), kitEmphasis), float(0.15), isLens);
    const baseRim = pow(fresnelBase, float(2.75)).mul(rimWeight).mul(0.88);
    const edgeFocus = smoothstep(float(0.16), float(0.92), fresnelBase);
    const silhouetteRim = pow(fresnelBase, float(2.35))
      .mul(edgeFocus)
      .mul(uVisRimBoost)
      .mul(mix(float(0.68), float(1.08), kitEmphasis));
    const wetGlint = pow(fresnelBase, float(4.0)).mul(hitWet).mul(0.28);
    const rimGlow = uTeamColor.mul(ambientFloor.add(baseRim).add(silhouetteRim)).mul(nonFace);
    const paintEm = hitEval.xyz.mul(mix(float(0.08), float(0.22), hitWet)).add(vec3(wetGlint, wetGlint, wetGlint));
    // A curved coated lens. Shift the reflection with view angle so it
    // travels over the surface on a cut or when the player looks up.
    const across = baseUv.x.sub(0.5);
    const band = baseUv.y.add(across.mul(across).mul(0.53)).add(viewNorm.y.mul(0.32))
      .add(viewDir.y.mul(0.21)).sub(0.537);
    const horizon = smoothstep(float(-0.02), float(0.106), band);
    const stripe = pow(max(float(0), float(1).sub(abs(band).mul(26))), float(2));
    const glint = pow(max(float(0), float(1).sub(abs(viewNorm.x.add(0.33)).mul(1.45))), float(4));
    const smoke = mix(vec3(0.003, 0.007, 0.018), vec3(0.037, 0.123, 0.209), horizon)
      .add(vec3(0.28, 0.53, 0.69).mul(stripe).mul(glint.add(0.32)))
      .add(vec3(0.32, 0.61, 0.73).mul(glint).mul(horizon))
      .add(vec3(0.08, 0.19, 0.21).mul(baseRim))
      .add(vec3(0.035, 0.085, 0.145).mul(pow(abs(viewNorm.x), float(4))));
    const cloth = rimGlow.mul(float(1).sub(max(max(guard, shoe), max(webbing, isSolid)).mul(0.74)));
    return mix(mix(cloth, smoke, isLens), paintEm, hitEval.w);
  })();

  const applyAtlas = (atlas: SharedAthleteAtlas) => {
    albedoNode.value = atlas.albedoTex;
    maskRoughNode.value = atlas.maskRoughTex;
    normalTexNode.value = atlas.normalTex;
    uAtlasMode.value = 1.0;
    if (atlas.faceAlbedoTex) faceAlbedoNode.value = atlas.faceAlbedoTex;
    if (atlas.faceNormalTex) faceNormalNode.value = atlas.faceNormalTex;
    if (atlas.faceRoughness !== undefined) uFaceRoughness.value = atlas.faceRoughness;
    if (atlas.faceMetalness !== undefined) uFaceMetalness.value = atlas.faceMetalness;
  };

  return {
    material: mat,
    albedoNode,
    maskRoughNode,
    normalTexNode,
    faceAlbedoNode,
    faceNormalNode,
    uTeamColor,
    uAtlasMode,
    uFaceRoughness,
    uFaceMetalness,
    uVisRimBoost,
    applyAtlas,
  };
}

// Reusable compact TSL helper emitted ONCE in WGSL & GLSL for the carried CTF banner border & DP2 splatter emblem
const evalCarriedBannerPatternFn = Fn(([bannerUv]: [ReturnType<typeof vec2>]) => {
  const u = bannerUv.x;
  const v = bannerUv.y;
  const edgeU = float(0.5).sub(abs(u.sub(0.5)));
  const edgeV = float(0.5).sub(abs(v.sub(0.5)));

  // Framed contrasting tournament inner border (aspect-corrected for 0.76m x 0.46m banner)
  const inOuter = smoothstep(float(0.03), float(0.038), edgeU).mul(smoothstep(float(0.05), float(0.062), edgeV));
  const inInner = smoothstep(float(0.056), float(0.064), edgeU).mul(smoothstep(float(0.092), float(0.104), edgeV));
  const borderBand = clamp(inOuter.sub(inInner), float(0.0), float(1.0));

  // Aspect-corrected offset from visual banner center `(0.52, 0.50)`
  const dx = u.sub(0.52).mul(1.65);
  const dy = v.sub(0.5);
  const r = length(vec2(dx, dy));
  const invR = float(1.0).div(max(r, float(0.001)));
  const ux = dx.mul(invR);
  const uy = dy.mul(invR);

  // Branchless Chebyshev harmonic multi-lobe DP2 paint-splatter contour (0 atan, WGSL == GLSL!)
  const c2 = ux.mul(ux).sub(uy.mul(uy));
  const s2 = ux.mul(uy).mul(2.0);
  const c3 = ux.mul(ux.mul(ux).mul(4.0).sub(3.0));
  const s3 = uy.mul(float(3.0).sub(uy.mul(uy).mul(4.0)));
  const c5 = c2.mul(c3).sub(s2.mul(s3));
  const s5 = s2.mul(c3).add(c2.mul(s3));

  const lobeR = float(0.205)
    .add(s3.mul(0.055))
    .add(c5.mul(0.046))
    .add(c2.mul(0.026))
    .sub(s5.mul(0.022));
  const mainSplat = float(1.0).sub(smoothstep(lobeR.sub(0.016), lobeR.add(0.018), r));
  const splatOutline = float(1.0)
    .sub(smoothstep(lobeR.add(0.012), lobeR.add(0.044), r))
    .mul(float(1.0).sub(mainSplat));

  // 4 crisp satellite paint droplets around the central splatter (strictly ascending smoothstep edges -> WGSL & GLSL ES 3.00 safe!)
  const d1 = float(1.0).sub(smoothstep(float(0.032), float(0.048), length(vec2(dx.add(0.27), dy.sub(0.16)))));
  const d2 = float(1.0).sub(smoothstep(float(0.035), float(0.052), length(vec2(dx.sub(0.29), dy.add(0.14)))));
  const d3 = float(1.0).sub(smoothstep(float(0.026), float(0.040), length(vec2(dx.sub(0.24), dy.sub(0.20)))));
  const d4 = float(1.0).sub(smoothstep(float(0.028), float(0.042), length(vec2(dx.add(0.22), dy.add(0.19)))));
  const satDrops = max(max(d1, d2), max(d3, d4));

  const emblemMask = max(mainSplat, satDrops).mul(inInner);
  return vec3(emblemMask, borderBand, splatOutline.mul(inInner));
}).setLayout({
  name: 'dp3EvalCarriedBannerPattern',
  type: 'vec3',
  inputs: [{ name: 'bannerUv', type: 'vec2' }],
});

export interface CarriedFlagClothHandle {
  material: THREE.MeshStandardNodeMaterial;
  uFlagColor: ReturnType<typeof uniform<THREE.Color>>;
  uCarrierSpeed: ReturnType<typeof uniform<number>>;
  uWavePhase: ReturnType<typeof uniform<number>>;
}

/**
 * Builds the upgraded 3P carried CTF banner cloth (`MeshStandardNodeMaterial`, `DoubleSide`,
 * strictly `depthTest: true`, 100% branchless `Fn()`-wrapped TSL for BOTH WebGPU & WebGL2):
 * - Velocity-driven trailing cloth billow (`uCarrierSpeed` + monotonic `uWavePhase`) pinned strictly
 *   to `0` at the pole hoist (`u = 0`) and ramping smoothly toward the trailing fly edge (`u = 1`).
 * - Woven canvas micro-shading + wave-crest fold lighting + stitched hoist sleeve shading.
 * - Framed contrasting tournament border + procedural multi-lobe DP2 paint-splatter emblem &
 *   satellite droplets matching classic grounded `flag/tris.md2` `skin*.tga` banners!
 */
export function createCarriedFlagClothMaterial(colorHex: number): CarriedFlagClothHandle {
  const mat = new THREE.MeshStandardNodeMaterial({
    color: colorHex,
    roughness: 0.72,
    metalness: 0.04,
    side: THREE.DoubleSide,
    depthTest: true,
  });

  const uFlagColor = uniform(new THREE.Color(colorHex));
  const uCarrierSpeed = uniform(0.0);
  const uWavePhase = uniform(0.0);

  // Hoist-pinned (`u = 0` -> exact 0 disp) velocity-driven banner billow + aerodynamic sprint lift
  mat.positionNode = Fn(() => {
    const u = uv().x;
    const v = uv().y;
    const speed = clamp(uCarrierSpeed, float(0.0), float(1.5));
    const speedClamped = clamp(speed, float(0.0), float(1.0));
    const pin = pow(u, float(1.15));
    const pinSq = u.mul(u);

    // Monotonic wave phase (`time * 5.8 + uWavePhase`) prevents speed-change phase jumps!
    const baseT = time.mul(5.8).add(uWavePhase);
    const phase1 = u.mul(7.8).sub(baseT).add(v.mul(1.1));
    const phase2 = u.mul(15.2).sub(time.mul(10.4).add(uWavePhase.mul(1.5))).sub(v.mul(3.2));

    const amp1 = float(0.042).add(speed.mul(0.056));
    const amp2 = float(0.012).add(speed.mul(0.024));
    const zWave = sin(phase1).mul(amp1).add(cos(phase2).mul(amp2)).mul(pin);

    // Gentle idle gravity droop -> aerodynamic sprint stream lift + vertical edge flutter
    const aeroLift = float(-0.042).mul(float(1.0).sub(speedClamped)).add(speed.mul(0.078)).mul(pinSq);
    const yFlutter = sin(phase1.mul(0.72).add(v.mul(2.0)))
      .mul(float(0.012).add(speed.mul(0.02)))
      .mul(u);
    const yDisp = aeroLift.add(yFlutter);

    // Slight backward stream tension along local +X (parent +Z trailing behind carrier)
    const xTension = speed.mul(0.032).sub(float(0.022).mul(float(1.0).sub(speedClamped))).mul(pinSq);

    return positionLocal.add(vec3(xTension, yDisp, zWave));
  })();

  mat.colorNode = Fn(() => {
    const u = uv().x;
    const v = uv().y;
    const pat = evalCarriedBannerPatternFn(uv());
    const emblem = pat.x;
    const border = pat.y;
    const outline = pat.z;

    // Fine woven canvas cross-hatch micro-shading + stitched hoist sleeve depth + wave-crest shading
    const weave = float(0.965).add(sin(u.mul(210.0)).mul(sin(v.mul(135.0))).mul(0.035));
    const hoistShade = mix(float(0.68), float(1.0), smoothstep(float(0.0), float(0.065), u));
    const baseT = time.mul(5.8).add(uWavePhase);
    const foldWave = sin(u.mul(7.8).sub(baseT).add(v.mul(1.1)));
    const foldShade = float(0.92).add(foldWave.mul(0.13).mul(u));

    // Deep saturated team canvas field with crisp dark outline halo around the bright DP2 emblem
    const fieldRgb = uFlagColor.mul(mix(float(1.0), float(0.74), outline));
    const borderRgb = mix(uFlagColor, vec3(0.96, 0.97, 0.99), float(0.76));
    const emblemRgb = mix(uFlagColor.mul(1.22), vec3(0.98, 0.99, 1.0), float(0.74));

    const withBorder = mix(fieldRgb, borderRgb, border);
    const withEmblem = mix(withBorder, emblemRgb, emblem);
    return withEmblem.mul(weave).mul(hoistShade).mul(foldShade);
  })();

  mat.roughnessNode = Fn(() => {
    const pat = evalCarriedBannerPatternFn(uv());
    // Matte woven canvas (`0.76`) vs semi-gloss screen-printed DP2 splatter ink (`0.34`) & trim (`0.52`)
    const baseR = mix(float(0.76), float(0.52), pat.y);
    return mix(baseR, float(0.34), pat.x);
  })();

  mat.emissiveNode = Fn(() => {
    const u = uv().x;
    const v = uv().y;
    const pat = evalCarriedBannerPatternFn(uv());
    const baseT = time.mul(5.8).add(uWavePhase);
    const foldShade = float(0.88).add(sin(u.mul(7.8).sub(baseT).add(v.mul(1.1))).mul(0.12).mul(u));
    // Calibrated dark-bunker legibility without neon washout on bright snow
    const glowWeight = float(0.14).add(pat.x.mul(0.12)).add(pat.y.mul(0.06));
    const glowRgb = mix(uFlagColor, vec3(0.95, 0.97, 1.0), pat.x.mul(0.35));
    return glowRgb.mul(glowWeight).mul(foldShade);
  })();

  return {
    material: mat,
    uFlagColor,
    uCarrierSpeed,
    uWavePhase,
  };
}

/**
 * Compact procedural third-person marker fallback (replaced seamlessly by cached `g_<dir>/tris.md3`
 * once streamed from `/assets/pball/models/weapons/`!).
 */
function buildProceduralThirdPersonMarker(marker: MarkerId): THREE.Group {
  const g = new THREE.Group();
  const prof = MARKER_PROFILES[marker];
  const bodyColor = new THREE.Color(prof.bodyColor).lerp(new THREE.Color(0x5a687a), 0.25);
  const bodyMat = new THREE.MeshStandardMaterial({
    color: bodyColor,
    metalness: 0.62,
    roughness: 0.28,
  });
  const accentMat = new THREE.MeshStandardMaterial({
    color: prof.accentColor,
    metalness: 0.72,
    roughness: 0.22,
  });
  const hopperMat = new THREE.MeshStandardMaterial({
    color: 0x1c222c,
    metalness: 0.15,
    roughness: 0.22,
  });

  const isPgp = marker === 'pgp';
  const bodyLen = isPgp ? 0.28 : 0.48;
  const receiver = new THREE.Mesh(new THREE.BoxGeometry(0.058, 0.072, bodyLen * 0.52), bodyMat);
  receiver.position.set(0, 0.04, -bodyLen * 0.26);
  g.add(receiver);

  const barrel = new THREE.Mesh(new THREE.CylinderGeometry(0.014, 0.016, bodyLen * 0.68, 10), accentMat);
  barrel.rotation.x = Math.PI / 2;
  barrel.position.set(0, 0.048, -bodyLen * 0.78);
  g.add(barrel);

  const grip = new THREE.Mesh(new THREE.BoxGeometry(0.036, 0.105, 0.048), hopperMat);
  grip.position.set(0, -0.025, -0.02);
  grip.rotation.x = 0.22;
  g.add(grip);

  if (!isPgp) {
    const hopper = new THREE.Mesh(new THREE.SphereGeometry(0.072, 10, 8), hopperMat);
    hopper.scale.set(0.82, 0.8, 1.38);
    hopper.position.set(0.032, 0.135, -0.14);
    g.add(hopper);

    const tank = new THREE.Mesh(new THREE.CylinderGeometry(0.034, 0.034, 0.18, 10), bodyMat);
    tank.rotation.x = Math.PI / 2;
    tank.position.set(0, -0.055, 0.085);
    g.add(tank);
  }
  return g;
}

// ============================================================================
// TWO-BONE ANALYTICAL ARM IK HELPER (ZERO PER-FRAME ALLOCATIONS!)
// ============================================================================

const IK_SHOULDER = new THREE.Vector3();
const IK_TARGET = new THREE.Vector3();
const IK_DIR = new THREE.Vector3();
const IK_POLE = new THREE.Vector3();
const IK_BEND = new THREE.Vector3();
const IK_ELBOW = new THREE.Vector3();
const IK_UP_DIR = new THREE.Vector3();
const IK_DOWN_Y = new THREE.Vector3(0, -1, 0);
const IK_INV_Q = new THREE.Quaternion();

function solveTwoBoneArm(
  upperArm: THREE.Object3D,
  forearm: THREE.Object3D,
  shoulderPos: THREE.Vector3,
  targetPos: THREE.Vector3,
  poleOffsetX: number,
  upperLen: number,
  foreLen: number,
): void {
  IK_SHOULDER.copy(shoulderPos);
  IK_TARGET.copy(targetPos);
  IK_DIR.subVectors(IK_TARGET, IK_SHOULDER);
  const rawDist = IK_DIR.length();
  const minDist = Math.abs(upperLen - foreLen) + 0.02;
  const maxDist = upperLen + foreLen - 0.008;
  const dist = rawDist < minDist ? minDist : rawDist > maxDist ? maxDist : rawDist;
  if (rawDist > 1e-5) {
    IK_DIR.multiplyScalar(1 / rawDist);
  } else {
    IK_DIR.set(0, -1, 0);
  }

  const cosAngle = Math.max(-1, Math.min(1, (upperLen * upperLen + dist * dist - foreLen * foreLen) / (2 * upperLen * dist)));
  const sinAngle = Math.sqrt(Math.max(0, 1 - cosAngle * cosAngle));

  IK_POLE.set(poleOffsetX, -0.78, 0.25).normalize();
  const dotPole = IK_POLE.dot(IK_DIR);
  IK_BEND.copy(IK_POLE).addScaledVector(IK_DIR, -dotPole);
  const bendLen = IK_BEND.length();
  if (bendLen > 1e-4) {
    IK_BEND.multiplyScalar(1 / bendLen);
  } else {
    IK_BEND.set(poleOffsetX >= 0 ? 1 : -1, -0.5, 0).normalize();
  }

  IK_ELBOW.copy(IK_SHOULDER)
    .addScaledVector(IK_DIR, upperLen * cosAngle)
    .addScaledVector(IK_BEND, upperLen * sinAngle);

  IK_UP_DIR.subVectors(IK_ELBOW, IK_SHOULDER).normalize();
  upperArm.quaternion.setFromUnitVectors(IK_DOWN_Y, IK_UP_DIR);

  IK_UP_DIR.subVectors(IK_TARGET, IK_ELBOW).normalize();
  IK_INV_Q.copy(upperArm.quaternion).invert();
  IK_UP_DIR.applyQuaternion(IK_INV_Q).normalize();
  forearm.quaternion.setFromUnitVectors(IK_DOWN_Y, IK_UP_DIR);
}

// Scratch vectors for gun grip target computation & IQM skeletal pose evaluation
const TMP_RH_TARGET = new THREE.Vector3();
const TMP_LH_TARGET = new THREE.Vector3();
const TMP_SHOULDER_L = new THREE.Vector3(-0.245, 0.445, -0.005);
const TMP_SHOULDER_R = new THREE.Vector3(0.245, 0.445, -0.005);
const TMP_GUN_QUAT = new THREE.Quaternion();
const TMP_GUN_EULER = new THREE.Euler(0, 0, 0, 'YXZ');
const IDENTITY_MAT4 = new THREE.Matrix4();
// Scratch vectors for paint-hit inverse-skinning & limb-local attachment (zero allocations!)
const TMP_HIT_IQM_POS = new THREE.Vector3();
const TMP_HIT_REST_POS = new THREE.Vector3();
const TMP_HIT_WORLD = new THREE.Vector3();
const TMP_HIT_PROC = new THREE.Vector3();
const TMP_HIT_OFFSET_LOCAL = new THREE.Vector3();
const TMP_HIT_COLOR = new THREE.Color();

// ============================================================================
// MAIN ARTICULATED TOURNAMENT PAINTBALL ATHLETE RIG FACTORY
// ============================================================================

export function createCharacterRig(initialColor: RigTeamColor): ThirdPersonPlayerRig {
  const root = new THREE.Group();
  const procGroup = new THREE.Group();
  root.add(procGroup);

  // Skeletal IQM group sits at y = -0.75 so IQM feet (local y=0) align strictly with Q2 player floor (-0.75m)!
  const iqmGroup = new THREE.Group();
  iqmGroup.position.set(0, -0.75, 0);
  iqmGroup.visible = false;
  root.add(iqmGroup);

  const geoms = getSharedRigGeometries();

  let currentColor: RigTeamColor = initialColor;
  let currentDisplayHex: number = resolveRigColorHex(initialColor);
  let visRimEnabled = false;
  let visRimStrength = 0;
  let currentMarker: MarkerId = 'autococker';
  let aliveState = true;
  let explicitElimPose: EliminatedPose = 'none';
  let usingSingleAtlas = false;
  let disposed = false;

  // 8-slot persistent wet-to-dry paint-splat uniforms:
  // - `iqmHitUniforms`: rigid rest-pose coordinates in IQM model space (`y=0..1.75m`, ZERO sliding!)
  // - `procHitUniforms`: limb-local coordinates + zone code (`0..4`) for procedural fallback parity!
  const iqmHitUniforms = createPaintHitUniforms(false);
  const procHitUniforms = createPaintHitUniforms(true);

  const paintRecords: CharacterPaintHitRecord[] = Array.from(
    { length: MAX_CHARACTER_PAINT_HITS },
    (_, slot): CharacterPaintHitRecord => ({
      slot,
      restPos: [0, 0, 0],
      localPos: [0, 0, 0],
      hitZone: 'torso',
      boneIndex: -1,
      radius: 0,
      colorHex: 0xff3b4d,
      ageSec: 0,
      wetness: 0,
      seed: 0,
    }),
  );
  const paintActive = new Uint8Array(MAX_CHARACTER_PAINT_HITS);
  const paintDrying = new Uint8Array(MAX_CHARACTER_PAINT_HITS);
  let activeHitCount = 0;
  let dryingHitCount = 0;
  let hitCursor = 0;
  let explicitUpdateUsed = false;

  // Zero-GC dirty-state caches for carried CTF flag & repeated `applyTeamPalette` calls
  let lastCarriedFlagColor: RigTeamColor | null = null;
  let lastCarriedFlagHex = -1;
  let carriedFlagVisible = false;
  let lastFlagAnchorLow = -1;
  let smoothFlagSpeed = 0;
  let flagWavePhase = 0;
  let lastFlagSpeedUniform = -1;
  let lastFlagPhaseUniform = -1;
  let palCacheValid = false;
  let palCachePlayerTeam: TeamId | 0 | null | undefined = undefined;
  let palCacheLocalTeam: TeamId | 0 | null | undefined = undefined;
  let palCacheMode: TeamPaletteMode = 'classic_map';
  let palCacheRim: boolean | number = false;
  let palCacheMap1: TeamColor | undefined = undefined;
  let palCacheMap2: TeamColor | undefined = undefined;
  let palCacheMap3: TeamColor | undefined = undefined;
  let palCacheMap4: TeamColor | undefined = undefined;
  let palCacheResolved: ResolvedPlayerDisplayColor | null = null;

  const initHex = resolveRigColorHex(initialColor);

  // Frame-1 instant procedural fallback textures (never blocks or fetches raw PNGs when single atlas exists!)
  const fallbackNorms = getFallbackNormals();
  const makeInitialKitFallback = (c: RigTeamColor): TeamKitTextures => {
    if (c !== 'neutral') {
      const existing = teamKitCache.get(c);
      if (existing) return existing.textures;
    }
    return {
      jersey: makeProceduralJerseyTexture(c),
      jerseyNormal: fallbackNorms.hex,
      pants: makeProceduralPantsTexture(c),
      pantsNormal: fallbackNorms.cordura,
      mask: makeProceduralMaskTexture(c),
      maskNormal: fallbackNorms.polymer,
      lens: makeProceduralLensTexture(c),
      gloves: makeProceduralGlovesTexture(c),
      glovesNormal: fallbackNorms.kevlar,
      shoes: makeProceduralShoesTexture(c),
      shoesNormal: fallbackNorms.cordura,
      streamed: false,
    };
  };

  const initFallback = makeInitialKitFallback(initialColor);

  // --- Kit Part TSL Physical Materials for Procedural Fallback (all 5 zones carry 8 wet-to-dry hits rigidly!) ---
  const jerseySurface = createKitPartMaterial({
    part: 'jersey',
    initialAlbedo: initFallback.jersey,
    initialNormal: initFallback.jerseyNormal,
    normalScale: 0.72,
    teamHex: initHex,
    baseRoughness: 0.68,
    baseMetalness: 0.05,
    baseClearcoat: 0.14,
    baseClearcoatRoughness: 0.42,
    baseEmissive: 0.08,
    rimStrength: 0.34,
    zoneCode: HIT_ZONE_TO_CODE.torso,
    hits: procHitUniforms,
  });

  const leftArmJerseySurface = createKitPartMaterial({
    part: 'jersey',
    initialAlbedo: initFallback.jersey,
    initialNormal: initFallback.jerseyNormal,
    normalScale: 0.72,
    teamHex: initHex,
    baseRoughness: 0.68,
    baseMetalness: 0.05,
    baseClearcoat: 0.14,
    baseClearcoatRoughness: 0.42,
    baseEmissive: 0.06,
    rimStrength: 0.26,
    zoneCode: HIT_ZONE_TO_CODE.arm_l,
    hits: procHitUniforms,
  });

  const rightArmJerseySurface = createKitPartMaterial({
    part: 'jersey',
    initialAlbedo: initFallback.jersey,
    initialNormal: initFallback.jerseyNormal,
    normalScale: 0.72,
    teamHex: initHex,
    baseRoughness: 0.68,
    baseMetalness: 0.05,
    baseClearcoat: 0.14,
    baseClearcoatRoughness: 0.42,
    baseEmissive: 0.06,
    rimStrength: 0.26,
    zoneCode: HIT_ZONE_TO_CODE.arm_r,
    hits: procHitUniforms,
  });

  const maskSurface = createKitPartMaterial({
    part: 'mask',
    initialAlbedo: initFallback.mask,
    initialNormal: initFallback.maskNormal,
    normalScale: 0.78,
    teamHex: initHex,
    baseRoughness: 0.38,
    baseMetalness: 0.14,
    baseClearcoat: 0.32,
    baseClearcoatRoughness: 0.24,
    baseEmissive: 0.06,
    rimStrength: 0.38,
    zoneCode: HIT_ZONE_TO_CODE.head,
    hits: procHitUniforms,
  });

  const visorSurface = createKitPartMaterial({
    part: 'lens',
    initialAlbedo: initFallback.lens,
    initialNormal: null,
    normalScale: 0,
    teamHex: initHex,
    baseRoughness: 0.08,
    baseMetalness: 0.76,
    baseClearcoat: 1.0,
    baseClearcoatRoughness: 0.03,
    baseEmissive: 0.16,
    rimStrength: 0.52,
    iridescence: 0.48,
    minTeamTint: 0.58,
    tintBoost: 1.32,
    minAtlasMetalness: 0.72,
    zoneCode: HIT_ZONE_TO_CODE.head,
    hits: procHitUniforms,
  });

  const pantsSurface = createKitPartMaterial({
    part: 'pants',
    initialAlbedo: initFallback.pants,
    initialNormal: initFallback.pantsNormal,
    normalScale: 0.75,
    teamHex: initHex,
    baseRoughness: 0.78,
    baseMetalness: 0.06,
    baseClearcoat: 0.06,
    baseClearcoatRoughness: 0.6,
    baseEmissive: 0.03,
    rimStrength: 0.14,
    zoneCode: HIT_ZONE_TO_CODE.leg,
    hits: procHitUniforms,
  });

  const leftGlovesSurface = createKitPartMaterial({
    part: 'gloves',
    initialAlbedo: initFallback.gloves,
    initialNormal: initFallback.glovesNormal,
    normalScale: 0.8,
    teamHex: initHex,
    baseRoughness: 0.64,
    baseMetalness: 0.1,
    baseClearcoat: 0.12,
    baseClearcoatRoughness: 0.45,
    baseEmissive: 0.02,
    rimStrength: 0.12,
    localOffset: [0, -0.27, 0],
    zoneCode: HIT_ZONE_TO_CODE.arm_l,
    hits: procHitUniforms,
  });

  const rightGlovesSurface = createKitPartMaterial({
    part: 'gloves',
    initialAlbedo: initFallback.gloves,
    initialNormal: initFallback.glovesNormal,
    normalScale: 0.8,
    teamHex: initHex,
    baseRoughness: 0.64,
    baseMetalness: 0.1,
    baseClearcoat: 0.12,
    baseClearcoatRoughness: 0.45,
    baseEmissive: 0.02,
    rimStrength: 0.12,
    localOffset: [0, -0.27, 0],
    zoneCode: HIT_ZONE_TO_CODE.arm_r,
    hits: procHitUniforms,
  });

  const shoesSurface = createKitPartMaterial({
    part: 'shoes',
    initialAlbedo: initFallback.shoes,
    initialNormal: initFallback.shoesNormal,
    normalScale: 0.7,
    teamHex: initHex,
    baseRoughness: 0.68,
    baseMetalness: 0.08,
    baseClearcoat: 0.1,
    baseClearcoatRoughness: 0.5,
    baseEmissive: 0.02,
    rimStrength: 0.1,
    localOffset: [0, -0.67, 0],
    zoneCode: HIT_ZONE_TO_CODE.leg,
    hits: procHitUniforms,
  });

  const allKitSurfaces: KitPartMaterialHandle[] = [
    jerseySurface,
    leftArmJerseySurface,
    rightArmJerseySurface,
    maskSurface,
    visorSurface,
    pantsSurface,
    leftGlovesSurface,
    rightGlovesSurface,
    shoesSurface,
  ];

  // Optional promoted skeletal IQM state (null until `tris.iqm` resolves cleanly)
  let iqmLoaded: LoadedPlayerIqm | null = null;
  let iqmSkeleton: IqmSkeletonInstance | null = null;
  let iqmMesh: THREE.SkinnedMesh | null = null;
  let iqmSurface: IqmAthleteMaterialHandle | null = null;
  let stance: AthleteStance | null = null;
  let iqmMarkerMount: THREE.Group | null = null;
  let iqmFlagAnchor: THREE.Group | null = null;

  const applySharedAtlas = (atlas: SharedAthleteAtlas) => {
    usingSingleAtlas = true;
    for (let i = 0; i < allKitSurfaces.length; i++) {
      const s = allKitSurfaces[i];
      const r = atlas.parts[s.part];
      s.albedoNode.value = atlas.albedoTex;
      s.maskRoughNode.value = atlas.maskRoughTex;
      if (s.normalTexNode) s.normalTexNode.value = atlas.normalTex;
      s.uUvRect.value.set(r.u0, r.v0, r.u1 - r.u0, r.v1 - r.v0);
      s.uAtlasMode.value = 1.0;
    }
    if (iqmSurface) {
      iqmSurface.applyAtlas(atlas);
    }
    if (iqmLoaded) {
      updateIqmGeometryAtlasRects(iqmLoaded.geometry, iqmLoaded.model, atlas.parts);
    }
  };

  const applyLegacyFallbackKit = (kit: TeamKitTextures) => {
    if (usingSingleAtlas) return;
    for (let i = 0; i < allKitSurfaces.length; i++) {
      const s = allKitSurfaces[i];
      if (s.part === 'jersey') {
        s.albedoNode.value = kit.jersey;
        if (s.normalTexNode) s.normalTexNode.value = kit.jerseyNormal;
      } else if (s.part === 'mask') {
        s.albedoNode.value = kit.mask;
        if (s.normalTexNode) s.normalTexNode.value = kit.maskNormal;
      } else if (s.part === 'lens') {
        s.albedoNode.value = kit.lens;
      } else if (s.part === 'pants') {
        s.albedoNode.value = kit.pants;
        if (s.normalTexNode) s.normalTexNode.value = kit.pantsNormal;
      } else if (s.part === 'gloves') {
        s.albedoNode.value = kit.gloves;
        if (s.normalTexNode) s.normalTexNode.value = kit.glovesNormal;
      } else if (s.part === 'shoes') {
        s.albedoNode.value = kit.shoes;
        if (s.normalTexNode) s.normalTexNode.value = kit.shoesNormal;
      }
    }
  };

  // Bind single baked 270 KB atlas immediately if cached, or stream asynchronously (fallback to PNGs only if absent!)
  if (resolvedSharedAtlas) {
    applySharedAtlas(resolvedSharedAtlas);
  } else {
    void loadSharedAthleteAtlas().then((atlas) => {
      if (disposed) return;
      if (atlas) {
        applySharedAtlas(atlas);
      } else {
        const legacyKit = acquireTeamKitTextures(toBaseTeamColor(currentColor), (upgraded) => {
          if (!disposed && !usingSingleAtlas) applyLegacyFallbackKit(upgraded);
        });
        applyLegacyFallbackKit(legacyKit);
      }
    });
  }

  // --- Harness Belt, Pods, and Carried Flag Materials ---
  const harnessMat = new THREE.MeshStandardMaterial({
    color: 0x1a2029,
    roughness: 0.82,
    metalness: 0.08,
  });

  const podMat = new THREE.MeshPhysicalMaterial({
    color: initHex,
    emissive: initHex,
    emissiveIntensity: 0.14,
    roughness: 0.2,
    metalness: 0.08,
    clearcoat: 0.85,
    clearcoatRoughness: 0.08,
  });

  const poleMat = new THREE.MeshStandardMaterial({
    color: 0xd8e2ee,
    metalness: 0.82,
    roughness: 0.28,
    depthTest: true,
  });

  // =========================================================================
  // ARTICULATED PROCEDURAL FALLBACK HIERARCHY (`procGroup`)
  // Origin `(0, 0, 0)` = Q2 player center; feet touch `y = -0.75m`; head crown `+0.98m`.
  // Automatically hides once skeletal `players/male/tris.iqm` promotes!
  // =========================================================================

  const pelvis = new THREE.Group();
  pelvis.position.set(0, -0.02, 0);
  procGroup.add(pelvis);

  const buildLeg = (side: -1 | 1) => {
    const hip = new THREE.Group();
    hip.position.set(side * 0.115, 0, 0);
    pelvis.add(hip);

    const thighMesh = new THREE.Mesh(geoms.thigh, pantsSurface.material);
    thighMesh.receiveShadow = true;
    hip.add(thighMesh);

    const knee = new THREE.Group();
    knee.position.set(0, -0.36, 0);
    hip.add(knee);

    const shinMesh = new THREE.Mesh(geoms.shin, pantsSurface.material);
    shinMesh.receiveShadow = true;
    knee.add(shinMesh);

    const ankle = new THREE.Group();
    ankle.position.set(0, -0.31, 0);
    knee.add(ankle);

    const cleatMesh = new THREE.Mesh(geoms.cleat, shoesSurface.material);
    cleatMesh.receiveShadow = true;
    ankle.add(cleatMesh);

    return { hip, knee, ankle };
  };

  const leftLeg = buildLeg(-1);
  const rightLeg = buildLeg(1);

  const upperBody = new THREE.Group();
  upperBody.position.set(0, 0.02, 0);
  pelvis.add(upperBody);

  const torsoMesh = new THREE.Mesh(geoms.torso, jerseySurface.material);
  torsoMesh.receiveShadow = true;
  upperBody.add(torsoMesh);

  const harnessMesh = new THREE.Mesh(geoms.harnessBelt, harnessMat);
  upperBody.add(harnessMesh);

  const podsMesh = new THREE.Mesh(geoms.pods, podMat);
  upperBody.add(podsMesh);

  const headGroup = new THREE.Group();
  headGroup.position.set(0, 0.59, 0);
  upperBody.add(headGroup);

  const maskMesh = new THREE.Mesh(geoms.maskShell, maskSurface.material);
  headGroup.add(maskMesh);

  const visorMesh = new THREE.Mesh(geoms.visorLens, visorSurface.material);
  headGroup.add(visorMesh);

  const buildArm = (side: -1 | 1) => {
    const shoulder = new THREE.Group();
    shoulder.position.set(side * 0.245, 0.445, -0.005);
    upperBody.add(shoulder);

    const upperMat = side < 0 ? leftArmJerseySurface.material : rightArmJerseySurface.material;
    const foreMat = side < 0 ? leftGlovesSurface.material : rightGlovesSurface.material;

    const upperMesh = new THREE.Mesh(geoms.upperArm, upperMat);
    shoulder.add(upperMesh);

    const elbow = new THREE.Group();
    elbow.position.set(0, -0.27, 0);
    shoulder.add(elbow);

    const foreMesh = new THREE.Mesh(geoms.forearmGlove, foreMat);
    if (side < 0) foreMesh.scale.x = -1;
    elbow.add(foreMesh);

    return { shoulder, elbow };
  };

  const leftArm = buildArm(-1);
  const rightArm = buildArm(1);

  // --- Third-Person Active Marker Mount (procedural instant -> real 3-4.8K tri `g_<dir>/tris.md3`!) ---
  const gunPivot = new THREE.Group();
  gunPivot.position.set(0.185, 0.34, -0.19);
  upperBody.add(gunPivot);

  const markerSlots = new Map<MarkerId, THREE.Group>();
  let activeMarkerObj: THREE.Group | null = null;
  let markerReqToken = 0;

  const getActiveMarkerParent = (): THREE.Group => iqmMarkerMount ?? gunPivot;

  const attachMarker = (marker: MarkerId) => {
    currentMarker = marker;
    const token = ++markerReqToken;
    const parent = getActiveMarkerParent();
    let obj = markerSlots.get(marker);
    if (!obj) {
      obj = buildProceduralThirdPersonMarker(marker);
      markerSlots.set(marker, obj);
      parent.add(obj);
    } else if (obj.parent !== parent) {
      parent.add(obj);
    }
    if (activeMarkerObj && activeMarkerObj !== obj) {
      activeMarkerObj.visible = false;
    }
    obj.visible = true;
    activeMarkerObj = obj;

    return loadThirdPersonMarkerMd3(marker).then((md3Group) => {
      if (!md3Group || disposed) return;
      const prev = markerSlots.get(marker);
      if (prev && prev !== md3Group && prev.parent) {
        prev.parent.remove(prev);
      }
      markerSlots.set(marker, md3Group);
      getActiveMarkerParent().add(md3Group);
      md3Group.visible = currentMarker === marker && token === markerReqToken;
      if (md3Group.visible) {
        activeMarkerObj = md3Group;
      }
    });
  };
  const initialMarkerReady = attachMarker('autococker');

  // --- Upgraded 3P Carried CTF Back-Flag (angled ~14° backward out of back harness, zero head/shoulder clip!) ---
  // Mounted on `pelvis` (not pitch-tilted `upperBody`) so crouching & downward aim NEVER tilt the pole into the helmet!
  const carriedFlag = new THREE.Group();
  carriedFlag.name = 'dp3_carried_flag';
  carriedFlag.position.set(0, 0.14, 0.22);
  carriedFlag.rotation.x = CARRIED_FLAG_TILT_RAD;

  const cPole = new THREE.Mesh(geoms.flagPole, poleMat);
  cPole.name = 'dp3_carried_flag_pole';
  cPole.position.set(0, 0.625, 0);

  const cCollar = new THREE.Mesh(geoms.flagCollar, poleMat);
  cCollar.name = 'dp3_carried_flag_collar';
  cCollar.position.set(0, 1.236, 0);

  const cFinial = new THREE.Mesh(geoms.flagFinial, poleMat);
  cFinial.name = 'dp3_carried_flag_finial';
  cFinial.position.set(0, 1.28, 0);

  const cClothHandle = createCarriedFlagClothMaterial(0xffffff);
  const cCloth = new THREE.Mesh(geoms.flagCloth, cClothHandle.material);
  cCloth.name = 'dp3_carried_flag_cloth';
  // Rotate -90° around Y so hoist edge (`u = 0`, x = -0.38) sits flush at z = +0.02 against pole & flies back (+Z)!
  cCloth.rotation.y = -Math.PI / 2;
  cCloth.position.set(0, 0.98, 0.40);
  cCloth.userData.uFlagColor = cClothHandle.uFlagColor;
  cCloth.userData.uCarrierSpeed = cClothHandle.uCarrierSpeed;
  cCloth.userData.uWavePhase = cClothHandle.uWavePhase;

  carriedFlag.add(cPole, cCollar, cFinial, cCloth);
  carriedFlag.visible = false;
  pelvis.add(carriedFlag);

  // =========================================================================
  // SMOOTH AUTOMATIC ANIMATION STATE (DERIVES VELOCITY/STRAFE/SLIDE/AIR!)
  // =========================================================================
  let hasPrevPos = false;
  let prevX = 0;
  let prevY = 0;
  let prevZ = 0;
  let lastPosePerfMs = typeof performance !== 'undefined' ? performance.now() : 0;

  const gait = new AthleteGait();
  let duckBlend = 0;
  let slideBlend = 0;
  let airBlend = 0;
  let recoilKick = 0;
  let surrenderBlend = 0;
  let kneelBlend = 0;
  let idlePhase = Math.random() * Math.PI * 2;
  let runCycle = 0;

  // Zero-allocation skeletal IQM clip state machine
  let curClip: IqmPlayerClipName = 'stand';
  let curClipTime = Math.random() * 2.0;
  let prevClip: IqmPlayerClipName = 'stand';
  let prevClipTime = 0;
  let clipCrossfade = 1.0;
  const sampleCur: ClipFrameSample = { frameA: 0, frameB: 0, alpha: 0 };
  const samplePrev: ClipFrameSample = { frameA: 0, frameB: 0, alpha: 0 };
  const boneOverlay: IqmPoseBoneOverlay = {};
  const handWorldOut = new THREE.Matrix4();

  // Zero-GC helper: advances wet-to-dry drying (12s) and downward gravity drips (2.5s) ONLY for still-drying slots!
  // Once all stamped splats reach matte dried state (`ageSec >= 12s`), this becomes an O(1) 0-write early return.
  const stepPaintHits = (dtSec: number) => {
    if (dryingHitCount === 0 || !Number.isFinite(dtSec) || dtSec <= 0) return;
    const clampedDt = Math.min(dtSec, 60);
    const activeUniforms = iqmMesh ? iqmHitUniforms : procHitUniforms;
    for (let i = 0; i < MAX_CHARACTER_PAINT_HITS; i++) {
      if (paintDrying[i] === 0) continue;
      const rec = paintRecords[i];
      rec.ageSec += clampedDt;
      const wet = Math.max(0, 1 - rec.ageSec / PAINT_HIT_DRY_DURATION_SEC);
      rec.wetness = wet;
      // Gravity drip elongates smoothly over the first ~2.5s while wet, then freezes permanently!
      const dripFrac = Math.min(1, rec.ageSec / PAINT_HIT_DRIP_GROW_SEC);
      const dripLen = rec.radius * 0.85 * dripFrac * (2 - dripFrac);
      const metaVal = activeUniforms.meta[i].value;
      metaVal.x = wet;
      metaVal.y = dripLen;
      if (wet <= 0 && dripFrac >= 1) {
        paintDrying[i] = 0;
        dryingHitCount = Math.max(0, dryingHitCount - 1);
      }
    }
  };

  // Promote smoothly from procedural fallback to real GPU-skinned `players/male/tris.iqm`!
  const promoteToIqm = (loaded: LoadedPlayerIqm) => {
    if (disposed || iqmMesh) return;
    iqmLoaded = loaded;
    if (resolvedSharedAtlas) {
      updateIqmGeometryAtlasRects(loaded.geometry, loaded.model, resolvedSharedAtlas.parts);
    }

    iqmSkeleton = createIqmSkeleton(loaded.model);
    iqmSurface = createIqmAthleteMaterial({
      teamHex: currentDisplayHex,
      hits: iqmHitUniforms,
      atlas: resolvedSharedAtlas ?? null,
      visibilityRimStrength: visRimEnabled ? visRimStrength : 0,
    });

    iqmMesh = new THREE.SkinnedMesh(loaded.geometry, iqmSurface.material);
    iqmMesh.name = 'dp3_athlete_iqm';
    iqmMesh.receiveShadow = true;
    // Inherit any dynamic shadow caster layer & castShadow flag already applied to `root`
    iqmMesh.castShadow = torsoMesh.castShadow;
    iqmMesh.layers.mask = torsoMesh.layers.mask;
    iqmMesh.add(iqmSkeleton.rootBone);
    iqmMesh.bind(iqmSkeleton.skeleton, IDENTITY_MAT4);
    iqmGroup.add(iqmMesh);

    // Mount real third-person MD3 marker cleanly inside `bip01 r hand`
    iqmMarkerMount = new THREE.Group();
    iqmMarkerMount.name = 'dp3_iqm_rhand_marker';
    stance = new AthleteStance(loaded.model, iqmMarkerMount);
    if (iqmSkeleton.rightHandBone) {
      iqmSkeleton.rightHandBone.add(iqmMarkerMount);
    } else {
      iqmGroup.add(iqmMarkerMount);
    }
    for (const slotObj of markerSlots.values()) {
      iqmMarkerMount.add(slotObj);
    }

    // Upright carried-flag anchor synced cleanly with upper spine height
    iqmFlagAnchor = new THREE.Group();
    iqmFlagAnchor.name = 'dp3_iqm_flag_anchor';
    iqmFlagAnchor.position.set(0, 0.76, 0.04);
    iqmGroup.add(iqmFlagAnchor);
    iqmFlagAnchor.add(carriedFlag);

    // Evaluate initial skeletal frame immediately so there is zero bind-pose flash
    sampleIqmClipFrame(curClip, curClipTime, loaded.model.numFrames, sampleCur);
    applyIqmBlendedPoseToBones(loaded.model, sampleCur, null, 0, iqmSkeleton.bones);
    stance.apply(iqmSkeleton.bones, currentMarker, 0, 0, 0, airBlend, duckBlend, surrenderBlend);

    // Re-project any paint hits already stamped on the procedural fallback onto rigid IQM rest-pose space!
    if (activeHitCount > 0) {
      for (let i = 0; i < MAX_CHARACTER_PAINT_HITS; i++) {
        if (paintActive[i] === 0) continue;
        const rec = paintRecords[i];
        TMP_HIT_IQM_POS.set(rec.localPos[0], rec.localPos[1] + 0.75, rec.localPos[2]);
        const res = unskinHitToIqmRestPose(
          loaded.model,
          iqmSkeleton.bones,
          TMP_HIT_IQM_POS,
          rec.hitZone,
          TMP_HIT_REST_POS,
        );
        rec.boneIndex = res.boneIndex;
        rec.hitZone = res.hitZone;
        rec.restPos[0] = TMP_HIT_REST_POS.x;
        rec.restPos[1] = TMP_HIT_REST_POS.y;
        rec.restPos[2] = TMP_HIT_REST_POS.z;
        TMP_HIT_COLOR.setHex(rec.colorHex);
        const dripFrac = Math.min(1, rec.ageSec / PAINT_HIT_DRIP_GROW_SEC);
        const dripLen = rec.radius * 0.85 * dripFrac * (2 - dripFrac);
        iqmHitUniforms.pos[i].value.set(
          TMP_HIT_REST_POS.x,
          TMP_HIT_REST_POS.y,
          TMP_HIT_REST_POS.z,
          rec.radius,
        );
        iqmHitUniforms.col[i].value.set(TMP_HIT_COLOR.r, TMP_HIT_COLOR.g, TMP_HIT_COLOR.b, 1.0);
        iqmHitUniforms.meta[i].value.set(rec.wetness, dripLen, Math.sin(rec.seed), Math.cos(rec.seed));
      }
    }

    lastFlagAnchorLow = -1;
    procGroup.visible = false;
    iqmGroup.visible = true;
  };

  // Synchronous promotion if `tris.iqm` is already cached; otherwise silent async stream (0 errors if absent!)
  const cachedIqm = getCachedPlayerIqm();
  if (cachedIqm) {
    promoteToIqm(cachedIqm);
  } else if (cachedIqm === undefined) {
    void loadPlayerIqm().then((loaded) => {
      if (loaded && !disposed) promoteToIqm(loaded);
    });
  }

  const clearPaintHits = () => {
    if (activeHitCount === 0 && dryingHitCount === 0 && hitCursor === 0) return;
    for (let i = 0; i < MAX_CHARACTER_PAINT_HITS; i++) {
      if (paintActive[i] === 0 && paintDrying[i] === 0) continue;
      if (iqmMesh) {
        iqmHitUniforms.pos[i].value.set(0, 0, 0, 0);
        iqmHitUniforms.col[i].value.set(1, 0, 0, 0);
        iqmHitUniforms.meta[i].value.set(0, 0, 0, 1);
      } else {
        procHitUniforms.pos[i].value.set(0, 0, 0, 0);
        procHitUniforms.col[i].value.set(1, 0, 0, 0);
        procHitUniforms.meta[i].value.set(0, 0, 0, 1);
        if (procHitUniforms.zone) procHitUniforms.zone[i].value = -1;
      }
      paintActive[i] = 0;
      paintDrying[i] = 0;
      const rec = paintRecords[i];
      rec.radius = 0;
      rec.ageSec = 0;
      rec.wetness = 0;
      rec.boneIndex = -1;
    }
    activeHitCount = 0;
    dryingHitCount = 0;
    hitCursor = 0;
  };

  const getProcLimbGroupForZone = (zone: CharacterHitZone, lx: number): THREE.Object3D => {
    if (zone === 'head') return headGroup;
    if (zone === 'arm_l') return leftArm.shoulder;
    if (zone === 'arm_r') return rightArm.shoulder;
    if (zone === 'leg') return lx < 0 ? leftLeg.hip : rightLeg.hip;
    return upperBody;
  };

  const addPaintHit = (
    localPos: THREE.Vector3 | [number, number, number],
    color: PaintHitColorInput,
    radius = 0.21,
    hitZone?: CharacterHitZone,
  ) => {
    const slot = hitCursor % MAX_CHARACTER_PAINT_HITS;
    hitCursor++;
    if (paintActive[slot] === 0) {
      paintActive[slot] = 1;
      activeHitCount = Math.min(MAX_CHARACTER_PAINT_HITS, activeHitCount + 1);
    }
    if (paintDrying[slot] === 0) {
      paintDrying[slot] = 1;
      dryingHitCount = Math.min(MAX_CHARACTER_PAINT_HITS, dryingHitCount + 1);
    }

    const lx = Array.isArray(localPos) ? localPos[0] : localPos.x;
    const ly = Array.isArray(localPos) ? localPos[1] : localPos.y;
    const lz = Array.isArray(localPos) ? localPos[2] : localPos.z;
    const safeRadius = Math.max(0.08, Math.min(0.4, Number.isFinite(radius) ? radius : 0.21));
    const colorHex = resolvePaintColorHex(color);
    TMP_HIT_COLOR.setHex(colorHex);

    // 1. Resolve rigid rest-pose model coordinates (`y = 0..1.75m`) via inverse skinning on active IQM skeleton
    TMP_HIT_IQM_POS.set(lx, ly + 0.75, lz);
    let resolvedZone: CharacterHitZone = hitZone ?? inferHitZoneFromRigLocal(lx, ly);
    let resolvedBone = -1;
    const usingIqm = iqmLoaded !== null && iqmSkeleton !== null && iqmMesh !== null;
    if (usingIqm) {
      const res = unskinHitToIqmRestPose(
        iqmLoaded!.model,
        iqmSkeleton!.bones,
        TMP_HIT_IQM_POS,
        hitZone,
        TMP_HIT_REST_POS,
      );
      resolvedZone = res.hitZone;
      resolvedBone = res.boneIndex;
    } else {
      TMP_HIT_REST_POS.copy(TMP_HIT_IQM_POS);
    }

    // Deterministic organic splatter orientation seed per hit
    const seed =
      ((slot + 1) * 1.913 + Math.abs(TMP_HIT_REST_POS.x * 13.7 + TMP_HIT_REST_POS.y * 7.3 + TMP_HIT_REST_POS.z * 11.1)) %
      (Math.PI * 2);
    const sinSeed = Math.sin(seed);
    const cosSeed = Math.cos(seed);

    const rec = paintRecords[slot];
    rec.slot = slot;
    rec.restPos[0] = TMP_HIT_REST_POS.x;
    rec.restPos[1] = TMP_HIT_REST_POS.y;
    rec.restPos[2] = TMP_HIT_REST_POS.z;
    rec.localPos[0] = lx;
    rec.localPos[1] = ly;
    rec.localPos[2] = lz;
    rec.hitZone = resolvedZone;
    rec.boneIndex = resolvedBone;
    rec.radius = safeRadius;
    rec.colorHex = colorHex;
    rec.ageSec = 0;
    rec.wetness = 1.0;
    rec.seed = seed;

    if (usingIqm) {
      // Fast-path: IQM is active -> skip full scene-tree `root.updateMatrixWorld(true)` & hidden procedural uniforms!
      iqmHitUniforms.pos[slot].value.set(
        TMP_HIT_REST_POS.x,
        TMP_HIT_REST_POS.y,
        TMP_HIT_REST_POS.z,
        safeRadius,
      );
      iqmHitUniforms.col[slot].value.set(TMP_HIT_COLOR.r, TMP_HIT_COLOR.g, TMP_HIT_COLOR.b, 1.0);
      iqmHitUniforms.meta[slot].value.set(1.0, 0.0, sinSeed, cosSeed);
    } else {
      // Standalone procedural fallback path: transform into matching limb group local space
      root.updateMatrixWorld(true);
      TMP_HIT_WORLD.set(lx, ly, lz).applyMatrix4(root.matrixWorld);
      const procLimb = getProcLimbGroupForZone(resolvedZone, lx);
      TMP_HIT_PROC.copy(TMP_HIT_WORLD);
      procLimb.worldToLocal(TMP_HIT_PROC);

      procHitUniforms.pos[slot].value.set(
        TMP_HIT_PROC.x,
        TMP_HIT_PROC.y,
        TMP_HIT_PROC.z,
        safeRadius,
      );
      procHitUniforms.col[slot].value.set(TMP_HIT_COLOR.r, TMP_HIT_COLOR.g, TMP_HIT_COLOR.b, 1.0);
      procHitUniforms.meta[slot].value.set(1.0, 0.0, sinSeed, cosSeed);
      if (procHitUniforms.zone) {
        procHitUniforms.zone[slot].value = HIT_ZONE_TO_CODE[resolvedZone];
      }
    }
  };

  const addPaintHitFromOffset = (
    hitLocalOffset: Vec3,
    color: PaintHitColorInput,
    hitZone?: CharacterHitZone,
    radius = 0.21,
  ) => {
    convertHitLocalOffsetToRigLocal(hitLocalOffset, TMP_HIT_OFFSET_LOCAL);
    addPaintHit(TMP_HIT_OFFSET_LOCAL, color, radius, hitZone);
  };

  const getPaintHitCount = (): number => activeHitCount;

  const getPaintHits = (): readonly CharacterPaintHitRecord[] => {
    const out: CharacterPaintHitRecord[] = [];
    for (let i = 0; i < MAX_CHARACTER_PAINT_HITS; i++) {
      if (paintActive[i] !== 0) {
        const r = paintRecords[i];
        out.push({
          ...r,
          restPos: [r.restPos[0], r.restPos[1], r.restPos[2]],
          localPos: [r.localPos[0], r.localPos[1], r.localPos[2]],
        });
      }
    }
    return out;
  };

  const applyDisplayHexImpl = (hex: number) => {
    const cleanHex = (Number.isFinite(hex) ? Math.round(hex) : NEUTRAL_HEX) & 0xffffff;
    if (cleanHex === currentDisplayHex) return;
    currentDisplayHex = cleanHex;
    if (iqmSurface) {
      iqmSurface.uTeamColor.value.setHex(cleanHex);
    } else {
      for (let i = 0; i < allKitSurfaces.length; i++) {
        allKitSurfaces[i].uTeamColor.value.setHex(cleanHex);
      }
      podMat.color.setHex(cleanHex);
      podMat.emissive.setHex(cleanHex);
    }
  };

  const setTeamColorImpl = (color: RigTeamColor) => {
    const hex = resolveRigColorHex(color);
    if (color === currentColor && currentDisplayHex === hex) return;
    currentColor = color;
    applyDisplayHexImpl(hex);

    // In single-atlas mode, changing `uTeamColor` updates ALL kit parts & IQM instantaneously (0 texture swaps!)
    if (!usingSingleAtlas && resolvedSharedAtlas === null && color !== 'neutral') {
      const legacyKit = acquireTeamKitTextures(color, (upgraded) => {
        if (!disposed && currentColor === color && !usingSingleAtlas) applyLegacyFallbackKit(upgraded);
      });
      applyLegacyFallbackKit(legacyKit);
    } else if (!usingSingleAtlas) {
      applyLegacyFallbackKit(makeInitialKitFallback(color));
    }
  };

  const setDisplayColorImpl = (color: number | RigTeamColor) => {
    if (typeof color === 'string') {
      setTeamColorImpl(color);
      return;
    }
    applyDisplayHexImpl(color);
  };

  const setVisibilityRimImpl = (enabled: boolean, strength?: number) => {
    const clamped = enabled
      ? clampVisibilityRimStrength(strength !== undefined ? strength : DEFAULT_VISIBILITY_RIM_STRENGTH)
      : 0;
    const nextEnabled = enabled && clamped > 0;
    const nextStrength = nextEnabled ? clamped : 0;
    if (nextEnabled === visRimEnabled && nextStrength === visRimStrength) return;
    visRimEnabled = nextEnabled;
    visRimStrength = nextStrength;
    if (iqmSurface) {
      iqmSurface.uVisRimBoost.value = visRimStrength;
      iqmSurface.material.depthTest = true;
    } else {
      for (let i = 0; i < allKitSurfaces.length; i++) {
        allKitSurfaces[i].uVisRimBoost.value = visRimStrength;
        allKitSurfaces[i].material.depthTest = true;
      }
    }
  };

  const getVisibilityRimStateImpl = (): VisibilityRimState => ({
    enabled: visRimEnabled,
    strength: visRimEnabled ? visRimStrength : 0,
  });

  const applyTeamPaletteImpl = (
    playerTeam: TeamId | 0 | null | undefined,
    localTeam: TeamId | 0 | null | undefined,
    mapColors: TeamColorsMap | undefined,
    mode: TeamPaletteMode,
    highContrastRim: boolean | number = false,
  ): ResolvedPlayerDisplayColor => {
    const m1 = mapColors?.[1];
    const m2 = mapColors?.[2];
    const m3 = mapColors?.[3];
    const m4 = mapColors?.[4];
    if (
      palCacheValid &&
      palCacheResolved !== null &&
      playerTeam === palCachePlayerTeam &&
      localTeam === palCacheLocalTeam &&
      mode === palCacheMode &&
      highContrastRim === palCacheRim &&
      m1 === palCacheMap1 &&
      m2 === palCacheMap2 &&
      m3 === palCacheMap3 &&
      m4 === palCacheMap4 &&
      currentDisplayHex === palCacheResolved.hex &&
      (visRimEnabled ? visRimStrength : 0) === palCacheResolved.rimStrength
    ) {
      return palCacheResolved;
    }

    const resolved = Object.freeze(
      resolvePlayerDisplayColor(playerTeam, localTeam, mapColors, mode, highContrastRim),
    );
    if (resolved.isNeutral) {
      setTeamColorImpl('neutral');
    } else if (mode === 'classic_map' && resolved.semanticColor !== 'neutral') {
      setTeamColorImpl(resolved.semanticColor);
    } else {
      setDisplayColorImpl(resolved.hex);
    }
    setVisibilityRimImpl(resolved.rimStrength > 0, resolved.rimStrength);

    palCacheValid = true;
    palCachePlayerTeam = playerTeam;
    palCacheLocalTeam = localTeam;
    palCacheMode = mode;
    palCacheRim = highContrastRim;
    palCacheMap1 = m1;
    palCacheMap2 = m2;
    palCacheMap3 = m3;
    palCacheMap4 = m4;
    palCacheResolved = resolved;
    // Keep any currently carried back-flag color synced immediately when accessibility/contrast palette switches
    if (carriedFlagVisible && lastCarriedFlagColor !== null) {
      syncCarriedFlagColor(lastCarriedFlagColor);
    }
    return resolved;
  };

  // Resolves carried back-flag hex across all 4 team colors + neutral gold, respecting active accessibility/contrast palettes!
  const resolveCarriedFlagHex = (flagColor: RigTeamColor): number => {
    if (flagColor === 'neutral') return NEUTRAL_FLAG_GOLD_HEX;
    if (palCacheValid && palCacheMode !== 'classic_map') {
      let flagTeamId: TeamId | 0 = 0;
      if (palCacheMap1 === flagColor) flagTeamId = 1;
      else if (palCacheMap2 === flagColor) flagTeamId = 2;
      else if (palCacheMap3 === flagColor) flagTeamId = 3;
      else if (palCacheMap4 === flagColor) flagTeamId = 4;
      if (flagTeamId !== 0) {
        return resolveTeamDisplayHex(flagTeamId, undefined, palCacheMode, palCacheLocalTeam);
      }
    }
    return CLASSIC_TEAM_HEX[flagColor] ?? TEAM_HEX[flagColor] ?? NEUTRAL_FLAG_GOLD_HEX;
  };

  const syncCarriedFlagColor = (flagColor: RigTeamColor) => {
    const fHex = resolveCarriedFlagHex(flagColor);
    lastCarriedFlagColor = flagColor;
    if (fHex !== lastCarriedFlagHex) {
      lastCarriedFlagHex = fHex;
      cClothHandle.uFlagColor.value.setHex(fHex);
      cClothHandle.material.color.setHex(fHex);
    }
  };

  // Zero-GC helper: updates carried CTF flag visibility, team/palette color & velocity-driven cloth billow ONLY when visible!
  const syncCarriedFlag = (carryingFlagColor: RigTeamColor | null, horizSpeed: number, dt: number) => {
    if (carryingFlagColor) {
      if (!carriedFlagVisible) {
        carriedFlag.visible = true;
        carriedFlagVisible = true;
      }
      if (carryingFlagColor !== lastCarriedFlagColor || lastCarriedFlagHex < 0) {
        syncCarriedFlagColor(carryingFlagColor);
      }
      const targetSpeed =
        Number.isFinite(horizSpeed) && horizSpeed > 0 ? Math.min(1.5, horizSpeed / 8.8) : 0;
      smoothFlagSpeed += (targetSpeed - smoothFlagSpeed) * Math.min(1, dt * 8);
      if (Math.abs(smoothFlagSpeed - lastFlagSpeedUniform) > 0.002) {
        lastFlagSpeedUniform = smoothFlagSpeed;
        cClothHandle.uCarrierSpeed.value = smoothFlagSpeed;
      }
      if (smoothFlagSpeed > 0.005) {
        flagWavePhase = (flagWavePhase + dt * (smoothFlagSpeed * 6.4)) % CARRIED_FLAG_PHASE_WRAP;
        if (Math.abs(flagWavePhase - lastFlagPhaseUniform) > 0.001) {
          lastFlagPhaseUniform = flagWavePhase;
          cClothHandle.uWavePhase.value = flagWavePhase;
        }
      }
    } else if (carriedFlagVisible) {
      carriedFlag.visible = false;
      carriedFlagVisible = false;
      smoothFlagSpeed = 0;
      if (lastFlagSpeedUniform !== 0) {
        lastFlagSpeedUniform = 0;
        cClothHandle.uCarrierSpeed.value = 0;
      }
    }
  };

  return {
    root,
    initialMarkerReady,
    setTeamColor: setTeamColorImpl,
    setDisplayColor: setDisplayColorImpl,
    setVisibilityRim: setVisibilityRimImpl,
    getVisibilityRimState: getVisibilityRimStateImpl,
    applyTeamPalette: applyTeamPaletteImpl,

    update(dtSec: number) {
      explicitUpdateUsed = true;
      stepPaintHits(dtSec);
    },

    addPaintHit,
    addPaintHitFromOffset,
    clearPaintHits,
    getPaintHitCount,
    getPaintHits,

    setActiveMarker(marker: MarkerId) {
      if (marker !== currentMarker) {
        attachMarker(marker);
      }
    },

    triggerRecoil(kick = 0.045) {
      recoilKick = Math.min(1.0, recoilKick + kick * 12);
    },

    setAlive(alive: boolean) {
      if (!aliveState && alive) {
        gait.reset();
        duckBlend = slideBlend = airBlend = recoilKick = surrenderBlend = kneelBlend = 0;
        curClip = 'stand';
        clipCrossfade = 1;
        hasPrevPos = false;
      }
      aliveState = alive;
      if (alive) {
        explicitElimPose = 'none';
      }
    },

    setEliminatedPose(mode: EliminatedPose) {
      explicitElimPose = mode;
      if (mode !== 'none') {
        aliveState = false;
      }
    },

    getRightHandWorldMatrix(out?: THREE.Matrix4): THREE.Matrix4 | null {
      const mount = iqmMarkerMount ?? gunPivot;
      root.updateMatrixWorld(true);
      const target = out ?? handWorldOut;
      target.copy(mount.matrixWorld);
      return target;
    },

    isUsingIqm(): boolean {
      return iqmMesh !== null && iqmGroup.visible;
    },

    dispose() {
      disposed = true;
      for (let i = 0; i < allKitSurfaces.length; i++) {
        allKitSurfaces[i].material.dispose();
      }
      iqmSurface?.material.dispose();
      harnessMat.dispose();
      podMat.dispose();
      poleMat.dispose();
      cClothHandle.material.dispose();
    },

    setPose(
      ducked: boolean,
      stridePhase: number,
      pitch: number,
      carryingFlagColor: RigTeamColor | null,
      extra?: ThirdPersonPoseExtra,
    ) {
      if (extra?.marker && extra.marker !== currentMarker) {
        attachMarker(extra.marker);
      }
      if (extra?.isSpectator) {
        setTeamColorImpl('neutral');
      }
      if (extra?.alive !== undefined) {
        aliveState = extra.alive;
        if (extra.alive && extra.eliminatedPose === undefined) {
          explicitElimPose = 'none';
        }
      }
      if (extra?.eliminatedPose !== undefined) {
        explicitElimPose = extra.eliminatedPose;
      }

      const nowMs = typeof performance !== 'undefined' ? performance.now() : lastPosePerfMs + 16;
      const rawDt = extra?.dt ?? (nowMs - lastPosePerfMs) * 0.001;
      lastPosePerfMs = nowMs;
      const dt = Math.max(0.001, Math.min(0.05, Number.isFinite(rawDt) && rawDt > 0 ? rawDt : 0.016));
      if (!explicitUpdateUsed) {
        stepPaintHits(dt);
      }

      const cx = root.position.x;
      const cy = root.position.y;
      const cz = root.position.z;
      let vx = 0;
      let vy = 0;
      let vz = 0;
      if (extra?.velocity) {
        vx = extra.velocity[0] * IQM_Q2_TO_M;
        vy = extra.velocity[2] * IQM_Q2_TO_M;
        vz = -extra.velocity[1] * IQM_Q2_TO_M;
        prevX = cx;
        prevY = cy;
        prevZ = cz;
        hasPrevPos = true;
      } else if (hasPrevPos) {
        const dx = cx - prevX;
        const dy = cy - prevY;
        const dz = cz - prevZ;
        const jumpDistSq = dx * dx + dy * dy + dz * dz;
        if (jumpDistSq > 12.25) {
          clearPaintHits();
          gait.reset();
        } else {
          const invDt = 1 / dt;
          vx = dx * invDt;
          vy = dy * invDt;
          vz = dz * invDt;
        }
        prevX = cx;
        prevY = cy;
        prevZ = cz;
      } else {
        prevX = cx;
        prevY = cy;
        prevZ = cz;
        hasPrevPos = true;
      }

      gait.advance(vx, vy, vz, root.rotation.y, extra?.onGround ?? Math.abs(vy) < 1.35, ducked, dt);
      const horizSpeed = gait.speed;
      const moveNorm = Math.min(1.25, horizSpeed / 8.8);

      const effectiveElim: EliminatedPose =
        explicitElimPose !== 'none' ? explicitElimPose : !aliveState ? 'hands_up' : 'none';
      const wantHandsUp = effectiveElim === 'hands_up' ? 1 : 0;
      const wantKneel = effectiveElim === 'kneel' ? 1 : 0;
      const isEliminated = effectiveElim !== 'none';

      const blendRate = Math.min(1, dt * 13);
      duckBlend += (((ducked || wantKneel > 0) ? 1 : 0) - duckBlend) * blendRate;
      const wantSlide = ducked && !isEliminated && horizSpeed > 4.6 ? 1 : 0;
      slideBlend += (wantSlide - slideBlend) * Math.min(1, dt * 11);
      const wantAir =
        extra?.onGround !== undefined
          ? extra.onGround
            ? 0
            : 1
          : Math.abs(gait.up) > 1.35
            ? 1
            : 0;
      airBlend += (wantAir - airBlend) * (1 - Math.exp(-dt * 32));
      surrenderBlend += ((wantHandsUp > 0 || wantKneel > 0 ? 1 : 0) - surrenderBlend) * Math.min(1, dt * 10);
      kneelBlend += (wantKneel - kneelBlend) * Math.min(1, dt * 10);
      recoilKick = Math.max(0, recoilKick - dt * 9.5);

      const clampedPitch = Math.max(-1.15, Math.min(1.15, pitch));
      const fwdSign = gait.direction;
      const strafeRatio = horizSpeed > 0.5 ? gait.side / Math.max(1.5, horizSpeed) : 0;

      // -----------------------------------------------------------------------
      // PATH A: REAL GPU-SKINNED `players/male/tris.iqm` (1 DRAW CALL BODY!)
      // -----------------------------------------------------------------------
      if (iqmLoaded && iqmSkeleton && iqmMesh) {
        const firing = Boolean(extra?.firing) || recoilKick > 0.14;
        let targetClip: IqmPlayerClipName;
        if (effectiveElim === 'hands_up' && airBlend > 0.35) {
          // Keep the feet in flight until the server has resolved the landing.
          // The surrender overlay already raises the marker arm.
          targetClip = 'jump';
        } else if (effectiveElim === 'hands_up') {
          targetClip = 'elim_surrender';
        } else if (effectiveElim === 'kneel') {
          targetClip = 'elim_kneel';
        } else if (airBlend > (curClip === 'jump' ? 0.3 : 0.55)) {
          targetClip = 'jump';
        } else {
          targetClip = gait.groundClip(duckBlend > 0.45, firing);
        }

        if (targetClip !== curClip) {
          const reverse = targetClip === prevClip && clipCrossfade < 1;
          const nextTime = reverse ? prevClipTime : 0;
          prevClip = curClip;
          prevClipTime = curClipTime;
          curClip = targetClip;
          curClipTime = nextTime;
          clipCrossfade = reverse ? 1 - clipCrossfade : 0;
        }

        curClipTime = curClip === 'run' || curClip === 'crouch_walk'
          ? gait.step * IQM_PLAYER_CLIPS[curClip].numFrames / IQM_PLAYER_CLIPS[curClip].fps
          : curClip === 'jump' ? gait.flight / IQM_PLAYER_CLIPS.jump.fps : curClipTime + dt;
        if (clipCrossfade < 1.0) {
          prevClipTime = prevClip === 'run' || prevClip === 'crouch_walk'
            ? gait.step * IQM_PLAYER_CLIPS[prevClip].numFrames / IQM_PLAYER_CLIPS[prevClip].fps
            : prevClip === 'jump' ? prevClipTime : prevClipTime + dt;
          const crossJump = curClip === 'jump' || prevClip === 'jump';
          clipCrossfade = Math.min(1.0, clipCrossfade + dt * (crossJump ? 14 : 9));
        }

        const totalFrames = iqmLoaded.model.numFrames;
        sampleIqmClipFrame(curClip, curClipTime, totalFrames, sampleCur);
        const useCrossfade = clipCrossfade < 0.999;
        if (useCrossfade) {
          sampleIqmClipFrame(prevClip, prevClipTime, totalFrames, samplePrev);
        }

        boneOverlay.aimPitchRad = isEliminated ? 0 : clampedPitch;
        boneOverlay.travelYawRad = isEliminated ? 0 : gait.hips;
        boneOverlay.recoilKick = isEliminated ? 0 : recoilKick * 0.28;
        boneOverlay.surrenderBlend = effectiveElim === 'hands_up' ? surrenderBlend : 0;
        boneOverlay.kneelBlend = kneelBlend;
        boneOverlay.pelvisRollRad =
          -strafeRatio * 0.14 * Math.min(1, moveNorm) +
          slideBlend * (strafeRatio >= 0 ? -0.22 : 0.22);

        applyIqmBlendedPoseToBones(
          iqmLoaded.model,
          useCrossfade ? samplePrev : sampleCur,
          useCrossfade ? sampleCur : null,
          useCrossfade ? clipCrossfade * clipCrossfade * (3 - 2 * clipCrossfade) : 0,
          iqmSkeleton.bones,
          boneOverlay,
        );

        stance?.apply(iqmSkeleton.bones, currentMarker, clampedPitch, boneOverlay.pelvisRollRad,
          recoilKick, airBlend, duckBlend, surrenderBlend, gait.compression, gait.up);

        // Sync carried CTF flag height cleanly with standing vs crouching/kneeling posture (only while carrying & changed!)
        if (carryingFlagColor && iqmFlagAnchor) {
          const isLow = duckBlend > 0.01 || kneelBlend > 0.01 ? Math.max(duckBlend, kneelBlend) : 0;
          if (Math.abs(isLow - lastFlagAnchorLow) > 1e-4) {
            lastFlagAnchorLow = isLow;
            iqmFlagAnchor.position.set(0, 0.76 - isLow * 0.42, 0.04 + isLow * 0.08);
          }
        }
        syncCarriedFlag(carryingFlagColor, horizSpeed, dt);
        return;
      }

      // -----------------------------------------------------------------------
      // PATH B: 100% STANDALONE PROCEDURAL ARTICULATED ATHLETE FALLBACK
      // -----------------------------------------------------------------------
      idlePhase += dt * 2.4;
      if (horizSpeed > 0.45) {
        runCycle += dt * Math.min(15, horizSpeed * 1.45);
      }
      const phase = stridePhase > 0.001 ? stridePhase : runCycle;
      const moveWeight = Math.min(1, horizSpeed / 2.2) * (1 - slideBlend) * (1 - airBlend * 0.75);

      const pelvisStrafeYaw = -strafeRatio * 0.34 * fwdSign * moveWeight;

      const runBounce = Math.abs(Math.sin(phase)) * 0.042 * moveWeight;
      const breathY = Math.sin(idlePhase) * 0.008 * (1 - moveWeight);
      const crouchDrop = duckBlend * (0.28 + slideBlend * 0.08 + kneelBlend * 0.07);
      pelvis.position.set(
        slideBlend * (strafeRatio >= 0 ? 0.05 : -0.05),
        -0.02 + runBounce + breathY - crouchDrop + airBlend * 0.07,
        slideBlend * 0.06,
      );

      pelvis.rotation.set(
        slideBlend * 0.28 + airBlend * -0.08,
        pelvisStrafeYaw + slideBlend * (strafeRatio >= 0 ? -0.32 : 0.32),
        -strafeRatio * 0.07 * moveWeight + slideBlend * (strafeRatio >= 0 ? -0.24 : 0.24),
      );

      const swingDir = fwdSign;
      const sL = Math.sin(phase) * swingDir;
      const sR = -sL;
      const strideAmp = (0.64 + Math.min(0.28, moveNorm * 0.24)) * moveWeight;

      let lHipX = sL * strideAmp;
      let rHipX = sR * strideAmp;
      let lKneeX = -Math.max(0.08, -sL * 0.94 * moveWeight + Math.max(0, sL) * 0.22 * moveWeight);
      let rKneeX = -Math.max(0.08, -sR * 0.94 * moveWeight + Math.max(0, sR) * 0.22 * moveWeight);
      let lAnkleX = -(lHipX * 0.35 + lKneeX * 0.45);
      let rAnkleX = -(rHipX * 0.35 + rKneeX * 0.45);

      const staticDuck = duckBlend * (1 - slideBlend);
      if (staticDuck > 0.001) {
        lHipX = lHipX * (1 - staticDuck) + 0.92 * staticDuck;
        rHipX = rHipX * (1 - staticDuck) + 0.78 * staticDuck;
        lKneeX = lKneeX * (1 - staticDuck) + -1.58 * staticDuck;
        rKneeX = rKneeX * (1 - staticDuck) + -1.44 * staticDuck;
        lAnkleX = lAnkleX * (1 - staticDuck) + 0.66 * staticDuck;
        rAnkleX = rAnkleX * (1 - staticDuck) + 0.66 * staticDuck;
      }

      if (slideBlend > 0.001) {
        lHipX = lHipX * (1 - slideBlend) + 1.18 * slideBlend;
        lKneeX = lKneeX * (1 - slideBlend) + -0.24 * slideBlend;
        lAnkleX = lAnkleX * (1 - slideBlend) + -0.32 * slideBlend;

        rHipX = rHipX * (1 - slideBlend) + -0.36 * slideBlend;
        rKneeX = rKneeX * (1 - slideBlend) + -1.62 * slideBlend;
        rAnkleX = rAnkleX * (1 - slideBlend) + 0.45 * slideBlend;
      }

      if (airBlend > 0.001) {
        lHipX = lHipX * (1 - airBlend) + 0.82 * airBlend;
        lKneeX = lKneeX * (1 - airBlend) + -1.24 * airBlend;
        lAnkleX = lAnkleX * (1 - airBlend) + -0.22 * airBlend;

        rHipX = rHipX * (1 - airBlend) + 0.38 * airBlend;
        rKneeX = rKneeX * (1 - airBlend) + -1.46 * airBlend;
        rAnkleX = rAnkleX * (1 - airBlend) + -0.3 * airBlend;
      }

      leftLeg.hip.rotation.set(lHipX, 0, 0.03 + slideBlend * 0.14);
      leftLeg.knee.rotation.set(lKneeX, 0, 0);
      leftLeg.ankle.rotation.set(lAnkleX, 0, 0);

      rightLeg.hip.rotation.set(rHipX, 0, -0.03 - slideBlend * 0.12);
      rightLeg.knee.rotation.set(rKneeX, 0, 0);
      rightLeg.ankle.rotation.set(rAnkleX, 0, 0);

      const runLeanFwd = 0.09 * moveWeight + 0.2 * staticDuck + 0.12 * airBlend - 0.14 * slideBlend;
      const spineTwistY = -pelvisStrafeYaw * 0.88 - slideBlend * (strafeRatio >= 0 ? -0.26 : 0.26);
      const spinePitch = clampedPitch * 0.28 - runLeanFwd + recoilKick * 0.06;

      upperBody.rotation.set(spinePitch, spineTwistY, -pelvis.rotation.z * 0.65);

      headGroup.rotation.set(
        clampedPitch * 0.52 + runLeanFwd * 0.45 - surrenderBlend * 0.15,
        -spineTwistY * 0.25,
        -upperBody.rotation.z * 0.5,
      );

      const gunPitch =
        clampedPitch * 0.68 +
        runLeanFwd * 0.45 +
        recoilKick * 0.18 +
        surrenderBlend * 0.95;
      const gunYaw = -0.05 - slideBlend * 0.05;
      gunPivot.position.set(
        0.185 - duckBlend * 0.015,
        0.34 - duckBlend * 0.015 + surrenderBlend * 0.18,
        -0.19 + recoilKick * 0.045 - duckBlend * 0.02,
      );
      gunPivot.rotation.set(gunPitch, gunYaw, surrenderBlend * -0.25);

      TMP_GUN_EULER.set(gunPivot.rotation.x, gunPivot.rotation.y, gunPivot.rotation.z, 'YXZ');
      TMP_GUN_QUAT.setFromEuler(TMP_GUN_EULER);

      TMP_RH_TARGET.set(0.012, -0.025, -0.02).applyQuaternion(TMP_GUN_QUAT).add(gunPivot.position);

      TMP_LH_TARGET.set(-0.015, -0.035, currentMarker === 'pgp' ? -0.15 : -0.24)
        .applyQuaternion(TMP_GUN_QUAT)
        .add(gunPivot.position);
      if (surrenderBlend > 0.01) {
        TMP_LH_TARGET.x += (-0.34 - TMP_LH_TARGET.x) * surrenderBlend;
        TMP_LH_TARGET.y += (0.86 - TMP_LH_TARGET.y) * surrenderBlend;
        TMP_LH_TARGET.z += (-0.08 - TMP_LH_TARGET.z) * surrenderBlend;
      }

      solveTwoBoneArm(rightArm.shoulder, rightArm.elbow, TMP_SHOULDER_R, TMP_RH_TARGET, 1.0, 0.27, 0.25);
      solveTwoBoneArm(leftArm.shoulder, leftArm.elbow, TMP_SHOULDER_L, TMP_LH_TARGET, -1.0, 0.27, 0.25);

      syncCarriedFlag(carryingFlagColor, horizSpeed, dt);
    },
  };
}

export const createRemoteAthleteRig = createCharacterRig;
