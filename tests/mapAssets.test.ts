import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MapRepository, resolveSky } from '../apps/server/src/mapRepo.js';
import { SoundEngine } from '../apps/client/src/audio/soundEngine.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function skyInventory() {
  const files = new Set<string>();
  vi.spyOn(fs, 'existsSync').mockImplementation(file => files.has(String(file)));
  return (name: string, ext: string, skip = '') => {
    for (const face of ['lf', 'rt', 'ft', 'bk', 'up', 'dn']) {
      if (face !== skip) files.add(path.join('mount', 'env', name + face + ext));
    }
  };
}

describe('map loading', () => {
  it('prefers the actual look pack over the map name and ignores commented-out execs', () => {
    const add = skyInventory();
    add('dp3sky_demo_a', '.tga');
    add('dp3sky_fields_b', '.tga');
    add('pbsky3', '.jpg');
    const look = '// exec dp3sky_demo_a.cfg\nif ${dp3_look} != 0 then exec dp3sky_fields_b.cfg';
    expect(resolveSky('mount', 'demo', 'pbsky3', look)).toEqual({ sky: 'dp3sky_fields_b', ext: '.tga' });
    expect(resolveSky('mount', 'demo', 'pbsky3', 'sky "pbsky3"\n' + look))
      .toEqual({ sky: 'pbsky3', ext: '.jpg' });
  });

  it('selects a complete cube in one format or the procedural sky', () => {
    const add = skyInventory();
    add('dp3sky_fields_a', '.tga', 'dn');
    add('pbsky3', '.tga', 'lf');
    const choose = () => resolveSky('mount', 'airtime', 'pbsky3', 'exec dp3sky_fields_a.cfg');
    expect(choose()).toEqual({ sky: 'dusk', ext: null });
    add('pbsky3', '.jpg');
    expect(choose()).toEqual({ sky: 'pbsky3', ext: '.jpg' });
  });

  it('sends the parsed map’s entity overlay to the acoustic worker once', () => {
    const post = vi.fn();
    vi.stubGlobal('Worker', class { postMessage = post; terminate() {} });
    const engine = new SoundEngine();
    engine.setMapAmbience('midnight', 'entity text');
    engine.setMapAmbience('midnight', 'entity text');
    expect(post).toHaveBeenCalledOnce();
    expect(post).toHaveBeenCalledWith({ name: 'midnight', entityOverlay: 'entity text' });
    engine.setMapAmbience('airtime');
    expect(post).toHaveBeenLastCalledWith('airtime');
  });

  it('advertises only mounted assets and keeps the built-in map independent', () => {
    const repo = new MapRepository();
    const maps = repo.listCatalog();
    expect(maps.find(m => m.source === 'builtin')).toMatchObject({ recommendedSky: 'dusk' });
    for (const map of maps.filter(m => m.source === 'bsp')) {
      const assets = map.assets!;
      expect(assets.entityOverlay).toBe(map.name !== 'castle1' &&
        !!repo.resolveSafeAssetPath('maps/ent/' + map.name + '.ent'));
      for (const file of assets.retailTextures) expect(repo.resolveSafeAssetPath('textures/' + file)).toBeTruthy();
      if (!assets.skyExtension) continue;
      for (const face of ['lf', 'rt', 'ft', 'bk', 'up', 'dn']) {
        expect(repo.resolveSafeAssetPath('env/' + map.recommendedSky + face + assets.skyExtension)).toBeTruthy();
      }
    }
  });

  it('keeps config files and unrelated overrides private', () => {
    const repo = new MapRepository();
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    vi.spyOn(fs, 'statSync').mockReturnValue({ isFile: () => true } as fs.Stats);
    for (const file of ['dp3sky_fields_a.cfg', 'overrides/example.cfg', 'overrides/test.tga', 'overrides/sub/test_n.tga']) {
      expect(repo.resolveSafeAssetPath(file)).toBeNull();
    }
    if (repo.pballDir) expect(repo.resolveSafeAssetPath('overrides/water7_n.tga')).toBeTruthy();
  });
});
