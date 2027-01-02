import * as THREE from 'three/webgpu';
import type { ParsedIqmModel } from './iqmLoader.js';
import { supportPalm, supportWrist, triggerPalm, triggerWrist } from './armory/gripFrames.js';
import { combineKit, link, pad, solidAttribute, turned, type Point3 } from './fieldForms.js';

const rubber = 0x1a2029;
const foam = 0x323e4c;
const shell = 0x536271;
const piping = 0xcbd5dc;

/**
 * Fit solid guards and closed gloves to the athlete's reference pose, once.
 * Keep source positions and indices stable for hit skinning and the six-tile
 * atlas. New triangles share the skin draw, shadow pass and paint evaluator.
 */
export function fitAthleteKit(source: THREE.BufferGeometry, model: ParsedIqmModel): THREE.BufferGeometry {
  const j = model.jointIndices;
  const gloves = model.meshes.find(m => m.part === 'gloves');
  if (!gloves || !source.index || [j.rHand, j.lHand, j.head, j.pelvis, j.lCalf, j.rCalf].some(i => i < 0)) {
    return source;
  }

  // Only hide the open hand triangles. The original vertex numbers still
  // refer to exactly the same part, bone, paint and UV data.
  const src = source.index.array, filtered: number[] = [];
  for (let t = 0; t < src.length; t += 3) {
    if (src[t] < gloves.firstVertex || src[t] >= gloves.firstVertex + gloves.numVertexes) {
      filtered.push(src[t], src[t + 1], src[t + 2]);
    }
  }
  source.setIndex(filtered);
  const parts = [source];
  function attach(joint: number, g: THREE.BufferGeometry, color: number, tint = 0) {
    const n = g.attributes.position.count;
    const c = new THREE.Color(color);
    const skin = new Uint16Array(n * 4);
    for (let i = 0; i < n; i++) skin[i * 4] = joint;
    g.setAttribute('skinIndex', new THREE.BufferAttribute(skin, 4));
    g.setAttribute('skinWeight', solidAttribute(n, 1, 0, 0, 0));
    if (source.attributes.color) g.setAttribute('color', solidAttribute(n, 1, 1, 1, 1));
    // Negative Z identifies solids. Their unused atlas rect carries linear RGB and team mix.
    g.setAttribute('aPartRect', solidAttribute(n, c.r, c.g, c.b, tint));
    g.setAttribute('aPartParams', solidAttribute(n, 0, 0, -1, 0.11));
    parts.push(g);
  }

  for (const s of [-1, 1]) {
    const right = s === 1, hand = right ? j.rHand : j.lHand;
    const palm = right ? triggerPalm : supportPalm;
    const basis = right ? triggerWrist : supportWrist;
    const grip = new THREE.Matrix4().compose(palm, basis, new THREE.Vector3(1, 1, 1));
    const toRest = new THREE.Matrix4().fromArray(model.bindWorldMatrices, 16 * hand).multiply(grip.invert());
    const glove = (g: THREE.BufferGeometry, color: number, tint = 0) =>
      attach(hand, g.applyMatrix4(toRest), color, tint);
    glove(pad(0.038, 0.05, 0.055).translate(s * 0.037, 0, 0.012), rubber);
    glove(pad(0.041, 0.044, 0.037).translate(palm.x, palm.y, palm.z - 0.009), foam);
    glove(pad(0.014, 0.043, 0.042).translate(s * 0.065, 0.002, 0.009), shell, 0.72);
    for (let i = 0; i < 3; i++) {
      const y = 0.02 - i * 0.018;
      glove(link([s * 0.078, y, 0.022], [s * 0.078, y + 0.007, -0.007], 0.004), foam);
    }
    // Proximal and distal finger sections meet on the far side of the grip.
    // Trigger finger reaches forward independently of the three curled fingers.
    for (let i = 0; i < 4; i++) {
      const y = 0.036 - i * 0.023, r = 0.012 - i * 0.0005;
      const z = right && !i ? -0.057 : -0.034 + i * 0.001;
      const a: Point3 = [s * 0.046, y, -0.011];
      const b: Point3 = [s * 0.02, y + 0.002, z];
      const c: Point3 = [s * -0.019, y, z + 0.001];
      glove(link(a, b, r * 1.15, r), foam);
      glove(link(b, c, r), rubber);
      glove(link(c, [-s * 0.029, y, z + 0.024], r, r * 0.84), foam);
      glove(pad(0.014, r, 0.014).translate(...b), shell, 0.33);
    }
    glove(link([s * 0.037, 0.025, 0.053], [-s * 0.019, 0.039, 0.028], 0.02, 0.016), foam);
    glove(link([-s * 0.019, 0.039, 0.028], [-s * 0.034, 0.032, -0.006], 0.016, 0.012), rubber);

    // The calf carries the guard through a crouch. The narrow floating lip
    // at its top protects the kneecap without joining the two leg segments.
    const calf = right ? j.rCalf : j.lCalf;
    const p = new THREE.Vector3().fromArray(model.bindWorldMatrices, calf * 16 + 12);
    const knee = (g: THREE.BufferGeometry, color: number, tint = 0) =>
      attach(calf, g.rotateX(-0.32).rotateY(-s * 0.12).translate(p.x, p.y, p.z), color, tint);
    knee(pad(0.105, 0.126, 0.061).translate(0, -0.025, -0.072), rubber);
    knee(pad(0.087, 0.104, 0.052).translate(0, -0.02, -0.095), foam);
    for (let i = 0; i < 3; i++) {
      const y = 0.02 - i * 0.028;
      knee(link([-0.054, y, -0.132], [0.054, y, -0.132], 0.009), i === 0 ? piping : shell, i === 0 ? 0.83 : 0);
    }

    // A continuous foam gasket between the lens and the peak.
    attach(j.head, link([0,1.659,-0.303],[s * 0.033,1.659,-0.294],0.011), rubber);
    attach(j.head, link([s * 0.031,1.659,-0.295],[s * 0.064,1.659,-0.274],0.011), rubber);
    attach(j.head, link([s * 0.062,1.659,-0.275],[s * 0.087,1.658,-0.232],0.011), rubber);

    // Low-profile ear pads with a machined fastener, integrated into the strap.
    const ear = (g: THREE.BufferGeometry, color: number, tint = 0) =>
      attach(j.head, g.translate(s * 0.094, 1.609, -0.135), color, tint);
    ear(pad(0.019, 0.055, 0.066), rubber);
    ear(pad(0.014, 0.041, 0.053).translate(s * 0.009, 0, 0), foam, 0.16);
    ear(link([s * 0.019, 0, 0.012], [s * 0.024, 0, 0.012], 0.017), rubber);
    ear(link([s * 0.024, 0, 0.012], [s * 0.026, 0, 0.012], 0.009), shell);
    for (let i = 0; i < 3; i++) {
      const u = i * 0.012;
      ear(link([s * 0.021, 0.017, -0.038 + u], [s * 0.021, -0.012, -0.026 + u], 0.003), piping, 0.71);
    }
  }

  // Four pods in a back harness. Their caps help read a runner from behind.
  const belt = (g: THREE.BufferGeometry, color: number, tint = 0) => attach(j.pelvis, g, color, tint);
  // The jersey shader supplies the flexible webbing. Keep only the hard
  // buckle here so the waist never opens up on a deep crouch.
  for (const s of [-1,1]) {
    const x = s * 0.078;
    belt(link([x, 0.927, -0.06], [x, 1.001, -0.06], 0.012), shell);
    belt(link([x * 0.8, 0.929, -0.068], [x * 0.8, 1, -0.068], 0.009), rubber);
  }
  belt(link([-0.038, 0.969, -0.069], [0.038, 0.969, -0.069], 0.029), foam);
  belt(link([-0.024, 0.969, -0.096], [0.024, 0.969, -0.096], 0.007), piping, 0.77);
  for (const x of [-0.147, -0.049, 0.049, 0.147]) {
    const pod = (g: THREE.BufferGeometry, color: number, tint = 0) =>
      belt(g.rotateZ(-x * 0.91).translate(x, 0.974, 0.278 - 1.57 * x * x), color, tint);
    pod(turned([[-0.13,0],[-0.13,0.029],[-0.115,0.041],[0.091,0.041],[0.112,0.036],[0.112,0]], 10), shell);
    pod(new THREE.CylinderGeometry(0.045, 0.045, 0.131, 10), rubber);
    pod(new THREE.CylinderGeometry(0.045, 0.042, 0.021, 10).translate(0, 0.109, 0), foam);
    pod(new THREE.CylinderGeometry(0.046, 0.046, 0.007, 10).translate(0, 0.108, 0), piping, 0.88);
    pod(new THREE.CylinderGeometry(0.035, 0.037, 0.009, 10).translate(0, 0.12, 0), shell);
    pod(link([-0.012, 0.107, 0.042], [0.012, 0.107, 0.042], 0.009), rubber);
    pod(new THREE.CylinderGeometry(0.046, 0.046, 0.009, 10).translate(0, -0.033, 0), shell);
  }
  return combineKit(parts);
}
