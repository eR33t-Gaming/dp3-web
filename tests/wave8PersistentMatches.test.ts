import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MarkerId, TeamId } from '../packages/sim/src/index.js';
import {
  DEFAULT_LEADERBOARD_LIMIT,
  MAX_LEADERBOARD_LIMIT,
  MIN_ACCURACY_LEADERBOARD_SHOTS,
  MatchAnalyticsCollector,
  computeArenaLeaderboard,
  type ArenaLeaderboardResponse,
  type MatchSummaryRecord,
  type PlayerAnalyticsSummary,
  type RecentMatchRecord,
} from '../apps/server/src/matchAnalytics.js';
import {
  MATCH_HISTORY_FILENAME,
  MAX_PERSISTED_MATCHES,
  MatchHistoryStore,
  resolveMatchStorePath,
  type PersistedMatchHistoryPayload,
} from '../apps/server/src/matchStore.js';
import { createDp3Server } from '../apps/server/src/index.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

const tempDirs: string[] = [];

function makeTempDataDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dp3-w8-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface RawHttpResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function rawHttpGet(port: number, rawPath: string): Promise<RawHttpResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'GET',
        path: rawPath,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        });
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function listenServer(srv: ReturnType<typeof createDp3Server>): Promise<number> {
  await new Promise<void>((resolve) => srv.httpServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = srv.httpServer.address();
  return typeof addr === 'object' && addr ? addr.port : 0;
}

function makePlayerSummary(
  overrides: Partial<PlayerAnalyticsSummary> & { id: string; name: string; team: TeamId },
): PlayerAnalyticsSummary {
  const shotsFired = overrides.shotsFired ?? 0;
  const directHits = overrides.directHits ?? 0;
  const accuracyPct =
    overrides.accuracyPct ??
    (shotsFired > 0 ? Math.round((Math.min(directHits, shotsFired) / shotsFired) * 1000) / 10 : 0);
  return {
    id: overrides.id,
    name: overrides.name,
    team: overrides.team,
    isBot: overrides.isBot ?? false,
    shotsFired,
    directHits,
    accuracyPct,
    hitZones: overrides.hitZones ?? { head: 0, torso: directHits, arm: 0, leg: 0 },
    kills: overrides.kills ?? 0,
    deaths: overrides.deaths ?? 0,
    captures: overrides.captures ?? 0,
    returns: overrides.returns ?? 0,
    assists: overrides.assists ?? 0,
    bestStreak: overrides.bestStreak ?? 0,
    favoriteMarker: overrides.favoriteMarker ?? 'autococker',
    ...(overrides.markerStats !== undefined ? { markerStats: overrides.markerStats } : {}),
    mvpScore: overrides.mvpScore ?? 0,
  };
}

function makeMatchSummary(
  overrides: Partial<MatchSummaryRecord> & {
    matchId: string;
    mapName: string;
    endedAtMs: number;
  },
): MatchSummaryRecord {
  const players = overrides.players ?? [];
  const startedAtMs = overrides.startedAtMs ?? Math.max(0, overrides.endedAtMs - 60_000);
  const scores = overrides.scores ?? { 1: 3, 2: 1 };
  const winningTeam = overrides.winningTeam === undefined ? 1 : overrides.winningTeam;
  const totalShots = players.reduce((acc, p) => acc + p.shotsFired, 0);
  const totalHits = players.reduce((acc, p) => acc + p.directHits, 0);
  const totalKills = players.reduce((acc, p) => acc + p.kills, 0);
  const totalCaptures = players.reduce((acc, p) => acc + p.captures, 0);
  const totalReturns = players.reduce((acc, p) => acc + p.returns, 0);

  return {
    matchId: overrides.matchId,
    roomId: overrides.roomId ?? 'room-1',
    mapName: overrides.mapName,
    mapTitle: overrides.mapTitle ?? overrides.mapName,
    mode: overrides.mode ?? 'ctf',
    startedAtMs,
    endedAtMs: overrides.endedAtMs,
    durationMs: overrides.durationMs ?? Math.max(0, overrides.endedAtMs - startedAtMs),
    activeTeamCount: overrides.activeTeamCount ?? 2,
    scores,
    teamColors: overrides.teamColors ?? { 1: 'purple', 2: 'blue' },
    winningTeam,
    roundsPlayed: overrides.roundsPlayed ?? 4,
    finalized: overrides.finalized ?? true,
    mvp:
      overrides.mvp !== undefined
        ? overrides.mvp
        : players.length > 0
          ? {
              playerId: players[0].id,
              name: players[0].name,
              team: players[0].team,
              mvpScore: players[0].mvpScore,
              kills: players[0].kills,
              captures: players[0].captures,
              accuracyPct: players[0].accuracyPct,
              bestStreak: players[0].bestStreak,
            }
          : null,
    totals: overrides.totals ?? {
      shotsFired: totalShots,
      directHits: totalHits,
      accuracyPct: totalShots > 0 ? Math.round((totalHits / totalShots) * 1000) / 10 : 0,
      kills: totalKills,
      captures: totalCaptures,
      returns: totalReturns,
      flagGrabs: totalCaptures,
      positionSamples: 10,
    },
    players,
    heatmap: overrides.heatmap ?? {
      width: 32,
      height: 32,
      bounds: { minX: -1024, maxX: 1024, minY: -1024, maxY: 1024 },
      layers: {
        eliminations: new Array<number>(1024).fill(0),
        flagPaths: new Array<number>(1024).fill(0),
        shotHotZones: new Array<number>(1024).fill(0),
      },
      peakValues: { eliminations: 0, flagPaths: 0, shotHotZones: 0 },
    },
    highlights: overrides.highlights ?? [],
  };
}

function buildCollectorMatch(opts: {
  matchId: string;
  mapName: string;
  mapTitle: string;
  startedAtMs: number;
  endedAtMs: number;
  winningTeam: TeamId | null;
  scores: { 1: number; 2: number };
  human1Name: string;
  human1Marker: MarkerId;
  human1Shots: number;
  human1Hits: number;
  human1Captures: number;
  human2Name: string;
  human2Marker: MarkerId;
  human2Shots: number;
  human2Hits: number;
  botName: string;
}): MatchSummaryRecord {
  const collector = new MatchAnalyticsCollector({
    matchId: opts.matchId,
    roomId: 'room-1',
    mapName: opts.mapName,
    mapTitle: opts.mapTitle,
    mode: 'ctf',
    teamColors: { 1: 'purple', 2: 'blue' },
    mapBounds: { minX: -1024, maxX: 1024, minY: -1024, maxY: 1024 },
    startedAtMs: opts.startedAtMs,
    scoreLimit: 3,
  });

  collector.registerPlayer({ id: 'h1', name: opts.human1Name, team: 1, isBot: false });
  collector.registerPlayer({ id: 'h2', name: opts.human2Name, team: 2, isBot: false });
  collector.registerPlayer({ id: 'b1', name: opts.botName, team: 2, isBot: true });

  for (let i = 0; i < opts.human1Shots; i++) {
    collector.recordShot({
      shooterId: 'h1',
      marker: opts.human1Marker,
      origin: [-100 + i * 5, 20, 24],
      timestampMs: opts.startedAtMs + 1_000 + i * 100,
    });
  }
  for (let i = 0; i < opts.human1Hits; i++) {
    collector.recordSplat(
      {
        id: i + 1,
        origin: [50, 20, 32],
        normal: [0, 1, 0],
        color: 'purple',
        radius: 12,
        shooterId: 'h1',
        hitPlayerId: 'b1',
        hitZone: i % 2 === 0 ? 'head' : 'torso',
      },
      opts.startedAtMs + 1_050 + i * 100,
    );
  }
  for (let i = 0; i < opts.human2Shots; i++) {
    collector.recordShot({
      shooterId: 'h2',
      marker: opts.human2Marker,
      origin: [200 - i * 5, -40, 24],
      timestampMs: opts.startedAtMs + 2_000 + i * 100,
    });
  }
  for (let i = 0; i < opts.human2Hits; i++) {
    collector.recordSplat(
      {
        id: 500 + i,
        origin: [-80, 10, 32],
        normal: [1, 0, 0],
        color: 'blue',
        radius: 12,
        shooterId: 'h2',
        hitPlayerId: 'h1',
        hitZone: 'torso',
      },
      opts.startedAtMs + 2_050 + i * 100,
    );
  }

  // Bot fires massive shots & gets kills — must remain excluded from public leaderboard!
  for (let i = 0; i < 40; i++) {
    collector.recordShot({
      shooterId: 'b1',
      marker: 'carbine',
      origin: [10, 10, 24],
      timestampMs: opts.startedAtMs + 3_000 + i * 50,
    });
    collector.recordSplat(
      {
        id: 1_000 + i,
        origin: [15, 15, 32],
        normal: [0, 0, 1],
        color: 'blue',
        radius: 12,
        shooterId: 'b1',
        hitPlayerId: 'h1',
        hitZone: 'head',
      },
      opts.startedAtMs + 3_025 + i * 50,
    );
  }

  collector.recordKill({
    killerId: 'h1',
    killerName: opts.human1Name,
    killerTeam: 1,
    victimId: 'b1',
    victimName: opts.botName,
    victimTeam: 2,
    marker: opts.human1Marker,
    origin: [50, 20, 24],
    timestampMs: opts.startedAtMs + 5_000,
  });
  collector.recordKill({
    killerId: 'h1',
    killerName: opts.human1Name,
    killerTeam: 1,
    victimId: 'h2',
    victimName: opts.human2Name,
    victimTeam: 2,
    marker: opts.human1Marker,
    origin: [80, 30, 24],
    timestampMs: opts.startedAtMs + 7_000,
  });
  collector.recordKill({
    killerId: 'h2',
    killerName: opts.human2Name,
    killerTeam: 2,
    victimId: 'h1',
    victimName: opts.human1Name,
    victimTeam: 1,
    marker: opts.human2Marker,
    origin: [-80, 10, 24],
    timestampMs: opts.startedAtMs + 10_000,
  });
  collector.recordKill({
    killerId: 'b1',
    killerName: opts.botName,
    killerTeam: 2,
    victimId: 'h1',
    victimName: opts.human1Name,
    victimTeam: 1,
    marker: 'carbine',
    origin: [-90, 15, 24],
    timestampMs: opts.startedAtMs + 12_000,
  });

  for (let c = 0; c < opts.human1Captures; c++) {
    collector.recordFlagEvent({
      kind: 'capture',
      playerId: 'h1',
      playerName: opts.human1Name,
      team: 1,
      origin: [-300, 0, 24],
      timestampMs: opts.startedAtMs + 15_000 + c * 5_000,
      scoresAfter: opts.scores,
      isWinningCapture: c === opts.human1Captures - 1 && opts.winningTeam === 1,
    });
  }
  collector.recordFlagEvent({
    kind: 'return',
    playerId: 'h2',
    playerName: opts.human2Name,
    team: 2,
    origin: [300, 0, 24],
    timestampMs: opts.startedAtMs + 18_000,
  });

  return collector.finalize({
    endedAtMs: opts.endedAtMs,
    scores: opts.scores,
    winningTeam: opts.winningTeam,
    roundsPlayed: 3,
  });
}

// ============================================================================
// 1. ATOMIC DISK PERSISTENCE ACROSS SIMULATED SERVER RESTART
// ============================================================================

describe('Wave 8 Team 1: Atomic disk persistence across simulated server restart', () => {
  it('persists realistic matches atomically with 0 leftover .tmp.* files and restores /api/matches/recent, /api/matches/:matchId & /api/leaderboard after restart', async () => {
    const dataDir = makeTempDataDir();
    const historyFile = path.join(dataDir, MATCH_HISTORY_FILENAME);

    const matchPbcup = buildCollectorMatch({
      matchId: 'match-pbcup-001',
      mapName: 'pbcup',
      mapTitle: 'Arctic Paint',
      startedAtMs: 1_700_000_000_000,
      endedAtMs: 1_700_000_060_000,
      winningTeam: 1,
      scores: { 1: 3, 2: 1 },
      human1Name: 'blitz',
      human1Marker: 'autococker',
      human1Shots: 12,
      human1Hits: 9,
      human1Captures: 2,
      human2Name: 'Viper',
      human2Marker: 'automag',
      human2Shots: 20,
      human2Hits: 14,
      botName: 'AimBot9000',
    });

    const matchBlitz = buildCollectorMatch({
      matchId: 'match-blitz-002',
      mapName: 'blitz',
      mapTitle: 'Blitz Speedball',
      startedAtMs: 1_700_000_100_000,
      endedAtMs: 1_700_000_180_000,
      winningTeam: 2,
      scores: { 1: 1, 2: 3 },
      human1Name: 'Blitz',
      human1Marker: 'autococker',
      human1Shots: 12,
      human1Hits: 9,
      human1Captures: 1,
      human2Name: 'Viper',
      human2Marker: 'spyder',
      human2Shots: 10,
      human2Hits: 4,
      botName: 'AimBot9000',
    });

    // Boot Server A and record matches across pbcup and blitz
    const serverA = createDp3Server({ pballDir: '__standalone__', dataDir, maxPlayersPerRoom: 8 });
    try {
      expect(serverA.matchStore.filePath).toBe(historyFile);
      expect(serverA.manager.matchStore.filePath).toBe(historyFile);

      serverA.manager.recordCompletedMatch(matchPbcup);
      serverA.manager.recordCompletedMatch(matchBlitz);

      // Verify on-disk persistence and zero leftover atomic temp files
      expect(fs.existsSync(historyFile)).toBe(true);
      const filesInDataDir = fs.readdirSync(dataDir);
      expect(filesInDataDir.filter((f) => f.includes('.tmp.'))).toEqual([]);
      expect(filesInDataDir).toEqual([MATCH_HISTORY_FILENAME]);

      const rawDisk = JSON.parse(fs.readFileSync(historyFile, 'utf8')) as PersistedMatchHistoryPayload;
      expect(rawDisk.version).toBe(1);
      expect(typeof rawDisk.updatedAtMs).toBe('number');
      expect(rawDisk.matches.map((m) => m.matchId)).toEqual(['match-blitz-002', 'match-pbcup-001']);
    } finally {
      serverA.httpServer.closeAllConnections?.();
      await serverA.close();
    }

    // Boot Server B on the SAME dataDir to simulate full process restart
    const serverB = createDp3Server({ pballDir: '__standalone__', dataDir, maxPlayersPerRoom: 8 });
    const portB = await listenServer(serverB);
    try {
      expect(serverB.manager.matchStore.size).toBe(2);
      expect(serverB.manager.matchHistory.size).toBe(2);

      // Re-submitting an already persisted matchId must NOT duplicate across restarts
      serverB.manager.recordCompletedMatch(matchBlitz);
      expect(serverB.manager.matchStore.size).toBe(2);

      // 1. GET /api/matches/recent -> newest-first with Cache-Control: no-store
      const recentRes = await fetch(`http://127.0.0.1:${portB}/api/matches/recent`);
      expect(recentRes.status).toBe(200);
      expect(recentRes.headers.get('content-type')).toMatch(/application\/json/i);
      expect(recentRes.headers.get('cache-control')).toBe('no-store');
      const recentBody = (await recentRes.json()) as {
        ok: boolean;
        count: number;
        matches: RecentMatchRecord[];
      };
      expect(recentBody.ok).toBe(true);
      expect(recentBody.count).toBe(2);
      expect(recentBody.matches.map((m) => m.matchId)).toEqual([
        'match-blitz-002',
        'match-pbcup-001',
      ]);
      expect(recentBody.matches[0].discordRecap.markdown).toContain('Blitz Speedball');
      expect(recentBody.matches[1].discordRecap.markdown).toContain('Arctic Paint');

      // 2. GET /api/matches/:matchId -> exact persisted match with recap & no-store
      const byIdRes = await fetch(`http://127.0.0.1:${portB}/api/matches/match-pbcup-001`);
      expect(byIdRes.status).toBe(200);
      expect(byIdRes.headers.get('content-type')).toMatch(/application\/json/i);
      expect(byIdRes.headers.get('cache-control')).toBe('no-store');
      const byIdBody = (await byIdRes.json()) as { ok: boolean; match: RecentMatchRecord };
      expect(byIdBody.ok).toBe(true);
      expect(byIdBody.match.matchId).toBe('match-pbcup-001');
      expect(byIdBody.match.mapName).toBe('pbcup');
      expect(byIdBody.match.scores).toEqual({ 1: 3, 2: 1 });
      expect(byIdBody.match.winningTeam).toBe(1);
      expect(byIdBody.match.heatmap.width).toBe(32);
      expect(byIdBody.match.heatmap.layers.shotHotZones.length).toBe(1024);
      expect(byIdBody.match.discordRecap).toBeDefined();
      expect(byIdBody.match.discordRecap.title).toContain('Arctic Paint');
      expect(byIdBody.match.discordRecap.fields.length).toBeGreaterThanOrEqual(2);

      // 3. GET /api/leaderboard -> exact persisted human rankings (bots excluded!) & no-store
      const lbRes = await fetch(`http://127.0.0.1:${portB}/api/leaderboard`);
      expect(lbRes.status).toBe(200);
      expect(lbRes.headers.get('content-type')).toMatch(/application\/json/i);
      expect(lbRes.headers.get('cache-control')).toBe('no-store');
      const lb = (await lbRes.json()) as ArenaLeaderboardResponse;
      expect(lb.ok).toBe(true);
      expect(lb.totalMatchesAnalyzed).toBe(2);
      expect(lb.mapFilter).toBeNull();
      expect(typeof lb.updatedAtMs).toBe('number');

      // Bot AimBot9000 must NOT appear in any leaderboard category
      for (const list of [
        lb.leaders.byMvp,
        lb.leaders.byCaptures,
        lb.leaders.byKills,
        lb.leaders.byAccuracy,
      ]) {
        expect(list.some((e) => e.name === 'AimBot9000')).toBe(false);
      }

      // Case-insensitive merge ("blitz" older + "Blitz" newer -> "Blitz")
      const blitzEntry = lb.leaders.byMvp.find((e) => e.name === 'Blitz')!;
      const viperEntry = lb.leaders.byMvp.find((e) => e.name === 'Viper')!;
      expect(blitzEntry).toBeDefined();
      expect(viperEntry).toBeDefined();
      expect(blitzEntry.matches).toBe(2);
      expect(blitzEntry.wins).toBe(1);
      expect(blitzEntry.kills).toBe(4);
      expect(blitzEntry.captures).toBe(3);
      expect(blitzEntry.shotsFired).toBe(24);
      expect(blitzEntry.directHits).toBe(18);
      expect(blitzEntry.accuracyPct).toBe(75);
      expect(blitzEntry.favoriteMarker).toBe('autococker');
      expect(blitzEntry.lastPlayedAtMs).toBe(1_700_000_180_000);

      expect(viperEntry.matches).toBe(2);
      expect(viperEntry.wins).toBe(1);
      expect(viperEntry.shotsFired).toBe(30);
      expect(viperEntry.directHits).toBe(18);
      expect(viperEntry.accuracyPct).toBe(60);
      expect(viperEntry.favoriteMarker).toBe('automag'); // 20 automag shots > 10 spyder shots

      // Both Blitz (75%, 24 shots) and Viper (60%, 30 shots) qualify for byAccuracy (>= 20 shots)
      expect(lb.leaders.byAccuracy.map((e) => e.name)).toEqual(['Blitz', 'Viper']);
    } finally {
      serverB.httpServer.closeAllConnections?.();
      await serverB.close();
    }
  });

  it('persists live GameRoom match completion across server restart with zero leftover temp files', async () => {
    const dataDir = makeTempDataDir();
    let capturedMatchId = '';

    const serverA = createDp3Server({ pballDir: '__standalone__', dataDir, maxPlayersPerRoom: 8 });
    try {
      const room = serverA.manager.assignRoomForJoin();
      room.analytics.registerPlayer({ id: 'live-h1', name: 'LivePlayer', team: 1, isBot: false });
      room.analytics.recordShot({
        shooterId: 'live-h1',
        marker: 'autococker',
        origin: [0, 0, 24],
        timestampMs: Date.now(),
      });
      const summaries = serverA.manager.listSummariesForRoom(room.id);
      room.world.matchOver = false;
      room.stepRealTime(Date.now(), summaries, 1);
      room.world.scores[1] = room.world.settings.scoreLimit;
      room.world.matchOver = true;
      room.stepRealTime(Date.now() + 16, summaries, 1);

      const latest = serverA.manager.matchStore.getLatest();
      expect(latest).toBeDefined();
      capturedMatchId = latest!.matchId;
      expect(fs.readdirSync(dataDir).filter((f) => f.includes('.tmp.'))).toEqual([]);
    } finally {
      serverA.httpServer.closeAllConnections?.();
      await serverA.close();
    }

    const serverB = createDp3Server({ pballDir: '__standalone__', dataDir, maxPlayersPerRoom: 8 });
    const portB = await listenServer(serverB);
    try {
      const res = await fetch(`http://127.0.0.1:${portB}/api/matches/${encodeURIComponent(capturedMatchId)}`);
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      const body = (await res.json()) as { ok: boolean; match: RecentMatchRecord };
      expect(body.ok).toBe(true);
      expect(body.match.matchId).toBe(capturedMatchId);
      expect(body.match.discordRecap).toBeDefined();
    } finally {
      serverB.httpServer.closeAllConnections?.();
      await serverB.close();
    }
  });
});

// ============================================================================
// 2. CORRUPT / EMPTY / TRUNCATED JSON STARTUP RECOVERY
// ============================================================================

describe('Wave 8 Team 1: Corrupt, empty, truncated & invalid-shape JSON startup recovery', () => {
  const corruptCases: ReadonlyArray<{ label: string; payload: string }> = [
    { label: 'truncated JSON', payload: '{truncated' },
    { label: 'empty file', payload: '' },
    { label: 'invalid-shape JSON', payload: '{"matches": "bad"}' },
  ];

  for (const tc of corruptCases) {
    it(`recovers cleanly from ${tc.label} on startup, serves empty history, and persists new matches atomically afterward`, async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const dataDir = makeTempDataDir();
      const historyFile = path.join(dataDir, MATCH_HISTORY_FILENAME);
      fs.writeFileSync(historyFile, tc.payload, 'utf8');

      // Direct MatchHistoryStore check
      const store = new MatchHistoryStore({ dataDir });
      expect(store.size).toBe(0);
      expect(store.list()).toEqual([]);
      expect(warnSpy).toHaveBeenCalled();

      // Full createDp3Server startup recovery check
      const srv = createDp3Server({ pballDir: '__standalone__', dataDir, maxPlayersPerRoom: 8 });
      const port = await listenServer(srv);
      try {
        const resEmpty = await fetch(`http://127.0.0.1:${port}/api/matches/recent`);
        expect(resEmpty.status).toBe(200);
        expect(resEmpty.headers.get('cache-control')).toBe('no-store');
        const bodyEmpty = (await resEmpty.json()) as { ok: boolean; count: number; matches: unknown[] };
        expect(bodyEmpty).toEqual({ ok: true, count: 0, matches: [] });

        // Persist a fresh match after recovery -> overwrites corrupt file atomically!
        const recoveredMatch = makeMatchSummary({
          matchId: 'match-after-recovery',
          mapName: 'pbcup',
          endedAtMs: 1_700_000_500_000,
          players: [
            makePlayerSummary({
              id: 'p1',
              name: 'Phoenix',
              team: 1,
              kills: 5,
              shotsFired: 25,
              directHits: 15,
              mvpScore: 550,
            }),
          ],
        });
        srv.manager.recordCompletedMatch(recoveredMatch);

        expect(fs.readdirSync(dataDir).filter((f) => f.includes('.tmp.'))).toEqual([]);
        const resAfter = await fetch(`http://127.0.0.1:${port}/api/matches/match-after-recovery`);
        expect(resAfter.status).toBe(200);
        const bodyAfter = (await resAfter.json()) as { ok: boolean; match: RecentMatchRecord };
        expect(bodyAfter.ok).toBe(true);
        expect(bodyAfter.match.matchId).toBe('match-after-recovery');
      } finally {
        srv.httpServer.closeAllConnections?.();
        await srv.close();
      }

      // Confirm clean reload after recovery write
      const reloaded = new MatchHistoryStore({ dataDir });
      expect(reloaded.size).toBe(1);
      expect(reloaded.get('match-after-recovery')?.mapName).toBe('pbcup');
    });
  }

  it('keeps private matches out of public reads, recaps and rankings before and after restart', async () => {
    const dataDir = makeTempDataDir();
    const historyFile = path.join(dataDir, MATCH_HISTORY_FILENAME);
    const make = (matchId: string, roomId: string, name: string, endedAtMs: number) =>
      makeMatchSummary({
        matchId, roomId, mapName: 'pbcup', endedAtMs,
        players: [makePlayerSummary({ id: name, name, team: 1, kills: 9, mvpScore: 99 })],
      });
    const open = make('public-match', 'room-1', 'PublicPlayer', 1000);
    const legacy = make('hidden-legacy', 'scrim-closed', 'PrivateLegacy', 2000);
    const tagged = { ...make('hidden-tagged', 'room-2', 'PrivateTagged', 3000), scrimSlug: 'closed' };
    const unknown = make('hidden-unknown', '', 'PrivateUnknown', 4000);
    const flagged = { ...make('hidden-flag', 'room-3', 'PrivateFlagged', 5000), isScrim: true };
    fs.writeFileSync(historyFile, JSON.stringify([legacy, open]));
    for (const initial of [true, false]) {
      const srv = createDp3Server({ pballDir: '__standalone__', dataDir });
      try {
        const port = await listenServer(srv);
        if (initial) {
          srv.manager.recordCompletedMatch(tagged);
          srv.manager.recordCompletedMatch(unknown);
          srv.manager.recordCompletedMatch(flagged);
        }
        expect(srv.manager.matchHistory.size).toBe(1);
        expect(srv.manager.matchStore.size).toBe(1);
        expect(srv.manager.matchStore.getLatest()?.matchId).toBe(open.matchId);
        const recent = await rawHttpGet(port, '/api/matches/recent?limit=1');
        expect(recent.status).toBe(200);
        expect(JSON.parse(recent.body)).toMatchObject({ count: 1, matches: [{ matchId: open.matchId }] });
        const all = await rawHttpGet(port, '/api/matches/recent');
        expect(JSON.parse(all.body).count).toBe(1);
        expect(all.body).not.toMatch(/Private|closed|hidden-/);
        expect(JSON.parse(all.body).matches[0].discordRecap).toBeTruthy();
        expect((await rawHttpGet(port, '/api/matches/public-match')).status).toBe(200);
        const missing = await rawHttpGet(port, '/api/matches/no-such-match');
        expect(missing.status).toBe(404);
        for (const match of [tagged, legacy, unknown, flagged]) {
          expect(srv.manager.matchStore.has(match.matchId)).toBe(false);
          const detail = await rawHttpGet(port, '/api/matches/' + match.matchId);
          expect(detail.status).toBe(404);
          expect(detail.body).toBe(missing.body);
          expect(detail.headers['cache-control']).toBe('no-store');
        }
        const leaders = await rawHttpGet(port, '/api/leaderboard?map=pbcup');
        expect(JSON.parse(leaders.body)).toMatchObject({
          publicOnly: true, totalMatchesAnalyzed: 1, updatedAtMs: open.endedAtMs,
        });
        expect(leaders.body).toContain('PublicPlayer');
        expect(leaders.body).not.toContain('Private');
        // Visibility must not erase historical data on the next atomic save.
        expect(JSON.parse(fs.readFileSync(historyFile, 'utf8')).matches).toHaveLength(5);
      } finally {
        await srv.close();
      }
    }
  });

  it('tolerates legacy bare-array JSON while filtering out malformed entries', () => {
    const dataDir = makeTempDataDir();
    const historyFile = path.join(dataDir, MATCH_HISTORY_FILENAME);
    const valid = makeMatchSummary({
      matchId: 'bare-valid-1',
      mapName: 'blitz',
      endedAtMs: 1_700_000_900_000,
    });
    fs.writeFileSync(
      historyFile,
      JSON.stringify([valid, { matchId: '', mapName: 'bad' }, null, 'corrupt']),
      'utf8',
    );

    const store = new MatchHistoryStore({ dataDir });
    expect(store.size).toBe(1);
    expect(store.get('bare-valid-1')?.mapName).toBe('blitz');
  });
});

// ============================================================================
// 3. FIFO 100-MATCH CAP & IN-PLACE DEDUPLICATION
// ============================================================================

describe('Wave 8 Team 1: FIFO 100-match cap & in-place deduplication', () => {
  it('enforces MAX_PERSISTED_MATCHES = 100 newest-first on disk and updates existing matchId in-place without inflating size', () => {
    expect(MAX_PERSISTED_MATCHES).toBe(100);
    expect(MATCH_HISTORY_FILENAME).toBe('match-history.json');

    const dataDir = makeTempDataDir();
    const store = new MatchHistoryStore({ dataDir });

    // Push 115 distinct matches (m_01 .. m_115)
    for (let i = 1; i <= 115; i++) {
      const id = `m_${String(i).padStart(2, '0')}`;
      store.push(
        makeMatchSummary({
          matchId: id,
          mapName: i % 2 === 0 ? 'pbcup' : 'blitz',
          endedAtMs: 1_700_000_000_000 + i * 1_000,
          roundsPlayed: i,
        }),
      );
    }

    expect(store.size).toBe(100);
    const ids = store.list().map((m) => m.matchId);
    expect(ids.length).toBe(100);
    expect(ids[0]).toBe('m_115');
    expect(ids[99]).toBe('m_16');
    expect(store.has('m_01')).toBe(false);
    expect(store.has('m_15')).toBe(false);
    expect(store.has('m_16')).toBe(true);
    expect(store.has('m_115')).toBe(true);
    expect(store.getLatest()?.matchId).toBe('m_115');

    // Persisted disk file has exact 100 matches newest-first and 0 leftover .tmp.* files
    const historyFile = path.join(dataDir, MATCH_HISTORY_FILENAME);
    expect(fs.readdirSync(dataDir).filter((f) => f.includes('.tmp.'))).toEqual([]);
    const diskPayload = JSON.parse(fs.readFileSync(historyFile, 'utf8')) as PersistedMatchHistoryPayload;
    expect(diskPayload.version).toBe(1);
    expect(diskPayload.matches.length).toBe(100);
    expect(diskPayload.matches[0].matchId).toBe('m_115');
    expect(diskPayload.matches[99].matchId).toBe('m_16');

    // Updating an existing matchId replaces in-place without inflating count
    const updated = makeMatchSummary({
      matchId: 'm_100',
      mapName: 'pbcup',
      mapTitle: 'Updated Arctic Paint',
      endedAtMs: 1_700_000_100_000,
      roundsPlayed: 99,
      scores: { 1: 5, 2: 4 },
    });
    store.push(updated);
    expect(store.size).toBe(100);
    expect(store.get('m_100')?.mapTitle).toBe('Updated Arctic Paint');
    expect(store.get('m_100')?.roundsPlayed).toBe(99);
    expect(store.get('m_100')?.scores).toEqual({ 1: 5, 2: 4 });

    // Reload from disk verifies exact 100 matches + updated m_100 persisted
    const reloaded = new MatchHistoryStore({ dataDir });
    expect(reloaded.size).toBe(100);
    expect(reloaded.list()[0].matchId).toBe('m_115');
    expect(reloaded.list()[99].matchId).toBe('m_16');
    expect(reloaded.get('m_100')?.mapTitle).toBe('Updated Arctic Paint');
    expect(reloaded.get('m_100')?.roundsPlayed).toBe(99);

    // clear() empties memory and persists empty file atomically
    reloaded.clear();
    expect(reloaded.size).toBe(0);
    expect(fs.readdirSync(dataDir).filter((f) => f.includes('.tmp.'))).toEqual([]);
    expect(new MatchHistoryStore({ dataDir }).size).toBe(0);
  });
});

// ============================================================================
// 4. ARENA LEADERBOARD AGGREGATION & GET /api/leaderboard
// ============================================================================

describe('Wave 8 Team 1: computeArenaLeaderboard & GET /api/leaderboard', () => {
  it('merges player names case-insensitively keeping latest capitalization, excludes bots by default, totals all stats accurately, and enforces min 20 shotsFired on byAccuracy', () => {
    expect(DEFAULT_LEADERBOARD_LIMIT).toBe(10);
    expect(MAX_LEADERBOARD_LIMIT).toBe(50);
    expect(MIN_ACCURACY_LEADERBOARD_SHOTS).toBe(20);

    const m1 = makeMatchSummary({
      matchId: 'lb-m1',
      mapName: 'pbcup',
      endedAtMs: 1_700_000_010_000,
      winningTeam: 1,
      players: [
        makePlayerSummary({
          id: 'p-blitz-1',
          name: 'blitz',
          team: 1,
          isBot: false,
          kills: 6,
          deaths: 2,
          captures: 2,
          returns: 1,
          shotsFired: 15,
          directHits: 12,
          mvpScore: 1120,
          bestStreak: 4,
          favoriteMarker: 'automag',
          markerStats: { automag: { shots: 15, kills: 6 } },
        }),
        makePlayerSummary({
          id: 'p-sniper-1',
          name: 'LowVolSniper',
          team: 2,
          isBot: false,
          kills: 5,
          deaths: 1,
          captures: 0,
          returns: 2,
          shotsFired: 19,
          directHits: 19, // 100.0% accuracy, but ONLY 19 shots -> MUST be excluded from byAccuracy!
          mvpScore: 685,
          bestStreak: 5,
          favoriteMarker: 'pgp',
          markerStats: { pgp: { shots: 19, kills: 5 } },
        }),
        makePlayerSummary({
          id: 'p-bot-1',
          name: 'SuperBot',
          team: 1,
          isBot: true,
          kills: 99,
          deaths: 0,
          captures: 10,
          returns: 10,
          shotsFired: 100,
          directHits: 100,
          mvpScore: 9999,
          bestStreak: 50,
          favoriteMarker: 'carbine',
        }),
      ],
    });

    const m2 = makeMatchSummary({
      matchId: 'lb-m2',
      mapName: 'blitz',
      endedAtMs: 1_700_000_020_000,
      winningTeam: 2,
      players: [
        makePlayerSummary({
          id: 'p-blitz-2',
          name: 'Blitz', // Newer capitalization must win!
          team: 1,
          isBot: false,
          kills: 4,
          deaths: 3,
          captures: 1,
          returns: 3,
          shotsFired: 25,
          directHits: 14,
          mvpScore: 810,
          bestStreak: 3,
          favoriteMarker: 'autococker',
          markerStats: {
            autococker: { shots: 13, kills: 2 },
            automag: { shots: 12, kills: 2 }, // Cumulative automag = 27 > autococker 13!
          },
        }),
        makePlayerSummary({
          id: 'p-steady-1',
          name: 'SteadyAim',
          team: 2,
          isBot: false,
          kills: 8,
          deaths: 2,
          captures: 1,
          returns: 0,
          shotsFired: 20, // Exact boundary 20 shots -> MUST be included in byAccuracy!
          directHits: 16, // 80.0%
          mvpScore: 1060,
          bestStreak: 6,
          favoriteMarker: 'autococker',
          markerStats: { autococker: { shots: 20, kills: 8 } },
        }),
      ],
    });

    // Draw match (winningTeam: null) must NOT award wins
    const m3Draw = makeMatchSummary({
      matchId: 'lb-m3-draw',
      mapName: 'pbcup',
      endedAtMs: 1_700_000_030_000,
      winningTeam: null,
      scores: { 1: 2, 2: 2 },
      players: [
        makePlayerSummary({
          id: 'p-steady-2',
          name: 'SteadyAim',
          team: 1,
          isBot: false,
          kills: 2,
          deaths: 1,
          captures: 0,
          returns: 1,
          shotsFired: 0,
          directHits: 0,
          mvpScore: 260,
          bestStreak: 2,
          favoriteMarker: null,
        }),
      ],
    });

    // Pass newest-first AND oldest-first to verify identical capitalization & stats!
    const lbNewestFirst = computeArenaLeaderboard([m3Draw, m2, m1], { updatedAtMs: 999_999 });
    const lbOldestFirst = computeArenaLeaderboard([m1, m2, m3Draw], { updatedAtMs: 999_999 });
    expect(lbNewestFirst).toEqual(lbOldestFirst);

    expect(lbNewestFirst.ok).toBe(true);
    expect(lbNewestFirst.updatedAtMs).toBe(999_999);
    expect(lbNewestFirst.totalMatchesAnalyzed).toBe(3);
    expect(lbNewestFirst.mapFilter).toBeNull();

    // Bots strictly excluded by default
    expect(lbNewestFirst.leaders.byMvp.some((e) => e.name === 'SuperBot')).toBe(false);

    // Blitz merged entry exact totals across m1 + m2
    const blitz = lbNewestFirst.leaders.byMvp.find((e) => e.name === 'Blitz')!;
    expect(blitz).toEqual({
      name: 'Blitz',
      matches: 2,
      wins: 1,
      kills: 10,
      deaths: 5,
      captures: 3,
      returns: 4,
      shotsFired: 40,
      directHits: 26,
      accuracyPct: 65,
      mvpScore: 1930,
      bestStreak: 4,
      favoriteMarker: 'automag',
      lastPlayedAtMs: 1_700_000_020_000,
    });

    // SteadyAim exact totals across m2 (win) + m3 (draw -> no win!)
    const steady = lbNewestFirst.leaders.byMvp.find((e) => e.name === 'SteadyAim')!;
    expect(steady).toEqual({
      name: 'SteadyAim',
      matches: 2,
      wins: 1,
      kills: 10,
      deaths: 3,
      captures: 1,
      returns: 1,
      shotsFired: 20,
      directHits: 16,
      accuracyPct: 80,
      mvpScore: 1320,
      bestStreak: 6,
      favoriteMarker: 'autococker',
      lastPlayedAtMs: 1_700_000_030_000,
    });

    // LowVolSniper has 19/19 (100%), present in byMvp/byKills, EXCLUDED from byAccuracy!
    expect(lbNewestFirst.leaders.byMvp.some((e) => e.name === 'LowVolSniper')).toBe(true);
    expect(lbNewestFirst.leaders.byAccuracy.map((e) => e.name)).toEqual(['SteadyAim', 'Blitz']);
    expect(lbNewestFirst.leaders.byAccuracy.map((e) => e.accuracyPct)).toEqual([80, 65]);

    // Tiebreaker on byKills: SteadyAim (10 kills, 80% acc) beats Blitz (10 kills, 65% acc)
    expect(lbNewestFirst.leaders.byKills.map((e) => e.name)).toEqual([
      'SteadyAim',
      'Blitz',
      'LowVolSniper',
    ]);
    // byCaptures: Blitz (3) > SteadyAim (1) > LowVolSniper (0, 2 returns)
    expect(lbNewestFirst.leaders.byCaptures.map((e) => e.name)).toEqual([
      'Blitz',
      'SteadyAim',
      'LowVolSniper',
    ]);
    // byMvp: Blitz (1930) > SteadyAim (1320) > LowVolSniper (685)
    expect(lbNewestFirst.leaders.byMvp.map((e) => e.name)).toEqual([
      'Blitz',
      'SteadyAim',
      'LowVolSniper',
    ]);

    // Optional includeBots: true works when explicitly requested in library call
    const lbWithBots = computeArenaLeaderboard([m1, m2], { includeBots: true });
    expect(lbWithBots.leaders.byMvp[0].name).toBe('SuperBot');
  });

  it('supports GET /api/leaderboard?map=pbcup filtering, ?limit= clamping (1..50, invalid defaults to 10), and strictly excludes bots on HTTP', async () => {
    const dataDir = makeTempDataDir();
    const srv = createDp3Server({ pballDir: '__standalone__', dataDir, maxPlayersPerRoom: 8 });
    const port = await listenServer(srv);

    try {
      // Seed 14 distinct human players + 1 bot across pbcup (2 matches) and blitz (1 match)
      const pbcupPlayers: PlayerAnalyticsSummary[] = [];
      for (let i = 1; i <= 14; i++) {
        pbcupPlayers.push(
          makePlayerSummary({
            id: `p-${i}`,
            name: `Player${String(i).padStart(2, '0')}`,
            team: i % 2 === 1 ? 1 : 2,
            isBot: false,
            kills: 20 - i,
            deaths: i,
            captures: i <= 5 ? 6 - i : 0,
            returns: 1,
            shotsFired: 25,
            directHits: 24 - i,
            mvpScore: 2000 - i * 100,
            bestStreak: Math.max(1, 8 - Math.floor(i / 2)),
            favoriteMarker: 'autococker',
          }),
        );
      }
      pbcupPlayers.push(
        makePlayerSummary({
          id: 'bot-excluded',
          name: 'BotShouldNeverShow',
          team: 1,
          isBot: true,
          kills: 500,
          captures: 50,
          shotsFired: 100,
          directHits: 100,
          mvpScore: 99999,
        }),
      );

      srv.manager.recordCompletedMatch(
        makeMatchSummary({
          matchId: 'http-pbcup-1',
          mapName: 'pbcup',
          endedAtMs: 1_700_001_000_000,
          winningTeam: 1,
          players: pbcupPlayers,
        }),
      );
      srv.manager.recordCompletedMatch(
        makeMatchSummary({
          matchId: 'http-pbcup-2',
          mapName: 'pbcup',
          endedAtMs: 1_700_001_100_000,
          winningTeam: 2,
          players: [
            makePlayerSummary({
              id: 'p-1',
              name: 'Player01',
              team: 2,
              kills: 5,
              captures: 2,
              shotsFired: 20,
              directHits: 18,
              mvpScore: 1000,
              bestStreak: 5,
              favoriteMarker: 'autococker',
            }),
          ],
        }),
      );
      srv.manager.recordCompletedMatch(
        makeMatchSummary({
          matchId: 'http-blitz-1',
          mapName: 'blitz',
          endedAtMs: 1_700_001_200_000,
          winningTeam: 1,
          players: [
            makePlayerSummary({
              id: 'p-blitz-only',
              name: 'BlitzOnlyStar',
              team: 1,
              kills: 99,
              captures: 12,
              shotsFired: 30,
              directHits: 30,
              mvpScore: 9500,
              bestStreak: 15,
              favoriteMarker: 'automag',
            }),
          ],
        }),
      );

      // 1. ?map=pbcup sets mapFilter: 'pbcup' and excludes blitz match & BlitzOnlyStar
      const pbcupRes = await fetch(`http://127.0.0.1:${port}/api/leaderboard?map=pbcup`);
      expect(pbcupRes.status).toBe(200);
      expect(pbcupRes.headers.get('cache-control')).toBe('no-store');
      const pbcupBody = (await pbcupRes.json()) as ArenaLeaderboardResponse;
      expect(pbcupBody.ok).toBe(true);
      expect(pbcupBody.mapFilter).toBe('pbcup');
      expect(pbcupBody.totalMatchesAnalyzed).toBe(2);
      expect(pbcupBody.leaders.byMvp.length).toBe(10); // default limit 10 out of 14
      expect(pbcupBody.leaders.byMvp[0].name).toBe('Player01');
      expect(pbcupBody.leaders.byMvp[0].matches).toBe(2);
      expect(pbcupBody.leaders.byMvp[0].wins).toBe(2);
      expect(pbcupBody.leaders.byMvp.some((e) => e.name === 'BlitzOnlyStar')).toBe(false);
      expect(pbcupBody.leaders.byMvp.some((e) => e.name === 'BotShouldNeverShow')).toBe(false);

      // 2. ?limit=2 clamps cleanly to 2 entries per category
      const lim2Res = await fetch(`http://127.0.0.1:${port}/api/leaderboard?map=pbcup&limit=2`);
      expect(lim2Res.status).toBe(200);
      expect(lim2Res.headers.get('cache-control')).toBe('no-store');
      const lim2Body = (await lim2Res.json()) as ArenaLeaderboardResponse;
      expect(lim2Body.leaders.byMvp.length).toBe(2);
      expect(lim2Body.leaders.byCaptures.length).toBe(2);
      expect(lim2Body.leaders.byKills.length).toBe(2);
      expect(lim2Body.leaders.byAccuracy.length).toBe(2);

      // 3. ?limit=0 clamps to 1, ?limit=999 clamps to <=50 (all 14 pbcup humans), invalid ?limit=abc defaults to 10
      const lim0Body = (await (
        await fetch(`http://127.0.0.1:${port}/api/leaderboard?map=pbcup&limit=0`)
      ).json()) as ArenaLeaderboardResponse;
      expect(lim0Body.leaders.byMvp.length).toBe(1);

      const limBigBody = (await (
        await fetch(`http://127.0.0.1:${port}/api/leaderboard?map=pbcup&limit=999`)
      ).json()) as ArenaLeaderboardResponse;
      expect(limBigBody.leaders.byMvp.length).toBe(14);

      const limInvalidBody = (await (
        await fetch(`http://127.0.0.1:${port}/api/leaderboard?map=pbcup&limit=notanumber`)
      ).json()) as ArenaLeaderboardResponse;
      expect(limInvalidBody.leaders.byMvp.length).toBe(10);

      // 4. Even passing ?includeBots=true over HTTP MUST keep bots strictly excluded!
      const botsProbeBody = (await (
        await fetch(`http://127.0.0.1:${port}/api/leaderboard?includeBots=true&limit=50`)
      ).json()) as ArenaLeaderboardResponse;
      expect(botsProbeBody.leaders.byMvp.some((e) => e.name === 'BotShouldNeverShow')).toBe(false);
    } finally {
      srv.httpServer.closeAllConnections?.();
      await srv.close();
    }
  });
});

// ============================================================================
// 5. SECURITY, TRAVERSAL & ERROR HANDLING (400 / 404 + Cache-Control: no-store)
// ============================================================================

describe('Wave 8 Team 1: Security, path traversal & error handling on /api/matches/:matchId & /api/leaderboard', () => {
  it('rejects traversal, malformed encoding, invalid IDs & bad map filters with 400 and missing matches with 404 (all Cache-Control: no-store)', async () => {
    const srv = createDp3Server({ pballDir: '__standalone__', maxPlayersPerRoom: 8 });
    const port = await listenServer(srv);

    try {
      const badMatchPaths = [
        '/api/matches/..%2F..%2Fetc%2Fpasswd',
        '/api/matches/..',
        '/api/matches/%2e%2e',
        '/api/matches/.',
        '/api/matches/foo..bar',
        '/api/matches/bad%20id!',
        `/api/matches/${'x'.repeat(65)}`,
        '/api/matches/%E0%A4%A',
        '/api/matches/',
        '/api/matches/nested/path',
      ];

      for (const badPath of badMatchPaths) {
        const res = await rawHttpGet(port, badPath);
        expect(res.status, `${badPath} should return 400`).toBe(400);
        expect(res.headers['cache-control'], `${badPath} must set no-store`).toBe('no-store');
        const json = JSON.parse(res.body) as { ok: boolean; error: string };
        expect(json.ok, `${badPath} ok:false`).toBe(false);
        expect(typeof json.error).toBe('string');
      }

      // Missing match ID (including exact 64-char valid boundary) -> 404 { ok: false, error: 'Match not found' }
      for (const missingPath of [
        '/api/matches/does-not-exist-404',
        `/api/matches/${'x'.repeat(64)}`,
      ]) {
        const res = await fetch(`http://127.0.0.1:${port}${missingPath}`);
        expect(res.status, `${missingPath} should return 404`).toBe(404);
        expect(res.headers.get('cache-control')).toBe('no-store');
        const json = (await res.json()) as { ok: boolean; error: string };
        expect(json).toEqual({ ok: false, error: 'Match not found' });
      }

      // Traversal & bad map filters on /api/leaderboard -> 400 { ok: false } + Cache-Control: no-store
      const badLeaderboardPaths = [
        '/api/leaderboard?map=../../etc/passwd',
        '/api/leaderboard?map=..%2F..%2Fetc%2Fpasswd',
        '/api/leaderboard?map=bad%20map!',
        `/api/leaderboard?map=${'a'.repeat(65)}`,
      ];
      for (const badLbPath of badLeaderboardPaths) {
        const res = await rawHttpGet(port, badLbPath);
        expect(res.status, `${badLbPath} should return 400`).toBe(400);
        expect(res.headers['cache-control'], `${badLbPath} must set no-store`).toBe('no-store');
        const json = JSON.parse(res.body) as { ok: boolean; error: string };
        expect(json.ok).toBe(false);
        expect(typeof json.error).toBe('string');
      }
    } finally {
      srv.httpServer.closeAllConnections?.();
      await srv.close();
    }
  });
});

// ============================================================================
// 6. IN-MEMORY TEST ISOLATION, PATH RESOLUTION, .gitignore & HYGIENE
// ============================================================================

describe('Wave 8 Team 1: In-memory isolation, resolveMatchStorePath, .gitignore & open-source hygiene', () => {
  it('keeps createDp3Server() strictly in-memory when dataDir & DP3_DATA_DIR are unset and never writes .data/match-history.json to cwd', async () => {
    const prevEnv = process.env.DP3_DATA_DIR;
    delete process.env.DP3_DATA_DIR;
    const cwdDefaultFile = path.resolve(process.cwd(), '.data', MATCH_HISTORY_FILENAME);
    const existedBefore = fs.existsSync(cwdDefaultFile);
    const mtimeBefore = existedBefore ? fs.statSync(cwdDefaultFile).mtimeMs : null;

    const srv = createDp3Server({ pballDir: '__standalone__', maxPlayersPerRoom: 8 });
    try {
      expect(srv.manager.matchStore.filePath).toBeNull();
      expect(srv.matchStore.filePath).toBeNull();

      srv.manager.recordCompletedMatch(
        makeMatchSummary({
          matchId: 'in-memory-only-1',
          mapName: 'pbcup',
          endedAtMs: 1_700_002_000_000,
        }),
      );
      expect(srv.manager.matchStore.size).toBe(1);
      expect(srv.manager.getMatchById('in-memory-only-1')?.matchId).toBe('in-memory-only-1');

      if (!existedBefore) {
        expect(fs.existsSync(cwdDefaultFile)).toBe(false);
      } else {
        expect(fs.statSync(cwdDefaultFile).mtimeMs).toBe(mtimeBefore);
      }
    } finally {
      srv.httpServer.closeAllConnections?.();
      await srv.close();
      if (prevEnv === undefined) {
        delete process.env.DP3_DATA_DIR;
      } else {
        process.env.DP3_DATA_DIR = prevEnv;
      }
    }
  });

  it('resolves MatchHistoryStore paths according to locked priority rules', () => {
    const prevEnv = process.env.DP3_DATA_DIR;
    const tempDir = makeTempDataDir();
    try {
      delete process.env.DP3_DATA_DIR;
      expect(resolveMatchStorePath()).toBeNull();
      expect(resolveMatchStorePath({})).toBeNull();
      expect(resolveMatchStorePath({ enablePersistence: true })).toBe(
        path.resolve(process.cwd(), '.data', MATCH_HISTORY_FILENAME),
      );
      expect(resolveMatchStorePath({ dataDir: tempDir })).toBe(
        path.join(path.resolve(tempDir), MATCH_HISTORY_FILENAME),
      );

      process.env.DP3_DATA_DIR = tempDir;
      expect(resolveMatchStorePath()).toBe(
        path.join(path.resolve(tempDir), MATCH_HISTORY_FILENAME),
      );
      expect(resolveMatchStorePath({ dataDir: null })).toBeNull();
      expect(resolveMatchStorePath({ filePath: null })).toBeNull();
      expect(resolveMatchStorePath({ enablePersistence: false })).toBeNull();

      const customFile = path.join(tempDir, 'custom-history.json');
      expect(resolveMatchStorePath({ filePath: customFile, dataDir: null })).toBe(
        path.resolve(customFile),
      );
    } finally {
      if (prevEnv === undefined) {
        delete process.env.DP3_DATA_DIR;
      } else {
        process.env.DP3_DATA_DIR = prevEnv;
      }
    }
  });

  it('includes .data/ in .gitignore and keeps all 6 Wave 8 Team 1 files free of hardcoded user paths', () => {
    const gitignore = fs.readFileSync(path.join(REPO_ROOT, '.gitignore'), 'utf8');
    expect(gitignore).toMatch(/^\.data\/\r?$/m);

    const team1Files = [
      '.gitignore',
      'apps/server/src/matchStore.ts',
      'apps/server/src/matchAnalytics.ts',
      'apps/server/src/roomManager.ts',
      'apps/server/src/index.ts',
      'tests/wave8PersistentMatches.test.ts',
    ];
    const winUserPathRe = new RegExp('[A-Za-z]:\\\\' + 'Users\\\\', 'i');
    const winSlashUserPathRe = new RegExp('[A-Za-z]:/' + 'Users/', 'i');
    const macUserPathRe = new RegExp('/' + 'Users/[a-z0-9_-]+/', 'i');

    for (const rel of team1Files) {
      const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      expect(content, `${rel} must not contain Windows user paths`).not.toMatch(winUserPathRe);
      expect(content, `${rel} must not contain slash Windows user paths`).not.toMatch(winSlashUserPathRe);
      expect(content, `${rel} must not contain macOS user paths`).not.toMatch(macUserPathRe);
    }
  });
});
