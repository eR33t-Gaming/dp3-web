import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AdaptiveInterpClock,
  DEFAULT_MAX_EXTRAPOLATION_MS,
  DEFAULT_TELEPORT_SNAP_DIST,
  clampPitchRad,
  createRemoteInterpBuffer,
  createRemoteInterpPose,
  lerpAngleRad,
  pushRemoteInterpSample,
  resetRemoteInterpBuffer,
  sampleRemoteInterpInto,
  shortestAngleDeltaRad,
  wrapAngleRad,
} from '../apps/client/src/visuals/remoteInterp.js';
import {
  SCOREBOARD_MODE_LABELS,
  ScoreboardHudController,
  formatScoreboardModeLabel,
  isPlayerSpectator,
  type ScoreboardInput,
} from '../apps/client/src/ui/scoreboardHud.js';
import { computeTeamAliveCounts } from '../apps/client/src/ui/dp2HudWidgets.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

// ============================================================================
// 1. ZERO-GC 64 Hz -> 180-360 Hz REMOTE-PLAYER INTERPOLATION (remoteInterp.ts)
// ============================================================================

describe('Wave 7 Phase 1: Remote-Player Interpolation Engine (remoteInterp.ts)', () => {
  it('interpolates constant-velocity motion at 180-360 Hz with exact sub-frame accuracy and zero object churn', () => {
    const buf = createRemoteInterpBuffer(6);
    const slotRefs = buf.samples.slice();
    const pose = createRemoteInterpPose();

    // 64 Hz snapshots (~15.625 ms apart) at 420 u/s diagonal strafe
    const dtMs = 1000 / 64;
    const vx = 320;
    const vy = -270;
    const vz = 0;

    for (let i = 0; i < 6; i++) {
      const t = 1000 + i * dtMs;
      const elapsedSec = (i * dtMs) / 1000;
      pushRemoteInterpSample(
        buf,
        t,
        100 + vx * elapsedSec,
        -50 + vy * elapsedSec,
        24,
        0.5,
        -0.1,
        vx,
        vy,
        vz,
      );
    }

    // Verify 180 Hz sub-frame samples between snapshot 2 and 3
    for (let sub = 0; sub <= 6; sub++) {
      const sampleTime = 1000 + 2 * dtMs + (sub / 6) * dtMs;
      const ok = sampleRemoteInterpInto(buf, sampleTime, pose);
      expect(ok).toBe(true);
      expect(pose.valid).toBe(true);
      expect(pose.snapped).toBe(false);
      expect(pose.extrapolatedMs).toBe(0);

      const expectedSec = (sampleTime - 1000) / 1000;
      expect(pose.x).toBeCloseTo(100 + vx * expectedSec, 5);
      expect(pose.y).toBeCloseTo(-50 + vy * expectedSec, 5);
      expect(pose.z).toBeCloseTo(24, 5);
      expect(pose.vx).toBeCloseTo(vx, 3);
      expect(pose.vy).toBeCloseTo(vy, 3);
    }

    // Pooled zero-GC stability across 1000 pushes
    for (let i = 6; i < 1006; i++) {
      pushRemoteInterpSample(buf, 1000 + i * dtMs, i * 4, 0, 24, 0, 0, 256, 0, 0);
    }
    expect(buf.count).toBe(buf.capacity);
    for (let i = 0; i < slotRefs.length; i++) {
      expect(buf.samples[i]).toBe(slotRefs[i]);
    }
  });

  it('reproduces accelerating strafe-jump parabolic arcs via Cubic Hermite far more accurately than linear lerp', () => {
    const buf = createRemoteInterpBuffer(6);
    const pose = createRemoteInterpPose();

    // True Quake 2 / DP2 jump arc: 440 u/s horizontal + parabolic gravity (-800 u/s^2)
    const g = 800;
    const vz0 = 270;
    const ax = 180; // strafe-jump air acceleration
    const vx0 = 400;

    const evalExact = (tSec: number) => ({
      x: vx0 * tSec + 0.5 * ax * tSec * tSec,
      vx: vx0 + ax * tSec,
      z: 24 + vz0 * tSec - 0.5 * g * tSec * tSec,
      vz: vz0 - g * tSec,
    });

    // Two 32 Hz / jittered snapshots (31.25 ms gap) so chord sag is significant
    const t0Sec = 0.0;
    const t1Sec = 0.03125;
    const s0 = evalExact(t0Sec);
    const s1 = evalExact(t1Sec);

    pushRemoteInterpSample(buf, 2000, s0.x, 0, s0.z, 0, 0, s0.vx, 0, s0.vz);
    pushRemoteInterpSample(buf, 2031.25, s1.x, 0, s1.z, 0, 0, s1.vx, 0, s1.vz);

    const midSec = 0.015625;
    const exactMid = evalExact(midSec);
    const ok = sampleRemoteInterpInto(buf, 2015.625, pose);
    expect(ok).toBe(true);

    // Cubic Hermite matches quadratic physics EXACTLY!
    expect(Math.abs(pose.x - exactMid.x)).toBeLessThan(1e-4);
    expect(Math.abs(pose.z - exactMid.z)).toBeLessThan(1e-4);
    expect(pose.vz).toBeCloseTo(exactMid.vz, 3);

    // Linear midpoint would sag by 0.125 * g * dt^2 ≈ 0.098u vertically
    const linearMidZ = (s0.z + s1.z) * 0.5;
    expect(Math.abs(linearMidZ - exactMid.z)).toBeGreaterThan(0.05);
  });

  it('handles shortest-arc ±π yaw wrap-around without spinning backwards and clamps pitch cleanly', () => {
    expect(wrapAngleRad(Math.PI + 0.2)).toBeCloseTo(-Math.PI + 0.2, 6);
    expect(wrapAngleRad(-Math.PI - 0.2)).toBeCloseTo(Math.PI - 0.2, 6);

    const delta = shortestAngleDeltaRad(3.05, -3.05);
    expect(Math.abs(delta)).toBeLessThan(0.2);

    const mid = lerpAngleRad(3.05, -3.05, 0.5);
    expect(Math.abs(Math.abs(mid) - Math.PI)).toBeLessThan(0.01);

    const buf = createRemoteInterpBuffer(4);
    const pose = createRemoteInterpPose();
    pushRemoteInterpSample(buf, 100, 0, 0, 0, Math.PI - 0.1, 0.4, 0, 0, 0);
    pushRemoteInterpSample(buf, 120, 0, 0, 0, -Math.PI + 0.1, -0.4, 0, 0, 0);

    sampleRemoteInterpInto(buf, 110, pose);
    expect(Math.abs(Math.abs(pose.yaw) - Math.PI)).toBeLessThan(0.02);
    expect(pose.pitch).toBeCloseTo(0, 5);
    expect(clampPitchRad(5)).toBeCloseTo(Math.PI * 0.5, 6);
    expect(clampPitchRad(-5)).toBeCloseTo(-Math.PI * 0.5, 6);
  });

  it('snaps cleanly on respawn/teleport discontinuities (> 180u or forceTeleport) instead of streaking', () => {
    expect(DEFAULT_TELEPORT_SNAP_DIST).toBe(180);

    const buf = createRemoteInterpBuffer(4);
    const pose = createRemoteInterpPose();
    pushRemoteInterpSample(buf, 500, 10, 20, 24, 0.2, 0, 250, 0, 0);
    pushRemoteInterpSample(buf, 516, 620, -480, 24, -1.2, 0.1, 0, 0, 0); // > 180u respawn

    sampleRemoteInterpInto(buf, 508, pose);
    expect(pose.snapped).toBe(true);
    expect(pose.x).toBe(620);
    expect(pose.y).toBe(-480);
    expect(pose.z).toBe(24);
    expect(pose.yaw).toBeCloseTo(-1.2, 5);

    // Explicit forceTeleport works even for short teleports (< 180u)
    resetRemoteInterpBuffer(buf);
    pushRemoteInterpSample(buf, 600, 0, 0, 24, 0, 0, 0, 0, 0);
    pushRemoteInterpSample(buf, 616, 60, 0, 24, 1.0, 0, 0, 0, 0, true);
    sampleRemoteInterpInto(buf, 608, pose);
    expect(pose.snapped).toBe(true);
    expect(pose.x).toBe(60);
  });

  it('applies bounded short extrapolation (<= 45 ms) on dropped packets and blocks NaN/Infinity', () => {
    expect(DEFAULT_MAX_EXTRAPOLATION_MS).toBe(45);

    const buf = createRemoteInterpBuffer(4);
    const pose = createRemoteInterpPose();
    pushRemoteInterpSample(buf, 1000, 100, 0, 24, 0.5, 0, 400, 0, 0);
    pushRemoteInterpSample(buf, 1016, 106.4, 0, 24, 0.5, 0, 400, 0, 0);

    // 25 ms dropped packet -> extrapolates 10 units smoothly
    sampleRemoteInterpInto(buf, 1041, pose);
    expect(pose.extrapolatedMs).toBeCloseTo(25, 5);
    expect(pose.x).toBeCloseTo(106.4 + 400 * 0.025, 4);

    // 250 ms outage -> strictly bounded at 45 ms (NEVER rockets across arena!)
    sampleRemoteInterpInto(buf, 1266, pose);
    expect(pose.extrapolatedMs).toBe(45);
    expect(pose.x).toBeCloseTo(106.4 + 400 * 0.045, 4);

    // Corrupted NaN / Infinity packets never produce NaN output
    pushRemoteInterpSample(
      buf,
      1032,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NaN,
      0,
      0,
    );
    sampleRemoteInterpInto(buf, 1032, pose);
    expect(Number.isFinite(pose.x)).toBe(true);
    expect(Number.isFinite(pose.y)).toBe(true);
    expect(Number.isFinite(pose.z)).toBe(true);
    expect(Number.isFinite(pose.yaw)).toBe(true);
    expect(Number.isFinite(pose.pitch)).toBe(true);
  });

  it('keeps AdaptiveInterpClock within 32-52ms nominal and guarantees strictly monotonic renderTimeMs at 180Hz', () => {
    const clock = new AdaptiveInterpClock();
    clock.reset(true);

    // Steady 64 Hz binary stream -> ~32 ms delay
    let tSnap = 1000;
    for (let i = 0; i < 40; i++) {
      clock.observeSnapshot(tSnap, true, 1.5);
      tSnap += 1000 / 64;
    }
    expect(clock.getTargetDelayMs()).toBeGreaterThanOrEqual(32);
    expect(clock.getTargetDelayMs()).toBeLessThanOrEqual(40);

    // Sudden Wi-Fi jitter burst while stepping 180 Hz display frames -> delay adapts up, renderTimeMs NEVER goes backward!
    let nowMs = 2000;
    const frameDtMs = 1000 / 180;
    let prevRenderMs = clock.computeRenderTimeMs(nowMs, frameDtMs / 1000);

    for (let f = 0; f < 180; f++) {
      nowMs += frameDtMs;
      if (f % 3 === 0) {
        // Inject jitter spike (alternating 8ms / 24ms intervals)
        tSnap += f % 6 === 0 ? 8 : 24;
        clock.observeSnapshot(tSnap, true, 9);
      }
      const rt = clock.computeRenderTimeMs(nowMs, frameDtMs / 1000);
      expect(rt).toBeGreaterThanOrEqual(prevRenderMs);
      prevRenderMs = rt;
    }

    expect(clock.getDelayMs()).toBeGreaterThan(36);
    expect(clock.getDelayMs()).toBeLessThanOrEqual(64);
  });
});

// ============================================================================
// 2. 8-MODE SCOREBOARD, AUTO-DIRECTOR SPECTATOR COUNT & HYGIENE GUARDRAILS
// ============================================================================

describe('Wave 7 Phase 1: 8-Mode Scoreboard, Auto-Director Spectators & Open-Source Hygiene', () => {
  it('formats all 8 DP3 game modes cleanly and treats Auto-Director spectators consistently in HUD & scoreboard', () => {
    const allModes = ['ctf', 'elim', 'duel', 'instagib', 'koth', 'tdm', 'siege', 'pong'] as const;
    for (const mode of allModes) {
      expect(SCOREBOARD_MODE_LABELS[mode]).toBe(mode.toUpperCase());
      expect(formatScoreboardModeLabel(mode)).toBe(mode.toUpperCase());
    }
    expect(formatScoreboardModeLabel('  KoTh  ')).toBe('KOTH');
    expect(formatScoreboardModeLabel(undefined)).toBe('');

    // Auto-Director spectators (`spectateMode: 'auto'`) must be treated as spectators in BOTH scoreboardHud & dp2HudWidgets
    expect(
      isPlayerSpectator({
        id: 'auto_cam',
        name: 'Caster',
        team: 1,
        spectateMode: 'auto',
        kills: 0,
        deaths: 0,
        captures: 0,
      }),
    ).toBe(true);

    const alive = computeTeamAliveCounts(
      [
        { team: 1, alive: true },
        { team: 1, alive: true, spectateMode: 'auto' },
        { team: 2, alive: true },
      ],
      { 1: 'red', 2: 'blue' },
      2,
    );
    expect(alive).toEqual([
      { team: 1, color: 'red', alive: 1, total: 1 },
      { team: 2, color: 'blue', alive: 1, total: 1 },
    ]);

    // Verify ScoreboardHudController renders live mode badge + team kill totals cleanly
    const prevDoc = (globalThis as { document?: unknown }).document;
    try {
      const makeEl = (tag: string) => {
        const classes = new Set<string>();
        const children: ReturnType<typeof makeEl>[] = [];
        const style: Record<string, string> & { setProperty: (k: string, v: string) => void } = {
          setProperty(k: string, v: string) {
            style[k] = v;
          },
        };
        let text = '';
        const el = {
          tagName: tag.toUpperCase(),
          id: '',
          className: '',
          title: '',
          dataset: {} as Record<string, string>,
          style,
          children,
          get firstChild() {
            return children[0] ?? null;
          },
          get textContent() {
            return children.length === 0 ? text : text + children.map((c) => c.textContent).join('');
          },
          set textContent(v: string) {
            text = v;
            children.length = 0;
          },
          classList: {
            add: (...ts: string[]) => ts.forEach((t) => classes.add(t)),
            remove: (...ts: string[]) => ts.forEach((t) => classes.delete(t)),
            contains: (t: string) => classes.has(t),
            toggle: (t: string, f?: boolean) => {
              const next = f === undefined ? !classes.has(t) : f;
              if (next) classes.add(t);
              else classes.delete(t);
              return next;
            },
          },
          setAttribute: () => {},
          appendChild: (c: ReturnType<typeof makeEl>) => {
            children.push(c);
            return c;
          },
          removeChild: (c: ReturnType<typeof makeEl>) => {
            const idx = children.indexOf(c);
            if (idx >= 0) children.splice(idx, 1);
            return c;
          },
          insertBefore: (c: ReturnType<typeof makeEl>) => {
            children.unshift(c);
            return c;
          },
        };
        return el;
      };

      const head = makeEl('head');
      const sb = makeEl('div');
      const title = makeEl('h2');
      const meta = makeEl('div');
      const cols = makeEl('div');
      const t1Head = makeEl('div');
      const t2Head = makeEl('div');
      const t1Rows = makeEl('div');
      const t2Rows = makeEl('div');

      (globalThis as { document?: unknown }).document = {
        head,
        createElement: (tag: string) => makeEl(tag),
        getElementById: () => null,
      };

      const ctrl = new ScoreboardHudController({
        autoBind: false,
        refs: {
          scoreboard: sb as unknown as HTMLElement,
          title: title as unknown as HTMLElement,
          meta: meta as unknown as HTMLElement,
          columns: cols as unknown as HTMLElement,
          teamHeads: { 1: t1Head as unknown as HTMLElement, 2: t2Head as unknown as HTMLElement },
          teamRows: { 1: t1Rows as unknown as HTMLElement, 2: t2Rows as unknown as HTMLElement },
        },
      });
      ctrl.setVisible(true);

      const sample: ScoreboardInput = {
        mapName: 'pbcup',
        mapTitle: 'Paintball Cup',
        mode: 'koth',
        activeTeamCount: 2,
        scores: { 1: 42, 2: 31 },
        teamColors: { 1: 'red', 2: 'blue' },
        players: [
          { id: 'p1', name: 'Blitz', team: 1, alive: true, kills: 12, deaths: 4, captures: 0, pingMs: 14 },
          { id: 'p2', name: 'Nova', team: 2, alive: true, kills: 9, deaths: 6, captures: 0, pingMs: 19 },
        ],
      };

      expect(ctrl.update(sample)).toBe(true);
      expect(title.textContent).toContain('Paintball Cup (pbcup)');
      expect(title.textContent).toContain('KOTH');
      expect(meta.textContent).toContain('KOTH');
      expect(t1Head.textContent).toContain('SCORE 42');
      expect(t1Head.textContent).toContain('12K');
      expect(t2Head.textContent).toContain('SCORE 31');
      expect(t2Head.textContent).toContain('9K');
      ctrl.dispose();
    } finally {
      if (prevDoc === undefined) delete (globalThis as { document?: unknown }).document;
      else (globalThis as { document?: unknown }).document = prevDoc;
    }
  });

  it('enforces zero backdrop-filter, zero HTML string sinks, zero personal paths, and Vite vendor-three chunking', () => {
    const phase1Files = [
      path.join(REPO_ROOT, 'apps', 'client', 'src', 'visuals', 'remoteInterp.ts'),
      path.join(REPO_ROOT, 'apps', 'client', 'src', 'ui', 'lobbyMenu.ts'),
      path.join(REPO_ROOT, 'apps', 'client', 'src', 'ui', 'controlsPanel.ts'),
      path.join(REPO_ROOT, 'apps', 'client', 'src', 'ui', 'dp2HudWidgets.ts'),
      path.join(REPO_ROOT, 'apps', 'client', 'src', 'ui', 'scoreboardHud.ts'),
      path.join(REPO_ROOT, 'apps', 'client', 'vite.config.ts'),
    ];

    const personalPathRe = /(?:[A-Za-z]:\\Users\\|\/Users\/|\/home\/[a-z0-9_-]+\/)/i;
    const unsafeDomRe = /\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/;
    const backdropRe = /backdrop-filter/i;
    const bareThreeRe = /from\s+['"]three['"]/;

    for (const file of phase1Files) {
      const src = fs.readFileSync(file, 'utf8');
      const rel = path.relative(REPO_ROOT, file);
      expect(personalPathRe.test(src), `${rel} must not contain personal paths`).toBe(false);
      expect(unsafeDomRe.test(src), `${rel} must stay strictly textContent-only`).toBe(false);
      expect(backdropRe.test(src), `${rel} must not introduce backdrop-filter`).toBe(false);
      expect(bareThreeRe.test(src), `${rel} must not import bare 'three'`).toBe(false);
    }

    // remoteInterp.ts must stay pure math with zero Three.js or DOM dependencies
    const interpSrc = fs.readFileSync(phase1Files[0], 'utf8');
    expect(interpSrc).not.toMatch(/from\s+['"]three/);
    expect(interpSrc).not.toMatch(/\bdocument\b/);

    // controlsPanel.ts must guard against horizontal overflow on 1280px viewports
    const controlsSrc = fs.readFileSync(phase1Files[2], 'utf8');
    expect(controlsSrc).toContain('overflow-x: hidden');
    expect(controlsSrc).toContain('minmax(0, 1fr)');

    // vite.config.ts must isolate Three.js into vendor-three chunk cleanly
    const viteSrc = fs.readFileSync(phase1Files[5], 'utf8');
    expect(viteSrc).toContain('manualChunks');
    expect(viteSrc).toContain('vendor-three');
  });
});

// ============================================================================
// 3. WAVE 7 PHASE 2 SOLE INTEGRATION REGRESSION GUARDS (main.ts & style.css)
// ============================================================================

describe('Wave 7 Phase 2: Remote Interp Wiring, Lazy Dynamic Imports, Killcam & Input Recovery', () => {
  it('wires remoteInterp.ts, lazy dynamic imports, hardened killcam transitions, and full input resets in main.ts', () => {
    const mainSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'apps', 'client', 'src', 'main.ts'),
      'utf8',
    );
    const styleSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'apps', 'client', 'src', 'style.css'),
      'utf8',
    );

    // 1. Silky 180-360 Hz remote interpolation wired cleanly (zero legacy linear sampleRemoteAtTime)
    expect(mainSrc).toContain("from './visuals/remoteInterp.js'");
    expect(mainSrc).toContain('AdaptiveInterpClock');
    expect(mainSrc).toContain('createRemoteInterpBuffer');
    expect(mainSrc).toContain('pushRemoteInterpSample');
    expect(mainSrc).toContain('sampleRemoteInterpInto');
    expect(mainSrc).toContain('resetRemoteInterpBuffer');
    expect(mainSrc).not.toContain('sampleRemoteAtTime(');

    // 2. Dynamic import() code-splitting for all 4 heavy non-startup subsystems (no eager static value imports!)
    expect(mainSrc).toContain("import('./render/armory/armoryBench.js')");
    expect(mainSrc).toContain("import('./replay/index.js')");
    expect(mainSrc).toContain("import('./ui/matchHeatmapCard.js')");
    expect(mainSrc).toContain("import('./practice/practiceMode.js')");
    expect(mainSrc).toContain("import('./practice/practiceHud.js')");
    expect(mainSrc).toContain("import('./visuals/practiceVfx.js')");
    expect(mainSrc).not.toMatch(/import\s+\{[^}]*ArmoryBenchController[^}]*\}\s+from\s+['"]\.\/render\/armory/);
    expect(mainSrc).not.toMatch(/import\s+\{[^}]*createDemoStudio[^}]*\}\s+from\s+['"]\.\/replay/);
    expect(mainSrc).not.toMatch(/import\s+\{[^}]*MatchHeatmapCardController[^}]*\}\s+from\s+['"]\.\/ui\/index/);

    // 3. Hardened Killcam transition hooks & full blur/visibilitychange/Escape input recovery
    expect(mainSrc).toContain('this.killcam.notifyMapSwitch()');
    expect(mainSrc).toContain('this.killcam.notifyModeSwitch()');
    expect(mainSrc).toContain('this.killcam.notifyRoundReset()');
    expect(mainSrc).toContain('this.killcam.notifyTeamSwitch()');
    expect(mainSrc).toContain("document.addEventListener('visibilitychange'");
    expect(mainSrc).toContain("if (e.code === 'Escape' && !e.repeat)");

    // 4. 1280x720 responsive polish present in style.css with ZERO backdrop-filter after .armory-bench-root
    expect(styleSrc).toContain('@media (max-width: 1366px), (max-height: 760px)');
    const armoryIdx = styleSrc.indexOf('.armory-bench-root');
    expect(armoryIdx).toBeGreaterThan(-1);
    expect(styleSrc.slice(armoryIdx)).not.toMatch(/backdrop-filter\s*:/i);
  });
});
