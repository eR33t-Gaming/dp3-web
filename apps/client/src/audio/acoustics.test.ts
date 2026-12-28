import { BspCollider, buildBuiltinSpeedballMap } from '@dp3/bsp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Ballistics, PaintPass } from './ballistics.js';
import { Propagation, restoreGeometry, type AcousticGeometry } from './propagation.js';
import { SurfaceIndex } from './surfaceIndex.js';

// Exercise the structured-clone boundary on a real collider without retail assets.
const map = buildBuiltinSpeedballMap();
const geometry = { collider: new BspCollider(map), surfaces: new SurfaceIndex(map.faces) };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('map acoustics', () => {
  it('resolves materials in Three.js space and separates open, grazing and buried paths', () => {
    const field = new Propagation(restoreGeometry(structuredClone(geometry)));
    expect(field.surface(-620 / 32, 68 / 32, -380 / 32)).toBe('wood_plank');
    const direct = field.sample(-4, 1, 5, 4, 1, 5, 8, true, 0);
    expect(direct).toMatchObject({ gain: 1, delay: 8 / 343, cutoff: Infinity, blocked: false });
    const edge = field.sample(-4, 2.5, 2, 4, 2.5, 2, 8, true, 10);
    expect(edge).toBe(direct); // All output is scratch, consumed synchronously.
    expect(edge).toMatchObject({ gain: 0.55, cutoff: 2900, blocked: true });
    expect(edge.delay).toBeGreaterThan(8 / 343);
    expect(field.sample(-4, 1, 2, 4, 1, 2, 8, true, 20))
      .toMatchObject({ gain: 0.29, cutoff: 1150, blocked: true });
    expect(field.clearFlight(-4, 1, 2, 4, 1, 2)).toBe(false);
    expect(field.sample(-4, 1, 2, -2, 1, 2, 2, false, 30).blocked).toBe(false);
  });

  it('validates a finite return on the bunker and clears it for the next emission', () => {
    const field = new Propagation(geometry);
    const { reflection } = field.sample(0, 1, 20, 2, 1, 20, 2, true, 0);
    expect(reflection.gain).toBeGreaterThan(0);
    expect(reflection.x).toBeCloseTo(1);
    expect(reflection.z).toBeCloseTo(16.875);
    expect(reflection.delay).toBeCloseTo(2 * Math.hypot(1, 20 - reflection.z) / 343, 6);
    expect(field.sample(0, 1, 20, 2, 1, 20, 2, false, 10).reflection.gain).toBe(0);
  });

  it('bounds burst work, preserves direct checks and restores detail next time slice', () => {
    const trace = vi.spyOn(geometry.collider, 'traceRayInto');
    const field = new Propagation(geometry);
    for (let i = 0; i < 6; i++) field.sample(0, 1, 20, 2, 1, 20, 2, true, 0);
    expect(field.sample(-4, 1, 2, 4, 1, 2, 8, true, 1).blocked).toBe(true);
    for (let i = 0; i < 50; i++) field.sample(0, 1, 20, 2, 1, 20, 2, true, 7);
    expect(trace).toHaveBeenCalledTimes(24);
    expect(field.sample(0, 1, 20, 2, 1, 20, 2, true, 8).reflection.gain).toBeGreaterThan(0);
  });

  it('ignores stale workers and keeps distance timing if a map cannot be fetched', () => {
    const jobs: Job[] = [];
    class Job {
      constructor() { jobs.push(this); }
      terminate = vi.fn();
      postMessage = vi.fn();
      onmessage!: (event: { data: AcousticGeometry | null }) => void;
    }
    vi.stubGlobal('Worker', Job);
    const field = new Propagation();
    field.setMap('one');
    field.setMap('two');
    expect(jobs[0].terminate).toHaveBeenCalledOnce();
    jobs[0].onmessage({ data: structuredClone(geometry) });
    expect(field.surface(-620 / 32, 68 / 32, -380 / 32)).toBeUndefined();
    jobs[1].onmessage({ data: structuredClone(geometry) });
    expect(field.surface(-620 / 32, 68 / 32, -380 / 32)).toBe('wood_plank');
    field.setMap('missing');
    jobs[2].onmessage({ data: null });
    expect(field.sample(-4, 1, 2, 4, 1, 2, 8, true, 0))
      .toMatchObject({ delay: 8 / 343, blocked: false, gain: 1 });
  });
});

describe('paint trajectories', () => {
  it('detects crossings between distant endpoints and owns a shared endpoint exactly once', () => {
    const pass = new PaintPass();
    expect(pass.sweep(0, 0, 0, -5, 1, 0, 5, 1, 0, 80)).toBe(true);
    expect(pass).toMatchObject({ x: 0, y: 1, z: 0, distance: 1, vx: 80, rate: 1 });
    expect(pass.pitchShift).toBeGreaterThan(0);
    expect(pass.sweep(0, 0, 0, 2, 1, 0, 0, 1, 0, 80)).toBe(true);
    expect(pass.vx).toBe(-80);
    expect(pass.sweep(0, 0, 0, 0, 1, 0, -2, 1, 0, 80)).toBe(false);
    expect(pass.sweep(0, 0, 0, -1, 5, 0, 1, 5, 0, 80)).toBe(false);
    expect(pass.sweep(0, 0, 0, 0, 1, 0, 0, 1, 0, 80)).toBe(false);
  });

  it('infers only unambiguous trajectories and consumes a report once', () => {
    const balls = new Ballistics();
    const near = () => balls.near(0, 0, 0, -3, 1, 0, 80, 100);
    balls.launch(-11, 1, 0, 0);
    expect(near()).toBe(true);
    expect(balls.pass).toMatchObject({ distance: 1, vx: 80 });
    expect(balls.pass.delay).toBeCloseTo(3 / 80 - 0.032, 6);
    expect(near()).toBe(true);
    expect(balls.pass.vx).toBe(0);
    balls.launch(-11, 1, 0, 0);
    balls.launch(-10, 1, 0, 12);
    expect(near()).toBe(true);
    expect(balls.pass).toMatchObject({ vx: 0, x: -3, delay: 0 });
  });

  it('only suppresses the nearby waves of a known grenade on the current map', () => {
    const balls = new Ballistics();
    balls.burst(2, 1, 4, 100);
    expect(balls.isFragment(2.4, 1, 4, 162)).toBe(true);
    expect(balls.isFragment(2, 1, 4, 99)).toBe(false);
    expect(balls.isFragment(3, 1, 4, 132)).toBe(false);
    expect(balls.isFragment(2, 1, 4, 205)).toBe(false);
    balls.reset();
    expect(balls.isFragment(2, 1, 4, 162)).toBe(false);
  });
});
