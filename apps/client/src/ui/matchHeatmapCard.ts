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
  MARKER_PROFILES,
  getTeamScore,
  isMedalId,
  type MedalId,
  type GameMode,
  type MarkerId,
} from '@dp3/sim';
import { medalArt, medalColor } from './medalArt.js';

export type HeatmapLayerId = 'eliminations' | 'flagPaths' | 'shotHotZones';

export const HEATMAP_LAYERS: readonly HeatmapLayerId[] = Object.freeze([
  'eliminations',
  'flagPaths',
  'shotHotZones',
]);

export const HEATMAP_LAYER_LABELS: Readonly<Record<HeatmapLayerId, string>> = Object.freeze({
  eliminations: 'Eliminations',
  flagPaths: 'Flag Paths',
  shotHotZones: 'Shot Hot Zones',
});

export const MHC_STYLE_ELEMENT_ID = 'dp3-mhc-styles';
export const DEFAULT_FETCH_TIMEOUT_MS = 8_000;

const VALID_MODES = new Set<string>(['ctf', 'elim', 'duel', 'instagib', 'koth', 'pong', 'siege', 'tdm']);
const VALID_HIGHLIGHT_KINDS = new Set<ClientMatchHighlightKind>([
  'multi_kill',
  'clutch_round',
  'decisive_capture',
  'medal',
]);

export interface HeatmapRgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

export interface HitZonePercentages {
  head: number;
  torso: number;
  arm: number;
  leg: number;
  total: number;
}

export interface ClientHitZoneBreakdown {
  head: number;
  torso: number;
  arm: number;
  leg: number;
}

export interface ClientHeatmapBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

export interface ClientMatchHeatmapData {
  width: number;
  height: number;
  bounds: ClientHeatmapBounds;
  layers: {
    eliminations: number[];
    flagPaths: number[];
    shotHotZones: number[];
  };
  peakValues: {
    eliminations: number;
    flagPaths: number;
    shotHotZones: number;
  };
}

export type ClientMatchHighlightKind = 'multi_kill' | 'clutch_round' | 'decisive_capture' | 'medal';

export interface ClientMatchHighlight {
  id: number;
  kind: ClientMatchHighlightKind;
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

export interface ClientWeaponBreakdownEntry {
  marker: MarkerId;
  label: string;
  shotsFired: number;
  measuredShots?: number;
  directHits: number;
  kills: number;
  accuracyPct: number | null;
  headshots?: number;
  matchesUsed?: number;
}

export interface ClientPlayerMarkerStatsEntry {
  shots: number;
  kills: number;
  directHits?: number;
  accuracyPct?: number;
}

export type ClientPlayerMarkerStatsMap = Partial<Record<MarkerId, ClientPlayerMarkerStatsEntry>>;

export interface ClientPlayerAnalyticsSummary {
  id: string;
  name: string;
  team: TeamId;
  isBot: boolean;
  shotsFired: number;
  directHits: number;
  accuracyPct: number;
  hitZones: ClientHitZoneBreakdown;
  kills: number;
  deaths: number;
  captures: number;
  returns: number;
  assists: number;
  bestStreak: number;
  favoriteMarker: MarkerId | null;
  mvpScore: number;
  markerStats?: ClientPlayerMarkerStatsMap;
  weaponBreakdown?: ClientWeaponBreakdownEntry[];
}

export interface ClientMatchMvpSummary {
  playerId: string;
  name: string;
  team: TeamId;
  mvpScore: number;
  kills: number;
  captures: number;
  accuracyPct: number;
  bestStreak: number;
}

export interface ClientMatchAnalyticsTotals {
  shotsFired: number;
  directHits: number;
  accuracyPct: number;
  kills: number;
  captures: number;
  returns: number;
  flagGrabs: number;
  positionSamples: number;
}

export interface ClientDiscordMatchRecapField {
  name: string;
  value: string;
  inline?: boolean;
}

export interface ClientDiscordMatchRecap {
  title: string;
  subtitle: string;
  summaryLine: string;
  colorHex: number;
  fields: ClientDiscordMatchRecapField[];
  highlights: string[];
  footer: string;
  markdown: string;
}

export interface ClientRecentMatchRecord {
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
  mvp: ClientMatchMvpSummary | null;
  totals: ClientMatchAnalyticsTotals;
  players: ClientPlayerAnalyticsSummary[];
  heatmap: ClientMatchHeatmapData;
  highlights: ClientMatchHighlight[];
  weaponBreakdown?: ClientWeaponBreakdownEntry[];
  discordRecap?: ClientDiscordMatchRecap;
}

export interface RecentMatchesApiResponse {
  ok: boolean;
  matches: ClientRecentMatchRecord[];
  count: number;
}

export interface SingleMatchApiResponse {
  ok: boolean;
  match?: ClientRecentMatchRecord | null;
  error?: string;
}

export type MatchHeatmapCardMode = 'browser' | 'compact' | 'permalink';

export const SAFE_MATCH_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * Strict single-segment match permalink ID validator aligned 1:1 with `GET /api/matches/:matchId`.
 * Permits `^[A-Za-z0-9._-]{1,64}$` while rejecting `.`, `..`, path traversal, slashes, `%`, and control chars.
 */
export function isSafeMatchId(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed !== raw) return false;
  if (
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('%') ||
    trimmed.includes('\0')
  ) {
    return false;
  }
  return SAFE_MATCH_ID_RE.test(trimmed);
}

/**
 * Extracts and validates a permanent `?match=<id>` query parameter from a URL search string.
 */
export function parseMatchPermalink(search: string): string | null {
  if (typeof search !== 'string' || !search) return null;
  const qs = search.startsWith('?') ? search.slice(1) : search;
  const params = new URLSearchParams(qs);
  const raw = params.get('match');
  if (!raw) return null;
  const trimmed = raw.trim();
  return isSafeMatchId(trimmed) ? trimmed : null;
}

/**
 * Builds a permanent shareable `?match=<id>` URL suitable for Discord or browser bookmarks.
 * Returns `null` when `matchId` is empty or fails strict safety validation.
 */
export function buildMatchShareUrl(
  matchId: string,
  originOrBaseUrl?: string,
): string | null {
  if (typeof matchId !== 'string') return null;
  const clean = matchId.trim();
  if (!isSafeMatchId(clean)) return null;

  let base = originOrBaseUrl;
  if (base === undefined) {
    if (typeof window !== 'undefined' && window.location) {
      base = `${window.location.origin}${window.location.pathname || '/'}`;
    } else {
      base = '/';
    }
  }
  const normalizedBase = base.replace(/\?.*$/, '').replace(/#.*$/, '') || '/';
  return `${normalizedBase}?match=${encodeURIComponent(clean)}`;
}

export type LeaderboardCategoryId = 'byMvp' | 'byCaptures' | 'byKills' | 'byAccuracy';

export const LEADERBOARD_CATEGORIES: readonly LeaderboardCategoryId[] = Object.freeze([
  'byMvp',
  'byCaptures',
  'byKills',
  'byAccuracy',
]);

export const LEADERBOARD_CATEGORY_LABELS: Readonly<Record<LeaderboardCategoryId, string>> =
  Object.freeze({
    byMvp: 'MVP Score',
    byCaptures: 'Flag Caps',
    byKills: 'Eliminations',
    byAccuracy: 'Accuracy %',
  });

export interface ClientLeaderboardEntry {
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

export interface ClientLeaderboardLeaders {
  byMvp: ClientLeaderboardEntry[];
  byCaptures: ClientLeaderboardEntry[];
  byKills: ClientLeaderboardEntry[];
  byAccuracy: ClientLeaderboardEntry[];
}

export interface ClientLeaderboardResponse {
  ok: boolean;
  updatedAtMs: number;
  totalMatchesAnalyzed: number;
  mapFilter: string | null;
  leaders: ClientLeaderboardLeaders;
}

export interface ArenaLeaderboardOptions {
  initialCategory?: LeaderboardCategoryId;
  initialMapFilter?: string | null;
  limit?: number;
  endpoint?: string;
  fetchTimeoutMs?: number;
  injectStyles?: boolean;
  availableMaps?: readonly string[];
  fetchImpl?: typeof fetch;
  onCategoryChange?: (category: LeaderboardCategoryId) => void;
  onMapFilterChange?: (mapName: string | null) => void;
}

export interface ArenaLeaderboardState {
  category: LeaderboardCategoryId;
  mapFilter: string | null;
  loading: boolean;
  error: string | null;
  totalMatchesAnalyzed: number;
  updatedAtMs: number;
  entryCount: number;
}

export interface CanvasContext2DLike {
  fillStyle: string;
  strokeStyle: string;
  lineWidth: number;
  font?: string;
  textAlign?: string;
  clearRect(x: number, y: number, w: number, h: number): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  stroke(): void;
  fillText?(text: string, x: number, y: number): void;
}

export interface CanvasLike {
  width: number;
  height: number;
  getContext(contextId: '2d'): CanvasContext2DLike | null;
}

export interface RenderHeatmapOptions {
  smooth?: boolean;
  showGrid?: boolean;
  backgroundColor?: string;
  gridColor?: string;
}

export interface RenderHeatmapResult {
  renderedCells: number;
  nonZeroCells: number;
  peak: number;
}

export interface MatchHeatmapCardOptions {
  mode?: MatchHeatmapCardMode;
  initialLayer?: HeatmapLayerId;
  smooth?: boolean;
  endpoint?: string;
  /** Optional base URL used by `Copy Match Link` (defaults to `window.location.origin + pathname`). */
  baseOriginOrUrl?: string;
  /** Fetch request timeout in milliseconds (default `8000`, clamped `>= 50`). */
  fetchTimeoutMs?: number;
  injectStyles?: boolean;
  maxPlayersShown?: number;
  fetchImpl?: typeof fetch;
  clipboardWrite?: (text: string) => Promise<void> | void;
  onSelectMatch?: (match: ClientRecentMatchRecord) => void;
  onLayerChange?: (layer: HeatmapLayerId) => void;
  onCopyRecap?: (match: ClientRecentMatchRecord, text: string) => void;
  onCopyMatchLink?: (match: ClientRecentMatchRecord, shareUrl: string) => void;
  onClose?: () => void;
}

export interface MatchHeatmapCardState {
  mode: MatchHeatmapCardMode;
  layer: HeatmapLayerId;
  smooth: boolean;
  loading: boolean;
  error: string | null;
  matchesCount: number;
  selectedIndex: number;
  selectedMatchId: string | null;
}

const TEAM_CSS_HEX: Readonly<Record<TeamColor, string>> = Object.freeze({
  red: '#ff4f5e',
  blue: '#3ea6ff',
  yellow: '#facc15',
  purple: '#c084fc',
});

interface PaletteStop {
  t: number;
  r: number;
  g: number;
  b: number;
}

const LAYER_PALETTES: Readonly<Record<HeatmapLayerId, readonly PaletteStop[]>> = Object.freeze({
  // Dark ember -> amber -> crimson -> white-hot
  eliminations: [
    { t: 0.0, r: 62, g: 16, b: 12 },
    { t: 0.35, r: 245, g: 158, b: 11 },
    { t: 0.72, r: 239, g: 43, b: 62 },
    { t: 1.0, r: 255, g: 250, b: 236 },
  ],
  // Deep navy -> cyan -> electric blue -> bright aqua
  flagPaths: [
    { t: 0.0, r: 12, g: 34, b: 66 },
    { t: 0.35, r: 6, g: 182, b: 212 },
    { t: 0.72, r: 59, g: 130, b: 246 },
    { t: 1.0, r: 196, g: 252, b: 255 },
  ],
  // Deep pine -> emerald -> lime -> bright gold
  shotHotZones: [
    { t: 0.0, r: 14, g: 52, b: 32 },
    { t: 0.35, r: 16, g: 185, b: 129 },
    { t: 0.72, r: 132, g: 235, b: 52 },
    { t: 1.0, r: 255, g: 224, b: 92 },
  ],
});

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function sampleThermalStop(t: number, stops: readonly PaletteStop[]): [number, number, number] {
  const clamped = clamp(t, 0, 1);
  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    if (clamped <= b.t || i === stops.length - 2) {
      const span = Math.max(1e-6, b.t - a.t);
      const u = clamp((clamped - a.t) / span, 0, 1);
      return [
        Math.round(a.r + (b.r - a.r) * u),
        Math.round(a.g + (b.g - a.g) * u),
        Math.round(a.b + (b.b - a.b) * u),
      ];
    }
  }
  const last = stops[stops.length - 1];
  return [last.r, last.g, last.b];
}

/**
 * Evaluates a single `0..255` quantized heatmap cell against the high-contrast thermal palette
 * for the active layer. Zero/empty cells remain strictly transparent (`a = 0`).
 */
export function sampleHeatmapPalette(value: number, layer: HeatmapLayerId): HeatmapRgba {
  if (!Number.isFinite(value) || value <= 0) {
    return { r: 0, g: 0, b: 0, a: 0 };
  }
  const t = clamp(value / 255, 0, 1);
  const stops = LAYER_PALETTES[layer] ?? LAYER_PALETTES.eliminations;
  const [r, g, b] = sampleThermalStop(t, stops);
  const a = Math.round((0.26 + 0.74 * Math.pow(t, 0.65)) * 255);
  return { r, g, b, a: clamp(a, 1, 255) };
}

/**
 * Converts a flat heatmap cell array (`0..255`) into packed RGBA bytes (`values.length * 4`).
 * Pure & zero-DOM so palette fidelity can be unit-tested deterministically.
 */
export function computeHeatmapCellColors(
  values: readonly number[] | Float32Array,
  layer: HeatmapLayerId,
): Uint8ClampedArray {
  const len = values.length;
  const out = new Uint8ClampedArray(len * 4);
  const stops = LAYER_PALETTES[layer] ?? LAYER_PALETTES.eliminations;

  for (let i = 0; i < len; i++) {
    const raw = values[i];
    if (!Number.isFinite(raw) || raw <= 0) continue;
    const t = clamp(raw / 255, 0, 1);
    const [r, g, b] = sampleThermalStop(t, stops);
    const a = clamp(Math.round((0.26 + 0.74 * Math.pow(t, 0.65)) * 255), 1, 255);
    const o = i * 4;
    out[o] = r;
    out[o + 1] = g;
    out[o + 2] = b;
    out[o + 3] = a;
  }
  return out;
}

/**
 * Applies a gentle 3×3 Gaussian-weighted spatial filter (`[1,2,1; 2,4,2; 1,2,1]`)
 * for smooth thermal visualization without smearing empty regions beyond 1 cell.
 */
export function smoothHeatmapGrid(
  values: readonly number[],
  width: number,
  height: number,
): Float32Array {
  const w = Math.max(1, Math.floor(width));
  const h = Math.max(1, Math.floor(height));
  const out = new Float32Array(w * h);

  for (let gy = 0; gy < h; gy++) {
    for (let gx = 0; gx < w; gx++) {
      let weightedSum = 0;
      let weightTotal = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = gy + dy;
        if (ny < 0 || ny >= h) continue;
        const wy = dy === 0 ? 2 : 1;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = gx + dx;
          if (nx < 0 || nx >= w) continue;
          const weight = wy * (dx === 0 ? 2 : 1);
          const v = values[ny * w + nx] ?? 0;
          if (Number.isFinite(v) && v > 0) {
            weightedSum += v * weight;
          }
          weightTotal += weight;
        }
      }
      out[gy * w + gx] = weightTotal > 0 ? clamp(weightedSum / weightTotal, 0, 255) : 0;
    }
  }
  return out;
}

function safeNonNegNum(value: unknown, fallback = 0): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function safeInt(value: unknown, fallback = 0): number {
  return Math.floor(safeNonNegNum(value, fallback));
}

function safeTeamId(value: unknown, activeTeamCount: 2 | 4, fallback: TeamId = 1): TeamId {
  if (value === 1 || value === 2) return value;
  if (activeTeamCount === 4 && (value === 3 || value === 4)) return value;
  return fallback;
}

function normalizeHeatmapLayer(raw: unknown, expectedLen: number): number[] {
  const out = new Array<number>(expectedLen);
  const src = Array.isArray(raw) || ArrayBuffer.isView(raw) ? (raw as ArrayLike<unknown>) : null;
  for (let i = 0; i < expectedLen; i++) {
    const v = src && i < src.length ? Number(src[i]) : 0;
    out[i] = Number.isFinite(v) && v > 0 ? clamp(Math.round(v), 0, 255) : 0;
  }
  return out;
}

function normalizeHeatmapBounds(raw: unknown): ClientHeatmapBounds {
  const b = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  let minX = b && typeof b.minX === 'number' && Number.isFinite(b.minX) ? b.minX : -2048;
  let maxX = b && typeof b.maxX === 'number' && Number.isFinite(b.maxX) ? b.maxX : 2048;
  let minY = b && typeof b.minY === 'number' && Number.isFinite(b.minY) ? b.minY : -2048;
  let maxY = b && typeof b.maxY === 'number' && Number.isFinite(b.maxY) ? b.maxY : 2048;
  if (maxX < minX) {
    const t = minX;
    minX = maxX;
    maxX = t;
  }
  if (maxY < minY) {
    const t = minY;
    minY = maxY;
    maxY = t;
  }
  return { minX, maxX, minY, maxY };
}

function normalizeHeatmapData(raw: unknown): ClientMatchHeatmapData {
  const hm = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  const width = clamp(safeInt(hm?.width, 32) || 32, 1, 64);
  const height = clamp(safeInt(hm?.height, 32) || 32, 1, 64);
  const cellCount = width * height;
  const layersObj =
    hm?.layers && typeof hm.layers === 'object' ? (hm.layers as Record<string, unknown>) : null;
  const peaksObj =
    hm?.peakValues && typeof hm.peakValues === 'object'
      ? (hm.peakValues as Record<string, unknown>)
      : null;

  return {
    width,
    height,
    bounds: normalizeHeatmapBounds(hm?.bounds),
    layers: {
      eliminations: normalizeHeatmapLayer(layersObj?.eliminations, cellCount),
      flagPaths: normalizeHeatmapLayer(layersObj?.flagPaths, cellCount),
      shotHotZones: normalizeHeatmapLayer(layersObj?.shotHotZones, cellCount),
    },
    peakValues: {
      eliminations: safeInt(peaksObj?.eliminations, 0),
      flagPaths: safeInt(peaksObj?.flagPaths, 0),
      shotHotZones: safeInt(peaksObj?.shotHotZones, 0),
    },
  };
}

function resolveMarkerId(raw: unknown): MarkerId | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toLowerCase();
  return cleaned in MARKER_PROFILES ? (cleaned as MarkerId) : null;
}

/**
 * Defensively normalizes per-player `markerStats` (`Partial<Record<MarkerId, { shots, kills, directHits?, accuracyPct? }>>`).
 * Returns `undefined` when absent or empty so older legacy match records remain spotless.
 */
export function normalizePlayerMarkerStats(raw: unknown): ClientPlayerMarkerStatsMap | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: ClientPlayerMarkerStatsMap = {};
  let count = 0;

  for (const key of Object.keys(obj)) {
    const marker = resolveMarkerId(key);
    if (!marker) continue;
    const val = obj[key];
    if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
    const item = val as Record<string, unknown>;
    const shots = safeInt(item.shots ?? item.shotsFired, 0);
    const kills = safeInt(item.kills ?? item.eliminations, 0);
    const hasDirectHits = Number.isFinite(item.directHits ?? item.hits);
    const directHits = hasDirectHits ? safeInt(item.directHits ?? item.hits, 0) : undefined;
    if (shots === 0 && kills === 0 && (directHits === undefined || directHits === 0)) continue;

    const hasAcc = typeof item.accuracyPct === 'number' && Number.isFinite(item.accuracyPct);
    const accuracyPct = hasAcc
      ? Math.round(clamp(item.accuracyPct as number, 0, 100) * 10) / 10
      : directHits !== undefined && shots > 0
        ? Math.min(100, Math.round((directHits / shots) * 1000) / 10)
        : undefined;

    out[marker] = {
      shots,
      kills,
      ...(directHits !== undefined ? { directHits } : {}),
      ...(accuracyPct !== undefined ? { accuracyPct } : {}),
    };
    count += 1;
  }

  return count > 0 ? out : undefined;
}

/**
 * Defensively normalizes per-weapon accuracy/kills breakdown data from either:
 * - Array of `{ marker | markerId | weapon, label?, shotsFired | shots, directHits | hits, kills | eliminations, accuracyPct?, headshots?, matchesUsed? }`
 * - Record keyed by `MarkerId` (`{ autococker: { shotsFired, directHits, kills, ... } }`)
 *
 * Compatible 1:1 with both `RecentMatchRecord.weaponBreakdown` and `GET /api/stats/summary`.
 * Drops unknown/empty rows, merges duplicate markers, auto-computes `accuracyPct` when omitted,
 * and sorts deterministically by `kills desc -> shotsFired desc -> directHits desc -> marker asc`.
 */
export function normalizeWeaponBreakdown(raw: unknown): ClientWeaponBreakdownEntry[] {
  if (!raw || typeof raw !== 'object') return [];

  interface WeaponAccum {
    marker: MarkerId;
    label: string;
    shotsFired: number;
    measuredShots: number;
    directHits: number;
    kills: number;
    headshots: number;
    hasHeadshots: boolean;
    matchesUsed: number;
    hasMatchesUsed: boolean;
    explicitAccPct: number | null;
    mergedCount: number;
  }

  const byMarker = new Map<MarkerId, WeaponAccum>();

  const ingestOne = (markerRaw: unknown, itemRaw: unknown) => {
    const marker = resolveMarkerId(markerRaw);
    if (!marker) return;
    if (!itemRaw || typeof itemRaw !== 'object' || Array.isArray(itemRaw)) return;
    const item = itemRaw as Record<string, unknown>;
    const shotsFired = safeInt(item.shotsFired ?? item.shots, 0);
    const directHits = safeInt(item.directHits ?? item.hits, 0);
    const measuredShots = Number.isFinite(item.directHits ?? item.hits)
      ? Math.min(shotsFired, safeInt(item.measuredShots, shotsFired))
      : 0;
    const kills = safeInt(item.kills ?? item.eliminations, 0);
    if (shotsFired === 0 && directHits === 0 && kills === 0) return;

    const rawLabel =
      typeof item.label === 'string' && item.label.trim()
        ? item.label.trim()
        : MARKER_PROFILES[marker].name;
    const hasHeadshots = typeof item.headshots === 'number' && Number.isFinite(item.headshots);
    const headshots = hasHeadshots ? safeInt(item.headshots, 0) : 0;
    const hasMatchesUsed =
      typeof item.matchesUsed === 'number' && Number.isFinite(item.matchesUsed);
    const matchesUsed = hasMatchesUsed ? safeInt(item.matchesUsed, 0) : 0;
    const explicitAccPct =
      typeof item.accuracyPct === 'number' && Number.isFinite(item.accuracyPct)
        ? Math.round(clamp(item.accuracyPct, 0, 100) * 10) / 10
        : null;

    const prev = byMarker.get(marker);
    if (prev) {
      prev.shotsFired += shotsFired;
      prev.measuredShots += measuredShots;
      prev.directHits += directHits;
      prev.kills += kills;
      if (hasHeadshots) {
        prev.headshots += headshots;
        prev.hasHeadshots = true;
      }
      if (hasMatchesUsed) {
        prev.matchesUsed += matchesUsed;
        prev.hasMatchesUsed = true;
      }
      prev.mergedCount += 1;
      prev.explicitAccPct = null;
    } else {
      byMarker.set(marker, {
        marker,
        label: rawLabel,
        shotsFired,
        measuredShots,
        directHits,
        kills,
        headshots,
        hasHeadshots,
        matchesUsed,
        hasMatchesUsed,
        explicitAccPct,
        mergedCount: 1,
      });
    }
  };

  if (Array.isArray(raw)) {
    for (let i = 0; i < raw.length; i++) {
      const entry = raw[i];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const obj = entry as Record<string, unknown>;
      ingestOne(obj.marker ?? obj.markerId ?? obj.weapon, obj);
    }
  } else {
    const rec = raw as Record<string, unknown>;
    for (const key of Object.keys(rec)) {
      ingestOne(key, rec[key]);
    }
  }

  const out: ClientWeaponBreakdownEntry[] = [];
  for (const acc of byMarker.values()) {
    const computedAcc =
      acc.measuredShots > 0
        ? Math.min(100, Math.round((acc.directHits / acc.measuredShots) * 1000) / 10)
        : null;
    const accuracyPct =
      acc.measuredShots === acc.shotsFired && acc.mergedCount === 1 && acc.explicitAccPct !== null
        ? acc.explicitAccPct : computedAcc;

    out.push({
      marker: acc.marker,
      label: acc.label,
      shotsFired: acc.shotsFired,
      measuredShots: acc.measuredShots,
      directHits: acc.directHits,
      kills: acc.kills,
      accuracyPct,
      ...(acc.hasHeadshots ? { headshots: acc.headshots } : {}),
      ...(acc.hasMatchesUsed ? { matchesUsed: acc.matchesUsed } : {}),
    });
  }

  // Matches Team 1's locked sort order: kills desc -> shotsFired desc -> directHits desc -> marker asc
  out.sort((a, b) => {
    if (b.kills !== a.kills) return b.kills - a.kills;
    if (b.shotsFired !== a.shotsFired) return b.shotsFired - a.shotsFired;
    if (b.directHits !== a.directHits) return b.directHits - a.directHits;
    return a.marker.localeCompare(b.marker);
  });

  return out;
}

function formatWeaponStats(w: ClientWeaponBreakdownEntry): string {
  const kills = `${w.kills} ${w.kills === 1 ? 'Kill' : 'Kills'}`;
  const shots = `${w.shotsFired} ${w.shotsFired === 1 ? 'Shot' : 'Shots'}`;
  if (w.accuracyPct === null) return `${kills} · ${shots} · Accuracy unavailable`;
  const measured = w.measuredShots ?? w.shotsFired;
  const coverage = measured < w.shotsFired ? `${shots} · ` : '';
  return `${kills} · ${coverage}${w.directHits}/${measured} Hits · ${w.accuracyPct.toFixed(1)}%`;
}

function aggregatePlayerWeaponBreakdowns(
  players: readonly ClientPlayerAnalyticsSummary[],
): ClientWeaponBreakdownEntry[] {
  const flat: Record<string, unknown>[] = [];
  for (let i = 0; i < players.length; i++) {
    const p = players[i];
    if (p.weaponBreakdown && p.weaponBreakdown.length > 0) {
      for (let j = 0; j < p.weaponBreakdown.length; j++) {
        flat.push(p.weaponBreakdown[j] as unknown as Record<string, unknown>);
      }
    } else if (p.markerStats) {
      for (const key of Object.keys(p.markerStats) as MarkerId[]) {
        const ms = p.markerStats[key];
        if (!ms) continue;
        flat.push({
          marker: key,
          shotsFired: ms.shots,
          directHits: ms.directHits,
          kills: ms.kills,
          ...(ms.accuracyPct !== undefined ? { accuracyPct: ms.accuracyPct } : {}),
        });
      }
    }
  }
  return flat.length > 0 ? normalizeWeaponBreakdown(flat) : [];
}

/**
 * Defensively normalizes an untrusted/partial `/api/matches/recent` record into a valid
 * `ClientRecentMatchRecord`. Returns `null` for non-object or completely empty payloads.
 */
export function normalizeRecentMatchRecord(raw: unknown): ClientRecentMatchRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;

  const matchId =
    typeof rec.matchId === 'string' && rec.matchId.trim() ? rec.matchId.trim() : 'unknown';
  const roomId =
    typeof rec.roomId === 'string' && rec.roomId.trim() ? rec.roomId.trim() : 'room-1';
  const mapName =
    typeof rec.mapName === 'string' && rec.mapName.trim() ? rec.mapName.trim() : 'unknown';
  const mapTitle =
    typeof rec.mapTitle === 'string' && rec.mapTitle.trim() ? rec.mapTitle.trim() : mapName;
  const rawMode = typeof rec.mode === 'string' ? rec.mode.trim().toLowerCase() : 'ctf';
  const mode = (VALID_MODES.has(rawMode) ? rawMode : 'ctf') as GameMode;
  const activeTeamCount: 2 | 4 = rec.activeTeamCount === 4 ? 4 : 2;

  const rawScores =
    rec.scores && typeof rec.scores === 'object' ? (rec.scores as Record<string, unknown>) : {};
  const scores: TeamScoresMap = {
    1: safeInt(rawScores[1], 0),
    2: safeInt(rawScores[2], 0),
    ...(activeTeamCount === 4
      ? {
          3: safeInt(rawScores[3], 0),
          4: safeInt(rawScores[4], 0),
        }
      : {}),
  };

  const rawColors =
    rec.teamColors && typeof rec.teamColors === 'object'
      ? (rec.teamColors as Record<string, unknown>)
      : {};
  const validColor = (c: unknown, fb: TeamColor): TeamColor =>
    c === 'red' || c === 'blue' || c === 'yellow' || c === 'purple' ? c : fb;
  const teamColors: TeamColorsMap = {
    1: validColor(rawColors[1], DEFAULT_TEAM_COLORS[1]),
    2: validColor(rawColors[2], DEFAULT_TEAM_COLORS[2]),
    ...(activeTeamCount === 4
      ? {
          3: validColor(rawColors[3], DEFAULT_TEAM_COLORS[3] ?? 'yellow'),
          4: validColor(rawColors[4], DEFAULT_TEAM_COLORS[4] ?? 'purple'),
        }
      : {}),
  };

  const winningTeam: TeamId | null =
    rec.winningTeam === 1 || rec.winningTeam === 2
      ? rec.winningTeam
      : activeTeamCount === 4 && (rec.winningTeam === 3 || rec.winningTeam === 4)
        ? rec.winningTeam
        : null;

  const startedAtMs = safeNonNegNum(rec.startedAtMs, 0);
  const endedAtMs = Math.max(startedAtMs, safeNonNegNum(rec.endedAtMs, startedAtMs));
  const durationMs = safeNonNegNum(rec.durationMs, Math.max(0, endedAtMs - startedAtMs));
  const roundsPlayed = safeInt(rec.roundsPlayed, 0);

  const rawTotals =
    rec.totals && typeof rec.totals === 'object' ? (rec.totals as Record<string, unknown>) : {};
  const totals: ClientMatchAnalyticsTotals = {
    shotsFired: safeInt(rawTotals.shotsFired, 0),
    directHits: safeInt(rawTotals.directHits, 0),
    accuracyPct: clamp(safeNonNegNum(rawTotals.accuracyPct, 0), 0, 100),
    kills: safeInt(rawTotals.kills, 0),
    captures: safeInt(rawTotals.captures, 0),
    returns: safeInt(rawTotals.returns, 0),
    flagGrabs: safeInt(rawTotals.flagGrabs, 0),
    positionSamples: safeInt(rawTotals.positionSamples, 0),
  };

  const players: ClientPlayerAnalyticsSummary[] = [];
  if (Array.isArray(rec.players)) {
    for (let i = 0; i < rec.players.length; i++) {
      const rp = rec.players[i];
      if (!rp || typeof rp !== 'object') continue;
      const p = rp as Record<string, unknown>;
      const hzRaw =
        p.hitZones && typeof p.hitZones === 'object' ? (p.hitZones as Record<string, unknown>) : {};
      const favRaw = typeof p.favoriteMarker === 'string' ? p.favoriteMarker : null;
      const favoriteMarker: MarkerId | null =
        favRaw && favRaw in MARKER_PROFILES ? (favRaw as MarkerId) : null;
      const markerStats = normalizePlayerMarkerStats(p.markerStats);
      const playerWeapons = normalizeWeaponBreakdown(
        p.weaponBreakdown ?? p.weapons ?? p.markerBreakdown,
      );
      players.push({
        id: typeof p.id === 'string' && p.id ? p.id : `p_${i}`,
        name: typeof p.name === 'string' && p.name ? p.name : 'Player',
        team: safeTeamId(p.team, activeTeamCount, 1),
        isBot: Boolean(p.isBot),
        shotsFired: safeInt(p.shotsFired, 0),
        directHits: safeInt(p.directHits, 0),
        accuracyPct: clamp(safeNonNegNum(p.accuracyPct, 0), 0, 100),
        hitZones: {
          head: safeInt(hzRaw.head, 0),
          torso: safeInt(hzRaw.torso, 0),
          arm: safeInt(hzRaw.arm, 0),
          leg: safeInt(hzRaw.leg, 0),
        },
        kills: safeInt(p.kills, 0),
        deaths: safeInt(p.deaths, 0),
        captures: safeInt(p.captures, 0),
        returns: safeInt(p.returns, 0),
        assists: safeInt(p.assists, 0),
        bestStreak: safeInt(p.bestStreak, 0),
        favoriteMarker,
        mvpScore: safeInt(p.mvpScore, 0),
        ...(markerStats ? { markerStats } : {}),
        ...(playerWeapons.length > 0 ? { weaponBreakdown: playerWeapons } : {}),
      });
    }
  }

  let mvp: ClientMatchMvpSummary | null = null;
  if (rec.mvp && typeof rec.mvp === 'object' && !Array.isArray(rec.mvp)) {
    const m = rec.mvp as Record<string, unknown>;
    if (typeof m.name === 'string' && m.name.trim()) {
      mvp = {
        playerId: typeof m.playerId === 'string' ? m.playerId : '',
        name: m.name,
        team: safeTeamId(m.team, activeTeamCount, 1),
        mvpScore: safeInt(m.mvpScore, 0),
        kills: safeInt(m.kills, 0),
        captures: safeInt(m.captures, 0),
        accuracyPct: clamp(safeNonNegNum(m.accuracyPct, 0), 0, 100),
        bestStreak: safeInt(m.bestStreak, 0),
      };
    }
  }

  const highlights: ClientMatchHighlight[] = [];
  if (Array.isArray(rec.highlights)) {
    for (let i = 0; i < rec.highlights.length; i++) {
      const rh = rec.highlights[i];
      if (!rh || typeof rh !== 'object') continue;
      const h = rh as Record<string, unknown>;
      const rawKind = typeof h.kind === 'string' ? h.kind : 'multi_kill';
      const kind: ClientMatchHighlightKind = VALID_HIGHLIGHT_KINDS.has(
        rawKind as ClientMatchHighlightKind,
      )
        ? (rawKind as ClientMatchHighlightKind)
        : 'multi_kill';
      const label = typeof h.label === 'string' && h.label ? h.label : kind;
      const description = typeof h.description === 'string' && h.description ? h.description : label;
      highlights.push({
        id: safeInt(h.id, i + 1),
        kind,
        medal: isMedalId(h.medal) ? h.medal : undefined,
        spotlight: h.spotlight === 1 || h.spotlight === 2 ? h.spotlight : undefined,
        timestampMs: safeNonNegNum(h.timestampMs, startedAtMs),
        playerId: typeof h.playerId === 'string' ? h.playerId : undefined,
        playerName: typeof h.playerName === 'string' ? h.playerName : undefined,
        team: safeTeamId(h.team, activeTeamCount, 1),
        label,
        description,
        count: typeof h.count === 'number' && Number.isFinite(h.count) ? h.count : undefined,
        roundNumber:
          typeof h.roundNumber === 'number' && Number.isFinite(h.roundNumber)
            ? h.roundNumber
            : undefined,
      });
    }
  }

  let discordRecap: ClientDiscordMatchRecap | undefined;
  if (rec.discordRecap && typeof rec.discordRecap === 'object' && !Array.isArray(rec.discordRecap)) {
    const dr = rec.discordRecap as Record<string, unknown>;
    if (typeof dr.markdown === 'string' && dr.markdown.trim()) {
      discordRecap = {
        title: typeof dr.title === 'string' ? dr.title : mapTitle,
        subtitle: typeof dr.subtitle === 'string' ? dr.subtitle : '',
        summaryLine: typeof dr.summaryLine === 'string' ? dr.summaryLine : '',
        colorHex: typeof dr.colorHex === 'number' && Number.isFinite(dr.colorHex) ? dr.colorHex : 0x39d353,
        fields: Array.isArray(dr.fields) ? (dr.fields as ClientDiscordMatchRecapField[]) : [],
        highlights: Array.isArray(dr.highlights)
          ? dr.highlights.filter((x): x is string => typeof x === 'string')
          : [],
        footer: typeof dr.footer === 'string' ? dr.footer : '',
        markdown: dr.markdown,
      };
    }
  }

  const scrimSlug =
    typeof rec.scrimSlug === 'string' && rec.scrimSlug.trim() ? rec.scrimSlug.trim() : undefined;

  const topWeaponRaw =
    rec.weaponBreakdown ?? rec.weapons ?? rec.markerBreakdown ?? rec.markerStats;
  const directWeapons = normalizeWeaponBreakdown(topWeaponRaw);
  const weaponBreakdown =
    directWeapons.length > 0 ? directWeapons : aggregatePlayerWeaponBreakdowns(players);

  return {
    matchId,
    roomId,
    ...(scrimSlug ? { scrimSlug } : {}),
    mapName,
    mapTitle,
    mode,
    startedAtMs,
    endedAtMs,
    durationMs,
    activeTeamCount,
    scores,
    teamColors,
    winningTeam,
    roundsPlayed,
    finalized: Boolean(rec.finalized),
    mvp,
    totals,
    players,
    heatmap: normalizeHeatmapData(rec.heatmap),
    highlights,
    ...(weaponBreakdown.length > 0 ? { weaponBreakdown } : {}),
    ...(discordRecap ? { discordRecap } : {}),
  };
}

/**
 * Renders a `32×32` overhead match heatmap onto any browser or mock `Canvas2D` surface.
 * Uses top-down Q2 world orientation: `minX..maxX` left-to-right, `maxY..minY` top-to-bottom.
 */
export function renderHeatmapToCanvas(
  canvas: HTMLCanvasElement | CanvasLike,
  heatmap: ClientMatchHeatmapData,
  layer: HeatmapLayerId,
  options?: RenderHeatmapOptions,
): RenderHeatmapResult {
  if (!canvas || typeof canvas.getContext !== 'function') {
    return { renderedCells: 0, nonZeroCells: 0, peak: 0 };
  }
  const ctx = canvas.getContext('2d') as CanvasContext2DLike | null;
  if (!ctx) {
    return { renderedCells: 0, nonZeroCells: 0, peak: 0 };
  }

  const safeHeatmap = normalizeHeatmapData(heatmap);
  const gridW = safeHeatmap.width;
  const gridH = safeHeatmap.height;
  const cw = Math.max(1, canvas.width || 256);
  const ch = Math.max(1, canvas.height || 256);

  ctx.clearRect(0, 0, cw, ch);
  ctx.fillStyle = options?.backgroundColor ?? '#0a1019';
  ctx.fillRect(0, 0, cw, ch);

  const rawValues = safeHeatmap.layers[layer] ?? [];
  const peak = safeHeatmap.peakValues[layer] ?? 0;
  const cellValues: readonly number[] | Float32Array = options?.smooth
    ? smoothHeatmapGrid(rawValues, gridW, gridH)
    : rawValues;
  const rgba = computeHeatmapCellColors(cellValues, layer);

  const cellW = cw / gridW;
  const cellH = ch / gridH;
  const drawW = Math.ceil(cellW);
  const drawH = Math.ceil(cellH);
  let nonZeroCells = 0;

  for (let gy = 0; gy < gridH; gy++) {
    // Top-down Q2 world orientation: maxY at top (screenRow 0), minY at bottom (screenRow gridH-1)
    const screenRow = gridH - 1 - gy;
    const py = Math.floor(screenRow * cellH);
    for (let gx = 0; gx < gridW; gx++) {
      const idx = gy * gridW + gx;
      const o = idx * 4;
      const a = rgba[o + 3];
      if (!a) continue;
      nonZeroCells += 1;
      const r = rgba[o];
      const g = rgba[o + 1];
      const b = rgba[o + 2];
      const px = Math.floor(gx * cellW);
      ctx.fillStyle = `rgba(${r},${g},${b},${(a / 255).toFixed(3)})`;
      ctx.fillRect(px, py, drawW, drawH);
    }
  }

  // Subtle tactical gridlines & center axis ticks
  if (options?.showGrid !== false) {
    const stepX = Math.max(1, Math.round(gridW / 8));
    const stepY = Math.max(1, Math.round(gridH / 8));
    ctx.strokeStyle = options?.gridColor ?? 'rgba(148, 163, 184, 0.14)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let gx = stepX; gx < gridW; gx += stepX) {
      const x = Math.round(gx * cellW) + 0.5;
      ctx.moveTo(x, 0);
      ctx.lineTo(x, ch);
    }
    for (let gy = stepY; gy < gridH; gy += stepY) {
      const y = Math.round(gy * cellH) + 0.5;
      ctx.moveTo(0, y);
      ctx.lineTo(cw, y);
    }
    ctx.stroke();

    // Subtle mid-field center crosshair lines
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.26)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    const midX = Math.round(cw * 0.5) + 0.5;
    const midY = Math.round(ch * 0.5) + 0.5;
    ctx.moveTo(midX, 0);
    ctx.lineTo(midX, ch);
    ctx.moveTo(0, midY);
    ctx.lineTo(cw, midY);
    ctx.stroke();
  }

  return {
    renderedCells: gridW * gridH,
    nonZeroCells,
    peak,
  };
}

/**
 * Computes exact integer hit-zone percentages (`head`, `torso`, `arm`, `leg`) summing to `100`
 * when `total > 0` via largest-remainder rounding, or all `0` when `total === 0`.
 */
export function computeHitZonePercentages(
  hitZones: ClientHitZoneBreakdown | null | undefined,
): HitZonePercentages {
  if (!hitZones || typeof hitZones !== 'object') {
    return { head: 0, torso: 0, arm: 0, leg: 0, total: 0 };
  }
  const head = Number.isFinite(hitZones.head) && hitZones.head > 0 ? Math.floor(hitZones.head) : 0;
  const torso = Number.isFinite(hitZones.torso) && hitZones.torso > 0 ? Math.floor(hitZones.torso) : 0;
  const arm = Number.isFinite(hitZones.arm) && hitZones.arm > 0 ? Math.floor(hitZones.arm) : 0;
  const leg = Number.isFinite(hitZones.leg) && hitZones.leg > 0 ? Math.floor(hitZones.leg) : 0;
  const total = head + torso + arm + leg;
  if (total === 0) {
    return { head: 0, torso: 0, arm: 0, leg: 0, total: 0 };
  }

  const counts = [head, torso, arm, leg];
  const exact = counts.map((c) => (c / total) * 100);
  const floors = exact.map((v) => Math.floor(v));
  let remainder = 100 - (floors[0] + floors[1] + floors[2] + floors[3]);

  const order = [0, 1, 2, 3].sort((a, b) => {
    const fracDiff = (exact[b] - floors[b]) - (exact[a] - floors[a]);
    if (Math.abs(fracDiff) > 1e-9) return fracDiff;
    if (counts[b] !== counts[a]) return counts[b] - counts[a];
    return a - b;
  });

  for (let i = 0; i < remainder && i < order.length; i++) {
    floors[order[i]] += 1;
  }

  return {
    head: floors[0],
    torso: floors[1],
    arm: floors[2],
    leg: floors[3],
    total,
  };
}

/**
 * Formats a match duration in milliseconds as `M:SS` or `H:MM:SS`.
 */
export function formatMatchDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return '0:00';
  const totalSec = Math.round(durationMs / 1000);
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) {
    return `${hours}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  }
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

/**
 * Formats a relative elapsed timestamp (e.g. `just now`, `42s ago`, `5m ago`, `2h ago`, `3d ago`).
 */
export function formatTimeAgo(timestampMs: number, nowMs = Date.now()): string {
  if (!Number.isFinite(timestampMs) || !Number.isFinite(nowMs)) return 'just now';
  const diffSec = Math.max(0, Math.round((nowMs - timestampMs) / 1000));
  if (diffSec < 10) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86400)}d ago`;
}

function getActiveTeams(match: ClientRecentMatchRecord): readonly TeamId[] {
  return match.activeTeamCount === 4 ? [1, 2, 3, 4] : [1, 2];
}

function resolveTeamColorSafe(match: ClientRecentMatchRecord, team: TeamId): TeamColor {
  return getTeamColor(match.teamColors ?? DEFAULT_TEAM_COLORS, team);
}

function formatScoreline(match: ClientRecentMatchRecord): string {
  const teams = getActiveTeams(match);
  const parts: string[] = [];
  for (let i = 0; i < teams.length; i++) {
    const tid = teams[i];
    const col = resolveTeamColorSafe(match, tid).toUpperCase();
    parts.push(`${col} ${getTeamScore(match.scores, tid)}`);
  }
  return match.activeTeamCount === 4 ? parts.join(' · ') : parts.join(' – ');
}

function formatShortScore(match: ClientRecentMatchRecord): string {
  const teams = getActiveTeams(match);
  const vals: number[] = [];
  for (let i = 0; i < teams.length; i++) {
    vals.push(getTeamScore(match.scores, teams[i]));
  }
  return vals.join('-');
}

/**
 * Builds the Discord-ready Markdown recap copied by the "Copy Discord Recap" button.
 * Prefers server-supplied `match.discordRecap.markdown` with a clean factual fallback.
 */
export function buildClipboardRecapText(match: ClientRecentMatchRecord): string {
  const safeMatch = normalizeRecentMatchRecord(match);
  if (!safeMatch) return '';
  const serverMd = safeMatch.discordRecap?.markdown?.trim();
  if (serverMd) return serverMd;

  const title = `DP3: Repainted — ${safeMatch.mapTitle || safeMatch.mapName}`;
  const scoreline = formatScoreline(safeMatch);
  const winnerLabel =
    safeMatch.winningTeam !== null
      ? `${resolveTeamColorSafe(safeMatch, safeMatch.winningTeam).toUpperCase()} WINS`
      : 'DRAW';
  const duration = formatMatchDuration(safeMatch.durationMs);
  const lines: string[] = [
    `**${title}**`,
    `${safeMatch.mode.toUpperCase()} · ${duration} · ${safeMatch.activeTeamCount}-Team · ${winnerLabel} (${scoreline})`,
  ];

  if (safeMatch.mvp) {
    const mvpTeam = resolveTeamColorSafe(safeMatch, safeMatch.mvp.team).toUpperCase();
    lines.push(
      `\n**Match MVP**\n${safeMatch.mvp.name} (${mvpTeam}) · ${safeMatch.mvp.kills}K · ${safeMatch.mvp.captures}C · ${safeMatch.mvp.accuracyPct.toFixed(1)}% Acc · ${safeMatch.mvp.bestStreak} Streak`,
    );
  }

  lines.push(
    `\n**Match Totals**\n${safeMatch.totals.kills} Kills · ${safeMatch.totals.captures} Caps · ${safeMatch.totals.returns} Returns · ${safeMatch.totals.shotsFired} Shots (${safeMatch.totals.accuracyPct.toFixed(1)}% Acc)`,
  );

  if (safeMatch.weaponBreakdown && safeMatch.weaponBreakdown.length > 0) {
    const wLines: string[] = [];
    const cap = Math.min(5, safeMatch.weaponBreakdown.length);
    for (let i = 0; i < cap; i++) {
      const w = safeMatch.weaponBreakdown[i];
      wLines.push(
        `• **${w.label}** · ${formatWeaponStats(w)}`,
      );
    }
    lines.push(`\n**Weapon Breakdown**\n${wLines.join('\n')}`);
  }

  if (safeMatch.players.length > 0) {
    const topLines: string[] = [];
    const cap = Math.min(5, safeMatch.players.length);
    for (let i = 0; i < cap; i++) {
      const p = safeMatch.players[i];
      const teamLabel = resolveTeamColorSafe(safeMatch, p.team).toUpperCase();
      const fav = p.favoriteMarker
        ? MARKER_PROFILES[p.favoriteMarker]?.name ?? p.favoriteMarker
        : '—';
      topLines.push(
        `${i + 1}. **${p.name}** [${teamLabel}] · ${p.kills}/${p.deaths} K/D · ${p.captures}C · ${p.accuracyPct.toFixed(1)}% · ${fav}`,
      );
    }
    lines.push(`\n**Top Performers**\n${topLines.join('\n')}`);
  }

  const picks = safeMatch.highlights.filter(h => h.spotlight || !h.medal)
    .sort((a, b) => (a.spotlight ?? 3) - (b.spotlight ?? 3));
  if (picks.length > 0) {
    const hlLines: string[] = [];
    const cap = Math.min(6, picks.length);
    for (let i = 0; i < cap; i++) {
      const h = picks[i];
      const tStr = formatMatchDuration(Math.max(0, h.timestampMs - safeMatch.startedAtMs));
      hlLines.push(`[${tStr}] ${h.label}: ${h.description}`);
    }
    lines.push(`\n**Highlights**\n${hlLines.join('\n')}`);
  }

  const scrimPart = safeMatch.scrimSlug ? ` · Scrim /${safeMatch.scrimSlug}` : '';
  const roundsLabel = safeMatch.roundsPlayed === 1 ? 'Round' : 'Rounds';
  lines.push(
    `\n_eR33t Gaming · play.eR33t.com · Match ${safeMatch.matchId}${scrimPart} · ${safeMatch.mapName} · ${safeMatch.roundsPlayed} ${roundsLabel}_`,
  );
  return lines.join('\n');
}

const MHC_DEFAULT_CSS = `
.mhc-root {
  box-sizing: border-box;
  max-width: 100%;
  overflow-x: hidden;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px 16px;
  border-radius: 12px;
  background: rgba(10, 15, 24, 0.94);
  border: 1px solid rgba(148, 163, 184, 0.22);
  color: #e6edf3;
  font-family: var(--font-sans, 'Inter', system-ui, sans-serif);
}
.mhc-mode-compact {
  padding: 12px 14px;
  gap: 10px;
}
.mhc-browser-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.mhc-match-strip {
  display: flex;
  align-items: center;
  gap: 6px;
  overflow-x: auto;
  flex: 1 1 auto;
  padding-bottom: 2px;
}
.mhc-match-pill,
.mhc-refresh-btn,
.mhc-layer-tab,
.mhc-smooth-btn,
.mhc-details-toggle,
.mhc-copy-btn {
  cursor: pointer;
  font-family: var(--font-mono, 'JetBrains Mono', monospace);
  font-size: 11px;
  font-weight: 700;
  border-radius: 7px;
  border: 1px solid rgba(148, 163, 184, 0.24);
  background: rgba(255, 255, 255, 0.045);
  color: #cbd5e1;
  padding: 5px 10px;
  white-space: nowrap;
}
.mhc-match-pill.active,
.mhc-layer-tab.active,
.mhc-smooth-btn.active {
  border-color: #39d353;
  background: rgba(57, 211, 83, 0.16);
  color: #d6ffe0;
}
.mhc-copy-btn {
  border-color: rgba(56, 189, 248, 0.48);
  color: #bae6fd;
}
.mhc-copy-btn.copied {
  border-color: #39d353;
  background: rgba(57, 211, 83, 0.22);
  color: #d6ffe0;
}
.mhc-status {
  padding: 18px 14px;
  border-radius: 10px;
  border: 1px dashed rgba(148, 163, 184, 0.25);
  font-family: var(--font-mono, 'JetBrains Mono', monospace);
  font-size: 12px;
  color: #94a3b8;
  text-align: center;
}
.mhc-status-error {
  border-color: rgba(255, 79, 94, 0.5);
  color: #fda4af;
}
.mhc-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  padding-bottom: 10px;
  border-bottom: 1px solid rgba(148, 163, 184, 0.16);
}
.mhc-title-block {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.mhc-map-title {
  margin: 0;
  font-size: 16px;
  font-weight: 800;
  color: #f8fafc;
  overflow-wrap: anywhere;
}
.mhc-badges {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-family: var(--font-mono, 'JetBrains Mono', monospace);
  font-size: 10.5px;
}
.mhc-mode-badge,
.mhc-scrim-badge {
  padding: 2px 7px;
  border-radius: 999px;
  font-weight: 800;
  border: 1px solid rgba(56, 189, 248, 0.45);
  background: rgba(56, 189, 248, 0.14);
  color: #bae6fd;
}
.mhc-scrim-badge {
  border-color: rgba(250, 204, 21, 0.5);
  background: rgba(250, 204, 21, 0.14);
  color: #fef08a;
}
.mhc-duration {
  color: #94a3b8;
}
.mhc-header-right {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
.mhc-score-strip {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding: 4px 8px;
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.04);
  border: 1px solid rgba(148, 163, 184, 0.16);
}
.mhc-score-pill {
  font-family: var(--font-mono, 'JetBrains Mono', monospace);
  font-size: 11.5px;
  font-weight: 800;
  padding: 2px 6px;
  border-radius: 5px;
  background: rgba(255, 255, 255, 0.05);
}
.mhc-body {
  display: grid;
  grid-template-columns: 272px minmax(0, 1fr);
  gap: 14px;
  align-items: start;
}
.mhc-heatmap-col {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.mhc-layer-tabs {
  display: grid;
  grid-template-columns: 1.15fr 1fr 1fr;
  gap: 4px;
}
.mhc-layer-tab {
  white-space: normal;
  padding: 4px 2px;
  font-size: 10px;
  text-align: center;
}
.mhc-canvas-wrap {
  width: 256px;
  max-width: 100%;
  height: 256px;
  aspect-ratio: 1 / 1;
  border-radius: 10px;
  overflow: hidden;
  border: 1px solid rgba(148, 163, 184, 0.25);
  background: #0a1019;
}
.mhc-canvas {
  display: block;
  width: 100%;
  height: 100%;
}
.mhc-heatmap-controls {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-family: var(--font-mono, 'JetBrains Mono', monospace);
  font-size: 10px;
  color: #94a3b8;
}
.mhc-bounds-legend {
  font-family: var(--font-mono, 'JetBrains Mono', monospace);
  font-size: 10px;
  color: #64748b;
}
.mhc-stats-col {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}
.mhc-section-label {
  font-family: var(--font-mono, 'JetBrains Mono', monospace);
  font-size: 10px;
  font-weight: 800;
  letter-spacing: 0.1em;
  color: #94a3b8;
  text-transform: uppercase;
  margin-bottom: 4px;
}
.mhc-mvp-card {
  padding: 9px 11px;
  border-radius: 9px;
  background: rgba(57, 211, 83, 0.08);
  border: 1px solid rgba(57, 211, 83, 0.34);
}
.mhc-mvp-name {
  font-size: 14px;
  font-weight: 800;
  color: #f8fafc;
}
.mhc-mvp-stats {
  font-family: var(--font-mono, 'JetBrains Mono', monospace);
  font-size: 11px;
  color: #bbf7d0;
  margin-top: 2px;
}
.mhc-player-table {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.mhc-player-row {
  display: grid;
  grid-template-columns: minmax(90px, 1.2fr) 54px 52px minmax(72px, 1fr) 74px;
  align-items: center;
  gap: 6px;
  padding: 5px 8px;
  border-radius: 6px;
  background: rgba(255, 255, 255, 0.035);
  font-family: var(--font-mono, 'JetBrains Mono', monospace);
  font-size: 11px;
}
.mhc-player-head {
  background: transparent;
  color: #64748b;
  font-size: 10px;
  font-weight: 700;
  padding: 2px 8px;
}
.mhc-player-name {
  font-weight: 700;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mhc-hitzone-bar {
  display: flex;
  width: 100%;
  height: 7px;
  border-radius: 999px;
  overflow: hidden;
  background: rgba(255, 255, 255, 0.09);
}
.mhc-hz-head { background: #ff4f5e; height: 100%; }
.mhc-hz-torso { background: #38bdf8; height: 100%; }
.mhc-hz-arm { background: #facc15; height: 100%; }
.mhc-hz-leg { background: #4ade80; height: 100%; }
.mhc-marker-badge {
  font-size: 10px;
  padding: 2px 6px;
  border-radius: 5px;
  background: rgba(255, 255, 255, 0.07);
  color: #cbd5e1;
  text-align: center;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mhc-highlights-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.mhc-highlight-item {
  display: flex;
  align-items: baseline;
  gap: 7px;
  padding: 5px 8px;
  border-radius: 6px;
  background: rgba(255, 255, 255, 0.035);
  font-size: 11.5px;
}
.mhc-hl-time {
  font-family: var(--font-mono, 'JetBrains Mono', monospace);
  font-size: 10.5px;
  color: #38bdf8;
  flex-shrink: 0;
}
.mhc-hl-kind {
  font-family: var(--font-mono, 'JetBrains Mono', monospace);
  font-size: 10px;
  font-weight: 800;
  color: #fde047;
  flex-shrink: 0;
}
.mhc-hl-text {
  color: #cbd5e1;
  min-width: 0;
}
.mhc-highlight-item:has(.field-medal) { align-items: center; }
.mhc-highlight-item .field-medal { width: 30px; }
.mhc-highlight-item:has(.field-medal) .mhc-hl-kind { max-width: 24%; overflow-wrap: anywhere; }
.mhc-highlight-item.mhc-featured { background: #a4fc360d; box-shadow: inset 2px 0 #a4fc36; }
/* During a vote the plays and share controls fit above the map choices.
   The detailed heatmap uses the vote card's single scroll area. */
.postmatch-heatmap-mount:has(.mhc-spotlights) { max-height: none; overflow: visible; }
.mhc-mode-compact:has(.mhc-spotlights) .mhc-header { border: 0; padding: 0; }
.mhc-mode-compact:has(.mhc-spotlights) .mhc-title-block { flex: 1 1 230px; }
.mhc-mode-compact:has(.mhc-spotlights) .mhc-map-title {
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-size: 14px;
}
.mhc-mode-compact:has(.mhc-spotlights) .mhc-score-strip,
.mhc-mode-compact:has(.mhc-body[hidden]) .mhc-map-summary,
.mhc-body[hidden] { display: none; }
.mhc-details-toggle:hover, .mhc-details-toggle[aria-expanded=true] { color: #b3ff66; border-color: currentColor; }
.mhc-spotlights { display: grid; grid-template-columns: repeat(auto-fit,minmax(min(100%,260px),1fr)); gap: 8px; }
.mhc-spotlights .mhc-featured {
  display: grid; grid-template-columns: auto minmax(0,1fr) auto; gap: 2px 8px;
  padding: 7px 10px; box-shadow: none; background: #ffffff09; overflow-wrap: anywhere;
}
.mhc-spotlights .field-medal { grid-column: 1; grid-row: 1 / 3; width: 38px; }
.mhc-spotlights .mhc-featured .mhc-hl-kind { grid-column: 2; grid-row: 1; max-width: none; font: 800 13px var(--font-sans); }
.mhc-spotlights .mhc-hl-time { grid-column: 3; grid-row: 1; color: #aab9c7; }
.mhc-spotlights .mhc-hl-text { grid-column: 2 / -1; grid-row: 2; font-size: 12px; }
.mhc-map-summary {
  font-family: var(--font-mono, 'JetBrains Mono', monospace);
  font-size: 10.5px;
  color: #94a3b8;
}
.mhc-weapons {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.mhc-weapon-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.mhc-weapon-row {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 6px 8px;
  border-radius: 7px;
  background: rgba(255, 255, 255, 0.035);
  border: 1px solid rgba(148, 163, 184, 0.12);
}
.mhc-weapon-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px;
  font-family: var(--font-mono, 'JetBrains Mono', monospace);
  font-size: 11px;
}
.mhc-weapon-name {
  font-weight: 800;
  color: #f8fafc;
}
.mhc-weapon-meta {
  font-size: 10.5px;
  color: #94a3b8;
}
.mhc-weapon-track {
  width: 100%;
  height: 5px;
  border-radius: 999px;
  overflow: hidden;
  background: rgba(255, 255, 255, 0.09);
}
.mhc-weapon-fill {
  height: 100%;
  border-radius: 999px;
  background: linear-gradient(90deg, #38bdf8, #39d353);
}
@media (max-width: 1280px) {
  .mhc-root {
    padding: 12px 13px;
    gap: 10px;
  }
  .mhc-body {
    grid-template-columns: 232px minmax(0, 1fr);
    gap: 12px;
  }
  .mhc-canvas-wrap {
    width: 224px;
    height: 224px;
  }
  .mhc-player-row {
    grid-template-columns: minmax(76px, 1.15fr) 46px 44px minmax(60px, 1fr) 64px;
    gap: 5px;
    font-size: 10.5px;
    padding: 4px 6px;
  }
}
.mhc-permalink-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-bottom: 8px;
  border-bottom: 1px solid rgba(148, 163, 184, 0.16);
}
.mhc-permalink-kicker {
  font-family: var(--font-mono, 'JetBrains Mono', monospace);
  font-size: 10.5px;
  font-weight: 800;
  letter-spacing: 0.1em;
  color: #38bdf8;
  text-transform: uppercase;
}
.mhc-close-btn,
.mhc-copy-link-btn {
  cursor: pointer;
  font-family: var(--font-mono, 'JetBrains Mono', monospace);
  font-size: 11px;
  font-weight: 700;
  border-radius: 7px;
  border: 1px solid rgba(148, 163, 184, 0.28);
  background: rgba(255, 255, 255, 0.055);
  color: #e6edf3;
  padding: 5px 10px;
  white-space: nowrap;
}
.mhc-close-btn {
  border-color: rgba(57, 211, 83, 0.6);
  background: rgba(57, 211, 83, 0.16);
  color: #d6ffe0;
}
.mhc-copy-link-btn.copied {
  border-color: #39d353;
  background: rgba(57, 211, 83, 0.22);
  color: #d6ffe0;
}
.alb-root {
  box-sizing: border-box;
  max-width: 100%;
  overflow-x: hidden;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px 16px;
  border-radius: 12px;
  background: rgba(10, 15, 24, 0.94);
  border: 1px solid rgba(148, 163, 184, 0.22);
  color: #e6edf3;
  font-family: var(--font-sans, 'Inter', system-ui, sans-serif);
}
.alb-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}
.alb-title {
  margin: 0;
  font-size: 15px;
  font-weight: 800;
  color: #f8fafc;
}
.alb-meta {
  font-family: var(--font-mono, 'JetBrains Mono', monospace);
  font-size: 10.5px;
  color: #94a3b8;
}
.alb-controls {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.alb-map-select,
.alb-map-pill,
.alb-refresh-btn,
.alb-tab {
  cursor: pointer;
  font-family: var(--font-mono, 'JetBrains Mono', monospace);
  font-size: 11px;
  font-weight: 700;
  border-radius: 7px;
  border: 1px solid rgba(148, 163, 184, 0.24);
  background: rgba(255, 255, 255, 0.045);
  color: #cbd5e1;
  padding: 5px 9px;
}
.alb-map-select {
  background: #0f1622;
}
.alb-map-pill.active,
.alb-tab.active {
  border-color: #39d353;
  background: rgba(57, 211, 83, 0.16);
  color: #d6ffe0;
}
.alb-tabs {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 5px;
}
.alb-tab {
  text-align: center;
  padding: 6px 4px;
}
.alb-status {
  padding: 16px 12px;
  border-radius: 9px;
  border: 1px dashed rgba(148, 163, 184, 0.24);
  font-family: var(--font-mono, 'JetBrains Mono', monospace);
  font-size: 11.5px;
  color: #94a3b8;
  text-align: center;
}
.alb-status-error {
  border-color: rgba(255, 79, 94, 0.5);
  color: #fda4af;
}
.alb-table {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.alb-row {
  display: grid;
  grid-template-columns: 34px minmax(92px, 1.3fr) 72px 62px 54px 48px 78px;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  border-radius: 6px;
  background: rgba(255, 255, 255, 0.035);
  font-family: var(--font-mono, 'JetBrains Mono', monospace);
  font-size: 11px;
}
.alb-head {
  background: transparent;
  color: #64748b;
  font-size: 10px;
  font-weight: 700;
  padding: 2px 8px;
}
.alb-rank {
  color: #38bdf8;
  font-weight: 800;
}
.alb-name {
  font-weight: 700;
  color: #f8fafc;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.alb-primary {
  color: #4ade80;
  font-weight: 800;
}
.alb-marker {
  font-size: 10px;
  padding: 2px 5px;
  border-radius: 5px;
  background: rgba(255, 255, 255, 0.07);
  color: #cbd5e1;
  text-align: center;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
@media (max-width: 768px) {
  .mhc-browser-bar {
    flex-wrap: wrap;
  }
  .mhc-header {
    flex-direction: column;
    align-items: flex-start;
  }
  /* The desktop flex basis reserves horizontal space for the map name.
     In a column it would leave a 230px gap above the recap actions. */
  .mhc-mode-compact:has(.mhc-spotlights) .mhc-title-block {
    flex: none;
    width: 100%;
  }
  .mhc-mode-compact .mhc-header-right { max-width: 100%; }
  .mhc-body {
    grid-template-columns: 1fr;
  }
  .mhc-canvas-wrap {
    width: min(256px, 100%);
    height: auto;
    margin: 0 auto;
  }
  .mhc-player-row {
    grid-template-columns: minmax(72px, 1.2fr) 44px 40px minmax(52px, 1fr);
  }
  .mhc-player-row > :nth-child(5) {
    display: none;
  }
  .alb-tabs {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .alb-row {
    grid-template-columns: 28px minmax(78px, 1.3fr) 62px 52px 46px;
    gap: 4px;
    font-size: 10.5px;
  }
  .alb-row > :nth-child(6),
  .alb-row > :nth-child(7) {
    display: none;
  }
}
`;

function injectDefaultMhcStyles(): void {
  if (typeof document === 'undefined' || !document.head) return;
  if (typeof document.getElementById === 'function' && document.getElementById(MHC_STYLE_ELEMENT_ID)) {
    return;
  }
  const style = document.createElement('style');
  style.id = MHC_STYLE_ELEMENT_ID;
  style.textContent = MHC_DEFAULT_CSS;
  document.head.appendChild(style);
}

/**
 * In-Browser Post-Match `32×32` Overhead Heatmap & Accuracy Breakdown Card Controller.
 *
 * - Supports `'browser'` mode (Recent Matches Browser with horizontal pills, refresh, loading/error states)
 *   and `'compact'` mode (Post-Match Intermission Card rendering a single `ClientRecentMatchRecord` directly).
 * - 100% XSS-safe (strictly `document.createElement` + `textContent`), zero GPU blur filters,
 *   zero server imports, and full Node/headless safety.
 */
export class MatchHeatmapCardController {
  private readonly host: HTMLElement | null;
  private readonly options: MatchHeatmapCardOptions;
  private readonly mode: MatchHeatmapCardMode;
  private readonly endpoint: string;
  private readonly fetchTimeoutMs: number;
  private readonly maxPlayersShown: number;
  private expandedMatchId: string | null = null;

  private layer: HeatmapLayerId;
  private smooth: boolean;
  private loading = false;
  private error: string | null = null;
  private matches: ClientRecentMatchRecord[] = [];
  private selectedIndex = 0;
  private destroyed = false;

  private rootEl: HTMLElement | null = null;
  private copyBtnEl: HTMLButtonElement | null = null;
  private copyLinkBtnEl: HTMLButtonElement | null = null;
  private copyResetTimer: ReturnType<typeof setTimeout> | null = null;
  private copyLinkResetTimer: ReturnType<typeof setTimeout> | null = null;
  private activeFetchAbort: AbortController | null = null;
  private activeFetchTimer: ReturnType<typeof setTimeout> | null = null;
  private activeFetchSeq = 0;
  private readonly cleanups: (() => void)[] = [];

  constructor(host: HTMLElement | null, options: MatchHeatmapCardOptions = {}) {
    this.host = host;
    this.options = options;
    this.mode = options.mode ?? 'browser';
    this.layer = options.initialLayer ?? 'eliminations';
    this.smooth = Boolean(options.smooth);
    this.endpoint = options.endpoint ?? '/api/matches/recent';
    this.fetchTimeoutMs =
      typeof options.fetchTimeoutMs === 'number' && Number.isFinite(options.fetchTimeoutMs)
        ? Math.max(50, Math.round(options.fetchTimeoutMs))
        : DEFAULT_FETCH_TIMEOUT_MS;
    this.maxPlayersShown = Math.max(1, Math.min(16, Math.round(options.maxPlayersShown ?? 8)));

    if (options.injectStyles !== false) {
      injectDefaultMhcStyles();
    }

    if (this.host && typeof document !== 'undefined') {
      this.rootEl = document.createElement('div');
      this.rootEl.className = `mhc-root mhc-mode-${this.mode}`;
      this.host.textContent = '';
      this.host.appendChild(this.rootEl);
      this.renderDom();
    }
  }

  private clearListeners(): void {
    for (let i = 0; i < this.cleanups.length; i++) {
      this.cleanups[i]();
    }
    this.cleanups.length = 0;
  }

  private listen(
    el: { addEventListener: (t: string, fn: (ev: unknown) => void) => void; removeEventListener: (t: string, fn: (ev: unknown) => void) => void },
    type: string,
    fn: (ev: unknown) => void,
  ): void {
    el.addEventListener(type, fn);
    this.cleanups.push(() => el.removeEventListener(type, fn));
  }

  getState(): MatchHeatmapCardState {
    const selected = this.getSelectedMatch();
    return {
      mode: this.mode,
      layer: this.layer,
      smooth: this.smooth,
      loading: this.loading,
      error: this.error,
      matchesCount: this.matches.length,
      selectedIndex: this.matches.length > 0 ? this.selectedIndex : -1,
      selectedMatchId: selected ? selected.matchId : null,
    };
  }

  getSelectedMatch(): ClientRecentMatchRecord | null {
    if (this.matches.length === 0) return null;
    const idx = clamp(this.selectedIndex, 0, this.matches.length - 1);
    return this.matches[idx] ?? null;
  }

  setLayer(layer: HeatmapLayerId): void {
    if (this.destroyed) return;
    if (!HEATMAP_LAYERS.includes(layer)) return;
    if (this.layer === layer) return;
    this.layer = layer;
    this.options.onLayerChange?.(layer);
    this.renderDom();
  }

  setSmooth(smooth: boolean): void {
    if (this.destroyed) return;
    const next = Boolean(smooth);
    if (this.smooth === next) return;
    this.smooth = next;
    this.renderDom();
  }

  setMatches(records: readonly ClientRecentMatchRecord[] | unknown): void {
    if (this.destroyed) return;
    this.loading = false;
    this.error = null;
    const normalized: ClientRecentMatchRecord[] = [];
    if (Array.isArray(records)) {
      for (let i = 0; i < records.length; i++) {
        const clean = normalizeRecentMatchRecord(records[i]);
        if (clean) normalized.push(clean);
      }
    }
    this.matches = normalized;
    this.selectedIndex = 0;
    this.renderDom();
  }

  renderMatch(record: ClientRecentMatchRecord | null | unknown): void {
    if (this.destroyed) return;
    this.loading = false;
    this.error = null;
    const clean = record ? normalizeRecentMatchRecord(record) : null;
    this.matches = clean ? [clean] : [];
    this.selectedIndex = 0;
    this.renderDom();
  }

  selectMatch(indexOrId: number | string): boolean {
    if (this.destroyed || this.matches.length === 0) return false;
    let nextIdx = -1;
    if (typeof indexOrId === 'number') {
      if (Number.isInteger(indexOrId) && indexOrId >= 0 && indexOrId < this.matches.length) {
        nextIdx = indexOrId;
      }
    } else if (typeof indexOrId === 'string') {
      for (let i = 0; i < this.matches.length; i++) {
        if (this.matches[i].matchId === indexOrId) {
          nextIdx = i;
          break;
        }
      }
    }
    if (nextIdx < 0) return false;
    this.selectedIndex = nextIdx;
    const match = this.matches[nextIdx];
    this.options.onSelectMatch?.(match);
    this.renderDom();
    return true;
  }

  private cancelPendingFetch(): void {
    if (this.activeFetchTimer !== null) {
      clearTimeout(this.activeFetchTimer);
      this.activeFetchTimer = null;
    }
    if (this.activeFetchAbort) {
      try {
        this.activeFetchAbort.abort();
      } catch {
        // Ignore abort errors in minimal environments
      }
      this.activeFetchAbort = null;
    }
  }

  async fetchRecentMatches(
    endpoint = this.endpoint,
    fetchImpl?: typeof fetch,
  ): Promise<ClientRecentMatchRecord[]> {
    if (this.destroyed) return [];
    const fn = fetchImpl ?? this.options.fetchImpl ?? globalThis.fetch;
    if (typeof fn !== 'function') {
      this.loading = false;
      this.error = 'Fetch API unavailable in this environment.';
      this.renderDom();
      return [];
    }

    this.cancelPendingFetch();
    const seq = ++this.activeFetchSeq;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    this.activeFetchAbort = controller;

    this.loading = true;
    this.error = null;
    this.renderDom();

    let timedOut = false;
    try {
      const fetchPromise = Promise.resolve().then(() =>
        fn(endpoint, {
          headers: { Accept: 'application/json' },
          ...(controller ? { signal: controller.signal } : {}),
        }),
      );
      // Prevent late unhandled rejections if AbortController rejects after timeout wins the race
      fetchPromise.catch(() => undefined);
      const timeoutPromise = new Promise<never>((_, reject) => {
        this.activeFetchTimer = setTimeout(() => {
          timedOut = true;
          try {
            controller?.abort();
          } catch {
            // Ignore abort error
          }
          reject(new Error('Request timed out while loading recent matches.'));
        }, this.fetchTimeoutMs);
      });

      const resp = await Promise.race([fetchPromise, timeoutPromise]);
      if (this.destroyed || seq !== this.activeFetchSeq) return [];
      if (!resp || !resp.ok) {
        const statusCode = resp ? resp.status : 0;
        this.loading = false;
        this.error = `Unable to load recent matches (HTTP ${statusCode}).`;
        this.matches = [];
        this.renderDom();
        return [];
      }

      let data: Partial<RecentMatchesApiResponse> | null = null;
      try {
        data = (await resp.json()) as Partial<RecentMatchesApiResponse>;
      } catch {
        this.loading = false;
        this.error = 'Invalid JSON received from recent matches endpoint.';
        this.matches = [];
        this.renderDom();
        return [];
      }

      if (this.destroyed || seq !== this.activeFetchSeq) return [];
      const normalized: ClientRecentMatchRecord[] = [];
      if (data && Array.isArray(data.matches)) {
        for (let i = 0; i < data.matches.length; i++) {
          const clean = normalizeRecentMatchRecord(data.matches[i]);
          if (clean) normalized.push(clean);
        }
      }
      this.loading = false;
      this.error = null;
      this.matches = normalized;
      this.selectedIndex = 0;
      this.renderDom();
      return this.matches.slice();
    } catch (err) {
      if (this.destroyed || seq !== this.activeFetchSeq) return [];
      this.loading = false;
      this.error = timedOut
        ? 'Request timed out while loading recent matches.'
        : err instanceof Error && err.message
          ? err.message
          : 'Failed to load recent matches.';
      this.matches = [];
      this.renderDom();
      return [];
    } finally {
      if (seq === this.activeFetchSeq) {
        if (this.activeFetchTimer !== null) {
          clearTimeout(this.activeFetchTimer);
          this.activeFetchTimer = null;
        }
        if (this.activeFetchAbort === controller) {
          this.activeFetchAbort = null;
        }
      }
    }
  }

  async copyCurrentRecap(): Promise<{ ok: boolean; text: string }> {
    const match = this.getSelectedMatch();
    if (!match || this.destroyed) return { ok: false, text: '' };
    const text = buildClipboardRecapText(match);
    let ok = false;

    try {
      if (this.options.clipboardWrite) {
        await this.options.clipboardWrite(text);
        ok = true;
      } else if (
        typeof navigator !== 'undefined' &&
        navigator.clipboard &&
        typeof navigator.clipboard.writeText === 'function'
      ) {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch {
      ok = false;
    }

    this.options.onCopyRecap?.(match, text);

    if (this.copyBtnEl && !this.destroyed) {
      this.copyBtnEl.textContent = ok ? 'Recap Copied!' : 'Recap Ready';
      this.copyBtnEl.classList.add('copied');
      if (this.copyResetTimer !== null) {
        clearTimeout(this.copyResetTimer);
      }
      this.copyResetTimer = setTimeout(() => {
        this.copyResetTimer = null;
        if (this.copyBtnEl && !this.destroyed) {
          this.copyBtnEl.textContent = 'Copy Discord Recap';
          this.copyBtnEl.classList.remove('copied');
        }
      }, 1800);
    }

    return { ok, text };
  }

  async fetchMatchById(
    matchId: string,
    baseUrl = '/api/matches',
    fetchImpl?: typeof fetch,
  ): Promise<ClientRecentMatchRecord | null> {
    if (this.destroyed) return null;
    const cleanId = typeof matchId === 'string' ? matchId.trim() : '';
    if (!isSafeMatchId(cleanId)) {
      this.loading = false;
      this.error = 'Invalid match ID.';
      this.matches = [];
      this.renderDom();
      return null;
    }

    const fn = fetchImpl ?? this.options.fetchImpl ?? globalThis.fetch;
    if (typeof fn !== 'function') {
      this.loading = false;
      this.error = 'Fetch API unavailable in this environment.';
      this.matches = [];
      this.renderDom();
      return null;
    }

    this.cancelPendingFetch();
    const seq = ++this.activeFetchSeq;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    this.activeFetchAbort = controller;

    this.loading = true;
    this.error = null;
    this.renderDom();

    const cleanBase = baseUrl.replace(/\/+$/, '') || '/api/matches';
    const url = `${cleanBase}/${encodeURIComponent(cleanId)}`;
    let timedOut = false;

    try {
      const fetchPromise = Promise.resolve().then(() =>
        fn(url, {
          headers: { Accept: 'application/json' },
          ...(controller ? { signal: controller.signal } : {}),
        }),
      );
      fetchPromise.catch(() => undefined);
      const timeoutPromise = new Promise<never>((_, reject) => {
        this.activeFetchTimer = setTimeout(() => {
          timedOut = true;
          try {
            controller?.abort();
          } catch {
            // Ignore abort error
          }
          reject(new Error('Request timed out while loading match.'));
        }, this.fetchTimeoutMs);
      });

      const resp = await Promise.race([fetchPromise, timeoutPromise]);
      if (this.destroyed || seq !== this.activeFetchSeq) return null;
      if (!resp || resp.status === 404) {
        this.loading = false;
        this.error = 'Match not found.';
        this.matches = [];
        this.renderDom();
        return null;
      }
      if (resp.status === 400) {
        this.loading = false;
        this.error = 'Invalid match ID.';
        this.matches = [];
        this.renderDom();
        return null;
      }
      if (!resp.ok) {
        this.loading = false;
        this.error = `Unable to load match (HTTP ${resp.status}).`;
        this.matches = [];
        this.renderDom();
        return null;
      }

      let data: Partial<SingleMatchApiResponse> | null = null;
      try {
        data = (await resp.json()) as Partial<SingleMatchApiResponse>;
      } catch {
        this.loading = false;
        this.error = 'Invalid JSON received from match endpoint.';
        this.matches = [];
        this.renderDom();
        return null;
      }

      if (this.destroyed || seq !== this.activeFetchSeq) return null;
      const rawCandidate =
        data && typeof data === 'object' && 'match' in data ? data.match : data;
      const clean = normalizeRecentMatchRecord(rawCandidate);
      if (!clean) {
        this.loading = false;
        this.error = 'Match not found.';
        this.matches = [];
        this.renderDom();
        return null;
      }

      this.loading = false;
      this.error = null;
      this.matches = [clean];
      this.selectedIndex = 0;
      this.renderDom();
      return clean;
    } catch (err) {
      if (this.destroyed || seq !== this.activeFetchSeq) return null;
      this.loading = false;
      this.error = timedOut
        ? 'Request timed out while loading match.'
        : err instanceof Error && err.message
          ? err.message
          : 'Failed to load match.';
      this.matches = [];
      this.renderDom();
      return null;
    } finally {
      if (seq === this.activeFetchSeq) {
        if (this.activeFetchTimer !== null) {
          clearTimeout(this.activeFetchTimer);
          this.activeFetchTimer = null;
        }
        if (this.activeFetchAbort === controller) {
          this.activeFetchAbort = null;
        }
      }
    }
  }

  async copyCurrentMatchLink(): Promise<{ ok: boolean; url: string }> {
    const match = this.getSelectedMatch();
    if (!match || this.destroyed) return { ok: false, url: '' };
    const url = buildMatchShareUrl(match.matchId, this.options.baseOriginOrUrl);
    if (!url) return { ok: false, url: '' };

    let ok = false;
    try {
      if (this.options.clipboardWrite) {
        await this.options.clipboardWrite(url);
        ok = true;
      } else if (
        typeof navigator !== 'undefined' &&
        navigator.clipboard &&
        typeof navigator.clipboard.writeText === 'function'
      ) {
        await navigator.clipboard.writeText(url);
        ok = true;
      }
    } catch {
      ok = false;
    }

    this.options.onCopyMatchLink?.(match, url);

    if (this.copyLinkBtnEl && !this.destroyed) {
      this.copyLinkBtnEl.textContent = ok ? 'Link Copied!' : 'Link Ready';
      this.copyLinkBtnEl.classList.add('copied');
      if (this.copyLinkResetTimer !== null) {
        clearTimeout(this.copyLinkResetTimer);
      }
      this.copyLinkResetTimer = setTimeout(() => {
        this.copyLinkResetTimer = null;
        if (this.copyLinkBtnEl && !this.destroyed) {
          this.copyLinkBtnEl.textContent = 'Copy Match Link';
          this.copyLinkBtnEl.classList.remove('copied');
        }
      }, 1800);
    }

    return { ok, url };
  }

  private renderDom(): void {
    if (!this.rootEl || typeof document === 'undefined' || this.destroyed) return;
    this.clearListeners();
    this.copyBtnEl = null;
    this.copyLinkBtnEl = null;
    this.rootEl.textContent = '';

    // 0. Permalink Mode Top Bar (always visible so Close / Play Now works even on 404 or loading!)
    if (this.mode === 'permalink') {
      const pBar = document.createElement('div');
      pBar.className = 'mhc-permalink-bar';

      const kicker = document.createElement('span');
      kicker.className = 'mhc-permalink-kicker';
      kicker.textContent = 'DP3: Repainted · Match Report';

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'mhc-close-btn';
      closeBtn.textContent = 'Close / Play Now';
      this.listen(closeBtn, 'click', () => {
        this.options.onClose?.();
      });

      pBar.appendChild(kicker);
      pBar.appendChild(closeBtn);
      this.rootEl.appendChild(pBar);
    }

    // 1. Optional Recent Matches Browser Strip
    if (this.mode === 'browser') {
      const bar = document.createElement('div');
      bar.className = 'mhc-browser-bar';

      const strip = document.createElement('div');
      strip.className = 'mhc-match-strip';
      for (let i = 0; i < this.matches.length; i++) {
        const m = this.matches[i];
        const pill = document.createElement('button');
        pill.type = 'button';
        pill.className = i === this.selectedIndex ? 'mhc-match-pill active' : 'mhc-match-pill';
        pill.dataset.matchId = m.matchId;
        pill.textContent = `${m.mapName} · ${m.mode.toUpperCase()} · ${formatShortScore(m)} · ${formatTimeAgo(m.endedAtMs)}`;
        const idx = i;
        this.listen(pill, 'click', () => {
          this.selectMatch(idx);
        });
        strip.appendChild(pill);
      }

      const refreshBtn = document.createElement('button');
      refreshBtn.type = 'button';
      refreshBtn.className = 'mhc-refresh-btn';
      refreshBtn.textContent = this.loading ? 'Loading...' : 'Refresh';
      refreshBtn.disabled = this.loading;
      this.listen(refreshBtn, 'click', () => {
        void this.fetchRecentMatches();
      });

      bar.appendChild(strip);
      bar.appendChild(refreshBtn);
      this.rootEl.appendChild(bar);
    }

    // 2. Graceful Loading / Error / Empty States
    if (this.loading) {
      const st = document.createElement('div');
      st.className = 'mhc-status mhc-status-loading';
      st.textContent = 'Loading recent match analytics...';
      this.rootEl.appendChild(st);
      return;
    }

    if (this.error) {
      const st = document.createElement('div');
      st.className = 'mhc-status mhc-status-error';
      st.textContent = this.error;
      this.rootEl.appendChild(st);
      return;
    }

    const match = this.getSelectedMatch();
    if (!match) {
      const st = document.createElement('div');
      st.className = 'mhc-status mhc-status-empty';
      st.textContent = 'No completed matches recorded yet. Finish a match to inspect its 32×32 overhead heatmap and accuracy breakdown.';
      this.rootEl.appendChild(st);
      return;
    }

    // 3. Header: Map Title, Mode/Scrim Badges, 2/4-Team Score Pills, Copy Discord Recap
    const header = document.createElement('div');
    header.className = 'mhc-header';

    const titleBlock = document.createElement('div');
    titleBlock.className = 'mhc-title-block';

    const mapTitle = document.createElement('h3');
    mapTitle.className = 'mhc-map-title';
    mapTitle.textContent = match.mapTitle || match.mapName;
    titleBlock.appendChild(mapTitle);

    const badges = document.createElement('div');
    badges.className = 'mhc-badges';

    const modeBadge = document.createElement('span');
    modeBadge.className = 'mhc-mode-badge';
    modeBadge.textContent = match.mode.toUpperCase();
    badges.appendChild(modeBadge);

    if (match.scrimSlug) {
      const scrimBadge = document.createElement('span');
      scrimBadge.className = 'mhc-scrim-badge';
      scrimBadge.textContent = `Scrim /${match.scrimSlug}`;
      badges.appendChild(scrimBadge);
    }

    const durEl = document.createElement('span');
    durEl.className = 'mhc-duration';
    durEl.textContent = `${formatMatchDuration(match.durationMs)} · ${match.activeTeamCount}-Team · ${match.roundsPlayed} ${match.roundsPlayed === 1 ? 'Round' : 'Rounds'}`;
    badges.appendChild(durEl);

    titleBlock.appendChild(badges);

    const mapSummary = document.createElement('div');
    mapSummary.className = 'mhc-map-summary';
    mapSummary.textContent = `${match.mapName} · ${match.totals.kills} ${match.totals.kills === 1 ? 'Kill' : 'Kills'} · ${match.totals.captures} ${match.totals.captures === 1 ? 'Cap' : 'Caps'} · ${match.totals.accuracyPct.toFixed(1)}% Accuracy`;
    titleBlock.appendChild(mapSummary);

    const headerRight = document.createElement('div');
    headerRight.className = 'mhc-header-right';

    const scoreStrip = document.createElement('div');
    scoreStrip.className = 'mhc-score-strip';
    const teams = getActiveTeams(match);
    for (let i = 0; i < teams.length; i++) {
      const tid = teams[i];
      const tColor = resolveTeamColorSafe(match, tid);
      const pill = document.createElement('span');
      pill.className = 'mhc-score-pill';
      pill.style.color = TEAM_CSS_HEX[tColor] ?? '#e6edf3';
      pill.textContent = `${tColor.toUpperCase()} ${getTeamScore(match.scores, tid)}`;
      scoreStrip.appendChild(pill);
    }
    headerRight.appendChild(scoreStrip);

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'mhc-copy-btn';
    copyBtn.textContent = 'Copy Discord Recap';
    copyBtn.title = 'Copy match recap for Discord';
    this.listen(copyBtn, 'click', () => {
      void this.copyCurrentRecap();
    });
    this.copyBtnEl = copyBtn;
    headerRight.appendChild(copyBtn);

    const copyLinkBtn = document.createElement('button');
    copyLinkBtn.type = 'button';
    copyLinkBtn.className = 'mhc-copy-link-btn';
    copyLinkBtn.textContent = 'Copy Match Link';
    copyLinkBtn.title = 'Copy permanent match link';
    copyLinkBtn.disabled = !isSafeMatchId(match.matchId);
    this.listen(copyLinkBtn, 'click', () => {
      void this.copyCurrentMatchLink();
    });
    this.copyLinkBtnEl = copyLinkBtn;
    headerRight.appendChild(copyLinkBtn);

    header.appendChild(titleBlock);
    header.appendChild(headerRight);
    this.rootEl.appendChild(header);

    // 4. Body Grid: Left 32×32 Overhead Heatmap, Right MVP + Player Table + Highlights
    const body = document.createElement('div');
    body.className = 'mhc-body';
    let spotlights: HTMLElement | undefined;
    if (this.mode === 'compact' && match.highlights.some(h => h.spotlight && h.medal)) {
      spotlights = document.createElement('div');
      spotlights.className = 'mhc-spotlights';
      this.rootEl.appendChild(spotlights);
      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'mhc-details-toggle';
      const setExpanded = (open: boolean) => {
        this.expandedMatchId = open ? match.matchId : null;
        body.hidden = !open;
        toggle.setAttribute('aria-expanded', String(open));
        toggle.textContent = open ? 'Hide stats' : 'Stats & heatmap';
      };
      setExpanded(this.expandedMatchId === match.matchId);
      this.listen(toggle, 'click', () => setExpanded(body.hidden));
      headerRight.appendChild(toggle);
    }

    // --- Left Column: Canvas2D Overhead Heatmap ---
    const heatmapCol = document.createElement('div');
    heatmapCol.className = 'mhc-heatmap-col';

    const layerTabs = document.createElement('div');
    layerTabs.className = 'mhc-layer-tabs';
    for (let i = 0; i < HEATMAP_LAYERS.length; i++) {
      const lid = HEATMAP_LAYERS[i];
      const tabBtn = document.createElement('button');
      tabBtn.type = 'button';
      tabBtn.className = lid === this.layer ? 'mhc-layer-tab active' : 'mhc-layer-tab';
      tabBtn.dataset.layer = lid;
      tabBtn.textContent = HEATMAP_LAYER_LABELS[lid];
      this.listen(tabBtn, 'click', () => {
        this.setLayer(lid);
      });
      layerTabs.appendChild(tabBtn);
    }
    heatmapCol.appendChild(layerTabs);

    const canvasWrap = document.createElement('div');
    canvasWrap.className = 'mhc-canvas-wrap';
    const canvas = document.createElement('canvas') as HTMLCanvasElement;
    canvas.className = 'mhc-canvas';
    canvas.width = 256;
    canvas.height = 256;
    canvasWrap.appendChild(canvas);
    heatmapCol.appendChild(canvasWrap);

    const renderRes = renderHeatmapToCanvas(canvas, match.heatmap, this.layer, {
      smooth: this.smooth,
      showGrid: true,
    });

    const controls = document.createElement('div');
    controls.className = 'mhc-heatmap-controls';

    const smoothBtn = document.createElement('button');
    smoothBtn.type = 'button';
    smoothBtn.className = this.smooth ? 'mhc-smooth-btn active' : 'mhc-smooth-btn';
    smoothBtn.textContent = this.smooth ? 'Smooth: ON' : 'Smooth: OFF';
    this.listen(smoothBtn, 'click', () => {
      this.setSmooth(!this.smooth);
    });

    const peakEl = document.createElement('span');
    peakEl.className = 'mhc-peak-readout';
    peakEl.textContent = `Peak: ${renderRes.peak} · Cells: ${renderRes.nonZeroCells}`;

    controls.appendChild(smoothBtn);
    controls.appendChild(peakEl);
    heatmapCol.appendChild(controls);

    const bounds = match.heatmap.bounds;
    const legend = document.createElement('div');
    legend.className = 'mhc-bounds-legend';
    legend.textContent = `XY: ${Math.round(bounds.minX)}..${Math.round(bounds.maxX)} × ${Math.round(bounds.minY)}..${Math.round(bounds.maxY)} u`;
    heatmapCol.appendChild(legend);

    // --- Right Column: MVP Spotlight, Accuracy & Hit-Zone Breakdown Table, Highlights ---
    const statsCol = document.createElement('div');
    statsCol.className = 'mhc-stats-col';

    // MVP Card
    if (match.mvp) {
      const mvpCard = document.createElement('div');
      mvpCard.className = 'mhc-mvp-card';

      const mvpLabel = document.createElement('div');
      mvpLabel.className = 'mhc-section-label';
      mvpLabel.textContent = 'Match MVP';

      const mvpName = document.createElement('div');
      mvpName.className = 'mhc-mvp-name';
      const mvpTeamColor = resolveTeamColorSafe(match, match.mvp.team);
      mvpName.style.color = TEAM_CSS_HEX[mvpTeamColor] ?? '#f8fafc';
      mvpName.textContent = `${match.mvp.name} [${mvpTeamColor.toUpperCase()}]`;

      const mvpStats = document.createElement('div');
      mvpStats.className = 'mhc-mvp-stats';
      mvpStats.textContent = `${match.mvp.kills} K · ${match.mvp.captures} Caps · ${match.mvp.accuracyPct.toFixed(1)}% Acc · ${match.mvp.bestStreak} Best Streak`;

      mvpCard.appendChild(mvpLabel);
      mvpCard.appendChild(mvpName);
      mvpCard.appendChild(mvpStats);
      statsCol.appendChild(mvpCard);
    }

    // Player Accuracy & Hit-Zone Breakdown Table
    const playersSection = document.createElement('div');
    playersSection.className = 'mhc-players-section';

    const pLabel = document.createElement('div');
    pLabel.className = 'mhc-section-label';
    pLabel.textContent = 'Accuracy & Hit-Zone Breakdown (Head / Torso / Arm / Leg)';
    playersSection.appendChild(pLabel);

    const table = document.createElement('div');
    table.className = 'mhc-player-table';

    const headRow = document.createElement('div');
    headRow.className = 'mhc-player-row mhc-player-head';
    const headers = ['PLAYER', 'K/D', 'ACC', 'HIT ZONES', 'MARKER'];
    for (let i = 0; i < headers.length; i++) {
      const cell = document.createElement('span');
      cell.textContent = headers[i];
      headRow.appendChild(cell);
    }
    table.appendChild(headRow);

    const shownCount = Math.min(this.maxPlayersShown, match.players.length);
    for (let i = 0; i < shownCount; i++) {
      const p = match.players[i];
      const row = document.createElement('div');
      row.className = 'mhc-player-row';

      const nameEl = document.createElement('span');
      nameEl.className = 'mhc-player-name';
      const pColor = resolveTeamColorSafe(match, p.team);
      nameEl.style.color = TEAM_CSS_HEX[pColor] ?? '#e6edf3';
      nameEl.textContent = p.name;

      const kdEl = document.createElement('span');
      kdEl.className = 'mhc-player-kd';
      kdEl.textContent = `${p.kills}/${p.deaths}`;

      const accEl = document.createElement('span');
      accEl.className = 'mhc-player-acc';
      accEl.textContent = `${p.accuracyPct.toFixed(0)}%`;

      const hzPct = computeHitZonePercentages(p.hitZones);
      const bar = document.createElement('div');
      bar.className = 'mhc-hitzone-bar';
      bar.title = `Head ${hzPct.head}% · Torso ${hzPct.torso}% · Arm ${hzPct.arm}% · Leg ${hzPct.leg}%`;
      if (hzPct.total > 0) {
        const segs: [string, number][] = [
          ['mhc-hz-head', hzPct.head],
          ['mhc-hz-torso', hzPct.torso],
          ['mhc-hz-arm', hzPct.arm],
          ['mhc-hz-leg', hzPct.leg],
        ];
        for (let s = 0; s < segs.length; s++) {
          if (segs[s][1] <= 0) continue;
          const seg = document.createElement('span');
          seg.className = segs[s][0];
          seg.style.width = `${segs[s][1]}%`;
          bar.appendChild(seg);
        }
      }

      const markerEl = document.createElement('span');
      markerEl.className = 'mhc-marker-badge';
      markerEl.textContent = p.favoriteMarker
        ? MARKER_PROFILES[p.favoriteMarker]?.name ?? p.favoriteMarker
        : '—';

      row.appendChild(nameEl);
      row.appendChild(kdEl);
      row.appendChild(accEl);
      row.appendChild(bar);
      row.appendChild(markerEl);
      table.appendChild(row);
    }

    playersSection.appendChild(table);
    statsCol.appendChild(playersSection);

    // Per-Weapon Accuracy & Kills Breakdown (gracefully hidden on legacy matches without weapon data!)
    if (match.weaponBreakdown && match.weaponBreakdown.length > 0) {
      const weaponsSection = document.createElement('div');
      weaponsSection.className = 'mhc-weapons';

      const wLabel = document.createElement('div');
      wLabel.className = 'mhc-section-label';
      wLabel.textContent = 'Weapon Breakdown';
      weaponsSection.appendChild(wLabel);

      const wList = document.createElement('div');
      wList.className = 'mhc-weapon-list';

      for (let i = 0; i < match.weaponBreakdown.length; i++) {
        const w = match.weaponBreakdown[i];
        const wRow = document.createElement('div');
        wRow.className = 'mhc-weapon-row';
        wRow.dataset.marker = w.marker;

        const wHead = document.createElement('div');
        wHead.className = 'mhc-weapon-head';

        const wName = document.createElement('span');
        wName.className = 'mhc-weapon-name';
        wName.textContent = w.label || MARKER_PROFILES[w.marker]?.name || w.marker;

        const hsSuffix = w.headshots && w.headshots > 0 ? ` · ${w.headshots} HS` : '';
        const wMeta = document.createElement('span');
        wMeta.className = 'mhc-weapon-meta';
        wMeta.textContent = formatWeaponStats(w) + hsSuffix;

        wHead.appendChild(wName);
        wHead.appendChild(wMeta);

        wRow.appendChild(wHead);
        if (w.accuracyPct !== null) {
          const wTrack = document.createElement('div');
          wTrack.className = 'mhc-weapon-track';
          const wFill = document.createElement('div');
          wFill.className = 'mhc-weapon-fill';
          wFill.style.width = `${Math.round(clamp(w.accuracyPct, 0, 100))}%`;
          wTrack.appendChild(wFill);
          wRow.appendChild(wTrack);
        }
        wList.appendChild(wRow);
      }

      weaponsSection.appendChild(wList);
      statsCol.appendChild(weaponsSection);
    }

    // The server's two picks lead the card even when late in a long timeline.
    if (match.highlights.length > 0) {
      const hlSection = document.createElement('div');
      hlSection.className = 'mhc-highlights-section';

      const hlLabel = document.createElement('div');
      hlLabel.className = 'mhc-section-label';
      hlLabel.textContent = 'Match Highlights';
      hlSection.appendChild(hlLabel);

      const hlList = document.createElement('div');
      hlList.className = 'mhc-highlights-list';
      const picks = match.highlights.slice().sort((a, b) => (a.spotlight ?? 3) - (b.spotlight ?? 3));
      const maxHl = Math.min(8, picks.length);
      for (let i = 0; i < maxHl; i++) {
        const h = picks[i];
        const item = document.createElement('div');
        item.className = h.spotlight ? 'mhc-highlight-item mhc-featured' : 'mhc-highlight-item';

        const timeEl = document.createElement('span');
        timeEl.className = 'mhc-hl-time';
        timeEl.textContent = formatMatchDuration(Math.max(0, h.timestampMs - match.startedAtMs));

        const kindEl = document.createElement('span');
        kindEl.className = 'mhc-hl-kind';
        kindEl.textContent = h.label;

        const textEl = document.createElement('span');
        textEl.className = 'mhc-hl-text';
        textEl.textContent = h.description;

        item.appendChild(timeEl);
        if (h.medal) {
          item.appendChild(medalArt(h.medal));
          kindEl.style.color = medalColor(h.medal);
        }
        item.appendChild(kindEl);
        item.appendChild(textEl);
        if (spotlights && h.spotlight && h.medal) spotlights.appendChild(item);
        else hlList.appendChild(item);
      }

      if (hlList.children.length) {
        if (spotlights) hlLabel.textContent = 'More highlights';
        hlSection.appendChild(hlList);
        statsCol.appendChild(hlSection);
      }
    }

    body.appendChild(heatmapCol);
    body.appendChild(statsCol);
    this.rootEl.appendChild(body);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.activeFetchSeq += 1;
    this.cancelPendingFetch();
    this.clearListeners();
    if (this.copyResetTimer !== null) {
      clearTimeout(this.copyResetTimer);
      this.copyResetTimer = null;
    }
    if (this.copyLinkResetTimer !== null) {
      clearTimeout(this.copyLinkResetTimer);
      this.copyLinkResetTimer = null;
    }
    this.copyBtnEl = null;
    this.copyLinkBtnEl = null;
    if (this.host) {
      this.host.textContent = '';
    }
    this.rootEl = null;
    this.matches = [];
  }
}

/**
 * Defensively normalizes a single leaderboard entry from `GET /api/leaderboard`
 * (accepting both `name`/`playerName`, `captures`/`caps`, and `matches`/`matchesPlayed`).
 */
export function normalizeLeaderboardEntry(raw: unknown): ClientLeaderboardEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const e = raw as Record<string, unknown>;
  const rawName =
    typeof e.name === 'string' && e.name.trim()
      ? e.name.trim()
      : typeof e.playerName === 'string' && e.playerName.trim()
        ? e.playerName.trim()
        : '';
  if (!rawName) return null;

  const favRaw = typeof e.favoriteMarker === 'string' ? e.favoriteMarker : null;
  const favoriteMarker: MarkerId | null =
    favRaw && favRaw in MARKER_PROFILES ? (favRaw as MarkerId) : null;

  return {
    name: rawName,
    matches: safeInt(e.matches ?? e.matchesPlayed, 0),
    wins: safeInt(e.wins, 0),
    kills: safeInt(e.kills, 0),
    deaths: safeInt(e.deaths, 0),
    captures: safeInt(e.captures ?? e.caps, 0),
    returns: safeInt(e.returns, 0),
    shotsFired: safeInt(e.shotsFired, 0),
    directHits: safeInt(e.directHits, 0),
    accuracyPct: clamp(safeNonNegNum(e.accuracyPct, 0), 0, 100),
    mvpScore: safeInt(e.mvpScore, 0),
    bestStreak: safeInt(e.bestStreak, 0),
    favoriteMarker,
    lastPlayedAtMs: safeNonNegNum(e.lastPlayedAtMs, 0),
  };
}

function normalizeLeaderboardList(raw: unknown): ClientLeaderboardEntry[] {
  const out: ClientLeaderboardEntry[] = [];
  if (!Array.isArray(raw)) return out;
  for (let i = 0; i < raw.length; i++) {
    const clean = normalizeLeaderboardEntry(raw[i]);
    if (clean) out.push(clean);
  }
  return out;
}

/**
 * Defensively normalizes a `GET /api/leaderboard` API response into a safe `ClientLeaderboardResponse`.
 */
export function normalizeLeaderboardResponse(raw: unknown): ClientLeaderboardResponse {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const leadersObj =
    obj.leaders && typeof obj.leaders === 'object' && !Array.isArray(obj.leaders)
      ? (obj.leaders as Record<string, unknown>)
      : {};
  const rawFilter =
    typeof obj.mapFilter === 'string' && obj.mapFilter.trim() ? obj.mapFilter.trim() : null;

  return {
    ok: obj.ok !== false,
    updatedAtMs: safeNonNegNum(obj.updatedAtMs, 0),
    totalMatchesAnalyzed: safeInt(obj.totalMatchesAnalyzed, 0),
    mapFilter: rawFilter,
    leaders: {
      byMvp: normalizeLeaderboardList(leadersObj.byMvp),
      byCaptures: normalizeLeaderboardList(leadersObj.byCaptures),
      byKills: normalizeLeaderboardList(leadersObj.byKills),
      byAccuracy: normalizeLeaderboardList(leadersObj.byAccuracy),
    },
  };
}

function sanitizeMapFilter(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim();
  if (!cleaned || cleaned.toLowerCase() === 'all') return null;
  return /^[A-Za-z0-9_-]{1,48}$/.test(cleaned) ? cleaned : null;
}

function formatPrimaryCategoryValue(
  entry: ClientLeaderboardEntry,
  category: LeaderboardCategoryId,
): string {
  switch (category) {
    case 'byMvp':
      return `${entry.mvpScore}`;
    case 'byCaptures':
      return `${entry.captures}`;
    case 'byKills':
      return `${entry.kills}`;
    case 'byAccuracy':
      return `${entry.accuracyPct.toFixed(1)}%`;
  }
}

/**
 * Standalone, 100% XSS-safe Arena Leaderboard Controller (`GET /api/leaderboard?limit=10&map=...`).
 * Supports all 4 category tabs (`MVP Score | Flag Caps | Eliminations | Accuracy %`),
 * optional map filter control, `AbortController` fetch timeout, mobile responsive layout,
 * and clean `destroy()` teardown.
 */
export class ArenaLeaderboardController {
  private readonly host: HTMLElement | null;
  private readonly options: ArenaLeaderboardOptions;
  private readonly endpoint: string;
  private readonly limit: number;
  private readonly fetchTimeoutMs: number;

  private category: LeaderboardCategoryId;
  private mapFilter: string | null;
  private availableMaps: string[];
  private data: ClientLeaderboardResponse | null = null;
  private loading = false;
  private error: string | null = null;
  private destroyed = false;

  private rootEl: HTMLElement | null = null;
  private activeFetchAbort: AbortController | null = null;
  private activeFetchTimer: ReturnType<typeof setTimeout> | null = null;
  private activeFetchSeq = 0;
  private readonly cleanups: (() => void)[] = [];

  constructor(host: HTMLElement | null, options: ArenaLeaderboardOptions = {}) {
    this.host = host;
    this.options = options;
    this.category = options.initialCategory ?? 'byMvp';
    this.mapFilter = sanitizeMapFilter(options.initialMapFilter);
    this.limit = clamp(Math.round(options.limit ?? 10), 1, 50);
    this.endpoint = options.endpoint ?? '/api/leaderboard';
    this.fetchTimeoutMs =
      typeof options.fetchTimeoutMs === 'number' && Number.isFinite(options.fetchTimeoutMs)
        ? Math.max(50, Math.round(options.fetchTimeoutMs))
        : DEFAULT_FETCH_TIMEOUT_MS;
    this.availableMaps = Array.isArray(options.availableMaps)
      ? options.availableMaps.filter((m): m is string => typeof m === 'string' && Boolean(m.trim()))
      : [];

    if (options.injectStyles !== false) {
      injectDefaultMhcStyles();
    }

    if (this.host && typeof document !== 'undefined') {
      this.rootEl = document.createElement('div');
      this.rootEl.className = 'alb-root';
      this.host.textContent = '';
      this.host.appendChild(this.rootEl);
      this.renderDom();
    }
  }

  private clearListeners(): void {
    for (let i = 0; i < this.cleanups.length; i++) {
      this.cleanups[i]();
    }
    this.cleanups.length = 0;
  }

  private listen(
    el: {
      addEventListener: (t: string, fn: (ev: unknown) => void) => void;
      removeEventListener: (t: string, fn: (ev: unknown) => void) => void;
    },
    type: string,
    fn: (ev: unknown) => void,
  ): void {
    el.addEventListener(type, fn);
    this.cleanups.push(() => el.removeEventListener(type, fn));
  }

  private cancelPendingFetch(): void {
    if (this.activeFetchTimer !== null) {
      clearTimeout(this.activeFetchTimer);
      this.activeFetchTimer = null;
    }
    if (this.activeFetchAbort) {
      try {
        this.activeFetchAbort.abort();
      } catch {
        // Ignore abort errors in minimal environments
      }
      this.activeFetchAbort = null;
    }
  }

  getData(): ClientLeaderboardResponse | null {
    return this.data;
  }

  getEntries(category: LeaderboardCategoryId = this.category): ClientLeaderboardEntry[] {
    if (!this.data) return [];
    const list = this.data.leaders[category];
    return Array.isArray(list) ? list.slice() : [];
  }

  getState(): ArenaLeaderboardState {
    const entries = this.getEntries(this.category);
    return {
      category: this.category,
      mapFilter: this.mapFilter,
      loading: this.loading,
      error: this.error,
      totalMatchesAnalyzed: this.data?.totalMatchesAnalyzed ?? 0,
      updatedAtMs: this.data?.updatedAtMs ?? 0,
      entryCount: entries.length,
    };
  }

  setCategory(cat: LeaderboardCategoryId): void {
    if (this.destroyed) return;
    if (!LEADERBOARD_CATEGORIES.includes(cat)) return;
    if (this.category === cat) return;
    this.category = cat;
    this.options.onCategoryChange?.(cat);
    this.renderDom();
  }

  setMapFilter(mapName: string | null): void {
    if (this.destroyed) return;
    const next = sanitizeMapFilter(mapName);
    if (next === this.mapFilter) return;
    this.mapFilter = next;
    this.options.onMapFilterChange?.(next);
    this.renderDom();
  }

  setAvailableMaps(maps: readonly string[]): void {
    if (this.destroyed) return;
    this.availableMaps = Array.isArray(maps)
      ? maps.filter((m): m is string => typeof m === 'string' && Boolean(m.trim()))
      : [];
    this.renderDom();
  }

  setData(resp: ClientLeaderboardResponse | unknown): void {
    if (this.destroyed) return;
    this.loading = false;
    this.error = null;
    if (!resp || typeof resp !== 'object') {
      this.data = null;
    } else {
      const normalized = normalizeLeaderboardResponse(resp);
      this.data = normalized;
      if (normalized.mapFilter !== null) {
        this.mapFilter = sanitizeMapFilter(normalized.mapFilter);
      }
    }
    this.renderDom();
  }

  async fetchLeaderboard(
    endpoint = this.endpoint,
    fetchImpl?: typeof fetch,
  ): Promise<ClientLeaderboardResponse | null> {
    if (this.destroyed) return null;
    const fn = fetchImpl ?? this.options.fetchImpl ?? globalThis.fetch;
    if (typeof fn !== 'function') {
      this.loading = false;
      this.error = 'Fetch API unavailable in this environment.';
      this.renderDom();
      return null;
    }

    this.cancelPendingFetch();
    const seq = ++this.activeFetchSeq;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    this.activeFetchAbort = controller;

    this.loading = true;
    this.error = null;
    this.renderDom();

    const sep = endpoint.includes('?') ? '&' : '?';
    const query = new URLSearchParams();
    query.set('limit', String(this.limit));
    if (this.mapFilter) {
      query.set('map', this.mapFilter);
    }
    const url = `${endpoint}${sep}${query.toString()}`;

    let timedOut = false;
    try {
      const fetchPromise = Promise.resolve().then(() =>
        fn(url, {
          headers: { Accept: 'application/json' },
          ...(controller ? { signal: controller.signal } : {}),
        }),
      );
      fetchPromise.catch(() => undefined);
      const timeoutPromise = new Promise<never>((_, reject) => {
        this.activeFetchTimer = setTimeout(() => {
          timedOut = true;
          try {
            controller?.abort();
          } catch {
            // Ignore abort error
          }
          reject(new Error('Request timed out while loading leaderboard.'));
        }, this.fetchTimeoutMs);
      });

      const resp = await Promise.race([fetchPromise, timeoutPromise]);
      if (this.destroyed || seq !== this.activeFetchSeq) return null;
      if (!resp || !resp.ok) {
        const code = resp ? resp.status : 0;
        this.loading = false;
        this.error = `Unable to load arena leaderboard (HTTP ${code}).`;
        this.renderDom();
        return null;
      }

      let parsed: unknown;
      try {
        parsed = await resp.json();
      } catch {
        this.loading = false;
        this.error = 'Invalid JSON received from leaderboard endpoint.';
        this.renderDom();
        return null;
      }

      if (this.destroyed || seq !== this.activeFetchSeq) return null;
      const normalized = normalizeLeaderboardResponse(parsed);
      this.loading = false;
      this.error = null;
      this.data = normalized;
      this.renderDom();
      return normalized;
    } catch (err) {
      if (this.destroyed || seq !== this.activeFetchSeq) return null;
      this.loading = false;
      this.error = timedOut
        ? 'Request timed out while loading leaderboard.'
        : err instanceof Error && err.message
          ? err.message
          : 'Failed to load arena leaderboard.';
      this.renderDom();
      return null;
    } finally {
      if (seq === this.activeFetchSeq) {
        if (this.activeFetchTimer !== null) {
          clearTimeout(this.activeFetchTimer);
          this.activeFetchTimer = null;
        }
        if (this.activeFetchAbort === controller) {
          this.activeFetchAbort = null;
        }
      }
    }
  }

  private renderDom(): void {
    if (!this.rootEl || typeof document === 'undefined' || this.destroyed) return;
    this.clearListeners();
    this.rootEl.textContent = '';

    // 1. Header & Controls (Map Filter + Refresh)
    const header = document.createElement('div');
    header.className = 'alb-header';

    const titleWrap = document.createElement('div');
    const title = document.createElement('h3');
    title.className = 'alb-title';
    title.textContent = 'Arena Leaderboard';
    titleWrap.appendChild(title);

    const meta = document.createElement('div');
    meta.className = 'alb-meta';
    const analyzed = this.data?.totalMatchesAnalyzed ?? 0;
    const filterLabel = this.mapFilter ? `Map: ${this.mapFilter}` : 'All Maps';
    meta.textContent = `${filterLabel} · ${analyzed} ${analyzed === 1 ? 'match' : 'matches'} analyzed`;
    titleWrap.appendChild(meta);

    const controls = document.createElement('div');
    controls.className = 'alb-controls';

    if (this.availableMaps.length > 0) {
      const sel = document.createElement('select') as HTMLSelectElement;
      sel.className = 'alb-map-select';
      sel.setAttribute('aria-label', 'Filter leaderboard by map');

      const allOpt = document.createElement('option');
      allOpt.value = '';
      allOpt.textContent = 'All Maps';
      sel.appendChild(allOpt);

      for (let i = 0; i < this.availableMaps.length; i++) {
        const mapSlug = this.availableMaps[i];
        const opt = document.createElement('option');
        opt.value = mapSlug;
        opt.textContent = mapSlug;
        sel.appendChild(opt);
      }
      sel.value = this.mapFilter ?? '';
      this.listen(sel, 'change', () => {
        this.setMapFilter(sel.value || null);
        void this.fetchLeaderboard();
      });
      controls.appendChild(sel);
    } else if (this.mapFilter) {
      const clearPill = document.createElement('button');
      clearPill.type = 'button';
      clearPill.className = 'alb-map-pill active';
      clearPill.textContent = `${this.mapFilter} ×`;
      this.listen(clearPill, 'click', () => {
        this.setMapFilter(null);
        void this.fetchLeaderboard();
      });
      controls.appendChild(clearPill);
    }

    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'alb-refresh-btn';
    refreshBtn.textContent = this.loading ? 'Loading...' : 'Refresh';
    refreshBtn.disabled = this.loading;
    this.listen(refreshBtn, 'click', () => {
      void this.fetchLeaderboard();
    });
    controls.appendChild(refreshBtn);

    header.appendChild(titleWrap);
    header.appendChild(controls);
    this.rootEl.appendChild(header);

    // 2. 4 Category Tabs (MVP Score | Flag Caps | Eliminations | Accuracy %)
    const tabs = document.createElement('div');
    tabs.className = 'alb-tabs';
    for (let i = 0; i < LEADERBOARD_CATEGORIES.length; i++) {
      const cid = LEADERBOARD_CATEGORIES[i];
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = cid === this.category ? 'alb-tab active' : 'alb-tab';
      btn.dataset.category = cid;
      btn.textContent = LEADERBOARD_CATEGORY_LABELS[cid];
      this.listen(btn, 'click', () => {
        this.setCategory(cid);
      });
      tabs.appendChild(btn);
    }
    this.rootEl.appendChild(tabs);

    // 3. Loading / Error / Empty States
    if (this.loading) {
      const st = document.createElement('div');
      st.className = 'alb-status alb-status-loading';
      st.textContent = 'Loading arena leaderboard...';
      this.rootEl.appendChild(st);
      return;
    }

    if (this.error) {
      const st = document.createElement('div');
      st.className = 'alb-status alb-status-error';
      st.textContent = this.error;
      this.rootEl.appendChild(st);
      return;
    }

    const entries = this.getEntries(this.category);
    if (entries.length === 0) {
      const st = document.createElement('div');
      st.className = 'alb-status alb-status-empty';
      st.textContent = this.mapFilter
        ? `No completed matches recorded on ${this.mapFilter} yet.`
        : 'No leaderboard stats recorded yet. Complete a match to rank players.';
      this.rootEl.appendChild(st);
      return;
    }

    // 4. Ranked Leaderboard Table
    const table = document.createElement('div');
    table.className = 'alb-table';

    const headRow = document.createElement('div');
    headRow.className = 'alb-row alb-head';
    const colHeaders = [
      '#',
      'PLAYER',
      LEADERBOARD_CATEGORY_LABELS[this.category].toUpperCase(),
      'K/D',
      'ACC',
      'GP',
      'MARKER',
    ];
    for (let i = 0; i < colHeaders.length; i++) {
      const cell = document.createElement('span');
      cell.textContent = colHeaders[i];
      headRow.appendChild(cell);
    }
    table.appendChild(headRow);

    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      const row = document.createElement('div');
      row.className = 'alb-row';

      const rankEl = document.createElement('span');
      rankEl.className = 'alb-rank';
      rankEl.textContent = `#${i + 1}`;

      const nameEl = document.createElement('span');
      nameEl.className = 'alb-name';
      nameEl.textContent = e.name;

      const primaryEl = document.createElement('span');
      primaryEl.className = 'alb-primary';
      primaryEl.textContent = formatPrimaryCategoryValue(e, this.category);

      const kdEl = document.createElement('span');
      kdEl.className = 'alb-kd';
      kdEl.textContent = `${e.kills}/${e.deaths}`;

      const accEl = document.createElement('span');
      accEl.className = 'alb-acc';
      accEl.textContent = `${e.accuracyPct.toFixed(0)}%`;

      const gpEl = document.createElement('span');
      gpEl.className = 'alb-matches';
      gpEl.textContent = String(e.matches);

      const markerEl = document.createElement('span');
      markerEl.className = 'alb-marker';
      markerEl.textContent = e.favoriteMarker
        ? MARKER_PROFILES[e.favoriteMarker]?.name ?? e.favoriteMarker
        : '—';

      row.appendChild(rankEl);
      row.appendChild(nameEl);
      row.appendChild(primaryEl);
      row.appendChild(kdEl);
      row.appendChild(accEl);
      row.appendChild(gpEl);
      row.appendChild(markerEl);
      table.appendChild(row);
    }

    this.rootEl.appendChild(table);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.activeFetchSeq += 1;
    this.cancelPendingFetch();
    this.clearListeners();
    if (this.host) {
      this.host.textContent = '';
    }
    this.rootEl = null;
    this.data = null;
  }
}
