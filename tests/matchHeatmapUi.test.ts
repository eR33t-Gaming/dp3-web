import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  HEATMAP_LAYERS,
  HEATMAP_LAYER_LABELS,
  MHC_STYLE_ELEMENT_ID,
  MatchHeatmapCardController,
  buildClipboardRecapText,
  computeHeatmapCellColors,
  computeHitZonePercentages,
  formatMatchDuration,
  formatTimeAgo,
  renderHeatmapToCanvas,
  sampleHeatmapPalette,
  smoothHeatmapGrid,
  type CanvasContext2DLike,
  type CanvasLike,
  type ClientMatchHeatmapData,
  type ClientRecentMatchRecord,
  type HeatmapLayerId,
} from '../apps/client/src/ui/matchHeatmapCard.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const CARD_PATH = path.join(REPO_ROOT, 'apps', 'client', 'src', 'ui', 'matchHeatmapCard.ts');

// ============================================================================
// LIGHTWEIGHT FAKE DOM & CANVAS2D HARNESS (ZERO BROWSER / ZERO JSDOM)
// ============================================================================

interface FillRectCall {
  x: number;
  y: number;
  w: number;
  h: number;
  fillStyle: string;
}

function createMockCanvas(width = 256, height = 256) {
  const fillRects: FillRectCall[] = [];
  let clearCount = 0;
  let strokeCount = 0;
  const ctx: CanvasContext2DLike = {
    fillStyle: '#000000',
    strokeStyle: '#000000',
    lineWidth: 1,
    globalAlpha: 1,
    clearRect() {
      clearCount++;
    },
    fillRect(x, y, w, h) {
      fillRects.push({ x, y, w, h, fillStyle: String(ctx.fillStyle) });
    },
    beginPath() {},
    moveTo() {},
    lineTo() {},
    stroke() {
      strokeCount++;
    },
  };
  const canvas: CanvasLike = {
    width,
    height,
    getContext(contextId: '2d') {
      return contextId === '2d' ? ctx : null;
    },
  };
  return {
    canvas,
    ctx,
    fillRects,
    getClearCount: () => clearCount,
    getStrokeCount: () => strokeCount,
  };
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
  toString(): string {
    return Array.from(this.set).join(' ');
  }
}

class FakeElement {
  readonly tagName: string;
  id = '';
  type = '';
  title = '';
  disabled = false;
  width = 256;
  height = 256;
  readonly classList = new FakeClassList();
  readonly style: Record<string, string> & { setProperty: (k: string, v: string) => void };
  readonly dataset: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  hidden = false;
  readonly children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  parentNode: FakeElement | null = null;
  private _textContent = '';
  private readonly listeners = new Map<string, Set<(ev: unknown) => void>>();
  private readonly mockCanvas = createMockCanvas(256, 256);

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
    const s: Record<string, string> & { setProperty: (k: string, v: string) => void } = {
      setProperty(k: string, v: string) {
        s[k] = v;
      },
    };
    this.style = s;
  }

  get className(): string {
    return this.classList.toString();
  }

  set className(val: string) {
    for (const old of this.classList.toString().split(/\s+/)) {
      if (old) this.classList.remove(old);
    }
    for (const tok of val.split(/\s+/)) {
      if (tok) this.classList.add(tok);
    }
  }

  get textContent(): string {
    if (this.children.length === 0) return this._textContent;
    return this._textContent + this.children.map((c) => c.textContent).join('');
  }

  set textContent(val: string | null) {
    this._textContent = val ?? '';
    for (const c of this.children) {
      c.parentElement = null;
      c.parentNode = null;
    }
    this.children.length = 0;
  }

  get innerHTML(): string {
    return '';
  }

  set innerHTML(_val: string) {
    throw new Error('XSS VIOLATION: innerHTML setter must never be called!');
  }

  get firstChild(): FakeElement | null {
    return this.children[0] ?? null;
  }

  appendChild<T extends FakeElement>(child: T): T {
    if (child.parentElement) child.parentElement.removeChild(child);
    child.parentElement = this;
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  removeChild<T extends FakeElement>(child: T): T {
    const idx = this.children.indexOf(child);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      child.parentElement = null;
      child.parentNode = null;
    }
    return child;
  }

  replaceChildren(...nodes: FakeElement[]): void {
    for (const c of this.children) {
      c.parentElement = null;
      c.parentNode = null;
    }
    this.children.length = 0;
    for (const n of nodes) this.appendChild(n);
  }

  remove(): void {
    if (this.parentElement) this.parentElement.removeChild(this);
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
    if (name === 'id') this.id = value;
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  addEventListener(type: string, fn: (ev: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: (ev: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  listenerCount(type?: string): number {
    if (type) return this.listeners.get(type)?.size ?? 0;
    let n = 0;
    for (const s of this.listeners.values()) n += s.size;
    return n;
  }

  click(): void {
    const set = this.listeners.get('click');
    if (!set) return;
    for (const fn of [...set]) {
      fn({ type: 'click', target: this, currentTarget: this, preventDefault() {} });
    }
  }

  getContext(id: '2d'): CanvasContext2DLike | null {
    return this.tagName === 'CANVAS' ? this.mockCanvas.canvas.getContext(id) : null;
  }

  findAll(pred: (el: FakeElement) => boolean, out: FakeElement[] = []): FakeElement[] {
    if (pred(this)) out.push(this);
    for (const c of this.children) c.findAll(pred, out);
    return out;
  }

  findByClass(cls: string): FakeElement[] {
    return this.findAll((el) => el.classList.contains(cls));
  }
}

function installFakeDocument() {
  const head = new FakeElement('head');
  const body = new FakeElement('body');
  const doc = {
    head,
    body,
    createElement(tag: string) {
      return new FakeElement(tag);
    },
    createElementNS(_ns: string, tag: string) {
      return new FakeElement(tag);
    },
    getElementById(id: string): FakeElement | null {
      return (
        head.findAll((el) => el.id === id)[0] ??
        body.findAll((el) => el.id === id)[0] ??
        null
      );
    },
  };
  const prevDoc = (globalThis as Record<string, unknown>).document;
  (globalThis as Record<string, unknown>).document = doc;
  return {
    doc,
    head,
    body,
    restore() {
      if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = prevDoc;
    },
  };
}

// ============================================================================
// TEST FIXTURES (2-TEAM & 4-TEAM RECENT MATCH RECORDS)
// ============================================================================

function makeHeatmap(overrides?: Partial<ClientMatchHeatmapData>): ClientMatchHeatmapData {
  const elims = new Array<number>(1024).fill(0);
  const flags = new Array<number>(1024).fill(0);
  const shots = new Array<number>(1024).fill(0);
  elims[31 * 32 + 0] = 255; // (minX, maxY) -> top-left corner
  elims[0 * 32 + 31] = 128; // (maxX, minY) -> bottom-right corner
  flags[16 * 32 + 16] = 255;
  shots[8 * 32 + 20] = 255;
  return {
    width: 32,
    height: 32,
    bounds: { minX: -1024, maxX: 1024, minY: -1024, maxY: 1024 },
    layers: { eliminations: elims, flagPaths: flags, shotHotZones: shots },
    peakValues: { eliminations: 6, flagPaths: 14, shotHotZones: 42 },
    ...overrides,
  };
}

function makeSampleMatch(overrides?: Partial<ClientRecentMatchRecord>): ClientRecentMatchRecord {
  return {
    matchId: 'match-pbcup-1',
    roomId: 'room-1',
    scrimSlug: 'er33t-scrim',
    mapName: 'pbcup',
    mapTitle: 'Arctic Paint',
    mode: 'ctf',
    startedAtMs: 1_000_000,
    endedAtMs: 1_272_000,
    durationMs: 272_000,
    activeTeamCount: 2,
    scores: { 1: 5, 2: 3 },
    teamColors: { 1: 'purple', 2: 'blue' },
    winningTeam: 1,
    roundsPlayed: 8,
    finalized: true,
    mvp: {
      playerId: 'p1',
      name: 'Blitz',
      team: 1,
      mvpScore: 42.5,
      kills: 14,
      captures: 3,
      accuracyPct: 48.2,
      bestStreak: 5,
    },
    totals: {
      shotsFired: 410,
      directHits: 120,
      accuracyPct: 29.3,
      kills: 24,
      captures: 8,
      returns: 5,
      flagGrabs: 12,
      positionSamples: 60,
    },
    players: [
      {
        id: 'p1',
        name: 'Blitz',
        team: 1,
        isBot: false,
        shotsFired: 112,
        directHits: 54,
        accuracyPct: 48.2,
        hitZones: { head: 12, torso: 26, arm: 10, leg: 6 },
        kills: 14,
        deaths: 4,
        captures: 3,
        returns: 2,
        assists: 3,
        bestStreak: 5,
        favoriteMarker: 'autococker',
        mvpScore: 42.5,
      },
      {
        id: 'p2',
        name: 'Jitspoe',
        team: 2,
        isBot: true,
        shotsFired: 90,
        directHits: 30,
        accuracyPct: 33.3,
        hitZones: { head: 4, torso: 16, arm: 6, leg: 4 },
        kills: 8,
        deaths: 9,
        captures: 1,
        returns: 1,
        assists: 2,
        bestStreak: 3,
        favoriteMarker: 'automag',
        mvpScore: 22.0,
      },
    ],
    heatmap: makeHeatmap(),
    highlights: [
      {
        id: 1,
        kind: 'multi_kill',
        timestampMs: 1_045_000,
        playerId: 'p1',
        playerName: 'Blitz',
        team: 1,
        label: 'Triple Kill',
        description: 'Blitz strung together 3 eliminations in 3.2s',
        count: 3,
      },
      {
        id: 2,
        kind: 'decisive_capture',
        timestampMs: 1_268_000,
        playerId: 'p1',
        playerName: 'Blitz',
        team: 1,
        label: 'Decisive Capture',
        description: 'Blitz capped the winning flag (5-3)',
      },
    ],
    discordRecap: {
      title: 'DP3 Match Recap — Arctic Paint',
      subtitle: 'CTF · 4:32 · Scrim er33t-scrim',
      summaryLine: 'Purple defeated Blue 5-3',
      colorHex: 0xc084fc,
      fields: [{ name: 'MVP', value: 'Blitz (14K / 3C / 48.2%)', inline: true }],
      highlights: ['0:45 — Triple Kill: Blitz'],
      footer: 'DP3-Web · Scrim er33t-scrim',
      markdown: '**DP3 Match Recap — Arctic Paint**\nPurple defeated Blue 5-3\nMVP: Blitz (14K / 3C)',
    },
    ...overrides,
  };
}

// ============================================================================
// 1. STATIC SECURITY, ZERO SERVER IMPORTS & MIT HYGIENE GUARDRAILS
// ============================================================================

describe('Wave 5 Heatmap Card: Static security, zero server imports & MIT hygiene', () => {
  it('has zero innerHTML sinks, zero server imports, zero backdrop-filter, zero bare three, & zero user paths', () => {
    const src = fs.readFileSync(CARD_PATH, 'utf8');

    expect(src).not.toMatch(/\binnerHTML\b|\bouterHTML\b|\binsertAdjacentHTML\b|document\.write/);
    expect(src).not.toMatch(/apps\/server|matchAnalytics/);
    expect(src).not.toMatch(/backdrop-filter\s*:/i);
    expect(src).not.toMatch(/(?:import|export)\s+[^'"]*from\s+['"]three['"]/);
    expect(src).not.toMatch(/[A-Za-z]:\\Users\\/);
    expect(src).not.toMatch(/\/Users\/[a-z0-9_-]+\//i);
  });
});

// ============================================================================
// 2. THERMAL PALETTES & CANVAS2D HEATMAP RENDERING
// ============================================================================

describe('Wave 5 Heatmap Card: Thermal palettes & Canvas2D rendering', () => {
  it('generates distinct thermal palettes for all 3 layers with transparent 0 and bright 255 peaks', () => {
    expect(HEATMAP_LAYERS).toEqual(['eliminations', 'flagPaths', 'shotHotZones']);
    expect(HEATMAP_LAYER_LABELS.eliminations).toBe('Eliminations');

    for (const layer of HEATMAP_LAYERS) {
      const zero = sampleHeatmapPalette(0, layer);
      expect(zero.a, `${layer} zero alpha`).toBe(0);

      const peak = sampleHeatmapPalette(255, layer);
      expect(peak.a, `${layer} peak alpha`).toBe(255);
      expect(Math.max(peak.r, peak.g, peak.b), `${layer} peak brightness`).toBeGreaterThanOrEqual(240);

      const rgba = computeHeatmapCellColors([0, 64, 128, 255], layer);
      expect(rgba).toBeInstanceOf(Uint8ClampedArray);
      expect(rgba.length).toBe(16);
      expect(rgba[3]).toBe(0); // 0 cell transparent
      expect(rgba[15]).toBe(255); // 255 cell opaque
    }

    // Distinct mid-ramp hues across the 3 layers
    const elimMid = sampleHeatmapPalette(128, 'eliminations');
    const flagMid = sampleHeatmapPalette(128, 'flagPaths');
    const shotMid = sampleHeatmapPalette(128, 'shotHotZones');
    expect(elimMid.r).toBeGreaterThan(elimMid.b);
    expect(flagMid.b).toBeGreaterThan(flagMid.r);
    expect(shotMid.g).toBeGreaterThan(shotMid.b);
  });

  it('renders 32x32 grids to mock Canvas2D with top-down Q2 XY orientation, zero-grid safety, & smoothing toggle', () => {
    // 1. All-zero grid
    const emptyCanvas = createMockCanvas(256, 256);
    const zeroHm = makeHeatmap({
      layers: {
        eliminations: new Array(1024).fill(0),
        flagPaths: new Array(1024).fill(0),
        shotHotZones: new Array(1024).fill(0),
      },
      peakValues: { eliminations: 0, flagPaths: 0, shotHotZones: 0 },
    });
    const resZero = renderHeatmapToCanvas(emptyCanvas.canvas, zeroHm, 'eliminations');
    expect(resZero.renderedCells).toBe(1024);
    expect(resZero.nonZeroCells).toBe(0);
    expect(resZero.peak).toBe(0);
    expect(emptyCanvas.getStrokeCount()).toBeGreaterThan(0); // tactical gridlines drawn

    // 2. Q2 top-down orientation: (gx=0, gy=31) -> (x=0, y=0) and (gx=31, gy=0) -> (x=248, y=248)
    const hm = makeHeatmap();
    const crisp = createMockCanvas(256, 256);
    const resCrisp = renderHeatmapToCanvas(crisp.canvas, hm, 'eliminations', { smooth: false });
    expect(resCrisp.renderedCells).toBe(1024);
    expect(resCrisp.nonZeroCells).toBe(2);
    expect(resCrisp.peak).toBe(6);

    const cellRects = crisp.fillRects.filter((r) => r.w === 8 && r.h === 8);
    expect(cellRects.some((r) => r.x === 0 && r.y === 0)).toBe(true); // (minX, maxY) -> top-left
    expect(cellRects.some((r) => r.x === 248 && r.y === 248)).toBe(true); // (maxX, minY) -> bottom-right

    // 3. Smoothing spreads a single impulse cleanly to neighbor cells
    const singleGrid = new Array<number>(1024).fill(0);
    singleGrid[16 * 32 + 16] = 255;
    const smoothed = smoothHeatmapGrid(singleGrid, 32, 32);
    expect(smoothed[16 * 32 + 16]).toBeGreaterThan(0);
    expect(smoothed[16 * 32 + 15]).toBeGreaterThan(0);
    expect(smoothed[15 * 32 + 16]).toBeGreaterThan(0);

    const smoothCanvas = createMockCanvas(256, 256);
    const resSmooth = renderHeatmapToCanvas(smoothCanvas.canvas, hm, 'flagPaths', { smooth: true });
    expect(resSmooth.nonZeroCells).toBeGreaterThan(1);

    // 4. All 3 layers render cleanly
    for (const layer of HEATMAP_LAYERS) {
      const c = createMockCanvas(256, 256);
      const r = renderHeatmapToCanvas(c.canvas, hm, layer);
      expect(r.renderedCells).toBe(1024);
      expect(r.nonZeroCells).toBeGreaterThan(0);
    }
  });
});

// ============================================================================
// 3. PURE HELPERS (HIT-ZONE PERCENTAGES, DURATION, TIME AGO, CLIPBOARD RECAP)
// ============================================================================

describe('Wave 5 Heatmap Card: Pure formatting & hit-zone percentage helpers', () => {
  it('computes largest-remainder hit-zone percentages summing strictly to 100 (or all 0 when empty)', () => {
    expect(computeHitZonePercentages({ head: 0, torso: 0, arm: 0, leg: 0 })).toEqual({
      head: 0,
      torso: 0,
      arm: 0,
      leg: 0,
      total: 0,
    });

    const thirds = computeHitZonePercentages({ head: 1, torso: 1, arm: 1, leg: 0 });
    expect(thirds.total).toBe(3);
    expect(thirds.head + thirds.torso + thirds.arm + thirds.leg).toBe(100);

    const uneven = computeHitZonePercentages({ head: 7, torso: 13, arm: 5, leg: 4 });
    expect(uneven.total).toBe(29);
    expect(uneven.head + uneven.torso + uneven.arm + uneven.leg).toBe(100);
    expect(uneven.torso).toBeGreaterThan(uneven.head);
  });

  it('formats match durations, relative time ago, & clipboard Discord recaps cleanly', () => {
    expect(formatMatchDuration(272_000)).toBe('4:32');
    expect(formatMatchDuration(3_735_000)).toBe('1:02:15');
    expect(formatMatchDuration(0)).toBe('0:00');
    expect(formatMatchDuration(-500)).toBe('0:00');

    expect(formatTimeAgo(990_000, 1_000_000)).toMatch(/just now|10s ago/i);
    expect(formatTimeAgo(700_000, 1_000_000)).toMatch(/5m ago/i);

    const withRecap = makeSampleMatch();
    expect(buildClipboardRecapText(withRecap)).toBe(withRecap.discordRecap!.markdown);

    const withoutRecap = makeSampleMatch({ discordRecap: undefined });
    const fallback = buildClipboardRecapText(withoutRecap);
    expect(fallback).toContain('Arctic Paint');
    expect(fallback).toContain('Blitz');
  });
});

// ============================================================================
// 4. MatchHeatmapCardController LIFECYCLE, MODES, CLIPBOARD & XSS SAFETY
// ============================================================================

describe('Wave 5 Heatmap Card: MatchHeatmapCardController DOM lifecycle & XSS neutralization', () => {
  it('supports browser mode fetch/selection, layer tabs, 4-team scores, clipboard copy, empty/error states, & destroy()', async () => {
    const env = installFakeDocument();
    try {
      const host = new FakeElement('div');
      env.body.appendChild(host);

      const m1 = makeSampleMatch({ matchId: 'm1', mapTitle: 'Arctic Paint' });
      const m2 = makeSampleMatch({
        matchId: 'm2',
        mapName: 'kaos',
        mapTitle: 'Kaos 4-Team',
        activeTeamCount: 4,
        scores: { 1: 4, 2: 2, 3: 5, 4: 1 },
        teamColors: { 1: 'red', 2: 'blue', 3: 'yellow', 4: 'purple' },
        winningTeam: 3,
      });

      const clipboardWrite = vi.fn(async () => undefined);
      const mockFetch = vi.fn(async () =>
        new Response(JSON.stringify({ ok: true, matches: [m1, m2], count: 2 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      ) as unknown as typeof fetch;

      const ctrl = new MatchHeatmapCardController(host as unknown as HTMLElement, {
        mode: 'browser',
        fetchImpl: mockFetch,
        clipboardWrite,
      });

      // Style tag injected idempotently
      expect(env.doc.getElementById(MHC_STYLE_ELEMENT_ID)).not.toBeNull();

      await ctrl.fetchRecentMatches('/api/matches/recent');
      expect(ctrl.getState().matchesCount).toBe(2);
      expect(ctrl.getSelectedMatch()?.matchId).toBe('m1');

      // Switch to 2nd match (4-team Kaos) via match selector pill
      const pills = host.findByClass('mhc-match-pill');
      expect(pills.length).toBe(2);
      pills[1].click();
      expect(ctrl.getSelectedMatch()?.matchId).toBe('m2');
      expect(host.findByClass('mhc-score-pill').length).toBe(4);

      // Layer switcher tabs work cleanly (re-query live DOM after re-render)
      expect(host.findByClass('mhc-layer-tab').length).toBe(3);
      host.findByClass('mhc-layer-tab')[1].click();
      expect(ctrl.getState().layer).toBe('flagPaths' as HeatmapLayerId);
      host.findByClass('mhc-layer-tab')[2].click();
      expect(ctrl.getState().layer).toBe('shotHotZones' as HeatmapLayerId);

      // Smooth toggle works
      const smoothBtn = host.findByClass('mhc-smooth-btn')[0];
      expect(smoothBtn).toBeDefined();
      const prevSmooth = ctrl.getState().smooth;
      smoothBtn.click();
      expect(ctrl.getState().smooth).toBe(!prevSmooth);

      // Copy Discord Recap button invokes clipboard & shows "Copied!" feedback
      const copyBtn = host.findByClass('mhc-copy-btn')[0];
      expect(copyBtn).toBeDefined();
      const copied = await ctrl.copyCurrentRecap();
      expect(copied.ok).toBe(true);
      expect(copied.text).toBe(m2.discordRecap!.markdown);
      expect(clipboardWrite).toHaveBeenCalledWith(m2.discordRecap!.markdown);
      expect(host.findByClass('mhc-copy-btn')[0].textContent).toMatch(/copied/i);

      // Graceful empty state
      const emptyFetch = vi.fn(async () =>
        new Response(JSON.stringify({ ok: true, matches: [], count: 0 }), { status: 200 }),
      ) as unknown as typeof fetch;
      await ctrl.fetchRecentMatches('/api/matches/recent', emptyFetch);
      expect(ctrl.getState().matchesCount).toBe(0);
      expect(host.findByClass('mhc-status-empty').length).toBe(1);

      // Graceful fetch error state
      const errFetch = vi.fn(async () => new Response('boom', { status: 500 })) as unknown as typeof fetch;
      await ctrl.fetchRecentMatches('/api/matches/recent', errFetch);
      expect(ctrl.getState().error).not.toBeNull();
      expect(host.findByClass('mhc-status-error').length).toBe(1);

      // destroy() cleans up host DOM & listeners cleanly
      ctrl.destroy();
      expect(host.children.length).toBe(0);
    } finally {
      env.restore();
    }
  });

  it('shows the two medal plays during a vote and keeps stats open while switching heatmap layers', () => {
    const env = installFakeDocument();
    try {
      const host = new FakeElement('div');
      const ctrl = new MatchHeatmapCardController(host as unknown as HTMLElement, { mode: 'compact' });
      const match = makeSampleMatch({
        highlights: [
          { id: 1, kind: 'multi_kill', timestampMs: 1_030_000, medal: 'mega', label: 'Mega Kill',
            description: 'Blitz chained 5 tags', spotlight: 2 },
          { id: 2, kind: 'medal', timestampMs: 1_040_000, medal: 'breakthrough', label: 'Breakthrough',
            description: 'Blitz tagged two defenders on a scoring run', spotlight: 1 },
        ],
      });
      ctrl.renderMatch(match);
      const byClass = (key: string) => host.findByClass('mhc-' + key)[0];
      expect(byClass('spotlights').findByClass('mhc-hl-kind').map(el => el.textContent))
        .toEqual(['Breakthrough', 'Mega Kill']);
      expect(host.findByClass('mhc-featured')).toHaveLength(2);
      expect(byClass('body').hidden).toBe(true);
      byClass('details-toggle').click();
      expect(byClass('body').hidden).toBe(false);
      host.findByClass('mhc-layer-tab')[1].click();
      expect(byClass('details-toggle').getAttribute('aria-expanded')).toBe('true');
      ctrl.renderMatch({ ...match, matchId: 'match-2' });
      expect(byClass('body').hidden).toBe(true);
      ctrl.destroy();
    } finally {
      env.restore();
    }
  });

  it('renders compact mode cleanly and strictly neutralizes XSS payloads in all user/match strings', () => {
    const env = installFakeDocument();
    try {
      const host = new FakeElement('div');
      env.body.appendChild(host);

      const xssPayload = '<img src=x onerror=alert(1)>';
      const scriptPayload = '<script>window.__pwn=1</script>';
      const hostileMatch = makeSampleMatch({
        mapTitle: `Arena ${xssPayload}`,
        scrimSlug: `scrim-${scriptPayload}`,
        mvp: {
          playerId: 'p1',
          name: xssPayload,
          team: 1,
          mvpScore: 50,
          kills: 10,
          captures: 2,
          accuracyPct: 50,
          bestStreak: 4,
        },
        players: [
          {
            ...makeSampleMatch().players[0],
            name: xssPayload,
          },
        ],
        highlights: [
          {
            id: 1,
            kind: 'multi_kill',
            timestampMs: 1_010_000,
            playerId: 'p1',
            playerName: xssPayload,
            team: 1,
            label: `Triple ${xssPayload}`,
            description: `Boom ${scriptPayload}`,
            count: 3,
          },
        ],
      });

      const ctrl = new MatchHeatmapCardController(host as unknown as HTMLElement, {
        mode: 'compact',
      });
      ctrl.renderMatch(hostileMatch);

      // Compact mode omits browser match-selector bar
      expect(host.findByClass('mhc-browser-bar').length).toBe(0);
      expect(host.findByClass('mhc-mode-compact').length).toBe(1);

      // Zero injected <img> or <script> tags exist anywhere in the rendered subtree!
      expect(host.findAll((el) => el.tagName === 'IMG' || el.tagName === 'SCRIPT')).toEqual([]);

      // Untrusted strings appear strictly as literal escaped textContent
      const renderedText = host.textContent;
      expect(renderedText).toContain(xssPayload);
      expect(renderedText).toContain(scriptPayload);

      ctrl.destroy();
    } finally {
      env.restore();
    }
  });
});
