import { TeamColor } from '@dp3/bsp';

/** Minimum central diameter fraction (65%) kept 100% crystal clear for competitive crosshair aim. */
export const VISOR_CLEAR_CENTER_FRACTION = 0.65;

/** Exact duration (0.42s) synced 1:1 with `fpRig.triggerVisorWipe()` in `models.ts`. */
export const VISOR_WIPE_DURATION_SEC = 0.42;

/** Canonical hex colors for all 4 DP2 paintball teams (matching `TEAM_CSS` across the client). */
export const VISOR_TEAM_COLOR_HEX: Record<TeamColor, string> = {
  red: '#ff4f5e',
  blue: '#3ea6ff',
  purple: '#b86bff',
  yellow: '#ffd24c',
};

/** Accepts any canonical 4-team name or custom hex color (`#rgb`, `#rrggbb`, `0xrrggbb`). */
export type VisorPaintColor = TeamColor | string;

/** Lift-in / squeegee-sweep / return phase boundaries matching `models.ts` left glove animation. */
const WIPE_SWIPE_START = 0.22;
const WIPE_SWIPE_END = 0.72;

const MAX_VISOR_BLOBS = 28;
const MAX_WIPE_STREAKS = 20;
const BLOB_LOBES = 20;
const MAX_FINGERS_PER_BLOB = 5;
const MAX_BEADS_PER_BLOB = 8;
const MAX_DRIPS_PER_BLOB = 2;
const MAX_PALETTE_CACHE = 64;

interface PaintPalette {
  hex: string;
  rgb: readonly [number, number, number];
  core: string;
  mid: string;
  rim: string;
  fresnel: string;
  glow: string;
  streakZero: string;
  streakLead: string;
  streakTail: string;
  wipePigment: string;
}

function clampByte(v: number): number {
  const r = Math.round(v);
  return r < 0 ? 0 : r > 255 ? 255 : r;
}

function parseHexToRgb(hex: string): [number, number, number] | null {
  const trimmed = hex.trim().toLowerCase();
  let digits = '';
  if (trimmed.startsWith('#')) {
    digits = trimmed.slice(1);
  } else if (trimmed.startsWith('0x')) {
    digits = trimmed.slice(2);
  } else {
    return null;
  }

  if (digits.length === 3 && /^[0-9a-f]{3}$/.test(digits)) {
    const r = parseInt(digits[0] + digits[0], 16);
    const g = parseInt(digits[1] + digits[1], 16);
    const b = parseInt(digits[2] + digits[2], 16);
    return [r, g, b];
  }
  if (digits.length === 6 && /^[0-9a-f]{6}$/.test(digits)) {
    const r = parseInt(digits.slice(0, 2), 16);
    const g = parseInt(digits.slice(2, 4), 16);
    const b = parseInt(digits.slice(4, 6), 16);
    return [r, g, b];
  }
  return null;
}

function rgbToHex(r: number, g: number, b: number): string {
  const to2 = (n: number) => clampByte(n).toString(16).padStart(2, '0');
  return `#${to2(r)}${to2(g)}${to2(b)}`;
}

function buildPaintPalette(hex: string, rgb: readonly [number, number, number]): PaintPalette {
  const [r, g, b] = rgb;
  // Slightly luminous wet translucent core while preserving strict attacker hue
  const cr = clampByte(r + (255 - r) * 0.24);
  const cg = clampByte(g + (255 - g) * 0.24);
  const cb = clampByte(b + (255 - b) * 0.24);

  // Thicker wet meniscus rim around the outer edge
  const rr = clampByte(r * 0.62);
  const rg = clampByte(g * 0.62);
  const rb = clampByte(b * 0.62);

  // Glossy translucent Fresnel specular edge tinted cleanly by attacker team color
  const fr = clampByte(r + (255 - r) * 0.72);
  const fg = clampByte(g + (255 - g) * 0.72);
  const fb = clampByte(b + (255 - b) * 0.72);

  return {
    hex,
    rgb,
    core: `rgba(${cr}, ${cg}, ${cb}, 0.56)`,
    mid: `rgba(${r}, ${g}, ${b}, 0.84)`,
    rim: `rgba(${rr}, ${rg}, ${rb}, 0.94)`,
    fresnel: `rgba(${fr}, ${fg}, ${fb}, 0.78)`,
    glow: `rgba(${r}, ${g}, ${b}, 0.46)`,
    streakZero: `rgba(${r}, ${g}, ${b}, 0.0)`,
    streakLead: `rgba(${r}, ${g}, ${b}, 0.36)`,
    streakTail: `rgba(${r}, ${g}, ${b}, 0.14)`,
    wipePigment: `rgba(${r}, ${g}, ${b}, 0.34)`,
  };
}

const PALETTE_CACHE = new Map<string, PaintPalette>();
const CANONICAL_TEAMS: readonly TeamColor[] = ['red', 'blue', 'purple', 'yellow'];
for (let i = 0; i < CANONICAL_TEAMS.length; i++) {
  const team = CANONICAL_TEAMS[i];
  const hex = VISOR_TEAM_COLOR_HEX[team];
  const rgb = parseHexToRgb(hex)!;
  PALETTE_CACHE.set(hex, buildPaintPalette(hex, rgb));
}

function isTeamColorName(raw: string): raw is TeamColor {
  return raw === 'red' || raw === 'blue' || raw === 'purple' || raw === 'yellow';
}

/**
 * Resolves any 4-team color name (`red` | `blue` | `purple` | `yellow`) or custom hex string
 * (`#rgb`, `#rrggbb`, `0xrrggbb`) into a strict normalized lowercase `#rrggbb` hex string.
 */
export function resolveVisorPaintHex(color: VisorPaintColor): string {
  if (typeof color !== 'string') return VISOR_TEAM_COLOR_HEX.red;
  const trimmed = color.trim().toLowerCase();
  if (isTeamColorName(trimmed)) {
    return VISOR_TEAM_COLOR_HEX[trimmed];
  }
  const parsed = parseHexToRgb(trimmed);
  if (parsed) {
    return rgbToHex(parsed[0], parsed[1], parsed[2]);
  }
  return VISOR_TEAM_COLOR_HEX.red;
}

function resolvePaintPalette(color: VisorPaintColor): {
  teamColor: TeamColor | 'custom';
  palette: PaintPalette;
} {
  const trimmed = typeof color === 'string' ? color.trim().toLowerCase() : 'red';
  let teamColor: TeamColor | 'custom' = 'custom';
  let hex: string;

  if (isTeamColorName(trimmed)) {
    teamColor = trimmed;
    hex = VISOR_TEAM_COLOR_HEX[trimmed];
  } else {
    hex = resolveVisorPaintHex(trimmed);
    for (let i = 0; i < CANONICAL_TEAMS.length; i++) {
      if (VISOR_TEAM_COLOR_HEX[CANONICAL_TEAMS[i]] === hex) {
        teamColor = CANONICAL_TEAMS[i];
        break;
      }
    }
  }

  let palette = PALETTE_CACHE.get(hex);
  if (!palette) {
    const rgb = parseHexToRgb(hex) ?? [255, 79, 94];
    palette = buildPaintPalette(hex, rgb);
    if (PALETTE_CACHE.size >= MAX_PALETTE_CACHE) {
      // Keep canonical 4-team entries hot; evict oldest custom entry cleanly
      for (const key of PALETTE_CACHE.keys()) {
        if (
          key !== VISOR_TEAM_COLOR_HEX.red &&
          key !== VISOR_TEAM_COLOR_HEX.blue &&
          key !== VISOR_TEAM_COLOR_HEX.purple &&
          key !== VISOR_TEAM_COLOR_HEX.yellow
        ) {
          PALETTE_CACHE.delete(key);
          break;
        }
      }
    }
    PALETTE_CACHE.set(hex, palette);
  }

  return { teamColor, palette };
}

export interface VisorBlobPlacement {
  /** Normalized screen X in [0..1]. */
  nx: number;
  /** Normalized screen Y in [0..1]. */
  ny: number;
  /** Normalized radius relative to `min(width, height)`. */
  radiusNorm: number;
}

export interface VisorDripSummary {
  /** Horizontal offset along splat width in `[-0.5..0.5]`. */
  xOffsetFrac: number;
  /** Current downward drip length normalized to viewport height. */
  lengthNorm: number;
  /** Maximum bounded downward drip length normalized to viewport height. */
  maxLengthNorm: number;
}

export interface VisorSplatSummary extends VisorBlobPlacement {
  /** Resolved canonical team color or `'custom'` for arbitrary hex colors. */
  color: TeamColor | 'custom';
  /** Exact normalized `#rrggbb` attacker paint hex color. */
  colorHex: string;
  /** Current opacity in `[0..1]`. */
  alpha: number;
  /** Elapsed wet age in seconds. */
  age: number;
  /** Number of precomputed organic radial contour lobes. */
  lobeCount: number;
  /** Number of precomputed jagged radial splash fingers. */
  fingerCount: number;
  /** Number of precomputed clustered satellite micro-droplets. */
  dropletCount: number;
  /** Number of downward gravity drip streaks (`1` or `2`). */
  dripCount: number;
  /** Maximum active drip length across this splat's streaks (normalized to viewport height). */
  dripLengthNorm: number;
  /** Individual drip streak summaries. */
  drips: VisorDripSummary[];
  /** True once the horizontal squeegee wipe front has crossed this splat. */
  wiped: boolean;
}

/**
 * Pure helper checking whether a circle at normalized screen coordinates `(nx, ny)`
 * with normalized radius `radiusNorm` encroaches into the protected center 65% clear zone.
 */
export function isInsideVisorClearZone(
  nx: number,
  ny: number,
  radiusNorm = 0,
  clearFraction = VISOR_CLEAR_CENTER_FRACTION,
): boolean {
  const dx = (nx - 0.5) * 2.0;
  const dy = (ny - 0.5) * 2.0;
  const distNorm = Math.hypot(dx, dy);
  return distNorm - radiusNorm * 2.0 < clearFraction;
}

/**
 * Pure peripheral anchor generator guaranteeing every paint blob hugs the curved
 * thermal goggle outer edge while leaving the center 65% aim zone 100% unobstructed.
 */
export function computePeripheralBlobAnchor(
  angleRad: number,
  radialT: number,
  radiusNorm: number,
  clearFraction = VISOR_CLEAR_CENTER_FRACTION,
): VisorBlobPlacement {
  const clampedR = Math.max(0.015, Math.min(0.068, radiusNorm));
  const minCenterDist = clearFraction + clampedR * 2.0 + 0.035;
  const maxCenterDist = 0.99;
  const t = Math.max(0, Math.min(1, radialT));
  const dist = minCenterDist + (maxCenterDist - minCenterDist) * t;

  // Map polar distance onto curved goggle ellipse hugging outer edges & corners cleanly
  const cosA = Math.cos(angleRad);
  const sinA = Math.sin(angleRad);
  const nx = Math.max(0.015, Math.min(0.985, 0.5 + cosA * dist * 0.5));
  const ny = Math.max(0.015, Math.min(0.985, 0.5 + sinA * dist * 0.5));
  return { nx, ny, radiusNorm: clampedR };
}

/**
 * Computes exact squeegee wipe bar progress in `[0..1]` for a given normalized wipe
 * phase `p = elapsed / VISOR_WIPE_DURATION_SEC`, matching `fpRig.triggerVisorWipe()`.
 */
export function computeVisorWipeSwipe(phase01: number): number {
  if (phase01 <= WIPE_SWIPE_START) return 0;
  if (phase01 >= WIPE_SWIPE_END) return 1;
  const t = (phase01 - WIPE_SWIPE_START) / (WIPE_SWIPE_END - WIPE_SWIPE_START);
  return t * t * (3 - 2 * t);
}

interface VisorBlobSlot {
  active: boolean;
  /** Normalized screen coordinates [0..1] so resizing viewport keeps visor alignment exact. */
  nx: number;
  ny: number;
  radiusNorm: number;
  aspect: number;
  angle: number;
  color: TeamColor | 'custom';
  colorHex: string;
  palette: PaintPalette;
  alpha: number;
  maxAlpha: number;
  age: number;
  life: number;
  wiped: boolean;
  /** Wipe generation at creation so active wipes cleanly slice existing splats without eating newer hits. */
  spawnWipeGen: number;

  /** Precomputed organic contour unit-radius coordinates (ZERO per-frame trig!). */
  lobes: Float32Array;
  contourX: Float32Array;
  contourY: Float32Array;
  contourMidX: Float32Array;
  contourMidY: Float32Array;

  /**
   * Precomputed jagged radial splash fingers [ux, uy, px, py, startR, endR, baseHalfW, tipR] * MAX_FINGERS_PER_BLOB
   * in local splat space (ZERO per-frame trig!).
   */
  fingers: Float32Array;
  fingerCount: number;

  /**
   * Precomputed clustered satellite micro-droplets [dxNorm, dyNorm, radNorm, rotRad, elongX, elongY] * MAX_BEADS_PER_BLOB.
   */
  beads: Float32Array;
  beadCount: number;

  /** 1-2 preallocated slender downward gravity paint drips per splat. */
  dripCount: number;
  dripXOffFrac: Float32Array;
  dripLenNorm: Float32Array;
  dripMaxNorm: Float32Array;
  dripSpeedNorm: Float32Array;
  dripWidthFrac: Float32Array;
  dripDelaySec: Float32Array;
}

interface WipeStreakSlot {
  active: boolean;
  ny: number;
  xStartNorm: number;
  xEndNorm: number;
  thicknessPx: number;
  alpha: number;
  baseAlpha: number;
  palette: PaintPalette;
  hasPigment: boolean;
}

export interface VisorOpticsOptions {
  /** Optional custom PRNG in [0, 1) for deterministic testing. */
  random?: () => number;
}

/**
 * Classic DP2 Paint-on-Mask Liquid Visor Splatter & Tactile Squeegee Wipe (`[V]` / `[R]` / `wipevisor`).
 *
 * Drop-in replacement for `VisorSplashOverlay`:
 * - `addSplash(color, intensity?)` (4 teams or custom `#rrggbb` hex!)
 * - `triggerWipe()` / `wipe()`
 * - `clear()`
 * - `update(dt)`
 *
 * 180Hz-360Hz Performance & Ergonomics:
 * - Strictly 0 canvas redraws / `clearRect` calls when idle (`isClean === true`).
 * - Precomputed organic radial lobes, jagged splash fingers, clustered micro-droplets, and
 *   1-2 downward drips per splat (ZERO per-frame trig or heap allocations, pure Canvas2D).
 * - Center 65% aim/crosshair zone stays 100% crystal clear at all times!
 */
export class VisorOpticsOverlay {
  private readonly ctx: CanvasRenderingContext2D | null;
  private readonly rng: () => number;
  private readonly blobs: VisorBlobSlot[];
  private readonly streaks: WipeStreakSlot[];
  private readonly onResizeBound: (() => void) | null = null;

  private width = 1280;
  private height = 720;
  private activeBlobCount = 0;
  private activeStreakCount = 0;

  private vignettePalette: PaintPalette = PALETTE_CACHE.get(VISOR_TEAM_COLOR_HEX.red)!;
  private vignetteAlpha = 0;
  private rimAlpha = 0;

  private wipeActive = false;
  private wipeElapsed = 0;
  private wipeGeneration = 0;
  private activeWipeXNorm = -1;
  private prevWipeXNorm = -0.1;
  private wipeLeadPalette: PaintPalette = PALETTE_CACHE.get(VISOR_TEAM_COLOR_HEX.blue)!;
  private wipeHasPigment = false;

  private dirty = false;
  private redrawCount = 0;

  constructor(private readonly canvas: HTMLCanvasElement | null, options: VisorOpticsOptions = {}) {
    this.rng = options.random ?? Math.random;
    this.ctx = canvas && typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;

    const defaultPalette = PALETTE_CACHE.get(VISOR_TEAM_COLOR_HEX.red)!;

    // Preallocate all 28 organic visor paint splatters (ZERO runtime GC!)
    this.blobs = new Array<VisorBlobSlot>(MAX_VISOR_BLOBS);
    for (let i = 0; i < MAX_VISOR_BLOBS; i++) {
      this.blobs[i] = {
        active: false,
        nx: 0,
        ny: 0,
        radiusNorm: 0.03,
        aspect: 1,
        angle: 0,
        color: 'red',
        colorHex: VISOR_TEAM_COLOR_HEX.red,
        palette: defaultPalette,
        alpha: 0,
        maxAlpha: 0.88,
        age: 0,
        life: 6,
        wiped: false,
        spawnWipeGen: 0,
        lobes: new Float32Array(BLOB_LOBES),
        contourX: new Float32Array(BLOB_LOBES),
        contourY: new Float32Array(BLOB_LOBES),
        contourMidX: new Float32Array(BLOB_LOBES),
        contourMidY: new Float32Array(BLOB_LOBES),
        fingers: new Float32Array(MAX_FINGERS_PER_BLOB * 8),
        fingerCount: 0,
        beads: new Float32Array(MAX_BEADS_PER_BLOB * 6),
        beadCount: 0,
        dripCount: 1,
        dripXOffFrac: new Float32Array(MAX_DRIPS_PER_BLOB),
        dripLenNorm: new Float32Array(MAX_DRIPS_PER_BLOB),
        dripMaxNorm: new Float32Array(MAX_DRIPS_PER_BLOB),
        dripSpeedNorm: new Float32Array(MAX_DRIPS_PER_BLOB),
        dripWidthFrac: new Float32Array(MAX_DRIPS_PER_BLOB),
        dripDelaySec: new Float32Array(MAX_DRIPS_PER_BLOB),
      };
    }

    // Preallocate all 20 squeegee wipe streaks
    this.streaks = new Array<WipeStreakSlot>(MAX_WIPE_STREAKS);
    const bluePalette = PALETTE_CACHE.get(VISOR_TEAM_COLOR_HEX.blue)!;
    for (let i = 0; i < MAX_WIPE_STREAKS; i++) {
      this.streaks[i] = {
        active: false,
        ny: 0.5,
        xStartNorm: 0,
        xEndNorm: 0,
        thicknessPx: 6,
        alpha: 0,
        baseAlpha: 0,
        palette: bluePalette,
        hasPigment: false,
      };
    }

    this.resize();
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function' && this.canvas) {
      this.onResizeBound = () => this.resize();
      window.addEventListener('resize', this.onResizeBound);
    }
  }

  /** True when the visor glass is spotless and `update(dt)` takes the 0-draw-call fast exit. */
  get isClean(): boolean {
    return (
      !this.dirty &&
      this.activeBlobCount === 0 &&
      this.activeStreakCount === 0 &&
      this.vignetteAlpha <= 0 &&
      this.rimAlpha <= 0 &&
      !this.wipeActive
    );
  }

  /** Current number of visible peripheral paint blobs on the goggle lens. */
  get blobCount(): number {
    return this.activeBlobCount;
  }

  /** True while the mask wipe squeegee sweep is active. */
  get isWiping(): boolean {
    return this.wipeActive;
  }

  /** Current normalized wipe progress in `[0..1]` (`0` when idle). */
  get wipeProgress(): number {
    if (!this.wipeActive) return 0;
    return Math.max(0, Math.min(1, this.wipeElapsed / VISOR_WIPE_DURATION_SEC));
  }

  /** Read-only count of active liquid paint splatters on the goggle lens. */
  getActiveSplatCount(): number {
    return this.activeBlobCount;
  }

  /** Read-only normalized wipe progress in `[0..1]` (`0` when idle). */
  getWipeProgress(): number {
    return this.wipeProgress;
  }

  /** Read-only normalized horizontal wipe front X position (`-1` when not sweeping). */
  getWipeFrontNorm(): number {
    return this.activeWipeXNorm;
  }

  /** Read-only total number of canvas redraw/clear passes performed since creation or reset. */
  getRedrawCount(): number {
    return this.redrawCount;
  }

  /** Resets the diagnostic canvas redraw counter (useful for deterministic idle-redraw assertions). */
  resetRedrawCount(): void {
    this.redrawCount = 0;
  }

  /** Read-only snapshot of active blob placements for deterministic verification tests. */
  getActiveBlobPlacements(): VisorBlobPlacement[] {
    const out: VisorBlobPlacement[] = [];
    for (let i = 0; i < MAX_VISOR_BLOBS; i++) {
      const b = this.blobs[i];
      if (!b.active) continue;
      out.push({ nx: b.nx, ny: b.ny, radiusNorm: b.radiusNorm });
    }
    return out;
  }

  /** Read-only detailed snapshot of all active liquid paint splatters (team hex, lobes, fingers, droplets, drips). */
  getActiveSplats(): VisorSplatSummary[] {
    const out: VisorSplatSummary[] = [];
    for (let i = 0; i < MAX_VISOR_BLOBS; i++) {
      const b = this.blobs[i];
      if (!b.active) continue;
      const drips: VisorDripSummary[] = [];
      let maxDripLen = 0;
      for (let d = 0; d < b.dripCount; d++) {
        const len = b.dripLenNorm[d];
        if (len > maxDripLen) maxDripLen = len;
        drips.push({
          xOffsetFrac: b.dripXOffFrac[d],
          lengthNorm: len,
          maxLengthNorm: b.dripMaxNorm[d],
        });
      }
      out.push({
        nx: b.nx,
        ny: b.ny,
        radiusNorm: b.radiusNorm,
        color: b.color,
        colorHex: b.colorHex,
        alpha: b.alpha,
        age: b.age,
        lobeCount: BLOB_LOBES,
        fingerCount: b.fingerCount,
        dropletCount: b.beadCount,
        dripCount: b.dripCount,
        dripLengthNorm: maxDripLen,
        drips,
        wiped: b.wiped,
      });
    }
    return out;
  }

  private resize(): void {
    const w =
      typeof window !== 'undefined' && window.innerWidth > 0
        ? window.innerWidth
        : this.canvas && this.canvas.width > 0
          ? this.canvas.width
          : 1280;
    const h =
      typeof window !== 'undefined' && window.innerHeight > 0
        ? window.innerHeight
        : this.canvas && this.canvas.height > 0
          ? this.canvas.height
          : 720;
    this.width = w;
    this.height = h;
    if (this.canvas) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
  }

  /** Instantly clears all paint, drips, rim glare, and wipe streaks from the goggle lens. */
  clear(): void {
    if (this.isClean) return;
    for (let i = 0; i < MAX_VISOR_BLOBS; i++) this.blobs[i].active = false;
    for (let i = 0; i < MAX_WIPE_STREAKS; i++) this.streaks[i].active = false;
    this.activeBlobCount = 0;
    this.activeStreakCount = 0;
    this.vignetteAlpha = 0;
    this.rimAlpha = 0;
    this.wipeActive = false;
    this.wipeElapsed = 0;
    this.activeWipeXNorm = -1;
    this.dirty = false;
    this.redrawCount++;
    if (this.ctx) {
      this.ctx.clearRect(0, 0, this.width, this.height);
    }
  }

  private acquireBlobSlot(): VisorBlobSlot {
    let oldest = this.blobs[0];
    let oldestAge = -1;
    for (let i = 0; i < MAX_VISOR_BLOBS; i++) {
      const b = this.blobs[i];
      if (!b.active) return b;
      if (b.age > oldestAge) {
        oldestAge = b.age;
        oldest = b;
      }
    }
    return oldest;
  }

  private spawnWipeStreak(
    ny: number,
    xStartNorm: number,
    palette: PaintPalette,
    hasPigment: boolean,
    alpha: number,
  ): void {
    let slot = this.streaks[0];
    let lowestAlpha = Infinity;
    for (let i = 0; i < MAX_WIPE_STREAKS; i++) {
      const s = this.streaks[i];
      if (!s.active) {
        slot = s;
        break;
      }
      if (s.alpha < lowestAlpha) {
        lowestAlpha = s.alpha;
        slot = s;
      }
    }
    if (!slot.active) this.activeStreakCount++;
    slot.active = true;
    slot.ny = ny;
    slot.xStartNorm = xStartNorm;
    slot.xEndNorm = xStartNorm;
    slot.thicknessPx = hasPigment ? 12 + this.rng() * 24 : 5 + this.rng() * 10;
    slot.alpha = alpha;
    slot.baseAlpha = alpha;
    slot.palette = palette;
    slot.hasPigment = hasPigment;
  }

  /**
   * Adds iconic organic DP2 liquid paint splatters hugging the thermal goggle edges
   * strictly in the attacker's team color hex (supporting all 4 teams + custom hexes).
   * Center 65% crosshair/aim window stays 100% clear!
   */
  addSplash(color: VisorPaintColor, intensity = 1.0): void {
    const resolved = resolvePaintPalette(color);
    const power = Math.max(0.35, Math.min(1.6, intensity));
    this.vignettePalette = resolved.palette;
    this.vignetteAlpha = Math.max(this.vignetteAlpha, Math.min(0.54, 0.34 * power));
    this.rimAlpha = Math.max(this.rimAlpha, Math.min(0.94, 0.72 * power));
    this.wipeLeadPalette = resolved.palette;

    const count = Math.max(3, Math.min(9, Math.round(5.5 * power)));
    // Cluster around a peripheral impact quadrant while flinging splatters along the edges
    const baseAngle = this.rng() * Math.PI * 2;
    const step = (Math.PI * 2) / BLOB_LOBES;

    for (let i = 0; i < count; i++) {
      const slot = this.acquireBlobSlot();
      const wasActive = slot.active;

      const spread = (i === 0 ? 0 : (i / count) * Math.PI * 2) + (this.rng() - 0.5) * 0.65;
      const angle = baseAngle + spread;
      const radNorm = (0.023 + this.rng() * 0.032) * Math.min(1.25, 0.82 + power * 0.24);
      const anchor = computePeripheralBlobAnchor(angle, this.rng(), radNorm);

      slot.active = true;
      slot.nx = anchor.nx;
      slot.ny = anchor.ny;
      slot.radiusNorm = anchor.radiusNorm;
      slot.aspect = 0.80 + this.rng() * 0.42;
      slot.angle = angle + (this.rng() - 0.5) * 0.85;
      slot.color = resolved.teamColor;
      slot.colorHex = resolved.palette.hex;
      slot.palette = resolved.palette;
      slot.maxAlpha = Math.min(0.92, 0.72 + this.rng() * 0.18 * power);
      slot.alpha = slot.maxAlpha;
      slot.age = 0;
      slot.life = 5.8 + this.rng() * 3.4; // Lingers wet until wiped with [V]/[R] or dries out
      slot.wiped = false;
      slot.spawnWipeGen = this.wipeGeneration;

      // 1. Precompute 20-lobe irregular liquid splat perimeter (scalloped valleys + sharp splash crests!)
      const ph1 = this.rng() * Math.PI * 2;
      const ph2 = this.rng() * Math.PI * 2;
      const ph3 = this.rng() * Math.PI * 2;
      const ph4 = this.rng() * Math.PI * 2;
      const spikeCount = 3 + Math.floor(this.rng() * 3); // 3-5 primary jagged splash crests
      const spikeBase = this.rng() * BLOB_LOBES;
      const spikeStep = BLOB_LOBES / spikeCount;

      for (let l = 0; l < BLOB_LOBES; l++) {
        const a = l * step;
        let rMod =
          0.96 +
          Math.sin(a * 3 + ph1) * 0.17 +
          Math.cos(a * 5 + ph2) * 0.13 +
          Math.sin(a * 7 + ph3) * 0.08 +
          Math.cos(a * 9 + ph4) * 0.04;

        // Sharp starburst impact crest boost on selected lobe peaks (gives authentic splat silhouette!)
        for (let s = 0; s < spikeCount; s++) {
          const targetIdx = (spikeBase + s * spikeStep) % BLOB_LOBES;
          let dIdx = Math.abs(l - targetIdx);
          if (dIdx > BLOB_LOBES * 0.5) dIdx = BLOB_LOBES - dIdx;
          if (dIdx < 0.75) {
            rMod += 0.24 * (1 - dIdx / 0.75);
          } else if (dIdx < 1.65) {
            rMod -= 0.08 * (1 - (dIdx - 0.75) / 0.9);
          }
        }
        rMod = Math.max(0.66, Math.min(1.44, rMod));
        slot.lobes[l] = rMod;
        slot.contourX[l] = Math.cos(a) * rMod;
        slot.contourY[l] = Math.sin(a) * rMod;
      }

      // Precompute quadratic Bezier midpoints ONCE on creation (0 per-frame trig!)
      for (let l = 0; l < BLOB_LOBES; l++) {
        const next = (l + 1) % BLOB_LOBES;
        slot.contourMidX[l] = (slot.contourX[l] + slot.contourX[next]) * 0.5;
        slot.contourMidY[l] = (slot.contourY[l] + slot.contourY[next]) * 0.5;
      }

      // 2. Precompute 3-5 jagged radial splash fingers strictly outside the 65% clear zone
      const cosSlot = Math.cos(slot.angle);
      const sinSlot = Math.sin(slot.angle);
      let fCount = 0;
      const desiredFingers = Math.min(MAX_FINGERS_PER_BLOB, 3 + Math.floor(this.rng() * 3));
      const fBaseAngle = this.rng() * Math.PI * 2;
      for (let f = 0; f < desiredFingers; f++) {
        const localAng = fBaseAngle + (f / desiredFingers) * Math.PI * 2 + (this.rng() - 0.5) * 0.42;
        const ux = Math.cos(localAng);
        const uy = Math.sin(localAng);
        const startR = 0.78 + this.rng() * 0.16;
        const endR = 1.32 + this.rng() * 0.58;
        const baseHalfW = 0.16 + this.rng() * 0.11;
        const tipR = 0.08 + this.rng() * 0.07;

        // Verify finger tip stays outside the protected 65% clear aim zone in screen space
        const lx = ux * endR * slot.aspect;
        const ly = uy * endR / slot.aspect;
        const tipNx = slot.nx + (lx * cosSlot - ly * sinSlot) * slot.radiusNorm;
        const tipNy = slot.ny + (lx * sinSlot + ly * cosSlot) * slot.radiusNorm;
        if (isInsideVisorClearZone(tipNx, tipNy, slot.radiusNorm * tipR)) continue;

        const fo = fCount * 8;
        slot.fingers[fo] = ux;
        slot.fingers[fo + 1] = uy;
        slot.fingers[fo + 2] = -uy; // perpendicular X
        slot.fingers[fo + 3] = ux;  // perpendicular Y
        slot.fingers[fo + 4] = startR;
        slot.fingers[fo + 5] = endR;
        slot.fingers[fo + 6] = baseHalfW;
        slot.fingers[fo + 7] = tipR;
        fCount++;
      }
      slot.fingerCount = fCount;

      // 3. Precompute 5-8 clustered micro-droplets flung radially around each splat (strictly outside 65% clear zone!)
      let bCount = 0;
      const desiredBeads = 5 + Math.floor(this.rng() * 4); // 5..8
      const clusterAngle = this.rng() * Math.PI * 2;
      for (let attempt = 0; attempt < desiredBeads + 6 && bCount < Math.min(desiredBeads, MAX_BEADS_PER_BLOB); attempt++) {
        // 60% clustered in impact spray direction, 40% scattered around full perimeter
        const ba =
          attempt % 5 < 3
            ? clusterAngle + (this.rng() - 0.5) * 1.45
            : this.rng() * Math.PI * 2;
        const bDist = slot.radiusNorm * (1.24 + this.rng() * 1.15);
        const bRad = slot.radiusNorm * (0.085 + this.rng() * 0.165);
        const bnx = slot.nx + Math.cos(ba) * bDist;
        const bny = slot.ny + Math.sin(ba) * bDist;
        if (bnx < 0.008 || bnx > 0.992 || bny < 0.008 || bny > 0.992) continue;
        if (isInsideVisorClearZone(bnx, bny, bRad)) continue;

        const bo = bCount * 6;
        const isStreakDrop = this.rng() > 0.48;
        slot.beads[bo] = bnx - slot.nx;
        slot.beads[bo + 1] = bny - slot.ny;
        slot.beads[bo + 2] = bRad;
        slot.beads[bo + 3] = ba;
        slot.beads[bo + 4] = isStreakDrop ? 1.45 + this.rng() * 0.55 : 1.0 + this.rng() * 0.18;
        slot.beads[bo + 5] = isStreakDrop ? 0.68 + this.rng() * 0.16 : 0.92 + this.rng() * 0.14;
        bCount++;
      }
      slot.beadCount = bCount;

      // 4. Precompute 1-2 slender downward gravity paint drips bounded outside the 65% clear aim zone!
      const canDripLong = anchor.ny < 0.85 && Math.abs(anchor.nx - 0.5) > 0.24;
      const desiredDrips = canDripLong && this.rng() > 0.35 ? 2 : 1;
      slot.dripCount = desiredDrips;
      for (let d = 0; d < desiredDrips; d++) {
        slot.dripLenNorm[d] = 0;
        slot.dripXOffFrac[d] =
          desiredDrips === 1
            ? (this.rng() - 0.5) * 0.32
            : d === 0
              ? -0.34 + this.rng() * 0.24
              : 0.12 + this.rng() * 0.26;
        const baseMax = canDripLong ? 0.052 + this.rng() * 0.095 : 0.014 + this.rng() * 0.024;
        slot.dripMaxNorm[d] = d === 0 ? baseMax : baseMax * (0.55 + this.rng() * 0.35);
        slot.dripSpeedNorm[d] = (0.018 + this.rng() * 0.024) * (d === 0 ? 1.0 : 0.78);
        slot.dripWidthFrac[d] = (0.14 + this.rng() * 0.09) * (d === 0 ? 1.0 : 0.82);
        slot.dripDelaySec[d] = d === 0 ? 0 : 0.08 + this.rng() * 0.18;
      }

      if (!wasActive) this.activeBlobCount++;
    }

    this.dirty = true;
  }

  /**
   * Triggers the tactile 0.42s left-to-right squeegee/glove wipe animation (`[V]` / `[R]` / `wipevisor`),
   * synced 1:1 with `fpRig.triggerVisorWipe()`.
   */
  triggerWipe(): void {
    this.wipeGeneration++;
    this.wipeActive = true;
    this.wipeElapsed = 0;
    this.activeWipeXNorm = -1;
    this.prevWipeXNorm = -0.08;
    this.wipeHasPigment = this.activeBlobCount > 0;

    // Sample pigment color from most recent active splatter if present
    let youngest = Infinity;
    for (let i = 0; i < MAX_VISOR_BLOBS; i++) {
      const b = this.blobs[i];
      if (b.active && b.age < youngest) {
        youngest = b.age;
        this.wipeLeadPalette = b.palette;
      }
    }

    // Seed 2 subtle microfiber glass polish streaks so wiping feels crisp even on light haze
    if (this.activeBlobCount === 0) {
      this.rimAlpha = Math.max(this.rimAlpha, 0.34);
      this.spawnWipeStreak(0.16, -0.04, this.wipeLeadPalette, false, 0.18);
      this.spawnWipeStreak(0.84, -0.04, this.wipeLeadPalette, false, 0.16);
    }

    this.dirty = true;
  }

  /** Clean alias for `triggerWipe()` (`[V]` / `wipevisor`). */
  wipe(): void {
    this.triggerWipe();
  }

  /**
   * Advances wet visor drips, drying fade, and horizontal squeegee wipe animation, then renders.
   * Strict zero-allocation & 0-redraw instant return when the visor glass is clean!
   */
  update(dtSec: number): void {
    if (this.isClean) return;

    const dt = dtSec > 0.05 ? 0.05 : dtSec < 0 ? 0 : dtSec;

    // 1. Decay peripheral impact flash vignette
    if (this.vignetteAlpha > 0) {
      this.vignetteAlpha = Math.max(0, this.vignetteAlpha - dt * 1.15);
    }

    // 2. Advance horizontal squeegee wipe pass (`0 -> 1`) synced to `VISOR_WIPE_DURATION_SEC` (0.42s)
    let wipeXNorm = -0.2;
    let wipeSweepActive = false;
    let wipeBarAlpha = 0;
    let wipeTailRem = 1.0;

    if (this.wipeActive) {
      this.wipeElapsed += dt;
      const phase = this.wipeElapsed / VISOR_WIPE_DURATION_SEC;

      if (phase >= WIPE_SWIPE_START && phase <= WIPE_SWIPE_END) {
        const swipeT = computeVisorWipeSwipe(phase);
        wipeXNorm = -0.08 + swipeT * 1.16;
        this.activeWipeXNorm = Math.max(0, Math.min(1, swipeT));
        wipeSweepActive = true;
        // Bell-curve visibility strongest across the glass sweep
        wipeBarAlpha = Math.sin(swipeT * Math.PI) * 0.90;

        // Slice & erase splats created prior to this wipe as the horizontal front crosses them!
        for (let i = 0; i < MAX_VISOR_BLOBS; i++) {
          const b = this.blobs[i];
          if (!b.active || b.spawnWipeGen >= this.wipeGeneration) continue;
          if (!b.wiped && b.nx <= wipeXNorm + 0.02) {
            b.wiped = true;
            this.wipeHasPigment = true;
            this.wipeLeadPalette = b.palette;
            this.spawnWipeStreak(
              b.ny,
              Math.max(0, b.nx - 0.02),
              b.palette,
              true,
              Math.min(0.46, b.alpha * 0.56),
            );
          }
          // Retire splat cleanly once the squeegee front clears its right outer edge
          if (b.wiped && b.nx + b.radiusNorm * 1.45 <= wipeXNorm) {
            b.active = false;
            b.alpha = 0;
          }
        }

        // Extend active translucent streaks in lockstep with the moving squeegee front
        for (let i = 0; i < MAX_WIPE_STREAKS; i++) {
          const s = this.streaks[i];
          if (!s.active) continue;
          if (wipeXNorm > s.xEndNorm) {
            s.xEndNorm = Math.min(1.02, wipeXNorm);
          }
        }
        this.prevWipeXNorm = wipeXNorm;
      } else if (phase > WIPE_SWIPE_END) {
        this.activeWipeXNorm = 1;
        // Sweep completed across the full visor: immediately finish erasing all wiped/pre-wipe splats!
        for (let i = 0; i < MAX_VISOR_BLOBS; i++) {
          const b = this.blobs[i];
          if (b.active && (b.wiped || b.spawnWipeGen < this.wipeGeneration)) {
            b.active = false;
            b.alpha = 0;
          }
        }
        // Smoothly evaporate subtle wipe streaks & rim glare during glove return (`0.72 -> 1.00`)
        wipeTailRem = Math.max(0, (1 - phase) / (1 - WIPE_SWIPE_END));
        this.vignetteAlpha *= wipeTailRem;
      } else {
        this.activeWipeXNorm = 0;
      }

      if (this.wipeElapsed >= VISOR_WIPE_DURATION_SEC) {
        this.wipeActive = false;
        this.wipeElapsed = 0;
        this.activeWipeXNorm = -1;
        wipeTailRem = 0;
        for (let i = 0; i < MAX_VISOR_BLOBS; i++) {
          const b = this.blobs[i];
          if (b.active && (b.wiped || b.spawnWipeGen < this.wipeGeneration)) {
            b.active = false;
            b.alpha = 0;
          }
        }
        for (let i = 0; i < MAX_WIPE_STREAKS; i++) {
          this.streaks[i].active = false;
          this.streaks[i].alpha = 0;
        }
      }
    } else {
      this.activeWipeXNorm = -1;
    }

    // 3. Advance active paint splatters (1-2 viscous gravity drips + gradual drying fade)
    let liveBlobs = 0;
    for (let i = 0; i < MAX_VISOR_BLOBS; i++) {
      const b = this.blobs[i];
      if (!b.active) continue;
      b.age += dt;

      if (b.wiped) {
        b.alpha -= dt * 8.5;
      } else {
        // Slowly elongate 1-2 slender downward paint drip streaks while wet (bounded outside 65% clear zone!)
        const isWet = b.age < b.life * 0.68;
        if (isWet) {
          for (let d = 0; d < b.dripCount; d++) {
            if (b.age < b.dripDelaySec[d]) continue;
            const curLen = b.dripLenNorm[d];
            const maxLen = b.dripMaxNorm[d];
            if (curLen >= maxLen) continue;
            const rem = 1 - curLen / Math.max(0.001, maxLen);
            const nextLen = Math.min(maxLen, curLen + b.dripSpeedNorm[d] * (0.28 + rem * 0.72) * dt);
            const dripNx = b.nx + b.dripXOffFrac[d] * b.radiusNorm * b.aspect;
            const tipNy = b.ny + nextLen + b.radiusNorm * 0.52;
            if (tipNy <= 0.99 && !isInsideVisorClearZone(dripNx, tipNy, b.radiusNorm * b.dripWidthFrac[d])) {
              b.dripLenNorm[d] = nextLen;
            }
          }
        }

        // Gradual drying fade after 58% of lifetime
        const lifeT = b.age / b.life;
        if (lifeT > 0.58) {
          const fadeT = (lifeT - 0.58) / 0.42;
          b.alpha = b.maxAlpha * Math.max(0, 1 - fadeT * fadeT);
        }
      }

      if (b.alpha <= 0.008 || b.age >= b.life) {
        b.active = false;
        b.alpha = 0;
      } else {
        liveBlobs++;
      }
    }
    this.activeBlobCount = liveBlobs;

    // 4. Advance & evaporate translucent wipe streaks
    let liveStreaks = 0;
    for (let i = 0; i < MAX_WIPE_STREAKS; i++) {
      const s = this.streaks[i];
      if (!s.active) continue;
      if (wipeTailRem < 1.0) {
        s.alpha = Math.min(s.alpha, s.baseAlpha * wipeTailRem);
      } else {
        const decayRate = wipeSweepActive ? 0.55 : 2.6;
        s.alpha -= dt * decayRate;
      }
      if (s.alpha <= 0.006) {
        s.active = false;
        s.alpha = 0;
      } else {
        liveStreaks++;
      }
    }
    this.activeStreakCount = liveStreaks;

    // 5. Smoothly relax curved thermal goggle rim visibility (crystal clear at wipe completion!)
    const targetRim =
      liveBlobs > 0
        ? Math.min(0.88, 0.34 + liveBlobs * 0.07)
        : wipeSweepActive
          ? 0.42
          : 0;
    if (liveBlobs === 0 && wipeTailRem < 1.0) {
      this.rimAlpha = Math.min(this.rimAlpha, 0.42 * wipeTailRem);
    } else {
      const rimSpeed = targetRim > this.rimAlpha ? 8.0 : 9.0;
      this.rimAlpha += (targetRim - this.rimAlpha) * Math.min(1, dt * rimSpeed);
    }
    if (targetRim === 0 && this.rimAlpha < 0.01) this.rimAlpha = 0;

    // 6. Render active/transition frame (counted once per non-idle pass!)
    this.redrawCount++;
    const ctx = this.ctx;
    if (ctx) {
      const w = this.width;
      const h = this.height;
      ctx.clearRect(0, 0, w, h);

      if (
        liveBlobs > 0 ||
        liveStreaks > 0 ||
        this.vignetteAlpha > 0.005 ||
        this.rimAlpha > 0.005 ||
        wipeSweepActive
      ) {
        if (this.vignetteAlpha > 0.005) {
          this.drawPeripheralVignette(ctx, w, h);
        }
        if (this.rimAlpha > 0.005) {
          this.drawThermalGoggleRim(ctx, w, h, this.rimAlpha);
        }
        if (liveStreaks > 0) {
          this.drawWipeStreaks(ctx, w, h);
        }
        if (liveBlobs > 0) {
          const clipFrontX = wipeSweepActive ? Math.max(0, wipeXNorm * w) : -1;
          this.drawRefractingBlobs(ctx, w, h, clipFrontX);
        }
        if (wipeSweepActive && wipeBarAlpha > 0.01) {
          this.drawSqueegeeWipeBar(ctx, w, h, wipeXNorm, wipeBarAlpha);
        }
      }
    }

    if (
      this.activeBlobCount === 0 &&
      this.activeStreakCount === 0 &&
      this.vignetteAlpha <= 0 &&
      this.rimAlpha <= 0 &&
      !this.wipeActive
    ) {
      this.dirty = false;
    }
  }

  private drawPeripheralVignette(ctx: CanvasRenderingContext2D, w: number, h: number): void {
    const cx = w * 0.5;
    const cy = h * 0.5;
    const minDim = Math.min(w, h);
    // Strict >= 65% clear center opening (innerR = 0.355 * minDim -> 71% diameter untouched!)
    const innerR = minDim * 0.355;
    const outerR = Math.hypot(cx, cy);

    const grad = ctx.createRadialGradient(cx, cy, innerR, cx, cy, outerR);
    grad.addColorStop(0, 'rgba(0, 0, 0, 0)');
    grad.addColorStop(0.45, 'rgba(0, 0, 0, 0)');
    grad.addColorStop(1, this.vignettePalette.glow);

    ctx.save();
    ctx.globalAlpha = this.vignetteAlpha;
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);
    ctx.restore();
  }

  private drawThermalGoggleRim(ctx: CanvasRenderingContext2D, w: number, h: number, alpha: number): void {
    const cx = w * 0.5;
    const cy = h * 0.5;
    const outerR = Math.hypot(cx, cy);
    const innerR = outerR * 0.72;

    // Subtle dark curved polycarbonate goggle mask bezel around outer corners only
    const rimGrad = ctx.createRadialGradient(cx, cy, innerR, cx, cy, outerR * 1.04);
    rimGrad.addColorStop(0, 'rgba(5, 9, 15, 0)');
    rimGrad.addColorStop(0.68, 'rgba(6, 10, 17, 0.14)');
    rimGrad.addColorStop(0.92, 'rgba(5, 8, 14, 0.42)');
    rimGrad.addColorStop(1, 'rgba(3, 5, 10, 0.58)');

    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.fillStyle = rimGrad;
    ctx.fillRect(0, 0, w, h);

    // Subtle dual-pane thermal lens anti-fog edge refraction arc along outer periphery
    if (typeof ctx.ellipse === 'function') {
      ctx.strokeStyle = 'rgba(205, 232, 255, 0.14)';
      ctx.lineWidth = 2.0;
      ctx.beginPath();
      ctx.ellipse(cx, cy, w * 0.485, h * 0.475, 0, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
  }

  /**
   * Traces the precomputed 20-lobe irregular liquid contour using pure scalar multiplies
   * (ZERO `Math.sin` / `Math.cos` calls per frame!).
   */
  private traceOrganicContour(
    ctx: CanvasRenderingContext2D,
    rx: number,
    ry: number,
    slot: VisorBlobSlot,
  ): void {
    const cxArr = slot.contourX;
    const cyArr = slot.contourY;
    const mxArr = slot.contourMidX;
    const myArr = slot.contourMidY;

    ctx.beginPath();
    ctx.moveTo(mxArr[BLOB_LOBES - 1] * rx, myArr[BLOB_LOBES - 1] * ry);
    for (let i = 0; i < BLOB_LOBES; i++) {
      ctx.quadraticCurveTo(cxArr[i] * rx, cyArr[i] * ry, mxArr[i] * rx, myArr[i] * ry);
    }
    ctx.closePath();
  }

  /**
   * Traces the precomputed jagged radial splash fingers bursting outward from the splat edge
   * (ZERO per-frame trig!).
   */
  private drawSplashFingers(
    ctx: CanvasRenderingContext2D,
    rx: number,
    ry: number,
    rPx: number,
    slot: VisorBlobSlot,
    pal: PaintPalette,
  ): void {
    const fArr = slot.fingers;
    for (let f = 0; f < slot.fingerCount; f++) {
      const o = f * 8;
      const ux = fArr[o];
      const uy = fArr[o + 1];
      const px = fArr[o + 2];
      const py = fArr[o + 3];
      const startR = fArr[o + 4];
      const endR = fArr[o + 5];
      const baseHalfW = fArr[o + 6];
      const tipR = fArr[o + 7];

      const sx = ux * startR * rx;
      const sy = uy * startR * ry;
      const ex = ux * endR * rx;
      const ey = uy * endR * ry;
      const midR = (startR + endR) * 0.56;
      const mx = ux * midR * rx;
      const my = uy * midR * ry;

      const bw = baseHalfW * rPx;
      const nw = tipR * rPx * 0.52;
      const tr = Math.max(1.8, tipR * rPx);

      // Tapered splash finger neck connecting body to bulbous impact tip
      ctx.fillStyle = pal.mid;
      ctx.beginPath();
      ctx.moveTo(sx + px * bw, sy + py * bw);
      ctx.quadraticCurveTo(mx + px * nw, my + py * nw, ex + px * tr * 0.72, ey + py * tr * 0.72);
      ctx.lineTo(ex - px * tr * 0.72, ey - py * tr * 0.72);
      ctx.quadraticCurveTo(mx - px * nw, my - py * nw, sx - px * bw, sy - py * bw);
      ctx.closePath();
      ctx.fill();

      // Bulbous glossy paint tip at finger end in strict attacker color
      ctx.fillStyle = pal.rim;
      ctx.beginPath();
      ctx.arc(ex, ey, tr, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = pal.hex;
      ctx.beginPath();
      ctx.arc(ex - ux * tr * 0.12, ey - uy * tr * 0.12, tr * 0.78, 0, Math.PI * 2);
      ctx.fill();

      // Crisp pinpoint wet highlight on finger tip
      ctx.fillStyle = 'rgba(255, 255, 255, 0.76)';
      ctx.beginPath();
      ctx.arc(ex - tr * 0.28, ey - tr * 0.28, Math.max(0.9, tr * 0.30), 0, Math.PI * 2);
      ctx.fill();
    }
  }

  private drawSingleBlob(
    ctx: CanvasRenderingContext2D,
    b: VisorBlobSlot,
    w: number,
    h: number,
    minDim: number,
  ): void {
    const pal = b.palette;
    const x = b.nx * w;
    const y = b.ny * h;
    const rPx = Math.max(8, b.radiusNorm * minDim);
    const rx = rPx * b.aspect;
    const ry = rPx / b.aspect;

    ctx.save();
    ctx.globalAlpha = b.alpha;

    // 1. 1-2 slender downward gravity paint drips with glossy bulbous teardrop tips
    for (let d = 0; d < b.dripCount; d++) {
      const dripNorm = b.dripLenNorm[d];
      if (dripNorm <= 0.003) continue;
      const dripLenPx = dripNorm * h;
      const dripW = Math.max(2.2, rPx * b.dripWidthFrac[d]);
      const dx = x + b.dripXOffFrac[d] * rx;
      const startY = y + ry * 0.42;
      const endY = startY + dripLenPx;

      const dripGrad = ctx.createLinearGradient(dx, startY, dx, endY + dripW);
      dripGrad.addColorStop(0, pal.mid);
      dripGrad.addColorStop(0.65, pal.core);
      dripGrad.addColorStop(1, pal.rim);

      ctx.fillStyle = dripGrad;
      ctx.beginPath();
      ctx.moveTo(dx - dripW * 0.70, startY);
      ctx.quadraticCurveTo(dx - dripW * 0.38, startY + dripLenPx * 0.56, dx - dripW * 0.84, endY);
      ctx.arc(dx, endY, dripW * 0.90, Math.PI, 0, true);
      ctx.quadraticCurveTo(dx + dripW * 0.38, startY + dripLenPx * 0.56, dx + dripW * 0.70, startY);
      ctx.closePath();
      ctx.fill();

      // Translucent meniscus edge + wet specular glint on the bulbous drip bead
      ctx.strokeStyle = pal.fresnel;
      ctx.lineWidth = 0.9;
      ctx.stroke();

      ctx.fillStyle = 'rgba(255, 255, 255, 0.78)';
      ctx.beginPath();
      ctx.arc(dx - dripW * 0.26, endY - dripW * 0.22, Math.max(1.0, dripW * 0.28), 0, Math.PI * 2);
      ctx.fill();
    }

    // 2. Main organic liquid-refracted splat body + jagged splash fingers + glossy wet specular crescent
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(b.angle);

    // Subtle dark contact depth shadow under wet liquid thickness
    ctx.save();
    ctx.translate(2.0, 2.6);
    this.traceOrganicContour(ctx, rx * 1.03, ry * 1.03, b);
    ctx.fillStyle = 'rgba(6, 10, 16, 0.26)';
    ctx.fill();
    ctx.restore();

    // Jagged radial splash fingers bursting outward from the splat perimeter
    if (b.fingerCount > 0) {
      this.drawSplashFingers(ctx, rx, ry, rPx, b, pal);
    }

    // Translucent liquid splat body strictly in attacker's team color hex (glossy interior -> rich meniscus rim)
    this.traceOrganicContour(ctx, rx, ry, b);
    const bodyGrad = ctx.createRadialGradient(
      -rx * 0.16,
      -ry * 0.16,
      rPx * 0.06,
      0,
      0,
      Math.max(rx, ry) * 1.24,
    );
    bodyGrad.addColorStop(0.0, pal.core);
    bodyGrad.addColorStop(0.55, pal.mid);
    bodyGrad.addColorStop(0.86, pal.rim);
    bodyGrad.addColorStop(1.0, pal.rim);
    ctx.fillStyle = bodyGrad;
    ctx.fill();

    // Crisp translucent inner meniscus rim highlight
    ctx.strokeStyle = pal.fresnel;
    ctx.lineWidth = Math.max(1.2, rPx * 0.072);
    ctx.stroke();

    // Curved glossy wet specular crescent along upper-left dome
    ctx.fillStyle = 'rgba(255, 255, 255, 0.62)';
    ctx.beginPath();
    ctx.moveTo(-rx * 0.54, -ry * 0.08);
    ctx.quadraticCurveTo(-rx * 0.42, -ry * 0.56, rx * 0.06, -ry * 0.48);
    ctx.quadraticCurveTo(-rx * 0.26, -ry * 0.36, -rx * 0.38, -ry * 0.04);
    ctx.closePath();
    ctx.fill();

    // Sharp pinpoint wet specular dot + subtle lower-right translucent rim bounce
    ctx.fillStyle = 'rgba(255, 255, 255, 0.88)';
    ctx.beginPath();
    ctx.arc(-rx * 0.44, -ry * 0.24, Math.max(1.4, rPx * 0.082), 0, Math.PI * 2);
    ctx.fill();

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.26)';
    ctx.lineWidth = Math.max(1.0, rPx * 0.045);
    ctx.beginPath();
    ctx.arc(0, 0, Math.min(rx, ry) * 0.66, 0.32, 1.32);
    ctx.stroke();

    ctx.restore();

    // 3. Clustered satellite micro-droplets flung outward around each splat
    const beads = b.beads;
    const canEllipse = typeof ctx.ellipse === 'function';
    for (let k = 0; k < b.beadCount; k++) {
      const o = k * 6;
      const bx = (b.nx + beads[o]) * w;
      const by = (b.ny + beads[o + 1]) * h;
      const br = Math.max(1.8, beads[o + 2] * minDim);
      const rot = beads[o + 3];
      const ex = beads[o + 4];
      const ey = beads[o + 5];

      ctx.fillStyle = pal.mid;
      ctx.beginPath();
      if (canEllipse) {
        ctx.ellipse(bx, by, br * ex, br * ey, rot, 0, Math.PI * 2);
      } else {
        ctx.arc(bx, by, br, 0, Math.PI * 2);
      }
      ctx.fill();

      ctx.strokeStyle = pal.fresnel;
      ctx.lineWidth = 0.85;
      ctx.stroke();

      ctx.fillStyle = 'rgba(255, 255, 255, 0.76)';
      ctx.beginPath();
      ctx.arc(bx - br * 0.30, by - br * 0.30, Math.max(0.85, br * 0.28), 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.restore();
  }

  private drawRefractingBlobs(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    wipeClipFrontX: number,
  ): void {
    const minDim = Math.min(w, h);
    const shouldClipPreWipe = wipeClipFrontX > 0 && typeof ctx.clip === 'function';

    // Pass A: Blobs subject to active squeegee wipe — cleanly clipped at the exact moving wipe front!
    if (shouldClipPreWipe) {
      const clipW = Math.max(0, w - wipeClipFrontX);
      if (clipW > 0.5) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(wipeClipFrontX, 0, clipW, h);
        ctx.clip();
        for (let i = 0; i < MAX_VISOR_BLOBS; i++) {
          const b = this.blobs[i];
          if (!b.active || b.alpha <= 0.008 || b.spawnWipeGen >= this.wipeGeneration) continue;
          this.drawSingleBlob(ctx, b, w, h, minDim);
        }
        ctx.restore();
      }
      // Pass B: Any fresh splats that arrived after this wipe started draw cleanly unclipped
      for (let i = 0; i < MAX_VISOR_BLOBS; i++) {
        const b = this.blobs[i];
        if (!b.active || b.alpha <= 0.008 || b.spawnWipeGen < this.wipeGeneration) continue;
        this.drawSingleBlob(ctx, b, w, h, minDim);
      }
      return;
    }

    for (let i = 0; i < MAX_VISOR_BLOBS; i++) {
      const b = this.blobs[i];
      if (!b.active || b.alpha <= 0.008) continue;
      this.drawSingleBlob(ctx, b, w, h, minDim);
    }
  }

  private drawWipeStreaks(ctx: CanvasRenderingContext2D, w: number, h: number): void {
    for (let i = 0; i < MAX_WIPE_STREAKS; i++) {
      const s = this.streaks[i];
      if (!s.active || s.alpha <= 0.006) continue;

      const x0 = s.xStartNorm * w;
      const x1 = s.xEndNorm * w;
      if (x1 - x0 < 4) continue;
      const y = s.ny * h;
      const pal = s.palette;

      const grad = ctx.createLinearGradient(x0, y, x1, y);
      if (s.hasPigment) {
        grad.addColorStop(0, pal.streakZero);
        grad.addColorStop(0.25, pal.streakLead);
        grad.addColorStop(0.85, pal.streakTail);
        grad.addColorStop(1, 'rgba(232, 246, 255, 0.24)');
      } else {
        grad.addColorStop(0, 'rgba(220, 238, 255, 0.0)');
        grad.addColorStop(0.5, 'rgba(225, 242, 255, 0.22)');
        grad.addColorStop(1, 'rgba(255, 255, 255, 0.0)');
      }

      ctx.save();
      ctx.globalAlpha = s.alpha;
      ctx.fillStyle = grad;
      ctx.fillRect(x0, y - s.thicknessPx * 0.5, x1 - x0, s.thicknessPx);
      ctx.restore();
    }
  }

  private drawSqueegeeWipeBar(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    wipeXNorm: number,
    alpha: number,
  ): void {
    const x = wipeXNorm * w;
    const barHalfW = Math.max(18, w * 0.022);
    const pal = this.wipeLeadPalette;

    const grad = ctx.createLinearGradient(x - barHalfW * 1.4, 0, x + barHalfW, 0);
    grad.addColorStop(0.0, 'rgba(220, 240, 255, 0.0)');
    grad.addColorStop(0.42, 'rgba(220, 240, 255, 0.14)');
    grad.addColorStop(
      0.72,
      this.wipeHasPigment ? pal.wipePigment : 'rgba(235, 246, 255, 0.24)',
    );
    grad.addColorStop(0.88, 'rgba(255, 255, 255, 0.42)');
    grad.addColorStop(1.0, 'rgba(255, 255, 255, 0.0)');

    ctx.save();
    ctx.globalAlpha = alpha;
    // Slight curved glove-sweep tilt across the goggle lens + crisp squeegee leading edge
    ctx.translate(x, h * 0.5);
    ctx.rotate(-0.075);
    ctx.fillStyle = grad;
    ctx.fillRect(-barHalfW * 1.4, -h * 0.62, barHalfW * 2.4, h * 1.24);

    // Crisp translucent leading rubber squeegee line
    ctx.fillStyle = 'rgba(240, 250, 255, 0.48)';
    ctx.fillRect(barHalfW * 0.68, -h * 0.62, 2.5, h * 1.24);
    ctx.restore();
  }

  dispose(): void {
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function' && this.onResizeBound) {
      window.removeEventListener('resize', this.onResizeBound);
    }
    this.clear();
  }
}
