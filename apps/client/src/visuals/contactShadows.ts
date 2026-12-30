import * as THREE from 'three/webgpu';
import { Fn, attribute, positionLocal, texture, uv, vec3 } from 'three/tsl';
import type { Vec3 } from '@dp3/bsp';
import { Q2_TO_M } from '../render/bspMesh.js';

// ============================================================================
// Wave 10 — 1-Draw-Call Soft Contact Shadows (`ContactShadowPool`)
//
// Zero-GC, dual WebGPU + WebGL2 instanced floor contact shadows for players,
// bots, flags, and pickups:
// - Strictly 1 `THREE.Mesh` + `THREE.InstancedBufferGeometry` draw call when
//   active (0 draw calls & 0 GPU uploads when idle; zero UBO array limits).
// - Procedural 64x64 Gaussian radial DataTexture (`flipY = false`, exact 0.0
//   border alpha -> zero square cutout edges, 100% headless-safe).
// - Strictly 4 vertex attributes (`position`, `uv`, `aShadowPose`, `aShadowAlpha`
//   <= 8 WebGPU cap) -> 20 bytes/shadow vs 68 bytes/shadow for full mat4 pools.
// ============================================================================

export const DEFAULT_CONTACT_SHADOW_CAPACITY = 64;
export const MIN_CONTACT_SHADOW_CAPACITY = 1;
export const MAX_CONTACT_SHADOW_CAPACITY = 256;
export const CONTACT_SHADOW_TEXTURE_SIZE = 64;
export const CONTACT_SHADOW_FLOOR_OFFSET_M = 0.014;
export const CONTACT_SHADOW_BASE_OPACITY = 0.56;
export const CONTACT_SHADOW_MAX_HEIGHT_M = 3.2;
export const CONTACT_SHADOW_MIN_VISIBLE_ALPHA = 0.01;

export interface ContactShadowAttenuation {
  opacity: number;
  effectiveRadius: number;
  visible: boolean;
}

export interface ContactShadowPoolOptions {
  /** Maximum simultaneous shadows in the pool, clamped to `[1, 256]` (default `64`). */
  capacity?: number;
  /** Optional parent `Object3D` / `Scene` to mount `mesh` onto automatically. */
  parent?: THREE.Object3D | null;
  /** Base floor-contact opacity at height 0m (clamped `[0.05, 1.0]`, default `0.56`). */
  baseOpacity?: number;
  /** Vertical lift above floor in meters to avoid z-fighting (default `0.014`). */
  floorOffsetM?: number;
  /** Maximum height above floor in meters before shadow culls to `0` (default `3.2`). */
  maxHeightM?: number;
}

function clamp(v: number, lo: number, hi: number): number {
  if (Number.isNaN(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstepAscending(edge0: number, edge1: number, x: number): number {
  const span = edge1 - edge0;
  if (span <= 0) return x >= edge1 ? 1 : 0;
  const t = clamp((x - edge0) / span, 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * Generates a procedural `64x64` soft Gaussian radial contact-shadow `DataTexture`
 * (`RGBAFormat`, `UnsignedByteType`, `LinearFilter`, `flipY = false`, `generateMipmaps = false`).
 *
 * Uses a smooth radial Gaussian multiplied by a strict ascending-edge taper
 * (`1 - smoothstep(0.45, 0.96, r)`) so the entire 1px perimeter hits exact `0` alpha —
 * guaranteeing zero square quad cutout edges on both WebGPU and WebGL2.
 */
export function createContactShadowTexture(
  size: number = CONTACT_SHADOW_TEXTURE_SIZE,
): THREE.DataTexture {
  const dim = Number.isFinite(size)
    ? Math.max(8, Math.min(256, Math.round(size)))
    : CONTACT_SHADOW_TEXTURE_SIZE;
  const data = new Uint8Array(dim * dim * 4);

  for (let y = 0; y < dim; y++) {
    const v = ((y + 0.5) / dim) * 2 - 1;
    for (let x = 0; x < dim; x++) {
      const u = ((x + 0.5) / dim) * 2 - 1;
      const r = Math.hypot(u, v);

      let alpha = 0;
      if (r < 0.96) {
        const gaussian = Math.exp(-r * r * 3.15);
        const edgeTaper = 1 - smoothstepAscending(0.45, 0.96, r);
        alpha = clamp(gaussian * edgeTaper, 0, 1);
      }

      const idx = (y * dim + x) * 4;
      data[idx] = 255;
      data[idx + 1] = 255;
      data[idx + 2] = 255;
      data[idx + 3] = Math.round(alpha * 255);
    }
  }

  const tex = new THREE.DataTexture(data, dim, dim, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.flipY = false;
  tex.generateMipmaps = false;
  tex.colorSpace = THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Pure height-attenuation helper for contact shadows:
 * - Smoothly decays opacity via `baseOpacity * exp(-h * 0.95) * (1 - smoothstep(fadeStart, maxHeight, h))`
 *   and culls strictly to `0` above `maxHeightM` (`3.2m`).
 * - Gently expands soft shadow radius (`radiusM * (1 + clamp(h, 0, 2.5) * 0.28)`) as an actor
 *   jumps so the shadow softens and detaches naturally from feet.
 * Pass optional `out` struct for zero-allocation hot-loop usage.
 */
export function computeContactShadowAttenuation(
  heightAboveFloorM: number,
  radiusM: number,
  opacityScale = 1.0,
  out: ContactShadowAttenuation = { opacity: 0, effectiveRadius: 0, visible: false },
  baseOpacity: number = CONTACT_SHADOW_BASE_OPACITY,
  maxHeightM: number = CONTACT_SHADOW_MAX_HEIGHT_M,
): ContactShadowAttenuation {
  if (
    !Number.isFinite(heightAboveFloorM) ||
    !Number.isFinite(radiusM) ||
    radiusM <= 0 ||
    !Number.isFinite(baseOpacity) ||
    baseOpacity <= 0 ||
    !Number.isFinite(maxHeightM) ||
    maxHeightM <= 0
  ) {
    out.opacity = 0;
    out.effectiveRadius = 0;
    out.visible = false;
    return out;
  }

  const safeScale = Number.isFinite(opacityScale) ? clamp(opacityScale, 0, 2.0) : 1.0;
  const height = heightAboveFloorM > 0 ? heightAboveFloorM : 0;
  const expandH = height < 2.5 ? height : 2.5;
  const effectiveRadius = radiusM * (1 + expandH * 0.28);

  if (safeScale <= 0 || height >= maxHeightM) {
    out.opacity = 0;
    out.effectiveRadius = effectiveRadius;
    out.visible = false;
    return out;
  }

  const fadeStart = maxHeightM * 0.5;
  const heightFade = 1 - smoothstepAscending(fadeStart, maxHeightM, height);
  const opacity = clamp(baseOpacity * safeScale * Math.exp(-height * 0.95) * heightFade, 0, 1);

  out.opacity = opacity;
  out.effectiveRadius = effectiveRadius;
  out.visible = opacity >= CONTACT_SHADOW_MIN_VISIBLE_ALPHA && effectiveRadius > 1e-4;
  return out;
}

function isObject3DLike(v: unknown): v is THREE.Object3D {
  return typeof v === 'object' && v !== null && (v as THREE.Object3D).isObject3D === true;
}

/**
 * Zero-GC, 1-draw-call soft radial contact shadow pool (`THREE.Mesh` + `THREE.InstancedBufferGeometry`).
 * Starts hidden (`visible = false`, `geometry.instanceCount = 0` -> 0 draw calls when idle).
 */
export class ContactShadowPool {
  readonly mesh: THREE.Mesh;
  readonly geometry: THREE.InstancedBufferGeometry;
  readonly material: THREE.MeshBasicNodeMaterial;
  readonly texture: THREE.DataTexture;

  private readonly capacity: number;
  private readonly baseOpacity: number;
  private readonly floorOffsetM: number;
  private readonly maxHeightM: number;
  private readonly poseArray: Float32Array;
  private readonly poseAttr: THREE.InstancedBufferAttribute;
  private readonly alphaArray: Float32Array;
  private readonly alphaAttr: THREE.InstancedBufferAttribute;
  private readonly tmpAtten: ContactShadowAttenuation = {
    opacity: 0,
    effectiveRadius: 0,
    visible: false,
  };

  private activeCount = 0;
  private disposed = false;

  constructor(parentOrOpts?: THREE.Object3D | ContactShadowPoolOptions | null) {
    const opts: ContactShadowPoolOptions = isObject3DLike(parentOrOpts)
      ? { parent: parentOrOpts }
      : (parentOrOpts ?? {});

    const rawCap = opts.capacity ?? DEFAULT_CONTACT_SHADOW_CAPACITY;
    this.capacity = Number.isFinite(rawCap)
      ? Math.max(MIN_CONTACT_SHADOW_CAPACITY, Math.min(MAX_CONTACT_SHADOW_CAPACITY, Math.floor(rawCap)))
      : DEFAULT_CONTACT_SHADOW_CAPACITY;
    this.baseOpacity = Number.isFinite(opts.baseOpacity)
      ? clamp(opts.baseOpacity!, 0.05, 1.0)
      : CONTACT_SHADOW_BASE_OPACITY;
    this.floorOffsetM = Number.isFinite(opts.floorOffsetM)
      ? clamp(opts.floorOffsetM!, 0.001, 0.2)
      : CONTACT_SHADOW_FLOOR_OFFSET_M;
    this.maxHeightM = Number.isFinite(opts.maxHeightM)
      ? Math.max(0.25, opts.maxHeightM!)
      : CONTACT_SHADOW_MAX_HEIGHT_M;

    // Flat horizontal unit-radius XZ quad copied into InstancedBufferGeometry (4 attrs total <= 8)
    const baseQuad = new THREE.PlaneGeometry(2, 2);
    baseQuad.rotateX(-Math.PI / 2);

    const geometry = new THREE.InstancedBufferGeometry();
    const baseIndex = baseQuad.getIndex();
    if (baseIndex) {
      geometry.setIndex(baseIndex.clone());
    }
    geometry.setAttribute('position', baseQuad.getAttribute('position').clone());
    geometry.setAttribute('uv', baseQuad.getAttribute('uv').clone());
    baseQuad.dispose();

    this.poseArray = new Float32Array(this.capacity * 4);
    this.poseAttr = new THREE.InstancedBufferAttribute(this.poseArray, 4);
    this.poseAttr.setUsage(THREE.DynamicDrawUsage);

    this.alphaArray = new Float32Array(this.capacity);
    this.alphaAttr = new THREE.InstancedBufferAttribute(this.alphaArray, 1);
    this.alphaAttr.setUsage(THREE.DynamicDrawUsage);

    geometry.setAttribute('aShadowPose', this.poseAttr);
    geometry.setAttribute('aShadowAlpha', this.alphaAttr);
    geometry.instanceCount = 0;
    this.geometry = geometry;

    this.texture = createContactShadowTexture(CONTACT_SHADOW_TEXTURE_SIZE);

    // Branchless dual-backend (WebGPU WGSL + WebGL2 GLSL) soft contact shadow material
    const material = new THREE.MeshBasicNodeMaterial({
      transparent: true,
      depthWrite: false,
      depthTest: true,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -2,
      side: THREE.FrontSide,
    });
    material.positionNode = Fn(() => {
      const pose = attribute('aShadowPose', 'vec4');
      return vec3(
        positionLocal.x.mul(pose.w).add(pose.x),
        positionLocal.y.add(pose.y),
        positionLocal.z.mul(pose.w).add(pose.z),
      );
    })();
    material.colorNode = vec3(0.03, 0.04, 0.06);
    material.opacityNode = texture(this.texture, uv()).a.mul(attribute('aShadowAlpha', 'float'));
    this.material = material;

    const mesh = new THREE.Mesh(this.geometry, this.material);
    mesh.visible = false;
    mesh.name = 'dp3_contact_shadows';
    mesh.frustumCulled = false;
    mesh.renderOrder = 1;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    mesh.userData.dp3NoReflection = true;
    mesh.userData.dp3NoDynamicShadow = true;
    mesh.userData.dp3NoReflectiveOverride = true;
    this.mesh = mesh;

    if (opts.parent) {
      opts.parent.add(this.mesh);
    }
  }

  /** Begins a new frame's shadow collection (0 allocations, 0 GPU uploads). */
  beginFrame(): void {
    this.activeCount = 0;
  }

  /**
   * Appends a single soft contact shadow in Three.js meters (zero heap allocations).
   * Writes `(x, y + floorOffsetM, z, effectiveRadius)` directly into `aShadowPose`
   * and attenuated opacity into `aShadowAlpha` (20 bytes/shadow).
   * Returns `false` if pool is full/disposed, inputs are non-finite, or attenuated opacity < 0.01.
   */
  pushShadow(
    x: number,
    y: number,
    z: number,
    radiusM: number,
    heightAboveFloorM: number,
    opacityScale = 1.0,
  ): boolean {
    if (this.disposed || this.activeCount >= this.capacity) {
      return false;
    }
    if (
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      !Number.isFinite(z) ||
      !Number.isFinite(radiusM) ||
      !Number.isFinite(heightAboveFloorM) ||
      radiusM <= 0
    ) {
      return false;
    }

    const atten = computeContactShadowAttenuation(
      heightAboveFloorM,
      radiusM,
      opacityScale,
      this.tmpAtten,
      this.baseOpacity,
      this.maxHeightM,
    );
    if (!atten.visible) {
      return false;
    }

    const idx = this.activeCount;
    const o = idx << 2;
    this.poseArray[o] = x;
    this.poseArray[o + 1] = y + this.floorOffsetM;
    this.poseArray[o + 2] = z;
    this.poseArray[o + 3] = atten.effectiveRadius;
    this.alphaArray[idx] = atten.opacity;
    this.activeCount = idx + 1;
    return true;
  }

  /**
   * Convenience Quake 2 coordinate wrapper converting `[qx, qy, floorZQ2]` -> Three.js meters
   * with `heightAboveFloorM = max(0, (originQ2[2] - floorZQ2) * Q2_TO_M)` (zero allocations).
   */
  pushShadowQ2(
    originQ2: Vec3,
    floorZQ2: number,
    radiusM: number,
    opacityScale = 1.0,
  ): boolean {
    if (!originQ2 || !Number.isFinite(floorZQ2)) {
      return false;
    }
    const qx = originQ2[0];
    const qy = originQ2[1];
    const qz = originQ2[2];
    if (!Number.isFinite(qx) || !Number.isFinite(qy) || !Number.isFinite(qz)) {
      return false;
    }
    const heightM = Math.max(0, (qz - floorZQ2) * Q2_TO_M);
    return this.pushShadow(
      qx * Q2_TO_M,
      floorZQ2 * Q2_TO_M,
      -qy * Q2_TO_M,
      radiusM,
      heightM,
      opacityScale,
    );
  }

  /**
   * Commits collected frame shadows to the GPU.
   * Sets `geometry.instanceCount = activeCount`, `mesh.visible = activeCount > 0`, and flags
   * partial GPU buffer uploads ONLY when `activeCount > 0` (`0` uploads & `0` draw calls idle!).
   */
  endFrame(): void {
    if (this.disposed) {
      this.geometry.instanceCount = 0;
      this.mesh.visible = false;
      return;
    }

    this.geometry.instanceCount = this.activeCount;
    this.mesh.visible = this.activeCount > 0;
    if (this.activeCount > 0) {
      this.poseAttr.clearUpdateRanges();
      this.poseAttr.addUpdateRange(0, this.activeCount * 4);
      this.poseAttr.needsUpdate = true;

      this.alphaAttr.clearUpdateRanges();
      this.alphaAttr.addUpdateRange(0, this.activeCount);
      this.alphaAttr.needsUpdate = true;
    }
  }

  /** Clears all active contact shadows immediately (`0` draw calls). */
  clear(): void {
    this.activeCount = 0;
    this.geometry.instanceCount = 0;
    this.mesh.visible = false;
  }

  getActiveCount(): number {
    return this.activeCount;
  }

  getCapacity(): number {
    return this.capacity;
  }

  /** Returns `0` when idle/empty/disposed, `1` when active shadows are visible. */
  getActiveDrawCallCount(): number {
    return !this.disposed && this.mesh.visible && this.activeCount > 0 ? 1 : 0;
  }

  /** Returns the total number of geometry vertex attributes (guaranteed `4 <= 8`). */
  getVertexAttributeCount(): number {
    return Object.keys(this.geometry.attributes).length;
  }

  /** Idempotently detaches from parent and disposes geometry, material, and DataTexture. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.activeCount = 0;
    this.geometry.instanceCount = 0;
    this.mesh.visible = false;
    this.mesh.removeFromParent();
    this.geometry.dispose();
    this.material.dispose();
    this.texture.dispose();
  }
}
