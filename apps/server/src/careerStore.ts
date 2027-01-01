import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { PlayerCareer } from '@dp3/sim';
import type { MatchSummaryRecord } from './matchAnalytics.js';
import { isPublicMatch, type MatchHistoryStore } from './matchStore.js';
import type { PlayerIdentity } from './playerIdentity.js';

// One immutable row per verified score line. Several seats in a historical game
// count as one match, with summed counters and the best actual streak.
const games = `
  WITH games AS (
    SELECT matchId, mapName, mapTitle, mode, endedAtMs, MAX(result) AS result,
      SUM(kills) AS kills, SUM(deaths) AS deaths, SUM(captures) AS captures,
      SUM(shotsFired) AS shotsFired, SUM(directHits) AS directHits, MAX(bestStreak) AS bestStreak
    FROM scores WHERE account = ? GROUP BY matchId
  )`;

/** Private, outside the 100-report FIFO. Never serialize an identity or a raw SQL row. */
export class CareerStore {
  private readonly db: DatabaseSync;

  constructor(private readonly identity: PlayerIdentity) {
    // Standalone deployments without Discord need neither a database nor node:sqlite.
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const file = path.join(identity.options.dir, 'careers.sqlite');
    if (!fs.existsSync(file)) fs.closeSync(fs.openSync(file, 'wx', 0o600));
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || (process.platform !== 'win32' && ((stat.mode & 0o077) || stat.uid !== process.getuid?.()))) {
      throw new Error('Unsafe career database');
    }
    this.db = new DatabaseSync(file);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS scores (
        account TEXT NOT NULL, matchId TEXT NOT NULL, seat TEXT NOT NULL,
        mapName TEXT NOT NULL, mapTitle TEXT NOT NULL, mode TEXT NOT NULL, endedAtMs INTEGER NOT NULL,
        result INTEGER NOT NULL, kills INTEGER NOT NULL, deaths INTEGER NOT NULL, captures INTEGER NOT NULL,
        shotsFired INTEGER NOT NULL, directHits INTEGER NOT NULL, bestStreak INTEGER NOT NULL,
        PRIMARY KEY (matchId, seat)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS career_account ON scores(account, matchId);
    `);
  }

  close(): void { if (this.db.isOpen) this.db.close(); }

  record(match: MatchSummaryRecord, owners: ReadonlyMap<string, string>): number {
    if (!match.finalized || !isPublicMatch(match) || !owners.size) return 0;
    const insert = this.db.prepare(`INSERT INTO scores
      (account,matchId,seat,mapName,mapTitle,mode,endedAtMs,result,kills,deaths,captures,shotsFired,directHits,bestStreak)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(matchId,seat) DO NOTHING`);
    let added = 0;
    this.db.exec('BEGIN');
    try {
      for (const p of match.players) {
        const account = owners.get(p.id);
        if (p.isBot || !account || !this.identity.careerName(account)) continue;
        const result = match.winningTeam == null ? 0 : match.winningTeam === p.team ? 1 : -1;
        added += Number(insert.run(account, match.matchId, p.id, match.mapName, match.mapTitle, match.mode,
          Math.round(match.endedAtMs), result, p.kills, p.deaths, p.captures, p.shotsFired, p.directHits, p.bestStreak).changes);
      }
      this.db.exec('COMMIT');
      return added;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  profile(input: string, history: MatchHistoryStore, viewer?: string): PlayerCareer | undefined {
    const user = this.identity.careerByName(input);
    if (!user) return;
    const { account, name, aliases, slug } = user;
    const stats = this.db.prepare(games + `
      SELECT COUNT(*) AS matches, COUNT(*) FILTER (WHERE result=1) AS wins,
        COALESCE(SUM(kills),0) AS kills, COALESCE(SUM(deaths),0) AS deaths,
        COALESCE(SUM(captures),0) AS captures, COALESCE(SUM(shotsFired),0) AS shotsFired,
        COALESCE(SUM(directHits),0) AS directHits, COALESCE(MAX(bestStreak),0) AS bestStreak,
        COALESCE(MAX(kills),0) AS bestKills FROM games`).get(account) as PlayerCareer['stats'];
    // Do not reveal people who only registered or have only played in private.
    if (!stats.matches && account !== viewer) return;
    const rows = this.db.prepare(games + `
      SELECT matchId, mapName, mapTitle, mode, endedAtMs, result, kills, deaths, captures
      FROM games ORDER BY endedAtMs DESC, matchId DESC LIMIT 5`).all(account) as Omit<PlayerCareer['recent'][number], 'hasRecap'>[];
    const recent = rows.map(row => ({ ...row, hasRecap: history.has(row.matchId) }));
    return { name, aliases, slug, stats: { ...stats }, recent };
  }

  // Public leaderboards retain their original rolling window. Project the verified
  // name on copies only, so old boxscores still show the alias actually worn.
  forRankings(matches: MatchSummaryRecord[]): MatchSummaryRecord[] {
    if (!matches.length) return matches;
    const names = new Map<string, Map<string, string>>();
    const verifiedNames = new Set<string>();
    for (const row of this.db.prepare(`SELECT matchId, seat, account FROM scores
      WHERE matchId IN (SELECT value FROM json_each(?))`).all(JSON.stringify(matches.map(m => m.matchId)))) {
      const name = this.identity.careerName(String(row.account));
      if (!name) continue;
      verifiedNames.add(name.toLowerCase());
      const id = String(row.matchId);
      if (!names.has(id)) names.set(id, new Map());
      names.get(id)!.set(String(row.seat), name);
    }
    if (!names.size) return matches;
    return matches.map(match => {
      const bySeat = names.get(match.matchId);
      return { ...match, players: match.players.map(p => {
        if (p.isBot) return p;
        const name = bySeat?.get(p.id);
        if (name) return name === p.name ? p : { ...p, name };
        // Rankings aggregate by display name. An earlier guest can share the
        // spelling of a later verified player, without owning their record.
        return verifiedNames.has(p.name.trim().toLowerCase()) ? { ...p, name: p.name + ' (guest)' } : p;
      }) };
    });
  }
}
