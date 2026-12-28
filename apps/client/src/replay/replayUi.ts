import type { TeamColor } from '@dp3/bsp';
import type { DemoMarker, ParsedDemo } from './demoFormat.js';
import type { DemoPlayer, DemoPlayerState } from './demoPlayer.js';

export interface ReplayUiOptions {
  /** Optional lazy root resolver (defaults to `document.body` only when `show()` or `mount()` runs). */
  getMountRoot?: () => HTMLElement | null;
  /** Invoked when user clicks Exit Replay or presses Escape while replay bar is visible. */
  onExit?: () => void;
  /** Invoked when user clicks Download `.dp3demo`. */
  onDownload?: () => void;
  /** Invoked when user selects a `.dp3demo` file from disk. */
  onLoadBytes?: (bytes: Uint8Array, filename: string) => void;
  /** Invoked after user scrubs timeline or jumps to a marker (useful for immediate frame emit). */
  onScrub?: () => void;
  /** Bind keyboard shortcuts (`Space` Play/Pause, `Escape` Exit, `[`/`]` markers) while visible (default true). */
  bindKeyboard?: boolean;
}

const REPLAY_UI_STYLE_ID = 'dp3-replay-studio-styles';
const REPLAY_UI_ROOT_ID = 'dp3-replay-bar';

const TEAM_MARKER_HEX: Record<TeamColor, string> = {
  red: '#ff4f5e',
  blue: '#3ea6ff',
  purple: '#b86bff',
  yellow: '#ffd24c',
};

const REPLAY_UI_CSS = `
#${REPLAY_UI_ROOT_ID} {
  position: fixed;
  left: 50%;
  bottom: 18px;
  transform: translate3d(-50%, 0, 0);
  width: min(920px, calc(100vw - 32px));
  z-index: 82;
  display: none;
  flex-direction: column;
  gap: 8px;
  padding: 10px 14px 11px;
  border-radius: 12px;
  background: rgba(8, 12, 19, 0.92);
  border: 1px solid rgba(57, 211, 83, 0.42);
  box-shadow: 0 14px 40px rgba(0, 0, 0, 0.68);
  backdrop-filter: blur(12px);
  color: #e6edf5;
  font-family: var(--font-mono, 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  pointer-events: auto;
  user-select: none;
}

#${REPLAY_UI_ROOT_ID}.dp3-replay-visible {
  display: flex;
}

.dp3-rpl-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: 10.5px;
  letter-spacing: 0.08em;
}

.dp3-rpl-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: #39d353;
  font-weight: 800;
}

.dp3-rpl-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #39d353;
  box-shadow: 0 0 8px #39d353;
}

.dp3-rpl-time {
  color: #cbd5e1;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.dp3-rpl-timeline {
  position: relative;
  height: 24px;
  display: flex;
  align-items: center;
}

.dp3-rpl-range {
  width: 100%;
  margin: 0;
  accent-color: #39d353;
  cursor: pointer;
  position: relative;
  z-index: 2;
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
  top: 2px;
  width: 6px;
  height: 10px;
  margin-left: -3px;
  border: none;
  border-radius: 2px;
  padding: 0;
  cursor: pointer;
  pointer-events: auto;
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
}

.dp3-rpl-group {
  display: inline-flex;
  align-items: center;
  gap: 6px;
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

.dp3-rpl-btn.exit {
  border-color: rgba(255, 79, 94, 0.52);
  color: #ffc8ce;
}

.dp3-rpl-btn.exit:hover {
  border-color: rgba(255, 79, 94, 0.9);
  background: rgba(255, 79, 94, 0.18);
}

.dp3-rpl-file {
  display: none;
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
 * Pure helper resolving marker tick colors (eliminations in team paint color, captures/grabs in gold).
 */
export function getMarkerColorCss(
  marker: DemoMarker,
  teamColors?: { 1: TeamColor; 2: TeamColor },
): string {
  if (marker.kind === 'capture' || marker.kind === 'grab') {
    return '#ffd24c';
  }
  if (marker.kind === 'round') {
    return '#38bdf8';
  }
  if (marker.team && teamColors) {
    const tc = teamColors[marker.team];
    if (tc && TEAM_MARKER_HEX[tc]) return TEAM_MARKER_HEX[tc];
  }
  return marker.team === 2 ? '#3ea6ff' : '#ff4f5e';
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
  private rangeEl: HTMLInputElement | null = null;
  private markersEl: HTMLElement | null = null;
  private playBtnEl: HTMLButtonElement | null = null;
  private speedBtnEl: HTMLButtonElement | null = null;
  private povBtnEl: HTMLButtonElement | null = null;
  private fileInputEl: HTMLInputElement | null = null;

  private mounted = false;
  private visible = false;
  private disposed = false;
  private keyListenerBound = false;

  // Dirty-check caches for zero-thrash DOM sync at 180Hz
  private lastPlaying: boolean | null = null;
  private lastTimeText = '';
  private lastRangeVal = -1;
  private lastSpeedText = '';
  private lastPovText = '';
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
    titleEl.textContent = 'REPLAY STUDIO';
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
    leftGroup.className = 'dp3-rpl-group';
    const playBtn = document.createElement('button');
    playBtn.type = 'button';
    playBtn.className = 'dp3-rpl-btn primary';
    playBtn.textContent = '▶ PLAY';
    const speedBtn = document.createElement('button');
    speedBtn.type = 'button';
    speedBtn.className = 'dp3-rpl-btn speed';
    speedBtn.textContent = '1×';
    speedBtn.title = 'Cycle playback speed (0.25× / 0.5× / 1× / 2×)';
    leftGroup.appendChild(playBtn);
    leftGroup.appendChild(speedBtn);

    const midGroup = document.createElement('div');
    midGroup.className = 'dp3-rpl-group';
    const prevPovBtn = document.createElement('button');
    prevPovBtn.type = 'button';
    prevPovBtn.className = 'dp3-rpl-btn';
    prevPovBtn.textContent = '◀';
    prevPovBtn.title = 'Previous player POV';
    const povBtn = document.createElement('button');
    povBtn.type = 'button';
    povBtn.className = 'dp3-rpl-btn pov';
    povBtn.textContent = 'POV · FREE';
    povBtn.title = 'Toggle First-Person / Free Camera';
    const nextPovBtn = document.createElement('button');
    nextPovBtn.type = 'button';
    nextPovBtn.className = 'dp3-rpl-btn';
    nextPovBtn.textContent = '▶';
    nextPovBtn.title = 'Next player POV';
    midGroup.appendChild(prevPovBtn);
    midGroup.appendChild(povBtn);
    midGroup.appendChild(nextPovBtn);

    const rightGroup = document.createElement('div');
    rightGroup.className = 'dp3-rpl-group';
    const dlBtn = document.createElement('button');
    dlBtn.type = 'button';
    dlBtn.className = 'dp3-rpl-btn';
    dlBtn.textContent = 'SAVE .DP3DEMO';
    const loadBtn = document.createElement('button');
    loadBtn.type = 'button';
    loadBtn.className = 'dp3-rpl-btn';
    loadBtn.textContent = 'LOAD';
    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.accept = '.dp3demo,application/octet-stream';
    fileInput.className = 'dp3-rpl-file';
    const exitBtn = document.createElement('button');
    exitBtn.type = 'button';
    exitBtn.className = 'dp3-rpl-btn exit';
    exitBtn.textContent = 'EXIT [ESC]';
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
      this.syncFromPlayer();
    });

    nextPovBtn.addEventListener('click', () => {
      this.player.cyclePov(1);
      this.syncFromPlayer();
    });

    povBtn.addEventListener('click', () => {
      const cur = this.player.getState().povMode;
      this.player.setPovMode(cur === 'first_person' ? 'free' : 'first_person');
      this.syncFromPlayer();
    });

    range.addEventListener('input', () => {
      const p01 = Math.max(0, Math.min(1, Number(range.value) / 1000));
      this.lastRangeVal = Number(range.value);
      this.player.seekProgress(p01);
      this.options.onScrub?.();
      this.syncFromPlayer();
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
      void file.arrayBuffer().then((buf) => {
        this.options.onLoadBytes?.(new Uint8Array(buf), file.name);
      });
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
    this.rangeEl = range;
    this.markersEl = markers;
    this.playBtnEl = playBtn;
    this.speedBtnEl = speedBtn;
    this.povBtnEl = povBtn;
    this.fileInputEl = fileInput;
    this.mounted = true;

    return bar;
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

  hide(): void {
    if (!this.visible) return;
    this.visible = false;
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
      const mapLabel = st.mapName ? `${st.mapName.toUpperCase()} · ${st.mode.toUpperCase()}` : 'NO DEMO';
      const titleText = demo?.header.isHighlight ? `HIGHLIGHT · ${mapLabel}` : `REPLAY · ${mapLabel}`;
      if (titleText !== this.lastTitleText) {
        this.lastTitleText = titleText;
        this.titleEl.textContent = titleText;
      }
    }

    if (this.playBtnEl && this.lastPlaying !== st.playing) {
      this.lastPlaying = st.playing;
      this.playBtnEl.textContent = st.playing ? '⏸ PAUSE' : '▶ PLAY';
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
      const povText =
        st.povMode === 'free'
          ? 'FREE CAM'
          : `POV · ${st.povPlayerName || st.povPlayerId || 'NONE'}`;
      if (povText !== this.lastPovText) {
        this.lastPovText = povText;
        this.povBtnEl.textContent = povText;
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
    this.disposed = true;

    this.unsubPlayer?.();
    this.unsubPlayer = null;

    if (this.rootEl && this.rootEl.parentNode) {
      this.rootEl.parentNode.removeChild(this.rootEl);
    }
    this.rootEl = null;
    this.titleEl = null;
    this.timeEl = null;
    this.rangeEl = null;
    this.markersEl = null;
    this.playBtnEl = null;
    this.speedBtnEl = null;
    this.povBtnEl = null;
    this.fileInputEl = null;
    this.lastMarkerDemoRef = null;
    this.mounted = false;
  }
}
