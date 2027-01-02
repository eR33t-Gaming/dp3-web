import * as THREE from 'three/webgpu';
import {
  Fn,
  abs,
  attribute,
  clamp,
  cos,
  dot,
  float,
  fract,
  length,
  max,
  min,
  mix,
  normalView,
  normalize,
  positionLocal,
  positionViewDirection,
  pow,
  sin,
  smoothstep,
  sqrt,
  time,
  transformNormalToView,
  uniform,
  uv,
  vec2,
  vec3,
} from 'three/tsl';
import { TeamColor } from '@dp3/bsp';
import { BARREL_PROFILES, BarrelId, MarkerId } from '@dp3/sim';
import { TEAM_HEX } from '../render/paintVfx.js';

// ============================================================================
// 1. SMOKED TRANSLUCENT HOPPER WITH 48 LIVE DROPPING PAINTBALLS
// ============================================================================

export const LIVE_HOPPER_BALL_COUNT = 48;
export const LIVE_HOPPER_FEEDNECK_COUNT = 4;

/** Hopper ellipsoid center & cavity radii aligned identically to `models.ts` `hopperGroup`. */
export const HOPPER_SHELL_CENTER = { x: 0.062, y: 0.106, z: -0.115 } as const;
export const HOPPER_SHELL_SCALE = { x: 0.86, y: 0.8, z: 1.56 } as const;
export const HOPPER_SHELL_RADIUS = 0.068;

/** Semi-axes of the internal usable cavity (inset from polycarbonate shell wall). */
const CAVITY_RX = 0.0445;
const CAVITY_RY = 0.0405;
const CAVITY_RZ = 0.0885;
const BALL_BASE_RADIUS = 0.0114;

export interface HopperBallSlot {
  /** Local rest position inside `LiveHopperAssembly.root`. */
  x: number;
  y: number;
  z: number;
  /** Normalized vertical layer [0 = lowest feedneck, 1 = top crown]. */
  layerNorm: number;
  /** True for the 4 balls queued inside the angled feedneck tube. */
  inFeedneck: boolean;
  /** Deterministic per-ball phase & specular sheen seed. */
  seed: number;
}

export interface HopperSloshState {
  offsetX: number;
  offsetY: number;
  offsetZ: number;
  velX: number;
  velY: number;
  velZ: number;
  rattleEnergy: number;
  feedDropPulse: number;
}

export function createHopperSloshState(): HopperSloshState {
  return {
    offsetX: 0,
    offsetY: 0,
    offsetZ: 0,
    velX: 0,
    velY: 0,
    velZ: 0,
    rattleEnergy: 0,
    feedDropPulse: 0,
  };
}

/**
 * Pure deterministic mapping from live `(ammo, hopperMax)` to active visible paintball count
 * inside the smoked hopper (`0..48`).
 */
export function computeVisibleHopperBalls(
  ammo: number,
  hopperMax: number,
  maxBalls: number = LIVE_HOPPER_BALL_COUNT,
): number {
  if (!Number.isFinite(ammo) || ammo <= 0 || maxBalls <= 0) return 0;
  const safeMax = Number.isFinite(hopperMax) && hopperMax > 0 ? hopperMax : 200;
  const ratio = Math.min(1, Math.max(0, ammo / safeMax));
  return Math.min(maxBalls, Math.max(0, Math.ceil(ratio * maxBalls)));
}

/**
 * Steps the 2nd-order underdamped rattle/slosh spring driven by strafe acceleration,
 * vertical jump/landing acceleration, and marker shot recoil impulses.
 * Clamped unconditionally for zero instability at any monitor refresh rate (60Hz-360Hz).
 */
export function stepHopperSloshSpring(
  state: HopperSloshState,
  dt: number,
  strafeAccelX: number,
  verticalAccelY: number,
  recoilImpulse: number,
  fillRatio: number,
): void {
  const safeDt = Number.isFinite(dt) ? Math.min(0.05, Math.max(0, dt)) : 0;
  if (safeDt <= 0) return;

  const safeStrafe = Number.isFinite(strafeAccelX) ? Math.max(-35, Math.min(35, strafeAccelX)) : 0;
  const safeVert = Number.isFinite(verticalAccelY) ? Math.max(-40, Math.min(40, verticalAccelY)) : 0;
  const safeRecoil = Number.isFinite(recoilImpulse) ? Math.max(0, Math.min(4, recoilImpulse)) : 0;
  const clampedFill = Number.isFinite(fillRatio) ? Math.max(0, Math.min(1, fillRatio)) : 1;

  // Half-empty hoppers have more free headroom to rattle than brim-full tightly packed ones!
  const headroom = 0.28 + (1 - clampedFill) * 0.72;

  // Inject inertial reaction (opposite acceleration) + crisp recoil kick backward/downward
  const forceX = -safeStrafe * 0.0022 * headroom;
  const forceY = -safeVert * 0.0019 * headroom - safeRecoil * 0.095;
  const forceZ = safeRecoil * 0.14 * headroom;

  // Semi-implicit Euler 2nd-order spring (natural freq ~21 rad/s, damping ratio ~0.36)
  const k = 440;
  const c = 15.2;

  const ax = -k * state.offsetX - c * state.velX + forceX * 26;
  const ay = -k * state.offsetY - c * state.velY + forceY * 26;
  const az = -k * state.offsetZ - c * state.velZ + forceZ * 26;

  state.velX += ax * safeDt;
  state.velY += ay * safeDt;
  state.velZ += az * safeDt;

  // Clamp peak velocities & offsets strictly inside cavity safety margins
  const maxVel = 0.65;
  state.velX = Math.max(-maxVel, Math.min(maxVel, state.velX));
  state.velY = Math.max(-maxVel, Math.min(maxVel, state.velY));
  state.velZ = Math.max(-maxVel, Math.min(maxVel, state.velZ));

  state.offsetX = Math.max(-0.013, Math.min(0.013, state.offsetX + state.velX * safeDt));
  state.offsetY = Math.max(-0.012, Math.min(0.012, state.offsetY + state.velY * safeDt));
  state.offsetZ = Math.max(-0.018, Math.min(0.018, state.offsetZ + state.velZ * safeDt));

  // Rattle vibration energy & feed-drop impulse decay smoothly
  const impulseMag =
    safeRecoil * 1.4 +
    Math.min(1.0, (Math.abs(safeStrafe) + Math.abs(safeVert)) * 0.032) * headroom;
  state.rattleEnergy = Math.min(1.0, Math.max(state.rattleEnergy * Math.exp(-safeDt * 9.5), impulseMag));
  state.feedDropPulse = Math.min(1.0, Math.max(state.feedDropPulse * Math.exp(-safeDt * 14.0), safeRecoil * 0.85));
}

/**
 * Generates deterministic 3D close-packed paintball slots inside the angled feedneck (bottom 4)
 * and contoured hopper ellipsoid cavity (remaining 44), sorted strictly bottom-to-top so draining
 * ammo visibly empties upper layers down toward the breech!
 */
export function generateHopperBallLayout(count: number = LIVE_HOPPER_BALL_COUNT): HopperBallSlot[] {
  const slots: HopperBallSlot[] = [];
  const feedCount = Math.min(LIVE_HOPPER_FEEDNECK_COUNT, count);

  // Feedneck runs along rotation.z = -0.44 rad centered at (0.032, 0.056, -0.150)
  // Start inside the opaque smoked feedneck throat (never protruding detached below shell!)
  const sinTilt = Math.sin(0.44);
  const cosTilt = Math.cos(0.44);
  for (let i = 0; i < feedCount; i++) {
    const along = -0.006 + i * 0.017;
    const zCurve = -0.148 + i * 0.004;
    slots.push({
      x: 0.032 + sinTilt * along,
      y: 0.056 + cosTilt * along,
      z: zCurve + (i % 2 === 0 ? -0.001 : 0.001),
      layerNorm: i * 0.03,
      inFeedneck: true,
      seed: ((i * 0.6180339887) % 1),
    });
  }

  // Generate HCP-inspired staggered 3D candidate points inside hopper ellipsoid
  const cavityCandidates: { x: number; y: number; z: number; sortKey: number }[] = [];
  const dx = 0.0212;
  const dy = 0.0182;
  const dz = 0.0218;

  for (let iy = -2; iy <= 2; iy++) {
    const ly = iy * dy;
    const rowOffX = (iy & 1) !== 0 ? dx * 0.5 : 0;
    const rowOffZ = (iy & 1) !== 0 ? dz * 0.35 : 0;
    for (let iz = -4; iz <= 4; iz++) {
      const lz = iz * dz + rowOffZ;
      const colOffX = (iz & 1) !== 0 ? dx * 0.5 : 0;
      for (let ix = -2; ix <= 2; ix++) {
        const lx = ix * dx + rowOffX + colOffX - dx * 0.25;
        // Ellipsoid inclusion test with small inset margin for ball radius
        const nx = lx / CAVITY_RX;
        const ny = ly / CAVITY_RY;
        const nz = lz / CAVITY_RZ;
        const r2 = nx * nx + ny * ny + nz * nz;
        if (r2 <= 0.92) {
          // Deterministic micro-jitter so packing looks organic, never stiffly crystalline
          const h1 = Math.sin(ix * 12.9898 + iy * 78.233 + iz * 37.719) * 43758.5453;
          const h2 = Math.sin(ix * 39.346 + iy * 11.135 + iz * 83.155) * 24634.6345;
          const h3 = Math.sin(ix * 73.156 + iy * 52.235 + iz * 19.721) * 19283.7465;
          const jx = (h1 - Math.floor(h1) - 0.5) * 0.0042;
          const jy = (h2 - Math.floor(h2) - 0.5) * 0.0034;
          const jz = (h3 - Math.floor(h3) - 0.5) * 0.0048;

          const wx = HOPPER_SHELL_CENTER.x + lx + jx;
          const wy = HOPPER_SHELL_CENTER.y + ly + jy;
          const wz = HOPPER_SHELL_CENTER.z + lz + jz;

          // Sort primarily by height (Y), secondarily distance from feedneck throat (bottom-front drains last)
          const throatDist = Math.hypot(wx - 0.044, wz - -0.155);
          cavityCandidates.push({
            x: wx,
            y: wy,
            z: wz,
            sortKey: wy * 10.0 + throatDist * 0.45,
          });
        }
      }
    }
  }

  cavityCandidates.sort((a, b) => a.sortKey - b.sortKey);

  const cavityNeeded = Math.max(0, count - feedCount);
  const picked: typeof cavityCandidates = [];
  const minDistSq = (BALL_BASE_RADIUS * 1.56) ** 2;

  for (let i = 0; i < cavityCandidates.length && picked.length < cavityNeeded; i++) {
    const c = cavityCandidates[i];
    let overlaps = false;
    for (let j = 0; j < picked.length; j++) {
      const p = picked[j];
      const ddx = c.x - p.x;
      const ddy = c.y - p.y;
      const ddz = c.z - p.z;
      if (ddx * ddx + ddy * ddy + ddz * ddz < minDistSq) {
        overlaps = true;
        break;
      }
    }
    if (!overlaps) picked.push(c);
  }

  // Fallback fill if spacing rejected too many candidates
  for (let i = 0; i < cavityCandidates.length && picked.length < cavityNeeded; i++) {
    const c = cavityCandidates[i];
    if (!picked.includes(c)) picked.push(c);
  }

  picked.sort((a, b) => a.y - b.y || a.sortKey - b.sortKey);
  const minY = picked.length > 0 ? picked[0].y : HOPPER_SHELL_CENTER.y - CAVITY_RY;
  const maxY = picked.length > 0 ? picked[picked.length - 1].y : HOPPER_SHELL_CENTER.y + CAVITY_RY;
  const spanY = Math.max(0.001, maxY - minY);

  for (let i = 0; i < picked.length; i++) {
    const p = picked[i];
    const h = Math.sin((i + 7) * 19.37 + p.x * 131.7 + p.z * 97.3) * 43758.5453;
    slots.push({
      x: p.x,
      y: p.y,
      z: p.z,
      layerNorm: 0.14 + 0.86 * ((p.y - minY) / spanY),
      inFeedneck: false,
      seed: h - Math.floor(h),
    });
  }

  return slots;
}

function toInstancedGeometry(src: THREE.BufferGeometry): THREE.InstancedBufferGeometry {
  const geom = new THREE.InstancedBufferGeometry();
  if (src.index) geom.setIndex(src.index);
  for (const name of Object.keys(src.attributes)) {
    geom.setAttribute(name, src.attributes[name]);
  }
  geom.instanceCount = 0;
  return geom;
}

function mergeStaticGeometries(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  let totalVerts = 0;
  let totalIndices = 0;
  for (let i = 0; i < parts.length; i++) {
    const g = parts[i];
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
  for (let i = 0; i < parts.length; i++) {
    const g = parts[i];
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
      if (uvAttr) {
        uvs[p2] = uvAttr.getX(v);
        uvs[p2 + 1] = uvAttr.getY(v);
      }
    }

    if (g.index) {
      const idx = g.index;
      for (let k = 0; k < idx.count; k++) {
        indices[iCursor++] = idx.getX(k) + vCursor;
      }
    } else {
      for (let k = 0; k < n; k++) {
        indices[iCursor++] = vCursor + k;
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
}

/**
 * Smoked translucent speedball hopper housing 48 live dropping, spring-rattling team-colored
 * paintballs in a single `InstancedBufferGeometry` draw call!
 *
 * Aligns identically with `models.ts` `hopperGroup` (including Automag right powerfeed offset
 * and clean hiding on `pgp` pump pistol).
 */
export class LiveHopperAssembly {
  readonly root = new THREE.Group();
  readonly slosh: HopperSloshState = createHopperSloshState();
  readonly slots: readonly HopperBallSlot[];

  private readonly ballGeom: THREE.InstancedBufferGeometry;
  private readonly ballMesh: THREE.Mesh;
  private readonly ballPosScale: Float32Array;
  private readonly ballShade: Float32Array;
  private readonly ballPosScaleAttr: THREE.InstancedBufferAttribute;
  private readonly ballShadeAttr: THREE.InstancedBufferAttribute;
  private readonly uTeamColor = uniform(new THREE.Color(TEAM_HEX.blue));

  private readonly polymerMat: THREE.MeshStandardMaterial;
  private readonly clampMat: THREE.MeshStandardMaterial;
  private readonly shellMat: THREE.MeshPhysicalNodeMaterial;
  private readonly ballMat: THREE.MeshStandardNodeMaterial;
  private readonly disposables: THREE.BufferGeometry[] = [];

  private currentTeam: TeamColor;
  private currentMarker: MarkerId = 'autococker';
  private visibleBalls: number = LIVE_HOPPER_BALL_COUNT;
  private smoothFill = 1.0;
  private rattlePhase = 0;
  private lastUploadedCount = -1;
  private lastUploadedFill = -1;
  private wasMoving = true;
  private uploadCount = 0;

  constructor(initialTeamColor: TeamColor = 'blue') {
    this.root.name = 'live_hopper_assembly';
    this.root.userData.dp3NoDynamicShadow = true;
    this.root.userData.dp3NoReflectiveOverride = true;
    this.currentTeam = initialTeamColor;
    this.uTeamColor.value.setHex(TEAM_HEX[initialTeamColor] ?? TEAM_HEX.blue);
    this.slots = generateHopperBallLayout(LIVE_HOPPER_BALL_COUNT);

    // --- 1. Merged Structural Polymer (Feedneck + Flush Lid) & Anodized Hardware (Clamp + Latch) ---
    // Merged into 2 compact draw calls total (opaque depth-writing dark smoked feedneck encloses lower balls!)
    this.polymerMat = new THREE.MeshStandardMaterial({
      color: 0x374353,
      metalness: 0.44,
      roughness: 0.28,
    });
    this.clampMat = new THREE.MeshStandardMaterial({
      color: 0xd9b355,
      metalness: 0.80,
      roughness: 0.22,
    });

    const feedneckGeo = new THREE.CylinderGeometry(0.017, 0.0195, 0.088, 12);
    feedneckGeo.rotateZ(-0.44);
    feedneckGeo.translate(0.032, 0.056, -0.150);

    // Seated flush into the curved ellipsoid crown dome (zero daylight gap from any angle!)
    const lidGeo = new THREE.CylinderGeometry(0.026, 0.031, 0.015, 14);
    lidGeo.rotateX(-0.14);
    lidGeo.translate(0.062, 0.149, -0.092);

    // Wrap the paint cavity in a split injection-moulded casing. The open
    // belt between the two shells remains an actual sight glass for ammo.
    const mould = (start: number, end: number) => {
      const geo = new THREE.SphereGeometry(HOPPER_SHELL_RADIUS, 24, 8, 0, Math.PI * 2, start, end - start);
      geo.scale(0.889, 0.833, 1.608);
      geo.translate(HOPPER_SHELL_CENTER.x, HOPPER_SHELL_CENTER.y, HOPPER_SHELL_CENTER.z);
      return geo;
    };
    const casing = [mould(0, 1.18), mould(1.94, Math.PI)];
    const bead = (y: number, r: number, w: number) => new THREE.TorusGeometry(r, w, 6, 28)
      .rotateX(Math.PI / 2).scale(1, 1, 1.81).translate(0.062, y, -0.115);
    const rim = new THREE.CylinderGeometry(0.036, 0.039, 0.011, 20)
      .rotateX(-0.23).translate(0.062, 0.151, -0.092);
    const cap = new THREE.CylinderGeometry(0.031, 0.031, 0.008, 20)
      .rotateX(-0.23).translate(0.062, 0.159, -0.09);
    const spine = new THREE.CylinderGeometry(0.004, 0.006, 0.075, 8)
      .rotateX(Math.PI / 2 - 0.29).translate(0.062, 0.15, -0.161);
    const rails = [-1,1].flatMap(side => [
      new THREE.CylinderGeometry(0.005, 0.012, 0.064, 10)
        .rotateX(Math.PI / 2 - 0.15).rotateZ(side * 0.26).translate(0.062 + side * 0.037, 0.141, -0.114),
      new THREE.CylinderGeometry(0.005, 0.006, 0.047, 8)
        .rotateX(-0.24).rotateZ(side * 0.1).translate(0.062 + side * 0.057, 0.105, -0.1),
    ]);
    const polymerGeo = mergeStaticGeometries([feedneckGeo, lidGeo, rim, cap, spine, ...rails, ...casing,
      bead(0.127, 0.055, 0.003), bead(0.085, 0.055, 0.0045)]);
    const polymerMesh = new THREE.Mesh(polymerGeo, this.polymerMat);
    polymerMesh.name = 'hopper_feedneck_lid';
    polymerMesh.renderOrder = 0;
    this.root.add(polymerMesh);
    this.disposables.push(polymerGeo);

    const clampGeo = new THREE.CylinderGeometry(0.021, 0.021, 0.018, 12);
    clampGeo.rotateZ(-0.44);
    clampGeo.translate(0.028, 0.048, -0.150);

    const latchGeo = new THREE.BoxGeometry(0.016, 0.009, 0.013);
    latchGeo.rotateX(-0.14);
    latchGeo.translate(0.062, 0.151, -0.066);

    latchGeo.translate(0, 0.001, 0.014);
    const gasket = new THREE.TorusGeometry(0.032, 0.0016, 6, 24).rotateX(Math.PI / 2 - 0.23)
      .translate(0.062, 0.157, -0.09);
    const hinge = new THREE.CylinderGeometry(0.005, 0.005, 0.028, 12)
      .rotateZ(Math.PI / 2).translate(0.062, 0.151, -0.051);
    const pins = [-1, 1].map(s => new THREE.CylinderGeometry(0.003, 0.003, 0.008, 6)
      .rotateZ(Math.PI / 2).translate(0.062 + s * 0.06, 0.105, -0.1));
    const hardwareGeo = mergeStaticGeometries([clampGeo, latchGeo, gasket, hinge, ...pins,
      bead(0.122, 0.056, 0.001)]);
    const hardwareMesh = new THREE.Mesh(hardwareGeo, this.clampMat);
    hardwareMesh.name = 'hopper_clamp_latch';
    this.root.add(hardwareMesh);
    this.disposables.push(hardwareGeo);

    // --- 2. 48 Internal Glossy Team-Colored Paintballs (1 InstancedBufferGeometry draw call, 5 attrs <= 8!) ---
    const baseSphere = new THREE.SphereGeometry(BALL_BASE_RADIUS, 8, 6);
    this.ballGeom = toInstancedGeometry(baseSphere);
    baseSphere.dispose();

    this.ballPosScale = new Float32Array(LIVE_HOPPER_BALL_COUNT * 4);
    this.ballShade = new Float32Array(LIVE_HOPPER_BALL_COUNT * 4);
    for (let i = 0; i < this.slots.length; i++) {
      const s = this.slots[i];
      const o = i * 4;
      this.ballPosScale[o] = s.x;
      this.ballPosScale[o + 1] = s.y;
      this.ballPosScale[o + 2] = s.z;
      this.ballPosScale[o + 3] = 1.0;

      // Per-ball slight brightness/hue variance + equatorial seam seed so balls read individually
      const varMul = 0.88 + s.seed * 0.24;
      this.ballShade[o] = varMul;
      this.ballShade[o + 1] = 0.92 + ((s.seed * 3.7) % 1) * 0.16;
      this.ballShade[o + 2] = 0.9 + ((s.seed * 7.3) % 1) * 0.18;
      this.ballShade[o + 3] = s.seed;
    }

    this.ballPosScaleAttr = new THREE.InstancedBufferAttribute(this.ballPosScale, 4);
    this.ballPosScaleAttr.setUsage(THREE.DynamicDrawUsage);
    this.ballShadeAttr = new THREE.InstancedBufferAttribute(this.ballShade, 4);
    this.ballGeom.setAttribute('aBallPosScale', this.ballPosScaleAttr);
    this.ballGeom.setAttribute('aBallShade', this.ballShadeAttr);
    this.ballGeom.instanceCount = LIVE_HOPPER_BALL_COUNT;

    const uTeamColor = this.uTeamColor;
    // Lean glossy MeshStandardNodeMaterial (~3x lower pixel ALU than clearcoat physical across 48 overlapping spheres!)
    this.ballMat = new THREE.MeshStandardNodeMaterial({
      roughness: 0.10,
      metalness: 0.06,
    });
    this.ballMat.positionNode = Fn(() => {
      const ps = attribute('aBallPosScale', 'vec4');
      return positionLocal.mul(ps.w).add(ps.xyz);
    })();
    this.ballMat.colorNode = Fn(() => {
      const shade = attribute('aBallShade', 'vec4');
      // Subtle molded gelatin paintball equatorial seam band + slight pearlescent top sheen
      const seam = smoothstep(float(0.08), float(0.015), abs(uv().y.sub(0.5)));
      const baseCol = uTeamColor.mul(shade.xyz);
      return mix(baseCol, baseCol.mul(1.24).add(vec3(0.06, 0.06, 0.06)), seam.mul(0.32));
    })();
    this.ballMat.emissiveNode = Fn(() => {
      const shade = attribute('aBallShade', 'vec4');
      // Glossy gelatin Fresnel specular rim + self-lit bounce so balls shine like candy through the smoked shell
      const nView = normalize(normalView);
      const vDir = normalize(positionViewDirection);
      const ndv = clamp(dot(nView, vDir), float(0.0), float(1.0));
      const rim = pow(float(1.0).sub(ndv), float(2.4));
      const specGlint = pow(clamp(dot(nView, normalize(vec3(0.32, 0.78, 0.54))), float(0.0), float(1.0)), float(18.0));
      return uTeamColor.mul(shade.xyz).mul(float(0.24).add(rim.mul(0.24))).add(vec3(0.34, 0.34, 0.34).mul(specGlint));
    })();

    this.ballMesh = new THREE.Mesh(this.ballGeom, this.ballMat);
    this.ballMesh.name = 'hopper_paintballs';
    this.ballMesh.frustumCulled = false;
    this.ballMesh.renderOrder = 1;
    this.root.add(this.ballMesh);

    // --- 3. Smoked Translucent Polycarbonate Outer Shell (`depthWrite: false`, Fresnel rim glint!) ---
    this.shellMat = new THREE.MeshPhysicalNodeMaterial({
      color: 0x121822,
      roughness: 0.11,
      metalness: 0.08,
      clearcoat: 1.0,
      clearcoatRoughness: 0.05,
      transparent: true,
      depthWrite: false,
      side: THREE.FrontSide,
    });
    this.shellMat.opacityNode = Fn(() => {
      const ndv = clamp(dot(normalize(normalView), normalize(positionViewDirection)), float(0.0), float(1.0));
      const fresnel = pow(float(1.0).sub(ndv), float(2.3));
      return clamp(float(0.44).add(fresnel.mul(0.43)), float(0.4), float(0.87));
    })();
    this.shellMat.emissiveNode = Fn(() => {
      const ndv = clamp(dot(normalize(normalView), normalize(positionViewDirection)), float(0.0), float(1.0));
      const rim = pow(float(1.0).sub(ndv), float(3.2));
      // Subtle cool studio polycarbonate rim specular edge
      return vec3(0.55, 0.70, 0.88).mul(rim.mul(0.28));
    })();

    const shellGeo = new THREE.SphereGeometry(HOPPER_SHELL_RADIUS, 24, 16);
    const hopperShell = new THREE.Mesh(shellGeo, this.shellMat);
    hopperShell.name = 'hopper_smoked_shell';
    hopperShell.scale.set(HOPPER_SHELL_SCALE.x, HOPPER_SHELL_SCALE.y, HOPPER_SHELL_SCALE.z);
    hopperShell.position.set(HOPPER_SHELL_CENTER.x, HOPPER_SHELL_CENTER.y, HOPPER_SHELL_CENTER.z);
    hopperShell.renderOrder = 2;
    this.root.add(hopperShell);
    this.disposables.push(shellGeo);
  }

  /** Aligns hopper cleanly per marker (hides on `pgp`, offsets onto `automag` right powerfeed). */
  setMarker(marker: MarkerId): void {
    this.currentMarker = marker;
    const isPgp = marker === 'pgp';
    const isMag = marker === 'automag';
    this.root.visible = !isPgp;
    this.root.position.set(isMag ? 0.015 : 0, isMag ? -0.008 : 0, isMag ? -0.038 : 0);
  }

  setTeamColor(teamColor: TeamColor): void {
    if (teamColor === this.currentTeam) return;
    this.currentTeam = teamColor;
    this.uTeamColor.value.setHex(TEAM_HEX[teamColor] ?? TEAM_HEX.blue);
  }

  setAccentColor(colorHex: number): void {
    this.clampMat.color.setHex(colorHex);
  }

  getVisibleBallCount(): number {
    return this.visibleBalls;
  }

  getMarker(): MarkerId {
    return this.currentMarker;
  }

  getBallGeometry(): THREE.InstancedBufferGeometry {
    return this.ballGeom;
  }

  getShellMaterial(): THREE.MeshPhysicalNodeMaterial {
    return this.shellMat;
  }

  getUploadCount(): number {
    return this.uploadCount;
  }

  /**
   * Zero-allocation per-frame live hopper update:
   * drains paintballs top-down toward feedneck, simulates 2nd-order rattle/slosh on movement & shots,
   * and skips GPU vertex buffer uploads completely when resting at idle!
   */
  update(
    dt: number,
    ammo: number,
    hopperMax: number,
    strafeAccelX: number,
    verticalAccelY: number,
    recoilImpulse: number,
    teamColor?: TeamColor,
  ): void {
    if (teamColor !== undefined) {
      this.setTeamColor(teamColor);
    }

    const safeDt = Number.isFinite(dt) ? Math.min(0.05, Math.max(0, dt)) : 0;
    const targetCount = computeVisibleHopperBalls(ammo, hopperMax, LIVE_HOPPER_BALL_COUNT);
    const targetFill = Math.min(1, Math.max(0, ammo / Math.max(1, hopperMax)));
    this.smoothFill += (targetFill - this.smoothFill) * Math.min(1, safeDt * 12);

    stepHopperSloshSpring(
      this.slosh,
      safeDt,
      strafeAccelX,
      verticalAccelY,
      recoilImpulse,
      this.smoothFill,
    );

    this.visibleBalls = targetCount;
    if (!this.root.visible || targetCount <= 0) {
      this.ballGeom.instanceCount = 0;
      this.ballMesh.visible = false;
      this.lastUploadedCount = 0;
      return;
    }

    this.ballMesh.visible = true;
    this.ballGeom.instanceCount = targetCount;

    const springMoving =
      this.slosh.rattleEnergy >= 0.002 ||
      this.slosh.feedDropPulse >= 0.002 ||
      Math.abs(this.slosh.offsetX) >= 1e-4 ||
      Math.abs(this.slosh.offsetY) >= 1e-4 ||
      Math.abs(this.slosh.offsetZ) >= 1e-4 ||
      Math.abs(targetFill - this.smoothFill) >= 1e-4;
    const isResting =
      !springMoving &&
      targetCount === this.lastUploadedCount &&
      Math.abs(this.smoothFill - this.lastUploadedFill) < 1e-4;

    if (isResting && !this.wasMoving) {
      return;
    }

    this.rattlePhase += safeDt * (24 + this.slosh.rattleEnergy * 28);
    const rattleAmp = this.slosh.rattleEnergy * 0.0038;
    const feedDrop = this.slosh.feedDropPulse * 0.0068;
    // As hopper drains, remaining top layer settles gently downward into the belly
    const drainSettle = (1 - this.smoothFill) * 0.011;

    const sx = this.slosh.offsetX;
    const sy = this.slosh.offsetY;
    const sz = this.slosh.offsetZ;
    const buf = this.ballPosScale;
    const slots = this.slots;

    for (let i = 0; i < targetCount; i++) {
      const s = slots[i];
      const o = i * 4;
      if (s.inFeedneck) {
        // Feedneck stack pulses crisp downward inside opaque angled tube on each shot
        buf[o] = s.x - 0.426 * feedDrop;
        buf[o + 1] = s.y - 0.905 * feedDrop;
        buf[o + 2] = s.z;
        buf[o + 3] = 0.94;
      } else {
        // Higher balls slosh & rattle more freely than bottom feed-throat balls
        const mobility = 0.35 + s.layerNorm * 0.65;
        const jPhase = this.rattlePhase + s.seed * 6.2831853;
        const jx = Math.sin(jPhase * 1.13) * rattleAmp * mobility;
        const jy = Math.cos(jPhase * 1.47) * rattleAmp * 0.85 * mobility;
        const jz = Math.sin(jPhase * 0.89 + 1.1) * rattleAmp * mobility;

        let bx = s.x + sx * mobility + jx;
        let by = s.y + sy * mobility + jy - drainSettle * s.layerNorm - feedDrop * 0.35;
        let bz = s.z + sz * mobility + jz;

        // Hard ellipsoid containment so paintballs NEVER poke through the smoked shell!
        const dx = bx - HOPPER_SHELL_CENTER.x;
        const dy = by - HOPPER_SHELL_CENTER.y;
        const dz = bz - HOPPER_SHELL_CENTER.z;
        const inv = Math.hypot(dx / CAVITY_RX, dy / CAVITY_RY, dz / CAVITY_RZ);
        if (inv > 0.96) {
          const clampScale = 0.96 / inv;
          bx = HOPPER_SHELL_CENTER.x + dx * clampScale;
          by = HOPPER_SHELL_CENTER.y + dy * clampScale;
          bz = HOPPER_SHELL_CENTER.z + dz * clampScale;
        }

        buf[o] = bx;
        buf[o + 1] = by;
        buf[o + 2] = bz;
        buf[o + 3] = 1.0;
      }
    }

    this.ballPosScaleAttr.needsUpdate = true;
    this.lastUploadedCount = targetCount;
    this.lastUploadedFill = this.smoothFill;
    this.wasMoving = springMoving;
    this.uploadCount++;
  }

  dispose(): void {
    this.ballGeom.dispose();
    this.ballMat.dispose();
    this.shellMat.dispose();
    this.polymerMat.dispose();
    this.clampMat.dispose();
    for (let i = 0; i < this.disposables.length; i++) {
      this.disposables[i].dispose();
    }
    this.disposables.length = 0;
  }
}

// ============================================================================
// 2. CYLINDRICAL ANISOTROPIC BRUSHED-METAL BARREL TSL (0 SHADER RECOMPILES!)
// ============================================================================

export type BrushedBarrelProfileId = BarrelId | 'ceramic' | 'carbon';

export interface BrushedBarrelFinish {
  id: BrushedBarrelProfileId;
  color: number;
  accentColor: number;
  metalness: number;
  roughness: number;
  clearcoat: number;
  anisoStrength: number;
  grooveFreq: number;
  grooveDepth: number;
  weaveStrength: number;
}

export const BRUSHED_BARREL_FINISHES: Record<BrushedBarrelProfileId, BrushedBarrelFinish> = {
  none: {
    id: 'none',
    color: BARREL_PROFILES.none.color,
    accentColor: 0x56606e,
    metalness: 0.62,
    roughness: 0.42,
    clearcoat: 0.3,
    anisoStrength: 0.35,
    grooveFreq: 130,
    grooveDepth: 0.14,
    weaveStrength: 0.0,
  },
  brass: {
    id: 'brass',
    color: BARREL_PROFILES.brass.color,
    accentColor: 0xffe49e,
    metalness: Math.min(0.88, BARREL_PROFILES.brass.metalness),
    roughness: Math.max(0.16, BARREL_PROFILES.brass.roughness),
    clearcoat: 0.55,
    anisoStrength: 0.78,
    grooveFreq: 185,
    grooveDepth: 0.24,
    weaveStrength: 0.0,
  },
  chrome: {
    id: 'chrome',
    color: BARREL_PROFILES.chrome.color,
    accentColor: 0xffffff,
    metalness: 0.9,
    roughness: 0.13,
    clearcoat: 0.82,
    anisoStrength: 0.92,
    grooveFreq: 240,
    grooveDepth: 0.12,
    weaveStrength: 0.0,
  },
  steel: {
    id: 'steel',
    color: BARREL_PROFILES.steel.color,
    accentColor: 0xdce6f2,
    metalness: 0.88,
    roughness: 0.21,
    clearcoat: 0.58,
    anisoStrength: 0.86,
    grooveFreq: 205,
    grooveDepth: 0.26,
    weaveStrength: 0.0,
  },
  ceramic: {
    id: 'ceramic',
    color: 0xd7dde6,
    accentColor: 0xf4f8fc,
    metalness: 0.18,
    roughness: 0.32,
    clearcoat: 0.78,
    anisoStrength: 0.28,
    grooveFreq: 95,
    grooveDepth: 0.07,
    weaveStrength: 0.0,
  },
  carbon: {
    id: 'carbon',
    color: 0x222730,
    accentColor: 0x627086,
    metalness: 0.24,
    roughness: 0.26,
    clearcoat: 0.92,
    anisoStrength: 0.62,
    grooveFreq: 110,
    grooveDepth: 0.16,
    weaveStrength: 1.0,
  },
};

export function getBrushedBarrelFinish(profile: BrushedBarrelProfileId | string): BrushedBarrelFinish {
  const key = profile.toLowerCase().trim() as BrushedBarrelProfileId;
  return BRUSHED_BARREL_FINISHES[key] ?? BRUSHED_BARREL_FINISHES.chrome;
}

export interface BrushedBarrelMaterialHandle {
  material: THREE.MeshPhysicalNodeMaterial;
  setProfile(profile: BrushedBarrelProfileId): void;
  getProfile(): BrushedBarrelProfileId;
  dispose(): void;
}

/**
 * Builds a single reusable WebGPU TSL `MeshPhysicalNodeMaterial` for paintball marker barrels
 * featuring fine circumferential lathe micro-grooves, stretched axial cylindrical anisotropic
 * specular glint, and live uniform switching across `'none' | 'brass' | 'chrome' | 'steel' | 'ceramic' | 'carbon'`
 * with ZERO shader recompiles!
 */
export function createBrushedBarrelMaterial(
  initialProfile: BrushedBarrelProfileId = 'chrome',
): BrushedBarrelMaterialHandle {
  let activeProfile: BrushedBarrelProfileId = initialProfile;
  const init = getBrushedBarrelFinish(initialProfile);

  const uBaseColor = uniform(new THREE.Color(init.color));
  const uAccentColor = uniform(new THREE.Color(init.accentColor));
  const uMetalness = uniform(init.metalness);
  const uRoughness = uniform(init.roughness);
  const uClearcoat = uniform(init.clearcoat);
  const uAnisoStrength = uniform(init.anisoStrength);
  const uGrooveFreq = uniform(init.grooveFreq);
  const uGrooveDepth = uniform(init.grooveDepth);
  const uWeaveStrength = uniform(init.weaveStrength);

  const material = new THREE.MeshPhysicalNodeMaterial({
    color: init.color,
    metalness: init.metalness,
    roughness: init.roughness,
    clearcoat: init.clearcoat,
    clearcoatRoughness: 0.1,
  });

  // Procedural circumferential lathe turnings (along CylinderGeometry uv.y axis) + subtle radial streaks
  const latheSignal = Fn(() => {
    const g1 = sin(uv().y.mul(uGrooveFreq));
    const g2 = sin(uv().y.mul(uGrooveFreq.mul(2.37)).add(1.31)).mul(0.45);
    const micro = sin(uv().y.mul(uGrooveFreq.mul(4.13)).add(uv().x.mul(18.0))).mul(0.22);
    return g1.mul(0.55).add(g2).add(micro);
  });

  // 2x2 diagonal twill carbon-fiber weave pattern (active only when uWeaveStrength > 0)
  const carbonWeave = Fn(() => {
    const cu = uv().x.mul(22.0);
    const cv = uv().y.mul(68.0);
    const diag = fract(cu.add(cv).mul(0.25));
    const strandA = sin(cu.mul(6.2831853)).mul(0.5).add(0.5);
    const strandB = sin(cv.mul(6.2831853)).mul(0.5).add(0.5);
    const pick = smoothstep(float(0.42), float(0.58), diag);
    return mix(strandA, strandB, pick);
  });

  material.colorNode = Fn(() => {
    const lathe = latheSignal();
    const weave = carbonWeave();
    const brushedTint = float(1.0).add(lathe.mul(uGrooveDepth.mul(0.24)));
    const metalCol = uBaseColor.mul(brushedTint);
    const carbonCol = mix(uBaseColor.mul(0.72), uAccentColor.mul(0.62), weave);
    return mix(metalCol, carbonCol, uWeaveStrength);
  })();

  material.metalnessNode = uMetalness;

  material.roughnessNode = Fn(() => {
    const lathe = latheSignal();
    const weave = carbonWeave();
    const grooveRough = lathe.mul(uGrooveDepth.mul(0.22));
    const weaveRough = weave.sub(0.5).mul(0.16).mul(uWeaveStrength);
    return clamp(uRoughness.add(grooveRough).add(weaveRough), float(0.06), float(0.82));
  })();

  material.clearcoatNode = uClearcoat;

  // Perturb view-space normal along the barrel axial tangent for authentic lathe-groove reflections
  material.normalNode = Fn(() => {
    const nView = normalize(normalView);
    // CylinderGeometry local axis is +Y; project perpendicular to normalView to obtain axial tangent
    const axisView = normalize(transformNormalToView(vec3(0.0, 1.0, 0.0)));
    const axialRaw = axisView.sub(nView.mul(dot(axisView, nView)));
    const axialT = axialRaw.div(max(length(axialRaw), float(0.001)));

    const dLathe = cos(uv().y.mul(uGrooveFreq)).mul(uGrooveDepth.mul(0.32));
    const dWeave = carbonWeave().sub(0.5).mul(0.28).mul(uWeaveStrength);
    return normalize(nView.add(axialT.mul(dLathe.add(dWeave))));
  })();

  // Stretched cylindrical anisotropic specular glint (Kajiya-Kay axial highlight band along the tube)
  material.emissiveNode = Fn(() => {
    const nView = normalize(normalView);
    const vDir = normalize(positionViewDirection);
    const axisView = normalize(transformNormalToView(vec3(0.0, 1.0, 0.0)));
    const axialRaw = axisView.sub(nView.mul(dot(axisView, nView)));
    const axialLen = length(axialRaw);
    const axialT = axialRaw.div(max(axialLen, float(0.001)));
    const cylMask = smoothstep(float(0.02), float(0.15), axialLen);

    // Key view-space directional lobe matching viewmodel studio light + overhead sun
    const lDir = normalize(vec3(0.34, 0.72, 0.60));
    const hDir = normalize(vDir.add(lDir));
    const tdoth = dot(axialT, hDir);
    const sinTH = sqrt(max(float(0.0), float(1.0).sub(tdoth.mul(tdoth))));
    const ndl = smoothstep(float(-0.15), float(0.65), dot(nView, lDir));
    const anisoSpec = pow(sinTH, float(26.0)).mul(ndl).mul(uAnisoStrength).mul(cylMask);

    // Subtle grazing Fresnel metallic edge glint
    const ndv = clamp(dot(nView, vDir), float(0.0), float(1.0));
    const rim = pow(float(1.0).sub(ndv), float(3.4)).mul(uAnisoStrength.mul(0.18));

    const latheMod = float(0.88).add(latheSignal().mul(0.12));
    return uAccentColor.mul(anisoSpec.mul(0.38).add(rim)).mul(latheMod);
  })();

  const applyFinish = (finish: BrushedBarrelFinish) => {
    uBaseColor.value.setHex(finish.color);
    uAccentColor.value.setHex(finish.accentColor);
    uMetalness.value = finish.metalness;
    uRoughness.value = finish.roughness;
    uClearcoat.value = finish.clearcoat;
    uAnisoStrength.value = finish.anisoStrength;
    uGrooveFreq.value = finish.grooveFreq;
    uGrooveDepth.value = finish.grooveDepth;
    uWeaveStrength.value = finish.weaveStrength;
  };

  return {
    material,
    setProfile(profile: BrushedBarrelProfileId) {
      activeProfile = profile;
      applyFinish(getBrushedBarrelFinish(profile));
    },
    getProfile() {
      return activeProfile;
    },
    dispose() {
      material.dispose();
    },
  };
}

// ============================================================================
// 3. VELOCITY-REACTIVE RIPSTOP NYLON CTF FLAG TSL (ANALYTIC NORMAL WAVE!)
// ============================================================================

export interface FlagWaveMetrics {
  /** Normalized speed factor [0 = idle, 1 = sprint, 1.5 = overdrive]. */
  speedNorm: number;
  /** Primary wave phase speed multiplier. */
  phaseRate: number;
  /** Gravity sag droop on trailing tip (0 when taut at sprint, >0 at idle). */
  droop: number;
  /** High-frequency trailing whip amplitude multiplier. */
  whipAmp: number;
}

/** Pure helper calculating physically grounded idle-vs-sprint flag dynamics for tests & runtime. */
export function computeFlagWaveState(speedMps: number): FlagWaveMetrics {
  const safeSpeed = Number.isFinite(speedMps) ? Math.max(0, speedMps) : 0;
  const speedNorm = Math.min(1.5, safeSpeed / 9.0);
  const clamped = Math.min(1.0, speedNorm);
  return {
    speedNorm,
    phaseRate: 1.0 + clamped * 1.9 + Math.max(0, speedNorm - 1.0) * 0.9,
    droop: (1.0 - clamped) * 0.095,
    whipAmp: 0.72 + clamped * 0.85,
  };
}

export interface ReactiveFlagMaterialOptions {
  waveAmp?: number;
  clothWidth?: number;
  clothHeight?: number;
  emissiveIntensity?: number;
}

export interface ReactiveFlagMaterialHandle {
  material: THREE.MeshPhysicalNodeMaterial;
  uCarrierVel: ReturnType<typeof uniform<THREE.Vector3>>;
  setColor(colorHex: number): void;
  update(dt: number, carrierVel?: THREE.Vector3 | [number, number, number]): void;
  dispose(): void;
}

/**
 * Velocity-reactive ripstop nylon CTF flag TSL material with exact analytic partial-derivative
 * normals (`dP/du × dP/dv`) evaluated per-fragment so light ripples crisply across every fold!
 *
 * - Idle flags at base billow gently with subtle gravity droop.
 * - Sprinting flag carriers stream taut with crisp high-frequency trailing-edge whipping!
 */
export function createReactiveFlagMaterial(
  colorHex: number,
  options?: ReactiveFlagMaterialOptions,
): ReactiveFlagMaterialHandle {
  const waveAmp = options?.waveAmp ?? 0.082;
  const clothWidth = options?.clothWidth ?? 0.98;
  const clothHeight = options?.clothHeight ?? 0.58;
  const emissiveIntensity = options?.emissiveIntensity ?? 0.36;

  const uCarrierVel = uniform(new THREE.Vector3(0, 0, 0));
  const uBaseColor = uniform(new THREE.Color(colorHex));
  const uWindPhase = uniform(0.0);
  const uUseExternalPhase = uniform(0.0);
  const uWaveAmp = uniform(waveAmp);
  const uClothSize = uniform(new THREE.Vector2(clothWidth, clothHeight));
  const uEmissiveIntensity = uniform(emissiveIntensity);

  const material = new THREE.MeshPhysicalNodeMaterial({
    color: colorHex,
    roughness: 0.44,
    metalness: 0.04,
    clearcoat: 0.14,
    clearcoatRoughness: 0.38,
    sheen: 0.65,
    sheenRoughness: 0.46,
    side: THREE.DoubleSide,
  });

  // Shared wave kinematics evaluated identically in both vertex displacement and analytic normal
  const evalWaveKinematics = () => {
    const u = uv().x;
    const v = uv().y;
    const speed = length(uCarrierVel);
    const spd = clamp(speed.div(9.0), float(0.0), float(1.5));
    const spd01 = min(spd, float(1.0));

    // Smooth pin profile: pin(0) = 0, pin(1) = 1, dPin/du = 0.30 + 1.40 * u
    const pin = u.mul(float(0.30).add(u.mul(0.70)));
    const dPin = float(0.30).add(u.mul(1.40));

    // Smoothly integrated phase when driven via update(dt, vel), or live `time` fallback
    const tau = mix(time, uWindPhase, uUseExternalPhase);

    // Spatial wavenumbers tighten slightly at sprint speeds for crisp cloth whipping
    const k1 = mix(float(7.2), float(10.6), spd01);
    const k2x = mix(float(13.8), float(20.4), spd01);
    const k2y = float(3.8);
    const ky = float(5.0);

    const phi1 = u.mul(k1).sub(tau.mul(6.4));
    const phi2 = u.mul(k2x).add(v.mul(k2y)).sub(tau.mul(10.8));
    const phiy = u.mul(ky).sub(tau.mul(4.8));

    // Amplitude increases subtly into high-frequency whip while gravity droop pulls taut at sprint
    const a1 = uWaveAmp.mul(mix(float(0.95), float(1.18), spd01));
    const a2 = uWaveAmp.mul(mix(float(0.28), float(0.56), spd01));
    const ay = uWaveAmp.mul(mix(float(0.24), float(0.18), spd01));
    const verticalDrag = clamp(uCarrierVel.y.mul(-0.012), float(-0.08), float(0.08));
    const droop = float(1.0).sub(spd01).mul(-0.085).add(verticalDrag);

    const w1 = sin(phi1).mul(a1);
    const w2 = cos(phi2).mul(a2);
    const zCore = w1.add(w2);
    const yCore = sin(phiy).mul(ay).add(droop);

    // Exact analytic partial derivatives of z(u,v) = pin(u) * zCore(u,v) and y(u,v) = pin(u) * yCore(u)
    const dzCoreDu = cos(phi1).mul(a1.mul(k1)).sub(sin(phi2).mul(a2.mul(k2x)));
    const dzDu = dPin.mul(zCore).add(pin.mul(dzCoreDu));
    const dzDv = pin.mul(sin(phi2).mul(a2.mul(k2y)).negate());
    const dyDu = dPin.mul(yCore).add(pin.mul(cos(phiy).mul(ay.mul(ky))));

    // Subtle longitudinal pull-in as flag billows so cloth length feels physically taut
    const xPull = pin.mul(zCore.mul(zCore)).mul(-0.35);

    return { xPull, yDisp: pin.mul(yCore), zDisp: pin.mul(zCore), dzDu, dzDv, dyDu, spd01 };
  };

  // Procedural ripstop nylon woven grid (fine reinforcement threads every ~5mm)
  const ripstopGrid = Fn(() => {
    const gx = abs(fract(uv().x.mul(44.0)).sub(0.5));
    const gy = abs(fract(uv().y.mul(26.0)).sub(0.5));
    const threadX = smoothstep(float(0.41), float(0.49), gx);
    const threadY = smoothstep(float(0.41), float(0.49), gy);
    return max(threadX, threadY);
  });

  material.positionNode = Fn(() => {
    const k = evalWaveKinematics();
    return positionLocal.add(vec3(k.xPull, k.yDisp, k.zDisp));
  })();

  // Exact analytic per-fragment normal (`T_u × T_v`) + ripstop nylon thread micro-relief!
  material.normalNode = Fn(() => {
    const k = evalWaveKinematics();
    const W = uClothSize.x;
    const H = uClothSize.y;

    // T_u = (W, dy/du, dz/du), T_v = (0, H, dz/dv)
    // T_u × T_v = (dy/du * dz/dv - H * dz/du, -W * dz/dv, W * H)
    const nx = k.dyDu.mul(k.dzDv).sub(H.mul(k.dzDu));
    const ny = W.mul(k.dzDv).negate();
    const nz = W.mul(H);

    // Subtle ripstop reinforcement grid normal kick
    const ripX = sin(uv().x.mul(44.0 * 6.2831853)).mul(0.032);
    const ripY = sin(uv().y.mul(26.0 * 6.2831853)).mul(0.032);
    const localNorm = normalize(vec3(nx, ny, nz).add(vec3(ripX, ripY, float(0.0))));
    return normalize(transformNormalToView(localNorm));
  })();

  material.colorNode = Fn(() => {
    const grid = ripstopGrid();
    // Subtle dark-hem stitch along top & bottom edges + slight nylon thread contrast
    const hem = max(
      smoothstep(float(0.06), float(0.015), uv().y),
      smoothstep(float(0.94), float(0.985), uv().y),
    );
    const col = mix(uBaseColor, uBaseColor.mul(1.12), grid.mul(0.32));
    return mix(col, uBaseColor.mul(0.74), hem.mul(0.5));
  })();

  material.roughnessNode = Fn(() => {
    const grid = ripstopGrid();
    return mix(float(0.36), float(0.62), grid);
  })();

  material.sheenNode = Fn(() => {
    const grid = ripstopGrid();
    return mix(uBaseColor, vec3(1.0, 1.0, 1.0), float(0.45)).mul(float(0.48).add(grid.mul(0.28)));
  })();

  material.emissiveNode = Fn(() => {
    const ndv = abs(dot(normalize(normalView), normalize(positionViewDirection)));
    const transRim = pow(float(1.0).sub(clamp(ndv, float(0.0), float(1.0))), float(2.0));
    return uBaseColor.mul(uEmissiveIntensity.add(transRim.mul(0.18)));
  })();

  let phaseAccum = 0;

  return {
    material,
    uCarrierVel,
    setColor(colorHex: number) {
      uBaseColor.value.setHex(colorHex);
      material.color.setHex(colorHex);
    },
    update(dt: number, carrierVel?: THREE.Vector3 | [number, number, number]) {
      const safeDt = Number.isFinite(dt) ? Math.min(0.05, Math.max(0, dt)) : 0;
      if (carrierVel) {
        if (Array.isArray(carrierVel)) {
          uCarrierVel.value.set(carrierVel[0], carrierVel[1], carrierVel[2]);
        } else {
          uCarrierVel.value.copy(carrierVel);
        }
      }
      const speed = uCarrierVel.value.length();
      const metrics = computeFlagWaveState(speed);
      phaseAccum += safeDt * metrics.phaseRate;
      uWindPhase.value = phaseAccum;
      uUseExternalPhase.value = 1.0;
    },
    dispose() {
      material.dispose();
    },
  };
}

// ============================================================================
// 4. WEBGPU three@0.175 KTX2Loader BC7 DETECTION PATCH
// ============================================================================

export interface Ktx2WorkerConfigLike {
  astcSupported?: boolean;
  astcHDRSupported?: boolean;
  etc1Supported?: boolean;
  etc2Supported?: boolean;
  dxtSupported?: boolean;
  bptcSupported?: boolean;
  pvrtcSupported?: boolean;
}

export interface Ktx2LoaderPatchTarget {
  workerConfig?: Ktx2WorkerConfigLike | null;
  detectSupport?: (renderer: unknown) => unknown;
  detectSupportAsync?: (renderer: unknown) => Promise<unknown>;
}

export interface WebGpuRendererFeatureProbe {
  isWebGPURenderer?: boolean;
  hasFeature?: (name: string) => boolean;
  backend?: {
    isWebGPUBackend?: boolean;
    device?: {
      features?: {
        has?: (name: string) => boolean;
      };
    };
  };
}

export interface Ktx2WebGpuPatchResult {
  patched: boolean;
  isWebGpu: boolean;
  bc7Supported: boolean;
  astcSupported: boolean;
  etc2Supported: boolean;
}

const PATCHED_FLAG = '__dp3WebGpuBc7Patched__';

function probeWebGpuCompressionFeatures(renderer: WebGpuRendererFeatureProbe | null | undefined): {
  isWebGpu: boolean;
  bc7Supported: boolean;
  astcSupported: boolean;
  etc2Supported: boolean;
} {
  if (!renderer) {
    return { isWebGpu: false, bc7Supported: false, astcSupported: false, etc2Supported: false };
  }
  const features = renderer.backend?.device?.features;
  const hasDeviceFeatures = typeof features?.has === 'function';
  const isWebGpu = Boolean(renderer.isWebGPURenderer || renderer.backend?.isWebGPUBackend || hasDeviceFeatures);

  if (!isWebGpu) {
    return { isWebGpu: false, bc7Supported: false, astcSupported: false, etc2Supported: false };
  }

  const hasFeat = (name: string): boolean => {
    if (hasDeviceFeatures) {
      try {
        return Boolean(features!.has!(name));
      } catch {
        // Fall through to renderer.hasFeature
      }
    }
    if (typeof renderer.hasFeature === 'function') {
      try {
        return Boolean(renderer.hasFeature(name));
      } catch {
        return false;
      }
    }
    return false;
  };

  // WebGPU spec exposes BC1-BC7 (including BC7/BPTC!) under a single `'texture-compression-bc'` feature!
  // `three@0.175` KTX2Loader mistakenly queries `'texture-compression-bptc'`, which does not exist in WebGPU.
  return {
    isWebGpu: true,
    bc7Supported: hasFeat('texture-compression-bc'),
    astcSupported: hasFeat('texture-compression-astc'),
    etc2Supported: hasFeat('texture-compression-etc2'),
  };
}

function applyBc7ConfigFix(
  loader: Ktx2LoaderPatchTarget,
  probe: ReturnType<typeof probeWebGpuCompressionFeatures>,
): void {
  if (!probe.isWebGpu) return;
  const cfg: Ktx2WorkerConfigLike = loader.workerConfig ?? {
    astcSupported: false,
    astcHDRSupported: false,
    etc1Supported: false,
    etc2Supported: false,
    dxtSupported: false,
    bptcSupported: false,
    pvrtcSupported: false,
  };
  if (probe.bc7Supported) {
    cfg.dxtSupported = true;
    cfg.bptcSupported = true;
  }
  if (probe.astcSupported) {
    cfg.astcSupported = true;
  }
  if (probe.etc2Supported) {
    cfg.etc2Supported = true;
  }
  loader.workerConfig = cfg;
}

/**
 * Patches `three@0.175` `KTX2Loader` so native hardware BC7 (BPTC) transcoding works on WebGPU.
 *
 * Root cause in `three@0.175`: `KTX2Loader.detectSupport` / `detectSupportAsync` queries
 * `renderer.hasFeature('texture-compression-bptc')`, which is NOT a valid WebGPU `GPUFeatureName` —
 * WebGPU exposes BC1–BC7 (including BC7) via `device.features.has('texture-compression-bc')`!
 *
 * Safe & idempotent: updates `loader.workerConfig` immediately AND wraps `detectSupport` /
 * `detectSupportAsync` so subsequent calls preserve native WebGPU BC7 support.
 */
export function patchKtx2LoaderForWebGpu(
  loader: Ktx2LoaderPatchTarget | null | undefined,
  renderer?: WebGpuRendererFeatureProbe | null,
): Ktx2WebGpuPatchResult {
  const probe = probeWebGpuCompressionFeatures(renderer);
  if (!loader) {
    return { patched: false, ...probe };
  }

  applyBc7ConfigFix(loader, probe);

  const tagged = loader as Ktx2LoaderPatchTarget & Record<string, unknown>;
  if (!tagged[PATCHED_FLAG]) {
    tagged[PATCHED_FLAG] = true;

    if (typeof loader.detectSupport === 'function') {
      const origDetect = loader.detectSupport.bind(loader);
      loader.detectSupport = (r: unknown) => {
        const res = origDetect(r);
        applyBc7ConfigFix(loader, probeWebGpuCompressionFeatures(r as WebGpuRendererFeatureProbe));
        return res;
      };
    }

    if (typeof loader.detectSupportAsync === 'function') {
      const origDetectAsync = loader.detectSupportAsync.bind(loader);
      loader.detectSupportAsync = async (r: unknown) => {
        const res = await origDetectAsync(r);
        applyBc7ConfigFix(loader, probeWebGpuCompressionFeatures(r as WebGpuRendererFeatureProbe));
        return res;
      };
    }
  }

  return { patched: true, ...probe };
}
