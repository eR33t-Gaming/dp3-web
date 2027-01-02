import * as T from 'three/webgpu';

export function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

export function createCanvas(width: number, height: number): CanvasRenderingContext2D {
  const el = document.createElement('canvas');
  el.width = width;
  el.height = height;
  const ctx = el.getContext('2d');
  if (!ctx) throw new Error('No canvas context for Airtime');
  return ctx;
}

export function makeCanvasTexture(
  ctx: CanvasRenderingContext2D,
  opts?: { tiled?: boolean; srgb?: boolean; anisotropy?: number },
): T.CanvasTexture {
  const tex = new T.CanvasTexture(ctx.canvas);
  tex.colorSpace = opts?.srgb === false ? T.NoColorSpace : T.SRGBColorSpace;
  tex.anisotropy = opts?.anisotropy ?? 8;
  if (opts?.tiled !== false) {
    tex.wrapS = T.RepeatWrapping;
    tex.wrapT = T.RepeatWrapping;
  }
  tex.needsUpdate = true;
  return tex;
}

/**
 * Generates a tileable desaturated patina overlay (faded chalky paint ghosts,
 * matte cleat scuffs, and subtle rubber skid arcs). Low saturation and gentle
 * opacity guarantee fresh, vivid live paintball decals always pop dramatically.
 */
export function createPatinaTexture(): T.CanvasTexture {
  const size = 512;
  const ctx = createCanvas(size, size);
  const rand = createRng(42079);

  const ellipse = (x: number, y: number, rx: number, ry: number, rot: number) => {
    ctx.beginPath();
    ctx.ellipse(x, y, rx, ry, rot, 0, Math.PI * 2);
    ctx.fill();
  };

  // Subtle shoe/cleat skid marks & athletic scuff streaks
  for (let i = 0; i < 42; i++) {
    const x = rand() * size;
    const y = rand() * size;
    const len = 18 + rand() * 44;
    const ang = (rand() - 0.5) * 0.7;
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(ang);
    ctx.fillStyle = rand() < 0.65 ? 'rgba(42,48,56,0.16)' : 'rgba(214,218,220,0.12)';
    ctx.fillRect(-len * 0.5, -1.5, len, 2.2 + rand() * 2.5);
    ctx.restore();
  }

  // Muted desaturated ghost paint spots (strictly chalky, low-chroma earth/slate tones)
  const mutedTones = ['#bfb38f', '#8fa9a7', '#b4948c', '#a8adb2', '#c2ba9e', '#929ca6'];
  for (let c = 0; c < 14; c++) {
    const cx = 48 + rand() * (size - 96);
    const cy = 48 + rand() * (size - 96);
    ctx.fillStyle = mutedTones[c % mutedTones.length];
    const cluster = 2 + Math.floor(rand() * 4);
    for (let j = 0; j < cluster; j++) {
      ctx.save();
      const r = 3.5 + rand() ** 1.4 * 9;
      ctx.translate(cx + (rand() - 0.5) * 76, cy + (rand() - 0.5) * 64);
      ctx.globalAlpha = 0.16 + rand() * 0.18;
      ellipse(0, 0, r, r * (0.72 + rand() * 0.45), rand() * Math.PI);
      for (let d = 0; d < 12; d++) {
        const a = rand() * Math.PI * 2;
        const dist = r * (0.9 + rand() * 2.1);
        const dr = r * (0.08 + rand() * 0.18);
        ellipse(Math.cos(a) * dist, Math.sin(a) * dist, dr * 1.4, dr, a);
      }
      ctx.restore();
    }
  }

  // Erode edges so old patina reads weathered and matte rather than glossy fresh ink
  for (let i = 0; i < 2400; i++) {
    ctx.clearRect(rand() * size, rand() * size, 1 + rand() * 2.5, 1 + rand() * 3);
  }

  return makeCanvasTexture(ctx, { tiled: true, srgb: true, anisotropy: 4 });
}

/**
 * Generates a fine procedural tactile aggregate/grip normal map for concrete courts
 * and skatepark birch ramps (zero external texture files).
 */
export function createGripNormalTexture(seed = 8813): T.DataTexture {
  const n = 256;
  const rand = createRng(seed);
  const heights = new Float32Array(n * n);
  for (let i = 0; i < heights.length; i++) heights[i] = rand();

  const data = new Uint8Array(n * n * 4);
  for (let y = 0; y < n; y++) {
    const ym = (y - 1) & (n - 1);
    const yp = (y + 1) & (n - 1);
    for (let x = 0; x < n; x++) {
      const xm = (x - 1) & (n - 1);
      const xp = (x + 1) & (n - 1);
      const dx = (heights[y * n + xp] - heights[y * n + xm]) * 0.42;
      const dy = (heights[yp * n + x] - heights[ym * n + x]) * 0.42;
      const inv = 1 / Math.hypot(dx, dy, 1);
      const idx = (y * n + x) * 4;
      data[idx] = Math.round((dx * inv * 0.5 + 0.5) * 255);
      data[idx + 1] = Math.round((dy * inv * 0.5 + 0.5) * 255);
      data[idx + 2] = Math.round((inv * 0.5 + 0.5) * 255);
      data[idx + 3] = 255;
    }
  }
  const tex = new T.DataTexture(data, n, n, T.RGBAFormat);
  tex.colorSpace = T.NoColorSpace;
  tex.wrapS = T.RepeatWrapping;
  tex.wrapT = T.RepeatWrapping;
  tex.generateMipmaps = true;
  tex.minFilter = T.LinearMipmapLinearFilter;
  tex.magFilter = T.LinearFilter;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Generates a crisp anodized diamond-plate tread normal map for launch ramps (`metal2`, `metal5_8`).
 */
export function createDiamondPlateNormalTexture(): T.DataTexture {
  const n = 128;
  const h = new Float32Array(n * n);
  const cell = 32;
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const gx = Math.floor(x / cell);
      const gy = Math.floor(y / cell);
      const lx = (x % cell) / cell - 0.5;
      const ly = (y % cell) / cell - 0.5;
      const diag = (gx + gy) % 2 === 0;
      const u = diag ? (lx + ly) * 0.707 : (lx - ly) * 0.707;
      const v = diag ? (ly - lx) * 0.707 : (lx + ly) * 0.707;
      const pill = Math.max(0, 1 - (u * u) / 0.14 - (v * v) / 0.018);
      h[y * n + x] = Math.sqrt(pill);
    }
  }
  const data = new Uint8Array(n * n * 4);
  for (let y = 0; y < n; y++) {
    const ym = (y - 1) & (n - 1);
    const yp = (y + 1) & (n - 1);
    for (let x = 0; x < n; x++) {
      const xm = (x - 1) & (n - 1);
      const xp = (x + 1) & (n - 1);
      const dx = (h[y * n + xp] - h[y * n + xm]) * 1.15;
      const dy = (h[yp * n + x] - h[ym * n + x]) * 1.15;
      const inv = 1 / Math.hypot(dx, dy, 1);
      const idx = (y * n + x) * 4;
      data[idx] = Math.round((dx * inv * 0.5 + 0.5) * 255);
      data[idx + 1] = Math.round((dy * inv * 0.5 + 0.5) * 255);
      data[idx + 2] = Math.round((inv * 0.5 + 0.5) * 255);
      data[idx + 3] = 255;
    }
  }
  const tex = new T.DataTexture(data, n, n, T.RGBAFormat);
  tex.colorSpace = T.NoColorSpace;
  tex.wrapS = T.RepeatWrapping;
  tex.wrapT = T.RepeatWrapping;
  tex.generateMipmaps = true;
  tex.minFilter = T.LinearMipmapLinearFilter;
  tex.magFilter = T.LinearFilter;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}
