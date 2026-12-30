import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  BROADCAST_HUD_STYLE_ID,
  MOBILE_BROADCAST_BREAKPOINT_PX,
  MOBILE_VIEWER_BODY_CLASS,
  SpectatorBroadcastHudController,
  isCompactMobileViewport,
  type BroadcastHudState,
  type BroadcastPlayerInfo,
} from '../apps/client/src/ui/spectatorBroadcastHud.js';
import {
  LOBBY_MOBILE_STYLE_ID,
  LobbyMenuController,
  REPLAYS_SUB_TABS,
  isReplaysSubTab,
} from '../apps/client/src/ui/lobbyMenu.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

// ============================================================================
// LIGHTWEIGHT FAKE DOM HARNESS (ZERO CHROME / ZERO JSDOM)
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
    const next = force === undefined ? !this.set.has(token) : force;
    if (next) this.set.add(token);
    else this.set.delete(token);
    return next;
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
  type = '';
  tabIndex = 0;
  focused = false;
  private readonly listeners = new Map<string, ((ev: unknown) => void)[]>();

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

  appendChild(child: FakeElement): FakeElement {
    if (child.parentElement) child.parentElement.removeChild(child);
    child.parentElement = this;
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  insertBefore(child: FakeElement, ref: FakeElement | null): FakeElement {
    if (!ref) return this.appendChild(child);
    if (child.parentElement) child.parentElement.removeChild(child);
    const idx = this.children.indexOf(ref);
    child.parentElement = this;
    child.parentNode = this;
    if (idx < 0) this.children.push(child);
    else this.children.splice(idx, 0, child);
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
    this.dispatchEvent('click');
  }

  focus(): void {
    this.focused = true;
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
      if (inner.startsWith('data-')) {
        const camel = inner
          .slice(5)
          .replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
        return camel in this.dataset || this.attributes.has(inner);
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

function createFakeDocument(): { doc: Document; body: FakeElement; head: FakeElement } {
  const head = new FakeElement('head');
  const body = new FakeElement('body');
  const fakeDoc = {
    head,
    body,
    documentElement: body,
    createElement: (tag: string) => new FakeElement(tag),
    getElementById: (id: string) => body.querySelector(`#${id}`) ?? head.querySelector(`#${id}`),
    querySelector: (sel: string) => body.querySelector(sel) ?? head.querySelector(sel),
    querySelectorAll: (sel: string) => body.querySelectorAll(sel),
  };
  return { doc: fakeDoc as unknown as Document, body, head };
}

function buildPlayers(): BroadcastPlayerInfo[] {
  return [
    {
      id: 'p1',
      name: 'Blitz',
      team: 1,
      alive: true,
      marker: 'autococker',
      ammo: 180,
      hopperMax: 200,
      co2Percent: 90,
      kills: 8,
      deaths: 2,
      captures: 1,
    },
    {
      id: 'p2',
      name: 'Nova',
      team: 2,
      alive: true,
      marker: 'automag',
      ammo: 150,
      hopperMax: 200,
      co2Percent: 75,
      kills: 6,
      deaths: 3,
      captures: 0,
    },
  ];
}

// ============================================================================
// 1. MOBILE-FIRST SPECTATOR BROADCAST HUD (spectatorBroadcastHud.ts)
// ============================================================================

describe('Wave 8 Phase 1: Mobile-First Spectator Broadcast HUD (Pixel 11 Portrait & Landscape)', () => {
  it('detects compact/touch viewports and auto-collapses rosters into a tidy Players drawer on mobile', () => {
    expect(MOBILE_BROADCAST_BREAKPOINT_PX).toBe(900);
    expect(MOBILE_VIEWER_BODY_CLASS).toBe('dp3-mobile-viewer');
    expect(isCompactMobileViewport(412, false)).toBe(true); // Pixel 11 portrait
    expect(isCompactMobileViewport(915, true)).toBe(true); // Pixel 11 landscape touch
    expect(isCompactMobileViewport(900, false)).toBe(true);
    expect(isCompactMobileViewport(1280, false)).toBe(false); // Desktop

    const { doc, body, head } = createFakeDocument();
    const onJumpToPlayer = vi.fn();
    const onSkipKillcam = vi.fn();
    const onToggleRosters = vi.fn();

    const hud = new SpectatorBroadcastHudController({
      document: doc,
      viewportWidth: 412,
      coarsePointer: true,
      onJumpToPlayer,
      onSkipKillcam,
      onToggleRosters,
    });
    const root = hud.mount(body as unknown as HTMLElement);
    expect(root).not.toBeNull();
    expect(hud.isMobileLayout()).toBe(true);
    expect(hud.areRostersCollapsed()).toBe(true);
    expect((root as unknown as FakeElement).classList.contains('dp3-sbh-mobile')).toBe(true);

    // Check injected mobile CSS covers portrait/landscape media queries, safe-area insets, tap targets & keyboard hint hiding
    const styleEl = head.querySelector(`#${BROADCAST_HUD_STYLE_ID}`)!;
    expect(styleEl).not.toBeNull();
    expect(styleEl.textContent).toContain('@media (max-width: 900px), (pointer: coarse)');
    expect(styleEl.textContent).toContain('env(safe-area-inset-bottom)');
    expect(styleEl.textContent).toContain('env(safe-area-inset-left)');
    expect(styleEl.textContent).toContain('env(safe-area-inset-right)');
    expect(styleEl.textContent).toContain('dp3-mobile-viewer');
    expect(styleEl.textContent).toContain('min-height: 40px');
    expect(styleEl.textContent).toContain('.dp3-sbh-kbd-hint');

    const state: BroadcastHudState = {
      active: true,
      cameraMode: 'auto_director',
      followedPlayerId: 'p1',
      players: buildPlayers(),
      teamColors: { 1: 'red', 2: 'blue' },
      canJoinMatch: true,
    };
    expect(hud.update(state)).toBe(true);

    // Rosters start collapsed on Pixel 11 so the 3D arena stays wide open!
    const drawer = body.querySelector('#dp3-sbh-roster-drawer')!;
    const toggleBtn = body.querySelector('#dp3-sbh-rosters-btn')!;
    expect(drawer.classList.contains('dp3-sbh-hidden')).toBe(true);
    expect(toggleBtn.textContent).toBe('Players');
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');

    // Tapping Players opens the tidy mobile drawer
    toggleBtn.click();
    expect(onToggleRosters).toHaveBeenCalledWith(false);
    expect(drawer.classList.contains('dp3-sbh-hidden')).toBe(false);
    expect(toggleBtn.textContent).toBe('Hide Players');
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');

    // Tapping a player row jumps cleanly AND auto-closes the mobile drawer!
    body.querySelector('[data-player-id="p2"]')!.click();
    expect(onJumpToPlayer).toHaveBeenCalledWith('p2');
    expect(hud.areRostersCollapsed()).toBe(true);
    expect(drawer.classList.contains('dp3-sbh-hidden')).toBe(true);

    // Killcam banner renders compactly with dedicated Skip tap target + hidden desktop [Space] hint span
    expect(
      hud.renderKillcam({
        active: true,
        remainingMs: 2100,
        durationMs: 3000,
        attackerName: 'Nova',
        attackerTeam: 2,
        attackerTeamColor: 'blue',
        marker: 'automag',
        hitZone: 'head',
      }),
    ).toBe(true);
    const skipBtn = body.querySelector('#dp3-kc-skip-btn')!;
    expect(skipBtn.querySelector('.dp3-sbh-btn-lbl')?.textContent).toBe('Skip');
    expect(skipBtn.querySelectorAll('.dp3-sbh-kbd-hint').length).toBeGreaterThanOrEqual(1);
    skipBtn.click();
    expect(onSkipKillcam).toHaveBeenCalledTimes(1);

    hud.destroy();
  });

  it('activates mobile layout automatically when body carries dp3-mobile-viewer even on wider landscape screens', () => {
    const { doc, body } = createFakeDocument();
    body.classList.add(MOBILE_VIEWER_BODY_CLASS);
    const hud = new SpectatorBroadcastHudController({
      document: doc,
      viewportWidth: 915,
      coarsePointer: false,
    });
    hud.mount(body as unknown as HTMLElement);
    expect(hud.isMobileLayout()).toBe(true);
    expect(hud.areRostersCollapsed()).toBe(true);
    hud.destroy();
  });
});

// ============================================================================
// 2. 720p CONTROLS PANEL SINGLE-SCROLL FIX (controlsPanel.ts)
// ============================================================================

describe('Wave 8 Phase 1: 720p Controls Panel Unified Single-Scroll Layout (controlsPanel.ts)', () => {
  it('eliminates nested per-category vertical scrollbars while keeping one unified vertical scroll container', () => {
    const src = fs.readFileSync(
      path.join(REPO_ROOT, 'apps', 'client', 'src', 'ui', 'controlsPanel.ts'),
      'utf8',
    );

    // Root container uses overflow-x: clip (never overflow-x: hidden, which forces overflow-y: auto in Blink!)
    expect(src).toMatch(/\.dp3-controls-panel\s*\{[^}]*overflow-x:\s*clip;/);

    // Unified single vertical scroll container
    expect(src).toMatch(/\.dp3-ctrl-groups\s*\{[^}]*overflow-y:\s*auto;[^}]*overflow-x:\s*hidden;/);

    // Per-category cards MUST NOT shrink or spawn nested scrollbars!
    const groupBlock = src.match(/\.dp3-ctrl-group\s*\{[^}]*\}/);
    expect(groupBlock).not.toBeNull();
    expect(groupBlock![0]).toContain('flex: 0 0 auto;');
    expect(groupBlock![0]).toContain('overflow: visible;');
    expect(groupBlock![0]).not.toContain('overflow-x: hidden');
    expect(groupBlock![0]).not.toContain('overflow-y: auto');

    // Dedicated 720p height media query present
    expect(src).toContain('@media (max-height: 760px)');
  });
});

// ============================================================================
// 3. MOBILE-FRIENDLY LOBBY MENU & REPLAYS SUB-TABS (lobbyMenu.ts)
// ============================================================================

describe('Wave 8 Phase 1: Mobile-Friendly Lobby Menu, Match Detail & Leaderboard Hooks (lobbyMenu.ts)', () => {
  it('supports demos/matches/leaderboard Replays sub-tabs, showMatchDetailTab(), and mobile fallback CSS', () => {
    expect(REPLAYS_SUB_TABS).toEqual(['demos', 'matches', 'leaderboard']);
    expect(isReplaysSubTab('demos')).toBe(true);
    expect(isReplaysSubTab('matches')).toBe(true);
    expect(isReplaysSubTab('leaderboard')).toBe(true);
    expect(isReplaysSubTab('unknown')).toBe(false);

    const prevDoc = (globalThis as { document?: unknown }).document;
    try {
      const { doc, body, head } = createFakeDocument();
      (globalThis as { document?: unknown }).document = doc;

      const overlay = new FakeElement('div');
      overlay.id = 'lobby-overlay';
      body.appendChild(overlay);

      for (const tab of ['play', 'maps', 'replays', 'settings'] as const) {
        const btn = new FakeElement('button');
        btn.dataset.lobbyTab = tab;
        btn.setAttribute('data-lobby-tab', tab);
        overlay.appendChild(btn);
      }

      const playPanel = new FakeElement('section');
      playPanel.id = 'tab-panel-play';
      const mapsPanel = new FakeElement('section');
      mapsPanel.id = 'tab-panel-maps';
      const replaysPanel = new FakeElement('section');
      replaysPanel.id = 'replays-tab-panel';
      const settingsPanel = new FakeElement('section');
      settingsPanel.id = 'tab-panel-settings';

      const subBtns: Record<string, FakeElement> = {};
      const subPanels: Record<string, FakeElement> = {};
      for (const sub of ['demos', 'matches', 'leaderboard'] as const) {
        const btn = new FakeElement('button');
        btn.dataset.replaysSub = sub;
        btn.setAttribute('data-replays-sub', sub);
        replaysPanel.appendChild(btn);
        subBtns[sub] = btn;

        const pane = new FakeElement('div');
        pane.id = `replays-sub-${sub}`;
        replaysPanel.appendChild(pane);
        subPanels[sub] = pane;
      }

      overlay.appendChild(playPanel);
      overlay.appendChild(mapsPanel);
      overlay.appendChild(replaysPanel);
      overlay.appendChild(settingsPanel);

      const onShowMatchDetail = vi.fn();
      const onReplaysSub = vi.fn();
      const menu = new LobbyMenuController({
        onShowMatchDetail,
        onReplaysSubTabChange: onReplaysSub,
      });
      menu.mount(overlay as unknown as HTMLElement);

      // Mobile CSS injected cleanly into head with safe-area & 40px tap targets
      const mobileStyle = head.querySelector(`#${LOBBY_MOBILE_STYLE_ID}`);
      expect(mobileStyle).not.toBeNull();
      expect(mobileStyle!.textContent).toContain('@media (max-width: 640px)');
      expect(mobileStyle!.textContent).toContain('safe-area-inset');
      expect(mobileStyle!.textContent).toContain('min-height: 40px');
      expect(mobileStyle!.textContent).toContain('overflow-x: clip');

      // showMatchDetailTab switches directly to Replays -> Matches and fires callback with matchId
      menu.showMatchDetailTab('match_2026_pbcup_42');
      expect(menu.getActiveTab()).toBe('replays');
      expect(menu.getReplaysSubTab()).toBe('matches');
      expect(menu.getActiveMatchDetailId()).toBe('match_2026_pbcup_42');
      expect(onShowMatchDetail).toHaveBeenCalledWith('match_2026_pbcup_42');
      expect(subPanels.matches.classList.contains('hidden')).toBe(false);
      expect(subPanels.demos.classList.contains('hidden')).toBe(true);
      expect(subPanels.leaderboard.classList.contains('hidden')).toBe(true);

      // showLeaderboardTab switches cleanly to Replays -> Leaderboard
      menu.showLeaderboardTab();
      expect(menu.getReplaysSubTab()).toBe('leaderboard');
      expect(onReplaysSub).toHaveBeenLastCalledWith('leaderboard');
      expect(subPanels.leaderboard.classList.contains('hidden')).toBe(false);
      expect(subPanels.matches.classList.contains('hidden')).toBe(true);

      // Keyboard ArrowRight wraps from leaderboard -> demos
      subBtns.leaderboard.dispatchEvent('keydown', { key: 'ArrowRight' });
      expect(menu.getReplaysSubTab()).toBe('demos');
      expect(subBtns.demos.focused).toBe(true);

      menu.dispose();
    } finally {
      if (prevDoc === undefined) delete (globalThis as { document?: unknown }).document;
      else (globalThis as { document?: unknown }).document = prevDoc;
    }
  });
});

// ============================================================================
// 4. OPEN-SOURCE, XSS, ZERO-BLUR & WEBGPU HYGIENE GUARDRAILS
// ============================================================================

describe('Wave 8 Phase 1: Hygiene & Performance Guardrails', () => {
  it('maintains zero backdrop-filter, zero raw HTML sinks, zero personal paths, and zero bare three imports', () => {
    const files = [
      path.join(REPO_ROOT, 'apps', 'client', 'src', 'ui', 'spectatorBroadcastHud.ts'),
      path.join(REPO_ROOT, 'apps', 'client', 'src', 'ui', 'controlsPanel.ts'),
      path.join(REPO_ROOT, 'apps', 'client', 'src', 'ui', 'lobbyMenu.ts'),
    ];

    const personalPathRe = /(?:[A-Za-z]:\\Users\\|\/Users\/|\/home\/[a-z0-9_-]+\/)/i;
    const unsafeDomRe = /\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/;
    const backdropRe = /backdrop-filter/i;
    const bareThreeRe = /from\s+['"]three['"]/;

    for (const file of files) {
      const src = fs.readFileSync(file, 'utf8');
      const rel = path.relative(REPO_ROOT, file);
      expect(personalPathRe.test(src), `${rel} must not contain personal paths`).toBe(false);
      expect(unsafeDomRe.test(src), `${rel} must be strictly textContent-only`).toBe(false);
      expect(backdropRe.test(src), `${rel} must not contain backdrop-filter`).toBe(false);
      expect(bareThreeRe.test(src), `${rel} must not import bare 'three'`).toBe(false);
    }
  });
});

// ============================================================================
// 5. WAVE 8 PHASE 2 SOLE INTEGRATION REGRESSION GUARDS
// ============================================================================

describe('Wave 8 Phase 2: MobileViewer, ?match= Permalink, Arena Leaderboard & 720p Controls-Hint', () => {
  it('wires MobileViewerController, lazy ?match=/Leaderboard, ui/index.ts export, and 720p controls-hint cleanly', () => {
    const mainSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'apps', 'client', 'src', 'main.ts'),
      'utf8',
    );
    const htmlSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'apps', 'client', 'index.html'),
      'utf8',
    );
    const cssSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'apps', 'client', 'src', 'style.css'),
      'utf8',
    );
    const uiBarrelSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'apps', 'client', 'src', 'ui', 'index.ts'),
      'utf8',
    );

    // 1. MobileViewerController exported from ui/index.ts & wired into main.ts Free-Cam + lifecycle
    expect(uiBarrelSrc).toContain("from './mobileViewer.js'");
    expect(uiBarrelSrc).toContain('MobileViewerController');
    expect(mainSrc).toContain('new MobileViewerController(');
    expect(mainSrc).toContain('this.mobileViewer.getFlyInput()');
    expect(mainSrc).toContain('this.mobileViewer.setViewerMode(');
    expect(mainSrc).toContain('this.mobileViewer.setFreeCamActive(');
    expect(mainSrc).toContain('this.mobileViewer.dispose()');

    // 2. ?match=<id> permalink & 3-subtab Arena Leaderboard wired lazily (zero static import of matchHeatmapCard!)
    expect(htmlSrc).toContain('id="replays-subtab-leaderboard"');
    expect(htmlSrc).toContain('data-replays-sub="leaderboard"');
    expect(htmlSrc).toContain('id="replays-sub-leaderboard"');
    expect(htmlSrc).toContain('id="replays-leaderboard-pane"');
    expect(htmlSrc).toContain('id="match-permalink-mount"');
    expect(mainSrc).toContain('ArenaLeaderboardController');
    expect(mainSrc).toContain('fetchMatchById');
    expect(mainSrc).toContain('fetchLeaderboard');
    expect(mainSrc).toContain('pendingMatchPermalinkId');
    expect(mainSrc).toContain('openMatchPermalink');
    expect(mainSrc).not.toMatch(
      /import\s+\{[^}]*(?:MatchHeatmapCardController|ArenaLeaderboardController)[^}]*\}\s+from\s+['"]\.\/ui/,
    );

    // 3. 1280x720 .controls-hint fits without trimming M Menu & hides cleanly on mobile, with 0 backdrop-filter after .armory-bench-root
    expect(cssSrc).toContain('body.dp3-mobile-viewer .controls-hint');
    expect(cssSrc).toContain('.menu-subtabs.three-col');
    expect(cssSrc).toContain('font-size: 9px;');
    const armoryIdx = cssSrc.indexOf('.armory-bench-root');
    expect(armoryIdx).toBeGreaterThan(-1);
    expect(cssSrc.slice(armoryIdx)).not.toMatch(/backdrop-filter\s*:/i);
  });
});
