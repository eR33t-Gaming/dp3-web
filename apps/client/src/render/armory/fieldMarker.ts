import * as THREE from 'three/webgpu';
import { attribute, clamp, float, mix, normalMap, texture, vec2, vec3 } from 'three/tsl';
import type { MarkerId } from '@dp3/sim';
import { combineKit, link, solidAttribute, turned } from '../fieldForms.js';
import { grips } from './gripFrames.js';

const rubber = 0x1b202b, graphite = 0x344358, metal = 0x8c9aac, brass = 0xe4b863;
type Finish = (part: THREE.BufferGeometry, color: number, roughness?: number) => void;

/** Narrow feed neck and a stepped, sloping shell offset from the mask. */
export function fitLoader(add: Finish, y: number, z: number): void {
  const x = 0.084;
  add(link([0, y, z], [x, y + 0.077, z], 0.022, 0.024), graphite);
  add(link([0.033, y + 0.03, z], [0.047, y + 0.043, z], 0.027), brass, 0.26);
  const shell = (g: THREE.BufferGeometry, color: number, rough = 0.42) =>
    add(g.scale(0.94, 0.92, 0.97).translate(x, y + 0.109, z + 0.023), color, rough);
  shell(turned([[-0.125,0],[-0.12,0.023],[-0.091,0.051],[-0.04,0.064],[0.063,0.064],
    [0.102,0.054],[0.12,0.031],[0.121,0]], 12).rotateX(Math.PI / 2).scale(1, 0.92, 1), graphite);
  const band = (height: number, radius: number, color: number, lift: number) =>
    shell(new THREE.CylinderGeometry(radius, radius, height, 20).scale(1, 1, 1.88)
      .translate(0, lift, 0), color, 0.28);
  band(0.029, 0.0705, rubber, 0);
  band(0.005, 0.071, brass, 0.012);
  shell(new THREE.CylinderGeometry(0.049, 0.054, 0.022, 12)
    .rotateX(-0.36).translate(0, 0.05, 0.055), rubber);
  shell(new THREE.CylinderGeometry(0.043, 0.046, 0.009, 12)
    .rotateX(-0.36).translate(0, 0.062, 0.051), metal);
}

/** Assemble the whole active marker in trigger space. One batch per model. */
export function fitFieldMarker(base: THREE.BufferGeometry, marker: MarkerId): THREE.BufferGeometry {
  const { dz, dy, bore, pump, fore, lift } = grips[marker];
  base.scale(1.15, 1, 1).translate(0, dy, dz);
  base.setAttribute('aFinish', solidAttribute(base.attributes.position.count, 0, 0, 0, 0));
  const parts = [base];
  const add: Finish = (g, color, rough = 0.46) => {
    const c = new THREE.Color(color);
    g.setAttribute('aFinish', solidAttribute(g.attributes.position.count, c.r, c.g, c.b, rough));
    parts.push(g);
  };

  add(link([0,-0.072,0.014],[0,bore,-0.012],0.029,0.025), rubber);
  if (pump) {
    add(link([0,lift,-fore - 0.077],[0,lift,-fore + 0.071],0.036), graphite);
    for (const t of [-0.063,-0.048,0.053]) {
      add(link([0,lift,-fore+t],[0,lift,-fore+t+0.009],0.039), rubber);
    }
  } else {
    add(link([0, -0.073, -fore], [0, bore, -fore], 0.029, 0.026), graphite);
    add(link([0, -0.081, -fore], [0,-0.068,-fore],0.032), metal, 0.28);
    add(link([0, 0.058, -fore], [0,0.072,-fore],0.031), brass, 0.26);
  }
  if (marker !== 'pgp') {
    fitLoader(add, bore - 0.016, -0.13);
    // ASA, valve, bottle and rubber shoulder cup.
    const bottle = (g: THREE.BufferGeometry, c: number, r?: number) =>
      add(g.rotateX(Math.PI / 2).translate(0,-0.077,0), c, r);
    bottle(turned([[-0.024,0],[-0.024,0.022],[0.05,0.022],[0.056,0.017],[0.07,0.017]], 10), metal, 0.32);
    bottle(turned([[0.046,0.02],[0.069,0.033],[0.096,0.052],[0.119,0.057],[0.226,0.057],
      [0.25,0.049],[0.26,0.032],[0.26,0]], 12), graphite, 0.35);
    for (const t of [0.114,0.201,0.234]) {
      bottle(new THREE.CylinderGeometry(0.059, 0.059, 0.021, 12).translate(0,t,0), rubber);
    }
    bottle(new THREE.CylinderGeometry(0.058, 0.058, 0.007, 12).translate(0,0.135,0), metal, 0.25);
  }
  const combined = combineKit(parts);
  combined.computeBoundingSphere();
  combined.computeBoundingBox();
  return combined;
}

export function fieldMarkerMaterial(marker: MarkerId, color: THREE.Color, atlas: THREE.Texture | null,
  normals: THREE.Texture | null): THREE.MeshStandardNodeMaterial {
  const mat = new THREE.MeshStandardNodeMaterial({ envMapIntensity: 1.05 });
  const finish = attribute('aFinish', 'vec4');
  const hardware = clamp(finish.w.mul(10), float(0), float(1));
  const body = atlas ? texture(atlas).rgb : vec3(color);
  mat.colorNode = mix(body, finish.xyz, hardware);
  mat.metalnessNode = mix(float(marker === 'pgp' ? 0.62 : 0.43), float(0.25), hardware);
  mat.roughnessNode = mix(float(marker === 'pgp' ? 0.28 : 0.34), finish.w, hardware);
  if (normals) {
    mat.normalNode = normalMap(mix(texture(normals).rgb, vec3(0.5, 0.5, 1), hardware), vec2(0.68, 0.68));
  }
  return mat;
}
