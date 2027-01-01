import * as T from 'three/webgpu';
import { Batch, canvas, sides, surfaceTexture, type Surface, type Point } from './geometry.js';
import { printUV } from './graphics.js';

const steel = 0x808c94,
  dark = 0x26313a,
  graphite = 0x414f56;
function bankTexture() {
  const ctx = canvas(768, 320);
  ctx.fillStyle = '#202a39';
  ctx.fillRect(0, 0, 768, 320);
  for (let col = 0; col < 8; col++)
    for (let row = 0; row < 4; row++) {
      const x = col * 96,
        y = row * 80;
      ctx.fillStyle = '#919da2';
      ctx.fillRect(x + 6, y + 5, 84, 70);
      ctx.fillStyle = '#e6f4ff';
      ctx.fillRect(x + 9, y + 9, 78, 62);
      ctx.fillStyle = (col * 3 + row) % 8 === 4 ? '#d6edf6' : '#ffffff';
      ctx.fillRect(x + 11, y + 12, 74, 55);
      ctx.fillStyle = '#abc0d5';
      ctx.fillRect(x + 9, y + 40, 78, 2);
      ctx.fillStyle = '#526472';
      ctx.fillRect(x + 9, y + 69, 78, 3);
    }
  return surfaceTexture(ctx);
}

function truss(p: Surface, metal: Batch, lights: Batch, halos: Batch) {
  // Welded triangular tower with a service platform below the bank.
  const legs = [
    [-0.51, 0.28],
    [0.51, 0.28],
    [0, 1.06],
  ];
  for (const [x, d] of legs) metal.post(p(x, -0.14, d), 13.8, 0.077, steel, 7, 0.068);
  for (let i = 0; i < 11; i++) {
    const h = i * 1.19;
    for (let j = 0; j < 3; j++) {
      const [x, d] = legs[j],
        [xx, dd] = legs[(j + 1) % 3];
      metal.beam(p(x, h, d), p(xx, h, dd), 0.056, steel);
      metal.beam(p(x, h + (i % 2) * 1.19, d), p(xx, h + (1 - (i % 2)) * 1.19, dd), 0.045, steel);
    }
  }
  metal.beam(p(-1.27, 12.31, 0.3), p(1.27, 12.31, 0.3), 1.78, dark, 0.16);
  metal.beam(p(-2.52, 13.57, 0.15), p(2.52, 13.57, 0.15), 0.37, dark, 0.29);
  metal.beam(p(-1.99, 13.48, 0.2), p(-0.48, 11.41, 0.26), 0.135, steel);
  metal.beam(p(1.99, 13.48, 0.2), p(0.48, 11.41, 0.26), 0.135, steel);
  const point = (x: number, y: number, d: number) => p(x, y + 13.83, d - y * 0.38);
  const front: Surface = (x, y, d) => point(x, y, d - 0.42);
  metal.panel(front, 0, -1.21, 0.09, 5.47, 2.42, dark);
  metal.beam(front(-2.74, 1.2, 0), front(2.74, 1.2, 0), 0.38, dark, 0.13);
  metal.beam(front(-2.74, -1.2, 0), front(2.74, -1.2, 0), 0.36, steel, 0.14);
  lights.panel(front, 0, -1.09, 0.016, 5.23, 2.18, 0xffffff);
  halos.panel(front, 0, -7, -0.45, 20, 14, 0xffffff);
}

export function rigging(root: T.Group, metal: Batch, prints: Batch) {
  const lights = new Batch(),
    halos = new Batch(),
    trims = new Batch();
  for (const { at: p, end, span } of sides) {
    if (!end)
      for (const s of [-1, 1]) {
        const k = 0.665 * s;
        const tower: Surface = (x, h, d) =>
          p(s * 24.2 + x * Math.cos(k) + d * Math.sin(k), h, 4.96 - x * Math.sin(k) + d * Math.cos(k));
        truss(tower, metal, lights, halos);
      }
    const signs = end ? [-14.9, 14.9] : [-21.45, -10.25, 8.08, 20.34];
    for (const [i, x] of signs.entries()) {
      const base = end ? 3.62 : 3.3;
      const height = end ? 7.95 : 10.61;
      metal.post(p(x, -0.1, base), height, 0.042, steel, 7, 0.033);
      const len = end ? 3.1 : 2.47;
      // Wind bends the banners out over the spectator apron.
      const f = (t: number, y: number): Point =>
        p(
          x + t * len,
          height + y + Math.sin(t * 4) * 0.15 - t * 0.23,
          base + 0.31 * Math.sin(t * 7 + 0.9 * x) * Math.sin(t * 3.14) + t * 0.78 + 0.04 * y,
        );
      const o = p(0, 0, 0),
        q = p(0, 0, 1);
      const flex = (t: number): Point => [(q[0] - o[0]) * t * 0.183, t * 0.068, (q[2] - o[2]) * t * 0.183];
      for (let j = 0; j < 10; j++) {
        const u = j * 0.1,
          v = u + 0.1;
        const row = i % 2 ? 7 : 0;
        prints.quad(
          f(u, -1.06),
          f(v, -1.06),
          f(v, 0),
          f(u, 0),
          0xffffff,
          printUV(row, 0.302 + u * 0.396, 0.302 + v * 0.396),
        );
        prints.cloth([flex(u), flex(v), flex(v), flex(u)]);
      }
    }
    if (!end) {
      for (const x of [-13.36, 13.36]) {
        // A light bridge hangs from the three canopy ribs. Daylight should
        // show actual fixtures in the same places as the evening lights.
        metal.beam(p(x - 8, 7.63, 6.28), p(x + 8, 7.63, 6.28), 0.105, dark);
        for (const a of [-8, 0, 8]) {
          metal.beam(p(x + a, 7.58, 6.28), p(x + a, 8.38, 6.28), 0.061, steel);
          metal.beam(p(x + a, 7.64, 6.28), p(x + a, 8.23, 7.53), 0.041, steel);
        }
        metal.beam(p(x - 8, 1.95, 4.56), p(x + 8, 1.95, 4.56), 0.12, dark, 0.126);
        trims.panel(p, x, 1.915, 4.49, 15.99, 0.068, 0xbfdcff);
        for (const u of [-5, 0, 5]) {
          metal.beam(p(x + u - 1.4, 7.49, 6.25), p(x + u + 1.4, 7.49, 6.25), 0.235, graphite, 0.19);
          trims.panel(p, x + u, 7.425, 6.125, 2.7, 0.088, 0xffda9a);
        }
      }
      trims.panel(p, 0, 7.77, 7.346, 10.89, 0.08, 0xc6eb53);
    } else {
      trims.panel(p, 0, 8.31, 13.679, 22.34, 0.092, 0xe7faff);
      for (const x of [-8.7, 0, 8.7]) {
        metal.beam(p(x - 4.25, 2.6, 6), p(x + 4.25, 2.6, 6), 0.13, dark, 0.122);
        trims.panel(p, x, 2.577, 5.924, 8.46, 0.05, 0xffd7a5);
        metal.beam(p(x - 4.17, 2.82, 8.45), p(x + 4.17, 2.82, 8.45), 0.1, steel);
        for (const i of [-1, 1]) {
          const u = x + i * 4.17;
          metal.beam(p(u, 2.82, 6), p(u, 2.82, 12.8), 0.09, steel);
          metal.beam(p(x + i * 1.29, 2.28, 8.45), p(x + i * 1.29, 2.8, 8.45), 0.047, steel);
        }
        metal.beam(p(x - 1.71, 2.21, 8.45), p(x + 1.71, 2.21, 8.45), 0.2, dark, 0.19);
        trims.panel(p, x, 2.16, 8.34, 3.26, 0.084, 0xffe1a4);
      }
    }
    const pitch = span / (end ? 6 : 8);
    // Ground anchors for the net's backstays.
    for (let k = 0; k <= (end ? 6 : 8); k += 2) {
      const x = -span / 2 + pitch * k;
      metal.beam(p(x, 0.05, 1.14), p(x, 0.05, 2.42), 0.3, 0x515d60, 0.1);
      metal.post(p(x, 0.04, 2.2), 0.17, 0.12, 0xb6b8a9);
    }
  }
  const mat = new T.MeshBasicMaterial({ map: bankTexture(), side: T.DoubleSide });
  mat.color.setRGB(1.62, 1.77, 1.95);
  lights.attach(root, 'Blitz • floodlights', mat);
  const illumination = new T.Group();
  root.add(illumination);
  {
    const strips = new T.MeshBasicMaterial({ vertexColors: true, side: T.DoubleSide });
    strips.color.setRGB(2.25, 2.25, 2.25);
    trims.attach(illumination, 'Blitz • aisle lighting', strips);
    const plane = canvas(256, 256);
    const halo = plane.createRadialGradient(128, 128, 0, 128, 128, 128);
    for (const [t, a] of [
      [0, 0.9],
      [0.16, 0.63],
      [0.25, 0.3],
      [0.42, 0.1],
      [0.74, 0.037],
      [1, 0],
    ]) {
      halo.addColorStop(t, 'rgba(191,221,255,' + a + ')');
    }
    plane.fillStyle = halo;
    plane.fillRect(0, 0, 256, 256);
    const glow = new T.MeshBasicMaterial({
      map: surfaceTexture(plane),
      blending: T.AdditiveBlending,
      transparent: true,
      depthWrite: false,
      forceSinglePass: true,
      side: T.DoubleSide,
      opacity: 0.92,
      fog: false,
    });
    halos.attach(illumination, 'Blitz • lamp diffusion', glow);
  }
  return illumination;
}
