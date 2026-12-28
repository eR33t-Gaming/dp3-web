import { performance } from 'node:perf_hooks';
import { BspCollider, MASK_PLAYERSOLID, MASK_SHOT, Vec3, createTraceResult } from '@dp3/bsp';
import { BotDirector } from '@dp3/bots';
import {
  BinaryDecodeContext,
  MatchWorld,
  PLAYER_MINS,
  PLAYER_STAND_MAXS,
  SIM_TICK_RATE,
  WorldSnapshot,
  decodeBinarySnapshot,
  encodeBinarySnapshot,
} from '@dp3/sim';
import { MapRepository } from '../apps/server/src/mapRepo.js';

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

function benchCollider(name: string, collider: BspCollider, bounds: { mins: Vec3; maxs: Vec3 }): void {
  const N = 100_000;
  const [minX, minY, minZ] = bounds.mins;
  const [maxX, maxY, maxZ] = bounds.maxs;
  const sx = maxX - minX;
  const sy = maxY - minY;
  const sz = Math.max(128, maxZ - minZ);

  const starts: Vec3[] = new Array(2048);
  const ends: Vec3[] = new Array(2048);
  let seed = 1337;
  const rnd = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0xffffffff;
  };
  for (let i = 0; i < 2048; i++) {
    const x0 = minX + rnd() * sx;
    const y0 = minY + rnd() * sy;
    const z0 = minZ + 64 + rnd() * (sz * 0.5);
    starts[i] = [x0, y0, z0];
    ends[i] = [x0 + (rnd() - 0.5) * 480, y0 + (rnd() - 0.5) * 480, z0 + (rnd() - 0.5) * 160];
  }

  const out = createTraceResult();
  for (let i = 0; i < 4000; i++) {
    collider.traceBoxInto(PLAYER_MINS, PLAYER_STAND_MAXS, starts[i & 2047], ends[i & 2047], MASK_PLAYERSOLID, out);
  }

  let hits = 0;
  const t0 = performance.now();
  for (let i = 0; i < N; i++) {
    collider.traceBoxInto(PLAYER_MINS, PLAYER_STAND_MAXS, starts[i & 2047], ends[i & 2047], MASK_PLAYERSOLID, out);
    if (out.hit) hits++;
  }
  const boxMs = performance.now() - t0;

  let rayHits = 0;
  const t1 = performance.now();
  for (let i = 0; i < N; i++) {
    collider.traceRayInto(starts[i & 2047], ends[i & 2047], MASK_SHOT, out);
    if (out.hit) rayHits++;
  }
  const rayMs = performance.now() - t1;

  console.log(
    `[COLLIDER-SoA] ${name.padEnd(18)} | box: ${((N / boxMs) * 1000).toFixed(0).padStart(9)} traces/s (${boxMs.toFixed(1)}ms, hits=${hits / 2}) | ray: ${((N / rayMs) * 1000).toFixed(0).padStart(9)} traces/s (${rayMs.toFixed(1)}ms, hits=${rayHits / 2})`,
  );
}

function benchRoomSim(name: string, repo: MapRepository, ticks = SIM_TICK_RATE * 10): void {
  const map = repo.getMap(name);
  const world = new MatchWorld(`bench_${name}`, name, map, 'ctf');
  const bots = new BotDirector(world);
  for (let i = 0; i < 8; i++) {
    world.addPlayer(`b_${i}`, bots.nextBotCallsign(), true);
  }

  for (let i = 0; i < 64; i++) {
    bots.updateBots();
    world.step();
  }

  const meta = world.buildMetaMessage([world.getSummary(8)]);
  const ctx: BinaryDecodeContext = {
    slotToPlayer: new Map(meta.roster.map((r) => [r.slot, r])),
    flagIds: meta.flagIds,
    roomId: meta.roomId,
    mapName: meta.mapName,
    mapTitle: meta.mapTitle,
    mode: meta.mode,
    teamColors: meta.teamColors,
  };
  const decodeTarget: WorldSnapshot = world.buildSnapshot([world.getSummary(8)], []);

  const samples: number[] = [];
  let jsonBytes = 0;
  let binBytes = 0;
  let jsonMs = 0;
  let binEncMs = 0;
  let binDecMs = 0;
  const summaries = [world.getSummary(8)];

  for (let i = 0; i < ticks; i++) {
    const t0 = performance.now();
    bots.updateBots();
    const { tickSplats } = world.step();
    samples.push(performance.now() - t0);

    const snap = world.buildSnapshot(summaries, tickSplats);

    const j0 = performance.now();
    const jStr = JSON.stringify({ type: 'snapshot', snapshot: snap });
    JSON.parse(jStr);
    jsonMs += performance.now() - j0;
    jsonBytes += Buffer.byteLength(jStr);

    const b0 = performance.now();
    const bin = encodeBinarySnapshot(snap, world.playerIdToSlot, false);
    binEncMs += performance.now() - b0;
    binBytes += bin.byteLength;

    const d0 = performance.now();
    decodeBinarySnapshot(bin, ctx, decodeTarget);
    binDecMs += performance.now() - d0;
  }

  samples.sort((a, b) => a - b);
  const avg = samples.reduce((a, b) => a + b, 0) / samples.length;
  const p50 = percentile(samples, 50);
  const p95 = percentile(samples, 95);
  const p99 = percentile(samples, 99);
  const avgJson = jsonBytes / ticks;
  const avgBin = binBytes / ticks;
  const ratio = avgJson / Math.max(1, avgBin);

  console.log(
    `[SIM 64Hz]     ${name.padEnd(18)} | tick avg=${avg.toFixed(3)}ms p50=${p50.toFixed(3)}ms p99=${p99.toFixed(3)}ms | JSON ${avgJson.toFixed(0)}B -> BIN ${avgBin.toFixed(0)}B (${ratio.toFixed(1)}x smaller! ${((avgBin * 64) / 1024).toFixed(1)} KB/s @64Hz | enc=${((binEncMs / ticks) * 1000).toFixed(1)}us dec=${((binDecMs / ticks) * 1000).toFixed(1)}us vs JSON ${((jsonMs / ticks) * 1000).toFixed(1)}us)`,
  );
}

function benchMultiRoomFleet(repo: MapRepository, roomCount = 10): void {
  const mapNames = ['pbcup', 'blitz', 'builtin_speedball'].filter(
    (m) => m === 'builtin_speedball' || repo.listCatalog().some((c) => c.name === m),
  );
  const worlds: { world: MatchWorld; bots: BotDirector }[] = [];
  for (let r = 0; r < roomCount; r++) {
    const map = repo.getMap(mapNames[r % mapNames.length]);
    const world = new MatchWorld(`fleet_${r}`, `Room ${r}`, map, 'ctf');
    const bots = new BotDirector(world);
    for (let i = 0; i < 8; i++) world.addPlayer(`f_${r}_${i}`, bots.nextBotCallsign(), true);
    worlds.push({ world, bots });
  }

  const samples: number[] = [];
  const ticks = 256;
  for (let t = 0; t < ticks; t++) {
    const t0 = performance.now();
    for (let r = 0; r < worlds.length; r++) {
      const { world, bots } = worlds[r];
      bots.updateBots();
      const { tickSplats } = world.step();
      const snap = world.buildSnapshot([], tickSplats);
      encodeBinarySnapshot(snap, world.playerIdToSlot, false);
    }
    samples.push(performance.now() - t0);
  }
  samples.sort((a, b) => a - b);
  const avg = samples.reduce((a, b) => a + b, 0) / samples.length;
  console.log(
    `[FLEET 64Hz]   ${roomCount} rooms (${roomCount * 8} players/bots) | full fleet tick avg=${avg.toFixed(3)}ms p95=${percentile(samples, 95).toFixed(3)}ms p99=${percentile(samples, 99).toFixed(3)}ms (budget: 15.625ms -> ${Math.floor(15.625 / Math.max(0.01, avg)) * roomCount} theoretical rooms/core!)`,
  );
}

const repo = new MapRepository();
const targets = ['pbcup', 'blitz', 'castle1', 'builtin_speedball'].filter(
  (m) => m === 'builtin_speedball' || repo.listCatalog().some((c) => c.name === m),
);

console.log(`=== DP3-Web Phase-A Breakthrough Benchmark (${new Date().toISOString()}) ===`);
for (const name of targets) {
  const map = repo.getMap(name);
  const col = new BspCollider(map);
  benchCollider(name, col, map.bounds);
}
for (const name of targets) {
  benchRoomSim(name, repo);
}
benchMultiRoomFleet(repo, 10);
