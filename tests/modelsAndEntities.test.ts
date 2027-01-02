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
  IQM_Q2_TO_M,
  IQM_VERSION,
  applyIqmBlendedPoseToBones,
  buildIqmBufferGeometry,
  computeIqmBoneModelMatrices,
  createIqmSkeleton,
  evaluateIqmPose,
  getIqmZoneJointIndices,
  parseIqm,
  registerLoadedPlayerIqm,
  resolveIqmHitZoneFromBone,
  sampleIqmClipFrame,
  unskinHitToIqmRestPose,
  type IqmHitZone,
} from '../apps/client/src/render/iqmLoader.js';
import {
  MAX_CHARACTER_PAINT_HITS,
  PAINT_HIT_DRY_DURATION_SEC,
  convertHitLocalOffsetToRigLocal,
  createCharacterRig,
  createIqmAthleteMaterial,
  type CharacterHitZone,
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
  loadDp3TgaTexture,
  parseMd2,
  parseMd3,
} from '../apps/client/src/render/md3Loader.js';
import { PaintVfxSystem } from '../apps/client/src/render/paintVfx.js';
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
    'clearcoatNode',
    'clearcoatRoughnessNode',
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

function compileMeshWithGlslNodeBuilder(
  mesh: THREE.Object3D,
  label: string,
): { vertexShader: string; fragmentShader: string } {
  // Three.js r175 GLSLNodeBuilder checks `tex.image instanceof ImageBitmap` in setupUV()
  const g = globalThis as unknown as { ImageBitmap?: unknown };
  if (typeof g.ImageBitmap === 'undefined') {
    g.ImageBitmap = class ImageBitmapStub {};
  }

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(90, 16 / 9, 0.06, 200);
  const sun = new THREE.DirectionalLight(0xffffff, 1.8);
  sun.position.set(10, 20, 10);
  scene.add(sun);
  scene.add(new THREE.HemisphereLight(0xaaccff, 0x332211, 0.8));

  const stubGl = {
    getExtension: () => null,
    getParameter: () => 8,
    MAX_TEXTURE_IMAGE_UNITS: 0x8872,
    MAX_VERTEX_TEXTURE_IMAGE_UNITS: 0x8b4c,
    MAX_COMBINED_TEXTURE_IMAGE_UNITS: 0x8b4d,
  };
  const stubCanvas = {
    width: 1280,
    height: 720,
    style: {},
    getContext: () => stubGl,
    addEventListener: () => {},
    removeEventListener: () => {},
  } as unknown as HTMLCanvasElement;

  const mockRenderer = new THREE.WebGPURenderer({ canvas: stubCanvas, forceWebGL: true });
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
    gl: unknown;
  };
  backend.gl = stubGl;
  backend.compatibilityMode = true;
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
  expect(vertexShader.length, `${label} GLSL vertexShader length`).toBeGreaterThan(100);
  expect(fragmentShader.length, `${label} GLSL fragmentShader length`).toBeGreaterThan(100);
  expect(vertexShader, `${label} GLSL vertexShader NaN/undefined`).not.toMatch(/\bundefined\b|\bNaN\b/);
  expect(fragmentShader, `${label} GLSL fragmentShader NaN/undefined`).not.toMatch(/\bundefined\b|\bNaN\b/);
  return { vertexShader, fragmentShader };
}

describe('Wave 4 #8 (Pre-IQM Standalone): Hit Offset Basis & Procedural Fallback Persistent Paint Splats', () => {
  it('converts Team 1 [localForward, localRight, localUp] Q2 hitLocalOffset accurately into rig-local meters', () => {
    expect(MAX_CHARACTER_PAINT_HITS).toBe(8);
    expect(PAINT_HIT_DRY_DURATION_SEC).toBe(12);

    // +forward -> -Z (front chest/mask), +right -> +X (right arm), +up -> +Y (1/32 scale)
    const frontChest = convertHitLocalOffsetToRigLocal([16, 0, 8]);
    expect(frontChest.x).toBeCloseTo(0, 6);
    expect(frontChest.y).toBeCloseTo(8 * IQM_Q2_TO_M, 6);
    expect(frontChest.z).toBeCloseTo(-16 * IQM_Q2_TO_M, 6);

    const backLeftHead = convertHitLocalOffsetToRigLocal([-12, -10, 32]);
    expect(backLeftHead.x).toBeCloseTo(-10 * IQM_Q2_TO_M, 6);
    expect(backLeftHead.y).toBeCloseTo(1.0, 6); // +32 Q2 units = +1.0m crown
    expect(backLeftHead.z).toBeCloseTo(12 * IQM_Q2_TO_M, 6); // -forward -> +Z back

    const rightFeet = convertHitLocalOffsetToRigLocal([0, 16, -24]);
    expect(rightFeet.x).toBeCloseTo(0.5, 6);
    expect(rightFeet.y).toBeCloseTo(-0.75, 6); // -24 Q2 units = -0.75m feet
    expect(rightFeet.z).toBeCloseTo(0, 6);
  });

  it('accumulates 8 wet-to-dry hits across all 5 zones, rolls over, and clears on standalone procedural rig (WGSL + GLSL clean)', () => {
    const procRig = createCharacterRig('blue');
    expect(procRig.isUsingIqm?.() ?? false).toBe(false);
    expect(procRig.getPaintHitCount()).toBe(0);

    const zones: CharacterHitZone[] = ['head', 'torso', 'arm_l', 'arm_r', 'leg'];
    const offsets: [number, number, number][] = [
      [8, 0, 26],   // head
      [10, 2, 10],  // torso
      [4, -12, 8],  // arm_l
      [4, 12, 8],   // arm_r
      [6, 5, -14],  // leg
    ];
    for (let i = 0; i < zones.length; i++) {
      procRig.addPaintHitFromOffset?.(offsets[i], i % 2 === 0 ? 'yellow' : 0xff3b4d, zones[i], 0.16);
    }
    expect(procRig.getPaintHitCount()).toBe(5);

    // Fill to 8 slots, then verify ring-buffer rollover stays capped at 8
    procRig.addPaintHit([0.05, 0.25, -0.18], 'purple', 0.14, 'torso');
    procRig.addPaintHit([-0.22, 0.18, -0.10], new THREE.Color(0x3ea6ff), 0.15, 'arm_l');
    procRig.addPaintHit([0.10, -0.35, -0.12], 0xffd24c, 0.15, 'leg');
    expect(procRig.getPaintHitCount()).toBe(8);

    // 9th & 10th hits roll over cleanly (cap = 8)
    procRig.addPaintHit([0, 0.72, -0.14], 'red', 0.18, 'head');
    procRig.addPaintHit([0.24, 0.22, -0.08], 'blue', 0.16, 'arm_r');
    expect(procRig.getPaintHitCount()).toBe(MAX_CHARACTER_PAINT_HITS);

    // Verify 12s wet-to-dry drying progression (1.0 -> ~0.5 @ 6s -> 0.0 @ 12.5s)
    const initialHits = procRig.getPaintHits();
    expect(initialHits.length).toBe(8);
    expect(initialHits.every((h) => h.wetness === 1)).toBe(true);

    procRig.update?.(6.0);
    for (const h of procRig.getPaintHits()) {
      expect(h.ageSec).toBeCloseTo(6.0, 2);
      expect(h.wetness).toBeCloseTo(0.5, 2);
    }

    procRig.update?.(6.5);
    for (const h of procRig.getPaintHits()) {
      expect(h.ageSec).toBeCloseTo(12.5, 2);
      expect(h.wetness).toBe(0);
    }

    // Exercise poses (run, crouch, hands_up, kneel) & verify zero NaNs on procedural rig
    procRig.setPose(true, 1.4, 0.2, null, { dt: 0.016, eliminatedPose: 'hands_up' });
    procRig.setPose(false, 2.0, -0.1, null, { dt: 0.016, eliminatedPose: 'kneel' });

    // Compile a procedural rig mesh with BOTH WGSLNodeBuilder & GLSLNodeBuilder
    let procMesh: THREE.Mesh | null = null;
    procRig.root.traverse((obj) => {
      if (!procMesh && (obj as THREE.Mesh).isMesh && obj.visible) {
        const m = obj as THREE.Mesh;
        if ((m.material as THREE.MeshStandardMaterial)?.isMaterial) procMesh = m;
      }
    });
    expect(procMesh).not.toBeNull();
    assertAcyclicNodeMaterial((procMesh! as THREE.Mesh).material as THREE.Material, 'procRigMesh');
    compileMeshWithWgslNodeBuilder(procMesh!, 'ProcRigPaintSplat-WGSL');
    compileMeshWithGlslNodeBuilder(procMesh!, 'ProcRigPaintSplat-GLSL');

    // Clear resets count & records cleanly
    procRig.clearPaintHits();
    expect(procRig.getPaintHitCount()).toBe(0);
    expect(procRig.getPaintHits().length).toBe(0);
    procRig.dispose?.();
  });
});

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

    const { rHand, lFoot } = iqm.jointIndices;
    const pose = (travelYawRad: number) => {
      applyIqmBlendedPoseToBones(iqm, sA, null, 0, skel.bones, { aimPitchRad: 0.18, travelYawRad });
      return {
        aim: skel.bones[rHand].getWorldQuaternion(new THREE.Quaternion()),
        foot: skel.bones[lFoot].getWorldPosition(new THREE.Vector3()),
      };
    };
    const straight = pose(0);
    const sidestep = pose(0.68);
    expect(straight.foot.distanceTo(sidestep.foot)).toBeGreaterThan(0.04);
    expect(straight.aim.angleTo(sidestep.aim)).toBeLessThan(0.001);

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

    // Q2 +Y must cover the same stride as +X. Shots must not plant the
    // runner's feet, and a vertical-only impulse must never play a sprint.
    const cycle = (velocity: [number, number, number], yaw: number, firing: boolean) => {
      const rig = createCharacterRig('red');
      rig.root.rotation.y = yaw;
      const foot = rig.root.getObjectByName(iqm.joints[iqm.jointIndices.lFoot].name)!;
      const p = new THREE.Vector3();
      const heights: number[] = [];
      for (let tick = 0; tick < 60; tick++) {
        rig.setPose(false, 0, 0, null, { velocity, onGround: true, dt: 1 / 64, firing });
        if (tick > 24) heights.push(foot.getWorldPosition(p).y);
      }
      rig.dispose?.();
      return heights;
    };
    const east = cycle([288, 0, 0], -Math.PI / 2, false);
    const north = cycle([0, 288, 0], 0, true);
    expect(Math.max(...north) - Math.min(...north)).toBeGreaterThan(0.3);
    north.forEach((h, i) => expect(h).toBeCloseTo(east[i], 4));
    const stationary = cycle([0, 0, 256], 0, false);
    expect(Math.max(...stationary) - Math.min(...stationary)).toBeLessThan(0.04);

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

describe('Wave 4 #8 (Skeletal tris.iqm): Rest-Pose Inverse Skinning, 8-Slot Drying & Dual-Backend WGSL+GLSL', () => {
  it('unskins animated impacts across ALL 5 HitZones and run/crouch/hands_up/kneel poses with sub-millimeter accuracy', () => {
    const bytes = readPballBytes('players/male/tris.iqm');
    if (!bytes) return;

    const iqm = parseIqm(bytes);
    const skel = createIqmSkeleton(iqm);
    const bindMats = new Float32Array(iqm.joints.length * 16);
    const currMats = new Float32Array(iqm.joints.length * 16);

    // Compute bind-pose bone model matrices once
    const bindSkel = createIqmSkeleton(iqm);
    computeIqmBoneModelMatrices(iqm, bindSkel.bones, bindMats);

    const zones: IqmHitZone[] = ['head', 'torso', 'arm_l', 'arm_r', 'leg'];
    const poses: Array<{
      name: string;
      clip: keyof typeof IQM_PLAYER_CLIPS;
      t: number;
      overlay?: { aimPitchRad?: number; surrenderWeight?: number; crouchWeight?: number };
    }> = [
      { name: 'run', clip: 'run', t: 0.31, overlay: { aimPitchRad: 0.12 } },
      { name: 'crouch', clip: 'crouch_walk', t: 0.42, overlay: { aimPitchRad: -0.15 } },
      { name: 'hands_up', clip: 'elim_surrender', t: 0.5, overlay: { surrenderWeight: 1.0 } },
      { name: 'kneel', clip: 'crouch_idle', t: 0.25, overlay: { surrenderWeight: 0.85 } },
    ];

    const mBind = new THREE.Matrix4();
    const mBindInv = new THREE.Matrix4();
    const mCurr = new THREE.Matrix4();
    const mSkin = new THREE.Matrix4();
    const restVert = new THREE.Vector3();
    const animVert = new THREE.Vector3();
    const unskinnedOut = new THREE.Vector3();

    for (const zone of zones) {
      const zoneJoints = getIqmZoneJointIndices(iqm, zone);
      expect(zoneJoints.length, `zone ${zone} joints`).toBeGreaterThan(0);
      for (const j of zoneJoints) {
        expect(resolveIqmHitZoneFromBone(iqm, j)).toBe(zone);
      }

      // Find a rigid single-bone vertex belonging to this zone for exact analytical round-trip verification
      const jointSet = new Set(zoneJoints);
      let chosenVert = -1;
      let chosenJoint = -1;
      for (let v = 0; v < iqm.numVertexes; v++) {
        const w0 = iqm.blendWeights[v * 4];
        const j0 = iqm.blendIndexes[v * 4];
        if (w0 >= 0.99 && jointSet.has(j0)) {
          chosenVert = v;
          chosenJoint = j0;
          break;
        }
      }
      expect(chosenVert, `rigid single-bone vertex for zone ${zone}`).toBeGreaterThanOrEqual(0);
      restVert.set(
        iqm.positions[chosenVert * 3],
        iqm.positions[chosenVert * 3 + 1],
        iqm.positions[chosenVert * 3 + 2],
      );

      for (const p of poses) {
        const sample = sampleIqmClipFrame(iqm, p.clip, p.t);
        applyIqmBlendedPoseToBones(iqm, sample, sample, 0, skel.bones, p.overlay);
        computeIqmBoneModelMatrices(iqm, skel.bones, currMats);

        // Compute exact forward-skinned animated position of restVert under chosenJoint
        mBindInv.fromArray(iqm.inverseBindMatrices, chosenJoint * 16);
        mCurr.fromArray(currMats, chosenJoint * 16);
        mSkin.multiplyMatrices(mCurr, mBindInv);
        animVert.copy(restVert).applyMatrix4(mSkin);

        const res = unskinHitToIqmRestPose(iqm, skel.bones, animVert, zone, unskinnedOut, {
          softSurfaceSnap: false,
        });
        expect(res.hitZone).toBe(zone);
        expect(res.boneIndex).toBeGreaterThanOrEqual(0);
        // Sub-millimeter round-trip precision proves zero splat sliding across animations!
        expect(
          unskinnedOut.distanceTo(restVert),
          `unskin accuracy ${zone}@${p.name}`,
        ).toBeLessThan(0.001);
      }
    }
  });

  it('tracks 8 persistent wet-to-dry hits on promoted tris.iqm rig (1 body draw call, <=7 attrs) and compiles in BOTH WGSL & GLSL', () => {
    const bytes = readPballBytes('players/male/tris.iqm');
    if (!bytes) return;

    const iqm = parseIqm(bytes);
    registerLoadedPlayerIqm(iqm, DEFAULT_PLAYER_IQM_URL);

    // 1. Verify promoted IQM rig 8-slot accumulation, rollover, 12s wet-to-dry & clearPaintHits()
    const rig = createCharacterRig('purple');
    rig.setPose(false, 0.4, 0.05, null, { dt: 0.016 });
    expect(rig.isUsingIqm?.()).toBe(true);

    let bodySkinned: THREE.SkinnedMesh | null = null;
    let skinnedCount = 0;
    rig.root.traverse((obj) => {
      if ((obj as THREE.SkinnedMesh).isSkinnedMesh && obj.visible) {
        skinnedCount++;
        bodySkinned = obj as THREE.SkinnedMesh;
      }
    });
    expect(skinnedCount).toBe(1);
    expect(bodySkinned).not.toBeNull();

    // Verify <= 7 vertex attributes (strictly <= 8 WebGPU vertex buffer limit!)
    const attrNames = Object.keys((bodySkinned! as THREE.SkinnedMesh).geometry.attributes);
    expect(attrNames.length).toBeLessThanOrEqual(7);

    // Stamp across all 5 hit zones + rollover past 8
    const zoneOffsets: Array<[CharacterHitZone, [number, number, number], 'red' | 'blue' | 'yellow' | number]> = [
      ['head', [8, 0, 28], 'yellow'],
      ['torso', [10, 0, 12], 'red'],
      ['arm_l', [4, -12, 10], 'blue'],
      ['arm_r', [4, 12, 10], 0x39d353],
      ['leg', [6, 5, -14], 'yellow'],
      ['torso', [-10, 2, 10], 'red'],
      ['head', [-6, 3, 26], 'blue'],
      ['leg', [-4, -5, -16], 0xff5500],
      ['arm_r', [6, 13, 6], 'yellow'], // 9th hit -> ring-buffer rollover!
    ];
    for (const [zone, off, col] of zoneOffsets) {
      rig.addPaintHitFromOffset?.(off, col, zone, 0.16);
    }
    expect(rig.getPaintHitCount()).toBe(MAX_CHARACTER_PAINT_HITS);

    // Rest-pose coordinates must remain invariant when rig transitions across run/crouch/hands_up/kneel!
    const snapshotRestBefore = rig.getPaintHits().map((h) => [...h.restPos]);
    expect(rig.getPaintHits().every((h) => h.boneIndex >= 0)).toBe(true);

    rig.setPose(true, 1.5, 0.15, null, { dt: 0.016 });
    rig.setEliminatedPose?.('hands_up');
    rig.setPose(false, 2.2, -0.1, null, { dt: 0.016, eliminatedPose: 'hands_up' });
    rig.setEliminatedPose?.('kneel');
    rig.setPose(true, 2.6, 0.0, null, { dt: 0.016, eliminatedPose: 'kneel' });

    const hitsAfterPoses = rig.getPaintHits();
    for (let i = 0; i < hitsAfterPoses.length; i++) {
      expect(hitsAfterPoses[i].restPos[0]).toBeCloseTo(snapshotRestBefore[i][0], 5);
      expect(hitsAfterPoses[i].restPos[1]).toBeCloseTo(snapshotRestBefore[i][1], 5);
      expect(hitsAfterPoses[i].restPos[2]).toBeCloseTo(snapshotRestBefore[i][2], 5);
    }

    // 12s wet-to-dry drying progression (stepped via update(dtSec))
    rig.clearPaintHits();
    expect(rig.getPaintHitCount()).toBe(0);
    rig.addPaintHit([0, 0.25, -0.18], 'yellow', 0.18, 'torso');
    expect(rig.getPaintHits()[0].wetness).toBe(1);
    rig.update?.(6.0);
    expect(rig.getPaintHits()[0].wetness).toBeCloseTo(0.5, 2);
    rig.update?.(6.5);
    expect(rig.getPaintHits()[0].wetness).toBe(0);

    // Clear resets to 0
    rig.clearPaintHits();
    expect(rig.getPaintHitCount()).toBe(0);

    // 2. Dual-Backend WGSLNodeBuilder (WebGPU) + GLSLNodeBuilder (WebGL2) Guardrail!
    const matHandle = createIqmAthleteMaterial({ teamHex: 0xb65cff });
    assertAcyclicNodeMaterial(matHandle.material, 'Wave4-IqmAthleteMaterial');

    const geom = buildIqmBufferGeometry(iqm);
    const skel = createIqmSkeleton(iqm);
    const testSkinned = new THREE.SkinnedMesh(geom, matHandle.material);
    testSkinned.add(skel.rootBone);
    testSkinned.bind(skel.skeleton);

    const wgsl = compileMeshWithWgslNodeBuilder(testSkinned, 'Wave4-IQM-WGSL');
    const glsl = compileMeshWithGlslNodeBuilder(testSkinned, 'Wave4-IQM-GLSL');

    // The program cache keys on full shader text. A player-specific GLSL
    // buffer identifier would trigger another blocking link at every join.
    const otherKit = createIqmAthleteMaterial({ teamHex: 0xc92b2b });
    const otherSkel = createIqmSkeleton(iqm);
    const other = new THREE.SkinnedMesh(geom, otherKit.material);
    other.add(otherSkel.rootBone);
    other.bind(otherSkel.skeleton);
    const second = compileMeshWithGlslNodeBuilder(other, 'second IQM player');
    expect(second.vertexShader).toBe(glsl.vertexShader);
    expect(second.fragmentShader).toBe(glsl.fragmentShader);
    expect(other.skeleton.boneMatrices).not.toBe(testSkinned.skeleton.boneMatrices);
    expect(otherKit.uTeamColor).not.toBe(matHandle.uTeamColor);
    otherKit.material.dispose();
    other.skeleton.dispose();

    // Verify pre-skinning vIqmRestPos varying is emitted in BOTH WGSL and GLSL, with 0 texelFetch!
    expect(wgsl.vertexShader).toContain('vIqmRestPos');
    expect(wgsl.fragmentShader).toContain('vIqmRestPos');
    expect(glsl.vertexShader).toContain('vIqmRestPos');
    expect(glsl.fragmentShader).toContain('vIqmRestPos');
    expect(glsl.fragmentShader).not.toContain('texelFetch');

    geom.dispose();
    matHandle.material.dispose();
    rig.dispose?.();
  });
});

// ============================================================================
// Urgent Playtest Visual Polish Regressions (Flags, Pickups, Drops, TGA, PaintVfx)
// ============================================================================

describe('Playtest Visual Polish Regressions (Flags, Pickups, Dropped Gear, TGA flipY, PaintVfx Scale)', () => {
  it('createWorldFlagMesh contains 0 RingGeometry children across all teams (no hovering flag ring)', () => {
    const allHexes = [
      FLAG_COLOR_HEX.red,
      FLAG_COLOR_HEX.blue,
      FLAG_COLOR_HEX.purple,
      FLAG_COLOR_HEX.yellow,
      0xffffff,
    ];
    for (const hex of allHexes) {
      const flag = createWorldFlagMesh(hex);
      let ringCount = 0;
      flag.traverse((obj) => {
        if ((obj as THREE.Mesh).isMesh) {
          const geo = (obj as THREE.Mesh).geometry;
          if (geo instanceof THREE.RingGeometry || geo?.type === 'RingGeometry') {
            ringCount++;
          }
        }
      });
      expect(ringCount, `flag 0x${hex.toString(16)} RingGeometry count`).toBe(0);
    }
  });

  it('WorldPickupsSystem defaults getShowFloorRings()===false with 0 visible floor rings in esports/ultra/raw', () => {
    const map = loadRealMap('pbcup') ?? buildBuiltinSpeedballMap();
    const collider = new BspCollider(map);
    const pickups = new WorldPickupsSystem();

    expect(pickups.getShowFloorRings()).toBe(false);
    pickups.setMap(map, collider);
    expect(pickups.getShowFloorRings()).toBe(false);

    for (const preset of ['esports', 'ultra', 'raw'] as const) {
      pickups.setQualityPreset(preset);
      pickups.update(0.016);
      let visibleRingMeshes = 0;
      pickups.group.traverse((obj) => {
        if ((obj as THREE.Mesh).isMesh && /ring/i.test(obj.name) && obj.visible) {
          visibleRingMeshes++;
        }
      });
      expect(visibleRingMeshes, `visible ring meshes in ${preset}`).toBe(0);
      const internalRing = (pickups as unknown as { ringMesh?: THREE.Mesh | null }).ringMesh;
      if (internalRing) {
        expect(internalRing.visible, `ringMesh.visible in ${preset}`).toBe(false);
      }
    }

    // Opt-in toggle still works cleanly and hides again when disabled
    pickups.setQualityPreset('esports');
    pickups.setShowFloorRings(true);
    expect(pickups.getShowFloorRings()).toBe(true);
    pickups.setShowFloorRings(false);
    expect(pickups.getShowFloorRings()).toBe(false);
    const ringAfterOff = (pickups as unknown as { ringMesh?: THREE.Mesh | null }).ringMesh;
    if (ringAfterOff) {
      expect(ringAfterOff.visible).toBe(false);
    }
    pickups.dispose();
  });

  it('DroppedGearVfxSystem emits 0 mode=0 hovering rings for dropped items while preserving mode=1 elim paint splatters', () => {
    const map = loadRealMap('pbcup') ?? buildBuiltinSpeedballMap();
    const collider = new BspCollider(map);
    const drops = new DroppedGearVfxSystem();
    drops.setMap(map, collider);
    drops.setPreset('esports');

    const serverDrops: DroppedItemSnapshot[] = [
      { id: 'd1', kind: 'marker', subtype: 'carbine', origin: [0, 0, 32], velocity: [0, 0, 0], team: 1, color: 'purple', remainingMs: 12000 },
      { id: 'd2', kind: 'co2', subtype: '12oz', origin: [32, 0, 32], velocity: [0, 0, 0], team: 1, color: 'purple', remainingMs: 12000 },
      { id: 'd3', kind: 'hopper', subtype: '200', origin: [-32, 0, 32], velocity: [0, 0, 0], team: 2, color: 'blue', remainingMs: 12000 },
      { id: 'd4', kind: 'flag', subtype: 'red', origin: [0, 32, 32], velocity: [0, 0, 0], team: 1, color: 'red', remainingMs: 12000 },
    ];
    drops.syncDrops(serverDrops, 0.016);

    const internal = drops as unknown as {
      ringMesh: THREE.Mesh;
      activeRingCount: number;
      ringState: Float32Array;
    };
    expect(internal.activeRingCount, '0 mode=0 hovering rings for dropped gear').toBe(0);
    expect(internal.ringMesh.visible, 'ringMesh hidden for dropped gear').toBe(false);

    // Trigger player elimination transition (alive: true -> false) -> must emit ONLY mode=1 paint splatter!
    const alivePlayer = {
      id: 'p1',
      origin: [0, 0, 48] as [number, number, number],
      velocity: [20, 0, 0] as [number, number, number],
      yaw: 0,
      team: 1 as const,
      color: 'purple' as const,
      marker: 'carbine' as const,
      hopperMax: 200,
      alive: true,
      isSpectator: false,
    };
    drops.syncEliminationMarkers([alivePlayer], 0.016);
    drops.syncEliminationMarkers([{ ...alivePlayer, alive: false }], 0.016);

    expect(internal.activeRingCount, '1 elim paint splatter emitted').toBe(1);
    expect(drops.getStats()).toMatchObject({ activeItems: 4, serverDrops: 4, localElimDrops: 0 });
    expect(internal.ringMesh.visible, 'mode=1 elim splatter visible').toBe(true);
    // ringState vec4 layout: [mode, alpha, phase, unused] -> mode MUST be 1 (splat), NEVER 0 (hover ring)!
    for (let i = 0; i < internal.activeRingCount; i++) {
      expect(internal.ringState[i * 4], `ring[${i}] mode`).toBe(1);
    }

    // Pickups disappear on the first snapshot without them. Repeating the same
    // tagged player cannot respawn a marker, hopper, or paint ring.
    const tagged = { ...alivePlayer, alive: false };
    for (let frame = 0; frame < 16; frame++) {
      drops.syncDrops([], 0.05);
      drops.syncEliminationMarkers([tagged], 0.05);
      expect(drops.getStats().activeItems).toBe(0);
      if (frame === 8) expect(internal.activeRingCount).toBe(1);
    }
    expect(drops.getStats().activeDrawCalls).toBe(0);
    drops.syncEliminationMarkers([alivePlayer]);
    drops.syncEliminationMarkers([]);
    drops.syncEliminationMarkers([tagged]);
    expect(internal.activeRingCount).toBe(0);
    drops.syncEliminationMarkers([alivePlayer]);
    drops.syncEliminationMarkers([tagged]);
    expect(internal.activeRingCount).toBe(1);
    drops.syncEliminationMarkers([alivePlayer]);
    expect(internal.activeRingCount).toBe(0);
    drops.clear();
    expect(internal.activeRingCount).toBe(0);
    expect(internal.ringMesh.visible).toBe(false);
    drops.dispose();
  });

  it('loadDp3TgaTexture flips RGBA rows to bottom-to-top in JS and sets tex.flipY===false for WebGPU+WebGL2 parity', async () => {
    // Construct deterministic 2x2 uncompressed 32-bit BGRA TGA with top-left origin (descriptor = 0x20):
    // Visual top row (y=0 in TGA): RED [255, 0, 0, 255]
    // Visual bottom row (y=1 in TGA): BLUE [0, 0, 255, 255]
    const tga = new Uint8Array(18 + 2 * 2 * 4);
    tga[2] = 2; // uncompressed true-color
    tga[12] = 2; // width = 2
    tga[14] = 2; // height = 2
    tga[16] = 32; // 32 bpp (BGRA)
    tga[17] = 0x20; // top-left origin
    // Top row: 2 RED pixels (BGRA = 0, 0, 255, 255)
    for (let x = 0; x < 2; x++) {
      const o = 18 + x * 4;
      tga[o] = 0; tga[o + 1] = 0; tga[o + 2] = 255; tga[o + 3] = 255;
    }
    // Bottom row: 2 BLUE pixels (BGRA = 255, 0, 0, 255)
    for (let x = 0; x < 2; x++) {
      const o = 18 + 8 + x * 4;
      tga[o] = 255; tga[o + 1] = 0; tga[o + 2] = 0; tga[o + 3] = 255;
    }

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({
      ok: true,
      headers: { get: () => 'application/octet-stream' },
      arrayBuffer: async () => tga.buffer.slice(tga.byteOffset, tga.byteOffset + tga.byteLength),
    })) as unknown as typeof fetch;

    try {
      const tex = await loadDp3TgaTexture('__unit_test_tga_flipy_parity__.tga', true);
      expect(tex).not.toBeNull();
      expect(tex).toBeInstanceOf(THREE.DataTexture);
      // Critical WebGPU+WebGL2 parity invariant: flipY MUST be false with JS-flipped bottom-to-top rows!
      expect(tex!.flipY).toBe(false);
      const data = (tex as THREE.DataTexture).image.data as Uint8Array;
      expect(data.length).toBe(16);
      // Row 0 in DataTexture (v=0 bottom in MD2/MD3 UV space) -> BLUE [0, 0, 255, 255]
      expect([data[0], data[1], data[2], data[3]]).toEqual([0, 0, 255, 255]);
      // Row 1 in DataTexture (v=1 top in MD2/MD3 UV space) -> RED [255, 0, 0, 255]
      expect([data[8], data[9], data[10], data[11]]).toEqual([255, 0, 0, 255]);
      tex!.dispose();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('PaintVfxSystem uses authentic DP2 ball radius 0.030m and smooth droplet IcosahedronGeometry(0.016, 1)', () => {
    const g = globalThis as unknown as { document?: unknown };
    const prevDoc = g.document;
    const makeStubCanvas = () => {
      const baseCtx: Record<string, unknown> = {
        filter: 'none',
        fillStyle: '#fff',
        strokeStyle: '#fff',
        lineWidth: 1,
        globalAlpha: 1,
        createRadialGradient: () => ({ addColorStop: () => {} }),
        createLinearGradient: () => ({ addColorStop: () => {} }),
        getImageData: (_x: number, _y: number, w: number, h: number) => ({
          width: w,
          height: h,
          data: new Uint8ClampedArray(w * h * 4),
        }),
        createImageData: (w: number, h: number) => ({
          width: w,
          height: h,
          data: new Uint8ClampedArray(w * h * 4),
        }),
      };
      const ctxProxy = new Proxy(baseCtx, {
        get(target, prop) {
          if (prop in target) return target[prop as string];
          return () => {};
        },
      });
      return {
        width: 512,
        height: 512,
        getContext: () => ctxProxy,
      };
    };
    g.document = { createElement: () => makeStubCanvas() };

    try {
      const vfx = new PaintVfxSystem();
      const internal = vfx as unknown as {
        ballGeom: THREE.InstancedBufferGeometry;
        burstGeom: THREE.InstancedBufferGeometry;
        trailHead: Float32Array;
        trailVec: Float32Array;
      };

      const ballPos = internal.ballGeom.getAttribute('position') as THREE.BufferAttribute;
      expect(ballPos.count).toBeGreaterThan(20);
      let maxBallR = 0;
      let minBallR = Number.POSITIVE_INFINITY;
      for (let i = 0; i < ballPos.count; i++) {
        const r = Math.hypot(ballPos.getX(i), ballPos.getY(i), ballPos.getZ(i));
        if (r > maxBallR) maxBallR = r;
        if (r < minBallR) minBallR = r;
      }
      expect(maxBallR).toBeCloseTo(0.030, 4);
      expect(minBallR).toBeCloseTo(0.030, 4);

      // Droplets: IcosahedronGeometry(0.016, 1) -> radius 0.016m & 80 faces (240 non-indexed verts, detail=1!)
      const dropPos = internal.burstGeom.getAttribute('position') as THREE.BufferAttribute;
      expect(dropPos.count).toBe(240);
      let maxDropR = 0;
      let minDropR = Number.POSITIVE_INFINITY;
      for (let i = 0; i < dropPos.count; i++) {
        const r = Math.hypot(dropPos.getX(i), dropPos.getY(i), dropPos.getZ(i));
        if (r > maxDropR) maxDropR = r;
        if (r < minDropR) minDropR = r;
      }
      expect(maxDropR).toBeCloseTo(0.016, 4);
      expect(minDropR).toBeCloseTo(0.016, 4);

      // Verify subtle DP2 server tracer width (0.032) & opacity (0.48)
      vfx.updateBalls(
        [{ id: 1, ownerId: 'p1', team: 1, color: 'purple', kind: 'ball', origin: [0, 0, 48], velocity: [900, 0, 0] }],
        0,
      );
      expect(internal.trailHead[3]).toBeCloseTo(0.032, 4);
      expect(internal.trailVec[3]).toBeCloseTo(0.48, 4);
    } finally {
      if (prevDoc === undefined) delete g.document;
      else g.document = prevDoc;
    }
  });
});
