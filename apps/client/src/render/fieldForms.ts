import * as THREE from 'three/webgpu';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

export type Point3 = [number, number, number];

/** Small, indexed solids for the field kit. Dimensions are in metres. */
export function pad(radiusX: number, radiusY: number, radiusZ: number, n = 8): THREE.BufferGeometry {
  return new THREE.SphereGeometry(1, n, 6).scale(radiusX, radiusY, radiusZ);
}

/** Turn a sequence of [height, radius] pairs around +Y. */
export function turned(section: [number, number][], sides = 12): THREE.BufferGeometry {
  return new THREE.LatheGeometry(section.map(([h, r]) => new THREE.Vector2(r, h)), sides);
}

const UP = new THREE.Vector3(0, 1, 0);
export function link(from: Point3, to: Point3, r: number, end = r): THREE.BufferGeometry {
  const a = new THREE.Vector3(...from), b = new THREE.Vector3(...to);
  const dir = b.clone().sub(a);
  const centre = a.add(b).multiplyScalar(0.5);
  return new THREE.CylinderGeometry(end, r, dir.length(), 8)
    .applyQuaternion(new THREE.Quaternion().setFromUnitVectors(UP, dir.normalize()))
    .translate(centre.x, centre.y, centre.z);
}

/** Extra finishes reuse an existing vec4 on the athlete. No extra texture or sampler. */
export function solidAttribute(count: number, x: number, y: number, z: number, w: number): THREE.BufferAttribute {
  const attr = new THREE.BufferAttribute(new Float32Array(count * 4), 4);
  for (let i = 0; i < count; i++) attr.setXYZW(i, x, y, z, w);
  return attr;
}

/** Called once per source asset, before any player can upload the geometry. */
export function combineKit(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const merged = mergeGeometries(parts);
  if (!merged) throw new Error('Incompatible field kit vertex layout');
  for (const g of parts) g.dispose();
  merged.boundingBox = parts[0].boundingBox;
  merged.boundingSphere = parts[0].boundingSphere;
  return merged;
}
