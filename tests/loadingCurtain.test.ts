import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_FADE_OUT_MS,
  DEFAULT_WARMUP_MAX_WAIT_MS,
  LOADING_STAGES,
  LoadingBarrierController,
  LoadingCurtainState,
  computeParallelAssetModelPct,
  computeStageProgressPct,
  trackPromiseListProgress,
} from '../apps/client/src/ui/loadingCurtain.js';

describe('Clean Modern eR33t Loading Curtain & Shader Warmup Barrier (loadingCurtain.ts)', () => {
  it('computes strictly ordered 4-stage progress percentages and granular promise-list streaming', async () => {
    expect(LOADING_STAGES.map((s) => s.id)).toEqual(['geometry', 'assets', 'models', 'shaders']);
    expect(computeStageProgressPct('geometry', 0)).toBe(0);
    expect(computeStageProgressPct('geometry', 1)).toBe(25);
    expect(computeStageProgressPct('assets', 0.5)).toBe(45);
    expect(computeStageProgressPct('models', 1)).toBe(85);
    expect(computeStageProgressPct('shaders', 1)).toBe(100);
    expect(computeParallelAssetModelPct(0.5, 0.5)).toBe(55);
    expect(computeParallelAssetModelPct(1, 1)).toBe(85);

    const seenFracs: number[] = [];
    const results = await trackPromiseListProgress(
      [Promise.resolve('a'), Promise.reject(new Error('optional-miss')), Promise.resolve('b')],
      (_done, _total, frac) => seenFracs.push(Math.round(frac * 100)),
    );
    expect(results.length).toBe(3);
    expect(results[1].status).toBe('rejected');
    expect(seenFracs[0]).toBe(0);
    expect(seenFracs[seenFracs.length - 1]).toBe(100);
  });

  it('runs all 4 stages cleanly (monotonic progress, single shadow bake, 2 warmup frames, warm cache, 220ms fade)', async () => {
    const ctrl = new LoadingBarrierController({ fadeOutMs: 20, warmupFrames: 2 });
    const history: LoadingCurtainState[] = [];
    const unsub = ctrl.subscribe((s) => history.push({ ...s }));

    const bakeSpy = vi.fn();
    const compileSpy = vi.fn(async () => {});
    const renderWarmSpy = vi.fn();

    const res = await ctrl.runWarmup(
      { mapName: 'pbcup', mapTitle: 'Arctic Paint', modeLabel: '4v4 CTF', presetKey: 'esports' },
      {
        loadGeometry: async (report) => {
          report(0.5, 'pbcup.bsp');
          report(1, 'pbcup.bsp');
        },
        loadAssets: async (report) => {
          report(0.5, '12/24 textures');
          report(1, '24/24 textures');
        },
        loadModels: async (report) => {
          report(1, 'tris.iqm + v_autoc');
        },
        compileShaders: compileSpy,
        bakeShadows: bakeSpy,
        renderWarmupFrame: renderWarmSpy,
      },
      'full',
    );

    expect(res.status).toBe('ready');
    expect(res.assetsCompleted).toBe(true);
    expect(res.modelsCompleted).toBe(true);
    expect(res.shadersCompiled).toBe(true);
    expect(res.warmupFramesRendered).toBe(2);
    expect(compileSpy).toHaveBeenCalledTimes(1);
    expect(bakeSpy).toHaveBeenCalledTimes(1);
    expect(renderWarmSpy).toHaveBeenCalledTimes(2);
    expect(ctrl.isMapWarm('pbcup', 'esports')).toBe(true);
    expect(ctrl.isMapWarm('pbcup', 'ultra')).toBe(false);

    // Strictly monotonic progress within the session
    const sessionSnapshots = history.filter((h) => h.sessionId === res.sessionId);
    for (let i = 1; i < sessionSnapshots.length; i++) {
      expect(sessionSnapshots[i].progressPct).toBeGreaterThanOrEqual(sessionSnapshots[i - 1].progressPct);
    }

    // Immediately enters fading phase (220ms default), then settles to ready/hidden
    expect(ctrl.getState().phase).toBe('fading');
    expect(ctrl.getState().fading).toBe(true);
    await new Promise((r) => setTimeout(r, 40));
    expect(ctrl.getState().phase).toBe('ready');
    expect(ctrl.getState().visible).toBe(false);
    expect(ctrl.getState().fading).toBe(false);

    unsub();
    ctrl.dispose();
    expect(DEFAULT_FADE_OUT_MS).toBe(220);
    expect(DEFAULT_WARMUP_MAX_WAIT_MS).toBe(4500);
  });

  it('supports lobby pre-warm promotion mid-load without resetting progress to 0%', async () => {
    const ctrl = new LoadingBarrierController({ fadeOutMs: 0, warmupFrames: 1 });
    let releaseAssets!: () => void;
    const assetsGate = new Promise<void>((resolve) => {
      releaseAssets = resolve;
    });

    const runPromise = ctrl.runWarmup(
      { mapName: 'pbcup', mapTitle: 'Arctic Paint', presetKey: 'esports' },
      {
        loadGeometry: async () => {},
        loadAssets: async (report) => {
          report(0.5, 'Halfway');
          await assetsGate;
        },
        loadModels: async (report) => {
          report(1);
        },
      },
      'prewarm',
    );

    // Let geometry + models finish while assets pause at 50%
    await new Promise((r) => setTimeout(r, 15));
    expect(ctrl.getState().mode).toBe('prewarm');
    expect(ctrl.getState().visible).toBe(false);
    const pctBeforePromote = ctrl.getState().progressPct;
    expect(pctBeforePromote).toBeGreaterThanOrEqual(60);

    // User clicks PLAY NOW -> curtain promotes smoothly at current %!
    expect(ctrl.promotePrewarmToFull({ modeLabel: '4v4 CTF' })).toBe(true);
    expect(ctrl.getState().visible).toBe(true);
    expect(ctrl.getState().mode).toBe('full');
    expect(ctrl.getState().modeLabel).toBe('4v4 CTF');
    expect(ctrl.getState().progressPct).toBe(pctBeforePromote);

    releaseAssets();
    const res = await runPromise;
    expect(res.status).toBe('ready');
    expect(ctrl.isMapWarm('pbcup', 'esports')).toBe(true);
  });

  it('cancels superseded map loads cleanly when switching maps mid-load', async () => {
    const ctrl = new LoadingBarrierController({ fadeOutMs: 0, warmupFrames: 1 });
    let releaseOld!: () => void;
    const oldGate = new Promise<void>((resolve) => {
      releaseOld = resolve;
    });

    const firstRun = ctrl.runWarmup(
      { mapName: 'pbcup', mapTitle: 'Arctic Paint' },
      {
        loadGeometry: async () => {},
        loadAssets: () => oldGate,
      },
      'full',
    );

    await new Promise((r) => setTimeout(r, 10));

    // Switch immediately to castle1 before pbcup finishes!
    const secondRun = ctrl.runWarmup(
      { mapName: 'castle1', mapTitle: 'CastleMania', modeLabel: '4-TEAM CTF' },
      {
        loadGeometry: async () => {},
        loadAssets: async () => {},
        loadModels: async () => {},
      },
      'full',
    );

    const secondRes = await secondRun;
    expect(secondRes.status).toBe('ready');
    expect(ctrl.getState().mapName).toBe('castle1');

    // Now resolve the stale pbcup promise — must report cancelled and NOT clobber castle1 state!
    releaseOld();
    const firstRes = await firstRun;
    expect(firstRes.status).toBe('cancelled');
    expect(ctrl.getState().mapName).toBe('castle1');
    expect(ctrl.isMapWarm('castle1')).toBe(true);
    expect(ctrl.isMapWarm('pbcup')).toBe(false);
  });

  it('never hangs on stalled textures or throwing WebGL2 compileAsync (hard anti-hang safety valve)', async () => {
    const ctrl = new LoadingBarrierController({
      maxWaitMs: 260,
      shaderCompileTimeoutMs: 150,
      fadeOutMs: 0,
      warmupFrames: 2,
    });
    const warmupRender = vi.fn();

    const neverResolves = new Promise<void>(() => {});
    const res = await ctrl.runWarmup(
      { mapName: 'midnight2', mapTitle: 'Midnight 2' },
      {
        loadGeometry: async () => {},
        loadAssets: () => neverResolves,
        compileShaders: async () => {
          throw new Error('WebGL2 compileAsync unavailable');
        },
        renderWarmupFrame: warmupRender,
      },
      'full',
    );

    expect(res.status).toBe('timed_out');
    expect(res.assetsCompleted).toBe(false);
    expect(res.shadersCompiled).toBe(false);
    // Still ran hidden warmup frames so WebGL2 compiles shaders behind the curtain!
    expect(warmupRender).toHaveBeenCalledTimes(2);
    expect(ctrl.getState().visible).toBe(false);
    expect(ctrl.getState().timedOut).toBe(true);
    // Timed-out map is NOT marked warm so next visit can warm cleanly
    expect(ctrl.isMapWarm('midnight2')).toBe(false);
  });

  it('wires LoadingBarrierController, LoadingCurtainOverlay, compileSceneShaders & streamingPromises across main.ts, engine.ts & bspMesh.ts', () => {
    const root = process.cwd();
    const mainSrc = fs.readFileSync(path.join(root, 'apps/client/src/main.ts'), 'utf8');
    const engineSrc = fs.readFileSync(path.join(root, 'apps/client/src/render/engine.ts'), 'utf8');
    const bspMeshSrc = fs.readFileSync(path.join(root, 'apps/client/src/render/bspMesh.ts'), 'utf8');

    expect(mainSrc).toContain('new LoadingBarrierController()');
    expect(mainSrc).toContain('new LoadingCurtainOverlay(this.loadingBarrier)');
    expect(mainSrc).toContain("curtainMode: 'prewarm'");
    expect(mainSrc).toContain("curtainMode: 'full'");
    expect(mainSrc).toContain('promotePrewarmToFull(');
    expect(mainSrc).toContain('this.engine.compileSceneShaders()');
    expect(mainSrc).toContain('this.engine.renderWarmupFrame()');
    expect(mainSrc).toContain('trackPromiseListProgress(');

    expect(engineSrc).toContain('async compileSceneShaders(): Promise<boolean>');
    expect(engineSrc).toContain('renderWarmupFrame(): void');
    expect(bspMeshSrc).toContain('streamingPromises?: readonly Promise<void>[]');
    expect(bspMeshSrc).toContain('streamingPromises: streamPromises');
  });
});
