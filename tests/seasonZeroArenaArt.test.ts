import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FEATURED_DP2_MAPS } from '../apps/server/src/mapRepo.js';

const root = 'apps/client/public/arenas';
const maps = [...FEATURED_DP2_MAPS, 'builtin_speedball'];

describe('Season Zero lobby artwork', () => {
  it.each(['', 'wide'])('covers the entire catalog with distinct WebP renders in arenas/%s', (folder) => {
    const dir = join(root, folder);
    expect(readdirSync(dir).filter(f => f.endsWith('.webp')).sort())
      .toEqual(maps.map(name => name + '.webp').sort());
    const views = new Set<string>();
    for (const name of maps) {
      const image = readFileSync(join(dir, name + '.webp'));
      expect(image.toString('ascii', 0, 4), name).toBe('RIFF');
      expect(image.readUInt32LE(4) + 8, name).toBe(image.length);
      expect(image.toString('ascii', 8, 12), name).toBe('WEBP');
      views.add(image.toString('base64'));
    }
    expect(views.size).toBe(maps.length);
  });
});
