import type { CubeTexture } from 'three/webgpu';
import { AIRTIME_MOODS, type AirtimeTime } from './layout.js';
import { createCanvas } from './wear.js';

export const AIRTIME_SKIES: Readonly<Record<AirtimeTime, string>> = Object.freeze({
  day: 'dp3sky_fields_a',
  dusk: 'dp3sky_pbcup_a',
  night: 'dp3sky_mid2_a',
});

// Cube face ray directions matching Three.js image-based CubeTexture orientation.
function cubeDirection(face: number, u: number, v: number): [number, number, number] {
  switch (face) {
    case 0:
      return [-1, -v, -u];
    case 1:
      return [1, -v, u];
    case 2:
      return [-u, 1, v];
    case 3:
      return [-u, -1, -v];
    case 4:
      return [-u, -v, 1];
    default:
      return [u, -v, -1];
  }
}

/**
 * Smooths the low-frequency meridian exposure jump on the back face of legacy
 * panoramic sky cubes while keeping local gradients and stars intact.
 */
export function balanceMeridian(data: Uint8ClampedArray, width: number, height: number): void {
  if (width < 8 || height < 1) return;
  const half = width >> 1;
  const ramp = new Float32Array(half);
  for (let i = 0; i < half; i++) {
    const t = i / (half - 1);
    ramp[i] = (1 - t) * (1 - t) * (1 + 2 * t) * 0.5;
  }
  const correction = new Float32Array(height);
  for (let c = 0; c < 3; c++) {
    for (let y = 0; y < height; y++) {
      const i = (y * width + half) * 4 + c;
      const across = data[i] - data[i - 4];
      const slope = 0.5 * (data[i + 4] - data[i] + (data[i - 4] - data[i - 8]));
      correction[y] = across - slope;
    }
    for (let y = 0; y < height; y++) {
      const k = correction[y];
      const avg =
        (correction[Math.max(0, y - 1)] + k * 2 + correction[Math.min(height - 1, y + 1)]) * 0.25;
      if (Math.abs(avg) < 1.5 || avg * k <= 0) continue;
      const v = (y * width + half) * 4 + c;
      for (let i = 0; i < half; i++) {
        data[v + 4 * i] -= avg * ramp[i];
        data[v - 4 * i - 4] += avg * ramp[i];
      }
    }
  }
}

/**
 * Enhances Airtime's private sky cube with crisp horizon value separation and
 * directional celestial glow aligned with the active mood's key light.
 * Any canvas readback failure is safely contained so map entry never blocks.
 */
export function prepareAirtimeSky(cube: CubeTexture, mode: AirtimeTime): void {
  const images = cube.images as Array<HTMLCanvasElement | undefined> | undefined;
  if (!images || images.length < 6) return;

  // 1. Fix back-face meridian step on legacy daylight/dusk cubes
  if (mode !== 'night') {
    const back = images[5];
    if (back && typeof back.getContext === 'function' && back.width === 1024 && back.height === 1024) {
      const ctx = back.getContext('2d');
      if (ctx) {
        const band = ctx.getImageData(464, 0, 96, 1024);
        balanceMeridian(band.data, band.width, band.height);
        ctx.putImageData(band, 464, 0);
      }
    }
  }

  // 2. Crisp horizon atmospheric band & sun/moon corona for dramatic airborne silhouette contrast
  const size = 128;
  const layer = createCanvas(size, size);
  const pixels = layer.createImageData(size, size);
  const sun = AIRTIME_MOODS[mode].sunDir;
  const invSun = 1 / Math.hypot(sun[0], sun[1], sun[2]);
  const sx = sun[0] * invSun;
  const sy = sun[1] * invSun;
  const sz = sun[2] * invSun;

  for (let face = 0; face < 6; face++) {
    const img = images[face];
    if (!img || typeof img.getContext !== 'function') continue;
    const ctx = img.getContext('2d');
    if (!ctx) continue;
    const data = pixels.data;
    for (let j = 0; j < size; j++) {
      for (let i = 0; i < size; i++) {
        const [x, y, z] = cubeDirection(face, (2 * i + 1) / size - 1, (2 * j + 1) / size - 1);
        const inv = 1 / Math.hypot(x, y, z);
        const dx = x * inv;
        const dy = y * inv;
        const dz = z * inv;
        const h = Math.max(0, dy);
        const horizon = Math.pow(1 - h, 3.2);
        const delta = Math.max(0, 1 - (dx * sx + dy * sy + dz * sz));
        const halo = 1 / (1 + 16 * delta);
        const aura = 1 / (1 + 180 * delta);
        const disk = Math.min(1, Math.max(0, (0.0009 - delta) * 3200));
        const k = (j * size + i) * 4;
        if (mode === 'day') {
          // Clean bright azure-ice horizon lift so soaring players silhouette sharply
          data[k] = Math.min(255, Math.round(52 * horizon + 64 * halo + 92 * aura + 120 * disk));
          data[k + 1] = Math.min(255, Math.round(78 * horizon + 72 * halo + 94 * aura + 124 * disk));
          data[k + 2] = Math.min(255, Math.round(108 * horizon + 70 * halo + 84 * aura + 115 * disk));
          data[k + 3] = 255;
        } else if (mode === 'dusk') {
          // Warm apricot horizon glow contrasting with cool sky zenith
          data[k] = Math.min(255, Math.round(112 * horizon + 96 * halo + 102 * aura + 115 * disk));
          data[k + 1] = Math.min(255, Math.round(62 * horizon + 64 * halo + 88 * aura + 130 * disk));
          data[k + 2] = Math.min(255, Math.round(30 * horizon + 28 * halo + 52 * aura + 140 * disk));
          data[k + 3] = 255;
        } else {
          // Stadium-lit cool steel-indigo horizon rim so night sky never crushes jumpers to black
          data[k] = Math.min(255, Math.round(28 * horizon + 22 * halo + 44 * aura + 145 * disk));
          data[k + 1] = Math.min(255, Math.round(44 * horizon + 34 * halo + 64 * aura + 158 * disk));
          data[k + 2] = Math.min(255, Math.round(72 * horizon + 52 * halo + 82 * aura + 168 * disk));
          data[k + 3] = 255;
        }
      }
    }
    layer.putImageData(pixels, 0, 0);
    ctx.save();
    ctx.resetTransform();
    ctx.globalCompositeOperation = 'screen';
    ctx.globalAlpha = mode === 'day' ? 0.58 : mode === 'dusk' ? 0.72 : 0.78;
    ctx.drawImage(layer.canvas, 0, 0, img.width, img.height);
    ctx.restore();
  }
  cube.needsUpdate = true;
}
