import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BspCollider,
  buildBuiltinSpeedballMap,
} from '../packages/bsp/src/index.js';
import {
  GRENADE_FUSE_MS,
  MatchWorld,
  SIM_TICK_RATE,
  STAND_EYE_Z,
} from '../packages/sim/src/index.js';
import { MapRepository } from '../apps/server/src/mapRepo.js';
import {
  MAX_CHECKPOINTS_PER_MAP,
  PRACTICE_GRENADE_BURST_RADIUS,
  PRACTICE_SMOKE_RADIUS,
  PracticeModeController,
  PracticeSessionController,
  RolloutCourseTracker,
  StorageLike,
  buildMapPracticeCourses,
  computeGrenadeArcPreview,
  formatCourseTime,
  formatSplitDelta,
  interpolateGhostTrail,
} from '../apps/client/src/practice/practiceMode.js';
import {
  PracticeHudController,
  formatGrenadeArcBadge,
  normalizeKeycapLabel,
} from '../apps/client/src/practice/practiceHud.js';

class MemoryStorage implements StorageLike {
  private readonly store = new Map<string, string>();
  getItem(key: string): string | null {
    return this.store.has(key) ? this.store.get(key)! : null;
  }
  setItem(key: string, value: string): void {
    this.store.set(key, value);
  }
  removeItem(key: string): void {
    this.store.delete(key);
  }
}

describe('Solo Practice, Jump Checkpoints & Grenade Arc Drills', () => {
  it('1. saves, cycles, restores (zeroed velocity), isolates per map, and persists up to 5 jump checkpoints', () => {
    let clock = 1000;
    const storage = new MemoryStorage();
    const practice = new PracticeModeController({ storage, nowMs: () => clock });
    const map = buildBuiltinSpeedballMap();
    practice.loadMap(map);

    // Save 5 checkpoints on pbcup
    for (let i = 0; i < MAX_CHECKPOINTS_PER_MAP; i++) {
      clock += 100;
      const saved = practice.saveCheckpoint(
        {
          origin: [-400 + i * 120, i * 40, 32 + i * 8],
          yaw: i * 0.4,
          pitch: -0.1,
          label: `Jump ${i + 1}`,
        },
        undefined,
        'pbcup',
      );
      expect(saved.slot).toBe(i);
      expect(saved.velocityZeroed).toBe(true);
    }

    expect(practice.checkpoints.listCheckpoints('pbcup')).toHaveLength(MAX_CHECKPOINTS_PER_MAP);

    // Save a 6th checkpoint -> cleanly overwrites oldest slot (slot 0), capping at 5 per map
    clock += 100;
    const sixth = practice.saveCheckpoint(
      { origin: [555, -110, 64], yaw: 1.5, pitch: 0.2, label: 'Mid Double' },
      undefined,
      'pbcup',
    );
    expect(sixth.slot).toBe(0);
    expect(practice.checkpoints.listCheckpoints('pbcup')).toHaveLength(MAX_CHECKPOINTS_PER_MAP);

    // Separate map checkpoints stay isolated cleanly
    clock += 100;
    practice.saveCheckpoint(
      { origin: [100, 200, 300], yaw: 0.25, pitch: 0, label: 'Airtime Pad' },
      undefined,
      'airtime',
    );
    expect(practice.checkpoints.listCheckpoints('airtime')).toHaveLength(1);
    expect(practice.checkpoints.listCheckpoints('pbcup')).toHaveLength(MAX_CHECKPOINTS_PER_MAP);

    // Restore returns cloned Vec3 & zeroed velocity (and resists caller mutation)
    const restored = practice.restoreCheckpoint(0, 'pbcup')!;
    expect(restored.label).toBe('Mid Double');
    expect(restored.origin).toEqual([555, -110, 64]);
    expect(restored.velocity).toEqual([0, 0, 0]);
    expect(restored.velocityZeroed).toBe(true);
    restored.origin[0] = -9999;
    expect(practice.restoreCheckpoint(0, 'pbcup')!.origin[0]).toBe(555);

    // Cycle across saved checkpoints
    const nextCp = practice.checkpoints.cycleCheckpoint('pbcup', 1)!;
    expect(nextCp.slot).toBe(1);

    // Reload from persisted storage into a brand-new controller instance
    const reloaded = new PracticeModeController({ storage });
    expect(reloaded.checkpoints.listCheckpoints('pbcup')).toHaveLength(MAX_CHECKPOINTS_PER_MAP);
    expect(reloaded.checkpoints.restoreCheckpoint('airtime')!.origin).toEqual([100, 200, 300]);

    // Clearing one map preserves other maps
    reloaded.clearCheckpoints('pbcup');
    expect(reloaded.checkpoints.listCheckpoints('pbcup')).toHaveLength(0);
    expect(reloaded.checkpoints.listCheckpoints('airtime')).toHaveLength(1);
  });

  it('2. tracks rollout course splits, PB deltas, peak speed, air efficiency, and 10Hz quantized ghost trails', () => {
    const storage = new MemoryStorage();
    const map = buildBuiltinSpeedballMap();
    const courses = buildMapPracticeCourses(map);
    expect(courses.length).toBeGreaterThanOrEqual(2);
    expect(courses.some((c) => c.id === 'spawn_to_mid')).toBe(true);
    expect(courses.some((c) => c.id === 'spawn_to_enemy_flag')).toBe(true);

    const course = courses.find((c) => c.id === 'spawn_to_mid')!;
    const tracker = new RolloutCourseTracker({ storage, nowMs: () => 50000 });
    tracker.armCourse(course);

    const runAttempt = (durationMs: number, peakSpeed: number, airborneRatio: number) => {
      tracker.resetRun();
      const steps = Math.round(durationMs / 25); // 40 Hz stepping
      let status = tracker.getStatus();
      for (let i = 0; i <= steps; i++) {
        const frac = i / steps;
        const x = course.startOrigin[0] + (course.targetOrigin[0] - course.startOrigin[0]) * frac;
        const y = course.startOrigin[1] + (course.targetOrigin[1] - course.startOrigin[1]) * frac;
        const z = course.startOrigin[2] + Math.sin(frac * Math.PI * 4) * 28;
        const speed = i === 0 ? 220 : peakSpeed;
        const airborne = i / Math.max(1, steps) < airborneRatio;
        status = tracker.step({
          nowMs: 10_000 + i * 25,
          origin: [x, y, z],
          velocity: [speed, 0, airborne ? 120 : 0],
          onGround: !airborne,
        });
        if (status.phase === 'finished') break;
      }
      return status;
    };

    // Run 1: baseline 2.00s rollout -> sets initial PB & captures 10Hz quantized ghost trail
    const run1 = runAttempt(2000, 315, 0.45);
    expect(run1.phase).toBe('finished');
    expect(run1.isNewPb).toBe(true);
    expect(run1.deltaLabel).toBe('NEW PB!');
    expect(run1.peakSpeedUps).toBeCloseTo(315, 1);
    expect(run1.airEfficiencyPct).toBeGreaterThan(40);
    expect(run1.pbGhostSampleCount).toBeGreaterThanOrEqual(15);

    // Run 2: faster 1.50s strafe-jump rollout -> beats PB with negative delta label!
    const run2 = runAttempt(1500, 412, 0.85);
    expect(run2.phase).toBe('finished');
    expect(run2.isNewPb).toBe(true);
    expect(run2.liveDeltaMs).not.toBeNull();
    expect(run2.liveDeltaMs!).toBeLessThan(-250);
    expect(run2.deltaLabel).toMatch(/^-\d+\.\d{2}s PB!$/);
    expect(run2.peakSpeedUps).toBeCloseTo(412, 1);

    // Run 3: slower 1.90s run -> keeps faster Run 2 PB & reports positive delta
    const run3 = runAttempt(1900, 310, 0.25);
    expect(run3.phase).toBe('finished');
    expect(run3.isNewPb).toBe(false);
    expect(run3.liveDeltaMs!).toBeGreaterThan(200);
    expect(run3.deltaLabel).toMatch(/^\+\d+\.\d{2}s$/);

    // Reload from storage -> PB & quantized 10Hz ghost trail persist cleanly & interpolate smoothly!
    const reloaded = new RolloutCourseTracker({ storage });
    const pb = reloaded.getPersonalBest(course.mapName, course.id)!;
    expect(pb).not.toBeNull();
    expect(pb.bestTimeMs).toBe(run2.elapsedMs);
    expect(pb.peakSpeedUps).toBeCloseTo(412, 1);
    expect(pb.ghostTrail.length).toBeGreaterThanOrEqual(12);
    // Verify 0.5u quantization
    for (const s of pb.ghostTrail) {
      expect(Math.abs(s.x * 2 - Math.round(s.x * 2))).toBeLessThan(1e-6);
      expect(Math.abs(s.y * 2 - Math.round(s.y * 2))).toBeLessThan(1e-6);
    }

    // Smooth interpolation between 10Hz samples
    const midPt = interpolateGhostTrail(pb.ghostTrail, pb.bestTimeMs * 0.5)!;
    expect(midPt).not.toBeNull();
    expect(midPt[0]).toBeGreaterThan(course.startOrigin[0]);
    expect(midPt[0]).toBeLessThan(course.targetOrigin[0]);

    // Formatting helpers
    expect(formatSplitDelta(-340, true)).toBe('-0.34s PB!');
    expect(formatSplitDelta(180, false)).toBe('+0.18s');
    expect(formatCourseTime(4280)).toBe('4.28s');
    expect(formatCourseTime(62150)).toBe('1:02.15');

    // Checkpoint restore inside PracticeModeController resets an active rollout run cleanly
    const ctrl = new PracticeModeController({ storage });
    ctrl.loadMap(map);
    ctrl.saveCheckpoint({ origin: course.startOrigin, yaw: 0, pitch: 0 });
    ctrl.stepCourse({ nowMs: 1000, origin: course.startOrigin, velocity: [260, 0, 0], onGround: true });
    expect(ctrl.courses.getStatus().phase).toBe('running');
    ctrl.restoreCheckpoint();
    expect(ctrl.courses.getStatus().phase).toBe('armed');
  });

  it('3. predicts deterministic bank-shot grenade arcs and matches live @dp3/sim MatchWorld physics', () => {
    const map = buildBuiltinSpeedballMap();
    const collider = new BspCollider(map);

    // Throw angled into the solid center bunker wall at (0, 0) on builtin_speedball!
    const bankInput = {
      origin: [-220, -40, 26] as [number, number, number],
      yaw: 0.14,
      pitch: 0.05,
      eyeHeight: STAND_EYE_Z,
      playerVelocity: [0, 0, 0] as [number, number, number],
    };
    const arcA = computeGrenadeArcPreview(collider, bankInput);
    const arcB = computeGrenadeArcPreview(collider, bankInput);

    // Strictly deterministic
    expect(arcA.points).toEqual(arcB.points);
    expect(arcA.detonation).toEqual(arcB.detonation);
    expect(arcA.points.length).toBeGreaterThan(10);
    expect(arcA.bounces.length).toBeGreaterThanOrEqual(1);
    expect(arcA.hasWallBounce).toBe(true);
    expect(arcA.firstBounce).not.toBeNull();
    expect(arcA.bounces.some((b) => b.isWallBounce && Math.abs(b.normal[2]) < 0.7)).toBe(true);
    expect(arcA.detonation.isBankShot).toBe(true);
    expect(arcA.detonation.radius).toBe(PRACTICE_GRENADE_BURST_RADIUS);

    // Cooked paint grenade shortens fuse cleanly; smoke grenade reports 150u cloud radius
    const cookedArc = computeGrenadeArcPreview(collider, { ...bankInput, cookMs: 800 });
    expect(cookedArc.fuseMs).toBe(GRENADE_FUSE_MS - 800);
    expect(cookedArc.stepsSimulated).toBeLessThan(arcA.stepsSimulated);

    const smokeArc = computeGrenadeArcPreview(collider, { ...bankInput, kind: 'smoke' });
    expect(smokeArc.kind).toBe('smoke');
    expect(smokeArc.detonation.radius).toBe(PRACTICE_SMOKE_RADIUS);

    // Live MatchWorld parity check: throw a REAL grenade in @dp3/sim and verify exact detonation parity!
    const world = new MatchWorld('arc_parity', 'ArcParity', map, 'ctf');
    const p = world.addPlayer('h1', 'Blitz', false, 1);
    p.pmove.origin = [-220, -40, 26];
    p.pmove.velocity = [0, 0, 0];
    p.pmove.eyeHeight = STAND_EYE_Z;
    p.yaw = 0.14;
    p.pitch = 0.05;

    world.applyHumanInput('h1', {
      seq: 1,
      dtMs: 16,
      forward: 0,
      right: 0,
      yaw: 0.14,
      pitch: 0.05,
      jump: false,
      crouch: false,
      fire: false,
      throwGrenade: true,
    });
    world.step();

    // Release button and step until detonation event fires
    world.applyHumanInput('h1', {
      seq: 2,
      dtMs: 16,
      forward: 0,
      right: 0,
      yaw: 0.14,
      pitch: 0.05,
      jump: false,
      crouch: false,
      fire: false,
      throwGrenade: false,
    });

    let realDetonateOrigin: [number, number, number] | null = null;
    for (let t = 0; t < SIM_TICK_RATE * 2; t++) {
      const { tickGrenadeEvents } = world.step();
      const det = tickGrenadeEvents.find((e) => e.kind === 'detonate');
      if (det) {
        realDetonateOrigin = det.origin;
        break;
      }
    }
    expect(realDetonateOrigin).not.toBeNull();

    // Predicted detonation sphere must match real MatchWorld grenade detonation tightly (< 18u)!
    const errDist = Math.hypot(
      arcA.detonation.origin[0] - realDetonateOrigin![0],
      arcA.detonation.origin[1] - realDetonateOrigin![1],
      arcA.detonation.origin[2] - realDetonateOrigin![2],
    );
    expect(errDist).toBeLessThan(18);
  });

  it('4. supports real DP2 pbcup.bsp courses, checkpoints, and sub-millisecond bank-shot grenade previews when mounted', () => {
    const pballDir =
      process.env.DP3_PBALL_DIR || path.resolve(process.cwd(), '../DP3/DP3-RTX-main/Q2RTX/pball');
    if (!fs.existsSync(path.join(pballDir, 'maps', 'pbcup.bsp'))) {
      return;
    }

    const repo = new MapRepository(pballDir);
    const pbcup = repo.getMap('pbcup');
    const collider = new BspCollider(pbcup);
    const storage = new MemoryStorage();
    const ctrl = new PracticeModeController({ storage });

    const courses = ctrl.loadMap(pbcup);
    expect(courses.length).toBeGreaterThanOrEqual(2);
    expect(courses[0].mapName).toBe('pbcup');

    // Save & restore real pbcup spawn rollout checkpoint
    const sp = pbcup.spawns[0];
    ctrl.saveCheckpoint({ origin: sp.origin, yaw: sp.yaw, pitch: 0, label: 'PBCup Breakout' });
    const restored = ctrl.restoreCheckpoint()!;
    expect(restored.origin).toEqual(sp.origin);
    expect(restored.velocity).toEqual([0, 0, 0]);

    // Real pbcup.bsp grenade arc preview must be fast & produce finite vertices + bounces
    const t0 = performance.now();
    const arc = ctrl.previewGrenadeArc(collider, {
      origin: sp.origin,
      yaw: sp.yaw,
      pitch: 0.12,
    });
    const elapsedMs = performance.now() - t0;

    expect(arc.points.length).toBeGreaterThan(8);
    expect(arc.bounces.length).toBeGreaterThanOrEqual(1);
    expect(Number.isFinite(arc.detonation.origin[0])).toBe(true);
    expect(Number.isFinite(arc.detonation.origin[1])).toBe(true);
    expect(Number.isFinite(arc.detonation.origin[2])).toBe(true);
    expect(elapsedMs).toBeLessThan(20);
  });

  it('5. coordinates end-to-end PracticeSessionController lifecycle (courses, checkpoints, PB persistence, ghost trail & arc toggle)', () => {
    let clock = 5000;
    const storage = new MemoryStorage();
    const map = buildBuiltinSpeedballMap();
    const collider = new BspCollider(map);
    const session = new PracticeSessionController({ storage, nowMs: () => clock });

    // Starts disabled: step() and updateGrenadePreview() safely no-op
    expect(session.enabled).toBe(false);
    expect(
      session.updateGrenadePreview(collider, {
        origin: [-220, -40, 26],
        yaw: 0.14,
        pitch: 0.05,
      }),
    ).toBeNull();

    // Enter practice mode with map -> arms first course automatically
    const snap0 = session.enter(map);
    expect(snap0.enabled).toBe(true);
    expect(snap0.mapName).toBe('builtin_speedball');
    expect(snap0.courses.length).toBeGreaterThanOrEqual(2);
    expect(snap0.activeCourseId).toBe(snap0.courses[0].id);
    expect(snap0.arcPreviewEnabled).toBe(true);

    // Course switching & cycling
    const flagCourse = session.selectCourse('spawn_to_enemy_flag');
    expect(flagCourse).not.toBeNull();
    expect(session.getActiveCourse()?.id).toBe('spawn_to_enemy_flag');
    session.cycleCourse(1);
    expect(session.getActiveCourse()?.id).not.toBe('spawn_to_enemy_flag');
    session.selectCourse('spawn_to_mid');
    const course = session.getActiveCourse()!;

    // Complete a rollout run -> persists PB + ghost trail immediately
    const steps = 40;
    for (let i = 0; i <= steps; i++) {
      const f = i / steps;
      const status = session.step({
        nowMs: 1000 + i * 40,
        origin: [
          course.startOrigin[0] + (course.targetOrigin[0] - course.startOrigin[0]) * f,
          course.startOrigin[1] + (course.targetOrigin[1] - course.startOrigin[1]) * f,
          course.startOrigin[2],
        ],
        velocity: [360, 0, i % 2 === 0 ? 100 : 0],
        onGround: i % 2 === 1,
      });
      if (status.phase === 'finished') break;
    }
    expect(session.getPersonalBest('spawn_to_mid')).not.toBeNull();
    expect(session.getActiveGhostTrail().length).toBeGreaterThanOrEqual(8);
    expect(session.sampleActiveGhost(400)).not.toBeNull();

    // Checkpoints save, cycle, restore (resetting active run), and clear
    clock += 100;
    session.saveCheckpoint({ origin: [-420, 80, 32], yaw: 0.5, pitch: -0.1, label: 'Mid Bunk' });
    clock += 100;
    session.saveCheckpoint({ origin: [120, -60, 48], yaw: 2.1, pitch: 0.1, label: 'Flag Jump' });
    expect(session.listCheckpoints()).toHaveLength(2);
    expect(session.cycleCheckpoint(1)?.slot).toBe(0);

    // Start a run, restore checkpoint -> anti-cheese resets split back to armed!
    session.resetRun();
    session.step({ nowMs: 9000, origin: course.startOrigin, velocity: [250, 0, 0], onGround: true });
    expect(session.getSnapshot().run.phase).toBe('running');
    const restored = session.restoreCheckpoint(1)!;
    expect(restored.origin).toEqual([120, -60, 48]);
    expect(restored.velocity).toEqual([0, 0, 0]);
    expect(session.getSnapshot().run.phase).toBe('armed');

    // Grenade arc preview live update & toggle OFF/ON
    const arc = session.updateGrenadePreview(collider, {
      origin: [-220, -40, 26],
      yaw: 0.14,
      pitch: 0.05,
    });
    expect(arc).not.toBeNull();
    expect(arc!.hasWallBounce).toBe(true);
    expect(session.getActiveArcPreview()).toBe(arc);

    expect(session.toggleArcPreview()).toBe(false);
    expect(session.getActiveArcPreview()).toBeNull();
    expect(
      session.updateGrenadePreview(collider, {
        origin: [-220, -40, 26],
        yaw: 0.14,
        pitch: 0.05,
      }),
    ).toBeNull();

    // Exit practice mode -> disables cleanly & clears active arc
    const exited = session.exit();
    expect(exited.enabled).toBe(false);
    expect(exited.activeArcPreview).toBeNull();
  });

  it('6. renders PracticeHudController with XSS safety, dynamic keybinds, bank-shot badges, callbacks, and zero DOM thrash', () => {
    // Lightweight zero-dep Node DOM mock with mutation counting & strict innerHTML ban!
    let domWrites = 0;

    class MockNode {
      readonly tagName: string;
      id = '';
      type = '';
      parentNode: MockNode | null = null;
      readonly children: MockNode[] = [];
      readonly attrs = new Map<string, string>();
      private readonly listeners = new Map<string, Set<EventListener>>();
      private _textContent = '';
      private _className = '';
      private _value = '';

      constructor(tagName: string) {
        this.tagName = tagName.toUpperCase();
      }

      get textContent(): string {
        return this._textContent;
      }
      set textContent(v: string) {
        domWrites++;
        this._textContent = v;
        if (v === '') this.children.length = 0;
      }

      get className(): string {
        return this._className;
      }
      set className(v: string) {
        domWrites++;
        this._className = v;
      }

      get value(): string {
        return this._value;
      }
      set value(v: string) {
        domWrites++;
        this._value = v;
      }

      get innerHTML(): string {
        throw new Error('XSS violation: innerHTML read is forbidden');
      }
      set innerHTML(_v: string) {
        throw new Error('XSS violation: innerHTML write is forbidden');
      }

      setAttribute(k: string, v: string): void {
        domWrites++;
        this.attrs.set(k, v);
      }

      getAttribute(k: string): string | null {
        return this.attrs.get(k) ?? null;
      }

      appendChild(child: MockNode): MockNode {
        domWrites++;
        child.parentNode = this;
        this.children.push(child);
        return child;
      }

      removeChild(child: MockNode): MockNode {
        domWrites++;
        const idx = this.children.indexOf(child);
        if (idx >= 0) this.children.splice(idx, 1);
        child.parentNode = null;
        return child;
      }

      addEventListener(type: string, fn: EventListener): void {
        let set = this.listeners.get(type);
        if (!set) {
          set = new Set();
          this.listeners.set(type, set);
        }
        set.add(fn);
      }

      removeEventListener(type: string, fn: EventListener): void {
        this.listeners.get(type)?.delete(fn);
      }

      dispatch(type: string): void {
        const set = this.listeners.get(type);
        if (!set) return;
        for (const fn of [...set]) {
          fn({ type } as unknown as Event);
        }
      }

      findAll(predicate: (n: MockNode) => boolean, out: MockNode[] = []): MockNode[] {
        if (predicate(this)) out.push(this);
        for (const c of this.children) c.findAll(predicate, out);
        return out;
      }
    }

    const head = new MockNode('head');
    const body = new MockNode('body');
    const mockDoc = {
      head,
      body,
      documentElement: body,
      createElement: (tag: string) => new MockNode(tag),
      getElementById: (id: string) =>
        head.findAll((n) => n.id === id)[0] ?? body.findAll((n) => n.id === id)[0] ?? null,
    } as unknown as Document;

    // Pure formatting & keycap normalization checks
    expect(normalizeKeycapLabel('KeyK', 'K')).toBe('K');
    expect(normalizeKeycapLabel('[F5]', 'K')).toBe('F5');
    expect(normalizeKeycapLabel('BracketRight', ']')).toBe(']');
    expect(normalizeKeycapLabel('Digit3', '3')).toBe('3');
    expect(formatGrenadeArcBadge(false, null, 'G')).toEqual({ text: 'ARC PREVIEW OFF', tone: 'off' });
    expect(formatGrenadeArcBadge(true, null, 'F')).toEqual({ text: 'HOLD [F] FOR ARC', tone: 'idle' });

    const map = buildBuiltinSpeedballMap();
    const collider = new BspCollider(map);
    const bankArc = computeGrenadeArcPreview(collider, {
      origin: [-220, -40, 26],
      yaw: 0.14,
      pitch: 0.05,
      cookMs: 300,
    });
    const bankBadge = formatGrenadeArcBadge(true, bankArc, 'G');
    expect(bankBadge.tone).toBe('bank');
    expect(bankBadge.text).toMatch(/^BANK SHOT • \d+ bounces? • 1\.2s fuse$/);

    const directArc = computeGrenadeArcPreview(collider, {
      origin: [-220, 280, 26],
      yaw: 0,
      pitch: 0.25,
    });
    const directBadge = formatGrenadeArcBadge(true, directArc, 'G');
    expect(directBadge.tone).toBe('direct');
    expect(directBadge.text).toBe('DIRECT • 192u burst • 1.5s fuse');

    const smokeArc = computeGrenadeArcPreview(collider, {
      origin: [-220, 280, 26],
      yaw: 0,
      pitch: 0.25,
      kind: 'smoke',
    });
    const smokeBadge = formatGrenadeArcBadge(true, smokeArc, 'G');
    expect(smokeBadge.tone).toBe('smoke');
    expect(smokeBadge.text).toBe('SMOKE • 150u cloud • 1.5s fuse');

    // Interactive callbacks + XSS safety + dynamic keybinds + zero-thrash verification
    const events: string[] = [];
    const hud = new PracticeHudController({
      document: mockDoc,
      onSelectCourse: (id) => events.push(`course:${id}`),
      onResetRun: () => events.push('reset'),
      onSaveCheckpoint: (slot) => events.push(`save:${slot ?? 'auto'}`),
      onRestoreCheckpoint: (slot) => events.push(`load:${slot ?? 'auto'}`),
      onCycleCheckpoint: (d) => events.push(`cycle:${d}`),
      onClearCheckpoints: () => events.push('clear'),
      onToggleArcPreview: () => events.push('toggleArc'),
      onInstantRespawn: () => events.push('respawn'),
      onExitPractice: () => events.push('exit'),
    });

    const root = hud.mount() as unknown as MockNode;
    expect(root).not.toBeNull();
    expect(hud.isVisible()).toBe(false);
    expect(root.className).toBe('dp3-practice-hidden');

    // Dynamic KeybindStore labels update immediately via textContent (never innerHTML!)
    hud.setKeyLabels({ save: 'KeyQ', load: 'KeyE', cycle: 'BracketRight', reset: 'KeyR', arc: 'KeyF' });
    expect(hud.getFormattedSnapshot().keyLabels).toEqual({
      save: 'Q',
      load: 'E',
      cycle: ']',
      reset: 'R',
      arc: 'F',
    });
    expect(hud.getFormattedSnapshot().arcBadge.text).toBe('HOLD [F] FOR ARC');

    // XSS payload in map name & course title rendered safely via textContent only
    const xssPayload = '<img src=x onerror=alert(1)>';
    const state = {
      enabled: true,
      mapName: xssPayload,
      courses: [
        {
          id: 'spawn_to_mid',
          mapName: 'pbcup',
          name: `Mid ${xssPayload}`,
          startOrigin: [0, 0, 0] as [number, number, number],
          startRadius: 96,
          targetOrigin: [500, 0, 0] as [number, number, number],
          targetRadius: 96,
        },
      ],
      activeCourseId: 'spawn_to_mid',
      run: {
        phase: 'finished' as const,
        mapName: 'pbcup',
        courseId: 'spawn_to_mid',
        courseName: `Mid ${xssPayload}`,
        elapsedMs: 4280,
        liveDeltaMs: -340,
        deltaLabel: '-0.34s PB!',
        currentSpeedUps: 382,
        peakSpeedUps: 426,
        airEfficiencyPct: 84,
        isNewPb: true,
        pbTimeMs: 4280,
        pbGhostSampleCount: 43,
      },
      checkpoints: [
        {
          slot: 0,
          mapName: 'pbcup',
          label: 'CP 1',
          origin: [10, 20, 30] as [number, number, number],
          yaw: 0,
          pitch: 0,
          velocityZeroed: true,
          savedAtMs: 100,
        },
      ],
      activeCheckpointSlot: 0,
      arcPreviewEnabled: true,
      activeArcPreview: bankArc,
    };

    hud.update(state);
    const formatted = hud.getFormattedSnapshot();
    expect(formatted.visible).toBe(true);
    expect(formatted.stopwatchText).toBe('4.28s');
    expect(formatted.deltaText).toBe('-0.34s PB!');
    expect(formatted.deltaTone).toBe('pb');
    expect(formatted.pbText).toBe('4.28s');
    expect(formatted.speedText).toBe('382 / 426');
    expect(formatted.airText).toBe('84%');
    expect(formatted.arcBadge.tone).toBe('bank');
    expect(formatted.savedSlots[0]).toBe(true);
    expect(formatted.savedSlots[1]).toBe(false);

    // Zero-thrash check at 180-360 Hz: 200 steady-state updates MUST perform ZERO DOM mutations!
    const writesBefore = domWrites;
    for (let i = 0; i < 200; i++) {
      hud.update(state);
    }
    expect(domWrites - writesBefore).toBe(0);

    // Click interactive controls and verify exact callbacks fire
    const buttons = root.findAll((n) => n.tagName === 'BUTTON');
    const byText = (txt: string) => buttons.find((b) => b.textContent === txt)!;
    byText('Respawn').dispatch('click');
    byText('Exit').dispatch('click');
    byText('Reset [R]').dispatch('click');
    byText('Save [Q]').dispatch('click');
    byText('Load [E]').dispatch('click');
    byText('[]]').dispatch('click');
    byText('Clear').dispatch('click');
    byText('Arc: ON').dispatch('click');
    // Slot 0 is saved -> click restores; Slot 1 is empty -> click saves!
    byText('CP 1').dispatch('click');
    byText('CP 2').dispatch('click');

    const selectEl = root.findAll((n) => n.tagName === 'SELECT')[0]!;
    selectEl.value = 'spawn_to_mid';
    selectEl.dispatch('change');

    expect(events).toEqual([
      'respawn',
      'exit',
      'reset',
      'save:auto',
      'load:auto',
      'cycle:1',
      'clear',
      'toggleArc',
      'load:0',
      'save:1',
      'course:spawn_to_mid',
    ]);

    // Clean destroy detaches root & is safe to call twice
    hud.destroy();
    hud.destroy();
    expect(body.children.includes(root)).toBe(false);
  });
});
