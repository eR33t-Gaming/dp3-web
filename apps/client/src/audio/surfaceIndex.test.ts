import { SURF_NODRAW, SURF_SKY, SURF_TRANS33, type BspFace, type Vec3 } from '@dp3/bsp';
import { describe, expect, it } from 'vitest';
import { SurfaceIndex } from './surfaceIndex.js';

function face(texture: string, vertices: Vec3[], normal: Vec3 = [0, 0, 1], surfaceFlags = 0): BspFace {
  return { texture, vertices, normal, surfaceFlags, planeNum: 0, side: 0, texInfo: 0, uvs: [] };
}

function floor(texture: string, z = 0, size = 64): BspFace {
  return face(texture, [[-size, -size, z], [size, -size, z], [size, size, z], [-size, size, z]]);
}

describe('SurfaceIndex', () => {
  it('resolves both sides of signed grid seams within 0.25 Q2 units', () => {
    const index = new SurfaceIndex([floor('pball/w_metal1', -128), floor('grass', 128)]);
    expect(index.lookup(-20, 10, -128.25)).toBe('dirt');
    expect(index.lookup(0, 0, 127.875)).toBe('grass');
    expect(index.lookup(0, 0, 128.251)).toBe('default');
    expect(index.lookup(0, 0, NaN)).toBe('default');
    expect(new SurfaceIndex([]).lookup(1, 2, 3)).toBe('default');
  });

  it('tests the actual tilted polygon, including opposite winding and a repeated vertex', () => {
    const ramp = face('metal4_8', [[0, 0, 0], [0, 16, 0], [0, 16, 0], [16, 0, 16]], [-1, 0, 1]);
    const index = new SurfaceIndex([ramp]);
    expect(index.lookup(4, 4, 4, -4, 0, 4)).toBe('metal_thin');
    expect(index.lookup(4, 4, 4, 1, 0, -1)).toBe('default');
    expect(index.lookup(13, 13, 13)).toBe('default');
  });

  it('rejects ambiguous corners unless a normal or closer plane disambiguates them', () => {
    const wall = face('chainlink', [[0, -5, 0], [0, -5, 5], [0, 5, 5], [0, 5, 0]], [1, 0, 0]);
    for (const faces of [[floor('wood'), wall], [wall, floor('wood')]]) {
      const index = new SurfaceIndex(faces);
      expect(index.lookup(0, 0, 0)).toBe('default');
      expect(index.lookup(0, 0, 0, 1, 0, 0)).toBe('metal_thick');
      expect(index.lookup(0, 0, 0, 0, 0, 1)).toBe('wood_solid');
      expect(index.lookup(0.16, 0, 0.02)).toBe('wood_solid');
    }
    expect(new SurfaceIndex([floor('box'), floor('crate')]).lookup(0, 0, 0)).toBe('wood_plank');
  });

  it('retains only cloneable packed data and caches the original material', () => {
    const f = floor('pball/brl1');
    const index = new SurfaceIndex([f]);
    f.texture = 'grass';
    f.vertices.length = 0;
    const clone = structuredClone(index);
    expect(Object.values(clone).every(ArrayBuffer.isView)).toBe(true);
    expect(SurfaceIndex.restore(clone).lookup(0, 0, 0)).toBe('barrel');
  });

  it('ignores sky, nodraw, and zero-area faces, and respects transparency flags', () => {
    const glass = floor('wood');
    glass.surfaceFlags = SURF_TRANS33;
    const sky = floor('grass');
    sky.surfaceFlags = SURF_SKY;
    const clip = floor('metal');
    clip.surfaceFlags = SURF_NODRAW;
    const line = face('dirt', [[0, 0, 0], [0, 1, 0], [0, 2, 0]]);
    expect(new SurfaceIndex([glass, sky, clip, line]).lookup(0, 0, 0)).toBe('brick');
  });

  it('bounds huge faces and falls back rather than searching partial buckets', () => {
    const huge = new SurfaceIndex([floor('grass', 0, 1e8)]);
    expect(huge.lookup(60000, 10, 0)).toBe('grass');
    expect(huge.lookup(60000, 10, 1)).toBe('default');
    expect(new SurfaceIndex(Array(550).fill(floor('grass'))).lookup(0, 0, 0)).toBe('default');
  });
});
