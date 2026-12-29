import * as THREE from 'three/webgpu';
import type { Vec3 } from '@dp3/bsp';
import { Q2_TO_M } from '../render/bspMesh.js';
import {
  GHOST_MAX_SAMPLES,
  MAX_CHECKPOINTS_PER_MAP,
  PRACTICE_GRENADE_FUSE_MS,
  type GhostSample,
  type GrenadeArcPreviewResult,
  type JumpCheckpoint,
  type PracticeCourseDef,
} from '../practice/practiceMode.js';

// ============================================================================
// Wave 5 — 3D Practice Overlay VFX (WebGPU + WebGL2 Universal, Zero Idle Cost)
//
// Strictly uses standard `THREE.MeshBasicMaterial` & `THREE.LineBasicMaterial`
// (NO custom TSL `If`, NO `THREE.InstancedMesh`, ZERO allocations in hot paths).
// Tagged `userData.dp3NoReflection = true` & `dp3NoDynamicShadow = true` so
// ULTRA planar reflections & dynamic actor shadows skip all practice overlays.
// ============================================================================

export const MAX_GRENADE_ARC_VERTICES = 256;
export const MAX_BOUNCE_RINGS = 4;

const GHOST_DROP_HEIGHT_M = 0.75;
const BOUNCE_NORMAL_OFFSET_M = 0.025;
const LOCAL_Z = new THREE.Vector3(0, 0, 1);

export const PRACTICE_OVERLAY_COLORS = Object.freeze({
  smokeArc: 0x38e8ff,
  paintUncookedArc: 0xa3ff4d,
  paintCookedArc: 0xffaa2b,
  bounceWallGold: 0xffd23f,
  bounceFloorLime: 0xa3ff4d,
  bounceFloorSmoke: 0x38e8ff,
  ghostTrail: 0x38f2ff,
  ghostOrbCore: 0x70fbff,
  ghostOrbHalo: 0xffd23f,
  courseStart: 0x22ff99,
  courseTarget: 0xffcf33,
  checkpointIdle: 0x4be8ff,
  checkpointActive: 0x22ff99,
});

/**
 * Converts a Quake 2 Z-up position `[qx, qy, qz]` into Three.js Y-up meters
 * `(qx * Q2_TO_M, qz * Q2_TO_M, -qy * Q2_TO_M)` matching `bspMesh.ts` & `worldEntitiesVfx.ts`.
 */
export function q2PointToThree(v: Vec3, out: THREE.Vector3 = new THREE.Vector3()): THREE.Vector3 {
  const x = Number.isFinite(v[0]) ? v[0] : 0;
  const y = Number.isFinite(v[1]) ? v[1] : 0;
  const z = Number.isFinite(v[2]) ? v[2] : 0;
  return out.set(x * Q2_TO_M, z * Q2_TO_M, -y * Q2_TO_M);
}

/**
 * Converts a Quake 2 Z-up surface normal `[nx, ny, nz]` into a unit Three.js Y-up vector
 * `normalize(nx, nz, -ny)` with safe `(0, 1, 0)` fallback for degenerate inputs.
 */
export function q2NormalToThree(n: Vec3, out: THREE.Vector3 = new THREE.Vector3()): THREE.Vector3 {
  const nx = Number.isFinite(n[0]) ? n[0] : 0;
  const ny = Number.isFinite(n[1]) ? n[1] : 0;
  const nz = Number.isFinite(n[2]) ? n[2] : 0;
  const tx = nx;
  const ty = nz;
  const tz = -ny;
  const lenSq = tx * tx + ty * ty + tz * tz;
  if (lenSq <= 1e-10) {
    return out.set(0, 1, 0);
  }
  const invLen = 1 / Math.sqrt(lenSq);
  return out.set(tx * invLen, ty * invLen, tz * invLen);
}

function tagPracticeObject<T extends THREE.Object3D>(obj: T): T {
  obj.userData.dp3NoReflection = true;
  obj.userData.dp3NoDynamicShadow = true;
  obj.userData.dp3NoReflectiveOverride = true;
  obj.castShadow = false;
  obj.receiveShadow = false;
  return obj;
}

/** Builds a flat XZ yaw facing chevron pointing along local `+X` (Q2 `yaw = 0`). */
function createCheckpointArrowGeometry(): THREE.BufferGeometry {
  const geom = new THREE.BufferGeometry();
  const verts = new Float32Array([
    0.78, 0.015, 0.0,
    0.46, 0.015, -0.17,
    0.46, 0.015, 0.17,
  ]);
  geom.setAttribute('position', new THREE.BufferAttribute(verts, 3));
  geom.computeBoundingSphere();
  return geom;
}

interface CheckpointPadSlot {
  group: THREE.Group;
  ringMesh: THREE.Mesh;
  arrowMesh: THREE.Mesh;
  ringMat: THREE.MeshBasicMaterial;
  arrowMat: THREE.MeshBasicMaterial;
  slotIndex: number;
  active: boolean;
}

interface CourseGateRig {
  group: THREE.Group;
  ringMesh: THREE.Mesh;
  sleeveMesh: THREE.Mesh;
  ringMat: THREE.MeshBasicMaterial;
  sleeveMat: THREE.MeshBasicMaterial;
  baseRadiusM: number;
}

/**
 * Lightweight, zero-idle-cost 3D Practice Mode overlay system providing:
 * 1. Live 3D bank-shot grenade / smoke trajectory polyline, surface-aligned bounce rings,
 *    and blast/smoke detonation radius ring + wireframe pulse sphere.
 * 2. 3D rollout Personal Best ghost trail polyline + animated pace orb & vertical floor drop line.
 * 3. Rollout start/target course gate beacons and up to 5 jump checkpoint floor pads.
 */
export class PracticeOverlayVfx {
  readonly root: THREE.Group;

  // Exposed read-only sub-renderables for diagnostics & automated tests
  readonly grenadeArcLine: THREE.Line;
  readonly grenadeBounceRings: readonly THREE.Mesh[];
  readonly grenadeDetonationRing: THREE.Mesh;
  readonly grenadeDetonationSphere: THREE.Mesh;
  readonly ghostTrailLine: THREE.Line;
  readonly ghostPaceGroup: THREE.Group;
  readonly ghostDropLine: THREE.Line;
  readonly startGateGroup: THREE.Group;
  readonly targetGateGroup: THREE.Group;
  readonly checkpointPads: readonly THREE.Group[];

  // Preallocated grenade arc buffers & materials
  private readonly grenadeArcPositions: Float32Array;
  private readonly grenadeArcPosAttr: THREE.BufferAttribute;
  private readonly grenadeArcGeom: THREE.BufferGeometry;
  private readonly grenadeArcMat: THREE.LineBasicMaterial;
  private readonly bounceRingMats: THREE.MeshBasicMaterial[] = [];
  private readonly detonationRingMat: THREE.MeshBasicMaterial;
  private readonly detonationSphereMat: THREE.MeshBasicMaterial;
  private detonationRadiusM = 1.0;
  private hasGrenadeDetonation = false;

  // Preallocated ghost trail & pace orb buffers & materials
  private readonly ghostTrailPositions: Float32Array;
  private readonly ghostTrailPosAttr: THREE.BufferAttribute;
  private readonly ghostTrailGeom: THREE.BufferGeometry;
  private readonly ghostTrailMat: THREE.LineBasicMaterial;
  private readonly ghostOrbCoreMesh: THREE.Mesh;
  private readonly ghostOrbHaloMesh: THREE.Mesh;
  private readonly ghostOrbHaloMat: THREE.MeshBasicMaterial;
  private readonly ghostDropPositions: Float32Array;
  private readonly ghostDropPosAttr: THREE.BufferAttribute;
  private readonly ghostDropGeom: THREE.BufferGeometry;
  private readonly ghostDropMat: THREE.LineBasicMaterial;
  private hasGhostPace = false;

  // Course gates & checkpoint pad pools
  private readonly startGate: CourseGateRig;
  private readonly targetGate: CourseGateRig;
  private hasCourse = false;
  private readonly checkpointSlots: CheckpointPadSlot[] = [];
  private activeCheckpointSlot: number | null = null;

  // Preallocated scratch math objects (zero per-frame heap allocations!)
  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpNormal = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion();

  private enabled = false;
  private disposed = false;

  constructor(parent?: THREE.Object3D) {
    this.root = tagPracticeObject(new THREE.Group());
    this.root.name = 'dp3_practice_overlay_vfx';
    this.root.visible = false;

    // ------------------------------------------------------------------------
    // 1. Live Bank-Shot Grenade / Smoke Trajectory Overlay
    // ------------------------------------------------------------------------
    this.grenadeArcPositions = new Float32Array(MAX_GRENADE_ARC_VERTICES * 3);
    this.grenadeArcPosAttr = new THREE.BufferAttribute(this.grenadeArcPositions, 3);
    this.grenadeArcPosAttr.setUsage(THREE.DynamicDrawUsage);
    this.grenadeArcGeom = new THREE.BufferGeometry();
    this.grenadeArcGeom.setAttribute('position', this.grenadeArcPosAttr);
    this.grenadeArcGeom.setDrawRange(0, 0);

    this.grenadeArcMat = new THREE.LineBasicMaterial({
      color: PRACTICE_OVERLAY_COLORS.paintUncookedArc,
      transparent: true,
      opacity: 0.92,
      depthWrite: false,
    });
    this.grenadeArcLine = tagPracticeObject(new THREE.Line(this.grenadeArcGeom, this.grenadeArcMat));
    this.grenadeArcLine.name = 'dp3_practice_grenade_arc';
    this.grenadeArcLine.frustumCulled = false;
    this.grenadeArcLine.visible = false;
    this.grenadeArcLine.renderOrder = 26;
    this.root.add(this.grenadeArcLine);

    // Preallocated pool of MAX_BOUNCE_RINGS (4) surface-aligned bounce rings
    const sharedBounceGeom = new THREE.RingGeometry(0.11, 0.19, 24);
    const bounceMeshes: THREE.Mesh[] = [];
    for (let i = 0; i < MAX_BOUNCE_RINGS; i++) {
      const mat = new THREE.MeshBasicMaterial({
        color: PRACTICE_OVERLAY_COLORS.bounceFloorLime,
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.88,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -1,
      });
      const mesh = tagPracticeObject(new THREE.Mesh(sharedBounceGeom, mat));
      mesh.name = `dp3_practice_bounce_ring_${i}`;
      mesh.visible = false;
      mesh.renderOrder = 27;
      this.root.add(mesh);
      this.bounceRingMats.push(mat);
      bounceMeshes.push(mesh);
    }
    this.grenadeBounceRings = bounceMeshes;

    // Detonation blast / smoke radius ground ring (flat in XZ, unit radius -> scaled to radius * Q2_TO_M)
    const detRingGeom = new THREE.RingGeometry(0.92, 1.0, 48);
    detRingGeom.rotateX(-Math.PI * 0.5);
    this.detonationRingMat = new THREE.MeshBasicMaterial({
      color: PRACTICE_OVERLAY_COLORS.paintUncookedArc,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.76,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    this.grenadeDetonationRing = tagPracticeObject(new THREE.Mesh(detRingGeom, this.detonationRingMat));
    this.grenadeDetonationRing.name = 'dp3_practice_detonation_ring';
    this.grenadeDetonationRing.visible = false;
    this.grenadeDetonationRing.renderOrder = 26;
    this.root.add(this.grenadeDetonationRing);

    // Translucent wireframe blast / smoke radius pulse sphere (unit radius)
    const detSphereGeom = new THREE.SphereGeometry(1.0, 20, 14);
    this.detonationSphereMat = new THREE.MeshBasicMaterial({
      color: PRACTICE_OVERLAY_COLORS.paintUncookedArc,
      wireframe: true,
      transparent: true,
      opacity: 0.2,
      depthWrite: false,
    });
    this.grenadeDetonationSphere = tagPracticeObject(
      new THREE.Mesh(detSphereGeom, this.detonationSphereMat),
    );
    this.grenadeDetonationSphere.name = 'dp3_practice_detonation_sphere';
    this.grenadeDetonationSphere.visible = false;
    this.grenadeDetonationSphere.renderOrder = 25;
    this.root.add(this.grenadeDetonationSphere);

    // ------------------------------------------------------------------------
    // 2. 3D Rollout PB Ghost Trail & Pace Orb
    // ------------------------------------------------------------------------
    this.ghostTrailPositions = new Float32Array(GHOST_MAX_SAMPLES * 3);
    this.ghostTrailPosAttr = new THREE.BufferAttribute(this.ghostTrailPositions, 3);
    this.ghostTrailPosAttr.setUsage(THREE.DynamicDrawUsage);
    this.ghostTrailGeom = new THREE.BufferGeometry();
    this.ghostTrailGeom.setAttribute('position', this.ghostTrailPosAttr);
    this.ghostTrailGeom.setDrawRange(0, 0);

    this.ghostTrailMat = new THREE.LineBasicMaterial({
      color: PRACTICE_OVERLAY_COLORS.ghostTrail,
      transparent: true,
      opacity: 0.72,
      depthWrite: false,
    });
    this.ghostTrailLine = tagPracticeObject(new THREE.Line(this.ghostTrailGeom, this.ghostTrailMat));
    this.ghostTrailLine.name = 'dp3_practice_ghost_trail';
    this.ghostTrailLine.frustumCulled = false;
    this.ghostTrailLine.visible = false;
    this.ghostTrailLine.renderOrder = 24;
    this.root.add(this.ghostTrailLine);

    this.ghostPaceGroup = tagPracticeObject(new THREE.Group());
    this.ghostPaceGroup.name = 'dp3_practice_ghost_pace_orb';
    this.ghostPaceGroup.visible = false;

    const orbCoreGeom = new THREE.SphereGeometry(0.24, 16, 12);
    const orbCoreMat = new THREE.MeshBasicMaterial({
      color: PRACTICE_OVERLAY_COLORS.ghostOrbCore,
      transparent: true,
      opacity: 0.88,
      depthWrite: false,
    });
    this.ghostOrbCoreMesh = tagPracticeObject(new THREE.Mesh(orbCoreGeom, orbCoreMat));
    this.ghostOrbCoreMesh.name = 'dp3_practice_ghost_orb_core';
    this.ghostOrbCoreMesh.renderOrder = 27;
    this.ghostPaceGroup.add(this.ghostOrbCoreMesh);

    const orbHaloGeom = new THREE.RingGeometry(0.32, 0.43, 24);
    orbHaloGeom.rotateX(-Math.PI * 0.5);
    this.ghostOrbHaloMat = new THREE.MeshBasicMaterial({
      color: PRACTICE_OVERLAY_COLORS.ghostOrbHalo,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.8,
      depthWrite: false,
    });
    this.ghostOrbHaloMesh = tagPracticeObject(new THREE.Mesh(orbHaloGeom, this.ghostOrbHaloMat));
    this.ghostOrbHaloMesh.name = 'dp3_practice_ghost_orb_halo';
    this.ghostOrbHaloMesh.renderOrder = 27;
    this.ghostPaceGroup.add(this.ghostOrbHaloMesh);
    this.root.add(this.ghostPaceGroup);

    // Preallocated 2-vertex 0.75m vertical drop line under the pace orb
    this.ghostDropPositions = new Float32Array(2 * 3);
    this.ghostDropPosAttr = new THREE.BufferAttribute(this.ghostDropPositions, 3);
    this.ghostDropPosAttr.setUsage(THREE.DynamicDrawUsage);
    this.ghostDropGeom = new THREE.BufferGeometry();
    this.ghostDropGeom.setAttribute('position', this.ghostDropPosAttr);
    this.ghostDropGeom.setDrawRange(0, 0);

    this.ghostDropMat = new THREE.LineBasicMaterial({
      color: PRACTICE_OVERLAY_COLORS.ghostOrbHalo,
      transparent: true,
      opacity: 0.68,
      depthWrite: false,
    });
    this.ghostDropLine = tagPracticeObject(new THREE.Line(this.ghostDropGeom, this.ghostDropMat));
    this.ghostDropLine.name = 'dp3_practice_ghost_drop_line';
    this.ghostDropLine.frustumCulled = false;
    this.ghostDropLine.visible = false;
    this.ghostDropLine.renderOrder = 26;
    this.root.add(this.ghostDropLine);

    // ------------------------------------------------------------------------
    // 3. Rollout Course Gates (Start Emerald & Target Gold)
    // ------------------------------------------------------------------------
    const sharedGateRingGeom = new THREE.RingGeometry(0.86, 1.0, 40);
    sharedGateRingGeom.rotateX(-Math.PI * 0.5);
    const sharedGateSleeveGeom = new THREE.CylinderGeometry(1.0, 1.0, 2.2, 32, 1, true);
    sharedGateSleeveGeom.translate(0, 1.1, 0);

    this.startGate = this.createCourseGateRig(
      'dp3_practice_course_start',
      PRACTICE_OVERLAY_COLORS.courseStart,
      sharedGateRingGeom,
      sharedGateSleeveGeom,
    );
    this.targetGate = this.createCourseGateRig(
      'dp3_practice_course_target',
      PRACTICE_OVERLAY_COLORS.courseTarget,
      sharedGateRingGeom,
      sharedGateSleeveGeom,
    );
    this.startGateGroup = this.startGate.group;
    this.targetGateGroup = this.targetGate.group;
    this.root.add(this.startGateGroup);
    this.root.add(this.targetGateGroup);

    // ------------------------------------------------------------------------
    // 4. Checkpoint Pads Pool (MAX_CHECKPOINTS_PER_MAP = 5)
    // ------------------------------------------------------------------------
    const sharedCpRingGeom = new THREE.RingGeometry(0.42, 0.56, 28);
    sharedCpRingGeom.rotateX(-Math.PI * 0.5);
    const sharedCpArrowGeom = createCheckpointArrowGeometry();
    const cpGroups: THREE.Group[] = [];

    for (let i = 0; i < MAX_CHECKPOINTS_PER_MAP; i++) {
      const group = tagPracticeObject(new THREE.Group());
      group.name = `dp3_practice_checkpoint_${i}`;
      group.visible = false;

      const ringMat = new THREE.MeshBasicMaterial({
        color: PRACTICE_OVERLAY_COLORS.checkpointIdle,
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.52,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -1,
      });
      const ringMesh = tagPracticeObject(new THREE.Mesh(sharedCpRingGeom, ringMat));
      ringMesh.name = `dp3_practice_checkpoint_ring_${i}`;
      ringMesh.renderOrder = 23;
      group.add(ringMesh);

      const arrowMat = new THREE.MeshBasicMaterial({
        color: PRACTICE_OVERLAY_COLORS.checkpointIdle,
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.72,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -1,
      });
      const arrowMesh = tagPracticeObject(new THREE.Mesh(sharedCpArrowGeom, arrowMat));
      arrowMesh.name = `dp3_practice_checkpoint_arrow_${i}`;
      arrowMesh.renderOrder = 23;
      group.add(arrowMesh);

      this.root.add(group);
      this.checkpointSlots.push({
        group,
        ringMesh,
        arrowMesh,
        ringMat,
        arrowMat,
        slotIndex: -1,
        active: false,
      });
      cpGroups.push(group);
    }
    this.checkpointPads = cpGroups;

    if (parent) {
      parent.add(this.root);
    }
  }

  private createCourseGateRig(
    name: string,
    colorHex: number,
    ringGeom: THREE.BufferGeometry,
    sleeveGeom: THREE.BufferGeometry,
  ): CourseGateRig {
    const group = tagPracticeObject(new THREE.Group());
    group.name = name;
    group.visible = false;

    const ringMat = new THREE.MeshBasicMaterial({
      color: colorHex,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.78,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    const ringMesh = tagPracticeObject(new THREE.Mesh(ringGeom, ringMat));
    ringMesh.name = `${name}_ring`;
    ringMesh.renderOrder = 23;
    group.add(ringMesh);

    const sleeveMat = new THREE.MeshBasicMaterial({
      color: colorHex,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.16,
      depthWrite: false,
    });
    const sleeveMesh = tagPracticeObject(new THREE.Mesh(sleeveGeom, sleeveMat));
    sleeveMesh.name = `${name}_sleeve`;
    sleeveMesh.renderOrder = 22;
    group.add(sleeveMesh);

    return {
      group,
      ringMesh,
      sleeveMesh,
      ringMat,
      sleeveMat,
      baseRadiusM: 1.0,
    };
  }

  setEnabled(enabled: boolean): void {
    if (this.disposed) return;
    this.enabled = Boolean(enabled);
    this.root.visible = this.enabled;
  }

  isEnabled(): boolean {
    return this.enabled && !this.disposed;
  }

  /**
   * Returns `0` whenever Practice Mode overlay is disabled/hidden (`!root.visible`),
   * else counts every visible mesh & line with an active non-empty draw range.
   */
  getActiveDrawCallCount(): number {
    if (this.disposed || !this.root.visible) return 0;

    let count = 0;
    const visit = (obj: THREE.Object3D): void => {
      if (!obj.visible) return;
      const line = obj as THREE.Line;
      const mesh = obj as THREE.Mesh;
      if (line.isLine) {
        const rangeCount = line.geometry?.drawRange?.count ?? 0;
        if (rangeCount >= 2) count++;
      } else if (mesh.isMesh) {
        const rangeCount = mesh.geometry?.drawRange?.count ?? Infinity;
        if (rangeCount > 0) count++;
      }
      const children = obj.children;
      for (let i = 0; i < children.length; i++) {
        visit(children[i]);
      }
    };

    visit(this.root);
    return count;
  }

  /**
   * Updates the live 3D bank-shot grenade / smoke trajectory polyline, bounce indicators,
   * and blast/smoke detonation radius overlay with ZERO heap allocations!
   */
  setGrenadeArc(preview: GrenadeArcPreviewResult | null, nowSec?: number): void {
    if (this.disposed) return;

    if (!preview || !Array.isArray(preview.points) || preview.points.length < 2) {
      this.grenadeArcLine.visible = false;
      this.grenadeArcGeom.setDrawRange(0, 0);
      for (let i = 0; i < MAX_BOUNCE_RINGS; i++) {
        this.grenadeBounceRings[i].visible = false;
      }
      this.grenadeDetonationRing.visible = false;
      this.grenadeDetonationSphere.visible = false;
      this.hasGrenadeDetonation = false;
      return;
    }

    const isSmoke = preview.kind === 'smoke';
    const isCooked = !isSmoke && preview.fuseMs < PRACTICE_GRENADE_FUSE_MS - 100;
    const arcColor = isSmoke
      ? PRACTICE_OVERLAY_COLORS.smokeArc
      : isCooked
        ? PRACTICE_OVERLAY_COLORS.paintCookedArc
        : PRACTICE_OVERLAY_COLORS.paintUncookedArc;

    this.grenadeArcMat.color.setHex(arcColor);
    this.detonationRingMat.color.setHex(arcColor);
    this.detonationSphereMat.color.setHex(arcColor);

    // Fill preallocated fixed-capacity polyline buffer (preserving exact launch & detonation endpoints)
    const pts = preview.points;
    const srcLen = pts.length;
    let outCount: number;
    if (srcLen <= MAX_GRENADE_ARC_VERTICES) {
      outCount = srcLen;
      for (let i = 0; i < srcLen; i++) {
        const p = pts[i];
        const o = i * 3;
        this.grenadeArcPositions[o] = p[0] * Q2_TO_M;
        this.grenadeArcPositions[o + 1] = p[2] * Q2_TO_M;
        this.grenadeArcPositions[o + 2] = -p[1] * Q2_TO_M;
      }
    } else {
      outCount = MAX_GRENADE_ARC_VERTICES;
      const maxIdx = srcLen - 1;
      const denom = MAX_GRENADE_ARC_VERTICES - 1;
      for (let i = 0; i < MAX_GRENADE_ARC_VERTICES; i++) {
        const srcIdx = i === denom ? maxIdx : Math.round((i / denom) * maxIdx);
        const p = pts[srcIdx];
        const o = i * 3;
        this.grenadeArcPositions[o] = p[0] * Q2_TO_M;
        this.grenadeArcPositions[o + 1] = p[2] * Q2_TO_M;
        this.grenadeArcPositions[o + 2] = -p[1] * Q2_TO_M;
      }
    }

    this.grenadeArcGeom.setDrawRange(0, outCount);
    this.grenadeArcPosAttr.clearUpdateRanges();
    this.grenadeArcPosAttr.addUpdateRange(0, outCount * 3);
    this.grenadeArcPosAttr.needsUpdate = true;
    this.grenadeArcLine.visible = true;

    // Surface-oriented bounce indicators (wall bank-shots highlighted in bright gold!)
    const bounces = preview.bounces;
    const bounceCount = Math.min(bounces.length, MAX_BOUNCE_RINGS);
    for (let i = 0; i < MAX_BOUNCE_RINGS; i++) {
      const ring = this.grenadeBounceRings[i];
      if (i < bounceCount) {
        const b = bounces[i];
        q2PointToThree(b.origin, this.tmpPos);
        q2NormalToThree(b.normal, this.tmpNormal);
        ring.position.set(
          this.tmpPos.x + this.tmpNormal.x * BOUNCE_NORMAL_OFFSET_M,
          this.tmpPos.y + this.tmpNormal.y * BOUNCE_NORMAL_OFFSET_M,
          this.tmpPos.z + this.tmpNormal.z * BOUNCE_NORMAL_OFFSET_M,
        );
        this.tmpQuat.setFromUnitVectors(LOCAL_Z, this.tmpNormal);
        ring.quaternion.copy(this.tmpQuat);

        const ringColor = b.isWallBounce
          ? PRACTICE_OVERLAY_COLORS.bounceWallGold
          : isSmoke
            ? PRACTICE_OVERLAY_COLORS.bounceFloorSmoke
            : arcColor;
        this.bounceRingMats[i].color.setHex(ringColor);
        ring.scale.setScalar(b.isWallBounce ? 1.18 : 0.95);
        ring.visible = true;
      } else {
        ring.visible = false;
      }
    }

    // Detonation ground radius ring & translucent wireframe blast/smoke sphere
    const det = preview.detonation;
    q2PointToThree(det.origin, this.tmpPos);
    const radiusM = Math.max(0.25, (Number.isFinite(det.radius) ? det.radius : 128) * Q2_TO_M);
    this.detonationRadiusM = radiusM;
    this.hasGrenadeDetonation = true;

    this.grenadeDetonationRing.position.copy(this.tmpPos);
    this.grenadeDetonationRing.scale.setScalar(radiusM);
    this.grenadeDetonationRing.visible = true;

    this.grenadeDetonationSphere.position.copy(this.tmpPos);
    this.grenadeDetonationSphere.scale.setScalar(radiusM);
    this.grenadeDetonationSphere.visible = true;

    if (nowSec !== undefined && Number.isFinite(nowSec)) {
      this.applyDetonationPulse(nowSec);
    }
  }

  /**
   * Uploads a PB rollout ghost trail polyline into the preallocated `GHOST_MAX_SAMPLES` (600)
   * `BufferGeometry` without any buffer reallocation.
   */
  setGhostTrail(trail: readonly GhostSample[] | null): void {
    if (this.disposed) return;

    if (!trail || trail.length < 2) {
      this.ghostTrailLine.visible = false;
      this.ghostTrailGeom.setDrawRange(0, 0);
      return;
    }

    const srcLen = trail.length;
    let outCount: number;
    if (srcLen <= GHOST_MAX_SAMPLES) {
      outCount = srcLen;
      for (let i = 0; i < srcLen; i++) {
        const s = trail[i];
        const o = i * 3;
        this.ghostTrailPositions[o] = s.x * Q2_TO_M;
        this.ghostTrailPositions[o + 1] = s.z * Q2_TO_M;
        this.ghostTrailPositions[o + 2] = -s.y * Q2_TO_M;
      }
    } else {
      outCount = GHOST_MAX_SAMPLES;
      const maxIdx = srcLen - 1;
      const denom = GHOST_MAX_SAMPLES - 1;
      for (let i = 0; i < GHOST_MAX_SAMPLES; i++) {
        const srcIdx = i === denom ? maxIdx : Math.round((i / denom) * maxIdx);
        const s = trail[srcIdx];
        const o = i * 3;
        this.ghostTrailPositions[o] = s.x * Q2_TO_M;
        this.ghostTrailPositions[o + 1] = s.z * Q2_TO_M;
        this.ghostTrailPositions[o + 2] = -s.y * Q2_TO_M;
      }
    }

    this.ghostTrailGeom.setDrawRange(0, outCount);
    this.ghostTrailPosAttr.clearUpdateRanges();
    this.ghostTrailPosAttr.addUpdateRange(0, outCount * 3);
    this.ghostTrailPosAttr.needsUpdate = true;
    this.ghostTrailLine.visible = true;
  }

  /**
   * Moves the PB ghost pace orb & 0.75m vertical floor drop line smoothly at 60–360 Hz
   * with strictly ZERO heap allocations!
   */
  updateGhostPace(pos: Vec3 | null, nowSec?: number): void {
    if (this.disposed) return;

    if (!pos) {
      this.ghostPaceGroup.visible = false;
      this.ghostDropLine.visible = false;
      this.ghostDropGeom.setDrawRange(0, 0);
      this.hasGhostPace = false;
      return;
    }

    q2PointToThree(pos, this.tmpPos);
    this.ghostPaceGroup.position.copy(this.tmpPos);
    this.ghostPaceGroup.visible = true;

    this.ghostDropPositions[0] = this.tmpPos.x;
    this.ghostDropPositions[1] = this.tmpPos.y;
    this.ghostDropPositions[2] = this.tmpPos.z;
    this.ghostDropPositions[3] = this.tmpPos.x;
    this.ghostDropPositions[4] = this.tmpPos.y - GHOST_DROP_HEIGHT_M;
    this.ghostDropPositions[5] = this.tmpPos.z;

    this.ghostDropGeom.setDrawRange(0, 2);
    this.ghostDropPosAttr.clearUpdateRanges();
    this.ghostDropPosAttr.addUpdateRange(0, 6);
    this.ghostDropPosAttr.needsUpdate = true;
    this.ghostDropLine.visible = true;
    this.hasGhostPace = true;

    if (nowSec !== undefined && Number.isFinite(nowSec)) {
      this.applyGhostPacePulse(nowSec);
    }
  }

  /**
   * Positions and scales the emerald Start Gate & gold Target Gate floor beacons
   * to the active `PracticeCourseDef` bounds (`startRadius * Q2_TO_M` / `targetRadius * Q2_TO_M`).
   */
  setCourse(course: PracticeCourseDef | null): void {
    if (this.disposed) return;

    if (!course) {
      this.startGate.group.visible = false;
      this.targetGate.group.visible = false;
      this.hasCourse = false;
      return;
    }

    const startRadiusM = Math.max(0.25, (Number.isFinite(course.startRadius) ? course.startRadius : 96) * Q2_TO_M);
    const targetRadiusM = Math.max(0.25, (Number.isFinite(course.targetRadius) ? course.targetRadius : 96) * Q2_TO_M);

    q2PointToThree(course.startOrigin, this.tmpPos);
    this.startGate.baseRadiusM = startRadiusM;
    this.startGate.group.position.copy(this.tmpPos);
    this.startGate.group.scale.set(startRadiusM, 1.0, startRadiusM);
    this.startGate.group.visible = true;

    q2PointToThree(course.targetOrigin, this.tmpPos);
    this.targetGate.baseRadiusM = targetRadiusM;
    this.targetGate.group.position.copy(this.tmpPos);
    this.targetGate.group.scale.set(targetRadiusM, 1.0, targetRadiusM);
    this.targetGate.group.visible = true;

    this.hasCourse = true;
  }

  /**
   * Renders up to `MAX_CHECKPOINTS_PER_MAP` (5) translucent checkpoint pads oriented to
   * each checkpoint's saved Q2 yaw, highlighting `cp.slot === activeSlot`.
   */
  setCheckpoints(checkpoints: readonly JumpCheckpoint[], activeSlot: number | null): void {
    if (this.disposed) return;

    this.activeCheckpointSlot = activeSlot;
    const count = Math.min(checkpoints ? checkpoints.length : 0, MAX_CHECKPOINTS_PER_MAP);

    for (let i = 0; i < MAX_CHECKPOINTS_PER_MAP; i++) {
      const pad = this.checkpointSlots[i];
      if (i < count) {
        const cp = checkpoints[i];
        const isActive = activeSlot !== null && cp.slot === activeSlot;
        q2PointToThree(cp.origin, this.tmpPos);
        pad.group.position.copy(this.tmpPos);
        pad.group.rotation.set(0, Number.isFinite(cp.yaw) ? cp.yaw : 0, 0);
        pad.group.scale.setScalar(isActive ? 1.16 : 1.0);
        pad.slotIndex = cp.slot;
        pad.active = isActive;

        const colorHex = isActive
          ? PRACTICE_OVERLAY_COLORS.checkpointActive
          : PRACTICE_OVERLAY_COLORS.checkpointIdle;
        pad.ringMat.color.setHex(colorHex);
        pad.ringMat.opacity = isActive ? 0.9 : 0.48;
        pad.arrowMat.color.setHex(isActive ? PRACTICE_OVERLAY_COLORS.courseTarget : colorHex);
        pad.arrowMat.opacity = isActive ? 0.95 : 0.65;
        pad.group.visible = true;
      } else {
        pad.slotIndex = -1;
        pad.active = false;
        pad.group.visible = false;
      }
    }
  }

  /**
   * Animates subtle pulse effects on active detonation radius, pace orb, course gates,
   * and active checkpoint pad. Instant no-op (`0.00ms`) when disabled!
   */
  update(nowSec: number): void {
    if (this.disposed || !this.enabled || !this.root.visible) return;
    const t = Number.isFinite(nowSec) ? nowSec : 0;

    if (this.hasGrenadeDetonation) {
      this.applyDetonationPulse(t);
    }
    if (this.hasGhostPace) {
      this.applyGhostPacePulse(t);
    }
    if (this.hasCourse) {
      const startPulse = 1.0 + 0.025 * Math.sin(t * 3.2);
      const sr = this.startGate.baseRadiusM * startPulse;
      this.startGate.group.scale.set(sr, 1.0, sr);
      this.startGate.sleeveMat.opacity = 0.13 + 0.05 * (0.5 + 0.5 * Math.sin(t * 3.2));

      const targetPulse = 1.0 + 0.03 * Math.sin(t * 4.0 + 1.2);
      const tr = this.targetGate.baseRadiusM * targetPulse;
      this.targetGate.group.scale.set(tr, 1.0, tr);
      this.targetGate.sleeveMat.opacity = 0.15 + 0.06 * (0.5 + 0.5 * Math.sin(t * 4.0 + 1.2));
    }

    if (this.activeCheckpointSlot !== null) {
      const cpPulse = 1.16 + 0.05 * Math.sin(t * 4.4);
      for (let i = 0; i < MAX_CHECKPOINTS_PER_MAP; i++) {
        const pad = this.checkpointSlots[i];
        if (pad.active && pad.group.visible) {
          pad.group.scale.setScalar(cpPulse);
        }
      }
    }
  }

  private applyDetonationPulse(t: number): void {
    const wave = 0.5 + 0.5 * Math.sin(t * 5.2);
    const ringScale = this.detonationRadiusM * (0.975 + 0.045 * wave);
    this.grenadeDetonationRing.scale.setScalar(ringScale);
    this.detonationRingMat.opacity = 0.64 + 0.24 * wave;

    const sphereScale = this.detonationRadiusM * (0.985 + 0.025 * wave);
    this.grenadeDetonationSphere.scale.setScalar(sphereScale);
    this.grenadeDetonationSphere.rotation.y = t * 0.45;
    this.detonationSphereMat.opacity = 0.14 + 0.1 * wave;
  }

  private applyGhostPacePulse(t: number): void {
    const wave = 0.5 + 0.5 * Math.sin(t * 6.0);
    const haloScale = 0.94 + 0.18 * wave;
    this.ghostOrbHaloMesh.scale.setScalar(haloScale);
    this.ghostOrbHaloMat.opacity = 0.55 + 0.35 * wave;
    this.ghostOrbCoreMesh.scale.setScalar(0.95 + 0.1 * wave);
  }

  /**
   * Hides every practice sub-overlay and resets line draw ranges to `0` WITHOUT
   * freeing or reallocating any GPU buffers.
   */
  clear(): void {
    if (this.disposed) return;

    this.grenadeArcLine.visible = false;
    this.grenadeArcGeom.setDrawRange(0, 0);
    for (let i = 0; i < MAX_BOUNCE_RINGS; i++) {
      this.grenadeBounceRings[i].visible = false;
    }
    this.grenadeDetonationRing.visible = false;
    this.grenadeDetonationSphere.visible = false;
    this.hasGrenadeDetonation = false;

    this.ghostTrailLine.visible = false;
    this.ghostTrailGeom.setDrawRange(0, 0);
    this.ghostPaceGroup.visible = false;
    this.ghostDropLine.visible = false;
    this.ghostDropGeom.setDrawRange(0, 0);
    this.hasGhostPace = false;

    this.startGate.group.visible = false;
    this.targetGate.group.visible = false;
    this.hasCourse = false;

    this.activeCheckpointSlot = null;
    for (let i = 0; i < MAX_CHECKPOINTS_PER_MAP; i++) {
      const pad = this.checkpointSlots[i];
      pad.slotIndex = -1;
      pad.active = false;
      pad.group.visible = false;
    }
  }

  /**
   * Detaches `root` from parent and safely disposes every unique geometry & material
   * (idempotent across repeated calls).
   */
  dispose(): void {
    if (this.disposed) return;
    this.clear();
    this.disposed = true;
    this.enabled = false;
    this.root.visible = false;
    this.root.removeFromParent();

    const geometries = new Set<THREE.BufferGeometry>();
    const materials = new Set<THREE.Material>();

    this.root.traverse((obj) => {
      const renderable = obj as THREE.Mesh | THREE.Line;
      if (renderable.geometry) {
        geometries.add(renderable.geometry);
      }
      const mat = renderable.material;
      if (Array.isArray(mat)) {
        for (let i = 0; i < mat.length; i++) {
          if (mat[i]) materials.add(mat[i]);
        }
      } else if (mat) {
        materials.add(mat);
      }
    });

    for (const geom of geometries) {
      try {
        geom.dispose();
      } catch {
        // Ignore already-disposed geometries
      }
    }
    for (const mat of materials) {
      try {
        mat.dispose();
      } catch {
        // Ignore already-disposed materials
      }
    }
  }
}
