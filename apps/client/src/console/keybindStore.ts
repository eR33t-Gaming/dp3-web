/**
 * Quake 2 / Digital Paint: Paintball 2 Keybind Store (`bind`, `unbind`, `unbindall`, `bindlist`).
 *
 * 100% standalone, DOM-optional, zero-allocation hot-path event resolution (`resolveKeyEvent`,
 * `resolveMouseButton`, `resolveWheel`), with localStorage persistence and Q2 config export.
 */

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface KeybindEntry {
  readonly key: string;
  readonly command: string;
}

export interface KeybindChangeEvent {
  readonly action: 'bind' | 'unbind' | 'unbindall' | 'reset' | 'load';
  readonly key?: string;
  readonly command?: string | null;
  readonly previousCommand?: string | null;
}

export interface BindActionSlotResult {
  readonly ok: boolean;
  readonly key: string | null;
  readonly swappedFromCommand: string | null;
  readonly previousSlotKey: string | null;
  readonly protectedKey?: boolean;
}

export type KeybindChangeListener = (event: KeybindChangeEvent) => void;

export const KEYBIND_STORAGE_KEY = 'dp3_q2_binds_v1';

/** Keys restored automatically by `unbindAll(true)` so users can never lock out the console or menu. */
export const SAFE_DEFAULT_KEYS: readonly string[] = Object.freeze(['~', 'escape']);

/** Authentic Quake 2 / Digital Paint: Paintball 2 default keybindings for DP3-Web. */
export const DEFAULT_KEYBINDS: Readonly<Record<string, string>> = Object.freeze({
  // Movement & Q2/DP2 strafe-jump ergonomics
  w: '+forward',
  s: '+back',
  a: '+moveleft',
  d: '+moveright',
  space: '+moveup',
  mouse2: '+moveup',
  mwheeldown: '+moveup',
  ctrl: '+movedown',
  c: '+movedown',

  // Combat, visor wipe, inspect, grenades & marker quick slots (1-8)
  mouse1: '+attack',
  r: 'wipevisor',
  f: 'inspect',
  g: '+grenade',
  h: 'smoke',
  '1': 'slot1',
  '2': 'slot2',
  '3': 'slot3',
  '4': 'slot4',
  '5': 'slot5',
  '6': 'slot6',
  '7': 'slot7',
  '8': 'slot8',

  // Gear drops & CO2 tank swap (matching consoleEngine.ts commands)
  j: 'dropflag',
  b: 'dropgun',
  n: 'emptyco2',

  // Solo Practice Jump Checkpoints
  k: 'practice_save',
  l: 'practice_load',

  // Quality presets, voting & Discord Capture Studio
  f2: 'toggle r_preset raw esports ultra',
  f3: 'toggle r_gtao',
  f4: 'toggle cl_showfps',
  f5: 'vote yes',
  f6: 'vote no',
  f8: 'clip_record',
  f9: 'screenshot',
  f10: 'toggle_cleanhud',

  // Pure DP2 text chat ([Y] All / [U] Team)
  y: 'messagemode',
  u: 'messagemode2',
  v: '+voicerecord',

  // Scoreboard, menu & drop-down console
  tab: '+scores',
  m: 'togglemenu',
  escape: 'togglemenu',
  '~': 'toggleconsole',
});

/** Canonical Quake 2 / DP2 key names (used for normalization & Tab-autocomplete). */
export const KNOWN_Q2_KEYS: readonly string[] = Object.freeze([
  // Letters
  'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm',
  'n', 'o', 'p', 'q', 'r', 's', 't', 'u', 'v', 'w', 'x', 'y', 'z',
  // Digits
  '0', '1', '2', '3', '4', '5', '6', '7', '8', '9',
  // Function keys
  'f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8', 'f9', 'f10', 'f11', 'f12',
  // Mouse & scroll wheel
  'mouse1', 'mouse2', 'mouse3', 'mouse4', 'mouse5', 'mwheelup', 'mwheeldown',
  // Core control & modifiers
  'space', 'tab', 'enter', 'escape', 'backspace',
  'ctrl', 'rctrl', 'shift', 'rshift', 'alt', 'ralt', 'capslock',
  // Navigation
  'uparrow', 'downarrow', 'leftarrow', 'rightarrow',
  'ins', 'del', 'home', 'end', 'pgup', 'pgdn', 'pause',
  // Console & punctuation
  '~', '-', '=', '[', ']', '\\', ';', "'", ',', '.', '/',
  // Keypad
  'kp_0', 'kp_1', 'kp_2', 'kp_3', 'kp_4', 'kp_5', 'kp_6', 'kp_7', 'kp_8', 'kp_9',
  'kp_enter', 'kp_plus', 'kp_minus', 'kp_star', 'kp_slash', 'kp_del',
]);

const KNOWN_KEY_SET = new Set<string>(KNOWN_Q2_KEYS);
const KEY_ORDER_INDEX = new Map<string, number>(KNOWN_Q2_KEYS.map((k, i) => [k, i]));

/** Exact browser `KeyboardEvent.code` -> canonical Q2 key map. */
const KEYBOARD_CODE_MAP: Readonly<Record<string, string>> = {
  // Letters
  KeyA: 'a', KeyB: 'b', KeyC: 'c', KeyD: 'd', KeyE: 'e', KeyF: 'f', KeyG: 'g',
  KeyH: 'h', KeyI: 'i', KeyJ: 'j', KeyK: 'k', KeyL: 'l', KeyM: 'm', KeyN: 'n',
  KeyO: 'o', KeyP: 'p', KeyQ: 'q', KeyR: 'r', KeyS: 's', KeyT: 't', KeyU: 'u',
  KeyV: 'v', KeyW: 'w', KeyX: 'x', KeyY: 'y', KeyZ: 'z',
  // Digits
  Digit0: '0', Digit1: '1', Digit2: '2', Digit3: '3', Digit4: '4',
  Digit5: '5', Digit6: '6', Digit7: '7', Digit8: '8', Digit9: '9',
  // Function keys
  F1: 'f1', F2: 'f2', F3: 'f3', F4: 'f4', F5: 'f5', F6: 'f6',
  F7: 'f7', F8: 'f8', F9: 'f9', F10: 'f10', F11: 'f11', F12: 'f12',
  // Control & modifiers
  Space: 'space',
  Tab: 'tab',
  Enter: 'enter',
  Escape: 'escape',
  Backspace: 'backspace',
  Backquote: '~',
  ControlLeft: 'ctrl',
  ControlRight: 'rctrl',
  ShiftLeft: 'shift',
  ShiftRight: 'rshift',
  AltLeft: 'alt',
  AltRight: 'ralt',
  CapsLock: 'capslock',
  // Navigation
  ArrowUp: 'uparrow',
  ArrowDown: 'downarrow',
  ArrowLeft: 'leftarrow',
  ArrowRight: 'rightarrow',
  Insert: 'ins',
  Delete: 'del',
  Home: 'home',
  End: 'end',
  PageUp: 'pgup',
  PageDown: 'pgdn',
  Pause: 'pause',
  // Punctuation
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
  // Keypad
  Numpad0: 'kp_0', Numpad1: 'kp_1', Numpad2: 'kp_2', Numpad3: 'kp_3', Numpad4: 'kp_4',
  Numpad5: 'kp_5', Numpad6: 'kp_6', Numpad7: 'kp_7', Numpad8: 'kp_8', Numpad9: 'kp_9',
  NumpadEnter: 'kp_enter',
  NumpadAdd: 'kp_plus',
  NumpadSubtract: 'kp_minus',
  NumpadMultiply: 'kp_star',
  NumpadDivide: 'kp_slash',
  NumpadDecimal: 'kp_del',
};

/** Lowercased human & Quake 2 / DP2 console key aliases -> canonical Q2 key name. */
const KEY_ALIAS_MAP: Readonly<Record<string, string>> = {
  // Console tilde / backquote
  '`': '~',
  '~': '~',
  tilde: '~',
  backquote: '~',
  grave: '~',
  console: '~',
  // Common control & modifier aliases
  esc: 'escape',
  spacebar: 'space',
  return: 'enter',
  bs: 'backspace',
  bksp: 'backspace',
  lctrl: 'ctrl',
  control: 'ctrl',
  lcontrol: 'ctrl',
  controlleft: 'ctrl',
  rcontrol: 'rctrl',
  controlright: 'rctrl',
  lshift: 'shift',
  shiftleft: 'shift',
  shiftright: 'rshift',
  lalt: 'alt',
  altleft: 'alt',
  altright: 'ralt',
  caps: 'capslock',
  // Arrow & navigation aliases
  up: 'uparrow',
  arrowup: 'uparrow',
  down: 'downarrow',
  arrowdown: 'downarrow',
  left: 'leftarrow',
  arrowleft: 'leftarrow',
  right: 'rightarrow',
  arrowright: 'rightarrow',
  insert: 'ins',
  delete: 'del',
  pageup: 'pgup',
  pagedown: 'pgdn',
  // Mouse aliases
  m1: 'mouse1',
  lmb: 'mouse1',
  mouseleft: 'mouse1',
  button0: 'mouse1',
  m2: 'mouse2',
  rmb: 'mouse2',
  mouseright: 'mouse2',
  button2: 'mouse2',
  m3: 'mouse3',
  mmb: 'mouse3',
  mousemiddle: 'mouse3',
  button1: 'mouse3',
  m4: 'mouse4',
  mouseback: 'mouse4',
  button3: 'mouse4',
  m5: 'mouse5',
  mouseforward: 'mouse5',
  button4: 'mouse5',
  mwu: 'mwheelup',
  wheelup: 'mwheelup',
  mwd: 'mwheeldown',
  wheeldown: 'mwheeldown',
  // Punctuation aliases
  semicolon: ';',
  minus: '-',
  equal: '=',
  equals: '=',
  bracketleft: '[',
  lbracket: '[',
  bracketright: ']',
  rbracket: ']',
  backslash: '\\',
  quote: "'",
  apostrophe: "'",
  comma: ',',
  period: '.',
  dot: '.',
  slash: '/',
  // Keypad aliases
  kp_ins: 'kp_0',
  kp_end: 'kp_1',
  kp_downarrow: 'kp_2',
  kp_pgdn: 'kp_3',
  kp_leftarrow: 'kp_4',
  kp_5: 'kp_5',
  kp_rightarrow: 'kp_6',
  kp_home: 'kp_7',
  kp_uparrow: 'kp_8',
  kp_pgup: 'kp_9',
  numpad0: 'kp_0',
  numpad1: 'kp_1',
  numpad2: 'kp_2',
  numpad3: 'kp_3',
  numpad4: 'kp_4',
  numpad5: 'kp_5',
  numpad6: 'kp_6',
  numpad7: 'kp_7',
  numpad8: 'kp_8',
  numpad9: 'kp_9',
  numpadenter: 'kp_enter',
  numpadadd: 'kp_plus',
  numpadsubtract: 'kp_minus',
  numpadmultiply: 'kp_star',
  numpaddivide: 'kp_slash',
  numpaddecimal: 'kp_del',
};

/**
 * Converts a browser `KeyboardEvent.code` (e.g. `'KeyW'`, `'Backquote'`, `'ControlLeft'`)
 * to its canonical Q2/DP2 key name (`'w'`, `'~'`, `'ctrl'`), or `null` if unmapped.
 */
export function keyboardCodeToQ2Key(code: string): string | null {
  if (typeof code !== 'string' || code.length === 0) return null;
  return KEYBOARD_CODE_MAP[code] ?? null;
}

/**
 * Converts a browser `MouseEvent.button` (`0`=left, `1`=middle, `2`=right, `3`=back, `4`=forward)
 * to its canonical Q2/DP2 mouse key (`'mouse1'`, `'mouse3'`, `'mouse2'`, `'mouse4'`, `'mouse5'`).
 */
export function mouseButtonToQ2Key(button: number): string | null {
  switch (button) {
    case 0:
      return 'mouse1';
    case 1:
      return 'mouse3';
    case 2:
      return 'mouse2';
    case 3:
      return 'mouse4';
    case 4:
      return 'mouse5';
    default:
      return null;
  }
}

/**
 * Normalizes any user-entered key token, Q2/DP2 alias, or DOM `KeyboardEvent.code`
 * into a canonical key in `KNOWN_Q2_KEYS`, returning `null` for invalid keys.
 */
export function normalizeQ2Key(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  if (raw === ' ') return 'space';
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;

  // Support direct DOM KeyboardEvent.code inputs (e.g. 'KeyW', 'Digit1', 'Backquote')
  const fromCode = KEYBOARD_CODE_MAP[trimmed];
  if (fromCode) return fromCode;

  const lower = trimmed.toLowerCase();
  if (KNOWN_KEY_SET.has(lower)) return lower;

  const alias = KEY_ALIAS_MAP[lower];
  if (alias) return alias;

  // Support case-insensitive DOM code forms like 'keyw' or 'digit4'
  if (lower.startsWith('key') && lower.length === 4) {
    const ch = lower[3];
    if (KNOWN_KEY_SET.has(ch)) return ch;
  }
  if (lower.startsWith('digit') && lower.length === 6) {
    const d = lower[5];
    if (KNOWN_KEY_SET.has(d)) return d;
  }

  return null;
}

const KEY_DISPLAY_LABELS: Readonly<Record<string, string>> = Object.freeze({
  mouse1: 'LMB',
  mouse2: 'RMB',
  mouse3: 'MMB',
  mouse4: 'Mouse 4',
  mouse5: 'Mouse 5',
  mwheelup: 'Wheel Up',
  mwheeldown: 'Wheel Down',
  space: 'Space',
  tab: 'Tab',
  enter: 'Enter',
  escape: 'Esc',
  backspace: 'Backspace',
  ctrl: 'Ctrl',
  rctrl: 'RCtrl',
  shift: 'Shift',
  rshift: 'RShift',
  alt: 'Alt',
  ralt: 'RAlt',
  capslock: 'Caps Lock',
  uparrow: '↑',
  downarrow: '↓',
  leftarrow: '←',
  rightarrow: '→',
  ins: 'Ins',
  del: 'Del',
  home: 'Home',
  end: 'End',
  pgup: 'PgUp',
  pgdn: 'PgDn',
  pause: 'Pause',
  '~': '~',
  kp_0: 'Num 0',
  kp_1: 'Num 1',
  kp_2: 'Num 2',
  kp_3: 'Num 3',
  kp_4: 'Num 4',
  kp_5: 'Num 5',
  kp_6: 'Num 6',
  kp_7: 'Num 7',
  kp_8: 'Num 8',
  kp_9: 'Num 9',
  kp_enter: 'Num Enter',
  kp_plus: 'Num +',
  kp_minus: 'Num -',
  kp_star: 'Num *',
  kp_slash: 'Num /',
  kp_del: 'Num .',
});

/**
 * Formats any canonical Q2/DP2 key (or alias / DOM code) into a crisp human-readable keycap badge label
 * (e.g. `'mouse1' -> 'LMB'`, `'mouse2' -> 'RMB'`, `'mwheeldown' -> 'Wheel Down'`, `'space' -> 'Space'`).
 */
export function formatKeyLabel(canonicalKey: string): string {
  if (typeof canonicalKey !== 'string' || canonicalKey.trim().length === 0) return '—';
  const norm = normalizeQ2Key(canonicalKey) ?? canonicalKey.trim().toLowerCase();
  const mapped = KEY_DISPLAY_LABELS[norm];
  if (mapped) return mapped;
  if (norm.length === 1) return norm.toUpperCase();
  if (/^f\d{1,2}$/.test(norm)) return norm.toUpperCase();
  return norm.toUpperCase();
}

function escapeQ2Quoted(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function formatBindKeyToken(key: string): string {
  // Quote keys that could interfere with Q2 semicolon chaining or tokenization
  if (key === ';' || key === '"' || key === '\\' || /\s/.test(key)) {
    return `"${escapeQ2Quoted(key)}"`;
  }
  return key;
}

function resolveDefaultBrowserStorage(): StorageLike | null {
  try {
    const g = globalThis as { localStorage?: StorageLike };
    return g.localStorage ?? null;
  } catch {
    return null;
  }
}

export interface KeybindStoreOptions {
  storage?: StorageLike | null;
  storageKey?: string;
  defaults?: Readonly<Record<string, string>>;
  autoLoad?: boolean;
}

interface PersistedKeybindsV1 {
  version: 1;
  voiceBindingKnown?: boolean;
  binds: Record<string, string>;
}

export class KeybindStore {
  private readonly bindings = new Map<string, string>();
  /** Exact lowercase command -> ordered canonical keys (zero-allocation hot-path index + stable Primary/Secondary order). */
  private readonly commandKeyIndex = new Map<string, string[]>();
  private readonly defaultKeyOrder = new Map<string, number>();
  private readonly listeners = new Set<KeybindChangeListener>();
  private readonly storage: StorageLike | null;
  private readonly storageKey: string;
  private readonly defaults: Readonly<Record<string, string>>;

  constructor(options?: KeybindStoreOptions) {
    this.storage = options && 'storage' in options ? (options.storage ?? null) : resolveDefaultBrowserStorage();
    this.storageKey = options?.storageKey ?? KEYBIND_STORAGE_KEY;
    this.defaults = options?.defaults ?? DEFAULT_KEYBINDS;

    let orderIdx = 0;
    for (const rawKey of Object.keys(this.defaults)) {
      const k = normalizeQ2Key(rawKey);
      if (k && !this.defaultKeyOrder.has(k)) {
        this.defaultKeyOrder.set(k, orderIdx++);
      }
    }

    this.applyDefaultsInternal();
    if (options?.autoLoad !== false) {
      this.load();
    }
  }

  private applyDefaultsInternal(): void {
    this.bindings.clear();
    this.commandKeyIndex.clear();
    for (const [rawKey, rawCmd] of Object.entries(this.defaults)) {
      const k = normalizeQ2Key(rawKey);
      const cmd = typeof rawCmd === 'string' ? rawCmd.trim() : '';
      if (k && cmd.length > 0) {
        this.bindings.set(k, cmd);
        this.appendIndexKey(cmd, k);
      }
    }
  }

  private appendIndexKey(command: string, key: string): void {
    const cmdKey = command.trim().toLowerCase();
    let list = this.commandKeyIndex.get(cmdKey);
    if (!list) {
      list = [key];
      this.commandKeyIndex.set(cmdKey, list);
      return;
    }
    if (!list.includes(key)) {
      list.push(key);
    }
  }

  private removeIndexKey(command: string, key: string): void {
    const cmdKey = command.trim().toLowerCase();
    const list = this.commandKeyIndex.get(cmdKey);
    if (!list) return;
    const idx = list.indexOf(key);
    if (idx !== -1) {
      list.splice(idx, 1);
      if (list.length === 0) {
        this.commandKeyIndex.delete(cmdKey);
      }
    }
  }

  private rebuildCommandIndex(): void {
    this.commandKeyIndex.clear();
    const byCmd = new Map<string, string[]>();
    for (const [k, cmd] of this.bindings.entries()) {
      const cmdKey = cmd.trim().toLowerCase();
      let list = byCmd.get(cmdKey);
      if (!list) {
        list = [];
        byCmd.set(cmdKey, list);
      }
      list.push(k);
    }
    for (const [cmdKey, keys] of byCmd.entries()) {
      // Preserve authentic DP2 default slot order (e.g. Space before RMB, Ctrl before C), then canonical order
      keys.sort((a, b) => {
        const da = this.defaultKeyOrder.get(a);
        const db = this.defaultKeyOrder.get(b);
        if (da !== undefined && db !== undefined) return da - db;
        if (da !== undefined) return -1;
        if (db !== undefined) return 1;
        return (KEY_ORDER_INDEX.get(a) ?? 999) - (KEY_ORDER_INDEX.get(b) ?? 999) || a.localeCompare(b);
      });
      this.commandKeyIndex.set(cmdKey, keys);
    }
  }

  private emit(event: KeybindChangeEvent): void {
    for (const cb of this.listeners) {
      cb(event);
    }
  }

  /**
   * Binds `key` (normalized to canonical Q2 key name) to `command` (preserving semicolon chains).
   * Returns `true` on success, `false` if `key` is unrecognized or `command` is blank.
   */
  bind(key: string, command: string): boolean {
    const canonical = normalizeQ2Key(key);
    if (!canonical) return false;
    const cleanedCmd = typeof command === 'string' ? command.trim() : '';
    if (cleanedCmd.length === 0) return false;

    const prev = this.bindings.get(canonical) ?? null;
    if (prev && prev.trim().toLowerCase() !== cleanedCmd.toLowerCase()) {
      this.removeIndexKey(prev, canonical);
    }
    this.bindings.set(canonical, cleanedCmd);
    this.appendIndexKey(cleanedCmd, canonical);
    this.save();
    this.emit({ action: 'bind', key: canonical, command: cleanedCmd, previousCommand: prev });
    return true;
  }

  /** Unbinds `key` if bound. Returns `true` if a binding was removed, `false` otherwise. */
  unbind(key: string): boolean {
    const canonical = normalizeQ2Key(key);
    if (!canonical) return false;
    const prev = this.bindings.get(canonical);
    if (prev === undefined) return false;

    this.bindings.delete(canonical);
    this.removeIndexKey(prev, canonical);
    this.save();
    this.emit({ action: 'unbind', key: canonical, command: null, previousCommand: prev });
    return true;
  }

  /**
   * Clears all keybindings. When `restoreSafeDefaults` is `true` (default), restores
   * `'~' -> 'toggleconsole'` and `'escape' -> 'togglemenu'` so users cannot lock themselves out!
   */
  unbindAll(restoreSafeDefaults = true): void {
    this.bindings.clear();
    if (restoreSafeDefaults) {
      this.bindings.set('~', this.defaults['~'] ?? 'toggleconsole');
      this.bindings.set('escape', this.defaults.escape ?? 'togglemenu');
    }
    this.rebuildCommandIndex();
    this.save();
    this.emit({ action: 'unbindall' });
  }

  /** Restores all authentic Q2/DP2 default keybindings and persists them. */
  resetDefaults(): void {
    this.applyDefaultsInternal();
    this.save();
    this.emit({ action: 'reset' });
  }

  /** Looks up the command bound to `key` (accepting aliases & DOM codes), or `null`. */
  getBinding(key: string): string | null {
    const canonical = normalizeQ2Key(key);
    if (!canonical) return null;
    return this.bindings.get(canonical) ?? null;
  }

  /** Returns all canonical keys whose bound command matches `cmdFragment` (case-insensitive). */
  getKeysForCommand(cmdFragment: string): string[] {
    const frag = typeof cmdFragment === 'string' ? cmdFragment.trim().toLowerCase() : '';
    if (frag.length === 0) return [];
    const matched: string[] = [];
    for (const [k, cmd] of this.bindings.entries()) {
      if (cmd.toLowerCase().includes(frag)) {
        matched.push(k);
      }
    }
    matched.sort((a, b) => (KEY_ORDER_INDEX.get(a) ?? 999) - (KEY_ORDER_INDEX.get(b) ?? 999) || a.localeCompare(b));
    return matched;
  }

  /**
   * Exact case-insensitive command lookup (so `+moveup` never collides with substrings),
   * returning ordered `[Primary, Secondary, ...]` canonical Q2 keys!
   */
  getKeysForExactCommand(command: string): string[] {
    const cmdKey = typeof command === 'string' ? command.trim().toLowerCase() : '';
    if (cmdKey.length === 0) return [];
    const list = this.commandKeyIndex.get(cmdKey);
    return list ? list.slice() : [];
  }

  /**
   * Binds `newKey` to `command` in Primary (`slotIndex = 0`) or Secondary (`slotIndex = 1`) slot.
   * Protects `'~'` and `'escape'` from lockout, clears the prior key in that slot cleanly,
   * and reports `swappedFromCommand` when `newKey` was reassigned from another action!
   */
  bindActionSlot(command: string, slotIndex: 0 | 1, newKey: string): BindActionSlotResult {
    const cleanedCmd = typeof command === 'string' ? command.trim() : '';
    const cmdKey = cleanedCmd.toLowerCase();
    const canonical = normalizeQ2Key(newKey);
    if (!canonical || cleanedCmd.length === 0) {
      return { ok: false, key: null, swappedFromCommand: null, previousSlotKey: null };
    }

    // Lockout protection: never allow reassigning '~' away from toggleconsole or 'escape' away from togglemenu!
    if (
      (canonical === '~' && cmdKey !== 'toggleconsole') ||
      (canonical === 'escape' && cmdKey !== 'togglemenu')
    ) {
      return {
        ok: false,
        key: canonical,
        swappedFromCommand: null,
        previousSlotKey: null,
        protectedKey: true,
      };
    }

    const existingList = this.commandKeyIndex.get(cmdKey)?.slice() ?? [];
    const previousSlotKey = existingList[slotIndex] ?? null;

    // Protect sole console/menu safe key from being overwritten in-place
    if (
      previousSlotKey &&
      previousSlotKey !== canonical &&
      ((previousSlotKey === '~' && cmdKey === 'toggleconsole') ||
        (previousSlotKey === 'escape' && cmdKey === 'togglemenu')) &&
      existingList.length <= 1
    ) {
      return {
        ok: false,
        key: canonical,
        swappedFromCommand: null,
        previousSlotKey,
        protectedKey: true,
      };
    }

    // No-op if exact key is already sitting in this exact slot
    if (previousSlotKey === canonical) {
      return { ok: true, key: canonical, swappedFromCommand: null, previousSlotKey };
    }

    const priorBindingOnNewKey = this.bindings.get(canonical) ?? null;
    const swappedFromCommand =
      priorBindingOnNewKey && priorBindingOnNewKey.trim().toLowerCase() !== cmdKey
        ? priorBindingOnNewKey
        : null;

    // Remove newKey from its previous command's reverse index if reassigned
    if (swappedFromCommand) {
      this.removeIndexKey(swappedFromCommand, canonical);
    }

    // Remove the old key currently occupying `slotIndex` (if any, and not the same key)
    if (previousSlotKey && previousSlotKey !== canonical) {
      this.bindings.delete(previousSlotKey);
      this.removeIndexKey(cleanedCmd, previousSlotKey);
    }

    // Build updated ordered slot array for this command (avoid duplicates if moving between slots 0 <-> 1)
    const nextSlots = (this.commandKeyIndex.get(cmdKey) ?? []).filter((k) => k !== canonical);
    const insertAt = Math.min(slotIndex, nextSlots.length);
    nextSlots.splice(insertAt, 0, canonical);
    this.commandKeyIndex.set(cmdKey, nextSlots);

    this.bindings.set(canonical, cleanedCmd);
    this.save();
    this.emit({
      action: 'bind',
      key: canonical,
      command: cleanedCmd,
      previousCommand: priorBindingOnNewKey,
    });

    return {
      ok: true,
      key: canonical,
      swappedFromCommand,
      previousSlotKey,
    };
  }

  /** Unbinds the key currently occupying Primary (`0`) or Secondary (`1`) slot for `command`. */
  unbindActionSlot(command: string, slotIndex: 0 | 1): boolean {
    const cmdKey = typeof command === 'string' ? command.trim().toLowerCase() : '';
    if (cmdKey.length === 0) return false;
    const keys = this.commandKeyIndex.get(cmdKey);
    if (!keys || slotIndex >= keys.length) return false;

    const targetKey = keys[slotIndex];
    // Protect sole safe key ('~' for toggleconsole, 'escape' for togglemenu) from UI lockout
    if (
      ((targetKey === '~' && cmdKey === 'toggleconsole') ||
        (targetKey === 'escape' && cmdKey === 'togglemenu')) &&
      keys.length <= 1
    ) {
      return false;
    }

    return this.unbind(targetKey);
  }

  /** Human-friendly keycap badge label (`mouse1` -> `LMB`, `mwheeldown` -> `Wheel Down`, `space` -> `Space`). */
  formatKeyLabel(canonicalKey: string): string {
    return formatKeyLabel(canonicalKey);
  }

  /**
   * Zero-allocation hot-path predicate checking whether ANY key bound to exact `command`
   * is currently held inside `pressedQ2Keys` (used by 180Hz-360Hz input loops!).
   */
  isCommandActive(command: string, pressedQ2Keys: ReadonlySet<string>): boolean {
    if (pressedQ2Keys.size === 0) return false;
    const keys = this.commandKeyIndex.get(command.trim().toLowerCase());
    if (!keys) return false;
    for (let i = 0; i < keys.length; i++) {
      if (pressedQ2Keys.has(keys[i])) return true;
    }
    return false;
  }

  /** Returns all active keybindings in deterministic canonical Q2 key order. */
  listBindings(): KeybindEntry[] {
    const entries: KeybindEntry[] = [];
    for (const [key, command] of this.bindings.entries()) {
      entries.push({ key, command });
    }
    entries.sort(
      (a, b) => (KEY_ORDER_INDEX.get(a.key) ?? 999) - (KEY_ORDER_INDEX.get(b.key) ?? 999) || a.key.localeCompare(b.key),
    );
    return entries;
  }

  /** Zero-allocation runtime resolver for `KeyboardEvent.code` -> bound command string. */
  resolveKeyEvent(code: string): string | null {
    const k = KEYBOARD_CODE_MAP[code];
    if (k === undefined) return null;
    return this.bindings.get(k) ?? null;
  }

  /** Zero-allocation runtime resolver for `MouseEvent.button` -> bound command string. */
  resolveMouseButton(button: number): string | null {
    const k = mouseButtonToQ2Key(button);
    if (k === null) return null;
    return this.bindings.get(k) ?? null;
  }

  /** Zero-allocation runtime resolver for `WheelEvent.deltaY` -> bound command string. */
  resolveWheel(deltaY: number): string | null {
    if (!Number.isFinite(deltaY) || deltaY === 0) return null;
    return this.bindings.get(deltaY > 0 ? 'mwheeldown' : 'mwheelup') ?? null;
  }

  /** Subscribes to keybind mutations (`bind`, `unbind`, `unbindall`, `reset`, `load`). */
  onChange(cb: KeybindChangeListener): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  /** Persists current keybindings to configured storage. Returns `true` if written. */
  save(): boolean {
    if (!this.storage) return false;
    try {
      const binds: Record<string, string> = {};
      for (const { key, command } of this.listBindings()) {
        binds[key] = command;
      }
      const payload: PersistedKeybindsV1 = { version: 1, binds, voiceBindingKnown: true };
      this.storage.setItem(this.storageKey, JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  /** Loads persisted keybindings from storage, silently keeping current state if absent/corrupt. */
  load(): boolean {
    if (!this.storage) return false;
    try {
      const raw = this.storage.getItem(this.storageKey);
      if (!raw) return false;
      const parsed = JSON.parse(raw) as Partial<PersistedKeybindsV1> | Record<string, unknown> | null;
      if (!parsed || typeof parsed !== 'object') return false;

      const rawMap =
        'version' in parsed && parsed.version === 1 && parsed.binds && typeof parsed.binds === 'object'
          ? (parsed.binds as Record<string, unknown>)
          : (parsed as Record<string, unknown>);

      const next = new Map<string, string>();
      for (const [kRaw, vRaw] of Object.entries(rawMap)) {
        const k = normalizeQ2Key(kRaw);
        if (!k || typeof vRaw !== 'string') continue;
        const cmd = vRaw.trim();
        if (cmd.length > 0) {
          next.set(k, cmd);
        }
      }

      // Give pre-voice profiles the new default only if V is free. Once saved,
      // respect intentional unbinds as well as alternate keys.
      if (this.defaults === DEFAULT_KEYBINDS && !parsed.voiceBindingKnown &&
          !next.has('v') && next.size > SAFE_DEFAULT_KEYS.length && !Array.from(next.values()).includes('+voicerecord')) {
        next.set('v', DEFAULT_KEYBINDS.v);
      }
      this.bindings.clear();
      for (const [k, cmd] of next.entries()) {
        this.bindings.set(k, cmd);
      }
      this.rebuildCommandIndex();
      this.emit({ action: 'load' });
      return true;
    } catch {
      return false;
    }
  }

  /** Exports all active keybindings as authentic Q2/DP2 `bind <key> "<command>"` autoexec lines. */
  exportConfig(): string {
    const entries = this.listBindings();
    const lines: string[] = [];
    for (let i = 0; i < entries.length; i++) {
      const { key, command } = entries[i];
      lines.push(`bind ${formatBindKeyToken(key)} "${escapeQ2Quoted(command)}"`);
    }
    return lines.join('\n');
  }
}

/** Factory creating a ready-to-use DP3-Web `KeybindStore` backed by `storage` (or browser `localStorage`). */
export function createDefaultKeybindStore(storage?: StorageLike | null): KeybindStore {
  return new KeybindStore(storage === undefined ? undefined : { storage });
}
