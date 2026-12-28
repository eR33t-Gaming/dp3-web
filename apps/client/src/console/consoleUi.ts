import { ConsoleEngine, type ConsoleLogLine } from './consoleEngine.js';

export interface ConsoleUiOptions {
  /** DOM parent to mount the drop-down overlay into (defaults to `document.body`). */
  parent?: HTMLElement | null;
  /** Optional callback invoked whenever the console opens or closes. */
  onOpenChange?: (open: boolean) => void;
  /** Whether to attach global capture-phase key/mouse interceptors automatically (default true). */
  bindGlobalEvents?: boolean;
}

const CONSOLE_UI_STYLE_ID = 'dp3-q2-console-styles';
const CONSOLE_UI_ROOT_ID = 'dp3-console-root';

const CONSOLE_UI_CSS = `
#${CONSOLE_UI_ROOT_ID} {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  height: 42vh;
  min-height: 190px;
  max-height: 78vh;
  z-index: 90;
  display: none;
  flex-direction: column;
  background: rgba(7, 11, 17, var(--dp3-con-alpha, 0.90));
  border-bottom: 2px solid rgba(57, 211, 83, 0.62);
  box-shadow: 0 14px 44px rgba(0, 0, 0, 0.72);
  backdrop-filter: blur(10px);
  color: #e6edf5;
  font-family: var(--font-mono, 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: 12px;
  transform: translate3d(0, -100%, 0);
  transition: transform 140ms cubic-bezier(0.22, 1, 0.36, 1);
  pointer-events: none;
  user-select: text;
}

#${CONSOLE_UI_ROOT_ID}.dp3-con-open {
  display: flex;
  transform: translate3d(0, 0, 0);
  pointer-events: auto;
}

.dp3-con-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 6px 14px;
  background: rgba(14, 21, 31, 0.92);
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  font-size: 10.5px;
  letter-spacing: 0.08em;
  flex-shrink: 0;
}

.dp3-con-title {
  color: #39d353;
  font-weight: 800;
}

.dp3-con-hint {
  color: #8b98a8;
  font-weight: 500;
}

.dp3-con-log {
  flex: 1 1 auto;
  overflow-y: auto;
  padding: 8px 14px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  line-height: 1.42;
  white-space: pre-wrap;
  word-break: break-word;
}

.dp3-con-line {
  font-size: 12px;
}

.dp3-con-line.lvl-cmd {
  color: #f4f8fc;
  font-weight: 700;
}

.dp3-con-line.lvl-ok {
  color: #39d353;
}

.dp3-con-line.lvl-info {
  color: #cbd5e1;
}

.dp3-con-line.lvl-system {
  color: #38bdf8;
}

.dp3-con-line.lvl-warn {
  color: #fbbf24;
}

.dp3-con-line.lvl-error {
  color: #ff4f5e;
}

.dp3-con-suggest {
  display: none;
  flex-wrap: wrap;
  gap: 5px;
  padding: 5px 14px;
  background: rgba(12, 18, 28, 0.94);
  border-top: 1px solid rgba(56, 189, 248, 0.22);
  flex-shrink: 0;
}

.dp3-con-suggest.visible {
  display: flex;
}

.dp3-con-chip {
  padding: 2px 7px;
  border-radius: 4px;
  background: rgba(56, 189, 248, 0.12);
  border: 1px solid rgba(56, 189, 248, 0.34);
  color: #bae6fd;
  font-size: 10.5px;
  font-weight: 600;
}

.dp3-con-chip.more {
  background: rgba(255, 255, 255, 0.06);
  border-color: rgba(255, 255, 255, 0.16);
  color: #94a3b8;
}

.dp3-con-input-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 14px 9px;
  background: rgba(6, 9, 14, 0.96);
  border-top: 1px solid rgba(57, 211, 83, 0.36);
  flex-shrink: 0;
}

.dp3-con-prompt {
  color: #39d353;
  font-weight: 800;
  font-size: 13px;
  user-select: none;
}

.dp3-con-input {
  flex: 1 1 auto;
  background: transparent;
  border: none;
  outline: none;
  color: #ffffff;
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 600;
  caret-color: #39d353;
  user-select: text;
}

.dp3-con-input::placeholder {
  color: rgba(139, 152, 168, 0.62);
  font-weight: 400;
}
`;

function ensureConsoleStyles(): void {
  if (typeof document === 'undefined' || !document.head) return;
  if (document.getElementById(CONSOLE_UI_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = CONSOLE_UI_STYLE_ID;
  style.textContent = CONSOLE_UI_CSS;
  document.head.appendChild(style);
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!target || typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

function isBackquoteKey(e: KeyboardEvent): boolean {
  return e.code === 'Backquote' || e.key === '`' || e.key === '~';
}

/**
 * Translucent Quake 2 / DP2 Drop-Down Terminal UI Overlay.
 *
 * - Slides smoothly from top `con_height` (42% default) at `con_alpha` (0.90 default).
 * - Toggles on `~`/`Backquote`, closes cleanly on `Escape`.
 * - Strictly blocks game keyboard/mouse/wheel input while open.
 * - **ZERO side-effects & ZERO DOM work when closed!** (Defers log rendering until open.)
 * - Self-injects scoped `<style>` and container (zero edits to `index.html` or `style.css`).
 */
export class ConsoleUi {
  private readonly engine: ConsoleEngine;
  private readonly onOpenChange?: (open: boolean) => void;
  private readonly bindGlobalEvents: boolean;

  private rootEl: HTMLElement | null = null;
  private logEl: HTMLElement | null = null;
  private suggestEl: HTMLElement | null = null;
  private inputEl: HTMLInputElement | null = null;

  private openState = false;
  private logsDirty = true;
  private mounted = false;
  private disposed = false;

  private unsubLog: (() => void) | null = null;
  private unsubHeight: (() => void) | null = null;
  private unsubAlpha: (() => void) | null = null;

  // Bound event listeners for clean disposal
  private readonly onWindowKeyDownCapture = (e: KeyboardEvent) => this.handleWindowKeyDown(e);
  private readonly onWindowKeyUpCapture = (e: KeyboardEvent) => this.blockWhenOpen(e);
  private readonly onWindowKeyPressCapture = (e: KeyboardEvent) => this.blockWhenOpen(e);
  private readonly onWindowMouseCapture = (e: MouseEvent) => this.blockPointerOutsideConsole(e);
  private readonly onWindowWheelCapture = (e: WheelEvent) => this.blockPointerOutsideConsole(e);

  constructor(engine: ConsoleEngine, options: ConsoleUiOptions = {}) {
    this.engine = engine;
    this.onOpenChange = options.onOpenChange;
    this.bindGlobalEvents = options.bindGlobalEvents ?? true;

    this.unsubLog = this.engine.onLog((line) => {
      // Strictly ZERO DOM work while closed! Mark dirty and flush when opened.
      if (!this.openState || !this.logEl) {
        this.logsDirty = true;
        return;
      }
      if (line === null) {
        this.logEl.textContent = '';
        return;
      }
      this.appendLineNode(line);
      this.trimLogDom();
      this.logEl.scrollTop = this.logEl.scrollHeight;
    });

    this.unsubHeight = this.engine.cvars.onChange('con_height', () => {
      if (this.openState) this.syncAppearanceFromCvars();
    });
    this.unsubAlpha = this.engine.cvars.onChange('con_alpha', () => {
      if (this.openState) this.syncAppearanceFromCvars();
    });

    if (options.parent !== null && typeof document !== 'undefined') {
      const target = options.parent ?? document.body;
      if (target) this.mount(target);
    }
  }

  isOpen(): boolean {
    return this.openState;
  }

  isMounted(): boolean {
    return this.mounted;
  }

  mount(parent: HTMLElement = document.body): void {
    if (this.disposed || this.mounted || typeof document === 'undefined' || !parent) return;
    ensureConsoleStyles();

    const root = document.createElement('div');
    root.id = CONSOLE_UI_ROOT_ID;
    root.setAttribute('role', 'region');
    root.setAttribute('aria-label', 'DP3 Quake 2 Console');
    root.setAttribute('aria-hidden', 'true');

    const head = document.createElement('div');
    head.className = 'dp3-con-head';
    const title = document.createElement('span');
    title.className = 'dp3-con-title';
    title.textContent = 'DP3: REPAINTED // Q2 CONSOLE';
    const hint = document.createElement('span');
    hint.className = 'dp3-con-hint';
    hint.textContent = '[TAB] Complete · [↑/↓] History · [~ / ESC] Close';
    head.appendChild(title);
    head.appendChild(hint);

    const logEl = document.createElement('div');
    logEl.className = 'dp3-con-log';

    const suggestEl = document.createElement('div');
    suggestEl.className = 'dp3-con-suggest';

    const inputRow = document.createElement('div');
    inputRow.className = 'dp3-con-input-row';
    const prompt = document.createElement('span');
    prompt.className = 'dp3-con-prompt';
    prompt.textContent = ']';
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'dp3-con-input';
    input.spellcheck = false;
    input.autocomplete = 'off';
    input.placeholder = 'Enter Q2/DP2 command or cvar (e.g. fov 105, map blitz, bind k "toggle cl_showfps")...';
    inputRow.appendChild(prompt);
    inputRow.appendChild(input);

    root.appendChild(head);
    root.appendChild(logEl);
    root.appendChild(suggestEl);
    root.appendChild(inputRow);
    parent.appendChild(root);

    input.addEventListener('keydown', (e) => this.handleInputKeyDown(e));

    this.rootEl = root;
    this.logEl = logEl;
    this.suggestEl = suggestEl;
    this.inputEl = input;
    this.mounted = true;
    this.logsDirty = true;

    if (this.bindGlobalEvents && typeof window !== 'undefined') {
      window.addEventListener('keydown', this.onWindowKeyDownCapture, true);
      window.addEventListener('keyup', this.onWindowKeyUpCapture, true);
      window.addEventListener('keypress', this.onWindowKeyPressCapture, true);
      window.addEventListener('mousedown', this.onWindowMouseCapture, true);
      window.addEventListener('wheel', this.onWindowWheelCapture, true);
    }
  }

  open(): void {
    if (this.disposed || this.openState) return;
    this.openState = true;

    if (typeof document !== 'undefined' && document.pointerLockElement) {
      try {
        document.exitPointerLock?.();
      } catch {
        // Ignore pointer lock exit restrictions
      }
    }

    if (this.rootEl) {
      this.syncAppearanceFromCvars();
      if (this.logsDirty) {
        this.rebuildLogDom();
      }
      this.rootEl.classList.add('dp3-con-open');
      this.rootEl.setAttribute('aria-hidden', 'false');
    }

    if (this.inputEl) {
      this.inputEl.focus();
    }

    this.onOpenChange?.(true);
  }

  close(): void {
    if (this.disposed || !this.openState) return;
    this.openState = false;
    this.hideSuggestions();

    if (this.rootEl) {
      this.rootEl.classList.remove('dp3-con-open');
      this.rootEl.setAttribute('aria-hidden', 'true');
    }
    if (this.inputEl) {
      this.inputEl.blur();
    }

    this.onOpenChange?.(false);
  }

  toggle(): boolean {
    if (this.openState) {
      this.close();
    } else {
      this.open();
    }
    return this.openState;
  }

  /**
   * Handles a KeyboardEvent explicitly (useful for host routing or unit testing).
   * Returns `true` when the console consumed the event; strictly returns `false` with
   * zero side-effects when closed and key is not Backquote/`~`.
   */
  handleKeyDown(e: KeyboardEvent): boolean {
    if (this.disposed) return false;

    if (!this.openState) {
      if (isBackquoteKey(e) && !e.ctrlKey && !e.altKey && !e.metaKey && !isEditableElement(e.target)) {
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) this.open();
        return true;
      }
      return false;
    }

    // Console is OPEN: block game input cleanly!
    if (isBackquoteKey(e) || e.code === 'Escape' || e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) this.close();
      return true;
    }

    // Allow input element to handle typing, Enter, Tab, Arrows, etc. while stopping propagation to game
    if (this.inputEl && e.target !== this.inputEl) {
      e.stopPropagation();
      this.inputEl.focus();
      return true;
    }
    e.stopPropagation();
    return true;
  }

  private handleWindowKeyDown(e: KeyboardEvent): void {
    if (!this.openState) {
      if (isBackquoteKey(e) && !e.ctrlKey && !e.altKey && !e.metaKey && !isEditableElement(e.target)) {
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) this.open();
      }
      return;
    }

    if (isBackquoteKey(e) || e.code === 'Escape' || e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) this.close();
      return;
    }

    // Let the console's own input listener handle editing keys, but block bubbling to game handlers
    if (e.target === this.inputEl) {
      this.handleInputKeyDown(e);
      e.stopPropagation();
      return;
    }

    e.stopPropagation();
  }

  private handleInputKeyDown(e: KeyboardEvent): void {
    if (!this.openState || !this.inputEl) return;

    if (isBackquoteKey(e) || e.code === 'Escape' || e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) this.close();
      return;
    }

    if (e.key === 'Enter') {
      e.preventDefault();
      const cmd = this.inputEl.value;
      this.inputEl.value = '';
      this.hideSuggestions();
      this.engine.resetHistoryCursor();
      if (cmd.trim().length > 0) {
        this.engine.execute(cmd);
      }
      return;
    }

    if (e.key === 'Tab') {
      e.preventDefault();
      const res = this.engine.autocomplete(this.inputEl.value);
      this.inputEl.value = res.completed;
      if (res.matches.length > 1) {
        this.showSuggestions(res.matches);
      } else {
        this.hideSuggestions();
      }
      return;
    }

    if (e.key === 'ArrowUp') {
      e.preventDefault();
      this.inputEl.value = this.engine.historyUp(this.inputEl.value);
      this.hideSuggestions();
      return;
    }

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      this.inputEl.value = this.engine.historyDown();
      this.hideSuggestions();
      return;
    }

    if (e.key === 'PageUp' && this.logEl) {
      e.preventDefault();
      this.logEl.scrollTop = Math.max(0, this.logEl.scrollTop - this.logEl.clientHeight * 0.7);
      return;
    }

    if (e.key === 'PageDown' && this.logEl) {
      e.preventDefault();
      this.logEl.scrollTop += this.logEl.clientHeight * 0.7;
    }
  }

  private blockWhenOpen(e: KeyboardEvent): void {
    if (!this.openState) return;
    e.stopPropagation();
  }

  private blockPointerOutsideConsole(e: Event): void {
    if (!this.openState) return;
    if (this.rootEl && e.target instanceof Node && this.rootEl.contains(e.target)) {
      e.stopPropagation();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
  }

  private syncAppearanceFromCvars(): void {
    if (!this.rootEl) return;
    const h = this.engine.cvars.getNumber('con_height');
    const a = this.engine.cvars.getNumber('con_alpha');
    const clampedH = Number.isFinite(h) ? Math.max(0.25, Math.min(0.75, h)) : 0.42;
    const clampedA = Number.isFinite(a) ? Math.max(0.4, Math.min(1.0, a)) : 0.9;
    this.rootEl.style.height = `${Math.round(clampedH * 100)}vh`;
    this.rootEl.style.setProperty('--dp3-con-alpha', clampedA.toFixed(2));
  }

  private rebuildLogDom(): void {
    if (!this.logEl) return;
    this.logEl.textContent = '';
    const lines = this.engine.getLines();
    const frag = document.createDocumentFragment();
    for (let i = 0; i < lines.length; i++) {
      frag.appendChild(this.createLineNode(lines[i]));
    }
    this.logEl.appendChild(frag);
    this.logEl.scrollTop = this.logEl.scrollHeight;
    this.logsDirty = false;
  }

  private createLineNode(line: ConsoleLogLine): HTMLElement {
    const div = document.createElement('div');
    div.className = `dp3-con-line lvl-${line.level}`;
    div.textContent = line.text;
    return div;
  }

  private appendLineNode(line: ConsoleLogLine): void {
    if (!this.logEl) return;
    this.logEl.appendChild(this.createLineNode(line));
  }

  private trimLogDom(): void {
    if (!this.logEl) return;
    const maxLines = this.engine.getMaxLines();
    while (this.logEl.childElementCount > maxLines) {
      if (this.logEl.firstElementChild) {
        this.logEl.removeChild(this.logEl.firstElementChild);
      } else {
        break;
      }
    }
  }

  private showSuggestions(matches: readonly string[]): void {
    if (!this.suggestEl) return;
    this.suggestEl.textContent = '';
    const maxChips = 12;
    const shown = Math.min(maxChips, matches.length);
    for (let i = 0; i < shown; i++) {
      const chip = document.createElement('span');
      chip.className = 'dp3-con-chip';
      chip.textContent = matches[i];
      this.suggestEl.appendChild(chip);
    }
    if (matches.length > maxChips) {
      const more = document.createElement('span');
      more.className = 'dp3-con-chip more';
      more.textContent = `+${matches.length - maxChips} more`;
      this.suggestEl.appendChild(more);
    }
    this.suggestEl.classList.add('visible');
  }

  private hideSuggestions(): void {
    if (!this.suggestEl) return;
    this.suggestEl.classList.remove('visible');
    this.suggestEl.textContent = '';
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.openState = false;

    this.unsubLog?.();
    this.unsubHeight?.();
    this.unsubAlpha?.();
    this.unsubLog = null;
    this.unsubHeight = null;
    this.unsubAlpha = null;

    if (typeof window !== 'undefined' && this.bindGlobalEvents) {
      window.removeEventListener('keydown', this.onWindowKeyDownCapture, true);
      window.removeEventListener('keyup', this.onWindowKeyUpCapture, true);
      window.removeEventListener('keypress', this.onWindowKeyPressCapture, true);
      window.removeEventListener('mousedown', this.onWindowMouseCapture, true);
      window.removeEventListener('wheel', this.onWindowWheelCapture, true);
    }

    if (this.rootEl && this.rootEl.parentNode) {
      this.rootEl.parentNode.removeChild(this.rootEl);
    }
    this.rootEl = null;
    this.logEl = null;
    this.suggestEl = null;
    this.inputEl = null;
    this.mounted = false;
  }
}
