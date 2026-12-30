export type LobbyTabId = 'play' | 'maps' | 'replays' | 'settings';

export const LOBBY_TABS: readonly LobbyTabId[] = Object.freeze([
  'play',
  'maps',
  'replays',
  'settings',
]);

/**
 * Contract returned by `GET /api/demos` -> `{ demos: DemoCatalogEntry[], pballMounted: boolean }`.
 */
export interface DemoCatalogEntry {
  id: string;
  filename: string;
  name: string;
  mapName?: string;
  mode?: string;
  sizeBytes: number;
  modifiedIso: string;
  format: 'dm2' | 'dp3demo';
  url: string;
}

export interface ReplaysCallbacks {
  onLoadFile?: (file: File) => void;
  onLoadDemoUrl?: (demo: DemoCatalogEntry) => void;
  onCopyDemoLink?: (demo: DemoCatalogEntry, shareUrl: string) => void;
  onRefreshDemos?: () => void;
}

export type DemoDeepLinkCamera = 'first_person' | 'third_person' | 'free';

export interface DemoDeepLink {
  filename: string;
  url: string;
  startTimeSec?: number;
  cam?: DemoDeepLinkCamera;
}

export type WeaponVisualStyle = 'hero_sota' | 'classic_md3';
export type SettingsSubTab = 'display' | 'controls';
export type ReplaysSubTab = 'demos' | 'matches' | 'leaderboard';

export const REPLAYS_SUB_TABS: readonly ReplaysSubTab[] = Object.freeze([
  'demos',
  'matches',
  'leaderboard',
]);

export const LOBBY_MOBILE_STYLE_ID = 'dp3-lobby-mobile-styles';

export interface LobbyMenuCallbacks {
  onTabChange?: (tab: LobbyTabId) => void;
  onSettingsSubTabChange?: (sub: SettingsSubTab) => void;
  onReplaysSubTabChange?: (sub: ReplaysSubTab) => void;
  onShowMatchDetail?: (matchId: string | null) => void;
  onResumeMatch?: () => void;
  onOpenArmory?: () => void;
  onArmoryFinishChange?: (finishId: string) => void;
  onWeaponStyleChange?: (style: WeaponVisualStyle) => void;
  replays?: ReplaysCallbacks;
}

export function isWeaponVisualStyle(value: unknown): value is WeaponVisualStyle {
  return value === 'hero_sota' || value === 'classic_md3';
}

export function isLobbyTabId(value: unknown): value is LobbyTabId {
  return value === 'play' || value === 'maps' || value === 'replays' || value === 'settings';
}

export function isReplaysSubTab(value: unknown): value is ReplaysSubTab {
  return value === 'demos' || value === 'matches' || value === 'leaderboard';
}

const LOBBY_MOBILE_FALLBACK_CSS = `
@media (max-width: 640px) {
  .lobby-overlay {
    padding: max(8px, env(safe-area-inset-top)) max(8px, env(safe-area-inset-right))
      max(8px, env(safe-area-inset-bottom)) max(8px, env(safe-area-inset-left));
    align-items: flex-start;
    overflow-y: auto;
  }
  .lobby-card {
    width: 100%;
    max-width: 100%;
    max-height: none;
    padding: 14px 12px;
    border-radius: 14px;
    overflow-x: clip;
    box-sizing: border-box;
  }
  .lobby-header {
    gap: 8px;
    margin-bottom: 10px;
  }
  .lobby-brand h1 {
    font-size: 24px;
  }
  .lobby-tabs {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 6px;
  }
  .lobby-tab {
    min-height: 40px;
    padding: 8px 6px;
    font-size: 11px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    touch-action: manipulation;
  }
  .lobby-panel,
  .play-tab-grid,
  .play-hero-col,
  .play-rooms-col,
  .demo-info {
    min-width: 0;
    max-width: 100%;
  }
  .play-secondary-row,
  .play-hero-actions,
  .pause-jump-links,
  .demo-actions,
  .replays-subtabs,
  .settings-subtabs {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .play-secondary-row button,
  .play-hero-actions button,
  .pause-jump-links button,
  .demo-actions button,
  .replays-subtabs button,
  .settings-subtabs button {
    min-height: 40px;
    flex: 1 1 auto;
    touch-action: manipulation;
  }
  .demo-row {
    flex-direction: column;
    align-items: stretch;
    gap: 8px;
  }
}
`;

function ensureLobbyMobileFallbackStyles(): void {
  if (typeof document === 'undefined' || !document.head) return;
  if (typeof document.getElementById === 'function' && document.getElementById(LOBBY_MOBILE_STYLE_ID)) {
    return;
  }
  const style = document.createElement('style');
  style.id = LOBBY_MOBILE_STYLE_ID;
  style.textContent = LOBBY_MOBILE_FALLBACK_CSS;
  const head = document.head as HTMLElement & {
    insertBefore?: (n: Node, ref: Node | null) => Node;
    firstChild?: ChildNode | null;
  };
  if (typeof head.insertBefore === 'function' && head.firstChild) {
    head.insertBefore(style, head.firstChild);
  } else {
    head.appendChild(style);
  }
}

export function isAcceptedDemoFilename(filename: string): boolean {
  const low = filename.trim().toLowerCase();
  return low.endsWith('.dm2') || low.endsWith('.dp3demo');
}

const FEATURED_CLAN_DEMO_RE = /(?:^|[_\-\s])(vs|reel\d*|match|finals|clan)(?:$|[_\-\s\d])/i;
const SAFE_DEMO_DEEP_LINK_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.(?:dm2|dp3demo)$/i;

export function isFeaturedClanDemo(demo: Pick<DemoCatalogEntry, 'filename' | 'name' | 'format'>): boolean {
  if (demo.format !== 'dm2') return false;
  return FEATURED_CLAN_DEMO_RE.test(demo.filename) || FEATURED_CLAN_DEMO_RE.test(demo.name);
}

/**
 * Validates that a `?demo=` / `?watch=` filename is a strict single-segment `.dm2` or `.dp3demo` file
 * with zero path separators or traversal characters.
 */
export function isSafeDemoDeepLinkFilename(filename: string): boolean {
  if (!filename || typeof filename !== 'string') return false;
  const trimmed = filename.trim();
  if (
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    trimmed.includes('\0')
  ) {
    return false;
  }
  return SAFE_DEMO_DEEP_LINK_RE.test(trimmed);
}

export function normalizeDemoDeepLinkCamera(raw: string | null | undefined): DemoDeepLinkCamera | undefined {
  if (!raw) return undefined;
  const low = raw.trim().toLowerCase();
  if (low === 'first' || low === 'first_person' || low === '1p' || low === 'pov') return 'first_person';
  if (low === 'third' || low === 'third_person' || low === '3p' || low === 'chase') return 'third_person';
  if (low === 'free' || low === 'freecam') return 'free';
  return undefined;
}

/**
 * Parses direct shareable replay URLs:
 * `/?demo=reel1_dop_vs_er33t_m1.dm2` (or `?watch=...`), optional `&t=<seconds>` and `&cam=first|third|free`.
 */
export function parseReplayDeepLink(search: string): DemoDeepLink | null {
  if (!search) return null;
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const rawName = params.get('demo') ?? params.get('watch');
  if (!rawName) return null;
  const filename = rawName.trim();
  if (!isSafeDemoDeepLinkFilename(filename)) return null;

  const result: DemoDeepLink = {
    filename,
    url: `/assets/pball/demos/${encodeURIComponent(filename)}`,
  };

  const rawT = params.get('t');
  if (rawT !== null && rawT.trim() !== '') {
    const parsedT = Number(rawT);
    if (Number.isFinite(parsedT) && parsedT >= 0) {
      result.startTimeSec = Math.min(parsedT, 86_400);
    }
  }

  const cam = normalizeDemoDeepLinkCamera(params.get('cam'));
  if (cam) {
    result.cam = cam;
  }

  return result;
}

/**
 * Builds a clean shareable `/?demo=<filename>` link suitable for pasting into Discord.
 */
export function buildReplayShareUrl(
  filename: string,
  baseOriginAndPath?: string,
  opts?: { startTimeSec?: number; cam?: DemoDeepLinkCamera },
): string {
  const clean = filename.trim();
  if (!isSafeDemoDeepLinkFilename(clean)) return '';
  let base = baseOriginAndPath;
  if (base === undefined) {
    if (typeof window !== 'undefined' && window.location) {
      base = `${window.location.origin}${window.location.pathname || '/'}`;
    } else {
      base = '/';
    }
  }
  const normalizedBase = base.replace(/\?.*$/, '').replace(/#.*$/, '') || '/';
  const params = new URLSearchParams();
  params.set('demo', clean);
  if (opts?.startTimeSec !== undefined && Number.isFinite(opts.startTimeSec) && opts.startTimeSec > 0) {
    params.set('t', String(Math.round(opts.startTimeSec)));
  }
  if (opts?.cam) {
    const shortCam = opts.cam === 'first_person' ? 'first' : opts.cam === 'third_person' ? 'third' : 'free';
    params.set('cam', shortCam);
  }
  return `${normalizedBase}?${params.toString()}`;
}

const BRAND_TOKEN_CASING: Readonly<Record<string, string>> = Object.freeze({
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

/**
 * Humanizes classic DP2/DP3 demo filenames and catalog titles using eR33t Gaming house casing
 * (e.g., `reel1_dop_vs_er33t_m1.dm2` -> `dOp vs eR33t · Match 1`).
 */
export function formatDemoDisplayTitle(rawNameOrFilename: string): string {
  const trimmed = typeof rawNameOrFilename === 'string' ? rawNameOrFilename.trim() : '';
  if (!trimmed) return 'Classic Demo';

  const stripped = trimmed.replace(/\.(?:dm2|dp3demo)$/i, '');
  const tokens = stripped.split(/[_\-\s]+/).filter(Boolean);
  if (tokens.length === 0) return trimmed;

  let startIdx = 0;
  let reelLabel = '';
  if (/^reel\d+$/i.test(tokens[0]) && tokens.length > 1) {
    reelLabel = `Reel ${tokens[0].slice(4)}`;
    startIdx = 1;
  }

  let matchSuffix = '';
  const bodyWords: string[] = [];
  for (let i = startIdx; i < tokens.length; i++) {
    const tok = tokens[i];
    const low = tok.toLowerCase();
    const matchNum = /^m(\d+)$/i.exec(tok);
    if (matchNum && i === tokens.length - 1 && bodyWords.length > 0) {
      matchSuffix = `Match ${matchNum[1]}`;
      continue;
    }
    const branded = BRAND_TOKEN_CASING[low];
    if (branded) {
      bodyWords.push(branded);
    } else if (/^\d+$/.test(tok)) {
      bodyWords.push(tok);
    } else {
      bodyWords.push(tok.charAt(0).toUpperCase() + tok.slice(1).toLowerCase());
    }
  }

  const mainTitle = bodyWords.join(' ').trim() || reelLabel || stripped;
  return matchSuffix ? `${mainTitle} · ${matchSuffix}` : mainTitle;
}

export function formatDemoFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Controller for the streamlined 2-click DP3 Web Menu (`Play`, `Maps & Match`, `Replays (.dm2)`, `Settings`),
 * crisp In-Game Pause Mode, and drag-and-drop / server-catalog `.dm2` & `.dp3demo` Replays tab.
 *
 * Headless/Node safe — never throws when `document` is absent.
 */
export class LobbyMenuController {
  private rootEl: HTMLElement | null = null;
  private tabButtons: HTMLButtonElement[] = [];
  private panels = new Map<LobbyTabId, HTMLElement>();
  private pauseQuickBarEl: HTMLElement | null = null;
  private pauseTeamSwitchEl: HTMLElement | null = null;
  private pauseResumeBtnEl: HTMLButtonElement | null = null;
  private playBtnEl: HTMLButtonElement | null = null;
  private replaysPanelEl: HTMLElement | null = null;
  private dropzoneEl: HTMLElement | null = null;
  private fileInputEl: HTMLInputElement | null = null;
  private browseBtnEl: HTMLButtonElement | null = null;
  private refreshBtnEl: HTMLButtonElement | null = null;
  private demoListEl: HTMLElement | null = null;
  private replaysStatusEl: HTMLElement | null = null;
  private armoryOpenBtnEl: HTMLButtonElement | null = null;
  private armoryFinishSelectEl: HTMLSelectElement | null = null;
  private armoryStyleSelectEl: HTMLSelectElement | null = null;
  private settingsSubBtns: HTMLButtonElement[] = [];
  private settingsSubPanels = new Map<SettingsSubTab, HTMLElement>();
  private replaysSubBtns: HTMLButtonElement[] = [];
  private replaysSubPanels = new Map<ReplaysSubTab, HTMLElement>();

  private activeTab: LobbyTabId = 'play';
  private activeSettingsSub: SettingsSubTab = 'display';
  private activeReplaysSub: ReplaysSubTab = 'demos';
  private activeMatchDetailId: string | null = null;
  private inMatch = false;
  private armoryFinish = 'factory_classic';
  private weaponStyle: WeaponVisualStyle = 'hero_sota';
  private callbacks: LobbyMenuCallbacks;
  private replaysCallbacks: ReplaysCallbacks;
  private demos: DemoCatalogEntry[] = [];
  private pballMounted = false;
  private lastDemosDigest = '';
  private demosRefreshedOnce = false;

  private readonly cleanups: (() => void)[] = [];
  private readonly copyResetTimers = new Set<number>();

  constructor(callbacks: LobbyMenuCallbacks = {}) {
    this.callbacks = { ...callbacks };
    this.replaysCallbacks = { ...(callbacks.replays ?? {}) };
  }

  mount(root?: HTMLElement | null): void {
    this.dispose();
    if (typeof document === 'undefined') return;

    const container = root ?? document.getElementById('lobby-overlay');
    if (!container) return;

    ensureLobbyMobileFallbackStyles();
    this.rootEl = container;
    this.tabButtons = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-lobby-tab]'));
    this.panels.clear();

    const panelMap: Record<LobbyTabId, string> = {
      play: 'tab-panel-play',
      maps: 'tab-panel-maps',
      replays: 'replays-tab-panel',
      settings: 'tab-panel-settings',
    };
    for (const tab of LOBBY_TABS) {
      const el = container.querySelector<HTMLElement>(`#${panelMap[tab]}`);
      if (el) this.panels.set(tab, el);
    }

    this.pauseQuickBarEl = container.querySelector<HTMLElement>('#pause-quick-bar');
    this.pauseTeamSwitchEl = container.querySelector<HTMLElement>('#pause-team-switch-bar');
    this.pauseResumeBtnEl = container.querySelector<HTMLButtonElement>('#pause-resume-btn');
    this.playBtnEl = container.querySelector<HTMLButtonElement>('#play-btn');
    this.replaysPanelEl = this.panels.get('replays') ?? null;
    this.dropzoneEl = container.querySelector<HTMLElement>('#replays-dropzone');
    this.fileInputEl = container.querySelector<HTMLInputElement>('#replays-file-input');
    this.browseBtnEl = container.querySelector<HTMLButtonElement>('#replays-browse-btn');
    this.refreshBtnEl = container.querySelector<HTMLButtonElement>('#replays-refresh-btn');
    this.demoListEl = container.querySelector<HTMLElement>('#replays-demo-list');
    this.replaysStatusEl = container.querySelector<HTMLElement>('#replays-status');
    this.armoryOpenBtnEl = container.querySelector<HTMLButtonElement>('#armory-open-bench-btn');
    this.armoryFinishSelectEl = container.querySelector<HTMLSelectElement>('#armory-finish-select');
    this.armoryStyleSelectEl = container.querySelector<HTMLSelectElement>('#armory-style-select');
    this.settingsSubBtns = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-settings-sub]'));
    this.settingsSubPanels.clear();
    const sDisp = container.querySelector<HTMLElement>('#settings-sub-display');
    const sCtrl = container.querySelector<HTMLElement>('#settings-sub-controls');
    if (sDisp) this.settingsSubPanels.set('display', sDisp);
    if (sCtrl) this.settingsSubPanels.set('controls', sCtrl);

    this.replaysSubBtns = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-replays-sub]'));
    this.replaysSubPanels.clear();
    const rDemos = container.querySelector<HTMLElement>('#replays-sub-demos');
    const rMatches = container.querySelector<HTMLElement>('#replays-sub-matches');
    const rLeaderboard = container.querySelector<HTMLElement>('#replays-sub-leaderboard');
    if (rDemos) this.replaysSubPanels.set('demos', rDemos);
    if (rMatches) this.replaysSubPanels.set('matches', rMatches);
    if (rLeaderboard) this.replaysSubPanels.set('leaderboard', rLeaderboard);

    // Bind tab bar buttons + keyboard arrow navigation
    for (let i = 0; i < this.tabButtons.length; i++) {
      const btn = this.tabButtons[i];
      const onClick = () => {
        const raw = btn.dataset.lobbyTab;
        if (isLobbyTabId(raw)) {
          this.setActiveTab(raw);
        }
      };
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
        let nextTab: LobbyTabId;
        if (ev.key === 'Home') {
          nextTab = LOBBY_TABS[0];
        } else if (ev.key === 'End') {
          nextTab = LOBBY_TABS[LOBBY_TABS.length - 1];
        } else {
          const curIdx = LOBBY_TABS.indexOf(this.activeTab);
          const dir = ev.key === 'ArrowRight' ? 1 : -1;
          nextTab = LOBBY_TABS[(curIdx + dir + LOBBY_TABS.length) % LOBBY_TABS.length];
        }
        this.setActiveTab(nextTab);
        const targetBtn = this.tabButtons.find((b) => b.dataset.lobbyTab === nextTab);
        targetBtn?.focus();
      };
      btn.addEventListener('click', onClick);
      btn.addEventListener('keydown', onKeyDown);
      this.cleanups.push(() => {
        btn.removeEventListener('click', onClick);
        btn.removeEventListener('keydown', onKeyDown);
      });
    }

    // Bind pause quick-bar shortcuts (e.g. data-jump-tab="maps", optional data-jump-settings-sub="controls")
    const jumpBtns = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-jump-tab]'));
    for (let i = 0; i < jumpBtns.length; i++) {
      const btn = jumpBtns[i];
      const onJump = () => {
        const raw = btn.dataset.jumpTab;
        if (isLobbyTabId(raw)) {
          this.setActiveTab(raw);
          const sub = btn.dataset.jumpSettingsSub;
          if (raw === 'settings' && (sub === 'display' || sub === 'controls')) {
            this.setSettingsSubTab(sub);
          }
        }
      };
      btn.addEventListener('click', onJump);
      this.cleanups.push(() => btn.removeEventListener('click', onJump));
    }

    // Bind Settings & Replays segmented sub-toggles (click + arrow-key accessibility)
    const settingsSubOrder: readonly SettingsSubTab[] = ['display', 'controls'];
    for (let i = 0; i < this.settingsSubBtns.length; i++) {
      const btn = this.settingsSubBtns[i];
      const onSubClick = () => {
        const raw = btn.dataset.settingsSub;
        if (raw === 'display' || raw === 'controls') {
          this.setSettingsSubTab(raw);
        }
      };
      const onSubKey = (ev: KeyboardEvent) => {
        if (ev.key !== 'ArrowRight' && ev.key !== 'ArrowLeft') return;
        ev.preventDefault();
        const curIdx = settingsSubOrder.indexOf(this.activeSettingsSub);
        const next = settingsSubOrder[(curIdx + (ev.key === 'ArrowRight' ? 1 : -1) + 2) % 2];
        this.setSettingsSubTab(next);
        this.settingsSubBtns.find((b) => b.dataset.settingsSub === next)?.focus();
      };
      btn.addEventListener('click', onSubClick);
      btn.addEventListener('keydown', onSubKey);
      this.cleanups.push(() => {
        btn.removeEventListener('click', onSubClick);
        btn.removeEventListener('keydown', onSubKey);
      });
    }
    const availableReplaysSubs: ReplaysSubTab[] = [];
    for (let i = 0; i < this.replaysSubBtns.length; i++) {
      const raw = this.replaysSubBtns[i].dataset.replaysSub;
      if (isReplaysSubTab(raw) && !availableReplaysSubs.includes(raw)) {
        availableReplaysSubs.push(raw);
      }
    }
    const replaysSubOrder: readonly ReplaysSubTab[] =
      availableReplaysSubs.length > 0 ? availableReplaysSubs : ['demos', 'matches'];
    for (let i = 0; i < this.replaysSubBtns.length; i++) {
      const btn = this.replaysSubBtns[i];
      const onSubClick = () => {
        const raw = btn.dataset.replaysSub;
        if (isReplaysSubTab(raw)) {
          this.setReplaysSubTab(raw);
        }
      };
      const onSubKey = (ev: KeyboardEvent) => {
        if (
          ev.key !== 'ArrowRight' &&
          ev.key !== 'ArrowLeft' &&
          ev.key !== 'Home' &&
          ev.key !== 'End'
        ) {
          return;
        }
        ev.preventDefault();
        const len = replaysSubOrder.length;
        let nextIdx = 0;
        if (ev.key === 'Home') {
          nextIdx = 0;
        } else if (ev.key === 'End') {
          nextIdx = len - 1;
        } else {
          const curIdx = replaysSubOrder.indexOf(this.activeReplaysSub);
          nextIdx = (curIdx + (ev.key === 'ArrowRight' ? 1 : -1) + len) % len;
        }
        const next = replaysSubOrder[nextIdx];
        this.setReplaysSubTab(next);
        this.replaysSubBtns.find((b) => b.dataset.replaysSub === next)?.focus();
      };
      btn.addEventListener('click', onSubClick);
      btn.addEventListener('keydown', onSubKey);
      this.cleanups.push(() => {
        btn.removeEventListener('click', onSubClick);
        btn.removeEventListener('keydown', onSubKey);
      });
    }

    if (this.pauseResumeBtnEl) {
      const onResume = () => {
        if (this.callbacks.onResumeMatch) {
          this.callbacks.onResumeMatch();
        } else {
          this.playBtnEl?.click();
        }
      };
      this.pauseResumeBtnEl.addEventListener('click', onResume);
      this.cleanups.push(() => this.pauseResumeBtnEl?.removeEventListener('click', onResume));
    }

    this.bindReplaysEvents();
    this.bindArmoryEvents(container);
    this.syncTabDom();
    this.syncSubTabsDom();
    this.syncInMatchDom();
    this.syncArmoryDom();
    this.renderServerDemos(true);
  }

  private bindArmoryEvents(container: HTMLElement): void {
    const launchBtns = new Set<HTMLButtonElement>();
    if (this.armoryOpenBtnEl) launchBtns.add(this.armoryOpenBtnEl);
    const extraLaunchers = container.querySelectorAll<HTMLButtonElement>('[data-open-armory]');
    for (let i = 0; i < extraLaunchers.length; i++) {
      launchBtns.add(extraLaunchers[i]);
    }
    for (const btn of launchBtns) {
      const onOpen = () => {
        this.callbacks.onOpenArmory?.();
      };
      btn.addEventListener('click', onOpen);
      this.cleanups.push(() => btn.removeEventListener('click', onOpen));
    }

    if (this.armoryFinishSelectEl) {
      const sel = this.armoryFinishSelectEl;
      if (sel.value) this.armoryFinish = sel.value;
      const onFinishChange = () => {
        const nextFinish = sel.value || 'factory_classic';
        this.armoryFinish = nextFinish;
        this.callbacks.onArmoryFinishChange?.(nextFinish);
      };
      sel.addEventListener('change', onFinishChange);
      this.cleanups.push(() => sel.removeEventListener('change', onFinishChange));
    }

    if (this.armoryStyleSelectEl) {
      const sel = this.armoryStyleSelectEl;
      if (isWeaponVisualStyle(sel.value)) this.weaponStyle = sel.value;
      const onStyleChange = () => {
        const raw = sel.value;
        if (!isWeaponVisualStyle(raw)) return;
        this.weaponStyle = raw;
        this.callbacks.onWeaponStyleChange?.(raw);
      };
      sel.addEventListener('change', onStyleChange);
      this.cleanups.push(() => sel.removeEventListener('change', onStyleChange));
    }
  }

  private bindReplaysEvents(): void {
    const pickFile = (file: File | null | undefined) => {
      if (!file) return;
      if (!isAcceptedDemoFilename(file.name)) {
        this.setReplaysStatus(
          `Unsupported file "${file.name}" — please drop a .dm2 or .dp3demo replay.`,
          'error',
        );
        return;
      }
      this.setReplaysStatus(`Loading ${file.name} (${formatDemoFileSize(file.size)})...`, 'info');
      this.replaysCallbacks.onLoadFile?.(file);
    };

    if (this.browseBtnEl && this.fileInputEl) {
      const onBrowse = () => {
        if (!this.fileInputEl) return;
        this.fileInputEl.value = '';
        this.fileInputEl.click();
      };
      this.browseBtnEl.addEventListener('click', onBrowse);
      this.cleanups.push(() => this.browseBtnEl?.removeEventListener('click', onBrowse));
    }

    if (this.fileInputEl) {
      const onChange = () => {
        pickFile(this.fileInputEl?.files?.[0]);
      };
      this.fileInputEl.addEventListener('change', onChange);
      this.cleanups.push(() => this.fileInputEl?.removeEventListener('change', onChange));
    }

    if (this.dropzoneEl) {
      const dz = this.dropzoneEl;
      const onDragOver = (ev: DragEvent) => {
        ev.preventDefault();
        dz.classList.add('drag-over');
      };
      const onDragLeave = (ev: DragEvent) => {
        ev.preventDefault();
        dz.classList.remove('drag-over');
      };
      const onDrop = (ev: DragEvent) => {
        ev.preventDefault();
        dz.classList.remove('drag-over');
        pickFile(ev.dataTransfer?.files?.[0]);
      };
      const onClick = (ev: MouseEvent) => {
        if (ev.target === this.browseBtnEl) return;
        if (!this.fileInputEl) return;
        this.fileInputEl.value = '';
        this.fileInputEl.click();
      };
      const onKeyDown = (ev: KeyboardEvent) => {
        if (ev.key !== 'Enter' && ev.key !== ' ') return;
        if (ev.target === this.browseBtnEl) return;
        ev.preventDefault();
        if (!this.fileInputEl) return;
        this.fileInputEl.value = '';
        this.fileInputEl.click();
      };
      dz.addEventListener('dragenter', onDragOver);
      dz.addEventListener('dragover', onDragOver);
      dz.addEventListener('dragleave', onDragLeave);
      dz.addEventListener('drop', onDrop);
      dz.addEventListener('click', onClick);
      dz.addEventListener('keydown', onKeyDown);
      this.cleanups.push(() => {
        dz.removeEventListener('dragenter', onDragOver);
        dz.removeEventListener('dragover', onDragOver);
        dz.removeEventListener('dragleave', onDragLeave);
        dz.removeEventListener('drop', onDrop);
        dz.removeEventListener('click', onClick);
        dz.removeEventListener('keydown', onKeyDown);
      });
    }

    if (this.refreshBtnEl) {
      const onRefresh = () => {
        this.demosRefreshedOnce = true;
        this.setReplaysStatus('Scanning server demo library...', 'info');
        this.replaysCallbacks.onRefreshDemos?.();
      };
      this.refreshBtnEl.addEventListener('click', onRefresh);
      this.cleanups.push(() => this.refreshBtnEl?.removeEventListener('click', onRefresh));
    }
  }

  getActiveTab(): LobbyTabId {
    return this.activeTab;
  }

  setActiveTab(tab: LobbyTabId): void {
    if (!isLobbyTabId(tab)) return;
    const changed = this.activeTab !== tab;
    this.activeTab = tab;
    this.syncTabDom();

    if (tab === 'replays' && !this.demosRefreshedOnce) {
      this.demosRefreshedOnce = true;
      this.replaysCallbacks.onRefreshDemos?.();
    }
    if (changed) {
      this.callbacks.onTabChange?.(tab);
    }
  }

  getSettingsSubTab(): SettingsSubTab {
    return this.activeSettingsSub;
  }

  setSettingsSubTab(sub: SettingsSubTab): void {
    if (sub !== 'display' && sub !== 'controls') return;
    const changed = this.activeSettingsSub !== sub;
    this.activeSettingsSub = sub;
    this.syncSubTabsDom();
    if (changed) {
      this.callbacks.onSettingsSubTabChange?.(sub);
    }
  }

  getReplaysSubTab(): ReplaysSubTab {
    return this.activeReplaysSub;
  }

  setReplaysSubTab(sub: ReplaysSubTab): void {
    if (!isReplaysSubTab(sub)) return;
    const changed = this.activeReplaysSub !== sub;
    this.activeReplaysSub = sub;
    this.syncSubTabsDom();
    if (changed) {
      this.callbacks.onReplaysSubTabChange?.(sub);
    }
  }

  /**
   * Opens the Replays -> Recent Matches & Heatmaps view, ready for `?match=<id>` deep-link detail display.
   */
  showMatchDetailTab(matchId?: string | null): void {
    this.activeMatchDetailId = typeof matchId === 'string' && matchId.trim() ? matchId.trim() : null;
    this.setActiveTab('replays');
    this.setReplaysSubTab('matches');
    this.callbacks.onShowMatchDetail?.(this.activeMatchDetailId);
  }

  /** Opens the Replays -> Arena Leaderboard sub-tab cleanly. */
  showLeaderboardTab(): void {
    this.setActiveTab('replays');
    this.setReplaysSubTab('leaderboard');
  }

  getActiveMatchDetailId(): string | null {
    return this.activeMatchDetailId;
  }

  isInMatch(): boolean {
    return this.inMatch;
  }

  setInMatch(inMatch: boolean): void {
    this.inMatch = Boolean(inMatch);
    this.syncInMatchDom();
  }

  setCallbacks(callbacks: Partial<LobbyMenuCallbacks>): void {
    this.callbacks = { ...this.callbacks, ...callbacks };
    if (callbacks.replays) {
      this.replaysCallbacks = { ...this.replaysCallbacks, ...callbacks.replays };
    }
  }

  setReplaysCallbacks(callbacks: ReplaysCallbacks): void {
    this.replaysCallbacks = { ...this.replaysCallbacks, ...callbacks };
  }

  setServerDemos(demos: readonly DemoCatalogEntry[], pballMounted = true): void {
    this.demos = demos.slice();
    this.pballMounted = Boolean(pballMounted);
    this.renderServerDemos(false);
  }

  getServerDemos(): readonly DemoCatalogEntry[] {
    return this.demos;
  }

  getReplaysMountRoot(): HTMLElement | null {
    return this.replaysPanelEl;
  }

  getPauseTeamSwitchRoot(): HTMLElement | null {
    return this.pauseTeamSwitchEl;
  }

  getArmoryBenchMountRoot(): HTMLElement | null {
    if (typeof document === 'undefined') return null;
    return document.getElementById('armory-bench-root');
  }

  setArmoryOptions(finishId: string, style: WeaponVisualStyle): void {
    if (typeof finishId === 'string' && finishId.trim()) {
      this.armoryFinish = finishId.trim();
    }
    if (isWeaponVisualStyle(style)) {
      this.weaponStyle = style;
    }
    this.syncArmoryDom();
  }

  getArmoryOptions(): { finishId: string; style: WeaponVisualStyle } {
    return {
      finishId: this.armoryFinish,
      style: this.weaponStyle,
    };
  }

  setReplaysStatus(text: string, tone: 'info' | 'ok' | 'warn' | 'error' = 'info'): void {
    if (!this.replaysStatusEl) return;
    this.replaysStatusEl.textContent = text;
    this.replaysStatusEl.dataset.tone = tone;
  }

  private syncTabDom(): void {
    for (let i = 0; i < this.tabButtons.length; i++) {
      const btn = this.tabButtons[i];
      const active = btn.dataset.lobbyTab === this.activeTab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
      btn.tabIndex = active ? 0 : -1;
    }
    for (const [id, panel] of this.panels.entries()) {
      const active = id === this.activeTab;
      panel.classList.toggle('hidden', !active);
      panel.setAttribute('aria-hidden', active ? 'false' : 'true');
    }
  }

  private syncSubTabsDom(): void {
    for (let i = 0; i < this.settingsSubBtns.length; i++) {
      const btn = this.settingsSubBtns[i];
      const active = btn.dataset.settingsSub === this.activeSettingsSub;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
      btn.tabIndex = active ? 0 : -1;
    }
    for (const [id, panel] of this.settingsSubPanels.entries()) {
      panel.classList.toggle('hidden', id !== this.activeSettingsSub);
    }

    for (let i = 0; i < this.replaysSubBtns.length; i++) {
      const btn = this.replaysSubBtns[i];
      const active = btn.dataset.replaysSub === this.activeReplaysSub;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
      btn.tabIndex = active ? 0 : -1;
    }
    for (const [id, panel] of this.replaysSubPanels.entries()) {
      panel.classList.toggle('hidden', id !== this.activeReplaysSub);
    }
  }

  private syncInMatchDom(): void {
    if (this.rootEl) {
      this.rootEl.classList.toggle('in-match-pause', this.inMatch);
    }
    if (this.pauseQuickBarEl) {
      this.pauseQuickBarEl.classList.toggle('hidden', !this.inMatch);
    }
  }

  private syncArmoryDom(): void {
    if (this.armoryFinishSelectEl && this.armoryFinishSelectEl.value !== this.armoryFinish) {
      this.armoryFinishSelectEl.value = this.armoryFinish;
    }
    if (this.armoryStyleSelectEl && this.armoryStyleSelectEl.value !== this.weaponStyle) {
      this.armoryStyleSelectEl.value = this.weaponStyle;
    }
  }

  private renderServerDemos(force: boolean): void {
    if (!this.demoListEl) return;

    let digest = `${this.pballMounted ? '1' : '0'}|`;
    for (let i = 0; i < this.demos.length; i++) {
      const d = this.demos[i];
      digest += `${d.id}:${d.filename}:${d.sizeBytes}:${d.format}|`;
    }
    if (!force && digest === this.lastDemosDigest) return;
    this.lastDemosDigest = digest;
    this.clearCopyResetTimers();

    this.demoListEl.textContent = '';

    if (this.demos.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'room-empty';
      empty.textContent = this.pballMounted
        ? 'No server demos found yet. Drop a .dm2 or .dp3demo file above to watch immediately!'
        : 'Drop any classic DP2 .dm2 or .dp3demo file above to watch in the Replay Studio.';
      this.demoListEl.appendChild(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    for (let i = 0; i < this.demos.length; i++) {
      const demo = this.demos[i];
      const featured = isFeaturedClanDemo(demo);
      const row = document.createElement('div');
      row.className = featured ? 'demo-row featured-match' : 'demo-row';

      const info = document.createElement('div');
      info.className = 'demo-info';

      const titleLine = document.createElement('div');
      titleLine.className = 'demo-name';
      const badge = document.createElement('span');
      badge.className = `demo-format-badge fmt-${demo.format}`;
      badge.textContent = demo.format === 'dm2' ? 'DM2' : 'DP3';
      titleLine.appendChild(badge);
      if (featured) {
        const classicBadge = document.createElement('span');
        classicBadge.className = 'demo-classic-badge';
        classicBadge.textContent = 'Classic';
        titleLine.appendChild(classicBadge);
      }
      const nameSpan = document.createElement('span');
      nameSpan.textContent = formatDemoDisplayTitle(demo.name || demo.filename);
      titleLine.appendChild(nameSpan);

      const metaLine = document.createElement('div');
      metaLine.className = 'demo-sub';
      if (demo.mapName) {
        const mapBadge = document.createElement('span');
        mapBadge.className = 'demo-map-badge';
        mapBadge.textContent = demo.mapName;
        metaLine.appendChild(mapBadge);
      }
      const parts: string[] = [];
      if (demo.mode) parts.push(demo.mode.toUpperCase());
      parts.push(formatDemoFileSize(demo.sizeBytes));
      if (demo.filename && demo.filename !== demo.name) {
        parts.push(demo.filename);
      }
      const metaText = document.createElement('span');
      metaText.textContent = parts.join(' · ');
      metaLine.appendChild(metaText);

      info.appendChild(titleLine);
      info.appendChild(metaLine);

      const actions = document.createElement('div');
      actions.className = 'demo-actions';

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn-secondary demo-copy-btn';
      copyBtn.textContent = 'Copy Link';
      copyBtn.addEventListener('click', () => {
        const shareUrl = buildReplayShareUrl(demo.filename);
        if (!shareUrl) return;
        this.replaysCallbacks.onCopyDemoLink?.(demo, shareUrl);
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          void navigator.clipboard.writeText(shareUrl).catch(() => {});
        }
        copyBtn.textContent = 'Copied!';
        copyBtn.classList.add('copied');
        this.setReplaysStatus(`Copied direct replay link: ${shareUrl}`, 'ok');
        if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
          const tid = window.setTimeout(() => {
            this.copyResetTimers.delete(tid);
            copyBtn.textContent = 'Copy Link';
            copyBtn.classList.remove('copied');
          }, 1800);
          this.copyResetTimers.add(tid);
        }
      });

      const watchBtn = document.createElement('button');
      watchBtn.type = 'button';
      watchBtn.className = 'btn-secondary demo-watch-btn';
      watchBtn.textContent = 'Watch';
      watchBtn.addEventListener('click', () => {
        this.setReplaysStatus(`Loading ${formatDemoDisplayTitle(demo.name || demo.filename)}...`, 'info');
        this.replaysCallbacks.onLoadDemoUrl?.(demo);
      });

      actions.appendChild(copyBtn);
      actions.appendChild(watchBtn);

      row.appendChild(info);
      row.appendChild(actions);
      frag.appendChild(row);
    }

    this.demoListEl.appendChild(frag);
    this.setReplaysStatus(
      `${this.demos.length} replay${this.demos.length === 1 ? '' : 's'} available`,
      'ok',
    );
  }

  private clearCopyResetTimers(): void {
    if (typeof window !== 'undefined' && typeof window.clearTimeout === 'function') {
      for (const tid of this.copyResetTimers) {
        window.clearTimeout(tid);
      }
    }
    this.copyResetTimers.clear();
  }

  dispose(): void {
    this.clearCopyResetTimers();
    for (let i = 0; i < this.cleanups.length; i++) {
      this.cleanups[i]();
    }
    this.cleanups.length = 0;
    this.tabButtons = [];
    this.panels.clear();
    this.rootEl = null;
    this.pauseQuickBarEl = null;
    this.pauseTeamSwitchEl = null;
    this.pauseResumeBtnEl = null;
    this.playBtnEl = null;
    this.replaysPanelEl = null;
    this.dropzoneEl = null;
    this.fileInputEl = null;
    this.browseBtnEl = null;
    this.refreshBtnEl = null;
    this.demoListEl = null;
    this.replaysStatusEl = null;
    this.armoryOpenBtnEl = null;
    this.armoryFinishSelectEl = null;
    this.armoryStyleSelectEl = null;
    this.settingsSubBtns = [];
    this.settingsSubPanels.clear();
    this.replaysSubBtns = [];
    this.replaysSubPanels.clear();
    this.lastDemosDigest = '';
  }
}
