// ---------------------------------------------------------------------------
// Wave 8 — Mobile / Pixel 11 Touch Spectate, Demo & Free-Cam Viewer Controller
// 100% XSS-safe (createElement + textContent only), zero GPU blur filters,
// ZERO desktop DOM/listener overhead, Node-testable without jsdom.
// ---------------------------------------------------------------------------

export const MOBILE_VIEWER_BODY_CLASS = 'dp3-mobile-viewer';
export const MOBILE_CANVAS_TOUCH_CLASS = 'dp3-mobile-canvas-touch';
export const MOBILE_VIEWER_STYLE_ID = 'dp3-mobile-viewer-style';
export const MOBILE_FREECAM_PAD_ID = 'dp3-mobile-freecam-pad';
export const MOBILE_LOBBY_BANNER_ID = 'dp3-mobile-lobby-banner';

export const DEFAULT_TOUCH_LOOK_SENS_RAD_PER_PX = 0.0052;
export const MAX_TOUCH_LOOK_PX_PER_EVENT = 90;
export const FREECAM_STICK_SIZE_PX = 96;
export const FREECAM_STICK_DEADZONE = 0.12;

export const DEFAULT_UI_EXCLUDED_SELECTORS: readonly string[] = [
  '.dp3-replay-bar',
  '.dp3-sbh-dock',
  '#lobby',
  `#${MOBILE_FREECAM_PAD_ID}`,
  `#${MOBILE_LOBBY_BANNER_ID}`,
  '#dp3-practice-hud',
  '#dp3-scrim-panel',
  '#dp3-chat-hud',
  'button',
  'a',
  'input',
  'select',
  'textarea',
];

export type MobileViewerMode = 'none' | 'lobby' | 'spectate' | 'replay';

export interface MobileFreeCamFlyInput {
  /** Forward/backward fly axis in [-1..1] (+1 = forward, -1 = backward). */
  forward: number;
  /** Lateral fly axis in [-1..1] (+1 = right, -1 = left). */
  right: number;
  /** Vertical altitude hold axis (-1 = down, 0 = neutral, +1 = up). */
  up: -1 | 0 | 1;
  /** True whenever any fly axis or altitude hold is actively engaged. */
  active: boolean;
}

export interface MobileViewportWindowLike {
  location?: { search?: string };
  innerWidth?: number;
  innerHeight?: number;
  navigator?: { maxTouchPoints?: number };
  matchMedia?: (query: string) => { matches: boolean };
  addEventListener?: (type: string, listener: EventListener) => void;
  removeEventListener?: (type: string, listener: EventListener) => void;
}

export interface MobileViewerOptions {
  /** Optional custom Window for deterministic headless testing. */
  window?: MobileViewportWindowLike | null;
  /** Optional custom Document for deterministic headless testing. */
  document?: Document | null;
  /** Optional target WebGPU/WebGL canvas for single-finger touch-drag camera look. */
  canvas?: HTMLElement | null;
  /** Optional lobby container where the subtle mobile tip pill should mount. */
  lobbyHost?: HTMLElement | null;
  /** Optional explicit override (`true` = force mobile, `false` = force desktop). */
  forceMobile?: boolean;
  /** Touch look sensitivity in radians per CSS pixel (default `0.0052`). */
  touchSensitivityRadPerPx?: number;
  /** Maximum per-event pixel delta clamp to prevent palm-jump camera spins (default `90`). */
  maxPxPerEvent?: number;
  /** Virtual thumb pad deadzone fraction in `[0..0.45]` (default `0.12`). */
  deadzone?: number;
  /** UI selectors excluded from starting canvas touch-drag camera look. */
  excludedSelectors?: readonly string[];
  /**
   * Look delta callback in Q2 Z-up radians, directly additive to `yaw` & `pitch`:
   * dragging right (`dx > 0`) emits negative `deltaYawRad`; dragging up (`dy < 0`) emits positive `deltaPitchRad`.
   */
  onLookDelta?: (deltaYawRad: number, deltaPitchRad: number) => void;
}

export interface TouchLookDelta {
  deltaYawRad: number;
  deltaPitchRad: number;
}

export interface StickVectorResult {
  forward: number;
  right: number;
  knobX: number;
  knobY: number;
  active: boolean;
}

interface PointerEventLike {
  pointerId?: number;
  pointerType?: string;
  clientX: number;
  clientY: number;
  target?: EventTarget | null;
  preventDefault?: () => void;
  stopPropagation?: () => void;
}

interface ElementLike {
  tagName?: string;
  id?: string;
  className?: string;
  parentNode?: ElementLike | null;
  closest?: (selector: string) => Element | null;
  getBoundingClientRect?: () => { left: number; top: number; width: number; height: number };
  setPointerCapture?: (pointerId: number) => void;
  releasePointerCapture?: (pointerId: number) => void;
}

// ---------------------------------------------------------------------------
// Scoped CSS (zero GPU blur filters, respects env(safe-area-inset-*) & hud-clean-mode!)
// ---------------------------------------------------------------------------

export const MOBILE_VIEWER_CSS = `
body.${MOBILE_VIEWER_BODY_CLASS} .controls-hint,
body.${MOBILE_VIEWER_BODY_CLASS} #frametime-wrap,
body.${MOBILE_VIEWER_BODY_CLASS} .hud-top-left,
body.${MOBILE_VIEWER_BODY_CLASS} #room-chip,
body.${MOBILE_VIEWER_BODY_CLASS} #team-goggle-badge,
body.${MOBILE_VIEWER_BODY_CLASS} #spectate-banner,
body.${MOBILE_VIEWER_BODY_CLASS} [data-desktop-only="true"] {
  display: none !important;
}
body.${MOBILE_VIEWER_BODY_CLASS} .hud-top-center {
  top: max(8px, env(safe-area-inset-top, 0px));
  max-width: calc(100vw - 16px);
}
body.${MOBILE_VIEWER_BODY_CLASS} #score-pill {
  padding: 5px 11px;
  gap: 7px;
  font-size: 11px;
}
body.${MOBILE_VIEWER_BODY_CLASS} .hud-top-right {
  top: max(8px, env(safe-area-inset-top, 0px));
  right: max(10px, env(safe-area-inset-right, 0px));
}
body.${MOBILE_VIEWER_BODY_CLASS}.${MOBILE_CANVAS_TOUCH_CLASS} #game-canvas {
  touch-action: none;
  overscroll-behavior: none;
}
#${MOBILE_FREECAM_PAD_ID} {
  position: fixed;
  left: max(16px, env(safe-area-inset-left, 0px));
  right: max(16px, env(safe-area-inset-right, 0px));
  bottom: calc(134px + env(safe-area-inset-bottom, 0px));
  z-index: 22;
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  pointer-events: none;
  user-select: none;
  -webkit-user-select: none;
}
@media (max-width: 640px) {
  body.${MOBILE_VIEWER_BODY_CLASS} .hud-top-right {
    top: calc(74px + env(safe-area-inset-top, 0px));
    right: max(8px, env(safe-area-inset-right, 0px));
  }
  body.${MOBILE_VIEWER_BODY_CLASS} .killfeed {
    max-width: calc(100vw - 16px);
    gap: 3px;
  }
  body.${MOBILE_VIEWER_BODY_CLASS} .killfeed-row {
    font-size: 10px;
    padding: 3px 7px;
  }
  #${MOBILE_FREECAM_PAD_ID} {
    bottom: calc(194px + env(safe-area-inset-bottom, 0px));
  }
}
#${MOBILE_FREECAM_PAD_ID}.dp3-mobile-hidden,
body.hud-clean-mode #${MOBILE_FREECAM_PAD_ID} {
  display: none !important;
}
#${MOBILE_FREECAM_PAD_ID} .dp3-mv-stick {
  position: relative;
  width: ${FREECAM_STICK_SIZE_PX}px;
  height: ${FREECAM_STICK_SIZE_PX}px;
  border-radius: 50%;
  background: rgba(9, 14, 21, 0.72);
  border: 1.5px solid rgba(255, 255, 255, 0.22);
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.45);
  pointer-events: auto;
  touch-action: none;
  display: flex;
  align-items: center;
  justify-content: center;
}
#${MOBILE_FREECAM_PAD_ID} .dp3-mv-stick.dp3-mv-active {
  border-color: rgba(57, 211, 83, 0.72);
  background: rgba(11, 18, 26, 0.84);
}
#${MOBILE_FREECAM_PAD_ID} .dp3-mv-stick-ring {
  position: absolute;
  inset: 14px;
  border-radius: 50%;
  border: 1px dashed rgba(255, 255, 255, 0.14);
  pointer-events: none;
}
#${MOBILE_FREECAM_PAD_ID} .dp3-mv-knob {
  width: 34px;
  height: 34px;
  border-radius: 50%;
  background: rgba(57, 211, 83, 0.84);
  border: 2px solid rgba(236, 253, 245, 0.9);
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.5);
  pointer-events: none;
  transform: translate3d(0px, 0px, 0px);
  will-change: transform;
}
#${MOBILE_FREECAM_PAD_ID} .dp3-mv-stick-label {
  position: absolute;
  bottom: -18px;
  left: 50%;
  transform: translateX(-50%);
  font-family: var(--font-mono, 'JetBrains Mono', monospace);
  font-size: 9px;
  font-weight: 800;
  letter-spacing: 0.08em;
  color: rgba(226, 232, 240, 0.78);
  text-shadow: 0 1px 2px rgba(0, 0, 0, 0.9);
  white-space: nowrap;
  pointer-events: none;
}
#${MOBILE_FREECAM_PAD_ID} .dp3-mv-alt-stack {
  display: flex;
  flex-direction: column;
  gap: 8px;
  pointer-events: auto;
  touch-action: none;
}
#${MOBILE_FREECAM_PAD_ID} .dp3-mv-alt-btn {
  appearance: none;
  width: 48px;
  height: 44px;
  border-radius: 10px;
  background: rgba(9, 14, 21, 0.78);
  border: 1.5px solid rgba(255, 255, 255, 0.22);
  color: #eef3f8;
  font-family: var(--font-mono, 'JetBrains Mono', monospace);
  font-size: 11px;
  font-weight: 800;
  letter-spacing: 0.06em;
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.42);
  pointer-events: auto;
  touch-action: none;
  cursor: pointer;
}
#${MOBILE_FREECAM_PAD_ID} .dp3-mv-alt-btn.dp3-mv-active {
  background: rgba(57, 211, 83, 0.26);
  border-color: rgba(57, 211, 83, 0.82);
  color: #dcfce7;
}
#${MOBILE_LOBBY_BANNER_ID} {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0 0 10px 0;
  padding: 8px 11px;
  border-radius: 8px;
  background: rgba(11, 16, 24, 0.9);
  border: 1px solid rgba(57, 211, 83, 0.36);
  color: #dbe7f3;
  font-family: var(--font-sans, 'Inter', system-ui, -apple-system, sans-serif);
  font-size: 12px;
  line-height: 1.38;
  pointer-events: auto;
}
#${MOBILE_LOBBY_BANNER_ID} .dp3-mv-pill {
  flex: 0 0 auto;
  padding: 2px 6px;
  border-radius: 4px;
  background: rgba(57, 211, 83, 0.16);
  border: 1px solid rgba(57, 211, 83, 0.48);
  color: #39d353;
  font-family: var(--font-mono, 'JetBrains Mono', monospace);
  font-size: 9.5px;
  font-weight: 800;
  letter-spacing: 0.07em;
  text-transform: uppercase;
}
#${MOBILE_LOBBY_BANNER_ID} strong {
  color: #f8fafc;
  font-weight: 700;
}
`;

// ---------------------------------------------------------------------------
// Pure Helpers (Detection, Touch Math, UI Exclusion, Lobby Banner Builder)
// ---------------------------------------------------------------------------

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Parses an explicit `?mobile=1` / `?mobile=0` URL query override for QA and user preference.
 * Returns `true` for `?mobile=1|true|yes`, `false` for `?mobile=0|false|no`, or `null` when unset.
 */
export function parseMobileQueryOverride(search: string | null | undefined): boolean | null {
  if (typeof search !== 'string' || !search.trim()) return null;
  try {
    const clean = search.startsWith('?') ? search : `?${search}`;
    const raw = new URLSearchParams(clean).get('mobile');
    if (raw === null) return null;
    const norm = raw.trim().toLowerCase();
    if (norm === '1' || norm === 'true' || norm === 'yes') return true;
    if (norm === '0' || norm === 'false' || norm === 'no') return false;
  } catch {
    // Ignore malformed query strings
  }
  return null;
}

/**
 * Cleanly detects mobile/phone touch viewports (Pixel 11, iPhone, small touch tablets)
 * while returning `false` on desktop mouse/keyboard viewports (`1920x1080`, `maxTouchPoints === 0`).
 *
 * Precedence:
 * 1. Explicit `?mobile=1` / `?mobile=0` URL override (`parseMobileQueryOverride`)
 * 2. `(pointer: coarse)` CSS media query match
 * 3. `navigator.maxTouchPoints > 0` AND `Math.min(innerWidth, innerHeight) <= 920`
 */
export function detectMobileTouchViewport(win?: MobileViewportWindowLike | null): boolean {
  const target: MobileViewportWindowLike | null =
    win !== undefined
      ? win
      : typeof window !== 'undefined'
        ? (window as unknown as MobileViewportWindowLike)
        : null;
  if (!target) return false;

  const override = parseMobileQueryOverride(target.location?.search);
  if (override !== null) return override;

  try {
    if (typeof target.matchMedia === 'function' && target.matchMedia('(pointer: coarse)').matches) {
      return true;
    }
  } catch {
    // Ignore unsupported matchMedia environments
  }

  const maxTouchPoints = Number(target.navigator?.maxTouchPoints ?? 0);
  const w = Number(target.innerWidth ?? 0);
  const h = Number(target.innerHeight ?? 0);
  const shortEdge = Math.min(w, h);
  if (maxTouchPoints > 0 && shortEdge > 0 && shortEdge <= 920) {
    return true;
  }

  return false;
}

/**
 * Computes calibrated, palm-jump-clamped Q2 Z-up look deltas (`deltaYawRad`, `deltaPitchRad`)
 * from a single touch-drag pixel displacement `(dxPx, dyPx)`.
 */
export function computeTouchLookDelta(
  dxPx: number,
  dyPx: number,
  sensitivityRadPerPx = DEFAULT_TOUCH_LOOK_SENS_RAD_PER_PX,
  maxPxPerEvent = MAX_TOUCH_LOOK_PX_PER_EVENT,
): TouchLookDelta {
  const safeDx = Number.isFinite(dxPx) ? clamp(dxPx, -maxPxPerEvent, maxPxPerEvent) : 0;
  const safeDy = Number.isFinite(dyPx) ? clamp(dyPx, -maxPxPerEvent, maxPxPerEvent) : 0;
  const sens = Number.isFinite(sensitivityRadPerPx) && sensitivityRadPerPx > 0
    ? sensitivityRadPerPx
    : DEFAULT_TOUCH_LOOK_SENS_RAD_PER_PX;
  return {
    deltaYawRad: -safeDx * sens,
    deltaPitchRad: -safeDy * sens,
  };
}

/**
 * Converts a virtual thumb-pad pixel offset `(offsetX, offsetY)` relative to pad center into
 * normalized deadzone-compensated Free-Cam fly axes (`forward: -1..1`, `right: -1..1`) and
 * clamped knob translation pixels.
 */
export function computeStickVector(
  offsetX: number,
  offsetY: number,
  maxRadiusPx: number,
  deadzone = FREECAM_STICK_DEADZONE,
): StickVectorResult {
  const rMax = Math.max(1, Number.isFinite(maxRadiusPx) ? maxRadiusPx : FREECAM_STICK_SIZE_PX * 0.5);
  const dz = clamp(Number.isFinite(deadzone) ? deadzone : FREECAM_STICK_DEADZONE, 0, 0.45);
  const ox = Number.isFinite(offsetX) ? offsetX : 0;
  const oy = Number.isFinite(offsetY) ? offsetY : 0;

  const dist = Math.hypot(ox, oy);
  if (dist < 1e-4) {
    return { forward: 0, right: 0, knobX: 0, knobY: 0, active: false };
  }

  const clampedDist = Math.min(dist, rMax);
  const dirX = ox / dist;
  const dirY = oy / dist;
  const knobX = Math.round(dirX * clampedDist * 10) / 10;
  const knobY = Math.round(dirY * clampedDist * 10) / 10;

  const normMag = clampedDist / rMax;
  if (normMag <= dz) {
    return { forward: 0, right: 0, knobX, knobY, active: false };
  }

  const scaled = clamp((normMag - dz) / (1 - dz), 0, 1);
  // Screen-space +Y is down, so pushing thumb up (dirY < 0) yields positive forward (+1)!
  const forward = clamp(-dirY * scaled, -1, 1);
  const right = clamp(dirX * scaled, -1, 1);
  return { forward, right, knobX, knobY, active: true };
}

function elementMatchesSimpleSelector(el: ElementLike, selector: string): boolean {
  if (selector.startsWith('#')) {
    return el.id === selector.slice(1);
  }
  if (selector.startsWith('.')) {
    const cls = selector.slice(1);
    const raw = typeof el.className === 'string' ? el.className : '';
    if (!raw) return false;
    const parts = raw.split(/\s+/);
    for (let i = 0; i < parts.length; i++) {
      if (parts[i] === cls) return true;
    }
    return false;
  }
  return typeof el.tagName === 'string' && el.tagName.toLowerCase() === selector.toLowerCase();
}

/**
 * Returns `true` if the touch/pointer event originated on a UI button, replay bar, broadcast dock,
 * lobby menu, or virtual control pad so canvas drag-look never steals UI taps.
 */
export function isTouchTargetExcluded(
  target: EventTarget | null | undefined,
  selectors: readonly string[] = DEFAULT_UI_EXCLUDED_SELECTORS,
): boolean {
  let node = target as ElementLike | null | undefined;
  if (!node) return false;

  if (typeof node.closest === 'function') {
    for (let i = 0; i < selectors.length; i++) {
      try {
        if (node.closest(selectors[i])) return true;
      } catch {
        // Ignore unsupported selector syntax
      }
    }
    return false;
  }

  // Headless / lightweight DOM fallback walk up parentNode chain
  while (node) {
    for (let i = 0; i < selectors.length; i++) {
      if (elementMatchesSimpleSelector(node, selectors[i])) return true;
    }
    node = node.parentNode ?? null;
  }
  return false;
}

/**
 * Creates a clean, 100% XSS-safe mobile lobby notice banner (`createElement` + `textContent` only).
 */
export function createMobileLobbyBanner(doc?: Document | null): HTMLElement | null {
  const d = doc !== undefined ? doc : typeof document !== 'undefined' ? document : null;
  if (!d) return null;

  const banner = d.createElement('div');
  banner.id = MOBILE_LOBBY_BANNER_ID;
  banner.setAttribute('role', 'status');

  const pill = d.createElement('span');
  pill.className = 'dp3-mv-pill';
  pill.textContent = 'MOBILE';

  const copy = d.createElement('span');
  copy.appendChild(d.createTextNode('Mobile viewer ready — tap '));
  const strongSpec = d.createElement('strong');
  strongSpec.textContent = 'Spectate';
  copy.appendChild(strongSpec);
  copy.appendChild(d.createTextNode(' or '));
  const strongDemo = d.createElement('strong');
  strongDemo.textContent = 'Watch Demo';
  copy.appendChild(strongDemo);
  copy.appendChild(
    d.createTextNode(' for touch camera controls (desktop keyboard/mouse recommended to play).'),
  );

  banner.appendChild(pill);
  banner.appendChild(copy);
  return banner;
}

// ---------------------------------------------------------------------------
// MobileViewerController
// ---------------------------------------------------------------------------

export class MobileViewerController {
  private readonly win: MobileViewportWindowLike | null;
  private readonly doc: Document | null;
  private readonly mobileActive: boolean;
  private readonly touchSens: number;
  private readonly maxPxPerEvent: number;
  private readonly deadzone: number;
  private readonly excludedSelectors: readonly string[];
  private readonly onLookDelta?: (deltaYawRad: number, deltaPitchRad: number) => void;

  private viewerMode: MobileViewerMode = 'none';
  private freeCamActive = false;
  private disposed = false;

  // Mounted DOM references (all null on desktop!)
  private padRootEl: HTMLElement | null = null;
  private stickEl: HTMLElement | null = null;
  private knobEl: HTMLElement | null = null;
  private upBtnEl: HTMLButtonElement | null = null;
  private downBtnEl: HTMLButtonElement | null = null;
  private lobbyBannerEl: HTMLElement | null = null;
  private styleInjectedByUs = false;

  // Active pointer tracking
  private lookPointerId: number | null = null;
  private lastLookX = 0;
  private lastLookY = 0;
  private stickPointerId: number | null = null;
  private stickCenterX = 0;
  private stickCenterY = 0;
  private stickMaxRadius = FREECAM_STICK_SIZE_PX * 0.5;
  private upPointerId: number | null = null;
  private downPointerId: number | null = null;

  // Zero-allocation reusable Free-Cam fly input struct (safe at 180-360 Hz!)
  private readonly flyInput: MobileFreeCamFlyInput = {
    forward: 0,
    right: 0,
    up: 0,
    active: false,
  };

  private canvasUnbinders: (() => void)[] = [];
  private padUnbinders: (() => void)[] = [];
  private windowUnbinders: (() => void)[] = [];

  constructor(options: MobileViewerOptions = {}) {
    this.win =
      options.window !== undefined
        ? options.window
        : typeof window !== 'undefined'
          ? (window as unknown as MobileViewportWindowLike)
          : null;
    this.doc =
      options.document !== undefined
        ? options.document
        : typeof document !== 'undefined'
          ? document
          : null;
    this.mobileActive =
      options.forceMobile !== undefined
        ? Boolean(options.forceMobile)
        : detectMobileTouchViewport(this.win);
    this.touchSens =
      options.touchSensitivityRadPerPx !== undefined && options.touchSensitivityRadPerPx > 0
        ? options.touchSensitivityRadPerPx
        : DEFAULT_TOUCH_LOOK_SENS_RAD_PER_PX;
    this.maxPxPerEvent =
      options.maxPxPerEvent !== undefined && options.maxPxPerEvent > 0
        ? options.maxPxPerEvent
        : MAX_TOUCH_LOOK_PX_PER_EVENT;
    this.deadzone =
      options.deadzone !== undefined
        ? clamp(options.deadzone, 0, 0.45)
        : FREECAM_STICK_DEADZONE;
    this.excludedSelectors = options.excludedSelectors ?? DEFAULT_UI_EXCLUDED_SELECTORS;
    this.onLookDelta = options.onLookDelta;

    // ZERO desktop overhead: do not inject styles, touch body classes, or attach any listeners!
    if (!this.mobileActive) {
      return;
    }

    this.ensureStyleAndBodyClass();
    this.bindWindowSafetyListeners();
    if (options.canvas) {
      this.attachCanvas(options.canvas);
    }
    if (options.lobbyHost) {
      this.mountLobbyHint(options.lobbyHost);
    }
  }

  isMobileActive(): boolean {
    return this.mobileActive && !this.disposed;
  }

  getViewerMode(): MobileViewerMode {
    return this.viewerMode;
  }

  isFreeCamActive(): boolean {
    return this.freeCamActive;
  }

  isFreeCamPadVisible(): boolean {
    return (
      this.mobileActive &&
      !this.disposed &&
      this.freeCamActive &&
      (this.viewerMode === 'spectate' || this.viewerMode === 'replay')
    );
  }

  /**
   * Zero-allocation read of current Free-Cam touch joystick + UP/DN altitude inputs.
   * Safe to call every frame in `main.ts` at 60–360 Hz!
   */
  getFlyInput(): Readonly<MobileFreeCamFlyInput> {
    return this.flyInput;
  }

  /**
   * Switches active viewer mode (`'none' | 'lobby' | 'spectate' | 'replay'`).
   * Automatically clears any active touch look/fly drags when leaving spectate/replay.
   */
  setViewerMode(mode: MobileViewerMode): void {
    if (this.disposed) return;
    this.viewerMode = mode;
    if (!this.mobileActive) return;

    const inViewer = mode === 'spectate' || mode === 'replay';
    if (!inViewer) {
      this.resetInputs();
    }
    this.syncBodyClasses();
    this.syncFreeCamPadVisibility();
  }

  /**
   * Shows or hides the compact Free-Cam fly pad (ONLY visible when mobile mode is active,
   * `viewerMode` is `'spectate' | 'replay'`, AND `active === true`).
   */
  setFreeCamActive(active: boolean): void {
    if (this.disposed) return;
    const next = Boolean(active);
    this.freeCamActive = next;
    if (!this.mobileActive) return;

    if (!next) {
      this.resetFlyInputs();
    } else if (!this.padRootEl) {
      this.mountFreeCamPad();
    }
    this.syncFreeCamPadVisibility();
  }

  /**
   * Attaches single-finger touch-drag camera look listeners to the target canvas.
   * Complete no-op on desktop (`!isMobileActive()`).
   */
  attachCanvas(canvas: HTMLElement | null): void {
    if (!this.mobileActive || this.disposed) return;
    this.unbindList(this.canvasUnbinders);
    if (!canvas) return;

    const onDown = (raw: Event) => {
      const ev = raw as unknown as PointerEventLike;
      if (this.viewerMode !== 'spectate' && this.viewerMode !== 'replay') return;
      // Ignore desktop mouse pointers so hybrid laptops never double-turn camera
      if (ev.pointerType === 'mouse') return;
      // Ignore secondary touches while a look drag is already active
      if (this.lookPointerId !== null) return;
      if (isTouchTargetExcluded(ev.target, this.excludedSelectors)) return;

      const pid = ev.pointerId ?? 1;
      if (pid === this.stickPointerId || pid === this.upPointerId || pid === this.downPointerId) {
        return;
      }
      this.lookPointerId = pid;
      this.lastLookX = ev.clientX;
      this.lastLookY = ev.clientY;
    };

    const onMove = (raw: Event) => {
      const ev = raw as unknown as PointerEventLike;
      if (this.lookPointerId === null) return;
      if ((ev.pointerId ?? 1) !== this.lookPointerId) return;
      if (this.viewerMode !== 'spectate' && this.viewerMode !== 'replay') {
        this.lookPointerId = null;
        return;
      }
      const dx = ev.clientX - this.lastLookX;
      const dy = ev.clientY - this.lastLookY;
      this.lastLookX = ev.clientX;
      this.lastLookY = ev.clientY;
      if (dx === 0 && dy === 0) return;

      ev.preventDefault?.();
      const { deltaYawRad, deltaPitchRad } = computeTouchLookDelta(
        dx,
        dy,
        this.touchSens,
        this.maxPxPerEvent,
      );
      this.onLookDelta?.(deltaYawRad, deltaPitchRad);
    };

    const onUpOrCancel = (raw: Event) => {
      const ev = raw as unknown as PointerEventLike;
      if (this.lookPointerId !== null && (ev.pointerId ?? 1) === this.lookPointerId) {
        this.lookPointerId = null;
      }
    };

    this.bindOn(canvas, 'pointerdown', onDown, this.canvasUnbinders);
    this.bindOn(canvas, 'pointermove', onMove, this.canvasUnbinders);
    this.bindOn(canvas, 'pointerup', onUpOrCancel, this.canvasUnbinders);
    this.bindOn(canvas, 'pointercancel', onUpOrCancel, this.canvasUnbinders);
  }

  /**
   * Mounts the subtle, non-blocking mobile lobby tip banner inside `host` (e.g. top of `#lobby`).
   * Complete no-op returning `null` on desktop (`!isMobileActive()`).
   */
  mountLobbyHint(host?: HTMLElement | null): HTMLElement | null {
    if (!this.mobileActive || this.disposed || !this.doc) return null;
    if (this.lobbyBannerEl) return this.lobbyBannerEl;

    const banner = createMobileLobbyBanner(this.doc);
    if (!banner) return null;
    this.lobbyBannerEl = banner;

    const target = host ?? this.doc.body ?? this.doc.documentElement;
    if (target) {
      if (typeof target.insertBefore === 'function' && target.firstChild) {
        target.insertBefore(banner, target.firstChild);
      } else {
        target.appendChild(banner);
      }
    }
    return banner;
  }

  /**
   * Mounts the compact on-screen Free-Cam Fly Pad (`#dp3-mobile-freecam-pad`).
   * Automatically called when `setFreeCamActive(true)` is triggered on mobile; no-op on desktop.
   */
  mountFreeCamPad(parent?: HTMLElement | null): HTMLElement | null {
    if (!this.mobileActive || this.disposed || !this.doc) return null;
    if (this.padRootEl) return this.padRootEl;

    const doc = this.doc;
    const root = doc.createElement('div');
    root.id = MOBILE_FREECAM_PAD_ID;
    root.className = this.isFreeCamPadVisible() ? '' : 'dp3-mobile-hidden';
    root.setAttribute('aria-label', 'Mobile Free-Cam Controls');

    // Left circular virtual thumb pad (96x96)
    const stick = doc.createElement('div');
    stick.className = 'dp3-mv-stick';
    stick.setAttribute('role', 'slider');
    stick.setAttribute('aria-label', 'Free-Cam Move Pad');

    const ring = doc.createElement('div');
    ring.className = 'dp3-mv-stick-ring';
    const knob = doc.createElement('div');
    knob.className = 'dp3-mv-knob';
    const label = doc.createElement('span');
    label.className = 'dp3-mv-stick-label';
    label.textContent = 'FLY';
    stick.appendChild(ring);
    stick.appendChild(knob);
    stick.appendChild(label);

    // Right compact UP / DN altitude hold buttons
    const altStack = doc.createElement('div');
    altStack.className = 'dp3-mv-alt-stack';

    const upBtn = doc.createElement('button');
    upBtn.type = 'button';
    upBtn.className = 'dp3-mv-alt-btn';
    upBtn.textContent = 'UP';
    upBtn.setAttribute('aria-label', 'Fly Up');

    const downBtn = doc.createElement('button');
    downBtn.type = 'button';
    downBtn.className = 'dp3-mv-alt-btn';
    downBtn.textContent = 'DN';
    downBtn.setAttribute('aria-label', 'Fly Down');

    altStack.appendChild(upBtn);
    altStack.appendChild(downBtn);

    root.appendChild(stick);
    root.appendChild(altStack);

    // Bind left thumb pad pointer events
    const updateStickFromClient = (clientX: number, clientY: number) => {
      const res = computeStickVector(
        clientX - this.stickCenterX,
        clientY - this.stickCenterY,
        this.stickMaxRadius,
        this.deadzone,
      );
      this.flyInput.forward = res.forward;
      this.flyInput.right = res.right;
      this.updateFlyActiveFlag();
      this.setKnobTransform(res.knobX, res.knobY);
    };

    const onStickDown = (raw: Event) => {
      const ev = raw as unknown as PointerEventLike;
      if (!this.isFreeCamPadVisible()) return;
      if (this.stickPointerId !== null) return;
      ev.stopPropagation?.();
      ev.preventDefault?.();

      const pid = ev.pointerId ?? 2;
      this.stickPointerId = pid;
      const rect = (stick as unknown as ElementLike).getBoundingClientRect?.();
      if (rect && rect.width > 0 && rect.height > 0) {
        this.stickCenterX = rect.left + rect.width * 0.5;
        this.stickCenterY = rect.top + rect.height * 0.5;
        this.stickMaxRadius = Math.min(rect.width, rect.height) * 0.5;
      } else {
        this.stickCenterX = ev.clientX;
        this.stickCenterY = ev.clientY;
        this.stickMaxRadius = FREECAM_STICK_SIZE_PX * 0.5;
      }
      try {
        (stick as unknown as ElementLike).setPointerCapture?.(pid);
      } catch {
        // Ignore capture errors in synthetic events
      }
      stick.className = 'dp3-mv-stick dp3-mv-active';
      updateStickFromClient(ev.clientX, ev.clientY);
    };

    const onStickMove = (raw: Event) => {
      const ev = raw as unknown as PointerEventLike;
      if (this.stickPointerId === null || (ev.pointerId ?? 2) !== this.stickPointerId) return;
      ev.stopPropagation?.();
      ev.preventDefault?.();
      updateStickFromClient(ev.clientX, ev.clientY);
    };

    const onStickEnd = (raw: Event) => {
      const ev = raw as unknown as PointerEventLike;
      if (this.stickPointerId === null || (ev.pointerId ?? 2) !== this.stickPointerId) return;
      ev.stopPropagation?.();
      this.stickPointerId = null;
      this.flyInput.forward = 0;
      this.flyInput.right = 0;
      this.updateFlyActiveFlag();
      stick.className = 'dp3-mv-stick';
      this.setKnobTransform(0, 0);
    };

    this.bindOn(stick, 'pointerdown', onStickDown, this.padUnbinders);
    this.bindOn(stick, 'pointermove', onStickMove, this.padUnbinders);
    this.bindOn(stick, 'pointerup', onStickEnd, this.padUnbinders);
    this.bindOn(stick, 'pointercancel', onStickEnd, this.padUnbinders);

    // Bind UP / DN altitude hold buttons
    const bindAltBtn = (btn: HTMLButtonElement, isUp: boolean) => {
      const onBtnDown = (raw: Event) => {
        const ev = raw as unknown as PointerEventLike;
        if (!this.isFreeCamPadVisible()) return;
        ev.stopPropagation?.();
        ev.preventDefault?.();
        const pid = ev.pointerId ?? (isUp ? 3 : 4);
        if (isUp) this.upPointerId = pid;
        else this.downPointerId = pid;
        btn.className = 'dp3-mv-alt-btn dp3-mv-active';
        this.recomputeAltitudeAxis();
      };
      const onBtnEnd = (raw: Event) => {
        const ev = raw as unknown as PointerEventLike;
        const pid = ev.pointerId ?? (isUp ? 3 : 4);
        if (isUp && this.upPointerId === pid) {
          this.upPointerId = null;
          btn.className = 'dp3-mv-alt-btn';
          this.recomputeAltitudeAxis();
        } else if (!isUp && this.downPointerId === pid) {
          this.downPointerId = null;
          btn.className = 'dp3-mv-alt-btn';
          this.recomputeAltitudeAxis();
        }
      };
      this.bindOn(btn, 'pointerdown', onBtnDown, this.padUnbinders);
      this.bindOn(btn, 'pointerup', onBtnEnd, this.padUnbinders);
      this.bindOn(btn, 'pointercancel', onBtnEnd, this.padUnbinders);
      this.bindOn(btn, 'pointerleave', onBtnEnd, this.padUnbinders);
    };
    bindAltBtn(upBtn, true);
    bindAltBtn(downBtn, false);

    this.padRootEl = root;
    this.stickEl = stick;
    this.knobEl = knob;
    this.upBtnEl = upBtn;
    this.downBtnEl = downBtn;

    const mountTarget = parent ?? doc.body ?? doc.documentElement;
    mountTarget?.appendChild(root);
    return root;
  }

  /**
   * Immediately clears all active touch look & fly pad holds (called on `blur`, `pointercancel`,
   * `setFreeCamActive(false)`, mode exit, and `dispose()`).
   */
  resetInputs(): void {
    this.lookPointerId = null;
    this.resetFlyInputs();
  }

  private resetFlyInputs(): void {
    this.stickPointerId = null;
    this.upPointerId = null;
    this.downPointerId = null;
    this.flyInput.forward = 0;
    this.flyInput.right = 0;
    this.flyInput.up = 0;
    this.flyInput.active = false;
    if (this.stickEl) this.stickEl.className = 'dp3-mv-stick';
    if (this.upBtnEl) this.upBtnEl.className = 'dp3-mv-alt-btn';
    if (this.downBtnEl) this.downBtnEl.className = 'dp3-mv-alt-btn';
    this.setKnobTransform(0, 0);
  }

  private recomputeAltitudeAxis(): void {
    const upHeld = this.upPointerId !== null;
    const downHeld = this.downPointerId !== null;
    this.flyInput.up = upHeld && !downHeld ? 1 : downHeld && !upHeld ? -1 : 0;
    this.updateFlyActiveFlag();
  }

  private updateFlyActiveFlag(): void {
    this.flyInput.active =
      this.flyInput.forward !== 0 || this.flyInput.right !== 0 || this.flyInput.up !== 0;
  }

  private setKnobTransform(x: number, y: number): void {
    if (this.knobEl && this.knobEl.style) {
      this.knobEl.style.transform = `translate3d(${x}px, ${y}px, 0px)`;
    }
  }

  private ensureStyleAndBodyClass(): void {
    if (!this.doc) return;
    const existing =
      typeof this.doc.getElementById === 'function'
        ? this.doc.getElementById(MOBILE_VIEWER_STYLE_ID)
        : null;
    if (!existing) {
      const style = this.doc.createElement('style');
      style.id = MOBILE_VIEWER_STYLE_ID;
      style.textContent = MOBILE_VIEWER_CSS;
      const head = this.doc.head ?? this.doc.documentElement;
      head?.appendChild(style);
      this.styleInjectedByUs = true;
    }
    this.syncBodyClasses();
  }

  private syncBodyClasses(): void {
    const body = this.doc?.body;
    if (!body || !body.classList) return;
    if (this.mobileActive && !this.disposed) {
      body.classList.add(MOBILE_VIEWER_BODY_CLASS);
      const touchCanvas = this.viewerMode === 'spectate' || this.viewerMode === 'replay';
      if (touchCanvas) body.classList.add(MOBILE_CANVAS_TOUCH_CLASS);
      else body.classList.remove(MOBILE_CANVAS_TOUCH_CLASS);
    } else {
      body.classList.remove(MOBILE_VIEWER_BODY_CLASS);
      body.classList.remove(MOBILE_CANVAS_TOUCH_CLASS);
    }
  }

  private syncFreeCamPadVisibility(): void {
    if (!this.padRootEl) return;
    this.padRootEl.className = this.isFreeCamPadVisible() ? '' : 'dp3-mobile-hidden';
  }

  private bindWindowSafetyListeners(): void {
    if (!this.win || typeof this.win.addEventListener !== 'function') return;
    const onBlur = () => this.resetInputs();
    this.win.addEventListener('blur', onBlur);
    this.windowUnbinders.push(() => this.win?.removeEventListener?.('blur', onBlur));
  }

  private bindOn(
    target: EventTarget,
    type: string,
    fn: EventListener,
    bucket: (() => void)[],
  ): void {
    target.addEventListener(type, fn);
    bucket.push(() => target.removeEventListener(type, fn));
  }

  private unbindList(bucket: (() => void)[]): void {
    for (let i = 0; i < bucket.length; i++) {
      bucket[i]();
    }
    bucket.length = 0;
  }

  /**
   * Completely detaches all listeners, removes injected styles & DOM elements, and restores body classes.
   * Safe to invoke multiple times.
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.resetInputs();
    this.unbindList(this.canvasUnbinders);
    this.unbindList(this.padUnbinders);
    this.unbindList(this.windowUnbinders);

    if (this.padRootEl?.parentNode) {
      this.padRootEl.parentNode.removeChild(this.padRootEl);
    }
    if (this.lobbyBannerEl?.parentNode) {
      this.lobbyBannerEl.parentNode.removeChild(this.lobbyBannerEl);
    }
    if (this.styleInjectedByUs && this.doc && typeof this.doc.getElementById === 'function') {
      const styleEl = this.doc.getElementById(MOBILE_VIEWER_STYLE_ID);
      if (styleEl?.parentNode) {
        styleEl.parentNode.removeChild(styleEl);
      }
      this.styleInjectedByUs = false;
    }

    this.syncBodyClasses();
    this.padRootEl = null;
    this.stickEl = null;
    this.knobEl = null;
    this.upBtnEl = null;
    this.downBtnEl = null;
    this.lobbyBannerEl = null;
  }
}
