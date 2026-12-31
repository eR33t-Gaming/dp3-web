import type { TeamColor } from '@dp3/bsp';
import {
  SCRIM_SLUG_RE,
  normalizeScrimSlug,
  type GameMode,
  type ScrimPhase,
  type ScrimState,
} from '@dp3/sim';

export { SCRIM_SLUG_RE, normalizeScrimSlug };
export type { ScrimPhase, ScrimState };

export type ScrimHostAction =
  | 'toggle_bots'
  | 'toggle_lock'
  | 'swap_sides'
  | 'start_match'
  | 'reset_warmup';

export const SCRIM_PHASES: readonly ScrimPhase[] = Object.freeze([
  'warmup',
  'live',
  'halftime',
  'complete',
]);

export const SCRIM_HOST_ACTIONS: readonly ScrimHostAction[] = Object.freeze([
  'toggle_bots',
  'toggle_lock',
  'swap_sides',
  'start_match',
  'reset_warmup',
]);

export const SCRIM_STYLE_ID = 'dp3-scrim-panel-style';
export const DEFAULT_SCRIM_COPIED_MS = 1800;
const MAX_SCRIM_PLAYER_CHIPS = 16;

const SCRIM_TEAM_CSS: Record<number, string> = {
  0: '#94a3b8',
  1: '#ff4f5e',
  2: '#3ea6ff',
  3: '#ffd24c',
  4: '#b86bff',
};

const SCRIM_COLOR_CSS: Record<TeamColor, string> = {
  red: '#ff4f5e',
  blue: '#3ea6ff',
  purple: '#b86bff',
  yellow: '#ffd24c',
};

/** Compatible superset of `@dp3/sim` `PlayerSnapshot` / `RosterMetaItem` for ready indicators. */
export interface ScrimPlayerLike {
  id: string;
  name: string;
  isBot?: boolean;
  isSpectator?: boolean;
  team?: number;
  teamColor?: TeamColor | 'neutral';
  ready?: boolean;
  isHost?: boolean;
}

/** Per-update context supplied alongside `@dp3/sim` `ScrimState`. */
export interface ScrimUpdateContext {
  localPlayerId?: string | null;
  players?: readonly ScrimPlayerLike[];
  countdownMs?: number;
}

/** 1:1 payload mirror of `@dp3/sim` `ClientMessage` `{ type: 'create_scrim', ... }`. */
export interface CreateScrimOptions {
  slug?: string;
  mapName?: string;
  mode?: GameMode;
  botsEnabled?: boolean;
}

/** 1:1 payload mirror of `@dp3/sim` `ClientMessage` `{ type: 'scrim_config', ... }`. */
export interface ScrimConfigPatch {
  botsEnabled?: boolean;
  teamsLocked?: boolean;
  readyRequired?: boolean;
  halftimeAtScore?: number;
  swapSides?: boolean;
  startNow?: boolean;
  resetWarmup?: boolean;
}

export interface ScrimDeepLink {
  slug: string;
}

export interface ScrimReadySummary {
  readyCount: number;
  requiredCount: number;
  allReady: boolean;
  localReady: boolean;
  isHost: boolean;
  label: string;
}

export interface ScrimPanelCallbacks {
  /** Maps directly to `ClientMessage` `{ type: 'create_scrim', ...opts }`. */
  onCreateScrim?: (opts?: CreateScrimOptions) => void;
  /** Maps directly to `ClientMessage` `{ type: 'scrim_ready', ready }`. */
  onSetReady?: (ready: boolean) => void;
  /** Maps directly to `ClientMessage` `{ type: 'scrim_config', ...patch }`. */
  onHostConfig?: (patch: ScrimConfigPatch) => void;
  /** Invoked after building/copying the `?scrim=<slug>` share URL. */
  onCopyInviteLink?: (slug: string, inviteUrl: string) => void;
  /** Optional convenience alias invoked alongside `onSetReady`. */
  onToggleReady?: (nextReady: boolean) => void;
  /** Optional convenience alias invoked alongside `onHostConfig`. */
  onHostAction?: (action: ScrimHostAction) => void;
}

export interface ScrimPanelOptions {
  callbacks?: ScrimPanelCallbacks;
  /** Optional explicit base URL (origin + path) used by `buildScrimInviteUrl`. */
  baseOriginAndPath?: string;
  /** Duration in ms to show the `Copied!` feedback badge (default `1800`). */
  copiedDurationMs?: number;
  /** Optional clipboard writer override (useful for headless tests). */
  copyToClipboard?: (text: string) => Promise<boolean> | boolean;
}

const SCRIM_FALLBACK_CSS = `
#dp3-scrim-panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-family: Inter, system-ui, -apple-system, sans-serif;
  color: #edf4ff;
  box-sizing: border-box;
}
#dp3-scrim-panel .dp3-scrim-entry {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 7px 10px;
  border-radius: 10px;
  background: rgba(11, 17, 27, 0.72);
  border: 1px solid rgba(148, 163, 184, 0.22);
}
#dp3-scrim-panel .dp3-scrim-entry-copy {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
#dp3-scrim-panel .dp3-scrim-entry-tag {
  flex: 0 0 auto;
  padding: 2px 6px;
  border-radius: 4px;
  font-size: 10px;
  font-weight: 800;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  background: rgba(56, 189, 248, 0.16);
  color: #7dd3fc;
}
#dp3-scrim-panel .dp3-scrim-entry-hint {
  font-size: 12px;
  color: #cbd5e1;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
#dp3-scrim-panel .dp3-scrim-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 11px 12px;
  border-radius: 12px;
  background: rgba(9, 14, 24, 0.86);
  border: 1px solid rgba(56, 189, 248, 0.34);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.38);
}
#dp3-scrim-panel .dp3-scrim-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}
#dp3-scrim-panel .dp3-scrim-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
#dp3-scrim-panel .dp3-scrim-phase-pill {
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 800;
  letter-spacing: 0.07em;
  text-transform: uppercase;
  background: rgba(255, 210, 76, 0.16);
  color: #ffd24c;
  border: 1px solid rgba(255, 210, 76, 0.38);
}
#dp3-scrim-panel .dp3-scrim-phase-pill.dp3-scrim-phase-live {
  background: rgba(57, 211, 83, 0.18);
  color: #4ade80;
  border-color: rgba(57, 211, 83, 0.45);
}
#dp3-scrim-panel .dp3-scrim-phase-pill.dp3-scrim-phase-halftime {
  background: rgba(56, 189, 248, 0.18);
  color: #7dd3fc;
  border-color: rgba(56, 189, 248, 0.45);
}
#dp3-scrim-panel .dp3-scrim-phase-pill.dp3-scrim-phase-complete {
  background: rgba(184, 107, 255, 0.18);
  color: #d8b4fe;
  border-color: rgba(184, 107, 255, 0.45);
}
#dp3-scrim-panel .dp3-scrim-code {
  padding: 2px 7px;
  border-radius: 5px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11.5px;
  font-weight: 700;
  background: rgba(255, 255, 255, 0.08);
  color: #f8fafc;
}
#dp3-scrim-panel .dp3-scrim-lock-badge {
  padding: 2px 6px;
  border-radius: 4px;
  font-size: 10px;
  font-weight: 800;
  letter-spacing: 0.05em;
  text-transform: uppercase;
  background: rgba(255, 79, 94, 0.18);
  color: #fda4af;
}
#dp3-scrim-panel .dp3-scrim-btn {
  appearance: none;
  border: 1px solid rgba(148, 163, 184, 0.3);
  border-radius: 7px;
  background: rgba(30, 41, 59, 0.82);
  color: #f8fafc;
  font: 700 11.5px/1 Inter, system-ui, -apple-system, sans-serif;
  letter-spacing: 0.03em;
  padding: 6px 10px;
  cursor: pointer;
  transition: background 120ms ease, border-color 120ms ease, transform 80ms ease;
}
#dp3-scrim-panel .dp3-scrim-btn:hover:not(:disabled) {
  background: rgba(51, 65, 85, 0.92);
  border-color: rgba(148, 163, 184, 0.55);
}
#dp3-scrim-panel .dp3-scrim-btn:disabled {
  opacity: 0.48;
  cursor: default;
}
#dp3-scrim-panel .dp3-scrim-btn-primary {
  background: linear-gradient(135deg, rgba(22, 163, 74, 0.92), rgba(16, 185, 129, 0.86));
  border-color: rgba(74, 222, 128, 0.65);
  color: #03150a;
}
#dp3-scrim-panel .dp3-scrim-btn-primary:hover:not(:disabled) {
  background: linear-gradient(135deg, rgba(34, 197, 94, 0.96), rgba(52, 211, 153, 0.92));
}
#dp3-scrim-panel .dp3-scrim-btn-copied {
  background: rgba(22, 163, 74, 0.26);
  border-color: rgba(74, 222, 128, 0.72);
  color: #86efac;
}
#dp3-scrim-panel .dp3-scrim-ready-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}
#dp3-scrim-panel .dp3-scrim-ready-btn {
  padding: 7px 14px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 800;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  background: rgba(57, 211, 83, 0.16);
  border: 1px solid rgba(57, 211, 83, 0.52);
  color: #86efac;
}
#dp3-scrim-panel .dp3-scrim-ready-btn.dp3-scrim-is-ready {
  background: rgba(57, 211, 83, 0.92);
  border-color: #86efac;
  color: #04190c;
}
#dp3-scrim-panel .dp3-scrim-ready-count {
  font-size: 12.5px;
  font-weight: 700;
  color: #cbd5e1;
}
#dp3-scrim-panel .dp3-scrim-ready-count.dp3-scrim-all-ready {
  color: #4ade80;
}
#dp3-scrim-panel .dp3-scrim-players {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
#dp3-scrim-panel .dp3-scrim-player-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  background: rgba(15, 23, 42, 0.78);
  border: 1px solid rgba(148, 163, 184, 0.24);
  color: #e2e8f0;
}
#dp3-scrim-panel .dp3-scrim-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: rgba(148, 163, 184, 0.45);
  flex: 0 0 auto;
}
#dp3-scrim-panel .dp3-scrim-dot.dp3-scrim-dot-ready {
  background: #4ade80;
  box-shadow: 0 0 6px rgba(74, 222, 128, 0.85);
}
#dp3-scrim-panel .dp3-scrim-host-tag {
  font-size: 9px;
  font-weight: 800;
  letter-spacing: 0.05em;
  color: #ffd24c;
  text-transform: uppercase;
}
#dp3-scrim-panel .dp3-scrim-host-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding-top: 8px;
  border-top: 1px solid rgba(148, 163, 184, 0.18);
}
#dp3-scrim-panel .dp3-scrim-host-label {
  font-size: 10px;
  font-weight: 800;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: #ffd24c;
  margin-right: 2px;
}
#dp3-scrim-panel .dp3-scrim-btn-active {
  background: rgba(56, 189, 248, 0.22);
  border-color: rgba(56, 189, 248, 0.58);
  color: #bae6fd;
}
#dp3-scrim-banner {
  position: fixed;
  top: 90px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 15;
  pointer-events: none;
  user-select: none;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  padding: 6px 16px;
  border-radius: 999px;
  background: rgba(8, 13, 22, 0.78);
  border: 1px solid rgba(255, 210, 76, 0.42);
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.42);
  font-family: Inter, system-ui, -apple-system, sans-serif;
  text-align: center;
}
#dp3-scrim-banner.dp3-scrim-banner-halftime {
  border-color: rgba(56, 189, 248, 0.52);
}
#dp3-scrim-banner.dp3-scrim-banner-complete {
  border-color: rgba(184, 107, 255, 0.52);
}
#dp3-scrim-banner .dp3-scrim-banner-title {
  font-size: 12px;
  font-weight: 800;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: #f8fafc;
  text-shadow: 0 1px 2px rgba(0, 0, 0, 0.85);
}
#dp3-scrim-banner .dp3-scrim-banner-sub {
  font-size: 10.5px;
  font-weight: 600;
  color: #cbd5e1;
}
body.hud-clean-mode #dp3-scrim-banner {
  display: none !important;
}
`;

function normalizeContext(
  context?: ScrimUpdateContext | string | null,
): ScrimUpdateContext {
  if (typeof context === 'string') {
    return { localPlayerId: context };
  }
  if (!context) {
    return {};
  }
  return context;
}

function isActiveHumanScrimPlayer(player: ScrimPlayerLike | null | undefined): player is ScrimPlayerLike {
  if (!player || typeof player.id !== 'string' || player.id.length === 0) return false;
  if (player.isBot === true || player.isSpectator === true) return false;
  if (player.team === 0) return false;
  return true;
}

function sanitizeDisplayToken(raw: unknown, maxLen: number, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  let out = '';
  let lastSpace = true;
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (c === 9 || c === 10 || c === 13 || c === 32) {
      if (!lastSpace) {
        out += ' ';
        lastSpace = true;
      }
      continue;
    }
    if (c < 32 || c === 127) continue;
    out += raw[i];
    lastSpace = false;
    if (out.length >= maxLen + 1) break;
  }
  const trimmed = out.trim();
  if (!trimmed) return fallback;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen).trimEnd() : trimmed;
}

function resolvePlayerTeamCss(player: ScrimPlayerLike): string {
  if (player.teamColor && player.teamColor !== 'neutral' && SCRIM_COLOR_CSS[player.teamColor]) {
    return SCRIM_COLOR_CSS[player.teamColor];
  }
  if (player.team !== undefined && SCRIM_TEAM_CSS[player.team]) {
    return SCRIM_TEAM_CSS[player.team];
  }
  return SCRIM_TEAM_CSS[0];
}

function normalizeCountdownSeconds(countdownMs: number | undefined): number {
  if (typeof countdownMs !== 'number' || !Number.isFinite(countdownMs) || countdownMs <= 0) {
    return 0;
  }
  return Math.ceil(countdownMs / 1000);
}

/**
 * Validates that a scrim slug matches `@dp3/sim`'s `SCRIM_SLUG_RE` (`^[a-z0-9-]{2,32}$` after lowercasing),
 * strictly rejecting whitespace, slashes, underscores, and path-traversal segments.
 */
export function isSafeScrimSlug(raw: unknown): boolean {
  if (typeof raw !== 'string' || raw.length < 2 || raw.length > 32) return false;
  if (
    raw !== raw.trim() ||
    raw.includes('/') ||
    raw.includes('\\') ||
    raw.includes('..') ||
    raw.includes('\0')
  ) {
    return false;
  }
  return normalizeScrimSlug(raw) !== null;
}

function parseScrimSlugFromPath(pathCandidate: string): string | null {
  if (!pathCandidate) return null;
  const cleanPath = (pathCandidate.split('#', 1)[0] ?? '').split('?', 1)[0] ?? '';
  // Accept `/scrim/<slug>` or `https://host/scrim/<slug>` (single trailing segment only!)
  let pathname = cleanPath;
  const schemeIdx = cleanPath.indexOf('://');
  if (schemeIdx >= 0) {
    const slashIdx = cleanPath.indexOf('/', schemeIdx + 3);
    pathname = slashIdx >= 0 ? cleanPath.slice(slashIdx) : '';
  }
  const match = /^\/scrim\/([^/]+)\/?$/i.exec(pathname);
  if (!match || !match[1]) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(match[1]);
  } catch {
    return null;
  }
  if (decoded !== decoded.trim()) return null;
  return normalizeScrimSlug(decoded);
}

/**
 * Parses BOTH `?scrim=<slug>` query strings AND `/scrim/<slug>` pathnames,
 * validated & normalized via `@dp3/sim`'s `normalizeScrimSlug` (`SCRIM_SLUG_RE`).
 */
export function parseScrimDeepLink(search: string, pathname?: string): ScrimDeepLink | null {
  // 1. Check `?scrim=<slug>` in `search`
  if (typeof search === 'string' && search.length > 0) {
    const withoutHash = search.split('#', 1)[0] ?? '';
    const qIdx = withoutHash.indexOf('?');
    const query =
      qIdx >= 0
        ? withoutHash.slice(qIdx + 1)
        : !withoutHash.startsWith('/') && !withoutHash.includes('://')
          ? withoutHash
          : '';
    if (query) {
      const params = new URLSearchParams(query);
      if (params.has('scrim')) {
        const raw = params.get('scrim');
        if (!raw || raw !== raw.trim()) return null;
        const normalized = normalizeScrimSlug(raw);
        return normalized ? { slug: normalized } : null;
      }
    }
    // Also support full URL or path passed directly as first arg (`https://play.er33t.com/scrim/foo` or `/scrim/foo`)
    if (!pathname) {
      const slugFromArg = parseScrimSlugFromPath(withoutHash);
      if (slugFromArg) return { slug: slugFromArg };
    }
  }

  // 2. Check `/scrim/<slug>` in `pathname`
  if (typeof pathname === 'string' && pathname.length > 0) {
    const slugFromPath = parseScrimSlugFromPath(pathname);
    if (slugFromPath) return { slug: slugFromPath };
  }

  return null;
}

/**
 * Builds a clean shareable invite URL (`${base}?scrim=${encodeURIComponent(slug)}`),
 * validated & normalized via `@dp3/sim`'s `normalizeScrimSlug`. Returns `''` if invalid.
 */
export function buildScrimInviteUrl(slug: string, baseOriginAndPath?: string): string {
  if (typeof slug !== 'string' || slug !== slug.trim()) return '';
  const normalized = normalizeScrimSlug(slug);
  if (!normalized) return '';
  let base = baseOriginAndPath;
  if (base === undefined) {
    if (typeof window !== 'undefined' && window.location) {
      base = `${window.location.origin}${window.location.pathname || '/'}`;
    } else {
      base = '/';
    }
  }
  // Never carry a previous path-based invite into a different room's share link.
  const normalizedBase = (base.split(/[?#]/, 1)[0] || '/')
    .replace(/^((?:https?:\/\/[^/]+)?)\/scrim(?:\/.*|%2f.*)?$/i, '$1/');
  return `${normalizedBase}?scrim=${encodeURIComponent(normalized)}`;
}

/**
 * Converts a discrete host button action into `@dp3/sim`'s `scrim_config` patch payload.
 */
export function scrimHostActionToConfigPatch(
  action: ScrimHostAction,
  scrim?: ScrimState | null,
): ScrimConfigPatch {
  switch (action) {
    case 'toggle_bots':
      return { botsEnabled: !(scrim?.botsEnabled ?? false) };
    case 'toggle_lock':
      return { teamsLocked: !(scrim?.teamsLocked ?? false) };
    case 'swap_sides':
      return { swapSides: true };
    case 'start_match':
      return { startNow: true };
    case 'reset_warmup':
      return { resetWarmup: true };
  }
}

/**
 * Computes normalized ready-up counts (`e.g. '3/4 Ready'`), host ownership, and local readiness
 * from `@dp3/sim` `ScrimState` + active roster context (excluding bots and spectators).
 */
export function computeScrimReadySummary(
  scrim: ScrimState,
  context?: ScrimUpdateContext | string | null,
): ScrimReadySummary {
  const ctx = normalizeContext(context);
  const localPlayerId = ctx.localPlayerId ?? null;

  const readySet = new Set<string>();
  if (Array.isArray(scrim.readyPlayerIds)) {
    for (let i = 0; i < scrim.readyPlayerIds.length; i++) {
      const id = scrim.readyPlayerIds[i];
      if (typeof id === 'string' && id.length > 0) {
        readySet.add(id);
      }
    }
  }

  let localIsHostFromRoster = false;
  const humans: ScrimPlayerLike[] = [];
  if (Array.isArray(ctx.players)) {
    for (let i = 0; i < ctx.players.length; i++) {
      const p = ctx.players[i];
      if (!p || typeof p.id !== 'string') continue;
      if (localPlayerId && p.id === localPlayerId && p.isHost === true) {
        localIsHostFromRoster = true;
      }
      if (!isActiveHumanScrimPlayer(p)) continue;
      humans.push(p);
      if (p.ready === true) {
        readySet.add(p.id);
      }
    }
  }

  let readyCount: number;
  let requiredCount: number;
  if (humans.length > 0) {
    requiredCount = humans.length;
    let humanReady = 0;
    for (let i = 0; i < humans.length; i++) {
      if (readySet.has(humans[i].id)) {
        humanReady++;
      }
    }
    readyCount = humanReady;
  } else {
    readyCount = readySet.size;
    requiredCount = Math.max(2, readyCount);
  }

  const localReady = Boolean(localPlayerId && readySet.has(localPlayerId));
  const isHost = Boolean(
    localPlayerId &&
      ((typeof scrim.hostPlayerId === 'string' && scrim.hostPlayerId === localPlayerId) ||
        localIsHostFromRoster),
  );
  const allReady = requiredCount > 0 && readyCount >= requiredCount;

  return {
    readyCount,
    requiredCount,
    allReady,
    localReady,
    isHost,
    label: `${readyCount}/${requiredCount} Ready`,
  };
}

/**
 * Formats a crisp top-center HUD banner status string for warmup, countdown, halftime, live, or complete.
 */
export function formatScrimPhaseBanner(
  scrim: ScrimState,
  context?: ScrimUpdateContext | string | null,
): string {
  if (!scrim.isScrim) return '';
  const ctx = normalizeContext(context);
  const summary = computeScrimReadySummary(scrim, ctx);
  const secs = normalizeCountdownSeconds(ctx.countdownMs);

  switch (scrim.phase) {
    case 'warmup':
      if (secs > 0) return `SCRIM WARMUP • LIVE IN ${secs}s`;
      if (!scrim.readyRequired) return 'SCRIM WARMUP • WAITING FOR HOST';
      if (summary.allReady) return `SCRIM WARMUP • ALL READY (${summary.label})`;
      return `SCRIM WARMUP • ${summary.label}`;
    case 'halftime':
      if (secs > 0) return `HALFTIME • SIDES SWAPPED • LIVE IN ${secs}s`;
      return `HALFTIME • SIDES SWAPPED • ${summary.label}`;
    case 'live':
      if (scrim.halftimeSwapped) return 'SCRIM LIVE • HALF 2';
      if (scrim.halftimeAtScore && scrim.halftimeAtScore > 0) return 'SCRIM LIVE • HALF 1';
      return 'SCRIM LIVE';
    case 'complete':
      return 'SCRIM COMPLETE • FINAL';
    default:
      return '';
  }
}

/**
 * Builds a deterministic dirty-check digest for `ScrimPanelController` (quantizing countdown
 * to whole seconds so 180Hz frames cause strictly 0 redundant DOM mutations).
 */
export function buildScrimStateDigest(
  scrim: ScrimState | null | undefined,
  context?: ScrimUpdateContext | string | null,
  copied = false,
): string {
  const ctx = normalizeContext(context);
  const localPlayerId = ctx.localPlayerId ?? '';
  if (!scrim || !scrim.isScrim) {
    return `off|${localPlayerId}`;
  }
  const summary = computeScrimReadySummary(scrim, ctx);
  const secs = normalizeCountdownSeconds(ctx.countdownMs);
  const readyIds = Array.isArray(scrim.readyPlayerIds) ? scrim.readyPlayerIds.join(',') : '';
  let playersKey = '';
  if (Array.isArray(ctx.players) && ctx.players.length > 0) {
    const parts: string[] = [];
    for (let i = 0; i < ctx.players.length; i++) {
      const p = ctx.players[i];
      if (!isActiveHumanScrimPlayer(p)) continue;
      parts.push(
        `${p.id}:${p.name}:${p.team ?? -1}:${p.teamColor ?? ''}:${p.ready ? 1 : 0}:${p.isHost ? 1 : 0}`,
      );
    }
    playersKey = parts.join(';');
  }
  return [
    'on',
    scrim.slug ?? '',
    scrim.phase,
    scrim.hostPlayerId ?? '',
    scrim.teamsLocked ? '1' : '0',
    scrim.botsEnabled ? '1' : '0',
    scrim.readyRequired ? '1' : '0',
    scrim.halftimeAtScore ?? 0,
    scrim.halftimeSwapped ? '1' : '0',
    secs,
    summary.readyCount,
    summary.requiredCount,
    summary.localReady ? '1' : '0',
    summary.isHost ? '1' : '0',
    copied ? '1' : '0',
    localPlayerId,
    readyIds,
    playersKey,
  ].join('|');
}

function shouldShowScrimBanner(
  scrim: ScrimState | null | undefined,
  countdownMs?: number,
): boolean {
  if (!scrim || !scrim.isScrim) return false;
  if (scrim.phase === 'warmup' || scrim.phase === 'halftime' || scrim.phase === 'complete') {
    return true;
  }
  return normalizeCountdownSeconds(countdownMs) > 0;
}

function buildScrimBannerDigest(
  scrim: ScrimState | null | undefined,
  context?: ScrimUpdateContext | string | null,
): string {
  const ctx = normalizeContext(context);
  if (!shouldShowScrimBanner(scrim, ctx.countdownMs)) return 'hidden';
  const s = scrim!;
  const summary = computeScrimReadySummary(s, ctx);
  const secs = normalizeCountdownSeconds(ctx.countdownMs);
  return [
    'vis',
    s.slug ?? '',
    s.phase,
    s.readyRequired ? '1' : '0',
    s.halftimeSwapped ? '1' : '0',
    secs,
    summary.readyCount,
    summary.requiredCount,
    summary.localReady ? '1' : '0',
  ].join('|');
}

interface PooledPlayerChip {
  chip: HTMLSpanElement;
  dot: HTMLSpanElement;
  name: HTMLSpanElement;
  host: HTMLSpanElement;
  visible: boolean;
}

/**
 * Zero-thrash, self-styled Private Scrim UI controller + Warmup/Halftime HUD banner
 * aligned 1:1 with `@dp3/sim` `ScrimState` and `ClientMessage` wire contracts.
 *
 * - Strictly `textContent`-only (zero HTML string injection).
 * - Digest dirty-checked: strictly `0` DOM writes when hidden or unchanged.
 * - Headless/Node-safe when `document`/`window`/`navigator` are absent.
 */
export class ScrimPanelController {
  private callbacks: ScrimPanelCallbacks;
  private readonly baseOriginAndPath?: string;
  private readonly copiedDurationMs: number;
  private readonly copyToClipboardFn?: (text: string) => Promise<boolean> | boolean;

  private lastState: ScrimState | null = null;
  private lastContext: ScrimUpdateContext = {};
  private copiedActive = false;
  private copiedTimer: ReturnType<typeof setTimeout> | null = null;

  private rootEl: HTMLDivElement | null = null;
  private entryEl: HTMLDivElement | null = null;
  private createBtn: HTMLButtonElement | null = null;
  private cardEl: HTMLDivElement | null = null;
  private phasePillEl: HTMLSpanElement | null = null;
  private codeBadgeEl: HTMLSpanElement | null = null;
  private lockBadgeEl: HTMLSpanElement | null = null;
  private copyBtn: HTMLButtonElement | null = null;
  private readyBtn: HTMLButtonElement | null = null;
  private readyCountEl: HTMLSpanElement | null = null;
  private playersEl: HTMLDivElement | null = null;
  private readonly playerChips: PooledPlayerChip[] = [];

  private hostRowEl: HTMLDivElement | null = null;
  private botsBtn: HTMLButtonElement | null = null;
  private lockBtn: HTMLButtonElement | null = null;
  private swapBtn: HTMLButtonElement | null = null;
  private startBtn: HTMLButtonElement | null = null;
  private resetBtn: HTMLButtonElement | null = null;

  private bannerEl: HTMLDivElement | null = null;
  private bannerTitleEl: HTMLDivElement | null = null;
  private bannerSubEl: HTMLDivElement | null = null;
  private bannerVisible = false;

  private mounted = false;
  private bannerMounted = false;
  private lastDigest = '';
  private lastBannerDigest = '';
  private renderCount = 0;
  private bannerRenderCount = 0;

  private readonly onCreateClickBound = () => {
    this.callbacks.onCreateScrim?.();
  };
  private readonly onCopyClickBound = () => {
    void this.copyInviteLink();
  };
  private readonly onReadyClickBound = () => {
    if (!this.lastState || !this.lastState.isScrim) return;
    if (this.lastState.phase === 'live' || this.lastState.phase === 'complete') return;
    const summary = computeScrimReadySummary(this.lastState, this.lastContext);
    const nextReady = !summary.localReady;
    this.callbacks.onSetReady?.(nextReady);
    this.callbacks.onToggleReady?.(nextReady);
  };
  private readonly onBotsClickBound = () => {
    this.emitHostAction('toggle_bots');
  };
  private readonly onLockClickBound = () => {
    this.emitHostAction('toggle_lock');
  };
  private readonly onSwapClickBound = () => {
    this.emitHostAction('swap_sides');
  };
  private readonly onStartClickBound = () => {
    this.emitHostAction('start_match');
  };
  private readonly onResetClickBound = () => {
    this.emitHostAction('reset_warmup');
  };

  constructor(options: ScrimPanelOptions = {}) {
    this.callbacks = options.callbacks ?? {};
    this.baseOriginAndPath = options.baseOriginAndPath;
    this.copiedDurationMs = Math.max(250, options.copiedDurationMs ?? DEFAULT_SCRIM_COPIED_MS);
    this.copyToClipboardFn = options.copyToClipboard;
  }

  /** Replaces or updates event callbacks without remounting DOM nodes. */
  setCallbacks(callbacks: ScrimPanelCallbacks): void {
    this.callbacks = callbacks;
  }

  /** Returns the latest `@dp3/sim` `ScrimState` applied to the controller, or `null`. */
  getState(): ScrimState | null {
    return this.lastState;
  }

  /** Returns the mounted `#dp3-scrim-panel` element, or `null` when unmounted/headless. */
  getElement(): HTMLDivElement | null {
    return this.rootEl;
  }

  /** Returns the mounted `#dp3-scrim-banner` HUD element, or `null` when unmounted/headless. */
  getBannerElement(): HTMLDivElement | null {
    return this.bannerEl;
  }

  /** Total panel DOM mutation passes executed (test hook verifying `0` idle thrash). */
  getRenderCount(): number {
    return this.renderCount;
  }

  /** Total HUD banner DOM mutation passes executed (test hook verifying `0` idle thrash). */
  getBannerRenderCount(): number {
    return this.bannerRenderCount;
  }

  /** Latest panel digest string. */
  getLastDigest(): string {
    return this.lastDigest;
  }

  /** Latest banner digest string. */
  getLastBannerDigest(): string {
    return this.lastBannerDigest;
  }

  /** Forces the next `update` / `updateBanner` call to re-apply DOM state. */
  resetDirty(): void {
    this.lastDigest = '';
    this.lastBannerDigest = '';
  }

  /**
   * Mounts `#dp3-scrim-panel` inside `root` (or `document.body`), injecting fallback CSS once.
   * Headless/Node-safe no-op returning `null` when `document` is unavailable.
   */
  mount(root?: HTMLElement | null): HTMLDivElement | null {
    if (typeof document === 'undefined') return null;
    if (this.mounted && this.rootEl) {
      if (root && this.rootEl.parentElement !== root) {
        root.appendChild(this.rootEl);
      }
      return this.rootEl;
    }

    this.injectFallbackStyleOnce();

    const container = document.createElement('div');
    container.id = 'dp3-scrim-panel';

    // 1. Compact lobby/match entry strip (zero landing-screen clutter)
    const entry = document.createElement('div');
    entry.id = 'dp3-scrim-entry';
    entry.className = 'dp3-scrim-entry';

    const entryCopy = document.createElement('div');
    entryCopy.className = 'dp3-scrim-entry-copy';

    const entryTag = document.createElement('span');
    entryTag.className = 'dp3-scrim-entry-tag';
    entryTag.textContent = 'PRIVATE SCRIM';

    const entryHint = document.createElement('span');
    entryHint.className = 'dp3-scrim-entry-hint';
    entryHint.textContent = 'Ready-up, locked teams & invite link';

    entryCopy.appendChild(entryTag);
    entryCopy.appendChild(entryHint);

    const createBtn = document.createElement('button');
    createBtn.id = 'dp3-scrim-create-btn';
    createBtn.type = 'button';
    createBtn.className = 'dp3-scrim-btn dp3-scrim-btn-primary';
    createBtn.textContent = 'Create Private Scrim';
    createBtn.addEventListener('click', this.onCreateClickBound);

    entry.appendChild(entryCopy);
    entry.appendChild(createBtn);

    // 2. Active Scrim Control Card
    const card = document.createElement('div');
    card.id = 'dp3-scrim-card';
    card.className = 'dp3-scrim-card';
    card.style.display = 'none';

    const header = document.createElement('div');
    header.className = 'dp3-scrim-header';

    const meta = document.createElement('div');
    meta.className = 'dp3-scrim-meta';

    const phasePill = document.createElement('span');
    phasePill.id = 'dp3-scrim-phase-pill';
    phasePill.className = 'dp3-scrim-phase-pill';
    phasePill.textContent = 'WARMUP';

    const codeBadge = document.createElement('span');
    codeBadge.id = 'dp3-scrim-code-badge';
    codeBadge.className = 'dp3-scrim-code';
    codeBadge.textContent = '';

    const lockBadge = document.createElement('span');
    lockBadge.id = 'dp3-scrim-lock-badge';
    lockBadge.className = 'dp3-scrim-lock-badge';
    lockBadge.textContent = 'LOCKED';
    lockBadge.style.display = 'none';

    meta.appendChild(phasePill);
    meta.appendChild(codeBadge);
    meta.appendChild(lockBadge);

    const copyBtn = document.createElement('button');
    copyBtn.id = 'dp3-scrim-copy-btn';
    copyBtn.type = 'button';
    copyBtn.className = 'dp3-scrim-btn';
    copyBtn.textContent = 'Copy Invite Link';
    copyBtn.addEventListener('click', this.onCopyClickBound);

    header.appendChild(meta);
    header.appendChild(copyBtn);

    const readyRow = document.createElement('div');
    readyRow.id = 'dp3-scrim-ready-row';
    readyRow.className = 'dp3-scrim-ready-row';

    const readyBtn = document.createElement('button');
    readyBtn.id = 'dp3-scrim-ready-btn';
    readyBtn.type = 'button';
    readyBtn.className = 'dp3-scrim-btn dp3-scrim-ready-btn';
    readyBtn.textContent = 'READY UP';
    readyBtn.setAttribute('aria-pressed', 'false');
    readyBtn.addEventListener('click', this.onReadyClickBound);

    const readyCount = document.createElement('span');
    readyCount.id = 'dp3-scrim-ready-count';
    readyCount.className = 'dp3-scrim-ready-count';
    readyCount.textContent = '0/2 Ready';

    readyRow.appendChild(readyBtn);
    readyRow.appendChild(readyCount);

    // Preallocated pooled player ready-indicator chips (zero per-update createElement!)
    const playersEl = document.createElement('div');
    playersEl.id = 'dp3-scrim-players';
    playersEl.className = 'dp3-scrim-players';
    playersEl.style.display = 'none';

    this.playerChips.length = 0;
    for (let i = 0; i < MAX_SCRIM_PLAYER_CHIPS; i++) {
      const chip = document.createElement('span');
      chip.className = 'dp3-scrim-player-chip';
      chip.style.display = 'none';

      const dot = document.createElement('span');
      dot.className = 'dp3-scrim-dot';

      const name = document.createElement('span');
      name.className = 'dp3-scrim-player-name';

      const host = document.createElement('span');
      host.className = 'dp3-scrim-host-tag';
      host.textContent = 'HOST';
      host.style.display = 'none';

      chip.appendChild(dot);
      chip.appendChild(name);
      chip.appendChild(host);
      playersEl.appendChild(chip);

      this.playerChips.push({
        chip,
        dot,
        name,
        host,
        visible: false,
      });
    }

    // Host-only controls row (strictly hidden unless `summary.isHost === true`)
    const hostRow = document.createElement('div');
    hostRow.id = 'dp3-scrim-host-row';
    hostRow.className = 'dp3-scrim-host-row';
    hostRow.style.display = 'none';

    const hostLabel = document.createElement('span');
    hostLabel.className = 'dp3-scrim-host-label';
    hostLabel.textContent = 'HOST';

    const botsBtn = document.createElement('button');
    botsBtn.id = 'dp3-scrim-bots-btn';
    botsBtn.type = 'button';
    botsBtn.className = 'dp3-scrim-btn';
    botsBtn.textContent = 'Bots: Off';
    botsBtn.addEventListener('click', this.onBotsClickBound);

    const lockBtn = document.createElement('button');
    lockBtn.id = 'dp3-scrim-lock-btn';
    lockBtn.type = 'button';
    lockBtn.className = 'dp3-scrim-btn';
    lockBtn.textContent = 'Lock Teams';
    lockBtn.addEventListener('click', this.onLockClickBound);

    const swapBtn = document.createElement('button');
    swapBtn.id = 'dp3-scrim-swap-btn';
    swapBtn.type = 'button';
    swapBtn.className = 'dp3-scrim-btn';
    swapBtn.textContent = 'Swap Sides';
    swapBtn.addEventListener('click', this.onSwapClickBound);

    const startBtn = document.createElement('button');
    startBtn.id = 'dp3-scrim-start-btn';
    startBtn.type = 'button';
    startBtn.className = 'dp3-scrim-btn dp3-scrim-btn-primary';
    startBtn.textContent = 'Start Match';
    startBtn.addEventListener('click', this.onStartClickBound);

    const resetBtn = document.createElement('button');
    resetBtn.id = 'dp3-scrim-reset-btn';
    resetBtn.type = 'button';
    resetBtn.className = 'dp3-scrim-btn';
    resetBtn.textContent = 'Reset Warmup';
    resetBtn.style.display = 'none';
    resetBtn.addEventListener('click', this.onResetClickBound);

    hostRow.appendChild(hostLabel);
    hostRow.appendChild(botsBtn);
    hostRow.appendChild(lockBtn);
    hostRow.appendChild(swapBtn);
    hostRow.appendChild(startBtn);
    hostRow.appendChild(resetBtn);

    card.appendChild(header);
    card.appendChild(readyRow);
    card.appendChild(playersEl);
    card.appendChild(hostRow);

    container.appendChild(entry);
    container.appendChild(card);

    const parent = root ?? document.body;
    if (parent) {
      parent.appendChild(container);
    }

    this.rootEl = container;
    this.entryEl = entry;
    this.createBtn = createBtn;
    this.cardEl = card;
    this.phasePillEl = phasePill;
    this.codeBadgeEl = codeBadge;
    this.lockBadgeEl = lockBadge;
    this.copyBtn = copyBtn;
    this.readyBtn = readyBtn;
    this.readyCountEl = readyCount;
    this.playersEl = playersEl;
    this.hostRowEl = hostRow;
    this.botsBtn = botsBtn;
    this.lockBtn = lockBtn;
    this.swapBtn = swapBtn;
    this.startBtn = startBtn;
    this.resetBtn = resetBtn;
    this.mounted = true;
    this.lastDigest = '';

    if (this.lastState !== null) {
      this.renderPanel(this.lastState, this.lastContext);
    }

    return container;
  }

  /**
   * Mounts the optional sleek top-center in-match Warmup/Halftime HUD banner (`#dp3-scrim-banner`).
   * Starts hidden (`display: none`) and performs `0` DOM writes when hidden or unchanged.
   */
  mountBanner(hudRoot?: HTMLElement | null): HTMLDivElement | null {
    if (typeof document === 'undefined') return null;
    if (this.bannerMounted && this.bannerEl) {
      if (hudRoot && this.bannerEl.parentElement !== hudRoot) {
        hudRoot.appendChild(this.bannerEl);
      }
      return this.bannerEl;
    }

    this.injectFallbackStyleOnce();

    const banner = document.createElement('div');
    banner.id = 'dp3-scrim-banner';
    banner.style.display = 'none';
    banner.setAttribute('aria-live', 'polite');

    const title = document.createElement('div');
    title.id = 'dp3-scrim-banner-title';
    title.className = 'dp3-scrim-banner-title';

    const sub = document.createElement('div');
    sub.id = 'dp3-scrim-banner-sub';
    sub.className = 'dp3-scrim-banner-sub';

    banner.appendChild(title);
    banner.appendChild(sub);

    const parent = hudRoot ?? document.body;
    if (parent) {
      parent.appendChild(banner);
    }

    this.bannerEl = banner;
    this.bannerTitleEl = title;
    this.bannerSubEl = sub;
    this.bannerVisible = false;
    this.bannerMounted = true;
    this.lastBannerDigest = 'hidden';

    if (this.lastState !== null) {
      this.updateBanner(this.lastState, this.lastContext);
    }

    return banner;
  }

  /**
   * Updates both the lobby/match control panel AND the in-match HUD banner (if mounted).
   * Digest dirty-checked: returns `false` with strictly **0 DOM writes** when unchanged!
   */
  update(
    scrim: ScrimState | null | undefined,
    context?: ScrimUpdateContext | string | null,
  ): boolean {
    const ctx = normalizeContext(context);
    this.lastState = scrim ?? null;
    this.lastContext = ctx;

    const panelMutated = this.renderPanel(this.lastState, ctx);
    const bannerMutated = this.updateBanner(this.lastState, ctx);
    return panelMutated || bannerMutated;
  }

  /**
   * Updates the optional in-match Warmup/Halftime HUD banner independently.
   * Performs strictly **0 DOM writes** when hidden or unchanged!
   */
  updateBanner(
    scrim: ScrimState | null | undefined,
    context?: ScrimUpdateContext | string | null,
  ): boolean {
    if (!this.bannerMounted || !this.bannerEl || !this.bannerTitleEl || !this.bannerSubEl) {
      return false;
    }

    const ctx = normalizeContext(context);
    const digest = buildScrimBannerDigest(scrim, ctx);
    if (digest === this.lastBannerDigest) {
      return false;
    }
    this.lastBannerDigest = digest;

    if (!shouldShowScrimBanner(scrim, ctx.countdownMs)) {
      if (this.bannerVisible) {
        this.bannerEl.style.display = 'none';
        this.bannerVisible = false;
        this.bannerRenderCount++;
        return true;
      }
      return false;
    }

    const active = scrim!;
    const summary = computeScrimReadySummary(active, ctx);
    const titleText = formatScrimPhaseBanner(active, ctx);
    const safeSlug = sanitizeDisplayToken(active.slug ?? '', 32, 'scrim');

    this.bannerEl.style.display = 'flex';
    this.bannerVisible = true;
    this.bannerEl.classList?.toggle('dp3-scrim-banner-halftime', active.phase === 'halftime');
    this.bannerEl.classList?.toggle('dp3-scrim-banner-complete', active.phase === 'complete');

    this.bannerTitleEl.textContent = titleText;
    if (active.phase === 'warmup' || active.phase === 'halftime') {
      const readyHint = summary.localReady ? 'You are READY' : 'Press ESC to Ready Up';
      this.bannerSubEl.textContent = `Scrim #${safeSlug} • ${readyHint}`;
      this.bannerSubEl.style.display = 'block';
    } else {
      this.bannerSubEl.textContent = `Scrim #${safeSlug}`;
      this.bannerSubEl.style.display = 'block';
    }

    this.bannerRenderCount++;
    return true;
  }

  /**
   * Copies the active scrim's `?scrim=<slug>` invite URL to clipboard, invokes `onCopyInviteLink`,
   * and shows a temporary `Copied!` state on the button.
   */
  async copyInviteLink(): Promise<string> {
    if (!this.lastState || !this.lastState.isScrim || !this.lastState.slug) return '';
    const slug = normalizeScrimSlug(this.lastState.slug);
    if (!slug) return '';
    const url = buildScrimInviteUrl(slug, this.baseOriginAndPath);
    if (!url) return '';

    try {
      if (this.copyToClipboardFn) {
        await this.copyToClipboardFn(url);
      } else if (
        typeof navigator !== 'undefined' &&
        navigator.clipboard &&
        typeof navigator.clipboard.writeText === 'function'
      ) {
        await navigator.clipboard.writeText(url);
      }
    } catch {
      // Clipboard API may be unavailable in restricted contexts; still emit callback & visual confirmation.
    }

    this.callbacks.onCopyInviteLink?.(slug, url);
    this.setCopiedFeedback(true);
    return url;
  }

  /** Cleanly unmounts DOM elements, event listeners, and timers. */
  dispose(): void {
    if (this.copiedTimer !== null) {
      clearTimeout(this.copiedTimer);
      this.copiedTimer = null;
    }
    this.copiedActive = false;

    this.createBtn?.removeEventListener('click', this.onCreateClickBound);
    this.copyBtn?.removeEventListener('click', this.onCopyClickBound);
    this.readyBtn?.removeEventListener('click', this.onReadyClickBound);
    this.botsBtn?.removeEventListener('click', this.onBotsClickBound);
    this.lockBtn?.removeEventListener('click', this.onLockClickBound);
    this.swapBtn?.removeEventListener('click', this.onSwapClickBound);
    this.startBtn?.removeEventListener('click', this.onStartClickBound);
    this.resetBtn?.removeEventListener('click', this.onResetClickBound);

    if (this.rootEl && this.rootEl.parentElement) {
      this.rootEl.parentElement.removeChild(this.rootEl);
    }
    if (this.bannerEl && this.bannerEl.parentElement) {
      this.bannerEl.parentElement.removeChild(this.bannerEl);
    }

    this.playerChips.length = 0;
    this.rootEl = null;
    this.entryEl = null;
    this.createBtn = null;
    this.cardEl = null;
    this.phasePillEl = null;
    this.codeBadgeEl = null;
    this.lockBadgeEl = null;
    this.copyBtn = null;
    this.readyBtn = null;
    this.readyCountEl = null;
    this.playersEl = null;
    this.hostRowEl = null;
    this.botsBtn = null;
    this.lockBtn = null;
    this.swapBtn = null;
    this.startBtn = null;
    this.resetBtn = null;
    this.bannerEl = null;
    this.bannerTitleEl = null;
    this.bannerSubEl = null;

    this.mounted = false;
    this.bannerMounted = false;
    this.bannerVisible = false;
    this.lastDigest = '';
    this.lastBannerDigest = '';
  }

  private emitHostAction(action: ScrimHostAction): void {
    const patch = scrimHostActionToConfigPatch(action, this.lastState);
    this.callbacks.onHostConfig?.(patch);
    this.callbacks.onHostAction?.(action);
  }

  private setCopiedFeedback(active: boolean): void {
    if (this.copiedTimer !== null) {
      clearTimeout(this.copiedTimer);
      this.copiedTimer = null;
    }
    this.copiedActive = active;
    if (active) {
      this.copiedTimer = setTimeout(() => {
        this.copiedTimer = null;
        this.copiedActive = false;
        this.renderPanel(this.lastState, this.lastContext);
      }, this.copiedDurationMs);
    }
    this.renderPanel(this.lastState, this.lastContext);
  }

  private injectFallbackStyleOnce(): void {
    if (typeof document === 'undefined' || !document.head) return;
    if (typeof document.getElementById === 'function' && document.getElementById(SCRIM_STYLE_ID)) {
      return;
    }
    const style = document.createElement('style');
    style.id = SCRIM_STYLE_ID;
    style.textContent = SCRIM_FALLBACK_CSS;
    document.head.appendChild(style);
  }

  private renderPanel(scrim: ScrimState | null, ctx: ScrimUpdateContext): boolean {
    if (!this.mounted || !this.entryEl || !this.cardEl) {
      return false;
    }

    const digest = buildScrimStateDigest(scrim, ctx, this.copiedActive);
    if (digest === this.lastDigest) {
      return false;
    }
    this.lastDigest = digest;

    if (!scrim || !scrim.isScrim) {
      this.entryEl.style.display = 'flex';
      this.cardEl.style.display = 'none';
      this.renderCount++;
      return true;
    }

    const summary = computeScrimReadySummary(scrim, ctx);
    const secs = normalizeCountdownSeconds(ctx.countdownMs);
    const safeSlug = sanitizeDisplayToken(scrim.slug ?? '', 32, 'scrim');

    this.entryEl.style.display = 'none';
    this.cardEl.style.display = 'flex';

    // Phase pill & scrim badges
    if (this.phasePillEl) {
      let phaseText = 'WARMUP';
      if (scrim.phase === 'warmup' && secs > 0) phaseText = `LIVE IN ${secs}s`;
      else if (scrim.phase === 'live') {
        phaseText = scrim.halftimeSwapped
          ? 'LIVE • H2'
          : scrim.halftimeAtScore && scrim.halftimeAtScore > 0
            ? 'LIVE • H1'
            : 'LIVE';
      } else if (scrim.phase === 'halftime') {
        phaseText = secs > 0 ? `HALFTIME • ${secs}s` : 'HALFTIME';
      } else if (scrim.phase === 'complete') {
        phaseText = 'COMPLETE';
      }

      this.phasePillEl.textContent = phaseText;
      this.phasePillEl.classList?.toggle('dp3-scrim-phase-live', scrim.phase === 'live');
      this.phasePillEl.classList?.toggle('dp3-scrim-phase-halftime', scrim.phase === 'halftime');
      this.phasePillEl.classList?.toggle('dp3-scrim-phase-complete', scrim.phase === 'complete');
    }

    if (this.codeBadgeEl) {
      this.codeBadgeEl.textContent = `#${safeSlug}`;
    }

    if (this.lockBadgeEl) {
      this.lockBadgeEl.style.display = scrim.teamsLocked ? 'inline-block' : 'none';
    }

    if (this.copyBtn) {
      this.copyBtn.disabled = !scrim.slug || !normalizeScrimSlug(scrim.slug);
      this.copyBtn.textContent = this.copiedActive ? 'Copied!' : 'Copy Invite Link';
      this.copyBtn.classList?.toggle('dp3-scrim-btn-copied', this.copiedActive);
    }

    // Ready-up toggle pill + live counter
    if (this.readyBtn) {
      const canToggleReady = scrim.phase === 'warmup' || scrim.phase === 'halftime';
      this.readyBtn.disabled = !canToggleReady;
      this.readyBtn.setAttribute('aria-pressed', summary.localReady ? 'true' : 'false');
      this.readyBtn.classList?.toggle('dp3-scrim-is-ready', summary.localReady && canToggleReady);
      if (scrim.phase === 'live') {
        this.readyBtn.textContent = 'MATCH LIVE';
      } else if (scrim.phase === 'complete') {
        this.readyBtn.textContent = 'MATCH COMPLETE';
      } else {
        this.readyBtn.textContent = summary.localReady ? 'UNREADY' : 'READY UP';
      }
    }

    if (this.readyCountEl) {
      this.readyCountEl.textContent = summary.label;
      this.readyCountEl.classList?.toggle('dp3-scrim-all-ready', summary.allReady);
    }

    // Player ready-indicator dots (pooled, zero createElement churn)
    this.renderPlayerChips(scrim, ctx.players);

    // Host-only controls row (strictly shown only when `summary.isHost`)
    if (this.hostRowEl) {
      this.hostRowEl.style.display = summary.isHost ? 'flex' : 'none';
    }
    if (summary.isHost) {
      if (this.botsBtn) {
        this.botsBtn.textContent = scrim.botsEnabled ? 'Bots: On' : 'Bots: Off';
        this.botsBtn.classList?.toggle('dp3-scrim-btn-active', scrim.botsEnabled);
      }
      if (this.lockBtn) {
        this.lockBtn.textContent = scrim.teamsLocked ? 'Unlock Teams' : 'Lock Teams';
        this.lockBtn.classList?.toggle('dp3-scrim-btn-active', scrim.teamsLocked);
      }
      if (this.startBtn) {
        this.startBtn.disabled = scrim.phase === 'live';
        this.startBtn.textContent = scrim.phase === 'halftime' ? 'Start Half 2' : 'Start Match';
      }
      if (this.resetBtn) {
        this.resetBtn.style.display =
          scrim.phase === 'live' || scrim.phase === 'complete' ? 'inline-block' : 'none';
      }
    }

    this.renderCount++;
    return true;
  }

  private renderPlayerChips(scrim: ScrimState, players?: readonly ScrimPlayerLike[]): void {
    if (!this.playersEl) return;

    const readySet = new Set<string>(scrim.readyPlayerIds ?? []);
    const humans: ScrimPlayerLike[] = [];
    if (Array.isArray(players)) {
      for (let i = 0; i < players.length; i++) {
        const p = players[i];
        if (!isActiveHumanScrimPlayer(p)) continue;
        humans.push(p);
      }
    }

    if (humans.length === 0) {
      this.playersEl.style.display = 'none';
      for (let i = 0; i < this.playerChips.length; i++) {
        const slot = this.playerChips[i];
        if (slot.visible) {
          slot.chip.style.display = 'none';
          slot.visible = false;
        }
      }
      return;
    }

    this.playersEl.style.display = 'flex';
    const hasOverflow = humans.length > MAX_SCRIM_PLAYER_CHIPS;
    const renderLimit = hasOverflow ? MAX_SCRIM_PLAYER_CHIPS - 1 : humans.length;

    for (let i = 0; i < this.playerChips.length; i++) {
      const slot = this.playerChips[i];
      if (i < renderLimit) {
        const p = humans[i];
        const isReady = p.ready === true || readySet.has(p.id);
        const isHost =
          p.isHost === true || (typeof scrim.hostPlayerId === 'string' && scrim.hostPlayerId === p.id);
        slot.chip.style.display = 'inline-flex';
        slot.chip.style.borderColor = resolvePlayerTeamCss(p);
        slot.dot.style.display = 'inline-block';
        slot.dot.classList?.toggle('dp3-scrim-dot-ready', isReady);
        slot.name.textContent = sanitizeDisplayToken(p.name, 20, 'Player');
        slot.host.style.display = isHost ? 'inline' : 'none';
        slot.visible = true;
      } else if (hasOverflow && i === MAX_SCRIM_PLAYER_CHIPS - 1) {
        const extra = humans.length - renderLimit;
        slot.chip.style.display = 'inline-flex';
        slot.chip.style.borderColor = SCRIM_TEAM_CSS[0];
        slot.dot.style.display = 'none';
        slot.dot.classList?.toggle('dp3-scrim-dot-ready', false);
        slot.name.textContent = `+${extra} more`;
        slot.host.style.display = 'none';
        slot.visible = true;
      } else if (slot.visible) {
        slot.chip.style.display = 'none';
        slot.visible = false;
      }
    }
  }
}
