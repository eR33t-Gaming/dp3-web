import { balanceMeridian } from '../apps/client/src/render/blitzOpen/sky.js';
import { compileField } from '../apps/client/src/render/blitzOpen/warmup.js';
import fs from 'node:fs';
import path from 'node:path';
import { parseBsp } from '@dp3/bsp';
import { arenaTime, withSky, fitsArena, loadArena } from '../apps/client/src/render/blitzOpen/scene.js';
import { createEventScreen, type ScreenInput } from '../apps/client/src/render/blitzOpen/screen.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as T from 'three/webgpu';
import { mountBlitzOpen } from '../apps/client/src/render/blitzOpen/index.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

function fixture() {
  const field = new T.Group();
  const engine = {
    scene: new T.Scene(),
    sunLight: new T.DirectionalLight(0xffdcdc, 2.1),
    fillLight: new T.DirectionalLight(0xdcffce, 0.7),
    hemiLight: new T.HemisphereLight(),
  };
  engine.scene.fog = new T.FogExp2(0x172433, 0.0035);
  const item = (name: string, g: T.BufferGeometry = new T.BoxGeometry()) => {
    const mesh = new T.Mesh(g, new T.MeshStandardMaterial());
    mesh.name = 'pball/' + name;
    mesh.castShadow = true;
    field.add(mesh);
    return mesh;
  };
  // One sideline brace, one interior bunker and a frame that touches a sideline.
  const g = new T.BufferGeometry();
  g.setAttribute(
    'position',
    new T.Float32BufferAttribute(
      [-1, 0, -18.5, 1, 0, -18.5, 2, 4, -18.6, -1, 0, 0, 1, 0, 0, 2, 2, 0, 0, 0, -18.5, 1, 0, -16, 1, 2, -18.5],
      3,
    ),
  );
  g.setIndex([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  g.computeVertexNormals();
  g.setAttribute('uv', new T.Float32BufferAttribute(new Float32Array(18), 2));
  const wood = item('wood1_1', g),
    wire = item('chainlink1');
  const glass = item('glass1'),
    turf = item('pb_gras2');
  item('brick1_1');
  item('brick2_1');
  return { field, engine, wood, wire, glass, turf };
}

function stubCanvas() {
  const nop = () => {};
  const gradient = () => ({ addColorStop: nop });
  vi.stubGlobal('document', {
    createElement() {
      const el = { getContext: () => ctx };
      const ctx: Record<string, unknown> = new Proxy(
        {
          canvas: el,
          createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
          createRadialGradient: gradient,
          createLinearGradient: gradient,
        },
        { get: (o, k) => Reflect.get(o, k) ?? nop },
      );
      return el;
    },
  });
}

describe('Blitz Open presentation', () => {
  it('does not mount on an incompatible field', () => {
    const { engine, field, wire } = fixture();
    field.remove(wire);
    expect(mountBlitzOpen(field, engine)).toBeNull();
    expect(field.getObjectByName('Blitz Open')).toBeUndefined();
  });

  it('restores the original meshes if the browser cannot create a canvas', () => {
    const { engine, field, wood, wire } = fixture();
    const geometry = wood.geometry;
    vi.stubGlobal('document', { createElement: () => ({ getContext: () => null }) });
    expect(() => mountBlitzOpen(field, engine)).toThrow('No canvas context');
    expect(wood.geometry).toBe(geometry);
    expect(wire.visible).toBe(true);
  });

  it.each([false, true])('preserves lanes, original assets and lighting on exit, dusk = %s', (dusk) => {
    const { field, engine, wood, wire, glass, turf } = fixture();
    const saved = {
      g: wood.geometry,
      m: turf.material,
      pos: engine.sunLight.position.clone(),
      bg: engine.scene.backgroundIntensity,
    };
    const owned = vi.fn(),
      original = vi.fn();
    saved.g.addEventListener('dispose', original);
    saved.m.addEventListener('dispose', original);
    stubCanvas();
    const layer = mountBlitzOpen(field, engine, dusk ? 'dusk' : 'day')!;
    expect(layer).not.toBeNull();
    expect(wire.visible).toBe(false);
    expect(glass.castShadow).toBe(false);
    expect(Array.from(wood.geometry.index!.array)).toEqual([3, 4, 5, 6, 7, 8]);
    const net = field.getObjectByName('Blitz • safety net') as T.Mesh;
    const p = net.geometry.getAttribute('position');
    let inBounds = 0;
    for (let i = 0; i < p.count; i++) if (Math.abs(p.getX(i)) < 24 && Math.abs(p.getZ(i)) < 18.5) inBounds++;
    expect(inBounds).toBe(0);
    expect(p.count).toBeGreaterThan(0);
    expect(net.castShadow).toBe(false);
    expect(turf.material).not.toBe(saved.m);
    turf.material.map!.addEventListener('dispose', owned);
    layer.setTime('day');
    expect(field.getObjectByName('Blitz • lamp diffusion')!.parent!.visible).toBe(false);
    layer.setTime('night');
    expect(field.getObjectByName('Blitz • lamp diffusion')!.parent!.visible).toBe(true);
    layer.setLow(true);
    expect(field.getObjectByName('Blitz • lamp diffusion')!.visible).toBe(false);
    layer.dispose();
    layer.dispose();
    expect(owned).toHaveBeenCalledOnce();
    expect(original).not.toHaveBeenCalled();
    expect(field.getObjectByName('Blitz Open')).toBeUndefined();
    expect(wood.geometry).toBe(saved.g);
    expect(turf.material).toBe(saved.m);
    expect(wire.visible).toBe(true);
    expect(glass.castShadow).toBe(true);
    expect(engine.sunLight.position).toEqual(saved.pos);
    expect(engine.sunLight.intensity).toBe(2.1);
    expect(engine.sunLight.shadow.intensity).toBe(1);
    expect(engine.scene.fog?.color.getHex()).toBe(0x172433);
    expect(engine.scene.backgroundIntensity).toBe(saved.bg);
  });
});

describe('Arena integration', () => {
  const pball = process.env.DP3_PBALL_DIR;
  const mounted = pball && fs.existsSync(path.join(pball, 'maps/blitz.bsp'));
  it('blends exposure steps without blurring a smooth slope or changing alpha', () => {
    const d = Uint8ClampedArray.from(
      Array.from({ length: 8 }, (_, i) => [80 + i + (i > 3 ? 24 : 0), i + 4, 14, 212]).flat(),
    );
    balanceMeridian(d, 8, 1);
    expect(d[16] - d[12]).toBe(1);
    expect(d[0]).toBe(80);
    expect(d[28]).toBe(111);
    for (let i = 0; i < 8; i++) {
      expect(Array.from(d.slice(i * 4 + 1, i * 4 + 4))).toEqual([i + 4, 14, 212]);
    }
  });

  it('keeps explicit and saved lighting choices separate', () => {
    expect(arenaTime('default')).toBe('dusk');
    expect(arenaTime('night', 'day')).toBe('day');
    expect(arenaTime('noon', 'invalid')).toBe('day');
    expect(arenaTime('night', null)).toBe('night');
  });
  it('does not let a late sky overwrite a newer choice or a new map', async () => {
    const dispose = vi.fn(),
      setTime = vi.fn();
    const view = withSky({ dispose, setTime, setLow: vi.fn(), updateScreen: vi.fn() });
    const stale = new T.CubeTexture(),
      current = new T.CubeTexture();
    const dropStale = vi.spyOn(stale, 'dispose'),
      dropCurrent = vi.spyOn(current, 'dispose');
    let finish!: (cube: T.CubeTexture) => void;
    const pending = new Promise<T.CubeTexture>((resolve) => {
      finish = resolve;
    });
    const commit = vi.fn(() => true);
    const early = view.light('noon', null, () => pending, commit);
    await view.light('night', null, async () => current, commit);
    finish(stale);
    await early;
    expect(dropStale).toHaveBeenCalledOnce();
    expect(dropCurrent).not.toHaveBeenCalled();
    expect(commit).toHaveBeenCalledOnce();
    expect(commit).toHaveBeenCalledWith(current);
    expect(setTime).toHaveBeenCalledWith('night');
    const fetch = vi.fn(async () => new T.CubeTexture());
    await view.light('night', null, fetch, commit);
    expect(fetch).not.toHaveBeenCalled();
    const finishing = new T.CubeTexture(),
      dropOnExit = vi.spyOn(finishing, 'dispose');
    const last = view.light('dusk', null, async () => finishing, commit);
    view.dispose();
    view.dispose();
    await last;
    expect(dropCurrent).toHaveBeenCalledOnce();
    expect(dropOnExit).toHaveBeenCalledOnce();
    expect(commit).toHaveBeenCalledTimes(2);
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('falls back to the engine sky if the requested cube is unavailable', async () => {
    const setTime = vi.fn();
    const view = withSky({ dispose: vi.fn(), setTime, setLow: vi.fn(), updateScreen: vi.fn() });
    const commit = vi.fn(() => true);
    await view.light(
      'night',
      null,
      async () => {
        throw Error('offline');
      },
      commit,
    );
    expect(commit).toHaveBeenCalledWith(null);
    expect(setTime).toHaveBeenCalledWith('night');
    view.dispose();
  });

  it('only updates the shared screen for a new visible match state', () => {
    stubCanvas();
    const { texture, update } = createEventScreen();
    const snap: ScreenInput = {
      mapName: 'blitz',
      scores: { 1: 1, 2: 2 },
      teamColors: { 1: 'red', 2: 'blue' },
      matchTimeRemainingMs: 60000,
    };
    const initial = texture.version;
    update(null);
    expect(texture.version).toBe(initial);
    update(snap);
    expect(texture.version).toBe(initial + 1);
    for (let n = 0; n < 64; n++) update({ ...snap, matchTimeRemainingMs: 60000 - n * 15 });
    expect(texture.version).toBe(initial + 1);
    snap.scores[1] = 3;
    update(snap);
    update({ ...snap, matchTimeRemainingMs: 59000 });
    expect(texture.version).toBe(initial + 3);
    update({ ...snap, matchOver: true });
    update({ ...snap, activeTeamCount: 4 });
    update(null);
    expect(texture.version).toBe(initial + 5);
    texture.dispose();
  });

  it.skipIf(!mounted)(
    'recognizes the mounted layout, rejects map variants, and leaves gameplay untouched',
    () => {
      const map = parseBsp(new Uint8Array(fs.readFileSync(path.join(pball!, 'maps/blitz.bsp'))), 'blitz');
      expect(fitsArena(map)).toBe(true);
      expect(fitsArena({ ...map, name: 'other' })).toBe(false);
      expect(
        fitsArena({ ...map, faces: [{ ...map.faces[0], texture: 'pball/unmapped' }, ...map.faces.slice(1)] }),
      ).toBe(false);
      expect(fitsArena({ ...map, bounds: { ...map.bounds, maxs: [1089, 864, 576] } })).toBe(false);
      const data = () => JSON.stringify([map.spawns, map.brushes, map.flags, map.pickups, map.bases]);
      const original = data();
      const { engine } = fixture();
      stubCanvas();
      const result = loadArena(map, {}, engine, 'dusk');
      expect(result).not.toBeNull();
      expect(result!.built.group.getObjectByName('Blitz • event screen')).toBeDefined();
      expect(result!.built.group.getObjectByName('pball/chainlink1')?.visible).toBe(false);
      expect(result!.built.lightmapAtlas?.size).toBeGreaterThan(0);
      expect(data()).toBe(original);
      const release = vi.spyOn(result!.built.lightmapAtlas!.texture, 'dispose');
      result!.view.dispose();
      result!.view.dispose();
      expect(release).toHaveBeenCalledOnce();
      expect(data()).toBe(original);
    },
  );
});

describe('Blitz shader warmup', () => {
  it('only exposes the pending field, visible player parts and pooled effects during draw collection', async () => {
    const field = new T.Group(),
      pool = new T.Group(),
      player = new T.Group();
    field.visible = pool.visible = false;
    const effect = new T.Mesh(),
      net = new T.Mesh(),
      hidden = new T.Mesh(),
      jersey = new T.Mesh();
    effect.visible = hidden.visible = false;
    field.add(net);
    pool.add(effect);
    player.add(hidden, jersey);
    const pending = compileField(field, [pool], player, async () => {
      expect(player.parent).toBe(field);
      expect(net.frustumCulled).toBe(false);
      expect(visible()).toEqual([true, true, true, false]);
      expect(jersey.frustumCulled).toBe(false);
      return false;
    });
    function visible() {
      return [field.visible, pool.visible, effect.visible, hidden.visible];
    }
    expect(player.parent).toBeNull();
    expect(net.frustumCulled).toBe(true);
    expect(jersey.frustumCulled).toBe(true);
    expect(visible()).toEqual([false, false, false, false]);
    await expect(pending).resolves.toBe(false);
    expect(() =>
      compileField(field, [pool], player, () => {
        throw Error('driver');
      }),
    ).toThrow('driver');
    expect(visible()).toEqual([false, false, false, false]);
    expect(player.parent).toBeNull();
  });
});
