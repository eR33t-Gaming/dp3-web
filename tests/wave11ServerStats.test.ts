import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  BspBrush,
  BspEntity,
  BspFace,
  BspMapData,
  BspSubModel,
  CONTENTS_SOLID,
  MASK_PLAYERSOLID,
  TeamId,
  Vec3,
  buildBuiltinSpeedballMap,
  parseBsp,
} from '../packages/bsp/src/index.js';
import { BotDirector } from '../packages/bots/src/index.js';
import {
  BOT_SKILL_PRESETS,
  BOT_SKILL_TUNING,
  BotSkillPreset,
  DEFAULT_BOT_SKILL,
  DEFAULT_ROOM_SETTINGS,
  MARKER_PROFILES,
  MapDynamicsController,
  MarkerId,
  MatchWorld,
  PLAYER_DUCK_MAXS,
  PLAYER_MINS,
  PLAYER_STAND_MAXS,
  SIM_DT,
  SIM_TICK_RATE,
  ServerMessage,
  SplatEvent,
  buildPublicRoomSettings,
  buildScrimRoomSettings,
  getEffectiveBotSkill,
  isBotSkillPreset,
  normalizeRoomSettings,
  resolveBotSkillTuning,
} from '../packages/sim/src/index.js';
import {
  DEFAULT_STATS_MAP_LIMIT,
  MAX_MATCH_BYTES_BUDGET,
  MAX_STATS_MAP_LIMIT,
  MatchAnalyticsCollector,
  MatchSummaryRecord,
  RecentMatchRecord,
  ServerStatsSummaryResponse,
  computeServerStatsSummary,
  type ArenaLeaderboardResponse,
} from '../apps/server/src/matchAnalytics.js';
import {
  MATCH_HISTORY_FILENAME,
  MatchHistoryStore,
} from '../apps/server/src/matchStore.js';
import {
  LiveStatusResponse,
  resolveEnvBotSkill,
} from '../apps/server/src/roomManager.js';
import { createDp3Server } from '../apps/server/src/index.js';

const LOCAL_PBALL_DIR =
  process.env.DP3_PBALL_DIR ||
  path.resolve(process.cwd(), '../DP3/DP3-RTX-main/Q2RTX/pball');

const tempDirs: string[] = [];

function makeTempDataDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dp3-w11-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function listenServer(srv: ReturnType<typeof createDp3Server>): Promise<number> {
  await new Promise<void>((resolve) => srv.httpServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = srv.httpServer.address();
  return typeof addr === 'object' && addr ? addr.port : 0;
}

function loadLocalBspMap(mapName: string): BspMapData | null {
  const bspPath = path.join(LOCAL_PBALL_DIR, 'maps', `${mapName}.bsp`);
  if (!fs.existsSync(bspPath)) return null;
  const entPath = path.join(LOCAL_PBALL_DIR, 'maps', `${mapName}.ent`);
  const entText =
    mapName !== 'castle1' && fs.existsSync(entPath)
      ? fs.readFileSync(entPath, 'latin1')
      : undefined;
  return parseBsp(new Uint8Array(fs.readFileSync(bspPath)), mapName, entText);
}

function makeSolidBox(
  index: number,
  mins: Vec3,
  maxs: Vec3,
  texture = 'pball/concrete',
): { brush: BspBrush; faces: BspFace[] } {
  const [x0, y0, z0] = mins;
  const [x1, y1, z1] = maxs;
  const brush: BspBrush = {
    index,
    contents: CONTENTS_SOLID,
    mins: [x0, y0, z0],
    maxs: [x1, y1, z1],
    sides: [
      { plane: { normal: [1, 0, 0], dist: x1, type: 0 }, surfaceFlags: 0 },
      { plane: { normal: [-1, 0, 0], dist: -x0, type: 0 }, surfaceFlags: 0 },
      { plane: { normal: [0, 1, 0], dist: y1, type: 1 }, surfaceFlags: 0 },
      { plane: { normal: [0, -1, 0], dist: -y0, type: 1 }, surfaceFlags: 0 },
      { plane: { normal: [0, 0, 1], dist: z1, type: 2 }, surfaceFlags: 0 },
      { plane: { normal: [0, 0, -1], dist: -z0, type: 2 }, surfaceFlags: 0 },
    ],
  };

  const makeFace = (vertices: Vec3[], normal: Vec3): BspFace => ({
    planeNum: 0,
    side: 0,
    texInfo: 0,
    vertices,
    uvs: vertices.map((v) => [v[0] + v[1], v[2]]),
    normal,
    surfaceFlags: 0,
    texture,
  });

  const faces: BspFace[] = [
    makeFace(
      [
        [x0, y0, z1],
        [x1, y0, z1],
        [x1, y1, z1],
        [x0, y1, z1],
      ],
      [0, 0, 1],
    ),
    makeFace(
      [
        [x0, y1, z0],
        [x1, y1, z0],
        [x1, y0, z0],
        [x0, y0, z0],
      ],
      [0, 0, -1],
    ),
    makeFace(
      [
        [x1, y0, z0],
        [x1, y1, z0],
        [x1, y1, z1],
        [x1, y0, z1],
      ],
      [1, 0, 0],
    ),
    makeFace(
      [
        [x0, y1, z0],
        [x0, y0, z0],
        [x0, y0, z1],
        [x0, y1, z1],
      ],
      [-1, 0, 0],
    ),
    makeFace(
      [
        [x1, y1, z0],
        [x0, y1, z0],
        [x0, y1, z1],
        [x1, y1, z1],
      ],
      [0, 1, 0],
    ),
    makeFace(
      [
        [x0, y0, z0],
        [x1, y0, z0],
        [x1, y0, z1],
        [x0, y0, z1],
      ],
      [0, -1, 0],
    ),
  ];

  return { brush, faces };
}

/**
 * Deterministic synthetic arena mirroring propaint1's exact chute geometry:
 *  - door_0 (*1): [2779,-464,869]..[2803,-392,973], angle=272, speed=400, wait=1, lip=-4
 *  - trigger_push (*2): [2628,-461,884]..[2869,-396,964], angle=181, speed=100 (1000 u/s -X)
 *  - Chute walls tightly flush at y=-464 (south) and y=-392 (north)
 *  - Positive-lip door_1 (*3) overlapping push (*4) to verify temporary pass-through & solid restoration
 *  - Ordinary non-overlapping door_2 (*5) in midfield to verify standard func_door behavior
 */
function buildSyntheticPropaintChuteMap(): BspMapData {
  const base = buildBuiltinSpeedballMap();
  const brushes: BspBrush[] = [];
  const faces: BspFace[] = [];
  let idx = 0;

  const addBox = (mins: Vec3, maxs: Vec3, texture = 'pball/concrete') => {
    const built = makeSolidBox(idx++, mins, maxs, texture);
    brushes.push(built.brush);
    faces.push(...built.faces);
  };

  // Floor, ceiling, and outer walls encompassing the propaint1 coordinate range
  addBox([1900, -800, 840], [3000, 800, 868]); // floor top = 868
  addBox([1900, -800, 1100], [3000, 800, 1140]); // ceiling
  addBox([1860, -840, 840], [1900, 840, 1140]); // west wall
  addBox([3000, -840, 840], [3040, 840, 1140]); // east wall
  addBox([1900, -840, 840], [3000, -800, 1140]); // south outer wall
  addBox([1900, 800, 840], [3000, 840, 1140]); // north outer wall

  // Chute #0 solid corridor walls (flush at y=-464 and y=-392, mirroring propaint1!)
  addBox([2628, -500, 868], [2920, -464, 980]); // south chute wall (y = -464)
  addBox([2628, -392, 868], [2920, -356, 980]); // north chute wall (y = -392)
  addBox([2628, -500, 974], [2920, -356, 1000]); // chute ceiling
  addBox([2920, -500, 868], [2952, -356, 1000]); // spawn bay back wall

  // Chute #1 solid corridor walls (positive lip test, y=[200..272])
  addBox([2628, 164, 868], [2920, 200, 980]);
  addBox([2628, 272, 868], [2920, 308, 980]);
  addBox([2628, 164, 974], [2920, 308, 1000]);
  addBox([2920, 164, 868], [2952, 308, 1000]);

  const worldSub: BspSubModel = {
    index: 0,
    mins: [1860, -840, 840],
    maxs: [3040, 840, 1140],
    origin: [0, 0, 0],
    headNode: 0,
    firstFace: 0,
    numFaces: faces.length,
  };

  const submodels: BspSubModel[] = [
    worldSub,
    {
      index: 1,
      mins: [2779, -464, 869],
      maxs: [2803, -392, 973],
      origin: [0, 0, 0],
      headNode: 0,
      firstFace: 0,
      numFaces: 0,
    },
    {
      index: 2,
      mins: [2628, -461, 884],
      maxs: [2869, -396, 964],
      origin: [0, 0, 0],
      headNode: 0,
      firstFace: 0,
      numFaces: 0,
    },
    {
      index: 3,
      mins: [2779, 200, 869],
      maxs: [2803, 272, 973],
      origin: [0, 0, 0],
      headNode: 0,
      firstFace: 0,
      numFaces: 0,
    },
    {
      index: 4,
      mins: [2628, 203, 884],
      maxs: [2869, 269, 964],
      origin: [0, 0, 0],
      headNode: 0,
      firstFace: 0,
      numFaces: 0,
    },
    {
      index: 5,
      mins: [2200, -36, 869],
      maxs: [2224, 36, 973],
      origin: [0, 0, 0],
      headNode: 0,
      firstFace: 0,
      numFaces: 0,
    },
  ];

  const entities: BspEntity[] = [
    { classname: 'worldspawn', properties: { message: 'Synthetic Propaint Chute' } },
    {
      classname: 'func_door',
      modelIndex: 1,
      angle: 272,
      properties: { model: '*1', angle: '272', speed: '400', wait: '1', lip: '-4' },
    },
    {
      classname: 'trigger_push',
      modelIndex: 2,
      angle: 181,
      properties: { model: '*2', angle: '181', speed: '100' },
    },
    {
      classname: 'func_door',
      modelIndex: 3,
      angle: 90,
      properties: { model: '*3', angle: '90', speed: '300', wait: '1', lip: '12' },
    },
    {
      classname: 'trigger_push',
      modelIndex: 4,
      angle: 180,
      properties: { model: '*4', angle: '180', speed: '100' },
    },
    {
      classname: 'func_door',
      modelIndex: 5,
      angle: 90,
      properties: { model: '*5', angle: '90', speed: '200', wait: '0.5', lip: '8' },
    },
  ];

  return {
    ...base,
    name: 'synthetic_propaint_chute',
    title: 'Synthetic Propaint Chute',
    bounds: { mins: [1860, -840, 840], maxs: [3040, 840, 1140] },
    brushes,
    faces,
    submodels,
    entities,
    doors: undefined,
    breakables: undefined,
    spawns: [
      { origin: [2890, -428, 893], yaw: Math.PI, team: 1 },
      { origin: [2890, -428, 893], yaw: Math.PI, team: 1 },
      { origin: [2020, 0, 893], yaw: 0, team: 2 },
      { origin: [2020, 80, 893], yaw: 0, team: 2 },
    ],
    flags: [
      { id: 'flag_0', origin: [2400, -428, 893], team: 1 },
      { id: 'flag_1', origin: [2050, 300, 893], team: 2 },
    ],
    bases: [
      { team: 1, mins: [2320, -520, 868], maxs: [2480, -340, 990], center: [2400, -428, 893] },
      { team: 2, mins: [1970, 220, 868], maxs: [2130, 380, 990], center: [2050, 300, 893] },
    ],
  };
}

function waitForWsMessage<T extends ServerMessage['type']>(
  ws: WebSocket,
  type: T,
  predicate?: (msg: Extract<ServerMessage, { type: T }>) => boolean,
  timeoutMs = 5000,
): Promise<Extract<ServerMessage, { type: T }>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMsg);
      reject(new Error(`Timed out waiting for WS message '${type}'`));
    }, timeoutMs);
    const onMsg = (raw: WebSocket.RawData, isBinary: boolean) => {
      if (isBinary) return;
      const parsed = JSON.parse(String(raw)) as ServerMessage;
      if (parsed.type === type) {
        const typed = parsed as Extract<ServerMessage, { type: T }>;
        if (!predicate || predicate(typed)) {
          clearTimeout(timer);
          ws.off('message', onMsg);
          resolve(typed);
        }
      }
    };
    ws.on('message', onMsg);
  });
}

function makeLegacyV1Match(overrides: {
  matchId: string;
  mapName: string;
  mapTitle: string;
  mode?: MatchSummaryRecord['mode'];
  endedAtMs: number;
  durationMs?: number;
  winningTeam: TeamId | null;
  scores: { 1: number; 2: number };
  players: MatchSummaryRecord['players'];
  extraProps?: Record<string, unknown>;
}): Record<string, unknown> {
  const durationMs = overrides.durationMs ?? 90_000;
  const startedAtMs = overrides.endedAtMs - durationMs;
  const totalShots = overrides.players.reduce((a, p) => a + p.shotsFired, 0);
  const totalHits = overrides.players.reduce((a, p) => a + p.directHits, 0);
  const totalKills = overrides.players.reduce((a, p) => a + p.kills, 0);
  const totalCaptures = overrides.players.reduce((a, p) => a + p.captures, 0);
  const totalReturns = overrides.players.reduce((a, p) => a + p.returns, 0);

  // Deliberately omits `weaponBreakdown` and `directHits`/`accuracyPct` on `markerStats` to mirror legacy v1 disk JSON
  return {
    matchId: overrides.matchId,
    roomId: 'room-1',
    mapName: overrides.mapName,
    mapTitle: overrides.mapTitle,
    mode: overrides.mode ?? 'ctf',
    startedAtMs,
    endedAtMs: overrides.endedAtMs,
    durationMs,
    activeTeamCount: 2,
    scores: overrides.scores,
    teamColors: { 1: 'purple', 2: 'blue' },
    winningTeam: overrides.winningTeam,
    roundsPlayed: 4,
    finalized: true,
    mvp: overrides.players[0]
      ? {
          playerId: overrides.players[0].id,
          name: overrides.players[0].name,
          team: overrides.players[0].team,
          mvpScore: overrides.players[0].mvpScore,
          kills: overrides.players[0].kills,
          captures: overrides.players[0].captures,
          accuracyPct: overrides.players[0].accuracyPct,
          bestStreak: overrides.players[0].bestStreak,
        }
      : null,
    totals: {
      shotsFired: totalShots,
      directHits: totalHits,
      accuracyPct: totalShots > 0 ? Math.round((totalHits / totalShots) * 1000) / 10 : 0,
      kills: totalKills,
      captures: totalCaptures,
      returns: totalReturns,
      flagGrabs: totalCaptures,
      positionSamples: 12,
    },
    players: overrides.players,
    heatmap: {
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
    highlights: [],
    ...(overrides.extraProps ?? {}),
  };
}

// ============================================================================
// 1. sv_bot_skill PRESETS, TUNING MONOTONICITY & BACKWARDS-COMPATIBLE SETTINGS
// ============================================================================

describe('Wave 11: sv_bot_skill presets, tuning monotonicity & settings backwards compatibility', () => {
  it('validates BOT_SKILL_PRESETS, DEFAULT_BOT_SKILL, isBotSkillPreset & getEffectiveBotSkill', () => {
    expect(BOT_SKILL_PRESETS).toEqual(['easy', 'normal', 'pro', 'adaptive']);
    expect(Object.isFrozen(BOT_SKILL_PRESETS)).toBe(true);
    expect(DEFAULT_BOT_SKILL).toBe('adaptive');

    for (const p of ['easy', 'normal', 'pro', 'adaptive']) {
      expect(isBotSkillPreset(p)).toBe(true);
    }
    for (const bad of ['', 'EASY', 'Pro', 'insane', 'hard', null, undefined, 0, 1, {}, []]) {
      expect(isBotSkillPreset(bad)).toBe(false);
    }

    expect(getEffectiveBotSkill()).toBe('adaptive');
    expect(getEffectiveBotSkill(null)).toBe('adaptive');
    expect(getEffectiveBotSkill(DEFAULT_ROOM_SETTINGS)).toBe('adaptive');
    expect(
      getEffectiveBotSkill({ ...DEFAULT_ROOM_SETTINGS, botSkill: 'bogus' as BotSkillPreset }),
    ).toBe('adaptive');
    expect(getEffectiveBotSkill({ ...DEFAULT_ROOM_SETTINGS, botSkill: 'easy' })).toBe('easy');
    expect(getEffectiveBotSkill({ ...DEFAULT_ROOM_SETTINGS, botSkill: 'normal' })).toBe('normal');
    expect(getEffectiveBotSkill({ ...DEFAULT_ROOM_SETTINGS, botSkill: 'pro' })).toBe('pro');
    expect(getEffectiveBotSkill({ ...DEFAULT_ROOM_SETTINGS, botSkill: 'adaptive' })).toBe('adaptive');
  });

  it('enforces strict BOT_SKILL_TUNING monotonicity (easy < normal < pro) & smooth resolveBotSkillTuning adaptive blending', () => {
    const { easy, normal, pro } = BOT_SKILL_TUNING;
    expect(Object.isFrozen(BOT_SKILL_TUNING)).toBe(true);
    expect(Object.isFrozen(easy)).toBe(true);
    expect(Object.isFrozen(normal)).toBe(true);
    expect(Object.isFrozen(pro)).toBe(true);

    // Monotonicity: easy is gentler than normal, which is gentler than pro
    expect(easy.reactionMs).toBeGreaterThan(normal.reactionMs);
    expect(normal.reactionMs).toBeGreaterThan(pro.reactionMs);
    expect(easy.aimSpreadRad).toBeGreaterThan(normal.aimSpreadRad);
    expect(normal.aimSpreadRad).toBeGreaterThan(pro.aimSpreadRad);
    expect(easy.leadFactor).toBeLessThan(normal.leadFactor);
    expect(normal.leadFactor).toBeLessThan(pro.leadFactor);
    expect(easy.fireRateScale).toBeLessThan(normal.fireRateScale);
    expect(normal.fireRateScale).toBeLessThan(pro.fireRateScale);
    expect(easy.strafeSkill).toBeLessThan(normal.strafeSkill);
    expect(normal.strafeSkill).toBeLessThan(pro.strafeSkill);
    expect(easy.grenadeSkill).toBeLessThan(normal.grenadeSkill);
    expect(normal.grenadeSkill).toBeLessThan(pro.grenadeSkill);

    // Direct preset resolution returns fresh copy (does not alias frozen table)
    const easyCopy = resolveBotSkillTuning('easy');
    expect(easyCopy).toEqual(easy);
    expect(easyCopy).not.toBe(easy);
    expect(resolveBotSkillTuning('normal')).toEqual(normal);
    expect(resolveBotSkillTuning('pro')).toEqual(pro);

    // Adaptive anchors & edge inputs (0, 0.5, 1, NaN, Infinity, clamped <0 / >1)
    expect(resolveBotSkillTuning('adaptive', 0)).toEqual(easy);
    expect(resolveBotSkillTuning('adaptive', 0.5)).toEqual(normal);
    expect(resolveBotSkillTuning('adaptive', 1)).toEqual(pro);
    expect(resolveBotSkillTuning('adaptive', Number.NaN)).toEqual(normal);
    expect(resolveBotSkillTuning('adaptive', Number.POSITIVE_INFINITY)).toEqual(normal);
    expect(resolveBotSkillTuning('adaptive', Number.NEGATIVE_INFINITY)).toEqual(normal);
    expect(resolveBotSkillTuning('adaptive')).toEqual(normal);
    expect(resolveBotSkillTuning('adaptive', -2.5)).toEqual(easy);
    expect(resolveBotSkillTuning('adaptive', 4.2)).toEqual(pro);

    // Mid-segment linear blends
    const lowMid = resolveBotSkillTuning('adaptive', 0.25);
    expect(lowMid.reactionMs).toBe(Math.round((easy.reactionMs + normal.reactionMs) / 2));
    expect(lowMid.aimSpreadRad).toBeGreaterThan(normal.aimSpreadRad);
    expect(lowMid.aimSpreadRad).toBeLessThan(easy.aimSpreadRad);

    const highMid = resolveBotSkillTuning('adaptive', 0.75);
    expect(highMid.reactionMs).toBe(Math.round((normal.reactionMs + pro.reactionMs) / 2));
    expect(highMid.leadFactor).toBeGreaterThan(normal.leadFactor);
    expect(highMid.leadFactor).toBeLessThan(pro.leadFactor);

    // Full smooth monotonic sweep across [0..1]
    let prev = resolveBotSkillTuning('adaptive', 0);
    for (let step = 1; step <= 20; step++) {
      const cur = resolveBotSkillTuning('adaptive', step / 20);
      expect(Number.isInteger(cur.reactionMs)).toBe(true);
      expect(cur.reactionMs).toBeLessThanOrEqual(prev.reactionMs);
      expect(cur.aimSpreadRad).toBeLessThanOrEqual(prev.aimSpreadRad);
      expect(cur.leadFactor).toBeGreaterThanOrEqual(prev.leadFactor);
      expect(cur.fireRateScale).toBeGreaterThanOrEqual(prev.fireRateScale);
      expect(cur.strafeSkill).toBeGreaterThanOrEqual(prev.strafeSkill);
      expect(cur.grenadeSkill).toBeGreaterThanOrEqual(prev.grenadeSkill);
      prev = cur;
    }
  });

  it('keeps DEFAULT_ROOM_SETTINGS & buildPublicRoomSettings/buildScrimRoomSettings strictly backwards compatible', () => {
    expect('botSkill' in DEFAULT_ROOM_SETTINGS).toBe(false);
    expect('botSkill' in buildPublicRoomSettings('ctf')).toBe(false);
    expect('botSkill' in buildScrimRoomSettings('ctf')).toBe(false);
    expect('botSkill' in normalizeRoomSettings()).toBe(false);

    const normalizedPro = normalizeRoomSettings({ botSkill: 'pro' });
    expect(normalizedPro.botSkill).toBe('pro');

    // Invalid botSkill is cleanly ignored without injecting a key or clobbering base
    const invalidNoBase = normalizeRoomSettings({
      botSkill: 'nightmare' as unknown as BotSkillPreset,
    });
    expect('botSkill' in invalidNoBase).toBe(false);

    const invalidWithBase = normalizeRoomSettings(
      { botSkill: 'nightmare' as unknown as BotSkillPreset },
      { ...DEFAULT_ROOM_SETTINGS, botSkill: 'easy' },
    );
    expect(invalidWithBase.botSkill).toBe('easy');

    expect(buildPublicRoomSettings('elim', { botSkill: 'easy' }).botSkill).toBe('easy');
    expect(buildScrimRoomSettings('ctf', { botSkill: 'pro' }).botSkill).toBe('pro');
  });
});

// ============================================================================
// 2. LIVE SERVER / WEBSOCKET sv_bot_skill WIRING & SV_BOT_SKILL ENV DEFAULT
// ============================================================================

describe('Wave 11: Live server/WS sv_bot_skill wiring, persistence & SV_BOT_SKILL env default', () => {
  it('supports update_settings, create_room, create_scrim with botSkill and persists across switch_map', async () => {
    const prevSv = process.env.SV_BOT_SKILL;
    const prevDp3 = process.env.DP3_BOT_SKILL;
    delete process.env.SV_BOT_SKILL;
    delete process.env.DP3_BOT_SKILL;

    const srv = createDp3Server({ pballDir: '__standalone__', maxPlayersPerRoom: 8 });
    const port = await listenServer(srv);
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);

    try {
      // Default room omits botSkill on settings (backwards-compat) while effective skill is 'adaptive'
      const initialRoom = srv.manager.rooms.get('room-1')!;
      expect('botSkill' in initialRoom.world.settings).toBe(false);
      expect(initialRoom.getEffectiveBotSkill()).toBe('adaptive');
      expect(initialRoom.getSummary().botSkill).toBe('adaptive');

      const welcome1P = waitForWsMessage(ws, 'welcome');
      await new Promise<void>((resolve, reject) => {
        ws.once('error', reject);
        ws.once('open', () => {
          ws.send(JSON.stringify({ type: 'join', name: 'SkillTester', binary: false }));
          resolve();
        });
      });
      const welcome1 = await welcome1P;
      expect(welcome1.roomId).toBe('room-1');
      expect('botSkill' in welcome1.settings).toBe(false);

      // 1. Live update_settings -> easy -> pro -> adaptive -> invalid ignored
      for (const skill of ['easy', 'pro', 'adaptive'] as const) {
        const metaP = waitForWsMessage(ws, 'meta', (m) => m.settings.botSkill === skill);
        ws.send(JSON.stringify({ type: 'update_settings', settings: { botSkill: skill } }));
        const meta = await metaP;
        expect(meta.settings.botSkill).toBe(skill);
        expect(initialRoom.getEffectiveBotSkill()).toBe(skill);
        expect(initialRoom.getSummary().botSkill).toBe(skill);
      }

      // Invalid update_settings value must preserve current 'adaptive' cleanly
      const metaInvalidP = waitForWsMessage(ws, 'meta');
      ws.send(
        JSON.stringify({
          type: 'update_settings',
          settings: { botSkill: 'godmode' as unknown as BotSkillPreset },
        }),
      );
      const metaInvalid = await metaInvalidP;
      expect(metaInvalid.settings.botSkill).toBe('adaptive');
      expect(initialRoom.getEffectiveBotSkill()).toBe('adaptive');

      // 2. Live create_room with botSkill: 'pro', then switch_map -> botSkill persists!
      const createWelcomeP = waitForWsMessage(ws, 'welcome', (m) => m.roomId !== welcome1.roomId);
      ws.send(
        JSON.stringify({
          type: 'create_room',
          mapName: 'builtin_speedball',
          mode: 'elim',
          botSkill: 'pro',
        }),
      );
      const createdWelcome = await createWelcomeP;
      const createdRoom = srv.manager.rooms.get(createdWelcome.roomId)!;
      expect(createdWelcome.settings.botSkill).toBe('pro');
      expect(createdRoom.getEffectiveBotSkill()).toBe('pro');
      expect(createdRoom.getSummary().botSkill).toBe('pro');

      const switchWelcomeP = waitForWsMessage(ws, 'welcome', (m) => m.roomId === createdRoom.id);
      ws.send(
        JSON.stringify({
          type: 'switch_map',
          mapName: 'builtin_speedball',
          mode: 'ctf',
        }),
      );
      const switchWelcome = await switchWelcomeP;
      expect(switchWelcome.settings.botSkill).toBe('pro');
      expect(createdRoom.world.mode).toBe('ctf');
      expect(createdRoom.getEffectiveBotSkill()).toBe('pro');

      // 3. Live create_scrim with botSkill: 'easy', plus persistence across switch_map
      const scrimWelcomeP = waitForWsMessage(ws, 'welcome', (m) => m.scrim?.slug === 'skill-pug');
      ws.send(
        JSON.stringify({
          type: 'create_scrim',
          slug: 'skill-pug',
          mapName: 'builtin_speedball',
          mode: 'ctf',
          botsEnabled: true,
          botSkill: 'easy',
        }),
      );
      const scrimWelcome = await scrimWelcomeP;
      const scrimRoom = srv.manager.getScrimRoom('skill-pug')!;
      expect(scrimRoom).toBeTruthy();
      expect(scrimWelcome.settings.botSkill).toBe('easy');
      expect(scrimRoom.getEffectiveBotSkill()).toBe('easy');
      expect(scrimRoom.getSummary().botSkill).toBe('easy');

      const scrimSwitchP = waitForWsMessage(ws, 'welcome', (m) => m.roomId === scrimRoom.id);
      ws.send(
        JSON.stringify({
          type: 'switch_map',
          mapName: 'builtin_speedball',
          mode: 'elim',
        }),
      );
      const scrimSwitch = await scrimSwitchP;
      expect(scrimSwitch.settings.botSkill).toBe('easy');
      expect(scrimRoom.getEffectiveBotSkill()).toBe('easy');
    } finally {
      ws.close();
      await srv.close();
      if (prevSv === undefined) delete process.env.SV_BOT_SKILL;
      else process.env.SV_BOT_SKILL = prevSv;
      if (prevDp3 === undefined) delete process.env.DP3_BOT_SKILL;
      else process.env.DP3_BOT_SKILL = prevDp3;
    }
  });

  it('honors SV_BOT_SKILL & DP3_BOT_SKILL env defaults cleanly while letting explicit per-room overrides win', async () => {
    expect(resolveEnvBotSkill({})).toBeUndefined();
    expect(resolveEnvBotSkill({ SV_BOT_SKILL: '  PRO ' })).toBe('pro');
    expect(resolveEnvBotSkill({ SV_BOT_SKILL: 'invalid', DP3_BOT_SKILL: 'Easy' })).toBe('easy');
    expect(resolveEnvBotSkill({ SV_BOT_SKILL: 'invalid', DP3_BOT_SKILL: 'nope' })).toBeUndefined();

    const prevSv = process.env.SV_BOT_SKILL;
    const prevDp3 = process.env.DP3_BOT_SKILL;
    process.env.SV_BOT_SKILL = 'PRO';
    delete process.env.DP3_BOT_SKILL;

    const srv = createDp3Server({ pballDir: '__standalone__', maxPlayersPerRoom: 8 });
    try {
      expect(srv.manager.defaultBotSkill).toBe('pro');
      const defaultRoom = srv.manager.rooms.get('room-1')!;
      expect(defaultRoom.world.settings.botSkill).toBe('pro');
      expect(defaultRoom.getEffectiveBotSkill()).toBe('pro');

      const inheritedPublic = srv.manager.createRoom('builtin_speedball', 'elim');
      expect(inheritedPublic.getEffectiveBotSkill()).toBe('pro');

      const overriddenPublic = srv.manager.createRoom('builtin_speedball', 'ctf', {
        botSkill: 'easy',
      });
      expect(overriddenPublic.getEffectiveBotSkill()).toBe('easy');

      const inheritedScrim = srv.manager.createOrJoinScrim('env-scrim', 'builtin_speedball', 'ctf');
      expect(inheritedScrim.room.getEffectiveBotSkill()).toBe('pro');
    } finally {
      await srv.close();
      if (prevSv === undefined) delete process.env.SV_BOT_SKILL;
      else process.env.SV_BOT_SKILL = prevSv;
      if (prevDp3 === undefined) delete process.env.DP3_BOT_SKILL;
      else process.env.DP3_BOT_SKILL = prevDp3;
    }
  });
});

// ============================================================================
// 3. propaint1 CHUTE FIX (SYNTHETIC + CONDITIONAL REAL propaint1.bsp)
// ============================================================================

describe('Wave 11: propaint1 chute door_0 vs trigger_push *2 overlap fix', () => {
  it('synthetic propaint1 chute: launches standing, crouching, drop-in, mid-close humans & bots smoothly with 0 snags/allsolid while ordinary func_door stays intact', () => {
    const map = buildSyntheticPropaintChuteMap();
    const world = new MatchWorld('w11-chute-syn', 'ChuteSyn', map, 'ctf', {
      ruleset: 'q2_un_nerfed',
      lagCompMode: 'off',
    });
    const bots = new BotDirector(world);
    const human = world.addPlayer('h1', 'ChuteRunner', false, 1);
    const bot = world.addPlayer('b1', 'ChuteBot', true, 1);
    const opp = world.addPlayer('b2', 'MidTarget', true, 2);
    opp.pmove.origin = [2050, 0, 893];
    opp.pmove.velocity = [0, 0, 0];

    // Clear any initial round countdown cleanly
    while (world.roundCountdownMs > 0) {
      world.step();
    }

    const assertZeroSolidEmbed = (origin: Vec3, ducked: boolean) => {
      const maxs = ducked ? PLAYER_DUCK_MAXS : PLAYER_STAND_MAXS;
      const tr = world.collider.traceBox(origin, origin, PLAYER_MINS, maxs, MASK_PLAYERSOLID);
      expect(tr.allsolid).toBe(false);
      expect(tr.startsolid).toBe(false);
    };

    const runHumanChutePass = (opts: {
      startOrigin: Vec3;
      crouch: boolean;
      forward: number;
    }) => {
      human.alive = true;
      human.pmove.origin = [...opts.startOrigin] as Vec3;
      human.pmove.velocity = [0, 0, 0];
      human.pmove.ducked = opts.crouch;
      human.pmove.onGround = false;
      // Keep bot safely parked out of chute while testing human runs
      bot.pmove.origin = [2050, -240, 893];
      bot.pmove.velocity = [0, 0, 0];

      let minVx = 0;
      let launchedPastChute = false;
      for (let t = 0; t < 45; t++) {
        world.applyHumanInput('h1', {
          seq: t + 1,
          dtMs: 16,
          forward: opts.forward,
          right: 0,
          yaw: Math.PI,
          pitch: 0,
          jump: false,
          crouch: opts.crouch,
          fire: false,
        });
        world.step();
        assertZeroSolidEmbed(human.pmove.origin, human.pmove.ducked);
        if (human.pmove.velocity[0] < minVx) minVx = human.pmove.velocity[0];
        if (human.pmove.origin[0] >= 2628 && human.pmove.origin[0] <= 2869) {
          // Never shoved through the south chute wall (y = -464)
          expect(human.pmove.origin[1] + PLAYER_MINS[1]).toBeGreaterThanOrEqual(-464.5);
          expect(human.pmove.origin[1] + PLAYER_STAND_MAXS[1]).toBeLessThanOrEqual(-391.5);
        }
        if (human.pmove.origin[0] < 2600) {
          launchedPastChute = true;
          break;
        }
      }
      expect(launchedPastChute).toBe(true);
      expect(minVx).toBeLessThan(-600);
    };

    // 1. Standing walk-in from spawn bay just east of trigger_push *2
    world.dynamics.reset();
    runHumanChutePass({ startOrigin: [2886, -428, 893], crouch: false, forward: 1 });

    // 2. Crouching entry through door_0 + trigger_push *2
    world.dynamics.reset();
    runHumanChutePass({ startOrigin: [2886, -428, 893], crouch: true, forward: 1 });

    // 3. Direct drop-in right into trigger_push *2 while door_0 is completely closed
    world.dynamics.reset();
    expect(world.dynamics.getDoorSnapshots()[0].state).toBe('closed');
    runHumanChutePass({ startOrigin: [2852, -428, 912], crouch: false, forward: 0 });

    // 4. Mid-close entry: let door_0 open, clear chute, wait for closing phase, then inject player
    world.dynamics.reset();
    human.pmove.origin = [2860, -428, 893];
    world.step();
    expect(world.dynamics.getDoorSnapshots()[0].state).toBe('open');
    human.pmove.origin = [2100, -428, 893];
    let sawClosing = false;
    for (let t = 0; t < 160; t++) {
      world.step();
      if (world.dynamics.getDoorSnapshots()[0].state === 'closing') {
        sawClosing = true;
        break;
      }
    }
    expect(sawClosing).toBe(true);
    runHumanChutePass({ startOrigin: [2855, -428, 893], crouch: false, forward: 0 });
    expect(world.dynamics.getDoorSnapshots()[0].state).toBe('open');

    // 5. Bot entering chute #0 launches smoothly out to midfield with 0 snags & 0 allsolid
    world.dynamics.reset();
    human.pmove.origin = [2050, -300, 893];
    bot.alive = true;
    bot.pmove.origin = [2864, -428, 893];
    bot.pmove.velocity = [0, 0, 0];
    let botExitedChute = false;
    for (let t = 0; t < 60; t++) {
      bots.updateBots();
      world.step();
      assertZeroSolidEmbed(bot.pmove.origin, bot.pmove.ducked);
      if (bot.pmove.origin[0] < 2600) {
        botExitedChute = true;
        break;
      }
    }
    expect(botExitedChute).toBe(true);

    // 6. Positive-lip push-overlapping door_1: temporarily non-solid while occupied, restores once clear
    world.dynamics.reset();
    expect(world.dynamics.getActiveSolidBoxes().some((b) => b.id === 'door_1')).toBe(true);
    human.pmove.origin = [2855, 236, 893];
    human.pmove.velocity = [0, 0, 0];
    bot.pmove.origin = [2050, -300, 893];
    let sawPassThrough = false;
    let exitedLipChute = false;
    for (let t = 0; t < 50; t++) {
      world.applyHumanInput('h1', {
        seq: 200 + t,
        dtMs: 16,
        forward: 0,
        right: 0,
        yaw: Math.PI,
        pitch: 0,
        jump: false,
        crouch: false,
        fire: false,
      });
      world.step();
      assertZeroSolidEmbed(human.pmove.origin, human.pmove.ducked);
      if (!world.dynamics.getActiveSolidBoxes().some((b) => b.id === 'door_1')) {
        sawPassThrough = true;
      }
      if (human.pmove.origin[0] < 2600) {
        exitedLipChute = true;
        break;
      }
    }
    expect(sawPassThrough).toBe(true);
    expect(exitedLipChute).toBe(true);
    // Step once more after chute is empty -> door_1 solid box restores cleanly!
    world.step();
    expect(world.dynamics.getActiveSolidBoxes().some((b) => b.id === 'door_1')).toBe(true);

    // 7. Ordinary non-overlapping func_door (door_2) still starts closed, blocks, opens on 56u proximity,
    //    waits, closes, and reverses cleanly when blocked!
    const dyn = new MapDynamicsController(map);
    const door2Snap = () => dyn.getDoorSnapshots().find((d) => d.id === 'door_2')!;
    const farPlayer = {
      id: 'p-door',
      alive: true,
      origin: [2050, 0, 893] as Vec3,
      velocity: [0, 0, 0] as Vec3,
      ducked: false,
      onGround: true,
    };
    let nowMs = 0;

    // Closed at rest & present as a solid blocking box
    expect(door2Snap().state).toBe('closed');
    expect(dyn.getActiveSolidBoxes().some((b) => b.id === 'door_2')).toBe(true);
    dyn.stepDoors(SIM_DT, [farPlayer], (nowMs += 16));
    expect(door2Snap().state).toBe('closed');

    // Approach within 56u proximity -> opens smoothly (closed -> opening -> open)
    farPlayer.origin = [2155, 0, 893];
    dyn.stepDoors(SIM_DT, [farPlayer], (nowMs += 16));
    expect(door2Snap().state).toBe('opening');
    for (let t = 0; t < 40; t++) {
      dyn.stepDoors(SIM_DT, [farPlayer], (nowMs += 16));
    }
    expect(door2Snap().state).toBe('open');
    expect(door2Snap().originOffset[1]).toBeGreaterThan(50);

    // Move away & wait past 0.5s waitMs -> transitions to closing
    farPlayer.origin = [2020, 0, 893];
    let enteredClosing = false;
    for (let t = 0; t < 80; t++) {
      dyn.stepDoors(SIM_DT, [farPlayer], (nowMs += 16));
      if (door2Snap().state === 'closing') {
        enteredClosing = true;
        break;
      }
    }
    expect(enteredClosing).toBe(true);

    // Step into closing doorway -> reverses cleanly back to 'opening'
    farPlayer.origin = [2212, 0, 893];
    dyn.stepDoors(SIM_DT, [farPlayer], (nowMs += 16));
    expect(door2Snap().state).toBe('opening');

    // Leave again -> closes all the way back to 'closed'
    for (let t = 0; t < 40; t++) {
      dyn.stepDoors(SIM_DT, [farPlayer], (nowMs += 16));
    }
    farPlayer.origin = [2020, 0, 893];
    for (let t = 0; t < 120; t++) {
      dyn.stepDoors(SIM_DT, [farPlayer], (nowMs += 16));
    }
    expect(door2Snap().state).toBe('closed');
    expect(door2Snap().originOffset[1]).toBeCloseTo(0, 3);
  });

  it('conditional real propaint1.bsp: all 4 spawn chutes launch smoothly with 0 snags & 0 allsolid (skips cleanly offline)', () => {
    const map = loadLocalBspMap('propaint1');
    if (!map) {
      // Offline CI without DP2 pball mount skips cleanly
      return;
    }

    const world = new MatchWorld('w11-propaint1-real', 'Propaint1Real', map, 'ctf', {
      ruleset: 'q2_un_nerfed',
      lagCompMode: 'off',
    });
    const doors = world.dynamics.getDoorSnapshots();
    expect(doors.length).toBeGreaterThanOrEqual(4);

    // Discover each chute pair (func_door overlapping a trigger_push) directly from the parsed BSP
    const pushEntities = map.entities.filter((e) => e.classname.toLowerCase() === 'trigger_push');
    const chutes: Array<{
      doorId: string;
      pushMins: Vec3;
      pushMaxs: Vec3;
      pushDirX: number;
    }> = [];

    for (const ent of pushEntities) {
      const mIdx =
        ent.modelIndex ??
        (typeof ent.properties.model === 'string' && ent.properties.model.startsWith('*')
          ? Number(ent.properties.model.slice(1))
          : undefined);
      if (mIdx === undefined) continue;
      const sub = map.submodels.find((s) => s.index === mIdx);
      if (!sub) continue;
      const pMins: Vec3 = [
        sub.mins[0] + sub.origin[0],
        sub.mins[1] + sub.origin[1],
        sub.mins[2] + sub.origin[2],
      ];
      const pMaxs: Vec3 = [
        sub.maxs[0] + sub.origin[0],
        sub.maxs[1] + sub.origin[1],
        sub.maxs[2] + sub.origin[2],
      ];
      const matchDoor = doors.find(
        (d) =>
          d.maxs[0] > pMins[0] &&
          d.mins[0] < pMaxs[0] &&
          d.maxs[1] > pMins[1] &&
          d.mins[1] < pMaxs[1] &&
          d.maxs[2] > pMins[2] &&
          d.mins[2] < pMaxs[2],
      );
      if (!matchDoor) continue;
      const ang = Number(ent.angle ?? ent.properties.angle ?? 0) * (Math.PI / 180);
      chutes.push({
        doorId: matchDoor.id,
        pushMins: pMins,
        pushMaxs: pMaxs,
        pushDirX: Math.cos(ang) >= 0 ? 1 : -1,
      });
    }
    expect(chutes.length).toBe(4);

    const runner = world.addPlayer('h-real', 'RealRunner', false, 1);
    while (world.roundCountdownMs > 0) {
      world.step();
    }

    // Test every chute in both standing and crouching direct-entry modes
    for (const chute of chutes) {
      const midY = (chute.pushMins[1] + chute.pushMaxs[1]) * 0.5;
      const midZ = Math.max(chute.pushMins[2] + 24, (chute.pushMins[2] + chute.pushMaxs[2]) * 0.5);
      const entryX =
        chute.pushDirX < 0 ? chute.pushMaxs[0] - 16 : chute.pushMins[0] + 16;

      for (const crouch of [false, true]) {
        world.dynamics.reset();
        runner.alive = true;
        runner.pmove.origin = [entryX, midY, midZ];
        runner.pmove.velocity = [0, 0, 0];
        runner.pmove.ducked = crouch;
        runner.pmove.onGround = false;

        let exited = false;
        let peakLaunchSpeed = 0;
        for (let t = 0; t < 45; t++) {
          world.applyHumanInput('h-real', {
            seq: t + 1,
            dtMs: 16,
            forward: 0,
            right: 0,
            yaw: chute.pushDirX < 0 ? Math.PI : 0,
            pitch: 0,
            jump: false,
            crouch,
            fire: false,
          });
          world.step();

          const maxs = runner.pmove.ducked ? PLAYER_DUCK_MAXS : PLAYER_STAND_MAXS;
          const tr = world.collider.traceBox(
            runner.pmove.origin,
            runner.pmove.origin,
            PLAYER_MINS,
            maxs,
            MASK_PLAYERSOLID,
          );
          expect(tr.allsolid).toBe(false);

          const alongSpeed = runner.pmove.velocity[0] * chute.pushDirX;
          if (alongSpeed > peakLaunchSpeed) peakLaunchSpeed = alongSpeed;

          const clearedExit =
            chute.pushDirX < 0
              ? runner.pmove.origin[0] < chute.pushMins[0] - 20
              : runner.pmove.origin[0] > chute.pushMaxs[0] + 20;
          if (clearedExit) {
            exited = true;
            break;
          }
        }
        expect(exited).toBe(true);
        expect(peakLaunchSpeed).toBeGreaterThan(500);
      }
    }

    // 8-bot live soak on real propaint1.bsp: zero allsolid embeds across 320 ticks
    const botWorld = new MatchWorld('w11-propaint1-soak', 'Propaint1Soak', map, 'ctf');
    const botDir = new BotDirector(botWorld);
    for (let i = 0; i < 8; i++) {
      botWorld.addPlayer(`bot-${i}`, `Bot${i}`, true, (i % 2 === 0 ? 1 : 2) as TeamId);
    }
    let allsolidCount = 0;
    for (let t = 0; t < 320; t++) {
      botDir.updateBots();
      botWorld.step();
      for (const p of botWorld.players.values()) {
        if (!p.alive) continue;
        const maxs = p.pmove.ducked ? PLAYER_DUCK_MAXS : PLAYER_STAND_MAXS;
        const tr = botWorld.collider.traceBox(
          p.pmove.origin,
          p.pmove.origin,
          PLAYER_MINS,
          maxs,
          MASK_PLAYERSOLID,
        );
        if (tr.allsolid) allsolidCount++;
      }
    }
    expect(allsolidCount).toBe(0);
  });
});

// ============================================================================
// 4. RICHER PER-WEAPON & PER-MAP STATS + LEGACY V1 BACKWARDS COMPATIBILITY
// ============================================================================

describe('Wave 11: Per-weapon breakdown, per-map stats & legacy v1 match-history compatibility', () => {
  it.each([false, true])('attributes an in-flight player hit with a later marker equipped (grenade %s)', (fromGrenade) => {
    const world = new MatchWorld('room-1', 'Test', buildBuiltinSpeedballMap(), 'tdm');
    const shooter = world.addPlayer('s', 'Shooter', false, 1);
    const target = world.addPlayer('t', 'Target', false, 2);
    while (world.roundCountdownMs > 0) world.step();
    const collector = new MatchAnalyticsCollector({
      roomId: 'room-1', mapName: 'builtin_speedball', mode: 'tdm', startedAtMs: world.serverTimeMs,
    });
    collector.ingestSnapshotDelta(world.buildSnapshot([], []));
    collector.recordShot({ shooterId: shooter.id, marker: 'autococker', origin: shooter.pmove.origin });
    const [x, y, z] = target.pmove.origin;
    // Step a real projectile through the collision and snapshot paths. Grenade
    // pellets also carry a marker internally, but cannot score a marker hit.
    world.projectiles.push({
      id: 1, ownerId: shooter.id, team: shooter.team, color: world.teamColors[1],
      marker: 'autococker', fromGrenade, origin: [x - 30, y, z], velocity: [1200, 0, 0],
      gravity: 0, dragPerSec: 0, spawnTimeMs: world.serverTimeMs,
      expiresAtMs: world.serverTimeMs + 500, ageSec: 0, ownerLagMs: 0,
      curvePhase: 0, curveAmp: 0, curveAccelMag: 0, curveDirH: 1, curveDirV: 1,
    });
    world.switchMarker(shooter, 'pgp');
    const { tickSplats } = world.step();
    const hit = tickSplats.find(s => s.hitPlayerId === target.id);
    expect(hit).toBeDefined();
    expect(hit?.grenadeBurst).toBeFalsy();
    const snap = world.buildSnapshot([], tickSplats);
    expect(snap.players.find(p => p.id === shooter.id)?.marker).toBe('pgp');
    collector.ingestSnapshotDelta(snap);
    const summary = collector.finalize({ endedAtMs: world.serverTimeMs, scores: { 1: 1, 2: 0 }, roundsPlayed: 1 });
    const stats = summary.players.find(p => p.id === shooter.id)?.markerStats;
    expect(stats?.pgp?.directHits ?? 0).toBe(0);
    expect(stats?.autococker?.directHits).toBe(fromGrenade ? 0 : 1);
    expect(stats?.autococker?.kills).toBe(fromGrenade ? 0 : 1);
    expect(summary.weaponBreakdown?.reduce((sum, m) => sum + m.directHits, 0)).toBe(fromGrenade ? 0 : 1);
  });

  it('populates per-player markerStats.{shots,directHits,kills,accuracyPct} & sorted top-level weaponBreakdown within <50KB budget', () => {
    const collector = new MatchAnalyticsCollector({
      matchId: 'w11-weapons-1',
      roomId: 'room-1',
      mapName: 'propaint1',
      mapTitle: 'Pro Paint 1',
      mode: 'ctf',
      startedAtMs: 10_000,
    });

    collector.registerPlayer({ id: 'p1', name: 'Blitz', team: 1, isBot: false });
    collector.registerPlayer({ id: 'p2', name: 'Viper', team: 2, isBot: false });
    collector.registerPlayer({ id: 'b1', name: 'BotAlpha', team: 2, isBot: true });

    // Blitz: 10 autococker shots, 6 hits (explicit + lastShotMarker fallback), 3 kills
    for (let i = 0; i < 10; i++) {
      collector.recordShot({
        shooterId: 'p1',
        marker: 'autococker',
        origin: [0, 0, 24],
        timestampMs: 11_000 + i * 50,
      });
    }
    const mkSplat = (
      id: number,
      shooterId: string,
      hitPlayerId: string,
      marker?: MarkerId,
      grenadeBurst?: boolean,
    ): SplatEvent => ({
      id,
      origin: [50, 0, 32],
      normal: [1, 0, 0],
      color: 'purple',
      radius: 12,
      shooterId,
      hitPlayerId,
      hitZone: 'torso',
      ...(marker ? { marker } : {}),
      ...(grenadeBurst ? { grenadeBurst: true } : {}),
    });
    // 3 explicit marker splats + 3 fallback-to-lastShotMarker splats = 6 autococker direct hits
    collector.recordSplat(mkSplat(1, 'p1', 'p2', 'autococker'), 11_100);
    collector.recordSplat(mkSplat(2, 'p1', 'p2', 'autococker'), 11_200);
    collector.recordSplat(mkSplat(3, 'p1', 'b1', 'autococker'), 11_300);
    collector.recordSplat(mkSplat(4, 'p1', 'b1'), 11_400);
    collector.recordSplat(mkSplat(5, 'p1', 'p2'), 11_500);
    collector.recordSplat(mkSplat(6, 'p1', 'b1'), 11_600);
    // Grenade burst splat + grenade kill must NOT pollute marker stats!
    collector.recordSplat(mkSplat(7, 'p1', 'b1', undefined, true), 11_700);
    collector.recordKill({
      killerId: 'p1',
      killerName: 'Blitz',
      killerTeam: 1,
      victimId: 'b1',
      victimName: 'BotAlpha',
      victimTeam: 2,
      marker: 'autococker',
      cause: 'grenade',
      timestampMs: 11_750,
    });
    for (let k = 0; k < 3; k++) {
      collector.recordKill({
        killerId: 'p1',
        killerName: 'Blitz',
        killerTeam: 1,
        victimId: k % 2 === 0 ? 'p2' : 'b1',
        victimName: k % 2 === 0 ? 'Viper' : 'BotAlpha',
        victimTeam: 2,
        marker: 'autococker',
        timestampMs: 12_000 + k * 5_000,
      });
    }

    // Blitz also uses pgp: 4 shots, 2 hits, 1 kill -> 50% accuracy
    for (let i = 0; i < 4; i++) {
      collector.recordShot({
        shooterId: 'p1',
        marker: 'pgp',
        origin: [10, 10, 24],
        timestampMs: 30_000 + i * 50,
      });
    }
    collector.recordSplat(mkSplat(8, 'p1', 'p2', 'pgp'), 30_200);
    collector.recordSplat(mkSplat(9, 'p1', 'p2'), 30_300);
    collector.recordKill({
      killerId: 'p1',
      killerName: 'Blitz',
      killerTeam: 1,
      victimId: 'p2',
      victimName: 'Viper',
      victimTeam: 2,
      marker: 'pgp',
      timestampMs: 30_400,
    });

    // Viper uses automag: 8 shots, 4 hits, 1 kill -> same kills as pgp, MORE shots -> sorts ahead of pgp!
    for (let i = 0; i < 8; i++) {
      collector.recordShot({
        shooterId: 'p2',
        marker: 'automag',
        origin: [-100, 0, 24],
        timestampMs: 32_000 + i * 50,
      });
    }
    for (let h = 0; h < 4; h++) {
      collector.recordSplat(mkSplat(20 + h, 'p2', 'p1', 'automag'), 32_500 + h * 50);
    }
    collector.recordKill({
      killerId: 'p2',
      killerName: 'Viper',
      killerTeam: 2,
      victimId: 'p1',
      victimName: 'Blitz',
      victimTeam: 1,
      marker: 'automag',
      timestampMs: 33_000,
    });

    const summary = collector.finalize({
      endedAtMs: 70_000,
      scores: { 1: 3, 2: 1 },
      winningTeam: 1,
      roundsPlayed: 4,
    });

    // Per-player markerStats checks
    const blitz = summary.players.find((p) => p.id === 'p1')!;
    expect(blitz.markerStats?.autococker).toEqual({
      shots: 10,
      directHits: 6,
      kills: 3,
      accuracyPct: 60,
    });
    expect(blitz.markerStats?.pgp).toEqual({
      shots: 4,
      directHits: 2,
      kills: 1,
      accuracyPct: 50,
    });

    // Top-level weaponBreakdown checks: sorted kills desc, shotsFired desc, directHits desc, marker asc
    expect(summary.weaponBreakdown).toBeDefined();
    expect(summary.weaponBreakdown).toEqual([
      {
        marker: 'autococker',
        label: MARKER_PROFILES.autococker.name,
        shotsFired: 10,
        directHits: 6,
        kills: 3,
        accuracyPct: 60,
      },
      {
        marker: 'automag',
        label: MARKER_PROFILES.automag.name,
        shotsFired: 8,
        directHits: 4,
        kills: 1,
        accuracyPct: 50,
      },
      {
        marker: 'pgp',
        label: MARKER_PROFILES.pgp.name,
        shotsFired: 4,
        directHits: 2,
        kills: 1,
        accuracyPct: 50,
      },
    ]);
    expect(Buffer.byteLength(JSON.stringify(summary), 'utf8')).toBeLessThan(MAX_MATCH_BYTES_BUDGET);

    // Match with zero weapon activity omits weaponBreakdown cleanly
    const emptyCollector = new MatchAnalyticsCollector({
      matchId: 'w11-empty-weapons',
      roomId: 'room-1',
      mapName: 'pbcup',
      mode: 'ctf',
      startedAtMs: 1_000,
    });
    const emptySummary = emptyCollector.finalize({ endedAtMs: 5_000 });
    expect(emptySummary.weaponBreakdown).toBeUndefined();

    // Stress check: heavy match with all 8 markers stays strictly < 50 KB
    const stressCollector = new MatchAnalyticsCollector({
      matchId: 'w11-stress-weapons',
      roomId: 'room-stress',
      mapName: 'kaos',
      mode: 'ctf',
      startedAtMs: 1_000,
    });
    const allMarkers: MarkerId[] = [
      'pgp',
      'trracer',
      'stingray',
      'vm68',
      'spyder',
      'carbine',
      'autococker',
      'automag',
    ];
    for (let i = 0; i < 80; i++) {
      stressCollector.registerPlayer({
        id: `sp${i}`,
        name: `StressPlayerCallsign_${i}`,
        team: ((i % 2) + 1) as TeamId,
      });
    }
    for (let i = 0; i < 2_000; i++) {
      const m = allMarkers[i % allMarkers.length];
      stressCollector.recordShot({
        shooterId: `sp${i % 80}`,
        marker: m,
        origin: [0, 0, 24],
        timestampMs: 2_000 + i * 10,
      });
      if (i % 4 === 0) {
        stressCollector.recordSplat(mkSplat(500 + i, `sp${i % 80}`, `sp${(i + 1) % 80}`, m), 2_005 + i * 10);
      }
    }
    const stressSummary = stressCollector.finalize({ endedAtMs: 90_000 });
    expect(stressSummary.weaponBreakdown?.length).toBe(8);
    expect(Buffer.byteLength(JSON.stringify(stressSummary), 'utf8')).toBeLessThan(
      MAX_MATCH_BYTES_BUDGET,
    );
  });

  it('loads legacy v1 match-history.json cleanly without error & aggregates legacy + new matches accurately in computeServerStatsSummary', () => {
    const dataDir = makeTempDataDir();
    const historyPath = path.join(dataDir, MATCH_HISTORY_FILENAME);

    // 1. Legacy v1 match #1 (pbcup, CTF, Team 1 win): NO weaponBreakdown, NO directHits/accuracyPct in markerStats
    const legacyPbcup = makeLegacyV1Match({
      matchId: 'legacy-v1-pbcup',
      mapName: 'pbcup',
      mapTitle: 'Arctic Paint',
      mode: 'ctf',
      endedAtMs: 1_700_000_060_000,
      durationMs: 60_000,
      winningTeam: 1,
      scores: { 1: 3, 2: 1 },
      players: [
        {
          id: 'h1',
          name: 'blitz',
          team: 1,
          isBot: false,
          shotsFired: 20,
          directHits: 10,
          accuracyPct: 50,
          hitZones: { head: 2, torso: 8, arm: 0, leg: 0 },
          kills: 5,
          deaths: 2,
          captures: 2,
          returns: 1,
          assists: 0,
          bestStreak: 3,
          favoriteMarker: 'autococker',
          markerStats: { autococker: { shots: 20, kills: 5 } },
          mvpScore: 950,
        },
        {
          id: 'b1',
          name: 'LegacyBot',
          team: 2,
          isBot: true,
          shotsFired: 10,
          directHits: 4,
          accuracyPct: 40,
          hitZones: { head: 0, torso: 4, arm: 0, leg: 0 },
          kills: 2,
          deaths: 5,
          captures: 1,
          returns: 0,
          assists: 0,
          bestStreak: 1,
          favoriteMarker: 'carbine',
          markerStats: { carbine: { shots: 10, kills: 2 } },
          mvpScore: 220,
        },
      ],
    });

    // 2. Legacy v1 match #2 (pbcup, Elim, DRAW, malformed non-array weaponBreakdown stripped safely!)
    const legacyDraw = makeLegacyV1Match({
      matchId: 'legacy-v1-draw',
      mapName: 'pbcup',
      mapTitle: 'Arctic Paint',
      mode: 'elim',
      endedAtMs: 1_700_000_180_000,
      durationMs: 120_000,
      winningTeam: null,
      scores: { 1: 2, 2: 2 },
      players: [
        {
          id: 'h2',
          name: 'Viper',
          team: 2,
          isBot: false,
          shotsFired: 12,
          directHits: 6,
          accuracyPct: 50,
          hitZones: { head: 1, torso: 5, arm: 0, leg: 0 },
          kills: 3,
          deaths: 3,
          captures: 0,
          returns: 2,
          assists: 1,
          bestStreak: 2,
          favoriteMarker: 'automag',
          markerStats: { automag: { shots: 12, kills: 3 } },
          mvpScore: 540,
        },
      ],
      extraProps: { weaponBreakdown: 'corrupt-legacy-string' },
    });

    // 3. New Wave 11 match (propaint1, CTF, Team 2 win, full weaponBreakdown + case-variant 'Blitz')
    const collectorNew = new MatchAnalyticsCollector({
      matchId: 'w11-propaint1-new',
      roomId: 'room-1',
      mapName: 'propaint1',
      mapTitle: 'Pro Paint 1',
      mode: 'ctf',
      startedAtMs: 1_700_000_200_000,
    });
    collectorNew.registerPlayer({ id: 'h1', name: 'Blitz', team: 1, isBot: false });
    collectorNew.registerPlayer({ id: 'h3', name: 'Astra', team: 2, isBot: false });
    for (let i = 0; i < 10; i++) {
      collectorNew.recordShot({
        shooterId: 'h1',
        marker: 'autococker',
        origin: [0, 0, 24],
        timestampMs: 1_700_000_210_000 + i * 100,
      });
    }
    for (let i = 0; i < 6; i++) {
      collectorNew.recordSplat(
        {
          id: i + 1,
          origin: [10, 0, 32],
          normal: [1, 0, 0],
          color: 'purple',
          radius: 12,
          shooterId: 'h1',
          hitPlayerId: 'h3',
          hitZone: 'torso',
          marker: 'autococker',
        },
        1_700_000_215_000 + i * 100,
      );
    }
    for (let k = 0; k < 2; k++) {
      collectorNew.recordKill({
        killerId: 'h1',
        killerName: 'Blitz',
        killerTeam: 1,
        victimId: 'h3',
        victimName: 'Astra',
        victimTeam: 2,
        marker: 'autococker',
        timestampMs: 1_700_000_220_000 + k * 5_000,
      });
    }
    for (let i = 0; i < 8; i++) {
      collectorNew.recordShot({
        shooterId: 'h3',
        marker: 'spyder',
        origin: [20, 0, 24],
        timestampMs: 1_700_000_240_000 + i * 100,
      });
    }
    for (let i = 0; i < 4; i++) {
      collectorNew.recordSplat(
        {
          id: 50 + i,
          origin: [-10, 0, 32],
          normal: [-1, 0, 0],
          color: 'blue',
          radius: 12,
          shooterId: 'h3',
          hitPlayerId: 'h1',
          hitZone: 'head',
          marker: 'spyder',
        },
        1_700_000_245_000 + i * 100,
      );
    }
    collectorNew.recordKill({
      killerId: 'h3',
      killerName: 'Astra',
      killerTeam: 2,
      victimId: 'h1',
      victimName: 'Blitz',
      victimTeam: 1,
      marker: 'spyder',
      timestampMs: 1_700_000_250_000,
    });
    collectorNew.recordFlagEvent({
      kind: 'capture',
      playerId: 'h3',
      playerName: 'Astra',
      team: 2,
      timestampMs: 1_700_000_270_000,
      scoresAfter: { 1: 0, 2: 3 },
      isWinningCapture: true,
    });
    const newMatch = collectorNew.finalize({
      endedAtMs: 1_700_000_290_000,
      scores: { 1: 0, 2: 3 },
      winningTeam: 2,
      roundsPlayed: 3,
    });

    fs.writeFileSync(
      historyPath,
      JSON.stringify({
        version: 1,
        updatedAtMs: 1_700_000_290_000,
        matches: [newMatch, legacyDraw, legacyPbcup],
      }),
      'utf8',
    );

    // Load via MatchHistoryStore -> 0 errors, all 3 preserved, malformed weaponBreakdown cleanly removed
    const store = new MatchHistoryStore({ dataDir });
    expect(store.size).toBe(3);
    expect(store.get('legacy-v1-pbcup')).toBeDefined();
    expect(store.get('legacy-v1-draw')?.weaponBreakdown).toBeUndefined();
    expect(store.get('w11-propaint1-new')?.weaponBreakdown?.length).toBe(2);

    // Aggregate via computeServerStatsSummary
    const summary = computeServerStatsSummary(store.list(), { updatedAtMs: 1_700_000_300_000 });
    expect(summary.ok).toBe(true);
    expect(summary.updatedAtMs).toBe(1_700_000_300_000);
    expect(summary.totalMatches).toBe(3);
    // Kills: (5+2) + 3 + (2+1) = 13
    expect(summary.totalKills).toBe(13);
    // Captures: (2+1) + 0 + 1 = 4
    expect(summary.totalCaptures).toBe(4);
    // Returns: 1 + 2 + 0 = 3
    expect(summary.totalReturns).toBe(3);
    // Shots: (20+10) + 12 + (10+8) = 60; Hits: (10+4) + 6 + (6+4) = 30 -> 50.0%
    expect(summary.totalShotsFired).toBe(60);
    expect(summary.totalDirectHits).toBe(30);
    expect(summary.overallAccuracyPct).toBe(50);
    // Unique humans (case-insensitive merge 'blitz'+'Blitz', plus 'Viper', 'Astra'; LegacyBot excluded!)
    expect(summary.uniquePlayers).toBe(3);

    const summaryWithBots = computeServerStatsSummary(store.list(), { includeBots: true });
    expect(summaryWithBots.uniquePlayers).toBe(4);

    // Per-map checks: pbcup (2 matches) first, propaint1 (1 match) second
    expect(summary.topMaps.map((m) => m.mapName)).toEqual(['pbcup', 'propaint1']);
    const pbcupStats = summary.topMaps[0];
    expect(pbcupStats.matches).toBe(2);
    expect(pbcupStats.totalKills).toBe(10);
    expect(pbcupStats.totalCaptures).toBe(3);
    expect(pbcupStats.totalReturns).toBe(3);
    expect(pbcupStats.winsByTeam).toEqual({ 1: 1 });
    expect(pbcupStats.draws).toBe(1);
    expect(pbcupStats.modes).toEqual({ ctf: 1, elim: 1 });
    expect(pbcupStats.avgDurationMs).toBe(90_000);
    expect(pbcupStats.lastPlayedAtMs).toBe(1_700_000_180_000);

    const propaintStats = summary.topMaps[1];
    expect(propaintStats.matches).toBe(1);
    expect(propaintStats.winsByTeam).toEqual({ 2: 1 });
    expect(propaintStats.draws).toBe(0);
    expect(propaintStats.modes).toEqual({ ctf: 1 });

    // Global weapon stats: merges legacy markerStats + new weaponBreakdown cleanly
    expect(summary.weapons.map((w) => w.marker)).toEqual([
      'autococker', // 7 kills (5 legacy + 2 new), 30 shots, 6 hits, 2 matchesUsed
      'automag', // 3 kills (legacy), 12 shots, 0 hits, 1 matchUsed
      'carbine', // 2 kills (legacy), 10 shots, 0 hits, 1 matchUsed
      'spyder', // 1 kill (new), 8 shots, 4 hits, 1 matchUsed
    ]);
    expect(summary.weapons[0]).toEqual({
      marker: 'autococker',
      label: MARKER_PROFILES.autococker.name,
      shotsFired: 30,
      measuredShots: 10,
      directHits: 6,
      kills: 7,
      accuracyPct: 60,
      matchesUsed: 2,
    });
    // Legacy rows counted shots and kills but had no per-weapon hit counter.
    expect(summary.weapons[1]).toMatchObject({
      shotsFired: 12, kills: 3, measuredShots: 0, accuracyPct: null,
    });
    expect(summary.weapons[3]).toEqual({
      marker: 'spyder',
      label: MARKER_PROFILES.spyder.name,
      shotsFired: 8,
      measuredShots: 8,
      directHits: 4,
      kills: 1,
      accuracyPct: 50,
      matchesUsed: 1,
    });

    // mapLimit option clamping
    expect(DEFAULT_STATS_MAP_LIMIT).toBe(15);
    expect(MAX_STATS_MAP_LIMIT).toBe(50);
    expect(computeServerStatsSummary(store.list(), { mapLimit: 1 }).topMaps.length).toBe(1);
  });
});

// ============================================================================
// 5. NEW ADDITIVE HTTP APIS & ALEXAI 100% BACKWARDS-COMPATIBILITY CONTRACT
// ============================================================================

describe('Wave 11: Live HTTP /api/live-status, /api/stats/summary & AlexAI backwards-compatibility contract', () => {
  it('serves /api/live-status (excluding private scrims), /api/stats/summary, and preserves all AlexAI legacy HTTP endpoints', async () => {
    const dataDir = makeTempDataDir();
    const historyPath = path.join(dataDir, MATCH_HISTORY_FILENAME);
    const prevPublicUrl = process.env.DP3_PUBLIC_URL;
    const prevSvSkill = process.env.SV_BOT_SKILL;
    delete process.env.DP3_PUBLIC_URL;
    delete process.env.SV_BOT_SKILL;

    // Seed disk with 1 legacy v1 match BEFORE server boot to test startup migration + HTTP aggregation
    const legacyMatch = makeLegacyV1Match({
      matchId: 'alexai-legacy-01',
      mapName: 'pbcup',
      mapTitle: 'Arctic Paint',
      mode: 'ctf',
      endedAtMs: 1_700_000_050_000,
      durationMs: 75_000,
      winningTeam: 1,
      scores: { 1: 3, 2: 2 },
      players: [
        {
          id: 'p-leg',
          name: 'Blitz33t',
          team: 1,
          isBot: false,
          shotsFired: 25,
          directHits: 15,
          accuracyPct: 60,
          hitZones: { head: 5, torso: 10, arm: 0, leg: 0 },
          kills: 6,
          deaths: 2,
          captures: 2,
          returns: 1,
          assists: 1,
          bestStreak: 4,
          favoriteMarker: 'autococker',
          markerStats: { autococker: { shots: 25, kills: 6 } },
          mvpScore: 1100,
        },
      ],
    });
    fs.writeFileSync(
      historyPath,
      JSON.stringify({ version: 1, updatedAtMs: 1_700_000_050_000, matches: [legacyMatch] }),
      'utf8',
    );

    const srv = createDp3Server({ pballDir: '__standalone__', dataDir, maxPlayersPerRoom: 8 });
    const port = await listenServer(srv);
    let wsPublic: WebSocket | null = null;
    let wsScrim: WebSocket | null = null;

    const connectAndSend = (ws: WebSocket, payload: object): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(payload));
          resolve();
          return;
        }
        ws.once('error', reject);
        ws.once('open', () => {
          ws.send(JSON.stringify(payload));
          resolve();
        });
      });

    try {
      // Record a new Wave 11 match on blitz to sit alongside the legacy pbcup match
      const col = new MatchAnalyticsCollector({
        matchId: 'alexai-w11-02',
        roomId: 'room-1',
        mapName: 'blitz',
        mapTitle: 'Blitz Speedball',
        mode: 'elim',
        startedAtMs: 1_700_000_100_000,
      });
      col.registerPlayer({ id: 'p-new', name: 'Viper', team: 2, isBot: false });
      col.registerPlayer({ id: 'b-new', name: 'HiddenBot', team: 1, isBot: true });
      for (let i = 0; i < 24; i++) {
        col.recordShot({
          shooterId: 'p-new',
          marker: 'automag',
          origin: [0, 0, 24],
          timestampMs: 1_700_000_110_000 + i * 50,
        });
      }
      for (let i = 0; i < 18; i++) {
        col.recordSplat(
          {
            id: i + 1,
            origin: [20, 0, 32],
            normal: [1, 0, 0],
            color: 'blue',
            radius: 12,
            shooterId: 'p-new',
            hitPlayerId: 'b-new',
            hitZone: 'head',
            marker: 'automag',
          },
          1_700_000_115_000 + i * 50,
        );
      }
      col.recordKill({
        killerId: 'p-new',
        killerName: 'Viper',
        killerTeam: 2,
        victimId: 'b-new',
        victimName: 'HiddenBot',
        victimTeam: 1,
        marker: 'automag',
        timestampMs: 1_700_000_120_000,
      });
      srv.manager.recordCompletedMatch(
        col.finalize({
          endedAtMs: 1_700_000_160_000,
          scores: { 1: 1, 2: 3 },
          winningTeam: 2,
          roundsPlayed: 4,
        }),
      );

      // Connect 1 human into public room-1
      wsPublic = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      const wPubP = waitForWsMessage(wsPublic, 'welcome');
      await connectAndSend(wsPublic, { type: 'join', name: 'Blitz33t', binary: false });
      const wPub = await wPubP;

      // Create a 2nd public room with botSkill='pro'
      const proRoom = srv.manager.createRoom('builtin_speedball', 'elim', { botSkill: 'pro' });

      const beforeScrim = (await (
        await fetch(`http://127.0.0.1:${port}/api/live-status`)
      ).json()) as LiveStatusResponse;
      // Connecting to a private scrim must not change public activity or listings.
      wsScrim = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      const wScrimP = waitForWsMessage(wsScrim, 'welcome');
      await connectAndSend(wsScrim, {
        type: 'create_scrim',
        slug: 'private-ops',
        mapName: 'builtin_speedball',
        mode: 'ctf',
        botsEnabled: false,
        botSkill: 'easy',
      });
      await wScrimP;

      // 1. Live HTTP GET /api/live-status (default public URL)
      const liveRes = await fetch(`http://127.0.0.1:${port}/api/live-status`);
      expect(liveRes.status).toBe(200);
      expect(liveRes.headers.get('content-type')).toMatch(/application\/json/i);
      expect(liveRes.headers.get('cache-control')).toBe('no-store');
      expect(liveRes.headers.get('access-control-allow-origin')).toBe('*');

      const live = (await liveRes.json()) as LiveStatusResponse;
      expect(live.ok).toBe(true);
      expect(live.service).toBe('dp3-web');
      expect(live.brand).toBe('DP3: Repainted');
      expect(live.tickRate).toBe(SIM_TICK_RATE);
      expect(typeof live.serverTimeMs).toBe('number');
      expect(typeof live.uptimeSec).toBe('number');
      expect(live.totals).toEqual(beforeScrim.totals);
      expect(live.totals.scrimRooms).toBe(0);
      expect(live.totals.rooms).toBe(live.rooms.length);
      expect(live.totals.humans).toBe(1);
      expect(live.totals.bots).toBe(live.rooms.reduce((n, r) => n + r.bots, 0));
      expect(live.totals.players).toBe(live.totals.humans + live.totals.bots);
      expect(live.totals.activeRooms).toBe(1);
      expect(live.quickJoinUrl).toBe(`/?room=${encodeURIComponent(wPub.roomId)}`);

      // Strict privacy: private scrim MUST NOT appear in rooms[] or leak slug/names
      const rawLiveJson = JSON.stringify(live.rooms);
      expect(rawLiveJson).not.toContain('private-ops');
      expect(live.rooms.every((r) => !r.id.startsWith('scrim-'))).toBe(true);

      // Occupied public room sorted first with complete schema
      const pubEntry = live.rooms[0];
      expect(pubEntry.id).toBe(wPub.roomId);
      expect(pubEntry.humans).toBe(1);
      expect(pubEntry.bots).toBeGreaterThan(0);
      expect(pubEntry.mapName).toBe(wPub.mapName);
      expect(pubEntry.mapTitle.length).toBeGreaterThan(0);
      expect(pubEntry.mode).toBe('ctf');
      expect(pubEntry.scores).toBeDefined();
      expect(pubEntry.botSkill).toBe('adaptive');
      expect(pubEntry.joinUrl).toBe(`/?room=${encodeURIComponent(wPub.roomId)}`);
      expect(pubEntry.fullJoinUrl).toBe(
        `https://play.eR33t.com/?room=${encodeURIComponent(wPub.roomId)}`,
      );
      expect(pubEntry.humanNames).toEqual(['Blitz33t']);

      const proEntry = live.rooms.find((r) => r.id === proRoom.id)!;
      expect(proEntry).toBeDefined();
      expect(proEntry.botSkill).toBe('pro');
      expect(proEntry.mode).toBe('elim');

      // Custom DP3_PUBLIC_URL override (trailing slashes trimmed cleanly)
      process.env.DP3_PUBLIC_URL = 'https://arena.example.test///';
      const liveCustom = (await (
        await fetch(`http://127.0.0.1:${port}/api/live-status`)
      ).json()) as LiveStatusResponse;
      expect(liveCustom.rooms[0].fullJoinUrl).toBe(
        `https://arena.example.test/?room=${encodeURIComponent(wPub.roomId)}`,
      );
      delete process.env.DP3_PUBLIC_URL;

      // 2. Live HTTP GET /api/stats/summary (+ ?mapLimit clamping)
      const statsRes = await fetch(`http://127.0.0.1:${port}/api/stats/summary`);
      expect(statsRes.status).toBe(200);
      expect(statsRes.headers.get('content-type')).toMatch(/application\/json/i);
      expect(statsRes.headers.get('cache-control')).toBe('no-store');
      expect(statsRes.headers.get('access-control-allow-origin')).toBe('*');

      const stats = (await statsRes.json()) as ServerStatsSummaryResponse;
      expect(stats.ok).toBe(true);
      expect(stats.totalMatches).toBe(2);
      expect(stats.totalKills).toBe(7); // 6 legacy + 1 new
      expect(stats.totalCaptures).toBe(2);
      expect(stats.totalReturns).toBe(1);
      expect(stats.totalShotsFired).toBe(49); // 25 + 24
      expect(stats.totalDirectHits).toBe(33); // 15 + 18
      expect(stats.uniquePlayers).toBe(2); // Blitz33t + Viper (HiddenBot excluded)
      expect(stats.topMaps.length).toBe(2);
      expect(stats.weapons.map((w) => w.marker)).toEqual(['autococker', 'automag']);

      const statsLim1 = (await (
        await fetch(`http://127.0.0.1:${port}/api/stats/summary?mapLimit=1`)
      ).json()) as ServerStatsSummaryResponse;
      expect(statsLim1.topMaps.length).toBe(1);
      expect(statsLim1.topMaps[0].mapName).toBe('pbcup'); // tied 1 match, pbcup has 2 captures > blitz 0

      const statsLim0 = (await (
        await fetch(`http://127.0.0.1:${port}/api/stats/summary?mapLimit=0`)
      ).json()) as ServerStatsSummaryResponse;
      expect(statsLim0.topMaps.length).toBe(1);

      // 3. AlexAI 100% Backwards-Compatibility Contract across all existing HTTP endpoints
      const lbRes = await fetch(`http://127.0.0.1:${port}/api/leaderboard`);
      expect(lbRes.status).toBe(200);
      expect(lbRes.headers.get('cache-control')).toBe('no-store');
      const lb = (await lbRes.json()) as ArenaLeaderboardResponse;
      expect(lb.ok).toBe(true);
      expect(lb.totalMatchesAnalyzed).toBe(2);
      expect(lb.mapFilter).toBeNull();
      expect(lb.leaders.byMvp.map((e) => e.name)).toContain('Blitz33t');
      expect(lb.leaders.byAccuracy.map((e) => e.name)).toEqual(['Viper', 'Blitz33t']);
      expect(lb.leaders.byKills.some((e) => e.name === 'HiddenBot')).toBe(false);

      const recentRes = await fetch(`http://127.0.0.1:${port}/api/matches/recent`);
      expect(recentRes.status).toBe(200);
      expect(recentRes.headers.get('cache-control')).toBe('no-store');
      const recent = (await recentRes.json()) as {
        ok: boolean;
        count: number;
        matches: RecentMatchRecord[];
      };
      expect(recent.ok).toBe(true);
      expect(recent.count).toBe(2);
      expect(recent.matches.map((m) => m.matchId)).toEqual(['alexai-w11-02', 'alexai-legacy-01']);
      expect(recent.matches[0].discordRecap.markdown.length).toBeGreaterThan(10);
      expect(recent.matches[0].weaponBreakdown?.length).toBe(1);
      expect(recent.matches[1].weaponBreakdown).toBeUndefined();

      for (const id of ['alexai-legacy-01', 'alexai-w11-02']) {
        const byIdRes = await fetch(`http://127.0.0.1:${port}/api/matches/${id}`);
        expect(byIdRes.status).toBe(200);
        expect(byIdRes.headers.get('cache-control')).toBe('no-store');
        const byId = (await byIdRes.json()) as { ok: boolean; match: RecentMatchRecord };
        expect(byId.ok).toBe(true);
        expect(byId.match.matchId).toBe(id);
        expect(byId.match.discordRecap).toBeDefined();
      }

      const demosRes = await fetch(`http://127.0.0.1:${port}/api/demos`);
      expect(demosRes.status).toBe(200);
      const demos = (await demosRes.json()) as { demos: unknown[]; pballMounted: boolean };
      expect(Array.isArray(demos.demos)).toBe(true);
      expect(demos.pballMounted).toBe(Boolean(srv.maps.pballDir));

      const healthRes = await fetch(`http://127.0.0.1:${port}/api/health`);
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as {
        ok: boolean;
        service: string;
        tickRate: number;
        binaryProtocol: boolean;
        totals: { rooms: number; humans: number; bots: number; players: number };
        rooms: Array<{ id: string; botSkill?: BotSkillPreset }>;
      };
      expect(health.ok).toBe(true);
      expect(health.service).toBe('dp3-web');
      expect(health.tickRate).toBe(SIM_TICK_RATE);
      expect(health.binaryProtocol).toBe(true);
      expect(health.rooms.every((r) => !r.id.startsWith('scrim-'))).toBe(true);
      expect(health.rooms.length).toBeGreaterThanOrEqual(2);

      const roomsRes = await fetch(`http://127.0.0.1:${port}/api/rooms`);
      expect(roomsRes.status).toBe(200);
      const roomsBody = (await roomsRes.json()) as {
        ok: boolean;
        rooms: Array<{ id: string }>;
      };
      expect(roomsBody.ok).toBe(true);
      expect(roomsBody.rooms.every((r) => !r.id.startsWith('scrim-'))).toBe(true);

      const mapsRes = await fetch(`http://127.0.0.1:${port}/api/maps`);
      expect(mapsRes.status).toBe(200);
      const mapsBody = (await mapsRes.json()) as { maps: unknown[]; pballMounted: boolean };
      expect(Array.isArray(mapsBody.maps)).toBe(true);
      expect(mapsBody.maps.length).toBeGreaterThan(0);

      const scrimRes = await fetch(`http://127.0.0.1:${port}/api/scrim/private-ops`);
      expect(scrimRes.status).toBe(200);
      const scrimBody = (await scrimRes.json()) as {
        exists: boolean;
        slug: string;
        room: { id: string; botSkill?: BotSkillPreset } | null;
      };
      expect(scrimBody.exists).toBe(true);
      expect(scrimBody.slug).toBe('private-ops');
      expect(scrimBody.room?.botSkill).toBe('easy');
    } finally {
      wsPublic?.close();
      wsScrim?.close();
      srv.httpServer.closeAllConnections?.();
      await srv.close();
      if (prevPublicUrl === undefined) delete process.env.DP3_PUBLIC_URL;
      else process.env.DP3_PUBLIC_URL = prevPublicUrl;
      if (prevSvSkill === undefined) delete process.env.SV_BOT_SKILL;
      else process.env.SV_BOT_SKILL = prevSvSkill;
    }
  });
});
