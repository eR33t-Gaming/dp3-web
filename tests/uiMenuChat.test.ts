import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three/webgpu';
import { describe, expect, it, vi } from 'vitest';
import type { ChatMessageEvent, WorldSnapshot } from '@dp3/sim';
import { KeybindStore } from '../apps/client/src/console/keybindStore.js';
import { displayPlayerName, displayRoomName, feedPlayerName } from '../apps/client/src/ui/hud/presentation.js';
import {
  DEFAULT_CHAT_FADE_MS,
  DEFAULT_CHAT_MAX_LENGTH,
  DEFAULT_CHAT_MAX_VISIBLE,
  LOBBY_TABS,
  MVP_WEIGHTS,
  SCOREBOARD_TEAM_CSS,
  ChatHudController,
  Dp2HudWidgets,
  LobbyMenuController,
  ScoreboardHudController,
  computeChatLineOpacity,
  computeCo2IndicatorState,
  computeMatchBoxscore,
  computePlayerMvpScore,
  computeTeamAliveCounts,
  countCo2Spares,
  formatCo2TierLabel,
  formatDemoFileSize,
  formatMatchClock,
  formatPreRoundCountdown,
  buildReplayShareUrl,
  isAcceptedDemoFilename,
  isFeaturedClanDemo,
  isLobbyTabId,
  isProtocolChatMessage,
  isSafeDemoDeepLinkFilename,
  parseReplayDeepLink,
  partitionScoreboardPlayers,
  protocolEventToChatMessage,
  renderPostMatchBoxscore,
  renderTeamSwitchBar,
  resolveActiveTeamCount,
  resolveChatTeamColorCss,
  sanitizeChatText,
  toJoinTeamTarget,
  type DemoCatalogEntry,
  type ScoreboardInput,
  type TeamSwitchChoice,
} from '../apps/client/src/ui/index.js';
import {
  MAX_OBJECTIVE_POOL,
  ObjectiveHud,
  resolveObjectiveTeamColor,
} from '../apps/client/src/visuals/objectiveHud.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const CLIENT_DIR = path.join(REPO_ROOT, 'apps', 'client');
const UI_DIR = path.join(CLIENT_DIR, 'src', 'ui');
const CONSOLE_DIR = path.join(CLIENT_DIR, 'src', 'console');
const INDEX_HTML_PATH = path.join(CLIENT_DIR, 'index.html');
const STYLE_CSS_PATH = path.join(CLIENT_DIR, 'src', 'style.css');

// ============================================================================
// LIGHTWEIGHT FAKE DOM HARNESS (ZERO BROWSER / ZERO JSDOM DEPENDENCY)
// ============================================================================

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
  readonly style: Record<string, string> & { setProperty: (k: string, v: string) => void };
  readonly dataset: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  parentNode: FakeElement | null = null;
  private _textContent = '';
  value = '';
  title = '';
  type = '';
  disabled = false;
  tabIndex = 0;
  maxLength = 0;
  autocomplete = '';
  spellcheck = false;
  focused = false;
  files: File[] | null = null;
  private readonly listeners = new Map<string, ((ev: unknown) => void)[]>();

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
    const styleObj: Record<string, string> & { setProperty: (k: string, v: string) => void } = {
      setProperty(k: string, v: string) {
        styleObj[k] = v;
      },
    };
    this.style = styleObj;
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

  get firstChild(): FakeElement | null {
    return this.children[0] ?? null;
  }

  get textContent(): string {
    if (this.children.length === 0) return this._textContent;
    return this._textContent + this.children.map((c) => c.textContent).join('');
  }

  set textContent(val: string) {
    this._textContent = val;
    this.children.length = 0;
  }

  appendChild(child: FakeElement): FakeElement {
    if (child.tagName === '#DOCUMENT-FRAGMENT') {
      for (const grand of child.children.splice(0)) {
        this.appendChild(grand);
      }
      return child;
    }
    if (child.parentElement) {
      child.parentElement.removeChild(child);
    }
    child.parentElement = this;
    child.parentNode = this;
    this.children.push(child);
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

  click(): void {
    if (this.disabled) return;
    this.dispatchEvent('click');
  }

  focus(): void {
    this.focused = true;
  }

  blur(): void {
    this.focused = false;
  }

  private matchesSimpleSelector(selector: string): boolean {
    if (selector.startsWith('#')) return this.id === selector.slice(1);
    if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
    if (selector.startsWith('[') && selector.endsWith(']')) {
      const attr = selector.slice(1, -1);
      if (attr.startsWith('data-')) {
        const camel = attr
          .slice(5)
          .replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
        return camel in this.dataset || this.attributes.has(attr);
      }
      return this.attributes.has(attr);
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

function withFakeDocument<T>(fn: (doc: { body: FakeElement; head: FakeElement; register: (el: FakeElement) => FakeElement }) => T): T {
  const prevDoc = (globalThis as { document?: unknown }).document;
  const head = new FakeElement('head');
  const body = new FakeElement('body');
  const byId = new Map<string, FakeElement>();

  const register = (el: FakeElement): FakeElement => {
    if (el.id) byId.set(el.id, el);
    return el;
  };

  const fakeDoc = {
    head,
    body,
    createElement: (tag: string) => new FakeElement(tag),
    createDocumentFragment: () => new FakeElement('#document-fragment'),
    getElementById: (id: string) => {
      const direct = byId.get(id);
      if (direct) return direct;
      return body.querySelector(`#${id}`) ?? head.querySelector(`#${id}`);
    },
    querySelector: (sel: string) => body.querySelector(sel) ?? head.querySelector(sel),
    querySelectorAll: (sel: string) => body.querySelectorAll(sel),
  };

  (globalThis as { document?: unknown }).document = fakeDoc;
  try {
    return fn({ body, head, register });
  } finally {
    if (prevDoc === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      (globalThis as { document?: unknown }).document = prevDoc;
    }
  }
}

// ============================================================================
// 1. STREAMLINED 2-CLICK WEB MENU (index.html, style.css, lobbyMenu.ts)
// ============================================================================

describe('Wave 2 Phase 1: Streamlined 2-Click Web Menu (index.html, style.css & lobbyMenu.ts)', () => {
  it('preserves ALL legacy main.ts & round6Gameplay.test.ts DOM IDs and adds all Wave 2 UI hooks', () => {
    const html = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
    const css = fs.readFileSync(STYLE_CSS_PATH, 'utf8');

    const legacyRequiredTokens = [
      'id="play-btn"',
      'id="player-name"',
      'id="map-select"',
      'id="mode-group"',
      'data-mode="ctf"',
      'data-mode="elim"',
      'data-mode="duel"',
      'data-mode="instagib"',
      'id="mode-select"',
      'id="lagcomp-select"',
      'id="physics-select"',
      'id="ruleset-select"',
      'id="preset-group"',
      'id="sens-slider"',
      'id="sens-val"',
      'id="fov-slider"',
      'id="fov-val"',
      'id="vol-slider"',
      'id="vol-val"',
      'id="camera-feel-select"',
      'id="speed-fov-toggle"',
      'id="dynamic-ch-toggle"',
      'id="invite-banner"',
      'id="invite-text"',
      'id="clear-invite-btn"',
      'id="switch-map-btn"',
      'id="spectate-btn"',
      'id="new-room-btn"',
      'id="copy-link-btn"',
      'id="status-line"',
      'id="rooms-list"',
      'id="gpu-pill"',
      'id="lobby-cam-badge"',
      'id="lobby-cam-label"',
      'id="spectate-banner"',
      'id="smoke-val"',
      'id="intermission-vote-overlay"',
      'id="callvote-banner"',
      'id="sb-title"',
      'id="sb-meta"',
      'id="sb-t1-head"',
      'id="sb-t1-rows"',
      'id="sb-t2-head"',
      'id="sb-t2-rows"',
      'id="t1-label"',
      'id="t1-score"',
      'id="t2-label"',
      'id="t2-score"',
      'id="mode-badge"',
    ];
    for (const token of legacyRequiredTokens) {
      expect(html, `index.html must preserve ${token}`).toContain(token);
    }

    const wave2RequiredTokens = [
      'role="tablist"',
      'data-lobby-tab="play"',
      'data-lobby-tab="maps"',
      'data-lobby-tab="replays"',
      'data-lobby-tab="settings"',
      'id="pause-quick-bar"',
      'id="pause-resume-btn"',
      'id="pause-team-switch-bar"',
      'id="advanced-rules-accordion"',
      'id="advanced-camera-accordion"',
      'id="replays-tab-panel"',
      'id="replays-dropzone"',
      'id="replays-file-input"',
      'id="replays-demo-list"',
      'id="replays-status"',
      'id="t3-group"',
      'id="t3-label"',
      'id="t3-score"',
      'id="t4-group"',
      'id="t4-label"',
      'id="t4-score"',
      'id="match-clock"',
      'id="alive-counters"',
      'id="team-goggle-badge"',
      'id="preround-countdown"',
      'id="co2-spares"',
      'id="co2-no-air"',
      'id="sb-t3-col"',
      'id="sb-t4-col"',
      'id="sb-spectators"',
      'id="sb-team-switch-bar"',
      'id="postmatch-boxscore"',
    ];
    for (const token of wave2RequiredTokens) {
      expect(html, `index.html must contain Wave 2 hook ${token}`).toContain(token);
    }

    // Screen 1 declutter: zero 5-pill tech wall, jargon collapsed inside <details> without `open`, #gpu-pill inside Settings tab!
    expect(html).not.toContain('class="tech-pills"');
    expect(html).toMatch(/<details\s+id="advanced-rules-accordion"[^>]*>/);
    expect(html).not.toMatch(/<details\s+id="advanced-rules-accordion"[^>]*\bopen\b/);
    expect(html).toMatch(/<details\s+id="advanced-camera-accordion"[^>]*>/);
    expect(html).not.toMatch(/<details\s+id="advanced-camera-accordion"[^>]*\bopen\b/);

    const playPanelStart = html.indexOf('id="tab-panel-play"');
    const mapsPanelStart = html.indexOf('id="tab-panel-maps"');
    const settingsPanelStart = html.indexOf('id="tab-panel-settings"');
    const playPanelSlice = html.slice(playPanelStart, mapsPanelStart);
    const settingsPanelSlice = html.slice(settingsPanelStart);
    expect(playPanelSlice).toContain('id="play-btn"');
    expect(playPanelSlice).toContain('id="player-name"');
    expect(playPanelSlice).toContain('id="rooms-list"');
    expect(playPanelSlice).not.toContain('id="lagcomp-select"');
    expect(playPanelSlice).not.toContain('id="camera-feel-select"');
    expect(playPanelSlice).not.toContain('id="gpu-pill"');
    expect(settingsPanelSlice).toContain('id="gpu-pill"');

    // Inclusive 60Hz-360Hz preset labels & opt-in hidden frametime graph
    expect(html).toContain('id="frametime-wrap" class="frametime-wrap hidden"');
    expect(settingsPanelSlice).toContain('Low (Max FPS)');
    expect(settingsPanelSlice).toContain('Balanced (Esports)');
    expect(settingsPanelSlice).toContain('Ultra');

    // Classic DP2 Flag Waypoints selector defaults to Off (Classic DP2) inside Settings
    expect(settingsPanelSlice).toContain('id="hud-waypoints-select"');
    expect(settingsPanelSlice).toContain('<option value="off" selected>Off (Classic DP2)</option>');
    expect(settingsPanelSlice).toContain('<option value="minimal">Minimal (Icon Only)</option>');
    expect(settingsPanelSlice).toContain('<option value="full">');

    // Round-7 QA polish: `.controls-hint` includes [Y/U] Chat and auto-hides when replay bar is open
    expect(html).toContain('Y/U');
    expect(css).toContain('dp3-replay-active');
    expect(css).toContain('#dp3-replay-bar');
    expect(css).toContain('.controls-hint');
  });

  it('operates 4 tabs, In-Game Pause Mode, and Replays (.dm2/.dp3demo) catalog API cleanly', () => {
    expect(LOBBY_TABS).toEqual(['play', 'maps', 'replays', 'settings']);
    expect(isLobbyTabId('play')).toBe(true);
    expect(isLobbyTabId('replays')).toBe(true);
    expect(isLobbyTabId('invalid')).toBe(false);

    expect(isAcceptedDemoFilename('finals_pbcup.dm2')).toBe(true);
    expect(isAcceptedDemoFilename('HIGHLIGHT.DP3DEMO')).toBe(true);
    expect(isAcceptedDemoFilename('notes.txt')).toBe(false);
    expect(formatDemoFileSize(0)).toBe('0 B');
    expect(formatDemoFileSize(512)).toBe('512 B');
    expect(formatDemoFileSize(2048)).toBe('2.0 KB');
    expect(formatDemoFileSize(2 * 1024 * 1024)).toBe('2.00 MB');

    withFakeDocument(({ body }) => {
      const overlay = new FakeElement('div');
      overlay.id = 'lobby-overlay';
      body.appendChild(overlay);

      const tabIds = ['play', 'maps', 'replays', 'settings'] as const;
      const panelIds = {
        play: 'tab-panel-play',
        maps: 'tab-panel-maps',
        replays: 'replays-tab-panel',
        settings: 'tab-panel-settings',
      } as const;

      const tabButtons: Record<string, FakeElement> = {};
      const panels: Record<string, FakeElement> = {};
      for (const tab of tabIds) {
        const btn = new FakeElement('button');
        btn.dataset.lobbyTab = tab;
        btn.setAttribute('data-lobby-tab', tab);
        overlay.appendChild(btn);
        tabButtons[tab] = btn;

        const panel = new FakeElement('section');
        panel.id = panelIds[tab];
        overlay.appendChild(panel);
        panels[tab] = panel;
      }

      const pauseBar = new FakeElement('div');
      pauseBar.id = 'pause-quick-bar';
      pauseBar.classList.add('hidden');
      const pauseResumeBtn = new FakeElement('button');
      pauseResumeBtn.id = 'pause-resume-btn';
      const pauseTeamBar = new FakeElement('div');
      pauseTeamBar.id = 'pause-team-switch-bar';
      const jumpSettingsBtn = new FakeElement('button');
      jumpSettingsBtn.dataset.jumpTab = 'settings';
      jumpSettingsBtn.setAttribute('data-jump-tab', 'settings');
      pauseBar.appendChild(pauseResumeBtn);
      pauseBar.appendChild(pauseTeamBar);
      pauseBar.appendChild(jumpSettingsBtn);
      overlay.appendChild(pauseBar);

      const dropzone = new FakeElement('div');
      dropzone.id = 'replays-dropzone';
      const fileInput = new FakeElement('input');
      fileInput.id = 'replays-file-input';
      const browseBtn = new FakeElement('button');
      browseBtn.id = 'replays-browse-btn';
      const refreshBtn = new FakeElement('button');
      refreshBtn.id = 'replays-refresh-btn';
      const demoList = new FakeElement('div');
      demoList.id = 'replays-demo-list';
      const replaysStatus = new FakeElement('div');
      replaysStatus.id = 'replays-status';
      panels.replays.appendChild(dropzone);
      panels.replays.appendChild(fileInput);
      panels.replays.appendChild(browseBtn);
      panels.replays.appendChild(refreshBtn);
      panels.replays.appendChild(demoList);
      panels.replays.appendChild(replaysStatus);

      const onTabChange = vi.fn();
      const onResumeMatch = vi.fn();
      const onRefreshDemos = vi.fn();
      const onLoadDemoUrl = vi.fn();
      const onCopyDemoLink = vi.fn();
      const onLoadFile = vi.fn();

      const menu = new LobbyMenuController({ onTabChange, onResumeMatch });
      menu.setReplaysCallbacks({ onRefreshDemos, onLoadDemoUrl, onCopyDemoLink, onLoadFile });
      menu.mount(overlay as unknown as HTMLElement);

      expect(menu.getActiveTab()).toBe('play');
      expect(panels.play.classList.contains('hidden')).toBe(false);
      expect(panels.replays.classList.contains('hidden')).toBe(true);
      expect(menu.getReplaysMountRoot()).toBe(panels.replays);
      expect(menu.getPauseTeamSwitchRoot()).toBe(pauseTeamBar);

      // In-Game Pause Mode reveals #pause-quick-bar & wires Resume + jump tabs
      expect(menu.isInMatch()).toBe(false);
      menu.setInMatch(true);
      expect(menu.isInMatch()).toBe(true);
      expect(pauseBar.classList.contains('hidden')).toBe(false);
      pauseResumeBtn.click();
      expect(onResumeMatch).toHaveBeenCalledTimes(1);

      jumpSettingsBtn.click();
      expect(menu.getActiveTab()).toBe('settings');
      expect(onTabChange).toHaveBeenLastCalledWith('settings');

      // Opening Replays tab lazily triggers onRefreshDemos once
      tabButtons.replays.click();
      expect(menu.getActiveTab()).toBe('replays');
      expect(onRefreshDemos).toHaveBeenCalledTimes(1);

      // Populate server demos (Team 4 GET /api/demos contract) and trigger Watch + Copy Link clicks
      const sampleDemos: DemoCatalogEntry[] = [
        {
          id: 'dm2_1',
          filename: 'reel1_dop_vs_er33t_m1.dm2',
          name: 'reel1_dop_vs_er33t_m1',
          mapName: 'pbcup',
          mode: 'ctf',
          sizeBytes: 384_000,
          modifiedIso: '2026-12-28T00:00:00Z',
          format: 'dm2',
          url: '/assets/pball/demos/reel1_dop_vs_er33t_m1.dm2',
        },
        {
          id: 'dp3_2',
          filename: 'castle1_clutch.dp3demo',
          name: 'Castle1 Clutch',
          mapName: 'castle1',
          mode: 'ctf',
          sizeBytes: 96_000,
          modifiedIso: '2026-12-28T01:00:00Z',
          format: 'dp3demo',
          url: '/assets/pball/demos/castle1_clutch.dp3demo',
        },
      ];
      expect(isFeaturedClanDemo(sampleDemos[0])).toBe(true);
      expect(isFeaturedClanDemo(sampleDemos[1])).toBe(false);
      expect(isSafeDemoDeepLinkFilename('reel1_dop_vs_er33t_m1.dm2')).toBe(true);
      expect(isSafeDemoDeepLinkFilename('../secret.dm2')).toBe(false);
      expect(isSafeDemoDeepLinkFilename('sub/demo.dm2')).toBe(false);
      expect(isSafeDemoDeepLinkFilename('readme.txt')).toBe(false);

      expect(parseReplayDeepLink('?demo=reel1_dop_vs_er33t_m1.dm2&t=30&cam=third')).toEqual({
        filename: 'reel1_dop_vs_er33t_m1.dm2',
        url: '/assets/pball/demos/reel1_dop_vs_er33t_m1.dm2',
        startTimeSec: 30,
        cam: 'third_person',
      });
      expect(parseReplayDeepLink('?watch=reel2_dop_vs_er33t_m2.dm2&cam=free')).toEqual({
        filename: 'reel2_dop_vs_er33t_m2.dm2',
        url: '/assets/pball/demos/reel2_dop_vs_er33t_m2.dm2',
        cam: 'free',
      });
      expect(parseReplayDeepLink('?demo=../evil.dm2')).toBeNull();
      expect(
        buildReplayShareUrl('reel1_dop_vs_er33t_m1.dm2', 'https://play.er33t.com/', {
          startTimeSec: 30,
          cam: 'third_person',
        }),
      ).toBe('https://play.er33t.com/?demo=reel1_dop_vs_er33t_m1.dm2&t=30&cam=third');

      menu.setServerDemos(sampleDemos, true);
      expect(menu.getServerDemos().length).toBe(2);
      const rows = demoList.querySelectorAll('.demo-row');
      expect(rows[0].classList.contains('featured-match')).toBe(true);
      expect(rows[1].classList.contains('featured-match')).toBe(false);
      expect(rows[0].querySelector('.demo-map-badge')?.textContent).toBe('pbcup');

      const copyBtns = demoList.querySelectorAll('.demo-copy-btn');
      expect(copyBtns.length).toBe(2);
      copyBtns[0].click();
      expect(onCopyDemoLink).toHaveBeenCalledWith(
        sampleDemos[0],
        expect.stringContaining('?demo=reel1_dop_vs_er33t_m1.dm2'),
      );

      const watchBtns = demoList.querySelectorAll('.demo-watch-btn');
      expect(watchBtns.length).toBe(2);
      watchBtns[0].click();
      expect(onLoadDemoUrl).toHaveBeenCalledWith(sampleDemos[0]);

      // Drop valid .dm2 vs rejected .txt file
      const validFile = { name: 'match.dm2', size: 12345 } as unknown as File;
      dropzone.dispatchEvent('drop', { dataTransfer: { files: [validFile] } });
      expect(onLoadFile).toHaveBeenCalledWith(validFile);

      const badFile = { name: 'readme.txt', size: 42 } as unknown as File;
      dropzone.dispatchEvent('drop', { dataTransfer: { files: [badFile] } });
      expect(onLoadFile).toHaveBeenCalledTimes(1);
      expect(replaysStatus.dataset.tone).toBe('error');

      menu.dispose();
    });
  });
});

// ============================================================================
// 2. PURE DP2 TEXT CHAT ([Y] ALL / [U] TEAM — chatHud.ts)
// ============================================================================

describe('Wave 2 Phase 1: Pure DP2 Text Chat (chatHud.ts)', () => {
  it('sanitizes text, computes 8s smooth fade with typing reveal, and converts protocol ChatMessageEvent', () => {
    expect(DEFAULT_CHAT_MAX_VISIBLE).toBe(6);
    expect(DEFAULT_CHAT_FADE_MS).toBe(8000);
    expect(DEFAULT_CHAT_MAX_LENGTH).toBe(160);

    expect(sanitizeChatText('  hello\x00\x07\n\tworld   ')).toBe('hello world');
    expect(sanitizeChatText('a'.repeat(220), 160).length).toBe(160);
    expect(sanitizeChatText('   \r\n\t  ')).toBe('');

    // Opacity curve: holds 1.0 up to 80% (6400ms), smoothly decays to 0.0 at 8000ms, stays 1.0 when typing
    expect(computeChatLineOpacity(0, 8000, false)).toBe(1.0);
    expect(computeChatLineOpacity(6400, 8000, false)).toBe(1.0);
    const midFade = computeChatLineOpacity(7200, 8000, false);
    expect(midFade).toBeGreaterThan(0.2);
    expect(midFade).toBeLessThan(0.8);
    expect(computeChatLineOpacity(8000, 8000, false)).toBe(0.0);
    expect(computeChatLineOpacity(15000, 8000, true)).toBe(1.0);

    // Team color resolution across teams 0..4 and named colors
    expect(resolveChatTeamColorCss(1, 'red')).toBe('#ff4f5e');
    expect(resolveChatTeamColorCss(2, 'blue')).toBe('#3ea6ff');
    expect(resolveChatTeamColorCss(3, 'yellow')).toBe('#ffd24c');
    expect(resolveChatTeamColorCss(4, 'purple')).toBe('#b86bff');
    expect(resolveChatTeamColorCss(0, 'neutral')).toBe('#cbd5e1');

    // Team 1 protocol ChatMessageEvent adaptation
    const wireEv: ChatMessageEvent = {
      id: 42,
      senderId: 'p_1',
      senderName: 'Blitz',
      team: 3,
      teamColor: 'yellow',
      scope: 'team',
      text: 'mid lane clear',
      timeMs: 12000,
    };
    expect(isProtocolChatMessage(wireEv)).toBe(true);
    const adapted = protocolEventToChatMessage(wireEv);
    expect(adapted.id).toBe(42);
    expect(adapted.senderTeam).toBe(3);
    expect(adapted.teamColor).toBe('yellow');
    expect(adapted.scope).toBe('team');
    expect(adapted.timestampMs).toBe(12000);
  });

  it('handles [Y]/[U] prompts, suppresses gameplay keys while typing, caps 6 lines, fades after 8s, stays XSS-safe with 0 idle DOM work', () => {
    let nowMs = 10_000;
    const onSend = vi.fn();
    const onTypingChange = vi.fn();

    withFakeDocument(({ body }) => {
      const chat = new ChatHudController({
        onSend,
        onTypingChange,
        now: () => nowMs,
      });
      const root = chat.mount(body as unknown as HTMLElement);
      expect(root).not.toBeNull();
      expect(chat.isTyping()).toBe(false);

      // Strictly 0 idle DOM renders when feed is empty
      const initialRenders = chat.getDomRenderCount();
      for (let i = 0; i < 60; i++) {
        expect(chat.update(nowMs + i * 16)).toBe(false);
      }
      expect(chat.getDomRenderCount()).toBe(initialRenders);

      // Ignore [Y]/[U] when focused inside another editable input or with Ctrl modifier
      expect(
        chat.handleKeyDown({ code: 'KeyY', target: { tagName: 'INPUT' } as unknown as EventTarget }),
      ).toBe(false);
      expect(chat.handleKeyDown({ code: 'KeyY', ctrlKey: true })).toBe(false);
      expect(chat.isTyping()).toBe(false);

      // [Y] opens All chat, swallows WASD/Space while typing, Enter submits & closes
      const preventY = vi.fn();
      expect(chat.handleKeyDown({ code: 'KeyY', preventDefault: preventY })).toBe(true);
      expect(preventY).toHaveBeenCalledTimes(1);
      expect(chat.isTyping()).toBe(true);
      expect(chat.getInputScope()).toBe('all');
      expect(onTypingChange).toHaveBeenLastCalledWith(true);

      // Movement & fire keys strictly swallowed while typing
      expect(chat.handleKeyDown({ code: 'KeyW' })).toBe(true);
      expect(chat.handleKeyDown({ code: 'Space' })).toBe(true);
      expect(chat.handleKeyDown({ code: 'KeyG' })).toBe(true);

      chat.setDraftText('  nice shot!  ');
      expect(chat.handleKeyDown({ code: 'Enter' })).toBe(true);
      expect(onSend).toHaveBeenCalledWith('all', 'nice shot!');
      expect(chat.isTyping()).toBe(false);
      expect(onTypingChange).toHaveBeenLastCalledWith(false);

      // [U] opens Team chat, Escape cancels cleanly without sending
      expect(chat.handleKeyDown({ code: 'KeyU' })).toBe(true);
      expect(chat.getInputScope()).toBe('team');
      chat.setDraftText('cancel me');
      expect(chat.handleKeyDown({ code: 'Escape' })).toBe(true);
      expect(chat.isTyping()).toBe(false);
      expect(onSend).toHaveBeenCalledTimes(1);

      // Push 9 messages (including wire ChatMessageEvent + duplicate id + XSS payload)
      for (let i = 1; i <= 8; i++) {
        expect(
          chat.pushProtocolMessage({
            id: i,
            senderId: `p_${i}`,
            senderName: `Runner${i}`,
            team: ((i % 4) + 1) as 1 | 2 | 3 | 4,
            teamColor: (['red', 'blue', 'yellow', 'purple'] as const)[i % 4],
            scope: i % 2 === 0 ? 'team' : 'all',
            text: i === 8 ? '<img src=x onerror=alert(1)> gg' : `msg #${i}`,
            timeMs: nowMs + i * 100,
          }),
        ).toBe(true);
      }
      // Duplicate positive id is ignored
      expect(
        chat.pushMessage({
          id: 8,
          scope: 'all',
          senderName: 'Dup',
          senderTeam: 1,
          text: 'duplicate',
          timestampMs: nowMs + 900,
        }),
      ).toBe(false);

      // Strictly capped at 6 visible lines, newest at bottom, raw XSS text rendered safely via textContent
      const visible = chat.getVisibleMessages(nowMs + 900);
      expect(visible.length).toBe(6);
      expect(visible[0].message.id).toBe(3);
      expect(visible[5].message.id).toBe(8);
      expect(visible[5].message.text).toBe('<img src=x onerror=alert(1)> gg');

      // Advance past 8s fade window -> all lines fade out and idle update does 0 work!
      nowMs += 12_000;
      expect(chat.getVisibleMessages(nowMs).length).toBe(0);
      chat.update(nowMs);
      const afterFadeRenders = chat.getDomRenderCount();
      for (let i = 0; i < 30; i++) {
        expect(chat.update(nowMs + i * 16)).toBe(false);
      }
      expect(chat.getDomRenderCount()).toBe(afterFadeRenders);

      // Opening chat input reveals recent 6 messages at full opacity even after fade!
      chat.openInput('all');
      const revealed = chat.getVisibleMessages(nowMs);
      expect(revealed.length).toBe(6);
      expect(revealed.every((r) => r.opacity === 1.0)).toBe(true);

      chat.dispose();
    });
  });
});

// ============================================================================
// 3. 2/4-TEAM SCOREBOARD, TEAM SWITCH & POST-MATCH BOXSCORE + 4-TEAM OBJECTIVE HUD
// ============================================================================

describe('Wave 2 Phase 1: 2/4-Team Scoreboard, Team Switch, Post-Match Boxscore & 4-Team ObjectiveHud', () => {
  it('partitions 2/4-team rosters + spectators, maps join_team targets, and computes MVP/Boxscore accurately', () => {
    expect(SCOREBOARD_TEAM_CSS.yellow).toBe('#ffd24c');
    expect(MVP_WEIGHTS).toEqual({ capture: 5, return: 3, kill: 2, death: -0.5 });

    expect(toJoinTeamTarget(1)).toBe(1);
    expect(toJoinTeamTarget(4)).toBe(4);
    expect(toJoinTeamTarget('auto')).toBe('auto');
    expect(toJoinTeamTarget('spectate')).toBe(0);

    const fourTeamInput: ScoreboardInput = {
      mapName: 'midnight2',
      mapTitle: 'Midnight 4-Team',
      mode: 'ctf',
      activeTeamCount: 4,
      scores: { 1: 4, 2: 2, 3: 5, 4: 1 },
      teamColors: { 1: 'red', 2: 'blue', 3: 'yellow', 4: 'purple' },
      localPlayerId: 'p3',
      players: [
        { id: 'p1', name: 'RedLead', team: 1, alive: true, kills: 10, deaths: 4, captures: 1, returns: 2, streak: 3, bestStreak: 4, pingMs: 18 },
        { id: 'p2', name: 'BlueBot', team: 2, isBot: true, alive: false, kills: 6, deaths: 7, captures: 0, returns: 1, streak: 0, bestStreak: 2, pingMs: 0 },
        { id: 'p3', name: 'YellowCap', team: 3, alive: true, kills: 8, deaths: 2, captures: 3, returns: 2, streak: 5, bestStreak: 6, carryingFlagId: 'flag_1', pingMs: 12 },
        { id: 'p4', name: 'PurpleAce', team: 4, alive: true, kills: 14, deaths: 3, captures: 0, returns: 0, streak: 2, bestStreak: 5, pingMs: 22 },
        { id: 'spec1', name: 'ObserverOne', team: 0, isSpectator: true, spectateMode: 'free', kills: 0, deaths: 0, captures: 0, pingMs: 31 },
      ],
    };

    expect(resolveActiveTeamCount(fourTeamInput)).toBe(4);
    const part = partitionScoreboardPlayers(fourTeamInput);
    expect(part.activeTeamCount).toBe(4);
    expect(part.teams[1].length).toBe(1);
    expect(part.teams[2].length).toBe(1);
    expect(part.teams[3].length).toBe(1);
    expect(part.teams[4].length).toBe(1);
    expect(part.spectators.map((s) => s.id)).toEqual(['spec1']);
    expect(part.humanCount).toBe(4);
    expect(part.botCount).toBe(1);

    // Exact MVP math: YellowCap = 3*5 + 2*3 + 8*2 - 2*0.5 = 15 + 6 + 16 - 1 = 36
    expect(computePlayerMvpScore(fourTeamInput.players[2])).toBe(36);

    const box = computeMatchBoxscore(fourTeamInput);
    expect(box.activeTeamCount).toBe(4);
    expect(box.winningTeams).toEqual([3]);
    expect(box.isDraw).toBe(false);
    expect(box.mvp?.playerId).toBe('p3');
    expect(box.topFragger?.playerId).toBe('p4');
    expect(box.topFlagRunner?.playerId).toBe('p3');
    expect(box.bestStreak?.playerId).toBe('p3');
    expect(box.bestStreak?.value).toBe(6);

    // Authoritative WorldSnapshot.mvpId overrides computed fallback
    const authBox = computeMatchBoxscore({ ...fourTeamInput, mvpId: 'p1' });
    expect(authBox.mvp?.playerId).toBe('p1');
  });

  it('only abbreviates generated names for confirmed bots, including ambiguous feed entries', () => {
    const bot = { team: 1, name: '[BOT] BunkerRat', isBot: true };
    const human = { ...bot, isBot: false };
    expect(displayPlayerName(bot.name, true)).toBe('BunkerRat');
    expect(displayPlayerName(human.name, false)).toBe(human.name);
    expect(displayPlayerName('[eR33t]Blitz', true)).toBe('[eR33t]Blitz');
    expect(feedPlayerName(bot.name, 1, [bot])).toBe('BunkerRat');
    expect(feedPlayerName(bot.name, 2, [bot])).toBe(bot.name);
    expect(feedPlayerName(bot.name, 1, [bot, human])).toBe(bot.name);
  });

  it('keeps invite codes off the match HUD while preserving public room names', () => {
    expect(displayRoomName('room-7')).toBe('room-7');
    expect(displayRoomName('scrim-team-practice')).toBe('Private scrim');
    expect(displayRoomName('  SCRIM-team-practice ')).toBe('Private scrim');
  });

  it('keeps scoreboard cells stable across time and latency changes, including after a team count switch', () => {
    withFakeDocument(({ body }) => {
      const sb = new FakeElement('div');
      sb.id = 'scoreboard';
      body.appendChild(sb);
      const add = (id: string): FakeElement => {
        const child = new FakeElement('div');
        child.id = id;
        sb.appendChild(child);
        return child;
      };
      const clock = add('sb-clock');
      const room = add('sb-room');
      const redHead = add('sb-t1-head');
      const red = add('sb-t1-rows');
      const purple = add('sb-t4-rows');
      const hud = new ScoreboardHudController();
      const me = { id: 'me', name: '[BOT] Human', team: 1 as const, alive: true, kills: 2, deaths: 0, captures: 1, pingMs: 25 };
      const bot = { ...me, id: 'p4', name: '[BOT] Bandit', isBot: true, team: 4 as const, alive: false };
      const input: ScoreboardInput = {
        mapName: 'castle1', scores: { 1: 2, 2: 0, 3: 1, 4: 0 },
        teamColors: { 1: 'red', 2: 'blue', 3: 'yellow', 4: 'purple' },
        activeTeamCount: 4, players: [me, bot], localPlayerId: 'me',
        matchTimeRemainingMs: 31_000, roomId: 'scrim-testing',
      };
      expect(hud.update(input)).toBe(true);
      expect(room.textContent).toBe('Private scrim');
      const row = red.querySelector('.sb-player-row')!;
      expect(row.querySelector('.sb-player-name')?.textContent).toBe(me.name);
      expect(row.querySelector('.sb-you')).not.toBeNull();
      expect(purple.querySelector('.sb-player-name')?.textContent).toBe('Bandit');
      expect(purple.querySelector('.is-out')).not.toBeNull();
      const next = { ...input, matchTimeRemainingMs: 30_000 };
      expect(hud.update(next)).toBe(true);
      expect(clock.textContent).toBe('00:30');
      expect(clock.classList.contains('urgent')).toBe(true);
      expect(hud.getRenderCount()).toBe(1);
      const score = redHead.querySelector('.sb-score');
      const name = row.querySelector('.sb-player-name');
      hud.update({ ...next, players: [{ ...me, pingMs: 42 }, bot] });
      expect(red.querySelector('.sb-player-row')).toBe(row);
      expect(row.querySelector('.sb-player-name')).toBe(name);
      expect(row.querySelector('.sb-col-ping')?.textContent).toBe('42ms');
      hud.update({ ...next, followedPlayerId: bot.id, scores: { ...input.scores, 1: 3 } });
      expect(redHead.querySelector('.sb-score')).toBe(score);
      expect(score?.textContent).toBe('3');
      expect(purple.querySelector('.is-followed')).not.toBeNull();
      hud.resetDirty();
      hud.update({ ...next, activeTeamCount: 2, players: [me], matchTimeRemainingMs: undefined });
      expect(purple.children.length).toBe(0);
      expect(clock.classList.contains('hidden')).toBe(true);
      hud.update(input);
      expect(purple.querySelector('.sb-player-name')?.textContent).toBe('Bandit');
      expect(purple.querySelector('.is-followed')).toBeNull();
    });
  });

  it('shows actual bindings for equipment and chat, even with a spare tank and no air', () => {
    withFakeDocument(({ body }) => {
      const el = (cmd: string) => {
        const label = new FakeElement('span');
        label.dataset.hudBind = cmd;
        body.appendChild(label);
        return label;
      };
      const grenade = el('+grenade');
      const chat = el('messagemode|messagemode2');
      const gear = new FakeElement('div');
      gear.id = 'gear-drop-hint';
      body.appendChild(gear);
      const root = body as unknown as HTMLElement;
      const hud = new Dp2HudWidgets();
      hud.mount(root);
      const keys = new KeybindStore({ storage: null });
      hud.syncKeyHints(root, keys);
      expect(chat.textContent).toBe('Y/U');
      expect(grenade.textContent).toBe('G');
      keys.unbind('g');
      keys.unbind('y');
      keys.unbind('n');
      keys.bind('mouse4', '+grenade');
      keys.bind('p', 'emptyco2');
      hud.syncKeyHints(root, keys);
      expect(grenade.textContent).toBe(keys.formatKeyLabel('mouse4'));
      expect(chat.textContent).toBe('U');
      hud.updateCo2Indicator(0, 2);
      expect(gear.textContent).toContain('Press P to swap');
      keys.unbind('p');
      hud.syncKeyHints(root, keys);
      hud.updateCo2Indicator(0, 2);
      expect(gear.textContent).not.toContain('Press');
      hud.updateCo2Indicator(100, 2);
      expect(gear.textContent).not.toContain('N CO₂');
      hud.dispose();
    });
  });

  it('renders 2/4-team scoreboard, team-switch bar, and post-match boxscore with strict dirty-check', () => {
    withFakeDocument(({ body }) => {
      const sb = new FakeElement('div');
      sb.id = 'scoreboard';
      sb.classList.add('hidden');
      const title = new FakeElement('h2');
      title.id = 'sb-title';
      const meta = new FakeElement('div');
      meta.id = 'sb-meta';
      const cols = new FakeElement('div');
      cols.id = 'sb-columns';
      cols.className = 'sb-columns';
      const teamCols: Record<number, FakeElement> = {};
      const teamHeads: Record<number, FakeElement> = {};
      const teamRows: Record<number, FakeElement> = {};
      for (const t of [1, 2, 3, 4]) {
        const c = new FakeElement('div');
        c.id = `sb-t${t}-col`;
        const h = new FakeElement('div');
        h.id = `sb-t${t}-head`;
        const r = new FakeElement('div');
        r.id = `sb-t${t}-rows`;
        c.appendChild(h);
        c.appendChild(r);
        cols.appendChild(c);
        teamCols[t] = c;
        teamHeads[t] = h;
        teamRows[t] = r;
      }
      const spectators = new FakeElement('div');
      spectators.id = 'sb-spectators';
      const sbSwitchBar = new FakeElement('div');
      sbSwitchBar.id = 'sb-team-switch-bar';
      const pauseSwitchBar = new FakeElement('div');
      pauseSwitchBar.id = 'pause-team-switch-bar';
      const postmatchEl = new FakeElement('div');
      postmatchEl.id = 'postmatch-boxscore';

      sb.appendChild(title);
      sb.appendChild(meta);
      sb.appendChild(cols);
      sb.appendChild(spectators);
      sb.appendChild(sbSwitchBar);
      body.appendChild(sb);
      body.appendChild(pauseSwitchBar);
      body.appendChild(postmatchEl);

      const selected: TeamSwitchChoice[] = [];
      const hud = new ScoreboardHudController({
        onSelectTeam: (c) => selected.push(c),
      });

      const input: ScoreboardInput = {
        mapName: 'castle1',
        mapTitle: 'Castle Four',
        mode: 'ctf',
        activeTeamCount: 4,
        scores: { 1: 3, 2: 1, 3: 2, 4: 0 },
        teamColors: { 1: 'red', 2: 'blue', 3: 'yellow', 4: 'purple' },
        localPlayerId: 'me',
        players: [
          { id: 'me', name: 'Blitz', team: 1, alive: true, kills: 7, deaths: 1, captures: 2, returns: 1, streak: 4, carryingFlagId: 'f2', pingMs: 9 },
          { id: 'p2', name: 'BlueCap', team: 2, alive: true, kills: 3, deaths: 4, captures: 1, pingMs: 14 },
          { id: 'p3', name: 'GoldRunner', team: 3, alive: false, kills: 5, deaths: 2, captures: 2, pingMs: 18 },
          { id: 'p4', name: 'Violet', team: 4, isBot: true, alive: true, kills: 2, deaths: 5, captures: 0, pingMs: 0 },
          { id: 'obs', name: 'RefCam', team: 0, isSpectator: true, kills: 0, deaths: 0, captures: 0, pingMs: 25 },
        ],
      };

      // Hidden by default -> update caches input with strictly 0 DOM renders!
      expect(hud.update(input)).toBe(false);
      expect(hud.getRenderCount()).toBe(0);

      // Showing scoreboard immediately flushes cached input -> renders 4-team grid, ⚑ carrier badge, spectators strip, and 6 team-switch buttons
      hud.setVisible(true);
      expect(hud.getRenderCount()).toBe(1);
      expect(cols.classList.contains('sb-four-team')).toBe(true);
      expect(teamCols[3].classList.contains('hidden')).toBe(false);
      expect(teamCols[4].classList.contains('hidden')).toBe(false);
      expect(teamRows[1].textContent).toContain('Blitz');
      expect(spectators.classList.contains('hidden')).toBe(false);
      expect(spectators.textContent).toContain('RefCam');

      // Identical second update -> dirty-checked 0 DOM thrash; mutated score -> re-renders once!
      expect(hud.update(input)).toBe(false);
      expect(hud.getRenderCount()).toBe(1);
      expect(hud.update({ ...input, scores: { ...input.scores, 1: 4 } })).toBe(true);
      expect(hud.getRenderCount()).toBe(2);

      // Team-switch bar buttons fire exact TeamSwitchChoice in both scoreboard & pause bar
      const sbBtns = sbSwitchBar.querySelectorAll('button');
      expect(sbBtns.length).toBe(6);
      sbBtns[2].click(); // Team 3 (yellow)
      sbBtns[4].click(); // Auto
      sbBtns[5].click(); // Spectate
      expect(selected).toEqual([3, 'auto', 'spectate']);

      renderTeamSwitchBar(pauseSwitchBar as unknown as HTMLElement, {
        activeTeamCount: 2,
        teamColors: { 1: 'purple', 2: 'blue' },
        onSelectTeam: (c) => selected.push(c),
      });
      const pauseBtns = pauseSwitchBar.querySelectorAll('button');
      expect(pauseBtns.length).toBe(4); // 2 teams + Auto + Spectate
      pauseBtns[1].click();
      expect(selected[selected.length - 1]).toBe(2);

      // Post-match boxscore renders MVP + standings cleanly
      const box = hud.updatePostMatchBoxscore(input);
      expect(box).not.toBeNull();
      expect(postmatchEl.classList.contains('hidden')).toBe(false);
      expect(postmatchEl.textContent).toContain('Blitz');

      renderPostMatchBoxscore(postmatchEl as unknown as HTMLElement, null);
      expect(postmatchEl.classList.contains('hidden')).toBe(true);

      hud.dispose();
    });
  });

  it('upgrades ObjectiveHud to 4-team CTF (MAX_OBJECTIVE_POOL = 8) with correct DEFEND vs CAPTURE labels', () => {
    expect(MAX_OBJECTIVE_POOL).toBe(8);
    const tc4 = { 1: 'red', 2: 'blue', 3: 'yellow', 4: 'purple' } as const;
    expect(resolveObjectiveTeamColor(1, tc4)).toBe('red');
    expect(resolveObjectiveTeamColor(3, tc4)).toBe('yellow');
    expect(resolveObjectiveTeamColor(4, tc4)).toBe('purple');

    const hud = new ObjectiveHud();
    const cam = new THREE.PerspectiveCamera(90, 16 / 9, 0.1, 200);
    cam.position.set(0, 1.5, 0);
    cam.lookAt(0, 1.5, -20);
    cam.updateMatrixWorld(true);
    cam.updateProjectionMatrix();

    const snap = {
      teamColors: tc4,
      players: [
        { id: 'me_t3', team: 3 as const, alive: true, origin: [0, 0, 48] as [number, number, number], ducked: false },
      ],
      flags: [
        { id: 'f1', team: 1 as const, origin: [320, 640, 48] as [number, number, number], state: 'home' as const, carrierId: null },
        { id: 'f2', team: 2 as const, origin: [-320, 640, 48] as [number, number, number], state: 'home' as const, carrierId: null },
        { id: 'f3', team: 3 as const, origin: [0, 512, 48] as [number, number, number], state: 'home' as const, carrierId: null },
        { id: 'f4', team: 4 as const, origin: [180, 640, 48] as [number, number, number], state: 'dropped' as const, carrierId: null },
      ],
    } as unknown as WorldSnapshot;

    // Classic DP2 default: ObjectiveHud starts in 'off' mode with 0 floating overlays
    expect(hud.getMode()).toBe('off');
    hud.update(cam, snap, 'me_t3', tc4, 1920, 1080);
    expect(hud.getProjections().filter((p) => p.visible).length).toBe(0);

    // Opt-in 'full' mode renders all 4-team CTF labels cleanly
    hud.setMode('full');
    hud.update(cam, snap, 'me_t3', tc4, 1920, 1080);
    const results = hud.getProjections().filter((p) => p.visible);
    expect(results.length).toBe(4);
    const byId = new Map(results.map((r) => [r.id, r]));
    expect(byId.get('f3')?.label).toBe('DEFEND');
    expect(byId.get('f1')?.label).toBe('CAPTURE');
    expect(byId.get('f2')?.label).toBe('CAPTURE');
    expect(byId.get('f4')?.label).toBe('DROPPED');
    hud.unmount();
  });
});

// ============================================================================
// 4. MISSING ORIGINAL-DP2 HUD ESSENTIALS (dp2HudWidgets.ts)
// ============================================================================

describe('Wave 2 Phase 1: Original-DP2 HUD Essentials (dp2HudWidgets.ts)', () => {
  it('formats MM:SS clock, 2/4-team alive counters, pre-round countdown, CO2 tiers, spares, and NO AIR/SWAPPING alerts', () => {
    expect(formatMatchClock(600_000)).toBe('10:00');
    expect(formatMatchClock(61_001)).toBe('01:02');
    expect(formatMatchClock(1_000)).toBe('00:01');
    expect(formatMatchClock(0)).toBe('00:00');
    expect(formatMatchClock(-500)).toBe('00:00');

    expect(formatPreRoundCountdown(3000)).toBe('3');
    expect(formatPreRoundCountdown(300)).toBe('1');
    expect(formatPreRoundCountdown(0, true)).toBe('Break!');
    expect(formatPreRoundCountdown(0)).toBe('');

    expect(formatCo2TierLabel('12g')).toBe('12g');
    expect(formatCo2TierLabel('7oz')).toBe('7oz');
    expect(formatCo2TierLabel('12oz')).toBe('12oz');
    expect(formatCo2TierLabel('20oz')).toBe('20oz');
    expect(formatCo2TierLabel(20)).toBe('20oz');
    expect(formatCo2TierLabel(null)).toBe('12oz');

    expect(countCo2Spares(2)).toBe(2);
    expect(countCo2Spares({ g12: 1, oz7: 0, oz12: 2, oz20: 1 })).toBe(4);

    // Full air, low air, NO AIR, and active bottle swap
    const full = computeCo2IndicatorState(100, { g12: 0, oz7: 0, oz12: 2, oz20: 0 }, '12oz');
    expect(full.noAir).toBe(false);
    expect(full.lowAir).toBe(false);
    expect(full.spareCount).toBe(2);
    expect(full.tierLabel).toBe('12oz');

    const low = computeCo2IndicatorState(15, 1, '20oz');
    expect(low.lowAir).toBe(true);
    expect(low.noAir).toBe(false);

    const empty = computeCo2IndicatorState(0, 1, '7oz', { noAir: true });
    expect(empty.noAir).toBe(true);
    expect(empty.lowAir).toBe(false);

    const swapping = computeCo2IndicatorState(0, 1, '12oz', { noAir: true, co2SwappingMs: 900 });
    expect(swapping.swapping).toBe(true);
    expect(swapping.swappingMs).toBe(900);

    // 2-team & 4-team alive counts (excluding spectators & honoring authoritative aliveCounts)
    const twoTeamAlive = computeTeamAliveCounts(
      [
        { team: 1, alive: true },
        { team: 1, alive: false },
        { team: 2, alive: true },
        { team: 2, alive: true },
        { team: 1, alive: true, isSpectator: true },
      ],
      { 1: 'purple', 2: 'blue' },
      2,
    );
    expect(twoTeamAlive).toEqual([
      { team: 1, color: 'purple', alive: 1, total: 2 },
      { team: 2, color: 'blue', alive: 2, total: 2 },
    ]);

    const fourTeamAlive = computeTeamAliveCounts(
      [
        { team: 1, alive: true },
        { team: 3, alive: true },
        { team: 4, alive: false },
      ],
      { 1: 'red', 2: 'blue', 3: 'yellow', 4: 'purple' },
      4,
      { 1: 3, 2: 2, 3: 4, 4: 1 },
    );
    expect(fourTeamAlive.map((t) => t.alive)).toEqual([3, 2, 4, 1]);
    expect(fourTeamAlive.map((t) => t.color)).toEqual(['red', 'blue', 'yellow', 'purple']);
  });

  it('syncs 4-team score-pill, clock, alive counters, Team Goggle badge, NO AIR alert, and replay-bar body class', () => {
    withFakeDocument(({ body }) => {
      const hudRoot = new FakeElement('div');
      hudRoot.id = 'hud';
      const scorePill = new FakeElement('div');
      scorePill.id = 'score-pill';
      for (const t of [1, 2, 3, 4]) {
        const g = new FakeElement('span');
        g.id = `t${t}-group`;
        if (t >= 3) g.classList.add('hidden');
        const l = new FakeElement('span');
        l.id = `t${t}-label`;
        const s = new FakeElement('strong');
        s.id = `t${t}-score`;
        g.appendChild(l);
        g.appendChild(s);
        scorePill.appendChild(g);
      }
      const matchClock = new FakeElement('span');
      matchClock.id = 'match-clock';
      const aliveCounters = new FakeElement('div');
      aliveCounters.id = 'alive-counters';
      const goggleBadge = new FakeElement('div');
      goggleBadge.id = 'team-goggle-badge';
      goggleBadge.classList.add('hidden');
      const goggleLabel = new FakeElement('span');
      goggleLabel.id = 'team-goggle-label';
      goggleBadge.appendChild(goggleLabel);
      const preRound = new FakeElement('div');
      preRound.id = 'preround-countdown';
      preRound.classList.add('hidden');
      const co2Stat = new FakeElement('div');
      co2Stat.id = 'co2-stat';
      const co2NoAir = new FakeElement('span');
      co2NoAir.id = 'co2-no-air';
      co2NoAir.classList.add('hidden');
      const co2Spares = new FakeElement('div');
      co2Spares.id = 'co2-spares';
      const gearHint = new FakeElement('div');
      gearHint.id = 'gear-drop-hint';

      hudRoot.appendChild(scorePill);
      hudRoot.appendChild(matchClock);
      hudRoot.appendChild(aliveCounters);
      hudRoot.appendChild(goggleBadge);
      hudRoot.appendChild(preRound);
      hudRoot.appendChild(co2Stat);
      hudRoot.appendChild(co2NoAir);
      hudRoot.appendChild(co2Spares);
      hudRoot.appendChild(gearHint);
      body.appendChild(hudRoot);

      const widgets = new Dp2HudWidgets();
      widgets.mount(hudRoot as unknown as HTMLElement);

      widgets.updateFromSnapshot(
        {
          activeTeamCount: 4,
          scores: { 1: 4, 2: 3, 3: 2, 4: 1 },
          teamColors: { 1: 'red', 2: 'blue', 3: 'yellow', 4: 'purple' },
          aliveCounts: { 1: 4, 2: 3, 3: 2, 4: 1 },
          matchTimeRemainingMs: 25_000,
          roundCountdownMs: 2600,
          players: [],
        },
        {
          team: 3,
          co2Percent: 0,
          co2Size: '12oz',
          co2Spares: { g12: 0, oz7: 0, oz12: 2, oz20: 0 },
          noAir: true,
        },
      );

      expect(scorePill.classList.contains('four-team')).toBe(true);
      expect(hudRoot.querySelector('#t3-group')?.classList.contains('hidden')).toBe(false);
      expect(hudRoot.querySelector('#t4-group')?.classList.contains('hidden')).toBe(false);
      expect(hudRoot.querySelector('#t3-label')?.textContent).toBe('YELLOW');
      expect(hudRoot.querySelector('#t4-score')?.textContent).toBe('1');
      expect(matchClock.textContent).toBe('00:25');
      expect(matchClock.classList.contains('urgent')).toBe(true);
      expect(goggleBadge.classList.contains('hidden')).toBe(false);
      expect(goggleLabel.textContent).toBe('YELLOW');
      expect(preRound.textContent).toBe('3');
      expect(co2Stat.classList.contains('co2-empty-alert')).toBe(true);
      expect(co2NoAir.classList.contains('hidden')).toBe(false);
      expect(co2NoAir.textContent).toBe('NO AIR');
      expect(co2Spares.textContent).toContain('12oz · ×2');

      // Replay-bar active toggle sets body.dp3-replay-active to auto-hide .controls-hint
      widgets.setReplayBarActive(true);
      expect(body.classList.contains('dp3-replay-active')).toBe(true);
      widgets.setReplayBarActive(false);
      expect(body.classList.contains('dp3-replay-active')).toBe(false);

      widgets.dispose();
    });
  });
});

// ============================================================================
// 5. OPEN-SOURCE REPO HYGIENE & XSS / WEBGPU SAFETY GUARDRAILS
// ============================================================================

describe('Wave 2 Phase 1: Public Open-Source Hygiene, XSS & WebGPU Safety Guardrails', () => {
  it('delivers all 5 ui/ modules via barrel with 0 personal paths, 0 bare "three" imports, and 0 HTML injection sinks', () => {
    const expectedUiFiles = [
      'lobbyMenu.ts',
      'dp2HudWidgets.ts',
      'chatHud.ts',
      'scoreboardHud.ts',
      'index.ts',
    ];
    for (const f of expectedUiFiles) {
      expect(fs.existsSync(path.join(UI_DIR, f)), `missing apps/client/src/ui/${f}`).toBe(true);
    }

    const auditedFiles = [
      INDEX_HTML_PATH,
      STYLE_CSS_PATH,
      ...expectedUiFiles.map((f) => path.join(UI_DIR, f)),
      ...fs
        .readdirSync(CONSOLE_DIR, { withFileTypes: true })
        .filter((d) => d.isFile() && d.name.endsWith('.ts'))
        .map((d) => path.join(CONSOLE_DIR, d.name)),
      path.join(CLIENT_DIR, 'src', 'visuals', 'objectiveHud.ts'),
      path.join(REPO_ROOT, 'tests', 'uiMenuChat.test.ts'),
      path.join(REPO_ROOT, 'tests', 'console.test.ts'),
    ];

    const personalPathRe = /[A-Za-z]:\\Users\\[A-Za-z0-9._-]+|(?<![A-Za-z0-9_])\/(?:Users|home)\/[A-Za-z0-9._-]+/i;
    const bareThreeRe = /(?:import|export)\s+[^'"]*from\s+['"]three['"]/;
    const htmlSinkRe = /\.(?:innerHTML|outerHTML)\s*=|insertAdjacentHTML\s*\(/;

    const personalPathViolations: string[] = [];
    const bareThreeViolations: string[] = [];
    const xssSinkViolations: string[] = [];

    for (const file of auditedFiles) {
      const src = fs.readFileSync(file, 'utf8');
      const rel = path.relative(REPO_ROOT, file);
      if (personalPathRe.test(src)) personalPathViolations.push(rel);
      if (file.endsWith('.ts') && bareThreeRe.test(src)) bareThreeViolations.push(rel);
      if (file.startsWith(UI_DIR) && htmlSinkRe.test(src)) xssSinkViolations.push(rel);
    }

    expect(personalPathViolations).toEqual([]);
    expect(bareThreeViolations).toEqual([]);
    expect(xssSinkViolations).toEqual([]);
  });

  it('verifies Wave 5 Phase 2 DOM hooks, sub-tab switching, barrel exports, and zero audio regressions', () => {
    const html = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
    const mainSrc = fs.readFileSync(path.join(CLIENT_DIR, 'src', 'main.ts'), 'utf8');

    const wave5Tokens = [
      'id="solo-practice-btn"',
      'id="pause-controls-btn"',
      'data-jump-settings-sub="controls"',
      'id="settings-subtab-display"',
      'id="settings-subtab-controls"',
      'id="controls-panel-mount"',
      'id="replays-subtab-demos"',
      'id="replays-subtab-matches"',
      'id="match-heatmap-browser-mount"',
      'id="postmatch-heatmap-mount"',
    ];
    for (const token of wave5Tokens) {
      expect(html, `index.html must contain Wave 5 hook ${token}`).toContain(token);
    }

    // Verify all 4 Wave 5 integrations & Codex audio wiring live cleanly in main.ts
    expect(mainSrc).toContain('ControlsPanelController');
    expect(mainSrc).toContain('MatchHeatmapCardController');
    expect(mainSrc).toContain('PracticeSessionController');
    expect(mainSrc).toContain('PracticeHudController');
    expect(mainSrc).toContain('PracticeOverlayVfx');
    expect(mainSrc).toContain('computePaintballBallistics');
    expect(mainSrc).toContain('computePaintballLaunchVelocity');
    expect(mainSrc).toContain('stepPaintballInPlace');
    expect(mainSrc).toContain('pressedQ2Keys');
    expect(mainSrc).toContain('isCommandActive');
    expect(mainSrc).toContain('playBallistics');
    expect(mainSrc).toContain('sp.surface');

    // Verify Wave 6 Phase 2 DOM hooks, 8-mode selector, environment controls & wiring in main.ts
    const wave6Tokens = [
      'data-mode="koth"',
      'data-mode="tdm"',
      'data-mode="siege"',
      'data-mode="pong"',
      'id="atmosphere-select"',
      'id="weather-select"',
      'id="ambient-vol-slider"',
      'id="killcam-toggle"',
    ];
    for (const token of wave6Tokens) {
      expect(html, `index.html must contain Wave 6 hook ${token}`).toContain(token);
    }
    expect(mainSrc).toContain('SpectatorBroadcastHudController');
    expect(mainSrc).toContain('GamemodeHudController');
    expect(mainSrc).toContain('GamemodeVfxController');
    expect(mainSrc).toContain('AtmosphereController');
    expect(mainSrc).toContain('MapSoundscapeController');
    expect(mainSrc).toContain('KillcamController');
    expect(mainSrc).toContain('applyAtmospherePack');
    expect(mainSrc).toContain('syncWeaponSlotHighlight');

    // Verify LobbyMenuController sub-tab toggling + Pause Controls 1-click jump
    withFakeDocument(({ body }) => {
      const overlay = new FakeElement('div');
      overlay.id = 'lobby-overlay';
      body.appendChild(overlay);

      const settingsPanel = new FakeElement('section');
      settingsPanel.id = 'tab-panel-settings';
      const sDispBtn = new FakeElement('button');
      sDispBtn.dataset.settingsSub = 'display';
      sDispBtn.setAttribute('data-settings-sub', 'display');
      const sCtrlBtn = new FakeElement('button');
      sCtrlBtn.dataset.settingsSub = 'controls';
      sCtrlBtn.setAttribute('data-settings-sub', 'controls');
      const sDispPane = new FakeElement('div');
      sDispPane.id = 'settings-sub-display';
      const sCtrlPane = new FakeElement('div');
      sCtrlPane.id = 'settings-sub-controls';
      settingsPanel.appendChild(sDispBtn);
      settingsPanel.appendChild(sCtrlBtn);
      settingsPanel.appendChild(sDispPane);
      settingsPanel.appendChild(sCtrlPane);

      const replaysPanel = new FakeElement('section');
      replaysPanel.id = 'replays-tab-panel';
      const rDemosBtn = new FakeElement('button');
      rDemosBtn.dataset.replaysSub = 'demos';
      rDemosBtn.setAttribute('data-replays-sub', 'demos');
      const rMatchesBtn = new FakeElement('button');
      rMatchesBtn.dataset.replaysSub = 'matches';
      rMatchesBtn.setAttribute('data-replays-sub', 'matches');
      const rDemosPane = new FakeElement('div');
      rDemosPane.id = 'replays-sub-demos';
      const rMatchesPane = new FakeElement('div');
      rMatchesPane.id = 'replays-sub-matches';
      replaysPanel.appendChild(rDemosBtn);
      replaysPanel.appendChild(rMatchesBtn);
      replaysPanel.appendChild(rDemosPane);
      replaysPanel.appendChild(rMatchesPane);

      const jumpControlsBtn = new FakeElement('button');
      jumpControlsBtn.dataset.jumpTab = 'settings';
      jumpControlsBtn.dataset.jumpSettingsSub = 'controls';
      jumpControlsBtn.setAttribute('data-jump-tab', 'settings');
      jumpControlsBtn.setAttribute('data-jump-settings-sub', 'controls');

      overlay.appendChild(settingsPanel);
      overlay.appendChild(replaysPanel);
      overlay.appendChild(jumpControlsBtn);

      const onSettingsSub = vi.fn();
      const onReplaysSub = vi.fn();
      const menu = new LobbyMenuController({
        onSettingsSubTabChange: onSettingsSub,
        onReplaysSubTabChange: onReplaysSub,
      });
      menu.mount(overlay as unknown as HTMLElement);

      expect(menu.getSettingsSubTab()).toBe('display');
      expect(menu.getReplaysSubTab()).toBe('demos');

      jumpControlsBtn.click();
      expect(menu.getActiveTab()).toBe('settings');
      expect(menu.getSettingsSubTab()).toBe('controls');
      expect(sDispPane.classList.contains('hidden')).toBe(true);
      expect(sCtrlPane.classList.contains('hidden')).toBe(false);
      expect(onSettingsSub).toHaveBeenLastCalledWith('controls');

      rMatchesBtn.click();
      expect(menu.getReplaysSubTab()).toBe('matches');
      expect(rDemosPane.classList.contains('hidden')).toBe(true);
      expect(rMatchesPane.classList.contains('hidden')).toBe(false);
      expect(onReplaysSub).toHaveBeenLastCalledWith('matches');

      menu.dispose();
    });
  });
});
