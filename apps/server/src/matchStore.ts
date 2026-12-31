import fs from 'node:fs';
import path from 'node:path';
import type { MatchSummaryRecord } from './matchAnalytics.js';

/** Default bounded FIFO capacity for persisted completed match history. */
export const MAX_PERSISTED_MATCHES = 100;

/** Default filename inside a configured DP3 data directory. */
export const MATCH_HISTORY_FILENAME = 'match-history.json';

export interface MatchHistoryStoreOptions {
  filePath?: string | null;
  dataDir?: string | null;
  enablePersistence?: boolean;
  maxEntries?: number;
}

export interface PersistedMatchHistoryPayload {
  version: 1;
  updatedAtMs: number;
  matches: MatchSummaryRecord[];
}

let tempWriteSeq = 0;

// Old records may have only the reserved room prefix. A missing room identity
// is not enough evidence to publish a match, even when there is no slug.
export function isPublicMatch(record: MatchSummaryRecord & { isScrim?: boolean }): boolean {
  const roomId = typeof record.roomId === 'string' ? record.roomId.trim() : '';
  return roomId.length > 0 && !/^scrim-/i.test(roomId) && !record.isScrim && record.scrimSlug == null;
}

/**
 * Resolves the on-disk persistence path for `MatchHistoryStore`, or returns `null`
 * to keep storage strictly in-memory (default for isolated unit tests).
 */
export function resolveMatchStorePath(opts?: MatchHistoryStoreOptions): string | null {
  if (typeof opts?.filePath === 'string' && opts.filePath.trim().length > 0) {
    return path.resolve(opts.filePath.trim());
  }
  if (
    opts?.filePath === null ||
    opts?.dataDir === null ||
    opts?.enablePersistence === false
  ) {
    return null;
  }
  if (typeof opts?.dataDir === 'string' && opts.dataDir.trim().length > 0) {
    return path.join(path.resolve(opts.dataDir.trim()), MATCH_HISTORY_FILENAME);
  }
  const envDataDir =
    typeof process.env.DP3_DATA_DIR === 'string' ? process.env.DP3_DATA_DIR.trim() : '';
  if (envDataDir.length > 0) {
    return path.join(path.resolve(envDataDir), MATCH_HISTORY_FILENAME);
  }
  if (opts?.enablePersistence === true) {
    return path.resolve(process.cwd(), '.data', MATCH_HISTORY_FILENAME);
  }
  return null;
}

function isValidMatchSummaryRecord(value: unknown): value is MatchSummaryRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  if (typeof rec.matchId !== 'string' || rec.matchId.trim().length === 0) return false;
  if (typeof rec.mapName !== 'string') return false;
  if (typeof rec.mode !== 'string') return false;
  if (!Array.isArray(rec.players)) return false;
  if (typeof rec.endedAtMs !== 'number' || !Number.isFinite(rec.endedAtMs)) return false;
  return true;
}

/**
 * Preserves legacy v1 records cleanly (including records missing `weaponBreakdown`
 * or missing `directHits`/`accuracyPct` on `players[].markerStats`), while dropping
 * malformed non-array `weaponBreakdown` fields safely instead of rejecting the record.
 */
function sanitizeLoadedMatchRecord(rec: MatchSummaryRecord): MatchSummaryRecord {
  const rawBreakdown = (rec as { weaponBreakdown?: unknown }).weaponBreakdown;
  if (rawBreakdown === undefined) {
    return rec;
  }
  if (!Array.isArray(rawBreakdown)) {
    const { weaponBreakdown: _dropped, ...rest } = rec;
    return rest;
  }
  return rec;
}

/**
 * Crash-safe, FIFO-bounded persistent match history store backed by atomic
 * temp-file + rename JSON writes (or strictly in-memory when `filePath` is `null`).
 */
export class MatchHistoryStore {
  readonly maxEntries: number;
  readonly filePath: string | null;
  private storageUpdatedAtMs: number;

  // The bounded on-disk history includes private records. All reads below
  // expose only public matches, including reads used by aggregate stats.
  private readonly entries: MatchSummaryRecord[] = [];
  private readonly byId = new Map<string, MatchSummaryRecord>();

  constructor(opts?: MatchHistoryStoreOptions) {
    const rawMax = opts?.maxEntries;
    this.maxEntries =
      typeof rawMax === 'number' && Number.isFinite(rawMax) && rawMax >= 1
        ? Math.floor(rawMax)
        : MAX_PERSISTED_MATCHES;
    this.filePath = resolveMatchStorePath(opts);
    this.storageUpdatedAtMs = Date.now();
    if (this.filePath) {
      this.loadSync();
    }
  }

  // Leaderboards and stats must not reveal when a private match finished.
  get updatedAtMs(): number {
    return this.getLatest()?.endedAtMs ?? 0;
  }

  get size(): number {
    return this.entries.filter(isPublicMatch).length;
  }

  has(matchId: string): boolean {
    return this.get(matchId) !== undefined;
  }

  get(matchId: string): MatchSummaryRecord | undefined {
    const record = this.byId.get(matchId);
    return record && isPublicMatch(record) ? record : undefined;
  }

  getLatest(): MatchSummaryRecord | undefined {
    return this.entries.find(isPublicMatch);
  }

  /** Filter before limiting so a newer scrim cannot hide a public result. */
  list(limit?: number): MatchSummaryRecord[] {
    const visible = this.entries.filter(isPublicMatch);
    return typeof limit === 'number' && Number.isFinite(limit)
      ? visible.slice(0, Math.max(0, Math.floor(limit)))
      : visible;
  }

  /**
   * Inserts a completed match newest-first (or updates an existing `matchId` in-place
   * without inflating size), enforces the FIFO `maxEntries` cap, and atomically persists
   * to disk when `filePath` is configured.
   */
  push(summary: MatchSummaryRecord): void {
    if (!isValidMatchSummaryRecord(summary)) {
      return;
    }

    if (this.byId.has(summary.matchId)) {
      const idx = this.entries.findIndex((e) => e.matchId === summary.matchId);
      if (idx >= 0) {
        this.entries[idx] = summary;
      } else {
        this.entries.unshift(summary);
      }
      this.byId.set(summary.matchId, summary);
    } else {
      this.entries.unshift(summary);
      this.byId.set(summary.matchId, summary);
      while (this.entries.length > this.maxEntries) {
        const evicted = this.entries.pop();
        if (evicted) {
          this.byId.delete(evicted.matchId);
        }
      }
    }

    this.storageUpdatedAtMs = Date.now();
    if (this.filePath) {
      this.saveSync();
    }
  }

  clear(): void {
    this.entries.length = 0;
    this.byId.clear();
    this.storageUpdatedAtMs = Date.now();
    if (this.filePath) {
      this.saveSync();
    }
  }

  /**
   * Loads persisted match history from disk when `filePath` is non-null.
   * Recovers cleanly with empty history on missing, empty, truncated, corrupt,
   * or invalid-shape files — never throws.
   */
  loadSync(): number {
    this.entries.length = 0;
    this.byId.clear();
    if (!this.filePath) return 0;

    if (!fs.existsSync(this.filePath)) {
      return 0;
    }

    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      if (raw.trim().length === 0) {
        console.warn('[DP3][MatchHistoryStore]', 'Empty history file; starting with empty history.');
        return 0;
      }

      const parsed: unknown = JSON.parse(raw);
      let rawMatches: unknown[];
      let parsedUpdatedAtMs: number | null = null;

      if (Array.isArray(parsed)) {
        rawMatches = parsed;
      } else if (
        parsed &&
        typeof parsed === 'object' &&
        Array.isArray((parsed as Record<string, unknown>).matches)
      ) {
        const obj = parsed as Record<string, unknown>;
        rawMatches = obj.matches as unknown[];
        if (typeof obj.updatedAtMs === 'number' && Number.isFinite(obj.updatedAtMs)) {
          parsedUpdatedAtMs = obj.updatedAtMs;
        }
      } else {
        console.warn(
          '[DP3][MatchHistoryStore]',
          'Invalid history JSON shape; starting with empty history.',
        );
        return 0;
      }

      const deduped = new Map<string, { rec: MatchSummaryRecord; idx: number }>();
      for (let i = 0; i < rawMatches.length; i++) {
        const item = rawMatches[i];
        if (!isValidMatchSummaryRecord(item)) continue;
        const sanitized = sanitizeLoadedMatchRecord(item);
        const existing = deduped.get(sanitized.matchId);
        if (!existing || sanitized.endedAtMs > existing.rec.endedAtMs) {
          deduped.set(sanitized.matchId, { rec: sanitized, idx: i });
        }
      }

      const ordered = Array.from(deduped.values())
        .sort((a, b) => {
          if (b.rec.endedAtMs !== a.rec.endedAtMs) {
            return b.rec.endedAtMs - a.rec.endedAtMs;
          }
          return a.idx - b.idx;
        })
        .slice(0, this.maxEntries);

      for (let i = 0; i < ordered.length; i++) {
        const rec = ordered[i].rec;
        this.entries.push(rec);
        this.byId.set(rec.matchId, rec);
      }

      if (parsedUpdatedAtMs !== null) {
        this.storageUpdatedAtMs = parsedUpdatedAtMs;
      } else if (this.entries.length > 0) {
        this.storageUpdatedAtMs = this.entries[0].endedAtMs;
      }

      return this.size;
    } catch (err) {
      this.entries.length = 0;
      this.byId.clear();
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== 'ENOENT') {
        console.warn(
          '[DP3][MatchHistoryStore]',
          'Corrupt or unreadable history file; starting with empty history:',
          err instanceof Error ? err.message : String(err),
        );
      }
      return 0;
    }
  }

  /**
   * Atomically persists the store to disk via `<filePath>.tmp.<pid>.<seq>` + rename.
   * Cleans up the temp file on failure and never throws into the match loop.
   */
  saveSync(): boolean {
    if (!this.filePath) return false;
    const dir = path.dirname(this.filePath);
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${++tempWriteSeq}`;
    const payload: PersistedMatchHistoryPayload = {
      version: 1,
      updatedAtMs: this.storageUpdatedAtMs,
      matches: this.entries.slice(),
    };

    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(tmpPath, JSON.stringify(payload), 'utf8');
      fs.renameSync(tmpPath, this.filePath);
      return true;
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) {
          fs.unlinkSync(tmpPath);
        }
      } catch {
        // Ignore temp cleanup errors
      }
      console.warn(
        '[DP3][MatchHistoryStore]',
        'Failed to persist match history:',
        err instanceof Error ? err.message : String(err),
      );
      return false;
    }
  }
}
