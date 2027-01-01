import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BspMaterialDef } from '@dp3/bsp';
import { PballAssetLoader } from '../apps/client/src/render/textures.js';

const name = 'pball/stonewal';
const key = 'textures/' + name;
const stone: BspMaterialDef = { key, originalWidth: 512, originalHeight: 512 };

function makeLoader(): PballAssetLoader {
  // Exercise the real cache without a retail mount, image decoder, or network.
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })));
  vi.stubGlobal('document', {
    createElement: () => ({ getContext: () => ({ fillRect() {}, strokeRect() {} }) }),
  });
  const loader = new PballAssetLoader();
  loader.setRetailTextures([]);
  return loader;
}

describe('world material reuse across map changes', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it.each([true, false])('keeps UV scales independent while streaming, remaster first = %s', async first => {
    const loader = makeLoader();
    const load = (hd: boolean) => loader.getStreamingMaterial(name, hd ? { [key]: stone } : {}, true);
    const a = load(first);
    const b = load(!first);
    expect([a.texWidth, a.texHeight]).toEqual(first ? [512, 512] : [256, 256]);
    expect([b.texWidth, b.texHeight]).toEqual(first ? [256, 256] : [512, 512]);
    expect(a.material).not.toBe(b.material);
    await Promise.all([a.streamingDone, b.streamingDone]);
    expect(load(first)).toBe(a);
    expect(load(!first)).toBe(b);
  });

  it('reuses equivalent definitions but distinguishes same-size changes to maps and finish', async () => {
    const loader = makeLoader();
    const load = (def: BspMaterialDef) => loader.getStreamingMaterial(name, { [key]: def }, true);
    const a = load(stone);
    const same = { originalHeight: 512, originalWidth: 512, key };
    expect(loader.getStreamingMaterial('PBALL\\STONEWAL', { [name]: same }, true)).toBe(a);
    const b = load({ ...stone, roughnessOverride: 0.21 });
    const c = load({ ...stone, isLight: true });
    const d = load({ ...stone, textureNormals: 'textures/different.tga' });
    const all = [a, b, c, d];
    expect(new Set(all.map(x => x.material)).size).toBe(4);
    await Promise.all(all.map(x => x.streamingDone));
  });
});
