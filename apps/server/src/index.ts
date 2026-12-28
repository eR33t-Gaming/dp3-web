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

    const sendWelcome = (room: GameRoom) => {
      const summaries = manager.listSummaries();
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
      });
      if (conn.binary) {
        conn.send(room.world.buildMetaMessage(summaries));
        const snap = room.world.buildSnapshot(summaries, []);
        conn.sendBinary?.(encodeBinarySnapshot(snap, room.world.playerIdToSlot, true));
      } else {
        const snap = room.world.buildSnapshot(summaries, []);
        conn.send({ type: 'snapshot', snapshot: snap });
      }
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

      if (msg.type === 'join') {
        if (currentRoom) currentRoom.removeHuman(playerId);
        displayName = (msg.name || displayName).trim().slice(0, 20) || 'Player';
        conn.binary = Boolean(msg.binary);
        const requestedMode = isGameMode(msg.mode) ? msg.mode : undefined;
        const room = manager.assignRoomForJoin(msg.roomId, msg.mapName, requestedMode);
        currentRoom = room;
        room.addHuman(conn, displayName);
        manager.ensureWarmOverflowRoom();
        sendWelcome(room);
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
            currentRoom.broadcastMeta(manager.listSummaries());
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
        currentRoom.broadcastMeta(manager.listSummaries());
      } else if (msg.type === 'spectate_cycle') {
        currentRoom.cycleSpectate(playerId, msg.dir === -1 ? -1 : 1);
      } else if (msg.type === 'spectate_mode') {
        currentRoom.setSpectateMode(playerId, isSpectateMode(msg.mode) ? msg.mode : undefined);
      } else if (msg.type === 'cast_vote') {
        if (currentRoom.castVote(playerId, msg)) {
          const summaries = manager.listSummaries();
          if (!currentRoom.flushPendingMapRotation(summaries)) {
            currentRoom.broadcastMeta(summaries);
          }
        }
      } else if (msg.type === 'callvote') {
        if (
          (msg.kind === 'map' || msg.kind === 'mode' || msg.kind === 'preset') &&
          typeof msg.value === 'string' &&
          currentRoom.callVote(playerId, msg.kind, msg.value)
        ) {
          const summaries = manager.listSummaries();
          if (!currentRoom.flushPendingMapRotation(summaries)) {
            currentRoom.broadcastMeta(summaries);
          }
        }
      } else if (msg.type === 'update_settings') {
        currentRoom.updateSettings(msg.settings);
        currentRoom.broadcastMeta(manager.listSummaries());
      } else if (msg.type === 'switch_map') {
        const nextMode = isGameMode(msg.mode) ? msg.mode : undefined;
        currentRoom.switchMap(msg.mapName, nextMode);
        currentRoom.broadcastMapSwitch(manager.listSummaries());
      } else if (msg.type === 'create_room') {
        currentRoom.removeHuman(playerId);
        const createdMode = isGameMode(msg.mode) ? msg.mode : 'ctf';
        const created = manager.createRoom(msg.mapName, createdMode);
        currentRoom = created;
        created.addHuman(conn, displayName);
        sendWelcome(created);
        startServerPingLoop();
      }
    });

    ws.on('close', () => {
      clearPingTimers();
      if (currentRoom) {
        currentRoom.removeHuman(playerId);
        manager.ensureWarmOverflowRoom();
      }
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
