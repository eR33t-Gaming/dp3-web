import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as THREE from 'three/webgpu';
import {
  BspCollider,
  buildBuiltinSpeedballMap,
  parseBsp,
} from '../packages/bsp/src/index.js';
import type {
  BreakableShatterEvent,
  BreakableSnapshot,
  DoorSnapshot,
  DroppedItemSnapshot,
  MarkerId,
} from '../packages/sim/src/index.js';
import {
  DEFAULT_PLAYER_IQM_URL,
  IQM_PLAYER_CLIPS,
  IQM_VERSION,
  applyIqmBlendedPoseToBones,
  buildIqmBufferGeometry,
  createIqmSkeleton,
  evaluateIqmPose,
  parseIqm,
  registerLoadedPlayerIqm,
  sampleIqmClipFrame,
} from '../apps/client/src/render/iqmLoader.js';
import {
  createCharacterRig,
  createIqmAthleteMaterial,
} from '../apps/client/src/render/characterRig.js';
import {
  ITEM_MODEL_PATHS,
  MD2_VERSION,
  MD3_VERSION,
  VIEWMODEL_MD3_PATHS,
  buildMd2Geometry,
  buildMergedMd3Geometry,
  extractViewModelHopperMask,
  interpolateMd3Geometry,
  parseMd2,
  parseMd3,
} from '../apps/client/src/render/md3Loader.js';
import {
  FLAG_COLOR_HEX,
  createFirstPersonMarkerRig,
  createGrenadeMesh,
  createWorldFlagMesh,
} from '../apps/client/src/render/models.js';
import {
  ALL_DROPPED_GEAR_KINDS,
  DROPPED_FLAG_TEAM_HEX,
  DroppedGearVfxSystem,
  computeDroppedGearDespawnAlpha,
  registerRealDroppedGearGeometry,
  resolveDroppedGearSubtypeKey,
  stepBallisticDropPhysics,
} from '../apps/client/src/visuals/droppedGearVfx.js';
import {
  WorldPickupsSystem,
  createNormalizedPickupGeometry,
  registerRealPickupGeometry,
  resolvePickupSubtypeKey,
} from '../apps/client/src/visuals/worldPickups.js';
import {
  WorldEntitiesVfxSystem,
  extractFuncModelSpecs,
  normalizeBreakableMaterialKind,
  parsePropMd2,
} from '../apps/client/src/visuals/worldEntitiesVfx.js';
import {
  buildBspSceneInstant,
  extractFuncBreakableModelIndices,
  extractFuncDoorModelIndices,
} from '../apps/client/src/render/bspMesh.js';
import { PballAssetLoader } from '../apps/client/src/render/textures.js';
import {
  Dp3WebGpuEngine,
  extractIntermissionViewpoints,
} from '../apps/client/src/render/engine.js';

const PBALL_DIR =
  process.env.DP3_PBALL_DIR || path.resolve(process.cwd(), '../DP3/DP3-RTX-main/Q2RTX/pball');
const HAS_PBALL = fs.existsSync(path.join(PBALL_DIR, 'maps', 'pbcup.bsp'));

function readPballBytes(relPath: string): Uint8Array | null {
  const full = path.join(PBALL_DIR, relPath);
  if (!fs.existsSync(full)) return null;
  return new Uint8Array(fs.readFileSync(full));
}

function loadRealMap(name: string) {
  const bspPath = path.join(PBALL_DIR, 'maps', `${name}.bsp`);
  if (!fs.existsSync(bspPath)) return null;
  const bytes = new Uint8Array(fs.readFileSync(bspPath));
  const entPath = path.join(PBALL_DIR, 'maps', 'ent', `${name}.ent`);
  const entText =
    name !== 'castle1' && fs.existsSync(entPath) ? fs.readFileSync(entPath, 'latin1') : undefined;
  return parseBsp(bytes, name, entText);
}

function assertAcyclicNodeMaterial(mat: THREE.Material, label: string): void {
  const progKey = mat.customProgramCacheKey();
  expect(typeof progKey, `${label} customProgramCacheKey`).toBe('string');

  const nodeMat = mat as unknown as Record<string, { getCacheKey?: () => number } | null | undefined>;
  for (const slot of [
    'colorNode',
    'opacityNode',
    'emissiveNode',
    'normalNode',
    'roughnessNode',
    'metalnessNode',
    'aoNode',
    'vertexNode',
    'positionNode',
  ]) {
    const node = nodeMat[slot];
    if (node && typeof node.getCacheKey === 'function') {
      const key = node.getCacheKey();
      expect(Number.isFinite(key), `${label}.${slot}.getCacheKey()`).toBe(true);
    }
  }
}

function makeHeadlessLoader(): PballAssetLoader {
  return {
    getStreamingMaterial: () => ({
      material: new THREE.MeshStandardMaterial({ roughness: 0.72, metalness: 0.05 }),
      texWidth: 256,
      texHeight: 256,
      streamingDone: Promise.resolve(),
    }),
  } as unknown as PballAssetLoader;
}

function compileMeshWithWgslNodeBuilder(
  mesh: THREE.Object3D,
  label: string,
): { vertexShader: string; fragmentShader: string } {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(90, 16 / 9, 0.06, 200);
  const sun = new THREE.DirectionalLight(0xffffff, 1.8);
  sun.position.set(10, 20, 10);
  scene.add(sun);
  scene.add(new THREE.HemisphereLight(0xaaccff, 0x332211, 0.8));

  const stubCanvas = {
    width: 1280,
    height: 720,
    style: {},
    getContext: () => null,
    addEventListener: () => {},
    removeEventListener: () => {},
  } as unknown as HTMLCanvasElement;

  const mockRenderer = new THREE.WebGPURenderer({ canvas: stubCanvas });
  (mockRenderer as unknown as { _initialized: boolean })._initialized = true;
  const backend = mockRenderer.backend as unknown as {
    createNodeBuilder: (obj: THREE.Object3D, r: THREE.WebGPURenderer) => {
      scene: THREE.Scene;
      camera: THREE.Camera;
      lightsNode: THREE.LightsNode;
      vertexShader: string;
      fragmentShader: string;
      build: () => void;
    };
    compatibilityMode: boolean;
    getMaxAnisotropy: () => number;
    hasFeature: () => boolean;
    hasCompatibility: () => boolean;
  };
  backend.compatibilityMode = false;
  backend.getMaxAnisotropy = () => 8;
  backend.hasFeature = () => false;
  backend.hasCompatibility = () => false;

  const builder = backend.createNodeBuilder(mesh, mockRenderer);
  builder.scene = scene;
  builder.camera = camera;
  builder.lightsNode = new THREE.LightsNode().setLights([sun]);
  builder.build();

  const vertexShader = String(builder.vertexShader ?? '');
  const fragmentShader = String(builder.fragmentShader ?? '');
  expect(vertexShader.length, `${label} WGSL vertexShader length`).toBeGreaterThan(100);
  expect(fragmentShader.length, `${label} WGSL fragmentShader length`).toBeGreaterThan(100);
  expect(vertexShader, `${label} vertexShader NaN/undefined`).not.toMatch(/\bundefined\b|\bNaN\b/);
  expect(fragmentShader, `${label} fragmentShader NaN/undefined`).not.toMatch(/\bundefined\b|\bNaN\b/);
  return { vertexShader, fragmentShader };
}

function countVisibleMeshes(root: THREE.Object3D): number {
  let n = 0;
  root.traverse((obj) => {
    if ((obj as THREE.Mesh).isMesh && obj.visible) n++;
  });
  return n;
}

describe('Team 3 #1: Real players/male/tris.iqm Skeletal Loader & characterRig.ts', () => {
  it('parses real tris.iqm (1912 verts, 2491 tris, 26 joints, 198 frames, 7 meshes) and evaluates zero-GC poses', () => {
    const bytes = readPballBytes('players/male/tris.iqm');
    if (!bytes) return;

    const iqm = parseIqm(bytes);
    expect(iqm.header.version).toBe(IQM_VERSION);
    expect(iqm.numVertexes).toBe(1912);
    expect(iqm.numTriangles).toBe(2491);
    expect(iqm.joints.length).toBe(26);
    expect(iqm.numFrames).toBe(198);
    expect(iqm.meshes.length).toBe(7);

    // Grounded feet at y=0 and authentic 1.75m player crown height
    expect(iqm.boundsMin[1]).toBeCloseTo(0, 2);
    expect(iqm.boundsMax[1]).toBeCloseTo(1.75, 2);

    // Verify all 23 Q2/DP2 clips produce finite world & skinning matrices
    const clipNames = Object.keys(IQM_PLAYER_CLIPS) as (keyof typeof IQM_PLAYER_CLIPS)[];
    expect(clipNames.length).toBeGreaterThanOrEqual(20);

    const outWorldMats = new Float32Array(iqm.joints.length * 16);
    const outSkinMats = new Float32Array(iqm.joints.length * 16);
    for (const clip of clipNames) {
      const sample = sampleIqmClipFrame(iqm, clip, 0.37);
      evaluateIqmPose(iqm, sample.frameA, sample.frameB, sample.alpha, outWorldMats, outSkinMats);
      for (let i = 0; i < outSkinMats.length; i++) {
        expect(Number.isFinite(outSkinMats[i]), `clip ${clip} skinMat[${i}]`).toBe(true);
      }
    }

    // Verify SkinnedMesh + Skeleton + bone pose blending + elimination overlays
    const skel = createIqmSkeleton(iqm);
    expect(skel.bones.length).toBe(26);
    const sA = sampleIqmClipFrame(iqm, 'run', 0.25);
    const sB = sampleIqmClipFrame(iqm, 'elim_surrender', 0.5);
    applyIqmBlendedPoseToBones(iqm, sA, sB, 0.5, skel.bones, {
      aimPitchRad: 0.15,
      surrenderWeight: 1.0,
    });
    for (const b of skel.bones) {
      expect(Number.isFinite(b.position.x) && Number.isFinite(b.quaternion.w)).toBe(true);
    }

    // Build SkinnedMesh geometry & compile createIqmAthleteMaterial via real WGSLNodeBuilder
    const geom = buildIqmBufferGeometry(iqm);
    const matHandle = createIqmAthleteMaterial({ teamHex: 0xb65cff });
    assertAcyclicNodeMaterial(matHandle.material, 'iqmAthleteMaterial');

    const skinned = new THREE.SkinnedMesh(geom, matHandle.material);
    skinned.add(skel.rootBone);
    skinned.bind(skel.skeleton);
    compileMeshWithWgslNodeBuilder(skinned, 'SkinnedMesh+IqmAthleteMaterial');

    geom.dispose();
    matHandle.material.dispose();
  });

  it('supports standalone procedural fallback, IQM promotion, all 4 team colors + neutral, and elimination poses', () => {
    // 1. Standalone procedural fallback works before IQM cache is populated
    const procRig = createCharacterRig('blue');
    expect(procRig.root).toBeDefined();
    procRig.setPose(false, 1.2, 0.1, null);
    procRig.setEliminatedPose?.('hands_up');
    procRig.setPose(false, 1.2, 0.1, null);
    procRig.setEliminatedPose?.('kneel');
    procRig.setPose(false, 1.2, 0.1, null);
    procRig.setEliminatedPose?.('none');

    for (const col of ['red', 'blue', 'yellow', 'purple', 'neutral'] as const) {
      procRig.setTeamColor(col);
    }
    procRig.dispose?.();

    // 2. Promote rig to real skeletal tris.iqm when retail assets are present
    const bytes = readPballBytes('players/male/tris.iqm');
    if (!bytes) return;
    const iqm = parseIqm(bytes);
    registerLoadedPlayerIqm(iqm, DEFAULT_PLAYER_IQM_URL);

    const iqmRig = createCharacterRig('purple');
    iqmRig.setPose(false, 0.5, 0.0, null);
    expect(iqmRig.isUsingIqm?.()).toBe(true);

    // Body SkinnedMesh draw call count must stay ultra-lean (<= 2 including weapon/gear!)
    let skinnedCount = 0;
    iqmRig.root.traverse((o) => {
      if ((o as THREE.SkinnedMesh).isSkinnedMesh && o.visible) skinnedCount++;
    });
    expect(skinnedCount).toBe(1);

    for (const col of ['red', 'blue', 'yellow', 'purple', 'neutral'] as const) {
      iqmRig.setTeamColor(col);
    }
    for (const pose of ['hands_up', 'kneel', 'none'] as const) {
      iqmRig.setEliminatedPose?.(pose);
      iqmRig.setPose(false, 0.8, 0.05, null);
    }
    const handMat = iqmRig.getRightHandWorldMatrix?.(new THREE.Matrix4());
    expect(handMat).toBeDefined();
    expect(handMat!.elements.every((v) => Number.isFinite(v))).toBe(true);

    iqmRig.dispose?.();
  });
});

describe('Team 3 #2: All-8 Real v_*/tris.md3 Viewmodels, Item MD3/MD2 & models.ts', () => {
  it('parses ALL 8 real v_*/tris.md3 viewmodels, validates v_pgp (10f) & v_trrac (5f) pump interp and 1040-tri hopper masks', () => {
    const markerIds: MarkerId[] = [
      'autococker',
      'automag',
      'pgp',
      'carbine',
      'spyder',
      'stingray',
      'trracer',
      'vm68',
    ];
    if (!HAS_PBALL) return;

    for (const markerId of markerIds) {
      const rel = VIEWMODEL_MD3_PATHS[markerId];
      const bytes = readPballBytes(rel);
      expect(bytes, `missing ${rel}`).not.toBeNull();

      const parsed = parseMd3(bytes!);
      expect(parsed.version).toBe(MD3_VERSION);
      expect(parsed.surfaces.length).toBeGreaterThanOrEqual(1);
      const triCount = parsed.surfaces.reduce((acc, s) => acc + Math.floor(s.indices.length / 3), 0);
      expect(triCount, `${markerId} total triangles`).toBeGreaterThan(500);

      // Verify exact 1,040-tri hopper strip mask on all 7 hopper-fed markers (omitted on tube-fed pgp)
      const hopperMask = extractViewModelHopperMask(parsed);
      if (markerId === 'pgp') {
        expect(parsed.numFrames).toBe(10);
        // Verify zero-GC frame interpolation visibly slides the pump handle!
        const geom = buildMergedMd3Geometry(parsed.surfaces, 0);
        const posArr = geom.getAttribute('position').array as Float32Array;
        const restSnap = posArr.slice();
        interpolateMd3Geometry(parsed, 0, 5, 1.0, geom);
        let maxDelta = 0;
        for (let i = 0; i < posArr.length; i += 3) {
          const d = Math.hypot(
            posArr[i] - restSnap[i],
            posArr[i + 1] - restSnap[i + 1],
            posArr[i + 2] - restSnap[i + 2],
          );
          if (d > maxDelta) maxDelta = d;
        }
        expect(maxDelta, 'v_pgp mid-pump displacement').toBeGreaterThan(0.01);
        geom.dispose();
      } else {
        expect(hopperMask, `${markerId} hopper mask`).not.toBeNull();
        expect(hopperMask!.strippedTriangles, `${markerId} stripped hopper tris`).toBe(1040);
      }

      if (markerId === 'trracer') {
        expect(parsed.numFrames).toBe(5);
        const geom = buildMergedMd3Geometry(parsed.surfaces, 0);
        const posArr = geom.getAttribute('position').array as Float32Array;
        const restSnap = posArr.slice();
        interpolateMd3Geometry(parsed, 0, 3, 1.0, geom);
        let maxDelta = 0;
        for (let i = 0; i < posArr.length; i += 3) {
          const d = Math.hypot(
            posArr[i] - restSnap[i],
            posArr[i + 1] - restSnap[i + 1],
            posArr[i + 2] - restSnap[i + 2],
          );
          if (d > maxDelta) maxDelta = d;
        }
        expect(maxDelta, 'v_trrac mid-pump displacement').toBeGreaterThan(0.01);
        geom.dispose();
      }
    }
  });

  it('parses all 6 item MD3s (hopper, barrel, 4 CO2 tiers) and all 5 item MD2s (6-frame flag, paint/smoke grenades)', () => {
    if (!HAS_PBALL) return;

    const md3Keys = ['hopper', 'barrel', 'co2_12g', 'co2_7oz', 'co2_12oz', 'co2_20oz'] as const;
    for (const key of md3Keys) {
      const rel = ITEM_MODEL_PATHS[key];
      const bytes = readPballBytes(rel);
      expect(bytes, `missing ${rel}`).not.toBeNull();
      const parsed = parseMd3(bytes!);
      expect(parsed.version).toBe(MD3_VERSION);
      const geom = buildMergedMd3Geometry(parsed.surfaces, 0);
      expect(geom.getAttribute('position').count).toBeGreaterThan(10);
      geom.dispose();
    }

    const md2Keys = [
      'flag',
      'grenade_paint_air',
      'grenade_paint_ground',
      'grenade_smoke_air',
      'grenade_smoke_ground',
    ] as const;
    for (const key of md2Keys) {
      const rel = ITEM_MODEL_PATHS[key];
      const bytes = readPballBytes(rel);
      expect(bytes, `missing ${rel}`).not.toBeNull();
      const parsed = parseMd2(bytes!);
      expect(parsed.version).toBe(MD2_VERSION);
      if (key === 'flag') {
        expect(parsed.numFrames).toBeGreaterThanOrEqual(6);
      }
      const geom = buildMd2Geometry(parsed, 0);
      expect(geom.getAttribute('position').count).toBeGreaterThan(10);
      geom.dispose();
    }
  });

  it('exercises FirstPersonMarkerRig (all 8 markers, CO2 swap, dry-fire, noAir) + 4-team flags & grenades cleanly', () => {
    const rig = createFirstPersonMarkerRig('purple');
    const markers: MarkerId[] = [
      'autococker',
      'automag',
      'pgp',
      'carbine',
      'spyder',
      'stingray',
      'trracer',
      'vm68',
    ];
    for (const m of markers) {
      rig.setMarker(m, 'steel');
      expect(rig.getCurrentMarker?.()).toBe(m);
      rig.triggerRecoil(0.8);
      rig.triggerCo2Swap?.('20oz', 450);
      rig.setNoAir?.(true);
      rig.triggerDryFire?.();
      rig.setNoAir?.(false);
      rig.updateHopper?.(0.016, 140, 200, 1.2, 0.2, 0.5, 'purple');
      rig.update(0.016, 260, true, false);
    }

    // 4-team + neutral world flags & paint/smoke grenades (air + ground poses)
    for (const team of ['red', 'blue', 'yellow', 'purple', 'neutral'] as const) {
      expect(FLAG_COLOR_HEX[team]).toBeGreaterThan(0);
      const flag = createWorldFlagMesh(team);
      expect(countVisibleMeshes(flag)).toBeGreaterThanOrEqual(1);
    }
    for (const kind of ['paint', 'smoke'] as const) {
      for (const pose of ['air', 'ground'] as const) {
        const g = createGrenadeMesh(kind, 'yellow', pose);
        expect(countVisibleMeshes(g)).toBeGreaterThanOrEqual(1);
      }
    }
  });
});

describe('Team 3 #3: WorldPickupsSystem & 3D DroppedGearVfxSystem', () => {
  it('promotes real .md3/.md2 geometries in WorldPickupsSystem on pbcup & works standalone', () => {
    const pickupsSys = new WorldPickupsSystem();

    // Standalone builtin_speedball works with 0 errors + acyclic TSL materials + WGSL compile
    const builtin = buildBuiltinSpeedballMap();
    pickupsSys.setMap(builtin, new BspCollider(builtin));
    pickupsSys.update(0.016);
    expect(pickupsSys.getStats().totalPickups).toBeGreaterThan(0);

    let checkedMats = 0;
    pickupsSys.group.traverse((obj) => {
      expect(obj instanceof THREE.InstancedMesh, `worldPickups ${obj.name} must not use InstancedMesh`).toBe(false);
      if ((obj as THREE.Mesh).isMesh && obj.visible) {
        assertAcyclicNodeMaterial((obj as THREE.Mesh).material as THREE.Material, `worldPickups.${obj.name}`);
        compileMeshWithWgslNodeBuilder(obj, `worldPickups.${obj.name}`);
        checkedMats++;
      }
    });
    expect(checkedMats).toBeGreaterThanOrEqual(2);

    // Promote real item MD3/MD2 geometries on pbcup.bsp when mounted
    const pbcup = loadRealMap('pbcup');
    const hopperBytes = readPballBytes(ITEM_MODEL_PATHS.hopper);
    const barrelBytes = readPballBytes(ITEM_MODEL_PATHS.barrel);
    const co2Bytes = readPballBytes(ITEM_MODEL_PATHS.co2_20oz);
    const grenBytes = readPballBytes(ITEM_MODEL_PATHS.grenade_paint_ground);
    if (pbcup && hopperBytes && barrelBytes && co2Bytes && grenBytes) {
      const gHopper = createNormalizedPickupGeometry(buildMergedMd3Geometry(parseMd3(hopperBytes).surfaces, 0), { targetExtent: 0.42 });
      const gBarrel = createNormalizedPickupGeometry(buildMergedMd3Geometry(parseMd3(barrelBytes).surfaces, 0), { targetExtent: 0.52 });
      const gCo2 = createNormalizedPickupGeometry(buildMergedMd3Geometry(parseMd3(co2Bytes).surfaces, 0), { targetExtent: 0.44 });
      const gGren = createNormalizedPickupGeometry(buildMd2Geometry(parseMd2(grenBytes), 0), { targetExtent: 0.30 });

      registerRealPickupGeometry(resolvePickupSubtypeKey('hopper', '300'), gHopper);
      registerRealPickupGeometry(resolvePickupSubtypeKey('barrel', 'steel'), gBarrel);
      registerRealPickupGeometry(resolvePickupSubtypeKey('co2', '20oz'), gCo2);
      registerRealPickupGeometry(resolvePickupSubtypeKey('grenade', 'paint'), gGren);

      pickupsSys.setMap(pbcup, new BspCollider(pbcup));
      pickupsSys.update(0.016);
      const st = pickupsSys.getStats();
      expect(st.totalPickups).toBeGreaterThan(0);
    }
    pickupsSys.dispose();
  });

  it('DroppedGearVfxSystem guarantees 0 draw calls idle, handles all DroppedItemSnapshot kinds/4-teams, ballistic settle, fade, elim drops, and WGSLNodeBuilder compile', () => {
    const drops = new DroppedGearVfxSystem({ initialPreset: 'esports' });
    expect(ALL_DROPPED_GEAR_KINDS.length).toBeGreaterThanOrEqual(7);
    expect(Object.keys(DROPPED_FLAG_TEAM_HEX)).toEqual(expect.arrayContaining(['red', 'blue', 'yellow', 'purple', 'neutral']));

    // Zero InstancedMesh anywhere inside group!
    drops.group.traverse((obj) => {
      expect(obj instanceof THREE.InstancedMesh, `droppedGear ${obj.name} must not use InstancedMesh`).toBe(false);
    });

    // Real WGSLNodeBuilder compile on BOTH droppedGear item & ring materials across presets
    for (const preset of ['raw', 'esports', 'ultra'] as const) {
      drops.setPreset(preset);
      assertAcyclicNodeMaterial(drops.itemMaterial, `droppedGear.item.${preset}`);
      assertAcyclicNodeMaterial(drops.ringMaterial, `droppedGear.rings.${preset}`);
    }
    drops.setPreset('esports');
    const sampleItemMesh = new THREE.Mesh(
      createNormalizedPickupGeometry(new THREE.BoxGeometry(0.3, 0.3, 0.3), { targetExtent: 0.4 }),
      drops.itemMaterial,
    );
    // Attach instanced attrs matching DroppedGearVfxSystem geometry contract via live active drop
    const builtin = buildBuiltinSpeedballMap();
    drops.setMap(builtin, new BspCollider(builtin));

    // 1. Strictly 0 draw calls when idle
    drops.syncDrops([], 0.016);
    let st = drops.getStats();
    expect(st.visible).toBe(false);
    expect(st.activeDrawCalls).toBe(0);
    expect(st.activeItems).toBe(0);

    // Promote a real flag MD2 if present
    const flagBytes = readPballBytes(ITEM_MODEL_PATHS.flag);
    if (flagBytes) {
      const flagGeom = createNormalizedPickupGeometry(buildMd2Geometry(parseMd2(flagBytes), 0), {
        targetExtent: 0.9,
        anchorBottom: true,
      });
      registerRealDroppedGearGeometry(resolveDroppedGearSubtypeKey('flag', 'flag'), flagGeom);
    }

    // 2. Sync all @dp3/sim DroppedItemSnapshot kinds including 4-team flags
    const snapshots: DroppedItemSnapshot[] = [
      { id: 1, kind: 'marker', subtype: 'autococker', origin: [-100, 0, 64], velocity: [60, 20, 120], yaw: 0.5, grounded: false, ttlMs: 25_000 },
      { id: 2, kind: 'hopper', subtype: '300', origin: [-40, 20, 64], velocity: [-40, 30, 110], yaw: 1.0, grounded: false, ttlMs: 25_000 },
      { id: 3, kind: 'barrel', subtype: 'steel', origin: [0, -20, 64], velocity: [20, -40, 90], yaw: 1.5, grounded: false, ttlMs: 25_000 },
      { id: 4, kind: 'co2', subtype: '20oz', origin: [40, 10, 64], velocity: [10, 10, 80], yaw: 2.0, grounded: false, ttlMs: 25_000 },
      { id: 5, kind: 'grenade', subtype: 'paint', origin: [80, 0, 64], velocity: [0, 0, 40], yaw: 0, grounded: false, ttlMs: 25_000 },
      { id: 6, kind: 'smoke', subtype: 'smoke', origin: [120, 0, 64], velocity: [0, 0, 40], yaw: 0, grounded: false, ttlMs: 25_000 },
      { id: 7, kind: 'flag', subtype: 'flag', team: 3, color: 'yellow', origin: [160, 0, 64], velocity: [0, 0, 0], yaw: 0, grounded: true, ttlMs: 25_000 },
      { id: 8, kind: 'flag', subtype: 'flag', team: 4, color: 'purple', origin: [200, 0, 64], velocity: [0, 0, 0], yaw: 0, grounded: true, ttlMs: 1_000 },
    ];
    drops.syncDrops(snapshots, 0.016);
    st = drops.getStats();
    expect(st.visible).toBe(true);
    expect(st.activeItems).toBe(8);
    expect(st.activeDrawCalls).toBeGreaterThanOrEqual(2);

    // Real WGSLNodeBuilder compile on actual live meshes in drops.group
    let compiledAny = 0;
    drops.group.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh && obj.visible) {
        compileMeshWithWgslNodeBuilder(obj, `droppedGear.${obj.name}`);
        compiledAny++;
      }
    });
    expect(compiledAny).toBeGreaterThanOrEqual(2);

    // 3. Ballistic settle & final-2s despawn fade curve
    const phys = {
      x: 0,
      y: 2.0,
      z: 0,
      vx: 2.0,
      vy: 1.5,
      vz: 0,
      yaw: 0,
      pitch: 0.4,
      roll: 0.3,
      spinX: 4.0,
      spinY: 2.0,
      spinZ: 3.0,
      restPitch: 0,
      restRoll: 0,
      settled: false,
      bounces: 0,
    };
    for (let i = 0; i < 120; i++) stepBallisticDropPhysics(phys, 0.016, 0.0, 0.15);
    expect(phys.settled).toBe(true);
    expect(phys.bounces).toBeGreaterThanOrEqual(1);
    expect(phys.y).toBeCloseTo(0.15, 2);

    expect(computeDroppedGearDespawnAlpha(15_000)).toBe(1);
    expect(computeDroppedGearDespawnAlpha(1_000)).toBeGreaterThan(0);
    expect(computeDroppedGearDespawnAlpha(1_000)).toBeLessThan(1);
    expect(computeDroppedGearDespawnAlpha(0)).toBe(0);

    // 4. Local elimination drop + syncEliminationMarkers auto-trigger & clean decay back to 0 draw calls
    drops.clear();
    expect(drops.getStats().activeDrawCalls).toBe(0);

    drops.syncEliminationMarkers([{ id: 'p1', alive: true, origin: [0, 0, 32], team: 1, color: 'purple', marker: 'autococker' }], 0.016);
    drops.syncEliminationMarkers([{ id: 'p1', alive: false, origin: [0, 0, 32], team: 1, color: 'purple', marker: 'autococker' }], 0.016);
    expect(drops.getStats().activeDrawCalls).toBeGreaterThan(0);

    drops.spawnLocalElimDrop({ origin: [32, 0, 32], team: 2, color: 'blue', marker: 'pgp' });
    drops.clear();
    expect(drops.getStats().visible).toBe(false);
    expect(drops.getStats().activeDrawCalls).toBe(0);

    sampleItemMesh.geometry.dispose();
    drops.dispose();
  });
});

describe('Team 3 #4: Sliding func_door, Shattering func_breakable, func_model & Intermission Camera', () => {
  it('extracts real doors, breakables, func_models, and intermissions across castle1, propaint1, midnight2, and italy', () => {
    const loader = makeHeadlessLoader();

    const castle1 = loadRealMap('castle1');
    if (castle1) {
      const doorIndices = extractFuncDoorModelIndices(castle1);
      expect(doorIndices.size).toBe(8);
      const built = buildBspSceneInstant(castle1, loader, {});
      expect(built.doorMeshes.size).toBe(8);
    }

    const propaint1 = loadRealMap('propaint1');
    if (propaint1) {
      const doorIndices = extractFuncDoorModelIndices(propaint1);
      expect(doorIndices.size).toBe(4);
    }

    const midnight2 = loadRealMap('midnight2');
    if (midnight2) {
      const props = extractFuncModelSpecs(midnight2);
      expect(props.length).toBeGreaterThanOrEqual(14);
      const viewpoints = extractIntermissionViewpoints(midnight2);
      expect(viewpoints.length).toBeGreaterThanOrEqual(1);
    }

    const italy = loadRealMap('italy');
    if (italy) {
      const breakIndices = extractFuncBreakableModelIndices(italy);
      expect(breakIndices.size).toBeGreaterThanOrEqual(1);
    }

    // Parse real func_model prop (bigleaf2.md2) if mounted
    const fernBytes = readPballBytes('models/plants/bigleaf2.md2');
    if (fernBytes) {
      const parsed = parsePropMd2(fernBytes);
      expect(parsed).not.toBeNull();
      expect(parsed!.geometry.getAttribute('position').count).toBeGreaterThan(20);
      parsed!.geometry.dispose();
    }
  });

  it('WorldEntitiesVfxSystem syncs doors, deduplicates breakable shatter bursts, decays to 0 draw calls, compiles WGSL, and verifies intermission camera API', () => {
    const builtin = buildBuiltinSpeedballMap();
    const loader = makeHeadlessLoader();
    const built = buildBspSceneInstant(builtin, loader, {});

    // Attach synthetic door & breakable submodel groups so test runs 100% standalone too
    const doorGroup = new THREE.Group();
    const breakGroup = new THREE.Group();
    built.doorMeshes.set(1, doorGroup);
    built.breakableMeshes.set(2, breakGroup);

    const entSys = new WorldEntitiesVfxSystem({ preset: 'esports' });
    entSys.bindBspScene(built, builtin);

    // Zero InstancedMesh anywhere
    entSys.group.traverse((obj) => {
      expect(obj instanceof THREE.InstancedMesh, `worldEntities ${obj.name} must not use InstancedMesh`).toBe(false);
    });

    // Real WGSLNodeBuilder compile + acyclic guardrail on shard mesh across presets
    for (const preset of ['raw', 'esports', 'ultra'] as const) {
      entSys.setPreset(preset);
      assertAcyclicNodeMaterial(entSys.shardMesh.material as THREE.Material, `worldEntities.shards.${preset}`);
    }
    entSys.setPreset('esports');
    compileMeshWithWgslNodeBuilder(entSys.shardMesh, 'worldEntities.shardMesh');

    // Strictly 0 draw calls when idle
    expect(entSys.hasActiveShards()).toBe(false);
    expect(entSys.getStats().shardDrawCalls).toBe(0);
    expect(entSys.shardMesh.visible).toBe(false);

    // Smooth door slide sync
    const doorSnap: DoorSnapshot = {
      id: 'door_1',
      modelIndex: 1,
      originOffset: [0, 0, 96], // +3m up in Three.js Y
      mins: [0, 0, 0],
      maxs: [32, 32, 64],
      state: 'open',
    };
    for (let i = 0; i < 40; i++) entSys.syncDoors([doorSnap], 0.03);
    expect(doorGroup.position.y).toBeCloseTo(3.0, 1);

    // Breakable hide + single-burst deduplication across syncBreakables & processShatterEvents
    expect(normalizeBreakableMaterialKind('crate')).toBe('wood');
    const brkSnap: BreakableSnapshot = {
      id: 'brk_1',
      modelIndex: 2,
      mins: [-32, -32, 0],
      maxs: [32, 32, 64],
      broken: true,
      health: 0,
      maxHealth: 40,
      material: 'glass',
    };
    const shatterEv: BreakableShatterEvent = {
      id: 77,
      breakableId: 'brk_1',
      modelIndex: 2,
      origin: [0, 0, 32],
      mins: [-32, -32, 0],
      maxs: [32, 32, 64],
      material: 'glass',
    };
    entSys.processShatterEvents([shatterEv]);
    const countAfterFirst = entSys.getStats().activeShards;
    expect(countAfterFirst).toBe(20); // esports shard count
    expect(entSys.hasActiveShards()).toBe(true);
    expect(entSys.getStats().shardDrawCalls).toBe(1);

    // Duplicate event id & syncBreakables for same modelIndex MUST NOT double-burst!
    entSys.processShatterEvents([shatterEv]);
    entSys.syncBreakables([brkSnap], 0.016);
    expect(breakGroup.visible).toBe(false);
    expect(entSys.getStats().activeShards).toBe(countAfterFirst);

    // Decay cleanly back to strictly 0 draw calls
    for (let i = 0; i < 90; i++) entSys.update(0.05);
    expect(entSys.hasActiveShards()).toBe(false);
    expect(entSys.getStats().shardDrawCalls).toBe(0);
    expect(entSys.shardMesh.visible).toBe(false);

    // Intermission viewpoint helper API check on Dp3WebGpuEngine prototype
    expect(typeof Dp3WebGpuEngine.prototype.setIntermissionCamera).toBe('function');
    expect(typeof Dp3WebGpuEngine.prototype.clearIntermissionCamera).toBe('function');
    expect(typeof Dp3WebGpuEngine.prototype.getIntermissionCamera).toBe('function');
    expect(typeof Dp3WebGpuEngine.prototype.attachWorldEntities).toBe('function');

    entSys.dispose();
  });
});
