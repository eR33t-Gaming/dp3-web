import * as THREE from 'three/webgpu';
import { TeamColor } from '@dp3/bsp';
import { BarrelId, Co2BottleSize, MARKER_PROFILES, MarkerId } from '@dp3/sim';
import {
  TeamKitTextures,
  ThirdPersonPlayerRig,
  ThirdPersonPoseExtra,
  acquireTeamKitTextures,
  createCharacterRig,
} from './characterRig.js';
import {
  FLAG_SKIN_PATHS,
  ITEM_MODEL_PATHS,
  ParsedMd2,
  ParsedMd3,
  VIEWMODEL_ASSET_SPECS,
  buildMd2Geometry,
  buildMd3SurfaceGeometry,
  buildMergedMd3Geometry,
  extractViewModelHopperMask,
  interpolateMd2Geometry,
  interpolateMd3Geometry,
  loadDp3AssetTexture,
  loadItemMd2,
  loadParsedMd2,
  loadViewModelMaterials,
  loadViewModelMd3,
} from './md3Loader.js';
import { TEAM_HEX } from './paintVfx.js';
import {
  HOPPER_SHELL_CENTER,
  HOPPER_SHELL_RADIUS,
  HOPPER_SHELL_SCALE,
  LiveHopperAssembly,
  ReactiveFlagMaterialHandle,
  createBrushedBarrelMaterial,
  createReactiveFlagMaterial,
} from '../visuals/liveHopper.js';

export type { ReactiveFlagMaterialHandle, ThirdPersonPlayerRig, ThirdPersonPoseExtra };

export type TeamFlagColor = TeamColor | 'neutral';

export const FLAG_COLOR_HEX: Record<TeamFlagColor, number> = {
  red: TEAM_HEX.red,
  blue: TEAM_HEX.blue,
  yellow: TEAM_HEX.yellow,
  purple: TEAM_HEX.purple,
  neutral: 0xf0c24b,
};

export type GrenadeVisualKind = 'paint' | 'smoke';
export type GrenadeVisualPose = 'air' | 'ground';

export interface FirstPersonMarkerRig {
  root: THREE.Group;
  bolt: THREE.Mesh;
  muzzleFlash: THREE.Mesh;
  setMarker(marker: MarkerId, barrel: BarrelId): void;
  triggerRecoil(kick: number): void;
  update(dt: number, speed2d: number, onGround: boolean, ducked: boolean): void;
  /** Updates first-person padded paintball gloves, jersey cuffs, & live hopper paintballs to match team kit. */
  setTeamColor?(color: TeamColor): void;
  /** Triggers a snappy left-hand tournament visor wipe sweep when splashed in the goggle lens. */
  triggerVisorWipe?(): void;
  /** Triggers a crisp marker equip / draw-from-holster sweep (also fired automatically on marker switch). */
  triggerEquip?(): void;
  /** Triggers an authentic CO2 tank / 12g cartridge swap dip, twist-lock & recovery animation. */
  triggerCo2Swap?(tier?: Co2BottleSize | string, durationMs?: number): void;
  /** Triggers a crisp `NO AIR` / empty-hopper dry-fire mechanical click jolt (no muzzle flash). */
  triggerDryFire?(): void;
  /** Tracks live `NO AIR` state so muzzle CO2 mist & click response stay synchronized. */
  setNoAir?(noAir: boolean): void;
  /** Returns true once the currently active marker has streamed its real `v_*\/tris.md3` viewmodel. */
  isUsingRealMd3?(): boolean;
  /** Returns the currently equipped `MarkerId`. */
  getCurrentMarker?(): MarkerId;
  /** Updates smoked translucent hopper live paintballs (48->0) & 2nd-order slosh/rattle spring. */
  updateHopper?(
    dt: number,
    ammo: number,
    hopperMax: number,
    strafeAccelX: number,
    verticalAccelY: number,
    recoilImpulse: number,
    teamColor?: TeamColor,
  ): void;
}

interface ViewModelAlignmentSpec {
  /** Uniform scale around Q2 eye origin (1.80x lifts compact v_autoc/v_autom cleanly past camera.near=0.06!). */
  scale: number;
  /** Camera-space resting offset tweak `[dx, dy, dz]` in meters. */
  eyeAdj: [number, number, number];
  /** Per-marker recoil character `[kickBack, pitchMul, rollJolt, recoveryRate]`. */
  recoilProfile: [number, number, number, number];
}

const VIEWMODEL_ALIGNMENT: Record<MarkerId, ViewModelAlignmentSpec> = {
  autococker: { scale: 1.80, eyeAdj: [0.02, 0.06, -0.02], recoilProfile: [0.048, 0.140, 0.028, 9.4] },
  automag:    { scale: 1.80, eyeAdj: [0.02, 0.02, -0.10], recoilProfile: [0.036, 0.095, 0.016, 11.2] },
  pgp:        { scale: 1.00, eyeAdj: [-0.02, 0.08, 0.14], recoilProfile: [0.056, 0.175, 0.034, 7.6] },
  carbine:    { scale: 1.00, eyeAdj: [-0.02, 0.04, 0.04], recoilProfile: [0.050, 0.145, 0.024, 8.8] },
  spyder:     { scale: 1.00, eyeAdj: [-0.02, 0.05, 0.04], recoilProfile: [0.048, 0.138, 0.026, 9.0] },
  stingray:   { scale: 1.00, eyeAdj: [-0.01, 0.04, 0.06], recoilProfile: [0.046, 0.132, 0.030, 9.2] },
  trracer:    { scale: 1.00, eyeAdj: [-0.02, 0.06, 0.08], recoilProfile: [0.054, 0.160, 0.026, 8.2] },
  vm68:       { scale: 1.00, eyeAdj: [-0.02, 0.05, -0.04], recoilProfile: [0.060, 0.168, 0.038, 8.0] },
};

const HOPPER_SHELL_LENGTH_M = 2 * HOPPER_SHELL_RADIUS * HOPPER_SHELL_SCALE.z;

function createCurvedTube(points: THREE.Vector3[], radius: number, material: THREE.Material): THREE.Mesh {
  const curve = new THREE.CatmullRomCurve3(points);
  const geom = new THREE.TubeGeometry(curve, 10, radius, 7, false);
  return new THREE.Mesh(geom, material);
}

/**
 * Pure-TS static mesh batcher: bakes each static child mesh's relative transform inside `container`
 * and merges all meshes sharing the exact same `THREE.Material` into ONE indexed `BufferGeometry`.
 * Cuts first-person viewmodel draw calls by ~55% (73 -> ~31 meshes) with 100% identical silhouette!
 */
function mergeStaticMeshesByMaterial(
  container: THREE.Object3D,
  exclude?: ReadonlySet<THREE.Object3D>,
): void {
  container.updateMatrixWorld(true);
  const invRoot = new THREE.Matrix4().copy(container.matrixWorld).invert();
  const relMat = new THREE.Matrix4();
  const normMat = new THREE.Matrix3();
  const tmpPos = new THREE.Vector3();
  const tmpNorm = new THREE.Vector3();

  interface BucketItem {
    geom: THREE.BufferGeometry;
    mat: THREE.Matrix4;
    flipWinding: boolean;
  }

  const buckets = new Map<THREE.Material, BucketItem[]>();
  const toRemove: THREE.Mesh[] = [];
  const candidateEmptyGroups: THREE.Object3D[] = [];

  const collect = (node: THREE.Object3D) => {
    if (exclude?.has(node)) return;
    if (node instanceof THREE.Mesh) {
      if (
        !Array.isArray(node.material) &&
        !(node.geometry instanceof THREE.InstancedBufferGeometry) &&
        node.geometry.getAttribute('position')
      ) {
        const m = new THREE.Matrix4().multiplyMatrices(invRoot, node.matrixWorld);
        let list = buckets.get(node.material);
        if (!list) {
          list = [];
          buckets.set(node.material, list);
        }
        list.push({ geom: node.geometry, mat: m, flipWinding: m.determinant() < 0 });
        toRemove.push(node);
      }
      return;
    }
    const children = node.children;
    for (let i = 0; i < children.length; i++) {
      collect(children[i]);
    }
    if (node !== container) {
      candidateEmptyGroups.push(node);
    }
  };

  for (let i = 0; i < container.children.length; i++) {
    collect(container.children[i]);
  }

  // Only rebuild buckets with >= 2 meshes (or nested inside a child group being flattened)
  const mergedMaterials = new Set<THREE.Material>();
  for (const [material, items] of buckets.entries()) {
    let needsMerge = items.length >= 2;
    if (!needsMerge) {
      for (let i = 0; i < toRemove.length; i++) {
        if (toRemove[i].material === material && toRemove[i].parent !== container) {
          needsMerge = true;
          break;
        }
      }
    }
    if (!needsMerge) continue;
    mergedMaterials.add(material);

    let totalVerts = 0;
    let totalIndices = 0;
    for (let i = 0; i < items.length; i++) {
      const g = items[i].geom;
      if (!g.getAttribute('normal')) g.computeVertexNormals();
      const pos = g.getAttribute('position');
      totalVerts += pos.count;
      totalIndices += g.index ? g.index.count : pos.count;
    }

    const positions = new Float32Array(totalVerts * 3);
    const normals = new Float32Array(totalVerts * 3);
    const uvs = new Float32Array(totalVerts * 2);
    const indices = totalVerts > 65535 ? new Uint32Array(totalIndices) : new Uint16Array(totalIndices);

    let vCursor = 0;
    let iCursor = 0;

    for (let i = 0; i < items.length; i++) {
      const { geom, mat, flipWinding } = items[i];
      relMat.copy(mat);
      normMat.getNormalMatrix(relMat);
      const pos = geom.getAttribute('position');
      const norm = geom.getAttribute('normal');
      const uvAttr = geom.getAttribute('uv');
      const n = pos.count;

      for (let v = 0; v < n; v++) {
        const p3 = (vCursor + v) * 3;
        const p2 = (vCursor + v) * 2;
        tmpPos.set(pos.getX(v), pos.getY(v), pos.getZ(v)).applyMatrix4(relMat);
        positions[p3] = tmpPos.x;
        positions[p3 + 1] = tmpPos.y;
        positions[p3 + 2] = tmpPos.z;

        tmpNorm.set(norm.getX(v), norm.getY(v), norm.getZ(v)).applyMatrix3(normMat).normalize();
        normals[p3] = tmpNorm.x;
        normals[p3 + 1] = tmpNorm.y;
        normals[p3 + 2] = tmpNorm.z;

        if (uvAttr) {
          uvs[p2] = uvAttr.getX(v);
          uvs[p2 + 1] = uvAttr.getY(v);
        }
      }

      if (geom.index) {
        const idx = geom.index;
        for (let k = 0; k < idx.count; k += 3) {
          const a = idx.getX(k) + vCursor;
          const b = idx.getX(k + 1) + vCursor;
          const c = idx.getX(k + 2) + vCursor;
          indices[iCursor++] = a;
          indices[iCursor++] = flipWinding ? c : b;
          indices[iCursor++] = flipWinding ? b : c;
        }
      } else {
        for (let k = 0; k < n; k += 3) {
          const a = vCursor + k;
          const b = vCursor + k + 1;
          const c = vCursor + k + 2;
          indices[iCursor++] = a;
          indices[iCursor++] = flipWinding ? c : b;
          indices[iCursor++] = flipWinding ? b : c;
        }
      }

      vCursor += n;
    }

    const merged = new THREE.BufferGeometry();
    merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    merged.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
    merged.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    merged.setIndex(new THREE.BufferAttribute(indices, 1));
    merged.computeBoundingSphere();

    const mergedMesh = new THREE.Mesh(merged, material);
    container.add(mergedMesh);
  }

  for (let i = 0; i < toRemove.length; i++) {
    const m = toRemove[i];
    if (!Array.isArray(m.material) && mergedMaterials.has(m.material)) {
      m.parent?.remove(m);
      m.geometry.dispose();
    }
  }

  for (let i = 0; i < candidateEmptyGroups.length; i++) {
    const g = candidateEmptyGroups[i];
    if (g.children.length === 0) {
      g.parent?.remove(g);
    }
  }
}

/**
 * Builds a sculpted ergonomic tournament paintball gloved hand + armored knuckle pads
 * + padded jersey forearm cuff (zero boxy primitives!).
 */
function buildSculptedGloveAssembly(
  side: 'left' | 'right',
  gloveMat: THREE.Material,
  palmMat: THREE.Material,
  armorMat: THREE.Material,
  sleeveMat: THREE.Material,
): { group: THREE.Group; triggerFinger: THREE.Group | null } {
  const group = new THREE.Group();
  const s = side === 'right' ? 1 : -1;

  const handCore = new THREE.Mesh(new THREE.SphereGeometry(0.036, 12, 10), gloveMat);
  handCore.scale.set(0.68, 0.92, 1.18);
  group.add(handCore);

  const palmPad = new THREE.Mesh(new THREE.SphereGeometry(0.031, 10, 8), palmMat);
  palmPad.scale.set(0.55, 0.84, 1.02);
  palmPad.position.set(-s * 0.011, -0.002, -0.004);
  group.add(palmPad);

  const dorsalPlate = new THREE.Mesh(new THREE.SphereGeometry(0.026, 10, 8), armorMat);
  dorsalPlate.scale.set(0.42, 0.72, 1.12);
  dorsalPlate.position.set(s * 0.017, 0.005, -0.002);
  group.add(dorsalPlate);

  for (let i = 0; i < 4; i++) {
    const knuckle = new THREE.Mesh(new THREE.SphereGeometry(0.0085, 8, 6), armorMat);
    knuckle.scale.set(0.85, 1.0, 1.15);
    knuckle.position.set(s * 0.018, 0.024 - i * 0.0155, -0.033);
    group.add(knuckle);
  }

  const thumbGroup = new THREE.Group();
  thumbGroup.position.set(-s * 0.014, 0.026, -0.008);
  thumbGroup.rotation.set(-0.22, s * 0.55, s * 0.42);
  const thumbBase = new THREE.Mesh(new THREE.CapsuleGeometry(0.009, 0.024, 6, 8), gloveMat);
  thumbBase.rotation.z = s * 0.45;
  thumbBase.position.set(-s * 0.01, 0.006, -0.014);
  thumbGroup.add(thumbBase);
  const thumbTip = new THREE.Mesh(new THREE.CapsuleGeometry(0.0078, 0.018, 6, 8), palmMat);
  thumbTip.rotation.x = Math.PI * 0.42;
  thumbTip.position.set(-s * 0.02, 0.012, -0.03);
  thumbGroup.add(thumbTip);
  group.add(thumbGroup);

  let triggerFinger: THREE.Group | null = null;
  for (let i = 0; i < 4; i++) {
    const fGroup = new THREE.Group();
    const yOff = 0.023 - i * 0.0155;
    fGroup.position.set(s * 0.008, yOff, -0.036);

    if (side === 'right' && i === 0) {
      const prox = new THREE.Mesh(new THREE.CapsuleGeometry(0.0072, 0.026, 5, 7), gloveMat);
      prox.rotation.x = Math.PI * 0.52;
      prox.position.set(-0.002, 0.004, -0.018);
      fGroup.add(prox);

      const dist = new THREE.Mesh(new THREE.CapsuleGeometry(0.0065, 0.02, 5, 7), gloveMat);
      dist.rotation.set(Math.PI * 0.48, 0.48, 0);
      dist.position.set(-0.012, 0.002, -0.038);
      fGroup.add(dist);
      mergeStaticMeshesByMaterial(fGroup);
      triggerFinger = fGroup;
    } else {
      const prox = new THREE.Mesh(new THREE.CapsuleGeometry(0.0072 - i * 0.0004, 0.02, 6, 8), gloveMat);
      prox.rotation.set(Math.PI * 0.46, s * 0.55, 0);
      prox.position.set(-s * 0.012, -0.002, -0.012);
      fGroup.add(prox);

      const dist = new THREE.Mesh(new THREE.CapsuleGeometry(0.0064 - i * 0.0004, 0.018, 6, 8), palmMat);
      dist.rotation.set(Math.PI * 0.5, s * 1.38, 0);
      dist.position.set(-s * 0.027, -0.003, -0.014);
      fGroup.add(dist);
    }
    group.add(fGroup);
  }

  const wristStrap = new THREE.Mesh(new THREE.CylinderGeometry(0.0295, 0.0315, 0.046, 12), palmMat);
  wristStrap.rotation.x = Math.PI / 2;
  wristStrap.position.set(s * 0.004, -0.004, 0.052);
  group.add(wristStrap);

  const velcroTrim = new THREE.Mesh(new THREE.CylinderGeometry(0.0308, 0.0314, 0.011, 12), armorMat);
  velcroTrim.rotation.x = Math.PI / 2;
  velcroTrim.position.set(s * 0.004, -0.004, 0.048);
  group.add(velcroTrim);

  const forearmGeom = new THREE.CylinderGeometry(0.052, 0.031, 0.56, 14);
  const fUv = forearmGeom.getAttribute('uv');
  if (fUv) {
    for (let i = 0; i < fUv.count; i++) {
      fUv.setXY(i, 0.16 + fUv.getX(i) * 0.32, 0.54 + fUv.getY(i) * 0.42);
    }
    fUv.needsUpdate = true;
  }
  const forearm = new THREE.Mesh(forearmGeom, sleeveMat);
  forearm.rotation.set(Math.PI / 2 + 0.18, s * 0.08, 0);
  forearm.position.set(s * 0.026, -0.054, 0.335);
  group.add(forearm);

  mergeStaticMeshesByMaterial(group, triggerFinger ? new Set<THREE.Object3D>([triggerFinger]) : undefined);

  return { group, triggerFinger };
}

interface BuiltFpMd3Slot {
  marker: MarkerId;
  parsed: ParsedMd3;
  group: THREE.Group;
  /** Animated surface meshes (`surfaceIndex` undefined = merged all-surfaces mesh). */
  animEntries: { mesh: THREE.Mesh; surfaceIndex?: number }[];
  /** Exact local position & uniform scale inside `gunGroup` to seat `LiveHopperAssembly` cleanly on feedneck. */
  hopperMount: { pos: [number, number, number]; scale: number } | null;
  /** Exact barrel tip position inside `gunGroup` for CO2 muzzle mist flash. */
  muzzleLocalPos: [number, number, number];
  /** Tracks whether animated vertices are currently non-rest so idle frames skip GPU uploads. */
  wasAnimating: boolean;
}

/** Computes approximate forward muzzle tip in parsed MD3 space (front 6% of -Z vertices). */
function estimateParsedMuzzleTip(parsed: ParsedMd3): [number, number, number] {
  const minZ = parsed.boundsMin[2];
  const maxZ = parsed.boundsMax[2];
  const zCut = minZ + (maxZ - minZ) * 0.06;
  let sx = 0;
  let sy = 0;
  let count = 0;
  for (let s = 0; s < parsed.surfaces.length; s++) {
    const pos = parsed.surfaces[s].positions;
    const n = parsed.surfaces[s].numVerts;
    for (let v = 0; v < n; v++) {
      const p3 = v * 3;
      if (pos[p3 + 2] <= zCut) {
        sx += pos[p3];
        sy += pos[p3 + 1];
        count++;
      }
    }
  }
  if (count === 0) return [0, 0, minZ];
  return [sx / count, sy / count, minZ - 0.015];
}

function resolveCo2SwapDurationSec(tier?: Co2BottleSize | string, durationMs?: number): number {
  if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0) {
    return Math.max(0.25, Math.min(2.2, durationMs / 1000));
  }
  const low = (tier ?? '').toLowerCase();
  if (low.includes('12g') || low.includes('small')) return 0.65;
  if (low.includes('7oz')) return 0.85;
  if (low.includes('20oz') || low.includes('large')) return 1.15;
  return 0.98;
}

/**
 * First-Person Hero Marker Rig supporting ALL 8 authentic Digital Paint: Paintball 2 markers:
 * `autococker`, `automag`, `pgp` (10-frame pump), `carbine`, `spyder`, `stingray`,
 * `trracer` (5-frame pump), and `vm68`.
 *
 * - Automatically streams real `models/weapons/v_*\/tris.md3` viewmodels with Team 4's baked
 *   `/.cache/char/viewmodels/*.webp` PBR skins (falling back cleanly to `/assets/pball/...` and
 *   our sculpted procedural rig in standalone mode).
 * - Strips only the static opaque hopper shell on hopper-fed MD3s and mounts our smoked translucent
 *   `LiveHopperAssembly` (48 live dropping team-colored paintballs!) cleanly onto the real feedneck
 *   (omitted on tube-fed `pgp`), keeping total visible FP draw calls ultra-lean (3–9 with MD3, <=32 procedural).
 * - Drives real zero-GC MD3 multi-frame pump interpolation (`pgp` 10 frames, `trracer` 5 frames),
 *   pneumatic recoil & bolt snap, equip/draw sweep, CO2 cartridge/tank swap dip & twist-lock,
 *   `NO AIR` dry-fire click jolt, and sculpted team-gloved visor wipe!
 */
export function createFirstPersonMarkerRig(initialTeamColor: TeamColor = 'blue'): FirstPersonMarkerRig {
  const root = new THREE.Group();
  root.userData.dp3NoDynamicShadow = true;
  root.userData.dp3NoReflectiveOverride = true;
  const gunGroup = new THREE.Group();
  root.add(gunGroup);

  // Separate container for procedural fallback silhouette vs real streamed `v_*/tris.md3` viewmodels
  const proceduralGroup = new THREE.Group();
  proceduralGroup.name = 'fp_procedural_fallback';
  gunGroup.add(proceduralGroup);

  const md3Container = new THREE.Group();
  md3Container.name = 'fp_md3_viewmodels';
  md3Container.visible = false;
  gunGroup.add(md3Container);

  // Lean metallic PBR materials (single-lobe GGX MeshStandardMaterial for 180Hz-360Hz foreground speed!)
  const bodyMat = new THREE.MeshStandardMaterial({
    color: 0x3b4454,
    metalness: 0.62,
    roughness: 0.25,
  });
  const accentMat = new THREE.MeshStandardMaterial({
    color: 0xe3b84a,
    metalness: 0.80,
    roughness: 0.18,
  });
  const chromeMat = new THREE.MeshStandardMaterial({
    color: 0xeaf1f8,
    metalness: 0.90,
    roughness: 0.12,
  });
  const brassMat = new THREE.MeshStandardMaterial({
    color: 0xd9b355,
    metalness: 0.82,
    roughness: 0.20,
  });
  const brushedBarrel = createBrushedBarrelMaterial('chrome');
  const barrelMat = brushedBarrel.material;
  const gripMat = new THREE.MeshStandardMaterial({
    color: 0x242a34,
    roughness: 0.78,
    metalness: 0.12,
  });
  const co2Mat = new THREE.MeshStandardMaterial({
    color: 0x2d3644,
    metalness: 0.72,
    roughness: 0.22,
  });

  // --- First-Person Sculpted Paintball Glove & Athletic Jersey Cuff Materials ---
  let fpTeamColor: TeamColor = initialTeamColor;
  const applyFpKit = (kit: TeamKitTextures) => {
    fpGloveMat.map = kit.gloves;
    fpGloveMat.normalMap = kit.glovesNormal;
    fpGloveMat.needsUpdate = true;
    fpSleeveMat.map = kit.jersey;
    fpSleeveMat.normalMap = kit.jerseyNormal;
    fpSleeveMat.needsUpdate = true;
  };
  const initKit = acquireTeamKitTextures(initialTeamColor, (upgraded) => {
    if (fpTeamColor === initialTeamColor) applyFpKit(upgraded);
  });

  const fpGloveMat = new THREE.MeshStandardMaterial({
    color: 0xbcc6d4,
    map: initKit.gloves,
    normalMap: initKit.glovesNormal,
    normalScale: new THREE.Vector2(0.85, 0.85),
    roughness: 0.64,
    metalness: 0.1,
    envMapIntensity: 0.85,
  });
  const fpPalmMat = new THREE.MeshStandardMaterial({
    color: 0x1a1f28,
    normalMap: initKit.glovesNormal,
    normalScale: new THREE.Vector2(0.6, 0.6),
    roughness: 0.84,
    metalness: 0.06,
  });
  const fpArmorMat = new THREE.MeshStandardMaterial({
    color: new THREE.Color(TEAM_HEX[initialTeamColor]).multiplyScalar(0.56),
    roughness: 0.44,
    metalness: 0.10,
  });
  const fpSleeveMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    map: initKit.jersey,
    normalMap: initKit.jerseyNormal,
    normalScale: new THREE.Vector2(0.75, 0.75),
    roughness: 0.74,
    metalness: 0.05,
    envMapIntensity: 0.85,
  });

  // --- Shared Core Procedural Receiver ---
  const receiver = new THREE.Mesh(new THREE.BoxGeometry(0.052, 0.068, 0.23), bodyMat);
  receiver.position.set(0, 0, -0.145);
  proceduralGroup.add(receiver);

  const topRailAsaGroup = new THREE.Group();
  const topRail = new THREE.Mesh(new THREE.BoxGeometry(0.036, 0.012, 0.21), accentMat);
  topRail.position.set(0, 0.038, -0.145);
  topRailAsaGroup.add(topRail);
  const asaBlock = new THREE.Mesh(new THREE.BoxGeometry(0.032, 0.024, 0.062), accentMat);
  asaBlock.position.set(0, -0.146, -0.068);
  topRailAsaGroup.add(asaBlock);
  mergeStaticMeshesByMaterial(topRailAsaGroup);
  proceduralGroup.add(topRailAsaGroup);

  // Moving backblock bolt (Autococker / Automag / Carbine / Spyder / Stingray / VM-68 reciprocation)
  const bolt = new THREE.Mesh(new THREE.BoxGeometry(0.046, 0.044, 0.052), accentMat);
  bolt.position.set(0, 0.014, -0.012);
  proceduralGroup.add(bolt);

  const cockerRecipChrome = new THREE.Group();
  const boltPin = new THREE.Mesh(new THREE.CylinderGeometry(0.008, 0.008, 0.035, 10), chromeMat);
  boltPin.position.set(0, 0.042, -0.016);
  cockerRecipChrome.add(boltPin);

  const cockerPumpArm = new THREE.Mesh(new THREE.CylinderGeometry(0.0035, 0.0035, 0.27, 8), chromeMat);
  cockerPumpArm.rotation.x = Math.PI / 2;
  cockerPumpArm.position.set(0.024, -0.012, -0.145);
  cockerRecipChrome.add(cockerPumpArm);
  mergeStaticMeshesByMaterial(cockerRecipChrome);
  proceduralGroup.add(cockerRecipChrome);

  // --- Ported Multi-Stage Barrel Assembly ---
  const barrelGroup = new THREE.Group();
  barrelGroup.position.set(0, 0.009, -0.255);
  const barrelTube = new THREE.Mesh(new THREE.CylinderGeometry(0.0125, 0.0145, 0.34, 16), barrelMat);
  barrelTube.rotation.x = Math.PI / 2;
  barrelTube.position.z = -0.17;
  barrelGroup.add(barrelTube);

  const barrelCollar = new THREE.Mesh(new THREE.CylinderGeometry(0.017, 0.017, 0.042, 12), accentMat);
  barrelCollar.rotation.x = Math.PI / 2;
  barrelCollar.position.z = -0.025;
  barrelGroup.add(barrelCollar);

  for (let i = 0; i < 3; i++) {
    const portRing = new THREE.Mesh(new THREE.CylinderGeometry(0.0132, 0.0132, 0.008, 10), gripMat);
    portRing.rotation.x = Math.PI / 2;
    portRing.position.z = -0.24 - i * 0.026;
    barrelGroup.add(portRing);
  }
  mergeStaticMeshesByMaterial(barrelGroup);
  proceduralGroup.add(barrelGroup);

  // --- Ergonomic 45° Grip Frame + Trigger Guard + Bottomline ASA + HPA/CO2 Tank ---
  const grip = new THREE.Mesh(new THREE.BoxGeometry(0.034, 0.115, 0.052), gripMat);
  grip.position.set(0, -0.088, -0.082);
  grip.rotation.x = 0.22;
  proceduralGroup.add(grip);

  const triggerGuard = new THREE.Mesh(new THREE.BoxGeometry(0.018, 0.04, 0.068), bodyMat);
  triggerGuard.position.set(0, -0.055, -0.125);
  proceduralGroup.add(triggerGuard);

  const triggerBlade = new THREE.Mesh(new THREE.BoxGeometry(0.008, 0.032, 0.012), chromeMat);
  triggerBlade.position.set(0, -0.052, -0.122);
  triggerBlade.rotation.x = -0.25;
  proceduralGroup.add(triggerBlade);

  const rearTankGroup = new THREE.Group();
  const tankBody = new THREE.Mesh(new THREE.CylinderGeometry(0.033, 0.033, 0.19, 14), co2Mat);
  tankBody.rotation.x = Math.PI / 2 + 0.14;
  tankBody.position.set(0, -0.122, 0.042);
  rearTankGroup.add(tankBody);
  const tankReg = new THREE.Mesh(new THREE.CylinderGeometry(0.014, 0.017, 0.045, 12), brassMat);
  tankReg.rotation.x = Math.PI / 2 + 0.14;
  tankReg.position.set(0, -0.138, -0.048);
  rearTankGroup.add(tankReg);
  proceduralGroup.add(rearTankGroup);

  // --- Smoked Translucent Live Speedball Hopper (48 live dropping paintballs, shared across procedural & MD3!) ---
  const liveHopper = new LiveHopperAssembly(initialTeamColor);
  gunGroup.add(liveHopper.root);

  // =========================================================================
  // AUTHENTIC DP2 PROCEDURAL FALLBACK SUB-ASSEMBLIES
  // =========================================================================

  // 1. AUTOCOCKER / SPYDER
  const cockerGroup = new THREE.Group();
  const frontBlock = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.062, 0.034), accentMat);
  frontBlock.position.set(0, -0.018, -0.268);
  cockerGroup.add(frontBlock);

  const vertReg = new THREE.Mesh(new THREE.CylinderGeometry(0.015, 0.016, 0.115, 12), bodyMat);
  vertReg.position.set(0, -0.098, -0.258);
  vertReg.rotation.x = 0.08;
  cockerGroup.add(vertReg);

  const vertRegCollar = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.018, 0.018, 12), chromeMat);
  vertRegCollar.position.set(0, -0.058, -0.262);
  cockerGroup.add(vertRegCollar);

  const lpr = new THREE.Mesh(new THREE.CylinderGeometry(0.011, 0.012, 0.082, 12), chromeMat);
  lpr.rotation.x = Math.PI / 2;
  lpr.position.set(0, -0.038, -0.315);
  cockerGroup.add(lpr);

  const ramCyl = new THREE.Mesh(new THREE.CylinderGeometry(0.0085, 0.0085, 0.075, 10), brassMat);
  ramCyl.rotation.x = Math.PI / 2;
  ramCyl.position.set(0.024, -0.022, -0.295);
  cockerGroup.add(ramCyl);

  const threeWay = new THREE.Mesh(new THREE.CylinderGeometry(0.0075, 0.0075, 0.064, 10), chromeMat);
  threeWay.rotation.x = Math.PI / 2;
  threeWay.position.set(-0.022, -0.024, -0.298);
  cockerGroup.add(threeWay);

  const timingRod = new THREE.Mesh(new THREE.CylinderGeometry(0.0028, 0.0028, 0.16, 8), chromeMat);
  timingRod.rotation.x = Math.PI / 2;
  timingRod.position.set(-0.022, -0.035, -0.195);
  cockerGroup.add(timingRod);

  cockerGroup.add(
    createCurvedTube(
      [
        new THREE.Vector3(0, -0.15, -0.252),
        new THREE.Vector3(0.012, -0.166, -0.19),
        new THREE.Vector3(0.01, -0.16, -0.115),
        new THREE.Vector3(0.006, -0.146, -0.072),
      ],
      0.0055,
      chromeMat,
    ),
  );
  cockerGroup.add(
    createCurvedTube(
      [
        new THREE.Vector3(-0.022, -0.028, -0.32),
        new THREE.Vector3(-0.016, -0.056, -0.326),
        new THREE.Vector3(0.018, -0.052, -0.322),
        new THREE.Vector3(0.024, -0.024, -0.315),
      ],
      0.0032,
      bodyMat,
    ),
  );

  const cockingRod = new THREE.Mesh(new THREE.CylinderGeometry(0.0045, 0.0045, 0.075, 8), chromeMat);
  cockingRod.rotation.x = Math.PI / 2;
  cockingRod.position.set(0, -0.018, 0.018);
  cockerGroup.add(cockingRod);
  mergeStaticMeshesByMaterial(cockerGroup, new Set<THREE.Object3D>([cockingRod]));
  proceduralGroup.add(cockerGroup);

  // 2. AUTOMAG
  const automagGroup = new THREE.Group();
  const magTube = new THREE.Mesh(new THREE.CylinderGeometry(0.024, 0.024, 0.255, 14), chromeMat);
  magTube.rotation.x = Math.PI / 2;
  magTube.position.set(0, 0.006, -0.145);
  automagGroup.add(magTube);

  const magRail = new THREE.Mesh(new THREE.BoxGeometry(0.036, 0.026, 0.24), bodyMat);
  magRail.position.set(0, -0.024, -0.145);
  automagGroup.add(magRail);

  const powerfeedBase = new THREE.Mesh(new THREE.CylinderGeometry(0.016, 0.017, 0.075, 10), chromeMat);
  powerfeedBase.position.set(0.024, 0.028, -0.195);
  powerfeedBase.rotation.z = -0.68;
  automagGroup.add(powerfeedBase);

  const powerfeedPlug = new THREE.Mesh(new THREE.CylinderGeometry(0.014, 0.014, 0.022, 10), accentMat);
  powerfeedPlug.position.set(0.014, 0.032, -0.228);
  powerfeedPlug.rotation.x = Math.PI / 2;
  automagGroup.add(powerfeedPlug);

  const magValve = new THREE.Mesh(new THREE.CylinderGeometry(0.022, 0.022, 0.068, 12), accentMat);
  magValve.rotation.x = Math.PI / 2;
  magValve.position.set(0, 0.004, -0.025);
  automagGroup.add(magValve);

  const magAsa = new THREE.Mesh(new THREE.BoxGeometry(0.032, 0.024, 0.062), accentMat);
  magAsa.position.set(0, -0.146, -0.068);
  automagGroup.add(magAsa);

  automagGroup.add(
    createCurvedTube(
      [
        new THREE.Vector3(0.02, -0.004, -0.025),
        new THREE.Vector3(0.044, -0.052, -0.022),
        new THREE.Vector3(0.036, -0.128, -0.044),
        new THREE.Vector3(0.012, -0.145, -0.068),
      ],
      0.0055,
      chromeMat,
    ),
  );
  mergeStaticMeshesByMaterial(automagGroup);
  automagGroup.visible = false;
  proceduralGroup.add(automagGroup);

  // 3. PGP / TRRACER PUMP
  const pgpGroup = new THREE.Group();
  const pgpFeedTube = new THREE.Mesh(new THREE.CylinderGeometry(0.0145, 0.0145, 0.28, 12), brassMat);
  pgpFeedTube.rotation.x = Math.PI / 2;
  pgpFeedTube.position.set(0, 0.034, -0.2);
  pgpGroup.add(pgpFeedTube);

  const pgpFeedCap = new THREE.Mesh(new THREE.CylinderGeometry(0.016, 0.016, 0.022, 10), gripMat);
  pgpFeedCap.rotation.x = Math.PI / 2;
  pgpFeedCap.position.set(0, 0.034, -0.345);
  pgpGroup.add(pgpFeedCap);

  const pgpLowerTube = new THREE.Mesh(new THREE.CylinderGeometry(0.0155, 0.0155, 0.25, 12), brassMat);
  pgpLowerTube.rotation.x = Math.PI / 2;
  pgpLowerTube.position.set(0, -0.022, -0.185);
  pgpGroup.add(pgpLowerTube);

  const pgpCo2Cap = new THREE.Mesh(new THREE.CylinderGeometry(0.019, 0.015, 0.024, 10), brassMat);
  pgpCo2Cap.rotation.x = Math.PI / 2;
  pgpCo2Cap.position.set(0, -0.022, -0.322);
  pgpGroup.add(pgpCo2Cap);

  const pumpSlide = new THREE.Group();
  const pumpGrip = new THREE.Mesh(new THREE.CylinderGeometry(0.023, 0.023, 0.115, 12), gripMat);
  pumpGrip.rotation.x = Math.PI / 2;
  pumpGrip.position.set(0, -0.022, -0.245);
  pumpSlide.add(pumpGrip);
  for (let i = 0; i < 5; i++) {
    const rib = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.025, 0.008, 12), brassMat);
    rib.rotation.x = Math.PI / 2;
    rib.position.set(0, -0.022, -0.205 - i * 0.02);
    pumpSlide.add(rib);
  }
  mergeStaticMeshesByMaterial(pumpSlide);
  pgpGroup.add(pumpSlide);
  mergeStaticMeshesByMaterial(pgpGroup, new Set<THREE.Object3D>([pumpSlide]));
  pgpGroup.visible = false;
  proceduralGroup.add(pgpGroup);

  // 4. 68 CARBINE / VM-68 / STINGRAY
  const carbineGroup = new THREE.Group();
  const shroud = new THREE.Mesh(new THREE.CylinderGeometry(0.023, 0.024, 0.175, 12), gripMat);
  shroud.rotation.x = Math.PI / 2;
  shroud.position.set(0, 0.009, -0.345);
  carbineGroup.add(shroud);
  for (let i = 0; i < 4; i++) {
    const vent = new THREE.Mesh(new THREE.CylinderGeometry(0.0248, 0.0248, 0.01, 12), bodyMat);
    vent.rotation.x = Math.PI / 2;
    vent.position.set(0, 0.009, -0.285 - i * 0.036);
    carbineGroup.add(vent);
  }

  const foregrip = new THREE.Mesh(new THREE.BoxGeometry(0.028, 0.095, 0.038), gripMat);
  foregrip.position.set(0, -0.068, -0.335);
  foregrip.rotation.x = -0.12;
  carbineGroup.add(foregrip);

  const rearSight = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.022, 0.018), bodyMat);
  rearSight.position.set(0, 0.052, -0.065);
  carbineGroup.add(rearSight);
  const frontSight = new THREE.Mesh(new THREE.BoxGeometry(0.012, 0.026, 0.014), accentMat);
  frontSight.position.set(0, 0.044, -0.42);
  carbineGroup.add(frontSight);

  const carbineKnob = new THREE.Mesh(new THREE.CylinderGeometry(0.007, 0.007, 0.036, 10), chromeMat);
  carbineKnob.rotation.z = Math.PI / 2;
  carbineKnob.position.set(-0.038, 0.012, -0.11);
  carbineGroup.add(carbineKnob);

  carbineGroup.add(
    createCurvedTube(
      [
        new THREE.Vector3(0, -0.036, -0.24),
        new THREE.Vector3(-0.018, -0.105, -0.2),
        new THREE.Vector3(-0.012, -0.148, -0.125),
        new THREE.Vector3(-0.005, -0.146, -0.072),
      ],
      0.0052,
      chromeMat,
    ),
  );
  mergeStaticMeshesByMaterial(carbineGroup, new Set<THREE.Object3D>([carbineKnob]));
  carbineGroup.visible = false;
  proceduralGroup.add(carbineGroup);

  // =========================================================================
  // SCULPTED PADDED PAINTBALL GLOVES (TRIGGER HAND + FOREGRIP/PUMP/WIPE HAND!)
  // =========================================================================
  const rightGlove = buildSculptedGloveAssembly('right', fpGloveMat, fpPalmMat, fpArmorMat, fpSleeveMat);
  rightGlove.group.position.set(0.02, -0.082, -0.072);
  rightGlove.group.rotation.set(0.16, 0.06, 0.06);
  proceduralGroup.add(rightGlove.group);

  // Left glove sits under gunGroup directly so visor-wipe works smoothly on BOTH procedural AND real MD3!
  const leftGlove = buildSculptedGloveAssembly('left', fpGloveMat, fpPalmMat, fpArmorMat, fpSleeveMat);
  const leftRestPos = new THREE.Vector3(-0.028, -0.092, -0.252);
  const leftRestRot = new THREE.Euler(0.14, -0.58, -0.35);
  leftGlove.group.position.copy(leftRestPos);
  leftGlove.group.rotation.copy(leftRestRot);
  gunGroup.add(leftGlove.group);

  // --- Layered CO2 Muzzle Mist Flash ---
  const flashMat = new THREE.MeshBasicMaterial({
    color: 0xeaf8ff,
    transparent: true,
    opacity: 0,
    depthWrite: false,
  });
  const muzzleFlash = new THREE.Mesh(new THREE.SphereGeometry(0.045, 8, 6), flashMat);
  muzzleFlash.position.set(0, 0.009, -0.605);
  muzzleFlash.visible = false;
  gunGroup.add(muzzleFlash);

  // =========================================================================
  // REAL DP3 `v_*/tris.md3` VIEWMODEL STREAMING & SLOT MANAGEMENT (ALL 8!)
  // =========================================================================
  const basePos = new THREE.Vector3(0.22, -0.22, -0.26);
  root.position.copy(basePos);

  const md3Slots: Partial<Record<MarkerId, BuiltFpMd3Slot | null>> = {};
  const md3Loading = new Set<MarkerId>();

  let currentMarker: MarkerId = 'autococker';
  let currentBarrel: BarrelId = 'chrome';
  let hasInitializedMarker = false;
  let activeMd3Slot: BuiltFpMd3Slot | null = null;

  let recoil = 0;
  let recoilRollSign = 1;
  let pendingHopperRecoil = 0;
  let pumpCycle = 0;
  let visorWipeTimer = 0;
  const VISOR_WIPE_DURATION = 0.42;
  let equipTimer = 0;
  const EQUIP_DURATION = 0.24;
  let co2SwapTimer = 0;
  let co2SwapDuration = 0.98;
  let co2SwapHissed = false;
  let dryFireTimer = 0;
  const DRY_FIRE_DURATION = 0.13;
  let noAirState = false;
  let flashTimer = 0;
  let bobPhase = 0;
  let duckBlend = 0;
  let airLift = 0;

  const tmpBodyLift = new THREE.Color(0x556275);
  const tmpAccentLift = new THREE.Color(0xffffff);

  const syncActiveVisualMode = () => {
    const slot = md3Slots[currentMarker] ?? null;
    activeMd3Slot = slot;
    const useMd3 = slot !== null;

    proceduralGroup.visible = !useMd3;
    md3Container.visible = useMd3;

    // Toggle only the active marker's MD3 slot inside md3Container
    for (const key of Object.keys(md3Slots) as MarkerId[]) {
      const s = md3Slots[key];
      if (s) s.group.visible = useMd3 && key === currentMarker;
    }

    // Left sculpted glove stays visible on procedural rig, OR during visor-wipe on real MD3!
    leftGlove.group.visible = !useMd3 || visorWipeTimer > 0;

    // Position LiveHopperAssembly & muzzleFlash cleanly for either real MD3 or procedural rig!
    liveHopper.setMarker(currentMarker);
    if (useMd3 && slot) {
      if (slot.hopperMount && VIEWMODEL_ASSET_SPECS[currentMarker].hasHopper) {
        liveHopper.root.visible = true;
        liveHopper.root.scale.setScalar(slot.hopperMount.scale);
        liveHopper.root.position.set(
          slot.hopperMount.pos[0],
          slot.hopperMount.pos[1],
          slot.hopperMount.pos[2],
        );
      } else {
        liveHopper.root.visible = false;
      }
      muzzleFlash.position.set(
        slot.muzzleLocalPos[0],
        slot.muzzleLocalPos[1],
        slot.muzzleLocalPos[2],
      );
    } else {
      liveHopper.root.scale.setScalar(1);
      const isPgp = currentMarker === 'pgp';
      const isMag = currentMarker === 'automag';
      const isCarbine = currentMarker === 'carbine' || currentMarker === 'vm68' || currentMarker === 'stingray';
      const bScale = isPgp ? 0.56 : isMag ? 0.94 : isCarbine ? 1.05 : 1.0;
      muzzleFlash.position.set(0, 0.009, -0.255 - 0.345 * bScale);
    }
  };

  const ensureMd3ViewModel = (marker: MarkerId) => {
    if (md3Slots[marker] !== undefined || md3Loading.has(marker)) return;
    if (typeof fetch !== 'function') return;
    md3Loading.add(marker);

    void Promise.all([loadViewModelMd3(marker), loadViewModelMaterials(marker)])
      .then(([parsed, mats]) => {
        md3Loading.delete(marker);
        if (!parsed || !mats || parsed.surfaces.length === 0) {
          md3Slots[marker] = null;
          return;
        }

        const spec = VIEWMODEL_ASSET_SPECS[marker];
        const align = VIEWMODEL_ALIGNMENT[marker];
        const cutout = spec.hasHopper ? extractViewModelHopperMask(parsed) : null;

        const slotGroup = new THREE.Group();
        slotGroup.name = `fp_md3_${marker}`;
        slotGroup.userData.dp3NoDynamicShadow = true;
        slotGroup.userData.dp3NoReflectiveOverride = true;
        slotGroup.scale.setScalar(align.scale);
        slotGroup.position.set(
          -basePos.x + align.eyeAdj[0],
          -basePos.y + align.eyeAdj[1],
          -basePos.z + align.eyeAdj[2],
        );

        const animEntries: { mesh: THREE.Mesh; surfaceIndex?: number }[] = [];
        const hasDistinctPerSurfaceMats = Object.keys(mats.bySurfaceName).length > 0;

        if (hasDistinctPerSurfaceMats) {
          // Multi-material viewmodel (`v_pgp`: body + pump + hand = 3 draw calls total!)
          for (let s = 0; s < parsed.surfaces.length; s++) {
            const surf = parsed.surfaces[s];
            const overrideIdx = cutout?.filteredIndicesPerSurface[s];
            if ((overrideIdx ?? surf.indices).length === 0) continue;
            const geom = buildMd3SurfaceGeometry(surf, 0, overrideIdx);
            const mat = mats.bySurfaceName[surf.name.toLowerCase()] ?? mats.defaultMaterial;
            const mesh = new THREE.Mesh(geom, mat);
            mesh.name = `fp_md3_${marker}_${surf.name}`;
            mesh.castShadow = false;
            mesh.receiveShadow = false;
            mesh.frustumCulled = false;
            mesh.userData.dp3NoDynamicShadow = true;
            mesh.userData.dp3NoReflectiveOverride = true;
            slotGroup.add(mesh);
            animEntries.push({ mesh, surfaceIndex: s });
          }
        } else {
          // Unified single-skin marker (`v_autoc`, `v_autom`, `v_68carbine`, `v_spyder`, `v_sting`, `v_trrac`, `v_vm68` = 1 draw call!)
          const geom = buildMergedMd3Geometry(parsed.surfaces, 0, cutout?.filteredIndicesPerSurface);
          const mesh = new THREE.Mesh(geom, mats.defaultMaterial);
          mesh.name = `fp_md3_${marker}_mesh`;
          mesh.castShadow = false;
          mesh.receiveShadow = false;
          mesh.frustumCulled = false;
          mesh.userData.dp3NoDynamicShadow = true;
          mesh.userData.dp3NoReflectiveOverride = true;
          slotGroup.add(mesh);
          animEntries.push({ mesh });
        }

        // Compute exact LiveHopperAssembly mount onto the real feedneck from the stripped hopper bounds!
        let hopperMount: { pos: [number, number, number]; scale: number } | null = null;
        if (spec.hasHopper && cutout) {
          const targetLen = cutout.hopperSize[2] * align.scale;
          const hScale = Math.max(0.80, Math.min(1.30, targetLen / HOPPER_SHELL_LENGTH_M));
          const cx = slotGroup.position.x + cutout.hopperCenter[0] * align.scale;
          const cy = slotGroup.position.y + cutout.hopperCenter[1] * align.scale;
          const cz = slotGroup.position.z + cutout.hopperCenter[2] * align.scale;
          hopperMount = {
            scale: hScale,
            pos: [
              cx - HOPPER_SHELL_CENTER.x * hScale,
              cy - HOPPER_SHELL_CENTER.y * hScale,
              cz - HOPPER_SHELL_CENTER.z * hScale,
            ],
          };
        }

        const rawTip = estimateParsedMuzzleTip(parsed);
        const muzzleLocalPos: [number, number, number] = [
          slotGroup.position.x + rawTip[0] * align.scale,
          slotGroup.position.y + rawTip[1] * align.scale,
          slotGroup.position.z + rawTip[2] * align.scale,
        ];

        const built: BuiltFpMd3Slot = {
          marker,
          parsed,
          group: slotGroup,
          animEntries,
          hopperMount,
          muzzleLocalPos,
          wasAnimating: false,
        };
        slotGroup.visible = false;
        md3Container.add(slotGroup);
        md3Slots[marker] = built;

        if (currentMarker === marker) {
          syncActiveVisualMode();
        }
      })
      .catch(() => {
        md3Loading.delete(marker);
        md3Slots[marker] = null;
      });
  };

  /** Applies zero-GC MD3 pump-frame interpolation on `pgp` (10 frames) & `trracer` (5 frames). */
  const updateMd3PumpFrames = (slot: BuiltFpMd3Slot) => {
    const numFrames = slot.parsed.numFrames;
    if (numFrames <= 1) return;

    if (pumpCycle <= 0.0001) {
      if (slot.wasAnimating) {
        for (let i = 0; i < slot.animEntries.length; i++) {
          const entry = slot.animEntries[i];
          interpolateMd3Geometry(slot.parsed, 0, 0, 0, entry.mesh.geometry, entry.surfaceIndex);
        }
        slot.wasAnimating = false;
      }
      return;
    }

    const u = Math.max(0, Math.min(1, 1 - pumpCycle));
    let frameA = 0;
    let frameB = 0;
    let alpha = 0;

    if (slot.marker === 'pgp' && numFrames >= 7) {
      // Real v_pgp 10-frame pump stroke: f0 (rest) -> f1..f3 (full rear pull) -> f4..f6 (push & lock)
      const fPos = u * 6.0;
      frameA = Math.min(6, Math.floor(fPos));
      frameB = Math.min(6, frameA + 1);
      alpha = fPos - frameA;
    } else if (slot.marker === 'trracer' && numFrames >= 5) {
      // Real v_trrac 5-frame pump stroke: f0 (rest) -> f3 (full rear pull) -> f4 (forward return) -> f0 (lock)
      if (u < 0.36) {
        frameA = 0;
        frameB = 3;
        alpha = u / 0.36;
      } else if (u < 0.72) {
        frameA = 3;
        frameB = 4;
        alpha = (u - 0.36) / 0.36;
      } else {
        frameA = 4;
        frameB = 0;
        alpha = (u - 0.72) / 0.28;
      }
    } else {
      const fPos = u * (numFrames - 1);
      frameA = Math.min(numFrames - 1, Math.floor(fPos));
      frameB = Math.min(numFrames - 1, frameA + 1);
      alpha = fPos - frameA;
    }

    for (let i = 0; i < slot.animEntries.length; i++) {
      const entry = slot.animEntries[i];
      interpolateMd3Geometry(slot.parsed, frameA, frameB, alpha, entry.mesh.geometry, entry.surfaceIndex);
    }
    slot.wasAnimating = true;
  };

  return {
    root,
    bolt,
    muzzleFlash,

    setTeamColor(color: TeamColor) {
      if (color === fpTeamColor) return;
      fpTeamColor = color;
      const hex = TEAM_HEX[color] ?? TEAM_HEX.blue;
      fpArmorMat.color.setHex(hex).multiplyScalar(0.56);
      liveHopper.setTeamColor(color);
      const kit = acquireTeamKitTextures(color, (upgraded) => {
        if (fpTeamColor === color) applyFpKit(upgraded);
      });
      applyFpKit(kit);
    },

    triggerVisorWipe() {
      visorWipeTimer = VISOR_WIPE_DURATION;
      leftGlove.group.visible = true;
    },

    triggerEquip() {
      equipTimer = EQUIP_DURATION;
      pumpCycle = 0;
      dryFireTimer = 0;
    },

    triggerCo2Swap(tier?: Co2BottleSize | string, durationMs?: number) {
      co2SwapDuration = resolveCo2SwapDurationSec(tier, durationMs);
      co2SwapTimer = co2SwapDuration;
      co2SwapHissed = false;
      dryFireTimer = 0;
    },

    triggerDryFire() {
      dryFireTimer = DRY_FIRE_DURATION;
      // Micro-jolt without full recoil kick or muzzle mist!
      recoil = Math.min(0.28, recoil + 0.14);
      recoilRollSign = -recoilRollSign;
    },

    setNoAir(noAir: boolean) {
      noAirState = Boolean(noAir);
    },

    isUsingRealMd3() {
      return activeMd3Slot !== null;
    },

    getCurrentMarker() {
      return currentMarker;
    },

    updateHopper(
      dt: number,
      ammo: number,
      hopperMax: number,
      strafeAccelX: number,
      verticalAccelY: number,
      recoilImpulse: number,
      teamColor?: TeamColor,
    ) {
      const combinedRecoil = Math.max(recoilImpulse, pendingHopperRecoil);
      pendingHopperRecoil = 0;
      liveHopper.update(
        dt,
        ammo,
        hopperMax,
        strafeAccelX,
        verticalAccelY,
        combinedRecoil,
        teamColor ?? fpTeamColor,
      );
    },

    setMarker(marker: MarkerId, barrelId: BarrelId) {
      const switched = hasInitializedMarker && marker !== currentMarker;
      hasInitializedMarker = true;
      currentMarker = marker;
      currentBarrel = barrelId;

      const mp = MARKER_PROFILES[marker];
      bodyMat.color.setHex(mp.bodyColor).lerp(tmpBodyLift, 0.24);
      accentMat.color.setHex(mp.accentColor).lerp(tmpAccentLift, 0.1);
      brushedBarrel.setProfile(currentBarrel);

      const isPgp = marker === 'pgp';
      const isCocker = marker === 'autococker';
      const isMag = marker === 'automag';
      const isCarbine = marker === 'carbine' || marker === 'vm68' || marker === 'stingray';
      const isPump = Boolean(mp.pumpAction);

      // Update procedural fallback silhouettes (all 8 markers cleanly differentiated!)
      cockerGroup.visible = isCocker || marker === 'spyder';
      automagGroup.visible = isMag;
      pgpGroup.visible = isPgp || marker === 'trracer';
      carbineGroup.visible = isCarbine;

      receiver.visible = !isMag;
      topRailAsaGroup.visible = !isPgp && !isMag;
      bolt.visible = !isPgp;
      cockerRecipChrome.visible = isCocker || marker === 'spyder';

      liveHopper.setAccentColor(accentMat.color.getHex());
      rearTankGroup.visible = !isPgp;

      if (isPgp || marker === 'trracer') {
        leftRestPos.set(-0.022, -0.044, -0.242);
        leftRestRot.set(0.18, -0.44, -0.95);
      } else if (isCarbine) {
        leftRestPos.set(-0.026, -0.072, -0.328);
        leftRestRot.set(0.12, -0.52, -0.28);
      } else if (isMag) {
        leftRestPos.set(-0.026, -0.056, -0.232);
        leftRestRot.set(0.16, -0.5, -0.82);
      } else {
        leftRestPos.set(-0.028, -0.094, -0.252);
        leftRestRot.set(0.14, -0.58, -0.32);
      }

      const bScale = isPgp ? 0.56 : isMag ? 0.94 : isCarbine ? 1.05 : 1.0;
      barrelGroup.scale.set(1, 1, bScale);
      if (isPump) pumpCycle = 0;

      if (switched) {
        equipTimer = EQUIP_DURATION;
        dryFireTimer = 0;
      }

      syncActiveVisualMode();
      ensureMd3ViewModel(marker);
    },

    triggerRecoil(kick: number) {
      recoil = Math.min(1.0, recoil + kick * 10.5);
      recoilRollSign = -recoilRollSign;
      pendingHopperRecoil = Math.min(2.5, pendingHopperRecoil + kick * 12.0);
      if (!noAirState) {
        flashTimer = 0.048;
      }
      if (MARKER_PROFILES[currentMarker].pumpAction) {
        pumpCycle = 1.0;
      }
    },

    update(dt: number, speed2d: number, onGround: boolean, ducked: boolean) {
      const clampedDt = Math.min(0.05, Math.max(0, dt));
      const prof = VIEWMODEL_ALIGNMENT[currentMarker];
      const [kickBack, pitchMul, rollJolt, recoveryRate] = prof.recoilProfile;

      recoil = Math.max(0, recoil - clampedDt * recoveryRate);
      if (pumpCycle > 0) {
        const pumpRate = currentMarker === 'pgp' ? 2.15 : 2.75;
        pumpCycle = Math.max(0, pumpCycle - clampedDt * pumpRate);
      }
      if (visorWipeTimer > 0) {
        visorWipeTimer = Math.max(0, visorWipeTimer - clampedDt);
      }
      if (equipTimer > 0) {
        equipTimer = Math.max(0, equipTimer - clampedDt);
      }
      if (co2SwapTimer > 0) {
        co2SwapTimer = Math.max(0, co2SwapTimer - clampedDt);
      }
      if (dryFireTimer > 0) {
        dryFireTimer = Math.max(0, dryFireTimer - clampedDt);
      }

      if (flashTimer > 0) {
        flashTimer -= clampedDt;
        const t = Math.max(0, flashTimer / 0.048);
        muzzleFlash.visible = t > 0.001;
        flashMat.opacity = t * 0.48;
        muzzleFlash.scale.setScalar(0.85 + (1 - t) * 1.55);
      } else if (muzzleFlash.visible) {
        muzzleFlash.visible = false;
        flashMat.opacity = 0;
      }

      // Smooth crouch-slide tilt & strafe-jump airborne float
      const targetDuck = ducked ? 1 : 0;
      duckBlend += (targetDuck - duckBlend) * Math.min(1, clampedDt * 14);
      const targetAir = onGround ? 0 : 1;
      airLift += (targetAir - airLift) * Math.min(1, clampedDt * 10);

      if (onGround && speed2d > 20) {
        bobPhase += clampedDt * Math.min(13, speed2d * 0.032);
      }
      const speedNorm = Math.min(1, speed2d / 280);
      const bobX = Math.cos(bobPhase) * 0.0085 * speedNorm * (1 - airLift * 0.6);
      const bobY = Math.abs(Math.sin(bobPhase)) * 0.0095 * speedNorm * (1 - airLift * 0.6);

      // 1. Equip / holster draw sweep offset
      let animPosX = 0;
      let animPosY = 0;
      let animPosZ = 0;
      let animPitch = 0;
      let animYaw = 0;
      let animRoll = 0;

      if (equipTimer > 0) {
        const u = 1 - equipTimer / EQUIP_DURATION; // 0 -> 1
        const inv = 1 - u;
        const ease = inv * inv * (3 - 2 * inv);
        animPosX += 0.045 * ease;
        animPosY -= 0.145 * ease;
        animPosZ += 0.065 * ease;
        animPitch -= 0.44 * ease;
        animRoll += 0.22 * ease;
      }

      // 2. CO2 tank / 12g cartridge swap dip, twist-lock & recovery
      if (co2SwapTimer > 0) {
        const p = 1 - co2SwapTimer / Math.max(0.1, co2SwapDuration); // 0 -> 1
        const dipWeight =
          p < 0.26
            ? p / 0.26
            : p > 0.74
              ? Math.max(0, (1 - p) / 0.26)
              : 1;
        const smoothDip = dipWeight * dipWeight * (3 - 2 * dipWeight);
        // Quarter-turn thread-on wrist twist + lock impulse around p=0.66
        const twistWave = p >= 0.26 && p <= 0.74 ? Math.sin(((p - 0.26) / 0.48) * Math.PI * 4) : 0;
        const lockPulse = p >= 0.62 && p <= 0.72 ? Math.sin(((p - 0.62) / 0.10) * Math.PI) : 0;
        if (!co2SwapHissed && p >= 0.64) {
          co2SwapHissed = true;
          flashTimer = Math.max(flashTimer, 0.032);
        }

        animPosX -= 0.055 * smoothDip;
        animPosY -= 0.155 * smoothDip - lockPulse * 0.014;
        animPosZ += 0.042 * smoothDip;
        animPitch += 0.28 * smoothDip + lockPulse * 0.055;
        animYaw += 0.14 * smoothDip;
        animRoll += 0.54 * smoothDip + twistWave * 0.095;
      }

      // 3. Dry-fire `NO AIR` / empty click sharp mechanical jolt
      if (dryFireTimer > 0) {
        const d = dryFireTimer / DRY_FIRE_DURATION; // 1 -> 0
        const snap = Math.sin(d * Math.PI * 2.5) * d;
        animPosZ -= 0.011 * d;
        animPitch -= 0.042 * d + snap * 0.018;
        animRoll += recoilRollSign * 0.058 * snap;
      }

      root.position.set(
        basePos.x + bobX - duckBlend * 0.018 + animPosX,
        basePos.y - bobY - duckBlend * 0.022 - airLift * 0.012 + recoil * 0.012 + animPosY,
        basePos.z + recoil * kickBack + animPosZ,
      );
      root.rotation.set(
        recoil * pitchMul - airLift * 0.025 + animPitch,
        animYaw,
        -duckBlend * 0.12 + recoil * rollJolt * recoilRollSign + animRoll,
      );

      // Drive real multi-frame MD3 pump animation (`pgp` 10 frames, `trracer` 5 frames)
      if (activeMd3Slot) {
        updateMd3PumpFrames(activeMd3Slot);
      }

      // Procedural mechanical bolt / backblock / pump-handle cycling (always updated for fallback & bolt ref!)
      bolt.position.z = -0.012 + recoil * 0.042;
      cockerRecipChrome.position.z = recoil * 0.042;
      cockingRod.position.z = 0.018 + recoil * 0.034;
      carbineKnob.position.z = -0.11 + recoil * 0.048;

      triggerBlade.rotation.x = -0.25 + recoil * 0.32;
      if (rightGlove.triggerFinger) {
        rightGlove.triggerFinger.rotation.x = -recoil * 0.24;
        rightGlove.triggerFinger.position.z = -0.036 + recoil * 0.007;
      }

      const pumpPull = Math.sin(pumpCycle * Math.PI);
      pumpSlide.position.z = pumpPull * 0.062;
      const pumpOffsetZ = MARKER_PROFILES[currentMarker].pumpAction ? pumpPull * 0.062 : 0;

      // Left gloved hand: foregrip/pump on procedural rig, OR snappy visor wipe on both procedural & MD3!
      if (visorWipeTimer > 0) {
        leftGlove.group.visible = true;
        const p = 1 - visorWipeTimer / VISOR_WIPE_DURATION;
        const liftWeight =
          p < 0.22
            ? p / 0.22
            : p > 0.72
              ? Math.max(0, (1 - p) / 0.28)
              : 1;
        const easeLift = liftWeight * liftWeight * (3 - 2 * liftWeight);
        const swipeT = p <= 0.22 ? 0 : p >= 0.72 ? 1 : (p - 0.22) / 0.5;
        const easeSwipe = swipeT * swipeT * (3 - 2 * swipeT);

        const wipeX = -0.34 + easeSwipe * 0.38;
        const wipeY = 0.24 - Math.sin(easeSwipe * Math.PI) * 0.055;
        const wipeZ = 0.04 - Math.sin(easeSwipe * Math.PI) * 0.04;

        leftGlove.group.position.set(
          leftRestPos.x + (wipeX - leftRestPos.x) * easeLift,
          leftRestPos.y + (wipeY - leftRestPos.y) * easeLift,
          leftRestPos.z + pumpOffsetZ + (wipeZ - (leftRestPos.z + pumpOffsetZ)) * easeLift,
        );
        leftGlove.group.rotation.set(
          leftRestRot.x + (-0.52 - leftRestRot.x) * easeLift,
          leftRestRot.y + (0.65 - easeSwipe * 1.15 - leftRestRot.y) * easeLift,
          leftRestRot.z + (-1.35 + easeSwipe * 0.65 - leftRestRot.z) * easeLift,
        );
      } else {
        leftGlove.group.visible = activeMd3Slot === null;
        leftGlove.group.position.set(leftRestPos.x, leftRestPos.y, leftRestPos.z + pumpOffsetZ);
        leftGlove.group.rotation.copy(leftRestRot);
      }
    },
  };
}

/** Alias matching Wave 2 contract naming (`createFirstPersonMarker` / `createFirstPersonMarkerRig`). */
export const createFirstPersonMarker = createFirstPersonMarkerRig;

export function createThirdPersonPlayerRig(color: TeamColor): ThirdPersonPlayerRig {
  return createCharacterRig(color);
}

// ============================================================================
// WORLD CTF FLAG MESH (ALL 4 TEAM COLORS + NEUTRAL GOLD + REAL MD2 UPGRADE!)
// ============================================================================

function resolveFlagColorAndTeam(colorHexOrTeam: number | TeamFlagColor): { hex: number; team: TeamFlagColor } {
  if (typeof colorHexOrTeam === 'string') {
    const key: TeamFlagColor = colorHexOrTeam in FLAG_COLOR_HEX ? colorHexOrTeam : 'neutral';
    return { hex: FLAG_COLOR_HEX[key], team: key };
  }
  const hex = colorHexOrTeam;
  if (hex === TEAM_HEX.red) return { hex, team: 'red' };
  if (hex === TEAM_HEX.blue) return { hex, team: 'blue' };
  if (hex === TEAM_HEX.purple) return { hex, team: 'purple' };
  if (hex === TEAM_HEX.yellow) return { hex, team: 'yellow' };

  // Nearest-color fallback for custom team hex tints
  const c = new THREE.Color(hex);
  let bestTeam: TeamFlagColor = 'neutral';
  let bestDist = Infinity;
  const cmp = new THREE.Color();
  for (const key of ['red', 'blue', 'yellow', 'purple', 'neutral'] as const) {
    cmp.setHex(FLAG_COLOR_HEX[key]);
    const dr = c.r - cmp.r;
    const dg = c.g - cmp.g;
    const db = c.b - cmp.b;
    const d = dr * dr + dg * dg + db * db;
    if (d < bestDist) {
      bestDist = d;
      bestTeam = key;
    }
  }
  return { hex, team: bestTeam };
}

/**
 * Builds a competitive CTF world flag supporting all 4 DP2 team colors (`red`, `blue`, `yellow`,
 * `purple`) plus neutral gold (`neutral` / hex), with crisp procedural pole + reactive cloth TSL
 * fallback and automatic lazy upgrade to real 6-frame waving `models/items/flag/tris.md2`!
 */
export function createWorldFlagMesh(colorHexOrTeam: number | TeamFlagColor): THREE.Group {
  const { hex: colorHex, team: teamKey } = resolveFlagColorAndTeam(colorHexOrTeam);

  const group = new THREE.Group();
  group.name = `world_flag_${teamKey}`;

  const proceduralWrap = new THREE.Group();
  proceduralWrap.name = 'flag_procedural';

  const poleMat = new THREE.MeshStandardMaterial({ color: 0xe6edf5, metalness: 0.88, roughness: 0.18 });
  const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.032, 0.032, 2.35, 10), poleMat);
  pole.position.y = 1.175;
  pole.castShadow = true;
  proceduralWrap.add(pole);

  const finial = new THREE.Mesh(new THREE.SphereGeometry(0.055, 10, 8), poleMat);
  finial.position.y = 2.36;
  proceduralWrap.add(finial);

  const reactiveFlag = createReactiveFlagMaterial(colorHex, {
    waveAmp: 0.085,
    clothWidth: 0.98,
    clothHeight: 0.58,
    emissiveIntensity: 0.38,
  });
  const cloth = new THREE.Mesh(new THREE.PlaneGeometry(0.98, 0.58, 14, 4), reactiveFlag.material);
  cloth.position.set(0.49, 1.98, 0);
  cloth.name = 'flag_cloth';
  proceduralWrap.add(cloth);
  group.add(proceduralWrap);

  // Subtle vertical beacon ring for clear competitive sightlines
  const ringMat = new THREE.MeshBasicMaterial({
    color: colorHex,
    transparent: true,
    opacity: 0.42,
    side: THREE.DoubleSide,
  });
  const ring = new THREE.Mesh(new THREE.RingGeometry(0.45, 0.64, 24), ringMat);
  ring.rotation.x = -Math.PI / 2;
  ring.position.y = 0.06;
  ring.userData.dp3NoDynamicShadow = true;
  group.add(ring);

  // Real 6-frame MD2 wave animation handle hooked cleanly into `flagMaterial.update`!
  let md2Parsed: ParsedMd2 | null = null;
  let md2Geom: THREE.BufferGeometry | null = null;
  let md2MatRef: THREE.MeshStandardMaterial | null = null;
  let md2HasSkinTex = false;
  let md2WavePhase = 0;

  const baseUpdate = reactiveFlag.update.bind(reactiveFlag);
  const wrappedHandle: ReactiveFlagMaterialHandle = {
    material: reactiveFlag.material,
    uCarrierVel: reactiveFlag.uCarrierVel,
    update(dt: number, carrierVel?: THREE.Vector3 | [number, number, number]) {
      baseUpdate(dt, carrierVel);
      if (md2Parsed && md2Geom && md2Parsed.numFrames > 1) {
        const speed = carrierVel
          ? Array.isArray(carrierVel)
            ? Math.hypot(carrierVel[0], carrierVel[2])
            : Math.hypot(carrierVel.x, carrierVel.z)
          : 0;
        md2WavePhase = (md2WavePhase + Math.min(0.05, Math.max(0, dt)) * (4.2 + speed * 0.48)) % md2Parsed.numFrames;
        const fA = Math.floor(md2WavePhase) % md2Parsed.numFrames;
        const fB = (fA + 1) % md2Parsed.numFrames;
        const alpha = md2WavePhase - Math.floor(md2WavePhase);
        interpolateMd2Geometry(md2Parsed, fA, fB, alpha, md2Geom);
      }
    },
    setColor(nextHex: number) {
      reactiveFlag.setColor(nextHex);
      ringMat.color.setHex(nextHex);
      if (md2MatRef) {
        if (md2HasSkinTex) {
          md2MatRef.color.setHex(0xffffff).lerp(new THREE.Color(nextHex), 0.25);
        } else {
          md2MatRef.color.setHex(nextHex);
        }
        md2MatRef.emissive.setHex(nextHex);
      }
    },
    dispose() {
      reactiveFlag.dispose();
    },
  };
  group.userData.flagMaterial = wrappedHandle;
  group.userData.flagTeam = teamKey;

  // Lazy non-blocking upgrade to real DP3 `models/items/flag/tris.md2` + team skin!
  if (typeof fetch === 'function') {
    const skinPath = FLAG_SKIN_PATHS[teamKey];
    void Promise.all([loadParsedMd2(ITEM_MODEL_PATHS.flag), loadDp3AssetTexture(skinPath, true)])
      .then(([parsed, skinTex]) => {
        if (!parsed || parsed.numTriangles === 0) return;
        const geom = buildMd2Geometry(parsed, 0);
        const rawHeight = Math.max(0.1, parsed.boundsMax[1] - parsed.boundsMin[1]);
        const targetScale = 2.35 / rawHeight;

        const md2Mat = new THREE.MeshStandardMaterial({
          color: skinTex ? new THREE.Color(0xffffff).lerp(new THREE.Color(colorHex), 0.25) : new THREE.Color(colorHex),
          emissive: new THREE.Color(colorHex),
          emissiveIntensity: 0.22,
          roughness: 0.56,
          metalness: 0.08,
          side: THREE.DoubleSide,
        });
        if (skinTex) md2Mat.map = skinTex;
        const md2Mesh = new THREE.Mesh(geom, md2Mat);
        md2Mesh.name = 'flag_md2';
        md2Mesh.scale.setScalar(targetScale);
        md2Mesh.castShadow = true;
        md2Mesh.receiveShadow = true;
        group.add(md2Mesh);

        md2Parsed = parsed;
        md2Geom = geom;
        md2MatRef = md2Mat;
        md2HasSkinTex = Boolean(skinTex);
        proceduralWrap.visible = false;
        group.userData.usesRealMd2 = true;
      })
      .catch(() => {
        // Standalone fallback stays active silently
      });
  }

  return group;
}

// ============================================================================
// PAINT & SMOKE GRENADE MESH (SHARP PROCEDURAL FALLBACK + REAL MD2 UPGRADE!)
// ============================================================================

/**
 * Creates a crisp 3D paint or smoke grenade mesh (`air` flight or `ground` pickup/drop pose).
 * Renders immediately via an ultra-lean procedural canister and lazily promotes to the real
 * DP3 `.md2` (`models/items/grenades/{paint,smoke}/{air,ground}.md2`) when assets are available.
 */
export function createGrenadeMesh(
  kind: GrenadeVisualKind = 'paint',
  teamColorOrHex?: TeamColor | number,
  pose: GrenadeVisualPose = 'air',
): THREE.Group {
  const isSmoke = kind === 'smoke';
  const bandHex = isSmoke
    ? 0xd6e1ec
    : typeof teamColorOrHex === 'string'
      ? (TEAM_HEX[teamColorOrHex] ?? TEAM_HEX.red)
      : typeof teamColorOrHex === 'number'
        ? teamColorOrHex
        : 0xff6b42;

  const group = new THREE.Group();
  group.name = `grenade_${kind}_${pose}`;
  group.userData.dp3NoDynamicShadow = true;
  group.userData.dp3NoReflection = true;

  const proceduralWrap = new THREE.Group();
  proceduralWrap.name = 'grenade_procedural';

  const shellMat = new THREE.MeshStandardMaterial({
    color: isSmoke ? 0x5c6d61 : 0x2a323e,
    metalness: isSmoke ? 0.36 : 0.44,
    roughness: isSmoke ? 0.52 : 0.38,
  });
  const bandMat = new THREE.MeshStandardMaterial({
    color: bandHex,
    emissive: new THREE.Color(bandHex),
    emissiveIntensity: isSmoke ? 0.14 : 0.34,
    metalness: 0.16,
    roughness: 0.28,
  });
  const hardwareMat = new THREE.MeshStandardMaterial({
    color: 0xd8b454,
    metalness: 0.82,
    roughness: 0.24,
  });

  // Compact ribbed canister + hazard/team band + fuse/spoon/pin
  const body = new THREE.Mesh(
    new THREE.CylinderGeometry(isSmoke ? 0.036 : 0.042, isSmoke ? 0.036 : 0.042, isSmoke ? 0.14 : 0.115, 10),
    shellMat,
  );
  proceduralWrap.add(body);

  const band = new THREE.Mesh(
    new THREE.CylinderGeometry(isSmoke ? 0.038 : 0.045, isSmoke ? 0.038 : 0.045, 0.042, 10),
    bandMat,
  );
  proceduralWrap.add(band);

  const fuse = new THREE.Mesh(new THREE.CylinderGeometry(0.014, 0.018, 0.028, 8), hardwareMat);
  fuse.position.y = isSmoke ? 0.082 : 0.068;
  proceduralWrap.add(fuse);

  const ring = new THREE.Mesh(new THREE.TorusGeometry(0.015, 0.0035, 5, 8), hardwareMat);
  ring.position.set(-0.022, isSmoke ? 0.084 : 0.072, 0);
  proceduralWrap.add(ring);

  mergeStaticMeshesByMaterial(proceduralWrap);
  group.add(proceduralWrap);

  // Lazy non-blocking upgrade to real DP3 `.md2` geometry!
  if (typeof fetch === 'function') {
    const relPath = isSmoke
      ? pose === 'ground'
        ? ITEM_MODEL_PATHS.grenade_smoke_ground
        : ITEM_MODEL_PATHS.grenade_smoke_air
      : pose === 'ground'
        ? ITEM_MODEL_PATHS.grenade_paint_ground
        : ITEM_MODEL_PATHS.grenade_paint_air;

    void loadItemMd2(relPath, 0)
      .then((geom) => {
        if (!geom) return;
        const box = geom.boundingBox;
        const maxDim = box
          ? Math.max(0.05, box.max.x - box.min.x, box.max.y - box.min.y, box.max.z - box.min.z)
          : 0.45;
        const targetSpan = isSmoke ? 0.22 : 0.18;
        const scale = targetSpan / maxDim;

        const md2Mat = new THREE.MeshStandardMaterial({
          color: isSmoke ? 0x6b7c70 : bandHex,
          emissive: new THREE.Color(bandHex),
          emissiveIntensity: isSmoke ? 0.10 : 0.22,
          metalness: isSmoke ? 0.42 : 0.34,
          roughness: isSmoke ? 0.46 : 0.32,
        });
        const md2Mesh = new THREE.Mesh(geom, md2Mat);
        md2Mesh.name = `grenade_md2_${kind}_${pose}`;
        md2Mesh.scale.setScalar(scale);
        md2Mesh.userData.dp3NoDynamicShadow = true;
        md2Mesh.userData.dp3NoReflection = true;
        group.add(md2Mesh);

        proceduralWrap.visible = false;
        group.userData.usesRealMd2 = true;
      })
      .catch(() => {
        // Standalone fallback stays active silently
      });
  }

  return group;
}
