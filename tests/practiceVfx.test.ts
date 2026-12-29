import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three/webgpu';
import type { Vec3 } from '../packages/bsp/src/index.js';
import { Q2_TO_M } from '../apps/client/src/render/bspMesh.js';
import {
  GHOST_MAX_SAMPLES,
  MAX_CHECKPOINTS_PER_MAP,
  PRACTICE_GRENADE_FUSE_MS,
  type GhostSample,
  type GrenadeArcPreviewResult,
  type JumpCheckpoint,
  type PracticeCourseDef,
} from '../apps/client/src/practice/practiceMode.js';
import {
  MAX_BOUNCE_RINGS,
  MAX_GRENADE_ARC_VERTICES,
  PRACTICE_OVERLAY_COLORS,
  PracticeOverlayVfx,
  q2NormalToThree,
  q2PointToThree,
} from '../apps/client/src/visuals/practiceVfx.js';

function makePreview(overrides: Partial<GrenadeArcPreviewResult> = {}): GrenadeArcPreviewResult {
  const points: Vec3[] = [
    [0, 0, 32],
    [64, 32, 64],
    [128, 64, 48],
    [192, 96, 16],
  ];
  return {
    kind: 'grenade',
    points,
    bounces: [
      {
        origin: [128, 64, 48],
        normal: [1, 0, 0],
        timeMs: 420,
        isWallBounce: true,
      },
    ],
    detonation: {
      origin: [192, 96, 16],
      timeMs: 1500,
      radius: 192,
      inMidAir: false,
    },
    fuseMs: PRACTICE_GRENADE_FUSE_MS,
    ...overrides,
  };
}

function makeCourse(): PracticeCourseDef {
  return {
    id: 'pbcup_rollout_1',
    mapName: 'pbcup',
    name: 'Base to Mid',
    startOrigin: [-320, 64, 16],
    startRadius: 96,
    targetOrigin: [256, -128, 32],
    targetRadius: 128,
  };
}

function makeCheckpoints(count: number): JumpCheckpoint[] {
  const out: JumpCheckpoint[] = [];
  for (let i = 0; i < count; i++) {
    out.push({
      slot: i,
      mapName: 'pbcup',
      label: `CP ${i + 1}`,
      origin: [i * 64, -i * 32, 16 + i * 8],
      yaw: i * 0.45,
      pitch: 0,
      velocityZeroed: true,
      savedAtMs: 1000 + i * 100,
    });
  }
  return out;
}

describe('Wave 5 PracticeOverlayVfx: Q2 -> Three.js Coordinate Mapping', () => {
  it('converts Q2 Z-up points & normals accurately into Three.js Y-up meters with degenerate fallbacks', () => {
    // [qx, qy, qz] -> (qx * Q2_TO_M, qz * Q2_TO_M, -qy * Q2_TO_M)
    const p = q2PointToThree([64, 96, 32]);
    expect(p.x).toBeCloseTo(64 * Q2_TO_M, 6);
    expect(p.y).toBeCloseTo(32 * Q2_TO_M, 6);
    expect(p.z).toBeCloseTo(-96 * Q2_TO_M, 6);

    // Reusing caller-supplied `out` vector (zero allocation)
    const reused = new THREE.Vector3();
    const neg = q2PointToThree([-128, -32, 16], reused);
    expect(neg).toBe(reused);
    expect(neg.x).toBeCloseTo(-4.0, 6);
    expect(neg.y).toBeCloseTo(0.5, 6);
    expect(neg.z).toBeCloseTo(1.0, 6);

    // Non-finite components sanitize safely to 0
    const badP = q2PointToThree([Number.NaN, Number.POSITIVE_INFINITY, 32]);
    expect(badP.x).toBeCloseTo(0, 6);
    expect(badP.y).toBeCloseTo(1.0, 6);
    expect(badP.z).toBeCloseTo(0, 6);

    // Normals: (nx, nz, -ny) normalized, with (0,1,0) fallback on degenerate inputs
    const floorN = q2NormalToThree([0, 0, 1]);
    expect(floorN.x).toBeCloseTo(0, 6);
    expect(floorN.y).toBeCloseTo(1, 6);
    expect(floorN.z).toBeCloseTo(0, 6);

    const wallN = q2NormalToThree([1, 0, 0]);
    expect(wallN.x).toBeCloseTo(1, 6);
    expect(wallN.y).toBeCloseTo(0, 6);
    expect(wallN.z).toBeCloseTo(0, 6);

    const antiZ = q2NormalToThree([0, 1, 0]);
    expect(antiZ.x).toBeCloseTo(0, 6);
    expect(antiZ.y).toBeCloseTo(0, 6);
    expect(antiZ.z).toBeCloseTo(-1, 6);

    const unnorm = q2NormalToThree([3, 4, 0]);
    expect(unnorm.length()).toBeCloseTo(1, 6);
    expect(unnorm.x).toBeCloseTo(0.6, 6);
    expect(unnorm.y).toBeCloseTo(0, 6);
    expect(unnorm.z).toBeCloseTo(-0.8, 6);

    const deg = q2NormalToThree([0, 0, 0]);
    expect(deg.x).toBe(0);
    expect(deg.y).toBe(1);
    expect(deg.z).toBe(0);
  });
});

describe('Wave 5 PracticeOverlayVfx: Grenade Arc, Bounce Rings & Detonation Overlays', () => {
  it('renders uncooked/cooked paint & smoke arcs, preserves endpoints on >256 decimation, and scales detonation radius', () => {
    const vfx = new PracticeOverlayVfx();
    vfx.setEnabled(true);

    // 1. Uncooked paint grenade (#a3ff4d, 192u = 6.0m blast radius)
    const uncooked = makePreview();
    vfx.setGrenadeArc(uncooked);
    const arcMat = vfx.grenadeArcLine.material as THREE.LineBasicMaterial;
    const detRingMat = vfx.grenadeDetonationRing.material as THREE.MeshBasicMaterial;
    const detSphereMat = vfx.grenadeDetonationSphere.material as THREE.MeshBasicMaterial;

    expect(vfx.grenadeArcLine.visible).toBe(true);
    expect(vfx.grenadeArcLine.geometry.drawRange.count).toBe(4);
    expect(arcMat.color.getHex()).toBe(PRACTICE_OVERLAY_COLORS.paintUncookedArc);
    expect(detRingMat.color.getHex()).toBe(PRACTICE_OVERLAY_COLORS.paintUncookedArc);
    expect(detSphereMat.wireframe).toBe(true);
    expect(detSphereMat.depthWrite).toBe(false);

    // Verify exact polyline coordinates match q2PointToThree
    const arcPos = vfx.grenadeArcLine.geometry.getAttribute('position') as THREE.BufferAttribute;
    for (let i = 0; i < uncooked.points.length; i++) {
      const expected = q2PointToThree(uncooked.points[i]);
      expect(arcPos.getX(i)).toBeCloseTo(expected.x, 5);
      expect(arcPos.getY(i)).toBeCloseTo(expected.y, 5);
      expect(arcPos.getZ(i)).toBeCloseTo(expected.z, 5);
    }

    // Verify detonation ring & wireframe sphere position and 192u -> 6.0m scale
    const expectedDet = q2PointToThree(uncooked.detonation.origin);
    expect(vfx.grenadeDetonationRing.visible).toBe(true);
    expect(vfx.grenadeDetonationRing.position.distanceTo(expectedDet)).toBeLessThan(1e-5);
    expect(vfx.grenadeDetonationRing.scale.x).toBeCloseTo(192 * Q2_TO_M, 5);
    expect(vfx.grenadeDetonationSphere.visible).toBe(true);
    expect(vfx.grenadeDetonationSphere.position.distanceTo(expectedDet)).toBeLessThan(1e-5);
    expect(vfx.grenadeDetonationSphere.scale.x).toBeCloseTo(6.0, 5);

    // 2. Cooked paint grenade (fuseMs < PRACTICE_GRENADE_FUSE_MS - 100 -> warm amber #ffaa2b)
    vfx.setGrenadeArc(makePreview({ fuseMs: PRACTICE_GRENADE_FUSE_MS - 350 }));
    expect(arcMat.color.getHex()).toBe(PRACTICE_OVERLAY_COLORS.paintCookedArc);

    // 3. Smoke grenade (#38e8ff, 150u = 4.6875m cloud radius)
    vfx.setGrenadeArc(
      makePreview({
        kind: 'smoke',
        detonation: { origin: [96, -64, 32], timeMs: 1200, radius: 150, inMidAir: false },
      }),
    );
    expect(arcMat.color.getHex()).toBe(PRACTICE_OVERLAY_COLORS.smokeArc);
    expect(vfx.grenadeDetonationRing.scale.x).toBeCloseTo(150 * Q2_TO_M, 5);
    expect(vfx.grenadeDetonationSphere.scale.x).toBeCloseTo(4.6875, 5);

    // 4. >256 points decimate cleanly while preserving exact launch & detonation endpoints
    const densePts: Vec3[] = [];
    for (let i = 0; i < 400; i++) {
      densePts.push([i * 2, -i, 32 + Math.sin(i * 0.05) * 16]);
    }
    vfx.setGrenadeArc(makePreview({ points: densePts }));
    expect(vfx.grenadeArcLine.geometry.drawRange.count).toBe(MAX_GRENADE_ARC_VERTICES);

    const startExp = q2PointToThree(densePts[0]);
    const endExp = q2PointToThree(densePts[densePts.length - 1]);
    expect(arcPos.getX(0)).toBeCloseTo(startExp.x, 5);
    expect(arcPos.getY(0)).toBeCloseTo(startExp.y, 5);
    expect(arcPos.getZ(0)).toBeCloseTo(startExp.z, 5);
    const lastIdx = MAX_GRENADE_ARC_VERTICES - 1;
    expect(arcPos.getX(lastIdx)).toBeCloseTo(endExp.x, 5);
    expect(arcPos.getY(lastIdx)).toBeCloseTo(endExp.y, 5);
    expect(arcPos.getZ(lastIdx)).toBeCloseTo(endExp.z, 5);

    // 5. setGrenadeArc(null) hides cleanly
    vfx.setGrenadeArc(null);
    expect(vfx.grenadeArcLine.visible).toBe(false);
    expect(vfx.grenadeArcLine.geometry.drawRange.count).toBe(0);
    expect(vfx.grenadeDetonationRing.visible).toBe(false);
    expect(vfx.grenadeDetonationSphere.visible).toBe(false);

    vfx.dispose();
  });

  it('orients bounce rings along floor, wall, and antiparallel normals with +0.025m offset and caps at 4', () => {
    const vfx = new PracticeOverlayVfx();
    vfx.setEnabled(true);

    const bounces = [
      { origin: [32, 0, 0] as Vec3, normal: [0, 0, 1] as Vec3, timeMs: 200, isWallBounce: false },   // floor (0,1,0)
      { origin: [64, 32, 32] as Vec3, normal: [1, 0, 0] as Vec3, timeMs: 400, isWallBounce: true },  // wall (1,0,0) -> gold
      { origin: [96, 64, 48] as Vec3, normal: [0, 1, 0] as Vec3, timeMs: 600, isWallBounce: true },  // antiparallel (0,0,-1) -> gold
      { origin: [128, 32, 0] as Vec3, normal: [0, 0, 1] as Vec3, timeMs: 800, isWallBounce: false }, // 4th bounce
      { origin: [160, 0, 0] as Vec3, normal: [0, 0, 1] as Vec3, timeMs: 1000, isWallBounce: false }, // excess 5th (capped)
      { origin: [192, 0, 0] as Vec3, normal: [1, 0, 0] as Vec3, timeMs: 1200, isWallBounce: true },  // excess 6th (capped)
    ];

    vfx.setGrenadeArc(makePreview({ bounces }));
    expect(vfx.grenadeBounceRings.length).toBe(MAX_BOUNCE_RINGS);

    const localZ = new THREE.Vector3(0, 0, 1);
    const orientedZ = new THREE.Vector3();

    for (let i = 0; i < MAX_BOUNCE_RINGS; i++) {
      const ring = vfx.grenadeBounceRings[i];
      const b = bounces[i];
      expect(ring.visible).toBe(true);

      const nThree = q2NormalToThree(b.normal);
      const expectedPos = q2PointToThree(b.origin).addScaledVector(nThree, 0.025);
      expect(ring.position.distanceTo(expectedPos)).toBeLessThan(1e-5);

      // Ring local +Z must align cleanly with surface normal (including antiparallel [0,1,0] -> (0,0,-1)!)
      orientedZ.copy(localZ).applyQuaternion(ring.quaternion);
      expect(orientedZ.distanceTo(nThree)).toBeLessThan(1e-5);

      const mat = ring.material as THREE.MeshBasicMaterial;
      if (b.isWallBounce) {
        expect(mat.color.getHex()).toBe(PRACTICE_OVERLAY_COLORS.bounceWallGold);
      } else {
        expect(mat.color.getHex()).toBe(PRACTICE_OVERLAY_COLORS.paintUncookedArc);
      }
    }

    // Fewer bounces hide unused pool entries
    vfx.setGrenadeArc(makePreview({ bounces: bounces.slice(0, 1) }));
    expect(vfx.grenadeBounceRings[0].visible).toBe(true);
    expect(vfx.grenadeBounceRings[1].visible).toBe(false);
    expect(vfx.grenadeBounceRings[2].visible).toBe(false);
    expect(vfx.grenadeBounceRings[3].visible).toBe(false);

    vfx.dispose();
  });
});

describe('Wave 5 PracticeOverlayVfx: PB Ghost Trail, Pace Orb, Course Gates & Checkpoints', () => {
  it('uploads PB ghost trails (with >600 decimation) and tracks pace orb with 0.75m vertical drop line', () => {
    const vfx = new PracticeOverlayVfx();
    vfx.setEnabled(true);

    const shortTrail: GhostSample[] = [
      { tMs: 0, x: -64, y: 32, z: 16 },
      { tMs: 100, x: 0, y: 16, z: 24 },
      { tMs: 200, x: 64, y: -32, z: 32 },
    ];
    vfx.setGhostTrail(shortTrail);
    expect(vfx.ghostTrailLine.visible).toBe(true);
    expect(vfx.ghostTrailLine.geometry.drawRange.count).toBe(3);

    const trailPos = vfx.ghostTrailLine.geometry.getAttribute('position') as THREE.BufferAttribute;
    for (let i = 0; i < shortTrail.length; i++) {
      const s = shortTrail[i];
      const exp = q2PointToThree([s.x, s.y, s.z]);
      expect(trailPos.getX(i)).toBeCloseTo(exp.x, 5);
      expect(trailPos.getY(i)).toBeCloseTo(exp.y, 5);
      expect(trailPos.getZ(i)).toBeCloseTo(exp.z, 5);
    }

    // > GHOST_MAX_SAMPLES (600) decimation preserves exact start & finish samples
    const longTrail: GhostSample[] = [];
    for (let i = 0; i < 850; i++) {
      longTrail.push({ tMs: i * 100, x: i * 4, y: -i * 2, z: 24 + (i % 16) });
    }
    vfx.setGhostTrail(longTrail);
    expect(vfx.ghostTrailLine.geometry.drawRange.count).toBe(GHOST_MAX_SAMPLES);
    const firstExp = q2PointToThree([longTrail[0].x, longTrail[0].y, longTrail[0].z]);
    const lastSample = longTrail[longTrail.length - 1];
    const lastExp = q2PointToThree([lastSample.x, lastSample.y, lastSample.z]);
    expect(trailPos.getX(0)).toBeCloseTo(firstExp.x, 5);
    expect(trailPos.getY(0)).toBeCloseTo(firstExp.y, 5);
    expect(trailPos.getZ(0)).toBeCloseTo(firstExp.z, 5);
    expect(trailPos.getX(GHOST_MAX_SAMPLES - 1)).toBeCloseTo(lastExp.x, 5);
    expect(trailPos.getY(GHOST_MAX_SAMPLES - 1)).toBeCloseTo(lastExp.y, 5);
    expect(trailPos.getZ(GHOST_MAX_SAMPLES - 1)).toBeCloseTo(lastExp.z, 5);

    // Pace orb + exact 0.75m vertical drop line
    const paceQ2: Vec3 = [128, -64, 48];
    const paceExp = q2PointToThree(paceQ2);
    vfx.updateGhostPace(paceQ2, 1.25);
    expect(vfx.ghostPaceGroup.visible).toBe(true);
    expect(vfx.ghostPaceGroup.position.distanceTo(paceExp)).toBeLessThan(1e-5);
    expect(vfx.ghostDropLine.visible).toBe(true);
    expect(vfx.ghostDropLine.geometry.drawRange.count).toBe(2);

    const dropPos = vfx.ghostDropLine.geometry.getAttribute('position') as THREE.BufferAttribute;
    expect(dropPos.getX(0)).toBeCloseTo(paceExp.x, 5);
    expect(dropPos.getY(0)).toBeCloseTo(paceExp.y, 5);
    expect(dropPos.getZ(0)).toBeCloseTo(paceExp.z, 5);
    expect(dropPos.getX(1)).toBeCloseTo(paceExp.x, 5);
    expect(dropPos.getY(1)).toBeCloseTo(paceExp.y - 0.75, 5);
    expect(dropPos.getZ(1)).toBeCloseTo(paceExp.z, 5);

    // updateGhostPace(null) & setGhostTrail(null) hide cleanly
    vfx.updateGhostPace(null);
    expect(vfx.ghostPaceGroup.visible).toBe(false);
    expect(vfx.ghostDropLine.visible).toBe(false);
    expect(vfx.ghostDropLine.geometry.drawRange.count).toBe(0);
    vfx.setGhostTrail(null);
    expect(vfx.ghostTrailLine.visible).toBe(false);
    expect(vfx.ghostTrailLine.geometry.drawRange.count).toBe(0);

    vfx.dispose();
  });

  it('positions course gates to exact radii and renders up to 5 yaw-oriented checkpoints with active highlight', () => {
    const vfx = new PracticeOverlayVfx();
    vfx.setEnabled(true);

    const course = makeCourse();
    vfx.setCourse(course);
    expect(vfx.startGateGroup.visible).toBe(true);
    expect(vfx.targetGateGroup.visible).toBe(true);

    const expStart = q2PointToThree(course.startOrigin);
    const expTarget = q2PointToThree(course.targetOrigin);
    expect(vfx.startGateGroup.position.distanceTo(expStart)).toBeLessThan(1e-5);
    expect(vfx.startGateGroup.scale.x).toBeCloseTo(course.startRadius * Q2_TO_M, 5);
    expect(vfx.startGateGroup.scale.y).toBeCloseTo(1.0, 5);
    expect(vfx.startGateGroup.scale.z).toBeCloseTo(course.startRadius * Q2_TO_M, 5);
    expect(vfx.targetGateGroup.position.distanceTo(expTarget)).toBeLessThan(1e-5);
    expect(vfx.targetGateGroup.scale.x).toBeCloseTo(course.targetRadius * Q2_TO_M, 5);
    expect(vfx.targetGateGroup.scale.z).toBeCloseTo(course.targetRadius * Q2_TO_M, 5);

    // 7 checkpoints passed -> safely capped to MAX_CHECKPOINTS_PER_MAP (5), slot 2 highlighted
    const cps = makeCheckpoints(7);
    vfx.setCheckpoints(cps, 2);
    expect(vfx.checkpointPads.length).toBe(MAX_CHECKPOINTS_PER_MAP);

    for (let i = 0; i < MAX_CHECKPOINTS_PER_MAP; i++) {
      const pad = vfx.checkpointPads[i];
      const cp = cps[i];
      expect(pad.visible).toBe(true);
      expect(pad.position.distanceTo(q2PointToThree(cp.origin))).toBeLessThan(1e-5);
      expect(pad.rotation.y).toBeCloseTo(cp.yaw, 5);

      const ringMesh = pad.children[0] as THREE.Mesh;
      const ringMat = ringMesh.material as THREE.MeshBasicMaterial;
      if (cp.slot === 2) {
        expect(ringMat.color.getHex()).toBe(PRACTICE_OVERLAY_COLORS.checkpointActive);
        expect(pad.scale.x).toBeGreaterThan(1.05);
      } else {
        expect(ringMat.color.getHex()).toBe(PRACTICE_OVERLAY_COLORS.checkpointIdle);
        expect(pad.scale.x).toBeCloseTo(1.0, 5);
      }
    }

    // Clear course & fewer checkpoints
    vfx.setCourse(null);
    expect(vfx.startGateGroup.visible).toBe(false);
    expect(vfx.targetGateGroup.visible).toBe(false);
    vfx.setCheckpoints(cps.slice(0, 2), null);
    expect(vfx.checkpointPads[0].visible).toBe(true);
    expect(vfx.checkpointPads[1].visible).toBe(true);
    expect(vfx.checkpointPads[2].visible).toBe(false);

    vfx.dispose();
  });
});

describe('Wave 5 PracticeOverlayVfx: Zero Idle Cost, Zero Realloc, Universal Materials, Clear & Dispose', () => {
  it('enforces 0 draw calls when disabled, 0 buffer reallocations, standard Basic materials, and dp3NoReflection tags', () => {
    const scene = new THREE.Scene();
    const vfx = new PracticeOverlayVfx(scene);

    // Mounted to parent scene, strictly invisible & 0 draw calls by default!
    expect(vfx.root.parent).toBe(scene);
    expect(vfx.root.visible).toBe(false);
    expect(vfx.isEnabled()).toBe(false);
    expect(vfx.getActiveDrawCallCount()).toBe(0);

    // Record exact preallocated BufferAttribute & Float32Array references
    const arcAttrRef = vfx.grenadeArcLine.geometry.getAttribute('position') as THREE.BufferAttribute;
    const arcArrayRef = arcAttrRef.array;
    const trailAttrRef = vfx.ghostTrailLine.geometry.getAttribute('position') as THREE.BufferAttribute;
    const trailArrayRef = trailAttrRef.array;
    const dropAttrRef = vfx.ghostDropLine.geometry.getAttribute('position') as THREE.BufferAttribute;
    const dropArrayRef = dropAttrRef.array;

    // Populate ALL overlays while still DISABLED -> draw calls MUST remain strictly 0 & update() must be a no-op!
    vfx.setGrenadeArc(makePreview());
    vfx.setGhostTrail([
      { tMs: 0, x: 0, y: 0, z: 16 },
      { tMs: 100, x: 64, y: 0, z: 16 },
    ]);
    vfx.updateGhostPace([32, 0, 16]);
    vfx.setCourse(makeCourse());
    vfx.setCheckpoints(makeCheckpoints(5), 1);

    expect(vfx.getActiveDrawCallCount()).toBe(0);
    const detRotBefore = vfx.grenadeDetonationSphere.rotation.y;
    vfx.update(4.5);
    expect(vfx.grenadeDetonationSphere.rotation.y).toBe(detRotBefore);

    // Enable -> active draw calls > 0 and update() animates smoothly
    vfx.setEnabled(true);
    expect(vfx.isEnabled()).toBe(true);
    expect(vfx.getActiveDrawCallCount()).toBeGreaterThan(0);
    vfx.update(4.5);
    expect(vfx.grenadeDetonationSphere.rotation.y).not.toBe(detRotBefore);
    expect(Number.isFinite(vfx.grenadeDetonationRing.scale.x)).toBe(true);

    // Disable again -> immediately returns to 0 draw calls without losing state
    vfx.setEnabled(false);
    expect(vfx.getActiveDrawCallCount()).toBe(0);
    vfx.setEnabled(true);
    expect(vfx.getActiveDrawCallCount()).toBeGreaterThan(0);

    // Repeated updates + clear() + re-population MUST keep exact buffer object identity (0 GC reallocs!)
    for (let i = 0; i < 5; i++) {
      vfx.setGrenadeArc(makePreview({ fuseMs: PRACTICE_GRENADE_FUSE_MS - i * 200 }), i * 0.5);
      vfx.setGhostTrail([
        { tMs: 0, x: i * 16, y: 0, z: 16 },
        { tMs: 100, x: i * 16 + 64, y: 32, z: 24 },
      ]);
      vfx.updateGhostPace([i * 16 + 32, 16, 20], i * 0.5);
    }
    vfx.clear();
    expect(vfx.getActiveDrawCallCount()).toBe(0);
    expect(vfx.grenadeArcLine.geometry.drawRange.count).toBe(0);
    expect(vfx.ghostTrailLine.geometry.drawRange.count).toBe(0);
    expect(vfx.ghostDropLine.geometry.drawRange.count).toBe(0);

    // Re-populate after clear() proves buffers remain reusable & identical
    vfx.setGrenadeArc(makePreview());
    expect(vfx.getActiveDrawCallCount()).toBeGreaterThan(0);
    expect(vfx.grenadeArcLine.geometry.getAttribute('position')).toBe(arcAttrRef);
    expect(vfx.grenadeArcLine.geometry.getAttribute('position').array).toBe(arcArrayRef);
    expect(vfx.ghostTrailLine.geometry.getAttribute('position')).toBe(trailAttrRef);
    expect(vfx.ghostTrailLine.geometry.getAttribute('position').array).toBe(trailArrayRef);
    expect(vfx.ghostDropLine.geometry.getAttribute('position')).toBe(dropAttrRef);
    expect(vfx.ghostDropLine.geometry.getAttribute('position').array).toBe(dropArrayRef);

    // Strict WebGPU + WebGL2 material & no-InstancedMesh & dp3NoReflection audit
    let renderableCount = 0;
    vfx.root.traverse((obj) => {
      expect((obj as THREE.InstancedMesh).isInstancedMesh).not.toBe(true);
      expect(obj.userData.dp3NoReflection, `${obj.name} dp3NoReflection`).toBe(true);
      expect(obj.castShadow).toBe(false);
      expect(obj.receiveShadow).toBe(false);

      const line = obj as THREE.Line;
      const mesh = obj as THREE.Mesh;
      if (line.isLine) {
        renderableCount++;
        expect(line.material instanceof THREE.LineBasicMaterial).toBe(true);
      } else if (mesh.isMesh) {
        renderableCount++;
        expect(mesh.material instanceof THREE.MeshBasicMaterial).toBe(true);
      }
    });
    expect(renderableCount).toBeGreaterThanOrEqual(20);

    vfx.dispose();
  });

  it('detaches from parent scene, disposes every unique geometry & material, and is idempotent on repeat dispose()', () => {
    const scene = new THREE.Scene();
    const vfx = new PracticeOverlayVfx(scene);
    vfx.setEnabled(true);
    vfx.setGrenadeArc(makePreview());

    const uniqueGeoms = new Set<THREE.BufferGeometry>();
    const uniqueMats = new Set<THREE.Material>();
    vfx.root.traverse((obj) => {
      const r = obj as THREE.Mesh | THREE.Line;
      if (r.geometry) uniqueGeoms.add(r.geometry);
      const m = r.material;
      if (Array.isArray(m)) {
        for (const item of m) if (item) uniqueMats.add(item);
      } else if (m) {
        uniqueMats.add(m);
      }
    });
    expect(uniqueGeoms.size).toBeGreaterThanOrEqual(8);
    expect(uniqueMats.size).toBeGreaterThanOrEqual(12);

    const geomSpies = [...uniqueGeoms].map((g) => vi.spyOn(g, 'dispose'));
    const matSpies = [...uniqueMats].map((m) => vi.spyOn(m, 'dispose'));

    vfx.dispose();

    expect(vfx.root.parent).toBeNull();
    expect(vfx.root.visible).toBe(false);
    expect(vfx.isEnabled()).toBe(false);
    expect(vfx.getActiveDrawCallCount()).toBe(0);
    for (const spy of geomSpies) expect(spy).toHaveBeenCalledTimes(1);
    for (const spy of matSpies) expect(spy).toHaveBeenCalledTimes(1);

    // Second dispose() & post-dispose calls must be safe idempotent no-ops
    expect(() => vfx.dispose()).not.toThrow();
    expect(() => {
      vfx.setEnabled(true);
      vfx.setGrenadeArc(makePreview());
      vfx.setGhostTrail([{ tMs: 0, x: 0, y: 0, z: 0 }, { tMs: 100, x: 32, y: 0, z: 0 }]);
      vfx.updateGhostPace([0, 0, 0]);
      vfx.setCourse(makeCourse());
      vfx.setCheckpoints(makeCheckpoints(2), 0);
      vfx.update(1.0);
      vfx.clear();
    }).not.toThrow();
    expect(vfx.isEnabled()).toBe(false);
    expect(vfx.getActiveDrawCallCount()).toBe(0);
  });
});
