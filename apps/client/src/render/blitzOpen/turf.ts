import * as T from 'three/webgpu';
import { normalMap, texture, vec2 } from 'three/tsl';
import { canvas, seeded, surfaceTexture } from './geometry.js';

const density = 32,
  W = 48 * density,
  H = 37 * density;

function fineGrass(rand: () => number) {
  const n = 256;
  const data = new Uint8Array(n * n * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = 42 + rand() * 171;
    data[i + 1] = 46 + rand() * 163;
    data[i + 2] = 227;
    data[i + 3] = 106 + rand() * 78;
  }
  // Four metres squared of tapered fibres. Put brightness in the normal
  // texture's alpha so the fine pattern filters to its average down a lane.
  for (let j = 0; j < 22500; j++) {
    const x = rand() * n,
      y = rand() * n,
      h = 1.4 + rand() * 3.7;
    const angle = rand() * Math.PI * 2,
      dx = Math.cos(angle),
      dy = Math.sin(angle);
    const pale = rand() * 114;
    for (let k = 0; k < h; k++) {
      const i = ((Math.floor(y + k * dy) & 255) * n + (Math.floor(x + k * dx) & 255)) * 4;
      data[i] = 127 + 61 * dx + rand() * 28;
      data[i + 1] = 127 + 61 * dy + rand() * 28;
      data[i + 3] = 36 + pale + (k / h) * 104;
    }
  }
  const tex = new T.DataTexture(data, n, n, T.RGBAFormat);
  tex.wrapS = tex.wrapT = T.RepeatWrapping;
  tex.repeat.set(24, 18.5);
  tex.magFilter = T.LinearFilter;
  tex.minFilter = T.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

function baseTurf(ctx: CanvasRenderingContext2D, rand: () => number) {
  const img = ctx.createImageData(W, H),
    data = img.data;
  const values = new Float32Array(128 * 128);
  for (let i = 0; i < values.length; i++) values[i] = rand() - 0.5;
  const f = (u: number, v: number) => values[(u & 127) + ((v & 127) << 7)];
  const noise = (u: number, v: number) => {
    const x = u | 0,
      y = v | 0,
      a = u - x,
      b = v - y;
    return (f(x, y) * (1 - a) + f(x + 1, y) * a) * (1 - b) + (f(x, y + 1) * (1 - a) + f(x + 1, y + 1) * a) * b;
  };
  const mown = new Float32Array(W);
  for (let x = 0; x < W; x++) {
    const t = x / density - 24;
    mown[x] = Math.tanh(6 * Math.sin((Math.PI * t) / 4)) * 8.1 + rand() * 3.6 - 1.8;
  }
  for (let y = 0, i = 0; y < H; y++) {
    const stripe = Math.tanh(7 * Math.sin((Math.PI * (y / density - 18.5)) / 4)) * 2;
    for (let x = 0; x < W; x++, i += 4) {
      const age =
        noise(x * 0.007, y * 0.007) * 15 + noise(x * 0.024, y * 0.024) * 11 + noise(x * 0.14, y * 0.14) * 9;
      const grass = (rand() + rand() - 1) * 28 + noise(x * 0.45, y * 0.28) * 22;
      const shade = age + mown[x] + stripe + grass;
      const straw = Math.max(0, age - 3) * 3.8 + (rand() > 0.96 ? rand() * 44 : 0);
      data[i] = 93 + shade + straw;
      data[i + 1] = 130 + shade * 1.18 + straw * 0.29;
      data[i + 2] = 66 + shade * 0.76 + straw * 0.48;
      data[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
}

// Orthographic footprints from real cover, with a soft contact shadow and
// a much wider dry wear halo. These are baked once, outside the frame loop.
function footprints(ctx: CanvasRenderingContext2D, meshes: Map<string, T.Mesh>) {
  const mask = canvas(W, H);
  mask.fillStyle = '#182b1f';
  mask.strokeStyle = '#182b1f';
  mask.lineWidth = 2;
  mask.save();
  mask.translate(W / 2, H / 2);
  mask.scale(density, density);
  mask.lineWidth = 0.035;
  for (const [key, obj] of meshes) {
    if (!/\/(?:brick[12]_1|[rb]_brt1|uwall1_4|grave03_4)$/.test(key)) continue;
    const g = obj.geometry,
      p = g.getAttribute('position'),
      idx = g.index;
    for (let j = 0; j < (idx?.count ?? p.count); j += 3) {
      mask.beginPath();
      for (let n = 0; n < 3; n++) {
        const id = idx?.getX(j + n) ?? j + n;
        mask.lineTo(p.getX(id), p.getZ(id));
      }
      mask.closePath();
      mask.fill();
      mask.stroke();
    }
  }
  mask.restore();
  ctx.save();
  ctx.globalAlpha = 0.25;
  ctx.filter = 'blur(33px)';
  ctx.drawImage(mask.canvas, 0, 0);
  ctx.globalAlpha = 0.52;
  ctx.filter = 'blur(6px)';
  ctx.drawImage(mask.canvas, 0, 0);
  ctx.globalAlpha = 0.27;
  ctx.filter = 'blur(2px)';
  ctx.drawImage(mask.canvas, 0, 0);
  ctx.restore();
}

function markings(ctx: CanvasRenderingContext2D, rand: () => number) {
  ctx.save();
  ctx.translate(W / 2, H / 2);
  ctx.scale(density, density);
  ctx.strokeStyle = 'rgba(240,243,213,.79)';
  ctx.fillStyle = 'rgba(242,245,224,.72)';
  ctx.lineWidth = 0.09;
  ctx.strokeRect(-23.32, -17.82, 46.64, 35.64);
  const line = (x: number, z: number, xx: number, zz: number) => {
    ctx.beginPath();
    ctx.moveTo(x, z);
    ctx.lineTo(xx, zz);
    ctx.stroke();
  };
  ctx.lineWidth = 0.068;
  ctx.beginPath();
  ctx.arc(0, 0, 3.9, 0, Math.PI * 2);
  ctx.stroke();
  ctx.lineWidth = 0.135;
  for (let i = 0; i < 4; i++) {
    ctx.beginPath();
    ctx.arc(0, 0, 1.51, 0.1, Math.PI / 2 - 0.1);
    ctx.stroke();
    ctx.rotate(Math.PI / 2);
  }
  ctx.lineWidth = 0.105;
  for (let side = 0; side < 2; side++) {
    for (let i = -5; i <= 5; i++) {
      const x = i * 4;
      line(x, 17.82, x, i === 0 ? 15.9 : 17.15);
      if (Math.abs(i) !== 4) {
        line(x, 13.22, x, 13.6);
        line(x - 0.185, 13.41, x + 0.185, 13.41);
      }
    }
    for (let i = -4; i <= 4; i++) line(23.32, i * 4, 22.76, i * 4);
    ctx.lineWidth = 0.07;
    ctx.setLineDash([0.32, 0.62]);
    line(0, 4.18, 0, 15.8);
    ctx.setLineDash([]);
    ctx.lineWidth = 0.1;
    for (let n = 0; n < 5; n++) {
      const v = 20.2 + n * 0.39;
      line(v, -4.2, v, -4.65);
      line(v, 4.2, v, 4.65);
    }
    ctx.rotate(Math.PI);
  }
  ctx.restore();
  ctx.save();
  for (let j = 0; j < 7200; j++) {
    const x = rand() * W,
      y = rand() * H;
    ctx.fillStyle = rand() < 0.5 ? '#ebda853a' : '#28361836';
    ctx.fillRect(x, y, rand() * 1.4 + 0.5, rand() * 3 + 1);
  }
  ctx.restore();
}

// Project the existing cover from four stadium banks. This canvas pass is
// independent of view and runs once at map load, never on a player or a ball.
function lightPool(ctx: CanvasRenderingContext2D, meshes: Map<string, T.Mesh>) {
  for (const sx of [-1, 1])
    for (const sz of [-1, 1]) {
      const lx = sx * 24.2,
        lz = sz * 23.46,
        lh = 13.83;
      const mask = canvas(W / 2, H / 2);
      mask.save();
      mask.translate(W / 4, H / 4);
      mask.scale(density / 2, density / 2);
      mask.fillStyle = '#081127';
      for (const [name, mesh] of meshes) {
        if (!/\/(?:brick[12]_1|[rb]_brl1|uwall1_4|grave03_4|wood1_1)$/.test(name)) continue;
        const g = mesh.geometry,
          p = g.getAttribute('position'),
          idx = g.index;
        for (let j = 0; j < (idx?.count ?? p.count); j += 3) {
          mask.beginPath();
          for (let z = 0; z < 3; z++) {
            const i = idx?.getX(j + z) ?? j + z;
            const k = lh / (lh - p.getY(i) - 0.25);
            mask.lineTo(lx + (p.getX(i) - lx) * k, lz + (p.getZ(i) - lz) * k);
          }
          mask.closePath();
          mask.fill();
        }
      }
      mask.restore();
      const x = W * 0.5 + sx * W * 0.39,
        y = H * 0.5 + sz * H * 0.39;
      const hot = ctx.createRadialGradient(x, y, 2, x, y, W * 0.52);
      hot.addColorStop(0, 'rgba(222,251,246,.22)');
      hot.addColorStop(0.74, 'rgba(143,181,250,.063)');
      hot.addColorStop(1, 'rgba(112,163,235,0)');
      ctx.save();
      ctx.globalCompositeOperation = 'overlay';
      ctx.fillStyle = hot;
      ctx.fillRect(0, 0, W, H);
      ctx.globalCompositeOperation = 'source-over';
      ctx.filter = 'blur(4px)';
      ctx.globalAlpha = 0.25;
      ctx.drawImage(mask.canvas, 0, 0, W, H);
      ctx.restore();
    }
}
export function pitch(meshes: Map<string, T.Mesh>, dusk: boolean) {
  const rand = seeded(39758);
  const ctx = canvas(W, H);
  baseTurf(ctx, rand);
  markings(ctx, rand);
  footprints(ctx, meshes);
  if (dusk) lightPool(ctx, meshes);
  const map = surfaceTexture(ctx),
    detail = fineGrass(rand);
  const material = new T.MeshStandardNodeMaterial({
    map,
    normalMap: detail,
    metalness: 0,
    roughness: 0.93,
    envMapIntensity: 0.28,
  });
  const fibre = texture(detail);
  material.colorNode = texture(map).rgb.mul(fibre.a.mul(0.92).add(0.52));
  material.normalNode = normalMap(fibre.rgb, vec2(0.56, 0.56));
  return material;
}
