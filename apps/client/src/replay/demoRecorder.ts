import { TeamColor, TeamColorsMap, TeamId, getTeamColor } from '@dp3/bsp';
import {
  DEFAULT_ROOM_SETTINGS,
  GameMode,
  LagCompMode,
  PhysicsPresetId,
  RoomSettings,
  RosterSlotMeta,
  RulesetId,
  WorldSnapshot,
  encodeBinarySnapshot,
} from '@dp3/sim';
import {
  DEFAULT_KEYFRAME_INTERVAL,
  DEMO_FORMAT_VERSION,
  DemoFrameRecord,
  DemoHeader,
  DemoMarker,
  DemoMarkerKind,
  encodeDemoContainer,
} from './demoFormat.js';

/** Default rolling instant-highlight window duration in seconds. */
export const DEFAULT_HIGHLIGHT_SECONDS = 20;

/** Hard RAM cap for the always-on circular highlight byte arena (900 KB, strictly < 1 MB!). */
export const DEFAULT_HIGHLIGHT_MAX_BYTES = 900 * 1024;

/** Maximum frame descriptors in the always-on circular highlight ring (> 21s @ 64Hz). */
export const DEFAULT_HIGHLIGHT_MAX_FRAMES = 1400;

export interface DemoRecordMeta {
  roomId?: string;
  mapName?: string;
  mapTitle?: string;
  mode?: GameMode;
  settings?: Partial<RoomSettings>;
  tickRate?: number;
  localPlayerId?: string | null;
  flagIds?: string[];
  platIds?: string[];
}

export interface DemoRecorderOptions {
  /** Rolling instant-highlight window duration in seconds (default `20`). */
  highlightWindowSec?: number;
  /** Preallocated byte-arena RAM cap for rolling highlights (default `900 * 1024` < 1 MB). */
  maxHighlightBytes?: number;
  /** Preallocated frame descriptor cap for rolling highlights (default `1400`). */
  maxHighlightFrames?: number;
  /** Keyframe index interval for exported `.dp3demo` containers (default `32`). */
  keyframeInterval?: number;
  /** Optional initial session metadata. */
  meta?: DemoRecordMeta;
}

export interface RecorderStats {
  recording: boolean;
  recordedFrames: number;
  recordedDurationMs: number;
  recordedBytes: number;
  highlightFrames: number;
  highlightDurationMs: number;
  highlightBytes: number;
  highlightCapacityBytes: number;
  markerCount: number;
}

interface InternalMarker {
  rawTimeMs: number;
  tick: number;
  /** Absolute frame counter at insertion time for exact slice-local frameIndex mapping. */
  absFrameSeq: number;
  kind: DemoMarkerKind;
  label: string;
  team?: TeamId;
  actorId?: string;
}

/**
 * Zero-GC Live Match Demo Recorder + Always-On Rolling 20-Second Instant-Highlight Ring Buffer.
 *
 * - Hot `pushSnapshot()` path encodes snapshots into `@dp3/sim`'s zero-copy scratch view
 *   (`encodeBinarySnapshot(..., false)`) and copies directly into a preallocated circular
 *   byte arena (`< 1 MB` hard cap, 0 per-frame heap allocations when not recording!).
 * - Dynamically maintains 1-based `RosterSlotMeta` (`slot >= 1` required by `binaryCodec.ts`
 *   for `carrierSlot`/`hitSlot`/`shooterSlot`), `flagIds`, `platIds`, and deduplicated
 *   `DemoMarker`s (`elim`, `capture`, `grab`, `round`).
 */
export class DemoRecorder {
  private readonly highlightWindowSec: number;
  private readonly highlightWindowMs: number;
  private readonly maxHighlightBytes: number;
  private readonly maxHighlightFrames: number;
  private readonly keyframeInterval: number;

  // Always-on preallocated circular byte arena + parallel descriptor ring (ZERO GC!)
  private readonly highlightArena: Uint8Array;
  private readonly ringByteStart: Uint32Array;
  private readonly ringByteLen: Uint32Array;
  private readonly ringTimeMs: Float64Array;
  private readonly ringTick: Uint32Array;
  private readonly ringAbsSeq: Float64Array;

  private ringHead = 0;
  private ringCount = 0;
  private arenaWritePos = 0;
  private arenaUsedBytes = 0;
  private totalPushedFrames = 0;

  // Dynamic session metadata & 1-based binary codec slot registry
  private readonly playerIdToSlot = new Map<string, number>();
  private readonly rosterById = new Map<string, RosterSlotMeta>();
  private nextSlot = 1; // Slot 0 is reserved as unset in @dp3/sim binaryCodec.ts!

  private readonly flagIds: string[] = [];
  private readonly flagIdSet = new Set<string>();
  private readonly platIds: string[] = [];
  private readonly platIdSet = new Set<string>();

  private roomId = 'room-1';
  private mapName = 'pbcup';
  private mapTitle = 'pbcup';
  private mode: GameMode = 'ctf';
  private ruleset: RulesetId = DEFAULT_ROOM_SETTINGS.ruleset;
  private physicsPreset: PhysicsPresetId = DEFAULT_ROOM_SETTINGS.physicsPreset;
  private lagCompMode: LagCompMode = DEFAULT_ROOM_SETTINGS.lagCompMode;
  private tickRate = 64;
  private localPlayerId: string | null = null;
  private activeTeamCount: 2 | 4 | undefined = undefined;
  private teamColors: TeamColorsMap = { 1: 'purple', 2: 'blue' };

  // Marker extraction & deduplication state
  private readonly seenKillIds = new Set<number>();
  private readonly seenAnnouncementIds = new Set<number>();
  private readonly highlightMarkers: InternalMarker[] = [];
  private hasBaselineSnap = false;
  private lastScore1 = 0;
  private lastScore2 = 0;
  private lastScore3 = 0;
  private lastScore4 = 0;
  private lastRoundNumber = 0;
  private lastEffectiveTimeMs = 0;
  private lastRawServerTimeMs = -1;
  private lastTick = -1;

  // Active full-match recording session state
  private recording = false;
  private recordedFrames: DemoFrameRecord[] = [];
  private recordedBytes = 0;
  private recordStartTimeMs = 0;
  private recordStartAbsSeq = 0;
  private recordedMarkers: InternalMarker[] = [];

  constructor(options: DemoRecorderOptions = {}) {
    this.highlightWindowSec = Math.max(1, options.highlightWindowSec ?? DEFAULT_HIGHLIGHT_SECONDS);
    this.highlightWindowMs = this.highlightWindowSec * 1000;
    this.maxHighlightBytes = Math.max(4096, Math.min(1024 * 1024 - 1, options.maxHighlightBytes ?? DEFAULT_HIGHLIGHT_MAX_BYTES));
    this.maxHighlightFrames = Math.max(16, options.maxHighlightFrames ?? DEFAULT_HIGHLIGHT_MAX_FRAMES);
    this.keyframeInterval = Math.max(1, options.keyframeInterval ?? DEFAULT_KEYFRAME_INTERVAL);

    this.highlightArena = new Uint8Array(this.maxHighlightBytes);
    this.ringByteStart = new Uint32Array(this.maxHighlightFrames);
    this.ringByteLen = new Uint32Array(this.maxHighlightFrames);
    this.ringTimeMs = new Float64Array(this.maxHighlightFrames);
    this.ringTick = new Uint32Array(this.maxHighlightFrames);
    this.ringAbsSeq = new Float64Array(this.maxHighlightFrames);

    if (options.meta) {
      this.setMeta(options.meta);
    }
  }

  /** Sets the local player ID used as the default replay POV target. */
  setLocalPlayerId(id: string | null): void {
    this.localPlayerId = id;
  }

  /** Updates room/map/mode/settings metadata attached to exported `.dp3demo` headers. */
  setMeta(meta: DemoRecordMeta): void {
    if (meta.roomId !== undefined) this.roomId = meta.roomId;
    if (meta.mapName !== undefined) this.mapName = meta.mapName;
    if (meta.mapTitle !== undefined) this.mapTitle = meta.mapTitle;
    if (meta.mode !== undefined) this.mode = meta.mode;
    if (meta.tickRate !== undefined && Number.isFinite(meta.tickRate) && meta.tickRate > 0) {
      this.tickRate = Math.round(meta.tickRate);
    }
    if (meta.localPlayerId !== undefined) this.localPlayerId = meta.localPlayerId;
    if (meta.settings) {
      if (meta.settings.ruleset) this.ruleset = meta.settings.ruleset;
      if (meta.settings.physicsPreset) this.physicsPreset = meta.settings.physicsPreset;
      if (meta.settings.lagCompMode) this.lagCompMode = meta.settings.lagCompMode;
    }
    if (meta.flagIds) {
      for (let i = 0; i < meta.flagIds.length; i++) {
        this.registerFlagId(meta.flagIds[i]);
      }
    }
    if (meta.platIds) {
      for (let i = 0; i < meta.platIds.length; i++) {
        this.registerPlatId(meta.platIds[i]);
      }
    }
  }

  /** Returns true while a live full-match recording session is active. */
  isRecording(): boolean {
    return this.recording;
  }

  /** Starts a fresh live full-match `.dp3demo` recording session. */
  startRecording(meta?: DemoRecordMeta): void {
    if (meta) this.setMeta(meta);
    this.recording = true;
    this.recordedFrames = [];
    this.recordedBytes = 0;
    this.recordStartTimeMs = 0;
    this.recordStartAbsSeq = this.totalPushedFrames;
    this.recordedMarkers = [];
  }

  /** Alias for `startRecording(meta)` matching authentic Q2/DP2 console `record` terminology. */
  record(meta?: DemoRecordMeta): void {
    this.startRecording(meta);
  }

  /**
   * Stops the active full-match recording session and encodes a standalone `.dp3demo` binary buffer.
   */
  stopRecording(): Uint8Array {
    this.recording = false;
    const frames = this.recordedFrames;
    const startMs = frames.length > 0 ? this.recordStartTimeMs : 0;
    const durationMs = frames.length > 0 ? frames[frames.length - 1].timeMs : 0;

    const markers = this.normalizeMarkersForRange(
      this.recordedMarkers,
      startMs,
      this.recordStartAbsSeq,
      frames.length,
    );

    const header = this.buildHeader(startMs, durationMs, markers, false);
    const bytes = encodeDemoContainer(header, frames, this.keyframeInterval);

    // Release active session buffers cleanly while preserving the rolling highlight ring
    this.recordedFrames = [];
    this.recordedBytes = 0;
    this.recordedMarkers = [];
    return bytes;
  }

  /** Alias for `stopRecording()` matching authentic Q2/DP2 console `stop` terminology. */
  stop(): Uint8Array {
    return this.stopRecording();
  }

  /**
   * Captures the last `seconds` (clamped `1..highlightWindowSec`) from the always-on rolling
   * ring buffer into a standalone `.dp3demo` binary container with timestamps normalized to `0`.
   * Returns `null` if no snapshots have been pushed yet.
   */
  captureHighlight(seconds = 15): Uint8Array | null {
    if (this.ringCount === 0) return null;

    const clampedSec = Math.max(1, Math.min(this.highlightWindowSec, Number.isFinite(seconds) ? seconds : 15));
    const windowMs = clampedSec * 1000;
    const cap = this.maxHighlightFrames;
    const newestIdx = (this.ringHead + this.ringCount - 1) % cap;
    const endTimeMs = this.ringTimeMs[newestIdx];
    const cutoffMs = endTimeMs - windowMs;

    // Locate oldest frame inside `[cutoffMs, endTimeMs]`
    let startOffset = 0;
    while (startOffset < this.ringCount - 1) {
      const idx = (this.ringHead + startOffset) % cap;
      if (this.ringTimeMs[idx] >= cutoffMs) break;
      startOffset++;
    }

    const sliceCount = this.ringCount - startOffset;
    const firstIdx = (this.ringHead + startOffset) % cap;
    const baseTimeMs = this.ringTimeMs[firstIdx];
    const baseAbsSeq = this.ringAbsSeq[firstIdx];
    const frames: DemoFrameRecord[] = new Array<DemoFrameRecord>(sliceCount);

    for (let i = 0; i < sliceCount; i++) {
      const idx = (this.ringHead + startOffset + i) % cap;
      const bStart = this.ringByteStart[idx];
      const bLen = this.ringByteLen[idx];
      const payload = this.highlightArena.slice(bStart, bStart + bLen);
      frames[i] = {
        timeMs: Math.max(0, Math.round(this.ringTimeMs[idx] - baseTimeMs)),
        tick: this.ringTick[idx],
        payload,
      };
    }

    const durationMs = sliceCount > 0 ? frames[sliceCount - 1].timeMs : 0;
    const markers = this.normalizeMarkersForRange(
      this.highlightMarkers,
      baseTimeMs,
      baseAbsSeq,
      sliceCount,
      endTimeMs,
    );

    const header = this.buildHeader(baseTimeMs, durationMs, markers, true);
    return encodeDemoContainer(header, frames, this.keyframeInterval);
  }

  /**
   * Ingests a live `WorldSnapshot` into the always-on `< 1 MB` highlight circular byte arena
   * (zero per-frame heap allocations!) and, when recording, appends to the active match recording.
   */
  pushSnapshot(snap: WorldSnapshot, nowMs?: number): void {
    this.syncSessionMetadataFromSnapshot(snap);

    const effectiveTimeMs = this.resolveMonotonicTimeMs(snap, nowMs);
    const frameSeq = this.totalPushedFrames++;

    // Encode using @dp3/sim zero-copy scratch buffer (ZERO allocations!)
    const encodedView = encodeBinarySnapshot(snap, this.playerIdToSlot, false);
    const payloadLen = encodedView.byteLength;

    // 1. Always push into the preallocated <1 MB circular byte-arena highlight ring
    this.pushIntoHighlightArena(encodedView, payloadLen, effectiveTimeMs, snap.tick >>> 0, frameSeq);

    // 2. When actively recording a full match, append normalized frame to the session buffer
    if (this.recording) {
      if (this.recordedFrames.length === 0) {
        this.recordStartTimeMs = effectiveTimeMs;
        this.recordStartAbsSeq = frameSeq;
      }
      const copied = encodedView.slice();
      this.recordedFrames.push({
        timeMs: Math.max(0, Math.round(effectiveTimeMs - this.recordStartTimeMs)),
        tick: snap.tick >>> 0,
        payload: copied,
      });
      this.recordedBytes += payloadLen;
    }

    // 3. Extract deduplicated elimination / flag / round timeline markers
    this.extractMarkers(snap, effectiveTimeMs, frameSeq);
  }

  /** Resets all highlight ring data, active recording buffers, roster slots, and markers cleanly. */
  reset(): void {
    this.ringHead = 0;
    this.ringCount = 0;
    this.arenaWritePos = 0;
    this.arenaUsedBytes = 0;
    this.totalPushedFrames = 0;

    this.playerIdToSlot.clear();
    this.rosterById.clear();
    this.nextSlot = 1;
    this.flagIds.length = 0;
    this.flagIdSet.clear();
    this.platIds.length = 0;
    this.platIdSet.clear();

    this.seenKillIds.clear();
    this.seenAnnouncementIds.clear();
    this.highlightMarkers.length = 0;
    this.hasBaselineSnap = false;
    this.lastScore1 = 0;
    this.lastScore2 = 0;
    this.lastScore3 = 0;
    this.lastScore4 = 0;
    this.activeTeamCount = undefined;
    this.lastRoundNumber = 0;
    this.lastEffectiveTimeMs = 0;
    this.lastRawServerTimeMs = -1;
    this.lastTick = -1;

    this.recording = false;
    this.recordedFrames = [];
    this.recordedBytes = 0;
    this.recordStartTimeMs = 0;
    this.recordStartAbsSeq = 0;
    this.recordedMarkers = [];
  }

  /** Returns live telemetry on both the active match recording and rolling highlight ring buffer. */
  getStats(): RecorderStats {
    const cap = this.maxHighlightFrames;
    let highlightDurationMs = 0;
    if (this.ringCount >= 2) {
      const oldest = this.ringTimeMs[this.ringHead];
      const newest = this.ringTimeMs[(this.ringHead + this.ringCount - 1) % cap];
      highlightDurationMs = Math.max(0, Math.round(newest - oldest));
    }
    const recordedDurationMs =
      this.recordedFrames.length >= 2
        ? this.recordedFrames[this.recordedFrames.length - 1].timeMs
        : 0;

    return {
      recording: this.recording,
      recordedFrames: this.recordedFrames.length,
      recordedDurationMs,
      recordedBytes: this.recordedBytes,
      highlightFrames: this.ringCount,
      highlightDurationMs,
      highlightBytes: this.arenaUsedBytes,
      highlightCapacityBytes: this.maxHighlightBytes,
      markerCount: this.recording ? this.recordedMarkers.length : this.highlightMarkers.length,
    };
  }

  private registerFlagId(id: string): void {
    if (!id || this.flagIdSet.has(id)) return;
    this.flagIdSet.add(id);
    this.flagIds.push(id);
  }

  private registerPlatId(id: string): void {
    if (!id || this.platIdSet.has(id)) return;
    this.platIdSet.add(id);
    this.platIds.push(id);
  }

  private syncSessionMetadataFromSnapshot(snap: WorldSnapshot): void {
    if (snap.roomId) this.roomId = snap.roomId;
    if (snap.mapName) this.mapName = snap.mapName;
    if (snap.mapTitle) this.mapTitle = snap.mapTitle;
    if (snap.mode) this.mode = snap.mode;
    if (snap.activeTeamCount) this.activeTeamCount = snap.activeTeamCount;
    if (snap.teamColors) {
      this.teamColors[1] = snap.teamColors[1];
      this.teamColors[2] = snap.teamColors[2];
      if (snap.teamColors[3]) this.teamColors[3] = snap.teamColors[3];
      if (snap.teamColors[4]) this.teamColors[4] = snap.teamColors[4];
    }
    if (snap.settings) {
      this.ruleset = snap.settings.ruleset;
      this.physicsPreset = snap.settings.physicsPreset;
      this.lagCompMode = snap.settings.lagCompMode;
    }

    // Dynamically register & refresh 1-based player slots in-place (zero steady-state allocs!)
    const players = snap.players;
    for (let i = 0; i < players.length; i++) {
      const p = players[i];
      let meta = this.rosterById.get(p.id);
      if (!meta) {
        const slot = this.nextSlot++;
        this.playerIdToSlot.set(p.id, slot);
        meta = {
          slot,
          id: p.id,
          name: p.name,
          isBot: p.isBot,
          team: p.team as RosterSlotMeta['team'],
          hopperMax: p.hopperMax,
          kills: p.kills,
          deaths: p.deaths,
          captures: p.captures,
          pingMs: p.pingMs,
        };
        this.rosterById.set(p.id, meta);
      } else {
        meta.name = p.name;
        meta.isBot = p.isBot;
        meta.team = p.team as RosterSlotMeta['team'];
        meta.hopperMax = p.hopperMax;
        meta.kills = p.kills;
        meta.deaths = p.deaths;
        meta.captures = p.captures;
        meta.pingMs = p.pingMs;
      }
    }

    const flags = snap.flags;
    for (let i = 0; i < flags.length; i++) {
      this.registerFlagId(flags[i].id);
    }

    const plats = snap.plats;
    if (plats) {
      for (let i = 0; i < plats.length; i++) {
        this.registerPlatId(plats[i].id);
      }
    }
  }

  private resolveMonotonicTimeMs(snap: WorldSnapshot, nowMs?: number): number {
    let rawMs: number;
    if (nowMs !== undefined && Number.isFinite(nowMs)) {
      rawMs = nowMs;
    } else if (Number.isFinite(snap.serverTimeMs) && (snap.serverTimeMs > 0 || !this.hasBaselineSnap)) {
      if (
        this.hasBaselineSnap &&
        snap.serverTimeMs === this.lastRawServerTimeMs &&
        snap.tick > this.lastTick
      ) {
        rawMs = this.lastEffectiveTimeMs + ((snap.tick - this.lastTick) * 1000) / this.tickRate;
      } else {
        rawMs = snap.serverTimeMs;
      }
    } else if (this.hasBaselineSnap && snap.tick > this.lastTick) {
      rawMs = this.lastEffectiveTimeMs + ((snap.tick - this.lastTick) * 1000) / this.tickRate;
    } else {
      rawMs = (snap.tick * 1000) / this.tickRate;
    }

    this.lastRawServerTimeMs = snap.serverTimeMs;
    this.lastTick = snap.tick;

    const effective = this.hasBaselineSnap ? Math.max(this.lastEffectiveTimeMs, rawMs) : rawMs;
    this.lastEffectiveTimeMs = effective;
    return effective;
  }

  private evictOldestRingFrame(): void {
    if (this.ringCount === 0) return;
    this.arenaUsedBytes -= this.ringByteLen[this.ringHead];
    this.ringHead = (this.ringHead + 1) % this.maxHighlightFrames;
    this.ringCount--;
    if (this.ringCount === 0) {
      this.arenaUsedBytes = 0;
      this.arenaWritePos = 0;
    }
  }

  private pushIntoHighlightArena(
    payload: Uint8Array,
    len: number,
    timeMs: number,
    tick: number,
    absSeq: number,
  ): void {
    const arenaCap = this.maxHighlightBytes;
    if (len <= 0 || len > arenaCap) return;

    // 1. Respect max frame descriptor capacity
    if (this.ringCount >= this.maxHighlightFrames) {
      this.evictOldestRingFrame();
    }

    // 2. Wrap contiguous write cursor cleanly back to 0 when remaining tail is too small
    if (this.arenaWritePos + len > arenaCap) {
      // Evict any oldest frames still residing in the wrapped-over tail >= arenaWritePos
      while (this.ringCount > 0 && this.ringByteStart[this.ringHead] >= this.arenaWritePos) {
        this.evictOldestRingFrame();
      }
      this.arenaWritePos = 0;
    }

    // 3. Evict any oldest frames whose byte ranges overlap `[arenaWritePos, arenaWritePos + len)`
    const writeEnd = this.arenaWritePos + len;
    while (this.ringCount > 0) {
      const oldestStart = this.ringByteStart[this.ringHead];
      if (oldestStart >= this.arenaWritePos && oldestStart < writeEnd) {
        this.evictOldestRingFrame();
      } else {
        break;
      }
    }

    // 4. Hard byte budget invariant (`arenaUsedBytes + len <= maxHighlightBytes < 1 MB`)
    while (this.ringCount > 0 && this.arenaUsedBytes + len > arenaCap) {
      this.evictOldestRingFrame();
    }

    // 5. Copy frame bytes directly into preallocated circular arena (ZERO heap allocs!)
    const tailIdx = (this.ringHead + this.ringCount) % this.maxHighlightFrames;
    this.highlightArena.set(payload, this.arenaWritePos);
    this.ringByteStart[tailIdx] = this.arenaWritePos;
    this.ringByteLen[tailIdx] = len;
    this.ringTimeMs[tailIdx] = timeMs;
    this.ringTick[tailIdx] = tick;
    this.ringAbsSeq[tailIdx] = absSeq;
    this.ringCount++;
    this.arenaUsedBytes += len;
    this.arenaWritePos = writeEnd;

    // 6. Evict frames strictly older than rolling `highlightWindowSec` (keeping at least 1 frame)
    const cutoffMs = timeMs - this.highlightWindowMs;
    while (this.ringCount > 1 && this.ringTimeMs[this.ringHead] < cutoffMs) {
      this.evictOldestRingFrame();
    }

    // Prune expired highlight markers so marker array stays tightly bounded too
    while (this.highlightMarkers.length > 0 && this.highlightMarkers[0].rawTimeMs < cutoffMs) {
      this.highlightMarkers.shift();
    }
  }

  private pushMarker(
    rawTimeMs: number,
    tick: number,
    absFrameSeq: number,
    kind: DemoMarkerKind,
    label: string,
    team?: TeamId,
    actorId?: string,
  ): void {
    const marker: InternalMarker = {
      rawTimeMs,
      tick,
      absFrameSeq,
      kind,
      label,
      team,
      actorId,
    };
    this.highlightMarkers.push(marker);
    if (this.recording) {
      this.recordedMarkers.push(marker);
    }
  }

  private extractMarkers(snap: WorldSnapshot, effectiveTimeMs: number, absFrameSeq: number): void {
    const tick = snap.tick >>> 0;

    // 1. Eliminations from new `snap.kills`
    const kills = snap.kills;
    if (kills && kills.length > 0) {
      for (let i = 0; i < kills.length; i++) {
        const k = kills[i];
        if (this.seenKillIds.has(k.id)) continue;
        this.seenKillIds.add(k.id);
        const weapon = k.cause === 'grenade' ? 'grenade' : k.marker;
        this.pushMarker(
          effectiveTimeMs,
          tick,
          absFrameSeq,
          'elim',
          `${k.killerName} -> ${k.victimName} [${weapon}]`,
          k.killerTeam,
        );
      }
      if (this.seenKillIds.size > 512) {
        // Bound dedup set on very long matches without losing recent IDs
        const activeIds = new Set<number>();
        for (let i = 0; i < kills.length; i++) activeIds.add(kills[i].id);
        this.seenKillIds.clear();
        for (const id of activeIds) this.seenKillIds.add(id);
      }
    }

    // 2. Flag captures, flag grabs & round transitions from new `snap.announcements`
    let sawCaptureTeam1 = false;
    let sawCaptureTeam2 = false;
    let sawCaptureTeam3 = false;
    let sawCaptureTeam4 = false;
    let sawRoundAnn = false;

    const anns = snap.announcements;
    if (anns && anns.length > 0) {
      for (let i = 0; i < anns.length; i++) {
        const ann = anns[i];
        if (this.seenAnnouncementIds.has(ann.id)) continue;
        this.seenAnnouncementIds.add(ann.id);

        let kind: DemoMarkerKind | null = null;
        if (ann.kind === 'flag') {
          if (ann.flagAction === 'capture') kind = 'capture';
          else if (ann.flagAction === 'grab') kind = 'grab';
          else {
            const lower = ann.text.toLowerCase();
            if (lower.includes('captur')) kind = 'capture';
            else if (lower.includes('grab') || lower.includes('took') || lower.includes('has the flag')) kind = 'grab';
          }
        } else if (ann.kind === 'round') {
          kind = 'round';
        } else if (!ann.kind) {
          const lower = ann.text.toLowerCase();
          if (lower.includes('captur')) kind = 'capture';
          else if (lower.includes('grab') || lower.includes('took')) kind = 'grab';
          else if (lower.includes('round')) kind = 'round';
        }

        if (!kind) continue;

        let team: TeamId | undefined;
        if (ann.accent === this.teamColors[1]) team = 1;
        else if (ann.accent === this.teamColors[2]) team = 2;
        else if (this.teamColors[3] && ann.accent === this.teamColors[3]) team = 3;
        else if (this.teamColors[4] && ann.accent === this.teamColors[4]) team = 4;

        if (kind === 'capture') {
          if (team === 1) sawCaptureTeam1 = true;
          else if (team === 2) sawCaptureTeam2 = true;
          else if (team === 3) sawCaptureTeam3 = true;
          else if (team === 4) sawCaptureTeam4 = true;
        } else if (kind === 'round') {
          sawRoundAnn = true;
        }

        this.pushMarker(effectiveTimeMs, tick, absFrameSeq, kind, ann.text, team, ann.actorId);
      }
      if (this.seenAnnouncementIds.size > 512) {
        const activeIds = new Set<number>();
        for (let i = 0; i < anns.length; i++) activeIds.add(anns[i].id);
        this.seenAnnouncementIds.clear();
        for (const id of activeIds) this.seenAnnouncementIds.add(id);
      }
    }

    // 3. Score-increment & round-increment fallbacks (catches captures/rounds across 2 or 4 teams!)
    const score3 = snap.scores[3] ?? 0;
    const score4 = snap.scores[4] ?? 0;
    if (this.hasBaselineSnap) {
      if (snap.scores[1] > this.lastScore1 && !sawCaptureTeam1) {
        this.pushMarker(
          effectiveTimeMs,
          tick,
          absFrameSeq,
          'capture',
          `${getTeamColor(this.teamColors, 1).toUpperCase()} scored (${snap.scores[1]}-${snap.scores[2]})`,
          1,
        );
      }
      if (snap.scores[2] > this.lastScore2 && !sawCaptureTeam2) {
        this.pushMarker(
          effectiveTimeMs,
          tick,
          absFrameSeq,
          'capture',
          `${getTeamColor(this.teamColors, 2).toUpperCase()} scored (${snap.scores[1]}-${snap.scores[2]})`,
          2,
        );
      }
      if (score3 > this.lastScore3 && !sawCaptureTeam3) {
        this.pushMarker(
          effectiveTimeMs,
          tick,
          absFrameSeq,
          'capture',
          `${getTeamColor(this.teamColors, 3).toUpperCase()} scored (${score3})`,
          3,
        );
      }
      if (score4 > this.lastScore4 && !sawCaptureTeam4) {
        this.pushMarker(
          effectiveTimeMs,
          tick,
          absFrameSeq,
          'capture',
          `${getTeamColor(this.teamColors, 4).toUpperCase()} scored (${score4})`,
          4,
        );
      }
      if (snap.roundNumber > this.lastRoundNumber && !sawRoundAnn) {
        this.pushMarker(
          effectiveTimeMs,
          tick,
          absFrameSeq,
          'round',
          `Round ${snap.roundNumber}`,
        );
      }
    }

    this.hasBaselineSnap = true;
    this.lastScore1 = snap.scores[1];
    this.lastScore2 = snap.scores[2];
    this.lastScore3 = score3;
    this.lastScore4 = score4;
    this.lastRoundNumber = snap.roundNumber;
  }

  private normalizeMarkersForRange(
    source: readonly InternalMarker[],
    baseTimeMs: number,
    baseAbsSeq: number,
    frameCount: number,
    maxRawTimeMs = Infinity,
  ): DemoMarker[] {
    if (source.length === 0 || frameCount <= 0) return [];
    const maxFrameIdx = frameCount - 1;
    const out: DemoMarker[] = [];

    for (let i = 0; i < source.length; i++) {
      const m = source[i];
      if (m.rawTimeMs < baseTimeMs || m.rawTimeMs > maxRawTimeMs) continue;
      const frameIndex = Math.max(0, Math.min(maxFrameIdx, Math.round(m.absFrameSeq - baseAbsSeq)));
      const normalized: DemoMarker = {
        timeMs: Math.max(0, Math.round(m.rawTimeMs - baseTimeMs)),
        tick: m.tick,
        frameIndex,
        kind: m.kind,
        label: m.label,
      };
      if (m.team !== undefined) normalized.team = m.team;
      if (m.actorId !== undefined) normalized.actorId = m.actorId;
      out.push(normalized);
    }

    return out;
  }

  private buildHeader(
    startTimeMs: number,
    durationMs: number,
    markers: DemoMarker[],
    isHighlight: boolean,
  ): DemoHeader {
    const roster: RosterSlotMeta[] = [];
    for (const entry of this.rosterById.values()) {
      roster.push({ ...entry });
    }
    roster.sort((a, b) => a.slot - b.slot);

    return {
      formatVersion: DEMO_FORMAT_VERSION,
      recordedAtIso: new Date().toISOString(),
      roomId: this.roomId,
      mapName: this.mapName,
      mapTitle: this.mapTitle,
      mode: this.mode,
      ruleset: this.ruleset,
      physicsPreset: this.physicsPreset,
      lagCompMode: this.lagCompMode,
      tickRate: this.tickRate,
      ...(this.activeTeamCount ? { activeTeamCount: this.activeTeamCount } : {}),
      teamColors: {
        1: this.teamColors[1],
        2: this.teamColors[2],
        ...(this.teamColors[3] ? { 3: this.teamColors[3] } : {}),
        ...(this.teamColors[4] ? { 4: this.teamColors[4] } : {}),
      },
      flagIds: [...this.flagIds],
      platIds: [...this.platIds],
      roster,
      localPlayerId: this.localPlayerId,
      durationMs: Math.max(0, Math.round(durationMs)),
      startTimeMs: Math.max(0, Math.round(startTimeMs)),
      markers,
      isHighlight,
    };
  }
}
