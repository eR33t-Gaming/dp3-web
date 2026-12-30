import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TOUCH_LOOK_SENS_RAD_PER_PX,
  FREECAM_STICK_DEADZONE,
  FREECAM_STICK_SIZE_PX,
  MAX_TOUCH_LOOK_PX_PER_EVENT,
  MOBILE_CANVAS_TOUCH_CLASS,
  MOBILE_FREECAM_PAD_ID,
  MOBILE_LOBBY_BANNER_ID,
  MOBILE_VIEWER_BODY_CLASS,
  MOBILE_VIEWER_CSS,
  MOBILE_VIEWER_STYLE_ID,
  MobileViewportWindowLike,
  MobileViewerController,
  computeStickVector,
  computeTouchLookDelta,
  detectMobileTouchViewport,
  isTouchTargetExcluded,
  parseMobileQueryOverride,
} from '../apps/client/src/ui/mobileViewer.js';

class MockClassList {
  private readonly set = new Set<string>();
  add(cls: string): void {
    this.set.add(cls);
  }
  remove(cls: string): void {
    this.set.delete(cls);
  }
  contains(cls: string): boolean {
    return this.set.has(cls);
  }
  get size(): number {
    return this.set.size;
  }
}

class MockEl {
  readonly tagName: string;
  id = '';
  type = '';
  className = '';
  readonly classList = new MockClassList();
  readonly style: Record<string, string> = {};
  readonly attrs = new Map<string, string>();
  readonly children: MockEl[] = [];
  parentNode: MockEl | null = null;
  private readonly listeners = new Map<string, Set<EventListener>>();
  private _textContent = '';
  rect = { left: 20, top: 600, width: FREECAM_STICK_SIZE_PX, height: FREECAM_STICK_SIZE_PX };

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
  }

  get firstChild(): MockEl | null {
    return this.children[0] ?? null;
  }

  get textContent(): string {
    if (this.children.length === 0) return this._textContent;
    return this._textContent + this.children.map((c) => c.textContent).join('');
  }
  set textContent(v: string) {
    this._textContent = v;
    if (v === '') this.children.length = 0;
  }

  get innerHTML(): string {
    throw new Error('XSS violation: innerHTML read forbidden');
  }
  set innerHTML(_v: string) {
    throw new Error('XSS violation: innerHTML write forbidden');
  }
  get outerHTML(): string {
    throw new Error('XSS violation: outerHTML read forbidden');
  }
  set outerHTML(_v: string) {
    throw new Error('XSS violation: outerHTML write forbidden');
  }

  setAttribute(k: string, v: string): void {
    this.attrs.set(k, v);
  }
  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null;
  }

  appendChild(child: MockEl): MockEl {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  insertBefore(child: MockEl, ref: MockEl | null): MockEl {
    child.parentNode = this;
    const idx = ref ? this.children.indexOf(ref) : -1;
    if (idx >= 0) this.children.splice(idx, 0, child);
    else this.children.push(child);
    return child;
  }

  removeChild(child: MockEl): MockEl {
    const idx = this.children.indexOf(child);
    if (idx >= 0) this.children.splice(idx, 1);
    child.parentNode = null;
    return child;
  }

  getBoundingClientRect() {
    return this.rect;
  }

  addEventListener(type: string, fn: EventListener): void {
    let bucket = this.listeners.get(type);
    if (!bucket) {
      bucket = new Set();
      this.listeners.set(type, bucket);
    }
    bucket.add(fn);
  }

  removeEventListener(type: string, fn: EventListener): void {
    this.listeners.get(type)?.delete(fn);
  }

  listenerCount(type?: string): number {
    if (type) return this.listeners.get(type)?.size ?? 0;
    let total = 0;
    for (const set of this.listeners.values()) total += set.size;
    return total;
  }

  dispatch(type: string, eventInit: Record<string, unknown> = {}): void {
    const set = this.listeners.get(type);
    if (!set) return;
    const ev = {
      type,
      target: this,
      preventDefault: () => {},
      stopPropagation: () => {},
      ...eventInit,
    } as unknown as Event;
    for (const fn of [...set]) {
      fn(ev);
    }
  }

  findById(id: string): MockEl | null {
    if (this.id === id) return this;
    for (const c of this.children) {
      const hit = c.findById(id);
      if (hit) return hit;
    }
    return null;
  }

  findByClass(cls: string): MockEl | null {
    if (this.className.split(/\s+/).includes(cls)) return this;
    for (const c of this.children) {
      const hit = c.findByClass(cls);
      if (hit) return hit;
    }
    return null;
  }

  findAllByTag(tag: string, out: MockEl[] = []): MockEl[] {
    if (this.tagName === tag.toUpperCase()) out.push(this);
    for (const c of this.children) c.findAllByTag(tag, out);
    return out;
  }
}

function createMockEnv(winConfig: Partial<MobileViewportWindowLike>) {
  const head = new MockEl('head');
  const body = new MockEl('body');
  const winListeners = new Map<string, Set<EventListener>>();

  const win: MobileViewportWindowLike & {
    dispatchWindowEvent: (type: string) => void;
    listenerCount: () => number;
  } = {
    location: { search: '' },
    innerWidth: 1920,
    innerHeight: 1080,
    navigator: { maxTouchPoints: 0 },
    matchMedia: () => ({ matches: false }),
    ...winConfig,
    addEventListener(type: string, fn: EventListener) {
      let s = winListeners.get(type);
      if (!s) {
        s = new Set();
        winListeners.set(type, s);
      }
      s.add(fn);
    },
    removeEventListener(type: string, fn: EventListener) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchWindowEvent(type: string) {
      const s = winListeners.get(type);
      if (!s) return;
      for (const fn of [...s]) fn({ type } as Event);
    },
    listenerCount() {
      let total = 0;
      for (const s of winListeners.values()) total += s.size;
      return total;
    },
  };

  let createdElements = 0;
  const doc = {
    head,
    body,
    documentElement: body,
    createElement(tag: string) {
      createdElements++;
      return new MockEl(tag);
    },
    createTextNode(text: string) {
      const node = new MockEl('#text');
      node.textContent = text;
      return node;
    },
    getElementById(id: string) {
      return head.findById(id) ?? body.findById(id);
    },
  } as unknown as Document;

  return {
    win,
    doc,
    head,
    body,
    getCreatedCount: () => createdElements,
  };
}

describe('Wave 8 — Mobile / Pixel 11 Touch Spectate & Free-Cam Controller', () => {
  it('1. accurately detects desktop vs Pixel 11 portrait/landscape & respects ?mobile=1 / ?mobile=0 overrides', () => {
    expect(parseMobileQueryOverride('')).toBeNull();
    expect(parseMobileQueryOverride('?demo=pbcup.dm2&mobile=1')).toBe(true);
    expect(parseMobileQueryOverride('?mobile=0&spectate=1')).toBe(false);
    expect(parseMobileQueryOverride('mobile=true')).toBe(true);
    expect(parseMobileQueryOverride('mobile=false')).toBe(false);

    // Desktop 1920x1080 mouse/keyboard -> false
    expect(
      detectMobileTouchViewport({
        location: { search: '' },
        innerWidth: 1920,
        innerHeight: 1080,
        navigator: { maxTouchPoints: 0 },
        matchMedia: () => ({ matches: false }),
      }),
    ).toBe(false);

    // Desktop touchscreen monitor (1920x1080, fine pointer, short edge 1080 > 920) -> false
    expect(
      detectMobileTouchViewport({
        location: { search: '' },
        innerWidth: 1920,
        innerHeight: 1080,
        navigator: { maxTouchPoints: 10 },
        matchMedia: () => ({ matches: false }),
      }),
    ).toBe(false);

    // Pixel 11 portrait (412x915, coarse pointer) -> true
    expect(
      detectMobileTouchViewport({
        location: { search: '' },
        innerWidth: 412,
        innerHeight: 915,
        navigator: { maxTouchPoints: 5 },
        matchMedia: (q) => ({ matches: q === '(pointer: coarse)' }),
      }),
    ).toBe(true);

    // Pixel 11 landscape (915x412, touch points fallback even if matchMedia returns false) -> true
    expect(
      detectMobileTouchViewport({
        location: { search: '' },
        innerWidth: 915,
        innerHeight: 412,
        navigator: { maxTouchPoints: 5 },
        matchMedia: () => ({ matches: false }),
      }),
    ).toBe(true);

    // ?mobile=1 forces mobile viewer ON even on desktop 1920x1080
    expect(
      detectMobileTouchViewport({
        location: { search: '?mobile=1' },
        innerWidth: 1920,
        innerHeight: 1080,
        navigator: { maxTouchPoints: 0 },
        matchMedia: () => ({ matches: false }),
      }),
    ).toBe(true);

    // ?mobile=0 forces desktop even on Pixel 11 portrait
    expect(
      detectMobileTouchViewport({
        location: { search: '?mobile=0' },
        innerWidth: 412,
        innerHeight: 915,
        navigator: { maxTouchPoints: 5 },
        matchMedia: () => ({ matches: true }),
      }),
    ).toBe(false);
  });

  it('2. creates ZERO DOM controls, styles, or event listeners on desktop viewports', () => {
    const env = createMockEnv({
      innerWidth: 1920,
      innerHeight: 1080,
      navigator: { maxTouchPoints: 0 },
      matchMedia: () => ({ matches: false }),
    });
    const canvas = new MockEl('canvas');
    const lobby = new MockEl('div');

    const ctrl = new MobileViewerController({
      window: env.win,
      document: env.doc,
      canvas: canvas as unknown as HTMLElement,
      lobbyHost: lobby as unknown as HTMLElement,
    });

    ctrl.setViewerMode('spectate');
    ctrl.setFreeCamActive(true);
    expect(ctrl.mountLobbyHint(lobby as unknown as HTMLElement)).toBeNull();
    expect(ctrl.isMobileActive()).toBe(false);
    expect(ctrl.isFreeCamPadVisible()).toBe(false);
    expect(env.getCreatedCount()).toBe(0);
    expect(canvas.listenerCount()).toBe(0);
    expect(env.win.listenerCount()).toBe(0);
    expect(env.body.classList.size).toBe(0);
    expect(ctrl.getFlyInput()).toEqual({ forward: 0, right: 0, up: 0, active: false });

    ctrl.dispose();
  });

  it('3. translates single-finger canvas touch-drags to clamped Q2 look deltas while ignoring UI controls & mouse pointers', () => {
    // Pure look delta math + palm-jump clamping
    const normal = computeTouchLookDelta(20, -10);
    expect(normal.deltaYawRad).toBeCloseTo(-20 * DEFAULT_TOUCH_LOOK_SENS_RAD_PER_PX, 6);
    expect(normal.deltaPitchRad).toBeCloseTo(10 * DEFAULT_TOUCH_LOOK_SENS_RAD_PER_PX, 6);

    const clamped = computeTouchLookDelta(600, -450);
    expect(clamped.deltaYawRad).toBeCloseTo(
      -MAX_TOUCH_LOOK_PX_PER_EVENT * DEFAULT_TOUCH_LOOK_SENS_RAD_PER_PX,
      6,
    );
    expect(clamped.deltaPitchRad).toBeCloseTo(
      MAX_TOUCH_LOOK_PX_PER_EVENT * DEFAULT_TOUCH_LOOK_SENS_RAD_PER_PX,
      6,
    );

    const env = createMockEnv({
      innerWidth: 412,
      innerHeight: 915,
      navigator: { maxTouchPoints: 5 },
      matchMedia: () => ({ matches: true }),
    });
    const canvas = new MockEl('canvas');
    const deltas: [number, number][] = [];

    const ctrl = new MobileViewerController({
      window: env.win,
      document: env.doc,
      canvas: canvas as unknown as HTMLElement,
      onLookDelta: (dy, dp) => deltas.push([dy, dp]),
    });

    expect(ctrl.isMobileActive()).toBe(true);
    expect(env.body.classList.contains(MOBILE_VIEWER_BODY_CLASS)).toBe(true);
    expect(env.body.classList.contains(MOBILE_CANVAS_TOUCH_CLASS)).toBe(false);

    // Drag in lobby mode -> ignored!
    ctrl.setViewerMode('lobby');
    canvas.dispatch('pointerdown', { pointerId: 1, pointerType: 'touch', clientX: 200, clientY: 300 });
    canvas.dispatch('pointermove', { pointerId: 1, pointerType: 'touch', clientX: 240, clientY: 280 });
    expect(deltas).toHaveLength(0);

    // Enter replay mode -> canvas touch class activates and single-finger drag emits crisp look deltas!
    ctrl.setViewerMode('replay');
    expect(env.body.classList.contains(MOBILE_CANVAS_TOUCH_CLASS)).toBe(true);
    canvas.dispatch('pointerdown', { pointerId: 7, pointerType: 'touch', clientX: 200, clientY: 300 });
    // Secondary finger ignored while pointerId 7 is dragging
    canvas.dispatch('pointerdown', { pointerId: 8, pointerType: 'touch', clientX: 100, clientY: 100 });
    canvas.dispatch('pointermove', { pointerId: 8, pointerType: 'touch', clientX: 180, clientY: 180 });
    expect(deltas).toHaveLength(0);

    canvas.dispatch('pointermove', { pointerId: 7, pointerType: 'touch', clientX: 230, clientY: 285 });
    expect(deltas).toHaveLength(1);
    expect(deltas[0][0]).toBeCloseTo(-30 * DEFAULT_TOUCH_LOOK_SENS_RAD_PER_PX, 6);
    expect(deltas[0][1]).toBeCloseTo(15 * DEFAULT_TOUCH_LOOK_SENS_RAD_PER_PX, 6);
    canvas.dispatch('pointerup', { pointerId: 7, pointerType: 'touch', clientX: 230, clientY: 285 });

    // Mouse pointerType ignored so hybrid laptops don't double-turn
    canvas.dispatch('pointerdown', { pointerId: 9, pointerType: 'mouse', clientX: 100, clientY: 100 });
    canvas.dispatch('pointermove', { pointerId: 9, pointerType: 'mouse', clientX: 160, clientY: 140 });
    expect(deltas).toHaveLength(1);

    // Touch originating on UI elements (.dp3-replay-bar, .dp3-sbh-dock, #lobby, #dp3-mobile-freecam-pad) excluded!
    const replayBar = new MockEl('div');
    replayBar.className = 'dp3-replay-bar';
    const scrubChild = new MockEl('span');
    replayBar.appendChild(scrubChild);
    expect(isTouchTargetExcluded(scrubChild as unknown as EventTarget)).toBe(true);

    const dock = new MockEl('div');
    dock.className = 'dp3-sbh-dock';
    expect(isTouchTargetExcluded(dock as unknown as EventTarget)).toBe(true);

    const lobbyEl = new MockEl('div');
    lobbyEl.id = 'lobby';
    expect(isTouchTargetExcluded(lobbyEl as unknown as EventTarget)).toBe(true);

    const padEl = new MockEl('div');
    padEl.id = MOBILE_FREECAM_PAD_ID;
    expect(isTouchTargetExcluded(padEl as unknown as EventTarget)).toBe(true);

    expect(isTouchTargetExcluded(canvas as unknown as EventTarget)).toBe(false);

    canvas.dispatch('pointerdown', {
      pointerId: 10,
      pointerType: 'touch',
      target: scrubChild,
      clientX: 100,
      clientY: 850,
    });
    canvas.dispatch('pointermove', { pointerId: 10, pointerType: 'touch', clientX: 160, clientY: 850 });
    expect(deltas).toHaveLength(1);

    ctrl.dispose();
  });

  it('4. drives normalized Free-Cam joystick + deadzone + UP/DN altitude holds and resets cleanly on cancel/blur/mode switch', () => {
    // Pure stick deadzone & radial normalization math
    const insideDz = computeStickVector(4, -3, 48, FREECAM_STICK_DEADZONE); // r = 5/48 = 0.104 < 0.12
    expect(insideDz.active).toBe(false);
    expect(insideDz.forward).toBe(0);
    expect(insideDz.right).toBe(0);

    const fullUp = computeStickVector(0, -80, 48, FREECAM_STICK_DEADZONE);
    expect(fullUp.active).toBe(true);
    expect(fullUp.forward).toBeCloseTo(1, 5);
    expect(fullUp.right).toBeCloseTo(0, 5);
    expect(fullUp.knobY).toBeCloseTo(-48, 4);

    const diag = computeStickVector(100, -100, 48, FREECAM_STICK_DEADZONE);
    expect(Math.hypot(diag.forward, diag.right)).toBeCloseTo(1, 5);
    expect(diag.forward).toBeGreaterThan(0.7);
    expect(diag.right).toBeGreaterThan(0.7);

    const env = createMockEnv({
      innerWidth: 915,
      innerHeight: 412,
      navigator: { maxTouchPoints: 5 },
      matchMedia: () => ({ matches: true }),
    });
    const ctrl = new MobileViewerController({
      window: env.win,
      document: env.doc,
    });

    // Free-cam pad hidden until BOTH viewerMode is spectate/replay AND freeCamActive is true!
    ctrl.setViewerMode('spectate');
    expect(ctrl.isFreeCamPadVisible()).toBe(false);

    ctrl.setFreeCamActive(true);
    expect(ctrl.isFreeCamPadVisible()).toBe(true);
    const padEl = env.body.findById(MOBILE_FREECAM_PAD_ID)!;
    expect(padEl).not.toBeNull();
    expect(padEl.className).toBe('');

    const stickEl = padEl.findByClass('dp3-mv-stick')!;
    const buttons = padEl.findAllByTag('button');
    const upBtn = buttons.find((b) => b.textContent === 'UP')!;
    const dnBtn = buttons.find((b) => b.textContent === 'DN')!;

    // Zero-allocation check: same flyInput object reference returned across frames
    const flyRef = ctrl.getFlyInput();

    // Stick rect center is (20 + 48, 600 + 48) = (68, 648); push straight forward (y = 600 -> dy = -48)
    stickEl.dispatch('pointerdown', { pointerId: 21, clientX: 68, clientY: 648 });
    stickEl.dispatch('pointermove', { pointerId: 21, clientX: 68, clientY: 600 });
    expect(ctrl.getFlyInput()).toBe(flyRef);
    expect(flyRef.active).toBe(true);
    expect(flyRef.forward).toBeCloseTo(1, 5);
    expect(flyRef.right).toBeCloseTo(0, 5);

    // Hold UP button simultaneously -> up === +1
    upBtn.dispatch('pointerdown', { pointerId: 22, clientX: 860, clientY: 320 });
    expect(flyRef.up).toBe(1);

    // Hold DN simultaneously -> cancels cleanly to 0, release UP -> -1
    dnBtn.dispatch('pointerdown', { pointerId: 23, clientX: 860, clientY: 370 });
    expect(flyRef.up).toBe(0);
    upBtn.dispatch('pointerup', { pointerId: 22 });
    expect(flyRef.up).toBe(-1);

    // pointercancel on stick zeroes forward/right immediately while DN remains held
    stickEl.dispatch('pointercancel', { pointerId: 21 });
    expect(flyRef.forward).toBe(0);
    expect(flyRef.right).toBe(0);
    expect(flyRef.up).toBe(-1);

    // Window blur resets ALL fly inputs immediately!
    env.win.dispatchWindowEvent('blur');
    expect(flyRef).toEqual({ forward: 0, right: 0, up: 0, active: false });

    // Re-engage UP, then disable free-cam -> hides pad & resets input cleanly!
    upBtn.dispatch('pointerdown', { pointerId: 24 });
    expect(flyRef.up).toBe(1);
    ctrl.setFreeCamActive(false);
    expect(ctrl.isFreeCamPadVisible()).toBe(false);
    expect(padEl.className).toBe('dp3-mobile-hidden');
    expect(flyRef).toEqual({ forward: 0, right: 0, up: 0, active: false });

    ctrl.dispose();
  });

  it('5. renders XSS-safe lobby notice, uses ZERO backdrop-filter, respects safe-area insets, and disposes cleanly', () => {
    const srcPath = path.resolve(process.cwd(), 'apps/client/src/ui/mobileViewer.ts');
    const src = fs.readFileSync(srcPath, 'utf8');

    // Hard visual & security guarantees
    expect(src).not.toMatch(/backdrop-filter/i);
    expect(MOBILE_VIEWER_CSS).not.toMatch(/backdrop-filter/i);
    expect(src).not.toMatch(/\binnerHTML\b|\bouterHTML\b|\binsertAdjacentHTML\b/);
    expect(MOBILE_VIEWER_CSS).toContain('env(safe-area-inset-bottom');
    expect(MOBILE_VIEWER_CSS).toContain('env(safe-area-inset-left');
    expect(MOBILE_VIEWER_CSS).toContain('env(safe-area-inset-right');

    const env = createMockEnv({
      innerWidth: 412,
      innerHeight: 915,
      navigator: { maxTouchPoints: 5 },
      matchMedia: () => ({ matches: true }),
    });
    const canvas = new MockEl('canvas');
    const lobbyHost = new MockEl('div');
    const existingChild = new MockEl('div');
    lobbyHost.appendChild(existingChild);

    const ctrl = new MobileViewerController({
      window: env.win,
      document: env.doc,
      canvas: canvas as unknown as HTMLElement,
      lobbyHost: lobbyHost as unknown as HTMLElement,
    });
    ctrl.setViewerMode('spectate');
    ctrl.setFreeCamActive(true);

    // Subtle mobile lobby notice banner mounted cleanly at top of lobbyHost via createElement/textContent!
    const banner = lobbyHost.findById(MOBILE_LOBBY_BANNER_ID)!;
    expect(banner).not.toBeNull();
    expect(lobbyHost.firstChild).toBe(banner);
    expect(banner.textContent).toContain('Mobile viewer ready');
    expect(banner.textContent).toContain('Spectate');
    expect(banner.textContent).toContain('Watch Demo');
    expect(env.head.findById(MOBILE_VIEWER_STYLE_ID)).not.toBeNull();

    // Clean dispose detaches EVERY listener, removes DOM & style, clears body classes, and is idempotent!
    ctrl.dispose();
    ctrl.dispose();

    expect(ctrl.isMobileActive()).toBe(false);
    expect(canvas.listenerCount()).toBe(0);
    expect(env.win.listenerCount()).toBe(0);
    expect(env.body.findById(MOBILE_FREECAM_PAD_ID)).toBeNull();
    expect(lobbyHost.findById(MOBILE_LOBBY_BANNER_ID)).toBeNull();
    expect(env.head.findById(MOBILE_VIEWER_STYLE_ID)).toBeNull();
    expect(env.body.classList.contains(MOBILE_VIEWER_BODY_CLASS)).toBe(false);
    expect(env.body.classList.contains(MOBILE_CANVAS_TOUCH_CLASS)).toBe(false);
  });
});
