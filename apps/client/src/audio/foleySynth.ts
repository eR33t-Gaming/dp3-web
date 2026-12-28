import type { MarkerId } from '@dp3/sim';
import { MARKERS, type SplatSurface } from './soundBank.js';

// Render these short mono patches once at unlock. Even in standalone mode a
// firefight needs no oscillator graphs, filter automation or envelope callbacks.
const RATE = 24000;
const SAMPLES_PER_MS = RATE / 1000;

class Patch {
  readonly buffer: AudioBuffer;
  private readonly data: Float32Array;
  private seed = 0x43a2e55;

  constructor(ctx: AudioContext, ms: number) {
    this.buffer = ctx.createBuffer(1, ms * SAMPLES_PER_MS, RATE);
    this.data = this.buffer.getChannelData(0);
  }

  // Pitched resonator with a quick attack, exponential downward sweep and decay.
  tone(at: number, ms: number, fromHz: number, toHz: number, level: number): this {
    const start = Math.round(at * SAMPLES_PER_MS);
    const n = Math.min(this.data.length - start, Math.round(ms * SAMPLES_PER_MS));
    const fall = Math.pow(toHz / fromHz, 1 / n);
    const decay = Math.exp(-5 / n);
    let phase = 0;
    let step = 2 * Math.PI * fromHz / RATE;
    for (let i = 0; i < n; i++) {
      this.data[start + i] += Math.sin(phase) * level * Math.min(1, i / 12, (n - i) / 24);
      phase += step;
      step *= fall;
      level *= decay;
    }
    return this;
  }

  // Two one-pole filters form a band of noise. Sweep the band as pressure drops,
  // or give the noise a longer attack to suggest a passing projectile.
  air(at: number, ms: number, highHz: number, lowHz: number, level: number, riseMs = 0.4): this {
    const start = Math.round(at * SAMPLES_PER_MS);
    const n = Math.min(this.data.length - start, Math.round(ms * SAMPLES_PER_MS));
    const rise = riseMs * SAMPLES_PER_MS;
    const decay = Math.exp(-5 / (n - rise));
    let k = 1 - Math.exp(-2 * Math.PI * highHz / RATE);
    const delta = (1 - Math.exp(-2 * Math.PI * lowHz / RATE) - k) / n;
    let fast = 0;
    let slow = 0;
    let x = this.seed;
    for (let i = 0; i < n; i++) {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      fast += k * (x / 0x80000000 - fast);
      slow += k * 0.28 * (fast - slow);
      this.data[start + i] += (fast - slow) * level * Math.min(1, i / rise, (n - i) / 24);
      if (i >= rise) level *= decay;
      k += delta;
    }
    this.seed = x;
    return this;
  }
}

// Muzzle fundamental, air band, body decay and mechanical return delay (Hz / ms).
const voices: Record<MarkerId, readonly [number, number, number, number]> = {
  pgp: [177, 1950, 115, 84],
  trracer: [209, 2550, 89, 65],
  stingray: [278, 3300, 68, 31],
  vm68: [197, 2150, 100, 38],
  spyder: [295, 3900, 66, 25],
  carbine: [242, 2850, 80, 29],
  autococker: [265, 3600, 75, 21],
  automag: [342, 5800, 55, 10],
};

function marker(ctx: AudioContext, id: MarkerId): AudioBuffer {
  const [hz, band, ms, bolt] = voices[id];
  const patch = new Patch(ctx, 160)
    .tone(0, ms, hz, 68, 0.65)
    .air(0, ms * 0.72, band, 850, 0.87)
    .tone(1, ms * 0.48, hz * 2.16, 145, 0.22)
    .air(bolt, 25, 4900, 1200, 0.43)
    .tone(bolt, 29, hz * 3.8, hz * 1.45, 0.24);
  if (id === 'autococker') {
    patch.tone(43, 26, 1240, 480, 0.22).air(43, 28, 4300, 1400, 0.38);
  } else if (id === 'automag') {
    patch.air(3, 21, 8100, 3200, 0.65).tone(5, 17, 1600, 720, 0.16);
  } else if (id === 'pgp') {
    patch.tone(2, 122, 690, 625, 0.14).tone(4, 94, 1340, 1310, 0.08);
  }
  return patch.buffer;
}

function paint(ctx: AudioContext, burst: boolean): AudioBuffer {
  const patch = new Patch(ctx, burst ? 260 : 120)
    .air(0, burst ? 228 : 74, 3700, 470, 1.05)
    .tone(1, burst ? 110 : 55, 395, 105, 0.4);
  for (let i = 0; i < (burst ? 19 : 7); i++) {
    const delay = 4 + i * (burst ? 8 : 6) + (i * 7 % 5);
    const hz = 650 + (i * 337 % 970);
    const level = 0.18 / (1 + i * 0.22);
    patch.tone(delay, 22, hz, hz * 0.35, level).air(delay, 21, 4200, 900, level * 1.8);
  }
  return patch.buffer;
}

export function buildFoley(ctx: AudioContext) {
  const make = (ms: number) => new Patch(ctx, ms);
  const shots = {} as Record<MarkerId, AudioBuffer>;
  for (const id of MARKERS) shots[id] = marker(ctx, id);

  const confirm = () => make(76).tone(0, 35, 1820, 825, 0.62).air(0, 18, 5500, 2100, 0.36);
  const pour = make(260);
  for (let i = 0; i < 15; i++) {
    const t = i * 14 + (i * 13 % 9);
    pour.tone(t, 28, 680 + (i * 123 % 480), 420, 0.21).air(t, 25, 3100, 900, 0.42);
  }
  const latch = make(134).air(0, 70, 3900, 1700, 0.49)
    .tone(4, 37, 630, 325, 0.43).air(68, 36, 5700, 800, 0.57).tone(68, 62, 885, 280, 0.48).buffer;
  // A short resonant body sits under the same wet shell break in standalone mode.
  const materials: Partial<Record<SplatSurface, AudioBuffer>> = {
    barrel: make(220).tone(0, 210, 420, 390, 0.34).tone(3, 142, 865, 840, 0.18).buffer,
    brick: make(51).air(0, 48, 5400, 2600, 0.56).buffer,
    metal_thick: make(185).tone(0, 180, 733, 719, 0.32).tone(2, 98, 1890, 1870, 0.14).buffer,
    metal_thin: make(197).tone(0, 191, 1430, 1380, 0.25).tone(2, 172, 2210, 2180, 0.19).buffer,
    wood_plank: make(116).tone(1, 110, 327, 289, 0.43).tone(0, 42, 792, 660, 0.2).buffer,
    wood_solid: make(71).tone(0, 65, 273, 219, 0.36).buffer,
    grass: make(122).air(2, 115, 4800, 1700, 0.34, 10).buffer,
    dirt: make(75).air(1, 73, 1250, 500, 0.62).buffer,
  };
  return {
    shots,
    materials,
    // Light mechanical layer has its own rate, independent of the muzzle WAV.
    valve: make(45).air(0, 27, 7600, 1400, 0.23).tone(6, 27, 1300, 620, 0.08).buffer,
    block: make(72).air(1, 26, 4500, 1300, 0.15).tone(17, 27, 985, 445, 0.11)
      .air(18, 20, 6000, 2100, 0.22).tone(42, 22, 1420, 630, 0.07).buffer,
    splat: paint(ctx, false),
    grenade: paint(ctx, true),
    rupture: make(210).tone(0, 205, 130, 37, 0.69).air(0, 105, 1300, 440, 0.29).buffer,
    tag: confirm().buffer,
    elimination: confirm().tone(24, 46, 2430, 1440, 0.42).buffer,
    flags: {
      grab: make(148).tone(0, 78, 480, 395, 0.47).tone(54, 90, 905, 805, 0.55).buffer,
      capture: make(245).tone(0, 115, 330, 225, 0.6).tone(58, 140, 715, 680, 0.48)
        .tone(103, 140, 1040, 990, 0.4).buffer,
      return: make(180).tone(0, 85, 930, 830, 0.45).tone(60, 116, 560, 410, 0.51).buffer,
    },
    pickups: {
      ammo: pour.buffer,
      barrel: make(176).air(0, 122, 4800, 2100, 0.48).tone(86, 83, 1140, 915, 0.41).buffer,
      co2: make(215).tone(0, 40, 820, 235, 0.46).air(8, 201, 7800, 2600, 0.67, 14).buffer,
      hopper: latch,
      grenade: make(124).tone(0, 62, 380, 165, 0.58).tone(48, 70, 880, 700, 0.32).buffer,
    },
    equip: latch,
    click: make(55).air(0, 18, 6700, 1700, 0.82).tone(1, 36, 1240, 510, 0.47).buffer,
    step: make(180).tone(0, 102, 138, 55, 0.43).air(4, 162, 1800, 500, 0.64, 9).buffer,
    scuff: make(210).air(0, 210, 3400, 620, 0.64, 38).buffer,
    land: make(201).tone(0, 188, 146, 52, 0.69).air(6, 184, 1900, 450, 0.79).buffer,
    bounce: make(92).tone(0, 87, 410, 186, 0.69).air(0, 39, 3200, 930, 0.77).buffer,
    flyby: make(102).air(0, 101, 7000, 1300, 0.96, 32).tone(28, 46, 1950, 590, 0.12).buffer,
  };
}
