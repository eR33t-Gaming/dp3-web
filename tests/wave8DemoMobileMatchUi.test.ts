import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { buildBuiltinSpeedballMap } from '../packages/bsp/src/index.js';
import {
  MatchWorld,
  type WorldSnapshot,
  encodeBinarySnapshot,
} from '../packages/sim/src/index.js';
import {
  DEFAULT_KEYFRAME_INTERVAL,
  DEMO_FORMAT_VERSION,
  DM2_CS,
  DM2_EF,
  DM2_MAX_PROJECTILE_SPEED_UPS,
  DM2_MAX_PROJECTILE_STEP_DIST,
  DM2_PROTOCOL_VERSION,
  DM2_SVC,
  DM2_U,
  DemoPlayer,
  PROJECTILE_SNAP_DIST,
  REPLAY_UI_CSS,
  REPLAY_UI_ROOT_ID,
  REPLAY_UI_STYLE_ID,
  ReplayUi,
  computeScrubProgressFromClientX,
  convertDm2BytesToParsedDemo,
  decodeDemoFrameAt,
  encodeDemoContainer,
  resolveDm2FlagColorFromSkinNum,
  type DemoFrameRecord,
  type DemoHeader,
} from '../apps/client/src/replay/index.js';
import {
  ArenaLeaderboardController,
  LEADERBOARD_CATEGORIES,
  LEADERBOARD_CATEGORY_LABELS,
  MatchHeatmapCardController,
  SAFE_MATCH_ID_RE,
  buildMatchShareUrl,
  isSafeMatchId,
  normalizeLeaderboardEntry,
  parseMatchPermalink,
  type CanvasContext2DLike,
  type CanvasLike,
  type ClientLeaderboardResponse,
  type ClientRecentMatchRecord,
} from '../apps/client/src/ui/matchHeatmapCard.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const REPLAY_UI_PATH = path.join(REPO_ROOT, 'apps', 'client', 'src', 'replay', 'replayUi.ts');
const MATCH_CARD_PATH = path.join(REPO_ROOT, 'apps', 'client', 'src', 'ui', 'matchHeatmapCard.ts');
const DM2_CONVERTER_PATH = path.join(REPO_ROOT, 'apps', 'client', 'src', 'replay', 'dm2Converter.ts');
const DEMO_PLAYER_PATH = path.join(REPO_ROOT, 'apps', 'client', 'src', 'replay', 'demoPlayer.ts');

function findPortablePballDir(): string | null {
  const candidates = [
    process.env.DP3_PBALL_DIR,
    path.resolve(REPO_ROOT, '..', 'DP3', 'DP3-RTX-main', 'Q2RTX', 'pball'),
    path.resolve(REPO_ROOT, '..', 'DP3', 'digitalpaintball', 'paintball2', 'pball'),
  ].filter((v): v is string => Boolean(v));
  return candidates.find((d) => fs.existsSync(path.join(d, 'demos'))) ?? null;
}

// ============================================================================
// PORTABLE SYNTHETIC PROTOCOL-34 `.dm2` BINARY WRITER (100% OFFLINE!)
// ============================================================================

class Dm2PacketWriter {
  private readonly buf: number[] = [];

  u8(v: number): this {
    this.buf.push(v & 0xff);
    return this;
  }

  u16(v: number): this {
    this.buf.push(v & 0xff, (v >>> 8) & 0xff);
    return this;
  }

  i16(v: number): this {
    return this.u16(v & 0xffff);
  }

  i32(v: number): this {
    this.buf.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
    return this;
  }

  coord(worldUnits: number): this {
    return this.i16(Math.round(worldUnits * 8));
  }

  cstring(text: string): this {
    for (let i = 0; i < text.length; i++) {
      this.buf.push(text.charCodeAt(i) & 0xff);
    }
    this.buf.push(0);
    return this;
  }

  bytes(): Uint8Array {
    return new Uint8Array(this.buf);
  }
}

function packDm2Blocks(blocks: Uint8Array[]): Uint8Array {
  let total = 4; // EOF (-1)
  for (const b of blocks) total += 4 + b.byteLength;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  let off = 0;
  for (const b of blocks) {
    dv.setInt32(off, b.byteLength, true);
    off += 4;
    out.set(b, off);
    off += b.byteLength;
  }
  dv.setInt32(off, -1, true);
  return out;
}

interface SyntheticEntitySpec {
  num: number;
  origin: [number, number, number];
  oldOrigin?: [number, number, number];
  modelIndex?: number;
  modelIndex2?: number;
  modelIndex3?: number;
  skinNum?: number;
  effects?: number;
  solid?: number;
}

function writeDm2Entity(w: Dm2PacketWriter, e: SyntheticEntitySpec): void {
  let bits =
    DM2_U.ORIGIN1 |
    DM2_U.ORIGIN2 |
    DM2_U.ORIGIN3 |
    DM2_U.MODEL |
    DM2_U.SOLID;
  if (e.oldOrigin) bits |= DM2_U.OLDORIGIN;
  if (e.modelIndex2) bits |= DM2_U.MODEL2;
  if (e.modelIndex3) bits |= DM2_U.MODEL3;
  if (e.skinNum !== undefined) bits |= DM2_U.SKIN8;
  if (e.effects !== undefined) bits |= DM2_U.EFFECTS8;
  if (e.num >= 256) bits |= DM2_U.NUMBER16;
  if (bits & 0xff00) bits |= DM2_U.MOREBITS1;
  if (bits & 0xff0000) bits |= DM2_U.MOREBITS2;
  if (bits & 0xff000000) bits |= DM2_U.MOREBITS3;

  w.u8(bits & 0xff);
  if (bits & DM2_U.MOREBITS1) w.u8((bits >>> 8) & 0xff);
  if (bits & DM2_U.MOREBITS2) w.u8((bits >>> 16) & 0xff);
  if (bits & DM2_U.MOREBITS3) w.u8((bits >>> 24) & 0xff);

  if (bits & DM2_U.NUMBER16) w.u16(e.num);
  else w.u8(e.num);

  w.u8(e.modelIndex ?? 0);
  if (bits & DM2_U.MODEL2) w.u8(e.modelIndex2 ?? 0);
  if (bits & DM2_U.MODEL3) w.u8(e.modelIndex3 ?? 0);
  if (bits & DM2_U.SKIN8) w.u8((e.skinNum ?? 0) & 0xff);
  if (bits & DM2_U.EFFECTS8) w.u8((e.effects ?? 0) & 0xff);

  w.coord(e.origin[0]).coord(e.origin[1]).coord(e.origin[2]);
  if (e.oldOrigin) {
    w.coord(e.oldOrigin[0]).coord(e.oldOrigin[1]).coord(e.oldOrigin[2]);
  }
  w.u16(e.solid ?? 0);
}

function buildSyntheticDm2WithFlagsAndBalls(): Uint8Array {
  const blocks: Uint8Array[] = [];

  // Block 0: ServerData + ConfigStrings (pbcup purple vs blue, generic flag model + paintball model)
  const b0 = new Dm2PacketWriter();
  b0.u8(DM2_SVC.SERVERDATA)
    .i32(DM2_PROTOCOL_VERSION)
    .i32(1)
    .u8(1)
    .cstring('pball')
    .i16(0) // POV client 0 (entity 1)
    .cstring('Paintball Cup');

  const writeCs = (idx: number, val: string) => {
    b0.u8(DM2_SVC.CONFIGSTRING).u16(idx).cstring(val);
  };
  writeCs(DM2_CS.MODELS + 1, 'maps/pbcup.bsp');
  writeCs(DM2_CS.MODELS + 2, 'models/items/flag/tris.md2'); // Generic flag model (skinNum determines color!)
  writeCs(DM2_CS.MODELS + 3, 'models/paint/ball.md2'); // Airborne paintball projectile
  writeCs(DM2_CS.MODELS + 4, 'models/weapons/g_autoc/tris.md2');
  writeCs(DM2_CS.PLAYERSKINS + 0, 'Blitz\\male/pbp'); // Team 1 purple
  writeCs(DM2_CS.PLAYERSKINS + 1, 'Rival\\male/pbb'); // Team 2 blue
  writeCs(DM2_CS.TEAMINDEXES, '\x03\x02'); // Team 1 = purple (3), Team 2 = blue (2)
  writeCs(DM2_CS.GAMETYPE, 'Gametype: 2'); // CTF
  blocks.push(b0.bytes());

  const writeFrame = (frameNum: number, entities: SyntheticEntitySpec[]) => {
    const fw = new Dm2PacketWriter();
    fw.u8(DM2_SVC.FRAME).i32(frameNum).i32(-1).u8(0).u8(0); // uncompressed full frame
    fw.u8(DM2_SVC.PLAYERINFO).u16(0).i32(0); // empty playerstate delta + 0 statBits
    fw.u8(DM2_SVC.PACKETENTITIES);
    for (const ent of entities) {
      writeDm2Entity(fw, ent);
    }
    fw.u8(0).u8(0); // entity end marker (bits=0, num=0)
    blocks.push(fw.bytes());
  };

  // Frame 1: Both world flags visible (generic model + skinNum 5=purple, skinNum 2=blue) + ball flying normally (180u in 100ms = 1800 u/s)
  writeFrame(1, [
    { num: 1, origin: [-200, 0, 24], modelIndex: 255, modelIndex2: 4, solid: 6160 },
    { num: 2, origin: [200, 0, 24], modelIndex: 255, modelIndex2: 4, solid: 6160 },
    { num: 40, origin: [-450, 0, 24], modelIndex: 2, skinNum: 5, solid: 0 }, // Purple flag (team 1)
    { num: 41, origin: [450, 0, 24], modelIndex: 2, skinNum: 2, solid: 0 },  // Blue flag (team 2)
    { num: 60, origin: [180, 0, 40], oldOrigin: [0, 0, 40], modelIndex: 3, skinNum: 1, solid: 0 },
  ]);

  // Frame 2: Team 1's Purple flag is OUTSIDE PVS (only Team 2's Blue flag ent 41 present!).
  // Ball slot 60 is RECYCLED across the entire map (+1500u jump in 100ms -> 15000 u/s without guard!)
  writeFrame(2, [
    { num: 1, origin: [-150, 0, 24], modelIndex: 255, modelIndex2: 4, solid: 6160 },
    { num: 2, origin: [180, 0, 24], modelIndex: 255, modelIndex2: 4, solid: 6160 },
    { num: 41, origin: [450, 0, 24], modelIndex: 2, skinNum: 2, solid: 0 }, // ONLY Blue flag visible!
    { num: 60, origin: [1680, 200, 40], oldOrigin: [180, 0, 40], modelIndex: 3, skinNum: 2, solid: 0 },
  ]);

  // Frame 3: Player 1 (Purple / Team 1) picks up Team 2's Blue flag (`EF_FLAG2` + generic flag modelIndex3=2)!
  // Also another ball slot 61 has implausible oldOrigin delta (900u in 100ms -> 9000 u/s)
  writeFrame(3, [
    {
      num: 1,
      origin: [440, 0, 24],
      modelIndex: 255,
      modelIndex2: 4,
      modelIndex3: 2,
      effects: DM2_EF.FLAG2,
      solid: 6160,
    },
    { num: 2, origin: [150, 0, 24], modelIndex: 255, modelIndex2: 4, solid: 6160 },
    { num: 40, origin: [-450, 0, 24], modelIndex: 2, skinNum: 5, solid: 0 },
    { num: 61, origin: [900, 0, 40], oldOrigin: [0, 0, 40], modelIndex: 3, skinNum: 0, solid: 0 },
  ]);

  return packDm2Blocks(blocks);
}

// ============================================================================
// LIGHTWEIGHT FAKE DOM HARNESS (ZERO BROWSER / ZERO JSDOM)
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
  toString(): string {
    return Array.from(this.set).join(' ');
  }
}

function createMockCanvas(width = 256, height = 256): CanvasLike {
  const ctx: CanvasContext2DLike = {
    fillStyle: '#000',
    strokeStyle: '#000',
    lineWidth: 1,
    clearRect() {},
    fillRect() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    stroke() {},
  };
  return {
    width,
    height,
    getContext: (id: '2d') => (id === '2d' ? ctx : null),
  };
}

class FakeElement {
  readonly tagName: string;
  id = '';
  type = '';
  title = '';
  value = '';
  min = '';
  max = '';
  step = '';
  accept = '';
  disabled = false;
  width = 256;
  height = 256;
  readonly classList = new FakeClassList();
  readonly style: Record<string, string> & { setProperty: (k: string, v: string) => void };
  readonly dataset: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  parentNode: FakeElement | null = null;
  private _textContent = '';
  private readonly listeners = new Map<string, Set<(ev: unknown) => void>>();
  private readonly mockCanvas = createMockCanvas(256, 256);
  rect = { left: 100, top: 0, width: 200, height: 36, right: 300, bottom: 36 };
  capturedPointers = new Set<number>();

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
    for (const existing of this.classList.toString().split(/\s+/).filter(Boolean)) {
      this.classList.remove(existing);
    }
    for (const tok of String(val ?? '').split(/\s+/).filter(Boolean)) {
      this.classList.add(tok);
    }
  }

  get textContent(): string {
    if (this.children.length === 0) return this._textContent;
    return this._textContent + this.children.map((c) => c.textContent).join('');
  }
  set textContent(val: string) {
    this._textContent = String(val ?? '');
    if (this.children.length > 0) {
      for (const c of this.children) {
        c.parentElement = null;
        c.parentNode = null;
      }
      this.children.length = 0;
    }
  }

  appendChild(child: FakeElement): FakeElement {
    if (child.tagName === '#DOCUMENT-FRAGMENT') {
      for (const sub of child.children.slice()) {
        this.appendChild(sub);
      }
      child.children.length = 0;
      return child;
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

  setAttribute(name: string, val: string): void {
    this.attributes.set(name, String(val));
    if (name === 'id') this.id = String(val);
    if (name === 'class') this.className = String(val);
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

  dispatchEvent(type: string, ev: Record<string, unknown> = {}): void {
    let stopped = false;
    const eventObj = {
      type,
      target: ev.target ?? this,
      preventDefault() {},
      stopPropagation() {
        stopped = true;
      },
      ...ev,
    };
    const set = this.listeners.get(type);
    if (set) {
      for (const fn of [...set]) fn(eventObj);
    }
    if (!stopped && this.parentElement) {
      this.parentElement.dispatchEvent(type, eventObj);
    }
  }

  click(): void {
    this.dispatchEvent('click');
  }

  getBoundingClientRect() {
    return this.rect;
  }

  setPointerCapture(pid: number): void {
    this.capturedPointers.add(pid);
  }

  releasePointerCapture(pid: number): void {
    this.capturedPointers.delete(pid);
  }

  getContext(id: '2d') {
    return this.mockCanvas.getContext(id);
  }

  findAll(predicate: (el: FakeElement) => boolean, out: FakeElement[] = []): FakeElement[] {
    if (predicate(this)) out.push(this);
    for (const c of this.children) c.findAll(predicate, out);
    return out;
  }

  findFirst(predicate: (el: FakeElement) => boolean): FakeElement | null {
    if (predicate(this)) return this;
    for (const c of this.children) {
      const hit = c.findFirst(predicate);
      if (hit) return hit;
    }
    return null;
  }

  byClass(cls: string): FakeElement[] {
    return this.findAll((el) => el.classList.contains(cls));
  }
}

function installFakeDom() {
  const head = new FakeElement('head');
  const body = new FakeElement('body');
  const byId = (root: FakeElement, id: string): FakeElement | null =>
    root.findFirst((el) => el.id === id);

  const fakeDoc = {
    head,
    body,
    createElement(tag: string) {
      return new FakeElement(tag);
    },
    createDocumentFragment() {
      return new FakeElement('#DOCUMENT-FRAGMENT');
    },
    getElementById(id: string) {
      return byId(head, id) ?? byId(body, id);
    },
  };

  const prevDoc = (globalThis as Record<string, unknown>).document;
  (globalThis as Record<string, unknown>).document = fakeDoc;
  return {
    head,
    body,
    restore() {
      if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = prevDoc;
    },
  };
}

function makeSampleRecentMatch(overrides?: Partial<ClientRecentMatchRecord>): ClientRecentMatchRecord {
  const elim = new Array<number>(1024).fill(0);
  elim[5 * 32 + 10] = 240;
  return {
    matchId: 'match_pbcup_2026_01',
    roomId: 'room-1',
    mapName: 'pbcup',
    mapTitle: 'Paintball Cup',
    mode: 'ctf',
    startedAtMs: 1_700_000_000_000,
    endedAtMs: 1_700_000_180_000,
    durationMs: 180_000,
    activeTeamCount: 2,
    scores: { 1: 5, 2: 3 },
    teamColors: { 1: 'purple', 2: 'blue' },
    winningTeam: 1,
    roundsPlayed: 8,
    finalized: true,
    mvp: {
      playerId: 'p1',
      name: 'Blitz33t',
      team: 1,
      mvpScore: 420,
      kills: 14,
      captures: 3,
      accuracyPct: 48.5,
      bestStreak: 6,
    },
    totals: {
      shotsFired: 410,
      directHits: 192,
      accuracyPct: 46.8,
      kills: 24,
      captures: 8,
      returns: 5,
      flagGrabs: 13,
      positionSamples: 1200,
    },
    players: [
      {
        id: 'p1',
        name: 'Blitz33t',
        team: 1,
        isBot: false,
        shotsFired: 210,
        directHits: 102,
        accuracyPct: 48.5,
        hitZones: { head: 22, torso: 50, arm: 18, leg: 12 },
        kills: 14,
        deaths: 4,
        captures: 3,
        returns: 2,
        assists: 4,
        bestStreak: 6,
        favoriteMarker: 'autococker',
        mvpScore: 420,
      },
    ],
    heatmap: {
      width: 32,
      height: 32,
      bounds: { minX: -1024, maxX: 1024, minY: -1024, maxY: 1024 },
      layers: {
        eliminations: elim,
        flagPaths: new Array<number>(1024).fill(0),
        shotHotZones: new Array<number>(1024).fill(0),
      },
      peakValues: { eliminations: 240, flagPaths: 0, shotHotZones: 0 },
    },
    highlights: [
      {
        id: 1,
        kind: 'decisive_capture',
        timestampMs: 1_700_000_120_000,
        playerId: 'p1',
        playerName: 'Blitz33t',
        team: 1,
        label: 'DECISIVE CAP',
        description: 'Blitz33t captured the Blue flag!',
      },
    ],
    ...overrides,
  };
}

function makeSampleLeaderboardResponse(): ClientLeaderboardResponse {
  return {
    ok: true,
    updatedAtMs: 1_700_000_500_000,
    totalMatchesAnalyzed: 19,
    mapFilter: null,
    leaders: {
      byMvp: [
        {
          name: 'Blitz33t',
          matches: 12,
          wins: 9,
          kills: 140,
          deaths: 42,
          captures: 26,
          returns: 18,
          shotsFired: 1600,
          directHits: 780,
          accuracyPct: 48.8,
          mvpScore: 2850,
          bestStreak: 11,
          favoriteMarker: 'autococker',
          lastPlayedAtMs: 1_700_000_490_000,
        },
      ],
      byCaptures: [
        {
          name: 'FlagRunner',
          matches: 10,
          wins: 7,
          kills: 82,
          deaths: 55,
          captures: 34,
          returns: 14,
          shotsFired: 900,
          directHits: 360,
          accuracyPct: 40.0,
          mvpScore: 2410,
          bestStreak: 6,
          favoriteMarker: 'automag',
          lastPlayedAtMs: 1_700_000_480_000,
        },
      ],
      byKills: [
        {
          name: 'SniperPro',
          matches: 14,
          wins: 10,
          kills: 195,
          deaths: 60,
          captures: 11,
          returns: 9,
          shotsFired: 2100,
          directHits: 1050,
          accuracyPct: 50.0,
          mvpScore: 2600,
          bestStreak: 14,
          favoriteMarker: 'carbine',
          lastPlayedAtMs: 1_700_000_470_000,
        },
      ],
      byAccuracy: [
        {
          name: 'LaserAim',
          matches: 8,
          wins: 6,
          kills: 94,
          deaths: 28,
          captures: 7,
          returns: 5,
          shotsFired: 420,
          directHits: 273,
          accuracyPct: 65.0,
          mvpScore: 1920,
          bestStreak: 9,
          favoriteMarker: 'pgp',
          lastPlayedAtMs: 1_700_000_460_000,
        },
      ],
    },
  };
}

// ============================================================================
// 1. WAVE 8 `.dm2` DEMO FIDELITY (RECYCLED BALL CLAMP + FLAG SKIN/CARRY)
// ============================================================================

describe('Wave 8 `.dm2` Demo Fidelity: Recycled-slot paintball clamp & carried/world flag accuracy', () => {
  it('exports exact projectile streak thresholds & maps DP2 flag skinNum values accurately', () => {
    expect(DM2_MAX_PROJECTILE_SPEED_UPS).toBe(4200);
    expect(DM2_MAX_PROJECTILE_STEP_DIST).toBe(420);
    expect(PROJECTILE_SNAP_DIST).toBe(420);

    expect(resolveDm2FlagColorFromSkinNum(0)).toBe('neutral');
    expect(resolveDm2FlagColorFromSkinNum(1)).toBe('red');
    expect(resolveDm2FlagColorFromSkinNum(2)).toBe('blue');
    expect(resolveDm2FlagColorFromSkinNum(5)).toBe('purple');
    expect(resolveDm2FlagColorFromSkinNum(8)).toBe('yellow');

    for (const bad of [-1, 3, 4, 6, 7, 9, 99, Number.NaN, 1.5]) {
      expect(resolveDm2FlagColorFromSkinNum(bad), `skinNum=${bad}`).toBeNull();
    }
  });

  it('clamps recycled-slot teleport paintball velocities (<= 4200 u/s) and aligns world/carried flags without PVS mislabeling', () => {
    const dm2Bytes = buildSyntheticDm2WithFlagsAndBalls();
    const demo = convertDm2BytesToParsedDemo(dm2Bytes, { filename: 'synthetic_pbcup.dm2' });

    // Deterministic canonical flagIds ordered by team color (purple=1, blue=2)
    expect(demo.header.flagIds).toEqual(['flag_purple', 'flag_blue']);
    expect(demo.frames.length).toBe(3);

    const f0 = decodeDemoFrameAt(demo, 0)!;
    const f1 = decodeDemoFrameAt(demo, 1)!;
    const f2 = decodeDemoFrameAt(demo, 2)!;

    // Frame 0: normal 180u/100ms flight = ~1800 u/s (preserved!)
    expect(f0.projectiles.length).toBe(1);
    const speed0 = Math.hypot(...f0.projectiles[0].velocity);
    expect(speed0).toBeGreaterThan(1500);
    expect(speed0).toBeLessThanOrEqual(DM2_MAX_PROJECTILE_SPEED_UPS);

    // Frame 1: recycled slot 60 jumped 1500u (> 420u) -> velocity MUST be zeroed (0 u/s), NOT 15000 u/s!
    expect(f1.projectiles.length).toBe(1);
    expect(Math.hypot(...f1.projectiles[0].velocity)).toBe(0);

    // Frame 1: Purple flag was outside PVS, ONLY Blue flag was visible -> Blue flag MUST stay team 2 (`flag_blue`), NEVER mislabeled `flag_purple`!
    const blueF1 = f1.flags.find((fl) => fl.id === 'flag_blue');
    expect(blueF1).toBeDefined();
    expect(blueF1!.team).toBe(2);
    expect(blueF1!.origin[0]).toBeCloseTo(450, 0);

    // Frame 2: slot 61 jumped 900u (> 420u) -> velocity strictly clamped/zeroed <= 4200 u/s!
    expect(f2.projectiles.length).toBe(1);
    expect(Math.hypot(...f2.projectiles[0].velocity)).toBeLessThanOrEqual(DM2_MAX_PROJECTILE_SPEED_UPS);

    // Frame 2: Player 1 (Purple) carries Team 2's Blue flag accurately!
    const blueF2 = f2.flags.find((fl) => fl.id === 'flag_blue');
    expect(blueF2).toBeDefined();
    expect(blueF2!.team).toBe(2);
    expect(blueF2!.state).toBe('carried');
    expect(blueF2!.carrierId).toBe(f2.players[0].id);
  });

  it('snaps DemoPlayer projectile interpolation cleanly when entity slot jumps > 420u (no cross-map laser streak)', () => {
    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('dp-snap', 'SnapTest', map, 'ctf');
    world.addPlayer('p1', 'Shooter', false, 1);
    const meta = world.buildMetaMessage([world.getSummary(8)]);

    const makeSnap = (tick: number, serverTimeMs: number, projX: number, vx: number): WorldSnapshot => {
      const snap = world.buildSnapshot([world.getSummary(8)], []);
      snap.tick = tick;
      snap.serverTimeMs = serverTimeMs;
      snap.projectiles = [
        {
          id: 77,
          ownerId: 'p1',
          team: 1,
          color: 'red',
          origin: [projX, 0, 40],
          velocity: [vx, 0, 0],
          kind: 'paintball',
          fuseMs: 0,
        },
      ];
      return snap;
    };

    // Frame 0 -> Frame 1: normal 200u flight (<= 420u) -> smoothly interpolates at midpoint (~100u)
    // Frame 1 -> Frame 2: recycled entity slot jump of 900u (> 420u) -> snaps cleanly (NO midpoint 650u streak!)
    const snaps = [
      makeSnap(1, 0, 0, 2000),
      makeSnap(2, 100, 200, 2000),
      makeSnap(3, 200, 1100, 0),
    ];
    const frames: DemoFrameRecord[] = snaps.map((s) => ({
      timeMs: s.serverTimeMs,
      tick: s.tick,
      payload: encodeBinarySnapshot(s, world.playerIdToSlot, true),
    }));
    const header: DemoHeader = {
      formatVersion: DEMO_FORMAT_VERSION,
      recordedAtIso: '2026-12-29T00:00:00.000Z',
      roomId: meta.roomId,
      mapName: meta.mapName,
      mapTitle: meta.mapTitle,
      mode: meta.mode,
      ruleset: 'classic_dp2_golden',
      physicsPreset: 'q2_plus_arena',
      lagCompMode: 'off',
      tickRate: 10,
      teamColors: meta.teamColors,
      flagIds: meta.flagIds ?? [],
      platIds: meta.platIds ?? [],
      roster: meta.roster,
      localPlayerId: 'p1',
      durationMs: 200,
      startTimeMs: 0,
      markers: [],
    };

    const bytes = encodeDemoContainer(header, frames, DEFAULT_KEYFRAME_INTERVAL);
    const player = new DemoPlayer();
    player.load(bytes);

    // Midpoint between Frame 0 (x=0) and Frame 1 (x=200): smooth interpolation near x=100
    const midNormal = player.seekTime(50)!;
    expect(midNormal.projectiles[0].origin[0]).toBeGreaterThan(80);
    expect(midNormal.projectiles[0].origin[0]).toBeLessThan(120);

    // Midpoint between Frame 1 (x=200) and Frame 2 (x=1100, dist=900 > 420): snaps to endpoint (200 or 1100), NOT 650!
    const midRecycled = player.seekTime(150)!;
    const xRecycled = midRecycled.projectiles[0].origin[0];
    expect(Math.abs(xRecycled - 200) < 1 || Math.abs(xRecycled - 1100) < 1).toBe(true);
  });

  it('passes real mounted reel1_dop_vs_er33t_m1.dm2 regression (0 speeds > 4200 u/s, accurate Purple/Blue flags)', () => {
    const pballDir = findPortablePballDir();
    const reelPath = pballDir ? path.join(pballDir, 'demos', 'reel1_dop_vs_er33t_m1.dm2') : null;
    if (!reelPath || !fs.existsSync(reelPath)) {
      // Cleanly skip real-asset assertion in CI / standalone checkout without retail DP2 demos
      expect(true).toBe(true);
      return;
    }

    const bytes = new Uint8Array(fs.readFileSync(reelPath));
    const demo = convertDm2BytesToParsedDemo(bytes, {
      filename: 'reel1_dop_vs_er33t_m1.dm2',
    });

    expect(demo.header.mapName).toBe('pbcup');
    expect(demo.header.flagIds).toEqual(['flag_purple', 'flag_blue']);

    let maxSpeed = 0;
    let overLimitCount = 0;
    let flagIdTeamMismatches = 0;
    let carriedChecked = 0;

    for (let i = 0; i < demo.frames.length; i++) {
      const snap = decodeDemoFrameAt(demo, i);
      if (!snap) continue;
      for (const pr of snap.projectiles) {
        const sp = Math.hypot(pr.velocity[0], pr.velocity[1], pr.velocity[2]);
        if (sp > maxSpeed) maxSpeed = sp;
        if (sp > DM2_MAX_PROJECTILE_SPEED_UPS) overLimitCount++;
      }
      for (const fl of snap.flags) {
        const expectedTeam = fl.id === 'flag_purple' ? 1 : fl.id === 'flag_blue' ? 2 : 0;
        if (expectedTeam && fl.team !== expectedTeam) {
          flagIdTeamMismatches++;
        }
        if (fl.state === 'carried' && fl.carrierId) {
          const carrier = snap.players.find((p) => p.id === fl.carrierId);
          if (carrier) {
            carriedChecked++;
            expect(carrier.team).not.toBe(fl.team);
            expect(carrier.carryingFlagId).toBe(fl.id);
          }
        }
      }
    }

    expect(overLimitCount).toBe(0);
    expect(maxSpeed).toBeLessThanOrEqual(DM2_MAX_PROJECTILE_SPEED_UPS);
    expect(flagIdTeamMismatches).toBe(0);
    expect(carriedChecked).toBeGreaterThan(0);
  });
});

// ============================================================================
// 2. WAVE 8 `ReplayUi` PIXEL 11 TOUCH REPLAY BAR & POINTER/TOUCH SCRUBBING
// ============================================================================

describe('Wave 8 ReplayUi: Pixel 11 mobile CSS, touch targets, safe-area & touch/pointer scrubbing', () => {
  it('enforces Pixel 11 responsive CSS rules, >=38px touch targets, <640px desktop-only hide, 0 backdrop-filter & 0 innerHTML', () => {
    const src = fs.readFileSync(REPLAY_UI_PATH, 'utf8');

    // Static security & perf guardrails
    expect(src).not.toMatch(/backdrop-filter/i);
    expect(src).not.toMatch(/\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML\b/);
    expect(src).not.toMatch(/C:\\Users|\/Users\/|\/home\//);

    // Pixel 11 portrait (412x915) & landscape (915x412) CSS rules
    expect(REPLAY_UI_CSS).toContain('@media (max-width: 900px), (pointer: coarse)');
    expect(REPLAY_UI_CSS).toContain('@media (max-width: 640px)');
    expect(REPLAY_UI_CSS).toContain('env(safe-area-inset-bottom');
    expect(REPLAY_UI_CSS).toContain('env(safe-area-inset-left');
    expect(REPLAY_UI_CSS).toContain('env(safe-area-inset-right');
    expect(REPLAY_UI_CSS).toContain('box-sizing: border-box');
    expect(REPLAY_UI_CSS).toContain('max-width: 100vw');
    expect(REPLAY_UI_CSS).toContain('overflow-x: hidden');
    expect(REPLAY_UI_CSS).toContain('touch-action: none');
    expect(REPLAY_UI_CSS).toMatch(/min-height:\s*(?:38|40)px/);
    expect(REPLAY_UI_CSS).toMatch(/min-height:\s*(?:32|36)px/);
    expect(REPLAY_UI_CSS).toMatch(/\.dp3-rp-desktop-only\s*\{\s*display:\s*none\s*!important;/);
  });

  it('maps clientX to clamped [0..1] progress safely via computeScrubProgressFromClientX', () => {
    expect(computeScrubProgressFromClientX(100, { left: 100, width: 200 })).toBe(0);
    expect(computeScrubProgressFromClientX(200, { left: 100, width: 200 })).toBeCloseTo(0.5, 5);
    expect(computeScrubProgressFromClientX(300, { left: 100, width: 200 })).toBe(1);
    expect(computeScrubProgressFromClientX(20, { left: 100, width: 200 })).toBe(0);
    expect(computeScrubProgressFromClientX(999, { left: 100, width: 200 })).toBe(1);
    expect(computeScrubProgressFromClientX(Number.NaN, { left: 100, width: 200 })).toBe(0);
    expect(computeScrubProgressFromClientX(150, { left: 100, width: 0 })).toBe(0);
  });

  it('supports pointer & touch timeline scrubbing, hides SAVE/LOAD with .dp3-rp-desktop-only, and preserves marker clicks', () => {
    const dom = installFakeDom();
    try {
      const map = buildBuiltinSpeedballMap();
      const world = new MatchWorld('rpl-touch', 'TouchTest', map, 'ctf');
      world.addPlayer('p1', 'TouchPlayer', false, 1);
      const meta = world.buildMetaMessage([world.getSummary(8)]);

      const frames: DemoFrameRecord[] = [];
      for (let i = 0; i <= 10; i++) {
        const snap = world.buildSnapshot([world.getSummary(8)], []);
        snap.tick = i + 1;
        snap.serverTimeMs = i * 1000;
        frames.push({
          timeMs: i * 1000,
          tick: i + 1,
          payload: encodeBinarySnapshot(snap, world.playerIdToSlot, true),
        });
      }

      const header: DemoHeader = {
        formatVersion: DEMO_FORMAT_VERSION,
        recordedAtIso: '2026-12-29T00:00:00.000Z',
        roomId: meta.roomId,
        mapName: 'pbcup',
        mapTitle: 'Paintball Cup',
        mode: 'ctf',
        ruleset: 'classic_dp2_golden',
        physicsPreset: 'q2_plus_arena',
        lagCompMode: 'off',
        tickRate: 10,
        teamColors: meta.teamColors,
        flagIds: meta.flagIds ?? [],
        platIds: meta.platIds ?? [],
        roster: meta.roster,
        localPlayerId: 'p1',
        durationMs: 10_000,
        startTimeMs: 0,
        markers: [
          {
            timeMs: 5000,
            tick: 6,
            frameIndex: 5,
            kind: 'elim',
            label: 'TouchPlayer tagged Target',
            team: 1,
            actorId: 'p1',
          },
        ],
      };

      const player = new DemoPlayer();
      player.load(encodeDemoContainer(header, frames, DEFAULT_KEYFRAME_INTERVAL));

      const onScrub = vi.fn();
      const ui = new ReplayUi(player, { bindKeyboard: false, onScrub });
      ui.show();

      const styleEl = dom.head.findFirst((el) => el.id === REPLAY_UI_STYLE_ID);
      expect(styleEl).not.toBeNull();
      const root = dom.body.findFirst((el) => el.id === REPLAY_UI_ROOT_ID)!;
      expect(root).not.toBeNull();

      // Exactly 2 desktop-only buttons (`SAVE .DP3DEMO` and `LOAD`) hidden < 640px
      const desktopOnlyBtns = root.byClass('dp3-rp-desktop-only');
      expect(desktopOnlyBtns.length).toBe(2);

      const timeline = root.byClass('dp3-rpl-timeline')[0];
      const range = root.byClass('dp3-rpl-range')[0];
      expect(timeline).toBeDefined();
      expect(range).toBeDefined();

      // 1. Pointer scrub across range (rect: left=100, width=200 -> clientX=250 => 0.75 progress = 7500ms)
      range.dispatchEvent('pointerdown', { pointerId: 7, pointerType: 'touch', clientX: 250 });
      expect(timeline.classList.contains('dp3-rpl-scrubbing')).toBe(true);
      expect(player.getState().progress01).toBeCloseTo(0.75, 2);

      range.dispatchEvent('pointermove', { pointerId: 7, pointerType: 'touch', clientX: 150 });
      expect(player.getState().progress01).toBeCloseTo(0.25, 2);

      range.dispatchEvent('pointerup', { pointerId: 7, pointerType: 'touch', clientX: 150 });
      expect(timeline.classList.contains('dp3-rpl-scrubbing')).toBe(false);

      // 2. Touch fallback scrub (touchstart -> touchmove -> touchend)
      timeline.dispatchEvent('touchstart', { touches: [{ clientX: 200 }] });
      expect(timeline.classList.contains('dp3-rpl-scrubbing')).toBe(true);
      expect(player.getState().progress01).toBeCloseTo(0.5, 2);

      timeline.dispatchEvent('touchmove', { touches: [{ clientX: 280 }] });
      expect(player.getState().progress01).toBeCloseTo(0.9, 2);

      timeline.dispatchEvent('touchend', { changedTouches: [{ clientX: 280 }] });
      expect(timeline.classList.contains('dp3-rpl-scrubbing')).toBe(false);

      // 3. Marker button click is NOT hijacked by timeline pointerdown
      const markerBtn = root.byClass('dp3-rpl-marker')[0];
      expect(markerBtn).toBeDefined();
      const beforeMarkerScrubs = onScrub.mock.calls.length;
      timeline.dispatchEvent('pointerdown', { target: markerBtn, pointerId: 9, pointerType: 'touch', clientX: 100 });
      expect(timeline.classList.contains('dp3-rpl-scrubbing')).toBe(false);
      markerBtn.click();
      expect(onScrub.mock.calls.length).toBeGreaterThan(beforeMarkerScrubs);

      ui.dispose();
      expect(dom.body.findFirst((el) => el.id === REPLAY_UI_ROOT_ID)).toBeNull();
    } finally {
      dom.restore();
    }
  });
});

// ============================================================================
// 3. WAVE 8 `?match=<id>` PERMALINK UI + `ArenaLeaderboardController` + XSS
// ============================================================================

describe('Wave 8 Match Permalink UI & ArenaLeaderboardController (Team 1 contract + XSS)', () => {
  it('validates match IDs strictly (1..64 safe chars, blocks traversal) and parses/builds share URLs', () => {
    expect(SAFE_MATCH_ID_RE.test('match_01-abc.99')).toBe(true);
    expect(isSafeMatchId('match_01-abc.99')).toBe(true);
    expect(isSafeMatchId('a'.repeat(64))).toBe(true);

    const badIds = [
      '',
      '.',
      '..',
      'a..b',
      '../secret',
      'foo/bar',
      'foo\\bar',
      'match%2e%2e',
      'match\x00id',
      ' leading',
      'trailing ',
      'a'.repeat(65),
      null,
      12345,
    ];
    for (const bad of badIds) {
      expect(isSafeMatchId(bad), `isSafeMatchId(${JSON.stringify(bad)})`).toBe(false);
    }

    expect(parseMatchPermalink('?match=match_pbcup_2026_01')).toBe('match_pbcup_2026_01');
    expect(parseMatchPermalink('?foo=1&match=m-42.v1&bar=2')).toBe('m-42.v1');
    expect(parseMatchPermalink('?match=..')).toBeNull();
    expect(parseMatchPermalink('?match=../etc/passwd')).toBeNull();
    expect(parseMatchPermalink('?other=123')).toBeNull();

    expect(buildMatchShareUrl('match_pbcup_2026_01', 'https://play.dp3.gg/arena')).toBe(
      'https://play.dp3.gg/arena?match=match_pbcup_2026_01',
    );
    expect(buildMatchShareUrl('../bad', 'https://play.dp3.gg')).toBeNull();
  });

  it('supports permalink mode, fetchMatchById (200/404/400/timeout), Close / Play Now & Copy Match Link', async () => {
    const dom = installFakeDom();
    try {
      const host = new FakeElement('div');
      dom.body.appendChild(host);

      const onClose = vi.fn();
      const onCopyMatchLink = vi.fn();
      let copiedText = '';

      const sample = makeSampleRecentMatch();
      const card = new MatchHeatmapCardController(host as unknown as HTMLElement, {
        mode: 'permalink',
        injectStyles: false,
        baseOriginOrUrl: 'https://dp3.example.com/',
        fetchTimeoutMs: 60,
        clipboardWrite: async (text) => {
          copiedText = text;
        },
        onClose,
        onCopyMatchLink,
      });

      // 1. 200 OK loads match report + Copy Match Link + Close / Play Now
      const okFetch = vi.fn(async (url: string) => {
        expect(url).toBe('/api/matches/match_pbcup_2026_01');
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, match: sample }),
        } as unknown as Response;
      }) as unknown as typeof fetch;

      const loaded = await card.fetchMatchById('match_pbcup_2026_01', '/api/matches', okFetch);
      expect(loaded?.matchId).toBe('match_pbcup_2026_01');

      const closeBtn = host.byClass('mhc-close-btn')[0];
      expect(closeBtn?.textContent).toBe('Close / Play Now');
      closeBtn.click();
      expect(onClose).toHaveBeenCalledTimes(1);

      const copyLinkBtn = host.byClass('mhc-copy-link-btn')[0];
      expect(copyLinkBtn).toBeDefined();
      const copyRes = await card.copyCurrentMatchLink();
      expect(copyRes.ok).toBe(true);
      expect(copyRes.url).toBe('https://dp3.example.com/?match=match_pbcup_2026_01');
      expect(copiedText).toBe('https://dp3.example.com/?match=match_pbcup_2026_01');
      expect(copyLinkBtn.textContent).toBe('Link Copied!');
      expect(onCopyMatchLink).toHaveBeenCalledTimes(1);

      // 2. 404 renders clean "Match not found." while keeping Close / Play Now interactive
      const notFoundFetch = (async () => ({ ok: false, status: 404 } as unknown as Response)) as unknown as typeof fetch;
      expect(await card.fetchMatchById('missing_id_99', '/api/matches', notFoundFetch)).toBeNull();
      expect(card.getState().error).toBe('Match not found.');
      expect(host.byClass('mhc-close-btn').length).toBe(1);

      // 3. 400 & invalid local ID reject cleanly
      const badReqFetch = (async () => ({ ok: false, status: 400 } as unknown as Response)) as unknown as typeof fetch;
      expect(await card.fetchMatchById('valid_chars', '/api/matches', badReqFetch)).toBeNull();
      expect(card.getState().error).toBe('Invalid match ID.');

      const neverCalled = vi.fn() as unknown as typeof fetch;
      expect(await card.fetchMatchById('../traversal', '/api/matches', neverCalled)).toBeNull();
      expect(neverCalled).not.toHaveBeenCalled();
      expect(card.getState().error).toBe('Invalid match ID.');

      // 4. Hung fetch aborts cleanly on fetchTimeoutMs
      let aborted = false;
      const hungFetch = ((_url: string, init?: RequestInit) =>
        new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener('abort', () => {
            aborted = true;
            rej(new Error('Aborted'));
          });
        })) as unknown as typeof fetch;
      expect(await card.fetchMatchById('slow_match', '/api/matches', hungFetch)).toBeNull();
      expect(aborted).toBe(true);
      expect(card.getState().error).toContain('timed out');

      card.destroy();
    } finally {
      dom.restore();
    }
  });

  it('ArenaLeaderboardController preserves all 14 Team 1 fields, switches all 4 tabs, filters by map, handles errors & destroys cleanly', async () => {
    const dom = installFakeDom();
    try {
      // Verify 14-field parity + legacy aliases
      const norm = normalizeLeaderboardEntry({
        playerName: 'AliasHero',
        matchesPlayed: 7,
        wins: 5,
        kills: 66,
        deaths: 21,
        caps: 12,
        returns: 8,
        shotsFired: 500,
        directHits: 245,
        accuracyPct: 49.0,
        mvpScore: 1550,
        bestStreak: 8,
        favoriteMarker: 'automag',
        lastPlayedAtMs: 1_700_000_999_000,
      });
      expect(norm).toEqual({
        name: 'AliasHero',
        matches: 7,
        wins: 5,
        kills: 66,
        deaths: 21,
        captures: 12,
        returns: 8,
        shotsFired: 500,
        directHits: 245,
        accuracyPct: 49.0,
        mvpScore: 1550,
        bestStreak: 8,
        favoriteMarker: 'automag',
        lastPlayedAtMs: 1_700_000_999_000,
      });

      const host = new FakeElement('div');
      dom.body.appendChild(host);
      const requestedUrls: string[] = [];
      const payload = makeSampleLeaderboardResponse();

      const mockFetch = (async (url: string) => {
        requestedUrls.push(url);
        return {
          ok: true,
          status: 200,
          json: async () => payload,
        } as unknown as Response;
      }) as unknown as typeof fetch;

      const lb = new ArenaLeaderboardController(host as unknown as HTMLElement, {
        injectStyles: false,
        limit: 10,
        fetchTimeoutMs: 60,
        availableMaps: ['pbcup', 'blitz'],
        fetchImpl: mockFetch,
      });

      // Initial fetch (All Maps)
      await lb.fetchLeaderboard();
      expect(requestedUrls[0]).toBe('/api/leaderboard?limit=10');
      expect(lb.getState().totalMatchesAnalyzed).toBe(19);

      // Verify all 4 tabs render distinct ranked players & labels
      expect(LEADERBOARD_CATEGORIES).toEqual(['byMvp', 'byCaptures', 'byKills', 'byAccuracy']);
      const expectedFirstPlayer: Record<(typeof LEADERBOARD_CATEGORIES)[number], string> = {
        byMvp: 'Blitz33t',
        byCaptures: 'FlagRunner',
        byKills: 'SniperPro',
        byAccuracy: 'LaserAim',
      };
      for (const cat of LEADERBOARD_CATEGORIES) {
        lb.setCategory(cat);
        expect(lb.getState().category).toBe(cat);
        const firstName = host.byClass('alb-name')[0]?.textContent;
        expect(firstName, `tab ${LEADERBOARD_CATEGORY_LABELS[cat]}`).toBe(expectedFirstPlayer[cat]);
      }

      // Map filter appends &map=pbcup cleanly
      lb.setMapFilter('pbcup');
      await lb.fetchLeaderboard();
      expect(requestedUrls[1]).toBe('/api/leaderboard?limit=10&map=pbcup');

      // Empty state when leaders are empty
      lb.setData({
        ok: true,
        updatedAtMs: 0,
        totalMatchesAnalyzed: 0,
        mapFilter: 'blitz',
        leaders: { byMvp: [], byCaptures: [], byKills: [], byAccuracy: [] },
      });
      expect(host.byClass('alb-status-empty').length).toBe(1);

      // Error state on HTTP 500
      const failFetch = (async () => ({ ok: false, status: 500 } as unknown as Response)) as unknown as typeof fetch;
      expect(await lb.fetchLeaderboard('/api/leaderboard', failFetch)).toBeNull();
      expect(lb.getState().error).toContain('HTTP 500');
      expect(host.byClass('alb-status-error').length).toBe(1);

      // Clean destroy()
      lb.destroy();
      expect(host.children.length).toBe(0);
      expect(lb.getData()).toBeNull();
    } finally {
      dom.restore();
    }
  });

  it('neutralizes XSS payloads across MatchHeatmapCard & ArenaLeaderboard and enforces static security hygiene', () => {
    // 1. Static audit on all 4 Wave 8 client files
    for (const filePath of [MATCH_CARD_PATH, REPLAY_UI_PATH, DM2_CONVERTER_PATH, DEMO_PLAYER_PATH]) {
      const src = fs.readFileSync(filePath, 'utf8');
      expect(src, `${path.basename(filePath)} zero backdrop-filter`).not.toMatch(/backdrop-filter/i);
      expect(src, `${path.basename(filePath)} zero HTML sinks`).not.toMatch(
        /\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML\b/,
      );
      expect(src, `${path.basename(filePath)} zero server imports`).not.toMatch(
        /from\s+['"][^'"]*apps\/server/,
      );
      expect(src, `${path.basename(filePath)} zero bare three imports`).not.toMatch(
        /(?:import|export)\s+[^'"]*from\s+['"]three['"]/,
      );
      expect(src, `${path.basename(filePath)} zero hardcoded user paths`).not.toMatch(
        /(?:C:\\Users|\/Users\/|\/home\/)/,
      );
    }

    // 2. Runtime XSS neutralization via FakeDOM
    const dom = installFakeDom();
    try {
      const xss = '<img src=x onerror=alert(1)><script>alert("xss")</script>';
      const matchHost = new FakeElement('div');
      const lbHost = new FakeElement('div');
      dom.body.appendChild(matchHost);
      dom.body.appendChild(lbHost);

      const xssMatch = makeSampleRecentMatch({
        mapTitle: xss,
        mvp: {
          playerId: 'x1',
          name: xss,
          team: 1,
          mvpScore: 100,
          kills: 5,
          captures: 1,
          accuracyPct: 50,
          bestStreak: 3,
        },
        players: [
          {
            ...makeSampleRecentMatch().players[0],
            name: xss,
          },
        ],
      });

      const card = new MatchHeatmapCardController(matchHost as unknown as HTMLElement, {
        mode: 'permalink',
        injectStyles: false,
      });
      card.renderMatch(xssMatch);

      // Must contain ZERO <img> or <script> DOM elements — only literal escaped textContent!
      expect(matchHost.findAll((el) => el.tagName === 'IMG' || el.tagName === 'SCRIPT')).toEqual([]);
      expect(matchHost.byClass('mhc-map-title')[0]?.textContent).toBe(xss);
      expect(matchHost.byClass('mhc-player-name')[0]?.textContent).toBe(xss);

      const lb = new ArenaLeaderboardController(lbHost as unknown as HTMLElement, {
        injectStyles: false,
      });
      lb.setData({
        ok: true,
        updatedAtMs: 1,
        totalMatchesAnalyzed: 1,
        mapFilter: null,
        leaders: {
          byMvp: [{ ...makeSampleLeaderboardResponse().leaders.byMvp[0], name: xss }],
          byCaptures: [],
          byKills: [],
          byAccuracy: [],
        },
      });
      expect(lbHost.findAll((el) => el.tagName === 'IMG' || el.tagName === 'SCRIPT')).toEqual([]);
      expect(lbHost.byClass('alb-name')[0]?.textContent).toBe(xss);

      card.destroy();
      lb.destroy();
    } finally {
      dom.restore();
    }
  });
});
