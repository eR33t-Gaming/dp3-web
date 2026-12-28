import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SplatEvent, WorldSnapshot } from '../packages/sim/src/index.js';
import { buildBuiltinSpeedballMap } from '../packages/bsp/src/index.js';
import { MatchWorld } from '../packages/sim/src/index.js';
import {
  DEFAULT_HISTORY_LIMIT,
  DEFAULT_MULTI_KILL_WINDOW_MS,
  DEFAULT_SAMPLE_INTERVAL_MS,
  HEATMAP_CELL_COUNT,
  HEATMAP_GRID_SIZE,
  MAX_HIGHLIGHTS,
  MAX_MATCH_BYTES_BUDGET,
  MAX_PLAYERS,
  MatchAnalyticsCollector,
  MatchAnalyticsHistory,
  type RecentMatchRecord,
  formatDiscordMatchRecap,
  mapHitZoneToBucket,
} from '../apps/server/src/matchAnalytics.js';
import { createDp3Server } from '../apps/server/src/index.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const ANALYTICS_PATH = path.join(REPO_ROOT, 'apps', 'server', 'src', 'matchAnalytics.ts');

// ============================================================================
// 1. MIT HYGIENE GUARDRAIL
// ============================================================================

describe('Wave 4 Match Analytics: MIT open-source hygiene', () => {
  it('contains zero hardcoded user paths in apps/server/src/matchAnalytics.ts', () => {
    const src = fs.readFileSync(ANALYTICS_PATH, 'utf8');
    expect(src).not.toMatch(/[A-Za-z]:\\Users\\/);
    expect(src).not.toMatch(/\/Users\/[a-z0-9_-]+\//i);
  });
});

// ============================================================================
// 2. ACCURACY, HIT-ZONES, FAVORITE MARKER, STREAKS & MVP
// ============================================================================

describe('Wave 4 Match Analytics: accuracy, hit-zone breakdown, favorite marker & MVP', () => {
  it('maps HitZone values cleanly (merging arm_l & arm_r -> arm) and computes per-player accuracy & MVP', () => {
    expect(mapHitZoneToBucket('head')).toBe('head');
    expect(mapHitZoneToBucket('torso')).toBe('torso');
    expect(mapHitZoneToBucket('arm_l')).toBe('arm');
    expect(mapHitZoneToBucket('arm_r')).toBe('arm');
    expect(mapHitZoneToBucket('leg')).toBe('leg');
    expect(mapHitZoneToBucket(undefined)).toBeNull();

    const collector = new MatchAnalyticsCollector({
      matchId: 'match-acc-1',
      roomId: 'room-1',
      mapName: 'pbcup',
      mapTitle: 'Arctic Paint',
      mode: 'ctf',
      teamColors: { 1: 'purple', 2: 'blue' },
      mapBounds: { minX: -1024, maxX: 1024, minY: -1024, maxY: 1024 },
      startedAtMs: 1_000,
    });

    collector.registerPlayer({ id: 'p1', name: 'Blitz', team: 1, isBot: false });
    collector.registerPlayer({ id: 'p2', name: 'Jitspoe', team: 2, isBot: true });
    collector.registerPlayer({ id: 'p3', name: 'Helper', team: 1, isBot: true });

    // Blitz fires 8 autococker shots and 2 automag shots -> favoriteMarker = 'autococker'
    for (let i = 0; i < 8; i++) {
      collector.recordShot({ shooterId: 'p1', marker: 'autococker', origin: [0, 0, 24], timestampMs: 2_000 + i * 100 });
    }
    for (let i = 0; i < 2; i++) {
      collector.recordShot({ shooterId: 'p1', marker: 'automag', origin: [10, 10, 24], timestampMs: 3_000 + i * 100 });
    }

    // 5 direct player hits (head, torso, arm_l, arm_r, leg) + 2 wall misses (no hitPlayerId)
    const splatBase = (id: number, hitPlayerId?: string, hitZone?: SplatEvent['hitZone']): SplatEvent => ({
      id,
      origin: [100, 50, 40],
      normal: [0, 1, 0],
      color: 'purple',
      radius: 14,
      shooterId: 'p1',
      hitPlayerId,
      hitZone,
    });
    collector.recordSplat(splatBase(1, 'p2', 'head'), 2_100);
    collector.recordSplat(splatBase(2, 'p2', 'torso'), 2_200);
    collector.recordSplat(splatBase(3, 'p2', 'arm_l'), 2_300);
    collector.recordSplat(splatBase(4, 'p2', 'arm_r'), 2_400);
    collector.recordSplat(splatBase(5, 'p2', 'leg'), 2_500);
    collector.recordSplat(splatBase(6, undefined, undefined), 2_600); // wall splat — ignored for directHits
    collector.recordSplat(splatBase(7, undefined, undefined), 2_700);

    // Kills, assists, and flag capture
    collector.recordKill({
      killerId: 'p1',
      killerName: 'Blitz',
      killerTeam: 1,
      victimId: 'p2',
      victimName: 'Jitspoe',
      victimTeam: 2,
      marker: 'autococker',
      origin: [100, 50, 40],
      timestampMs: 2_500,
      assistPlayerId: 'p3',
    });
    collector.recordFlagEvent({
      kind: 'capture',
      playerId: 'p1',
      playerName: 'Blitz',
      team: 1,
      origin: [-400, 0, 24],
      timestampMs: 5_000,
      scoresAfter: { 1: 1, 2: 0 },
    });

    const summary = collector.finalize({ endedAtMs: 21_000, scores: { 1: 1, 2: 0 }, winningTeam: 1, roundsPlayed: 1 });
    expect(summary.finalized).toBe(true);
    expect(summary.durationMs).toBe(20_000);
    expect(summary.winningTeam).toBe(1);

    const blitz = summary.players.find((p) => p.id === 'p1')!;
    const jitspoe = summary.players.find((p) => p.id === 'p2')!;
    const helper = summary.players.find((p) => p.id === 'p3')!;

    expect(blitz.shotsFired).toBe(10);
    expect(blitz.directHits).toBe(5);
    expect(blitz.accuracyPct).toBeCloseTo(50, 1);
    expect(blitz.hitZones).toEqual({ head: 1, torso: 1, arm: 2, leg: 1 });
    expect(blitz.favoriteMarker).toBe('autococker');
    expect(blitz.kills).toBe(1);
    expect(blitz.captures).toBe(1);
    expect(blitz.bestStreak).toBe(1);

    expect(jitspoe.deaths).toBe(1);
    expect(helper.assists).toBe(1);
    expect(summary.mvp?.playerId).toBe('p1');
  });
});

// ============================================================================
// 3. HIGHLIGHTS: MULTI-KILL (<=4s vs >4s), CLUTCH LMS ROUND & DECISIVE CAPTURE
// ============================================================================

describe('Wave 4 Match Analytics: highlight detection', () => {
  it('detects <=4s multi-kill chains, ignores >4s chains, detects LMS clutch wins & decisive captures', () => {
    expect(DEFAULT_MULTI_KILL_WINDOW_MS).toBe(4_000);

    const collector = new MatchAnalyticsCollector({
      matchId: 'match-hl-1',
      roomId: 'room-1',
      mapName: 'blitz',
      mode: 'ctf',
      startedAtMs: 10_000,
      scoreLimit: 3,
    });

    collector.registerPlayer({ id: 'p1', name: 'Blitz', team: 1 });
    collector.registerPlayer({ id: 'e1', name: 'E1', team: 2 });
    collector.registerPlayer({ id: 'e2', name: 'E2', team: 2 });
    collector.registerPlayer({ id: 'e3', name: 'E3', team: 2 });

    // 3 kills within <= 4000ms consecutive gaps -> upgrades to a SINGLE Triple Kill highlight!
    collector.recordKill({ killerId: 'p1', killerName: 'Blitz', killerTeam: 1, victimId: 'e1', victimName: 'E1', victimTeam: 2, marker: 'autococker', timestampMs: 12_000 });
    collector.recordKill({ killerId: 'p1', killerName: 'Blitz', killerTeam: 1, victimId: 'e2', victimName: 'E2', victimTeam: 2, marker: 'autococker', timestampMs: 14_500 });
    collector.recordKill({ killerId: 'p1', killerName: 'Blitz', killerTeam: 1, victimId: 'e3', victimName: 'E3', victimTeam: 2, marker: 'autococker', timestampMs: 18_000 });

    // Next kill > 4000ms later (gap = 5000ms) -> breaks chain, does NOT create another multi-kill
    collector.recordKill({ killerId: 'p1', killerName: 'Blitz', killerTeam: 1, victimId: 'e1', victimName: 'E1', victimTeam: 2, marker: 'autococker', timestampMs: 23_000 });

    // Round win with 2 survivors -> NOT a clutch round
    collector.recordRoundWin({
      winningTeam: 1,
      roundNumber: 1,
      timestampMs: 25_000,
      survivingPlayerIds: ['p1', 'ally2'],
      scoresAfter: { 1: 1, 2: 0 },
    });

    // Round win with exactly 1 survivor -> Last-Man-Standing clutch highlight!
    collector.recordRoundWin({
      winningTeam: 1,
      roundNumber: 2,
      timestampMs: 35_000,
      survivingPlayerIds: ['p1'],
      scoresAfter: { 1: 2, 2: 0 },
    });

    // Winning / decisive flag capture (score reaches scoreLimit = 3)
    collector.recordFlagEvent({
      kind: 'capture',
      playerId: 'p1',
      playerName: 'Blitz',
      team: 1,
      origin: [-200, 40, 24],
      timestampMs: 42_000,
      scoresAfter: { 1: 3, 2: 1 },
      isWinningCapture: true,
    });

    const summary = collector.finalize({ endedAtMs: 45_000, scores: { 1: 3, 2: 1 }, winningTeam: 1, roundsPlayed: 3 });

    const multiKills = summary.highlights.filter((h) => h.kind === 'multi_kill');
    const clutches = summary.highlights.filter((h) => h.kind === 'clutch_round');
    const decisive = summary.highlights.filter((h) => h.kind === 'decisive_capture');

    expect(multiKills.length).toBe(1);
    expect(multiKills[0].count).toBe(3);
    expect(multiKills[0].label).toMatch(/triple/i);

    expect(clutches.length).toBe(1);
    expect(clutches[0].playerId).toBe('p1');
    expect(clutches[0].roundNumber).toBe(2);

    expect(decisive.length).toBe(1);
    expect(decisive[0].playerId).toBe('p1');

    // Highlights must be chronologically sorted
    for (let i = 1; i < summary.highlights.length; i++) {
      expect(summary.highlights[i].timestampMs).toBeGreaterThanOrEqual(summary.highlights[i - 1].timestampMs);
    }
  });
});

// ============================================================================
// 4. 32x32 HEATMAP CLAMPING, 0..255 NORMALIZATION & 2 Hz SAMPLING THROTTLE
// ============================================================================

describe('Wave 4 Match Analytics: 32x32 overhead heatmap & 2 Hz sampling throttle', () => {
  it('clamps out-of-bounds coordinates safely, normalizes 0..255, and throttles position sampling to ~2 Hz', () => {
    expect(HEATMAP_GRID_SIZE).toBe(32);
    expect(HEATMAP_CELL_COUNT).toBe(1024);
    expect(DEFAULT_SAMPLE_INTERVAL_MS).toBe(500);

    const collector = new MatchAnalyticsCollector({
      roomId: 'room-hm',
      mapName: 'pbcup',
      mode: 'ctf',
      mapBounds: { minX: -500, maxX: 500, minY: -500, maxY: 500 },
      sampleIntervalMs: 500,
      startedAtMs: 0,
    });

    // Out-of-bounds coordinates clamp cleanly to corner cells 0 and 1023
    collector.recordShot({ shooterId: 'p1', marker: 'autococker', origin: [-99_999, -99_999, 0], timestampMs: 100 });
    collector.recordShot({ shooterId: 'p1', marker: 'autococker', origin: [99_999, 99_999, 0], timestampMs: 200 });
    collector.recordShot({ shooterId: 'p1', marker: 'autococker', origin: [99_999, 99_999, 0], timestampMs: 300 });

    // Throttle check: only t=0 and t=500 should sample (~2 Hz)
    const carrier = [{ id: 'p1', team: 1 as const, alive: true, origin: [0, 0, 24] as [number, number, number], carryingFlagId: 'flag_blue' }];
    const nonCarrier = [{ id: 'p2', team: 2 as const, alive: true, origin: [200, 200, 24] as [number, number, number], carryingFlagId: null }];
    expect(collector.recordTickPositions(0, [...carrier, ...nonCarrier])).toBe(true);
    expect(collector.recordTickPositions(100, carrier)).toBe(false);
    expect(collector.recordTickPositions(499, carrier)).toBe(false);
    expect(collector.recordTickPositions(500, carrier)).toBe(true);

    const summary = collector.finalize({ endedAtMs: 2_000 });
    const { layers, peakValues } = summary.heatmap;

    expect(summary.heatmap.width).toBe(32);
    expect(summary.heatmap.height).toBe(32);
    expect(layers.shotHotZones.length).toBe(1024);
    expect(layers.flagPaths.length).toBe(1024);
    expect(layers.eliminations.length).toBe(1024);

    // Peak cell = 255, half-peak cell > 0 and < 255, all cells in 0..255
    expect(peakValues.shotHotZones).toBe(2);
    expect(layers.shotHotZones[1023]).toBe(255);
    expect(layers.shotHotZones[0]).toBeGreaterThanOrEqual(1);
    expect(layers.shotHotZones[0]).toBeLessThan(255);

    for (const layer of [layers.shotHotZones, layers.flagPaths, layers.eliminations]) {
      for (const v of layer) {
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThanOrEqual(255);
      }
    }

    // Only 2 sampled ticks at center for flag carrier (non-carrier at [200,200] not counted in flagPaths)
    expect(summary.totals.positionSamples).toBe(2);
    expect(peakValues.flagPaths).toBe(2);
  });
});

// ============================================================================
// 5. STRESS TEST (< 50 KB CAP), 4-TEAM, SNAPSHOT DELTA, HISTORY RING & DISCORD RECAP
// ============================================================================

describe('Wave 4 Match Analytics: <50KB cap under stress, 4-team, snapshot delta, history ring & Discord recap', () => {
  it('strictly enforces < 50 KB serialized budget under 10k shots, 2k kills, 100 players, & 500 highlights', () => {
    const collector = new MatchAnalyticsCollector({
      matchId: 'match-stress',
      roomId: 'room-stress',
      mapName: 'kaos',
      mapTitle: 'Kaos 4-Team',
      mode: 'ctf',
      activeTeamCount: 4,
      teamColors: { 1: 'red', 2: 'blue', 3: 'yellow', 4: 'purple' },
      mapBounds: { minX: -2048, maxX: 2048, minY: -2048, maxY: 2048 },
      startedAtMs: 1_000,
    });

    for (let i = 0; i < 100; i++) {
      const team = ((i % 4) + 1) as 1 | 2 | 3 | 4;
      collector.registerPlayer({ id: `p${i}`, name: `VeryLongTournamentPlayerCallsign_${i}`, team, isBot: i > 8 });
    }

    for (let i = 0; i < 10_000; i++) {
      collector.recordShot({
        shooterId: `p${i % 100}`,
        marker: i % 2 === 0 ? 'autococker' : 'automag',
        origin: [((i * 73) % 4000) - 2000, ((i * 131) % 4000) - 2000, 24],
        timestampMs: 2_000 + i * 5,
      });
    }

    for (let i = 0; i < 2_000; i++) {
      const killerIdx = i % 64;
      const victimIdx = (i + 1) % 64;
      collector.recordKill({
        killerId: `p${killerIdx}`,
        killerName: `VeryLongTournamentPlayerCallsign_${killerIdx}`,
        killerTeam: ((killerIdx % 4) + 1) as 1 | 2 | 3 | 4,
        victimId: `p${victimIdx}`,
        victimName: `VeryLongTournamentPlayerCallsign_${victimIdx}`,
        victimTeam: ((victimIdx % 4) + 1) as 1 | 2 | 3 | 4,
        marker: 'autococker',
        origin: [((i * 97) % 4000) - 2000, ((i * 53) % 4000) - 2000, 24],
        timestampMs: 3_000 + i * 20,
      });
    }

    for (let i = 0; i < 500; i++) {
      collector.recordFlagEvent({
        kind: 'capture',
        playerId: `p${i % 64}`,
        playerName: `VeryLongTournamentPlayerCallsign_${i % 64}`,
        team: ((i % 4) + 1) as 1 | 2 | 3 | 4,
        timestampMs: 50_000 + i * 100,
        isWinningCapture: true,
      });
    }

    const summary = collector.finalize({
      endedAtMs: 120_000,
      scores: { 1: 4, 2: 3, 3: 5, 4: 2 },
      winningTeam: 3,
      roundsPlayed: 14,
    });

    expect(summary.activeTeamCount).toBe(4);
    expect(summary.winningTeam).toBe(3);
    expect(summary.players.length).toBeLessThanOrEqual(MAX_PLAYERS);
    expect(summary.highlights.length).toBeLessThanOrEqual(MAX_HIGHLIGHTS);

    const serialized = JSON.stringify(summary);
    const bytes = Buffer.byteLength(serialized, 'utf8');
    expect(bytes).toBeLessThan(MAX_MATCH_BYTES_BUDGET);
    expect(collector.estimateSerializedBytes()).toBeLessThan(MAX_MATCH_BYTES_BUDGET);

    // 4-team Discord recap renders cleanly
    const recap = formatDiscordMatchRecap(summary);
    expect(recap.title).toContain('Kaos');
    expect(recap.fields.length).toBeGreaterThanOrEqual(2);
    expect(recap.markdown).toContain('Kaos');
    expect(typeof recap.colorHex).toBe('number');
  });

  it('deduplicates ingestSnapshotDelta, enforces MatchAnalyticsHistory FIFO ring, & formats draw Discord recaps', () => {
    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('r-snap', 'SnapRoom', map, 'ctf');
    world.addPlayer('h1', 'Blitz', false, 1);
    world.addPlayer('h2', 'Jitspoe', true, 2);

    const collector = new MatchAnalyticsCollector({
      matchId: 'match-snap',
      roomId: 'r-snap',
      mapName: map.name,
      mapTitle: map.title,
      mode: 'ctf',
      mapBounds: map.bounds,
      startedAtMs: 1_000,
    });

    const snap: WorldSnapshot = world.buildSnapshot([world.getSummary(8)], [
      { id: 901, origin: [0, 0, 24], normal: [0, 0, 1], color: 'purple', radius: 12, shooterId: 'h1', hitPlayerId: 'h2', hitZone: 'torso' },
    ]);
    snap.kills = [
      { id: 701, timeMs: 2_000, killerName: 'Blitz', killerTeam: 1, victimName: 'Jitspoe', victimTeam: 2, marker: 'autococker', cause: 'marker' },
    ];

    // Ingesting the exact same snapshot twice must NOT double-count kill #701 or splat #901
    collector.ingestSnapshotDelta(snap);
    collector.ingestSnapshotDelta(snap);
    const s = collector.finalize({ endedAtMs: 10_000, scores: { 1: 2, 2: 2 }, winningTeam: null });
    expect(s.totals.kills).toBe(1);
    expect(s.totals.directHits).toBe(1);

    const drawRecap = formatDiscordMatchRecap(s);
    expect(drawRecap.summaryLine).toMatch(/draw|tied/i);

    // FIFO history ring (default limit 25 + custom cap 3)
    const defaultHist = new MatchAnalyticsHistory();
    expect(DEFAULT_HISTORY_LIMIT).toBe(25);
    defaultHist.push(s);
    expect(defaultHist.size).toBe(1);
    expect(defaultHist.getLatest()?.matchId).toBe('match-snap');

    const hist = new MatchAnalyticsHistory(3);
    for (let i = 1; i <= 5; i++) {
      hist.push({ ...s, matchId: `m-${i}`, endedAtMs: 10_000 + i * 1_000 });
    }
    expect(hist.size).toBe(3);
    expect(hist.list().map((m) => m.matchId)).toEqual(['m-5', 'm-4', 'm-3']);
    expect(hist.get('m-1')).toBeUndefined();
    expect(hist.get('m-4')?.matchId).toBe('m-4');
    hist.clear();
    expect(hist.size).toBe(0);
  });
});

// ============================================================================
// 6. PHASE 2 LIVE HTTP SERVER WIRING (`GET /api/matches/recent`, DEDUPE & CLAMP)
// ============================================================================

describe('Wave 4 Phase 2: Live createDp3Server() GET /api/matches/recent & RoomManager match finalization', () => {
  it('serves HTTP 200 Cache-Control: no-store, records completed matches strictly once with 32x32 heatmap & discordRecap, and clamps ?limit=', async () => {
    const srv = createDp3Server({ pballDir: '__standalone__', maxPlayersPerRoom: 8 });
    await new Promise<void>((resolve) => srv.httpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      // 1. Empty state check + exact HTTP headers
      const resEmpty = await fetch(`http://127.0.0.1:${port}/api/matches/recent`);
      expect(resEmpty.status).toBe(200);
      expect(resEmpty.headers.get('content-type')).toMatch(/application\/json/i);
      expect(resEmpty.headers.get('cache-control')).toBe('no-store');
      const bodyEmpty = (await resEmpty.json()) as { ok: boolean; matches: RecentMatchRecord[]; count: number };
      expect(bodyEmpty.ok).toBe(true);
      expect(bodyEmpty.count).toBe(0);
      expect(bodyEmpty.matches).toEqual([]);

      // 2. Drive a real GameRoom to completion and step extra ticks to prove strictly ONE finalization (zero duplicates!)
      const room = srv.manager.assignRoomForJoin();
      room.analytics.recordShot({ shooterId: 'h1', marker: 'autococker', origin: [0, 0, 24], timestampMs: 1_000 });
      room.analytics.recordKill({
        killerId: 'h1',
        killerName: 'Blitz',
        killerTeam: 1,
        victimId: 'b1',
        victimName: 'Bot1',
        victimTeam: 2,
        marker: 'autococker',
        origin: [50, 50, 24],
        timestampMs: 1_500,
      });

      const summaries = srv.manager.listSummariesForRoom(room.id);
      room.world.matchOver = false;
      room.stepRealTime(summaries, 1);

      // Flip matchOver -> true and step 5 times; MUST finalize strictly once!
      room.world.scores[1] = room.world.settings.scoreLimit;
      room.world.matchOver = true;
      for (let t = 0; t < 5; t++) {
        room.stepRealTime(summaries, 1);
      }

      const resOne = await fetch(`http://127.0.0.1:${port}/api/matches/recent`);
      expect(resOne.status).toBe(200);
      expect(resOne.headers.get('cache-control')).toBe('no-store');
      const bodyOne = (await resOne.json()) as { ok: boolean; matches: RecentMatchRecord[]; count: number };
      expect(bodyOne.ok).toBe(true);
      expect(bodyOne.count).toBe(1);
      expect(bodyOne.matches.length).toBe(1);

      const m = bodyOne.matches[0];
      expect(m.finalized).toBe(true);
      expect(m.heatmap.width).toBe(32);
      expect(m.heatmap.height).toBe(32);
      expect(m.heatmap.layers.eliminations.length).toBe(1024);
      expect(m.heatmap.layers.flagPaths.length).toBe(1024);
      expect(m.heatmap.layers.shotHotZones.length).toBe(1024);
      expect(m.discordRecap).toBeDefined();
      expect(m.discordRecap.markdown.length).toBeGreaterThan(20);
      expect(m.discordRecap.fields.length).toBeGreaterThanOrEqual(2);
      expect(Buffer.byteLength(JSON.stringify(m), 'utf8')).toBeLessThan(MAX_MATCH_BYTES_BUDGET + 4_096);

      // 3. Verify match restart (matchOver true -> false -> true) records a clean 2nd match
      room.world.matchOver = false;
      room.stepRealTime(summaries, 1);
      room.world.matchOver = true;
      room.stepRealTime(summaries, 1);
      room.stepRealTime(summaries, 1);
      expect(srv.manager.listRecentMatches().length).toBe(2);

      // 4. Verify ?limit= clamping (min 1, max 25, exact subset returned)
      for (let i = 0; i < 4; i++) {
        srv.manager.matchHistory.push({ ...m, matchId: `extra-${i}`, endedAtMs: m.endedAtMs + (i + 1) * 1000 });
      }
      const resLim2 = (await (await fetch(`http://127.0.0.1:${port}/api/matches/recent?limit=2`)).json()) as {
        ok: boolean;
        matches: RecentMatchRecord[];
        count: number;
      };
      expect(resLim2.ok).toBe(true);
      expect(resLim2.count).toBe(2);
      expect(resLim2.matches.length).toBe(2);
      expect(resLim2.matches[0].matchId).toBe('extra-3');

      const resLim0 = (await (await fetch(`http://127.0.0.1:${port}/api/matches/recent?limit=0`)).json()) as {
        count: number;
      };
      expect(resLim0.count).toBe(1);

      const resLimBig = (await (await fetch(`http://127.0.0.1:${port}/api/matches/recent?limit=999`)).json()) as {
        count: number;
      };
      expect(resLimBig.count).toBe(6);
    } finally {
      await srv.close();
    }
  });
});
