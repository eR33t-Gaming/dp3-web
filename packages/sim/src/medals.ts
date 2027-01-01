import type { TeamId } from '@dp3/bsp';
import type { MarkerId } from './markers.js';

/** Consecutive gap, inclusive. All times come from the simulation clock. */
export const CHAIN_GAP_MS = 2_000;
export const RETURN_GAP_MS = 2_000;
export const REVERSAL_MIN_MS = 150;
export const MARKSMAN_RANGE = 1_280;
export const SPREE_TAGS = 8;

export type MedalGroup = 'chain' | 'streak' | 'skill' | 'team';

function medal(group: MedalGroup, name: string, detail: string, rule: string, priority: number) {
  return { group, name, detail, rule, priority } as const;
}

// One vocabulary for the simulation, HUD, collection and match reports.
// Priority chooses the lead callout when several medals land together.
export const MEDALS = {
  double:   medal('chain', 'Double Kill', '2 rapid tags', 'Tag 2 different opponents within 2 seconds in one life.', 24),
  triple:   medal('chain', 'Triple Kill', '3 rapid tags', 'Tag 3 different opponents in one life, up to 2 seconds apart.', 60),
  overkill: medal('chain', 'Overkill', '4 rapid tags', 'Tag 4 different opponents in one life, up to 2 seconds apart.', 85),
  mega:     medal('chain', 'Mega Kill', '5+ rapid tags', 'Tag 5 different opponents in one life, up to 2 seconds apart.', 98),

  spree:       medal('streak', 'Killing Spree', '8 tags in one life', 'Tag 8 opponents without getting hit.', 63),
  rampage:     medal('streak', 'Rampage', '15 tags in one life', 'Tag 15 opponents in a single life.', 84),
  unstoppable: medal('streak', 'Unstoppable', '25 tags in one life', 'Tag 25 opponents without going out.', 100),

  perfect:  medal('skill', 'Perfect', '3 shots · 3 tags', 'Tag 3 different opponents with the first 3 balls you fire in one life.', 95),
  marksman: medal('skill', 'Marksman', 'Long-range mask hit', 'Hit an opponent’s mask from at least 1,280 map units away.', 65),
  reversal: medal('skill', 'Reversal', 'Last-ball mask hit', 'Your final ball must hit your attacker’s mask at least 0.15 seconds after you’re out.', 67),
  shutdown: medal('skill', 'Shutdown', 'Spree ended', 'Stop an opponent with at least 8 tags in their current life.', 71),

  interception: medal('team', 'Interception', 'Stop and recovery', 'Stop the carrier of your flag or the neutral flag. Recover it yourself within 2 seconds.', 74),
  breakthrough: medal('team', 'Breakthrough', '2 defenders · 1 capture', 'Tag 2 different defenders while carrying the flag, then capture it on the same run.', 89),
  last_stand:   medal('team', 'Last Stand', 'Outnumbered · Round won', 'As the last teammate alive, eliminate at least 2 different opponents and win the round by a wipe.', 96),
} as const;

export type MedalId = keyof typeof MEDALS;
export const MEDAL_IDS = Object.keys(MEDALS) as MedalId[];
export const CHAIN_MEDALS: readonly MedalId[] = ['double', 'triple', 'overkill', 'mega'];

export function isMedalId(id: unknown): id is MedalId {
  return typeof id === 'string' && Object.hasOwn(MEDALS, id);
}

export function chainMedal(count: number): MedalId {
  return CHAIN_MEDALS[Math.max(0, Math.min(count - 2, CHAIN_MEDALS.length - 1))];
}

/** A single play can unlock several medals but has one headline and one voice. */
export interface MedalEvent {
  id: number;
  playerId: string;
  team: TeamId;
  timestampMs: number;
  awards: MedalId[];
  /** Time of the tag, before waiting for a rapid sequence to close. */
  earnedAtMs?: number;
  chain?: number;
  weapon?: MarkerId | 'grenade';
  stopped?: number;
}

export function leadMedal(awards: readonly MedalId[]): MedalId | undefined {
  let best: MedalId | undefined;
  for (const id of awards) {
    if (isMedalId(id) && (!best || MEDALS[id].priority > MEDALS[best].priority)) best = id;
  }
  return best;
}
