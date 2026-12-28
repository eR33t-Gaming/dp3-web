import { BotDirector } from '@dp3/bots';
import {
  GameMode,
  GrenadeEvent,
  MatchWorld,
  PlayerInputPacket,
  RoomSettings,
  RoomSummary,
  SIM_TICK_RATE,
  ServerMessage,
  ShotEvent,
  SpectateMode,
  SplatEvent,
  WorldSnapshot,
  encodeBinarySnapshot,
} from '@dp3/sim';
import { MapRepository } from './mapRepo.js';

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
  world: MatchWorld;
  bots: BotDirector;
  readonly clients = new Map<string, ClientConnection>();
  private lastTickTimeMs = Date.now();
  private accumulatorMs = 0;

  constructor(
    id: string,
    name: string,
    private readonly maps: MapRepository,
    mapName: string,
    mode: GameMode,
    maxPlayers = 8,
  ) {
    this.id = id;
    this.name = name;
    this.maxPlayers = maxPlayers;
    const map = maps.getMap(mapName);
    this.world = new MatchWorld(id, name, map, mode);
    this.world.setMapPool(maps.listCatalog());
    this.bots = new BotDirector(this.world);
    this.rebalanceBots();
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

  /**
   * Always keeps the room alive at target roster size (e.g. 4v4 = 8, or 1v1/2v2 in duel):
   * - As humans join, bots retire cleanly one-for-one until pure humans.
   * - As humans leave, bots smoothly backfill so nobody plays an empty server!
   */
  rebalanceBots(): void {
    const targetTotal =
      this.world.mode === 'duel'
        ? Math.max(
            2,
            Math.min(
              4,
              this.clients.size <= 1
                ? 2
                : this.clients.size % 2 === 0
                  ? this.clients.size
                  : this.clients.size + 1,
            ),
          )
        : this.maxPlayers;

    while (this.world.players.size > targetTotal) {
      let t1 = 0;
      let t2 = 0;
      for (const p of this.world.players.values()) {
        if (p.team === 1) t1++;
        else t2++;
      }
      const heavier: 1 | 2 = t1 >= t2 ? 1 : 2;
      if (!this.world.retireOneBot(heavier)) break;
    }

    while (this.world.players.size < targetTotal) {
      const team = this.world.chooseBalancedTeam();
      const botId = `bot_${this.id}_${Math.random().toString(36).slice(2, 8)}`;
      this.world.addPlayer(botId, this.bots.nextBotCallsign(), true, team);
    }
  }

  addHuman(conn: ClientConnection, name: string): void {
    const team = this.world.chooseBalancedTeam();
    this.world.retireOneBot(team);
    conn.lastSentMetaVersion = 0;
    this.clients.set(conn.id, conn);
    this.world.addPlayer(conn.id, name, false, team);
    this.rebalanceBots();
  }

  removeHuman(playerId: string): void {
    this.clients.delete(playerId);
    this.world.removePlayer(playerId);
    this.rebalanceBots();
  }

  handleInput(playerId: string, input: PlayerInputPacket): void {
    this.world.applyHumanInput(playerId, input);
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
    return this.world.callVote(playerId, kind, value);
  }

  cycleSpectate(playerId: string, dir: 1 | -1 = 1): void {
    this.world.cycleSpectate(playerId, dir);
  }

  setSpectateMode(playerId: string, mode?: SpectateMode): void {
    this.world.setSpectateMode(playerId, mode);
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
      });
      if (c.binary) {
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
    const nextMap = this.maps.getMap(mapName);
    const nextMode = mode ?? this.world.mode;
    const prevSettings = { ...this.world.settings };
    const existingHumans = [...this.world.players.values()]
      .filter((p) => !p.isBot)
      .map((p) => ({ id: p.id, name: p.name, team: p.team }));

    this.world = new MatchWorld(this.id, this.name, nextMap, nextMode, prevSettings);
    this.world.setMapPool(this.maps.listCatalog());
    this.bots = new BotDirector(this.world);
    for (const h of existingHumans) {
      this.world.addPlayer(h.id, h.name, false, h.team);
    }
    for (const c of this.clients.values()) {
      c.lastSentMetaVersion = 0;
    }
    this.rebalanceBots();
  }

  stepRealTime(nowMs: number, allRooms: RoomSummary[], roomsVersion: number): WorldSnapshot | null {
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
    let stepped = false;

    while (this.accumulatorMs >= stepMs) {
      this.bots.updateBots();
      const { tickSplats, tickGrenadeEvents, tickShotEvents } = this.world.step();
      if (tickSplats.length > 0) accumulatedSplats.push(...tickSplats);
      if (tickGrenadeEvents.length > 0) accumulatedGrenadeEvents.push(...tickGrenadeEvents);
      if (tickShotEvents.length > 0) accumulatedShotEvents.push(...tickShotEvents);
      this.accumulatorMs -= stepMs;
      stepped = true;

      // Apply pending map rotation cleanly (from intermission vote or passed callvote)
      if (this.flushPendingMapRotation(allRooms)) {
        accumulatedSplats.length = 0;
        accumulatedGrenadeEvents.length = 0;
        accumulatedShotEvents.length = 0;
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
        accumulatedShotEvents.length > 0);
    if (!hasBinaryClient && !sendJsonThisTick) return null;

    const snap = this.world.buildSnapshot(
      allRooms,
      accumulatedSplats,
      accumulatedGrenadeEvents,
      accumulatedShotEvents,
    );
    const combinedMetaVersion = this.world.metaVersion * 100000 + roomsVersion;

    // 1. FULL 64Hz ZERO-GC BINARY BROADCAST (encoded ONCE for all binary clients in room!)
    if (hasBinaryClient) {
      let cachedMetaStr: string | null = null;
      const binBytes = encodeBinarySnapshot(snap, this.world.playerIdToSlot, false);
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
  private roomSeq = 1;
  private roomsVersion = 1;

  constructor(readonly maps: MapRepository, readonly maxPlayersPerRoom = 8) {
    this.createRoom(maps.getDefaultMapName(), 'ctf');
  }

  createRoom(mapName: string, mode: GameMode): GameRoom {
    const id = `room-${this.roomSeq}`;
    const label = `eR33t Live #${this.roomSeq}`;
    this.roomSeq++;
    const room = new GameRoom(id, label, this.maps, mapName, mode, this.maxPlayersPerRoom);
    this.rooms.set(id, room);
    this.roomsVersion++;
    return room;
  }

  listSummaries(): RoomSummary[] {
    return [...this.rooms.values()].map((r) => r.getSummary());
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
    if (requestedRoomId) {
      const target = this.rooms.get(requestedRoomId);
      if (target && !target.isFullForHumans) {
        this.ensureWarmOverflowRoom(target.id);
        return target;
      }
    }

    const candidates = [...this.rooms.values()]
      .filter((r) => !r.isFullForHumans)
      .filter((r) => !requestedMap || r.world.map.name === requestedMap)
      .filter((r) => !requestedMode || r.world.mode === requestedMode)
      .sort((a, b) => b.humanCount - a.humanCount);

    let chosen = candidates[0];
    if (!chosen) {
      chosen = this.createRoom(requestedMap ?? this.maps.getDefaultMapName(), requestedMode ?? 'ctf');
    }

    this.ensureWarmOverflowRoom(chosen.id);
    this.roomsVersion++;
    return chosen;
  }

  ensureWarmOverflowRoom(protectRoomId?: string): void {
    const rooms = [...this.rooms.values()];
    const hasSpaciousRoom = rooms.some((r) => r.humanCount < this.maxPlayersPerRoom - 1);
    if (!hasSpaciousRoom && rooms.length < 16) {
      this.createRoom(this.maps.getDefaultMapName(), 'ctf');
    }
    if (rooms.length > 2) {
      const empties = rooms.filter((r) => r.humanCount === 0 && r.id !== protectRoomId);
      while (empties.length > 1) {
        const drop = empties.pop()!;
        this.rooms.delete(drop.id);
        this.roomsVersion++;
      }
    }
  }

  tickAll(nowMs: number): void {
    const summaries = this.listSummaries();
    for (const room of this.rooms.values()) {
      room.stepRealTime(nowMs, summaries, this.roomsVersion);
    }
  }
}
