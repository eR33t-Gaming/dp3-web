#!/usr/bin/env node
/**
 * DP3-Web 10-Map Featured DP2 Corpus Audit (`scripts/qa-10maps.mjs`)
 *
 * Run via:
 *   node --import tsx scripts/qa-10maps.mjs
 *
 * Strictly read-only against DP3_PBALL_DIR. Audits all 10 featured maps:
 *   1. BSP geometry, Lump 7 lightmaps, spawns (`startsolid` raw & settled), flags, bases, pickups, open `func_door`s
 *   2. PBR `.mat` (`pball.mat` + `<map>.mat`) & retail `.jpg/.png/.tga/.wal` texture resolution
 *   3. `BspNavGraph` nodes, directed edges, connected components, and T1<->T2 flag reachability
 *   4. 64 Hz 8-bot CTF soak (20 simulated seconds = 1280 ticks/map): avg ms/tick, splats, kills, captures, NaN/void checks
 *   5. Emits rich Markdown + machine-readable JSON report to `deploy/10MAP-AUDIT.md`
 */

import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import {
  BspCollider,
  MASK_PLAYERSOLID,
  SURF_NODRAW,
  SURF_SKY,
  parseMatFile,
} from '@dp3/bsp';
import {
  MatchWorld,
  PLAYER_MINS,
  PLAYER_STAND_MAXS,
  SIM_TICK_RATE,
} from '@dp3/sim';
import { BotDirector, BspNavGraph } from '@dp3/bots';
import { MapRepository } from '../apps/server/src/mapRepo.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const REPORT_PATH = path.join(REPO_ROOT, 'deploy', '10MAP-AUDIT.md');

export const FEATURED_AUDIT_MAPS = [
  'pbcup',
  'blitz',
  'castle1',
  'shazam33',
  'midnight',
  'midnight2',
  'propaint1',
  'pbcup_sassault',
  'airtime',
  'builtin_speedball',
];

const SOAK_SECONDS = 20;
const SOAK_TICKS = SIM_TICK_RATE * SOAK_SECONDS; // 1280 ticks @ 64Hz

function round(n, decimals = 2) {
  const f = 10 ** decimals;
  return Math.round(n * f) / f;
}

function fileExistsInPball(pballDir, relPath) {
  if (!pballDir || !relPath) return false;
  const clean = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const full = path.join(pballDir, clean);
  return fs.existsSync(full) && fs.statSync(full).isFile();
}

function auditTextures(map, pballDir, globalMatLookup) {
  if (map.source === 'builtin') {
    const unique = new Set();
    for (const f of map.faces) {
      if ((f.surfaceFlags & (SURF_SKY | SURF_NODRAW)) !== 0) continue;
      if (f.texture) unique.add(f.texture.replace(/\\/g, '/').toLowerCase());
    }
    return {
      uniqueCount: unique.size,
      pbrRemasteredCount: 0,
      pbrWithNormalsCount: 0,
      pbrWithHeightCount: 0,
      retailResolvedCount: unique.size,
      pbrPct: 0,
      resolvedPct: 100,
      missingTextures: [],
      hasMapMat: false,
      mode: 'procedural',
    };
  }

  let matLookup = { ...globalMatLookup };
  let hasMapMat = false;
  if (pballDir) {
    const mapMatPath = path.join(pballDir, 'maps', `${map.name}.mat`);
    if (fs.existsSync(mapMatPath)) {
      hasMapMat = true;
      matLookup = { ...matLookup, ...parseMatFile(fs.readFileSync(mapMatPath, 'utf8')) };
    }
  }

  const uniqueTex = new Set();
  for (const f of map.faces) {
    if ((f.surfaceFlags & (SURF_SKY | SURF_NODRAW)) !== 0) continue;
    const raw = (f.texture || '').replace(/\\/g, '/').toLowerCase().trim();
    if (!raw || raw.includes('sky') || raw.includes('trigger') || raw.includes('clip') || raw.includes('hint') || raw.includes('skip') || raw.includes('nodraw')) {
      continue;
    }
    uniqueTex.add(raw);
  }

  let pbrRemasteredCount = 0;
  let pbrWithNormalsCount = 0;
  let pbrWithHeightCount = 0;
  let retailResolvedCount = 0;
  const missingTextures = [];

  for (const texKey of [...uniqueTex].sort()) {
    const def = matLookup[`textures/${texKey}`] ?? matLookup[texKey];
    let isPbr = false;
    let isRetail = false;

    if (def?.textureBase && fileExistsInPball(pballDir, def.textureBase)) {
      isPbr = true;
      isRetail = true;
      if (def.textureNormals && fileExistsInPball(pballDir, def.textureNormals)) {
        pbrWithNormalsCount++;
      }
      if (def.textureHeight && fileExistsInPball(pballDir, def.textureHeight)) {
        pbrWithHeightCount++;
      } else if (def.textureBase.toLowerCase().endsWith('.tga')) {
        const autoHeight = def.textureBase.replace(/\.tga$/i, '_h.tga');
        if (fileExistsInPball(pballDir, autoHeight)) {
          pbrWithHeightCount++;
        }
      }
    }

    if (!isRetail) {
      for (const ext of ['.jpg', '.png', '.tga', '.wal']) {
        if (fileExistsInPball(pballDir, `textures/${texKey}${ext}`)) {
          isRetail = true;
          break;
        }
      }
    }

    if (isPbr) pbrRemasteredCount++;
    if (isRetail) retailResolvedCount++;
    else missingTextures.push(texKey);
  }

  const uniqueCount = uniqueTex.size;
  return {
    uniqueCount,
    pbrRemasteredCount,
    pbrWithNormalsCount,
    pbrWithHeightCount,
    retailResolvedCount,
    pbrPct: uniqueCount > 0 ? round((pbrRemasteredCount / uniqueCount) * 100, 1) : 100,
    resolvedPct: uniqueCount > 0 ? round((retailResolvedCount / uniqueCount) * 100, 1) : 100,
    missingTextures,
    hasMapMat,
    mode: pballDir ? 'pball' : 'standalone',
  };
}

function auditSpawns(map, collider) {
  let team1 = 0;
  let team2 = 0;
  let rawStartSolid = 0;
  let settledStartSolid = 0;
  const solidSpawnDetails = [];

  for (let i = 0; i < map.spawns.length; i++) {
    const sp = map.spawns[i];
    if (sp.team === 1) team1++;
    else team2++;

    // Raw entity origin check
    const rawTr = collider.traceBox(
      PLAYER_MINS,
      PLAYER_STAND_MAXS,
      sp.origin,
      sp.origin,
      MASK_PLAYERSOLID,
    );
    if (rawTr.startsolid || rawTr.allsolid) {
      rawStartSolid++;
    }

    // Settled spawn check (mirrors MatchWorld.spawnPlayer floor settle: z+16 -> z-128)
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
    if (postTr.startsolid || postTr.allsolid) {
      settledStartSolid++;
      solidSpawnDetails.push(`team${sp.team}#${i}@(${settled.map((v) => Math.round(v)).join(',')})`);
    }
  }

  return {
    total: map.spawns.length,
    team1,
    team2,
    rawStartSolid,
    settledStartSolid,
    solidSpawnDetails,
  };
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
    if (cid >= 0) {
      compSizes.set(cid, (compSizes.get(cid) ?? 0) + 1);
    }
  }
  const componentCount = compSizes.size;
  const mainCompSize = compSizes.get(nav.mainComponent) ?? 0;
  const mainComponentPct = nodeCount > 0 ? round((mainCompSize / nodeCount) * 100, 1) : 0;

  // Check spawn isolation relative to mainComponent
  let spawnsInMainComp = 0;
  for (const sp of map.spawns) {
    const nIdx = nav.nearestVisibleNode(sp.origin);
    if (nIdx >= 0 && nav.componentId[nIdx] === nav.mainComponent) {
      spawnsInMainComp++;
    }
  }

  // Test T1 spawn -> T2 flag (or neutral center flag) AND T2 spawn -> T1 flag (or neutral center flag)
  const t1Spawn = map.spawns.find((s) => s.team === 1)?.origin ?? map.spawns[0]?.origin ?? null;
  const t2Spawn = map.spawns.find((s) => s.team === 2)?.origin ?? map.spawns[map.spawns.length - 1]?.origin ?? null;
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
    let endIdx = startNode;
    if (len > 0) {
      endIdx = pathIds[len - 1];
    } else if (startNode === goalNode) {
      endIdx = startNode;
    }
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
    return {
      reachable,
      waypoints: len,
      sameComponent,
      endDist: round(endDist, 1),
    };
  };

  const t1ToFlag = checkReach(t1Spawn, t1Goal);
  const t2ToFlag = checkReach(t2Spawn, t2Goal);

  return {
    buildMs,
    nodes: nodeCount,
    edges: edgeCount,
    components: componentCount,
    mainComponentNodes: mainCompSize,
    mainComponentPct,
    spawnsInMainComp,
    goalKind,
    t1ToFlag,
    t2ToFlag,
  };
}

function runSoak(map) {
  const mode = map.flags.length > 0 ? 'ctf' : 'elim';
  const world = new MatchWorld(`audit_${map.name}`, map.title, map, mode);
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
  const tickDurations = new Float64Array(SOAK_TICKS);

  const startAll = performance.now();
  for (let t = 0; t < SOAK_TICKS; t++) {
    const t0 = performance.now();
    bots.updateBots();
    const { tickSplats } = world.step();
    tickDurations[t] = performance.now() - t0;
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
        const prev = maxDistMoved.get(p.id) ?? 0;
        if (d > prev) maxDistMoved.set(p.id, d);
      }
    }
  }
  const elapsedMs = performance.now() - startAll;

  tickDurations.sort();
  const p99TickMs = tickDurations[Math.min(SOAK_TICKS - 1, Math.floor(SOAK_TICKS * 0.99))];

  let kills = 0;
  let captures = 0;
  let botsMovedOutOfSpawn = 0;
  for (const p of world.players.values()) {
    kills += p.kills;
    captures += p.captures;
    if ((maxDistMoved.get(p.id) ?? 0) > 128) botsMovedOutOfSpawn++;
  }
  const scoreTotal = (world.scores[1] ?? 0) + (world.scores[2] ?? 0);

  return {
    mode,
    ticks: SOAK_TICKS,
    simSeconds: SOAK_SECONDS,
    elapsedMs: round(elapsedMs, 1),
    avgMsPerTick: round(elapsedMs / SOAK_TICKS, 3),
    p99TickMs: round(p99TickMs, 3),
    splats,
    kills,
    captures: Math.max(captures, mode === 'ctf' ? scoreTotal : 0),
    scores: [world.scores[1] ?? 0, world.scores[2] ?? 0],
    botsMovedOutOfSpawn,
    nanCount,
    voidFalls,
  };
}

function buildMarkdownReport(summary) {
  const lines = [];
  lines.push('# DP3-Web 10-Map Featured DP2 Corpus Audit');
  lines.push('');
  lines.push(`- **Generated:** \`${summary.generatedAt}\``);
  lines.push(`- **DP2/DP3 Asset Source:** ${summary.pballMounted ? `Mounted read-only (\`${summary.pballDir}\`)` : 'Standalone clean-room fallback'}`);
  lines.push(`- **Maps Audited:** ${summary.maps.length} / ${FEATURED_AUDIT_MAPS.length} (\`${FEATURED_AUDIT_MAPS.join('`, `')}\`)`);
  lines.push(`- **Overall Status:** **${summary.overallStatus}** (${summary.passCount} PASS · ${summary.warnCount} WARN · ${summary.failCount} FAIL)`);
  lines.push(`- **Simulation Budget:** 64 Hz × ${SOAK_SECONDS}s (${SOAK_TICKS} ticks, 8 bots/map) — max avg tick **${summary.maxAvgTickMs} ms/tick** (budget < 2.0 ms), **${summary.totalNanOrVoid} NaN/void faults**`);
  lines.push('');

  lines.push('## 1. Geometry, Lump 7 Lightmaps, Spawns & Open Doors');
  lines.push('');
  lines.push('| Map | Source | Mode | Faces | Brushes | Lump 7 Lit | Spawns (T1/T2) | Raw/Settled Solid | Flags | Bases | Pickups | `func_door` |');
  lines.push('| :--- | :--- | :--- | ---: | ---: | ---: | :---: | :---: | ---: | ---: | ---: | ---: |');
  for (const m of summary.maps) {
    const litStr = `${m.geometry.litFaceCount}/${m.geometry.faces} (${m.geometry.litPct}%)`;
    const spStr = `${m.spawns.team1}/${m.spawns.team2}`;
    const solStr = `${m.spawns.rawStartSolid}/${m.spawns.settledStartSolid}`;
    lines.push(
      `| \`${m.name}\` | ${m.source} | \`${m.gamemodeHint}\` | ${m.geometry.faces} | ${m.geometry.brushes} | ${litStr} | ${spStr} | ${solStr} | ${m.geometry.flags} | ${m.geometry.bases} | ${m.geometry.pickups} | ${m.geometry.funcDoorCount} |`,
    );
  }
  lines.push('');

  lines.push('## 2. PBR & Retail Texture Resolution Audit');
  lines.push('');
  lines.push('| Map | `.mat` | Unique Tex | PBR Remastered | With Normals | With Height | Retail Resolved | Missing |');
  lines.push('| :--- | :---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const m of summary.maps) {
    const t = m.textures;
    lines.push(
      `| \`${m.name}\` | ${t.hasMapMat ? 'yes' : '—'} | ${t.uniqueCount} | ${t.pbrRemasteredCount} (${t.pbrPct}%) | ${t.pbrWithNormalsCount} | ${t.pbrWithHeightCount} | ${t.retailResolvedCount}/${t.uniqueCount} (${t.resolvedPct}%) | ${t.missingTextures.length} |`,
    );
  }
  lines.push('');

  const mapsWithMissing = summary.maps.filter((m) => m.textures.missingTextures.length > 0);
  if (mapsWithMissing.length > 0) {
    lines.push('### Unresolved / Missing Textures by Map');
    lines.push('');
    for (const m of mapsWithMissing) {
      lines.push(`- **\`${m.name}\`** (${m.textures.missingTextures.length}): \`${m.textures.missingTextures.join('`, `')}\``);
    }
    lines.push('');
  } else {
    lines.push('_Zero unresolved retail/PBR textures across all 10 audited maps!_');
    lines.push('');
  }

  lines.push('## 3. `BspNavGraph` Connectivity & Flag Pathing');
  lines.push('');
  lines.push('| Map | Build (ms) | Nodes | Directed Edges | Components | Main Comp % | Spawns in Main | Goal | T1 -> Goal | T2 -> Goal |');
  lines.push('| :--- | ---: | ---: | ---: | ---: | ---: | :---: | :--- | :---: | :---: |');
  for (const m of summary.maps) {
    const n = m.nav;
    const t1Ok = n.t1ToFlag.reachable ? `PASS (${n.t1ToFlag.waypoints}wp)` : `WARN (sameComp=${n.t1ToFlag.sameComponent}, dist=${n.t1ToFlag.endDist}u)`;
    const t2Ok = n.t2ToFlag.reachable ? `PASS (${n.t2ToFlag.waypoints}wp)` : `WARN (sameComp=${n.t2ToFlag.sameComponent}, dist=${n.t2ToFlag.endDist}u)`;
    lines.push(
      `| \`${m.name}\` | ${n.buildMs} | ${n.nodes} | ${n.edges} | ${n.components} | ${n.mainComponentPct}% | ${n.spawnsInMainComp}/${m.spawns.total} | \`${n.goalKind}\` | ${t1Ok} | ${t2Ok} |`,
    );
  }
  lines.push('');

  lines.push(`## 4. 64 Hz 8-Bot CTF Soak (${SOAK_SECONDS}s = ${SOAK_TICKS} Ticks/Map)`);
  lines.push('');
  lines.push('| Map | Mode | Avg ms/tick | p99 ms | Splats | Kills | Captures | Score | Moved Bots | NaN / Void | Status |');
  lines.push('| :--- | :--- | ---: | ---: | ---: | ---: | ---: | :---: | :---: | :---: | :---: |');
  for (const m of summary.maps) {
    const s = m.soak;
    lines.push(
      `| \`${m.name}\` | \`${s.mode}\` | ${s.avgMsPerTick.toFixed(3)} | ${s.p99TickMs.toFixed(3)} | ${s.splats} | ${s.kills} | ${s.captures} | ${s.scores[0]}–${s.scores[1]} | ${s.botsMovedOutOfSpawn}/8 | ${s.nanCount}/${s.voidFalls} | **${m.status}** |`,
    );
  }
  lines.push('');

  lines.push('## 5. Actionable Round 6 Fix List');
  lines.push('');
  if (summary.actionItems.length === 0) {
    lines.push('- All 10 featured maps passed geometry, texture, nav connectivity, and 64 Hz 8-bot soak checks with zero anomalies!');
  } else {
    for (const item of summary.actionItems) {
      lines.push(`- **[${item.severity}] \`${item.map}\` (${item.category}):** ${item.detail}`);
    }
  }
  lines.push('');

  lines.push('## 6. Machine-Readable JSON Summary');
  lines.push('');
  lines.push('```json');
  lines.push(JSON.stringify(summary, null, 2));
  lines.push('```');
  lines.push('');

  return lines.join('\n');
}

async function main() {
  const repo = new MapRepository();
  const pballDir = repo.pballDir;

  let globalMatLookup = {};
  if (pballDir) {
    const pballMatPath = path.join(pballDir, 'materials', 'pball.mat');
    if (fs.existsSync(pballMatPath)) {
      globalMatLookup = parseMatFile(fs.readFileSync(pballMatPath, 'utf8'));
    }
  }

  console.log(`[10-Map Audit] Auditing ${FEATURED_AUDIT_MAPS.length} featured maps (pballDir=${pballDir ?? 'standalone'})...`);

  const results = [];
  const actionItems = [];
  let fatalErrorCount = 0;

  for (const mapName of FEATURED_AUDIT_MAPS) {
    const map = repo.getMap(mapName);
    const collider = new BspCollider(map);

    const litFaceCount = map.litFaceCount ?? map.faces.filter((f) => Boolean(f.lightmapRgb)).length;
    const funcDoorCount = map.entities.filter(
      (e) => e.classname === 'func_door' || e.classname === 'func_door_rotating',
    ).length;
    const teleportCount = map.entities.filter(
      (e) => e.classname === 'trigger_teleport' || e.classname === 'misc_teleporter',
    ).length;
    const jumpPadCount = map.entities.filter(
      (e) => e.classname === 'trigger_push',
    ).length;

    const spawns = auditSpawns(map, collider);
    const textures = auditTextures(map, pballDir, globalMatLookup);
    const nav = auditNavGraph(map, collider);
    const soak = runSoak(map);

    const warnings = [];
    const failures = [];

    if (soak.nanCount > 0 || soak.voidFalls > 0) {
      failures.push(`NaN=${soak.nanCount}, voidFalls=${soak.voidFalls}`);
      actionItems.push({
        severity: 'P0',
        map: mapName,
        category: 'physics',
        detail: `Simulation recorded NaN=${soak.nanCount}, voidFalls=${soak.voidFalls} during ${SOAK_TICKS}-tick soak.`,
      });
    }
    if (spawns.settledStartSolid > 0) {
      warnings.push(`${spawns.settledStartSolid} settled startsolid spawns`);
      actionItems.push({
        severity: 'P1',
        map: mapName,
        category: 'spawns',
        detail: `${spawns.settledStartSolid}/${spawns.total} spawn(s) remain startsolid after floor-settle (${spawns.solidSpawnDetails.slice(0, 4).join(', ')}). Check brush/door clearance or spawn settle offset.`,
      });
    }
    if (spawns.team1 === 0 || spawns.team2 === 0) {
      warnings.push(`missing team spawns (T1=${spawns.team1}, T2=${spawns.team2})`);
      actionItems.push({
        severity: 'P1',
        map: mapName,
        category: 'spawns',
        detail: `Unbalanced/missing spawns (T1=${spawns.team1}, T2=${spawns.team2}).`,
      });
    }
    if (!nav.t1ToFlag.reachable || !nav.t2ToFlag.reachable) {
      warnings.push(`flag nav pathing (T1=${nav.t1ToFlag.reachable}, T2=${nav.t2ToFlag.reachable})`);
      const hints = [];
      if (nav.nodes >= 1500) hints.push('hit MAX_NAV_NODES=1500 cap before covering far bases');
      if (teleportCount > 0) hints.push(`${teleportCount} trigger_teleport entities (not yet linked in nav graph)`);
      if (jumpPadCount > 0) hints.push(`${jumpPadCount} trigger_push jump pads (not yet linked in nav graph)`);
      if (funcDoorCount > 0) hints.push(`${funcDoorCount} func_door entities near base/spawn rooms`);
      const hintSuffix = hints.length > 0 ? ` Root-cause clues: ${hints.join('; ')}.` : '';
      actionItems.push({
        severity: 'P1',
        map: mapName,
        category: 'navgraph',
        detail: `Flag connectivity gap: T1->${nav.goalKind} reachable=${nav.t1ToFlag.reachable} (sameComp=${nav.t1ToFlag.sameComponent}, dist=${nav.t1ToFlag.endDist}u), T2->${nav.goalKind} reachable=${nav.t2ToFlag.reachable} (sameComp=${nav.t2ToFlag.sameComponent}, dist=${nav.t2ToFlag.endDist}u).${hintSuffix}`,
      });
    }
    if (nav.components > 1 && nav.mainComponentPct < 85) {
      warnings.push(`${nav.components} nav components (main ${nav.mainComponentPct}%)`);
      actionItems.push({
        severity: 'P2',
        map: mapName,
        category: 'navgraph',
        detail: `Fragmented nav graph: ${nav.components} connected components with main component covering ${nav.mainComponentPct}% (${nav.mainComponentNodes}/${nav.nodes} nodes). Check high ledges/ramps/ladders.`,
      });
    }
    if (textures.missingTextures.length > 0) {
      warnings.push(`${textures.missingTextures.length} missing textures`);
      actionItems.push({
        severity: 'P2',
        map: mapName,
        category: 'textures',
        detail: `${textures.missingTextures.length}/${textures.uniqueCount} textures unresolved in DP3_PBALL_DIR (${textures.missingTextures.slice(0, 8).join(', ')}${textures.missingTextures.length > 8 ? ', ...' : ''}). Add .mat mappings or procedural fallback presets.`,
      });
    }
    if (map.source === 'bsp' && litFaceCount === 0) {
      warnings.push('0 Lump 7 lit faces');
      actionItems.push({
        severity: 'P2',
        map: mapName,
        category: 'lightmaps',
        detail: 'BSP has 0 Lump 7 lit faces (relying purely on vertex-AO fallback).',
      });
    }
    if (soak.botsMovedOutOfSpawn < 6) {
      warnings.push(`only ${soak.botsMovedOutOfSpawn}/8 bots left spawn`);
      actionItems.push({
        severity: 'P1',
        map: mapName,
        category: 'bots',
        detail: `Only ${soak.botsMovedOutOfSpawn}/8 bots moved >128u from spawn during ${SOAK_SECONDS}s soak (check spawn exits / func_door / nav seeding).`,
      });
    }
    if (soak.splats === 0) {
      warnings.push(`0 splats in ${SOAK_SECONDS}s soak`);
      actionItems.push({
        severity: 'P2',
        map: mapName,
        category: 'bots',
        detail: `0 paint splats during ${SOAK_SECONDS}s 8-bot soak — check map sightlines, spawn spacing, or nav progression.`,
      });
    }

    const status = failures.length > 0 ? 'FAIL' : warnings.length > 0 ? 'WARN' : 'PASS';
    if (failures.length > 0) fatalErrorCount++;

    results.push({
      name: mapName,
      title: map.title,
      source: map.source,
      gamemodeHint: map.gamemodeHint,
      teamColors: map.teamColors,
      status,
      warnings,
      failures,
      geometry: {
        faces: map.faces.length,
        brushes: map.brushes.length,
        litFaceCount,
        litPct: map.faces.length > 0 ? round((litFaceCount / map.faces.length) * 100, 1) : 0,
        flags: map.flags.length,
        bases: map.bases.length,
        pickups: map.pickups.length,
        funcDoorCount,
        teleportCount,
        jumpPadCount,
      },
      spawns,
      textures,
      nav,
      soak,
    });

    console.log(
      `  ${mapName.padEnd(18)} | ${status.padEnd(4)} | faces=${String(map.faces.length).padStart(5)} lit=${String(litFaceCount).padStart(5)} | tex=${textures.retailResolvedCount}/${textures.uniqueCount} (PBR ${textures.pbrPct}%) | nav=${nav.nodes}n/${nav.components}c T1=${nav.t1ToFlag.reachable ? 'OK' : 'NO'} T2=${nav.t2ToFlag.reachable ? 'OK' : 'NO'} | soak=${soak.avgMsPerTick.toFixed(3)}ms/t splats=${soak.splats} kills=${soak.kills} moved=${soak.botsMovedOutOfSpawn}/8`,
    );
  }

  const passCount = results.filter((r) => r.status === 'PASS').length;
  const warnCount = results.filter((r) => r.status === 'WARN').length;
  const failCount = results.filter((r) => r.status === 'FAIL').length;
  const maxAvgTickMs = round(Math.max(...results.map((r) => r.soak.avgMsPerTick)), 3);
  const totalNanOrVoid = results.reduce((s, r) => s + r.soak.nanCount + r.soak.voidFalls, 0);

  const summary = {
    version: 1,
    generatedAt: new Date().toISOString(),
    pballMounted: Boolean(pballDir),
    pballDir: pballDir ? path.basename(pballDir) : null,
    overallStatus: failCount > 0 ? 'FAIL' : warnCount > 0 ? 'PASS_WITH_WARNINGS' : 'PASS',
    passCount,
    warnCount,
    failCount,
    maxAvgTickMs,
    totalNanOrVoid,
    maps: results,
    actionItems,
  };

  fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
  const md = buildMarkdownReport(summary);
  fs.writeFileSync(REPORT_PATH, md, 'utf8');
  console.log(`\n[10-Map Audit] Wrote report to ${REPORT_PATH}`);
  console.log(
    `[10-Map Audit] Summary: ${summary.overallStatus} (${passCount} PASS, ${warnCount} WARN, ${failCount} FAIL, maxAvgTick=${maxAvgTickMs}ms, NaN/void=${totalNanOrVoid})`,
  );

  if (fatalErrorCount > 0) {
    process.exitCode = 1;
  }
}

await main();
