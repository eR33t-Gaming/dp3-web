import { afterEach, describe, expect, it, vi } from 'vitest';
import { MARKER_PROFILES } from '@dp3/sim';
import { MapAmbience } from './ambience.js';
import { airCutoff, audioUnits, courtyardImpulse } from './dspChain.js';
import { buildFoley } from './foleySynth.js';
import { MARKERS, SoundBank } from './soundBank.js';
import { SoundEngine, splatSurfaceForTexture } from './soundEngine.js';

// In-memory PCM only. Tests run without a browser and never require mounted assets.
function createBuffer(channels: number, length: number, rate: number): AudioBuffer {
  const data = Array.from({ length: channels }, () => new Float32Array(length));
  return {
    numberOfChannels: channels, length, sampleRate: rate, duration: length / rate,
    getChannelData: (channel: number) => data[channel],
  } as AudioBuffer;
}

function simulatedContext() {
  const param = () => ({
    value: 0, setTargetAtTime: vi.fn(), setValueAtTime: vi.fn(),
    linearRampToValueAtTime: vi.fn(), cancelScheduledValues: vi.fn(),
  });
  const position = () => ({ positionX: param(), positionY: param(), positionZ: param() });
  const node = () => ({ connect: (next: AudioNode) => next, disconnect: vi.fn() });
  const started: AudioBufferSourceNode[] = [];
  const ctx = {
    state: 'running', sampleRate: 48000, currentTime: 0, destination: node(),
    listener: {
      ...position(), forwardX: param(), forwardY: param(), forwardZ: param(),
      upX: param(), upY: param(), upZ: param(),
    },
    createBuffer,
    createGain: () => ({ ...node(), gain: param() }),
    createPanner: () => ({ ...node(), ...position() }),
    createBiquadFilter: () => ({ ...node(), frequency: param(), Q: param() }),
    createConvolver: node,
    createWaveShaper: node,
    createDynamicsCompressor: () => ({
      ...node(), threshold: param(), knee: param(), ratio: param(), attack: param(), release: param(),
    }),
    createBufferSource: () => ({
      ...node(), playbackRate: param(), stop: vi.fn(),
      start(this: AudioBufferSourceNode) { started.push(this); },
    }),
    decodeAudioData: async () => createBuffer(1, 480, 48000),
  } as unknown as AudioContext;
  return { ctx, started };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('SoundEngine', () => {
  it('warms all marker profiles and variants even if the first probe fails', async () => {
    const fetcher = vi.fn(async (url: string) => ({
      ok: !url.endsWith('/acock1.wav'), arrayBuffer: async () => new ArrayBuffer(0),
    }));
    vi.stubGlobal('fetch', fetcher);
    const bank = new SoundBank(simulatedContext().ctx);
    await bank.warmed;
    const paths = fetcher.mock.calls.map(([url]) => url);
    expect(new Set(paths).size).toBe(paths.length);
    for (const id of MARKERS) {
      const profile = MARKER_PROFILES[id];
      expect(paths).toContain('/assets/pball/sound/' + profile.fireSound);
      expect(paths).toContain('/assets/pball/sound/' + profile.emptySound);
      expect(bank.equip[id].pick()).toBeTruthy();
      expect(bank.fire[id].pick()).toBeTruthy();
    }
    expect(bank.fire.autococker.ready).toHaveLength(1);
    expect(bank.fire.automag.pick()).not.toBe(bank.fire.automag.pick());
    expect(bank.hits.ready).toHaveLength(15);
    expect(bank.flags.capture.ready).toHaveLength(8);
    expect(bank.grenades.ready).toHaveLength(3);
    expect(Object.values(bank.impacts).every(g => g.ready.length === 2)).toBe(true);
  });

  it('bounds missing-mount traffic and renders distinct, finite standalone attacks', async () => {
    const fetcher = vi.fn().mockRejectedValue(new Error('offline'));
    vi.stubGlobal('fetch', fetcher);
    const { ctx } = simulatedContext();
    const bank = new SoundBank(ctx);
    await bank.warmed;
    expect(await bank.ambience('world/wind1.wav')).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(2);
    const foley = buildFoley(ctx);
    const energies = new Set<number>();
    for (const buffer of [...Object.values(foley.shots), foley.splat, foley.grenade]) {
      const energy = buffer.getChannelData(0).reduce((total, x) => total + x * x, 0);
      expect(energy).toBeGreaterThan(1);
      expect(Number.isFinite(energy)).toBe(true);
      energies.add(energy);
    }
    expect(energies.size).toBe(MARKERS.length + 2);
  });

  it('maps texture basenames and transparency overrides to the DP2 impact families', () => {
    expect(splatSurfaceForTexture('pbcup/W_METAL1')).toBe('dirt');
    expect(splatSurfaceForTexture('metal/rock')).toBe('default');
    expect(splatSurfaceForTexture('pball/brl1')).toBe('barrel');
    expect(splatSurfaceForTexture('chainlink')).toBe('metal_thick');
    expect(splatSurfaceForTexture('metal4_7')).toBe('metal_thin');
    expect(splatSurfaceForTexture('crate')).toBe('wood_plank');
    expect(splatSurfaceForTexture('wood')).toBe('wood_solid');
    expect(splatSurfaceForTexture('grass')).toBe('grass');
    expect(splatSurfaceForTexture('grass', 0x10)).toBe('brick');
    expect(splatSurfaceForTexture('grass', 0x30)).toBe('grass');
  });

  it('leaves room for the direct arrival and rolls off distant treble', () => {
    const impulse = courtyardImpulse(simulatedContext().ctx);
    expect(impulse.duration).toBeCloseTo(0.22);
    expect(impulse.numberOfChannels).toBe(2);
    const left = impulse.getChannelData(0);
    const right = impulse.getChannelData(1);
    expect(left.findIndex(x => x !== 0)).toBeGreaterThan(0.01 * impulse.sampleRate);
    expect(left.findIndex(x => x !== 0)).not.toBe(right.findIndex(x => x !== 0));
    for (const channel of [left, right]) {
      expect(channel.reduce((s, x) => s + x * x, 0)).toBeCloseTo(1);
    }
    expect(audioUnits(-0.0000001)).toBe(0);
    expect(airCutoff(6)).toBe(20000);
    expect(airCutoff(30)).toBeCloseTo(4000);
    expect(airCutoff(56)).toBeLessThan(airCutoff(30));
  });

  it('ignores late ambience and stops a looping bed on an unmapped level', async () => {
    const { ctx, started } = simulatedContext();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }));
    const bank = new SoundBank(ctx);
    await bank.warmed;
    const wind = createBuffer(1, 4800, 48000);
    const crickets = createBuffer(1, 2400, 48000);
    let finishWind!: (wav: AudioBuffer) => void;
    const late = new Promise<AudioBuffer>(resolve => { finishWind = resolve; });
    const load = vi.spyOn(bank, 'ambience').mockReturnValueOnce(late).mockResolvedValue(crickets);
    const ambience = new MapAmbience(ctx, bank, ctx.createGain());
    ambience.set('pbcup');
    ambience.set('midnight2');
    ambience.set('blitz');
    finishWind(wind);
    await vi.waitFor(() => expect(started).toHaveLength(1));
    expect(load).toHaveBeenCalledTimes(2);
    expect(started[0].buffer).toBe(crickets);
    expect(started[0].loop).toBe(true);
    ambience.set('');
    expect(started[0].stop).toHaveBeenCalledOnce();
  });

  it('coalesces a pickup announcement with the same snapshot’s marker change', () => {
    const { ctx, started } = simulatedContext();
    vi.stubGlobal('window', { AudioContext: class { constructor() { return ctx; } } });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }));
    const engine = new SoundEngine();
    engine.unlock();
    engine.playMarkerEquip('automag');
    engine.playPickup('marker');
    expect(started).toHaveLength(1);
    engine.playPickup('marker', 'pgp');
    expect(started).toHaveLength(2);
  });

  it('preserves close passes and local attacks when distant channels fill', () => {
    const { ctx, started } = simulatedContext();
    vi.stubGlobal('window', { AudioContext: class { constructor() { return ctx; } } });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }));
    const engine = new SoundEngine();
    engine.unlock();
    engine.updateListener([0, 0, 0], [0, 0, -1]);
    for (let i = 0; i < 24; i++) engine.playGrenadeBounce([0, 0, -20]);
    const before = started.length;
    expect(before).toBeLessThan(24);
    engine.playPaintFlyby([0.5, 0, 0]);
    engine.playMarkerShot('automag');
    expect(started).toHaveLength(before + 3);
  });

  it('schedules a moving pass, resets delayed world voices and honors explicit muzzle reports', () => {
    const { ctx, started } = simulatedContext();
    vi.stubGlobal('window', { AudioContext: class { constructor() { return ctx; } } });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }));
    vi.stubGlobal('Worker', undefined);
    vi.spyOn(performance, 'now').mockReturnValue(100);
    const panners = vi.spyOn(ctx, 'createPanner');
    const engine = new SoundEngine();
    engine.unlock();
    engine.updateListener([0, 1, 0], [0, 0, -1]);
    expect(engine.playPaintSegment([-1, 1, -1], [1, 1, -1], 80)).toBe(true);
    expect(started).toHaveLength(1);
    const pan = panners.mock.results.map(call => call.value as PannerNode)
      .find(p => vi.mocked(p.positionX.linearRampToValueAtTime).mock.calls.length);
    expect(pan?.panningModel).toBe('equalpower');
    expect(pan?.positionX.linearRampToValueAtTime).toHaveBeenCalledWith(0, 0.032);
    expect(started[0].playbackRate.linearRampToValueAtTime).toHaveBeenCalledTimes(2);
    engine.playGrenadePop([10, 1, 0]);
    engine.playMarkerShot('pgp', 0.4, [10, 1, 0]);
    expect(started).toHaveLength(3);
    engine.playMarkerShot('pgp', 0.4, [10, 1, 0], 'muzzle');
    expect(started).toHaveLength(5);
    engine.setMapAmbience('builtin_speedball');
    for (const source of started) {
      expect(source.stop).toHaveBeenCalledOnce();
      expect(source.disconnect).toHaveBeenCalledOnce();
    }
    engine.playMarkerShot('pgp', 0.4, [10, 1, 0]);
    expect(started).toHaveLength(7);
  });

  it('fires immediately on a cold cache, limits bursts, and reuses released voices', () => {
    const { ctx, started } = simulatedContext();
    vi.stubGlobal('window', { AudioContext: class { constructor() { return ctx; } } });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }));
    const engine = new SoundEngine();
    const pose = { x: 2, y: 0, z: 0 };
    engine.updateListener(pose, [0, 0, -2]);
    engine.unlock();
    expect(ctx.listener.positionX.value).toBe(audioUnits(2));
    expect(ctx.listener.forwardZ.value).toBe(audioUnits(-1));
    engine.playMarkerShot('automag', 0.4, [100, 0, 0]);
    engine.playGrenadePop([NaN, 0, 0]);
    expect(started).toHaveLength(0);
    engine.playMarkerShot('autococker');
    expect(started).toHaveLength(2);
    for (let i = 0; i < 40; i++) {
      engine.playGrenadePop(pose);
      engine.playSplat(false, 0, pose);
      engine.playMarkerShot('automag');
      engine.playFlagCue();
    }
    const before = started.length;
    engine.playHitConfirm();
    expect(started).toHaveLength(before + 1);
    expect(started.length).toBeLessThanOrEqual(24);
    for (const source of started) {
      source.onended?.({ target: source } as unknown as Event);
      expect(source.disconnect).toHaveBeenCalledOnce();
    }
    engine.playGrenadePop(pose);
    expect(started).toHaveLength(before + 3);
  });
});
