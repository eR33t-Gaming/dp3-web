import { createHash, randomBytes } from 'node:crypto';
import type { SimPlayer } from '@dp3/sim';

// A seat belongs to one running match. Neither a public player ID nor a name is proof.
type Totals = Pick<SimPlayer, 'kills' | 'deaths' | 'captures' | 'returns' | 'assists' | 'bestStreak'>;
interface Seat {
  id: string;
  name: string;
  key: string;
}
interface SavedSeat extends Seat {
  team: SimPlayer['team'];
  totals: Totals;
  until: number;
}

export const GUEST_REJOIN_MS = 180_000;
const MAX_RETIRED = 128;
const guestKey = (ticket: string) => 'tab:' + createHash('sha256').update(ticket).digest('hex');

export class MatchRejoins {
  private readonly connected = new Map<string, Seat>();
  private readonly retired = new Map<string, SavedSeat>();
  // Kept separate from snapshots, public recaps and tab tickets. A disconnected
  // player still earns their score even if they leave before the final whistle.
  private readonly owners = new Map<string, string>();

  get matchOwners(): ReadonlyMap<string, string> { return this.owners; }

  newMatch(): void {
    // Players still connected keep their current credentials. No saved score crosses a map/reset.
    this.retired.clear();
    for (const id of this.owners.keys()) if (!this.connected.has(id)) this.owners.delete(id);
  }

  join(name: string, freshId: string, account?: string, ticket?: string, now = Date.now()) {
    const key = account ? 'account:' + account
      : typeof ticket === 'string' && /^[\w-]{43}$/.test(ticket) ? guestKey(ticket) : '';
    if (account) {
      for (const seat of this.connected.values()) {
        if (seat.key === key) return null;
      }
    }
    const old = this.retired.get(key);
    const saved = old && old.until > now && (account || old.name === name) ? old : undefined;
    if (saved) this.retired.delete(key);

    // A cloned tab or a replayed ticket never takes over a live player. Rotate on each join.
    const next = account ? undefined : randomBytes(32).toString('base64url');
    const id = saved?.id ?? freshId;
    if (account) this.owners.set(id, account);
    this.connected.set(id, { id, name, key: next ? guestKey(next) : key });
    return { id, saved, next };
  }

  leave(id: string, player: SimPlayer | undefined, now: number): void {
    const seat = this.connected.get(id);
    this.connected.delete(id);
    if (!seat || !player || player.isBot) return;
    for (const [k, retired] of this.retired) {
      if (retired.until <= now) this.retired.delete(k);
    }
    if (this.retired.size >= MAX_RETIRED) {
      const oldest = this.retired.keys().next().value;
      if (oldest) this.retired.delete(oldest);
    }
    const { kills, deaths, captures, returns, assists, bestStreak, team } = player;
    this.retired.set(seat.key, {
      ...seat, team, totals: { kills, deaths, captures, returns, assists, bestStreak },
      until: seat.key.startsWith('account:') ? Infinity : now + GUEST_REJOIN_MS,
    });
  }
}
