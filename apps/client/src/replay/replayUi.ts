import { getTeamColor, type TeamColor, type TeamColorsMap } from '@dp3/bsp';
import type { DemoMarker, ParsedDemo } from './demoFormat.js';
import type { DemoPlayer, DemoPlayerState, ReplayPovMode } from './demoPlayer.js';

export interface ReplayUiOptions {
  /** Optional lazy root resolver (defaults to `document.body` only when `show()` or `mount()` runs). */
  getMountRoot?: () => HTMLElement | null;
  /** Invoked when user clicks Exit Replay or presses Escape while replay bar is visible. */
  onExit?: () => void;
  /** Invoked when user clicks Download `.dp3demo`. */
  onDownload?: () => void;
  /** Invoked when user clicks Copy Link on a named server/shareable demo. */
  onCopyLink?: () => void;
  /** Invoked when user selects or drops a `.dp3demo` or classic `.dm2` file from disk. */
  onLoadBytes?: (bytes: Uint8Array, filename: string) => void;
  /** Invoked after user scrubs timeline or jumps to a marker (useful for immediate frame emit). */
  onScrub?: () => void;
  /** Bind keyboard shortcuts (`Space` Play/Pause, `C` Camera mode, `Escape` Exit, `[`/`]` markers) while visible (default true). */
  bindKeyboard?: boolean;
}

export const REPLAY_UI_STYLE_ID = 'dp3-replay-studio-styles';
export const REPLAY_UI_ROOT_ID = 'dp3-replay-bar';

const TEAM_MARKER_HEX: Record<TeamColor, string> = {
  red: '#ff4f5e',
  blue: '#3ea6ff',
  purple: '#b86bff',
  yellow: '#ffd24c',
};

export const REPLAY_UI_CSS = `
#${REPLAY_UI_ROOT_ID},
#${REPLAY_UI_ROOT_ID} * {
  box-sizing: border-box;
}

#${REPLAY_UI_ROOT_ID} {
  position: fixed;
  left: 50%;
  bottom: max(18px, env(safe-area-inset-bottom, 0px));
  transform: translate3d(-50%, 0, 0);
  width: min(920px, calc(100vw - 32px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px)));
  max-width: 100vw;
  overflow-x: hidden;
  z-index: 82;
  display: none;
  flex-direction: column;
  gap: 8px;
  padding: 10px 14px 11px;
  border-radius: 12px;
  background: rgba(8, 12, 19, 0.96);
  border: 1px solid rgba(57, 211, 83, 0.42);
  box-shadow: 0 14px 40px rgba(0, 0, 0, 0.68);
  color: #e6edf5;
  font-family: var(--font-mono, 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  pointer-events: auto;
  user-select: none;
  -webkit-user-select: none;
}

#${REPLAY_UI_ROOT_ID}.dp3-replay-visible {
  display: flex;
}

#${REPLAY_UI_ROOT_ID}.dp3-rpl-drop-active {
  border-color: rgba(56, 189, 248, 0.92);
  box-shadow: 0 0 0 2px rgba(56, 189, 248, 0.32), 0 14px 40px rgba(0, 0, 0, 0.72);
}

.dp3-rpl-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-width: 0;
  font-size: 10.5px;
  letter-spacing: 0.08em;
}

.dp3-rpl-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: #39d353;
  font-weight: 800;
}

.dp3-rpl-dot {
  width: 7px;
  height: 7px;
  flex-shrink: 0;
  border-radius: 50%;
  background: #39d353;
  box-shadow: 0 0 8px #39d353;
}

.dp3-rpl-time {
  color: #cbd5e1;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  flex-shrink: 0;
}

.dp3-rpl-timeline {
  position: relative;
  min-height: 32px;
  height: 32px;
  display: flex;
  align-items: center;
  touch-action: none;
  cursor: pointer;
}

.dp3-rpl-timeline.dp3-rpl-scrubbing .dp3-rpl-range {
  accent-color: #5ef278;
}

.dp3-rpl-range {
  width: 100%;
  height: 32px;
  min-height: 32px;
  margin: 0;
  accent-color: #39d353;
  cursor: pointer;
  position: relative;
  z-index: 2;
  touch-action: none;
}

.dp3-rpl-markers {
  position: absolute;
  left: 7px;
  right: 7px;
  top: 0;
  bottom: 0;
  pointer-events: none;
  z-index: 3;
}

.dp3-rpl-marker {
  position: absolute;
  top: 3px;
  width: 6px;
  height: 11px;
  margin-left: -3px;
  border: none;
  border-radius: 2px;
  padding: 0;
  cursor: pointer;
  pointer-events: auto;
  touch-action: manipulation;
  box-shadow: 0 0 6px rgba(0, 0, 0, 0.8);
  transition: transform 90ms ease;
}

.dp3-rpl-marker:hover {
  transform: scale(1.35);
}

.dp3-rpl-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

.dp3-rpl-group {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.dp3-rpl-btn {
  cursor: pointer;
  border-radius: 7px;
  border: 1px solid rgba(255, 255, 255, 0.16);
  background: rgba(255, 255, 255, 0.06);
  color: #eef3f8;
  font-family: inherit;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.05em;
  padding: 5px 10px;
  touch-action: manipulation;
  -webkit-tap-highlight-color: transparent;
  transition: border-color 110ms ease, background 110ms ease;
}

.dp3-rpl-btn:hover {
  border-color: rgba(57, 211, 83, 0.65);
  background: rgba(57, 211, 83, 0.14);
}

.dp3-rpl-btn.primary {
  background: rgba(57, 211, 83, 0.18);
  border-color: rgba(57, 211, 83, 0.68);
  color: #d6ffe0;
  min-width: 84px;
}

.dp3-rpl-btn.speed {
  color: #7dd3fc;
  border-color: rgba(56, 189, 248, 0.44);
  min-width: 54px;
}

.dp3-rpl-btn.pov {
  max-width: 230px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dp3-rpl-btn.cam {
  color: #fde68a;
  border-color: rgba(250, 204, 21, 0.45);
  min-width: 68px;
}

.dp3-rpl-btn.exit {
  border-color: rgba(255, 79, 94, 0.52);
  color: #ffc8ce;
}

.dp3-rpl-btn.exit:hover {
  border-color: rgba(255, 79, 94, 0.9);
  background: rgba(255, 79, 94, 0.18);
}

.dp3-rpl-btn.dp3-rpl-copied {
  border-color: rgba(57, 211, 83, 0.85);
  background: rgba(57, 211, 83, 0.22);
  color: #d6ffe0;
}

.dp3-rpl-file {
  display: none;
}

body.dp3-mobile-viewer .dp3-rp-desktop-only {
  display: none !important;
}

/* Pixel 11 landscape (915x412) & coarse touch / tablet dock */
@media (max-width: 900px), (pointer: coarse) {
  .dp3-rp-desktop-only {
    display: none !important;
  }

  #${REPLAY_UI_ROOT_ID} {
    left: 0;
    right: 0;
    bottom: 0;
    transform: none;
    width: 100%;
    max-width: 100vw;
    border-radius: 12px 12px 0 0;
    border-left: none;
    border-right: none;
    border-bottom: none;
    gap: 6px;
    padding: 8px calc(10px + env(safe-area-inset-right, 0px)) calc(10px + env(safe-area-inset-bottom, 0px)) calc(10px + env(safe-area-inset-left, 0px));
  }

  .dp3-rpl-timeline {
    min-height: 36px;
    height: 36px;
  }

  .dp3-rpl-range {
    min-height: 36px;
    height: 36px;
  }

  .dp3-rpl-marker {
    top: 4px;
    width: 8px;
    height: 14px;
    margin-left: -4px;
  }

  .dp3-rpl-controls {
    gap: 6px;
  }

  .dp3-rpl-group {
    gap: 5px;
    flex-wrap: wrap;
  }

  .dp3-rpl-btn {
    min-height: 40px;
    min-width: 40px;
    padding: 8px 10px;
    font-size: 11px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    white-space: nowrap;
  }

  .dp3-rpl-btn.primary {
    min-width: 78px;
  }

  .dp3-rpl-btn.speed {
    min-width: 48px;
  }

  .dp3-rpl-btn.cam {
    min-width: 64px;
  }
}

/* Compact Pixel 11 landscape height tuning (915x412) */
@media (max-height: 500px) and (max-width: 960px) {
  #${REPLAY_UI_ROOT_ID} {
    left: 0;
    right: 0;
    bottom: 0;
    transform: none;
    width: 100%;
    max-width: 100vw;
    gap: 4px;
    padding: 6px calc(10px + env(safe-area-inset-right, 0px)) calc(8px + env(safe-area-inset-bottom, 0px)) calc(10px + env(safe-area-inset-left, 0px));
  }

  .dp3-rpl-timeline,
  .dp3-rpl-range {
    min-height: 32px;
    height: 32px;
  }

  .dp3-rpl-btn {
    min-height: 38px;
    min-width: 38px;
    padding: 6px 9px;
  }
}

/* Pixel 11 portrait (412x915) compact 2-row phone dock */
@media (max-width: 640px) {
  #${REPLAY_UI_ROOT_ID} {
    padding: 7px calc(8px + env(safe-area-inset-right, 0px)) calc(10px + env(safe-area-inset-bottom, 0px)) calc(8px + env(safe-area-inset-left, 0px));
    gap: 5px;
  }

  .dp3-rpl-top {
    font-size: 10px;
    gap: 6px;
  }

  .dp3-rpl-controls {
    display: grid;
    grid-template-columns: auto 1fr;
    grid-template-areas:
      'play actions'
      'pov pov';
    align-items: center;
    gap: 6px;
  }

  .dp3-rpl-group-playback {
    grid-area: play;
    flex-wrap: nowrap;
  }

  .dp3-rpl-group-actions {
    grid-area: actions;
    justify-content: flex-end;
    flex-wrap: nowrap;
  }

  .dp3-rpl-group-pov {
    grid-area: pov;
    display: flex;
    width: 100%;
    flex-wrap: nowrap;
  }

  .dp3-rpl-group-pov .dp3-rpl-btn.pov {
    flex: 1 1 0;
    min-width: 0;
    max-width: none;
    justify-content: flex-start;
  }

  .dp3-rpl-btn {
    min-height: 40px;
    min-width: 40px;
    padding: 7px 9px;
    font-size: 10.5px;
  }

  .dp3-rpl-btn.primary {
    min-width: 72px;
  }

  .dp3-rpl-btn.speed {
    min-width: 46px;
  }

  .dp3-rpl-btn.cam {
    min-width: 62px;
  }

  .dp3-rp-desktop-only {
    display: none !important;
  }
}
`;

function ensureReplayUiStyles(): void {
  if (typeof document === 'undefined' || !document.head) return;
  if (document.getElementById(REPLAY_UI_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = REPLAY_UI_STYLE_ID;
  style.textContent = REPLAY_UI_CSS;
  document.head.appendChild(style);
}

/**
 * Pure helper mapping pointer/touch `clientX` inside a timeline bounding rect to normalized `[0..1]` progress.
 */
export function computeScrubProgressFromClientX(
  clientX: number,
  rect: { left: number; width: number },
): number {
  if (
    !Number.isFinite(clientX) ||
    !rect ||
    !Number.isFinite(rect.left) ||
    !Number.isFinite(rect.width) ||
    rect.width <= 0
  ) {
    return 0;
  }
  return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
}

function isMarkerEventTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as { classList?: { contains?: (cls: string) => boolean }; className?: string };
  if (typeof el.classList?.contains === 'function' && el.classList.contains('dp3-rpl-marker')) {
    return true;
  }
  if (typeof el.className === 'string' && el.className.split(/\s+/).includes('dp3-rpl-marker')) {
    return true;
  }
  return false;
}

/**
 * Pure helper formatting replay timestamps into `MM:SS.t` (tenths of a second).
 */
export function formatReplayTimeMs(ms: number): string {
  const safeMs = Number.isFinite(ms) && ms > 0 ? ms : 0;
  const totalTenths = Math.floor(safeMs / 100);
  const tenths = totalTenths % 10;
  const totalSec = Math.floor(totalTenths / 10);
  const sec = totalSec % 60;
  const min = Math.floor(totalSec / 60);
  return `${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${tenths}`;
}

/**
 * Pure helper formatting playback speed multipliers cleanly (`0.25×`, `0.5×`, `1×`, `2×`).
 */
export function formatPlaybackSpeed(speed: number): string {
  const safe = Number.isFinite(speed) ? speed : 1;
  const rounded = Math.round(safe * 100) / 100;
  return `${rounded}×`;
}

/**
 * Pure helper formatting replay camera mode labels cleanly (`1P POV`, `3P Chase`, `Free Cam`).
 */
export function formatCameraModeLabel(mode: ReplayPovMode): string {
  if (mode === 'third_person') return '3P Chase';
  if (mode === 'free') return 'Free Cam';
  return '1P POV';
}

const REPLAY_BRAND_CASING: Readonly<Record<string, string>> = Object.freeze({
  er33t: 'eR33t',
  dop: 'dOp',
  pbcup: 'PBCup',
  dp2: 'DP2',
  dp3: 'DP3',
  ctf: 'CTF',
  tdm: 'TDM',
  koth: 'KOTH',
  co2: 'CO₂',
  vs: 'vs',
});

function formatReplayDemoName(raw: string): string {
  const clean = raw.trim().replace(/\.(?:dm2|dp3demo)$/i, '');
  const tokens = clean.split(/[_\-\s]+/).filter(Boolean);
  if (tokens.length === 0) return clean;
  let start = 0;
  if (/^reel\d+$/i.test(tokens[0]) && tokens.length > 1) start = 1;
  let matchSuffix = '';
  const words: string[] = [];
  for (let i = start; i < tokens.length; i++) {
    const tok = tokens[i];
    const m = /^m(\d+)$/i.exec(tok);
    if (m && i === tokens.length - 1 && words.length > 0) {
      matchSuffix = `Match ${m[1]}`;
      continue;
    }
    const branded = REPLAY_BRAND_CASING[tok.toLowerCase()];
    words.push(branded ?? (tok.charAt(0).toUpperCase() + tok.slice(1).toLowerCase()));
  }
  const base = words.join(' ').trim() || clean;
  return matchSuffix ? `${base} · ${matchSuffix}` : base;
}

function formatReplayMapName(mapName: string): string {
  const low = mapName.trim().toLowerCase();
  if (low === 'pbcup') return 'PBCup';
  return mapName.trim();
}

/**
 * Returns true if a filename has a supported replay extension (`.dp3demo` or `.dm2`).
 */
export function isSupportedDemoFilename(filename: string): boolean {
  return /\.(?:dp3demo|dm2)$/i.test(filename.trim());
}

/**
 * Strict single-segment demo filename guard for shareable `?demo=` deep-links.
 * Rejects `..`, `/`, `\`, encoded traversal, dotfiles, whitespace, and non-demo extensions.
 */
export function isSafeShareableDemoFilename(raw: string | undefined | null): boolean {
  if (typeof raw !== 'string') return false;
  const s = raw.trim();
  if (s.length === 0 || s.length > 160) return false;
  if (s.startsWith('.') || s.includes('..') || s.includes('/') || s.includes('\\')) return false;
  if (/[%?#\s\0-\x1f]/.test(s)) return false;
  return /^[a-zA-Z0-9][a-zA-Z0-9._-]*\.(?:dm2|dp3demo)$/i.test(s);
}

/**
 * Pure helper resolving marker tick colors (eliminations in team paint color, captures/grabs in gold).
 */
export function getMarkerColorCss(
  marker: DemoMarker,
  teamColors?: TeamColorsMap,
): string {
  if (marker.kind === 'capture' || marker.kind === 'grab') {
    return '#ffd24c';
  }
  if (marker.kind === 'round') {
    return '#38bdf8';
  }
  if (marker.team) {
    const tc = getTeamColor(teamColors, marker.team);
    if (tc && TEAM_MARKER_HEX[tc]) return TEAM_MARKER_HEX[tc];
  }
  return '#ff4f5e';
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  if (tag === 'INPUT') {
    const type = (target as HTMLInputElement).type;
    if (type === 'range' || type === 'button' || type === 'file') return false;
    return true;
  }
  return tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

/**
 * Self-injected Bottom Replay Studio Scrubber Bar (`ReplayUi`).
 *
 * - Zero edits to `index.html` or `style.css`.
 * - Strictly zero DOM work & zero side-effects when hidden/idle (lazy mounts on `show()` or `mount()`).
 * - Headless / Node safe (never throws when `document` or `window` is unavailable).
 */
export class ReplayUi {
  private readonly player: DemoPlayer;
  private readonly options: ReplayUiOptions;
  private readonly bindKeyboard: boolean;

  private rootEl: HTMLElement | null = null;
  private titleEl: HTMLElement | null = null;
  private timeEl: HTMLElement | null = null;
  private timelineEl: HTMLElement | null = null;
  private rangeEl: HTMLInputElement | null = null;
  private markersEl: HTMLElement | null = null;
  private playBtnEl: HTMLButtonElement | null = null;
  private speedBtnEl: HTMLButtonElement | null = null;
  private povBtnEl: HTMLButtonElement | null = null;
  private camBtnEl: HTMLButtonElement | null = null;
  private copyLinkBtnEl: HTMLButtonElement | null = null;
  private fileInputEl: HTMLInputElement | null = null;

  private mounted = false;
  private visible = false;
  private disposed = false;
  private keyListenerBound = false;
  private activeScrubPointerId: number | null = null;
  private touchScrubbing = false;
  private copyFeedbackTimer: ReturnType<typeof globalThis.setTimeout> | null = null;

  // Dirty-check caches for zero-thrash DOM sync at 180Hz
  private lastPlaying: boolean | null = null;
  private lastTimeText = '';
  private lastRangeVal = -1;
  private lastSpeedText = '';
  private lastPovText = '';
  private lastCamText = '';
  private lastCopyVisible: boolean | null = null;
  private lastTitleText = '';
  private lastMarkerDemoRef: ParsedDemo | null = null;

  private unsubPlayer: (() => void) | null = null;

  private readonly onWindowKeyDown = (e: KeyboardEvent) => this.handleKeyDown(e);

  constructor(player: DemoPlayer, options: ReplayUiOptions = {}) {
    this.player = player;
    this.options = options;
    this.bindKeyboard = options.bindKeyboard ?? true;

    this.unsubPlayer = this.player.onStateChange(() => {
      if (this.visible && this.mounted) {
        this.syncFromPlayer();
      }
    });
  }

  isVisible(): boolean {
    return this.visible;
  }

  isMounted(): boolean {
    return this.mounted;
  }

  mount(root?: HTMLElement | null): HTMLElement | null {
    if (this.disposed || typeof document === 'undefined') return null;
    if (this.mounted && this.rootEl) return this.rootEl;

    const target = root ?? this.options.getMountRoot?.() ?? document.body;
    if (!target) return null;

    ensureReplayUiStyles();

    const bar = document.createElement('div');
    bar.id = REPLAY_UI_ROOT_ID;
    bar.setAttribute('role', 'region');
    bar.setAttribute('aria-label', 'DP3 Replay Studio');
    bar.setAttribute('aria-hidden', 'true');

    // Top metadata row
    const top = document.createElement('div');
    top.className = 'dp3-rpl-top';
    const badge = document.createElement('span');
    badge.className = 'dp3-rpl-badge';
    const dot = document.createElement('span');
    dot.className = 'dp3-rpl-dot';
    const titleEl = document.createElement('span');
    titleEl.textContent = 'Replay Studio';
    badge.appendChild(dot);
    badge.appendChild(titleEl);
    const timeEl = document.createElement('span');
    timeEl.className = 'dp3-rpl-time';
    timeEl.textContent = '00:00.0 / 00:00.0';
    top.appendChild(badge);
    top.appendChild(timeEl);

    // Timeline scrubber + clickable marker ticks
    const timeline = document.createElement('div');
    timeline.className = 'dp3-rpl-timeline';
    const range = document.createElement('input');
    range.type = 'range';
    range.className = 'dp3-rpl-range';
    range.min = '0';
    range.max = '1000';
    range.step = '1';
    range.value = '0';
    range.setAttribute('aria-label', 'Replay timeline');
    const markers = document.createElement('div');
    markers.className = 'dp3-rpl-markers';
    timeline.appendChild(range);
    timeline.appendChild(markers);

    // Controls row
    const controls = document.createElement('div');
    controls.className = 'dp3-rpl-controls';

    const leftGroup = document.createElement('div');
    leftGroup.className = 'dp3-rpl-group dp3-rpl-group-playback';
    const playBtn = document.createElement('button');
    playBtn.type = 'button';
    playBtn.className = 'dp3-rpl-btn primary';
    playBtn.textContent = '▶ Play';
    const speedBtn = document.createElement('button');
    speedBtn.type = 'button';
    speedBtn.className = 'dp3-rpl-btn speed';
    speedBtn.textContent = '1×';
    speedBtn.title = 'Cycle playback speed (0.25× / 0.5× / 1× / 2×)';
    leftGroup.appendChild(playBtn);
    leftGroup.appendChild(speedBtn);

    const midGroup = document.createElement('div');
    midGroup.className = 'dp3-rpl-group dp3-rpl-group-pov';
    const prevPovBtn = document.createElement('button');
    prevPovBtn.type = 'button';
    prevPovBtn.className = 'dp3-rpl-btn dp3-rpl-prev-pov';
    prevPovBtn.textContent = '◀';
    prevPovBtn.title = 'Previous player POV';
    const povBtn = document.createElement('button');
    povBtn.type = 'button';
    povBtn.className = 'dp3-rpl-btn pov';
    povBtn.textContent = 'Free Cam';
    povBtn.title = 'Cycle camera mode (1P POV / 3P Chase / Free Cam)';
    const nextPovBtn = document.createElement('button');
    nextPovBtn.type = 'button';
    nextPovBtn.className = 'dp3-rpl-btn dp3-rpl-next-pov';
    nextPovBtn.textContent = '▶';
    nextPovBtn.title = 'Next player POV';
    const camBtn = document.createElement('button');
    camBtn.type = 'button';
    camBtn.className = 'dp3-rpl-btn cam';
    camBtn.textContent = '1P POV';
    camBtn.title = 'Toggle camera mode: First-Person / 3rd-Person / Free Cam [C]';
    midGroup.appendChild(prevPovBtn);
    midGroup.appendChild(povBtn);
    midGroup.appendChild(nextPovBtn);
    midGroup.appendChild(camBtn);

    const rightGroup = document.createElement('div');
    rightGroup.className = 'dp3-rpl-group dp3-rpl-group-actions';
    const copyLinkBtn = document.createElement('button');
    copyLinkBtn.type = 'button';
    copyLinkBtn.className = 'dp3-rpl-btn dp3-rpl-copy';
    copyLinkBtn.textContent = 'Copy Link';
    copyLinkBtn.title = 'Copy shareable ?demo= replay URL with current timestamp, camera & POV';
    copyLinkBtn.style.display = 'none';
    const dlBtn = document.createElement('button');
    dlBtn.type = 'button';
    dlBtn.className = 'dp3-rpl-btn dp3-rp-desktop-only';
    dlBtn.textContent = 'Save .dp3demo';
    const loadBtn = document.createElement('button');
    loadBtn.type = 'button';
    loadBtn.className = 'dp3-rpl-btn dp3-rp-desktop-only';
    loadBtn.textContent = 'Load';
    loadBtn.title = 'Load .dp3demo or classic DP2 .dm2 demo file (or drag & drop onto bar)';
    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.accept = '.dp3demo,.dm2,application/octet-stream';
    fileInput.className = 'dp3-rpl-file';
    const exitBtn = document.createElement('button');
    exitBtn.type = 'button';
    exitBtn.className = 'dp3-rpl-btn exit';
    exitBtn.textContent = 'Exit [Esc]';
    rightGroup.appendChild(copyLinkBtn);
    rightGroup.appendChild(dlBtn);
    rightGroup.appendChild(loadBtn);
    rightGroup.appendChild(fileInput);
    rightGroup.appendChild(exitBtn);

    controls.appendChild(leftGroup);
    controls.appendChild(midGroup);
    controls.appendChild(rightGroup);

    bar.appendChild(top);
    bar.appendChild(timeline);
    bar.appendChild(controls);
    target.appendChild(bar);

    // Wire UI events
    playBtn.addEventListener('click', () => {
      this.player.togglePlay();
      this.syncFromPlayer();
    });

    speedBtn.addEventListener('click', () => {
      this.player.cycleSpeed();
      this.syncFromPlayer();
    });

    prevPovBtn.addEventListener('click', () => {
      this.player.cyclePov(-1);
      this.options.onScrub?.();
      this.syncFromPlayer();
    });

    nextPovBtn.addEventListener('click', () => {
      this.player.cyclePov(1);
      this.options.onScrub?.();
      this.syncFromPlayer();
    });

    const cycleCamera = () => {
      this.player.cyclePovMode();
      this.options.onScrub?.();
      this.syncFromPlayer();
    };
    povBtn.addEventListener('click', cycleCamera);
    camBtn.addEventListener('click', cycleCamera);

    const applyScrubProgress = (p01: number) => {
      const clamped = Math.max(0, Math.min(1, Number.isFinite(p01) ? p01 : 0));
      const rangeVal = Math.round(clamped * 1000);
      this.lastRangeVal = rangeVal;
      range.value = String(rangeVal);
      this.player.seekProgress(clamped);
      this.options.onScrub?.();
      this.syncFromPlayer();
    };

    const scrubFromClientX = (clientX: number) => {
      if (!Number.isFinite(clientX)) return;
      const rect =
        (typeof timeline.getBoundingClientRect === 'function' ? timeline.getBoundingClientRect() : null) ??
        (typeof range.getBoundingClientRect === 'function' ? range.getBoundingClientRect() : null);
      if (!rect || rect.width <= 0) return;
      applyScrubProgress(computeScrubProgressFromClientX(clientX, rect));
    };

    const bindScrubSurface = (surface: HTMLElement, stopBubble: boolean) => {
      const onPointerDown = (ev: PointerEvent) => {
        if (isMarkerEventTarget(ev.target)) return;
        if (ev.pointerType === 'mouse' && typeof ev.button === 'number' && ev.button !== 0) return;
        if (stopBubble) ev.stopPropagation?.();
        ev.preventDefault?.();
        const pid = typeof ev.pointerId === 'number' ? ev.pointerId : 1;
        this.activeScrubPointerId = pid;
        this.touchScrubbing = false;
        timeline.classList.add('dp3-rpl-scrubbing');
        try {
          surface.setPointerCapture?.(pid);
        } catch {
          // Synthetic / mock pointer events may not support pointer capture
        }
        scrubFromClientX(ev.clientX);
      };

      const onPointerMove = (ev: PointerEvent) => {
        if (this.activeScrubPointerId === null) return;
        if (typeof ev.pointerId === 'number' && ev.pointerId !== this.activeScrubPointerId) return;
        if (stopBubble) ev.stopPropagation?.();
        ev.preventDefault?.();
        scrubFromClientX(ev.clientX);
      };

      const onPointerEnd = (ev: PointerEvent) => {
        if (this.activeScrubPointerId === null) return;
        if (typeof ev.pointerId === 'number' && ev.pointerId !== this.activeScrubPointerId) return;
        if (stopBubble) ev.stopPropagation?.();
        const pid = this.activeScrubPointerId;
        this.activeScrubPointerId = null;
        timeline.classList.remove('dp3-rpl-scrubbing');
        try {
          surface.releasePointerCapture?.(pid);
        } catch {
          // Ignore release errors when capture was not held
        }
      };

      const onTouchStart = (ev: TouchEvent) => {
        if (this.activeScrubPointerId !== null || isMarkerEventTarget(ev.target)) return;
        const touch = ev.touches?.[0] ?? ev.changedTouches?.[0];
        if (!touch) return;
        if (stopBubble) ev.stopPropagation?.();
        ev.preventDefault?.();
        this.touchScrubbing = true;
        timeline.classList.add('dp3-rpl-scrubbing');
        scrubFromClientX(touch.clientX);
      };

      const onTouchMove = (ev: TouchEvent) => {
        if (!this.touchScrubbing) return;
        const touch = ev.touches?.[0] ?? ev.changedTouches?.[0];
        if (!touch) return;
        if (stopBubble) ev.stopPropagation?.();
        ev.preventDefault?.();
        scrubFromClientX(touch.clientX);
      };

      const onTouchEnd = (ev: TouchEvent) => {
        if (!this.touchScrubbing) return;
        if (stopBubble) ev.stopPropagation?.();
        this.touchScrubbing = false;
        timeline.classList.remove('dp3-rpl-scrubbing');
      };

      surface.addEventListener('pointerdown', onPointerDown);
      surface.addEventListener('pointermove', onPointerMove);
      surface.addEventListener('pointerup', onPointerEnd);
      surface.addEventListener('pointercancel', onPointerEnd);
      surface.addEventListener('touchstart', onTouchStart, { passive: false });
      surface.addEventListener('touchmove', onTouchMove, { passive: false });
      surface.addEventListener('touchend', onTouchEnd);
      surface.addEventListener('touchcancel', onTouchEnd);
    };

    bindScrubSurface(range, true);
    bindScrubSurface(timeline, false);

    range.addEventListener('input', () => {
      applyScrubProgress(Number(range.value) / 1000);
    });

    copyLinkBtn.addEventListener('click', () => {
      this.options.onCopyLink?.();
      this.flashCopyLinkFeedback();
    });

    dlBtn.addEventListener('click', () => {
      this.options.onDownload?.();
    });

    loadBtn.addEventListener('click', () => {
      fileInput.value = '';
      fileInput.click();
    });

    fileInput.addEventListener('change', () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      this.readAndEmitFile(file);
    });

    // Drag-and-drop `.dp3demo` / `.dm2` directly onto the replay scrubber bar
    bar.addEventListener('dragover', (ev) => {
      ev.preventDefault();
      bar.classList.add('dp3-rpl-drop-active');
    });
    bar.addEventListener('dragleave', () => {
      bar.classList.remove('dp3-rpl-drop-active');
    });
    bar.addEventListener('drop', (ev) => {
      ev.preventDefault();
      bar.classList.remove('dp3-rpl-drop-active');
      const file = ev.dataTransfer?.files?.[0];
      if (file) {
        this.readAndEmitFile(file);
      }
    });

    exitBtn.addEventListener('click', () => {
      if (this.options.onExit) {
        this.options.onExit();
      } else {
        this.hide();
      }
    });

    this.rootEl = bar;
    this.titleEl = titleEl;
    this.timeEl = timeEl;
    this.timelineEl = timeline;
    this.rangeEl = range;
    this.markersEl = markers;
    this.playBtnEl = playBtn;
    this.speedBtnEl = speedBtn;
    this.povBtnEl = povBtn;
    this.camBtnEl = camBtn;
    this.copyLinkBtnEl = copyLinkBtn;
    this.fileInputEl = fileInput;
    this.mounted = true;

    return bar;
  }

  /** Attaches drag-and-drop `.dp3demo`/`.dm2` loading onto any host element and returns a cleanup callback. */
  attachDropTarget(el: HTMLElement): () => void {
    const onDragOver = (ev: DragEvent) => {
      if (!ev.dataTransfer?.types?.includes('Files')) return;
      ev.preventDefault();
    };
    const onDrop = (ev: DragEvent) => {
      const file = ev.dataTransfer?.files?.[0];
      if (!file || !isSupportedDemoFilename(file.name)) return;
      ev.preventDefault();
      this.readAndEmitFile(file);
    };
    el.addEventListener('dragover', onDragOver);
    el.addEventListener('drop', onDrop);
    return () => {
      el.removeEventListener('dragover', onDragOver);
      el.removeEventListener('drop', onDrop);
    };
  }

  private readAndEmitFile(file: File): void {
    void file.arrayBuffer().then((buf) => {
      this.options.onLoadBytes?.(new Uint8Array(buf), file.name);
    });
  }

  show(): void {
    if (this.disposed) return;
    if (!this.mounted && typeof document !== 'undefined') {
      this.mount();
    }
    this.visible = true;
    if (this.rootEl) {
      this.rootEl.classList.add('dp3-replay-visible');
      this.rootEl.setAttribute('aria-hidden', 'false');
    }
    if (this.bindKeyboard && !this.keyListenerBound && typeof window !== 'undefined') {
      window.addEventListener('keydown', this.onWindowKeyDown);
      this.keyListenerBound = true;
    }
    this.syncFromPlayer();
  }

  private flashCopyLinkFeedback(): void {
    if (!this.copyLinkBtnEl || this.disposed) return;
    if (this.copyFeedbackTimer !== null) {
      globalThis.clearTimeout(this.copyFeedbackTimer);
      this.copyFeedbackTimer = null;
    }
    this.copyLinkBtnEl.textContent = 'Link Copied!';
    this.copyLinkBtnEl.classList.add('dp3-rpl-copied');
    if (typeof globalThis.setTimeout === 'function') {
      this.copyFeedbackTimer = globalThis.setTimeout(() => {
        this.copyFeedbackTimer = null;
        if (this.copyLinkBtnEl && !this.disposed) {
          this.copyLinkBtnEl.textContent = 'Copy Link';
          this.copyLinkBtnEl.classList.remove('dp3-rpl-copied');
        }
      }, 1800);
    }
  }

  private clearCopyLinkFeedback(): void {
    if (this.copyFeedbackTimer !== null) {
      globalThis.clearTimeout(this.copyFeedbackTimer);
      this.copyFeedbackTimer = null;
    }
    if (this.copyLinkBtnEl) {
      this.copyLinkBtnEl.textContent = 'Copy Link';
      this.copyLinkBtnEl.classList.remove('dp3-rpl-copied');
    }
  }

  hide(): void {
    if (!this.visible) return;
    this.visible = false;
    this.activeScrubPointerId = null;
    this.touchScrubbing = false;
    this.clearCopyLinkFeedback();
    this.timelineEl?.classList.remove('dp3-rpl-scrubbing');
    if (this.rootEl) {
      this.rootEl.classList.remove('dp3-replay-visible');
      this.rootEl.setAttribute('aria-hidden', 'true');
    }
    if (this.keyListenerBound && typeof window !== 'undefined') {
      window.removeEventListener('keydown', this.onWindowKeyDown);
      this.keyListenerBound = false;
    }
  }

  private handleKeyDown(e: KeyboardEvent): void {
    if (!this.visible || this.disposed || isEditableTarget(e.target)) return;
    if (e.code === 'Space') {
      e.preventDefault();
      if (!e.repeat) {
        this.player.togglePlay();
        this.syncFromPlayer();
      }
    } else if (e.code === 'Escape' || e.key === 'Escape') {
      e.preventDefault();
      if (!e.repeat) {
        if (this.options.onExit) this.options.onExit();
        else this.hide();
      }
    } else if (e.code === 'KeyC') {
      e.preventDefault();
      if (!e.repeat) {
        this.player.cyclePovMode();
        this.options.onScrub?.();
        this.syncFromPlayer();
      }
    } else if (e.code === 'BracketRight') {
      e.preventDefault();
      this.player.jumpToNextMarker();
      this.options.onScrub?.();
      this.syncFromPlayer();
    } else if (e.code === 'BracketLeft') {
      e.preventDefault();
      this.player.jumpToPrevMarker();
      this.options.onScrub?.();
      this.syncFromPlayer();
    }
  }

  /**
   * Synchronizes scrubber bar visuals from `DemoPlayer.getState()`.
   * Strictly no-op (0 DOM ops) when hidden or unmounted.
   */
  syncFromPlayer(): void {
    if (!this.visible || !this.mounted || this.disposed) return;

    const st: DemoPlayerState = this.player.getState();
    const demo = this.player.getDemo();

    if (this.titleEl) {
      const demoLabel = demo?.header.sourceFilename
        ? formatReplayDemoName(demo.header.sourceFilename)
        : '';
      const mapLabel = st.mapName ? `${formatReplayMapName(st.mapName)} · ${st.mode.toUpperCase()}` : 'No Demo';
      const prefix =
        demo?.header.sourceFormat === 'dm2'
          ? 'DM2'
          : demo?.header.isHighlight
            ? 'Highlight'
            : 'Replay';
      const titleText = demoLabel ? `${prefix} · ${demoLabel} · ${mapLabel}` : `${prefix} · ${mapLabel}`;
      if (titleText !== this.lastTitleText) {
        this.lastTitleText = titleText;
        this.titleEl.textContent = titleText;
      }
    }

    if (this.playBtnEl && this.lastPlaying !== st.playing) {
      this.lastPlaying = st.playing;
      this.playBtnEl.textContent = st.playing ? '⏸ Pause' : '▶ Play';
    }

    if (this.timeEl) {
      const timeText = `${formatReplayTimeMs(st.currentTimeMs)} / ${formatReplayTimeMs(st.durationMs)}`;
      if (timeText !== this.lastTimeText) {
        this.lastTimeText = timeText;
        this.timeEl.textContent = timeText;
      }
    }

    if (this.rangeEl) {
      const rangeVal = Math.round(Math.max(0, Math.min(1, st.progress01)) * 1000);
      if (rangeVal !== this.lastRangeVal) {
        this.lastRangeVal = rangeVal;
        this.rangeEl.value = String(rangeVal);
      }
    }

    if (this.speedBtnEl) {
      const speedText = formatPlaybackSpeed(st.speed);
      if (speedText !== this.lastSpeedText) {
        this.lastSpeedText = speedText;
        this.speedBtnEl.textContent = speedText;
      }
    }

    if (this.povBtnEl) {
      const povPrefix = st.povMode === 'third_person' ? '3P' : 'POV';
      const povText =
        st.povMode === 'free'
          ? 'Free Cam'
          : `${povPrefix} · ${st.povPlayerName || st.povPlayerId || 'None'}`;
      if (povText !== this.lastPovText) {
        this.lastPovText = povText;
        this.povBtnEl.textContent = povText;
      }
    }

    if (this.camBtnEl) {
      const camText = formatCameraModeLabel(st.povMode);
      if (camText !== this.lastCamText) {
        this.lastCamText = camText;
        this.camBtnEl.textContent = camText;
      }
    }

    if (this.copyLinkBtnEl) {
      const canCopy = Boolean(this.options.onCopyLink) && isSafeShareableDemoFilename(demo?.header.sourceFilename);
      if (canCopy !== this.lastCopyVisible) {
        this.lastCopyVisible = canCopy;
        this.copyLinkBtnEl.style.display = canCopy ? 'inline-flex' : 'none';
        if (!canCopy) this.clearCopyLinkFeedback();
      }
    }

    if (this.markersEl && demo !== this.lastMarkerDemoRef) {
      this.lastMarkerDemoRef = demo;
      this.rebuildMarkerTicks(demo);
    }
  }

  private rebuildMarkerTicks(demo: ParsedDemo | null): void {
    if (!this.markersEl) return;
    this.markersEl.textContent = '';
    if (!demo || demo.header.durationMs <= 0 || demo.header.markers.length === 0) return;

    const dur = Math.max(1, demo.header.durationMs);
    const markers = demo.header.markers;
    const teamColors = demo.header.teamColors;
    const frag = document.createDocumentFragment();

    for (let i = 0; i < markers.length; i++) {
      const mk = markers[i];
      const pct = Math.max(0, Math.min(100, (mk.timeMs / dur) * 100));
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'dp3-rpl-marker';
      btn.style.left = `${pct.toFixed(2)}%`;
      btn.style.background = getMarkerColorCss(mk, teamColors);
      btn.title = `${mk.label} (${formatReplayTimeMs(mk.timeMs)})`;
      btn.setAttribute('aria-label', btn.title);
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        this.player.seekTime(mk.timeMs);
        this.options.onScrub?.();
        this.syncFromPlayer();
      });
      frag.appendChild(btn);
    }

    this.markersEl.appendChild(frag);
  }

  dispose(): void {
    if (this.disposed) return;
    this.hide();
    this.clearCopyLinkFeedback();
    this.disposed = true;

    this.unsubPlayer?.();
    this.unsubPlayer = null;

    if (this.rootEl && this.rootEl.parentNode) {
      this.rootEl.parentNode.removeChild(this.rootEl);
    }
    this.rootEl = null;
    this.titleEl = null;
    this.timeEl = null;
    this.timelineEl = null;
    this.rangeEl = null;
    this.markersEl = null;
    this.playBtnEl = null;
    this.speedBtnEl = null;
    this.povBtnEl = null;
    this.camBtnEl = null;
    this.copyLinkBtnEl = null;
    this.fileInputEl = null;
    this.activeScrubPointerId = null;
    this.touchScrubbing = false;
    this.lastCopyVisible = null;
    this.lastMarkerDemoRef = null;
    this.mounted = false;
  }
}
