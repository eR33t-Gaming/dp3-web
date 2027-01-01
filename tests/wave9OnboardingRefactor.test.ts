import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_Q2_M_PITCH,
  GAMMA_MAX,
  GAMMA_MIN,
  UI_SENS_MAX,
  UI_SENS_MIN,
  computeVerticalPitchDelta,
  createDefaultCvarRegistry,
  type StorageLike,
} from '../apps/client/src/console/cvarRegistry.js';
import { KeybindStore } from '../apps/client/src/console/keybindStore.js';
import {
  DEFAULT_POINTER_LOCK_COOLDOWN_MS,
  PointerLockGuard,
  type PointerLockCanvasLike,
} from '../apps/client/src/core/pointerLockGuard.js';
import {
  DEFAULT_CALLSIGN_PREFIXES,
  MAX_CALLSIGN_LENGTH,
  SETTINGS_KEY,
  generateDefaultCallsign,
  loadSettings,
  saveSettings,
} from '../apps/client/src/core/settingsStore.js';
import {
  COMBAT_EVENT_DURATION_MS,
  COMBAT_FEEDBACK_HUD_ROOT_ID,
  COMBAT_FEEDBACK_HUD_STYLE_ID,
  CombatFeedbackHudController,
  DEFAULT_EVENT_ACCENT_HEX,
  DEFAULT_PICKUP_ACCENT_HEX,
  PICKUP_TOAST_DURATION_MS,
  PICKUP_TOAST_MAX_STACK,
  sanitizeAccentHex,
} from '../apps/client/src/ui/combatFeedbackHud.js';
import {
  ControlsPanelController,
  buildAutoexecConfig,
} from '../apps/client/src/ui/controlsPanel.js';
import { formatDemoDisplayTitle } from '../apps/client/src/ui/lobbyMenu.js';
import { formatCameraModeLabel } from '../apps/client/src/replay/replayUi.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

// ============================================================================
// MEMORY STORAGE & LIGHTWEIGHT FAKE DOM HARNESS (ZERO CHROME / ZERO JSDOM)
// ============================================================================

function createMemoryStorage(): StorageLike & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key: string) => (map.has(key) ? map.get(key)! : null),
    setItem: (key: string, value: string) => {
      map.set(key, String(value));
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
}

class FakeClassList {
  private readonly set = new Set<string>();
  add(...tokens: string[]): void {
    for (const t of tokens) if (t) this.set.add(t);
  }
  remove(...tokens: string[]): void {
    for (const t of tokens) this.set.delete(t);
  }
  contains(token: string): boolean {
    return this.set.has(token);
  }
  toggle(token: string, force?: boolean): boolean {
    const next = force === undefined ? !this.set.has(token) : force;
    if (next) this.set.add(token);
    else this.set.delete(token);
    return next;
  }
}

class FakeElement {
  tagName: string;
  id = '';
  private _className = '';
  readonly classList = new FakeClassList();
  readonly style: Record<string, string> = {};
  readonly dataset: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  parentNode: FakeElement | null = null;
  private _textContent = '';
  value = '';
  checked = false;
  title = '';
  type = '';
  width = 0;
  height = 0;
  tabIndex = 0;
  private readonly listeners = new Map<string, ((ev: unknown) => void)[]>();

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
  }

  get firstChild(): FakeElement | null {
    return this.children[0] ?? null;
  }

  get className(): string {
    return this._className;
  }

  set className(val: string) {
    this._className = val;
    for (const tok of val.split(/\s+/)) {
      if (tok) this.classList.add(tok);
    }
  }

  get textContent(): string {
    if (this.children.length === 0) return this._textContent;
    return this._textContent + this.children.map((c) => c.textContent).join('');
  }

  set textContent(val: string) {
    this._textContent = val;
    this.children.length = 0;
  }

  getContext(): null {
    return null;
  }

  appendChild(child: FakeElement): FakeElement {
    if (child.parentElement) child.parentElement.removeChild(child);
    child.parentElement = this;
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  insertBefore(child: FakeElement, ref: FakeElement | null): FakeElement {
    if (!ref) return this.appendChild(child);
    if (child.parentElement) child.parentElement.removeChild(child);
    const idx = this.children.indexOf(ref);
    child.parentElement = this;
    child.parentNode = this;
    if (idx < 0) this.children.push(child);
    else this.children.splice(idx, 0, child);
    return child;
  }

  removeChild(child: FakeElement): FakeElement {
    const idx = this.children.indexOf(child);
    if (idx >= 0) this.children.splice(idx, 1);
    child.parentElement = null;
    child.parentNode = null;
    return child;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
    if (name === 'id') this.id = value;
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  addEventListener(type: string, fn: (ev: unknown) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(fn);
    this.listeners.set(type, arr);
  }

  removeEventListener(type: string, fn: (ev: unknown) => void): void {
    const arr = this.listeners.get(type);
    if (!arr) return;
    const idx = arr.indexOf(fn);
    if (idx >= 0) arr.splice(idx, 1);
  }

  dispatchEvent(type: string, ev: Record<string, unknown> = {}): void {
    const arr = this.listeners.get(type) ?? [];
    for (const fn of [...arr]) {
      fn({ target: this, preventDefault: vi.fn(), stopPropagation: vi.fn(), ...ev });
    }
  }

  private matchesSimpleSelector(selector: string): boolean {
    if (selector.startsWith('#')) return this.id === selector.slice(1);
    if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
    return this.tagName === selector.toUpperCase();
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (node: FakeElement): void => {
      for (const child of node.children) {
        if (child.matchesSimpleSelector(selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function createFakeDocument(): { doc: Document; body: FakeElement; head: FakeElement } {
  const head = new FakeElement('head');
  const body = new FakeElement('body');
  const fakeDoc = {
    head,
    body,
    createElement: (tag: string) => new FakeElement(tag),
    getElementById: (id: string) => body.querySelector(`#${id}`) ?? head.querySelector(`#${id}`),
    querySelector: (sel: string) => body.querySelector(sel) ?? head.querySelector(sel),
    querySelectorAll: (sel: string) => body.querySelectorAll(sel),
  };
  return { doc: fakeDoc as unknown as Document, body, head };
}

// ============================================================================
// 1. NEW WAVE 9 CVARS (cvarRegistry.ts)
// ============================================================================

describe('Wave 9 Phase 1: Classic Q2/DP2 CVars (hand, r_gamma, cl_toggle_crouch, sens bounds)', () => {
  it('registers hand, r_gamma, and cl_toggle_crouch with archiving, validation, and intact m_invert/m_pitch', () => {
    expect(UI_SENS_MIN).toBe(0.1);
    expect(UI_SENS_MAX).toBe(8.0);
    expect(GAMMA_MIN).toBe(0.75);
    expect(GAMMA_MAX).toBe(1.45);

    const storage = createMemoryStorage();
    const cvars = createDefaultCvarRegistry(storage);

    // Sensitivity wide bounds
    expect(cvars.set('sensitivity', 0.1).value).toBeCloseTo(0.1, 5);
    expect(cvars.set('sensitivity', 8.0).value).toBeCloseTo(8.0, 5);
    expect(cvars.set('sensitivity', 10.0).value).toBeCloseTo(10.0, 5);

    // hand: integer 0 | 1 | 2, archive: true
    expect(cvars.getNumber('hand')).toBe(0);
    expect(cvars.getDef('hand')?.archive).toBe(true);
    expect(cvars.set('hand', 1).value).toBe(1);
    expect(cvars.set('hand', 2).value).toBe(2);
    expect(cvars.set('hand', 9).value).toBe(2);
    expect(cvars.set('hand', -3).value).toBe(0);
    expect(cvars.set('hand', 1.4).value).toBe(1);

    // r_gamma: 0.75..1.45, default 1.0, archive: true
    expect(cvars.getNumber('r_gamma')).toBeCloseTo(1.0, 5);
    expect(cvars.getDef('r_gamma')?.archive).toBe(true);
    expect(cvars.set('r_gamma', 1.25).value).toBeCloseTo(1.25, 5);
    expect(cvars.set('r_gamma', 2.5).value).toBeCloseTo(1.45, 5);
    expect(cvars.set('r_gamma', 0.2).value).toBeCloseTo(0.75, 5);
    expect(cvars.set('r_gamma', 1.2).value).toBeCloseTo(1.2, 5);

    // cl_toggle_crouch: boolean default false, archive: true
    expect(cvars.getBoolean('cl_toggle_crouch')).toBe(false);
    expect(cvars.getDef('cl_toggle_crouch')?.archive).toBe(true);
    expect(cvars.set('cl_toggle_crouch', 1).value).toBe(true);
    expect(cvars.getBoolean('cl_toggle_crouch')).toBe(true);

    // Archive round-trip + autoexec export
    const reloaded = createDefaultCvarRegistry(storage);
    expect(reloaded.getNumber('hand')).toBe(1);
    expect(reloaded.getNumber('r_gamma')).toBeCloseTo(1.2, 5);
    expect(reloaded.getBoolean('cl_toggle_crouch')).toBe(true);
    const autoexec = reloaded.exportAutoexec();
    expect(autoexec).toContain('seta hand 1');
    expect(autoexec).toContain('seta r_gamma 1.2');
    expect(autoexec).toContain('seta cl_toggle_crouch 1');

    // Existing m_invert / m_pitch / computeVerticalPitchDelta remain 100% intact
    expect(cvars.getBoolean('m_invert')).toBe(false);
    expect(cvars.getNumber('m_pitch')).toBeCloseTo(DEFAULT_Q2_M_PITCH, 6);
    expect(computeVerticalPitchDelta(-10, 0.002, false, DEFAULT_Q2_M_PITCH)).toBeCloseTo(0.02, 6);
    expect(computeVerticalPitchDelta(-10, 0.002, true, -DEFAULT_Q2_M_PITCH)).toBeCloseTo(-0.02, 6);
  });
});

// ============================================================================
// 2. EXTRACTED SETTINGS STORE & RANDOMIZED CALLSIGN (settingsStore.ts)
// ============================================================================

describe('Wave 9 Phase 1: Extracted Settings Store & Unique Default Callsigns (settingsStore.ts)', () => {
  it('generates varied XSS-safe default callsigns for fresh visitors instead of hardcoding Blitz', () => {
    expect(DEFAULT_CALLSIGN_PREFIXES.length).toBeGreaterThanOrEqual(8);

    const seen = new Set<string>();
    let seq = 0;
    const deterministicRand = () => {
      seq = (seq + 17) % 97;
      return seq / 97;
    };

    for (let i = 0; i < 20; i++) {
      const tag = generateDefaultCallsign(deterministicRand);
      expect(tag).not.toBe('Blitz');
      expect(tag.length).toBeLessThanOrEqual(MAX_CALLSIGN_LENGTH);
      expect(tag).toMatch(/^[A-Za-z]+-\d{3}$/);
      seen.add(tag);
    }
    expect(seen.size).toBeGreaterThanOrEqual(10);

    // Fresh storage gets a generated callsign and persists it so returning visitors keep their name
    const freshStorage = createMemoryStorage();
    const firstLoad = loadSettings(freshStorage, { random: () => 0.25 });
    expect(firstLoad.callsign).not.toBe('Blitz');
    expect(firstLoad.callsign).toMatch(/^[A-Za-z]+-\d{3}$/);
    expect(freshStorage.getItem(SETTINGS_KEY)).not.toBeNull();

    // Reloading from the same storage preserves the exact generated callsign!
    const secondLoad = loadSettings(freshStorage, { random: () => 0.91 });
    expect(secondLoad.callsign).toBe(firstLoad.callsign);
    expect(secondLoad.sensitivity).toBe(1.0);
    expect(secondLoad.invertMouse).toBe(false);
    expect(secondLoad.hand).toBe(0);
    expect(secondLoad.gamma).toBe(1.0);
    expect(secondLoad.toggleCrouch).toBe(false);
  });

  it('preserves existing saved Blitz or custom callsigns and clamps Wave 9 settings cleanly', () => {
    const blitzStorage = createMemoryStorage();
    blitzStorage.setItem(SETTINGS_KEY, JSON.stringify({ callsign: 'Blitz', sensitivity: 0.12 }));
    const loadedBlitz = loadSettings(blitzStorage);
    expect(loadedBlitz.callsign).toBe('Blitz');
    expect(loadedBlitz.sensitivity).toBeCloseTo(0.12, 5);

    const customStorage = createMemoryStorage();
    customStorage.setItem(
      SETTINGS_KEY,
      JSON.stringify({
        callsign: '  eR33t|Captain_ExtraLongName  ',
        sensitivity: 99,
        invertMouse: true,
        hand: 1,
        gamma: 2.4,
        toggleCrouch: true,
        fov: 112,
        preset: 'ultra',
        atmosphere: 'dusk',
        weather: 'snow',
      }),
    );
    const loadedCustom = loadSettings(customStorage);
    expect(loadedCustom.callsign).toBe('eR33t|Captain_Extr');
    expect(loadedCustom.callsign.length).toBe(MAX_CALLSIGN_LENGTH);
    expect(loadedCustom.sensitivity).toBe(UI_SENS_MAX);
    expect(loadedCustom.invertMouse).toBe(true);
    expect(loadedCustom.hand).toBe(1);
    expect(loadedCustom.gamma).toBe(GAMMA_MAX);
    expect(loadedCustom.toggleCrouch).toBe(true);
    expect(loadedCustom.fov).toBe(112);
    expect(loadedCustom.preset).toBe('ultra');
    expect(loadedCustom.atmosphere).toBe('dusk');
    expect(loadedCustom.weather).toBe('snow');

    // Low-end clamping + saveSettings round-trip
    loadedCustom.sensitivity = 0.01;
    loadedCustom.gamma = 0.1;
    loadedCustom.hand = 2;
    expect(saveSettings(loadedCustom, customStorage)).toBe(true);
    const reloaded = loadSettings(customStorage);
    expect(reloaded.sensitivity).toBe(UI_SENS_MIN);
    expect(reloaded.gamma).toBe(GAMMA_MIN);
    expect(reloaded.hand).toBe(2);

    // Corrupt JSON recovers cleanly without throwing
    const badStorage = createMemoryStorage();
    badStorage.setItem(SETTINGS_KEY, '{broken_json');
    const recovered = loadSettings(badStorage, { random: () => 0.4 });
    expect(recovered.callsign).toMatch(/^[A-Za-z]+-\d{3}$/);
    expect(recovered.hand).toBe(0);
    expect(recovered.gamma).toBe(1.0);
  });
});

// ============================================================================
// 3. POINTER-LOCK ESC COOLDOWN & RESUME GUARD (pointerLockGuard.ts)
// ============================================================================

describe('Wave 9 Phase 1: Pointer-Lock Esc Cooldown & Resume Guard (pointerLockGuard.ts)', () => {
  it('defers requests inside the Esc cooldown without SecurityError and retries cleanly on next gesture', async () => {
    expect(DEFAULT_POINTER_LOCK_COOLDOWN_MS).toBe(1250);

    let nowMs = 1000;
    const guard = new PointerLockGuard({ now: () => nowMs });
    const reqSpy = vi.fn(() => Promise.resolve());
    const canvas: PointerLockCanvasLike = {
      isConnected: true,
      requestPointerLock: reqSpy,
    };

    // Lock acquired then Esc released at t=1000ms
    guard.notifyLockChange(true, 900);
    expect(guard.isLocked()).toBe(true);
    expect(guard.requestLockWithGrace(canvas, 950)).toBe('already_locked');

    guard.notifyLockChange(false, 1000);
    expect(guard.isLocked()).toBe(false);
    expect(guard.lastUnlockPerfMs).toBe(1000);
    expect(guard.getCooldownRemainingMs(1400)).toBe(850);

    // Clicking RESUME MATCH during Esc cooldown defers cleanly instead of throwing SecurityError
    const deferred = guard.requestLockWithGrace(canvas, 1400, { fromResumeClick: true });
    expect(deferred).toBe('deferred_cooldown');
    expect(guard.pendingRelock).toBe(true);
    expect(reqSpy).not.toHaveBeenCalled();

    // consumeResumeClick returns true once so the follow-up lock-recovery click never misfires
    expect(guard.consumeResumeClick()).toBe(true);
    expect(guard.consumeResumeClick()).toBe(false);

    // Once cooldown elapses, next gesture retries immediately with unadjustedMovement: true
    expect(guard.getCooldownRemainingMs(2250)).toBe(0);
    const retried = guard.retryPendingOnGesture(canvas, 2260);
    expect(retried).toBe('locked_requested');
    expect(guard.pendingRelock).toBe(false);
    expect(reqSpy).toHaveBeenCalledTimes(1);
    expect(reqSpy).toHaveBeenCalledWith({ unadjustedMovement: true });

    // Async SecurityError rejection re-arms pendingRelock silently without unhandled rejection
    const secErr = Object.assign(new Error('Cooldown active'), { name: 'SecurityError' });
    const secCanvas: PointerLockCanvasLike = {
      isConnected: true,
      requestPointerLock: vi.fn(() => Promise.reject(secErr)),
    };
    expect(guard.requestLockWithGrace(secCanvas, 4000)).toBe('locked_requested');
    await Promise.resolve();
    await Promise.resolve();
    expect(guard.pendingRelock).toBe(true);

    // NotSupportedError falls back cleanly to standard requestPointerLock() once
    const notSup = Object.assign(new Error('No raw mouse'), { name: 'NotSupportedError' });
    const fallbackSpy = vi
      .fn()
      .mockImplementationOnce(() => Promise.reject(notSup))
      .mockImplementationOnce(() => Promise.resolve());
    const fbCanvas: PointerLockCanvasLike = {
      isConnected: true,
      requestPointerLock: fallbackSpy,
    };
    expect(guard.requestLockWithGrace(fbCanvas, 6000)).toBe('locked_requested');
    await Promise.resolve();
    await Promise.resolve();
    expect(fallbackSpy).toHaveBeenCalledTimes(2);
    expect(fallbackSpy).toHaveBeenNthCalledWith(1, { unadjustedMovement: true });
    expect(fallbackSpy).toHaveBeenNthCalledWith(2);

    guard.dispose();
    expect(guard.requestLockWithGrace(canvas, 7000)).toBe('unavailable');
  });
});

// ============================================================================
// 4. COMBAT & PICKUP MICRO-TOAST HUD (combatFeedbackHud.ts)
// ============================================================================

describe('Wave 9 Phase 1: Understated DP2 Combat & Pickup Micro-Toast HUD (combatFeedbackHud.ts)', () => {
  it('renders XSS-safe stacked pickups (max 2, 1.8s), single combat callout (1.3s), and 0 idle DOM writes', () => {
    expect(PICKUP_TOAST_DURATION_MS).toBe(1800);
    expect(PICKUP_TOAST_MAX_STACK).toBe(2);
    expect(COMBAT_EVENT_DURATION_MS).toBe(1300);

    // Headless safety without document
    const headless = new CombatFeedbackHudController({ document: null });
    expect(headless.mount(null)).toBe(false);
    expect(headless.pushPickup('Picked up 20oz CO2', '#39d353', 100)).toBe(true);
    expect(headless.getActivePickups().length).toBe(1);
    headless.dispose();

    // Mounted DOM behavior
    const { doc, body, head } = createFakeDocument();
    const hud = new CombatFeedbackHudController({ document: doc });
    expect(hud.mount(body as unknown as HTMLElement)).toBe(true);

    const styleEl = head.querySelector(`#${COMBAT_FEEDBACK_HUD_STYLE_ID}`)!;
    expect(styleEl).not.toBeNull();
    expect(styleEl.textContent).not.toMatch(/backdrop-filter/i);
    expect(styleEl.textContent).toContain('body.hud-clean-mode');
    expect(styleEl.textContent).toContain('body.dp3-mobile-viewer');

    // Idle tick performs strictly zero mutations
    expect(hud.tick(500)).toBe(false);

    // Push 3 pickups -> strictly capped to newest 2 lines, and HTML payloads stay inert literal text!
    const xssPayload = '<img src=x onerror=alert(1)>';
    hud.pushPickup('Picked up 20oz CO₂', '#38bdf8', 1000);
    hud.pushPickup('Picked up Automag', 'red; background:url(evil)', 1050);
    hud.pushPickup(xssPayload, '#facc15', 1100);

    const activePickups = hud.getActivePickups();
    expect(activePickups.length).toBe(2);
    expect(activePickups[0].label).toBe('Picked up Automag');
    expect(activePickups[0].accentHex).toBe(DEFAULT_PICKUP_ACCENT_HEX); // sanitized bad CSS!
    expect(activePickups[1].label).toBe(xssPayload);
    expect(activePickups[1].accentHex).toBe('#facc15');

    const root = body.querySelector(`#${COMBAT_FEEDBACK_HUD_ROOT_ID}`)!;
    const pickupTextEls = root.querySelectorAll('.dp3-cfh-pickup-text');
    expect(pickupTextEls[0].textContent).toBe('Picked up Automag');
    expect(pickupTextEls[1].textContent).toBe(xssPayload);
    expect(root.querySelectorAll('img').length).toBe(0);

    // Push combat callouts -> single non-spamming upper-center slot
    hud.pushEvent('HEADSHOT', 'vs Nova', '#ff4f5e', 1200);
    expect(hud.getActiveEvent()?.title).toBe('HEADSHOT');
    hud.pushEvent('DOUBLE TAG', 'ONE-BALL STREAK', '#facc15', 1250);
    expect(hud.getActiveEvent()?.title).toBe('DOUBLE TAG');
    expect(root.querySelector('.dp3-cfh-event-title')?.textContent).toBe('DOUBLE TAG');
    expect(root.querySelector('.dp3-cfh-event-sub')?.textContent).toBe('ONE-BALL STREAK');

    // No-op mid-lifetime tick returns false (zero DOM writes!)
    expect(hud.tick(1500)).toBe(false);

    // Event enters fade window then expires cleanly at 1250 + 1300 = 2550
    expect(hud.tick(2400)).toBe(true);
    expect(hud.getActiveEvent()?.fading).toBe(true);
    expect(hud.tick(2560)).toBe(true);
    expect(hud.getActiveEvent()).toBeNull();

    // Pickups expire cleanly at 1100 + 1800 = 2900
    expect(hud.tick(2950)).toBe(true);
    expect(hud.getActivePickups().length).toBe(0);
    expect(hud.tick(3200)).toBe(false);

    // Sanitizer check + clear/dispose
    expect(sanitizeAccentHex('#ABC', DEFAULT_EVENT_ACCENT_HEX)).toBe('#abc');
    expect(sanitizeAccentHex('javascript:evil', DEFAULT_EVENT_ACCENT_HEX)).toBe(
      DEFAULT_EVENT_ACCENT_HEX,
    );
    hud.pushEvent('FLAG SAVE', '', '#39d353', 4000);
    hud.clear();
    expect(hud.getActiveEvent()).toBeNull();
    hud.dispose();
    expect(body.querySelector(`#${COMBAT_FEEDBACK_HUD_ROOT_ID}`)).toBeNull();
  });
});

// ============================================================================
// 5. CONTROLS PANEL WAVE 9 TOOLBAR SYNC (controlsPanel.ts)
// ============================================================================

describe('Wave 9 Phase 1: Controls Panel Toggle Crouch & Viewmodel Hand Sync (controlsPanel.ts)', () => {
  it('syncs #dp3-ctrl-toggle-crouch with cl_toggle_crouch and #dp3-ctrl-hand with hand bidirectionally', () => {
    const prevDoc = (globalThis as { document?: unknown }).document;
    try {
      const { doc, body } = createFakeDocument();
      (globalThis as { document?: unknown }).document = doc;

      const storage = createMemoryStorage();
      const keybinds = new KeybindStore({ storage });
      const cvars = createDefaultCvarRegistry(storage);

      const host = new FakeElement('div');
      body.appendChild(host);

      const panel = new ControlsPanelController({ keybinds, cvars });
      expect(panel.mount(host as unknown as HTMLElement)).toBe(true);

      const invertCb = host.querySelector('#dp3-ctrl-invert-mouse')!;
      const crouchCb = host.querySelector('#dp3-ctrl-toggle-crouch')!;
      const handSel = host.querySelector('#dp3-ctrl-hand')!;
      expect(invertCb).not.toBeNull();
      expect(crouchCb).not.toBeNull();
      expect(handSel).not.toBeNull();
      expect(crouchCb.checked).toBe(false);
      expect(handSel.value).toBe('0');

      // UI -> CVar sync
      crouchCb.checked = true;
      crouchCb.dispatchEvent('change');
      expect(cvars.getBoolean('cl_toggle_crouch')).toBe(true);

      handSel.value = '1';
      handSel.dispatchEvent('change');
      expect(cvars.getNumber('hand')).toBe(1);

      const cfg = buildAutoexecConfig(keybinds, cvars);
      expect(cfg).toContain('seta cl_toggle_crouch 1');
      expect(cfg).toContain('seta hand 1');

      // Console CVar -> UI live sync
      cvars.set('cl_toggle_crouch', false, { archive: true });
      cvars.set('hand', 2, { archive: true });
      expect(crouchCb.checked).toBe(false);
      expect(handSel.value).toBe('2');

      // Persists cleanly across fresh reload
      const reloadedCvars = createDefaultCvarRegistry(storage);
      expect(reloadedCvars.getBoolean('cl_toggle_crouch')).toBe(false);
      expect(reloadedCvars.getNumber('hand')).toBe(2);

      panel.dispose();
    } finally {
      if (prevDoc === undefined) delete (globalThis as { document?: unknown }).document;
      else (globalThis as { document?: unknown }).document = prevDoc;
    }
  });
});

// ============================================================================
// 6. OPEN-SOURCE, XSS, ZERO-BLUR & WEBGPU HYGIENE GUARDRAILS
// ============================================================================

describe('Wave 9 Phase 1: Hygiene & Guardrails', () => {
  it('enforces zero raw HTML sinks, zero backdrop-filter, zero personal paths, and zero bare three imports', () => {
    const files = [
      path.join(REPO_ROOT, 'apps', 'client', 'src', 'console', 'cvarRegistry.ts'),
      path.join(REPO_ROOT, 'apps', 'client', 'src', 'core', 'settingsStore.ts'),
      path.join(REPO_ROOT, 'apps', 'client', 'src', 'core', 'pointerLockGuard.ts'),
      path.join(REPO_ROOT, 'apps', 'client', 'src', 'ui', 'combatFeedbackHud.ts'),
      path.join(REPO_ROOT, 'apps', 'client', 'src', 'ui', 'controlsPanel.ts'),
    ];

    const personalPathRe = /(?:[A-Za-z]:\\Users\\|\/Users\/|\/home\/[a-z0-9_-]+\/)/i;
    const unsafeDomRe = /\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/;
    const backdropRe = /backdrop-filter/i;
    const bareThreeRe = /from\s+['"]three['"]/;

    for (const file of files) {
      const src = fs.readFileSync(file, 'utf8');
      const rel = path.relative(REPO_ROOT, file);
      expect(personalPathRe.test(src), `${rel} must not contain personal paths`).toBe(false);
      expect(unsafeDomRe.test(src), `${rel} must be strictly textContent-only`).toBe(false);
      expect(backdropRe.test(src), `${rel} must not contain backdrop-filter`).toBe(false);
      expect(bareThreeRe.test(src), `${rel} must not import bare 'three'`).toBe(false);
    }
  });
});

// ============================================================================
// 7. WAVE 9 PHASE 2 INTEGRATION, OG METADATA & eR33t GAMING HOUSE STYLE GUARDS
// ============================================================================

describe('Wave 9 Phase 2: Sole Integration, OG Tags & eR33t Gaming House Style Copy Polish', () => {
  it('wires settingsStore, PlayerInputState, PointerLockGuard, PickupDiffTracker, CombatFeedbackHud, hand & r_gamma cleanly into main.ts', () => {
    const mainSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'apps', 'client', 'src', 'main.ts'),
      'utf8',
    );

    expect(mainSrc).toContain("from './core/settingsStore.js'");
    expect(mainSrc).toContain("from './core/inputState.js'");
    expect(mainSrc).toContain("from './core/pointerLockGuard.js'");
    expect(mainSrc).toContain("from './core/pickupDiffTracker.js'");
    expect(mainSrc).toContain('CombatFeedbackHudController');
    expect(mainSrc).toContain('new PlayerInputState(');
    expect(mainSrc).toContain('new PointerLockGuard(');
    expect(mainSrc).toContain('new PickupDiffTracker(');
    expect(mainSrc).toContain('new CombatFeedbackHudController(');
    // Display can change the hand while renderer initialization is pending.
    const handBinding = mainSrc.indexOf("this.handSelect?.addEventListener('change'");
    expect(handBinding).toBeGreaterThan(mainSrc.indexOf('this.dp2Console = attachDp2Console('));
    expect(handBinding).toBeLessThan(mainSrc.indexOf('await this.engine.init()'));
    expect(mainSrc).toContain('this.fpRig.setHandMode(');
    expect(mainSrc).toContain('this.fpRig?.setHandMode(');
    expect(mainSrc).toContain('this.engine.setGamma(');
    expect(mainSrc).toContain('this.visor.wipe()');
    expect(mainSrc).toContain('this.combatFeedbackHud.tick(');
    expect(mainSrc).toContain('this.pickupDiffTracker.notifyManualMarkerSwitch(');
    expect(mainSrc).toContain('this.pointerLockGuard.requestLockWithGrace(');
    expect(mainSrc).not.toContain('const SETTINGS_KEY =');
    expect(mainSrc).not.toContain("callsign: 'Blitz'");
  });

  it('ships OpenGraph/Discord meta tags, og-card.jpg, Wave 9 settings controls, and unified eR33t Gaming house style copy', () => {
    const htmlSrc = fs.readFileSync(path.join(REPO_ROOT, 'apps', 'client', 'index.html'), 'utf8');
    const cssSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'apps', 'client', 'src', 'style.css'),
      'utf8',
    );

    // 1. OpenGraph / Twitter / Discord banner metadata + asset present
    expect(fs.existsSync(path.join(REPO_ROOT, 'apps', 'client', 'public', 'og-card.jpg'))).toBe(
      true,
    );
    expect(htmlSrc).toContain('<title>DP3: Repainted — eR33t Gaming</title>');
    expect(htmlSrc).toContain('property="og:site_name" content="eR33t Gaming"');
    expect(htmlSrc).toContain('property="og:image" content="https://play.er33t.com/og-card.jpg"');
    expect(htmlSrc).toContain('property="og:image:width" content="1200"');
    expect(htmlSrc).toContain('property="og:image:height" content="630"');
    expect(htmlSrc).toContain('name="twitter:card" content="summary_large_image"');
    expect(htmlSrc).toContain('name="theme-color" content="#39d353"');

    // 2. Wave 9 onboarding controls & zero hardcoded Blitz value
    expect(htmlSrc).not.toContain('value="Blitz"');
    expect(htmlSrc).toContain('placeholder="Enter callsign"');
    expect(htmlSrc).toContain('id="sens-slider"');
    expect(htmlSrc).toContain('min="0.10" max="8.00"');
    expect(htmlSrc).toContain('id="gamma-slider"');
    expect(htmlSrc).toContain('id="hand-select"');
    expect(htmlSrc).toContain('id="toggle-crouch-toggle"');

    // 3. eR33t Gaming House Style copy & zero dev jargon
    expect(htmlSrc).toContain('DP3: <span class="accent">Repainted</span>');
    expect(htmlSrc).toContain('Classic paintball in your browser · play.eR33t.com');
    expect(htmlSrc).toContain('eR33t Gaming · DP3: Repainted');
    expect(htmlSrc).toContain('Drop: J Flag · B Marker · N CO₂');
    expect(htmlSrc).toContain('Play Now');
    expect(htmlSrc).toContain('Resume Match');
    expect(htmlSrc).toContain('Armory · 3D Gun Bench');
    expect(htmlSrc).toContain('Solo Practice');
    expect(htmlSrc).not.toContain('64Hz Authoritative');
    expect(htmlSrc).not.toContain('~ dropgun · dropflag · emptyco2');
    expect(htmlSrc).not.toContain('(m_invert / m_pitch -0.022)');
    expect(htmlSrc).not.toContain('MAP VAULT');

    // 4. CSS removes uppercase mangling & maintains zero backdrop-filter after .armory-bench-root
    expect(cssSrc).not.toMatch(/text-transform\s*:\s*uppercase/i);
    const armoryIdx = cssSrc.indexOf('.armory-bench-root');
    expect(armoryIdx).toBeGreaterThan(-1);
    expect(cssSrc.slice(armoryIdx)).not.toMatch(/backdrop-filter\s*:/i);

    // 5. Humanized demo titles & Title Case replay labels
    expect(formatDemoDisplayTitle('reel1_dop_vs_er33t_m1.dm2')).toBe('dOp vs eR33t · Match 1');
    expect(formatDemoDisplayTitle('reel2_dop_vs_er33t_m3.dm2')).toBe('dOp vs eR33t · Match 3');
    expect(formatDemoDisplayTitle('pbcup_ctf_highlight.dp3demo')).toBe('PBCup CTF Highlight');
    expect(formatCameraModeLabel('first_person')).toBe('1P POV');
    expect(formatCameraModeLabel('third_person')).toBe('3P Chase');
    expect(formatCameraModeLabel('free')).toBe('Free Cam');
  });
});
