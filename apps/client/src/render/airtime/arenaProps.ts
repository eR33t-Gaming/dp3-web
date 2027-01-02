import * as T from 'three/webgpu';
import { q2ToMetres, type AirtimeTime, type Q2Point, type ThreePoint } from './layout.js';
import { createCanvas, makeCanvasTexture } from './wear.js';

type UvRect = readonly [number, number, number, number];
const UNIT_UV: UvRect = [0, 0, 1, 1];
const WHITE = 0xffffff;

/**
 * Compact static geometry batcher emitting strictly 4 vertex attributes
 * (`position`, `normal`, `uv`, `color` <= 6) for minimal draw calls at 180-360 Hz.
 */
export class GeometryBatch {
  private readonly pos: number[] = [];
  private readonly uv: number[] = [];
  private readonly rgb: number[] = [];
  private readonly idx: number[] = [];
  private readonly colors = new Map<number, T.Color>();

  quad(
    a: ThreePoint,
    b: ThreePoint,
    c: ThreePoint,
    d: ThreePoint,
    tint = WHITE,
    rect: UvRect = UNIT_UV,
  ): void {
    const base = this.pos.length / 3;
    this.pos.push(...a, ...b, ...c, ...d);
    const [u0, v0, u1, v1] = rect;
    this.uv.push(u0, v0, u1, v0, u1, v1, u0, v1);
    let col = this.colors.get(tint);
    if (!col) {
      col = new T.Color(tint);
      this.colors.set(tint, col);
    }
    for (let i = 0; i < 4; i++) this.rgb.push(col.r, col.g, col.b);
    this.idx.push(base, base + 1, base + 2, base + 2, base + 3, base);
  }

  beam(a: ThreePoint, b: ThreePoint, width: number, tint: number, depth = width): void {
    const va = new T.Vector3(...a);
    const vb = new T.Vector3(...b);
    const axis = vb.clone().sub(va);
    if (axis.lengthSq() < 1e-8) return;
    axis.normalize();
    const up = Math.abs(axis.y) > 0.995 ? new T.Vector3(0, 0, 1) : new T.Vector3(0, 1, 0);
    const rx = new T.Vector3().crossVectors(axis, up).normalize().multiplyScalar(width * 0.5);
    const ry = new T.Vector3().crossVectors(axis, rx).normalize().multiplyScalar(depth * 0.5);
    const pt = (o: ThreePoint, sx: number, sy: number): ThreePoint => [
      o[0] + sx * rx.x + sy * ry.x,
      o[1] + sx * rx.y + sy * ry.y,
      o[2] + sx * rx.z + sy * ry.z,
    ];
    const A = pt(a, -1, -1);
    const B = pt(a, 1, -1);
    const C = pt(a, 1, 1);
    const D = pt(a, -1, 1);
    const E = pt(b, -1, -1);
    const F = pt(b, 1, -1);
    const G = pt(b, 1, 1);
    const H = pt(b, -1, 1);
    this.quad(A, D, C, B, tint);
    this.quad(E, F, G, H, tint);
    this.quad(A, B, F, E, tint);
    this.quad(B, C, G, F, tint);
    this.quad(C, D, H, G, tint);
    this.quad(D, A, E, H, tint);
  }

  /** Axis-aligned box in Three.js metres centered at `(cx, cy, cz)`. */
  box(
    cx: number,
    cy: number,
    cz: number,
    sx: number,
    sy: number,
    sz: number,
    tint: number,
  ): void {
    const x0 = cx - sx * 0.5;
    const x1 = cx + sx * 0.5;
    const y0 = cy - sy * 0.5;
    const y1 = cy + sy * 0.5;
    const z0 = cz - sz * 0.5;
    const z1 = cz + sz * 0.5;
    this.quad([x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1], tint);
    this.quad([x0, y0, z1], [x1, y0, z1], [x1, y0, z0], [x0, y0, z0], tint);
    this.quad([x0, y0, z1], [x0, y1, z1], [x1, y1, z1], [x1, y0, z1], tint);
    this.quad([x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [x0, y0, z0], tint);
    this.quad([x1, y0, z1], [x1, y1, z1], [x1, y1, z0], [x1, y0, z0], tint);
    this.quad([x0, y0, z0], [x0, y1, z0], [x0, y1, z1], [x0, y0, z1], tint);
  }

  attach(
    parent: T.Object3D,
    name: string,
    mat: T.Material,
    opts?: { castShadow?: boolean; receiveShadow?: boolean; renderOrder?: number },
  ): T.Mesh {
    const geo = new T.BufferGeometry();
    geo.setAttribute('position', new T.Float32BufferAttribute(this.pos, 3));
    geo.setAttribute('uv', new T.Float32BufferAttribute(this.uv, 2));
    geo.setAttribute('color', new T.Float32BufferAttribute(this.rgb, 3));
    geo.setIndex(this.idx);
    geo.computeVertexNormals();
    geo.computeBoundingBox();
    geo.computeBoundingSphere();
    const mesh = new T.Mesh(geo, mat);
    mesh.name = name;
    mesh.castShadow = opts?.castShadow ?? false;
    mesh.receiveShadow = opts?.receiveShadow ?? false;
    if (opts?.renderOrder !== undefined) mesh.renderOrder = opts.renderOrder;
    mesh.userData.dp3NoReflectiveOverride = true;
    parent.add(mesh);
    return mesh;
  }
}

function m(q: Q2Point): ThreePoint {
  return q2ToMetres(q);
}

function createFloodlightBankTexture(): T.CanvasTexture {
  const ctx = createCanvas(512, 256);
  ctx.fillStyle = '#1e2a36';
  ctx.fillRect(0, 0, 512, 256);
  for (let col = 0; col < 8; col++) {
    for (let row = 0; row < 4; row++) {
      const x = col * 64;
      const y = row * 64;
      ctx.fillStyle = '#9db1c4';
      ctx.fillRect(x + 4, y + 4, 56, 56);
      ctx.fillStyle = '#eef7ff';
      ctx.fillRect(x + 7, y + 7, 50, 50);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(x + 11, y + 11, 42, 42);
    }
  }
  return makeCanvasTexture(ctx, { tiled: false, srgb: true, anisotropy: 4 });
}

function createHaloTexture(): T.CanvasTexture {
  const ctx = createCanvas(256, 256);
  const grad = ctx.createRadialGradient(128, 128, 0, 128, 128, 128);
  grad.addColorStop(0, 'rgba(204,228,255,0.82)');
  grad.addColorStop(0.24, 'rgba(182,216,255,0.34)');
  grad.addColorStop(0.58, 'rgba(148,194,250,0.08)');
  grad.addColorStop(1, 'rgba(148,194,250,0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 256, 256);
  return makeCanvasTexture(ctx, { tiled: false, srgb: true, anisotropy: 1 });
}

function createCatchMeshTexture(): T.CanvasTexture {
  const ctx = createCanvas(256, 256);
  ctx.fillStyle = '#2d3b48';
  ctx.fillRect(0, 0, 256, 256);
  ctx.globalCompositeOperation = 'destination-in';
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 2.0;
  ctx.beginPath();
  for (let x = -256; x <= 512; x += 32) {
    ctx.moveTo(x, 0);
    ctx.lineTo(x + 256, 256);
    ctx.moveTo(x, 0);
    ctx.lineTo(x - 256, 256);
  }
  ctx.stroke();
  return makeCanvasTexture(ctx, { tiled: true, srgb: true, anisotropy: 4 });
}

/**
 * Adds a corner stadium floodlight truss strictly OUTSIDE the playable arena envelope.
 */
function addCornerFloodTower(
  steel: GeometryBatch,
  banks: GeometryBatch,
  halos: GeometryBatch,
  qx: number,
  qy: number,
): void {
  const baseZ = 448;
  const topZ = 1152;
  const towerSteel = 0x7e8c98;
  const darkTrim = 0x2a3642;

  // 3 vertical welded legs positioned strictly outside the outer walls
  const offsets: [number, number][] = [
    [-28, -28],
    [28, -28],
    [0, 32],
  ];
  for (const [ox, oy] of offsets) {
    steel.beam(m([qx + ox, qy + oy, baseZ]), m([qx + ox * 0.78, qy + oy * 0.78, topZ]), 0.16, towerSteel);
  }
  // Cross-bracing bays
  const tiers = 7;
  for (let t = 0; t < tiers; t++) {
    const z0 = baseZ + ((topZ - baseZ) * t) / tiers;
    const z1 = baseZ + ((topZ - baseZ) * (t + 1)) / tiers;
    const s0 = 1 - (0.22 * t) / tiers;
    const s1 = 1 - (0.22 * (t + 1)) / tiers;
    for (let k = 0; k < 3; k++) {
      const a = offsets[k];
      const b = offsets[(k + 1) % 3];
      steel.beam(m([qx + a[0] * s0, qy + a[1] * s0, z0]), m([qx + b[0] * s0, qy + b[1] * s0, z0]), 0.09, towerSteel);
      steel.beam(m([qx + a[0] * s0, qy + a[1] * s0, z0]), m([qx + b[0] * s1, qy + b[1] * s1, z1]), 0.075, towerSteel);
    }
  }

  // Aimed LED light bank facing central launch spine (-256, 0, 128)
  const center = new T.Vector3(...m([qx, qy, topZ]));
  const target = new T.Vector3(...m([-256, 0, 128]));
  const fwd = target.clone().sub(center).normalize();
  const right = new T.Vector3().crossVectors(new T.Vector3(0, 1, 0), fwd).normalize();
  const up = new T.Vector3().crossVectors(fwd, right).normalize();

  const panelPt = (u: number, v: number, d: number): ThreePoint => [
    center.x + right.x * u + up.x * v + fwd.x * d,
    center.y + right.y * u + up.y * v + fwd.y * d,
    center.z + right.z * u + up.z * v + fwd.z * d,
  ];

  // Housing backplate + top/bottom visors
  steel.quad(panelPt(-3.1, -1.5, -0.25), panelPt(3.1, -1.5, -0.25), panelPt(3.1, 1.5, -0.25), panelPt(-3.1, 1.5, -0.25), darkTrim);
  steel.beam(panelPt(-3.1, 1.5, -0.1), panelPt(3.1, 1.5, -0.1), 0.24, darkTrim);
  steel.beam(panelPt(-3.1, -1.5, -0.1), panelPt(3.1, -1.5, -0.1), 0.24, towerSteel);

  // Emitter face + wide soft diffusion halo
  banks.quad(panelPt(-2.9, -1.3, 0.05), panelPt(2.9, -1.3, 0.05), panelPt(2.9, 1.3, 0.05), panelPt(-2.9, 1.3, 0.05), WHITE);
  halos.quad(panelPt(-9.5, -6.5, 0.35), panelPt(9.5, -6.5, 0.35), panelPt(9.5, 6.5, 0.35), panelPt(-9.5, 6.5, 0.35), WHITE);
}

/**
 * Adds a high steel tension sky-arch strictly above the sealed indoor base roof (`|y| >= 864`, `z >= 736`),
 * completely outside the open courtyard airspace and every jump arc.
 */
function addRooftopSkyArch(steel: GeometryBatch, qy: number, teamAccent: number): void {
  const xMin = -1792;
  const xMax = 1280;
  const steps = 14;
  const baseZ = 736;
  const peakRise = 280;
  const archPt = (t: number, dy: number, dz: number): ThreePoint => {
    const x = xMin + (xMax - xMin) * t;
    const rise = Math.sin(t * Math.PI) * peakRise;
    return m([x, qy + dy, baseZ + rise + dz]);
  };
  for (let i = 0; i < steps; i++) {
    const t0 = i / steps;
    const t1 = (i + 1) / steps;
    steel.beam(archPt(t0, -18, 0), archPt(t1, -18, 0), 0.24, 0x8997a3);
    steel.beam(archPt(t0, 18, 0), archPt(t1, 18, 0), 0.24, 0x8997a3);
    steel.beam(archPt(t0, 0, 24), archPt(t1, 0, 24), 0.18, teamAccent);
    steel.beam(archPt(t0, -18, 0), archPt(t0, 18, 0), 0.12, 0x62707c);
    steel.beam(archPt(t0, -18, 0), archPt(t0, 0, 24), 0.1, 0x6f7e8a);
    steel.beam(archPt(t0, 18, 0), archPt(t0, 0, 24), 0.1, 0x6f7e8a);
  }
  // Vertical base anchor legs seated on the outer parapet corners
  for (const xEnd of [xMin, xMax]) {
    steel.beam(m([xEnd, qy - 18, 704]), m([xEnd, qy - 18, baseZ]), 0.3, 0x4b5864);
    steel.beam(m([xEnd, qy + 18, 704]), m([xEnd, qy + 18, baseZ]), 0.3, 0x4b5864);
  }
}

/**
 * Adds flush (<= 0.025 m) non-colliding architectural ramp coping rails & landing/flag bezels
 * directly onto existing solid BSP ramp crests and platforms with zero corridor protrusion.
 */
function addFlushMovementCues(cues: GeometryBatch): void {
  const copingSilver = 0xe8f1f8;
  const limeSafety = 0xd9f252;
  const redAccent = 0xe8424a;
  const blueAccent = 0x2a94ff;

  // 1. Hero Central Launch Spine Apex Coping Rail (x = -256, y in [-504, 504], z = 100.35)
  cues.beam(m([-256, -504, 100.35]), m([-256, 504, 100.35]), 0.08, copingSilver, 0.02);
  cues.beam(m([-256, -496, 100.55]), m([-256, 496, 100.55]), 0.04, limeSafety, 0.015);

  // 2. High Mid-Jump Steel Ramp Takeoff Lips (pball/metal5_8 crests at z = 320.3)
  cues.beam(m([0, 450, 320.3]), m([0, 574, 320.3]), 0.09, limeSafety, 0.02);
  cues.beam(m([-512, -574, 320.3]), m([-512, -450, 320.3]), 0.09, limeSafety, 0.02);

  // 3. Side Mid-Wing Ramp-to-Pad Entry Coping (Red x=-1184, Blue x=672, z=160.3)
  cues.beam(m([-1184, -158, 160.3]), m([-1184, 158, 160.3]), 0.075, redAccent, 0.02);
  cues.beam(m([672, -158, 160.3]), m([672, 158, 160.3]), 0.075, blueAccent, 0.02);

  // 4. Flag Capture Pedestal Flush Bezel Collars (z = 96.3, outer edges of 128x128 flag decks)
  const addFlagCollar = (x0: number, x1: number, y0: number, y1: number, tint: number) => {
    const z = 96.35;
    cues.beam(m([x0, y0, z]), m([x1, y0, z]), 0.09, tint, 0.02);
    cues.beam(m([x1, y0, z]), m([x1, y1, z]), 0.09, tint, 0.02);
    cues.beam(m([x1, y1, z]), m([x0, y1, z]), 0.09, tint, 0.02);
    cues.beam(m([x0, y1, z]), m([x0, y0, z]), 0.09, tint, 0.02);
  };
  addFlagCollar(-702, -578, 1730, 1854, redAccent);
  addFlagCollar(66, 190, -1854, -1730, blueAccent);
}

/**
 * Adds distant exterior athletic-park horizon pylons & silhouette ring strictly >= 28 m
 * beyond the outermost arena walls so airborne jumps enjoy rich spatial depth & parallax.
 */
function addHorizonSilhouetteRing(horizon: GeometryBatch): void {
  const cx = -256;
  const ringDistX = 2400;
  const ringDistY = 2750;
  const towerColor = 0x5c6d7e;
  const trimColor = 0x7b8c9d;

  // 16 subtle architectural skyline pylons & perimeter park light poles outside the complex
  for (let i = 0; i < 16; i++) {
    const ang = (i / 16) * Math.PI * 2 + 0.18;
    const qx = cx + Math.cos(ang) * (ringDistX + (i % 3) * 420);
    const qy = Math.sin(ang) * (ringDistY + ((i + 1) % 3) * 380);
    const hM = 20 + (i % 4) * 7;
    const wM = 4.5 + (i % 3) * 2.2;
    const [tx, , tz] = m([qx, qy, 0]);
    horizon.box(tx, hM * 0.5, tz, wM, hM, wM * 0.8, i % 2 === 0 ? towerColor : trimColor);
  }
}

export interface AirtimePropsHandle {
  setTime(mode: AirtimeTime): void;
  setLow(low: boolean): void;
}

/**
 * Mounts Airtime's non-colliding perimeter atmosphere, corner floodlight masts,
 * rooftop sky arches, catch-netting, distant horizon silhouettes, and flush ramp cues.
 * Every transparent mesh carries explicit `renderOrder > 0` so `ae36415` paint decals
 * (`renderOrder = 0`) never Z-sort behind Airtime atmosphere layers.
 */
export function mountAirtimeProps(
  root: T.Group,
  ownTex: <A extends T.Texture>(t: A) => A,
  ownMat: <M extends T.Material>(m: M) => M,
): AirtimePropsHandle {
  const steel = new GeometryBatch();
  const cues = new GeometryBatch();
  const banks = new GeometryBatch();
  const halos = new GeometryBatch();
  const netting = new GeometryBatch();
  const horizon = new GeometryBatch();

  // 1. Four outer corner floodlight truss towers (strictly outside arena envelope!)
  addCornerFloodTower(steel, banks, halos, -1824, 768);
  addCornerFloodTower(steel, banks, halos, -1824, -768);
  addCornerFloodTower(steel, banks, halos, 1312, 768);
  addCornerFloodTower(steel, banks, halos, 1312, -768);

  // 2. Twin North/South rooftop sky arches strictly over sealed indoor base roofs
  addRooftopSkyArch(steel, 864, 0xdc3c44);
  addRooftopSkyArch(steel, -864, 0x268ef5);

  // 3. Outer parapet perimeter safety catch-netting (strictly at z = 704..784 outside courtyard walls)
  const netRuns: Array<[Q2Point, Q2Point, Q2Point, Q2Point, number]> = [
    [[-1744, -720, 704], [-1744, 720, 704], [-1744, 720, 784], [-1744, -720, 784], 18],
    [[1232, 720, 704], [1232, -720, 704], [1232, -720, 784], [1232, 720, 784], 18],
    [[-1744, 720, 704], [1232, 720, 704], [1232, 720, 784], [-1744, 720, 784], 36],
    [[1232, -720, 704], [-1744, -720, 704], [-1744, -720, 784], [1232, -720, 784], 36],
  ];
  for (const [a, b, c, d, repeatU] of netRuns) {
    netting.quad(m(a), m(b), m(c), m(d), WHITE, [0, 0, repeatU, 2]);
    // Top steel handrail cable on the outer parapet lip
    steel.beam(m(d), m(c), 0.08, 0x62717e);
  }

  // 4. Flush ramp-edge coping & flag pedestal bezels (<= 0.025m flush on solid BSP surfaces)
  addFlushMovementCues(cues);

  // 5. Distant horizon silhouette ring (toggled off in Low/360Hz RAW)
  addHorizonSilhouetteRing(horizon);

  const steelMat = ownMat(
    new T.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.52,
      metalness: 0.34,
      side: T.DoubleSide,
      envMapIntensity: 0.45,
    }),
  );
  steel.attach(root, 'Airtime • perimeter superstructure', steelMat, {
    castShadow: false,
    receiveShadow: true,
  });

  const cuesMat = ownMat(
    new T.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.36,
      metalness: 0.25,
      emissive: new T.Color(0x283238),
      emissiveIntensity: 0.35,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    }),
  );
  cues.attach(root, 'Airtime • movement cues', cuesMat, {
    castShadow: false,
    receiveShadow: false,
  });

  const bankTex = ownTex(createFloodlightBankTexture());
  const bankMat = ownMat(new T.MeshBasicMaterial({ map: bankTex, side: T.DoubleSide }));
  bankMat.color.setRGB(1.45, 1.56, 1.72);
  const bankMesh = banks.attach(root, 'Airtime • floodlight banks', bankMat);

  const haloTex = ownTex(createHaloTexture());
  const haloMat = ownMat(
    new T.MeshBasicMaterial({
      map: haloTex,
      blending: T.AdditiveBlending,
      transparent: true,
      opacity: 0.76,
      depthWrite: false,
      side: T.DoubleSide,
      fog: false,
    }),
  );
  // Explicit renderOrder > 0 so ae36415 paint splats (renderOrder = 0) never Z-sort behind halos
  const haloMesh = halos.attach(root, 'Airtime • floodlight halos', haloMat, { renderOrder: 3 });

  const netTex = ownTex(createCatchMeshTexture());
  const netMat = ownMat(
    new T.MeshBasicMaterial({
      map: netTex,
      color: 0xcfdbe4,
      transparent: true,
      opacity: 0.62,
      depthWrite: false,
      side: T.DoubleSide,
    }),
  );
  // Explicit renderOrder > 0 so ae36415 paint decals (renderOrder = 0) never conflict
  const netMesh = netting.attach(root, 'Airtime • parapet netting', netMat, { renderOrder: 2 });

  const horizonMat = ownMat(
    new T.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.9,
      metalness: 0.08,
      envMapIntensity: 0.25,
    }),
  );
  const horizonMesh = horizon.attach(root, 'Airtime • horizon skyline', horizonMat);

  let currentMode: AirtimeTime = 'day';
  let isLow = false;

  const syncVisibility = () => {
    const lit = currentMode !== 'day';
    bankMesh.visible = true;
    bankMat.color.setRGB(lit ? 1.6 : 0.72, lit ? 1.7 : 0.78, lit ? 1.85 : 0.86);
    haloMesh.visible = lit && !isLow;
    netMesh.visible = !isLow;
    horizonMesh.visible = !isLow;
    cuesMat.emissiveIntensity = currentMode === 'night' ? 0.55 : currentMode === 'dusk' ? 0.42 : 0.26;
  };
  syncVisibility();

  return {
    setTime(mode: AirtimeTime) {
      currentMode = mode;
      syncVisibility();
    },
    setLow(low: boolean) {
      isLow = low;
      syncVisibility();
    },
  };
}
