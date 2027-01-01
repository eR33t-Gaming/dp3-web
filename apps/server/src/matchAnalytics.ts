import {
  DEFAULT_TEAM_COLORS,
  getTeamColor,
  type TeamColor,
  type TeamColorsMap,
  type TeamId,
  type TeamScoresMap,
  type Vec3,
} from '@dp3/bsp';
import {
  MEDALS,
  leadMedal,
  type MedalEvent,
  type MedalId,
  MARKER_PROFILES,
  getTeamScore,
  isGameMode,
  type GameMode,
  type HitZone,
  type MarkerId,
  type SplatEvent,
  type WorldSnapshot,
} from '@dp3/sim';
import { cardHighlightsFor, describeMedal, markSpotlights } from './medalHighlights.js';

/** Fixed 32×32 overhead heatmap resolution (1,024 cells per layer). */
export const HEATMAP_GRID_SIZE = 32;
export const HEATMAP_CELL_COUNT = HEATMAP_GRID_SIZE * HEATMAP_GRID_SIZE;

/** Hard serialized JSON payload budget per completed match (< 50 KB). */
export const MAX_MATCH_BYTES_BUDGET = 50_000;

/** Hard upper bound on tracked players per match summary. */
export const MAX_PLAYERS = 64;

/** Hard upper bound on retained chronological highlights per match. */
export const MAX_HIGHLIGHTS = 32;

/** Default position-sampling interval for overhead flag-path density (~2 Hz). */
export const DEFAULT_SAMPLE_INTERVAL_MS = 500;

/** Legacy timeline fallback for snapshots without an authoritative medal feed. */
export const DEFAULT_MULTI_KILL_WINDOW_MS = 4_000;

/** Default FIFO retention cap for `MatchAnalyticsHistory`. */
export const DEFAULT_HISTORY_LIMIT = 25;

const ALL_MARKER_IDS: readonly MarkerId[] = Object.freeze([
  'pgp',
  'trracer',
  'stingray',
  'vm68',
  'spyder',
  'carbine',
  'autococker',
  'automag',
]);

const MARKER_INDEX: Readonly<Record<MarkerId, number>> = Object.freeze({
  pgp: 0,
  trracer: 1,
  stingray: 2,
  vm68: 3,
  spyder: 4,
  carbine: 5,
  autococker: 6,
  automag: 7,
});

const TEAM_HEX_COLORS: Readonly<Record<TeamColor, number>> = Object.freeze({
  red: 0xff4f5e,
  blue: 0x3ea6ff,
  yellow: 0xfacc15,
  purple: 0xc084fc,
});

const NEUTRAL_RECAP_HEX = 0x39d353;

export type HitZoneBucket = 'head' | 'torso' | 'arm' | 'leg';

export interface HitZoneBreakdown {
  head: number;
  torso: number;
  arm: number;
  leg: number;
}

export interface HeatmapBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

export interface MatchHeatmapLayers {
  eliminations: number[];
  flagPaths: number[];
  shotHotZones: number[];
}

export interface MatchHeatmapPeaks {
  eliminations: number;
  flagPaths: number;
  shotHotZones: number;
}

export interface MatchHeatmapData {
  width: typeof HEATMAP_GRID_SIZE;
  height: typeof HEATMAP_GRID_SIZE;
  bounds: HeatmapBounds;
  layers: MatchHeatmapLayers;
  peakValues: MatchHeatmapPeaks;
}

export type MatchHighlightKind = 'multi_kill' | 'clutch_round' | 'decisive_capture' | 'medal';

export interface MatchHighlight {
  id: number;
  kind: MatchHighlightKind;
  medal?: MedalId;
  spotlight?: 1 | 2;
  timestampMs: number;
  playerId?: string;
  playerName?: string;
  team: TeamId;
  label: string;
  description: string;
  origin?: Vec3;
  count?: number;
  roundNumber?: number;
}

export interface PlayerMarkerUsage {
  shots: number;
  kills: number;
  directHits?: number;
  accuracyPct?: number;
}

export interface MatchWeaponStat {
  marker: MarkerId;
  label: string;
  shotsFired: number;
  directHits: number;
  kills: number;
  accuracyPct: number;
}

export interface PlayerAnalyticsSummary {
  id: string;
  name: string;
  team: TeamId;
  isBot: boolean;
  shotsFired: number;
  directHits: number;
  accuracyPct: number;
  hitZones: HitZoneBreakdown;
  kills: number;
  deaths: number;
  captures: number;
  returns: number;
  assists: number;
  bestStreak: number;
  favoriteMarker: MarkerId | null;
  markerStats?: Partial<Record<MarkerId, PlayerMarkerUsage>>;
  mvpScore: number;
}

export interface MatchMvpSummary {
  playerId: string;
  name: string;
  team: TeamId;
  mvpScore: number;
  kills: number;
  captures: number;
  accuracyPct: number;
  bestStreak: number;
}

export interface MatchAnalyticsTotals {
  shotsFired: number;
  directHits: number;
  accuracyPct: number;
  kills: number;
  captures: number;
  returns: number;
  flagGrabs: number;
  positionSamples: number;
}

export interface MatchSummaryRecord {
  matchId: string;
  roomId: string;
  scrimSlug?: string;
  mapName: string;
  mapTitle: string;
  mode: GameMode;
  startedAtMs: number;
  endedAtMs: number;
  durationMs: number;
  activeTeamCount: 2 | 4;
  scores: TeamScoresMap;
  teamColors: TeamColorsMap;
  winningTeam: TeamId | null;
  roundsPlayed: number;
  finalized: boolean;
  mvp: MatchMvpSummary | null;
  totals: MatchAnalyticsTotals;
  weaponBreakdown?: MatchWeaponStat[];
  players: PlayerAnalyticsSummary[];
  heatmap: MatchHeatmapData;
  highlights: MatchHighlight[];
}

export interface RecentMatchRecord extends MatchSummaryRecord {
  discordRecap: DiscordMatchRecap;
}

export interface MatchAnalyticsInitOptions {
  matchId?: string;
  roomId: string;
  scrimSlug?: string | null;
  mapName: string;
  mapTitle?: string;
  mode: GameMode;
  activeTeamCount?: 2 | 4;
  teamColors?: TeamColorsMap;
  mapBounds?: { mins: Vec3; maxs: Vec3 } | HeatmapBounds;
  startedAtMs?: number;
  /** Simulation clock when this match began, including same-map restarts. */
  worldStartMs?: number;
  sampleIntervalMs?: number;
  multiKillWindowMs?: number;
  maxPlayers?: number;
  maxHighlights?: number;
  scoreLimit?: number;
}

export interface RegisterPlayerInput {
  id: string;
  name: string;
  team: TeamId;
  isBot?: boolean;
}

export interface RecordShotInput {
  shooterId: string;
  marker: MarkerId;
  origin: Vec3;
  timestampMs?: number;
}

export interface RecordKillInput {
  killerId?: string;
  killerName: string;
  killerTeam: TeamId;
  victimId?: string;
  victimName: string;
  victimTeam: TeamId;
  marker: MarkerId;
  cause?: 'marker' | 'grenade';
  origin?: Vec3;
  timestampMs: number;
  assistPlayerId?: string;
}

export interface RecordFlagEventInput {
  kind: 'grab' | 'capture' | 'return' | 'drop';
  playerId?: string;
  playerName?: string;
  team: TeamId;
  origin?: Vec3;
  timestampMs: number;
  scoresAfter?: TeamScoresMap;
  isWinningCapture?: boolean;
}

export interface RecordRoundWinInput {
  winningTeam: TeamId;
  roundNumber: number;
  timestampMs: number;
  survivingPlayerIds?: string[];
  scoresAfter?: TeamScoresMap;
}

export interface TickPositionPlayerInput {
  id: string;
  team: TeamId;
  alive: boolean;
  origin: Vec3;
  carryingFlagId?: string | null;
}

export interface FinalizeMatchOptions {
  endedAtMs?: number;
  scores?: TeamScoresMap;
  winningTeam?: TeamId | null;
  roundsPlayed?: number;
}

export interface DiscordMatchRecapField {
  name: string;
  value: string;
  inline?: boolean;
}

export interface DiscordMatchRecap {
  title: string;
  subtitle: string;
  summaryLine: string;
  colorHex: number;
  fields: DiscordMatchRecapField[];
  highlights: string[];
  footer: string;
  markdown: string;
}

interface InternalPlayerStats {
  id: string;
  name: string;
  team: TeamId;
  isBot: boolean;
  shotsFired: number;
  directHits: number;
  headHits: number;
  torsoHits: number;
  armHits: number;
  legHits: number;
  kills: number;
  deaths: number;
  captures: number;
  returns: number;
  assists: number;
  currentStreak: number;
  bestStreak: number;
  shotsByMarker: Uint32Array;
  hitsByMarker: Uint32Array;
  killsByMarker: Uint32Array;
  lastShotMarker: MarkerId | null;
  chainCount: number;
  chainLastKillMs: number;
  chainHighlightId: number;
}

interface InternalHighlightEntry extends MatchHighlight {
  priority: number;
}

let matchIdCounter = 0;

function sanitizeLabel(raw: string, maxLen: number, fallback = 'Unknown'): string {
  const cleaned = raw.replace(/[\r\n\t]+/g, ' ').trim();
  if (!cleaned) return fallback;
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

function normalizeTeamColors(
  raw: TeamColorsMap | undefined,
  activeTeamCount: 2 | 4,
): TeamColorsMap {
  const base: TeamColorsMap = {
    1: raw?.[1] ?? DEFAULT_TEAM_COLORS[1],
    2: raw?.[2] ?? DEFAULT_TEAM_COLORS[2],
  };
  if (activeTeamCount === 4 || raw?.[3] || raw?.[4]) {
    base[3] = raw?.[3] ?? DEFAULT_TEAM_COLORS[3] ?? 'yellow';
    base[4] = raw?.[4] ?? DEFAULT_TEAM_COLORS[4] ?? 'purple';
  }
  return base;
}

function normalizeScores(
  raw: TeamScoresMap | undefined,
  activeTeamCount: 2 | 4,
): TeamScoresMap {
  const out: TeamScoresMap = {
    1: Math.max(0, Math.round(raw?.[1] ?? 0)),
    2: Math.max(0, Math.round(raw?.[2] ?? 0)),
  };
  if (activeTeamCount === 4 || raw?.[3] !== undefined || raw?.[4] !== undefined) {
    out[3] = Math.max(0, Math.round(raw?.[3] ?? 0));
    out[4] = Math.max(0, Math.round(raw?.[4] ?? 0));
  }
  return out;
}

function normalizeBounds(
  raw?: { mins: Vec3; maxs: Vec3 } | HeatmapBounds,
): HeatmapBounds {
  if (!raw) {
    return { minX: -2048, maxX: 2048, minY: -2048, maxY: 2048 };
  }
  let minX: number;
  let maxX: number;
  let minY: number;
  let maxY: number;
  if ('mins' in raw && 'maxs' in raw) {
    minX = raw.mins[0];
    maxX = raw.maxs[0];
    minY = raw.mins[1];
    maxY = raw.maxs[1];
  } else {
    minX = raw.minX;
    maxX = raw.maxX;
    minY = raw.minY;
    maxY = raw.maxY;
  }
  if (!Number.isFinite(minX) || !Number.isFinite(maxX)) {
    minX = -2048;
    maxX = 2048;
  }
  if (!Number.isFinite(minY) || !Number.isFinite(maxY)) {
    minY = -2048;
    maxY = 2048;
  }
  if (maxX < minX) {
    const tmp = minX;
    minX = maxX;
    maxX = tmp;
  }
  if (maxY < minY) {
    const tmp = minY;
    minY = maxY;
    maxY = tmp;
  }
  if (maxX - minX < 1) {
    minX -= 0.5;
    maxX += 0.5;
  }
  if (maxY - minY < 1) {
    minY -= 0.5;
    maxY += 0.5;
  }
  return {
    minX: Math.round(minX * 100) / 100,
    maxX: Math.round(maxX * 100) / 100,
    minY: Math.round(minY * 100) / 100,
    maxY: Math.round(maxY * 100) / 100,
  };
}

/**
 * Maps fine-grained `@dp3/sim` `HitZone` values into the 4 canonical analytics buckets
 * (`arm_l` and `arm_r` merge cleanly into `'arm'`).
 */
export function mapHitZoneToBucket(zone: HitZone | undefined): HitZoneBucket | null {
  switch (zone) {
    case 'head':
      return 'head';
    case 'torso':
      return 'torso';
    case 'arm_l':
    case 'arm_r':
      return 'arm';
    case 'leg':
      return 'leg';
    default:
      return null;
  }
}

function quantizeGridLayer(grid: Uint16Array): { values: number[]; peak: number } {
  let peak = 0;
  for (let i = 0; i < HEATMAP_CELL_COUNT; i++) {
    const v = grid[i];
    if (v > peak) peak = v;
  }
  const values = new Array<number>(HEATMAP_CELL_COUNT);
  if (peak === 0) {
    for (let i = 0; i < HEATMAP_CELL_COUNT; i++) values[i] = 0;
    return { values, peak: 0 };
  }
  const scale = 255 / peak;
  for (let i = 0; i < HEATMAP_CELL_COUNT; i++) {
    const v = grid[i];
    if (v === 0) {
      values[i] = 0;
    } else {
      const q = Math.round(v * scale);
      values[i] = q < 1 ? 1 : q > 255 ? 255 : q;
    }
  }
  return { values, peak };
}

function multiKillLabel(count: number): string {
  if (count <= 2) return 'Double Kill';
  if (count === 3) return 'Triple Kill';
  if (count === 4) return 'Quad Kill';
  return `Mega Kill (${count}x)`;
}

function multiKillPriority(count: number): number {
  if (count >= 5) return 30;
  if (count === 4) return 26;
  if (count === 3) return 20;
  return 10;
}

function computeAccuracyPct(directHits: number, shotsFired: number): number {
  if (shotsFired <= 0 || directHits <= 0) return 0;
  const pct = (directHits / shotsFired) * 100;
  const clamped = pct > 100 ? 100 : pct;
  return Math.round(clamped * 10) / 10;
}

function computeMvpScore(p: {
  kills: number;
  deaths: number;
  captures: number;
  returns: number;
  assists: number;
  bestStreak: number;
  accuracyPct: number;
}): number {
  const raw =
    p.kills * 100 +
    p.captures * 250 +
    p.returns * 75 +
    p.assists * 35 +
    p.bestStreak * 25 +
    Math.round(p.accuracyPct * 0.5) -
    p.deaths * 15;
  return Math.max(0, Math.round(raw));
}

function buildPlayerMarkerStats(
  p: InternalPlayerStats,
): Partial<Record<MarkerId, PlayerMarkerUsage>> | undefined {
  let stats: Partial<Record<MarkerId, PlayerMarkerUsage>> | undefined;
  for (let i = 0; i < ALL_MARKER_IDS.length; i++) {
    const shots = p.shotsByMarker[i];
    const directHits = p.hitsByMarker[i];
    const kills = p.killsByMarker[i];
    if (shots === 0 && directHits === 0 && kills === 0) continue;
    if (!stats) stats = {};
    stats[ALL_MARKER_IDS[i]] = {
      shots,
      directHits,
      kills,
      accuracyPct: computeAccuracyPct(directHits, shots),
    };
  }
  return stats;
}

function resolveFavoriteMarkerFromCounts(
  shotsByMarker: Uint32Array,
  killsByMarker: Uint32Array,
): MarkerId | null {
  let bestIdx = -1;
  let bestShots = 0;
  let bestKills = 0;
  for (let i = 0; i < ALL_MARKER_IDS.length; i++) {
    const s = shotsByMarker[i];
    const k = killsByMarker[i];
    if (s === 0 && k === 0) continue;
    if (
      bestIdx === -1 ||
      s > bestShots ||
      (s === bestShots && k > bestKills)
    ) {
      bestIdx = i;
      bestShots = s;
      bestKills = k;
    }
  }
  return bestIdx >= 0 ? ALL_MARKER_IDS[bestIdx] : null;
}

function resolveFavoriteMarker(p: InternalPlayerStats): MarkerId | null {
  return resolveFavoriteMarkerFromCounts(p.shotsByMarker, p.killsByMarker);
}

function resolveWinningTeam(
  scores: TeamScoresMap,
  activeTeamCount: 2 | 4,
): TeamId | null {
  const teams: readonly TeamId[] = activeTeamCount === 4 ? [1, 2, 3, 4] : [1, 2];
  let bestTeam: TeamId | null = null;
  let bestScore = 0;
  let tied = false;
  for (let i = 0; i < teams.length; i++) {
    const tid = teams[i];
    const sc = getTeamScore(scores, tid);
    if (sc > bestScore) {
      bestScore = sc;
      bestTeam = tid;
      tied = false;
    } else if (sc > 0 && sc === bestScore) {
      tied = true;
    }
  }
  if (bestScore <= 0 || tied) return null;
  return bestTeam;
}

function formatDurationClock(durationMs: number): string {
  const totalSec = Math.max(0, Math.round(durationMs / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

function formatHighlightOffset(timestampMs: number, startedAtMs: number): string {
  const delta = Math.max(0, timestampMs - startedAtMs);
  return formatDurationClock(delta);
}

/**
 * Zero-GC-friendly, strictly memory-bounded (`< 50 KB` serialized JSON) server-side
 * match telemetry, 32×32 overhead heatmap, and highlight collector.
 */
export class MatchAnalyticsCollector {
  readonly matchId: string;
  readonly roomId: string;
  readonly scrimSlug?: string;
  readonly mapName: string;
  readonly mapTitle: string;
  readonly mode: GameMode;
  readonly startedAtMs: number;
  readonly bounds: HeatmapBounds;

  private activeTeamCount: 2 | 4;
  private teamColors: TeamColorsMap;
  private latestScores: TeamScoresMap;
  private roundsPlayed = 0;
  private readonly sampleIntervalMs: number;
  private readonly multiKillWindowMs: number;
  private readonly maxPlayers: number;
  private readonly maxHighlights: number;
  private readonly scoreLimit: number;

  // Fixed preallocated 32×32 Uint16Array heatmap accumulators (ZERO per-event heap allocations!)
  private readonly elimGrid = new Uint16Array(HEATMAP_CELL_COUNT);
  private readonly flagPathGrid = new Uint16Array(HEATMAP_CELL_COUNT);
  private readonly shotGrid = new Uint16Array(HEATMAP_CELL_COUNT);

  private readonly players = new Map<string, InternalPlayerStats>();
  private readonly playerIdByLowerName = new Map<string, string>();
  private readonly highlights: InternalHighlightEntry[] = [];
  private nextHighlightId = 1;

  private lastPositionSampleMs = -1;
  private lastEventTimestampMs: number;
  private finalizedSummary: MatchSummaryRecord | null = null;

  // Global totals (tracked independently of MAX_PLAYERS cap so stress aggregates stay exact)
  private totalShotsFired = 0;
  private totalDirectHits = 0;
  private totalKills = 0;
  private totalCaptures = 0;
  private totalReturns = 0;
  private totalFlagGrabs = 0;
  private totalPositionSamples = 0;

  // Match-level per-marker totals (independent of MAX_PLAYERS cap)
  private readonly shotsByMarker = new Uint32Array(ALL_MARKER_IDS.length);
  private readonly hitsByMarker = new Uint32Array(ALL_MARKER_IDS.length);
  private readonly killsByMarker = new Uint32Array(ALL_MARKER_IDS.length);

  // Snapshot delta deduplication cursors for `ingestSnapshotDelta(snap)`
  private lastIngestedShotId = 0;
  private lastIngestedSplatId = 0;
  private lastIngestedKillId = 0;
  private lastMedalId = 0;
  private readonly worldStartMs: number;
  private lastIngestedAnnouncementId = 0;
  private lastIngestedRoundNumber = 0;
  private readonly prevAliveTeamSlots: readonly [string[], string[], string[], string[]] = [
    [],
    [],
    [],
    [],
  ];

  private readonly invSpanX: number;
  private readonly invSpanY: number;

  constructor(options: MatchAnalyticsInitOptions) {
    this.startedAtMs =
      typeof options.startedAtMs === 'number' && Number.isFinite(options.startedAtMs)
        ? Math.round(options.startedAtMs)
        : Date.now();
    this.lastEventTimestampMs = this.startedAtMs;
    this.worldStartMs = options.worldStartMs ?? 0;
    this.matchId = sanitizeLabel(
      options.matchId ?? `match-${this.startedAtMs}-${++matchIdCounter}`,
      64,
      `match-${++matchIdCounter}`,
    );
    this.roomId = sanitizeLabel(options.roomId, 32, 'room-1');
    if (options.scrimSlug) {
      const cleanSlug = sanitizeLabel(options.scrimSlug, 32, '');
      if (cleanSlug) this.scrimSlug = cleanSlug;
    }
    this.mapName = sanitizeLabel(options.mapName, 48, 'pbcup');
    this.mapTitle = sanitizeLabel(options.mapTitle ?? options.mapName, 64, this.mapName);
    this.mode = options.mode;
    this.activeTeamCount = options.activeTeamCount === 4 ? 4 : 2;
    this.teamColors = normalizeTeamColors(options.teamColors, this.activeTeamCount);
    this.latestScores = normalizeScores(undefined, this.activeTeamCount);
    this.bounds = normalizeBounds(options.mapBounds);
    this.invSpanX = 1 / Math.max(1e-6, this.bounds.maxX - this.bounds.minX);
    this.invSpanY = 1 / Math.max(1e-6, this.bounds.maxY - this.bounds.minY);

    this.sampleIntervalMs =
      typeof options.sampleIntervalMs === 'number' &&
      Number.isFinite(options.sampleIntervalMs) &&
      options.sampleIntervalMs >= 16
        ? options.sampleIntervalMs
        : DEFAULT_SAMPLE_INTERVAL_MS;
    this.multiKillWindowMs =
      typeof options.multiKillWindowMs === 'number' &&
      Number.isFinite(options.multiKillWindowMs) &&
      options.multiKillWindowMs >= 250
        ? options.multiKillWindowMs
        : DEFAULT_MULTI_KILL_WINDOW_MS;
    this.maxPlayers = Math.max(
      1,
      Math.min(MAX_PLAYERS, Math.round(options.maxPlayers ?? MAX_PLAYERS)),
    );
    this.maxHighlights = Math.max(
      1,
      Math.min(MAX_HIGHLIGHTS, Math.round(options.maxHighlights ?? MAX_HIGHLIGHTS)),
    );
    this.scoreLimit =
      typeof options.scoreLimit === 'number' && Number.isFinite(options.scoreLimit) && options.scoreLimit > 0
        ? Math.round(options.scoreLimit)
        : 0;
  }

  private touchTimestamp(timestampMs?: number): number {
    const ts =
      typeof timestampMs === 'number' && Number.isFinite(timestampMs)
        ? Math.round(timestampMs)
        : this.lastEventTimestampMs;
    if (ts > this.lastEventTimestampMs) {
      this.lastEventTimestampMs = ts;
    }
    return ts;
  }

  private worldToCellIndex(origin: Vec3 | undefined): number {
    if (!origin) return -1;
    const x = origin[0];
    const y = origin[1];
    if (!Number.isFinite(x) || !Number.isFinite(y)) return -1;
    let nx = (x - this.bounds.minX) * this.invSpanX;
    let ny = (y - this.bounds.minY) * this.invSpanY;
    if (nx < 0) nx = 0;
    else if (nx > 1) nx = 1;
    if (ny < 0) ny = 0;
    else if (ny > 1) ny = 1;

    let gx = Math.floor(nx * HEATMAP_GRID_SIZE);
    let gy = Math.floor(ny * HEATMAP_GRID_SIZE);
    if (gx >= HEATMAP_GRID_SIZE) gx = HEATMAP_GRID_SIZE - 1;
    else if (gx < 0) gx = 0;
    if (gy >= HEATMAP_GRID_SIZE) gy = HEATMAP_GRID_SIZE - 1;
    else if (gy < 0) gy = 0;
    return gy * HEATMAP_GRID_SIZE + gx;
  }

  private stampGrid(grid: Uint16Array, origin: Vec3 | undefined): void {
    const idx = this.worldToCellIndex(origin);
    if (idx < 0) return;
    if (grid[idx] < 65535) {
      grid[idx] += 1;
    }
  }

  private getOrCreatePlayer(
    id: string,
    name: string,
    team: TeamId,
    isBot = false,
  ): InternalPlayerStats | null {
    const cleanId = sanitizeLabel(id, 48, '');
    if (!cleanId) return null;

    const existing = this.players.get(cleanId);
    if (existing) {
      const cleanName = sanitizeLabel(name, 32, existing.name);
      if (cleanName !== existing.name) {
        this.playerIdByLowerName.delete(existing.name.toLowerCase());
        existing.name = cleanName;
        this.playerIdByLowerName.set(cleanName.toLowerCase(), cleanId);
      }
      existing.team = team;
      if (team === 3 || team === 4) {
        this.activeTeamCount = 4;
        this.teamColors = normalizeTeamColors(this.teamColors, 4);
      }
      if (!isBot) existing.isBot = false;
      return existing;
    }

    if (this.players.size >= this.maxPlayers) {
      // Allow a human to replace a strictly zero-activity bot if table is full
      if (!isBot) {
        let evictId: string | null = null;
        for (const [candId, cand] of this.players.entries()) {
          if (
            cand.isBot &&
            cand.shotsFired === 0 &&
            cand.kills === 0 &&
            cand.captures === 0 &&
            cand.returns === 0
          ) {
            evictId = candId;
            break;
          }
        }
        if (evictId) {
          const evicted = this.players.get(evictId);
          this.players.delete(evictId);
          if (evicted) {
            this.playerIdByLowerName.delete(evicted.name.toLowerCase());
          }
        } else {
          return null;
        }
      } else {
        return null;
      }
    }

    const cleanName = sanitizeLabel(name, 32, cleanId);
    if (team === 3 || team === 4) {
      this.activeTeamCount = 4;
      this.teamColors = normalizeTeamColors(this.teamColors, 4);
    }

    const entry: InternalPlayerStats = {
      id: cleanId,
      name: cleanName,
      team,
      isBot,
      shotsFired: 0,
      directHits: 0,
      headHits: 0,
      torsoHits: 0,
      armHits: 0,
      legHits: 0,
      kills: 0,
      deaths: 0,
      captures: 0,
      returns: 0,
      assists: 0,
      currentStreak: 0,
      bestStreak: 0,
      shotsByMarker: new Uint32Array(ALL_MARKER_IDS.length),
      hitsByMarker: new Uint32Array(ALL_MARKER_IDS.length),
      killsByMarker: new Uint32Array(ALL_MARKER_IDS.length),
      lastShotMarker: null,
      chainCount: 0,
      chainLastKillMs: -1,
      chainHighlightId: 0,
    };
    this.players.set(cleanId, entry);
    this.playerIdByLowerName.set(cleanName.toLowerCase(), cleanId);
    return entry;
  }

  private resolvePlayerByIdOrName(
    id: string | undefined,
    name: string | undefined,
    team: TeamId,
  ): InternalPlayerStats | null {
    if (id) {
      const found = this.players.get(id);
      if (found) {
        if (name) {
          const clean = sanitizeLabel(name, 32, found.name);
          if (clean !== found.name) {
            this.playerIdByLowerName.delete(found.name.toLowerCase());
            found.name = clean;
            this.playerIdByLowerName.set(clean.toLowerCase(), found.id);
          }
        }
        found.team = team;
        return found;
      }
      return this.getOrCreatePlayer(id, name ?? id, team, false);
    }
    if (name) {
      const clean = sanitizeLabel(name, 32, '');
      if (!clean) return null;
      const mappedId = this.playerIdByLowerName.get(clean.toLowerCase());
      if (mappedId) {
        const found = this.players.get(mappedId);
        if (found) {
          found.team = team;
          return found;
        }
      }
      return this.getOrCreatePlayer(`name:${clean.toLowerCase()}`, clean, team, false);
    }
    return null;
  }

  private pushHighlight(entry: Omit<InternalHighlightEntry, 'id'>): InternalHighlightEntry | null {
    const item: InternalHighlightEntry = {
      ...entry,
      id: this.nextHighlightId++,
      label: sanitizeLabel(entry.label, 48, entry.kind),
      description: sanitizeLabel(entry.description, 120, entry.label),
      origin: entry.origin
        ? [
            Math.round(entry.origin[0]),
            Math.round(entry.origin[1]),
            Math.round(entry.origin[2]),
          ]
        : undefined,
    };

    if (this.highlights.length < this.maxHighlights) {
      this.highlights.push(item);
      return item;
    }

    // Bounded ring eviction: evict lowest-priority (oldest on tie) highlight if incoming is at least as significant
    let victimIdx = -1;
    let lowestPriority = Infinity;
    let oldestTs = Infinity;
    for (let i = 0; i < this.highlights.length; i++) {
      const h = this.highlights[i];
      if (
        h.priority < lowestPriority ||
        (h.priority === lowestPriority && h.timestampMs < oldestTs)
      ) {
        lowestPriority = h.priority;
        oldestTs = h.timestampMs;
        victimIdx = i;
      }
    }
    if (victimIdx >= 0 && item.priority >= lowestPriority) {
      this.highlights[victimIdx] = item;
      return item;
    }
    return null;
  }

  registerPlayer(p: RegisterPlayerInput): void {
    this.getOrCreatePlayer(p.id, p.name, p.team, Boolean(p.isBot));
  }

  endLife(id: string): void {
    const player = this.players.get(id);
    if (!player) return;
    player.currentStreak = 0;
    player.chainCount = 0;
    player.chainHighlightId = 0;
  }

  recordShot(ev: RecordShotInput): void {
    this.touchTimestamp(ev.timestampMs);
    this.totalShotsFired += 1;
    this.stampGrid(this.shotGrid, ev.origin);

    const mIdx = MARKER_INDEX[ev.marker];
    if (mIdx !== undefined) {
      this.shotsByMarker[mIdx] += 1;
    }

    const player =
      this.players.get(ev.shooterId) ??
      this.getOrCreatePlayer(ev.shooterId, ev.shooterId, 1, false);
    if (!player) return;

    player.shotsFired += 1;
    if (mIdx !== undefined) {
      player.shotsByMarker[mIdx] += 1;
      player.lastShotMarker = ev.marker;
    }
  }

  recordSplat(ev: SplatEvent, timestampMs?: number): void {
    this.touchTimestamp(timestampMs);
    if (!ev.hitPlayerId || !ev.shooterId || ev.hitPlayerId === ev.shooterId) {
      return;
    }

    this.totalDirectHits += 1;
    const shooter =
      this.players.get(ev.shooterId) ??
      this.getOrCreatePlayer(ev.shooterId, ev.shooterId, 1, false);

    const resolvedMarker: MarkerId | null = ev.grenadeBurst || ev.fromGrenade
      ? null
      : isKnownMarkerId(ev.marker)
        ? ev.marker
        : (shooter?.lastShotMarker ?? null);
    const mIdx = resolvedMarker !== null ? MARKER_INDEX[resolvedMarker] : undefined;
    if (mIdx !== undefined) {
      this.hitsByMarker[mIdx] += 1;
    }

    if (!shooter) return;

    shooter.directHits += 1;
    if (mIdx !== undefined) {
      shooter.hitsByMarker[mIdx] += 1;
    }
    const bucket = mapHitZoneToBucket(ev.hitZone);
    if (bucket === 'head') shooter.headHits += 1;
    else if (bucket === 'torso') shooter.torsoHits += 1;
    else if (bucket === 'arm') shooter.armHits += 1;
    else if (bucket === 'leg') shooter.legHits += 1;
  }

  recordKill(ev: RecordKillInput, deriveHighlights = true): void {
    const ts = this.touchTimestamp(ev.timestampMs);
    this.totalKills += 1;
    this.stampGrid(this.elimGrid, ev.origin);

    const killer = this.resolvePlayerByIdOrName(ev.killerId, ev.killerName, ev.killerTeam);
    const victim = this.resolvePlayerByIdOrName(ev.victimId, ev.victimName, ev.victimTeam);

    if (victim) {
      victim.deaths += 1;
      victim.currentStreak = 0;
      victim.chainCount = 0;
      victim.chainHighlightId = 0;
    }

    const isSelfOrTeamKill =
      (Boolean(ev.killerId) && Boolean(ev.victimId) && ev.killerId === ev.victimId) ||
      (killer !== null && victim !== null && killer.id === victim.id) ||
      ev.killerTeam === ev.victimTeam;

    if (!isSelfOrTeamKill) {
      const mIdx = ev.cause !== 'grenade' ? MARKER_INDEX[ev.marker] : undefined;
      if (mIdx !== undefined) {
        this.killsByMarker[mIdx] += 1;
      }

      if (killer) {
        killer.kills += 1;
        if (mIdx !== undefined) {
          killer.killsByMarker[mIdx] += 1;
        }
        killer.currentStreak += 1;
        if (killer.currentStreak > killer.bestStreak) {
          killer.bestStreak = killer.currentStreak;
        }

        if (ev.assistPlayerId && ev.assistPlayerId !== killer.id) {
          const assister = this.players.get(ev.assistPlayerId);
          if (assister) {
            assister.assists += 1;
          }
        }

        // Legacy feeds only. New snapshots carry the simulation's exact plays.
        if (!deriveHighlights) return;
        // Multi-kill chain tracking within `multiKillWindowMs` (default 4000 ms)
        if (
          killer.chainCount > 0 &&
          killer.chainLastKillMs >= 0 &&
          ts >= killer.chainLastKillMs &&
          ts - killer.chainLastKillMs <= this.multiKillWindowMs
        ) {
          killer.chainCount += 1;
          killer.chainLastKillMs = ts;
        } else {
          killer.chainCount = 1;
          killer.chainLastKillMs = ts;
          killer.chainHighlightId = 0;
        }

        if (killer.chainCount >= 2) {
          const label = multiKillLabel(killer.chainCount);
          const priority = multiKillPriority(killer.chainCount);
          const markerTitle = MARKER_PROFILES[ev.marker]?.name ?? ev.marker;
          const desc = `${killer.name} scored a ${label} with ${
            ev.cause === 'grenade' ? 'Paint Grenade' : markerTitle
          }`;

          let upgraded = false;
          if (killer.chainHighlightId > 0) {
            for (let i = 0; i < this.highlights.length; i++) {
              const h = this.highlights[i];
              if (h.id === killer.chainHighlightId) {
                h.timestampMs = ts;
                h.label = label;
                h.description = sanitizeLabel(desc, 120, label);
                h.count = killer.chainCount;
                h.priority = priority;
                if (ev.origin) {
                  h.origin = [
                    Math.round(ev.origin[0]),
                    Math.round(ev.origin[1]),
                    Math.round(ev.origin[2]),
                  ];
                }
                upgraded = true;
                break;
              }
            }
          }

          if (!upgraded) {
            const added = this.pushHighlight({
              kind: 'multi_kill',
              timestampMs: ts,
              playerId: killer.id,
              playerName: killer.name,
              team: killer.team,
              label,
              description: desc,
              origin: ev.origin,
              count: killer.chainCount,
              priority,
            });
            killer.chainHighlightId = added ? added.id : 0;
          }
        }
      }
    }
  }

  recordFlagEvent(ev: RecordFlagEventInput, deriveHighlights = true): void {
    const ts = this.touchTimestamp(ev.timestampMs);
    if (ev.team === 3 || ev.team === 4) {
      this.activeTeamCount = 4;
      this.teamColors = normalizeTeamColors(this.teamColors, 4);
    }
    if (ev.scoresAfter) {
      this.latestScores = normalizeScores(ev.scoresAfter, this.activeTeamCount);
    }
    if (ev.origin) {
      this.stampGrid(this.flagPathGrid, ev.origin);
    }

    const player =
      ev.playerId || ev.playerName
        ? this.resolvePlayerByIdOrName(ev.playerId, ev.playerName, ev.team)
        : null;

    if (ev.kind === 'grab') {
      this.totalFlagGrabs += 1;
    } else if (ev.kind === 'return') {
      this.totalReturns += 1;
      if (player) player.returns += 1;
    } else if (ev.kind === 'capture') {
      this.totalCaptures += 1;
      if (player) player.captures += 1;

      const scoreNow = getTeamScore(this.latestScores, ev.team);
      const isDecisive =
        Boolean(ev.isWinningCapture) ||
        (this.scoreLimit > 0 && scoreNow >= this.scoreLimit);

      if (deriveHighlights && isDecisive) {
        const teamName = getTeamColor(this.teamColors, ev.team).toUpperCase();
        const actorName = player?.name ?? sanitizeLabel(ev.playerName ?? teamName, 32, teamName);
        this.pushHighlight({
          kind: 'decisive_capture',
          timestampMs: ts,
          playerId: player?.id ?? ev.playerId,
          playerName: actorName,
          team: ev.team,
          label: 'Decisive Flag Capture',
          description: `${actorName} capped the decisive flag for ${teamName}`,
          origin: ev.origin,
          priority: 35,
        });
      }
    }
  }

  private recordMedal(play: MedalEvent, round: number): void {
    if (play.id <= this.lastMedalId) return;
    this.lastMedalId = play.id;
    const actor = this.players.get(play.playerId);
    const at = play.earnedAtMs ?? play.timestampMs;
    const medal = leadMedal(play.awards);
    if (!actor || !medal || at < this.worldStartMs) return;
    const timestampMs = this.touchTimestamp(this.startedAtMs + at - this.worldStartMs);
    const def = MEDALS[medal];
    // The sim closes rapid chains before publishing them. Two adjacent
    // runs (even across lives) must never be combined by the recap.
    this.pushHighlight({
      kind: def.group === 'chain' ? 'multi_kill' : medal === 'last_stand' ? 'clutch_round' : 'medal',
      medal, timestampMs, playerId: actor.id, playerName: actor.name,
      team: play.team, label: def.name, description: describeMedal(medal, actor.name, play, round),
      count: play.chain, roundNumber: round, priority: def.priority + (actor.isBot ? 0 : 110),
    });
  }

  recordRoundWin(ev: RecordRoundWinInput): void {
    const ts = this.touchTimestamp(ev.timestampMs);
    if (ev.winningTeam === 3 || ev.winningTeam === 4) {
      this.activeTeamCount = 4;
      this.teamColors = normalizeTeamColors(this.teamColors, 4);
    }
    if (ev.roundNumber > this.roundsPlayed) {
      this.roundsPlayed = ev.roundNumber;
    }
    if (ev.scoresAfter) {
      this.latestScores = normalizeScores(ev.scoresAfter, this.activeTeamCount);
    }

    if (ev.survivingPlayerIds && ev.survivingPlayerIds.length === 1) {
      const survivorId = ev.survivingPlayerIds[0];
      const survivor = this.players.get(survivorId);
      const teamName = getTeamColor(this.teamColors, ev.winningTeam).toUpperCase();
      const survivorName = survivor?.name ?? sanitizeLabel(survivorId, 32, teamName);
      this.pushHighlight({
        kind: 'clutch_round',
        timestampMs: ts,
        playerId: survivor?.id ?? survivorId,
        playerName: survivorName,
        team: ev.winningTeam,
        label: 'Last-Man-Standing Clutch',
        description: `${survivorName} clutched Round ${ev.roundNumber} as last player standing for ${teamName}`,
        roundNumber: ev.roundNumber,
        priority: 32,
      });
    }
  }

  /**
   * Samples alive player positions for the overhead `flagPaths` density layer,
   * throttled cleanly to `sampleIntervalMs` (~2 Hz by default) with zero allocations.
   */
  recordTickPositions(
    timestampMs: number,
    players: readonly TickPositionPlayerInput[],
  ): boolean {
    const ts = this.touchTimestamp(timestampMs);
    if (
      this.lastPositionSampleMs >= 0 &&
      ts - this.lastPositionSampleMs < this.sampleIntervalMs
    ) {
      return false;
    }
    this.lastPositionSampleMs = ts;
    this.totalPositionSamples += 1;

    for (let i = 0; i < players.length; i++) {
      const p = players[i];
      if (!p.alive || !p.carryingFlagId) continue;
      this.stampGrid(this.flagPathGrid, p.origin);
    }
    return true;
  }

  /**
   * Deduplicating convenience helper for Phase 2 `roomManager.ts` snapshot ingestion.
   * Safe to invoke at 64 Hz; strictly deduplicates shots, splats, kills, and flag events by ID.
   */
  ingestSnapshotDelta(snap: WorldSnapshot): void {
    const ts = this.touchTimestamp(snap.serverTimeMs);
    if (snap.activeTeamCount === 4) {
      this.activeTeamCount = 4;
    }
    this.teamColors = normalizeTeamColors(snap.teamColors, this.activeTeamCount);
    this.latestScores = normalizeScores(snap.scores, this.activeTeamCount);
    if (snap.roundNumber > this.roundsPlayed) {
      this.roundsPlayed = snap.roundNumber;
    }

    // Register / sync roster metadata and current equipped marker
    for (let i = 0; i < snap.players.length; i++) {
      const p = snap.players[i];
      if (!p.isSpectator) {
        const tracked = this.getOrCreatePlayer(p.id, p.name, p.team, Boolean(p.isBot));
        if (tracked && isKnownMarkerId(p.marker)) {
          tracked.lastShotMarker = p.marker;
        }
      }
    }

    // Ingest new shots
    if (snap.shotEvents && snap.shotEvents.length > 0) {
      for (let i = 0; i < snap.shotEvents.length; i++) {
        const se = snap.shotEvents[i];
        if (se.id <= this.lastIngestedShotId) continue;
        this.lastIngestedShotId = se.id;
        this.recordShot({
          shooterId: se.shooterId,
          marker: se.marker,
          origin: se.origin,
          timestampMs: ts,
        });
      }
    }

    // Ingest new splats (hits + hit-zone breakdown)
    for (let i = 0; i < snap.splats.length; i++) {
      const sp = snap.splats[i];
      if (sp.id <= this.lastIngestedSplatId) continue;
      this.lastIngestedSplatId = sp.id;
      this.recordSplat(sp, ts);
    }

    // Ingest new kills (resolving IDs & victim origin from snapshot roster when present)
    for (let i = 0; i < snap.kills.length; i++) {
      const k = snap.kills[i];
      if (k.id <= this.lastIngestedKillId) continue;
      this.lastIngestedKillId = k.id;
      let killerId = k.killerId;
      let victimId = k.victimId;
      let victimOrigin: Vec3 | undefined;
      for (let j = 0; j < snap.players.length; j++) {
        const pl = snap.players[j];
        if (!killerId && pl.name === k.killerName && pl.team === k.killerTeam) {
          killerId = pl.id;
        }
        if (victimId ? pl.id === victimId : pl.name === k.victimName && pl.team === k.victimTeam) {
          victimId = pl.id;
          victimOrigin = pl.origin;
        }
      }
      this.recordKill({
        killerId,
        killerName: k.killerName,
        killerTeam: k.killerTeam,
        victimId,
        victimName: k.victimName,
        victimTeam: k.victimTeam,
        marker: k.marker,
        cause: k.cause,
        origin: victimOrigin,
        timestampMs: k.timestampMs || ts,
      }, snap.medals === undefined);
    }

    // Ingest flag announcements
    for (let i = 0; i < snap.announcements.length; i++) {
      const ann = snap.announcements[i];
      if (ann.id <= this.lastIngestedAnnouncementId) continue;
      this.lastIngestedAnnouncementId = ann.id;
      if (ann.kind === 'flag' && ann.flagAction) {
        let actorTeam: TeamId = 1;
        let actorName: string | undefined;
        let actorOrigin: Vec3 | undefined;
        if (ann.actorId) {
          for (let j = 0; j < snap.players.length; j++) {
            const pl = snap.players[j];
            if (pl.id === ann.actorId) {
              actorTeam = pl.team;
              actorName = pl.name;
              actorOrigin = pl.origin;
              break;
            }
          }
        }
        this.recordFlagEvent({
          kind: ann.flagAction,
          playerId: ann.actorId,
          playerName: actorName,
          team: actorTeam,
          origin: actorOrigin,
          timestampMs: ann.timestampMs || ts,
          scoresAfter: snap.scores,
          isWinningCapture: ann.flagAction === 'capture' && Boolean(snap.matchOver),
        }, snap.medals === undefined);
      }
    }

    if (snap.medals) {
      for (const play of snap.medals) this.recordMedal(play, snap.roundNumber);
    }
    // Detect round advancement for legacy feeds only. Live round wins are
    // stamped on the winning tick, including a match-ending last stand.
    if (!snap.medals && this.lastIngestedRoundNumber > 0 && snap.roundNumber > this.lastIngestedRoundNumber) {
      let soleWinningTeam: TeamId | null = null;
      let survivors: string[] = [];
      let teamsWithAlive = 0;
      for (let t = 0; t < 4; t++) {
        const aliveIds = this.prevAliveTeamSlots[t];
        if (aliveIds.length > 0) {
          teamsWithAlive += 1;
          soleWinningTeam = (t + 1) as TeamId;
          survivors = aliveIds;
        }
      }
      if (teamsWithAlive === 1 && soleWinningTeam !== null) {
        this.recordRoundWin({
          winningTeam: soleWinningTeam,
          roundNumber: this.lastIngestedRoundNumber,
          timestampMs: ts,
          survivingPlayerIds: survivors.slice(),
          scoresAfter: snap.scores,
        });
      }
    }
    this.lastIngestedRoundNumber = snap.roundNumber;

    // Cache live alive rosters per team for next round boundary (zero per-tick array allocations!)
    this.prevAliveTeamSlots[0].length = 0;
    this.prevAliveTeamSlots[1].length = 0;
    this.prevAliveTeamSlots[2].length = 0;
    this.prevAliveTeamSlots[3].length = 0;
    for (let i = 0; i < snap.players.length; i++) {
      const p = snap.players[i];
      if (!p.alive || p.isSpectator) continue;
      const slot = this.prevAliveTeamSlots[p.team - 1];
      if (slot) slot.push(p.id);
    }

    // Throttled 2 Hz flag-path position sampling
    this.recordTickPositions(ts, snap.players);
  }

  private buildSummary(
    finalized: boolean,
    opts?: FinalizeMatchOptions,
  ): MatchSummaryRecord {
    const endedAtMs =
      typeof opts?.endedAtMs === 'number' && Number.isFinite(opts.endedAtMs)
        ? Math.max(this.startedAtMs, Math.round(opts.endedAtMs))
        : Math.max(this.startedAtMs, this.lastEventTimestampMs);
    const scores = opts?.scores
      ? normalizeScores(opts.scores, this.activeTeamCount)
      : normalizeScores(this.latestScores, this.activeTeamCount);
    const activeTeamCount: 2 | 4 =
      this.activeTeamCount === 4 ||
      scores[3] !== undefined ||
      scores[4] !== undefined
        ? 4
        : 2;
    const teamColors = normalizeTeamColors(this.teamColors, activeTeamCount);
    const winningTeam =
      opts && opts.winningTeam !== undefined
        ? opts.winningTeam
        : resolveWinningTeam(scores, activeTeamCount);
    const roundsPlayed =
      typeof opts?.roundsPlayed === 'number' && Number.isFinite(opts.roundsPlayed)
        ? Math.max(this.roundsPlayed, Math.round(opts.roundsPlayed))
        : this.roundsPlayed;

    const playerSummaries: PlayerAnalyticsSummary[] = [];
    for (const p of this.players.values()) {
      const accuracyPct = computeAccuracyPct(p.directHits, p.shotsFired);
      const mvpScore = computeMvpScore({
        kills: p.kills,
        deaths: p.deaths,
        captures: p.captures,
        returns: p.returns,
        assists: p.assists,
        bestStreak: p.bestStreak,
        accuracyPct,
      });
      const markerStats = buildPlayerMarkerStats(p);
      playerSummaries.push({
        id: p.id,
        name: p.name,
        team: p.team,
        isBot: p.isBot,
        shotsFired: p.shotsFired,
        directHits: p.directHits,
        accuracyPct,
        hitZones: {
          head: p.headHits,
          torso: p.torsoHits,
          arm: p.armHits,
          leg: p.legHits,
        },
        kills: p.kills,
        deaths: p.deaths,
        captures: p.captures,
        returns: p.returns,
        assists: p.assists,
        bestStreak: p.bestStreak,
        favoriteMarker: resolveFavoriteMarker(p),
        ...(markerStats ? { markerStats } : {}),
        mvpScore,
      });
    }

    // Sort deterministically by mvpScore desc, captures desc, kills desc, accuracy desc, id asc
    playerSummaries.sort((a, b) => {
      if (b.mvpScore !== a.mvpScore) return b.mvpScore - a.mvpScore;
      if (b.captures !== a.captures) return b.captures - a.captures;
      if (b.kills !== a.kills) return b.kills - a.kills;
      if (b.accuracyPct !== a.accuracyPct) return b.accuracyPct - a.accuracyPct;
      return a.id.localeCompare(b.id);
    });

    const topPlayer = playerSummaries[0] ?? null;
    const mvp: MatchMvpSummary | null = topPlayer
      ? {
          playerId: topPlayer.id,
          name: topPlayer.name,
          team: topPlayer.team,
          mvpScore: topPlayer.mvpScore,
          kills: topPlayer.kills,
          captures: topPlayer.captures,
          accuracyPct: topPlayer.accuracyPct,
          bestStreak: topPlayer.bestStreak,
        }
      : null;

    const elimLayer = quantizeGridLayer(this.elimGrid);
    const flagLayer = quantizeGridLayer(this.flagPathGrid);
    const shotLayer = quantizeGridLayer(this.shotGrid);

    const chronologicalHighlights: MatchHighlight[] = this.highlights
      .slice()
      .sort((a, b) => (a.timestampMs !== b.timestampMs ? a.timestampMs - b.timestampMs : a.id - b.id))
      .map(({ priority: _priority, ...rest }) => rest);

    const weaponBreakdown: MatchWeaponStat[] = [];
    for (let i = 0; i < ALL_MARKER_IDS.length; i++) {
      const shotsFired = this.shotsByMarker[i];
      const directHits = this.hitsByMarker[i];
      const kills = this.killsByMarker[i];
      if (shotsFired === 0 && directHits === 0 && kills === 0) continue;
      const marker = ALL_MARKER_IDS[i];
      weaponBreakdown.push({
        marker,
        label: MARKER_PROFILES[marker]?.name ?? marker,
        shotsFired,
        directHits,
        kills,
        accuracyPct: computeAccuracyPct(directHits, shotsFired),
      });
    }
    weaponBreakdown.sort((a, b) => {
      if (b.kills !== a.kills) return b.kills - a.kills;
      if (b.shotsFired !== a.shotsFired) return b.shotsFired - a.shotsFired;
      if (b.directHits !== a.directHits) return b.directHits - a.directHits;
      return a.marker.localeCompare(b.marker);
    });

    const summary: MatchSummaryRecord = {
      matchId: this.matchId,
      roomId: this.roomId,
      ...(this.scrimSlug ? { scrimSlug: this.scrimSlug } : {}),
      mapName: this.mapName,
      mapTitle: this.mapTitle,
      mode: this.mode,
      startedAtMs: this.startedAtMs,
      endedAtMs,
      durationMs: Math.max(0, endedAtMs - this.startedAtMs),
      activeTeamCount,
      scores,
      teamColors,
      winningTeam,
      roundsPlayed,
      finalized,
      mvp,
      totals: {
        shotsFired: this.totalShotsFired,
        directHits: this.totalDirectHits,
        accuracyPct: computeAccuracyPct(this.totalDirectHits, this.totalShotsFired),
        kills: this.totalKills,
        captures: this.totalCaptures,
        returns: this.totalReturns,
        flagGrabs: this.totalFlagGrabs,
        positionSamples: this.totalPositionSamples,
      },
      ...(weaponBreakdown.length > 0 ? { weaponBreakdown } : {}),
      players: playerSummaries,
      heatmap: {
        width: HEATMAP_GRID_SIZE,
        height: HEATMAP_GRID_SIZE,
        bounds: { ...this.bounds },
        layers: {
          eliminations: elimLayer.values,
          flagPaths: flagLayer.values,
          shotHotZones: shotLayer.values,
        },
        peakValues: {
          eliminations: elimLayer.peak,
          flagPaths: flagLayer.peak,
          shotHotZones: shotLayer.peak,
        },
      },
      highlights: chronologicalHighlights,
    };

    // Strict hard-budget safety guard (< MAX_MATCH_BYTES_BUDGET)
    markSpotlights(summary);
    this.enforceByteBudget(summary);
    return summary;
  }

  private enforceByteBudget(summary: MatchSummaryRecord): void {
    let bytes = Buffer.byteLength(JSON.stringify(summary), 'utf8');
    if (bytes < MAX_MATCH_BYTES_BUDGET) return;

    // Strip optional per-marker usage breakdown first before dropping highlights or players
    let strippedMarkerStats = false;
    for (let i = 0; i < summary.players.length; i++) {
      if (summary.players[i].markerStats !== undefined) {
        delete summary.players[i].markerStats;
        strippedMarkerStats = true;
      }
    }
    if (strippedMarkerStats) {
      bytes = Buffer.byteLength(JSON.stringify(summary), 'utf8');
      if (bytes < MAX_MATCH_BYTES_BUDGET) return;
    }

    while (bytes >= MAX_MATCH_BYTES_BUDGET && summary.highlights.length > 0) {
      let i = summary.highlights.length - 1;
      while (i > 0 && summary.highlights[i].spotlight) i--;
      summary.highlights.splice(i, 1);
      bytes = Buffer.byteLength(JSON.stringify(summary), 'utf8');
    }
    while (bytes >= MAX_MATCH_BYTES_BUDGET && summary.players.length > 16) {
      summary.players.pop();
      bytes = Buffer.byteLength(JSON.stringify(summary), 'utf8');
    }
  }

  finalize(opts?: FinalizeMatchOptions): MatchSummaryRecord {
    const summary = this.buildSummary(true, opts);
    this.finalizedSummary = summary;
    return summary;
  }

  getSummary(): MatchSummaryRecord {
    if (this.finalizedSummary) return this.finalizedSummary;
    return this.buildSummary(false);
  }

  estimateSerializedBytes(): number {
    return Buffer.byteLength(JSON.stringify(this.getSummary()), 'utf8');
  }
}

/**
 * Bounded FIFO ring storing recently completed `MatchSummaryRecord`s (default cap `25`).
 */
export class MatchAnalyticsHistory {
  readonly maxEntries: number;
  private readonly entries: MatchSummaryRecord[] = [];
  private readonly byId = new Map<string, MatchSummaryRecord>();

  constructor(maxEntries = DEFAULT_HISTORY_LIMIT) {
    this.maxEntries = Math.max(1, Math.round(maxEntries));
  }

  get size(): number {
    return this.entries.length;
  }

  push(summary: MatchSummaryRecord): void {
    const existing = this.byId.get(summary.matchId);
    if (existing) {
      const idx = this.entries.findIndex((e) => e.matchId === summary.matchId);
      if (idx >= 0) this.entries.splice(idx, 1);
    }
    this.entries.push(summary);
    this.byId.set(summary.matchId, summary);

    while (this.entries.length > this.maxEntries) {
      const evicted = this.entries.shift();
      if (evicted) {
        this.byId.delete(evicted.matchId);
      }
    }
  }

  /** Returns completed matches newest-first so recent recaps render at the top. */
  list(): MatchSummaryRecord[] {
    const out = new Array<MatchSummaryRecord>(this.entries.length);
    for (let i = 0; i < this.entries.length; i++) {
      out[i] = this.entries[this.entries.length - 1 - i];
    }
    return out;
  }

  get(matchId: string): MatchSummaryRecord | undefined {
    return this.byId.get(matchId);
  }

  getLatest(): MatchSummaryRecord | undefined {
    return this.entries.length > 0 ? this.entries[this.entries.length - 1] : undefined;
  }

  clear(): void {
    this.entries.length = 0;
    this.byId.clear();
  }
}

/**
 * Formats a completed `MatchSummaryRecord` into a clean, factual AlexAI-ready
 * Discord match recap card payload (`title`, `subtitle`, `summaryLine`, `colorHex`,
 * `fields`, `highlights`, `footer`, `markdown`).
 */
export function formatDiscordMatchRecap(summary: MatchSummaryRecord): DiscordMatchRecap {
  const activeTeams: readonly TeamId[] =
    summary.activeTeamCount === 4 ? [1, 2, 3, 4] : [1, 2];

  const scoreParts: string[] = [];
  for (let i = 0; i < activeTeams.length; i++) {
    const tid = activeTeams[i];
    const colorName = getTeamColor(summary.teamColors, tid).toUpperCase();
    scoreParts.push(`${colorName} ${getTeamScore(summary.scores, tid)}`);
  }
  const scoreline =
    summary.activeTeamCount === 4 ? scoreParts.join(' · ') : scoreParts.join(' – ');

  let winnerPrefix = 'DRAW';
  let colorHex = NEUTRAL_RECAP_HEX;
  if (summary.winningTeam !== null) {
    const winColor = getTeamColor(summary.teamColors, summary.winningTeam);
    winnerPrefix = `${winColor.toUpperCase()} WINS`;
    colorHex = TEAM_HEX_COLORS[winColor] ?? NEUTRAL_RECAP_HEX;
  }

  const title = `DP3 Match Recap — ${summary.mapTitle || summary.mapName}`;
  const durationText = formatDurationClock(summary.durationMs);
  const subtitle = `${summary.mode.toUpperCase()} · ${durationText} · ${summary.activeTeamCount}-Team`;
  const summaryLine = `${winnerPrefix} (${scoreline})`;

  const fields: DiscordMatchRecapField[] = [
    {
      name: 'Final Score',
      value: scoreline,
      inline: true,
    },
    {
      name: 'Match MVP',
      value: summary.mvp
        ? `${summary.mvp.name} (${getTeamColor(summary.teamColors, summary.mvp.team).toUpperCase()}) — ${summary.mvp.kills}K · ${summary.mvp.captures}C · ${summary.mvp.accuracyPct.toFixed(1)}% acc · ${summary.mvp.bestStreak} streak`
        : 'No MVP recorded',
      inline: true,
    },
    {
      name: 'Match Totals',
      value: `${summary.totals.kills} elims · ${summary.totals.captures} caps · ${summary.totals.returns} returns · ${summary.totals.shotsFired} shots (${summary.totals.accuracyPct.toFixed(1)}% acc)`,
      inline: true,
    },
  ];

  if (summary.players.length > 0) {
    const topCount = Math.min(5, summary.players.length);
    const lines: string[] = [];
    for (let i = 0; i < topCount; i++) {
      const p = summary.players[i];
      const teamLabel = getTeamColor(summary.teamColors, p.team).toUpperCase();
      const fav = p.favoriteMarker
        ? MARKER_PROFILES[p.favoriteMarker]?.name ?? p.favoriteMarker
        : '—';
      lines.push(
        `${i + 1}. **${p.name}** [${teamLabel}] — ${p.kills}/${p.deaths} K/D · ${p.captures}C · ${p.accuracyPct.toFixed(1)}% · ${fav}`,
      );
    }
    fields.push({
      name: 'Top Performers',
      value: lines.join('\n'),
      inline: false,
    });
  }

  const highlightLines: string[] = [];
  const cardHighlights = cardHighlightsFor(summary);
  const maxCardHighlights = Math.min(6, cardHighlights.length);
  for (let i = 0; i < maxCardHighlights; i++) {
    const h = cardHighlights[i];
    const tLabel = formatHighlightOffset(h.timestampMs, summary.startedAtMs);
    highlightLines.push(`[${tLabel}] ${h.label}: ${h.description}`);
  }

  if (highlightLines.length > 0) {
    fields.push({
      name: 'Highlights',
      value: highlightLines.join('\n'),
      inline: false,
    });
  }

  const scrimTag = summary.scrimSlug ? ` · Scrim /${summary.scrimSlug}` : '';
  const footer = `Match ${summary.matchId}${scrimTag} · ${summary.mapName} · ${summary.roundsPlayed} rounds · 32x32 heatmap`;

  const mdParts: string[] = [
    `**${title}**`,
    `${subtitle} | ${summaryLine}`,
  ];
  for (let i = 0; i < fields.length; i++) {
    mdParts.push(`\n**${fields[i].name}**\n${fields[i].value}`);
  }
  mdParts.push(`\n_${footer}_`);

  return {
    title,
    subtitle,
    summaryLine,
    colorHex,
    fields,
    highlights: highlightLines,
    footer,
    markdown: mdParts.join('\n'),
  };
}

/** Default number of leaderboard entries returned per category. */
export const DEFAULT_LEADERBOARD_LIMIT = 10;

/** Hard upper bound on leaderboard entries returned per category. */
export const MAX_LEADERBOARD_LIMIT = 50;

/** Minimum total shots fired required to qualify for `leaders.byAccuracy`. */
export const MIN_ACCURACY_LEADERBOARD_SHOTS = 20;

export interface ArenaLeaderboardEntry {
  name: string;
  matches: number;
  wins: number;
  kills: number;
  deaths: number;
  captures: number;
  returns: number;
  shotsFired: number;
  directHits: number;
  accuracyPct: number;
  mvpScore: number;
  bestStreak: number;
  favoriteMarker: MarkerId | null;
  lastPlayedAtMs: number;
}

export interface ArenaLeaderboardResponse {
  ok: true;
  updatedAtMs: number;
  totalMatchesAnalyzed: number;
  mapFilter: string | null;
  leaders: {
    byMvp: ArenaLeaderboardEntry[];
    byCaptures: ArenaLeaderboardEntry[];
    byKills: ArenaLeaderboardEntry[];
    byAccuracy: ArenaLeaderboardEntry[]; // min 20 shotsFired!
  };
}

export interface ArenaLeaderboardOptions {
  limit?: number;
  mapName?: string;
  includeBots?: boolean;
  updatedAtMs?: number;
}

interface InternalLeaderboardAggregate {
  name: string;
  matches: number;
  wins: number;
  kills: number;
  deaths: number;
  captures: number;
  returns: number;
  shotsFired: number;
  directHits: number;
  mvpScore: number;
  bestStreak: number;
  lastPlayedAtMs: number;
  shotsByMarker: Uint32Array;
  killsByMarker: Uint32Array;
  fallbackFavoriteMarker: MarkerId | null;
  fallbackFavoriteMarkerAtMs: number;
}

function isKnownMarkerId(value: unknown): value is MarkerId {
  return (
    typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(MARKER_INDEX, value)
  );
}

function safeNonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : 0;
}

function safeNonNegNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function compareNamesAsc(a: string, b: string): number {
  const base = a.localeCompare(b, 'en', { sensitivity: 'base' });
  return base !== 0 ? base : a.localeCompare(b, 'en');
}

/**
 * Aggregates cross-match Arena Leaderboard rankings from persisted or in-memory
 * `MatchSummaryRecord`s, merging players case-insensitively by display name and
 * excluding bots unless `options.includeBots === true`.
 */
export function computeArenaLeaderboard(
  records: readonly MatchSummaryRecord[],
  options?: ArenaLeaderboardOptions,
): ArenaLeaderboardResponse {
  const rawLimit = options?.limit;
  const limit =
    typeof rawLimit === 'number' && Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(MAX_LEADERBOARD_LIMIT, Math.floor(rawLimit)))
      : DEFAULT_LEADERBOARD_LIMIT;

  const normalizedMap =
    typeof options?.mapName === 'string' ? options.mapName.trim().toLowerCase() : '';
  const mapFilter = normalizedMap.length > 0 ? normalizedMap : null;
  const includeBots = options?.includeBots === true;
  const updatedAtMs =
    typeof options?.updatedAtMs === 'number' && Number.isFinite(options.updatedAtMs)
      ? Math.round(options.updatedAtMs)
      : Date.now();

  const aggregates = new Map<string, InternalLeaderboardAggregate>();
  let totalMatchesAnalyzed = 0;

  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (!rec || !Array.isArray(rec.players)) continue;

    if (mapFilter !== null) {
      const recMap = typeof rec.mapName === 'string' ? rec.mapName.trim().toLowerCase() : '';
      if (recMap !== mapFilter) continue;
    }

    totalMatchesAnalyzed += 1;
    const recEndedAtMs =
      typeof rec.endedAtMs === 'number' && Number.isFinite(rec.endedAtMs)
        ? Math.round(rec.endedAtMs)
        : 0;
    const winningTeam = rec.winningTeam ?? null;
    const seenInMatch = new Set<string>();
    const wonInMatch = new Set<string>();

    for (let j = 0; j < rec.players.length; j++) {
      const p = rec.players[j];
      if (!p || typeof p.name !== 'string') continue;
      if (p.isBot === true && !includeBots) continue;

      const trimmedName = p.name.trim();
      if (!trimmedName) continue;
      const key = trimmedName.toLowerCase();

      let agg = aggregates.get(key);
      if (!agg) {
        agg = {
          name: trimmedName,
          matches: 0,
          wins: 0,
          kills: 0,
          deaths: 0,
          captures: 0,
          returns: 0,
          shotsFired: 0,
          directHits: 0,
          mvpScore: 0,
          bestStreak: 0,
          lastPlayedAtMs: recEndedAtMs,
          shotsByMarker: new Uint32Array(ALL_MARKER_IDS.length),
          killsByMarker: new Uint32Array(ALL_MARKER_IDS.length),
          fallbackFavoriteMarker: null,
          fallbackFavoriteMarkerAtMs: -Infinity,
        };
        aggregates.set(key, agg);
      } else if (recEndedAtMs > agg.lastPlayedAtMs) {
        agg.name = trimmedName;
        agg.lastPlayedAtMs = recEndedAtMs;
      }

      if (!seenInMatch.has(key)) {
        seenInMatch.add(key);
        agg.matches += 1;
      }
      if (winningTeam !== null && p.team === winningTeam && !wonInMatch.has(key)) {
        wonInMatch.add(key);
        agg.wins += 1;
      }

      agg.kills += safeNonNegInt(p.kills);
      agg.deaths += safeNonNegInt(p.deaths);
      agg.captures += safeNonNegInt(p.captures);
      agg.returns += safeNonNegInt(p.returns);
      agg.shotsFired += safeNonNegInt(p.shotsFired);
      agg.directHits += safeNonNegInt(p.directHits);
      agg.mvpScore += safeNonNegNumber(p.mvpScore);

      const streak = safeNonNegInt(p.bestStreak);
      if (streak > agg.bestStreak) {
        agg.bestStreak = streak;
      }

      const rawMarkerStats = (p as { markerStats?: unknown }).markerStats;
      if (rawMarkerStats && typeof rawMarkerStats === 'object' && !Array.isArray(rawMarkerStats)) {
        const statsObj = rawMarkerStats as Record<
          string,
          { shots?: unknown; shotsFired?: unknown; kills?: unknown } | undefined
        >;
        for (let m = 0; m < ALL_MARKER_IDS.length; m++) {
          const mid = ALL_MARKER_IDS[m];
          if (!Object.prototype.hasOwnProperty.call(statsObj, mid)) continue;
          const entry = statsObj[mid];
          if (!entry || typeof entry !== 'object') continue;
          const shots = safeNonNegInt(entry.shots ?? entry.shotsFired);
          const kills = safeNonNegInt(entry.kills);
          if (shots > 0) agg.shotsByMarker[m] += shots;
          if (kills > 0) agg.killsByMarker[m] += kills;
        }
      }

      if (isKnownMarkerId(p.favoriteMarker)) {
        if (
          agg.fallbackFavoriteMarker === null ||
          recEndedAtMs > agg.fallbackFavoriteMarkerAtMs
        ) {
          agg.fallbackFavoriteMarker = p.favoriteMarker;
          agg.fallbackFavoriteMarkerAtMs = recEndedAtMs;
        }
      }
    }
  }

  const entries: ArenaLeaderboardEntry[] = [];
  for (const agg of aggregates.values()) {
    const accuracyPct =
      agg.shotsFired > 0
        ? Math.round((Math.min(agg.directHits, agg.shotsFired) / agg.shotsFired) * 1000) / 10
        : 0;
    const accumulatedFav = resolveFavoriteMarkerFromCounts(
      agg.shotsByMarker,
      agg.killsByMarker,
    );
    entries.push({
      name: agg.name,
      matches: agg.matches,
      wins: agg.wins,
      kills: agg.kills,
      deaths: agg.deaths,
      captures: agg.captures,
      returns: agg.returns,
      shotsFired: agg.shotsFired,
      directHits: agg.directHits,
      accuracyPct,
      mvpScore: Math.round(agg.mvpScore * 10) / 10,
      bestStreak: agg.bestStreak,
      favoriteMarker: accumulatedFav ?? agg.fallbackFavoriteMarker,
      lastPlayedAtMs: agg.lastPlayedAtMs,
    });
  }

  const byMvp = entries
    .slice()
    .sort((a, b) => {
      if (b.mvpScore !== a.mvpScore) return b.mvpScore - a.mvpScore;
      if (b.wins !== a.wins) return b.wins - a.wins;
      if (b.kills !== a.kills) return b.kills - a.kills;
      return compareNamesAsc(a.name, b.name);
    })
    .slice(0, limit);

  const byCaptures = entries
    .slice()
    .sort((a, b) => {
      if (b.captures !== a.captures) return b.captures - a.captures;
      if (b.returns !== a.returns) return b.returns - a.returns;
      if (b.mvpScore !== a.mvpScore) return b.mvpScore - a.mvpScore;
      return compareNamesAsc(a.name, b.name);
    })
    .slice(0, limit);

  const byKills = entries
    .slice()
    .sort((a, b) => {
      if (b.kills !== a.kills) return b.kills - a.kills;
      if (b.accuracyPct !== a.accuracyPct) return b.accuracyPct - a.accuracyPct;
      if (b.mvpScore !== a.mvpScore) return b.mvpScore - a.mvpScore;
      return compareNamesAsc(a.name, b.name);
    })
    .slice(0, limit);

  const byAccuracy = entries
    .filter((e) => e.shotsFired >= MIN_ACCURACY_LEADERBOARD_SHOTS)
    .sort((a, b) => {
      if (b.accuracyPct !== a.accuracyPct) return b.accuracyPct - a.accuracyPct;
      if (b.directHits !== a.directHits) return b.directHits - a.directHits;
      if (b.kills !== a.kills) return b.kills - a.kills;
      return compareNamesAsc(a.name, b.name);
    })
    .slice(0, limit);

  return {
    ok: true,
    updatedAtMs,
    totalMatchesAnalyzed,
    mapFilter,
    leaders: {
      byMvp,
      byCaptures,
      byKills,
      byAccuracy,
    },
  };
}

/** Default number of top maps returned in `ServerStatsSummaryResponse`. */
export const DEFAULT_STATS_MAP_LIMIT = 15;

/** Hard upper bound on top maps returned in `ServerStatsSummaryResponse`. */
export const MAX_STATS_MAP_LIMIT = 50;

export interface MapStatsEntry {
  mapName: string;
  mapTitle: string;
  matches: number;
  totalKills: number;
  totalCaptures: number;
  totalReturns: number;
  totalShotsFired: number;
  totalDirectHits: number;
  accuracyPct: number;
  avgDurationMs: number;
  winsByTeam: Partial<Record<TeamId, number>>;
  draws: number;
  modes: Partial<Record<GameMode, number>>;
  lastPlayedAtMs: number;
}

export interface GlobalWeaponStat {
  marker: MarkerId;
  label: string;
  shotsFired: number;
  /** Shots from rows that actually recorded per-marker hit counts. */
  measuredShots: number;
  directHits: number;
  kills: number;
  accuracyPct: number | null;
  matchesUsed: number;
}

export interface ServerStatsSummaryResponse {
  ok: true;
  updatedAtMs: number;
  totalMatches: number;
  totalKills: number;
  totalCaptures: number;
  totalReturns: number;
  totalShotsFired: number;
  totalDirectHits: number;
  overallAccuracyPct: number;
  uniquePlayers: number;
  topMaps: MapStatsEntry[];
  weapons: GlobalWeaponStat[];
}

export interface ServerStatsSummaryOptions {
  mapLimit?: number;
  includeBots?: boolean;
  updatedAtMs?: number;
}

interface InternalMapStatsAggregate {
  mapName: string;
  mapTitle: string;
  matches: number;
  totalKills: number;
  totalCaptures: number;
  totalReturns: number;
  totalShotsFired: number;
  totalDirectHits: number;
  totalDurationMs: number;
  winsByTeam: Partial<Record<TeamId, number>>;
  draws: number;
  modes: Partial<Record<GameMode, number>>;
  lastPlayedAtMs: number;
}

/**
 * Aggregates server-wide match, per-map, and per-weapon statistics from both
 * current and legacy `MatchSummaryRecord`s (gracefully falling back to
 * `players[].markerStats` when `weaponBreakdown` is absent).
 */
export function computeServerStatsSummary(
  records: readonly MatchSummaryRecord[],
  options?: ServerStatsSummaryOptions,
): ServerStatsSummaryResponse {
  const rawMapLimit = options?.mapLimit;
  const mapLimit =
    typeof rawMapLimit === 'number' && Number.isFinite(rawMapLimit)
      ? Math.max(1, Math.min(MAX_STATS_MAP_LIMIT, Math.floor(rawMapLimit)))
      : DEFAULT_STATS_MAP_LIMIT;
  const includeBots = options?.includeBots === true;
  const updatedAtMs =
    typeof options?.updatedAtMs === 'number' && Number.isFinite(options.updatedAtMs)
      ? Math.round(options.updatedAtMs)
      : Date.now();

  let totalMatches = 0;
  let totalKills = 0;
  let totalCaptures = 0;
  let totalReturns = 0;
  let totalShotsFired = 0;
  let totalDirectHits = 0;

  const uniquePlayerKeys = new Set<string>();
  const mapAggs = new Map<string, InternalMapStatsAggregate>();

  const weaponShots = new Array<number>(ALL_MARKER_IDS.length).fill(0);
  const measuredShots = new Array<number>(ALL_MARKER_IDS.length).fill(0);
  const weaponHits = new Array<number>(ALL_MARKER_IDS.length).fill(0);
  const weaponKills = new Array<number>(ALL_MARKER_IDS.length).fill(0);
  const weaponMatchesUsed = new Array<number>(ALL_MARKER_IDS.length).fill(0);
  const usedInMatch = new Uint8Array(ALL_MARKER_IDS.length);

  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (!rec || typeof rec !== 'object' || typeof rec.mapName !== 'string') continue;

    const cleanMapName = rec.mapName.trim();
    if (!cleanMapName) continue;

    totalMatches += 1;
    const mapKey = cleanMapName.toLowerCase();
    const recEndedAtMs =
      typeof rec.endedAtMs === 'number' && Number.isFinite(rec.endedAtMs)
        ? Math.round(rec.endedAtMs)
        : 0;
    const cleanMapTitle =
      typeof rec.mapTitle === 'string' && rec.mapTitle.trim().length > 0
        ? rec.mapTitle.trim()
        : cleanMapName;

    let matchKills = 0;
    let matchCaptures = 0;
    let matchReturns = 0;
    let matchShots = 0;
    let matchHits = 0;

    if (rec.totals && typeof rec.totals === 'object') {
      matchKills = safeNonNegInt(rec.totals.kills);
      matchCaptures = safeNonNegInt(rec.totals.captures);
      matchReturns = safeNonNegInt(rec.totals.returns);
      matchShots = safeNonNegInt(rec.totals.shotsFired);
      matchHits = safeNonNegInt(rec.totals.directHits);
    } else if (Array.isArray(rec.players)) {
      for (let j = 0; j < rec.players.length; j++) {
        const p = rec.players[j];
        if (!p || typeof p !== 'object') continue;
        matchKills += safeNonNegInt(p.kills);
        matchCaptures += safeNonNegInt(p.captures);
        matchReturns += safeNonNegInt(p.returns);
        matchShots += safeNonNegInt(p.shotsFired);
        matchHits += safeNonNegInt(p.directHits);
      }
    }

    let matchDurationMs = 0;
    if (typeof rec.durationMs === 'number' && Number.isFinite(rec.durationMs) && rec.durationMs >= 0) {
      matchDurationMs = Math.round(rec.durationMs);
    } else if (
      typeof rec.startedAtMs === 'number' &&
      Number.isFinite(rec.startedAtMs) &&
      typeof rec.endedAtMs === 'number' &&
      Number.isFinite(rec.endedAtMs)
    ) {
      matchDurationMs = Math.max(0, Math.round(rec.endedAtMs - rec.startedAtMs));
    }

    totalKills += matchKills;
    totalCaptures += matchCaptures;
    totalReturns += matchReturns;
    totalShotsFired += matchShots;
    totalDirectHits += matchHits;

    let mapAgg = mapAggs.get(mapKey);
    if (!mapAgg) {
      mapAgg = {
        mapName: cleanMapName,
        mapTitle: cleanMapTitle,
        matches: 0,
        totalKills: 0,
        totalCaptures: 0,
        totalReturns: 0,
        totalShotsFired: 0,
        totalDirectHits: 0,
        totalDurationMs: 0,
        winsByTeam: {},
        draws: 0,
        modes: {},
        lastPlayedAtMs: recEndedAtMs,
      };
      mapAggs.set(mapKey, mapAgg);
    } else if (recEndedAtMs > mapAgg.lastPlayedAtMs) {
      mapAgg.mapName = cleanMapName;
      mapAgg.mapTitle = cleanMapTitle;
      mapAgg.lastPlayedAtMs = recEndedAtMs;
    }

    mapAgg.matches += 1;
    mapAgg.totalKills += matchKills;
    mapAgg.totalCaptures += matchCaptures;
    mapAgg.totalReturns += matchReturns;
    mapAgg.totalShotsFired += matchShots;
    mapAgg.totalDirectHits += matchHits;
    mapAgg.totalDurationMs += matchDurationMs;

    const winTeam = rec.winningTeam;
    if (winTeam === 1 || winTeam === 2 || winTeam === 3 || winTeam === 4) {
      mapAgg.winsByTeam[winTeam] = (mapAgg.winsByTeam[winTeam] ?? 0) + 1;
    } else {
      mapAgg.draws += 1;
    }

    if (isGameMode(rec.mode)) {
      mapAgg.modes[rec.mode] = (mapAgg.modes[rec.mode] ?? 0) + 1;
    }

    if (Array.isArray(rec.players)) {
      for (let j = 0; j < rec.players.length; j++) {
        const p = rec.players[j];
        if (!p || typeof p.name !== 'string') continue;
        if (p.isBot === true && !includeBots) continue;
        const trimmedName = p.name.trim();
        if (!trimmedName) continue;
        uniquePlayerKeys.add(trimmedName.toLowerCase());
      }
    }

    usedInMatch.fill(0);
    const rawBreakdown = (rec as { weaponBreakdown?: unknown }).weaponBreakdown;
    if (Array.isArray(rawBreakdown) && rawBreakdown.length > 0) {
      for (let w = 0; w < rawBreakdown.length; w++) {
        const item = rawBreakdown[w] as
          | { marker?: unknown; shotsFired?: unknown; shots?: unknown; directHits?: unknown; kills?: unknown }
          | undefined;
        if (!item || typeof item !== 'object' || !isKnownMarkerId(item.marker)) continue;
        const mIdx = MARKER_INDEX[item.marker];
        const s = safeNonNegInt(item.shotsFired ?? item.shots);
        const h = safeNonNegInt(item.directHits);
        const k = safeNonNegInt(item.kills);
        if (s === 0 && h === 0 && k === 0) continue;
        weaponShots[mIdx] += s;
        if (Number.isFinite(item.directHits)) measuredShots[mIdx] += s;
        weaponHits[mIdx] += h;
        weaponKills[mIdx] += k;
        usedInMatch[mIdx] = 1;
      }
    } else if (Array.isArray(rec.players)) {
      // Legacy fallback: aggregate players[].markerStats cleanly when weaponBreakdown is absent
      for (let j = 0; j < rec.players.length; j++) {
        const p = rec.players[j];
        if (!p || typeof p !== 'object') continue;
        const rawMarkerStats = (p as { markerStats?: unknown }).markerStats;
        if (!rawMarkerStats || typeof rawMarkerStats !== 'object' || Array.isArray(rawMarkerStats)) {
          continue;
        }
        const statsObj = rawMarkerStats as Record<
          string,
          { shots?: unknown; shotsFired?: unknown; directHits?: unknown; kills?: unknown } | undefined
        >;
        for (let m = 0; m < ALL_MARKER_IDS.length; m++) {
          const mid = ALL_MARKER_IDS[m];
          if (!Object.prototype.hasOwnProperty.call(statsObj, mid)) continue;
          const entry = statsObj[mid];
          if (!entry || typeof entry !== 'object') continue;
          const s = safeNonNegInt(entry.shots ?? entry.shotsFired);
          const h = safeNonNegInt(entry.directHits);
          const k = safeNonNegInt(entry.kills);
          if (s === 0 && h === 0 && k === 0) continue;
          weaponShots[m] += s;
          if (Number.isFinite(entry.directHits)) measuredShots[m] += s;
          weaponHits[m] += h;
          weaponKills[m] += k;
          usedInMatch[m] = 1;
        }
      }
    }

    for (let m = 0; m < ALL_MARKER_IDS.length; m++) {
      if (usedInMatch[m] === 1) {
        weaponMatchesUsed[m] += 1;
      }
    }
  }

  const topMaps: MapStatsEntry[] = [];
  for (const agg of mapAggs.values()) {
    topMaps.push({
      mapName: agg.mapName,
      mapTitle: agg.mapTitle,
      matches: agg.matches,
      totalKills: agg.totalKills,
      totalCaptures: agg.totalCaptures,
      totalReturns: agg.totalReturns,
      totalShotsFired: agg.totalShotsFired,
      totalDirectHits: agg.totalDirectHits,
      accuracyPct: computeAccuracyPct(agg.totalDirectHits, agg.totalShotsFired),
      avgDurationMs: agg.matches > 0 ? Math.round(agg.totalDurationMs / agg.matches) : 0,
      winsByTeam: agg.winsByTeam,
      draws: agg.draws,
      modes: agg.modes,
      lastPlayedAtMs: agg.lastPlayedAtMs,
    });
  }

  topMaps.sort((a, b) => {
    if (b.matches !== a.matches) return b.matches - a.matches;
    if (b.totalCaptures !== a.totalCaptures) return b.totalCaptures - a.totalCaptures;
    if (b.totalKills !== a.totalKills) return b.totalKills - a.totalKills;
    return compareNamesAsc(a.mapName, b.mapName);
  });

  const weapons: GlobalWeaponStat[] = [];
  for (let i = 0; i < ALL_MARKER_IDS.length; i++) {
    const shotsFired = weaponShots[i];
    const directHits = weaponHits[i];
    const kills = weaponKills[i];
    if (shotsFired === 0 && directHits === 0 && kills === 0) continue;
    const marker = ALL_MARKER_IDS[i];
    weapons.push({
      marker,
      label: MARKER_PROFILES[marker]?.name ?? marker,
      shotsFired,
      directHits,
      kills,
      measuredShots: measuredShots[i],
      accuracyPct: measuredShots[i] > 0 ? computeAccuracyPct(directHits, measuredShots[i]) : null,
      matchesUsed: weaponMatchesUsed[i],
    });
  }

  weapons.sort((a, b) => {
    if (b.kills !== a.kills) return b.kills - a.kills;
    if (b.shotsFired !== a.shotsFired) return b.shotsFired - a.shotsFired;
    if (b.directHits !== a.directHits) return b.directHits - a.directHits;
    return a.marker.localeCompare(b.marker);
  });

  return {
    ok: true,
    updatedAtMs,
    totalMatches,
    totalKills,
    totalCaptures,
    totalReturns,
    totalShotsFired,
    totalDirectHits,
    overallAccuracyPct: computeAccuracyPct(totalDirectHits, totalShotsFired),
    uniquePlayers: uniquePlayerKeys.size,
    topMaps: topMaps.slice(0, mapLimit),
    weapons,
  };
}
