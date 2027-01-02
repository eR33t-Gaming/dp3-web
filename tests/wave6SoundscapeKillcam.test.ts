import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { buildBuiltinSpeedballMap } from '../packages/bsp/src/index.js';
import { MatchWorld, type WorldSnapshot } from '../packages/sim/src/index.js';
import { syncKillcamVisibility } from '../apps/client/src/visuals/remoteVisibility.js';
import { MapRepository, SAFE_WORLD_SOUND_ASSET_RE } from '../apps/server/src/mapRepo.js';
import {
  AMBIENT_DEFAULT_ONESHOT_MAX_MS,
  AMBIENT_DEFAULT_ONESHOT_MIN_MS,
  AMBIENT_DEFAULT_VOLUME,
  AMBIENT_LISTENER_THROTTLE_MS,
  MapSoundscapeController,
  extractTargetSpeakersFromEntities,
  normalizeWorldSoundNoise,
  q2AnglesToAudioOrientation,
  q2PointToAudioSpace,
  type AmbientTargetSpeaker,
  type AudioBufferLike,
  type AudioBufferSourceNodeLike,
  type AudioContextLike,
  type AudioParamLike,
  type FetchLike,
} from '../apps/client/src/ambient/mapSoundscape.js';
import {
  DEFAULT_BUFFER_MS,
  DEFAULT_KILLCAM_DURATION_MS,
  DEFAULT_PLAYBACK_SCALE,
  KillcamController,
  MAX_BUFFERED_FRAMES,
  lerpKillcamYaw,
} from '../apps/client/src/replay/killcamController.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const SOUNDSCAPE_PATH = path.join(REPO_ROOT, 'apps', 'client', 'src', 'ambient', 'mapSoundscape.ts');
const KILLCAM_PATH = path.join(REPO_ROOT, 'apps', 'client', 'src', 'replay', 'killcamController.ts');
const MAP_REPO_PATH = path.join(REPO_ROOT, 'apps', 'server', 'src', 'mapRepo.ts');

function findPortablePballDir(): string | null {
  const candidates = [
    process.env.DP3_PBALL_DIR,
    path.resolve(REPO_ROOT, '..', 'DP3', 'DP3-RTX-main', 'Q2RTX', 'pball'),
  ].filter((v): v is string => Boolean(v));
  return candidates.find((d) => fs.existsSync(path.join(d, 'sound', 'world'))) ?? null;
}

// ============================================================================
// MOCK WEB AUDIO CONTEXT & DETERMINISTIC TIMER HARNESS (ZERO BROWSER)
// ============================================================================

function makeParam(initial = 0): AudioParamLike {
  const p: AudioParamLike = {
    value: initial,
    setValueAtTime(v) {
      p.value = v;
    },
    linearRampToValueAtTime(v) {
      p.value = v;
    },
    exponentialRampToValueAtTime(v) {
      p.value = v;
    },
    setTargetAtTime(v) {
      p.value = v;
    },
    cancelScheduledValues() {},
  };
  return p;
}

function createMockAudioContext(opts?: { supportPanner?: boolean; supportStereo?: boolean; failDecode?: boolean }) {
  const supportPanner = opts?.supportPanner ?? true;
  const supportStereo = opts?.supportStereo ?? true;

  const sources: Array<AudioBufferSourceNodeLike & { started: boolean; stopped: boolean }> = [];
  const gains: Array<{ gain: AudioParamLike; disconnected: boolean }> = [];
  let decodeCalls = 0;
  let resumed = false;
  let closed = false;

  const listener = {
    positionX: makeParam(0),
    positionY: makeParam(0),
    positionZ: makeParam(0),
    forwardX: makeParam(0),
    forwardY: makeParam(0),
    forwardZ: makeParam(-1),
    upX: makeParam(0),
    upY: makeParam(1),
    upZ: makeParam(0),
  };

  const ctx: AudioContextLike = {
    currentTime: 1.0,
    state: 'running',
    sampleRate: 44100,
    destination: { connect() {}, disconnect() {} },
    listener,
    createGain() {
      const g = {
        gain: makeParam(1),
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
    ...(supportPanner
      ? {
          createPanner() {
            return {
              panningModel: 'HRTF',
              distanceModel: 'inverse',
              refDistance: 1,
              maxDistance: 100,
              rolloffFactor: 1,
              positionX: makeParam(0),
              positionY: makeParam(0),
              positionZ: makeParam(0),
              connect() {},
              disconnect() {},
            };
          },
        }
      : {}),
    ...(supportStereo
      ? {
          createStereoPanner() {
            return {
              pan: makeParam(0),
              connect() {},
              disconnect() {},
            };
          },
        }
      : {}),
    createBiquadFilter() {
      return {
        type: 'lowpass',
        frequency: makeParam(1000),
        Q: makeParam(1),
        connect() {},
        disconnect() {},
      };
    },
    async decodeAudioData() {
      decodeCalls++;
      if (opts?.failDecode) throw new Error('corrupt wav');
      return { duration: 2.0, length: 88200, numberOfChannels: 1, sampleRate: 44100 };
    },
    async resume() {
      resumed = true;
    },
    async close() {
      closed = true;
    },
  };

  return {
    ctx,
    listener,
    sources,
    gains,
    getDecodeCalls: () => decodeCalls,
    wasResumed: () => resumed,
    wasClosed: () => closed,
  };
}

function createFakeTimers() {
  let nextId = 1;
  const scheduled = new Map<number, { cb: () => void; ms: number }>();
  return {
    scheduled,
    setTimeoutImpl(cb: () => void, ms: number): number {
      const id = nextId++;
      scheduled.set(id, { cb, ms });
      return id;
    },
    clearTimeoutImpl(handle: unknown): void {
      scheduled.delete(handle as number);
    },
    fireAll(): void {
      const entries = [...scheduled.entries()];
      scheduled.clear();
      for (const [, item] of entries) item.cb();
    },
  };
}

// ============================================================================
// 1. STATIC SAFETY, AUDIO LOCK & MIT HYGIENE GUARDRAILS
// ============================================================================

describe('Wave 6 Phase 1: Static safety, audio-lock & MIT open-source hygiene', () => {
  it('enforces 0 imports from apps/client/src/audio, 0 bare three imports, and 0 hardcoded user paths', () => {
    for (const filePath of [SOUNDSCAPE_PATH, KILLCAM_PATH, MAP_REPO_PATH]) {
      const src = fs.readFileSync(filePath, 'utf8');
      const label = path.basename(filePath);
      expect(src, `hardcoded Windows user path in ${label}`).not.toMatch(/[A-Za-z]:\\Users\\/);
      expect(src, `hardcoded POSIX user path in ${label}`).not.toMatch(/\/Users\/[a-z0-9_-]+\//i);
      expect(src, `bare 'three' import in ${label}`).not.toMatch(/(?:import|export)\s+[^'"]*from\s+['"]three['"]/);
    }

    for (const filePath of [SOUNDSCAPE_PATH, KILLCAM_PATH]) {
      const src = fs.readFileSync(filePath, 'utf8');
      expect(src, `forbidden audio/ import in ${path.basename(filePath)}`).not.toMatch(/from\s+['"][^'"]*\/audio(?:\/|['"])/);
    }
  });
});

// ============================================================================
// 2. mapRepo.ts WORLD SOUND ALLOWLIST & DISCOVERY
// ============================================================================

describe('Wave 6 Phase 1: mapRepo.ts world-sound allowlist & discovery', () => {
  it('enforces SAFE_WORLD_SOUND_ASSET_RE and resolves/lists sound/world/*.wav safely while blocking traversal & non-wavs', () => {
    expect(SAFE_WORLD_SOUND_ASSET_RE.test('sound/world/cricket.wav')).toBe(true);
    expect(SAFE_WORLD_SOUND_ASSET_RE.test('sound/world/frog1.WAV')).toBe(true);
    expect(SAFE_WORLD_SOUND_ASSET_RE.test('sound/world/sub/cricket.wav')).toBe(false);
    expect(SAFE_WORLD_SOUND_ASSET_RE.test('sound/world/.hidden.wav')).toBe(false);
    expect(SAFE_WORLD_SOUND_ASSET_RE.test('sound/world/config.cfg')).toBe(false);
    expect(SAFE_WORLD_SOUND_ASSET_RE.test('sound/world/payload.exe')).toBe(false);
    expect(SAFE_WORLD_SOUND_ASSET_RE.test('sound/world/../cricket.wav')).toBe(false);
    expect(SAFE_WORLD_SOUND_ASSET_RE.test('sound/weapons/shot.wav')).toBe(false);

    // Offline temporary fixture directory
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dp3-w6-worldsnd-'));
    try {
      fs.mkdirSync(path.join(tmpRoot, 'maps'), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, 'sound', 'world', 'nested'), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, 'sound', 'weapons'), { recursive: true });

      fs.writeFileSync(path.join(tmpRoot, 'sound', 'world', 'cricket.wav'), 'RIFF');
      fs.writeFileSync(path.join(tmpRoot, 'sound', 'world', 'breeze.wav'), 'RIFF');
      fs.writeFileSync(path.join(tmpRoot, 'sound', 'world', 'frog2.wav'), 'RIFF');
      fs.writeFileSync(path.join(tmpRoot, 'sound', 'world', 'frog10.wav'), 'RIFF');
      fs.writeFileSync(path.join(tmpRoot, 'sound', 'world', 'bad.cfg'), 'nope');
      fs.writeFileSync(path.join(tmpRoot, 'sound', 'world', '.dot.wav'), 'nope');
      fs.writeFileSync(path.join(tmpRoot, 'sound', 'world', 'nested', 'deep.wav'), 'nope');
      fs.writeFileSync(path.join(tmpRoot, 'sound', 'weapons', 'shot.wav'), 'RIFF');

      const repo = new MapRepository(tmpRoot);

      // Normalization of bare, world/, and sound/world/ forms
      const p1 = repo.resolveWorldSoundPath('cricket.wav');
      const p2 = repo.resolveWorldSoundPath('world/cricket.wav');
      const p3 = repo.resolveWorldSoundPath('sound/world/cricket.wav');
      expect(p1).not.toBeNull();
      expect(p2).toBe(p1);
      expect(p3).toBe(p1);

      // Security rejections
      expect(repo.resolveWorldSoundPath('../weapons/shot.wav')).toBeNull();
      expect(repo.resolveWorldSoundPath('nested/deep.wav')).toBeNull();
      expect(repo.resolveWorldSoundPath('bad.cfg')).toBeNull();
      expect(repo.resolveWorldSoundPath('.dot.wav')).toBeNull();
      expect(repo.resolveWorldSoundPath('world\\cricket.wav')).toBeNull();
      expect(repo.resolveWorldSoundPath('cricket.wav\0.txt')).toBeNull();
      expect(repo.resolveSafeAssetPath('sound/world/bad.cfg')).toBeNull();
      expect(repo.resolveSafeAssetPath('sound/world/nested/deep.wav')).toBeNull();

      // Existing combat sound/ path remains intact!
      expect(repo.resolveSafeAssetPath('sound/weapons/shot.wav')).not.toBeNull();

      // listAvailableWorldSounds returns sorted *.wav only
      expect(repo.listAvailableWorldSounds()).toEqual([
        'breeze.wav',
        'cricket.wav',
        'frog2.wav',
        'frog10.wav',
      ]);

      // Unmounted fallback returns [] cleanly
      const unmounted = new MapRepository(path.join(tmpRoot, '__missing__'));
      // Guard against default DP3_PBALL_DIR candidate fallback only when pballDir === null
      if (unmounted.pballDir === null) {
        expect(unmounted.listAvailableWorldSounds()).toEqual([]);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('discovers real mounted pball/sound/world/*.wav when DP2 assets are present locally', () => {
    const pballDir = findPortablePballDir();
    if (!pballDir) return;

    const repo = new MapRepository(pballDir);
    const list = repo.listAvailableWorldSounds();
    expect(list.length).toBeGreaterThan(10);
    expect(list.every((f) => /\.wav$/i.test(f))).toBe(true);
    expect(repo.resolveWorldSoundPath(list[0])).not.toBeNull();
  });
});

// ============================================================================
// 3. MapSoundscapeController (3D SPEAKERS, DEDUPING, WEATHER, MUTE & DISPOSE)
// ============================================================================

describe('Wave 6 Phase 1: MapSoundscapeController (apps/client/src/ambient/mapSoundscape.ts)', () => {
  it('validates pure normalization, entity extraction, & Q2-to-WebAudio coordinate helpers', () => {
    expect(normalizeWorldSoundNoise('cricket.wav')).toBe('cricket.wav');
    expect(normalizeWorldSoundNoise('world/Breeze.WAV')).toBe('breeze.wav');
    expect(normalizeWorldSoundNoise('sound/world/frog1.wav')).toBe('frog1.wav');
    expect(normalizeWorldSoundNoise('../evil.wav')).toBeNull();
    expect(normalizeWorldSoundNoise('weapons/shot.wav')).toBeNull();
    expect(normalizeWorldSoundNoise('world/sub/a.wav')).toBeNull();
    expect(normalizeWorldSoundNoise('world/readme.cfg')).toBeNull();

    const extracted = extractTargetSpeakersFromEntities([
      { classname: 'worldspawn', properties: {} },
      {
        classname: 'target_speaker',
        origin: [64, -32, 32],
        properties: { noise: 'world/cricket.wav', spawnflags: '1', volume: '0.8', attenuation: '2' },
      },
      {
        classname: 'target_speaker',
        origin: [0, 0, 0],
        properties: { noise: '../bad.wav' },
      },
    ]);
    expect(extracted.length).toBe(1);
    expect(extracted[0].noise).toBe('cricket.wav');
    expect(extracted[0].looped).toBe(true);

    const pt: [number, number, number] = [0, 0, 0];
    q2PointToAudioSpace([64, 32, 96], pt);
    expect(pt).toEqual([2, 3, -1]);

    const fwd: [number, number, number] = [0, 0, 0];
    const up: [number, number, number] = [0, 0, 0];
    q2AnglesToAudioOrientation(0, 0, fwd, up);
    expect(fwd[0]).toBeCloseTo(1, 5);
    expect(up[1]).toBeCloseTo(1, 5);
  });

  it('dedupes 19 midnight2 speakers, loops vs schedules one-shots, throttles listener @20Hz, handles weather/mute/404/dispose', async () => {
    expect(AMBIENT_DEFAULT_VOLUME).toBeCloseTo(0.35, 4);
    expect(AMBIENT_LISTENER_THROTTLE_MS).toBe(50);

    const mockAudio = createMockAudioContext({ supportPanner: true });
    const timers = createFakeTimers();
    let clockMs = 1_000;
    const fetchedUrls: string[] = [];

    const mockFetch: FetchLike = async (url) => {
      fetchedUrls.push(url);
      if (url.includes('missing_404.wav')) {
        return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
      }
      return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(64) };
    };

    const ctrl = new MapSoundscapeController({
      audioContext: mockAudio.ctx,
      fetchImpl: mockFetch,
      rng: () => 0.5, // midpoint of 6000..16000 => 11000ms
      nowMs: () => clockMs,
      setTimeoutImpl: timers.setTimeoutImpl,
      clearTimeoutImpl: timers.clearTimeoutImpl,
    });

    // Simulate midnight2's 19 speakers referencing 10 unique WAVs (10 looped + 9 one-shot)
    const speakers: AmbientTargetSpeaker[] = [];
    const loopedWavs = ['breeze.wav', 'cricket.wav', 'fire.wav'];
    const oneShotWavs = ['frog1.wav', 'frog2.wav', 'frog3.wav', 'frog4.wav', 'coyote.wav', 'wolfcry.wav', 'birdprey.wav'];
    for (let i = 0; i < 10; i++) {
      speakers.push({
        origin: [i * 128, -i * 64, 32],
        noise: `world/${loopedWavs[i % loopedWavs.length]}`,
        spawnflags: 1,
        attenuation: i === 0 ? 0 : 1,
      });
    }
    for (let i = 0; i < 9; i++) {
      speakers.push({
        origin: [-i * 96, i * 96, 16],
        noise: `world/${oneShotWavs[i % oneShotWavs.length]}`,
        spawnflags: 2,
        attenuation: 2,
      });
    }

    await ctrl.loadMap('midnight2', speakers, ['night', 'woods']);

    // 19 speakers with 10 unique WAVs MUST only fetch & decode 10 times!
    expect(fetchedUrls.length).toBe(10);
    expect(mockAudio.getDecodeCalls()).toBe(10);

    // 10 looped sources actively running; 9 one-shot timers scheduled in [6000, 16000]ms
    const loopedStarted = mockAudio.sources.filter((s) => s.started && s.loop);
    expect(loopedStarted.length).toBe(10);
    expect(timers.scheduled.size).toBe(9);
    for (const entry of timers.scheduled.values()) {
      expect(entry.ms).toBeGreaterThanOrEqual(AMBIENT_DEFAULT_ONESHOT_MIN_MS);
      expect(entry.ms).toBeLessThanOrEqual(AMBIENT_DEFAULT_ONESHOT_MAX_MS);
    }

    // Firing one-shot timers triggers non-looping playback
    const beforeShots = mockAudio.sources.length;
    timers.fireAll();
    expect(mockAudio.sources.length).toBeGreaterThan(beforeShots);

    // 20 Hz (50ms) listener throttling & Q2 -> WebAudio listener coords
    expect(ctrl.updateListener([64, 32, 96], 0, 0, clockMs)).toBe(true);
    expect(mockAudio.listener.positionX.value).toBeCloseTo(2, 4);
    expect(mockAudio.listener.positionY.value).toBeCloseTo(3, 4);
    expect(mockAudio.listener.positionZ.value).toBeCloseTo(-1, 4);
    expect(ctrl.updateListener([128, 32, 96], 0.5, 0, clockMs + 20)).toBe(false);
    expect(ctrl.updateListener([128, 32, 96], 0.5, 0, clockMs + 50)).toBe(true);
    expect(mockAudio.listener.positionX.value).toBeCloseTo(4, 4);

    // Weather beds: rain (WAV) -> snow (WAV) -> off
    await ctrl.setWeather('rain');
    expect(ctrl.getState().weather).toBe('rain');
    expect(ctrl.getState().weatherSource).toBe('wav');

    await ctrl.setWeather('snow');
    expect(ctrl.getState().weather).toBe('snow');
    expect(ctrl.getState().weatherSource).toBe('wav');

    await ctrl.setWeather('off');
    expect(ctrl.getState().weather).toBe('off');
    expect(ctrl.getState().weatherSource).toBe('none');

    // Volume 0 mutes instantly & clears pending one-shot timers; restoring > 0 resumes
    ctrl.setVolume(0);
    expect(ctrl.getVolume()).toBe(0);
    expect(ctrl.getState().muted).toBe(true);
    expect(ctrl.getState().scheduledOneShotCount).toBe(0);

    ctrl.setVolume(0.5);
    expect(ctrl.getVolume()).toBe(0.5);
    expect(ctrl.getState().muted).toBe(false);
    expect(ctrl.getState().scheduledOneShotCount).toBe(9);

    // Missing WAV returns 404 silently (0 throws!)
    await ctrl.loadMap('broken', [{ origin: [0, 0, 0], noise: 'world/missing_404.wav', spawnflags: 1 }]);
    expect(ctrl.getState().mapName).toBe('broken');

    // Clean dispose stops all active nodes & clears timers
    ctrl.dispose();
    expect(timers.scheduled.size).toBe(0);
  });

  it('falls back cleanly to procedural rain/snow weather beds and StereoPannerNode when WAVs or PannerNode are unavailable', async () => {
    const mockAudio = createMockAudioContext({ supportPanner: false, supportStereo: true });
    const fetch404: FetchLike = async () => ({ ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) });

    const ctrl = new MapSoundscapeController({
      audioContext: mockAudio.ctx,
      fetchImpl: fetch404,
      rng: () => 0.25,
    });

    await ctrl.setWeather('rain');
    expect(ctrl.getState().weather).toBe('rain');
    expect(ctrl.getState().weatherSource).toBe('procedural');

    await ctrl.setWeather('snow');
    expect(ctrl.getState().weather).toBe('snow');
    expect(ctrl.getState().weatherSource).toBe('procedural');

    await ctrl.setWeather('off');
    expect(ctrl.getState().weatherSource).toBe('none');
    ctrl.dispose();
  });
});

// ============================================================================
// 4. KillcamController (3.5s RING, 3.0s @ 0.85x INTERP, SKIP, RESPAWN, GUARDS)
// ============================================================================

describe('Wave 6 Phase 1: KillcamController (apps/client/src/replay/killcamController.ts)', () => {
  function makeSnapStream(count: number, dtMs = 16): WorldSnapshot[] {
    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('kc-room', 'KillcamArena', map, 'ctf');
    const killer = world.addPlayer('killer1', 'SnipeKing', false, 1);
    const victim = world.addPlayer('victim1', 'Blitz', false, 2);

    const out: WorldSnapshot[] = [];
    for (let i = 0; i < count; i++) {
      // Smooth motion + ±PI yaw wrap on killer to verify shortest-arc interpolation
      killer.pmove.origin = [-200 + i * 2.0, 40, 24];
      killer.yaw = i < count / 2 ? Math.PI - 0.1 : -Math.PI + 0.1;
      killer.pitch = 0.05;
      victim.pmove.origin = [160, 40, 24];

      const snap = world.buildSnapshot([world.getSummary(8)], []);
      snap.tick = i + 1;
      snap.serverTimeMs = 10_000 + i * dtMs;
      out.push(snap);
    }
    return out;
  }

  it('uses the recorded roster, hiding substitutes and removing rigs absent from a frame', () => {
    const kc = new KillcamController({ playbackScale: 1 });
    const frames = makeSnapStream(11, 100);
    for (const [index, snap] of frames.entries()) {
      snap.players.push({ ...snap.players[0], id: index < 6 ? 'former' : 'substitute' });
      kc.recordFrame(snap, snap.serverTimeMs);
    }
    expect(kc.triggerKillcam({
      killerId: 'killer1', victimId: 'victim1', killerName: 'SnipeKing', killerTeam: 1, marker: 'carbine',
    })).toBe(true);
    const models = new Map(['killer1', 'former', 'substitute', 'liveOnly'].map(id =>
      [id, { rig: { root: { visible: true } } }] as const));
    function render(dtMs: number) {
      const frame = kc.step(dtMs);
      syncKillcamVisibility(models, frame.snapshot!.players, frame.focusPlayerId);
      return [...models].filter(([, m]) => m.rig.root.visible).map(([id]) => id);
    }
    expect(render(540)).toEqual(['former']);
    expect(render(20)).toEqual(['substitute']);
    syncKillcamVisibility(models, [], null);
    expect([...models.values()].some(m => m.rig.root.visible)).toBe(false);
  });

  it('keeps recorded gear independent of reused network snapshots and later pickups', () => {
    const kc = new KillcamController();
    const drops: NonNullable<WorldSnapshot['droppedItems']> = [{
      id: 7, kind: 'marker', subtype: 'carbine', origin: [5, 6, 7],
      velocity: [1, 2, 3], yaw: 0, grounded: false, ttlMs: 4000,
    }];
    for (const snap of makeSnapStream(280)) {
      snap.droppedItems = drops;
      kc.recordFrame(snap, snap.serverTimeMs);
    }
    drops[0].origin[0] = 900;
    drops[0].velocity[2] = 0;
    drops[0].ttlMs = 0;
    drops.length = 0;
    expect(kc.triggerKillcam({
      killerId: 'killer1', victimId: 'victim1', killerName: 'SnipeKing', killerTeam: 1, marker: 'carbine',
    })).toBe(true);
    expect(kc.step(16).snapshot?.droppedItems).toMatchObject([{
      id: 7, origin: [5, 6, 7], velocity: [1, 2, 3], ttlMs: 4000,
    }]);
  });

  it('caps rolling 3.5s ring <=256 frames, plays 3.0s @ 0.85x with killer POV & shortest-arc yaw interp, and handles skip/respawn/guards', () => {
    expect(DEFAULT_BUFFER_MS).toBe(3500);
    expect(MAX_BUFFERED_FRAMES).toBe(256);
    expect(DEFAULT_KILLCAM_DURATION_MS).toBe(3000);
    expect(DEFAULT_PLAYBACK_SCALE).toBeCloseTo(0.85, 4);

    // Verify shortest-arc yaw lerp across ±PI seam
    const midYaw = lerpKillcamYaw(Math.PI - 0.1, -Math.PI + 0.1, 0.5);
    expect(Math.abs(Math.abs(midYaw) - Math.PI)).toBeLessThan(0.05);

    const kc = new KillcamController();
    expect(kc.isEnabled()).toBe(true);

    // Feed 320 frames (~5.12s at ~62.5Hz) -> rolling 3.5s ring MUST stay <= 256 frames!
    const snaps = makeSnapStream(320, 16);
    for (const s of snaps) {
      expect(kc.recordFrame(s, s.serverTimeMs)).toBe(true);
    }
    expect(kc.getBufferedCount()).toBeLessThanOrEqual(MAX_BUFFERED_FRAMES);
    expect(kc.getBufferedCount()).toBeGreaterThan(150);

    // Guard rejections: self-elim, empty killer, spectator, practice, replay
    expect(kc.triggerKillcam({ killerId: 'victim1', victimId: 'victim1', killerName: 'Blitz', killerTeam: 2, marker: 'autococker' })).toBe(false);
    expect(kc.triggerKillcam({ killerId: '', victimId: 'victim1', killerName: '', killerTeam: 1, marker: 'autococker' })).toBe(false);
    expect(kc.triggerKillcam({ killerId: 'killer1', victimId: 'victim1', killerName: 'SnipeKing', killerTeam: 1, marker: 'autococker', isSpectator: true })).toBe(false);
    expect(kc.triggerKillcam({ killerId: 'killer1', victimId: 'victim1', killerName: 'SnipeKing', killerTeam: 1, marker: 'autococker', isPractice: true })).toBe(false);
    expect(kc.triggerKillcam({ killerId: 'killer1', victimId: 'victim1', killerName: 'SnipeKing', killerTeam: 1, marker: 'autococker', isReplay: true })).toBe(false);
    expect(kc.isActive()).toBe(false);

    // Valid killcam trigger -> 3.0s @ 0.85x with killer POV focus & hitZone metadata
    const ok = kc.triggerKillcam({
      killerId: 'killer1',
      victimId: 'victim1',
      killerName: 'SnipeKing',
      killerTeam: 1,
      marker: 'autococker',
      hitZone: 'head',
    });
    expect(ok).toBe(true);
    expect(kc.isActive()).toBe(true);

    const s0 = kc.step(0);
    expect(s0.active).toBe(true);
    expect(s0.focusPlayerId).toBe('killer1');
    expect(s0.killerName).toBe('SnipeKing');
    expect(s0.hitZone).toBe('head');
    expect(s0.durationMs).toBe(3000);
    expect(s0.snapshot).not.toBeNull();

    // Advance 1000ms wall time -> ~850ms sim progress at 0.85x clarity!
    const s1 = kc.step(1000);
    expect(s1.active).toBe(true);
    expect(s1.remainingMs).toBeCloseTo(2000, 0);
    expect(s1.progress01).toBeCloseTo(1 / 3, 2);
    const k0 = s0.snapshot!.players.find((p) => p.id === 'killer1')!;
    const k1 = s1.snapshot!.players.find((p) => p.id === 'killer1')!;
    expect(k1.origin[0]).toBeGreaterThan(k0.origin[0]);

    // Advance past 3000ms total -> auto-exits cleanly
    const sEnd = kc.step(2100);
    expect(sEnd.active).toBe(false);
    expect(sEnd.remainingMs).toBe(0);
    expect(kc.isActive()).toBe(false);

    // skip() immediately cancels active killcam
    expect(kc.triggerKillcam({ killerId: 'killer1', victimId: 'victim1', killerName: 'SnipeKing', killerTeam: 1, marker: 'automag' })).toBe(true);
    expect(kc.isActive()).toBe(true);
    kc.skip();
    expect(kc.isActive()).toBe(false);

    // notifyRespawn() auto-cancels active killcam & clears stale pre-death buffer
    expect(kc.triggerKillcam({ killerId: 'killer1', victimId: 'victim1', killerName: 'SnipeKing', killerTeam: 1, marker: 'automag' })).toBe(true);
    kc.notifyRespawn();
    expect(kc.isActive()).toBe(false);
    expect(kc.getBufferedCount()).toBe(0);

    // Record fresh post-respawn footage (>= 400ms), then disabling cl_killcam cancels active killcam and makes trigger/record clean no-ops
    for (let i = 0; i < 40; i++) kc.recordFrame(snaps[i], 20_000 + i * 16);
    expect(kc.triggerKillcam({ killerId: 'killer1', victimId: 'victim1', killerName: 'SnipeKing', killerTeam: 1, marker: 'automag' })).toBe(true);
    kc.setEnabled(false);
    expect(kc.isActive()).toBe(false);
    expect(kc.triggerKillcam({ killerId: 'killer1', victimId: 'victim1', killerName: 'SnipeKing', killerTeam: 1, marker: 'automag' })).toBe(false);
    expect(kc.recordFrame(snaps[0], 99_000)).toBe(false);

    // Insufficient footage (< 400ms) rejected cleanly
    const shortKc = new KillcamController();
    for (let i = 0; i < 10; i++) shortKc.recordFrame(snaps[i], snaps[i].serverTimeMs); // only ~144ms
    expect(shortKc.triggerKillcam({ killerId: 'killer1', victimId: 'victim1', killerName: 'SnipeKing', killerTeam: 1, marker: 'autococker' })).toBe(false);
  });
});
