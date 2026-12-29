import crypto from 'node:crypto';
import { BotDirector } from '@dp3/bots';
import {
  BreakableShatterEvent,
  ChatMessageEvent,
  DropItemKind,
  GameMode,
  GrenadeEvent,
  MatchWorld,
  PlayerInputPacket,
  RoomSettings,
  RoomSummary,
  SIM_TICK_RATE,
  ScrimConfigUpdate,
  ScrimState,
  ServerMessage,
  ShotEvent,
  SpectateMode,
  SplatEvent,
  TeamId,
  WorldSnapshot,
  encodeBinarySnapshot,
  getEffectiveScoreLimit,
  isGameMode,
  isSpectateMode,
  normalizeScrimSlug,
} from '@dp3/sim';
import { MapRepository } from './mapRepo.js';
import {
  DEFAULT_HISTORY_LIMIT,
  MatchAnalyticsCollector,
  MatchAnalyticsHistory,
  type MatchSummaryRecord,
  type RecentMatchRecord,
  formatDiscordMatchRecap,
} from './matchAnalytics.js';

const CHAT_MAX_LEN = 140;
const CHAT_RATE_LIMIT_MAX = 5;
const CHAT_RATE_LIMIT_WINDOW_MS = 4000;
export const SCRIM_IDLE_REAP_MS = 120_000;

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
  private readonly createdAtMs = Date.now();
  private lastTickTimeMs = Date.now();
  private accumulatorMs = 0;
  private nextChatId = 1;
  private readonly chatTimestamps = new Map<string, number[]>();
  private analyticsFinalizedForMatch = false;
  private prevMatchOver = false;

  constructor(
    id: string,
    name: string,
    private readonly maps: MapRepository,
    mapName: string,
    mode: GameMode,
    maxPlayers = 8,
    scrimOpts?: GameRoomScrimOptions,
    private readonly onMatchComplete?: (summary: MatchSummaryRecord) => void,
  ) {
    this.id = id;
    this.name = name;
    this.maxPlayers = maxPlayers;
    this.isScrim = Boolean(scrimOpts);
    this.scrimSlug = scrimOpts ? scrimOpts.slug : null;
    this.emptySinceMs = this.isScrim ? Date.now() : null;
    const map = maps.getMap(mapName);
    const safeMode: GameMode = isGameMode(mode) ? mode : 'ctf';
    this.world = new MatchWorld(id, name, map, safeMode);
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
    this.analytics = new MatchAnalyticsCollector({
      roomId: this.id,
      scrimSlug: this.world.scrim?.slug ?? this.scrimSlug ?? undefined,
      mapName: this.world.map.name,
      mapTitle: this.world.map.title,
      mode: this.world.mode,
      activeTeamCount: this.world.activeTeamCount,
      teamColors: this.world.teamColors,
      mapBounds: this.world.map.bounds,
      startedAtMs,
      scoreLimit: getEffectiveScoreLimit(this.world.mode, this.world.settings),
    });
    this.analyticsFinalizedForMatch = false;
    this.prevMatchOver = this.world.matchOver;
    for (const p of this.world.players.values()) {
      if (!p.isSpectator) {
        this.analytics.registerPlayer({ id: p.id, name: p.name, team: p.team, isBot: p.isBot });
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
    const finalSnap = this.world.buildSnapshot(
      [],
      pendingSplats,
      pendingGrenadeEvents,
      pendingShotEvents,
      pendingShatterEvents,
    );
    this.analytics.ingestSnapshotDelta(finalSnap);
    const summary = this.analytics.finalize({
      endedAtMs,
      scores: this.world.scores,
      roundsPlayed: this.world.roundNumber,
    });
    this.onMatchComplete?.(summary);
    return summary;
  }

  private checkMatchLifecycleTransition(
    nowMs: number,
    pendingSplats: SplatEvent[] = [],
    pendingGrenadeEvents: GrenadeEvent[] = [],
    pendingShotEvents: ShotEvent[] = [],
    pendingShatterEvents: BreakableShatterEvent[] = [],
  ): void {
    const isOver = this.world.matchOver;
    if (this.prevMatchOver && !isOver) {
      this.resetAnalytics(nowMs);
    } else if (!this.prevMatchOver && isOver && !this.analyticsFinalizedForMatch) {
      this.finalizeCurrentMatch(
        nowMs,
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
    return this.world.setScrimReady(playerId, ready);
  }

  updateScrimConfig(
    playerId: string,
    cfg: ScrimConfigUpdate,
  ): { ok: boolean; error?: string; botsEnabledChanged?: boolean } {
    const res = this.world.updateScrimConfig(playerId, cfg);
    if (!res.ok) return res;
    if (res.botsEnabledChanged) {
      this.rebalanceBots();
    }
    this.checkMatchLifecycleTransition(Date.now());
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
    return this.world.getSummary(this.maxPlayers);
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

  /**
   * Always keeps the room alive at target roster size across all 8 modes
   * (e.g. 4v4 = 8 on 2-team, 2v2v2v2 = 8 on 4-team maps, or 1v1/2v2 in duel):
   * - As humans join, bots retire cleanly one-for-one until pure humans.
   * - As humans leave or move to voluntary spectator (incl. Auto-Director), bots smoothly backfill!
   * - After team switches, bots rebalance evenly across all active teams (1..activeTeamCount)!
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
    const targetTotal =
      this.world.mode === 'duel'
        ? Math.max(
            2,
            Math.min(
              4,
              initial.activeHumans <= 1
                ? 2
                : initial.activeHumans % 2 === 0
                  ? initial.activeHumans
                  : initial.activeHumans + 1,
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
      const team = this.world.chooseBalancedTeam();
      const botId = `bot_${this.id}_${Math.random().toString(36).slice(2, 8)}`;
      this.world.addPlayer(botId, this.bots.nextBotCallsign(), true, team);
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

  addHuman(conn: ClientConnection, name: string): void {
    const team = this.world.chooseBalancedTeam();
    this.world.retireOneBot(team);
    conn.lastSentMetaVersion = 0;
    this.clients.set(conn.id, conn);
    this.emptySinceMs = null;
    this.world.addPlayer(conn.id, name, false, team);
    this.analytics.registerPlayer({ id: conn.id, name, team, isBot: false });
    this.rebalanceBots();
  }

  removeHuman(playerId: string, nowMs = Date.now()): void {
    const hadClient = this.clients.delete(playerId);
    this.chatTimestamps.delete(playerId);
    this.world.removePlayer(playerId);
    if (this.clients.size === 0 && (hadClient || this.emptySinceMs === null)) {
      this.emptySinceMs = nowMs;
    }
    this.rebalanceBots();
  }

  handleInput(playerId: string, input: PlayerInputPacket): void {
    this.world.applyHumanInput(playerId, input);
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
    if (!sender) return null;

    const sanitized = rawText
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

  joinTeam(playerId: string, team: 0 | TeamId | 'auto'): boolean {
    const changed = this.world.joinTeam(playerId, team);
    if (changed) {
      this.rebalanceBots();
    }
    return changed;
  }

  switchTeam(playerId: string): void {
    this.world.switchTeam(playerId);
    this.rebalanceBots();
  }

  dropItem(playerId: string, kind: DropItemKind): boolean {
    return this.world.dropItem(playerId, kind);
  }

  emptyCo2(playerId: string): boolean {
    return this.world.emptyCo2(playerId);
  }

  updateSettings(partial: Partial<RoomSettings>): RoomSettings {
    return this.world.updateSettings(partial);
  }

  castVote(
    playerId: string,
    opts: { mapName?: string; candidateIndex?: number; accept?: boolean },
  ): boolean {
    return this.world.castVote(playerId, opts);
  }

  callVote(playerId: string, kind: 'map' | 'mode' | 'preset', value: string): boolean {
    if (kind === 'mode') {
      const normalized = value.trim().toLowerCase();
      if (!isGameMode(normalized)) return false;
      return this.world.callVote(playerId, kind, normalized);
    }
    return this.world.callVote(playerId, kind, value);
  }

  cycleSpectate(playerId: string, dir: 1 | -1 = 1): void {
    this.world.cycleSpectate(playerId, dir);
  }

  setSpectateMode(playerId: string, mode?: SpectateMode): void {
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

  broadcastMapSwitch(allRooms: RoomSummary[]): void {
    const catalog = this.maps.listCatalog();
    const metaMsg = this.world.buildMetaMessage(allRooms);
    const metaStr = JSON.stringify(metaMsg);
    const scrim = this.getScrimState();
    for (const c of this.clients.values()) {
      c.send({
        type: 'welcome',
        playerId: c.id,
        roomId: this.id,
        mapName: this.world.map.name,
        mapSource: this.world.map.source,
        tickRate: SIM_TICK_RATE,
        binaryEnabled: c.binary,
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
    const rot = this.world.consumePendingMapRotation();
    if (!rot) return false;
    this.switchMap(rot.mapName, rot.mode);
    const refreshedRooms = allRooms.map((r) => (r.id === this.id ? this.getSummary() : r));
    this.broadcastMapSwitch(refreshedRooms);
    return true;
  }

  switchMap(mapName: string, mode?: GameMode): void {
    if (!this.analyticsFinalizedForMatch && this.world.matchOver) {
      this.finalizeCurrentMatch(Date.now());
    }
    const nextMap = this.maps.getMap(mapName);
    const nextMode: GameMode = isGameMode(mode) ? mode : this.world.mode;
    const prevSettings = { ...this.world.settings };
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

    this.world = new MatchWorld(this.id, this.name, nextMap, nextMode, prevSettings);
    this.world.setMapPool(this.maps.listCatalog());
    if (this.isScrim && this.scrimSlug) {
      this.world.enableScrim(this.scrimSlug, prevScrim ?? undefined);
    }
    this.bots = new BotDirector(this.world);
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
  }

  stepRealTime(nowMs: number, allRooms: RoomSummary[], roomsVersion: number): WorldSnapshot | null {
    this.checkMatchLifecycleTransition(nowMs);
    if (this.clients.size === 0) {
      this.lastTickTimeMs = nowMs;
      return null;
    }

    const elapsed = Math.min(100, Math.max(0, nowMs - this.lastTickTimeMs));
    this.lastTickTimeMs = nowMs;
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
        nowMs,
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
      if (c.binary && c.sendBinary) hasBinaryClient = true;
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
      this.analytics.ingestSnapshotDelta(snap);
    }
    const combinedMetaVersion = this.world.metaVersion * 100000 + roomsVersion;

    // 1. FULL 64Hz BINARY BROADCAST (encoded ONCE per room tick as an immutable slice safe for async ws.send queues!)
    if (hasBinaryClient) {
      let cachedMetaStr: string | null = null;
      const binBytes = encodeBinarySnapshot(snap, this.world.playerIdToSlot, true);
      for (const client of this.clients.values()) {
        if (!client.binary || !client.sendBinary) continue;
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
        if (client.binary && client.sendBinary) continue;
        if (client.sendRawJson) client.sendRawJson(jsonStr);
        else client.send({ type: 'snapshot', snapshot: snap });
      }
    }

    return snap;
  }
}

export class RoomManager {
  readonly rooms = new Map<string, GameRoom>();
  readonly scrimRooms = new Map<string, GameRoom>();
  readonly matchHistory = new MatchAnalyticsHistory(DEFAULT_HISTORY_LIMIT);
  private roomSeq = 1;
  private roomsVersion = 1;

  constructor(readonly maps: MapRepository, readonly maxPlayersPerRoom = 8) {
    this.createRoom(maps.getDefaultMapName(), 'ctf');
  }

  private readonly handleMatchComplete = (summary: MatchSummaryRecord): void => {
    this.matchHistory.push(summary);
  };

  listRecentMatches(limit?: number): RecentMatchRecord[] {
    const maxCap = this.matchHistory.maxEntries;
    const clamped =
      typeof limit === 'number' && Number.isFinite(limit)
        ? Math.max(1, Math.min(maxCap, Math.floor(limit)))
        : maxCap;
    const raw = this.matchHistory.list();
    const count = Math.min(clamped, raw.length);
    const out = new Array<RecentMatchRecord>(count);
    for (let i = 0; i < count; i++) {
      const summary = raw[i];
      out[i] = {
        ...summary,
        discordRecap: formatDiscordMatchRecap(summary),
      };
    }
    return out;
  }

  bumpRoomsVersion(): void {
    this.roomsVersion++;
  }

  createRoom(mapName: string, mode: GameMode): GameRoom {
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
      out.push(r.getSummary());
    }
    return out;
  }

  listSummariesForRoom(roomId?: string): RoomSummary[] {
    const out: RoomSummary[] = [];
    for (const r of this.rooms.values()) {
      if (r.isScrim && r.id !== roomId) continue;
      out.push(r.getSummary());
    }
    return out;
  }

  getTelemetry() {
    let activeRooms = 0;
    let humans = 0;
    let bots = 0;
    let activeProjectiles = 0;
    let activeGrenades = 0;
    let activeSmokeClouds = 0;
    for (const r of this.rooms.values()) {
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
      rooms: this.rooms.size,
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
    if (requestedRoomId) {
      const target = this.rooms.get(requestedRoomId);
      if (target && !target.isScrim && !target.isFullForHumans) {
        this.ensureWarmOverflowRoom(target.id);
        return target;
      }
    }

    const candidates = [...this.rooms.values()]
      .filter((r) => !r.isScrim && !r.isFullForHumans)
      .filter((r) => !requestedMap || r.world.map.name === requestedMap)
      .filter((r) => !validMode || r.world.mode === validMode)
      .sort((a, b) => b.humanCount - a.humanCount);

    let chosen = candidates[0];
    if (!chosen) {
      chosen = this.createRoom(requestedMap ?? this.maps.getDefaultMapName(), validMode ?? 'ctf');
    }

    this.ensureWarmOverflowRoom(chosen.id);
    this.roomsVersion++;
    return chosen;
  }

  ensureWarmOverflowRoom(protectRoomId?: string): void {
    const publicRooms = [...this.rooms.values()].filter((r) => !r.isScrim);
    const hasSpaciousRoom = publicRooms.some((r) => r.humanCount < this.maxPlayersPerRoom - 1);
    if (!hasSpaciousRoom && publicRooms.length < 16) {
      this.createRoom(this.maps.getDefaultMapName(), 'ctf');
    }
    if (publicRooms.length > 2) {
      const empties = publicRooms.filter((r) => r.humanCount === 0 && r.id !== protectRoomId);
      while (empties.length > 1) {
        const drop = empties.pop()!;
        this.rooms.delete(drop.id);
        this.roomsVersion++;
      }
    }
  }

  reapIdleScrims(nowMs = Date.now(), idleMs = SCRIM_IDLE_REAP_MS): number {
    let reaped = 0;
    for (const room of [...this.rooms.values()]) {
      if (
        room.isScrim &&
        room.humanCount === 0 &&
        room.emptySinceMs !== null &&
        nowMs - room.emptySinceMs >= idleMs
      ) {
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
    for (const room of this.rooms.values()) {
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
