import { MEDALS, type MedalId } from '@dp3/sim/medals';
import type { EarnedPlay, MedalBook } from '../core/medalBook.js';

// One lazily loaded, mono bank of original calls. The quiet edges in
// each slot survive MP3 decoding and sample rate conversion.
export const SLOT_SECONDS = 1.75;
const HIGHLIGHT_GAP_MS = 9_000;
export const CALL_SLOT: Record<MedalId, number> = {
  double: 0, triple: 1, overkill: 2, mega: 3,
  spree: 4, rampage: 5, unstoppable: 6,
  perfect: 7, marksman: 8, reversal: 9, shutdown: 10,
  interception: 11, breakthrough: 12, last_stand: 13,
};

export class MedalAnnouncer {
  private bank?: Promise<AudioBuffer | undefined>;
  private source?: AudioBufferSourceNode;
  private level?: GainNode;
  private pending?: MedalId;
  private timer?: ReturnType<typeof setTimeout>;
  private generation = 0;
  private next = 0;
  private priority = 0;
  private retryAt = 0;
  private nextHighlight = 0;

  constructor(
    private readonly book: MedalBook,
    private readonly output: () => GainNode | undefined,
    private readonly busy: () => boolean,
  ) {}

  prepare(): Promise<AudioBuffer | undefined> | undefined {
    if (this.bank) return this.bank;
    if (performance.now() < this.retryAt) return;
    const bus = this.output();
    if (!bus) return;
    this.bank = fetch(new URL('./arena-calls.mp3', import.meta.url))
      .then(r => r.ok ? r.arrayBuffer() : Promise.reject())
      .then(bytes => bus.context.decodeAudioData(bytes))
      .catch(() => {
        // prepare() also runs on snapshots. Back off after a failed fetch,
        // but let a deliberate preview retry without reloading the game.
        this.bank = undefined;
        this.retryAt = performance.now() + 30_000;
        return undefined;
      });
    return this.bank;
  }

  private get gainValue(): number {
    return 0.55 * this.book.volume / 100;
  }

  updateVolume(): void {
    if (!this.book.volume) this.stop();
    else if (this.level) this.level.gain.setTargetAtTime(this.gainValue, this.level.context.currentTime, 0.015);
  }

  stop(): void {
    ++this.generation;
    clearTimeout(this.timer);
    this.pending = undefined;
    this.next = this.priority = this.nextHighlight = 0;
    if (this.source && this.level) {
      const now = this.level.context.currentTime;
      this.level.gain.setTargetAtTime(0, now, 0.008);
      this.source.stop(now + 0.04);
    }
    this.source = this.level = undefined;
  }

  call(play: EarnedPlay, now: number): void {
    const { mode, volume } = this.book;
    const { medal } = play;
    const rank = MEDALS[medal].priority;
    if (mode === 'off' || !volume || this.busy()) return;
    // Doubles stay visual even on the first unlock. A higher, exceptional
    // feat can break the quiet window, but never talk over another call.
    if (mode === 'highlights' && (medal === 'double' ||
        (now < this.nextHighlight && (rank < 85 || rank <= this.priority)))) return;
    // Give paint impact the attack. Collapse simultaneous upgrades into
    // one call. While speaking, keep only an upgrade, never a backlog.
    if (this.pending && MEDALS[this.pending].priority > rank) return;
    if (now < this.next && this.priority >= rank) return;
    this.pending = medal;
    clearTimeout(this.timer);
    const token = ++this.generation;
    const wait = Math.max(110, this.next - now);
    this.timer = setTimeout(() => {
      this.pending = undefined;
      if (this.busy() || performance.now() > now + wait + 400) return;
      void this.play(medal, token, false);
    }, wait);
  }

  preview(id: MedalId): Promise<boolean> {
    this.stop();
    this.retryAt = 0;
    return this.play(id, this.generation, true);
  }

  private async play(id: MedalId, token: number, preview: boolean): Promise<boolean> {
    const start = performance.now();
    const buffer = await this.prepare();
    const bus = this.output();
    if (!buffer || !bus || token !== this.generation || !this.book.volume) return false;
    if (!preview && (this.busy() || this.book.mode === 'off' || performance.now() - start > 450)) return false;
    const ctx = bus.context;
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    const gain = ctx.createGain();
    gain.gain.value = this.gainValue;
    source.connect(gain);
    gain.connect(bus);
    source.onended = () => {
      source.disconnect();
      gain.disconnect();
      if (this.source === source) this.source = this.level = undefined;
    };
    this.source = source;
    this.level = gain;
    this.next = performance.now() + SLOT_SECONDS * 1_000;
    if (!preview) this.nextHighlight = performance.now() + HIGHLIGHT_GAP_MS;
    this.priority = MEDALS[id].priority;
    source.start(ctx.currentTime, CALL_SLOT[id] * SLOT_SECONDS, SLOT_SECONDS);
    return true;
  }
}
