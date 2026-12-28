import type { PaintPass } from './ballistics.js';
import type { AcousticPath } from './propagation.js';
import type { AudioVec3 } from './soundEngine.js';

const MAX_SOURCES = 24;
const WET = 0.15;
const CLOSE_STRIPS = 4;
const MARKER_STRIPS = 2;
const HRTF_STRIPS = 8;

type WorldSound = 'marker' | 'impact' | 'hit' | 'grenade' | 'step' | 'landing' | 'pass';
type Cue = 'equipment' | 'flag' | 'confirm';

// Web Audio distances are relative, and orientation vectors are normalized by
// the panner. Pass small integers to its native setters: V8 otherwise boxes a
// double for each changing fractional component. Keep game math in meters.
// 1/32768 m is well below the listener's 1 mm dirty threshold.
export function audioUnits(meters: number): number {
  return Math.round(meters * 32768) || 0; // Collapse boxed -0 at axis crossings.
}

// Sparse, asymmetric wall returns followed by a dark scattering tail. No
// direct impulse: the dry path owns the attack and the first arrival direction.
export function courtyardImpulse(ctx: BaseAudioContext): AudioBuffer {
  const rate = ctx.sampleRate;
  const impulse = ctx.createBuffer(2, Math.round(rate * 0.22), rate);
  const taps = [0.012, 0.019, 0.032, 0.047, 0.068, 0.091];
  const weights = [0.71, -0.47, 0.39, 0.27, -0.17, 0.12];
  let seed = 0x4597c1;
  for (let c = 0; c < 2; c++) {
    const data = impulse.getChannelData(c);
    for (let i = 0; i < taps.length; i++) {
      const offset = c * (i % 2 ? -0.0021 : 0.0033);
      data[Math.round((taps[i] + offset) * rate)] = weights[i];
    }
    let diffuse = 0;
    for (let i = Math.round(rate * 0.024); i < data.length; i++) {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      diffuse += 0.36 * (seed / 0x80000000 - diffuse);
      data[i] += diffuse * 0.05 * Math.exp(-29 * (i / rate - 0.024));
    }
    // Unit energy per channel so the wet trim is stable across sample rates.
    let energy = 0;
    for (let i = 0; i < data.length; i++) energy += data[i] * data[i];
    const scale = 1 / Math.sqrt(energy);
    for (let i = 0; i < data.length; i++) data[i] *= scale;
  }
  return impulse;
}

function worldBus(ctx: AudioContext, master: GainNode, background: GainNode): GainNode {
  const world = ctx.createGain();
  const dry = ctx.createGain();
  const wet = ctx.createGain();
  const room = ctx.createConvolver();
  room.normalize = false;
  room.buffer = courtyardImpulse(ctx);
  dry.gain.value = 1 - WET;
  wet.gain.value = WET;
  world.connect(dry).connect(master);
  world.connect(room).connect(wet).connect(background);
  return world;
}

function masterBus(ctx: AudioContext, volume: number): GainNode {
  const master = ctx.createGain();
  master.gain.value = volume;
  const compressor = ctx.createDynamicsCompressor();
  compressor.threshold.value = -9;
  compressor.knee.value = 10;
  compressor.ratio.value = 6;
  compressor.attack.value = 0.002;
  compressor.release.value = 0.085;

  // A compressor can overshoot on coincident transients. Unity through 0.72,
  // then a soft ceiling below full scale even at 150% master.
  const ceiling = ctx.createWaveShaper();
  const curve = new Float32Array(4097);
  for (let i = 0; i < curve.length; i++) {
    const x = 2 * i / (curve.length - 1) - 1;
    const a = Math.abs(x);
    curve[i] = a <= 0.72 ? x : Math.sign(x) * (0.72 + 0.24 * Math.tanh((a - 0.72) / 0.24));
  }
  ceiling.curve = curve;
  master.connect(compressor).connect(ceiling).connect(ctx.destination);
  return master;
}

export function airCutoff(meters: number): number {
  const d = Math.max(0, meters - 6) / 12;
  return Math.max(1650, 20000 / (1 + d * d));
}

// Only moving passes automate panners. Reset their timelines before reusing
// a channel for a fixed source, including after a map switch.
function position(param: AudioParam, target: number, velocity: number, start: number,
                  rate: number, reset: boolean): void {
  if (reset) param.cancelScheduledValues(0);
  if (velocity === 0) {
    param.value = audioUnits(target);
  } else {
    const peak = 0.032 / rate;
    param.setValueAtTime(audioUnits(target - velocity * peak), start);
    param.linearRampToValueAtTime(audioUnits(target), start + peak);
    param.linearRampToValueAtTime(audioUnits(target + velocity * 0.06 / rate), start + peak + 0.06 / rate);
  }
}

type Arrival = Pick<AcousticPath, 'gain' | 'cutoff' | 'delay'>;

/** Permanent channel strip. Only Web Audio's single-use sources are per event. */
class Voice {
  private readonly gain: GainNode;
  private readonly air?: BiquadFilterNode;
  private readonly pan?: PannerNode;
  private primary?: AudioBufferSourceNode;
  private transient?: AudioBufferSourceNode;
  private moving = false;
  private fading = false;

  constructor(
    private readonly mixer: Mixer, bus: AudioNode, world: boolean, model?: PanningModelType,
    private readonly echo = false,
  ) {
    const ctx = mixer.ctx;
    this.gain = ctx.createGain();
    if (world) {
      this.air = ctx.createBiquadFilter();
      this.air.type = 'lowpass';
      this.air.Q.value = -3;
      this.air.connect(this.gain);
    }
    if (model) {
      this.pan = ctx.createPanner();
      this.pan.panningModel = model;
      this.pan.distanceModel = 'inverse';
      this.pan.maxDistance = audioUnits(100);
      this.gain.connect(this.pan).connect(bus);
    } else {
      this.gain.connect(bus);
    }
  }

  get busy(): boolean { return !!(this.primary || this.transient); }

  private release(source: AudioBufferSourceNode): void {
    if (source === this.primary) this.primary = undefined;
    else if (source === this.transient) this.transient = undefined;
    else return;
    source.onended = null;
    source.disconnect();
    this.mixer.active--;
  }

  private readonly ended = (event: Event): void => {
    this.release(event.target as AudioBufferSourceNode);
  };

  stop(): void {
    if (this.primary) {
      this.primary.stop();
      this.release(this.primary);
    }
    if (this.transient) {
      this.transient.stop();
      this.release(this.transient);
    }
  }

  private start(buffer: AudioBuffer, rate: number, input: AudioNode, time: number, pass?: PaintPass): AudioBufferSourceNode {
    const source = this.mixer.ctx.createBufferSource();
    source.buffer = buffer;
    if (pass) {
      // Web Audio doesn't automatically apply radial Doppler to a PannerNode.
      source.playbackRate.setValueAtTime(rate * (1 + pass.pitchShift), time);
      source.playbackRate.linearRampToValueAtTime(rate, time + 0.032 / rate);
      source.playbackRate.linearRampToValueAtTime(rate * (1 - pass.pitchShift), time + 0.065 / rate);
    } else {
      source.playbackRate.value = rate;
    }
    source.connect(input);
    source.onended = this.ended;
    source.start(time);
    if (this.echo) source.stop(time + 0.115);
    this.mixer.active++;
    return source;
  }

  play(buffer: AudioBuffer, level: number, rate: number, pos?: AudioVec3,
       distance = 0, ref = 3, layer?: AudioBuffer, path?: Arrival, pass?: PaintPass, reaction = false): void {
    const pan = this.pan;
    const time = this.mixer.ctx.currentTime + (pass?.delay ?? path?.delay ?? 0);
    if (pan && pos) {
      pan.refDistance = audioUnits(ref);
      pan.rolloffFactor = ref >= 6 ? 1.15 : 1.35;
      const x = 'x' in pos ? pos.x : pos[0];
      const y = 'y' in pos ? pos.y : pos[1];
      const z = 'z' in pos ? pos.z : pos[2];
      if (pan.positionX) {
        position(pan.positionX, x, pass?.vx ?? 0, time, rate, this.moving);
        position(pan.positionY, y, pass?.vy ?? 0, time, rate, this.moving);
        position(pan.positionZ, z, pass?.vz ?? 0, time, rate, this.moving);
        this.moving = !!pass;
      } else {
        pan.setPosition(audioUnits(x), audioUnits(y), audioUnits(z));
      }
    }
    const gain = level * (path?.gain ?? 1);
    const volume = this.gain.gain;
    if (this.fading) volume.cancelScheduledValues(0);
    this.fading = this.echo || reaction;
    if (this.fading) {
      volume.setValueAtTime(gain, time);
      // Keep the break at full level. The original elimination lines can
      // sustain for 3.4 s, so ease them behind the next marker attack.
      if (reaction) volume.setTargetAtTime(gain * 0.48, time + 0.022, 0.016);
      else volume.setTargetAtTime(0, time + 0.036, 0.012);
    } else {
      volume.value = gain;
    }
    let input: AudioNode = this.gain;
    if (this.air && (distance > 6 || (path && path.cutoff < Infinity))) {
      this.air.frequency.value = Math.min(this.mixer.ctx.sampleRate * 0.49, airCutoff(distance), path?.cutoff ?? Infinity);
      input = this.air;
    }
    this.primary = this.start(buffer, rate, input, time, pass);
    if (layer) this.transient = this.start(layer, 0.94 + Math.random() * 0.12, input, time);
  }
}

export class Mixer {
  readonly master: GainNode;
  readonly background: GainNode;
  private readonly spatial: Voice[] = [];
  private readonly passes: Voice[] = [];
  private readonly local: Voice[] = [];
  private readonly ui: Voice[] = [];
  private readonly confirms: Voice[] = [];
  private readonly echoes: Voice[] = [];
  private readonly reserved: readonly Voice[];
  active = 0;

  constructor(readonly ctx: AudioContext, volume: number) {
    this.master = masterBus(ctx, volume);
    this.background = ctx.createGain();
    this.background.connect(this.master);
    const world = worldBus(ctx, this.master, this.background);
    // Keep the same eight HRTF panners. The last six equal-power strips
    // take overflow and the quieter distant effects.
    for (let i = 0; i < 14; i++) {
      this.spatial.push(new Voice(this, world, true, i < HRTF_STRIPS ? 'HRTF' : 'equalpower'));
    }
    for (let i = 0; i < 4; i++) {
      this.local.push(new Voice(this, world, true));
      this.ui.push(new Voice(this, this.master, false));
    }
    for (let i = 0; i < 2; i++) {
      // A paintball can cross both ears in less than one HRTF crossfade.
      // Keep two equal-power strips for overlapping 102 ms passes.
      this.passes.push(new Voice(this, world, true, 'equalpower'));
      this.confirms.push(new Voice(this, this.master, false));
      this.echoes.push(new Voice(this, this.background, true, 'equalpower', true));
    }

    // A PGP pump lasts longer than the interval to its next shot. Reserve
    // two local primaries and enough close strips for overlapping barrel
    // rings. Layers still share the global budget with distant effects.
    this.reserved = [
      ...this.local.slice(0, MARKER_STRIPS), ...this.spatial.slice(0, CLOSE_STRIPS),
      ...this.passes, ...this.confirms, this.ui[0],
    ];
  }

  // Hold one source per idle priority strip, independent of event order.
  // A busy strip already counts toward active and needs no extra headroom.
  private available(voice: Voice): number {
    let slots = MAX_SOURCES - this.active;
    if (slots > this.reserved.length + 1) return slots;
    for (let i = 0; i < this.reserved.length; i++) {
      const held = this.reserved[i];
      if (held !== voice && !held.busy) slots--;
    }
    return slots;
  }

  private free(pool: Voice[], start = 0): Voice | undefined {
    for (let i = start; i < pool.length; i++) {
      if (!pool[i].busy) return pool[i];
    }
  }

  resetWorld(): void {
    for (const pool of [this.local, this.spatial, this.passes, this.echoes]) {
      for (const voice of pool) voice.stop();
    }
    this.background.gain.cancelScheduledValues(0);
    this.background.gain.value = 1;
  }

  world(kind: WorldSound, buffer: AudioBuffer, level: number, rate: number, pos?: AudioVec3,
        distance = 0, ref = 3, layer?: AudioBuffer, path?: AcousticPath, pass?: PaintPass): void {
    if (!(level > 0)) return;
    let voice: Voice | undefined;
    if (kind === 'pass') {
      voice = this.free(this.passes);
    } else if (!pos) {
      voice = this.free(this.local, kind === 'marker' ? 0 : MARKER_STRIPS);
    } else {
      // Distant footsteps and covered paint shouldn't fill the whole field
      // while an exposed shooter or a close impact is waiting for a strip.
      const quiet = kind === 'step' || (kind === 'impact' && (distance > 12 || path?.blocked));
      voice = this.free(this.spatial, distance <= 4 ? 0 : quiet ? HRTF_STRIPS : CLOSE_STRIPS);
    }
    if (!voice) return;
    const slots = this.available(voice);
    if (slots < 1) return;
    // Match land1's initial thud to the marker attack. At the source
    // limit keep the paint break ahead of speech and the shot ahead of foley.
    if (kind === 'landing') level *= 0.55;
    if (slots === 1 || (kind === 'marker' && distance > 4 && this.active >= 10)) {
      if (kind === 'hit' && layer) buffer = layer;
      layer = undefined;
    }
    voice.play(buffer, level, rate, pos, distance, ref, layer, path, pass, kind === 'hit' && !!layer);

    const tap = path?.reflection;
    if (tap && tap.gain > 0 && this.active < 11) {
      // Reflections use one short dry, filtered tap, with no recursive send.
      const direct = ref / (ref + Math.max(0, distance - ref) * (ref >= 6 ? 1.15 : 1.35));
      this.free(this.echoes)?.play(buffer, level * direct, rate, tap, distance, 64, undefined, tap);
    }
    if (pass && distance < 1.5) {
      // Briefly clear the ambience and reverb around a close pass. Keep
      // positional attacks, player movement, flag and hit cues untouched.
      const gain = this.background.gain;
      const now = this.ctx.currentTime;
      gain.cancelScheduledValues(now);
      gain.setTargetAtTime(0.68, now + pass.delay, 0.007);
      gain.setTargetAtTime(1, now + pass.delay + 0.065, 0.055);
    }
  }

  cue(kind: Cue, buffer: AudioBuffer, level: number, rate = 1): void {
    const voice = kind === 'confirm' ? this.free(this.confirms)
      : this.free(this.ui, kind === 'flag' ? 0 : 1);
    if (voice && this.available(voice) > 0) voice.play(buffer, level, rate);
  }
}
