import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three/webgpu';
import { describe, expect, it, vi } from 'vitest';
import type { BspCollider, Vec3 } from '@dp3/bsp';
import type {
  AnnouncementEvent,
  KillFeedEvent,
  MapVoteState,
  PlayerSnapshot,
  WorldSnapshot,
} from '@dp3/sim';
import type { StorageLike } from '../apps/client/src/console/cvarRegistry.js';
import {
  MAX_CALLSIGN_LENGTH,
  MAX_CLAN_TAG_LENGTH,
  PROFILE_KEY,
  SETTINGS_KEY,
  SettingsStore,
  extractGuestProfile,
  formatDisplayCallsign,
  loadSettings,
  parseTaggedCallsign,
  sanitizeClanTag,
  saveSettings,
} from '../apps/client/src/core/settingsStore.js';
import {
  ANNOUNCEMENT_DURATION_MS,
  HudTelemetryController,
  PERF_CHIP_INTERVAL_MS,
  computePerfMetricsInto,
  computeSpeedTier,
  formatBarrelDisplayName,
  formatMapDisplayName,
  formatModeBadgeLabel,
  type HudTelemetryDomRefs,
} from '../apps/client/src/core/hudTelemetryController.js';
import {
  ReplaySessionController,
  formatReplayMapChipText,
  resolveReplayChaseCameraQ2,
  resolveReplayPovPlayer,
  type ReplayModuleExports,
  type ReplaySessionHost,
} from '../apps/client/src/core/replaySessionController.js';
import { DemoRecorder } from '../apps/client/src/replay/demoRecorder.js';
import {
  PLAYTEST_HUD_UPDATE_INTERVAL_MS,
  PlaytestHudController,
  formatPlaytestTelemetryLine,
} from '../apps/client/src/ui/playtestHud.js';
import { Dp2HudWidgets } from '../apps/client/src/ui/dp2HudWidgets.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

// ============================================================================
// LIGHTWEIGHT MEMORY STORAGE & HEADLESS FAKE DOM (ZERO CHROME / ZERO JSDOM)
// ============================================================================

function createMemoryStorage(): StorageLike & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key: string) => (map.has(key) ? map.get(key)! : null),
    setItem: (key: string, value: string) => {
      map.set(key, String(value));
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
}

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
  toggle(token: string, force?: boolean): boolean {
    const next = force === undefined ? !this.set.has(token) : force;
    if (next) this.set.add(token);
    else this.set.delete(token);
    return next;
  }
}

class FakeElement {
  tagName: string;
  id = '';
  private _className = '';
  readonly classList = new FakeClassList();
  readonly style: Record<string, string> = {};
  readonly dataset: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly children: FakeElement[] = [];
  parentNode: FakeElement | null = null;
  type = '';
  private _textContent = '';
  private readonly listeners = new Map<string, ((ev: unknown) => void)[]>();

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
  }

  get className(): string {
    return this._className;
  }
  set className(val: string) {
    this._className = val;
    for (const tok of val.split(/\s+/)) {
      if (tok) this.classList.add(tok);
    }
  }

  get textContent(): string {
    if (this.children.length === 0) return this._textContent;
    return this._textContent + this.children.map((c) => c.textContent).join('');
  }
  set textContent(val: string) {
    this._textContent = val;
    this.children.length = 0;
  }

  appendChild(child: FakeElement): FakeElement {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  removeChild(child: FakeElement): FakeElement {
    const idx = this.children.indexOf(child);
    if (idx >= 0) this.children.splice(idx, 1);
    child.parentNode = null;
    return child;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
    if (name === 'id') this.id = value;
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  addEventListener(type: string, fn: (ev: unknown) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(fn);
    this.listeners.set(type, arr);
  }

  click(): void {
    const arr = this.listeners.get('click') ?? [];
    for (const fn of [...arr]) fn({ target: this });
  }

  querySelector(selector: string): FakeElement | null {
    const id = selector.startsWith('#') ? selector.slice(1) : null;
    for (const c of this.children) {
      if (id && c.id === id) return c;
      const found = c.querySelector(selector);
      if (found) return found;
    }
    return null;
  }
}

function createFakeDocument(): { doc: Document; body: FakeElement; head: FakeElement } {
  const head = new FakeElement('head');
  const body = new FakeElement('body');
  const doc = {
    head,
    body,
    createElement: (tag: string) => new FakeElement(tag),
    getElementById: (id: string) => body.querySelector(`#${id}`) ?? head.querySelector(`#${id}`),
  };
  return { doc: doc as unknown as Document, body, head };
}

function makePlayer(overrides: Partial<PlayerSnapshot> = {}): PlayerSnapshot {
  return {
    id: 'p1',
    name: 'Blitz33t',
    team: 1,
    alive: true,
    origin: [128, 256, 48],
    velocity: [220, 0, 0],
    yaw: 0,
    pitch: 0,
    ducked: false,
    onGround: true,
    crouchSliding: false,
    marker: 'autococker',
    barrel: 'chrome',
    ammo: 140,
    hopperMax: 200,
    co2Percent: 92,
    co2Size: '12oz',
    co2Spares: { g12: 0, oz7: 0, oz12: 2, oz20: 0 },
    noAir: false,
    grenades: 2,
    smokeGrenades: 1,
    kills: 5,
    deaths: 2,
    captures: 1,
    respawnMs: 0,
    isBot: false,
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<WorldSnapshot> = {}): WorldSnapshot {
  const me = makePlayer();
  return {
    tick: 120,
    serverTimeMs: 10000,
    roomId: 'room-1',
    mapName: 'pbcup',
    mode: 'ctf',
    roundNumber: 1,
    roundCountdownMs: 0,
    matchTimeRemainingMs: 320_000,
    scores: { 1: 3, 2: 2 },
    teamColors: { 1: 'red', 2: 'blue' },
    activeTeamCount: 2,
    players: [me, makePlayer({ id: 'b1', name: 'BotAlpha', team: 2, isBot: true })],
    flags: [],
    projectiles: [],
    splats: [],
    kills: [],
    announcements: [],
    rooms: [],
    ...overrides,
  };
}

// ============================================================================
// 1. PERSISTENT GUEST SETTINGS & OPTIONAL [TAG] CLAN-TAG PROFILE
// ============================================================================

describe('Wave 11 Phase 1: SettingsStore & Optional [TAG] Guest Profile Persistence', () => {
  it('sanitizes clan tags, parses [TAG]Callsign handles, and formats <=18-char display names cleanly', () => {
    expect(MAX_CLAN_TAG_LENGTH).toBe(6);
    expect(sanitizeClanTag('[eR33t]')).toBe('eR33t');
    expect(sanitizeClanTag('  [dOp!@#]  ')).toBe('dOp');
    expect(sanitizeClanTag('TooLongTag99')).toBe('TooLon');
    expect(sanitizeClanTag('\u0000[]   ')).toBe('');

    expect(parseTaggedCallsign('[eR33t]DirtyTaco')).toEqual({
      clanTag: 'eR33t',
      callsign: 'DirtyTaco',
    });
    expect(parseTaggedCallsign('[dOp] Blitz33t')).toEqual({
      clanTag: 'dOp',
      callsign: 'Blitz33t',
    });
    expect(parseTaggedCallsign('PlainPlayer')).toEqual({
      clanTag: '',
      callsign: 'PlainPlayer',
    });

    expect(formatDisplayCallsign('DirtyTaco', 'eR33t')).toBe('[eR33t]DirtyTaco');
    // Never duplicates an already-prefixed tag
    expect(formatDisplayCallsign('[eR33t]DirtyTaco', 'eR33t')).toBe('[eR33t]DirtyTaco');
    // Strictly obeys MAX_CALLSIGN_LENGTH = 18
    const longFormatted = formatDisplayCallsign('VeryLongCompetitiveName', 'eR33t');
    expect(longFormatted.length).toBeLessThanOrEqual(MAX_CALLSIGN_LENGTH);
    expect(longFormatted.startsWith('[eR33t]')).toBe(true);
    expect(formatDisplayCallsign('SoloGuest', '')).toBe('SoloGuest');
  });

  it('preserves instant zero-login guest onboarding, persists optional clanTag, and restores legacy saves', () => {
    const storage = createMemoryStorage();
    let seq = 0;
    const detRand = () => {
      seq += 1;
      return (seq * 0.23) % 1;
    };

    const store = new SettingsStore(storage, { random: detRand });
    const initial = store.get();
    expect(initial.callsign).toMatch(/^[A-Za-z]+-\d{3}$/);
    expect(initial.clanTag).toBe('');
    expect(store.getDisplayName()).toBe(initial.callsign);

    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);

    // Optional low-friction clan tag persists to both SETTINGS_KEY and PROFILE_KEY
    expect(store.setClanTag('[eR33t]')).toBe('eR33t');
    expect(store.getProfile().displayName).toBe(
      formatDisplayCallsign(initial.callsign, 'eR33t'),
    );
    expect(listener).toHaveBeenCalledTimes(1);
    expect(storage.map.has(SETTINGS_KEY)).toBe(true);
    expect(storage.map.has(PROFILE_KEY)).toBe(true);

    // Inline [TAG]Name entry extracts tag + base callsign cleanly
    const display = store.setCallsign('[dOp] Blitz33t', true);
    expect(display).toBe('[dOp]Blitz33t');
    expect(store.getProfile()).toEqual({
      callsign: 'Blitz33t',
      clanTag: 'dOp',
      displayName: '[dOp]Blitz33t',
    });

    // No-op patch does not notify subscribers redundantly
    const prevCalls = listener.mock.calls.length;
    store.patch({ clanTag: 'dOp', fov: initial.fov });
    expect(listener).toHaveBeenCalledTimes(prevCalls);

    // Reloading in a fresh session restores exact guest identity + settings
    const reloaded = new SettingsStore(storage);
    expect(reloaded.get().callsign).toBe('Blitz33t');
    expect(reloaded.get().clanTag).toBe('dOp');
    expect(reloaded.getDisplayName()).toBe('[dOp]Blitz33t');

    // Resetting settings preserves guest identity by default
    reloaded.patch({ fov: 112, gamma: 1.25 });
    reloaded.resetToDefaults(true);
    expect(reloaded.get().fov).toBe(98);
    expect(reloaded.get().gamma).toBe(1.0);
    expect(reloaded.get().callsign).toBe('Blitz33t');
    expect(reloaded.get().clanTag).toBe('dOp');

    unsubscribe();

    // Legacy Wave 9 save without clanTag loads cleanly and preserves saved "Blitz"
    const legacyStorage = createMemoryStorage();
    legacyStorage.setItem(
      SETTINGS_KEY,
      JSON.stringify({ callsign: 'Blitz', fov: 104, preset: 'esports' }),
    );
    const legacy = loadSettings(legacyStorage);
    expect(legacy.callsign).toBe('Blitz');
    expect(legacy.clanTag).toBe('');
    expect(extractGuestProfile(legacy).displayName).toBe('Blitz');
    expect(saveSettings(legacy, legacyStorage)).toBe(true);
  });
});

// ============================================================================
// 2. PLAYTEST HUD OPTIONAL JITTER & RECONCILE TELEMETRY
// ============================================================================

describe('Wave 11 Phase 1: PlaytestHud optional jitterMs & reconcileCorrections', () => {
  it('appends clean Title Case Jitter/Reconcile telemetry when present while preserving <=12 Hz throttle & 0 idle writes', () => {
    const baseLine = formatPlaytestTelemetryLine({
      mapName: 'PBCup',
      mode: 'CTF',
      x: 120.4,
      y: -64.2,
      z: 32.1,
      speed2d: 318.8,
      moveState: 'SLIDE',
      marker: 'autococker',
      hand: 0,
      gamma: 1.0,
      rttMs: 24,
    });
    expect(baseLine).toBe(
      'Playtest · PBCup (CTF) · pos(120, -64, 32) · 319 u/s · SLIDE · autococker · hand 0 · gamma 1.00 · 24ms',
    );
    expect(baseLine).not.toContain('Jitter');
    expect(baseLine).not.toContain('Reconcile');

    const richLine = formatPlaytestTelemetryLine({
      mapName: 'Castle1',
      mode: 'CTF',
      x: 0,
      y: 0,
      z: 16,
      speed2d: 260,
      moveState: 'GND',
      marker: 'automag',
      hand: 1,
      gamma: 1.15,
      rttMs: 18,
      jitterMs: 2.36,
      reconcileCorrections: 4,
    });
    expect(richLine).toContain('· Jitter 2.4ms');
    expect(richLine).toContain('· Reconcile 4');

    const { doc, body } = createFakeDocument();
    const prevDoc = globalThis.document;
    (globalThis as { document?: Document }).document = doc;
    try {
      const hud = new PlaytestHudController();
      expect(hud.mount(body as unknown as HTMLElement)).toBe(true);

      // Hidden -> 0 DOM writes
      hud.update(
        {
          mapName: 'PBCup',
          mode: 'CTF',
          x: 10,
          y: 20,
          z: 30,
          speed2d: 200,
          moveState: 'GND',
          marker: 'autococker',
          hand: 0,
          gamma: 1,
          rttMs: 15,
          jitterMs: 1.2,
          reconcileCorrections: 0,
        },
        1000,
      );
      expect(hud.getDomWriteCount()).toBe(0);

      hud.setEnabled(true);
      const writesAfterEnable = hud.getDomWriteCount();
      hud.update(
        {
          mapName: 'PBCup',
          mode: 'CTF',
          x: 10,
          y: 20,
          z: 30,
          speed2d: 200,
          moveState: 'GND',
          marker: 'autococker',
          hand: 0,
          gamma: 1,
          rttMs: 15,
          jitterMs: 1.2,
          reconcileCorrections: 1,
        },
        1000,
      );
      expect(hud.getDomWriteCount()).toBe(writesAfterEnable + 1);

      // Throttled (< 83ms) -> 0 DOM writes
      hud.update(
        {
          mapName: 'PBCup',
          mode: 'CTF',
          x: 99,
          y: 20,
          z: 30,
          speed2d: 280,
          moveState: 'AIR',
          marker: 'autococker',
          hand: 0,
          gamma: 1,
          rttMs: 19,
          jitterMs: 3.1,
          reconcileCorrections: 2,
        },
        1000 + PLAYTEST_HUD_UPDATE_INTERVAL_MS - 10,
      );
      expect(hud.getDomWriteCount()).toBe(writesAfterEnable + 1);

      // After >= 83ms -> updates cleanly
      hud.update(
        {
          mapName: 'PBCup',
          mode: 'CTF',
          x: 99,
          y: 20,
          z: 30,
          speed2d: 280,
          moveState: 'AIR',
          marker: 'autococker',
          hand: 0,
          gamma: 1,
          rttMs: 19,
          jitterMs: 3.1,
          reconcileCorrections: 2,
        },
        1000 + PLAYTEST_HUD_UPDATE_INTERVAL_MS + 5,
      );
      expect(hud.getDomWriteCount()).toBe(writesAfterEnable + 2);
      hud.dispose();
    } finally {
      (globalThis as { document?: Document }).document = prevDoc;
    }
  });
});

// ============================================================================
// 3. REPLAY SESSION CONTROLLER (LAZY BOOT, MAP-LOAD CLOCK HOLD, POV & AUDIO)
// ============================================================================

describe('Wave 11 Phase 1: ReplaySessionController (replaySessionController.ts)', () => {
  it('lazily loads replay chunk, holds clock paused across map warm, updates #map-chip, and drives 1P/3P/FreeCam + audio', async () => {
    expect(formatReplayMapChipText('castle1')).toBe('Castle1 · Replay');
    expect(formatReplayMapChipText('pbcup')).toBe('PBCup · Replay');

    const snap = makeSnapshot({
      mapName: 'castle1',
      players: [
        makePlayer({ id: 'p1', name: 'DirtyTaco', origin: [100, 200, 64], yaw: 0, pitch: 0 }),
        makePlayer({ id: 'p2', name: 'Blitz33t', origin: [300, 400, 64], team: 2 }),
      ],
    });

    expect(resolveReplayPovPlayer(snap, 'p2')?.id).toBe('p2');
    expect(resolveReplayPovPlayer(snap, 'missing')?.id).toBe('p1');

    // BSP wall clamp check for 3P shoulder chase cam
    const wallCollider = {
      traceRayInto: (_start: Vec3, _end: Vec3, _mask: number, out: ReturnType<typeof Object>) => {
        Object.assign(out, {
          hit: true,
          startsolid: false,
          fraction: 0.4,
          planeNormal: [1, 0, 0],
        });
        return out;
      },
    } as unknown as BspCollider;
    const camOut: Vec3 = [0, 0, 0];
    resolveReplayChaseCameraQ2([100, 200, 64], 86, 0, wallCollider, camOut);
    expect(camOut[0]).toBeGreaterThan(100 - 92); // Pulled forward clear of the wall!

    // Fake lazy replay module + controllable map load promise
    let resolveMapLoad!: () => void;
    const mapLoadDeferred = new Promise<void>((resolve) => {
      resolveMapLoad = resolve;
    });

    let loaded = false;
    let playing = false;
    let povMode: 'first_person' | 'third_person' | 'free' = 'third_person';
    let povPlayerId: string | null = 'p1';
    const updateDtHistory: number[] = [];
    const audioSteps: { playing: boolean; povMode: string }[] = [];
    const audioNotifySeek = vi.fn();
    const audioReset = vi.fn();
    const studioPlay = vi.fn(() => {
      playing = true;
    });
    const studioPause = vi.fn(() => {
      playing = false;
    });

    let bridgeCallbacks: {
      onReplayStart?: (h: { mapName: string; sourceFilename?: string; durationMs: number }) => void;
      onReplayStop?: () => void;
    } = {};

    const fakeReplayMod: ReplayModuleExports = {
      DemoAudioBridge: class FakeDemoAudioBridge {
        reset = audioReset;
        notifySeek = audioNotifySeek;
        step = (ctx: { playing: boolean; povMode: string }) => {
          audioSteps.push({ playing: ctx.playing, povMode: ctx.povMode });
          return 0;
        };
      } as unknown as ReplayModuleExports['DemoAudioBridge'],
      parseDemoDeepLink: ((search: string) =>
        search.includes('castle1')
          ? { filename: 'reel3_castle1.dm2', assetUrl: '/assets/pball/demos/reel3_castle1.dm2', timeSec: 42 }
          : null) as ReplayModuleExports['parseDemoDeepLink'],
      createDemoStudio: ((bridge: typeof bridgeCallbacks) => {
        bridgeCallbacks = bridge;
        return {
          player: {
            play: studioPlay,
            pause: studioPause,
            getState: () => ({
              currentTimeMs: 42000,
              playing,
              speed: 1,
              povPlayerId,
              povMode,
            }),
            getDemo: () => ({
              header: {
                mapName: 'castle1',
                sourceFilename: 'reel3_castle1.dm2',
                durationMs: 120000,
                markers: [],
              },
            }),
            setPovPlayer: (id: string) => {
              povPlayerId = id;
            },
          },
          ui: { syncFromPlayer: vi.fn() },
          loadDemoUrl: vi.fn(async () => {
            loaded = true;
            const header = { mapName: 'castle1', sourceFilename: 'reel3_castle1.dm2', durationMs: 120000 };
            bridgeCallbacks.onReplayStart?.(header);
            return header;
          }),
          loadDemoFile: vi.fn(),
          loadDeepLink: vi.fn(async () => {
            loaded = true;
            const header = { mapName: 'castle1', sourceFilename: 'reel3_castle1.dm2', durationMs: 120000 };
            bridgeCallbacks.onReplayStart?.(header);
            return header;
          }),
          loadDemo: vi.fn(),
          setCameraMode: vi.fn((m: string) => {
            povMode = m === 'first' || m === 'first_person' ? 'first_person' : m === 'free' ? 'free' : 'third_person';
            return povMode;
          }),
          cycleCameraMode: vi.fn(() => {
            povMode = povMode === 'third_person' ? 'first_person' : povMode === 'first_person' ? 'free' : 'third_person';
            return povMode;
          }),
          exitReplay: vi.fn(() => {
            loaded = false;
            playing = false;
            bridgeCallbacks.onReplayStop?.();
          }),
          update: vi.fn((dtSec: number) => {
            updateDtHistory.push(dtSec);
            return loaded ? snap : null;
          }),
          isReplaying: () => loaded,
          downloadDemo: vi.fn(() => true),
          getLoadedDemoBytes: () => null,
          dispose: vi.fn(),
        };
      }) as unknown as ReplayModuleExports['createDemoStudio'],
    };

    const loadReplayModule = vi.fn(async () => fakeReplayMod);
    const chipUpdates: [string, string][] = [];
    const syncWorldCalls: (string | null)[] = [];
    const unlockAudio = vi.fn();
    const cameraPos = new THREE.Vector3();
    const cameraUp = new THREE.Vector3(0, 1, 0);
    const lastCameraQ2: Vec3 = [0, 0, 0];

    const host: ReplaySessionHost = {
      demoRecorder: new DemoRecorder(),
      getCatalog: () => [{ name: 'castle1', title: 'Castle1', source: 'bsp' }] as ReplaySessionHost['getCatalog'] extends () => infer R ? R : never,
      getLoadedMapName: () => 'pbcup',
      getCurrentMap: () => null,
      getCurrentCollider: () => null,
      getFovDeg: () => 98,
      isJoinedLiveMatch: () => false,
      isPracticeActive: () => false,
      getCamera: () => ({ position: cameraPos, up: cameraUp, lookAt: vi.fn() }),
      setCameraFov: vi.fn(),
      getLastCameraQ2: () => lastCameraQ2,
      getPressedKeys: () => new Set<string>(),
      getMobileFlyInput: () => ({ forward: 0, right: 0, up: 0 }),
      getAudioSink: () => ({}),
      unlockAudio,
      setMapAmbience: vi.fn(),
      updateAudioListener: vi.fn(),
      exitSoloPractice: vi.fn(),
      cancelIdleReconnect: vi.fn(),
      hideReconnectBanner: vi.fn(),
      ensureMapLoaded: vi.fn(() => mapLoadDeferred),
      onReplayStartPrep: vi.fn(),
      onReplayStopCleanup: vi.fn(),
      updateReplayChips: (title, mapName) => chipUpdates.push([title, mapName]),
      setReplaysStatus: vi.fn(),
      restoreLobbyAfterLoadFailure: vi.fn(),
      clearDemoQueryFromUrl: vi.fn(),
      showToast: vi.fn(),
      syncMobileViewer: vi.fn(),
      setFirstPersonRigVisible: vi.fn(),
      setCrosshairVisible: vi.fn(),
      updateLobbyDirector: (_dt, _snap, outCam, outLook) => {
        outCam.set(4, 2, -6);
        outLook.set(5, 2, -6);
      },
      updateReplayHud: vi.fn(),
      syncReplayWorld: (_s, _dt, hidePovId) => syncWorldCalls.push(hidePovId),
      finishReplayFrame: vi.fn(),
    };

    const controller = new ReplaySessionController(host, { loadReplayModule });

    // Strictly lazy: zero replay module import during construction!
    expect(loadReplayModule).not.toHaveBeenCalled();
    expect(controller.isReplaying()).toBe(false);

    // Kick off deep-link launch; map load is still pending -> clock MUST hold at 0!
    const launchPromise = controller.launchDemoDeepLink('?demo=reel3_castle1.dm2&t=42', 'reel3_castle1.dm2');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(controller.isHoldingClockForMapLoad()).toBe(true);
    expect(controller.getMapChipLabel()).toBe('Castle1 · Replay');
    expect(chipUpdates.some(([, m]) => m === 'castle1')).toBe(true);

    // Render while map is warming -> studio.update MUST receive dt = 0 and DemoAudioBridge playing = false!
    expect(controller.renderFrame(0.016, 1000)).toBe(true);
    expect(updateDtHistory[updateDtHistory.length - 1]).toBe(0);
    expect(audioSteps[audioSteps.length - 1]).toEqual({ playing: false, povMode: 'third_person' });
    expect(studioPlay).not.toHaveBeenCalled();

    // Release map load -> notifySeek + play fire cleanly!
    resolveMapLoad();
    expect(await launchPromise).toBe(true);
    expect(controller.isHoldingClockForMapLoad()).toBe(false);
    expect(audioNotifySeek).toHaveBeenCalledTimes(1);
    expect(studioPlay).toHaveBeenCalledTimes(1);

    // Pointer / key interaction while replaying wakes Web Audio immediately
    expect(controller.handlePointerDown(0)).toBe(true);
    expect(controller.handleKeyDown()).toBe(true);
    expect(unlockAudio).toHaveBeenCalled();

    // Live replay frame in 1P hides POV rig and advances playback clock
    controller.setCameraMode('first_person');
    expect(controller.renderFrame(0.016, 1016)).toBe(true);
    expect(updateDtHistory[updateDtHistory.length - 1]).toBeCloseTo(0.016, 5);
    expect(syncWorldCalls[syncWorldCalls.length - 1]).toBe('p1');
    expect(audioSteps[audioSteps.length - 1]).toEqual({ playing: true, povMode: 'first_person' });

    // Free Cam fallback updates lastCameraQ2 from LobbyDirector cleanly
    controller.setCameraMode('free');
    expect(controller.renderFrame(0.016, 1032)).toBe(true);
    expect(lastCameraQ2[0]).toBeCloseTo(128, 1);

    // Exit replay cleans up cleanly
    controller.exitReplay();
    expect(controller.isReplaying()).toBe(false);
    expect(audioReset).toHaveBeenCalled();
    controller.dispose();
  });
});

// ============================================================================
// 4. HUD & TELEMETRY CONTROLLER (ZERO-GC DIRTY CHECKS, XSS SAFETY & PERF RING)
// ============================================================================

describe('Wave 11 Phase 1: HudTelemetryController (hudTelemetryController.ts)', () => {
  it('formats labels cleanly and computes p99/1% low with zero heap allocations', () => {
    expect(formatMapDisplayName('pbcup')).toBe('PBCup');
    expect(formatMapDisplayName('castle1')).toBe('Castle1');
    expect(formatMapDisplayName('builtin_speedball')).toBe('Speedball');
    expect(formatBarrelDisplayName('steel')).toBe('Steel');
    expect(formatBarrelDisplayName('none')).toBe('Stock');
    expect(formatModeBadgeLabel('ctf', 1)).toBe('CTF');
    expect(formatModeBadgeLabel('elim', 3)).toBe('Elim · R3');
    expect(computeSpeedTier(450, false, false)).toEqual({ tier: 2, label: 'Strafe+' });
    expect(computeSpeedTier(280, true, false)).toEqual({ tier: 3, label: 'Slide' });
    expect(computeSpeedTier(280, false, true)).toEqual({ tier: 4, label: 'Ramp' });

    const ring = new Float32Array(16);
    const scratch = new Float32Array(16);
    for (let i = 0; i < 16; i++) ring[i] = i === 15 ? 10.0 : 5.5;
    const out = { avgMs: 0, p99Ms: 0, fps: 0, onePctLow: 0 };
    computePerfMetricsInto(ring, scratch, 16, out);
    expect(out.p99Ms).toBe(10.0);
    expect(out.onePctLow).toBe(100);
    expect(out.fps).toBeGreaterThan(165);
  });

  it('dirty-guards HUD, killfeed (XSS-safe), announcements, toasts, vote cards, perf chips, and playtest telemetry', () => {
    const { doc, body } = createFakeDocument();
    const makeEl = (tag = 'div'): HTMLElement => new FakeElement(tag) as unknown as HTMLElement;
    const slotA = new FakeElement('button');
    slotA.setAttribute('data-marker', 'autococker');
    const slotB = new FakeElement('button');
    slotB.setAttribute('data-marker', 'automag');

    const dom: HudTelemetryDomRefs = {
      hudEl: makeEl(),
      perfChip: makeEl(),
      frametimeModeEl: makeEl(),
      mapChip: makeEl(),
      speedChip: makeEl(),
      speedValEl: makeEl(),
      speedTagEl: makeEl(),
      roomChip: makeEl(),
      modeBadge: makeEl(),
      flagBanner: makeEl(),
      announceBanner: makeEl(),
      killfeedEl: makeEl(),
      elimOverlay: makeEl(),
      elimTimer: makeEl(),
      spectateBtn: makeEl('button'),
      spectateBannerEl: makeEl(),
      spectateModePillEl: makeEl(),
      spectateTextEl: makeEl(),
      markerNameEl: makeEl(),
      barrelNameEl: makeEl(),
      ammoValEl: makeEl(),
      co2ValEl: makeEl(),
      grenadeValEl: makeEl(),
      smokeStatEl: makeEl(),
      smokeValEl: makeEl(),
      slotButtons: [slotA as unknown as HTMLElement, slotB as unknown as HTMLElement],
      grenadeCookHud: makeEl(),
      grenadeCookTimeEl: makeEl(),
      grenadeCookBarEl: makeEl(),
      callvoteBannerEl: makeEl(),
      callvoteTextEl: makeEl(),
      callvoteYesBtn: makeEl('button'),
      callvoteNoBtn: makeEl('button'),
      intermissionVoteOverlayEl: makeEl(),
      voteWinnerTitleEl: makeEl(),
      voteFinalScoreEl: makeEl(),
      voteCountdownEl: makeEl(),
      voteCandidatesEl: makeEl(),
      voteTallyMetaEl: makeEl(),
    };

    const onPickupCue = vi.fn();
    const onFlagCue = vi.fn();
    const onCastVote = vi.fn();
    const dp2Hud = new Dp2HudWidgets({ now: () => 5000 });
    const playtestHud = new PlaytestHudController();

    const prevDoc = globalThis.document;
    (globalThis as { document?: Document }).document = doc;
    try {
      playtestHud.mount(body as unknown as HTMLElement);
      playtestHud.setEnabled(true);

      const hud = new HudTelemetryController({
        dom,
        document: doc,
        dp2Hud,
        playtestHud,
        callbacks: {
          onPickupCue,
          onFlagCue,
          onCastIntermissionVote: onCastVote,
        },
        now: () => 1000,
      });

      const xssKill: KillFeedEvent = {
        id: 1,
        killerName: '<img src=x onerror=alert(1)>',
        killerTeam: 1,
        victimName: '<script>evil()</script>',
        victimTeam: 2,
        marker: 'autococker',
        cause: 'marker',
        timeMs: 1000,
      };
      const flagAnn: AnnouncementEvent = {
        id: 7,
        text: 'Red Captured the Blue Flag!',
        kind: 'flag',
        flagAction: 'capture',
        timeMs: 1000,
      };
      const snap = makeSnapshot({
        kills: [xssKill],
        announcements: [flagAnn],
      });
      const me = snap.players[0];

      // 1. First updateHud writes cleanly; identical second call causes 0 DOM writes!
      hud.updateHud({
        snap,
        me,
        localPlayerId: me.id,
        localGrenadeEstimate: 2,
        localSmokeEstimate: 1,
        smokeGrenadesEnabled: true,
        spectating: false,
        hasChaseTarget: false,
        rttMs: 22,
        nowPerfMs: 1000,
      });
      const writesAfterFirst = hud.getDomWriteCount();
      expect(dom.ammoValEl?.textContent).toBe('140/200');
      expect(dom.barrelNameEl?.textContent).toBe('Chrome');
      expect(dom.announceBanner?.textContent).toBe('Red Captured the Blue Flag!');
      expect(onFlagCue).toHaveBeenCalledWith('capture');
      expect(dom.killfeedEl?.textContent).toContain('<img src=x onerror=alert(1)>');
      expect((dom.killfeedEl as unknown as FakeElement).children.length).toBe(1);

      hud.updateHud({
        snap,
        me,
        localPlayerId: me.id,
        localGrenadeEstimate: 2,
        localSmokeEstimate: 1,
        smokeGrenadesEnabled: true,
        spectating: false,
        hasChaseTarget: false,
        rttMs: 22,
        nowPerfMs: 1016,
      });
      expect(hud.getDomWriteCount()).toBe(writesAfterFirst);

      // 2. Announcement & Toast auto-hide cleanly via tick(nowPerfMs) with 0 idle writes afterward
      hud.showToast('Saved Highlight', 1500, 1000);
      expect(hud.isToastVisible()).toBe(true);
      hud.tick(2600);
      expect(hud.isToastVisible()).toBe(false);
      hud.tick(1000 + ANNOUNCEMENT_DURATION_MS + 10);
      expect(dom.announceBanner?.classList.contains('hidden')).toBe(true);
      const writesAtIdle = hud.getDomWriteCount();
      hud.tick(5000);
      expect(hud.getDomWriteCount()).toBe(writesAtIdle);

      // 3. Speedometer dirty check
      hud.updateSpeedometer(360, false, false);
      expect(dom.speedValEl?.textContent).toBe('360');
      expect(dom.speedTagEl?.textContent).toBe('Strafe');
      const writesAfterSpeed = hud.getDomWriteCount();
      hud.updateSpeedometer(360.2, false, false);
      expect(hud.getDomWriteCount()).toBe(writesAfterSpeed);

      // 4. Grenade cook auto-release at maxCookMs
      const cookMid = hud.updateGrenadeCook(true, 1000, 1800, 1450, 1500, true);
      expect(cookMid).toEqual({ active: true, autoRelease: false });
      const cookMax = hud.updateGrenadeCook(true, 1000, 2500, 1450, 1500, true);
      expect(cookMax).toEqual({ active: false, autoRelease: true });

      // 5. Perf telemetry ring (4 Hz update) honors Replay `<MapDisplay> · Replay` mapChip!
      for (let i = 0; i < 10; i++) {
        hud.updatePerfTelemetry({
          nowPerfMs: 1000 + i * 30,
          frameMs: 5.5,
          showGraph: false,
          backendLabel: 'WebGPU',
          preset: 'esports',
          modeTag: 'Balanced (Esports)',
          drawCalls: 42,
          snapHz: 64,
          binaryActive: true,
          netKbps: 18,
          rttMs: 21,
          mapName: 'castle1',
          isReplaying: true,
          replayMapChipText: 'Castle1 · Replay',
          inLiveMatchHud: false,
        });
      }
      expect(dom.mapChip?.textContent).toBe('Castle1 · Replay');
      expect(dom.perfChip?.textContent).toContain('WebGPU');

      // Live mode perf update shows network + draw calls
      hud.updatePerfTelemetry({
        nowPerfMs: 1000 + 10 * 30 + PERF_CHIP_INTERVAL_MS + 10,
        frameMs: 5.5,
        showGraph: false,
        backendLabel: 'WebGPU',
        preset: 'esports',
        modeTag: 'Balanced (Esports)',
        drawCalls: 42,
        snapHz: 64,
        binaryActive: true,
        netKbps: 18,
        rttMs: 21,
        mapName: 'pbcup',
        isReplaying: false,
        inLiveMatchHud: true,
      });
      expect(dom.mapChip?.textContent).toBe('PBCup · 64Hz BIN · 18KB/s · 21ms · 42c');

      // 6. Playtest telemetry forwarding passes jitterMs & reconcileCorrections cleanly
      const prevPlaytestWrites = playtestHud.getDomWriteCount();
      hud.updatePlaytestTelemetry({
        mapName: 'pbcup',
        mode: 'CTF',
        x: 12,
        y: 34,
        z: 56,
        speed2d: 310,
        moveState: 'GND',
        marker: 'autococker',
        hand: 0,
        gamma: 1.0,
        rttMs: 20,
        jitterMs: 1.8,
        reconcileCorrections: 2,
        nowPerfMs: 6000,
      });
      expect(playtestHud.getDomWriteCount()).toBe(prevPlaytestWrites + 1);

      // 7. Intermission map vote cards built via createElement + click dispatch
      const vote: MapVoteState = {
        kind: 'intermission',
        reason: 'Red Team Wins',
        remainingMs: 12000,
        voterCount: 1,
        humanCount: 2,
        candidates: [
          { mapName: 'castle1', title: 'Castle1', mode: 'ctf', votes: 1 },
          { mapName: 'blitz', title: 'Blitz', mode: 'ctf', votes: 0 },
        ],
      };
      hud.updateVoteOverlay({
        nowPerfMs: 6000,
        lobbyOpen: false,
        joinedRoom: true,
        snap: makeSnapshot({ matchOver: true }),
        vote,
        remainingVoteMs: 12000,
        localVoteChoice: null,
        localCallvoteChoice: null,
        postMatchScoreline: 'Red 5 – 3 Blue',
      });
      const cards = (dom.voteCandidatesEl as unknown as FakeElement).children;
      expect(cards.length).toBe(2);
      cards[1].click();
      expect(onCastVote).toHaveBeenCalledWith('blitz');

      // Pickup for another player is suppressed silently
      const otherPickup: AnnouncementEvent = {
        id: 99,
        text: 'BotAlpha picked up Automag',
        kind: 'pickup',
        actorId: 'b1',
        pickupKind: 'marker',
        timeMs: 6100,
      };
      hud.processAnnouncements([otherPickup], 'p1', 6100);
      expect(onPickupCue).not.toHaveBeenCalled();

      hud.dispose();
      playtestHud.dispose();
    } finally {
      (globalThis as { document?: Document }).document = prevDoc;
    }
  });
});

// ============================================================================
// 5. STATIC HYGIENE, WEBGPU SAFETY & LAZY CHUNK GUARDRAILS
// ============================================================================

describe('Wave 11 Phase 1: Hygiene, XSS, Zero-Blur & Lazy Replay Chunk Guardrails', () => {
  const TARGET_FILES = [
    path.join(REPO_ROOT, 'apps', 'client', 'src', 'core', 'settingsStore.ts'),
    path.join(REPO_ROOT, 'apps', 'client', 'src', 'core', 'replaySessionController.ts'),
    path.join(REPO_ROOT, 'apps', 'client', 'src', 'core', 'hudTelemetryController.ts'),
    path.join(REPO_ROOT, 'apps', 'client', 'src', 'ui', 'playtestHud.ts'),
  ];

  it('enforces three/webgpu imports, zero HTML injection sinks, zero backdrop-filter, and strictly lazy replay import', () => {
    for (const filePath of TARGET_FILES) {
      const src = fs.readFileSync(filePath, 'utf8');
      expect(src).not.toMatch(/from\s+['"]three['"]/);
      expect(src).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
      expect(src).not.toMatch(/backdrop-filter\s*:/i);
      expect(src).not.toMatch(/text-transform\s*:\s*uppercase/i);
      expect(src).not.toMatch(/C:\\Users\\|\/Users\//i);
    }

    // Ensure ReplaySessionController NEVER statically imports runtime code from ../replay/index.js
    const replayCtrlSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'apps', 'client', 'src', 'core', 'replaySessionController.ts'),
      'utf8',
    );
    const staticReplayImports = replayCtrlSrc.match(/^import\s+(?!type\b)[^\n]*from\s+['"]\.\.\/replay\/index\.js['"]/gm);
    expect(staticReplayImports).toBeNull();
  });
});
