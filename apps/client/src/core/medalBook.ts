import {
  CHAIN_MEDALS, MEDALS, MEDAL_IDS, isMedalId, leadMedal, type MedalId,
} from '@dp3/sim/medals';
import type { WorldSnapshot } from '@dp3/sim';

export type CalloutMode = 'highlights' | 'all' | 'off';
export const MEDAL_STORAGE = 'dp3.medals.v2';
type Tally = Partial<Record<MedalId, number>>;
type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

export interface EarnedPlay {
  medal: MedalId;
  detail: string;
  first: boolean;
  record: boolean;
  chain: number;
  completedTarget?: MedalId;
}

function safeStorage(): StorageLike | undefined {
  try { return window.localStorage; } catch { return undefined; }
}

function safeCount(n: unknown): number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? Math.min(n, 9999999) : 0;
}

/** Personal, device-local case. Never writes to the scoreboard or to a server. */
export class MedalBook {
  readonly totals: Tally = {};
  match: Tally = {};
  newThisMatch = new Set<MedalId>();
  best = 0;
  matchBest = 0;
  target?: MedalId;
  mode: CalloutMode = 'highlights';
  volume = 60;
  private lastId = 0;
  private room = '';
  private map = '';
  private actor = '';
  private matchOver = false;
  private previousTick = -1;
  private saveQueued = false;

  constructor(private readonly storage: StorageLike | undefined = safeStorage()) {
    try {
      const data = JSON.parse(storage?.getItem(MEDAL_STORAGE) ?? 'null');
      // The new rules are stricter. Carry over audio choices only, so old
      // four-second chains don't silently unlock two-second awards.
      const audio = data ?? JSON.parse(storage?.getItem('dp3.medals.v1') ?? 'null');
      if (audio?.mode === 'off' || audio?.mode === 'all') this.mode = audio.mode;
      if (Number.isInteger(audio?.volume)) this.volume = Math.min(100, Math.max(0, audio.volume));
      if (!data) return;
      for (const id of MEDAL_IDS) {
        const n = safeCount(data.totals?.[id]);
        if (n) this.totals[id] = n;
      }
      this.best = safeCount(data.best);
      if (isMedalId(data.target)) this.target = data.target;
    } catch { /* Blocked or damaged browser storage must never affect a match. */ }
  }

  get unlocked(): number {
    return Object.keys(this.totals).length;
  }

  get next(): MedalId | undefined {
    // Winning a Mega Kill leaves lesser tiers unearned. Suggest a harder
    // or different play before asking someone to go back for a double.
    return this.target ??
      CHAIN_MEDALS.find((id, i) => i + 2 > this.best && !this.totals[id]) ??
      MEDAL_IDS.find(id => MEDALS[id].group !== 'chain' && !this.totals[id]) ??
      CHAIN_MEDALS.find(id => !this.totals[id]);
  }

  save(): void {
    this.saveQueued = false;
    const { totals, best, target, mode, volume } = this;
    try { this.storage?.setItem(MEDAL_STORAGE, JSON.stringify({ totals, best, target, mode, volume })); }
    catch { /* The in-memory case remains usable. */ }
  }

  reset(): void {
    this.lastId = 0;
    this.room = this.map = this.actor = '';
    this.match = {};
    this.newThisMatch.clear();
    this.matchBest = 0;
    this.matchOver = false;
    this.previousTick = -1;
  }

  /** Consume the full batch before choosing one callout. Seed on join to
   * avoid replaying recent awards after a reconnect or map switch. */
  observe(snap: WorldSnapshot, local: string | null, practice: boolean): EarnedPlay | undefined {
    const plays = snap.medals;
    if (!local || !plays) return;
    const entering = this.actor !== local || this.room !== snap.roomId || this.map !== snap.mapName ||
      snap.tick < this.previousTick || (this.matchOver && !snap.matchOver);
    if (entering) {
      this.reset();
      this.actor = local;
      this.room = snap.roomId;
      this.map = snap.mapName;
    }
    this.previousTick = snap.tick;
    this.matchOver = !!snap.matchOver;
    if (!plays.length || plays[plays.length - 1].id <= this.lastId) return;
    const viewer = snap.players.find(p => p.id === local);
    const skip = entering || !viewer || viewer.isSpectator || snap.scrim?.phase === 'warmup';
    let best: EarnedPlay | undefined;
    let completedTarget: MedalId | undefined;
    for (const play of plays) {
      if (play.id <= this.lastId) continue;
      this.lastId = play.id;
      if (skip || play.playerId !== local || !Array.isArray(play.awards)) continue;
      const chain = safeCount(play.chain);
      const medal = leadMedal(play.awards);
      if (!medal) continue;
      const def = MEDALS[medal];
      const first = !practice && !this.totals[medal];
      const record = !practice && this.best >= 2 && chain > this.best;
      if (!practice) {
        this.best = Math.max(this.best, chain);
        this.matchBest = Math.max(this.matchBest, chain);
        for (const id of play.awards) {
          if (!isMedalId(id)) continue;
          if (!this.totals[id]) this.newThisMatch.add(id);
          this.totals[id] = (this.totals[id] ?? 0) + 1;
          this.match[id] = (this.match[id] ?? 0) + 1;
          if (id === this.target) {
            completedTarget = id;
            this.target = undefined;
          }
        }
        if (!this.saveQueued) {
          this.saveQueued = true;
          queueMicrotask(() => this.save());
        }
      }
      if (best && MEDALS[best.medal].priority > def.priority) continue;
      let detail = def.detail;
      if (def.group === 'chain') detail = `${chain} rapid tags`;
      if (medal === 'shutdown' && play.stopped) detail = `${play.stopped}-tag streak stopped`;
      best = { medal, detail, first, record, chain };
    }
    if (best && completedTarget) {
      best.completedTarget = completedTarget;
      best.detail = completedTarget === best.medal
        ? best.detail + ' · Target hit'
        : 'Target hit · ' + MEDALS[completedTarget].name;
    } else if (best?.record && MEDALS[best.medal].group === 'chain') {
      best.detail += ' · New best';
    } else if (best?.first) {
      best.detail += ' · New';
    }
    return best;
  }
}
