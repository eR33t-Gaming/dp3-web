import { describe, expect, it, vi } from 'vitest';
import { PaintPass } from './ballistics.js';
import { Mixer } from './dspChain.js';

// Keep sources alive until the test releases them. A burst in one render
// quantum must be safe even if the browser has yet to deliver "ended".
function fixture() {
  const started: AudioBufferSourceNode[] = [];
  const node = () => ({
    connect: (next: AudioNode) => next, disconnect() {},
  });
  const param = () => ({
    value: 0, cancelScheduledValues: vi.fn(), setValueAtTime: vi.fn(), setTargetAtTime: vi.fn(),
    linearRampToValueAtTime() {},
  });
  const ctx = {
    sampleRate: 48000, currentTime: 1, destination: node(),
    createGain: () => ({ ...node(), gain: param() }),
    createBiquadFilter: () => ({ ...node(), frequency: param(), Q: param() }),
    createPanner: () => ({ ...node(), positionX: param(), positionY: param(), positionZ: param() }),
    createConvolver: node, createWaveShaper: node,
    createDynamicsCompressor: () => ({
      ...node(), threshold: param(), knee: param(), ratio: param(), attack: param(), release: param(),
    }),
    createBuffer: (_channels: number, n: number) => ({ getChannelData: () => new Float32Array(n) }),
    createBufferSource: () => ({
      ...node(), connect: vi.fn(), playbackRate: param(), stop() {},
      start(this: AudioBufferSourceNode) { started.push(this); },
    }),
  } as unknown as AudioContext;
  return { mixer: new Mixer(ctx, 1), started };
}

const sound = {} as AudioBuffer;
const layer = {} as AudioBuffer;
const far = [10, 0, 0] as const;
const close = [1, 0, 0] as const;

function directGain(source: AudioBufferSourceNode): AudioParam {
  const input = vi.mocked(source.connect).mock.calls[0][0] as unknown as GainNode;
  return input.gain;
}

describe('firefight mix', () => {
  it('keeps four close breaks, two shots, passes, the flag and confirms under the 24-source cap', () => {
    const { mixer, started } = fixture();
    for (let i = 0; i < 10; i++) {
      mixer.cue('equipment', sound, 1);
      mixer.world('step', sound, 1, 1);
    }
    for (let i = 0; i < 20; i++) mixer.world('marker', sound, 1, 1, far, 10, 4, layer);
    const before = started.length;
    const pass = new PaintPass();
    for (let i = 0; i < 4; i++) mixer.world('impact', sound, 1, 1, close, 1);
    for (let i = 0; i < 2; i++) {
      mixer.world('marker', sound, 1, 1, undefined, 0, 4, layer);
      mixer.world('pass', sound, 1, 1, close, 1, 1.2, undefined, undefined, pass);
      mixer.cue('confirm', sound, 1);
    }
    mixer.cue('flag', sound, 1);
    expect(started.length - before).toBe(11);
    expect(started.slice(before).every(source => source.buffer === sound)).toBe(true);
    mixer.world('grenade', sound, 1, 1, close, 1, 6, layer);
    mixer.cue('flag', sound, 1);
    expect(started).toHaveLength(24);
    expect(mixer.active).toBe(24);

    mixer.resetWorld();
    expect(mixer.active).toBe(6); // equipment, flag and confirms
    for (const source of started) source.onended?.({ target: source } as unknown as Event);
    expect(mixer.active).toBe(0);
  });

  it('leaves space for exposed shooters when distant impact tails overlap', () => {
    const { mixer, started } = fixture();
    for (let i = 0; i < 24; i++) mixer.world('impact', sound, 1, 1, [25, 0, 0], 25);
    const before = started.length;
    mixer.world('marker', sound, 1, 1, far, 10);
    mixer.world('marker', sound, 1, 1, far, 10);
    expect(started).toHaveLength(before + 2);
  });

  it('eases speech behind the initial break and clears automation before reusing the strip', () => {
    const { mixer, started } = fixture();
    mixer.world('hit', sound, 0.36, 1, close, 1, 3, layer);
    const volume = directGain(started[0]);
    expect(volume.setValueAtTime).toHaveBeenCalledWith(0.36, 1);
    expect(volume.setTargetAtTime).toHaveBeenCalledWith(0.36 * 0.48, 1.022, 0.016);
    mixer.resetWorld();
    mixer.world('impact', sound, 0.34, 1, close, 1);
    expect(directGain(started[2])).toBe(volume);
    expect(volume.cancelScheduledValues).toHaveBeenCalledWith(0);
    expect(volume.value).toBe(0.34);
  });

  it('trims a hard landing without softening the local marker or steps', () => {
    const { mixer, started } = fixture();
    mixer.world('landing', sound, 0.46, 1);
    mixer.world('step', sound, 0.23, 1);
    mixer.world('marker', sound, 0.36, 1);
    expect(directGain(started[0]).value).toBeCloseTo(0.253);
    expect(directGain(started[1]).value).toBe(0.23);
    expect(directGain(started[2]).value).toBe(0.36);
  });
});
