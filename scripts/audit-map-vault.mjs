#!/usr/bin/env node
/**
 * DP3-Web Classic DP2 Map Vault Offline Auditor (`scripts/audit-map-vault.mjs`)
 *
 * Strictly read-only, portable offline auditor across all mounted `pball/maps/*.bsp` files:
 *   Stage 1 (Fast Static Pass): BSP parse + safe entity overlay, >=4 spawns/team, 0 raw &
 *     0 settled `startsolid` spawns, CTF/Elim objectives, 0 missing retail/PBR textures,
 *     sky resolution, `.mat` PBR coverage, Lump 7 lightmaps, special mechanics (`func_door`,
 *     `func_breakable`, `func_plat`, `trigger_push`, `activeTeamCount`), and `MapVaultTag[]`
 *     inference (`speedball | castle | woods | 4-team | night | indoor | classic`).
 *   Stage 2 (Nav + 64 Hz 8-Bot Soak): Single-component `BspNavGraph` (`components === 1`,
 *     `mainComponentPct >= 95%`, 100% spawns in main, T1->Goal & T2->Goal reachable) +
 *     10-second (640-tick) 64 Hz 8-bot soak (`avgMsPerTick <= 0.25 ms`, `0` NaN/void,
 *     `8/8` moved bots, `splats > 0`).
 *
 * Usage:
 *   node --import tsx scripts/audit-map-vault.mjs [--json] [--max-soak 65] [--out <path>] [--pball-dir <path>]
 *
 * Never writes files inside the repository unless `--out <path>` is explicitly specified.
 * Exits cleanly with status 0 when `pball` is unmounted (portable CI / standalone clones).
 */

import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import {
  BspCollider,
  CONTENTS_LADDER,
  MASK_PLAYERSOLID,
  SURF_NODRAW,
  SURF_SKY,
  parseBsp,
  parseMatFile,
} from '@dp3/bsp';
import {
  MatchWorld,
  PLAYER_MINS,
  PLAYER_STAND_MAXS,
  SIM_TICK_RATE,
} from '@dp3/sim';
import { BotDirector, BspNavGraph } from '@dp3/bots';
import { resolveSky } from '../apps/server/src/mapRepo.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

export const EXISTING_FEATURED_BSPS = [
  'pbcup',
  'blitz',
  'castle1',
  'shazam33',
  'midnight',
  'midnight2',
  'propaint1',
  'pbcup_sassault',
  'airtime',
  'shazam44',
  'kaos',
  'italy',
];

export const MAP_VAULT_TAGS = [
  'speedball',
  'castle',
  'woods',
  '4-team',
  'night',
  'indoor',
  'classic',
];

const SOAK_SECONDS = 10;
const SOAK_TICKS = SIM_TICK_RATE * SOAK_SECONDS; // 640 ticks @ 64 Hz
const DEFAULT_MAX_SOAK = 75;
const MAX_AVG_TICK_MS = 0.25;

function round(n, decimals = 2) {
  const f = 10 ** decimals;
  return Math.round(n * f) / f;
}

function parseCliArgs(argv) {
  const opts = {
    json: false,
    maxSoak: DEFAULT_MAX_SOAK,
    outPath: null,
    pballDirOverride: undefined,
    onlyMaps: null,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--max-soak' && i + 1 < argv.length) {
      const n = Number.parseInt(argv[++i], 10);
      if (Number.isFinite(n) && n >= 0) opts.maxSoak = n;
    } else if (arg.startsWith('--max-soak=')) {
      const n = Number.parseInt(arg.slice('--max-soak='.length), 10);
      if (Number.isFinite(n) && n >= 0) opts.maxSoak = n;
    } else if (arg === '--out' && i + 1 < argv.length) {
      opts.outPath = argv[++i];
    } else if (arg.startsWith('--out=')) {
      opts.outPath = arg.slice('--out='.length);
    } else if (arg === '--pball-dir' && i + 1 < argv.length) {
      opts.pballDirOverride = argv[++i];
    } else if (arg.startsWith('--pball-dir=')) {
      opts.pballDirOverride = arg.slice('--pball-dir='.length);
    } else if (arg === '--maps' && i + 1 < argv.length) {
      opts.onlyMaps = new Set(
        argv[++i]
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean),
      );
    }
  }
  return opts;
}

/**
 * Portable read-only `pball` root discovery.
 * When `--pball-dir` or `DP3_PBALL_DIR` is explicitly provided, only that directory is
 * probed so callers/tests can reliably verify unmounted behavior on dev machines.
 */
export function resolvePballDir(explicitDir) {
  if (explicitDir !== undefined) {
    return explicitDir && fs.existsSync(path.join(explicitDir, 'maps'))
      ? path.resolve(explicitDir)
      : null;
  }
  if (process.env.DP3_PBALL_DIR !== undefined) {
    const envDir = process.env.DP3_PBALL_DIR.trim();
    return envDir && fs.existsSync(path.join(envDir, 'maps'))
      ? path.resolve(envDir)
      : null;
  }
  const candidates = [
    path.resolve(REPO_ROOT, '../DP3/DP3-RTX-main/Q2RTX/pball'),
    path.resolve(REPO_ROOT, '../DP3/digitalpaintball/paintball2/pball'),
    path.resolve(process.cwd(), '../DP3/DP3-RTX-main/Q2RTX/pball'),
    path.resolve(process.cwd(), '../DP3/digitalpaintball/paintball2/pball'),
    path.resolve(REPO_ROOT, '../pball'),
    '/data/pball',
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'maps'))) {
      return dir;
    }
  }
  return null;
}

function createPballFileChecker(pballDir) {
  const cache = new Map();
  return (relPath) => {
    if (!pballDir || !relPath) return false;
    const clean = relPath.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
    const cached = cache.get(clean);
    if (cached !== undefined) return cached;
    const full = path.join(pballDir, clean);
    let ok = false;
    try {
      ok = fs.existsSync(full) && fs.statSync(full).isFile();
    } catch {
      ok = false;
    }
    cache.set(clean, ok);
    return ok;
  };
}

/**
 * Counts actual `SURF_SKY` faces directly from raw IBSP v38 Lump 5 (TexInfo) & Lump 6 (Faces),
 * since `parseBsp()` omits `SURF_SKY` polygons from `map.faces`.
 */
function countRawBspSkyFaces(bytes) {
  if (bytes.byteLength < 160) return 0;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, true) !== 0x50534249 || dv.getInt32(4, true) !== 38) return 0;
  const texOff = dv.getInt32(8 + 5 * 8, true);
  const texLen = dv.getInt32(8 + 5 * 8 + 4, true);
  const faceOff = dv.getInt32(8 + 6 * 8, true);
  const faceLen = dv.getInt32(8 + 6 * 8 + 4, true);
  const texCount = Math.floor(texLen / 76);
  const faceCount = Math.floor(faceLen / 20);
  if (
    texOff < 0 ||
    faceOff < 0 ||
    texOff + texCount * 76 > bytes.byteLength ||
    faceOff + faceCount * 20 > bytes.byteLength
  ) {
    return 0;
  }
  const isSkyTex = new Uint8Array(texCount);
  for (let i = 0; i < texCount; i++) {
    const flags = dv.getInt32(texOff + i * 76 + 32, true);
    if ((flags & SURF_SKY) !== 0) isSkyTex[i] = 1;
  }
  let skyFaces = 0;
  for (let i = 0; i < faceCount; i++) {
    const ti = dv.getInt16(faceOff + i * 20 + 10, true);
    if (ti >= 0 && ti < texCount && isSkyTex[ti] === 1) skyFaces++;
  }
  return skyFaces;
}

function loadBspFromPball(pballDir, mapName) {
  const bspPath = path.join(pballDir, 'maps', `${mapName}.bsp`);
  const bytes = new Uint8Array(fs.readFileSync(bspPath));
  let entText;
  if (mapName !== 'castle1') {
    const entPath = path.join(pballDir, 'maps', 'ent', `${mapName}.ent`);
    if (fs.existsSync(entPath) && fs.statSync(entPath).isFile()) {
      entText = fs.readFileSync(entPath, 'latin1');
    }
  }
  const map = parseBsp(bytes, mapName, entText);
  return { map, rawSkyFaces: countRawBspSkyFaces(bytes) };
}

function auditTextures(map, pballDir, globalMatLookup, hasFile) {
  let matLookup = globalMatLookup;
  let hasMapMat = false;
  const mapMatPath = path.join(pballDir, 'maps', `${map.name}.mat`);
  if (fs.existsSync(mapMatPath)) {
    hasMapMat = true;
    matLookup = { ...globalMatLookup, ...parseMatFile(fs.readFileSync(mapMatPath, 'utf8')) };
  }

  const uniqueTex = new Set();
  let skyFaceCount = 0;
  for (const f of map.faces) {
    if ((f.surfaceFlags & SURF_SKY) !== 0) {
      skyFaceCount++;
      continue;
    }
    if ((f.surfaceFlags & SURF_NODRAW) !== 0) continue;
    const raw = (f.texture || '').replace(/\\/g, '/').toLowerCase().trim();
    if (
      !raw ||
      raw.includes('sky') ||
      raw.includes('trigger') ||
      raw.includes('clip') ||
      raw.includes('hint') ||
      raw.includes('skip') ||
      raw.includes('nodraw')
    ) {
      continue;
    }
    uniqueTex.add(raw);
  }

  let pbrCount = 0;
  let resolvedCount = 0;
  const missingTextures = [];
  const texList = [...uniqueTex];

  for (let i = 0; i < texList.length; i++) {
    const texKey = texList[i];
    const def = matLookup[`textures/${texKey}`] ?? matLookup[texKey];
    let isPbr = false;
    let isRetail = false;

    if (def?.textureBase && hasFile(def.textureBase)) {
      isPbr = true;
      isRetail = true;
    }
    if (!isRetail) {
      for (const ext of ['.jpg', '.png', '.tga', '.wal']) {
        if (hasFile(`textures/${texKey}${ext}`)) {
          isRetail = true;
          break;
        }
      }
    }
    if (isPbr) pbrCount++;
    if (isRetail) resolvedCount++;
    else missingTextures.push(texKey);
  }

  const uniqueCount = texList.length;
  return {
    uniqueCount,
    pbrCount,
    pbrPct: uniqueCount > 0 ? round((pbrCount / uniqueCount) * 100, 1) : 100,
    resolvedCount,
    missingCount: missingTextures.length,
    missingSample: missingTextures.slice(0, 6),
    hasMapMat,
    skyFaceCount,
    skyFacePct: map.faces.length > 0 ? round((skyFaceCount / map.faces.length) * 100, 1) : 0,
    texList,
  };
}

function auditSpawns(map, collider) {
  const perTeam = { 1: 0, 2: 0, 3: 0, 4: 0 };
  let rawStartSolid = 0;
  let settledStartSolid = 0;

  for (let i = 0; i < map.spawns.length; i++) {
    const sp = map.spawns[i];
    if (sp.team >= 1 && sp.team <= 4) {
      perTeam[sp.team]++;
    }

    const rawTr = collider.traceBox(
      PLAYER_MINS,
      PLAYER_STAND_MAXS,
      sp.origin,
      sp.origin,
      MASK_PLAYERSOLID,
    );
    if (rawTr.startsolid || rawTr.allsolid) rawStartSolid++;

    const settled = [sp.origin[0], sp.origin[1], sp.origin[2]];
    const floorTr = collider.traceBox(
      PLAYER_MINS,
      PLAYER_STAND_MAXS,
      [settled[0], settled[1], settled[2] + 16],
      [settled[0], settled[1], settled[2] - 128],
      MASK_PLAYERSOLID,
    );
    if (floorTr.hit && !floorTr.startsolid) {
      settled[2] = floorTr.endpos[2] + 1;
    }
    const postTr = collider.traceBox(
      PLAYER_MINS,
      PLAYER_STAND_MAXS,
      settled,
      settled,
      MASK_PLAYERSOLID,
    );
    if (postTr.startsolid || postTr.allsolid) settledStartSolid++;
  }

  return {
    total: map.spawns.length,
    perTeam,
    rawStartSolid,
    settledStartSolid,
  };
}

const ICONIC_CLASSIC_RE =
  /^(pbcup|pbcup_.*|blitz|castle\d*|shazam.*|midnight\d*|propaint\d*|proland.*|airtime|kaos|italy|ub_.*|sandtrap.*|caribbean.*|arctic.*|concrete.*|badlands.*|2fort.*|sphouse.*|myriver|wobluda.*|freedom|rally|carpathian|splat|warehouse.*|warhouse.*|indoormad.*|bunker.*|canyon.*|forest.*|siege.*|icecap|icewar|snowfort|moonlit.*|night.*|fortress|fort20|psychotic|mirage|madness|hillside|kalcastle|paintball.*|pb2_.*)$/i;

export function inferMapVaultTags(map, sky, textures, activeTeamCount, rawSkyFaces = 1) {
  const tags = new Set();
  const nameTitle = `${map.name} ${map.title || ''}`.toLowerCase();
  const skyLower = (sky || '').toLowerCase();
  const texHay = textures.texList.join(' ');
  const spanX = map.bounds.maxs[0] - map.bounds.mins[0];
  const spanY = map.bounds.maxs[1] - map.bounds.mins[1];
  const maxSpan = Math.max(spanX, spanY);

  if (activeTeamCount === 4) {
    tags.add('4-team');
  }

  if (
    /mid2|night|moon|dusk|dark|space|stars|eclipse/i.test(skyLower) ||
    /(?<!k)night|midnight|moon|dusk|\bdark\b|eclipse|evening|twilight|shadow|lunar|moonlit|nocturn/i.test(
      nameTitle,
    )
  ) {
    tags.add('night');
  }

  if (
    /castle|fort|keep|citadel|siege|medieval|palace|bastion|dungeon|throne|2fort|tower|italy|abbey|sanctuary|gladiator/i.test(
      nameTitle,
    ) ||
    /castle|stone_wall|brick_castle|medieval/i.test(texHay)
  ) {
    tags.add('castle');
  }

  if (
    rawSkyFaces === 0 ||
    /indoor|warehouse|warhouse|factory|office|lab|house|sphouse|hotel|gym|tunnel|sewer|vault|basement|garage|hangar|station|mall|school|prison|complex|facility|depot|mill|crypt|hall|concrete/i.test(
      nameTitle,
    )
  ) {
    tags.add('indoor');
  }

  if (
    rawSkyFaces > 0 &&
    (/wood|forest|jungle|tree|camp|river|creek|lake|island|mountain|canyon|valley|hill|swamp|beach|carib|palm|pine|outpost|farm|snow|arctic|winter|badland|sand|desert|oasis|pforest|myriver|carpathian|cliff|everglade|icecap|icewar/i.test(
      nameTitle,
    ) ||
      (!tags.has('indoor') &&
        !tags.has('castle') &&
        /grass|foliage|bark|tree|dirt|snow|sand|rock|cliff|leaves/i.test(texHay) &&
        !/inflatable|supair|airball|barrel/i.test(texHay)))
  ) {
    tags.add('woods');
  }

  if (
    /speed|pbcup|hyper|xball|nppl|psp|supair|airball|blitz|shazam|propaint|proland|airtime|sassault|ub_|rally|splat|renoir|wobluda|freedom|shock|kaos|match|cup|tourney|arena|duel|1v1|madness|psychotic|mirage/i.test(
      nameTitle,
    ) ||
    /inflatable|airball|supair|speedball|hyperball/i.test(texHay) ||
    (maxSpan <= 2800 && !tags.has('castle') && !tags.has('woods') && !tags.has('indoor'))
  ) {
    tags.add('speedball');
  }

  if (
    ICONIC_CLASSIC_RE.test(map.name) ||
    EXISTING_FEATURED_BSPS.includes(map.name) ||
    textures.hasMapMat
  ) {
    tags.add('classic');
  }

  if (tags.size === 0) {
    tags.add(rawSkyFaces === 0 ? 'indoor' : 'speedball');
  }

  // Emit in locked canonical vocabulary order
  return MAP_VAULT_TAGS.filter((t) => tags.has(t));
}

function auditNavGraph(map, collider) {
  const t0 = performance.now();
  const nav = new BspNavGraph(map, collider);
  const buildMs = round(performance.now() - t0, 1);

  const nodeCount = nav.nodes.length;
  let edgeCount = 0;
  const compSizes = new Map();
  for (let i = 0; i < nodeCount; i++) {
    edgeCount += nav.nodes[i].neighbors.length;
    const cid = nav.componentId[i];
    if (cid >= 0) compSizes.set(cid, (compSizes.get(cid) ?? 0) + 1);
  }
  const componentCount = compSizes.size;
  const mainCompSize = compSizes.get(nav.mainComponent) ?? 0;
  const mainComponentPct = nodeCount > 0 ? round((mainCompSize / nodeCount) * 100, 1) : 0;

  let spawnsInMainComp = 0;
  for (const sp of map.spawns) {
    const nIdx = nav.nearestVisibleNode(sp.origin);
    if (nIdx >= 0 && nav.componentId[nIdx] === nav.mainComponent) {
      spawnsInMainComp++;
    }
  }

  const t1Spawn = map.spawns.find((s) => s.team === 1)?.origin ?? map.spawns[0]?.origin ?? null;
  const t2Spawn =
    map.spawns.find((s) => s.team === 2)?.origin ?? map.spawns[map.spawns.length - 1]?.origin ?? null;
  const neutralFlag = map.flags.find((f) => f.team === 0);
  const t1Flag = map.flags.find((f) => f.team === 1);
  const t2Flag = map.flags.find((f) => f.team === 2);

  const t1Goal = t2Flag?.origin ?? neutralFlag?.origin ?? t2Spawn;
  const t2Goal = t1Flag?.origin ?? neutralFlag?.origin ?? t1Spawn;
  const goalKind = t2Flag && t1Flag ? 'enemy_flag' : neutralFlag ? 'center_flag' : 'enemy_spawn';

  const pathIds = new Int32Array(256);
  const pathFlags = new Uint8Array(256);

  const checkReach = (startPos, goalPos) => {
    if (!startPos || !goalPos || nodeCount === 0) {
      return { reachable: false, waypoints: 0, sameComponent: false, endDist: Infinity };
    }
    const startNode = nav.nearestVisibleNode(startPos);
    const goalNode = nav.nearestVisibleNode(goalPos);
    if (startNode < 0 || goalNode < 0) {
      return { reachable: false, waypoints: 0, sameComponent: false, endDist: Infinity };
    }
    const sameComponent = nav.componentId[startNode] === nav.componentId[goalNode];
    const len = nav.findPathInto(startPos, goalPos, pathIds, pathFlags);
    const endIdx = len > 0 ? pathIds[len - 1] : startNode;
    const endDist = Math.hypot(
      nav.nodeX[endIdx] - goalPos[0],
      nav.nodeY[endIdx] - goalPos[1],
      (nav.nodeZ[endIdx] - goalPos[2]) * 0.65,
    );
    const goalNodeDist = Math.hypot(
      nav.nodeX[goalNode] - goalPos[0],
      nav.nodeY[goalNode] - goalPos[1],
      (nav.nodeZ[goalNode] - goalPos[2]) * 0.65,
    );
    const reachable =
      sameComponent &&
      goalNodeDist <= 320 &&
      (startNode === goalNode || (len > 0 && endDist <= 320));
    return { reachable, waypoints: len, sameComponent, endDist: round(endDist, 1) };
  };

  const t1ToFlag = checkReach(t1Spawn, t1Goal);
  const t2ToFlag = checkReach(t2Spawn, t2Goal);

  return {
    buildMs,
    nodes: nodeCount,
    edges: edgeCount,
    components: componentCount,
    mainComponentPct,
    spawnsInMainComp,
    goalKind,
    t1Reachable: t1ToFlag.reachable,
    t2Reachable: t2ToFlag.reachable,
  };
}

function runSoak(map) {
  const mode = map.flags.length > 0 ? 'ctf' : 'elim';
  const world = new MatchWorld(`vault_${map.name}`, map.title, map, mode);
  const bots = new BotDirector(world);
  const initialOrigins = new Map();
  for (let i = 0; i < 8; i++) {
    const p = world.addPlayer(`bot_${i}`, bots.nextBotCallsign(), true);
    initialOrigins.set(p.id, [p.pmove.origin[0], p.pmove.origin[1], p.pmove.origin[2]]);
  }

  let splats = 0;
  let nanCount = 0;
  let voidFalls = 0;
  const maxDistMoved = new Map();
  const voidFloorZ = map.bounds.mins[2] - 512;

  const tStart = performance.now();
  for (let t = 0; t < SOAK_TICKS; t++) {
    bots.updateBots();
    const { tickSplats } = world.step();
    splats += tickSplats.length;

    for (const p of world.players.values()) {
      const o = p.pmove.origin;
      const v = p.pmove.velocity;
      if (
        !Number.isFinite(o[0]) ||
        !Number.isFinite(o[1]) ||
        !Number.isFinite(o[2]) ||
        !Number.isFinite(v[0]) ||
        !Number.isFinite(v[1]) ||
        !Number.isFinite(v[2])
      ) {
        nanCount++;
      }
      if (o[2] < voidFloorZ) {
        voidFalls++;
      }
      const init = initialOrigins.get(p.id);
      if (init) {
        const d = Math.hypot(o[0] - init[0], o[1] - init[1]);
        if (d > (maxDistMoved.get(p.id) ?? 0)) maxDistMoved.set(p.id, d);
      }
    }
  }
  const elapsedMs = performance.now() - tStart;

  let kills = 0;
  let captures = 0;
  let botsMovedOutOfSpawn = 0;
  for (const p of world.players.values()) {
    kills += p.kills;
    captures += p.captures;
    if ((maxDistMoved.get(p.id) ?? 0) > 128) botsMovedOutOfSpawn++;
  }

  return {
    mode,
    ticks: SOAK_TICKS,
    elapsedMs: round(elapsedMs, 1),
    avgMsPerTick: round(elapsedMs / SOAK_TICKS, 3),
    splats,
    kills,
    captures,
    botsMovedOutOfSpawn,
    nanCount,
    voidFalls,
  };
}

function computeCandidatePriority(entry) {
  let score = 0;
  if (entry.existingFeatured) score += 1000;
  if (entry.hasMat) score += 80;
  if (entry.pbrPct >= 50) score += 30;
  else if (entry.pbrPct >= 20) score += 15;
  if (entry.skyExt) score += 25;
  if (entry.litPct >= 80) score += 25;
  else if (entry.litPct >= 30) score += 12;
  if (entry.activeTeamCount === 4) score += 45;
  if (entry.mechanics.funcPlatCount > 0) score += 35;
  if (entry.mechanics.funcBreakableCount > 0) score += 35;
  if (entry.mechanics.triggerPushCount > 0) score += 20;
  if (entry.mechanics.funcDoorCount > 0) score += 10;
  if (entry.flags >= 2) score += 28;
  else if (entry.flags === 1) score += 22; // center-flag CTF
  if (entry.tags.includes('classic')) score += 40;
  if (entry.tags.includes('castle')) score += 18;
  if (entry.tags.includes('woods')) score += 18;
  if (entry.tags.includes('night')) score += 18;
  if (entry.tags.includes('indoor')) score += 15;
  // Prefer crisp medium-to-large arenas over tiny test boxes or massive laggy maps
  if (entry.faces >= 400 && entry.faces <= 5500) score += 18;
  else if (entry.faces > 8500) score -= 25;
  else if (entry.faces < 180) score -= 20;
  if (entry.spawns.total >= 16) score += 10;
  // Penalize obscure/unfinished beta/test filenames
  if (/^(test|demo|box|dev|temp|wip|beta\d*$|untitled)/i.test(entry.name) || /_test|_wip|_old|_bak/i.test(entry.name)) {
    score -= 60;
  }
  return score;
}

/**
 * Selects up to `maxSoak` candidates from static-clean maps, always prioritizing existing
 * featured BSPs and ensuring strong coverage across all 7 tags + special mechanics.
 */
function selectStage2Candidates(staticClean, maxSoak) {
  if (staticClean.length <= maxSoak) return staticClean;

  const chosen = [];
  const chosenSet = new Set();
  const add = (item) => {
    if (!item || chosenSet.has(item.name) || chosen.length >= maxSoak) return;
    chosenSet.add(item.name);
    chosen.push(item);
  };

  // 1. All existing featured BSPs first
  for (const name of EXISTING_FEATURED_BSPS) {
    const found = staticClean.find((c) => c.name === name);
    if (found) add(found);
  }

  // 2. Round-robin reserve top candidates from every tag & special mechanic bucket
  const sorted = [...staticClean].sort((a, b) => b.priorityScore - a.priorityScore || a.name.localeCompare(b.name));
  const buckets = [
    sorted.filter((c) => c.activeTeamCount === 4),
    sorted.filter((c) => c.mechanics.funcPlatCount > 0),
    sorted.filter((c) => c.mechanics.funcBreakableCount > 0),
    sorted.filter((c) => c.tags.includes('castle')),
    sorted.filter((c) => c.tags.includes('woods')),
    sorted.filter((c) => c.tags.includes('night')),
    sorted.filter((c) => c.tags.includes('indoor')),
    sorted.filter((c) => c.tags.includes('speedball')),
    sorted.filter((c) => c.tags.includes('classic')),
  ];

  for (let roundIdx = 0; roundIdx < 6 && chosen.length < maxSoak; roundIdx++) {
    for (const bucket of buckets) {
      let addedFromBucket = 0;
      for (const item of bucket) {
        if (!chosenSet.has(item.name)) {
          add(item);
          addedFromBucket++;
          break;
        }
      }
      if (addedFromBucket === 0) continue;
    }
  }

  // 3. Fill remaining slots by overall priority score
  for (const item of sorted) {
    if (chosen.length >= maxSoak) break;
    add(item);
  }

  return chosen;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const pballDir = resolvePballDir(opts.pballDirOverride);
  const log = (...args) => {
    if (!opts.json) console.log(...args);
  };

  if (!pballDir) {
    const unmountedReport = {
      version: 1,
      generatedAt: new Date().toISOString(),
      pballMounted: false,
      totalDiscovered: 0,
      staticCleanCount: 0,
      stage2TestedCount: 0,
      stage2PassCount: 0,
      existingFeatured: [],
      recommendedNewMaps: [],
      stage2Results: [],
    };
    if (opts.outPath) {
      fs.mkdirSync(path.dirname(path.resolve(opts.outPath)), { recursive: true });
      fs.writeFileSync(opts.outPath, JSON.stringify(unmountedReport, null, 2), 'utf8');
    }
    if (opts.json) {
      process.stdout.write(JSON.stringify(unmountedReport, null, 2) + '\n');
    } else {
      console.log('[Map Vault Audit] pball directory is not mounted (standalone mode); exiting cleanly (0 maps audited).');
    }
    return;
  }

  const mapsDir = path.join(pballDir, 'maps');
  let bspFiles = fs
    .readdirSync(mapsDir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.toLowerCase().endsWith('.bsp'))
    .map((d) => d.name.slice(0, -4))
    .filter((name) => /^[a-zA-Z0-9_-]+$/.test(name))
    .sort((a, b) => a.localeCompare(b));

  if (opts.onlyMaps && opts.onlyMaps.size > 0) {
    bspFiles = bspFiles.filter((n) => opts.onlyMaps.has(n.toLowerCase()));
  }

  let globalMatLookup = {};
  const pballMatPath = path.join(pballDir, 'materials', 'pball.mat');
  if (fs.existsSync(pballMatPath)) {
    globalMatLookup = parseMatFile(fs.readFileSync(pballMatPath, 'utf8'));
  }
  const hasFile = createPballFileChecker(pballDir);

  const tStage1Start = performance.now();
  log(`[Map Vault Audit] Stage 1: Scanning ${bspFiles.length} BSPs under ${path.basename(pballDir)}/maps ...`);

  const staticAll = [];
  const staticClean = [];
  const existingSet = new Set(EXISTING_FEATURED_BSPS);
  let parseErrors = 0;

  for (const mapName of bspFiles) {
    let map;
    let rawSkyFaces = 0;
    try {
      const loaded = loadBspFromPball(pballDir, mapName);
      map = loaded.map;
      rawSkyFaces = loaded.rawSkyFaces;
    } catch {
      parseErrors++;
      continue;
    }

    const collider = new BspCollider(map);
    const spawns = auditSpawns(map, collider);
    const textures = auditTextures(map, pballDir, globalMatLookup, hasFile);

    const lookPath = path.join(mapsDir, `${mapName}.look.cfg`);
    const look = fs.existsSync(lookPath) ? fs.readFileSync(lookPath, 'utf8') : '';
    const { sky, ext: skyExt } = resolveSky(pballDir, mapName, map.sky, look);

    const litFaceCount = map.litFaceCount ?? map.faces.filter((f) => Boolean(f.lightmapRgb)).length;
    const litPct = map.faces.length > 0 ? round((litFaceCount / map.faces.length) * 100, 1) : 0;

    const funcDoorCount = map.entities.filter(
      (e) => e.classname === 'func_door' || e.classname === 'func_door_rotating',
    ).length;
    const funcBreakableCount =
      (map.breakables?.length ?? 0) ||
      map.entities.filter((e) => e.classname === 'func_breakable').length;
    const funcPlatCount =
      (map.plats?.length ?? 0) ||
      map.entities.filter((e) => e.classname === 'func_plat').length;
    const triggerPushCount = map.entities.filter((e) => e.classname === 'trigger_push').length;
    const ladderBrushCount = map.brushes.filter((b) => (b.contents & CONTENTS_LADDER) !== 0).length;
    const activeTeamCount = map.activeTeamCount ?? (spawns.perTeam[3] > 0 && spawns.perTeam[4] > 0 ? 4 : 2);

    const tags = inferMapVaultTags(map, sky, textures, activeTeamCount, rawSkyFaces);
    const hasValidObjectives =
      map.flags.length >= 1 || (spawns.perTeam[1] >= 4 && spawns.perTeam[2] >= 4);
    const hasTeamSpawns =
      spawns.perTeam[1] >= 4 &&
      spawns.perTeam[2] >= 4 &&
      (activeTeamCount < 4 || (spawns.perTeam[3] >= 4 && spawns.perTeam[4] >= 4));

    const staticReasons = [];
    if (!hasTeamSpawns) {
      staticReasons.push(`spawns(T1=${spawns.perTeam[1]},T2=${spawns.perTeam[2]},T3=${spawns.perTeam[3]},T4=${spawns.perTeam[4]})`);
    }
    if (spawns.rawStartSolid > 0) staticReasons.push(`rawSolid=${spawns.rawStartSolid}`);
    if (spawns.settledStartSolid > 0) staticReasons.push(`settledSolid=${spawns.settledStartSolid}`);
    if (!hasValidObjectives) staticReasons.push('noObjectives');
    if (textures.missingCount > 0) staticReasons.push(`missingTex=${textures.missingCount}`);

    const entry = {
      name: map.name,
      title: (map.title || map.name).replace(/\s+/g, ' ').trim(),
      existingFeatured: existingSet.has(map.name),
      gamemodeHint: map.gamemodeHint,
      activeTeamCount,
      teamColors: map.teamColors,
      tags,
      sky,
      skyExt,
      hasMat: textures.hasMapMat,
      pbrPct: textures.pbrPct,
      uniqueTex: textures.uniqueCount,
      missingTex: textures.missingCount,
      faces: map.faces.length,
      brushes: map.brushes.length,
      litFaceCount,
      litPct,
      flags: map.flags.length,
      bases: map.bases.length,
      pickups: map.pickups.length,
      spawns,
      mechanics: {
        funcDoorCount,
        funcBreakableCount,
        funcPlatCount,
        triggerPushCount,
        ladderBrushCount,
      },
      staticPass: staticReasons.length === 0,
      staticReasons,
      priorityScore: 0,
    };
    entry.priorityScore = computeCandidatePriority(entry);
    staticAll.push(entry);
    if (entry.staticPass) {
      staticClean.push(entry);
    }
  }

  const stage1Ms = round(performance.now() - tStage1Start, 1);
  log(
    `[Map Vault Audit] Stage 1 done in ${stage1Ms} ms: ${staticClean.length}/${bspFiles.length} static-clean (${parseErrors} unreadable).`,
  );

  // Stage 2: Nav + 64 Hz 8-Bot Soak on top candidates
  const candidates = selectStage2Candidates(staticClean, opts.maxSoak);
  const tStage2Start = performance.now();
  log(
    `[Map Vault Audit] Stage 2: Running BspNavGraph + 64 Hz 8-bot (${SOAK_TICKS}-tick) soak on ${candidates.length} candidates...`,
  );

  const stage2Results = [];
  for (const cand of candidates) {
    const { map } = loadBspFromPball(pballDir, cand.name);
    const collider = new BspCollider(map);
    const nav = auditNavGraph(map, collider);
    const soak = runSoak(map);

    const stage2Failures = [];
    if (nav.components !== 1) stage2Failures.push(`components=${nav.components}`);
    if (nav.mainComponentPct < 95) stage2Failures.push(`mainComp=${nav.mainComponentPct}%`);
    if (nav.spawnsInMainComp < cand.spawns.total) {
      stage2Failures.push(`spawnsInMain=${nav.spawnsInMainComp}/${cand.spawns.total}`);
    }
    if (!nav.t1Reachable || !nav.t2Reachable) {
      stage2Failures.push(`reach(T1=${nav.t1Reachable},T2=${nav.t2Reachable})`);
    }
    if (soak.avgMsPerTick > MAX_AVG_TICK_MS) {
      stage2Failures.push(`avgTick=${soak.avgMsPerTick}ms>${MAX_AVG_TICK_MS}ms`);
    }
    if (soak.nanCount > 0 || soak.voidFalls > 0) {
      stage2Failures.push(`nan=${soak.nanCount},void=${soak.voidFalls}`);
    }
    if (soak.botsMovedOutOfSpawn < 8) {
      stage2Failures.push(`moved=${soak.botsMovedOutOfSpawn}/8`);
    }
    if (soak.splats <= 0) {
      stage2Failures.push('splats=0');
    }

    const passed = stage2Failures.length === 0;
    const full = {
      ...cand,
      nav,
      soak,
      stage2Pass: passed,
      stage2Failures,
    };
    stage2Results.push(full);

    log(
      `  ${(passed ? 'PASS' : 'FAIL')} | ${cand.name.padEnd(20)} | ${cand.activeTeamCount}T | tags=[${cand.tags.join(',')}] | nav=${nav.nodes}n/${nav.components}c(${nav.mainComponentPct}%) | tick=${soak.avgMsPerTick.toFixed(3)}ms | splats=${String(soak.splats).padStart(3)} | moved=${soak.botsMovedOutOfSpawn}/8 | sky=${cand.sky}${cand.skyExt ? cand.skyExt : '(fallback)'}${passed ? '' : ` | ${stage2Failures.join(', ')}`}`,
    );
  }

  const stage2Ms = round(performance.now() - tStage2Start, 1);
  const existingFeatured = stage2Results.filter((r) => r.existingFeatured);
  const passingNew = stage2Results
    .filter((r) => !r.existingFeatured && r.stage2Pass)
    .sort((a, b) => {
      // Rank new passing maps by real skybox + quality + combat engagement + speed
      const skyA = a.skyExt ? 50 : -120;
      const skyB = b.skyExt ? 50 : -120;
      const scoreA = skyA + a.priorityScore + Math.min(40, a.soak.splats * 0.25) - a.soak.avgMsPerTick * 60;
      const scoreB = skyB + b.priorityScore + Math.min(40, b.soak.splats * 0.25) - b.soak.avgMsPerTick * 60;
      return scoreB - scoreA || a.name.localeCompare(b.name);
    });

  // Curate balanced top 22 new maps ensuring coverage across all 7 tags + special mechanics
  const recommendedNewMaps = [];
  const recSet = new Set();
  const pickRec = (m) => {
    if (!m || recSet.has(m.name) || recommendedNewMaps.length >= 22) return false;
    recSet.add(m.name);
    recommendedNewMaps.push(m);
    return true;
  };

  // Seed each underrepresented tag/mechanic first so every filter pill is rich!
  const seedBuckets = [
    passingNew.filter((m) => m.mechanics.funcPlatCount > 0),
    passingNew.filter((m) => m.mechanics.funcBreakableCount > 0),
    passingNew.filter((m) => m.activeTeamCount === 4),
    passingNew.filter((m) => m.tags.includes('woods')),
    passingNew.filter((m) => m.tags.includes('castle')),
    passingNew.filter((m) => m.tags.includes('night')),
    passingNew.filter((m) => m.tags.includes('indoor')),
    passingNew.filter((m) => m.tags.includes('classic')),
    passingNew.filter((m) => m.tags.includes('speedball')),
  ];
  for (let pass = 0; pass < 3 && recommendedNewMaps.length < 22; pass++) {
    for (const bucket of seedBuckets) {
      for (const m of bucket) {
        if (pickRec(m)) break;
      }
    }
  }
  for (const m of passingNew) {
    if (recommendedNewMaps.length >= 22) break;
    pickRec(m);
  }

  const tagCounts = Object.fromEntries(MAP_VAULT_TAGS.map((t) => [t, 0]));
  for (const m of [...existingFeatured, ...recommendedNewMaps]) {
    for (const t of m.tags) tagCounts[t] = (tagCounts[t] ?? 0) + 1;
  }

  const report = {
    version: 1,
    generatedAt: new Date().toISOString(),
    pballMounted: true,
    pballDirName: path.basename(pballDir),
    stage1Ms,
    stage2Ms,
    totalDiscovered: bspFiles.length,
    parseErrors,
    staticCleanCount: staticClean.length,
    stage2TestedCount: stage2Results.length,
    stage2PassCount: stage2Results.filter((r) => r.stage2Pass).length,
    passingNewCount: passingNew.length,
    combinedVaultTagCounts: tagCounts,
    existingFeatured,
    recommendedNewMaps,
    allPassingNewMaps: passingNew,
    stage2Results,
  };

  if (opts.outPath) {
    const resolvedOut = path.resolve(opts.outPath);
    fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
    fs.writeFileSync(resolvedOut, JSON.stringify(report, null, 2), 'utf8');
    log(`[Map Vault Audit] Wrote JSON report to ${resolvedOut}`);
  }

  if (opts.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    console.log(
      `\n[Map Vault Audit] Complete in ${round((stage1Ms + stage2Ms) / 1000, 1)}s — Stage 1 clean: ${staticClean.length}/${bspFiles.length}, Stage 2 PASS: ${report.stage2PassCount}/${stage2Results.length} (${passingNew.length} NEW 100%-clean maps).`,
    );
    console.log('[Map Vault Audit] Combined Tag Coverage (12 existing + top 22 new):', tagCounts);
    console.log('\n=== TOP RECOMMENDED NEW VAULT MAPS ===');
    for (let i = 0; i < recommendedNewMaps.length; i++) {
      const m = recommendedNewMaps[i];
      const mech = [];
      if (m.mechanics.funcPlatCount > 0) mech.push(`plat=${m.mechanics.funcPlatCount}`);
      if (m.mechanics.funcBreakableCount > 0) mech.push(`break=${m.mechanics.funcBreakableCount}`);
      if (m.mechanics.triggerPushCount > 0) mech.push(`push=${m.mechanics.triggerPushCount}`);
      if (m.mechanics.funcDoorCount > 0) mech.push(`door=${m.mechanics.funcDoorCount}`);
      console.log(
        `${String(i + 1).padStart(2)}. ${m.name.padEnd(20)} | ${m.activeTeamCount}T | tags=[${m.tags.join(',')}] | tick=${m.soak.avgMsPerTick.toFixed(3)}ms | splats=${String(m.soak.splats).padStart(3)} | sky=${m.sky}${m.skyExt || ''} | mat=${m.hasMat ? 'Y' : 'N'} | pbr=${m.pbrPct}% | missingTex=${m.missingTex} | ${mech.join(' ') || 'standard'} | "${m.title}"`,
      );
    }
  }
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isEntrypoint) {
  await main();
}
