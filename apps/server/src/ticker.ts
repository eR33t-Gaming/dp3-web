import { performance } from 'node:perf_hooks';

export interface TickerMetrics {
  targetHz: number;
  actualHz: number;
  ticksTotal: number;
  tickWorkAvgMs: number;
  tickWorkP50Ms: number;
  tickWorkP99Ms: number;
  jitterAvgMs: number;
  jitterP99Ms: number;
}

/**
 * Drift-compensated high-resolution server tick scheduler using `hrtime.bigint()`.
 * Avoids Windows/Linux `setInterval` timer clumping & drift so 64Hz/128Hz network
 * ticks fire with razor-sharp pacing!
 */
export class PrecisionTicker {
  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private nextDeadlineNs = 0n;
  private readonly intervalNs: bigint;

  private ticksTotal = 0;
  private readonly workRing = new Float64Array(256);
  private readonly jitterRing = new Float64Array(256);
  private readonly intervalRing = new Float64Array(256);
  private lastTickPerfMs = 0;
  private ringCursor = 0;

  constructor(
    private readonly targetHz: number,
    private readonly onTick: (nowMs: number) => void,
  ) {
    this.intervalNs = BigInt(Math.round(1_000_000_000 / targetHz));
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.nextDeadlineNs = process.hrtime.bigint() + this.intervalNs;
    this.schedule();
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private schedule(): void {
    if (!this.running) return;
    const nowNs = process.hrtime.bigint();
    const remNs = this.nextDeadlineNs - nowNs;

    if (remNs <= 200_000n) {
      // Deadline reached (within 0.2ms) -> execute tick & measure work + pacing jitter
      const jitterMs = Number(nowNs - this.nextDeadlineNs) / 1_000_000;
      const w0 = performance.now();
      this.onTick(Date.now());
      const workMs = performance.now() - w0;

      const idx = this.ringCursor & 255;
      this.workRing[idx] = workMs;
      this.jitterRing[idx] = Math.abs(jitterMs);
      this.intervalRing[idx] = this.lastTickPerfMs > 0 ? Math.max(0.1, w0 - this.lastTickPerfMs) : 1000 / this.targetHz;
      this.lastTickPerfMs = w0;
      this.ringCursor++;
      this.ticksTotal++;

      this.nextDeadlineNs += this.intervalNs;
      // Prevent runaway spiral if host suspended
      const afterNs = process.hrtime.bigint();
      if (afterNs - this.nextDeadlineNs > this.intervalNs * 4n) {
        this.nextDeadlineNs = afterNs + this.intervalNs;
      }

      const nextRemMs = Number(this.nextDeadlineNs - afterNs) / 1_000_000;
      if (nextRemMs > 2.5) {
        this.timer = setTimeout(() => this.schedule(), Math.max(1, Math.floor(nextRemMs - 2)));
      } else {
        setImmediate(() => this.schedule());
      }
      return;
    }

    const remMs = Number(remNs) / 1_000_000;
    if (remMs > 2.5) {
      this.timer = setTimeout(() => this.schedule(), Math.max(1, Math.floor(remMs - 2)));
    } else {
      setImmediate(() => this.schedule());
    }
  }

  getMetrics(): TickerMetrics {
    const count = Math.min(256, this.ticksTotal);
    if (count === 0) {
      return {
        targetHz: this.targetHz,
        actualHz: 0,
        ticksTotal: 0,
        tickWorkAvgMs: 0,
        tickWorkP50Ms: 0,
        tickWorkP99Ms: 0,
        jitterAvgMs: 0,
        jitterP99Ms: 0,
      };
    }
    const work = Array.from(this.workRing.subarray(0, count)).sort((a, b) => a - b);
    const jitter = Array.from(this.jitterRing.subarray(0, count)).sort((a, b) => a - b);
    const avgWork = work.reduce((a, b) => a + b, 0) / count;
    const avgJitter = jitter.reduce((a, b) => a + b, 0) / count;
    let sumDt = 0;
    for (let i = 0; i < count; i++) sumDt += this.intervalRing[i];
    const avgDt = sumDt / count;
    const p50Idx = Math.min(count - 1, Math.floor(count * 0.5));
    const p99Idx = Math.min(count - 1, Math.floor(count * 0.99));
    return {
      targetHz: this.targetHz,
      actualHz: Number((1000 / Math.max(0.1, avgDt)).toFixed(1)),
      ticksTotal: this.ticksTotal,
      tickWorkAvgMs: Number(avgWork.toFixed(3)),
      tickWorkP50Ms: Number(work[p50Idx].toFixed(3)),
      tickWorkP99Ms: Number(work[p99Idx].toFixed(3)),
      jitterAvgMs: Number(avgJitter.toFixed(3)),
      jitterP99Ms: Number(jitter[p99Idx].toFixed(3)),
    };
  }
}
