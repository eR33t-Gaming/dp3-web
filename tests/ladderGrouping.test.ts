import { expect, it } from 'vitest';
import {
  BspCollider,
  CONTENTS_LADDER,
  CONTENTS_SOLID,
  buildBuiltinSpeedballMap,
  type BspBrush,
  type Vec3,
} from '../packages/bsp/src/index.js';
import { BspNavGraph, EDGE_LADDER } from '../packages/bots/src/index.js';

it('keeps nearby ladder approaches separate while grouping vertically spaced rungs', () => {
  const ladders = [[-64, 128], [64, 224]] as const;
  const brushes: BspBrush[] = [];
  function box(mins: Vec3, maxs: Vec3, contents = CONTENTS_SOLID) {
    const brush: BspBrush = { index: brushes.length, mins, maxs, contents, sides: [] };
    for (let axis = 0; axis < 3; axis++) {
      for (const sign of [-1, 1]) {
        const normal: Vec3 = [0, 0, 0];
        normal[axis] = sign;
        const dist = sign === 1 ? maxs[axis] : -mins[axis];
        brush.sides.push({ plane: { normal, dist, type: axis }, surfaceFlags: 0 });
      }
    }
    brushes.push(brush);
  }

  box([-128, -160, -32], [160, 160, 0]);
  // The two sets of rungs have a 32-unit horizontal gap and reach different decks.
  for (const [y, height] of ladders) {
    box([48, y - 48, height - 8], [160, y + 48, height]);
    for (let z = 0; z < height; z += 32) {
      box([0, y - 48, z], [16, y + 48, z + 16], CONTENTS_LADDER | CONTENTS_SOLID);
    }
  }

  const map = { ...buildBuiltinSpeedballMap(), brushes, spawns: [], pickups: [], flags: [], bases: [] };
  const nav = new BspNavGraph(map, new BspCollider(map));
  for (const [y, height] of ladders) {
    const ids = new Int32Array(8);
    const flags = new Uint8Array(8);
    const steps = nav.findPathInto([40, y, 26], [40, y, height + 26], ids, flags);
    expect(steps).toBeGreaterThan(0);
    const last = steps - 1;
    expect(flags[last] & EDGE_LADDER).toBe(EDGE_LADDER);
    expect(nav.nodeY[ids[last]]).toBe(y);
    expect(nav.nodeZ[ids[last]]).toBeCloseTo(height + 26, 0);
  }
});
