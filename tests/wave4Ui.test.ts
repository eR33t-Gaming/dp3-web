import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { ScrimState } from '@dp3/sim';
import { Dp3NetClient } from '../apps/client/src/net/clientNet.js';
import {
  DEFAULT_SCRIM_COPIED_MS,
  SCRIM_HOST_ACTIONS,
  SCRIM_PHASES,
  SCRIM_SLUG_RE,
  SCRIM_STYLE_ID,
  ScrimPanelController,
  buildScrimInviteUrl,
  buildScrimStateDigest,
  computeScrimReadySummary,
  formatScrimPhaseBanner,
  isSafeScrimSlug,
  normalizeScrimSlug,
  parseScrimDeepLink,
  scrimHostActionToConfigPatch,
  type ScrimConfigPatch,
  type ScrimPlayerLike,
} from '../apps/client/src/ui/scrimPanel.js';
import {
  MAP_BROWSER_TAGS,
  MapBrowserController,
  computeMapTagCounts,
  filterMapCatalog,
  formatMapResultSummary,
  formatMapSourceBadge,
  formatMapTeamBadge,
  inferMapBrowserTags,
  inferMapTeamCount,
  isMapBrowserTag,
  isMapVaultTag,
  normalizeMapTagToken,
  type MapBrowserEntry,
  type MapVaultTag,
} from '../apps/client/src/ui/mapBrowser.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const UI_DIR = path.join(REPO_ROOT, 'apps', 'client', 'src', 'ui');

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
  placeholder = '';
  type = '';
  disabled = false;
  tabIndex = 0;
  focused = false;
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

  insertBefore(child: FakeElement, refNode: FakeElement | null): FakeElement {
    if (!refNode) return this.appendChild(child);
    if (child.parentElement) {
      child.parentElement.removeChild(child);
    }
    const idx = this.children.indexOf(refNode);
    child.parentElement = this;
    child.parentNode = this;
    if (idx >= 0) this.children.splice(idx, 0, child);
    else this.children.push(child);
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
    let stopped = false;
    const eventObj = {
      target: this,
      preventDefault: vi.fn(),
      stopPropagation: () => {
        stopped = true;
      },
      ...ev,
    };
    const arr = this.listeners.get(type) ?? [];
    for (const fn of [...arr]) {
      fn(eventObj);
    }
    if (!stopped && type === 'click' && this.parentElement) {
      this.parentElement.dispatchEvent(type, { ...ev, target: eventObj.target });
    }
  }

  click(): void {
    if (this.disabled) return;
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

function withFakeDocument<T>(
  fn: (doc: { body: FakeElement; head: FakeElement }) => T,
): T {
  const prevDoc = (globalThis as { document?: unknown }).document;
  const head = new FakeElement('head');
  const body = new FakeElement('body');

  const fakeDoc = {
    head,
    body,
    createElement: (tag: string) => new FakeElement(tag),
    createDocumentFragment: () => new FakeElement('#document-fragment'),
    getElementById: (id: string) => body.querySelector(`#${id}`) ?? head.querySelector(`#${id}`),
    querySelector: (sel: string) => body.querySelector(sel) ?? head.querySelector(sel),
    querySelectorAll: (sel: string) => body.querySelectorAll(sel),
  };

  (globalThis as { document?: unknown }).document = fakeDoc;
  try {
    return fn({ body, head });
  } finally {
    if (prevDoc === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      (globalThis as { document?: unknown }).document = prevDoc;
    }
  }
}

function build32MapCatalog(): MapBrowserEntry[] {
  const templates: Array<{
    slug: string;
    title: string;
    source: 'bsp' | 'builtin';
    gamemodeHint: 'ctf' | 'center_ctf' | 'elim';
    activeTeamCount?: 2 | 4;
    hasRemasteredMat: boolean;
    tags?: readonly string[];
    author?: string;
    description?: string;
  }> = [
    { slug: 'pbcup', title: 'PBCup Arctic Tourney', source: 'bsp', gamemodeHint: 'ctf', hasRemasteredMat: true, tags: ['speedball', 'classic'], author: 'Fryth' },
    { slug: 'blitz', title: 'Blitz Brick Arena', source: 'bsp', gamemodeHint: 'center_ctf', hasRemasteredMat: true, tags: ['speedball', 'classic'] },
    { slug: 'castle1', title: 'Castle One Fortress', source: 'bsp', gamemodeHint: 'ctf', hasRemasteredMat: true, tags: ['castle', 'classic'] },
    { slug: 'midnight2', title: 'Midnight Woods 2', source: 'bsp', gamemodeHint: 'ctf', hasRemasteredMat: true, tags: ['woods', 'night', 'classic'] },
    { slug: 'shazam33', title: 'Shazam 33 Speedball', source: 'bsp', gamemodeHint: 'ctf', hasRemasteredMat: true, tags: ['speedball'] },
    { slug: 'propaint1', title: 'ProPaint Indoor Arena', source: 'bsp', gamemodeHint: 'ctf', hasRemasteredMat: true, tags: ['indoor', 'speedball'] },
    { slug: 'fourcorners', title: 'Four Corners Clash', source: 'bsp', gamemodeHint: 'ctf', activeTeamCount: 4, hasRemasteredMat: true, tags: ['4-team', 'speedball'] },
    { slug: 'quadcastle', title: 'Quad Castle Siege', source: 'bsp', gamemodeHint: 'ctf', activeTeamCount: 4, hasRemasteredMat: false, tags: ['4-team', 'castle'] },
    { slug: 'nightwarehouse', title: 'Night Warehouse', source: 'bsp', gamemodeHint: 'elim', hasRemasteredMat: false, tags: ['night', 'indoor'] },
    { slug: 'pinewoods', title: 'Pine Woods Ambush', source: 'bsp', gamemodeHint: 'ctf', hasRemasteredMat: false, tags: ['woods'] },
    { slug: 'builtin_speedball', title: 'Web Speedball', source: 'builtin', gamemodeHint: 'ctf', hasRemasteredMat: false },
    { slug: 'xss_arena', title: '<img src=x onerror=alert(1)> Arena', source: 'bsp', gamemodeHint: 'ctf', hasRemasteredMat: true, tags: ['classic'] },
  ];

  const out: MapBrowserEntry[] = [];
  for (let i = 0; i < 32; i++) {
    const t = templates[i % templates.length];
    const suffix = i < templates.length ? '' : `_${i}`;
    const isFour = t.activeTeamCount === 4;
    out.push({
      name: `${t.slug}${suffix}`,
      title: suffix ? `${t.title} #${i}` : t.title,
      source: t.source,
      gamemodeHint: t.gamemodeHint,
      activeTeamCount: isFour ? 4 : 2,
      teamColors: isFour
        ? { 1: 'red', 2: 'blue', 3: 'yellow', 4: 'purple' }
        : { 1: 'red', 2: 'blue' },
      hasRemasteredMat: t.hasRemasteredMat,
      tags: t.tags,
      author: t.author,
      description: t.description,
    });
  }
  return out;
}

// ============================================================================
// 1. PRIVATE SCRIM UI & WARMUP/HALFTIME BANNER (scrimPanel.ts)
// ============================================================================

describe('Wave 4 Phase 1: Private Scrim Pure Helpers & @dp3/sim Contract (scrimPanel.ts)', () => {
  it('validates SCRIM_SLUG_RE, parses ?scrim= and /scrim/ deep links safely, and builds invite URLs', () => {
    expect(SCRIM_PHASES).toEqual(['warmup', 'live', 'halftime', 'complete']);
    expect(SCRIM_HOST_ACTIONS).toEqual([
      'toggle_bots',
      'toggle_lock',
      'swap_sides',
      'start_match',
      'reset_warmup',
    ]);
    expect(SCRIM_STYLE_ID).toBe('dp3-scrim-panel-style');
    expect(DEFAULT_SCRIM_COPIED_MS).toBe(1800);
    expect(SCRIM_SLUG_RE.test('er33t-finals-01')).toBe(true);

    // isSafeScrimSlug strict enforcement (matches SCRIM_SLUG_RE after lowercasing; blocks unsafe chars/traversal)
    expect(isSafeScrimSlug('er33t-cup')).toBe(true);
    expect(isSafeScrimSlug('ab')).toBe(true);
    expect(isSafeScrimSlug('UPPER-CASE')).toBe(true);
    expect(isSafeScrimSlug('a')).toBe(false); // too short (<2)
    expect(isSafeScrimSlug('a'.repeat(33))).toBe(false); // too long (>32)
    expect(isSafeScrimSlug('../etc/passwd')).toBe(false);
    expect(isSafeScrimSlug('foo/bar')).toBe(false);
    expect(isSafeScrimSlug('foo bar')).toBe(false);
    expect(isSafeScrimSlug('foo_bar')).toBe(false);
    expect(isSafeScrimSlug('<script>')).toBe(false);
    expect(isSafeScrimSlug(' valid ')).toBe(false);

    // parseScrimDeepLink: supports BOTH ?scrim=<slug> AND /scrim/<slug>, rejects unsafe tokens
    expect(parseScrimDeepLink('?scrim=er33t-cup')).toEqual({ slug: 'er33t-cup' });
    expect(parseScrimDeepLink('?map=pbcup&scrim=dop-vs-er33t#top')).toEqual({
      slug: 'dop-vs-er33t',
    });
    expect(parseScrimDeepLink('', '/scrim/finals-2026')).toEqual({ slug: 'finals-2026' });
    expect(parseScrimDeepLink('/scrim/pbcup-bo3/')).toEqual({ slug: 'pbcup-bo3' });
    expect(parseScrimDeepLink('?scrim=UPPER-OK')).toEqual({ slug: normalizeScrimSlug('UPPER-OK')! });

    // Rejects traversal, spaces, short slugs, injection, and nested paths
    expect(parseScrimDeepLink('?scrim=../admin')).toBeNull();
    expect(parseScrimDeepLink('?scrim=a')).toBeNull();
    expect(parseScrimDeepLink('?scrim=bad%20slug')).toBeNull();
    expect(parseScrimDeepLink('?scrim=<script>alert(1)</script>')).toBeNull();
    expect(parseScrimDeepLink('', '/scrim/a/b')).toBeNull();
    expect(parseScrimDeepLink('', '/scrim/..')).toBeNull();

    // buildScrimInviteUrl strips existing query/hash and returns '' on invalid slug
    expect(buildScrimInviteUrl('er33t-cup', 'https://play.er33t.com/?old=1#hash')).toBe(
      'https://play.er33t.com/?scrim=er33t-cup',
    );
    expect(buildScrimInviteUrl('../evil', 'https://play.er33t.com/')).toBe('');
    expect(buildScrimInviteUrl('x', 'https://play.er33t.com/')).toBe('');
  });

  it('computes ready summaries (excluding bots & spectators), phase banners, host config patches, and quantized digests', () => {
    const scrim: ScrimState = {
      isScrim: true,
      slug: 'er33t-cup',
      hostPlayerId: 'h1',
      botsEnabled: false,
      teamsLocked: false,
      readyRequired: true,
      readyPlayerIds: ['h1', 'h2', 'h3', 'bot1'],
      halftimeAtScore: 5,
      halftimeSwapped: false,
      phase: 'warmup',
    };

    const players: ScrimPlayerLike[] = [
      { id: 'h1', name: 'Blitz', team: 1, teamColor: 'red' },
      { id: 'h2', name: 'Sniper', team: 1, teamColor: 'red' },
      { id: 'h3', name: 'Racer', team: 2, teamColor: 'blue' },
      { id: 'h4', name: 'Anchor', team: 2, teamColor: 'blue' },
      { id: 'bot1', name: 'BotAlpha', isBot: true, team: 1 },
      { id: 'spec1', name: 'RefCam', isSpectator: true, team: 0 },
    ];

    const hostSum = computeScrimReadySummary(scrim, { localPlayerId: 'h1', players });
    expect(hostSum).toEqual({
      readyCount: 3,
      requiredCount: 4,
      allReady: false,
      localReady: true,
      isHost: true,
      label: '3/4 Ready',
    });

    const guestSum = computeScrimReadySummary(scrim, { localPlayerId: 'h4', players });
    expect(guestSum.localReady).toBe(false);
    expect(guestSum.isHost).toBe(false);
    expect(guestSum.label).toBe('3/4 Ready');

    const allReadySum = computeScrimReadySummary(
      { ...scrim, readyPlayerIds: ['h1', 'h2', 'h3', 'h4'] },
      { localPlayerId: 'h4', players },
    );
    expect(allReadySum.allReady).toBe(true);
    expect(allReadySum.label).toBe('4/4 Ready');

    // Phase banners across all phases + countdown
    expect(formatScrimPhaseBanner(scrim, { localPlayerId: 'h1', players })).toBe(
      'SCRIM WARMUP • 3/4 Ready',
    );
    expect(formatScrimPhaseBanner(scrim, { localPlayerId: 'h1', players, countdownMs: 4200 })).toBe(
      'SCRIM WARMUP • LIVE IN 5s',
    );
    expect(
      formatScrimPhaseBanner(
        { ...scrim, phase: 'halftime', halftimeSwapped: true },
        { localPlayerId: 'h1', players },
      ),
    ).toBe('HALFTIME • SIDES SWAPPED • 3/4 Ready');
    expect(
      formatScrimPhaseBanner({ ...scrim, phase: 'live', halftimeSwapped: false }, { localPlayerId: 'h1' }),
    ).toBe('SCRIM LIVE • HALF 1');
    expect(
      formatScrimPhaseBanner({ ...scrim, phase: 'live', halftimeSwapped: true }, { localPlayerId: 'h1' }),
    ).toBe('SCRIM LIVE • HALF 2');
    expect(formatScrimPhaseBanner({ ...scrim, phase: 'complete' }, { localPlayerId: 'h1' })).toBe(
      'SCRIM COMPLETE • FINAL',
    );
    expect(formatScrimPhaseBanner({ ...scrim, isScrim: false })).toBe('');

    // Host action -> @dp3/sim scrim_config patch mapping
    expect(scrimHostActionToConfigPatch('toggle_bots', scrim)).toEqual({ botsEnabled: true });
    expect(scrimHostActionToConfigPatch('toggle_lock', scrim)).toEqual({ teamsLocked: true });
    expect(scrimHostActionToConfigPatch('swap_sides', scrim)).toEqual({ swapSides: true });
    expect(scrimHostActionToConfigPatch('start_match', scrim)).toEqual({ startNow: true });
    expect(scrimHostActionToConfigPatch('reset_warmup', scrim)).toEqual({ resetWarmup: true });

    // Sub-second countdown quantization keeps digest stable inside same whole second
    const d1 = buildScrimStateDigest(scrim, { localPlayerId: 'h1', players, countdownMs: 4900 });
    const d2 = buildScrimStateDigest(scrim, { localPlayerId: 'h1', players, countdownMs: 4100 });
    const d3 = buildScrimStateDigest(scrim, { localPlayerId: 'h1', players, countdownMs: 3900 });
    expect(d1).toBe(d2);
    expect(d2).not.toBe(d3);
  });

  it('operates ScrimPanelController headlessly & in fake DOM with host gating, banner lifecycle, 0 idle thrash, and XSS safety', async () => {
    // Headless safety (no document)
    const headless = new ScrimPanelController();
    expect(headless.mount(null)).toBeNull();
    expect(headless.mountBanner(null)).toBeNull();
    expect(headless.update(null)).toBe(false);
    expect(headless.updateBanner(null)).toBe(false);
    headless.dispose();

    await withFakeDocument(async ({ body, head }) => {
      const panelHost = new FakeElement('div');
      const hudHost = new FakeElement('div');
      body.appendChild(panelHost);
      body.appendChild(hudHost);

      const onCreateScrim = vi.fn();
      const onSetReady = vi.fn();
      const patches: ScrimConfigPatch[] = [];
      const onCopyInviteLink = vi.fn();
      const copyToClipboard = vi.fn(() => true);

      const ctrl = new ScrimPanelController({
        baseOriginAndPath: 'https://play.er33t.com/',
        copyToClipboard,
        callbacks: {
          onCreateScrim,
          onSetReady,
          onHostConfig: (p) => patches.push(p),
          onCopyInviteLink,
        },
      });

      const rootEl = ctrl.mount(panelHost as unknown as HTMLElement);
      const bannerEl = ctrl.mountBanner(hudHost as unknown as HTMLElement);
      expect(rootEl).not.toBeNull();
      expect(bannerEl).not.toBeNull();
      expect(head.querySelector(`#${SCRIM_STYLE_ID}`)).not.toBeNull();

      // 1. Entry strip mode -> Create Private Scrim button fires onCreateScrim
      ctrl.update(null, { localPlayerId: 'h1' });
      const entryEl = panelHost.querySelector('#dp3-scrim-entry')!;
      const cardEl = panelHost.querySelector('#dp3-scrim-card')!;
      expect(entryEl.style.display).not.toBe('none');
      expect(cardEl.style.display).toBe('none');
      panelHost.querySelector('#dp3-scrim-create-btn')!.click();
      expect(onCreateScrim).toHaveBeenCalledTimes(1);

      // 2. Active scrim as NON-HOST -> host controls row strictly hidden; XSS player name safe via textContent
      const players: ScrimPlayerLike[] = [
        { id: 'h1', name: 'HostBlitz', team: 1, teamColor: 'red' },
        { id: 'g1', name: '<script>x</script>', team: 2, teamColor: 'blue' },
        { id: 'bot1', name: 'BotSkip', isBot: true, team: 2 },
      ];
      const warmupState: ScrimState = {
        isScrim: true,
        slug: 'er33t-scrim',
        hostPlayerId: 'h1',
        botsEnabled: false,
        teamsLocked: false,
        readyRequired: true,
        readyPlayerIds: ['h1'],
        halftimeAtScore: 5,
        halftimeSwapped: false,
        phase: 'warmup',
      };

      expect(ctrl.update(warmupState, { localPlayerId: 'g1', players, countdownMs: 4900 })).toBe(true);
      expect(entryEl.style.display).toBe('none');
      expect(cardEl.style.display).toBe('flex');
      expect(panelHost.querySelector('#dp3-scrim-host-row')!.style.display).toBe('none');
      expect(panelHost.querySelector('#dp3-scrim-ready-count')!.textContent).toBe('1/2 Ready');
      expect(panelHost.querySelector('#dp3-scrim-players')!.textContent).toContain('<script>x</script>');
      expect(panelHost.querySelector('#dp3-scrim-players')!.textContent).not.toContain('BotSkip');

      // Ready button toggles READY UP -> onSetReady(true)
      panelHost.querySelector('#dp3-scrim-ready-btn')!.click();
      expect(onSetReady).toHaveBeenLastCalledWith(true);

      // 3. Copy Invite Link copies ?scrim=er33t-scrim & notifies callback
      const copiedUrl = await ctrl.copyInviteLink();
      expect(copiedUrl).toBe('https://play.er33t.com/?scrim=er33t-scrim');
      expect(copyToClipboard).toHaveBeenCalledWith('https://play.er33t.com/?scrim=er33t-scrim');
      expect(onCopyInviteLink).toHaveBeenCalledWith('er33t-scrim', 'https://play.er33t.com/?scrim=er33t-scrim');

      // 4. Dirty-check: identical update & sub-second countdown ticks cause 0 extra DOM renders!
      const rendersBeforeIdle = ctrl.getRenderCount();
      expect(ctrl.update(warmupState, { localPlayerId: 'g1', players, countdownMs: 4600 })).toBe(false);
      expect(ctrl.update(warmupState, { localPlayerId: 'g1', players, countdownMs: 4100 })).toBe(false);
      expect(ctrl.getRenderCount()).toBe(rendersBeforeIdle);

      // 5. Switch to HOST -> host controls visible & fire exact ScrimConfigPatch payloads
      expect(ctrl.update(warmupState, { localPlayerId: 'h1', players })).toBe(true);
      expect(panelHost.querySelector('#dp3-scrim-host-row')!.style.display).toBe('flex');

      // Ready button for already-ready host toggles UNREADY -> onSetReady(false)
      panelHost.querySelector('#dp3-scrim-ready-btn')!.click();
      expect(onSetReady).toHaveBeenLastCalledWith(false);

      panelHost.querySelector('#dp3-scrim-bots-btn')!.click();
      panelHost.querySelector('#dp3-scrim-lock-btn')!.click();
      panelHost.querySelector('#dp3-scrim-swap-btn')!.click();
      panelHost.querySelector('#dp3-scrim-start-btn')!.click();
      panelHost.querySelector('#dp3-scrim-reset-btn')!.click();
      expect(patches).toEqual([
        { botsEnabled: true },
        { teamsLocked: true },
        { swapSides: true },
        { startNow: true },
        { resetWarmup: true },
      ]);

      // 6. HUD Banner: visible in warmup & halftime, hidden during live, 0 idle renders!
      expect(ctrl.updateBanner(warmupState, { localPlayerId: 'h1', players, countdownMs: 4900 })).toBe(true);
      expect(hudHost.querySelector('#dp3-scrim-banner')!.style.display).toBe('flex');
      expect(hudHost.querySelector('#dp3-scrim-banner-sub')!.textContent).toBe('You are READY');
      const bRenders = ctrl.getBannerRenderCount();
      expect(ctrl.updateBanner(warmupState, { localPlayerId: 'h1', players, countdownMs: 4300 })).toBe(false);
      expect(ctrl.getBannerRenderCount()).toBe(bRenders);

      expect(ctrl.updateBanner({ ...warmupState, phase: 'live' }, { localPlayerId: 'h1', players })).toBe(true);
      expect(hudHost.querySelector('#dp3-scrim-banner')!.style.display).toBe('none');
      const bHiddenRenders = ctrl.getBannerRenderCount();
      expect(ctrl.updateBanner({ ...warmupState, phase: 'live' }, { localPlayerId: 'h1', players })).toBe(false);
      expect(ctrl.getBannerRenderCount()).toBe(bHiddenRenders);

      expect(
        ctrl.updateBanner({ ...warmupState, phase: 'halftime', halftimeSwapped: true }, { localPlayerId: 'h1', players }),
      ).toBe(true);
      expect(hudHost.querySelector('#dp3-scrim-banner')!.style.display).toBe('flex');
      expect(hudHost.querySelector('#dp3-scrim-banner-sub')!.textContent).not.toContain('er33t-scrim');

      ctrl.dispose();
    });
  });
});

// ============================================================================
// 2. SEARCHABLE & FILTERABLE MAP VAULT BROWSER (mapBrowser.ts)
// ============================================================================

describe('Wave 4 Phase 1: Map Vault Browser Pure Helpers & 32-Map Catalog (mapBrowser.ts)', () => {
  it('supports all 7 locked Team 4 MapVaultTag values, alias normalization, fallback inference, badges, and 32-map filtering', () => {
    const locked7: MapVaultTag[] = [
      'speedball',
      'castle',
      'woods',
      '4-team',
      'night',
      'indoor',
      'classic',
    ];
    expect(MAP_BROWSER_TAGS.map((t) => t.id)).toEqual([
      'all',
      'speedball',
      '4-team',
      'castle',
      'woods',
      'night',
      'indoor',
      'classic',
    ]);
    for (const tag of locked7) {
      expect(isMapVaultTag(tag)).toBe(true);
      expect(isMapBrowserTag(tag)).toBe(true);
    }
    expect(isMapVaultTag('all')).toBe(false);
    expect(isMapBrowserTag('all')).toBe(true);
    expect(isMapBrowserTag('unknown')).toBe(false);

    // Alias normalization
    expect(normalizeMapTagToken('4team')).toBe('4-team');
    expect(normalizeMapTagToken('four_team')).toBe('4-team');
    expect(normalizeMapTagToken('fortress')).toBe('castle');
    expect(normalizeMapTagToken('woodsball')).toBe('woods');
    expect(normalizeMapTagToken('forest')).toBe('woods');
    expect(normalizeMapTagToken('midnight')).toBe('night');
    expect(normalizeMapTagToken('warehouse')).toBe('indoor');

    // Fallback inference when tags omitted + guaranteed 4-team tag + badges
    const inferredFour: MapBrowserEntry = {
      name: 'night_fortress_4t',
      title: 'Midnight Fortress',
      source: 'bsp',
      gamemodeHint: 'ctf',
      activeTeamCount: 4,
      teamColors: { 1: 'red', 2: 'blue', 3: 'yellow', 4: 'purple' },
      hasRemasteredMat: true,
    };
    expect(inferMapTeamCount(inferredFour)).toBe(4);
    expect(formatMapTeamBadge(inferredFour)).toBe('4T');
    expect(formatMapSourceBadge(inferredFour)).toBe('PBR');
    const inferredTags = inferMapBrowserTags(inferredFour);
    expect(inferredTags).toEqual(expect.arrayContaining(['4-team', 'castle', 'night', 'classic']));

    const builtinEntry: MapBrowserEntry = {
      name: 'builtin_speedball',
      title: 'Web Speedball',
      source: 'builtin',
      gamemodeHint: 'ctf',
      teamColors: { 1: 'red', 2: 'blue' },
      hasRemasteredMat: false,
    };
    expect(formatMapTeamBadge(builtinEntry)).toBe('2T');
    expect(formatMapSourceBadge(builtinEntry)).toBe('WEB');

    const bspLegacy: MapBrowserEntry = {
      name: 'old_map',
      title: 'Old Map',
      source: 'bsp',
      gamemodeHint: 'ctf',
      teamColors: { 1: 'red', 2: 'blue' },
      hasRemasteredMat: false,
    };
    expect(formatMapSourceBadge(bspLegacy)).toBe('BSP');

    // 32-map catalog counts & multi-token filtering across all 7 tags
    const catalog = build32MapCatalog();
    expect(catalog.length).toBe(32);

    const counts = computeMapTagCounts(catalog);
    expect(counts.all).toBe(32);
    for (const tag of locked7) {
      expect(counts[tag], `32-map catalog should have maps for tag "${tag}"`).toBeGreaterThan(0);
    }

    const fourTeamMaps = filterMapCatalog(catalog, { tag: '4-team' });
    expect(fourTeamMaps.length).toBe(counts['4-team']);
    expect(fourTeamMaps.every((m) => inferMapTeamCount(m) === 4)).toBe(true);

    const multiToken = filterMapCatalog(catalog, { query: 'quad castle 4t' });
    expect(multiToken.length).toBeGreaterThan(0);
    expect(multiToken.every((m) => m.name.startsWith('quadcastle'))).toBe(true);

    const combined = filterMapCatalog(catalog, { tag: 'indoor', query: 'night' });
    expect(combined.length).toBeGreaterThan(0);
    expect(combined.every((m) => m.name.startsWith('nightwarehouse'))).toBe(true);

    expect(formatMapResultSummary(12, 32)).toBe('Showing 12 of 32 maps');
    expect(formatMapResultSummary(1, 1)).toBe('Showing 1 of 1 map');
  });

  it('operates MapBrowserController headlessly & in fake DOM with search, 7 tag pills, LOAD callback, empty reset, dirty-check & XSS safety', () => {
    const catalog = build32MapCatalog();

    // Headless safety (no document)
    const headless = new MapBrowserController();
    expect(headless.mount(null)).toBe(false);
    headless.setMaps(catalog);
    headless.setQuery('castle');
    expect(headless.getFilteredMaps().length).toBeGreaterThan(0);
    headless.setTag('4-team');
    headless.resetFilters();
    expect(headless.getFilteredMaps().length).toBe(32);
    headless.dispose();

    withFakeDocument(({ body, head }) => {
      const mountRoot = new FakeElement('div');
      body.appendChild(mountRoot);

      const onSelectMap = vi.fn();
      const onLoadMap = vi.fn();
      const onFilterChange = vi.fn();

      const browser = new MapBrowserController({
        initialActiveMap: 'pbcup',
        onSelectMap,
        onLoadMap,
        onFilterChange,
      });

      expect(browser.mount(mountRoot as unknown as HTMLElement)).toBe(true);
      expect(head.querySelector('#dp3-map-browser-styles')).not.toBeNull();

      browser.setMaps(catalog);
      expect(mountRoot.querySelector('#dp3-map-count')!.textContent).toBe('Showing 32 of 32 maps');
      expect(mountRoot.querySelectorAll('.dp3-map-card').length).toBe(32);
      expect(mountRoot.querySelectorAll('[data-map-tag]').length).toBe(8);

      // XSS payload map title rendered strictly via textContent
      expect(mountRoot.querySelector('#dp3-map-grid')!.textContent).toContain(
        '<img src=x onerror=alert(1)> Arena',
      );

      // Dirty-check: identical setMaps() and redundant render() perform strictly 0 extra DOM renders!
      const rendersAtRest = browser.getRenderCount();
      expect(browser.setMaps(catalog)).toBe(false);
      expect(browser.render()).toBe(false);
      expect(browser.getRenderCount()).toBe(rendersAtRest);

      // Live search input + Clear button
      const searchInput = mountRoot.querySelector('#dp3-map-search')!;
      const clearBtn = mountRoot.querySelector('#dp3-map-search-clear')!;
      expect(clearBtn.classList.contains('hidden')).toBe(true);

      searchInput.value = 'midnight';
      searchInput.dispatchEvent('input');
      expect(clearBtn.classList.contains('hidden')).toBe(false);
      expect(browser.getFilteredMaps().every((m) => m.name.startsWith('midnight2'))).toBe(true);

      clearBtn.click();
      expect(searchInput.value).toBe('');
      expect(browser.getFilteredMaps().length).toBe(32);

      // Category tag pill clicks update aria-pressed & filter cleanly
      const fourTeamPill = mountRoot.querySelector('[data-map-tag="4-team"]')!;
      fourTeamPill.click();
      expect(fourTeamPill.getAttribute('aria-pressed')).toBe('true');
      expect(browser.getFilter().tag).toBe('4-team');
      expect(browser.getFilteredMaps().every((m) => inferMapTeamCount(m) === 4)).toBe(true);

      // Clicking card fires onSelectMap; clicking LOAD selects & fires onLoadMap once (stopping bubble!)
      const firstCard = mountRoot.querySelectorAll('.dp3-map-card')[0];
      const secondCard = mountRoot.querySelectorAll('.dp3-map-card')[1];
      const secondLoadBtn = secondCard.querySelector('[data-load-map]')!;
      firstCard.click();
      expect(onSelectMap).toHaveBeenCalledTimes(1);
      expect(browser.getSelectedMap()).toBe(firstCard.dataset.mapName);

      secondLoadBtn.click();
      expect(onLoadMap).toHaveBeenCalledTimes(1);
      expect(onSelectMap).toHaveBeenCalledTimes(2); // LOAD explicitly selects once, does NOT bubble a 3rd select!
      expect(browser.getSelectedMap()).toBe(secondCard.dataset.mapName);

      // Unmatched query -> empty state + Show All Maps reset restores all 32 maps
      searchInput.value = 'zzzz_no_such_map_999';
      searchInput.dispatchEvent('input');
      expect(browser.getFilteredMaps().length).toBe(0);
      expect(mountRoot.querySelectorAll('.dp3-map-card').length).toBe(0);
      const resetBtn = mountRoot.querySelector('.dp3-map-reset-btn')!;
      expect(resetBtn).not.toBeNull();
      resetBtn.click();
      expect(browser.getFilter()).toEqual({ query: '', tag: 'all', teamCount: 0 });
      expect(browser.getFilteredMaps().length).toBe(32);

      browser.dispose();
    });
  });
});

// ============================================================================
// 3. WAVE 4 PHASE 1 OPEN-SOURCE HYGIENE & XSS / WEBGPU SAFETY GUARDRAILS
// ============================================================================

describe('Wave 4 Phase 1: Open-Source Hygiene, XSS & WebGPU Safety Guardrails', () => {
  it('verifies 0 personal paths, 0 HTML injection sinks, and 0 bare "three" imports across Wave 4 Phase 1 files', () => {
    const auditedFiles = [
      path.join(UI_DIR, 'scrimPanel.ts'),
      path.join(UI_DIR, 'mapBrowser.ts'),
      path.join(REPO_ROOT, 'tests', 'wave4Ui.test.ts'),
    ];

    for (const f of auditedFiles) {
      expect(fs.existsSync(f), `Expected Wave 4 file to exist: ${path.relative(REPO_ROOT, f)}`).toBe(
        true,
      );
    }

    const personalPathRe =
      /[A-Za-z]:\\Users\\[A-Za-z0-9._-]+|(?<![A-Za-z0-9_])\/(?:Users|home)\/[A-Za-z0-9._-]+/i;
    const bareThreeRe = /(?:import|export)\s+[^'"]*from\s+['"]three['"]/;
    const htmlSinkRe = /\.(?:innerHTML|outerHTML)\s*=|insertAdjacentHTML\s*\(/;

    const personalPathViolations: string[] = [];
    const bareThreeViolations: string[] = [];
    const xssSinkViolations: string[] = [];

    for (const file of auditedFiles) {
      const src = fs.readFileSync(file, 'utf8');
      const rel = path.relative(REPO_ROOT, file);
      if (personalPathRe.test(src)) personalPathViolations.push(rel);
      if (bareThreeRe.test(src)) bareThreeViolations.push(rel);
      if (file.startsWith(UI_DIR) && htmlSinkRe.test(src)) xssSinkViolations.push(rel);
    }

    expect(personalPathViolations).toEqual([]);
    expect(bareThreeViolations).toEqual([]);
    expect(xssSinkViolations).toEqual([]);
  });

  it('queues pre-open join/create_scrim in Dp3NetClient (P1-04) and wires all Wave 4 Phase 2 & P1 hooks in index.html + main.ts', () => {
    const origWindow = (globalThis as Record<string, unknown>).window;
    const origWebSocket = (globalThis as Record<string, unknown>).WebSocket;
    const sentFrames: string[] = [];
    const handlers = new Map<string, ((ev?: unknown) => void)[]>();

    class FakeWs {
      static readonly OPEN = 1;
      readyState = 0;
      binaryType = 'arraybuffer';
      addEventListener(type: string, cb: (ev?: unknown) => void): void {
        const list = handlers.get(type) ?? [];
        list.push(cb);
        handlers.set(type, list);
      }
      send(data: string | Uint8Array): void {
        if (typeof data === 'string') sentFrames.push(data);
      }
    }

    let wsInstance: FakeWs | null = null;
    try {
      (globalThis as Record<string, unknown>).window = {
        location: { protocol: 'http:', host: '127.0.0.1:5173' },
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: () => 2,
        clearTimeout: () => {},
      };
      (globalThis as Record<string, unknown>).WebSocket = class extends FakeWs {
        constructor() {
          super();
          wsInstance = this;
        }
      };

      const client = new Dp3NetClient({
        onOpen: () => {},
        onClose: () => {},
        onMessage: () => {},
        onSnapshot: () => {},
      });

      // P1-04: Clicking PLAY NOW / Create Scrim before WS opens queues cleanly instead of dropping!
      client.send({ type: 'join', name: 'Blitz', scrimSlug: 'er33t-scrim', createNew: true, binary: true });
      client.createScrim({ slug: 'er33t-scrim', mapName: 'pbcup', mode: 'ctf', botsEnabled: false });
      expect(sentFrames.length).toBe(0);

      client.connect();
      wsInstance!.readyState = FakeWs.OPEN;
      for (const cb of handlers.get('open') ?? []) cb({});

      expect(sentFrames.some((f) => f.includes('"type":"join"') && f.includes('"scrimSlug":"er33t-scrim"') && f.includes('"createNew":true'))).toBe(true);
      expect(sentFrames.some((f) => f.includes('"type":"create_scrim"') && f.includes('"slug":"er33t-scrim"'))).toBe(true);

      client.setScrimReady(true);
      client.updateScrimConfig({ teamsLocked: true, swapSides: true });
      client.leaveRoom();
      expect(sentFrames.some((f) => f.includes('"type":"scrim_ready"') && f.includes('"ready":true'))).toBe(true);
      expect(sentFrames.some((f) => f.includes('"type":"scrim_config"') && f.includes('"swapSides":true'))).toBe(true);
      expect(sentFrames.some((f) => f.includes('"type":"leave_room"'))).toBe(true);
    } finally {
      if (origWindow === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = origWindow;
      if (origWebSocket === undefined) delete (globalThis as Record<string, unknown>).WebSocket;
      else (globalThis as Record<string, unknown>).WebSocket = origWebSocket;
    }

    const html = fs.readFileSync(path.join(REPO_ROOT, 'apps', 'client', 'index.html'), 'utf8');
    const mainSrc = fs.readFileSync(path.join(REPO_ROOT, 'apps', 'client', 'src', 'main.ts'), 'utf8');

    for (const token of [
      'id="map-browser-mount"',
      'id="scrim-panel-mount"',
      'id="team-palette-select"',
      'id="clarity-rim-toggle"',
      'id="hud-waypoints-select"',
    ]) {
      expect(html, `index.html must include ${token}`).toContain(token);
    }

    for (const token of [
      'ScrimPanelController',
      'MapBrowserController',
      'parseScrimDeepLink',
      'addPaintHitFromOffset',
      'applyTeamPalette',
      'sendNeutralSuspendInput',
      'mapLoadGen',
      'refreshDynamicColliderBoxes',
      'leaveRoom',
      'playBallistics',
      'sp.surface',
    ]) {
      expect(mainSrc, `main.ts must wire ${token}`).toContain(token);
    }
  });
});
