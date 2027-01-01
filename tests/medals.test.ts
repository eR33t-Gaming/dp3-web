import { describe, expect, it } from 'vitest';
import { buildBuiltinSpeedballMap, type TeamId, type Vec3 } from '../packages/bsp/src/index.js';
import { CHAIN_GAP_MS, MEDAL_IDS, MatchWorld, leadMedal, type SimPlayer } from '../packages/sim/src/index.js';
import { MatchMedals } from '../packages/sim/src/matchMedals.js';

function actor(id: string, team: TeamId) {
  return { id, team, alive: true, isSpectator: false, manualSpectate: false,
    carryingFlagId: null as string | null, shotSeq: 0 };
}

function fixture() {
  const book = new MatchMedals();
  const p = actor('p', 1), q = actor('q', 2), r = actor('r', 1);
  for (const a of [p, q, r]) book.spawn(a, 0);
  return { book, p, q, r };
}

describe('DP3 medal rules', () => {
  it.each([[2, 'double'], [3, 'triple'], [4, 'overkill'], [5, 'mega'], [6, 'mega']] as const)(
    'settles %i distinct tags as a single %s, inclusive at 2s', (length, id) => {
      const { book, p } = fixture();
      expect(MEDAL_IDS).toHaveLength(14);
      expect(CHAIN_GAP_MS).toBe(2_000);
      for (let i = 0; i < length; i++) {
        book.tag(p, actor(String(i), 2), i * CHAIN_GAP_MS, 'carbine');
        expect(book.events(i * CHAIN_GAP_MS)).toHaveLength(0);
      }
      const end = CHAIN_GAP_MS * length;
      expect(book.events(end)).toHaveLength(0);
      const settled = book.events(end + 1);
      expect(settled).toHaveLength(1);
      expect(settled[0]).toMatchObject({ awards: [id], chain: length, earnedAtMs: end - CHAIN_GAP_MS });
      expect(book.events(end + 2, true)).toBe(settled);
      expect(book.events(end + 2_002)).toHaveLength(0);
      expect(settled).toHaveLength(1);
    });

  it('does not let one target extend a chain or leak progress across lives and rounds', () => {
    const { book, p, q } = fixture();
    book.tag(p, q, 0, 'carbine');
    book.tag(p, q, 1_800, 'carbine');
    book.tag(p, actor('b', 2), 2_001, 'carbine');
    expect(book.events(2_001)).toEqual([]);
    book.tag(p, actor('c', 2), 2_040, 'carbine');
    book.defeat(p, null, 2_100);
    expect(book.events(2_100).map(e => e.awards)).toEqual([['double']]);
    book.spawn(p, 2_150);
    book.tag(p, q, 2_175, 'automag');
    book.tag(p, actor('b', 2), 2_200, 'automag');
    expect(book.events(2_200, true).map(e => e.awards)).toEqual([['double'], ['double']]);
    book.tag(p, actor('c', 2), 2_240, 'automag');
    book.tag(p, actor('d', 2), 2_260, 'automag');
    book.resetMatch();
    expect(book.events(2_300, true)).toEqual([]);
  });

  it('requires all three opening balls to eliminate different opponents, in any arrival order', () => {
    const { book, p, q, r } = fixture();
    const fire = (seq: number, who: typeof p, t: number) =>
      book.tag(p, who, t, 'automag', { spawnTimeMs: t - 10, team: p.team, shotSeq: seq });
    fire(1, q, 100);
    fire(3, q, 150);
    fire(2, actor('z', 2), 200);
    fire(4, actor('a', 2), 300);
    expect(book.events(300)).toEqual([]);
    p.shotSeq = 4;
    book.spawn(p, 500);
    fire(5, q, 600);
    fire(7, actor('b', 2), 750);
    fire(6, r, 760); // friendly
    fire(4, actor('c', 2), 780); // last life's ball
    expect(book.events(780)).toEqual([]);
    fire(6, actor('d', 2), 790);
    expect(book.events(790).map(e => e.awards)).toEqual([['perfect']]);
  });

  it('requires a long-range marker hit, rejects friendly, spectator, grenade and stale shots', () => {
    const { book, p, q, r } = fixture();
    const shot = { spawnTimeMs: 40, shotSeq: 1, team: p.team };
    book.tag(p, r, 200, 'automag', shot, 1500);
    book.tag(p, p, 202, 'automag', shot, 1500);
    p.isSpectator = true;
    book.tag(p, q, 203, 'automag', shot, 1500);
    p.isSpectator = false;
    book.tag(p, q, 220, 'automag', shot, 1279.99);
    book.tag(p, q, 222, 'grenade', shot, 2000);
    expect(book.events(222)).toEqual([]);
    book.tag(p, q, 230, 'automag', shot, 1280);
    expect(book.events(230).map(e => e.awards)).toEqual([['marksman']]);
    book.spawn(p, 300);
    book.tag(p, q, 330, 'carbine', shot, 1300);
    book.tag(p, q, 331, 'carbine', { ...shot, spawnTimeMs: 320, team: 2 }, 1300);
    expect(book.events(331)).toHaveLength(1);
  });

  it('uses the actual launch clock when forward lag compensation backdates a shot', () => {
    const { book, p, q } = fixture();
    book.spawn(p, 100);
    const shot = { team: p.team, shotSeq: 1, spawnTimeMs: 62, launchTimeMs: 110 };
    book.tag(p, q, 560, 'automag', shot, 1_400);
    expect(book.events(560).flatMap(e => e.awards)).toEqual(['marksman']);
  });

  it('requires a final-ball mask trade with the actual attacker at least 150 ms after going out', () => {
    const { book, p, q } = fixture();
    const shot = { spawnTimeMs: 50, shotSeq: 2, team: p.team };
    p.shotSeq = 2;
    p.alive = false;
    book.defeat(p, q, 100);
    book.tag(p, actor('b', 2), 110, 'automag', shot, 100);
    book.tag(p, q, 120, 'grenade', shot, 100);
    book.tag(p, q, 130, 'automag', { ...shot, shotSeq: 1 }, 100);
    book.tag(p, q, 140, 'automag', { ...shot, spawnTimeMs: 105 }, 100);
    book.tag(p, q, 150, 'automag', shot, 0);
    book.tag(p, q, 249, 'automag', shot, 100); // simultaneous trade
    expect(book.events(249)).toEqual([]);
    book.tag(p, q, 250, 'automag', shot, 100);
    book.tag(p, q, 250, 'automag', shot, 100);
    expect(book.events(900).map(e => e.awards)).toEqual([['reversal']]);
    p.alive = true;
    book.spawn(p, 1_000);
    book.tag(p, q, 1_801, 'automag', shot, 100);
    expect(book.events(1_801)).toHaveLength(1);
  });

  it('reserves the three streak awards for 8, 15 and 25 tags and Shutdown for a real spree', () => {
    const { book, p, q } = fixture();
    for (let i = 1; i <= 25; i++) book.tag(q, p, i, 'trracer');
    expect(book.events(26).map(e => leadMedal(e.awards))).toEqual(['spree', 'rampage', 'unstoppable']);
    book.defeat(q, p, 30);
    book.tag(p, q, 30, 'pgp');
    expect(book.events(30).at(-1)).toMatchObject({ awards: ['shutdown'], stopped: 25 });
    book.spawn(q, 50);
    for (let i = 1; i <= 7; i++) book.tag(q, p, 50 + i, 'trracer');
    book.tag(p, q, 70, 'pgp');
    expect(book.events(70)).toHaveLength(4);
  });

  it('requires the defender to recover the exact same drop, once, within two seconds', () => {
    const { book, p, q, r } = fixture();
    q.carryingFlagId = 'red';
    book.tag(p, q, 100, 'automag', undefined, 0, true);
    book.recover(r, 'red', 100, 101);
    book.recover(p, 'blue', 100, 103);
    book.recover(p, 'red', 102, 105);
    expect(book.events(105)).toHaveLength(0);
    book.recover(p, 'red', 100, 2_100);
    book.recover(p, 'red', 100, 2_100);
    expect(book.events(2_100).map(e => e.awards)).toEqual([['interception']]);
    book.tag(p, q, 6_000, 'automag', undefined, 0, true);
    book.recover(p, 'red', 6_000, 8_001);
    expect(book.events(8_001)).toHaveLength(0);
  });

  it('requires two different defenders on the same flag run', () => {
    const { book, p, q } = fixture();
    p.carryingFlagId = 'blue';
    book.grab(p);
    book.tag(p, q, 251, 'automag');
    book.grab(p); // a drop and re-grab must clear the old run
    book.tag(p, actor('z', 2), 260, 'automag');
    book.tag(p, actor('z', 2), 270, 'automag');
    book.capture(p, 300);
    expect(book.events(300)).toEqual([]);
    book.grab(p);
    book.tag(p, q, 310, 'automag');
    book.tag(p, actor('z', 2), 350, 'automag');
    book.capture(p, 400);
    book.capture(p, 450);
    expect(book.events(450).map(e => e.awards)).toEqual([['breakthrough']]);
  });

  it('resets the 1v2 when reinforcements arrive', () => {
    const { book, p, q, r } = fixture();
    book.tag(p, q, 100, 'carbine', undefined, 0, false, true);
    book.spawn(r, 110);
    book.tag(p, actor('b', 2), 120, 'carbine', undefined, 0, false, true);
    book.lastStand(p, 150);
    expect(book.events(150)).toEqual([]);
  });

  it('bounds a burst of events and never carries progress into a reused slot', () => {
    const { book, p, q } = fixture();
    for (let i = 0; i < 50; i++) book.tag(p, q, i, 'carbine', { spawnTimeMs: 0, team: p.team }, 1350);
    expect(book.events(50)).toHaveLength(16);
    book.tag(p, actor('b', 2), 51, 'carbine');
    book.leave(p);
    const replacement = actor(p.id, p.team);
    book.spawn(replacement, 52);
    book.tag(replacement, q, 60, 'carbine');
    expect(book.events(60, true).at(-1)?.timestampMs).toBe(49);
    book.resetMatch();
    expect(book.events(60)).toHaveLength(0);
  });
});

function game(mode: 'ctf' | 'elim' | 'duel' = 'ctf') {
  const world = new MatchWorld('demo', 'DP3', buildBuiltinSpeedballMap(), mode, { scoreLimit: 1, lagCompMode: 'off' });
  const p = world.addPlayer('p', 'Twin', false, 1);
  const q = world.addPlayer('q', 'Twin', false, 2);
  const hooks = world as unknown as {
    eliminatePlayer(victim: SimPlayer, killer: SimPlayer, marker: 'automag'): void;
    updateFlags(): void;
    checkEliminationRound(): void;
  };
  return { world, p, q, hooks };
}

describe('MatchWorld awards on the authoritative play', () => {
  it('does not reward a real, close first-ball hit, in JSON or binary metadata', () => {
    const { world, p, q } = game();
    world.switchMarker(p, 'carbine');
    p.pmove.origin = [-240, 260, 24.05];
    q.pmove.origin = [-120, 260, 24.05];
    world.applyHumanInput(p.id, { seq: 1, dtMs: 16, forward: 0, right: 0, yaw: 0, pitch: 0,
      jump: false, crouch: false, fire: true });
    for (let t = 0; t < 20 && q.alive; t++) world.step();
    const snap = world.buildSnapshot([], []);
    expect(q.alive).toBe(false);
    expect(snap.medals).toEqual([]);
    expect(world.buildMetaMessage([]).medals).toEqual(snap.medals);
  });

  it('awards the actual return but no free medal for a winning cap', () => {
    const { world, p, q, hooks } = game();
    const red = world.flags.find(f => f.team === 1)!;
    const blue = world.flags.find(f => f.team === 2)!;
    const home = [...red.origin] as Vec3;
    p.pmove.origin = [0, 260, 24];
    q.pmove.origin = home;
    hooks.updateFlags();
    expect(q.carryingFlagId).toBe(red.id);
    q.pmove.origin = [0, 260, 24];
    hooks.eliminatePlayer(q, p, 'automag');
    p.pmove.origin = [...red.origin];
    hooks.updateFlags();
    expect(p.returns).toBe(1);
    expect(world.buildMetaMessage([]).medals.map(m => m.awards)).toEqual([['interception']]);
    p.pmove.origin = [...blue.origin];
    hooks.updateFlags();
    p.pmove.origin = home;
    hooks.updateFlags();
    expect(p.captures).toBe(1);
    expect(world.matchOver).toBe(true);
    expect(world.buildSnapshot([], []).medals?.map(m => m.awards)).toEqual([['interception']]);
  });

  it('turns a neutral-flag stop on Blitz into a recovery without awarding a team return or capture', () => {
    const { world, p, q, hooks } = game();
    const flag = world.flags[0];
    world.flags.length = 1;
    flag.team = 0;
    flag.origin = [0, 260, 24];
    p.pmove.origin = [-240, 260, 24];
    q.pmove.origin = [...flag.origin];
    hooks.updateFlags();
    expect(flag.carrierId).toBe(q.id);
    hooks.eliminatePlayer(q, p, 'automag');
    expect(flag.state).toBe('dropped');
    p.pmove.origin = [...flag.origin];
    hooks.updateFlags();
    expect(flag.carrierId).toBe(p.id);
    expect(p.returns + p.captures).toBe(0);
    expect(world.buildMetaMessage([]).medals.map(m => m.awards)).toEqual([['interception']]);
  });

  it('keeps warmup, duels and 1v1 wins out of Last Stand', () => {
    const warm = game();
    warm.world.enableScrim('practice');
    for (let i = 0; i < 5; i++) {
      warm.world.spawnPlayer(warm.q);
      warm.hooks.eliminatePlayer(warm.q, warm.p, 'automag');
    }
    expect(warm.world.buildMetaMessage([]).medals).toHaveLength(0);
    for (const mode of ['duel', 'elim'] as const) {
      const { world, p, q, hooks } = game(mode);
      if (mode === 'elim') {
        const ally = world.addPlayer('ally', 'Ally', false, 1);
        world.spawnPlayer(ally);
        hooks.eliminatePlayer(ally, q, 'automag');
      }
      hooks.eliminatePlayer(q, p, 'automag');
      hooks.checkEliminationRound();
      expect(world.buildMetaMessage([]).medals.map(m => m.awards)).toEqual([]);
    }
  });

  it('settles the last chain and clutch on the actual match-winning wipe', () => {
    const { world, p, q, hooks } = game('elim');
    const ally = world.addPlayer('ally', 'Ally', false, 1);
    const second = world.addPlayer('second', 'Second', false, 2);
    world.spawnPlayer(ally);
    world.spawnPlayer(second);
    hooks.eliminatePlayer(ally, q, 'automag');
    hooks.eliminatePlayer(q, p, 'automag');
    hooks.eliminatePlayer(second, p, 'automag');
    hooks.checkEliminationRound();
    expect(world.matchOver).toBe(true);
    const meta = world.buildMetaMessage([]);
    expect(meta.medals.flatMap(e => e.awards)).toEqual(['last_stand', 'double']);
    expect(meta.medals).toEqual(world.buildSnapshot([], []).medals);
    expect(p.kills).toBe(2);
  });
});
