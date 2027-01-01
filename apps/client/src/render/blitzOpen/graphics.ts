import { canvas, seeded, surfaceTexture, type Uv } from './geometry.js';

// One in-memory print sheet for the perimeter, grandstands and pennants.
export function printUV(row: number, start = 0, end = 1): Uv {
  return [start, 1 - (row + 0.985) / 8, end, 1 - (row + 0.015) / 8];
}

export function printSheet() {
  const ctx = canvas(2048, 2048);
  const ink = '#101921',
    lime = '#d5ff3c',
    ivory = '#f8f9ef';
  const rand = seeded(70233);
  function type(text: string, size: number, x: number, y: number, color: string, spacing = -5) {
    ctx.save();
    ctx.fillStyle = color;
    ctx.translate(x, y);
    ctx.transform(1, 0, -0.18, 1, 0, 0);
    ctx.font = '1000 ' + size + 'px "Arial Black", Arial, sans-serif';
    ctx.letterSpacing = spacing + 'px';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, 0, 0);
    ctx.restore();
  }
  function stripes(x: number, w: number, count: number, color: string) {
    for (let i = 0; i < count; i++) {
      ctx.fillStyle = color;
      const xx = x + i * w * 1.55;
      ctx.beginPath();
      ctx.moveTo(xx, 256);
      ctx.lineTo(xx + 176, 0);
      ctx.lineTo(xx + w + 176, 0);
      ctx.lineTo(xx + w, 256);
      ctx.fill();
    }
  }
  for (let r = 0; r < 8; ++r) {
    ctx.save();
    ctx.translate(0, 256 * r);
    ctx.beginPath();
    ctx.rect(0, 0, 2048, 256);
    ctx.clip();
    ctx.fillStyle = [ink, ink, lime, '#0053ba', '#c82434', ivory, ink, lime][r];
    ctx.fillRect(0, 0, 2048, 256);
    switch (r) {
      case 0:
        stripes(-110, 42, 5, '#293945');
        stripes(1670, 42, 5, '#293945');
        type('eR33t', 216, 992, 142, ivory, -14);
        ctx.fillStyle = lime;
        ctx.fillRect(1340, 160, 46, 46);
        break;
      case 1:
        stripes(114, 60, 3, lime);
        type('BLITZ  OPEN', 204, 1160, 140, ivory, -9);
        break;
      case 2:
        stripes(-220, 42, 24, ink);
        stripes(1500, 42, 16, ink);
        break;
      case 3:
      case 4:
        stripes(-100, 40, 10, '#ffffff20');
        stripes(1400, 40, 10, '#ffffff20');
        type(r === 3 ? 'BLUE   /   02' : 'RED   /   01', 184, 1024, 133, ivory, -6);
        break;
      case 5:
        type('TEAM', 124, 711, 138, ink, -6);
        type('eR33t', 204, 1260, 143, ink, -14);
        break;
      case 6:
        stripes(-200, 37, 46, '#263440');
        break;
      case 7:
        type('BLITZ', 222, 1024, 141, ink, -12);
        break;
    }
    for (let i = 0; i < 5800; ++i) {
      ctx.fillStyle = rand() < 0.5 ? '#ffffff15' : '#00000016';
      ctx.fillRect(rand() * 2048, rand() * 256, rand() * 8, 1.5);
    }
    ctx.fillStyle = '#00000058';
    ctx.fillRect(0, 238, 2048, 18);
    ctx.fillStyle = '#ffffff38';
    ctx.fillRect(0, 6, 2048, 3);
    ctx.restore();
  }
  return surfaceTexture(ctx);
}
