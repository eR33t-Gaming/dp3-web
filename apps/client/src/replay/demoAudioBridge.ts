import {
  getTeamScore,
  type FlagSnapshot,
  type MarkerId,
  type PlayerSnapshot,
  type SplatSurface,
  type WorldSnapshot,
} from '@dp3/sim';
import type { DemoMarker } from './demoFormat.js';
import type { ReplayPovMode } from './demoPlayer.js';

/** Default timeline jump delta (ms) treated as a scrub/seek rather than continuous playback. */
export const DEFAULT_SEEK_JUMP_THRESHOLD_MS = 450;

/** Default per-step cap on local POV gunfire cues to prevent bursts on dense ticks. */
export const DEFAULT_MAX_SHOTS_PER_TICK = 4;

/** Default per-step cap on 3D spatial paint splat cues. */
export const DEFAULT_MAX_SPLATS_PER_TICK = 3;

/** Default per-step cap on 3D spatial grenade pop/bounce cues. */
export const DEFAULT_MAX_GRENADES_PER_TICK = 2;

/** Default horizontal stride distance (meters) between subtle POV footsteps. */
export const DEFAULT_FOOTSTEP_STRIDE_METERS = 2.6;

/** Minimum spacing (ms) between consecutive POV footsteps across 0.25x-2x playback speeds. */
export const DEFAULT_MIN_FOOTSTEP_SPACING_MS = 180;

/** Synthetic listener ID passed to `playBallistics` in Free Cam so every player's shots spatialize. */
export const FREE_CAM_AUDIO_LISTENER_ID = '__freecam__';

const Q2_TO_METERS = 1 / 32;
const POV_TELEPORT_DIST_Q2_SQ = 160 * 160;
const MIN_LANDING_IMPACT_UPS = 32; // 1.0 m/s downward impact velocity

/**
 * Coordinates in Three.js right-handed Y-up meters (`[x/32, z/32, -y/32]`),
 * structurally identical to `SoundEngine`'s `AudioVec3` with zero imports from `audio/**`.
 */
export type DemoAudioVec3 =
  | { readonly x: number; readonly y: number; readonly z: number }
  | readonly [number, number, number];

/** Structurally identical to `SoundEngine`'s `FootstepSurface` (`AUDIO_DIFF = 0`). */
export type DemoFootstepSurface =
  | 'snow'
  | 'grass'
  | 'metal'
  | 'wood'
  | 'asphalt'
  | 'sand'
  | 'default';

/** Structurally identical to `SoundEngine`'s `SplatSurface`. */
export type DemoSplatSurface = SplatSurface;

export type DemoFlagCueKind = 'grab' | 'capture' | 'return';
export type DemoPickupSoundKind = 'marker' | 'barrel' | 'ammo' | 'co2' | 'hopper' | 'grenade';

/**
 * Duck-typed sink interface matching Astra's `SoundEngine` public API 1:1 with zero casts
 * and zero audio-module imports.
 */
export interface DemoAudioSink {
  playBallistics?(snap: WorldSnapshot, localPlayerId: string | null, alive: boolean): void;
  playMarkerShot?(
    marker: MarkerId,
    gainLevel?: number,
    posThree?: DemoAudioVec3,
    origin?: 'projectile' | 'muzzle',
  ): void;
  playSplat?(
    isPlayerHit: boolean,
    distanceMeters: number,
    posThree?: DemoAudioVec3,
    surface?: DemoSplatSurface,
  ): void;
  playHitConfirm?(isElimination?: boolean): void;
  playFlagCue?(kind?: DemoFlagCueKind): void;
  playGrenadePop?(posThree?: DemoAudioVec3): void;
  playGrenadeBounce?(posThree?: DemoAudioVec3): void;
  playFootstep?(
    surface: DemoFootstepSurface,
    crouchSlide?: boolean,
    posThree?: DemoAudioVec3,
  ): void;
  playLanding?(impactSpeed: number): void;
  playPickup?(kind?: DemoPickupSoundKind, marker?: MarkerId): void;
  setMapAmbience?(mapName: string, entityOverlay?: string): void;
}

export interface DemoAudioStepContext {
  snap: WorldSnapshot;
  currentTimeMs: number;
  playing: boolean;
  playbackRate?: number;
  povPlayerId: string | null;
  povMode: ReplayPovMode;
  markers?: readonly DemoMarker[];
  listenerPosQ2?: readonly [number, number, number];
}

export interface DemoAudioBridgeOptions {
  seekJumpThresholdMs?: number;
  maxShotsPerTick?: number;
  maxSplatsPerTick?: number;
  maxGrenadesPerTick?: number;
  footstepStrideMeters?: number;
  minFootstepSpacingMs?: number;
}

/** Converts Quake 2 Z-up world units into Three.js Y-up audio meters in-place (zero allocs). */
export function q2ToThreeAudioMeters(
  originQ2: readonly [number, number, number],
  out: [number, number, number],
): [number, number, number] {
  out[0] = originQ2[0] * Q2_TO_METERS;
  out[1] = originQ2[2] * Q2_TO_METERS;
  out[2] = -originQ2[1] * Q2_TO_METERS;
  return out;
}

/** Maps a DP2 map slug to a valid `SoundEngine` `FootstepSurface`. */
export function inferDemoFootstepSurface(mapName: string | undefined | null): DemoFootstepSurface {
  const k = (mapName ?? '').toLowerCase();
  if (k.includes('pbcup') || k.includes('snow') || k.includes('arctic') || k.includes('ice')) {
    return 'snow';
  }
  if (
    k.includes('castle') ||
    k.includes('propaint') ||
    k.includes('wood') ||
    k.includes('fort') ||
    k.includes('shazam')
  ) {
    return 'wood';
  }
  if (
    k.includes('blitz') ||
    k.includes('midnight') ||
    k.includes('grass') ||
    k.includes('airtime') ||
    k.includes('field')
  ) {
    return 'grass';
  }
  if (k.includes('sand') || k.includes('desert') || k.includes('egypt')) return 'sand';
  if (k.includes('metal') || k.includes('ware') || k.includes('factory')) return 'metal';
  if (k.includes('urban') || k.includes('street') || k.includes('asphalt')) return 'asphalt';
  return 'default';
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function findPlayerById(
  players: readonly PlayerSnapshot[],
  id: string | null,
): PlayerSnapshot | null {
  if (!id) return null;
  for (let i = 0; i < players.length; i++) {
    if (players[i].id === id) return players[i];
  }
  return null;
}

function maxEventId(events: readonly { id: number }[] | undefined): number {
  if (!events || events.length === 0) return -1;
  let maxId = -1;
  for (let i = 0; i < events.length; i++) {
    if (events[i].id > maxId) maxId = events[i].id;
  }
  return maxId;
}

/**
 * Pure, headless-testable Replay Audio Bridge driving `SoundEngine` strictly via its public API.
 *
 * - Mutes cleanly on pause, initial baseline seed, backward scrubs, and large seek jumps (`> 450 ms`),
 *   bumping `seekEpoch` on a reused shallow proxy frame so `SnapshotBallistics` resets automatically
 *   after any backward seek without modifying the core audio engine.
 * - Routes POV local gunfire (`playMarkerShot`), remote 3D ballistics & whizzes (`playBallistics`),
 *   3D spatial splats + hit confirms, grenade pops/bounces, flag cues (state transitions + demo markers),
 *   and speed-safe POV footsteps & landings.
 */
export class DemoAudioBridge {
  private sink: DemoAudioSink | null;
  private readonly seekJumpThresholdMs: number;
  private readonly maxShotsPerTick: number;
  private readonly maxSplatsPerTick: number;
  private readonly maxGrenadesPerTick: number;
  private readonly footstepStrideMeters: number;
  private readonly minFootstepSpacingMs: number;

  // Baseline & seek-epoch state
  private hasBaseline = false;
  private pendingSeek = false;
  private seekEpoch = 0;
  private lastTimeMs = -Infinity;
  private lastMapName = '';
  private lastAmbienceMapName = '';

  // High-water event IDs
  private lastShotId = -1;
  private lastSplatId = -1;
  private lastGrenadeId = -1;

  // Flag & score state baselines
  private readonly prevFlagStates = new Map<string, FlagSnapshot['state']>();
  private readonly prevScores: [number, number, number, number] = [0, 0, 0, 0];

  // POV footstep & landing trackers
  private lastPovId: string | null = null;
  private hasPrevPovPose = false;
  private prevPovX = 0;
  private prevPovY = 0;
  private prevPovOnGround = true;
  private prevPovMinAirVz = 0;
  private povStrideAccumM = 0;
  private lastFootstepSimMs = -Infinity;

  // Pre-allocated shallow proxy frame & cached seek-epoch roomId (zero steady-state allocations!)
  private routedSnap: WorldSnapshot | null = null;
  private cachedBaseRoomId = '';
  private cachedEpochForRoom = -1;
  private cachedRoutedRoomId = '';

  // 8-slot pre-allocated Three.js audio meter tuple pool (zero steady-state allocations!)
  private readonly posPool: [number, number, number][] = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  private posPoolIdx = 0;

  constructor(sink: DemoAudioSink | null, options: DemoAudioBridgeOptions = {}) {
    this.sink = sink;
    this.seekJumpThresholdMs =
      typeof options.seekJumpThresholdMs === 'number' &&
      Number.isFinite(options.seekJumpThresholdMs) &&
      options.seekJumpThresholdMs >= 50
        ? options.seekJumpThresholdMs
        : DEFAULT_SEEK_JUMP_THRESHOLD_MS;
    this.maxShotsPerTick = clamp(
      Math.round(options.maxShotsPerTick ?? DEFAULT_MAX_SHOTS_PER_TICK),
      0,
      32,
    );
    this.maxSplatsPerTick = clamp(
      Math.round(options.maxSplatsPerTick ?? DEFAULT_MAX_SPLATS_PER_TICK),
      0,
      32,
    );
    this.maxGrenadesPerTick = clamp(
      Math.round(options.maxGrenadesPerTick ?? DEFAULT_MAX_GRENADES_PER_TICK),
      0,
      16,
    );
    this.footstepStrideMeters =
      typeof options.footstepStrideMeters === 'number' &&
      Number.isFinite(options.footstepStrideMeters) &&
      options.footstepStrideMeters > 0.2
        ? options.footstepStrideMeters
        : DEFAULT_FOOTSTEP_STRIDE_METERS;
    this.minFootstepSpacingMs =
      typeof options.minFootstepSpacingMs === 'number' &&
      Number.isFinite(options.minFootstepSpacingMs) &&
      options.minFootstepSpacingMs >= 40
        ? options.minFootstepSpacingMs
        : DEFAULT_MIN_FOOTSTEP_SPACING_MS;
  }

  setSink(sink: DemoAudioSink | null): void {
    this.sink = sink;
  }

  notifySeek(): void {
    this.pendingSeek = true;
  }

  reset(): void {
    this.hasBaseline = false;
    this.pendingSeek = false;
    this.seekEpoch += 1;
    this.lastTimeMs = -Infinity;
    this.lastMapName = '';
    this.lastAmbienceMapName = '';
    this.lastShotId = -1;
    this.lastSplatId = -1;
    this.lastGrenadeId = -1;
    this.prevFlagStates.clear();
    this.prevScores[0] = 0;
    this.prevScores[1] = 0;
    this.prevScores[2] = 0;
    this.prevScores[3] = 0;
    this.resetPovFootstepTracker();
  }

  private resetPovFootstepTracker(): void {
    this.lastPovId = null;
    this.hasPrevPovPose = false;
    this.prevPovX = 0;
    this.prevPovY = 0;
    this.prevPovOnGround = true;
    this.prevPovMinAirVz = 0;
    this.povStrideAccumM = 0;
    this.lastFootstepSimMs = -Infinity;
  }

  private nextPosThree(originQ2: readonly [number, number, number]): [number, number, number] {
    const slot = this.posPool[this.posPoolIdx];
    this.posPoolIdx = (this.posPoolIdx + 1) & 7;
    return q2ToThreeAudioMeters(originQ2, slot);
  }

  private buildRoutedSnapshot(snap: WorldSnapshot): WorldSnapshot {
    if (!this.routedSnap) {
      this.routedSnap = { ...snap };
    } else {
      Object.assign(this.routedSnap, snap);
    }
    if (this.seekEpoch > 0) {
      if (this.cachedBaseRoomId !== snap.roomId || this.cachedEpochForRoom !== this.seekEpoch) {
        this.cachedBaseRoomId = snap.roomId;
        this.cachedEpochForRoom = this.seekEpoch;
        this.cachedRoutedRoomId = `${snap.roomId}#s${this.seekEpoch}`;
      }
      this.routedSnap.roomId = this.cachedRoutedRoomId;
    } else {
      this.routedSnap.roomId = snap.roomId;
    }
    return this.routedSnap;
  }

  private syncSilentBaseline(
    ctx: DemoAudioStepContext,
    bumpEpoch: boolean,
  ): void {
    const { snap, currentTimeMs, povPlayerId, povMode } = ctx;
    if (bumpEpoch) {
      this.seekEpoch += 1;
    }
    this.hasBaseline = true;
    this.pendingSeek = false;
    this.lastTimeMs = currentTimeMs;
    this.lastMapName = snap.mapName;

    // Seed high-water IDs strictly from the current frame so backward seeks immediately unlock
    // subsequent IDs on the next live tick without emitting any cue on the scrub frame!
    this.lastShotId = maxEventId(snap.shotEvents);
    this.lastSplatId = maxEventId(snap.splats);
    this.lastGrenadeId = maxEventId(snap.grenadeEvents);

    this.prevFlagStates.clear();
    for (let i = 0; i < snap.flags.length; i++) {
      this.prevFlagStates.set(snap.flags[i].id, snap.flags[i].state);
    }

    this.prevScores[0] = getTeamScore(snap.scores, 1);
    this.prevScores[1] = getTeamScore(snap.scores, 2);
    this.prevScores[2] = getTeamScore(snap.scores, 3);
    this.prevScores[3] = getTeamScore(snap.scores, 4);

    // Seed POV footstep pose cleanly so resuming playback doesn't produce a teleport footstep
    this.resetPovFootstepTracker();
    if (povMode !== 'free' && povPlayerId) {
      const pov = findPlayerById(snap.players, povPlayerId);
      if (pov && pov.alive) {
        this.lastPovId = pov.id;
        this.hasPrevPovPose = true;
        this.prevPovX = pov.origin[0];
        this.prevPovY = pov.origin[1];
        this.prevPovOnGround = pov.onGround;
        this.prevPovMinAirVz = pov.onGround ? 0 : pov.velocity[2];
        this.lastFootstepSimMs = currentTimeMs;
      }
    }
  }

  /**
   * Advances demo audio for the current frame.
   * Returns the number of audio cues dispatched during this step (`0` on pause/seek/idle).
   */
  step(ctx: DemoAudioStepContext): number {
    const { snap, currentTimeMs, playing, povPlayerId, povMode } = ctx;
    if (!snap) return 0;

    const deltaMs = this.hasBaseline ? currentTimeMs - this.lastTimeMs : 0;
    const isBackward = this.hasBaseline && currentTimeMs < this.lastTimeMs;
    const isJump = this.hasBaseline && Math.abs(deltaMs) > this.seekJumpThresholdMs;
    const mapChanged = this.hasBaseline && Boolean(snap.mapName) && snap.mapName !== this.lastMapName;

    // 1. Strict Scrub / Seek / Pause / First-Frame Mute
    if (!playing || !this.hasBaseline || this.pendingSeek || isBackward || isJump || mapChanged) {
      const shouldBumpEpoch =
        this.pendingSeek || isBackward || isJump || mapChanged || (!playing && this.hasBaseline && deltaMs !== 0);
      this.syncSilentBaseline(ctx, shouldBumpEpoch);
      return 0;
    }

    const prevTimeMs = this.lastTimeMs;
    this.lastTimeMs = currentTimeMs;
    this.lastMapName = snap.mapName;

    const sink = this.sink;
    if (!sink) {
      // Even with null sink, keep baselines advancing smoothly so attaching a sink later is clean
      this.syncSilentBaseline(ctx, false);
      return 0;
    }

    let cues = 0;

    // Sync map ambience once per loaded map during active playback
    if (snap.mapName && snap.mapName !== this.lastAmbienceMapName) {
      this.lastAmbienceMapName = snap.mapName;
      sink.setMapAmbience?.(snap.mapName);
    }

    const isFreeCam = povMode === 'free';
    const povPlayer = !isFreeCam ? findPlayerById(snap.players, povPlayerId) : null;
    const effectiveBallisticsId = isFreeCam
      ? FREE_CAM_AUDIO_LISTENER_ID
      : (povPlayerId ?? FREE_CAM_AUDIO_LISTENER_ID);
    const effectiveBallisticsAlive = isFreeCam ? true : Boolean(povPlayer?.alive);

    // 2. Forward routed snapshot to SoundEngine.playBallistics (remote 3D shots + paintball whizzes)
    if (sink.playBallistics) {
      const routed = this.buildRoutedSnapshot(snap);
      sink.playBallistics(routed, effectiveBallisticsId, effectiveBallisticsAlive);
    }

    // 3. Process new shotEvents (explicit 2D local POV crack + remote shot cue accounting)
    const shotEvents = snap.shotEvents;
    if (shotEvents && shotEvents.length > 0) {
      let maxShot = this.lastShotId;
      let povShotsEmitted = 0;
      let remoteShotsForwarded = 0;
      for (let i = 0; i < shotEvents.length; i++) {
        const se = shotEvents[i];
        if (se.id <= this.lastShotId) continue;
        if (se.id > maxShot) maxShot = se.id;

        if (!isFreeCam && povPlayerId && se.shooterId === povPlayerId) {
          if (povShotsEmitted < this.maxShotsPerTick && sink.playMarkerShot) {
            sink.playMarkerShot(se.marker, 0.36);
            povShotsEmitted += 1;
            cues += 1;
          }
        } else if (sink.playBallistics) {
          if (remoteShotsForwarded < this.maxShotsPerTick) {
            remoteShotsForwarded += 1;
            cues += 1;
          }
        }
      }
      this.lastShotId = maxShot;
    }

    // Resolve listener Q2 origin for spatial splat distances
    let lxQ2 = 0;
    let lyQ2 = 0;
    let lzQ2 = 0;
    let hasListenerPos = false;
    if (ctx.listenerPosQ2) {
      lxQ2 = ctx.listenerPosQ2[0];
      lyQ2 = ctx.listenerPosQ2[1];
      lzQ2 = ctx.listenerPosQ2[2];
      hasListenerPos = true;
    } else if (povPlayer) {
      lxQ2 = povPlayer.origin[0];
      lyQ2 = povPlayer.origin[1];
      lzQ2 = povPlayer.origin[2] + (povPlayer.ducked ? 6 : 22);
      hasListenerPos = true;
    }

    // 4. 3D Spatial Paint Splats + POV Hit-Confirm
    const splats = snap.splats;
    if (splats && splats.length > 0) {
      let maxSplat = this.lastSplatId;
      let splatsEmitted = 0;
      let hitConfirmEmitted = false;
      for (let i = 0; i < splats.length; i++) {
        const s = splats[i];
        if (s.id <= this.lastSplatId) continue;
        if (s.id > maxSplat) maxSplat = s.id;

        if (splatsEmitted < this.maxSplatsPerTick && sink.playSplat) {
          const posThree = this.nextPosThree(s.origin);
          const distMeters = hasListenerPos
            ? Math.hypot(s.origin[0] - lxQ2, s.origin[1] - lyQ2, s.origin[2] - lzQ2) * Q2_TO_METERS
            : 8;
          sink.playSplat(Boolean(s.hitPlayerId), distMeters, posThree, s.surface);
          splatsEmitted += 1;
          cues += 1;
        }

        if (
          !hitConfirmEmitted &&
          !isFreeCam &&
          povPlayerId &&
          s.hitPlayerId &&
          s.shooterId === povPlayerId &&
          s.hitPlayerId !== povPlayerId &&
          sink.playHitConfirm
        ) {
          sink.playHitConfirm(true);
          hitConfirmEmitted = true;
          cues += 1;
        }
      }
      this.lastSplatId = maxSplat;
    }

    // 5. 3D Spatial Grenade Detonations & Bounces
    const grens = snap.grenadeEvents;
    if (grens && grens.length > 0) {
      let maxGren = this.lastGrenadeId;
      let grensEmitted = 0;
      for (let i = 0; i < grens.length; i++) {
        const g = grens[i];
        if (g.id <= this.lastGrenadeId) continue;
        if (g.id > maxGren) maxGren = g.id;

        if (grensEmitted >= this.maxGrenadesPerTick) continue;
        const posThree = this.nextPosThree(g.origin);
        if (g.kind === 'detonate' && sink.playGrenadePop) {
          sink.playGrenadePop(posThree);
          grensEmitted += 1;
          cues += 1;
        } else if (g.kind === 'bounce' && sink.playGrenadeBounce) {
          sink.playGrenadeBounce(posThree);
          grensEmitted += 1;
          cues += 1;
        }
      }
      this.lastGrenadeId = maxGren;
    }

    // 6. Flag Cues (state transitions + demo markers, deduplicated per tick)
    const s1 = getTeamScore(snap.scores, 1);
    const s2 = getTeamScore(snap.scores, 2);
    const s3 = getTeamScore(snap.scores, 3);
    const s4 = getTeamScore(snap.scores, 4);
    const scoreIncreased =
      s1 > this.prevScores[0] ||
      s2 > this.prevScores[1] ||
      s3 > this.prevScores[2] ||
      s4 > this.prevScores[3];
    this.prevScores[0] = s1;
    this.prevScores[1] = s2;
    this.prevScores[2] = s3;
    this.prevScores[3] = s4;

    let markerGrabCrossed = false;
    let markerCaptureCrossed = false;
    const markers = ctx.markers;
    if (markers && markers.length > 0 && currentTimeMs > prevTimeMs) {
      for (let i = 0; i < markers.length; i++) {
        const m = markers[i];
        if (m.timeMs > prevTimeMs && m.timeMs <= currentTimeMs) {
          if (m.kind === 'grab') markerGrabCrossed = true;
          else if (m.kind === 'capture') markerCaptureCrossed = true;
        }
      }
    }

    let grabEmitted = false;
    let captureEmitted = false;
    let returnEmitted = false;

    for (let i = 0; i < snap.flags.length; i++) {
      const fl = snap.flags[i];
      const prev = this.prevFlagStates.get(fl.id);
      if (prev !== undefined && prev !== fl.state) {
        if ((prev === 'home' || prev === 'dropped') && fl.state === 'carried') {
          if (!grabEmitted && sink.playFlagCue) {
            sink.playFlagCue('grab');
            grabEmitted = true;
            cues += 1;
          }
        } else if (prev === 'carried' && fl.state === 'home') {
          if (scoreIncreased || markerCaptureCrossed) {
            if (!captureEmitted && sink.playFlagCue) {
              sink.playFlagCue('capture');
              captureEmitted = true;
              cues += 1;
            }
          } else if (!returnEmitted && sink.playFlagCue) {
            sink.playFlagCue('return');
            returnEmitted = true;
            cues += 1;
          }
        } else if (prev === 'dropped' && fl.state === 'home') {
          if (!returnEmitted && sink.playFlagCue) {
            sink.playFlagCue('return');
            returnEmitted = true;
            cues += 1;
          }
        }
      }
      this.prevFlagStates.set(fl.id, fl.state);
    }

    if (markerCaptureCrossed && !captureEmitted && sink.playFlagCue) {
      sink.playFlagCue('capture');
      captureEmitted = true;
      cues += 1;
    }
    if (markerGrabCrossed && !grabEmitted && sink.playFlagCue) {
      sink.playFlagCue('grab');
      grabEmitted = true;
      cues += 1;
    }

    // 7. Subtle POV Footsteps & Landings (1P/3P when POV player is alive)
    if (!isFreeCam && povPlayer && povPlayer.alive) {
      const px = povPlayer.origin[0];
      const py = povPlayer.origin[1];
      if (!this.hasPrevPovPose || this.lastPovId !== povPlayer.id) {
        this.lastPovId = povPlayer.id;
        this.hasPrevPovPose = true;
        this.prevPovX = px;
        this.prevPovY = py;
        this.prevPovOnGround = povPlayer.onGround;
        this.prevPovMinAirVz = povPlayer.onGround ? 0 : povPlayer.velocity[2];
        this.povStrideAccumM = 0;
        this.lastFootstepSimMs = currentTimeMs;
      } else {
        const dx = px - this.prevPovX;
        const dy = py - this.prevPovY;
        const distSqQ2 = dx * dx + dy * dy;
        this.prevPovX = px;
        this.prevPovY = py;

        if (distSqQ2 > POV_TELEPORT_DIST_Q2_SQ) {
          // Teleport / respawn snap — reset stride cleanly
          this.povStrideAccumM = 0;
          this.prevPovMinAirVz = 0;
        } else if (povPlayer.onGround) {
          if (!this.prevPovOnGround) {
            const impactUps = Math.abs(Math.min(this.prevPovMinAirVz, povPlayer.velocity[2]));
            if (impactUps >= MIN_LANDING_IMPACT_UPS && sink.playLanding) {
              sink.playLanding(impactUps * Q2_TO_METERS);
              cues += 1;
            }
            this.povStrideAccumM = 0;
            this.prevPovMinAirVz = 0;
          } else {
            this.povStrideAccumM += Math.sqrt(distSqQ2) * Q2_TO_METERS;
            const rate = clamp(ctx.playbackRate ?? 1, 0.25, 2);
            const minSimGapMs = Math.max(
              this.minFootstepSpacingMs,
              this.minFootstepSpacingMs * rate,
            );
            if (
              this.povStrideAccumM >= this.footstepStrideMeters &&
              currentTimeMs - this.lastFootstepSimMs >= minSimGapMs
            ) {
              this.povStrideAccumM %= this.footstepStrideMeters;
              this.lastFootstepSimMs = currentTimeMs;
              if (sink.playFootstep) {
                sink.playFootstep(
                  inferDemoFootstepSurface(snap.mapName),
                  Boolean(povPlayer.crouchSliding),
                );
                cues += 1;
              }
            }
          }
        } else {
          if (povPlayer.velocity[2] < this.prevPovMinAirVz) {
            this.prevPovMinAirVz = povPlayer.velocity[2];
          }
          this.povStrideAccumM = 0;
        }
        this.prevPovOnGround = povPlayer.onGround;
      }
    } else {
      this.resetPovFootstepTracker();
    }

    return cues;
  }
}
