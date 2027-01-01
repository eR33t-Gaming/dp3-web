import * as T from 'three/webgpu';

export type Point = [number, number, number];
export type Surface = (across: number, height: number, out: number) => Point;
export type Uv = [number, number, number, number];

export function seeded(seed: number) {
  return () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

// Field-local metres. The playing surface is y = 0 here, at -8 units in Blitz.
export const sides: { at: Surface; span: number; end: boolean; blue: boolean }[] = [
  { at: (x, h, d) => [x, h, -18.5 - d], span: 48, end: false, blue: false },
  { at: (x, h, d) => [24 + d, h, x], span: 37, end: true, blue: true },
  { at: (x, h, d) => [-x, h, 18.5 + d], span: 48, end: false, blue: false },
  { at: (x, h, d) => [-24 - d, h, -x], span: 37, end: true, blue: false },
];

export function canvas(w: number, h: number): CanvasRenderingContext2D {
  const el = document.createElement('canvas');
  el.width = w;
  el.height = h;
  const ctx = el.getContext('2d');
  if (!ctx) throw new Error('No canvas context for Blitz');
  return ctx;
}

export function surfaceTexture(ctx: CanvasRenderingContext2D, tiled = false) {
  const tex = new T.CanvasTexture(ctx.canvas);
  tex.colorSpace = T.SRGBColorSpace;
  tex.anisotropy = 8;
  if (tiled) tex.wrapS = tex.wrapT = T.RepeatWrapping;
  return tex;
}

const white = 0xffffff;
const unitUv: Uv = [0, 0, 1, 1];

// Collect large groups of static details into a single indexed mesh per finish.
export class Batch {
  private pos: number[] = [];
  private rgb: number[] = [];
  private uv: number[] = [];
  private idx: number[] = [];
  private colors = new Map<number, T.Color>();
  private flutter?: number[];

  // Store optional vertex weights on the same print batch as fixed boards.
  // Only a pennant's loose edge may move. Other vertices stay at rest.
  cloth(weights: readonly Point[]) {
    if (!this.flutter) this.flutter = [];
    while (this.flutter.length < this.pos.length - weights.length * 3) this.flutter.push(0);
    for (const v of weights) this.flutter.push(...v);
  }

  quad(a: Point, b: Point, c: Point, d: Point, tint = white, rect: Uv = unitUv) {
    const i = this.pos.length / 3;
    this.pos.push(...a, ...b, ...c, ...d);
    const [u, v, s, t] = rect;
    this.uv.push(u, v, s, v, s, t, u, t);
    let color = this.colors.get(tint);
    if (!color) this.colors.set(tint, (color = new T.Color(tint)));
    for (let j = 0; j < 4; j++) this.rgb.push(color.r, color.g, color.b);
    this.idx.push(i, i + 1, i + 2, i + 2, i + 3, i);
  }

  panel(p: Surface, x: number, h: number, d: number, w: number, height: number, color: number, uv?: Uv) {
    const l = x - w * 0.5,
      r = x + w * 0.5;
    this.quad(p(l, h, d), p(r, h, d), p(r, h + height, d), p(l, h + height, d), color, uv);
  }

  // Post, cable or strut. Width and depth are measured across its cross section.
  beam(a: Point, b: Point, width: number, tint: number, depth = width) {
    const axis = new T.Vector3(...b).sub(new T.Vector3(...a)).normalize();
    const up = Math.abs(axis.y) > 0.999 ? new T.Vector3(0, 0, 1) : new T.Vector3(0, 1, 0);
    const x = new T.Vector3()
      .crossVectors(axis, up)
      .normalize()
      .multiplyScalar(width * 0.5);
    const y = new T.Vector3()
      .crossVectors(axis, x)
      .normalize()
      .multiplyScalar(depth * 0.5);
    const f = (o: Point, i: number, j: number): Point => [
      o[0] + i * x.x + j * y.x,
      o[1] + i * x.y + j * y.y,
      o[2] + i * x.z + j * y.z,
    ];
    const A = f(a, -1, -1),
      B = f(a, 1, -1),
      C = f(a, 1, 1),
      D = f(a, -1, 1);
    const E = f(b, -1, -1),
      F = f(b, 1, -1),
      G = f(b, 1, 1),
      H = f(b, -1, 1);
    this.quad(A, D, C, B, tint);
    this.quad(E, F, G, H, tint);
    this.quad(A, B, F, E, tint);
    this.quad(B, C, G, F, tint);
    this.quad(C, D, H, G, tint);
    this.quad(D, A, E, H, tint);
  }

  post(at: Point, toY: number, radius: number, tint: number, steps = 8, topRadius = radius) {
    const [x, h, z] = at;
    const rim = (i: number, y: number, r: number): Point => {
      const a = (2 * Math.PI * i) / steps;
      return [x + r * Math.cos(a), y, z + r * Math.sin(a)];
    };
    for (let i = 0; i < steps; ++i) {
      this.quad(
        rim(i + 1, h, radius),
        rim(i, h, radius),
        rim(i, toY, topRadius),
        rim(i + 1, toY, topRadius),
        tint,
      );
    }
  }

  attach(root: T.Group, name: string, mat: T.Material, cast = false, receive = false) {
    const geo = new T.BufferGeometry();
    geo.setAttribute('position', new T.Float32BufferAttribute(this.pos, 3));
    geo.setAttribute('uv', new T.Float32BufferAttribute(this.uv, 2));
    geo.setAttribute('color', new T.Float32BufferAttribute(this.rgb, 3));
    if (this.flutter) {
      while (this.flutter.length < this.pos.length) this.flutter.push(0);
      geo.setAttribute('aFlutter', new T.Float32BufferAttribute(this.flutter, 3));
    }
    geo.setIndex(this.idx);
    geo.computeVertexNormals();
    const mesh = new T.Mesh(geo, mat);
    mesh.name = name;
    mesh.castShadow = cast;
    mesh.receiveShadow = receive;
    root.add(mesh);
    return mesh;
  }
}
