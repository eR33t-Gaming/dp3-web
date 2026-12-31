import { HUD_TEAM_COLORS as TEAM_HUD_CSS, updateText } from './hud/presentation.js';
import type { KeybindStore } from '../console/keybindStore.js';
import type { TeamColor } from '@dp3/bsp';
import type {
  Co2BottleSize,
  Co2SpareInventory,
  PlayerSnapshot,
  SpectateMode,
  TeamAliveMap,
  TeamColorsMap,
  TeamId,
  TeamScoresMap,
  WorldSnapshot,
} from '@dp3/sim';

export type HudTeamId = TeamId;

export interface HudPlayerAliveLike {
  team: number;
  alive: boolean;
  isSpectator?: boolean;
  spectateMode?: SpectateMode;
}

export interface TeamAliveSummary {
  team: HudTeamId;
  color: TeamColor;
  alive: number;
  total: number;
}

export interface Co2IndicatorOptions {
  maxSpares?: number;
  noAir?: boolean;
  co2SwappingMs?: number;
}

export interface Co2IndicatorState {
  percent: number;
  tierLabel: Co2BottleSize;
  spareCount: number;
  maxSpares: number;
  noAir: boolean;
  lowAir: boolean;
  swapping: boolean;
  swappingMs: number;
  spareBreakdown: Co2SpareInventory | null;
}

export type Dp2HudSnapshotLike = Pick<
  WorldSnapshot,
  'scores' | 'teamColors' | 'players'
> &
  Partial<
    Pick<
      WorldSnapshot,
      'activeTeamCount' | 'aliveCounts' | 'matchTimeRemainingMs' | 'roundCountdownMs'
    >
  >;

export type Dp2HudLocalPlayerLike = Pick<PlayerSnapshot, 'team' | 'co2Percent'> &
  Partial<
    Pick<
      PlayerSnapshot,
      'isSpectator' | 'spectateMode' | 'co2Size' | 'co2Spares' | 'noAir' | 'co2SwappingMs'
    >
  >;

const DEFAULT_TEAM_COLOR_BY_ID: Record<HudTeamId, TeamColor> = {
  1: 'red',
  2: 'blue',
  3: 'yellow',
  4: 'purple',
};

/**
 * Formats match/round countdown milliseconds into crisp `MM:SS`.
 * Uses ceiling seconds so `00:00` only displays once the clock hits zero.
 */
export function formatMatchClock(remainingMs: number): string {
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return '00:00';
  const totalSec = Math.ceil(remainingMs / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

/**
 * Formats authentic DP2 CO2 tank size strings (`12g`, `7oz`, `12oz`, `20oz`).
 */
export function formatCo2TierLabel(tankSize?: number | string | null): Co2BottleSize {
  if (typeof tankSize === 'string') {
    const clean = tankSize.trim().toLowerCase();
    if (clean === '12g' || clean.includes('12g')) return '12g';
    if (clean === '7oz' || clean === '7') return '7oz';
    if (clean === '20oz' || clean === '20') return '20oz';
    if (clean === '12oz' || clean === '12') return '12oz';
  } else if (typeof tankSize === 'number' && Number.isFinite(tankSize)) {
    if (tankSize <= 1) return '12g';
    if (tankSize <= 8) return '7oz';
    if (tankSize >= 18) return '20oz';
    return '12oz';
  }
  return '12oz';
}

/**
 * Counts total spare CO2 bottles from either a scalar count or `@dp3/sim` `Co2SpareInventory`.
 */
export function countCo2Spares(spares?: number | Co2SpareInventory | null): number {
  if (typeof spares === 'number') {
    return Number.isFinite(spares) ? Math.max(0, Math.round(spares)) : 0;
  }
  if (spares && typeof spares === 'object') {
    const g12 = Number.isFinite(spares.g12) ? Math.max(0, Math.round(spares.g12)) : 0;
    const oz7 = Number.isFinite(spares.oz7) ? Math.max(0, Math.round(spares.oz7)) : 0;
    const oz12 = Number.isFinite(spares.oz12) ? Math.max(0, Math.round(spares.oz12)) : 0;
    const oz20 = Number.isFinite(spares.oz20) ? Math.max(0, Math.round(spares.oz20)) : 0;
    return g12 + oz7 + oz12 + oz20;
  }
  return 0;
}

/**
 * Computes spare CO2 tank indicator state + `NO AIR` / `LOW AIR` / `SWAPPING` warning flags.
 * Directly accepts either a numeric spare count OR `@dp3/sim` `PlayerSnapshot.co2Spares`.
 */
export function computeCo2IndicatorState(
  co2Percent: number,
  spareTanks: number | Co2SpareInventory | null = 0,
  tankSize?: number | string | null,
  optionsOrMaxSpares: number | Co2IndicatorOptions = 3,
): Co2IndicatorState {
  const opts: Co2IndicatorOptions =
    typeof optionsOrMaxSpares === 'number'
      ? { maxSpares: optionsOrMaxSpares }
      : optionsOrMaxSpares ?? {};
  const pct = Number.isFinite(co2Percent) ? Math.max(0, Math.min(100, Math.round(co2Percent))) : 0;
  const rawMax = opts.maxSpares ?? 3;
  const clampedMax = Math.max(1, Math.min(6, Math.round(Number.isFinite(rawMax) ? rawMax : 3)));
  const totalSpares = countCo2Spares(spareTanks);
  const swappingMs =
    typeof opts.co2SwappingMs === 'number' && Number.isFinite(opts.co2SwappingMs)
      ? Math.max(0, Math.round(opts.co2SwappingMs))
      : 0;
  const noAir = Boolean(opts.noAir) || pct <= 0;
  const swapping = swappingMs > 0;
  const spareBreakdown: Co2SpareInventory | null =
    spareTanks && typeof spareTanks === 'object'
      ? {
          g12: Math.max(0, Math.round(spareTanks.g12 || 0)),
          oz7: Math.max(0, Math.round(spareTanks.oz7 || 0)),
          oz12: Math.max(0, Math.round(spareTanks.oz12 || 0)),
          oz20: Math.max(0, Math.round(spareTanks.oz20 || 0)),
        }
      : null;

  return {
    percent: pct,
    tierLabel: formatCo2TierLabel(tankSize),
    spareCount: totalSpares,
    maxSpares: Math.max(clampedMax, Math.min(6, totalSpares)),
    noAir,
    lowAir: !noAir && pct <= 20,
    swapping,
    swappingMs,
    spareBreakdown,
  };
}

/**
 * Counts alive & total active (non-spectating) players per team for 2-team or 4-team arenas.
 * Honors authoritative `WorldSnapshot.aliveCounts` when provided while keeping totals accurate.
 */
export function computeTeamAliveCounts(
  players: readonly HudPlayerAliveLike[],
  teamColors?: Partial<Record<HudTeamId, TeamColor>>,
  activeTeamCount?: 2 | 4,
  aliveCounts?: TeamAliveMap | null,
): TeamAliveSummary[] {
  let detectedFour = activeTeamCount === 4;
  if (!activeTeamCount) {
    if (aliveCounts && (aliveCounts[3] !== undefined || aliveCounts[4] !== undefined)) {
      detectedFour = true;
    } else {
      for (let i = 0; i < players.length; i++) {
        if (players[i].team === 3 || players[i].team === 4) {
          detectedFour = true;
          break;
        }
      }
    }
  }
  const teamCount: 2 | 4 = detectedFour ? 4 : 2;
  const out: TeamAliveSummary[] = [];
  for (let t = 1; t <= teamCount; t++) {
    const teamId = t as HudTeamId;
    const color = teamColors?.[teamId] ?? DEFAULT_TEAM_COLOR_BY_ID[teamId];
    out.push({ team: teamId, color, alive: 0, total: 0 });
  }

  for (let i = 0; i < players.length; i++) {
    const p = players[i];
    if (
      p.isSpectator ||
      p.spectateMode === 'chase' ||
      p.spectateMode === 'free' ||
      p.spectateMode === 'auto'
    ) {
      continue;
    }
    const idx = p.team - 1;
    if (idx < 0 || idx >= teamCount) continue;
    out[idx].total++;
    if (p.alive) out[idx].alive++;
  }

  if (aliveCounts) {
    for (let t = 1; t <= teamCount; t++) {
      const auth = aliveCounts[t as HudTeamId];
      if (typeof auth === 'number' && Number.isFinite(auth)) {
        const clamped = Math.max(0, Math.round(auth));
        out[t - 1].alive = clamped;
        if (out[t - 1].total < clamped) {
          out[t - 1].total = clamped;
        }
      }
    }
  }

  return out;
}

export const BREAKOUT_FLASH_DURATION_MS = 650;
export const DP2_HUD_BREAKOUT_STYLE_ID = 'dp3-dp2-hud-breakout-styles';

export type BreakoutPhase = 'hidden' | 'countdown' | 'break';

export interface BreakoutCountdownState {
  readonly phase: BreakoutPhase;
  readonly text: string;
  readonly secondsRemaining: number;
}

export interface Dp2HudWidgetsOptions {
  /** Optional clock provider in ms for deterministic `Break!` flash timing in tests. */
  now?: () => number;
  /** Duration in ms of the crisp green `Break!` flash after countdown hits `0` (default `650`). */
  breakFlashDurationMs?: number;
}

const DP2_BREAKOUT_FALLBACK_CSS = `
#preround-countdown.is-countdown {
  min-width: 56px;
  text-align: center;
  font-size: 20px;
  font-weight: 900;
  letter-spacing: 0.04em;
  padding: 6px 20px;
  color: #fef3c7;
  border-color: rgba(251, 191, 36, 0.72);
}
#preround-countdown.is-break {
  min-width: 96px;
  text-align: center;
  font-size: 18px;
  font-weight: 900;
  letter-spacing: 0.06em;
  padding: 6px 22px;
  color: #d6ffe0;
  border-color: #39d353;
  background: rgba(10, 22, 16, 0.94);
  box-shadow: 0 0 22px rgba(57, 211, 83, 0.42);
}
`;

function defaultHudNowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

function ensureBreakoutStyles(): void {
  if (typeof document === 'undefined' || !document.head) return;
  if (typeof document.getElementById === 'function' && document.getElementById(DP2_HUD_BREAKOUT_STYLE_ID)) {
    return;
  }
  const style = document.createElement('style');
  style.id = DP2_HUD_BREAKOUT_STYLE_ID;
  style.textContent = DP2_BREAKOUT_FALLBACK_CSS;
  document.head.appendChild(style);
}

/**
 * Formats crisp DP2 pre-round breakout state (`3` / `2` / `1` -> `Break!` -> hidden).
 */
export function formatBreakoutCountdown(
  remainingMs: number,
  breakFlashActive = false,
): BreakoutCountdownState {
  if (Number.isFinite(remainingMs) && remainingMs > 0) {
    const secs = Math.ceil(remainingMs / 1000);
    return {
      phase: 'countdown',
      text: String(secs),
      secondsRemaining: secs,
    };
  }
  if (breakFlashActive) {
    return {
      phase: 'break',
      text: 'Break!',
      secondsRemaining: 0,
    };
  }
  return {
    phase: 'hidden',
    text: '',
    secondsRemaining: 0,
  };
}

/**
 * Formats pre-round freeze/countdown banner copy (`3` / `2` / `1` / `Break!` / `''`).
 */
export function formatPreRoundCountdown(remainingMs: number, breakFlashActive = false): string {
  return formatBreakoutCountdown(remainingMs, breakFlashActive).text;
}

/**
 * Zero-thrash dirty-checked controller for authentic original-DP2 HUD essentials:
 * - 2-Team & 4-Team `.score-pill` slots (`#t1..t4`)
 * - Match Countdown Clock (`#match-clock`, `MM:SS`)
 * - Per-Team Alive Counters (`#alive-counters`, honors `WorldSnapshot.aliveCounts`)
 * - Team Goggle Mask Badge (`#team-goggle-badge`)
 * - Pre-Round Countdown Pill (`#preround-countdown`)
 * - Spare CO2 Tank Pips (`#co2-spares`) + pulsing red `NO AIR` / `SWAPPING` alert (`#co2-no-air`)
 * - Replay-bar `.controls-hint` auto-hide toggle (`body.dp3-replay-active`)
 */
export class Dp2HudWidgets {
  private scorePillEl: HTMLElement | null = null;
  private teamGroups: Record<HudTeamId, HTMLElement | null> = { 1: null, 2: null, 3: null, 4: null };
  private teamLabels: Record<HudTeamId, HTMLElement | null> = { 1: null, 2: null, 3: null, 4: null };
  private teamScores: Record<HudTeamId, HTMLElement | null> = { 1: null, 2: null, 3: null, 4: null };
  private teamAlive: Partial<Record<HudTeamId, HTMLElement | null>> = {};
  private matchClockEl: HTMLElement | null = null;
  private aliveCountersEl: HTMLElement | null = null;
  private goggleBadgeEl: HTMLElement | null = null;
  private goggleLabelEl: HTMLElement | null = null;
  private preRoundEl: HTMLElement | null = null;
  private co2StatEl: HTMLElement | null = null;
  private co2SparesEl: HTMLElement | null = null;
  private co2NoAirEl: HTMLElement | null = null;
  private gearHintEl: HTMLElement | null = null;
  private gearHint = 'Drop: J Flag · B Marker · N CO₂';
  private tankKey = 'N';

  private readonly clockNow: () => number;
  private readonly breakFlashDurationMs: number;

  // Dirty-check caches (strictly 0 DOM writes when unchanged!)
  private lastScoreDigest = '';
  private lastClockDigest = '';
  private lastAliveDigest = '';
  private lastGoggleDigest = '';
  private lastPreRoundDigest = 'hidden|';
  private wasCountingDown = false;
  private breakFlashUntilMs = 0;
  private preRoundDomWrites = 0;
  private lastCo2Digest = '';
  private replayActive = false;

  constructor(options: Dp2HudWidgetsOptions = {}) {
    this.clockNow = options.now ?? defaultHudNowMs;
    this.breakFlashDurationMs =
      typeof options.breakFlashDurationMs === 'number' &&
      Number.isFinite(options.breakFlashDurationMs) &&
      options.breakFlashDurationMs >= 100
        ? Math.round(options.breakFlashDurationMs)
        : BREAKOUT_FLASH_DURATION_MS;
  }

  mount(hudRoot?: HTMLElement | null): void {
    if (typeof document === 'undefined') return;
    const root = hudRoot ?? document.getElementById('hud');
    if (!root) return;

    ensureBreakoutStyles();

    this.scorePillEl = root.querySelector<HTMLElement>('#score-pill');
    for (const t of [1, 2, 3, 4] as const) {
      this.teamGroups[t] = root.querySelector<HTMLElement>(`#t${t}-group`);
      this.teamLabels[t] = root.querySelector<HTMLElement>(`#t${t}-label`);
      this.teamScores[t] = root.querySelector<HTMLElement>(`#t${t}-score`);
      this.teamAlive[t] = root.querySelector<HTMLElement>(`#t${t}-alive`);
    }
    this.matchClockEl = root.querySelector<HTMLElement>('#match-clock');
    this.aliveCountersEl = root.querySelector<HTMLElement>('#alive-counters');
    this.goggleBadgeEl = root.querySelector<HTMLElement>('#team-goggle-badge');
    this.goggleLabelEl = root.querySelector<HTMLElement>('#team-goggle-label');
    this.preRoundEl = root.querySelector<HTMLElement>('#preround-countdown');
    this.co2StatEl = root.querySelector<HTMLElement>('#co2-stat');
    this.co2SparesEl = root.querySelector<HTMLElement>('#co2-spares');
    this.co2NoAirEl = root.querySelector<HTMLElement>('#co2-no-air');
    this.gearHintEl = root.querySelector<HTMLElement>('#gear-drop-hint');
    this.resetCaches();
  }

  /** Resolve labels when bindings change, never in the frame loop. */
  syncKeyHints(root: HTMLElement, bindings: Pick<KeybindStore, 'getKeysForExactCommand' | 'formatKeyLabel'>): void {
    const keyFor = (command: string): string => {
      const key = bindings.getKeysForExactCommand(command)[0];
      return key ? bindings.formatKeyLabel(key) : '';
    };
    root.querySelectorAll<HTMLElement>('[data-hud-bind]').forEach((el) => {
      const labels = (el.dataset.hudBind ?? '').split('|').map(keyFor).filter(Boolean);
      updateText(el, labels.join('/') || '—');
    });
    this.tankKey = keyFor('emptyco2');
    const gear = [
      [keyFor('dropflag'), 'Flag'],
      [keyFor('dropgun'), 'Marker'],
      [this.tankKey, 'CO₂'],
    ].filter(([key]) => key).map(([key, gearName]) => `${key} ${gearName}`);
    this.gearHint = gear.length ? `Drop: ${gear.join(' · ')}` : '';
    this.lastCo2Digest = '';
  }

  private resetCaches(): void {
    this.lastScoreDigest = '';
    this.lastClockDigest = '';
    this.lastAliveDigest = '';
    this.lastGoggleDigest = '';
    this.lastPreRoundDigest = 'hidden|';
    this.wasCountingDown = false;
    this.breakFlashUntilMs = 0;
    this.lastCo2Digest = '';
  }

  /**
   * 1-call Phase 2 drop-in sync straight from `@dp3/sim` `WorldSnapshot` + local `PlayerSnapshot`.
   */
  updateFromSnapshot(
    snap: Dp2HudSnapshotLike,
    localPlayer?: Dp2HudLocalPlayerLike | null,
    nowMs?: number,
  ): void {
    const activeTeamCount: 2 | 4 = snap.activeTeamCount === 4 ? 4 : 2;
    this.updateScoresAndTeams(snap.scores, snap.teamColors, activeTeamCount);
    if (typeof snap.matchTimeRemainingMs === 'number') {
      this.updateMatchClock(snap.matchTimeRemainingMs);
    }
    this.updateAliveCounters(
      snap.players,
      snap.teamColors,
      activeTeamCount,
      true,
      snap.aliveCounts,
    );
    this.updatePreRoundCountdown(snap.roundCountdownMs ?? 0, nowMs);

    if (localPlayer) {
      const isSpec =
        Boolean(localPlayer.isSpectator) ||
        localPlayer.spectateMode === 'chase' ||
        localPlayer.spectateMode === 'free' ||
        localPlayer.spectateMode === 'auto';
      const myColor = isSpec
        ? null
        : (snap.teamColors[localPlayer.team] ?? DEFAULT_TEAM_COLOR_BY_ID[localPlayer.team]);
      this.updateTeamGoggleBadge(myColor);
      this.updateCo2Indicator(
        localPlayer.co2Percent,
        localPlayer.co2Spares ?? 0,
        localPlayer.co2Size,
        {
          noAir: localPlayer.noAir,
          co2SwappingMs: localPlayer.co2SwappingMs,
        },
      );
    }
  }

  updateScoresAndTeams(
    scores: TeamScoresMap,
    teamColors: TeamColorsMap,
    activeTeamCount: 2 | 4 = 2,
  ): void {
    const s1 = scores[1] ?? 0;
    const s2 = scores[2] ?? 0;
    const s3 = scores[3] ?? 0;
    const s4 = scores[4] ?? 0;
    const c1 = teamColors[1] ?? 'purple';
    const c2 = teamColors[2] ?? 'blue';
    const c3 = teamColors[3] ?? 'yellow';
    const c4 = teamColors[4] ?? 'red';
    const digest = `${activeTeamCount}:${c1}:${s1}:${c2}:${s2}:${c3}:${s3}:${c4}:${s4}`;
    if (digest === this.lastScoreDigest) return;
    this.lastScoreDigest = digest;

    const fourTeam = activeTeamCount === 4;
    this.scorePillEl?.classList.toggle('four-team', fourTeam);
    this.teamGroups[3]?.classList.toggle('hidden', !fourTeam);
    this.teamGroups[4]?.classList.toggle('hidden', !fourTeam);

    const entries: [HudTeamId, TeamColor, number][] = [
      [1, c1, s1],
      [2, c2, s2],
      [3, c3, s3],
      [4, c4, s4],
    ];
    for (let i = 0; i < entries.length; i++) {
      const [id, col, val] = entries[i];
      const group = this.teamGroups[id];
      if (group) {
        group.dataset.hudTeam = col;
        group.style.setProperty('--team', TEAM_HUD_CSS[col]);
      }
      const lbl = this.teamLabels[id];
      const num = this.teamScores[id];
      if (lbl) {
        lbl.textContent = col.toUpperCase();
        lbl.style.color = TEAM_HUD_CSS[col];
      }
      if (num) {
        num.textContent = String(val);
      }
    }
  }

  updateMatchClock(remainingMs: number, overtime = false): void {
    const text = overtime ? 'OT' : formatMatchClock(remainingMs);
    const urgent = !overtime && remainingMs > 0 && remainingMs <= 30_000;
    const digest = `${text}|${urgent ? 1 : 0}|${overtime ? 1 : 0}`;
    if (digest === this.lastClockDigest) return;
    this.lastClockDigest = digest;

    if (!this.matchClockEl) return;
    this.matchClockEl.textContent = text;
    this.matchClockEl.classList.toggle('urgent', urgent);
    this.matchClockEl.classList.toggle('overtime', overtime);
  }

  updateAliveCounters(
    players: readonly HudPlayerAliveLike[],
    teamColors?: Partial<Record<HudTeamId, TeamColor>>,
    activeTeamCount?: 2 | 4,
    visible = true,
    aliveCounts?: TeamAliveMap | null,
  ): void {
    if (!this.aliveCountersEl) return;
    if (!visible || (players.length === 0 && !aliveCounts)) {
      if (this.lastAliveDigest !== 'hidden') {
        this.lastAliveDigest = 'hidden';
        this.aliveCountersEl.classList.add('hidden');
        for (const el of Object.values(this.teamAlive)) updateText(el, '');
      }
      return;
    }

    // Zero-allocation fast-path digest before constructing summary objects on steady-state ticks
    let detectedFour = activeTeamCount === 4;
    if (!activeTeamCount) {
      if (aliveCounts && (aliveCounts[3] !== undefined || aliveCounts[4] !== undefined)) {
        detectedFour = true;
      } else {
        for (let i = 0; i < players.length; i++) {
          if (players[i].team === 3 || players[i].team === 4) {
            detectedFour = true;
            break;
          }
        }
      }
    }
    const teamCount: 2 | 4 = detectedFour ? 4 : 2;
    let a1 = 0;
    let t1 = 0;
    let a2 = 0;
    let t2 = 0;
    let a3 = 0;
    let t3 = 0;
    let a4 = 0;
    let t4 = 0;
    for (let i = 0; i < players.length; i++) {
      const p = players[i];
      if (
        p.isSpectator ||
        p.spectateMode === 'chase' ||
        p.spectateMode === 'free' ||
        p.spectateMode === 'auto'
      ) {
        continue;
      }
      if (p.team === 1) {
        t1++;
        if (p.alive) a1++;
      } else if (p.team === 2) {
        t2++;
        if (p.alive) a2++;
      } else if (teamCount === 4 && p.team === 3) {
        t3++;
        if (p.alive) a3++;
      } else if (teamCount === 4 && p.team === 4) {
        t4++;
        if (p.alive) a4++;
      }
    }
    if (aliveCounts) {
      if (typeof aliveCounts[1] === 'number' && Number.isFinite(aliveCounts[1])) {
        a1 = Math.max(0, Math.round(aliveCounts[1]));
        if (t1 < a1) t1 = a1;
      }
      if (typeof aliveCounts[2] === 'number' && Number.isFinite(aliveCounts[2])) {
        a2 = Math.max(0, Math.round(aliveCounts[2]));
        if (t2 < a2) t2 = a2;
      }
      if (teamCount === 4 && typeof aliveCounts[3] === 'number' && Number.isFinite(aliveCounts[3])) {
        a3 = Math.max(0, Math.round(aliveCounts[3]));
        if (t3 < a3) t3 = a3;
      }
      if (teamCount === 4 && typeof aliveCounts[4] === 'number' && Number.isFinite(aliveCounts[4])) {
        a4 = Math.max(0, Math.round(aliveCounts[4]));
        if (t4 < a4) t4 = a4;
      }
    }
    const c1 = teamColors?.[1] ?? DEFAULT_TEAM_COLOR_BY_ID[1];
    const c2 = teamColors?.[2] ?? DEFAULT_TEAM_COLOR_BY_ID[2];
    const c3 = teamColors?.[3] ?? DEFAULT_TEAM_COLOR_BY_ID[3];
    const c4 = teamColors?.[4] ?? DEFAULT_TEAM_COLOR_BY_ID[4];
    const digest =
      teamCount === 4
        ? `4|1:${c1}:${a1}/${t1},2:${c2}:${a2}/${t2},3:${c3}:${a3}/${t3},4:${c4}:${a4}/${t4},`
        : `2|1:${c1}:${a1}/${t1},2:${c2}:${a2}/${t2},`;
    if (digest === this.lastAliveDigest) return;
    this.lastAliveDigest = digest;

    const counts = computeTeamAliveCounts(players, teamColors, activeTeamCount, aliveCounts);

    this.aliveCountersEl.classList.remove('hidden');
    const descriptions: string[] = [];
    for (const { team, color, alive, total } of counts) {
      const text = `${alive}/${total} alive`;
      updateText(this.teamAlive[team] ?? null, text);
      descriptions.push(`${color.toUpperCase()} ${text}`);
    }
    this.aliveCountersEl.textContent = descriptions.join(', ');
  }

  updateTeamGoggleBadge(teamColor: TeamColor | null): void {
    const key = teamColor ?? 'none';
    if (key === this.lastGoggleDigest) return;
    this.lastGoggleDigest = key;

    if (!this.goggleBadgeEl) return;
    if (!teamColor) {
      this.goggleBadgeEl.classList.add('hidden');
      return;
    }
    const css = TEAM_HUD_CSS[teamColor];
    this.goggleBadgeEl.classList.remove('hidden');
    this.goggleBadgeEl.style.setProperty('--goggle-color', css);
    if (this.goggleLabelEl) {
      this.goggleLabelEl.textContent = teamColor.toUpperCase();
    }
  }

  updatePreRoundCountdown(remainingMs: number, nowMs?: number): BreakoutCountdownState {
    const now = nowMs !== undefined && Number.isFinite(nowMs) ? nowMs : this.clockNow();
    const safeRemaining = Number.isFinite(remainingMs) && remainingMs > 0 ? remainingMs : 0;

    if (safeRemaining > 0) {
      this.wasCountingDown = true;
      this.breakFlashUntilMs = 0;
    } else if (this.wasCountingDown) {
      this.wasCountingDown = false;
      this.breakFlashUntilMs = now + this.breakFlashDurationMs;
    } else if (this.breakFlashUntilMs > 0 && now >= this.breakFlashUntilMs) {
      this.breakFlashUntilMs = 0;
    }

    const breakActive = safeRemaining <= 0 && this.breakFlashUntilMs > 0 && now < this.breakFlashUntilMs;
    const state = formatBreakoutCountdown(safeRemaining, breakActive);
    const digest = `${state.phase}|${state.text}`;
    if (digest === this.lastPreRoundDigest) return state;
    this.lastPreRoundDigest = digest;

    if (!this.preRoundEl) return state;
    this.preRoundDomWrites += 1;

    if (state.phase === 'hidden') {
      this.preRoundEl.classList.add('hidden');
      this.preRoundEl.classList.remove('go', 'is-countdown', 'is-break');
      return state;
    }

    this.preRoundEl.textContent = state.text;
    this.preRoundEl.classList.toggle('is-countdown', state.phase === 'countdown');
    this.preRoundEl.classList.toggle('is-break', state.phase === 'break');
    this.preRoundEl.classList.toggle('go', state.phase === 'break');
    this.preRoundEl.classList.remove('hidden');
    return state;
  }

  /**
   * Advances expiration of the `650ms` crisp green `Break!` flash between snapshots.
   * Performs strictly 0 DOM writes when no flash is active or before expiration!
   */
  tickPreRoundBreakFlash(nowMs?: number): boolean {
    if (this.breakFlashUntilMs <= 0) return false;
    const now = nowMs !== undefined && Number.isFinite(nowMs) ? nowMs : this.clockNow();
    if (now < this.breakFlashUntilMs) return false;
    this.updatePreRoundCountdown(0, now);
    return true;
  }

  getPreRoundDomWriteCount(): number {
    return this.preRoundDomWrites;
  }

  updateCo2Indicator(
    co2Percent: number,
    spareTanks: number | Co2SpareInventory | null = 0,
    tankSize?: number | string | null,
    optionsOrMaxSpares: number | Co2IndicatorOptions = 3,
  ): Co2IndicatorState {
    const state = computeCo2IndicatorState(co2Percent, spareTanks, tankSize, optionsOrMaxSpares);
    const swapSecTenths = state.swapping ? Math.ceil(state.swappingMs / 100) : 0;
    const digest = `${state.percent}|${state.tierLabel}|${state.spareCount}|${state.maxSpares}|${state.noAir ? 1 : 0}|${state.lowAir ? 1 : 0}|${swapSecTenths}`;
    if (digest === this.lastCo2Digest) return state;
    this.lastCo2Digest = digest;

    if (this.co2StatEl) {
      this.co2StatEl.classList.toggle('co2-empty-alert', state.noAir && !state.swapping);
      this.co2StatEl.classList.toggle('co2-low', state.lowAir);
      this.co2StatEl.classList.toggle('co2-swapping', state.swapping);
    }
    if (this.co2NoAirEl) {
      const showBadge = state.noAir || state.swapping;
      this.co2NoAirEl.classList.toggle('hidden', !showBadge);
      this.co2NoAirEl.classList.toggle('swapping', state.swapping);
      if (state.swapping) {
        this.co2NoAirEl.textContent = `SWAP ${(state.swappingMs / 1000).toFixed(1)}s`;
      } else if (state.noAir) {
        this.co2NoAirEl.textContent = 'NO AIR';
      }
    }
    if (this.co2SparesEl) {
      this.co2SparesEl.textContent = '';
      const tier = document.createElement('span');
      tier.className = 'co2-tier';
      tier.textContent =
        state.spareCount > 0 ? `${state.tierLabel} · ×${state.spareCount}` : state.tierLabel;
      this.co2SparesEl.appendChild(tier);
      const pipTotal = Math.min(4, state.maxSpares);
      const filled = Math.min(pipTotal, state.spareCount);
      for (let i = 0; i < pipTotal; i++) {
        const pip = document.createElement('span');
        pip.className = `co2-pip${i < filled ? ' full' : ''}`;
        this.co2SparesEl.appendChild(pip);
      }
    }
    if (this.gearHintEl) {
      this.gearHintEl.classList.toggle('urgent', state.noAir && !state.swapping);
      if (state.swapping) {
        this.gearHintEl.textContent = 'Swapping fresh CO₂ tank...';
      } else if (state.noAir) {
        this.gearHintEl.textContent =
          !this.tankKey
            ? 'No Air · Pick up CO₂'
            : state.spareCount > 0
              ? `No Air · Press ${this.tankKey} to swap spare CO₂`
              : `No Air · Pick up CO₂ or press ${this.tankKey}`;
      } else {
        updateText(this.gearHintEl, this.gearHint);
      }
    }
    return state;
  }

  /**
   * Mirrors replay bar visibility onto `document.body.classList` so `.controls-hint` auto-hides cleanly.
   */
  setReplayBarActive(active: boolean): void {
    const next = Boolean(active);
    if (next === this.replayActive) return;
    this.replayActive = next;
    if (typeof document !== 'undefined' && document.body) {
      document.body.classList.toggle('dp3-replay-active', next);
    }
  }

  reset(): void {
    this.resetCaches();
    this.setReplayBarActive(false);
    this.goggleBadgeEl?.classList.add('hidden');
    this.aliveCountersEl?.classList.add('hidden');
    for (const el of Object.values(this.teamAlive)) updateText(el, '');
    this.preRoundEl?.classList.add('hidden');
    this.preRoundEl?.classList.remove('go', 'is-countdown', 'is-break');
    this.co2NoAirEl?.classList.add('hidden');
    this.co2StatEl?.classList.remove('co2-empty-alert', 'co2-low', 'co2-swapping');
  }

  dispose(): void {
    this.reset();
    this.scorePillEl = null;
    this.teamGroups = { 1: null, 2: null, 3: null, 4: null };
    this.teamLabels = { 1: null, 2: null, 3: null, 4: null };
    this.teamScores = { 1: null, 2: null, 3: null, 4: null };
    this.teamAlive = {};
    this.matchClockEl = null;
    this.aliveCountersEl = null;
    this.goggleBadgeEl = null;
    this.goggleLabelEl = null;
    this.preRoundEl = null;
    this.co2StatEl = null;
    this.co2SparesEl = null;
    this.co2NoAirEl = null;
    this.gearHintEl = null;
  }
}
