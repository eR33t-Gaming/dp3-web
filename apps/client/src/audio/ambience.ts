import type { SoundBank } from './soundBank.js';

type Scene = 'wind' | 'night';
const tracks = { wind: 'world/wind1.wav', night: 'world/cricket.wav' };

function standaloneBed(ctx: AudioContext, scene: Scene): AudioBuffer {
  const rate = 12000;
  const buffer = ctx.createBuffer(1, rate * 6, rate);
  const data = buffer.getChannelData(0);
  let gust = 0;
  for (let i = 0; i < data.length; i++) {
    const t = i / rate;
    gust += 0.06 * (Math.random() * 2 - 1 - gust);
    if (scene === 'wind') {
      data[i] = gust * (1 + 0.39 * Math.sin(t * 3.2) + 0.21 * Math.sin(t * 5));
    } else {
      const pulse = t % 1.87;
      const chirp = pulse < 0.52 ? Math.sin(pulse * Math.PI / 0.086) ** 8 : 0;
      data[i] = 0.03 * gust + 0.066 * chirp * Math.sin(t * 2 * Math.PI * 3890);
    }
  }
  return buffer;
}

// Overlap the head onto the tail once. The loop restarts immediately after
// the section already blended in, without a click at the WAV boundary.
function smoothLoop(buffer: AudioBuffer): number {
  const n = Math.min(Math.floor(buffer.length / 4), Math.floor(buffer.sampleRate * 0.25));
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const data = buffer.getChannelData(c);
    for (let i = 0; i < n; i++) {
      const j = buffer.length - n + i;
      const t = i / n;
      data[j] = data[j] * (1 - t) + data[i] * t;
    }
  }
  return n / buffer.sampleRate;
}

interface Bed {
  source: AudioBufferSourceNode;
  gain: GainNode;
}

export class MapAmbience {
  private requested?: Scene;
  private playing?: Bed;
  private fading?: Bed;
  private readonly prepared = new Map<Scene, Promise<{ buffer: AudioBuffer; start: number }>>();

  constructor(private readonly ctx: AudioContext, private readonly bank: SoundBank,
              private readonly master: GainNode) {}

  set(mapName: string): void {
    const key = mapName.toLowerCase();
    const scene = key.includes('pbcup') ? 'wind'
      : key.includes('midnight') || key.includes('blitz') ? 'night' : undefined;
    if (scene === this.requested) return;
    this.requested = scene;
    if (this.playing) {
      const now = this.ctx.currentTime;
      this.fading?.source.stop(now);
      this.fading = this.playing;
      this.playing = undefined;
      this.fading.gain.gain.setTargetAtTime(0, now, 0.12);
      this.fading.source.stop(now + 0.75);
    }
    if (!scene) return;

    let ready = this.prepared.get(scene);
    if (!ready) {
      ready = this.bank.ambience(tracks[scene]).then(wav => {
        const buffer = wav ?? standaloneBed(this.ctx, scene);
        return { buffer, start: smoothLoop(buffer) };
      });
      this.prepared.set(scene, ready);
    }
    void ready.then(({ buffer, start }) => {
      if (this.requested !== scene || this.playing || this.ctx.state === 'closed') return;
      const source = this.ctx.createBufferSource();
      const gain = this.ctx.createGain();
      source.buffer = buffer;
      source.loop = true;
      source.loopStart = start;
      gain.gain.value = 0;
      gain.gain.setTargetAtTime(scene === 'wind' ? 0.032 : 0.13, this.ctx.currentTime, 0.32);
      source.connect(gain).connect(this.master);
      source.onended = () => {
        source.disconnect();
        gain.disconnect();
        if (this.fading?.source === source) this.fading = undefined;
      };
      this.playing = { source, gain };
      source.start();
    });
  }
}
