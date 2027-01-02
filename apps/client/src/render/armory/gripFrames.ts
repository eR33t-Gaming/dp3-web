import * as THREE from 'three/webgpu';
import type { MarkerId } from '@dp3/sim';

// Anatomical hand axes in the grip's frame. Local -Z is down the bore.
// Both the skin and the IK solver use these transforms, including pump grips.
export const triggerWrist = new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.08, 0, -0.16));
export const supportWrist = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(
  new THREE.Vector3(-0.323, -0.945, 0.059),
  new THREE.Vector3(0.479, -0.109, 0.871),
  new THREE.Vector3(-0.816, 0.310, 0.488),
)).normalize();
export const triggerPalm = new THREE.Vector3(0.045, 0, 0.067);
export const supportPalm = new THREE.Vector3(-0.049, -0.009, 0.046);
export const pumpRotation = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2);

export interface GripFrame {
  /** Offset from the trigger palm to centre of the support grip. */
  fore: number;
  lift: number;
  pump?: boolean;
  /** Artist's grip correction for the third-person MD3, relative to its estimated origin. */
  dz: number;
  dy: number;
  bore: number;
}

export const grips: Record<MarkerId, GripFrame> = {
  autococker: { fore: 0.148, lift: 0.002, dz: -0.041, dy: -0.016, bore: 0.109 },
  automag:    { fore: 0.162, lift: 0.008, dz: -0.028, dy: -0.035, bore: 0.12 },
  pgp:        { fore: 0.167, lift: 0.079, dz: 0, dy: -0.015, bore: 0.083, pump: true },
  spyder:     { fore: 0.156, lift: 0.005, dz: -0.016, dy: -0.015, bore: 0.106 },
  carbine:    { fore: 0.171, lift: 0.005, dz: 0, dy: -0.001, bore: 0.1 },
  stingray:   { fore: 0.17, lift: 0.077, dz: 0, dy: -0.012, bore: 0.096, pump: true },
  trracer:    { fore: 0.202, lift: 0.07, dz: 0, dy: -0.009, bore: 0.08, pump: true },
  vm68:       { fore: 0.144, lift: 0.006, dz: 0, dy: -0.03, bore: 0.114 },
};
