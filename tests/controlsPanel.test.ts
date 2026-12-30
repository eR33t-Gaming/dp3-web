import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  CROSSHAIR_CVAR_NAMES,
  DEFAULT_CROSSHAIR_CONFIG,
  type CrosshairContext2DLike,
} from '../apps/client/src/console/crosshairCanvas.js';
import {
  CvarRegistry,
  DEFAULT_CVAR_DEFS,
  DEFAULT_Q2_M_PITCH,
  computeVerticalPitchDelta,
  type StorageLike,
} from '../apps/client/src/console/cvarRegistry.js';
import {
  DEFAULT_KEYBINDS,
  KeybindStore,
  formatKeyLabel,
} from '../apps/client/src/console/keybindStore.js';
import {
  CONTROLS_PANEL_STYLE_ID,
  CONTROL_ACTIONS,
  CONTROL_GROUPS,
  CROSSHAIR_COLOR_PRESETS,
  ControlsPanelController,
  buildAutoexecConfig,
  findControlActionLabel,
} from '../apps/client/src/ui/controlsPanel.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

// ============================================================================
// MEMORY STORAGE + LIGHTWEIGHT FAKE DOM / WINDOW / CANVAS2D HARNESS
// (100% Node-safe, zero Chrome, zero JSDOM)
// ============================================================================

function createMemoryStorage(): StorageLike & { dump(): Record<string, string> } {
  const map = new Map<string, string>();
  return {
    getItem(key: string): string | null {
      return map.has(key) ? map.get(key)! : null;
    },
    setItem(key: string, value: string): void {
      map.set(key, String(value));
    },
    removeItem(key: string): void {
      map.delete(key);
    },
    dump(): Record<string, string> {
      return Object.fromEntries(map.entries());
    },
  };
}

function createDefaultCvarRegistry(storage: StorageLike | null): CvarRegistry {
  const reg = new CvarRegistry(storage);
  for (const def of DEFAULT_CVAR_DEFS) {
    reg.register(def);
  }
  reg.loadArchive();
  return reg;
}

function createMockContext2D(): CrosshairContext2DLike & {
  clearCalls: number;
  fillRectCalls: number;
  strokeCalls: number;
} {
  const ctx = {
    fillStyle: '#000000',
    strokeStyle: '#000000',
    lineWidth: 1,
    lineCap: 'butt' as CanvasLineCap,
    lineJoin: 'miter' as CanvasLineJoin,
    clearCalls: 0,
    fillRectCalls: 0,
    strokeCalls: 0,
    setTransform: vi.fn(),
    clearRect() {
      ctx.clearCalls++;
    },
    fillRect() {
      ctx.fillRectCalls++;
    },
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    arc: vi.fn(),
    stroke() {
      ctx.strokeCalls++;
    },
  };
  return ctx;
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
    if (force === undefined) {
      if (this.set.has(token)) {
        this.set.delete(token);
        return false;
      }
      this.set.add(token);
      return true;
    }
    if (force) {
      this.set.add(token);
      return true;
    }
    this.set.delete(token);
    return false;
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
  min = '';
  max = '';
  step = '';
  width = 0;
  height = 0;
  disabled = false;
  private readonly listeners = new Map<string, ((ev: unknown) => void)[]>();
  private mockCtx: ReturnType<typeof createMockContext2D> | null = null;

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

  getContext(id: string): ReturnType<typeof createMockContext2D> | null {
    if (this.tagName !== 'CANVAS' || id !== '2d') return null;
    if (!this.mockCtx) this.mockCtx = createMockContext2D();
    return this.mockCtx;
  }

  appendChild(child: FakeElement): FakeElement {
    if (child.parentElement) {
      child.parentElement.removeChild(child);
    }
    child.parentElement = this;
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  insertBefore(child: FakeElement, refNode: FakeElement | null): FakeElement {
    if (!refNode) return this.appendChild(child);
    if (child.parentElement) {
      child.parentElement.removeChild(child);
    }
    const idx = this.children.indexOf(refNode);
    child.parentElement = this;
    child.parentNode = this;
    if (idx >= 0) this.children.splice(idx, 0, child);
    else this.children.push(child);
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

  dispatchEvent(type: string, ev: Record<string, unknown> = {}): {
    preventDefault: ReturnType<typeof vi.fn>;
    stopPropagation: ReturnType<typeof vi.fn>;
  } {
    const preventDefault = vi.fn();
    const stopPropagation = vi.fn();
    const eventObj = {
      target: this,
      preventDefault,
      stopPropagation,
      ...ev,
    };
    const arr = this.listeners.get(type) ?? [];
    for (const fn of [...arr]) {
      fn(eventObj);
    }
    return { preventDefault, stopPropagation };
  }

  click(): void {
    if (this.disabled) return;
    this.dispatchEvent('click');
  }

  private matchesSimpleSelector(selector: string): boolean {
    if (selector.startsWith('#')) return this.id === selector.slice(1);
    if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
    if (selector.startsWith('[') && selector.endsWith(']')) {
      const inner = selector.slice(1, -1);
      const eqIdx = inner.indexOf('=');
      if (eqIdx > 0) {
        const attr = inner.slice(0, eqIdx).trim();
        const rawVal = inner.slice(eqIdx + 1).trim().replace(/^['"]|['"]$/g, '');
        if (attr.startsWith('data-')) {
          const camel = attr
            .slice(5)
            .replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
          return this.dataset[camel] === rawVal || this.attributes.get(attr) === rawVal;
        }
        return this.attributes.get(attr) === rawVal;
      }
      return this.attributes.has(inner);
    }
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

interface FakeWindowListener {
  type: string;
  fn: (ev: unknown) => void;
  capture: boolean;
}

class FakeWindow {
  devicePixelRatio = 2;
  private readonly listeners: FakeWindowListener[] = [];

  private normalizeCapture(options?: boolean | { capture?: boolean }): boolean {
    if (typeof options === 'boolean') return options;
    return Boolean(options?.capture);
  }

  addEventListener(
    type: string,
    fn: (ev: unknown) => void,
    options?: boolean | { capture?: boolean; passive?: boolean },
  ): void {
    this.listeners.push({ type, fn, capture: this.normalizeCapture(options) });
  }

  removeEventListener(
    type: string,
    fn: (ev: unknown) => void,
    options?: boolean | { capture?: boolean },
  ): void {
    const capture = this.normalizeCapture(options);
    const idx = this.listeners.findIndex(
      (entry) => entry.type === type && entry.fn === fn && entry.capture === capture,
    );
    if (idx >= 0) this.listeners.splice(idx, 1);
  }

  dispatch(type: string, ev: Record<string, unknown> = {}): {
    preventDefault: ReturnType<typeof vi.fn>;
    stopPropagation: ReturnType<typeof vi.fn>;
  } {
    const preventDefault = vi.fn();
    const stopPropagation = vi.fn();
    const eventObj = { preventDefault, stopPropagation, ...ev };
    for (const entry of [...this.listeners]) {
      if (entry.type === type) {
        entry.fn(eventObj);
      }
    }
    return { preventDefault, stopPropagation };
  }

  getListenerCount(type?: string): number {
    if (!type) return this.listeners.length;
    return this.listeners.filter((l) => l.type === type).length;
  }
}

async function withFakeDomEnv<T>(
  fn: (env: { body: FakeElement; head: FakeElement; win: FakeWindow }) => Promise<T> | T,
): Promise<T> {
  const prevDoc = (globalThis as { document?: unknown }).document;
  const prevWin = (globalThis as { window?: unknown }).window;
  const head = new FakeElement('head');
  const body = new FakeElement('body');
  const win = new FakeWindow();

  const fakeDoc = {
    head,
    body,
    createElement: (tag: string) => new FakeElement(tag),
    getElementById: (id: string) => body.querySelector(`#${id}`) ?? head.querySelector(`#${id}`),
    querySelector: (sel: string) => body.querySelector(sel) ?? head.querySelector(sel),
    querySelectorAll: (sel: string) => body.querySelectorAll(sel),
  };

  (globalThis as { document?: unknown }).document = fakeDoc;
  (globalThis as { window?: unknown }).window = win;
  try {
    return await fn({ body, head, win });
  } finally {
    if (prevDoc === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      (globalThis as { document?: unknown }).document = prevDoc;
    }
    if (prevWin === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = prevWin;
    }
  }
}

// ============================================================================
// 1. KEYBIND STORE WAVE 5 EXTENSIONS (keybindStore.ts)
// ============================================================================

describe('Wave 5 Phase 1: KeybindStore Visual Rebind Helpers (keybindStore.ts)', () => {
  it('ships complete authentic DP2 default binds and preserves all legacy defaults', () => {
    const store = new KeybindStore({ storage: null, autoLoad: false });

    // New Wave 5 defaults
    expect(DEFAULT_KEYBINDS.f).toBe('inspect');
    expect(DEFAULT_KEYBINDS['5']).toBe('slot5');
    expect(DEFAULT_KEYBINDS['6']).toBe('slot6');
    expect(DEFAULT_KEYBINDS['7']).toBe('slot7');
    expect(DEFAULT_KEYBINDS['8']).toBe('slot8');
    expect(DEFAULT_KEYBINDS.j).toBe('dropflag');
    expect(DEFAULT_KEYBINDS.b).toBe('dropgun');
    expect(DEFAULT_KEYBINDS.n).toBe('emptyco2');
    expect(DEFAULT_KEYBINDS.k).toBe('practice_save');
    expect(DEFAULT_KEYBINDS.l).toBe('practice_load');

    // Legacy defaults preserved intact
    expect(store.getBinding('w')).toBe('+forward');
    expect(store.getBinding('space')).toBe('+moveup');
    expect(store.getBinding('mouse2')).toBe('+moveup');
    expect(store.getBinding('mwheeldown')).toBe('+moveup');
    expect(store.getBinding('ctrl')).toBe('+movedown');
    expect(store.getBinding('c')).toBe('+movedown');
    expect(store.getBinding('mouse1')).toBe('+attack');
    expect(store.getBinding('y')).toBe('messagemode');
    expect(store.getBinding('u')).toBe('messagemode2');
    expect(store.getBinding('~')).toBe('toggleconsole');
    expect(store.getBinding('escape')).toBe('togglemenu');
  });

  it('formats human-friendly keycap labels across mouse, wheel, modifiers, letters, and aliases', () => {
    const store = new KeybindStore({ storage: null, autoLoad: false });

    expect(formatKeyLabel('mouse1')).toBe('LMB');
    expect(formatKeyLabel('mouse2')).toBe('RMB');
    expect(formatKeyLabel('mouse3')).toBe('MMB');
    expect(formatKeyLabel('mouse4')).toBe('Mouse 4');
    expect(formatKeyLabel('mouse5')).toBe('Mouse 5');
    expect(formatKeyLabel('mwheelup')).toBe('Wheel Up');
    expect(formatKeyLabel('mwheeldown')).toBe('Wheel Down');
    expect(formatKeyLabel('space')).toBe('Space');
    expect(formatKeyLabel('ctrl')).toBe('Ctrl');
    expect(formatKeyLabel('tab')).toBe('Tab');
    expect(formatKeyLabel('~')).toBe('~');
    expect(formatKeyLabel('a')).toBe('A');
    expect(formatKeyLabel('f9')).toBe('F9');
    expect(formatKeyLabel('KeyE')).toBe('E');
    expect(formatKeyLabel('lmb')).toBe('LMB');
    expect(formatKeyLabel('')).toBe('—');
    expect(store.formatKeyLabel('mwheeldown')).toBe('Wheel Down');
  });

  it('resolves exact-command keys in deterministic Primary/Secondary slot order without substring collisions', () => {
    const storage = createMemoryStorage();
    const store = new KeybindStore({ storage });

    expect(store.getKeysForExactCommand('+moveup')).toEqual(['space', 'mouse2', 'mwheeldown']);
    expect(store.getKeysForExactCommand('+movedown')).toEqual(['ctrl', 'c']);
    expect(store.getKeysForExactCommand('slot1')).toEqual(['1']);

    // Bind a command that shares a prefix with slot1 — exact lookup must not collide!
    store.bind('p', 'slot10');
    expect(store.getKeysForExactCommand('slot1')).toEqual(['1']);
    expect(store.getKeysForExactCommand('slot10')).toEqual(['p']);

    // Reload from storage preserves deterministic slot order (Space before RMB, Ctrl before C)
    const reloaded = new KeybindStore({ storage });
    expect(reloaded.getKeysForExactCommand('+moveup')).toEqual(['space', 'mouse2', 'mwheeldown']);
    expect(reloaded.getKeysForExactCommand('+movedown')).toEqual(['ctrl', 'c']);
  });

  it('supports Primary/Secondary bindActionSlot, conflict detection, lockout protection, unbindActionSlot & isCommandActive', () => {
    const storage = createMemoryStorage();
    const store = new KeybindStore({ storage });

    // 1. Rebind Primary slot (0) of +forward from W -> E
    const r1 = store.bindActionSlot('+forward', 0, 'e');
    expect(r1).toEqual({
      ok: true,
      key: 'e',
      swappedFromCommand: null,
      previousSlotKey: 'w',
    });
    expect(store.getBinding('w')).toBeNull();
    expect(store.getBinding('e')).toBe('+forward');
    expect(store.getKeysForExactCommand('+forward')).toEqual(['e']);

    // 2. Add Secondary slot (1) on +forward -> uparrow
    const r2 = store.bindActionSlot('+forward', 1, 'uparrow');
    expect(r2.ok).toBe(true);
    expect(r2.swappedFromCommand).toBeNull();
    expect(store.getKeysForExactCommand('+forward')).toEqual(['e', 'uparrow']);

    // 3. Hot-path zero-alloc isCommandActive reflects rebind & secondary bind dynamically
    expect(store.isCommandActive('+forward', new Set())).toBe(false);
    expect(store.isCommandActive('+forward', new Set(['w']))).toBe(false);
    expect(store.isCommandActive('+forward', new Set(['e']))).toBe(true);
    expect(store.isCommandActive('+forward', new Set(['uparrow']))).toBe(true);

    // 4. Conflict reassignment: steal RMB (mouse2) from +moveup onto +attack secondary slot
    const r3 = store.bindActionSlot('+attack', 1, 'mouse2');
    expect(r3).toEqual({
      ok: true,
      key: 'mouse2',
      swappedFromCommand: '+moveup',
      previousSlotKey: null,
    });
    expect(store.getKeysForExactCommand('+attack')).toEqual(['mouse1', 'mouse2']);
    expect(store.getKeysForExactCommand('+moveup')).toEqual(['space', 'mwheeldown']);

    // 5. Lockout protection: cannot steal '~' or 'escape' for other actions, nor clear sole '~' on toggleconsole
    const protTilde = store.bindActionSlot('+forward', 0, '~');
    expect(protTilde.ok).toBe(false);
    expect(protTilde.protectedKey).toBe(true);
    expect(store.getBinding('~')).toBe('toggleconsole');

    const protEsc = store.bindActionSlot('+attack', 0, 'escape');
    expect(protEsc.ok).toBe(false);
    expect(protEsc.protectedKey).toBe(true);
    expect(store.getBinding('escape')).toBe('togglemenu');

    expect(store.unbindActionSlot('toggleconsole', 0)).toBe(false);
    expect(store.getBinding('~')).toBe('toggleconsole');

    const overwriteSoleTilde = store.bindActionSlot('toggleconsole', 0, 'f12');
    expect(overwriteSoleTilde.ok).toBe(false);
    expect(overwriteSoleTilde.protectedKey).toBe(true);

    // Secondary slot on toggleconsole CAN be added and unbound safely
    const addConsoleSec = store.bindActionSlot('toggleconsole', 1, 'f12');
    expect(addConsoleSec.ok).toBe(true);
    expect(store.getKeysForExactCommand('toggleconsole')).toEqual(['~', 'f12']);
    expect(store.unbindActionSlot('toggleconsole', 1)).toBe(true);
    expect(store.getKeysForExactCommand('toggleconsole')).toEqual(['~']);

    // 6. Unbind Secondary slot (1) of +forward removes uparrow cleanly
    expect(store.unbindActionSlot('+forward', 1)).toBe(true);
    expect(store.getKeysForExactCommand('+forward')).toEqual(['e']);
    expect(store.getBinding('uparrow')).toBeNull();

    // 7. Persists across fresh KeybindStore reload automatically (zero login!)
    const reloaded = new KeybindStore({ storage });
    expect(reloaded.getBinding('e')).toBe('+forward');
    expect(reloaded.getBinding('w')).toBeNull();
    expect(reloaded.getBinding('mouse2')).toBe('+attack');
    expect(reloaded.isCommandActive('+attack', new Set(['mouse2']))).toBe(true);
  });
});

// ============================================================================
// 2. VISUAL CONTROLS PANEL & LIVE CROSSHAIR EDITOR (controlsPanel.ts)
// ============================================================================

describe('Wave 5 Phase 1: Visual Controls Panel & Live Crosshair Editor (controlsPanel.ts)', () => {
  it('operates headlessly without document and exposes complete DP2 action/group catalogs', () => {
    const keybinds = new KeybindStore({ storage: null, autoLoad: false });
    const cvars = createDefaultCvarRegistry(null);
    const panel = new ControlsPanelController({ keybinds, cvars });

    expect(CONTROL_GROUPS.map((g) => g.id)).toEqual(['movement', 'combat', 'gear', 'hud']);
    expect(CONTROL_ACTIONS.length).toBeGreaterThanOrEqual(24);
    expect(CROSSHAIR_COLOR_PRESETS.length).toBe(6);
    expect(findControlActionLabel('+moveup')).toBe('Jump / Strafe-Jump');
    expect(findControlActionLabel('unknown_cmd')).toBe('unknown_cmd');

    expect(panel.mount(null)).toBe(false);
    expect(panel.isCapturing()).toBe(false);
    panel.dispose();
    panel.dispose(); // idempotent
  });

  it('handles click-to-rebind for keyboard, mouse buttons, scroll wheel, Esc cancel, Backspace clear, conflicts & live console sync', async () => {
    await withFakeDomEnv(async ({ body, head, win }) => {
      const storage = createMemoryStorage();
      const keybinds = new KeybindStore({ storage });
      const cvars = createDefaultCvarRegistry(storage);
      const captureStates: boolean[] = [];
      const copiedPayloads: string[] = [];

      const host = new FakeElement('div');
      body.appendChild(host);

      const panel = new ControlsPanelController({
        keybinds,
        cvars,
        copyToClipboard: (txt) => {
          copiedPayloads.push(txt);
          return true;
        },
        onCaptureStateChange: (capturing) => captureStates.push(capturing),
      });

      expect(panel.mount(host as unknown as HTMLElement)).toBe(true);
      expect(head.querySelector(`#${CONTROLS_PANEL_STYLE_ID}`)).not.toBeNull();

      // Verify all 4 groups & initial keycap labels
      expect(host.querySelectorAll('.dp3-ctrl-group').length).toBe(4);
      const findCap = (cmd: string, slot: 0 | 1): FakeElement => {
        const matches = host
          .querySelectorAll('.dp3-keycap')
          .filter((el) => el.dataset.bindCmd === cmd && el.dataset.bindSlot === String(slot));
        expect(matches.length, `Expected keycap for ${cmd}[${slot}]`).toBe(1);
        return matches[0];
      };

      expect(findCap('+moveup', 0).textContent).toBe('Space');
      expect(findCap('+moveup', 1).textContent).toBe('RMB');
      expect(findCap('+movedown', 0).textContent).toBe('Ctrl');
      expect(findCap('+movedown', 1).textContent).toBe('C');
      expect(findCap('+attack', 0).textContent).toBe('LMB');
      expect(findCap('+attack', 1).textContent).toBe('—');
      expect(findCap('+attack', 1).classList.contains('is-unbound')).toBe(true);

      // 1. Keyboard capture: Move Forward Primary (W -> E)
      const fwdCap = findCap('+forward', 0);
      fwdCap.click();
      expect(panel.isCapturing()).toBe(true);
      expect(fwdCap.textContent).toBe('Press key…');
      expect(fwdCap.classList.contains('is-capturing')).toBe(true);
      expect(win.getListenerCount('keydown')).toBe(1);
      expect(win.getListenerCount('mousedown')).toBe(1);
      expect(win.getListenerCount('contextmenu')).toBe(1);
      expect(win.getListenerCount('wheel')).toBe(1);

      const keyEv = win.dispatch('keydown', { code: 'KeyE', key: 'e' });
      expect(keyEv.preventDefault).toHaveBeenCalledTimes(1);
      expect(panel.isCapturing()).toBe(false);
      expect(win.getListenerCount()).toBe(0); // zero leaked capture listeners!
      expect(fwdCap.textContent).toBe('E');
      expect(keybinds.getBinding('e')).toBe('+forward');
      expect(panel.getLastNotice().tone).toBe('ok');

      // 2. Mouse capture (RMB + contextmenu suppression) + inline conflict notice!
      const atkSecCap = findCap('+attack', 1);
      atkSecCap.click();
      expect(panel.isCapturing()).toBe(true);

      // Right-click triggers contextmenu suppression during capture
      const ctxEv = win.dispatch('contextmenu');
      expect(ctxEv.preventDefault).toHaveBeenCalledTimes(1);
      expect(ctxEv.stopPropagation).toHaveBeenCalledTimes(1);

      // Mouse button 2 -> mouse2 (RMB), stolen from Jump / Strafe-Jump (+moveup)
      win.dispatch('mousedown', { button: 2 });
      expect(panel.isCapturing()).toBe(false);
      expect(win.getListenerCount()).toBe(0);
      expect(atkSecCap.textContent).toBe('RMB');
      expect(findCap('+moveup', 1).textContent).toBe('Wheel Down'); // mwheeldown shifts into slot 1!
      expect(panel.getLastNotice().tone).toBe('warn');
      expect(panel.getLastNotice().message).toContain('Bound RMB to Fire Marker');
      expect(panel.getLastNotice().message).toContain('unassigned from Jump / Strafe-Jump');

      // Mouse side button 4 (button: 3 -> mouse4)
      const wipeSecCap = findCap('wipevisor', 1);
      wipeSecCap.click();
      win.dispatch('mousedown', { button: 3 });
      expect(wipeSecCap.textContent).toBe('Mouse 4');
      expect(keybinds.getBinding('mouse4')).toBe('wipevisor');

      // 3. Scroll wheel capture (deltaY < 0 -> mwheelup -> 'Wheel Up')
      const smokeSecCap = findCap('smoke', 1);
      smokeSecCap.click();
      win.dispatch('wheel', { deltaY: -120 });
      expect(smokeSecCap.textContent).toBe('Wheel Up');
      expect(keybinds.getBinding('mwheelup')).toBe('smoke');

      // 4. Escape cancels capture cleanly without changing binds
      fwdCap.click();
      expect(panel.isCapturing()).toBe(true);
      win.dispatch('keydown', { code: 'Escape', key: 'Escape' });
      expect(panel.isCapturing()).toBe(false);
      expect(win.getListenerCount()).toBe(0);
      expect(fwdCap.textContent).toBe('E');

      // 5. Backspace unbinds active slot cleanly
      smokeSecCap.click();
      win.dispatch('keydown', { code: 'Backspace', key: 'Backspace' });
      expect(smokeSecCap.textContent).toBe('—');
      expect(smokeSecCap.classList.contains('is-unbound')).toBe(true);
      expect(keybinds.getBinding('mwheelup')).toBeNull();

      // 6. Lockout protection: Backspace on sole '~' console bind + trying to bind '~' to Move Forward
      const consoleCap = findCap('toggleconsole', 0);
      consoleCap.click();
      win.dispatch('keydown', { code: 'Backspace', key: 'Backspace' });
      expect(consoleCap.textContent).toBe('~');
      expect(panel.getLastNotice().tone).toBe('warn');

      fwdCap.click();
      win.dispatch('keydown', { code: 'Backquote', key: '`' });
      expect(fwdCap.textContent).toBe('E');
      expect(keybinds.getBinding('~')).toBe('toggleconsole');
      expect(panel.getLastNotice().tone).toBe('warn');

      // 7. Live bidirectional sync from `~` console -> Visual Controls panel
      keybinds.bind('q', 'inspect');
      expect(findCap('inspect', 1).textContent).toBe('Q');

      // 8. Copy Q2 Config (autoexec.cfg) exports CVars + Keybinds cleanly
      const copyBtn = host.querySelector('#dp3-controls-copy-cfg')!;
      copyBtn.click();
      await Promise.resolve();
      expect(copiedPayloads.length).toBe(1);
      expect(copiedPayloads[0]).toContain('bind e "+forward"');
      expect(copiedPayloads[0]).toContain('bind mouse2 "+attack"');
      expect(buildAutoexecConfig(keybinds, cvars)).toContain('DP3: Repainted');

      // 9. Reset Controls to DP2 Defaults restores W / RMB / Space immediately
      const resetBtn = host.querySelector('#dp3-controls-reset-binds')!;
      resetBtn.click();
      expect(findCap('+forward', 0).textContent).toBe('W');
      expect(findCap('+moveup', 0).textContent).toBe('Space');
      expect(findCap('+moveup', 1).textContent).toBe('RMB');
      expect(findCap('+attack', 1).textContent).toBe('—');
      expect(captureStates.length).toBeGreaterThanOrEqual(4);

      panel.dispose();
      expect(win.getListenerCount()).toBe(0);
    });
  });

  it('drives the Live Crosshair Editor, backdrop toggle, CVar clamping, live console sync & reload persistence', async () => {
    await withFakeDomEnv(async ({ body }) => {
      const storage = createMemoryStorage();
      const keybinds = new KeybindStore({ storage });
      const cvars = createDefaultCvarRegistry(storage);

      const host = new FakeElement('div');
      body.appendChild(host);

      const panel = new ControlsPanelController({ keybinds, cvars });
      expect(panel.mount(host as unknown as HTMLElement)).toBe(true);

      // Start capture, then switch to Crosshair tab -> auto-cancels capture!
      panel.startCapture('+forward', 0);
      expect(panel.isCapturing()).toBe(true);

      const chTabBtn = host.querySelector('[data-controls-subtab="crosshair"]')!;
      chTabBtn.click();
      expect(panel.isCapturing()).toBe(false);
      expect(panel.getSubTab()).toBe('crosshair');
      expect(host.querySelector('#dp3-controls-keybinds')!.classList.contains('hidden')).toBe(true);
      expect(host.querySelector('#dp3-controls-crosshair')!.classList.contains('hidden')).toBe(false);

      const renderer = panel.getPreviewRenderer()!;
      const previewCanvas = host.querySelector('#dp3-ch-preview-canvas')!;
      const ctx = previewCanvas.getContext('2d')!;
      expect(renderer).not.toBeNull();
      expect(ctx.clearCalls).toBeGreaterThanOrEqual(1);
      expect(ctx.fillRectCalls).toBeGreaterThan(0);

      // Backdrop toggles (dark / split / light)
      const stage = host.querySelector('#dp3-ch-preview-stage')!;
      expect(stage.classList.contains('backdrop-split')).toBe(true);
      host.querySelector('[data-ch-backdrop="light"]')!.click();
      expect(panel.getBackdrop()).toBe('light');
      expect(stage.classList.contains('backdrop-light')).toBe(true);
      host.querySelector('[data-ch-backdrop="dark"]')!.click();
      expect(stage.classList.contains('backdrop-dark')).toBe(true);

      // Interactive Crosshair UI controls mutate CVars, persist to storage, and trigger live Canvas2D redraws
      const rendersBefore = renderer.getRenderCount();

      const styleSel = host.querySelector('#dp3-ch-style')!;
      styleSel.value = '4'; // Circle + Center Dot
      styleSel.dispatchEvent('change');
      expect(cvars.getNumber('cl_crosshair_style')).toBe(4);
      expect(renderer.getRenderCount()).toBeGreaterThan(rendersBefore);
      expect(ctx.strokeCalls).toBeGreaterThan(0);

      const redSwatch = host.querySelector('[data-ch-color="#ff3b4d"]')!;
      redSwatch.click();
      expect(cvars.getString('cl_crosshair_color')).toBe('#ff3b4d');
      expect(host.querySelector('#dp3-ch-color-hex')!.textContent).toBe('#FF3B4D');
      expect(redSwatch.classList.contains('active')).toBe(true);

      const sizeInput = host.querySelector('#dp3-ch-size')!;
      sizeInput.value = '16';
      sizeInput.dispatchEvent('input');
      expect(cvars.getNumber('cl_crosshair_size')).toBe(16);
      expect(host.querySelector('#dp3-ch-size-val')!.textContent).toBe('16px');

      const gapInput = host.querySelector('#dp3-ch-gap')!;
      gapInput.value = '7';
      gapInput.dispatchEvent('input');
      expect(cvars.getNumber('cl_crosshair_gap')).toBe(7);
      expect(host.querySelector('#dp3-ch-gap-val')!.textContent).toBe('7px');

      const thickInput = host.querySelector('#dp3-ch-thickness')!;
      thickInput.value = '4';
      thickInput.dispatchEvent('input');
      expect(cvars.getNumber('cl_crosshair_thickness')).toBe(4);
      expect(host.querySelector('#dp3-ch-thickness-val')!.textContent).toBe('4px');

      const dotToggle = host.querySelector('#dp3-ch-dot')!;
      dotToggle.checked = false;
      dotToggle.dispatchEvent('change');
      expect(cvars.getBoolean('cl_crosshair_dot')).toBe(false);

      const outlineToggle = host.querySelector('#dp3-ch-outline')!;
      outlineToggle.checked = false;
      outlineToggle.dispatchEvent('change');
      expect(cvars.getBoolean('cl_crosshair_outline')).toBe(false);

      // Live ~ console mutation + clamping syncs back to UI controls & redraws preview
      const rendersBeforeConsole = renderer.getRenderCount();
      cvars.set('cl_crosshair_size', 999, { archive: true }); // clamped to 28!
      expect(cvars.getNumber('cl_crosshair_size')).toBe(28);
      expect(sizeInput.value).toBe('28');
      expect(host.querySelector('#dp3-ch-size-val')!.textContent).toBe('28px');
      expect(renderer.getRenderCount()).toBeGreaterThan(rendersBeforeConsole);

      // Also persist a custom keybind before simulating full page reload
      keybinds.bindActionSlot('+forward', 0, 'i');
      panel.dispose();

      // Reload from the exact same memory localStorage -> zero login persistence verified!
      const reloadedKeybinds = new KeybindStore({ storage });
      const reloadedCvars = createDefaultCvarRegistry(storage);
      const reloadedHost = new FakeElement('div');
      body.appendChild(reloadedHost);

      const reloadedPanel = new ControlsPanelController({
        keybinds: reloadedKeybinds,
        cvars: reloadedCvars,
        initialSubTab: 'crosshair',
      });
      expect(reloadedPanel.mount(reloadedHost as unknown as HTMLElement)).toBe(true);
      expect(reloadedKeybinds.getBinding('i')).toBe('+forward');
      expect(reloadedCvars.getNumber('cl_crosshair_style')).toBe(4);
      expect(reloadedCvars.getString('cl_crosshair_color')).toBe('#ff3b4d');
      expect(reloadedCvars.getNumber('cl_crosshair_size')).toBe(28);
      expect(reloadedCvars.getNumber('cl_crosshair_gap')).toBe(7);
      expect(reloadedCvars.getNumber('cl_crosshair_thickness')).toBe(4);
      expect(reloadedCvars.getBoolean('cl_crosshair_dot')).toBe(false);
      expect(reloadedCvars.getBoolean('cl_crosshair_outline')).toBe(false);
      expect(reloadedHost.querySelector('#dp3-ch-size')!.value).toBe('28');
      expect(reloadedHost.querySelector('#dp3-ch-color-hex')!.textContent).toBe('#FF3B4D');

      // Reset Crosshair restores all 7 cl_crosshair_* cvars to defaults & persists cleanly
      reloadedHost.querySelector('#dp3-ch-reset')!.click();
      expect(reloadedCvars.getNumber('cl_crosshair_style')).toBe(DEFAULT_CROSSHAIR_CONFIG.style);
      expect(reloadedCvars.getString('cl_crosshair_color')).toBe(DEFAULT_CROSSHAIR_CONFIG.color);
      expect(reloadedCvars.getNumber('cl_crosshair_size')).toBe(DEFAULT_CROSSHAIR_CONFIG.size);
      expect(reloadedCvars.getNumber('cl_crosshair_gap')).toBe(DEFAULT_CROSSHAIR_CONFIG.gap);
      expect(reloadedCvars.getNumber('cl_crosshair_thickness')).toBe(
        DEFAULT_CROSSHAIR_CONFIG.thickness,
      );
      expect(reloadedCvars.getBoolean('cl_crosshair_dot')).toBe(DEFAULT_CROSSHAIR_CONFIG.dot);
      expect(reloadedCvars.getBoolean('cl_crosshair_outline')).toBe(
        DEFAULT_CROSSHAIR_CONFIG.outline,
      );
      expect(CROSSHAIR_CVAR_NAMES.length).toBe(7);

      reloadedPanel.dispose();
    });
  });

  it('supports Invert Mouse (Y-Axis) via Settings UI, Controls toolbar, m_invert & classic Q2 m_pitch -0.022', async () => {
    const sens = 0.0021;
    // Normal mouse: pushing forward (dy < 0) looks UP (+pitch)
    expect(computeVerticalPitchDelta(-20, sens, false, DEFAULT_Q2_M_PITCH)).toBeCloseTo(20 * sens, 8);
    // Inverted mouse: pushing forward (dy < 0) looks DOWN (-pitch), pulling back (dy > 0) looks UP (+pitch)
    expect(computeVerticalPitchDelta(-20, sens, true, -DEFAULT_Q2_M_PITCH)).toBeCloseTo(-20 * sens, 8);
    expect(computeVerticalPitchDelta(20, sens, true, -DEFAULT_Q2_M_PITCH)).toBeCloseTo(20 * sens, 8);
    // Custom vertical pitch scale (2x default m_pitch)
    expect(computeVerticalPitchDelta(10, sens, true, -0.044)).toBeCloseTo(20 * sens, 8);

    await withFakeDomEnv(async ({ body }) => {
      const storage = createMemoryStorage();
      const keybinds = new KeybindStore({ storage });
      const cvars = createDefaultCvarRegistry(storage);

      expect(cvars.getBoolean('m_invert')).toBe(false);
      expect(cvars.getNumber('m_pitch')).toBeCloseTo(DEFAULT_Q2_M_PITCH, 6);

      const host = new FakeElement('div');
      body.appendChild(host);
      const panel = new ControlsPanelController({ keybinds, cvars });
      expect(panel.mount(host as unknown as HTMLElement)).toBe(true);

      const invertCb = host.querySelector('#dp3-ctrl-invert-mouse')!;
      expect(invertCb).not.toBeNull();
      expect(invertCb.checked).toBe(false);

      // Toggle ON in Controls UI -> archives m_invert true & m_pitch -0.022
      invertCb.checked = true;
      invertCb.dispatchEvent('change');
      expect(cvars.getBoolean('m_invert')).toBe(true);
      expect(cvars.getNumber('m_pitch')).toBeCloseTo(-DEFAULT_Q2_M_PITCH, 6);

      const cfg = buildAutoexecConfig(keybinds, cvars);
      expect(cfg).toContain('seta m_invert 1');
      expect(cfg).toContain('seta m_pitch -0.022');

      // Console change `m_invert 0` + `m_pitch 0.022` live-syncs Controls checkbox OFF
      cvars.set('m_invert', false, { archive: true });
      cvars.set('m_pitch', DEFAULT_Q2_M_PITCH, { archive: true });
      expect(invertCb.checked).toBe(false);

      // Classic Quake 2 `m_pitch -0.022` live-syncs Controls checkbox ON
      cvars.set('m_pitch', -DEFAULT_Q2_M_PITCH, { archive: true });
      expect(invertCb.checked).toBe(true);

      // Persistence across reload (zero login!)
      const reloadedCvars = createDefaultCvarRegistry(storage);
      expect(reloadedCvars.getNumber('m_pitch')).toBeCloseTo(-DEFAULT_Q2_M_PITCH, 6);

      panel.dispose();
    });
  });

  it('enforces open-source, XSS-safe DOM, and three/webgpu hygiene across Wave 5 Phase 1 files', () => {
    const filesToCheck = [
      path.join(REPO_ROOT, 'apps', 'client', 'src', 'console', 'keybindStore.ts'),
      path.join(REPO_ROOT, 'apps', 'client', 'src', 'ui', 'controlsPanel.ts'),
      path.join(REPO_ROOT, 'tests', 'controlsPanel.test.ts'),
    ];

    const personalPathRe = /(?:[A-Za-z]:\\Users\\|\/Users\/|\/home\/[a-z0-9_-]+\/)/i;
    const unsafeDomRe = /\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/;
    const bareThreeRe = /from\s+['"]three['"]/;

    for (const filePath of filesToCheck) {
      const src = fs.readFileSync(filePath, 'utf8');
      const rel = path.relative(REPO_ROOT, filePath);
      expect(personalPathRe.test(src), `${rel} must not contain personal paths`).toBe(false);
      expect(bareThreeRe.test(src), `${rel} must not use bare 'three' import`).toBe(false);
      if (rel !== path.join('tests', 'controlsPanel.test.ts')) {
        expect(unsafeDomRe.test(src), `${rel} must be strictly textContent-only`).toBe(false);
      }
    }
  });
});
