import type { TeamId, Vec3 } from '@dp3/bsp';
import type {
  FlagSnapshot,
  DroppedItemSnapshot,
  GameMode,
  HitZone,
  MarkerId,
  PlatSnapshot,
  PlayerSnapshot,
  ProjectileSnapshot,
  SmokeCloudSnapshot,
  WorldSnapshot,
} from '@dp3/sim';

/** Default rolling pre-elimination footage window (3.5 seconds). */
export const DEFAULT_BUFFER_MS = 3500;

/** Hard upper bound on circular ring slots (256 frames = 4.0 s @ 64 Hz). */
export const MAX_BUFFERED_FRAMES = 256;

/** Default pre-tag wall-clock playback segment (2.5 seconds). */
export const DEFAULT_PRE_TAG_MS = 2500;

/** Default post-tag impact hold duration (0.5 seconds). */
export const DEFAULT_POST_TAG_HOLD_MS = 500;

/** Default total wall-clock killcam playback duration (2500 + 500 = 3000 ms). */
export const DEFAULT_KILLCAM_DURATION_MS = DEFAULT_PRE_TAG_MS + DEFAULT_POST_TAG_HOLD_MS;

/** Default slow-motion playback scale for clarity (0.85×). */
export const DEFAULT_PLAYBACK_SCALE = 0.85;

/** Minimum buffered footage duration containing `killerId` required to launch killcam. */
export const MIN_KILLCAM_FOOTAGE_MS = 400;

export type KillcamCameraMode = 'firstperson' | 'chase';

export interface KillcamControllerOptions {
  /** Initial `cl_killcam` enable state (default `true`). */
  enabled?: boolean;
  /** Rolling ring buffer time window in milliseconds (default `3500`). */
  bufferMs?: number;
  /** Maximum circular ring slots (default `256`, capped to `MAX_BUFFERED_FRAMES`). */
  maxBufferedFrames?: number;
  /** Wall-clock duration playing pre-tag footage in ms (default `2500`). */
  preTagMs?: number;
  /** Wall-clock post-tag impact hold duration in ms (default `500`). */
  postTagHoldMs?: number;
  /** Playback time scale during pre-tag segment (default `0.85`). */
  playbackScale?: number;
  /** Minimum footage duration containing `killerId` required to trigger (default `400`). */
  minFootageMs?: number;
  /** Default camera mode when triggering killcam (default `'firstperson'`). */
  defaultCameraMode?: KillcamCameraMode;
}

export interface KillcamRecordGuard {
  alive?: boolean;
  isSpectator?: boolean;
  isPractice?: boolean;
  isReplay?: boolean;
  /** Optional local player ID used to auto-detect team switches inside `recordFrame()`. */
  localPlayerId?: string | null;
  /** Optional explicit local player team (`0` = spectator, `1..4` = active team) for auto-flush on team switch. */
  localTeam?: TeamId | 0 | null;
}

export interface KillcamTriggerOptions {
  killerId: string;
  victimId?: string;
  killerName: string;
  killerTeam: TeamId;
  marker: MarkerId;
  hitZone?: HitZone;
  triggerTimeMs?: number;
  cameraMode?: KillcamCameraMode;
  isSpectator?: boolean;
  isPractice?: boolean;
  isReplay?: boolean;
}

export interface KillcamFrameState {
  active: boolean;
  snapshot: WorldSnapshot | null;
  focusPlayerId: string | null;
  cameraMode: KillcamCameraMode;
  remainingMs: number;
  durationMs: number;
  progress01: number;
  killerName: string;
  killerTeam: TeamId | null;
  marker: MarkerId | null;
  hitZone: HitZone | null;
}

interface BufferedFrameSlot {
  timestampMs: number;
  snapshot: WorldSnapshot;
}

const TWO_PI = Math.PI * 2;
const TELEPORT_SNAP_DIST_SQ = 384 * 384;
const PROJECTILE_SNAP_DIST_SQ = 640 * 640;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** O(1) shortest-arc angle interpolation handling ±π wrap cleanly without spinning. */
export function lerpKillcamYaw(a: number, b: number, alpha01: number): number {
  const raw = b - a;
  const wrapped = ((((raw + Math.PI) % TWO_PI) + TWO_PI) % TWO_PI) - Math.PI;
  return a + wrapped * alpha01;
}

function distSq3(a: Vec3, b: Vec3): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const dz = b[2] - a[2];
  return dx * dx + dy * dy + dz * dz;
}

function copyPlayerInto(src: PlayerSnapshot, dst?: PlayerSnapshot): PlayerSnapshot {
  if (!dst) {
    return {
      ...src,
      origin: [src.origin[0], src.origin[1], src.origin[2]],
      velocity: [src.velocity[0], src.velocity[1], src.velocity[2]],
      co2Spares: src.co2Spares ? { ...src.co2Spares } : undefined,
    };
  }
  dst.id = src.id;
  dst.name = src.name;
  dst.isBot = src.isBot;
  dst.team = src.team;
  dst.alive = src.alive;
  dst.isSpectator = src.isSpectator;
  dst.origin[0] = src.origin[0];
  dst.origin[1] = src.origin[1];
  dst.origin[2] = src.origin[2];
  dst.velocity[0] = src.velocity[0];
  dst.velocity[1] = src.velocity[1];
  dst.velocity[2] = src.velocity[2];
  dst.yaw = src.yaw;
  dst.pitch = src.pitch;
  dst.ducked = src.ducked;
  dst.onGround = src.onGround;
  dst.jumpHeld = src.jumpHeld;
  dst.rampSliding = src.rampSliding;
  dst.crouchSliding = src.crouchSliding;
  dst.marker = src.marker;
  dst.barrel = src.barrel;
  dst.ammo = src.ammo;
  dst.hopperMax = src.hopperMax;
  dst.co2Percent = src.co2Percent;
  dst.co2Size = src.co2Size;
  if (src.co2Spares) {
    if (!dst.co2Spares) dst.co2Spares = { ...src.co2Spares };
    else {
      dst.co2Spares.g12 = src.co2Spares.g12;
      dst.co2Spares.oz7 = src.co2Spares.oz7;
      dst.co2Spares.oz12 = src.co2Spares.oz12;
      dst.co2Spares.oz20 = src.co2Spares.oz20;
    }
  } else {
    dst.co2Spares = undefined;
  }
  dst.noAir = src.noAir;
  dst.co2SwappingMs = src.co2SwappingMs;
  dst.eliminatedPose = src.eliminatedPose;
  dst.grenades = src.grenades;
  dst.smokeGrenades = src.smokeGrenades;
  dst.spectateMode = src.spectateMode;
  dst.spectateTargetId = src.spectateTargetId;
  dst.kills = src.kills;
  dst.deaths = src.deaths;
  dst.captures = src.captures;
  dst.returns = src.returns;
  dst.assists = src.assists;
  dst.streak = src.streak;
  dst.bestStreak = src.bestStreak;
  dst.pingMs = src.pingMs;
  dst.lastAckSeq = src.lastAckSeq;
  dst.carryingFlagId = src.carryingFlagId;
  dst.respawnMs = src.respawnMs;
  return dst;
}

function copyProjectileInto(src: ProjectileSnapshot, dst?: ProjectileSnapshot): ProjectileSnapshot {
  if (!dst) {
    return {
      ...src,
      origin: [src.origin[0], src.origin[1], src.origin[2]],
      velocity: [src.velocity[0], src.velocity[1], src.velocity[2]],
    };
  }
  dst.id = src.id;
  dst.ownerId = src.ownerId;
  dst.team = src.team;
  dst.color = src.color;
  dst.origin[0] = src.origin[0];
  dst.origin[1] = src.origin[1];
  dst.origin[2] = src.origin[2];
  dst.velocity[0] = src.velocity[0];
  dst.velocity[1] = src.velocity[1];
  dst.velocity[2] = src.velocity[2];
  dst.kind = src.kind;
  dst.fuseMs = src.fuseMs;
  return dst;
}

function copyDroppedItemInto(src: DroppedItemSnapshot, dst?: DroppedItemSnapshot): DroppedItemSnapshot {
  if (!dst) return { ...src, origin: [...src.origin], velocity: [...src.velocity] };
  dst.id = src.id;
  dst.kind = src.kind;
  dst.subtype = src.subtype;
  dst.team = src.team;
  dst.color = src.color;
  dst.yaw = src.yaw;
  dst.grounded = src.grounded;
  dst.ttlMs = src.ttlMs;
  for (let i = 0; i < 3; i++) {
    dst.origin[i] = src.origin[i];
    dst.velocity[i] = src.velocity[i];
  }
  return dst;
}

function copyFlagInto(src: FlagSnapshot, dst?: FlagSnapshot): FlagSnapshot {
  if (!dst) {
    return {
      ...src,
      origin: [src.origin[0], src.origin[1], src.origin[2]],
    };
  }
  dst.id = src.id;
  dst.team = src.team;
  dst.origin[0] = src.origin[0];
  dst.origin[1] = src.origin[1];
  dst.origin[2] = src.origin[2];
  dst.state = src.state;
  dst.carrierId = src.carrierId;
  return dst;
}

function copyPlatInto(src: PlatSnapshot, dst?: PlatSnapshot): PlatSnapshot {
  if (!dst) {
    return {
      ...src,
      origin: [src.origin[0], src.origin[1], src.origin[2]],
      mins: [src.mins[0], src.mins[1], src.mins[2]],
      maxs: [src.maxs[0], src.maxs[1], src.maxs[2]],
    };
  }
  dst.id = src.id;
  dst.modelIndex = src.modelIndex;
  dst.origin[0] = src.origin[0];
  dst.origin[1] = src.origin[1];
  dst.origin[2] = src.origin[2];
  dst.mins[0] = src.mins[0];
  dst.mins[1] = src.mins[1];
  dst.mins[2] = src.mins[2];
  dst.maxs[0] = src.maxs[0];
  dst.maxs[1] = src.maxs[1];
  dst.maxs[2] = src.maxs[2];
  dst.zOffset = src.zOffset;
  dst.state = src.state;
  return dst;
}

function copySmokeInto(src: SmokeCloudSnapshot, dst?: SmokeCloudSnapshot): SmokeCloudSnapshot {
  if (!dst) {
    return {
      ...src,
      origin: [src.origin[0], src.origin[1], src.origin[2]],
    };
  }
  dst.id = src.id;
  dst.origin[0] = src.origin[0];
  dst.origin[1] = src.origin[1];
  dst.origin[2] = src.origin[2];
  dst.radius = src.radius;
  dst.maxRadius = src.maxRadius;
  dst.remainingMs = src.remainingMs;
  dst.totalMs = src.totalMs;
  dst.team = src.team;
  dst.color = src.color;
  return dst;
}

function createEmptyWorldSnapshot(src: WorldSnapshot): WorldSnapshot {
  return {
    tick: src.tick,
    serverTimeMs: src.serverTimeMs,
    roomId: src.roomId,
    mapName: src.mapName,
    mapTitle: src.mapTitle,
    mode: src.mode,
    roundNumber: src.roundNumber,
    roundState: src.roundState,
    roundTimerMs: src.roundTimerMs,
    activeTeamCount: src.activeTeamCount,
    scores: { ...src.scores },
    teamColors: { ...src.teamColors },
    aliveCounts: src.aliveCounts ? { ...src.aliveCounts } : undefined,
    matchTimeRemainingMs: src.matchTimeRemainingMs,
    roundCountdownMs: src.roundCountdownMs,
    mvpId: src.mvpId,
    players: [],
    projectiles: [],
    flags: [],
    splats: [],
    grenadeEvents: [],
    smokeClouds: src.smokeClouds ? [] : undefined,
    plats: src.plats ? [] : undefined,
    droppedItems: src.droppedItems ? [] : undefined,
    doors: src.doors ? [] : undefined,
    breakables: src.breakables ? [] : undefined,
    shatterEvents: src.shatterEvents ? [] : undefined,
    shotEvents: src.shotEvents ? [] : undefined,
    matchOver: src.matchOver,
    voteState: null,
    kills: [],
    announcements: [],
    rooms: [],
    pickupMask: src.pickupMask ? src.pickupMask.slice() : undefined,
  };
}

function copyWorldSnapshotInto(src: WorldSnapshot, dst?: WorldSnapshot): WorldSnapshot {
  const out = dst ?? createEmptyWorldSnapshot(src);
  out.tick = src.tick;
  out.serverTimeMs = src.serverTimeMs;
  out.roomId = src.roomId;
  out.mapName = src.mapName;
  out.mapTitle = src.mapTitle;
  out.mode = src.mode;
  out.roundNumber = src.roundNumber;
  out.roundState = src.roundState;
  out.roundTimerMs = src.roundTimerMs;
  out.activeTeamCount = src.activeTeamCount;
  out.scores[1] = src.scores[1];
  out.scores[2] = src.scores[2];
  out.scores[3] = src.scores[3];
  out.scores[4] = src.scores[4];
  out.teamColors[1] = src.teamColors[1];
  out.teamColors[2] = src.teamColors[2];
  out.teamColors[3] = src.teamColors[3];
  out.teamColors[4] = src.teamColors[4];
  if (src.aliveCounts) {
    if (!out.aliveCounts) out.aliveCounts = { ...src.aliveCounts };
    else {
      out.aliveCounts[1] = src.aliveCounts[1];
      out.aliveCounts[2] = src.aliveCounts[2];
      out.aliveCounts[3] = src.aliveCounts[3];
      out.aliveCounts[4] = src.aliveCounts[4];
    }
  } else {
    out.aliveCounts = undefined;
  }
  out.matchTimeRemainingMs = src.matchTimeRemainingMs;
  out.roundCountdownMs = src.roundCountdownMs;
  out.mvpId = src.mvpId;
  out.matchOver = src.matchOver;

  // Pooled players copy (reuses existing slots to eliminate hot-loop GC)
  const pLen = src.players.length;
  out.players.length = pLen;
  for (let i = 0; i < pLen; i++) {
    out.players[i] = copyPlayerInto(src.players[i], out.players[i]);
  }

  // Pooled projectiles copy
  const prLen = src.projectiles.length;
  out.projectiles.length = prLen;
  for (let i = 0; i < prLen; i++) {
    out.projectiles[i] = copyProjectileInto(src.projectiles[i], out.projectiles[i]);
  }

  // Pooled flags copy
  const flLen = src.flags.length;
  out.flags.length = flLen;
  for (let i = 0; i < flLen; i++) {
    out.flags[i] = copyFlagInto(src.flags[i], out.flags[i]);
  }

  // Shallow-copied discrete frame event slices (small per-tick arrays)
  out.splats = src.splats.length > 0 ? src.splats.slice() : [];
  out.grenadeEvents = src.grenadeEvents.length > 0 ? src.grenadeEvents.slice() : [];
  out.kills = src.kills.length > 0 ? src.kills.slice() : [];
  out.announcements = src.announcements.length > 0 ? src.announcements.slice() : [];

  if (src.smokeClouds && src.smokeClouds.length > 0) {
    if (!out.smokeClouds) out.smokeClouds = [];
    out.smokeClouds.length = src.smokeClouds.length;
    for (let i = 0; i < src.smokeClouds.length; i++) {
      out.smokeClouds[i] = copySmokeInto(src.smokeClouds[i], out.smokeClouds[i]);
    }
  } else if (out.smokeClouds) {
    out.smokeClouds.length = 0;
  }

  if (src.plats && src.plats.length > 0) {
    if (!out.plats) out.plats = [];
    out.plats.length = src.plats.length;
    for (let i = 0; i < src.plats.length; i++) {
      out.plats[i] = copyPlatInto(src.plats[i], out.plats[i]);
    }
  } else if (out.plats) {
    out.plats.length = 0;
  }

  if (src.pickupMask) {
    if (!out.pickupMask) out.pickupMask = src.pickupMask.slice();
    else {
      out.pickupMask.length = src.pickupMask.length;
      for (let i = 0; i < src.pickupMask.length; i++) {
        out.pickupMask[i] = src.pickupMask[i];
      }
    }
  } else {
    out.pickupMask = undefined;
  }

  out.doors = src.doors;
  out.breakables = src.breakables;
  // The decoder reuses the live item array and its vectors on the next packet.
  if (src.droppedItems) {
    const items = out.droppedItems ??= [];
    items.length = src.droppedItems.length;
    for (let i = 0; i < items.length; i++) {
      items[i] = copyDroppedItemInto(src.droppedItems[i], items[i]);
    }
  } else {
    out.droppedItems = undefined;
  }
  out.shotEvents = src.shotEvents;
  out.shatterEvents = src.shatterEvents;
  return out;
}

function snapshotContainsPlayer(snap: WorldSnapshot, playerId: string): boolean {
  const players = snap.players;
  for (let i = 0; i < players.length; i++) {
    if (players[i].id === playerId) return true;
  }
  return false;
}

/**
 * Lightweight, zero-GC-friendly 3-Second Instant Killcam controller.
 *
 * - Captures a rolling `3.5 s` ring buffer of pooled `WorldSnapshot`s (`<= 256` frames) while alive.
 * - On elimination, freezes a `3.0 s` playback window (`2500 ms` pre-tag at `0.85×` clarity +
 *   `500 ms` post-tag impact hold) focused on `killerId` with smooth linear position and
 *   shortest-arc yaw interpolation across 64 Hz frames.
 * - Supports instant `[Space]` skip, automatic respawn/match-end cancellation, and `cl_killcam` toggle.
 */
export class KillcamController {
  private enabled: boolean;
  private readonly bufferMs: number;
  private readonly maxBufferedFrames: number;
  private readonly preTagMs: number;
  private readonly postTagHoldMs: number;
  private readonly durationMs: number;
  private readonly playbackScale: number;
  private readonly minFootageMs: number;
  private readonly defaultCameraMode: KillcamCameraMode;

  // Fixed-capacity pooled circular ring buffer
  private readonly ring: (BufferedFrameSlot | undefined)[];
  private ringHead = 0;
  private ringCount = 0;
  private lastRecordedTs = -Infinity;

  // Active context tracking so map/mode/round/team transitions auto-cancel killcam & flush stale buffer
  private trackedMapName: string | null = null;
  private trackedMode: GameMode | null = null;
  private trackedRoundNumber: number | null = null;
  private trackedLocalTeam: TeamId | 0 | null = null;

  // Active frozen killcam playback state
  private active = false;
  private readonly clipFrames: BufferedFrameSlot[] = [];
  private clipStartTs = 0;
  private clipEndTs = 0;
  private elapsedMs = 0;
  private focusPlayerId: string | null = null;
  private cameraMode: KillcamCameraMode;
  private killerName = '';
  private killerTeam: TeamId | null = null;
  private marker: MarkerId | null = null;
  private hitZone: HitZone | null = null;

  // Lookup scratch maps for O(1) player/projectile/flag/plat matching during interpolation
  private readonly otherPlayers = new Map<string, PlayerSnapshot>();
  private readonly projMapB = new Map<number, ProjectileSnapshot>();
  private readonly flagMapB = new Map<string, FlagSnapshot>();
  private readonly platMapB = new Map<string, PlatSnapshot>();

  constructor(options: KillcamControllerOptions = {}) {
    this.enabled = options.enabled ?? true;
    this.bufferMs =
      typeof options.bufferMs === 'number' && Number.isFinite(options.bufferMs) && options.bufferMs >= 500
        ? options.bufferMs
        : DEFAULT_BUFFER_MS;
    this.maxBufferedFrames = clamp(
      Math.round(options.maxBufferedFrames ?? MAX_BUFFERED_FRAMES),
      8,
      MAX_BUFFERED_FRAMES,
    );
    this.preTagMs =
      typeof options.preTagMs === 'number' && Number.isFinite(options.preTagMs) && options.preTagMs >= 200
        ? options.preTagMs
        : DEFAULT_PRE_TAG_MS;
    this.postTagHoldMs =
      typeof options.postTagHoldMs === 'number' && Number.isFinite(options.postTagHoldMs) && options.postTagHoldMs >= 0
        ? options.postTagHoldMs
        : DEFAULT_POST_TAG_HOLD_MS;
    this.durationMs = this.preTagMs + this.postTagHoldMs;
    this.playbackScale =
      typeof options.playbackScale === 'number' &&
      Number.isFinite(options.playbackScale) &&
      options.playbackScale > 0.1 &&
      options.playbackScale <= 2
        ? options.playbackScale
        : DEFAULT_PLAYBACK_SCALE;
    this.minFootageMs =
      typeof options.minFootageMs === 'number' && Number.isFinite(options.minFootageMs) && options.minFootageMs >= 0
        ? options.minFootageMs
        : MIN_KILLCAM_FOOTAGE_MS;
    this.defaultCameraMode = options.defaultCameraMode ?? 'firstperson';
    this.cameraMode = this.defaultCameraMode;
    this.ring = new Array<BufferedFrameSlot | undefined>(this.maxBufferedFrames);
  }

  setEnabled(enabled: boolean): void {
    this.enabled = Boolean(enabled);
    if (!this.enabled && this.active) {
      this.exitPlayback();
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  isActive(): boolean {
    return this.active;
  }

  getBufferedCount(): number {
    return this.ringCount;
  }

  setCameraMode(mode: KillcamCameraMode): void {
    if (mode === 'firstperson' || mode === 'chase') {
      this.cameraMode = mode;
    }
  }

  private clearRing(): void {
    this.ringHead = 0;
    this.ringCount = 0;
    this.lastRecordedTs = -Infinity;
  }

  private clearTrackedContext(): void {
    this.trackedMapName = null;
    this.trackedMode = null;
    this.trackedRoundNumber = null;
    this.trackedLocalTeam = null;
  }

  private resolveGuardLocalTeam(
    snapshot: WorldSnapshot,
    guard?: KillcamRecordGuard,
  ): TeamId | 0 | null {
    if (!guard) return null;
    if (
      guard.localTeam === 0 ||
      guard.localTeam === 1 ||
      guard.localTeam === 2 ||
      guard.localTeam === 3 ||
      guard.localTeam === 4
    ) {
      return guard.localTeam;
    }
    if (guard.localPlayerId && Array.isArray(snapshot.players)) {
      for (let i = 0; i < snapshot.players.length; i++) {
        const p = snapshot.players[i];
        if (p && p.id === guard.localPlayerId) {
          return p.isSpectator ? 0 : p.team;
        }
      }
    }
    return null;
  }

  private detectAndFlushContextTransition(
    snapshot: WorldSnapshot,
    guard?: KillcamRecordGuard,
  ): boolean {
    const nextMap = typeof snapshot.mapName === 'string' ? snapshot.mapName : null;
    const nextMode = snapshot.mode ?? null;
    const nextRound =
      typeof snapshot.roundNumber === 'number' && Number.isFinite(snapshot.roundNumber)
        ? snapshot.roundNumber
        : null;
    const nextTeam = this.resolveGuardLocalTeam(snapshot, guard);

    const mapChanged =
      this.trackedMapName !== null && nextMap !== null && nextMap !== this.trackedMapName;
    const modeChanged =
      this.trackedMode !== null && nextMode !== null && nextMode !== this.trackedMode;
    const roundChanged =
      this.trackedRoundNumber !== null && nextRound !== null && nextRound !== this.trackedRoundNumber;
    const teamChanged =
      this.trackedLocalTeam !== null && nextTeam !== null && nextTeam !== this.trackedLocalTeam;

    if (mapChanged || modeChanged || roundChanged || teamChanged) {
      this.exitPlayback();
      this.clearRing();
      this.trackedMapName = nextMap;
      this.trackedMode = nextMode;
      this.trackedRoundNumber = nextRound;
      this.trackedLocalTeam = nextTeam;
      return true;
    }

    if (this.trackedMapName === null && nextMap !== null) this.trackedMapName = nextMap;
    if (this.trackedMode === null && nextMode !== null) this.trackedMode = nextMode;
    if (this.trackedRoundNumber === null && nextRound !== null) this.trackedRoundNumber = nextRound;
    if (this.trackedLocalTeam === null && nextTeam !== null) this.trackedLocalTeam = nextTeam;
    return false;
  }

  private exitPlayback(): void {
    this.active = false;
    this.clipFrames.length = 0;
    this.elapsedMs = 0;
    this.focusPlayerId = null;
    this.killerName = '';
    this.killerTeam = null;
    this.marker = null;
    this.hitZone = null;
  }

  /**
   * Records a live `WorldSnapshot` into the rolling `3.5 s` pooled ring buffer.
   * Automatically detects map, mode, round, or local-team transitions (even mid-killcam!)
   * and flushes stale pre-switch frames so footage never leaks across contexts.
   * Silently skips when disabled, during active killcam playback, or when guard flags indicate
   * dead / spectator / practice / replay state.
   */
  recordFrame(
    snapshot: WorldSnapshot,
    nowMs?: number,
    guard?: KillcamRecordGuard,
  ): boolean {
    if (!snapshot || !Array.isArray(snapshot.players)) return false;

    // Always inspect context transitions even while a killcam is active so map/mode/round/team
    // switches immediately cancel playback and flush stale pre-switch frames!
    this.detectAndFlushContextTransition(snapshot, guard);

    if (!this.enabled || this.active) return false;
    if (guard) {
      if (guard.alive === false || guard.isSpectator || guard.isPractice || guard.isReplay) {
        return false;
      }
    }

    const ts =
      typeof nowMs === 'number' && Number.isFinite(nowMs)
        ? nowMs
        : Number.isFinite(snapshot.serverTimeMs)
          ? snapshot.serverTimeMs
          : 0;

    // Reset ring cleanly if server clock jumped backward (map change / reconnect)
    if (this.ringCount > 0 && ts < this.lastRecordedTs - 1000) {
      this.clearRing();
    }
    if (this.ringCount > 0 && ts < this.lastRecordedTs) {
      return false;
    }

    let writeIdx: number;
    if (this.ringCount < this.maxBufferedFrames) {
      writeIdx = (this.ringHead + this.ringCount) % this.maxBufferedFrames;
      this.ringCount += 1;
    } else {
      writeIdx = this.ringHead;
      this.ringHead = (this.ringHead + 1) % this.maxBufferedFrames;
    }

    const existing = this.ring[writeIdx];
    if (existing) {
      existing.timestampMs = ts;
      copyWorldSnapshotInto(snapshot, existing.snapshot);
    } else {
      this.ring[writeIdx] = {
        timestampMs: ts,
        snapshot: copyWorldSnapshotInto(snapshot),
      };
    }
    this.lastRecordedTs = ts;

    // Evict frames strictly older than the rolling `bufferMs` window
    const minAllowedTs = ts - this.bufferMs;
    while (this.ringCount > 1) {
      const oldest = this.ring[this.ringHead];
      if (!oldest || oldest.timestampMs >= minAllowedTs) break;
      this.ringHead = (this.ringHead + 1) % this.maxBufferedFrames;
      this.ringCount -= 1;
    }

    return true;
  }

  /**
   * Freezes a 3-second (`2500 ms` pre-tag at `0.85×` + `500 ms` post-tag hold) killcam replay
   * focused on `killerId`. Returns `false` cleanly on disabled, self-elim, spectator, practice,
   * replay, or insufficient (`< 400 ms`) buffered footage containing `killerId`.
   */
  triggerKillcam(opts: KillcamTriggerOptions): boolean {
    if (!this.enabled) return false;
    if (opts.isSpectator || opts.isPractice || opts.isReplay) return false;
    const killerId = typeof opts.killerId === 'string' ? opts.killerId.trim() : '';
    if (!killerId) return false;
    if (opts.victimId && opts.victimId === killerId) return false;
    if (this.ringCount < 2) return false;

    const latestSlot = this.ring[(this.ringHead + this.ringCount - 1) % this.maxBufferedFrames];
    if (!latestSlot) return false;

    const targetEndTs =
      typeof opts.triggerTimeMs === 'number' && Number.isFinite(opts.triggerTimeMs)
        ? Math.min(opts.triggerTimeMs, latestSlot.timestampMs)
        : latestSlot.timestampMs;

    // Measure available footage containing `killerId` up to `targetEndTs`
    let firstKillerTs = Infinity;
    let lastKillerTs = -Infinity;
    let killerFrameCount = 0;

    for (let i = 0; i < this.ringCount; i++) {
      const slot = this.ring[(this.ringHead + i) % this.maxBufferedFrames];
      if (!slot || slot.timestampMs > targetEndTs) continue;
      if (snapshotContainsPlayer(slot.snapshot, killerId)) {
        if (slot.timestampMs < firstKillerTs) firstKillerTs = slot.timestampMs;
        if (slot.timestampMs > lastKillerTs) lastKillerTs = slot.timestampMs;
        killerFrameCount += 1;
      }
    }

    if (killerFrameCount < 2 || lastKillerTs - firstKillerTs < this.minFootageMs) {
      return false;
    }

    const desiredFootageSpanMs = this.preTagMs * this.playbackScale;
    const clipEndTs = lastKillerTs;
    const clipStartTs = Math.max(firstKillerTs, clipEndTs - desiredFootageSpanMs);

    // Freeze an immutable playback slice covering `[clipStartTs..clipEndTs]` (plus 1 anchor frame <= clipStartTs)
    this.clipFrames.length = 0;
    let anchorBeforeStart: BufferedFrameSlot | null = null;
    for (let i = 0; i < this.ringCount; i++) {
      const slot = this.ring[(this.ringHead + i) % this.maxBufferedFrames];
      if (!slot || slot.timestampMs > clipEndTs) continue;
      if (slot.timestampMs < clipStartTs) {
        anchorBeforeStart = slot;
        continue;
      }
      if (anchorBeforeStart && this.clipFrames.length === 0 && slot.timestampMs > clipStartTs) {
        this.clipFrames.push({
          timestampMs: anchorBeforeStart.timestampMs,
          snapshot: copyWorldSnapshotInto(anchorBeforeStart.snapshot),
        });
        anchorBeforeStart = null;
      }
      this.clipFrames.push({
        timestampMs: slot.timestampMs,
        snapshot: copyWorldSnapshotInto(slot.snapshot),
      });
    }

    if (this.clipFrames.length < 2) {
      this.clipFrames.length = 0;
      return false;
    }

    this.active = true;
    this.clipStartTs = clipStartTs;
    this.clipEndTs = clipEndTs;
    this.elapsedMs = 0;
    this.focusPlayerId = killerId;
    this.cameraMode = opts.cameraMode ?? this.defaultCameraMode;
    this.killerName = opts.killerName || killerId;
    this.killerTeam = opts.killerTeam;
    this.marker = opts.marker;
    this.hitZone = opts.hitZone ?? null;
    return true;
  }

  private sampleClipAt(simTimeMs: number): WorldSnapshot | null {
    const len = this.clipFrames.length;
    if (len === 0) return null;

    const first = this.clipFrames[0];
    const last = this.clipFrames[len - 1];
    if (len === 1 || simTimeMs <= first.timestampMs) {
      const out = copyWorldSnapshotInto(first.snapshot);
      out.serverTimeMs = first.timestampMs;
      return out;
    }
    if (simTimeMs >= last.timestampMs) {
      const out = copyWorldSnapshotInto(last.snapshot);
      out.serverTimeMs = last.timestampMs;
      return out;
    }

    // Binary search for highest frame index with timestampMs <= simTimeMs
    let lo = 0;
    let hi = len - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if (this.clipFrames[mid].timestampMs <= simTimeMs) lo = mid;
      else hi = mid - 1;
    }
    const frameA = this.clipFrames[lo];
    const frameB = this.clipFrames[Math.min(len - 1, lo + 1)];
    const span = frameB.timestampMs - frameA.timestampMs;
    const alpha = span > 1e-3 ? clamp((simTimeMs - frameA.timestampMs) / span, 0, 1) : 0;

    return this.interpolateSnapshots(frameA.snapshot, frameB.snapshot, alpha, simTimeMs);
  }

  private interpolateSnapshots(
    a: WorldSnapshot,
    b: WorldSnapshot,
    alpha: number,
    simTimeMs: number,
  ): WorldSnapshot {
    const base = alpha < 0.5 ? a : b;
    const out = copyWorldSnapshotInto(base);
    out.serverTimeMs = simTimeMs;

    // 1. Players: linear position/velocity + shortest-arc yaw interpolation (snap on teleports)
    // Keep the chosen frame's exact roster. Only blend movement for the same life.
    this.otherPlayers.clear();
    for (const p of (base === a ? b : a).players) this.otherPlayers.set(p.id, p);
    for (let i = 0; i < out.players.length; i++) {
      const dst = out.players[i];
      const other = this.otherPlayers.get(dst.id);
      if (!other || other.alive !== dst.alive || other.isSpectator !== dst.isSpectator) continue;
      const pa = base === a ? base.players[i] : other;
      const pb = base === b ? base.players[i] : other;
      if (distSq3(pa.origin, pb.origin) <= TELEPORT_SNAP_DIST_SQ) {
        dst.origin[0] = pa.origin[0] + (pb.origin[0] - pa.origin[0]) * alpha;
        dst.origin[1] = pa.origin[1] + (pb.origin[1] - pa.origin[1]) * alpha;
        dst.origin[2] = pa.origin[2] + (pb.origin[2] - pa.origin[2]) * alpha;
        dst.velocity[0] = pa.velocity[0] + (pb.velocity[0] - pa.velocity[0]) * alpha;
        dst.velocity[1] = pa.velocity[1] + (pb.velocity[1] - pa.velocity[1]) * alpha;
        dst.velocity[2] = pa.velocity[2] + (pb.velocity[2] - pa.velocity[2]) * alpha;
        dst.yaw = lerpKillcamYaw(pa.yaw, pb.yaw, alpha);
        dst.pitch = pa.pitch + (pb.pitch - pa.pitch) * alpha;
      }
    }

    // 2. Projectiles: linear interpolation when matched by ID within non-teleport distance
    this.projMapB.clear();
    for (let i = 0; i < b.projectiles.length; i++) {
      this.projMapB.set(b.projectiles[i].id, b.projectiles[i]);
    }
    out.projectiles.length = a.projectiles.length;
    for (let i = 0; i < a.projectiles.length; i++) {
      const pra = a.projectiles[i];
      const prb = this.projMapB.get(pra.id);
      const dst = copyProjectileInto(alpha < 0.5 ? pra : (prb ?? pra), out.projectiles[i]);
      out.projectiles[i] = dst;
      if (prb && distSq3(pra.origin, prb.origin) <= PROJECTILE_SNAP_DIST_SQ) {
        dst.origin[0] = pra.origin[0] + (prb.origin[0] - pra.origin[0]) * alpha;
        dst.origin[1] = pra.origin[1] + (prb.origin[1] - pra.origin[1]) * alpha;
        dst.origin[2] = pra.origin[2] + (prb.origin[2] - pra.origin[2]) * alpha;
        dst.velocity[0] = pra.velocity[0] + (prb.velocity[0] - pra.velocity[0]) * alpha;
        dst.velocity[1] = pra.velocity[1] + (prb.velocity[1] - pra.velocity[1]) * alpha;
        dst.velocity[2] = pra.velocity[2] + (prb.velocity[2] - pra.velocity[2]) * alpha;
      }
    }

    // 3. Flags: smooth carried flag interpolation
    this.flagMapB.clear();
    for (let i = 0; i < b.flags.length; i++) {
      this.flagMapB.set(b.flags[i].id, b.flags[i]);
    }
    out.flags.length = a.flags.length;
    for (let i = 0; i < a.flags.length; i++) {
      const fa = a.flags[i];
      const fb = this.flagMapB.get(fa.id);
      const dst = copyFlagInto(alpha < 0.5 ? fa : (fb ?? fa), out.flags[i]);
      out.flags[i] = dst;
      if (fb && distSq3(fa.origin, fb.origin) <= TELEPORT_SNAP_DIST_SQ) {
        dst.origin[0] = fa.origin[0] + (fb.origin[0] - fa.origin[0]) * alpha;
        dst.origin[1] = fa.origin[1] + (fb.origin[1] - fa.origin[1]) * alpha;
        dst.origin[2] = fa.origin[2] + (fb.origin[2] - fa.origin[2]) * alpha;
      }
    }

    // 4. Moving platforms (`func_plat`)
    if (a.plats && b.plats && a.plats.length > 0) {
      this.platMapB.clear();
      for (let i = 0; i < b.plats.length; i++) {
        this.platMapB.set(b.plats[i].id, b.plats[i]);
      }
      if (!out.plats) out.plats = [];
      out.plats.length = a.plats.length;
      for (let i = 0; i < a.plats.length; i++) {
        const pla = a.plats[i];
        const plb = this.platMapB.get(pla.id);
        const dst = copyPlatInto(alpha < 0.5 ? pla : (plb ?? pla), out.plats[i]);
        out.plats[i] = dst;
        if (plb) {
          dst.zOffset = pla.zOffset + (plb.zOffset - pla.zOffset) * alpha;
        }
      }
    }

    return out;
  }

  private buildInactiveState(): KillcamFrameState {
    return {
      active: false,
      snapshot: null,
      focusPlayerId: null,
      cameraMode: this.cameraMode,
      remainingMs: 0,
      durationMs: this.durationMs,
      progress01: 0,
      killerName: '',
      killerTeam: null,
      marker: null,
      hitZone: null,
    };
  }

  /**
   * Advances killcam playback by `dtMs` milliseconds (wall-clock time).
   * Plays `preTagMs` (`2500 ms`) at `0.85×` speed leading into the fatal shot, holds `postTagHoldMs`
   * (`500 ms`) on the impact frame, and auto-exits cleanly once `remainingMs <= 0`.
   */
  step(dtMs: number): KillcamFrameState {
    if (!this.active) {
      return this.buildInactiveState();
    }

    const safeDt = Number.isFinite(dtMs) && dtMs > 0 ? dtMs : 0;
    this.elapsedMs += safeDt;

    const remainingMs = Math.max(0, this.durationMs - this.elapsedMs);
    if (remainingMs <= 0) {
      this.exitPlayback();
      return this.buildInactiveState();
    }

    const preElapsed = Math.min(this.elapsedMs, this.preTagMs);
    const simTimeMs = Math.min(this.clipEndTs, this.clipStartTs + preElapsed * this.playbackScale);
    const snapshot = this.sampleClipAt(simTimeMs);
    const progress01 = this.durationMs > 0 ? clamp(this.elapsedMs / this.durationMs, 0, 1) : 1;

    return {
      active: true,
      snapshot,
      focusPlayerId: this.focusPlayerId,
      cameraMode: this.cameraMode,
      remainingMs,
      durationMs: this.durationMs,
      progress01,
      killerName: this.killerName,
      killerTeam: this.killerTeam,
      marker: this.marker,
      hitZone: this.hitZone,
    };
  }

  /** Returns current killcam state without advancing playback time. */
  getState(): KillcamFrameState {
    if (!this.active) {
      return this.buildInactiveState();
    }
    const remainingMs = Math.max(0, this.durationMs - this.elapsedMs);
    const preElapsed = Math.min(this.elapsedMs, this.preTagMs);
    const simTimeMs = Math.min(this.clipEndTs, this.clipStartTs + preElapsed * this.playbackScale);
    const snapshot = this.sampleClipAt(simTimeMs);
    return {
      active: true,
      snapshot,
      focusPlayerId: this.focusPlayerId,
      cameraMode: this.cameraMode,
      remainingMs,
      durationMs: this.durationMs,
      progress01: this.durationMs > 0 ? clamp(this.elapsedMs / this.durationMs, 0, 1) : 1,
      killerName: this.killerName,
      killerTeam: this.killerTeam,
      marker: this.marker,
      hitZone: this.hitZone,
    };
  }

  /** Instant cancel on `[Space]` skip key. */
  skip(): void {
    if (this.active) {
      this.exitPlayback();
    }
  }

  /** Auto-cancels killcam and flushes pre-death footage when the local player respawns. */
  notifyRespawn(): void {
    this.exitPlayback();
    this.clearRing();
  }

  /** Cancels active killcam and flushes rolling buffer on map change. */
  notifyMapSwitch(): void {
    this.exitPlayback();
    this.clearRing();
    this.clearTrackedContext();
  }

  /** Cancels active killcam and flushes rolling buffer on game mode change. */
  notifyModeSwitch(): void {
    this.exitPlayback();
    this.clearRing();
    this.clearTrackedContext();
  }

  /** Cancels active killcam and flushes rolling buffer on round reset / new round. */
  notifyRoundReset(): void {
    this.exitPlayback();
    this.clearRing();
    this.clearTrackedContext();
  }

  /** Cancels active killcam and flushes rolling buffer when local player switches teams. */
  notifyTeamSwitch(): void {
    this.exitPlayback();
    this.clearRing();
    this.clearTrackedContext();
  }

  /** Auto-cancels killcam and resets buffer on match completion / map switch. */
  notifyMatchEnd(): void {
    this.exitPlayback();
    this.clearRing();
    this.clearTrackedContext();
  }

  /** Full reset: cancels active playback and empties the rolling ring buffer. */
  reset(): void {
    this.exitPlayback();
    this.clearRing();
    this.clearTrackedContext();
  }
}
