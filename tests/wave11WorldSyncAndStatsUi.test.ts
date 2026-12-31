import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  BspCollider,
  buildBuiltinSpeedballMap,
  type TeamColor,
  type TeamColorsMap,
} from '../packages/bsp/src/index.js';
import {
  MatchWorld,
  type WorldSnapshot,
} from '../packages/sim/src/index.js';
import {
  DEFAULT_WORLD_Q2_TO_METERS,
  DROP_FLOOR_Z_CACHE_CAP,
  FLAG_BASE_STATE_POOL_SIZE,
  FLAG_FLOOR_Z_CACHE_CAP,
  WorldEntitySyncController,
  buildWorldFlagMeshKey,
  resolveCarriedFlagColor,
  resolveDefaultFloorZQ2,
  type WorldContactShadowsSink,
  type WorldFlagBaseState,
  type WorldFlagMeshHandle,
} from '../apps/client/src/core/worldEntitySync.js';
import {
  MatchHeatmapCardController,
  buildClipboardRecapText,
  normalizePlayerMarkerStats,
  normalizeRecentMatchRecord,
  normalizeWeaponBreakdown,
  type CanvasContext2DLike,
  type CanvasLike,
  type ClientRecentMatchRecord,
} from '../apps/client/src/ui/matchHeatmapCard.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const WORLD_SYNC_PATH = path.join(REPO_ROOT, 'apps', 'client', 'src', 'core', 'worldEntitySync.ts');
const MATCH_CARD_PATH = path.join(REPO_ROOT, 'apps', 'client', 'src', 'ui', 'matchHeatmapCard.ts');

// ============================================================================
// MINIMAL FAKE DOM HARNESS FOR `MatchHeatmapCardController`
// ============================================================================

class FakeClassList {
  private readonly set = new Set<string>();
  add(...tokens: string[]): void {
    for (const t of tokens) if (t) this.set.add(t);
  }
  remove(...tokens: string[]): void {
    for (const t of tokens) this.set.delete(t);
  }
  contains(token: string): boolean {
    return this.set.has(token);
  }
  toString(): string {
    return Array.from(this.set).join(' ');
  }
}

function createMockCanvas(width = 256, height = 256): CanvasLike {
  const ctx: CanvasContext2DLike = {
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
  return {
    width,
    height,
    getContext: (id: '2d') => (id === '2d' ? ctx : null),
  };
}

class FakeElement {
  readonly tagName: string;
  id = '';
  type = '';
  title = '';
  value = '';
  disabled = false;
  width = 256;
  height = 256;
  readonly classList = new FakeClassList();
  readonly style: Record<string, string> & { setProperty: (k: string, v: string) => void };
  readonly dataset: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly children: FakeElement[] = [];
  parentNode: FakeElement | null = null;
  private _textContent = '';
  private readonly listeners = new Map<string, Set<(ev: unknown) => void>>();
  private readonly mockCanvas = createMockCanvas(256, 256);

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
    const s: Record<string, string> & { setProperty: (k: string, v: string) => void } = {
      setProperty(k: string, v: string) {
        s[k] = v;
      },
    };
    this.style = s;
  }

  get className(): string {
    return this.classList.toString();
  }
  set className(val: string) {
    for (const existing of this.classList.toString().split(/\s+/).filter(Boolean)) {
      this.classList.remove(existing);
    }
    for (const tok of String(val ?? '').split(/\s+/).filter(Boolean)) {
      this.classList.add(tok);
    }
  }

  get textContent(): string {
    return this.children.length === 0
      ? this._textContent
      : this._textContent + this.children.map((c) => c.textContent).join('');
  }
  set textContent(val: string) {
    this._textContent = String(val ?? '');
    this.children.length = 0;
  }

  appendChild(child: FakeElement): FakeElement {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  setAttribute(name: string, val: string): void {
    this.attributes.set(name, String(val));
    if (name === 'id') this.id = String(val);
    if (name === 'class') this.className = String(val);
  }

  addEventListener(type: string, fn: (ev: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: (ev: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  getContext(id: '2d') {
    return this.mockCanvas.getContext(id);
  }

  findAll(predicate: (el: FakeElement) => boolean, out: FakeElement[] = []): FakeElement[] {
    if (predicate(this)) out.push(this);
    for (const c of this.children) c.findAll(predicate, out);
    return out;
  }

  byClass(cls: string): FakeElement[] {
    return this.findAll((el) => el.classList.contains(cls));
  }
}

function installFakeDom() {
  const head = new FakeElement('head');
  const body = new FakeElement('body');
  const fakeDoc = {
    head,
    body,
    createElement: (tag: string) => new FakeElement(tag),
    getElementById: (id: string) =>
      head.findAll((e) => e.id === id)[0] ?? body.findAll((e) => e.id === id)[0] ?? null,
  };
  const prevDoc = (globalThis as Record<string, unknown>).document;
  (globalThis as Record<string, unknown>).document = fakeDoc;
  return {
    head,
    body,
    restore() {
      if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = prevDoc;
    },
  };
}

function makeSampleMatch(overrides?: Partial<ClientRecentMatchRecord>): ClientRecentMatchRecord {
  return {
    matchId: 'match_w11_pbcup',
    roomId: 'room-1',
    mapName: 'pbcup',
    mapTitle: 'Paintball Cup',
    mode: 'ctf',
    startedAtMs: 1_700_000_000_000,
    endedAtMs: 1_700_000_180_000,
    durationMs: 180_000,
    activeTeamCount: 2,
    scores: { 1: 5, 2: 2 },
    teamColors: { 1: 'purple', 2: 'blue' },
    winningTeam: 1,
    roundsPlayed: 7,
    finalized: true,
    mvp: {
      playerId: 'p1',
      name: 'Blitz33t',
      team: 1,
      mvpScore: 510,
      kills: 15,
      captures: 3,
      accuracyPct: 52.0,
      bestStreak: 7,
    },
    totals: {
      shotsFired: 250,
      directHits: 125,
      accuracyPct: 50.0,
      kills: 20,
      captures: 7,
      returns: 4,
      flagGrabs: 11,
      positionSamples: 1000,
    },
    players: [
      {
        id: 'p1',
        name: 'Blitz33t',
        team: 1,
        isBot: false,
        shotsFired: 140,
        directHits: 73,
        accuracyPct: 52.1,
        hitZones: { head: 18, torso: 40, arm: 10, leg: 5 },
        kills: 15,
        deaths: 3,
        captures: 3,
        returns: 2,
        assists: 2,
        bestStreak: 7,
        favoriteMarker: 'autococker',
        mvpScore: 510,
      },
    ],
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
    ...overrides,
  };
}

// ============================================================================
// 1. LANE 1 — `WorldEntitySyncController` (`apps/client/src/core/worldEntitySync.ts`)
// ============================================================================

describe('Wave 11 Lane 1: WorldEntitySyncController (pure headless zero-GC world sync)', () => {
  it('enforces pure @dp3/bsp + @dp3/sim import boundary & exports constants and pure helpers', () => {
    expect(DEFAULT_WORLD_Q2_TO_METERS).toBe(1 / 32);
    expect(FLAG_FLOOR_Z_CACHE_CAP).toBe(256);
    expect(DROP_FLOOR_Z_CACHE_CAP).toBe(128);
    expect(FLAG_BASE_STATE_POOL_SIZE).toBe(8);

    const src = fs.readFileSync(WORLD_SYNC_PATH, 'utf8');
    expect(src).not.toMatch(/from\s+['"]three/);
    expect(src).not.toMatch(/from\s+['"][^'"]*(?:render\/|visuals\/|audio\/|ambient\/|apps\/server)/);
    expect(src).not.toMatch(/\bdocument\.|\bwindow\./);
    expect(src).not.toMatch(/backdrop-filter|\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML\b/i);
    expect(src).not.toMatch(/C:\\Users\\|\/Users\/[A-Za-z]|\/home\/[A-Za-z]/);

    const teamColors: TeamColorsMap = { 1: 'purple', 2: 'blue' };
    expect(buildWorldFlagMeshKey({ id: 'flag_purple', team: 1 }, teamColors)).toEqual({
      key: 'flag_purple:1:purple',
      color: 'purple',
    });
    expect(buildWorldFlagMeshKey({ id: 'flag_center', team: 0 }, teamColors)).toEqual({
      key: 'flag_center:0:yellow',
      color: 'yellow',
    });

    const flags: WorldSnapshot['flags'] = [
      { id: 'flag_purple', team: 1, origin: [-200, 0, 24], state: 'home', carrierId: null },
      { id: 'flag_blue', team: 2, origin: [200, 0, 24], state: 'carried', carrierId: 'p1' },
    ];
    expect(resolveCarriedFlagColor({ id: 'p1', carryingFlagId: 'flag_blue' }, flags, teamColors)).toBe('blue');
    expect(resolveCarriedFlagColor({ id: 'p2', carryingFlagId: null }, flags, teamColors)).toBeNull();

    const map = buildBuiltinSpeedballMap();
    const collider = new BspCollider(map);
    expect(resolveDefaultFloorZQ2(null, 0, 0, 64, -64, 12)).toBe(12);
    const sp = map.spawns[0].origin;
    const floorZ = resolveDefaultFloorZQ2(collider, sp[0], sp[1], sp[2] + 32, sp[2] - 128, -999);
    expect(Number.isFinite(floorZ)).toBe(true);
    expect(floorZ).not.toBe(-999);
  });

  it('interpolates func_plat smoothly, pools dynamic collider boxes zero-GC, and skips broken breakables', () => {
    const map = buildBuiltinSpeedballMap();
    const collider = new BspCollider(map);
    const world = new MatchWorld('w11-plat', 'PlatTest', map, 'ctf');
    const snap = world.buildSnapshot([world.getSummary(8)], []);

    const uploadedPlats: number[] = [];
    const worldScene = {
      updatePlats: (plats: readonly { zOffset: number }[] | undefined) => {
        if (plats && plats.length > 0) uploadedPlats.push(plats[0].zOffset);
      },
    };

    const ctrl = new WorldEntitySyncController({
      createFlagMesh: () => ({ visible: true, position: { set() {} } }),
      addFlagMesh: () => {},
      removeFlagMesh: () => {},
    });
    ctrl.onMapLoaded(map, collider, worldScene);

    const platBase = {
      id: 'plat_1',
      modelIndex: 1,
      origin: [0, 0, 0] as [number, number, number],
      mins: [-64, -64, 0] as [number, number, number],
      maxs: [64, 64, 16] as [number, number, number],
      zOffset: 0,
      state: 'moving_up' as const,
    };

    ctrl.syncPlatTargets([platBase], 1000);
    ctrl.syncPlatTargets([{ ...platBase, zOffset: 100 }], 1100);
    ctrl.updateInterpolatedPlats(1150); // midpoint t = 0.5 -> zOffset ~ 50
    expect(uploadedPlats.length).toBe(1);
    expect(uploadedPlats[0]).toBeGreaterThan(20);
    expect(uploadedPlats[0]).toBeLessThanOrEqual(100);

    snap.doors = [
      {
        id: 'door_1',
        modelIndex: 2,
        originOffset: [32, 0, 0],
        mins: [-16, -64, 0],
        maxs: [16, 64, 96],
        state: 'opening',
      },
    ];
    snap.breakables = [
      {
        id: 'glass_intact',
        modelIndex: 3,
        mins: [0, 0, 0],
        maxs: [32, 32, 64],
        hp: 50,
        maxHp: 50,
        broken: false,
      },
      {
        id: 'glass_shattered',
        modelIndex: 4,
        mins: [64, 0, 0],
        maxs: [96, 32, 64],
        hp: 0,
        maxHp: 50,
        broken: true,
      },
    ];

    const boxes1 = ctrl.getDynamicColliderBoxes(snap, 1150);
    const boxes2 = ctrl.getDynamicColliderBoxes(snap, 1175);
    expect(boxes1).toBe(boxes2); // zero-GC reused array reference!
    expect(boxes1.map((b) => b.id)).toEqual(['plat_1', 'door_1', 'glass_intact']);
    expect(boxes1[0].velocityZ).toBeGreaterThan(0);
    expect(boxes1[1].mins[0]).toBe(16); // -16 + 32 offset

    ctrl.dispose();
  });

  it('keys flags by (id, team, color), caches floor Z, syncs live/replay frames, filters contact shadows & disposes cleanly', () => {
    const map = buildBuiltinSpeedballMap();
    const collider = new BspCollider(map);
    const world = new MatchWorld('w11-flags', 'FlagsTest', map, 'ctf');
    const p1 = world.addPlayer('p1', 'Carrier', false, 1);
    p1.alive = true;

    const createdColors: TeamColor[] = [];
    const removedMeshes: WorldFlagMeshHandle[] = [];
    const clothUpdates: number[] = [];
    let lastBaseStates: readonly WorldFlagBaseState[] = [];
    const floorResolver = vi.fn((_m, _x, _y, _sz, _ez, fb) => fb - 2);

    const pickupsSink = { setMap: vi.fn(), update: vi.fn() };
    const droppedGearSink = {
      setMap: vi.fn(),
      syncDrops: vi.fn(),
      syncEliminationMarkers: vi.fn(),
      clear: vi.fn(),
    };
    const worldEntitiesSink = {
      bindBspScene: vi.fn(),
      syncDoors: vi.fn(),
      syncBreakables: vi.fn(),
      processShatterEvents: vi.fn(() => 0),
    };
    const worldScene = { updatePlats: vi.fn() };

    const ctrl = new WorldEntitySyncController({
      createFlagMesh: (color) => {
        createdColors.push(color);
        return {
          visible: true,
          position: { set: vi.fn() },
          userData: {
            flagMaterial: {
              update: (dt) => clothUpdates.push(dt),
            },
          },
        };
      },
      addFlagMesh: vi.fn(),
      removeFlagMesh: (m) => removedMeshes.push(m),
      syncFlagBaseStates: (states) => {
        lastBaseStates = states;
      },
      resolveFloorZQ2: floorResolver,
      pickups: pickupsSink,
      droppedGear: droppedGearSink,
      worldEntities: worldEntitiesSink,
    });

    ctrl.onMapLoaded(map, collider, worldScene);
    expect(pickupsSink.setMap).toHaveBeenCalledTimes(1);
    expect(droppedGearSink.setMap).toHaveBeenCalledTimes(1);
    expect(worldEntitiesSink.bindBspScene).toHaveBeenCalledTimes(1);

    // Clear initial pickupFloorZCache precompute calls to measure steady-state flag floor caching
    floorResolver.mockClear();

    const snap = world.buildSnapshot([world.getSummary(8)], []);
    snap.teamColors = { 1: 'purple', 2: 'blue' };
    snap.flags = [
      { id: 'flag_purple', team: 1, origin: [-200, 0, 24], state: 'home', carrierId: null },
      { id: 'flag_blue', team: 2, origin: [200, 0, 24], state: 'carried', carrierId: 'p1' },
    ];
    snap.players[0].carryingFlagId = 'flag_blue';

    ctrl.syncLiveSnapshot(snap, snap.players[0]);
    expect(createdColors).toEqual(['purple', 'blue']);
    expect(ctrl.getFlagMeshCount()).toBe(2);
    expect(ctrl.getVisibleFlagMeshCount()).toBe(1); // carried flag hidden!
    expect(floorResolver).toHaveBeenCalledTimes(1); // only uncarried 'home' flag raycasted!

    // Flag base beacon marks Team 1's home flag as score target because p1 (team 1) carries enemy flag!
    expect(lastBaseStates.length).toBe(2);
    expect(lastBaseStates[0].isScoreTarget).toBe(true);
    expect(lastBaseStates[1].isScoreTarget).toBe(false);
    const baseStatesRef = lastBaseStates;

    // Repeat snapshot -> 0 new floor raycasts (cached!) & exact pooled flagBaseStates array reused!
    ctrl.syncLiveSnapshot(snap, snap.players[0]);
    expect(floorResolver).toHaveBeenCalledTimes(1);
    expect(lastBaseStates).toBe(baseStatesRef);

    // Live frame updates cloth ONLY on visible flag mesh
    ctrl.syncLiveFrame(snap, 0.016, 2000);
    expect(clothUpdates).toEqual([0.016]);

    // Replay frame swaps teamColors (.dm2 red/blue) -> creates new red key, hides stale purple key!
    const replaySnap: WorldSnapshot = {
      ...snap,
      teamColors: { 1: 'red', 2: 'blue' },
      flags: [
        { id: 'flag_purple', team: 1, origin: [-200, 0, 24], state: 'home', carrierId: null },
        { id: 'flag_blue', team: 2, origin: [200, 0, 24], state: 'home', carrierId: null },
      ],
    };
    ctrl.syncReplayFrame(replaySnap, 0.033, null);
    expect(createdColors).toEqual(['purple', 'blue', 'red']);
    expect(ctrl.getFlagMeshCount()).toBe(3);
    expect(ctrl.getVisibleFlagMeshCount()).toBe(2); // red + blue visible, stale purple hidden!

    // Contact shadows: uncarried flags + grounded/airborne drops + pickupMask filtering
    const shadowsPushed: Array<{ radius: number; alpha: number }> = [];
    const contactShadows: WorldContactShadowsSink = {
      pushShadowQ2: (_origin, _floorZ, radius, alpha) => {
        shadowsPushed.push({ radius, alpha });
        return true;
      },
    };
    replaySnap.droppedItems = [
      { id: 1, kind: 'gun', marker: 'automag', origin: [0, 0, 24], grounded: true },
      { id: 2, kind: 'co2', origin: [32, 0, 48], grounded: false },
    ];
    replaySnap.pickupMask = [0]; // mask bit 0..31 all unavailable -> 0 pickup shadows!
    ctrl.pushPropContactShadows(replaySnap, contactShadows);
    // 2 uncarried flags + 2 dropped items + 0 masked-out pickups = 4 shadows!
    expect(shadowsPushed.length).toBe(4);

    // hideFlagsAndDrops hides all flag meshes cleanly
    ctrl.hideFlagsAndDrops();
    expect(ctrl.getVisibleFlagMeshCount()).toBe(0);

    // dispose removes all 3 flag meshes cleanly
    ctrl.dispose();
    expect(removedMeshes.length).toBe(3);
    expect(ctrl.getFlagMeshCount()).toBe(0);
  });
});

// ============================================================================
// 2. LANE 2 — WEAPON BREAKDOWN, MAP SUMMARY & HOUSE STYLE (`matchHeatmapCard.ts`)
// ============================================================================

describe('Wave 11 Lane 2: MatchHeatmapCard Weapon Breakdown, Legacy Hiding & House Style', () => {
  it('keeps unmeasured shots separate from misses, including after another normalization', () => {
    const mixed = normalizeWeaponBreakdown([
      { marker: 'pgp', shots: 20, kills: 5 },
      { marker: 'pgp', shots: 10, directHits: 6, kills: 2 },
      { marker: 'spyder', shots: 3, directHits: 0 },
    ]);
    expect(mixed[0]).toMatchObject({ shotsFired: 30, measuredShots: 10, accuracyPct: 60 });
    expect(mixed[1]).toMatchObject({ measuredShots: 3, accuracyPct: 0 });
    expect(normalizeWeaponBreakdown(mixed)).toEqual(mixed);
  });

  it('normalizes array & record weaponBreakdown shapes, merges duplicates, preserves matchesUsed & sorts deterministically', () => {
    // 1. Array shape with duplicate markers, alias keys, missing label/accuracyPct, unknown & zero entries
    const fromArray = normalizeWeaponBreakdown([
      { marker: 'automag', shots: 40, hits: 20, kills: 4, matchesUsed: 3 },
      { markerId: 'autococker', label: 'Autococker', shotsFired: 60, directHits: 36, kills: 8, headshots: 3 },
      { weapon: 'automag', shotsFired: 10, directHits: 5, kills: 2, matchesUsed: 3 }, // merged into automag!
      { marker: 'pgp', shotsFired: 0, directHits: 0, kills: 0 }, // dropped (zero activity)
      { marker: 'bogus_gun', shotsFired: 50, directHits: 25, kills: 5 }, // dropped (unknown marker)
    ]);

    expect(fromArray.length).toBe(2);
    // Sorted by kills desc -> autococker (8) before automag (4+2=6)
    expect(fromArray[0]).toMatchObject({
      marker: 'autococker',
      label: 'Autococker',
      shotsFired: 60,
      directHits: 36,
      kills: 8,
      accuracyPct: 60,
      headshots: 3,
    });
    expect(fromArray[1]).toMatchObject({
      marker: 'automag',
      label: 'Automag',
      shotsFired: 50,
      directHits: 25,
      kills: 6,
      accuracyPct: 50,
      matchesUsed: 6,
    });

    // 2. Record<MarkerId, ...> shape (e.g. player markerStats)
    const fromRecord = normalizeWeaponBreakdown({
      carbine: { shots: 20, directHits: 10, kills: 3 },
      spyder: { shots: 50, directHits: 15, kills: 3 }, // tied kills (3) -> higher shotsFired (50) sorts first!
    });
    expect(fromRecord.map((w) => w.marker)).toEqual(['spyder', 'carbine']);
    expect(fromRecord[0].accuracyPct).toBe(30);
    expect(fromRecord[1].accuracyPct).toBe(50);

    // 3. Per-player markerStats normalization + aggregation fallback in normalizeRecentMatchRecord
    const pStats = normalizePlayerMarkerStats({
      autococker: { shots: 30, kills: 5, directHits: 15 },
      invalid_marker: { shots: 10, kills: 1 },
    });
    expect(pStats).toEqual({
      autococker: { shots: 30, kills: 5, directHits: 15, accuracyPct: 50 },
    });

    // Record WITHOUT top-level weaponBreakdown but WITH player markerStats -> aggregates cleanly!
    const aggregated = normalizeRecentMatchRecord({
      ...makeSampleMatch(),
      players: [
        {
          ...makeSampleMatch().players[0],
          markerStats: {
            autococker: { shots: 100, kills: 9, directHits: 55 },
            automag: { shots: 40, kills: 6, directHits: 18 },
          },
        },
      ],
    });
    expect(aggregated?.weaponBreakdown?.map((w) => w.marker)).toEqual(['autococker', 'automag']);
    expect(aggregated?.weaponBreakdown?.[0].kills).toBe(9);

    // Legacy match WITHOUT top-level weaponBreakdown or player markerStats -> strictly undefined!
    const legacy = normalizeRecentMatchRecord(makeSampleMatch());
    expect(legacy?.weaponBreakdown).toBeUndefined();
  });

  it('renders .mhc-weapons when present, hides cleanly on legacy matches, applies House Style & neutralizes XSS', async () => {
    const src = fs.readFileSync(MATCH_CARD_PATH, 'utf8');
    expect(src).not.toMatch(/backdrop-filter/i);
    expect(src).not.toMatch(/\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML\b|document\.write\b/);
    expect(src).not.toMatch(/from\s+['"]three['"]/);
    expect(src).not.toMatch(/from\s+['"][^'"]*(?:apps\/server|\/audio\/)/);
    expect(src).not.toMatch(/C:\\Users\\|\/Users\/[A-Za-z]|\/home\/[A-Za-z]/);

    const dom = installFakeDom();
    try {
      const host = new FakeElement('div');
      dom.body.appendChild(host);

      const card = new MatchHeatmapCardController(host as unknown as HTMLElement, {
        mode: 'permalink',
        injectStyles: false,
        baseOriginOrUrl: 'https://play.eR33t.com/',
        clipboardWrite: async () => {},
      });

      // 1. Legacy match -> .mhc-weapons strictly hidden (0 nodes)!
      card.renderMatch(makeSampleMatch());
      expect(host.byClass('mhc-weapons').length).toBe(0);
      expect(host.byClass('mhc-permalink-kicker')[0]?.textContent).toBe('DP3: Repainted · Match Report');
      expect(host.byClass('mhc-map-summary')[0]?.textContent).toContain('pbcup ·');

      const historical = makeSampleMatch({
        players: [{ ...makeSampleMatch().players[0], markerStats: { pgp: { shots: 20, kills: 5 } } }],
      });
      card.renderMatch(historical);
      expect(host.byClass('mhc-weapon-meta')[0]?.textContent).toContain('5 Kills · 20 Shots · Accuracy unavailable');
      expect(host.byClass('mhc-weapon-track')).toHaveLength(0);
      expect(buildClipboardRecapText(historical)).toContain('5 Kills · 20 Shots · Accuracy unavailable');

      // 2. Match with weaponBreakdown (including XSS label!) -> renders .mhc-weapons safely with 0 <img>/<script>!
      const xssLabel = '<img src=x onerror=alert(1)><script>alert(1)</script>';
      const matchWithWeapons = makeSampleMatch({
        weaponBreakdown: [
          {
            marker: 'autococker',
            label: xssLabel,
            shotsFired: 80,
            directHits: 44,
            kills: 11,
            accuracyPct: 55.0,
          },
          {
            marker: 'automag',
            label: 'Automag',
            shotsFired: 40,
            directHits: 16,
            kills: 4,
            accuracyPct: 40.0,
          },
        ],
      });
      card.renderMatch(matchWithWeapons);
      expect(host.byClass('mhc-weapons').length).toBe(1);
      const rows = host.byClass('mhc-weapon-row');
      expect(rows.length).toBe(2);
      expect(rows[0].dataset.marker).toBe('autococker');
      expect(host.findAll((el) => el.tagName === 'IMG' || el.tagName === 'SCRIPT')).toEqual([]);
      expect(host.byClass('mhc-weapon-name')[0]?.textContent).toBe(xssLabel);

      // 3. 1-click Copy Discord Recap & Copy Match Link feedback + House Style fallback text
      const recapRes = await card.copyCurrentRecap();
      expect(recapRes.ok).toBe(true);
      expect(host.byClass('mhc-copy-btn')[0]?.textContent).toBe('Recap Copied!');

      const linkRes = await card.copyCurrentMatchLink();
      expect(linkRes.ok).toBe(true);
      expect(host.byClass('mhc-copy-link-btn')[0]?.textContent).toBe('Link Copied!');

      const fallbackRecap = buildClipboardRecapText(matchWithWeapons);
      expect(fallbackRecap).toContain('DP3: Repainted');
      expect(fallbackRecap).toContain('**Weapon Breakdown**');
      expect(fallbackRecap).toContain('eR33t Gaming · play.eR33t.com');

      card.destroy();
    } finally {
      dom.restore();
    }
  });
});
