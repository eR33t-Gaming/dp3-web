import * as T from 'three/webgpu';
import { Batch, canvas, seeded, surfaceTexture } from './geometry.js';

// A quarter of a 29 m long starting wall. The areas behind moving jerseys
// stay neutral, with team color confined to the top binding and bottom trim.
export function padding(blue: boolean) {
  const ctx = canvas(1024, 336);
  const random = seeded(blue ? 7478 : 896);
  const base = blue ? '#1075d5' : '#e33333';
  const body = ctx.createLinearGradient(0, 0, 0, 336);
  body.addColorStop(0, '#474e58');
  body.addColorStop(0.06, '#8b9699');
  body.addColorStop(0.18, '#aeb5b6');
  body.addColorStop(0.63, '#9da6a9');
  body.addColorStop(0.88, '#818c90');
  body.addColorStop(1, '#30373d');
  ctx.fillStyle = body;
  ctx.fillRect(0, 0, 1024, 336);
  ctx.save();
  ctx.transform(1, 0, -0.43, 1, 0, 0);
  ctx.fillStyle = '#545e651a';
  for (let j = 0; j < 8; j++) ctx.fillRect(114 + j * 22, 0, 13, 336);
  ctx.fillRect(961, 0, 95, 336);
  ctx.fillStyle = '#33425039';
  ctx.font = '1000 101px "Arial Black", Arial, sans-serif';
  ctx.letterSpacing = '-6px';
  ctx.fillText('eR33t', 438, 198);
  ctx.restore();

  ctx.fillStyle = '#17212c';
  ctx.fillRect(0, 0, 1024, 51);
  ctx.fillRect(0, 274, 1024, 62);
  ctx.fillStyle = base;
  ctx.fillRect(0, 6, 1024, 40);
  ctx.fillRect(0, 279, 1024, 10);
  ctx.fillStyle = '#f7fcfe';
  ctx.fillRect(0, 10, 1024, 3);
  for (let i = 0; i < 9; i++) {
    ctx.beginPath();
    ctx.moveTo(83 + i * 21, 45);
    ctx.lineTo(107 + i * 21, 10);
    ctx.lineTo(120 + i * 21, 10);
    ctx.lineTo(96 + i * 21, 45);
    ctx.fill();
  }
  ctx.font = '900 28px Arial, sans-serif';
  ctx.letterSpacing = '1px';
  ctx.fillText(blue ? '02' : '01', 919, 39);

  // Stitched expansion joints, grommets, flecks and streaks.
  for (let j = 0; j < 4; j++) {
    const x = j * 256;
    const seam = ctx.createLinearGradient(x, 0, x + 256, 0);
    seam.addColorStop(0, '#000614ba');
    seam.addColorStop(0.012, '#00051020');
    seam.addColorStop(0.025, '#ffffff36');
    seam.addColorStop(0.08, '#ffffff05');
    seam.addColorStop(0.9, '#04091300');
    seam.addColorStop(0.986, '#00071833');
    seam.addColorStop(1, '#000815b5');
    ctx.fillStyle = seam;
    ctx.fillRect(x, 0, 256, 336);
    for (const y of [22, 306])
      for (const u of [x + 14, x + 242]) {
        ctx.fillStyle = '#111922';
        ctx.beginPath();
        ctx.arc(u, y, 4.8, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#8c979a';
        ctx.beginPath();
        ctx.arc(u, y - 0.9, 3.2, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#f5f5ee';
        ctx.fillRect(u - 1.5, y - 3, 3, 1);
      }
    for (let v = 6; v < 335; v += 5) {
      ctx.fillStyle = '#121c2446';
      ctx.fillRect(x + 8, v, 1.5, 3);
    }
  }
  for (let i = 0; i < 15800; i++) {
    ctx.fillStyle = random() < 0.5 ? '#25231414' : '#fbffef11';
    ctx.fillRect(random() * 1024, random() * 336, random() * 2 + 0.5, random() * 2 + 0.4);
  }
  for (let i = 0; i < 85; i++) {
    ctx.fillStyle = '#291d1207';
    ctx.fillRect(random() * 1024, random() * 237, random() * 6, random() * 79);
  }
  const tex = surfaceTexture(ctx, true);
  return new T.MeshStandardMaterial({ map: tex, roughness: 0.64, metalness: 0.035, envMapIntensity: 0.48 });
}

export function roadCase(blue: boolean) {
  const ctx = canvas(512, 512);
  const color = blue ? '#0869cb' : '#d52a31';
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, 512, 512);
  for (const y of [24, 118, 388, 492]) {
    ctx.fillStyle = '#19242f';
    ctx.fillRect(0, y - 12, 512, 27);
    ctx.fillStyle = '#8c9ba3';
    ctx.fillRect(0, y - 9, 512, 8);
    ctx.fillStyle = '#ffffff9f';
    ctx.fillRect(0, y - 10, 512, 2);
  }
  ctx.fillStyle = '#fffdedc0';
  ctx.font = '900 italic 78px Arial, sans-serif';
  ctx.letterSpacing = '-4px';
  ctx.textAlign = 'center';
  ctx.fillText('eR33t', 256, 282);
  ctx.fillStyle = '#f9f9f38c';
  for (let j = 0; j < 14; j++) ctx.fillRect(j * 40, 56, 29, 6);
  const tex = surfaceTexture(ctx, true);
  return new T.MeshStandardMaterial({ map: tex, roughness: 0.41, metalness: 0.3, envMapIntensity: 0.5 });
}

export function barrelUv(x: number, y: number, z: number) {
  const angle = Math.atan2(z - Math.sign(z) * 16.5, x - Math.sign(x) * 10.625);
  return [0.5 - angle / Math.PI, (y - 0.25) / 1.25];
}

export function wallUv(x: number, y: number, z: number, nx: number, ny: number, nz: number) {
  if (Math.abs(nx) > 0.5) return [(-nx * z) / 7.25, (y + 0.012) / 2.37];
  if (Math.abs(nz) > 0.5) return [(nz * x) / 7.25, (y + 0.012) / 2.37];
  return [x / 7.25, z / 2.37];
}

// Edge trim lies on the existing edges. Keep the actual shot-blocking planes
// and the clear windows in the exact same places.
export function details(metal: Batch) {
  for (const s of [-1, 1]) {
    const x = 19 * s;
    const metalColor = 0x586270;
    metal.beam([x, 2.48, -14.51], [x, 2.48, 14.51], 1.147, metalColor, 0.056);
    for (const side of [-1, 1]) {
      const at = x + side * 0.557;
      metal.beam([at, 2.39, -14.53], [at, 2.39, 14.53], 0.027, 0x79868d, 0.035);
      for (let i = -14; i <= 14; i += 2) {
        metal.beam([at, 2.411, i - 0.044], [at, 2.411, i + 0.044], 0.052, 0xcbd2cf, 0.05);
      }
    }
  }
}
// A subtle safety frit and a horizontal edge tell clear polycarbonate from
// a passage at oblique angles. The central sight line remains clear.
export function clearShield() {
  const ctx = canvas(512, 512);
  ctx.fillStyle = 'rgba(188,211,230,.216)';
  ctx.fillRect(0, 0, 512, 512);
  ctx.fillStyle = 'rgba(221,237,247,.22)';
  ctx.fillRect(0, 492, 512, 12);
  ctx.fillStyle = 'rgba(231,246,253,.58)';
  ctx.fillRect(0, 490, 512, 2);
  ctx.fillRect(0, 21, 512, 2);
  for (let i = 0; i < 16; i++) {
    ctx.fillStyle = 'rgba(230,244,253,.54)';
    ctx.fillRect(i * 32, 430, 19, 3);
    ctx.fillStyle = 'rgba(34,58,70,.54)';
    ctx.fillRect(i * 32, 434, 19, 1);
  }
  const tex = surfaceTexture(ctx, true);
  return new T.MeshStandardMaterial({
    color: 0xf4fbff,
    map: tex,
    roughness: 0.14,
    metalness: 0.09,
    transparent: true,
    opacity: 0.68,
    depthWrite: false,
    envMapIntensity: 0.94,
  });
}

export function frameCoating() {
  const ctx = canvas(256, 512);
  const rand = seeded(873);
  const gradient = ctx.createLinearGradient(0, 0, 0, 512);
  gradient.addColorStop(0, '#323d4a');
  gradient.addColorStop(0.09, '#6d7982');
  gradient.addColorStop(0.18, '#4d5b63');
  gradient.addColorStop(0.86, '#47545e');
  gradient.addColorStop(1, '#263035');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 256, 512);
  for (let i = 0; i < 1800; i++) {
    ctx.fillStyle = rand() > 0.5 ? '#ffffff0d' : '#0000000c';
    ctx.fillRect(rand() * 256, rand() * 512, 1, rand() * 54);
  }
  for (const h of [48, 456]) {
    ctx.fillStyle = '#212635';
    ctx.fillRect(0, h, 256, 19);
    ctx.fillStyle = '#9ba8ae';
    ctx.fillRect(0, h + 1, 256, 2);
    for (let x = 4; x < 256; x += 14) {
      ctx.fillStyle = '#a7bbb7';
      ctx.beginPath();
      ctx.arc(x, h + 9.9, 2.46, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#35343b';
      ctx.fillRect(x - 1.22, h + 9, 2.44, 1.54);
    }
  }
  ctx.fillStyle = '#e1efad';
  ctx.fillRect(0, 427, 256, 9);
  ctx.fillStyle = '#1b2933';
  ctx.fillRect(0, 437, 256, 6);
  return new T.MeshStandardMaterial({
    map: surfaceTexture(ctx, true),
    roughness: 0.37,
    metalness: 0.39,
    envMapIntensity: 0.8,
  });
}
export function shieldUv(x: number, y: number, z: number, nx: number, ny: number, nz: number) {
  return [(Math.abs(nx) > 0.5 ? z : x) / 2.5, Math.abs(ny) > 0.5 ? z / 2.5 : y / 2.5];
}
