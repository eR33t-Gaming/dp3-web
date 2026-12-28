import type { CvarRegistry } from './cvarRegistry.js';

export type CrosshairStyleId = 0 | 1 | 2 | 3 | 4 | 5;

export const CROSSHAIR_STYLE_NAMES: Readonly<Record<CrosshairStyleId, string>> = Object.freeze({
  0: 'Off',
  1: 'Classic DP2 Dot',
  2: 'Crisp 4-Arm Cross',
  3: 'Spread-Free T-Cross',
  4: 'Circle + Center Dot',
  5: 'Classic DP2 Chevron/Bracket',
});

export const CROSSHAIR_CVAR_NAMES = Object.freeze([
  'cl_crosshair_style',
  'cl_crosshair_color',
  'cl_crosshair_size',
  'cl_crosshair_gap',
  'cl_crosshair_thickness',
  'cl_crosshair_dot',
  'cl_crosshair_outline',
] as const);

export interface CrosshairConfig {
  style: CrosshairStyleId;
  color: string;
  size: number;
  gap: number;
  thickness: number;
  dot: boolean;
  outline: boolean;
}

export const DEFAULT_CROSSHAIR_CONFIG: Readonly<CrosshairConfig> = Object.freeze({
  style: 2,
  color: '#39ff88',
  size: 8,
  gap: 4,
  thickness: 2,
  dot: true,
  outline: true,
});

export type CrosshairDrawOp =
  | {
      kind: 'rect';
      x: number;
      y: number;
      w: number;
      h: number;
      fill: string;
      outline: boolean;
    }
  | {
      kind: 'circle';
      cx: number;
      cy: number;
      radius: number;
      lineWidth: number;
      stroke: string;
      outline: boolean;
    }
  | {
      kind: 'polyline';
      points: readonly [number, number][];
      lineWidth: number;
      stroke: string;
      outline: boolean;
    };

/** Structural subset of CanvasRenderingContext2D used by `CrosshairCanvasRenderer` (Node/mock friendly). */
export interface CrosshairContext2DLike {
  fillStyle: string | CanvasGradient | CanvasPattern;
  strokeStyle: string | CanvasGradient | CanvasPattern;
  lineWidth: number;
  lineCap?: CanvasLineCap;
  lineJoin?: CanvasLineJoin;
  setTransform?(a: number, b: number, c: number, d: number, e: number, f: number): void;
  clearRect(x: number, y: number, w: number, h: number): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  arc(x: number, y: number, radius: number, startAngle: number, endAngle: number): void;
  stroke(): void;
}

/** Structural subset of HTMLCanvasElement used by `CrosshairCanvasRenderer` (Node/mock friendly). */
export interface CrosshairCanvasLike {
  width: number;
  height: number;
  style?: Partial<CSSStyleDeclaration>;
  getContext(contextId: '2d'): CrosshairContext2DLike | null;
  remove?(): void;
}

export interface CrosshairCanvasOptions {
  canvas?: CrosshairCanvasLike | null;
  config?: Partial<CrosshairConfig>;
  /** Square CSS pixel size of the centered crosshair canvas (default `140`). */
  cssSize?: number;
  /** Optional explicit device pixel ratio override (defaults to clamped window DPR). */
  dpr?: number;
  /** Dark contrast outline color so bright crosshairs stay crisp on snow & shadows. */
  outlineColor?: string;
}

const HEX_6_RE = /^#[0-9a-f]{6}$/i;
const HEX_3_RE = /^#[0-9a-f]{3}$/i;

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return n < min ? min : n > max ? max : n;
}

function normalizeHexColor(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (HEX_6_RE.test(trimmed)) return trimmed.toLowerCase();
  if (HEX_3_RE.test(trimmed)) {
    const r = trimmed[1];
    const g = trimmed[2];
    const b = trimmed[3];
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  return fallback;
}

/**
 * Clamps and validates any partial crosshair config into canonical DP2/DP3 bounds.
 * Matches `cvarRegistry.ts` limits (`style 0..5`, `size 2..28`, `gap 0..20`, `thickness 1..6`).
 */
export function normalizeCrosshairConfig(
  partial?: Partial<CrosshairConfig> | null,
  base: Readonly<CrosshairConfig> = DEFAULT_CROSSHAIR_CONFIG,
): CrosshairConfig {
  const src = partial ?? {};
  const styleInt = Math.round(clampNumber(src.style ?? base.style, base.style, 0, 5)) as CrosshairStyleId;
  return {
    style: styleInt,
    color: normalizeHexColor(src.color ?? base.color, base.color),
    size: clampNumber(src.size ?? base.size, base.size, 2, 28),
    gap: clampNumber(src.gap ?? base.gap, base.gap, 0, 20),
    thickness: clampNumber(src.thickness ?? base.thickness, base.thickness, 1, 6),
    dot: typeof src.dot === 'boolean' ? src.dot : base.dot,
    outline: typeof src.outline === 'boolean' ? src.outline : base.outline,
  };
}

/**
 * Pure geometry generator for all 6 authentic Q2/DP2 crosshair styles:
 * - `0`: Off (returns `[]`)
 * - `1`: Classic DP2 Dot
 * - `2`: Crisp 4-Arm Cross
 * - `3`: Spread-Free T-Cross (open top sightline!)
 * - `4`: Circle + Center Dot
 * - `5`: Classic DP2 Chevron/Bracket Cross
 */
export function computeCrosshairPrimitives(
  config: Partial<CrosshairConfig>,
  centerX: number,
  centerY: number,
): CrosshairDrawOp[] {
  const cfg = normalizeCrosshairConfig(config);
  if (cfg.style === 0) return [];

  const ops: CrosshairDrawOp[] = [];
  const t = cfg.thickness;
  const halfT = t * 0.5;
  const size = cfg.size;
  const gap = cfg.gap;
  const color = cfg.color;
  const outline = cfg.outline;

  const pushCenterDot = (dotSize: number) => {
    const d = Math.max(1, dotSize);
    ops.push({
      kind: 'rect',
      x: centerX - d * 0.5,
      y: centerY - d * 0.5,
      w: d,
      h: d,
      fill: color,
      outline,
    });
  };

  switch (cfg.style) {
    case 1: {
      // Classic DP2 precision center dot
      pushCenterDot(Math.max(2, Math.round(t * 1.35)));
      break;
    }

    case 2: {
      // Crisp 4-Arm Cross (Top, Bottom, Left, Right + optional center dot)
      ops.push(
        { kind: 'rect', x: centerX - halfT, y: centerY - gap - size, w: t, h: size, fill: color, outline },
        { kind: 'rect', x: centerX - halfT, y: centerY + gap, w: t, h: size, fill: color, outline },
        { kind: 'rect', x: centerX - gap - size, y: centerY - halfT, w: size, h: t, fill: color, outline },
        { kind: 'rect', x: centerX + gap, y: centerY - halfT, w: size, h: t, fill: color, outline },
      );
      if (cfg.dot) pushCenterDot(t);
      break;
    }

    case 3: {
      // Spread-Free T-Cross (open top sightline for crisp head/mask tracking!)
      ops.push(
        { kind: 'rect', x: centerX - halfT, y: centerY + gap, w: t, h: size, fill: color, outline },
        { kind: 'rect', x: centerX - gap - size, y: centerY - halfT, w: size, h: t, fill: color, outline },
        { kind: 'rect', x: centerX + gap, y: centerY - halfT, w: size, h: t, fill: color, outline },
      );
      if (cfg.dot) pushCenterDot(t);
      break;
    }

    case 4: {
      // Circle + Center Dot (ideal for paintball ballistic lead ring!)
      const radius = Math.max(3, gap + size * 0.55);
      ops.push({
        kind: 'circle',
        cx: centerX,
        cy: centerY,
        radius,
        lineWidth: t,
        stroke: color,
        outline,
      });
      if (cfg.dot) pushCenterDot(Math.max(2, t));
      break;
    }

    case 5: {
      // Classic DP2 Chevron/Bracket Cross: angled left/right brackets + lower ballistic drop tick
      const innerX = gap + size * 0.32;
      const outerX = gap + size * 0.92;
      const tipY = Math.max(4, size * 0.62);
      const midY = tipY * 0.48;

      ops.push(
        {
          kind: 'polyline',
          points: [
            [centerX - innerX, centerY - tipY],
            [centerX - outerX, centerY - midY],
            [centerX - outerX, centerY + midY],
            [centerX - innerX, centerY + tipY],
          ],
          lineWidth: t,
          stroke: color,
          outline,
        },
        {
          kind: 'polyline',
          points: [
            [centerX + innerX, centerY - tipY],
            [centerX + outerX, centerY - midY],
            [centerX + outerX, centerY + midY],
            [centerX + innerX, centerY + tipY],
          ],
          lineWidth: t,
          stroke: color,
          outline,
        },
        {
          kind: 'rect',
          x: centerX - halfT,
          y: centerY + gap + 1,
          w: t,
          h: Math.max(3, Math.round(size * 0.65)),
          fill: color,
          outline,
        },
      );
      if (cfg.dot) pushCenterDot(t);
      break;
    }
  }

  return ops;
}

/** Reads all 7 `cl_crosshair_*` cvars from a `CvarRegistry` into a normalized `CrosshairConfig`. */
export function readCrosshairConfigFromRegistry(cvars: CvarRegistry): CrosshairConfig {
  return normalizeCrosshairConfig({
    style: cvars.getNumber('cl_crosshair_style') as CrosshairStyleId,
    color: cvars.getString('cl_crosshair_color'),
    size: cvars.getNumber('cl_crosshair_size'),
    gap: cvars.getNumber('cl_crosshair_gap'),
    thickness: cvars.getNumber('cl_crosshair_thickness'),
    dot: cvars.getBoolean('cl_crosshair_dot'),
    outline: cvars.getBoolean('cl_crosshair_outline'),
  });
}

function configsEqual(a: Readonly<CrosshairConfig>, b: Readonly<CrosshairConfig>): boolean {
  return (
    a.style === b.style &&
    a.color === b.color &&
    a.size === b.size &&
    a.gap === b.gap &&
    a.thickness === b.thickness &&
    a.dot === b.dot &&
    a.outline === b.outline
  );
}

/**
 * Zero-DOM-reflow Canvas2D Crosshair Customizer Renderer.
 *
 * - Caches DPR & backing canvas size (zero `getBoundingClientRect` / `innerWidth` reads in hot paths).
 * - Dirty-flagged rendering: `renderIfDirty()` returns `false` with **0 canvas calls** when unchanged!
 * - Two-pass crisp contrast outline + foreground fill/stroke keeps crosshairs razor sharp on snow & dark shadows.
 * - Live `attachToRegistry(cvars)` binding updates cleanly whenever any `cl_crosshair_*` cvar changes.
 */
export class CrosshairCanvasRenderer {
  private canvas: CrosshairCanvasLike | null;
  private ctx: CrosshairContext2DLike | null;
  private ownsCanvas = false;
  private mounted = false;

  private config: CrosshairConfig;
  private readonly outlineColor: string;
  private cssSize: number;
  private dpr: number;
  private backingPixelSize = 0;

  private extraGapPx = 0;
  private visible = true;
  private dirty = true;
  private renderCount = 0;
  private lastPrimitives: CrosshairDrawOp[] = [];

  private detachRegistryFn: (() => void) | null = null;
  private resizeHandler: (() => void) | null = null;

  constructor(options: CrosshairCanvasOptions = {}) {
    this.config = normalizeCrosshairConfig(options.config);
    this.outlineColor = options.outlineColor ?? 'rgba(0, 0, 0, 0.85)';
    this.cssSize = Math.max(48, Math.round(options.cssSize ?? 140));
    this.dpr = this.resolveDpr(options.dpr);

    this.canvas = options.canvas ?? null;
    this.ctx = this.canvas ? this.canvas.getContext('2d') : null;
    if (this.canvas) {
      this.syncCanvasBackingSize();
    }
  }

  private resolveDpr(explicit?: number): number {
    if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0) {
      return Math.min(explicit, 2);
    }
    if (typeof window !== 'undefined' && typeof window.devicePixelRatio === 'number') {
      return Math.max(1, Math.min(window.devicePixelRatio || 1, 2));
    }
    return 1;
  }

  private syncCanvasBackingSize(): void {
    if (!this.canvas) return;
    const targetPx = Math.max(48, Math.round(this.cssSize * this.dpr));
    if (
      targetPx !== this.backingPixelSize ||
      this.canvas.width !== targetPx ||
      this.canvas.height !== targetPx
    ) {
      this.backingPixelSize = targetPx;
      this.canvas.width = targetPx;
      this.canvas.height = targetPx;
      if (this.canvas.style) {
        this.canvas.style.width = `${this.cssSize}px`;
        this.canvas.style.height = `${this.cssSize}px`;
      }
      this.dirty = true;
    }
  }

  /** Returns the current normalized crosshair configuration. */
  getConfig(): Readonly<CrosshairConfig> {
    return this.config;
  }

  /** True when configuration, bloom gap, or DPR changed since the last Canvas2D paint. */
  isDirty(): boolean {
    return this.dirty;
  }

  /** Total number of actual Canvas2D redraws executed (test hook verifying 0-redraw idle path). */
  getRenderCount(): number {
    return this.renderCount;
  }

  /** Returns the last computed draw primitives from the most recent dirty render. */
  getLastPrimitives(): readonly CrosshairDrawOp[] {
    return this.lastPrimitives;
  }

  /** Returns the underlying canvas element (if created or supplied). */
  getCanvas(): CrosshairCanvasLike | null {
    return this.canvas;
  }

  /**
   * Updates one or more crosshair fields. Only marks `dirty = true` if a normalized value actually changed!
   */
  setConfig(partial: Partial<CrosshairConfig>): boolean {
    const next = normalizeCrosshairConfig(partial, this.config);
    if (configsEqual(this.config, next)) return false;
    this.config = next;
    this.dirty = true;
    return true;
  }

  /**
   * Optional dynamic crosshair spread/bloom offset in CSS pixels (quantized to 0.5px to prevent micro-redraws).
   */
  setExtraGap(extraGapPx: number): boolean {
    const clamped = Math.max(0, Math.min(16, Number.isFinite(extraGapPx) ? extraGapPx : 0));
    const quantized = Math.round(clamped * 2) * 0.5;
    if (quantized === this.extraGapPx) return false;
    this.extraGapPx = quantized;
    this.dirty = true;
    return true;
  }

  /** Shows or hides the crosshair overlay without triggering redundant style writes. */
  setVisible(visible: boolean): void {
    if (this.visible === visible) return;
    this.visible = visible;
    if (this.canvas?.style) {
      this.canvas.style.display = visible ? 'block' : 'none';
    }
    if (visible) this.dirty = true;
  }

  /** Updates cached DPR & canvas size cleanly (typically called from a passive resize listener). */
  setSize(cssSize: number, dpr?: number): boolean {
    const nextSize = Math.max(48, Math.round(cssSize));
    const nextDpr = this.resolveDpr(dpr);
    if (nextSize === this.cssSize && nextDpr === this.dpr) return false;
    this.cssSize = nextSize;
    this.dpr = nextDpr;
    this.syncCanvasBackingSize();
    this.dirty = true;
    return true;
  }

  /**
   * Subscribes to all 7 `cl_crosshair_*` cvars on a `CvarRegistry` and syncs initial values immediately.
   * Returns an idempotent detach function (also invoked automatically on `dispose()`).
   */
  attachToRegistry(cvars: CvarRegistry): () => void {
    this.detachRegistry();
    this.setConfig(readCrosshairConfigFromRegistry(cvars));

    const unsubs: (() => void)[] = [];
    const syncAll = () => {
      this.setConfig(readCrosshairConfigFromRegistry(cvars));
    };

    for (let i = 0; i < CROSSHAIR_CVAR_NAMES.length; i++) {
      unsubs.push(cvars.onChange(CROSSHAIR_CVAR_NAMES[i], syncAll));
    }

    let detached = false;
    const detach = () => {
      if (detached) return;
      detached = true;
      for (let i = 0; i < unsubs.length; i++) {
        unsubs[i]();
      }
      if (this.detachRegistryFn === detach) {
        this.detachRegistryFn = null;
      }
    };
    this.detachRegistryFn = detach;
    return detach;
  }

  /** Unsubscribes from any previously attached `CvarRegistry`. */
  detachRegistry(): void {
    if (this.detachRegistryFn) {
      const fn = this.detachRegistryFn;
      this.detachRegistryFn = null;
      fn();
    }
  }

  /**
   * Creates (if needed) and mounts the fixed-center Canvas2D crosshair element into `parent`.
   * Safe to call in headless/Node environments (returns `null` when `document` is unavailable).
   */
  mount(parent?: HTMLElement | null): HTMLCanvasElement | null {
    if (typeof document === 'undefined') {
      return null;
    }

    if (!this.canvas) {
      const el = document.createElement('canvas');
      el.className = 'dp3-crosshair-canvas';
      el.setAttribute('aria-hidden', 'true');
      el.style.position = 'fixed';
      el.style.left = '50%';
      el.style.top = '50%';
      el.style.transform = 'translate3d(-50%, -50%, 0)';
      el.style.pointerEvents = 'none';
      el.style.zIndex = '12';
      el.style.display = this.visible ? 'block' : 'none';
      this.canvas = el;
      this.ctx = el.getContext('2d');
      this.ownsCanvas = true;
    }

    this.syncCanvasBackingSize();

    const targetParent = parent ?? document.body;
    if (targetParent && this.ownsCanvas && this.canvas instanceof HTMLCanvasElement) {
      if (this.canvas.parentElement !== targetParent) {
        targetParent.appendChild(this.canvas);
      }
    }

    if (!this.mounted && typeof window !== 'undefined') {
      this.resizeHandler = () => {
        const nextDpr = this.resolveDpr();
        if (nextDpr !== this.dpr) {
          this.dpr = nextDpr;
          this.syncCanvasBackingSize();
          this.renderIfDirty();
        }
      };
      window.addEventListener('resize', this.resizeHandler, { passive: true });
      this.mounted = true;
    }

    this.renderIfDirty();
    return this.canvas instanceof HTMLCanvasElement ? this.canvas : null;
  }

  /**
   * Renders the crosshair ONLY when `dirty === true`.
   * Returns `false` immediately with **0 Canvas2D calls** when nothing has changed!
   */
  renderIfDirty(): boolean {
    if (!this.dirty) return false;
    this.dirty = false;
    this.renderCount++;

    const effectiveCfg: CrosshairConfig =
      this.extraGapPx > 0
        ? { ...this.config, gap: Math.min(28, this.config.gap + this.extraGapPx) }
        : this.config;

    const half = this.cssSize * 0.5;
    const ops = computeCrosshairPrimitives(effectiveCfg, half, half);
    this.lastPrimitives = ops;

    const ctx = this.ctx;
    if (!ctx) return true;

    ctx.setTransform?.(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.cssSize, this.cssSize);

    if (!this.visible || ops.length === 0) {
      return true;
    }

    // Pass 1: Dark contrast outline underneath all colored primitives so snow & dark shadows both stay readable
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      if (!op.outline) continue;
      if (op.kind === 'rect') {
        ctx.fillStyle = this.outlineColor;
        ctx.fillRect(op.x - 1, op.y - 1, op.w + 2, op.h + 2);
      } else if (op.kind === 'circle') {
        ctx.strokeStyle = this.outlineColor;
        ctx.lineWidth = op.lineWidth + 2;
        ctx.beginPath();
        ctx.arc(op.cx, op.cy, op.radius, 0, Math.PI * 2);
        ctx.stroke();
      } else {
        this.strokePolyline(ctx, op.points, op.lineWidth + 2, this.outlineColor);
      }
    }

    // Pass 2: Crisp foreground team/custom color primitives
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      if (op.kind === 'rect') {
        ctx.fillStyle = op.fill;
        ctx.fillRect(op.x, op.y, op.w, op.h);
      } else if (op.kind === 'circle') {
        ctx.strokeStyle = op.stroke;
        ctx.lineWidth = op.lineWidth;
        ctx.beginPath();
        ctx.arc(op.cx, op.cy, op.radius, 0, Math.PI * 2);
        ctx.stroke();
      } else {
        this.strokePolyline(ctx, op.points, op.lineWidth, op.stroke);
      }
    }

    return true;
  }

  private strokePolyline(
    ctx: CrosshairContext2DLike,
    points: readonly [number, number][],
    lineWidth: number,
    strokeStyle: string,
  ): void {
    if (points.length < 2) return;
    ctx.strokeStyle = strokeStyle;
    ctx.lineWidth = lineWidth;
    if ('lineCap' in ctx) ctx.lineCap = 'square';
    if ('lineJoin' in ctx) ctx.lineJoin = 'miter';
    ctx.beginPath();
    ctx.moveTo(points[0][0], points[0][1]);
    for (let i = 1; i < points.length; i++) {
      ctx.lineTo(points[i][0], points[i][1]);
    }
    ctx.stroke();
  }

  /** Detaches cvar subscriptions, listeners, and owned canvas DOM node cleanly. */
  dispose(): void {
    this.detachRegistry();
    if (this.resizeHandler && typeof window !== 'undefined') {
      window.removeEventListener('resize', this.resizeHandler);
      this.resizeHandler = null;
    }
    this.mounted = false;
    if (this.ownsCanvas && this.canvas?.remove) {
      this.canvas.remove();
    }
    if (this.ownsCanvas) {
      this.canvas = null;
      this.ctx = null;
      this.ownsCanvas = false;
    }
  }
}
