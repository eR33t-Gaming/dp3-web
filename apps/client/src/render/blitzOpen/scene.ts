import * as T from 'three/webgpu';
import type { BspMapData, BspMaterialDef } from '@dp3/bsp';
import { buildBspSceneInstant } from '../bspMesh.js';
import type { AtmospherePresetId } from '../../visuals/atmospherePacks.js';
import { balanceSky } from './sky.js';
import { compileField } from './warmup.js';
import { mountBlitzOpen, type BlitzTime, type BlitzView } from './index.js';

const surfaces = new Set(
  [
    'pb_gras2',
    'b_metal1',
    'wood1_1',
    'b_wood1',
    'uwall1_4',
    'chainlink1',
    'grave03_4',
    'brick2_1',
    'glass1',
    'b_brl1',
    'b_brt1',
    'r_wood1',
    'r_metal1',
    'brick1_1',
    'r_brl1',
    'r_brt1',
  ].map((name) => 'pball/' + name),
);

// Keep other layouts (including unrelated maps with the same file name) stock.
export function fitsArena(map: BspMapData) {
  if (map.name !== 'blitz' || map.source !== 'bsp' || map.faces.length !== 3344) return false;
  const seen = new Set<string>();
  for (const f of map.faces) {
    if (!surfaces.has(f.texture)) return false;
    seen.add(f.texture);
  }
  const { mins, maxs } = map.bounds;
  return (
    seen.size === surfaces.size &&
    mins[0] === -1088 &&
    maxs[0] === 1088 &&
    mins[1] === -864 &&
    maxs[1] === 864 &&
    mins[2] === -264 &&
    maxs[2] === 576
  );
}

export function arenaTime(preset: AtmospherePresetId, initial?: string | null): BlitzTime {
  if (initial === 'day' || initial === 'dusk' || initial === 'night') return initial;
  return preset === 'noon' ? 'day' : preset === 'night' ? 'night' : 'dusk';
}
export const skies: Record<BlitzTime, string> = {
  day: 'dp3sky_fields_a',
  dusk: 'dp3sky_pbcup_a',
  night: 'dp3sky_mid2_a',
};

// A single field owns its selected sky. An old, slower load must never
// replace a newer selection or leave a cube allocated after a map change.
export function withSky(view: BlitzView) {
  let ticket = 0,
    disposed = false;
  let current: T.CubeTexture | null = null;
  let name = '';
  async function light(
    preset: AtmospherePresetId,
    initial: string | null,
    fetchSky: (name: string) => Promise<T.CubeTexture | null>,
    commit: (cube: T.CubeTexture | null) => boolean,
  ) {
    if (disposed) return;
    const id = ++ticket,
      time = arenaTime(preset, initial),
      wanted = skies[time];
    const reuse = wanted === name && current !== null;
    const next = reuse ? current : await fetchSky(wanted).catch(() => null);
    if (!reuse && next && !disposed && id === ticket && time !== 'night') balanceSky(next);
    if (disposed || id !== ticket || !commit(next)) {
      if (!reuse) next?.dispose();
      return;
    }
    if (current !== next) current?.dispose();
    name = wanted;
    current = next;
    view.setTime(time);
  }
  return {
    compileField,
    setLow: view.setLow,
    updateScreen: view.updateScreen,
    light,
    dispose() {
      if (disposed) return;
      disposed = true;
      current?.dispose();
      current = null;
      view.dispose();
    },
  };
}
export type ArenaView = ReturnType<typeof withSky>;

// The replacement materials cover every surface on the original Blitz layout.
// Preserve BSP UV dimensions and lightmap generation without streaming 16
// unrelated material sets that would be immediately replaced.
export function loadArena(
  map: BspMapData,
  lookup: Record<string, BspMaterialDef>,
  engine: Parameters<typeof mountBlitzOpen>[1],
  time: BlitzTime,
) {
  if (!fitsArena(map)) return null;
  const scratch = new T.MeshStandardNodeMaterial();
  const done = Promise.resolve();
  let release: (() => void) | undefined;
  try {
    const built = buildBspSceneInstant(
      map,
      {
        getStreamingMaterial(name) {
          const def = lookup['textures/' + name] ?? lookup[name];
          return {
            material: scratch,
            texWidth: def?.originalWidth ?? 256,
            texHeight: def?.originalHeight ?? 256,
            streamingDone: done,
          };
        },
      },
      lookup,
    );
    // These buffers belong to this private BSP build. Release the originals
    // after the presentation has put them back, including on fallback.
    const geometries = new Set<T.BufferGeometry>();
    built.group.traverse((node) => {
      if (node instanceof T.Mesh) geometries.add(node.geometry);
    });
    const freeBsp = () => {
      for (const geometry of geometries) geometry.dispose();
      built.lightmapAtlas?.texture.dispose();
      built.dirLightmapTexture?.dispose();
    };
    release = freeBsp;
    const view = mountBlitzOpen(built.group, engine, time);
    if (!view) return null;
    let unused = false;
    built.group.traverseVisible((node) => {
      if (node instanceof T.Mesh && node.material === scratch) unused = true;
    });
    if (unused) {
      view.dispose();
      return null;
    }
    const owned = withSky({
      ...view,
      dispose() {
        view.dispose();
        freeBsp();
      },
    });
    release = undefined;
    return { built, view: owned };
  } finally {
    release?.();
    scratch.dispose();
  }
}
