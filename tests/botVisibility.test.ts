import { describe, expect, it } from 'vitest';
import {
  BspCollider,
  MASK_SHOT,
  buildBuiltinSpeedballMap,
  createTraceResult,
  type Vec3,
} from '../packages/bsp/src/index.js';

describe('Bot visibility rays', () => {
  it('matches full ray hits for solid starts, exits, grazing edges, clear paths and masked brushes', () => {
    const collider = new BspCollider(buildBuiltinSpeedballMap());
    const cases: [Vec3, Vec3][] = [
      [[0, 0, 40], [0, 0, 40]],
      [[0, 0, 40], [0, 0, 160]],
      [[240, 0, 40], [240, 0, 40]],
      [[-500, 0, 40], [500, 0, 40]],
      [[500, 0, 40], [-500, 0, 40]],
      [[-200, 132, 70], [200, 132, 70]],
      [[-200, 132.01, 70], [200, 132.01, 70]],
      [[-800, 0, 180], [800, 0, 180]],
      [[5000, 5000, 40], [5001, 5001, 40]],
    ];
    for (const [start, end] of cases) {
      expect(collider.rayBlocked(start, end)).toBe(collider.traceRay(start, end).hit);
      expect(collider.rayBlocked(start, end, 0)).toBe(false);
    }
  });

  it('keeps nearest-hit data intact across visibility checks in a different direction', () => {
    const collider = new BspCollider(buildBuiltinSpeedballMap());
    const start: Vec3 = [500, 0, 40];
    const end: Vec3 = [-500, 0, 40];
    const expected = collider.traceRay(start, end);
    expect(expected.endpos[0]).toBeCloseTo(440.03125, 5);
    const out = createTraceResult();
    collider.traceRayInto(start, end, MASK_SHOT, out);
    expect(collider.rayBlocked(end, start)).toBe(true);
    expect(collider.rayBlocked([0, 0, 150], [0, 0, 180])).toBe(false);
    expect(out).toEqual(expected);
    expect(collider.traceRayInto(start, end, MASK_SHOT, out)).toEqual(expected);
  });
});
