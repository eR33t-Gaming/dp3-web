/**
 * Clean Modern eR33t Loading Curtain & Shader Warmup Barrier (`loadingCurtain.ts`)
 *
 * Eliminates first-load grey-wall texture pop-in, double shadow bakes, and cold WebGPU/WebGL2
 * shader compilation hitches by coordinating 4 real loading stages behind a sleek curtain:
 *   1. `geometry` (0–25%):  BSP / .mat / .ent fetch, parse & collider build
 *   2. `assets`   (25–65%): PBR textures, 6-face skybox & `func_model` static map props
 *   3. `models`   (65–85%): `tris.iqm` skeletal athlete, single-atlas, `v_*.md3` viewmodel & audio
 *   4. `shaders`  (85–100%): `renderer.compileAsync()`, single shadow bake & hidden warmup frames
 *
 * Features:
 *   - Lobby pre-warm mode (`mode: 'prewarm'`) warms the default arena behind the menu so
 *     clicking `PLAY NOW` feels instant (or seamlessly promotes mid-load from current % -> 100%).
 *   - Generation-token cancellation guarantees rapid map switches never lift the wrong curtain.
 *   - Hard anti-hang safety cap (default `4500ms`) guarantees slow networks/GPUs never soft-lock.
 *   - Smooth `220ms` crossfade out with immediate `pointer-events: none` release.
 */

export type LoadingStageId = 'geometry' | 'assets' | 'models' | 'shaders';
export type LoadingCurtainMode = 'full' | 'prewarm';
export type LoadingCurtainPhase = 'idle' | 'loading' | 'fading' | 'ready';

export interface LoadingStageSpec {
  readonly id: LoadingStageId;
  readonly label: string;
  readonly startPct: number;
  readonly endPct: number;
}

export const LOADING_STAGES: readonly LoadingStageSpec[] = Object.freeze([
  { id: 'geometry', label: 'Loading arena geometry', startPct: 0, endPct: 25 },
  { id: 'assets', label: 'Streaming textures, sky & props', startPct: 25, endPct: 65 },
  { id: 'models', label: 'Preparing athletes, markers & audio', startPct: 65, endPct: 85 },
  { id: 'shaders', label: 'Warming up GPU shaders', startPct: 85, endPct: 100 },
]);

export const DEFAULT_WARMUP_MAX_WAIT_MS = 4500;
export const DEFAULT_SHADER_COMPILE_TIMEOUT_MS = 2000;
export const DEFAULT_WARMUP_FRAMES = 2;
export const DEFAULT_FADE_OUT_MS = 220;

export interface LoadingCurtainMeta {
  mapName: string;
  mapTitle?: string;
  modeLabel?: string;
  presetKey?: string;
  presetLabel?: string;
  isDemo?: boolean;
  demoName?: string;
}

export interface LoadingCurtainState {
  sessionId: number;
  phase: LoadingCurtainPhase;
  mode: LoadingCurtainMode;
  visible: boolean;
  fading: boolean;
  mapName: string;
  mapTitle: string;
  modeLabel: string;
  presetLabel: string;
  stage: LoadingStageId;
  stageLabel: string;
  detail: string;
  /** Strictly monotonic within a session (`0..100`). */
  progressPct: number;
  timedOut: boolean;
  elapsedMs: number;
}

export type StageProgressReporter = (fraction: number, detail?: string) => void;

export interface WarmupBarrierHooks {
  /** Mandatory Stage 1: fetch & parse BSP/materials/entities and attach world meshes. */
  loadGeometry: (report: StageProgressReporter) => Promise<void>;
  /** Stage 2 (runs concurrently with Stage 3): PBR textures, skybox, and `func_model` props. */
  loadAssets?: (report: StageProgressReporter) => Promise<void>;
  /** Stage 3 (runs concurrently with Stage 2): skeletal athlete, single-atlas, viewmodels, core audio. */
  loadModels?: (report: StageProgressReporter) => Promise<void>;
  /** Stage 4A: `renderer.compileAsync(scene, camera)` (gracefully skipped if unsupported/fails). */
  compileShaders?: () => Promise<void>;
  /** Stage 4B: single authoritative static shadow bake once textures & sky are settled. */
  bakeShadows?: () => void;
  /** Stage 4C: hidden frame render(s) behind the curtain to flush GPU uploads & pipeline binds. */
  renderWarmupFrame?: (frameIndex: number) => void;
}

export interface WarmupBarrierOptions {
  /** Hard wall-clock ceiling after geometry loads so slow networks never hang (default `4500ms`). */
  maxWaitMs?: number;
  /** Cap specifically on `compileShaders` so slow WebGL2 drivers never stall (default `2000ms`). */
  shaderCompileTimeoutMs?: number;
  /** Hidden render frames to flush GPU uploads before fading out (default `2`). */
  warmupFrames?: number;
  /** Curtain fade-out duration in ms (default `220ms`). */
  fadeOutMs?: number;
  /** Injectable clock for deterministic tests (default `performance.now`). */
  nowMs?: () => number;
}

export interface WarmupRunResult {
  sessionId: number;
  status: 'ready' | 'timed_out' | 'cancelled' | 'error';
  mapName: string;
  elapsedMs: number;
  assetsCompleted: boolean;
  modelsCompleted: boolean;
  shadersCompiled: boolean;
  warmupFramesRendered: number;
  error?: unknown;
}

const STAGE_BY_ID: Record<LoadingStageId, LoadingStageSpec> = {
  geometry: LOADING_STAGES[0],
  assets: LOADING_STAGES[1],
  models: LOADING_STAGES[2],
  shaders: LOADING_STAGES[3],
};

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/**
 * Maps a stage-local fraction (`0..1`) into overall curtain progress (`0..100`).
 */
export function computeStageProgressPct(stage: LoadingStageId, fraction: number): number {
  const spec = STAGE_BY_ID[stage];
  const f = clamp01(fraction);
  return Math.round((spec.startPct + (spec.endPct - spec.startPct) * f) * 10) / 10;
}

/**
 * Computes blended progress when Stage 2 (`assets`, 40% weight) and Stage 3 (`models`, 20% weight)
 * execute concurrently after Stage 1 (`geometry`, 25% base).
 */
export function computeParallelAssetModelPct(
  assetsFraction: number,
  modelsFraction: number,
): number {
  const a = clamp01(assetsFraction);
  const m = clamp01(modelsFraction);
  const pct = 25 + a * 40 + m * 20;
  return Math.round(pct * 10) / 10;
}

/**
 * Helper that turns an array of async texture/asset promises into a granular `(0..1)` progress stream.
 */
export async function trackPromiseListProgress<T>(
  promises: readonly Promise<T>[],
  onProgress?: (completed: number, total: number, fraction: number) => void,
): Promise<PromiseSettledResult<T>[]> {
  const total = promises.length;
  if (total === 0) {
    onProgress?.(0, 0, 1);
    return [];
  }
  let completed = 0;
  onProgress?.(0, total, 0);
  const wrapped = promises.map((p) =>
    Promise.resolve(p).then(
      (value): PromiseSettledResult<T> => {
        completed++;
        onProgress?.(completed, total, completed / total);
        return { status: 'fulfilled', value };
      },
      (reason): PromiseSettledResult<T> => {
        completed++;
        onProgress?.(completed, total, completed / total);
        return { status: 'rejected', reason };
      },
    ),
  );
  return Promise.all(wrapped);
}

interface RaceResult {
  completed: boolean;
  threw?: boolean;
}

function raceWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<RaceResult> {
  if (timeoutMs <= 0) {
    return Promise.resolve({ completed: false });
  }
  return new Promise<RaceResult>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ completed: false });
    }, timeoutMs);
    const maybeTimer = timer as unknown as { unref?: () => void };
    maybeTimer.unref?.();

    promise.then(
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ completed: true });
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ completed: false, threw: true });
      },
    );
  });
}

function warmCacheKey(mapName: string, presetKey?: string): string {
  return `${mapName.trim().toLowerCase()}::${(presetKey || 'default').trim().toLowerCase()}`;
}

/**
 * Pure, DOM-free Loading Barrier & Warmup State Machine.
 * Coordinates real 4-stage progress, cancellation on map switches, lobby pre-warm promotion,
 * warm-map tracking, shader compilation + warmup frames, and anti-hang timeout protection.
 */
export class LoadingBarrierController {
  private sessionSeq = 0;
  private activeSessionId = 0;
  private activeStartedAtMs = 0;
  private fadeTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly listeners = new Set<(state: Readonly<LoadingCurtainState>) => void>();
  private readonly warmMaps = new Set<string>();
  private readonly nowMs: () => number;
  private readonly defaultMaxWaitMs: number;
  private readonly defaultShaderTimeoutMs: number;
  private readonly defaultWarmupFrames: number;
  private readonly defaultFadeOutMs: number;

  private state: LoadingCurtainState = {
    sessionId: 0,
    phase: 'idle',
    mode: 'full',
    visible: false,
    fading: false,
    mapName: '',
    mapTitle: '',
    modeLabel: '',
    presetLabel: '',
    stage: 'geometry',
    stageLabel: STAGE_BY_ID.geometry.label,
    detail: '',
    progressPct: 0,
    timedOut: false,
    elapsedMs: 0,
  };

  constructor(options: WarmupBarrierOptions = {}) {
    this.nowMs = options.nowMs ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
    this.defaultMaxWaitMs = Math.max(250, options.maxWaitMs ?? DEFAULT_WARMUP_MAX_WAIT_MS);
    this.defaultShaderTimeoutMs = Math.max(
      150,
      options.shaderCompileTimeoutMs ?? DEFAULT_SHADER_COMPILE_TIMEOUT_MS,
    );
    this.defaultWarmupFrames = Math.max(0, Math.min(4, Math.floor(options.warmupFrames ?? DEFAULT_WARMUP_FRAMES)));
    this.defaultFadeOutMs = Math.max(0, options.fadeOutMs ?? DEFAULT_FADE_OUT_MS);
  }

  getState(): Readonly<LoadingCurtainState> {
    return this.state;
  }

  subscribe(listener: (state: Readonly<LoadingCurtainState>) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => {
      this.listeners.delete(listener);
    };
  }

  isMapWarm(mapName: string, presetKey?: string): boolean {
    if (!mapName) return false;
    return this.warmMaps.has(warmCacheKey(mapName, presetKey));
  }

  markMapWarm(mapName: string, presetKey?: string): void {
    if (!mapName) return;
    this.warmMaps.add(warmCacheKey(mapName, presetKey));
  }

  invalidateWarmCache(mapName?: string): void {
    if (!mapName) {
      this.warmMaps.clear();
      return;
    }
    const prefix = `${mapName.trim().toLowerCase()}::`;
    for (const key of this.warmMaps) {
      if (key.startsWith(prefix)) this.warmMaps.delete(key);
    }
  }

  /**
   * Seamlessly raises the full curtain at the CURRENT progress % if a lobby `'prewarm'`
   * session is still running when the player clicks `PLAY NOW`.
   * Returns `true` if a live session was promoted, or `false` if already warm/idle.
   */
  promotePrewarmToFull(metaPatch?: Partial<LoadingCurtainMeta>): boolean {
    if (this.state.phase !== 'loading' || this.state.mode !== 'prewarm') {
      return false;
    }
    this.state = {
      ...this.state,
      mode: 'full',
      visible: true,
      fading: false,
      modeLabel: metaPatch?.modeLabel ?? this.state.modeLabel,
      presetLabel: metaPatch?.presetLabel ?? this.state.presetLabel,
      mapTitle: metaPatch?.mapTitle ?? this.state.mapTitle,
    };
    this.emit();
    return true;
  }

  /**
   * Cancels any in-flight loading session immediately (e.g., player returned to lobby or switched map).
   */
  cancelActive(): void {
    this.activeSessionId = ++this.sessionSeq;
    this.clearFadeTimer();
    if (this.state.phase !== 'idle') {
      this.state = {
        ...this.state,
        sessionId: this.activeSessionId,
        phase: 'idle',
        visible: false,
        fading: false,
      };
      this.emit();
    }
  }

  /**
   * Executes the full 4-stage Loading & Shader Warmup Barrier cleanly.
   * Safe against rapid map switches (superseding session cancels old one), missing/failing
   * `compileAsync` (WebGL2 fallback), and slow network assets (`maxWaitMs` anti-hang ceiling).
   */
  async runWarmup(
    meta: LoadingCurtainMeta,
    hooks: WarmupBarrierHooks,
    mode: LoadingCurtainMode = 'full',
    overrides: Partial<WarmupBarrierOptions> = {},
  ): Promise<WarmupRunResult> {
    this.clearFadeTimer();
    const sessionId = ++this.sessionSeq;
    this.activeSessionId = sessionId;
    const startedAt = this.nowMs();
    this.activeStartedAtMs = startedAt;

    const maxWaitMs = Math.max(250, overrides.maxWaitMs ?? this.defaultMaxWaitMs);
    const shaderTimeoutMs = Math.max(150, overrides.shaderCompileTimeoutMs ?? this.defaultShaderTimeoutMs);
    const warmupFrames = Math.max(0, Math.min(4, Math.floor(overrides.warmupFrames ?? this.defaultWarmupFrames)));
    const fadeOutMs = Math.max(0, overrides.fadeOutMs ?? this.defaultFadeOutMs);

    const isStale = () => this.activeSessionId !== sessionId;
    const elapsed = () => Math.max(0, Math.round(this.nowMs() - startedAt));

    const displayTitle = (meta.mapTitle || meta.mapName || 'Arena').trim();
    const displayMode = meta.isDemo
      ? (meta.demoName ? `DEMO · ${meta.demoName}` : 'REPLAY DEMO')
      : (meta.modeLabel || '').trim();

    this.state = {
      sessionId,
      phase: 'loading',
      mode,
      visible: mode === 'full',
      fading: false,
      mapName: meta.mapName,
      mapTitle: displayTitle,
      modeLabel: displayMode,
      presetLabel: (meta.presetLabel || '').trim(),
      stage: 'geometry',
      stageLabel: STAGE_BY_ID.geometry.label,
      detail: '',
      progressPct: 0,
      timedOut: false,
      elapsedMs: 0,
    };
    this.emit();

    const updateProgress = (stage: LoadingStageId, pct: number, detail?: string) => {
      if (isStale()) return;
      const clamped = Math.max(this.state.progressPct, Math.min(100, Math.round(pct * 10) / 10));
      this.state = {
        ...this.state,
        stage,
        stageLabel: STAGE_BY_ID[stage].label,
        detail: detail !== undefined ? detail : this.state.detail,
        progressPct: clamped,
        elapsedMs: elapsed(),
      };
      this.emit();
    };

    // --- Stage 1: Mandatory Arena Geometry (BSP + Collider) ---
    try {
      await hooks.loadGeometry((frac, detail) => {
        updateProgress('geometry', computeStageProgressPct('geometry', frac), detail);
      });
    } catch (err) {
      if (isStale()) {
        return {
          sessionId,
          status: 'cancelled',
          mapName: meta.mapName,
          elapsedMs: elapsed(),
          assetsCompleted: false,
          modelsCompleted: false,
          shadersCompiled: false,
          warmupFramesRendered: 0,
        };
      }
      this.finishCurtain(sessionId, false, fadeOutMs);
      return {
        sessionId,
        status: 'error',
        mapName: meta.mapName,
        elapsedMs: elapsed(),
        assetsCompleted: false,
        modelsCompleted: false,
        shadersCompiled: false,
        warmupFramesRendered: 0,
        error: err,
      };
    }

    if (isStale()) {
      return {
        sessionId,
        status: 'cancelled',
        mapName: meta.mapName,
        elapsedMs: elapsed(),
        assetsCompleted: false,
        modelsCompleted: false,
        shadersCompiled: false,
        warmupFramesRendered: 0,
      };
    }

    updateProgress('geometry', 25);

    // Anti-hang budget starts after mandatory geometry completes so slow textures/shaders never soft-lock
    const postGeoDeadlineMs = this.nowMs() + maxWaitMs;
    const remainingBudgetMs = () => Math.max(0, postGeoDeadlineMs - this.nowMs());

    // --- Stages 2 & 3 (Concurrent): Textures/Sky/Props + Skeletal Athlete/Viewmodels/Audio ---
    let assetsFrac = hooks.loadAssets ? 0 : 1;
    let modelsFrac = hooks.loadModels ? 0 : 1;
    let assetsCompleted = !hooks.loadAssets;
    let modelsCompleted = !hooks.loadModels;
    let timedOut = false;

    const reportParallel = (preferredStage: 'assets' | 'models', detail?: string) => {
      const stage: LoadingStageId = assetsFrac < 1 ? 'assets' : preferredStage;
      updateProgress(stage, computeParallelAssetModelPct(assetsFrac, modelsFrac), detail);
    };

    if (hooks.loadAssets || hooks.loadModels) {
      updateProgress(hooks.loadAssets ? 'assets' : 'models', 26);

      const assetsPromise = hooks.loadAssets
        ? Promise.resolve()
            .then(() =>
              hooks.loadAssets!((frac, detail) => {
                assetsFrac = Math.max(assetsFrac, clamp01(frac));
                reportParallel('assets', detail);
              }),
            )
            .then(() => {
              assetsFrac = 1;
              assetsCompleted = true;
              reportParallel('models');
            })
        : Promise.resolve();

      const modelsPromise = hooks.loadModels
        ? Promise.resolve()
            .then(() =>
              hooks.loadModels!((frac, detail) => {
                modelsFrac = Math.max(modelsFrac, clamp01(frac));
                reportParallel('models', detail);
              }),
            )
            .then(() => {
              modelsFrac = 1;
              modelsCompleted = true;
              reportParallel('assets');
            })
        : Promise.resolve();

      // Reserve a slice of budget for shader compile + shadow bake so we don't starve Stage 4
      const assetBudgetMs = Math.max(100, remainingBudgetMs() - Math.min(600, maxWaitMs * 0.2));
      const parallelRace = await raceWithTimeout(
        Promise.allSettled([assetsPromise, modelsPromise]),
        assetBudgetMs,
      );
      if (!parallelRace.completed) {
        timedOut = true;
      }
    }

    if (isStale()) {
      return {
        sessionId,
        status: 'cancelled',
        mapName: meta.mapName,
        elapsedMs: elapsed(),
        assetsCompleted,
        modelsCompleted,
        shadersCompiled: false,
        warmupFramesRendered: 0,
      };
    }

    // --- Stage 4: GPU Shader Warmup (`compileAsync`) + Single Shadow Bake + Hidden Warmup Frames ---
    updateProgress('shaders', 86, 'Compiling pipelines');

    let shadersCompiled = false;
    if (hooks.compileShaders) {
      const compileBudget = Math.min(shaderTimeoutMs, Math.max(150, remainingBudgetMs()));
      const compileRace = await raceWithTimeout(
        Promise.resolve().then(() => hooks.compileShaders!()),
        compileBudget,
      );
      shadersCompiled = compileRace.completed;
      if (!compileRace.completed && !compileRace.threw) {
        timedOut = true;
      }
    } else {
      shadersCompiled = true;
    }

    if (isStale()) {
      return {
        sessionId,
        status: 'cancelled',
        mapName: meta.mapName,
        elapsedMs: elapsed(),
        assetsCompleted,
        modelsCompleted,
        shadersCompiled,
        warmupFramesRendered: 0,
      };
    }

    updateProgress('shaders', 93, 'Baking shadows');
    if (hooks.bakeShadows) {
      try {
        hooks.bakeShadows();
      } catch {
        // Never trap curtain on a non-fatal shadow bake error
      }
    }

    let warmupFramesRendered = 0;
    if (hooks.renderWarmupFrame && warmupFrames > 0) {
      for (let i = 0; i < warmupFrames; i++) {
        if (isStale()) {
          return {
            sessionId,
            status: 'cancelled',
            mapName: meta.mapName,
            elapsedMs: elapsed(),
            assetsCompleted,
            modelsCompleted,
            shadersCompiled,
            warmupFramesRendered,
          };
        }
        try {
          hooks.renderWarmupFrame(i);
          warmupFramesRendered++;
        } catch {
          break;
        }
        const framePct = 94 + ((i + 1) / warmupFrames) * 6;
        updateProgress('shaders', framePct, 'Ready');
      }
    }

    if (isStale()) {
      return {
        sessionId,
        status: 'cancelled',
        mapName: meta.mapName,
        elapsedMs: elapsed(),
        assetsCompleted,
        modelsCompleted,
        shadersCompiled,
        warmupFramesRendered,
      };
    }

    updateProgress('shaders', 100, timedOut ? 'Continuing background stream' : 'Ready');
    if (!timedOut && assetsCompleted && modelsCompleted) {
      this.markMapWarm(meta.mapName, meta.presetKey);
    }

    this.finishCurtain(sessionId, timedOut, fadeOutMs);

    return {
      sessionId,
      status: timedOut ? 'timed_out' : 'ready',
      mapName: meta.mapName,
      elapsedMs: elapsed(),
      assetsCompleted,
      modelsCompleted,
      shadersCompiled,
      warmupFramesRendered,
    };
  }

  dispose(): void {
    this.clearFadeTimer();
    this.listeners.clear();
  }

  private clearFadeTimer(): void {
    if (this.fadeTimer !== null) {
      clearTimeout(this.fadeTimer);
      this.fadeTimer = null;
    }
  }

  private finishCurtain(sessionId: number, timedOut: boolean, fadeOutMs: number): void {
    if (this.activeSessionId !== sessionId) return;
    const shouldFade = this.state.visible && fadeOutMs > 0;
    this.state = {
      ...this.state,
      phase: shouldFade ? 'fading' : 'ready',
      visible: shouldFade,
      fading: shouldFade,
      progressPct: 100,
      timedOut,
      elapsedMs: Math.max(0, Math.round(this.nowMs() - this.activeStartedAtMs)),
    };
    this.emit();

    if (shouldFade) {
      this.clearFadeTimer();
      this.fadeTimer = setTimeout(() => {
        this.fadeTimer = null;
        if (this.activeSessionId !== sessionId) return;
        this.state = {
          ...this.state,
          phase: 'ready',
          visible: false,
          fading: false,
        };
        this.emit();
      }, fadeOutMs);
      const maybeTimer = this.fadeTimer as unknown as { unref?: () => void };
      maybeTimer.unref?.();
    }
  }

  private emit(): void {
    for (const fn of this.listeners) {
      fn(this.state);
    }
  }
}

const CURTAIN_STYLE_ID = 'dp3-loading-curtain-style';
const CURTAIN_ROOT_ID = 'dp3-loading-curtain';

const CURTAIN_CSS = `
#${CURTAIN_ROOT_ID} {
  position: fixed;
  inset: 0;
  z-index: 90;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background:
    radial-gradient(circle at 50% 42%, rgba(57, 211, 83, 0.11) 0%, rgba(8, 11, 15, 0.94) 60%),
    var(--bg, #080b0f);
  backdrop-filter: blur(12px);
  color: var(--text, #eef3f8);
  font-family: var(--font-sans, 'Inter', system-ui, sans-serif);
  opacity: 1;
  transition: opacity 220ms cubic-bezier(0.22, 1, 0.36, 1);
  pointer-events: auto;
}
#${CURTAIN_ROOT_ID}.hidden {
  display: none !important;
  pointer-events: none;
}
#${CURTAIN_ROOT_ID}.fading {
  opacity: 0;
  pointer-events: none;
}
.dp3-load-card {
  width: min(460px, 100%);
  padding: 28px 30px 26px;
  border-radius: 14px;
  background: rgba(13, 18, 26, 0.88);
  border: 1px solid rgba(255, 255, 255, 0.11);
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.58);
}
.dp3-load-kicker {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-family: var(--font-mono, 'JetBrains Mono', ui-monospace, monospace);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  color: var(--signal, #39d353);
  margin-bottom: 8px;
}
.dp3-load-mode {
  padding: 2px 8px;
  border-radius: 999px;
  background: rgba(57, 211, 83, 0.14);
  border: 1px solid rgba(57, 211, 83, 0.35);
  color: #b7ffbe;
  font-size: 10px;
  letter-spacing: 0.08em;
}
.dp3-load-title {
  margin: 0 0 18px;
  font-size: clamp(22px, 3vw, 28px);
  font-weight: 800;
  letter-spacing: -0.02em;
  line-height: 1.15;
  color: #f4f8fc;
}
.dp3-load-track {
  position: relative;
  width: 100%;
  height: 5px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.09);
  overflow: hidden;
  margin-bottom: 12px;
}
.dp3-load-fill {
  height: 100%;
  width: 0%;
  border-radius: 999px;
  background: linear-gradient(90deg, #28a745 0%, var(--signal, #39d353) 75%, #8eff9e 100%);
  box-shadow: 0 0 14px rgba(57, 211, 83, 0.55);
  transition: width 120ms ease-out;
}
.dp3-load-foot {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  font-family: var(--font-mono, 'JetBrains Mono', ui-monospace, monospace);
  font-size: 12px;
  color: var(--muted, #8b98a8);
  font-variant-numeric: tabular-nums;
}
.dp3-load-stage {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dp3-load-pct {
  font-weight: 700;
  color: #dce6f2;
  flex-shrink: 0;
}
@media (prefers-reduced-motion: reduce) {
  #${CURTAIN_ROOT_ID},
  .dp3-load-fill {
    transition: none !important;
  }
}
`;

/**
 * Self-contained Clean Modern eR33t Loading Curtain DOM Overlay.
 * Subscribes directly to `LoadingBarrierController` with dirty-checked DOM writes.
 */
export class LoadingCurtainOverlay {
  readonly root: HTMLDivElement;
  private readonly titleEl: HTMLHeadingElement;
  private readonly modeEl: HTMLSpanElement;
  private readonly fillEl: HTMLDivElement;
  private readonly stageEl: HTMLSpanElement;
  private readonly pctEl: HTMLSpanElement;
  private readonly unsub: () => void;

  private lastTitle = '';
  private lastMode = '';
  private lastStageText = '';
  private lastPctInt = -1;
  private lastVisible: boolean | null = null;
  private lastFading: boolean | null = null;

  constructor(
    readonly controller: LoadingBarrierController,
    parent: HTMLElement = document.body,
  ) {
    if (!document.getElementById(CURTAIN_STYLE_ID)) {
      const style = document.createElement('style');
      style.id = CURTAIN_STYLE_ID;
      style.textContent = CURTAIN_CSS;
      document.head.appendChild(style);
    }

    const existing = document.getElementById(CURTAIN_ROOT_ID);
    if (existing) existing.remove();

    this.root = document.createElement('div');
    this.root.id = CURTAIN_ROOT_ID;
    this.root.className = 'hidden';
    this.root.setAttribute('role', 'status');
    this.root.setAttribute('aria-live', 'polite');

    const card = document.createElement('div');
    card.className = 'dp3-load-card';

    const kicker = document.createElement('div');
    kicker.className = 'dp3-load-kicker';
    const brand = document.createElement('span');
    brand.textContent = 'eR33t GAMING · DP3: REPAINTED';
    this.modeEl = document.createElement('span');
    this.modeEl.className = 'dp3-load-mode hidden';
    kicker.append(brand, this.modeEl);

    this.titleEl = document.createElement('h2');
    this.titleEl.className = 'dp3-load-title';
    this.titleEl.textContent = 'Loading Arena';

    const track = document.createElement('div');
    track.className = 'dp3-load-track';
    this.fillEl = document.createElement('div');
    this.fillEl.className = 'dp3-load-fill';
    track.appendChild(this.fillEl);

    const foot = document.createElement('div');
    foot.className = 'dp3-load-foot';
    this.stageEl = document.createElement('span');
    this.stageEl.className = 'dp3-load-stage';
    this.pctEl = document.createElement('span');
    this.pctEl.className = 'dp3-load-pct';
    this.pctEl.textContent = '0%';
    foot.append(this.stageEl, this.pctEl);

    card.append(kicker, this.titleEl, track, foot);
    this.root.appendChild(card);
    parent.appendChild(this.root);

    this.unsub = this.controller.subscribe((s) => this.render(s));
  }

  private render(state: Readonly<LoadingCurtainState>): void {
    const show = state.visible;
    if (show !== this.lastVisible) {
      this.lastVisible = show;
      this.root.classList.toggle('hidden', !show);
    }
    if (state.fading !== this.lastFading) {
      this.lastFading = state.fading;
      this.root.classList.toggle('fading', state.fading);
    }

    const title = state.mapTitle || state.mapName || 'Loading Arena';
    if (title !== this.lastTitle) {
      this.lastTitle = title;
      this.titleEl.textContent = title;
    }

    const modeBadge = state.modeLabel;
    if (modeBadge !== this.lastMode) {
      this.lastMode = modeBadge;
      this.modeEl.textContent = modeBadge;
      this.modeEl.classList.toggle('hidden', !modeBadge);
    }

    const stageText = state.detail ? `${state.stageLabel} · ${state.detail}` : state.stageLabel;
    if (stageText !== this.lastStageText) {
      this.lastStageText = stageText;
      this.stageEl.textContent = stageText;
    }

    const pctInt = Math.max(0, Math.min(100, Math.round(state.progressPct)));
    if (pctInt !== this.lastPctInt) {
      this.lastPctInt = pctInt;
      this.fillEl.style.width = `${pctInt}%`;
      this.pctEl.textContent = `${pctInt}%`;
    }
  }

  dispose(): void {
    this.unsub();
    this.root.remove();
  }
}
