import { Batch, sides, type Surface } from './geometry.js';

const caseBlack = 0x1b2833,
  alloy = 0x91a1aa,
  rubber = 0x101a22,
  ivory = 0xe1e6e3;
function flightCase(
  p: Surface,
  batch: Batch,
  x: number,
  d: number,
  y: number,
  w: number,
  h: number,
  tint: number,
) {
  const l = x - w / 2,
    r = x + w / 2;
  batch.beam(p(l, y + h / 2, d), p(r, y + h / 2, d), 0.64, caseBlack, h);
  for (const level of [y + 0.028, y + h * 0.75, y + h - 0.026]) {
    batch.panel(p, x, level - 0.022, d - 0.326, w, 0.044, alloy);
  }
  for (const k of [-1, 1]) {
    const start = x + k * (w / 2 - 0.029);
    batch.panel(p, start, y, d - 0.333, 0.062, h, alloy);
    batch.panel(p, x + k * w * 0.278, y + h * 0.64, d - 0.341, 0.071, 0.117, ivory);
  }
  batch.panel(p, x, y + h * 0.27, d - 0.331, w * 0.36, h * 0.22, rubber);
  batch.panel(p, x, y + h * 0.34, d - 0.335, w * 0.24, h * 0.067, alloy);
  batch.panel(p, x - w * 0.282, y + h * 0.14, d - 0.339, 0.16, 0.072, tint);
}
function table(p: Surface, batch: Batch, x: number, base: number, color: number) {
  batch.beam(p(x - 3.8, 1.08, base), p(x + 3.8, 1.08, base), 0.79, 0x737e86, 0.13);
  batch.beam(p(x - 3.79, 0.97, base), p(x + 3.79, 0.97, base), 0.74, caseBlack, 0.1);
  for (const a of [-3.42, -0.36, 2.84]) {
    batch.beam(p(x + a - 0.27, 0, base), p(x + a + 0.28, 0.98, base), 0.084, alloy);
    batch.beam(p(x + a + 0.28, 0, base), p(x + a - 0.27, 0.98, base), 0.081, alloy);
  }
  // Staging table, water cooler and capped pod rack, arranged away from play.
  const side = x > 0 ? -1 : 1;
  const u = x + side * 2.77;
  batch.post(p(u, 1.14, base), 1.87, 0.27, color, 10);
  batch.post(p(u, 1.82, base), 1.93, 0.288, ivory, 10, 0.22);
  batch.beam(p(u - 0.15, 1.91, base), p(u + 0.15, 1.91, base), 0.31, alloy, 0.045);
  batch.beam(p(u - 0.06, 1.25, base - 0.31), p(u + 0.06, 1.25, base - 0.31), 0.135, ivory);
  batch.beam(p(x - 0.92, 1.232, base), p(x + 0.92, 1.232, base), 0.43, caseBlack, 0.18);
  for (let i = 0; i < 10; i++) {
    const a = x - 0.77 + i * 0.173;
    batch.post(p(a, 1.24, base), 1.54, 0.075, 0xbdc9cd, 6);
    batch.post(p(a, 1.52, base), 1.595, 0.081, i % 3 === 1 ? ivory : color, 6);
  }
  flightCase(p, batch, x - side * 2.79, base, 1.156, 1.12, 0.53, color);
}

export function dressPits(batch: Batch) {
  for (const { at: p, end, span, blue } of sides) {
    // Inset concrete curb, drain channels, expansion joints and paint lines.
    const half = span * 0.5;
    batch.beam(p(-half, 0.048, 3.82), p(half, 0.048, 3.82), 0.23, 0x889397, 0.13);
    batch.beam(p(-half, 0.004, 3.61), p(half, 0.004, 3.61), 0.18, 0x283339, 0.021);
    for (let n = -half + 0.9; n < half; n += 2.7) {
      batch.beam(p(n, 0.109, 3.82), p(n + 0.027, 0.109, 3.82), 0.24, caseBlack, 0.017);
      batch.beam(p(n, 0.005, 2.25), p(n, 0.005, 3.5), 0.013, 0x414b52, 0.012);
    }
    if (end) {
      const team = blue ? 0x176cc6 : 0xb32b35;
      for (const x of [-8.7, 0, 8.7]) {
        table(p, batch, x, 7.14, team);
        // The underside of the valance and the back of the team bay.
        batch.panel(p, x, 0.19, 12.59, 8.4, 0.29, team);
        for (let j = -2; j <= 2; j++)
          batch.beam(p(x + j * 1.63, 0.02, 12.56), p(x + j * 1.63, 3.4, 12.56), 0.058, 0x445569);
        for (const k of [-1, 1]) {
          const a = x + 3.1 * k;
          flightCase(p, batch, a, 6.38, 0.05, 1.46, 0.86, team);
          batch.beam(p(a - 0.66, 0.029, 6.38), p(a + 0.66, 0.029, 6.38), 0.58, rubber, 0.065);
        }
      }
      for (const k of [-1, 1]) {
        // Protective mesh divider between service bays.
        batch.panel(p, k * 4.36, 0, 6.05, 0.28, 2.67, 0x27384a);
        batch.panel(p, k * 4.36, 1.22, 6, 0.28, 0.16, team);
      }
    } else {
      for (const k of [-1, 1]) {
        // Rails stop either side of the access gate. Keep the gap and the
        // central sightline free, even in the lowest spectator cameras.
        for (const y of [0.45, 1.01]) {
          batch.beam(p(k * 2.96, y, 4.45), p(k * 21.4, y, 4.45), 0.052, alloy);
        }
        for (let n = 0; n < 9; n++) {
          const x = k * (2.99 + n * 2.28);
          batch.post(p(x, 0, 4.45), 1.05, 0.041, alloy, 6);
          batch.post(p(x, -0.03, 4.45), 0.108, 0.112, caseBlack, 6);
        }
        const x = k * 3.87;
        flightCase(p, batch, x, 5.97, 0.045, 1.47, 0.74, 0xc5ef4b);
        flightCase(p, batch, x, 5.97, 0.79, 1.24, 0.46, 0xc5ef4b);
        batch.beam(p(x - 0.64, 0.022, 5.97), p(x + 0.64, 0.022, 5.97), 0.59, rubber, 0.054);
      }
    }
  }
}
