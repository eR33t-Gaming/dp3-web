import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { WebSocketServer, WebSocket, RawData } from 'ws';
import {
  ClientMessage,
  OP_BINARY_INPUT,
  OP_BINARY_PING,
  OP_CLIENT_PONG,
  PlayerInputPacket,
  SIM_TICK_RATE,
  ServerMessage,
  decodeBinaryInput,
  decodeBinaryPing,
  decodeClientPong,
  encodeBinaryPong,
  encodeBinarySnapshot,
  encodeServerPing,
  isGameMode,
  isSpectateMode,
  isTeamId,
  normalizeScrimSlug,
} from '@dp3/sim';
import { MapRepository } from './mapRepo.js';
import { ClientConnection, GameRoom, RoomManager } from './roomManager.js';
import { PrecisionTicker } from './ticker.js';

const PORT = Number(process.env.DP3_PORT ?? 27950);
const HOST = process.env.DP3_HOST ?? '127.0.0.1';

const MIME_MAP: Record<string, string> = {
  '.bsp': 'application/octet-stream',
  '.tga': 'application/octet-stream',
  '.wal': 'application/octet-stream',
  '.mat': 'text/plain; charset=utf-8',
  '.cfg': 'text/plain; charset=utf-8',
  '.ent': 'text/plain; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
};

function toUint8Array(raw: RawData): Uint8Array {
  if (raw instanceof Buffer) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (raw instanceof ArrayBuffer) {
    return new Uint8Array(raw);
  }
  if (Array.isArray(raw)) {
    const merged = Buffer.concat(raw);
    return new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength);
  }
  return new Uint8Array(0);
}

export function createDp3Server(opts?: { pballDir?: string; maxPlayersPerRoom?: number }) {
  const startedAtMs = Date.now();
  const maps = new MapRepository(opts?.pballDir);
  const manager = new RoomManager(maps, opts?.maxPlayersPerRoom ?? 8);

  const ticker = new PrecisionTicker(SIM_TICK_RATE, (nowMs) => {
    manager.tickAll(nowMs);
  });

  const httpServer = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (url.pathname === '/api/health') {
      const nowMs = Date.now();
      const mem = process.memoryUsage();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          service: 'dp3-web',
          serverTimeMs: nowMs,
          uptimeSec: Math.round((nowMs - startedAtMs) / 1000),
          tickRate: SIM_TICK_RATE,
          binaryProtocol: true,
          ticker: ticker.getMetrics(),
          totals: manager.getTelemetry(),
          pballMounted: Boolean(maps.pballDir),
          defaultMap: maps.getDefaultMapName(),
          mapCount: maps.listCatalog().length,
          memoryMb: {
            rss: Math.round((mem.rss / 1048576) * 10) / 10,
            heapUsed: Math.round((mem.heapUsed / 1048576) * 10) / 10,
          },
          rooms: manager.listSummaries(),
        }),
      );
      return;
    }

    if (url.pathname === '/api/rooms') {
      const nowMs = Date.now();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          serverTimeMs: nowMs,
          uptimeSec: Math.round((nowMs - startedAtMs) / 1000),
          tickRate: SIM_TICK_RATE,
          binaryProtocol: true,
          totals: manager.getTelemetry(),
          ticker: ticker.getMetrics(),
          rooms: manager.listSummaries(),
        }),
      );
      return;
    }

    if (url.pathname === '/api/maps') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ maps: maps.listCatalog(), pballMounted: Boolean(maps.pballDir) }));
      return;
    }

    if (url.pathname === '/api/demos') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ demos: maps.listDemos(), pballMounted: Boolean(maps.pballDir) }));
      return;
    }

    if (url.pathname === '/api/matches/recent') {
      const rawLimit = url.searchParams.get('limit');
      let parsedLimit: number | undefined;
      if (rawLimit !== null && rawLimit.trim() !== '') {
        const num = Number(rawLimit);
        if (Number.isFinite(num)) {
          parsedLimit = Math.max(1, Math.min(25, Math.floor(num)));
        }
      }
      const matches = manager.listRecentMatches(parsedLimit);
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      });
      res.end(
        JSON.stringify({
          ok: true,
          matches,
          count: matches.length,
        }),
      );
      return;
    }

    if (url.pathname.startsWith('/api/scrim/')) {
      const rawSegment = url.pathname.slice('/api/scrim/'.length);
      let decoded = rawSegment;
      try {
        decoded = decodeURIComponent(rawSegment);
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid scrim slug' }));
        return;
      }
      const slug = normalizeScrimSlug(decoded);
      if (!slug) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid scrim slug' }));
        return;
      }
      const room = manager.getScrimRoom(slug);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          exists: Boolean(room),
          slug,
          room: room ? room.getSummary() : null,
        }),
      );
      return;
    }

    // Read-only stream of DP2 maps / DP3 remastered PBR textures / skies / sounds / models / demos
    if (url.pathname.startsWith('/assets/pball/')) {
      const rel = url.pathname.slice('/assets/pball/'.length);
      const full = maps.resolveSafeAssetPath(rel);
      if (!full) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Asset not found');
        return;
      }
      const ext = path.extname(full).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_MAP[ext] ?? 'application/octet-stream',
        'Cache-Control': 'public, max-age=3600',
      });
      fs.createReadStream(full).pipe(res);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  const wss = new WebSocketServer({ server: httpServer, path: '/ws', perMessageDeflate: false });
  let nextClientSeq = 1;
  const scratchInput: PlayerInputPacket = {
    seq: 0,
    dtMs: 16,
    forward: 0,
    right: 0,
    yaw: 0,
    pitch: 0,
    jump: false,
    crouch: false,
    fire: false,
    throwGrenade: false,
    throwSmoke: false,
  };

  wss.on('connection', (ws: WebSocket) => {
    const playerId = `p_${nextClientSeq++}_${Math.random().toString(36).slice(2, 6)}`;
    let currentRoom: GameRoom | null = null;
    let displayName = `Player${nextClientSeq}`;
    let nextPingNonce = 1;
    const pendingPings = new Map<number, number>();
    let serverPingTimer: NodeJS.Timeout | null = null;
    let serverWarmupPingTimer: NodeJS.Timeout | null = null;

    const conn: ClientConnection = {
      id: playerId,
      binary: false,
      lastSentMetaVersion: 0,
      send(msg: ServerMessage) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(msg));
        }
      },
      sendRawJson(jsonStr: string) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(jsonStr);
        }
      },
      sendBinary(bytes: Uint8Array) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(bytes, { binary: true });
        }
      },
    };

    const clearPingTimers = () => {
      if (serverPingTimer) {
        clearInterval(serverPingTimer);
        serverPingTimer = null;
      }
      if (serverWarmupPingTimer) {
        clearTimeout(serverWarmupPingTimer);
        serverWarmupPingTimer = null;
      }
      pendingPings.clear();
    };

    const sendServerPingChallenge = () => {
      if (!currentRoom || ws.readyState !== WebSocket.OPEN) return;
      const nonce = nextPingNonce++;
      if (nextPingNonce > 0x7fffffff) nextPingNonce = 1;
      if (pendingPings.size >= 16) {
        const oldestKey = pendingPings.keys().next().value;
        if (oldestKey !== undefined) pendingPings.delete(oldestKey);
      }
      pendingPings.set(nonce, performance.now());
      const serverTimeMs = currentRoom.world.serverTimeMs;
      if (conn.binary && conn.sendBinary) {
        conn.sendBinary(encodeServerPing(nonce, serverTimeMs));
      } else {
        conn.send({ type: 'server_ping', nonce, serverTimeMs });
      }
    };

    const handleServerPong = (nonce: number) => {
      if (!currentRoom) return;
      const sentAt = pendingPings.get(nonce);
      if (sentAt === undefined) return;
      pendingPings.delete(nonce);
      const rttMs = Math.max(0, performance.now() - sentAt);
      currentRoom.world.updatePlayerPing(playerId, rttMs);
    };

    const startServerPingLoop = () => {
      clearPingTimers();
      sendServerPingChallenge();
      serverWarmupPingTimer = setTimeout(() => {
        serverWarmupPingTimer = null;
        sendServerPingChallenge();
      }, 250);
      serverPingTimer = setInterval(() => {
        sendServerPingChallenge();
      }, 1500);
    };

    const sendWelcome = (room: GameRoom, includeMeta = false) => {
      const summaries = manager.listSummariesForRoom(room.id);
      const scrim = room.world.scrim
        ? {
            ...room.world.scrim,
            readyPlayerIds: [...room.world.scrim.readyPlayerIds],
          }
        : undefined;
      conn.send({
        type: 'welcome',
        playerId,
        roomId: room.id,
        mapName: room.world.map.name,
        mapSource: room.world.map.source,
        tickRate: SIM_TICK_RATE,
        binaryEnabled: conn.binary,
        settings: { ...room.world.settings },
        maps: maps.listCatalog(),
        rooms: summaries,
        ...(scrim ? { scrim } : {}),
      });
      if (conn.binary) {
        conn.send(room.world.buildMetaMessage(summaries));
        const snap = room.world.buildSnapshot(summaries, []);
        conn.sendBinary?.(encodeBinarySnapshot(snap, room.world.playerIdToSlot, true));
      } else {
        if (includeMeta || room.isScrim) {
          conn.send(room.world.buildMetaMessage(summaries));
        }
        const snap = room.world.buildSnapshot(summaries, []);
        conn.send({ type: 'snapshot', snapshot: snap });
      }
    };

    const broadcastMetaToOthers = (room: GameRoom) => {
      if (room.clients.size <= 1) return;
      const summaries = manager.listSummariesForRoom(room.id);
      const metaMsg = room.world.buildMetaMessage(summaries);
      const metaStr = JSON.stringify(metaMsg);
      for (const other of room.clients.values()) {
        if (other.id === playerId) continue;
        if (other.sendRawJson) other.sendRawJson(metaStr);
        else other.send(metaMsg);
      }
    };

    const leaveCurrentRoom = () => {
      if (!currentRoom) return;
      const prevRoom = currentRoom;
      currentRoom = null;
      prevRoom.removeHuman(playerId);
      if (prevRoom.isScrim) {
        if (prevRoom.clients.size > 0) {
          prevRoom.broadcastMeta(manager.listSummariesForRoom(prevRoom.id));
        }
      } else {
        manager.ensureWarmOverflowRoom();
      }
      manager.bumpRoomsVersion();
    };

    ws.on('message', (raw, isBinary) => {
      // Zero-GC Binary Fast Path (20B input, 9B server-ping/client-pong, 11B client-ping)
      if (isBinary) {
        const bytes = toUint8Array(raw);
        if (bytes.byteLength < 1) return;
        const op = bytes[0];
        if (op === OP_BINARY_INPUT && bytes.byteLength >= 20 && currentRoom) {
          conn.binary = true;
          decodeBinaryInput(bytes, scratchInput);
          currentRoom.handleInput(playerId, scratchInput);
        } else if (op === OP_BINARY_PING && bytes.byteLength >= 9) {
          // Echo client-side display ping ONLY — never trust client-self-reported RTT for SimPlayer.pingMs!
          const { clientTimeMs } = decodeBinaryPing(bytes);
          const serverTimeMs = currentRoom ? currentRoom.world.serverTimeMs : Date.now();
          conn.sendBinary?.(encodeBinaryPong(clientTimeMs, serverTimeMs));
        } else if (op === OP_CLIENT_PONG && bytes.byteLength >= 5) {
          const { nonce } = decodeClientPong(bytes);
          handleServerPong(nonce);
        }
        return;
      }

      let msg: ClientMessage;
      try {
        msg = JSON.parse(String(raw)) as ClientMessage;
      } catch {
        return;
      }

      if (msg.type === 'ping') {
        // Echo client-side display ping ONLY — authoritative RTT is strictly server-measured!
        conn.send({
          type: 'pong',
          clientTimeMs: msg.clientTimeMs,
          serverTimeMs: currentRoom ? currentRoom.world.serverTimeMs : Date.now(),
        });
        return;
      }

      if (msg.type === 'server_pong') {
        if (typeof msg.nonce === 'number') {
          handleServerPong(msg.nonce);
        }
        return;
      }

      if (msg.type === 'leave_room') {
        clearPingTimers();
        leaveCurrentRoom();
        return;
      }

      if (msg.type === 'create_scrim') {
        let validatedSlug: string | undefined;
        if (msg.slug !== undefined) {
          const normalized = normalizeScrimSlug(msg.slug);
          if (!normalized) {
            conn.send({
              type: 'error',
              message: 'Invalid scrim slug (use 2-32 lowercase letters, numbers, or hyphens).',
            });
            return;
          }
          validatedSlug = normalized;
          const existing = manager.getScrimRoom(validatedSlug);
          if (existing && existing !== currentRoom && existing.isFullForHumans) {
            conn.send({ type: 'error', message: 'Scrim room is full.' });
            return;
          }
        }
        leaveCurrentRoom();
        const requestedMode = isGameMode(msg.mode) ? msg.mode : undefined;
        const { room } = manager.createOrJoinScrim(
          validatedSlug,
          msg.mapName,
          requestedMode,
          msg.botsEnabled,
        );
        currentRoom = room;
        room.addHuman(conn, displayName);
        sendWelcome(room, true);
        broadcastMetaToOthers(room);
        startServerPingLoop();
        return;
      }

      if (msg.type === 'join') {
        let scrimSlug: string | undefined;
        if (msg.scrimSlug !== undefined) {
          const normalized = normalizeScrimSlug(msg.scrimSlug);
          if (!normalized) {
            conn.send({
              type: 'error',
              message: 'Invalid scrim slug (use 2-32 lowercase letters, numbers, or hyphens).',
            });
            return;
          }
          scrimSlug = normalized;
          const existing = manager.getScrimRoom(scrimSlug);
          if (existing && existing !== currentRoom && existing.isFullForHumans) {
            conn.send({ type: 'error', message: 'Scrim room is full.' });
            return;
          }
        }
        leaveCurrentRoom();
        displayName = (msg.name || displayName).trim().slice(0, 20) || 'Player';
        conn.binary = Boolean(msg.binary);
        const requestedMode = isGameMode(msg.mode) ? msg.mode : undefined;
        let room: GameRoom;
        if (scrimSlug !== undefined) {
          room = manager.createOrJoinScrim(scrimSlug, msg.mapName, requestedMode).room;
        } else if (msg.createNew) {
          room = manager.createRoom(
            msg.mapName || maps.getDefaultMapName(),
            requestedMode ?? 'ctf',
          );
        } else {
          room = manager.assignRoomForJoin(msg.roomId, msg.mapName, requestedMode);
        }
        currentRoom = room;
        room.addHuman(conn, displayName);
        if (msg.spectate === true) {
          room.joinTeam(playerId, 0);
          room.setSpectateMode(playerId, 'auto');
        }
        if (!room.isScrim) {
          manager.ensureWarmOverflowRoom(room.id);
        }
        sendWelcome(room, msg.spectate === true);
        if (room.isScrim || msg.spectate === true) {
          broadcastMetaToOthers(room);
        }
        startServerPingLoop();
        return;
      }

      if (!currentRoom) return;

      if (msg.type === 'input') {
        currentRoom.handleInput(playerId, msg.input);
      } else if (msg.type === 'chat') {
        if ((msg.scope === 'all' || msg.scope === 'team') && typeof msg.text === 'string') {
          currentRoom.handleChat(playerId, msg.scope, msg.text);
        }
      } else if (msg.type === 'join_team') {
        if (msg.team === 0 || msg.team === 'auto' || isTeamId(msg.team)) {
          if (currentRoom.joinTeam(playerId, msg.team)) {
            currentRoom.broadcastMeta(manager.listSummariesForRoom(currentRoom.id));
          }
        }
      } else if (msg.type === 'drop_item') {
        if (
          msg.kind === 'gun' ||
          msg.kind === 'flag' ||
          msg.kind === 'co2' ||
          msg.kind === 'hopper' ||
          msg.kind === 'barrel'
        ) {
          currentRoom.dropItem(playerId, msg.kind);
        }
      } else if (msg.type === 'empty_co2') {
        currentRoom.emptyCo2(playerId);
      } else if (msg.type === 'switch_marker') {
        const p = currentRoom.world.players.get(playerId);
        if (p) currentRoom.world.selectMarker(p, msg.marker);
      } else if (msg.type === 'switch_team') {
        currentRoom.switchTeam(playerId);
        currentRoom.broadcastMeta(manager.listSummariesForRoom(currentRoom.id));
      } else if (msg.type === 'scrim_ready') {
        const res = currentRoom.setScrimReady(playerId, Boolean(msg.ready));
        if (!res.ok) {
          conn.send({ type: 'error', message: res.error ?? 'Unable to update scrim ready state.' });
        } else {
          manager.bumpRoomsVersion();
          currentRoom.broadcastMeta(manager.listSummariesForRoom(currentRoom.id));
        }
      } else if (msg.type === 'scrim_config') {
        const res = currentRoom.updateScrimConfig(playerId, {
          botsEnabled: typeof msg.botsEnabled === 'boolean' ? msg.botsEnabled : undefined,
          teamsLocked: typeof msg.teamsLocked === 'boolean' ? msg.teamsLocked : undefined,
          readyRequired: typeof msg.readyRequired === 'boolean' ? msg.readyRequired : undefined,
          halftimeAtScore: typeof msg.halftimeAtScore === 'number' ? msg.halftimeAtScore : undefined,
          swapSides: typeof msg.swapSides === 'boolean' ? msg.swapSides : undefined,
          startNow: typeof msg.startNow === 'boolean' ? msg.startNow : undefined,
          resetWarmup: typeof msg.resetWarmup === 'boolean' ? msg.resetWarmup : undefined,
        });
        if (!res.ok) {
          conn.send({
            type: 'error',
            message: res.error ?? 'Only the scrim host can change scrim settings.',
          });
        } else {
          manager.bumpRoomsVersion();
          currentRoom.broadcastMeta(manager.listSummariesForRoom(currentRoom.id));
        }
      } else if (msg.type === 'spectate_cycle') {
        currentRoom.cycleSpectate(playerId, msg.dir === -1 ? -1 : 1);
      } else if (msg.type === 'spectate_mode') {
        currentRoom.setSpectateMode(playerId, isSpectateMode(msg.mode) ? msg.mode : undefined);
        currentRoom.broadcastMeta(manager.listSummariesForRoom(currentRoom.id));
      } else if (msg.type === 'cast_vote') {
        if (currentRoom.castVote(playerId, msg)) {
          const summaries = manager.listSummariesForRoom(currentRoom.id);
          if (currentRoom.flushPendingMapRotation(summaries)) {
            manager.bumpRoomsVersion();
          } else {
            currentRoom.broadcastMeta(summaries);
          }
        }
      } else if (msg.type === 'callvote') {
        if (
          (msg.kind === 'map' || msg.kind === 'mode' || msg.kind === 'preset') &&
          typeof msg.value === 'string' &&
          (msg.kind !== 'mode' || isGameMode(msg.value.trim().toLowerCase())) &&
          currentRoom.callVote(playerId, msg.kind, msg.value)
        ) {
          const summaries = manager.listSummariesForRoom(currentRoom.id);
          if (currentRoom.flushPendingMapRotation(summaries)) {
            manager.bumpRoomsVersion();
          } else {
            currentRoom.broadcastMeta(summaries);
          }
        }
      } else if (msg.type === 'update_settings') {
        currentRoom.updateSettings(msg.settings);
        currentRoom.broadcastMeta(manager.listSummariesForRoom(currentRoom.id));
      } else if (msg.type === 'switch_map') {
        const nextMode = isGameMode(msg.mode) ? msg.mode : undefined;
        currentRoom.switchMap(msg.mapName, nextMode);
        manager.bumpRoomsVersion();
        currentRoom.broadcastMapSwitch(manager.listSummariesForRoom(currentRoom.id));
      } else if (msg.type === 'create_room') {
        leaveCurrentRoom();
        const createdMode = isGameMode(msg.mode) ? msg.mode : 'ctf';
        const created = manager.createRoom(msg.mapName || maps.getDefaultMapName(), createdMode);
        currentRoom = created;
        created.addHuman(conn, displayName);
        sendWelcome(created);
        startServerPingLoop();
      }
    });

    ws.on('close', () => {
      clearPingTimers();
      leaveCurrentRoom();
    });
  });

  ticker.start();

  return {
    httpServer,
    wss,
    manager,
    maps,
    ticker,
    close(): Promise<void> {
      ticker.stop();
      wss.close();
      return new Promise((resolve) => httpServer.close(() => resolve()));
    },
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).endsWith(path.join('apps', 'server', 'src', 'index.ts'));
if (isMain) {
  const srv = createDp3Server();
  srv.httpServer.listen(PORT, HOST, () => {
    const pballInfo = srv.maps.pballDir
      ? `mounted read-only from ${srv.maps.pballDir} (${srv.maps.listCatalog().length} featured maps)`
      : 'standalone clean-room mode (builtin_speedball)';
    console.log(`[DP3-Web Server] 64Hz precision hrtime server listening on http://${HOST}:${PORT}`);
    console.log(`[DP3-Web Server] Binary zero-GC wire protocol enabled (JSON fallback active)`);
    console.log(`[DP3-Web Server] DP2 assets: ${pballInfo}`);
  });
}
