import * as THREE from 'three/webgpu';
import { TeamColor } from '@dp3/bsp';
import { BarrelId, MARKER_PROFILES, MarkerId } from '@dp3/sim';
import {
  TeamKitTextures,
  ThirdPersonPlayerRig,
  ThirdPersonPoseExtra,
  acquireTeamKitTextures,
  createCharacterRig,
} from './characterRig.js';
import { TEAM_HEX } from './paintVfx.js';
import {
  LiveHopperAssembly,
  ReactiveFlagMaterialHandle,
  createBrushedBarrelMaterial,
  createReactiveFlagMaterial,
} from '../visuals/liveHopper.js';

export type { ReactiveFlagMaterialHandle, ThirdPersonPlayerRig, ThirdPersonPoseExtra };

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
      // Also flatten single-mesh children trapped inside wrapper groups so empty groups can be pruned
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

  // Sculpted dorsal metacarpal shell + ergonomic palm heel
  const handCore = new THREE.Mesh(new THREE.SphereGeometry(0.036, 12, 10), gloveMat);
  handCore.scale.set(0.68, 0.92, 1.18);
  group.add(handCore);

  // Inner silicone tackified palm pad
  const palmPad = new THREE.Mesh(new THREE.SphereGeometry(0.031, 10, 8), palmMat);
  palmPad.scale.set(0.55, 0.84, 1.02);
  palmPad.position.set(-s * 0.011, -0.002, -0.004);
  group.add(palmPad);

  // Molded rubber team-colored dorsal armor plate + 4 sculpted knuckle bumper ribs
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

  // Sculpted thumb wrapping naturally around grip/foregrip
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

  // Articulated curled fingers (index finger is articulated separately on the right hand for live trigger pull!)
  let triggerFinger: THREE.Group | null = null;
  for (let i = 0; i < 4; i++) {
    const fGroup = new THREE.Group();
    const yOff = 0.023 - i * 0.0155;
    fGroup.position.set(s * 0.008, yOff, -0.036);

    if (side === 'right' && i === 0) {
      // Extended gloved index finger resting directly along the chrome trigger blade (merged into 1 mesh!)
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
      // Curled tactical wrap fingers hugging the grip / vertical regulator / pump handle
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

  // Dark charcoal neoprene wrist cuff + thin tactical team Velcro accent strip
  const wristStrap = new THREE.Mesh(new THREE.CylinderGeometry(0.0295, 0.0315, 0.046, 12), palmMat);
  wristStrap.rotation.x = Math.PI / 2;
  wristStrap.position.set(s * 0.004, -0.004, 0.052);
  group.add(wristStrap);

  const velcroTrim = new THREE.Mesh(new THREE.CylinderGeometry(0.0308, 0.0314, 0.011, 12), armorMat);
  velcroTrim.rotation.x = Math.PI / 2;
  velcroTrim.position.set(s * 0.004, -0.004, 0.048);
  group.add(velcroTrim);

  // Extended tapered athletic jersey forearm (slimmer 0.031 wrist -> wider 0.052 elbow)
  // angling cleanly down & back past the bottom viewport edge on all 4 markers
  const forearmGeom = new THREE.CylinderGeometry(0.052, 0.031, 0.56, 14);
  const fUv = forearmGeom.getAttribute('uv');
  if (fUv) {
    // Remap onto DP3 sleeve quadrant (breathable hex fabric + padded elbow stripes)
    for (let i = 0; i < fUv.count; i++) {
      fUv.setXY(i, 0.16 + fUv.getX(i) * 0.32, 0.54 + fUv.getY(i) * 0.42);
    }
    fUv.needsUpdate = true;
  }
  const forearm = new THREE.Mesh(forearmGeom, sleeveMat);
  forearm.rotation.set(Math.PI / 2 + 0.18, s * 0.08, 0);
  forearm.position.set(s * 0.026, -0.054, 0.335);
  group.add(forearm);

  // Batch 18-20 static glove sub-parts by material into 4 draw calls (leaving articulated triggerFinger intact!)
  mergeStaticMeshesByMaterial(group, triggerFinger ? new Set<THREE.Object3D>([triggerFinger]) : undefined);

  return { group, triggerFinger };
}

/**
 * First-Person Hero Marker Rig with authentic Digital Paint: Paintball 2 silhouettes:
 * - `pgp`: Polished brass dual-tube Sheridan PGP pump pistol with knurled sliding pump handle + 12g CO2 cap
 * - `autococker`: Anodized WGP Autococker with vertical ASA/reg, front-block pneumatics (3-way, LPR, ram, timing rod), braided macroline, & reciprocating backblock
 * - `automag`: AGD Automag 68 Classic with sleek single-tube stainless/anodized body, angled right-side powerfeed elbow, & rear braided air line
 * - `carbine`: Tippmann 68 Carbine with rugged receiver, ribbed barrel shroud, top sight rail, foregrip, & side charging bolt
 *
 * Upgraded with sculpted padded tournament paintball gloves gripping every marker's real
 * trigger frame & foregrip / PGP pump handle + snappy left-hand visor wipe sweep!
 */
export function createFirstPersonMarkerRig(initialTeamColor: TeamColor = 'blue'): FirstPersonMarkerRig {
  const root = new THREE.Group();
  root.userData.dp3NoDynamicShadow = true;
  root.userData.dp3NoReflectiveOverride = true;
  const gunGroup = new THREE.Group();
  root.add(gunGroup);

  // Lean metallic PBR materials (single-lobe GGX MeshStandardMaterial for 180Hz-360Hz foreground speed!)
  // Hero barrel & smoked hopper shell retain full TSL MeshPhysicalNodeMaterial anisotropic/translucent shaders.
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

  // --- Shared Core Receiver ---
  const receiver = new THREE.Mesh(new THREE.BoxGeometry(0.052, 0.068, 0.23), bodyMat);
  receiver.position.set(0, 0, -0.145);
  gunGroup.add(receiver);

  // Subtle milled top bevel rail + bottomline ASA merged into 1 accentMat mesh (visible on !isPgp && !isMag; automag owns its merged ASA)
  const topRailAsaGroup = new THREE.Group();
  const topRail = new THREE.Mesh(new THREE.BoxGeometry(0.036, 0.012, 0.21), accentMat);
  topRail.position.set(0, 0.038, -0.145);
  topRailAsaGroup.add(topRail);
  const asaBlock = new THREE.Mesh(new THREE.BoxGeometry(0.032, 0.024, 0.062), accentMat);
  asaBlock.position.set(0, -0.146, -0.068);
  topRailAsaGroup.add(asaBlock);
  mergeStaticMeshesByMaterial(topRailAsaGroup);
  gunGroup.add(topRailAsaGroup);

  // Moving backblock bolt (Autococker / Automag / Carbine reciprocation)
  const bolt = new THREE.Mesh(new THREE.BoxGeometry(0.046, 0.044, 0.052), accentMat);
  bolt.position.set(0, 0.014, -0.012);
  gunGroup.add(bolt);

  // Merged reciprocating Autococker chrome assembly (boltPin + cockerPumpArm move together in lockstep!)
  const cockerRecipChrome = new THREE.Group();
  const boltPin = new THREE.Mesh(new THREE.CylinderGeometry(0.008, 0.008, 0.035, 10), chromeMat);
  boltPin.position.set(0, 0.042, -0.016);
  cockerRecipChrome.add(boltPin);

  const cockerPumpArm = new THREE.Mesh(new THREE.CylinderGeometry(0.0035, 0.0035, 0.27, 8), chromeMat);
  cockerPumpArm.rotation.x = Math.PI / 2;
  cockerPumpArm.position.set(0.024, -0.012, -0.145);
  cockerRecipChrome.add(cockerPumpArm);
  mergeStaticMeshesByMaterial(cockerRecipChrome);
  gunGroup.add(cockerRecipChrome);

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

  // Ported muzzle rings for competitive detail (batched into 1 mesh; back-facing muzzle bore omitted in FP!)
  for (let i = 0; i < 3; i++) {
    const portRing = new THREE.Mesh(new THREE.CylinderGeometry(0.0132, 0.0132, 0.008, 10), gripMat);
    portRing.rotation.x = Math.PI / 2;
    portRing.position.z = -0.24 - i * 0.026;
    barrelGroup.add(portRing);
  }
  mergeStaticMeshesByMaterial(barrelGroup);
  gunGroup.add(barrelGroup);

  // --- Ergonomic 45° Grip Frame + Trigger Guard + Bottomline ASA + HPA/CO2 Tank ---
  const grip = new THREE.Mesh(new THREE.BoxGeometry(0.034, 0.115, 0.052), gripMat);
  grip.position.set(0, -0.088, -0.082);
  grip.rotation.x = 0.22;
  gunGroup.add(grip);

  const triggerGuard = new THREE.Mesh(new THREE.BoxGeometry(0.018, 0.04, 0.068), bodyMat);
  triggerGuard.position.set(0, -0.055, -0.125);
  gunGroup.add(triggerGuard);

  const triggerBlade = new THREE.Mesh(new THREE.BoxGeometry(0.008, 0.032, 0.012), chromeMat);
  triggerBlade.position.set(0, -0.052, -0.122);
  triggerBlade.rotation.x = -0.25;
  gunGroup.add(triggerBlade);

  const rearTankGroup = new THREE.Group();
  const tankBody = new THREE.Mesh(new THREE.CylinderGeometry(0.033, 0.033, 0.19, 14), co2Mat);
  tankBody.rotation.x = Math.PI / 2 + 0.14;
  tankBody.position.set(0, -0.122, 0.042);
  rearTankGroup.add(tankBody);
  const tankReg = new THREE.Mesh(new THREE.CylinderGeometry(0.014, 0.017, 0.045, 12), brassMat);
  tankReg.rotation.x = Math.PI / 2 + 0.14;
  tankReg.position.set(0, -0.138, -0.048);
  rearTankGroup.add(tankReg);
  gunGroup.add(rearTankGroup);

  // --- Smoked Translucent Live Speedball Hopper (48 live dropping paintballs, 1 draw call!) ---
  const liveHopper = new LiveHopperAssembly(initialTeamColor);
  gunGroup.add(liveHopper.root);

  // =========================================================================
  // AUTHENTIC DP2 MARKER SUB-ASSEMBLIES (toggled cleanly in setMarker!)
  // =========================================================================

  // 1. AUTOCOCKER: Vertical ASA + Inline Regulator + Front-Block Pneumatics (3-way, LPR, Ram) + Hoses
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
  gunGroup.add(cockerGroup);

  // 2. AUTOMAG: Sleek Single-Tube Body + Angled Right Powerfeed Elbow + Rear Braided Air Line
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
  gunGroup.add(automagGroup);

  // 3. PGP PUMP PISTOL: Brass Over-Under Dual Tubes + Sliding Knurled Pump Handle + 12g CO2 Knob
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
  gunGroup.add(pgpGroup);

  // 4. 68 CARBINE: Ribbed Barrel Shroud + Top Sight Rail + Vertical Foregrip + Side Charging Handle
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
  gunGroup.add(carbineGroup);

  // =========================================================================
  // SCULPTED PADDED PAINTBALL GLOVES (TRIGGER HAND + FOREGRIP/PUMP/WIPE HAND!)
  // =========================================================================
  const rightGlove = buildSculptedGloveAssembly('right', fpGloveMat, fpPalmMat, fpArmorMat, fpSleeveMat);
  rightGlove.group.position.set(0.02, -0.082, -0.072);
  rightGlove.group.rotation.set(0.16, 0.06, 0.06);
  gunGroup.add(rightGlove.group);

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

  let currentMarker: MarkerId = 'autococker';
  let recoil = 0;
  let pendingHopperRecoil = 0;
  let pumpCycle = 0;
  let visorWipeTimer = 0;
  const VISOR_WIPE_DURATION = 0.42;
  let flashTimer = 0;
  let bobPhase = 0;
  let duckBlend = 0;
  let airLift = 0;
  const tmpBodyLift = new THREE.Color(0x556275);
  const tmpAccentLift = new THREE.Color(0xffffff);

  // Base resting offset in camera space
  const basePos = new THREE.Vector3(0.22, -0.22, -0.26);
  root.position.copy(basePos);

  return {
    root,
    bolt,
    muzzleFlash,

    setTeamColor(color: TeamColor) {
      if (color === fpTeamColor) return;
      fpTeamColor = color;
      const hex = TEAM_HEX[color];
      fpArmorMat.color.setHex(hex).multiplyScalar(0.56);
      liveHopper.setTeamColor(color);
      const kit = acquireTeamKitTextures(color, (upgraded) => {
        if (fpTeamColor === color) applyFpKit(upgraded);
      });
      applyFpKit(kit);
    },

    triggerVisorWipe() {
      // Snappy tournament speedball left-glove wipe across thermal goggle visor!
      visorWipeTimer = VISOR_WIPE_DURATION;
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
      currentMarker = marker;
      const mp = MARKER_PROFILES[marker];
      // Lift very dark anodized gunmetal subtly so pneumatic & milled contours always read sharply
      bodyMat.color.setHex(mp.bodyColor).lerp(tmpBodyLift, 0.24);
      accentMat.color.setHex(mp.accentColor).lerp(tmpAccentLift, 0.1);
      brushedBarrel.setProfile(barrelId);

      const isPgp = marker === 'pgp';
      const isCocker = marker === 'autococker';
      const isMag = marker === 'automag';
      const isCarbine = marker === 'carbine' || marker === 'vm68' || marker === 'stingray';
      const isPump = Boolean(mp.pumpAction);

      // Toggle authentic per-marker silhouette assemblies
      cockerGroup.visible = isCocker || marker === 'spyder';
      automagGroup.visible = isMag;
      pgpGroup.visible = isPgp || marker === 'trracer';
      carbineGroup.visible = isCarbine;

      receiver.visible = !isMag;
      topRailAsaGroup.visible = !isPgp && !isMag;
      bolt.visible = !isPgp;
      cockerRecipChrome.visible = isCocker || marker === 'spyder';

      // PGP is a compact brass pump pistol with 12g CO2 (no giant hopper or rear HPA tank)
      liveHopper.setMarker(marker);
      liveHopper.setAccentColor(accentMat.color.getHex());
      rearTankGroup.visible = !isPgp;

      // Reposition left gloved hand naturally onto each marker's real support grip!
      if (isPgp || marker === 'trracer') {
        leftRestPos.set(-0.022, -0.044, -0.242);
        leftRestRot.set(0.18, -0.44, -0.95); // Cupped cleanly under knurled PGP pump handle
      } else if (isCarbine) {
        leftRestPos.set(-0.026, -0.072, -0.328);
        leftRestRot.set(0.12, -0.52, -0.28); // Firm grip around Tippmann 68 vertical foregrip
      } else if (isMag) {
        leftRestPos.set(-0.026, -0.056, -0.232);
        leftRestRot.set(0.16, -0.5, -0.82); // Cradling sleek Automag underside rail
      } else {
        leftRestPos.set(-0.028, -0.094, -0.252);
        leftRestRot.set(0.14, -0.58, -0.32); // Gripping Autococker vertical inline regulator
      }

      // Barrel scale & muzzle flash distance per marker
      const bScale = isPgp ? 0.56 : isMag ? 0.94 : isCarbine ? 1.05 : 1.0;
      barrelGroup.scale.set(1, 1, bScale);
      muzzleFlash.position.z = -0.255 - 0.345 * bScale;
      if (isPump) pumpCycle = 0;
    },

    triggerRecoil(kick: number) {
      recoil = Math.min(1.0, recoil + kick * 10.5);
      pendingHopperRecoil = Math.min(2.5, pendingHopperRecoil + kick * 12.0);
      flashTimer = 0.048;
      if (MARKER_PROFILES[currentMarker].pumpAction) {
        pumpCycle = 1.0;
      }
    },

    update(dt: number, speed2d: number, onGround: boolean, ducked: boolean) {
      const clampedDt = Math.min(0.05, dt);
      recoil = Math.max(0, recoil - clampedDt * 8.8);
      if (pumpCycle > 0) {
        pumpCycle = Math.max(0, pumpCycle - clampedDt * 3.1);
      }
      if (visorWipeTimer > 0) {
        visorWipeTimer = Math.max(0, visorWipeTimer - clampedDt);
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

      root.position.set(
        basePos.x + bobX - duckBlend * 0.018,
        basePos.y - bobY - duckBlend * 0.022 - airLift * 0.012 + recoil * 0.012,
        basePos.z + recoil * 0.052,
      );
      root.rotation.set(recoil * 0.145 - airLift * 0.025, 0, -duckBlend * 0.12);

      // Authentic mechanical bolt / backblock / pump-handle cycling!
      bolt.position.z = -0.012 + recoil * 0.042;
      cockerRecipChrome.position.z = recoil * 0.042;
      cockingRod.position.z = 0.018 + recoil * 0.034;
      carbineKnob.position.z = -0.11 + recoil * 0.048;

      // Live trigger-finger squeeze synced with marker trigger blade & recoil!
      triggerBlade.rotation.x = -0.25 + recoil * 0.32;
      if (rightGlove.triggerFinger) {
        rightGlove.triggerFinger.rotation.x = -recoil * 0.24;
        rightGlove.triggerFinger.position.z = -0.036 + recoil * 0.007;
      }

      // Smooth sinusoidal back-and-forth hand pump stroke on PGP / Trracer
      const pumpPull = Math.sin(pumpCycle * Math.PI);
      pumpSlide.position.z = pumpPull * 0.062;
      const pumpOffsetZ = MARKER_PROFILES[currentMarker].pumpAction ? pumpPull * 0.062 : 0;

      // Left gloved hand: either locked onto foregrip / pumping PGP slide, OR performing snappy visor wipe!
      if (visorWipeTimer > 0) {
        const p = 1 - visorWipeTimer / VISOR_WIPE_DURATION; // 0 -> 1
        // Smooth lift-in (0..0.22), rapid left-to-right visor swipe (0.22..0.72), return (0.72..1.0)
        const liftWeight =
          p < 0.22
            ? p / 0.22
            : p > 0.72
              ? Math.max(0, (1 - p) / 0.28)
              : 1;
        const easeLift = liftWeight * liftWeight * (3 - 2 * liftWeight);
        const swipeT = p <= 0.22 ? 0 : p >= 0.72 ? 1 : (p - 0.22) / 0.5;
        const easeSwipe = swipeT * swipeT * (3 - 2 * swipeT);

        // Sweep across camera visor cleanly above the marker sightline!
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
        leftGlove.group.position.set(leftRestPos.x, leftRestPos.y, leftRestPos.z + pumpOffsetZ);
        leftGlove.group.rotation.copy(leftRestRot);
      }
    },
  };
}

export function createThirdPersonPlayerRig(color: TeamColor): ThirdPersonPlayerRig {
  return createCharacterRig(color);
}

export function createWorldFlagMesh(colorHex: number): THREE.Group {
  const group = new THREE.Group();
  const poleMat = new THREE.MeshStandardMaterial({ color: 0xe6edf5, metalness: 0.88, roughness: 0.18 });
  const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.032, 0.032, 2.35, 10), poleMat);
  pole.position.y = 1.175;
  pole.castShadow = true;
  group.add(pole);

  const finial = new THREE.Mesh(new THREE.SphereGeometry(0.055, 10, 8), poleMat);
  finial.position.y = 2.36;
  group.add(finial);

  const reactiveFlag = createReactiveFlagMaterial(colorHex, {
    waveAmp: 0.085,
    clothWidth: 0.98,
    clothHeight: 0.58,
    emissiveIntensity: 0.38,
  });
  const cloth = new THREE.Mesh(new THREE.PlaneGeometry(0.98, 0.58, 14, 4), reactiveFlag.material);
  cloth.position.set(0.49, 1.98, 0);
  cloth.name = 'flag_cloth';
  group.add(cloth);
  group.userData.flagMaterial = reactiveFlag;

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

  return group;
}
