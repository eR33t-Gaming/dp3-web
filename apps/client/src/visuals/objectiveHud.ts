import * as THREE from 'three/webgpu';
import { TeamColor, Vec3 } from '@dp3/bsp';
import { FlagSnapshot, WorldSnapshot } from '@dp3/sim';
import { Q2_TO_M, q2ToThreeInto } from '../render/bspMesh.js';
import { TEAM_CSS } from '../render/paintVfx.js';

export type ObjectiveTeamId = 0 | 1 | 2 | 3 | 4;
export type ObjectiveHudMode = 'off' | 'minimal' | 'full';

export const DEFAULT_OBJECTIVE_HUD_MODE: ObjectiveHudMode = 'off';
export const MINIMAL_WAYPOINT_OPACITY = 0.55;

export function normalizeObjectiveHudMode(raw: unknown): ObjectiveHudMode {
  if (typeof raw === 'number') {
    if (raw === 1) return 'minimal';
    if (raw === 2) return 'full';
    return 'off';
  }
  if (typeof raw === 'string') {
    const low = raw.trim().toLowerCase();
    if (low === 'minimal' || low === '1' || low === 'min') return 'minimal';
    if (low === 'full' || low === '2' || low === 'on' || low === 'true') return 'full';
  }
  return 'off';
}

export type ObjectiveTeamColors = Partial<Record<1 | 2 | 3 | 4, TeamColor>> & {
  1: TeamColor;
  2: TeamColor;
};

export interface ObjectiveFlagLike {
  id: string;
  team: ObjectiveTeamId;
  origin: Vec3;
  state: FlagSnapshot['state'];
  carrierId: string | null;
}

export interface ObjectivePlayerLike {
  id: string;
  team: ObjectiveTeamId;
  alive: boolean;
  origin: Vec3;
  ducked: boolean;
}

export interface ObjectiveSnapshotLike {
  teamColors?: ObjectiveTeamColors;
  flags?: readonly ObjectiveFlagLike[];
  players?: readonly ObjectivePlayerLike[];
}

export const CROSSHAIR_FADE_CENTER_OPACITY = 0.18;
export const CROSSHAIR_FADE_NEAR_OPACITY = 0.22;
export const CROSSHAIR_FADE_FAR_OPACITY = 0.94;
export const CROSSHAIR_FADE_INNER_RADIUS_PX = 22;
export const CROSSHAIR_FADE_NEAR_RADIUS_PX = 56;
export const CROSSHAIR_FADE_OUTER_RADIUS_PX = 160;

export interface ObjectiveProjection {
  id: string;
  label: string;
  colorCss: string;
  state: FlagSnapshot['state'];
  screenX: number;
  screenY: number;
  distanceM: number;
  offscreen: boolean;
  arrowAngleDeg: number;
  opacity: number;
  bearingDeg: number;
  visible: boolean;
}

const COMPASS_WIDTH_PX = 296;
const COMPASS_PX_PER_DEG = 2.4; // ~123 deg visible span across the ribbon
const COMPASS_HALF_SPAN_DEG = (COMPASS_WIDTH_PX * 0.5) / COMPASS_PX_PER_DEG;
export const MAX_OBJECTIVE_POOL = 8;
const SCREEN_MARGIN_X = 64;
const SCREEN_MARGIN_Y = 58;

const OBJECTIVE_HUD_STYLE_ID = 'dp3-objective-hud-styles';

const OBJECTIVE_HUD_CSS = `
.dp3-compass-wrap {
  position: relative;
  width: ${COMPASS_WIDTH_PX}px;
  height: 24px;
  border-radius: 999px;
  background: rgba(9, 13, 19, 0.78);
  border: 1px solid rgba(255, 255, 255, 0.11);
  backdrop-filter: blur(8px);
  overflow: hidden;
  pointer-events: none;
  box-shadow: 0 3px 12px rgba(0, 0, 0, 0.32);
}

.dp3-compass-wrap.dp3-compass-floating {
  position: fixed;
  top: 56px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 11;
}

.dp3-compass-viewport {
  position: absolute;
  inset: 0;
  overflow: hidden;
  -webkit-mask-image: linear-gradient(90deg, transparent 0%, #000 14%, #000 86%, transparent 100%);
  mask-image: linear-gradient(90deg, transparent 0%, #000 14%, #000 86%, transparent 100%);
}

.dp3-compass-track {
  position: absolute;
  top: 0;
  left: 0;
  height: 100%;
  will-change: transform;
}

.dp3-compass-tick {
  position: absolute;
  top: 0;
  transform: translateX(-50%);
  display: flex;
  flex-direction: column;
  align-items: center;
  font-family: var(--font-mono, 'JetBrains Mono', ui-monospace, monospace);
  font-size: 9.5px;
  font-weight: 700;
  line-height: 1;
  color: rgba(186, 202, 220, 0.72);
  letter-spacing: 0.04em;
}

.dp3-compass-tick.major {
  color: #f0f6fc;
  font-size: 10.5px;
  font-weight: 800;
}

.dp3-compass-tick.north {
  color: var(--signal, #39d353);
}

.dp3-compass-notch {
  width: 1px;
  height: 4px;
  background: rgba(255, 255, 255, 0.34);
  margin-bottom: 2px;
}

.dp3-compass-tick.major .dp3-compass-notch {
  height: 5px;
  width: 1.5px;
  background: rgba(255, 255, 255, 0.78);
}

.dp3-compass-tick.north .dp3-compass-notch {
  background: var(--signal, #39d353);
}

.dp3-compass-center-pin {
  position: absolute;
  top: 0;
  left: 50%;
  width: 0;
  height: 0;
  margin-left: -4px;
  border-left: 4px solid transparent;
  border-right: 4px solid transparent;
  border-top: 5px solid var(--signal, #39d353);
  z-index: 3;
}

.dp3-compass-pip {
  position: absolute;
  bottom: 2px;
  left: 50%;
  width: 7px;
  height: 7px;
  margin-left: -3.5px;
  border-radius: 2px;
  border: 1px solid rgba(0, 0, 0, 0.85);
  box-shadow: 0 0 6px rgba(0, 0, 0, 0.7);
  will-change: transform, opacity;
  z-index: 2;
  display: none;
}

.dp3-obj-layer {
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: 9;
  overflow: hidden;
}

.dp3-obj-chevron {
  position: absolute;
  top: 0;
  left: 0;
  display: none;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  pointer-events: none;
  will-change: transform, opacity;
  font-family: var(--font-mono, 'JetBrains Mono', ui-monospace, monospace);
  --dp3-obj-color: #ffd24c;
}

.dp3-obj-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 6px;
  border-radius: 5px;
  background: rgba(8, 12, 18, 0.84);
  border: 1px solid var(--dp3-obj-color);
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.45);
  color: #f4f8fc;
  font-size: 9.5px;
  font-weight: 800;
  letter-spacing: 0.06em;
  white-space: nowrap;
}

.dp3-obj-diamond {
  width: 7px;
  height: 7px;
  background: var(--dp3-obj-color);
  transform: rotate(45deg);
  flex-shrink: 0;
}

.dp3-obj-dist {
  color: rgba(215, 228, 242, 0.86);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.dp3-obj-arrow {
  width: 0;
  height: 0;
  border-left: 4.5px solid transparent;
  border-right: 4.5px solid transparent;
  border-top: 6px solid var(--dp3-obj-color);
  filter: drop-shadow(0 1px 2px rgba(0, 0, 0, 0.85));
  will-change: transform;
}

.dp3-obj-layer.dp3-obj-minimal .dp3-obj-badge {
  gap: 0;
  padding: 1px 5px;
  border-radius: 999px;
  background: rgba(8, 12, 18, 0.48);
  border: 1px solid rgba(255, 255, 255, 0.12);
  box-shadow: none;
  color: var(--dp3-obj-color);
  font-size: 11px;
  line-height: 1.15;
}

.dp3-obj-layer.dp3-obj-minimal .dp3-obj-diamond,
.dp3-obj-layer.dp3-obj-minimal .dp3-obj-dist,
.dp3-obj-layer.dp3-obj-minimal .dp3-obj-arrow {
  display: none;
}
`;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Wraps an angle in degrees into (-180, 180]. */
export function wrapSignedDegrees(deg: number): number {
  let d = ((deg + 180) % 360 + 360) % 360 - 180;
  if (d <= -180) d += 360;
  return d;
}

/** Normalizes a compass bearing in degrees into [0, 360). */
export function normalizeBearingDeg(deg: number): number {
  return ((deg % 360) + 360) % 360;
}

/**
 * Computes clockwise compass bearing in degrees [0, 360) from a Three.js horizontal vector.
 * Convention: North = -Z (Q2 +Y) -> 0°, East = +X (Q2 +X) -> 90°, South = +Z -> 180°, West = -X -> 270°.
 */
export function computeBearingDegFromThree(dx: number, dz: number): number {
  return normalizeBearingDeg((Math.atan2(dx, -dz) * 180) / Math.PI);
}

/**
 * Competitive Crosshair Fade curve.
 *
 * Smoothly fades objective chevrons near viewport center down to `0.22` opacity
 * (and `0.18` right over the center dot) so flags/objectives NEVER obscure an enemy behind them!
 */
export function computeCrosshairFadeOpacity(
  screenX: number,
  screenY: number,
  viewportW: number,
  viewportH: number,
): number {
  const distPx = Math.hypot(screenX - viewportW * 0.5, screenY - viewportH * 0.5);
  if (distPx <= CROSSHAIR_FADE_INNER_RADIUS_PX) {
    return CROSSHAIR_FADE_CENTER_OPACITY;
  }
  if (distPx <= CROSSHAIR_FADE_NEAR_RADIUS_PX) {
    const t =
      (distPx - CROSSHAIR_FADE_INNER_RADIUS_PX) /
      (CROSSHAIR_FADE_NEAR_RADIUS_PX - CROSSHAIR_FADE_INNER_RADIUS_PX);
    return CROSSHAIR_FADE_CENTER_OPACITY + (CROSSHAIR_FADE_NEAR_OPACITY - CROSSHAIR_FADE_CENTER_OPACITY) * t;
  }
  if (distPx >= CROSSHAIR_FADE_OUTER_RADIUS_PX) {
    return CROSSHAIR_FADE_FAR_OPACITY;
  }
  const t =
    (distPx - CROSSHAIR_FADE_NEAR_RADIUS_PX) /
    (CROSSHAIR_FADE_OUTER_RADIUS_PX - CROSSHAIR_FADE_NEAR_RADIUS_PX);
  const smooth = t * t * (3 - 2 * t);
  return CROSSHAIR_FADE_NEAR_OPACITY + (CROSSHAIR_FADE_FAR_OPACITY - CROSSHAIR_FADE_NEAR_OPACITY) * smooth;
}

function ensureObjectiveHudStyles(): void {
  if (typeof document === 'undefined' || !document.head) return;
  if (document.getElementById(OBJECTIVE_HUD_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = OBJECTIVE_HUD_STYLE_ID;
  style.textContent = OBJECTIVE_HUD_CSS;
  document.head.appendChild(style);
}

interface PooledChevronDom {
  root: HTMLElement;
  badge: HTMLElement;
  labelEl: HTMLElement;
  distEl: HTMLElement;
  arrowEl: HTMLElement;
  pipEl: HTMLElement;
  visible: boolean;
  pipVisible: boolean;
  lastQx: number;
  lastQy: number;
  lastOpKey: number;
  lastColor: string;
  lastLabel: string;
  lastDistInt: number;
  lastArrowDeg: number;
  lastPipX: number;
  lastPipDim: number;
}

const DEFAULT_TEAM_COLORS: Record<1 | 2 | 3 | 4, TeamColor> = {
  1: 'purple',
  2: 'blue',
  3: 'yellow',
  4: 'red',
};

/**
 * Resolves a flag/team color across 2-team & 4-team CTF cleanly without color collisions.
 */
export function resolveObjectiveTeamColor(
  team: ObjectiveTeamId,
  teamColors?: ObjectiveTeamColors,
): TeamColor {
  if (team === 0) return 'yellow';
  const explicit = teamColors?.[team];
  if (explicit) return explicit;
  if (team === 4 && teamColors?.[1] === 'purple') return 'red';
  if (team === 4) return 'purple';
  return DEFAULT_TEAM_COLORS[team];
}

// Scratch math objects (ZERO per-frame heap allocations!)
const SCRATCH_WORLD = new THREE.Vector3();
const SCRATCH_VIEW = new THREE.Vector3();
const SCRATCH_NDC = new THREE.Vector3();
const SCRATCH_FWD = new THREE.Vector3();
const SCRATCH_Q2: Vec3 = [0, 0, 0];

/**
 * Projects a single world point (Three.js meters) to viewport pixels with clean behind-camera
 * clamping + directional edge arrow angle + competitive crosshair-fade opacity.
 * Writes directly into `out` with ZERO allocations.
 */
export function projectObjectiveToScreenInto(
  camera: THREE.Camera,
  worldPosThree: THREE.Vector3,
  viewportW: number,
  viewportH: number,
  out: ObjectiveProjection,
  skipMatrixUpdate = false,
): ObjectiveProjection {
  if (!skipMatrixUpdate) {
    camera.updateMatrixWorld();
  }
  const halfW = viewportW * 0.5;
  const halfH = viewportH * 0.5;

  // Distance in meters from camera to objective
  const camPos = camera.position;
  out.distanceM = Math.hypot(
    worldPosThree.x - camPos.x,
    worldPosThree.y - camPos.y,
    worldPosThree.z - camPos.z,
  );
  out.bearingDeg = computeBearingDegFromThree(
    worldPosThree.x - camPos.x,
    worldPosThree.z - camPos.z,
  );

  // Transform to camera view space (-Z is forward)
  SCRATCH_VIEW.copy(worldPosThree).applyMatrix4(camera.matrixWorldInverse);
  const inFront = SCRATCH_VIEW.z < -0.05;

  let sx: number;
  let sy: number;
  let offscreen = false;

  if (inFront) {
    SCRATCH_NDC.copy(SCRATCH_VIEW).applyMatrix4(camera.projectionMatrix);
    sx = (SCRATCH_NDC.x * 0.5 + 0.5) * viewportW;
    sy = (-SCRATCH_NDC.y * 0.5 + 0.5) * viewportH;
    offscreen =
      sx < SCREEN_MARGIN_X ||
      sx > viewportW - SCREEN_MARGIN_X ||
      sy < SCREEN_MARGIN_Y ||
      sy > viewportH - SCREEN_MARGIN_Y;
  } else {
    // Behind camera: push outward along view-space direction so edge arrow never flips!
    offscreen = true;
    let dx = SCRATCH_VIEW.x;
    let dy = -SCRATCH_VIEW.y;
    const len = Math.hypot(dx, dy);
    if (len < 1e-4) {
      dx = 0;
      dy = 1;
    } else {
      dx /= len;
      dy /= len;
    }
    sx = halfW + dx * Math.max(viewportW, viewportH);
    sy = halfH + dy * Math.max(viewportW, viewportH);
  }

  if (offscreen) {
    const dx = sx - halfW;
    const dy = sy - halfH;
    const maxDx = Math.max(16, halfW - SCREEN_MARGIN_X);
    const maxDy = Math.max(16, halfH - SCREEN_MARGIN_Y);
    const scaleX = Math.abs(dx) > 1e-4 ? maxDx / Math.abs(dx) : Infinity;
    const scaleY = Math.abs(dy) > 1e-4 ? maxDy / Math.abs(dy) : Infinity;
    const k = Math.min(scaleX, scaleY, 1);
    sx = halfW + dx * k;
    sy = halfH + dy * k;
    // Arrow points outward toward off-screen objective (default arrow points down = +90deg in screen coords)
    out.arrowAngleDeg = (Math.atan2(dy, dx) * 180) / Math.PI - 90;
  } else {
    out.arrowAngleDeg = 0; // Points straight down onto the on-screen flag/carrier
  }

  let clampedX = clamp(sx, SCREEN_MARGIN_X, Math.max(SCREEN_MARGIN_X, viewportW - SCREEN_MARGIN_X));
  let clampedY = clamp(sy, SCREEN_MARGIN_Y, Math.max(SCREEN_MARGIN_Y, viewportH - SCREEN_MARGIN_Y));
  const safeBot = Math.max(SCREEN_MARGIN_Y, viewportH - 48);

  // Keep BOTH on-screen & off-screen objective pills strictly clear of the top-center
  // score pill, match clock, goggle badge, and alive-counter strip (~430px centered band).
  // Chevrons anchor via translate3d(-50%, -100%, 0), so y >= 128 keeps their top edge clear!
  if (Math.abs(clampedX - halfW) <= 215 && clampedY < 128) {
    clampedY = Math.min(safeBot, 128);
  }

  // Keep off-screen edge chevrons strictly clear of HUD corner panels (killfeed, perf stack, weapon panel)
  if (offscreen) {
    if (clampedX > viewportW - 360 && clampedY < 196) {
      clampedY = Math.min(safeBot, 196);
    } else if (clampedX < 296 && clampedY < 226) {
      clampedY = Math.min(safeBot, 226);
    } else if (clampedX > viewportW - 328 && clampedY > viewportH - 168) {
      clampedY = Math.max(SCREEN_MARGIN_Y, viewportH - 168);
    } else if (clampedY > safeBot) {
      clampedY = safeBot;
    }
  }

  out.screenX = clampedX;
  out.screenY = clampedY;
  out.offscreen = offscreen;
  out.opacity = offscreen
    ? CROSSHAIR_FADE_FAR_OPACITY
    : computeCrosshairFadeOpacity(out.screenX, out.screenY, viewportW, viewportH);
  out.visible = true;
  return out;
}

const CARDINAL_LABELS: Record<number, string> = {
  0: 'N',
  45: 'NE',
  90: 'E',
  135: 'SE',
  180: 'S',
  225: 'SW',
  270: 'W',
  315: 'NW',
};

/**
 * Esports Compass Ribbon + Crosshair-Fading World-Space Objective Chevrons.
 *
 * - Top-center bearing bar (`N / NE / E / SE / S / SW / W / NW` + 15° ticks + flag pips).
 * - World-space CTF flag & flag-carrier chevrons clamped cleanly to margins when off-screen.
 * - Crosshair fade smoothly dims any chevron near viewport center down to `0.22` (`0.18` at dot).
 * - Strictly GPU-composited (`translate3d`, `opacity`) with dirty-checking for 0 layout reflow at 180Hz.
 */
export class ObjectiveHud {
  private mode: ObjectiveHudMode = DEFAULT_OBJECTIVE_HUD_MODE;
  private anyVisible = false;
  private compassWrap: HTMLElement | null = null;
  private compassTrack: HTMLElement | null = null;
  private objLayer: HTMLElement | null = null;
  private readonly pool: PooledChevronDom[] = [];
  private readonly projections: ObjectiveProjection[] = [];

  private lastTrackX = NaN;
  private mounted = false;
  private cachedViewportW = typeof window !== 'undefined' ? window.innerWidth || 1280 : 1280;
  private cachedViewportH = typeof window !== 'undefined' ? window.innerHeight || 720 : 720;
  private onResizeBound: (() => void) | null = null;

  constructor(initialMode: ObjectiveHudMode = DEFAULT_OBJECTIVE_HUD_MODE) {
    this.mode = normalizeObjectiveHudMode(initialMode);
    for (let i = 0; i < MAX_OBJECTIVE_POOL; i++) {
      this.projections.push({
        id: '',
        label: '',
        colorCss: TEAM_CSS.yellow,
        state: 'home',
        screenX: 0,
        screenY: 0,
        distanceM: 0,
        offscreen: false,
        arrowAngleDeg: 0,
        opacity: 0,
        bearingDeg: 0,
        visible: false,
      });
    }
  }

  getMode(): ObjectiveHudMode {
    return this.mode;
  }

  setMode(mode: ObjectiveHudMode | string | number): ObjectiveHudMode {
    const next = normalizeObjectiveHudMode(mode);
    this.mode = next;
    this.syncModeDom();
    if (next === 'off') {
      this.hideAll();
    } else {
      // Force label/opacity re-sync when switching between minimal and full
      for (let i = 0; i < this.pool.length; i++) {
        this.pool[i].lastLabel = '';
        this.pool[i].lastOpKey = -1;
      }
    }
    return next;
  }

  private syncModeDom(): void {
    const show = this.mode !== 'off';
    if (this.compassWrap) {
      this.compassWrap.style.display = show ? '' : 'none';
    }
    if (this.objLayer) {
      this.objLayer.style.display = show ? '' : 'none';
      this.objLayer.classList.toggle('dp3-obj-minimal', this.mode === 'minimal');
    }
  }

  private hideAll(): void {
    for (let i = 0; i < MAX_OBJECTIVE_POOL; i++) {
      this.projections[i].visible = false;
      this.projections[i].opacity = 0;
      if (this.mounted && i < this.pool.length) {
        const dom = this.pool[i];
        if (dom.visible) {
          dom.visible = false;
          dom.root.style.display = 'none';
        }
        if (dom.pipVisible) {
          dom.pipVisible = false;
          dom.pipEl.style.display = 'none';
        }
      }
    }
    this.anyVisible = false;
  }

  /** Read-only view of the current frame's projected objectives (useful for tests & QA). */
  getProjections(): readonly ObjectiveProjection[] {
    return this.projections;
  }

  mount(hudRoot: HTMLElement): void {
    this.unmount();
    ensureObjectiveHudStyles();

    // 1. Build top-center compass ribbon (inserts cleanly below .score-pill in .hud-top-center!)
    const wrap = document.createElement('div');
    wrap.className = 'dp3-compass-wrap';
    wrap.setAttribute('aria-hidden', 'true');

    const pin = document.createElement('div');
    pin.className = 'dp3-compass-center-pin';
    wrap.appendChild(pin);

    const viewport = document.createElement('div');
    viewport.className = 'dp3-compass-viewport';
    const track = document.createElement('div');
    track.className = 'dp3-compass-track';

    // Pre-build 3 contiguous 360° cycles (-360..+720) so scrolling is ONE translate3d per frame!
    for (let deg = -360; deg <= 720; deg += 15) {
      const norm = normalizeBearingDeg(deg);
      const label = CARDINAL_LABELS[norm];
      const tick = document.createElement('div');
      const isMajor = label !== undefined;
      const isNorth = norm === 0;
      tick.className = `dp3-compass-tick${isMajor ? ' major' : ''}${isNorth ? ' north' : ''}`;
      // Offset +360 so deg=-360 sits at x=0
      tick.style.left = `${(deg + 360) * COMPASS_PX_PER_DEG}px`;

      const notch = document.createElement('span');
      notch.className = 'dp3-compass-notch';
      tick.appendChild(notch);

      if (isMajor) {
        const lbl = document.createElement('span');
        lbl.textContent = label;
        tick.appendChild(lbl);
      } else if (norm % 30 === 0) {
        const lbl = document.createElement('span');
        lbl.textContent = String(norm);
        tick.appendChild(lbl);
      }
      track.appendChild(tick);
    }

    viewport.appendChild(track);
    wrap.appendChild(viewport);

    const topCenter = hudRoot.querySelector('.hud-top-center');
    const scorePill = topCenter?.querySelector('.score-pill');
    if (topCenter && scorePill && scorePill.parentNode === topCenter) {
      topCenter.insertBefore(wrap, scorePill.nextSibling);
    } else if (topCenter) {
      topCenter.insertBefore(wrap, topCenter.firstChild);
    } else {
      wrap.classList.add('dp3-compass-floating');
      hudRoot.appendChild(wrap);
    }

    // 2. Build pooled world-space chevron layer + compass flag pips
    const layer = document.createElement('div');
    layer.className = 'dp3-obj-layer';
    layer.setAttribute('aria-hidden', 'true');
    hudRoot.appendChild(layer);

    this.pool.length = 0;
    for (let i = 0; i < MAX_OBJECTIVE_POOL; i++) {
      const root = document.createElement('div');
      root.className = 'dp3-obj-chevron';

      const badge = document.createElement('div');
      badge.className = 'dp3-obj-badge';
      const diamond = document.createElement('span');
      diamond.className = 'dp3-obj-diamond';
      const labelEl = document.createElement('span');
      const distEl = document.createElement('span');
      distEl.className = 'dp3-obj-dist';
      badge.appendChild(diamond);
      badge.appendChild(labelEl);
      badge.appendChild(distEl);

      const arrowEl = document.createElement('div');
      arrowEl.className = 'dp3-obj-arrow';

      root.appendChild(badge);
      root.appendChild(arrowEl);
      layer.appendChild(root);

      const pipEl = document.createElement('div');
      pipEl.className = 'dp3-compass-pip';
      wrap.appendChild(pipEl);

      this.pool.push({
        root,
        badge,
        labelEl,
        distEl,
        arrowEl,
        pipEl,
        visible: false,
        pipVisible: false,
        lastQx: NaN,
        lastQy: NaN,
        lastOpKey: -1,
        lastColor: '',
        lastLabel: '',
        lastDistInt: -1,
        lastArrowDeg: NaN,
        lastPipX: NaN,
        lastPipDim: -1,
      });
    }

    this.compassWrap = wrap;
    this.compassTrack = track;
    this.objLayer = layer;
    this.lastTrackX = NaN;
    this.mounted = true;
    this.syncModeDom();
    if (this.mode === 'off') {
      this.hideAll();
    }

    if (typeof window !== 'undefined') {
      this.cachedViewportW = window.innerWidth || 1280;
      this.cachedViewportH = window.innerHeight || 720;
      this.onResizeBound = () => {
        this.cachedViewportW = window.innerWidth || 1280;
        this.cachedViewportH = window.innerHeight || 720;
      };
      window.addEventListener('resize', this.onResizeBound, { passive: true });
    }
  }

  unmount(): void {
    if (this.onResizeBound && typeof window !== 'undefined') {
      window.removeEventListener('resize', this.onResizeBound);
      this.onResizeBound = null;
    }
    if (this.compassWrap && this.compassWrap.parentNode) {
      this.compassWrap.parentNode.removeChild(this.compassWrap);
    }
    if (this.objLayer && this.objLayer.parentNode) {
      this.objLayer.parentNode.removeChild(this.objLayer);
    }
    this.pool.length = 0;
    this.compassWrap = null;
    this.compassTrack = null;
    this.objLayer = null;
    this.lastTrackX = NaN;
    this.mounted = false;
  }

  /**
   * Updates compass heading & all active CTF flag / carrier chevrons (2-team or 4-team).
   * Zero per-frame allocations; strictly GPU-composited dirty-checked DOM updates.
   */
  update(
    camera: THREE.Camera,
    snap: ObjectiveSnapshotLike | WorldSnapshot | null,
    localPlayerId: string | null,
    teamColors?: ObjectiveTeamColors,
    viewportW: number = this.cachedViewportW,
    viewportH: number = this.cachedViewportH,
  ): void {
    // Classic DP2 default (`hud_waypoints = 'off'`): 0 visible DOM elements, 0 per-frame projection work!
    if (this.mode === 'off') {
      if (this.anyVisible) {
        this.hideAll();
      }
      return;
    }

    camera.updateMatrixWorld();
    // Compute camera forward bearing in degrees [0, 360)
    camera.getWorldDirection(SCRATCH_FWD);
    const camBearingDeg = computeBearingDegFromThree(SCRATCH_FWD.x, SCRATCH_FWD.z);

    if (this.compassTrack) {
      // deg=0 sits at track offset 360 * PX_PER_DEG; center camBearingDeg at COMPASS_WIDTH_PX / 2
      const rawX = COMPASS_WIDTH_PX * 0.5 - (camBearingDeg + 360) * COMPASS_PX_PER_DEG;
      const quantX = Math.round(rawX * 4) * 0.25;
      if (quantX !== this.lastTrackX) {
        this.lastTrackX = quantX;
        this.compassTrack.style.transform = `translate3d(${quantX}px,0,0)`;
      }
    }

    const activeColors: ObjectiveTeamColors = teamColors ?? snap?.teamColors ?? DEFAULT_TEAM_COLORS;
    const flags = snap?.flags;
    const players = snap?.players;

    let localTeam: ObjectiveTeamId = 0;
    if (localPlayerId && players) {
      for (let i = 0; i < players.length; i++) {
        if (players[i].id === localPlayerId) {
          localTeam = players[i].team;
          break;
        }
      }
    }

    let used = 0;
    if (flags && flags.length > 0) {
      for (let i = 0; i < flags.length && used < MAX_OBJECTIVE_POOL; i++) {
        const fl = flags[i];
        // Never draw an obstructive floating chevron right on top of the local carrier's own face!
        if (fl.state === 'carried' && fl.carrierId && fl.carrierId === localPlayerId) {
          continue;
        }

        let targetX = fl.origin[0];
        let targetY = fl.origin[1];
        let targetZ = fl.origin[2] + 80;
        let label: string;

        if (fl.state === 'carried' && fl.carrierId && players) {
          let carrier: ObjectivePlayerLike | null = null;
          for (let p = 0; p < players.length; p++) {
            if (players[p].id === fl.carrierId) {
              carrier = players[p];
              break;
            }
          }
          if (carrier && carrier.alive) {
            targetX = carrier.origin[0];
            targetY = carrier.origin[1];
            targetZ = carrier.origin[2] + (carrier.ducked ? 52 : 70);
            label = localTeam !== 0 && carrier.team === localTeam ? 'ESCORT' : 'CARRIER';
          } else {
            label = 'CARRIED';
          }
        } else if (fl.state === 'dropped') {
          targetZ = fl.origin[2] + 44;
          label = 'DROPPED';
        } else if (fl.team === 0) {
          label = 'CENTER FLAG';
        } else if (localTeam !== 0 && fl.team === localTeam) {
          label = 'DEFEND';
        } else {
          label = 'CAPTURE';
        }

        const flagTeamColor = resolveObjectiveTeamColor(fl.team, activeColors);
        const colorCss = TEAM_CSS[flagTeamColor] ?? TEAM_CSS.yellow;

        SCRATCH_Q2[0] = targetX;
        SCRATCH_Q2[1] = targetY;
        SCRATCH_Q2[2] = targetZ;
        q2ToThreeInto(SCRATCH_Q2, SCRATCH_WORLD);

        const proj = this.projections[used];
        proj.id = fl.id;
        proj.label = this.mode === 'minimal' ? '⚑' : label;
        proj.colorCss = colorCss;
        proj.state = fl.state;
        projectObjectiveToScreenInto(camera, SCRATCH_WORLD, viewportW, viewportH, proj, true);

        if (this.mode === 'minimal') {
          // Understated icon-only flag pip clamped neatly near top/screen edge — never over crosshairs or peeking lanes!
          const halfW = viewportW * 0.5;
          const topBandY = Math.abs(proj.screenX - halfW) <= 215 ? Math.min(viewportH - 48, 128) : SCREEN_MARGIN_Y;
          if (!proj.offscreen) {
            proj.screenY = topBandY;
          }
          proj.opacity = Math.min(proj.opacity, MINIMAL_WAYPOINT_OPACITY);
        }

        if (this.mounted) {
          this.syncPooledDom(this.pool[used], proj, camBearingDeg);
        }
        used++;
      }
    }
    this.anyVisible = used > 0;

    // Hide any unused pool slots
    for (let i = used; i < MAX_OBJECTIVE_POOL; i++) {
      this.projections[i].visible = false;
      if (this.mounted) {
        const dom = this.pool[i];
        if (dom.visible) {
          dom.visible = false;
          dom.root.style.display = 'none';
        }
        if (dom.pipVisible) {
          dom.pipVisible = false;
          dom.pipEl.style.display = 'none';
        }
      }
    }
  }

  private syncPooledDom(dom: PooledChevronDom, proj: ObjectiveProjection, camBearingDeg: number): void {
    if (!dom.visible) {
      dom.visible = true;
      dom.root.style.display = 'flex';
    }
    if (!dom.pipVisible) {
      dom.pipVisible = true;
      dom.pipEl.style.display = 'block';
    }

    if (proj.colorCss !== dom.lastColor) {
      dom.lastColor = proj.colorCss;
      dom.root.style.setProperty('--dp3-obj-color', proj.colorCss);
      dom.pipEl.style.background = proj.colorCss;
    }

    if (proj.label !== dom.lastLabel) {
      dom.lastLabel = proj.label;
      dom.labelEl.textContent = proj.label;
    }

    const distInt = this.mode === 'minimal' ? 0 : Math.max(1, Math.round(proj.distanceM));
    if (distInt !== dom.lastDistInt) {
      dom.lastDistInt = distInt;
      dom.distEl.textContent = distInt > 0 ? `${distInt}m` : '';
    }

    // Quantize transform to 0.5px using numeric dirty-checks (0 string allocs when unchanged!)
    const qx = Math.round(proj.screenX * 2) * 0.5;
    const qy = Math.round(proj.screenY * 2) * 0.5;
    if (qx !== dom.lastQx || qy !== dom.lastQy) {
      dom.lastQx = qx;
      dom.lastQy = qy;
      dom.root.style.transform = `translate3d(${qx}px,${qy}px,0) translate3d(-50%,-100%,0)`;
    }

    const opInt = Math.round(proj.opacity * 100);
    if (opInt !== dom.lastOpKey) {
      dom.lastOpKey = opInt;
      dom.root.style.opacity = (opInt * 0.01).toFixed(2);
    }

    const arrowDeg = Math.round(proj.arrowAngleDeg);
    if (arrowDeg !== dom.lastArrowDeg) {
      dom.lastArrowDeg = arrowDeg;
      dom.arrowEl.style.transform = `rotate(${arrowDeg}deg)`;
    }

    // Update compact team-colored pip along the compass ribbon
    const relDeg = wrapSignedDegrees(proj.bearingDeg - camBearingDeg);
    const clampedDeg = clamp(relDeg, -COMPASS_HALF_SPAN_DEG + 4, COMPASS_HALF_SPAN_DEG - 4);
    const pipX = Math.round(clampedDeg * COMPASS_PX_PER_DEG * 2) * 0.5;
    if (pipX !== dom.lastPipX) {
      dom.lastPipX = pipX;
      dom.pipEl.style.transform = `translate3d(${pipX}px,0,0) rotate(45deg)`;
    }
    const pipDim = Math.abs(relDeg) > COMPASS_HALF_SPAN_DEG - 2 ? 1 : 0;
    if (pipDim !== dom.lastPipDim) {
      dom.lastPipDim = pipDim;
      dom.pipEl.style.opacity = pipDim ? '0.52' : '0.96';
    }
  }
}

export { Q2_TO_M };
