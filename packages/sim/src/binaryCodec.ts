import { TeamColor } from '@dp3/bsp';
import { PlatState, SPLAT_SURFACE_LIST, SplatSurface } from './mapDynamics.js';
import { BarrelId, MarkerId } from './markers.js';
import { RoomSettings } from './presets.js';
import {
  FlagSnapshot,
  GameMode,
  GrenadeEvent,
  GrenadeEventKind,
  MapVoteState,
  PlayerInputPacket,
  ProjectileKind,
  SpectateMode,
  WorldSnapshot,
} from './protocol.js';

export const OP_BINARY_SNAPSHOT = 0x01;
export const OP_BINARY_INPUT = 0x02;
export const OP_BINARY_PING = 0x03;
export const OP_BINARY_PONG = 0x04;
export const OP_SERVER_PING = 0x05;
export const OP_CLIENT_PONG = 0x06;

export const INPUT_BIT_JUMP = 1;
export const INPUT_BIT_CROUCH = 2;
export const INPUT_BIT_FIRE = 4;
export const INPUT_BIT_MARKER = 8;
export const INPUT_BIT_THROW_GRENADE = 16;
export const INPUT_BIT_THROW_SMOKE = 32;

export const PLAYER_FLAG_ALIVE = 1 << 0;
export const PLAYER_FLAG_DUCKED = 1 << 1;
export const PLAYER_FLAG_BOT = 1 << 2;
export const PLAYER_FLAG_TEAM2 = 1 << 3;
export const PLAYER_FLAG_CARRYING_FLAG = 1 << 4;
// Bits 5..6 pack grenades count (0..3)
export const PLAYER_FLAG_ON_GROUND = 1 << 7;
export const PLAYER_FLAG_JUMP_HELD = 1 << 8;
export const PLAYER_FLAG_RAMP_SLIDING = 1 << 9;
export const PLAYER_FLAG_CROUCH_SLIDING = 1 << 10;
// Bits 11..12 pack spectateMode (0='none', 1='chase', 2='free')
export const PLAYER_FLAG_SPECTATE_SHIFT = 11;
// Bits 13..14 pack smokeGrenades count (0..3)
export const PLAYER_FLAG_SMOKE_SHIFT = 13;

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
const SPECTATE_MODE_LIST: SpectateMode[] = ['none', 'chase', 'free'];
const PROJECTILE_KIND_LIST: ProjectileKind[] = ['ball', 'grenade', 'smoke'];
const GRENADE_EVENT_KIND_LIST: GrenadeEventKind[] = ['bounce', 'detonate', 'smoke_deploy'];
const PLAT_STATE_LIST: PlatState[] = ['bottom', 'up', 'top', 'down'];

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
const SPECTATE_MODE_TO_IDX: Record<SpectateMode, number> = { none: 0, chase: 1, free: 2 };
const PROJECTILE_KIND_TO_IDX: Record<ProjectileKind, number> = { ball: 0, grenade: 1, smoke: 2 };
const GRENADE_EVENT_KIND_TO_IDX: Record<GrenadeEventKind, number> = {
  bounce: 0,
  detonate: 1,
  smoke_deploy: 2,
};
const PLAT_STATE_TO_IDX: Record<PlatState, number> = { bottom: 0, up: 1, top: 2, down: 3 };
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

export interface RosterSlotMeta {
  slot: number;
  id: string;
  name: string;
  isBot: boolean;
  team: 1 | 2;
  hopperMax: number;
  kills: number;
  deaths: number;
  captures: number;
  pingMs: number;
}

export interface BinaryDecodeContext {
  slotToPlayer: Map<number, RosterSlotMeta>;
  flagIds: string[];
  platIds?: string[];
  roomId: string;
  mapName: string;
  mapTitle: string;
  mode: GameMode;
  teamColors: { 1: TeamColor; 2: TeamColor };
  pickupMask?: number[];
  settings?: RoomSettings;
  matchOver?: boolean;
  voteState?: MapVoteState | null;
}

function clampI16(v: number): number {
  const r = Math.round(v);
  return r < -32768 ? -32768 : r > 32767 ? 32767 : r;
}

function clampI8(v: number): number {
  const r = Math.round(v);
  return r < -127 ? -127 : r > 127 ? 127 : r;
}

// Reusable scratch encode buffer (avoids GC churn on 64Hz server ticks)
const SCRATCH_ENCODE_BUF = new ArrayBuffer(16384);
const SCRATCH_ENCODE_VIEW = new DataView(SCRATCH_ENCODE_BUF);
const SCRATCH_ENCODE_U8 = new Uint8Array(SCRATCH_ENCODE_BUF);

const INPUT_ENCODE_BUF = new ArrayBuffer(20);
const INPUT_ENCODE_VIEW = new DataView(INPUT_ENCODE_BUF);

/**
 * Encodes client input into 20 fixed bytes (~10x smaller than JSON, zero allocations).
 * Byte 17 bitmask: 1=jump, 2=crouch, 4=fire, 8=hasMarker, 16=throwGrenade, 32=throwSmoke.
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
  dv.setUint8(17, bits);
  dv.setUint8(18, input.marker ? (MARKER_TO_IDX[input.marker] ?? 6) : 0);
  const cookStep =
    input.grenadeCookMs !== undefined && Number.isFinite(input.grenadeCookMs) && input.grenadeCookMs > 0
      ? Math.min(255, Math.max(0, Math.round(input.grenadeCookMs / 10)))
      : 0;
  dv.setUint8(19, cookStep);
  return new Uint8Array(INPUT_ENCODE_BUF, 0, 20);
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
  res.throwGrenade = (bits & INPUT_BIT_THROW_GRENADE) !== 0;
  res.throwSmoke = (bits & INPUT_BIT_THROW_SMOKE) !== 0;
  res.grenadeCookMs = cookStep > 0 ? cookStep * 10 : undefined;
  res.marker = hasMarker ? (MARKER_LIST[markerIdx] ?? 'autococker') : undefined;
  return res;
}

/**
 * Encodes a 64Hz hot snapshot into a compact binary packet (~370-500 bytes for 8 players,
 * ~10x-13x smaller than JSON!). Returns a view or copied slice ready for WebSocket/WebTransport send.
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

  const pCount = Math.min(255, players.length);
  const bCount = Math.min(255, projectiles.length);
  const fCount = Math.min(255, flags.length);
  const sCount = Math.min(255, splats.length);
  const gCount = Math.min(255, grenadeEvents.length);
  const smCount = Math.min(255, smokeClouds.length);
  const plCount = Math.min(255, plats.length);
  const shCount = Math.min(255, shotEvents.length);

  const byteLen =
    26 +
    pCount * 39 +
    bCount * 26 +
    fCount * 16 +
    sCount * 25 +
    gCount * 17 +
    smCount * 25 +
    plCount * 43 +
    shCount * 22;
  const dv = byteLen <= SCRATCH_ENCODE_BUF.byteLength ? SCRATCH_ENCODE_VIEW : new DataView(new ArrayBuffer(byteLen));
  const u8 = byteLen <= SCRATCH_ENCODE_BUF.byteLength ? SCRATCH_ENCODE_U8 : new Uint8Array(dv.buffer);

  let off = 0;
  dv.setUint8(off++, OP_BINARY_SNAPSHOT);
  let roundFlags = snap.roundState === 'intermission' ? 1 : 0;
  if (snap.matchOver) roundFlags |= 2;
  dv.setUint8(off++, roundFlags);
  dv.setUint32(off, snap.tick >>> 0, true); off += 4;
  dv.setUint32(off, snap.serverTimeMs >>> 0, true); off += 4;
  dv.setUint16(off, snap.roundNumber & 0xffff, true); off += 2;
  dv.setUint16(off, Math.min(65535, Math.round(snap.roundTimerMs)), true); off += 2;
  dv.setUint16(off, snap.scores[1] & 0xffff, true); off += 2;
  dv.setUint16(off, snap.scores[2] & 0xffff, true); off += 2;
  dv.setUint8(off++, pCount);
  dv.setUint8(off++, bCount);
  dv.setUint8(off++, fCount);
  dv.setUint8(off++, sCount);
  dv.setUint8(off++, gCount);
  dv.setUint8(off++, smCount);
  dv.setUint8(off++, plCount);
  dv.setUint8(off++, shCount);

  // Players: 39 bytes each
  // u16 pFlags: bits 0..4 state, bits 5..6 grenades (0..3), bits 7..10 pmove, bits 11..12 spectateMode, bits 13..14 smokeGrenades (0..3)
  for (let i = 0; i < pCount; i++) {
    const p = players[i];
    const slot = playerIdToSlot.get(p.id) ?? 0;
    dv.setUint16(off, slot, true); off += 2;
    let pFlags = 0;
    if (p.alive) pFlags |= PLAYER_FLAG_ALIVE;
    if (p.ducked) pFlags |= PLAYER_FLAG_DUCKED;
    if (p.isBot) pFlags |= PLAYER_FLAG_BOT;
    if (p.team === 2) pFlags |= PLAYER_FLAG_TEAM2;
    if (p.carryingFlagId) pFlags |= PLAYER_FLAG_CARRYING_FLAG;
    const gren = p.grenades !== undefined ? (p.grenades < 0 ? 0 : p.grenades > 3 ? 3 : p.grenades) : 0;
    pFlags |= (gren & 0x03) << 5;
    if (p.onGround) pFlags |= PLAYER_FLAG_ON_GROUND;
    if (p.jumpHeld) pFlags |= PLAYER_FLAG_JUMP_HELD;
    if (p.rampSliding) pFlags |= PLAYER_FLAG_RAMP_SLIDING;
    if (p.crouchSliding) pFlags |= PLAYER_FLAG_CROUCH_SLIDING;
    const specIdx = p.spectateMode ? (SPECTATE_MODE_TO_IDX[p.spectateMode] ?? 0) : 0;
    pFlags |= (specIdx & 0x03) << PLAYER_FLAG_SPECTATE_SHIFT;
    const smoke = p.smokeGrenades !== undefined ? (p.smokeGrenades < 0 ? 0 : p.smokeGrenades > 3 ? 3 : p.smokeGrenades) : 0;
    pFlags |= (smoke & 0x03) << PLAYER_FLAG_SMOKE_SHIFT;
    dv.setUint16(off, pFlags, true); off += 2;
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

    dv.setUint16(off, Math.min(65535, p.ammo), true); off += 2;
    dv.setUint8(off++, Math.min(100, Math.max(0, p.co2Percent)));
    dv.setUint8(off++, Math.min(255, Math.ceil(p.respawnMs / 50)));
    dv.setUint32(off, p.lastAckSeq >>> 0, true); off += 4;
    const specTargetSlot =
      p.spectateTargetId ? (playerIdToSlot.get(p.spectateTargetId) ?? SPECTATE_TARGET_NONE) : SPECTATE_TARGET_NONE;
    dv.setUint16(off, specTargetSlot, true); off += 2;
  }

  // Projectiles: 26 bytes each (bits 5..6 of tc = kind 0=ball, 1=grenade, 2=smoke; byte 7 = fuse in 10ms ticks)
  for (let i = 0; i < bCount; i++) {
    const b = projectiles[i];
    const kindIdx = b.kind ? (PROJECTILE_KIND_TO_IDX[b.kind] ?? 0) : 0;
    const hasFuse = kindIdx !== 0;
    dv.setUint32(off, b.id >>> 0, true); off += 4;
    dv.setUint16(off, playerIdToSlot.get(b.ownerId) ?? 0, true); off += 2;
    const tc =
      ((b.team === 2 ? 1 : 0) << 4) |
      (COLOR_TO_IDX[b.color] & 0x0f) |
      ((kindIdx & 0x03) << 5);
    dv.setUint8(off++, tc);
    dv.setUint8(off++, hasFuse ? Math.min(255, Math.max(0, Math.ceil((b.fuseMs ?? 0) / 10))) : 0);
    dv.setFloat32(off, b.origin[0], true); off += 4;
    dv.setFloat32(off, b.origin[1], true); off += 4;
    dv.setFloat32(off, b.origin[2], true); off += 4;
    dv.setInt16(off, clampI16(b.velocity[0] * 2), true); off += 2;
    dv.setInt16(off, clampI16(b.velocity[1] * 2), true); off += 2;
    dv.setInt16(off, clampI16(b.velocity[2] * 2), true); off += 2;
  }

  // Flags: 16 bytes each
  for (let i = 0; i < fCount; i++) {
    const f = flags[i];
    dv.setUint8(off++, i);
    const ts = ((f.team & 0x03) << 4) | (FLAG_STATE_TO_IDX[f.state] & 0x0f);
    dv.setUint8(off++, ts);
    dv.setUint16(off, f.carrierId ? (playerIdToSlot.get(f.carrierId) ?? 0) : 0, true); off += 2;
    dv.setFloat32(off, f.origin[0], true); off += 4;
    dv.setFloat32(off, f.origin[1], true); off += 4;
    dv.setFloat32(off, f.origin[2], true); off += 4;
  }

  // Splats: 25 bytes each (cf: 0x10=hitPlayer, 0x20=grenadeBurst, 0x40=hasShooter; byte 23=shooterSlot; byte 24=surfaceIdx 0xff=none)
  for (let i = 0; i < sCount; i++) {
    const s = splats[i];
    dv.setUint32(off, s.id >>> 0, true); off += 4;
    const hitSlot = s.hitPlayerId ? (playerIdToSlot.get(s.hitPlayerId) ?? 0) : 0;
    const shooterSlot = s.shooterId ? (playerIdToSlot.get(s.shooterId) ?? 0) : 0;
    const hasShooter = shooterSlot > 0 && shooterSlot <= 255;
    let cf = COLOR_TO_IDX[s.color] & 0x0f;
    if (hitSlot > 0) cf |= 0x10;
    if (s.grenadeBurst) cf |= 0x20;
    if (hasShooter) cf |= 0x40;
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
  }

  // Grenade events: 17 bytes each (bits 4..5 of gf = kind 0=bounce, 1=detonate, 2=smoke_deploy)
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

  // Smoke clouds: 25 bytes each (0 bytes on normal ticks when smCount === 0!)
  for (let i = 0; i < smCount; i++) {
    const c = smokeClouds[i];
    dv.setUint32(off, c.id >>> 0, true); off += 4;
    const tc = ((c.team === 2 ? 1 : 0) << 4) | (COLOR_TO_IDX[c.color] & 0x0f);
    dv.setUint8(off++, tc);
    dv.setFloat32(off, c.origin[0], true); off += 4;
    dv.setFloat32(off, c.origin[1], true); off += 4;
    dv.setFloat32(off, c.origin[2], true); off += 4;
    dv.setUint16(off, Math.min(65535, Math.max(0, Math.round(c.radius * 10))), true); off += 2;
    dv.setUint16(off, Math.min(65535, Math.max(0, Math.round(c.maxRadius * 10))), true); off += 2;
    dv.setUint16(off, Math.min(65535, Math.max(0, Math.round(c.remainingMs))), true); off += 2;
    dv.setUint16(off, Math.min(65535, Math.max(0, Math.round(c.totalMs))), true); off += 2;
  }

  // Plats: 43 bytes each (0 bytes on static maps when plCount === 0!)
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

  // Shot events: 22 bytes each (0 bytes on quiet ticks when shCount === 0!)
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
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let off = 0;
  const op = dv.getUint8(off++);
  if (op !== OP_BINARY_SNAPSHOT) {
    throw new Error(`Unexpected binary opcode 0x${op.toString(16)}`);
  }

  const roundFlags = dv.getUint8(off++);
  base.tick = dv.getUint32(off, true); off += 4;
  base.serverTimeMs = dv.getUint32(off, true); off += 4;
  base.roundNumber = dv.getUint16(off, true); off += 2;
  base.roundState = (roundFlags & 1) !== 0 ? 'intermission' : 'active';
  base.matchOver = (roundFlags & 2) !== 0 || Boolean(ctx.matchOver);
  base.roundTimerMs = dv.getUint16(off, true); off += 2;
  base.scores[1] = dv.getUint16(off, true); off += 2;
  base.scores[2] = dv.getUint16(off, true); off += 2;
  const pCount = dv.getUint8(off++);
  const bCount = dv.getUint8(off++);
  const fCount = dv.getUint8(off++);
  const sCount = dv.getUint8(off++);
  const gCount = dv.getUint8(off++);
  const smCount = dv.getUint8(off++);
  const plCount = dv.getUint8(off++);
  const shCount = dv.getUint8(off++);

  base.roomId = ctx.roomId;
  base.mapName = ctx.mapName;
  base.mapTitle = ctx.mapTitle;
  base.mode = ctx.mode;
  base.teamColors[1] = ctx.teamColors[1];
  base.teamColors[2] = ctx.teamColors[2];
  if (ctx.pickupMask) {
    base.pickupMask = ctx.pickupMask;
  }
  if (ctx.settings) {
    base.settings = ctx.settings;
  }
  if (ctx.voteState !== undefined) {
    base.voteState = ctx.voteState;
  }

  // Reuse player array entries to eliminate per-frame GC
  while (base.players.length < pCount) {
    base.players.push({
      id: '',
      name: '',
      isBot: false,
      team: 1,
      alive: true,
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
      grenades: 2,
      smokeGrenades: 1,
      spectateMode: 'none',
      spectateTargetId: null,
      kills: 0,
      deaths: 0,
      captures: 0,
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
    const mb = dv.getUint8(off++);
    const meta = ctx.slotToPlayer.get(slot);

    p.id = meta ? meta.id : `slot_${slot}`;
    p.name = meta ? meta.name : `Player#${slot}`;
    p.isBot = (pFlags & PLAYER_FLAG_BOT) !== 0;
    p.team = (pFlags & PLAYER_FLAG_TEAM2) !== 0 ? 2 : 1;
    p.alive = (pFlags & PLAYER_FLAG_ALIVE) !== 0;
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
    p.respawnMs = dv.getUint8(off++) * 50;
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
    const kindIdx = (tc >> 5) & 0x03;
    b.team = (tc & 0x10) !== 0 ? 2 : 1;
    b.color = COLOR_LIST[tc & 0x0f] ?? 'blue';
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
    f.team = ((ts >> 4) & 0x03) as 0 | 1 | 2;
    f.state = FLAG_STATE_LIST[ts & 0x0f] ?? 'home';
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
    c.team = (tc & 0x10) !== 0 ? 2 : 1;
    c.color = COLOR_LIST[tc & 0x0f] ?? 'blue';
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
