import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { buildBuiltinSpeedballMap } from '../packages/bsp/src/index.js';
import {
  MatchWorld,
  type WorldSnapshot,
  encodeBinarySnapshot,
} from '../packages/sim/src/index.js';
import { SnapshotBallistics } from '../apps/client/src/audio/snapshotBallistics.js';
import {
  DEFAULT_FOOTSTEP_STRIDE_METERS,
  DEFAULT_KEYFRAME_INTERVAL,
  DEFAULT_MAX_GRENADES_PER_TICK,
  DEFAULT_MAX_SHOTS_PER_TICK,
  DEFAULT_MAX_SPLATS_PER_TICK,
  DEFAULT_MIN_FOOTSTEP_SPACING_MS,
  DEFAULT_SEEK_JUMP_THRESHOLD_MS,
  DEMO_FORMAT_VERSION,
  DM2_CS,
  DM2_MAX_PROJECTILE_SPEED_UPS,
  DM2_PROTOCOL_VERSION,
  DM2_SND,
  DM2_SVC,
  DM2_TE,
  DM2_U,
  DemoAudioBridge,
  DemoPlayer,
  FREE_CAM_AUDIO_LISTENER_ID,
  REPLAY_UI_ROOT_ID,
  ReplayUi,
  convertDm2BytesToParsedDemo,
  createDemoStudio,
  decodeDemoFrameAt,
  encodeDemoContainer,
  formatShareablePovHandle,
  inferDemoFootstepSurface,
  parseDemoDeepLink,
  q2ToThreeAudioMeters,
  resolveDemoPovPlayerId,
  type DemoAudioSink,
  type DemoFrameRecord,
  type DemoHeader,
} from '../apps/client/src/replay/index.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const REPLAY_DIR = path.join(REPO_ROOT, 'apps', 'client', 'src', 'replay');
const OWNED_CLIENT_FILES = [
  path.join(REPLAY_DIR, 'dm2Converter.ts'),
  path.join(REPLAY_DIR, 'demoAudioBridge.ts'),
  path.join(REPLAY_DIR, 'index.ts'),
  path.join(REPLAY_DIR, 'replayUi.ts'),
];

function findPortablePballDir(): string | null {
  const candidates = [
    process.env.DP3_PBALL_DIR,
    path.resolve(REPO_ROOT, '..', 'DP3', 'DP3-RTX-main', 'Q2RTX', 'pball'),
    path.resolve(REPO_ROOT, '..', 'DP3', 'digitalpaintball', 'paintball2', 'pball'),
  ].filter((v): v is string => Boolean(v));
  return candidates.find((d) => fs.existsSync(path.join(d, 'demos'))) ?? null;
}

// ============================================================================
// SYNTHETIC PROTOCOL-34 `.dm2` WRITER WITH `DM2_SVC.SOUND` SUPPORT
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

function writeBasicEntity(
  w: Dm2PacketWriter,
  num: number,
  origin: [number, number, number],
  modelIndex = 255,
  modelIndex2 = 2,
  solid = 6160,
): void {
  const bits =
    DM2_U.ORIGIN1 |
    DM2_U.ORIGIN2 |
    DM2_U.ORIGIN3 |
    DM2_U.MODEL |
    DM2_U.MODEL2 |
    DM2_U.SOLID |
    DM2_U.MOREBITS1 |
    DM2_U.MOREBITS2 |
    DM2_U.MOREBITS3;
  w.u8(bits & 0xff)
    .u8((bits >>> 8) & 0xff)
    .u8((bits >>> 16) & 0xff)
    .u8((bits >>> 24) & 0xff)
    .u8(num)
    .u8(modelIndex)
    .u8(modelIndex2)
    .coord(origin[0])
    .coord(origin[1])
    .coord(origin[2])
    .u16(solid);
}

function writeDm2Sound(
  w: Dm2PacketWriter,
  soundIndex: number,
  opts: { entity?: number; pos?: [number, number, number] },
): void {
  let flags = 0;
  if (opts.entity !== undefined) flags |= DM2_SND.ENT;
  if (opts.pos !== undefined) flags |= DM2_SND.POS;
  w.u8(DM2_SVC.SOUND).u8(flags).u8(soundIndex & 0xff);
  if (opts.entity !== undefined) {
    // Q2 sendchan: (entity << 3) | channel
    w.u16(((opts.entity & 0x1fff) << 3) | 1);
  }
  if (opts.pos !== undefined) {
    w.coord(opts.pos[0]).coord(opts.pos[1]).coord(opts.pos[2]);
  }
}

function buildSyntheticSoundEnrichedDm2(): Uint8Array {
  const blocks: Uint8Array[] = [];

  const init = new Dm2PacketWriter();
  init
    .u8(DM2_SVC.SERVERDATA)
    .i32(DM2_PROTOCOL_VERSION)
    .i32(1)
    .u8(1)
    .cstring('pball')
    .i16(0) // POV client 0 -> entity 1
    .cstring('Demo Theater 2.0');

  const writeCs = (idx: number, val: string) => {
    init.u8(DM2_SVC.CONFIGSTRING).u16(idx).cstring(val);
  };
  writeCs(DM2_CS.MODELS + 1, 'maps/pbcup.bsp');
  writeCs(DM2_CS.MODELS + 2, 'models/weapons/g_autoc/tris.md2');
  writeCs(DM2_CS.MODELS + 3, 'models/weapons/g_68carb/tris.md2');
  writeCs(DM2_CS.SOUNDS + 1, 'guns/acock1.wav');
  writeCs(DM2_CS.SOUNDS + 2, 'guns/68carb1.wav');
  writeCs(DM2_CS.SOUNDS + 3, 'death/gothit1.wav');
  writeCs(DM2_CS.SOUNDS + 4, 'paint/splat1.wav');
  writeCs(DM2_CS.SOUNDS + 5, 'weapons/hgrenb1a.wav');
  writeCs(DM2_CS.SOUNDS + 6, 'guns/oldgren.wav');
  writeCs(DM2_CS.SOUNDS + 7, 'flag/flagget1.wav');
  writeCs(DM2_CS.SOUNDS + 8, 'flag/flagcap1.wav');
  writeCs(DM2_CS.SOUNDS + 9, 'misc/whistle.wav');
  writeCs(DM2_CS.PLAYERSKINS + 0, '[eR33t]DirtyTaco\\male/pbp');
  writeCs(DM2_CS.PLAYERSKINS + 1, 'RivalPro\\male/pbb');
  writeCs(DM2_CS.TEAMINDEXES, '\x03\x02'); // purple vs blue
  writeCs(DM2_CS.GAMETYPE, 'Gametype: 2');
  blocks.push(init.bytes());

  const writeFrame = (frameNum: number, addSounds: (w: Dm2PacketWriter) => void) => {
    const fw = new Dm2PacketWriter();
    fw.u8(DM2_SVC.FRAME).i32(frameNum).i32(-1).u8(0).u8(0);
    fw.u8(DM2_SVC.PLAYERINFO).u16(0).i32(0);
    fw.u8(DM2_SVC.PACKETENTITIES);
    writeBasicEntity(fw, 1, [-160, 20, 24], 255, 2);
    writeBasicEntity(fw, 2, [200, -40, 24], 255, 3);
    fw.u8(0).u8(0);
    addSounds(fw);
    blocks.push(fw.bytes());
  };

  // Frame 1 (0ms): Round whistle + POV gunfire (entity-only!) + remote gunfire (entity-only!)
  writeFrame(1, (fw) => {
    writeDm2Sound(fw, 9, { entity: 1 }); // misc/whistle.wav -> round marker
    writeDm2Sound(fw, 1, { entity: 1 }); // POV guns/acock1.wav -> shotEvent (autococker)
    writeDm2Sound(fw, 2, { entity: 2 }); // Remote guns/68carb1.wav -> shotEvent (carbine)
  });

  // Frame 2 (100ms): Duplicate whistle inside 500ms dedup window + gothit on ent 2 + world splat w/ pos
  // + small TE_LASER_SPARKS (count=8) which MUST NOT emit a bogus grenade detonate!
  writeFrame(2, (fw) => {
    writeDm2Sound(fw, 9, { entity: 1 }); // duplicate whistle within 500ms -> deduped!
    writeDm2Sound(fw, 3, { entity: 2 }); // death/gothit1.wav -> hitPlayerId splat at z+10
    writeDm2Sound(fw, 4, { pos: [320, 64, 48] }); // paint/splat1.wav -> world splat
    fw.u8(DM2_SVC.TEMP_ENTITY)
      .u8(DM2_TE.LASER_SPARKS)
      .u8(8) // small paintball splat count === 8 (NOT a grenade explosion!)
      .coord(100)
      .coord(100)
      .coord(32)
      .u8(0) // dir
      .u8(208); // color
  });

  // Frame 3 (200ms): Grenade bounce + oldgren detonate + flag grab
  writeFrame(3, (fw) => {
    writeDm2Sound(fw, 5, { pos: [64, 0, 16] }); // weapons/hgrenb1a.wav -> bounce
    writeDm2Sound(fw, 6, { pos: [96, 16, 20] }); // guns/oldgren.wav -> detonate
    writeDm2Sound(fw, 7, { entity: 1 }); // flag/flagget1.wav -> grab marker
  });

  // Frame 10 (900ms): Flag capture marker (> 500ms later)
  writeFrame(10, (fw) => {
    writeDm2Sound(fw, 8, { entity: 1 }); // flag/flagcap1.wav -> capture marker
  });

  return packDm2Blocks(blocks);
}

// ============================================================================
// MINIMAL FAKE DOM FOR `ReplayUi` COPY LINK FLASH TESTING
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
  toString(): string {
    return Array.from(this.set).join(' ');
  }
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
  readonly classList = new FakeClassList();
  readonly style: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly children: FakeElement[] = [];
  parentNode: FakeElement | null = null;
  private _textContent = '';
  private readonly listeners = new Map<string, Set<(ev: unknown) => void>>();

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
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
    return this.children.length === 0
      ? this._textContent
      : this._textContent + this.children.map((c) => c.textContent).join('');
  }
  set textContent(val: string) {
    this._textContent = String(val ?? '');
    this.children.length = 0;
  }

  appendChild(child: FakeElement): FakeElement {
    if (child.tagName === '#DOCUMENT-FRAGMENT') {
      for (const sub of child.children.slice()) this.appendChild(sub);
      child.children.length = 0;
      return child;
    }
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  removeChild(child: FakeElement): FakeElement {
    const idx = this.children.indexOf(child);
    if (idx >= 0) this.children.splice(idx, 1);
    child.parentNode = null;
    return child;
  }

  setAttribute(name: string, val: string): void {
    this.attributes.set(name, String(val));
    if (name === 'id') this.id = String(val);
    if (name === 'class') this.className = String(val);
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

  click(): void {
    const set = this.listeners.get('click');
    if (!set) return;
    for (const fn of [...set]) {
      fn({ type: 'click', target: this, preventDefault() {}, stopPropagation() {} });
    }
  }

  findFirst(predicate: (el: FakeElement) => boolean): FakeElement | null {
    if (predicate(this)) return this;
    for (const c of this.children) {
      const hit = c.findFirst(predicate);
      if (hit) return hit;
    }
    return null;
  }
}

function installFakeDom() {
  const head = new FakeElement('head');
  const body = new FakeElement('body');
  const fakeDoc = {
    head,
    body,
    createElement: (tag: string) => new FakeElement(tag),
    createDocumentFragment: () => new FakeElement('#DOCUMENT-FRAGMENT'),
    getElementById: (id: string) =>
      head.findFirst((el) => el.id === id) ?? body.findFirst((el) => el.id === id),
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

function buildSampleContainerBytes(filename = 'reel3_er33t_vs_dop.dm2'): Uint8Array {
  const map = buildBuiltinSpeedballMap();
  const world = new MatchWorld('w10-room', 'TheaterTest', map, 'ctf');
  world.addPlayer('p_taco', '[eR33t]DirtyTaco', false, 1);
  world.addPlayer('p_rival', 'RivalPro', false, 2);
  const meta = world.buildMetaMessage([world.getSummary(8)]);

  const frames: DemoFrameRecord[] = [];
  for (let i = 0; i <= 5; i++) {
    const snap = world.buildSnapshot([world.getSummary(8)], []);
    snap.tick = i + 1;
    snap.serverTimeMs = i * 2000;
    frames.push({
      timeMs: i * 2000,
      tick: i + 1,
      payload: encodeBinarySnapshot(snap, world.playerIdToSlot, true),
    });
  }
  const header: DemoHeader = {
    formatVersion: DEMO_FORMAT_VERSION,
    recordedAtIso: '2026-12-30T00:00:00.000Z',
    sourceFilename: filename,
    roomId: meta.roomId,
    mapName: 'castle1',
    mapTitle: 'Castle 1',
    mode: 'ctf',
    ruleset: 'classic_dp2_golden',
    physicsPreset: 'q2_plus_arena',
    lagCompMode: 'off',
    tickRate: 10,
    teamColors: meta.teamColors,
    flagIds: meta.flagIds ?? [],
    platIds: meta.platIds ?? [],
    roster: meta.roster,
    localPlayerId: 'p_taco',
    durationMs: 10_000,
    startTimeMs: 0,
    markers: [],
  };
  return encodeDemoContainer(header, frames, DEFAULT_KEYFRAME_INTERVAL);
}

// ============================================================================
// 1. LANE 1 — `.dm2` SOUND & EVENT ENRICHMENT (`dm2Converter.ts`)
// ============================================================================

describe('Wave 10 Lane 1: `.dm2` Sound & Event Enrichment (dm2Converter.ts)', () => {
  it('extracts entity-only POV/remote gunfire, gothit hitPlayerId splats, world splats, grenade bounce/oldgren detonate & deduplicated markers', () => {
    const bytes = buildSyntheticSoundEnrichedDm2();
    const demo = convertDm2BytesToParsedDemo(bytes, { filename: 'synthetic_audio.dm2' });
    expect(demo.frames.length).toBe(4);

    // Frame 0: POV autococker + remote carbine gunfire via entity-only DM2_SVC.SOUND
    const f0 = decodeDemoFrameAt(demo, 0)!;
    expect(f0.shotEvents?.length).toBe(2);
    const markersFired = (f0.shotEvents ?? []).map((s) => s.marker).sort();
    expect(markersFired).toEqual(['autococker', 'carbine']);

    // Frame 1: death/gothit1.wav -> hitPlayerId splat (at z + 10 = 34) + paint/splat1.wav -> world splat
    // AND small TE_LASER_SPARKS (count=8) must emit 0 grenade detonations!
    const f1 = decodeDemoFrameAt(demo, 1)!;
    const hitSplat = f1.splats.find((s) => Boolean(s.hitPlayerId));
    const worldSplats = f1.splats.filter((s) => !s.hitPlayerId);
    expect(hitSplat).toBeDefined();
    expect(hitSplat!.origin[2]).toBeCloseTo(34, 0);
    expect(worldSplats.some((s) => Math.abs(s.origin[0] - 100) < 2)).toBe(true); // TE_LASER_SPARKS count=8
    expect(worldSplats.some((s) => Math.abs(s.origin[0] - 320) < 2)).toBe(true); // paint/splat1.wav sound splat
    expect(f1.grenadeEvents?.length ?? 0).toBe(0);

    // Frame 2: weapons/hgrenb1a.wav -> bounce, guns/oldgren.wav -> detonate
    const f2 = decodeDemoFrameAt(demo, 2)!;
    const gKinds = (f2.grenadeEvents ?? []).map((g) => g.kind).sort();
    expect(gKinds).toEqual(['bounce', 'detonate']);

    // Header markers: duplicate whistle within 500ms deduped to 1 round marker; grab & capture preserved
    const roundMarkers = demo.header.markers.filter((m) => m.kind === 'round');
    const grabMarkers = demo.header.markers.filter((m) => m.kind === 'grab');
    const captureMarkers = demo.header.markers.filter((m) => m.kind === 'capture');
    expect(roundMarkers.length).toBe(1);
    expect(grabMarkers.length).toBe(1);
    expect(captureMarkers.length).toBe(1);
  });

  it('enriches real mounted reel1_dop_vs_er33t_m1.dm2 while preserving 0 teleport streaks and 0 flag mismatches', () => {
    const pballDir = findPortablePballDir();
    const reelPath = pballDir ? path.join(pballDir, 'demos', 'reel1_dop_vs_er33t_m1.dm2') : null;
    if (!reelPath || !fs.existsSync(reelPath)) {
      expect(true).toBe(true);
      return;
    }

    const bytes = new Uint8Array(fs.readFileSync(reelPath));
    const demo = convertDm2BytesToParsedDemo(bytes, { filename: 'reel1_dop_vs_er33t_m1.dm2' });
    expect(demo.header.flagIds).toEqual(['flag_purple', 'flag_blue']);

    let totalShots = 0;
    let totalHitSplats = 0;
    let totalGrenBounces = 0;
    let totalGrenDets = 0;
    let overSpeedProjectiles = 0;
    let flagMismatches = 0;

    for (let i = 0; i < demo.frames.length; i++) {
      const snap = decodeDemoFrameAt(demo, i);
      if (!snap) continue;
      totalShots += snap.shotEvents?.length ?? 0;
      for (const sp of snap.splats) {
        if (sp.hitPlayerId) totalHitSplats++;
      }
      for (const g of snap.grenadeEvents ?? []) {
        if (g.kind === 'bounce') totalGrenBounces++;
        else if (g.kind === 'detonate') totalGrenDets++;
      }
      for (const pr of snap.projectiles) {
        if (Math.hypot(pr.velocity[0], pr.velocity[1], pr.velocity[2]) > DM2_MAX_PROJECTILE_SPEED_UPS) {
          overSpeedProjectiles++;
        }
      }
      for (const fl of snap.flags) {
        const expectedTeam = fl.id === 'flag_purple' ? 1 : fl.id === 'flag_blue' ? 2 : 0;
        if (expectedTeam && fl.team !== expectedTeam) flagMismatches++;
      }
    }

    expect(totalShots).toBeGreaterThan(9_000);
    expect(totalHitSplats).toBeGreaterThan(100);
    expect(totalGrenBounces).toBeGreaterThan(100);
    expect(totalGrenDets).toBeGreaterThan(10);
    expect(totalGrenDets).toBeLessThan(500); // verifies bogus count===8 grenade explosion spam stays fixed!
    expect(overSpeedProjectiles).toBe(0);
    expect(flagMismatches).toBe(0);
    expect(demo.header.markers.some((m) => m.kind === 'grab')).toBe(true);
    expect(demo.header.markers.some((m) => m.kind === 'capture')).toBe(true);
    expect(demo.header.markers.some((m) => m.kind === 'round')).toBe(true);

    // Also verify reel3_er33t_vs_dop.dm2 when present
    const reel3Path = path.join(pballDir!, 'demos', 'reel3_er33t_vs_dop.dm2');
    if (fs.existsSync(reel3Path)) {
      const demo3 = convertDm2BytesToParsedDemo(new Uint8Array(fs.readFileSync(reel3Path)), {
        filename: 'reel3_er33t_vs_dop.dm2',
      });
      let r3Shots = 0;
      let r3HitSplats = 0;
      let r3GrenDets = 0;
      let r3OverSpeed = 0;
      for (let i = 0; i < demo3.frames.length; i++) {
        const snap = decodeDemoFrameAt(demo3, i);
        if (!snap) continue;
        r3Shots += snap.shotEvents?.length ?? 0;
        for (const sp of snap.splats) if (sp.hitPlayerId) r3HitSplats++;
        for (const g of snap.grenadeEvents ?? []) if (g.kind === 'detonate') r3GrenDets++;
        for (const pr of snap.projectiles) {
          if (Math.hypot(pr.velocity[0], pr.velocity[1], pr.velocity[2]) > DM2_MAX_PROJECTILE_SPEED_UPS) {
            r3OverSpeed++;
          }
        }
      }
      expect(r3Shots).toBeGreaterThan(1_500);
      expect(r3HitSplats).toBeGreaterThan(30);
      expect(r3GrenDets).toBeLessThan(100);
      expect(r3OverSpeed).toBe(0);
    }
  });
});

// ============================================================================
// 2. LANE 2 — `DemoAudioBridge` (`demoAudioBridge.ts`, RE-EXPORTED VIA `index.ts`)
// ============================================================================

describe('Wave 10 Lane 2: DemoAudioBridge (scrub mute, SnapshotBallistics reset & full 3D routing)', () => {
  function makeWorldSnap(tick: number, serverTimeMs: number): WorldSnapshot {
    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('audio-room', 'AudioArena', map, 'ctf');
    const p1 = world.addPlayer('p1', 'PovPlayer', false, 1);
    const p2 = world.addPlayer('p2', 'EnemyPlayer', false, 2);
    p1.alive = true;
    p2.alive = true;
    const snap = world.buildSnapshot([world.getSummary(8)], []);
    snap.tick = tick;
    snap.serverTimeMs = serverTimeMs;
    snap.mapName = 'pbcup';
    snap.shotEvents = [];
    snap.splats = [];
    snap.grenadeEvents = [];
    return snap;
  }

  it('exports default constants and pure Q2->Three & surface helpers', () => {
    expect(DEFAULT_SEEK_JUMP_THRESHOLD_MS).toBe(450);
    expect(DEFAULT_MAX_SHOTS_PER_TICK).toBe(4);
    expect(DEFAULT_MAX_SPLATS_PER_TICK).toBe(3);
    expect(DEFAULT_MAX_GRENADES_PER_TICK).toBe(2);
    expect(DEFAULT_FOOTSTEP_STRIDE_METERS).toBe(2.6);
    expect(DEFAULT_MIN_FOOTSTEP_SPACING_MS).toBe(180);
    expect(FREE_CAM_AUDIO_LISTENER_ID).toBe('__freecam__');

    const out: [number, number, number] = [0, 0, 0];
    expect(q2ToThreeAudioMeters([320, 64, 42], out)).toBe(out);
    expect(out[0]).toBeCloseTo(10, 5);
    expect(out[1]).toBeCloseTo(42 / 32, 5);
    expect(out[2]).toBeCloseTo(-2, 5);

    expect(inferDemoFootstepSurface('pbcup')).toBe('snow');
    expect(inferDemoFootstepSurface('castle1')).toBe('wood');
    expect(inferDemoFootstepSurface('blitz')).toBe('grass');
    expect(inferDemoFootstepSurface('sandtrap')).toBe('sand');
    expect(inferDemoFootstepSurface('warhouse')).toBe('default');
    expect(inferDemoFootstepSurface('factory')).toBe('metal');
  });

  it('mutes on first frame, pause, backward scrub, and jump > 450ms, and resets real SnapshotBallistics via seekEpoch', () => {
    const ballistics = new SnapshotBallistics();
    const ballisticsShots: number[] = [];
    const routedRoomIds: string[] = [];

    const sink: DemoAudioSink = {
      playBallistics(snap, localId, alive) {
        routedRoomIds.push(snap.roomId);
        ballistics.accept(snap, localId, alive, {
          playMarkerShot: () => ballisticsShots.push(snap.tick),
          playPaintSegment: () => {},
        });
      },
      playMarkerShot: vi.fn(),
      playSplat: vi.fn(),
      playHitConfirm: vi.fn(),
      playFlagCue: vi.fn(),
      playGrenadePop: vi.fn(),
      playGrenadeBounce: vi.fn(),
      playFootstep: vi.fn(),
      playLanding: vi.fn(),
    };

    const bridge = new DemoAudioBridge(sink);

    const snapAt = (tick: number, timeMs: number, withRemoteShot = false): WorldSnapshot => {
      const s = makeWorldSnap(tick, timeMs);
      if (withRemoteShot) {
        s.shotEvents = [
          {
            id: tick * 10,
            shooterId: 'p2',
            team: 2,
            marker: 'automag',
            origin: [200, 0, 24],
            dir: [-1, 0, 0],
          },
        ];
      }
      return s;
    };

    // 1. First frame seeds silently (0 cues)
    expect(
      bridge.step({
        snap: snapAt(1, 0, true),
        currentTimeMs: 0,
        playing: true,
        povPlayerId: 'p1',
        povMode: 'first_person',
      }),
    ).toBe(0);

    // 2. Active forward playback dispatches remote shot to real SnapshotBallistics
    expect(
      bridge.step({
        snap: snapAt(5, 100, true),
        currentTimeMs: 100,
        playing: true,
        povPlayerId: 'p1',
        povMode: 'first_person',
      }),
    ).toBe(1);
    expect(ballisticsShots).toEqual([5]);

    // 3. Paused frame -> strictly 0 cues!
    expect(
      bridge.step({
        snap: snapAt(6, 200, true),
        currentTimeMs: 200,
        playing: false,
        povPlayerId: 'p1',
        povMode: 'first_person',
      }),
    ).toBe(0);

    // 4. Backward scrub to t=0 -> strictly 0 cues AND bumps seekEpoch so SnapshotBallistics resets!
    expect(
      bridge.step({
        snap: snapAt(1, 0, true),
        currentTimeMs: 0,
        playing: true,
        povPlayerId: 'p1',
        povMode: 'first_person',
      }),
    ).toBe(0);

    // 5. Replaying tick 5 after backward scrub MUST fire remote shot again via `#s<epoch>` roomId reset!
    expect(
      bridge.step({
        snap: snapAt(5, 100, true),
        currentTimeMs: 100,
        playing: true,
        povPlayerId: 'p1',
        povMode: 'first_person',
      }),
    ).toBe(1);
    expect(ballisticsShots).toEqual([5, 5]);
    expect(routedRoomIds[routedRoomIds.length - 1]).toMatch(/^audio-room#s\d+$/);

    // 6. Large forward jump (> 450ms) -> silent re-seed (0 cues)
    expect(
      bridge.step({
        snap: snapAt(20, 900, true),
        currentTimeMs: 900,
        playing: true,
        povPlayerId: 'p1',
        povMode: 'first_person',
      }),
    ).toBe(0);
  });

  it('routes POV local cracks, Free Cam spatial ballistics, 3D splats/hit-confirm, grenades, deduped flag cues & footsteps/landings', () => {
    const playBallistics = vi.fn();
    const playMarkerShot = vi.fn();
    const playSplat = vi.fn();
    const playHitConfirm = vi.fn();
    const playFlagCue = vi.fn();
    const playGrenadePop = vi.fn();
    const playGrenadeBounce = vi.fn();
    const playFootstep = vi.fn();
    const playLanding = vi.fn();

    const bridge = new DemoAudioBridge({
      playBallistics,
      playMarkerShot,
      playSplat,
      playHitConfirm,
      playFlagCue,
      playGrenadePop,
      playGrenadeBounce,
      playFootstep,
      playLanding,
    });

    // Baseline frame (flag home, POV airborne falling at -256 u/s = -8 m/s)
    const s0 = makeWorldSnap(1, 0);
    s0.players[0].origin = [0, 0, 64];
    s0.players[0].onGround = false;
    s0.players[0].velocity = [0, 0, -256];
    s0.flags = [{ id: 'flag_blue', team: 2, origin: [400, 0, 24], state: 'home', carrierId: null }];
    bridge.step({ snap: s0, currentTimeMs: 0, playing: true, povPlayerId: 'p1', povMode: 'first_person' });

    // Tick 2 (200ms): POV shot + enemy hit splat + grenade bounce/pop + flag grab + landing!
    const s1 = makeWorldSnap(2, 200);
    s1.players[0].origin = [0, 0, 24];
    s1.players[0].onGround = true;
    s1.players[0].velocity = [0, 0, 0];
    s1.flags = [{ id: 'flag_blue', team: 2, origin: [0, 0, 24], state: 'carried', carrierId: 'p1' }];
    s1.shotEvents = [
      { id: 10, shooterId: 'p1', team: 1, marker: 'autococker', origin: [0, 0, 24], dir: [1, 0, 0] },
    ];
    s1.splats = [
      {
        id: 20,
        origin: [320, 64, 32],
        normal: [-1, 0, 0],
        color: 'purple',
        team: 1,
        shooterId: 'p1',
        hitPlayerId: 'p2',
        hitZone: 'torso',
      },
    ];
    s1.grenadeEvents = [
      { id: 30, kind: 'bounce', origin: [64, 0, 16], team: 1, color: 'purple' },
      { id: 31, kind: 'detonate', origin: [96, 0, 16], team: 1, color: 'purple' },
    ];

    const cues1 = bridge.step({
      snap: s1,
      currentTimeMs: 200,
      playing: true,
      povPlayerId: 'p1',
      povMode: 'first_person',
      markers: [{ timeMs: 180, tick: 2, frameIndex: 1, kind: 'grab', label: 'Flag Grab', team: 1 }],
    });
    expect(cues1).toBeGreaterThanOrEqual(6);
    expect(playMarkerShot).toHaveBeenCalledWith('autococker', 0.36);
    expect(playSplat).toHaveBeenCalledTimes(1);
    expect(playHitConfirm).toHaveBeenCalledWith(true);
    expect(playGrenadeBounce).toHaveBeenCalledTimes(1);
    expect(playGrenadePop).toHaveBeenCalledTimes(1);
    // Flag grab state transition + grab marker on same tick deduped to strictly ONE 'grab' cue!
    expect(playFlagCue).toHaveBeenCalledTimes(1);
    expect(playFlagCue).toHaveBeenCalledWith('grab');
    expect(playLanding).toHaveBeenCalledTimes(1);

    // Tick 3 (420ms): POV travels 100u (> 2.6m = 83.2u) onGround -> triggers footstep; flag captured with score bump!
    const s2 = makeWorldSnap(3, 420);
    s2.players[0].origin = [100, 0, 24];
    s2.players[0].onGround = true;
    s2.players[0].crouchSliding = true;
    s2.scores = { 1: 1, 2: 0 };
    s2.flags = [{ id: 'flag_blue', team: 2, origin: [400, 0, 24], state: 'home', carrierId: null }];
    bridge.step({ snap: s2, currentTimeMs: 420, playing: true, povPlayerId: 'p1', povMode: 'first_person' });

    expect(playFootstep).toHaveBeenCalledWith('snow', true);
    expect(playFlagCue).toHaveBeenLastCalledWith('capture');

    // Tick 4 (520ms): Free Cam mode passes '__freecam__' and alive=true to playBallistics
    const s3 = makeWorldSnap(4, 520);
    bridge.step({ snap: s3, currentTimeMs: 520, playing: true, povPlayerId: 'p1', povMode: 'free' });
    const lastBallisticsArgs = playBallistics.mock.calls[playBallistics.mock.calls.length - 1];
    expect(lastBallisticsArgs[1]).toBe(FREE_CAM_AUDIO_LISTENER_ID);
    expect(lastBallisticsArgs[2]).toBe(true);

    // Tick 5 (620ms): Polyphony cap & high-water ID dedup on a dense burst (10 shots, 8 splats, 6 grenades)
    playMarkerShot.mockClear();
    playSplat.mockClear();
    playGrenadePop.mockClear();
    const burst = makeWorldSnap(5, 620);
    burst.shotEvents = Array.from({ length: 10 }, (_, idx) => ({
      id: 500 + idx,
      shooterId: 'p1',
      team: 1,
      marker: 'autococker' as const,
      origin: [0, 0, 24] as [number, number, number],
      dir: [1, 0, 0] as [number, number, number],
    }));
    burst.splats = Array.from({ length: 8 }, (_, idx) => ({
      id: 600 + idx,
      origin: [100 + idx * 8, 0, 24] as [number, number, number],
      normal: [-1, 0, 0] as [number, number, number],
      color: 'purple' as const,
      team: 1,
    }));
    burst.grenadeEvents = Array.from({ length: 6 }, (_, idx) => ({
      id: 700 + idx,
      kind: 'detonate' as const,
      origin: [120 + idx * 8, 0, 16] as [number, number, number],
      team: 1,
      color: 'purple' as const,
    }));
    bridge.step({ snap: burst, currentTimeMs: 620, playing: true, povPlayerId: 'p1', povMode: 'first_person' });
    expect(playMarkerShot).toHaveBeenCalledTimes(DEFAULT_MAX_SHOTS_PER_TICK);
    expect(playSplat).toHaveBeenCalledTimes(DEFAULT_MAX_SPLATS_PER_TICK);
    expect(playGrenadePop).toHaveBeenCalledTimes(DEFAULT_MAX_GRENADES_PER_TICK);

    // Re-stepping same IDs emits 0 duplicates!
    playMarkerShot.mockClear();
    playSplat.mockClear();
    playGrenadePop.mockClear();
    bridge.step({ snap: burst, currentTimeMs: 650, playing: true, povPlayerId: 'p1', povMode: 'first_person' });
    expect(playMarkerShot).toHaveBeenCalledTimes(0);
    expect(playSplat).toHaveBeenCalledTimes(0);
    expect(playGrenadePop).toHaveBeenCalledTimes(0);

    // reset() cleanly clears baselines -> next step is a silent first-frame re-seed (0 cues)
    bridge.reset();
    expect(
      bridge.step({ snap: burst, currentTimeMs: 700, playing: true, povPlayerId: 'p1', povMode: 'first_person' }),
    ).toBe(0);
  });
});

// ============================================================================
// 3. LANE 3 — SHARE-LINK `&pov=` + `ReplayUi` COPY LINK FLASH + HYGIENE
// ============================================================================

describe('Wave 10 Lane 3: Share-Link `&pov=` Round-Trip, Copy Link Flash & Static Hygiene', () => {
  it('sanitizes POV handles via formatShareablePovHandle and round-trips getShareUrl() (1P/3P includes &pov=, Free Cam omits)', () => {
    expect(formatShareablePovHandle('  [eR33t]DirtyTaco  ')).toBe('[eR33t]DirtyTaco');
    expect(formatShareablePovHandle('Blitz\x00\x07\t\n33t')).toBe('Blitz33t');
    expect(formatShareablePovHandle('Blitz   33t')).toBe('Blitz 33t');
    expect(formatShareablePovHandle('A'.repeat(50))?.length).toBe(32);
    expect(formatShareablePovHandle('   \x00  ')).toBeUndefined();
    expect(formatShareablePovHandle(null)).toBeUndefined();

    const bytes = buildSampleContainerBytes('reel3_er33t_vs_dop.dm2');
    const copied: string[] = [];
    const toasts: string[] = [];
    const studio = createDemoStudio(
      {
        onCopyShareLink: (url) => copied.push(url),
        onToast: (msg) => toasts.push(msg),
      },
      { bindKeyboard: false },
    );
    studio.loadDemo(bytes, { autoPlay: false, showUi: false, filename: 'reel3_er33t_vs_dop.dm2' });
    studio.player.seekTime(6000);
    studio.player.setPovPlayer('p_taco');

    // 1P camera -> includes &pov=%5BeR33t%5DDirtyTaco and round-trips through parseDemoDeepLink!
    studio.setCameraMode('first');
    const url1p = studio.getShareUrl('https://dp3.example.com/')!;
    expect(url1p).toContain('demo=reel3_er33t_vs_dop.dm2');
    expect(url1p).toContain('t=6');
    expect(url1p).toContain('cam=first');
    expect(url1p).toContain('pov=%5BeR33t%5DDirtyTaco');

    const parsed1p = parseDemoDeepLink(url1p)!;
    expect(parsed1p.filename).toBe('reel3_er33t_vs_dop.dm2');
    expect(parsed1p.timeSec).toBe(6);
    expect(parsed1p.cam).toBe('first');
    expect(parsed1p.pov).toBe('[eR33t]DirtyTaco');
    expect(resolveDemoPovPlayerId(studio.player.getDemo()!.header, parsed1p.pov!)).toBe('p_taco');

    // 3P camera -> keeps &pov=
    studio.setCameraMode('third');
    const url3p = studio.getShareUrl('https://dp3.example.com/')!;
    expect(url3p).toContain('cam=third');
    expect(url3p).toContain('pov=%5BeR33t%5DDirtyTaco');

    // Free Cam -> strictly OMITS &pov=!
    studio.setCameraMode('free');
    const urlFree = studio.getShareUrl('https://dp3.example.com/')!;
    expect(urlFree).toContain('cam=free');
    expect(urlFree).not.toContain('pov=');

    studio.dispose();
  });

  it('flashes ReplayUi Copy Link button to "Link Copied!" for 1800ms and cleans timers safely on hide()/dispose()', () => {
    vi.useFakeTimers();
    const dom = installFakeDom();
    try {
      const player = new DemoPlayer();
      player.load(buildSampleContainerBytes('reel3_er33t_vs_dop.dm2'), {
        filename: 'reel3_er33t_vs_dop.dm2',
      });
      const onCopyLink = vi.fn();
      const ui = new ReplayUi(player, { bindKeyboard: false, onCopyLink });
      ui.show();

      const root = dom.body.findFirst((el) => el.id === REPLAY_UI_ROOT_ID)!;
      const copyBtn = root.findFirst((el) => el.classList.contains('dp3-rpl-copy'))!;
      expect(copyBtn).not.toBeNull();
      expect(copyBtn.textContent).toBe('Copy Link');

      // Click flashes to "Link Copied!" + .dp3-rpl-copied
      copyBtn.click();
      expect(onCopyLink).toHaveBeenCalledTimes(1);
      expect(copyBtn.textContent).toBe('Link Copied!');
      expect(copyBtn.classList.contains('dp3-rpl-copied')).toBe(true);

      // Reverts cleanly after 1800ms
      vi.advanceTimersByTime(1850);
      expect(copyBtn.textContent).toBe('Copy Link');
      expect(copyBtn.classList.contains('dp3-rpl-copied')).toBe(false);

      // Click again and hide() immediately -> resets label & clears timer safely
      copyBtn.click();
      expect(copyBtn.textContent).toBe('Link Copied!');
      ui.hide();
      expect(copyBtn.textContent).toBe('Copy Link');
      expect(copyBtn.classList.contains('dp3-rpl-copied')).toBe(false);

      ui.dispose();
      vi.advanceTimersByTime(2000);
    } finally {
      dom.restore();
      vi.useRealTimers();
    }
  });

  it('enforces Wave 10 static security, AUDIO_DIFF=0 isolation, and portable-path guardrails across all owned files', () => {
    for (const filePath of OWNED_CLIENT_FILES) {
      const src = fs.readFileSync(filePath, 'utf8');
      const name = path.basename(filePath);
      expect(src, `${name} zero backdrop-filter`).not.toMatch(/backdrop-filter/i);
      expect(src, `${name} zero HTML sinks`).not.toMatch(
        /\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML\b/,
      );
      expect(src, `${name} zero bare three imports`).not.toMatch(
        /(?:import|export)\s+[^'"]*from\s+['"]three['"]/,
      );
      expect(src, `${name} zero apps/server imports`).not.toMatch(/from\s+['"][^'"]*apps\/server/);
      expect(src, `${name} zero audio/** imports`).not.toMatch(/from\s+['"][^'"]*\/audio\//);
      expect(src, `${name} zero hardcoded user paths`).not.toMatch(
        /C:\\Users\\|\/Users\/[A-Za-z]|\/home\/[A-Za-z]/,
      );
    }
  });
});
