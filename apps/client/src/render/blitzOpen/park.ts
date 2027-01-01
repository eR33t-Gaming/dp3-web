import * as T from 'three/webgpu';
import { Batch, canvas, seeded, sides, surfaceTexture, type Point } from './geometry.js';

// Build a small set of distant tree silhouettes. The background has no physics,
// dynamic lights, update loop or external texture requests.
function windbreak() {
  const ctx = canvas(1536, 768),
    rand = seeded(671);
  const greens = ['#243831', '#2b4237', '#39543e', '#466446', '#536f48', '#618057', '#789256', '#8e9d60'];
  const leaf = (x: number, y: number, w: number, light: number) => {
    const value = Math.max(0, Math.min(7, Math.floor(light)));
    ctx.fillStyle = greens[value];
    ctx.beginPath();
    ctx.ellipse(x, y, w, w * (0.38 + rand() * 0.42), rand() * 1.8 - 0.9, 0, Math.PI * 2);
    ctx.fill();
  };
  for (let tree = 0; tree < 4; tree++) {
    ctx.save();
    ctx.translate(tree * 384 + 192, 0);
    ctx.beginPath();
    ctx.rect(-189, 3, 378, 765);
    ctx.clip();
    ctx.strokeStyle = '#3e3b31';
    ctx.lineWidth = 8;
    ctx.beginPath();
    ctx.moveTo(0, 769);
    ctx.lineTo(-2, 116);
    ctx.stroke();
    if (tree < 2) {
      for (let i = 62; i >= 0; i--) {
        const v = i / 62,
          width = (tree === 0 ? 159 : 113) * (v * 0.95 + 0.07);
        const y = 29 + v * 664,
          d = rand() * 2 - 1;
        for (const sign of [-1, 1]) {
          const tip = width * (0.65 + rand() * 0.45) * sign;
          const shade = 2.3 - 0.8 * sign + 1.8 * d + (1 - v) * 0.86;
          for (let j = 0; j < 94; j++) {
            const u = rand();
            leaf(
              tip * u + (rand() - 0.5) * 14,
              y + u * 32 + rand() * 26 + (1 - u) * rand() * 30,
              (1 - u) * 7 + rand() * 6 + 1,
              shade + rand() * 2 - u * 0.5,
            );
          }
        }
      }
    } else {
      const clusters = Array.from({ length: 105 }, () => {
        const a = rand() * Math.PI * 2,
          r = Math.sqrt(rand());
        return { x: Math.cos(a) * r * 126, y: Math.sin(a) * r * 244 + 330, r: 28 + rand() * 30 };
      });
      for (const { x, y } of clusters) {
        ctx.beginPath();
        ctx.moveTo(0, 610);
        ctx.lineTo(x * 0.4, Math.min(550, y + 145));
        ctx.lineTo(x, y);
        ctx.lineWidth = 4;
        ctx.stroke();
      }
      clusters.sort((a, b) => b.y - a.y);
      for (const { x, y, r } of clusters) {
        const variation = rand() * 3 - 1;
        for (let j = 0; j < 132; j++) {
          const a = rand() * Math.PI * 2,
            rr = Math.sqrt(rand()),
            dx = rr * Math.cos(a),
            dy = rr * Math.sin(a);
          const l = 2.3 + variation - x * 0.009 - y * 0.0018 - dx * 1.05 - dy * 1.8;
          leaf(x + dx * r, y + dy * r * 1.15, rand() * 7 + 3, l + rand() * 1.45);
        }
      }
    }
    ctx.restore();
  }
  return surfaceTexture(ctx);
}

export function addPark(root: T.Group) {
  const trees = new Batch(),
    terrain = new Batch(),
    rand = seeded(7331);
  for (const { at: p, span } of sides) {
    // Concrete apron and safety corridor outside the original perimeter.
    for (const [inner, outer, color] of [
      [0, 2.13, 0x435060],
      [2.13, 2.22, 0xb8bdab],
      [2.22, 5.7, 0x747d81],
      [5.7, 12, 0x434d52],
      [12, 17, 0x516445],
    ]) {
      const a = span / 2 + inner,
        b = span / 2 + outer;
      terrain.quad(p(-a, -0.013, inner), p(a, -0.013, inner), p(b, -0.013, outer), p(-b, -0.013, outer), color);
    }
    const count = 32;
    const land = (n: number, k: number): Point => {
      const d = [17, 31, 57, 106, 178][k],
        h = [0, 1.5, 5, 5, -9][k];
      const t = n / count;
      const rolling =
        k === 0 ? 0 : Math.sin(t * Math.PI) * (Math.sin(t * 16 + k * 3) + 0.54 * Math.cos(29 * t)) * (k * 0.74);
      return p((t - 0.5) * (span + 2 * d), h + rolling - 0.013, d);
    };
    for (let k = 0; k < 4; k++)
      for (let n = 0; n < count; n++) {
        const base = [0x576f49, 0x4b6847, 0x46664d, 0x536b4d][k];
        terrain.quad(land(n, k), land(n + 1, k), land(n + 1, k + 1), land(n, k + 1), base);
      }
    for (let row = 0; row < 3; row++) {
      const d0 = [28, 48, 78][row];
      const count = [18, 28, 44][row];
      for (let i = 0; i < count; i++) {
        const d = d0 + rand() * 12;
        const t = (i + rand()) / count,
          u = (t - 0.5) * (span + d * 2);
        const h = (row === 0 ? 4.2 : 7.5) + rand() * (row === 0 ? 7 : 12) + Math.cos(14 * t + row) * 2.1;
        const k = rand() < 0.4 ? (rand() > 0.7 ? 1 : 0) : rand() > 0.5 ? 3 : 2;
        const w = h * (k < 2 ? 0.32 : 0.63),
          y = row === 0 ? -0.4 : 1;
        const gray = 161 + Math.floor(rand() * 79),
          tint = (gray << 16) | (gray << 8) | gray;
        trees.quad(p(u - w, y, d), p(u + w, y, d), p(u + w, y + h, d), p(u - w, y + h, d), tint, [
          (k + 0.01) / 4,
          0,
          (k + 0.99) / 4,
          1,
        ]);
      }
    }
  }
  const grounds = terrain.attach(
    root,
    'Blitz • grounds',
    new T.MeshStandardMaterial({
      vertexColors: true,
      side: T.DoubleSide,
      roughness: 0.98,
      envMapIntensity: 0.28,
    }),
    false,
    true,
  );
  const forest = trees.attach(
    root,
    'Blitz • windbreak',
    new T.MeshBasicMaterial({
      vertexColors: true,
      map: windbreak(),
      side: T.DoubleSide,
      alphaTest: 0.44,
    }),
  );
  return (lit: boolean) => {
    (forest.material as T.MeshBasicMaterial).color.set(lit ? 0x62668d : 0xffffff);
    (grounds.material as T.MeshStandardMaterial).color.set(lit ? 0x8693ab : 0xffffff);
  };
}
