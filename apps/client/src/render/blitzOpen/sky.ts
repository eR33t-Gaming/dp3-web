import type { CubeTexture } from 'three/webgpu';

// The two legacy panoramas have an exposure jump through the middle of
// the back face, away from the edges of the cube. Blend the low-frequency
// difference on either side. Local gradients and individual stars survive.
export function balanceMeridian(data: Uint8ClampedArray, width: number, height: number) {
  const half = width >> 1;
  const ramp = Array.from({ length: half }, (_, i) => {
    const t = i / (half - 1);
    return (1 - t) * (1 - t) * (1 + 2 * t) * 0.5;
  });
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
      const avg = (correction[Math.max(0, y - 1)] + k * 2 + correction[Math.min(height - 1, y + 1)]) * 0.25;
      if (Math.abs(avg) < 1.5 || avg * k <= 0) continue;
      const v = (y * width + half) * 4 + c;
      for (let i = 0; i < half; i++) {
        data[v + 4 * i] -= avg * ramp[i];
        data[v - 4 * i - 4] += avg * ramp[i];
      }
    }
  }
}

export function balanceSky(cube: CubeTexture) {
  const back = cube.images?.[5];
  if (!back || typeof back.getContext !== 'function' || back.width !== 1024 || back.height !== 1024) return;
  const ctx: CanvasRenderingContext2D | null = back.getContext('2d');
  if (!ctx) return;
  const band = ctx.getImageData(464, 0, 96, 1024);
  balanceMeridian(band.data, band.width, band.height);
  ctx.putImageData(band, 464, 0);
  cube.needsUpdate = true;
}
