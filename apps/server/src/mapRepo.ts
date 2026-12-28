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
      hasRemasteredMat: false,
      recommendedSky: 'dusk',
    });

    this.catalogCache = entries;
    return entries;
  }

  resolveSafeAssetPath(relUrlPath: string): string | null {
    if (!this.pballDir) return null;
    const decoded = decodeURIComponent(relUrlPath).replace(/^\/+/, '');
    if (decoded.includes('..') || decoded.includes('\\')) return null;
    // Only the flat normal-map files referenced by materials and water are public under overrides.
    if (!/^(maps|textures|materials|env|sound|players|models)\//i.test(decoded) &&
        !/^overrides\/[\w-]+_n\.tga$/i.test(decoded)) return null;
    const full = path.resolve(this.pballDir, decoded);
    const root = path.resolve(this.pballDir);
    if (!full.startsWith(root + path.sep)) return null;
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return null;
    return full;
  }
}
