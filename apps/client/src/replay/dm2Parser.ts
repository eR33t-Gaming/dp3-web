/**
 * Clean-room binary parser for Quake II / Digital Paint: Paintball 2 Protocol-34 `.dm2` demos.
 *
 * Implements the little-endian length-prefixed wire stream specification with full
 * `UPDATE_BACKUP = 16` delta-frame reconstruction, entity delta state, playerstate decoding,
 * DP2 `svc_*` extensions (`svc_download3start`), DP2 `TE_*` temporary entities (paint splatters,
 * smoke grenade puffs, sparks, splashes, explosions), multi-map segment tracking, and DP2
 * binary-encoded print/event/scoreboard helpers.
 *
 * Zero external dependencies — safe in browsers, Web Workers, Node.js, and Vitest.
 */

// ============================================================================
// PROTOCOL-34 WIRE CONSTANTS
// ============================================================================

export const DM2_PROTOCOL_VERSION = 34;
export const DM2_UPDATE_BACKUP = 16;
export const DM2_UPDATE_MASK = DM2_UPDATE_BACKUP - 1;
export const DM2_MAX_EDICTS = 1024;
export const DM2_MAX_CLIENTS = 256;
export const DM2_MAX_ITEMS = 256;
export const DM2_MAX_STATS = 32;
export const DM2_MAX_CONFIGSTRINGS = 2080;
export const DM2_FRAME_INTERVAL_MS = 100;

/** Max reasonable length of a single demo message block (supports vanilla 1400 & extended engines). */
const DM2_MAX_BLOCK_BYTES = 65536;
const DM2_MIN_SERVERDATA_BLOCK_BYTES = 14;
const DP3D_MAGIC_0 = 0x44; // 'D'
const DP3D_MAGIC_1 = 0x50; // 'P'
const DP3D_MAGIC_2 = 0x33; // '3'
const DP3D_MAGIC_3 = 0x44; // 'D'

/** Server-to-client wire opcodes (Quake II Protocol 34 + DP2 extensions). */
export const DM2_SVC = {
  BAD: 0,
  MUZZLEFLASH: 1,
  MUZZLEFLASH2: 2,
  TEMP_ENTITY: 3,
  LAYOUT: 4,
  INVENTORY: 5,
  NOP: 6,
  DISCONNECT: 7,
  RECONNECT: 8,
  SOUND: 9,
  PRINT: 10,
  STUFFTEXT: 11,
  SERVERDATA: 12,
  CONFIGSTRING: 13,
  SPAWNBASELINE: 14,
  CENTERPRINT: 15,
  DOWNLOAD: 16,
  PLAYERINFO: 17,
  PACKETENTITIES: 18,
  DELTAPACKETENTITIES: 19,
  FRAME: 20,
  /** DP2 fast-download header extension (also negotiated via `svextensions` stufftext). */
  DOWNLOAD3START: 37,
  EXTENSIONS: 38,
} as const;

/** Configstring table offsets (Protocol 34 + DP2 extensions). */
export const DM2_CS = {
  NAME: 0,
  CDTRACK: 1,
  SKY: 2,
  SKYAXIS: 3,
  SKYROTATE: 4,
  STATUSBAR: 5,
  AIRACCEL: 29,
  MAXCLIENTS: 30,
  MAPCHECKSUM: 31,
  MODELS: 32,
  SOUNDS: 288,
  IMAGES: 544,
  LIGHTS: 800,
  ITEMS: 1056,
  PLAYERSKINS: 1312,
  GENERAL: 1568,
  REQUIREDFILES: 1570,
  SERVERGVERSION: 1575,
  SERVEREVERSION: 1576,
  TEAMINDEXES: 1577,
  GAMETYPE: 1578,
  MOVEPHYSICS: 1579,
  EVENTS: 1824,
} as const;

/** `svc_playerinfo` delta bitmask flags. */
export const DM2_PS = {
  M_TYPE: 1 << 0,
  M_ORIGIN: 1 << 1,
  M_VELOCITY: 1 << 2,
  M_TIME: 1 << 3,
  M_FLAGS: 1 << 4,
  M_GRAVITY: 1 << 5,
  M_DELTA_ANGLES: 1 << 6,
  VIEWOFFSET: 1 << 7,
  VIEWANGLES: 1 << 8,
  KICKANGLES: 1 << 9,
  BLEND: 1 << 10,
  FOV: 1 << 11,
  WEAPONINDEX: 1 << 12,
  WEAPONFRAME: 1 << 13,
  RDFLAGS: 1 << 14,
} as const;

/** Player movement types (`playerState.pmType`). */
export const DM2_PM_TYPE = {
  NORMAL: 0,
  SPECTATOR: 1,
  DEAD: 2,
  GIB: 3,
  FREEZE: 4,
} as const;

/** Player movement flags (`playerState.pmFlags`). */
export const DM2_PMF = {
  DUCKED: 1 << 0,
  JUMP_HELD: 1 << 1,
  ON_GROUND: 1 << 2,
  TIME_WATERJUMP: 1 << 3,
  TIME_LAND: 1 << 4,
  TIME_TELEPORT: 1 << 5,
  NO_PREDICTION: 1 << 6,
} as const;

/** Entity delta wire bitmask flags (`svc_spawnbaseline` & `svc_packetentities`). */
export const DM2_U = {
  ORIGIN1: 1 << 0,
  ORIGIN2: 1 << 1,
  ANGLE2: 1 << 2,
  ANGLE3: 1 << 3,
  FRAME8: 1 << 4,
  EVENT: 1 << 5,
  REMOVE: 1 << 6,
  MOREBITS1: 1 << 7,
  NUMBER16: 1 << 8,
  ORIGIN3: 1 << 9,
  ANGLE1: 1 << 10,
  MODEL: 1 << 11,
  RENDERFX8: 1 << 12,
  EFFECTS8: 1 << 14,
  MOREBITS2: 1 << 15,
  SKIN8: 1 << 16,
  FRAME16: 1 << 17,
  RENDERFX16: 1 << 18,
  EFFECTS16: 1 << 19,
  MODEL2: 1 << 20,
  MODEL3: 1 << 21,
  MODEL4: 1 << 22,
  MOREBITS3: 1 << 23,
  OLDORIGIN: 1 << 24,
  SKIN16: 1 << 25,
  SOUND: 1 << 26,
  SOLID: 1 << 27,
} as const;

/** `svc_sound` presence flags. */
export const DM2_SND = {
  VOLUME: 1 << 0,
  ATTENUATION: 1 << 1,
  POS: 1 << 2,
  ENT: 1 << 3,
  OFFSET: 1 << 4,
} as const;

/** `svc_temp_entity` event types (`TE_*`). */
export const DM2_TE = {
  GUNSHOT: 0,
  BLOOD: 1,
  BLASTER: 2,
  RAILTRAIL: 3,
  SHOTGUN: 4,
  EXPLOSION1: 5,
  EXPLOSION2: 6,
  ROCKET_EXPLOSION: 7,
  GRENADE_EXPLOSION: 8,
  SPARKS: 9,
  SPLASH: 10,
  BUBBLETRAIL: 11,
  SCREEN_SPARKS: 12,
  SHIELD_SPARKS: 13,
  BULLET_SPARKS: 14,
  /** DP2 paintball impact & paint grenade splatter (`count === 16` places wall decal). */
  LASER_SPARKS: 15,
  PARASITE_ATTACK: 16,
  ROCKET_EXPLOSION_WATER: 17,
  GRENADE_EXPLOSION_WATER: 18,
  MEDIC_CABLE_ATTACK: 19,
  BFG_EXPLOSION: 20,
  BFG_BIGEXPLOSION: 21,
  BOSSTPORT: 22,
  BFG_LASER: 23,
  GRAPPLE_CABLE: 24,
  WELDING_SPARKS: 25,
  GREENBLOOD: 26,
  BLUEHYPERBLASTER: 27,
  PLASMA_EXPLOSION: 28,
  TUNNEL_SPARKS: 29,
  BLASTER2: 30,
  RAILTRAIL2: 31,
  FLAME: 32,
  LIGHTNING: 33,
  DEBUGTRAIL: 34,
  PLAIN_EXPLOSION: 35,
  FLASHLIGHT: 36,
  FORCEWALL: 37,
  HEATBEAM: 38,
  MONSTER_HEATBEAM: 39,
  STEAM: 40,
  BUBBLETRAIL2: 41,
  MOREBLOOD: 42,
  HEATBEAM_SPARKS: 43,
  HEATBEAM_STEAM: 44,
  /** DP2 smoke grenade cloud puff. */
  CHAINFIST_SMOKE: 45,
  ELECTRIC_SPARKS: 46,
  TRACKER_EXPLOSION: 47,
  TELEPORT_EFFECT: 48,
  DBALL_GOAL: 49,
  WIDOWBEAMOUT: 50,
  NUKEBLAST: 51,
  WIDOWSPLASH: 52,
  EXPLOSION1_BIG: 53,
  EXPLOSION1_NP: 54,
  FLECHETTE: 55,
} as const;

/** `svc_print` priority / DP2 channel levels. */
export const DM2_PRINT = {
  LOW: 0,
  MEDIUM: 1,
  HIGH: 2,
  CHAT: 3,
  POPUP: 11,
  ITEM: 12,
  EVENT: 13,
  SCOREDATA: 14,
  PINGDATA: 15,
  MAPLISTDATA: 16,
  POPUP_NOCON: 17,
  CHATN: 20,
  CHATN_TEAM: 21,
  CHATN_PRIVATE: 22,
  CHATN_ACTION: 23,
  CHATN_RESERVED: 24,
  CHATN_RESERVED2: 25,
} as const;

/** DP2 `playerState.stats[]` slot indices. */
export const DM2_STAT = {
  CO2_12G: 1,
  CO2_7OZ: 2,
  CO2_12OZ: 3,
  CO2_20OZ: 4,
  CO2BAR: 5,
  PB_MASK: 6,
  PB_HOPPER: 7,
  PB_BARREL: 8,
  PB_PAINTCOUNT: 9,
  PB_GRENADE: 10,
  OLD_PB_SMOKEGREN: 11,
  GUNTEMP: 12,
  LAYOUTS: 13,
  FRAGS: 14,
  FLASHES: 15,
  ALIVE_TEAM3: 16,
  ALIVE_TEAM4: 17,
  PB_TEAM1: 18,
  PB_TEAM2: 19,
  PB_TEAM3: 20,
  PB_TEAM4: 21,
  SCORE_TEAM1: 22,
  SCORE_TEAM2: 23,
  SCORE_TEAM3: 24,
  SCORE_TEAM4: 25,
  TIMELEFT: 26,
  ALIVE_TEAM1: 27,
  ALIVE_TEAM2: 28,
  STREAK: 29,
  ID: 30,
  UNUSED: 31,
} as const;

/** DP2 `PRINT_EVENT` game event IDs. */
export const DM2_GAME_EVENT = {
  NONE: 0,
  ENTER: 1,
  JOIN: 2,
  KILL: 3,
  GRAB: 5,
  CAP: 6,
  ROUNDSTART: 7,
  ROUNDOVER: 8,
  SUICIDE: 9,
  ADMINKILL: 10,
  FFIRE: 11,
  QUIT: 12,
  RESPAWN: 13,
  DROPFLAG: 14,
  DISCONNECT: 15,
  OVERTIME: 16,
  PONG_SCORE: 17,
  JAILESCAPE: 18,
} as const;

/** Entity impulse events (`entity.event`). */
export const DM2_EV = {
  NONE: 0,
  ITEM_RESPAWN: 1,
  FOOTSTEP: 2,
  FALLSHORT: 3,
  FALL: 4,
  FALLFAR: 5,
  PLAYER_TELEPORT: 6,
  OTHER_TELEPORT: 7,
} as const;

/** Selected entity `effects` bit flags. */
export const DM2_EF = {
  ROTATE: 0x00000001,
  GIB: 0x00000002,
  BLASTER: 0x00000008,
  ROCKET: 0x00000010,
  GRENADE: 0x00000020,
  HYPERBLASTER: 0x00000040,
  BFG: 0x00000080,
  COLOR_SHELL: 0x00000100,
  POWERSCREEN: 0x00000200,
  ANIM01: 0x00000400,
  ANIM23: 0x00000800,
  ANIM_ALL: 0x00001000,
  ANIM_ALLFAST: 0x00002000,
  TELEPORTER: 0x00020000,
  FLAG1: 0x00040000,
  FLAG2: 0x00080000,
} as const;

/** Selected entity `renderfx` bit flags. */
export const DM2_RF = {
  MINLIGHT: 1 << 0,
  VIEWERMODEL: 1 << 1,
  WEAPONMODEL: 1 << 2,
  FULLBRIGHT: 1 << 3,
  DEPTHHACK: 1 << 4,
  TRANSLUCENT: 1 << 5,
  FRAMELERP: 1 << 6,
  BEAM: 1 << 7,
  CUSTOMSKIN: 1 << 8,
  GLOW: 1 << 9,
  SHELL_RED: 1 << 10,
  SHELL_GREEN: 1 << 11,
  SHELL_BLUE: 1 << 12,
} as const;

// ============================================================================
// TYPES & EXPORTED INTERFACES
// ============================================================================

export type Dm2Vec3 = [number, number, number];
export type Dm2TeamColorName = 'red' | 'blue' | 'purple' | 'yellow';

export interface Dm2ServerData {
  protocol: number;
  serverCount: number;
  attractLoop: number;
  gameDir: string;
  playerNum: number;
  levelName: string;
  cleanLevelName: string;
}

export interface Dm2PlayerState {
  pmType: number;
  /** World units (decoded from 12.3 fixed-point `short * 0.125`). */
  origin: Dm2Vec3;
  /** World units/sec (decoded from 12.3 fixed-point `short * 0.125`). */
  velocity: Dm2Vec3;
  pmTime: number;
  pmFlags: number;
  gravity: number;
  /** Degrees `[pitch, yaw, roll]` (decoded from 16-bit angle short). */
  deltaAngles: Dm2Vec3;
  /** World units (decoded from `int8 * 0.25`). */
  viewOffset: Dm2Vec3;
  /** Degrees `[pitch, yaw, roll]` (decoded from 16-bit angle short). */
  viewAngles: Dm2Vec3;
  /** Degrees `[pitch, yaw, roll]` (decoded from `int8 * 0.25`). */
  kickAngles: Dm2Vec3;
  gunIndex: number;
  gunFrame: number;
  gunOffset: Dm2Vec3;
  gunAngles: Dm2Vec3;
  blend: [number, number, number, number];
  fov: number;
  rdFlags: number;
  /** 32-element signed int16 HUD stats array (`DM2_STAT.*`). */
  stats: Int16Array;
}

export interface Dm2EntityState {
  number: number;
  origin: Dm2Vec3;
  /** Degrees `[pitch, yaw, roll]` (decoded from `int8 * 360 / 256`). */
  angles: Dm2Vec3;
  oldOrigin: Dm2Vec3;
  modelIndex: number;
  modelIndex2: number;
  modelIndex3: number;
  modelIndex4: number;
  frame: number;
  skinNum: number;
  effects: number;
  renderFx: number;
  solid: number;
  sound: number;
  event: number;
}

export interface Dm2Frame {
  /** Monotonic 0-based index into `ParsedDm2.frames`. */
  frameIndex: number;
  /** Index into `ParsedDm2.segments` (supports multi-map demos). */
  segmentIndex: number;
  packetIndex: number;
  serverFrame: number;
  deltaFrame: number;
  /** Raw `serverFrame * 100` ms. */
  serverTimeMs: number;
  /** Segment-relative 0-based timestamp in ms. */
  timeMs: number;
  suppressCount: number;
  /** `true` if uncompressed or delta-reconstructed from a valid ring entry. */
  valid: boolean;
  areaBits: Uint8Array;
  playerState: Dm2PlayerState;
  entities: readonly Dm2EntityState[];
}

export interface Dm2TempEntity {
  packetIndex: number;
  segmentIndex: number;
  frameIndex: number;
  serverFrame: number;
  timeMs: number;
  type: number;
  pos: Dm2Vec3;
  pos2?: Dm2Vec3;
  offset?: Dm2Vec3;
  dir?: Dm2Vec3;
  dirIndex?: number;
  count?: number;
  color?: number;
  /** Decoded DP2 paint color when `type === DM2_TE.LASER_SPARKS`. */
  paintColor?: Dm2TeamColorName;
  entity?: number;
  destEntity?: number;
  id?: number;
  magnitude?: number;
  duration?: number;
}

export interface Dm2Print {
  packetIndex: number;
  segmentIndex: number;
  frameIndex: number;
  serverFrame: number;
  timeMs: number;
  level: number;
  /** Lossless 1:1 byte-decoded raw string (preserves DP2 binary-encoded payloads). */
  text: string;
}

export interface Dm2CenterPrint {
  packetIndex: number;
  segmentIndex: number;
  frameIndex: number;
  serverFrame: number;
  timeMs: number;
  text: string;
}

export interface Dm2StuffText {
  packetIndex: number;
  segmentIndex: number;
  frameIndex: number;
  serverFrame: number;
  timeMs: number;
  text: string;
}

export interface Dm2Layout {
  packetIndex: number;
  segmentIndex: number;
  frameIndex: number;
  serverFrame: number;
  timeMs: number;
  text: string;
}

export interface Dm2Sound {
  packetIndex: number;
  segmentIndex: number;
  frameIndex: number;
  serverFrame: number;
  timeMs: number;
  flags: number;
  soundNum: number;
  volume: number;
  attenuation: number;
  offsetSec: number;
  entity: number;
  channel: number;
  pos?: Dm2Vec3;
}

export interface Dm2MuzzleFlash {
  packetIndex: number;
  segmentIndex: number;
  frameIndex: number;
  serverFrame: number;
  timeMs: number;
  kind: 1 | 2;
  entity: number;
  weapon: number;
  silenced: boolean;
}

export interface Dm2Inventory {
  packetIndex: number;
  segmentIndex: number;
  frameIndex: number;
  serverFrame: number;
  timeMs: number;
  items: Int16Array;
}

export interface Dm2ConfigstringUpdate {
  packetIndex: number;
  segmentIndex: number;
  frameIndex: number;
  serverFrame: number;
  timeMs: number;
  index: number;
  value: string;
}

export interface Dm2Segment {
  segmentIndex: number;
  serverData: Dm2ServerData;
  /** Raw `CS_MODELS + 1` path (e.g. `"maps/pbcup.bsp"`). */
  mapPath: string;
  /** Normalized map slug (e.g. `"pbcup"`, `"castle1"`). */
  mapName: string;
  /** Startup configstrings captured right as this segment's first frame arrives. */
  initialConfigstrings: Record<number, string>;
  /** Latest configstrings accumulated within this map segment. */
  configstrings: Record<number, string>;
  /** Spawn baselines for this map segment. */
  baselines: Record<number, Dm2EntityState>;
  startFrameIndex: number;
  frameCount: number;
  durationMs: number;
}

export interface Dm2PlayerSkinInfo {
  raw: string;
  rawName: string;
  name: string;
  model: string;
  skin: string;
  /** Team color inferred from DP2 skin suffix (`pb2r`/`pb2b`/`pb2p`/`pb2y`), or `null`. */
  teamColorHint: Dm2TeamColorName | null;
}

export interface Dm2ScoreEntry {
  clientIndex: number;
  alive: boolean;
  hasFlag: boolean;
  team: number;
  ping: number;
  kills: number;
  deaths: number;
  grabs: number;
  caps: number;
  startTime: number;
}

export interface Dm2DecodedGameEvent {
  eventId: number;
  templateIndex: number;
  text: string;
  args: number[];
  actorClientIndex?: number;
  targetClientIndex?: number;
  teamIndex?: number;
}

export interface Dm2DecodedChat {
  clientIndex: number;
  senderName: string;
  text: string;
  isTeam: boolean;
  isPrivate: boolean;
  isAction: boolean;
}

export interface Dm2PeekMeta {
  protocol: number;
  serverCount: number;
  attractLoop: number;
  gameDir: string;
  playerNum: number;
  levelName: string;
  cleanLevelName: string;
  mapPath: string;
  mapName: string;
  gametype: number | null;
  teamColors: Dm2TeamColorName[];
  serverVersion: string | null;
  maxClients: number | null;
  players: Array<{ clientIndex: number } & Dm2PlayerSkinInfo>;
  byteLength: number;
}

export interface ParseDm2Options {
  /** Optional safety cap on decoded frames (undefined = decode entire stream). */
  maxFrames?: number;
  /** Collect `svc_stufftext` commands (default `true`). */
  collectStuffTexts?: boolean;
  /** Collect `svc_layout` scoreboard strings (default `true`). */
  collectLayouts?: boolean;
  /** Copy per-frame visibility `areaBits` (default `true`). */
  collectAreaBits?: boolean;
}

export interface ParsedDm2 {
  /** Primary segment's `svc_serverdata` (first segment with the most frames). */
  serverData: Dm2ServerData | null;
  /** Normalized map name for the primary segment (e.g. `"pbcup"`, `"castle1"`). */
  mapName: string;
  /** All map segments encountered in order (supports multi-map demos). */
  segments: Dm2Segment[];
  /** Index in `segments` of the primary map segment (largest frame count). */
  primarySegmentIndex: number;
  /** Primary segment's configstrings (`CS_MODELS`, `CS_SOUNDS`, `CS_IMAGES`, `CS_PLAYERSKINS`, etc.). */
  configstrings: Record<number, string>;
  /** Mid-stream `svc_configstring` updates after startup (e.g. player joins & team skin switches). */
  configstringUpdates: Dm2ConfigstringUpdate[];
  /** Primary segment's entity spawn baselines. */
  baselines: Record<number, Dm2EntityState>;
  frames: Dm2Frame[];
  tempEntities: Dm2TempEntity[];
  prints: Dm2Print[];
  centerPrints: Dm2CenterPrint[];
  stuffTexts: Dm2StuffText[];
  layouts: Dm2Layout[];
  sounds: Dm2Sound[];
  muzzleFlashes: Dm2MuzzleFlash[];
  inventories: Dm2Inventory[];
  packetCount: number;
  frameCount: number;
  zeroLengthBlockCount: number;
  disconnectCount: number;
  reconnectCount: number;
  hasEofMarker: boolean;
  truncatedTail: boolean;
  desyncCount: number;
  /** Unique sorted list of unrecognized `svc_*` opcodes encountered. */
  unknownOpcodes: number[];
  /** Counts per unrecognized `svc_*` opcode. */
  unknownOpcodeCounts: Record<number, number>;
  /** Duration of the primary segment in ms. */
  durationMs: number;
  byteLength: number;
}

// ============================================================================
// PROTOCOL-34 DIRECTION TABLE (162 QUANTIZED GEODESIC UNIT NORMALS)
// ============================================================================

/**
 * Compact signed-int8 quantized representation of the 162 Protocol-34 direction
 * wire indices (`MSG_ReadDir`, normalized to unit length on module initialization).
 */
const DIR_TABLE_B64 =
  'vQBsyB5u2wB52UBn6yF5AAB/AGxD7VtXE1tXAENsJ0BnQwBsJQB5OB5uFSF5qRNbmSdAtTZXlEMAkjgepVcTqUs2wWcn4m44' +
  'yldLpVftwWfZvWwAAGy94m7IAHnb33nrAH8AAHkl33kVHm44IXkVQGcnHm7IIXnrQGfZbEMAW1cTW1ftQ2wANldLbjgeV0s2' +
  'ZydAVxNbSzZXeSUAfwAAeRUhbL0AedsAbsgeeeshZ9lAV+1bbABDbjjiZyfBeRXfQwCUVxOlV+2lbAC9Z9nBbsjieevfE1up' +
  'J0CZNle1OB6SSzapV0vK7Vup2UCZAEOUvQCUyB6S2wCH6yGHAACBJQCHFSGHyOKS2cGZ69+HAJS97aWpE6WpAL2UJ8GZOOKS' +
  'Fd+HHpLIQJnZNqm1W6ntV7XKS8qpAIfbAIEAIYfrAJRDAIclHpI4IYcVQJknW6kTQ5QA4pLIwZnZ34frlL0ApantpakTvZQA' +
  'wZkn4pI434cVksgemdlAqbU2qe1byOJutcpX2cFn7aVXyqlL6995OOJuFd95J8FnE6VXAL1sNqlLS8pXV7U2hyUAhxUhgQAA' +
  'lABDh9sAh+shkjjihxXfmSfBksjih+vfmdnBqROlqe2llAC9qUvKtTapyle1yqm1tcqpqbXK';

function decodeBase64ToBytes(b64: string): Uint8Array {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const lookup = new Int8Array(128).fill(-1);
  for (let i = 0; i < alphabet.length; i++) {
    lookup[alphabet.charCodeAt(i)] = i;
  }
  let validLen = b64.length;
  while (validLen > 0 && b64.charCodeAt(validLen - 1) === 61) validLen--;
  const outLen = (validLen * 3) >> 2;
  const out = new Uint8Array(outLen);
  let outPos = 0;
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < validLen; i++) {
    const code = b64.charCodeAt(i);
    const val = code < 128 ? lookup[code] : -1;
    if (val < 0) continue;
    acc = (acc << 6) | val;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[outPos++] = (acc >>> bits) & 0xff;
    }
  }
  return out;
}

const PROTOCOL_DIRS: readonly Dm2Vec3[] = (() => {
  const raw = decodeBase64ToBytes(DIR_TABLE_B64);
  const count = Math.floor(raw.length / 3);
  const dirs: Dm2Vec3[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const b0 = raw[i * 3];
    const b1 = raw[i * 3 + 1];
    const b2 = raw[i * 3 + 2];
    const x = b0 >= 128 ? b0 - 256 : b0;
    const y = b1 >= 128 ? b1 - 256 : b1;
    const z = b2 >= 128 ? b2 - 256 : b2;
    const len = Math.hypot(x, y, z) || 1;
    dirs[i] = [x / len, y / len, z / len];
  }
  return dirs;
})();

export function lookupDm2Dir(dirIndex: number): Dm2Vec3 {
  if (dirIndex >= 0 && dirIndex < PROTOCOL_DIRS.length) {
    const d = PROTOCOL_DIRS[dirIndex];
    return [d[0], d[1], d[2]];
  }
  return [0, 0, 1];
}

// ============================================================================
// DP2 STRING, TEAM COLOR, SKIN, SCOREBOARD & EVENT DECODING HELPERS
// ============================================================================

const DP2_CHAR_ENDFORMAT = 133;
const DP2_CHAR_UNDERLINE = 134;
const DP2_CHAR_ITALICS = 135;
const DP2_CHAR_COLOR = 136;

const DP2_BIN_MARKER = 255;
const DP2_BIN_ZERO = 1;
const DP2_BIN_SHORT = 254;
const DP2_BIN_LONG = 253;

/** Normalizes a Protocol-34 `CS_MODELS + 1` BSP path (e.g. `"maps/pbcup.bsp"`) to `"pbcup"`. */
export function extractDm2MapName(modelPath: string | undefined): string {
  if (!modelPath) return '';
  let s = modelPath.trim().replace(/\\/g, '/');
  if (s.toLowerCase().startsWith('maps/')) {
    s = s.slice(5);
  }
  const slash = s.lastIndexOf('/');
  if (slash >= 0) {
    s = s.slice(slash + 1);
  }
  if (s.toLowerCase().endsWith('.bsp')) {
    s = s.slice(0, -4);
  }
  return s.trim();
}

/**
 * Strips DP2 color/style escape bytes (`0x88 <color>`, `0x85..0x87`, team splat control chars)
 * and maps Quake II high-bit colored ASCII glyphs cleanly to readable ASCII text.
 */
export function stripDp2FormatCodes(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code === DP2_CHAR_COLOR) {
      i++; // skip following color code byte
      continue;
    }
    if (
      code === DP2_CHAR_ENDFORMAT ||
      code === DP2_CHAR_UNDERLINE ||
      code === DP2_CHAR_ITALICS
    ) {
      continue;
    }
    if (code === 0x0a || code === 0x0d || code === 0x09) {
      out += raw[i];
      continue;
    }
    if (code < 0x20) {
      // DP2 team splat / console glyph control chars (e.g. 0x05, 0x0E, 0x0F, 0x1C)
      continue;
    }
    if (code >= 0x80) {
      const low = code & 0x7f;
      if (low >= 0x20 && low < 0x7f) {
        out += String.fromCharCode(low);
      }
      continue;
    }
    out += raw[i];
  }
  return out;
}

/** Decodes DP2 `CS_TEAMINDEXES` configstring bytes into ordered team color names (`1..4`). */
export function decodeDp2TeamColors(teamIndexesRaw: string | undefined): Dm2TeamColorName[] {
  if (!teamIndexesRaw) return [];
  const colors: Dm2TeamColorName[] = [];
  for (let i = 0; i < teamIndexesRaw.length && i < 4; i++) {
    const b = teamIndexesRaw.charCodeAt(i);
    if (b === 1) colors.push('red');
    else if (b === 2) colors.push('blue');
    else if (b === 3) colors.push('purple');
    else if (b === 4) colors.push('yellow');
  }
  return colors;
}

/** Maps a DP2 `TE_LASER_SPARKS` palette color byte to its paint team color name. */
export function decodeDp2PaintColor(paletteIndex: number): Dm2TeamColorName {
  if (paletteIndex > 63 && paletteIndex < 80) return 'red';
  if (paletteIndex > 143 && paletteIndex < 160) return 'purple';
  if (paletteIndex > 191 && paletteIndex < 208) return 'yellow';
  return 'blue';
}

/** Parses a `CS_PLAYERSKINS` entry (`<name>\\<model>/<skin>`). */
export function decodeDp2PlayerSkin(raw: string): Dm2PlayerSkinInfo {
  const sep = raw.indexOf('\\');
  const rawName = sep >= 0 ? raw.slice(0, sep) : raw;
  const rest = sep >= 0 ? raw.slice(sep + 1) : '';
  const slash = rest.search(/[\\/]/);
  const model = slash >= 0 ? rest.slice(0, slash) : rest || 'male';
  const skin = slash >= 0 ? rest.slice(slash + 1) : '';
  const lowerSkin = skin.toLowerCase();

  let teamColorHint: Dm2TeamColorName | null = null;
  if (lowerSkin.endsWith('pb2r') || lowerSkin === 'r') teamColorHint = 'red';
  else if (lowerSkin.endsWith('pb2b') || lowerSkin === 'b') teamColorHint = 'blue';
  else if (lowerSkin.endsWith('pb2p') || lowerSkin === 'p') teamColorHint = 'purple';
  else if (lowerSkin.endsWith('pb2y') || lowerSkin === 'y') teamColorHint = 'yellow';

  return {
    raw,
    rawName,
    name: stripDp2FormatCodes(rawName).trim() || rawName,
    model,
    skin,
    teamColorHint,
  };
}

/**
 * Decodes DP2's null-safe binary-in-string unsigned integer stream (`PRINT_EVENT`,
 * `PRINT_SCOREDATA`, `PRINT_PINGDATA`, `PRINT_CHATN`).
 */
export function decodeDp2UnsignedStream(raw: string, maxValues = 256): number[] {
  const out: number[] = [];
  let pos = 0;
  const len = raw.length;

  const readUnit = (): number => {
    if (pos >= len) return 0;
    const c = raw.charCodeAt(pos++);
    if (c !== DP2_BIN_MARKER) return c;
    if (pos >= len) return 0;
    const marker = raw.charCodeAt(pos++);
    if (marker === DP2_BIN_MARKER) return DP2_BIN_MARKER;
    if (marker === DP2_BIN_ZERO) return 0;
    if (marker === DP2_BIN_SHORT) {
      const hi = readUnit();
      const lo = readUnit();
      return ((hi & 0xff) << 8) | (lo & 0xff);
    }
    if (marker === DP2_BIN_LONG) {
      const b3 = readUnit();
      const b2 = readUnit();
      const b1 = readUnit();
      const b0 = readUnit();
      return ((((b3 & 0xff) << 24) | ((b2 & 0xff) << 16) | ((b1 & 0xff) << 8) | (b0 & 0xff)) >>> 0);
    }
    return 0;
  };

  while (pos < len && out.length < maxValues) {
    const v = readUnit();
    out.push(v > 0 ? v - 1 : 0);
  }
  return out;
}

/** Decodes a DP2 `PRINT_SCOREDATA` (`level === 14`) raw print payload into per-client records. */
export function decodeDp2ScoreData(raw: string): Dm2ScoreEntry[] {
  const vals = decodeDp2UnsignedStream(raw, 512);
  const count = Math.floor(vals.length / 10);
  const entries: Dm2ScoreEntry[] = [];
  for (let i = 0; i < count; i++) {
    const base = i * 10;
    const clientIndex = vals[base];
    if (clientIndex >= DM2_MAX_CLIENTS) break;
    entries.push({
      clientIndex,
      alive: vals[base + 1] !== 0,
      hasFlag: vals[base + 2] !== 0,
      team: vals[base + 3],
      ping: vals[base + 4],
      kills: vals[base + 5],
      deaths: vals[base + 6],
      grabs: vals[base + 7],
      caps: vals[base + 8],
      startTime: vals[base + 9],
    });
  }
  return entries;
}

/** Decodes a DP2 `PRINT_EVENT` (`level === 13`) payload against segment `configstrings`. */
export function formatDp2EventPrint(
  raw: string,
  configstrings: Readonly<Record<number, string>>,
): Dm2DecodedGameEvent | null {
  const vals = decodeDp2UnsignedStream(raw, 128);
  if (vals.length < 1) return null;
  const eventId = vals[0];
  const templateIndex = vals.length > 1 ? vals[1] : -1;
  let argPos = 2;

  const clientName = (idx: number): string => {
    const cs = configstrings[DM2_CS.PLAYERSKINS + idx];
    return cs ? decodeDp2PlayerSkin(cs).name : `Player ${idx}`;
  };

  const expand = (tpl: string, depth: number): string => {
    if (depth > 4) return tpl;
    let out = '';
    for (let i = 0; i < tpl.length; i++) {
      const ch = tpl[i];
      if (ch !== '%' || i + 1 >= tpl.length) {
        out += ch;
        continue;
      }
      const spec = tpl[++i];
      if (spec === '%') {
        out += '%';
        continue;
      }
      if (argPos >= vals.length) break;
      const v = vals[argPos++];
      switch (spec) {
        case 's': {
          const nested = configstrings[DM2_CS.EVENTS + v] ?? '';
          out += expand(nested, depth + 1);
          break;
        }
        case 'i': {
          out += stripDp2FormatCodes(configstrings[DM2_CS.ITEMS + v] ?? '');
          break;
        }
        case 't':
        case 'n': {
          out += clientName(v);
          break;
        }
        case 'c': {
          out += String.fromCharCode(v & 0xff);
          break;
        }
        case 'd': {
          out += String(v);
          break;
        }
        default: {
          out += '?';
          break;
        }
      }
    }
    return stripDp2FormatCodes(out);
  };

  const template = templateIndex >= 0 ? (configstrings[DM2_CS.EVENTS + templateIndex] ?? '') : '';
  const text = template ? expand(template, 0) : '';

  const decoded: Dm2DecodedGameEvent = {
    eventId,
    templateIndex,
    text,
    args: vals.slice(2),
  };

  if (vals.length > 2) {
    decoded.actorClientIndex = vals[2];
  }
  if (eventId === DM2_GAME_EVENT.KILL && vals.length > 4) {
    decoded.targetClientIndex = vals[4];
  } else if (eventId === DM2_GAME_EVENT.FFIRE && vals.length > 3) {
    decoded.targetClientIndex = vals[3];
  } else if (eventId === DM2_GAME_EVENT.JOIN && vals.length > 3) {
    decoded.teamIndex = vals[3];
  }

  return decoded;
}

/** Decodes a DP2 `PRINT_CHATN*` (`level` 20..25) print payload. */
export function decodeDp2ChatPrint(
  level: number,
  raw: string,
  configstrings: Readonly<Record<number, string>>,
): Dm2DecodedChat | null {
  if (level < DM2_PRINT.CHATN || level > DM2_PRINT.CHATN_RESERVED2 || raw.length === 0) {
    return null;
  }
  const vals = decodeDp2UnsignedStream(raw, 1);
  if (vals.length === 0) return null;
  const clientIndex = vals[0];
  let prefixLen = 1;
  if (clientIndex === 255) prefixLen = 5;
  else if (clientIndex === 254) prefixLen = 2;

  const skinStr = configstrings[DM2_CS.PLAYERSKINS + clientIndex];
  const senderName = skinStr ? decodeDp2PlayerSkin(skinStr).name : `Player ${clientIndex}`;
  const body = stripDp2FormatCodes(raw.slice(prefixLen)).replace(/\r?\n$/, '');

  return {
    clientIndex,
    senderName,
    text: body,
    isTeam: level === DM2_PRINT.CHATN_TEAM,
    isPrivate: level === DM2_PRINT.CHATN_PRIVATE,
    isAction: level === DM2_PRINT.CHATN_ACTION,
  };
}

// ============================================================================
// INTERNAL BINARY READER & STATE FACTORIES
// ============================================================================

class PacketReader {
  private readonly bytes: Uint8Array;
  private readonly dv: DataView;
  private readonly end: number;
  public pos: number;
  public overflowed = false;

  constructor(bytes: Uint8Array, dv: DataView, start: number, end: number) {
    this.bytes = bytes;
    this.dv = dv;
    this.pos = start;
    this.end = end;
  }

  get remaining(): number {
    return this.end - this.pos;
  }

  readByte(): number {
    if (this.pos >= this.end) {
      this.overflowed = true;
      return -1;
    }
    return this.bytes[this.pos++];
  }

  readChar(): number {
    const b = this.readByte();
    if (b < 0) return -1;
    return b >= 128 ? b - 256 : b;
  }

  readShort(): number {
    if (this.pos + 2 > this.end) {
      this.pos = this.end;
      this.overflowed = true;
      return 0;
    }
    const v = this.dv.getInt16(this.pos, true);
    this.pos += 2;
    return v;
  }

  readUShort(): number {
    if (this.pos + 2 > this.end) {
      this.pos = this.end;
      this.overflowed = true;
      return 0;
    }
    const v = this.dv.getUint16(this.pos, true);
    this.pos += 2;
    return v;
  }

  readLong(): number {
    if (this.pos + 4 > this.end) {
      this.pos = this.end;
      this.overflowed = true;
      return 0;
    }
    const v = this.dv.getInt32(this.pos, true);
    this.pos += 4;
    return v;
  }

  readULong(): number {
    return this.readLong() >>> 0;
  }

  readCoord(): number {
    return this.readShort() * 0.125;
  }

  readPos(): Dm2Vec3 {
    return [this.readCoord(), this.readCoord(), this.readCoord()];
  }

  readAngle(): number {
    return this.readChar() * (360 / 256);
  }

  readAngle16(): number {
    return this.readShort() * (360 / 65536);
  }

  readString(): string {
    let s = '';
    while (this.pos < this.end) {
      const b = this.bytes[this.pos++];
      if (b === 0) break;
      s += String.fromCharCode(b);
    }
    return s;
  }

  readBytes(len: number): Uint8Array {
    if (len <= 0) return new Uint8Array(0);
    if (this.pos + len > this.end) {
      this.pos = this.end;
      this.overflowed = true;
      return new Uint8Array(0);
    }
    const slice = this.bytes.slice(this.pos, this.pos + len);
    this.pos += len;
    return slice;
  }

  skip(len: number): void {
    if (len <= 0) return;
    if (this.pos + len > this.end) {
      this.pos = this.end;
      this.overflowed = true;
      return;
    }
    this.pos += len;
  }
}

function createEmptyPlayerState(): Dm2PlayerState {
  return {
    pmType: 0,
    origin: [0, 0, 0],
    velocity: [0, 0, 0],
    pmTime: 0,
    pmFlags: 0,
    gravity: 0,
    deltaAngles: [0, 0, 0],
    viewOffset: [0, 0, 0],
    viewAngles: [0, 0, 0],
    kickAngles: [0, 0, 0],
    gunIndex: 0,
    gunFrame: 0,
    gunOffset: [0, 0, 0],
    gunAngles: [0, 0, 0],
    blend: [0, 0, 0, 0],
    fov: 90,
    rdFlags: 0,
    stats: new Int16Array(DM2_MAX_STATS),
  };
}

function clonePlayerState(src: Dm2PlayerState): Dm2PlayerState {
  return {
    pmType: src.pmType,
    origin: [src.origin[0], src.origin[1], src.origin[2]],
    velocity: [src.velocity[0], src.velocity[1], src.velocity[2]],
    pmTime: src.pmTime,
    pmFlags: src.pmFlags,
    gravity: src.gravity,
    deltaAngles: [src.deltaAngles[0], src.deltaAngles[1], src.deltaAngles[2]],
    viewOffset: [src.viewOffset[0], src.viewOffset[1], src.viewOffset[2]],
    viewAngles: [src.viewAngles[0], src.viewAngles[1], src.viewAngles[2]],
    kickAngles: [src.kickAngles[0], src.kickAngles[1], src.kickAngles[2]],
    gunIndex: src.gunIndex,
    gunFrame: src.gunFrame,
    gunOffset: [src.gunOffset[0], src.gunOffset[1], src.gunOffset[2]],
    gunAngles: [src.gunAngles[0], src.gunAngles[1], src.gunAngles[2]],
    blend: [src.blend[0], src.blend[1], src.blend[2], src.blend[3]],
    fov: src.fov,
    rdFlags: src.rdFlags,
    stats: src.stats.slice(),
  };
}

function createNullEntity(number = 0): Dm2EntityState {
  return {
    number,
    origin: [0, 0, 0],
    angles: [0, 0, 0],
    oldOrigin: [0, 0, 0],
    modelIndex: 0,
    modelIndex2: 0,
    modelIndex3: 0,
    modelIndex4: 0,
    frame: 0,
    skinNum: 0,
    effects: 0,
    renderFx: 0,
    solid: 0,
    sound: 0,
    event: 0,
  };
}

const NULL_ENTITY: Readonly<Dm2EntityState> = createNullEntity(0);

function parseEntityHeader(r: PacketReader): { number: number; bits: number } {
  let bits = r.readByte();
  if (bits < 0) return { number: 0, bits: 0 };
  if ((bits & DM2_U.MOREBITS1) !== 0) bits |= r.readByte() << 8;
  if ((bits & DM2_U.MOREBITS2) !== 0) bits |= r.readByte() << 16;
  if ((bits & DM2_U.MOREBITS3) !== 0) bits = (bits | (r.readByte() << 24)) >>> 0;
  const number = (bits & DM2_U.NUMBER16) !== 0 ? r.readUShort() : r.readByte();
  return { number, bits: bits >>> 0 };
}

function parseEntityDelta(
  r: PacketReader,
  from: Readonly<Dm2EntityState>,
  number: number,
  bits: number,
): Dm2EntityState {
  // Fast path: unchanged entity whose oldOrigin already matches origin and has no transient event
  if (
    bits === 0 &&
    from.number === number &&
    from.event === 0 &&
    from.oldOrigin[0] === from.origin[0] &&
    from.oldOrigin[1] === from.origin[1] &&
    from.oldOrigin[2] === from.origin[2]
  ) {
    return from as Dm2EntityState;
  }

  let modelIndex = from.modelIndex;
  let modelIndex2 = from.modelIndex2;
  let modelIndex3 = from.modelIndex3;
  let modelIndex4 = from.modelIndex4;
  let frame = from.frame;
  let skinNum = from.skinNum;
  let effects = from.effects;
  let renderFx = from.renderFx;
  let ox = from.origin[0];
  let oy = from.origin[1];
  let oz = from.origin[2];
  let ax = from.angles[0];
  let ay = from.angles[1];
  let az = from.angles[2];
  let oldOrigin: Dm2Vec3 = [ox, oy, oz];
  let sound = from.sound;
  let event = 0;
  let solid = from.solid;

  if (bits !== 0) {
    if ((bits & DM2_U.MODEL) !== 0) modelIndex = r.readByte();
    if ((bits & DM2_U.MODEL2) !== 0) modelIndex2 = r.readByte();
    if ((bits & DM2_U.MODEL3) !== 0) modelIndex3 = r.readByte();
    if ((bits & DM2_U.MODEL4) !== 0) modelIndex4 = r.readByte();

    if ((bits & DM2_U.FRAME8) !== 0) frame = r.readByte();
    if ((bits & DM2_U.FRAME16) !== 0) frame = r.readUShort();

    const s8 = (bits & DM2_U.SKIN8) !== 0;
    const s16 = (bits & DM2_U.SKIN16) !== 0;
    if (s8 && s16) skinNum = r.readLong();
    else if (s8) skinNum = r.readByte();
    else if (s16) skinNum = r.readUShort();

    const e8 = (bits & DM2_U.EFFECTS8) !== 0;
    const e16 = (bits & DM2_U.EFFECTS16) !== 0;
    if (e8 && e16) effects = r.readULong();
    else if (e8) effects = r.readByte();
    else if (e16) effects = r.readUShort();

    const r8 = (bits & DM2_U.RENDERFX8) !== 0;
    const r16 = (bits & DM2_U.RENDERFX16) !== 0;
    if (r8 && r16) renderFx = r.readULong();
    else if (r8) renderFx = r.readByte();
    else if (r16) renderFx = r.readUShort();

    if ((bits & DM2_U.ORIGIN1) !== 0) ox = r.readCoord();
    if ((bits & DM2_U.ORIGIN2) !== 0) oy = r.readCoord();
    if ((bits & DM2_U.ORIGIN3) !== 0) oz = r.readCoord();

    if ((bits & DM2_U.ANGLE1) !== 0) ax = r.readAngle();
    if ((bits & DM2_U.ANGLE2) !== 0) ay = r.readAngle();
    if ((bits & DM2_U.ANGLE3) !== 0) az = r.readAngle();

    if ((bits & DM2_U.OLDORIGIN) !== 0) oldOrigin = r.readPos();
    if ((bits & DM2_U.SOUND) !== 0) sound = r.readByte();
    if ((bits & DM2_U.EVENT) !== 0) event = r.readByte();
    if ((bits & DM2_U.SOLID) !== 0) solid = r.readUShort();
  }

  return {
    number,
    origin: [ox, oy, oz],
    angles: [ax, ay, az],
    oldOrigin,
    modelIndex,
    modelIndex2,
    modelIndex3,
    modelIndex4,
    frame,
    skinNum,
    effects,
    renderFx,
    solid,
    sound,
    event,
  };
}

function parsePlayerState(r: PacketReader, oldState: Dm2PlayerState | null): Dm2PlayerState {
  const st = oldState ? clonePlayerState(oldState) : createEmptyPlayerState();
  const flags = r.readUShort();

  if ((flags & DM2_PS.M_TYPE) !== 0) st.pmType = r.readByte();
  if ((flags & DM2_PS.M_ORIGIN) !== 0) {
    st.origin[0] = r.readShort() * 0.125;
    st.origin[1] = r.readShort() * 0.125;
    st.origin[2] = r.readShort() * 0.125;
  }
  if ((flags & DM2_PS.M_VELOCITY) !== 0) {
    st.velocity[0] = r.readShort() * 0.125;
    st.velocity[1] = r.readShort() * 0.125;
    st.velocity[2] = r.readShort() * 0.125;
  }
  if ((flags & DM2_PS.M_TIME) !== 0) st.pmTime = r.readByte();
  if ((flags & DM2_PS.M_FLAGS) !== 0) st.pmFlags = r.readByte();
  if ((flags & DM2_PS.M_GRAVITY) !== 0) st.gravity = r.readShort();
  if ((flags & DM2_PS.M_DELTA_ANGLES) !== 0) {
    st.deltaAngles[0] = r.readAngle16();
    st.deltaAngles[1] = r.readAngle16();
    st.deltaAngles[2] = r.readAngle16();
  }
  if ((flags & DM2_PS.VIEWOFFSET) !== 0) {
    st.viewOffset[0] = r.readChar() * 0.25;
    st.viewOffset[1] = r.readChar() * 0.25;
    st.viewOffset[2] = r.readChar() * 0.25;
  }
  if ((flags & DM2_PS.VIEWANGLES) !== 0) {
    st.viewAngles[0] = r.readAngle16();
    st.viewAngles[1] = r.readAngle16();
    st.viewAngles[2] = r.readAngle16();
  }
  if ((flags & DM2_PS.KICKANGLES) !== 0) {
    st.kickAngles[0] = r.readChar() * 0.25;
    st.kickAngles[1] = r.readChar() * 0.25;
    st.kickAngles[2] = r.readChar() * 0.25;
  }
  // Wire order: WEAPONINDEX & WEAPONFRAME precede BLEND & FOV!
  if ((flags & DM2_PS.WEAPONINDEX) !== 0) st.gunIndex = r.readByte();
  if ((flags & DM2_PS.WEAPONFRAME) !== 0) {
    st.gunFrame = r.readByte();
    st.gunOffset[0] = r.readChar() * 0.25;
    st.gunOffset[1] = r.readChar() * 0.25;
    st.gunOffset[2] = r.readChar() * 0.25;
    st.gunAngles[0] = r.readChar() * 0.25;
    st.gunAngles[1] = r.readChar() * 0.25;
    st.gunAngles[2] = r.readChar() * 0.25;
  }
  if ((flags & DM2_PS.BLEND) !== 0) {
    st.blend[0] = r.readByte() / 255;
    st.blend[1] = r.readByte() / 255;
    st.blend[2] = r.readByte() / 255;
    st.blend[3] = r.readByte() / 255;
  }
  if ((flags & DM2_PS.FOV) !== 0) st.fov = r.readByte();
  if ((flags & DM2_PS.RDFLAGS) !== 0) st.rdFlags = r.readByte();

  const statBits = r.readLong();
  for (let i = 0; i < DM2_MAX_STATS; i++) {
    if ((statBits & (1 << i)) !== 0) {
      st.stats[i] = r.readShort();
    }
  }
  return st;
}

function parsePacketEntities(
  r: PacketReader,
  oldEntities: readonly Dm2EntityState[] | null,
  baselines: Record<number, Dm2EntityState>,
): { ok: boolean; entities: Dm2EntityState[] } {
  const result: Dm2EntityState[] = [];
  const oldLen = oldEntities ? oldEntities.length : 0;
  let oldIdx = 0;
  let oldNum = oldIdx < oldLen ? oldEntities![oldIdx].number : 99999;

  while (true) {
    if (r.remaining <= 0) {
      return { ok: false, entities: result };
    }
    const { number: newNum, bits } = parseEntityHeader(r);
    if (r.overflowed || newNum < 0 || newNum >= DM2_MAX_EDICTS) {
      return { ok: false, entities: result };
    }
    if (newNum === 0) break;

    // Copy any entities present in old frame with lower numbers (unchanged)
    while (oldNum < newNum) {
      result.push(parseEntityDelta(r, oldEntities![oldIdx], oldNum, 0));
      oldIdx++;
      oldNum = oldIdx < oldLen ? oldEntities![oldIdx].number : 99999;
    }

    if ((bits & DM2_U.REMOVE) !== 0) {
      if (oldNum === newNum) {
        oldIdx++;
        oldNum = oldIdx < oldLen ? oldEntities![oldIdx].number : 99999;
      }
      continue;
    }

    if (oldNum === newNum) {
      const updated = parseEntityDelta(r, oldEntities![oldIdx], newNum, bits);
      if (r.overflowed) return { ok: false, entities: result };
      result.push(updated);
      oldIdx++;
      oldNum = oldIdx < oldLen ? oldEntities![oldIdx].number : 99999;
    } else {
      const base = baselines[newNum] ?? NULL_ENTITY;
      const spawned = parseEntityDelta(r, base, newNum, bits);
      if (r.overflowed) return { ok: false, entities: result };
      result.push(spawned);
    }
  }

  // Copy remaining unchanged entities from old frame
  while (oldNum !== 99999) {
    result.push(parseEntityDelta(r, oldEntities![oldIdx], oldNum, 0));
    oldIdx++;
    oldNum = oldIdx < oldLen ? oldEntities![oldIdx].number : 99999;
  }

  return { ok: !r.overflowed, entities: result };
}

function parseTempEntity(
  r: PacketReader,
  meta: {
    packetIndex: number;
    segmentIndex: number;
    frameIndex: number;
    serverFrame: number;
    timeMs: number;
  },
): Dm2TempEntity | null {
  const type = r.readByte();
  if (type < 0) return null;

  const base: Dm2TempEntity = {
    packetIndex: meta.packetIndex,
    segmentIndex: meta.segmentIndex,
    frameIndex: meta.frameIndex,
    serverFrame: meta.serverFrame,
    timeMs: meta.timeMs,
    type,
    pos: [0, 0, 0],
  };

  switch (type) {
    case DM2_TE.LASER_SPARKS:
    case DM2_TE.SPLASH:
    case DM2_TE.WELDING_SPARKS:
    case DM2_TE.TUNNEL_SPARKS: {
      base.count = r.readByte();
      base.pos = r.readPos();
      const dirIndex = r.readByte();
      base.dirIndex = dirIndex;
      base.dir = lookupDm2Dir(dirIndex);
      base.color = r.readByte();
      if (type === DM2_TE.LASER_SPARKS) {
        base.paintColor = decodeDp2PaintColor(base.color);
      }
      break;
    }

    case DM2_TE.GUNSHOT:
    case DM2_TE.BLOOD:
    case DM2_TE.BLASTER:
    case DM2_TE.SHOTGUN:
    case DM2_TE.SPARKS:
    case DM2_TE.SCREEN_SPARKS:
    case DM2_TE.SHIELD_SPARKS:
    case DM2_TE.BULLET_SPARKS:
    case DM2_TE.GREENBLOOD:
    case DM2_TE.BLASTER2:
    case DM2_TE.MOREBLOOD:
    case DM2_TE.HEATBEAM_SPARKS:
    case DM2_TE.HEATBEAM_STEAM:
    case DM2_TE.ELECTRIC_SPARKS:
    case DM2_TE.FLECHETTE: {
      base.pos = r.readPos();
      const dirIndex = r.readByte();
      base.dirIndex = dirIndex;
      base.dir = lookupDm2Dir(dirIndex);
      break;
    }

    case DM2_TE.RAILTRAIL:
    case DM2_TE.BUBBLETRAIL:
    case DM2_TE.BFG_LASER:
    case DM2_TE.BLUEHYPERBLASTER:
    case DM2_TE.DEBUGTRAIL:
    case DM2_TE.BUBBLETRAIL2: {
      base.pos = r.readPos();
      base.pos2 = r.readPos();
      break;
    }

    case DM2_TE.EXPLOSION1:
    case DM2_TE.EXPLOSION2:
    case DM2_TE.ROCKET_EXPLOSION:
    case DM2_TE.GRENADE_EXPLOSION:
    case DM2_TE.ROCKET_EXPLOSION_WATER:
    case DM2_TE.GRENADE_EXPLOSION_WATER:
    case DM2_TE.BFG_EXPLOSION:
    case DM2_TE.BFG_BIGEXPLOSION:
    case DM2_TE.BOSSTPORT:
    case DM2_TE.PLASMA_EXPLOSION:
    case DM2_TE.PLAIN_EXPLOSION:
    case DM2_TE.CHAINFIST_SMOKE:
    case DM2_TE.TRACKER_EXPLOSION:
    case DM2_TE.TELEPORT_EFFECT:
    case DM2_TE.DBALL_GOAL:
    case DM2_TE.NUKEBLAST:
    case DM2_TE.WIDOWSPLASH:
    case DM2_TE.EXPLOSION1_BIG:
    case DM2_TE.EXPLOSION1_NP: {
      base.pos = r.readPos();
      break;
    }

    case DM2_TE.PARASITE_ATTACK:
    case DM2_TE.MEDIC_CABLE_ATTACK:
    case DM2_TE.HEATBEAM:
    case DM2_TE.MONSTER_HEATBEAM: {
      base.entity = r.readShort();
      base.pos = r.readPos();
      base.pos2 = r.readPos();
      break;
    }

    case DM2_TE.GRAPPLE_CABLE: {
      base.entity = r.readShort();
      base.pos = r.readPos();
      base.pos2 = r.readPos();
      base.offset = r.readPos();
      break;
    }

    case DM2_TE.LIGHTNING: {
      base.entity = r.readShort();
      base.destEntity = r.readShort();
      base.pos = r.readPos();
      base.pos2 = r.readPos();
      break;
    }

    case DM2_TE.FLASHLIGHT: {
      base.pos = r.readPos();
      base.entity = r.readShort();
      break;
    }

    case DM2_TE.FORCEWALL: {
      base.pos = r.readPos();
      base.pos2 = r.readPos();
      base.color = r.readByte();
      break;
    }

    case DM2_TE.STEAM: {
      const id = r.readShort();
      base.id = id;
      base.count = r.readByte();
      base.pos = r.readPos();
      const dirIndex = r.readByte();
      base.dirIndex = dirIndex;
      base.dir = lookupDm2Dir(dirIndex);
      base.color = r.readByte();
      base.magnitude = r.readShort();
      if (id !== -1) {
        base.duration = r.readLong();
      }
      break;
    }

    case DM2_TE.WIDOWBEAMOUT: {
      base.id = r.readShort();
      base.pos = r.readPos();
      break;
    }

    default:
      return null;
  }

  return r.overflowed ? null : base;
}

function parseServerData(r: PacketReader): Dm2ServerData | null {
  const protocol = r.readLong();
  const serverCount = r.readLong();
  const attractLoop = r.readByte();
  const gameDir = r.readString();
  const playerNum = r.readShort();
  const levelName = r.readString();
  if (r.overflowed) return null;
  return {
    protocol,
    serverCount,
    attractLoop,
    gameDir,
    playerNum,
    levelName,
    cleanLevelName: stripDp2FormatCodes(levelName).trim(),
  };
}

function parseDownload3ExtensionOpcode(stuffText: string): number | null {
  const match = stuffText.match(/svextensions\s+"([^"]*)"/i);
  if (!match) return null;
  const tokens = match[1].split('\\');
  for (let i = 1; i + 1 < tokens.length; i += 2) {
    if (tokens[i].toLowerCase() === 'download3') {
      const opcode = Number.parseInt(tokens[i + 1], 10);
      if (Number.isInteger(opcode) && opcode > 0 && opcode < 256) {
        return opcode;
      }
    }
  }
  return null;
}

// ============================================================================
// PUBLIC API: DETECT, FAST PEEK & FULL STREAM PARSER
// ============================================================================

/**
 * Cleanly distinguishes a Quake II / DP2 Protocol-34 `.dm2` stream from `DP3D` `.dp3demo`
 * containers and arbitrary invalid/truncated binary buffers. Never throws.
 */
export function isDm2Buffer(bytes: Uint8Array): boolean {
  if (!(bytes instanceof Uint8Array)) return false;
  const total = bytes.byteLength;
  if (total < 4 + DM2_MIN_SERVERDATA_BLOCK_BYTES) return false;

  // Reject DP3-Web `.dp3demo` ("DP3D") containers immediately
  if (
    bytes[0] === DP3D_MAGIC_0 &&
    bytes[1] === DP3D_MAGIC_1 &&
    bytes[2] === DP3D_MAGIC_2 &&
    bytes[3] === DP3D_MAGIC_3
  ) {
    return false;
  }

  const dv = new DataView(bytes.buffer, bytes.byteOffset, total);
  let offset = 0;

  // Skip optional leading zero-length keepalive blocks (up to 16)
  for (let skip = 0; skip < 16 && offset + 4 <= total; skip++) {
    const blockLen = dv.getInt32(offset, true);
    if (blockLen !== 0) break;
    offset += 4;
  }

  if (offset + 4 > total) return false;
  const firstLen = dv.getInt32(offset, true);
  offset += 4;

  if (
    firstLen < DM2_MIN_SERVERDATA_BLOCK_BYTES ||
    firstLen > DM2_MAX_BLOCK_BYTES ||
    offset + firstLen > total
  ) {
    return false;
  }

  const blockEnd = offset + firstLen;
  let p = offset;

  // Skip optional leading svc_nop bytes
  while (p < blockEnd && bytes[p] === DM2_SVC.NOP) p++;
  if (p >= blockEnd || bytes[p++] !== DM2_SVC.SERVERDATA) return false;

  // Need protocol(4) + serverCount(4) + attractLoop(1)
  if (p + 9 > blockEnd) return false;
  const protocol = dv.getInt32(p, true);
  if (protocol !== DM2_PROTOCOL_VERSION) return false;
  p += 8; // protocol + serverCount

  const attractLoop = bytes[p++];
  if (attractLoop !== 0 && attractLoop !== 1) return false;

  // Null-terminated gameDir inside block
  let foundGameDirNull = false;
  while (p < blockEnd) {
    if (bytes[p++] === 0) {
      foundGameDirNull = true;
      break;
    }
  }
  if (!foundGameDirNull || p + 3 > blockEnd) return false;

  // playerNum int16 (-1 for cinematic, or 0..255)
  const playerNum = dv.getInt16(p, true);
  p += 2;
  if (playerNum < -1 || playerNum >= DM2_MAX_CLIENTS) return false;

  // Null-terminated levelName inside block
  while (p < blockEnd) {
    if (bytes[p++] === 0) return true;
  }
  return false;
}

/**
 * Fast header, map name, gameDir, team color, and initial roster peek without decoding
 * the frame stream. Returns `null` on non-`.dm2` or invalid buffers without throwing.
 */
export function peekDm2Meta(bytes: Uint8Array): Dm2PeekMeta | null {
  if (!isDm2Buffer(bytes)) return null;

  const total = bytes.byteLength;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, total);
  let offset = 0;
  let serverData: Dm2ServerData | null = null;
  const configstrings: Record<number, string> = {};
  let packetsScanned = 0;
  let done = false;

  while (!done && offset + 4 <= total && packetsScanned < 64 && offset < 131072) {
    const blockLen = dv.getInt32(offset, true);
    offset += 4;
    if (blockLen === -1) break;
    if (blockLen === 0) continue;
    if (blockLen < 0 || blockLen > DM2_MAX_BLOCK_BYTES || offset + blockLen > total) break;

    const r = new PacketReader(bytes, dv, offset, offset + blockLen);
    offset += blockLen;
    packetsScanned++;

    while (r.remaining > 0) {
      const cmd = r.readByte();
      if (cmd < 0) break;

      if (cmd === DM2_SVC.SERVERDATA) {
        if (serverData) {
          done = true;
          break;
        }
        serverData = parseServerData(r);
        if (!serverData) {
          done = true;
          break;
        }
      } else if (cmd === DM2_SVC.CONFIGSTRING) {
        const idx = r.readShort();
        const val = r.readString();
        if (r.overflowed) break;
        if (idx >= 0 && idx < DM2_MAX_CONFIGSTRINGS) {
          configstrings[idx] = val;
        }
      } else if (cmd === DM2_SVC.SPAWNBASELINE) {
        const { bits } = parseEntityHeader(r);
        parseEntityDelta(r, NULL_ENTITY, 0, bits);
        if (r.overflowed) break;
      } else if (cmd === DM2_SVC.STUFFTEXT || cmd === DM2_SVC.CENTERPRINT || cmd === DM2_SVC.LAYOUT) {
        r.readString();
      } else if (cmd === DM2_SVC.PRINT) {
        r.readByte();
        r.readString();
      } else if (cmd === DM2_SVC.NOP || cmd === DM2_SVC.DISCONNECT || cmd === DM2_SVC.RECONNECT) {
        // 0 bytes
      } else if (cmd === DM2_SVC.FRAME) {
        // Reached live gameplay frames — startup metadata is complete
        done = true;
        break;
      } else {
        // Stop scanning current block on other opcodes once we have serverData
        break;
      }
    }
  }

  if (!serverData) return null;

  const mapPath = configstrings[DM2_CS.MODELS + 1] ?? '';
  const mapName = extractDm2MapName(mapPath);

  const gtRaw = configstrings[DM2_CS.GAMETYPE];
  let gametype: number | null = null;
  if (gtRaw) {
    const gtMatch = gtRaw.match(/Gametype:\s*(-?\d+)/i);
    if (gtMatch) {
      const n = Number.parseInt(gtMatch[1], 10);
      if (Number.isFinite(n)) gametype = n;
    }
  }

  const maxClientsRaw = configstrings[DM2_CS.MAXCLIENTS];
  const parsedMaxClients = maxClientsRaw ? Number.parseInt(maxClientsRaw, 10) : Number.NaN;
  const maxClients = Number.isFinite(parsedMaxClients) ? parsedMaxClients : null;

  const players: Array<{ clientIndex: number } & Dm2PlayerSkinInfo> = [];
  for (let i = 0; i < DM2_MAX_CLIENTS; i++) {
    const skinRaw = configstrings[DM2_CS.PLAYERSKINS + i];
    if (skinRaw) {
      players.push({ clientIndex: i, ...decodeDp2PlayerSkin(skinRaw) });
    }
  }

  return {
    protocol: serverData.protocol,
    serverCount: serverData.serverCount,
    attractLoop: serverData.attractLoop,
    gameDir: serverData.gameDir,
    playerNum: serverData.playerNum,
    levelName: serverData.levelName,
    cleanLevelName: serverData.cleanLevelName,
    mapPath,
    mapName,
    gametype,
    teamColors: decodeDp2TeamColors(configstrings[DM2_CS.TEAMINDEXES]),
    serverVersion: configstrings[DM2_CS.SERVERGVERSION] ?? null,
    maxClients,
    players,
    byteLength: total,
  };
}

/**
 * Fully decodes a Quake II / DP2 Protocol-34 `.dm2` binary stream.
 *
 * Gracefully handles `-1` (`0xffffffff`) EOF markers, zero-length blocks, multi-map
 * transitions (`svc_serverdata` restarts), DP2 `svc_download3start`, and truncated tails
 * without throwing.
 */
export function parseDm2(bytes: Uint8Array, options: ParseDm2Options = {}): ParsedDm2 {
  const total = bytes instanceof Uint8Array ? bytes.byteLength : 0;
  const maxFrames =
    options.maxFrames !== undefined && options.maxFrames >= 0
      ? Math.floor(options.maxFrames)
      : Number.POSITIVE_INFINITY;
  const collectStuffTexts = options.collectStuffTexts ?? true;
  const collectLayouts = options.collectLayouts ?? true;
  const collectAreaBits = options.collectAreaBits ?? true;

  const segments: Dm2Segment[] = [];
  const configstringUpdates: Dm2ConfigstringUpdate[] = [];
  const frames: Dm2Frame[] = [];
  const tempEntities: Dm2TempEntity[] = [];
  const prints: Dm2Print[] = [];
  const centerPrints: Dm2CenterPrint[] = [];
  const stuffTexts: Dm2StuffText[] = [];
  const layouts: Dm2Layout[] = [];
  const sounds: Dm2Sound[] = [];
  const muzzleFlashes: Dm2MuzzleFlash[] = [];
  const inventories: Dm2Inventory[] = [];
  const unknownOpcodeCounts: Record<number, number> = {};

  let packetCount = 0;
  let zeroLengthBlockCount = 0;
  let disconnectCount = 0;
  let reconnectCount = 0;
  let hasEofMarker = false;
  let truncatedTail = false;
  let desyncCount = 0;

  if (!(bytes instanceof Uint8Array) || total === 0) {
    return {
      serverData: null,
      mapName: '',
      segments,
      primarySegmentIndex: -1,
      configstrings: {},
      configstringUpdates,
      baselines: {},
      frames,
      tempEntities,
      prints,
      centerPrints,
      stuffTexts,
      layouts,
      sounds,
      muzzleFlashes,
      inventories,
      packetCount: 0,
      frameCount: 0,
      zeroLengthBlockCount: 0,
      disconnectCount: 0,
      reconnectCount: 0,
      hasEofMarker: false,
      truncatedTail: false,
      desyncCount: 0,
      unknownOpcodes: [],
      unknownOpcodeCounts,
      durationMs: 0,
      byteLength: total,
    };
  }

  const dv = new DataView(bytes.buffer, bytes.byteOffset, total);
  let offset = 0;

  // Active segment state
  let activeSegment: Dm2Segment | null = null;
  let activeSegmentIndex = -1;
  let activeProtocol = DM2_PROTOCOL_VERSION;
  let download3Opcode: number = DM2_SVC.DOWNLOAD3START;
  let deltaRing: Array<Dm2Frame | null> = new Array(DM2_UPDATE_BACKUP).fill(null);
  let segmentFirstServerFrame: number | null = null;
  let lastServerFrame = 0;
  let lastTimeMs = 0;

  const recordUnknownOpcode = (cmd: number): void => {
    unknownOpcodeCounts[cmd] = (unknownOpcodeCounts[cmd] ?? 0) + 1;
  };

  const ensureSegment = (): Dm2Segment => {
    if (activeSegment) return activeSegment;
    // Fallback synthetic segment if a malformed demo omits initial svc_serverdata
    const fallbackSd: Dm2ServerData = {
      protocol: DM2_PROTOCOL_VERSION,
      serverCount: 0,
      attractLoop: 1,
      gameDir: '',
      playerNum: 0,
      levelName: '',
      cleanLevelName: '',
    };
    activeSegmentIndex = segments.length;
    activeSegment = {
      segmentIndex: activeSegmentIndex,
      serverData: fallbackSd,
      mapPath: '',
      mapName: '',
      initialConfigstrings: {},
      configstrings: {},
      baselines: {},
      startFrameIndex: frames.length,
      frameCount: 0,
      durationMs: 0,
    };
    segments.push(activeSegment);
    return activeSegment;
  };

  while (offset < total && frames.length < maxFrames) {
    if (offset + 4 > total) {
      truncatedTail = true;
      break;
    }

    const blockLen = dv.getInt32(offset, true);
    offset += 4;

    if (blockLen === -1) {
      hasEofMarker = true;
      break;
    }
    if (blockLen === 0) {
      zeroLengthBlockCount++;
      continue;
    }
    if (blockLen < -1 || blockLen > DM2_MAX_BLOCK_BYTES || offset + blockLen > total) {
      truncatedTail = true;
      break;
    }

    const r = new PacketReader(bytes, dv, offset, offset + blockLen);
    offset += blockLen;
    const currentPacketIndex = packetCount++;

    // Track event start indices so same-packet events receive exact frame timestamps once svc_frame arrives
    const teStart = tempEntities.length;
    const printStart = prints.length;
    const cpStart = centerPrints.length;
    const stuffStart = stuffTexts.length;
    const layoutStart = layouts.length;
    const soundStart = sounds.length;
    const mfStart = muzzleFlashes.length;
    const invStart = inventories.length;
    const csStart = configstringUpdates.length;

    let packetFrame: Dm2Frame | null = null;

    while (r.remaining > 0) {
      const cmd = r.readByte();
      if (cmd < 0) break;

      const curFrameIndex = frames.length;
      const curSegIdx = activeSegmentIndex >= 0 ? activeSegmentIndex : 0;

      let packetDesynced = false;

      switch (cmd) {
        case DM2_SVC.MUZZLEFLASH: {
          const entity = r.readShort();
          const rawWeapon = r.readByte();
          if (r.overflowed) {
            packetDesynced = true;
            break;
          }
          muzzleFlashes.push({
            packetIndex: currentPacketIndex,
            segmentIndex: curSegIdx,
            frameIndex: curFrameIndex,
            serverFrame: lastServerFrame,
            timeMs: lastTimeMs,
            kind: 1,
            entity,
            weapon: rawWeapon & 0x7f,
            silenced: (rawWeapon & 0x80) !== 0,
          });
          break;
        }

        case DM2_SVC.MUZZLEFLASH2: {
          const entity = r.readShort();
          const effect = r.readByte();
          if (r.overflowed) {
            packetDesynced = true;
            break;
          }
          muzzleFlashes.push({
            packetIndex: currentPacketIndex,
            segmentIndex: curSegIdx,
            frameIndex: curFrameIndex,
            serverFrame: lastServerFrame,
            timeMs: lastTimeMs,
            kind: 2,
            entity,
            weapon: effect,
            silenced: false,
          });
          break;
        }

        case DM2_SVC.TEMP_ENTITY: {
          const te = parseTempEntity(r, {
            packetIndex: currentPacketIndex,
            segmentIndex: curSegIdx,
            frameIndex: curFrameIndex,
            serverFrame: lastServerFrame,
            timeMs: lastTimeMs,
          });
          if (!te) {
            packetDesynced = true;
            break;
          }
          tempEntities.push(te);
          break;
        }

        case DM2_SVC.LAYOUT: {
          const text = r.readString();
          if (collectLayouts) {
            layouts.push({
              packetIndex: currentPacketIndex,
              segmentIndex: curSegIdx,
              frameIndex: curFrameIndex,
              serverFrame: lastServerFrame,
              timeMs: lastTimeMs,
              text,
            });
          }
          break;
        }

        case DM2_SVC.INVENTORY: {
          const items = new Int16Array(DM2_MAX_ITEMS);
          for (let i = 0; i < DM2_MAX_ITEMS; i++) {
            items[i] = r.readShort();
          }
          if (r.overflowed) {
            packetDesynced = true;
            break;
          }
          inventories.push({
            packetIndex: currentPacketIndex,
            segmentIndex: curSegIdx,
            frameIndex: curFrameIndex,
            serverFrame: lastServerFrame,
            timeMs: lastTimeMs,
            items,
          });
          break;
        }

        case DM2_SVC.NOP:
          break;

        case DM2_SVC.DISCONNECT:
          disconnectCount++;
          break;

        case DM2_SVC.RECONNECT:
          reconnectCount++;
          break;

        case DM2_SVC.SOUND: {
          const flags = r.readByte();
          const soundNum = r.readByte();
          const volume = (flags & DM2_SND.VOLUME) !== 0 ? r.readByte() / 255 : 1.0;
          const attenuation = (flags & DM2_SND.ATTENUATION) !== 0 ? r.readByte() / 64 : 1.0;
          const offsetSec = (flags & DM2_SND.OFFSET) !== 0 ? r.readByte() / 1000 : 0;

          let entity = 0;
          let channel = 0;
          if ((flags & DM2_SND.ENT) !== 0) {
            const packed = r.readUShort();
            entity = packed >>> 3;
            channel = packed & 7;
          }
          const pos = (flags & DM2_SND.POS) !== 0 ? r.readPos() : undefined;
          if (r.overflowed) {
            packetDesynced = true;
            break;
          }
          sounds.push({
            packetIndex: currentPacketIndex,
            segmentIndex: curSegIdx,
            frameIndex: curFrameIndex,
            serverFrame: lastServerFrame,
            timeMs: lastTimeMs,
            flags,
            soundNum,
            volume,
            attenuation,
            offsetSec,
            entity,
            channel,
            pos,
          });
          break;
        }

        case DM2_SVC.PRINT: {
          const level = r.readByte();
          const text = r.readString();
          if (r.overflowed) {
            packetDesynced = true;
            break;
          }
          prints.push({
            packetIndex: currentPacketIndex,
            segmentIndex: curSegIdx,
            frameIndex: curFrameIndex,
            serverFrame: lastServerFrame,
            timeMs: lastTimeMs,
            level,
            text,
          });
          break;
        }

        case DM2_SVC.STUFFTEXT: {
          const text = r.readString();
          const negotiatedDl3 = parseDownload3ExtensionOpcode(text);
          if (negotiatedDl3 !== null) {
            download3Opcode = negotiatedDl3;
          }
          if (collectStuffTexts) {
            stuffTexts.push({
              packetIndex: currentPacketIndex,
              segmentIndex: curSegIdx,
              frameIndex: curFrameIndex,
              serverFrame: lastServerFrame,
              timeMs: lastTimeMs,
              text,
            });
          }
          break;
        }

        case DM2_SVC.SERVERDATA: {
          const sd = parseServerData(r);
          if (!sd) {
            packetDesynced = true;
            break;
          }
          activeProtocol = sd.protocol;
          activeSegmentIndex = segments.length;
          const newSeg: Dm2Segment = {
            segmentIndex: activeSegmentIndex,
            serverData: sd,
            mapPath: '',
            mapName: '',
            initialConfigstrings: {},
            configstrings: {},
            baselines: {},
            startFrameIndex: frames.length,
            frameCount: 0,
            durationMs: 0,
          };
          activeSegment = newSeg;
          segments.push(newSeg);
          // Reset delta ring cleanly across map changes
          deltaRing = new Array(DM2_UPDATE_BACKUP).fill(null);
          segmentFirstServerFrame = null;
          lastServerFrame = 0;
          lastTimeMs = 0;
          break;
        }

        case DM2_SVC.CONFIGSTRING: {
          const idx = r.readShort();
          const value = r.readString();
          if (r.overflowed || idx < 0 || idx >= DM2_MAX_CONFIGSTRINGS) {
            packetDesynced = true;
            break;
          }
          const seg = ensureSegment();
          const hadFrames = seg.frameCount > 0;
          seg.configstrings[idx] = value;
          if (idx === DM2_CS.MODELS + 1) {
            seg.mapPath = value;
            seg.mapName = extractDm2MapName(value);
          }
          if (hadFrames) {
            configstringUpdates.push({
              packetIndex: currentPacketIndex,
              segmentIndex: seg.segmentIndex,
              frameIndex: curFrameIndex,
              serverFrame: lastServerFrame,
              timeMs: lastTimeMs,
              index: idx,
              value,
            });
          }
          break;
        }

        case DM2_SVC.SPAWNBASELINE: {
          const seg = ensureSegment();
          const { number, bits } = parseEntityHeader(r);
          if (r.overflowed || number < 0 || number >= DM2_MAX_EDICTS) {
            packetDesynced = true;
            break;
          }
          const baseline = parseEntityDelta(r, NULL_ENTITY, number, bits);
          if (r.overflowed) {
            packetDesynced = true;
            break;
          }
          seg.baselines[number] = baseline;
          break;
        }

        case DM2_SVC.CENTERPRINT: {
          const text = r.readString();
          centerPrints.push({
            packetIndex: currentPacketIndex,
            segmentIndex: curSegIdx,
            frameIndex: curFrameIndex,
            serverFrame: lastServerFrame,
            timeMs: lastTimeMs,
            text,
          });
          break;
        }

        case DM2_SVC.DOWNLOAD: {
          const size = r.readShort();
          r.readByte(); // percent
          if (size > 0) {
            r.skip(size);
          }
          if (r.overflowed) {
            packetDesynced = true;
          }
          break;
        }

        case DM2_SVC.FRAME: {
          const seg = ensureSegment();
          const serverFrame = r.readLong();
          const deltaFrame = r.readLong();
          const suppressCount = activeProtocol !== 26 ? r.readByte() : 0;
          const areaBytes = r.readByte();
          const areaBits = collectAreaBits
            ? r.readBytes(areaBytes)
            : (r.skip(areaBytes), new Uint8Array(0));

          if (r.overflowed) {
            packetDesynced = true;
            break;
          }

          let oldFrame: Dm2Frame | null = null;
          let valid = false;
          if (deltaFrame <= 0) {
            valid = true;
          } else {
            const candidate = deltaRing[deltaFrame & DM2_UPDATE_MASK];
            if (candidate && candidate.valid && candidate.serverFrame === deltaFrame) {
              oldFrame = candidate;
              valid = true;
            } else if (candidate) {
              // Keep reading bitstream against stale slot to avoid desync, but mark invalid
              oldFrame = candidate;
            }
          }

          const piCmd = r.readByte();
          if (piCmd !== DM2_SVC.PLAYERINFO) {
            packetDesynced = true;
            break;
          }
          const playerState = parsePlayerState(r, oldFrame ? oldFrame.playerState : null);
          if (r.overflowed) {
            packetDesynced = true;
            break;
          }

          const peCmd = r.readByte();
          if (peCmd !== DM2_SVC.PACKETENTITIES && peCmd !== DM2_SVC.DELTAPACKETENTITIES) {
            packetDesynced = true;
            break;
          }
          const entResult = parsePacketEntities(
            r,
            oldFrame ? oldFrame.entities : null,
            seg.baselines,
          );
          if (!entResult.ok) {
            packetDesynced = true;
            break;
          }

          if (segmentFirstServerFrame === null) {
            segmentFirstServerFrame = serverFrame;
            seg.initialConfigstrings = { ...seg.configstrings };
          }
          const serverTimeMs = serverFrame * DM2_FRAME_INTERVAL_MS;
          const timeMs = Math.max(
            0,
            (serverFrame - segmentFirstServerFrame) * DM2_FRAME_INTERVAL_MS,
          );

          const frame: Dm2Frame = {
            frameIndex: frames.length,
            segmentIndex: seg.segmentIndex,
            packetIndex: currentPacketIndex,
            serverFrame,
            deltaFrame,
            serverTimeMs,
            timeMs,
            suppressCount,
            valid,
            areaBits,
            playerState,
            entities: entResult.entities,
          };

          deltaRing[serverFrame & DM2_UPDATE_MASK] = frame;
          frames.push(frame);
          seg.frameCount++;
          seg.durationMs = Math.max(seg.durationMs, timeMs);
          lastServerFrame = serverFrame;
          lastTimeMs = timeMs;
          packetFrame = frame;
          break;
        }

        default: {
          if (cmd === download3Opcode || cmd === DM2_SVC.DOWNLOAD3START) {
            // DP2 svc_download3start: byte fileid, long size, byte compression, string filename, long md5
            r.readByte();
            r.readLong();
            r.readByte();
            r.readString();
            r.readLong();
            if (r.overflowed) {
              packetDesynced = true;
            }
          } else {
            recordUnknownOpcode(cmd);
            packetDesynced = true;
          }
          break;
        }
      }

      if (packetDesynced || r.overflowed) {
        desyncCount++;
        break; // Stop reading corrupted packet; next block is length-framed cleanly
      }
    }

    // Backfill exact frame metadata onto events that preceded svc_frame in this same packet
    if (packetFrame) {
      const fi = packetFrame.frameIndex;
      const sf = packetFrame.serverFrame;
      const tm = packetFrame.timeMs;
      const si = packetFrame.segmentIndex;
      for (let i = teStart; i < tempEntities.length; i++) {
        tempEntities[i].frameIndex = fi;
        tempEntities[i].serverFrame = sf;
        tempEntities[i].timeMs = tm;
        tempEntities[i].segmentIndex = si;
      }
      for (let i = printStart; i < prints.length; i++) {
        prints[i].frameIndex = fi;
        prints[i].serverFrame = sf;
        prints[i].timeMs = tm;
        prints[i].segmentIndex = si;
      }
      for (let i = cpStart; i < centerPrints.length; i++) {
        centerPrints[i].frameIndex = fi;
        centerPrints[i].serverFrame = sf;
        centerPrints[i].timeMs = tm;
        centerPrints[i].segmentIndex = si;
      }
      for (let i = stuffStart; i < stuffTexts.length; i++) {
        stuffTexts[i].frameIndex = fi;
        stuffTexts[i].serverFrame = sf;
        stuffTexts[i].timeMs = tm;
        stuffTexts[i].segmentIndex = si;
      }
      for (let i = layoutStart; i < layouts.length; i++) {
        layouts[i].frameIndex = fi;
        layouts[i].serverFrame = sf;
        layouts[i].timeMs = tm;
        layouts[i].segmentIndex = si;
      }
      for (let i = soundStart; i < sounds.length; i++) {
        sounds[i].frameIndex = fi;
        sounds[i].serverFrame = sf;
        sounds[i].timeMs = tm;
        sounds[i].segmentIndex = si;
      }
      for (let i = mfStart; i < muzzleFlashes.length; i++) {
        muzzleFlashes[i].frameIndex = fi;
        muzzleFlashes[i].serverFrame = sf;
        muzzleFlashes[i].timeMs = tm;
        muzzleFlashes[i].segmentIndex = si;
      }
      for (let i = invStart; i < inventories.length; i++) {
        inventories[i].frameIndex = fi;
        inventories[i].serverFrame = sf;
        inventories[i].timeMs = tm;
        inventories[i].segmentIndex = si;
      }
      for (let i = csStart; i < configstringUpdates.length; i++) {
        configstringUpdates[i].frameIndex = fi;
        configstringUpdates[i].serverFrame = sf;
        configstringUpdates[i].timeMs = tm;
        configstringUpdates[i].segmentIndex = si;
      }
    }
  }

  // Pick primary segment (largest frame count, falling back to segment 0)
  let primarySegmentIndex = segments.length > 0 ? 0 : -1;
  let bestFrameCount = -1;
  for (let i = 0; i < segments.length; i++) {
    if (segments[i].frameCount > bestFrameCount) {
      bestFrameCount = segments[i].frameCount;
      primarySegmentIndex = i;
    }
  }

  const primary = primarySegmentIndex >= 0 ? segments[primarySegmentIndex] : null;
  const unknownOpcodes = Object.keys(unknownOpcodeCounts)
    .map((k) => Number.parseInt(k, 10))
    .sort((a, b) => a - b);

  return {
    serverData: primary ? primary.serverData : null,
    mapName: primary ? primary.mapName : '',
    segments,
    primarySegmentIndex,
    configstrings: primary ? primary.configstrings : {},
    configstringUpdates,
    baselines: primary ? primary.baselines : {},
    frames,
    tempEntities,
    prints,
    centerPrints,
    stuffTexts,
    layouts,
    sounds,
    muzzleFlashes,
    inventories,
    packetCount,
    frameCount: frames.length,
    zeroLengthBlockCount,
    disconnectCount,
    reconnectCount,
    hasEofMarker,
    truncatedTail,
    desyncCount,
    unknownOpcodes,
    unknownOpcodeCounts,
    durationMs: primary ? primary.durationMs : 0,
    byteLength: total,
  };
}
