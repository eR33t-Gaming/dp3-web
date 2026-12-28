/**
 * Refresh-Rate Inclusive Display Pacing & Frametime Telemetry (`displayPacing.ts`)
 *
 * Keeps DP3-Web silky and welcoming across ALL displays & GPUs:
 *   - Everyday 60 Hz / 75 Hz / 100 Hz monitors & laptops (WebGPU or WebGL2)
 *   - Mainstream high-refresh 120 Hz+ (MacBook ProMotion, 4K120 OLED, 144/165 Hz)
 *   - High-end competitive desktop rigs (locked 180 Hz RX 6700 XT, 240–360 Hz esports)
 *
 * Guarantees:
 *   - Zero per-frame heap allocations in hot-loop methods (`pushSample`, `draw`, `update`).
 *   - Healthy 60 Hz (`16.67ms`) and 100 Hz (`10.0ms`) displays NEVER trigger false red/amber
 *     stutter warnings; spikes are classified strictly relative to the user's detected native Hz.
 *   - Clean `60 Hz / 120 Hz / 240 Hz` reference guide lines with `24 ms` headroom above 60 Hz.
 */

export type QualityPresetId = 'esports' | 'ultra' | 'raw';
export type RenderBackendLabel = 'WebGPU' | 'WebGL2';
export type FramePacingSeverity = 'smooth' | 'warn' | 'stutter';

/** Standard monitor refresh rates snapped cleanly from observed rAF cadence. */
export const STANDARD_REFRESH_RATES = [60, 75, 100, 120, 144, 165, 180, 240, 360] as const;
export type StandardRefreshRate = (typeof STANDARD_REFRESH_RATES)[number];

/** Inclusive, jargon-free user-facing labels preserving internal `'raw' | 'esports' | 'ultra'` keys. */
export const PRESET_DISPLAY_LABELS: Readonly<Record<QualityPresetId, string>> = Object.freeze({
  raw: 'Low (Max FPS)',
  esports: 'Balanced (Esports)',
  ultra: 'Ultra',
});

export interface SparklineGuideSpec {
  readonly hz: number;
  readonly ms: number;
  readonly label: string;
  readonly stroke: string;
  readonly labelColor: string;
  readonly place: 'above' | 'below';
}

/** Clean universal sparkline reference lines: 60 Hz · 120 Hz · 240 Hz. */
export const SPARKLINE_GUIDE_LINES: readonly SparklineGuideSpec[] = Object.freeze([
  {
    hz: 60,
    ms: 1000 / 60,
    label: '60Hz',
    stroke: 'rgba(148, 163, 184, 0.34)',
    labelColor: 'rgba(203, 213, 225, 0.84)',
    place: 'above',
  },
  {
    hz: 120,
    ms: 1000 / 120,
    label: '120Hz',
    stroke: 'rgba(57, 211, 83, 0.44)',
    labelColor: 'rgba(110, 240, 134, 0.92)',
    place: 'above',
  },
  {
    hz: 240,
    ms: 1000 / 240,
    label: '240Hz',
    stroke: 'rgba(56, 189, 248, 0.34)',
    labelColor: 'rgba(125, 211, 252, 0.88)',
    place: 'below',
  },
]);

/** Default top ceiling of the sparkline in ms (gives 60 Hz 16.67ms comfortable headroom!). */
export const SPARKLINE_MAX_MS = 24;

/** Default opt-in setting: keep the engineering frametime graph hidden until toggled (`[F4]`). */
export const DEFAULT_SHOW_FRAMETIME_GRAPH = false;

/**
 * Formats the compact HUD mode tag cleanly for any preset + optional GTAO + detected Hz.
 * Examples: `"Balanced (Esports)"`, `"Ultra + GTAO"`, `"Low (Max FPS)"`.
 */
export function formatPresetLabel(preset: QualityPresetId, gtaoEnabled = false): string {
  if (preset === 'ultra' && gtaoEnabled) return 'Ultra + GTAO';
  return PRESET_DISPLAY_LABELS[preset];
}

/**
 * Formats the top-left performance chip honestly for any monitor (60 Hz to 360 Hz) & backend.
 */
export function formatPerfChipText(
  backend: RenderBackendLabel,
  fps: number,
  low1PctFps: number,
  p99Ms: number,
  nativeHz?: number,
): string {
  const fpsStr = Number.isFinite(fps) && fps > 0 ? String(Math.round(fps)) : '--';
  const lowStr = Number.isFinite(low1PctFps) && low1PctFps > 0 ? String(Math.round(low1PctFps)) : '--';
  const p99Str = Number.isFinite(p99Ms) && p99Ms > 0 ? p99Ms.toFixed(1) : '--.-';
  const hzSuffix = Number.isFinite(nativeHz) && (nativeHz as number) >= 30 ? `/${Math.round(nativeHz as number)}Hz` : '';
  return `${backend} • ${fpsStr} FPS${hzSuffix} • 1%L ${lowStr} • p99 ${p99Str}ms`;
}

/**
 * Snaps a raw measured refresh rate (in Hz) to the nearest standard display refresh rate
 * while clamping extreme outliers to `[60, 360]`.
 */
export function snapRefreshRateHz(rawHz: number): StandardRefreshRate {
  if (!Number.isFinite(rawHz) || rawHz <= 0) return 60;
  let best: StandardRefreshRate = 60;
  let bestDist = Infinity;
  for (let i = 0; i < STANDARD_REFRESH_RATES.length; i++) {
    const candidate = STANDARD_REFRESH_RATES[i];
    // Relative log-like distance keeps 60 vs 75 and 144 vs 165 vs 180 cleanly separated
    const dist = Math.abs(rawHz - candidate) / candidate;
    if (dist < bestDist) {
      bestDist = dist;
      best = candidate;
    }
  }
  return best;
}

/**
 * Classifies a single frame's duration relative to the player's own native display budget.
 * - Healthy 60 Hz (`16.67ms`), 100 Hz (`10.0ms`), 120 Hz (`8.33ms`), 180 Hz (`5.56ms`) -> `'smooth'`!
 * - Minor drop (`> 1.25x` native budget, min +2.0ms tolerance for sub-ms OS jitter) -> `'warn'`
 * - Hard hitch (`> 1.55x` native budget, min +4.0ms tolerance) -> `'stutter'`
 */
export function classifyFramePacing(frameMs: number, nativeHz: number): FramePacingSeverity {
  if (!Number.isFinite(frameMs) || frameMs <= 0) return 'smooth';
  const safeHz = Number.isFinite(nativeHz) && nativeHz >= 30 ? nativeHz : 60;
  const budgetMs = 1000 / safeHz;
  const warnThreshold = Math.max(budgetMs * 1.25, budgetMs + 2.0);
  const stutterThreshold = Math.max(budgetMs * 1.55, budgetMs + 4.0);
  if (frameMs > stutterThreshold) return 'stutter';
  if (frameMs > warnThreshold) return 'warn';
  return 'smooth';
}

/**
 * Classifies rolling `p99` frame-time health relative to the user's own display budget.
 */
export function classifyP99Pacing(p99Ms: number, nativeHz: number): FramePacingSeverity {
  if (!Number.isFinite(p99Ms) || p99Ms <= 0) return 'smooth';
  const safeHz = Number.isFinite(nativeHz) && nativeHz >= 30 ? nativeHz : 60;
  const budgetMs = 1000 / safeHz;
  const warnThreshold = Math.max(budgetMs * 1.15, budgetMs + 1.4);
  const stutterThreshold = Math.max(budgetMs * 1.45, budgetMs + 3.2);
  if (p99Ms > stutterThreshold) return 'stutter';
  if (p99Ms > warnThreshold) return 'warn';
  return 'smooth';
}

/**
 * Zero-allocation rolling display refresh-rate detector.
 * Samples valid `rAF` intervals (`1.5ms..100ms`), takes the median to reject alt-tab/GC spikes,
 * and applies hysteresis so the reported native Hz never flickers between neighboring rates.
 */
export class DisplayHzDetector {
  private readonly samples = new Float32Array(64);
  private readonly scratch = new Float32Array(64);
  private writeIdx = 0;
  private filled = 0;
  private sampleCounter = 0;
  private detectedHz: StandardRefreshRate;
  private pendingHz: StandardRefreshRate | null = null;
  private pendingStreak = 0;

  constructor(initialHz: StandardRefreshRate = 60) {
    this.detectedHz = initialHz;
  }

  get hz(): StandardRefreshRate {
    return this.detectedHz;
  }

  get budgetMs(): number {
    return 1000 / this.detectedHz;
  }

  /**
   * Pushes one raw `requestAnimationFrame` delta in milliseconds.
   * Re-evaluates median cadence every 16 frames (zero heap allocations).
   */
  pushFrameMs(rawFrameMs: number): StandardRefreshRate {
    if (!Number.isFinite(rawFrameMs) || rawFrameMs < 1.5 || rawFrameMs > 100) {
      return this.detectedHz;
    }
    this.samples[this.writeIdx] = rawFrameMs;
    this.writeIdx = (this.writeIdx + 1) & 63;
    if (this.filled < 64) this.filled++;
    this.sampleCounter++;

    if (this.filled >= 16 && (this.sampleCounter & 15) === 0) {
      const n = this.filled;
      for (let i = 0; i < n; i++) {
        this.scratch[i] = this.samples[i];
      }
      // Insertion sort on <= 64 floats (in-place, zero allocations)
      for (let i = 1; i < n; i++) {
        const key = this.scratch[i];
        let j = i - 1;
        while (j >= 0 && this.scratch[j] > key) {
          this.scratch[j + 1] = this.scratch[j];
          j--;
        }
        this.scratch[j + 1] = key;
      }
      // Use the 35th percentile rather than mean so brief GPU hiccups never pull a 180Hz monitor down
      const p35Ms = this.scratch[Math.floor(n * 0.35)];
      if (p35Ms > 0) {
        const snapped = snapRefreshRateHz(1000 / p35Ms);
        if (snapped === this.detectedHz) {
          this.pendingHz = null;
          this.pendingStreak = 0;
        } else if (this.filled <= 24) {
          // Fast initial lock within the first ~0.25-0.4s after startup
          this.detectedHz = snapped;
          this.pendingHz = null;
          this.pendingStreak = 0;
        } else if (this.pendingHz === snapped) {
          this.pendingStreak++;
          if (this.pendingStreak >= 2) {
            this.detectedHz = snapped;
            this.pendingHz = null;
            this.pendingStreak = 0;
          }
        } else {
          this.pendingHz = snapped;
          this.pendingStreak = 1;
        }
      }
    }

    return this.detectedHz;
  }

  reset(initialHz: StandardRefreshRate = 60): void {
    this.writeIdx = 0;
    this.filled = 0;
    this.sampleCounter = 0;
    this.detectedHz = initialHz;
    this.pendingHz = null;
    this.pendingStreak = 0;
  }
}

export interface FixedStepPlan {
  steps: number;
  nextAccumulatorSec: number;
  alpha: number;
}

/**
 * Pure fixed-timestep accumulator planner for 64 Hz client simulation across 30–360 Hz displays.
 * Caps per-frame dt to `maxFrameDtSec` (default `0.05s` = max 3 substeps) so a slow laptop hitch
 * never spirals out of control, while delivering identical 64 ticks/sec on 60 Hz, 100 Hz, 180 Hz, and 360 Hz.
 */
export function planFixedSubsteps(
  accumulatorSec: number,
  rawDtSec: number,
  simDtSec: number,
  maxFrameDtSec = 0.05,
  maxSubsteps = 3,
): FixedStepPlan {
  const clampedDt = Number.isFinite(rawDtSec)
    ? Math.max(0, Math.min(maxFrameDtSec, rawDtSec))
    : 0;
  let acc = (Number.isFinite(accumulatorSec) && accumulatorSec > 0 ? accumulatorSec : 0) + clampedDt;
  let steps = 0;
  while (acc >= simDtSec && steps < maxSubsteps) {
    acc -= simDtSec;
    steps++;
  }
  if (steps === maxSubsteps && acc >= simDtSec) {
    // Drop excess backlog after a long tab switch / GC freeze so player doesn't teleport
    acc = simDtSec * 0.999;
  }
  const alpha = simDtSec > 0 ? Math.max(0, Math.min(1, acc / simDtSec)) : 0;
  return { steps, nextAccumulatorSec: acc, alpha };
}

export interface EdgeLatchedSubstepInputs {
  jumpLatched: boolean;
  fireLatched: boolean;
  grenadeLatched: boolean;
  smokeLatched: boolean;
}

/**
 * Consumes edge-triggered input latches strictly on the FIRST physics substep of a multi-tick frame
 * (critical on 60 Hz displays where ~1 out of 15 frames runs 2 fixed 64 Hz ticks — prevents
 * double-triggering grenades, smoke, or single-click jumps/shots!).
 */
export function consumeSubstepEdgeLatches(
  latches: EdgeLatchedSubstepInputs,
  substepIndex: number,
): EdgeLatchedSubstepInputs {
  if (substepIndex > 0) {
    return {
      jumpLatched: false,
      fireLatched: false,
      grenadeLatched: false,
      smokeLatched: false,
    };
  }
  const out: EdgeLatchedSubstepInputs = {
    jumpLatched: latches.jumpLatched,
    fireLatched: latches.fireLatched,
    grenadeLatched: latches.grenadeLatched,
    smokeLatched: latches.smokeLatched,
  };
  latches.jumpLatched = false;
  latches.fireLatched = false;
  latches.grenadeLatched = false;
  latches.smokeLatched = false;
  return out;
}

/**
 * Gentle, non-intrusive performance advisor for struggling laptops/iGPUs on `ultra` (or `esports`).
 * Never auto-overrides the user's chosen preset — only returns a one-time suggestion tip when
 * sustained FPS falls below 72% of native Hz (or < 45 FPS) for >= 4 continuous seconds.
 */
export class LowFpsAdvisor {
  private strugglingSec = 0;
  private suggested = false;

  update(
    dtSec: number,
    rollingFps: number,
    nativeHz: number,
    preset: QualityPresetId,
  ): string | null {
    if (this.suggested || preset === 'raw') return null;
    if (!Number.isFinite(dtSec) || dtSec <= 0 || !Number.isFinite(rollingFps) || rollingFps <= 0) {
      return null;
    }
    const safeHz = Number.isFinite(nativeHz) && nativeHz >= 30 ? nativeHz : 60;
    const minHealthyFps = Math.min(safeHz * 0.72, 90);
    if (rollingFps < minHealthyFps || rollingFps < 45) {
      this.strugglingSec += Math.min(dtSec, 0.25);
      if (this.strugglingSec >= 4.0) {
        this.suggested = true;
        return preset === 'ultra'
          ? 'Tip: Press F2 to switch to Balanced (Esports) for smoother FPS'
          : 'Tip: Press F2 to switch to Low (Max FPS) for smoother FPS';
      }
    } else {
      this.strugglingSec = Math.max(0, this.strugglingSec - dtSec * 0.5);
    }
    return null;
  }

  reset(): void {
    this.strugglingSec = 0;
    this.suggested = false;
  }
}

/**
 * Drop-in zero-allocation replacement for `FrameTimeSparkline` in `main.ts`.
 * Uses universal `60 Hz / 120 Hz / 240 Hz` guides (`maxMs = 24`) and colors stutters & `p99`
 * strictly relative to the player's own detected native refresh rate!
 */
export class AdaptiveFrameTimeSparkline {
  private readonly ctx: CanvasRenderingContext2D;
  private readonly bgCanvas: HTMLCanvasElement;
  private readonly fillGrad: CanvasGradient;
  private readonly w = 248;
  private readonly h = 56;
  private readonly topPad = 10;
  private readonly botPad = 3;
  private readonly plotH = 43;
  private readonly maxMs = SPARKLINE_MAX_MS;
  private readonly invMaxMs = 1 / SPARKLINE_MAX_MS;
  private readonly plotSamples = 160;

  constructor(private readonly canvas: HTMLCanvasElement) {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(this.w * dpr);
    canvas.height = Math.round(this.h * dpr);
    this.ctx = canvas.getContext('2d')!;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Pre-bake dark background + sqrt-scaled 60Hz / 120Hz / 240Hz guides ONCE!
    this.bgCanvas = document.createElement('canvas');
    this.bgCanvas.width = canvas.width;
    this.bgCanvas.height = canvas.height;
    const bctx = this.bgCanvas.getContext('2d')!;
    bctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const bgGrad = bctx.createLinearGradient(0, 0, 0, this.h);
    bgGrad.addColorStop(0, 'rgba(13, 19, 28, 0.96)');
    bgGrad.addColorStop(1, 'rgba(7, 11, 16, 0.96)');
    bctx.fillStyle = bgGrad;
    bctx.fillRect(0, 0, this.w, this.h);

    for (let i = 0; i < SPARKLINE_GUIDE_LINES.length; i++) {
      const g = SPARKLINE_GUIDE_LINES[i];
      const y = Math.round(this.msToY(g.ms)) + 0.5;
      bctx.strokeStyle = g.stroke;
      bctx.lineWidth = 1;
      bctx.beginPath();
      bctx.moveTo(0, y);
      bctx.lineTo(this.w, y);
      bctx.stroke();

      bctx.fillStyle = g.labelColor;
      bctx.font = '700 8px "JetBrains Mono", ui-monospace, monospace';
      bctx.textAlign = 'right';
      if (g.place === 'above') {
        bctx.textBaseline = 'bottom';
        bctx.fillText(g.label, this.w - 3, y - 1.5);
      } else {
        bctx.textBaseline = 'top';
        bctx.fillText(g.label, this.w - 3, y + 2);
      }
    }

    this.fillGrad = this.ctx.createLinearGradient(0, this.topPad, 0, this.h);
    this.fillGrad.addColorStop(0, 'rgba(57, 211, 83, 0.34)');
    this.fillGrad.addColorStop(1, 'rgba(57, 211, 83, 0.03)');
  }

  private msToY(ms: number): number {
    const clamped = ms > this.maxMs ? this.maxMs : ms < 0 ? 0 : ms;
    return this.h - this.botPad - Math.sqrt(clamped * this.invMaxMs) * this.plotH;
  }

  draw(
    ring: Float32Array,
    ringIdx: number,
    filled: number,
    p99Ms: number,
    nativeHz = 60,
  ): void {
    const ctx = this.ctx;
    ctx.drawImage(this.bgCanvas, 0, 0, this.w, this.h);
    if (filled < 2) return;

    const count = filled < this.plotSamples ? filled : this.plotSamples;
    const startOffset = (ringIdx - count + 256) & 255;
    const xStep = this.w / (this.plotSamples - 1);
    const xOrigin = this.w - (count - 1) * xStep;

    ctx.beginPath();
    ctx.moveTo(xOrigin, this.h - this.botPad);
    for (let i = 0; i < count; i++) {
      const ms = ring[(startOffset + i) & 255];
      const x = xOrigin + i * xStep;
      const y = this.msToY(ms);
      ctx.lineTo(x, y);
    }
    ctx.lineTo(this.w, this.h - this.botPad);
    ctx.closePath();
    ctx.fillStyle = this.fillGrad;
    ctx.fill();

    ctx.beginPath();
    for (let i = 0; i < count; i++) {
      const ms = ring[(startOffset + i) & 255];
      const x = xOrigin + i * xStep;
      const y = this.msToY(ms);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = '#39d353';
    ctx.lineWidth = 1.4;
    ctx.stroke();

    // Highlight ONLY real stutters relative to the player's own native monitor Hz!
    for (let i = 0; i < count; i++) {
      const ms = ring[(startOffset + i) & 255];
      const sev = classifyFramePacing(ms, nativeHz);
      if (sev === 'smooth') continue;
      const x = xOrigin + i * xStep;
      const y = this.msToY(ms);
      ctx.fillStyle = sev === 'stutter' ? 'rgba(255, 79, 94, 0.9)' : 'rgba(251, 191, 36, 0.85)';
      ctx.fillRect(x - 0.75, y, 1.5, this.h - this.botPad - y);
    }

    if (p99Ms > 0.2) {
      const p99Y = Math.round(this.msToY(p99Ms)) + 0.5;
      const p99Sev = classifyP99Pacing(p99Ms, nativeHz);
      ctx.strokeStyle =
        p99Sev === 'smooth'
          ? 'rgba(57, 211, 83, 0.52)'
          : p99Sev === 'warn'
            ? 'rgba(251, 191, 36, 0.65)'
            : 'rgba(255, 79, 94, 0.75)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, p99Y);
      ctx.lineTo(this.w - 34, p99Y);
      ctx.stroke();
    }
  }
}
