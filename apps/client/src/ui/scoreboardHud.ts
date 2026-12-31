import {
  DEFAULT_TEAM_COLORS,
  TeamAliveMap,
  TeamColor,
  TeamColorsMap,
  TeamId,
  TeamScoresMap,
  getTeamColor,
} from '@dp3/bsp';
import type { GameMode, SpectateMode } from '@dp3/sim';
import { formatMatchClock } from './dp2HudWidgets.js';
import { displayPlayerName, displayRoomName, HUD_TEAM_COLORS, updateText } from './hud/presentation.js';

export type { TeamAliveMap, TeamColor, TeamColorsMap, TeamId, TeamScoresMap } from '@dp3/bsp';

export type ActiveTeamCount = 2 | 4;
export type TeamSwitchChoice = TeamId | 'auto' | 'spectate';
export type ScoreboardTeamColors = Partial<Record<TeamId, TeamColor>> & {
  1: TeamColor;
  2: TeamColor;
};
export type ScoreboardTeamScores = Partial<Record<TeamId, number>> & {
  1: number;
  2: number;
};

/**
 * Compatible superset of `@dp3/sim` `PlayerSnapshot`, supporting 2-team & 4-team CTF,
 * spectators, flag returns, and live/best tag streaks.
 */
export interface ScoreboardPlayerRow {
  id: string;
  name: string;
  team: 0 | TeamId;
  isBot?: boolean;
  alive?: boolean;
  kills: number;
  deaths: number;
  captures: number;
  returns?: number;
  flagReturns?: number;
  assists?: number;
  streak?: number;
  killStreak?: number;
  bestStreak?: number;
  pingMs?: number;
  carryingFlagId?: string | null;
  isSpectator?: boolean;
  spectateMode?: SpectateMode;
}

export interface ScoreboardInput {
  mapName: string;
  mapTitle?: string;
  mode?: GameMode | string;
  activeTeamCount?: ActiveTeamCount;
  scores: ScoreboardTeamScores;
  teamColors: ScoreboardTeamColors;
  aliveCounts?: TeamAliveMap;
  mvpId?: string | null;
  players: readonly ScoreboardPlayerRow[];
  localPlayerId?: string | null;
  followedPlayerId?: string | null;
  roomId?: string;
  matchTimeRemainingMs?: number;
  roundNumber?: number;
  metaText?: string;
  backendLabel?: string;
  netModeLabel?: string;
  localChoice?: TeamSwitchChoice | null;
}

export interface BoxscoreAward {
  playerId: string;
  playerName: string;
  team: 0 | TeamId;
  teamColor: TeamColor | 'neutral';
  isBot: boolean;
  value: number;
  detail: string;
}

export interface TeamStanding {
  team: TeamId;
  color: TeamColor;
  label: string;
  colorCss: string;
  score: number;
  playerCount: number;
  totalKills: number;
  totalCaptures: number;
}

export interface PostMatchBoxscore {
  activeTeamCount: ActiveTeamCount;
  standings: TeamStanding[];
  winningTeams: TeamId[];
  isDraw: boolean;
  scoreline: string;
  mvp: BoxscoreAward | null;
  topFragger: BoxscoreAward | null;
  topFlagRunner: BoxscoreAward | null;
  bestStreak: BoxscoreAward | null;
}

export interface TeamSwitchBarOptions {
  activeTeamCount: ActiveTeamCount;
  teamColors: ScoreboardTeamColors;
  currentChoice?: TeamSwitchChoice | null;
  teamCounts?: Partial<Record<TeamId, number>>;
  spectatorCount?: number;
  onSelectTeam: (choice: TeamSwitchChoice) => void;
  disabled?: boolean;
}

export interface ScoreboardDomRefs {
  scoreboard: HTMLElement | null;
  title: HTMLElement | null;
  meta: HTMLElement | null;
  clock: HTMLElement | null;
  room: HTMLElement | null;
  columns: HTMLElement | null;
  teamCols: Partial<Record<TeamId, HTMLElement | null>>;
  teamHeads: Partial<Record<TeamId, HTMLElement | null>>;
  teamRows: Partial<Record<TeamId, HTMLElement | null>>;
  spectators: HTMLElement | null;
  sbTeamSwitchBar: HTMLElement | null;
  pauseTeamSwitchBar: HTMLElement | null;
  postmatchBoxscore: HTMLElement | null;
}

export interface ScoreboardHudOptions {
  refs?: Partial<ScoreboardDomRefs>;
  onSelectTeam?: (choice: TeamSwitchChoice) => void;
  autoBind?: boolean;
}

export interface PartitionedScoreboardRoster {
  activeTeamCount: ActiveTeamCount;
  teams: Record<TeamId, ScoreboardPlayerRow[]>;
  spectators: ScoreboardPlayerRow[];
  humanCount: number;
  botCount: number;
}

export const SCOREBOARD_TEAM_CSS = HUD_TEAM_COLORS;

export const SCOREBOARD_MODE_LABELS: Readonly<Record<GameMode, string>> = Object.freeze({
  ctf: 'CTF',
  elim: 'ELIM',
  duel: 'DUEL',
  instagib: 'INSTAGIB',
  koth: 'KOTH',
  tdm: 'TDM',
  siege: 'SIEGE',
  pong: 'PONG',
});

/** Formats a clean uppercase mode badge label for all 8 DP3 game modes. */
export function formatScoreboardModeLabel(mode?: GameMode | string | null): string {
  if (typeof mode !== 'string') return '';
  const key = mode.trim().toLowerCase();
  if (!key) return '';
  if (key in SCOREBOARD_MODE_LABELS) {
    return SCOREBOARD_MODE_LABELS[key as GameMode];
  }
  return key.toUpperCase().slice(0, 12);
}

export const MVP_WEIGHTS = Object.freeze({
  capture: 5,
  return: 3,
  kill: 2,
  death: -0.5,
});

const ALL_TEAM_IDS: readonly TeamId[] = [1, 2, 3, 4];
const TWO_TEAM_IDS: readonly TeamId[] = [1, 2];

const SCOREBOARD_STYLE_ID = 'dp3-scoreboard-hud-styles';

// The in-game board is styled by hud/match.css. These controls also mount in the lobby.
const SCOREBOARD_FALLBACK_CSS = `
.sb-team-switch-bar {
  margin-top: 12px;
  padding-top: 10px;
  border-top: 1px solid rgba(255, 255, 255, 0.1);
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.sb-team-btn {
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  border-radius: 7px;
  border: 1px solid rgba(255, 255, 255, 0.16);
  background: rgba(255, 255, 255, 0.05);
  color: #e2e8f0;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.04em;
  transition: border-color 0.12s ease, background 0.12s ease, transform 0.08s ease;
}
.sb-team-btn:hover:not(:disabled) {
  transform: translateY(-1px);
  border-color: var(--sb-team-color, rgba(255, 255, 255, 0.45));
  background: rgba(255, 255, 255, 0.1);
}
.sb-team-btn.active {
  border-color: var(--sb-team-color, var(--signal, #39d353));
  background: rgba(255, 255, 255, 0.13);
  color: #ffffff;
}
.sb-team-btn:disabled {
  opacity: 0.48;
  cursor: not-allowed;
}
.sb-team-btn-swatch {
  width: 8px;
  height: 8px;
  border-radius: 999px;
  background: var(--sb-team-color, #94a3b8);
}
.sb-team-btn-count {
  opacity: 0.72;
  font-weight: 600;
}
.postmatch-boxscore {
  margin-bottom: 14px;
  padding: 12px 14px;
  border-radius: 11px;
  background: rgba(255, 255, 255, 0.035);
  border: 1px solid rgba(255, 255, 255, 0.12);
}
.pm-scoreline-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 10px;
}
.pm-scoreline-pills {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.pm-team-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 9px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.06);
  border: 1px solid var(--pm-team-color, rgba(255, 255, 255, 0.2));
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 11px;
  font-weight: 800;
  color: #f8fafc;
}
.pm-team-pill.winner {
  background: rgba(57, 211, 83, 0.14);
}
.pm-scoreline-text {
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 11px;
  color: #94a3b8;
  font-weight: 700;
}
.pm-awards-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
}
.pm-award-card {
  padding: 8px 10px;
  border-radius: 8px;
  background: rgba(10, 15, 22, 0.72);
  border: 1px solid rgba(255, 255, 255, 0.09);
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.pm-award-card.pm-award-mvp {
  border-color: rgba(251, 191, 36, 0.45);
}
.pm-award-title {
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 9.5px;
  font-weight: 800;
  letter-spacing: 0.08em;
  color: #94a3b8;
}
.pm-award-card.pm-award-mvp .pm-award-title {
  color: #fbbf24;
}
.pm-award-player {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 13px;
  font-weight: 700;
  color: #f8fafc;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pm-award-detail {
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 10.5px;
  color: #cbd5e1;
  font-variant-numeric: tabular-nums;
}
@media (max-width: 720px) {
  .pm-awards-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
`;

function ensureScoreboardFallbackStyles(): void {
  if (typeof document === 'undefined' || !document.head) return;
  if (document.getElementById(SCOREBOARD_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = SCOREBOARD_STYLE_ID;
  style.textContent = SCOREBOARD_FALLBACK_CSS;
  // Insert before stylesheet links so style.css can cleanly override any rule.
  if (document.head.firstChild) {
    document.head.insertBefore(style, document.head.firstChild);
  } else {
    document.head.appendChild(style);
  }
}

function span(parent: HTMLElement, className: string, text = ''): HTMLSpanElement {
  const el = document.createElement('span');
  el.className = className;
  el.textContent = text;
  parent.appendChild(el);
  return el;
}

function clearElement(el: HTMLElement): void {
  while (el.firstChild) {
    el.removeChild(el.firstChild);
  }
}

function finiteOrZero(n: number | undefined): number {
  return typeof n === 'number' && Number.isFinite(n) ? n : 0;
}

export function getPlayerReturns(player: ScoreboardPlayerRow): number {
  if (typeof player.returns === 'number' && Number.isFinite(player.returns)) {
    return player.returns;
  }
  if (typeof player.flagReturns === 'number' && Number.isFinite(player.flagReturns)) {
    return player.flagReturns;
  }
  return 0;
}

export function getPlayerCurrentStreak(player: ScoreboardPlayerRow): number {
  if (typeof player.streak === 'number' && Number.isFinite(player.streak)) {
    return player.streak;
  }
  if (typeof player.killStreak === 'number' && Number.isFinite(player.killStreak)) {
    return player.killStreak;
  }
  if (typeof player.bestStreak === 'number' && Number.isFinite(player.bestStreak)) {
    return player.bestStreak;
  }
  return 0;
}

export function getPlayerBestStreak(player: ScoreboardPlayerRow): number {
  const best = finiteOrZero(player.bestStreak);
  const cur = finiteOrZero(player.streak);
  const ks = finiteOrZero(player.killStreak);
  return Math.max(best, cur, ks);
}

export function isPlayerSpectator(player: ScoreboardPlayerRow): boolean {
  if (player.isSpectator === true) return true;
  if (player.isSpectator === false) return false;
  if (player.team === 0) return true;
  return (
    player.spectateMode === 'chase' ||
    player.spectateMode === 'free' ||
    player.spectateMode === 'auto'
  );
}

export function resolveScoreboardTeamColor(
  teamColors: ScoreboardTeamColors | undefined,
  team: TeamId,
): TeamColor {
  const explicit = teamColors?.[team];
  if (explicit) return explicit;
  if (team === 4 && teamColors?.[1] === 'purple') return 'red';
  return getTeamColor(teamColors as TeamColorsMap | undefined, team) ?? DEFAULT_TEAM_COLORS[team];
}

export function resolveScoreboardTeamCss(color: TeamColor | 'neutral'): string {
  if (color === 'neutral') return '#94a3b8';
  return SCOREBOARD_TEAM_CSS[color] ?? '#94a3b8';
}

export function resolveActiveTeamCount(
  input: Pick<ScoreboardInput, 'activeTeamCount' | 'players' | 'scores' | 'teamColors'>,
): ActiveTeamCount {
  if (input.activeTeamCount === 4) return 4;
  if (input.activeTeamCount === 2) return 2;

  for (let i = 0; i < input.players.length; i++) {
    const t = input.players[i].team;
    if (t === 3 || t === 4) return 4;
  }
  if (input.teamColors[3] !== undefined || input.teamColors[4] !== undefined) {
    return 4;
  }
  if ((input.scores[3] ?? 0) > 0 || (input.scores[4] ?? 0) > 0) {
    return 4;
  }
  return 2;
}

/**
 * Pure DP2 MVP rating formula: `caps * 5 + returns * 3 + kills * 2 - deaths * 0.5`.
 */
export function computePlayerMvpScore(player: ScoreboardPlayerRow): number {
  const caps = finiteOrZero(player.captures);
  const returns = getPlayerReturns(player);
  const kills = finiteOrZero(player.kills);
  const deaths = finiteOrZero(player.deaths);
  return (
    caps * MVP_WEIGHTS.capture +
    returns * MVP_WEIGHTS.return +
    kills * MVP_WEIGHTS.kill +
    deaths * MVP_WEIGHTS.death
  );
}

/**
 * Sorts scoreboard rows deterministically by MVP rating, captures, kills, fewest deaths, returns, and name.
 */
export function sortScoreboardPlayers(
  players: readonly ScoreboardPlayerRow[],
): ScoreboardPlayerRow[] {
  return [...players].sort((a, b) => {
    const scoreDiff = computePlayerMvpScore(b) - computePlayerMvpScore(a);
    if (scoreDiff !== 0) return scoreDiff;
    const capDiff = finiteOrZero(b.captures) - finiteOrZero(a.captures);
    if (capDiff !== 0) return capDiff;
    const killDiff = finiteOrZero(b.kills) - finiteOrZero(a.kills);
    if (killDiff !== 0) return killDiff;
    const deathDiff = finiteOrZero(a.deaths) - finiteOrZero(b.deaths);
    if (deathDiff !== 0) return deathDiff;
    const retDiff = getPlayerReturns(b) - getPlayerReturns(a);
    if (retDiff !== 0) return retDiff;
    const nameDiff = a.name.localeCompare(b.name);
    if (nameDiff !== 0) return nameDiff;
    return a.id.localeCompare(b.id);
  });
}

/**
 * Partitions players into sorted teams (1..2 or 1..4) plus spectators.
 */
export function partitionScoreboardPlayers(
  input: Pick<ScoreboardInput, 'players' | 'scores' | 'teamColors' | 'activeTeamCount'>,
): PartitionedScoreboardRoster {
  const activeTeamCount = resolveActiveTeamCount(input);
  const teams: Record<TeamId, ScoreboardPlayerRow[]> = { 1: [], 2: [], 3: [], 4: [] };
  const spectators: ScoreboardPlayerRow[] = [];
  let humanCount = 0;
  let botCount = 0;

  for (let i = 0; i < input.players.length; i++) {
    const p = input.players[i];
    if (p.isBot) botCount++;
    else humanCount++;

    if (isPlayerSpectator(p)) {
      spectators.push(p);
      continue;
    }

    if (p.team === 1 || p.team === 2) {
      teams[p.team].push(p);
    } else if (activeTeamCount === 4 && (p.team === 3 || p.team === 4)) {
      teams[p.team].push(p);
    } else {
      spectators.push(p);
    }
  }

  teams[1] = sortScoreboardPlayers(teams[1]);
  teams[2] = sortScoreboardPlayers(teams[2]);
  teams[3] = sortScoreboardPlayers(teams[3]);
  teams[4] = sortScoreboardPlayers(teams[4]);
  spectators.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));

  return {
    activeTeamCount,
    teams,
    spectators,
    humanCount,
    botCount,
  };
}

function formatMvpPoints(score: number): string {
  return Number.isInteger(score) ? String(score) : score.toFixed(1);
}

function makeAward(
  player: ScoreboardPlayerRow,
  teamColors: ScoreboardTeamColors,
  value: number,
  detail: string,
): BoxscoreAward {
  const color: TeamColor | 'neutral' =
    player.team === 0 ? 'neutral' : resolveScoreboardTeamColor(teamColors, player.team);
  return {
    playerId: player.id,
    playerName: player.name,
    team: player.team,
    teamColor: color,
    isBot: Boolean(player.isBot),
    value,
    detail,
  };
}

/**
 * Converts a UI `TeamSwitchChoice` into the wire `join_team` target (`0` = Spectate).
 */
export function toJoinTeamTarget(choice: TeamSwitchChoice): 0 | TeamId | 'auto' {
  return choice === 'spectate' ? 0 : choice;
}

/**
 * Pure Post-Match Boxscore calculator.
 * Computes team standings, scoreline, MVP (honoring authoritative `mvpId` when present,
 * otherwise `caps*5 + returns*3 + kills*2 - deaths*0.5`), Top Fragger, Top Flag Runner,
 * and Best Streak cleanly for 2-team OR 4-team matches.
 */
export function computeMatchBoxscore(
  input: Pick<ScoreboardInput, 'players' | 'scores' | 'teamColors' | 'activeTeamCount' | 'mvpId'>,
): PostMatchBoxscore {
  const activeTeamCount = resolveActiveTeamCount(input);
  const teamIds = activeTeamCount === 4 ? ALL_TEAM_IDS : TWO_TEAM_IDS;

  const roster = partitionScoreboardPlayers(input);
  const activePlayers: ScoreboardPlayerRow[] = [];
  const standings: TeamStanding[] = [];

  for (let i = 0; i < teamIds.length; i++) {
    const team = teamIds[i];
    const members = roster.teams[team];
    let totalKills = 0;
    let totalCaptures = 0;
    for (let j = 0; j < members.length; j++) {
      const m = members[j];
      activePlayers.push(m);
      totalKills += finiteOrZero(m.kills);
      totalCaptures += finiteOrZero(m.captures);
    }
    const color = resolveScoreboardTeamColor(input.teamColors, team);
    standings.push({
      team,
      color,
      label: color.toUpperCase(),
      colorCss: resolveScoreboardTeamCss(color),
      score: finiteOrZero(input.scores[team]),
      playerCount: members.length,
      totalKills,
      totalCaptures,
    });
  }

  standings.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.totalCaptures !== a.totalCaptures) return b.totalCaptures - a.totalCaptures;
    if (b.totalKills !== a.totalKills) return b.totalKills - a.totalKills;
    return a.team - b.team;
  });

  const topScore = standings.length > 0 ? standings[0].score : 0;
  const winningTeams = standings.filter((s) => s.score === topScore).map((s) => s.team);
  const isDraw = winningTeams.length > 1;

  let scoreline: string;
  if (activeTeamCount === 2) {
    const c1 = resolveScoreboardTeamColor(input.teamColors, 1).toUpperCase();
    const c2 = resolveScoreboardTeamColor(input.teamColors, 2).toUpperCase();
    scoreline = `${c1} ${finiteOrZero(input.scores[1])} – ${finiteOrZero(input.scores[2])} ${c2}`;
  } else {
    scoreline = standings.map((s) => `${s.label} ${s.score}`).join(' · ');
  }

  let mvp: BoxscoreAward | null = null;
  let topFragger: BoxscoreAward | null = null;
  let topFlagRunner: BoxscoreAward | null = null;
  let bestStreak: BoxscoreAward | null = null;

  if (activePlayers.length > 0) {
    const byMvp = sortScoreboardPlayers(activePlayers);
    const authoritativeMvp = input.mvpId
      ? (activePlayers.find((p) => p.id === input.mvpId) ??
        input.players.find((p) => p.id === input.mvpId) ??
        null)
      : null;
    const mvpPlayer = authoritativeMvp ?? byMvp[0];
    const mvpScore = computePlayerMvpScore(mvpPlayer);
    const mvpCaps = finiteOrZero(mvpPlayer.captures);
    const mvpRets = getPlayerReturns(mvpPlayer);
    const mvpKills = finiteOrZero(mvpPlayer.kills);
    mvp = makeAward(
      mvpPlayer,
      input.teamColors,
      mvpScore,
      `${formatMvpPoints(mvpScore)} pts · ${mvpCaps}C ${mvpRets}R ${mvpKills}K`,
    );

    const byKills = [...activePlayers].sort((a, b) => {
      const kd = finiteOrZero(b.kills) - finiteOrZero(a.kills);
      if (kd !== 0) return kd;
      const dd = finiteOrZero(a.deaths) - finiteOrZero(b.deaths);
      if (dd !== 0) return dd;
      const md = computePlayerMvpScore(b) - computePlayerMvpScore(a);
      if (md !== 0) return md;
      return a.id.localeCompare(b.id);
    });
    const fragger = byKills[0];
    if (finiteOrZero(fragger.kills) > 0) {
      topFragger = makeAward(
        fragger,
        input.teamColors,
        finiteOrZero(fragger.kills),
        `${finiteOrZero(fragger.kills)}K / ${finiteOrZero(fragger.deaths)}D`,
      );
    }

    const byFlags = [...activePlayers].sort((a, b) => {
      const cd = finiteOrZero(b.captures) - finiteOrZero(a.captures);
      if (cd !== 0) return cd;
      const rd = getPlayerReturns(b) - getPlayerReturns(a);
      if (rd !== 0) return rd;
      const md = computePlayerMvpScore(b) - computePlayerMvpScore(a);
      if (md !== 0) return md;
      return a.id.localeCompare(b.id);
    });
    const runner = byFlags[0];
    const runnerCaps = finiteOrZero(runner.captures);
    const runnerRets = getPlayerReturns(runner);
    if (runnerCaps > 0 || runnerRets > 0) {
      const detail =
        runnerCaps > 0 && runnerRets > 0
          ? `${runnerCaps} CAP · ${runnerRets} RET`
          : runnerCaps > 0
            ? `${runnerCaps} CAP`
            : `${runnerRets} RET`;
      topFlagRunner = makeAward(
        runner,
        input.teamColors,
        runnerCaps > 0 ? runnerCaps : runnerRets,
        detail,
      );
    }

    const byStreak = [...activePlayers].sort((a, b) => {
      const sd = getPlayerBestStreak(b) - getPlayerBestStreak(a);
      if (sd !== 0) return sd;
      const kd = finiteOrZero(b.kills) - finiteOrZero(a.kills);
      if (kd !== 0) return kd;
      const dd = finiteOrZero(a.deaths) - finiteOrZero(b.deaths);
      if (dd !== 0) return dd;
      return a.id.localeCompare(b.id);
    });
    const streaker = byStreak[0];
    const streakVal = getPlayerBestStreak(streaker);
    if (streakVal > 0) {
      bestStreak = makeAward(
        streaker,
        input.teamColors,
        streakVal,
        `${streakVal} TAG STREAK`,
      );
    }
  }

  return {
    activeTeamCount,
    standings,
    winningTeams,
    isDraw,
    scoreline,
    mvp,
    topFragger,
    topFlagRunner,
    bestStreak,
  };
}

interface TeamSwitchBarCacheEntry {
  digest: string;
  onSelectTeam: (choice: TeamSwitchChoice) => void;
}

const teamSwitchBarCache = new WeakMap<HTMLElement, TeamSwitchBarCacheEntry>();
const postMatchBoxscoreCache = new WeakMap<HTMLElement, string>();

/**
 * Renders the 1-click Team Switch Bar into EITHER `#sb-team-switch-bar` OR `#pause-team-switch-bar`.
 * Dirty-checked per container so unchanged state triggers ZERO DOM writes while keeping callback fresh.
 */
export function renderTeamSwitchBar(
  container: HTMLElement | null,
  options: TeamSwitchBarOptions,
): boolean {
  if (!container || typeof document === 'undefined') return false;
  ensureScoreboardFallbackStyles();

  const teamIds = options.activeTeamCount === 4 ? ALL_TEAM_IDS : TWO_TEAM_IDS;
  let digest = `${options.activeTeamCount}|${String(options.currentChoice ?? '')}|${options.disabled ? 1 : 0}|${options.spectatorCount ?? ''}|`;
  for (let i = 0; i < teamIds.length; i++) {
    const t = teamIds[i];
    const c = resolveScoreboardTeamColor(options.teamColors, t);
    digest += `${t}:${c}:${options.teamCounts?.[t] ?? ''},`;
  }

  const cached = teamSwitchBarCache.get(container);
  if (cached && cached.digest === digest) {
    cached.onSelectTeam = options.onSelectTeam;
    return false;
  }

  const entry: TeamSwitchBarCacheEntry = {
    digest,
    onSelectTeam: options.onSelectTeam,
  };
  teamSwitchBarCache.set(container, entry);

  clearElement(container);

  const makeButton = (
    choice: TeamSwitchChoice,
    label: string,
    colorCss: string | null,
    count?: number,
    extraClass = '',
  ): HTMLButtonElement => {
    const btn = document.createElement('button');
    btn.type = 'button';
    const isActive = options.currentChoice === choice;
    btn.className = `sb-team-btn${extraClass ? ` ${extraClass}` : ''}${isActive ? ' active' : ''}`;
    btn.dataset.teamChoice = String(choice);
    btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
    if (options.disabled) {
      btn.disabled = true;
    }
    if (colorCss) {
      btn.style.setProperty('--sb-team-color', colorCss);
      const swatch = document.createElement('span');
      swatch.className = 'sb-team-btn-swatch';
      swatch.setAttribute('aria-hidden', 'true');
      btn.appendChild(swatch);
    }

    const textEl = document.createElement('span');
    textEl.textContent = label;
    btn.appendChild(textEl);

    if (typeof count === 'number' && Number.isFinite(count)) {
      const countEl = document.createElement('span');
      countEl.className = 'sb-team-btn-count';
      countEl.textContent = `(${count})`;
      btn.appendChild(countEl);
    }

    btn.addEventListener('click', () => {
      const latest = teamSwitchBarCache.get(container);
      latest?.onSelectTeam(choice);
    });
    return btn;
  };

  for (let i = 0; i < teamIds.length; i++) {
    const t = teamIds[i];
    const color = resolveScoreboardTeamColor(options.teamColors, t);
    container.appendChild(
      makeButton(
        t,
        color.toUpperCase(),
        resolveScoreboardTeamCss(color),
        options.teamCounts?.[t],
        `sb-team-btn-${color}`,
      ),
    );
  }

  container.appendChild(makeButton('auto', 'AUTO', null, undefined, 'sb-team-btn-auto'));
  container.appendChild(
    makeButton('spectate', 'SPECTATE', null, options.spectatorCount, 'sb-team-btn-spec'),
  );

  return true;
}

function buildBoxscoreDigest(box: PostMatchBoxscore): string {
  let d = `${box.activeTeamCount}|${box.isDraw ? 1 : 0}|${box.scoreline}|`;
  for (let i = 0; i < box.standings.length; i++) {
    const s = box.standings[i];
    d += `${s.team}:${s.color}:${s.score},`;
  }
  const awards = [box.mvp, box.topFragger, box.topFlagRunner, box.bestStreak];
  for (let i = 0; i < awards.length; i++) {
    const a = awards[i];
    d += a ? `${a.playerId}:${a.playerName}:${a.teamColor}:${a.value}:${a.detail}|` : '-|';
  }
  return d;
}

/**
 * Renders the compact Post-Match Boxscore card into `#postmatch-boxscore` inside `#intermission-vote-overlay`.
 * Strictly XSS-safe (`textContent` only) and dirty-checked per container.
 */
export function renderPostMatchBoxscore(
  container: HTMLElement | null,
  boxscore: PostMatchBoxscore | null,
): boolean {
  if (!container || typeof document === 'undefined') return false;
  ensureScoreboardFallbackStyles();

  if (!boxscore) {
    const prev = postMatchBoxscoreCache.get(container);
    if (prev === '__empty__') return false;
    postMatchBoxscoreCache.set(container, '__empty__');
    clearElement(container);
    container.classList.add('hidden');
    return true;
  }

  const digest = buildBoxscoreDigest(boxscore);
  if (postMatchBoxscoreCache.get(container) === digest) {
    return false;
  }
  postMatchBoxscoreCache.set(container, digest);

  container.classList.remove('hidden');
  clearElement(container);

  const scoreRow = document.createElement('div');
  scoreRow.className = 'pm-scoreline-row';

  const pillsWrap = document.createElement('div');
  pillsWrap.className = 'pm-scoreline-pills';
  const winSet = new Set<TeamId>(boxscore.winningTeams);

  for (let i = 0; i < boxscore.standings.length; i++) {
    const st = boxscore.standings[i];
    const pill = document.createElement('span');
    pill.className = `pm-team-pill${!boxscore.isDraw && winSet.has(st.team) ? ' winner' : ''}`;
    pill.style.setProperty('--pm-team-color', st.colorCss);

    const swatch = document.createElement('span');
    swatch.className = 'sb-team-btn-swatch';
    swatch.style.setProperty('--sb-team-color', st.colorCss);
    pill.appendChild(swatch);

    const txt = document.createElement('span');
    txt.textContent = `${st.label} ${st.score}`;
    pill.appendChild(txt);
    pillsWrap.appendChild(pill);
  }
  scoreRow.appendChild(pillsWrap);

  const scorelineEl = document.createElement('div');
  scorelineEl.className = 'pm-scoreline-text';
  scorelineEl.textContent = boxscore.isDraw
    ? `DRAW · ${boxscore.scoreline}`
    : boxscore.scoreline;
  scoreRow.appendChild(scorelineEl);
  container.appendChild(scoreRow);

  const grid = document.createElement('div');
  grid.className = 'pm-awards-grid';

  const cards: Array<{ key: string; title: string; award: BoxscoreAward | null; extraClass?: string }> = [
    { key: 'mvp', title: 'MATCH MVP', award: boxscore.mvp, extraClass: 'pm-award-mvp' },
    { key: 'fragger', title: 'TOP FRAGGER', award: boxscore.topFragger },
    { key: 'runner', title: 'TOP FLAG RUNNER', award: boxscore.topFlagRunner },
    { key: 'streak', title: 'BEST STREAK', award: boxscore.bestStreak },
  ];

  for (let i = 0; i < cards.length; i++) {
    const item = cards[i];
    const card = document.createElement('div');
    card.className = `pm-award-card${item.extraClass ? ` ${item.extraClass}` : ''}`;
    card.dataset.award = item.key;

    const titleEl = document.createElement('div');
    titleEl.className = 'pm-award-title';
    titleEl.textContent = item.title;
    card.appendChild(titleEl);

    const playerEl = document.createElement('div');
    playerEl.className = 'pm-award-player';
    if (item.award) {
      const dot = document.createElement('span');
      dot.className = 'sb-team-btn-swatch';
      dot.style.setProperty('--sb-team-color', resolveScoreboardTeamCss(item.award.teamColor));
      playerEl.appendChild(dot);

      const nameSpan = document.createElement('span');
      nameSpan.textContent = item.award.playerName;
      playerEl.appendChild(nameSpan);
    } else {
      playerEl.textContent = '—';
    }
    card.appendChild(playerEl);

    const detailEl = document.createElement('div');
    detailEl.className = 'pm-award-detail';
    detailEl.textContent = item.award ? item.award.detail : 'No qualifying stat';
    card.appendChild(detailEl);

    grid.appendChild(card);
  }

  container.appendChild(grid);
  return true;
}

export function buildScoreboardDigest(
  input: ScoreboardInput,
  activeTeamCount: ActiveTeamCount,
  localChoice: TeamSwitchChoice | null,
): string {
  const teamIds = activeTeamCount === 4 ? ALL_TEAM_IDS : TWO_TEAM_IDS;
  let digest =
    `${input.mapName}|${input.mapTitle ?? ''}|${input.mode ?? ''}|${activeTeamCount}|` +
    `${input.localPlayerId ?? ''}|${input.followedPlayerId ?? ''}|${input.roomId ?? ''}|${String(localChoice ?? '')}|` +
    `${input.metaText ?? ''}|${input.backendLabel ?? ''}|${input.netModeLabel ?? ''}|`;

  for (let i = 0; i < teamIds.length; i++) {
    const t = teamIds[i];
    digest += `${t}:${resolveScoreboardTeamColor(input.teamColors, t)}:${finiteOrZero(input.scores[t])}:${input.aliveCounts?.[t] ?? ''},`;
  }
  digest += '#';

  for (let i = 0; i < input.players.length; i++) {
    const p = input.players[i];
    digest +=
      `${p.id}:${p.name}:${p.team}:${p.alive === false ? 0 : 1}:${p.isBot ? 1 : 0}:` +
      `${finiteOrZero(p.kills)}:${finiteOrZero(p.deaths)}:${finiteOrZero(p.captures)}:` +
      `${getPlayerReturns(p)}:${getPlayerCurrentStreak(p)}:${Math.round(finiteOrZero(p.pingMs))}:` +
      `${p.carryingFlagId ? 1 : 0}:${isPlayerSpectator(p) ? 1 : 0}|`;
  }
  return digest;
}

function inferLocalTeamChoice(input: ScoreboardInput): TeamSwitchChoice | null {
  if (input.localChoice !== undefined) return input.localChoice;
  if (!input.localPlayerId) return null;
  for (let i = 0; i < input.players.length; i++) {
    const p = input.players[i];
    if (p.id === input.localPlayerId) {
      if (isPlayerSpectator(p)) return 'spectate';
      return p.team === 0 ? 'spectate' : p.team;
    }
  }
  return null;
}

/**
 * Dynamic 2-Team & 4-Team DP2 Scoreboard Controller.
 *
 * - Strictly dirty-checked: ZERO DOM writes when hidden or unchanged.
 * - Strictly XSS-safe: constructs every player row via `document.createElement` + `textContent`.
 * - Coordinates `#scoreboard`, `#sb-t1..t4`, `#sb-spectators`, `#sb-team-switch-bar`,
 *   `#pause-team-switch-bar`, and `#postmatch-boxscore`.
 */
export class ScoreboardHudController {
  private refs: ScoreboardDomRefs = {
    scoreboard: null,
    title: null,
    meta: null,
    clock: null,
    room: null,
    columns: null,
    teamCols: {},
    teamHeads: {},
    teamRows: {},
    spectators: null,
    sbTeamSwitchBar: null,
    pauseTeamSwitchBar: null,
    postmatchBoxscore: null,
  };

  private onSelectTeam: ((choice: TeamSwitchChoice) => void) | null = null;
  private visible = false;
  private lastDigest = '';
  private lastTitle = '';
  private lastClock: string | null = null;
  private readonly teamBands = new WeakMap<HTMLElement, {
    alive: HTMLElement;
    kills: HTMLElement;
    label: HTMLElement;
    score: HTMLElement;
  }>();
  private lastInput: ScoreboardInput | null = null;
  private renderCount = 0;

  constructor(options: ScoreboardHudOptions = {}) {
    this.onSelectTeam = options.onSelectTeam ?? null;
    if (options.refs) {
      this.bind(options.refs);
    } else if (options.autoBind !== false) {
      this.bind();
    }
  }

  bind(customRefs?: Partial<ScoreboardDomRefs>): void {
    const doc = typeof document !== 'undefined' ? document : null;
    const scoreboard = customRefs?.scoreboard !== undefined
      ? customRefs.scoreboard
      : (doc?.getElementById('scoreboard') ?? null);

    const queryInBoard = <T extends HTMLElement>(selector: string): T | null =>
      scoreboard ? scoreboard.querySelector<T>(selector) : null;

    this.refs = {
      scoreboard,
      title:
        customRefs?.title !== undefined
          ? customRefs.title
          : (doc?.getElementById('sb-title') ?? null),
      meta:
        customRefs?.meta !== undefined
          ? customRefs.meta
          : (doc?.getElementById('sb-meta') ?? null),
      clock: customRefs?.clock ?? doc?.getElementById('sb-clock') ?? null,
      room: customRefs?.room ?? doc?.getElementById('sb-room') ?? null,
      columns:
        customRefs?.columns !== undefined
          ? customRefs.columns
          : queryInBoard<HTMLElement>('.sb-columns'),
      teamCols: {
        1: customRefs?.teamCols?.[1] ?? doc?.getElementById('sb-t1-col') ?? null,
        2: customRefs?.teamCols?.[2] ?? doc?.getElementById('sb-t2-col') ?? null,
        3: customRefs?.teamCols?.[3] ?? doc?.getElementById('sb-t3-col') ?? null,
        4: customRefs?.teamCols?.[4] ?? doc?.getElementById('sb-t4-col') ?? null,
      },
      teamHeads: {
        1: customRefs?.teamHeads?.[1] ?? doc?.getElementById('sb-t1-head') ?? null,
        2: customRefs?.teamHeads?.[2] ?? doc?.getElementById('sb-t2-head') ?? null,
        3: customRefs?.teamHeads?.[3] ?? doc?.getElementById('sb-t3-head') ?? null,
        4: customRefs?.teamHeads?.[4] ?? doc?.getElementById('sb-t4-head') ?? null,
      },
      teamRows: {
        1: customRefs?.teamRows?.[1] ?? doc?.getElementById('sb-t1-rows') ?? null,
        2: customRefs?.teamRows?.[2] ?? doc?.getElementById('sb-t2-rows') ?? null,
        3: customRefs?.teamRows?.[3] ?? doc?.getElementById('sb-t3-rows') ?? null,
        4: customRefs?.teamRows?.[4] ?? doc?.getElementById('sb-t4-rows') ?? null,
      },
      spectators:
        customRefs?.spectators !== undefined
          ? customRefs.spectators
          : (doc?.getElementById('sb-spectators') ?? null),
      sbTeamSwitchBar:
        customRefs?.sbTeamSwitchBar !== undefined
          ? customRefs.sbTeamSwitchBar
          : (doc?.getElementById('sb-team-switch-bar') ?? null),
      pauseTeamSwitchBar:
        customRefs?.pauseTeamSwitchBar !== undefined
          ? customRefs.pauseTeamSwitchBar
          : (doc?.getElementById('pause-team-switch-bar') ?? null),
      postmatchBoxscore:
        customRefs?.postmatchBoxscore !== undefined
          ? customRefs.postmatchBoxscore
          : (doc?.getElementById('postmatch-boxscore') ?? null),
    };

    this.visible = Boolean(scoreboard && !scoreboard.classList.contains('hidden'));
    this.resetDirty();
  }

  setOnSelectTeam(handler: ((choice: TeamSwitchChoice) => void) | null): void {
    this.onSelectTeam = handler;
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    if (this.refs.scoreboard) {
      this.refs.scoreboard.classList.toggle('hidden', !visible);
    }
    if (visible && this.lastInput) {
      this.update(this.lastInput);
    }
  }

  isVisible(): boolean {
    if (this.refs.scoreboard) {
      return !this.refs.scoreboard.classList.contains('hidden');
    }
    return this.visible;
  }

  getRenderCount(): number {
    return this.renderCount;
  }

  getLastDigest(): string {
    return this.lastDigest;
  }

  resetDirty(): void {
    this.lastDigest = '';
    this.lastTitle = '';
    this.lastClock = null;
  }

  /**
   * Updates the TAB scoreboard when visible AND state changed.
   * Returns `true` if DOM was updated, `false` when hidden or unchanged (0 DOM thrash!).
   */
  update(input: ScoreboardInput): boolean {
    this.lastInput = input;
    if (!this.isVisible()) return false;
    if (typeof document === 'undefined') return false;

    const activeTeamCount = resolveActiveTeamCount(input);
    const localChoice = inferLocalTeamChoice(input);
    // A clock tick must never invalidate a sorted roster or its focusable controls.
    const remaining = input.matchTimeRemainingMs;
    const clock = remaining === undefined ? '' : formatMatchClock(remaining);
    const clockChanged = clock !== this.lastClock && !!this.refs.clock;
    if (clockChanged && this.refs.clock) {
      this.lastClock = clock;
      this.refs.clock.classList.toggle('hidden', !clock);
      this.refs.clock.classList.toggle('urgent', !!remaining && remaining > 0 && remaining <= 30_000);
      this.refs.clock.textContent = clock;
    }
    const digest = buildScoreboardDigest(input, activeTeamCount, localChoice);
    if (digest === this.lastDigest) return clockChanged;

    ensureScoreboardFallbackStyles();
    this.lastDigest = digest;

    const roster = partitionScoreboardPlayers(input);

    const modeBadgeLabel = formatScoreboardModeLabel(input.mode);

    const titleKey = `${input.mapTitle ?? ''}|${input.mapName}|${modeBadgeLabel}`;
    if (this.refs.title && this.lastTitle !== titleKey) {
      this.lastTitle = titleKey;
      const title = this.refs.title;
      title.title = input.mapName;
      clearElement(title);
      const map = input.mapTitle || input.mapName;
      const author = /\s+-\s+by:\s*(.+)$/i.exec(map);
      span(title, 'sb-map', author ? map.slice(0, author.index) : map);
      if (author) span(title, 'sb-author', ` by ${author[1]}`);
      if (input.mapTitle && input.mapTitle !== input.mapName) {
        span(title, 'sb-map-id', ` (${input.mapName})`);
      }
      if (modeBadgeLabel) span(title, 'sb-mode-badge', modeBadgeLabel).dataset.modeBadge = modeBadgeLabel.toLowerCase();
    }

    updateText(this.refs.room, displayRoomName(input.roomId ?? ''));
    if (this.refs.meta) {
      const meta = this.refs.meta;
      const humans = `${roster.humanCount} human${roster.humanCount === 1 ? '' : 's'}`;
      const bots = `${roster.botCount} bot${roster.botCount === 1 ? '' : 's'}`;
      const population = [humans, bots, input.backendLabel].filter(Boolean).join(' · ');
      const status = [input.netModeLabel, modeBadgeLabel].filter(Boolean).join(' · ');
      if (input.metaText) {
        updateText(meta, input.metaText);
      } else if (meta.textContent !== status + population) {
        clearElement(meta);
        span(meta, 'sb-status', status);
        span(meta, 'sb-population', population);
      }
    }

    const isFourTeam = activeTeamCount === 4;
    if (this.refs.scoreboard) {
      this.refs.scoreboard.classList.toggle('scoreboard-four-team', isFourTeam);
    }
    if (this.refs.columns) {
      this.refs.columns.classList.toggle('sb-four-team', isFourTeam);
    }

    const col3 = this.refs.teamCols[3];
    const col4 = this.refs.teamCols[4];
    if (col3) col3.classList.toggle('hidden', !isFourTeam);
    if (col4) col4.classList.toggle('hidden', !isFourTeam);

    const activeTeams = isFourTeam ? ALL_TEAM_IDS : TWO_TEAM_IDS;
    const teamCounts: Partial<Record<TeamId, number>> = {};

    for (let i = 0; i < activeTeams.length; i++) {
      const team = activeTeams[i];
      const members = roster.teams[team];
      teamCounts[team] = members.length;

      const color = resolveScoreboardTeamColor(input.teamColors, team);
      const colorCss = resolveScoreboardTeamCss(color);
      const score = finiteOrZero(input.scores[team]);
      let aliveCount = 0;
      let teamKills = 0;
      for (let j = 0; j < members.length; j++) {
        teamKills += finiteOrZero(members[j].kills);
        if (members[j].alive !== false) aliveCount++;
      }
      if (typeof input.aliveCounts?.[team] === 'number') {
        aliveCount = input.aliveCounts[team]!;
      }

      const head = this.refs.teamHeads[team];
      if (head) {
        let band = this.teamBands.get(head);
        if (!band || head.dataset.hudTeam !== color) {
          head.dataset.hudTeam = color;
          this.refs.teamCols[team]?.style.setProperty('--team', colorCss);
          clearElement(head);
          span(head, 'sb-side', color.toUpperCase());
          const alive = span(head, 'sb-alive');
          const total = span(head, 'sb-kills');
          const kills = span(total, 'sb-kills-count');
          const label = span(total, 'sb-kills-label');
          const points = span(head, 'sb-points');
          span(points, 'hud-sr-only', 'SCORE ');
          band = { alive, kills, label, score: span(points, 'sb-score') };
          this.teamBands.set(head, band);
        }
        updateText(band.alive, `${aliveCount}/${members.length} alive`);
        updateText(band.kills, String(teamKills));
        updateText(band.label, teamKills === 1 ? 'Kill' : 'Kills');
        updateText(band.score, String(score));
      }

      const rowsEl = this.refs.teamRows[team];
      if (rowsEl) {
        this.renderTeamRows(rowsEl, members, input.localPlayerId ?? null, input.followedPlayerId ?? null);
      }
    }

    // Clear inactive 3/4 rows when switching from 4-team back to 2-team
    if (!isFourTeam) {
      if (this.refs.teamRows[3]) clearElement(this.refs.teamRows[3]);
      if (this.refs.teamRows[4]) clearElement(this.refs.teamRows[4]);
    }

    this.renderSpectatorsStrip(roster.spectators, input.localPlayerId ?? null);

    if (this.refs.sbTeamSwitchBar && this.onSelectTeam) {
      renderTeamSwitchBar(this.refs.sbTeamSwitchBar, {
        activeTeamCount,
        teamColors: input.teamColors,
        currentChoice: localChoice,
        teamCounts,
        spectatorCount: roster.spectators.length,
        onSelectTeam: this.onSelectTeam,
      });
    }

    this.renderCount++;
    return true;
  }

  /**
   * Syncs `#pause-team-switch-bar` cleanly (callable even while `#scoreboard` is hidden!).
   */
  updatePauseTeamSwitchBar(input: ScoreboardInput): boolean {
    if (!this.refs.pauseTeamSwitchBar || !this.onSelectTeam) return false;
    const activeTeamCount = resolveActiveTeamCount(input);
    const roster = partitionScoreboardPlayers(input);
    const localChoice = inferLocalTeamChoice(input);
    const teamCounts: Partial<Record<TeamId, number>> = {
      1: roster.teams[1].length,
      2: roster.teams[2].length,
    };
    if (activeTeamCount === 4) {
      teamCounts[3] = roster.teams[3].length;
      teamCounts[4] = roster.teams[4].length;
    }
    return renderTeamSwitchBar(this.refs.pauseTeamSwitchBar, {
      activeTeamCount,
      teamColors: input.teamColors,
      currentChoice: localChoice,
      teamCounts,
      spectatorCount: roster.spectators.length,
      onSelectTeam: this.onSelectTeam,
    });
  }

  /**
   * Computes and renders the compact Post-Match Boxscore into `#postmatch-boxscore`.
   */
  updatePostMatchBoxscore(input: ScoreboardInput | null): PostMatchBoxscore | null {
    if (!input) {
      renderPostMatchBoxscore(this.refs.postmatchBoxscore, null);
      return null;
    }
    const boxscore = computeMatchBoxscore(input);
    renderPostMatchBoxscore(this.refs.postmatchBoxscore, boxscore);
    return boxscore;
  }

  dispose(): void {
    this.lastDigest = '';
    this.lastInput = null;
    this.onSelectTeam = null;
  }

  private renderTeamRows(
    rowsEl: HTMLElement,
    members: readonly ScoreboardPlayerRow[],
    localPlayerId: string | null,
    followedPlayerId: string | null,
  ): void {
    // Keep row and cell nodes in rank order. A changing ping only edits the ping cell.
    if (!rowsEl.firstChild) {
      const header = document.createElement('div');
      header.className = 'sb-row sb-col-head';
      const headers = ['Player', 'K', 'D', 'Cap', 'Ret', 'Strk', 'Ping'];
      const descriptions = ['Player', 'Kills', 'Deaths', 'Captures', 'Returns', 'Streak', 'Ping in milliseconds'];
      headers.forEach((label, i) => {
        span(header, i === 0 ? 'sb-col-player' : i === 6 ? 'sb-col-ping' : 'sb-col-num', label).title = descriptions[i];
      });
      rowsEl.appendChild(header);
    }
    const rows = rowsEl.children;
    if (members.length === 0) {
      if (rows[1]?.className !== 'sb-row-empty') {
        while (rows.length > 1) rowsEl.removeChild(rows[1]);
        span(rowsEl, 'sb-row-empty', 'No players on team');
      }
      return;
    }
    if (rows[1]?.className === 'sb-row-empty') rowsEl.removeChild(rows[1]);
    while (rows.length > members.length + 1) rowsEl.removeChild(rows[rows.length - 1]);

    for (let i = 0; i < members.length; i++) {
      const p = members[i];
      let row = rows[i + 1] as HTMLElement | undefined;
      if (!row) {
        row = document.createElement('div');
        span(row, 'sb-col-player');
        span(row, 'sb-col-num');
        span(row, 'sb-col-num');
        span(row, 'sb-col-num sb-col-cap');
        span(row, 'sb-col-num sb-col-ret');
        span(row, 'sb-col-num sb-col-strk');
        span(row, 'sb-col-ping');
        rowsEl.appendChild(row);
      }

      const isMe = p.id === localPlayerId;
      const watched = p.id === followedPlayerId;
      const alive = p.alive !== false;
      const flag = !!p.carryingFlagId;
      const classes = `sb-row sb-player-row${isMe ? ' me' : ''}${watched ? ' is-followed' : ''}${alive ? '' : ' is-out'}${flag ? ' has-flag' : ''}${p.isBot ? ' is-bot' : ''}`;
      const cells = row.children as HTMLCollectionOf<HTMLElement>;
      if (row.dataset.playerId !== p.id || row.className !== classes || row.title !== p.name) {
        row.className = classes;
        row.dataset.playerId = p.id;
        row.title = p.name;
        const player = cells[0];
        clearElement(player);
        span(player, `sb-status-dot ${alive ? 'alive' : 'out'}`).title = alive ? 'Alive' : 'Out';
        span(player, 'sb-player-name', displayPlayerName(p.name, p.isBot));
        if (!alive) span(player, 'sb-out-label', 'Out');
        if (flag) span(player, 'sb-flag-badge', '⚑').title = 'Carrying flag';
        if (watched) span(player, 'sb-watching', 'Watching').title = 'Watching';
        if (isMe) span(player, 'sb-you', 'You');
      }
      const streak = getPlayerCurrentStreak(p);
      updateText(cells[1], String(finiteOrZero(p.kills)));
      updateText(cells[2], String(finiteOrZero(p.deaths)));
      updateText(cells[3], String(finiteOrZero(p.captures)));
      updateText(cells[4], String(getPlayerReturns(p)));
      updateText(cells[5], String(streak));
      cells[5].classList.toggle('hot-streak', streak >= 3);
      updateText(cells[6], p.isBot ? 'BOT' : `${Math.max(0, Math.round(finiteOrZero(p.pingMs)))}ms`);
    }
  }

  private renderSpectatorsStrip(
    spectators: readonly ScoreboardPlayerRow[],
    localPlayerId: string | null,
  ): void {
    const el = this.refs.spectators;
    if (!el) return;

    el.classList.toggle('hidden', spectators.length === 0);
    const count = spectators.length;
    const cells = el.children as HTMLCollectionOf<HTMLElement>;
    while (cells.length > count + 1) el.removeChild(cells[cells.length - 1]);
    if (!count) return;
    updateText(cells[0] ?? span(el, 'sb-spec-label'), `Spectators (${count})`);
    for (let i = 0; i < count; i++) {
      const sp = spectators[i];
      const chip = cells[i + 1] ?? span(el, 'sb-spec-chip');
      chip.classList.toggle('me', sp.id === localPlayerId);
      const ping = sp.isBot ? 'BOT' : `${Math.max(0, Math.round(finiteOrZero(sp.pingMs)))} ms`;
      updateText(chip, `${displayPlayerName(sp.name, sp.isBot)} · ${ping}`);
    }
  }
}
