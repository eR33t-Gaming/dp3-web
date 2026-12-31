import {
  DEFAULT_TEAM_COLORS,
  getTeamColor,
  type TeamColor,
  type TeamColorsMap,
  type TeamId,
} from '@dp3/bsp';
import { displayPlayerName, HUD_TEAM_COLORS, updateText } from './hud/presentation.js';
import { MARKER_PROFILES, type HitZone, type MarkerId } from '@dp3/sim';

// ============================================================================
// DP3: Repainted — Live Spectator Broadcast Suite & 3-Second Instant Killcam HUD
//
// - Strictly XSS-safe (`createElement` + `textContent` ONLY; zero HTML string sinks).
// - Zero GPU blur filters (locks 180-360 Hz WebGPU performance!).
// - Strict dirty-checking: 0 DOM writes when hidden or unchanged at 180-360 Hz!
// - 100% Headless/Node testable without JSDOM or Chrome.
// ============================================================================

export type BroadcastCameraMode = 'follow_1p' | 'chase_3p' | 'free' | 'auto_director';

export const BROADCAST_CAMERA_MODES: readonly BroadcastCameraMode[] = Object.freeze([
  'follow_1p',
  'chase_3p',
  'free',
  'auto_director',
]);

export const BROADCAST_CAMERA_LABELS: Readonly<Record<BroadcastCameraMode, string>> = Object.freeze({
  follow_1p: 'Follow 1P',
  chase_3p: 'Chase 3P',
  free: 'Free Cam',
  auto_director: 'Auto-Director',
});

export const BROADCAST_HUD_ROOT_ID = 'dp3-spectator-broadcast-hud';
export const BROADCAST_HUD_STYLE_ID = 'dp3-spectator-broadcast-styles';
export const CASTER_CLEAN_BODY_CLASS = 'dp3-caster-clean';
export const MOBILE_VIEWER_BODY_CLASS = 'dp3-mobile-viewer';
export const MOBILE_BROADCAST_BREAKPOINT_PX = 900;
export const MAX_ROSTER_HOTKEY_SLOTS = 8;
export const DEFAULT_KILLCAM_DURATION_MS = 3000;

const TEAM_CSS_HEX: Readonly<Record<TeamColor | 'neutral', string>> = Object.freeze({
  ...HUD_TEAM_COLORS,
  neutral: '#cbd5e1',
});

export interface BroadcastPlayerInfo {
  readonly id: string;
  readonly name: string;
  readonly team: 0 | TeamId;
  readonly alive: boolean;
  readonly isSpectator?: boolean;
  readonly isBot?: boolean;
  readonly marker: MarkerId;
  readonly ammo: number;
  readonly hopperMax: number;
  readonly co2Percent: number;
  readonly kills: number;
  readonly deaths: number;
  readonly captures: number;
  readonly carryingFlagId?: string | null;
}

export interface BroadcastHudState {
  /** A single network snapshot can be displayed for several high-refresh frames. */
  readonly tick?: number;
  readonly active: boolean;
  readonly casterClean?: boolean;
  readonly cameraMode: BroadcastCameraMode;
  readonly followedPlayerId: string | null;
  readonly players: readonly BroadcastPlayerInfo[];
  readonly teamColors?: TeamColorsMap;
  readonly activeTeamCount?: 2 | 4;
  readonly canJoinMatch?: boolean;
  readonly rostersCollapsed?: boolean;
}

export interface KillcamState {
  readonly active: boolean;
  readonly remainingMs: number;
  readonly durationMs?: number;
  readonly attackerId?: string | null;
  readonly attackerName: string;
  readonly attackerTeam: 0 | TeamId;
  readonly attackerTeamColor?: TeamColor | 'neutral';
  readonly marker: MarkerId | string;
  readonly hitZone?: HitZone | 'grenade' | string | null;
  readonly distanceMeters?: number | null;
}

export interface SpectatorBroadcastCallbacks {
  onPrevPlayer?: () => void;
  onNextPlayer?: () => void;
  onCycleCameraMode?: (nextMode: BroadcastCameraMode) => void;
  onJumpToPlayer?: (playerId: string) => void;
  onJoinMatch?: () => void;
  onSkipKillcam?: () => void;
  onToggleRosters?: (collapsed: boolean) => void;
}

export interface SpectatorBroadcastHudOptions extends SpectatorBroadcastCallbacks {
  document?: Document | null;
  injectStyles?: boolean;
  /** Optional explicit viewport width override (used in headless tests & responsive previews). */
  viewportWidth?: number;
  /** Optional explicit coarse-pointer override (touch phones/tablets). */
  coarsePointer?: boolean;
}

export interface BroadcastRosterTeamGroup {
  readonly team: TeamId;
  readonly color: TeamColor;
  readonly hex: string;
  readonly players: readonly BroadcastPlayerInfo[];
}

export interface PartitionedBroadcastRosters {
  readonly leftTeams: readonly BroadcastRosterTeamGroup[];
  readonly rightTeams: readonly BroadcastRosterTeamGroup[];
  readonly hotkeySlots: readonly BroadcastPlayerInfo[];
}

// ----------------------------------------------------------------------------
// Pure Helpers
// ----------------------------------------------------------------------------

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function isBroadcastCameraMode(value: unknown): value is BroadcastCameraMode {
  return (
    value === 'follow_1p' ||
    value === 'chase_3p' ||
    value === 'free' ||
    value === 'auto_director'
  );
}

/** Detects compact / touch broadcast viewports (`<= 900px` or coarse pointer). */
export function isCompactMobileViewport(
  viewportWidth?: number | null,
  coarsePointer?: boolean | null,
): boolean {
  if (coarsePointer === true) return true;
  if (typeof viewportWidth === 'number' && Number.isFinite(viewportWidth) && viewportWidth > 0) {
    return viewportWidth <= MOBILE_BROADCAST_BREAKPOINT_PX;
  }
  return false;
}

/** Parses `?spectate=1` or `?spectate=true` URL query deep-link for caster-clean entry. */
export function parseSpectateDeepLink(search: string): boolean {
  if (typeof search !== 'string' || search.length === 0) return false;
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const raw = params.get('spectate')?.trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'caster';
}

/** Deterministic camera-mode cycle: `Follow 1P -> Chase 3P -> Free-Cam -> Auto-Director -> Follow 1P`. */
export function getNextBroadcastCameraMode(current: BroadcastCameraMode): BroadcastCameraMode {
  const idx = BROADCAST_CAMERA_MODES.indexOf(current);
  return BROADCAST_CAMERA_MODES[(idx + 1 + BROADCAST_CAMERA_MODES.length) % BROADCAST_CAMERA_MODES.length];
}

export function resolveBroadcastTeamColor(
  team: 0 | TeamId,
  teamColors?: TeamColorsMap,
  explicitColor?: TeamColor | 'neutral',
): TeamColor | 'neutral' {
  if (explicitColor) return explicitColor;
  if (team === 0) return 'neutral';
  return getTeamColor(teamColors ?? DEFAULT_TEAM_COLORS, team);
}

export function resolveBroadcastTeamHex(color: TeamColor | 'neutral'): string {
  return TEAM_CSS_HEX[color] ?? TEAM_CSS_HEX.neutral;
}

export function formatMarkerShortLabel(marker: MarkerId | string): string {
  if (typeof marker !== 'string' || marker.trim().length === 0) return 'MARKER';
  const key = marker.trim().toLowerCase() as MarkerId;
  const prof = MARKER_PROFILES[key];
  if (prof) return prof.name.toUpperCase();
  return marker.trim().toUpperCase().slice(0, 14);
}

export function formatHitZoneLabel(hitZone?: string | null): string {
  if (typeof hitZone !== 'string') return '';
  const low = hitZone.trim().toLowerCase();
  if (!low) return '';
  if (low === 'head') return 'HEAD';
  if (low === 'torso') return 'TORSO';
  if (low === 'arm_l' || low === 'arm_r' || low === 'arm') return 'ARM';
  if (low === 'leg') return 'LEG';
  if (low === 'grenade') return 'GRENADE';
  return low.toUpperCase().slice(0, 12);
}

export function computeKillcamProgress(
  remainingMs: number,
  durationMs = DEFAULT_KILLCAM_DURATION_MS,
): { frac: number; secondsText: string; tenths: number } {
  const safeDur = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : DEFAULT_KILLCAM_DURATION_MS;
  const safeRem = Number.isFinite(remainingMs) ? clamp(remainingMs, 0, safeDur) : 0;
  const frac = clamp(safeRem / safeDur, 0, 1);
  const tenths = Math.ceil(safeRem / 100);
  return {
    frac,
    secondsText: `${(tenths / 10).toFixed(1)}s`,
    tenths,
  };
}

/**
 * Partitions non-spectator players into left/right esports roster strips (`2-team` or `4-team`)
 * and builds the ordered `[1..8]` alive-player hotkey jump list.
 */
export function partitionBroadcastRosters(
  players: readonly BroadcastPlayerInfo[],
  activeTeamCount?: 2 | 4,
  teamColors?: TeamColorsMap,
): PartitionedBroadcastRosters {
  let inferredFour = activeTeamCount === 4;
  if (!inferredFour) {
    for (let i = 0; i < players.length; i++) {
      const p = players[i];
      if (!p.isSpectator && (p.team === 3 || p.team === 4)) {
        inferredFour = true;
        break;
      }
    }
  }
  const teamCount: 2 | 4 = inferredFour ? 4 : 2;
  const colors = teamColors ?? DEFAULT_TEAM_COLORS;

  const buckets: Record<TeamId, BroadcastPlayerInfo[]> = { 1: [], 2: [], 3: [], 4: [] };
  for (let i = 0; i < players.length; i++) {
    const p = players[i];
    if (p.isSpectator || p.team === 0) continue;
    if (p.team >= 1 && p.team <= teamCount) {
      buckets[p.team].push(p);
    }
  }

  // Alive players first, then highest kills/captures, deterministic name tie-break
  const sortRoster = (list: BroadcastPlayerInfo[]): BroadcastPlayerInfo[] =>
    list.sort((a, b) => {
      if (a.alive !== b.alive) return a.alive ? -1 : 1;
      if (a.kills !== b.kills) return b.kills - a.kills;
      return a.name.localeCompare(b.name);
    });

  const makeGroup = (team: TeamId): BroadcastRosterTeamGroup => {
    const color = getTeamColor(colors, team);
    return {
      team,
      color,
      hex: resolveBroadcastTeamHex(color),
      players: sortRoster(buckets[team]),
    };
  };

  const leftTeams: BroadcastRosterTeamGroup[] =
    teamCount === 4 ? [makeGroup(1), makeGroup(3)] : [makeGroup(1)];
  const rightTeams: BroadcastRosterTeamGroup[] =
    teamCount === 4 ? [makeGroup(2), makeGroup(4)] : [makeGroup(2)];

  const hotkeySlots: BroadcastPlayerInfo[] = [];
  const orderedGroups = [...leftTeams, ...rightTeams];
  for (let g = 0; g < orderedGroups.length && hotkeySlots.length < MAX_ROSTER_HOTKEY_SLOTS; g++) {
    const list = orderedGroups[g].players;
    for (let i = 0; i < list.length && hotkeySlots.length < MAX_ROSTER_HOTKEY_SLOTS; i++) {
      if (list[i].alive) {
        hotkeySlots.push(list[i]);
      }
    }
  }

  return { leftTeams, rightTeams, hotkeySlots };
}

// ----------------------------------------------------------------------------
// Self-Injected CSS (Strictly ZERO GPU blur filters — 180-360 Hz WebGPU Safe!)
// ----------------------------------------------------------------------------

const BROADCAST_HUD_CSS = `
#${BROADCAST_HUD_ROOT_ID} {
  position: fixed;
  inset: 0;
  z-index: 16;
  pointer-events: none;
  font-family: var(--readout, system-ui);
  font-size: var(--unit, 16px);
  color: var(--text, #eef3f8);
  user-select: none;
}
#${BROADCAST_HUD_ROOT_ID}.dp3-sbh-hidden,
body.hud-clean-mode #${BROADCAST_HUD_ROOT_ID} {
  display: none !important;
}
body.${CASTER_CLEAN_BODY_CLASS} .weapon-panel,
body.${CASTER_CLEAN_BODY_CLASS} .controls-hint,
body.${CASTER_CLEAN_BODY_CLASS} #grenade-cook-hud {
  display: none !important;
}

/* 3-Second Instant Killcam Banner */
#${BROADCAST_HUD_ROOT_ID} .dp3-kc-banner {
  position: fixed;
  top: max(85px, 6em);
  left: 50%;
  transform: translateX(-50%);
  min-width: 320px;
  max-width: min(520px, calc(100vw - 32px));
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 9px 14px 8px;
  border-radius: 10px;
  background: rgba(9, 13, 20, 0.93);
  border: 1px solid rgba(255, 79, 94, 0.52);
  box-shadow: 0 12px 30px rgba(0, 0, 0, 0.56);
  pointer-events: auto;
}
#${BROADCAST_HUD_ROOT_ID} .dp3-kc-banner.dp3-sbh-hidden {
  display: none;
}
#${BROADCAST_HUD_ROOT_ID} .dp3-kc-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
#${BROADCAST_HUD_ROOT_ID} .dp3-kc-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
#${BROADCAST_HUD_ROOT_ID} .dp3-kc-pill {
  font-family: var(--font-mono, 'JetBrains Mono', monospace);
  font-size: 10.5px;
  font-weight: 800;
  letter-spacing: 0.08em;
  padding: 3px 7px;
  border-radius: 5px;
  background: rgba(255, 79, 94, 0.22);
  border: 1px solid rgba(255, 79, 94, 0.6);
  color: #ffd5da;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
#${BROADCAST_HUD_ROOT_ID} .dp3-kc-attacker {
  font-size: 14px;
  font-weight: 800;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
#${BROADCAST_HUD_ROOT_ID} .dp3-kc-weapon {
  font-family: var(--font-mono, 'JetBrains Mono', monospace);
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.06em;
  padding: 2px 7px;
  border-radius: 5px;
  background: rgba(255, 255, 255, 0.07);
  border: 1px solid rgba(255, 255, 255, 0.16);
  color: #e2e8f0;
  white-space: nowrap;
}
#${BROADCAST_HUD_ROOT_ID} .dp3-kc-skip {
  cursor: pointer;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.22);
  background: rgba(255, 255, 255, 0.08);
  color: #f1f5f9;
  font-family: var(--font-mono, 'JetBrains Mono', monospace);
  font-size: 10px;
  font-weight: 700;
  padding: 4px 8px;
  white-space: nowrap;
}
#${BROADCAST_HUD_ROOT_ID} .dp3-kc-skip:hover {
  border-color: rgba(57, 211, 83, 0.72);
  background: rgba(57, 211, 83, 0.16);
  color: #ffffff;
}
#${BROADCAST_HUD_ROOT_ID} .dp3-kc-track {
  width: 100%;
  height: 4px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.12);
  overflow: hidden;
}
#${BROADCAST_HUD_ROOT_ID} .dp3-kc-bar {
  width: 100%;
  height: 100%;
  transform-origin: left center;
  background: linear-gradient(90deg, #ff4f5e, #fbbf24);
}

/* Bottom-Center Esports Broadcast Control Dock */
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-dock {
  position: fixed;
  bottom: var(--safe-y, 18px);
  left: 50%;
  transform: translateX(-50%);
  width: min(44em, calc(100vw - 32px));
  padding: .68em .92em;
  border-radius: .38em;
  background: linear-gradient(100deg, #15212afc, #0a0f15f7 58%);
  border: 1px solid var(--rule, #ffffff21);
  border-top: .14em solid #38bdf8;
  box-shadow: 0 4px 20px #0006;
  pointer-events: auto;
}
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-dock.dp3-sbh-hidden { display: none; }
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-dock-top,
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-controls,
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-telemetry,
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-btn-group {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: .85em;
}
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-player-block {
  display: grid;
  grid-template-columns: max-content max-content;
  column-gap: .58em;
  align-items: baseline;
  min-width: 0;
}
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-team-badge,
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-cam-pill {
  font-size: .72em;
  letter-spacing: .06em;
  font-weight: 700;
  color: #bacbdc;
}
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-player-name {
  grid-column: 1 / -1;
  font: 700 1.3em/1.1 var(--display, system-ui);
  color: #f8fafc;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 10em;
}
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-player-name.is-bot::after {
  content: ' BOT';
  font: 700 .52em var(--readout, system-ui);
  color: #b8c7d0;
  letter-spacing: .05em;
}
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-telemetry {
  font: 700 .91em var(--readout, system-ui);
  color: #edf4fc;
  white-space: nowrap;
}
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-marker { font-family: var(--display, system-ui); }
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-meter-group {
  display: inline-flex;
  flex-direction: column;
  gap: .24em;
}
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-dock:not(.has-player) :is(.dp3-sbh-marker, .dp3-sbh-meter-group, .dp3-sbh-cam-pill) {
  display: none;
}
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-meter {
  width: 100%;
  height: 3px;
  border-radius: 2px;
  background: #ffffff26;
  overflow: hidden;
}
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-meter-fill {
  display: block;
  height: 100%;
  transform-origin: left center;
  background: var(--accent, #9dff22);
}
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-meter-fill.co2 { background: #66c0ff; }
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-kdc { color: #cfdae5; }
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-controls {
  padding-top: .53em;
  margin-top: .6em;
  border-top: 1px solid #ffffff1f;
}
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-btn-group { gap: .42em; }
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-btn {
  cursor: pointer;
  white-space: nowrap;
  border-radius: .32em;
  border: 1px solid #ffffff26;
  background: #ffffff0c;
  color: #f1f5f8;
  font: 700 .79em var(--readout, system-ui);
  padding: .43em .65em;
}
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-kbd-hint { font-weight: 500; color: #bdcad7; }
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-btn:hover { background: #ffffff20; }
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-btn.join {
  background: #9dff2217;
  border-color: #9dff22a8;
  color: #cbff88;
}
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-btn.join:hover { background: #9dff223d; }
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-btn.dp3-sbh-hidden { display: none; }

/* Collapsible Left & Right Broadcast Roster Strips */
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-roster-drawer {
  display: contents;
}
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-roster-drawer.dp3-sbh-hidden {
  display: none;
}
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-roster {
  position: fixed;
  top: 200px;
  width: 14.25em;
  max-height: calc(100dvh - 200px - 8.6em);
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
  pointer-events: auto;
}
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-roster.left {
  left: var(--safe-x, 14px);
}
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-roster.right {
  right: var(--safe-x, 14px);
}
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-roster.dp3-sbh-hidden {
  display: none;
}
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-team-card {
  display: flex;
  flex-direction: column;
  flex: none;
  overflow: hidden;
  border-radius: .32em;
  background: var(--plate, #090e14f0);
  border: 1px solid #ffffff21;
}
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-team-head {
  font-weight: 700;
  font-size: .77em;
  letter-spacing: .08em;
  padding: .61em .92em;
  background: color-mix(in srgb, var(--team) 13%, transparent);
}
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-prow {
  cursor: pointer;
  display: grid;
  grid-template-columns: 1em minmax(0, 1fr) auto;
  align-items: center;
  gap: .56em;
  padding: .49em .68em;
  border: 0;
  border-top: 1px solid #ffffff17;
  background: transparent;
  color: #f5f7f8;
  text-align: left;
  font: 700 .93em/1.28 var(--readout, system-ui);
}
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-prow:hover { background: #ffffff17; }
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-prow.is-followed {
  background: color-mix(in srgb, var(--team) 22%, transparent);
  box-shadow: inset .2em 0 var(--team);
}
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-prow.is-tagged { color: #adb9c5; }
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-slot {
  font-size: .78em;
  text-align: center;
  color: #cbd5e1;
}
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-pname {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-pmeta {
  display: inline-flex;
  align-items: center;
  gap: .3em;
  font-size: .8em;
  font-weight: 500;
  color: #c1ccd4;
  white-space: nowrap;
}
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-flag {
  color: #ffd24c;
  font-weight: 800;
}
#${BROADCAST_HUD_ROOT_ID} .dp3-sbh-btn.is-active {
  border-color: rgba(56, 189, 248, 0.72);
  background: rgba(56, 189, 248, 0.2);
  color: #ffffff;
}

@media (min-height: 820px) {
  #${BROADCAST_HUD_ROOT_ID} .dp3-sbh-roster {
    top: 25vh;
    max-height: calc(75dvh - 8.6em);
  }
}
@media (max-height: 580px) and (min-width: 901px) and (pointer: fine) {
  #${BROADCAST_HUD_ROOT_ID} .dp3-sbh-roster {
    top: 89px;
    max-height: calc(100dvh - 200px);
    font-size: 12px;
  }
}

/* Mobile-First Touch & Safe-Area Broadcast Layout (Pixel 11 Portrait 412x915 & Landscape 915x412) */
body.${MOBILE_VIEWER_BODY_CLASS} #${BROADCAST_HUD_ROOT_ID} .dp3-sbh-kbd-hint,
body.${MOBILE_VIEWER_BODY_CLASS} #${BROADCAST_HUD_ROOT_ID} .dp3-sbh-slot,
#${BROADCAST_HUD_ROOT_ID}.dp3-sbh-mobile .dp3-sbh-kbd-hint,
#${BROADCAST_HUD_ROOT_ID}.dp3-sbh-mobile .dp3-sbh-slot {
  display: none !important;
}
body.${MOBILE_VIEWER_BODY_CLASS} #${BROADCAST_HUD_ROOT_ID} .dp3-sbh-dock,
#${BROADCAST_HUD_ROOT_ID}.dp3-sbh-mobile .dp3-sbh-dock {
  bottom: max(10px, env(safe-area-inset-bottom));
  left: max(10px, env(safe-area-inset-left));
  right: max(10px, env(safe-area-inset-right));
  transform: none;
  width: auto;
  max-width: calc(100vw - 20px);
  padding: 8px 10px;
  gap: 6px;
}
body.${MOBILE_VIEWER_BODY_CLASS} #${BROADCAST_HUD_ROOT_ID} .dp3-sbh-controls,
#${BROADCAST_HUD_ROOT_ID}.dp3-sbh-mobile .dp3-sbh-controls {
  gap: 6px;
  flex-wrap: wrap;
}
body.${MOBILE_VIEWER_BODY_CLASS} #${BROADCAST_HUD_ROOT_ID} .dp3-sbh-btn-group,
#${BROADCAST_HUD_ROOT_ID}.dp3-sbh-mobile .dp3-sbh-btn-group {
  flex-wrap: wrap;
  gap: 6px;
}
body.${MOBILE_VIEWER_BODY_CLASS} #${BROADCAST_HUD_ROOT_ID} .dp3-sbh-btn,
#${BROADCAST_HUD_ROOT_ID}.dp3-sbh-mobile .dp3-sbh-btn {
  min-height: 40px;
  min-width: 44px;
  padding: 8px 11px;
  font-size: 11px;
  touch-action: manipulation;
}
body.${MOBILE_VIEWER_BODY_CLASS} #${BROADCAST_HUD_ROOT_ID} .dp3-kc-banner,
#${BROADCAST_HUD_ROOT_ID}.dp3-sbh-mobile .dp3-kc-banner {
  top: max(12px, env(safe-area-inset-top));
  min-width: 0;
  width: min(440px, calc(100vw - 20px - env(safe-area-inset-left) - env(safe-area-inset-right)));
  padding: 8px 10px;
}
body.${MOBILE_VIEWER_BODY_CLASS} #${BROADCAST_HUD_ROOT_ID} .dp3-kc-skip,
#${BROADCAST_HUD_ROOT_ID}.dp3-sbh-mobile .dp3-kc-skip {
  min-height: 40px;
  min-width: 56px;
  padding: 8px 12px;
  font-size: 11px;
  touch-action: manipulation;
}
body.${MOBILE_VIEWER_BODY_CLASS} #${BROADCAST_HUD_ROOT_ID} .dp3-sbh-roster-drawer,
#${BROADCAST_HUD_ROOT_ID}.dp3-sbh-mobile .dp3-sbh-roster-drawer {
  position: fixed;
  left: max(10px, env(safe-area-inset-left));
  right: max(10px, env(safe-area-inset-right));
  bottom: calc(137px + env(safe-area-inset-bottom));
  max-height: min(44vh, 300px);
  overflow-y: auto;
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 8px;
  padding: 8px;
  border-radius: 12px;
  background: rgba(9, 13, 20, 0.95);
  border: 1px solid rgba(255, 255, 255, 0.16);
  box-shadow: 0 12px 30px rgba(0, 0, 0, 0.62);
  pointer-events: auto;
}
body.${MOBILE_VIEWER_BODY_CLASS} #${BROADCAST_HUD_ROOT_ID} .dp3-sbh-roster-drawer.dp3-sbh-hidden,
#${BROADCAST_HUD_ROOT_ID}.dp3-sbh-mobile .dp3-sbh-roster-drawer.dp3-sbh-hidden {
  display: none;
}
body.${MOBILE_VIEWER_BODY_CLASS} #${BROADCAST_HUD_ROOT_ID} .dp3-sbh-roster,
#${BROADCAST_HUD_ROOT_ID}.dp3-sbh-mobile .dp3-sbh-roster {
  position: static;
  top: auto;
  left: auto;
  right: auto;
  width: auto;
  max-height: none;
  overflow: visible;
}
body.${MOBILE_VIEWER_BODY_CLASS} #${BROADCAST_HUD_ROOT_ID} .dp3-sbh-prow,
#${BROADCAST_HUD_ROOT_ID}.dp3-sbh-mobile .dp3-sbh-prow {
  grid-template-columns: minmax(0, 1fr) auto;
  min-height: 40px;
  padding: 8px 9px;
  touch-action: manipulation;
}
@media (max-width: 900px), (pointer: coarse) {
  #${BROADCAST_HUD_ROOT_ID} .dp3-sbh-dock-top { gap: 6px; }
  #${BROADCAST_HUD_ROOT_ID} .dp3-sbh-telemetry { gap: 7px; font-size: 10.5px; }
  #${BROADCAST_HUD_ROOT_ID} .dp3-kc-left { flex-wrap: wrap; gap: 5px; }
}
/* In landscape use the available width for all four teams, above the camera dock. */
@media (min-width: 720px) {
  #hud #${BROADCAST_HUD_ROOT_ID}.dp3-sbh-mobile .dp3-sbh-roster-drawer {
    grid-template-columns: repeat(auto-fit, minmax(155px, 1fr));
    bottom: calc(137px + env(safe-area-inset-bottom));
    max-height: min(48dvh, 100dvh - 225px);
  }
  #hud #${BROADCAST_HUD_ROOT_ID}.dp3-sbh-mobile .dp3-sbh-roster:not(.dp3-sbh-hidden) {
    display: contents;
  }
}
@media (max-height: 480px) {
  #${BROADCAST_HUD_ROOT_ID}.dp3-sbh-mobile .dp3-sbh-meter { width: 38px; }
}
@media (max-width: 640px) {
  #hud #${BROADCAST_HUD_ROOT_ID} .dp3-sbh-dock-top {
    align-items: stretch;
    flex-direction: column;
    gap: 8px;
  }
  #hud #${BROADCAST_HUD_ROOT_ID} .dp3-sbh-player-block {
    display: flex;
    gap: 6px;
    align-items: center;
  }
  #hud #${BROADCAST_HUD_ROOT_ID} .dp3-sbh-player-name {
    font-size: 16px;
    max-width: none;
  }
  #hud #${BROADCAST_HUD_ROOT_ID} .dp3-sbh-telemetry {
    font-size: clamp(10px, 3vw, 13px);
    gap: 5px;
  }
  #hud #${BROADCAST_HUD_ROOT_ID} .dp3-sbh-controls {
    display: grid;
    grid-template-columns: minmax(40px, auto) minmax(40px, auto) auto 1fr minmax(40px, auto);
    gap: 3px;
  }
  #hud #${BROADCAST_HUD_ROOT_ID} .dp3-sbh-btn-group { display: contents; }
  #hud #${BROADCAST_HUD_ROOT_ID} .dp3-sbh-btn {
    min-width: 0;
    padding-inline: clamp(4px, 1.6vw, 10px);
  }
  #hud #${BROADCAST_HUD_ROOT_ID} .dp3-sbh-roster-drawer {
    max-height: min(44vh, 300px, 100dvh - 220px);
  }
}
`;

// ----------------------------------------------------------------------------
// SpectatorBroadcastHudController
// ----------------------------------------------------------------------------

export class SpectatorBroadcastHudController {
  private readonly doc: Document | null;
  private readonly callbacks: SpectatorBroadcastCallbacks;
  private readonly injectStyles: boolean;
  private readonly explicitViewportWidth?: number;
  private readonly explicitCoarsePointer?: boolean;

  private rootEl: HTMLElement | null = null;
  private killcamEl: HTMLElement | null = null;
  private kcPillEl: HTMLElement | null = null;
  private kcAttackerEl: HTMLElement | null = null;
  private kcWeaponEl: HTMLElement | null = null;
  private kcBarEl: HTMLElement | null = null;
  private kcSkipBtnEl: HTMLButtonElement | null = null;

  private dockEl: HTMLElement | null = null;
  private camPillEl: HTMLElement | null = null;
  private teamBadgeEl: HTMLElement | null = null;
  private playerNameEl: HTMLElement | null = null;
  private markerEl: HTMLElement | null = null;
  private hopperTextEl: HTMLElement | null = null;
  private hopperFillEl: HTMLElement | null = null;
  private co2TextEl: HTMLElement | null = null;
  private co2FillEl: HTMLElement | null = null;
  private kdcEl: HTMLElement | null = null;
  private joinBtnEl: HTMLButtonElement | null = null;
  private rostersToggleBtnEl: HTMLButtonElement | null = null;

  private rosterDrawerEl: HTMLElement | null = null;
  private leftRosterEl: HTMLElement | null = null;
  private rightRosterEl: HTMLElement | null = null;

  private readonly staticCleanups: (() => void)[] = [];
  private readonly rosterCleanups: (() => void)[] = [];

  private broadcastActive = false;
  private killcamActive = false;
  private casterClean = false;
  private rostersCollapsed = false;
  private mobileLayout = false;
  private userToggledRosters = false;
  private currentCameraMode: BroadcastCameraMode = 'chase_3p';
  private hotkeyPlayerIds: string[] = [];

  // Dirty-check state (strictly 0 DOM writes when hidden or unchanged!)
  private lastRootVisible: boolean | null = null;
  private lastDockVisible: boolean | null = null;
  private lastKillcamVisible: boolean | null = null;
  private lastTick?: number;
  private lastFollowedId: string | null = null;
  private lastCanJoin = false;
  private lastDockDigest = '';
  private lastRosterDigest = '';
  private lastKillcamDigest = '';
  private renderCount = 0;
  private killcamRenderCount = 0;
  private destroyed = false;

  constructor(options: SpectatorBroadcastHudOptions = {}) {
    this.doc =
      options.document !== undefined
        ? options.document
        : typeof document !== 'undefined'
          ? document
          : null;
    this.injectStyles = options.injectStyles !== false;
    this.explicitViewportWidth = options.viewportWidth;
    this.explicitCoarsePointer = options.coarsePointer;
    this.mobileLayout = this.detectMobileLayout();
    if (this.mobileLayout) {
      this.rostersCollapsed = true;
    }
    this.callbacks = {
      onPrevPlayer: options.onPrevPlayer,
      onNextPlayer: options.onNextPlayer,
      onCycleCameraMode: options.onCycleCameraMode,
      onJumpToPlayer: options.onJumpToPlayer,
      onJoinMatch: options.onJoinMatch,
      onSkipKillcam: options.onSkipKillcam,
      onToggleRosters: options.onToggleRosters,
    };
  }

  mount(parent?: HTMLElement | null): HTMLElement | null {
    if (this.destroyed || !this.doc) return null;
    if (this.rootEl) return this.rootEl;

    if (this.injectStyles) {
      this.ensureStyleInjected();
    }

    const doc = this.doc;
    const root = doc.createElement('div');
    root.id = BROADCAST_HUD_ROOT_ID;
    root.className = 'dp3-sbh-hidden';
    root.setAttribute('aria-label', 'Live Spectator Broadcast HUD');

    // --- 1. 3-Second Instant Killcam Banner ---
    const kc = doc.createElement('div');
    kc.id = 'dp3-killcam-banner';
    kc.className = 'dp3-kc-banner dp3-sbh-hidden';
    kc.setAttribute('role', 'status');
    kc.setAttribute('aria-live', 'polite');

    const kcTop = doc.createElement('div');
    kcTop.className = 'dp3-kc-top';

    const kcLeft = doc.createElement('div');
    kcLeft.className = 'dp3-kc-left';
    const kcPill = doc.createElement('span');
    kcPill.id = 'dp3-kc-pill';
    kcPill.className = 'dp3-kc-pill';
    kcPill.textContent = 'KILLCAM • 3.0s';
    const kcAttacker = doc.createElement('span');
    kcAttacker.id = 'dp3-kc-attacker';
    kcAttacker.className = 'dp3-kc-attacker';
    const kcWeapon = doc.createElement('span');
    kcWeapon.id = 'dp3-kc-weapon';
    kcWeapon.className = 'dp3-kc-weapon';
    kcLeft.appendChild(kcPill);
    kcLeft.appendChild(kcAttacker);
    kcLeft.appendChild(kcWeapon);

    const kcSkip = doc.createElement('button');
    kcSkip.type = 'button';
    kcSkip.id = 'dp3-kc-skip-btn';
    kcSkip.className = 'dp3-kc-skip';
    kcSkip.setAttribute('aria-label', 'Skip Killcam');
    const kcSkipHintLead = doc.createElement('span');
    kcSkipHintLead.className = 'dp3-sbh-kbd-hint';
    kcSkipHintLead.textContent = '[Space] ';
    const kcSkipLbl = doc.createElement('span');
    kcSkipLbl.className = 'dp3-sbh-btn-lbl';
    kcSkipLbl.textContent = 'Skip';
    const kcSkipHintTail = doc.createElement('span');
    kcSkipHintTail.className = 'dp3-sbh-kbd-hint';
    kcSkipHintTail.textContent = ' Killcam';
    kcSkip.appendChild(kcSkipHintLead);
    kcSkip.appendChild(kcSkipLbl);
    kcSkip.appendChild(kcSkipHintTail);
    this.bindStatic(kcSkip, 'click', () => this.callbacks.onSkipKillcam?.());

    kcTop.appendChild(kcLeft);
    kcTop.appendChild(kcSkip);

    const kcTrack = doc.createElement('div');
    kcTrack.className = 'dp3-kc-track';
    const kcBar = doc.createElement('div');
    kcBar.id = 'dp3-kc-bar';
    kcBar.className = 'dp3-kc-bar';
    kcTrack.appendChild(kcBar);

    kc.appendChild(kcTop);
    kc.appendChild(kcTrack);
    root.appendChild(kc);

    // --- 2. Collapsible Left & Right Roster Strips (becomes tidy Players Drawer on mobile!) ---
    const rosterDrawer = doc.createElement('div');
    rosterDrawer.id = 'dp3-sbh-roster-drawer';
    rosterDrawer.className = 'dp3-sbh-roster-drawer dp3-sbh-hidden';
    rosterDrawer.setAttribute('aria-label', 'Match Players Drawer');

    const leftRoster = doc.createElement('aside');
    leftRoster.id = 'dp3-sbh-roster-left';
    leftRoster.className = 'dp3-sbh-roster left dp3-sbh-hidden';
    leftRoster.setAttribute('aria-label', 'Left Team Roster');

    const rightRoster = doc.createElement('aside');
    rightRoster.id = 'dp3-sbh-roster-right';
    rightRoster.className = 'dp3-sbh-roster right dp3-sbh-hidden';
    rightRoster.setAttribute('aria-label', 'Right Team Roster');

    rosterDrawer.appendChild(leftRoster);
    rosterDrawer.appendChild(rightRoster);
    root.appendChild(rosterDrawer);

    // --- 3. Bottom-Center Broadcast Control Dock ---
    const dock = doc.createElement('div');
    dock.id = 'dp3-sbh-dock';
    dock.className = 'dp3-sbh-dock dp3-sbh-hidden';

    const dockTop = doc.createElement('div');
    dockTop.className = 'dp3-sbh-dock-top';

    const pBlock = doc.createElement('div');
    pBlock.className = 'dp3-sbh-player-block';
    const camPill = doc.createElement('span');
    camPill.id = 'dp3-sbh-cam-pill';
    camPill.className = 'dp3-sbh-cam-pill';
    const teamBadge = doc.createElement('span');
    teamBadge.id = 'dp3-sbh-team-badge';
    teamBadge.className = 'dp3-sbh-team-badge';
    const playerName = doc.createElement('span');
    playerName.id = 'dp3-sbh-player-name';
    playerName.className = 'dp3-sbh-player-name';
    pBlock.appendChild(camPill);
    pBlock.appendChild(teamBadge);
    pBlock.appendChild(playerName);

    const tel = doc.createElement('div');
    tel.className = 'dp3-sbh-telemetry';

    const markerEl = doc.createElement('span');
    markerEl.id = 'dp3-sbh-marker';
    markerEl.className = 'dp3-sbh-marker';

    const hopperGroup = doc.createElement('span');
    hopperGroup.className = 'dp3-sbh-meter-group';
    const hopperText = doc.createElement('span');
    hopperText.id = 'dp3-sbh-hopper-text';
    const hopperMeter = doc.createElement('span');
    hopperMeter.className = 'dp3-sbh-meter';
    const hopperFill = doc.createElement('span');
    hopperFill.id = 'dp3-sbh-hopper-fill';
    hopperFill.className = 'dp3-sbh-meter-fill hopper';
    hopperMeter.appendChild(hopperFill);
    hopperGroup.appendChild(hopperText);
    hopperGroup.appendChild(hopperMeter);

    const co2Group = doc.createElement('span');
    co2Group.className = 'dp3-sbh-meter-group';
    const co2Text = doc.createElement('span');
    co2Text.id = 'dp3-sbh-co2-text';
    const co2Meter = doc.createElement('span');
    co2Meter.className = 'dp3-sbh-meter';
    const co2Fill = doc.createElement('span');
    co2Fill.id = 'dp3-sbh-co2-fill';
    co2Fill.className = 'dp3-sbh-meter-fill co2';
    co2Meter.appendChild(co2Fill);
    co2Group.appendChild(co2Text);
    co2Group.appendChild(co2Meter);

    const kdcEl = doc.createElement('span');
    kdcEl.id = 'dp3-sbh-kdc';
    kdcEl.className = 'dp3-sbh-kdc';

    tel.appendChild(markerEl);
    tel.appendChild(hopperGroup);
    tel.appendChild(co2Group);
    tel.appendChild(kdcEl);

    dockTop.appendChild(pBlock);
    dockTop.appendChild(tel);

    const controlsRow = doc.createElement('div');
    controlsRow.className = 'dp3-sbh-controls';

    const makeDockButton = (id: string, label: string, kbdHint?: string): HTMLButtonElement => {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.id = id;
      btn.className = 'dp3-sbh-btn';
      const lbl = doc.createElement('span');
      lbl.className = 'dp3-sbh-btn-lbl';
      lbl.textContent = label;
      btn.appendChild(lbl);
      if (kbdHint) {
        const hint = doc.createElement('span');
        hint.className = 'dp3-sbh-kbd-hint';
        hint.textContent = ` ${kbdHint}`;
        btn.appendChild(hint);
      }
      return btn;
    };

    const leftBtns = doc.createElement('div');
    leftBtns.className = 'dp3-sbh-btn-group';
    const prevBtn = makeDockButton('dp3-sbh-prev-btn', 'Prev', '[LMB]');
    this.bindStatic(prevBtn, 'click', () => this.callbacks.onPrevPlayer?.());

    const nextBtn = makeDockButton('dp3-sbh-next-btn', 'Next', '[RMB]');
    this.bindStatic(nextBtn, 'click', () => this.callbacks.onNextPlayer?.());

    const camBtn = makeDockButton('dp3-sbh-cam-btn', 'Camera', '[Space]');
    this.bindStatic(camBtn, 'click', () => {
      const next = getNextBroadcastCameraMode(this.currentCameraMode);
      this.callbacks.onCycleCameraMode?.(next);
    });

    const rostersBtn = doc.createElement('button');
    rostersBtn.type = 'button';
    rostersBtn.id = 'dp3-sbh-rosters-btn';
    rostersBtn.className = 'dp3-sbh-btn';
    rostersBtn.textContent = this.mobileLayout ? 'Players' : 'Hide Rosters';
    this.bindStatic(rostersBtn, 'click', () => {
      this.toggleRosters();
    });

    leftBtns.appendChild(prevBtn);
    leftBtns.appendChild(nextBtn);
    leftBtns.appendChild(camBtn);
    leftBtns.appendChild(rostersBtn);

    const rightBtns = doc.createElement('div');
    rightBtns.className = 'dp3-sbh-btn-group';
    const joinBtn = doc.createElement('button');
    joinBtn.type = 'button';
    joinBtn.id = 'dp3-sbh-join-btn';
    joinBtn.className = 'dp3-sbh-btn join';
    const joinLbl = doc.createElement('span');
    joinLbl.className = 'dp3-sbh-btn-lbl';
    joinLbl.textContent = 'Join';
    const joinTail = doc.createElement('span');
    joinTail.className = 'dp3-sbh-kbd-hint';
    joinTail.textContent = ' Match';
    joinBtn.appendChild(joinLbl);
    joinBtn.appendChild(joinTail);
    this.bindStatic(joinBtn, 'click', () => this.callbacks.onJoinMatch?.());
    rightBtns.appendChild(joinBtn);

    controlsRow.appendChild(leftBtns);
    controlsRow.appendChild(rightBtns);

    dock.appendChild(dockTop);
    dock.appendChild(controlsRow);
    root.appendChild(dock);

    this.rootEl = root;
    this.killcamEl = kc;
    this.kcPillEl = kcPill;
    this.kcAttackerEl = kcAttacker;
    this.kcWeaponEl = kcWeapon;
    this.kcBarEl = kcBar;
    this.kcSkipBtnEl = kcSkip;

    this.dockEl = dock;
    this.camPillEl = camPill;
    this.teamBadgeEl = teamBadge;
    this.playerNameEl = playerName;
    this.markerEl = markerEl;
    this.hopperTextEl = hopperText;
    this.hopperFillEl = hopperFill;
    this.co2TextEl = co2Text;
    this.co2FillEl = co2Fill;
    this.kdcEl = kdcEl;
    this.joinBtnEl = joinBtn;
    this.rostersToggleBtnEl = rostersBtn;

    this.rosterDrawerEl = rosterDrawer;
    this.leftRosterEl = leftRoster;
    this.rightRosterEl = rightRoster;
    this.lastRootVisible = false;
    this.lastDockVisible = false;
    this.lastKillcamVisible = false;

    this.syncMobileLayoutState();
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      this.bindStatic(window, 'resize', () => {
        this.syncMobileLayoutState();
      });
    }

    const mountTarget = parent ?? doc.body ?? doc.documentElement;
    mountTarget?.appendChild(root);
    return root;
  }

  private detectMobileLayout(): boolean {
    const bodyMobile = Boolean(this.doc?.body?.classList?.contains(MOBILE_VIEWER_BODY_CLASS));
    if (bodyMobile) return true;
    const width =
      this.explicitViewportWidth !== undefined
        ? this.explicitViewportWidth
        : typeof window !== 'undefined' && typeof window.innerWidth === 'number'
          ? window.innerWidth
          : undefined;
    let coarse = this.explicitCoarsePointer;
    if (coarse === undefined && typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      try {
        coarse = window.matchMedia('(pointer: coarse)').matches;
      } catch {
        coarse = false;
      }
    }
    return isCompactMobileViewport(width, coarse);
  }

  private syncMobileLayoutState(): void {
    const nextMobile = this.detectMobileLayout();
    const changed = nextMobile !== this.mobileLayout;
    this.mobileLayout = nextMobile;
    this.rootEl?.classList.toggle('dp3-sbh-mobile', nextMobile);
    if (!this.userToggledRosters && nextMobile && !this.rostersCollapsed) {
      this.rostersCollapsed = true;
    } else if (!this.userToggledRosters && changed && !nextMobile && this.rostersCollapsed) {
      this.rostersCollapsed = false;
    }
    this.syncRosterStripVisibility();
  }

  isMobileLayout(): boolean {
    return this.mobileLayout;
  }

  areRostersCollapsed(): boolean {
    return this.rostersCollapsed;
  }

  private ensureStyleInjected(): void {
    if (!this.doc) return;
    if (typeof this.doc.getElementById === 'function' && this.doc.getElementById(BROADCAST_HUD_STYLE_ID)) {
      return;
    }
    const style = this.doc.createElement('style');
    style.id = BROADCAST_HUD_STYLE_ID;
    style.textContent = BROADCAST_HUD_CSS;
    const head = this.doc.head ?? this.doc.documentElement;
    head?.appendChild(style);
  }

  private bindStatic(target: EventTarget, type: string, fn: EventListener): void {
    target.addEventListener(type, fn);
    this.staticCleanups.push(() => target.removeEventListener(type, fn));
  }

  private clearRosterListeners(): void {
    for (let i = 0; i < this.rosterCleanups.length; i++) {
      this.rosterCleanups[i]();
    }
    this.rosterCleanups.length = 0;
  }

  private syncRootVisibility(): void {
    const wantVisible = this.broadcastActive || this.killcamActive;
    if (this.rootEl && this.lastRootVisible !== wantVisible) {
      this.lastRootVisible = wantVisible;
      this.doc?.body?.classList.toggle('dp3-watching', wantVisible);
      this.rootEl.classList.toggle('dp3-sbh-hidden', !wantVisible);
    }
    const wantDock = this.broadcastActive && !this.killcamActive;
    if (this.dockEl && this.lastDockVisible !== wantDock) {
      this.lastDockVisible = wantDock;
      this.dockEl.classList.toggle('dp3-sbh-hidden', !wantDock);
      this.syncRosterStripVisibility();
    }
  }

  private syncRosterStripVisibility(): void {
    const showRosters = this.broadcastActive && !this.killcamActive && !this.rostersCollapsed;
    this.rosterDrawerEl?.classList.toggle('dp3-sbh-hidden', !showRosters);
    this.leftRosterEl?.classList.toggle('dp3-sbh-hidden', !showRosters);
    this.rightRosterEl?.classList.toggle('dp3-sbh-hidden', !showRosters);
    if (this.rostersToggleBtnEl) {
      const openDrawer = !this.rostersCollapsed;
      this.rostersToggleBtnEl.textContent = this.mobileLayout
        ? openDrawer
          ? 'Hide Players'
          : 'Players'
        : openDrawer
          ? 'Hide Rosters'
          : 'Show Rosters';
      this.rostersToggleBtnEl.classList.toggle('is-active', this.mobileLayout && openDrawer);
      this.rostersToggleBtnEl.setAttribute('aria-expanded', openDrawer ? 'true' : 'false');
    }
  }

  setCasterClean(enabled: boolean): void {
    const next = Boolean(enabled);
    if (this.casterClean === next) return;
    this.casterClean = next;
    this.rootEl?.classList.toggle('dp3-sbh-caster-clean', next);
    this.doc?.body?.classList.toggle(CASTER_CLEAN_BODY_CLASS, next);
  }

  isCasterClean(): boolean {
    return this.casterClean;
  }

  setRostersCollapsed(collapsed: boolean): void {
    const next = Boolean(collapsed);
    this.userToggledRosters = true;
    if (this.rostersCollapsed === next) return;
    this.rostersCollapsed = next;
    this.syncRosterStripVisibility();
    this.callbacks.onToggleRosters?.(next);
  }

  toggleRosters(): boolean {
    this.setRostersCollapsed(!this.rostersCollapsed);
    return this.rostersCollapsed;
  }

  isVisible(): boolean {
    return this.broadcastActive || this.killcamActive;
  }

  isKillcamVisible(): boolean {
    return this.killcamActive;
  }

  getRenderCount(): number {
    return this.renderCount;
  }

  getKillcamRenderCount(): number {
    return this.killcamRenderCount;
  }

  getHotkeyTargetPlayerId(slotOneBased: number): string | null {
    const idx = Math.floor(slotOneBased) - 1;
    if (idx < 0 || idx >= this.hotkeyPlayerIds.length) return null;
    return this.hotkeyPlayerIds[idx] ?? null;
  }

  /**
   * Handles spectator broadcast hotkeys (`Digit1`..`Digit8` or `'1'..'8'` to jump to alive players,
   * `'Space'` to skip active Killcam or cycle broadcast camera mode).
   */
  handleHotkey(codeOrKey: string): boolean {
    if (this.destroyed || !this.isVisible()) return false;
    const tok = codeOrKey.trim();
    if (tok === 'Space' || tok === ' ') {
      if (this.killcamActive) {
        this.callbacks.onSkipKillcam?.();
        return true;
      }
      if (this.broadcastActive) {
        this.callbacks.onCycleCameraMode?.(getNextBroadcastCameraMode(this.currentCameraMode));
        return true;
      }
      return false;
    }

    if (!this.broadcastActive || this.killcamActive) return false;
    let slotNum = 0;
    if (/^Digit[1-8]$/.test(tok)) {
      slotNum = tok.charCodeAt(5) - 48;
    } else if (/^[1-8]$/.test(tok)) {
      slotNum = tok.charCodeAt(0) - 48;
    }
    if (slotNum >= 1 && slotNum <= MAX_ROSTER_HOTKEY_SLOTS) {
      const targetId = this.getHotkeyTargetPlayerId(slotNum);
      if (targetId) {
        this.callbacks.onJumpToPlayer?.(targetId);
        return true;
      }
    }
    return false;
  }

  /**
   * Updates the Live Broadcast Control Dock & collapsible team roster strips.
   * Returns `false` with strictly **0 DOM writes** when hidden or unchanged!
   */
  update(state: BroadcastHudState | null): boolean {
    if (this.destroyed) return false;

    const active = Boolean(state?.active);
    if (!active) {
      this.hotkeyPlayerIds.length = 0;
      if (!this.broadcastActive && this.lastDockVisible === false) {
        return false; // 0 DOM writes while hidden!
      }
      this.broadcastActive = false;
      this.lastTick = undefined;
      this.lastRosterDigest = '';
      this.lastDockDigest = '';
      updateText(this.doc?.getElementById('spectate-banner') ?? null, '');
      this.setCasterClean(false);
      this.syncRootVisibility();
      return true;
    }

    const s = state!;
    this.broadcastActive = true;
    const previousCamera = this.currentCameraMode;
    this.currentCameraMode = isBroadcastCameraMode(s.cameraMode) ? s.cameraMode : 'chase_3p';
    if (s.casterClean !== undefined) {
      this.setCasterClean(s.casterClean);
    }
    if (s.rostersCollapsed !== undefined && s.rostersCollapsed !== this.rostersCollapsed) {
      this.rostersCollapsed = s.rostersCollapsed;
      this.syncRosterStripVisibility();
    }

    const wasDockVisible = this.lastDockVisible;
    this.syncRootVisibility();

    const canJoin = s.canJoinMatch !== false;
    if (s.tick !== undefined && s.tick === this.lastTick &&
        previousCamera === this.currentCameraMode && this.lastFollowedId === s.followedPlayerId &&
        this.lastCanJoin === canJoin && wasDockVisible === this.lastDockVisible) return false;
    this.lastTick = s.tick;
    this.lastFollowedId = s.followedPlayerId;
    this.lastCanJoin = canJoin;

    const followed = s.followedPlayerId
      ? s.players.find((p) => p.id === s.followedPlayerId) ?? null
      : null;

    const camLabel = BROADCAST_CAMERA_LABELS[this.currentCameraMode];
    const teamColor = followed ? resolveBroadcastTeamColor(followed.team, s.teamColors) : 'neutral';
    const teamHex = resolveBroadcastTeamHex(teamColor);
    const playerLabel =
      followed ? displayPlayerName(followed.name, followed.isBot) :
      (this.currentCameraMode === 'free'
        ? 'Free flight'
        : this.currentCameraMode === 'auto_director'
          ? 'Action Director'
          : 'Spectator');
    const markerLabel = followed ? formatMarkerShortLabel(followed.marker) : 'Broadcast';
    const ammo = followed ? Math.max(0, Math.round(followed.ammo)) : 0;
    const hopperMax = followed ? Math.max(1, Math.round(followed.hopperMax)) : 200;
    const co2Pct = followed ? clamp(Math.round(followed.co2Percent), 0, 100) : 0;
    // Test the unsorted input first. Ammo, aim and movement never re-sort rosters.
    let alive = 0;
    const colors = s.teamColors ?? DEFAULT_TEAM_COLORS;
    let rosterDigest = `${s.followedPlayerId ?? ''}|${s.activeTeamCount}|${colors[1]}:${colors[2]}:${colors[3]}:${colors[4]}|`;
    for (const p of s.players) {
      if (p.isSpectator || !p.team) continue;
      if (p.alive) alive++;
      rosterDigest += `${p.id}:${p.team}:${p.name}:${p.isBot ? 1 : 0}:${p.alive ? 1 : 0}:${p.kills}:${p.marker}:${p.carryingFlagId ? 1 : 0}|`;
    }
    const kdcText = followed
      ? `${followed.kills}K · ${followed.deaths}D · ${followed.captures}C`
      : `${alive} ALIVE`;

    const dockDigest = `${followed?.isBot ? 1 : 0}|${camLabel}|${teamColor}|${playerLabel}|${markerLabel}|${ammo}/${hopperMax}|${co2Pct}|${kdcText}|${canJoin ? 1 : 0}|${this.rostersCollapsed ? 1 : 0}`;
    let mutated = wasDockVisible !== this.lastDockVisible;

    if (dockDigest !== this.lastDockDigest) {
      this.lastDockDigest = dockDigest;
      mutated = true;
      if (this.dockEl) {
        this.dockEl.style.borderTopColor = teamHex;
        this.dockEl.classList.toggle('has-player', !!followed);
      }
      updateText(this.camPillEl, camLabel);
      if (this.teamBadgeEl) {
        updateText(this.teamBadgeEl, teamColor === 'neutral' ? 'Live' : teamColor.toUpperCase());
        this.teamBadgeEl.style.color = teamHex;
        this.teamBadgeEl.style.borderColor = teamHex;
      }
      updateText(this.playerNameEl, playerLabel);
      this.playerNameEl?.classList.toggle('is-bot', !!followed?.isBot);
      updateText(this.doc?.getElementById('spectate-banner') ?? null, `${camLabel} · ${playerLabel}`);
      updateText(this.markerEl, markerLabel);
      updateText(this.hopperTextEl, followed ? `HOP ${ammo}/${hopperMax}` : 'HOP —');
      if (this.hopperFillEl) {
        const hopFrac = followed ? clamp(ammo / hopperMax, 0, 1) : 0;
        this.hopperFillEl.style.transform = `scaleX(${hopFrac.toFixed(3)})`;
      }
      updateText(this.co2TextEl, followed ? `CO₂ ${co2Pct}%` : 'CO₂ —');
      if (this.co2FillEl) {
        const co2Frac = followed ? co2Pct / 100 : 0;
        this.co2FillEl.style.transform = `scaleX(${co2Frac.toFixed(3)})`;
      }
      updateText(this.kdcEl, kdcText);
      if (this.joinBtnEl) {
        this.joinBtnEl.classList.toggle('dp3-sbh-hidden', !canJoin);
      }
    }

    if (rosterDigest !== this.lastRosterDigest) {
      const rosters = partitionBroadcastRosters(s.players, s.activeTeamCount, s.teamColors);
      this.hotkeyPlayerIds = rosters.hotkeySlots.map((p) => p.id);
      this.lastRosterDigest = rosterDigest;
      mutated = true;
      this.renderRostersDom(rosters, s.followedPlayerId);
    }

    if (mutated) {
      this.renderCount++;
    }
    return mutated;
  }

  private renderRostersDom(
    rosters: PartitionedBroadcastRosters,
    followedPlayerId: string | null,
  ): void {
    if (!this.doc || !this.leftRosterEl || !this.rightRosterEl) return;
    this.clearRosterListeners();

    const slotById = new Map<string, number>();
    for (let i = 0; i < rosters.hotkeySlots.length; i++) {
      slotById.set(rosters.hotkeySlots[i].id, i + 1);
    }

    const fillSide = (host: HTMLElement, groups: readonly BroadcastRosterTeamGroup[]) => {
      host.textContent = '';
      for (let g = 0; g < groups.length; g++) {
        const grp = groups[g];
        const card = this.doc!.createElement('div');
        card.className = 'dp3-sbh-team-card';
        card.style.borderLeftColor = grp.hex;
        card.style.setProperty?.('--team', grp.hex);
        card.style.borderLeftWidth = '2px';

        const head = this.doc!.createElement('div');
        head.className = 'dp3-sbh-team-head';
        head.style.color = grp.hex;
        const kills = grp.players.reduce((total, player) => total + player.kills, 0);
        head.textContent = `${grp.color.toUpperCase()} · ${kills} ${kills === 1 ? 'kill' : 'kills'}`;
        card.appendChild(head);

        for (let i = 0; i < grp.players.length; i++) {
          const p = grp.players[i];
          const row = this.doc!.createElement('button');
          row.type = 'button';
          row.className = 'dp3-sbh-prow';
          row.dataset.playerId = p.id;
          row.setAttribute('data-player-id', p.id);
          if (p.id === followedPlayerId) row.classList.add('is-followed');
          if (!p.alive) row.classList.add('is-tagged');

          const slotEl = this.doc!.createElement('span');
          slotEl.className = 'dp3-sbh-slot';
          const slotNum = slotById.get(p.id);
          slotEl.textContent = slotNum ? String(slotNum) : p.alive ? '•' : '×';

          const nameEl = this.doc!.createElement('span');
          nameEl.className = 'dp3-sbh-pname';
          nameEl.textContent = displayPlayerName(p.name, p.isBot);
          row.title = p.name;
          row.setAttribute('aria-label', `Watch ${p.name}`);
          row.setAttribute('aria-pressed', String(p.id === followedPlayerId));

          const metaEl = this.doc!.createElement('span');
          metaEl.className = 'dp3-sbh-pmeta';
          if (p.carryingFlagId) {
            const flagEl = this.doc!.createElement('span');
            flagEl.className = 'dp3-sbh-flag';
            flagEl.textContent = '⚑';
            metaEl.appendChild(flagEl);
          }
          const mkEl = this.doc!.createElement('span');
          mkEl.textContent = !p.alive ? 'OUT'
            : p.marker === 'autococker' ? 'Cocker'
            : p.marker === 'automag' ? 'Mag'
            : p.marker === 'carbine' ? 'Carbine'
            : formatMarkerShortLabel(p.marker);
          metaEl.appendChild(mkEl);

          row.appendChild(slotEl);
          row.appendChild(nameEl);
          row.appendChild(metaEl);

          const pid = p.id;
          const onClick = () => {
            this.callbacks.onJumpToPlayer?.(pid);
            if (this.mobileLayout && !this.rostersCollapsed) {
              this.setRostersCollapsed(true);
            }
          };
          row.addEventListener('click', onClick);
          this.rosterCleanups.push(() => row.removeEventListener('click', onClick));
          card.appendChild(row);
        }

        host.appendChild(card);
      }
    };

    fillSide(this.leftRosterEl, rosters.leftTeams);
    fillSide(this.rightRosterEl, rosters.rightTeams);
  }

  /**
   * Renders the 3-second Instant Killcam banner (`KILLCAM • 2.4s`, attacker in team color,
   * marker + hit-zone badge, draining progress bar, and `[Space] Skip Killcam` button).
   * Returns `false` with strictly **0 DOM writes** when hidden or unchanged!
   */
  renderKillcam(state: KillcamState | null): boolean {
    if (this.destroyed) return false;

    const active = Boolean(state?.active && state.remainingMs > 0);
    if (!active) {
      if (!this.killcamActive && this.lastKillcamVisible === false) {
        return false; // 0 DOM writes while hidden!
      }
      this.killcamActive = false;
      this.lastKillcamVisible = false;
      this.killcamEl?.classList.add('dp3-sbh-hidden');
      this.syncRootVisibility();
      return true;
    }

    const s = state!;
    this.killcamActive = true;
    const wasKcVisible = this.lastKillcamVisible;
    if (this.killcamEl && this.lastKillcamVisible !== true) {
      this.lastKillcamVisible = true;
      this.killcamEl.classList.remove('dp3-sbh-hidden');
    }
    this.syncRootVisibility();

    const prog = computeKillcamProgress(s.remainingMs, s.durationMs);
    const teamColor = resolveBroadcastTeamColor(s.attackerTeam, undefined, s.attackerTeamColor);
    const teamHex = resolveBroadcastTeamHex(teamColor);
    const markerLabel = formatMarkerShortLabel(s.marker);
    const zoneLabel = formatHitZoneLabel(s.hitZone);
    const distLabel =
      typeof s.distanceMeters === 'number' && Number.isFinite(s.distanceMeters) && s.distanceMeters > 0
        ? ` · ${Math.round(s.distanceMeters)}m`
        : '';
    const weaponBadge = `${markerLabel}${zoneLabel ? ` • ${zoneLabel}` : ''}${distLabel}`;

    // Quantize bar scale to 0.5% steps so 180-360Hz ticks don't churn styles needlessly
    const barStep = Math.round(prog.frac * 200);
    const digest = `${prog.tenths}|${barStep}|${s.attackerName}|${teamColor}|${weaponBadge}`;
    if (!wasKcVisible || digest !== this.lastKillcamDigest) {
      this.lastKillcamDigest = digest;
      if (this.kcPillEl) this.kcPillEl.textContent = `KILLCAM • ${prog.secondsText}`;
      if (this.kcAttackerEl) {
        this.kcAttackerEl.textContent = s.attackerName;
        this.kcAttackerEl.style.color = teamHex;
      }
      if (this.kcWeaponEl) this.kcWeaponEl.textContent = weaponBadge;
      if (this.kcBarEl) {
        this.kcBarEl.style.transform = `scaleX(${prog.frac.toFixed(3)})`;
      }
      this.killcamRenderCount++;
      return true;
    }
    return false;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.doc?.body?.classList.remove('dp3-watching');
    this.clearRosterListeners();
    for (let i = 0; i < this.staticCleanups.length; i++) {
      this.staticCleanups[i]();
    }
    this.staticCleanups.length = 0;
    if (this.casterClean) {
      this.doc?.body?.classList.remove(CASTER_CLEAN_BODY_CLASS);
      this.casterClean = false;
    }
    if (this.rootEl && this.rootEl.parentElement) {
      this.rootEl.parentElement.removeChild(this.rootEl);
    }
    this.rootEl = null;
    this.killcamEl = null;
    this.kcPillEl = null;
    this.kcAttackerEl = null;
    this.kcWeaponEl = null;
    this.kcBarEl = null;
    this.kcSkipBtnEl = null;
    this.dockEl = null;
    this.camPillEl = null;
    this.teamBadgeEl = null;
    this.playerNameEl = null;
    this.markerEl = null;
    this.hopperTextEl = null;
    this.hopperFillEl = null;
    this.co2TextEl = null;
    this.co2FillEl = null;
    this.kdcEl = null;
    this.joinBtnEl = null;
    this.rostersToggleBtnEl = null;
    this.rosterDrawerEl = null;
    this.leftRosterEl = null;
    this.rightRosterEl = null;
    this.hotkeyPlayerIds = [];
    this.broadcastActive = false;
    this.killcamActive = false;
  }

  dispose(): void {
    this.destroy();
  }
}
