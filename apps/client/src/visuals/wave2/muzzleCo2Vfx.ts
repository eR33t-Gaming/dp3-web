import * as THREE from 'three/webgpu';
import {
  Fn,
  If,
  attribute,
  cameraWorldMatrix,
  clamp,
  cos,
  dot,
  exp,
  float,
  floor,
  fract,
  length,
  max,
  mix,
  normalize,
  positionLocal,
  positionView,
  sin,
  smoothstep,
  sqrt,
  uniform,
  uv,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import type { ShaderNodeObject } from 'three/tsl';
import type { Vec3 } from '@dp3/bsp';

/** 32 Quake 2 units = 1 meter (matches `bspMesh.ts`). */
const Q2_TO_M = 1 / 32;

/** Maximum concurrent preallocated CO2 muzzle vapor puffs (zero `InstancedMesh` UBO overhead!). */
export const MAX_CO2_PUFFS = 96;

/** Per-preset puff counts emitted per marker shot (`raw` 1 -> `esports` 2 -> `ultra` 3). */
export const CO2_PUFFS_PER_SHOT_RAW = 1;
export const CO2_PUFFS_PER_SHOT_ESPORTS = 2;
export const CO2_PUFFS_PER_SHOT_ULTRA = 3;

export type Co2VfxPreset = 'esports' | 'ultra' | 'raw';

export interface Co2BurstOptions {
  /** True for the local player's first-person barrel tip (tighter, crosshair-safe opacity/radius). */
  isLocal?: boolean;
  /** Rapid-fire CO2 valve chill intensity in `[0, 1]` (subtly boosts cryo vapor density & ice-blue tint). */
  rapidHeat?: number;
  /** Remaining CO2 cartridge/tank charge (`0..100` percent or `0..1` normalized ratio). */
  co2Percent?: number;
  /** Optional explicit puff count override for special bursts (e.g. burst/pump vent). */
  countOverride?: number;
  /** Optional world-space puff scale multiplier (default `1.0`). */
  scale?: number;
}

export interface Co2VfxOptions {
  /** Maximum pooled puffs (default `96`, clamped `16..256`). */
  maxPuffs?: number;
  /** Initial quality preset (default `'esports'`). */
  initialPreset?: Co2VfxPreset;
}

export interface Co2VfxStats {
  preset: Co2VfxPreset;
  activePuffs: number;
  maxPuffs: number;
  puffsPerShot: number;
  totalShotsEmitted: number;
  visible: boolean;
  drawCalls: number;
}

export interface Co2VaporStrength {
  /** Opacity/density multiplier based on rapid-fire chill & CO2 charge. */
  densityScale: number;
  /** Ice-blue cryo tint weight in `[0, 1]`. */
  cryoTint: number;
  /** Lifetime scale multiplier keeping puffs crisp (`~95..130ms`). */
  lifetimeScale: number;
}

// ============================================================================
// PURE CPU HELPERS (ZERO DOM/WEBGPU DEPENDENCY — FULLY UNIT-TESTABLE!)
// ============================================================================

function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

/**
 * Computes cold pneumatic CO2 vapor density, icy-blue chill tint, and lifetime scaling
 * from `rapidHeat` (`[0, 1]`) and `co2Percent` (`0..100` or `0..1`).
 */
export function computeCo2VaporStrength(
  rapidHeat = 0,
  co2Percent = 100,
): Co2VaporStrength {
  const heat = Number.isFinite(rapidHeat) ? clamp01(rapidHeat) : 0;
  let charge = 1.0;
  if (Number.isFinite(co2Percent)) {
    charge = co2Percent > 1.0 ? clamp01(co2Percent * 0.01) : clamp01(co2Percent);
  }
  // Low tank pressure produces wispy thin puffs; full/chilled rapid-fire vents crisp cold mist
  const chargeFactor = 0.35 + 0.65 * Math.sqrt(charge);
  const densityScale = chargeFactor * (0.88 + 0.38 * heat);
  const cryoTint = clamp01(0.24 + 0.56 * heat + 0.12 * charge);
  const lifetimeScale = 0.92 + 0.24 * heat;
  return { densityScale, cryoTint, lifetimeScale };
}

function toInstancedQuadGeometry(): THREE.InstancedBufferGeometry {
  const base = new THREE.PlaneGeometry(2, 2);
  const geom = new THREE.InstancedBufferGeometry();
  const idx = base.getIndex();
  if (idx) geom.setIndex(idx);
  for (const name of Object.keys(base.attributes)) {
    geom.setAttribute(name, base.attributes[name]);
  }
  base.dispose();
  geom.instanceCount = 0;
  return geom;
}

// ============================================================================
// TSL PROCEDURAL VAPOR NOISE (PURE WGSL, ZERO TEXTURE LOOKUPS!)
// ============================================================================

const co2Hash2D = Fn((rawInputs: { readonly [key: string]: unknown }) => {
  const p = (rawInputs as { p: ShaderNodeObject<THREE.Node> }).p;
  return fract(sin(dot(p, vec2(127.1, 311.7))).mul(43758.5453123));
});

const co2Noise2D = Fn((rawInputs: { readonly [key: string]: unknown }) => {
  const p = (rawInputs as { p: ShaderNodeObject<THREE.Node> }).p;
  const i = floor(p).toVar();
  const f = fract(p).toVar();
  const u = f.mul(f).mul(vec2(3.0, 3.0).sub(f.mul(2.0))).toVar();

  const a = co2Hash2D({ p: i });
  const b = co2Hash2D({ p: i.add(vec2(1.0, 0.0)) });
  const c = co2Hash2D({ p: i.add(vec2(0.0, 1.0)) });
  const d = co2Hash2D({ p: i.add(vec2(1.0, 1.0)) });

  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
});

// ============================================================================
// MUZZLE CO2 VFX SYSTEM (ZERO `InstancedMesh`, ZERO IDLE GPU COST!)
// ============================================================================

/**
 * Iconic DP2 Cold Pneumatic CO2 Barrel Gas Puff VFX System:
 * - Renders up to `96` active cold CO2 barrel puffs in **ONE zero-UBO `InstancedBufferGeometry` draw call**
 *   (`ZERO InstancedMesh`!).
 * - Strictly **`0.00ms` GPU cost** when idle (`mesh.visible = false`, `instanceCount = 0`, 0 buffer uploads).
 * - Crisp `~95–130ms` expanding & radially fanning cold white/pale-ice-blue pneumatic vapor bursts that
 *   clear immediately so 180Hz combat sightlines stay 100% unobstructed.
 * - Zero per-frame heap allocations; compact swap-remove active pool with tight `addUpdateRange(0, active * 4)`.
 */
export class MuzzleCo2VfxSystem {
  readonly group: THREE.Group;
  readonly mesh: THREE.Mesh;
  readonly geometry: THREE.InstancedBufferGeometry;
  readonly material: THREE.MeshBasicNodeMaterial;
  readonly maxPuffs: number;

  // Compact Structure-of-Arrays (SoA) live simulation state (zero per-frame GC!)
  private readonly px: Float32Array;
  private readonly py: Float32Array;
  private readonly pz: Float32Array;
  private readonly vx: Float32Array;
  private readonly vy: Float32Array;
  private readonly vz: Float32Array;
  private readonly age: Float32Array;
  private readonly life: Float32Array;
  private readonly startRadius: Float32Array;
  private readonly endRadius: Float32Array;
  private readonly rot: Float32Array;
  private readonly rotSpeed: Float32Array;
  private readonly seed: Float32Array;
  private readonly peakAlpha: Float32Array;
  private readonly cryoTint: Float32Array;
  private readonly drag: Float32Array;

  // Preallocated GPU instance buffers
  private readonly posSizeArray: Float32Array;
  private readonly metaArray: Float32Array;
  private readonly colorAlphaArray: Float32Array;
  private readonly posSizeAttr: THREE.InstancedBufferAttribute;
  private readonly metaAttr: THREE.InstancedBufferAttribute;
  private readonly colorAlphaAttr: THREE.InstancedBufferAttribute;

  // Live preset uniform (0 = raw, 1 = esports, 2 = ultra — zero shader recompiles!)
  private readonly uQuality = uniform(1.0);

  // Reusable scratch basis vectors (zero allocations in emitShot / emitShotQ2!)
  private readonly _origin = new THREE.Vector3();
  private readonly _dir = new THREE.Vector3();
  private readonly _right = new THREE.Vector3();
  private readonly _up = new THREE.Vector3();
  private readonly _worldUp = new THREE.Vector3(0, 1, 0);
  private readonly _altUp = new THREE.Vector3(1, 0, 0);

  private preset: Co2VfxPreset;
  private activeCount = 0;
  private totalShotsEmitted = 0;
  private rngState = 0x4d595df4;
  private dirtyGpu = false;
  private disposed = false;

  constructor(options: Co2VfxOptions = {}) {
    this.maxPuffs = Math.max(16, Math.min(256, Math.round(options.maxPuffs ?? MAX_CO2_PUFFS)));
    this.preset = options.initialPreset ?? 'esports';

    const n = this.maxPuffs;
    this.px = new Float32Array(n);
    this.py = new Float32Array(n);
    this.pz = new Float32Array(n);
    this.vx = new Float32Array(n);
    this.vy = new Float32Array(n);
    this.vz = new Float32Array(n);
    this.age = new Float32Array(n);
    this.life = new Float32Array(n);
    this.startRadius = new Float32Array(n);
    this.endRadius = new Float32Array(n);
    this.rot = new Float32Array(n);
    this.rotSpeed = new Float32Array(n);
    this.seed = new Float32Array(n);
    this.peakAlpha = new Float32Array(n);
    this.cryoTint = new Float32Array(n);
    this.drag = new Float32Array(n);

    this.posSizeArray = new Float32Array(n * 4);
    this.metaArray = new Float32Array(n * 4);
    this.colorAlphaArray = new Float32Array(n * 4);

    this.posSizeAttr = new THREE.InstancedBufferAttribute(this.posSizeArray, 4);
    this.posSizeAttr.setUsage(THREE.DynamicDrawUsage);
    this.metaAttr = new THREE.InstancedBufferAttribute(this.metaArray, 4);
    this.metaAttr.setUsage(THREE.DynamicDrawUsage);
    this.colorAlphaAttr = new THREE.InstancedBufferAttribute(this.colorAlphaArray, 4);
    this.colorAlphaAttr.setUsage(THREE.DynamicDrawUsage);

    this.geometry = toInstancedQuadGeometry();
    this.geometry.setAttribute('aCo2PosSize', this.posSizeAttr);
    this.geometry.setAttribute('aCo2Meta', this.metaAttr);
    this.geometry.setAttribute('aCo2ColorAlpha', this.colorAlphaAttr);

    this.material = this.buildCo2Material();

    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.name = 'dp3_muzzle_co2_puffs';
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
    this.mesh.visible = false;
    this.mesh.renderOrder = 21;
    this.mesh.userData.dp3NoDynamicShadow = true;
    this.mesh.userData.dp3NoReflection = true;

    this.group = new THREE.Group();
    this.group.name = 'dp3_muzzle_co2_vfx';
    this.group.userData.dp3NoDynamicShadow = true;
    this.group.userData.dp3NoReflection = true;
    this.group.add(this.mesh);

    this.setPreset(this.preset);
  }

  private buildCo2Material(): THREE.MeshBasicNodeMaterial {
    const mat = new THREE.MeshBasicNodeMaterial({
      transparent: true,
      depthWrite: false,
      depthTest: true,
      side: THREE.DoubleSide,
      fog: true,
    });

    const uQuality = this.uQuality;

    // 1. Camera-facing rotated billboard quad expansion (strictly inside `Fn()`)
    mat.positionNode = Fn(() => {
      const posSize = attribute('aCo2PosSize', 'vec4');
      const meta = attribute('aCo2Meta', 'vec4');

      const rot = meta.y;
      const c = cos(rot);
      const s = sin(rot);
      const lx = positionLocal.x.mul(c).sub(positionLocal.y.mul(s));
      const ly = positionLocal.x.mul(s).add(positionLocal.y.mul(c));

      const camRight = normalize(cameraWorldMatrix.mul(vec4(1.0, 0.0, 0.0, 0.0)).xyz);
      const camUp = normalize(cameraWorldMatrix.mul(vec4(0.0, 1.0, 0.0, 0.0)).xyz);

      return posSize.xyz
        .add(camRight.mul(lx.mul(posSize.w)))
        .add(camUp.mul(ly.mul(posSize.w)));
    })();

    // 2. Cold pneumatic CO2 vapor fragment evaluation (ALL built-ins materialized BEFORE any `If`!)
    const evaluateCo2Rgba = Fn(() => {
      const fragUv = uv().toVar();
      const meta = attribute('aCo2Meta', 'vec4').toVar(); // (ageFrac, rot, seed, cryoTint)
      const colAlpha = attribute('aCo2ColorAlpha', 'vec4').toVar();
      const camDist = length(positionView).toVar();

      const centered = fragUv.sub(vec2(0.5, 0.5)).mul(2.0).toVar();
      const rSq = dot(centered, centered).toVar();
      const r = sqrt(max(rSq, float(1e-5))).toVar();

      const ageFrac = meta.x;
      const seed = meta.z;
      const cryo = meta.w;

      const vaporMask = float(0.0).toVar();
      const vaporRgb = colAlpha.xyz.toVar();

      // Strict Gaussian + edge-zero radial envelope (1 - smoothstep(0.26, 0.96, r) hits EXACT 0.0
      // well inside the billboard quad border — zero hard circle/quad clipping across ALL presets!)
      const gaussCore = exp(rSq.mul(-4.6)).toVar();
      const edgeTaper = float(1.0).sub(smoothstep(float(0.26), float(0.96), r)).toVar();

      If(uQuality.lessThan(0.5), () => {
        // RAW (360Hz): ultra-lean feathered Gaussian puff (~8 ALU, zero noise octaves, zero hard rim)
        vaporMask.assign(gaussCore.mul(edgeTaper));
      }).Else(() => {
        // ESPORTS & ULTRA: swirling wispy pneumatic vapor breakup strictly bounded by edgeTaper
        const p1 = fragUv.mul(3.4).add(vec2(seed, seed.mul(0.61))).add(vec2(ageFrac.mul(0.65), ageFrac.mul(-0.5)));
        const n1 = co2Noise2D({ p: p1 }).toVar();
        const wisp = n1.toVar();

        If(uQuality.greaterThan(1.5), () => {
          // ULTRA: 2nd fine cryo-mist octave for crisp cold-gas curls
          const p2 = fragUv.mul(7.2).add(vec2(n1.mul(1.2), seed.mul(1.13))).sub(vec2(ageFrac.mul(1.1), ageFrac.mul(0.8)));
          const n2 = co2Noise2D({ p: p2 });
          wisp.assign(n1.mul(0.62).add(n2.mul(0.38)));
        });

        // Radial billow eroded gently outward as gas expands & dissipates (`ageFrac -> 1`),
        // unconditionally multiplied by `edgeTaper` so noise troughs NEVER expose a straight quad edge!
        const radialWarp = r.add(wisp.sub(0.5).mul(0.38)).add(ageFrac.mul(0.18));
        const softDisc = float(1.0).sub(smoothstep(float(0.06), float(0.94), radialWarp));
        const wispBody = softDisc.mul(mix(float(0.74), float(1.18), wisp)).add(gaussCore.mul(0.32).mul(float(1.0).sub(ageFrac)));
        vaporMask.assign(clamp(wispBody.mul(edgeTaper), float(0.0), float(1.0)));

        If(uQuality.greaterThan(1.5), () => {
          // ULTRA: subtle pale-ice-blue cryo scatter rim cleanly inside edgeTaper
          const rimRing = smoothstep(float(0.24), float(0.68), r).mul(edgeTaper);
          const iceRim = vec3(0.74, 0.91, 1.0).mul(rimRing.mul(cryo).mul(0.28));
          vaporRgb.assign(vaporRgb.add(iceRim));
        });
      });

      // Keep local near-camera clip plane completely smooth & zero-popping
      const nearFade = smoothstep(float(0.08), float(0.28), camDist);
      const finalAlpha = clamp(vaporMask.mul(colAlpha.w).mul(nearFade), float(0.0), float(0.78));

      return vec4(vaporRgb, finalAlpha);
    });

    const co2Rgba = evaluateCo2Rgba().toVar();
    mat.colorNode = co2Rgba.rgb;
    mat.opacityNode = co2Rgba.a;

    return mat;
  }

  /** Fast deterministic PRNG in `[0, 1)` (zero `Math.random()` variance or GC). */
  private nextRand(): number {
    let x = this.rngState | 0;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.rngState = x;
    return (x >>> 0) / 4294967296;
  }

  private getPuffsPerShotForPreset(preset: Co2VfxPreset): number {
    if (preset === 'raw') return CO2_PUFFS_PER_SHOT_RAW;
    if (preset === 'ultra') return CO2_PUFFS_PER_SHOT_ULTRA;
    return CO2_PUFFS_PER_SHOT_ESPORTS;
  }

  private allocateSlot(): number {
    if (this.activeCount < this.maxPuffs) {
      return this.activeCount++;
    }
    // Pool saturated: recycle the oldest puff (highest normalized age)
    let oldestIdx = 0;
    let oldestFrac = -1;
    for (let i = 0; i < this.maxPuffs; i++) {
      const f = this.age[i] / Math.max(1e-4, this.life[i]);
      if (f > oldestFrac) {
        oldestFrac = f;
        oldestIdx = i;
      }
    }
    return oldestIdx;
  }

  private swapRemoveSlot(idx: number): void {
    const last = this.activeCount - 1;
    if (idx !== last) {
      this.px[idx] = this.px[last];
      this.py[idx] = this.py[last];
      this.pz[idx] = this.pz[last];
      this.vx[idx] = this.vx[last];
      this.vy[idx] = this.vy[last];
      this.vz[idx] = this.vz[last];
      this.age[idx] = this.age[last];
      this.life[idx] = this.life[last];
      this.startRadius[idx] = this.startRadius[last];
      this.endRadius[idx] = this.endRadius[last];
      this.rot[idx] = this.rot[last];
      this.rotSpeed[idx] = this.rotSpeed[last];
      this.seed[idx] = this.seed[last];
      this.peakAlpha[idx] = this.peakAlpha[last];
      this.cryoTint[idx] = this.cryoTint[last];
      this.drag[idx] = this.drag[last];
    }
    this.activeCount = last;
  }

  private syncGpuBuffers(): void {
    const count = this.activeCount;
    if (count <= 0) {
      this.geometry.instanceCount = 0;
      this.mesh.visible = false;
      this.dirtyGpu = false;
      return;
    }

    for (let i = 0; i < count; i++) {
      const lifeSec = Math.max(0.02, this.life[i]);
      const t = clamp01(this.age[i] / lifeSec);

      // Rapid pneumatic gas expansion early, tapering off as drag arrests velocity
      const expandT = Math.pow(t, 0.48);
      const radius = this.startRadius[i] + (this.endRadius[i] - this.startRadius[i]) * expandT;

      // Crisp 14% fade-in -> swift exponential clear so 180Hz tracking sightlines stay spotless!
      const fadeIn = t < 0.14 ? t / 0.14 : 1.0;
      const fadeOut = Math.pow(1.0 - t, 1.45);
      const alpha = clamp01(this.peakAlpha[i] * fadeIn * fadeOut);

      // Cold compressed white blending subtly into glacial ice-blue with cryo chill
      const cryo = this.cryoTint[i];
      const r = 0.94 - cryo * 0.14;
      const g = 0.97 - cryo * 0.04;
      const b = 1.0;

      const o4 = i * 4;
      this.posSizeArray[o4] = this.px[i];
      this.posSizeArray[o4 + 1] = this.py[i];
      this.posSizeArray[o4 + 2] = this.pz[i];
      this.posSizeArray[o4 + 3] = radius;

      this.metaArray[o4] = t;
      this.metaArray[o4 + 1] = this.rot[i];
      this.metaArray[o4 + 2] = this.seed[i];
      this.metaArray[o4 + 3] = cryo;

      this.colorAlphaArray[o4] = r;
      this.colorAlphaArray[o4 + 1] = g;
      this.colorAlphaArray[o4 + 2] = b;
      this.colorAlphaArray[o4 + 3] = alpha;
    }

    const uploadFloats = count * 4;
    this.posSizeAttr.clearUpdateRanges();
    this.posSizeAttr.addUpdateRange(0, uploadFloats);
    this.posSizeAttr.needsUpdate = true;

    this.metaAttr.clearUpdateRanges();
    this.metaAttr.addUpdateRange(0, uploadFloats);
    this.metaAttr.needsUpdate = true;

    this.colorAlphaAttr.clearUpdateRanges();
    this.colorAlphaAttr.addUpdateRange(0, uploadFloats);
    this.colorAlphaAttr.needsUpdate = true;

    this.geometry.instanceCount = count;
    this.mesh.visible = true;
    this.dirtyGpu = false;
  }

  /**
   * Switches CO2 vapor preset with ZERO shader recompiles and ZERO buffer reallocations:
   * - `'raw'`: `1` ultra-lean puff/shot.
   * - `'esports'`: `2` crisp swirling puffs/shot.
   * - `'ultra'`: `3` wispy cryo-mist puffs/shot with subtle pale-ice-blue scatter rim.
   */
  setPreset(preset: Co2VfxPreset): void {
    this.preset = preset;
    this.uQuality.value = preset === 'raw' ? 0.0 : preset === 'ultra' ? 2.0 : 1.0;
  }

  /**
   * Emits a cold pneumatic CO2 barrel burst in Three.js Y-up world coordinates (meters).
   */
  emitShot(
    originThree: THREE.Vector3 | readonly [number, number, number],
    dirThree: THREE.Vector3 | readonly [number, number, number],
    options: Co2BurstOptions = {},
  ): void {
    if (this.disposed) return;

    if (Array.isArray(originThree)) {
      this._origin.set(originThree[0], originThree[1], originThree[2]);
    } else {
      const o = originThree as THREE.Vector3;
      this._origin.set(o.x, o.y, o.z);
    }

    if (Array.isArray(dirThree)) {
      this._dir.set(dirThree[0], dirThree[1], dirThree[2]);
    } else {
      const d = dirThree as THREE.Vector3;
      this._dir.set(d.x, d.y, d.z);
    }
    if (this._dir.lengthSq() < 1e-8) {
      this._dir.set(0, 0, -1);
    } else {
      this._dir.normalize();
    }

    // Orthonormal barrel-tip basis for radial port venting
    const refUp = Math.abs(this._dir.y) > 0.96 ? this._altUp : this._worldUp;
    this._right.crossVectors(this._dir, refUp).normalize();
    this._up.crossVectors(this._right, this._dir).normalize();

    const isLocal = Boolean(options.isLocal);
    const scale = Math.max(0.25, Math.min(3.0, options.scale ?? 1.0));
    const vapor = computeCo2VaporStrength(options.rapidHeat ?? 0, options.co2Percent ?? 100);
    const puffCount = Math.max(
      1,
      Math.min(6, Math.round(options.countOverride ?? this.getPuffsPerShotForPreset(this.preset))),
    );

    const baseAngle = this.nextRand() * Math.PI * 2;
    this.totalShotsEmitted++;

    for (let i = 0; i < puffCount; i++) {
      const slot = this.allocateSlot();

      // Primary jet vents forward; secondary/tertiary puffs fan radially like barrel porting!
      const isLeadJet = i === 0;
      const fanAngle = baseAngle + (i * Math.PI * 2) / Math.max(1, puffCount) + (this.nextRand() - 0.5) * 0.55;
      const cosA = Math.cos(fanAngle);
      const sinA = Math.sin(fanAngle);

      const fwdOffset = (isLeadJet ? 0.055 : 0.025 + this.nextRand() * 0.04) * scale;
      const radOffset = (isLeadJet ? 0.006 : 0.018 + this.nextRand() * 0.018) * scale;

      this.px[slot] =
        this._origin.x +
        this._dir.x * fwdOffset +
        (this._right.x * cosA + this._up.x * sinA) * radOffset;
      this.py[slot] =
        this._origin.y +
        this._dir.y * fwdOffset +
        (this._right.y * cosA + this._up.y * sinA) * radOffset;
      this.pz[slot] =
        this._origin.z +
        this._dir.z * fwdOffset +
        (this._right.z * cosA + this._up.z * sinA) * radOffset;

      const fwdSpeed = (isLeadJet ? 3.2 + this.nextRand() * 1.1 : 1.6 + this.nextRand() * 0.9) * scale;
      const radSpeed = (isLeadJet ? 0.45 + this.nextRand() * 0.35 : 1.25 + this.nextRand() * 0.75) * scale;

      this.vx[slot] =
        this._dir.x * fwdSpeed + (this._right.x * cosA + this._up.x * sinA) * radSpeed;
      this.vy[slot] =
        this._dir.y * fwdSpeed + (this._right.y * cosA + this._up.y * sinA) * radSpeed + 0.22;
      this.vz[slot] =
        this._dir.z * fwdSpeed + (this._right.z * cosA + this._up.z * sinA) * radSpeed;

      // Crisp ~95..130ms lifetime so combat sightlines stay crystal clear!
      const baseLifeSec = (isLeadJet ? 0.095 : 0.105) + this.nextRand() * 0.022;
      this.age[slot] = 0;
      this.life[slot] = Math.min(0.145, baseLifeSec * vapor.lifetimeScale);

      const localScale = isLocal ? 0.78 : 1.0;
      this.startRadius[slot] = (0.038 + this.nextRand() * 0.016) * scale * localScale;
      this.endRadius[slot] =
        ((isLeadJet ? 0.165 : 0.195) + this.nextRand() * 0.055) * scale * localScale;

      this.rot[slot] = this.nextRand() * Math.PI * 2;
      this.rotSpeed[slot] = (this.nextRand() > 0.5 ? 1 : -1) * (2.4 + this.nextRand() * 2.8);
      this.seed[slot] = this.nextRand() * 64.0;

      // Keep local FP crosshair crystal clear while staying unmistakably punchy
      const baseOpacity = (isLocal ? 0.36 : 0.48) * (isLeadJet ? 1.0 : 0.84);
      this.peakAlpha[slot] = Math.min(0.68, baseOpacity * vapor.densityScale);
      this.cryoTint[slot] = vapor.cryoTint;
      this.drag[slot] = 10.5 + this.nextRand() * 4.5;
    }

    this.dirtyGpu = true;
    this.syncGpuBuffers();
  }

  /**
   * Emits a cold pneumatic CO2 barrel burst directly from Quake 2 Z-up coordinates (`Q2_TO_M = 1/32`).
   */
  emitShotQ2(
    originQ2: Vec3,
    dirQ2: Vec3,
    options: Co2BurstOptions = {},
  ): void {
    this._origin.set(originQ2[0] * Q2_TO_M, originQ2[2] * Q2_TO_M, -originQ2[1] * Q2_TO_M);
    this._dir.set(dirQ2[0], dirQ2[2], -dirQ2[1]);
    this.emitShot(this._origin, this._dir, options);
  }

  /**
   * Advances active CO2 barrel puffs with aerodynamic drag & auto-hides to `0.00ms` once expired!
   */
  update(dtSec: number): void {
    if (this.disposed) return;

    if (this.activeCount === 0) {
      if (this.mesh.visible) {
        this.mesh.visible = false;
        this.geometry.instanceCount = 0;
      }
      return;
    }

    const dt = Number.isFinite(dtSec) && dtSec > 0 ? Math.min(dtSec, 0.1) : 0;
    if (dt === 0 && !this.dirtyGpu) return;

    let i = 0;
    while (i < this.activeCount) {
      const nextAge = this.age[i] + dt;
      if (nextAge >= this.life[i]) {
        this.swapRemoveSlot(i);
        continue;
      }
      this.age[i] = nextAge;

      // Exponential aerodynamic drag arrests gas burst smoothly a short distance past the barrel tip
      const damp = Math.exp(-this.drag[i] * dt);
      this.vx[i] *= damp;
      this.vy[i] = this.vy[i] * damp + 0.35 * dt; // subtle buoyant rise
      this.vz[i] *= damp;

      this.px[i] += this.vx[i] * dt;
      this.py[i] += this.vy[i] * dt;
      this.pz[i] += this.vz[i] * dt;
      this.rot[i] += this.rotSpeed[i] * dt;
      i++;
    }

    this.syncGpuBuffers();
  }

  /** Clears all active CO2 puffs immediately (`0.00ms` idle state — call on round reset / map switch). */
  clear(): void {
    this.activeCount = 0;
    this.dirtyGpu = false;
    this.geometry.instanceCount = 0;
    this.mesh.visible = false;
  }

  /** Returns live telemetry for HUD diagnostics and automated tests. */
  getStats(): Co2VfxStats {
    return {
      preset: this.preset,
      activePuffs: this.activeCount,
      maxPuffs: this.maxPuffs,
      puffsPerShot: this.getPuffsPerShotForPreset(this.preset),
      totalShotsEmitted: this.totalShotsEmitted,
      visible: this.mesh.visible,
      drawCalls: this.mesh.visible && this.activeCount > 0 ? 1 : 0,
    };
  }

  /** Permanently releases geometry & material GPU resources on teardown. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clear();
    this.group.remove(this.mesh);
    this.geometry.dispose();
    this.material.dispose();
  }
}
