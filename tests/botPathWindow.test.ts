import { expect, it } from 'vitest';
import { BspCollider, buildBuiltinSpeedballMap } from '../packages/bsp/src/index.js';
import { BspNavGraph } from '../packages/bots/src/index.js';

it('keeps the next steps from the bot, including traversal flags, when a route exceeds its buffers', () => {
  const map = buildBuiltinSpeedballMap();
  const nav = new BspNavGraph(map, new BspCollider(map));
  const start = map.flags[0].origin;
  const goal = map.flags[1].origin;
  const fullIds = new Int32Array(256);
  const fullFlags = new Uint8Array(256);
  const size = nav.findPathInto(start, goal, fullIds, fullFlags);
  expect(size).toBeGreaterThan(4);
  for (const [ids, flags] of [[3, 3], [3, 2], [0, 4], [4, 0], [size, size]]) {
    const prefix = new Int32Array(ids);
    const edges = new Uint8Array(flags);
    const count = nav.findPathInto(start, goal, prefix, edges);
    expect(count).toBe(Math.min(ids, flags));
    expect(prefix.subarray(0, count)).toEqual(fullIds.subarray(0, count));
    expect(edges.subarray(0, count)).toEqual(fullFlags.subarray(0, count));
  }
});
