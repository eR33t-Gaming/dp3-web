import { describe, expect, it } from 'vitest';
import { SIM_DT } from '../packages/sim/src/index.js';
import {
  DEFAULT_SHOW_FRAMETIME_GRAPH,
  DisplayHzDetector,
  LowFpsAdvisor,
  PRESET_DISPLAY_LABELS,
  SPARKLINE_GUIDE_LINES,
  SPARKLINE_MAX_MS,
  STANDARD_REFRESH_RATES,
  classifyFramePacing,
  classifyP99Pacing,
  consumeSubstepEdgeLatches,
  formatPerfChipText,
  formatPresetLabel,
  planFixedSubsteps,
  snapRefreshRateHz,
} from '../apps/client/src/visuals/displayPacing.js';

describe('Refresh-rate inclusive display pacing (60 Hz–360 Hz + 120 Hz+ high-refresh)', () => {
  it('snaps and detects every standard monitor refresh rate cleanly (60 to 360 Hz) despite jitter & alt-tab spikes', () => {
    for (const targetHz of STANDARD_REFRESH_RATES) {
      const detector = new DisplayHzDetector(60);
      const baseMs = 1000 / targetHz;
      for (let i = 0; i < 64; i++) {
        // Inject occasional GC / alt-tab spikes that must be ignored
        if (i === 19 || i === 41) {
          detector.pushFrameMs(140);
          continue;
        }
        const jitter = ((i % 5) - 2) * 0.08;
        detector.pushFrameMs(baseMs + jitter);
      }
      expect(detector.hz, `failed to detect ${targetHz}Hz`).toBe(targetHz);
      expect(detector.budgetMs).toBeCloseTo(1000 / targetHz, 2);
    }

    expect(snapRefreshRateHz(59.94)).toBe(60);
    expect(snapRefreshRateHz(99.8)).toBe(100);
    expect(snapRefreshRateHz(119.9)).toBe(120);
    expect(snapRefreshRateHz(179.9)).toBe(180);
  });

  it('never flags healthy 60 Hz, 100 Hz, 120 Hz, or 180 Hz frames as warn/stutter, while catching real hitches', () => {
    for (const hz of [60, 75, 100, 120, 144, 180, 240, 360] as const) {
      const budget = 1000 / hz;
      // Normal locked pacing (and minor +1ms jitter) is strictly smooth!
      expect(classifyFramePacing(budget, hz), `${hz}Hz native budget`).toBe('smooth');
      expect(classifyFramePacing(budget + 0.8, hz), `${hz}Hz +0.8ms jitter`).toBe('smooth');
      expect(classifyP99Pacing(budget * 1.05, hz), `${hz}Hz p99 healthy`).toBe('smooth');

      // Real dropped frames trigger warn / stutter appropriately
      expect(classifyFramePacing(Math.max(budget * 1.38, budget + 2.6), hz), `${hz}Hz warn`).toBe('warn');
      expect(classifyFramePacing(Math.max(budget * 2.0, budget + 5.0), hz), `${hz}Hz hard drop`).toBe('stutter');
      expect(classifyP99Pacing(Math.max(budget * 1.7, budget + 4.0), hz), `${hz}Hz bad p99`).toBe('stutter');
    }
  });

  it('maintains identical 64 Hz simulation tick rate across 60, 100, 120, 180, and 360 Hz displays & single-fires 60 Hz 2-tick latches', () => {
    for (const displayHz of [60, 100, 120, 180, 360]) {
      const frameDt = 1 / displayHz;
      const totalFrames = displayHz * 10; // 10 simulated seconds
      let acc = 0;
      let totalSimTicks = 0;
      let sawMultiTickFrame = false;
      for (let f = 0; f < totalFrames; f++) {
        const plan = planFixedSubsteps(acc, frameDt, SIM_DT);
        if (plan.steps >= 2) sawMultiTickFrame = true;
        totalSimTicks += plan.steps;
        acc = plan.nextAccumulatorSec;
        expect(plan.alpha).toBeGreaterThanOrEqual(0);
        expect(plan.alpha).toBeLessThanOrEqual(1);
      }
      // Exactly 640 ticks in 10 seconds (+/- 1 fractional remainder tick) regardless of monitor Hz!
      expect(Math.abs(totalSimTicks - 640), `${displayHz}Hz tick count`).toBeLessThanOrEqual(1);
      if (displayHz === 60) expect(sawMultiTickFrame).toBe(true);
    }

    // On a 60 Hz 2-tick frame, edge-latched jump/grenade/smoke must fire ONLY on substep 0!
    const latches = {
      jumpLatched: true,
      fireLatched: true,
      grenadeLatched: true,
      smokeLatched: false,
    };
    const sub0 = consumeSubstepEdgeLatches(latches, 0);
    const sub1 = consumeSubstepEdgeLatches(latches, 1);
    expect(sub0).toEqual({
      jumpLatched: true,
      fireLatched: true,
      grenadeLatched: true,
      smokeLatched: false,
    });
    expect(sub1).toEqual({
      jumpLatched: false,
      fireLatched: false,
      grenadeLatched: false,
      smokeLatched: false,
    });
    expect(latches.jumpLatched).toBe(false);
    expect(latches.grenadeLatched).toBe(false);
  });

  it('ships clean 60/120/240 Hz guides, 24ms headroom, hidden-by-default graph, and inclusive preset labels', () => {
    expect(DEFAULT_SHOW_FRAMETIME_GRAPH).toBe(false);
    expect(SPARKLINE_MAX_MS).toBeGreaterThanOrEqual(22);
    expect(SPARKLINE_GUIDE_LINES.map((g) => g.hz)).toEqual([60, 120, 240]);

    expect(PRESET_DISPLAY_LABELS.raw).toBe('Low (Max FPS)');
    expect(PRESET_DISPLAY_LABELS.esports).toBe('Balanced (Esports)');
    expect(PRESET_DISPLAY_LABELS.ultra).toBe('Ultra');
    expect(formatPresetLabel('ultra', true)).toBe('Ultra + GTAO');
    expect(formatPresetLabel('esports', false)).toBe('Balanced (Esports)');

    expect(formatPerfChipText('WebGPU', 180, 175, 5.6, 180)).toBe(
      'WebGPU • 180 FPS/180Hz • 1%L 175 • p99 5.6ms',
    );
    expect(formatPerfChipText('WebGL2', 60, 58, 16.7, 60)).toBe(
      'WebGL2 • 60 FPS/60Hz • 1%L 58 • p99 16.7ms',
    );
  });

  it('advises lower preset gently only on sustained laptop struggle and stays silent on healthy 60/120/180 Hz rigs', () => {
    const healthy = new LowFpsAdvisor();
    for (let i = 0; i < 60; i++) {
      expect(healthy.update(0.1, 60, 60, 'ultra')).toBeNull();
      expect(healthy.update(0.1, 180, 180, 'esports')).toBeNull();
      expect(healthy.update(0.1, 130, 180, 'ultra')).toBeNull(); // 130 FPS on 180Hz Ultra is smooth (>= 90 FPS floor!)
    }

    const laptop = new LowFpsAdvisor();
    let tip: string | null = null;
    for (let i = 0; i < 45; i++) {
      tip = laptop.update(0.1, 28, 60, 'ultra') ?? tip;
    }
    expect(tip).toMatch(/F2.*Balanced/i);
    // Only suggests once (non-spammy)
    expect(laptop.update(0.5, 25, 60, 'ultra')).toBeNull();
  });
});
