import {
  GrenadeArcPreviewResult,
  JumpCheckpoint,
  MAX_CHECKPOINTS_PER_MAP,
  PracticeCourseDef,
  PracticeSessionSnapshot,
  RolloutRunStatus,
  formatCourseTime,
  formatSplitDelta,
} from './practiceMode.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PracticeHudKeyLabels {
  /** Keycap for saving a checkpoint (default `'K'`). */
  save: string;
  /** Keycap for loading/restoring a checkpoint (default `'L'`). */
  load: string;
  /** Keycap for cycling checkpoints (default `']'`). */
  cycle: string;
  /** Keycap for resetting the rollout course (default `'R'`). */
  reset: string;
  /** Keycap for grenade throw / arc preview hint (default `'G'`). */
  arc: string;
}

export interface PracticeHudCallbacks {
  onSelectCourse?: (courseId: string) => void;
  onResetRun?: () => void;
  onSaveCheckpoint?: (slot?: number) => void;
  onRestoreCheckpoint?: (slot?: number) => void;
  onCycleCheckpoint?: (delta: 1 | -1) => void;
  onClearCheckpoints?: () => void;
  onToggleArcPreview?: () => void;
  onInstantRespawn?: () => void;
  onExitPractice?: () => void;
}

export interface PracticeHudOptions extends PracticeHudCallbacks {
  /** Optional custom Document (for headless Node testing without jsdom). */
  document?: Document | null;
  /** Optional initial custom key labels from `KeybindStore`. */
  keyLabels?: Partial<PracticeHudKeyLabels>;
}

/**
 * State payload accepted by `PracticeHudController.update(state)`.
 * Directly compatible with `PracticeSessionController.getSnapshot()`!
 */
export type PracticeHudState = Partial<PracticeSessionSnapshot> & {
  enabled?: boolean;
  mapName?: string;
  courses?: readonly PracticeCourseDef[];
  activeCourseId?: string;
  run?: RolloutRunStatus | null;
  checkpoints?: readonly JumpCheckpoint[];
  activeCheckpointSlot?: number | null;
  arcPreviewEnabled?: boolean;
  activeArcPreview?: GrenadeArcPreviewResult | null;
};

export type PracticeDeltaTone = 'neutral' | 'pb' | 'behind';
export type PracticeArcTone = 'off' | 'idle' | 'direct' | 'bank' | 'smoke';

export interface PracticeArcBadge {
  text: string;
  tone: PracticeArcTone;
}

export interface PracticeHudFormattedSnapshot {
  visible: boolean;
  mapLabel: string;
  activeCourseId: string;
  stopwatchText: string;
  deltaText: string;
  deltaTone: PracticeDeltaTone;
  pbText: string;
  speedText: string;
  airText: string;
  arcButtonText: string;
  arcOn: boolean;
  arcBadge: PracticeArcBadge;
  keyLabels: Readonly<PracticeHudKeyLabels>;
  savedSlots: readonly boolean[];
  activeSlot: number | null;
}

// ---------------------------------------------------------------------------
// Constants & Pure Formatting Helpers
// ---------------------------------------------------------------------------

const PRACTICE_HUD_ID = 'dp3-practice-hud';
const PRACTICE_STYLE_ID = 'dp3-practice-hud-style';

const DEFAULT_KEY_LABELS: PracticeHudKeyLabels = {
  save: 'K',
  load: 'L',
  cycle: ']',
  reset: 'R',
  arc: 'G',
};

/**
 * Normalizes a KeyboardEvent.code / KeybindStore display string (e.g. `'KeyK'`, `'[F5]'`, `'BracketRight'`)
 * into a crisp, safe keycap label (`'K'`, `'F5'`, `']'`). Always rendered via `textContent` only.
 */
export function normalizeKeycapLabel(raw: string | null | undefined, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  let cleaned = raw.trim();
  if (!cleaned) return fallback;
  // Strip outer brackets if caller passed "[K]"
  if (cleaned.startsWith('[') && cleaned.endsWith(']') && cleaned.length >= 3) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  if (/^Key[A-Z]$/i.test(cleaned)) {
    cleaned = cleaned.slice(3).toUpperCase();
  } else if (/^Digit[0-9]$/i.test(cleaned)) {
    cleaned = cleaned.slice(5);
  } else if (cleaned === 'BracketRight') {
    cleaned = ']';
  } else if (cleaned === 'BracketLeft') {
    cleaned = '[';
  } else if (cleaned === 'Space') {
    cleaned = 'SPC';
  } else if (cleaned === 'Backquote') {
    cleaned = '`';
  } else {
    cleaned = cleaned.replace(/[\r\n\t]+/g, ' ').trim().toUpperCase();
  }
  if (!cleaned) return fallback;
  return cleaned.length > 8 ? cleaned.slice(0, 8) : cleaned;
}

/**
 * Formats the live Grenade Arc Preview badge readout (`BANK SHOT • 1 bounce • 1.2s fuse`,
 * `DIRECT • 192u burst`, `SMOKE • 150u cloud`, or standby hint).
 */
export function formatGrenadeArcBadge(
  arcEnabled: boolean,
  arc: GrenadeArcPreviewResult | null | undefined,
  arcKeyLabel = 'G',
): PracticeArcBadge {
  if (!arcEnabled) {
    return { text: 'ARC PREVIEW OFF', tone: 'off' };
  }
  if (!arc) {
    return { text: `HOLD [${arcKeyLabel}] FOR ARC`, tone: 'idle' };
  }

  const fuseSec = (arc.fuseMs / 1000).toFixed(1);
  const bounceCount = arc.bounces.length;
  const bounceWord = bounceCount === 1 ? 'bounce' : 'bounces';

  if (arc.kind === 'smoke') {
    if (arc.hasWallBounce && bounceCount > 0) {
      return {
        text: `BANK SMOKE • ${bounceCount} ${bounceWord} • ${arc.detonation.radius}u cloud`,
        tone: 'smoke',
      };
    }
    return {
      text: `SMOKE • ${arc.detonation.radius}u cloud • ${fuseSec}s fuse`,
      tone: 'smoke',
    };
  }

  if (arc.hasWallBounce) {
    const bankCount = Math.max(1, bounceCount);
    const bankWord = bankCount === 1 ? 'bounce' : 'bounces';
    return {
      text: `BANK SHOT • ${bankCount} ${bankWord} • ${fuseSec}s fuse`,
      tone: 'bank',
    };
  }

  return {
    text: `DIRECT • ${arc.detonation.radius}u burst • ${fuseSec}s fuse`,
    tone: 'direct',
  };
}

const PRACTICE_HUD_CSS = `
#${PRACTICE_HUD_ID} {
  position: fixed;
  top: 136px;
  left: 16px;
  width: 312px;
  z-index: 15;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 11px;
  border-radius: 10px;
  background: var(--panel, rgba(11, 15, 21, 0.92));
  border: 1px solid var(--border, rgba(255, 255, 255, 0.12));
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.48);
  font-family: var(--font-sans, 'Inter', system-ui, -apple-system, sans-serif);
  color: var(--text, #eef3f8);
  pointer-events: auto;
  user-select: none;
}
#${PRACTICE_HUD_ID}.dp3-practice-hidden,
body.hud-clean-mode #${PRACTICE_HUD_ID} {
  display: none !important;
}
#${PRACTICE_HUD_ID} .dp3-ph-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
#${PRACTICE_HUD_ID} .dp3-ph-title-group {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
#${PRACTICE_HUD_ID} .dp3-ph-badge {
  font-family: var(--font-mono, 'JetBrains Mono', monospace);
  font-size: 9.5px;
  font-weight: 800;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  padding: 2px 6px;
  border-radius: 4px;
  background: rgba(57, 211, 83, 0.16);
  border: 1px solid rgba(57, 211, 83, 0.45);
  color: var(--signal, #39d353);
  white-space: nowrap;
}
#${PRACTICE_HUD_ID} .dp3-ph-map {
  font-family: var(--font-mono, 'JetBrains Mono', monospace);
  font-size: 10.5px;
  font-weight: 700;
  color: var(--muted, #8b98a8);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
#${PRACTICE_HUD_ID} .dp3-ph-head-actions {
  display: flex;
  align-items: center;
  gap: 4px;
}
#${PRACTICE_HUD_ID} .dp3-ph-btn {
  appearance: none;
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: rgba(255, 255, 255, 0.05);
  color: var(--text, #eef3f8);
  border-radius: 5px;
  padding: 3px 7px;
  font-family: var(--font-mono, 'JetBrains Mono', monospace);
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.04em;
  cursor: pointer;
  transition: background 120ms ease, border-color 120ms ease, color 120ms ease;
  white-space: nowrap;
}
#${PRACTICE_HUD_ID} .dp3-ph-btn:hover {
  background: rgba(255, 255, 255, 0.12);
  border-color: rgba(255, 255, 255, 0.28);
}
#${PRACTICE_HUD_ID} .dp3-ph-btn-danger {
  border-color: rgba(255, 79, 94, 0.36);
  color: #fca5a5;
}
#${PRACTICE_HUD_ID} .dp3-ph-btn-danger:hover {
  background: rgba(255, 79, 94, 0.2);
  border-color: rgba(255, 79, 94, 0.6);
  color: #fff;
}
#${PRACTICE_HUD_ID} .dp3-ph-course-row {
  display: flex;
  align-items: center;
  gap: 6px;
}
#${PRACTICE_HUD_ID} .dp3-ph-select {
  flex: 1 1 auto;
  min-width: 0;
  background: rgba(6, 10, 16, 0.85);
  color: var(--text, #eef3f8);
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 6px;
  padding: 4px 6px;
  font-family: var(--font-sans, 'Inter', sans-serif);
  font-size: 11.5px;
  font-weight: 600;
  outline: none;
}
#${PRACTICE_HUD_ID} .dp3-ph-timer-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 7px 9px;
  border-radius: 7px;
  background: rgba(6, 10, 16, 0.65);
  border: 1px solid rgba(255, 255, 255, 0.08);
}
#${PRACTICE_HUD_ID} .dp3-ph-timer-top {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}
#${PRACTICE_HUD_ID} .dp3-ph-stopwatch {
  font-family: var(--font-mono, 'JetBrains Mono', monospace);
  font-size: 20px;
  font-weight: 800;
  font-variant-numeric: tabular-nums;
  letter-spacing: -0.02em;
  color: #f8fafc;
}
#${PRACTICE_HUD_ID} .dp3-ph-delta {
  font-family: var(--font-mono, 'JetBrains Mono', monospace);
  font-size: 11px;
  font-weight: 800;
  font-variant-numeric: tabular-nums;
  padding: 2px 6px;
  border-radius: 4px;
  border: 1px solid transparent;
}
#${PRACTICE_HUD_ID} .dp3-ph-delta.dp3-ph-delta-neutral {
  display: none;
}
#${PRACTICE_HUD_ID} .dp3-ph-delta.dp3-ph-delta-pb {
  color: var(--signal, #39d353);
  background: rgba(57, 211, 83, 0.16);
  border-color: rgba(57, 211, 83, 0.42);
}
#${PRACTICE_HUD_ID} .dp3-ph-delta.dp3-ph-delta-behind {
  color: var(--amber, #fbbf24);
  background: rgba(251, 191, 36, 0.14);
  border-color: rgba(251, 191, 36, 0.38);
}
#${PRACTICE_HUD_ID} .dp3-ph-stats {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 6px;
  font-family: var(--font-mono, 'JetBrains Mono', monospace);
  font-variant-numeric: tabular-nums;
}
#${PRACTICE_HUD_ID} .dp3-ph-stat {
  display: flex;
  flex-direction: column;
  gap: 1px;
}
#${PRACTICE_HUD_ID} .dp3-ph-stat-lbl {
  font-size: 9px;
  font-weight: 700;
  letter-spacing: 0.06em;
  color: var(--muted, #8b98a8);
}
#${PRACTICE_HUD_ID} .dp3-ph-stat-val {
  font-size: 11px;
  font-weight: 700;
  color: #e2e8f0;
  white-space: nowrap;
}
#${PRACTICE_HUD_ID} .dp3-ph-section-lbl {
  font-family: var(--font-mono, 'JetBrains Mono', monospace);
  font-size: 9.5px;
  font-weight: 700;
  letter-spacing: 0.07em;
  text-transform: uppercase;
  color: var(--muted, #8b98a8);
  margin-bottom: 4px;
}
#${PRACTICE_HUD_ID} .dp3-ph-slots {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 4px;
  margin-bottom: 5px;
}
#${PRACTICE_HUD_ID} .dp3-ph-slot {
  appearance: none;
  padding: 4px 0;
  border-radius: 5px;
  border: 1px solid rgba(255, 255, 255, 0.1);
  background: rgba(255, 255, 255, 0.03);
  color: var(--muted, #8b98a8);
  font-family: var(--font-mono, 'JetBrains Mono', monospace);
  font-size: 10px;
  font-weight: 700;
  cursor: pointer;
}
#${PRACTICE_HUD_ID} .dp3-ph-slot.dp3-ph-slot-saved {
  color: #e2e8f0;
  background: rgba(56, 189, 248, 0.14);
  border-color: rgba(56, 189, 248, 0.42);
}
#${PRACTICE_HUD_ID} .dp3-ph-slot.dp3-ph-slot-active {
  color: var(--signal, #39d353);
  background: rgba(57, 211, 83, 0.18);
  border-color: rgba(57, 211, 83, 0.65);
  box-shadow: 0 0 0 1px rgba(57, 211, 83, 0.25);
}
#${PRACTICE_HUD_ID} .dp3-ph-cp-actions {
  display: grid;
  grid-template-columns: 1fr 1fr auto auto;
  gap: 4px;
}
#${PRACTICE_HUD_ID} .dp3-ph-arc-row {
  display: flex;
  align-items: center;
  gap: 6px;
  padding-top: 2px;
  border-top: 1px solid rgba(255, 255, 255, 0.08);
}
#${PRACTICE_HUD_ID} .dp3-ph-arc-btn-on {
  color: var(--signal, #39d353);
  background: rgba(57, 211, 83, 0.14);
  border-color: rgba(57, 211, 83, 0.48);
}
#${PRACTICE_HUD_ID} .dp3-ph-arc-badge {
  flex: 1 1 auto;
  min-width: 0;
  font-family: var(--font-mono, 'JetBrains Mono', monospace);
  font-size: 10px;
  font-weight: 700;
  padding: 3px 6px;
  border-radius: 5px;
  background: rgba(255, 255, 255, 0.04);
  border: 1px solid rgba(255, 255, 255, 0.09);
  color: var(--muted, #8b98a8);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
#${PRACTICE_HUD_ID} .dp3-ph-arc-badge.dp3-ph-arc-bank {
  color: var(--signal, #39d353);
  background: rgba(57, 211, 83, 0.14);
  border-color: rgba(57, 211, 83, 0.42);
}
#${PRACTICE_HUD_ID} .dp3-ph-arc-badge.dp3-ph-arc-direct {
  color: var(--cyan, #38bdf8);
  background: rgba(56, 189, 248, 0.14);
  border-color: rgba(56, 189, 248, 0.42);
}
#${PRACTICE_HUD_ID} .dp3-ph-arc-badge.dp3-ph-arc-smoke {
  color: #cbd5e1;
  background: rgba(148, 163, 184, 0.16);
  border-color: rgba(148, 163, 184, 0.42);
}
`;

// ---------------------------------------------------------------------------
// PracticeHudController (100% XSS-safe, Node-testable, zero DOM thrash!)
// ---------------------------------------------------------------------------

export class PracticeHudController {
  private readonly callbacks: PracticeHudCallbacks;
  private readonly doc: Document | null;
  private readonly keyLabels: PracticeHudKeyLabels;

  private rootEl: HTMLElement | null = null;
  private mapEl: HTMLElement | null = null;
  private respawnBtnEl: HTMLButtonElement | null = null;
  private exitBtnEl: HTMLButtonElement | null = null;
  private courseSelectEl: HTMLSelectElement | null = null;
  private resetBtnEl: HTMLButtonElement | null = null;
  private stopwatchEl: HTMLElement | null = null;
  private deltaEl: HTMLElement | null = null;
  private pbValEl: HTMLElement | null = null;
  private speedValEl: HTMLElement | null = null;
  private airValEl: HTMLElement | null = null;
  private slotBtns: HTMLButtonElement[] = [];
  private saveCpBtnEl: HTMLButtonElement | null = null;
  private loadCpBtnEl: HTMLButtonElement | null = null;
  private cycleCpBtnEl: HTMLButtonElement | null = null;
  private clearCpBtnEl: HTMLButtonElement | null = null;
  private arcToggleBtnEl: HTMLButtonElement | null = null;
  private arcBadgeEl: HTMLElement | null = null;

  private readonly unbinders: (() => void)[] = [];
  private visible = false;
  private destroyed = false;

  // Dirty-checking cache (guarantees ZERO redundant DOM mutations at 180-360 Hz!)
  private lastVisible: boolean | null = null;
  private lastMapLabel = '';
  private lastCoursesDigest = '';
  private lastSelectedCourseId = '';
  private lastStopwatch = '';
  private lastDeltaText = '';
  private lastDeltaTone: PracticeDeltaTone = 'neutral';
  private lastPbText = '';
  private lastSpeedText = '';
  private lastAirText = '';
  private lastSlotsDigest = '';
  private lastKeyDigest = '';
  private lastArcBtnText = '';
  private lastArcOn: boolean | null = null;
  private lastArcBadgeText = '';
  private lastArcBadgeTone: PracticeArcTone = 'idle';

  // Headless-readable state mirror for unit tests & diagnostics
  private savedSlots: boolean[] = Array.from({ length: MAX_CHECKPOINTS_PER_MAP }, () => false);
  private activeSlot: number | null = null;
  private lastArcBadge: PracticeArcBadge = { text: 'HOLD [G] FOR ARC', tone: 'idle' };

  constructor(options: PracticeHudOptions = {}) {
    this.callbacks = {
      onSelectCourse: options.onSelectCourse,
      onResetRun: options.onResetRun,
      onSaveCheckpoint: options.onSaveCheckpoint,
      onRestoreCheckpoint: options.onRestoreCheckpoint,
      onCycleCheckpoint: options.onCycleCheckpoint,
      onClearCheckpoints: options.onClearCheckpoints,
      onToggleArcPreview: options.onToggleArcPreview,
      onInstantRespawn: options.onInstantRespawn,
      onExitPractice: options.onExitPractice,
    };
    this.doc =
      options.document !== undefined
        ? options.document
        : typeof document !== 'undefined'
          ? document
          : null;
    this.keyLabels = {
      save: normalizeKeycapLabel(options.keyLabels?.save, DEFAULT_KEY_LABELS.save),
      load: normalizeKeycapLabel(options.keyLabels?.load, DEFAULT_KEY_LABELS.load),
      cycle: normalizeKeycapLabel(options.keyLabels?.cycle, DEFAULT_KEY_LABELS.cycle),
      reset: normalizeKeycapLabel(options.keyLabels?.reset, DEFAULT_KEY_LABELS.reset),
      arc: normalizeKeycapLabel(options.keyLabels?.arc, DEFAULT_KEY_LABELS.arc),
    };
    this.lastArcBadge = formatGrenadeArcBadge(true, null, this.keyLabels.arc);
  }

  mount(parent?: HTMLElement | null): HTMLElement | null {
    if (this.destroyed || !this.doc) return null;
    if (this.rootEl) return this.rootEl;

    this.ensureStyleInjected();

    const doc = this.doc;
    const root = doc.createElement('section');
    root.id = PRACTICE_HUD_ID;
    root.className = this.visible ? '' : 'dp3-practice-hidden';
    root.setAttribute('aria-label', 'Solo Practice Controls');

    // --- Header Row ---
    const header = doc.createElement('div');
    header.className = 'dp3-ph-header';

    const titleGroup = doc.createElement('div');
    titleGroup.className = 'dp3-ph-title-group';
    const badge = doc.createElement('span');
    badge.className = 'dp3-ph-badge';
    badge.textContent = 'SOLO PRACTICE';
    const mapEl = doc.createElement('span');
    mapEl.className = 'dp3-ph-map';
    mapEl.textContent = '';
    titleGroup.appendChild(badge);
    titleGroup.appendChild(mapEl);

    const headActions = doc.createElement('div');
    headActions.className = 'dp3-ph-head-actions';
    const respawnBtn = doc.createElement('button');
    respawnBtn.type = 'button';
    respawnBtn.className = 'dp3-ph-btn';
    respawnBtn.textContent = 'Respawn';
    const exitBtn = doc.createElement('button');
    exitBtn.type = 'button';
    exitBtn.className = 'dp3-ph-btn dp3-ph-btn-danger';
    exitBtn.textContent = 'Exit';
    headActions.appendChild(respawnBtn);
    headActions.appendChild(exitBtn);

    header.appendChild(titleGroup);
    header.appendChild(headActions);
    root.appendChild(header);

    // --- Course Selector Row ---
    const courseRow = doc.createElement('div');
    courseRow.className = 'dp3-ph-course-row';
    const select = doc.createElement('select');
    select.className = 'dp3-ph-select';
    select.setAttribute('aria-label', 'Practice Course');
    const resetBtn = doc.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'dp3-ph-btn';
    resetBtn.textContent = `Reset [${this.keyLabels.reset}]`;
    courseRow.appendChild(select);
    courseRow.appendChild(resetBtn);
    root.appendChild(courseRow);

    // --- Live Rollout Telemetry Card ---
    const timerCard = doc.createElement('div');
    timerCard.className = 'dp3-ph-timer-card';

    const timerTop = doc.createElement('div');
    timerTop.className = 'dp3-ph-timer-top';
    const stopwatchEl = doc.createElement('span');
    stopwatchEl.className = 'dp3-ph-stopwatch';
    stopwatchEl.textContent = 'READY';
    const deltaEl = doc.createElement('span');
    deltaEl.className = 'dp3-ph-delta dp3-ph-delta-neutral';
    deltaEl.textContent = '';
    timerTop.appendChild(stopwatchEl);
    timerTop.appendChild(deltaEl);

    const statsGrid = doc.createElement('div');
    statsGrid.className = 'dp3-ph-stats';

    const mkStat = (label: string, initial: string): HTMLElement => {
      const cell = doc.createElement('div');
      cell.className = 'dp3-ph-stat';
      const lbl = doc.createElement('span');
      lbl.className = 'dp3-ph-stat-lbl';
      lbl.textContent = label;
      const val = doc.createElement('span');
      val.className = 'dp3-ph-stat-val';
      val.textContent = initial;
      cell.appendChild(lbl);
      cell.appendChild(val);
      statsGrid.appendChild(cell);
      return val;
    };

    const pbValEl = mkStat('PB', '--');
    const speedValEl = mkStat('SPD / PK', '0 / 0');
    const airValEl = mkStat('AIR EFF', '0%');

    timerCard.appendChild(timerTop);
    timerCard.appendChild(statsGrid);
    root.appendChild(timerCard);

    // --- Jump Checkpoints Section (5 slots) ---
    const cpSection = doc.createElement('div');
    const cpLbl = doc.createElement('div');
    cpLbl.className = 'dp3-ph-section-lbl';
    cpLbl.textContent = 'Jump Checkpoints';
    cpSection.appendChild(cpLbl);

    const slotsRow = doc.createElement('div');
    slotsRow.className = 'dp3-ph-slots';
    this.slotBtns = [];
    for (let slot = 0; slot < MAX_CHECKPOINTS_PER_MAP; slot++) {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'dp3-ph-slot';
      btn.textContent = `CP ${slot + 1}`;
      btn.setAttribute('data-slot', String(slot));
      const handler = () => {
        if (this.savedSlots[slot]) {
          this.callbacks.onRestoreCheckpoint?.(slot);
        } else {
          this.callbacks.onSaveCheckpoint?.(slot);
        }
      };
      this.bind(btn, 'click', handler);
      slotsRow.appendChild(btn);
      this.slotBtns.push(btn);
    }
    cpSection.appendChild(slotsRow);

    const cpActions = doc.createElement('div');
    cpActions.className = 'dp3-ph-cp-actions';
    const saveCpBtn = doc.createElement('button');
    saveCpBtn.type = 'button';
    saveCpBtn.className = 'dp3-ph-btn';
    const loadCpBtn = doc.createElement('button');
    loadCpBtn.type = 'button';
    loadCpBtn.className = 'dp3-ph-btn';
    const cycleCpBtn = doc.createElement('button');
    cycleCpBtn.type = 'button';
    cycleCpBtn.className = 'dp3-ph-btn';
    const clearCpBtn = doc.createElement('button');
    clearCpBtn.type = 'button';
    clearCpBtn.className = 'dp3-ph-btn';
    clearCpBtn.textContent = 'Clear';
    cpActions.appendChild(saveCpBtn);
    cpActions.appendChild(loadCpBtn);
    cpActions.appendChild(cycleCpBtn);
    cpActions.appendChild(clearCpBtn);
    cpSection.appendChild(cpActions);
    root.appendChild(cpSection);

    // --- Grenade Arc Preview Row ---
    const arcRow = doc.createElement('div');
    arcRow.className = 'dp3-ph-arc-row';
    const arcToggleBtn = doc.createElement('button');
    arcToggleBtn.type = 'button';
    arcToggleBtn.className = 'dp3-ph-btn dp3-ph-arc-btn-on';
    arcToggleBtn.textContent = 'Arc: ON';
    arcToggleBtn.setAttribute('aria-pressed', 'true');
    const arcBadgeEl = doc.createElement('span');
    arcBadgeEl.className = 'dp3-ph-arc-badge';
    arcBadgeEl.textContent = this.lastArcBadge.text;
    arcRow.appendChild(arcToggleBtn);
    arcRow.appendChild(arcBadgeEl);
    root.appendChild(arcRow);

    // Wire interactive callbacks cleanly
    this.bind(respawnBtn, 'click', () => this.callbacks.onInstantRespawn?.());
    this.bind(exitBtn, 'click', () => this.callbacks.onExitPractice?.());
    this.bind(select, 'change', () => {
      if (select.value) this.callbacks.onSelectCourse?.(select.value);
    });
    this.bind(resetBtn, 'click', () => this.callbacks.onResetRun?.());
    this.bind(saveCpBtn, 'click', () => this.callbacks.onSaveCheckpoint?.());
    this.bind(loadCpBtn, 'click', () => this.callbacks.onRestoreCheckpoint?.());
    this.bind(cycleCpBtn, 'click', () => this.callbacks.onCycleCheckpoint?.(1));
    this.bind(clearCpBtn, 'click', () => this.callbacks.onClearCheckpoints?.());
    this.bind(arcToggleBtn, 'click', () => this.callbacks.onToggleArcPreview?.());

    this.rootEl = root;
    this.mapEl = mapEl;
    this.respawnBtnEl = respawnBtn;
    this.exitBtnEl = exitBtn;
    this.courseSelectEl = select;
    this.resetBtnEl = resetBtn;
    this.stopwatchEl = stopwatchEl;
    this.deltaEl = deltaEl;
    this.pbValEl = pbValEl;
    this.speedValEl = speedValEl;
    this.airValEl = airValEl;
    this.saveCpBtnEl = saveCpBtn;
    this.loadCpBtnEl = loadCpBtn;
    this.cycleCpBtnEl = cycleCpBtn;
    this.clearCpBtnEl = clearCpBtn;
    this.arcToggleBtnEl = arcToggleBtn;
    this.arcBadgeEl = arcBadgeEl;

    // Initialize dirty cache to match initial DOM values
    this.lastVisible = this.visible;
    this.lastStopwatch = 'READY';
    this.lastDeltaText = '';
    this.lastDeltaTone = 'neutral';
    this.lastPbText = '--';
    this.lastSpeedText = '0 / 0';
    this.lastAirText = '0%';
    this.lastArcBtnText = 'Arc: ON';
    this.lastArcOn = true;
    this.lastArcBadgeText = this.lastArcBadge.text;
    this.lastArcBadgeTone = this.lastArcBadge.tone;
    this.syncKeyLabelDomIfDirty();

    const mountTarget = parent ?? doc.body ?? doc.documentElement;
    mountTarget?.appendChild(root);
    return root;
  }

  private ensureStyleInjected(): void {
    if (!this.doc) return;
    if (typeof this.doc.getElementById === 'function' && this.doc.getElementById(PRACTICE_STYLE_ID)) {
      return;
    }
    const style = this.doc.createElement('style');
    style.id = PRACTICE_STYLE_ID;
    style.textContent = PRACTICE_HUD_CSS;
    const head = this.doc.head ?? this.doc.documentElement;
    head?.appendChild(style);
  }

  private bind(target: EventTarget, event: string, handler: EventListener): void {
    target.addEventListener(event, handler);
    this.unbinders.push(() => target.removeEventListener(event, handler));
  }

  setVisible(visible: boolean): void {
    this.visible = Boolean(visible);
    if (!this.rootEl || this.lastVisible === this.visible) return;
    this.lastVisible = this.visible;
    this.rootEl.className = this.visible ? '' : 'dp3-practice-hidden';
  }

  isVisible(): boolean {
    return this.visible;
  }

  /**
   * Dynamically updates keybind hints shown on Save/Load/Cycle/Reset/Arc buttons
   * (accepts raw `KeybindStore` key labels or KeyboardEvent codes cleanly).
   */
  setKeyLabels(labels: Partial<PracticeHudKeyLabels>): void {
    if (labels.save !== undefined) {
      this.keyLabels.save = normalizeKeycapLabel(labels.save, DEFAULT_KEY_LABELS.save);
    }
    if (labels.load !== undefined) {
      this.keyLabels.load = normalizeKeycapLabel(labels.load, DEFAULT_KEY_LABELS.load);
    }
    if (labels.cycle !== undefined) {
      this.keyLabels.cycle = normalizeKeycapLabel(labels.cycle, DEFAULT_KEY_LABELS.cycle);
    }
    if (labels.reset !== undefined) {
      this.keyLabels.reset = normalizeKeycapLabel(labels.reset, DEFAULT_KEY_LABELS.reset);
    }
    if (labels.arc !== undefined) {
      this.keyLabels.arc = normalizeKeycapLabel(labels.arc, DEFAULT_KEY_LABELS.arc);
    }
    this.syncKeyLabelDomIfDirty();
  }

  private syncKeyLabelDomIfDirty(): void {
    const digest = `${this.keyLabels.save}|${this.keyLabels.load}|${this.keyLabels.cycle}|${this.keyLabels.reset}|${this.keyLabels.arc}`;
    if (digest === this.lastKeyDigest) return;
    this.lastKeyDigest = digest;

    if (this.saveCpBtnEl) {
      this.saveCpBtnEl.textContent = `Save [${this.keyLabels.save}]`;
    }
    if (this.loadCpBtnEl) {
      this.loadCpBtnEl.textContent = `Load [${this.keyLabels.load}]`;
    }
    if (this.cycleCpBtnEl) {
      this.cycleCpBtnEl.textContent = `[${this.keyLabels.cycle}]`;
      this.cycleCpBtnEl.setAttribute('title', `Next Checkpoint (${this.keyLabels.cycle})`);
    }
    if (this.resetBtnEl) {
      this.resetBtnEl.textContent = `Reset [${this.keyLabels.reset}]`;
    }
    if (this.lastArcBadgeTone === 'idle') {
      const nextIdle = formatGrenadeArcBadge(true, null, this.keyLabels.arc);
      this.lastArcBadge = nextIdle;
      if (nextIdle.text !== this.lastArcBadgeText) {
        this.lastArcBadgeText = nextIdle.text;
        if (this.arcBadgeEl) this.arcBadgeEl.textContent = nextIdle.text;
      }
    }
  }

  /**
   * Zero-thrash high-Hz update (`180–360 Hz` safe!):
   * Only writes to DOM nodes whose formatted text/class/value actually changed.
   */
  update(state: PracticeHudState): void {
    if (this.destroyed) return;

    const shouldShow = state.enabled !== undefined ? Boolean(state.enabled) : this.visible;
    this.setVisible(shouldShow);
    if (!shouldShow) {
      return;
    }

    this.syncKeyLabelDomIfDirty();

    // 1. Map label
    const mapLabel = (state.mapName ?? '').trim().toUpperCase();
    if (mapLabel !== this.lastMapLabel) {
      this.lastMapLabel = mapLabel;
      if (this.mapEl) this.mapEl.textContent = mapLabel;
    }

    // 2. Course options (rebuilt ONLY when the course list changes!)
    const courses = state.courses ?? [];
    let coursesDigest = '';
    for (let i = 0; i < courses.length; i++) {
      coursesDigest += `${courses[i].id}:${courses[i].name}|`;
    }
    if (coursesDigest !== this.lastCoursesDigest) {
      this.lastCoursesDigest = coursesDigest;
      if (this.courseSelectEl && this.doc) {
        this.courseSelectEl.textContent = '';
        for (let i = 0; i < courses.length; i++) {
          const opt = this.doc.createElement('option');
          opt.value = courses[i].id;
          opt.textContent = courses[i].name;
          this.courseSelectEl.appendChild(opt);
        }
        // Reset cached value so selection syncs cleanly after option rebuild
        this.lastSelectedCourseId = '';
      }
    }

    const activeCourseId = state.activeCourseId ?? state.run?.courseId ?? '';
    if (activeCourseId !== this.lastSelectedCourseId) {
      this.lastSelectedCourseId = activeCourseId;
      if (this.courseSelectEl && activeCourseId && this.courseSelectEl.value !== activeCourseId) {
        this.courseSelectEl.value = activeCourseId;
      }
    }

    // 3. Rollout telemetry (stopwatch, delta badge, PB, speed/peak, air efficiency)
    const run = state.run ?? null;
    const stopwatchText =
      !run || run.phase === 'idle' || run.phase === 'armed'
        ? 'READY'
        : formatCourseTime(run.elapsedMs);

    let deltaText = '';
    let deltaTone: PracticeDeltaTone = 'neutral';
    if (run && (run.phase === 'running' || run.phase === 'finished')) {
      deltaText = run.deltaLabel || formatSplitDelta(run.liveDeltaMs, run.isNewPb);
      if (deltaText) {
        if (run.isNewPb || (run.liveDeltaMs !== null && run.liveDeltaMs < 0)) {
          deltaTone = 'pb';
        } else {
          deltaTone = 'behind';
        }
      }
    }

    const pbText = run && run.pbTimeMs !== null ? formatCourseTime(run.pbTimeMs) : '--';
    const curSpd = run ? Math.round(run.currentSpeedUps) : 0;
    const pkSpd = run ? Math.round(run.peakSpeedUps) : 0;
    const speedText = `${curSpd} / ${pkSpd}`;
    const airText = `${run ? Math.round(run.airEfficiencyPct) : 0}%`;

    if (stopwatchText !== this.lastStopwatch) {
      this.lastStopwatch = stopwatchText;
      if (this.stopwatchEl) this.stopwatchEl.textContent = stopwatchText;
    }
    if (deltaText !== this.lastDeltaText) {
      this.lastDeltaText = deltaText;
      if (this.deltaEl) this.deltaEl.textContent = deltaText;
    }
    if (deltaTone !== this.lastDeltaTone) {
      this.lastDeltaTone = deltaTone;
      if (this.deltaEl) {
        this.deltaEl.className = `dp3-ph-delta dp3-ph-delta-${deltaTone}`;
      }
    }
    if (pbText !== this.lastPbText) {
      this.lastPbText = pbText;
      if (this.pbValEl) this.pbValEl.textContent = pbText;
    }
    if (speedText !== this.lastSpeedText) {
      this.lastSpeedText = speedText;
      if (this.speedValEl) this.speedValEl.textContent = speedText;
    }
    if (airText !== this.lastAirText) {
      this.lastAirText = airText;
      if (this.airValEl) this.airValEl.textContent = airText;
    }

    // 4. Jump checkpoint slot pills (5 slots)
    const cps = state.checkpoints ?? [];
    const activeSlot = state.activeCheckpointSlot ?? null;
    this.activeSlot = activeSlot;

    let slotsDigest = `${activeSlot ?? -1}|`;
    for (let s = 0; s < MAX_CHECKPOINTS_PER_MAP; s++) {
      this.savedSlots[s] = false;
    }
    for (let i = 0; i < cps.length; i++) {
      const cp = cps[i];
      if (cp.slot >= 0 && cp.slot < MAX_CHECKPOINTS_PER_MAP) {
        this.savedSlots[cp.slot] = true;
      }
    }
    for (let s = 0; s < MAX_CHECKPOINTS_PER_MAP; s++) {
      slotsDigest += this.savedSlots[s] ? '1' : '0';
    }
    if (slotsDigest !== this.lastSlotsDigest) {
      this.lastSlotsDigest = slotsDigest;
      for (let s = 0; s < this.slotBtns.length; s++) {
        const btn = this.slotBtns[s];
        const saved = this.savedSlots[s];
        const active = activeSlot === s && saved;
        btn.className = active
          ? 'dp3-ph-slot dp3-ph-slot-saved dp3-ph-slot-active'
          : saved
            ? 'dp3-ph-slot dp3-ph-slot-saved'
            : 'dp3-ph-slot';
      }
    }

    // 5. Grenade Arc Preview Toggle & Live Bank-Shot Badge
    const arcOn = state.arcPreviewEnabled !== false;
    const arcBtnText = arcOn ? 'Arc: ON' : 'Arc: OFF';
    if (arcOn !== this.lastArcOn) {
      this.lastArcOn = arcOn;
      if (this.arcToggleBtnEl) {
        this.arcToggleBtnEl.className = arcOn ? 'dp3-ph-btn dp3-ph-arc-btn-on' : 'dp3-ph-btn';
        this.arcToggleBtnEl.setAttribute('aria-pressed', arcOn ? 'true' : 'false');
      }
    }
    if (arcBtnText !== this.lastArcBtnText) {
      this.lastArcBtnText = arcBtnText;
      if (this.arcToggleBtnEl) this.arcToggleBtnEl.textContent = arcBtnText;
    }

    const arcBadge = formatGrenadeArcBadge(arcOn, state.activeArcPreview, this.keyLabels.arc);
    this.lastArcBadge = arcBadge;
    if (arcBadge.text !== this.lastArcBadgeText) {
      this.lastArcBadgeText = arcBadge.text;
      if (this.arcBadgeEl) this.arcBadgeEl.textContent = arcBadge.text;
    }
    if (arcBadge.tone !== this.lastArcBadgeTone) {
      this.lastArcBadgeTone = arcBadge.tone;
      if (this.arcBadgeEl) {
        this.arcBadgeEl.className = `dp3-ph-arc-badge dp3-ph-arc-${arcBadge.tone}`;
      }
    }
  }

  /**
   * Read-only snapshot of all formatted HUD strings/tones (handy for headless tests & diagnostics).
   */
  getFormattedSnapshot(): PracticeHudFormattedSnapshot {
    return {
      visible: this.visible,
      mapLabel: this.lastMapLabel,
      activeCourseId: this.lastSelectedCourseId,
      stopwatchText: this.lastStopwatch,
      deltaText: this.lastDeltaText,
      deltaTone: this.lastDeltaTone,
      pbText: this.lastPbText,
      speedText: this.lastSpeedText,
      airText: this.lastAirText,
      arcButtonText: this.lastArcBtnText || (this.lastArcOn === false ? 'Arc: OFF' : 'Arc: ON'),
      arcOn: this.lastArcOn !== false,
      arcBadge: { ...this.lastArcBadge },
      keyLabels: { ...this.keyLabels },
      savedSlots: [...this.savedSlots],
      activeSlot: this.activeSlot,
    };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (let i = 0; i < this.unbinders.length; i++) {
      this.unbinders[i]();
    }
    this.unbinders.length = 0;
    if (this.rootEl && this.rootEl.parentNode) {
      this.rootEl.parentNode.removeChild(this.rootEl);
    }
    this.rootEl = null;
    this.mapEl = null;
    this.respawnBtnEl = null;
    this.exitBtnEl = null;
    this.courseSelectEl = null;
    this.resetBtnEl = null;
    this.stopwatchEl = null;
    this.deltaEl = null;
    this.pbValEl = null;
    this.speedValEl = null;
    this.airValEl = null;
    this.slotBtns = [];
    this.saveCpBtnEl = null;
    this.loadCpBtnEl = null;
    this.cycleCpBtnEl = null;
    this.clearCpBtnEl = null;
    this.arcToggleBtnEl = null;
    this.arcBadgeEl = null;
  }
}
