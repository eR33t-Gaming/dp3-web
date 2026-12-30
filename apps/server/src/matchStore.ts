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
 * Crash-safe, FIFO-bounded persistent match history store backed by atomic
 * temp-file + rename JSON writes (or strictly in-memory when `filePath` is `null`).
 */
export class MatchHistoryStore {
  readonly maxEntries: number;
  readonly filePath: string | null;
  updatedAtMs: number;

  // Stored newest-first so `list(limit?)` and `getLatest()` are O(1)/O(limit) slices.
  private readonly entries: MatchSummaryRecord[] = [];
  private readonly byId = new Map<string, MatchSummaryRecord>();

  constructor(opts?: MatchHistoryStoreOptions) {
    const rawMax = opts?.maxEntries;
    this.maxEntries =
      typeof rawMax === 'number' && Number.isFinite(rawMax) && rawMax >= 1
        ? Math.floor(rawMax)
        : MAX_PERSISTED_MATCHES;
    this.filePath = resolveMatchStorePath(opts);
    this.updatedAtMs = Date.now();
    if (this.filePath) {
      this.loadSync();
    }
  }

  get size(): number {
    return this.entries.length;
  }

  has(matchId: string): boolean {
    return this.byId.has(matchId);
  }

  get(matchId: string): MatchSummaryRecord | undefined {
    return this.byId.get(matchId);
  }

  getLatest(): MatchSummaryRecord | undefined {
    return this.entries.length > 0 ? this.entries[0] : undefined;
  }

  /** Returns stored matches newest-first, optionally truncated to `limit`. */
  list(limit?: number): MatchSummaryRecord[] {
    if (typeof limit === 'number' && Number.isFinite(limit)) {
      const clamped = Math.max(0, Math.floor(limit));
      return this.entries.slice(0, clamped);
    }
    return this.entries.slice();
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

    this.updatedAtMs = Date.now();
    if (this.filePath) {
      this.saveSync();
    }
  }

  clear(): void {
    this.entries.length = 0;
    this.byId.clear();
    this.updatedAtMs = Date.now();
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
        const existing = deduped.get(item.matchId);
        if (!existing || item.endedAtMs > existing.rec.endedAtMs) {
          deduped.set(item.matchId, { rec: item, idx: i });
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
        this.updatedAtMs = parsedUpdatedAtMs;
      } else if (this.entries.length > 0) {
        this.updatedAtMs = this.entries[0].endedAtMs;
      }

      return this.entries.length;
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
      updatedAtMs: this.updatedAtMs,
      matches: this.list(),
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
