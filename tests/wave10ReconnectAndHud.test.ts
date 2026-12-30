import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_RECONNECT_BACKOFF_MS,
  Dp3NetClient,
  computeReconnectDelayMs,
} from '../apps/client/src/net/clientNet.js';
import {
  RECONNECTED_FADE_MS,
  RECONNECTED_FLASH_DURATION_MS,
  RECONNECT_BANNER_ROOT_ID,
  RECONNECT_BANNER_STYLE_ID,
  ReconnectBannerController,
  formatReconnectingMessage,
} from '../apps/client/src/ui/reconnectBanner.js';
import {
  BREAKOUT_FLASH_DURATION_MS,
  DP2_HUD_BREAKOUT_STYLE_ID,
  Dp2HudWidgets,
  formatBreakoutCountdown,
  formatPreRoundCountdown,
} from '../apps/client/src/ui/dp2HudWidgets.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

// ============================================================================
// HEADLESS FAKE WEBSOCKET, DETERMINISTIC TIMERS & LIGHTWEIGHT FAKE DOM HARNESS
// (100% Node-safe, zero Chrome, zero JSDOM)
// ============================================================================

interface ScheduledTimer {
  id: number;
  delayMs: number;
  cb: () => void;
  cleared: boolean;
}

function createFakeTimerHarness() {
  let nextId = 1;
  const timers = new Map<number, ScheduledTimer>();
  const intervals = new Map<number, ScheduledTimer>();

  const setTimeoutFn = (cb: () => void, ms: number): ReturnType<typeof setTimeout> => {
    const id = nextId++;
    timers.set(id, { id, delayMs: ms, cb, cleared: false });
    return id as unknown as ReturnType<typeof setTimeout>;
  };

  const clearTimeoutFn = (rawId: ReturnType<typeof setTimeout>): void => {
    const id = rawId as unknown as number;
    const entry = timers.get(id);
    if (entry) {
      entry.cleared = true;
      timers.delete(id);
    }
  };

  const setIntervalFn = (cb: () => void, ms: number): ReturnType<typeof setInterval> => {
    const id = nextId++;
    intervals.set(id, { id, delayMs: ms, cb, cleared: false });
    return id as unknown as ReturnType<typeof setInterval>;
  };

  const clearIntervalFn = (rawId: ReturnType<typeof setInterval>): void => {
    const id = rawId as unknown as number;
    const entry = intervals.get(id);
    if (entry) {
      entry.cleared = true;
      intervals.delete(id);
    }
  };

  const flushNextTimer = (): ScheduledTimer | null => {
    const first = timers.values().next().value as ScheduledTimer | undefined;
    if (!first) return null;
    timers.delete(first.id);
    if (!first.cleared) {
      first.cb();
    }
    return first;
  };

  return {
    timers,
    intervals,
    setTimeoutFn,
    clearTimeoutFn,
    setIntervalFn,
    clearIntervalFn,
    flushNextTimer,
  };
}

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly url: string;
  readyState = FakeWebSocket.CONNECTING;
  binaryType = 'arraybuffer';
  readonly sent: (string | Uint8Array)[] = [];
  closeCalls = 0;
  private readonly listeners = new Map<string, ((ev: unknown) => void)[]>();

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: string, cb: (ev: unknown) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(cb);
    this.listeners.set(type, arr);
  }

  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }

  close(): void {
    this.closeCalls += 1;
    this.readyState = FakeWebSocket.CLOSED;
  }

  emitOpen(): void {
    this.readyState = FakeWebSocket.OPEN;
    for (const cb of [...(this.listeners.get('open') ?? [])]) cb({});
  }

  emitMessage(data: string | ArrayBuffer): void {
    for (const cb of [...(this.listeners.get('message') ?? [])]) cb({ data });
  }

  emitClose(): void {
    this.readyState = FakeWebSocket.CLOSED;
    for (const cb of [...(this.listeners.get('close') ?? [])]) cb({});
  }
}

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
  private readonly listeners = new Map<string, ((ev: unknown) => void)[]>();

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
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

  click(): void {
    const arr = this.listeners.get('click') ?? [];
    for (const fn of [...arr]) {
      fn({ target: this, preventDefault: vi.fn(), stopPropagation: vi.fn() });
    }
  }

  private matchesSimpleSelector(selector: string): boolean {
    if (selector.startsWith('#')) return this.id === selector.slice(1);
    if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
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
    createElement: (tag: string) => new FakeElement(tag),
    getElementById: (id: string) => body.querySelector(`#${id}`) ?? head.querySelector(`#${id}`),
    querySelector: (sel: string) => body.querySelector(sel) ?? head.querySelector(sel),
    querySelectorAll: (sel: string) => body.querySelectorAll(sel),
  };
  return { doc: fakeDoc as unknown as Document, body, head };
}

// ============================================================================
// 1. BOUNDED EXPONENTIAL-BACKOFF AUTO-RECONNECT (clientNet.ts)
// ============================================================================

describe('Wave 10 Phase 1: Dp3NetClient Seamless Bounded Auto-Reconnect (clientNet.ts)', () => {
  it('follows the exact 600 -> 1200 -> 2400 -> 4000 -> 5000ms backoff ladder and fires exhausted after 5 failures', () => {
    expect(DEFAULT_RECONNECT_BACKOFF_MS).toEqual([600, 1200, 2400, 4000, 5000]);
    expect(computeReconnectDelayMs(0, DEFAULT_RECONNECT_BACKOFF_MS, 0)).toBe(600);
    expect(computeReconnectDelayMs(4, DEFAULT_RECONNECT_BACKOFF_MS, 0)).toBe(5000);
    expect(computeReconnectDelayMs(9, DEFAULT_RECONNECT_BACKOFF_MS, 0)).toBe(5000);

    const harness = createFakeTimerHarness();
    const sockets: FakeWebSocket[] = [];
    const reconnectingEvents: Array<{ attempt: number; max: number; ms: number }> = [];
    const onOpen = vi.fn();
    const onClose = vi.fn();
    const onReconnected = vi.fn();
    const onExhausted = vi.fn();

    const net = new Dp3NetClient(
      {
        onOpen,
        onClose,
        onMessage: () => {},
        onSnapshot: () => {},
        onReconnecting: (attempt, max, ms) => reconnectingEvents.push({ attempt, max, ms }),
        onReconnected,
        onReconnectExhausted: onExhausted,
      },
      {
        jitterRatio: 0,
        url: 'wss://play.er33t.com/ws',
        createWebSocket: (u) => {
          const ws = new FakeWebSocket(u);
          sockets.push(ws);
          return ws as unknown as WebSocket;
        },
        setTimeoutFn: harness.setTimeoutFn,
        clearTimeoutFn: harness.clearTimeoutFn,
        setIntervalFn: harness.setIntervalFn,
        clearIntervalFn: harness.clearIntervalFn,
      },
    );

    net.connect();
    expect(sockets.length).toBe(1);
    sockets[0].emitOpen();
    expect(net.getConnectionState()).toBe('connected');

    // Simulate 5 consecutive failed reconnect attempts (e.g. prolonged outage)
    sockets[0].emitClose();
    const expectedLadder = [600, 1200, 2400, 4000, 5000];
    for (let i = 0; i < expectedLadder.length; i++) {
      expect(reconnectingEvents[i]).toEqual({
        attempt: i + 1,
        max: 5,
        ms: expectedLadder[i],
      });
      expect(net.isReconnecting()).toBe(true);
      expect(net.getReconnectAttempts()).toBe(i + 1);
      const fired = harness.flushNextTimer();
      expect(fired?.delayMs).toBe(expectedLadder[i]);
      expect(sockets.length).toBe(i + 2);
      // Fail this attempt before it ever opens
      sockets[i + 1].emitClose();
    }

    expect(onExhausted).toHaveBeenCalledTimes(1);
    expect(onReconnected).not.toHaveBeenCalled();
    expect(net.getConnectionState()).toBe('exhausted');
    expect(harness.timers.size).toBe(0);
  });

  it('re-arms attempt counter to 0 and fires onReconnected after open + welcome/snapshot, while preserving P1-04 join queue', () => {
    const harness = createFakeTimerHarness();
    const sockets: FakeWebSocket[] = [];
    const onReconnecting = vi.fn();
    const onReconnected = vi.fn();
    const onMessage = vi.fn();

    const net = new Dp3NetClient(
      {
        onOpen: () => {},
        onClose: () => {},
        onMessage,
        onSnapshot: () => {},
        onReconnecting,
        onReconnected,
      },
      {
        jitterRatio: 0,
        url: 'wss://play.er33t.com/ws',
        createWebSocket: (u) => {
          const ws = new FakeWebSocket(u);
          sockets.push(ws);
          return ws as unknown as WebSocket;
        },
        setTimeoutFn: harness.setTimeoutFn,
        clearTimeoutFn: harness.clearTimeoutFn,
        setIntervalFn: harness.setIntervalFn,
        clearIntervalFn: harness.clearIntervalFn,
      },
    );

    net.connect();
    sockets[0].emitOpen();

    // Drop mid-match -> attempt #1 fails -> attempt #2 opens & flushes queued join!
    sockets[0].emitClose();
    expect(onReconnecting).toHaveBeenNthCalledWith(1, 1, 5, 600);
    harness.flushNextTimer();
    sockets[1].emitClose();
    expect(onReconnecting).toHaveBeenNthCalledWith(2, 2, 5, 1200);

    // Queue P1-04 rejoin while reconnecting
    net.send({ type: 'join', name: 'Baller-418', roomId: 'room-1', binary: true });
    harness.flushNextTimer();
    sockets[2].emitOpen();

    // Queued join flushed immediately on open!
    expect(
      sockets[2].sent.some((f) => typeof f === 'string' && f.includes('"type":"join"') && f.includes('"room-1"')),
    ).toBe(true);

    // Counter stays non-zero until server confirms recovery via welcome/snapshot
    expect(onReconnected).not.toHaveBeenCalled();
    expect(net.getReconnectAttempts()).toBe(2);

    sockets[2].emitMessage(
      JSON.stringify({
        type: 'welcome',
        playerId: 'p1',
        roomId: 'room-1',
        mapName: 'pbcup',
        mapSource: 'bsp',
        maps: [],
        rooms: [],
        binaryEnabled: true,
      }),
    );

    expect(onReconnected).toHaveBeenCalledTimes(1);
    expect(net.getReconnectAttempts()).toBe(0);
    expect(net.getConnectionState()).toBe('connected');

    // A future Wi-Fi blip starts fresh from attempt 1 (600ms)!
    sockets[2].emitClose();
    expect(onReconnecting).toHaveBeenLastCalledWith(1, 5, 600);
    net.disconnect();
  });

  it('cancels all pending reconnect timers immediately on intentional disconnect() and never auto-reconnects', () => {
    const harness = createFakeTimerHarness();
    const sockets: FakeWebSocket[] = [];
    const onReconnecting = vi.fn();
    const onClose = vi.fn();
    const onExhausted = vi.fn();

    const net = new Dp3NetClient(
      {
        onOpen: () => {},
        onClose,
        onMessage: () => {},
        onSnapshot: () => {},
        onReconnecting,
        onReconnectExhausted: onExhausted,
      },
      {
        jitterRatio: 0,
        url: 'wss://play.er33t.com/ws',
        createWebSocket: (u) => {
          const ws = new FakeWebSocket(u);
          sockets.push(ws);
          return ws as unknown as WebSocket;
        },
        setTimeoutFn: harness.setTimeoutFn,
        clearTimeoutFn: harness.clearTimeoutFn,
        setIntervalFn: harness.setIntervalFn,
        clearIntervalFn: harness.clearIntervalFn,
      },
    );

    net.connect();
    sockets[0].emitOpen();
    sockets[0].emitClose();
    expect(onReconnecting).toHaveBeenCalledTimes(1);
    expect(harness.timers.size).toBe(1);

    // Explicit disconnect cancels pending timer & prevents any further sockets
    net.disconnect();
    expect(harness.timers.size).toBe(0);
    expect(net.getConnectionState()).toBe('disconnected');
    expect(net.getReconnectAttempts()).toBe(0);
    expect(sockets.length).toBe(1);

    // Explicit disconnect while open must not schedule reconnect even if close fires
    net.connect();
    sockets[1].emitOpen();
    net.disconnect();
    sockets[1].emitClose();
    expect(harness.timers.size).toBe(0);
    expect(onReconnecting).toHaveBeenCalledTimes(1);
    expect(onExhausted).not.toHaveBeenCalled();
  });
});

// ============================================================================
// 2. UNDERSTATED RECONNECT HUD PILL (reconnectBanner.ts)
// ============================================================================

describe('Wave 10 Phase 1: ReconnectBannerController (reconnectBanner.ts)', () => {
  it('renders eR33t Title Case states, handles 1.6s auto-fade, action buttons, and 0 idle DOM writes', () => {
    expect(RECONNECTED_FLASH_DURATION_MS).toBe(1600);
    expect(formatReconnectingMessage(2, 5)).toBe('Connection Lost · Reconnecting (2/5)...');

    // Headless safety without document
    const headless = new ReconnectBannerController({ document: null });
    expect(headless.mount(null)).toBe(false);
    expect(headless.showReconnecting(1, 5)).toBe(true);
    expect(headless.getMessage()).toBe('Connection Lost · Reconnecting (1/5)...');
    headless.dispose();

    const { doc, body, head } = createFakeDocument();
    const onLeaveMatch = vi.fn();
    const onReturnToLobby = vi.fn();

    const banner = new ReconnectBannerController({
      document: doc,
      onLeaveMatch,
      onReturnToLobby,
    });
    expect(banner.mount(body as unknown as HTMLElement)).toBe(true);

    const styleEl = head.querySelector(`#${RECONNECT_BANNER_STYLE_ID}`)!;
    expect(styleEl).not.toBeNull();
    expect(styleEl.textContent).not.toMatch(/backdrop-filter/i);
    expect(styleEl.textContent).not.toMatch(/text-transform\s*:\s*uppercase/i);

    // Hidden idle ticks incur strictly 0 DOM writes!
    expect(banner.getDomWriteCount()).toBe(0);
    expect(banner.tick(1000)).toBe(false);
    expect(banner.hide()).toBe(false);
    expect(banner.getDomWriteCount()).toBe(0);

    // Reconnecting state with Leave Match button
    expect(banner.showReconnecting(2, 5, true)).toBe(true);
    const root = body.querySelector(`#${RECONNECT_BANNER_ROOT_ID}`)!;
    const textEl = root.querySelector('.dp3-rb-text')!;
    const btnEl = root.querySelector('#dp3-reconnect-action-btn')!;
    expect(root.classList.contains('dp3-rb-hidden')).toBe(false);
    expect(root.dataset.phase).toBe('reconnecting');
    expect(textEl.textContent).toBe('Connection Lost · Reconnecting (2/5)...');
    expect(btnEl.textContent).toBe('Leave Match');
    expect(btnEl.classList.contains('dp3-rb-hidden')).toBe(false);

    // Identical state does 0 extra DOM writes
    const writesAfterShow = banner.getDomWriteCount();
    expect(banner.showReconnecting(2, 5, true)).toBe(false);
    expect(banner.getDomWriteCount()).toBe(writesAfterShow);

    btnEl.click();
    expect(onLeaveMatch).toHaveBeenCalledTimes(1);

    // Reconnected confirmation flash (auto-fades & hides after 1.6s)
    expect(banner.showReconnected(5000)).toBe(true);
    expect(root.dataset.phase).toBe('reconnected');
    expect(textEl.textContent).toBe('Reconnected · Back in Match');
    expect(btnEl.classList.contains('dp3-rb-hidden')).toBe(true);

    // Mid-flash tick -> 0 DOM writes
    const writesBeforeIdleTick = banner.getDomWriteCount();
    expect(banner.tick(5500)).toBe(false);
    expect(banner.getDomWriteCount()).toBe(writesBeforeIdleTick);

    // Enters fade window in final RECONNECTED_FADE_MS
    expect(banner.tick(5000 + RECONNECTED_FLASH_DURATION_MS - RECONNECTED_FADE_MS + 10)).toBe(true);
    expect(root.classList.contains('dp3-rb-fading')).toBe(true);

    // Auto-hides cleanly at 1600ms
    expect(banner.tick(6600)).toBe(true);
    expect(banner.isVisible()).toBe(false);
    expect(root.classList.contains('dp3-rb-hidden')).toBe(true);

    // Exhausted state -> Return to Lobby 1-click button
    expect(banner.showExhausted()).toBe(true);
    expect(root.dataset.phase).toBe('exhausted');
    expect(textEl.textContent).toBe('Connection Lost · Return to Lobby');
    expect(btnEl.textContent).toBe('Return to Lobby');
    btnEl.click();
    expect(onReturnToLobby).toHaveBeenCalledTimes(1);

    banner.dispose();
    expect(body.querySelector(`#${RECONNECT_BANNER_ROOT_ID}`)).toBeNull();
  });
});

// ============================================================================
// 3. CRISP 3 · 2 · 1 · Break! PRE-ROUND BREAKOUT HUD (dp2HudWidgets.ts)
// ============================================================================

describe('Wave 10 Phase 1: Crisp 3 · 2 · 1 · Break! Pre-Round Breakout HUD (dp2HudWidgets.ts)', () => {
  it('renders 3 -> 2 -> 1 -> 650ms green Break! flash with 0 DOM writes between integer seconds', () => {
    expect(BREAKOUT_FLASH_DURATION_MS).toBe(650);
    expect(formatBreakoutCountdown(2950)).toEqual({ phase: 'countdown', text: '3', secondsRemaining: 3 });
    expect(formatBreakoutCountdown(1400)).toEqual({ phase: 'countdown', text: '2', secondsRemaining: 2 });
    expect(formatBreakoutCountdown(250)).toEqual({ phase: 'countdown', text: '1', secondsRemaining: 1 });
    expect(formatBreakoutCountdown(0, true)).toEqual({ phase: 'break', text: 'Break!', secondsRemaining: 0 });
    expect(formatBreakoutCountdown(0, false)).toEqual({ phase: 'hidden', text: '', secondsRemaining: 0 });
    expect(formatPreRoundCountdown(3000)).toBe('3');
    expect(formatPreRoundCountdown(0, true)).toBe('Break!');
    expect(formatPreRoundCountdown(0)).toBe('');

    const prevDoc = (globalThis as { document?: unknown }).document;
    try {
      const { doc, body, head } = createFakeDocument();
      (globalThis as { document?: unknown }).document = doc;

      const hudRoot = new FakeElement('div');
      hudRoot.id = 'hud';
      const preRound = new FakeElement('div');
      preRound.id = 'preround-countdown';
      preRound.classList.add('hidden');
      hudRoot.appendChild(preRound);
      body.appendChild(hudRoot);

      let nowMs = 10_000;
      const widgets = new Dp2HudWidgets({ now: () => nowMs });
      widgets.mount(hudRoot as unknown as HTMLElement);

      const styleEl = head.querySelector(`#${DP2_HUD_BREAKOUT_STYLE_ID}`)!;
      expect(styleEl).not.toBeNull();
      expect(styleEl.textContent).not.toMatch(/backdrop-filter/i);

      // Joining mid-round with countdown=0 must NOT flash Break! and performs 0 DOM writes
      widgets.updatePreRoundCountdown(0, nowMs);
      expect(preRound.classList.contains('hidden')).toBe(true);
      expect(widgets.getPreRoundDomWriteCount()).toBe(0);

      // 3 -> multiple sub-second ticks -> strictly 1 DOM write for the entire second!
      widgets.updatePreRoundCountdown(2984, nowMs);
      expect(preRound.textContent).toBe('3');
      expect(preRound.classList.contains('hidden')).toBe(false);
      expect(preRound.classList.contains('is-countdown')).toBe(true);
      expect(preRound.classList.contains('go')).toBe(false);
      expect(widgets.getPreRoundDomWriteCount()).toBe(1);

      for (let ms = 2968; ms >= 2016; ms -= 16) {
        nowMs += 16;
        widgets.updatePreRoundCountdown(ms, nowMs);
      }
      expect(widgets.getPreRoundDomWriteCount()).toBe(1);

      // 2 -> 1
      nowMs += 16;
      widgets.updatePreRoundCountdown(1984, nowMs);
      expect(preRound.textContent).toBe('2');
      expect(widgets.getPreRoundDomWriteCount()).toBe(2);

      nowMs += 1000;
      widgets.updatePreRoundCountdown(984, nowMs);
      expect(preRound.textContent).toBe('1');
      expect(widgets.getPreRoundDomWriteCount()).toBe(3);

      // Countdown hits 0 -> crisp green Break! flash for 650ms
      nowMs += 1000;
      const breakStartMs = nowMs;
      widgets.updatePreRoundCountdown(0, breakStartMs);
      expect(preRound.textContent).toBe('Break!');
      expect(preRound.classList.contains('hidden')).toBe(false);
      expect(preRound.classList.contains('go')).toBe(true);
      expect(preRound.classList.contains('is-break')).toBe(true);
      expect(widgets.getPreRoundDomWriteCount()).toBe(4);

      // Still visible at +500ms with 0 extra DOM writes
      expect(widgets.tickPreRoundBreakFlash(breakStartMs + 500)).toBe(false);
      expect(preRound.classList.contains('hidden')).toBe(false);
      expect(widgets.getPreRoundDomWriteCount()).toBe(4);

      // Cleanly hides at +650ms
      expect(widgets.tickPreRoundBreakFlash(breakStartMs + 650)).toBe(true);
      expect(preRound.classList.contains('hidden')).toBe(true);
      expect(preRound.classList.contains('go')).toBe(false);
      expect(widgets.getPreRoundDomWriteCount()).toBe(5);

      // Subsequent idle ticks incur strictly 0 DOM writes
      expect(widgets.tickPreRoundBreakFlash(breakStartMs + 2000)).toBe(false);
      expect(widgets.getPreRoundDomWriteCount()).toBe(5);

      widgets.dispose();
    } finally {
      if (prevDoc === undefined) delete (globalThis as { document?: unknown }).document;
      else (globalThis as { document?: unknown }).document = prevDoc;
    }
  });
});

// ============================================================================
// 4. OPEN-SOURCE, XSS, ZERO-BLUR & WEBGPU HYGIENE GUARDRAILS
// ============================================================================

describe('Wave 10 Phase 1: Hygiene & Guardrails', () => {
  it('enforces zero raw HTML sinks, zero backdrop-filter, zero personal paths, and zero bare three imports', () => {
    const files = [
      path.join(REPO_ROOT, 'apps', 'client', 'src', 'net', 'clientNet.ts'),
      path.join(REPO_ROOT, 'apps', 'client', 'src', 'ui', 'reconnectBanner.ts'),
      path.join(REPO_ROOT, 'apps', 'client', 'src', 'ui', 'dp2HudWidgets.ts'),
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
