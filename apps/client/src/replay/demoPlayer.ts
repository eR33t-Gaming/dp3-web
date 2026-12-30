import type { TeamId, Vec3 } from '@dp3/bsp';
import type {
  BinaryDecodeContext,
  FlagSnapshot,
  GameMode,
  PlatSnapshot,
  PlayerSnapshot,
  ProjectileSnapshot,
  SmokeCloudSnapshot,
  WorldSnapshot,
} from '@dp3/sim';
import {
  DemoHeader,
  DemoMarker,
  DemoMarkerKind,
  DemoSourceFormat,
  ParsedDemo,
  buildDemoDecodeContext,
  decodeDemoFrameAt,
  findFrameIndexForTime,
} from './demoFormat.js';
import { decodeAnyDemo } from './dm2Converter.js';

export const PLAYBACK_SPEEDS = [0.25, 0.5, 1, 2] as const;
export type PlaybackSpeed = (typeof PLAYBACK_SPEEDS)[number];
export const MIN_PLAYBACK_SPEED = 0.25;
export const MAX_PLAYBACK_SPEED = 2;

export type ReplayPovMode = 'first_person' | 'third_person' | 'free';
export type ReplayCameraMode = 'first' | 'third' | 'free';

export const REPLAY_POV_MODES: readonly ReplayPovMode[] = ['first_person', 'third_person', 'free'] as const;

export function toReplayCameraMode(mode: ReplayPovMode | ReplayCameraMode): ReplayCameraMode {
  if (mode === 'third_person' || mode === 'third') return 'third';
  if (mode === 'free') return 'free';
  return 'first';
}

export function toReplayPovMode(mode: ReplayPovMode | ReplayCameraMode): ReplayPovMode {
  if (mode === 'third_person' || mode === 'third') return 'third_person';
  if (mode === 'free') return 'free';
  return 'first_person';
}

export interface ReplayPovTarget {
  id: string;
  name: string;
  team: TeamId;
  isBot: boolean;
  alive: boolean;
}

export interface DemoPlayerState {
  loaded: boolean;
  playing: boolean;
  paused: boolean;
  currentTimeMs: number;
  durationMs: number;
  progress01: number;
  currentFrameIndex: number;
  frameCount: number;
  speed: number;
  povPlayerId: string | null;
  povPlayerName: string;
  povMode: ReplayPovMode;
  cameraMode: ReplayCameraMode;
  sourceFormat: DemoSourceFormat;
  mapName: string;
  mode: GameMode;
  markers: readonly DemoMarker[];
  ended: boolean;
}

export type DemoPlayerListener = (state: DemoPlayerState) => void;

const TWO_PI = Math.PI * 2;
/** Distances larger than 384 Q2 units (12m) in a single tick indicate a respawn/flag-return teleport. */
const TELEPORT_SNAP_DIST_SQ = 384 * 384;
/** Projectile snap threshold (420u = 4200 u/s in 100ms; snaps cleanly across recycled Q2 entity IDs). */
export const PROJECTILE_SNAP_DIST = 420;
const PROJECTILE_SNAP_DIST_SQ = PROJECTILE_SNAP_DIST * PROJECTILE_SNAP_DIST;
const MAX_EXTRAPOLATION_SPEED_SQ = 4200 * 4200;

/** Clamps arbitrary playback speed cleanly to `[0.25, 2]`. */
export function clampPlaybackSpeed(speed: number): number {
  if (!Number.isFinite(speed)) return 1;
  if (speed < MIN_PLAYBACK_SPEED) return MIN_PLAYBACK_SPEED;
  if (speed > MAX_PLAYBACK_SPEED) return MAX_PLAYBACK_SPEED;
  return speed;
}

/** O(1) shortest-arc angular interpolation (handles `±PI` wrap cleanly without spinning). */
export function lerpAngleShortestArc(a: number, b: number, alpha01: number): number {
  const raw = b - a;
  const wrapped = ((((raw + Math.PI) % TWO_PI) + TWO_PI) % TWO_PI) - Math.PI;
  return a + wrapped * alpha01;
}

function lerpVec3Into(a: Vec3, b: Vec3, t: number, out: Vec3): Vec3 {
  out[0] = a[0] + (b[0] - a[0]) * t;
  out[1] = a[1] + (b[1] - a[1]) * t;
  out[2] = a[2] + (b[2] - a[2]) * t;
  return out;
}

function distSqVec3(a: Vec3, b: Vec3): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const dz = b[2] - a[2];
  return dx * dx + dy * dy + dz * dz;
}

function clonePlayerSnapshot(src: PlayerSnapshot, target?: PlayerSnapshot): PlayerSnapshot {
  if (target) {
    target.id = src.id;
    target.name = src.name;
    target.isBot = src.isBot;
    target.team = src.team;
    target.alive = src.alive;
    target.origin[0] = src.origin[0];
    target.origin[1] = src.origin[1];
    target.origin[2] = src.origin[2];
    target.velocity[0] = src.velocity[0];
    target.velocity[1] = src.velocity[1];
    target.velocity[2] = src.velocity[2];
    target.yaw = src.yaw;
    target.pitch = src.pitch;
    target.ducked = src.ducked;
    target.onGround = src.onGround;
    target.jumpHeld = src.jumpHeld;
    target.rampSliding = src.rampSliding;
    target.crouchSliding = src.crouchSliding;
    target.marker = src.marker;
    target.barrel = src.barrel;
    target.ammo = src.ammo;
    target.hopperMax = src.hopperMax;
    target.co2Percent = src.co2Percent;
    target.grenades = src.grenades;
    target.smokeGrenades = src.smokeGrenades;
    target.spectateMode = src.spectateMode;
    target.spectateTargetId = src.spectateTargetId;
    target.kills = src.kills;
    target.deaths = src.deaths;
    target.captures = src.captures;
    target.pingMs = src.pingMs;
    target.lastAckSeq = src.lastAckSeq;
    target.carryingFlagId = src.carryingFlagId;
    target.respawnMs = src.respawnMs;
    return target;
  }
  return {
    ...src,
    origin: [src.origin[0], src.origin[1], src.origin[2]],
    velocity: [src.velocity[0], src.velocity[1], src.velocity[2]],
  };
}

function cloneProjectileSnapshot(src: ProjectileSnapshot, target?: ProjectileSnapshot): ProjectileSnapshot {
  if (target) {
    target.id = src.id;
    target.ownerId = src.ownerId;
    target.team = src.team;
    target.color = src.color;
    target.origin[0] = src.origin[0];
    target.origin[1] = src.origin[1];
    target.origin[2] = src.origin[2];
    target.velocity[0] = src.velocity[0];
    target.velocity[1] = src.velocity[1];
    target.velocity[2] = src.velocity[2];
    target.kind = src.kind;
    target.fuseMs = src.fuseMs;
    return target;
  }
  return {
    ...src,
    origin: [src.origin[0], src.origin[1], src.origin[2]],
    velocity: [src.velocity[0], src.velocity[1], src.velocity[2]],
  };
}

function cloneFlagSnapshot(src: FlagSnapshot, target?: FlagSnapshot): FlagSnapshot {
  if (target) {
    target.id = src.id;
    target.team = src.team;
    target.origin[0] = src.origin[0];
    target.origin[1] = src.origin[1];
    target.origin[2] = src.origin[2];
    target.state = src.state;
    target.carrierId = src.carrierId;
    return target;
  }
  return {
    ...src,
    origin: [src.origin[0], src.origin[1], src.origin[2]],
  };
}

function clonePlatSnapshot(src: PlatSnapshot, target?: PlatSnapshot): PlatSnapshot {
  if (target) {
    target.id = src.id;
    target.modelIndex = src.modelIndex;
    target.origin[0] = src.origin[0];
    target.origin[1] = src.origin[1];
    target.origin[2] = src.origin[2];
    target.mins[0] = src.mins[0];
    target.mins[1] = src.mins[1];
    target.mins[2] = src.mins[2];
    target.maxs[0] = src.maxs[0];
    target.maxs[1] = src.maxs[1];
    target.maxs[2] = src.maxs[2];
    target.zOffset = src.zOffset;
    target.state = src.state;
    return target;
  }
  return {
    ...src,
    origin: [src.origin[0], src.origin[1], src.origin[2]],
    mins: [src.mins[0], src.mins[1], src.mins[2]],
    maxs: [src.maxs[0], src.maxs[1], src.maxs[2]],
  };
}

function cloneSmokeCloudSnapshot(src: SmokeCloudSnapshot, target?: SmokeCloudSnapshot): SmokeCloudSnapshot {
  if (target) {
    target.id = src.id;
    target.origin[0] = src.origin[0];
    target.origin[1] = src.origin[1];
    target.origin[2] = src.origin[2];
    target.radius = src.radius;
    target.maxRadius = src.maxRadius;
    target.remainingMs = src.remainingMs;
    target.totalMs = src.totalMs;
    target.team = src.team;
    target.color = src.color;
    return target;
  }
  return {
    ...src,
    origin: [src.origin[0], src.origin[1], src.origin[2]],
  };
}

function findPlayerById(list: readonly PlayerSnapshot[], id: string, hintIdx: number): PlayerSnapshot | undefined {
  if (hintIdx >= 0 && hintIdx < list.length && list[hintIdx].id === id) {
    return list[hintIdx];
  }
  for (let i = 0; i < list.length; i++) {
    if (list[i].id === id) return list[i];
  }
  return undefined;
}

function findProjectileById(
  list: readonly ProjectileSnapshot[],
  id: number,
  hintIdx: number,
): ProjectileSnapshot | undefined {
  if (hintIdx >= 0 && hintIdx < list.length && list[hintIdx].id === id) {
    return list[hintIdx];
  }
  for (let i = 0; i < list.length; i++) {
    if (list[i].id === id) return list[i];
  }
  return undefined;
}

function findFlagById(list: readonly FlagSnapshot[], id: string, hintIdx: number): FlagSnapshot | undefined {
  if (hintIdx >= 0 && hintIdx < list.length && list[hintIdx].id === id) {
    return list[hintIdx];
  }
  for (let i = 0; i < list.length; i++) {
    if (list[i].id === id) return list[i];
  }
  return undefined;
}

function findPlatById(list: readonly PlatSnapshot[], id: string, hintIdx: number): PlatSnapshot | undefined {
  if (hintIdx >= 0 && hintIdx < list.length && list[hintIdx].id === id) {
    return list[hintIdx];
  }
  for (let i = 0; i < list.length; i++) {
    if (list[i].id === id) return list[i];
  }
  return undefined;
}

function findSmokeById(
  list: readonly SmokeCloudSnapshot[],
  id: number,
  hintIdx: number,
): SmokeCloudSnapshot | undefined {
  if (hintIdx >= 0 && hintIdx < list.length && list[hintIdx].id === id) {
    return list[hintIdx];
  }
  for (let i = 0; i < list.length; i++) {
    if (list[i].id === id) return list[i];
  }
  return undefined;
}

/**
 * Pure inter-tick `WorldSnapshot` interpolator for silky-smooth `0.25×`–`2×` demo playback!
 *
 * Linearly interpolates player origins/velocities/pitch, shortest-arc yaw (`±PI` safe),
 * projectile origins/velocities/fuse, flag origins, plat positions/offsets, and smoke clouds
 * while snapping across teleports/respawns and preserving discrete metadata & events cleanly.
 */
export function interpolateWorldSnapshots(
  a: WorldSnapshot,
  b: WorldSnapshot,
  alpha01: number,
  out?: WorldSnapshot,
): WorldSnapshot {
  const t = Number.isFinite(alpha01) ? Math.max(0, Math.min(1, alpha01)) : 0;
  const discrete = t >= 1 ? b : a;

  const dst: WorldSnapshot = out ?? {
    tick: discrete.tick,
    serverTimeMs: discrete.serverTimeMs,
    roomId: discrete.roomId,
    mapName: discrete.mapName,
    mapTitle: discrete.mapTitle,
    mode: discrete.mode,
    roundNumber: discrete.roundNumber,
    roundState: discrete.roundState,
    roundTimerMs: discrete.roundTimerMs,
    activeTeamCount: discrete.activeTeamCount,
    scores: {
      1: discrete.scores[1],
      2: discrete.scores[2],
      ...(discrete.scores[3] !== undefined ? { 3: discrete.scores[3] } : {}),
      ...(discrete.scores[4] !== undefined ? { 4: discrete.scores[4] } : {}),
    },
    teamColors: {
      1: discrete.teamColors[1],
      2: discrete.teamColors[2],
      ...(discrete.teamColors[3] ? { 3: discrete.teamColors[3] } : {}),
      ...(discrete.teamColors[4] ? { 4: discrete.teamColors[4] } : {}),
    },
    players: [],
    projectiles: [],
    flags: [],
    splats: discrete.splats,
    grenadeEvents: discrete.grenadeEvents,
    smokeClouds: undefined,
    plats: undefined,
    shotEvents: discrete.shotEvents,
    matchOver: discrete.matchOver,
    voteState: discrete.voteState,
    kills: discrete.kills,
    announcements: discrete.announcements,
    rooms: discrete.rooms,
    pickupMask: discrete.pickupMask,
    settings: discrete.settings,
  };

  dst.tick = t < 0.5 ? a.tick : b.tick;
  dst.serverTimeMs = a.serverTimeMs + (b.serverTimeMs - a.serverTimeMs) * t;
  dst.roomId = discrete.roomId;
  dst.mapName = discrete.mapName;
  dst.mapTitle = discrete.mapTitle;
  dst.mode = discrete.mode;
  dst.roundNumber = discrete.roundNumber;
  dst.roundState = discrete.roundState;
  dst.roundTimerMs = a.roundTimerMs + (b.roundTimerMs - a.roundTimerMs) * t;
  dst.activeTeamCount = discrete.activeTeamCount;
  dst.scores[1] = discrete.scores[1];
  dst.scores[2] = discrete.scores[2];
  dst.scores[3] = discrete.scores[3];
  dst.scores[4] = discrete.scores[4];
  dst.teamColors[1] = discrete.teamColors[1];
  dst.teamColors[2] = discrete.teamColors[2];
  dst.teamColors[3] = discrete.teamColors[3];
  dst.teamColors[4] = discrete.teamColors[4];
  dst.splats = discrete.splats;
  dst.grenadeEvents = discrete.grenadeEvents;
  dst.shotEvents = discrete.shotEvents;
  dst.matchOver = discrete.matchOver;
  dst.voteState = discrete.voteState;
  dst.kills = discrete.kills;
  dst.announcements = discrete.announcements;
  dst.rooms = discrete.rooms;
  dst.pickupMask = discrete.pickupMask;
  dst.settings = discrete.settings;

  // --- 1. Players (origin, velocity, shortest-arc yaw, pitch, teleport-safe!) ---
  const basePlayers = t >= 1 ? b.players : a.players;
  const pLen = basePlayers.length;
  dst.players.length = pLen;
  for (let i = 0; i < pLen; i++) {
    const src = basePlayers[i];
    const pDst = clonePlayerSnapshot(src, dst.players[i]);
    dst.players[i] = pDst;
    if (t > 0 && t < 1) {
      const pb = findPlayerById(b.players, src.id, i);
      if (pb) {
        if (src.alive && pb.alive && distSqVec3(src.origin, pb.origin) < TELEPORT_SNAP_DIST_SQ) {
          lerpVec3Into(src.origin, pb.origin, t, pDst.origin);
          lerpVec3Into(src.velocity, pb.velocity, t, pDst.velocity);
          pDst.yaw = lerpAngleShortestArc(src.yaw, pb.yaw, t);
          pDst.pitch = src.pitch + (pb.pitch - src.pitch) * t;
        } else if (!src.alive && !pb.alive) {
          pDst.respawnMs = src.respawnMs + (pb.respawnMs - src.respawnMs) * t;
        }
      }
    }
  }

  // --- 2. Projectiles (origin, velocity, fuseMs; snap-guarded & smooth 10Hz->180Hz single-frame extrapolation!) ---
  const baseProjs = t >= 1 ? b.projectiles : a.projectiles;
  const prLen = baseProjs.length;
  const frameDtSec = (b.serverTimeMs - a.serverTimeMs) / 1000;
  dst.projectiles.length = prLen;
  for (let i = 0; i < prLen; i++) {
    const src = baseProjs[i];
    const prDst = cloneProjectileSnapshot(src, dst.projectiles[i]);
    dst.projectiles[i] = prDst;
    if (t > 0 && t < 1) {
      const prB = findProjectileById(b.projectiles, src.id, i);
      if (prB) {
        if (distSqVec3(src.origin, prB.origin) <= PROJECTILE_SNAP_DIST_SQ) {
          lerpVec3Into(src.origin, prB.origin, t, prDst.origin);
          lerpVec3Into(src.velocity, prB.velocity, t, prDst.velocity);
        }
        if (src.fuseMs !== undefined && prB.fuseMs !== undefined) {
          prDst.fuseMs = src.fuseMs + (prB.fuseMs - src.fuseMs) * t;
        }
      } else if (
        frameDtSec > 0 &&
        frameDtSec <= 0.15 &&
        (src.kind === undefined || src.kind === 'ball')
      ) {
        const vx = src.velocity[0];
        const vy = src.velocity[1];
        const vz = src.velocity[2];
        const velSq = vx * vx + vy * vy + vz * vz;
        const stepSec = frameDtSec * t;
        if (
          velSq <= MAX_EXTRAPOLATION_SPEED_SQ &&
          velSq * stepSec * stepSec <= PROJECTILE_SNAP_DIST_SQ
        ) {
          prDst.origin[0] = src.origin[0] + vx * stepSec;
          prDst.origin[1] = src.origin[1] + vy * stepSec;
          prDst.origin[2] = src.origin[2] + vz * stepSec;
        }
      }
    }
  }

  // --- 3. Flags (origin, teleport-safe across instant returns!) ---
  const baseFlags = t >= 1 ? b.flags : a.flags;
  const fLen = baseFlags.length;
  dst.flags.length = fLen;
  for (let i = 0; i < fLen; i++) {
    const src = baseFlags[i];
    const fDst = cloneFlagSnapshot(src, dst.flags[i]);
    dst.flags[i] = fDst;
    if (t > 0 && t < 1) {
      const fB = findFlagById(b.flags, src.id, i);
      if (fB && src.state === fB.state && distSqVec3(src.origin, fB.origin) < TELEPORT_SNAP_DIST_SQ) {
        lerpVec3Into(src.origin, fB.origin, t, fDst.origin);
      }
    }
  }

  // --- 4. Dynamic Plats / Lifts (origin, mins, maxs, zOffset) ---
  const basePlats = t >= 1 ? b.plats : a.plats;
  if (basePlats && basePlats.length > 0) {
    const outPlats = dst.plats ?? [];
    outPlats.length = basePlats.length;
    for (let i = 0; i < basePlats.length; i++) {
      const src = basePlats[i];
      const plDst = clonePlatSnapshot(src, outPlats[i]);
      outPlats[i] = plDst;
      if (t > 0 && t < 1 && b.plats) {
        const plB = findPlatById(b.plats, src.id, i);
        if (plB) {
          lerpVec3Into(src.origin, plB.origin, t, plDst.origin);
          lerpVec3Into(src.mins, plB.mins, t, plDst.mins);
          lerpVec3Into(src.maxs, plB.maxs, t, plDst.maxs);
          plDst.zOffset = src.zOffset + (plB.zOffset - src.zOffset) * t;
        }
      }
    }
    dst.plats = outPlats;
  } else {
    dst.plats = basePlats ? [] : undefined;
  }

  // --- 5. Smoke Clouds (origin, radius, remainingMs) ---
  const baseSmoke = t >= 1 ? b.smokeClouds : a.smokeClouds;
  if (baseSmoke && baseSmoke.length > 0) {
    const outSmoke = dst.smokeClouds ?? [];
    outSmoke.length = baseSmoke.length;
    for (let i = 0; i < baseSmoke.length; i++) {
      const src = baseSmoke[i];
      const sDst = cloneSmokeCloudSnapshot(src, outSmoke[i]);
      outSmoke[i] = sDst;
      if (t > 0 && t < 1 && b.smokeClouds) {
        const sB = findSmokeById(b.smokeClouds, src.id, i);
        if (sB) {
          lerpVec3Into(src.origin, sB.origin, t, sDst.origin);
          sDst.radius = src.radius + (sB.radius - src.radius) * t;
          sDst.remainingMs = src.remainingMs + (sB.remainingMs - src.remainingMs) * t;
        }
      }
    }
    dst.smokeClouds = outSmoke;
  } else {
    dst.smokeClouds = baseSmoke ? [] : undefined;
  }

  return dst;
}

interface DecodedFrameSlot {
  frameIndex: number;
  base: WorldSnapshot;
  snapshot: WorldSnapshot | null;
}

/**
 * Deterministic scrubbable `.dp3demo` replay engine with `0.25×`–`2×` playback speeds,
 * O(1) keyframe seek, 2-slot adjacent frame decoding cache, inter-tick interpolation,
 * highlight marker jumps, and instant POV switching across all players + free cam.
 */
export class DemoPlayer {
  private demo: ParsedDemo | null = null;
  private decodeCtx: BinaryDecodeContext | null = null;
  private slotA: DecodedFrameSlot | null = null;
  private slotB: DecodedFrameSlot | null = null;
  private currentSnapshot: WorldSnapshot | null = null;

  private playing = false;
  private ended = false;
  private currentTimeMs = 0;
  private durationMs = 0;
  private currentFrameIndex = 0;
  private speed = 1;
  private povPlayerId: string | null = null;
  private povMode: ReplayPovMode = 'first_person';

  private readonly listeners = new Set<DemoPlayerListener>();

  /**
   * Loads raw `.dp3demo` bytes, classic Protocol-34 `.dm2` bytes (auto-detected!), or an
   * already-parsed `ParsedDemo`, defaulting POV to local player or first roster slot.
   */
  load(bytesOrDemo: Uint8Array | ParsedDemo, opts?: { filename?: string }): DemoHeader {
    const parsed =
      bytesOrDemo instanceof Uint8Array
        ? decodeAnyDemo(bytesOrDemo, { filename: opts?.filename })
        : bytesOrDemo;
    this.demo = parsed;

    const builtA = buildDemoDecodeContext(parsed.header);
    const builtB = buildDemoDecodeContext(parsed.header);
    this.decodeCtx = builtA.ctx;
    this.slotA = { frameIndex: -1, base: builtA.base, snapshot: null };
    this.slotB = { frameIndex: -1, base: builtB.base, snapshot: null };

    const lastFrameTime = parsed.frames.length > 0 ? parsed.frames[parsed.frames.length - 1].timeMs : 0;
    this.durationMs = Math.max(0, parsed.header.durationMs || lastFrameTime, lastFrameTime);
    this.currentTimeMs = 0;
    this.currentFrameIndex = 0;
    this.playing = false;
    this.ended = parsed.frames.length <= 1;
    this.povMode = 'first_person';
    this.currentSnapshot = null;

    if (parsed.frames.length > 0) {
      this.currentSnapshot = this.sampleSnapshotAt(0);
    }

    // Resolve initial POV: header.localPlayerId -> first roster entry -> first live player
    const available = this.getAvailablePovs();
    const localId = parsed.header.localPlayerId;
    if (localId && available.some((p) => p.id === localId)) {
      this.povPlayerId = localId;
    } else if (available.length > 0) {
      this.povPlayerId = available[0].id;
    } else {
      this.povPlayerId = null;
    }

    this.emitState();
    return parsed.header;
  }

  unload(): void {
    const wasLoaded = this.demo !== null;
    this.demo = null;
    this.decodeCtx = null;
    this.slotA = null;
    this.slotB = null;
    this.currentSnapshot = null;
    this.playing = false;
    this.ended = false;
    this.currentTimeMs = 0;
    this.durationMs = 0;
    this.currentFrameIndex = 0;
    this.povPlayerId = null;
    this.povMode = 'first_person';
    if (wasLoaded) {
      this.emitState();
    }
  }

  isLoaded(): boolean {
    return this.demo !== null;
  }

  getDemo(): ParsedDemo | null {
    return this.demo;
  }

  play(): void {
    if (!this.demo || this.demo.frames.length === 0) return;
    if (this.ended && this.durationMs > 0) {
      this.currentTimeMs = 0;
      this.currentFrameIndex = 0;
      this.currentSnapshot = this.sampleSnapshotAt(0);
    }
    this.playing = true;
    this.ended = false;
    this.emitState();
  }

  pause(): void {
    if (!this.demo || !this.playing) return;
    this.playing = false;
    this.emitState();
  }

  togglePlay(): boolean {
    if (!this.demo) return false;
    if (this.playing) this.pause();
    else this.play();
    return this.playing;
  }

  setSpeed(speed: number): number {
    const next = clampPlaybackSpeed(speed);
    if (next !== this.speed) {
      this.speed = next;
      this.emitState();
    }
    return this.speed;
  }

  /** Cycles playback speed cleanly through `0.25 -> 0.5 -> 1 -> 2 -> 0.25`. */
  cycleSpeed(): number {
    let next: PlaybackSpeed = PLAYBACK_SPEEDS[0];
    for (let i = 0; i < PLAYBACK_SPEEDS.length; i++) {
      if (PLAYBACK_SPEEDS[i] > this.speed + 1e-6) {
        next = PLAYBACK_SPEEDS[i];
        break;
      }
    }
    return this.setSpeed(next);
  }

  /** O(1) keyframe-indexed seek to any timestamp in `[0, durationMs]`. */
  seekTime(timeMs: number): WorldSnapshot | null {
    if (!this.demo || this.demo.frames.length === 0) return null;
    const clamped = Math.max(0, Math.min(this.durationMs, Number.isFinite(timeMs) ? timeMs : 0));
    this.currentTimeMs = clamped;
    this.currentFrameIndex = findFrameIndexForTime(this.demo, clamped);
    this.ended = this.durationMs > 0 ? clamped >= this.durationMs : this.demo.frames.length <= 1;
    if (this.ended) this.playing = false;
    this.currentSnapshot = this.sampleSnapshotAt(clamped);
    this.emitState();
    return this.currentSnapshot;
  }

  seekProgress(progress01: number): WorldSnapshot | null {
    if (!this.demo) return null;
    const p = Number.isFinite(progress01) ? Math.max(0, Math.min(1, progress01)) : 0;
    return this.seekTime(p * this.durationMs);
  }

  seekFrame(frameIndex: number): WorldSnapshot | null {
    if (!this.demo || this.demo.frames.length === 0) return null;
    const clampedIdx = Math.max(0, Math.min(this.demo.frames.length - 1, Math.round(frameIndex)));
    const frameTime = this.demo.frames[clampedIdx].timeMs;
    this.currentTimeMs = Math.max(0, Math.min(this.durationMs, frameTime));
    this.currentFrameIndex = clampedIdx;
    this.ended = clampedIdx >= this.demo.frames.length - 1;
    if (this.ended) this.playing = false;
    const snap = this.getDecodedFrame(clampedIdx);
    this.currentSnapshot = interpolateWorldSnapshots(snap, snap, 0);
    this.emitState();
    return this.currentSnapshot;
  }

  stepFrames(deltaFrames: number): WorldSnapshot | null {
    if (!this.demo || this.demo.frames.length === 0) return null;
    this.playing = false;
    const step = Number.isFinite(deltaFrames) ? Math.trunc(deltaFrames) : 0;
    return this.seekFrame(this.currentFrameIndex + step);
  }

  jumpToNextMarker(kind?: DemoMarkerKind): WorldSnapshot | null {
    if (!this.demo) return null;
    const markers = this.demo.header.markers;
    let best: DemoMarker | null = null;
    for (let i = 0; i < markers.length; i++) {
      const m = markers[i];
      if (kind && m.kind !== kind) continue;
      if (m.timeMs > this.currentTimeMs + 1) {
        if (!best || m.timeMs < best.timeMs) {
          best = m;
        }
      }
    }
    if (!best) return null;
    return this.seekTime(best.timeMs);
  }

  jumpToPrevMarker(kind?: DemoMarkerKind): WorldSnapshot | null {
    if (!this.demo) return null;
    const markers = this.demo.header.markers;
    let best: DemoMarker | null = null;
    for (let i = 0; i < markers.length; i++) {
      const m = markers[i];
      if (kind && m.kind !== kind) continue;
      if (m.timeMs < this.currentTimeMs - 1) {
        if (!best || m.timeMs > best.timeMs) {
          best = m;
        }
      }
    }
    if (!best) return null;
    return this.seekTime(best.timeMs);
  }

  /**
   * Advances playback by `dtSec * 1000 * speed` when playing; returns cached snapshot
   * with zero extra decoding when paused, or `null` when unloaded.
   */
  update(dtSec: number): WorldSnapshot | null {
    if (!this.demo || this.demo.frames.length === 0) return null;
    if (!this.playing) {
      if (!this.currentSnapshot) {
        this.currentSnapshot = this.sampleSnapshotAt(this.currentTimeMs);
      }
      return this.currentSnapshot;
    }

    const safeDt = Number.isFinite(dtSec) ? Math.max(0, dtSec) : 0;
    const nextMs = this.currentTimeMs + safeDt * 1000 * this.speed;

    if (nextMs >= this.durationMs) {
      this.currentTimeMs = this.durationMs;
      this.currentFrameIndex = this.demo.frames.length - 1;
      this.playing = false;
      this.ended = true;
    } else {
      this.currentTimeMs = nextMs;
      this.currentFrameIndex = findFrameIndexForTime(this.demo, nextMs);
      this.ended = false;
    }

    this.currentSnapshot = this.sampleSnapshotAt(this.currentTimeMs);
    this.emitState();
    return this.currentSnapshot;
  }

  /**
   * Pure interpolated sampling at any timestamp `timeMs` without mutating playback cursor state.
   * Uses the 2-slot adjacent frame cache so smooth forward/reverse playback decodes <= 1 frame/tick.
   */
  sampleSnapshotAt(timeMs: number): WorldSnapshot | null {
    if (!this.demo || this.demo.frames.length === 0) return null;
    const frames = this.demo.frames;
    const clamped = Math.max(0, Math.min(this.durationMs, Number.isFinite(timeMs) ? timeMs : 0));

    if (frames.length === 1) {
      const f0 = this.getDecodedFrame(0);
      return interpolateWorldSnapshots(f0, f0, 0);
    }

    const idxA = findFrameIndexForTime(this.demo, clamped);
    const idxB = Math.min(frames.length - 1, idxA + 1);
    const recA = frames[idxA];
    const recB = frames[idxB];

    if (idxA === idxB || recB.timeMs <= recA.timeMs || clamped <= recA.timeMs) {
      const snapA = this.getDecodedFrame(idxA);
      return interpolateWorldSnapshots(snapA, snapA, 0);
    }
    if (clamped >= recB.timeMs) {
      const snapB = this.getDecodedFrame(idxB);
      return interpolateWorldSnapshots(snapB, snapB, 0);
    }

    const alpha = (clamped - recA.timeMs) / (recB.timeMs - recA.timeMs);
    const [snapA, snapB] = this.getAdjacentDecodedFrames(idxA, idxB);
    return interpolateWorldSnapshots(snapA, snapB, alpha);
  }

  getAvailablePovs(): ReplayPovTarget[] {
    if (!this.demo) return [];
    const byId = new Map<string, ReplayPovTarget>();

    // Seed with current live frame players first (accurate live alive/team state)
    const snapPlayers = this.currentSnapshot?.players;
    if (snapPlayers) {
      for (let i = 0; i < snapPlayers.length; i++) {
        const p = snapPlayers[i];
        byId.set(p.id, {
          id: p.id,
          name: p.name,
          team: p.team,
          isBot: p.isBot,
          alive: p.alive,
        });
      }
    }

    // Supplement with any roster players not currently spawned in the active frame
    const roster = this.demo.header.roster;
    for (let i = 0; i < roster.length; i++) {
      const r = roster[i];
      if (!byId.has(r.id)) {
        byId.set(r.id, {
          id: r.id,
          name: r.name,
          team: r.team,
          isBot: r.isBot,
          alive: false,
        });
      }
    }

    return Array.from(byId.values());
  }

  setPovPlayer(playerId: string | null): boolean {
    if (!this.demo) return false;
    if (playerId === null) {
      this.povPlayerId = null;
      this.povMode = 'free';
      this.emitState();
      return true;
    }
    const targets = this.getAvailablePovs();
    const match = targets.find((t) => t.id === playerId);
    if (!match) return false;
    this.povPlayerId = match.id;
    if (this.povMode === 'free') {
      this.povMode = 'first_person';
    }
    this.emitState();
    return true;
  }

  cyclePov(direction: 1 | -1 = 1): string | null {
    if (!this.demo) return null;
    const targets = this.getAvailablePovs();
    if (targets.length === 0) {
      this.povPlayerId = null;
      return null;
    }
    const step = direction < 0 ? -1 : 1;
    const curIdx = this.povPlayerId ? targets.findIndex((t) => t.id === this.povPlayerId) : -1;
    const nextIdx =
      curIdx < 0
        ? step > 0
          ? 0
          : targets.length - 1
        : (curIdx + step + targets.length) % targets.length;

    this.povPlayerId = targets[nextIdx].id;
    if (this.povMode === 'free') {
      this.povMode = 'first_person';
    }
    this.emitState();
    return this.povPlayerId;
  }

  setPovMode(mode: ReplayPovMode | ReplayCameraMode): void {
    if (!this.demo) return;
    const next = toReplayPovMode(mode);
    this.povMode = next;
    if (next !== 'free' && !this.povPlayerId) {
      const targets = this.getAvailablePovs();
      if (targets.length > 0) {
        this.povPlayerId = targets[0].id;
      }
    }
    this.emitState();
  }

  /** Sets camera mode accepting either short (`'first' | 'third' | 'free'`) or canonical `ReplayPovMode`. */
  setCameraMode(mode: ReplayCameraMode | ReplayPovMode): ReplayPovMode {
    this.setPovMode(mode);
    return this.povMode;
  }

  /** Returns the concise camera mode (`'first' | 'third' | 'free'`). */
  getCameraMode(): ReplayCameraMode {
    return toReplayCameraMode(this.povMode);
  }

  /** Cycles camera mode cleanly: `first_person -> third_person -> free -> first_person`. */
  cyclePovMode(): ReplayPovMode {
    if (!this.demo) return this.povMode;
    const idx = REPLAY_POV_MODES.indexOf(this.povMode);
    const next = REPLAY_POV_MODES[(idx + 1) % REPLAY_POV_MODES.length];
    this.setPovMode(next);
    return this.povMode;
  }

  getActivePovPlayer(): PlayerSnapshot | null {
    if (!this.demo || this.povMode === 'free' || !this.povPlayerId || !this.currentSnapshot) {
      return null;
    }
    const ps = this.currentSnapshot.players;
    for (let i = 0; i < ps.length; i++) {
      if (ps[i].id === this.povPlayerId) return ps[i];
    }
    return null;
  }

  getState(): DemoPlayerState {
    const loaded = this.demo !== null;
    const frameCount = this.demo ? this.demo.frames.length : 0;
    const progress01 =
      loaded && this.durationMs > 0
        ? Math.max(0, Math.min(1, this.currentTimeMs / this.durationMs))
        : loaded && frameCount > 0
          ? 1
          : 0;

    let povPlayerName = '';
    if (loaded) {
      if (this.povMode === 'free') {
        povPlayerName = 'Free Cam';
      } else if (this.povPlayerId) {
        const active = this.getActivePovPlayer();
        if (active) {
          povPlayerName = active.name;
        } else {
          const fromRoster = this.demo!.header.roster.find((r) => r.id === this.povPlayerId);
          povPlayerName = fromRoster?.name ?? this.povPlayerId;
        }
      }
    }

    return {
      loaded,
      playing: this.playing,
      paused: loaded && !this.playing,
      currentTimeMs: this.currentTimeMs,
      durationMs: this.durationMs,
      progress01,
      currentFrameIndex: this.currentFrameIndex,
      frameCount,
      speed: this.speed,
      povPlayerId: this.povPlayerId,
      povPlayerName,
      povMode: this.povMode,
      cameraMode: toReplayCameraMode(this.povMode),
      sourceFormat: this.demo?.header.sourceFormat ?? 'dp3demo',
      mapName: this.demo?.header.mapName ?? '',
      mode: this.demo?.header.mode ?? 'ctf',
      markers: this.demo?.header.markers ?? [],
      ended: this.ended,
    };
  }

  onStateChange(cb: DemoPlayerListener): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  private getDecodedFrame(frameIndex: number): WorldSnapshot {
    const demo = this.demo!;
    const ctx = this.decodeCtx!;
    const a = this.slotA!;
    const b = this.slotB!;

    if (a.frameIndex === frameIndex && a.snapshot) return a.snapshot;
    if (b.frameIndex === frameIndex && b.snapshot) return b.snapshot;

    a.snapshot = decodeDemoFrameAt(demo, frameIndex, ctx, a.base);
    a.frameIndex = frameIndex;
    return a.snapshot;
  }

  private getAdjacentDecodedFrames(idxA: number, idxB: number): [WorldSnapshot, WorldSnapshot] {
    const demo = this.demo!;
    const ctx = this.decodeCtx!;
    let a = this.slotA!;
    let b = this.slotB!;

    // Already cached in exact order
    if (a.frameIndex === idxA && b.frameIndex === idxB && a.snapshot && b.snapshot) {
      return [a.snapshot, b.snapshot];
    }
    // Already cached in swapped order
    if (a.frameIndex === idxB && b.frameIndex === idxA && a.snapshot && b.snapshot) {
      this.slotA = b;
      this.slotB = a;
      return [b.snapshot, a.snapshot];
    }
    // Sliding forward by 1 tick: slotB holds idxA -> swap and decode ONLY idxB!
    if (b.frameIndex === idxA && b.snapshot) {
      this.slotA = b;
      this.slotB = a;
      a = this.slotA;
      b = this.slotB;
      b.snapshot = decodeDemoFrameAt(demo, idxB, ctx, b.base);
      b.frameIndex = idxB;
      return [a.snapshot!, b.snapshot];
    }
    // Sliding backward by 1 tick: slotA holds idxB -> swap and decode ONLY idxA!
    if (a.frameIndex === idxB && a.snapshot) {
      this.slotA = b;
      this.slotB = a;
      a = this.slotA;
      b = this.slotB;
      a.snapshot = decodeDemoFrameAt(demo, idxA, ctx, a.base);
      a.frameIndex = idxA;
      return [a.snapshot, b.snapshot!];
    }
    // Partial hit on slotA === idxA: decode ONLY idxB
    if (a.frameIndex === idxA && a.snapshot) {
      b.snapshot = decodeDemoFrameAt(demo, idxB, ctx, b.base);
      b.frameIndex = idxB;
      return [a.snapshot, b.snapshot];
    }
    // Partial hit on slotB === idxB: decode ONLY idxA
    if (b.frameIndex === idxB && b.snapshot) {
      a.snapshot = decodeDemoFrameAt(demo, idxA, ctx, a.base);
      a.frameIndex = idxA;
      return [a.snapshot, b.snapshot];
    }

    // Cache miss (random seek): decode both slots cleanly
    a.snapshot = decodeDemoFrameAt(demo, idxA, ctx, a.base);
    a.frameIndex = idxA;
    b.snapshot = decodeDemoFrameAt(demo, idxB, ctx, b.base);
    b.frameIndex = idxB;
    return [a.snapshot, b.snapshot];
  }

  private emitState(): void {
    if (this.listeners.size === 0) return;
    const state = this.getState();
    for (const cb of this.listeners) {
      cb(state);
    }
  }
}
