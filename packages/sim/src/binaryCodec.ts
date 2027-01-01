import {
  BreakableMaterial,
  DEFAULT_TEAM_COLORS,
  TeamAliveMap,
  TeamColor,
  TeamColorsMap,
  TeamId,
} from '@dp3/bsp';
import { PlatState, SPLAT_SURFACE_LIST, SplatSurface } from './mapDynamics.js';
import { BarrelId, MarkerId } from './markers.js';
import { RoomSettings } from './presets.js';
import {
  Co2BottleSize,
  DoorState,
  DroppedItemKind,
  EliminatedPose,
  FlagSnapshot,
  GameMode,
  GrenadeEvent,
  GrenadeEventKind,
  HIT_ZONE_LIST,
  HitZone,
  MapVoteState,
  ModeRuntimeKind,
  ModeRuntimeState,
  PlayerInputPacket,
  ProjectileKind,
  ScrimState,
  SpectateMode,
  WorldSnapshot,
  normalizeMarkerHand,
} from './protocol.js';

export const OP_BINARY_SNAPSHOT = 0x01;
export const OP_BINARY_INPUT = 0x02;
export const OP_BINARY_PING = 0x03;
export const OP_BINARY_PONG = 0x04;
export const OP_SERVER_PING = 0x05;
export const OP_CLIENT_PONG = 0x06;
// Team voice v1. One independently decodable 20 ms mono frame, never part of snapshots.
// Header: opcode, expected team (drop on switch), server-stamped roster slot (u16 LE).
export const OP_TEAM_VOICE = 0x07;
export const VOICE_RATE = 16000;
export const VOICE_FRAME_MS = 20;
export const VOICE_SAMPLES = VOICE_RATE * VOICE_FRAME_MS / 1000;
export const VOICE_HEADER = 4;
export const VOICE_BYTES = VOICE_HEADER + VOICE_SAMPLES;

export const INPUT_BIT_JUMP = 1;
export const INPUT_BIT_CROUCH = 2;
export const INPUT_BIT_FIRE = 4;
export const INPUT_BIT_MARKER = 8;
export const INPUT_BIT_THROW_GRENADE = 16;
export const INPUT_BIT_THROW_SMOKE = 32;
const INPUT_HAND_SHIFT = 6;

export const PLAYER_FLAG_ALIVE = 1 << 0;
export const PLAYER_FLAG_DUCKED = 1 << 1;
export const PLAYER_FLAG_BOT = 1 << 2;
export const PLAYER_FLAG_TEAM2 = 1 << 3; // Low bit of (team - 1)
export const PLAYER_FLAG_CARRYING_FLAG = 1 << 4;
// Bits 5..6 pack grenades count (0..3)
export const PLAYER_FLAG_ON_GROUND = 1 << 7;
export const PLAYER_FLAG_JUMP_HELD = 1 << 8;
export const PLAYER_FLAG_RAMP_SLIDING = 1 << 9;
export const PLAYER_FLAG_CROUCH_SLIDING = 1 << 10;
// Bits 11..12 pack spectateMode (0='none', 1='chase', 2='free', 3='auto')
export const PLAYER_FLAG_SPECTATE_SHIFT = 11;
// Bits 13..14 pack smokeGrenades count (0..3)
export const PLAYER_FLAG_SMOKE_SHIFT = 13;
// Bit 15 packs high bit of (team - 1) for 4-team CTF (team 1..4)
export const PLAYER_FLAG_TEAM_HI = 1 << 15;

export const ROUND_FLAG_MODE_STATE = 1 << 4;

export const PLAYER_EXT_SPECTATOR = 1 << 0;
export const PLAYER_EXT_NO_AIR = 1 << 1;
export const PLAYER_EXT_CO2_SIZE_SHIFT = 2; // 2 bits (0..3)
export const PLAYER_EXT_POSE_SHIFT = 4; // 2 bits (0..2)
// Preserve the 41-byte player and all short timers byte-for-byte. Page 0
// uses the original 50 ms units. Pages 1..3 carry up to 767 tenths of a
// second across the two previously unused high bits and the timer byte.
const RESPAWN_PAGE_SHIFT = 6;
export const LEGACY_RESPAWN_MAX_MS = 255 * 50;

export const SPECTATE_TARGET_NONE = 0xffff;
export const BINARY_PING_RTT_UNSET = 0xffff;

const MARKER_LIST: MarkerId[] = [
  'pgp',
  'trracer',
  'stingray',
  'vm68',
  'spyder',
  'carbine',
  'autococker',
  'automag',
];
const BARREL_LIST: BarrelId[] = ['none', 'brass', 'chrome', 'steel'];
const COLOR_LIST: TeamColor[] = ['red', 'blue', 'purple', 'yellow'];
const FLAG_STATE_LIST: FlagSnapshot['state'][] = ['home', 'carried', 'dropped'];
const SPECTATE_MODE_LIST: SpectateMode[] = ['none', 'chase', 'free', 'auto'];
const MODE_KIND_LIST: ModeRuntimeKind[] = ['koth', 'tdm', 'siege', 'pong'];
const PROJECTILE_KIND_LIST: ProjectileKind[] = ['ball', 'grenade', 'smoke'];
const GRENADE_EVENT_KIND_LIST: GrenadeEventKind[] = ['bounce', 'detonate', 'smoke_deploy'];
const PLAT_STATE_LIST: PlatState[] = ['bottom', 'up', 'top', 'down'];
const CO2_SIZE_LIST: Co2BottleSize[] = ['12g', '7oz', '12oz', '20oz'];
const ELIM_POSE_LIST: EliminatedPose[] = ['none', 'hands_up', 'kneel'];
const DROPPED_KIND_LIST: DroppedItemKind[] = [
  'marker',
  'hopper',
  'barrel',
  'co2',
  'grenade',
  'smoke',
  'flag',
];
const DOOR_STATE_LIST: DoorState[] = ['closed', 'opening', 'open', 'closing'];
const BREAKABLE_MATERIAL_LIST: BreakableMaterial[] = [
  'glass',
  'crate',
  'wood',
  'metal',
  'stone',
  'default',
];

const MARKER_TO_IDX: Record<MarkerId, number> = {
  pgp: 0,
  trracer: 1,
  stingray: 2,
  vm68: 3,
  spyder: 4,
  carbine: 5,
  autococker: 6,
  automag: 7,
};
const BARREL_TO_IDX: Record<BarrelId, number> = { none: 0, brass: 1, chrome: 2, steel: 3 };
const COLOR_TO_IDX: Record<TeamColor, number> = { red: 0, blue: 1, purple: 2, yellow: 3 };
const FLAG_STATE_TO_IDX: Record<FlagSnapshot['state'], number> = { home: 0, carried: 1, dropped: 2 };
const SPECTATE_MODE_TO_IDX: Record<SpectateMode, number> = { none: 0, chase: 1, free: 2, auto: 3 };
const MODE_KIND_TO_IDX: Record<ModeRuntimeKind, number> = { koth: 0, tdm: 1, siege: 2, pong: 3 };

function getModeStateByteLength(kindIdx: number): number {
  switch (kindIdx) {
    case 0: // koth: 3B header + 12B origin + 2B radius + 1B flags + 2B progress
      return 20;
    case 1: // tdm: 3B header
      return 3;
    case 2: // siege: 3B header + 1B teams + 4B time + 12B origin + 2B radius + 2B progress
      return 24;
    case 3: // pong: 3B header + 12B origin + 6B vel + 2B radius + 1B touch + 12B g1 + 12B g2 + 2B gRad
      return 50;
    default:
      return -1;
  }
}
const PROJECTILE_KIND_TO_IDX: Record<ProjectileKind, number> = { ball: 0, grenade: 1, smoke: 2 };
const GRENADE_EVENT_KIND_TO_IDX: Record<GrenadeEventKind, number> = {
  bounce: 0,
  detonate: 1,
  smoke_deploy: 2,
};
const PLAT_STATE_TO_IDX: Record<PlatState, number> = { bottom: 0, up: 1, top: 2, down: 3 };
const CO2_SIZE_TO_IDX: Record<Co2BottleSize, number> = { '12g': 0, '7oz': 1, '12oz': 2, '20oz': 3 };
const ELIM_POSE_TO_IDX: Record<EliminatedPose, number> = { none: 0, hands_up: 1, kneel: 2 };
const DROPPED_KIND_TO_IDX: Record<DroppedItemKind, number> = {
  marker: 0,
  hopper: 1,
  barrel: 2,
  co2: 3,
  grenade: 4,
  smoke: 5,
  flag: 6,
};
const DOOR_STATE_TO_IDX: Record<DoorState, number> = {
  closed: 0,
  opening: 1,
  open: 2,
  closing: 3,
};
const BREAKABLE_MATERIAL_TO_IDX: Record<BreakableMaterial, number> = {
  glass: 0,
  crate: 1,
  wood: 2,
  metal: 3,
  stone: 4,
  default: 5,
};
const SPLAT_SURFACE_TO_IDX: Record<SplatSurface, number> = {
  default: 0,
  barrel: 1,
  brick: 2,
  dirt: 3,
  grass: 4,
  metal_thick: 5,
  metal_thin: 6,
  wood_plank: 7,
  wood_solid: 8,
};
const HIT_ZONE_TO_IDX: Record<HitZone, number> = {
  head: 0,
  torso: 1,
  arm_l: 2,
  arm_r: 3,
  leg: 4,
};

export interface RosterSlotMeta {
  slot: number;
  id: string;
  name: string;
  isBot: boolean;
  team: TeamId;
  isSpectator?: boolean;
  hopperMax: number;
  kills: number;
  deaths: number;
  captures: number;
  returns?: number;
  assists?: number;
  streak?: number;
  bestStreak?: number;
  pingMs: number;
}

export interface BinaryDecodeContext {
  slotToPlayer: Map<number, RosterSlotMeta>;
  flagIds: string[];
  platIds?: string[];
  doorIds?: string[];
  breakableIds?: string[];
  roomId: string;
  mapName: string;
  mapTitle: string;
  mode: GameMode;
  activeTeamCount?: 2 | 4;
  teamColors: TeamColorsMap;
  pickupMask?: number[];
  settings?: RoomSettings;
  matchOver?: boolean;
  voteState?: MapVoteState | null;
  mvpId?: string | null;
  scrim?: ScrimState;
}

function clampI16(v: number): number {
  const r = Math.round(v);
  return r < -32768 ? -32768 : r > 32767 ? 32767 : r;
}

function clampI8(v: number): number {
  const r = Math.round(v);
  return r < -127 ? -127 : r > 127 ? 127 : r;
}

function clampNibble(v: number): number {
  if (v <= 0) return 0;
  return v >= 15 ? 15 : v | 0;
}

function encodeDroppedSubtype(
  kind: DroppedItemKind,
  subtype: string,
  flags: readonly FlagSnapshot[],
): number {
  switch (kind) {
    case 'marker':
      return MARKER_TO_IDX[subtype as MarkerId] ?? 6;
    case 'barrel':
      return BARREL_TO_IDX[subtype as BarrelId] ?? 0;
    case 'co2':
      return CO2_SIZE_TO_IDX[subtype as Co2BottleSize] ?? 2;
    case 'hopper': {
      const cap = Number(subtype);
      return Number.isFinite(cap) && cap > 0 ? Math.min(255, Math.max(1, Math.round(cap / 10))) : 20;
    }
    case 'flag': {
      for (let i = 0; i < flags.length; i++) {
        if (flags[i].id === subtype) return i & 0xff;
      }
      return 0xff;
    }
    case 'grenade':
    case 'smoke':
      return 0;
  }
}

function decodeDroppedSubtype(
  kind: DroppedItemKind,
  code: number,
  flagIds: readonly string[],
): string {
  switch (kind) {
    case 'marker':
      return MARKER_LIST[code] ?? 'autococker';
    case 'barrel':
      return BARREL_LIST[code] ?? 'none';
    case 'co2':
      return CO2_SIZE_LIST[code] ?? '12oz';
    case 'hopper':
      return String(code * 10);
    case 'flag':
      return code !== 0xff && flagIds[code] ? flagIds[code] : `flag_${code}`;
    case 'grenade':
      return 'paint';
    case 'smoke':
      return 'smoke';
  }
}

// Reusable scratch encode buffer (avoids GC churn on 64Hz server ticks)
const SCRATCH_ENCODE_BUF = new ArrayBuffer(32768);
const SCRATCH_ENCODE_VIEW = new DataView(SCRATCH_ENCODE_BUF);
const SCRATCH_ENCODE_U8 = new Uint8Array(SCRATCH_ENCODE_BUF);

const INPUT_ENCODE_BUF = new ArrayBuffer(20);
const INPUT_ENCODE_VIEW = new DataView(INPUT_ENCODE_BUF);

/**
 * Encodes client input into 20 fixed bytes (~10x smaller than JSON, zero allocations).
 * Byte 17 bitmask: 1=jump, 2=crouch, 4=fire, 8=hasMarker, 16=throwGrenade, 32=throwSmoke.
 * Byte 17 bits 6-7 carry hand (0 legacy right, 1 left, 2 center, 3 reserved).
 * Byte 19 packs grenadeCookMs in 10ms steps (0..145 => 0..1450ms).
 */
export function encodeBinaryInput(input: PlayerInputPacket): Uint8Array {
  const dv = INPUT_ENCODE_VIEW;
  dv.setUint8(0, OP_BINARY_INPUT);
  dv.setUint32(1, input.seq >>> 0, true);
  dv.setUint16(5, Math.max(0, Math.min(65535, Math.round(input.dtMs))), true);
  dv.setInt8(7, clampI8(input.forward * 127));
  dv.setInt8(8, clampI8(input.right * 127));
  dv.setFloat32(9, input.yaw, true);
  dv.setFloat32(13, input.pitch, true);
  let bits = 0;
  if (input.jump) bits |= INPUT_BIT_JUMP;
  if (input.crouch) bits |= INPUT_BIT_CROUCH;
  if (input.fire) bits |= INPUT_BIT_FIRE;
  if (input.marker) bits |= INPUT_BIT_MARKER;
  if (input.throwGrenade) bits |= INPUT_BIT_THROW_GRENADE;
  if (input.throwSmoke) bits |= INPUT_BIT_THROW_SMOKE;
  bits |= normalizeMarkerHand(input.hand) << INPUT_HAND_SHIFT;
  dv.setUint8(17, bits);
  dv.setUint8(18, input.marker ? (MARKER_TO_IDX[input.marker] ?? 6) : 0);
  const cookStep =
    input.grenadeCookMs !== undefined && Number.isFinite(input.grenadeCookMs) && input.grenadeCookMs > 0
      ? Math.min(255, Math.max(0, Math.round(input.grenadeCookMs / 10)))
      : 0;
  dv.setUint8(19, cookStep);
  return new Uint8Array(INPUT_ENCODE_BUF, 0, 20).slice();
}

export function decodeBinaryInput(bytes: Uint8Array, out?: PlayerInputPacket): PlayerInputPacket {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const bits = dv.getUint8(17);
  const hasMarker = (bits & INPUT_BIT_MARKER) !== 0;
  const markerIdx = dv.getUint8(18);
  const cookStep = bytes.byteLength >= 20 ? dv.getUint8(19) : 0;
  const res: PlayerInputPacket = out ?? {
    seq: 0,
    dtMs: 16,
    forward: 0,
    right: 0,
    yaw: 0,
    pitch: 0,
    jump: false,
    crouch: false,
    fire: false,
    throwGrenade: false,
    throwSmoke: false,
  };
  res.seq = dv.getUint32(1, true);
  res.dtMs = dv.getUint16(5, true);
  res.forward = dv.getInt8(7) / 127;
  res.right = dv.getInt8(8) / 127;
  res.yaw = dv.getFloat32(9, true);
  res.pitch = dv.getFloat32(13, true);
  res.jump = (bits & INPUT_BIT_JUMP) !== 0;
  res.crouch = (bits & INPUT_BIT_CROUCH) !== 0;
  res.fire = (bits & INPUT_BIT_FIRE) !== 0;
  res.hand = normalizeMarkerHand(bits >>> INPUT_HAND_SHIFT);
  res.throwGrenade = (bits & INPUT_BIT_THROW_GRENADE) !== 0;
  res.throwSmoke = (bits & INPUT_BIT_THROW_SMOKE) !== 0;
  res.grenadeCookMs = cookStep > 0 ? cookStep * 10 : undefined;
  res.marker = hasMarker ? (MARKER_LIST[markerIdx] ?? 'autococker') : undefined;
  return res;
}

/**
 * Encodes a 64Hz hot snapshot into a compact binary packet (~400 bytes for 8 players on 2-team
 * or ~432 bytes on 4-team, >12x smaller than JSON, 0 bytes overhead for empty optional tails!).
 */
export function encodeBinarySnapshot(
  snap: WorldSnapshot,
  playerIdToSlot: Map<string, number>,
  copySlice = true,
): Uint8Array {
  const players = snap.players;
  const projectiles = snap.projectiles;
  const flags = snap.flags;
  const splats = snap.splats;
  const grenadeEvents = snap.grenadeEvents ?? [];
  const smokeClouds = snap.smokeClouds ?? [];
  const plats = snap.plats ?? [];
  const shotEvents = snap.shotEvents ?? [];
  const droppedItems = snap.droppedItems ?? [];
  const doors = snap.doors ?? [];
  const breakables = snap.breakables ?? [];
  const shatterEvents = snap.shatterEvents ?? [];

  const pCount = Math.min(255, players.length);
  const bCount = Math.min(255, projectiles.length);
  const fCount = Math.min(255, flags.length);
  const sCount = Math.min(255, splats.length);
  const gCount = Math.min(255, grenadeEvents.length);
  const smCount = Math.min(255, smokeClouds.length);
  const plCount = Math.min(255, plats.length);
  const shCount = Math.min(255, shotEvents.length);
  const dCount = Math.min(255, droppedItems.length);
  const doorCount = Math.min(255, doors.length);
  const brkCount = Math.min(255, breakables.length);
  const shatCount = Math.min(255, shatterEvents.length);
  const hasTailExt = dCount > 0 || doorCount > 0 || brkCount > 0 || shatCount > 0;
  const is4Team =
    snap.activeTeamCount === 4 || snap.scores[3] !== undefined || snap.scores[4] !== undefined;
  const modeState = snap.modeState;
  const modeKindIdx = modeState !== undefined ? (MODE_KIND_TO_IDX[modeState.kind] ?? -1) : -1;
  const modeStateBytes = modeKindIdx >= 0 ? getModeStateByteLength(modeKindIdx) : 0;
  const hasModeState = modeState !== undefined && modeStateBytes > 0;

  let splatExtraBytes = 0;
  for (let i = 0; i < sCount; i++) {
    if (splats[i].hitZone !== undefined) {
      splatExtraBytes += 4;
    }
  }

  const byteLen =
    40 +
    pCount * 41 +
    bCount * 26 +
    fCount * 16 +
    sCount * 25 +
    splatExtraBytes +
    gCount * 17 +
    smCount * 25 +
    plCount * 43 +
    shCount * 22 +
    (hasTailExt ? 4 + dCount * 29 + doorCount * 39 + brkCount * 29 + shatCount * 46 : 0) +
    modeStateBytes;

  const dv =
    byteLen <= SCRATCH_ENCODE_BUF.byteLength ? SCRATCH_ENCODE_VIEW : new DataView(new ArrayBuffer(byteLen));
  const u8 = byteLen <= SCRATCH_ENCODE_BUF.byteLength ? SCRATCH_ENCODE_U8 : new Uint8Array(dv.buffer);

  let off = 0;
  dv.setUint8(off++, OP_BINARY_SNAPSHOT);
  let roundFlags = snap.roundState === 'intermission' ? 1 : 0;
  if (snap.matchOver) roundFlags |= 2;
  if (is4Team) roundFlags |= 4;
  if (hasTailExt) roundFlags |= 8;
  if (hasModeState) roundFlags |= ROUND_FLAG_MODE_STATE;
  dv.setUint8(off++, roundFlags);
  dv.setUint32(off, snap.tick >>> 0, true); off += 4;
  dv.setUint32(off, snap.serverTimeMs >>> 0, true); off += 4;
  dv.setUint16(off, snap.roundNumber & 0xffff, true); off += 2;
  dv.setUint16(off, Math.min(65535, Math.max(0, Math.round(snap.roundTimerMs))), true); off += 2;
  dv.setUint16(off, Math.min(65535, Math.max(0, Math.round(snap.roundCountdownMs ?? 0))), true); off += 2;
  dv.setUint32(off, Math.max(0, Math.round(snap.matchTimeRemainingMs ?? 0)) >>> 0, true); off += 4;
  dv.setUint16(off, (snap.scores[1] ?? 0) & 0xffff, true); off += 2;
  dv.setUint16(off, (snap.scores[2] ?? 0) & 0xffff, true); off += 2;
  dv.setUint16(off, (snap.scores[3] ?? 0) & 0xffff, true); off += 2;
  dv.setUint16(off, (snap.scores[4] ?? 0) & 0xffff, true); off += 2;
  const alive = snap.aliveCounts;
  dv.setUint8(off++, Math.min(255, Math.max(0, alive?.[1] ?? 0)));
  dv.setUint8(off++, Math.min(255, Math.max(0, alive?.[2] ?? 0)));
  dv.setUint8(off++, Math.min(255, Math.max(0, alive?.[3] ?? 0)));
  dv.setUint8(off++, Math.min(255, Math.max(0, alive?.[4] ?? 0)));
  dv.setUint8(off++, pCount);
  dv.setUint8(off++, bCount);
  dv.setUint8(off++, fCount);
  dv.setUint8(off++, sCount);
  dv.setUint8(off++, gCount);
  dv.setUint8(off++, smCount);
  dv.setUint8(off++, plCount);
  dv.setUint8(off++, shCount);

  // Players: 41 bytes each
  for (let i = 0; i < pCount; i++) {
    const p = players[i];
    const slot = playerIdToSlot.get(p.id) ?? 0;
    dv.setUint16(off, slot, true); off += 2;
    const teamZeroBased = (p.team - 1) & 0x03;
    let pFlags = 0;
    if (p.alive) pFlags |= PLAYER_FLAG_ALIVE;
    if (p.ducked) pFlags |= PLAYER_FLAG_DUCKED;
    if (p.isBot) pFlags |= PLAYER_FLAG_BOT;
    if ((teamZeroBased & 1) !== 0) pFlags |= PLAYER_FLAG_TEAM2;
    if ((teamZeroBased & 2) !== 0) pFlags |= PLAYER_FLAG_TEAM_HI;
    if (p.carryingFlagId) pFlags |= PLAYER_FLAG_CARRYING_FLAG;
    const gren = p.grenades !== undefined ? (p.grenades < 0 ? 0 : p.grenades > 3 ? 3 : p.grenades) : 0;
    pFlags |= (gren & 0x03) << 5;
    if (p.onGround) pFlags |= PLAYER_FLAG_ON_GROUND;
    if (p.jumpHeld) pFlags |= PLAYER_FLAG_JUMP_HELD;
    if (p.rampSliding) pFlags |= PLAYER_FLAG_RAMP_SLIDING;
    if (p.crouchSliding) pFlags |= PLAYER_FLAG_CROUCH_SLIDING;
    const specIdx = p.spectateMode ? (SPECTATE_MODE_TO_IDX[p.spectateMode] ?? 0) : 0;
    pFlags |= (specIdx & 0x03) << PLAYER_FLAG_SPECTATE_SHIFT;
    const smoke =
      p.smokeGrenades !== undefined ? (p.smokeGrenades < 0 ? 0 : p.smokeGrenades > 3 ? 3 : p.smokeGrenades) : 0;
    pFlags |= (smoke & 0x03) << PLAYER_FLAG_SMOKE_SHIFT;
    dv.setUint16(off, pFlags, true); off += 2;

    let pExt = 0;
    if (p.isSpectator) pExt |= PLAYER_EXT_SPECTATOR;
    if (p.noAir) pExt |= PLAYER_EXT_NO_AIR;
    const co2SizeIdx = p.co2Size ? (CO2_SIZE_TO_IDX[p.co2Size] ?? 2) : 2;
    pExt |= (co2SizeIdx & 0x03) << PLAYER_EXT_CO2_SIZE_SHIFT;
    const poseIdx = p.eliminatedPose ? (ELIM_POSE_TO_IDX[p.eliminatedPose] ?? 0) : 0;
    pExt |= (poseIdx & 0x03) << PLAYER_EXT_POSE_SHIFT;
    const respawn = p.respawnMs > LEGACY_RESPAWN_MAX_MS
      ? 256 + Math.min(767, Math.ceil(p.respawnMs / 100))
      : Math.ceil(Math.max(0, p.respawnMs) / 50);
    pExt |= (respawn >>> 8) << RESPAWN_PAGE_SHIFT;
    dv.setUint8(off++, pExt);

    const mIdx = MARKER_TO_IDX[p.marker] ?? 6;
    const bIdx = BARREL_TO_IDX[p.barrel] ?? 2;
    dv.setUint8(off++, ((mIdx & 0x0f) << 4) | (bIdx & 0x0f));

    dv.setFloat32(off, p.origin[0], true); off += 4;
    dv.setFloat32(off, p.origin[1], true); off += 4;
    dv.setFloat32(off, p.origin[2], true); off += 4;

    dv.setInt16(off, clampI16(p.velocity[0] * 4), true); off += 2;
    dv.setInt16(off, clampI16(p.velocity[1] * 4), true); off += 2;
    dv.setInt16(off, clampI16(p.velocity[2] * 4), true); off += 2;

    // Wrap yaw to [-PI, PI] for int16 precision (~0.0001 rad)
    let yaw = p.yaw % (Math.PI * 2);
    if (yaw > Math.PI) yaw -= Math.PI * 2;
    else if (yaw < -Math.PI) yaw += Math.PI * 2;
    dv.setInt16(off, clampI16(yaw * 10000), true); off += 2;
    dv.setInt16(off, clampI16(p.pitch * 10000), true); off += 2;

    dv.setUint16(off, Math.min(65535, Math.max(0, p.ammo)), true); off += 2;
    dv.setUint8(off++, Math.min(100, Math.max(0, p.co2Percent)));
    dv.setUint8(off++, respawn & 255);
    dv.setUint8(off++, Math.min(255, Math.ceil(Math.max(0, p.co2SwappingMs ?? 0) / 50)));
    const sp = p.co2Spares;
    dv.setUint8(off++, clampNibble(sp?.g12 ?? 0) | (clampNibble(sp?.oz7 ?? 0) << 4));
    dv.setUint8(off++, clampNibble(sp?.oz12 ?? 0) | (clampNibble(sp?.oz20 ?? 0) << 4));
    dv.setUint32(off, p.lastAckSeq >>> 0, true); off += 4;
    const specTargetSlot =
      p.spectateTargetId ? (playerIdToSlot.get(p.spectateTargetId) ?? SPECTATE_TARGET_NONE) : SPECTATE_TARGET_NONE;
    dv.setUint16(off, specTargetSlot, true); off += 2;
  }

  // Projectiles: 26 bytes each (bits 0..1=color, bits 2..3=team-1, bits 4..5=kind; byte 7=fuse in 10ms steps)
  for (let i = 0; i < bCount; i++) {
    const b = projectiles[i];
    const kindIdx = b.kind ? (PROJECTILE_KIND_TO_IDX[b.kind] ?? 0) : 0;
    const hasFuse = kindIdx !== 0;
    dv.setUint32(off, b.id >>> 0, true); off += 4;
    dv.setUint16(off, playerIdToSlot.get(b.ownerId) ?? 0, true); off += 2;
    const tc =
      (COLOR_TO_IDX[b.color] & 0x03) |
      (((b.team - 1) & 0x03) << 2) |
      ((kindIdx & 0x03) << 4);
    dv.setUint8(off++, tc);
    dv.setUint8(off++, hasFuse ? Math.min(255, Math.max(0, Math.ceil((b.fuseMs ?? 0) / 10))) : 0);
    dv.setFloat32(off, b.origin[0], true); off += 4;
    dv.setFloat32(off, b.origin[1], true); off += 4;
    dv.setFloat32(off, b.origin[2], true); off += 4;
    dv.setInt16(off, clampI16(b.velocity[0] * 2), true); off += 2;
    dv.setInt16(off, clampI16(b.velocity[1] * 2), true); off += 2;
    dv.setInt16(off, clampI16(b.velocity[2] * 2), true); off += 2;
  }

  // Flags: 16 bytes each (bits 0..1=state, bits 2..4=team 0..4)
  for (let i = 0; i < fCount; i++) {
    const f = flags[i];
    dv.setUint8(off++, i);
    const ts = (FLAG_STATE_TO_IDX[f.state] & 0x03) | ((f.team & 0x07) << 2);
    dv.setUint8(off++, ts);
    dv.setUint16(off, f.carrierId ? (playerIdToSlot.get(f.carrierId) ?? 0) : 0, true); off += 2;
    dv.setFloat32(off, f.origin[0], true); off += 4;
    dv.setFloat32(off, f.origin[1], true); off += 4;
    dv.setFloat32(off, f.origin[2], true); off += 4;
  }

  // Splats: 25 bytes each (+4 bytes when hitZone is present)
  for (let i = 0; i < sCount; i++) {
    const s = splats[i];
    dv.setUint32(off, s.id >>> 0, true); off += 4;
    const hitSlot = s.hitPlayerId ? (playerIdToSlot.get(s.hitPlayerId) ?? 0) : 0;
    const shooterSlot = s.shooterId ? (playerIdToSlot.get(s.shooterId) ?? 0) : 0;
    const hasShooter = shooterSlot > 0 && shooterSlot <= 255;
    const hasHitZone = s.hitZone !== undefined;
    let cf = COLOR_TO_IDX[s.color] & 0x0f;
    if (hitSlot > 0) cf |= 0x10;
    if (s.grenadeBurst) cf |= 0x20;
    if (hasShooter) cf |= 0x40;
    if (hasHitZone) cf |= 0x80;
    dv.setUint8(off++, cf);
    dv.setUint8(off++, Math.min(255, Math.round(s.radius * 4)));
    dv.setUint16(off, hitSlot, true); off += 2;
    dv.setFloat32(off, s.origin[0], true); off += 4;
    dv.setFloat32(off, s.origin[1], true); off += 4;
    dv.setFloat32(off, s.origin[2], true); off += 4;
    dv.setInt8(off++, clampI8(s.normal[0] * 127));
    dv.setInt8(off++, clampI8(s.normal[1] * 127));
    dv.setInt8(off++, clampI8(s.normal[2] * 127));
    dv.setUint8(off++, hasShooter ? shooterSlot : 0);
    const surfIdx = s.surface !== undefined ? (SPLAT_SURFACE_TO_IDX[s.surface] ?? 0) : 0xff;
    dv.setUint8(off++, surfIdx);
    if (hasHitZone) {
      dv.setUint8(off++, HIT_ZONE_TO_IDX[s.hitZone!] ?? 1);
      const lo = s.hitLocalOffset;
      dv.setInt8(off++, clampI8((lo ? lo[0] : 0) * 2));
      dv.setInt8(off++, clampI8((lo ? lo[1] : 0) * 2));
      dv.setInt8(off++, clampI8((lo ? lo[2] : 0) * 2));
    }
  }

  // Grenade events: 17 bytes each
  for (let i = 0; i < gCount; i++) {
    const ev = grenadeEvents[i];
    dv.setUint32(off, ev.id >>> 0, true); off += 4;
    const kindIdx = GRENADE_EVENT_KIND_TO_IDX[ev.kind] ?? 0;
    const gf = ((kindIdx & 0x03) << 4) | (COLOR_TO_IDX[ev.color] & 0x0f);
    dv.setUint8(off++, gf);
    dv.setFloat32(off, ev.origin[0], true); off += 4;
    dv.setFloat32(off, ev.origin[1], true); off += 4;
    dv.setFloat32(off, ev.origin[2], true); off += 4;
  }

  // Smoke clouds: 25 bytes each (0 bytes when smCount === 0!)
  for (let i = 0; i < smCount; i++) {
    const c = smokeClouds[i];
    dv.setUint32(off, c.id >>> 0, true); off += 4;
    const tc = (COLOR_TO_IDX[c.color] & 0x03) | (((c.team - 1) & 0x03) << 2);
    dv.setUint8(off++, tc);
    dv.setFloat32(off, c.origin[0], true); off += 4;
    dv.setFloat32(off, c.origin[1], true); off += 4;
    dv.setFloat32(off, c.origin[2], true); off += 4;
    dv.setUint16(off, Math.min(65535, Math.max(0, Math.round(c.radius * 10))), true); off += 2;
    dv.setUint16(off, Math.min(65535, Math.max(0, Math.round(c.maxRadius * 10))), true); off += 2;
    dv.setUint16(off, Math.min(65535, Math.max(0, Math.round(c.remainingMs))), true); off += 2;
    dv.setUint16(off, Math.min(65535, Math.max(0, Math.round(c.totalMs))), true); off += 2;
  }

  // Plats: 43 bytes each (0 bytes when plCount === 0!)
  for (let i = 0; i < plCount; i++) {
    const pl = plats[i];
    dv.setUint16(off, pl.modelIndex & 0xffff, true); off += 2;
    dv.setUint8(off++, PLAT_STATE_TO_IDX[pl.state] ?? 0);
    dv.setFloat32(off, pl.zOffset, true); off += 4;
    dv.setFloat32(off, pl.origin[0], true); off += 4;
    dv.setFloat32(off, pl.origin[1], true); off += 4;
    dv.setFloat32(off, pl.origin[2], true); off += 4;
    dv.setFloat32(off, pl.mins[0], true); off += 4;
    dv.setFloat32(off, pl.mins[1], true); off += 4;
    dv.setFloat32(off, pl.mins[2], true); off += 4;
    dv.setFloat32(off, pl.maxs[0], true); off += 4;
    dv.setFloat32(off, pl.maxs[1], true); off += 4;
    dv.setFloat32(off, pl.maxs[2], true); off += 4;
  }

  // Shot events: 22 bytes each (0 bytes when shCount === 0!)
  for (let i = 0; i < shCount; i++) {
    const sh = shotEvents[i];
    dv.setUint32(off, sh.id >>> 0, true); off += 4;
    dv.setUint16(off, playerIdToSlot.get(sh.shooterId) ?? 0, true); off += 2;
    dv.setUint8(off++, MARKER_TO_IDX[sh.marker] ?? 6);
    dv.setFloat32(off, sh.origin[0], true); off += 4;
    dv.setFloat32(off, sh.origin[1], true); off += 4;
    dv.setFloat32(off, sh.origin[2], true); off += 4;
    dv.setInt8(off++, clampI8(sh.dir[0] * 127));
    dv.setInt8(off++, clampI8(sh.dir[1] * 127));
    dv.setInt8(off++, clampI8(sh.dir[2] * 127));
  }

  // Optional Wave 2 dynamic tails (0 bytes when all 4 arrays are empty!)
  if (hasTailExt) {
    dv.setUint8(off++, dCount);
    dv.setUint8(off++, doorCount);
    dv.setUint8(off++, brkCount);
    dv.setUint8(off++, shatCount);

    // Dropped items: 29 bytes each
    for (let i = 0; i < dCount; i++) {
      const it = droppedItems[i];
      const kindIdx = DROPPED_KIND_TO_IDX[it.kind] ?? 0;
      const teamField = it.team !== undefined ? (it.team & 0x07) : 7;
      let kf = (kindIdx & 0x07) | (teamField << 4);
      if (it.grounded) kf |= 0x08;
      let cf = 0;
      if (it.color) {
        cf = 1 | ((COLOR_TO_IDX[it.color] & 0x03) << 1);
      }
      const sub = encodeDroppedSubtype(it.kind, it.subtype, flags);
      dv.setUint32(off, it.id >>> 0, true); off += 4;
      dv.setUint8(off++, kf);
      dv.setUint8(off++, cf);
      dv.setUint8(off++, sub);
      dv.setFloat32(off, it.origin[0], true); off += 4;
      dv.setFloat32(off, it.origin[1], true); off += 4;
      dv.setFloat32(off, it.origin[2], true); off += 4;
      dv.setInt16(off, clampI16(it.velocity[0] * 4), true); off += 2;
      dv.setInt16(off, clampI16(it.velocity[1] * 4), true); off += 2;
      dv.setInt16(off, clampI16(it.velocity[2] * 4), true); off += 2;
      let yaw = it.yaw % (Math.PI * 2);
      if (yaw > Math.PI) yaw -= Math.PI * 2;
      else if (yaw < -Math.PI) yaw += Math.PI * 2;
      dv.setInt16(off, clampI16(yaw * 10000), true); off += 2;
      dv.setUint16(off, Math.min(65535, Math.max(0, Math.round(it.ttlMs ?? 0))), true); off += 2;
    }

    // Sliding doors: 39 bytes each
    for (let i = 0; i < doorCount; i++) {
      const d = doors[i];
      dv.setUint16(off, d.modelIndex & 0xffff, true); off += 2;
      dv.setUint8(off++, DOOR_STATE_TO_IDX[d.state] ?? 0);
      dv.setFloat32(off, d.originOffset[0], true); off += 4;
      dv.setFloat32(off, d.originOffset[1], true); off += 4;
      dv.setFloat32(off, d.originOffset[2], true); off += 4;
      dv.setFloat32(off, d.mins[0], true); off += 4;
      dv.setFloat32(off, d.mins[1], true); off += 4;
      dv.setFloat32(off, d.mins[2], true); off += 4;
      dv.setFloat32(off, d.maxs[0], true); off += 4;
      dv.setFloat32(off, d.maxs[1], true); off += 4;
      dv.setFloat32(off, d.maxs[2], true); off += 4;
    }

    // Breakables: 29 bytes each
    for (let i = 0; i < brkCount; i++) {
      const br = breakables[i];
      const matIdx = BREAKABLE_MATERIAL_TO_IDX[br.material] ?? 5;
      const bf = (br.broken ? 1 : 0) | ((matIdx & 0x07) << 1);
      dv.setUint16(off, br.modelIndex & 0xffff, true); off += 2;
      dv.setUint8(off++, bf);
      dv.setUint8(off++, Math.min(255, Math.max(0, Math.round(br.health))));
      dv.setUint8(off++, Math.min(255, Math.max(1, Math.round(br.maxHealth))));
      dv.setFloat32(off, br.mins[0], true); off += 4;
      dv.setFloat32(off, br.mins[1], true); off += 4;
      dv.setFloat32(off, br.mins[2], true); off += 4;
      dv.setFloat32(off, br.maxs[0], true); off += 4;
      dv.setFloat32(off, br.maxs[1], true); off += 4;
      dv.setFloat32(off, br.maxs[2], true); off += 4;
    }

    // Shatter events: 46 bytes each
    for (let i = 0; i < shatCount; i++) {
      const ev = shatterEvents[i];
      let brkIdx = 0xff;
      for (let bi = 0; bi < brkCount; bi++) {
        if (breakables[bi].id === ev.breakableId) {
          brkIdx = bi;
          break;
        }
      }
      const matIdx = BREAKABLE_MATERIAL_TO_IDX[ev.material] ?? 5;
      const shooterSlot = ev.shooterId ? (playerIdToSlot.get(ev.shooterId) ?? 0) : 0;
      let sf = matIdx & 0x07;
      if (ev.color) sf |= 0x08 | ((COLOR_TO_IDX[ev.color] & 0x03) << 4);
      if (shooterSlot > 0) sf |= 0x40;
      dv.setUint32(off, ev.id >>> 0, true); off += 4;
      dv.setUint16(off, ev.modelIndex & 0xffff, true); off += 2;
      dv.setUint8(off++, brkIdx);
      dv.setUint8(off++, sf);
      dv.setUint16(off, shooterSlot, true); off += 2;
      dv.setFloat32(off, ev.origin[0], true); off += 4;
      dv.setFloat32(off, ev.origin[1], true); off += 4;
      dv.setFloat32(off, ev.origin[2], true); off += 4;
      dv.setFloat32(off, ev.mins[0], true); off += 4;
      dv.setFloat32(off, ev.mins[1], true); off += 4;
      dv.setFloat32(off, ev.mins[2], true); off += 4;
      dv.setFloat32(off, ev.maxs[0], true); off += 4;
      dv.setFloat32(off, ev.maxs[1], true); off += 4;
      dv.setFloat32(off, ev.maxs[2], true); off += 4;
    }
  }

  // Optional Wave 6 classic DP2 modeState tail (0 bytes for CTF/Elim/Duel/Instagib!)
  if (hasModeState) {
    dv.setUint8(off++, modeKindIdx);
    dv.setUint16(off, Math.min(65535, Math.max(0, Math.round(modeState.scoreLimit))), true); off += 2;
    if (modeKindIdx === 0) {
      // koth: 20B total
      const ho = modeState.hillOrigin;
      dv.setFloat32(off, ho ? ho[0] : 0, true); off += 4;
      dv.setFloat32(off, ho ? ho[1] : 0, true); off += 4;
      dv.setFloat32(off, ho ? ho[2] : 0, true); off += 4;
      dv.setUint16(off, Math.min(65535, Math.max(0, Math.round(modeState.hillRadius ?? 144))), true); off += 2;
      const owner = (modeState.hillOwnerTeam ?? 0) & 0x07;
      const cap = (modeState.hillCapturingTeam ?? 0) & 0x07;
      const contested = modeState.hillContested ? 0x40 : 0;
      dv.setUint8(off++, owner | (cap << 3) | contested);
      const prog = Math.min(1, Math.max(0, modeState.hillCaptureProgress ?? 0));
      dv.setUint16(off, Math.round(prog * 10000), true); off += 2;
    } else if (modeKindIdx === 2) {
      // siege: 24B total
      const atk = (modeState.attackerTeam ?? 1) & 0x07;
      const def = (modeState.defenderTeam ?? 2) & 0x07;
      dv.setUint8(off++, atk | (def << 3));
      dv.setUint32(off, Math.max(0, Math.round(modeState.siegeTimeRemainingMs ?? 0)) >>> 0, true); off += 4;
      const so = modeState.siegeObjectiveOrigin;
      dv.setFloat32(off, so ? so[0] : 0, true); off += 4;
      dv.setFloat32(off, so ? so[1] : 0, true); off += 4;
      dv.setFloat32(off, so ? so[2] : 0, true); off += 4;
      dv.setUint16(off, Math.min(65535, Math.max(0, Math.round(modeState.siegeObjectiveRadius ?? 128))), true); off += 2;
      const breach = Math.min(1, Math.max(0, modeState.siegeBreachProgress ?? 0));
      dv.setUint16(off, Math.round(breach * 10000), true); off += 2;
    } else if (modeKindIdx === 3) {
      // pong: 50B total
      const po = modeState.pongOrigin;
      dv.setFloat32(off, po ? po[0] : 0, true); off += 4;
      dv.setFloat32(off, po ? po[1] : 0, true); off += 4;
      dv.setFloat32(off, po ? po[2] : 0, true); off += 4;
      const pv = modeState.pongVelocity;
      dv.setInt16(off, clampI16((pv ? pv[0] : 0) * 4), true); off += 2;
      dv.setInt16(off, clampI16((pv ? pv[1] : 0) * 4), true); off += 2;
      dv.setInt16(off, clampI16((pv ? pv[2] : 0) * 4), true); off += 2;
      dv.setUint16(off, Math.min(65535, Math.max(0, Math.round(modeState.pongRadius ?? 32))), true); off += 2;
      dv.setUint8(off++, (modeState.pongLastTouchTeam ?? 0) & 0x07);
      const g1 = modeState.pongGoalTeam1;
      dv.setFloat32(off, g1 ? g1[0] : 0, true); off += 4;
      dv.setFloat32(off, g1 ? g1[1] : 0, true); off += 4;
      dv.setFloat32(off, g1 ? g1[2] : 0, true); off += 4;
      const g2 = modeState.pongGoalTeam2;
      dv.setFloat32(off, g2 ? g2[0] : 0, true); off += 4;
      dv.setFloat32(off, g2 ? g2[1] : 0, true); off += 4;
      dv.setFloat32(off, g2 ? g2[2] : 0, true); off += 4;
      dv.setUint16(off, Math.min(65535, Math.max(0, Math.round(modeState.pongGoalRadius ?? 112))), true); off += 2;
    }
  }

  return copySlice ? u8.slice(0, off) : u8.subarray(0, off);
}

/**
 * Decodes a binary 64Hz snapshot into a reusable WorldSnapshot structure (zero GC churn when pooled).
 */
export function decodeBinarySnapshot(
  bytes: Uint8Array,
  ctx: BinaryDecodeContext,
  base: WorldSnapshot,
): WorldSnapshot {
  const byteLen = bytes.byteLength;
  if (byteLen < 1) return base;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, byteLen);
  const op = dv.getUint8(0);
  if (op !== OP_BINARY_SNAPSHOT) {
    throw new Error(`Unexpected binary opcode 0x${op.toString(16)}`);
  }
  if (byteLen < 40) return base;

  const roundFlags = dv.getUint8(1);
  const is4Team = (roundFlags & 4) !== 0;
  const hasTailExt = (roundFlags & 8) !== 0;
  const hasModeState = (roundFlags & ROUND_FLAG_MODE_STATE) !== 0;

  // Atomic bounds validation BEFORE mutating `base` so truncated/corrupt wire frames never throw RangeError
  const pCount = dv.getUint8(32);
  const bCount = dv.getUint8(33);
  const fCount = dv.getUint8(34);
  const sCount = dv.getUint8(35);
  const gCount = dv.getUint8(36);
  const smCount = dv.getUint8(37);
  const plCount = dv.getUint8(38);
  const shCount = dv.getUint8(39);

  const splatStartOff = 40 + pCount * 41 + bCount * 26 + fCount * 16;
  if (byteLen < splatStartOff + sCount * 25) {
    return base;
  }
  let scanOff = splatStartOff;
  for (let i = 0; i < sCount; i++) {
    if (scanOff + 25 > byteLen) {
      return base;
    }
    const cf = dv.getUint8(scanOff + 4);
    const splatSize = (cf & 0x80) !== 0 ? 29 : 25;
    if (scanOff + splatSize > byteLen) {
      return base;
    }
    scanOff += splatSize;
  }

  const expectedBaseLen =
    scanOff +
    gCount * 17 +
    smCount * 25 +
    plCount * 43 +
    shCount * 22;
  if (byteLen < expectedBaseLen) {
    return base;
  }

  let dCount = 0;
  let doorCount = 0;
  let brkCount = 0;
  let shatCount = 0;
  let modeStateStartOff = expectedBaseLen;
  if (hasTailExt) {
    if (expectedBaseLen + 4 > byteLen) {
      return base;
    }
    dCount = dv.getUint8(expectedBaseLen);
    doorCount = dv.getUint8(expectedBaseLen + 1);
    brkCount = dv.getUint8(expectedBaseLen + 2);
    shatCount = dv.getUint8(expectedBaseLen + 3);
    const expectedTailLen = 4 + dCount * 29 + doorCount * 39 + brkCount * 29 + shatCount * 46;
    if (expectedBaseLen + expectedTailLen > byteLen) {
      return base;
    }
    modeStateStartOff = expectedBaseLen + expectedTailLen;
  }

  if (hasModeState) {
    if (modeStateStartOff + 3 > byteLen) {
      return base;
    }
    const modeKindIdx = dv.getUint8(modeStateStartOff);
    const neededModeBytes = getModeStateByteLength(modeKindIdx);
    if (neededModeBytes < 0 || modeStateStartOff + neededModeBytes > byteLen) {
      return base;
    }
  }

  let off = 2;
  base.tick = dv.getUint32(off, true); off += 4;
  base.serverTimeMs = dv.getUint32(off, true); off += 4;
  base.roundNumber = dv.getUint16(off, true); off += 2;
  base.roundState = (roundFlags & 1) !== 0 ? 'intermission' : 'active';
  base.matchOver = (roundFlags & 2) !== 0 || Boolean(ctx.matchOver);
  base.activeTeamCount = is4Team ? 4 : (ctx.activeTeamCount ?? 2);
  base.roundTimerMs = dv.getUint16(off, true); off += 2;
  base.roundCountdownMs = dv.getUint16(off, true); off += 2;
  base.matchTimeRemainingMs = dv.getUint32(off, true); off += 4;

  const s1 = dv.getUint16(off, true); off += 2;
  const s2 = dv.getUint16(off, true); off += 2;
  const s3 = dv.getUint16(off, true); off += 2;
  const s4 = dv.getUint16(off, true); off += 2;
  base.scores[1] = s1;
  base.scores[2] = s2;
  if (is4Team) {
    base.scores[3] = s3;
    base.scores[4] = s4;
  } else {
    delete base.scores[3];
    delete base.scores[4];
  }

  const a1 = dv.getUint8(off++);
  const a2 = dv.getUint8(off++);
  const a3 = dv.getUint8(off++);
  const a4 = dv.getUint8(off++);
  if (!base.aliveCounts) {
    base.aliveCounts = is4Team ? { 1: a1, 2: a2, 3: a3, 4: a4 } : { 1: a1, 2: a2 };
  } else {
    const ac: TeamAliveMap = base.aliveCounts;
    ac[1] = a1;
    ac[2] = a2;
    if (is4Team) {
      ac[3] = a3;
      ac[4] = a4;
    } else {
      delete ac[3];
      delete ac[4];
    }
  }

  // Advance past counts already read at bytes 32..39
  off = 40;

  base.roomId = ctx.roomId;
  base.mapName = ctx.mapName;
  base.mapTitle = ctx.mapTitle;
  base.mode = ctx.mode;
  base.teamColors[1] = ctx.teamColors[1] ?? DEFAULT_TEAM_COLORS[1];
  base.teamColors[2] = ctx.teamColors[2] ?? DEFAULT_TEAM_COLORS[2];
  if (is4Team || ctx.teamColors[3] !== undefined || ctx.teamColors[4] !== undefined) {
    base.teamColors[3] = ctx.teamColors[3] ?? DEFAULT_TEAM_COLORS[3];
    base.teamColors[4] = ctx.teamColors[4] ?? DEFAULT_TEAM_COLORS[4];
  } else {
    delete base.teamColors[3];
    delete base.teamColors[4];
  }
  if (ctx.pickupMask) {
    base.pickupMask = ctx.pickupMask;
  }
  if (ctx.settings) {
    base.settings = ctx.settings;
  }
  if (ctx.voteState !== undefined) {
    base.voteState = ctx.voteState;
  }
  if (ctx.mvpId !== undefined) {
    base.mvpId = ctx.mvpId;
  }
  if (ctx.scrim !== undefined) {
    base.scrim = ctx.scrim;
  } else if (base.scrim !== undefined) {
    delete base.scrim;
  }

  // Reuse player array entries to eliminate per-frame GC
  while (base.players.length < pCount) {
    base.players.push({
      id: '',
      name: '',
      isBot: false,
      team: 1,
      alive: true,
      isSpectator: false,
      origin: [0, 0, 0],
      velocity: [0, 0, 0],
      yaw: 0,
      pitch: 0,
      ducked: false,
      onGround: false,
      jumpHeld: false,
      rampSliding: false,
      crouchSliding: false,
      marker: 'autococker',
      barrel: 'chrome',
      ammo: 200,
      hopperMax: 200,
      co2Percent: 100,
      co2Size: '12oz',
      co2Spares: { g12: 0, oz7: 0, oz12: 0, oz20: 0 },
      noAir: false,
      co2SwappingMs: 0,
      eliminatedPose: 'none',
      grenades: 2,
      smokeGrenades: 1,
      spectateMode: 'none',
      spectateTargetId: null,
      kills: 0,
      deaths: 0,
      captures: 0,
      returns: 0,
      assists: 0,
      streak: 0,
      bestStreak: 0,
      pingMs: 0,
      lastAckSeq: 0,
      carryingFlagId: null,
      respawnMs: 0,
    });
  }
  base.players.length = pCount;

  for (let i = 0; i < pCount; i++) {
    const p = base.players[i];
    const slot = dv.getUint16(off, true); off += 2;
    const pFlags = dv.getUint16(off, true); off += 2;
    const pExt = dv.getUint8(off++);
    const mb = dv.getUint8(off++);
    const meta = ctx.slotToPlayer.get(slot);

    p.id = meta ? meta.id : `slot_${slot}`;
    p.name = meta ? meta.name : `Player#${slot}`;
    p.isBot = (pFlags & PLAYER_FLAG_BOT) !== 0;
    const teamBits = ((pFlags & PLAYER_FLAG_TEAM2) !== 0 ? 1 : 0) | ((pFlags & PLAYER_FLAG_TEAM_HI) !== 0 ? 2 : 0);
    p.team = (teamBits + 1) as TeamId;
    p.alive = (pFlags & PLAYER_FLAG_ALIVE) !== 0;
    p.isSpectator = (pExt & PLAYER_EXT_SPECTATOR) !== 0;
    p.noAir = (pExt & PLAYER_EXT_NO_AIR) !== 0;
    p.co2Size = CO2_SIZE_LIST[(pExt >> PLAYER_EXT_CO2_SIZE_SHIFT) & 0x03] ?? '12oz';
    p.eliminatedPose = ELIM_POSE_LIST[(pExt >> PLAYER_EXT_POSE_SHIFT) & 0x03] ?? 'none';
    p.ducked = (pFlags & PLAYER_FLAG_DUCKED) !== 0;
    p.grenades = (pFlags >> 5) & 0x03;
    p.onGround = (pFlags & PLAYER_FLAG_ON_GROUND) !== 0;
    p.jumpHeld = (pFlags & PLAYER_FLAG_JUMP_HELD) !== 0;
    p.rampSliding = (pFlags & PLAYER_FLAG_RAMP_SLIDING) !== 0;
    p.crouchSliding = (pFlags & PLAYER_FLAG_CROUCH_SLIDING) !== 0;
    p.spectateMode = SPECTATE_MODE_LIST[(pFlags >> PLAYER_FLAG_SPECTATE_SHIFT) & 0x03] ?? 'none';
    p.smokeGrenades = (pFlags >> PLAYER_FLAG_SMOKE_SHIFT) & 0x03;
    p.marker = MARKER_LIST[(mb >> 4) & 0x0f] ?? 'autococker';
    p.barrel = BARREL_LIST[mb & 0x0f] ?? 'chrome';

    p.origin[0] = dv.getFloat32(off, true); off += 4;
    p.origin[1] = dv.getFloat32(off, true); off += 4;
    p.origin[2] = dv.getFloat32(off, true); off += 4;

    p.velocity[0] = dv.getInt16(off, true) * 0.25; off += 2;
    p.velocity[1] = dv.getInt16(off, true) * 0.25; off += 2;
    p.velocity[2] = dv.getInt16(off, true) * 0.25; off += 2;

    p.yaw = dv.getInt16(off, true) * 0.0001; off += 2;
    p.pitch = dv.getInt16(off, true) * 0.0001; off += 2;

    p.ammo = dv.getUint16(off, true); off += 2;
    p.co2Percent = dv.getUint8(off++);
    const respawn = ((pExt >>> RESPAWN_PAGE_SHIFT) << 8) | dv.getUint8(off++);
    p.respawnMs = respawn < 256 ? respawn * 50 : (respawn - 256) * 100;
    p.co2SwappingMs = dv.getUint8(off++) * 50;
    const sp0 = dv.getUint8(off++);
    const sp1 = dv.getUint8(off++);
    if (!p.co2Spares) {
      p.co2Spares = {
        g12: sp0 & 0x0f,
        oz7: (sp0 >> 4) & 0x0f,
        oz12: sp1 & 0x0f,
        oz20: (sp1 >> 4) & 0x0f,
      };
    } else {
      p.co2Spares.g12 = sp0 & 0x0f;
      p.co2Spares.oz7 = (sp0 >> 4) & 0x0f;
      p.co2Spares.oz12 = sp1 & 0x0f;
      p.co2Spares.oz20 = (sp1 >> 4) & 0x0f;
    }

    p.lastAckSeq = dv.getUint32(off, true); off += 4;
    const specSlot = dv.getUint16(off, true); off += 2;
    p.spectateTargetId =
      specSlot === SPECTATE_TARGET_NONE
        ? null
        : (ctx.slotToPlayer.get(specSlot)?.id ?? `slot_${specSlot}`);

    p.hopperMax = meta ? meta.hopperMax : 200;
    p.kills = meta ? meta.kills : 0;
    p.deaths = meta ? meta.deaths : 0;
    p.captures = meta ? meta.captures : 0;
    p.returns = meta?.returns ?? 0;
    p.assists = meta?.assists ?? 0;
    p.streak = meta?.streak ?? 0;
    p.bestStreak = meta?.bestStreak ?? 0;
    p.pingMs = meta ? meta.pingMs : 0;
    p.carryingFlagId = (pFlags & PLAYER_FLAG_CARRYING_FLAG) !== 0 ? 'carried' : null;
  }

  // Projectiles
  while (base.projectiles.length < bCount) {
    base.projectiles.push({
      id: 0,
      ownerId: '',
      team: 1,
      color: 'blue',
      origin: [0, 0, 0],
      velocity: [0, 0, 0],
      kind: 'ball',
    });
  }
  base.projectiles.length = bCount;

  for (let i = 0; i < bCount; i++) {
    const b = base.projectiles[i];
    b.id = dv.getUint32(off, true); off += 4;
    const ownerSlot = dv.getUint16(off, true); off += 2;
    const ownerMeta = ctx.slotToPlayer.get(ownerSlot);
    b.ownerId = ownerMeta ? ownerMeta.id : `slot_${ownerSlot}`;
    const tc = dv.getUint8(off++);
    const fuseByte = dv.getUint8(off++);
    const kindIdx = (tc >> 4) & 0x03;
    b.color = COLOR_LIST[tc & 0x03] ?? 'blue';
    b.team = (((tc >> 2) & 0x03) + 1) as TeamId;
    b.kind = PROJECTILE_KIND_LIST[kindIdx] ?? 'ball';
    b.fuseMs = kindIdx !== 0 ? fuseByte * 10 : undefined;
    b.origin[0] = dv.getFloat32(off, true); off += 4;
    b.origin[1] = dv.getFloat32(off, true); off += 4;
    b.origin[2] = dv.getFloat32(off, true); off += 4;
    b.velocity[0] = dv.getInt16(off, true) * 0.5; off += 2;
    b.velocity[1] = dv.getInt16(off, true) * 0.5; off += 2;
    b.velocity[2] = dv.getInt16(off, true) * 0.5; off += 2;
  }

  // Flags
  while (base.flags.length < fCount) {
    base.flags.push({ id: '', team: 0, origin: [0, 0, 0], state: 'home', carrierId: null });
  }
  base.flags.length = fCount;

  for (let i = 0; i < fCount; i++) {
    const f = base.flags[i];
    const idx = dv.getUint8(off++);
    const ts = dv.getUint8(off++);
    const carrierSlot = dv.getUint16(off, true); off += 2;
    f.id = ctx.flagIds[idx] ?? `flag_${idx}`;
    const rawTeam = (ts >> 2) & 0x07;
    f.team = (rawTeam <= 4 ? rawTeam : 0) as 0 | TeamId;
    f.state = FLAG_STATE_LIST[ts & 0x03] ?? 'home';
    f.carrierId = carrierSlot > 0 ? (ctx.slotToPlayer.get(carrierSlot)?.id ?? `slot_${carrierSlot}`) : null;
    f.origin[0] = dv.getFloat32(off, true); off += 4;
    f.origin[1] = dv.getFloat32(off, true); off += 4;
    f.origin[2] = dv.getFloat32(off, true); off += 4;

    if (f.carrierId) {
      for (let pi = 0; pi < pCount; pi++) {
        if (base.players[pi].id === f.carrierId) {
          base.players[pi].carryingFlagId = f.id;
          break;
        }
      }
    }
  }

  // Splats
  base.splats.length = 0;
  for (let i = 0; i < sCount; i++) {
    const id = dv.getUint32(off, true); off += 4;
    const cf = dv.getUint8(off++);
    const radius = dv.getUint8(off++) * 0.25;
    const hitSlot = dv.getUint16(off, true); off += 2;
    const ox = dv.getFloat32(off, true); off += 4;
    const oy = dv.getFloat32(off, true); off += 4;
    const oz = dv.getFloat32(off, true); off += 4;
    const nx = dv.getInt8(off++) / 127;
    const ny = dv.getInt8(off++) / 127;
    const nz = dv.getInt8(off++) / 127;
    const shooterSlot = dv.getUint8(off++);
    const surfIdx = dv.getUint8(off++);
    let hitZone: HitZone | undefined;
    let hitLocalOffset: [number, number, number] | undefined;
    if ((cf & 0x80) !== 0) {
      const hzIdx = dv.getUint8(off++);
      hitZone = HIT_ZONE_LIST[hzIdx] ?? 'torso';
      const lf = dv.getInt8(off++) * 0.5;
      const lr = dv.getInt8(off++) * 0.5;
      const lu = dv.getInt8(off++) * 0.5;
      hitLocalOffset = [lf, lr, lu];
    }
    base.splats.push({
      id,
      color: COLOR_LIST[cf & 0x0f] ?? 'blue',
      radius,
      origin: [ox, oy, oz],
      normal: [nx, ny, nz],
      hitPlayerId: (cf & 0x10) !== 0 && hitSlot > 0 ? (ctx.slotToPlayer.get(hitSlot)?.id ?? `slot_${hitSlot}`) : undefined,
      shooterId: (cf & 0x40) !== 0 && shooterSlot > 0 ? (ctx.slotToPlayer.get(shooterSlot)?.id ?? `slot_${shooterSlot}`) : undefined,
      grenadeBurst: (cf & 0x20) !== 0 ? true : undefined,
      surface: surfIdx !== 0xff ? (SPLAT_SURFACE_LIST[surfIdx] ?? 'default') : undefined,
      ...(hitZone !== undefined ? { hitZone, hitLocalOffset } : {}),
    });
  }

  // Grenade events
  if (!base.grenadeEvents) {
    base.grenadeEvents = [];
  } else {
    base.grenadeEvents.length = 0;
  }
  for (let i = 0; i < gCount; i++) {
    const id = dv.getUint32(off, true); off += 4;
    const gf = dv.getUint8(off++);
    const ox = dv.getFloat32(off, true); off += 4;
    const oy = dv.getFloat32(off, true); off += 4;
    const oz = dv.getFloat32(off, true); off += 4;
    const ev: GrenadeEvent = {
      id,
      kind: GRENADE_EVENT_KIND_LIST[(gf >> 4) & 0x03] ?? 'bounce',
      color: COLOR_LIST[gf & 0x0f] ?? 'blue',
      origin: [ox, oy, oz],
    };
    base.grenadeEvents.push(ev);
  }

  // Smoke clouds (pooled zero-GC reuse)
  if (!base.smokeClouds) base.smokeClouds = [];
  while (base.smokeClouds.length < smCount) {
    base.smokeClouds.push({
      id: 0,
      origin: [0, 0, 0],
      radius: 0,
      maxRadius: 150,
      remainingMs: 0,
      totalMs: 9000,
      team: 1,
      color: 'blue',
    });
  }
  base.smokeClouds.length = smCount;
  for (let i = 0; i < smCount; i++) {
    const c = base.smokeClouds[i];
    c.id = dv.getUint32(off, true); off += 4;
    const tc = dv.getUint8(off++);
    c.color = COLOR_LIST[tc & 0x03] ?? 'blue';
    c.team = (((tc >> 2) & 0x03) + 1) as TeamId;
    c.origin[0] = dv.getFloat32(off, true); off += 4;
    c.origin[1] = dv.getFloat32(off, true); off += 4;
    c.origin[2] = dv.getFloat32(off, true); off += 4;
    c.radius = dv.getUint16(off, true) * 0.1; off += 2;
    c.maxRadius = dv.getUint16(off, true) * 0.1; off += 2;
    c.remainingMs = dv.getUint16(off, true); off += 2;
    c.totalMs = dv.getUint16(off, true); off += 2;
  }

  // Plats (pooled zero-GC reuse)
  if (!base.plats) base.plats = [];
  while (base.plats.length < plCount) {
    base.plats.push({
      id: '',
      modelIndex: 0,
      origin: [0, 0, 0],
      mins: [0, 0, 0],
      maxs: [0, 0, 0],
      zOffset: 0,
      state: 'bottom',
    });
  }
  base.plats.length = plCount;
  for (let i = 0; i < plCount; i++) {
    const pl = base.plats[i];
    const modelIndex = dv.getUint16(off, true); off += 2;
    const stateIdx = dv.getUint8(off++);
    pl.modelIndex = modelIndex;
    pl.id = ctx.platIds?.[i] ?? `plat_${i}`;
    pl.state = PLAT_STATE_LIST[stateIdx] ?? 'bottom';
    pl.zOffset = dv.getFloat32(off, true); off += 4;
    pl.origin[0] = dv.getFloat32(off, true); off += 4;
    pl.origin[1] = dv.getFloat32(off, true); off += 4;
    pl.origin[2] = dv.getFloat32(off, true); off += 4;
    pl.mins[0] = dv.getFloat32(off, true); off += 4;
    pl.mins[1] = dv.getFloat32(off, true); off += 4;
    pl.mins[2] = dv.getFloat32(off, true); off += 4;
    pl.maxs[0] = dv.getFloat32(off, true); off += 4;
    pl.maxs[1] = dv.getFloat32(off, true); off += 4;
    pl.maxs[2] = dv.getFloat32(off, true); off += 4;
  }

  // Shot events (pooled zero-GC reuse)
  if (!base.shotEvents) base.shotEvents = [];
  while (base.shotEvents.length < shCount) {
    base.shotEvents.push({
      id: 0,
      shooterId: '',
      marker: 'autococker',
      origin: [0, 0, 0],
      dir: [1, 0, 0],
    });
  }
  base.shotEvents.length = shCount;
  for (let i = 0; i < shCount; i++) {
    const sh = base.shotEvents[i];
    sh.id = dv.getUint32(off, true); off += 4;
    const shooterSlot = dv.getUint16(off, true); off += 2;
    const shooterMeta = ctx.slotToPlayer.get(shooterSlot);
    sh.shooterId = shooterMeta ? shooterMeta.id : `slot_${shooterSlot}`;
    sh.marker = MARKER_LIST[dv.getUint8(off++)] ?? 'autococker';
    sh.origin[0] = dv.getFloat32(off, true); off += 4;
    sh.origin[1] = dv.getFloat32(off, true); off += 4;
    sh.origin[2] = dv.getFloat32(off, true); off += 4;
    sh.dir[0] = dv.getInt8(off++) / 127;
    sh.dir[1] = dv.getInt8(off++) / 127;
    sh.dir[2] = dv.getInt8(off++) / 127;
  }

  // Optional Wave 2 dynamic tails (0 bytes when empty!)
  if (!base.droppedItems) base.droppedItems = [];
  if (!base.doors) base.doors = [];
  if (!base.breakables) base.breakables = [];
  if (!base.shatterEvents) base.shatterEvents = [];

  if (!hasTailExt) {
    base.droppedItems.length = 0;
    base.doors.length = 0;
    base.breakables.length = 0;
    base.shatterEvents.length = 0;
  } else {
    // Tail counts already bounds-checked at expectedBaseLen..expectedBaseLen+3
    off += 4;

    // Dropped items (pooled zero-GC reuse)
    while (base.droppedItems.length < dCount) {
      base.droppedItems.push({
        id: 0,
        kind: 'marker',
        subtype: 'autococker',
        origin: [0, 0, 0],
        velocity: [0, 0, 0],
        yaw: 0,
        grounded: false,
        ttlMs: 0,
      });
    }
    base.droppedItems.length = dCount;
    for (let i = 0; i < dCount; i++) {
      const it = base.droppedItems[i];
      it.id = dv.getUint32(off, true); off += 4;
      const kf = dv.getUint8(off++);
      const cf = dv.getUint8(off++);
      const sub = dv.getUint8(off++);
      const kind = DROPPED_KIND_LIST[kf & 0x07] ?? 'marker';
      it.kind = kind;
      it.grounded = (kf & 0x08) !== 0;
      const rawTeam = (kf >> 4) & 0x07;
      it.team = rawTeam <= 4 ? (rawTeam as 0 | TeamId) : undefined;
      it.color = (cf & 1) !== 0 ? (COLOR_LIST[(cf >> 1) & 0x03] ?? 'blue') : undefined;
      it.subtype = decodeDroppedSubtype(kind, sub, ctx.flagIds);
      it.origin[0] = dv.getFloat32(off, true); off += 4;
      it.origin[1] = dv.getFloat32(off, true); off += 4;
      it.origin[2] = dv.getFloat32(off, true); off += 4;
      it.velocity[0] = dv.getInt16(off, true) * 0.25; off += 2;
      it.velocity[1] = dv.getInt16(off, true) * 0.25; off += 2;
      it.velocity[2] = dv.getInt16(off, true) * 0.25; off += 2;
      it.yaw = dv.getInt16(off, true) * 0.0001; off += 2;
      it.ttlMs = dv.getUint16(off, true); off += 2;
    }

    // Doors (pooled zero-GC reuse)
    while (base.doors.length < doorCount) {
      base.doors.push({
        id: '',
        modelIndex: 0,
        originOffset: [0, 0, 0],
        mins: [0, 0, 0],
        maxs: [0, 0, 0],
        state: 'closed',
      });
    }
    base.doors.length = doorCount;
    for (let i = 0; i < doorCount; i++) {
      const d = base.doors[i];
      d.modelIndex = dv.getUint16(off, true); off += 2;
      d.id = ctx.doorIds?.[i] ?? `door_${i}`;
      d.state = DOOR_STATE_LIST[dv.getUint8(off++)] ?? 'closed';
      d.originOffset[0] = dv.getFloat32(off, true); off += 4;
      d.originOffset[1] = dv.getFloat32(off, true); off += 4;
      d.originOffset[2] = dv.getFloat32(off, true); off += 4;
      d.mins[0] = dv.getFloat32(off, true); off += 4;
      d.mins[1] = dv.getFloat32(off, true); off += 4;
      d.mins[2] = dv.getFloat32(off, true); off += 4;
      d.maxs[0] = dv.getFloat32(off, true); off += 4;
      d.maxs[1] = dv.getFloat32(off, true); off += 4;
      d.maxs[2] = dv.getFloat32(off, true); off += 4;
    }

    // Breakables (pooled zero-GC reuse)
    while (base.breakables.length < brkCount) {
      base.breakables.push({
        id: '',
        modelIndex: 0,
        mins: [0, 0, 0],
        maxs: [0, 0, 0],
        broken: false,
        health: 1,
        maxHealth: 1,
        material: 'default',
      });
    }
    base.breakables.length = brkCount;
    for (let i = 0; i < brkCount; i++) {
      const br = base.breakables[i];
      br.modelIndex = dv.getUint16(off, true); off += 2;
      br.id = ctx.breakableIds?.[i] ?? `breakable_${i}`;
      const bf = dv.getUint8(off++);
      br.broken = (bf & 1) !== 0;
      br.material = BREAKABLE_MATERIAL_LIST[(bf >> 1) & 0x07] ?? 'default';
      br.health = dv.getUint8(off++);
      br.maxHealth = dv.getUint8(off++);
      br.mins[0] = dv.getFloat32(off, true); off += 4;
      br.mins[1] = dv.getFloat32(off, true); off += 4;
      br.mins[2] = dv.getFloat32(off, true); off += 4;
      br.maxs[0] = dv.getFloat32(off, true); off += 4;
      br.maxs[1] = dv.getFloat32(off, true); off += 4;
      br.maxs[2] = dv.getFloat32(off, true); off += 4;
    }

    // Shatter events (pooled zero-GC reuse)
    while (base.shatterEvents.length < shatCount) {
      base.shatterEvents.push({
        id: 0,
        breakableId: '',
        modelIndex: 0,
        origin: [0, 0, 0],
        mins: [0, 0, 0],
        maxs: [0, 0, 0],
        material: 'default',
      });
    }
    base.shatterEvents.length = shatCount;
    for (let i = 0; i < shatCount; i++) {
      const ev = base.shatterEvents[i];
      ev.id = dv.getUint32(off, true); off += 4;
      ev.modelIndex = dv.getUint16(off, true); off += 2;
      const brkIdx = dv.getUint8(off++);
      const sf = dv.getUint8(off++);
      const shooterSlot = dv.getUint16(off, true); off += 2;
      ev.breakableId =
        brkIdx !== 0xff && base.breakables[brkIdx]
          ? base.breakables[brkIdx].id
          : (ctx.breakableIds?.[brkIdx] ?? `breakable_${ev.modelIndex}`);
      ev.material = BREAKABLE_MATERIAL_LIST[sf & 0x07] ?? 'default';
      ev.color = (sf & 0x08) !== 0 ? (COLOR_LIST[(sf >> 4) & 0x03] ?? 'blue') : undefined;
      ev.shooterId =
        (sf & 0x40) !== 0 && shooterSlot > 0
          ? (ctx.slotToPlayer.get(shooterSlot)?.id ?? `slot_${shooterSlot}`)
          : undefined;
      ev.origin[0] = dv.getFloat32(off, true); off += 4;
      ev.origin[1] = dv.getFloat32(off, true); off += 4;
      ev.origin[2] = dv.getFloat32(off, true); off += 4;
      ev.mins[0] = dv.getFloat32(off, true); off += 4;
      ev.mins[1] = dv.getFloat32(off, true); off += 4;
      ev.mins[2] = dv.getFloat32(off, true); off += 4;
      ev.maxs[0] = dv.getFloat32(off, true); off += 4;
      ev.maxs[1] = dv.getFloat32(off, true); off += 4;
      ev.maxs[2] = dv.getFloat32(off, true); off += 4;
    }
  }

  // Optional Wave 6 classic DP2 modeState tail (zero-GC pooled reuse)
  if (!hasModeState) {
    base.modeState = undefined;
  } else {
    const modeKindIdx = dv.getUint8(off++);
    const scoreLimit = dv.getUint16(off, true); off += 2;
    const kind = MODE_KIND_LIST[modeKindIdx] ?? 'tdm';
    if (modeKindIdx === 0) {
      let ms: ModeRuntimeState;
      if (base.modeState && base.modeState.kind === 'koth' && base.modeState.hillOrigin) {
        ms = base.modeState;
      } else {
        ms = {
          kind: 'koth',
          scoreLimit,
          hillOrigin: [0, 0, 0],
          hillRadius: 144,
          hillOwnerTeam: 0,
          hillCapturingTeam: 0,
          hillCaptureProgress: 0,
          hillContested: false,
        };
        base.modeState = ms;
      }
      ms.scoreLimit = scoreLimit;
      const ho = ms.hillOrigin!;
      ho[0] = dv.getFloat32(off, true); off += 4;
      ho[1] = dv.getFloat32(off, true); off += 4;
      ho[2] = dv.getFloat32(off, true); off += 4;
      ms.hillRadius = dv.getUint16(off, true); off += 2;
      const flags = dv.getUint8(off++);
      const rawOwner = flags & 0x07;
      const rawCap = (flags >> 3) & 0x07;
      ms.hillOwnerTeam = (rawOwner <= 4 ? rawOwner : 0) as TeamId | 0;
      ms.hillCapturingTeam = (rawCap <= 4 ? rawCap : 0) as TeamId | 0;
      ms.hillContested = (flags & 0x40) !== 0;
      ms.hillCaptureProgress = dv.getUint16(off, true) / 10000; off += 2;
    } else if (modeKindIdx === 1) {
      if (base.modeState && base.modeState.kind === 'tdm') {
        base.modeState.scoreLimit = scoreLimit;
      } else {
        base.modeState = { kind: 'tdm', scoreLimit };
      }
    } else if (modeKindIdx === 2) {
      let ms: ModeRuntimeState;
      if (base.modeState && base.modeState.kind === 'siege' && base.modeState.siegeObjectiveOrigin) {
        ms = base.modeState;
      } else {
        ms = {
          kind: 'siege',
          scoreLimit,
          attackerTeam: 1,
          defenderTeam: 2,
          siegeTimeRemainingMs: 90_000,
          siegeObjectiveOrigin: [0, 0, 0],
          siegeObjectiveRadius: 128,
          siegeBreachProgress: 0,
        };
        base.modeState = ms;
      }
      ms.scoreLimit = scoreLimit;
      const teams = dv.getUint8(off++);
      const rawAtk = teams & 0x07;
      const rawDef = (teams >> 3) & 0x07;
      ms.attackerTeam = (rawAtk >= 1 && rawAtk <= 4 ? rawAtk : 1) as TeamId;
      ms.defenderTeam = (rawDef >= 1 && rawDef <= 4 ? rawDef : 2) as TeamId;
      ms.siegeTimeRemainingMs = dv.getUint32(off, true); off += 4;
      const so = ms.siegeObjectiveOrigin!;
      so[0] = dv.getFloat32(off, true); off += 4;
      so[1] = dv.getFloat32(off, true); off += 4;
      so[2] = dv.getFloat32(off, true); off += 4;
      ms.siegeObjectiveRadius = dv.getUint16(off, true); off += 2;
      ms.siegeBreachProgress = dv.getUint16(off, true) / 10000; off += 2;
    } else if (modeKindIdx === 3) {
      let ms: ModeRuntimeState;
      if (
        base.modeState &&
        base.modeState.kind === 'pong' &&
        base.modeState.pongOrigin &&
        base.modeState.pongVelocity &&
        base.modeState.pongGoalTeam1 &&
        base.modeState.pongGoalTeam2
      ) {
        ms = base.modeState;
      } else {
        ms = {
          kind: 'pong',
          scoreLimit,
          pongOrigin: [0, 0, 0],
          pongVelocity: [0, 0, 0],
          pongRadius: 32,
          pongLastTouchTeam: 0,
          pongGoalTeam1: [0, 0, 0],
          pongGoalTeam2: [0, 0, 0],
          pongGoalRadius: 112,
        };
        base.modeState = ms;
      }
      ms.scoreLimit = scoreLimit;
      const po = ms.pongOrigin!;
      po[0] = dv.getFloat32(off, true); off += 4;
      po[1] = dv.getFloat32(off, true); off += 4;
      po[2] = dv.getFloat32(off, true); off += 4;
      const pv = ms.pongVelocity!;
      pv[0] = dv.getInt16(off, true) * 0.25; off += 2;
      pv[1] = dv.getInt16(off, true) * 0.25; off += 2;
      pv[2] = dv.getInt16(off, true) * 0.25; off += 2;
      ms.pongRadius = dv.getUint16(off, true); off += 2;
      const rawTouch = dv.getUint8(off++) & 0x07;
      ms.pongLastTouchTeam = (rawTouch <= 4 ? rawTouch : 0) as TeamId | 0;
      const g1 = ms.pongGoalTeam1!;
      g1[0] = dv.getFloat32(off, true); off += 4;
      g1[1] = dv.getFloat32(off, true); off += 4;
      g1[2] = dv.getFloat32(off, true); off += 4;
      const g2 = ms.pongGoalTeam2!;
      g2[0] = dv.getFloat32(off, true); off += 4;
      g2[1] = dv.getFloat32(off, true); off += 4;
      g2[2] = dv.getFloat32(off, true); off += 4;
      ms.pongGoalRadius = dv.getUint16(off, true); off += 2;
    } else {
      base.modeState = { kind, scoreLimit };
    }
  }

  return base;
}

/**
 * Encodes binary ping (11 bytes: op + float64 clientTimeMs + uint16 lastMeasuredRttMs).
 * Note: Server replies with OP_BINARY_PONG for client-side display RTT, but NEVER trusts
 * client-reported RTT for authoritative SimPlayer.pingMs (uses OP_SERVER_PING/OP_CLIENT_PONG instead).
 */
export function encodeBinaryPing(clientTimeMs: number, reportedRttMs?: number): Uint8Array {
  const buf = new ArrayBuffer(11);
  const dv = new DataView(buf);
  dv.setUint8(0, OP_BINARY_PING);
  dv.setFloat64(1, clientTimeMs, true);
  const rttField =
    reportedRttMs !== undefined && Number.isFinite(reportedRttMs) && reportedRttMs >= 0
      ? Math.min(65534, Math.round(reportedRttMs))
      : BINARY_PING_RTT_UNSET;
  dv.setUint16(9, rttField, true);
  return new Uint8Array(buf);
}

export function decodeBinaryPing(bytes: Uint8Array): { clientTimeMs: number; reportedRttMs: number | null } {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const clientTimeMs = dv.getFloat64(1, true);
  let reportedRttMs: number | null = null;
  if (bytes.byteLength >= 11) {
    const raw = dv.getUint16(9, true);
    if (raw !== BINARY_PING_RTT_UNSET) {
      reportedRttMs = raw;
    }
  }
  return { clientTimeMs, reportedRttMs };
}

export function encodeBinaryPong(clientTimeMs: number, serverTimeMs: number): Uint8Array {
  const buf = new ArrayBuffer(17);
  const dv = new DataView(buf);
  dv.setUint8(0, OP_BINARY_PONG);
  dv.setFloat64(1, clientTimeMs, true);
  dv.setFloat64(9, serverTimeMs, true);
  return new Uint8Array(buf);
}

/**
 * Server-initiated authoritative RTT challenge (9 bytes: op + u32 nonce + f32 serverTimeMs).
 */
export function encodeServerPing(nonce: number, serverTimeMs = 0): Uint8Array {
  const buf = new ArrayBuffer(9);
  const dv = new DataView(buf);
  dv.setUint8(0, OP_SERVER_PING);
  dv.setUint32(1, nonce >>> 0, true);
  dv.setFloat32(5, serverTimeMs, true);
  return new Uint8Array(buf);
}

export function decodeServerPing(bytes: Uint8Array): { nonce: number; serverTimeMs: number } {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const nonce = dv.getUint32(1, true);
  const serverTimeMs = bytes.byteLength >= 9 ? dv.getFloat32(5, true) : 0;
  return { nonce, serverTimeMs };
}

/**
 * Client echo response to OP_SERVER_PING (9 bytes: op + u32 nonce + f32 hint).
 */
export function encodeClientPong(nonce: number, clientTimeHint = 0): Uint8Array {
  const buf = new ArrayBuffer(9);
  const dv = new DataView(buf);
  dv.setUint8(0, OP_CLIENT_PONG);
  dv.setUint32(1, nonce >>> 0, true);
  dv.setFloat32(5, clientTimeHint, true);
  return new Uint8Array(buf);
}

export function decodeClientPong(bytes: Uint8Array): { nonce: number; clientTimeHint: number } {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const nonce = dv.getUint32(1, true);
  const clientTimeHint = bytes.byteLength >= 9 ? dv.getFloat32(5, true) : 0;
  return { nonce, clientTimeHint };
}
