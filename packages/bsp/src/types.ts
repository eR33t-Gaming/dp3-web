export type Vec3 = [number, number, number];

export type TeamColor = 'red' | 'blue' | 'purple' | 'yellow';

export type TeamId = 1 | 2 | 3 | 4;
export type TeamColorsMap = { 1: TeamColor; 2: TeamColor; 3?: TeamColor; 4?: TeamColor };
export type TeamScoresMap = { 1: number; 2: number; 3?: number; 4?: number };
export type TeamAliveMap = { 1: number; 2: number; 3?: number; 4?: number };

export const DEFAULT_TEAM_COLORS: Readonly<Record<TeamId, TeamColor>> = Object.freeze({
  1: 'red',
  2: 'blue',
  3: 'yellow',
  4: 'purple',
});

export function isTeamId(v: unknown): v is TeamId {
  return v === 1 || v === 2 || v === 3 || v === 4;
}

export function getTeamColor(colors: TeamColorsMap | undefined, team: TeamId): TeamColor {
  return colors?.[team] ?? DEFAULT_TEAM_COLORS[team];
}

export type BreakableMaterial = 'glass' | 'crate' | 'wood' | 'metal' | 'stone' | 'default';

export interface BspDoorEntity {
  id: string;
  modelIndex: number;
  mins: Vec3;
  maxs: Vec3;
  origin: Vec3;
  moveDir: Vec3;
  travelDist: number;
  speed: number;
  lip: number;
  waitMs: number;
  startOpen: boolean;
  targetname?: string;
}

export interface BspBreakableEntity {
  id: string;
  modelIndex: number;
  mins: Vec3;
  maxs: Vec3;
  origin: Vec3;
  health: number;
  material: BreakableMaterial;
  texture: string;
  targetname?: string;
}

export interface BspFuncModelEntity {
  id: string;
  origin: Vec3;
  angles: Vec3;
  model: string;
  skin?: string;
  scale?: number;
}

export interface BspIntermissionPoint {
  origin: Vec3;
  angles: Vec3;
}

export interface BspTargetSpeaker {
  origin: Vec3;
  noise: string;        // e.g. 'world/cricket.wav' (normalized forward slashes, trimmed)
  spawnflags: number;   // Q2 bit 1 = looped_on, bit 2 = looped_off
  attenuation: number;  // default 1
  volume: number;       // 0..1, default 1
}

export const CONTENTS_SOLID = 0x1;
export const CONTENTS_WINDOW = 0x2;
export const CONTENTS_LAVA = 0x8;
export const CONTENTS_SLIME = 0x10;
export const CONTENTS_WATER = 0x20;
export const CONTENTS_PLAYERCLIP = 0x10000;
export const CONTENTS_LADDER = 0x20000000;

export const MASK_PLAYERSOLID = CONTENTS_SOLID | CONTENTS_WINDOW | CONTENTS_PLAYERCLIP;
export const MASK_SHOT = CONTENTS_SOLID | CONTENTS_WINDOW;

export const SURF_LIGHT = 0x1;
export const SURF_SLICK = 0x2;
export const SURF_SKY = 0x4;
export const SURF_WARP = 0x8;
export const SURF_TRANS33 = 0x10;
export const SURF_TRANS66 = 0x20;
export const SURF_FLOWING = 0x40;
export const SURF_NODRAW = 0x80;

export interface BspPlane {
  normal: Vec3;
  dist: number;
  type: number;
}

export interface BspTexInfo {
  uAxis: Vec3;
  uOffset: number;
  vAxis: Vec3;
  vOffset: number;
  flags: number;
  value: number;
  texture: string;
  nextTexInfo: number;
}

export interface BspFace {
  planeNum: number;
  side: number;
  texInfo: number;
  vertices: Vec3[];
  uvs: [number, number][];
  normal: Vec3;
  surfaceFlags: number;
  texture: string;
  /** Optional IBSP v38 Lump 7 byte offset (-1 if unlit) */
  lightOffset?: number;
  /** Optional Quake 2 light style indices (255 = unused) */
  styles?: [number, number, number, number];
  /** Optional minimum lightmap luxel coordinates [floor(minU/16), floor(minV/16)] */
  lightmapMin?: [number, number];
  /** Optional lightmap dimensions [width, height] in luxels */
  lightmapExtents?: [number, number];
  /** Optional baked RGB luxels (length = width * height * 3) */
  lightmapRgb?: Uint8Array;
}

export interface BspBrushSide {
  plane: BspPlane;
  surfaceFlags: number;
}

export interface BspBrush {
  index: number;
  contents: number;
  sides: BspBrushSide[];
  mins: Vec3;
  maxs: Vec3;
}

export interface BspSubModel {
  index: number;
  mins: Vec3;
  maxs: Vec3;
  origin: Vec3;
  headNode: number;
  firstFace: number;
  numFaces: number;
}

export interface BspEntity {
  classname: string;
  properties: Record<string, string>;
  origin?: Vec3;
  angle?: number;
  teamnumber?: number;
  modelIndex?: number;
}

export interface SpawnLoadout {
  marker?: string;
  barrel?: string;
  ammo?: number;
  hopper?: number;
  co2?: string;
}

export interface BspSpawnPoint {
  origin: Vec3;
  yaw: number; // radians, Q2 Z-up (+X = 0, +Y = PI/2)
  team: TeamId;
  loadout?: SpawnLoadout;
}

export interface BspFlagPoint {
  id: string;
  origin: Vec3;
  team: 0 | TeamId; // 0 = neutral center flag (e.g., blitz)
}

export interface BspBaseZone {
  team: TeamId;
  mins: Vec3;
  maxs: Vec3;
  center: Vec3;
}

export type BspPickupKind = 'marker' | 'ammo' | 'co2' | 'barrel' | 'hopper' | 'grenade';

export interface BspPickupPoint {
  id: string;
  kind: BspPickupKind;
  subtype: string;
  origin: Vec3;
}

export interface BspMaterialDef {
  key: string;
  textureBase?: string;
  textureNormals?: string;
  textureHeight?: string;
  textureEmissive?: string;
  originalWidth?: number;
  originalHeight?: number;
  bumpScale?: number;
  metalnessFactor?: number;
  roughnessOverride?: number;
  isLight?: boolean;
}

export interface BspLookConfig {
  sky?: string;
  sunPitch?: number;
  sunYaw?: number;
  sunColor?: [number, number, number];
  ambientColor?: [number, number, number];
  fogColor?: [number, number, number];
  fogDensity?: number;
  exposure?: number;
}

export interface TraceResult {
  fraction: number;
  endpos: Vec3;
  planeNormal: Vec3;
  surfaceFlags: number;
  contents: number;
  startsolid: boolean;
  allsolid: boolean;
  hit: boolean;
}

export interface BspMapData {
  name: string;
  title: string;
  source: 'bsp' | 'builtin';
  sky: string;
  gamemodeHint: 'ctf' | 'center_ctf' | 'elim';
  teamColors: TeamColorsMap;
  activeTeamCount?: 2 | 4;
  bounds: { mins: Vec3; maxs: Vec3 };
  faces: BspFace[];
  brushes: BspBrush[];
  submodels: BspSubModel[];
  entities: BspEntity[];
  spawns: BspSpawnPoint[];
  flags: BspFlagPoint[];
  bases: BspBaseZone[];
  pickups: BspPickupPoint[];
  doors?: BspDoorEntity[];
  breakables?: BspBreakableEntity[];
  funcModels?: BspFuncModelEntity[];
  intermission?: BspIntermissionPoint;
  speakers: BspTargetSpeaker[];
  sunDir?: Vec3;
  sunColor?: [number, number, number];
  ambientLight?: number;
  /** Optional raw IBSP v38 Lump 7 (LUMP_LIGHTING) RGB data */
  lightingLump?: Uint8Array;
  /** Optional count of faces with valid baked Lump 7 lightmaps */
  litFaceCount?: number;
}
