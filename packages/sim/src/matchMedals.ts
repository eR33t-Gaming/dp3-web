import type { TeamId } from '@dp3/bsp';
import type { MarkerId } from './markers.js';
import {
  CHAIN_GAP_MS, MARKSMAN_RANGE, RETURN_GAP_MS, REVERSAL_MIN_MS, SPREE_TAGS,
  chainMedal, type MedalEvent, type MedalId,
} from './medals.js';

interface Actor {
  id: string;
  team: TeamId;
  alive: boolean;
  isSpectator: boolean;
  manualSpectate: boolean;
  carryingFlagId: string | null;
  shotSeq: number;
}

type Weapon = MarkerId | 'grenade';

interface Life {
  born: number;
  firstShot: number;
  tags: number;
  openingHits?: Set<string>;
  victims?: Set<string>;
  lastTag: number;
  weapon?: Weapon;
  killedBy?: Actor;
  diedAt?: number;
  stoppedFlag?: string;
  stoppedAt?: number;
  defenders?: Set<string>;
  soloTags?: Set<string>;
  soloRevision?: number;
}

/**
 * Observe completed plays. No writes to actors, scoring, spawns, physics or the
 * game event counter. Actor object identity also isolates re-used bot slots.
 */
export class MatchMedals {
  private lives = new WeakMap<Actor, Life>();
  private readonly pending = new Map<Actor, Life>();
  private readonly teamRevision = [0, 0, 0, 0, 0];
  private sequence = 0;
  private recent: MedalEvent[] = [];

  constructor(private readonly onEventsChanged?: () => void) {}

  private publish(events: MedalEvent[]): void {
    this.recent = events;
    this.onEventsChanged?.();
  }

  // No per-frame allocations when idle. A medal is retained for two seconds
  // from when it was announced, independent of when the last ball landed.
  events(now: number, interrupted = false): MedalEvent[] {
    if (this.pending.size) {
      for (const [p, life] of this.pending) {
        if (interrupted || now - life.lastTag > CHAIN_GAP_MS) this.finishChain(p, life, now);
      }
    }
    if (this.recent.length && now - this.recent[0].timestampMs > 2_000) {
      this.publish(this.recent.filter(e => now - e.timestampMs <= 2_000));
    }
    return this.recent;
  }

  resetMatch(): void {
    if (this.recent.length) this.publish([]);
    this.lives = new WeakMap();
    this.pending.clear();
  }

  spawn(p: Actor, now: number): void {
    this.pending.delete(p);
    this.teamRevision[p.team]++;
    this.lives.set(p, { born: now, firstShot: p.shotSeq + 1, tags: 0, lastTag: -Infinity });
  }

  leave(p: Actor): void {
    this.pending.delete(p);
    this.lives.delete(p);
  }

  private award(p: Actor, now: number, awards: MedalId[],
    extra?: Pick<MedalEvent, 'chain' | 'weapon' | 'stopped' | 'earnedAtMs'>): void {
    if (!awards.length || p.isSpectator || p.manualSpectate) return;
    const play = { id: ++this.sequence, playerId: p.id, team: p.team, timestampMs: now, awards, ...extra };
    this.publish([...this.recent.slice(-15), play]);
  }

  // Only the highest tier enters the case. A repeated victim neither counts
  // nor extends the window, even on servers with very fast respawns.
  private finishChain(p: Actor, life: Life, now: number): void {
    this.pending.delete(p);
    const chain = life.victims?.size ?? 0;
    if (chain >= 2) {
      this.award(p, now, [chainMedal(chain)], { chain, weapon: life.weapon, earnedAtMs: life.lastTag });
    }
    life.victims?.clear();
  }

  private chain(p: Actor, life: Life, victim: string, now: number, weapon: Weapon): void {
    const victims = life.victims ??= new Set();
    if (victims.size && (now < life.lastTag || now - life.lastTag > CHAIN_GAP_MS)) {
      this.finishChain(p, life, now);
    }
    if (victims.has(victim)) return;
    victims.add(victim);
    life.lastTag = now;
    life.weapon = weapon;
    if (victims.size === 2) this.pending.set(p, life);
  }

  defeat(victim: Actor, killer: Actor | null, now: number): void {
    const life = this.lives.get(victim);
    if (!life) return;
    this.finishChain(victim, life, now);
    life.diedAt = now;
    life.killedBy = killer ?? undefined;
  }

  tag(
    p: Actor, victim: Actor, now: number, weapon: Weapon,
    shot?: { spawnTimeMs: number; launchTimeMs?: number; shotSeq?: number; team: TeamId },
    maskRange = 0, defendingOwnFlag = false, alone = false,
  ): void {
    const life = this.lives.get(p);
    if (!life || p.team === victim.team || p.id === victim.id || p.isSpectator || p.manualSpectate) return;
    const launchedAt = shot?.launchTimeMs ?? shot?.spawnTimeMs ?? now;
    if (shot && (shot.team !== p.team || launchedAt < life.born ||
        (shot.shotSeq !== undefined && shot.shotSeq < life.firstShot))) return;
    const stopped = this.lives.get(victim)?.tags ?? 0;
    const awards: MedalId[] = [];
    if (p.alive) {
      life.tags++;
      this.chain(p, life, victim.id, now, weapon);
      if (life.tags === SPREE_TAGS) awards.push('spree');
      if (life.tags === 15) awards.push('rampage');
      if (life.tags === 25) awards.push('unstoppable');
      if (weapon !== 'grenade' && shot) {
        if (maskRange >= MARKSMAN_RANGE) awards.push('marksman');
        // A marker ball can eliminate exactly one player. Hits may arrive
        // out of order, so check the three launch numbers, not hit order.
        if (shot.shotSeq !== undefined && shot.shotSeq - life.firstShot < 3) {
          const hits = life.openingHits ??= new Set();
          hits.add(victim.id);
          if (hits.size === 3) awards.push('perfect');
        }
      }
      if (life.defenders && p.carryingFlagId) life.defenders.add(victim.id);
      if (alone) {
        // A teammate respawning breaks a clutch, even if they go straight out.
        if (life.soloRevision !== this.teamRevision[p.team]) {
          life.soloRevision = this.teamRevision[p.team];
          life.soloTags = new Set();
        }
        life.soloTags?.add(victim.id);
      }
      if (defendingOwnFlag && victim.carryingFlagId) {
        life.stoppedFlag = victim.carryingFlagId;
        life.stoppedAt = now;
      }
    } else if (weapon !== 'grenade' && shot && shot.shotSeq === p.shotSeq && maskRange > 0 &&
        life.killedBy === victim && life.diedAt !== undefined &&
        launchedAt <= life.diedAt && now - life.diedAt >= REVERSAL_MIN_MS) {
      // A trade never starts a new streak or carries one across a respawn.
      life.killedBy = undefined;
      awards.push('reversal');
    }
    if (stopped >= SPREE_TAGS) awards.push('shutdown');
    this.award(p, now, awards, { weapon, stopped: stopped >= SPREE_TAGS ? stopped : undefined });
  }

  recover(p: Actor, flag: string, droppedAt: number, now: number): void {
    const life = this.lives.get(p);
    if (p.alive && life?.stoppedFlag === flag && life.stoppedAt === droppedAt &&
        now >= droppedAt && now - droppedAt <= RETURN_GAP_MS) {
      life.stoppedFlag = undefined;
      this.award(p, now, ['interception']);
    }
  }

  grab(p: Actor): void {
    const life = this.lives.get(p);
    if (life) life.defenders = new Set();
  }

  capture(p: Actor, now: number): void {
    const life = this.lives.get(p);
    if (!life?.defenders) return;
    if (p.alive && life.defenders.size >= 2) this.award(p, now, ['breakthrough']);
    life.defenders = undefined;
  }

  lastStand(p: Actor, now: number): void {
    const life = this.lives.get(p);
    if (p.alive && life?.soloRevision === this.teamRevision[p.team] && (life?.soloTags?.size ?? 0) >= 2) {
      this.award(p, now, ['last_stand']);
    }
  }
}
