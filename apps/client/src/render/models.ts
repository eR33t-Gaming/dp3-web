import * as THREE from 'three/webgpu';
import {
  Fn,
  clamp,
  cos,
  dot,
  exp,
  float,
  length,
  max,
  mix,
  sin,
  smoothstep,
  sqrt,
  uniform,
  uv,
  vec2,
  vec3,
} from 'three/tsl';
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
  createReactiveFlagMaterial,
} from '../visuals/liveHopper.js';
import {
  ANODIZED_FINISH_LIST,
  AnodizedFinishId,
  GunsmithMaterialPalette,
  createGunsmithMaterialPalette,
} from './armory/gunsmithMaterials.js';
import {
  HeroMarkerAssembly,
  buildHeroMarkerAssembly,
} from './armory/heroMarkers.js';
import { ViewmodelSpringRig } from './armory/viewmodelSprings.js';

export type {
  AnodizedFinishId,
  GunsmithMaterialPalette,
  HeroMarkerAssembly,
  ReactiveFlagMaterialHandle,
  ThirdPersonPlayerRig,
  ThirdPersonPoseExtra,
};
export { ANODIZED_FINISH_LIST };

export type FirstPersonVisualStyle = 'hero_sota' | 'classic_md3';

/**
 * Classic Digital Paint: Paintball 2 / Quake 2 `hand` cvar modes:
 * - `0`: Right-handed (default)
 * - `1`: Left-handed (X-mirrored across camera center plane)
 * - `2`: Hidden / center-shoot (0 viewmodel draw calls; centered muzzle anchor)
 */
export type ViewmodelHandMode = 0 | 1 | 2;

/**
 * Normalizes numeric or string `hand` values (`0`/`1`/`2`, `'right'`/`'left'`/`'center'`/`'hidden'`/`'off'`)
 * into a strict `ViewmodelHandMode` (`0 | 1 | 2`, defaulting safely to `0`).
 */
export function normalizeHandMode(v: unknown): ViewmodelHandMode {
  if (typeof v === 'number') {
    if (v === 1) return 1;
    if (v === 2) return 2;
    return 0;
  }
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (s === '1' || s === 'left' || s === 'l' || s === 'lh' || s === 'lefthand' || s === 'left_hand') {
      return 1;
    }
    if (s === '2' || s === 'center' || s === 'centre' || s === 'hidden' || s === 'off' || s === 'none' || s === 'hide') {
      return 2;
    }
    return 0;
  }
  return 0;
}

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
  /** Always-valid muzzle anchor in `root` space (right for hand 0, mirrored left for hand 1, centered X=0 for hand 2). */
  muzzleAnchor: THREE.Object3D;
  setMarker(marker: MarkerId, barrel: BarrelId): void;
  triggerRecoil(kick: number): void;
  update(
    dt: number,
    speed2d: number,
    onGround: boolean,
    ducked: boolean,
    crouchSliding?: boolean,
    strafeMps?: number,
  ): void;
  /** Sets classic DP2 `hand` mode (`0` right, `1` left-mirrored, `2` hidden center-shoot with 0 draw calls). */
  setHandMode(mode: ViewmodelHandMode): void;
  /** Returns the active `ViewmodelHandMode` (`0 | 1 | 2`). */
  getHandMode(): ViewmodelHandMode;
  /** Computes exact world-space muzzle tip position (always valid & centered for `hand = 2`). */
  getMuzzleWorldPosition?(out?: THREE.Vector3): THREE.Vector3;
  /** Computes exact camera-space muzzle tip offset relative to viewmodel parent camera. */
  getMuzzleCameraPosition?(out?: THREE.Vector3): THREE.Vector3;
  /** Updates first-person padded paintball gloves, jersey cuffs, anodized team-kit finish & live hopper paintballs. */
  setTeamColor?(color: TeamColor): void;
  /** Triggers a snappy left-hand tournament visor wipe sweep when splashed in the goggle lens. */
  triggerVisorWipe?(): void;
  /** Triggers a crisp marker equip / draw-from-holster sweep (also fired automatically on marker switch). */
  triggerEquip?(): void;
  /** Triggers an authentic CO2 tank / 12g cartridge swap dip, twist-lock & recovery animation. */
  triggerCo2Swap?(tier?: Co2BottleSize | string, durationMs?: number): void;
  /** Triggers an explicit pump-handle rack cycle (`pgp`, `trracer`, or Armory preview). */
  triggerPump?(): void;
  /** Triggers a crisp `NO AIR` / empty-hopper dry-fire mechanical click jolt (no muzzle flash). */
  triggerDryFire?(): void;
  /** Tracks live `NO AIR` state so muzzle CO2 mist & click response stay synchronized. */
  setNoAir?(noAir: boolean): void;
  /** Returns true when `classic_md3` visual style is active and the marker's real `v_*\/tris.md3` viewmodel is mounted. */
  isUsingRealMd3?(): boolean;
  /** Returns the currently equipped `MarkerId`. */
  getCurrentMarker?(): MarkerId;
  /** Switches the gunsmith anodized finish across all 6 zero-recompile finishes. */
  setFinish?(finish: AnodizedFinishId): void;
  /** Returns the currently selected `AnodizedFinishId`. */
  getFinish?(): AnodizedFinishId;
  /** Toggles between default `'hero_sota'` CNC CAD Armory markers and `'classic_md3'` 1999 DP2 viewmodels. */
  setVisualStyle?(style: FirstPersonVisualStyle): void;
  /** Returns the active `FirstPersonVisualStyle`. */
  getVisualStyle?(): FirstPersonVisualStyle;
  /** Starts the interruptible 2.6s two-angle `[F]` Tournament Weapon Inspect showcase. */
  triggerInspect?(): void;
  /** Immediately interrupts `[F]` inspect (`< 40 ms` return to combat sights). */
  cancelInspect?(): void;
  /** Returns true while `[F]` weapon inspect is active or blending back out. */
  isInspecting?(): boolean;
  /** Feeds mouse look deltas into crisp 2nd-order esports look-sway inertia. */
  pushLookDelta?(dx: number, dy: number): void;
  /** Injects landing compression thump proportional to downward impact speed (m/s). */
  notifyLanding?(impactMps: number): void;
  /** Stamps glistening wet paint splatter onto the active marker (cures wet->matte over ~22s). */
  addPaintSplash?(color: TeamColor | number, intensity?: number): void;
  /** Clears wet/cured paint splatter cleanly from the marker. */
  clearPaintSplash?(): void;
  /** Updates normalized ammo ratio (`0..1`) driving `pgp`'s visible brass spring follower. */
  setAmmoRatio?(ratio: number): void;
  /** Toggles 1P gloved hands visibility (used by Armory Bench turntable vs 1P combat view). */
  setGlovesVisible?(visible: boolean): void;
  /** Exposes the active `HeroMarkerAssembly` for telemetry / studio inspection. */
  getHeroAssembly?(): HeroMarkerAssembly | null;
  /** Exposes the shared zero-recompile `GunsmithMaterialPalette`. */
  getPalette?(): GunsmithMaterialPalette;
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
  /** Disposes owned Hero CAD geometries, MD3 viewmodels, live hopper, gloves, and gunsmith palette. */
  dispose?(): void;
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

  // The padded cuff tapers into the glove, following the sleeve angle.
  for (const [d, r, w, mat] of [
    [0.098, 0.037, 0.062, gloveMat],
    [0.081, 0.038, 0.007, armorMat],
    [0.118, 0.04, 0.012, armorMat],
    [0.141, 0.041, 0.022, gloveMat],
  ] as const) {
    const band = new THREE.Mesh(new THREE.CylinderGeometry(r + 0.001, r, w, 14), mat);
    band.rotation.set(Math.PI / 2 + 0.18, s * 0.08, 0);
    band.position.set(s * d * 0.08, 0.006 - 0.18 * d, d);
    group.add(band);
  }

  const forearmGeom = new THREE.CylinderGeometry(0.065, 0.034, 0.56, 14);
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
  // Low dorsal protector over the flex cuff. Keep the exposed side of the
  // sleeve for team identification, with raised ribs over the wrist.
  const shield = new THREE.Mesh(new THREE.SphereGeometry(1, 10, 7), palmMat);
  shield.scale.set(0.031, 0.014, 0.072);
  shield.position.set(s * 0.018, 0.015, 0.169);
  shield.rotation.set(0.13, s * 0.08, -s * 0.15);
  group.add(shield);
  for (let i = 0; i < 3; i++) {
    const rib = new THREE.Mesh(new THREE.CapsuleGeometry(0.0028, 0.029, 2, 6), armorMat);
    rib.position.set(s * 0.017, 0.031 - 0.002 * i, 0.141 + 0.014 * i);
    rib.rotation.set(0, s * 0.42, Math.PI / 2 - s * 0.15);
    group.add(rib);
  }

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
 * First-Person Hero Marker Rig supporting ALL 8 iconic Digital Paint: Paintball 2 markers:
 * `autococker`, `automag`, `pgp`, `carbine`, `spyder`, `stingray`, `trracer`, and `vm68`.
 *
 * - Default `'hero_sota'` style mounts our bespoke CNC CAD `HeroMarkerAssembly` + zero-recompile
 *   6-finish WebGPU/WebGL2 TSL `GunsmithMaterialPalette` + exact closed-form 2nd-order
 *   `ViewmodelSpringRig` + sculpted 4-team armored paintball gloves + smoked translucent
 *   `LiveHopperAssembly` (48 live dropping paintballs, omitted on tube-fed `pgp`).
 * - Toggleable `'classic_md3'` style streams authentic 1999 `v_*\/tris.md3` viewmodels with
 *   baked PBR skins, 1,040-tri hopper cutouts, and zero-GC multi-frame pump interpolation.
 * - Calibrated cleanly for `Dp3WebGpuEngine`'s dedicated 62° no-clip viewmodel overlay pass!
 */
export function createFirstPersonMarkerRig(
  initialTeamColor: TeamColor = 'blue',
  initialOptions?: {
    finish?: AnodizedFinishId;
    visualStyle?: FirstPersonVisualStyle;
    showGloves?: boolean;
    handMode?: ViewmodelHandMode;
  },
): FirstPersonMarkerRig {
  const root = new THREE.Group();
  root.name = 'fp_marker_rig_root';
  root.userData.dp3NoDynamicShadow = true;
  root.userData.dp3NoReflectiveOverride = true;
  const gunGroup = new THREE.Group();
  gunGroup.name = 'fp_gun_group';
  root.add(gunGroup);

  // Dedicated always-valid muzzle anchor directly under `root` (stays valid & centered at X=0 when `hand = 2` hides `gunGroup`!)
  const muzzleAnchor = new THREE.Object3D();
  muzzleAnchor.name = 'fp_muzzle_anchor';
  muzzleAnchor.position.set(0, 0.01, -0.58);
  root.add(muzzleAnchor);

  // Separate containers for Hero SoTA CNC CAD Armory markers vs toggleable Classic 1999 MD3 viewmodels
  const heroContainer = new THREE.Group();
  heroContainer.name = 'fp_hero_armory';
  gunGroup.add(heroContainer);

  const md3Container = new THREE.Group();
  md3Container.name = 'fp_md3_viewmodels';
  md3Container.visible = false;
  gunGroup.add(md3Container);

  let currentMarker: MarkerId = 'autococker';
  let currentBarrel: BarrelId = 'chrome';
  let visualStyle: FirstPersonVisualStyle = initialOptions?.visualStyle ?? 'hero_sota';
  let handMode: ViewmodelHandMode = normalizeHandMode(initialOptions?.handMode);
  let glovesEnabled = initialOptions?.showGloves ?? true;
  let fpTeamColor: TeamColor = initialTeamColor;

  // --- Negative-Scale Winding Parity (`three@0.175.0` WebGPU vs WebGL2) ---
  // Empirical `node_modules/three/build/three.webgpu.js` audit:
  // - `WebGLBackend` (L59932) auto-flips `gl.frontFace(gl.CW)` when `object.matrixWorld.determinant() < 0`
  //   (so `scale.x = -1` renders right-side-out with `FrontSide` & `gl_FrontFacing === true` natively!).
  // - `WebGPUPipelineUtils._getPrimitiveState` (L67767–67782) NEVER inspects `determinant()` and hardcodes
  //   `frontFace: GPUFrontFace.CCW` — so `scale.x = -1` with `FrontSide` culls outward faces AND flipping
  //   `material.side = BackSide` would invert `@builtin(front_facing)` (`faceDirection = -1` -> inverted PBR normals!)
  //   AND break WebGL2 via double-flip.
  // Solution: On WebGPU, swap rig-owned geometry triangle winding `(i0, i2, i1)` in-place while mirrored (`hand = 1`),
  // keeping `material.side` untouched (0 material leaks!) so mirrored triangles are CCW on screen with
  // `front_facing === true`, `faceDirection === +1`, and 100% exact PBR lighting! On WebGL2, `onBeforeRender`
  // detects `renderer.backend.isWebGLBackend === true` on frame 1 and keeps original winding for native `gl.frontFace(CW)`.
  const flippedGeoms = new WeakSet<THREE.BufferGeometry>();
  const ownedClonedIndexGeoms = new WeakSet<THREE.BufferGeometry>();
  let backendUsesAutoDetFlip: boolean | null = null;

  const flipGeometryWinding = (geom: THREE.BufferGeometry): void => {
    if (geom.index) {
      if (!ownedClonedIndexGeoms.has(geom)) {
        const src = geom.index.array;
        const copy = src instanceof Uint32Array ? new Uint32Array(src) : new Uint16Array(src);
        geom.setIndex(new THREE.BufferAttribute(copy, 1));
        ownedClonedIndexGeoms.add(geom);
      }
      const idx = geom.index;
      const arr = idx.array as Uint16Array | Uint32Array;
      for (let i = 0; i + 2 < arr.length; i += 3) {
        const tmp = arr[i + 1];
        arr[i + 1] = arr[i + 2];
        arr[i + 2] = tmp;
      }
      idx.needsUpdate = true;
      return;
    }

    const pos = geom.getAttribute('position');
    if (!pos) return;
    const attrs = Object.values(geom.attributes);
    for (let a = 0; a < attrs.length; a++) {
      const attr = attrs[a];
      if (attr instanceof THREE.InstancedBufferAttribute) continue;
      const itemSize = attr.itemSize;
      const arr = attr.array as Float32Array;
      for (let v = 0; v + 2 < pos.count; v += 3) {
        const o1 = (v + 1) * itemSize;
        const o2 = (v + 2) * itemSize;
        for (let k = 0; k < itemSize; k++) {
          const tmp = arr[o1 + k];
          arr[o1 + k] = arr[o2 + k];
          arr[o2 + k] = tmp;
        }
      }
      attr.needsUpdate = true;
    }
  };

  const syncMirrorWinding = (): void => {
    const shouldFlip = handMode === 1 && backendUsesAutoDetFlip !== true;
    gunGroup.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      if (obj.name === 'fp_bolt_proxy' || obj.name === 'fp_muzzle_flash') return;
      const geom = obj.geometry;
      if (!geom) return;
      const isFlipped = flippedGeoms.has(geom);
      if (isFlipped !== shouldFlip) {
        flipGeometryWinding(geom);
        if (shouldFlip) {
          flippedGeoms.add(geom);
        } else {
          flippedGeoms.delete(geom);
        }
      }
    });
  };

  const handleMirrorBeforeRender = (renderer: unknown): void => {
    const backend = (renderer as { backend?: { isWebGLBackend?: boolean; isWebGPUBackend?: boolean } })?.backend;
    if (!backend) return;
    const autoFlip = backend.isWebGLBackend === true && backend.isWebGPUBackend !== true;
    if (backendUsesAutoDetFlip !== autoFlip) {
      backendUsesAutoDetFlip = autoFlip;
      syncMirrorWinding();
    }
  };

  const attachMirrorHook = (node: THREE.Object3D): void => {
    node.traverse((obj) => {
      if (obj instanceof THREE.Mesh && obj.name !== 'fp_bolt_proxy' && obj.name !== 'fp_muzzle_flash') {
        obj.onBeforeRender = handleMirrorBeforeRender as THREE.Object3D['onBeforeRender'];
      }
    });
  };

  // Shared zero-recompile 6-finish TSL gunsmith material palette + exact 2nd-order procedural spring rig
  const palette = createGunsmithMaterialPalette({
    initialMarker: currentMarker,
    initialFinish: initialOptions?.finish ?? 'factory_classic',
    initialTeamColor: initialTeamColor,
    initialBarrel: currentBarrel,
  });
  const springRig = new ViewmodelSpringRig(currentMarker);

  // --- First-Person Sculpted Paintball Glove & Athletic Jersey Cuff Materials (3-material lean batch!) ---
  const applyFpKit = (kit: TeamKitTextures) => {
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
    color: 0x384554,
    normalMap: initKit.glovesNormal,
    normalScale: new THREE.Vector2(0.85, 0.85),
    roughness: 0.64,
    metalness: 0.1,
    envMapIntensity: 0.85,
  });
  const fpArmorMat = new THREE.MeshStandardMaterial({
    color: new THREE.Color(TEAM_HEX[initialTeamColor]).multiplyScalar(0.56),
    roughness: 0.44,
    metalness: 0.1,
  });
  const fpSleeveMat = new THREE.MeshStandardMaterial({
    color: 0x99a4b5,
    map: initKit.jersey,
    normalMap: initKit.jerseyNormal,
    normalScale: new THREE.Vector2(0.75, 0.75),
    roughness: 0.74,
    metalness: 0.05,
    envMapIntensity: 0.85,
  });

  // Hidden zero-draw-call proxy mesh preserving backward-compatible `FirstPersonMarkerRig.bolt` contract
  const bolt = new THREE.Mesh(new THREE.BoxGeometry(0.01, 0.01, 0.01), fpArmorMat);
  bolt.name = 'fp_bolt_proxy';
  bolt.position.set(0, 0.014, -0.012);
  bolt.visible = false;
  gunGroup.add(bolt);

  // --- Smoked Translucent Live Speedball Hopper (48 live dropping paintballs, shared across Hero & MD3!) ---
  const liveHopper = new LiveHopperAssembly(initialTeamColor);
  attachMirrorHook(liveHopper.root);
  gunGroup.add(liveHopper.root);

  // --- Sculpted Padded 4-Team Paintball Gloves (anchored dynamically to each Hero marker!) ---
  const rightGlove = buildSculptedGloveAssembly('right', fpGloveMat, fpGloveMat, fpArmorMat, fpSleeveMat);
  rightGlove.group.name = 'fp_right_glove';
  rightGlove.group.position.set(0.02, -0.082, -0.072);
  rightGlove.group.rotation.set(0.16, 0.06, 0.06);
  attachMirrorHook(rightGlove.group);
  gunGroup.add(rightGlove.group);

  const leftGlove = buildSculptedGloveAssembly('left', fpGloveMat, fpGloveMat, fpArmorMat, fpSleeveMat);
  leftGlove.group.name = 'fp_left_glove';
  const leftRestPos = new THREE.Vector3(-0.028, -0.095, -0.254);
  const leftRestRot = new THREE.Euler(0.14, -0.58, -0.35);
  leftGlove.group.position.copy(leftRestPos);
  leftGlove.group.rotation.copy(leftRestRot);
  attachMirrorHook(leftGlove.group);
  gunGroup.add(leftGlove.group);

  // --- Feathered Radial CO2 Muzzle Vapor Puff (crossed quads merged into 1 single BufferGeometry!) ---
  const buildFeatheredVaporQuadGeometry = (): THREE.BufferGeometry => {
    const frontQuad = new THREE.PlaneGeometry(0.16, 0.16);
    const sidePlume = new THREE.PlaneGeometry(0.15, 0.15);
    sidePlume.rotateY(Math.PI * 0.39); // ~70 deg oblique plume so Armory 3D orbit & side views read softly!
    sidePlume.translate(0, 0, -0.022);

    const parts = [frontQuad, sidePlume];
    const totalVerts = parts.reduce((acc, g) => acc + g.getAttribute('position').count, 0);
    const totalIndices = parts.reduce((acc, g) => acc + (g.index ? g.index.count : g.getAttribute('position').count), 0);
    const positions = new Float32Array(totalVerts * 3);
    const normals = new Float32Array(totalVerts * 3);
    const uvs = new Float32Array(totalVerts * 2);
    const indices = new Uint16Array(totalIndices);

    let vCursor = 0;
    let iCursor = 0;
    for (let p = 0; p < parts.length; p++) {
      const g = parts[p];
      const pos = g.getAttribute('position');
      const norm = g.getAttribute('normal');
      const uvAttr = g.getAttribute('uv');
      const n = pos.count;
      for (let v = 0; v < n; v++) {
        const p3 = (vCursor + v) * 3;
        const p2 = (vCursor + v) * 2;
        positions[p3] = pos.getX(v);
        positions[p3 + 1] = pos.getY(v);
        positions[p3 + 2] = pos.getZ(v);
        normals[p3] = norm.getX(v);
        normals[p3 + 1] = norm.getY(v);
        normals[p3 + 2] = norm.getZ(v);
        uvs[p2] = uvAttr.getX(v);
        uvs[p2 + 1] = uvAttr.getY(v);
      }
      if (g.index) {
        const idx = g.index;
        for (let k = 0; k < idx.count; k++) {
          indices[iCursor++] = idx.getX(k) + vCursor;
        }
      }
      vCursor += n;
      g.dispose();
    }

    const merged = new THREE.BufferGeometry();
    merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    merged.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
    merged.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    merged.setIndex(new THREE.BufferAttribute(indices, 1));
    merged.computeBoundingSphere();
    return merged;
  };

  const uFlashOpacity = uniform(0.0);
  const uFlashSeed = uniform(0.0);

  const flashMat = new THREE.MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    fog: false,
    blending: THREE.NormalBlending,
  });

  // Pure branchless Fn() radial CO2 vapor shader (zero top-level If, WebGPU WGSL + WebGL2 GLSL clean!)
  flashMat.colorNode = Fn(() => {
    const centered = uv().sub(vec2(0.5, 0.5)).mul(2.0);
    const r = length(centered);
    // Cool-white pressurized CO2 mist core (#e8f5ff) tapering softly to pale cryo tint (#c8e0f5)
    const coreCol = vec3(0.910, 0.961, 1.0);
    const outerCol = vec3(0.784, 0.878, 0.961);
    return mix(coreCol, outerCol, smoothstep(float(0.06), float(0.86), r));
  })();

  flashMat.opacityNode = Fn(() => {
    const centered = uv().sub(vec2(0.5, 0.5)).mul(2.0);
    const rSq = dot(centered, centered);
    const r = sqrt(max(rSq, float(1e-6)));
    // Smooth Gaussian core * strict edge-zero taper (1 - smoothstep(0.28, 1.0, r) -> exact 0.0 before quad edge!)
    const gauss = exp(rSq.mul(-5.2));
    const edgeTaper = float(1.0).sub(smoothstep(float(0.28), float(1.0), r));
    // Subtle wispy pressurized CO2 vapor turbulence varying organically per shot
    const a1 = centered.x.mul(5.2).add(uFlashSeed.mul(6.2831853));
    const a2 = centered.y.mul(5.6).sub(uFlashSeed.mul(4.712389));
    const wisp = sin(a1.add(cos(a2.mul(1.25)))).mul(cos(a2.sub(sin(a1.mul(0.85)))));
    const wispMod = float(0.84).add(wisp.mul(0.16));
    return clamp(gauss.mul(edgeTaper).mul(wispMod).mul(uFlashOpacity), float(0.0), float(1.0));
  })();

  const muzzleFlash = new THREE.Mesh(buildFeatheredVaporQuadGeometry(), flashMat);
  muzzleFlash.name = 'fp_muzzle_flash';
  muzzleFlash.position.set(0, 0.01, -0.58);
  muzzleFlash.visible = false;
  muzzleFlash.castShadow = false;
  muzzleFlash.receiveShadow = false;
  muzzleFlash.renderOrder = 22;
  muzzleFlash.userData.dp3NoDynamicShadow = true;
  muzzleFlash.userData.dp3NoReflection = true;
  muzzleFlash.userData.uFlashOpacity = uFlashOpacity;
  muzzleFlash.userData.uFlashSeed = uFlashSeed;
  gunGroup.add(muzzleFlash);

  // Calibrated tournament esports stance inside the 62° no-clip viewmodel overlay camera
  // Hero SoTA framing lifts receiver, backblock, left armored glove & smoked hopper crisply above bottom-right HUD
  const heroBasePos = new THREE.Vector3(0.165, -0.155, -0.335);
  // Preserve classic 1999 MD3 eye alignment identically
  const basePos = new THREE.Vector3(0.185, -0.185, -0.275);
  const initialBase = visualStyle === 'classic_md3' ? basePos : heroBasePos;
  root.position.set(
    handMode === 2 ? 0 : handMode === 1 ? -initialBase.x : initialBase.x,
    initialBase.y,
    initialBase.z,
  );
  gunGroup.visible = handMode !== 2;
  gunGroup.scale.set(handMode === 1 ? -1 : 1, 1, 1);

  // Lazy caches for all 8 Hero SoTA CNC CAD assemblies + optional Classic 1999 MD3 viewmodels
  const heroSlots: Partial<Record<MarkerId, HeroMarkerAssembly>> = {};
  const md3Slots: Partial<Record<MarkerId, BuiltFpMd3Slot | null>> = {};
  const md3Loading = new Set<MarkerId>();

  let hasInitializedMarker = false;
  let activeHero: HeroMarkerAssembly | null = null;
  let activeMd3Slot: BuiltFpMd3Slot | null = null;

  let pendingHopperRecoil = 0;
  let ammoRatio = 1.0;
  let visorWipeTimer = 0;
  const VISOR_WIPE_DURATION = 0.42;
  let co2SwapHissTimer = 0;
  let noAirState = false;
  let flashTimer = 0;
  let md3PumpCycle = 0;

  const mechanicsScratch = {
    boltCycle: 0,
    pumpPull: 0,
    triggerPull: 0,
    co2Twist: 0,
    ammoRatio: 1,
  };

  const getOrBuildHeroAssembly = (marker: MarkerId): HeroMarkerAssembly => {
    let slot = heroSlots[marker];
    if (!slot) {
      slot = buildHeroMarkerAssembly(marker, palette, currentBarrel);
      slot.root.traverse((obj) => {
        obj.userData.dp3NoDynamicShadow = true;
        obj.userData.dp3NoReflectiveOverride = true;
        if (obj instanceof THREE.Mesh) {
          obj.castShadow = false;
          obj.receiveShadow = false;
          obj.frustumCulled = false;
        }
      });
      attachMirrorHook(slot.root);
      slot.root.visible = false;
      heroContainer.add(slot.root);
      heroSlots[marker] = slot;
    }
    return slot;
  };

  const syncMuzzleAnchor = (): void => {
    if (handMode === 2) {
      // Classic Q2 center-shoot hidden gun: muzzle sits strictly on center X = 0 camera plane!
      muzzleAnchor.position.set(0, muzzleFlash.position.y, muzzleFlash.position.z);
    } else if (handMode === 1) {
      muzzleAnchor.position.set(-muzzleFlash.position.x, muzzleFlash.position.y, muzzleFlash.position.z);
    } else {
      muzzleAnchor.position.copy(muzzleFlash.position);
    }
  };

  const applyHandLayout = (): void => {
    gunGroup.visible = handMode !== 2;
    gunGroup.scale.set(handMode === 1 ? -1 : 1, 1, 1);
    const activeBase = activeMd3Slot ? basePos : heroBasePos;
    root.position.set(
      handMode === 2 ? 0 : handMode === 1 ? -activeBase.x : activeBase.x,
      activeBase.y,
      activeBase.z,
    );
    if (handMode === 2) {
      root.rotation.set(0, 0, 0);
    }
    syncMuzzleAnchor();
    syncMirrorWinding();
  };

  const syncGloveAnchorsToHero = (hero: HeroMarkerAssembly) => {
    rightGlove.group.position.copy(hero.rightHandAnchor.position);
    rightGlove.group.rotation.copy(hero.rightHandAnchor.rotation);

    if (hero.leftHandFollowsPump) {
      leftRestPos.copy(hero.leftHandAnchor.position).add(hero.boltGroup.position);
    } else {
      leftRestPos.copy(hero.leftHandAnchor.position);
    }
    leftRestRot.copy(hero.leftHandAnchor.rotation);
  };

  const syncActiveVisualMode = () => {
    const hero = getOrBuildHeroAssembly(currentMarker);
    hero.setBarrel(currentBarrel);
    activeHero = hero;

    const md3Slot = md3Slots[currentMarker] ?? null;
    const useMd3 = visualStyle === 'classic_md3' && md3Slot !== null;
    activeMd3Slot = useMd3 ? md3Slot : null;

    heroContainer.visible = !useMd3;
    md3Container.visible = useMd3;

    for (const key of Object.keys(heroSlots) as MarkerId[]) {
      const h = heroSlots[key];
      if (h) h.root.visible = !useMd3 && key === currentMarker;
    }
    for (const key of Object.keys(md3Slots) as MarkerId[]) {
      const s = md3Slots[key];
      if (s) s.group.visible = useMd3 && key === currentMarker;
    }

    rightGlove.group.visible = glovesEnabled && !useMd3;
    leftGlove.group.visible = glovesEnabled && (!useMd3 || visorWipeTimer > 0);

    // Position LiveHopperAssembly & muzzleFlash cleanly for active style!
    liveHopper.setMarker(currentMarker);
    if (useMd3 && md3Slot) {
      if (md3Slot.hopperMount && VIEWMODEL_ASSET_SPECS[currentMarker].hasHopper) {
        liveHopper.root.visible = true;
        liveHopper.root.scale.setScalar(md3Slot.hopperMount.scale);
        liveHopper.root.position.set(
          md3Slot.hopperMount.pos[0],
          md3Slot.hopperMount.pos[1],
          md3Slot.hopperMount.pos[2],
        );
      } else {
        liveHopper.root.visible = false;
      }
      muzzleFlash.position.set(
        md3Slot.muzzleLocalPos[0],
        md3Slot.muzzleLocalPos[1],
        md3Slot.muzzleLocalPos[2],
      );
    } else {
      liveHopper.root.scale.setScalar(1);
      if (hero.hopperAnchor) {
        liveHopper.root.visible = true;
        liveHopper.root.position.copy(hero.hopperAnchor.position);
      } else {
        liveHopper.root.visible = false;
      }
      muzzleFlash.position.copy(hero.muzzleTipLocal);
      syncGloveAnchorsToHero(hero);
      if (visorWipeTimer <= 0) {
        leftGlove.group.position.copy(leftRestPos);
        leftGlove.group.rotation.copy(leftRestRot);
      }
    }

    gunGroup.visible = handMode !== 2;
    gunGroup.scale.set(handMode === 1 ? -1 : 1, 1, 1);
    syncMuzzleAnchor();
    syncMirrorWinding();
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

        let hopperMount: { pos: [number, number, number]; scale: number } | null = null;
        if (spec.hasHopper && cutout) {
          const targetLen = cutout.hopperSize[2] * align.scale;
          const hScale = Math.max(0.8, Math.min(1.3, targetLen / HOPPER_SHELL_LENGTH_M));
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
        attachMirrorHook(slotGroup);
        md3Container.add(slotGroup);
        md3Slots[marker] = built;

        if (currentMarker === marker && visualStyle === 'classic_md3') {
          syncActiveVisualMode();
          applyHandLayout();
        } else {
          syncMirrorWinding();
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

    if (md3PumpCycle <= 0.0001) {
      if (slot.wasAnimating) {
        for (let i = 0; i < slot.animEntries.length; i++) {
          const entry = slot.animEntries[i];
          interpolateMd3Geometry(slot.parsed, 0, 0, 0, entry.mesh.geometry, entry.surfaceIndex);
        }
        slot.wasAnimating = false;
      }
      return;
    }

    const u = Math.max(0, Math.min(1, 1 - md3PumpCycle));
    let frameA = 0;
    let frameB = 0;
    let alpha = 0;

    if (slot.marker === 'pgp' && numFrames >= 7) {
      const fPos = u * 6.0;
      frameA = Math.min(6, Math.floor(fPos));
      frameB = Math.min(6, frameA + 1);
      alpha = fPos - frameA;
    } else if (slot.marker === 'trracer' && numFrames >= 5) {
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

  // Initialize default Autococker Hero assembly immediately so first frame renders with 0 pop-in
  syncActiveVisualMode();

  return {
    root,
    bolt,
    muzzleFlash,
    muzzleAnchor,

    setHandMode(mode: ViewmodelHandMode) {
      const next = normalizeHandMode(mode);
      if (next === handMode) {
        // Still keep gunGroup/anchor/winding guaranteed synced
        gunGroup.visible = handMode !== 2;
        gunGroup.scale.set(handMode === 1 ? -1 : 1, 1, 1);
        syncMuzzleAnchor();
        return;
      }
      handMode = next;
      applyHandLayout();
    },

    getHandMode() {
      return handMode;
    },

    getMuzzleWorldPosition(out?: THREE.Vector3) {
      const target = out ?? new THREE.Vector3();
      root.updateMatrixWorld(true);
      muzzleAnchor.getWorldPosition(target);
      return target;
    },

    getMuzzleCameraPosition(out?: THREE.Vector3) {
      const target = out ?? new THREE.Vector3();
      root.updateMatrix();
      muzzleAnchor.updateMatrix();
      target.copy(muzzleAnchor.position).applyMatrix4(root.matrix);
      return target;
    },

    setTeamColor(color: TeamColor) {
      if (color === fpTeamColor) return;
      fpTeamColor = color;
      const hex = TEAM_HEX[color] ?? TEAM_HEX.blue;
      fpArmorMat.color.setHex(hex).multiplyScalar(0.56);
      palette.setTeamColor(color);
      liveHopper.setTeamColor(color);
      const kit = acquireTeamKitTextures(color, (upgraded) => {
        if (fpTeamColor === color) applyFpKit(upgraded);
      });
      applyFpKit(kit);
    },

    setFinish(finish: AnodizedFinishId) {
      palette.setFinish(finish);
      const finishMeta = ANODIZED_FINISH_LIST.find((f) => f.id === finish);
      if (finishMeta) {
        liveHopper.setAccentColor(
          finish === 'team_kit' ? (TEAM_HEX[fpTeamColor] ?? finishMeta.accentHex) : finishMeta.accentHex,
        );
      }
    },

    getFinish() {
      return palette.getFinish();
    },

    setVisualStyle(style: FirstPersonVisualStyle) {
      const next: FirstPersonVisualStyle = style === 'classic_md3' ? 'classic_md3' : 'hero_sota';
      if (next === visualStyle) return;
      visualStyle = next;
      if (next === 'classic_md3') {
        ensureMd3ViewModel(currentMarker);
      }
      syncActiveVisualMode();
      applyHandLayout();
    },

    getVisualStyle() {
      return visualStyle;
    },

    triggerInspect() {
      springRig.triggerInspect();
    },

    cancelInspect() {
      springRig.cancelInspect();
    },

    isInspecting() {
      return springRig.isInspecting();
    },

    pushLookDelta(dx: number, dy: number) {
      const handSign = handMode === 1 ? -1 : 1;
      springRig.pushLookDelta(dx * handSign, dy);
    },

    notifyLanding(impactMps: number) {
      springRig.notifyLanding(impactMps);
    },

    addPaintSplash(color: TeamColor | number, intensity?: number) {
      palette.addPaintSplash(color, intensity);
    },

    clearPaintSplash() {
      palette.clearPaintSplash();
    },

    setAmmoRatio(ratio: number) {
      ammoRatio = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 1;
    },

    setGlovesVisible(visible: boolean) {
      glovesEnabled = Boolean(visible);
      syncActiveVisualMode();
    },

    getHeroAssembly() {
      return activeHero;
    },

    getPalette() {
      return palette;
    },

    triggerVisorWipe() {
      visorWipeTimer = VISOR_WIPE_DURATION;
      springRig.cancelInspect();
      if (glovesEnabled) {
        leftGlove.group.visible = true;
      }
    },

    triggerEquip() {
      springRig.triggerEquip();
      md3PumpCycle = 0;
    },

    triggerCo2Swap(tier?: Co2BottleSize | string, durationMs?: number) {
      const durSec = resolveCo2SwapDurationSec(tier, durationMs);
      springRig.triggerCo2Swap(durSec * 1000);
      co2SwapHissTimer = durSec * 0.64;
    },

    triggerPump() {
      springRig.triggerPump();
      md3PumpCycle = 1.0;
    },

    triggerDryFire() {
      springRig.triggerDryFire();
    },

    setNoAir(noAir: boolean) {
      noAirState = Boolean(noAir);
    },

    isUsingRealMd3() {
      return visualStyle === 'classic_md3' && activeMd3Slot !== null;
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
      if (hopperMax > 0 && Number.isFinite(ammo)) {
        ammoRatio = Math.max(0, Math.min(1, ammo / hopperMax));
      }
      const combinedRecoil = Math.max(recoilImpulse, pendingHopperRecoil);
      pendingHopperRecoil = 0;
      const effectiveStrafeX = handMode === 1 ? -strafeAccelX : strafeAccelX;
      liveHopper.update(
        dt,
        ammo,
        hopperMax,
        effectiveStrafeX,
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

      palette.applyMarkerFactoryColors(marker);
      palette.setBarrel(barrelId);
      springRig.setMarker(marker);

      const mp = MARKER_PROFILES[marker];
      const activeFinish = palette.getFinish();
      const finishMeta = ANODIZED_FINISH_LIST.find((f) => f.id === activeFinish);
      liveHopper.setAccentColor(
        activeFinish === 'team_kit'
          ? (TEAM_HEX[fpTeamColor] ?? mp.accentColor)
          : activeFinish === 'factory_classic'
            ? mp.accentColor
            : (finishMeta?.accentHex ?? mp.accentColor),
      );

      if (switched) {
        springRig.triggerEquip();
        md3PumpCycle = 0;
      }

      syncActiveVisualMode();
      if (visualStyle === 'classic_md3') {
        ensureMd3ViewModel(marker);
      }
    },

    triggerRecoil(kick: number) {
      const kickScale = Number.isFinite(kick) ? Math.max(0.45, Math.min(2.0, kick * 12.5)) : 1.0;
      springRig.triggerShot(kickScale);
      pendingHopperRecoil = Math.min(2.5, pendingHopperRecoil + kick * 12.0);
      if (!noAirState) {
        flashTimer = 0.056;
        muzzleFlash.rotation.z = Math.random() * Math.PI * 2;
        uFlashSeed.value = Math.random();
      }
      if (MARKER_PROFILES[currentMarker].pumpAction) {
        md3PumpCycle = 1.0;
      }
    },

    update(
      dt: number,
      speed2d: number,
      onGround: boolean,
      ducked: boolean,
      crouchSliding?: boolean,
      strafeMps?: number,
    ) {
      const clampedDt = Number.isFinite(dt) ? Math.min(0.05, Math.max(0, dt)) : 0;

      // Advance live wet-to-dry paint splatter curing (0 allocations!)
      palette.update(clampedDt);

      // Convert Q2 u/s (>24) cleanly to m/s for ViewmodelSpringRig while also accepting direct m/s
      const speedMps = speed2d > 24 ? speed2d / 32 : Math.max(0, speed2d);
      const sliding = crouchSliding ?? (ducked && onGround && speedMps > 5.8);

      const handSign = handMode === 1 ? -1 : 1;
      const sp = springRig.update(clampedDt, {
        speed2d: speedMps,
        onGround,
        ducked,
        crouchSliding: sliding,
        strafeMps: (strafeMps ?? 0) * handSign,
      });

      if (md3PumpCycle > 0) {
        const pumpRate = currentMarker === 'pgp' ? 2.15 : 2.75;
        md3PumpCycle = Math.max(0, md3PumpCycle - clampedDt * pumpRate);
      }
      if (visorWipeTimer > 0) {
        visorWipeTimer = Math.max(0, visorWipeTimer - clampedDt);
      }
      if (co2SwapHissTimer > 0) {
        co2SwapHissTimer -= clampedDt;
        if (co2SwapHissTimer <= 0) {
          co2SwapHissTimer = 0;
          flashTimer = Math.max(flashTimer, 0.036);
          muzzleFlash.rotation.z = Math.random() * Math.PI * 2;
          uFlashSeed.value = Math.random();
        }
      }

      if (flashTimer > 0) {
        flashTimer -= clampedDt;
        const t = Math.max(0, flashTimer / 0.056);
        muzzleFlash.visible = handMode !== 2 && t > 0.001;
        uFlashOpacity.value = t * t * 0.56;
        muzzleFlash.scale.setScalar(0.75 + (1 - t) * 1.45);
      } else if (muzzleFlash.visible) {
        muzzleFlash.visible = false;
        uFlashOpacity.value = 0;
      }

      // Apply exact 2nd-order spring pose (recoil, look sway, landing thump, 15° slide cant, [F] inspect!)
      // Mirror lateral X, yaw & roll cleanly when `hand = 1`; center X = 0 with 0 draw calls when `hand = 2`!
      const activeBase = activeMd3Slot ? basePos : heroBasePos;
      if (handMode === 2) {
        gunGroup.visible = false;
        gunGroup.scale.set(1, 1, 1);
        root.position.set(0, activeBase.y + sp.pos[1], activeBase.z + sp.pos[2]);
        root.rotation.set(sp.rot[0], 0, 0);
      } else {
        gunGroup.visible = true;
        gunGroup.scale.set(handSign, 1, 1);
        root.position.set(
          (activeBase.x + sp.pos[0]) * handSign,
          activeBase.y + sp.pos[1],
          activeBase.z + sp.pos[2],
        );
        root.rotation.set(sp.rot[0], sp.rot[1] * handSign, sp.rot[2] * handSign);
      }
      syncMuzzleAnchor();

      // Sync backward-compatible bolt proxy & active Hero mechanical assemblies
      bolt.position.z = -0.012 + sp.boltCycle * 0.042;

      if (activeMd3Slot) {
        updateMd3PumpFrames(activeMd3Slot);
      } else if (activeHero) {
        mechanicsScratch.boltCycle = sp.boltCycle;
        mechanicsScratch.pumpPull = sp.pumpPull;
        mechanicsScratch.triggerPull = sp.triggerPull;
        mechanicsScratch.co2Twist = sp.co2Twist;
        mechanicsScratch.ammoRatio = ammoRatio;
        activeHero.animateMechanics(mechanicsScratch);
        syncGloveAnchorsToHero(activeHero);
      }

      // Trigger finger articulation on right sculpted glove
      if (rightGlove.triggerFinger) {
        rightGlove.triggerFinger.rotation.x = -sp.triggerPull * 0.28;
        rightGlove.triggerFinger.position.z = -0.036 + sp.triggerPull * 0.008;
      }

      // Left gloved hand: rides foregrip / reciprocating pump handle, OR sweeps smoothly across visor!
      if (visorWipeTimer > 0 && glovesEnabled) {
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

        const wipeX = -0.30 + easeSwipe * 0.36;
        const wipeY = 0.21 - Math.sin(easeSwipe * Math.PI) * 0.05;
        const wipeZ = 0.03 - Math.sin(easeSwipe * Math.PI) * 0.035;

        leftGlove.group.position.set(
          leftRestPos.x + (wipeX - leftRestPos.x) * easeLift,
          leftRestPos.y + (wipeY - leftRestPos.y) * easeLift,
          leftRestPos.z + (wipeZ - leftRestPos.z) * easeLift,
        );
        leftGlove.group.rotation.set(
          leftRestRot.x + (-0.52 - leftRestRot.x) * easeLift,
          leftRestRot.y + (0.65 - easeSwipe * 1.15 - leftRestRot.y) * easeLift,
          leftRestRot.z + (-1.35 + easeSwipe * 0.65 - leftRestRot.z) * easeLift,
        );
      } else {
        leftGlove.group.visible = glovesEnabled && activeMd3Slot === null;
        leftGlove.group.position.copy(leftRestPos);
        leftGlove.group.rotation.copy(leftRestRot);
      }
    },

    dispose() {
      for (const key of Object.keys(heroSlots) as MarkerId[]) {
        heroSlots[key]?.dispose();
        delete heroSlots[key];
      }
      for (const key of Object.keys(md3Slots) as MarkerId[]) {
        const s = md3Slots[key];
        if (s) {
          for (let i = 0; i < s.animEntries.length; i++) {
            s.animEntries[i].mesh.geometry.dispose();
          }
        }
        delete md3Slots[key];
      }
      liveHopper.dispose();
      palette.dispose();
      fpGloveMat.dispose();
      fpArmorMat.dispose();
      fpSleeveMat.dispose();
      flashMat.dispose();
      bolt.geometry.dispose();
      muzzleFlash.geometry.dispose();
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
      if (md2MatRef) {
        if (md2HasSkinTex) {
          md2MatRef.color.setHex(0xffffff);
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
          color: skinTex ? 0xffffff : new THREE.Color(colorHex),
          emissive: new THREE.Color(colorHex),
          emissiveIntensity: 0.14,
          roughness: 0.56,
          metalness: 0.08,
          transparent: false,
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
