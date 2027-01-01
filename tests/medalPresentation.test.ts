import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildBuiltinSpeedballMap } from '../packages/bsp/src/index.js';
import { buildPublicRoomSettings, MatchWorld, MEDAL_IDS, type SimPlayer, type MedalEvent, type MedalId } from '../packages/sim/src/index.js';
import { MatchAnalyticsCollector, formatDiscordMatchRecap } from '../apps/server/src/matchAnalytics.js';
import { pickupRecapV2 } from '../apps/server/src/medalHighlights.js';
import { MedalBook, MEDAL_STORAGE } from '../apps/client/src/core/medalBook.js';
import { CALL_SLOT, MedalAnnouncer, SLOT_SECONDS } from '../apps/client/src/audio/medalAnnouncer.js';
import { CombatFeedbackHudController } from '../apps/client/src/ui/combatFeedbackHud.js';
import { CombatFeedbackController } from '../apps/client/src/visuals/cameraJuice.js';
import { PickupDiffTracker } from '../apps/client/src/core/pickupDiffTracker.js';
import { buildClipboardRecapText, normalizeRecentMatchRecord } from '../apps/client/src/ui/matchHeatmapCard.js';

function setup() {
  const game = new MatchWorld('field', 'Field', buildBuiltinSpeedballMap(), 'ctf');
  game.addPlayer('h', 'Blitz', false, 1);
  game.addPlayer('b', 'Rat', true, 2);
  game.addPlayer('other', 'Blitz', false, 1);
  const snap = game.buildSnapshot([], []);
  const collector = new MatchAnalyticsCollector({
    roomId: game.roomId, mapName: snap.mapName, mode: 'ctf',
    startedAtMs: 1_800_000_000_000, worldStartMs: 900,
  });
  return { game, snap, collector };
}

function event(id: number, awards: MedalId[], playerId = 'h', chain?: number): MedalEvent {
  return { id, playerId, team: playerId === 'b' ? 2 : 1, timestampMs: id * 1000, awards, weapon: 'autococker', chain };
}

describe('Public CTF medal boundaries', () => {
  function run() {
    const world = new MatchWorld('room-1', 'Public', buildBuiltinSpeedballMap(), 'ctf',
      buildPublicRoomSettings('ctf'));
    const runner = world.addPlayer('h', 'Runner', false, 1);
    const ally = world.addPlayer('a', 'Ally', true, 1);
    const guard = world.addPlayer('b', 'Guard', true, 2);
    const last = world.addPlayer('c', 'Last', true, 2);
    const hooks = world as unknown as {
      eliminatePlayer(victim: SimPlayer, killer: SimPlayer, marker: 'automag'): void;
      checkEliminationRound(): void;
    };
    const book = new MedalBook({ getItem: () => null, setItem() {} });
    const observe = () => book.observe(world.buildSnapshot([], []), runner.id, false);
    observe();
    runner.pmove.origin = [...world.flags[1].homeOrigin];
    world.step();
    expect(runner.carryingFlagId).toBe(world.flags[1].id);
    hooks.eliminatePlayer(ally, guard, 'automag');
    hooks.eliminatePlayer(guard, runner, 'automag');
    hooks.eliminatePlayer(last, runner, 'automag');
    return { world, hooks, runner, book, observe };
  }

  it('settles a held-flag wipe without inventing a capture or ending the match case', () => {
    const { world, hooks, runner, book, observe } = run();
    hooks.checkEliminationRound();
    expect(world.roundState).toBe('intermission');
    expect(world.matchOver).toBe(false);
    expect(world.scores[1]).toBe(4);
    expect(runner.captures).toBe(0);
    expect(observe()?.medal).toBe('last_stand');
    expect(observe()).toBeUndefined();
    expect(book.match).toEqual({ double: 1, last_stand: 1 });
    for (let i = 0; i < 256 && world.roundState === 'intermission'; i++) world.step();
    expect(world.roundState).toBe('active');
    expect(observe()).toBeUndefined();
    expect(book.match).toEqual({ double: 1, last_stand: 1 });
  });

  it('awards Breakthrough once on the real five-point capture without a wipe', () => {
    const { world, runner, observe } = run();
    world.addPlayer('d', 'Defender', true, 2);
    runner.pmove.origin = [-1080, 0, 96];
    world.step();
    expect(world.scores[1]).toBe(5);
    expect(world.roundState).toBe('active');
    expect(runner.captures).toBe(1);
    expect(observe()?.medal).toBe('breakthrough');
    expect(observe()).toBeUndefined();
  });
});

describe('Match cards and AlexAI payloads', () => {
  it('retains the chronological record but spots a late Mega Kill and a human flag play ahead of bots', () => {
    const { snap, collector } = setup();
    const plays = [event(1, ['double'], 'b', 2), { ...event(5, ['mega'], 'h', 5), earnedAtMs: 4_985 },
      event(6, ['interception'], 'other'), event(7, ['unstoppable'], 'b')];
    snap.serverTimeMs = 7000;
    snap.medals = plays;
    collector.ingestSnapshotDelta(snap);
    collector.ingestSnapshotDelta(snap);
    const summary = collector.finalize();
    expect(summary.highlights.map(h => h.medal)).toEqual(['double', 'mega', 'interception', 'unstoppable']);
    expect(summary.highlights.map(h => h.spotlight)).toEqual([undefined, 1, 2, undefined]);
    expect(summary.highlights[1]).toMatchObject({
      timestampMs: summary.startedAtMs + 4085, playerId: 'h', count: 5, description: 'Blitz chained 5 tags · Autococker',
    });
    expect(summary.highlights[2].playerId).toBe('other');
    const notes = pickupRecapV2(summary).highlights;
    expect(notes.map(h => h.description)).toEqual([
      'Mega Kill · Blitz chained 5 tags · Autococker',
      expect.stringContaining('Interception · '),
    ]);
    expect(notes[0].medal).toBeUndefined();
    expect(summary.highlights[0].medal).toBe('double');
    const card = formatDiscordMatchRecap(summary);
    expect(card.highlights).toHaveLength(2);
    expect(card.highlights[0]).toMatch(/0:04.*Mega Kill/);
    expect(card.highlights[1]).toContain('Interception');
    const normalized = normalizeRecentMatchRecord(summary)!;
    expect(normalized.highlights[2]).toMatchObject({ medal: 'interception', kind: 'medal', spotlight: 2 });
    const text = buildClipboardRecapText(normalized);
    expect(text).toContain('Mega Kill');
    expect(text).not.toMatch(/Double Kill|Unstoppable/);
  });

  it('shares close calls across teammates and skips routine doubles', () => {
    for (const other of ['double', 'interception'] as const) {
      const { snap, collector } = setup();
      snap.medals = [event(1, [other], 'other'), event(2, ['mega'], 'h', 5), event(3, ['spree'])];
      collector.ingestSnapshotDelta(snap);
      const { highlights } = collector.finalize();
      expect(highlights.find(h => h.spotlight === 1)?.medal).toBe('mega');
      expect(highlights.find(h => h.spotlight === 2)?.medal).toBe(other === 'double' ? 'spree' : other);
    }
  });

  it('keeps separate lives separate and leaves the shared card quiet without a human highlight', () => {
    const { snap, collector } = setup();
    snap.medals = [event(1, ['double'], 'h', 2), event(2, ['triple'], 'b', 3)];
    collector.ingestSnapshotDelta(snap);
    const summary = collector.finalize();
    expect(summary.highlights.map(h => h.medal)).toEqual(['double', 'triple']);
    expect(formatDiscordMatchRecap(summary).highlights).toEqual([]);
    expect(pickupRecapV2(summary).highlights).toEqual([]);
    const history = { ...summary, highlights: [] };
    expect(pickupRecapV2(history)).toBe(history);
    expect(buildClipboardRecapText(normalizeRecentMatchRecord(summary)!)).not.toContain('Double Kill');
  });

  it('preserves a double from one life when a separate triple arrives within two seconds', () => {
    const { snap, collector } = setup();
    snap.medals = [event(1, ['double'], 'h', 2), event(2, ['triple'], 'h', 3)];
    collector.ingestSnapshotDelta(snap);
    const summary = collector.finalize();
    expect(summary.highlights.map(h => h.medal)).toEqual(['double', 'triple']);
    expect(summary.highlights[1].spotlight).toBe(1);
  });

  it('survives the 32-event cap, never takes a second rung of a solo chain, and stays below 50 kB', () => {
    const { snap, collector } = setup();
    for (let i = 1; i <= 140; i++) {
      snap.medals = [i === 1 ? event(1, ['mega'], 'h', 5)
        : i === 3 ? event(3, ['triple'], 'h', 3)
        : i === 4 ? event(4, ['rampage'])
        : event(i, ['last_stand'], 'b')];
      collector.ingestSnapshotDelta(snap);
    }
    const summary = collector.finalize();
    expect(summary.highlights).toHaveLength(32);
    expect(summary.highlights.filter(h => h.spotlight).map(h => h.medal)).toEqual(['mega', 'rampage']);
    expect(Buffer.byteLength(JSON.stringify(summary))).toBeLessThan(50_000);
  });

  it('does not infer a callout from roster deltas or a score when the authoritative list is empty', () => {
    const { snap, collector } = setup();
    const tracker = new PickupDiffTracker();
    tracker.step(snap, 'h');
    snap.players[0].kills = 5;
    snap.players[0].returns = 1;
    snap.players[0].captures = 1;
    snap.players[0].grenades = (snap.players[0].grenades ?? 0) + 1;
    snap.matchOver = true;
    snap.announcements = [{ id: 1, kind: 'flag', flagAction: 'capture', actorId: 'h', text: '', accent: 'red', timestampMs: 1000 }];
    expect(tracker.step(snap, 'h').map(e => e.kind)).toEqual(['grenade']);
    collector.ingestSnapshotDelta(snap);
    expect(collector.finalize().highlights).toEqual([]);
  });
});

describe('Local case and single-slot combat feedback', () => {
  it('credits every unlock once, only to the right player, and remembers a target across reloads', async () => {
    let value = '';
    const storage = { getItem: () => value, setItem: (key: string, text: string) => {
      expect(key).toBe(MEDAL_STORAGE); value = text;
    } };
    const { snap } = setup();
    const book = new MedalBook(storage);
    book.target = 'interception';
    snap.medals = [event(1, ['marksman'])];
    expect(book.observe(snap, 'h', false)).toBeUndefined(); // never credit a join backlog
    snap.medals.push(event(2, ['shutdown'], 'other'), event(3, ['double'], 'h', 2),
      event(4, ['mega'], 'h', 5), event(5, ['marksman']));
    const result = book.observe(snap, 'h', false);
    expect(result).toMatchObject({ medal: 'mega', chain: 5, first: true, record: true });
    expect(book.observe(snap, 'h', false)).toBeUndefined();
    expect(book.best).toBe(5);
    expect(book.match).toEqual({ double: 1, mega: 1, marksman: 1 });
    await Promise.resolve();
    const restored = new MedalBook(storage);
    expect(restored.totals).toEqual(book.totals);
    expect(restored.matchBest).toBe(0);
    expect(restored.next).toBe('interception');
    restored.observe(snap, 'h', false);
    snap.medals.push(event(6, ['interception']));
    expect(restored.observe(snap, 'h', false)).toMatchObject({
      completedTarget: 'interception', detail: 'Stop and recovery · Target hit',
    });
    expect(restored.next).toBe('spree');
    expect(restored.newThisMatch.has('interception')).toBe(true);
    expect(value).not.toContain('Blitz');
  });

  it('skips practice, spectators and warmup and counts a long run exactly once', () => {
    const { snap } = setup();
    const book = new MedalBook();
    book.observe(snap, 'h', false);
    snap.medals = [event(1, ['mega'], 'h', 5)];
    book.observe(snap, 'h', true);
    snap.players[0].isSpectator = true;
    snap.medals.push(event(2, ['marksman']));
    book.observe(snap, 'h', false);
    snap.players[0].isSpectator = false;
    snap.scrim = { phase: 'warmup', isScrim: true, teamsLocked: false, botsEnabled: false, readyRequired: false, readyPlayerIds: [] };
    snap.medals.push(event(3, ['marksman']));
    book.observe(snap, 'h', false);
    expect(book.unlocked).toBe(0);
    snap.scrim.phase = 'live';
    snap.medals.push(event(4, ['mega'], 'h', 8));
    book.observe(snap, 'h', false);
    expect(book.totals).toEqual({ mega: 1 });
    expect(book.best).toBe(8);
    snap.medals.push(event(5, ['rampage']));
    expect(book.observe(snap, 'h', false)).toMatchObject({ medal: 'rampage', first: true });
    expect(book.totals).toEqual({ mega: 1, rampage: 1 });
    expect(book.best).toBe(8);
    snap.matchOver = true;
    book.observe(snap, 'h', false);
    snap.matchOver = false;
    book.observe(snap, 'h', false);
    expect(book.match).toEqual({});
    expect(book.unlocked).toBe(2);
  });

  it('tracks the actual length of a targeted run and suggests a fresh challenge', () => {
    const { snap } = setup();
    const book = new MedalBook();
    book.observe(snap, 'h', false);
    book.target = 'mega';
    snap.medals = [event(1, ['mega'], 'h', 6)];
    expect(book.observe(snap, 'h', false)?.detail).toBe('6 rapid tags · Target hit');
    expect(book.totals).toEqual({ mega: 1 });
    expect(book.next).toBe('spree');
  });

  it('migrates audio choices but leaves the old case intact under its own key', () => {
    const book = new MedalBook({
      getItem: key => key === 'dp3.medals.v1' ? '{"totals":{"mega":99},"volume":35,"mode":"off"}' : null,
      setItem: vi.fn(),
    });
    expect(book.totals).toEqual({});
    expect(book.mode).toBe('off');
    expect(book.volume).toBe(35);
  });

  it('rejects corrupt local records and handles blocked storage without affecting play', async () => {
    const book = new MedalBook({
      getItem: () => '{"totals":{"marksman":-1,"triple":4,"other":200},"target":"constructor","mode":"other","volume":500}',
      setItem: () => { throw Error('private'); },
    });
    expect(book.totals).toEqual({ triple: 4 });
    expect(book.target).toBeUndefined();
    expect(book.mode).toBe('highlights');
    expect(book.volume).toBe(100);
    expect(() => book.save()).not.toThrow();
    expect(new MedalBook({ getItem: () => '{', setItem: vi.fn() }).unlocked).toBe(0);
  });

  it('holds a high-value headline against lesser events then fades it', () => {
    const impact = new CombatFeedbackController();
    for (let n = 0; n < 5; n++) impact.recordTag('blue', true, 100 + n * 200, false);
    expect(impact.state.hitmarkerElim).toBe(true);
    expect(impact.state.streakLabel).toBe('');
    const hud = new CombatFeedbackHudController({ document: null });
    const play = { medal: 'mega', detail: '5 rapid tags', chain: 5, first: true, record: true } as const;
    expect(hud.pushMedal(play, 200)).toBe(true);
    expect(hud.pushMedal({ ...play, medal: 'marksman' }, 600)).toBe(false);
    expect(hud.getActiveEvent()?.title).toBe('Mega Kill');
    expect(hud.pushMedal({ ...play, medal: 'unstoppable' }, 700)).toBe(true);
    expect(hud.getActiveEvent()?.title).toBe('Unstoppable');
    hud.tick(2800);
    expect(hud.getActiveEvent()).toBeNull();
  });
});

describe('Medal announcer', () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
  it('backs off after a network failure but lets a manual preview fetch again', async () => {
    vi.useFakeTimers();
    const output = { context: {} } as GainNode;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }));
    const voice = new MedalAnnouncer(new MedalBook(), () => output, () => false);
    expect(await voice.prepare()).toBeUndefined();
    for (let i = 0; i < 64; i++) voice.prepare();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await voice.preview('perfect')).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('uses every slot once, coalesces a burst, and yields to team voice, mute, and round changes', async () => {
    vi.useFakeTimers();
    expect(Object.keys(CALL_SLOT).sort()).toEqual([...MEDAL_IDS].sort());
    expect([...new Set(Object.values(CALL_SLOT))].sort((a,b) => a-b)).toEqual(MEDAL_IDS.map((_, i) => i));
    const start = vi.fn();
    const output = { context: {
      currentTime: 0, decodeAudioData: async () => ({}),
      createGain: () => ({ connect: vi.fn(), gain: { value: 0, setTargetAtTime: vi.fn() }, context: { currentTime: 0 } }),
      createBufferSource: () => ({ connect: vi.fn(), start, stop: vi.fn() }),
    } } as unknown as GainNode;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, arrayBuffer: async () => new ArrayBuffer(4) }));
    let speaking = false;
    const book = new MedalBook();
    const voice = new MedalAnnouncer(book, () => output, () => speaking);
    const call = (medal: MedalId) => voice.call({ medal, first: false, record: false, detail: '', chain: 0 }, performance.now());
    await voice.prepare();
    voice.call({ medal: 'double', first: true, completedTarget: 'double',
      record: false, detail: '', chain: 2 }, performance.now());
    await vi.advanceTimersByTimeAsync(200);
    expect(start).not.toHaveBeenCalled();
    call('triple'); call('mega'); call('double');
    await vi.advanceTimersByTimeAsync(130);
    expect(start).toHaveBeenCalledExactlyOnceWith(0, 3 * SLOT_SECONDS, SLOT_SECONDS);
    call('unstoppable');
    speaking = true;
    await vi.advanceTimersByTimeAsync(2000);
    speaking = false;
    call('overkill');
    voice.stop();
    await vi.advanceTimersByTimeAsync(120);
    book.mode = 'off';
    call('breakthrough');
    await vi.advanceTimersByTimeAsync(3000);
    expect(start).toHaveBeenCalledTimes(1);
    book.mode = 'highlights';
    call('triple');
    await vi.advanceTimersByTimeAsync(2100);
    call('marksman'); // through the normal playback time but in the quiet window
    await vi.advanceTimersByTimeAsync(240);
    expect(start).toHaveBeenCalledTimes(2);
    call('mega'); // a higher exceptional feat can break the quiet window
    await vi.advanceTimersByTimeAsync(200);
    expect(start).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(9050);
    call('spree');
    await vi.advanceTimersByTimeAsync(200);
    expect(start).toHaveBeenCalledTimes(4);
    voice.stop();
    book.mode = 'all';
    call('double');
    await vi.advanceTimersByTimeAsync(200);
    expect(start).toHaveBeenLastCalledWith(0, 0, SLOT_SECONDS);
    expect(start).toHaveBeenCalledTimes(5);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
