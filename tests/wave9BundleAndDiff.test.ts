import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildBuiltinSpeedballMap } from '../packages/bsp/src/index.js';
import {
  MatchWorld,
  type PlayerSnapshot,
  type WorldSnapshot,
} from '../packages/sim/src/index.js';
import {
  DEFAULT_MANUAL_SWITCH_SUPPRESS_MS,
  DEFAULT_MULTI_TAG_WINDOW_MS,
  PickupDiffTracker,
  type ExtendedPlayerSnapshot,
  type PickupDiffEvent,
} from '../apps/client/src/core/pickupDiffTracker.js';
import { resolveManualChunk } from '../apps/client/vite.config.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const TRACKER_PATH = path.join(REPO_ROOT, 'apps', 'client', 'src', 'core', 'pickupDiffTracker.ts');
const VITE_CONFIG_PATH = path.join(REPO_ROOT, 'apps', 'client', 'vite.config.ts');
const CLIENT_DIST_DIR = path.join(REPO_ROOT, 'apps', 'client', 'dist');

// ============================================================================
// SNAPSHOT BUILDER HELPER (PORTABLE, ZERO SERVER / ZERO BROWSER)
// ============================================================================

function createBaseWorldSnapshot(
  opts?: {
    roomId?: string;
    mapName?: string;
    roundNumber?: number;
    roundState?: 'active' | 'intermission';
    serverTimeMs?: number;
    localOverrides?: Partial<ExtendedPlayerSnapshot>;
    enemyOverrides?: Partial<ExtendedPlayerSnapshot>;
  },
): WorldSnapshot {
  const map = buildBuiltinSpeedballMap();
  const world = new MatchWorld(opts?.roomId ?? 'room-w9', 'Wave9Test', map, 'ctf');
  const pLocal = world.addPlayer('p_local', 'Blitz33t', false, 1);
  const pEnemy = world.addPlayer('p_enemy', 'Rival', false, 2);
  pLocal.alive = true;
  pEnemy.alive = true;

  const snap = world.buildSnapshot([world.getSummary(8)], []);
  snap.roomId = opts?.roomId ?? 'room-w9';
  snap.mapName = opts?.mapName ?? 'pbcup';
  snap.roundNumber = opts?.roundNumber ?? 1;
  snap.roundState = opts?.roundState ?? 'active';
  snap.serverTimeMs = opts?.serverTimeMs ?? 10_000;
  snap.splats = [];
  snap.kills = [];
  snap.announcements = [];
  snap.shotEvents = [];

  const localSnap = snap.players.find((p) => p.id === 'p_local') as ExtendedPlayerSnapshot;
  localSnap.marker = 'pgp';
  localSnap.barrel = 'none';
  localSnap.hopperMax = 15;
  localSnap.ammo = 15;
  localSnap.co2Size = '12oz';
  localSnap.co2Percent = 100;
  localSnap.noAir = false;
  localSnap.co2SwappingMs = 0;
  localSnap.co2Spares = { g12: 0, oz7: 0, oz12: 1, oz20: 0 };
  localSnap.grenades = 0;
  localSnap.smokeGrenades = 0;
  localSnap.kills = 0;
  localSnap.captures = 0;
  localSnap.returns = 0;
  localSnap.alive = true;
  localSnap.isSpectator = false;
  localSnap.spectateMode = 'none';
  if (opts?.localOverrides) {
    Object.assign(localSnap, opts.localOverrides);
  }

  const enemySnap = snap.players.find((p) => p.id === 'p_enemy') as ExtendedPlayerSnapshot;
  enemySnap.alive = true;
  enemySnap.carryingFlagId = null;
  if (opts?.enemyOverrides) {
    Object.assign(enemySnap, opts.enemyOverrides);
  }

  return snap;
}

function cloneSnap(
  base: WorldSnapshot,
  patch: {
    serverTimeMs: number;
    roomId?: string;
    mapName?: string;
    roundNumber?: number;
    roundState?: 'active' | 'intermission';
    local?: Partial<ExtendedPlayerSnapshot>;
    enemy?: Partial<ExtendedPlayerSnapshot>;
    splats?: WorldSnapshot['splats'];
    kills?: WorldSnapshot['kills'];
    announcements?: WorldSnapshot['announcements'];
    shotEvents?: WorldSnapshot['shotEvents'];
  },
): WorldSnapshot {
  const players: PlayerSnapshot[] = base.players.map((p) => {
    const copy: ExtendedPlayerSnapshot = {
      ...(p as ExtendedPlayerSnapshot),
      origin: [...p.origin],
      velocity: [...p.velocity],
      co2Spares: p.co2Spares ? { ...p.co2Spares } : undefined,
    };
    if (copy.id === 'p_local' && patch.local) Object.assign(copy, patch.local);
    if (copy.id === 'p_enemy' && patch.enemy) Object.assign(copy, patch.enemy);
    return copy;
  });

  return {
    ...base,
    roomId: patch.roomId ?? base.roomId,
    mapName: patch.mapName ?? base.mapName,
    roundNumber: patch.roundNumber ?? base.roundNumber,
    roundState: patch.roundState ?? base.roundState,
    serverTimeMs: patch.serverTimeMs,
    players,
    splats: patch.splats ?? [],
    kills: patch.kills ?? [],
    announcements: patch.announcements ?? [],
    shotEvents: patch.shotEvents ?? [],
  };
}

// ============================================================================
// 1. LANE 1 — `PickupDiffTracker` (ZERO-GC, 6 PICKUPS, 6 MEDALS, RESETS)
// ============================================================================

describe('Wave 9 Lane 1: PickupDiffTracker (apps/client/src/core/pickupDiffTracker.ts)', () => {
  it('enforces pure static guardrails (0 DOM/audio/server/Three.js/hardcoded-path imports) & exports default constants', () => {
    expect(DEFAULT_MULTI_TAG_WINDOW_MS).toBe(4500);
    expect(DEFAULT_MANUAL_SWITCH_SUPPRESS_MS).toBe(1200);

    const src = fs.readFileSync(TRACKER_PATH, 'utf8');
    expect(src).not.toMatch(/\bdocument\.|\bwindow\.|\bAudioContext\b/);
    expect(src).not.toMatch(/backdrop-filter|\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML\b/i);
    expect(src).not.toMatch(/from\s+['"][^'"]*(?:apps\/server|\.\.\/audio|\.\.\/ambient)/);
    expect(src).not.toMatch(/(?:import|export)\s+[^'"]*from\s+['"]three['"]/);
    expect(src).not.toMatch(/C:\\Users\\|\/Users\/[A-Za-z]|\/home\/[A-Za-z]/);
  });

  it('reuses a single pre-allocated step() array and event pool structs with zero steady-state allocations', () => {
    const tracker = new PickupDiffTracker();
    const s0 = createBaseWorldSnapshot({ serverTimeMs: 1000 });
    const first = tracker.step(s0, 'p_local');
    expect(first.length).toBe(0);

    const s1 = cloneSnap(s0, { serverTimeMs: 1050, local: { grenades: 1 } });
    const out1 = tracker.step(s1, 'p_local');
    expect(out1).toBe(first); // exact reused array reference!
    expect(out1.length).toBe(1);
    const evRef1 = out1[0];
    expect(evRef1.kind).toBe('grenade');

    const s2 = cloneSnap(s1, { serverTimeMs: 1100, local: { smokeGrenades: 1 } });
    const out2 = tracker.step(s2, 'p_local');
    expect(out2).toBe(first); // still the exact same array!
    expect(out2.length).toBe(1);
    expect(out2[0]).toBe(evRef1); // exact same pool slot 0 struct reused!
    expect(out2[0].kind).toBe('smoke');

    // Steady-state no-op tick resets array length to 0 cleanly
    const s3 = cloneSnap(s2, { serverTimeMs: 1150 });
    const out3 = tracker.step(s3, 'p_local');
    expect(out3).toBe(first);
    expect(out3.length).toBe(0);
  });

  it('detects all 6 floor pickups while suppressing manual marker switches, drops, marker-induced hopper bumps, and CO2 spare auto-swaps', () => {
    const tracker = new PickupDiffTracker();
    const s0 = createBaseWorldSnapshot({ serverTimeMs: 1000 });
    expect(tracker.step(s0, 'p_local').length).toBe(0);

    // 1. Marker pickup (unseen higher rank pgp -> autococker) + marker-switch hopper capacity jump (15 -> 200)
    // MUST emit ONLY 'marker' (Autococker) and NOT a false 'hopper' toast!
    const s1 = cloneSnap(s0, {
      serverTimeMs: 1100,
      local: { marker: 'autococker', hopperMax: 200, ammo: 200 },
    });
    const ev1 = tracker.step(s1, 'p_local').map((e) => ({ kind: e.kind, label: e.label, itemId: e.itemId }));
    expect(ev1).toEqual([{ kind: 'marker', label: 'Autococker', itemId: 'autococker' }]);

    // 2. Manual switch (`notifyManualMarkerSwitch`) to higher-rank automag MUST NOT emit marker pickup!
    tracker.notifyManualMarkerSwitch('automag', 1200);
    const s2 = cloneSnap(s1, {
      serverTimeMs: 1250,
      local: { marker: 'automag', hopperMax: 200, ammo: 200 },
    });
    expect(tracker.step(s2, 'p_local').length).toBe(0);

    // 3. Cycling back to already-seen marker or dropping weapon (rank decrease) emits 0!
    const s3 = cloneSnap(s2, { serverTimeMs: 1300, local: { marker: 'pgp', hopperMax: 15, ammo: 15 } });
    expect(tracker.step(s3, 'p_local').length).toBe(0);
    const s4 = cloneSnap(s3, { serverTimeMs: 1350, local: { marker: 'autococker', hopperMax: 200, ammo: 200 } });
    expect(tracker.step(s4, 'p_local').length).toBe(0);

    // 4. Barrel upgrade (none -> brass -> steel -> rifled) emits; barrel drop (-> none) emits 0!
    const s5 = cloneSnap(s4, { serverTimeMs: 1400, local: { barrel: 'brass' } });
    expect(tracker.step(s5, 'p_local')[0]).toMatchObject({ category: 'pickup', kind: 'barrel', label: 'Brass Barrel' });
    const s6 = cloneSnap(s5, { serverTimeMs: 1450, local: { barrel: 'steel' } });
    expect(tracker.step(s6, 'p_local')[0]).toMatchObject({ category: 'pickup', kind: 'barrel', label: 'Steel Barrel' });
    const s7 = cloneSnap(s6, { serverTimeMs: 1500, local: { barrel: 'none' } });
    expect(tracker.step(s7, 'p_local').length).toBe(0);

    // 5. Real Hopper upgrade (200 -> 300) emits 'hopper'
    const s8 = cloneSnap(s7, { serverTimeMs: 1550, local: { hopperMax: 300 } });
    expect(tracker.step(s8, 'p_local')[0]).toMatchObject({
      category: 'pickup',
      kind: 'hopper',
      label: '300-Ball Hopper',
      itemId: '300',
    });

    // 6. CO2 spare pickup (highest tier 20oz reported)
    const s9 = cloneSnap(s8, {
      serverTimeMs: 1600,
      local: { co2Spares: { g12: 0, oz7: 1, oz12: 1, oz20: 1 } },
    });
    expect(tracker.step(s9, 'p_local')[0]).toMatchObject({
      category: 'pickup',
      kind: 'co2',
      label: '20oz CO₂',
      itemId: '20oz',
      count: 2,
    });

    // 7. Multi-tick auto-swap from spares MUST emit 0 false CO2 toasts!
    const s10 = cloneSnap(s9, {
      serverTimeMs: 1650,
      local: { co2Percent: 0, noAir: true, co2SwappingMs: 0 },
    });
    expect(tracker.step(s10, 'p_local').length).toBe(0);
    const s11 = cloneSnap(s10, {
      serverTimeMs: 1700,
      local: {
        co2Spares: { g12: 0, oz7: 1, oz12: 1, oz20: 0 },
        co2SwappingMs: 900,
        noAir: true,
        co2Percent: 0,
      },
    });
    expect(tracker.step(s11, 'p_local').length).toBe(0);
    const s12 = cloneSnap(s11, {
      serverTimeMs: 2650,
      local: {
        co2Size: '20oz',
        co2SwappingMs: 0,
        noAir: false,
        co2Percent: 100,
      },
    });
    expect(tracker.step(s12, 'p_local').length).toBe(0);

    // 8. Direct-load floor CO2 pickup when empty (spares unchanged!) DOES emit CO2 toast!
    const s13 = cloneSnap(s12, {
      serverTimeMs: 2700,
      local: { co2Percent: 0, noAir: true },
    });
    expect(tracker.step(s13, 'p_local').length).toBe(0);
    const s14 = cloneSnap(s13, {
      serverTimeMs: 2750,
      local: { co2Size: '20oz', co2Percent: 100, noAir: false },
    });
    expect(tracker.step(s14, 'p_local')[0]).toMatchObject({
      category: 'pickup',
      kind: 'co2',
      label: '20oz CO₂',
      itemId: '20oz',
    });

    // 9. Paint grenade & Smoke grenade pickups
    const s15 = cloneSnap(s14, { serverTimeMs: 2800, local: { grenades: 2, smokeGrenades: 1 } });
    const ev15 = tracker.step(s15, 'p_local').map((e) => ({ kind: e.kind, count: e.count, detail: e.detail }));
    expect(ev15).toEqual([
      { kind: 'grenade', count: 2, detail: '+2 Grenades' },
      { kind: 'smoke', count: 1, detail: '+1 Smoke' },
    ]);

    // 10. ownedMarkers bitmask growth + explicit pickupKind === 'marker' announcement + 'rifled' barrel
    const s16 = cloneSnap(s15, { serverTimeMs: 2850, local: { ownedMarkers: ['pgp', 'autococker'] } });
    tracker.step(s16, 'p_local');
    const s17 = cloneSnap(s16, { serverTimeMs: 2900, local: { ownedMarkers: ['pgp', 'autococker', 'carbine'] } });
    expect(tracker.step(s17, 'p_local')[0]).toMatchObject({
      category: 'pickup',
      kind: 'marker',
      itemId: 'carbine',
    });
    const s18 = cloneSnap(s17, {
      serverTimeMs: 2950,
      local: { barrel: 'rifled' as unknown as PlayerSnapshot['barrel'] },
      announcements: [
        {
          id: 901,
          timeMs: 2950,
          text: 'Picked up Spyder SE',
          color: 'neutral',
          kind: 'pickup',
          pickupKind: 'marker',
          actorId: 'p_local',
        },
      ],
    });
    const ev18 = tracker.step(s18, 'p_local').map((e) => ({ kind: e.kind, label: e.label, itemId: e.itemId }));
    expect(ev18).toEqual([
      { kind: 'marker', label: 'Spyder SE', itemId: 'spyder' },
      { kind: 'barrel', label: 'Rifled Barrel', itemId: 'rifled' },
    ]);
  });

  it('supports the 6 legacy combat micro-medals with strict deduplication, 1-ball shot guard, and 4500ms multi-tag expiry', () => {
    const tracker = new PickupDiffTracker();
    const s0 = createBaseWorldSnapshot({ serverTimeMs: 10_000 });
    delete s0.medals; // Older servers have no award feed, so derive the six original callouts.
    tracker.step(s0, 'p_local');

    // 1. HEADSHOT + ONE-BALL on a 1-shot kill (self-splat ignored, duplicate splat.id ignored)
    const s1 = cloneSnap(s0, {
      serverTimeMs: 10_100,
      local: { kills: 1, ammo: 14 },
      shotEvents: [{ id: 101, shooterId: 'p_local', team: 1, marker: 'pgp', origin: [0, 0, 24], dir: [1, 0, 0] }],
      splats: [
        {
          id: 201,
          origin: [100, 0, 48],
          normal: [-1, 0, 0],
          color: 'red',
          team: 1,
          shooterId: 'p_local',
          hitPlayerId: 'p_enemy',
          hitZone: 'head',
        },
        {
          id: 202,
          origin: [0, 0, 48],
          normal: [1, 0, 0],
          color: 'red',
          team: 1,
          shooterId: 'p_local',
          hitPlayerId: 'p_local', // self-splat -> MUST NOT emit headshot!
          hitZone: 'head',
        },
      ],
    });
    const k1 = tracker.step(s1, 'p_local').map((e) => e.kind);
    expect(k1).toEqual(['headshot', 'one_ball']);

    // 2. Kill #2 within 4500ms after firing 2 shots -> DOUBLE TAG, NO ONE-BALL!
    // Also re-sends splat id 201 -> deduped, NO duplicate HEADSHOT!
    const s2 = cloneSnap(s1, {
      serverTimeMs: 12_000,
      local: { kills: 2, ammo: 12 },
      shotEvents: [
        { id: 102, shooterId: 'p_local', team: 1, marker: 'pgp', origin: [0, 0, 24], dir: [1, 0, 0] },
        { id: 103, shooterId: 'p_local', team: 1, marker: 'pgp', origin: [0, 0, 24], dir: [1, 0, 0] },
      ],
      splats: [
        {
          id: 201,
          origin: [100, 0, 48],
          normal: [-1, 0, 0],
          color: 'red',
          team: 1,
          shooterId: 'p_local',
          hitPlayerId: 'p_enemy',
          hitZone: 'head',
        },
      ],
    });
    const k2 = tracker.step(s2, 'p_local').map((e) => e.kind);
    expect(k2).toEqual(['double_tag']);

    // 3. Kill #3 within 4500ms of kill #2 (grenade cause -> NO ONE-BALL even with 0/1 shots) -> TRIPLE TAG!
    const s3 = cloneSnap(s2, {
      serverTimeMs: 14_500,
      local: { kills: 3 },
      kills: [
        {
          id: 301,
          killerName: 'Blitz33t',
          killerTeam: 1,
          victimName: 'Rival',
          victimTeam: 2,
          cause: 'grenade',
          timeMs: 14_500,
        },
      ],
    });
    const k3 = tracker.step(s3, 'p_local').map((e) => e.kind);
    expect(k3).toEqual(['triple_tag']);

    // 4. Window expiry (> 4500ms later) resets multiTagCount -> next single kill does NOT emit double_tag or triple_tag!
    const s4 = cloneSnap(s3, {
      serverTimeMs: 20_000, // 5500ms > 4500ms
      local: { kills: 4, ammo: 10 }, // 2 ammo drop -> no one-ball
    });
    expect(tracker.step(s4, 'p_local').length).toBe(0);

    // 4b. Single-snapshot multi-kill (deltaKills === 2 -> double_tag) after fresh window expiry
    const s4b = cloneSnap(s4, {
      serverTimeMs: 26_000, // > 4500ms later
      local: { kills: 6, ammo: 8 },
    });
    expect(tracker.step(s4b, 'p_local').map((e) => e.kind)).toEqual(['double_tag']);

    // 5. FLAG SAVE via tagging an enemy flag carrier (tracked across ticks, deduped even if returns also increments!)
    const s5 = cloneSnap(s4b, {
      serverTimeMs: 27_000,
      enemy: { alive: true, carryingFlagId: 'flag_red' },
    });
    expect(tracker.step(s5, 'p_local').length).toBe(0);

    const s6 = cloneSnap(s5, {
      serverTimeMs: 27_200,
      local: { kills: 7, returns: 1, ammo: 6 },
      enemy: { alive: false, carryingFlagId: null },
      announcements: [
        {
          id: 401,
          timeMs: 27_200,
          text: 'Blitz33t returned the Red flag!',
          color: 'red',
          kind: 'flag',
          flagAction: 'return',
          actorId: 'p_local',
        },
      ],
    });
    const k6 = tracker.step(s6, 'p_local').map((e) => e.kind);
    // Deduped strictly to ONE flag_save (+ triple_tag since kills jumped 6 -> 7 within 4500ms of s4b)
    expect(k6.filter((k) => k === 'flag_save').length).toBe(1);
    expect(k6).toContain('triple_tag');

    // 6. FLAG CAPTURE (captures++ AND flagAction === 'capture' -> deduped to strictly ONE flag_capture!)
    const s7 = cloneSnap(s6, {
      serverTimeMs: 22_000,
      local: { captures: 1 },
      announcements: [
        {
          id: 402,
          timeMs: 22_000,
          text: 'Blitz33t captured the Blue flag!',
          color: 'blue',
          kind: 'flag',
          flagAction: 'capture',
          actorId: 'p_local',
        },
      ],
    });
    const k7 = tracker.step(s7, 'p_local').map((e) => e.kind);
    expect(k7).toEqual(['flag_capture']);
  });

  it('re-seeds cleanly with 0 false events on map/room/round/intermission/respawn/spectator/reset transitions', () => {
    const tracker = new PickupDiffTracker();
    const collected: PickupDiffEvent[] = [];
    const collect = (e: Readonly<PickupDiffEvent>) => {
      collected.push({ ...e });
    };

    const s0 = createBaseWorldSnapshot({ serverTimeMs: 1000 });
    expect(tracker.diff(s0, 'p_local', collect)).toBe(0);

    // Map change with upgraded gear -> 0 events
    const sMap = cloneSnap(s0, {
      serverTimeMs: 2000,
      mapName: 'blitz',
      local: { marker: 'automag', barrel: 'steel', hopperMax: 300, grenades: 2 },
    });
    expect(tracker.diff(sMap, 'p_local', collect)).toBe(0);

    // Room change -> 0 events
    const sRoom = cloneSnap(sMap, {
      serverTimeMs: 3000,
      roomId: 'room-2',
      local: { kills: 5, captures: 2, smokeGrenades: 2 },
    });
    expect(tracker.diff(sRoom, 'p_local', collect)).toBe(0);

    // Round increment -> 0 events
    const sRound = cloneSnap(sRoom, {
      serverTimeMs: 4000,
      roundNumber: 2,
      local: { grenades: 3 },
    });
    expect(tracker.diff(sRound, 'p_local', collect)).toBe(0);

    // Leaving intermission -> 0 events
    const sInter = cloneSnap(sRound, { serverTimeMs: 5000, roundState: 'intermission' });
    tracker.diff(sInter, 'p_local', collect);
    const sPostInter = cloneSnap(sInter, {
      serverTimeMs: 6000,
      roundState: 'active',
      local: { barrel: 'rifled', grenades: 4 },
    });
    expect(tracker.diff(sPostInter, 'p_local', collect)).toBe(0);

    // Death -> Respawn with fresh gear -> 0 events
    const sDead = cloneSnap(sPostInter, { serverTimeMs: 7000, local: { alive: false } });
    tracker.diff(sDead, 'p_local', collect);
    const sRespawn = cloneSnap(sDead, {
      serverTimeMs: 8000,
      local: { alive: true, grenades: 5, co2Percent: 100 },
    });
    expect(tracker.diff(sRespawn, 'p_local', collect)).toBe(0);

    // Spectator toggle -> 0 events
    const sSpec = cloneSnap(sRespawn, { serverTimeMs: 9000, local: { isSpectator: true } });
    expect(tracker.diff(sSpec, 'p_local', collect)).toBe(0);
    const sUnspec = cloneSnap(sSpec, {
      serverTimeMs: 10_000,
      local: { isSpectator: false, grenades: 6 },
    });
    expect(tracker.diff(sUnspec, 'p_local', collect)).toBe(0);

    // Explicit reset() -> 0 events on next snapshot
    tracker.reset();
    const sAfterReset = cloneSnap(sUnspec, {
      serverTimeMs: 11_000,
      local: { kills: 99, captures: 10, grenades: 9 },
    });
    expect(tracker.diff(sAfterReset, 'p_local', collect)).toBe(0);
    expect(collected).toEqual([]);
  });
});

// ============================================================================
// 2. LANE 2 — VITE BUNDLE ROUTING (`resolveManualChunk`) & `dist/` INVARIANTS
// ============================================================================

describe('Wave 9 Lane 2: Vite Bundle Architecture & Code-Splitting Invariants', () => {
  it('routes Three.js singleton, workers, shared packages, lazy subsystems & stratified render DAG cleanly (POSIX & Windows)', () => {
    const cfgSrc = fs.readFileSync(VITE_CONFIG_PATH, 'utf8');
    expect(cfgSrc).not.toMatch(/C:\\Users\\|\/Users\/[A-Za-z]|\/home\/[A-Za-z]/);
    expect(cfgSrc).not.toMatch(/backdrop-filter|\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML\b/i);
    expect(cfgSrc).not.toMatch(/from\s+['"][^'"]*(?:apps\/server|apps\/client\/src\/audio)/);
    expect(cfgSrc).not.toMatch(/(?:import|export)\s+[^'"]*from\s+['"]three['"]/);

    // 1. Strict Three.js singleton invariant
    expect(resolveManualChunk('/repo/node_modules/three/build/three.webgpu.js')).toBe('vendor-three');
    expect(resolveManualChunk('D:\\repo\\node_modules\\three\\build\\three.tsl.js')).toBe('vendor-three');
    expect(resolveManualChunk('/repo/node_modules/three/examples/jsm/postprocessing/EffectComposer.js')).toBe(
      'vendor-three',
    );

    // 2. Standalone workers & Vite query imports preserved (`undefined`)
    expect(resolveManualChunk('/repo/apps/client/src/audio/acousticWorker.ts')).toBeUndefined();
    expect(resolveManualChunk('D:\\repo\\apps\\client\\src\\render\\textureWorker.ts')).toBeUndefined();
    expect(resolveManualChunk('/repo/apps/client/src/audio/acousticWorker.ts?worker')).toBeUndefined();
    expect(resolveManualChunk('/repo/apps/client/src/ui/matchHeatmapCard.ts?raw')).toBeUndefined();

    // 3. Shared monorepo packages + statically imported replay/killcam primitives -> `dp3-bsp` / `dp3-sim`
    expect(resolveManualChunk('/repo/packages/bsp/src/collision.ts')).toBe('dp3-bsp');
    expect(resolveManualChunk('/repo/packages/sim/src/world.ts')).toBe('dp3-sim');
    expect(resolveManualChunk('/repo/apps/client/src/replay/demoFormat.ts')).toBe('dp3-sim');
    expect(resolveManualChunk('/repo/apps/client/src/replay/demoRecorder.ts')).toBe('dp3-sim');
    expect(resolveManualChunk('/repo/apps/client/src/replay/killcamController.ts')).toBe('dp3-sim');

    // 4. Strictly lazy on-demand subsystems
    expect(resolveManualChunk('/repo/apps/client/src/replay/dm2Parser.ts')).toBe('replay');
    expect(resolveManualChunk('/repo/apps/client/src/replay/dm2Converter.ts')).toBe('replay');
    expect(resolveManualChunk('/repo/apps/client/src/replay/demoPlayer.ts')).toBe('replay');
    expect(resolveManualChunk('/repo/apps/client/src/replay/replayUi.ts')).toBe('replay');
    expect(resolveManualChunk('/repo/apps/client/src/replay/index.ts')).toBe('replay');
    expect(resolveManualChunk('/repo/apps/client/src/practice/practiceMode.ts')).toBe('practice');
    expect(resolveManualChunk('/repo/apps/client/src/practice/practiceHud.ts')).toBe('practice');
    expect(resolveManualChunk('/repo/apps/client/src/visuals/practiceVfx.ts')).toBe('practice');
    expect(resolveManualChunk('/repo/apps/client/src/render/armory/armoryBench.ts')).toBe('armoryBench');
    expect(resolveManualChunk('/repo/apps/client/src/ui/matchHeatmapCard.ts')).toBe('matchHeatmapCard');

    // 5. Independent acyclic client subsystems & stratified render DAG
    expect(resolveManualChunk('/repo/apps/client/src/audio/paintballAudio.ts')).toBe('dp3-audio');
    expect(resolveManualChunk('/repo/apps/client/src/ambient/mapSoundscape.ts')).toBe('dp3-audio');
    expect(resolveManualChunk('/repo/apps/client/src/console/consoleOverlay.ts')).toBe('dp3-console');
    expect(resolveManualChunk('/repo/apps/client/src/ui/lobbyMenu.ts')).toBe('dp3-ui');
    expect(resolveManualChunk('/repo/apps/client/src/render/engine.ts')).toBe('dp3-render-world');
    expect(resolveManualChunk('/repo/apps/client/src/visuals/wave2/worldAtmosphere.ts')).toBe('dp3-render-world');
    expect(resolveManualChunk('/repo/apps/client/src/render/characterRig.ts')).toBe('dp3-models');
    expect(resolveManualChunk('/repo/apps/client/src/render/armory/heroMarkers.ts')).toBe('dp3-models');
    expect(resolveManualChunk('/repo/apps/client/src/visuals/paintSplats.ts')).toBe('dp3-visuals');

    // 6. Entry modules remain in main entry chunk
    expect(resolveManualChunk('/repo/apps/client/src/main.ts')).toBeUndefined();
    expect(resolveManualChunk('/repo/apps/client/src/net/clientNet.ts')).toBeUndefined();
  });

  it('verifies built apps/client/dist/ has lean index.js, single vendor-three, 0 lazy modulepreloads, intact workers & fonts', () => {
    const indexHtmlPath = path.join(CLIENT_DIST_DIR, 'index.html');
    const assetsDir = path.join(CLIENT_DIST_DIR, 'assets');
    if (!fs.existsSync(indexHtmlPath) || !fs.existsSync(assetsDir)) {
      // Skip dist artifact assertions only if build has not been executed yet
      expect(true).toBe(true);
      return;
    }

    const html = fs.readFileSync(indexHtmlPath, 'utf8');
    const assetFiles = fs.readdirSync(assetsDir);

    // 1. Strict Three.js singleton: exactly 1 vendor-three-*.js chunk
    const threeChunks = assetFiles.filter((f) => /^vendor-three-.*\.js$/.test(f));
    expect(threeChunks.length).toBe(1);

    // 2. Lean initial index-*.js (slashed from 1,466 KB down to < 400 KB!)
    const indexChunks = assetFiles.filter((f) => /^index-.*\.js$/.test(f));
    expect(indexChunks.length).toBe(1);
    const indexBytes = fs.statSync(path.join(assetsDir, indexChunks[0])).size;
    // The shared entry routes to either the game or the lightweight player page.
    const gameChunks = assetFiles.filter(f => /^main-.*\.js$/.test(f));
    expect(gameChunks).toHaveLength(1);
    expect(indexBytes + fs.statSync(path.join(assetsDir, gameChunks[0])).size).toBeLessThan(400 * 1024);
    expect(assetFiles.filter(f => /^career-.*\.js$/.test(f))).toHaveLength(1);
    expect(html).not.toMatch(/rel="modulepreload"[^>]*(?:main-|dp3-|vendor-three-|career-)/);

    // A Discord visitor can listen without booting gameplay, rendering or networking.
    const preview = fs.readFileSync(path.join(CLIENT_DIST_DIR, 'medals', 'index.html'), 'utf8');
    expect(preview).toContain('id="medal-case"');
    expect(preview).toContain('https://play.er33t.com/medals/mega.jpg');
    expect(preview).toMatch(/src="\/assets\/medals-[^"]+\.js"/);
    expect(preview).toMatch(/href="\/assets\/field-medals-[^"]+\.js"/);
    expect(preview).not.toMatch(/(?:vendor-three-|dp3-sim-|dp3-ui-|dp3-render-|dp3-models-)/);
    expect(preview).not.toMatch(/<script(?![^>]*\bsrc=)/);
    expect(assetFiles.filter(f => /^arena-calls-.*\.mp3$/.test(f))).toHaveLength(1);
    expect(html).not.toContain('/medals/mega.jpg');

    // 3. All 4 optional lazy chunks emitted AND ZERO of them modulepreloaded in dist/index.html!
    for (const lazyName of ['replay', 'practice', 'armoryBench', 'matchHeatmapCard']) {
      const matches = assetFiles.filter((f) => new RegExp(`^${lazyName}-.*\\.js$`).test(f));
      expect(matches.length, `lazy chunk ${lazyName} emitted`).toBe(1);
      expect(html, `dist/index.html must NOT modulepreload ${lazyName}`).not.toMatch(
        new RegExp(`rel="modulepreload"[^>]*${lazyName}-`),
      );
    }

    // 4. Both standalone Web Workers preserved
    expect(assetFiles.some((f) => /^textureWorker-.*\.js$/.test(f))).toBe(true);
    expect(assetFiles.some((f) => /^acousticWorker-.*\.js$/.test(f))).toBe(true);

    // 5. Both self-hosted variable font packs preserved
    expect(assetFiles.some((f) => /^inter-.*\.woff2$/.test(f))).toBe(true);
    expect(assetFiles.some((f) => /^jetbrains-mono-.*\.woff2$/.test(f))).toBe(true);
  });
});
