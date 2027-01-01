import crypto from 'node:crypto';
import type { BspMapData } from '@dp3/bsp';
import { BotDirector } from '@dp3/bots';
import {
  BOT_SKILL_PRESETS,
  BotSkillPreset,
  BreakableShatterEvent,
  ChatMessageEvent,
  DEFAULT_BOT_SKILL,
  DropItemKind,
  GameMode,
  GrenadeEvent,
  MatchWorld,
  OP_TEAM_VOICE,
  PUBLIC_ROOM_TIME_LIMIT_SEC,
  PUBLIC_SCORE_LIMITS,
  PlayerInputPacket,
  RoomSettings,
  RoomSummary,
  SCRIM_TIME_LIMIT_SEC,
  SIM_TICK_RATE,
  ScrimConfigUpdate,
  ScrimState,
  ServerMessage,
  ShotEvent,
  SpectateMode,
  SplatEvent,
  TeamColorsMap,
  TeamId,
  TeamScoresMap,
  LEGACY_RESPAWN_MAX_MS,
  VOICE_BYTES,
  VOICE_FRAME_MS,
  WorldSnapshot,
  buildPublicRoomSettings,
  buildScrimRoomSettings,
  encodeBinarySnapshot,
  getEffectiveBotSkill,
  getEffectiveScoreLimit,
  getPublicScoreLimit,
  isBotSkillPreset,
  isGameMode,
  isLagCompMode,
  isPhysicsPresetId,
  isRulesetId,
  isSpectateMode,
  isTeamId,
  normalizeScrimSlug,
} from '@dp3/sim';
import { MapRepository } from './mapRepo.js';
import { MatchRejoins } from './matchRejoins.js';
import type { CareerStore } from './careerStore.js';
import {
  DEFAULT_HISTORY_LIMIT,
  MatchAnalyticsCollector,
  MatchAnalyticsHistory,
  computeArenaLeaderboard,
  computeServerStatsSummary,
  formatDiscordMatchRecap,
  type ArenaLeaderboardResponse,
  type MatchSummaryRecord,
  type RecentMatchRecord,
  type ServerStatsSummaryResponse,
} from './matchAnalytics.js';
import {
  MAX_PERSISTED_MATCHES,
  MatchHistoryStore,
  isPublicMatch,
  type MatchHistoryStoreOptions,
} from './matchStore.js';

const CHAT_MAX_LEN = 140;
const CHAT_RAW_BOUND = 512;
const CHAT_RATE_LIMIT_MAX = 5;
const CHAT_RATE_LIMIT_WINDOW_MS = 4000;
const SAFE_MAP_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CALLVOTE_PRESET_ALIASES = new Set(['q2', 'pure', 'golden', 'classic', 'museum', 'b48']);
const DEFAULT_PUBLIC_BASE_URL = 'https://play.eR33t.com';
export const SCRIM_IDLE_REAP_MS = 120_000;
export {
  BOT_SKILL_PRESETS,
  DEFAULT_BOT_SKILL,
  PUBLIC_ROOM_TIME_LIMIT_SEC,
  PUBLIC_SCORE_LIMITS,
  SCRIM_TIME_LIMIT_SEC,
  getEffectiveBotSkill,
  isBotSkillPreset,
  type BotSkillPreset,
};

export interface LiveStatusRoom {
  id: string;
  name: string;
  mapName: string;
  mapTitle: string;
  mode: GameMode;
  humans: number;
  bots: number;
  maxPlayers: number;
  activeTeamCount: 2 | 4;
  scores: TeamScoresMap;
  teamColors: TeamColorsMap;
  roundState: 'active' | 'intermission';
  roundNumber: number;
  botSkill: BotSkillPreset;
  joinUrl: string;
  fullJoinUrl: string;
  humanNames: string[];
}

export interface LiveStatusResponse {
  ok: true;
  service: 'dp3-web';
  brand: 'DP3: Repainted';
  serverTimeMs: number;
  uptimeSec: number;
  tickRate: number;
  totals: {
    rooms: number;
    activeRooms: number;
    scrimRooms: number;
    humans: number;
    bots: number;
    players: number;
  };
  quickJoinUrl: string;
  rooms: LiveStatusRoom[];
}

export function resolveEnvBotSkill(
  env: Readonly<Record<string, string | undefined>> = process.env,
): BotSkillPreset | undefined {
  const candidates = [env.SV_BOT_SKILL, env.DP3_BOT_SKILL];
  for (let i = 0; i < candidates.length; i++) {
    const raw = candidates[i];
    if (typeof raw !== 'string') continue;
    const normalized = raw.trim().toLowerCase();
    if (isBotSkillPreset(normalized)) return normalized;
  }
  return undefined;
}

function resolvePublicBaseUrl(
  override?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const raw =
    typeof override === 'string' && override.trim().length > 0
      ? override.trim()
      : typeof env.DP3_PUBLIC_URL === 'string'
        ? env.DP3_PUBLIC_URL.trim()
        : '';
  if (raw.length > 0 && /^https?:\/\//i.test(raw)) {
    return raw.replace(/\/+$/, '');
  }
  return DEFAULT_PUBLIC_BASE_URL;
}

export interface GameRoomScrimOptions {
  slug: string;
  botsEnabled?: boolean;
  teamsLocked?: boolean;
  readyRequired?: boolean;
  halftimeAtScore?: number;
  hostPlayerId?: string | null;
}

export interface ClientConnection {
  id: string;
  binary?: boolean;
  longRespawns?: boolean;
  voiceListening?: boolean;
  nextVoiceAtMs?: number;
  lastSentMetaVersion?: number;
  send(msg: ServerMessage): void;
  sendRawJson?(jsonStr: string): void;
  sendBinary?(bytes: Uint8Array): void;
}

export class GameRoom {
  readonly id: string;
  readonly name: string;
  readonly maxPlayers: number;
  readonly isScrim: boolean;
  readonly scrimSlug: string | null;
  emptySinceMs: number | null;
  world: MatchWorld;
  bots: BotDirector;
  analytics!: MatchAnalyticsCollector;
  readonly clients = new Map<string, ClientConnection>();
  private readonly rejoins = new MatchRejoins();
  private readonly createdAtMs = Date.now();
  private lastTickTimeMs = Date.now();
  private accumulatorMs = 0;
  private nextChatId = 1;
  private readonly chatTimestamps = new Map<string, number[]>();
  private analyticsFinalizedForMatch = false;
  private prevMatchOver = false;
  private switchingMap = false;

  constructor(
    id: string,
    name: string,
    private readonly maps: MapRepository,
    mapName: string,
    mode: GameMode,
    maxPlayers = 8,
    scrimOpts?: GameRoomScrimOptions,
    private readonly onMatchComplete?: (summary: MatchSummaryRecord, owners: ReadonlyMap<string, string>) => void,
    initialSettings?: Partial<RoomSettings>,
  ) {
    this.id = id;
    this.name = name;
    this.maxPlayers = maxPlayers;
    this.isScrim = Boolean(scrimOpts);
    this.scrimSlug = scrimOpts ? scrimOpts.slug : null;
    this.emptySinceMs = this.isScrim ? Date.now() : null;
    const requestedMap =
      typeof mapName === 'string' && SAFE_MAP_NAME_RE.test(mapName.trim())
        ? mapName.trim()
        : maps.getDefaultMapName();
    let map: BspMapData;
    try {
      map = maps.getMap(requestedMap);
    } catch {
      map = maps.getMap('builtin_speedball');
    }
    const safeMode: GameMode = isGameMode(mode) ? mode : 'ctf';
    const resolvedSettings = scrimOpts
      ? buildScrimRoomSettings(safeMode, initialSettings)
      : buildPublicRoomSettings(safeMode, initialSettings);
    this.world = new MatchWorld(id, name, map, safeMode, resolvedSettings);
    this.world.setMapPool(maps.listCatalog());
    if (scrimOpts) {
      this.world.enableScrim(scrimOpts.slug, {
        botsEnabled: scrimOpts.botsEnabled ?? false,
        teamsLocked: scrimOpts.teamsLocked,
        readyRequired: scrimOpts.readyRequired,
        halftimeAtScore: scrimOpts.halftimeAtScore,
        hostPlayerId: scrimOpts.hostPlayerId,
      });
    }
    this.bots = new BotDirector(this.world);
    this.rebalanceBots();
    this.resetAnalytics(Date.now());
  }

  private resetAnalytics(startedAtMs = Date.now()): void {
    this.rejoins.newMatch();
    const safeStartedAtMs =
      typeof startedAtMs === 'number' && Number.isFinite(startedAtMs) ? startedAtMs : Date.now();
    this.analytics = new MatchAnalyticsCollector({
      roomId: this.id,
      scrimSlug: this.world.scrim?.slug ?? this.scrimSlug ?? undefined,
      mapName: this.world.map.name,
      mapTitle: this.world.map.title,
      mode: this.world.mode,
      activeTeamCount: this.world.activeTeamCount,
      teamColors: this.world.teamColors,
      mapBounds: this.world.map.bounds,
      startedAtMs: safeStartedAtMs,
      worldStartMs: this.world.serverTimeMs,
      scoreLimit: getEffectiveScoreLimit(this.world.mode, this.world.settings),
    });
    this.analyticsFinalizedForMatch = false;
    this.prevMatchOver = this.world.matchOver;
    for (const p of this.world.players.values()) {
      if (!p.isSpectator && !p.manualSpectate) {
        try {
          this.analytics.registerPlayer({ id: p.id, name: p.name, team: p.team, isBot: p.isBot });
        } catch (err) {
          console.error('[DP3][AnalyticsRegisterError]', this.id, err);
        }
      }
    }
  }

  private finalizeCurrentMatch(
    endedAtMs: number,
    pendingSplats: SplatEvent[] = [],
    pendingGrenadeEvents: GrenadeEvent[] = [],
    pendingShotEvents: ShotEvent[] = [],
    pendingShatterEvents: BreakableShatterEvent[] = [],
  ): MatchSummaryRecord | null {
    if (this.analyticsFinalizedForMatch) return null;
    this.analyticsFinalizedForMatch = true;
    const safeEndedAtMs =
      typeof endedAtMs === 'number' && Number.isFinite(endedAtMs) ? endedAtMs : Date.now();
    try {
      const finalSnap = this.world.buildSnapshot(
        [],
        pendingSplats,
        pendingGrenadeEvents,
        pendingShotEvents,
        pendingShatterEvents,
      );
      this.analytics.ingestSnapshotDelta(finalSnap);
      const summary = this.analytics.finalize({
        endedAtMs: safeEndedAtMs,
        scores: this.world.scores,
        roundsPlayed: this.world.roundNumber,
      });
      if (this.onMatchComplete) {
        try {
          this.onMatchComplete(summary, this.rejoins.matchOwners);
        } catch (cbErr) {
          console.error(
            '[DP3][MatchCompleteCallbackError]',
            JSON.stringify({
              roomId: this.id,
              matchId: summary.matchId,
              error: cbErr instanceof Error ? cbErr.message : String(cbErr),
            }),
          );
        }
      }
      return summary;
    } catch (err) {
      console.error(
        '[DP3][MatchFinalizeError]',
        JSON.stringify({
          roomId: this.id,
          mapName: this.world.map.name,
          mode: this.world.mode,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      return null;
    }
  }

  private checkMatchLifecycleTransition(
    nowMs: number,
    pendingSplats: SplatEvent[] = [],
    pendingGrenadeEvents: GrenadeEvent[] = [],
    pendingShotEvents: ShotEvent[] = [],
    pendingShatterEvents: BreakableShatterEvent[] = [],
  ): void {
    if (this.switchingMap) return;
    const safeNowMs = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
    const isOver = this.world.matchOver;
    if (this.prevMatchOver && !isOver) {
      this.resetAnalytics(safeNowMs);
    } else if (!this.prevMatchOver && isOver && !this.analyticsFinalizedForMatch) {
      this.finalizeCurrentMatch(
        safeNowMs,
        pendingSplats,
        pendingGrenadeEvents,
        pendingShotEvents,
        pendingShatterEvents,
      );
    }
    this.prevMatchOver = isOver;
  }

  getScrimState(): ScrimState | undefined {
    if (!this.world.scrim) return undefined;
    return {
      ...this.world.scrim,
      readyPlayerIds: [...this.world.scrim.readyPlayerIds],
    };
  }

  setScrimReady(
    playerId: string,
    ready: boolean,
  ): { ok: boolean; started?: boolean; error?: string } {
    if (this.switchingMap) return { ok: false, error: 'Room is rotating maps.' };
    const res = this.world.setScrimReady(playerId, ready);
    if (res.ok && res.started) {
      this.resetAnalytics(Date.now());
    }
    return res;
  }

  updateScrimConfig(
    playerId: string,
    cfg: ScrimConfigUpdate,
  ): { ok: boolean; error?: string; botsEnabledChanged?: boolean } {
    if (this.switchingMap) return { ok: false, error: 'Room is rotating maps.' };
    const nowMs = Date.now();
    if (this.world.matchOver && !this.analyticsFinalizedForMatch) {
      this.finalizeCurrentMatch(nowMs);
    }
    const res = this.world.updateScrimConfig(playerId, cfg);
    if (!res.ok) return res;
    if (res.botsEnabledChanged) {
      this.rebalanceBots();
    }
    if (cfg.startNow || cfg.resetWarmup) {
      this.resetAnalytics(nowMs);
    } else {
      this.checkMatchLifecycleTransition(nowMs);
    }
    this.world.metaVersion++;
    return res;
  }

  get humanCount(): number {
    return this.clients.size;
  }

  get isFullForHumans(): boolean {
    return this.clients.size >= this.maxPlayers;
  }

  getSummary(): RoomSummary {
    return {
      ...this.world.getSummary(this.maxPlayers),
      botSkill: this.getEffectiveBotSkill(),
    };
  }

  getEffectiveBotSkill(): BotSkillPreset {
    return getEffectiveBotSkill(this.world.settings);
  }

  setBotSkill(skill: BotSkillPreset): RoomSettings {
    return this.updateSettings({ botSkill: skill });
  }

  private getActiveTeamStats(): {
    activeTotal: number;
    activeHumans: number;
    teamCounts: [number, number, number, number, number];
    botCounts: [number, number, number, number, number];
  } {
    const teamCounts: [number, number, number, number, number] = [0, 0, 0, 0, 0];
    const botCounts: [number, number, number, number, number] = [0, 0, 0, 0, 0];
    let activeTotal = 0;
    let activeHumans = 0;
    for (const p of this.world.players.values()) {
      if (p.isSpectator || p.manualSpectate) continue;
      activeTotal++;
      teamCounts[p.team]++;
      if (p.isBot) botCounts[p.team]++;
      else activeHumans++;
    }
    return { activeTotal, activeHumans, teamCounts, botCounts };
  }

  getTeamHumanCap(): number {
    if (this.world.mode === 'duel') {
      return Math.max(1, Math.floor(Math.min(4, this.maxPlayers) / 2));
    }
    return Math.max(1, Math.floor(this.maxPlayers / this.world.activeTeamCount));
  }

  private chooseHumanJoinTeam(): TeamId {
    const numTeams = this.world.activeTeamCount;
    const teamCap = this.getTeamHumanCap();
    const stats = this.getActiveTeamStats();
    let best: TeamId | null = null;
    let bestHumans = Infinity;
    let bestTotal = Infinity;
    for (let t = 1 as TeamId; t <= numTeams; t = (t + 1) as TeamId) {
      const humansOnTeam = stats.teamCounts[t] - stats.botCounts[t];
      if (humansOnTeam >= teamCap) continue;
      if (
        best === null ||
        humansOnTeam < bestHumans ||
        (humansOnTeam === bestHumans && stats.teamCounts[t] < bestTotal)
      ) {
        best = t;
        bestHumans = humansOnTeam;
        bestTotal = stats.teamCounts[t];
      }
    }
    return best ?? this.world.chooseBalancedTeam();
  }

  /**
   * Always keeps the room alive at target roster size across all 8 modes
   * (e.g. 4v4 = 8 on 2-team, 2v2v2v2 = 8 on 4-team maps, or 1v1/2v2 in duel):
   * - As humans join, bots retire cleanly one-for-one until pure humans.
   * - As humans leave or move to voluntary spectator (incl. Auto-Director), bots smoothly backfill!
   * - After team switches (including friends stacking on a bot-padded team), bots rebalance
   *   evenly across all active teams (1..activeTeamCount)!
   * - Respects scrim `botsEnabled: false` by retiring all bots cleanly.
   */
  rebalanceBots(): void {
    if (this.world.scrim?.isScrim && !this.world.scrim.botsEnabled) {
      while (this.world.retireOneBot()) {
        // Retire all bots cleanly when scrim has bots disabled
      }
      return;
    }

    const numTeams = this.world.activeTeamCount;
    const initial = this.getActiveTeamStats();
    let maxTeamHumans = 0;
    for (let t = 1 as TeamId; t <= numTeams; t = (t + 1) as TeamId) {
      const teamHumans = initial.teamCounts[t] - initial.botCounts[t];
      if (teamHumans > maxTeamHumans) maxTeamHumans = teamHumans;
    }
    const targetTotal =
      this.world.mode === 'duel'
        ? Math.max(
            2,
            Math.min(
              Math.min(4, this.maxPlayers),
              Math.max(
                maxTeamHumans * 2,
                initial.activeHumans <= 1
                  ? 2
                  : initial.activeHumans % 2 === 0
                    ? initial.activeHumans
                    : initial.activeHumans + 1,
              ),
            ),
          )
        : this.maxPlayers;

    // 1. Trim excess active bots from heaviest active team
    let stats = initial;
    while (stats.activeTotal > targetTotal) {
      let heaviest: TeamId | undefined;
      let maxCount = -1;
      for (let t = 1 as TeamId; t <= numTeams; t = (t + 1) as TeamId) {
        if (stats.botCounts[t] > 0 && stats.teamCounts[t] > maxCount) {
          maxCount = stats.teamCounts[t];
          heaviest = t;
        }
      }
      if (!heaviest || !this.world.retireOneBot(heaviest)) break;
      stats = this.getActiveTeamStats();
    }

    // 2. Backfill bots onto lightest active teams across 1..activeTeamCount
    while (stats.activeTotal < targetTotal) {
      let lightest: TeamId = 1;
      let minCount = Infinity;
      for (let t = 1 as TeamId; t <= numTeams; t = (t + 1) as TeamId) {
        if (stats.teamCounts[t] < minCount) {
          minCount = stats.teamCounts[t];
          lightest = t;
        }
      }
      const botId = `bot_${this.id}_${Math.random().toString(36).slice(2, 8)}`;
      this.world.addPlayer(botId, this.bots.nextBotCallsign(), true, lightest);
      stats = this.getActiveTeamStats();
    }

    // 3. Rebalance bots between active teams if team counts skew by >= 2 after a team switch
    for (let guard = 0; guard < this.maxPlayers; guard++) {
      let heaviestWithBot: TeamId | undefined;
      let maxCount = -1;
      let lightest: TeamId = 1;
      let minCount = Infinity;
      for (let t = 1 as TeamId; t <= numTeams; t = (t + 1) as TeamId) {
        if (stats.teamCounts[t] < minCount) {
          minCount = stats.teamCounts[t];
          lightest = t;
        }
        if (stats.botCounts[t] > 0 && stats.teamCounts[t] > maxCount) {
          maxCount = stats.teamCounts[t];
          heaviestWithBot = t;
        }
      }
      if (!heaviestWithBot || maxCount - minCount < 2) break;
      if (!this.world.retireOneBot(heaviestWithBot)) break;
      const botId = `bot_${this.id}_${Math.random().toString(36).slice(2, 8)}`;
      this.world.addPlayer(botId, this.bots.nextBotCallsign(), true, lightest);
      stats = this.getActiveTeamStats();
    }
  }

  /** Resume only after disconnect. Preserve score, never inventory, a live streak or voice state. */
  joinHuman(conn: ClientConnection, name: string, spectate: boolean, account?: string, ticket?: string) {
    const grant = this.rejoins.join(name, conn.id, account, ticket);
    if (!grant) return null;
    conn.id = grant.id;
    this.addHuman(conn, name, spectate, grant.saved?.team);
    const player = this.world.players.get(conn.id);
    if (player && grant.saved) Object.assign(player, grant.saved.totals);
    return { ticket: grant.next };
  }

  addHuman(conn: ClientConnection, name: string, spectate = false, priorTeam?: TeamId): void {
    let team = this.chooseHumanJoinTeam();
    if (priorTeam && priorTeam <= this.world.activeTeamCount && !this.world.scrim?.teamsLocked) {
      const { teamCounts, botCounts } = this.getActiveTeamStats();
      if (teamCounts[priorTeam] - botCounts[priorTeam] < this.getTeamHumanCap()) team = priorTeam;
    }
    if (!spectate) {
      this.world.retireOneBot(team);
    }
    conn.lastSentMetaVersion = 0;
    conn.voiceListening = false;
    this.clients.set(conn.id, conn);
    this.emptySinceMs = null;
    this.world.addPlayer(conn.id, name, false, team);
    if (spectate) {
      this.world.joinTeam(conn.id, 0);
      this.world.setSpectateMode(conn.id, 'auto');
    } else {
      try {
        this.analytics.registerPlayer({ id: conn.id, name, team, isBot: false });
      } catch (err) {
        console.error('[DP3][AnalyticsRegisterError]', this.id, err);
      }
    }
    this.rebalanceBots();
  }

  removeHuman(playerId: string, nowMs = Date.now()): void {
    const safeNowMs = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
    const hadClient = this.clients.delete(playerId);
    if (hadClient) {
      this.rejoins.leave(playerId, this.world.players.get(playerId), safeNowMs);
      this.analytics.endLife(playerId);
    }
    this.chatTimestamps.delete(playerId);
    try {
      this.world.removePlayer(playerId);
    } catch (err) {
      console.error('[DP3][RemoveHumanError]', this.id, playerId, err);
    }
    if (this.clients.size === 0 && (hadClient || this.emptySinceMs === null)) {
      this.emptySinceMs = safeNowMs;
    }
    if (!this.switchingMap && this.world.matchOver && !this.analyticsFinalizedForMatch) {
      this.finalizeCurrentMatch(safeNowMs);
    }
    if (!this.switchingMap) {
      this.rebalanceBots();
    }
  }

  handleInput(playerId: string, input: PlayerInputPacket): void {
    if (this.switchingMap) return;
    this.world.applyHumanInput(playerId, input);
  }

  /** Voice is transient. Recheck both ends against live server state on every frame. */
  relayVoice(sender: ClientConnection, bytes: Uint8Array, nowMs: number): void {
    if (this.switchingMap || this.world.matchOver || !sender.voiceListening ||
        this.clients.get(sender.id) !== sender || bytes.length !== VOICE_BYTES ||
        bytes[0] !== OP_TEAM_VOICE) return;
    const p = this.world.players.get(sender.id);
    const slot = this.world.playerIdToSlot.get(sender.id);
    if (!p || slot === undefined || p.isBot || p.isSpectator || p.manualSpectate ||
        p.spectateMode !== 'none' || bytes[1] !== p.team) return;

    // Allow 100 ms of jitter, then at most one frame per 20 ms. Keep the
    // budget on the connection so toggling listen or rejoining can't reset it.
    const next = Math.max(sender.nextVoiceAtMs ?? nowMs, nowMs);
    if (next >= nowMs + 100) return;
    sender.nextVoiceAtMs = next + VOICE_FRAME_MS;
    bytes[2] = slot & 255;
    bytes[3] = slot >> 8;
    for (const client of this.clients.values()) {
      if (client === sender || !client.voiceListening) continue;
      const peer = this.world.players.get(client.id);
      if (!peer || peer.isBot || peer.isSpectator || peer.manualSpectate ||
          peer.spectateMode !== 'none' || peer.team !== p.team) continue;
      client.sendBinary?.(bytes);
    }
  }

  /**
   * Sanitizes, rate-limits (5 msgs / 4000ms rolling window), and routes in-game text chat.
   * - `scope === 'team'` routes STRICTLY to same-team clients (or other spectators if sender is spectating).
   * - `scope === 'all'` broadcasts to all clients in the room.
   */
  handleChat(
    playerId: string,
    scope: 'all' | 'team',
    rawText: string,
    nowMs?: number,
  ): ChatMessageEvent | null {
    const sender = this.world.players.get(playerId);
    if (!sender || typeof rawText !== 'string') return null;

    const bounded = rawText.length > CHAT_RAW_BOUND ? rawText.slice(0, CHAT_RAW_BOUND) : rawText;
    const sanitized = bounded
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/[\x00-\x1f\x7f]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, CHAT_MAX_LEN);
    if (sanitized.length === 0) return null;

    const now = nowMs ?? Math.max(Date.now() - this.createdAtMs, this.world.serverTimeMs);
    let recent = this.chatTimestamps.get(playerId);
    if (!recent) {
      recent = [];
      this.chatTimestamps.set(playerId, recent);
    }
    // Prune timestamps outside the rolling 4000ms window
    let keepFrom = 0;
    while (keepFrom < recent.length && now - recent[keepFrom] >= CHAT_RATE_LIMIT_WINDOW_MS) {
      keepFrom++;
    }
    if (keepFrom > 0) {
      recent.splice(0, keepFrom);
    }

    if (recent.length >= CHAT_RATE_LIMIT_MAX) {
      const senderConn = this.clients.get(playerId);
      if (senderConn) {
        senderConn.send({
          type: 'chat',
          event: {
            id: this.nextChatId++,
            senderId: 'system',
            senderName: 'System',
            team: 0,
            teamColor: 'neutral',
            scope: 'system',
            text: 'Chat rate-limited. Slow down.',
            timeMs: this.world.serverTimeMs,
          },
        });
      }
      return null;
    }
    recent.push(now);

    const senderIsSpec = Boolean(sender.isSpectator || sender.manualSpectate);
    const safeScope: 'all' | 'team' = scope === 'team' ? 'team' : 'all';
    const event: ChatMessageEvent = {
      id: this.nextChatId++,
      senderId: sender.id,
      senderName: sender.name,
      team: senderIsSpec ? 0 : sender.team,
      teamColor: senderIsSpec ? 'neutral' : this.world.getTeamColorFor(sender.team),
      scope: safeScope,
      text: sanitized,
      timeMs: this.world.serverTimeMs,
    };

    const msg: ServerMessage = { type: 'chat', event };
    const jsonStr = JSON.stringify(msg);
    for (const [cid, client] of this.clients.entries()) {
      if (safeScope === 'team') {
        const recip = this.world.players.get(cid);
        if (!recip) continue;
        const recipIsSpec = Boolean(recip.isSpectator || recip.manualSpectate);
        if (senderIsSpec) {
          if (!recipIsSpec) continue;
        } else {
          if (recipIsSpec || recip.team !== sender.team) continue;
        }
      }
      if (client.sendRawJson) client.sendRawJson(jsonStr);
      else client.send(msg);
    }

    return event;
  }

  hasResolvableMap(mapName: string): boolean {
    if (typeof mapName !== 'string') return false;
    const trimmed = mapName.trim();
    if (!SAFE_MAP_NAME_RE.test(trimmed)) return false;
    if (trimmed === 'builtin_speedball') return true;
    if (this.maps.pballDir && this.maps.resolveSafeAssetPath(`maps/${trimmed}.bsp`)) {
      return true;
    }
    const lower = trimmed.toLowerCase();
    const catalog = this.maps.listCatalog();
    for (let i = 0; i < catalog.length; i++) {
      if (catalog[i].name.toLowerCase() === lower) return true;
    }
    return false;
  }

  joinTeam(playerId: string, team: 0 | TeamId | 'auto'): boolean {
    if (this.switchingMap) return false;
    const p = this.world.players.get(playerId);
    if (!p) return false;
    if (team === 0) {
      if (p.isSpectator && p.manualSpectate && !p.alive) return false;
    } else if (team === 'auto') {
      if (!p.isSpectator && !p.manualSpectate) {
        const balanced = this.world.chooseBalancedTeam(playerId);
        if (p.team === balanced) return false;
      }
    } else if (!isTeamId(team) || team > this.world.activeTeamCount) {
      return false;
    } else if (!p.isSpectator && !p.manualSpectate && p.team === team) {
      return false;
    }

    try {
      const changed = this.world.joinTeam(playerId, team, this.getTeamHumanCap());
      if (changed) {
        this.rebalanceBots();
      }
      return changed;
    } catch (err) {
      console.error(
        '[DP3][JoinTeamError]',
        JSON.stringify({
          roomId: this.id,
          playerId,
          team,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      return false;
    }
  }

  switchTeam(playerId: string): boolean {
    if (this.switchingMap) return false;
    if (!this.world.players.has(playerId)) return false;
    try {
      const changed = this.world.switchTeam(playerId, this.getTeamHumanCap());
      if (changed) {
        this.rebalanceBots();
      }
      return changed;
    } catch (err) {
      console.error(
        '[DP3][SwitchTeamError]',
        JSON.stringify({
          roomId: this.id,
          playerId,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      return false;
    }
  }

  dropItem(playerId: string, kind: DropItemKind): boolean {
    if (this.switchingMap) return false;
    return this.world.dropItem(playerId, kind);
  }

  emptyCo2(playerId: string): boolean {
    if (this.switchingMap) return false;
    return this.world.emptyCo2(playerId);
  }

  updateSettings(partial: Partial<RoomSettings>): RoomSettings {
    return this.world.updateSettings(partial);
  }

  castVote(
    playerId: string,
    opts: { mapName?: string; candidateIndex?: number; accept?: boolean },
  ): boolean {
    if (this.switchingMap) return false;
    return this.world.castVote(playerId, opts);
  }

  callVote(playerId: string, kind: 'map' | 'mode' | 'preset', value: string): boolean {
    if (this.switchingMap || this.world.matchOver || this.world.voteState) return false;
    if (typeof value !== 'string') return false;
    const cleaned = value.replace(/[\x00-\x1f\x7f]/g, '').trim();
    if (!cleaned || cleaned.length > 64) return false;

    if (kind === 'mode') {
      const normalized = cleaned.toLowerCase();
      if (!isGameMode(normalized)) return false;
      if (normalized === this.world.mode && this.world.tick < 4) return false;
      return this.world.callVote(playerId, kind, normalized);
    }
    if (kind === 'preset') {
      const normalized = cleaned.toLowerCase();
      if (
        !isPhysicsPresetId(normalized) &&
        !isRulesetId(normalized) &&
        !isLagCompMode(normalized) &&
        !CALLVOTE_PRESET_ALIASES.has(normalized)
      ) {
        return false;
      }
      return this.world.callVote(playerId, kind, normalized);
    }
    if (kind === 'map') {
      if (!SAFE_MAP_NAME_RE.test(cleaned) || !this.hasResolvableMap(cleaned)) {
        return false;
      }
      if (cleaned.toLowerCase() === this.world.map.name.toLowerCase() && this.world.tick < 4) {
        return false;
      }
      return this.world.callVote(playerId, kind, cleaned);
    }
    return false;
  }

  cycleSpectate(playerId: string, dir: 1 | -1 = 1): void {
    if (this.switchingMap) return;
    this.world.cycleSpectate(playerId, dir);
  }

  setSpectateMode(playerId: string, mode?: SpectateMode): void {
    if (this.switchingMap) return;
    this.world.setSpectateMode(playerId, isSpectateMode(mode) ? mode : undefined);
    this.rebalanceBots();
  }

  broadcastMeta(allRooms: RoomSummary[]): void {
    const metaMsg = this.world.buildMetaMessage(allRooms);
    const metaStr = JSON.stringify(metaMsg);
    for (const c of this.clients.values()) {
      if (c.sendRawJson) c.sendRawJson(metaStr);
      else c.send(metaMsg);
    }
  }

  /** Old tabs can still send binary controls and voice. Use their existing
   * JSON snapshot path while their own tag clock exceeds the old byte range. */
  useBinarySnapshot(client: ClientConnection): boolean {
    if (!client.binary || !client.sendBinary) return false;
    if (client.longRespawns) return true;
    const me = this.world.players.get(client.id);
    return !me || me.alive || me.respawnAtMs - this.world.serverTimeMs <= LEGACY_RESPAWN_MAX_MS;
  }

  broadcastMapSwitch(allRooms: RoomSummary[]): void {
    const catalog = this.maps.listCatalog();
    const metaMsg = this.world.buildMetaMessage(allRooms);
    const metaStr = JSON.stringify(metaMsg);
    const scrim = this.getScrimState();
    for (const c of this.clients.values()) {
      c.voiceListening = false;
      c.send({
        type: 'welcome',
        playerId: c.id,
        roomId: this.id,
        mapName: this.world.map.name,
        mapSource: this.world.map.source,
        tickRate: SIM_TICK_RATE,
        binaryEnabled: c.binary,
        teamVoiceVersion: 1,
        markerHandVersion: 1,
        settings: { ...this.world.settings },
        maps: catalog,
        rooms: allRooms,
        ...(scrim ? { scrim } : {}),
      });
      if (c.binary || this.isScrim) {
        if (c.sendRawJson) c.sendRawJson(metaStr);
        else c.send(metaMsg);
      }
      c.lastSentMetaVersion = 0;
    }
  }

  flushPendingMapRotation(allRooms: RoomSummary[]): boolean {
    if (this.switchingMap) return false;
    const rot = this.world.consumePendingMapRotation();
    if (!rot) return false;
    const switched = this.switchMap(rot.mapName, rot.mode, { allowFallback: true });
    if (!switched) {
      if (!this.world.matchOver) {
        this.world.voteState = null;
      }
      return false;
    }
    const refreshedRooms = allRooms.map((r) => (r.id === this.id ? this.getSummary() : r));
    this.broadcastMapSwitch(refreshedRooms);
    return true;
  }

  switchMap(mapName: string, mode?: GameMode, opts?: { allowFallback?: boolean }): boolean {
    if (this.switchingMap) return false;
    if (typeof mapName !== 'string') return false;
    const trimmed = mapName.trim();
    if (!SAFE_MAP_NAME_RE.test(trimmed)) return false;
    if (!opts?.allowFallback && !this.hasResolvableMap(trimmed)) return false;

    let nextMap: BspMapData;
    try {
      nextMap = this.maps.getMap(trimmed);
    } catch (err) {
      console.error(
        '[DP3][SwitchMapError]',
        JSON.stringify({
          roomId: this.id,
          mapName: trimmed,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      return false;
    }
    if (!nextMap || typeof nextMap.name !== 'string') return false;

    const nextMode: GameMode = isGameMode(mode) ? mode : this.world.mode;
    if (
      !this.world.matchOver &&
      this.world.map.name === nextMap.name &&
      this.world.mode === nextMode &&
      this.world.tick < 4
    ) {
      return false;
    }

    this.switchingMap = true;
    try {
      if (!this.analyticsFinalizedForMatch && this.world.matchOver) {
        this.finalizeCurrentMatch(Date.now());
      }
      const prevMode = this.world.mode;
      const prevSettings = { ...this.world.settings };
      const nextSettings: RoomSettings = { ...prevSettings };
      if (!this.isScrim && nextMode !== prevMode) {
        if (prevSettings.scoreLimit === getPublicScoreLimit(prevMode)) {
          nextSettings.scoreLimit = getPublicScoreLimit(nextMode);
        }
      }
      const prevScrim = this.world.scrim
        ? {
            hostPlayerId: this.world.scrim.hostPlayerId ?? null,
            botsEnabled: this.world.scrim.botsEnabled,
            teamsLocked: this.world.scrim.teamsLocked,
            readyRequired: this.world.scrim.readyRequired,
            halftimeAtScore: this.world.scrim.halftimeAtScore,
          }
        : null;
      const existingHumans = [...this.world.players.values()]
        .filter((p) => !p.isBot)
        .map((p) => ({
          id: p.id,
          name: p.name,
          team: p.team,
          isSpectator: Boolean(p.isSpectator || p.manualSpectate),
          spectateMode: p.spectateMode,
        }));

      const settings = this.isScrim ? nextSettings : buildPublicRoomSettings(nextMode, nextSettings);
      const nextWorld = new MatchWorld(this.id, this.name, nextMap, nextMode, settings);
      nextWorld.setMapPool(this.maps.listCatalog());
      if (this.isScrim && this.scrimSlug) {
        nextWorld.enableScrim(this.scrimSlug, prevScrim ?? undefined);
      }
      const nextBots = new BotDirector(nextWorld);

      this.world = nextWorld;
      this.bots = nextBots;
      for (const h of existingHumans) {
        const validTeam = h.team <= this.world.activeTeamCount ? h.team : undefined;
        this.world.addPlayer(h.id, h.name, false, validTeam);
        if (h.isSpectator) {
          this.world.joinTeam(h.id, 0);
        }
      }
      for (const c of this.clients.values()) {
        c.lastSentMetaVersion = 0;
      }
      this.rebalanceBots();
      for (const h of existingHumans) {
        if (h.isSpectator && isSpectateMode(h.spectateMode) && h.spectateMode !== 'none') {
          this.world.setSpectateMode(h.id, h.spectateMode);
        }
      }
      this.resetAnalytics(Date.now());
      return true;
    } catch (err) {
      console.error(
        '[DP3][SwitchMapError]',
        JSON.stringify({
          roomId: this.id,
          mapName: trimmed,
          mode: nextMode,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      return false;
    } finally {
      this.switchingMap = false;
    }
  }

  stepRealTime(nowMs: number, allRooms: RoomSummary[], roomsVersion: number): WorldSnapshot | null {
    if (this.switchingMap) return null;
    const safeNowMs = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
    this.checkMatchLifecycleTransition(safeNowMs);
    if (this.clients.size === 0) {
      this.lastTickTimeMs = safeNowMs;
      return null;
    }

    const elapsed = Math.min(100, Math.max(0, safeNowMs - this.lastTickTimeMs));
    this.lastTickTimeMs = safeNowMs;
    this.accumulatorMs += elapsed;

    const stepMs = 1000 / SIM_TICK_RATE;
    const accumulatedSplats: SplatEvent[] = [];
    const accumulatedGrenadeEvents: GrenadeEvent[] = [];
    const accumulatedShotEvents: ShotEvent[] = [];
    const accumulatedShatterEvents: BreakableShatterEvent[] = [];
    let stepped = false;

    while (this.accumulatorMs >= stepMs) {
      this.bots.updateBots();
      const { tickSplats, tickGrenadeEvents, tickShotEvents, tickShatterEvents } = this.world.step();
      if (tickSplats.length > 0) accumulatedSplats.push(...tickSplats);
      if (tickGrenadeEvents.length > 0) accumulatedGrenadeEvents.push(...tickGrenadeEvents);
      if (tickShotEvents.length > 0) accumulatedShotEvents.push(...tickShotEvents);
      if (tickShatterEvents.length > 0) accumulatedShatterEvents.push(...tickShatterEvents);
      this.accumulatorMs -= stepMs;
      stepped = true;

      this.checkMatchLifecycleTransition(
        safeNowMs,
        accumulatedSplats,
        accumulatedGrenadeEvents,
        accumulatedShotEvents,
        accumulatedShatterEvents,
      );

      // Apply pending map rotation cleanly (from intermission vote or passed callvote)
      if (this.flushPendingMapRotation(allRooms)) {
        accumulatedSplats.length = 0;
        accumulatedGrenadeEvents.length = 0;
        accumulatedShotEvents.length = 0;
        accumulatedShatterEvents.length = 0;
        break;
      }
    }

    if (!stepped) return null;

    let hasBinaryClient = false;
    let hasJsonClient = false;
    for (const c of this.clients.values()) {
      if (this.useBinarySnapshot(c)) hasBinaryClient = true;
      else hasJsonClient = true;
    }

    const sendJsonThisTick =
      hasJsonClient &&
      (this.world.tick % 2 === 0 ||
        accumulatedSplats.length > 0 ||
        accumulatedGrenadeEvents.length > 0 ||
        accumulatedShotEvents.length > 0 ||
        accumulatedShatterEvents.length > 0);
    if (!hasBinaryClient && !sendJsonThisTick) return null;

    const snap = this.world.buildSnapshot(
      allRooms,
      accumulatedSplats,
      accumulatedGrenadeEvents,
      accumulatedShotEvents,
      accumulatedShatterEvents,
    );
    if (!this.analyticsFinalizedForMatch) {
      try {
        this.analytics.ingestSnapshotDelta(snap);
      } catch (err) {
        console.error('[DP3][AnalyticsIngestError]', this.id, err);
      }
    }
    const combinedMetaVersion = this.world.metaVersion * 100000 + roomsVersion;

    // 1. FULL 64Hz BINARY BROADCAST (encoded ONCE per room tick as an immutable slice safe for async ws.send queues!)
    if (hasBinaryClient) {
      let cachedMetaStr: string | null = null;
      const binBytes = encodeBinarySnapshot(snap, this.world.playerIdToSlot, true);
      for (const client of this.clients.values()) {
        if (!client.sendBinary || !this.useBinarySnapshot(client)) continue;
        if (client.lastSentMetaVersion !== combinedMetaVersion) {
          if (cachedMetaStr === null) {
            cachedMetaStr = JSON.stringify(this.world.buildMetaMessage(allRooms));
          }
          if (client.sendRawJson) client.sendRawJson(cachedMetaStr);
          else client.send(this.world.buildMetaMessage(allRooms));
          client.lastSentMetaVersion = combinedMetaVersion;
        }
        client.sendBinary(binBytes);
      }
    }

    // 2. LEGACY 32Hz JSON BROADCAST (encoded ONCE for all JSON clients — 100% backward compatible!)
    if (sendJsonThisTick) {
      const jsonStr = JSON.stringify({ type: 'snapshot', snapshot: snap });
      for (const client of this.clients.values()) {
        if (this.useBinarySnapshot(client)) continue;
        if (client.sendRawJson) client.sendRawJson(jsonStr);
        else client.send({ type: 'snapshot', snapshot: snap });
      }
    }

    return snap;
  }
}

class SyncedMatchAnalyticsHistory extends MatchAnalyticsHistory {
  constructor(
    maxEntries: number,
    private readonly onExternalPush: (summary: MatchSummaryRecord) => void,
    private readonly onExternalClear: () => void,
    private readonly isInternalSync: () => boolean,
  ) {
    super(maxEntries);
  }

  override push(summary: MatchSummaryRecord): void {
    if (isPublicMatch(summary)) super.push(summary);
    if (!this.isInternalSync()) {
      this.onExternalPush(summary);
    }
  }

  override clear(): void {
    super.clear();
    if (!this.isInternalSync()) {
      this.onExternalClear();
    }
  }
}

export class RoomManager {
  readonly rooms = new Map<string, GameRoom>();
  readonly scrimRooms = new Map<string, GameRoom>();
  readonly matchStore: MatchHistoryStore;
  readonly matchHistory: MatchAnalyticsHistory;
  readonly defaultBotSkill?: BotSkillPreset;
  private readonly recordedMatchIds = new Set<string>();
  private syncingHistory = false;
  private roomSeq = 1;
  private roomsVersion = 1;

  constructor(
    readonly maps: MapRepository,
    readonly maxPlayersPerRoom = 8,
    storeOpts?: MatchHistoryStore | MatchHistoryStoreOptions,
    private readonly careers?: CareerStore,
  ) {
    this.defaultBotSkill = resolveEnvBotSkill();
    this.matchStore =
      storeOpts instanceof MatchHistoryStore
        ? storeOpts
        : new MatchHistoryStore(storeOpts);

    this.matchHistory = new SyncedMatchAnalyticsHistory(
      this.matchStore.maxEntries,
      (summary) => {
        if (summary && typeof summary.matchId === 'string' && summary.matchId) {
          this.trackRecordedMatchId(summary.matchId);
        }
        try {
          this.matchStore.push(summary);
        } catch (err) {
          console.error(
            '[DP3][MatchStorePushError]',
            JSON.stringify({
              matchId: summary?.matchId,
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        }
      },
      () => {
        this.recordedMatchIds.clear();
        try {
          this.matchStore.clear();
        } catch (err) {
          console.error(
            '[DP3][MatchStoreClearError]',
            err instanceof Error ? err.message : String(err),
          );
        }
      },
      () => this.syncingHistory,
    );

    // Pre-seed matchHistory (oldest-to-newest) and recordedMatchIds from loaded persisted history
    const preloaded = this.matchStore.list().reverse();
    this.syncingHistory = true;
    try {
      for (let i = 0; i < preloaded.length; i++) {
        const rec = preloaded[i];
        if (!rec || typeof rec.matchId !== 'string' || !rec.matchId) continue;
        this.matchHistory.push(rec);
        this.trackRecordedMatchId(rec.matchId);
      }
    } finally {
      this.syncingHistory = false;
    }

    this.createRoom(maps.getDefaultMapName(), 'ctf');
  }

  private trackRecordedMatchId(matchId: string): void {
    this.recordedMatchIds.add(matchId);
    const maxTrackedIds = Math.max(256, this.matchStore.maxEntries);
    while (this.recordedMatchIds.size > maxTrackedIds) {
      const oldest = this.recordedMatchIds.values().next().value;
      if (oldest === undefined) break;
      this.recordedMatchIds.delete(oldest);
    }
  }

  recordCompletedMatch(summary: MatchSummaryRecord): void {
    if (!summary || typeof summary.matchId !== 'string' || !summary.matchId) return;
    if (this.recordedMatchIds.has(summary.matchId)) return;
    this.trackRecordedMatchId(summary.matchId);
    try {
      this.matchStore.push(summary);
    } catch (err) {
      console.error(
        '[DP3][MatchStorePushError]',
        JSON.stringify({
          matchId: summary.matchId,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
    this.syncingHistory = true;
    try {
      this.matchHistory.push(summary);
    } catch (err) {
      console.error(
        '[DP3][MatchHistoryPushError]',
        JSON.stringify({
          matchId: summary.matchId,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      this.syncingHistory = false;
    }
  }

  private readonly handleMatchComplete = (summary: MatchSummaryRecord, owners: ReadonlyMap<string, string>): void => {
    try {
      this.careers?.record(summary, owners);
    } catch (err) {
      // Preserve the normal recap even if the private score database is unavailable.
      console.error('[DP3][CareerWriteError]', summary.matchId, err instanceof Error ? err.name : 'write failed');
    }
    this.recordCompletedMatch(summary);
  };

  listRecentMatches(limit?: number): RecentMatchRecord[] {
    const maxCap = Math.max(1, Math.min(MAX_PERSISTED_MATCHES, this.matchStore.maxEntries));
    const defaultLimit = Math.min(DEFAULT_HISTORY_LIMIT, maxCap);
    const clamped =
      typeof limit === 'number' && Number.isFinite(limit)
        ? Math.max(1, Math.min(maxCap, Math.floor(limit)))
        : defaultLimit;
    const raw = this.matchStore.list(clamped);
    const out: RecentMatchRecord[] = [];
    for (let i = 0; i < raw.length; i++) {
      const summary = raw[i];
      if (!summary) continue;
      try {
        out.push({
          ...summary,
          discordRecap: formatDiscordMatchRecap(summary),
        });
      } catch (err) {
        console.error('[DP3][MatchRecapError]', summary.matchId, err);
      }
    }
    return out;
  }

  getMatchById(matchId: string): RecentMatchRecord | null {
    if (typeof matchId !== 'string' || !matchId) return null;
    const summary = this.matchStore.get(matchId);
    if (!summary) return null;
    try {
      return {
        ...summary,
        discordRecap: formatDiscordMatchRecap(summary),
      };
    } catch (err) {
      console.error('[DP3][MatchRecapError]', summary.matchId, err);
      return null;
    }
  }

  private rankingRecords(): MatchSummaryRecord[] {
    const records = this.matchStore.list();
    return this.careers?.forRankings(records) ?? records;
  }

  getArenaLeaderboard(options?: {
    limit?: number;
    mapName?: string;
    includeBots?: boolean;
  }): ArenaLeaderboardResponse {
    return computeArenaLeaderboard(this.rankingRecords(), {
      ...options,
      updatedAtMs: this.matchStore.updatedAtMs,
    });
  }

  getServerStatsSummary(options?: {
    mapLimit?: number;
    includeBots?: boolean;
  }): ServerStatsSummaryResponse {
    return computeServerStatsSummary(this.rankingRecords(), {
      ...options,
      updatedAtMs: this.matchStore.updatedAtMs,
    });
  }

  getLiveStatus(options: {
    serverTimeMs?: number;
    uptimeSec: number;
    publicBaseUrl?: string;
  }): LiveStatusResponse {
    const serverTimeMs =
      typeof options.serverTimeMs === 'number' && Number.isFinite(options.serverTimeMs)
        ? Math.round(options.serverTimeMs)
        : Date.now();
    const uptimeSec =
      typeof options.uptimeSec === 'number' && Number.isFinite(options.uptimeSec)
        ? Math.max(0, Math.round(options.uptimeSec))
        : 0;
    const publicBaseUrl = resolvePublicBaseUrl(options.publicBaseUrl);

    let activeRooms = 0;
    let humans = 0;
    let bots = 0;
    const publicRooms: Array<{ room: GameRoom; entry: LiveStatusRoom; order: number }> = [];
    let order = 0;

    for (const r of this.rooms.values()) {
      if (r.isScrim) continue;
      const summary = r.getSummary();
      if (summary.humanCount > 0) activeRooms++;
      humans += summary.humanCount;
      bots += summary.botCount;
      const joinUrl = `/?room=${encodeURIComponent(r.id)}`;
      publicRooms.push({
        room: r,
        order: order++,
        entry: {
          id: summary.id,
          name: summary.name,
          mapName: summary.mapName,
          mapTitle: summary.mapTitle,
          mode: summary.mode,
          humans: summary.humanCount,
          bots: summary.botCount,
          maxPlayers: summary.maxPlayers,
          activeTeamCount: summary.activeTeamCount ?? r.world.activeTeamCount,
          scores: { ...summary.scores },
          teamColors: { ...summary.teamColors },
          roundState: summary.roundState ?? r.world.roundState,
          roundNumber: summary.roundNumber ?? r.world.roundNumber,
          botSkill: r.getEffectiveBotSkill(),
          joinUrl,
          fullJoinUrl: `${publicBaseUrl}${joinUrl}`,
          humanNames: Array.isArray(summary.humans) ? [...summary.humans] : [],
        },
      });
    }

    publicRooms.sort((a, b) => {
      if (b.entry.humans !== a.entry.humans) return b.entry.humans - a.entry.humans;
      return a.order - b.order;
    });

    const joinable = publicRooms.find(
      (item) => item.entry.humans < item.entry.maxPlayers && !item.room.isFullForHumans,
    );
    const quickJoinUrl = joinable
      ? joinable.entry.joinUrl
      : publicRooms.length > 0
        ? publicRooms[0].entry.joinUrl
        : '/';

    return {
      ok: true,
      service: 'dp3-web',
      brand: 'DP3: Repainted',
      serverTimeMs,
      uptimeSec,
      tickRate: SIM_TICK_RATE,
      totals: {
        rooms: publicRooms.length,
        activeRooms,
        scrimRooms: 0, // Preserve the wire format without advertising private activity.
        humans,
        bots,
        players: humans + bots,
      },
      quickJoinUrl,
      rooms: publicRooms.map((item) => item.entry),
    };
  }

  private mergeDefaultRoomSettings(
    initialSettings?: Partial<RoomSettings>,
  ): Partial<RoomSettings> | undefined {
    if (initialSettings && isBotSkillPreset(initialSettings.botSkill)) {
      return initialSettings;
    }
    if (this.defaultBotSkill) {
      return {
        ...(initialSettings ?? {}),
        botSkill: this.defaultBotSkill,
      };
    }
    return initialSettings;
  }

  bumpRoomsVersion(): void {
    this.roomsVersion++;
  }

  createRoom(
    mapName: string,
    mode: GameMode,
    initialSettings?: Partial<RoomSettings>,
  ): GameRoom {
    const id = `room-${this.roomSeq}`;
    const label = `eR33t Live #${this.roomSeq}`;
    this.roomSeq++;
    const safeMode: GameMode = isGameMode(mode) ? mode : 'ctf';
    const room = new GameRoom(
      id,
      label,
      this.maps,
      mapName,
      safeMode,
      this.maxPlayersPerRoom,
      undefined,
      this.handleMatchComplete,
      this.mergeDefaultRoomSettings(initialSettings),
    );
    this.rooms.set(id, room);
    this.roomsVersion++;
    return room;
  }

  private generateUniqueScrimSlug(): string {
    for (let attempt = 0; attempt < 16; attempt++) {
      const slug = `scrim-${crypto.randomBytes(2).toString('hex')}`;
      if (!this.scrimRooms.has(slug) && !this.rooms.has(`scrim-${slug}`)) {
        return slug;
      }
    }
    return `scrim-${crypto.randomBytes(4).toString('hex')}`;
  }

  getScrimRoom(slug: string): GameRoom | null {
    const normalized = normalizeScrimSlug(slug);
    if (!normalized) return null;
    return this.scrimRooms.get(normalized) ?? null;
  }

  createOrJoinScrim(
    rawSlug?: string,
    mapName?: string,
    mode?: GameMode,
    botsEnabled?: boolean,
    initialSettings?: Partial<RoomSettings>,
  ): { room: GameRoom; slug: string; created: boolean } {
    let slug: string;
    if (rawSlug !== undefined) {
      const normalized = normalizeScrimSlug(rawSlug);
      if (!normalized) {
        throw new Error('Invalid scrim slug');
      }
      slug = normalized;
    } else {
      slug = this.generateUniqueScrimSlug();
    }

    const existing = this.scrimRooms.get(slug);
    if (existing) {
      return { room: existing, slug, created: false };
    }

    const id = `scrim-${slug}`;
    const label = `Scrim /${slug}`;
    const resolvedMap = mapName ?? this.maps.getDefaultMapName();
    const resolvedMode: GameMode = isGameMode(mode) ? mode : 'ctf';
    const room = new GameRoom(
      id,
      label,
      this.maps,
      resolvedMap,
      resolvedMode,
      this.maxPlayersPerRoom,
      {
        slug,
        botsEnabled: botsEnabled ?? false,
      },
      this.handleMatchComplete,
      this.mergeDefaultRoomSettings(initialSettings),
    );
    room.emptySinceMs = Date.now();
    this.rooms.set(id, room);
    this.scrimRooms.set(slug, room);
    this.roomsVersion++;
    return { room, slug, created: true };
  }

  listSummaries(includeScrims = false): RoomSummary[] {
    const out: RoomSummary[] = [];
    for (const r of this.rooms.values()) {
      if (!includeScrims && r.isScrim) continue;
      try {
        out.push(r.getSummary());
      } catch (err) {
        console.error('[DP3][RoomSummaryError]', r.id, err);
      }
    }
    return out;
  }

  listSummariesForRoom(roomId?: string): RoomSummary[] {
    const out: RoomSummary[] = [];
    for (const r of this.rooms.values()) {
      if (r.isScrim && r.id !== roomId) continue;
      try {
        out.push(r.getSummary());
      } catch (err) {
        console.error('[DP3][RoomSummaryError]', r.id, err);
      }
    }
    return out;
  }

  getTelemetry() {
    // Public /health and /rooms counts must describe the rooms actually listed.
    let rooms = 0;
    let activeRooms = 0;
    let humans = 0;
    let bots = 0;
    let activeProjectiles = 0;
    let activeGrenades = 0;
    let activeSmokeClouds = 0;
    for (const r of this.rooms.values()) {
      if (r.isScrim) continue;
      rooms++;
      if (r.humanCount > 0) activeRooms++;
      for (const p of r.world.players.values()) {
        if (p.isBot) bots++;
        else humans++;
      }
      activeProjectiles += r.world.projectiles.length;
      activeGrenades += r.world.grenades.length;
      activeSmokeClouds += r.world.smokeClouds.length;
    }
    return {
      rooms,
      activeRooms,
      humans,
      bots,
      players: humans + bots,
      activeProjectiles,
      activeGrenades,
      activeSmokeClouds,
    };
  }

  assignRoomForJoin(requestedRoomId?: string, requestedMap?: string, requestedMode?: GameMode): GameRoom {
    const validMode: GameMode | undefined = isGameMode(requestedMode) ? requestedMode : undefined;
    const validMap =
      typeof requestedMap === 'string' && SAFE_MAP_NAME_RE.test(requestedMap.trim())
        ? requestedMap.trim()
        : undefined;
    if (requestedRoomId) {
      const target = this.rooms.get(requestedRoomId);
      if (target && !target.isScrim && !target.isFullForHumans) {
        this.ensureWarmOverflowRoom(target.id);
        return target;
      }
    }

    const candidates = [...this.rooms.values()]
      .filter((r) => !r.isScrim && !r.isFullForHumans)
      .filter((r) => !validMap || r.world.map.name === validMap)
      .filter((r) => !validMode || r.world.mode === validMode)
      .sort((a, b) => b.humanCount - a.humanCount);

    let chosen = candidates[0];
    if (!chosen) {
      chosen = this.createRoom(validMap ?? this.maps.getDefaultMapName(), validMode ?? 'ctf');
    }

    this.ensureWarmOverflowRoom(chosen.id);
    this.roomsVersion++;
    return chosen;
  }

  ensureWarmOverflowRoom(protectRoomId?: string): void {
    const publicRooms = [...this.rooms.values()].filter((r) => !r.isScrim);
    const hasSpaciousRoom = publicRooms.some((r) => r.humanCount < this.maxPlayersPerRoom - 1);
    if (!hasSpaciousRoom && publicRooms.length < 16) {
      const created = this.createRoom(this.maps.getDefaultMapName(), 'ctf');
      publicRooms.push(created);
    }
    if (publicRooms.length > 1) {
      const empties = publicRooms.filter((r) => r.humanCount === 0);
      // Keep one warm room. Prefer the one that just emptied so a refresh can resume its match.
      const removable = empties.filter((r) => r.id !== protectRoomId)
        .sort((a, b) => (b.emptySinceMs ?? 0) - (a.emptySinceMs ?? 0));
      let remainingEmpties = empties.length;
      while (remainingEmpties > 1 && removable.length > 0 && publicRooms.length > 1) {
        const drop = removable.pop()!;
        this.rooms.delete(drop.id);
        remainingEmpties--;
        const idx = publicRooms.indexOf(drop);
        if (idx >= 0) publicRooms.splice(idx, 1);
        this.roomsVersion++;
      }
    }
  }

  reapIdleScrims(nowMs = Date.now(), idleMs = SCRIM_IDLE_REAP_MS): number {
    const safeNowMs = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
    let reaped = 0;
    for (const room of [...this.rooms.values()]) {
      if (!room.isScrim || room.humanCount > 0) continue;
      if (room.emptySinceMs === null) {
        room.emptySinceMs = safeNowMs;
        continue;
      }
      if (safeNowMs - room.emptySinceMs >= idleMs) {
        this.rooms.delete(room.id);
        if (room.scrimSlug && this.scrimRooms.get(room.scrimSlug) === room) {
          this.scrimRooms.delete(room.scrimSlug);
        }
        reaped++;
      }
    }
    if (reaped > 0) {
      this.roomsVersion++;
    }
    return reaped;
  }

  tickAll(nowMs: number): void {
    this.reapIdleScrims(nowMs);
    const publicSummaries = this.listSummaries(false);
    for (const room of [...this.rooms.values()]) {
      if (!this.rooms.has(room.id)) continue;
      const summaries = room.isScrim
        ? [...publicSummaries, room.getSummary()]
        : publicSummaries;
      try {
        room.stepRealTime(nowMs, summaries, this.roomsVersion);
      } catch (err) {
        console.error(
          '[DP3][RoomTickError]',
          JSON.stringify({
            roomId: room.id,
            mapName: room.world.map.name,
            mode: room.world.mode,
            tick: room.world.tick,
            error: err instanceof Error ? err.message : String(err),
          }),
          err,
        );
      }
    }
  }
}
