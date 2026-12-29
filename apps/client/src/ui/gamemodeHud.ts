import {
  DEFAULT_TEAM_COLORS,
  getTeamColor,
  type TeamColor,
  type TeamColorsMap,
  type TeamId,
  type TeamScoresMap,
} from '@dp3/bsp';
import { getTeamScore } from '@dp3/sim';

// ============================================================================
// DP3: Repainted — Wave 6 Gamemode HUD Banner (KOTH / TDM / Siege / Pong)
//
// - Hidden completely (strictly 0 DOM writes!) in `ctf`, `elim`, `duel`, `instagib`.
// - Zero GPU blur filters, 100% XSS-safe (`createElement` + `textContent` ONLY).
// - Positioned cleanly below `#top-hud` so zero overlap with `#speed-chip` or team alive pills!
// - Headless/Node testable without JSDOM or Chrome.
// ============================================================================

export type Wave6HudModeKind = 'koth' | 'tdm' | 'siege' | 'pong';

export const WAVE6_HUD_MODES: readonly Wave6HudModeKind[] = Object.freeze([
  'koth',
  'tdm',
  'siege',
  'pong',
]);

export const GAMEMODE_HUD_ROOT_ID = 'dp3-gamemode-hud';
export const GAMEMODE_HUD_STYLE_ID = 'dp3-gamemode-hud-styles';

const TEAM_CSS_HEX: Readonly<Record<TeamColor | 'neutral', string>> = Object.freeze({
  red: '#ff4f5e',
  blue: '#3ea6ff',
  yellow: '#ffd24c',
  purple: '#b86bff',
  neutral: '#cbd5e1',
});

/**
 * Shared runtime state contract for Wave 6 modes (1:1 compatible with `@dp3/sim` `ModeRuntimeState`).
 */
export interface ModeRuntimeStateLike {
  readonly kind: Wave6HudModeKind;
  readonly scoreLimit?: number;
  // King of the Hill (KOTH)
  readonly hillOwnerTeam?: 0 | TeamId | null;
  readonly hillCapturingTeam?: 0 | TeamId | null;
  readonly hillCaptureProgress?: number; // 0..1 (or 0..100 normalized safely)
  readonly hillContested?: boolean;
  // Siege (Asymmetric Attack / Defend)
  readonly attackerTeam?: TeamId | null;
  readonly defenderTeam?: TeamId | null;
  readonly siegeTimeRemainingMs?: number;
  readonly siegeBreachProgress?: number; // 0..1 (or 0..100 normalized safely)
  // Paintball Pong
  readonly pongLastTouchTeam?: 0 | TeamId | null;
  readonly pongOrbSpeed?: number;
  readonly pongGoalTeam?: 0 | TeamId | null;
  readonly pongGoalFlashMs?: number;
}

export interface GamemodeHudInput {
  readonly mode: string;
  readonly modeState?: ModeRuntimeStateLike | null;
  readonly teamColors?: TeamColorsMap;
  readonly scores?: TeamScoresMap;
  readonly activeTeamCount?: 2 | 4;
  readonly localTeam?: 0 | TeamId | null;
  readonly scoreLimit?: number;
}

export interface GamemodeHudOptions {
  document?: Document | null;
  injectStyles?: boolean;
}

export interface GamemodeHudViewModel {
  readonly visible: boolean;
  readonly kind: Wave6HudModeKind | null;
  readonly badgeText: string;
  readonly badgeAccentHex: string;
  readonly primaryText: string;
  readonly metaText: string;
  readonly showProgress: boolean;
  readonly progressFrac: number;
  readonly progressHex: string;
  readonly alertText: string;
  readonly alertTone: 'none' | 'contested' | 'urgent' | 'goal';
}

// ----------------------------------------------------------------------------
// Pure Formatting & View-Model Helpers
// ----------------------------------------------------------------------------

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function isWave6HudMode(mode: string | null | undefined): mode is Wave6HudModeKind {
  return mode === 'koth' || mode === 'tdm' || mode === 'siege' || mode === 'pong';
}

/** Normalizes a `0..1` or `0..100` progress value cleanly into `[0, 1]`. */
export function normalizeProgressFraction(raw: number | null | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return 0;
  const scaled = raw > 1 ? raw / 100 : raw;
  return clamp(scaled, 0, 1);
}

/** Formats Siege countdown milliseconds as `MM:SS` (`125_000 -> "02:05"`, `0 -> "00:00"`). */
export function formatSiegeClock(ms: number | null | undefined): string {
  const safeMs = typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? ms : 0;
  const totalSec = Math.ceil(safeMs / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins < 10 ? '0' : ''}${mins}:${secs < 10 ? '0' : ''}${secs}`;
}

function teamHex(team: 0 | TeamId | null | undefined, teamColors?: TeamColorsMap): string {
  if (!team) return TEAM_CSS_HEX.neutral;
  const color = getTeamColor(teamColors ?? DEFAULT_TEAM_COLORS, team);
  return TEAM_CSS_HEX[color] ?? TEAM_CSS_HEX.neutral;
}

function teamLabel(team: 0 | TeamId | null | undefined, teamColors?: TeamColorsMap): string {
  if (!team) return 'NEUTRAL';
  return getTeamColor(teamColors ?? DEFAULT_TEAM_COLORS, team).toUpperCase();
}

export interface TdmLeadSummary {
  readonly leaderTeam: TeamId | null;
  readonly leaderColorHex: string;
  readonly margin: number;
  readonly label: string;
}

export function computeTdmLeadSummary(
  scores: TeamScoresMap | undefined,
  teamColors: TeamColorsMap | undefined,
  activeTeamCount: 2 | 4 = 2,
): TdmLeadSummary {
  const teamIds: readonly TeamId[] = activeTeamCount === 4 ? [1, 2, 3, 4] : [1, 2];
  let bestTeam: TeamId | null = null;
  let bestScore = -1;
  let secondScore = -1;
  let tiedTop = false;

  for (let i = 0; i < teamIds.length; i++) {
    const tid = teamIds[i];
    const sc = getTeamScore(scores, tid);
    if (sc > bestScore) {
      secondScore = bestScore;
      bestScore = sc;
      bestTeam = tid;
      tiedTop = false;
    } else if (sc === bestScore) {
      tiedTop = true;
      secondScore = sc;
    } else if (sc > secondScore) {
      secondScore = sc;
    }
  }

  if (!bestTeam || bestScore <= 0 || tiedTop) {
    return {
      leaderTeam: null,
      leaderColorHex: TEAM_CSS_HEX.neutral,
      margin: 0,
      label: bestScore > 0 ? `TIED AT ${bestScore}` : 'EVEN MATCH',
    };
  }

  const margin = Math.max(0, bestScore - Math.max(0, secondScore));
  return {
    leaderTeam: bestTeam,
    leaderColorHex: teamHex(bestTeam, teamColors),
    margin,
    label: `${teamLabel(bestTeam, teamColors)} LEADS +${margin}`,
  };
}

/**
 * Pure deterministic view-model projection for `koth`, `siege`, `pong`, and `tdm`.
 * Returns `visible: false` for all classic modes (`ctf`, `elim`, `duel`, `instagib`).
 */
export function buildGamemodeHudViewModel(input: GamemodeHudInput | null): GamemodeHudViewModel {
  if (!input) {
    return {
      visible: false,
      kind: null,
      badgeText: '',
      badgeAccentHex: TEAM_CSS_HEX.neutral,
      primaryText: '',
      metaText: '',
      showProgress: false,
      progressFrac: 0,
      progressHex: TEAM_CSS_HEX.neutral,
      alertText: '',
      alertTone: 'none',
    };
  }

  const rawKind = input.modeState?.kind ?? input.mode;
  if (!isWave6HudMode(rawKind)) {
    return {
      visible: false,
      kind: null,
      badgeText: '',
      badgeAccentHex: TEAM_CSS_HEX.neutral,
      primaryText: '',
      metaText: '',
      showProgress: false,
      progressFrac: 0,
      progressHex: TEAM_CSS_HEX.neutral,
      alertText: '',
      alertTone: 'none',
    };
  }

  const st = input.modeState;
  const colors = input.teamColors ?? DEFAULT_TEAM_COLORS;

  switch (rawKind) {
    case 'koth': {
      const limit = st?.scoreLimit ?? input.scoreLimit ?? 60;
      const owner = st?.hillOwnerTeam ?? 0;
      const capTeam = st?.hillCapturingTeam ?? 0;
      const contested = Boolean(st?.hillContested);
      const frac = normalizeProgressFraction(st?.hillCaptureProgress);
      const activeTeam = capTeam || owner;
      const accentHex = activeTeam ? teamHex(activeTeam, colors) : '#38bdf8';

      const primaryText = contested
        ? 'HILL CONTESTED'
        : capTeam && frac > 0 && frac < 1
          ? `${teamLabel(capTeam, colors)} CAPTURING ${Math.round(frac * 100)}%`
          : owner
            ? `${teamLabel(owner, colors)} CONTROLS HILL`
            : 'NEUTRAL HILL — CAPTURE CENTER';

      return {
        visible: true,
        kind: 'koth',
        badgeText: 'KING OF THE HILL',
        badgeAccentHex: accentHex,
        primaryText,
        metaText: `FIRST TO ${limit}`,
        showProgress: true,
        progressFrac: owner && !capTeam && frac === 0 ? 1 : frac,
        progressHex: accentHex,
        alertText: contested ? 'CONTESTED' : '',
        alertTone: contested ? 'contested' : 'none',
      };
    }

    case 'siege': {
      const atkTeam: TeamId = st?.attackerTeam ?? 1;
      const defTeam: TeamId = st?.defenderTeam ?? 2;
      const remMs = st?.siegeTimeRemainingMs ?? 0;
      const clockText = formatSiegeClock(remMs);
      const breachFrac = normalizeProgressFraction(st?.siegeBreachProgress);
      const isUrgent = remMs > 0 && remMs <= 30_000;

      let badgeText = `${teamLabel(atkTeam, colors)} SIEGE`;
      let badgeAccentHex = teamHex(atkTeam, colors);
      if (input.localTeam === atkTeam) {
        badgeText = 'ATTACKING';
        badgeAccentHex = '#fbbf24';
      } else if (input.localTeam === defTeam) {
        badgeText = 'DEFENDING';
        badgeAccentHex = '#38bdf8';
      }

      const primaryText =
        breachFrac > 0
          ? `FORTRESS BREACH ${Math.round(breachFrac * 100)}%`
          : `${teamLabel(atkTeam, colors)} ATK · ${teamLabel(defTeam, colors)} DEF`;

      return {
        visible: true,
        kind: 'siege',
        badgeText,
        badgeAccentHex,
        primaryText,
        metaText: `SIEGE ${clockText}`,
        showProgress: breachFrac > 0,
        progressFrac: breachFrac,
        progressHex: teamHex(atkTeam, colors),
        alertText: isUrgent ? `${clockText} LEFT` : '',
        alertTone: isUrgent ? 'urgent' : 'none',
      };
    }

    case 'pong': {
      const limit = st?.scoreLimit ?? input.scoreLimit ?? 5;
      const touchTeam = st?.pongLastTouchTeam ?? 0;
      const orbSpeed =
        typeof st?.pongOrbSpeed === 'number' && Number.isFinite(st.pongOrbSpeed) && st.pongOrbSpeed > 0
          ? Math.round(st.pongOrbSpeed)
          : 0;
      const goalActive = Boolean(st?.pongGoalFlashMs && st.pongGoalFlashMs > 0);
      const goalTeam = st?.pongGoalTeam ?? touchTeam;
      const accentHex = goalActive
        ? teamHex(goalTeam, colors)
        : touchTeam
          ? teamHex(touchTeam, colors)
          : '#38bdf8';

      const touchText = touchTeam
        ? `ORB: ${teamLabel(touchTeam, colors)}${orbSpeed > 0 ? ` · ${orbSpeed} u/s` : ''}`
        : orbSpeed > 0
          ? `ORB ACTIVE · ${orbSpeed} u/s`
          : 'SHOOT ORB INTO ENEMY GOAL';

      return {
        visible: true,
        kind: 'pong',
        badgeText: 'PAINTBALL PONG',
        badgeAccentHex: accentHex,
        primaryText: touchText,
        metaText: `FIRST TO ${limit}`,
        showProgress: false,
        progressFrac: 0,
        progressHex: accentHex,
        alertText: goalActive
          ? goalTeam
            ? `GOAL! ${teamLabel(goalTeam, colors)}`
            : 'GOAL!'
          : '',
        alertTone: goalActive ? 'goal' : 'none',
      };
    }

    case 'tdm': {
      const limit = st?.scoreLimit ?? input.scoreLimit ?? 25;
      const lead = computeTdmLeadSummary(input.scores, colors, input.activeTeamCount ?? 2);
      return {
        visible: true,
        kind: 'tdm',
        badgeText: 'TEAM DEATHMATCH',
        badgeAccentHex: lead.leaderColorHex,
        primaryText: lead.label,
        metaText: `FIRST TO ${limit}`,
        showProgress: false,
        progressFrac: 0,
        progressHex: lead.leaderColorHex,
        alertText: '',
        alertTone: 'none',
      };
    }
  }
}

// ----------------------------------------------------------------------------
// Self-Injected CSS (Strictly ZERO GPU blur filters, clean clearance below #top-hud!)
// ----------------------------------------------------------------------------

const GAMEMODE_HUD_CSS = `
#${GAMEMODE_HUD_ROOT_ID} {
  position: fixed;
  top: 94px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 13;
  min-width: 260px;
  max-width: min(460px, calc(100vw - 380px));
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 6px 12px;
  border-radius: 9px;
  background: rgba(9, 13, 20, 0.9);
  border: 1px solid rgba(255, 255, 255, 0.14);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
  font-family: var(--font-mono, 'JetBrains Mono', monospace);
  color: var(--text, #eef3f8);
  pointer-events: none;
  user-select: none;
}
#${GAMEMODE_HUD_ROOT_ID}.dp3-gm-hidden,
body.hud-clean-mode #${GAMEMODE_HUD_ROOT_ID} {
  display: none !important;
}
#${GAMEMODE_HUD_ROOT_ID} .dp3-gm-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
#${GAMEMODE_HUD_ROOT_ID} .dp3-gm-left {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
#${GAMEMODE_HUD_ROOT_ID} .dp3-gm-badge {
  font-size: 9.5px;
  font-weight: 800;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  padding: 2px 6px;
  border-radius: 4px;
  background: rgba(255, 255, 255, 0.07);
  border: 1px solid rgba(255, 255, 255, 0.22);
  white-space: nowrap;
}
#${GAMEMODE_HUD_ROOT_ID} .dp3-gm-primary {
  font-size: 11px;
  font-weight: 700;
  color: #f8fafc;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
#${GAMEMODE_HUD_ROOT_ID} .dp3-gm-meta {
  font-size: 10px;
  font-weight: 700;
  color: #94a3b8;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
#${GAMEMODE_HUD_ROOT_ID} .dp3-gm-track {
  width: 100%;
  height: 5px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.12);
  overflow: hidden;
}
#${GAMEMODE_HUD_ROOT_ID} .dp3-gm-track.dp3-gm-hidden {
  display: none;
}
#${GAMEMODE_HUD_ROOT_ID} .dp3-gm-fill {
  width: 100%;
  height: 100%;
  transform-origin: left center;
}
#${GAMEMODE_HUD_ROOT_ID} .dp3-gm-alert {
  align-self: center;
  font-size: 10px;
  font-weight: 800;
  letter-spacing: 0.09em;
  text-transform: uppercase;
  padding: 2px 9px;
  border-radius: 999px;
}
#${GAMEMODE_HUD_ROOT_ID} .dp3-gm-alert.dp3-gm-hidden {
  display: none;
}
#${GAMEMODE_HUD_ROOT_ID} .dp3-gm-alert.tone-contested {
  background: rgba(251, 191, 36, 0.2);
  border: 1px solid rgba(251, 191, 36, 0.65);
  color: #fef3c7;
  animation: dp3GmPulse 0.85s ease-in-out infinite alternate;
}
#${GAMEMODE_HUD_ROOT_ID} .dp3-gm-alert.tone-urgent {
  background: rgba(255, 79, 94, 0.22);
  border: 1px solid rgba(255, 79, 94, 0.65);
  color: #ffd5da;
}
#${GAMEMODE_HUD_ROOT_ID} .dp3-gm-alert.tone-goal {
  background: rgba(57, 211, 83, 0.24);
  border: 1px solid rgba(57, 211, 83, 0.72);
  color: #d6ffe0;
}
@keyframes dp3GmPulse {
  from { opacity: 0.72; }
  to { opacity: 1; }
}
`;

// ----------------------------------------------------------------------------
// GamemodeHudController
// ----------------------------------------------------------------------------

export class GamemodeHudController {
  private readonly doc: Document | null;
  private readonly injectStyles: boolean;

  private rootEl: HTMLElement | null = null;
  private badgeEl: HTMLElement | null = null;
  private primaryEl: HTMLElement | null = null;
  private metaEl: HTMLElement | null = null;
  private trackEl: HTMLElement | null = null;
  private fillEl: HTMLElement | null = null;
  private alertEl: HTMLElement | null = null;

  private visible = false;
  private lastVisible: boolean | null = null;
  private lastDigest = '';
  private renderCount = 0;
  private destroyed = false;

  constructor(options: GamemodeHudOptions = {}) {
    this.doc =
      options.document !== undefined
        ? options.document
        : typeof document !== 'undefined'
          ? document
          : null;
    this.injectStyles = options.injectStyles !== false;
  }

  mount(parent?: HTMLElement | null): HTMLElement | null {
    if (this.destroyed || !this.doc) return null;
    if (this.rootEl) return this.rootEl;

    if (this.injectStyles) {
      this.ensureStyleInjected();
    }

    const doc = this.doc;
    const root = doc.createElement('div');
    root.id = GAMEMODE_HUD_ROOT_ID;
    root.className = 'dp3-gm-hidden';
    root.setAttribute('role', 'status');
    root.setAttribute('aria-live', 'polite');

    const row = doc.createElement('div');
    row.className = 'dp3-gm-row';

    const left = doc.createElement('div');
    left.className = 'dp3-gm-left';
    const badge = doc.createElement('span');
    badge.id = 'dp3-gm-badge';
    badge.className = 'dp3-gm-badge';
    const primary = doc.createElement('span');
    primary.id = 'dp3-gm-primary';
    primary.className = 'dp3-gm-primary';
    left.appendChild(badge);
    left.appendChild(primary);

    const meta = doc.createElement('span');
    meta.id = 'dp3-gm-meta';
    meta.className = 'dp3-gm-meta';

    row.appendChild(left);
    row.appendChild(meta);

    const track = doc.createElement('div');
    track.id = 'dp3-gm-track';
    track.className = 'dp3-gm-track dp3-gm-hidden';
    const fill = doc.createElement('div');
    fill.id = 'dp3-gm-fill';
    fill.className = 'dp3-gm-fill';
    track.appendChild(fill);

    const alert = doc.createElement('div');
    alert.id = 'dp3-gm-alert';
    alert.className = 'dp3-gm-alert dp3-gm-hidden';

    root.appendChild(row);
    root.appendChild(track);
    root.appendChild(alert);

    this.rootEl = root;
    this.badgeEl = badge;
    this.primaryEl = primary;
    this.metaEl = meta;
    this.trackEl = track;
    this.fillEl = fill;
    this.alertEl = alert;
    this.lastVisible = false;

    const mountTarget = parent ?? doc.body ?? doc.documentElement;
    mountTarget?.appendChild(root);
    return root;
  }

  private ensureStyleInjected(): void {
    if (!this.doc) return;
    if (typeof this.doc.getElementById === 'function' && this.doc.getElementById(GAMEMODE_HUD_STYLE_ID)) {
      return;
    }
    const style = this.doc.createElement('style');
    style.id = GAMEMODE_HUD_STYLE_ID;
    style.textContent = GAMEMODE_HUD_CSS;
    const head = this.doc.head ?? this.doc.documentElement;
    head?.appendChild(style);
  }

  isVisible(): boolean {
    return this.visible;
  }

  getRenderCount(): number {
    return this.renderCount;
  }

  /**
   * Updates the Gamemode HUD from the current snapshot / `ModeRuntimeState`.
   * Returns `false` with strictly **0 DOM writes** in `ctf`/`elim`/`duel`/`instagib` or when unchanged!
   */
  update(input: GamemodeHudInput | null): boolean {
    if (this.destroyed) return false;
    const vm = buildGamemodeHudViewModel(input);

    if (!vm.visible) {
      if (!this.visible && this.lastVisible === false) {
        return false; // 0 DOM writes in classic modes!
      }
      this.visible = false;
      this.lastVisible = false;
      this.rootEl?.classList.add('dp3-gm-hidden');
      this.renderCount++;
      return true;
    }

    this.visible = true;
    const progressStep = Math.round(vm.progressFrac * 200);
    const digest = `${vm.kind}|${vm.badgeText}|${vm.badgeAccentHex}|${vm.primaryText}|${vm.metaText}|${vm.showProgress ? 1 : 0}:${progressStep}:${vm.progressHex}|${vm.alertTone}:${vm.alertText}`;
    if (this.lastVisible === true && digest === this.lastDigest) {
      return false; // 0 redundant DOM writes!
    }

    this.lastDigest = digest;
    this.lastVisible = true;
    if (this.rootEl) {
      this.rootEl.classList.remove('dp3-gm-hidden');
      this.rootEl.dataset.gamemode = vm.kind ?? '';
      this.rootEl.style.borderTopColor = vm.badgeAccentHex;
    }
    if (this.badgeEl) {
      this.badgeEl.textContent = vm.badgeText;
      this.badgeEl.style.color = vm.badgeAccentHex;
      this.badgeEl.style.borderColor = vm.badgeAccentHex;
    }
    if (this.primaryEl) {
      this.primaryEl.textContent = vm.primaryText;
    }
    if (this.metaEl) {
      this.metaEl.textContent = vm.metaText;
    }
    if (this.trackEl && this.fillEl) {
      this.trackEl.classList.toggle('dp3-gm-hidden', !vm.showProgress);
      if (vm.showProgress) {
        this.fillEl.style.background = vm.progressHex;
        this.fillEl.style.transform = `scaleX(${vm.progressFrac.toFixed(3)})`;
      }
    }
    if (this.alertEl) {
      const hasAlert = vm.alertTone !== 'none' && vm.alertText.length > 0;
      this.alertEl.classList.toggle('dp3-gm-hidden', !hasAlert);
      this.alertEl.classList.toggle('tone-contested', vm.alertTone === 'contested');
      this.alertEl.classList.toggle('tone-urgent', vm.alertTone === 'urgent');
      this.alertEl.classList.toggle('tone-goal', vm.alertTone === 'goal');
      if (hasAlert) {
        this.alertEl.textContent = vm.alertText;
      }
    }

    this.renderCount++;
    return true;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.rootEl && this.rootEl.parentElement) {
      this.rootEl.parentElement.removeChild(this.rootEl);
    }
    this.rootEl = null;
    this.badgeEl = null;
    this.primaryEl = null;
    this.metaEl = null;
    this.trackEl = null;
    this.fillEl = null;
    this.alertEl = null;
    this.visible = false;
  }

  dispose(): void {
    this.destroy();
  }
}
