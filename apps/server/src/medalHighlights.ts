import { MARKER_PROFILES, MEDALS, type MedalEvent, type MedalId } from '@dp3/sim';
import type { MatchHighlight, MatchSummaryRecord } from './matchAnalytics.js';

export function describeMedal(id: MedalId, name: string, play: MedalEvent, round: number): string {
  const tool = play.weapon === 'grenade' ? 'Paint Grenade' : play.weapon && MARKER_PROFILES[play.weapon]?.name;
  const withTool = tool ? ` · ${tool}` : '';
  switch (id) {
    case 'double': case 'triple': case 'overkill': case 'mega':
      return `${name} chained ${play.chain} tags${withTool}`;
    case 'spree': case 'rampage': case 'unstoppable':
      return `${name} landed ${MEDALS[id].detail}`;
    case 'perfect': return `${name} went three for three off spawn${withTool}`;
    case 'marksman': return `${name} landed a long-range mask hit${withTool}`;
    case 'reversal': return `${name} caught their attacker in the mask with their last ball${withTool}`;
    case 'shutdown': return `${name} ended a ${play.stopped}-tag streak`;
    case 'interception': return `${name} stopped the carrier and recovered the flag within 2s`;
    case 'breakthrough': return `${name} tagged two defenders on a scoring run`;
    case 'last_stand': return `${name} won round ${round} alone against at least two opponents`;
  }
}

export function cardHighlightsFor(summary: MatchSummaryRecord): MatchHighlight[] {
  const featured = summary.highlights.filter(h => h?.spotlight).sort((a, b) => a.spotlight! - b.spotlight!);
  return featured.length ? featured : summary.highlights.filter(h => h && !h.medal);
}

// Pickup 2.0 reads only the first two descriptions. Project that client's
// public recap at the HTTP boundary. Never reorder the saved replay timeline.
export function pickupRecapV2<T extends MatchSummaryRecord>(match: T): T {
  if (!Array.isArray(match.highlights) || !match.highlights.some(h => h?.medal)) return match;
  const highlights = cardHighlightsFor(match).slice(0, 2).map(h => {
    if (!h.medal) return h;
    const { medal, spotlight, ...legacy } = h;
    return { ...legacy, description: `${h.label} · ${h.description}` };
  });
  return { ...match, highlights };
}

// Keep the timeline chronological for replay consumers. Mark two distinct
// stories for the match card and AlexAI, without duplicating their payload.
export function markSpotlights(summary: MatchSummaryRecord): void {
  const humans = new Set(summary.players.filter(p => !p.isBot).map(p => p.id));
  const ranked = summary.highlights.filter(h => h.medal && h.medal !== 'double' && humans.has(h.playerId!));
  const priority = (h: MatchHighlight) => MEDALS[h.medal!].priority;
  ranked.sort((a, b) => priority(b) - priority(a) || (b.count ?? 0) - (a.count ?? 0) || a.id - b.id);
  const best = ranked[0];
  if (!best) return;
  best.spotlight = 1;
  // Favor a second player when the two plays are close in rank.
  const other = ranked.find(h => h.playerId !== best.playerId);
  const followUp = ranked.find(h => h.playerId === best.playerId && h.timestampMs !== best.timestampMs &&
    MEDALS[h.medal!].group !== MEDALS[best.medal!].group);
  const second = other && (!followUp || priority(other) + 10 >= priority(followUp)) ? other : followUp;
  if (second) second.spotlight = 2;
}
