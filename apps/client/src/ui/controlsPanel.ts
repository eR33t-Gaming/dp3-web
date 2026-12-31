/**
 * DP3: Repainted — Visual Settings -> Controls Click-to-Rebind Menu & Live Crosshair Editor.
 *
 * - 100% XSS-safe DOM (strictly `textContent`-only; zero raw HTML string sinks).
 * - Headless / Node-testable (never throws when `document` or `window` is absent).
 * - Persists instantly to `localStorage` via `KeybindStore` & `CvarRegistry` (zero login required).
 * - Live bidirectional sync with the `~` drop-down Quake 2 / DP2 console (`bind`, `unbind`, `cl_crosshair_*`).
 */

import {
  CROSSHAIR_CVAR_NAMES,
  CROSSHAIR_STYLE_NAMES,
  CrosshairCanvasRenderer,
  type CrosshairStyleId,
} from '../console/crosshairCanvas.js';
import {
  DEFAULT_Q2_M_PITCH,
  VIEWMODEL_HAND_LABELS,
  type CvarRegistry,
  type ViewmodelHandMode,
} from '../console/cvarRegistry.js';
import {
  KeybindStore,
  formatKeyLabel,
  keyboardCodeToQ2Key,
  mouseButtonToQ2Key,
  normalizeQ2Key,
  type BindActionSlotResult,
} from '../console/keybindStore.js';

export type ControlsSubTab = 'keybinds' | 'crosshair';
export type ControlGroupId = 'movement' | 'combat' | 'gear' | 'hud';
export type CrosshairBackdropMode = 'dark' | 'split' | 'light';
export type ControlsNoticeTone = 'info' | 'ok' | 'warn';

export interface ControlGroupDef {
  readonly id: ControlGroupId;
  readonly title: string;
}

export interface ControlActionDef {
  readonly id: string;
  readonly label: string;
  readonly command: string;
  readonly group: ControlGroupId;
  readonly hint?: string;
}

export interface CrosshairColorSwatch {
  readonly hex: string;
  readonly label: string;
}

export interface ActiveCaptureTarget {
  readonly command: string;
  readonly slotIndex: 0 | 1;
  readonly actionLabel: string;
}

export interface ControlsNoticeState {
  readonly message: string;
  readonly tone: ControlsNoticeTone;
}

export interface ControlsPanelOptions {
  keybinds: KeybindStore;
  cvars: CvarRegistry;
  initialSubTab?: ControlsSubTab;
  initialBackdrop?: CrosshairBackdropMode;
  copyToClipboard?: (text: string) => Promise<boolean> | boolean;
  onCaptureStateChange?: (capturing: boolean) => void;
  onNotice?: (message: string, tone: ControlsNoticeTone) => void;
}

export const CONTROLS_PANEL_STYLE_ID = 'dp3-controls-panel-styles';

export const CONTROL_GROUPS: readonly ControlGroupDef[] = Object.freeze([
  Object.freeze({ id: 'movement', title: 'Movement' }),
  Object.freeze({ id: 'combat', title: 'Combat & Grenades' }),
  Object.freeze({ id: 'gear', title: 'Gear & Markers' }),
  Object.freeze({ id: 'hud', title: 'HUD, Chat & Practice' }),
]);

export const CONTROL_ACTIONS: readonly ControlActionDef[] = Object.freeze([
  // Movement
  Object.freeze({ id: 'forward', label: 'Move Forward', command: '+forward', group: 'movement' }),
  Object.freeze({ id: 'back', label: 'Move Backward', command: '+back', group: 'movement' }),
  Object.freeze({ id: 'moveleft', label: 'Strafe Left', command: '+moveleft', group: 'movement' }),
  Object.freeze({ id: 'moveright', label: 'Strafe Right', command: '+moveright', group: 'movement' }),
  Object.freeze({
    id: 'jump',
    label: 'Jump / Strafe-Jump',
    command: '+moveup',
    group: 'movement',
    hint: 'Supports Space, RMB & Scroll',
  }),
  Object.freeze({ id: 'crouch', label: 'Crouch / Slide', command: '+movedown', group: 'movement' }),

  // Combat & Grenades
  Object.freeze({ id: 'attack', label: 'Fire Marker', command: '+attack', group: 'combat' }),
  Object.freeze({
    id: 'grenade',
    label: 'Paint Grenade (Hold/Cook)',
    command: '+grenade',
    group: 'combat',
  }),
  Object.freeze({ id: 'smoke', label: 'Smoke Grenade', command: 'smoke', group: 'combat' }),
  Object.freeze({ id: 'wipevisor', label: 'Wipe Visor', command: 'wipevisor', group: 'combat' }),
  Object.freeze({ id: 'inspect', label: 'Inspect Marker', command: 'inspect', group: 'combat' }),

  // Gear & Markers
  Object.freeze({ id: 'slot1', label: 'Marker 1 (Autococker)', command: 'slot1', group: 'gear' }),
  Object.freeze({ id: 'slot2', label: 'Marker 2 (Automag)', command: 'slot2', group: 'gear' }),
  Object.freeze({ id: 'slot3', label: 'Marker 3 (Carbine)', command: 'slot3', group: 'gear' }),
  Object.freeze({ id: 'slot4', label: 'Marker 4 (PGP)', command: 'slot4', group: 'gear' }),
  Object.freeze({ id: 'slot5', label: 'Marker 5 (Spyder)', command: 'slot5', group: 'gear' }),
  Object.freeze({ id: 'slot6', label: 'Marker 6 (VM-68)', command: 'slot6', group: 'gear' }),
  Object.freeze({ id: 'slot7', label: 'Marker 7 (Stingray)', command: 'slot7', group: 'gear' }),
  Object.freeze({ id: 'slot8', label: 'Marker 8 (Trracer)', command: 'slot8', group: 'gear' }),
  Object.freeze({ id: 'dropflag', label: 'Drop Flag', command: 'dropflag', group: 'gear' }),
  Object.freeze({ id: 'dropgun', label: 'Drop Marker', command: 'dropgun', group: 'gear' }),
  Object.freeze({ id: 'emptyco2', label: 'Swap CO₂ Tank', command: 'emptyco2', group: 'gear' }),

  // HUD, Chat & Practice
  Object.freeze({ id: 'scores', label: 'Scoreboard (Hold)', command: '+scores', group: 'hud' }),
  Object.freeze({ id: 'chat_all', label: 'All Chat', command: 'messagemode', group: 'hud' }),
  Object.freeze({ id: 'chat_team', label: 'Team Chat', command: 'messagemode2', group: 'hud' }),
  Object.freeze({ id: 'voice', label: 'Team Voice (Hold)', command: '+voicerecord', group: 'hud' }),
  Object.freeze({
    id: 'practice_save',
    label: 'Save Checkpoint',
    command: 'practice_save',
    group: 'hud',
  }),
  Object.freeze({
    id: 'practice_load',
    label: 'Load Checkpoint',
    command: 'practice_load',
    group: 'hud',
  }),
  Object.freeze({
    id: 'console',
    label: 'Toggle Console',
    command: 'toggleconsole',
    group: 'hud',
    hint: '~ protected',
  }),
]);

export const CROSSHAIR_COLOR_PRESETS: readonly CrosshairColorSwatch[] = Object.freeze([
  Object.freeze({ hex: '#39ff88', label: 'Neon Green' }),
  Object.freeze({ hex: '#00e5ff', label: 'Electric Cyan' }),
  Object.freeze({ hex: '#ff3b4d', label: 'Crimson Red' }),
  Object.freeze({ hex: '#ffd24c', label: 'Signal Yellow' }),
  Object.freeze({ hex: '#ff4fd8', label: 'Hot Magenta' }),
  Object.freeze({ hex: '#ffffff', label: 'Pure White' }),
]);

const ACTION_BY_COMMAND_LOWER = new Map<string, ControlActionDef>(
  CONTROL_ACTIONS.map((a) => [a.command.toLowerCase(), a]),
);

/** Resolves a human-friendly action name for any bound command (used in conflict toasts). */
export function findControlActionLabel(command: string): string {
  const norm = typeof command === 'string' ? command.trim().toLowerCase() : '';
  const found = ACTION_BY_COMMAND_LOWER.get(norm);
  return found ? found.label : command;
}

/** Builds a copyable Quake 2 / DP2 `autoexec.cfg` combining persisted CVars + keybinds. */
export function buildAutoexecConfig(keybinds: KeybindStore, cvars: CvarRegistry): string {
  const cvarLines = cvars.exportAutoexec().trim();
  const bindLines = keybinds.exportConfig().trim();
  const sections: string[] = ['// DP3: Repainted — Quake 2 / DP2 autoexec.cfg'];
  if (cvarLines) {
    sections.push('', '// CVars', cvarLines);
  }
  if (bindLines) {
    sections.push('', '// Keybindings', bindLines);
  }
  return sections.join('\n');
}

const CONTROLS_FALLBACK_CSS = `
.dp3-controls-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  overflow-x: clip;
  overflow-y: visible;
  font-family: Inter, system-ui, -apple-system, sans-serif;
  color: #e6edf5;
}
.dp3-ctrl-subtabs {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
  padding: 3px;
  border-radius: 9px;
  background: rgba(255, 255, 255, 0.04);
  border: 1px solid rgba(255, 255, 255, 0.1);
}
.dp3-ctrl-subtab {
  cursor: pointer;
  border: 1px solid transparent;
  border-radius: 7px;
  background: transparent;
  color: #94a3b8;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 11px;
  font-weight: 800;
  letter-spacing: 0.03em;
  padding: 7px 10px;
  transition: background 120ms ease, color 120ms ease, border-color 120ms ease;
}
.dp3-ctrl-subtab:hover {
  color: #f8fafc;
  background: rgba(255, 255, 255, 0.06);
}
.dp3-ctrl-subtab.active {
  color: #d6ffe0;
  background: rgba(57, 211, 83, 0.16);
  border-color: rgba(57, 211, 83, 0.55);
}
.dp3-ctrl-section.hidden {
  display: none;
}
.dp3-ctrl-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.dp3-ctrl-toolbar-toggles {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.dp3-ctrl-toolbar-actions {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 6px;
}
.dp3-ctrl-mouse-toggle {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 5px 10px;
  border-radius: 7px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: rgba(255, 255, 255, 0.05);
  color: #e2e8f0;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 10.5px;
  font-weight: 700;
  cursor: pointer;
}
.dp3-ctrl-mouse-toggle:hover {
  border-color: rgba(57, 211, 83, 0.55);
  background: rgba(57, 211, 83, 0.1);
}
.dp3-ctrl-mouse-toggle input[type='checkbox'] {
  margin: 0;
  accent-color: #39d353;
  cursor: pointer;
}
.dp3-ctrl-hand-wrap {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 8px;
  border-radius: 7px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: rgba(255, 255, 255, 0.05);
  color: #e2e8f0;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 10.5px;
  font-weight: 700;
}
.dp3-ctrl-hand-select {
  border-radius: 5px;
  border: 1px solid rgba(255, 255, 255, 0.18);
  background: #121923;
  color: #f8fafc;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 10.5px;
  font-weight: 700;
  padding: 2px 6px;
  cursor: pointer;
}
.dp3-ctrl-btn {
  cursor: pointer;
  border-radius: 7px;
  border: 1px solid rgba(255, 255, 255, 0.16);
  background: rgba(255, 255, 255, 0.06);
  color: #e2e8f0;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 10.5px;
  font-weight: 700;
  padding: 6px 10px;
  transition: border-color 120ms ease, background 120ms ease, color 120ms ease;
}
.dp3-ctrl-btn:hover {
  border-color: rgba(57, 211, 83, 0.6);
  background: rgba(57, 211, 83, 0.12);
  color: #ffffff;
}
.dp3-ctrl-btn.danger:hover {
  border-color: rgba(251, 191, 36, 0.72);
  background: rgba(251, 191, 36, 0.14);
  color: #fef3c7;
}
.dp3-ctrl-notice {
  min-height: 20px;
  padding: 6px 10px;
  border-radius: 7px;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 11px;
  line-height: 1.35;
  background: rgba(255, 255, 255, 0.04);
  border: 1px solid rgba(255, 255, 255, 0.1);
  color: #cbd5e1;
}
.dp3-ctrl-notice[data-tone='ok'] {
  background: rgba(57, 211, 83, 0.12);
  border-color: rgba(57, 211, 83, 0.45);
  color: #b4ffc6;
}
.dp3-ctrl-notice[data-tone='warn'] {
  background: rgba(251, 191, 36, 0.12);
  border-color: rgba(251, 191, 36, 0.5);
  color: #fde68a;
}
/* Unified single vertical scroll container (zero nested per-category scrollbars at 720p!) */
.dp3-ctrl-groups {
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-height: min(52vh, 440px);
  overflow-y: auto;
  overflow-x: hidden;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
  padding-right: 4px;
}
.dp3-ctrl-group {
  flex: 0 0 auto;
  border-radius: 9px;
  background: rgba(255, 255, 255, 0.03);
  border: 1px solid rgba(255, 255, 255, 0.09);
  padding: 8px 10px;
  min-width: 0;
  overflow: visible;
}
.dp3-ctrl-group-head {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(76px, 94px) minmax(76px, 94px);
  gap: 8px;
  align-items: center;
  padding-bottom: 5px;
  margin-bottom: 5px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 10px;
  font-weight: 800;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: #8b98a8;
}
.dp3-ctrl-group-head .dp3-col-slot {
  text-align: center;
}
.dp3-ctrl-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(76px, 94px) minmax(76px, 94px);
  gap: 8px;
  align-items: center;
  padding: 4px 0;
}
.dp3-ctrl-row + .dp3-ctrl-row {
  border-top: 1px solid rgba(255, 255, 255, 0.045);
}
.dp3-ctrl-action-label {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}
.dp3-ctrl-action-name {
  font-size: 12px;
  font-weight: 600;
  color: #eef4fa;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dp3-ctrl-action-hint {
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 9.5px;
  color: rgba(148, 163, 184, 0.78);
}
.dp3-keycap {
  cursor: pointer;
  width: 100%;
  min-height: 28px;
  padding: 4px 6px;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.18);
  background: rgba(12, 18, 28, 0.92);
  box-shadow: inset 0 -2px 0 rgba(0, 0, 0, 0.45);
  color: #f1f5f9;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 11px;
  font-weight: 700;
  text-align: center;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  transition: border-color 110ms ease, background 110ms ease, color 110ms ease;
}
.dp3-keycap:hover {
  border-color: rgba(57, 211, 83, 0.72);
  background: rgba(57, 211, 83, 0.12);
}
.dp3-keycap.is-unbound {
  color: rgba(148, 163, 184, 0.55);
  border-style: dashed;
  border-color: rgba(255, 255, 255, 0.12);
  background: rgba(255, 255, 255, 0.02);
  box-shadow: none;
}
.dp3-keycap.is-capturing {
  border-color: #39d353;
  background: rgba(57, 211, 83, 0.22);
  color: #ffffff;
  box-shadow: 0 0 0 2px rgba(57, 211, 83, 0.28);
}

/* Live Crosshair Editor */
.dp3-ch-editor {
  display: grid;
  grid-template-columns: 164px minmax(0, 1fr);
  gap: 14px;
  align-items: start;
}
.dp3-ch-preview-col {
  display: flex;
  flex-direction: column;
  gap: 8px;
  align-items: center;
}
.dp3-ch-preview-stage {
  position: relative;
  width: 156px;
  height: 156px;
  border-radius: 10px;
  border: 1px solid rgba(255, 255, 255, 0.16);
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  background: radial-gradient(circle at 50% 45%, #1c2635 0%, #0b1018 100%);
}
.dp3-ch-preview-stage.backdrop-light {
  background: radial-gradient(circle at 50% 45%, #f1f7ff 0%, #c6d8ec 100%);
}
.dp3-ch-preview-stage.backdrop-split {
  background: linear-gradient(135deg, #0d131d 0%, #0d131d 50%, #e4eef9 50%, #c7d9ec 100%);
}
.dp3-ch-preview-canvas {
  width: 140px;
  height: 140px;
  pointer-events: none;
}
.dp3-ch-backdrop-group {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 4px;
  width: 100%;
}
.dp3-ch-backdrop-btn {
  cursor: pointer;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: rgba(255, 255, 255, 0.04);
  color: #94a3b8;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 9.5px;
  font-weight: 700;
  padding: 4px 2px;
}
.dp3-ch-backdrop-btn.active {
  border-color: rgba(57, 211, 83, 0.68);
  background: rgba(57, 211, 83, 0.16);
  color: #d6ffe0;
}
.dp3-ch-controls-col {
  display: flex;
  flex-direction: column;
  gap: 9px;
  min-width: 0;
}
.dp3-ch-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.dp3-ch-field-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.06em;
  color: #94a3b8;
}
.dp3-ch-val {
  color: #39d353;
  font-variant-numeric: tabular-nums;
}
.dp3-ch-select {
  width: 100%;
  padding: 7px 9px;
  border-radius: 7px;
  border: 1px solid rgba(255, 255, 255, 0.18);
  background: #121923;
  color: #ffffff;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 11.5px;
}
.dp3-ch-swatches {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.dp3-ch-swatch {
  cursor: pointer;
  width: 22px;
  height: 22px;
  border-radius: 6px;
  border: 2px solid rgba(255, 255, 255, 0.2);
  padding: 0;
  transition: transform 90ms ease, border-color 110ms ease;
}
.dp3-ch-swatch:hover {
  transform: scale(1.08);
}
.dp3-ch-swatch.active {
  border-color: #ffffff;
  box-shadow: 0 0 0 2px rgba(57, 211, 83, 0.6);
}
.dp3-ch-color-input {
  width: 28px;
  height: 22px;
  padding: 0;
  border: 1px solid rgba(255, 255, 255, 0.2);
  border-radius: 5px;
  background: transparent;
  cursor: pointer;
}
.dp3-ch-sliders-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}
.dp3-ch-range {
  width: 100%;
  margin: 0;
  accent-color: #39d353;
  cursor: pointer;
}
.dp3-ch-toggles-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.dp3-ch-toggle-group {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 12px;
}
.dp3-ch-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 10.5px;
  color: #cbd5e1;
}
.dp3-ch-toggle input {
  width: 14px;
  height: 14px;
  margin: 0;
  accent-color: #39d353;
  cursor: pointer;
}
@media (max-height: 760px) {
  .dp3-controls-panel {
    gap: 8px;
  }
  .dp3-ctrl-groups {
    max-height: min(46vh, 336px);
    gap: 8px;
  }
  .dp3-ctrl-group {
    padding: 7px 9px;
  }
}
@media (max-width: 640px) {
  .dp3-ch-editor {
    grid-template-columns: 1fr;
  }
  .dp3-ch-sliders-grid {
    grid-template-columns: 1fr;
  }
  .dp3-ctrl-group-head,
  .dp3-ctrl-row {
    grid-template-columns: minmax(0, 1fr) 72px 72px;
    gap: 6px;
  }
}
`;

function injectControlsFallbackStyles(): void {
  if (typeof document === 'undefined' || !document.head) return;
  if (document.getElementById(CONTROLS_PANEL_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = CONTROLS_PANEL_STYLE_ID;
  style.textContent = CONTROLS_FALLBACK_CSS;
  if (document.head.firstChild) {
    document.head.insertBefore(style, document.head.firstChild);
  } else {
    document.head.appendChild(style);
  }
}

interface KeycapSlotRef {
  command: string;
  slotIndex: 0 | 1;
  button: HTMLButtonElement;
  lastText: string;
  lastUnbound: boolean;
  lastCapturing: boolean;
}

/**
 * Interactive Visual Controls (Click-to-Rebind Primary/Secondary) & Live Crosshair Editor.
 */
export class ControlsPanelController {
  private readonly keybinds: KeybindStore;
  private readonly cvars: CvarRegistry;
  private readonly copyImpl?: (text: string) => Promise<boolean> | boolean;
  private readonly onCaptureStateChange?: (capturing: boolean) => void;
  private readonly onNoticeCb?: (message: string, tone: ControlsNoticeTone) => void;

  private rootEl: HTMLElement | null = null;
  private subTabBtns: HTMLButtonElement[] = [];
  private keybindsSectionEl: HTMLElement | null = null;
  private crosshairSectionEl: HTMLElement | null = null;
  private noticeEl: HTMLElement | null = null;
  private invertMouseInputEl: HTMLInputElement | null = null;
  private toggleCrouchInputEl: HTMLInputElement | null = null;
  private handSelectEl: HTMLSelectElement | null = null;
  private keycapRefs: KeycapSlotRef[] = [];

  // Crosshair editor DOM refs
  private previewStageEl: HTMLElement | null = null;
  private previewCanvasEl: HTMLCanvasElement | null = null;
  private previewRenderer: CrosshairCanvasRenderer | null = null;
  private backdropBtns: HTMLButtonElement[] = [];
  private chStyleSelectEl: HTMLSelectElement | null = null;
  private chSwatchBtns: HTMLButtonElement[] = [];
  private chColorInputEl: HTMLInputElement | null = null;
  private chColorHexEl: HTMLElement | null = null;
  private chSizeInputEl: HTMLInputElement | null = null;
  private chSizeValEl: HTMLElement | null = null;
  private chGapInputEl: HTMLInputElement | null = null;
  private chGapValEl: HTMLElement | null = null;
  private chThicknessInputEl: HTMLInputElement | null = null;
  private chThicknessValEl: HTMLElement | null = null;
  private chDotInputEl: HTMLInputElement | null = null;
  private chOutlineInputEl: HTMLInputElement | null = null;

  private activeSubTab: ControlsSubTab;
  private backdropMode: CrosshairBackdropMode;
  private activeCapture: ActiveCaptureTarget | null = null;
  private lastNotice: ControlsNoticeState = {
    message: 'Click any keycap to rebind — saves automatically in your browser.',
    tone: 'info',
  };

  private readonly cleanups: (() => void)[] = [];
  private captureCleanups: (() => void)[] = [];
  private unsubKeybinds: (() => void) | null = null;
  private unsubCrosshairCvars: (() => void) | null = null;
  private unsubMouseCvars: (() => void) | null = null;
  private unsubToggleCrouchCvar: (() => void) | null = null;
  private unsubHandCvar: (() => void) | null = null;

  constructor(options: ControlsPanelOptions) {
    this.keybinds = options.keybinds;
    this.cvars = options.cvars;
    this.activeSubTab = options.initialSubTab ?? 'keybinds';
    this.backdropMode = options.initialBackdrop ?? 'split';
    this.copyImpl = options.copyToClipboard;
    this.onCaptureStateChange = options.onCaptureStateChange;
    this.onNoticeCb = options.onNotice;
  }

  mount(container?: HTMLElement | null): boolean {
    this.dispose();
    if (typeof document === 'undefined' || !container) return false;

    injectControlsFallbackStyles();

    const root = document.createElement('div');
    root.id = 'dp3-controls-panel';
    root.className = 'dp3-controls-panel';

    // 1. Sub-tab switcher: Keybinds | Crosshair
    const tabBar = document.createElement('div');
    tabBar.className = 'dp3-ctrl-subtabs';
    tabBar.setAttribute('role', 'tablist');
    tabBar.setAttribute('aria-label', 'Controls Sections');

    const tabs: readonly { id: ControlsSubTab; label: string }[] = [
      { id: 'keybinds', label: 'Keybinds' },
      { id: 'crosshair', label: 'Crosshair' },
    ];
    this.subTabBtns = [];
    for (let i = 0; i < tabs.length; i++) {
      const t = tabs[i];
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'dp3-ctrl-subtab';
      btn.dataset.controlsSubtab = t.id;
      btn.setAttribute('data-controls-subtab', t.id);
      btn.setAttribute('role', 'tab');
      btn.textContent = t.label;
      const onClick = () => this.setSubTab(t.id);
      const onKeyDown = (ev: KeyboardEvent) => {
        if (
          ev.key !== 'ArrowRight' &&
          ev.key !== 'ArrowLeft' &&
          ev.key !== 'Home' &&
          ev.key !== 'End'
        ) {
          return;
        }
        ev.preventDefault();
        let nextIdx = i;
        if (ev.key === 'Home') nextIdx = 0;
        else if (ev.key === 'End') nextIdx = tabs.length - 1;
        else nextIdx = (i + (ev.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
        const nextTab = tabs[nextIdx].id;
        this.setSubTab(nextTab);
        this.subTabBtns[nextIdx]?.focus();
      };
      btn.addEventListener('click', onClick);
      btn.addEventListener('keydown', onKeyDown);
      this.cleanups.push(() => {
        btn.removeEventListener('click', onClick);
        btn.removeEventListener('keydown', onKeyDown);
      });
      tabBar.appendChild(btn);
      this.subTabBtns.push(btn);
    }
    root.appendChild(tabBar);

    // 2. Keybinds Section
    const keybindsSection = document.createElement('div');
    keybindsSection.id = 'dp3-controls-keybinds';
    keybindsSection.className = 'dp3-ctrl-section';

    const toolbar = document.createElement('div');
    toolbar.className = 'dp3-ctrl-toolbar';

    const toolbarToggles = document.createElement('div');
    toolbarToggles.className = 'dp3-ctrl-toolbar-toggles';

    const invertWrap = document.createElement('label');
    invertWrap.className = 'dp3-ctrl-mouse-toggle';
    invertWrap.setAttribute('for', 'dp3-ctrl-invert-mouse');
    const invertCb = document.createElement('input');
    invertCb.id = 'dp3-ctrl-invert-mouse';
    invertCb.type = 'checkbox';
    const invertLabel = document.createElement('span');
    invertLabel.textContent = 'Invert Mouse (Y-Axis)';
    const onInvertChange = () => {
      const enabled = Boolean(invertCb.checked);
      const curPitch = this.cvars.getNumber('m_pitch') ?? DEFAULT_Q2_M_PITCH;
      const absPitch = Math.abs(curPitch) >= 0.001 ? Math.abs(curPitch) : DEFAULT_Q2_M_PITCH;
      this.cvars.set('m_pitch', enabled ? -absPitch : absPitch, { archive: true, silent: true });
      this.cvars.set('m_invert', enabled, { archive: true });
      this.setNotice(
        enabled ? 'Invert Mouse (Y-Axis) enabled (m_invert 1).' : 'Invert Mouse (Y-Axis) disabled (m_invert 0).',
        'ok',
      );
    };
    invertCb.addEventListener('change', onInvertChange);
    this.cleanups.push(() => invertCb.removeEventListener('change', onInvertChange));
    invertWrap.appendChild(invertCb);
    invertWrap.appendChild(invertLabel);
    toolbarToggles.appendChild(invertWrap);
    this.invertMouseInputEl = invertCb;

    const crouchWrap = document.createElement('label');
    crouchWrap.className = 'dp3-ctrl-mouse-toggle';
    crouchWrap.setAttribute('for', 'dp3-ctrl-toggle-crouch');
    const crouchCb = document.createElement('input');
    crouchCb.id = 'dp3-ctrl-toggle-crouch';
    crouchCb.type = 'checkbox';
    const crouchLabel = document.createElement('span');
    crouchLabel.textContent = 'Toggle Crouch';
    const onToggleCrouchChange = () => {
      const enabled = Boolean(crouchCb.checked);
      this.cvars.set('cl_toggle_crouch', enabled, { archive: true });
      this.setNotice(
        enabled
          ? 'Toggle Crouch enabled (cl_toggle_crouch 1).'
          : 'Toggle Crouch disabled (cl_toggle_crouch 0).',
        'ok',
      );
    };
    crouchCb.addEventListener('change', onToggleCrouchChange);
    this.cleanups.push(() => crouchCb.removeEventListener('change', onToggleCrouchChange));
    crouchWrap.appendChild(crouchCb);
    crouchWrap.appendChild(crouchLabel);
    toolbarToggles.appendChild(crouchWrap);
    this.toggleCrouchInputEl = crouchCb;

    const handWrap = document.createElement('label');
    handWrap.className = 'dp3-ctrl-hand-wrap';
    handWrap.setAttribute('for', 'dp3-ctrl-hand');
    const handLabel = document.createElement('span');
    handLabel.textContent = 'Viewmodel Hand';
    const handSelect = document.createElement('select');
    handSelect.id = 'dp3-ctrl-hand';
    handSelect.className = 'dp3-ctrl-hand-select';
    handSelect.setAttribute('aria-label', 'Viewmodel Hand');
    for (const handMode of [0, 1, 2] as const satisfies readonly ViewmodelHandMode[]) {
      const opt = document.createElement('option');
      opt.value = String(handMode);
      opt.textContent = VIEWMODEL_HAND_LABELS[handMode];
      handSelect.appendChild(opt);
    }
    const onHandChange = () => {
      const raw = Number(handSelect.value);
      const nextHand: ViewmodelHandMode =
        Number.isFinite(raw) && Math.round(raw) === 1
          ? 1
          : Number.isFinite(raw) && Math.round(raw) >= 2
            ? 2
            : 0;
      this.cvars.set('hand', nextHand, { archive: true });
      this.setNotice(
        `Viewmodel Hand set to ${VIEWMODEL_HAND_LABELS[nextHand]} (hand ${nextHand}).`,
        'ok',
      );
    };
    handSelect.addEventListener('change', onHandChange);
    this.cleanups.push(() => handSelect.removeEventListener('change', onHandChange));
    handWrap.appendChild(handLabel);
    handWrap.appendChild(handSelect);
    toolbarToggles.appendChild(handWrap);
    this.handSelectEl = handSelect;

    toolbar.appendChild(toolbarToggles);

    const toolbarActions = document.createElement('div');
    toolbarActions.className = 'dp3-ctrl-toolbar-actions';

    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.id = 'dp3-controls-reset-binds';
    resetBtn.className = 'dp3-ctrl-btn danger';
    resetBtn.textContent = 'Reset Controls to DP2 Defaults';
    const onResetBinds = () => this.resetControlsToDefaults();
    resetBtn.addEventListener('click', onResetBinds);
    this.cleanups.push(() => resetBtn.removeEventListener('click', onResetBinds));

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.id = 'dp3-controls-copy-cfg';
    copyBtn.className = 'dp3-ctrl-btn';
    copyBtn.textContent = 'Copy Q2 Config (autoexec.cfg)';
    const onCopyCfg = () => {
      void this.copyAutoexecConfig();
    };
    copyBtn.addEventListener('click', onCopyCfg);
    this.cleanups.push(() => copyBtn.removeEventListener('click', onCopyCfg));

    toolbarActions.appendChild(resetBtn);
    toolbarActions.appendChild(copyBtn);
    toolbar.appendChild(toolbarActions);
    keybindsSection.appendChild(toolbar);

    const notice = document.createElement('div');
    notice.id = 'dp3-controls-notice';
    notice.className = 'dp3-ctrl-notice';
    notice.setAttribute('role', 'status');
    notice.setAttribute('aria-live', 'polite');
    notice.textContent = this.lastNotice.message;
    notice.dataset.tone = this.lastNotice.tone;
    keybindsSection.appendChild(notice);
    this.noticeEl = notice;

    const groupsWrap = document.createElement('div');
    groupsWrap.className = 'dp3-ctrl-groups';

    this.keycapRefs = [];
    for (let g = 0; g < CONTROL_GROUPS.length; g++) {
      const grp = CONTROL_GROUPS[g];
      const grpEl = document.createElement('div');
      grpEl.className = 'dp3-ctrl-group';
      grpEl.dataset.controlGroup = grp.id;

      const head = document.createElement('div');
      head.className = 'dp3-ctrl-group-head';
      const titleSpan = document.createElement('span');
      titleSpan.textContent = grp.title;
      const primSpan = document.createElement('span');
      primSpan.className = 'dp3-col-slot';
      primSpan.textContent = 'Primary';
      const secSpan = document.createElement('span');
      secSpan.className = 'dp3-col-slot';
      secSpan.textContent = 'Secondary';
      head.appendChild(titleSpan);
      head.appendChild(primSpan);
      head.appendChild(secSpan);
      grpEl.appendChild(head);

      for (let a = 0; a < CONTROL_ACTIONS.length; a++) {
        const act = CONTROL_ACTIONS[a];
        if (act.group !== grp.id) continue;

        const row = document.createElement('div');
        row.className = 'dp3-ctrl-row';
        row.dataset.actionId = act.id;

        const labelWrap = document.createElement('div');
        labelWrap.className = 'dp3-ctrl-action-label';
        const nameEl = document.createElement('span');
        nameEl.className = 'dp3-ctrl-action-name';
        nameEl.textContent = act.label;
        nameEl.title = act.label;
        labelWrap.appendChild(nameEl);
        if (act.hint) {
          const hintEl = document.createElement('span');
          hintEl.className = 'dp3-ctrl-action-hint';
          hintEl.textContent = act.hint;
          labelWrap.appendChild(hintEl);
        }
        row.appendChild(labelWrap);

        for (const slotIndex of [0, 1] as const) {
          const capBtn = document.createElement('button');
          capBtn.type = 'button';
          capBtn.className = 'dp3-keycap';
          capBtn.dataset.bindCmd = act.command;
          capBtn.dataset.bindSlot = String(slotIndex);
          capBtn.setAttribute('data-bind-cmd', act.command);
          capBtn.setAttribute('data-bind-slot', String(slotIndex));
          capBtn.setAttribute(
            'aria-label',
            `${act.label} ${slotIndex === 0 ? 'Primary' : 'Secondary'} keybind`,
          );

          const onSlotClick = (ev: Event) => {
            ev.preventDefault();
            ev.stopPropagation();
            if (
              this.activeCapture &&
              this.activeCapture.command === act.command &&
              this.activeCapture.slotIndex === slotIndex
            ) {
              this.cancelCapture();
              return;
            }
            this.startCapture(act.command, slotIndex);
          };
          capBtn.addEventListener('click', onSlotClick);
          this.cleanups.push(() => capBtn.removeEventListener('click', onSlotClick));

          row.appendChild(capBtn);
          this.keycapRefs.push({
            command: act.command,
            slotIndex,
            button: capBtn,
            lastText: '',
            lastUnbound: false,
            lastCapturing: false,
          });
        }

        grpEl.appendChild(row);
      }

      groupsWrap.appendChild(grpEl);
    }

    keybindsSection.appendChild(groupsWrap);
    root.appendChild(keybindsSection);
    this.keybindsSectionEl = keybindsSection;

    // 3. Visual Crosshair Editor Section
    const chSection = this.buildCrosshairSection();
    root.appendChild(chSection);
    this.crosshairSectionEl = chSection;

    container.textContent = '';
    container.appendChild(root);
    this.rootEl = root;

    // Subscribe to live ~ console mutations (bind / unbind / reset / cl_crosshair_*)
    this.unsubKeybinds = this.keybinds.onChange(() => {
      this.syncKeybindRows();
    });
    this.unsubCrosshairCvars = this.cvars.onChange('cl_crosshair_*', () => {
      this.syncCrosshairControls();
      this.previewRenderer?.renderIfDirty();
    });
    this.unsubMouseCvars = this.cvars.onChange('m_*', () => {
      this.syncMouseControls();
    });
    this.unsubToggleCrouchCvar = this.cvars.onChange('cl_toggle_crouch', () => {
      this.syncMouseControls();
    });
    this.unsubHandCvar = this.cvars.onChange('hand', () => {
      this.syncMouseControls();
    });

    this.syncSubTabDom();
    this.syncBackdropDom();
    this.syncKeybindRows();
    this.syncMouseControls();
    this.syncCrosshairControls();
    this.previewRenderer?.renderIfDirty();
    return true;
  }

  private buildCrosshairSection(): HTMLElement {
    const section = document.createElement('div');
    section.id = 'dp3-controls-crosshair';
    section.className = 'dp3-ctrl-section';

    const grid = document.createElement('div');
    grid.className = 'dp3-ch-editor';

    // Left: Live Canvas2D Preview + Backdrop Swatches
    const previewCol = document.createElement('div');
    previewCol.className = 'dp3-ch-preview-col';

    const stage = document.createElement('div');
    stage.id = 'dp3-ch-preview-stage';
    stage.className = 'dp3-ch-preview-stage';

    const canvas = document.createElement('canvas');
    canvas.id = 'dp3-ch-preview-canvas';
    canvas.className = 'dp3-ch-preview-canvas';
    canvas.width = 140;
    canvas.height = 140;
    stage.appendChild(canvas);
    previewCol.appendChild(stage);

    this.previewStageEl = stage;
    this.previewCanvasEl = canvas;

    // Mount live CrosshairCanvasRenderer directly to the preview canvas + CvarRegistry
    this.previewRenderer = new CrosshairCanvasRenderer({
      canvas,
      cssSize: 140,
      dpr: typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2) : 1,
    });
    this.previewRenderer.attachToRegistry(this.cvars);

    const bdGroup = document.createElement('div');
    bdGroup.className = 'dp3-ch-backdrop-group';
    const backdrops: readonly { id: CrosshairBackdropMode; label: string }[] = [
      { id: 'dark', label: 'Dark' },
      { id: 'split', label: 'Split' },
      { id: 'light', label: 'Sky' },
    ];
    this.backdropBtns = [];
    for (let i = 0; i < backdrops.length; i++) {
      const bd = backdrops[i];
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'dp3-ch-backdrop-btn';
      btn.dataset.chBackdrop = bd.id;
      btn.setAttribute('data-ch-backdrop', bd.id);
      btn.textContent = bd.label;
      const onBdClick = () => this.setBackdrop(bd.id);
      btn.addEventListener('click', onBdClick);
      this.cleanups.push(() => btn.removeEventListener('click', onBdClick));
      bdGroup.appendChild(btn);
      this.backdropBtns.push(btn);
    }
    previewCol.appendChild(bdGroup);
    grid.appendChild(previewCol);

    // Right: CVar-bound interactive controls
    const controlsCol = document.createElement('div');
    controlsCol.className = 'dp3-ch-controls-col';

    // Style selector (0..5)
    const styleField = document.createElement('div');
    styleField.className = 'dp3-ch-field';
    const styleHead = document.createElement('div');
    styleHead.className = 'dp3-ch-field-head';
    const styleLbl = document.createElement('label');
    styleLbl.setAttribute('for', 'dp3-ch-style');
    styleLbl.textContent = 'CROSSHAIR STYLE';
    styleHead.appendChild(styleLbl);
    styleField.appendChild(styleHead);

    const styleSelect = document.createElement('select');
    styleSelect.id = 'dp3-ch-style';
    styleSelect.className = 'dp3-ch-select';
    for (const styleId of [0, 1, 2, 3, 4, 5] as CrosshairStyleId[]) {
      const opt = document.createElement('option');
      opt.value = String(styleId);
      opt.textContent = `${styleId} · ${CROSSHAIR_STYLE_NAMES[styleId]}`;
      styleSelect.appendChild(opt);
    }
    const onStyleChange = () => {
      this.cvars.set('cl_crosshair_style', Number(styleSelect.value), { archive: true });
    };
    styleSelect.addEventListener('change', onStyleChange);
    this.cleanups.push(() => styleSelect.removeEventListener('change', onStyleChange));
    styleField.appendChild(styleSelect);
    controlsCol.appendChild(styleField);
    this.chStyleSelectEl = styleSelect;

    // Color swatches + hex picker
    const colorField = document.createElement('div');
    colorField.className = 'dp3-ch-field';
    const colorHead = document.createElement('div');
    colorHead.className = 'dp3-ch-field-head';
    const colorLbl = document.createElement('span');
    colorLbl.textContent = 'COLOR';
    const colorHex = document.createElement('span');
    colorHex.id = 'dp3-ch-color-hex';
    colorHex.className = 'dp3-ch-val';
    colorHead.appendChild(colorLbl);
    colorHead.appendChild(colorHex);
    colorField.appendChild(colorHead);
    this.chColorHexEl = colorHex;

    const swatchRow = document.createElement('div');
    swatchRow.className = 'dp3-ch-swatches';
    this.chSwatchBtns = [];
    for (let i = 0; i < CROSSHAIR_COLOR_PRESETS.length; i++) {
      const sw = CROSSHAIR_COLOR_PRESETS[i];
      const swBtn = document.createElement('button');
      swBtn.type = 'button';
      swBtn.className = 'dp3-ch-swatch';
      swBtn.dataset.chColor = sw.hex;
      swBtn.setAttribute('data-ch-color', sw.hex);
      swBtn.setAttribute('aria-label', sw.label);
      swBtn.title = `${sw.label} (${sw.hex})`;
      swBtn.style.background = sw.hex;
      const onSwClick = () => {
        this.cvars.set('cl_crosshair_color', sw.hex, { archive: true });
      };
      swBtn.addEventListener('click', onSwClick);
      this.cleanups.push(() => swBtn.removeEventListener('click', onSwClick));
      swatchRow.appendChild(swBtn);
      this.chSwatchBtns.push(swBtn);
    }

    const colorInput = document.createElement('input');
    colorInput.id = 'dp3-ch-color-picker';
    colorInput.className = 'dp3-ch-color-input';
    colorInput.type = 'color';
    colorInput.setAttribute('aria-label', 'Custom Crosshair Color');
    const onColorPick = () => {
      this.cvars.set('cl_crosshair_color', colorInput.value, { archive: true });
    };
    colorInput.addEventListener('input', onColorPick);
    colorInput.addEventListener('change', onColorPick);
    this.cleanups.push(() => {
      colorInput.removeEventListener('input', onColorPick);
      colorInput.removeEventListener('change', onColorPick);
    });
    swatchRow.appendChild(colorInput);
    colorField.appendChild(swatchRow);
    controlsCol.appendChild(colorField);
    this.chColorInputEl = colorInput;

    // Sliders: Size (2..28), Gap (0..20), Thickness (1..6)
    const slidersGrid = document.createElement('div');
    slidersGrid.className = 'dp3-ch-sliders-grid';

    const makeSlider = (
      id: string,
      label: string,
      cvarName: string,
      min: number,
      max: number,
    ): { input: HTMLInputElement; val: HTMLElement } => {
      const field = document.createElement('div');
      field.className = 'dp3-ch-field';
      const head = document.createElement('div');
      head.className = 'dp3-ch-field-head';
      const lbl = document.createElement('label');
      lbl.setAttribute('for', id);
      lbl.textContent = label;
      const val = document.createElement('span');
      val.id = `${id}-val`;
      val.className = 'dp3-ch-val';
      head.appendChild(lbl);
      head.appendChild(val);

      const input = document.createElement('input');
      input.id = id;
      input.className = 'dp3-ch-range';
      input.type = 'range';
      input.min = String(min);
      input.max = String(max);
      input.step = '1';
      const onInput = () => {
        this.cvars.set(cvarName, Number(input.value), { archive: true });
      };
      input.addEventListener('input', onInput);
      input.addEventListener('change', onInput);
      this.cleanups.push(() => {
        input.removeEventListener('input', onInput);
        input.removeEventListener('change', onInput);
      });

      field.appendChild(head);
      field.appendChild(input);
      slidersGrid.appendChild(field);
      return { input, val };
    };

    const sz = makeSlider('dp3-ch-size', 'SIZE', 'cl_crosshair_size', 2, 28);
    const gp = makeSlider('dp3-ch-gap', 'GAP', 'cl_crosshair_gap', 0, 20);
    const th = makeSlider('dp3-ch-thickness', 'THICK', 'cl_crosshair_thickness', 1, 6);
    this.chSizeInputEl = sz.input;
    this.chSizeValEl = sz.val;
    this.chGapInputEl = gp.input;
    this.chGapValEl = gp.val;
    this.chThicknessInputEl = th.input;
    this.chThicknessValEl = th.val;
    controlsCol.appendChild(slidersGrid);

    // Toggles: Center Dot, Contrast Outline + Reset Crosshair
    const togglesRow = document.createElement('div');
    togglesRow.className = 'dp3-ch-toggles-row';

    const toggleGroup = document.createElement('div');
    toggleGroup.className = 'dp3-ch-toggle-group';

    const makeToggle = (id: string, label: string, cvarName: string): HTMLInputElement => {
      const wrap = document.createElement('label');
      wrap.className = 'dp3-ch-toggle';
      wrap.setAttribute('for', id);
      const cb = document.createElement('input');
      cb.id = id;
      cb.type = 'checkbox';
      const span = document.createElement('span');
      span.textContent = label;
      const onChange = () => {
        this.cvars.set(cvarName, cb.checked, { archive: true });
      };
      cb.addEventListener('change', onChange);
      this.cleanups.push(() => cb.removeEventListener('change', onChange));
      wrap.appendChild(cb);
      wrap.appendChild(span);
      toggleGroup.appendChild(wrap);
      return cb;
    };

    this.chDotInputEl = makeToggle('dp3-ch-dot', 'Center Dot', 'cl_crosshair_dot');
    this.chOutlineInputEl = makeToggle('dp3-ch-outline', 'Contrast Outline', 'cl_crosshair_outline');

    const resetChBtn = document.createElement('button');
    resetChBtn.type = 'button';
    resetChBtn.id = 'dp3-ch-reset';
    resetChBtn.className = 'dp3-ctrl-btn danger';
    resetChBtn.textContent = 'Reset Crosshair';
    const onResetCh = () => this.resetCrosshairToDefaults();
    resetChBtn.addEventListener('click', onResetCh);
    this.cleanups.push(() => resetChBtn.removeEventListener('click', onResetCh));

    togglesRow.appendChild(toggleGroup);
    togglesRow.appendChild(resetChBtn);
    controlsCol.appendChild(togglesRow);

    grid.appendChild(controlsCol);
    section.appendChild(grid);
    return section;
  }

  getSubTab(): ControlsSubTab {
    return this.activeSubTab;
  }

  setSubTab(tab: ControlsSubTab): void {
    if (tab !== 'keybinds' && tab !== 'crosshair') return;
    if (this.activeCapture && tab !== 'keybinds') {
      this.cancelCapture();
    }
    this.activeSubTab = tab;
    this.syncSubTabDom();
    if (tab === 'crosshair') {
      this.syncCrosshairControls();
      this.previewRenderer?.renderIfDirty();
    }
  }

  getBackdrop(): CrosshairBackdropMode {
    return this.backdropMode;
  }

  setBackdrop(mode: CrosshairBackdropMode): void {
    if (mode !== 'dark' && mode !== 'split' && mode !== 'light') return;
    this.backdropMode = mode;
    this.syncBackdropDom();
  }

  isCapturing(): boolean {
    return this.activeCapture !== null;
  }

  getActiveCapture(): ActiveCaptureTarget | null {
    return this.activeCapture;
  }

  getLastNotice(): ControlsNoticeState {
    return this.lastNotice;
  }

  getPreviewRenderer(): CrosshairCanvasRenderer | null {
    return this.previewRenderer;
  }

  getPreviewCanvas(): HTMLCanvasElement | null {
    return this.previewCanvasEl;
  }

  startCapture(command: string, slotIndex: 0 | 1): void {
    this.detachCaptureListeners();
    const actionLabel = findControlActionLabel(command);
    this.activeCapture = { command, slotIndex, actionLabel };
    this.setNotice(
      `Press any key, mouse button, or scroll for ${actionLabel}… (Esc cancels, Backspace clears)`,
      'info',
    );
    this.syncKeybindRows();
    this.attachCaptureListeners();
    this.onCaptureStateChange?.(true);
  }

  cancelCapture(silent = false): void {
    if (!this.activeCapture) return;
    this.activeCapture = null;
    this.detachCaptureListeners();
    this.syncKeybindRows();
    if (!silent) {
      this.setNotice('Rebind cancelled.', 'info');
    }
    this.onCaptureStateChange?.(false);
  }

  /**
   * Processes a captured keyboard key (`KeyboardEvent.code` or canonical Q2 key token).
   * Returns the `BindActionSlotResult`, or `null` if cancelled / unbound / inactive.
   */
  handleCapturedKey(codeOrKey: string): BindActionSlotResult | null {
    const cap = this.activeCapture;
    if (!cap) return null;

    const canonical = keyboardCodeToQ2Key(codeOrKey) ?? normalizeQ2Key(codeOrKey);
    if (!canonical) return null;

    if (canonical === 'escape') {
      this.cancelCapture();
      return null;
    }

    if (canonical === 'backspace') {
      const removed = this.keybinds.unbindActionSlot(cap.command, cap.slotIndex);
      this.activeCapture = null;
      this.detachCaptureListeners();
      this.syncKeybindRows();
      this.onCaptureStateChange?.(false);
      if (removed) {
        this.setNotice(`Cleared ${cap.slotIndex === 0 ? 'Primary' : 'Secondary'} bind for ${cap.actionLabel}.`, 'ok');
      } else {
        this.setNotice(
          cap.command.toLowerCase() === 'toggleconsole'
            ? 'Cannot clear the only console key (~ is protected).'
            : `No bind to clear on ${cap.actionLabel}.`,
          'warn',
        );
      }
      return null;
    }

    return this.commitCapturedQ2Key(canonical);
  }

  /** Processes a captured browser `MouseEvent.button` (`0..4` -> `mouse1..mouse5`). */
  handleCapturedMouseButton(button: number): BindActionSlotResult | null {
    if (!this.activeCapture) return null;
    const q2Key = mouseButtonToQ2Key(button);
    if (!q2Key) return null;
    return this.commitCapturedQ2Key(q2Key);
  }

  /** Processes a captured browser `WheelEvent.deltaY` (`>0` -> `mwheeldown`, `<0` -> `mwheelup`). */
  handleCapturedWheel(deltaY: number): BindActionSlotResult | null {
    if (!this.activeCapture || !Number.isFinite(deltaY) || deltaY === 0) return null;
    if (this.activeCapture.command === '+voicerecord') {
      this.setNotice('Choose a key or mouse button you can hold to talk.', 'warn');
      return null;
    }
    return this.commitCapturedQ2Key(deltaY > 0 ? 'mwheeldown' : 'mwheelup');
  }

  private commitCapturedQ2Key(canonicalKey: string): BindActionSlotResult | null {
    const cap = this.activeCapture;
    if (!cap) return null;

    const result = this.keybinds.bindActionSlot(cap.command, cap.slotIndex, canonicalKey);
    this.activeCapture = null;
    this.detachCaptureListeners();
    this.syncKeybindRows();
    this.onCaptureStateChange?.(false);

    if (!result.ok) {
      if (result.protectedKey) {
        this.setNotice(
          `${formatKeyLabel(canonicalKey)} is protected so you can never lock out the console or menu.`,
          'warn',
        );
      } else {
        this.setNotice(`Unable to bind ${formatKeyLabel(canonicalKey)}.`, 'warn');
      }
      return result;
    }

    const keyLabel = formatKeyLabel(canonicalKey);
    if (result.swappedFromCommand) {
      const prevLabel = findControlActionLabel(result.swappedFromCommand);
      this.setNotice(
        `Bound ${keyLabel} to ${cap.actionLabel} (unassigned from ${prevLabel}).`,
        'warn',
      );
    } else {
      this.setNotice(`Bound ${keyLabel} to ${cap.actionLabel}.`, 'ok');
    }
    return result;
  }

  resetControlsToDefaults(): void {
    this.cancelCapture(true);
    this.keybinds.resetDefaults();
    this.syncKeybindRows();
    this.setNotice('Controls reset to authentic DP2 defaults.', 'ok');
  }

  resetCrosshairToDefaults(): void {
    for (let i = 0; i < CROSSHAIR_CVAR_NAMES.length; i++) {
      this.cvars.reset(CROSSHAIR_CVAR_NAMES[i]);
    }
    this.syncCrosshairControls();
    this.previewRenderer?.renderIfDirty();
    this.setNotice('Crosshair reset to DP2 defaults.', 'ok');
  }

  async copyAutoexecConfig(): Promise<string> {
    const cfg = buildAutoexecConfig(this.keybinds, this.cvars);
    let copied = false;
    try {
      if (this.copyImpl) {
        copied = Boolean(await this.copyImpl(cfg));
      } else if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(cfg);
        copied = true;
      }
    } catch {
      copied = false;
    }
    this.setNotice(
      copied
        ? 'Copied Q2 autoexec.cfg (CVars + Keybinds) to clipboard!'
        : 'Generated Q2 autoexec.cfg (clipboard unavailable in this browser).',
      copied ? 'ok' : 'info',
    );
    return cfg;
  }

  syncKeybindRows(): void {
    for (let i = 0; i < this.keycapRefs.length; i++) {
      const ref = this.keycapRefs[i];
      const isCap = Boolean(
        this.activeCapture &&
          this.activeCapture.command === ref.command &&
          this.activeCapture.slotIndex === ref.slotIndex,
      );
      const keys = this.keybinds.getKeysForExactCommand(ref.command);
      const boundKey = keys[ref.slotIndex] ?? null;
      const text = isCap ? 'Press key…' : boundKey ? formatKeyLabel(boundKey) : '—';
      const unbound = !isCap && !boundKey;

      if (text !== ref.lastText) {
        ref.lastText = text;
        ref.button.textContent = text;
        ref.button.title = isCap
          ? 'Press key, mouse button, or wheel (Esc cancels)'
          : boundKey
            ? `${text} — click to rebind`
            : 'Unbound — click to bind';
      }
      if (unbound !== ref.lastUnbound) {
        ref.lastUnbound = unbound;
        ref.button.classList.toggle('is-unbound', unbound);
      }
      if (isCap !== ref.lastCapturing) {
        ref.lastCapturing = isCap;
        ref.button.classList.toggle('is-capturing', isCap);
      }
    }
  }

  syncMouseControls(): void {
    if (this.invertMouseInputEl) {
      const invFlag = Boolean(this.cvars.getBoolean('m_invert') ?? false);
      const mPitch = this.cvars.getNumber('m_pitch') ?? DEFAULT_Q2_M_PITCH;
      this.invertMouseInputEl.checked = invFlag || mPitch < 0;
    }
    if (this.toggleCrouchInputEl) {
      this.toggleCrouchInputEl.checked = Boolean(this.cvars.getBoolean('cl_toggle_crouch') ?? false);
    }
    if (this.handSelectEl) {
      const rawHand = Math.round(this.cvars.getNumber('hand') ?? 0);
      const clampedHand = rawHand <= 0 ? 0 : rawHand === 1 ? 1 : 2;
      if (this.handSelectEl.value !== String(clampedHand)) {
        this.handSelectEl.value = String(clampedHand);
      }
    }
  }

  syncCrosshairControls(): void {
    const style = Math.round(this.cvars.getNumber('cl_crosshair_style') ?? 2);
    const color = (this.cvars.getString('cl_crosshair_color') ?? '#39ff88').toLowerCase();
    const size = Math.round(this.cvars.getNumber('cl_crosshair_size') ?? 8);
    const gap = Math.round(this.cvars.getNumber('cl_crosshair_gap') ?? 4);
    const thickness = Math.round(this.cvars.getNumber('cl_crosshair_thickness') ?? 2);
    const dot = Boolean(this.cvars.getBoolean('cl_crosshair_dot') ?? true);
    const outline = Boolean(this.cvars.getBoolean('cl_crosshair_outline') ?? true);

    if (this.chStyleSelectEl && this.chStyleSelectEl.value !== String(style)) {
      this.chStyleSelectEl.value = String(style);
    }
    if (this.chColorInputEl && this.chColorInputEl.value.toLowerCase() !== color) {
      this.chColorInputEl.value = color;
    }
    if (this.chColorHexEl && this.chColorHexEl.textContent !== color.toUpperCase()) {
      this.chColorHexEl.textContent = color.toUpperCase();
    }
    for (let i = 0; i < this.chSwatchBtns.length; i++) {
      const btn = this.chSwatchBtns[i];
      const active = (btn.dataset.chColor ?? '').toLowerCase() === color;
      btn.classList.toggle('active', active);
    }
    if (this.chSizeInputEl && this.chSizeInputEl.value !== String(size)) {
      this.chSizeInputEl.value = String(size);
    }
    if (this.chSizeValEl && this.chSizeValEl.textContent !== `${size}px`) {
      this.chSizeValEl.textContent = `${size}px`;
    }
    if (this.chGapInputEl && this.chGapInputEl.value !== String(gap)) {
      this.chGapInputEl.value = String(gap);
    }
    if (this.chGapValEl && this.chGapValEl.textContent !== `${gap}px`) {
      this.chGapValEl.textContent = `${gap}px`;
    }
    if (this.chThicknessInputEl && this.chThicknessInputEl.value !== String(thickness)) {
      this.chThicknessInputEl.value = String(thickness);
    }
    if (this.chThicknessValEl && this.chThicknessValEl.textContent !== `${thickness}px`) {
      this.chThicknessValEl.textContent = `${thickness}px`;
    }
    if (this.chDotInputEl) {
      this.chDotInputEl.checked = dot;
    }
    if (this.chOutlineInputEl) {
      this.chOutlineInputEl.checked = outline;
    }
  }

  private setNotice(message: string, tone: ControlsNoticeTone): void {
    this.lastNotice = { message, tone };
    if (this.noticeEl) {
      this.noticeEl.textContent = message;
      this.noticeEl.dataset.tone = tone;
    }
    this.onNoticeCb?.(message, tone);
  }

  private syncSubTabDom(): void {
    for (let i = 0; i < this.subTabBtns.length; i++) {
      const btn = this.subTabBtns[i];
      const active = btn.dataset.controlsSubtab === this.activeSubTab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
      btn.tabIndex = active ? 0 : -1;
    }
    if (this.keybindsSectionEl) {
      this.keybindsSectionEl.classList.toggle('hidden', this.activeSubTab !== 'keybinds');
    }
    if (this.crosshairSectionEl) {
      this.crosshairSectionEl.classList.toggle('hidden', this.activeSubTab !== 'crosshair');
    }
  }

  private syncBackdropDom(): void {
    if (this.previewStageEl) {
      this.previewStageEl.classList.toggle('backdrop-dark', this.backdropMode === 'dark');
      this.previewStageEl.classList.toggle('backdrop-split', this.backdropMode === 'split');
      this.previewStageEl.classList.toggle('backdrop-light', this.backdropMode === 'light');
    }
    for (let i = 0; i < this.backdropBtns.length; i++) {
      const btn = this.backdropBtns[i];
      btn.classList.toggle('active', btn.dataset.chBackdrop === this.backdropMode);
    }
  }

  private attachCaptureListeners(): void {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;

    const onKeyDown = (ev: Event) => {
      const ke = ev as KeyboardEvent;
      ke.preventDefault?.();
      ke.stopPropagation?.();
      const token = ke.code || ke.key || '';
      this.handleCapturedKey(token);
    };
    const onMouseDown = (ev: Event) => {
      const me = ev as MouseEvent;
      me.preventDefault?.();
      me.stopPropagation?.();
      this.handleCapturedMouseButton(me.button);
    };
    const onContextMenu = (ev: Event) => {
      ev.preventDefault?.();
      ev.stopPropagation?.();
    };
    const onWheel = (ev: Event) => {
      const we = ev as WheelEvent;
      we.preventDefault?.();
      we.stopPropagation?.();
      this.handleCapturedWheel(we.deltaY);
    };

    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('mousedown', onMouseDown, true);
    window.addEventListener('contextmenu', onContextMenu, true);
    window.addEventListener('wheel', onWheel, { capture: true, passive: false });

    this.captureCleanups = [
      () => window.removeEventListener('keydown', onKeyDown, true),
      () => window.removeEventListener('mousedown', onMouseDown, true),
      () => window.removeEventListener('contextmenu', onContextMenu, true),
      () => window.removeEventListener('wheel', onWheel, true),
    ];
  }

  private detachCaptureListeners(): void {
    for (let i = 0; i < this.captureCleanups.length; i++) {
      this.captureCleanups[i]();
    }
    this.captureCleanups.length = 0;
  }

  dispose(): void {
    this.cancelCapture(true);
    this.unsubKeybinds?.();
    this.unsubKeybinds = null;
    this.unsubCrosshairCvars?.();
    this.unsubCrosshairCvars = null;
    this.unsubMouseCvars?.();
    this.unsubMouseCvars = null;
    this.unsubToggleCrouchCvar?.();
    this.unsubToggleCrouchCvar = null;
    this.unsubHandCvar?.();
    this.unsubHandCvar = null;
    this.previewRenderer?.dispose();
    this.previewRenderer = null;
    for (let i = 0; i < this.cleanups.length; i++) {
      this.cleanups[i]();
    }
    this.cleanups.length = 0;
    if (this.rootEl && this.rootEl.parentElement) {
      this.rootEl.parentElement.removeChild(this.rootEl);
    }
    this.rootEl = null;
    this.subTabBtns = [];
    this.keybindsSectionEl = null;
    this.crosshairSectionEl = null;
    this.noticeEl = null;
    this.invertMouseInputEl = null;
    this.toggleCrouchInputEl = null;
    this.handSelectEl = null;
    this.keycapRefs = [];
    this.previewStageEl = null;
    this.previewCanvasEl = null;
    this.backdropBtns = [];
    this.chStyleSelectEl = null;
    this.chSwatchBtns = [];
    this.chColorInputEl = null;
    this.chColorHexEl = null;
    this.chSizeInputEl = null;
    this.chSizeValEl = null;
    this.chGapInputEl = null;
    this.chGapValEl = null;
    this.chThicknessInputEl = null;
    this.chThicknessValEl = null;
    this.chDotInputEl = null;
    this.chOutlineInputEl = null;
  }
}
