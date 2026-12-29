import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { describe, expect, it } from 'vitest';
import { buildBuiltinSpeedballMap } from '../packages/bsp/src/index.js';
import {
  MatchWorld,
  OP_BINARY_SNAPSHOT,
  type BinaryDecodeContext,
  type GameMode,
  type ServerMessage,
  type WorldSnapshot,
  decodeBinarySnapshot,
  encodeBinaryInput,
} from '../packages/sim/src/index.js';
import { createDp3Server } from '../apps/server/src/index.js';
import { MapRepository } from '../apps/server/src/mapRepo.js';
import { SCRIM_IDLE_REAP_MS } from '../apps/server/src/roomManager.js';
import {
  MapSoundscapeController,
  type AmbientTargetSpeaker,
  type AudioBufferLike,
  type AudioBufferSourceNodeLike,
  type AudioContextLike,
  type AudioParamLike,
  type FetchLike,
  type VisibilityDocumentLike,
} from '../apps/client/src/ambient/mapSoundscape.js';
import { KillcamController } from '../apps/client/src/replay/killcamController.js';
import {
  MatchHeatmapCardController,
  normalizeRecentMatchRecord,
  renderHeatmapToCanvas,
  type CanvasContext2DLike,
  type CanvasLike,
} from '../apps/client/src/ui/matchHeatmapCard.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

function findPortablePballDir(): string | null {
  const candidates = [
    process.env.DP3_PBALL_DIR,
    path.resolve(REPO_ROOT, '..', 'DP3', 'DP3-RTX-main', 'Q2RTX', 'pball'),
  ].filter((v): v is string => Boolean(v));
  return candidates.find((d) => fs.existsSync(path.join(d, 'maps'))) ?? null;
}

const ALL_8_MODES: readonly GameMode[] = [
  'ctf',
  'koth',
  'pong',
  'siege',
  'tdm',
  'elim',
  'duel',
  'instagib',
];

interface LiveWsClient {
  ws: WebSocket;
  playerId: string;
  roomId: string;
  binarySnapCount: number;
  jsonMessages: ServerMessage[];
  lastMeta: Extract<ServerMessage, { type: 'meta' }> | null;
  lastDecodedSnap: WorldSnapshot | null;
  decodeErrors: string[];
  sendJson(msg: unknown): void;
  sendRaw(buf: Uint8Array | string): void;
  close(): void;
  terminate(): void;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function connectClient(
  port: number,
  joinPayload: Record<string, unknown>,
  timeoutMs = 5000,
): Promise<LiveWsClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const timer = setTimeout(() => {
      try { ws.terminate(); } catch {}
      reject(new Error(`WS join timeout for ${JSON.stringify(joinPayload)}`));
    }, timeoutMs);

    const client: LiveWsClient = {
      ws,
      playerId: '',
      roomId: '',
      binarySnapCount: 0,
      jsonMessages: [],
      lastMeta: null,
      lastDecodedSnap: null,
      decodeErrors: [],
      sendJson(msg) {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
      },
      sendRaw(buf) {
        if (ws.readyState === WebSocket.OPEN) ws.send(buf);
      },
      close() {
        try { ws.close(); } catch {}
      },
      terminate() {
        try { ws.terminate(); } catch {}
      },
    };

    let resolved = false;
    let decodeCtx: BinaryDecodeContext | null = null;
    let scratchSnap: WorldSnapshot | null = null;

    ws.on('error', (err) => {
      if (!resolved) {
        clearTimeout(timer);
        reject(err);
      }
    });

    ws.on('open', () => {
      ws.send(JSON.stringify(joinPayload));
    });

    ws.on('message', (raw, isBinary) => {
      if (isBinary) {
        const bytes = raw instanceof Buffer ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength) : new Uint8Array(raw as ArrayBuffer);
        if (bytes[0] === OP_BINARY_SNAPSHOT) {
          client.binarySnapCount++;
          if (decodeCtx && scratchSnap) {
            try {
              decodeBinarySnapshot(bytes, decodeCtx, scratchSnap);
              client.lastDecodedSnap = scratchSnap;
            } catch (err) {
              client.decodeErrors.push(String(err));
            }
          }
        }
        return;
      }

      const msg = JSON.parse(String(raw)) as ServerMessage;
      client.jsonMessages.push(msg);

      if (msg.type === 'welcome') {
        client.playerId = msg.playerId;
        client.roomId = msg.roomId;
        if (!resolved) {
          resolved = true;
          clearTimeout(timer);
          resolve(client);
        }
      } else if (msg.type === 'meta') {
        client.lastMeta = msg;
        decodeCtx = {
          slotToPlayer: new Map(msg.roster.map((r) => [r.slot, r])),
          flagIds: msg.flagIds,
          platIds: msg.platIds,
          doorIds: msg.doorIds,
          breakableIds: msg.breakableIds,
          roomId: msg.roomId,
          mapName: msg.mapName,
          mapTitle: msg.mapTitle,
          mode: msg.mode,
          activeTeamCount: msg.activeTeamCount,
          teamColors: msg.teamColors,
          pickupMask: msg.pickupMask,
          settings: msg.settings,
          matchOver: msg.matchOver,
          voteState: msg.voteState,
          mvpId: msg.mvpId,
          scrim: msg.scrim,
        };
        scratchSnap = {
          tick: 0,
          serverTimeMs: 0,
          roomId: msg.roomId,
          mapName: msg.mapName,
          mapTitle: msg.mapTitle,
          mode: msg.mode,
          activeTeamCount: msg.activeTeamCount,
          roundNumber: 1,
          roundState: 'active',
          roundTimerMs: 0,
          scores: { 1: 0, 2: 0 },
          teamColors: msg.teamColors,
          players: [],
          projectiles: [],
          flags: [],
          splats: [],
          kills: [],
          announcements: [],
          rooms: [],
        };
      }
    });
  });
}

function assertNoNaNPlayers(snap: WorldSnapshot | null, label: string): void {
  if (!snap) return;
  for (const p of snap.players) {
    expect(Number.isFinite(p.origin[0]), `${label} ${p.id} origin[0]`).toBe(true);
    expect(Number.isFinite(p.origin[1]), `${label} ${p.id} origin[1]`).toBe(true);
    expect(Number.isFinite(p.origin[2]), `${label} ${p.id} origin[2]`).toBe(true);
    expect(Number.isFinite(p.yaw), `${label} ${p.id} yaw`).toBe(true);
    expect(Number.isFinite(p.pitch), `${label} ${p.id} pitch`).toBe(true);
  }
}

// ============================================================================
// 1. RAPID SWITCH_MAP + ALL 8 MODES UNDER LIVE MULTI-CLIENT FIRING
// ============================================================================

describe('Wave 7 Red-Team E2E: Multi-client stress, fuzzing, scrim chaos & HTTP security', () => {
  it('survives rapid sequential switch_map across all 8 game modes under 4-client firing & flag carries (0 crashes, 0 NaNs)', async () => {
    const pballDir = findPortablePballDir() ?? '__standalone__';
    const srv = createDp3Server({ pballDir, maxPlayersPerRoom: 8 });
    await new Promise<void>((resolve) => srv.httpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const clients: LiveWsClient[] = [];
    try {
      for (let i = 0; i < 4; i++) {
        const c = await connectClient(port, {
          type: 'join',
          name: `RedTeam${i + 1}`,
          binary: true,
        });
        clients.push(c);
      }

      const room = srv.manager.rooms.get(clients[0].roomId)!;
      expect(room.getSummary().humanCount).toBe(4);
      expect(room.getSummary().botCount).toBe(4);

      const mapsToCycle = srv.maps.pballDir
        ? ['pbcup', 'blitz', 'castle1', 'shazam44', 'pbcup', 'blitz', 'builtin_speedball', 'pbcup']
        : new Array<string>(8).fill('builtin_speedball');

      let seq = 1;
      for (let mIdx = 0; mIdx < ALL_8_MODES.length; mIdx++) {
        const mode = ALL_8_MODES[mIdx];
        const mapName = mapsToCycle[mIdx];

        // Force a live flag carry right before switching away from CTF to test drop/reset hygiene!
        if (room.world.flags.length > 0) {
          const p = room.world.players.get(clients[0].playerId);
          if (p && p.alive) {
            p.carryingFlagId = room.world.flags[0].id;
            room.world.flags[0].carrierId = p.id;
          }
        }

        // Blast live binary firing inputs from all 4 clients during mode/map transition
        for (const c of clients) {
          c.sendRaw(
            encodeBinaryInput({
              seq: seq++,
              dtMs: 16,
              forward: 1,
              right: -1,
              yaw: 0.4 * mIdx,
              pitch: -0.05,
              jump: true,
              crouch: false,
              fire: true,
              marker: 'autococker',
            }),
          );
        }

        clients[0].sendJson({ type: 'switch_map', mapName, mode });
        await sleep(75);

        expect(room.world.mode, `mode transitioned to ${mode}`).toBe(mode);
        expect(room.world.map.name, `map transitioned to ${mapName}`).toBe(mapName);
        for (const p of room.world.players.values()) {
          expect(Number.isFinite(p.pmove.origin[0]), `${mode}/${mapName} ${p.id} x`).toBe(true);
          expect(Number.isFinite(p.pmove.origin[1]), `${mode}/${mapName} ${p.id} y`).toBe(true);
          expect(Number.isFinite(p.pmove.origin[2]), `${mode}/${mapName} ${p.id} z`).toBe(true);
        }
      }

      await sleep(120);
      for (const c of clients) {
        expect(c.binarySnapCount).toBeGreaterThan(3);
        expect(c.decodeErrors).toEqual([]);
        assertNoNaNPlayers(c.lastDecodedSnap, c.playerId);
      }
    } finally {
      for (const c of clients) c.close();
      srv.httpServer.closeAllConnections?.();
      await srv.close();
    }
  }, 15_000);

  it('handles mid-round abrupt ws.terminate() while carrying flags (2-team & 4-team), rapid join_team toggles & backfill invariants', async () => {
    const pballDir = findPortablePballDir() ?? '__standalone__';
    const srv = createDp3Server({ pballDir, maxPlayersPerRoom: 8 });
    await new Promise<void>((resolve) => srv.httpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const clients: LiveWsClient[] = [];
    try {
      const mapsToTest = srv.maps.pballDir ? ['pbcup', 'shazam44'] : ['builtin_speedball'];

      for (const mapName of mapsToTest) {
        const c1 = await connectClient(port, { type: 'join', name: 'Carrier', mapName, mode: 'ctf', binary: true });
        const c2 = await connectClient(port, { type: 'join', name: 'Teammate', roomId: c1.roomId, binary: true });
        const c3 = await connectClient(port, { type: 'join', name: 'Switcher', roomId: c1.roomId, binary: true });
        clients.push(c1, c2, c3);

        const room = srv.manager.rooms.get(c1.roomId)!;
        if (room.world.map.name !== mapName) {
          c1.sendJson({ type: 'switch_map', mapName, mode: 'ctf' });
          await sleep(60);
        }

        // Rapid join_team toggles (1 -> 2 -> 0 -> auto)
        c3.sendJson({ type: 'join_team', team: 1 });
        c3.sendJson({ type: 'join_team', team: 2 });
        c3.sendJson({ type: 'join_team', team: 0 });
        c3.sendJson({ type: 'join_team', team: 'auto' });
        await sleep(80);

        // Give c1 an enemy flag, then abruptly ws.terminate() without clean close handshake!
        const carrier = room.world.players.get(c1.playerId)!;
        const flag = room.world.flags.find((f) => f.team !== carrier.team) ?? room.world.flags[0];
        if (flag) {
          carrier.carryingFlagId = flag.id;
          flag.carrierId = carrier.id;
        }

        c1.terminate();
        await sleep(120);

        // Carrier must be removed, flag must NOT stay orphaned on dead carrierId, and human+bot invariant holds!
        expect(room.world.players.has(c1.playerId)).toBe(false);
        if (flag) {
          expect(flag.carrierId).not.toBe(c1.playerId);
        }
        const sum = room.getSummary();
        expect(sum.humanCount).toBe(2);
        expect(sum.humanCount + sum.botCount).toBe(8);

        c2.close();
        c3.close();
        await sleep(100);
        expect(room.getSummary().humanCount).toBe(0);
        expect(room.getSummary().botCount).toBe(8);
      }
    } finally {
      for (const c of clients) c.terminate();
      srv.httpServer.closeAllConnections?.();
      await srv.close();
    }
  }, 15_000);

  it('survives Private Scrim chaos: 4-client join -> ready -> abrupt host terminate -> host transfer -> halftime swap -> idle reap', async () => {
    const srv = createDp3Server({ pballDir: '__standalone__', maxPlayersPerRoom: 8 });
    await new Promise<void>((resolve) => srv.httpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const clients: LiveWsClient[] = [];
    try {
      const host = await connectClient(port, {
        type: 'create_scrim',
        name: 'ScrimHost',
        slug: 'redteam-chaos',
        mapName: 'builtin_speedball',
        mode: 'ctf',
        binary: true,
      });
      clients.push(host);

      const scrimRoom = srv.manager.rooms.get(host.roomId)!;
      expect(scrimRoom.isScrim).toBe(true);
      expect(scrimRoom.world.scrim?.hostPlayerId).toBe(host.playerId);

      // 3 more players join the private scrim by slug
      for (let i = 0; i < 3; i++) {
        const guest = await connectClient(port, {
          type: 'join',
          name: `ScrimGuest${i + 1}`,
          scrimSlug: 'redteam-chaos',
          binary: true,
        });
        clients.push(guest);
      }

      // All 4 ready up
      for (const c of clients) {
        c.sendJson({ type: 'scrim_ready', ready: true });
      }
      await sleep(80);
      expect(scrimRoom.world.scrim?.readyPlayerIds.length).toBeGreaterThanOrEqual(2);

      // Abruptly terminate the host! Ownership MUST transfer cleanly to a remaining human!
      const oldHostId = host.playerId;
      host.terminate();
      await sleep(100);

      expect(scrimRoom.world.scrim?.hostPlayerId).not.toBe(oldHostId);
      expect(scrimRoom.world.scrim?.hostPlayerId).toBeTruthy();
      const newHost = clients.find((c) => c.playerId === scrimRoom.world.scrim?.hostPlayerId)!;
      expect(newHost).toBeDefined();

      // New host starts match live and swaps sides (verifying actual team swap!)
      newHost.sendJson({ type: 'scrim_config', startNow: true });
      await sleep(80);
      expect(scrimRoom.world.scrim?.phase).toBe('live');

      const teamBefore = scrimRoom.world.players.get(newHost.playerId)?.team;
      expect(teamBefore === 1 || teamBefore === 2).toBe(true);
      newHost.sendJson({ type: 'scrim_config', swapSides: true });
      await sleep(80);
      const teamAfter = scrimRoom.world.players.get(newHost.playerId)?.team;
      expect(teamAfter).toBe(teamBefore === 1 ? 2 : 1);

      // All remaining clients disconnect -> idle reap removes the scrim cleanly after SCRIM_IDLE_REAP_MS!
      for (const c of clients) c.close();
      await sleep(100);
      expect(scrimRoom.clients.size).toBe(0);

      const futureMs = Date.now() + SCRIM_IDLE_REAP_MS + 1000;
      const reaped = srv.manager.reapIdleScrims(futureMs);
      expect(reaped).toBeGreaterThanOrEqual(1);
      expect(srv.manager.getScrimRoom('redteam-chaos')).toBeNull();
    } finally {
      for (const c of clients) c.terminate();
      srv.httpServer.closeAllConnections?.();
      await srv.close();
    }
  }, 15_000);

  it('isolates fuzzed/malformed binary & hostile JSON frames while 3 honest clients keep receiving clean 64Hz binary snapshots', async () => {
    const srv = createDp3Server({ pballDir: '__standalone__', maxPlayersPerRoom: 8 });
    await new Promise<void>((resolve) => srv.httpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const honest: LiveWsClient[] = [];
    const hostileSockets: WebSocket[] = [];
    let hostile: LiveWsClient | null = null;
    try {
      for (let i = 0; i < 3; i++) {
        honest.push(await connectClient(port, { type: 'join', name: `Honest${i + 1}`, binary: true }));
      }
      hostile = await connectClient(port, { type: 'join', name: 'Fuzzer', roomId: honest[0].roomId, binary: true });

      const beforeCounts = honest.map((c) => c.binarySnapCount);

      // Binary fuzz barrage: 0B, 1B, 3B, 19B, 0xff opcode, random garbage
      hostile.sendRaw(new Uint8Array(0));
      hostile.sendRaw(new Uint8Array([0x02]));
      hostile.sendRaw(new Uint8Array([0x02, 0x01, 0x00]));
      hostile.sendRaw(new Uint8Array(19).fill(0xaa));
      hostile.sendRaw(new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]));
      hostile.sendRaw(new Uint8Array(64).map((_, i) => (i * 73) & 0xff));

      // Hostile / malformed JSON barrage (all 5 P0 vectors + spam + traversal)
      // Send bare JSON `null` and `input: null` on dedicated sockets so no earlier throw masks later vectors!
      const nullWs = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      hostileSockets.push(nullWs);
      await new Promise<void>((resolve) => {
        nullWs.once('open', () => {
          nullWs.send('null');
          resolve();
        });
      });

      const nullInputClient = await connectClient(port, {
        type: 'join',
        name: 'NullInput',
        roomId: honest[0].roomId,
        binary: false,
      });
      hostileSockets.push(nullInputClient.ws);
      nullInputClient.sendJson({ type: 'input', input: null });

      hostile.sendRaw('{broken json');
      hostile.sendRaw('[]');
      hostile.sendRaw('12345');
      hostile.sendJson({
        type: 'input',
        input: { seq: 1, dtMs: 16, forward: 'bad', right: 0, yaw: 'bad', pitch: 'bad' },
      });
      hostile.sendJson({ type: 'input', input: { seq: NaN, forward: Infinity, yaw: NaN, pitch: NaN } });
      hostile.sendJson({ type: 'chat', scope: 'all', text: 'A'.repeat(50_000) });
      hostile.sendJson({ type: 'switch_map', mapName: '../../etc/passwd', mode: 'bogus_mode' });
      hostile.sendJson({ type: 'switch_map', mapName: 12345, mode: 'ctf' });
      hostile.sendJson({ type: 'join_team', team: 999 });
      hostile.sendJson({ type: 'drop_item', kind: '__proto__' });

      // Dedicated hostile socket sending non-string join.name (`name: 12345`)
      const badJoinWs = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      hostileSockets.push(badJoinWs);
      await new Promise<void>((resolve) => {
        badJoinWs.once('open', () => {
          badJoinWs.send(JSON.stringify({ type: 'join', name: 12345, binary: false }));
          resolve();
        });
      });

      await sleep(250);

      // Server MUST still be healthy, ZERO NaN player origins in room, and all 3 honest clients stay clean!
      const health = (await (await fetch(`http://127.0.0.1:${port}/api/health`)).json()) as { ok: boolean };
      expect(health.ok).toBe(true);

      const room = srv.manager.rooms.get(honest[0].roomId)!;
      for (const p of room.world.players.values()) {
        expect(Number.isFinite(p.pmove.origin[0]), `room player ${p.id} origin[0]`).toBe(true);
        expect(Number.isFinite(p.pmove.origin[1]), `room player ${p.id} origin[1]`).toBe(true);
        expect(Number.isFinite(p.pmove.origin[2]), `room player ${p.id} origin[2]`).toBe(true);
        expect(Number.isFinite(p.yaw), `room player ${p.id} yaw`).toBe(true);
        expect(Number.isFinite(p.pitch), `room player ${p.id} pitch`).toBe(true);
      }

      for (let i = 0; i < honest.length; i++) {
        expect(honest[i].ws.readyState).toBe(WebSocket.OPEN);
        expect(honest[i].binarySnapCount).toBeGreaterThan(beforeCounts[i] + 3);
        expect(honest[i].decodeErrors).toEqual([]);
        assertNoNaNPlayers(honest[i].lastDecodedSnap, honest[i].playerId);
      }
    } finally {
      for (const s of hostileSockets) {
        try { s.terminate(); } catch {}
      }
      hostile?.terminate();
      for (const c of honest) c.close();
      srv.httpServer.closeAllConnections?.();
      await srv.close();
    }
  }, 15_000);

  it('handles concurrent HTTP API barrage and rejects 12+ path traversal / forbidden asset attacks with strict 404', async () => {
    const pballDir = findPortablePballDir() ?? '__standalone__';
    const srv = createDp3Server({ pballDir, maxPlayersPerRoom: 8 });
    await new Promise<void>((resolve) => srv.httpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const apiEndpoints = [
        '/api/health',
        '/api/rooms',
        '/api/maps',
        '/api/demos',
        '/api/matches/recent',
      ];
      // Fire 25 concurrent API requests
      const apiResponses = await Promise.all(
        Array.from({ length: 25 }, (_, i) => fetch(`http://127.0.0.1:${port}${apiEndpoints[i % apiEndpoints.length]}`)),
      );
      for (const res of apiResponses) {
        expect(res.status).toBe(200);
        const body = (await res.json()) as Record<string, unknown>;
        expect(body).toBeTruthy();
      }

      // If mounted, verify legitimate world WAV returns 200 and streams real bytes
      if (srv.maps.pballDir && srv.maps.listAvailableWorldSounds().includes('cricket.wav')) {
        const wavRes = await fetch(`http://127.0.0.1:${port}/assets/pball/sound/world/cricket.wav`);
        expect(wavRes.status).toBe(200);
        const wavBytes = await wavRes.arrayBuffer();
        expect(wavBytes.byteLength).toBeGreaterThan(44);
      }

      // 14 nasty path-traversal & forbidden extension probes -> ALL MUST strictly return 404!
      const attackPaths = [
        '/assets/pball/../package.json',
        '/assets/pball/%2e%2e/package.json',
        '/assets/pball/%2e%2e%2fpackage.json',
        '/assets/pball/%252e%252e/package.json',
        '/assets/pball/sound/world/../../.env',
        '/assets/pball/sound/world/%2e%2e/%2e%2e/package.json',
        '/assets/pball/sound/world/evil.exe',
        '/assets/pball/sound/world/autoexec.cfg',
        '/assets/pball/sound/world/.hidden.wav',
        '/assets/pball/players/.hidden',
        '/assets/pball/players/male/../../../package.json',
        '/assets/pball/demos/sub/reel1.dm2',
        '/assets/pball/C:/Windows/win.ini',
        '/assets/pball/sound/world/cricket.wav%00.txt',
      ];
      const attackResults = await Promise.all(
        attackPaths.map(async (p) => {
          const res = await fetch(`http://127.0.0.1:${port}${p}`);
          await res.text();
          return { path: p, status: res.status };
        }),
      );
      for (const r of attackResults) {
        expect(r.status, `traversal attack ${r.path} must return 404`).toBe(404);
      }
    } finally {
      srv.httpServer.closeAllConnections?.();
      await srv.close();
    }
  }, 15_000);
});

// ============================================================================
// 6. WAVE 7 HARDENING REGRESSION SUITE (SOUNDSCAPE, KILLCAM, HEATMAP, MAPREPO)
// ============================================================================

function makeAudioParam(initial = 0): AudioParamLike {
  const p: AudioParamLike = {
    value: initial,
    setValueAtTime(v) {
      p.value = v;
    },
    linearRampToValueAtTime(v) {
      p.value = v;
    },
    cancelScheduledValues() {},
  };
  return p;
}

function createRedTeamMockAudioContext() {
  const sources: Array<AudioBufferSourceNodeLike & { started: boolean; stopped: boolean; tag?: string }> = [];
  const gains: Array<{ gain: AudioParamLike; disconnected: boolean }> = [];
  let suspendCalls = 0;
  let resumeCalls = 0;
  let state: 'running' | 'suspended' | 'closed' = 'running';

  const ctx: AudioContextLike = {
    get currentTime() {
      return 2.0;
    },
    get state() {
      return state;
    },
    sampleRate: 44100,
    destination: { connect() {}, disconnect() {} },
    createGain() {
      const g = {
        gain: makeAudioParam(1),
        disconnected: false,
        connect() {},
        disconnect() {
          g.disconnected = true;
        },
      };
      gains.push(g);
      return g;
    },
    createBufferSource() {
      const src = {
        buffer: null as AudioBufferLike | null,
        loop: false,
        onended: null as ((...args: never[]) => unknown) | null,
        started: false,
        stopped: false,
        connect() {},
        disconnect() {},
        start() {
          src.started = true;
        },
        stop() {
          src.stopped = true;
        },
      };
      sources.push(src);
      return src;
    },
    createBuffer(channels, length, sampleRate) {
      const data = new Float32Array(length);
      return {
        duration: length / sampleRate,
        length,
        numberOfChannels: channels,
        sampleRate,
        getChannelData: () => data,
      };
    },
    createBiquadFilter() {
      return {
        type: 'lowpass',
        frequency: makeAudioParam(1000),
        Q: makeAudioParam(1),
        connect() {},
        disconnect() {},
      };
    },
    async decodeAudioData() {
      return {
        duration: 1.5,
        length: 66150,
        numberOfChannels: 1,
        sampleRate: 44100,
        getChannelData: () => new Float32Array(66150),
      };
    },
    async suspend() {
      suspendCalls++;
      state = 'suspended';
    },
    async resume() {
      resumeCalls++;
      state = 'running';
    },
    async close() {
      state = 'closed';
    },
  };

  return {
    ctx,
    sources,
    gains,
    getSuspendCalls: () => suspendCalls,
    getResumeCalls: () => resumeCalls,
    getState: () => state,
  };
}

function createFakeVisibilityDocument() {
  let hidden = false;
  const listeners = new Set<() => void>();
  const doc: VisibilityDocumentLike & { setHidden: (next: boolean) => void; listenerCount: () => number } = {
    get hidden() {
      return hidden;
    },
    get visibilityState() {
      return hidden ? 'hidden' : 'visible';
    },
    addEventListener(_type, fn) {
      listeners.add(fn);
    },
    removeEventListener(_type, fn) {
      listeners.delete(fn);
    },
    setHidden(next: boolean) {
      hidden = next;
      for (const fn of [...listeners]) fn();
    },
    listenerCount() {
      return listeners.size;
    },
  };
  return doc;
}

describe('Wave 7 Hardening Regression: MapSoundscapeController (loadMap cancellation, weather toggles, tab visibility)', () => {
  it('cancels stale out-of-order loadMap() fetches across 5 rapid map switches with 0 leaked loops or timers', async () => {
    const audio = createRedTeamMockAudioContext();
    const pendingResolvers = new Map<string, () => void>();
    const activeTimers = new Map<number, () => void>();
    let nextTimerId = 1;

    const fetchImpl: FetchLike = (url: string) =>
      new Promise((resolve) => {
        pendingResolvers.set(url, () =>
          resolve({
            ok: true,
            status: 200,
            arrayBuffer: async () => new ArrayBuffer(64),
          }),
        );
      });

    const ctrl = new MapSoundscapeController({
      audioContext: audio.ctx,
      fetchImpl,
      autoBindVisibility: false,
      oneShotMinMs: 1000,
      oneShotMaxMs: 2000,
      setTimeoutImpl: (cb) => {
        const id = nextTimerId++;
        activeTimers.set(id, cb);
        return id;
      },
      clearTimeoutImpl: (handle) => {
        activeTimers.delete(handle as number);
      },
    });

    const speakersFor = (wav: string, looped: boolean): AmbientTargetSpeaker[] => [
      { origin: [128, 64, 32], noise: wav, volume: 0.8, attenuation: 1, looped },
    ];

    // Fire 5 rapid consecutive loadMap() calls without awaiting!
    const p1 = ctrl.loadMap('map_1', speakersFor('cricket.wav', true));
    const p2 = ctrl.loadMap('map_2', speakersFor('wind1.wav', true));
    const p3 = ctrl.loadMap('map_3', speakersFor('bird1.wav', false));
    const p4 = ctrl.loadMap('map_4', speakersFor('fire.wav', true));
    const p5 = ctrl.loadMap('map_5', speakersFor('breeze.wav', true));

    // Resolve the FINAL map FIRST, then resolve stale maps 1..4 out-of-order!
    pendingResolvers.get('/assets/pball/sound/world/breeze.wav')?.();
    await p5;

    for (const staleWav of ['cricket.wav', 'wind1.wav', 'bird1.wav', 'fire.wav']) {
      pendingResolvers.get(`/assets/pball/sound/world/${staleWav}`)?.();
    }
    await Promise.all([p1, p2, p3, p4]);

    const st = ctrl.getState();
    expect(st.mapName).toBe('map_5');
    expect(st.loadGeneration).toBe(5);
    expect(st.activeLoopCount).toBe(1);
    expect(st.scheduledOneShotCount).toBe(0);
    expect(activeTimers.size).toBe(0);

    // Exactly 1 live unstopped loop source (from map_5); zero leaked loops from maps 1..4!
    const runningSources = audio.sources.filter((s) => s.started && !s.stopped);
    expect(runningSources.length).toBe(1);

    ctrl.dispose();
  });

  it('prevents overlapping weather beds across rapid rain -> snow -> off -> rain toggles', async () => {
    const audio = createRedTeamMockAudioContext();
    const fetchImpl: FetchLike = async () => ({
      ok: false,
      status: 404,
      arrayBuffer: async () => new ArrayBuffer(0),
    });
    const ctrl = new MapSoundscapeController({
      audioContext: audio.ctx,
      fetchImpl,
      autoBindVisibility: false,
      weatherFadeSec: 0.05,
    });

    await ctrl.setWeather('rain');
    expect(ctrl.getState().activeWeatherCount).toBe(1);
    expect(ctrl.getState().weather).toBe('rain');

    await ctrl.setWeather('snow');
    expect(ctrl.getState().activeWeatherCount).toBe(1);
    expect(ctrl.getState().weather).toBe('snow');

    await ctrl.setWeather('off');
    expect(ctrl.getState().activeWeatherCount).toBe(0);
    expect(ctrl.getState().weather).toBe('off');

    await ctrl.setWeather('rain');
    expect(ctrl.getState().activeWeatherCount).toBe(1);
    expect(ctrl.getState().weather).toBe('rain');

    // Rapid concurrent toggles must converge cleanly with <= 1 active weather bed
    await Promise.all([ctrl.setWeather('snow'), ctrl.setWeather('rain'), ctrl.setWeather('off')]);
    expect(ctrl.getState().weather).toBe('off');
    expect(ctrl.getState().activeWeatherCount).toBe(0);

    ctrl.dispose();
  });

  it('suspends/mutes on tab hide, restores cleanly on show, and strictly preserves volume === 0 mute', async () => {
    const audio = createRedTeamMockAudioContext();
    const doc = createFakeVisibilityDocument();
    const activeTimers = new Map<number, () => void>();
    let nextTimerId = 1;

    const ctrl = new MapSoundscapeController({
      audioContext: audio.ctx,
      initialVolume: 0.4,
      visibilityDocument: doc,
      autoBindVisibility: true,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        arrayBuffer: async () => new ArrayBuffer(64),
      }),
      setTimeoutImpl: (cb) => {
        const id = nextTimerId++;
        activeTimers.set(id, cb);
        return id;
      },
      clearTimeoutImpl: (handle) => {
        activeTimers.delete(handle as number);
      },
    });

    expect(doc.listenerCount()).toBe(1);
    await ctrl.loadMap('woods_test', [{ origin: [0, 0, 0], noise: 'bird1.wav', looped: false }]);
    expect(activeTimers.size).toBe(1);

    // Tab hides via visibilitychange -> gain mutes to 0, one-shots pause, ctx suspends
    doc.setHidden(true);
    expect(ctrl.isTabHidden()).toBe(true);
    expect(audio.gains[0].gain.value).toBe(0);
    expect(audio.getSuspendCalls()).toBe(1);
    expect(activeTimers.size).toBe(0);

    // Tab becomes visible again with volume > 0 -> resumes & restores gain + one-shots
    doc.setHidden(false);
    expect(ctrl.isTabHidden()).toBe(false);
    expect(audio.gains[0].gain.value).toBeCloseTo(0.4, 5);
    expect(audio.getResumeCalls()).toBe(1);
    expect(activeTimers.size).toBe(1);

    // Now mute (volume === 0), hide, and unhide -> MUST stay strictly muted (gain 0, no resume, no one-shots)!
    ctrl.setVolume(0);
    expect(audio.gains[0].gain.value).toBe(0);
    const resumesBefore = audio.getResumeCalls();
    ctrl.setTabHidden(true);
    ctrl.setTabHidden(false);
    expect(audio.gains[0].gain.value).toBe(0);
    expect(audio.getResumeCalls()).toBe(resumesBefore);
    expect(activeTimers.size).toBe(0);

    // Dispose removes visibility listener cleanly
    ctrl.dispose();
    expect(doc.listenerCount()).toBe(0);
  });
});

describe('Wave 7 Hardening Regression: KillcamController context transitions & MatchHeatmapCard hardening', () => {
  function buildSampleSnapshots(count: number, overrides?: Partial<WorldSnapshot>): WorldSnapshot[] {
    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('room-kc', 'Killcam Room', map, 'ctf');
    const victim = world.addPlayer('victim', 'Victim', false, 1);
    const killer = world.addPlayer('killer', 'Killer', false, 2);
    const snaps: WorldSnapshot[] = [];
    for (let i = 0; i < count; i++) {
      killer.pmove.origin = [-180 + i * 4, 24, 24];
      victim.pmove.origin = [160, 24, 24];
      const snap = world.buildSnapshot([world.getSummary(8)], []);
      snap.tick = i + 1;
      snap.serverTimeMs = 1000 + i * 50;
      snaps.push({ ...snap, ...overrides, serverTimeMs: 1000 + i * 50 });
    }
    return snaps;
  }

  it('auto-cancels active killcam and flushes buffer on map, mode, round, and team transitions', () => {
    const kc = new KillcamController();
    const baseSnaps = buildSampleSnapshots(20);

    const primeAndTrigger = () => {
      kc.reset();
      for (const s of baseSnaps) {
        kc.recordFrame(s, s.serverTimeMs, { alive: true, localPlayerId: 'victim', localTeam: 1 });
      }
      const ok = kc.triggerKillcam({
        killerId: 'killer',
        victimId: 'victim',
        killerName: 'Killer',
        killerTeam: 2,
        marker: 'autococker',
      });
      expect(ok).toBe(true);
      expect(kc.isActive()).toBe(true);
    };

    // 1. Mid-killcam map switch detected automatically inside recordFrame()
    primeAndTrigger();
    kc.recordFrame({ ...baseSnaps[19], mapName: 'blitz', serverTimeMs: 2500 }, 2500, {
      alive: true,
      localPlayerId: 'victim',
      localTeam: 1,
    });
    expect(kc.isActive()).toBe(false);
    expect(kc.getBufferedCount()).toBe(1);

    // 2. Mid-killcam mode switch detected automatically inside recordFrame()
    primeAndTrigger();
    kc.recordFrame({ ...baseSnaps[19], mode: 'koth', serverTimeMs: 2500 }, 2500, {
      alive: true,
      localPlayerId: 'victim',
      localTeam: 1,
    });
    expect(kc.isActive()).toBe(false);
    expect(kc.getBufferedCount()).toBe(1);

    // 3. Mid-killcam round change detected automatically inside recordFrame()
    primeAndTrigger();
    kc.recordFrame({ ...baseSnaps[19], roundNumber: 2, serverTimeMs: 2500 }, 2500, {
      alive: true,
      localPlayerId: 'victim',
      localTeam: 1,
    });
    expect(kc.isActive()).toBe(false);
    expect(kc.getBufferedCount()).toBe(1);

    // 4. Mid-killcam local team switch detected automatically inside recordFrame()
    primeAndTrigger();
    kc.recordFrame({ ...baseSnaps[19], serverTimeMs: 2500 }, 2500, {
      alive: true,
      localPlayerId: 'victim',
      localTeam: 2,
    });
    expect(kc.isActive()).toBe(false);
    expect(kc.getBufferedCount()).toBe(1);

    // 5. Explicit notifyMapSwitch / notifyModeSwitch / notifyRoundReset / notifyTeamSwitch
    for (const notify of [
      () => kc.notifyMapSwitch(),
      () => kc.notifyModeSwitch(),
      () => kc.notifyRoundReset(),
      () => kc.notifyTeamSwitch(),
    ]) {
      primeAndTrigger();
      notify();
      expect(kc.isActive()).toBe(false);
      expect(kc.getBufferedCount()).toBe(0);
    }

    // 6. Malformed/null snapshot safety
    expect(kc.recordFrame(null as unknown as WorldSnapshot)).toBe(false);
    expect(kc.recordFrame({} as unknown as WorldSnapshot)).toBe(false);
  });

  it('normalizes malformed/partial/NaN heatmap records without crashing and aborts hung fetches on fetchTimeoutMs', async () => {
    expect(normalizeRecentMatchRecord(null)).toBeNull();
    expect(normalizeRecentMatchRecord('bad')).toBeNull();
    expect(normalizeRecentMatchRecord([1, 2, 3])).toBeNull();

    // Hostile/partial match payload with wrong-length arrays, NaN scores, invalid mode, missing players
    const normalized = normalizeRecentMatchRecord({
      matchId: '',
      mapName: 'pbcup',
      mode: 'invalid_mode',
      scores: { 1: Number.NaN, 2: -999 },
      activeTeamCount: 99,
      durationMs: Number.POSITIVE_INFINITY,
      players: [null, 42, { name: 'ValidGuy', kills: Number.NaN, team: 99, accuracyPct: 999 }],
      heatmap: {
        width: 32,
        height: 32,
        layers: {
          eliminations: [Number.NaN, -5, 500, 128], // wrong length (4 instead of 1024) + out-of-range
          flagPaths: null,
          shotHotZones: 'corrupt',
        },
        peakValues: { eliminations: Number.NaN },
      },
      highlights: [null, { kind: 'bogus', team: 99 }],
    });

    expect(normalized).not.toBeNull();
    expect(normalized!.mode).toBe('ctf');
    expect(normalized!.activeTeamCount).toBe(2);
    expect(normalized!.scores[1]).toBe(0);
    expect(normalized!.scores[2]).toBe(0);
    expect(normalized!.heatmap.layers.eliminations.length).toBe(1024);
    expect(normalized!.heatmap.layers.eliminations[0]).toBe(0);
    expect(normalized!.heatmap.layers.eliminations[2]).toBe(255);
    expect(normalized!.heatmap.layers.eliminations[3]).toBe(128);
    expect(normalized!.heatmap.layers.flagPaths.length).toBe(1024);
    expect(normalized!.players.length).toBe(1);
    expect(normalized!.players[0].accuracyPct).toBe(100);

    // Canvas render of normalized hostile heatmap succeeds cleanly with 0 exceptions
    const mockCtx: CanvasContext2DLike = {
      fillStyle: '#000',
      strokeStyle: '#000',
      lineWidth: 1,
      clearRect() {},
      fillRect() {},
      beginPath() {},
      moveTo() {},
      lineTo() {},
      stroke() {},
    };
    const mockCanvas: CanvasLike = { width: 256, height: 256, getContext: () => mockCtx };
    const rendered = renderHeatmapToCanvas(mockCanvas, normalized!.heatmap, 'eliminations', { smooth: true });
    expect(rendered.renderedCells).toBe(1024);

    // Hung fetch triggers AbortController timeout gracefully -> error UI state, loading=false
    let signalAborted = false;
    const hungFetch = ((_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          signalAborted = true;
          reject(new Error('Aborted'));
        });
      })) as unknown as typeof fetch;

    const card = new MatchHeatmapCardController(null, {
      injectStyles: false,
      fetchTimeoutMs: 60,
      fetchImpl: hungFetch,
    });
    const res = await card.fetchRecentMatches('/api/matches/recent');
    expect(res).toEqual([]);
    expect(signalAborted).toBe(true);
    expect(card.getState().loading).toBe(false);
    expect(card.getState().error).toContain('timed out');
    card.destroy();
  });
});

describe('Wave 7 Hardening Regression: MapRepository cached world sounds & traversal hardening', () => {
  it('returns defensive shallow copies from cached listAvailableWorldSounds() and blocks double-encoded/control/drive/trailing-dot traversals', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dp3-w7-repo-'));
    try {
      fs.mkdirSync(path.join(tmpRoot, 'maps'), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, 'sound', 'world'), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, 'demos'), { recursive: true });
      fs.writeFileSync(path.join(tmpRoot, 'sound', 'world', 'cricket.wav'), 'RIFFTEST');
      fs.writeFileSync(path.join(tmpRoot, 'sound', 'world', 'rain.wav'), 'RIFFTEST');
      fs.writeFileSync(path.join(tmpRoot, 'demos', 'reel1.dm2'), 'DM2TEST');

      const repo = new MapRepository(tmpRoot);

      // 1. Cached listAvailableWorldSounds() immutability
      const first = repo.listAvailableWorldSounds();
      expect(first).toEqual(['cricket.wav', 'rain.wav']);
      first.push('mutated_evil.wav');
      first[0] = 'corrupted.wav';
      const second = repo.listAvailableWorldSounds();
      expect(second).toEqual(['cricket.wav', 'rain.wav']);
      expect(second).not.toBe(first);

      // 2. Legitimate resolves work & non-string getMap() falls back cleanly to builtin_speedball
      expect(repo.resolveWorldSoundPath('cricket.wav')).toBeTruthy();
      expect(repo.resolveDemoPath('reel1.dm2')).toBeTruthy();
      expect(repo.getMap(12345 as unknown as string).name).toBe('builtin_speedball');
      expect(repo.getMap(null as unknown as string).name).toBe('builtin_speedball');
      expect(repo.getMap(undefined as unknown as string).name).toBe('builtin_speedball');

      // 3. Double-encoded, control-char, drive-prefix, trailing-dot/space attacks strictly rejected!
      const badWorldPaths = [
        '%252e%252e/cricket.wav',
        'cricket.wav%00.txt',
        'cricket.wav\x00',
        'cricket.wav\n',
        'C:/Windows/win.ini',
        'C:cricket.wav',
        'cricket.wav.',
        'cricket.wav ',
        ' cricket.wav',
        '..\\cricket.wav',
        '.hidden.wav',
      ];
      for (const bad of badWorldPaths) {
        expect(repo.resolveWorldSoundPath(bad), `resolveWorldSoundPath(${JSON.stringify(bad)})`).toBeNull();
        expect(repo.resolveSafeAssetPath(`sound/world/${bad}`), `resolveSafeAssetPath(${JSON.stringify(bad)})`).toBeNull();
      }

      const badDemoPaths = [
        '%252e%252e.dm2',
        'reel1.dm2\x00',
        'C:reel1.dm2',
        'reel1.dm2.',
        'reel1.dm2 ',
        '../reel1.dm2',
        'sub/reel1.dm2',
      ];
      for (const bad of badDemoPaths) {
        expect(repo.resolveDemoPath(bad), `resolveDemoPath(${JSON.stringify(bad)})`).toBeNull();
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
