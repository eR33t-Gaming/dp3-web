import fs from 'node:fs';
import path from 'node:path';
import { sanitizeWindowsPath } from './sanitize.js';
import type { PballCandidateProbe, PballDiscoveryResult } from './types.js';

export const STANDARD_WINDOWS_PBALL_PATHS: readonly string[] = Object.freeze([
  'C:\\Paintball2\\pball',
  'C:\\Games\\Paintball2\\pball',
  'C:\\Program Files (x86)\\Paintball2\\pball',
  'C:\\Users\\mrhed\\Sandbox\\DP3\\DP3-RTX-main\\Q2RTX\\pball',
]);

export const KEY_FEATURED_MAPS: readonly string[] = Object.freeze([
  'pbcup',
  'blitz',
  'castle1',
  'airtime',
  'propaint1',
  'propaint2',
  'shazam33',
  'midnight',
]);

const OPTIONAL_ASSET_SUBDIRS = ['textures', 'sound', 'models', 'players', 'env'] as const;

export interface ReadOnlyFsProbe {
  statSync(targetPath: string): { isDirectory(): boolean; isFile(): boolean };
  readdirSync(targetPath: string): string[];
  accessReadSync(targetPath: string): void;
}

const DEFAULT_READ_ONLY_FS: ReadOnlyFsProbe = {
  statSync: (targetPath) => fs.statSync(targetPath),
  readdirSync: (targetPath) => fs.readdirSync(targetPath),
  accessReadSync: (targetPath) => fs.accessSync(targetPath, fs.constants.R_OK),
};

export interface PballDiscoveryOptions {
  explicitDir?: string;
  env?: Record<string, string | undefined>;
  repoRoot?: string;
  standardPaths?: readonly string[];
  fsProbe?: ReadOnlyFsProbe;
}

/**
 * Strictly read-only validation of a single candidate `pball/` directory.
 * Uses only stat/access/readdir; never creates, copies, or modifies any retail asset.
 */
export function probePballDirectoryReadOnly(
  candidatePath: string,
  source: PballCandidateProbe['source'],
  fsProbe: ReadOnlyFsProbe = DEFAULT_READ_ONLY_FS,
): PballCandidateProbe {
  const normalized = sanitizeWindowsPath(candidatePath, 'pball directory');
  const base: PballCandidateProbe = {
    path: normalized,
    source,
    exists: false,
    isDirectory: false,
    readable: false,
    mapsDirExists: false,
    bspCount: 0,
    featuredMaps: [],
    assetDirs: [],
    valid: false,
  };

  try {
    const stat = fsProbe.statSync(normalized);
    base.exists = true;
    base.isDirectory = stat.isDirectory();
  } catch {
    base.reason = 'Directory does not exist';
    return base;
  }

  if (!base.isDirectory) {
    base.reason = 'Path is not a directory';
    return base;
  }

  try {
    fsProbe.accessReadSync(normalized);
    base.readable = true;
  } catch {
    base.reason = 'Directory is not readable';
    return base;
  }

  const mapsDir = path.join(normalized, 'maps');
  let mapEntries: string[] = [];
  try {
    const mapsStat = fsProbe.statSync(mapsDir);
    if (mapsStat.isDirectory()) {
      base.mapsDirExists = true;
      mapEntries = fsProbe.readdirSync(mapsDir);
    }
  } catch {
    base.mapsDirExists = false;
  }

  if (!base.mapsDirExists) {
    base.reason = 'Missing maps/ subdirectory';
    return base;
  }

  const mapNameSet = new Set<string>();
  let bspCount = 0;
  for (const entry of mapEntries) {
    if (!entry.toLowerCase().endsWith('.bsp')) continue;
    const fullBspPath = path.join(mapsDir, entry);
    try {
      if (fsProbe.statSync(fullBspPath).isFile()) {
        bspCount++;
        mapNameSet.add(entry.slice(0, -4).toLowerCase());
      }
    } catch {
      // Ignore unreadable or broken map entries without mutating anything
    }
  }

  base.bspCount = bspCount;
  base.featuredMaps = KEY_FEATURED_MAPS.filter((name) => mapNameSet.has(name));

  for (const sub of OPTIONAL_ASSET_SUBDIRS) {
    try {
      if (fsProbe.statSync(path.join(normalized, sub)).isDirectory()) {
        base.assetDirs.push(sub);
      }
    } catch {
      // Optional asset folder absent
    }
  }

  if (bspCount <= 0) {
    base.reason = 'No .bsp maps found in maps/';
    return base;
  }

  base.valid = true;
  return base;
}

/**
 * Auto-detects local retail `pball/` directories in deterministic priority order,
 * strictly read-only. Never copies, mutates, or extracts any retail files.
 */
export function discoverPballMounts(options: PballDiscoveryOptions = {}): PballDiscoveryResult {
  const env = options.env ?? process.env;
  const fsProbe = options.fsProbe ?? DEFAULT_READ_ONLY_FS;
  const standardPaths = options.standardPaths ?? STANDARD_WINDOWS_PBALL_PATHS;

  const rawQueue: Array<{ path: string; source: PballCandidateProbe['source'] }> = [];

  if (options.explicitDir?.trim()) {
    rawQueue.push({ path: options.explicitDir.trim(), source: 'cli' });
  }
  if (env.DP3_PBALL_DIR?.trim()) {
    rawQueue.push({ path: env.DP3_PBALL_DIR.trim(), source: 'env' });
  }
  for (const candidate of standardPaths) {
    rawQueue.push({ path: candidate, source: 'standard' });
  }
  if (options.repoRoot) {
    rawQueue.push({
      path: path.resolve(options.repoRoot, '..', 'DP3', 'DP3-RTX-main', 'Q2RTX', 'pball'),
      source: 'repo-relative',
    });
  }

  const seen = new Set<string>();
  const candidates: PballCandidateProbe[] = [];

  for (const item of rawQueue) {
    const normalized = sanitizeWindowsPath(item.path, 'pball candidate path');
    const dedupeKey = normalized.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    candidates.push(probePballDirectoryReadOnly(normalized, item.source, fsProbe));
  }

  const selected = candidates.find((c) => c.valid) ?? null;

  return {
    readOnly: true,
    selected,
    fallbackMode: selected ? null : 'builtin_speedball',
    candidates,
  };
}
