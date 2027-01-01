import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CareerStore } from '../apps/server/src/careerStore.js';
import { MatchAnalyticsCollector } from '../apps/server/src/matchAnalytics.js';
import { MatchHistoryStore } from '../apps/server/src/matchStore.js';
import { MatchRejoins } from '../apps/server/src/matchRejoins.js';
import { PlayerIdentity, readSession } from '../apps/server/src/playerIdentity.js';

const guildId = '111111111111111111';
const ownerId = '222222222222222222';
const otherId = '333333333333333333';
const origin = 'https://play.example.test';
const dirs: string[] = [];
const stores: CareerStore[] = [];

function open(identity: PlayerIdentity) {
  const db = new CareerStore(identity);
  stores.push(db);
  return db;
}

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dp3-career-'));
  dirs.push(dir);
  const ids = new PlayerIdentity({ guildId, ownerId, origin, dir });
  const login = (id: string, name: string) => readSession(ids.redeem(ids.issue(guildId, id), name, 'test'))!;
  const session = login(ownerId, 'Blitz');
  const owner = ids.account(session)!;
  const other = ids.account(login(otherId, '|Sc0ut!'))!;
  const history = new MatchHistoryStore({ maxEntries: 1, enablePersistence: false });
  return { ids, session, owner, other, history, store: open(ids) };
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function match(index: number) {
  const collector = new MatchAnalyticsCollector({
    matchId: 'match-' + index, roomId: 'room-1', mapName: 'blitz', mapTitle: 'Blitz',
    startedAtMs: index * 1_000_000, mode: 'ctf',
  });
  collector.registerPlayer({ id: 'old', name: '[eR33t]Blitz', team: 1 });
  collector.registerPlayer({ id: 'new', name: 'Blitz', team: 1 });
  collector.registerPlayer({ id: 'away', name: '|Sc0ut!', team: 2 });
  collector.registerPlayer({ id: 'bot', name: 'Rookie', team: 1, isBot: true });
  const summary = collector.finalize({ endedAtMs: index * 1_000_000 + 35_000, winningTeam: 1 });
  Object.assign(summary.players.find(p => p.id === 'old')!, {
    kills: 1, deaths: 0, bestStreak: 1, shotsFired: 21, directHits: 1,
  });
  Object.assign(summary.players.find(p => p.id === 'new')!, {
    kills: 13, deaths: 10, captures: 3, bestStreak: 5, shotsFired: 77, directHits: 13,
  });
  return summary;
}

describe('Discord careers', () => {
  it('adds each approved historical seat only once, outlives recaps, and survives logout and restart', () => {
    const { ids, owner, other, session, history, store } = fixture();
    const game = match(1);
    const seats = new Map([['old', owner], ['new', owner], ['away', other], ['bot', owner]]);
    history.push(game);
    expect(store.record(game, seats)).toBe(3);
    expect(store.record(game, seats)).toBe(0);
    expect(store.record(game, new Map([['new', other]]))).toBe(0);
    const short = store.profile('blitz', history)!;
    expect(short).toEqual(store.profile('er33tblitz', history));
    expect(short.stats).toEqual({
      matches: 1, wins: 1, kills: 14, deaths: 10, captures: 3, bestStreak: 5, bestKills: 14,
      shotsFired: 98, directHits: 14,
    });
    expect(short.recent).toMatchObject([{ matchId: 'match-1', result: 1, hasRecap: true, kills: 14 }]);
    expect(store.profile('sc0ut', history)).toMatchObject({ name: '|Sc0ut!', stats: { wins: 0, matches: 1, kills: 0 } });
    const next = { ...match(2), winningTeam: null };
    history.push(next);
    expect(store.record(next, new Map([['new', owner]]))).toBe(1);
    expect(store.forRankings([next])[0].players.find(p => p.id === 'new')!.name).toBe('[eR33t]Blitz');
    expect(next.players.find(p => p.id === 'new')!.name).toBe('Blitz');
    const unverified = match(0);
    const rankings = store.forRankings([next, unverified]);
    expect(rankings[1].players.find(p => p.id === 'old')!.name).toBe('[eR33t]Blitz (guest)');
    expect(unverified.players.find(p => p.id === 'old')!.name).toBe('[eR33t]Blitz');
    ids.logout(session);
    store.close();
    const reboot = new PlayerIdentity(ids.options);
    expect(reboot.account(session)).toBeUndefined();
    const db = open(reboot);
    expect(db.profile('Blitz', history)).toMatchObject({
      stats: { matches: 2, wins: 1, kills: 27, deaths: 20, captures: 6, bestStreak: 5, bestKills: 14 },
      recent: [{ matchId: 'match-2', result: 0, hasRecap: true }, { matchId: 'match-1', hasRecap: false }],
    });
    for (let i = 3; i <= 102; i++) db.record(match(i), new Map([['old', owner]]));
    expect(db.profile('Blitz', history)?.stats).toMatchObject({ matches: 102, kills: 127 });
    expect(db.profile('Blitz', history)?.recent.map(m => m.matchId)).toEqual([102, 101, 100, 99, 98].map(i => 'match-' + i));
  });

  it('never credits by name and keeps a private-only career visible only to its owner', () => {
    const { owner, other, history, store } = fixture();
    const game = match(1);
    const seats = new Map([['new', owner]]);
    expect(store.record(game, new Map())).toBe(0);
    expect(store.record(game, new Map([['new', 'unregistered'], ['bot', owner]]))).toBe(0);
    expect(store.record({ ...game, finalized: false }, seats)).toBe(0);
    expect(store.record({ ...game, scrimSlug: 'hidden' }, seats)).toBe(0);
    expect(store.record({ ...game, roomId: 'scrim-abc' }, seats)).toBe(0);
    expect(store.profile('blitz', history)).toBeUndefined();
    expect(store.profile('blitz', history, other)).toBeUndefined();
    expect(store.profile('blitz', history, owner)).toMatchObject({ stats: { matches: 0 }, recent: [] });
    expect(store.record(game, new Map([['new', other]]))).toBe(1);
    expect(store.profile('blitz', history)).toBeUndefined();
    expect(store.profile('sc0ut', history)?.stats.kills).toBe(13);
  });

  it('keeps departed scores until the end and carries only connected identities to a new match', () => {
    const seats = new MatchRejoins();
    seats.join('A', 'p1', 'first');
    seats.join('B', 'p2', 'second');
    seats.join('A', 'p3');
    seats.leave('p1', undefined, Date.now());
    expect([...seats.matchOwners]).toEqual([['p1', 'first'], ['p2', 'second']]);
    seats.newMatch();
    expect([...seats.matchOwners]).toEqual([['p2', 'second']]);
  });
});
