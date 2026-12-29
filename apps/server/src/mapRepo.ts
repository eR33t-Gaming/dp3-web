import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BspMapData,
  buildBuiltinSpeedballMap,
  parseBsp,
  parseLookCfg,
} from '@dp3/bsp';
import { MapCatalogEntry } from '@dp3/sim';

export type MapVaultTag =
  | 'speedball'
  | 'castle'
  | 'woods'
  | '4-team'
  | 'night'
  | 'indoor'
  | 'classic';

export const MAP_VAULT_TAGS: readonly MapVaultTag[] = Object.freeze([
  'speedball',
  'castle',
  'woods',
  '4-team',
  'night',
  'indoor',
  'classic',
]);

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

export interface VaultMapCatalogEntry extends MapCatalogEntry {
  tags: MapVaultTag[];
}

export const CORE_FEATURED_DP2_MAPS = [
  'pbcup',
  'blitz',
  'castle1',
  'shazam33',
  'midnight',
  'midnight2',
  'propaint1',
  'pbcup_sassault',
  'airtime',
  'shazam44',
  'kaos',
  'italy',
] as const;

export const VAULT_EXPANSION_DP2_MAPS = [
  'pbcup_2fort5',
  'badlands',
  'siegecastle',
  'freedom',
  'ub_cliff',
  'madness',
  'mirage',
  'fort20',
  'moonlit',
  'icewar',
  'ub_4cliff',
  'psychotic',
  'wararena',
  'psychosity',
  'paintballmadness',
  'fortress',
  'encounter',
  'totus',
  'pbcup_gladiator',
  'hillside',
  'icecap',
  'kalcastle',
  'dsc',
  'warhouse',
  'sandtrap',
] as const;

export const FEATURED_DP2_MAPS: readonly string[] = [
  ...CORE_FEATURED_DP2_MAPS,
  ...VAULT_EXPANSION_DP2_MAPS,
];

const CURATED_MAP_TAGS: Readonly<Record<string, readonly MapVaultTag[]>> = Object.freeze({
  // Core 12 featured tournament maps (exact top-12 order preserved)
  pbcup: ['speedball', 'classic'],
  blitz: ['speedball', 'classic'],
  castle1: ['castle', 'classic'],
  shazam33: ['speedball', 'classic'],
  midnight: ['speedball', 'night', 'classic'],
  midnight2: ['speedball', 'night', 'classic'],
  propaint1: ['speedball', 'classic'],
  pbcup_sassault: ['speedball', 'classic'],
  airtime: ['speedball', 'classic'],
  shazam44: ['speedball', '4-team', 'classic'],
  kaos: ['4-team', 'indoor', 'classic'],
  italy: ['castle', 'classic'],
  // Audited 25-map Classic DP2 Vault expansion (100% static + nav + 64Hz soak clean)
  pbcup_2fort5: ['speedball', 'castle', 'classic'],
  badlands: ['woods', 'classic'],
  siegecastle: ['castle', 'classic'],
  freedom: ['speedball', 'woods', 'classic'],
  ub_cliff: ['speedball', 'woods', 'classic'],
  madness: ['speedball', '4-team', 'indoor', 'classic'],
  mirage: ['speedball', 'woods', '4-team', 'classic'],
  fort20: ['castle', 'classic'],
  moonlit: ['woods', 'night', 'classic'],
  icewar: ['indoor', 'classic'],
  ub_4cliff: ['speedball', 'woods', '4-team', 'classic'],
  psychotic: ['speedball', '4-team', 'classic'],
  wararena: ['speedball', 'woods'],
  psychosity: ['4-team', 'classic'],
  paintballmadness: ['speedball', 'woods', 'classic'],
  fortress: ['castle', 'classic'],
  encounter: ['woods', 'night'],
  totus: ['indoor'],
  pbcup_gladiator: ['speedball', 'castle', 'classic'],
  hillside: ['speedball', 'woods', 'classic'],
  icecap: ['woods', 'classic'],
  kalcastle: ['castle', 'classic'],
  dsc: ['woods', 'night'],
  warhouse: ['indoor', 'classic'],
  sandtrap: ['woods', 'classic'],
  // Standalone zero-asset fallback
  builtin_speedball: ['speedball', 'classic'],
});

const NIGHT_TAG_RE = /(?:night|midnight|moon|dark|twilight|lunar|eclipse|neon|starry|shadow)/i;
const CASTLE_TAG_RE = /(?:castle|fort|siege|citadel|keep|ruins|rome|italy|temple|medieval|palace|tower)/i;
const WOODS_TAG_RE =
  /(?:wood|forest|jungle|creek|canyon|valley|swamp|island|caribbean|beach|alpine|camp|outpost|ridge|river|trail|pine|hill|wild|desert|sand|oasis|arctic|snow)/i;
const INDOOR_TAG_RE =
  /(?:indoor|warehouse|factory|concrete|bunker|depot|hangar|metro|subway|lab|office|gym|mall|cargo|container|mill|tunnel|sewer|station|hall|vault|kaos|basement|garage)/i;
const SPEEDBALL_TAG_RE =
  /(?:speed|pbcup|airball|xball|hyper|blitz|shazam|propaint|airtime|supair|nppl|psp|tourney|ub_|arena)/i;

/**
 * Resolves clean, canonical `MapVaultTag[]` filter tags for any DP2/builtin map.
 * Combines curated tournament tags with live BSP metadata (`activeTeamCount`, sky, title, texture cues).
 */
export function inferMapVaultTags(
  map: Pick<BspMapData, 'name' | 'title' | 'sky' | 'activeTeamCount' | 'faces'>,
  resolvedSky?: string,
): MapVaultTag[] {
  const key = map.name.toLowerCase();
  const out = new Set<MapVaultTag>();

  const curated = CURATED_MAP_TAGS[key];
  if (curated) {
    for (const tag of curated) out.add(tag);
  }

  if (map.activeTeamCount === 4) {
    out.add('4-team');
  }

  if (!curated) {
    const label = `${map.name} ${map.title ?? ''}`;
    const skyText = `${resolvedSky ?? ''} ${map.sky ?? ''}`;
    if (NIGHT_TAG_RE.test(label) || NIGHT_TAG_RE.test(skyText)) out.add('night');
    if (CASTLE_TAG_RE.test(label)) out.add('castle');
    if (WOODS_TAG_RE.test(label)) out.add('woods');
    if (INDOOR_TAG_RE.test(label)) out.add('indoor');
    if (SPEEDBALL_TAG_RE.test(label)) out.add('speedball');

    // Light texture-name fallback if title/name didn't reveal biome yet
    if (out.size === 0 || (out.size === 1 && out.has('4-team'))) {
      let woodHits = 0;
      let castleHits = 0;
      let indoorHits = 0;
      let speedHits = 0;
      let skyHits = 0;
      const seenTex = new Set<string>();
      for (let i = 0; i < map.faces.length; i++) {
        const tex = map.faces[i].texture.toLowerCase();
        if (seenTex.has(tex)) continue;
        seenTex.add(tex);
        if (tex.includes('sky')) skyHits++;
        if (/(?:grass|dirt|bark|tree|leaf|foliage|sand|snow|rock|mud|pine|wood)/.test(tex)) woodHits++;
        if (/(?:castle|brick|cobble|stone|medieval|arch|marble)/.test(tex)) castleHits++;
        if (/(?:concrete|metal|crate|tile|vent|ceil|steel|girder|warehouse)/.test(tex)) indoorHits++;
        if (/(?:bunker|airball|inflatable|turf|supair|xball|pbcup)/.test(tex)) speedHits++;
      }
      if (speedHits >= 2) out.add('speedball');
      if (castleHits >= 3) out.add('castle');
      if (woodHits >= 3 && skyHits > 0) out.add('woods');
      if (indoorHits >= 4 && skyHits === 0) out.add('indoor');
    }

    out.add('classic');
  }

  if (out.size === 0) out.add('classic');
  return MAP_VAULT_TAGS.filter((tag) => out.has(tag));
}

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(MODULE_DIR, '../../..');

const DEFAULT_PBALL_CANDIDATES = [
  process.env.DP3_PBALL_DIR,
  path.resolve(REPO_ROOT, '../DP3/DP3-RTX-main/Q2RTX/pball'),
  path.resolve(REPO_ROOT, '../DP3/digitalpaintball/paintball2/pball'),
  path.resolve(process.cwd(), '../DP3/DP3-RTX-main/Q2RTX/pball'),
  path.resolve(process.cwd(), '../DP3/digitalpaintball/paintball2/pball'),
  path.resolve(REPO_ROOT, '../pball'),
  '/data/pball',
].filter((v): v is string => Boolean(v));

const SKY_FACES = ['rt', 'lf', 'up', 'dn', 'ft', 'bk'];
const SKY_FORMATS = ['.tga', '.jpg', '.png'] as const;

const SAFE_DEMO_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.(dm2|dp3demo)$/i;
const SAFE_PLAYERS_ASSET_RE =
  /^players\/[A-Za-z0-9._/-]+\.(iqm|md3|md2|png|jpg|jpeg|tga|pcx|webp|wav|ogg|skin)$/i;
const SAFE_MODELS_ASSET_RE =
  /^models\/[A-Za-z0-9._/-]+\.(md3|md2|iqm|skm|skp|png|jpg|jpeg|tga|pcx|webp)$/i;
const SAFE_DEMO_ASSET_RE = /^demos\/[A-Za-z0-9][A-Za-z0-9._-]*\.(dm2|dp3demo)$/i;
export const SAFE_WORLD_SOUND_ASSET_RE = /^sound\/world\/[A-Za-z0-9][A-Za-z0-9._-]*\.wav$/i;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const ENCODED_ESCAPE_RE = /%[0-9a-f]{2}/i;
const REEL_PREFIX_RE = /^reel(\d+)/i;

const DEMO_TOKEN_DISPLAY: Record<string, string> = {
  dop: 'dOp',
  er33t: 'eR33t',
  vs: 'vs',
  dp3: 'DP3',
  dp2: 'DP2',
  pbcup: 'PBCUP',
  ctf: 'CTF',
  elim: 'Elim',
};

function formatDemoToken(token: string): string {
  const lower = token.toLowerCase();
  if (DEMO_TOKEN_DISPLAY[lower]) return DEMO_TOKEN_DISPLAY[lower];
  if (/^m\d+$/i.test(token)) return token.toUpperCase();
  if (/^\d/.test(token)) return token;
  return token.charAt(0).toUpperCase() + token.slice(1);
}

/**
 * Formats a `.dm2` / `.dp3demo` filename into a clean UI display label while preserving
 * exact `id` and `filename` (e.g. `reel1_dop_vs_er33t_m1.dm2` -> `Reel 1: dOp vs eR33t (M1)`).
 */
export function formatDemoDisplayName(filename: string): string {
  if (typeof filename !== 'string' || !filename) return '';
  const ext = path.extname(filename);
  const stem = ext ? filename.slice(0, -ext.length) : filename;

  const reelMatch = stem.match(/^reel(\d+)[_-](.+)$/i);
  if (reelMatch) {
    const num = Number(reelMatch[1]);
    let rest = reelMatch[2];
    let matchSuffix = '';
    const mTag = rest.match(/[_-]m(\d+)$/i);
    if (mTag) {
      matchSuffix = ` (M${mTag[1]})`;
      rest = rest.slice(0, -mTag[0].length);
    }
    const body = rest
      .split(/[_]+/)
      .filter(Boolean)
      .map(formatDemoToken)
      .join(' ');
    return `Reel ${num}: ${body}${matchSuffix}`.trim();
  }

  return stem
    .split(/[_]+/)
    .filter(Boolean)
    .map(formatDemoToken)
    .join(' ');
}

function compareDemoFilenames(a: string, b: string): number {
  const ma = a.match(REEL_PREFIX_RE);
  const mb = b.match(REEL_PREFIX_RE);
  if (ma && mb) {
    const diff = Number(ma[1]) - Number(mb[1]);
    if (diff !== 0) return diff;
    return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
  }
  if (ma) return -1;
  if (mb) return 1;
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

export interface DemoCatalogEntry {
  id: string;
  filename: string;
  name: string;
  mapName?: string;
  mode?: string;
  sizeBytes: number;
  modifiedIso: string;
  format: 'dm2' | 'dp3demo';
  url: string;
}

/**
 * Peeks the first 8 KB of a Protocol-34 `.dm2` or `DP3D` `.dp3demo` file for a fast
 * map name hint without buffering multi-megabyte replays during catalog listing.
 */
function peekDemoMapHint(filePath: string, format: 'dm2' | 'dp3demo'): string | undefined {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(8192);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead <= 0) return undefined;
    const head = buf.subarray(0, bytesRead);

    if (format === 'dp3demo') {
      // DP3D binary demo header: [4B magic "DP3D"][4B version][4B jsonLen][utf8 JSON]
      if (bytesRead >= 12 && head.subarray(0, 4).toString('ascii') === 'DP3D') {
        const jsonLen = head.readUInt32LE(8);
        if (jsonLen > 0 && 12 + jsonLen <= bytesRead) {
          const parsed = JSON.parse(head.subarray(12, 12 + jsonLen).toString('utf8')) as { mapName?: unknown };
          if (typeof parsed.mapName === 'string' && /^[A-Za-z0-9_-]+$/.test(parsed.mapName)) {
            return parsed.mapName.toLowerCase();
          }
        }
      }
      return undefined;
    }

    const ascii = head.toString('latin1');
    const bspMatch = ascii.match(/maps\/([A-Za-z0-9_-]+)\.bsp/i);
    if (bspMatch?.[1]) return bspMatch[1].toLowerCase();
    return undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors on read-only peek
      }
    }
  }
}

// The look files reference packs with "if ... then exec dp3sky_*.cfg".
// Read only the pack name. Never execute commands or serve root config files.
export function resolveSky(root: string, name: string, bspSky: string, look: string) {
  const inline = parseLookCfg(look).sky;
  const pack = look.replace(/\/\/.*$/gm, '').match(/\bexec\s+"?(dp3sky_[a-z0-9_]+)\.cfg"?(?=\s|$)/i)?.[1];
  for (const sky of [inline, pack, `dp3sky_${name}_a`, bspSky]) {
    if (!sky || !/^[\w-]+$/.test(sky)) continue;
    for (const ext of SKY_FORMATS) {
      if (SKY_FACES.every(face => fs.existsSync(path.join(root, 'env', sky + face + ext)))) {
        return { sky, ext };
      }
    }
  }
  return { sky: 'dusk', ext: null };
}

// Include only retail fallback files referenced by this map. Preserve the
// renderer's priority for cutout PNGs and authored PBR materials.
function retailTextures(root: string, map: BspMapData): string[] {
  const files: string[] = [];
  const names = new Set(map.faces.map(face => face.texture.replace(/\\/g, '/').toLowerCase()));
  for (const name of names) {
    if (!/^[\w+/-]+$/.test(name)) continue;
    for (const ext of ['.jpg', '.png', '.tga', '.wal']) {
      const file = name + ext;
      if (fs.existsSync(path.join(root, 'textures', file))) files.push(file);
    }
  }
  return files;
}

export class MapRepository {
  readonly pballDir: string | null;
  private readonly cache = new Map<string, BspMapData>();
  private catalogCache: VaultMapCatalogEntry[] | null = null;
  private worldSoundsCache: string[] | null = null;

  constructor(explicitDir?: string) {
    const candidates = explicitDir ? [explicitDir, ...DEFAULT_PBALL_CANDIDATES] : DEFAULT_PBALL_CANDIDATES;
    this.pballDir = candidates.find((dir) => fs.existsSync(path.join(dir, 'maps'))) ?? null;
  }

  getDefaultMapName(): string {
    if (this.pballDir && fs.existsSync(path.join(this.pballDir, 'maps', 'pbcup.bsp'))) {
      return 'pbcup';
    }
    return 'builtin_speedball';
  }

  getMap(mapName: string): BspMapData {
    const safeName = typeof mapName === 'string' ? mapName.replace(/[^a-zA-Z0-9_\-]/g, '') : '';
    const resolvedKey = !safeName || safeName === 'builtin_speedball' || !this.pballDir ? 'builtin_speedball' : safeName;
    const cached = this.cache.get(resolvedKey);
    if (cached) return cached;

    if (resolvedKey === 'builtin_speedball' || !this.pballDir) {
      const built = buildBuiltinSpeedballMap();
      this.cache.set('builtin_speedball', built);
      return built;
    }

    const bspPath = path.join(this.pballDir, 'maps', `${resolvedKey}.bsp`);
    if (!fs.existsSync(bspPath)) {
      const existingBuiltin = this.cache.get('builtin_speedball');
      if (existingBuiltin) return existingBuiltin;
      const built = buildBuiltinSpeedballMap();
      this.cache.set('builtin_speedball', built);
      return built;
    }

    try {
      const bytes = new Uint8Array(fs.readFileSync(bspPath));
      const entPath = this.entityOverlay(resolvedKey);
      const entText = entPath ? fs.readFileSync(entPath, 'latin1') : undefined;

      const parsed = parseBsp(bytes, resolvedKey, entText);
      this.cache.set(resolvedKey, parsed);
      return parsed;
    } catch {
      const existingBuiltin = this.cache.get('builtin_speedball');
      if (existingBuiltin) return existingBuiltin;
      const built = buildBuiltinSpeedballMap();
      this.cache.set('builtin_speedball', built);
      return built;
    }
  }

  private entityOverlay(name: string): string | null {
    // Never apply the held-back castle1 overlay.
    return name === 'castle1' ? null : this.resolveSafeAssetPath(`maps/ent/${name}.ent`);
  }

  listCatalog(): VaultMapCatalogEntry[] {
    if (this.catalogCache) return this.catalogCache;
    const entries: VaultMapCatalogEntry[] = [];

    if (this.pballDir) {
      for (const name of FEATURED_DP2_MAPS) {
        const bspPath = path.join(this.pballDir, 'maps', `${name}.bsp`);
        if (!fs.existsSync(bspPath)) continue;
        try {
          const map = this.getMap(name);
          const hasRemasteredMat = fs.existsSync(path.join(this.pballDir, 'maps', `${name}.mat`));
          const lookPath = path.join(this.pballDir, 'maps', `${name}.look.cfg`);
          const look = fs.existsSync(lookPath) ? fs.readFileSync(lookPath, 'utf8') : '';
          const { sky, ext } = resolveSky(this.pballDir, name, map.sky, look);
          const tags = inferMapVaultTags(map, sky);
          entries.push({
            name: map.name,
            title: map.title,
            source: 'bsp',
            gamemodeHint: map.gamemodeHint,
            teamColors: map.teamColors,
            ...(map.activeTeamCount ? { activeTeamCount: map.activeTeamCount } : {}),
            hasRemasteredMat,
            recommendedSky: sky,
            tags,
            assets: {
              globalMaterials: !!this.resolveSafeAssetPath('materials/pball.mat'),
              entityOverlay: !!this.entityOverlay(name),
              skyExtension: ext,
              retailTextures: retailTextures(this.pballDir, map),
            },
          });
        } catch {
          // Skip unreadable BSP cleanly
        }
      }
    }

    const builtin = this.getMap('builtin_speedball');
    entries.push({
      name: builtin.name,
      title: builtin.title,
      source: 'builtin',
      gamemodeHint: builtin.gamemodeHint,
      teamColors: builtin.teamColors,
      activeTeamCount: builtin.activeTeamCount ?? 2,
      hasRemasteredMat: false,
      recommendedSky: 'dusk',
      tags: inferMapVaultTags(builtin, 'dusk'),
    });

    this.catalogCache = entries;
    return entries;
  }

  /**
   * Lists mounted classic `.dm2` / `.dp3demo` replays under `pball/demos/`.
   * Returns `[]` cleanly when unmounted or when no valid demos exist.
   */
  listDemos(): DemoCatalogEntry[] {
    if (!this.pballDir) return [];
    const demosDir = path.join(this.pballDir, 'demos');
    if (!fs.existsSync(demosDir)) return [];

    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(demosDir, { withFileTypes: true });
    } catch {
      return [];
    }

    const entries: DemoCatalogEntry[] = [];
    for (const d of dirents) {
      if (!d.isFile()) continue;
      const filename = d.name;
      if (!SAFE_DEMO_FILENAME_RE.test(filename)) continue;

      const full = this.resolveDemoPath(filename);
      if (!full) continue;

      let st: fs.Stats;
      try {
        st = fs.statSync(full);
      } catch {
        continue;
      }
      if (!st.isFile() || st.size <= 0) continue;

      const ext = path.extname(filename).toLowerCase();
      const format: 'dm2' | 'dp3demo' = ext === '.dp3demo' ? 'dp3demo' : 'dm2';
      const name = formatDemoDisplayName(filename);
      const mapName = peekDemoMapHint(full, format);

      entries.push({
        id: filename,
        filename,
        name,
        ...(mapName ? { mapName } : {}),
        sizeBytes: st.size,
        modifiedIso: st.mtime.toISOString(),
        format,
        url: `/assets/pball/demos/${encodeURIComponent(filename)}`,
      });
    }

    entries.sort((a, b) => compareDemoFilenames(a.filename, b.filename));
    return entries;
  }

  /**
   * Strictly resolves a single-segment `.dm2` / `.dp3demo` filename under `pball/demos/`.
   * Blocks path separators, traversal (`..`), double-encoded escapes, control chars,
   * drive prefixes/colons, trailing dots/spaces, dotfiles (`.democache`), and non-demo extensions.
   */
  resolveDemoPath(filename: string): string | null {
    if (!filename || typeof filename !== 'string') return null;
    if (
      filename !== filename.trim() ||
      CONTROL_CHAR_RE.test(filename) ||
      filename.includes('/') ||
      filename.includes('\\') ||
      filename.includes('..') ||
      filename.includes(':') ||
      filename.includes('%') ||
      filename.endsWith('.')
    ) {
      return null;
    }
    if (!SAFE_DEMO_FILENAME_RE.test(filename)) return null;
    return this.resolveSafeAssetPath(`demos/${filename}`);
  }

  /**
   * Strictly resolves an ambient map sound `.wav` under `pball/sound/world/`.
   * Accepts `'cricket.wav'`, `'world/cricket.wav'`, or `'sound/world/cricket.wav'`;
   * rejects traversal (`..`), double-encoded escapes, control chars, drive prefixes/colons,
   * backslashes, trailing dots/spaces, subdirs, dotfiles, non-world paths, and non-`.wav` extensions.
   */
  resolveWorldSoundPath(fileOrRel: string): string | null {
    if (!fileOrRel || typeof fileOrRel !== 'string') return null;
    if (
      fileOrRel !== fileOrRel.trim() ||
      CONTROL_CHAR_RE.test(fileOrRel) ||
      fileOrRel.includes('..') ||
      fileOrRel.includes('\\') ||
      fileOrRel.includes(':') ||
      fileOrRel.includes('%') ||
      fileOrRel.endsWith('.')
    ) {
      return null;
    }
    const stripped = fileOrRel.replace(/^\/+/, '');
    if (!stripped) return null;
    let rel: string;
    if (/^sound\/world\//i.test(stripped)) {
      rel = `sound/world/${stripped.slice('sound/world/'.length)}`;
    } else if (/^world\//i.test(stripped)) {
      rel = `sound/world/${stripped.slice('world/'.length)}`;
    } else if (!stripped.includes('/')) {
      rel = `sound/world/${stripped}`;
    } else {
      return null;
    }
    if (!SAFE_WORLD_SOUND_ASSET_RE.test(rel)) return null;
    return this.resolveSafeAssetPath(rel);
  }

  /**
   * Lists mounted ambient `.wav` filenames under `pball/sound/world/` in natural sorted order.
   * Cached per `MapRepository` instance (returns a defensive shallow copy so callers cannot mutate cache)
   * and returns `[]` cleanly when unmounted or when `sound/world/` is absent.
   */
  listAvailableWorldSounds(): string[] {
    if (this.worldSoundsCache) return this.worldSoundsCache.slice();
    if (!this.pballDir) return [];
    const worldDir = path.join(this.pballDir, 'sound', 'world');
    if (!fs.existsSync(worldDir)) {
      this.worldSoundsCache = [];
      return [];
    }

    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(worldDir, { withFileTypes: true });
    } catch {
      return [];
    }

    const files: string[] = [];
    for (const d of dirents) {
      if (!d.isFile()) continue;
      if (!SAFE_WORLD_SOUND_ASSET_RE.test(`sound/world/${d.name}`)) continue;
      files.push(d.name);
    }

    files.sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
    this.worldSoundsCache = files;
    return files.slice();
  }

  resolveSafeAssetPath(relUrlPath: string): string | null {
    if (!this.pballDir || typeof relUrlPath !== 'string') return null;
    if (
      !relUrlPath ||
      CONTROL_CHAR_RE.test(relUrlPath) ||
      relUrlPath.includes('\\') ||
      relUrlPath.includes(':')
    ) {
      return null;
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(relUrlPath).replace(/^\/+/, '');
    } catch {
      return null;
    }
    if (
      !decoded ||
      CONTROL_CHAR_RE.test(decoded) ||
      ENCODED_ESCAPE_RE.test(decoded) ||
      decoded.includes('..') ||
      decoded.includes('\\') ||
      decoded.includes(':') ||
      decoded.includes('%')
    ) {
      return null;
    }
    const segments = decoded.split('/');
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (seg.length === 0 || seg.startsWith('.') || seg.endsWith('.') || seg !== seg.trim()) {
        return null;
      }
    }

    // Strict read-only allowlist:
    // - Ambient world sounds (`sound/world/*.wav` — strictly single-segment WAV via SAFE_WORLD_SOUND_ASSET_RE)
    // - Core BSP/map/material/texture/sky/combat-audio roots (preserves maps/*.look.cfg & ent overlays)
    // - Player kits & IQM skeletal models (`players/male/*.iqm`, textures, sounds — blocks .cfg/.bak/.disabled)
    // - Weapons (`models/weapons/{v_*,g_*}/*.{md3,md2,png,jpg,tga}`) & items (`models/items/**/*`)
    // - Single-segment `.dm2`/`.dp3demo` replays under `demos/` (zero `.cfg`/`.mvd2`/dotfile/subdir leaks)
    // - Flat normal-map overrides (`overrides/*_n.tga`)
    const isWorldSoundRequest = /^sound\/world\//i.test(decoded);
    const allowed = isWorldSoundRequest
      ? SAFE_WORLD_SOUND_ASSET_RE.test(decoded)
      : /^(maps|textures|materials|env|sound)\//i.test(decoded) ||
        SAFE_PLAYERS_ASSET_RE.test(decoded) ||
        SAFE_MODELS_ASSET_RE.test(decoded) ||
        SAFE_DEMO_ASSET_RE.test(decoded) ||
        /^overrides\/[\w-]+_n\.tga$/i.test(decoded);

    if (!allowed) return null;

    const full = path.resolve(this.pballDir, decoded);
    const root = path.resolve(this.pballDir);
    const rootWithSep = root.endsWith(path.sep) ? root : root + path.sep;
    if (!full.startsWith(rootWithSep)) return null;
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return null;
    return full;
  }
}
