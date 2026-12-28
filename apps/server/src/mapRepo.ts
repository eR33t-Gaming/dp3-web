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

const FEATURED_DP2_MAPS = [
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
];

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
  private catalogCache: MapCatalogEntry[] | null = null;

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
    const safeName = mapName.replace(/[^a-zA-Z0-9_\-]/g, '');
    const cached = this.cache.get(safeName);
    if (cached) return cached;

    if (safeName === 'builtin_speedball' || !this.pballDir) {
      const built = buildBuiltinSpeedballMap();
      this.cache.set('builtin_speedball', built);
      return built;
    }

    const bspPath = path.join(this.pballDir, 'maps', `${safeName}.bsp`);
    if (!fs.existsSync(bspPath)) {
      const built = buildBuiltinSpeedballMap();
      this.cache.set('builtin_speedball', built);
      return built;
    }

    const bytes = new Uint8Array(fs.readFileSync(bspPath));
    const entPath = this.entityOverlay(safeName);
    const entText = entPath ? fs.readFileSync(entPath, 'latin1') : undefined;

    const parsed = parseBsp(bytes, safeName, entText);
    this.cache.set(safeName, parsed);
    return parsed;
  }

  private entityOverlay(name: string): string | null {
    // Never apply the held-back castle1 overlay.
    return name === 'castle1' ? null : this.resolveSafeAssetPath(`maps/ent/${name}.ent`);
  }

  listCatalog(): MapCatalogEntry[] {
    if (this.catalogCache) return this.catalogCache;
    const entries: MapCatalogEntry[] = [];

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
          entries.push({
            name: map.name,
            title: map.title,
            source: 'bsp',
            gamemodeHint: map.gamemodeHint,
            teamColors: map.teamColors,
            ...(map.activeTeamCount ? { activeTeamCount: map.activeTeamCount } : {}),
            hasRemasteredMat,
            recommendedSky: sky,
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
   * Blocks path separators, traversal (`..`), dotfiles (`.democache`), and non-demo extensions.
   */
  resolveDemoPath(filename: string): string | null {
    if (!filename || typeof filename !== 'string') return null;
    if (filename.includes('/') || filename.includes('\\') || filename.includes('..') || filename.includes('\0')) {
      return null;
    }
    if (!SAFE_DEMO_FILENAME_RE.test(filename)) return null;
    return this.resolveSafeAssetPath(`demos/${filename}`);
  }

  resolveSafeAssetPath(relUrlPath: string): string | null {
    if (!this.pballDir || typeof relUrlPath !== 'string') return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(relUrlPath).replace(/^\/+/, '');
    } catch {
      return null;
    }
    if (!decoded || decoded.includes('..') || decoded.includes('\\') || decoded.includes('\0')) return null;
    if (decoded.split('/').some((seg) => seg.length === 0 || seg.startsWith('.'))) return null;

    // Strict read-only allowlist:
    // - Core BSP/map/material/texture/sky/audio roots (preserves maps/*.look.cfg & ent overlays)
    // - Player kits & IQM skeletal models (`players/male/*.iqm`, textures, sounds — blocks .cfg/.bak/.disabled)
    // - Weapons (`models/weapons/{v_*,g_*}/*.{md3,md2,png,jpg,tga}`) & items (`models/items/**/*`)
    // - Single-segment `.dm2`/`.dp3demo` replays under `demos/` (zero `.cfg`/`.mvd2`/dotfile/subdir leaks)
    // - Flat normal-map overrides (`overrides/*_n.tga`)
    const allowed =
      /^(maps|textures|materials|env|sound)\//i.test(decoded) ||
      SAFE_PLAYERS_ASSET_RE.test(decoded) ||
      SAFE_MODELS_ASSET_RE.test(decoded) ||
      SAFE_DEMO_ASSET_RE.test(decoded) ||
      /^overrides\/[\w-]+_n\.tga$/i.test(decoded);

    if (!allowed) return null;

    const full = path.resolve(this.pballDir, decoded);
    const root = path.resolve(this.pballDir);
    if (!full.startsWith(root + path.sep)) return null;
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return null;
    return full;
  }
}
