import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { WebSocketServer, WebSocket, RawData } from 'ws';
import {
  ClientMessage,
  MARKER_PROFILES,
  MarkerId,
  OP_BINARY_INPUT,
  OP_BINARY_PING,
  OP_CLIENT_PONG,
  OP_TEAM_VOICE,
  PlayerInputPacket,
  SIM_TICK_RATE,
  ServerMessage,
  decodeBinaryInput,
  decodeBinaryPing,
  decodeClientPong,
  encodeBinaryPong,
  encodeBinarySnapshot,
  encodeServerPing,
  isBotSkillPreset,
  isGameMode,
  isSpectateMode,
  isTeamId,
  normalizeMarkerHand,
  normalizeScrimSlug,
} from '@dp3/sim';
import { pickupRecapV2 } from './medalHighlights.js';
import { MapRepository } from './mapRepo.js';
import {
  DEFAULT_LEADERBOARD_LIMIT,
  DEFAULT_STATS_MAP_LIMIT,
  MAX_LEADERBOARD_LIMIT,
  MAX_STATS_MAP_LIMIT,
} from './matchAnalytics.js';
import {
  MAX_PERSISTED_MATCHES,
  MatchHistoryStore,
  type MatchHistoryStoreOptions,
} from './matchStore.js';
import { ClientConnection, GameRoom, RoomManager } from './roomManager.js';
import { PrecisionTicker } from './ticker.js';
import { IdentityError, PlayerIdentity, type IdentityOptions, readSession } from './playerIdentity.js';
import { configuredIdentity, identityApi, listenForAlex, sameSite } from './identityApi.js';
import { CareerStore } from './careerStore.js';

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

const SWITCH_MAP_BURST_DEBOUNCE_MS = 150;
const CALLVOTE_BURST_DEBOUNCE_MS = 150;
const MATCH_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const LEADERBOARD_MAP_RE = /^[a-zA-Z0-9_-]{1,64}$/;

function extractRawPathname(rawUrl: string | undefined): string {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) return '/';
  let pathPart = rawUrl.split(/[?#]/, 1)[0] ?? '/';
  if (pathPart.startsWith('http://') || pathPart.startsWith('https://')) {
    const schemeEnd = pathPart.indexOf('://');
    const slashIdx = pathPart.indexOf('/', schemeEnd + 3);
    pathPart = slashIdx >= 0 ? pathPart.slice(slashIdx) : '/';
  }
  return pathPart || '/';
}

function isValidMarkerId(value: unknown): value is MarkerId {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(MARKER_PROFILES, value);
}

function clampFinite(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return value < min ? min : value > max ? max : value;
}

export interface CreateDp3ServerOptions {
  identity?: IdentityOptions;
  pballDir?: string;
  maxPlayersPerRoom?: number;
  dataDir?: string | null;
  matchStoreFilePath?: string | null;
  enablePersistence?: boolean;
}

export function createDp3Server(opts?: CreateDp3ServerOptions) {
  const startedAtMs = Date.now();
  const identity = opts?.identity ? new PlayerIdentity(opts.identity) : undefined;
  const maps = new MapRepository(opts?.pballDir);
  const storeOpts: MatchHistoryStoreOptions = {
    ...(opts?.dataDir !== undefined ? { dataDir: opts.dataDir } : {}),
    ...(opts?.matchStoreFilePath !== undefined ? { filePath: opts.matchStoreFilePath } : {}),
    ...(opts?.enablePersistence !== undefined ? { enablePersistence: opts.enablePersistence } : {}),
  };
  const matchStore = new MatchHistoryStore(storeOpts);
  const careers = identity ? new CareerStore(identity) : undefined;
  const manager = new RoomManager(maps, opts?.maxPlayersPerRoom ?? 8, matchStore, careers);
  const activeConnections = new Set<() => void>();
  let closing = false;
  let closePromise: Promise<void> | null = null;

  const ticker = new PrecisionTicker(SIM_TICK_RATE, (nowMs) => {
    manager.tickAll(nowMs);
  });

  const httpServer = http.createServer((req, res) => {
    try {
      let url: URL;
      try {
        const rawHost =
          typeof req.headers.host === 'string' && req.headers.host.trim()
            ? req.headers.host.trim()
            : 'localhost';
        url = new URL(req.url ?? '/', `http://${rawHost}`);
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Malformed request URL' }));
        return;
      }

      // Private responses must stay out of the public, cross-origin telemetry routes.
      if (url.pathname === '/api/identity' || url.pathname.startsWith('/api/identity/')) {
        void identityApi(req, res, identity);
        return;
      }
      if (url.pathname.startsWith('/api/players/')) {
        res.setHeader('Cache-Control', 'no-store, private');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
        if (req.method !== 'GET') {
          res.writeHead(405, { Allow: 'GET' });
          return res.end(JSON.stringify({ error: 'Read only' }));
        }
        const slug = url.pathname.slice('/api/players/'.length);
        let name = '';
        try { if (slug.length <= 54 && !slug.includes('/')) name = decodeURIComponent(slug); }
        catch { /* Malformed URL. Treat it like an unknown name. */ }
        const viewer = identity && sameSite(req, identity, false) ? identity.account(readSession(req.headers.cookie)) : undefined;
        const profile = careers?.profile(name, matchStore, viewer);
        res.writeHead(profile ? 200 : 404);
        return res.end(JSON.stringify(profile ?? { error: 'No public matches for this callsign.' }));
      }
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

      if (url.pathname === '/api/live-status') {
        const nowMs = Date.now();
        const status = manager.getLiveStatus({
          serverTimeMs: nowMs,
          uptimeSec: Math.max(0, Math.round((nowMs - startedAtMs) / 1000)),
        });
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify(status));
        return;
      }

      if (url.pathname === '/api/stats/summary') {
        const rawMapLimit = url.searchParams.get('mapLimit');
        let mapLimit = DEFAULT_STATS_MAP_LIMIT;
        if (rawMapLimit !== null && rawMapLimit.trim() !== '') {
          const num = Number(rawMapLimit);
          if (Number.isFinite(num)) {
            mapLimit = Math.max(1, Math.min(MAX_STATS_MAP_LIMIT, Math.floor(num)));
          }
        }
        const summary = manager.getServerStatsSummary({
          mapLimit,
          includeBots: false,
        });
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify(summary));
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

      const rawPathname = extractRawPathname(req.url);

      if (rawPathname === '/api/matches/recent' && url.pathname === '/api/matches/recent') {
        const rawLimit = url.searchParams.get('limit');
        let parsedLimit: number | undefined;
        if (rawLimit !== null && rawLimit.trim() !== '') {
          const num = Number(rawLimit);
          if (Number.isFinite(num)) {
            parsedLimit = Math.max(1, Math.min(MAX_PERSISTED_MATCHES, Math.floor(num)));
          }
        }
        const recent = manager.listRecentMatches(parsedLimit);
        const matches = req.headers['user-agent'] === 'AlexAI-DP3-Pickup/2.0'
          ? recent.map(pickupRecapV2) : recent;
        res.setHeader('Vary', 'User-Agent');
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

      if (rawPathname.startsWith('/api/matches/')) {
        const rawSegment = rawPathname.slice('/api/matches/'.length);
        let matchId = '';
        try {
          matchId = decodeURIComponent(rawSegment);
        } catch {
          res.writeHead(400, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
          });
          res.end(JSON.stringify({ ok: false, error: 'Invalid match ID' }));
          return;
        }

        if (
          !matchId ||
          matchId === '.' ||
          matchId === '..' ||
          matchId.includes('..') ||
          !MATCH_ID_RE.test(matchId)
        ) {
          res.writeHead(400, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
          });
          res.end(JSON.stringify({ ok: false, error: 'Invalid match ID' }));
          return;
        }

        const match = manager.getMatchById(matchId);
        if (!match) {
          res.writeHead(404, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
          });
          res.end(JSON.stringify({ ok: false, error: 'Match not found' }));
          return;
        }

        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify({ ok: true, match }));
        return;
      }

      if (url.pathname === '/api/leaderboard') {
        const rawLimit = url.searchParams.get('limit');
        let limit = DEFAULT_LEADERBOARD_LIMIT;
        if (rawLimit !== null && rawLimit.trim() !== '') {
          const num = Number(rawLimit);
          if (Number.isFinite(num)) {
            limit = Math.max(1, Math.min(MAX_LEADERBOARD_LIMIT, Math.floor(num)));
          }
        }

        const rawMap = url.searchParams.get('map');
        let mapName: string | undefined;
        if (rawMap !== null) {
          const trimmedMap = rawMap.trim();
          if (trimmedMap.length > 0) {
            if (!LEADERBOARD_MAP_RE.test(trimmedMap)) {
              res.writeHead(400, {
                'Content-Type': 'application/json',
                'Cache-Control': 'no-store',
              });
              res.end(JSON.stringify({ ok: false, error: 'Invalid map filter' }));
              return;
            }
            mapName = trimmedMap;
          }
        }

        const leaderboard = manager.getArenaLeaderboard({
          limit,
          ...(mapName ? { mapName } : {}),
          includeBots: false,
        });
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        });
        // Consumers can withhold rankings from older servers that included scrims.
        res.end(JSON.stringify({ ...leaderboard, publicOnly: true }));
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
        const stream = fs.createReadStream(full);
        stream.on('error', () => {
          if (!res.headersSent) {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
          }
          if (!res.writableEnded) {
            res.end('Asset not found');
          }
        });
        res.on('close', () => {
          if (!stream.destroyed) stream.destroy();
        });
        stream.pipe(res);
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
    } catch (err) {
      console.error('[DP3][HttpHandlerError]', err);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
      }
      if (!res.writableEnded) {
        res.end(JSON.stringify({ ok: false, error: 'Internal server error' }));
      }
    }
  });

  httpServer.once('close', () => careers?.close());
  const wss = new WebSocketServer({
    server: httpServer, path: '/ws', perMessageDeflate: false,
    verifyClient: ({ req }: { req: http.IncomingMessage }) => {
      // Non-browser guests can connect without a cookie. Reject cross-site handshakes.
      if (!identity || (!req.headers.origin && !req.headers.cookie)) return true;
      return sameSite(req, identity, true);
    },
  });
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

  wss.on('connection', (ws: WebSocket, req: http.IncomingMessage) => {
    if (closing) {
      try {
        ws.terminate();
      } catch {
        // Ignore termination error while closing
      }
      return;
    }

    const newPlayerId = () => `p_${nextClientSeq++}_${Math.random().toString(36).slice(2, 6)}`;
    let playerId = newPlayerId();
    const session = identity ? readSession(req.headers.cookie) : undefined;
    let account: string | undefined;
    let rejoinTicket: string | undefined;
    let joinedBefore = false;
    let currentRoom: GameRoom | null = null;
    let displayName = `Player${nextClientSeq}`;
    let nextPingNonce = 1;
    const pendingPings = new Map<number, number>();
    let serverPingTimer: NodeJS.Timeout | null = null;
    let serverWarmupPingTimer: NodeJS.Timeout | null = null;
    let cleanedUp = false;
    let lastSwitchKey = '';
    let lastSwitchAtMs = 0;
    let lastCallvoteKey = '';
    let lastCallvoteAtMs = 0;

    const conn: ClientConnection = {
      id: playerId,
      binary: false,
      lastSentMetaVersion: 0,
      send(msg: ServerMessage) {
        if (!cleanedUp && ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(JSON.stringify(msg));
          } catch {
            // Socket closed mid-send; close/error handler will clean up
          }
        }
      },
      sendRawJson(jsonStr: string) {
        if (!cleanedUp && ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(jsonStr);
          } catch {
            // Socket closed mid-send; close/error handler will clean up
          }
        }
      },
      sendBinary(bytes: Uint8Array) {
        if (!cleanedUp && ws.readyState === WebSocket.OPEN) {
          // Never add voice to a growing snapshot queue.
          if (bytes[0] === OP_TEAM_VOICE && ws.bufferedAmount > 8192) return;
          try {
            ws.send(bytes, { binary: true });
          } catch {
            // Socket closed mid-send; close/error handler will clean up
          }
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
      if (cleanedUp || closing || !currentRoom || ws.readyState !== WebSocket.OPEN) return;
      if (identity) {
        try {
          if (identity.resolve(session, displayName).account !== account) throw new IdentityError(401, 'Sign in again.');
        } catch {
          // Recheck expiry, sign-out and new reservations even on an open socket.
          ws.close(1008, 'Identity changed');
          return;
        }
      }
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
      if (cleanedUp || !currentRoom) return;
      const sentAt = pendingPings.get(nonce);
      if (sentAt === undefined) return;
      pendingPings.delete(nonce);
      const rttMs = Math.max(0, performance.now() - sentAt);
      currentRoom.world.updatePlayerPing(playerId, rttMs);
    };

    const startServerPingLoop = () => {
      clearPingTimers();
      if (cleanedUp || closing || ws.readyState !== WebSocket.OPEN) return;
      sendServerPingChallenge();
      serverWarmupPingTimer = setTimeout(() => {
        serverWarmupPingTimer = null;
        if (cleanedUp || closing) return;
        sendServerPingChallenge();
      }, 250);
      serverPingTimer = setInterval(() => {
        if (cleanedUp || closing) {
          clearPingTimers();
          return;
        }
        sendServerPingChallenge();
      }, 1500);
    };

    const enter = (room: GameRoom, spectate: boolean, proof?: string): boolean => {
      if (joinedBefore) conn.id = newPlayerId();
      const grant = room.joinHuman(conn, displayName, spectate, account, proof);
      if (!grant) {
        conn.send({ type: 'error', code: 'identity', message: 'You are already playing in this room. Close the other tab first.' });
        return false;
      }
      currentRoom = room;
      playerId = conn.id;
      rejoinTicket = grant.ticket;
      joinedBefore = true;
      return true;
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
        ...(rejoinTicket ? { rejoinTicket } : {}),
        roomId: room.id,
        mapName: room.world.map.name,
        mapSource: room.world.map.source,
        tickRate: SIM_TICK_RATE,
        binaryEnabled: conn.binary,
        teamVoiceVersion: 1,
        markerHandVersion: 1,
        settings: { ...room.world.settings },
        maps: maps.listCatalog(),
        rooms: summaries,
        ...(scrim ? { scrim } : {}),
      });
      if (room.useBinarySnapshot(conn)) {
        conn.send(room.world.buildMetaMessage(summaries));
        const snap = room.world.buildSnapshot(summaries, []);
        conn.sendBinary?.(encodeBinarySnapshot(snap, room.world.playerIdToSlot, true));
      } else {
        if (conn.binary || includeMeta || room.isScrim) {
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
      lastSwitchKey = '';
      lastSwitchAtMs = 0;
      lastCallvoteKey = '';
      lastCallvoteAtMs = 0;
      if (!currentRoom) return;
      const prevRoom = currentRoom;
      currentRoom = null;
      const nowMs = Date.now();
      prevRoom.removeHuman(playerId, nowMs);
      if (prevRoom.isScrim) {
        if (prevRoom.clients.size === 0 && prevRoom.emptySinceMs === null) {
          prevRoom.emptySinceMs = nowMs;
        }
        if (prevRoom.clients.size > 0) {
          prevRoom.broadcastMeta(manager.listSummariesForRoom(prevRoom.id));
        }
      } else {
        manager.ensureWarmOverflowRoom();
      }
      manager.bumpRoomsVersion();
    };

    const cleanupConnection = (terminateSocket = false) => {
      if (cleanedUp) return;
      cleanedUp = true;
      activeConnections.delete(forceCloseConnection);
      clearPingTimers();
      leaveCurrentRoom();
      if (
        terminateSocket &&
        (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)
      ) {
        try {
          ws.terminate();
        } catch {
          // Ignore socket termination errors during teardown
        }
      }
    };

    const forceCloseConnection = () => {
      cleanupConnection(true);
    };
    activeConnections.add(forceCloseConnection);

    ws.on('message', (raw, isBinary) => {
      if (cleanedUp || closing) return;
      try {
        // Zero-GC Binary Fast Path (20B input, 9B server-ping/client-pong, 11B client-ping)
        if (isBinary) {
          const bytes = toUint8Array(raw);
          if (bytes.byteLength < 1) return;
          const op = bytes[0];
          if (op === OP_TEAM_VOICE) {
            if (currentRoom && manager.rooms.get(currentRoom.id) === currentRoom) {
              currentRoom.relayVoice(conn, bytes, performance.now());
            }
          } else if (op === OP_BINARY_INPUT && bytes.byteLength >= 20 && currentRoom) {
            if (!manager.rooms.has(currentRoom.id)) {
              clearPingTimers();
              currentRoom = null;
              return;
            }
            conn.binary = true;
            decodeBinaryInput(bytes, scratchInput);
            scratchInput.seq =
              typeof scratchInput.seq === 'number' && Number.isFinite(scratchInput.seq)
                ? Math.max(0, Math.floor(scratchInput.seq))
                : 0;
            scratchInput.dtMs = clampFinite(scratchInput.dtMs, 0, 100, 16);
            scratchInput.forward = clampFinite(scratchInput.forward, -1, 1, 0);
            scratchInput.right = clampFinite(scratchInput.right, -1, 1, 0);
            scratchInput.yaw =
              typeof scratchInput.yaw === 'number' && Number.isFinite(scratchInput.yaw)
                ? scratchInput.yaw
                : 0;
            scratchInput.pitch = clampFinite(scratchInput.pitch, -1.55, 1.55, 0);
            if (scratchInput.marker !== undefined && !isValidMarkerId(scratchInput.marker)) {
              scratchInput.marker = undefined;
            }
            currentRoom.handleInput(playerId, scratchInput);
          } else if (op === OP_BINARY_PING && bytes.byteLength >= 9) {
            // Echo client-side display ping ONLY — never trust client-self-reported RTT for SimPlayer.pingMs!
            const { clientTimeMs } = decodeBinaryPing(bytes);
            if (!Number.isFinite(clientTimeMs)) return;
            const serverTimeMs = currentRoom ? currentRoom.world.serverTimeMs : Date.now();
            conn.sendBinary?.(encodeBinaryPong(clientTimeMs, serverTimeMs));
          } else if (op === OP_CLIENT_PONG && bytes.byteLength >= 5) {
            const { nonce } = decodeClientPong(bytes);
            handleServerPong(nonce);
          }
          return;
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(String(raw));
        } catch {
          return;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
        const msg = parsed as ClientMessage;
        if (typeof msg.type !== 'string') return;
        if (msg.type === 'join' || msg.type === 'create_room' || msg.type === 'create_scrim') {
          const raw = typeof msg.name === 'string' ? msg.name : '';
          const clean = raw.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 20) || displayName || 'Player';
          if (identity) {
            try {
              const user = identity.resolve(session, raw.trim() ? raw : clean);
              displayName = user.name;
              account = user.account;
            } catch (err) {
              conn.send({ type: 'error', code: 'identity',
                message: err instanceof IdentityError ? err.message : 'Could not verify your callsign.' });
              return;
            }
          } else displayName = clean;
        }

        if (msg.type === 'ping') {
          // Echo client-side display ping ONLY — authoritative RTT is strictly server-measured!
          const clientTimeMs =
            typeof msg.clientTimeMs === 'number' && Number.isFinite(msg.clientTimeMs)
              ? msg.clientTimeMs
              : 0;
          conn.send({
            type: 'pong',
            clientTimeMs,
            serverTimeMs: currentRoom ? currentRoom.world.serverTimeMs : Date.now(),
          });
          return;
        }

        if (msg.type === 'server_pong') {
          if (typeof msg.nonce === 'number' && Number.isFinite(msg.nonce)) {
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
          const requestedMap =
            typeof msg.mapName === 'string' && msg.mapName.trim() ? msg.mapName.trim() : undefined;
          const requestedBotSkill = isBotSkillPreset(msg.botSkill) ? msg.botSkill : undefined;
          const { room } = manager.createOrJoinScrim(
            validatedSlug,
            requestedMap,
            requestedMode,
            typeof msg.botsEnabled === 'boolean' ? msg.botsEnabled : undefined,
            requestedBotSkill ? { botSkill: requestedBotSkill } : undefined,
          );
          if (typeof msg.binary === 'boolean') conn.binary = msg.binary;
          conn.longRespawns = msg.longRespawns === true;
          if (!enter(room, false, msg.rejoinTicket ?? rejoinTicket)) return;
          sendWelcome(room, true);
          broadcastMetaToOthers(room);
          startServerPingLoop();
          return;
        }

        if (msg.type === 'join') {
          // A stale room card may send a private room ID without the invite slug.
          // Reject it before leaving the current game or using public matchmaking.
          if (msg.scrimSlug === undefined && typeof msg.roomId === 'string' && /^scrim-/i.test(msg.roomId.trim())) {
            conn.send({ type: 'error', message: 'Use the private scrim invite to join this room.' });
            return;
          }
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
          conn.binary = Boolean(msg.binary);
          conn.longRespawns = msg.longRespawns === true;
          const requestedMode = isGameMode(msg.mode) ? msg.mode : undefined;
          const requestedMap =
            typeof msg.mapName === 'string' && msg.mapName.trim() ? msg.mapName.trim() : undefined;
          const requestedRoomId =
            typeof msg.roomId === 'string' && msg.roomId.trim() ? msg.roomId.trim() : undefined;
          let room: GameRoom;
          if (scrimSlug !== undefined) {
            room = manager.createOrJoinScrim(scrimSlug, requestedMap, requestedMode).room;
          } else if (msg.createNew) {
            room = manager.createRoom(
              requestedMap || maps.getDefaultMapName(),
              requestedMode ?? 'ctf',
            );
          } else {
            room = manager.assignRoomForJoin(requestedRoomId, requestedMap, requestedMode);
          }
          const isSpectate = msg.spectate === true;
          if (!enter(room, isSpectate, msg.rejoinTicket ?? rejoinTicket)) return;
          if (!room.isScrim) {
            manager.ensureWarmOverflowRoom(room.id);
          }
          sendWelcome(room, isSpectate);
          if (room.isScrim || isSpectate) {
            broadcastMetaToOthers(room);
          }
          startServerPingLoop();
          return;
        }

        if (!currentRoom) return;
        if (!manager.rooms.has(currentRoom.id)) {
          clearPingTimers();
          currentRoom = null;
          return;
        }

        if (msg.type === 'input') {
          const inp = msg.input;
          if (!inp || typeof inp !== 'object' || Array.isArray(inp)) return;
          currentRoom.handleInput(playerId, {
            seq:
              typeof inp.seq === 'number' && Number.isFinite(inp.seq)
                ? Math.max(0, Math.floor(inp.seq))
                : 0,
            dtMs: clampFinite(inp.dtMs, 0, 100, 16),
            forward: clampFinite(inp.forward, -1, 1, 0),
            right: clampFinite(inp.right, -1, 1, 0),
            yaw: typeof inp.yaw === 'number' && Number.isFinite(inp.yaw) ? inp.yaw : 0,
            pitch: clampFinite(inp.pitch, -1.55, 1.55, 0),
            jump: Boolean(inp.jump),
            crouch: Boolean(inp.crouch),
            fire: Boolean(inp.fire),
            hand: normalizeMarkerHand(inp.hand),
            throwGrenade: Boolean(inp.throwGrenade),
            throwSmoke: Boolean(inp.throwSmoke),
            ...(typeof inp.grenadeCookMs === 'number' && Number.isFinite(inp.grenadeCookMs)
              ? { grenadeCookMs: clampFinite(inp.grenadeCookMs, 0, 1450, 0) }
              : {}),
            ...(isValidMarkerId(inp.marker) ? { marker: inp.marker } : {}),
          });
        } else if (msg.type === 'voice_listen') {
          conn.voiceListening = conn.binary && msg.enabled === true;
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
          if (p && isValidMarkerId(msg.marker)) currentRoom.world.selectMarker(p, msg.marker);
        } else if (msg.type === 'switch_team') {
          if (currentRoom.switchTeam(playerId)) {
            currentRoom.broadcastMeta(manager.listSummariesForRoom(currentRoom.id));
          }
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
            halftimeAtScore:
              typeof msg.halftimeAtScore === 'number' && Number.isFinite(msg.halftimeAtScore)
                ? msg.halftimeAtScore
                : undefined,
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
          const voteOpts: { mapName?: string; candidateIndex?: number; accept?: boolean } = {};
          if (typeof msg.mapName === 'string') voteOpts.mapName = msg.mapName;
          if (typeof msg.candidateIndex === 'number' && Number.isFinite(msg.candidateIndex)) {
            voteOpts.candidateIndex = msg.candidateIndex;
          }
          if (typeof msg.accept === 'boolean') voteOpts.accept = msg.accept;
          if (currentRoom.castVote(playerId, voteOpts)) {
            const summaries = manager.listSummariesForRoom(currentRoom.id);
            if (currentRoom.flushPendingMapRotation(summaries)) {
              manager.bumpRoomsVersion();
            } else {
              currentRoom.broadcastMeta(summaries);
            }
          }
        } else if (msg.type === 'callvote') {
          if (
            (msg.kind !== 'map' && msg.kind !== 'mode' && msg.kind !== 'preset') ||
            typeof msg.value !== 'string'
          ) {
            conn.send({ type: 'error', message: 'Invalid callvote request.' });
            return;
          }
          const cleanedVal = msg.value.replace(/[\x00-\x1f\x7f]/g, '').trim();
          if (!cleanedVal || cleanedVal.length > 64) {
            conn.send({ type: 'error', message: 'Invalid callvote value.' });
            return;
          }
          const voteKey = `${currentRoom.id}|${msg.kind}|${cleanedVal.toLowerCase()}`;
          const nowMs = Date.now();
          if (lastCallvoteKey === voteKey && nowMs - lastCallvoteAtMs < CALLVOTE_BURST_DEBOUNCE_MS) {
            return;
          }
          if (currentRoom.world.voteState) {
            conn.send({ type: 'error', message: 'A vote is already in progress.' });
            return;
          }
          if (currentRoom.world.matchOver) {
            conn.send({ type: 'error', message: 'Cannot start a callvote during intermission.' });
            return;
          }
          if (currentRoom.callVote(playerId, msg.kind, cleanedVal)) {
            lastCallvoteKey = voteKey;
            lastCallvoteAtMs = nowMs;
            const summaries = manager.listSummariesForRoom(currentRoom.id);
            if (currentRoom.flushPendingMapRotation(summaries)) {
              manager.bumpRoomsVersion();
            } else {
              currentRoom.broadcastMeta(summaries);
            }
          } else {
            conn.send({ type: 'error', message: 'Invalid callvote target.' });
          }
        } else if (msg.type === 'update_settings') {
          if (msg.settings && typeof msg.settings === 'object' && !Array.isArray(msg.settings)) {
            currentRoom.updateSettings(msg.settings);
            currentRoom.broadcastMeta(manager.listSummariesForRoom(currentRoom.id));
          }
        } else if (msg.type === 'switch_map') {
          if (typeof msg.mapName !== 'string') {
            conn.send({ type: 'error', message: 'Invalid map name.' });
            return;
          }
          if (msg.mode !== undefined && !isGameMode(msg.mode)) {
            conn.send({ type: 'error', message: 'Invalid game mode.' });
            return;
          }
          const trimmedMap = msg.mapName.trim();
          const nextMode = isGameMode(msg.mode) ? msg.mode : undefined;
          const switchKey = `${currentRoom.id}|${trimmedMap.toLowerCase()}|${nextMode ?? currentRoom.world.mode}`;
          const nowMs = Date.now();
          if (lastSwitchKey === switchKey && nowMs - lastSwitchAtMs < SWITCH_MAP_BURST_DEBOUNCE_MS) {
            return;
          }
          if (!currentRoom.hasResolvableMap(trimmedMap)) {
            conn.send({ type: 'error', message: 'Unknown or invalid map.' });
            return;
          }
          lastSwitchKey = switchKey;
          lastSwitchAtMs = nowMs;
          if (currentRoom.switchMap(trimmedMap, nextMode)) {
            manager.bumpRoomsVersion();
            currentRoom.broadcastMapSwitch(manager.listSummariesForRoom(currentRoom.id));
          }
        } else if (msg.type === 'create_room') {
          leaveCurrentRoom();
          const createdMode = isGameMode(msg.mode) ? msg.mode : 'ctf';
          const requestedMap =
            typeof msg.mapName === 'string' && msg.mapName.trim()
              ? msg.mapName.trim()
              : maps.getDefaultMapName();
          const requestedBotSkill = isBotSkillPreset(msg.botSkill) ? msg.botSkill : undefined;
          const created = manager.createRoom(
            requestedMap,
            createdMode,
            requestedBotSkill ? { botSkill: requestedBotSkill } : undefined,
          );
          if (!enter(created, false)) return;
          manager.ensureWarmOverflowRoom(created.id);
          sendWelcome(created);
          startServerPingLoop();
        }
      } catch (err) {
        console.error('[DP3][WsMessageError]', playerId, err);
      }
    });

    ws.on('close', () => {
      cleanupConnection(false);
    });

    ws.on('error', () => {
      cleanupConnection(true);
    });
  });

  ticker.start();

  return {
    httpServer,
    identity,
    wss,
    manager,
    matchStore: manager.matchStore,
    maps,
    ticker,
    close(): Promise<void> {
      if (closing) return closePromise ?? Promise.resolve();
      closing = true;
      ticker.stop();
      for (const cleanup of [...activeConnections]) {
        try {
          cleanup();
        } catch {
          // Ignore individual connection cleanup errors on shutdown
        }
      }
      activeConnections.clear();
      for (const client of wss.clients) {
        try {
          client.terminate();
        } catch {
          // Ignore lingering socket termination errors
        }
      }
      closePromise = new Promise<void>((resolve) => {
        wss.close(() => {
          if (!httpServer.listening) {
            careers?.close();
            resolve();
            return;
          }
          httpServer.close(() => resolve());
          httpServer.closeAllConnections?.();
        });
      });
      return closePromise;
    },
  };
}

const resolvedEntry = process.argv[1] ? path.resolve(process.argv[1]) : '';
const isMain =
  Boolean(resolvedEntry) &&
  (resolvedEntry.endsWith(path.join('apps', 'server', 'src', 'index.ts')) ||
    resolvedEntry.endsWith(path.join('apps', 'server', 'dist', 'index.js')));
if (isMain) {
  const srv = createDp3Server({ enablePersistence: true, identity: configuredIdentity(process.env) });
  srv.httpServer.listen(PORT, HOST, () => {
    if (srv.identity) {
      const ipc = listenForAlex(srv.identity);
      srv.httpServer.once('close', () => ipc.close());
    }
    const pballInfo = srv.maps.pballDir
      ? `mounted read-only from ${srv.maps.pballDir} (${srv.maps.listCatalog().length} featured maps)`
      : 'standalone clean-room mode (builtin_speedball)';
    const storeInfo = srv.matchStore.filePath
      ? `persistent (${srv.matchStore.size} loaded from ${srv.matchStore.filePath})`
      : 'in-memory';
    console.log(`[DP3-Web Server] 64Hz precision hrtime server listening on http://${HOST}:${PORT}`);
    console.log(`[DP3-Web Server] Binary zero-GC wire protocol enabled (JSON fallback active)`);
    console.log(`[DP3-Web Server] DP2 assets: ${pballInfo}`);
    console.log(`[DP3-Web Server] Match history: ${storeInfo}`);
  });
}
