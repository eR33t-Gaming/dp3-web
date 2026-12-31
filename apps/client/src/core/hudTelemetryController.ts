/**
 * DP3: Repainted — Zero-GC HUD, Killfeed, Toast, Announcements & Telemetry Controller
 * (`hudTelemetryController.ts`).
 *
 * Extracts score/clock/alive/weapon/killfeed/announcement/speedometer/spectate/grenade-cook/
 * toast/intermission-vote/perf-chip/sparkline/playtest telemetry DOM updates out of `main.ts`
 * with strictly zero per-frame heap allocations, zero GPU blur filters, and strictly
 * `document.createElement` + `textContent`-only XSS-safe DOM updates.
 */

import type { TeamColor } from '@dp3/bsp';
import {
  MARKER_PROFILES,
  getTeamColor,
  getTeamScore,
  type AnnouncementEvent,
  type GameMode,
  type KillFeedEvent,
  type MapVoteState,
  type MarkerId,
  type PlayerSnapshot,
  type TeamColorsMap,
  type WorldSnapshot,
} from '@dp3/sim';
import type { Dp2HudWidgets } from '../ui/dp2HudWidgets.js';
import type { PlaytestHudController, PlaytestMoveState } from '../ui/playtestHud.js';
import {
  AdaptiveFrameTimeSparkline,
  DisplayHzDetector,
  LowFpsAdvisor,
  formatPerfChipText,
  type QualityPresetId,
  type RenderBackendLabel,
} from '../visuals/displayPacing.js';

export const HUD_TEAM_CSS: Readonly<Record<TeamColor, string>> = Object.freeze({
  red: '#ff4f5e',
  blue: '#3ea6ff',
  purple: '#b86bff',
  yellow: '#ffd24c',
});

export const PERF_FRAME_RING_SIZE = 256;
export const PERF_SPARKLINE_INTERVAL_MS = 33; // ~30 Hz
export const PERF_CHIP_INTERVAL_MS = 250; // ~4 Hz
export const ANNOUNCEMENT_DURATION_MS = 3200;
export const DEFAULT_TOAST_DURATION_MS = 2000;

export interface HudTelemetryDomRefs {
  hudEl?: HTMLElement | null;
  perfChip?: HTMLElement | null;
  frametimeModeEl?: HTMLElement | null;
  mapChip?: HTMLElement | null;
  speedChip?: HTMLElement | null;
  speedValEl?: HTMLElement | null;
  speedTagEl?: HTMLElement | null;
  roomChip?: HTMLElement | null;
  modeBadge?: HTMLElement | null;
  flagBanner?: HTMLElement | null;
  announceBanner?: HTMLElement | null;
  killfeedEl?: HTMLElement | null;
  elimOverlay?: HTMLElement | null;
  elimTimer?: HTMLElement | null;
  spectateBtn?: HTMLElement | null;
  spectateBannerEl?: HTMLElement | null;
  spectateModePillEl?: HTMLElement | null;
  spectateTextEl?: HTMLElement | null;
  markerNameEl?: HTMLElement | null;
  barrelNameEl?: HTMLElement | null;
  ammoValEl?: HTMLElement | null;
  co2ValEl?: HTMLElement | null;
  grenadeValEl?: HTMLElement | null;
  smokeStatEl?: HTMLElement | null;
  smokeValEl?: HTMLElement | null;
  slotButtons?: readonly HTMLElement[];
  grenadeCookHud?: HTMLElement | null;
  grenadeCookTimeEl?: HTMLElement | null;
  grenadeCookBarEl?: HTMLElement | null;
  callvoteBannerEl?: HTMLElement | null;
  callvoteTextEl?: HTMLElement | null;
  callvoteYesBtn?: HTMLElement | null;
  callvoteNoBtn?: HTMLElement | null;
  intermissionVoteOverlayEl?: HTMLElement | null;
  voteWinnerTitleEl?: HTMLElement | null;
  voteFinalScoreEl?: HTMLElement | null;
  voteCountdownEl?: HTMLElement | null;
  voteCandidatesEl?: HTMLElement | null;
  voteTallyMetaEl?: HTMLElement | null;
}

export interface HudTelemetryCallbacks {
  onPickupCue?: (kind: NonNullable<AnnouncementEvent['pickupKind']>) => void;
  onFlagCue?: (kind: 'grab' | 'capture' | 'return') => void;
  onCastIntermissionVote?: (mapName: string) => void;
}

export interface HudTelemetryControllerOptions {
  dom?: HudTelemetryDomRefs;
  document?: Document | null;
  dp2Hud?: Dp2HudWidgets | null;
  playtestHud?: PlaytestHudController | null;
  sparklineCanvas?: HTMLCanvasElement | null;
  sparkline?: AdaptiveFrameTimeSparkline | null;
  callbacks?: HudTelemetryCallbacks;
  now?: () => number;
}

export interface HudSnapshotUpdateInput {
  readonly snap: WorldSnapshot;
  readonly me: PlayerSnapshot;
  readonly localPlayerId: string | null;
  readonly localGrenadeEstimate: number;
  readonly localSmokeEstimate: number;
  readonly smokeGrenadesEnabled: boolean;
  readonly spectating: boolean;
  readonly hasChaseTarget: boolean;
  readonly rttMs: number;
  readonly nowPerfMs?: number;
  readonly roomChipOverride?: string | null;
}

export interface PerfTelemetryFrameInput {
  readonly nowPerfMs: number;
  readonly frameMs: number;
  readonly showGraph: boolean;
  readonly backendLabel: RenderBackendLabel;
  readonly preset: QualityPresetId;
  readonly modeTag: string;
  readonly drawCalls: number;
  readonly snapHz: number;
  readonly binaryActive: boolean;
  readonly netKbps: number;
  readonly rttMs: number;
  readonly mapName: string;
  readonly isReplaying: boolean;
  readonly replayMapChipText?: string | null;
  readonly inLiveMatchHud: boolean;
}

export interface PlaytestFrameUpdateInput {
  readonly mapName: string;
  readonly mode: string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly speed2d: number;
  readonly moveState: PlaytestMoveState;
  readonly marker: string;
  readonly hand: number;
  readonly gamma: number;
  readonly rttMs: number;
  readonly jitterMs?: number;
  readonly reconcileCorrections?: number;
  readonly nowPerfMs: number;
}

export interface PerfMetricsOutput {
  avgMs: number;
  p99Ms: number;
  fps: number;
  onePctLow: number;
}

export interface SpeedTierResult {
  readonly tier: 0 | 1 | 2 | 3 | 4;
  readonly label: string;
}

export interface GrenadeCookUpdateResult {
  readonly active: boolean;
  readonly autoRelease: boolean;
}

export interface VoteOverlayUpdateInput {
  readonly nowPerfMs: number;
  readonly lobbyOpen: boolean;
  readonly joinedRoom: boolean;
  readonly snap: WorldSnapshot | null;
  readonly vote: MapVoteState | null;
  readonly remainingVoteMs: number;
  readonly localVoteChoice: string | null;
  readonly localCallvoteChoice: boolean | null;
  readonly postMatchScoreline?: string | null;
}

/**
 * Canonical eR33t Gaming Title Case map display label (`pbcup` -> `PBCup`, `castle1` -> `Castle1`,
 * `builtin_speedball` -> `Speedball`).
 */
export function formatMapDisplayName(mapName: string | undefined | null): string {
  const trimmed = typeof mapName === 'string' ? mapName.trim() : '';
  if (!trimmed) return 'PBCup';
  const low = trimmed.toLowerCase();
  if (low === 'pbcup') return 'PBCup';
  if (low === 'builtin_speedball') return 'Speedball';
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

/** Formats barrel subtype strings into clean Title Case HUD copy. */
export function formatBarrelDisplayName(barrel: string | undefined | null): string {
  const low = typeof barrel === 'string' ? barrel.trim().toLowerCase() : '';
  if (low === 'chrome') return 'Chrome';
  if (low === 'brass') return 'Brass';
  if (low === 'steel' || low === 'stainless') return 'Steel';
  if (low === 'rifled') return 'Rifled';
  if (low === 'none' || !low) return 'Stock';
  return low.charAt(0).toUpperCase() + low.slice(1);
}

/** Formats mode badge text cleanly (preserving standard tournament acronyms). */
export function formatModeBadgeLabel(mode: GameMode, roundNumber: number): string {
  if (mode === 'ctf') return 'CTF';
  if (mode === 'instagib') return 'Instagib';
  if (mode === 'duel') return `Duel · R${roundNumber}`;
  if (mode === 'koth') return 'KOTH';
  if (mode === 'tdm') return 'TDM';
  if (mode === 'siege') return `Siege · R${roundNumber}`;
  if (mode === 'pong') return 'Pong';
  return `Elim · R${roundNumber}`;
}

/** Computes speedometer visual tier cleanly without allocations. */
export function computeSpeedTier(
  speed2d: number,
  crouchSliding: boolean,
  rampSliding: boolean,
): SpeedTierResult {
  if (crouchSliding) return { tier: 3, label: 'Slide' };
  if (rampSliding) return { tier: 4, label: 'Ramp' };
  if (speed2d > 420) return { tier: 2, label: 'Strafe+' };
  if (speed2d > 310) return { tier: 1, label: 'Strafe' };
  return { tier: 0, label: '' };
}

/**
 * Computes average frame time, p99, FPS, and 1% low directly into `out` using a caller-owned
 * `scratch` Float32Array (strictly ZERO heap allocations!).
 */
export function computePerfMetricsInto(
  frameTimesMs: Float32Array,
  scratch: Float32Array,
  count: number,
  out: PerfMetricsOutput,
): PerfMetricsOutput {
  const n = Math.max(1, Math.min(count, frameTimesMs.length, scratch.length));
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const v = frameTimesMs[i];
    sum += v;
    scratch[i] = v;
  }
  const sorted = scratch.subarray(0, n);
  sorted.sort();
  const avgMs = sum / n;
  const p99Ms = sorted[Math.min(n - 1, Math.floor(n * 0.99))];
  out.avgMs = avgMs;
  out.p99Ms = p99Ms;
  out.fps = Math.round(1000 / Math.max(0.5, avgMs));
  out.onePctLow = Math.round(1000 / Math.max(0.5, p99Ms));
  return out;
}

function clampNum(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function defaultNowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

/**
 * Zero-GC HUD & Telemetry Controller designed for Phase 2 drop-in wiring in `main.ts`.
 * Every hot-loop update uses dirty-checking and preallocated buffers (0 idle DOM writes, 0 allocs).
 */
export class HudTelemetryController {
  private readonly dom: HudTelemetryDomRefs;
  private readonly doc: Document | null;
  private readonly dp2Hud: Dp2HudWidgets | null;
  private readonly playtestHud: PlaytestHudController | null;
  private readonly sparkline: AdaptiveFrameTimeSparkline | null;
  private readonly callbacks: HudTelemetryCallbacks;
  private readonly clockNow: () => number;

  // Preallocated perf telemetry state (ZERO per-frame heap allocations!)
  private readonly hzDetector = new DisplayHzDetector(60);
  private readonly lowFpsAdvisor = new LowFpsAdvisor();
  private readonly frameTimesMs = new Float32Array(PERF_FRAME_RING_SIZE);
  private readonly frameSortScratch = new Float32Array(PERF_FRAME_RING_SIZE);
  private readonly perfMetricsScratch: PerfMetricsOutput = {
    avgMs: 16.67,
    p99Ms: 16.67,
    fps: 60,
    onePctLow: 60,
  };
  private frameRingIdx = 0;
  private frameRingFilled = 0;
  private lastSparklineDrawMs = -1e9;
  private lastHudPerfUpdateMs = -1e9;
  private lastP99Ms = 0;
  private lastMeasuredFps = 0;
  private lowFpsGraceUntilPerfMs = 0;

  // Preallocated mutable playtest sample scratch (ZERO per-frame allocations!)
  private readonly playtestSample: {
    mapName: string;
    mode: string;
    x: number;
    y: number;
    z: number;
    speed2d: number;
    moveState: PlaytestMoveState;
    marker: string;
    hand: number;
    gamma: number;
    rttMs: number;
    jitterMs: number | undefined;
    reconcileCorrections: number | undefined;
  } = {
    mapName: 'PBCup',
    mode: 'CTF',
    x: 0,
    y: 0,
    z: 0,
    speed2d: 0,
    moveState: 'GND',
    marker: 'autococker',
    hand: 0,
    gamma: 1,
    rttMs: 0,
    jitterMs: undefined,
    reconcileCorrections: undefined,
  };

  // Dirty-check caches
  private lastHudDigest = '';
  private lastSlotHighlightMarker: MarkerId | null = null;
  private lastSeenAnnouncementId = -1;
  private announceHideAtMs = 0;
  private lastKillfeedLen = -1;
  private lastKillfeedLastId = -1;
  private lastKillfeedFirstId = -1;
  private lastSpeedInt = -1;
  private lastSpeedTier = -1;
  private lastSpectateBannerDigest = 'hidden';
  private lastCookHudTenths = -1;
  private lastCookHudTier = -1;
  private lastIntermissionDigest = '';
  private lastCallvoteDigest = '';

  // Floating toast state (strictly createElement + textContent, zero GPU blur filters)
  private toastEl: HTMLElement | null = null;
  private toastHideAtMs = 0;
  private toastVisible = false;
  private domWrites = 0;

  constructor(options: HudTelemetryControllerOptions = {}) {
    this.dom = options.dom ?? {};
    this.doc =
      options.document !== undefined
        ? options.document
        : typeof document !== 'undefined'
          ? document
          : null;
    this.dp2Hud = options.dp2Hud ?? null;
    this.playtestHud = options.playtestHud ?? null;
    this.sparkline =
      options.sparkline !== undefined
        ? options.sparkline
        : options.sparklineCanvas
          ? new AdaptiveFrameTimeSparkline(options.sparklineCanvas)
          : null;
    this.callbacks = options.callbacks ?? {};
    this.clockNow = options.now ?? defaultNowMs;
    this.lowFpsGraceUntilPerfMs = this.clockNow() + 3500;
  }

  getDomWriteCount(): number {
    return this.domWrites;
  }

  getLastMeasuredFps(): number {
    return this.lastMeasuredFps;
  }

  getLastP99Ms(): number {
    return this.lastP99Ms;
  }

  /** Resets low-FPS advice and grants a fresh warmup grace window (e.g. after map load or preset switch). */
  resetLowFpsAdvisor(nowPerfMs?: number, graceMs = 3500): void {
    this.lowFpsAdvisor.reset();
    const now = nowPerfMs !== undefined && Number.isFinite(nowPerfMs) ? nowPerfMs : this.clockNow();
    this.lowFpsGraceUntilPerfMs = now + graceMs;
  }

  /** Highlights the active weapon slot button without redundant class toggles. */
  syncWeaponSlotHighlight(marker: MarkerId): void {
    if (this.lastSlotHighlightMarker === marker) return;
    this.lastSlotHighlightMarker = marker;
    const buttons = this.dom.slotButtons;
    if (!buttons || buttons.length === 0) return;
    for (let i = 0; i < buttons.length; i++) {
      const btn = buttons[i];
      btn.classList.toggle('active', btn.getAttribute('data-marker') === marker);
      this.domWrites++;
    }
  }

  /** Sets `#room-chip` text directly (e.g. Solo Practice or Replay header). */
  setRoomChipText(text: string): void {
    if (!this.dom.roomChip) return;
    if (this.dom.roomChip.textContent !== text) {
      this.dom.roomChip.textContent = text;
      this.domWrites++;
    }
  }

  /** Sets `#map-chip` text directly (e.g. immediate `<MapDisplay> · Replay` refresh). */
  setMapChipText(text: string): void {
    if (!this.dom.mapChip) return;
    if (this.dom.mapChip.textContent !== text) {
      this.dom.mapChip.textContent = text;
      this.domWrites++;
    }
  }

  /**
   * Updates core match HUD (mode badge, room chip, weapon/ammo/CO2/grenade/smoke stats,
   * flag carrier banner, elim overlay, announcements, and killfeed) with strict dirty checks.
   */
  updateHud(input: HudSnapshotUpdateInput): void {
    const { snap, me } = input;
    const nowMs =
      input.nowPerfMs !== undefined && Number.isFinite(input.nowPerfMs)
        ? input.nowPerfMs
        : this.clockNow();

    let humans = 0;
    const players = snap.players;
    for (let i = 0; i < players.length; i++) {
      if (!players[i].isBot) humans++;
    }
    const bots = players.length - humans;

    const grenCount = typeof me.grenades === 'number' ? me.grenades : input.localGrenadeEstimate;
    const smokeEnabled = input.smokeGrenadesEnabled;
    const smokeCount = typeof me.smokeGrenades === 'number' ? me.smokeGrenades : input.localSmokeEstimate;
    const matchOver = Boolean(snap.matchOver);

    this.dp2Hud?.updateFromSnapshot(snap, me, nowMs);
    this.syncWeaponSlotHighlight(me.marker);

    const hudDigest = `${getTeamScore(snap.scores, 1)}:${getTeamScore(snap.scores, 2)}:${getTeamScore(snap.scores, 3)}:${getTeamScore(snap.scores, 4)}:${snap.mode}:${snap.roundNumber}:${humans}:${bots}:${me.marker}:${me.barrel}:${me.ammo}:${me.hopperMax}:${me.co2Percent}:${grenCount}:${smokeCount}:${smokeEnabled}:${me.alive}:${Math.ceil(me.respawnMs / 100)}:${Boolean(me.carryingFlagId)}:${input.spectating}:${me.spectateMode ?? 'none'}:${input.hasChaseTarget}:${matchOver}:${input.rttMs}:${input.roomChipOverride ?? ''}`;
    if (hudDigest !== this.lastHudDigest) {
      this.lastHudDigest = hudDigest;

      if (this.dom.modeBadge) {
        this.dom.modeBadge.textContent = formatModeBadgeLabel(snap.mode, snap.roundNumber);
        this.domWrites++;
      }
      if (this.dom.roomChip) {
        this.dom.roomChip.textContent =
          input.roomChipOverride ?? `${snap.roomId.toUpperCase()} · ${humans}H / ${bots}B`;
        this.domWrites++;
      }

      const prof = MARKER_PROFILES[me.marker];
      if (this.dom.markerNameEl && prof) {
        this.dom.markerNameEl.textContent = prof.name;
        this.domWrites++;
      }
      if (this.dom.barrelNameEl) {
        this.dom.barrelNameEl.textContent = formatBarrelDisplayName(me.barrel);
        this.domWrites++;
      }
      if (this.dom.ammoValEl) {
        this.dom.ammoValEl.textContent = `${me.ammo}/${me.hopperMax}`;
        this.domWrites++;
      }
      if (this.dom.co2ValEl) {
        this.dom.co2ValEl.textContent = `${me.co2Percent}%`;
        this.domWrites++;
      }
      if (this.dom.grenadeValEl) {
        this.dom.grenadeValEl.textContent = String(grenCount);
        this.dom.grenadeValEl.classList.toggle('empty', grenCount <= 0);
        this.domWrites++;
      }
      if (this.dom.smokeStatEl) {
        this.dom.smokeStatEl.classList.toggle('hidden', !smokeEnabled);
        this.domWrites++;
      }
      if (this.dom.smokeValEl) {
        this.dom.smokeValEl.textContent = String(smokeCount);
        this.dom.smokeValEl.classList.toggle('empty', smokeCount <= 0);
        this.domWrites++;
      }
      if (this.dom.spectateBtn) {
        const manualSpec =
          Boolean(me.isSpectator) ||
          me.spectateMode === 'chase' ||
          me.spectateMode === 'free' ||
          me.spectateMode === 'auto';
        this.dom.spectateBtn.textContent = manualSpec ? 'Join Match' : 'Spectate';
        this.domWrites++;
      }
      if (this.dom.flagBanner) {
        if (me.carryingFlagId) {
          this.dom.flagBanner.textContent = 'You Have the Flag · Bring It Home!';
          this.dom.flagBanner.classList.remove('hidden');
        } else {
          this.dom.flagBanner.classList.add('hidden');
        }
        this.domWrites++;
      }
      if (this.dom.elimOverlay) {
        if (!me.alive && !matchOver && !(input.spectating && input.hasChaseTarget)) {
          this.dom.elimOverlay.classList.remove('hidden');
          if (this.dom.elimTimer) {
            this.dom.elimTimer.textContent =
              snap.mode === 'ctf' || snap.mode === 'instagib'
                ? `Respawning in ${(me.respawnMs / 1000).toFixed(1)}s`
                : 'Eliminated · Watching round finish...';
          }
        } else {
          this.dom.elimOverlay.classList.add('hidden');
        }
        this.domWrites++;
      }
    }

    this.processAnnouncements(snap.announcements, input.localPlayerId, nowMs);
    this.updateKillfeed(snap.kills, snap.teamColors);
  }

  /** Processes latest match announcement cleanly and schedules auto-hide via `tick(nowPerfMs)`. */
  processAnnouncements(
    announcements: readonly AnnouncementEvent[],
    localPlayerId: string | null,
    nowPerfMs?: number,
  ): void {
    const annLen = announcements.length;
    if (annLen === 0) return;
    const latestAnn = announcements[annLen - 1];
    if (!latestAnn || latestAnn.id === this.lastSeenAnnouncementId) return;
    this.lastSeenAnnouncementId = latestAnn.id;

    const isPickupForOther =
      latestAnn.kind === 'pickup' &&
      Boolean(latestAnn.actorId) &&
      latestAnn.actorId !== localPlayerId;

    if (!isPickupForOther && this.dom.announceBanner) {
      const now = nowPerfMs !== undefined && Number.isFinite(nowPerfMs) ? nowPerfMs : this.clockNow();
      this.dom.announceBanner.textContent = latestAnn.text;
      this.dom.announceBanner.classList.remove('hidden');
      this.announceHideAtMs = now + ANNOUNCEMENT_DURATION_MS;
      this.domWrites++;
    }

    if (latestAnn.kind === 'pickup') {
      if (!isPickupForOther) {
        this.callbacks.onPickupCue?.(latestAnn.pickupKind ?? 'marker');
      }
    } else if (latestAnn.kind === 'flag') {
      this.callbacks.onFlagCue?.(latestAnn.flagAction ?? 'grab');
    } else if (latestAnn.kind === 'round') {
      this.callbacks.onFlagCue?.('grab');
    } else if (latestAnn.kind !== 'grenade') {
      const low = latestAnn.text.toLowerCase();
      if (low.includes('captured')) this.callbacks.onFlagCue?.('capture');
      else if (low.includes('returned')) this.callbacks.onFlagCue?.('return');
      else this.callbacks.onFlagCue?.('grab');
    }
  }

  /**
   * Rebuilds the 4-entry killfeed strictly when the tail window changes (0 DOM writes when unchanged,
   * 0 array allocations, strictly `createElement` + `textContent`-only).
   */
  updateKillfeed(kills: readonly KillFeedEvent[], teamColors: TeamColorsMap | undefined): boolean {
    const el = this.dom.killfeedEl;
    const doc = this.doc;
    if (!el || !doc) return false;

    const kLen = kills.length;
    const kStart = kLen > 4 ? kLen - 4 : 0;
    const visibleCount = kLen - kStart;
    const firstId = visibleCount > 0 ? kills[kStart].id : -1;
    const lastId = visibleCount > 0 ? kills[kLen - 1].id : -1;

    if (
      visibleCount === this.lastKillfeedLen &&
      firstId === this.lastKillfeedFirstId &&
      lastId === this.lastKillfeedLastId
    ) {
      return false;
    }

    this.lastKillfeedLen = visibleCount;
    this.lastKillfeedFirstId = firstId;
    this.lastKillfeedLastId = lastId;

    el.textContent = '';
    for (let i = kStart; i < kLen; i++) {
      const k = kills[i];
      const div = doc.createElement('div');
      div.className = 'kill-item';

      const killerSpan = doc.createElement('span');
      killerSpan.style.color = HUD_TEAM_CSS[getTeamColor(teamColors, k.killerTeam)];
      killerSpan.textContent = k.killerName;

      const weaponSpan = doc.createElement('span');
      if (k.cause === 'grenade') {
        weaponSpan.style.color = '#38bdf8';
        weaponSpan.textContent = ' [Grenade] ';
      } else {
        weaponSpan.textContent = ` [${k.marker}] `;
      }

      const victimSpan = doc.createElement('span');
      victimSpan.style.color = HUD_TEAM_CSS[getTeamColor(teamColors, k.victimTeam)];
      victimSpan.textContent = k.victimName;

      div.appendChild(killerSpan);
      div.appendChild(weaponSpan);
      div.appendChild(victimSpan);
      el.appendChild(div);
    }
    this.domWrites++;
    return true;
  }

  /** Updates speedometer readout & boost/slide/ramp tier classes strictly on integer/tier changes. */
  updateSpeedometer(speed2d: number, crouchSliding: boolean, rampSliding: boolean): void {
    const safeSpeed = Number.isFinite(speed2d) && speed2d > 0 ? speed2d : 0;
    const speedInt = Math.round(safeSpeed);
    if (speedInt !== this.lastSpeedInt && this.dom.speedValEl) {
      this.lastSpeedInt = speedInt;
      this.dom.speedValEl.textContent = String(speedInt);
      this.domWrites++;
    }

    const { tier, label } = computeSpeedTier(safeSpeed, crouchSliding, rampSliding);
    if (tier !== this.lastSpeedTier) {
      this.lastSpeedTier = tier;
      if (this.dom.speedChip) {
        this.dom.speedChip.classList.toggle('speed-boost', tier === 1);
        this.dom.speedChip.classList.toggle('speed-overdrive', tier === 2);
        this.dom.speedChip.classList.toggle('speed-slide', tier === 3);
        this.dom.speedChip.classList.toggle('speed-ramp', tier === 4);
        this.domWrites++;
      }
      if (this.dom.speedTagEl) {
        if (tier === 0) {
          this.dom.speedTagEl.classList.add('hidden');
        } else {
          this.dom.speedTagEl.classList.remove('hidden');
          this.dom.speedTagEl.textContent = label;
        }
        this.domWrites++;
      }
    }
  }

  /** Updates spectator banner pill/text/accent strictly when state changes. */
  updateSpectateBanner(
    visible: boolean,
    mode: 'chase' | 'free',
    pillText: string,
    bodyText: string,
    accentColor: string,
  ): void {
    const banner = this.dom.spectateBannerEl;
    if (!banner) return;
    if (!visible) {
      if (this.lastSpectateBannerDigest !== 'hidden') {
        this.lastSpectateBannerDigest = 'hidden';
        banner.classList.add('hidden');
        this.domWrites++;
      }
      return;
    }
    const digest = `${mode}|${pillText}|${bodyText}|${accentColor}`;
    if (digest === this.lastSpectateBannerDigest) return;
    this.lastSpectateBannerDigest = digest;
    banner.classList.remove('hidden');
    banner.classList.toggle('free-mode', mode === 'free');
    banner.style.borderLeftColor = accentColor;
    if (this.dom.spectateModePillEl) this.dom.spectateModePillEl.textContent = pillText;
    if (this.dom.spectateTextEl) this.dom.spectateTextEl.textContent = bodyText;
    this.domWrites++;
  }

  hideGrenadeCook(): void {
    const hud = this.dom.grenadeCookHud;
    if (hud && !hud.classList.contains('hidden')) {
      hud.classList.add('hidden');
      hud.classList.remove('cook-warn', 'cook-hot');
      this.domWrites++;
    }
    this.lastCookHudTenths = -1;
    this.lastCookHudTier = -1;
  }

  /** Updates grenade fuse cook bar and signals `autoRelease` when `maxCookMs` is reached. */
  updateGrenadeCook(
    cooking: boolean,
    cookStartMs: number,
    nowPerfMs: number,
    maxCookMs: number,
    fuseTotalMs: number,
    canContinue: boolean,
  ): GrenadeCookUpdateResult {
    if (!cooking) {
      return { active: false, autoRelease: false };
    }
    if (!canContinue) {
      this.hideGrenadeCook();
      return { active: false, autoRelease: false };
    }
    const cookedMs = Math.max(0, nowPerfMs - cookStartMs);
    if (cookedMs >= maxCookMs) {
      this.hideGrenadeCook();
      return { active: false, autoRelease: true };
    }

    const remainingMs = Math.max(50, fuseTotalMs - cookedMs);
    const frac = clampNum(remainingMs / Math.max(1, fuseTotalMs), 0, 1);
    const tenths = Math.ceil(remainingMs / 100);
    const tier = remainingMs <= 380 ? 2 : remainingMs <= 780 ? 1 : 0;

    const hud = this.dom.grenadeCookHud;
    if (hud && hud.classList.contains('hidden')) {
      hud.classList.remove('hidden');
      this.domWrites++;
    }
    if (this.dom.grenadeCookBarEl) {
      this.dom.grenadeCookBarEl.style.transform = `scaleX(${frac.toFixed(3)})`;
      this.domWrites++;
    }
    if (tenths !== this.lastCookHudTenths && this.dom.grenadeCookTimeEl) {
      this.lastCookHudTenths = tenths;
      this.dom.grenadeCookTimeEl.textContent = `${(tenths / 10).toFixed(1)}s`;
      this.domWrites++;
    }
    if (tier !== this.lastCookHudTier && hud) {
      this.lastCookHudTier = tier;
      hud.classList.toggle('cook-warn', tier === 1);
      hud.classList.toggle('cook-hot', tier === 2);
      this.domWrites++;
    }
    return { active: true, autoRelease: false };
  }

  /** Shows a floating bottom-center status toast (zero GPU blur filters, auto-dismissed via `tick`). */
  showToast(message: string, durationMs = DEFAULT_TOAST_DURATION_MS, nowPerfMs?: number): void {
    const doc = this.doc;
    if (!doc || !doc.body) return;
    if (!this.toastEl) {
      const el = doc.createElement('div');
      el.setAttribute('role', 'status');
      el.setAttribute('aria-live', 'polite');
      el.style.cssText =
        'position:fixed;bottom:50px;left:50%;transform:translate3d(-50%,8px,0);z-index:84;pointer-events:none;' +
        'padding:7px 14px;border-radius:999px;background:rgba(9,13,20,0.94);border:1px solid rgba(57,211,83,0.68);' +
        'box-shadow:0 6px 24px rgba(0,0,0,0.52);font-family:var(--font-mono,"JetBrains Mono",monospace);' +
        'font-size:11.5px;font-weight:700;letter-spacing:0.03em;color:#e6ffec;opacity:0;transition:opacity 150ms ease,transform 150ms ease;';
      doc.body.appendChild(el);
      this.toastEl = el;
    }
    const now = nowPerfMs !== undefined && Number.isFinite(nowPerfMs) ? nowPerfMs : this.clockNow();
    this.toastEl.textContent = message;
    this.toastEl.style.opacity = '1';
    this.toastEl.style.transform = 'translate3d(-50%,0,0)';
    this.toastVisible = true;
    this.toastHideAtMs = now + Math.max(200, durationMs);
    this.domWrites++;
  }

  isToastVisible(): boolean {
    return this.toastVisible;
  }

  /**
   * Advances time-based HUD auto-hide timers (`toast`, `announceBanner`, and `dp2Hud` `Break!` flash)
   * with strictly 0 DOM writes while idle.
   */
  tick(nowPerfMs?: number): void {
    const now = nowPerfMs !== undefined && Number.isFinite(nowPerfMs) ? nowPerfMs : this.clockNow();
    this.dp2Hud?.tickPreRoundBreakFlash(now);

    if (this.toastVisible && this.toastEl && now >= this.toastHideAtMs) {
      this.toastEl.style.opacity = '0';
      this.toastEl.style.transform = 'translate3d(-50%,8px,0)';
      this.toastVisible = false;
      this.toastHideAtMs = 0;
      this.domWrites++;
    }

    if (this.announceHideAtMs > 0 && now >= this.announceHideAtMs) {
      this.announceHideAtMs = 0;
      if (this.dom.announceBanner && !this.dom.announceBanner.classList.contains('hidden')) {
        this.dom.announceBanner.classList.add('hidden');
        this.domWrites++;
      }
    }
  }

  /**
   * Samples one frame duration into the zero-GC ring, updates the 30 Hz sparkline when enabled,
   * and updates `#perf-chip`, `#map-chip`, and `#frametime-mode` at 4 Hz.
   */
  updatePerfTelemetry(input: PerfTelemetryFrameInput): void {
    const { nowPerfMs, frameMs } = input;
    const nativeHz = this.hzDetector.pushFrameMs(frameMs);
    this.frameTimesMs[this.frameRingIdx] = frameMs;
    this.frameRingIdx = (this.frameRingIdx + 1) & (PERF_FRAME_RING_SIZE - 1);
    if (this.frameRingFilled < PERF_FRAME_RING_SIZE) {
      this.frameRingFilled++;
    }

    const hudVisible = !this.dom.hudEl || !this.dom.hudEl.classList.contains('hidden');
    if (
      input.showGraph &&
      this.sparkline &&
      hudVisible &&
      nowPerfMs - this.lastSparklineDrawMs >= PERF_SPARKLINE_INTERVAL_MS
    ) {
      this.lastSparklineDrawMs = nowPerfMs;
      this.sparkline.draw(
        this.frameTimesMs,
        this.frameRingIdx,
        this.frameRingFilled,
        this.lastP99Ms,
        nativeHz,
      );
    }

    if (nowPerfMs - this.lastHudPerfUpdateMs < PERF_CHIP_INTERVAL_MS || this.frameRingFilled < 8) {
      return;
    }
    this.lastHudPerfUpdateMs = nowPerfMs;

    const metrics = computePerfMetricsInto(
      this.frameTimesMs,
      this.frameSortScratch,
      this.frameRingFilled,
      this.perfMetricsScratch,
    );
    this.lastP99Ms = metrics.p99Ms;
    this.lastMeasuredFps = metrics.fps;

    if (this.dom.perfChip) {
      this.dom.perfChip.textContent = formatPerfChipText(
        input.backendLabel,
        metrics.fps,
        metrics.onePctLow,
        metrics.p99Ms,
        nativeHz,
      );
      this.domWrites++;
    }

    if (this.dom.mapChip) {
      if (input.isReplaying) {
        this.dom.mapChip.textContent =
          input.replayMapChipText || `${formatMapDisplayName(input.mapName)} · Replay`;
      } else {
        const netHz = input.snapHz
          ? `${Math.round(input.snapHz)}Hz`
          : input.binaryActive
            ? '64Hz'
            : '32Hz';
        const netTag = `${netHz} ${input.binaryActive ? 'BIN' : 'JSON'}`;
        this.dom.mapChip.textContent = `${formatMapDisplayName(input.mapName)} · ${netTag} · ${input.netKbps.toFixed(0)}KB/s · ${input.rttMs}ms · ${input.drawCalls}c`;
      }
      this.domWrites++;
    }

    if (this.dom.frametimeModeEl) {
      this.dom.frametimeModeEl.textContent = input.modeTag;
      this.domWrites++;
    }

    if (nowPerfMs >= this.lowFpsGraceUntilPerfMs && input.inLiveMatchHud && !input.isReplaying) {
      const tip = this.lowFpsAdvisor.update(0.25, metrics.fps, nativeHz, input.preset);
      if (tip) {
        this.showToast(tip, 4200, nowPerfMs);
      }
    }
  }

  /**
   * Zero-GC playtest telemetry forwarding (`<= 12 Hz` throttled inside `PlaytestHudController`,
   * 0 DOM writes & 0 heap allocations when hidden).
   */
  updatePlaytestTelemetry(input: PlaytestFrameUpdateInput): void {
    const hud = this.playtestHud;
    if (!hud || !hud.isEnabled()) return;
    const ps = this.playtestSample;
    ps.mapName = formatMapDisplayName(input.mapName);
    ps.mode = input.mode;
    ps.x = input.x;
    ps.y = input.y;
    ps.z = input.z;
    ps.speed2d = input.speed2d;
    ps.moveState = input.moveState;
    ps.marker = input.marker;
    ps.hand = input.hand;
    ps.gamma = input.gamma;
    ps.rttMs = input.rttMs;
    ps.jitterMs = input.jitterMs;
    ps.reconcileCorrections = input.reconcileCorrections;
    hud.update(ps, input.nowPerfMs);
  }

  /**
   * Updates Intermission Map Vote and Callvote banners strictly via `createElement` + `textContent`
   * (zero HTML injection sinks, strict dirty-checking).
   */
  updateVoteOverlay(input: VoteOverlayUpdateInput): void {
    const { snap, vote, lobbyOpen, joinedRoom } = input;
    const intermissionActive = Boolean(
      joinedRoom && snap?.matchOver && vote?.kind === 'intermission',
    );

    const overlay = this.dom.intermissionVoteOverlayEl;
    if (intermissionActive && !lobbyOpen && snap && vote && overlay) {
      overlay.classList.remove('hidden');
      const remSec = Math.max(0, Math.ceil(Math.max(0, input.remainingVoteMs) / 1000));
      let digest = `${vote.reason}|${getTeamScore(snap.scores, 1)}-${getTeamScore(snap.scores, 2)}-${getTeamScore(snap.scores, 3)}-${getTeamScore(snap.scores, 4)}|${remSec}|${vote.winnerMap ?? ''}|${input.localVoteChoice ?? ''}|${vote.voterCount}/${vote.humanCount}|${snap.mvpId ?? ''}|${input.postMatchScoreline ?? ''}|`;
      for (let i = 0; i < vote.candidates.length; i++) {
        const c = vote.candidates[i];
        digest += `${c.mapName}:${c.votes},`;
      }
      if (digest !== this.lastIntermissionDigest) {
        this.lastIntermissionDigest = digest;
        if (this.dom.voteWinnerTitleEl) {
          this.dom.voteWinnerTitleEl.textContent = vote.reason || 'Match Complete';
        }
        if (this.dom.voteFinalScoreEl) {
          if (input.postMatchScoreline) {
            this.dom.voteFinalScoreEl.textContent = `${input.postMatchScoreline} · ${formatModeBadgeLabel(snap.mode, snap.roundNumber)}`;
          } else {
            const t1 = formatMapDisplayName(getTeamColor(snap.teamColors, 1));
            const t2 = formatMapDisplayName(getTeamColor(snap.teamColors, 2));
            this.dom.voteFinalScoreEl.textContent = `${t1} ${getTeamScore(snap.scores, 1)} – ${getTeamScore(snap.scores, 2)} ${t2} · ${formatModeBadgeLabel(snap.mode, snap.roundNumber)}`;
          }
        }
        if (this.dom.voteCountdownEl) {
          this.dom.voteCountdownEl.textContent = vote.winnerMap
            ? `Loading ${formatMapDisplayName(vote.winnerMap)}...`
            : `Next Map in ${remSec}s`;
        }

        let totalVotes = 0;
        for (let i = 0; i < vote.candidates.length; i++) totalVotes += vote.candidates[i].votes;
        const denom = Math.max(1, totalVotes, vote.humanCount);
        if (this.dom.voteTallyMetaEl) {
          this.dom.voteTallyMetaEl.textContent =
            totalVotes === 1 ? '1 vote cast' : `${totalVotes} votes cast`;
        }

        const candHost = this.dom.voteCandidatesEl;
        const doc = this.doc;
        if (candHost && doc) {
          candHost.textContent = '';
          const count = Math.min(4, vote.candidates.length);
          for (let i = 0; i < count; i++) {
            const cand = vote.candidates[i];
            const card = doc.createElement('button');
            card.type = 'button';
            const isChosen = input.localVoteChoice === cand.mapName;
            const isWinner = vote.winnerMap === cand.mapName;
            card.className = `vote-map-card${isChosen ? ' voted' : ''}${isWinner ? ' winner' : ''}`;

            const top = doc.createElement('div');
            top.className = 'vote-map-top';
            const keyBadge = doc.createElement('span');
            keyBadge.className = 'vote-key-badge';
            keyBadge.textContent = `[${i + 1}]`;
            const countPill = doc.createElement('span');
            countPill.className = 'vote-count-pill';
            countPill.textContent = cand.votes === 1 ? '1 vote' : `${cand.votes} votes`;
            top.appendChild(keyBadge);
            top.appendChild(countPill);

            const titleEl = doc.createElement('div');
            titleEl.className = 'vote-map-title';
            titleEl.textContent = cand.title || formatMapDisplayName(cand.mapName);

            const slugEl = doc.createElement('div');
            slugEl.className = 'vote-map-slug';
            slugEl.textContent = cand.mode
              ? `${formatMapDisplayName(cand.mapName)} · ${cand.mode.toUpperCase()}`
              : formatMapDisplayName(cand.mapName);

            const track = doc.createElement('div');
            track.className = 'vote-bar-track';
            const fill = doc.createElement('div');
            fill.className = 'vote-bar-fill';
            const pct = totalVotes > 0 ? Math.min(100, Math.round((cand.votes / denom) * 100)) : 0;
            fill.style.width = `${pct}%`;
            track.appendChild(fill);

            card.appendChild(top);
            card.appendChild(titleEl);
            card.appendChild(slugEl);
            card.appendChild(track);
            const mapChoice = cand.mapName;
            card.addEventListener('click', () => {
              this.callbacks.onCastIntermissionVote?.(mapChoice);
            });
            candHost.appendChild(card);
          }
        }
        this.domWrites++;
      }
    } else if (overlay && !overlay.classList.contains('hidden')) {
      overlay.classList.add('hidden');
      this.lastIntermissionDigest = '';
      this.domWrites++;
    }

    const callvoteActive = Boolean(joinedRoom && vote?.kind === 'callvote' && !vote.winnerMap && !lobbyOpen);
    const cvBanner = this.dom.callvoteBannerEl;
    if (callvoteActive && vote && cvBanner) {
      const yesVotes = vote.candidates[0]?.votes ?? 0;
      const noVotes = vote.candidates[1]?.votes ?? 0;
      const secs = Math.max(0, Math.ceil(Math.max(0, input.remainingVoteMs) / 1000));
      const cvDigest = `${vote.reason}|${vote.callvoteKind ?? ''}|${vote.callvoteValue ?? ''}|${yesVotes}|${noVotes}|${secs}|${String(input.localCallvoteChoice)}`;
      if (cvDigest !== this.lastCallvoteDigest) {
        this.lastCallvoteDigest = cvDigest;
        if (this.dom.callvoteTextEl) {
          this.dom.callvoteTextEl.textContent = `Vote: ${vote.reason} · Yes ${yesVotes} / No ${noVotes} · ${secs}s · [F5] Yes · [F6] No`;
        }
        this.dom.callvoteYesBtn?.classList.toggle('chosen', input.localCallvoteChoice === true);
        this.dom.callvoteNoBtn?.classList.toggle('chosen', input.localCallvoteChoice === false);
        this.domWrites++;
      }
      cvBanner.classList.remove('hidden');
    } else if (cvBanner && !cvBanner.classList.contains('hidden')) {
      cvBanner.classList.add('hidden');
      this.lastCallvoteDigest = '';
      this.domWrites++;
    }
  }

  /** Resets match-scoped digests & transient banners cleanly on join/leave/map switch. */
  resetForMatch(): void {
    this.lastHudDigest = '';
    this.lastSlotHighlightMarker = null;
    this.lastSeenAnnouncementId = -1;
    this.announceHideAtMs = 0;
    this.lastKillfeedLen = -1;
    this.lastKillfeedFirstId = -1;
    this.lastKillfeedLastId = -1;
    this.lastSpeedInt = -1;
    this.lastSpeedTier = -1;
    this.lastSpectateBannerDigest = 'hidden';
    this.lastIntermissionDigest = '';
    this.lastCallvoteDigest = '';
    this.hideGrenadeCook();
    this.dom.announceBanner?.classList.add('hidden');
    this.dom.flagBanner?.classList.add('hidden');
    this.dom.elimOverlay?.classList.add('hidden');
    this.dom.spectateBannerEl?.classList.add('hidden');
    this.dom.callvoteBannerEl?.classList.add('hidden');
    this.dom.intermissionVoteOverlayEl?.classList.add('hidden');
  }

  /** Resets only HUD digest caches so the next snapshot forces a full UI sync. */
  invalidateDigests(): void {
    this.lastHudDigest = '';
    this.lastIntermissionDigest = '';
    this.lastCallvoteDigest = '';
  }

  /** Removes dynamically mounted toast DOM cleanly on teardown. */
  dispose(): void {
    this.announceHideAtMs = 0;
    this.toastHideAtMs = 0;
    this.toastVisible = false;
    if (this.toastEl?.parentNode) {
      this.toastEl.parentNode.removeChild(this.toastEl);
    }
    this.toastEl = null;
  }
}
