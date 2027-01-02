import * as THREE from 'three/webgpu';
import type { MarkerId } from '@dp3/sim';
import { computeIqmBoneModelMatrices, type ParsedIqmModel } from './iqmLoader.js';

import { grips, pumpRotation, triggerPalm, triggerWrist, supportPalm, supportWrist } from './armory/gripFrames.js';

const mountRotation = triggerWrist.clone().invert();
const triggerOffset = triggerPalm.clone().negate().applyQuaternion(mountRotation);

/** Two-link chain in mesh space. Preserve the original bone lengths and twist. */
class Arm {
  private readonly a = new THREE.Vector3();
  private readonly b = new THREE.Vector3();
  private readonly c = new THREE.Vector3();
  private readonly line = new THREE.Vector3();
  private readonly elbow = new THREE.Vector3();
  private readonly oldDir = new THREE.Vector3();
  private readonly newDir = new THREE.Vector3();
  private readonly rotation = new THREE.Quaternion();
  private readonly upper = new THREE.Quaternion();
  private readonly fore = new THREE.Quaternion();
  private readonly parent = new THREE.Quaternion();
  private readonly matrix = new THREE.Matrix4();

  constructor(readonly top: number, readonly bend: number, readonly end: number, readonly side: number) {}

  solve(iqm: ParsedIqmModel, bones: THREE.Bone[], state: Float32Array,
    wrist: THREE.Vector3, orientation: THREE.Quaternion, weight: number): void {
    const { top, bend, end, side, a, b, c, elbow, line, rotation, oldDir, newDir } = this;
    a.fromArray(state, top * 16 + 12);
    b.fromArray(state, bend * 16 + 12);
    c.fromArray(state, end * 16 + 12);
    const humerus = b.distanceTo(a), radius = c.distanceTo(b);
    if (humerus < 0.001 || radius < 0.001) return;
    line.subVectors(wrist, a);
    const reach = Math.max(0.001, line.length());
    line.multiplyScalar(1 / reach);
    const d = Math.min(humerus + radius - 0.0005, Math.max(Math.abs(humerus - radius) + 0.001, reach));
    const along = (d*d + humerus*humerus - radius*radius) / (2*d);
    const across = Math.sqrt(Math.max(0, humerus*humerus - along*along));
    // Keep elbows low, away from the ribs and on their own side of the marker.
    elbow.set(side * 0.72, -1, 0.18);
    elbow.addScaledVector(line, -elbow.dot(line)).normalize().multiplyScalar(across)
      .addScaledVector(line, along).add(a);

    this.parent.setFromRotationMatrix(this.matrix.fromArray(state, iqm.joints[top].parent * 16)).normalize();
    this.upper.setFromRotationMatrix(this.matrix.fromArray(state, top * 16)).normalize();
    this.fore.setFromRotationMatrix(this.matrix.fromArray(state, bend * 16)).normalize();
    oldDir.subVectors(b, a).normalize();
    newDir.subVectors(elbow, a).normalize();
    this.upper.premultiply(rotation.setFromUnitVectors(oldDir, newDir));
    oldDir.subVectors(c, b).normalize();
    newDir.copy(a).addScaledVector(line, d).sub(elbow).normalize();
    this.fore.premultiply(rotation.setFromUnitVectors(oldDir, newDir));

    bones[top].quaternion.slerp(this.parent.invert().multiply(this.upper), weight);
    bones[bend].quaternion.slerp(this.upper.invert().multiply(this.fore), weight);
    bones[end].quaternion.slerp(this.fore.invert().multiply(orientation), weight);
  }
}

/** One per rig. The firearm stays a child of the trigger hand during tag-out. */
export class AthleteStance {
  private readonly right: Arm;
  private readonly left: Arm;
  private readonly mats: Float32Array;
  private readonly pivot = new THREE.Vector3();
  private readonly wrist = new THREE.Vector3();
  private readonly local = new THREE.Vector3();
  private readonly rotation = new THREE.Quaternion();
  private readonly pose = new THREE.Quaternion();
  private readonly angles = new THREE.Euler();
  private readonly valid: boolean;
  private readonly headRest = new THREE.Quaternion();
  private readonly neck = new THREE.Quaternion();
  private readonly frame = new THREE.Matrix4();

  constructor(private readonly model: ParsedIqmModel, mount: THREE.Group) {
    const j = model.jointIndices;
    this.mats = new Float32Array(model.joints.length * 16);
    this.right = new Arm(j.rUpperArm, j.rForearm, j.rHand, 1);
    this.left = new Arm(j.lUpperArm, j.lForearm, j.lHand, -1);
    this.valid = [this.right, this.left].every(({top, bend, end}) =>
      top >= 0 && bend >= 0 && end >= 0 && model.joints[top].parent >= 0 &&
      model.joints[bend].parent === top && model.joints[end].parent === bend);
    if (j.head >= 0) this.headRest.setFromRotationMatrix(this.frame.fromArray(model.bindWorldMatrices, j.head * 16)).normalize();
    mount.position.copy(triggerOffset);
    mount.quaternion.copy(mountRotation);
  }

  apply(bones: THREE.Bone[], marker: MarkerId, pitch: number, roll: number, recoil: number,
    airborne: number, duck: number, released: number, landing = 0, verticalSpeed = 0): void {
    if (!this.valid || released >= 0.999) return;
    const { mats, right, left, rotation, wrist, pivot, pose } = this;
    const j = this.model.jointIndices;
    // Local thigh, calf and foot +Y all run along the knee hinge in this
    // skeleton. Keep a lead knee through the apex, then unfold on descent.
    if (j.lThigh >= 0 && j.rThigh >= 0 && j.lCalf >= 0 && j.rCalf >= 0 &&
        j.lFoot >= 0 && j.rFoot >= 0 && j.root >= 0) {
      const lift = airborne * (1 - released) * (1 - Math.min(1, Math.max(0, (-verticalSpeed - 1) / 7)));
      const brace = landing * (1 - duck) * (1 - released);
      const bend = 0.116 * brace;
      bones[j.lThigh].rotateY(0.37 * lift + bend);
      bones[j.lCalf].rotateY(-0.15 * lift - 2 * bend);
      bones[j.lFoot].rotateY(-0.08 * lift + bend);
      bones[j.rThigh].rotateY(-0.38 * lift + bend);
      bones[j.rCalf].rotateY(0.19 * lift - 2 * bend);
      bones[j.rFoot].rotateY(-0.07 * lift + bend);
      bones[j.root].position.y -= 0.047 * brace;
    }
    computeIqmBoneModelMatrices(this.model, bones, mats);
    // Keep the eyes on the same line as the bore. The old idle clip looks
    // sideways, and its head yaw otherwise comes back between every burst.
    const head = this.model.jointIndices.head;
    if (head >= 0 && this.model.joints[head].parent >= 0) {
      const neck = this.model.joints[head].parent;
      this.neck.setFromRotationMatrix(this.frame.fromArray(mats, neck * 16)).normalize().invert();
      pose.setFromEuler(this.angles.set(pitch * 0.91, 0, roll * 0.47, 'YXZ')).multiply(this.headRest);
      bones[head].quaternion.slerp(this.neck.multiply(pose), 1 - released);
    }
    pivot.fromArray(mats, right.top * 16 + 12);
    pivot.lerp(this.local.fromArray(mats, left.top * 16 + 12), 0.5);
    const cant = roll * 0.7 - 0.055 - airborne * 0.055;
    rotation.setFromEuler(this.angles.set(pitch + 0.026 * recoil, 0, cant, 'YXZ'));
    // Open a lane for the loader beside the lens and draw the grip in on launch.
    const reach = 0.315 - 0.012 * airborne - recoil * 0.019;
    this.local.set(0.045, -0.117 - 0.028 * duck, -reach).applyQuaternion(rotation);
    pivot.add(this.local);
    pose.copy(rotation).multiply(triggerWrist);
    wrist.copy(triggerPalm).applyQuaternion(rotation).add(pivot);
    right.solve(this.model, bones, mats, wrist, pose, 1 - released);

    const { fore, lift, pump } = grips[marker];
    wrist.copy(supportPalm);
    pose.copy(rotation);
    if (pump) {
      wrist.applyQuaternion(pumpRotation);
      pose.multiply(pumpRotation);
    }
    wrist.y += lift;
    wrist.z -= fore;
    wrist.applyQuaternion(rotation).add(pivot);
    pose.multiply(supportWrist);
    left.solve(this.model, bones, mats, wrist, pose, 1 - released);
  }
}
