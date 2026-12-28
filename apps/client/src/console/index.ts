import {
  ConsoleEngine,
  type ConsoleLogLevel,
  type Dp2ConsoleBridge,
} from './consoleEngine.js';
import { ConsoleUi } from './consoleUi.js';
import { CrosshairCanvasRenderer } from './crosshairCanvas.js';
import {
  CvarRegistry,
  createDefaultCvarRegistry,
  type CvarValue,
  type StorageLike,
} from './cvarRegistry.js';
import {
  KeybindStore,
  createDefaultKeybindStore,
} from './keybindStore.js';

export * from './cvarRegistry.js';
export {
  DEFAULT_KEYBINDS,
  KEYBIND_STORAGE_KEY,
  KNOWN_Q2_KEYS,
  KeybindStore,
  SAFE_DEFAULT_KEYS,
  createDefaultKeybindStore,
  keyboardCodeToQ2Key,
  mouseButtonToQ2Key,
  normalizeQ2Key,
  type KeybindChangeEvent,
  type KeybindChangeListener,
  type KeybindEntry,
  type KeybindStoreOptions,
} from './keybindStore.js';
export * from './crosshairCanvas.js';
export * from './consoleEngine.js';
export * from './consoleUi.js';

export interface AttachDp2ConsoleOptions {
  /** Optional custom storage backend for cvar/keybind persistence (defaults to localStorage if available). */
  storage?: StorageLike;
  /** Optional pre-built CvarRegistry instance. */
  cvars?: CvarRegistry;
  /** Optional pre-built KeybindStore instance. */
  keybinds?: KeybindStore;
  /** Optional DOM parent to mount the drop-down console overlay into (pass `null` for headless mode). */
  parent?: HTMLElement | null;
  /** Optional DOM parent to mount the Canvas2D crosshair overlay into (omitted = unmounted until host mounts). */
  crosshairParent?: HTMLElement | null;
  /** Whether to bind global window capture listeners for `~` toggle (default true when mounted). */
  bindGlobalEvents?: boolean;
  /** Maximum console scrollback lines (default 512). */
  maxLines?: number;
  /** Maximum command history entries (default 128). */
  maxHistory?: number;
  /** Print Q2/DP2 welcome greeting line on creation (default true). */
  greeting?: boolean;
}

export interface Dp2ConsoleHandle {
  readonly cvars: CvarRegistry;
  readonly keybinds: KeybindStore;
  readonly crosshair: CrosshairCanvasRenderer;
  readonly engine: ConsoleEngine;
  readonly ui: ConsoleUi;
  isOpen(): boolean;
  open(): void;
  close(): void;
  toggle(): boolean;
  execute(commandLine: string): number;
  log(text: string, level?: ConsoleLogLevel): void;
  handleKeyDown(e: KeyboardEvent): boolean;
  dispose(): void;
}

/**
 * Single drop-in entrypoint assembling the full Quake 2 / DP2 console stack:
 * CvarRegistry + KeybindStore + CrosshairCanvasRenderer + ConsoleEngine + ConsoleUi.
 *
 * Strictly zero side-effects & zero per-frame work while closed.
 */
export function attachDp2Console(
  bridge: Dp2ConsoleBridge = {},
  options: AttachDp2ConsoleOptions = {},
): Dp2ConsoleHandle {
  const cvars = options.cvars ?? createDefaultCvarRegistry(options.storage);
  const keybinds = options.keybinds ?? createDefaultKeybindStore(options.storage);
  const crosshair = new CrosshairCanvasRenderer();
  const detachCrosshairCvars = crosshair.attachToRegistry(cvars);

  if (options.crosshairParent) {
    crosshair.mount(options.crosshairParent);
  }

  let uiRef: ConsoleUi | null = null;
  const engine = new ConsoleEngine({
    cvars,
    keybinds,
    bridge,
    maxLines: options.maxLines,
    maxHistory: options.maxHistory,
    greeting: options.greeting,
    onToggleConsole: () => {
      uiRef?.toggle();
    },
  });

  const ui = new ConsoleUi(engine, {
    parent: options.parent,
    bindGlobalEvents: options.bindGlobalEvents,
    onOpenChange: (open) => {
      bridge.onOpenChange?.(open);
    },
  });
  uiRef = ui;

  const unsubBridgeCvars = bridge.onCvarChange
    ? cvars.onChange('*', (name: string, value: CvarValue) => {
        bridge.onCvarChange?.(name, value);
      })
    : null;

  let disposed = false;

  return {
    cvars,
    keybinds,
    crosshair,
    engine,
    ui,

    isOpen(): boolean {
      return ui.isOpen();
    },

    open(): void {
      ui.open();
    },

    close(): void {
      ui.close();
    },

    toggle(): boolean {
      return ui.toggle();
    },

    execute(commandLine: string): number {
      return engine.execute(commandLine);
    },

    log(text: string, level: ConsoleLogLevel = 'info'): void {
      engine.log(text, level);
    },

    handleKeyDown(e: KeyboardEvent): boolean {
      return ui.handleKeyDown(e);
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      unsubBridgeCvars?.();
      if (typeof detachCrosshairCvars === 'function') {
        detachCrosshairCvars();
      }
      ui.dispose();
      crosshair.dispose();
    },
  };
}
