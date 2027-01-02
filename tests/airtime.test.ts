import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as T from 'three/webgpu';
import { BspCollider, parseBsp } from '@dp3/bsp';
import { buildBspSceneInstant } from '../apps/client/src/render/bspMesh.js';
import {
  MIN_NIGHT_FILL_INTENSITY,
  MIN_NIGHT_HEMI_INTENSITY,
  MIN_NIGHT_SUN_INTENSITY,
} from '../apps/client/src/visuals/atmospherePacks.js';
import {
  AIRTIME_CORRIDORS,
  AIRTIME_COURTYARD_Q2,
  AIRTIME_MOODS,
  AIRTIME_SURFACE_KEYS,
  airtimeTime,
  fitsAirtime,
  layoutSignature,
  oppositeQ2,
  q2ToMetres,
} from '../apps/client/src/render/airtime/layout.js';
import { AIRTIME_SURFACE_SPECS } from '../apps/client/src/render/airtime/materials.js';
import { AIRTIME_SKIES, balanceMeridian, prepareAirtimeSky } from '../apps/client/src/render/airtime/sky.js';
import {
  arenaTime,
  compileField,
  loadAirtime,
  loadArena,
  mountAirtime,
  withAirtimeSky,
} from '../apps/client/src/render/airtime/scene.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const AIRTIME_DIR = path.join(REPO_ROOT, 'apps', 'client', 'src', 'render', 'airtime');

afterEach(() => {
  vi.unstubAllGlobals();
});

function createEngineFixture() {
  const engine = {
    scene: new T.Scene(),
    sunLight: new T.DirectionalLight(0xffdcdc, 2.0),
    fillLight: new T.DirectionalLight(0xdcffce, 0.7),
    hemiLight: new T.HemisphereLight(0xa0b0c0, 0x303840, 1.0),
  };
  engine.scene.fog = new T.FogExp2(0x182230, 0.003);
  engine.scene.backgroundIntensity = 0.85;
  return engine;
}

function createSyntheticFieldFixture() {
  const group = new T.Group();
  group.name = 'map_airtime';
  const meshes = new Map<string, T.Mesh>();

  const makeMesh = (texKey: string, parent: T.Object3D = group) => {
    const g = new T.BoxGeometry(2, 2, 2);
    const uvAttr = g.getAttribute('uv');
    g.setAttribute('uv1', uvAttr.clone());
    g.setAttribute('uv2', uvAttr.clone());
    const colors = new Float32Array(g.getAttribute('position').count * 3).fill(1);
    g.setAttribute('color', new T.BufferAttribute(colors, 3));
    const mesh = new T.Mesh(g, new T.MeshStandardMaterial());
    mesh.name = 'pball/' + texKey;
    mesh.userData.dp3TexName = 'pball/' + texKey;
    parent.add(mesh);
    meshes.set(texKey, mesh);
    return mesh;
  };

  for (const key of AIRTIME_SURFACE_KEYS) {
    if (key === 'b_metal1') {
      // Place one surface inside a nested child group to verify full-subtree traverse()
      const nested = new T.Group();
      nested.name = 'nested_submodel_test';
      group.add(nested);
      makeMesh(key, nested);
    } else {
      makeMesh(key);
    }
  }
  return { group, meshes, engine: createEngineFixture() };
}

function stubCanvas() {
  const nop = () => {};
  const gradient = () => ({ addColorStop: nop });
  vi.stubGlobal('document', {
    createElement() {
      const el = {
        width: 0,
        height: 0,
        getContext: () => ctx,
      };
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

describe('Airtime static hygiene, mood contract & readability floors', () => {
  it('contains zero retail asset paths, user paths, or static main.ts coupling', () => {
    const allFiles = fs.readdirSync(AIRTIME_DIR);
    for (const file of allFiles) {
      expect(file, `${file} must be source or docs only`).toMatch(/\.(ts|md)$/);
    }
    const files = allFiles.filter((f) => f.endsWith('.ts'));
    expect(files.sort()).toEqual([
      'arenaProps.ts',
      'layout.ts',
      'materials.ts',
      'scene.ts',
      'sky.ts',
      'wear.ts',
    ]);
    for (const file of files) {
      const src = fs.readFileSync(path.join(AIRTIME_DIR, file), 'utf8');
      expect(src, `${file} has no local machine paths`).not.toMatch(/C:\\Users\\|\/Users\/[A-Za-z]|\/home\/[A-Za-z]/);
      expect(src, `${file} does not bundle retail binary asset URLs`).not.toMatch(
        /['"][^'"]*\.(bsp|wal|tga|wav|pak|md2|md3|iqm|pcx|dm2)['"]/i,
      );
    }
    const mainSrc = fs.readFileSync(path.join(REPO_ROOT, 'apps', 'client', 'src', 'main.ts'), 'utf8');
    expect(mainSrc).toContain("import('./render/airtime/scene.js')");
    expect(mainSrc).not.toMatch(/^\s*import\s+.*render\/airtime/m);
    expect(mainSrc).toMatch(/selectAtmosphere\(\)[\s\S]{0,200}this\.airtimeOverride\s*=\s*null/);
    expect(mainSrc).toMatch(/lightBlitz\([\s\S]{0,350}map\.name === 'airtime' \? this\.airtimeOverride/);
    expect(mainSrc).toContain("this.airtimeOverride === 'stock'");
  });

  it('maps atmosphere presets and ?airtimeOpen= overrides cleanly', () => {
    expect(airtimeTime('default')).toBe('day');
    expect(airtimeTime('noon')).toBe('day');
    expect(airtimeTime('dusk')).toBe('dusk');
    expect(airtimeTime('night')).toBe('night');
    expect(airtimeTime('night', 'day')).toBe('day');
    expect(airtimeTime('night', 'noon')).toBe('day');
    expect(airtimeTime('noon', 'dusk')).toBe('dusk');
    expect(airtimeTime('noon', 'night')).toBe('night');
    expect(airtimeTime('dusk', 'invalid')).toBe('dusk');
    expect(arenaTime('night', null)).toBe('night');
  });

  it('enforces competitive night visibility floors and lifted wall/roof reflectance', () => {
    expect(AIRTIME_MOODS.night.sunIntensity).toBeGreaterThanOrEqual(MIN_NIGHT_SUN_INTENSITY);
    expect(AIRTIME_MOODS.night.hemiIntensity).toBeGreaterThanOrEqual(MIN_NIGHT_HEMI_INTENSITY);
    expect(AIRTIME_MOODS.night.fillIntensity).toBeGreaterThanOrEqual(MIN_NIGHT_FILL_INTENSITY);
    // Fixes historically dark metal4_7 walls and pitch-black pball/black roof void
    expect(AIRTIME_SURFACE_SPECS.metal4_7.minAlbedoLuma).toBeGreaterThanOrEqual(0.55);
    expect(AIRTIME_SURFACE_SPECS.metal4_7.lmFloor).toBeGreaterThanOrEqual(0.62);
    expect(AIRTIME_SURFACE_SPECS.black.minAlbedoLuma).toBeGreaterThanOrEqual(0.6);
    expect(AIRTIME_SURFACE_SPECS.black.lmFloor).toBeGreaterThanOrEqual(0.8);
    for (const key of AIRTIME_SURFACE_KEYS) {
      expect(AIRTIME_SURFACE_SPECS[key].minAlbedoLuma).toBeGreaterThanOrEqual(0.44);
    }
    // Verify 180-degree symmetry helper matches Red <-> Blue flag exact positions
    expect(oppositeQ2([-640, 1792, 112])).toEqual([128, -1792, 112]);
  });
});

describe('Airtime sky lifecycle & presentation lifecycle', () => {
  it('smooths meridian exposure steps without altering alpha or smooth slopes', () => {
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

  it('guards against late sky cubes, fetch errors, and sky canvas readback exceptions', async () => {
    const dispose = vi.fn();
    const setTime = vi.fn();
    const view = withAirtimeSky(
      { dispose, setTime, setLow: vi.fn(), updateScreen: vi.fn() },
      airtimeTime,
      AIRTIME_SKIES,
      () => {
        throw new Error('tainted canvas');
      },
    );

    const badCube = new T.CubeTexture();
    const dropBad = vi.spyOn(badCube, 'dispose');
    const commit = vi.fn(() => true);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await view.light('noon', null, async () => badCube, commit);
    expect(dropBad).toHaveBeenCalledOnce();
    expect(commit).toHaveBeenCalledWith(null);
    expect(setTime).toHaveBeenCalledWith('day');
    warn.mockRestore();
    view.dispose();

    // Verify stale async sky fetch cannot overwrite a newer selection
    const setTime2 = vi.fn();
    const dispose2 = vi.fn();
    const view2 = withAirtimeSky(
      { dispose: dispose2, setTime: setTime2, setLow: vi.fn(), updateScreen: vi.fn() },
      airtimeTime,
      AIRTIME_SKIES,
    );
    const stale = new T.CubeTexture();
    const fresh = new T.CubeTexture();
    const dropStale = vi.spyOn(stale, 'dispose');
    const dropFresh = vi.spyOn(fresh, 'dispose');
    let resolveStale!: (c: T.CubeTexture) => void;
    const pending = new Promise<T.CubeTexture>((res) => {
      resolveStale = res;
    });
    const commit2 = vi.fn(() => true);
    const early = view2.light('noon', null, () => pending, commit2);
    await view2.light('night', null, async () => fresh, commit2);
    resolveStale(stale);
    await early;
    expect(dropStale).toHaveBeenCalledOnce();
    expect(dropFresh).not.toHaveBeenCalled();
    expect(commit2).toHaveBeenCalledOnce();
    expect(commit2).toHaveBeenCalledWith(fresh);
    expect(setTime2).toHaveBeenCalledWith('night');

    // Reusing the same mood sky must not re-fetch
    const fetchSpy = vi.fn(async () => new T.CubeTexture());
    await view2.light('night', null, fetchSpy, commit2);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Idempotent dispose drops current cube once
    view2.dispose();
    view2.dispose();
    expect(dropFresh).toHaveBeenCalledOnce();
    expect(dispose2).toHaveBeenCalledOnce();
  });

  it('rejects unmapped meshes and restores scene cleanly if canvas creation fails', () => {
    const { group, engine } = createSyntheticFieldFixture();
    const rogue = new T.Mesh(new T.BoxGeometry(), new T.MeshStandardMaterial());
    rogue.name = 'pball/unknown_surface';
    rogue.userData.dp3TexName = 'pball/unknown_surface';
    group.add(rogue);
    stubCanvas();
    expect(mountAirtime({ group, lightmapAtlas: undefined }, engine, 'day')).toBeNull();
    expect(group.getObjectByName('Airtime • Movement Showcase')).toBeUndefined();

    // Canvas failure rollback check
    group.remove(rogue);
    const wall = group.getObjectByName('pball/metal4_7') as T.Mesh;
    const origMat = wall.material;
    const origGeo = wall.geometry;
    vi.stubGlobal('document', { createElement: () => ({ getContext: () => null }) });
    expect(() => mountAirtime({ group, lightmapAtlas: undefined }, engine, 'day')).toThrow(
      'No canvas context for Airtime',
    );
    expect(wall.material).toBe(origMat);
    expect(wall.geometry).toBe(origGeo);
    expect(engine.sunLight.intensity).toBe(2.0);
  });

  it('skins nested meshes, enforces transparent renderOrder > 0 and <= 6 attrs, supports all 3 moods + Low + idempotent dispose', () => {
    const { group, meshes, engine } = createSyntheticFieldFixture();
    const wall = meshes.get('metal4_7')!;
    const nestedPad = meshes.get('b_metal1')!;
    const origWallMat = wall.material;
    const origWallGeo = wall.geometry;
    const origPadMat = nestedPad.material;
    const origSunPos = engine.sunLight.position.clone();
    const origBg = engine.scene.backgroundIntensity;
    const origDisposed = vi.fn();
    origWallGeo.addEventListener('dispose', origDisposed);
    (origWallMat as T.Material).addEventListener('dispose', origDisposed);

    stubCanvas();
    const dressing = mountAirtime({ group, lightmapAtlas: undefined }, engine, 'day')!;
    expect(dressing).not.toBeNull();
    expect(wall.material).not.toBe(origWallMat);
    expect(nestedPad.material).not.toBe(origPadMat);

    const propRoot = group.getObjectByName('Airtime • Movement Showcase')!;
    expect(propRoot).toBeDefined();

    // Verify all transparent prop meshes have renderOrder > 0 (protects ae36415 paint decals at renderOrder 0)
    // and every geometry across the field stays strictly <= 6 vertex attributes!
    let transparentCount = 0;
    group.traverse((obj) => {
      if (!(obj instanceof T.Mesh)) return;
      const attrCount = Object.keys(obj.geometry.attributes).length;
      expect(attrCount, `${obj.name} vertex attributes <= 6`).toBeLessThanOrEqual(6);
      const mat = obj.material as T.Material;
      if (mat.transparent) {
        transparentCount++;
        expect(obj.renderOrder, `${obj.name} transparent renderOrder > 0`).toBeGreaterThan(0);
      }
    });
    expect(transparentCount).toBeGreaterThanOrEqual(2);

    // Verify all 3 moods + setLow toggling
    const halos = propRoot.getObjectByName('Airtime • floodlight halos')!;
    const net = propRoot.getObjectByName('Airtime • parapet netting')!;
    const skyline = propRoot.getObjectByName('Airtime • horizon skyline')!;
    expect(halos.visible).toBe(false); // Day
    expect(net.visible).toBe(true);
    expect(skyline.visible).toBe(true);

    dressing.setTime('dusk');
    expect(halos.visible).toBe(true);
    expect(engine.sunLight.color.getHex()).toBe(AIRTIME_MOODS.dusk.sunColor);

    dressing.setTime('night');
    expect(halos.visible).toBe(true);
    expect(engine.sunLight.intensity).toBeGreaterThanOrEqual(MIN_NIGHT_SUN_INTENSITY);

    dressing.setLow(true);
    expect(halos.visible).toBe(false);
    expect(net.visible).toBe(false);
    expect(skyline.visible).toBe(false);

    dressing.setLow(false);
    expect(halos.visible).toBe(true);
    expect(net.visible).toBe(true);
    expect(skyline.visible).toBe(true);

    // Verify prepareAirtimeSky gracefully handles mock cube faces
    const mockCube = new T.CubeTexture();
    mockCube.images = Array.from({ length: 6 }, () => document.createElement('canvas'));
    expect(() => prepareAirtimeSky(mockCube, 'dusk')).not.toThrow();

    // Idempotent disposal restores original BSP meshes and lighting cleanly without disposing originals
    const ownedMatDispose = vi.fn();
    (wall.material as T.Material).addEventListener('dispose', ownedMatDispose);
    dressing.dispose();
    dressing.dispose();
    expect(ownedMatDispose).toHaveBeenCalledOnce();
    expect(origDisposed).not.toHaveBeenCalled();
    expect(group.getObjectByName('Airtime • Movement Showcase')).toBeUndefined();
    expect(wall.material).toBe(origWallMat);
    expect(wall.geometry).toBe(origWallGeo);
    expect(nestedPad.material).toBe(origPadMat);
    expect(engine.sunLight.position).toEqual(origSunPos);
    expect(engine.sunLight.intensity).toBe(2.0);
    expect(engine.scene.fog?.color.getHex()).toBe(0x182230);
    expect(engine.scene.backgroundIntensity).toBe(origBg);
  });

  it('compileField restores visibility and frustum culling even on error', async () => {
    const field = new T.Group();
    const pool = new T.Group();
    const player = new T.Group();
    field.visible = pool.visible = false;
    const mesh = new T.Mesh();
    const fx = new T.Mesh();
    fx.visible = false;
    field.add(mesh);
    pool.add(fx);
    const ok = await compileField(field, [pool], player, async () => {
      expect(field.visible).toBe(true);
      expect(pool.visible).toBe(true);
      expect(fx.visible).toBe(true);
      expect(mesh.frustumCulled).toBe(false);
      expect(player.parent).toBe(field);
      return true;
    });
    expect(ok).toBe(true);
    expect(field.visible).toBe(false);
    expect(pool.visible).toBe(false);
    expect(fx.visible).toBe(false);
    expect(mesh.frustumCulled).toBe(true);
    expect(player.parent).toBeNull();

    expect(() =>
      compileField(field, [pool], player, () => {
        throw new Error('driver');
      }),
    ).toThrow('driver');
    expect(field.visible).toBe(false);
    expect(player.parent).toBeNull();
  });
});

describe('Mounted retail airtime.bsp verification', () => {
  const pball = process.env.DP3_PBALL_DIR;
  const bspPath = pball ? path.join(pball, 'maps', 'airtime.bsp') : '';
  const mounted = Boolean(pball && fs.existsSync(bspPath));

  it.skipIf(!mounted)(
    'validates layout signature, 100% visible surface coverage, untouched BSP gameplay, zero corridor occlusion, and clean fallback',
    () => {
      const map = parseBsp(new Uint8Array(fs.readFileSync(bspPath)), 'airtime');

      // 1. Exact layout match & strict rejection of variants
      expect(fitsAirtime(map)).toBe(true);
      expect(layoutSignature(map)).toBe(1960440790);
      expect(fitsAirtime({ ...map, name: 'other' })).toBe(false);
      expect(
        fitsAirtime({
          ...map,
          faces: [{ ...map.faces[0], texture: 'pball/unmapped_custom' }, ...map.faces.slice(1)],
        }),
      ).toBe(false);
      expect(
        fitsAirtime({
          ...map,
          bounds: { ...map.bounds, maxs: [2113, 1984, 896] },
        }),
      ).toBe(false);
      expect(
        fitsAirtime({
          ...map,
          flags: [{ ...map.flags[0], origin: [-641, 1792, 112] }, map.flags[1]],
        }),
      ).toBe(false);

      // 2. Snapshot authoritative gameplay state before remaster mount
      const snapshotGameplay = () =>
        JSON.stringify([map.spawns, map.brushes, map.flags, map.pickups, map.bases, map.submodels]);
      const originalGameplay = snapshotGameplay();
      const collider = new BspCollider(map);

      // Verify all 21 jump arcs & firing lanes are clear in stock BSP collider
      for (const lane of AIRTIME_CORRIDORS) {
        const tr = collider.traceRay(
          [lane.a[0], lane.a[1], lane.a[2]],
          [lane.b[0], lane.b[1], lane.b[2]],
        );
        expect(tr.startsolid, `stock corridor ${lane.name} startsolid`).toBe(false);
        expect(tr.hit, `stock corridor ${lane.name} clear`).toBe(false);
      }

      // 3. Canvas failure falls back cleanly to stock BSP (returns null without throwing)
      const engineFail = createEngineFixture();
      vi.stubGlobal('document', { createElement: () => ({ getContext: () => null }) });
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(loadArena(map, {}, engineFail, 'day')).toBeNull();
      warnSpy.mockRestore();
      expect(engineFail.sunLight.intensity).toBe(2.0);

      // 4. Full remaster load with stubbed 2D canvas
      stubCanvas();
      const engine = createEngineFixture();
      const loaded = loadAirtime(map, {}, engine, 'default', 'day');
      expect(loaded).not.toBeNull();
      const { built, view } = loaded!;

      // 5. Verify 100% visible surface coverage (all 14 textures skinned, 0 scratch, <= 6 attrs)
      //    AND bit-for-bit SHA-256 parity of position/normal/uv1/uv2/index buffers vs stock BSP!
      const hashGeoCore = (g: T.BufferGeometry) => {
        const h = crypto.createHash('sha256');
        for (const attrName of ['position', 'normal', 'uv1', 'uv2'] as const) {
          const a = g.getAttribute(attrName);
          h.update(attrName);
          if (a) h.update(Buffer.from(a.array.buffer, a.array.byteOffset, a.array.byteLength));
        }
        const idx = g.getIndex();
        if (idx) h.update(Buffer.from(idx.array.buffer, idx.array.byteOffset, idx.array.byteLength));
        return h.digest('hex');
      };
      const stockDummy = new T.MeshStandardNodeMaterial();
      const stockBuilt = buildBspSceneInstant(
        map,
        {
          getStreamingMaterial: () => ({
            material: stockDummy,
            texWidth: 256,
            texHeight: 256,
            streamingDone: Promise.resolve(),
          }),
        },
        {},
      );
      const stockHashes = new Map<string, string>();
      stockBuilt.group.traverseVisible((node) => {
        if (node instanceof T.Mesh && typeof node.userData.dp3TexName === 'string') {
          stockHashes.set(node.userData.dp3TexName, hashGeoCore(node.geometry));
        }
      });
      stockDummy.dispose();
      stockBuilt.lightmapAtlas?.texture.dispose();
      stockBuilt.dirLightmapTexture?.dispose();
      stockBuilt.group.traverse((node) => {
        if (node instanceof T.Mesh) node.geometry.dispose();
      });

      const skinnedTextures = new Set<string>();
      const visibleMeshes: T.Mesh[] = [];
      built.group.traverseVisible((node) => {
        if (!(node instanceof T.Mesh)) return;
        visibleMeshes.push(node);
        const attrCount = Object.keys(node.geometry.attributes).length;
        expect(attrCount, `${node.name} attrs <= 6`).toBeLessThanOrEqual(6);
        const texName = node.userData.dp3TexName as string | undefined;
        if (texName) {
          skinnedTextures.add(texName);
          expect((node.material as T.Material).name).toMatch(/^Airtime \/ /);
          expect(hashGeoCore(node.geometry), `${texName} BSP vertex/index/lightmap parity`).toBe(
            stockHashes.get(texName),
          );
        }
      });
      expect(skinnedTextures.size).toBe(AIRTIME_SURFACE_KEYS.length);
      expect(built.lightmapAtlas?.size).toBe(512);
      expect(built.lightmapPackedFaces).toBe(2345);

      // 6. Verify ZERO occluding added props in ALL 21 jump arcs & firing lanes!
      const propRoot = built.group.getObjectByName('Airtime • Movement Showcase')!;
      expect(propRoot).toBeDefined();
      built.group.updateMatrixWorld(true);
      const raycaster = new T.Raycaster();
      const propMeshes: T.Mesh[] = [];
      propRoot.traverse((obj) => {
        if (obj instanceof T.Mesh) propMeshes.push(obj);
      });
      expect(propMeshes.length).toBeGreaterThanOrEqual(5);

      for (const lane of AIRTIME_CORRIDORS) {
        const aM = q2ToMetres(lane.a);
        const bM = q2ToMetres(lane.b);
        const origin = new T.Vector3(...aM);
        const target = new T.Vector3(...bM);
        const dir = target.clone().sub(origin);
        const dist = dir.length();
        dir.normalize();
        raycaster.set(origin, dir);
        raycaster.near = 0;
        raycaster.far = dist;
        const hits = raycaster.intersectObjects(propMeshes, false);
        expect(hits.length, `Corridor ${lane.name} (${lane.kind}) must have 0 prop occlusions`).toBe(0);
      }

      // 7. Verify exterior perimeter superstructure stays strictly outside playable courtyard airspace
      const courtyardMinM = q2ToMetres([
        AIRTIME_COURTYARD_Q2.minX,
        AIRTIME_COURTYARD_Q2.maxY,
        AIRTIME_COURTYARD_Q2.minZ,
      ]);
      const courtyardMaxM = q2ToMetres([
        AIRTIME_COURTYARD_Q2.maxX,
        AIRTIME_COURTYARD_Q2.minY,
        700,
      ]);
      for (const name of [
        'Airtime • perimeter superstructure',
        'Airtime • parapet netting',
        'Airtime • horizon skyline',
      ]) {
        const mesh = propRoot.getObjectByName(name) as T.Mesh;
        expect(mesh, name).toBeDefined();
        const pos = mesh.geometry.getAttribute('position');
        let insideCourtyard = 0;
        for (let i = 0; i < pos.count; i++) {
          const x = pos.getX(i);
          const y = pos.getY(i);
          const z = pos.getZ(i);
          if (
            x > courtyardMinM[0] + 0.05 &&
            x < courtyardMaxM[0] - 0.05 &&
            z > courtyardMinM[2] + 0.05 &&
            z < courtyardMaxM[2] - 0.05 &&
            y > courtyardMinM[1] + 0.05 &&
            y < courtyardMaxM[1] - 0.05
          ) {
            insideCourtyard++;
          }
        }
        expect(insideCourtyard, `${name} must have 0 vertices inside courtyard airspace`).toBe(0);
      }

      // 8. Exercise sky/mood transitions + setLow + untouched gameplay + clean disposal
      const lmDispose = vi.spyOn(built.lightmapAtlas!.texture, 'dispose');
      view.setLow(true);
      view.setLow(false);
      expect(snapshotGameplay()).toBe(originalGameplay);
      view.dispose();
      view.dispose();
      expect(lmDispose).toHaveBeenCalledOnce();
      expect(snapshotGameplay()).toBe(originalGameplay);
      expect(engine.sunLight.intensity).toBe(2.0);
    },
  );
});
