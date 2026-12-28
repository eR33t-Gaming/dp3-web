import { TeamColor, TeamColorsMap, TeamId, getTeamColor } from '@dp3/bsp';

export type MapVaultTag =
  | 'speedball'
  | 'castle'
  | 'woods'
  | '4-team'
  | 'night'
  | 'indoor'
  | 'classic';

export type MapBrowserTag = 'all' | MapVaultTag;
export type MapCategoryTag = MapVaultTag;

export interface MapBrowserTagDef {
  readonly id: MapBrowserTag;
  readonly label: string;
}

export const MAP_BROWSER_TAGS: readonly MapBrowserTagDef[] = Object.freeze([
  Object.freeze({ id: 'all', label: 'All' }),
  Object.freeze({ id: 'speedball', label: 'Speedball' }),
  Object.freeze({ id: '4-team', label: '4-Team' }),
  Object.freeze({ id: 'castle', label: 'Castle' }),
  Object.freeze({ id: 'woods', label: 'Woods' }),
  Object.freeze({ id: 'night', label: 'Night' }),
  Object.freeze({ id: 'indoor', label: 'Indoor' }),
  Object.freeze({ id: 'classic', label: 'Classic' }),
]);

const ORDERED_CATEGORY_TAGS: readonly MapVaultTag[] = Object.freeze([
  'speedball',
  '4-team',
  'castle',
  'woods',
  'night',
  'indoor',
  'classic',
]);

const TAG_LABEL_MAP: Readonly<Record<MapBrowserTag, string>> = Object.freeze({
  all: 'All',
  speedball: 'Speedball',
  '4-team': '4-Team',
  castle: 'Castle',
  woods: 'Woods',
  night: 'Night',
  indoor: 'Indoor',
  classic: 'Classic',
});

const TEAM_SWATCH_CSS: Readonly<Record<TeamColor, string>> = Object.freeze({
  red: '#ff4f5e',
  blue: '#3ea6ff',
  purple: '#b86bff',
  yellow: '#ffd24c',
});

/**
 * Compatible superset of `@dp3/sim` `MapCatalogEntry`, supporting rich Wave 4 Map Vault metadata.
 */
export interface MapBrowserEntry {
  name: string;
  title: string;
  source: 'bsp' | 'builtin';
  gamemodeHint: 'ctf' | 'center_ctf' | 'elim';
  activeTeamCount?: 2 | 4;
  teamColors: TeamColorsMap;
  hasRemasteredMat: boolean;
  recommendedSky?: string;
  tags?: readonly string[];
  author?: string;
  description?: string;
}

export interface MapBrowserFilter {
  query?: string;
  tag?: MapBrowserTag;
  teamCount?: 0 | 2 | 4;
}

export interface MapBrowserCallbacks {
  onSelectMap?: (entry: MapBrowserEntry) => void;
  onLoadMap?: (entry: MapBrowserEntry) => void;
  onFilterChange?: (
    filter: Required<MapBrowserFilter>,
    visibleCount: number,
    totalCount: number,
  ) => void;
}

export interface MapBrowserOptions extends MapBrowserCallbacks {
  initialSelectedMap?: string | null;
  initialActiveMap?: string | null;
}

const MAP_BROWSER_STYLE_ID = 'dp3-map-browser-styles';

const MAP_BROWSER_FALLBACK_CSS = `
.dp3-map-browser {
  display: flex;
  flex-direction: column;
  gap: 10px;
  width: 100%;
  min-width: 0;
}
.dp3-map-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.dp3-map-search-wrap {
  position: relative;
  flex: 1 1 210px;
  min-width: 160px;
  display: flex;
  align-items: center;
}
.dp3-map-search {
  width: 100%;
  padding: 7px 30px 7px 11px;
  border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, 0.16);
  background: rgba(12, 18, 27, 0.88);
  color: var(--text, #eef3f8);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 11.5px;
  outline: none;
  transition: border-color 0.14s ease, box-shadow 0.14s ease;
}
.dp3-map-search:focus {
  border-color: var(--signal, #39d353);
  box-shadow: 0 0 0 2px rgba(57, 211, 83, 0.18);
}
.dp3-map-search::placeholder {
  color: rgba(148, 163, 184, 0.72);
}
.dp3-map-search-clear {
  position: absolute;
  right: 6px;
  width: 20px;
  height: 20px;
  border-radius: 999px;
  border: none;
  background: rgba(255, 255, 255, 0.1);
  color: #cbd5e1;
  font-size: 13px;
  line-height: 1;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.dp3-map-search-clear:hover {
  background: rgba(255, 255, 255, 0.2);
  color: #ffffff;
}
.dp3-map-search-clear.hidden {
  display: none;
}
.dp3-map-count {
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 10.5px;
  font-weight: 700;
  color: var(--muted, #94a3b8);
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.dp3-map-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.dp3-map-tag-btn {
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 9px;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: rgba(255, 255, 255, 0.045);
  color: #cbd5e1;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.03em;
  transition: border-color 0.12s ease, background 0.12s ease, color 0.12s ease;
}
.dp3-map-tag-btn:hover {
  border-color: rgba(255, 255, 255, 0.34);
  color: #ffffff;
}
.dp3-map-tag-btn.active {
  border-color: var(--signal, #39d353);
  background: rgba(57, 211, 83, 0.16);
  color: #d6ffe0;
}
.dp3-map-tag-btn[data-map-tag='4-team'].active {
  border-color: var(--amber, #fbbf24);
  background: rgba(251, 191, 36, 0.16);
  color: #fef3c7;
}
.dp3-map-tag-count {
  font-size: 9.5px;
  opacity: 0.74;
  font-variant-numeric: tabular-nums;
}
.dp3-map-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(210px, 1fr));
  gap: 8px;
  max-height: 296px;
  overflow-y: auto;
  padding-right: 4px;
}
.dp3-map-card {
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 11px;
  border-radius: 10px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  background: rgba(15, 22, 33, 0.78);
  color: var(--text, #eef3f8);
  transition: border-color 0.12s ease, background 0.12s ease, transform 0.08s ease;
  min-width: 0;
}
.dp3-map-card:hover {
  transform: translateY(-1px);
  border-color: rgba(255, 255, 255, 0.3);
  background: rgba(22, 31, 45, 0.9);
}
.dp3-map-card.is-selected {
  border-color: var(--signal, #39d353);
  background: rgba(57, 211, 83, 0.1);
  box-shadow: 0 0 0 1px rgba(57, 211, 83, 0.28);
}
.dp3-map-card.is-active {
  border-color: var(--cyan, #38bdf8);
}
.dp3-map-card.is-selected.is-active {
  border-color: var(--signal, #39d353);
}
.dp3-map-card-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 6px;
}
.dp3-map-title {
  font-size: 13px;
  font-weight: 700;
  color: #f8fafc;
  line-height: 1.25;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
.dp3-map-badges {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}
.dp3-map-badge {
  padding: 1.5px 5px;
  border-radius: 4px;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 9.5px;
  font-weight: 800;
  letter-spacing: 0.05em;
  line-height: 1.25;
}
.dp3-map-badge-2t {
  background: rgba(148, 163, 184, 0.16);
  color: #cbd5e1;
  border: 1px solid rgba(148, 163, 184, 0.28);
}
.dp3-map-badge-4t {
  background: linear-gradient(135deg, rgba(251, 191, 36, 0.24), rgba(184, 107, 255, 0.24));
  color: #fde68a;
  border: 1px solid rgba(251, 191, 36, 0.62);
}
.dp3-map-badge-pbr {
  background: rgba(57, 211, 83, 0.15);
  color: #a6f3b2;
  border: 1px solid rgba(57, 211, 83, 0.36);
}
.dp3-map-badge-bsp {
  background: rgba(56, 189, 248, 0.14);
  color: #bae6fd;
  border: 1px solid rgba(56, 189, 248, 0.34);
}
.dp3-map-badge-web {
  background: rgba(148, 163, 184, 0.14);
  color: #cbd5e1;
  border: 1px solid rgba(148, 163, 184, 0.25);
}
.dp3-map-meta-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 10.5px;
  color: var(--muted, #94a3b8);
}
.dp3-map-slug {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dp3-map-swatches {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  flex-shrink: 0;
}
.dp3-map-swatch {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: var(--dp3-swatch-color, #94a3b8);
}
.dp3-map-desc {
  font-size: 11px;
  color: rgba(203, 213, 225, 0.8);
  line-height: 1.3;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dp3-map-card-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  margin-top: auto;
  padding-top: 2px;
}
.dp3-map-chips {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  min-width: 0;
}
.dp3-map-chip {
  padding: 1px 5px;
  border-radius: 4px;
  background: rgba(255, 255, 255, 0.06);
  color: #94a3b8;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 9px;
  font-weight: 600;
}
.dp3-map-load-btn {
  cursor: pointer;
  padding: 3.5px 9px;
  border-radius: 6px;
  border: 1px solid rgba(57, 211, 83, 0.55);
  background: rgba(57, 211, 83, 0.14);
  color: #d6ffe0;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 10px;
  font-weight: 800;
  letter-spacing: 0.06em;
  flex-shrink: 0;
  transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}
.dp3-map-load-btn:hover {
  background: var(--signal, #39d353);
  border-color: var(--signal, #39d353);
  color: #051409;
}
.dp3-map-empty {
  grid-column: 1 / -1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 20px 12px;
  border-radius: 10px;
  border: 1px dashed rgba(255, 255, 255, 0.16);
  color: var(--muted, #94a3b8);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 11.5px;
  text-align: center;
}
.dp3-map-reset-btn {
  cursor: pointer;
  padding: 4px 10px;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.22);
  background: rgba(255, 255, 255, 0.06);
  color: #e2e8f0;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 10.5px;
  font-weight: 700;
}
.dp3-map-reset-btn:hover {
  border-color: rgba(255, 255, 255, 0.42);
  background: rgba(255, 255, 255, 0.12);
}
`;

function ensureMapBrowserStyles(): void {
  if (typeof document === 'undefined' || !document.head) return;
  if (document.getElementById(MAP_BROWSER_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = MAP_BROWSER_STYLE_ID;
  style.textContent = MAP_BROWSER_FALLBACK_CSS;
  // Insert first so style.css retains override priority if custom rules exist.
  if (document.head.firstChild) {
    document.head.insertBefore(style, document.head.firstChild);
  } else {
    document.head.appendChild(style);
  }
}

function clearElement(el: HTMLElement): void {
  while (el.firstChild) {
    el.removeChild(el.firstChild);
  }
}

export function isMapVaultTag(value: unknown): value is MapVaultTag {
  return (
    value === 'speedball' ||
    value === 'castle' ||
    value === 'woods' ||
    value === '4-team' ||
    value === 'night' ||
    value === 'indoor' ||
    value === 'classic'
  );
}

export function isMapBrowserTag(value: unknown): value is MapBrowserTag {
  return value === 'all' || isMapVaultTag(value);
}

/**
 * Normalizes an explicit tag alias (e.g. `'4team'`, `'four_team'`, `'fortress'`, `'woodsball'`,
 * `'midnight'`, `'warehouse'`) to one of the canonical `MapVaultTag` values.
 */
export function normalizeMapTagToken(raw: string): MapVaultTag | null {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw.trim().toLowerCase().replace(/[\s_]+/g, '-');
  if (!cleaned) return null;

  switch (cleaned) {
    case 'speedball':
    case 'airball':
    case 'supair':
    case 'xball':
    case 'hyperball':
    case 'tournament':
    case 'tourney':
    case 'arena':
    case 'bunkers':
      return 'speedball';
    case '4-team':
    case '4team':
    case 'four-team':
    case 'fourteam':
    case '4t':
    case 'quad':
    case 'four-way':
    case 'fourway':
    case 'multi-team':
    case 'multiteam':
      return '4-team';
    case 'castle':
    case 'fortress':
    case 'fort':
    case 'siege':
    case 'keep':
    case 'medieval':
    case 'citadel':
    case 'towers':
    case 'tower':
      return 'castle';
    case 'woods':
    case 'woodsball':
    case 'forest':
    case 'jungle':
    case 'swamp':
    case 'canyon':
    case 'mountain':
    case 'desert':
    case 'outdoor':
    case 'outdoors':
    case 'recball':
    case 'trench':
    case 'island':
      return 'woods';
    case 'night':
    case 'midnight':
    case 'dark':
    case 'moonlight':
    case 'dusk':
    case 'twilight':
    case 'floodlight':
      return 'night';
    case 'indoor':
    case 'indoors':
    case 'warehouse':
    case 'factory':
    case 'office':
    case 'subway':
    case 'gym':
    case 'hangar':
    case 'killhouse':
    case 'cqb':
    case 'facility':
    case 'depot':
      return 'indoor';
    case 'classic':
    case 'dp2':
    case 'retro':
    case 'og':
    case 'legacy':
    case 'iconic':
    case 'standard':
    case 'remastered':
      return 'classic';
    default:
      return null;
  }
}

const RE_FOUR_TEAM = /(?:^|[^a-z0-9])(4t|4team|4-team|4way|fourway|four-way|quad)(?:$|[^a-z0-9])/i;
const RE_SPEEDBALL =
  /speedball|airball|supair|xball|hyperball|pbcup|blitz|shazam|propaint|nppl|psp|bunker|arena|tournament|arctic|iceball|airtime/i;
const RE_CASTLE = /castle|fortress|fort\b|keep\b|siege|citadel|medieval|moat|rampart|towers?\b/i;
const RE_WOODS =
  /woodsball|woods|wood\b|forest|jungle|swamp|canyon|creek|river|valley|mountain|trail|island|beach|desert|trench|camp\b|village|farm\b|outpost|pine\b|recball|bridge/i;
const RE_NIGHT = /midnight|night|dark|moonlight|dusk|twilight|nocturn/i;
const RE_INDOOR = /indoor|warehouse|factory|office|subway|gym|hangar|killhouse|cqb|basement|facility|depot/i;
const RE_CLASSIC =
  /classic|dp2|pbcup|blitz|castle1|midnight2|shazam|propaint|airtime|rooftop|pball|b48/i;

export function inferMapTeamCount(
  entry: Pick<MapBrowserEntry, 'activeTeamCount' | 'teamColors' | 'tags' | 'name' | 'title'>,
): 2 | 4 {
  if (entry.activeTeamCount === 4) return 4;
  if (entry.activeTeamCount === 2) return 2;

  if (entry.teamColors?.[3] !== undefined || entry.teamColors?.[4] !== undefined) {
    return 4;
  }
  if (entry.tags) {
    for (let i = 0; i < entry.tags.length; i++) {
      if (normalizeMapTagToken(entry.tags[i]) === '4-team') return 4;
    }
  }
  if (RE_FOUR_TEAM.test(`${entry.name} ${entry.title}`)) {
    return 4;
  }
  return 2;
}

export function formatMapTeamBadge(entry: MapBrowserEntry): '2T' | '4T' {
  return inferMapTeamCount(entry) === 4 ? '4T' : '2T';
}

export function formatMapSourceBadge(entry: MapBrowserEntry): 'PBR' | 'BSP' | 'WEB' {
  if (entry.hasRemasteredMat) return 'PBR';
  return entry.source === 'bsp' ? 'BSP' : 'WEB';
}

/**
 * Resolves canonical browser tags for a map entry:
 * 1. Honors explicit `entry.tags` (normalizing aliases like `'4team'`/`'four_team'` -> `'4-team'`,
 *    `'fortress'` -> `'castle'`, `'forest'`/`'woodsball'` -> `'woods'`).
 * 2. Always tags 4-team arenas with `'4-team'`.
 * 3. Infers sensible fallback tags from `name`, `title`, `description`, and `source` when `tags` is omitted.
 */
export function inferMapBrowserTags(entry: MapBrowserEntry): readonly MapBrowserTag[] {
  const matched = new Set<MapCategoryTag>();
  let explicitTagCount = 0;

  if (entry.tags && entry.tags.length > 0) {
    for (let i = 0; i < entry.tags.length; i++) {
      const norm = normalizeMapTagToken(entry.tags[i]);
      if (norm) {
        matched.add(norm);
        explicitTagCount++;
      }
    }
  }

  if (inferMapTeamCount(entry) === 4) {
    matched.add('4-team');
  }

  if (explicitTagCount === 0) {
    const haystack = `${entry.name} ${entry.title} ${entry.description ?? ''}`;
    if (entry.source === 'builtin' || RE_SPEEDBALL.test(haystack)) {
      matched.add('speedball');
    }
    if (RE_CASTLE.test(haystack)) {
      matched.add('castle');
    }
    if (RE_WOODS.test(haystack)) {
      matched.add('woods');
    }
    if (RE_NIGHT.test(haystack)) {
      matched.add('night');
    }
    if (RE_INDOOR.test(haystack)) {
      matched.add('indoor');
    }
    if (entry.source === 'bsp' || RE_CLASSIC.test(haystack)) {
      matched.add('classic');
    }
  }

  if (matched.size === 0) {
    matched.add(entry.source === 'bsp' ? 'classic' : 'speedball');
  }

  const ordered: MapBrowserTag[] = [];
  for (let i = 0; i < ORDERED_CATEGORY_TAGS.length; i++) {
    const tag = ORDERED_CATEGORY_TAGS[i];
    if (matched.has(tag)) ordered.push(tag);
  }
  return ordered;
}

/**
 * Filters a map catalog by search query, category tag, and optional team count (`0` = any, `2`, or `4`).
 * Matches `name`, `title`, `tags`, `gamemodeHint`, `author`, `description`, and badges case-insensitively.
 */
export function filterMapCatalog(
  entries: readonly MapBrowserEntry[],
  filter: MapBrowserFilter = {},
): MapBrowserEntry[] {
  const tag: MapBrowserTag = isMapBrowserTag(filter.tag) ? filter.tag : 'all';
  const teamCount: 0 | 2 | 4 =
    filter.teamCount === 2 || filter.teamCount === 4 ? filter.teamCount : 0;
  const trimmedQuery = (filter.query ?? '').trim().toLowerCase();
  const queryTokens = trimmedQuery ? trimmedQuery.split(/\s+/) : [];

  const result: MapBrowserEntry[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const resolvedTeamCount = inferMapTeamCount(entry);
    if (teamCount !== 0 && resolvedTeamCount !== teamCount) {
      continue;
    }

    const inferredTags = inferMapBrowserTags(entry);
    if (tag !== 'all' && !inferredTags.includes(tag)) {
      continue;
    }

    if (queryTokens.length > 0) {
      const rawTags = entry.tags ? entry.tags.join(' ') : '';
      const haystack =
        `${entry.name} ${entry.title} ${entry.gamemodeHint} ${entry.author ?? ''} ` +
        `${entry.description ?? ''} ${rawTags} ${inferredTags.join(' ')} ` +
        `${resolvedTeamCount === 4 ? '4t 4-team' : '2t 2-team'} ${formatMapSourceBadge(entry)}`;
      const lowerHaystack = haystack.toLowerCase();
      let allMatch = true;
      for (let t = 0; t < queryTokens.length; t++) {
        if (!lowerHaystack.includes(queryTokens[t])) {
          allMatch = false;
          break;
        }
      }
      if (!allMatch) continue;
    }

    result.push(entry);
  }
  return result;
}

/**
 * Computes per-tag map counts for the category filter pill bar.
 */
export function computeMapTagCounts(
  entries: readonly MapBrowserEntry[],
): Record<MapBrowserTag, number> {
  const counts: Record<MapBrowserTag, number> = {
    all: entries.length,
    speedball: 0,
    '4-team': 0,
    castle: 0,
    woods: 0,
    night: 0,
    indoor: 0,
    classic: 0,
  };

  for (let i = 0; i < entries.length; i++) {
    const tags = inferMapBrowserTags(entries[i]);
    for (let j = 0; j < tags.length; j++) {
      counts[tags[j]]++;
    }
  }

  return counts;
}

export function formatMapResultSummary(visibleCount: number, totalCount: number): string {
  const unit = totalCount === 1 ? 'map' : 'maps';
  return `Showing ${visibleCount} of ${totalCount} ${unit}`;
}

function buildCatalogDigest(entries: readonly MapBrowserEntry[]): string {
  let d = `${entries.length}|`;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const tagsStr = e.tags ? e.tags.join(',') : '';
    d +=
      `${e.name}:${e.title}:${e.source}:${e.gamemodeHint}:${e.activeTeamCount ?? ''}:` +
      `${e.hasRemasteredMat ? 1 : 0}:${e.author ?? ''}:${e.description ?? ''}:${tagsStr}:` +
      `${e.teamColors[1]},${e.teamColors[2]},${e.teamColors[3] ?? ''},${e.teamColors[4] ?? ''}|`;
  }
  return d;
}

/**
 * Searchable & filterable Wave 4 Map Vault browser widget for `Maps & Match`.
 *
 * - Scales cleanly to 25-35+ curated DP2 maps with instant search + tag pills.
 * - Strictly dirty-checked (`0` idle DOM writes), strictly `textContent`-only (XSS-safe),
 *   self-styled via fallback `<style>`, and headless/Node-safe.
 */
export class MapBrowserController {
  private containerEl: HTMLElement | null = null;
  private rootEl: HTMLElement | null = null;
  private searchInputEl: HTMLInputElement | null = null;
  private clearBtnEl: HTMLButtonElement | null = null;
  private countEl: HTMLElement | null = null;
  private gridEl: HTMLElement | null = null;
  private readonly tagButtons = new Map<MapBrowserTag, { btn: HTMLButtonElement; countEl: HTMLElement }>();
  private readonly cleanups: Array<() => void> = [];

  private entries: MapBrowserEntry[] = [];
  private filteredEntries: MapBrowserEntry[] = [];
  private query = '';
  private activeTag: MapBrowserTag = 'all';
  private teamCount: 0 | 2 | 4 = 0;
  private selectedMapName: string | null = null;
  private activeMapName: string | null = null;

  private callbacks: MapBrowserCallbacks = {};

  private catalogDigest = '';
  private lastRenderDigest = '';
  private lastTagsDigest = '';
  private renderCount = 0;

  constructor(options: MapBrowserOptions = {}) {
    this.selectedMapName = options.initialSelectedMap ?? null;
    this.activeMapName = options.initialActiveMap ?? null;
    this.callbacks = {
      onSelectMap: options.onSelectMap,
      onLoadMap: options.onLoadMap,
      onFilterChange: options.onFilterChange,
    };
  }

  mount(container: HTMLElement | null): boolean {
    this.dispose();
    if (!container || typeof document === 'undefined') return false;

    ensureMapBrowserStyles();
    this.containerEl = container;

    const root = document.createElement('div');
    root.id = 'dp3-map-browser';
    root.className = 'dp3-map-browser';

    // 1. Search bar + clear button + live result counter
    const toolbar = document.createElement('div');
    toolbar.className = 'dp3-map-toolbar';

    const searchWrap = document.createElement('div');
    searchWrap.className = 'dp3-map-search-wrap';

    const searchInput = document.createElement('input');
    searchInput.id = 'dp3-map-search';
    searchInput.className = 'dp3-map-search';
    searchInput.type = 'search';
    searchInput.placeholder = 'Search maps...';
    searchInput.setAttribute('aria-label', 'Search maps');
    searchInput.value = this.query;
    searchWrap.appendChild(searchInput);

    const clearBtn = document.createElement('button');
    clearBtn.id = 'dp3-map-search-clear';
    clearBtn.type = 'button';
    clearBtn.className = `dp3-map-search-clear${this.query ? '' : ' hidden'}`;
    clearBtn.setAttribute('aria-label', 'Clear map search');
    clearBtn.textContent = '×';
    searchWrap.appendChild(clearBtn);

    toolbar.appendChild(searchWrap);

    const countEl = document.createElement('div');
    countEl.id = 'dp3-map-count';
    countEl.className = 'dp3-map-count';
    countEl.setAttribute('role', 'status');
    countEl.setAttribute('aria-live', 'polite');
    toolbar.appendChild(countEl);

    root.appendChild(toolbar);

    // 2. Category tag pill filter bar
    const tagsBar = document.createElement('div');
    tagsBar.className = 'dp3-map-tags';
    tagsBar.setAttribute('role', 'group');
    tagsBar.setAttribute('aria-label', 'Filter maps by category');

    this.tagButtons.clear();
    for (let i = 0; i < MAP_BROWSER_TAGS.length; i++) {
      const def = MAP_BROWSER_TAGS[i];
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `dp3-map-tag-btn${this.activeTag === def.id ? ' active' : ''}`;
      btn.dataset.mapTag = def.id;
      btn.setAttribute('aria-pressed', this.activeTag === def.id ? 'true' : 'false');

      const lbl = document.createElement('span');
      lbl.textContent = def.label;
      btn.appendChild(lbl);

      const cnt = document.createElement('span');
      cnt.className = 'dp3-map-tag-count';
      cnt.textContent = '0';
      btn.appendChild(cnt);

      const onTagClick = () => {
        this.setTag(def.id);
      };
      btn.addEventListener('click', onTagClick);
      this.cleanups.push(() => btn.removeEventListener?.('click', onTagClick));

      tagsBar.appendChild(btn);
      this.tagButtons.set(def.id, { btn, countEl: cnt });
    }
    root.appendChild(tagsBar);

    // 3. Scrollable map cards grid
    const grid = document.createElement('div');
    grid.id = 'dp3-map-grid';
    grid.className = 'dp3-map-grid';
    root.appendChild(grid);

    const onSearchInput = (e?: Event) => {
      const targetVal = (e?.target as HTMLInputElement | undefined)?.value;
      const nextQuery = typeof targetVal === 'string' ? targetVal : searchInput.value;
      this.setQuery(nextQuery);
    };
    searchInput.addEventListener('input', onSearchInput);
    this.cleanups.push(() => searchInput.removeEventListener?.('input', onSearchInput));

    const onClearClick = () => {
      this.setQuery('');
      searchInput.focus?.();
    };
    clearBtn.addEventListener('click', onClearClick);
    this.cleanups.push(() => clearBtn.removeEventListener?.('click', onClearClick));

    clearElement(container);
    container.appendChild(root);

    this.rootEl = root;
    this.searchInputEl = searchInput;
    this.clearBtnEl = clearBtn;
    this.countEl = countEl;
    this.gridEl = grid;
    this.lastRenderDigest = '';
    this.lastTagsDigest = '';

    this.recomputeFiltered(false);
    this.render();
    return true;
  }

  setCallbacks(callbacks: MapBrowserCallbacks): void {
    this.callbacks = {
      ...this.callbacks,
      ...callbacks,
    };
  }

  setMaps(entries: readonly MapBrowserEntry[]): boolean {
    const nextDigest = buildCatalogDigest(entries);
    if (nextDigest === this.catalogDigest) {
      return false;
    }
    this.entries = [...entries];
    this.catalogDigest = nextDigest;
    this.recomputeFiltered(false);
    return this.render();
  }

  getMaps(): readonly MapBrowserEntry[] {
    return this.entries;
  }

  getFilteredMaps(): readonly MapBrowserEntry[] {
    return this.filteredEntries;
  }

  setQuery(query: string): boolean {
    const next = typeof query === 'string' ? query : '';
    if (next === this.query) return false;
    this.query = next;
    if (this.searchInputEl && this.searchInputEl.value !== next) {
      this.searchInputEl.value = next;
    }
    this.recomputeFiltered(true);
    return this.render();
  }

  setTag(tag: MapBrowserTag): boolean {
    const next: MapBrowserTag = isMapBrowserTag(tag) ? tag : 'all';
    if (next === this.activeTag) return false;
    this.activeTag = next;
    this.recomputeFiltered(true);
    return this.render();
  }

  setTeamCount(teamCount: 0 | 2 | 4): boolean {
    const next: 0 | 2 | 4 = teamCount === 2 || teamCount === 4 ? teamCount : 0;
    if (next === this.teamCount) return false;
    this.teamCount = next;
    this.recomputeFiltered(true);
    return this.render();
  }

  setFilter(filter: MapBrowserFilter): boolean {
    const nextQuery = filter.query !== undefined ? filter.query : this.query;
    const nextTag: MapBrowserTag =
      filter.tag !== undefined && isMapBrowserTag(filter.tag) ? filter.tag : this.activeTag;
    const nextTeam: 0 | 2 | 4 =
      filter.teamCount !== undefined
        ? filter.teamCount === 2 || filter.teamCount === 4
          ? filter.teamCount
          : 0
        : this.teamCount;

    if (nextQuery === this.query && nextTag === this.activeTag && nextTeam === this.teamCount) {
      return false;
    }

    this.query = nextQuery;
    this.activeTag = nextTag;
    this.teamCount = nextTeam;
    if (this.searchInputEl && this.searchInputEl.value !== nextQuery) {
      this.searchInputEl.value = nextQuery;
    }
    this.recomputeFiltered(true);
    return this.render();
  }

  resetFilters(): boolean {
    return this.setFilter({ query: '', tag: 'all', teamCount: 0 });
  }

  getFilter(): Required<MapBrowserFilter> {
    return {
      query: this.query,
      tag: this.activeTag,
      teamCount: this.teamCount,
    };
  }

  setSelectedMap(mapName: string | null): boolean {
    const next = mapName ?? null;
    if (next === this.selectedMapName) return false;
    this.selectedMapName = next;
    return this.render();
  }

  getSelectedMap(): string | null {
    return this.selectedMapName;
  }

  setActiveMap(mapName: string | null): boolean {
    const next = mapName ?? null;
    if (next === this.activeMapName) return false;
    this.activeMapName = next;
    return this.render();
  }

  getActiveMap(): string | null {
    return this.activeMapName;
  }

  getRenderCount(): number {
    return this.renderCount;
  }

  getLastDigest(): string {
    return this.lastRenderDigest;
  }

  getRootElement(): HTMLElement | null {
    return this.rootEl;
  }

  /**
   * Renders the Map Browser DOM when mounted AND state changed.
   * Returns `true` when DOM updated, `false` when unmounted or unchanged (`0` idle DOM thrash!).
   */
  render(): boolean {
    if (!this.rootEl || !this.gridEl || typeof document === 'undefined') {
      return false;
    }

    const digest =
      `${this.catalogDigest}#q=${this.query}#t=${this.activeTag}#tc=${this.teamCount}` +
      `#sel=${this.selectedMapName ?? ''}#act=${this.activeMapName ?? ''}`;
    if (digest === this.lastRenderDigest) {
      return false;
    }
    this.lastRenderDigest = digest;

    if (this.clearBtnEl) {
      this.clearBtnEl.classList.toggle('hidden', this.query.trim().length === 0);
    }

    if (this.countEl) {
      this.countEl.textContent = formatMapResultSummary(
        this.filteredEntries.length,
        this.entries.length,
      );
    }

    this.syncTagPills();
    this.renderCardsGrid();

    this.renderCount++;
    return true;
  }

  dispose(): void {
    for (let i = 0; i < this.cleanups.length; i++) {
      this.cleanups[i]();
    }
    this.cleanups.length = 0;
    if (this.rootEl && this.rootEl.parentNode) {
      this.rootEl.parentNode.removeChild(this.rootEl);
    }
    this.containerEl = null;
    this.rootEl = null;
    this.searchInputEl = null;
    this.clearBtnEl = null;
    this.countEl = null;
    this.gridEl = null;
    this.tagButtons.clear();
    this.lastRenderDigest = '';
    this.lastTagsDigest = '';
  }

  private recomputeFiltered(notify: boolean): void {
    this.filteredEntries = filterMapCatalog(this.entries, {
      query: this.query,
      tag: this.activeTag,
      teamCount: this.teamCount,
    });
    if (notify) {
      this.callbacks.onFilterChange?.(
        this.getFilter(),
        this.filteredEntries.length,
        this.entries.length,
      );
    }
  }

  private syncTagPills(): void {
    const tagsDigest = `${this.catalogDigest}|${this.activeTag}`;
    if (tagsDigest === this.lastTagsDigest) return;
    this.lastTagsDigest = tagsDigest;

    const counts = computeMapTagCounts(this.entries);
    for (let i = 0; i < MAP_BROWSER_TAGS.length; i++) {
      const def = MAP_BROWSER_TAGS[i];
      const item = this.tagButtons.get(def.id);
      if (!item) continue;
      const isActive = this.activeTag === def.id;
      item.btn.classList.toggle('active', isActive);
      item.btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
      item.countEl.textContent = String(counts[def.id]);
    }
  }

  private renderCardsGrid(): void {
    const grid = this.gridEl;
    if (!grid) return;

    clearElement(grid);

    if (this.filteredEntries.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'dp3-map-empty';

      const msg = document.createElement('div');
      const trimmed = this.query.trim();
      msg.textContent =
        this.entries.length === 0
          ? 'No maps loaded yet.'
          : trimmed
            ? `No maps match "${trimmed}".`
            : 'No maps in this category.';
      empty.appendChild(msg);

      if (this.entries.length > 0 && (trimmed || this.activeTag !== 'all' || this.teamCount !== 0)) {
        const resetBtn = document.createElement('button');
        resetBtn.type = 'button';
        resetBtn.className = 'dp3-map-reset-btn';
        resetBtn.textContent = 'Show All Maps';
        resetBtn.addEventListener('click', () => {
          this.resetFilters();
        });
        empty.appendChild(resetBtn);
      }

      grid.appendChild(empty);
      return;
    }

    for (let i = 0; i < this.filteredEntries.length; i++) {
      const entry = this.filteredEntries[i];
      const isSelected = this.selectedMapName === entry.name;
      const isActive = this.activeMapName === entry.name;
      const teamBadge = formatMapTeamBadge(entry);
      const sourceBadge = formatMapSourceBadge(entry);
      const teamCount = teamBadge === '4T' ? 4 : 2;
      const tags = inferMapBrowserTags(entry);

      const card = document.createElement('div');
      card.className =
        `dp3-map-card${isSelected ? ' is-selected' : ''}${isActive ? ' is-active' : ''}`;
      card.dataset.mapName = entry.name;
      card.dataset.teamCount = String(teamCount);
      card.setAttribute('role', 'button');
      card.setAttribute('tabindex', '0');
      card.setAttribute('aria-pressed', isSelected ? 'true' : 'false');

      // Card top: title + team/source badges
      const top = document.createElement('div');
      top.className = 'dp3-map-card-top';

      const titleEl = document.createElement('div');
      titleEl.className = 'dp3-map-title';
      titleEl.textContent = entry.title || entry.name;
      titleEl.title = entry.title || entry.name;
      top.appendChild(titleEl);

      const badges = document.createElement('div');
      badges.className = 'dp3-map-badges';

      const teamPill = document.createElement('span');
      teamPill.className = `dp3-map-badge ${teamBadge === '4T' ? 'dp3-map-badge-4t' : 'dp3-map-badge-2t'}`;
      teamPill.textContent = teamBadge;
      badges.appendChild(teamPill);

      const srcPill = document.createElement('span');
      const srcClass =
        sourceBadge === 'PBR'
          ? 'dp3-map-badge-pbr'
          : sourceBadge === 'BSP'
            ? 'dp3-map-badge-bsp'
            : 'dp3-map-badge-web';
      srcPill.className = `dp3-map-badge ${srcClass}`;
      srcPill.textContent = sourceBadge;
      badges.appendChild(srcPill);

      top.appendChild(badges);
      card.appendChild(top);

      // Meta row: slug + optional author + team color swatches
      const metaRow = document.createElement('div');
      metaRow.className = 'dp3-map-meta-row';

      const slugEl = document.createElement('span');
      slugEl.className = 'dp3-map-slug';
      slugEl.textContent = entry.author ? `${entry.name} · ${entry.author}` : entry.name;
      metaRow.appendChild(slugEl);

      const swatches = document.createElement('span');
      swatches.className = 'dp3-map-swatches';
      swatches.setAttribute('aria-hidden', 'true');
      const teamIds: readonly TeamId[] = teamCount === 4 ? [1, 2, 3, 4] : [1, 2];
      for (let t = 0; t < teamIds.length; t++) {
        const tc = getTeamColor(entry.teamColors, teamIds[t]);
        const dot = document.createElement('span');
        dot.className = 'dp3-map-swatch';
        dot.style.setProperty('--dp3-swatch-color', TEAM_SWATCH_CSS[tc] ?? '#94a3b8');
        swatches.appendChild(dot);
      }
      metaRow.appendChild(swatches);
      card.appendChild(metaRow);

      // Optional 1-line description
      if (entry.description) {
        const descEl = document.createElement('div');
        descEl.className = 'dp3-map-desc';
        descEl.textContent = entry.description;
        descEl.title = entry.description;
        card.appendChild(descEl);
      }

      // Footer: subtle tag chips + 1-click LOAD button
      const foot = document.createElement('div');
      foot.className = 'dp3-map-card-foot';

      const chips = document.createElement('div');
      chips.className = 'dp3-map-chips';
      const maxChips = Math.min(tags.length, 3);
      for (let c = 0; c < maxChips; c++) {
        const chip = document.createElement('span');
        chip.className = 'dp3-map-chip';
        chip.textContent = TAG_LABEL_MAP[tags[c]] ?? tags[c];
        chips.appendChild(chip);
      }
      foot.appendChild(chips);

      const loadBtn = document.createElement('button');
      loadBtn.type = 'button';
      loadBtn.className = 'dp3-map-load-btn';
      loadBtn.dataset.loadMap = entry.name;
      loadBtn.textContent = isActive ? 'ACTIVE' : 'LOAD';
      loadBtn.addEventListener('click', (e?: Event) => {
        e?.stopPropagation?.();
        this.selectedMapName = entry.name;
        this.render();
        this.callbacks.onSelectMap?.(entry);
        this.callbacks.onLoadMap?.(entry);
      });
      foot.appendChild(loadBtn);

      card.appendChild(foot);

      card.addEventListener('click', () => {
        const changed = this.selectedMapName !== entry.name;
        this.selectedMapName = entry.name;
        if (changed) this.render();
        this.callbacks.onSelectMap?.(entry);
      });

      card.addEventListener('keydown', (e?: Event) => {
        const key = (e as KeyboardEvent | undefined)?.key;
        if (key === 'Enter' || key === ' ') {
          e?.preventDefault?.();
          this.selectedMapName = entry.name;
          this.render();
          this.callbacks.onSelectMap?.(entry);
        }
      });

      grid.appendChild(card);
    }
  }
}
