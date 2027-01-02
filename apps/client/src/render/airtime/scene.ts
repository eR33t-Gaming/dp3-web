import * as T from 'three/webgpu';
import type { BspMapData, BspMaterialDef } from '@dp3/bsp';
import type { AtmospherePresetId } from '../../visuals/atmospherePacks.js';
import {
  applyStaticShadowBounds,
  computeOptimalStaticShadowBounds,
} from '../../visuals/wave2/dynamicShadows.js';
import { buildBspSceneInstant, type BuiltBspScene } from '../bspMesh.js';
import type { Dp3WebGpuEngine } from '../engine.js';
import type { ScreenInput } from '../blitzOpen/screen.js';
import {
  AIRTIME_MOODS,
  AIRTIME_SURFACES,
  airtimeTime,
  fitsAirtime,
  type AirtimeSurfaceKey,
  type AirtimeTime,
} from './layout.js';
import {
  createAirtimeMaterialSet,
  createAirtimeMoodUniforms,
  projectAirtimeUvs,
} from './materials.js';
import { mountAirtimeProps } from './arenaProps.js';
import { AIRTIME_SKIES, prepareAirtimeSky } from './sky.js';

export { airtimeTime, fitsAirtime, type AirtimeTime };
/** Alias matching `blitzOpen/scene.ts` so `main.ts` stays <= 15 lines before `fieldLoader.ts` lands. */
export const arenaTime = airtimeTime;
export const skies = AIRTIME_SKIES;

export type AirtimeLighting = Pick<Dp3WebGpuEngine, 'scene' | 'sunLight' | 'hemiLight' | 'fillLight'>;

export interface FieldDressing<Time extends string> {
  setTime: (time: Time) => void;
  setLow: (low: boolean) => void;
  updateScreen: (snap: ScreenInput | null) => void;
  dispose: () => void;
}

/**
 * Exposes pending field meshes and pooled VFX during WebGPU/WebGL2 shader pre-compilation,
 * immediately restoring visibility and frustum culling flags even on rejection.
 */
export function compileField(
  field: T.Group,
  pools: T.Group[],
  player: T.Group | null,
  compile: () => Promise<boolean>,
): Promise<boolean> {
  const hidden: T.Object3D[] = [];
  const culled: T.Mesh[] = [];
  const expose = (node: T.Object3D) => {
    if (!node.visible) {
      hidden.push(node);
      node.visible = true;
    }
    if (node instanceof T.Mesh && node.frustumCulled) {
      culled.push(node);
      node.frustumCulled = false;
    }
  };
  try {
    expose(field);
    field.traverseVisible(expose);
    for (const pool of pools) pool.traverse(expose);
    if (player) {
      player.traverseVisible(expose);
      field.add(player);
    }
    return compile();
  } finally {
    if (player) field.remove(player);
    for (const mesh of culled) mesh.frustumCulled = true;
    for (const node of hidden) node.visible = false;
  }
}

/**
 * Sky-cube lifecycle owner aligned 1:1 with `fieldScene.ts` (`withFieldSky`):
 * - Stale async fetches never overwrite a newer selection or leak after map change.
 * - Canvas readback/sky preparation failures cleanly fall back to procedural sky.
 */
export function withAirtimeSky<Time extends string>(
  view: FieldDressing<Time>,
  selectTime: (preset: AtmospherePresetId, initial: string | null) => Time,
  skyMap: Readonly<Record<Time, string>>,
  prepare?: (cube: T.CubeTexture, time: Time) => void,
) {
  let ticket = 0;
  let disposed = false;
  let current: T.CubeTexture | null = null;
  let applied: Time | undefined;

  async function light(
    preset: AtmospherePresetId,
    initial: string | null,
    fetchSky: (name: string) => Promise<T.CubeTexture | null>,
    commit: (cube: T.CubeTexture | null) => boolean,
  ): Promise<void> {
    if (disposed) return;
    const id = ++ticket;
    const time = selectTime(preset, initial);
    const wanted = skyMap[time];
    const reuse = applied === time && current !== null;
    let next = reuse ? current : await fetchSky(wanted).catch(() => null);

    if (!reuse && next && !disposed && id === ticket) {
      try {
        prepare?.(next, time);
      } catch (error) {
        next.dispose();
        next = null;
        console.warn('[Airtime] Using procedural sky fallback', error);
      }
    }

    let accepted = false;
    try {
      accepted = !disposed && id === ticket && commit(next);
    } finally {
      if (!accepted && !reuse) next?.dispose();
    }
    if (!accepted) return;
    if (current !== next) current?.dispose();
    applied = time;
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

export type AirtimeView = ReturnType<typeof withAirtimeSky<AirtimeTime>>;

function rememberLighting(engine: AirtimeLighting): () => void {
  const { scene, sunLight: sun, fillLight: fill, hemiLight: hemi } = engine;
  const savedFog = scene.fog?.clone() ?? null;
  const savedBgIntensity = scene.backgroundIntensity;
  const savedLights = [sun, fill, hemi].map((l) => ({
    light: l,
    position: l.position.clone(),
    color: l.color.clone(),
    intensity: l.intensity,
  }));
  const savedGround = hemi.groundColor.clone();
  const savedTarget = sun.target.position.clone();
  const { intensity: shadowIntensity, bias, normalBias, autoUpdate } = sun.shadow;
  const { top, bottom, left, right, near, far } = sun.shadow.camera;

  return () => {
    scene.backgroundIntensity = savedBgIntensity;
    if (scene.fog && savedFog) {
      scene.fog.color.copy(savedFog.color);
      if (scene.fog instanceof T.FogExp2 && savedFog instanceof T.FogExp2) {
        scene.fog.density = savedFog.density;
      }
    }
    for (const item of savedLights) {
      item.light.color.copy(item.color);
      item.light.intensity = item.intensity;
      item.light.position.copy(item.position);
      item.light.updateMatrixWorld();
    }
    hemi.groundColor.copy(savedGround);
    sun.target.position.copy(savedTarget);
    sun.target.updateMatrixWorld();
    Object.assign(sun.shadow, {
      intensity: shadowIntensity,
      bias,
      normalBias,
      autoUpdate,
      needsUpdate: true,
    });
    Object.assign(sun.shadow.camera, { top, bottom, left, right, near, far });
    sun.shadow.camera.updateProjectionMatrix();
  };
}

function resolveSurfaceKey(mesh: T.Mesh): AirtimeSurfaceKey | null {
  const raw =
    (typeof mesh.userData.dp3TexName === 'string' ? mesh.userData.dp3TexName : mesh.name) || '';
  const norm = raw.replace(/\\/g, '/').toLowerCase();
  if (!AIRTIME_SURFACES.has(norm)) return null;
  return norm.slice('pball/'.length) as AirtimeSurfaceKey;
}

/**
 * Dresses an already-built `airtime.bsp` scene group with clean-room high-readability
 * materials, perimeter atmosphere, flush movement cues, and mood-calibrated lighting.
 * Traverses the full scene subtree so nested brush submodels are also skinned.
 */
export function mountAirtime(
  built: Pick<BuiltBspScene, 'group' | 'lightmapAtlas'>,
  engine: AirtimeLighting,
  initial: AirtimeTime = 'day',
  map?: BspMapData,
): FieldDressing<AirtimeTime> | null {
  const bspMeshes: Array<{ mesh: T.Mesh; key: AirtimeSurfaceKey }> = [];
  let hasUnmapped = false;
  built.group.traverse((node) => {
    if (!(node instanceof T.Mesh)) return;
    const key = resolveSurfaceKey(node);
    if (!key) {
      hasUnmapped = true;
      return;
    }
    bspMeshes.push({ mesh: node, key });
  });
  if (bspMeshes.length === 0 || hasUnmapped) return null;

  const root = new T.Group();
  root.name = 'Airtime • Movement Showcase';
  const ownedGeos = new Set<T.BufferGeometry>();
  const ownedMats = new Set<T.Material>();
  const ownedTexs = new Set<T.Texture>();
  const undo: Array<() => void> = [];
  const restoreLighting = rememberLighting(engine);
  let disposed = false;

  const ownTex = <A extends T.Texture>(t: A): A => {
    ownedTexs.add(t);
    return t;
  };
  const ownMat = <M extends T.Material>(m: M): M => {
    ownedMats.add(m);
    return m;
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    root.removeFromParent();
    for (let i = undo.length - 1; i >= 0; i--) undo[i]();
    undo.length = 0;
    restoreLighting();
    root.traverse((obj) => {
      if (obj instanceof T.Mesh) {
        ownedGeos.add(obj.geometry);
        const list = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const m of list) ownedMats.add(m);
      }
    });
    for (const g of ownedGeos) g.dispose();
    for (const m of ownedMats) m.dispose();
    for (const t of ownedTexs) t.dispose();
    ownedGeos.clear();
    ownedMats.clear();
    ownedTexs.clear();
  };

  try {
    const mood = createAirtimeMoodUniforms(initial);
    const palette = createAirtimeMaterialSet(
      built.lightmapAtlas?.texture ?? null,
      mood,
      ownTex,
      ownMat,
    );

    for (const { mesh, key } of bspMeshes) {
      const savedMat = mesh.material;
      const savedGeo = mesh.geometry;
      undo.push(() => {
        mesh.material = savedMat;
        mesh.geometry = savedGeo;
      });
      const projected = projectAirtimeUvs(mesh, key);
      ownedGeos.add(projected);
      mesh.geometry = projected;
      mesh.material = palette.getMaterial(key);
    }

    const props = mountAirtimeProps(root, ownTex, ownMat);
    built.group.add(root);

    const setTime = (mode: AirtimeTime) => {
      if (disposed) return;
      const spec = AIRTIME_MOODS[mode];
      mood.applyMood(mode);
      props.setTime(mode);

      const { scene, sunLight: sun, fillLight: fill, hemiLight: hemi } = engine;
      const sunVec = new T.Vector3(spec.sunDir[0], spec.sunDir[1], spec.sunDir[2]).normalize();
      if (map) {
        const bounds = computeOptimalStaticShadowBounds(map, { sunDirection: sunVec });
        applyStaticShadowBounds(sun, bounds);
      } else {
        sun.position.copy(sun.target.position).add(sunVec.multiplyScalar(68));
      }
      sun.color.setHex(spec.sunColor);
      sun.intensity = spec.sunIntensity;
      sun.shadow.intensity = spec.shadowIntensity;
      sun.shadow.needsUpdate = true;

      hemi.color.setHex(spec.hemiSkyColor);
      hemi.groundColor.setHex(spec.hemiGroundColor);
      hemi.intensity = spec.hemiIntensity;

      fill.position.set(spec.fillPos[0], spec.fillPos[1], spec.fillPos[2]);
      fill.color.setHex(spec.fillColor);
      fill.intensity = spec.fillIntensity;

      scene.backgroundIntensity = spec.backgroundIntensity;
      if (scene.fog instanceof T.FogExp2) {
        scene.fog.color.setHex(spec.fogColor);
        scene.fog.density = spec.fogDensity;
      }
    };

    const setLow = (low: boolean) => {
      if (disposed) return;
      mood.setLow(low);
      props.setLow(low);
    };

    setTime(initial);
    return {
      setTime,
      setLow,
      updateScreen() {},
      dispose,
    };
  } catch (error) {
    dispose();
    throw error;
  }
}

/**
 * Builds the private BSP scene with a scratch sentinel material and skins 100% of
 * visible surfaces. Any layout mismatch, unmapped visible mesh, or material failure
 * disposes all private GPU resources and returns `null` for clean stock BSP fallback.
 */
export function loadAirtime(
  map: BspMapData,
  lookup: Record<string, BspMaterialDef>,
  engine: AirtimeLighting,
  preset: AtmospherePresetId,
  override: string | null = null,
): { built: BuiltBspScene; view: AirtimeView } | null {
  if (!fitsAirtime(map)) return null;
  const initial = airtimeTime(preset, override);
  return buildAirtimeWithTime(map, lookup, engine, initial);
}

/**
 * Drop-in mirror of `blitzOpen/scene.ts`'s `loadArena(map, lookup, engine, time)`
 * for trivial <= 15-line lazy integration into `main.ts` on `ae36415`.
 */
export function loadArena(
  map: BspMapData,
  lookup: Record<string, BspMaterialDef>,
  engine: AirtimeLighting,
  time: AirtimeTime,
): { built: BuiltBspScene; view: AirtimeView } | null {
  if (!fitsAirtime(map)) return null;
  return buildAirtimeWithTime(map, lookup, engine, time);
}

function buildAirtimeWithTime(
  map: BspMapData,
  lookup: Record<string, BspMaterialDef>,
  engine: AirtimeLighting,
  initial: AirtimeTime,
): { built: BuiltBspScene; view: AirtimeView } | null {
  const scratch = new T.MeshStandardNodeMaterial();
  const done = Promise.resolve();
  let releaseBsp: (() => void) | undefined;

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

    const bspGeos = new Set<T.BufferGeometry>();
    built.group.traverse((node) => {
      if (node instanceof T.Mesh) bspGeos.add(node.geometry);
    });
    const freeBsp = () => {
      for (const g of bspGeos) g.dispose();
      built.lightmapAtlas?.texture.dispose();
      built.dirLightmapTexture?.dispose();
    };
    releaseBsp = freeBsp;

    const dressing = mountAirtime(built, engine, initial, map);
    if (!dressing) return null;

    let leftoverScratch = false;
    built.group.traverse((node) => {
      if (node instanceof T.Mesh && node.material === scratch) leftoverScratch = true;
    });
    if (leftoverScratch) {
      dressing.dispose();
      return null;
    }

    const owned = withAirtimeSky(
      {
        ...dressing,
        dispose() {
          dressing.dispose();
          freeBsp();
        },
      },
      airtimeTime,
      AIRTIME_SKIES,
      prepareAirtimeSky,
    );
    releaseBsp = undefined;
    return { built, view: owned };
  } catch (error) {
    console.warn('[Airtime] Falling back to stock BSP', error);
    return null;
  } finally {
    releaseBsp?.();
    scratch.dispose();
  }
}
