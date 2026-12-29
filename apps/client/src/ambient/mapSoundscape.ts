/**
 * Pure Web Audio API 3D Map Soundscape & Environmental Weather Controller.
 *
 * Authentic DP2 `target_speaker` playback with:
 * - Zero external runtime dependencies (Node/Vitest testable with mock AudioContext)
 * - Deduplicated WAV fetch & decodeAudioData cache per unique `sound/world/*.wav`
 * - Looped continuous ambient beds & randomized one-shot wildlife emitters
 * - 3D spatialization converting Q2 Z-up coordinates (1/32 m) into Web Audio right-handed space
 * - 20 Hz throttled zero-allocation listener updates
 * - Weather beds (`off` | `snow` | `rain`) with WAV playback & procedural filtered noise fallback
 */

export const AMBIENT_DEFAULT_ASSET_BASE_URL = '/assets/pball/';
export const AMBIENT_DEFAULT_VOLUME = 0.35;
export const AMBIENT_LISTENER_THROTTLE_MS = 50;
export const AMBIENT_DEFAULT_ONESHOT_MIN_MS = 6000;
export const AMBIENT_DEFAULT_ONESHOT_MAX_MS = 16000;
export const AMBIENT_Q2_TO_METERS = 1 / 32;
export const AMBIENT_DEFAULT_WEATHER_FADE_SEC = 0.45;

/** Strict single-segment `.wav` basename allowlist matching server world-sound policy. */
export const SAFE_WORLD_SOUND_BASENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.wav$/i;

export type AmbientVec3 = readonly [number, number, number];
export type AmbientWeatherMode = 'off' | 'snow' | 'rain';
export type AmbientWeatherSource = 'none' | 'wav' | 'procedural';
export type AmbientSpatialMode = 'panner' | 'stereo' | 'gain' | 'none';

export interface AmbientTargetSpeaker {
  origin: [number, number, number];
  noise: string;
  volume?: number;
  attenuation?: number;
  spawnflags?: number;
  looped?: boolean;
}

/**
 * Structural input accepted by `extractTargetSpeakersFromEntities`.
 * Compatible with both raw `BspEntity` objects (`classname === 'target_speaker'`)
 * and pre-extracted `AmbientTargetSpeaker` records.
 */
export interface SoundscapeBspEntityLike {
  classname?: string;
  properties?: Readonly<Record<string, string>>;
  origin?: AmbientVec3;
  noise?: string;
  volume?: number;
  attenuation?: number;
  spawnflags?: number;
  looped?: boolean;
}

export interface AudioParamLike {
  value: number;
  setValueAtTime?(value: number, startTime: number): unknown;
  linearRampToValueAtTime?(value: number, endTime: number): unknown;
  cancelScheduledValues?(cancelTime: number): unknown;
}

export interface AudioNodeLike {
  connect(destinationNode: AudioNodeLike): unknown;
  disconnect(): void;
}

export interface GainNodeLike extends AudioNodeLike {
  readonly gain: AudioParamLike;
}

export interface AudioBufferLike {
  readonly sampleRate: number;
  readonly length: number;
  readonly duration: number;
  readonly numberOfChannels: number;
  getChannelData(channel: number): Float32Array;
}

export interface AudioBufferSourceNodeLike extends AudioNodeLike {
  buffer: AudioBufferLike | null;
  loop: boolean;
  onended: ((...args: never[]) => unknown) | null;
  start(when?: number, offset?: number, duration?: number): void;
  stop(when?: number): void;
}

export interface PannerNodeLike extends AudioNodeLike {
  panningModel: string;
  distanceModel: string;
  refDistance: number;
  maxDistance: number;
  rolloffFactor: number;
  positionX?: AudioParamLike;
  positionY?: AudioParamLike;
  positionZ?: AudioParamLike;
  setPosition?(x: number, y: number, z: number): void;
}

export interface StereoPannerNodeLike extends AudioNodeLike {
  readonly pan: AudioParamLike;
}

export interface BiquadFilterNodeLike extends AudioNodeLike {
  type: string;
  readonly frequency: AudioParamLike;
  readonly Q: AudioParamLike;
}

export interface AudioListenerLike {
  positionX?: AudioParamLike;
  positionY?: AudioParamLike;
  positionZ?: AudioParamLike;
  forwardX?: AudioParamLike;
  forwardY?: AudioParamLike;
  forwardZ?: AudioParamLike;
  upX?: AudioParamLike;
  upY?: AudioParamLike;
  upZ?: AudioParamLike;
  setPosition?(x: number, y: number, z: number): void;
  setOrientation?(
    x: number,
    y: number,
    z: number,
    xUp: number,
    yUp: number,
    zUp: number,
  ): void;
}

export interface AudioContextLike {
  readonly currentTime: number;
  readonly state: string;
  readonly sampleRate: number;
  readonly destination: AudioNodeLike;
  readonly listener?: AudioListenerLike;
  createGain(): GainNodeLike;
  createBufferSource(): AudioBufferSourceNodeLike;
  createBuffer?(numberOfChannels: number, length: number, sampleRate: number): AudioBufferLike;
  createPanner?(): PannerNodeLike;
  createStereoPanner?(): StereoPannerNodeLike;
  createBiquadFilter?(): BiquadFilterNodeLike;
  decodeAudioData(audioData: ArrayBuffer): Promise<AudioBufferLike>;
  resume?(): Promise<void>;
  suspend?(): Promise<void>;
  close?(): Promise<void>;
}

export interface VisibilityDocumentLike {
  readonly hidden?: boolean;
  readonly visibilityState?: string;
  addEventListener(type: 'visibilitychange', listener: () => void): void;
  removeEventListener(type: 'visibilitychange', listener: () => void): void;
}

export interface FetchResponseLike {
  readonly ok: boolean;
  readonly status?: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export type FetchLike = (url: string) => Promise<FetchResponseLike>;

export interface MapSoundscapeOptions {
  /** Base asset URL prefix; defaults to `'/assets/pball/'`. */
  assetBaseUrl?: string;
  /** Optional allowlist of available world WAVs (e.g. from server manifest). */
  availableWorldSounds?: readonly string[];
  /** Initial master ambient volume in `[0, 1]`; defaults to `0.35`. */
  initialVolume?: number;
  /** Minimum interval in ms between listener updates (~20 Hz = 50 ms). */
  listenerThrottleMs?: number;
  /** Minimum delay in ms between one-shot wildlife triggers (default 6000). */
  oneShotMinMs?: number;
  /** Maximum delay in ms between one-shot wildlife triggers (default 16000). */
  oneShotMaxMs?: number;
  /** Crossfade time in seconds for weather bed transitions (default 0.45). */
  weatherFadeSec?: number;
  /** Injected AudioContext (ideal for browser sharing or Vitest mocks). */
  audioContext?: AudioContextLike;
  /** Optional lazy AudioContext factory used when `audioContext` is omitted. */
  createAudioContext?: () => AudioContextLike | null;
  /** Injected fetch function (defaults to `globalThis.fetch`). */
  fetchImpl?: FetchLike;
  /** Deterministic PRNG returning `[0, 1)` for one-shot scheduling & procedural beds. */
  rng?: () => number;
  /** Monotonic clock in ms for listener throttling (defaults to `performance.now` / `Date.now`). */
  nowMs?: () => number;
  /** Optional timer hooks for deterministic tests (defaults to `globalThis.setTimeout`). */
  setTimeoutImpl?: (cb: () => void, ms: number) => unknown;
  clearTimeoutImpl?: (handle: unknown) => void;
  /**
   * When `true` (default when a `Document`-like visibility target is available),
   * attaches a `visibilitychange` listener cleanly removed in `dispose()`.
   * Set to `false` to control visibility manually via `setTabHidden()`.
   */
  autoBindVisibility?: boolean;
  /** Optional `Document`-like visibility event target for testing or browser binding. */
  visibilityDocument?: VisibilityDocumentLike | null;
}

export interface MapSoundscapeState {
  mapName: string | null;
  mapTags: readonly string[];
  weather: AmbientWeatherMode;
  weatherSource: AmbientWeatherSource;
  activeWeatherCount: number;
  volume: number;
  muted: boolean;
  tabHidden: boolean;
  resumed: boolean;
  disposed: boolean;
  loadGeneration: number;
  speakerCount: number;
  activeLoopCount: number;
  scheduledOneShotCount: number;
  activeOneShotCount: number;
  cachedSoundCount: number;
  loadedSoundCount: number;
  fetchCount: number;
  listenerUpdates: number;
  spatialMode: AmbientSpatialMode;
}

const CONTINUOUS_AMBIENT_WAVS = new Set<string>([
  'bigfalls.wav',
  'breeze.wav',
  'cricket.wav',
  'cricket2.wav',
  'cricket3.wav',
  'fire.wav',
  'flowater.wav',
  'rain.wav',
  'wind1.wav',
  'wind2.wav',
]);

const WEATHER_RAIN_CANDIDATES: readonly string[] = ['rain.wav'];
const WEATHER_SNOW_CANDIDATES: readonly string[] = ['wind1.wav', 'breeze.wav'];

const WEATHER_GAIN_WAV: Record<'rain' | 'snow', number> = {
  rain: 0.52,
  snow: 0.42,
};

const WEATHER_GAIN_PROCEDURAL: Record<'rain' | 'snow', number> = {
  rain: 0.24,
  snow: 0.22,
};

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function normalizeAssetBaseUrl(raw?: string): string {
  const trimmed = (raw ?? AMBIENT_DEFAULT_ASSET_BASE_URL).trim();
  if (!trimmed) return AMBIENT_DEFAULT_ASSET_BASE_URL;
  return trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
}

function parseFiniteFloat(raw: string | number | undefined): number | undefined {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : undefined;
  }
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : undefined;
}

function parseIntStrict(raw: string | number | undefined): number | undefined {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? Math.trunc(raw) : undefined;
  }
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const n = Number.parseInt(trimmed, 10);
  return Number.isFinite(n) ? n : undefined;
}

function parseOriginTuple(
  origin: AmbientVec3 | undefined,
  originProp: string | undefined,
): [number, number, number] | null {
  if (
    origin &&
    origin.length === 3 &&
    Number.isFinite(origin[0]) &&
    Number.isFinite(origin[1]) &&
    Number.isFinite(origin[2])
  ) {
    return [origin[0], origin[1], origin[2]];
  }
  if (typeof originProp === 'string') {
    const parts = originProp.trim().split(/\s+/);
    if (parts.length >= 3) {
      const x = Number(parts[0]);
      const y = Number(parts[1]);
      const z = Number(parts[2]);
      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
        return [x, y, z];
      }
    }
  }
  return null;
}

function isContinuousAmbientWav(wavName: string): boolean {
  return CONTINUOUS_AMBIENT_WAVS.has(wavName);
}

function resolveSpeakerLooped(speaker: AmbientTargetSpeaker, wavName: string): boolean {
  if (speaker.looped === true) return true;
  if (speaker.looped === false) return false;
  if (typeof speaker.spawnflags === 'number' && Number.isFinite(speaker.spawnflags)) {
    const flags = Math.trunc(speaker.spawnflags);
    if ((flags & 1) !== 0) return true;
    if ((flags & 2) !== 0) return false;
  }
  return isContinuousAmbientWav(wavName);
}

/**
 * Normalizes a DP2 `target_speaker` noise reference into a safe single-segment
 * lowercase `.wav` filename under `sound/world/`.
 *
 * Accepts `'cricket.wav'`, `'world/cricket.wav'`, `'sound/world/cricket.wav'`
 * (with optional single leading `/`). Rejects traversal (`..`), backslashes,
 * subdirectories, dotfiles, non-world prefixes, query strings, and non-`.wav` files.
 */
export function normalizeWorldSoundNoise(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  let cleaned = raw.trim();
  if (!cleaned) return null;
  if (
    cleaned.includes('\0') ||
    cleaned.includes('\\') ||
    cleaned.includes('..') ||
    cleaned.includes('//') ||
    cleaned.includes('?') ||
    cleaned.includes('#') ||
    cleaned.includes(':')
  ) {
    return null;
  }
  if (cleaned.startsWith('/')) {
    cleaned = cleaned.slice(1);
  }
  if (!cleaned) return null;

  const lower = cleaned.toLowerCase();
  let basename: string;
  if (lower.startsWith('sound/world/')) {
    basename = cleaned.slice('sound/world/'.length);
  } else if (lower.startsWith('world/')) {
    basename = cleaned.slice('world/'.length);
  } else if (!cleaned.includes('/')) {
    basename = cleaned;
  } else {
    return null;
  }

  if (basename.includes('/') || !SAFE_WORLD_SOUND_BASENAME_RE.test(basename)) {
    return null;
  }
  return basename.toLowerCase();
}

/**
 * Extracts validated `AmbientTargetSpeaker` records from either raw `BspEntity[]`
 * (`classname === 'target_speaker'`) or pre-parsed `AmbientTargetSpeaker[]`.
 */
export function extractTargetSpeakersFromEntities(
  entities: readonly SoundscapeBspEntityLike[] | null | undefined,
): AmbientTargetSpeaker[] {
  if (!entities || entities.length === 0) return [];
  const out: AmbientTargetSpeaker[] = [];

  for (let i = 0; i < entities.length; i++) {
    const ent = entities[i];
    if (!ent || typeof ent !== 'object') continue;

    const props = ent.properties;
    const isPreExtracted =
      typeof ent.noise === 'string' &&
      (ent.classname === undefined || ent.classname.toLowerCase() === 'target_speaker');
    const isTargetSpeakerEntity =
      typeof ent.classname === 'string' && ent.classname.toLowerCase() === 'target_speaker';

    if (!isPreExtracted && !isTargetSpeakerEntity) continue;

    const rawNoise = typeof ent.noise === 'string' ? ent.noise : props?.noise;
    if (typeof rawNoise !== 'string') continue;

    const wavName = normalizeWorldSoundNoise(rawNoise);
    if (!wavName) continue;

    const origin = parseOriginTuple(ent.origin, props?.origin);
    const attenuation = parseFiniteFloat(ent.attenuation ?? props?.attenuation);
    if (!origin && (attenuation === undefined || attenuation > 0)) {
      continue;
    }

    const volume = parseFiniteFloat(ent.volume ?? props?.volume);
    const spawnflags = parseIntStrict(ent.spawnflags ?? props?.spawnflags);

    let looped: boolean;
    if (typeof ent.looped === 'boolean') {
      looped = ent.looped;
    } else if (spawnflags !== undefined && (spawnflags & 1) !== 0) {
      looped = true;
    } else if (spawnflags !== undefined && (spawnflags & 2) !== 0) {
      looped = false;
    } else {
      looped = isContinuousAmbientWav(wavName);
    }

    const speaker: AmbientTargetSpeaker = {
      origin: origin ?? [0, 0, 0],
      noise: wavName,
      volume: volume !== undefined ? clamp(volume, 0, 2) : 1,
      attenuation: attenuation !== undefined ? attenuation : 1,
      looped,
    };
    if (spawnflags !== undefined) {
      speaker.spawnflags = spawnflags;
    }
    out.push(speaker);
  }

  return out;
}

/**
 * Converts a Quake II Z-up coordinate into right-handed Y-up meters (1/32 m)
 * for Web Audio listener & panner placement with zero allocations.
 */
export function q2PointToAudioSpace(
  originQ2: AmbientVec3,
  out: [number, number, number],
): [number, number, number] {
  out[0] = originQ2[0] * AMBIENT_Q2_TO_METERS + 0;
  out[1] = originQ2[2] * AMBIENT_Q2_TO_METERS + 0;
  out[2] = -originQ2[1] * AMBIENT_Q2_TO_METERS + 0;
  return out;
}

/**
 * Converts Q2 yaw & pitch radians into orthonormal right-handed Web Audio
 * `forward` and `up` vectors (`forward x up = right`) with zero allocations.
 */
export function q2AnglesToAudioOrientation(
  yawRad: number,
  pitchRad: number,
  outForward: [number, number, number],
  outUp: [number, number, number],
): void {
  const cp = Math.cos(pitchRad);
  const sp = Math.sin(pitchRad);
  const cy = Math.cos(yawRad);
  const sy = Math.sin(yawRad);

  // Q2 forward = (cp*cy, cp*sy, sp) -> Audio (x, z, -y)
  outForward[0] = cp * cy + 0;
  outForward[1] = sp + 0;
  outForward[2] = -cp * sy + 0;

  // Q2 right = (sy, -cy, 0); Q2 up = right x forward = (-sp*cy, -sp*sy, cp) -> Audio (x, z, -y)
  outUp[0] = -sp * cy + 0;
  outUp[1] = cp + 0;
  outUp[2] = sp * sy + 0;
}

function computeAttenuationParams(attenuation: number): {
  refDistance: number;
  rolloffFactor: number;
  maxDistance: number;
} {
  const clamped = clamp(attenuation, 0.25, 6);
  return {
    refDistance: Math.max(1.5, 4.5 / Math.sqrt(clamped)),
    rolloffFactor: 0.85 * clamped,
    maxDistance: Math.max(10, 48 / clamped),
  };
}

function computeInverseDistanceGain(distMeters: number, attenuation: number): number {
  if (attenuation <= 0) return 1;
  const { refDistance, rolloffFactor, maxDistance } = computeAttenuationParams(attenuation);
  if (distMeters >= maxDistance) return 0;
  const effectiveDist = distMeters < refDistance ? refDistance : distMeters;
  const inv = refDistance / (refDistance + rolloffFactor * (effectiveDist - refDistance));
  // Smooth taper near maxDistance so fallback gain reaches 0 cleanly
  const edgeFade = distMeters > maxDistance * 0.85
    ? clamp((maxDistance - distMeters) / (maxDistance * 0.15), 0, 1)
    : 1;
  return clamp(inv * edgeFade, 0, 1);
}

function setAudioParamImmediate(
  param: AudioParamLike | undefined,
  value: number,
  currentTime: number,
): void {
  if (!param || !Number.isFinite(value)) return;
  if (typeof param.cancelScheduledValues === 'function') {
    try {
      param.cancelScheduledValues(currentTime);
    } catch {
      // Ignore mock/engine cancellation edge cases
    }
  }
  param.value = value;
  if (typeof param.setValueAtTime === 'function') {
    try {
      param.setValueAtTime(value, currentTime);
    } catch {
      // Direct value already updated
    }
  }
}

function resolveDefaultVisibilityDocument(): VisibilityDocumentLike | null {
  const g = globalThis as unknown as { document?: VisibilityDocumentLike };
  const doc = g.document;
  if (
    doc &&
    typeof doc.addEventListener === 'function' &&
    typeof doc.removeEventListener === 'function'
  ) {
    return doc;
  }
  return null;
}

function safeDisconnect(node: AudioNodeLike | null | undefined): void {
  if (!node) return;
  try {
    node.disconnect();
  } catch {
    // Already disconnected
  }
}

function safeStopSource(source: AudioBufferSourceNodeLike | null | undefined): void {
  if (!source) return;
  try {
    source.onended = null;
  } catch {
    // Ignore read-only mock property
  }
  try {
    source.stop();
  } catch {
    // Source already stopped or not started
  }
  safeDisconnect(source);
}

interface ManagedSpeaker {
  readonly wavName: string;
  readonly posAudioX: number;
  readonly posAudioY: number;
  readonly posAudioZ: number;
  readonly volume: number;
  readonly attenuation: number;
  readonly positional: boolean;
  readonly looped: boolean;
  gainNode: GainNodeLike | null;
  pannerNode: PannerNodeLike | null;
  stereoNode: StereoPannerNodeLike | null;
  loopSource: AudioBufferSourceNodeLike | null;
  oneShotTimer: unknown | null;
  readonly activeOneShots: Set<AudioBufferSourceNodeLike>;
}

interface WeatherBedHandle {
  mode: 'rain' | 'snow';
  sourceType: 'wav' | 'procedural';
  source: AudioBufferSourceNodeLike;
  gain: GainNodeLike;
  filter: BiquadFilterNodeLike | null;
  fadeTimer: unknown | null;
  stopScheduled: boolean;
}

export class MapSoundscapeController {
  private readonly assetBaseUrl: string;
  private readonly listenerThrottleMs: number;
  private readonly oneShotMinMs: number;
  private readonly oneShotMaxMs: number;
  private readonly weatherFadeSec: number;
  private readonly createAudioContextOpt?: () => AudioContextLike | null;
  private readonly fetchOpt?: FetchLike;
  private readonly rng: () => number;
  private readonly nowMsOpt?: () => number;
  private readonly setTimeoutOpt?: (cb: () => void, ms: number) => unknown;
  private readonly clearTimeoutOpt?: (handle: unknown) => void;

  private ctx: AudioContextLike | null = null;
  private masterGain: GainNodeLike | null = null;
  private availableWorldSounds: Set<string> | null = null;

  private readonly bufferCache = new Map<string, AudioBufferLike | null>();
  private readonly pendingLoads = new Map<string, Promise<AudioBufferLike | null>>();
  private readonly proceduralBuffers = new Map<'rain' | 'snow', AudioBufferLike>();

  private mapName: string | null = null;
  private mapTags: string[] = [];
  private loadGeneration = 0;
  private speakers: ManagedSpeaker[] = [];

  private weatherMode: AmbientWeatherMode = 'off';
  private weatherSource: AmbientWeatherSource = 'none';
  private weatherGeneration = 0;
  private activeWeather: WeatherBedHandle | null = null;
  private readonly fadingWeather = new Set<WeatherBedHandle>();

  private volume: number;
  private tabHidden = false;
  private suspendedByVisibility = false;
  private visibilityDoc: VisibilityDocumentLike | null = null;
  private visibilityListener: (() => void) | null = null;
  private resumed = false;
  private disposed = false;
  private fetchCount = 0;

  // Preallocated listener kinematics scratch (zero per-frame allocations)
  private readonly listenerPosAudio: [number, number, number] = [0, 0, 0];
  private readonly listenerFwdAudio: [number, number, number] = [1, 0, 0];
  private readonly listenerUpAudio: [number, number, number] = [0, 1, 0];
  private listenerRightX = 0;
  private listenerRightZ = 1;
  private hasListenerPose = false;
  private lastListenerUpdateMs = -Infinity;
  private listenerUpdateCount = 0;

  constructor(options: MapSoundscapeOptions = {}) {
    this.assetBaseUrl = normalizeAssetBaseUrl(options.assetBaseUrl);
    this.listenerThrottleMs = Math.max(
      0,
      parseFiniteFloat(options.listenerThrottleMs) ?? AMBIENT_LISTENER_THROTTLE_MS,
    );
    const minMs = Math.max(
      0,
      parseFiniteFloat(options.oneShotMinMs) ?? AMBIENT_DEFAULT_ONESHOT_MIN_MS,
    );
    const maxMs = Math.max(
      minMs,
      parseFiniteFloat(options.oneShotMaxMs) ?? AMBIENT_DEFAULT_ONESHOT_MAX_MS,
    );
    this.oneShotMinMs = minMs;
    this.oneShotMaxMs = maxMs;
    this.weatherFadeSec = Math.max(
      0,
      parseFiniteFloat(options.weatherFadeSec) ?? AMBIENT_DEFAULT_WEATHER_FADE_SEC,
    );
    this.volume = clamp(
      parseFiniteFloat(options.initialVolume) ?? AMBIENT_DEFAULT_VOLUME,
      0,
      1,
    );
    this.createAudioContextOpt = options.createAudioContext;
    this.fetchOpt = options.fetchImpl;
    this.rng = options.rng ?? Math.random;
    this.nowMsOpt = options.nowMs;
    this.setTimeoutOpt = options.setTimeoutImpl;
    this.clearTimeoutOpt = options.clearTimeoutImpl;

    if (options.availableWorldSounds !== undefined) {
      this.setAvailableWorldSounds(options.availableWorldSounds);
    }

    if (options.audioContext) {
      this.attachAudioContext(options.audioContext);
    }

    if (options.autoBindVisibility !== false) {
      const targetDoc =
        options.visibilityDocument !== undefined
          ? options.visibilityDocument
          : resolveDefaultVisibilityDocument();
      if (targetDoc) {
        this.bindVisibilityDocument(targetDoc);
      }
    }
  }

  /**
   * Updates the optional known world-sound allowlist (e.g. from server discovery).
   * Pass `null` or `undefined` to disable pre-fetch filtering.
   */
  public setAvailableWorldSounds(sounds: readonly string[] | null | undefined): void {
    if (sounds === null || sounds === undefined) {
      this.availableWorldSounds = null;
      return;
    }
    const next = new Set<string>();
    for (let i = 0; i < sounds.length; i++) {
      const norm = normalizeWorldSoundNoise(sounds[i]);
      if (norm) {
        next.add(norm);
        // Clear any prior negative cache entry if the asset is now reported available
        if (this.bufferCache.get(norm) === null) {
          this.bufferCache.delete(norm);
        }
      }
    }
    this.availableWorldSounds = next;
  }

  public getVolume(): number {
    return this.volume;
  }

  public isTabHidden(): boolean {
    return this.tabHidden;
  }

  public setVolume(nextVolume: number): void {
    if (this.disposed) return;
    const clamped = Number.isFinite(nextVolume) ? clamp(nextVolume, 0, 1) : 0;
    const wasMuted = this.volume <= 0;
    const isMuted = clamped <= 0;
    this.volume = clamped;

    if (this.masterGain && this.ctx) {
      setAudioParamImmediate(
        this.masterGain.gain,
        this.getEffectiveMasterGain(),
        this.ctx.currentTime,
      );
    }

    if (isMuted) {
      this.pauseAllOneShots(true);
    } else if (!this.tabHidden) {
      if (this.suspendedByVisibility && this.ctx && typeof this.ctx.resume === 'function') {
        this.suspendedByVisibility = false;
        void Promise.resolve(this.ctx.resume()).catch(() => {
          // Ignore resume errors outside user gesture
        });
      }
      if (wasMuted) {
        this.resumeAllOneShots();
      }
    }
  }

  /**
   * Suspends/mutes ambient playback and pauses one-shot scheduling when the
   * browser tab is hidden, and restores cleanly when visible (strictly
   * preserving `volume === 0` mute!).
   */
  public setTabHidden(hidden: boolean): void {
    if (this.disposed) return;
    const nextHidden = Boolean(hidden);
    if (nextHidden === this.tabHidden) return;
    this.tabHidden = nextHidden;

    if (nextHidden) {
      if (this.masterGain && this.ctx) {
        setAudioParamImmediate(this.masterGain.gain, 0, this.ctx.currentTime);
      }
      this.pauseAllOneShots(true);

      if (
        this.ctx &&
        this.ctx.state === 'running' &&
        typeof this.ctx.suspend === 'function'
      ) {
        this.suspendedByVisibility = true;
        void Promise.resolve(this.ctx.suspend()).catch(() => {
          // Ignore platform suspend failures
        });
      }
      return;
    }

    // Returning to visible: strictly respect volume === 0 mute
    if (this.masterGain && this.ctx) {
      setAudioParamImmediate(
        this.masterGain.gain,
        this.getEffectiveMasterGain(),
        this.ctx.currentTime,
      );
    }

    if (this.volume > 0) {
      if (this.suspendedByVisibility && this.ctx && typeof this.ctx.resume === 'function') {
        this.suspendedByVisibility = false;
        void Promise.resolve(this.ctx.resume()).catch(() => {
          // Ignore resume failures cleanly
        });
      }
      this.resumeAllOneShots();
    }
  }

  public async resumeFromUserGesture(): Promise<boolean> {
    if (this.disposed) return false;
    const ctx = this.ensureAudioContext();
    if (!ctx) return false;

    if (ctx.state === 'running') {
      this.resumed = true;
      this.suspendedByVisibility = false;
      return true;
    }

    if (typeof ctx.resume === 'function') {
      try {
        await ctx.resume();
      } catch {
        return false;
      }
    }

    if (this.disposed) return false;
    this.resumed = ctx.state === 'running' || ctx.state !== 'suspended';
    if (this.resumed) {
      this.suspendedByVisibility = false;
    }
    return this.resumed;
  }

  /**
   * Replaces active map speakers with those from `mapName`, deduplicating all
   * WAV fetches & decodes across duplicate speakers. Rapid consecutive calls
   * invalidate stale in-flight loads via a monotonic `loadGeneration`.
   */
  public async loadMap(
    mapName: string,
    speakers: readonly AmbientTargetSpeaker[],
    mapTags?: readonly string[],
  ): Promise<void> {
    if (this.disposed) return;

    const gen = ++this.loadGeneration;
    this.stopMapSpeakers();

    this.mapName = mapName;
    this.mapTags = Array.isArray(mapTags) ? [...mapTags] : [];

    const sourceList = Array.isArray(speakers) ? speakers : [];
    const managed: ManagedSpeaker[] = [];
    const uniqueWavs = new Set<string>();
    const posScratch: [number, number, number] = [0, 0, 0];

    for (let i = 0; i < sourceList.length; i++) {
      const sp = sourceList[i];
      if (!sp || typeof sp.noise !== 'string') continue;
      const wavName = normalizeWorldSoundNoise(sp.noise);
      if (!wavName) continue;

      const origin = parseOriginTuple(sp.origin, undefined) ?? [0, 0, 0];
      q2PointToAudioSpace(origin, posScratch);

      const volume = clamp(parseFiniteFloat(sp.volume) ?? 1, 0, 2);
      const attenuation = parseFiniteFloat(sp.attenuation) ?? 1;
      const looped = resolveSpeakerLooped(sp, wavName);

      managed.push({
        wavName,
        posAudioX: posScratch[0],
        posAudioY: posScratch[1],
        posAudioZ: posScratch[2],
        volume,
        attenuation,
        positional: attenuation > 0,
        looped,
        gainNode: null,
        pannerNode: null,
        stereoNode: null,
        loopSource: null,
        oneShotTimer: null,
        activeOneShots: new Set<AudioBufferSourceNodeLike>(),
      });
      uniqueWavs.add(wavName);
    }

    this.speakers = managed;
    if (managed.length === 0) return;

    const ctx = this.ensureAudioContext();
    if (!ctx) return;

    // Deduplicated parallel preload of every unique world WAV used on this map
    const loads: Promise<AudioBufferLike | null>[] = [];
    for (const wavName of uniqueWavs) {
      loads.push(this.loadSoundBuffer(wavName));
    }
    await Promise.all(loads);

    if (this.disposed || gen !== this.loadGeneration) return;

    for (let i = 0; i < managed.length; i++) {
      if (this.disposed || gen !== this.loadGeneration) return;
      const sp = managed[i];
      const buffer = this.bufferCache.get(sp.wavName);
      if (!buffer) continue;

      this.mountSpeakerChain(sp, ctx);
      if (sp.looped) {
        this.startLoopedSpeaker(sp, buffer, ctx);
      } else if (this.canScheduleOneShots()) {
        this.scheduleOneShot(sp, gen);
      }
    }

    if (this.hasListenerPose) {
      this.applyFallbackSpatialization();
    }
  }

  /**
   * Crossfades environmental weather audio bed (`'rain'` -> `rain.wav` or
   * filtered pink-noise fallback; `'snow'` -> `wind1.wav`/`breeze.wav` or
   * low-passed procedural wind fallback; `'off'` -> clean smooth ramp-down & stop).
   * Rapid toggles cancel stale transitions with zero overlapping weather beds.
   */
  public async setWeather(mode: AmbientWeatherMode): Promise<void> {
    if (this.disposed) return;

    if (
      mode !== 'off' &&
      this.weatherMode === mode &&
      this.activeWeather !== null &&
      this.activeWeather.mode === mode &&
      this.fadingWeather.size === 0
    ) {
      return;
    }

    const gen = ++this.weatherGeneration;
    this.weatherMode = mode;

    // Clear any previously fading stale bed so rapid toggles never stack beds
    this.flushFadingWeatherImmediately();

    if (mode === 'off') {
      this.fadeOutActiveWeather(this.weatherFadeSec);
      this.weatherSource = 'none';
      return;
    }

    const ctx = this.ensureAudioContext();
    if (!ctx || !this.masterGain) {
      this.fadeOutActiveWeather(this.weatherFadeSec);
      this.weatherSource = 'none';
      return;
    }

    const candidates = mode === 'rain' ? WEATHER_RAIN_CANDIDATES : WEATHER_SNOW_CANDIDATES;
    let decoded: AudioBufferLike | null = null;
    for (let i = 0; i < candidates.length; i++) {
      decoded = await this.loadSoundBuffer(candidates[i]);
      if (this.disposed || gen !== this.weatherGeneration) return;
      if (decoded) break;
    }

    if (this.disposed || gen !== this.weatherGeneration) return;

    let buffer: AudioBufferLike | null = decoded;
    let sourceType: 'wav' | 'procedural' = 'wav';

    if (!buffer) {
      buffer = this.getOrCreateProceduralWeatherBuffer(ctx, mode);
      sourceType = 'procedural';
    }

    if (!buffer) {
      this.flushFadingWeatherImmediately();
      this.fadeOutActiveWeather(this.weatherFadeSec);
      this.weatherSource = 'none';
      return;
    }

    // Flush any fading handle before smoothly ramping down current bed -> zero overlap!
    this.flushFadingWeatherImmediately();
    const hadActiveWeather = this.activeWeather !== null;
    const switchRampOutSec = hadActiveWeather ? Math.min(this.weatherFadeSec, 0.06) : 0;
    if (hadActiveWeather) {
      this.fadeOutActiveWeather(switchRampOutSec);
    }

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = true;

    const gain = ctx.createGain();
    const targetGain =
      sourceType === 'wav' ? WEATHER_GAIN_WAV[mode] : WEATHER_GAIN_PROCEDURAL[mode];

    let filter: BiquadFilterNodeLike | null = null;
    if (sourceType === 'procedural' && typeof ctx.createBiquadFilter === 'function') {
      filter = ctx.createBiquadFilter();
      if (mode === 'rain') {
        filter.type = 'bandpass';
        setAudioParamImmediate(filter.frequency, 1400, ctx.currentTime);
        setAudioParamImmediate(filter.Q, 0.55, ctx.currentTime);
      } else {
        filter.type = 'lowpass';
        setAudioParamImmediate(filter.frequency, 420, ctx.currentTime);
        setAudioParamImmediate(filter.Q, 0.8, ctx.currentTime);
      }
      source.connect(filter);
      filter.connect(gain);
    } else {
      source.connect(gain);
    }

    gain.connect(this.masterGain);

    const now = ctx.currentTime;
    const startRampAt = now + switchRampOutSec;
    if (
      this.weatherFadeSec > 0 &&
      typeof gain.gain.setValueAtTime === 'function' &&
      typeof gain.gain.linearRampToValueAtTime === 'function'
    ) {
      gain.gain.value = targetGain;
      try {
        gain.gain.cancelScheduledValues?.(now);
        gain.gain.setValueAtTime(0, now);
        if (switchRampOutSec > 0) {
          gain.gain.setValueAtTime(0, startRampAt);
        }
        gain.gain.linearRampToValueAtTime(targetGain, startRampAt + this.weatherFadeSec);
      } catch {
        gain.gain.value = targetGain;
      }
    } else {
      setAudioParamImmediate(gain.gain, targetGain, now);
    }

    try {
      source.start(0);
    } catch {
      safeDisconnect(source);
      safeDisconnect(filter);
      safeDisconnect(gain);
      this.weatherSource = 'none';
      return;
    }

    this.activeWeather = {
      mode,
      sourceType,
      source,
      gain,
      filter,
      fadeTimer: null,
      stopScheduled: false,
    };
    this.weatherSource = sourceType;
  }

  /**
   * Updates 3D listener position & orientation from Q2 Z-up coordinates and
   * view angles. Throttled at ~20 Hz (50 ms default) with zero heap allocations.
   * Returns `true` when applied, `false` when throttled, non-finite, or disposed.
   */
  public updateListener(
    originQ2: AmbientVec3,
    yawRad: number,
    pitchRad: number,
    nowMs?: number,
  ): boolean {
    if (this.disposed) return false;
    if (
      !originQ2 ||
      !Number.isFinite(originQ2[0]) ||
      !Number.isFinite(originQ2[1]) ||
      !Number.isFinite(originQ2[2]) ||
      !Number.isFinite(yawRad) ||
      !Number.isFinite(pitchRad)
    ) {
      return false;
    }

    const ts = nowMs !== undefined ? nowMs : this.getNowMs();
    if (!Number.isFinite(ts)) return false;
    if (this.hasListenerPose && ts - this.lastListenerUpdateMs < this.listenerThrottleMs) {
      return false;
    }

    this.lastListenerUpdateMs = ts;
    this.hasListenerPose = true;
    this.listenerUpdateCount += 1;

    q2PointToAudioSpace(originQ2, this.listenerPosAudio);
    q2AnglesToAudioOrientation(
      yawRad,
      pitchRad,
      this.listenerFwdAudio,
      this.listenerUpAudio,
    );
    // Audio right vector = T(Q2 right (sy, -cy, 0)) = (sy, 0, cy)
    this.listenerRightX = Math.sin(yawRad);
    this.listenerRightZ = Math.cos(yawRad);

    const ctx = this.ctx;
    const listener = ctx?.listener;
    if (ctx && listener) {
      const t = ctx.currentTime;
      const px = this.listenerPosAudio[0];
      const py = this.listenerPosAudio[1];
      const pz = this.listenerPosAudio[2];

      if (
        listener.positionX !== undefined &&
        listener.positionY !== undefined &&
        listener.positionZ !== undefined
      ) {
        setAudioParamImmediate(listener.positionX, px, t);
        setAudioParamImmediate(listener.positionY, py, t);
        setAudioParamImmediate(listener.positionZ, pz, t);
      } else if (typeof listener.setPosition === 'function') {
        listener.setPosition(px, py, pz);
      }

      const fx = this.listenerFwdAudio[0];
      const fy = this.listenerFwdAudio[1];
      const fz = this.listenerFwdAudio[2];
      const ux = this.listenerUpAudio[0];
      const uy = this.listenerUpAudio[1];
      const uz = this.listenerUpAudio[2];

      if (
        listener.forwardX !== undefined &&
        listener.forwardY !== undefined &&
        listener.forwardZ !== undefined &&
        listener.upX !== undefined &&
        listener.upY !== undefined &&
        listener.upZ !== undefined
      ) {
        setAudioParamImmediate(listener.forwardX, fx, t);
        setAudioParamImmediate(listener.forwardY, fy, t);
        setAudioParamImmediate(listener.forwardZ, fz, t);
        setAudioParamImmediate(listener.upX, ux, t);
        setAudioParamImmediate(listener.upY, uy, t);
        setAudioParamImmediate(listener.upZ, uz, t);
      } else if (typeof listener.setOrientation === 'function') {
        listener.setOrientation(fx, fy, fz, ux, uy, uz);
      }
    }

    this.applyFallbackSpatialization();
    return true;
  }

  public getState(): MapSoundscapeState {
    let activeLoopCount = 0;
    let scheduledOneShotCount = 0;
    let activeOneShotCount = 0;
    for (let i = 0; i < this.speakers.length; i++) {
      const sp = this.speakers[i];
      if (sp.loopSource) activeLoopCount += 1;
      if (sp.oneShotTimer !== null) scheduledOneShotCount += 1;
      activeOneShotCount += sp.activeOneShots.size;
    }

    let loadedSoundCount = 0;
    for (const buf of this.bufferCache.values()) {
      if (buf !== null) loadedSoundCount += 1;
    }

    return {
      mapName: this.mapName,
      mapTags: this.mapTags,
      weather: this.weatherMode,
      weatherSource: this.weatherSource,
      activeWeatherCount: this.activeWeather ? 1 : 0,
      volume: this.volume,
      muted: this.volume <= 0,
      tabHidden: this.tabHidden,
      resumed: this.resumed,
      disposed: this.disposed,
      loadGeneration: this.loadGeneration,
      speakerCount: this.speakers.length,
      activeLoopCount,
      scheduledOneShotCount,
      activeOneShotCount,
      cachedSoundCount: this.bufferCache.size,
      loadedSoundCount,
      fetchCount: this.fetchCount,
      listenerUpdates: this.listenerUpdateCount,
      spatialMode: this.getSpatialMode(),
    };
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.loadGeneration += 1;
    this.weatherGeneration += 1;
    this.suspendedByVisibility = false;

    this.unbindVisibilityDocument();
    this.stopMapSpeakers();
    this.stopAllWeatherImmediately();

    this.weatherMode = 'off';
    this.weatherSource = 'none';
    this.mapName = null;
    this.mapTags = [];

    safeDisconnect(this.masterGain);
    this.masterGain = null;
    this.pendingLoads.clear();
    this.bufferCache.clear();
    this.proceduralBuffers.clear();
    this.ctx = null;
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private getEffectiveMasterGain(): number {
    return this.tabHidden || this.volume <= 0 ? 0 : this.volume;
  }

  private canScheduleOneShots(): boolean {
    return !this.disposed && !this.tabHidden && this.volume > 0;
  }

  private bindVisibilityDocument(doc: VisibilityDocumentLike): void {
    this.unbindVisibilityDocument();
    if (
      typeof doc.addEventListener !== 'function' ||
      typeof doc.removeEventListener !== 'function'
    ) {
      return;
    }
    const listener = () => {
      const hidden =
        doc.hidden === true || doc.visibilityState === 'hidden';
      this.setTabHidden(hidden);
    };
    this.visibilityDoc = doc;
    this.visibilityListener = listener;
    try {
      doc.addEventListener('visibilitychange', listener);
    } catch {
      this.visibilityDoc = null;
      this.visibilityListener = null;
      return;
    }
    if (doc.hidden === true || doc.visibilityState === 'hidden') {
      this.setTabHidden(true);
    }
  }

  private unbindVisibilityDocument(): void {
    if (this.visibilityDoc && this.visibilityListener) {
      try {
        this.visibilityDoc.removeEventListener('visibilitychange', this.visibilityListener);
      } catch {
        // Ignore teardown failures
      }
    }
    this.visibilityDoc = null;
    this.visibilityListener = null;
  }

  private getSpatialMode(): AmbientSpatialMode {
    const ctx = this.ctx;
    if (!ctx) return 'none';
    if (typeof ctx.createPanner === 'function') return 'panner';
    if (typeof ctx.createStereoPanner === 'function') return 'stereo';
    return 'gain';
  }

  private getNowMs(): number {
    if (this.nowMsOpt) return this.nowMsOpt();
    if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
      return performance.now();
    }
    return Date.now();
  }

  private scheduleTimer(cb: () => void, ms: number): unknown {
    if (this.setTimeoutOpt) return this.setTimeoutOpt(cb, ms);
    return globalThis.setTimeout(cb, ms);
  }

  private cancelTimer(handle: unknown): void {
    if (handle === null || handle === undefined) return;
    if (this.clearTimeoutOpt) {
      this.clearTimeoutOpt(handle);
      return;
    }
    globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>);
  }

  private attachAudioContext(ctx: AudioContextLike): void {
    this.ctx = ctx;
    this.resumed = ctx.state === 'running';
    this.masterGain = ctx.createGain();
    setAudioParamImmediate(
      this.masterGain.gain,
      this.getEffectiveMasterGain(),
      ctx.currentTime,
    );
    this.masterGain.connect(ctx.destination);
    if (this.tabHidden && ctx.state === 'running' && typeof ctx.suspend === 'function') {
      this.suspendedByVisibility = true;
      void Promise.resolve(ctx.suspend()).catch(() => {
        // Ignore platform suspend failures
      });
    }
  }

  private ensureAudioContext(): AudioContextLike | null {
    if (this.disposed) return null;
    if (this.ctx) return this.ctx;

    let created: AudioContextLike | null = null;
    if (this.createAudioContextOpt) {
      try {
        created = this.createAudioContextOpt();
      } catch {
        return null;
      }
    } else {
      const g = globalThis as unknown as {
        AudioContext?: new () => AudioContextLike;
        webkitAudioContext?: new () => AudioContextLike;
      };
      const Ctor = g.AudioContext ?? g.webkitAudioContext;
      if (typeof Ctor === 'function') {
        try {
          created = new Ctor();
        } catch {
          return null;
        }
      }
    }

    if (!created) return null;
    this.attachAudioContext(created);
    return this.ctx;
  }

  private loadSoundBuffer(wavName: string): Promise<AudioBufferLike | null> {
    const norm = normalizeWorldSoundNoise(wavName);
    if (!norm) return Promise.resolve(null);

    if (this.bufferCache.has(norm)) {
      return Promise.resolve(this.bufferCache.get(norm) ?? null);
    }

    const inFlight = this.pendingLoads.get(norm);
    if (inFlight) return inFlight;

    if (this.availableWorldSounds !== null && !this.availableWorldSounds.has(norm)) {
      this.bufferCache.set(norm, null);
      return Promise.resolve(null);
    }

    const ctx = this.ensureAudioContext();
    const fetchFn: FetchLike | undefined =
      this.fetchOpt ??
      (typeof globalThis.fetch === 'function'
        ? (url: string) => globalThis.fetch(url)
        : undefined);

    if (!ctx || !fetchFn) {
      this.bufferCache.set(norm, null);
      return Promise.resolve(null);
    }

    const url = `${this.assetBaseUrl}sound/world/${norm}`;
    this.fetchCount += 1;

    const promise: Promise<AudioBufferLike | null> = (async () => {
      try {
        const resp = await fetchFn(url);
        if (!resp || !resp.ok) {
          if (!this.disposed) this.bufferCache.set(norm, null);
          return null;
        }
        const raw = await resp.arrayBuffer();
        if (this.disposed || !raw || raw.byteLength === 0) {
          if (!this.disposed) this.bufferCache.set(norm, null);
          return null;
        }
        const decodeInput = typeof raw.slice === 'function' ? raw.slice(0) : raw;
        const decoded = await ctx.decodeAudioData(decodeInput);
        const result = decoded ?? null;
        if (!this.disposed) {
          this.bufferCache.set(norm, result);
        }
        return this.disposed ? null : result;
      } catch {
        if (!this.disposed) {
          this.bufferCache.set(norm, null);
        }
        return null;
      } finally {
        this.pendingLoads.delete(norm);
      }
    })();

    this.pendingLoads.set(norm, promise);
    return promise;
  }

  private mountSpeakerChain(sp: ManagedSpeaker, ctx: AudioContextLike): void {
    if (!this.masterGain) return;
    const gain = ctx.createGain();
    setAudioParamImmediate(gain.gain, sp.volume, ctx.currentTime);
    sp.gainNode = gain;

    if (!sp.positional) {
      gain.connect(this.masterGain);
      return;
    }

    if (typeof ctx.createPanner === 'function') {
      const panner = ctx.createPanner();
      const { refDistance, rolloffFactor, maxDistance } = computeAttenuationParams(
        sp.attenuation,
      );
      try {
        panner.panningModel = 'HRTF';
      } catch {
        panner.panningModel = 'equalpower';
      }
      panner.distanceModel = 'inverse';
      panner.refDistance = refDistance;
      panner.rolloffFactor = rolloffFactor;
      panner.maxDistance = maxDistance;

      if (
        panner.positionX !== undefined &&
        panner.positionY !== undefined &&
        panner.positionZ !== undefined
      ) {
        setAudioParamImmediate(panner.positionX, sp.posAudioX, ctx.currentTime);
        setAudioParamImmediate(panner.positionY, sp.posAudioY, ctx.currentTime);
        setAudioParamImmediate(panner.positionZ, sp.posAudioZ, ctx.currentTime);
      } else if (typeof panner.setPosition === 'function') {
        panner.setPosition(sp.posAudioX, sp.posAudioY, sp.posAudioZ);
      }

      gain.connect(panner);
      panner.connect(this.masterGain);
      sp.pannerNode = panner;
      return;
    }

    if (typeof ctx.createStereoPanner === 'function') {
      const stereo = ctx.createStereoPanner();
      gain.connect(stereo);
      stereo.connect(this.masterGain);
      sp.stereoNode = stereo;
      return;
    }

    // Distance-attenuated gain fallback when neither PannerNode nor StereoPannerNode exists
    gain.connect(this.masterGain);
  }

  private startLoopedSpeaker(
    sp: ManagedSpeaker,
    buffer: AudioBufferLike,
    ctx: AudioContextLike,
  ): void {
    if (!sp.gainNode) return;
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    source.connect(sp.gainNode);

    const offset =
      Number.isFinite(buffer.duration) && buffer.duration > 0.1
        ? clamp(this.rng(), 0, 0.999) * buffer.duration
        : 0;
    try {
      if (offset > 0) {
        source.start(0, offset);
      } else {
        source.start(0);
      }
      sp.loopSource = source;
    } catch {
      safeDisconnect(source);
    }
  }

  private scheduleOneShot(sp: ManagedSpeaker, expectedGen: number): void {
    if (expectedGen !== this.loadGeneration || !this.canScheduleOneShots()) return;
    if (sp.oneShotTimer !== null) {
      this.cancelTimer(sp.oneShotTimer);
      sp.oneShotTimer = null;
    }

    const r = clamp(this.rng(), 0, 1);
    const delayMs = Math.round(this.oneShotMinMs + r * (this.oneShotMaxMs - this.oneShotMinMs));

    sp.oneShotTimer = this.scheduleTimer(() => {
      sp.oneShotTimer = null;
      if (expectedGen !== this.loadGeneration || !this.canScheduleOneShots()) return;

      const ctx = this.ctx;
      const buffer = this.bufferCache.get(sp.wavName);
      if (!ctx || !buffer || !sp.gainNode) return;

      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.loop = false;
      source.connect(sp.gainNode);
      sp.activeOneShots.add(source);

      source.onended = () => {
        sp.activeOneShots.delete(source);
        safeDisconnect(source);
      };

      try {
        source.start(0);
      } catch {
        sp.activeOneShots.delete(source);
        safeDisconnect(source);
      }

      this.scheduleOneShot(sp, expectedGen);
    }, delayMs);
  }

  private pauseAllOneShots(stopActiveBursts: boolean): void {
    for (let i = 0; i < this.speakers.length; i++) {
      const sp = this.speakers[i];
      if (sp.oneShotTimer !== null) {
        this.cancelTimer(sp.oneShotTimer);
        sp.oneShotTimer = null;
      }
      if (stopActiveBursts && sp.activeOneShots.size > 0) {
        for (const src of sp.activeOneShots) {
          safeStopSource(src);
        }
        sp.activeOneShots.clear();
      }
    }
  }

  private resumeAllOneShots(): void {
    if (!this.canScheduleOneShots() || !this.ctx) return;
    const gen = this.loadGeneration;
    for (let i = 0; i < this.speakers.length; i++) {
      const sp = this.speakers[i];
      if (sp.looped || sp.oneShotTimer !== null || !sp.gainNode) continue;
      if (this.bufferCache.get(sp.wavName)) {
        this.scheduleOneShot(sp, gen);
      }
    }
  }

  private stopMapSpeakers(): void {
    for (let i = 0; i < this.speakers.length; i++) {
      const sp = this.speakers[i];
      if (sp.oneShotTimer !== null) {
        this.cancelTimer(sp.oneShotTimer);
        sp.oneShotTimer = null;
      }
      if (sp.loopSource) {
        safeStopSource(sp.loopSource);
        sp.loopSource = null;
      }
      if (sp.activeOneShots.size > 0) {
        for (const src of sp.activeOneShots) {
          safeStopSource(src);
        }
        sp.activeOneShots.clear();
      }
      safeDisconnect(sp.pannerNode);
      safeDisconnect(sp.stereoNode);
      safeDisconnect(sp.gainNode);
      sp.pannerNode = null;
      sp.stereoNode = null;
      sp.gainNode = null;
    }
    this.speakers = [];
  }

  private applyFallbackSpatialization(): void {
    const ctx = this.ctx;
    if (!ctx) return;

    const lx = this.listenerPosAudio[0];
    const ly = this.listenerPosAudio[1];
    const lz = this.listenerPosAudio[2];
    const rx = this.listenerRightX;
    const rz = this.listenerRightZ;
    const t = ctx.currentTime;

    for (let i = 0; i < this.speakers.length; i++) {
      const sp = this.speakers[i];
      if (!sp.positional || sp.pannerNode !== null || !sp.gainNode) continue;

      const dx = sp.posAudioX - lx;
      const dy = sp.posAudioY - ly;
      const dz = sp.posAudioZ - lz;
      const dist = Math.hypot(dx, dy, dz);
      const gainVal = sp.volume * computeInverseDistanceGain(dist, sp.attenuation);
      setAudioParamImmediate(sp.gainNode.gain, gainVal, t);

      if (sp.stereoNode) {
        const horizDist = Math.hypot(dx, dz);
        const pan = horizDist > 1e-4 ? clamp((dx * rx + dz * rz) / horizDist, -1, 1) : 0;
        setAudioParamImmediate(sp.stereoNode.pan, pan, t);
      }
    }
  }

  private getOrCreateProceduralWeatherBuffer(
    ctx: AudioContextLike,
    mode: 'rain' | 'snow',
  ): AudioBufferLike | null {
    const cached = this.proceduralBuffers.get(mode);
    if (cached) return cached;
    if (typeof ctx.createBuffer !== 'function') return null;

    const sampleRate = Math.max(8000, Math.round(ctx.sampleRate || 44100));
    const durationSec = 2;
    const length = sampleRate * durationSec;
    const buffer = ctx.createBuffer(1, length, sampleRate);
    const data = buffer.getChannelData(0);

    // Deterministic-friendly Paul Kellet pink noise filter
    let b0 = 0;
    let b1 = 0;
    let b2 = 0;
    let b3 = 0;
    let b4 = 0;
    let b5 = 0;
    let b6 = 0;
    let windLp = 0;

    for (let i = 0; i < length; i++) {
      const white = this.rng() * 2 - 1;
      b0 = 0.99886 * b0 + white * 0.0555179;
      b1 = 0.99332 * b1 + white * 0.0750759;
      b2 = 0.96900 * b2 + white * 0.1538520;
      b3 = 0.86650 * b3 + white * 0.3104856;
      b4 = 0.55000 * b4 + white * 0.5329522;
      b5 = -0.7616 * b5 - white * 0.0168980;
      const pink = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.055;
      b6 = white * 0.115926;

      if (mode === 'rain') {
        data[i] = clamp(pink * 0.8 + white * 0.04, -1, 1);
      } else {
        // Gentle low-frequency wind gust modulation over exact 2 s period
        windLp = windLp * 0.985 + pink * 0.15;
        const phase = (i / length) * Math.PI * 2;
        const gust = 0.72 + 0.28 * Math.sin(phase);
        data[i] = clamp(windLp * 2.4 * gust, -1, 1);
      }
    }

    // Seamless head/tail loop crossfade over 50 ms so looping has zero click
    const fadeSamples = Math.min(Math.floor(sampleRate * 0.05), Math.floor(length / 4));
    for (let i = 0; i < fadeSamples; i++) {
      const alpha = i / fadeSamples;
      const tailIdx = length - fadeSamples + i;
      const blended = data[i] * alpha + data[tailIdx] * (1 - alpha);
      data[i] = blended;
      data[tailIdx] = blended;
    }

    this.proceduralBuffers.set(mode, buffer);
    return buffer;
  }

  private flushFadingWeatherImmediately(): void {
    if (this.fadingWeather.size === 0) return;
    for (const h of this.fadingWeather) {
      this.destroyWeatherHandle(h, true);
    }
    this.fadingWeather.clear();
  }

  private fadeOutActiveWeather(fadeDurationSec: number = this.weatherFadeSec): void {
    const handle = this.activeWeather;
    if (!handle) return;
    this.activeWeather = null;

    const ctx = this.ctx;
    const fadeSec = Math.max(0, fadeDurationSec);
    if (
      !ctx ||
      fadeSec <= 0 ||
      typeof handle.gain.gain.linearRampToValueAtTime !== 'function'
    ) {
      this.destroyWeatherHandle(handle, true);
      return;
    }

    const now = ctx.currentTime;
    const currentGain = Number.isFinite(handle.gain.gain.value) ? handle.gain.gain.value : 0;
    try {
      handle.gain.gain.cancelScheduledValues?.(now);
      handle.gain.gain.setValueAtTime?.(currentGain, now);
      handle.gain.gain.linearRampToValueAtTime(0, now + fadeSec);
      handle.source.stop(now + fadeSec);
      handle.stopScheduled = true;
    } catch {
      this.destroyWeatherHandle(handle, true);
      return;
    }

    const cleanup = () => {
      if (!this.fadingWeather.has(handle)) return;
      this.fadingWeather.delete(handle);
      this.destroyWeatherHandle(handle, false);
    };

    this.fadingWeather.add(handle);
    try {
      handle.source.onended = cleanup;
    } catch {
      // Ignore read-only mock property
    }
    const timer = this.scheduleTimer(cleanup, Math.ceil(fadeSec * 1000) + 25);
    if (timer && typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref();
    }
    handle.fadeTimer = timer;
  }

  private destroyWeatherHandle(handle: WeatherBedHandle, forceImmediateStop: boolean): void {
    if (handle.fadeTimer !== null) {
      this.cancelTimer(handle.fadeTimer);
      handle.fadeTimer = null;
    }
    if (forceImmediateStop || !handle.stopScheduled) {
      safeStopSource(handle.source);
    } else {
      try {
        handle.source.onended = null;
      } catch {
        // Ignore read-only mock property
      }
      safeDisconnect(handle.source);
    }
    safeDisconnect(handle.filter);
    safeDisconnect(handle.gain);
  }

  private stopAllWeatherImmediately(): void {
    if (this.activeWeather) {
      this.destroyWeatherHandle(this.activeWeather, true);
      this.activeWeather = null;
    }
    if (this.fadingWeather.size > 0) {
      for (const h of this.fadingWeather) {
        this.destroyWeatherHandle(h, true);
      }
      this.fadingWeather.clear();
    }
  }
}
