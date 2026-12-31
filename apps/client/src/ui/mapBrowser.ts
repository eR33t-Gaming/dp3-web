import { TeamColor, TeamColorsMap, TeamId, getTeamColor } from '@dp3/bsp';
import { mapThumbnail } from './mapThumbnail.js';

// BSP titles can include a tournament, map credit and edit history. Preserve that
// exact string on hover and in search, and show a short recognizable arena name.
function shortMapName(entry: MapBrowserEntry): string {
  const label = entry.name.replace(/^builtin_/, '').replaceAll('_', ' ');
  return label.replace(/\bpbcup\b/gi, 'PBCup');
}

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
  --accent-map: #9dff22;
  --map-row: clamp(132px, 17vh, 182px);
  display: flex;
  flex-direction: column;
  container: vault / inline-size;
  gap: 10px;
  width: 100%;
  min-width: 0;
  color: #fafcf8;
}
.dp3-map-browser button {
  cursor: pointer;
  font-family: inherit;
}
.dp3-map-browser button:focus-visible {
  outline: 2px solid #fff;
  outline-offset: -3px;
}
.dp3-map-toolbar, .dp3-map-tags, .dp3-map-swatches {
  display: flex;
  align-items: center;
  gap: 8px;
}
.dp3-map-toolbar { justify-content: space-between; }
.dp3-map-search-wrap {
  position: relative;
  flex: 1;
  min-width: 0;
}
.dp3-map-search-wrap::before, .dp3-map-search-wrap::after {
  content: '';
  position: absolute;
  pointer-events: none;
  color: #a8b5ae;
}
.dp3-map-search-wrap::before {
  left: 13px;
  top: 10px;
  width: 11px;
  height: 11px;
  border: 2px solid;
  border-radius: 50%;
}
.dp3-map-search-wrap::after {
  left: 22px;
  top: 22px;
  width: 6px;
  height: 2px;
  background: currentColor;
  transform: rotate(45deg);
}
.dp3-map-search {
  box-sizing: border-box;
  width: 100%;
  height: 36px;
  padding: 0 34px 0 36px;
  background: #080b0bd9;
  border-radius: 6px;
  border: 1px solid #ffffff26;
  font: 500 13px var(--font-sans, sans-serif);
  color: inherit;
}
.dp3-map-search:focus { outline: 1px solid var(--accent-map); }
.dp3-map-search::-webkit-search-cancel-button { display: none; }
.dp3-map-search::placeholder { color: #9fa9a6; }
.dp3-map-search-clear {
  position: absolute;
  inset: 0 0 0 auto;
  width: 34px;
  border: none;
  background: transparent;
  color: #dbdfde;
  font-size: 19px;
}
.dp3-map-search-clear.hidden { display: none; }
.dp3-map-count, .dp3-map-detail, .dp3-map-kicker {
  font: 600 11px/1.4 var(--font-mono, monospace);
  color: #bec8c5;
}
.dp3-map-tags {
  flex-wrap: wrap;
  gap: 5px;
}
.dp3-map-tag-btn, .dp3-map-reset-btn, .dp3-map-load-btn {
  color: #dbe2de;
  background: #ffffff0a;
  border: 1px solid #ffffff1f;
  padding: 7px 10px;
  border-radius: 5px;
  font-size: 12px;
  font-weight: 700;
  transition: background .15s, color .15s;
}
.dp3-map-tag-count {
  font-size: 10px;
  margin-left: 6px;
  opacity: .74;
  font-variant-numeric: tabular-nums;
}
.dp3-map-tag-btn:hover, .dp3-map-reset-btn:hover { background: #ffffff20; }
.dp3-map-tag-btn.active, .dp3-map-preview .dp3-map-load-btn,
.dp3-map-load-btn:hover, .dp3-map-load-btn:focus-visible {
  background: var(--accent-map);
  color: #0a1004;
}
.dp3-map-gallery {
  display: grid;
  grid-template-columns: 37% minmax(0, 1fr);
  gap: 10px;
}
.dp3-map-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(170px, 100%), 1fr));
  grid-auto-rows: var(--map-row);
  gap: 8px;
  max-height: calc(2 * var(--map-row) + 8px);
  overflow-y: auto;
  scrollbar-width: thin;
  scrollbar-color: #647068 transparent;
}
.dp3-map-card, .dp3-map-preview {
  position: relative;
  isolation: isolate;
  overflow: hidden;
  border-radius: 8px;
  min-width: 0;
  background: #121816;
}
.dp3-map-gallery .map-thumbnail, .dp3-map-gallery .map-thumbnail img,
.dp3-map-card::before, .dp3-map-preview::before, .dp3-map-card::after, .dp3-map-pick {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
}
.dp3-map-gallery .map-thumbnail { z-index: -2; }
.dp3-map-gallery .map-thumbnail img { object-fit: cover; }
.dp3-map-card::before, .dp3-map-preview::before {
  content: '';
  z-index: -1;
  background: linear-gradient(0deg, #040707fa, #040707ab 26%, transparent 62%);
}
.dp3-map-card::after {
  content: '';
  pointer-events: none;
  box-shadow: inset 0 0 0 1px #ffffff2b;
  border-radius: inherit;
}
.dp3-map-card:hover::after { box-shadow: inset 0 0 0 1px #ffffffaa; }
.dp3-map-card.is-selected::after { box-shadow: inset 0 0 0 2px var(--accent-map); }
.dp3-map-pick {
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
  align-items: flex-start;
  border: 0;
  background: transparent;
  padding: 10px;
  text-align: left;
  color: #fff;
}
.dp3-map-title, .dp3-map-feature-title {
  display: block;
  font-size: 16px;
  font-weight: 900;
  letter-spacing: -.035em;
  text-transform: uppercase;
  line-height: 1.1;
  text-shadow: 0 1px 5px #000b;
}
.dp3-map-title, .dp3-map-detail, .dp3-map-tags-line {
  max-width: 100%;
  text-overflow: ellipsis;
  white-space: nowrap;
  overflow: hidden;
}
.dp3-map-card .dp3-map-detail { display: block; margin-top: 5px; max-width: calc(100% - 56px); }
.dp3-map-swatches {
  position: absolute;
  left: 9px;
  top: 9px;
  background: #050805ce;
  padding: 5px 7px;
  border-radius: 4px;
  gap: 4px;
}
.dp3-map-swatch {
  width: 7px;
  height: 9px;
  transform: skew(-12deg);
  background: var(--dp3-swatch-color);
}
.dp3-map-load-btn {
  font-size: 10px;
  font-weight: 850;
  letter-spacing: .05em;
}
.dp3-map-card .dp3-map-load-btn {
  position: absolute;
  bottom: 5px;
  right: 6px;
  padding: 6px 7px;
}
.dp3-map-card.is-active .dp3-map-load-btn { color: #9af5ff; background: #073239; }
.dp3-map-card.is-selected .dp3-map-title { color: var(--accent-map); }
.dp3-map-preview {
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
  align-items: flex-start;
  padding: 18px;
  gap: 7px;
}
.dp3-map-preview::before {
  background: linear-gradient(0deg, #050707, #050707a8 44%, transparent 83%);
}
.dp3-map-kicker {
  margin-bottom: auto;
  padding: 4px 7px;
  font-weight: 800;
  letter-spacing: .1em;
  color: var(--accent-map);
  background: #060b06e6;
  border-left: 3px solid currentColor;
}
.dp3-map-feature-title {
  font-size: clamp(23px, 3.2cqw, 38px);
  max-width: 100%;
  font-style: italic;
  padding-right: .12em;
  overflow-wrap: anywhere;
}
.dp3-map-feature-title, .dp3-map-desc {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
}
.dp3-map-tags-line {
  font-size: 12px;
  font-weight: 700;
}
.dp3-map-desc { font-size: 12px; color: #dbdfde; }
.dp3-map-preview .dp3-map-load-btn {
  margin-top: 6px;
  padding: 10px 18px;
  font-size: 12px;
}
.dp3-map-preview .dp3-map-load-btn:hover { background: #c0ff76; }
.dp3-map-preview .dp3-map-load-btn:focus-visible { outline-color: #172400; }
.dp3-map-empty {
  grid-column: 1 / -1;
  display: grid;
  place-content: center;
  justify-items: center;
  gap: 12px;
  border: 1px dashed #ffffff40;
  border-radius: 8px;
  font-size: 13px;
  overflow-wrap: anywhere;
}
.dp3-map-preview:empty { display: none; }
.dp3-map-grid:has(.dp3-map-card:only-child) {
  grid-template-columns: 1fr;
  grid-auto-rows: minmax(200px, 1fr);
}
.dp3-map-preview:empty + .dp3-map-grid { grid-column: 1 / -1; grid-template-columns: 1fr; }
@container vault (max-width: 760px) {
  .dp3-map-gallery { grid-template-columns: minmax(0, 1fr); }
  .dp3-map-preview { min-height: 160px; padding: 12px; gap: 4px; }
  .dp3-map-preview .dp3-map-load-btn { position: absolute; top: 6px; right: 12px; }
  .dp3-map-desc { display: none; }
  .dp3-map-grid:has(.dp3-map-card:only-child) { grid-auto-rows: var(--map-row); }
  .dp3-map-tags { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); }
  .dp3-map-tag-btn { padding-inline: 0; }
  .dp3-map-grid { grid-template-columns: repeat(auto-fill, minmax(min(140px, 100%), 1fr)); }
}
@container vault (max-width: 420px) {
  .dp3-map-tag-count { display: none; }
  .dp3-map-tag-btn { font-size: 11px; }
  .dp3-map-count { max-width: 90px; font-size: 10px; text-align: right; }
  .dp3-map-search { font-size: 16px; }
  .dp3-map-title { font-size: 14px; }
  .dp3-map-feature-title { font-size: 20px; }
  .dp3-map-preview .dp3-map-detail { font-size: 10px; }
  .dp3-map-preview .dp3-map-load-btn { padding: 8px 12px; }
}
@media (prefers-reduced-motion: no-preference) and (hover: hover) {
  .dp3-map-card .map-thumbnail { transition: transform .35s ease-out; }
  .dp3-map-card:hover .map-thumbnail, .dp3-map-card:focus-within .map-thumbnail { transform: scale(1.06); }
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
  private previewEl: HTMLElement | null = null;
  private readonly cards = new Map<string, { card: HTMLElement; pick: HTMLButtonElement; load: HTMLButtonElement }>();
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

    // 3. Featured map and scrollable thumbnail gallery
    const gallery = document.createElement('div');
    gallery.className = 'dp3-map-gallery';
    this.previewEl = document.createElement('div');
    this.previewEl.className = 'dp3-map-preview';
    gallery.appendChild(this.previewEl);
    const grid = document.createElement('div');
    grid.id = 'dp3-map-grid';
    grid.className = 'dp3-map-grid';
    gallery.appendChild(grid);
    root.appendChild(gallery);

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
    this.syncSelection();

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
    this.previewEl = null;
    this.cards.clear();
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
    this.renderCardsGrid();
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

    this.cards.clear();
    clearElement(grid);
    grid.scrollTop = 0;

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

    for (const entry of this.filteredEntries) {
      const teamCount = inferMapTeamCount(entry);
      const card = document.createElement('div');
      card.className = 'dp3-map-card';
      card.dataset.mapName = entry.name;
      card.dataset.teamCount = String(teamCount);
      card.appendChild(mapThumbnail(entry.name));

      // Sibling buttons keep select and load independently keyboard accessible.
      const pick = document.createElement('button');
      pick.type = 'button';
      pick.className = 'dp3-map-pick';
      pick.title = entry.title || entry.name;
      pick.setAttribute('aria-label', `Select ${shortMapName(entry)}, ${teamCount} teams, ${pick.title}`);
      const title = document.createElement('span');
      title.className = 'dp3-map-title';
      title.textContent = shortMapName(entry);
      pick.appendChild(title);

      const detail = document.createElement('span');
      detail.className = 'dp3-map-detail';
      detail.textContent = entry.title || `${teamCount} teams`;
      pick.appendChild(detail);

      const swatches = document.createElement('span');
      swatches.className = 'dp3-map-swatches';
      swatches.setAttribute('aria-hidden', 'true');
      const teamIds: readonly TeamId[] = teamCount === 4 ? [1, 2, 3, 4] : [1, 2];
      for (const id of teamIds) {
        const dot = document.createElement('span');
        dot.className = 'dp3-map-swatch';
        dot.style.setProperty('--dp3-swatch-color', TEAM_SWATCH_CSS[getTeamColor(entry.teamColors, id)]);
        swatches.appendChild(dot);
      }
      pick.appendChild(swatches);
      card.appendChild(pick);
      card.addEventListener('click', () => {
        this.setSelectedMap(entry.name);
        this.callbacks.onSelectMap?.(entry);
      });

      const load = this.loadButton(entry);
      load.dataset.loadMap = entry.name;
      card.appendChild(load);
      this.cards.set(entry.name, { card, pick, load });
      grid.appendChild(card);
    }
  }

  private loadButton(entry: MapBrowserEntry): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'dp3-map-load-btn';
    button.setAttribute('aria-label', `Load ${entry.title || entry.name}`);
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      this.setSelectedMap(entry.name);
      this.callbacks.onSelectMap?.(entry);
      this.callbacks.onLoadMap?.(entry);
    });
    return button;
  }

  // Keep focus, scroll position and decoded images intact when changing maps.
  private syncSelection(): void {
    for (const [name, { card, pick, load }] of this.cards) {
      const selected = name === this.selectedMapName;
      const active = name === this.activeMapName;
      card.classList.toggle('is-selected', selected);
      card.classList.toggle('is-active', active);
      pick.setAttribute('aria-pressed', String(selected));
      load.textContent = active ? 'ACTIVE' : 'LOAD';
    }

    const preview = this.previewEl;
    if (!preview) return;
    clearElement(preview);
    const entry = this.filteredEntries.find((map) => map.name === this.selectedMapName)
      ?? this.filteredEntries.find((map) => map.name === this.activeMapName)
      ?? this.filteredEntries[0];
    if (!entry) return;

    preview.appendChild(mapThumbnail(entry.name, true));
    const line = (className: string, text: string) => {
      const el = document.createElement('div');
      el.className = className;
      el.textContent = text;
      el.title = text;
      preview.appendChild(el);
    };
    const active = entry.name === this.activeMapName;
    const selected = entry.name === this.selectedMapName;
    line('dp3-map-kicker', active ? 'ACTIVE MAP' : selected ? 'SELECTED MAP' : 'PREVIEW');
    line('dp3-map-feature-title', shortMapName(entry));
    line('dp3-map-detail', [entry.title, entry.author].filter(Boolean).join(' · ') || entry.name);
    line('dp3-map-tags-line', inferMapBrowserTags(entry).map(tag => TAG_LABEL_MAP[tag]).join(' / '));
    if (entry.description) line('dp3-map-desc', entry.description);
    const load = this.loadButton(entry);
    load.textContent = 'LOAD MAP';
    preview.appendChild(load);
  }
}
