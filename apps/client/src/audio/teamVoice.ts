import {
  OP_TEAM_VOICE, VOICE_BYTES, VOICE_FRAME_MS, VOICE_HEADER, VOICE_RATE, VOICE_SAMPLES,
  type TeamId,
} from '@dp3/sim';

// Wideband mono with G.711 µ-law companding. Each packet stands alone, so
// dropping late audio needs no decoder reset or container reassembly.
export function encodeVoice(samples: Float32Array, team: TeamId): Uint8Array {
  const bytes = new Uint8Array(VOICE_BYTES);
  bytes[0] = OP_TEAM_VOICE;
  bytes[1] = team;
  for (let i = 0; i < VOICE_SAMPLES; i++) {
    const sample = samples[i];
    const biased = Math.min(32635, Math.round(Math.abs(sample) * 32768)) + 132;
    const exponent = 24 - Math.clz32(biased);
    const mantissa = (biased >> (exponent + 3)) & 15;
    bytes[i + VOICE_HEADER] = (sample < 0 ? 127 : 255) ^ ((exponent << 4) | mantissa);
  }
  return bytes;
}

export function decodeVoice(bytes: Uint8Array, out: Float32Array): void {
  for (let i = 0; i < VOICE_SAMPLES; i++) {
    const code = bytes[i + VOICE_HEADER] ^ 255;
    const magnitude = ((132 + (code & 15) * 8) << ((code >> 4) & 7)) - 132;
    out[i] = (code & 128 ? -magnitude : magnitude) / 32768;
  }
}

export type MicState = 'idle' | 'requesting' | 'live';

/** A press owns its permission request, stream and processor. Only the
 * suspended audio context and loaded module can survive between presses. */
export class PushToTalk {
  private active?: AbortController;
  private capture?: { ctx: AudioContext; ready: Promise<void> };

  constructor(
    private readonly send: (bytes: Uint8Array) => void,
    private readonly status: (state: MicState, error?: string) => void,
  ) {}

  release(error?: string): void {
    if (!this.active) return;
    this.active.abort();
    this.active = undefined;
    const ctx = this.capture?.ctx;
    if (ctx?.state === 'running') void ctx.suspend().catch(() => {});
    this.status('idle', error);
  }

  reset(error?: string): void {
    const ctx = this.capture?.ctx;
    this.capture = undefined;
    this.release(error);
    if (ctx && ctx.state !== 'closed') void ctx.close().catch(() => {});
  }

  async press(team: TeamId): Promise<void> {
    if (this.active) return;
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia ||
        !window.AudioWorkletNode || !window.AudioContext) {
      this.status('idle', 'Microphone unavailable · Use HTTPS and a browser with Web Audio');
      return;
    }
    this.active = new AbortController();
    const { signal } = this.active;
    this.status('requesting');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false,
      });
      const stop = () => stream.getTracks().forEach(track => track.stop());
      if (signal.aborted) return stop();
      signal.addEventListener('abort', stop);
      const track = stream.getAudioTracks()[0];
      track.addEventListener('ended', () => this.reset('Microphone disconnected'), { signal });
      // Repeated callouts should not wait on a new network request. The
      // previous source is disconnected and all its tracks stopped on key-up.
      if (!this.capture || this.capture.ctx.state === 'closed') {
        const ctx = new AudioContext({ sampleRate: VOICE_RATE, latencyHint: 'interactive' });
        this.capture = { ctx, ready: ctx.audioWorklet.addModule('/team-voice-capture.js') };
      }
      const { ctx, ready } = this.capture;
      await Promise.all([ready, ctx.resume()]);
      if (signal.aborted) return;
      const node = new AudioWorkletNode(ctx, 'team-voice-capture', {
        channelCount: 1, channelCountMode: 'explicit',
        processorOptions: { samples: VOICE_SAMPLES },
      });
      node.addEventListener('processorerror', () => this.reset('Microphone interrupted'), { signal });
      let started = false;
      node.port.onmessage = ({ data }: MessageEvent<{ samples: Float32Array; time: number }>) => {
        if (signal.aborted || ctx.currentTime - data.time > 0.1) return;
        if (!started) {
          started = true;
          this.status('live');
        }
        this.send(encodeVoice(data.samples, team));
      };
      const source = ctx.createMediaStreamSource(stream);
      source.connect(node).connect(ctx.destination);
      signal.addEventListener('abort', () => {
        source.disconnect();
        node.port.postMessage('stop');
        node.disconnect();
        node.port.close();
      });
    } catch (err) {
      if (signal.aborted) return;
      const name = (err as Error | undefined)?.name;
      this.reset(name === 'NotAllowedError'
        ? 'Microphone blocked · Allow it in site settings to talk'
        : name === 'NotFoundError' ? 'No microphone found' : 'Microphone unavailable · Check your input device');
    }
  }
}

interface Speaker {
  gain: GainNode;
  next: number;
  timer: number;
}

/** Each speaker gets a short independent playout queue. The game master
 * compressor and volume still apply. No audio is scheduled on the render loop. */
export class VoicePlayback {
  private readonly speakers = new Map<string, Speaker>();

  constructor(
    private readonly master: () => GainNode | undefined,
    private readonly changed: () => void,
  ) {}

  get active(): IterableIterator<string> {
    return this.speakers.keys();
  }

  play(id: string, bytes: Uint8Array, volume: number): void {
    const master = this.master();
    if (!master || volume <= 0) return;
    const ctx = master.context;
    const now = ctx.currentTime;
    let speaker = this.speakers.get(id);
    if (!speaker) {
      const gain = ctx.createGain();
      gain.connect(master);
      speaker = { gain, next: 0, timer: 0 };
      this.speakers.set(id, speaker);
      this.changed();
    }
    if (speaker.next > now + 0.12) return;
    const buffer = ctx.createBuffer(1, VOICE_SAMPLES, VOICE_RATE);
    decodeVoice(bytes, buffer.getChannelData(0));
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(speaker.gain);
    speaker.gain.gain.value = volume;
    if (speaker.next <= now) speaker.next = now + 0.04;
    source.start(speaker.next);
    speaker.next += VOICE_FRAME_MS / 1000;
    window.clearTimeout(speaker.timer);
    speaker.timer = window.setTimeout(() => this.stop(id), 300);
  }

  stop(id: string): void {
    const speaker = this.speakers.get(id);
    if (!speaker) return;
    window.clearTimeout(speaker.timer);
    speaker.gain.disconnect();
    this.speakers.delete(id);
    this.changed();
  }

  clear(): void {
    for (const id of this.active) this.stop(id);
  }
}
