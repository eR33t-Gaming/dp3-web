import * as T from 'three/webgpu';
import {
  clamp,
  color,
  float,
  mix,
  normalLocal,
  normalMap,
  positionLocal,
  smoothstep,
  texture,
  uniform,
  uv,
  vec2,
  vec3,
} from 'three/tsl';
import { AIRTIME_MOODS, type AirtimeSurfaceKey, type AirtimeTime } from './layout.js';
import {
  createCanvas,
  createDiamondPlateNormalTexture,
  createGripNormalTexture,
  createPatinaTexture,
  createRng,
  makeCanvasTexture,
} from './wear.js';

export interface AirtimeSurfaceSpec {
  readonly baseHex: number;
  readonly minAlbedoLuma: number;
  readonly roughness: number;
  readonly metalness: number;
  readonly lmFloor: number;
}

/**
 * Calibrated reflectance table solving Airtime's historically dark walls and black roof void
 * while preserving neutral mid-high value separation so Red/Blue athletes & fresh paint pop.
 */
export const AIRTIME_SURFACE_SPECS: Readonly<Record<AirtimeSurfaceKey, AirtimeSurfaceSpec>> =
  Object.freeze({
    metal4_7: Object.freeze({
      baseHex: 0xa6b0b9,
      minAlbedoLuma: 0.56,
      roughness: 0.68,
      metalness: 0.14,
      lmFloor: 0.64,
    }),
    black: Object.freeze({
      baseHex: 0xb1b9c2,
      minAlbedoLuma: 0.62,
      roughness: 0.86,
      metalness: 0.06,
      lmFloor: 0.82,
    }),
    bark1_1: Object.freeze({
      baseHex: 0x919ba3,
      minAlbedoLuma: 0.46,
      roughness: 0.84,
      metalness: 0.04,
      lmFloor: 0.62,
    }),
    wizwood1_2: Object.freeze({
      baseHex: 0xd0ba93,
      minAlbedoLuma: 0.62,
      roughness: 0.72,
      metalness: 0.03,
      lmFloor: 0.64,
    }),
    wizwood1_3: Object.freeze({
      baseHex: 0xbba98e,
      minAlbedoLuma: 0.54,
      roughness: 0.68,
      metalness: 0.12,
      lmFloor: 0.64,
    }),
    metal2: Object.freeze({
      baseHex: 0xb9c5cf,
      minAlbedoLuma: 0.64,
      roughness: 0.46,
      metalness: 0.34,
      lmFloor: 0.68,
    }),
    metal5_8: Object.freeze({
      baseHex: 0xa7b3be,
      minAlbedoLuma: 0.56,
      roughness: 0.48,
      metalness: 0.36,
      lmFloor: 0.66,
    }),
    b_tile: Object.freeze({
      baseHex: 0xa9b4c0,
      minAlbedoLuma: 0.54,
      roughness: 0.56,
      metalness: 0.14,
      lmFloor: 0.66,
    }),
    r_tile: Object.freeze({
      baseHex: 0xb6aeb2,
      minAlbedoLuma: 0.54,
      roughness: 0.56,
      metalness: 0.14,
      lmFloor: 0.66,
    }),
    b_metal1: Object.freeze({
      baseHex: 0x8ea0b2,
      minAlbedoLuma: 0.44,
      roughness: 0.52,
      metalness: 0.24,
      lmFloor: 0.74,
    }),
    r_metal1: Object.freeze({
      baseHex: 0xb0989c,
      minAlbedoLuma: 0.44,
      roughness: 0.52,
      metalness: 0.24,
      lmFloor: 0.74,
    }),
    b_flag1: Object.freeze({
      baseHex: 0xd8e4f0,
      minAlbedoLuma: 0.52,
      roughness: 0.66,
      metalness: 0.04,
      lmFloor: 0.76,
    }),
    r_flag1: Object.freeze({
      baseHex: 0xf0dcd8,
      minAlbedoLuma: 0.52,
      roughness: 0.66,
      metalness: 0.04,
      lmFloor: 0.76,
    }),
    lit2_3: Object.freeze({
      baseHex: 0xf4f9ff,
      minAlbedoLuma: 0.9,
      roughness: 0.34,
      metalness: 0.08,
      lmFloor: 0.92,
    }),
  });

export interface AirtimeMoodUniforms {
  readonly bounceColor: ReturnType<typeof uniform<T.Color>>;
  readonly bounceStrength: ReturnType<typeof uniform<number>>;
  readonly wallLift: ReturnType<typeof uniform<number>>;
  readonly lampGlow: ReturnType<typeof uniform<number>>;
  readonly detailStrength: ReturnType<typeof uniform<number>>;
  applyMood(mode: AirtimeTime): void;
  setLow(low: boolean): void;
}

export function createAirtimeMoodUniforms(initial: AirtimeTime = 'day'): AirtimeMoodUniforms {
  const m = AIRTIME_MOODS[initial];
  const bounceColor = uniform(new T.Color(m.bounceColor[0], m.bounceColor[1], m.bounceColor[2]));
  const bounceStrength = uniform(m.bounceStrength);
  const wallLift = uniform(m.wallLift);
  const lampGlow = uniform(m.lampGlow);
  const detailStrength = uniform(1.0);
  return {
    bounceColor,
    bounceStrength,
    wallLift,
    lampGlow,
    detailStrength,
    applyMood(mode: AirtimeTime) {
      const next = AIRTIME_MOODS[mode];
      bounceColor.value.setRGB(next.bounceColor[0], next.bounceColor[1], next.bounceColor[2]);
      bounceStrength.value = next.bounceStrength;
      wallLift.value = next.wallLift;
      lampGlow.value = next.lampGlow;
    },
    setLow(low: boolean) {
      detailStrength.value = low ? 0.0 : 1.0;
    },
  };
}

/**
 * Re-projects primary texture UVs (channel 0) to distortion-free physical scale
 * while preserving original BSP positions, normals, lightmap UVs (`uv1`/`uv2`),
 * and strictly keeping vertex attribute count <= 6 (zero added attributes).
 */
export function projectAirtimeUvs(mesh: T.Mesh, key: AirtimeSurfaceKey): T.BufferGeometry {
  const g = mesh.geometry.clone();
  const pos = g.getAttribute('position');
  const norm = g.getAttribute('normal');
  const uvAttr = g.getAttribute('uv');
  if (!pos || !norm || !uvAttr) return g;

  const isBanner = key === 'b_flag1' || key === 'r_flag1';
  const isPad = key === 'b_metal1' || key === 'r_metal1';

  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const nx = norm.getX(i);
    const ny = norm.getY(i);
    const nz = norm.getZ(i);

    if (isBanner) {
      const blue = key === 'b_flag1';
      // Both banners comprise two 4m x 4m wall panels at y in [11, 15] m
      const zMin = z < 0 ? (blue ? -16 : -15.5) : blue ? 11.5 : 12;
      const u = blue ? (z - zMin) / 4 : 1 - (z - zMin) / 4;
      const v = (y - 11) / 4;
      uvAttr.setXY(i, u, v);
      continue;
    }

    if (isPad) {
      const blue = key === 'b_metal1';
      // Main mid landing pad spans 1.5m x 10m (two 5m landing zones) at y=5m
      const xMin = blue ? 21 : -38.5;
      const xSpan = y > 7 ? 0.5 : 1.5;
      const u = y > 7 ? (x - (blue ? 31.5 : -48)) / xSpan : (x - xMin) / xSpan;
      const v = y > 7 ? (z - (z < 0 ? -4.5 : 4)) / 0.5 : (z + 5) / 5;
      uvAttr.setXY(i, u, v);
      continue;
    }

    if (key === 'metal2' && ny > 0.35 && Math.abs(nx) > 0.35 && Math.abs(x + 8) < 4) {
      // Hero Central Launch Spine: align upward launch chevrons toward apex ridge (y=3.125m)
      uvAttr.setXY(i, z / 2.25, Math.max(0, Math.min(1, y / 3.125)));
      continue;
    }

    if (key === 'metal5_8' && ny > 0.45 && Math.abs(nx) > 0.45) {
      // High mid-jump steel ramps (y = 6m -> 10m): orient launch arrows cleanly up the ramp
      uvAttr.setXY(i, z / 2.0, Math.max(0, Math.min(1, (y - 6) / 4)));
      continue;
    }

    // Physical-scale tri-planar projection (metres -> tile units)
    const scale =
      key === 'metal4_7'
        ? 4.0
        : key === 'black'
          ? 4.5
          : key === 'bark1_1'
            ? 3.0
            : key === 'wizwood1_2'
              ? 2.5
              : key === 'wizwood1_3'
                ? 2.0
                : key === 'lit2_3'
                  ? 1.5
                  : 2.5;

    if (Math.abs(ny) > 0.65) {
      uvAttr.setXY(i, x / scale, (-z * Math.sign(ny)) / scale);
    } else {
      const horizLen = Math.hypot(nx, nz) || 1;
      const across = (x * nz - z * nx) / horizLen;
      const along = y * horizLen - (ny * (x * nx + z * nz)) / horizLen;
      uvAttr.setXY(i, across / scale, along / scale);
    }
  }
  uvAttr.needsUpdate = true;
  return g;
}

// ============================================================================
// Procedural Clean-Room Architectural & Movement-Showcase Surface Generators
// ============================================================================

function paintArchitecturalWall(): T.CanvasTexture {
  const ctx = createCanvas(512, 512);
  const rand = createRng(1047);
  // Crisp, light neutral titanium-concrete cladding (eliminates Airtime's dark walls!)
  const grad = ctx.createLinearGradient(0, 0, 0, 512);
  grad.addColorStop(0, '#b4bec7');
  grad.addColorStop(0.5, '#a6b0ba');
  grad.addColorStop(1, '#98a3ae');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 512, 512);

  // Subtle architectural panel grid (2x4 precast plates with fine bevels)
  for (let row = 0; row < 4; row++) {
    const y = row * 128;
    const tone = row % 2 === 0 ? 'rgba(255,255,255,0.035)' : 'rgba(28,42,56,0.03)';
    ctx.fillStyle = tone;
    ctx.fillRect(0, y, 512, 128);
    // Horizontal reveal groove + highlight lip
    ctx.fillStyle = 'rgba(46,58,72,0.45)';
    ctx.fillRect(0, y, 512, 3);
    ctx.fillStyle = 'rgba(235,244,252,0.34)';
    ctx.fillRect(0, y + 3, 512, 2);

    // Subtle elevation trim band every 4th course
    if (row === 1) {
      ctx.fillStyle = 'rgba(230,238,246,0.18)';
      ctx.fillRect(0, y + 96, 512, 12);
    }

    for (let col = 0; col < 2; col++) {
      const x = col * 256 + (row % 2 === 0 ? 0 : 128);
      const vx = x % 512;
      ctx.fillStyle = 'rgba(44,56,68,0.36)';
      ctx.fillRect(vx, y, 2, 128);
      ctx.fillStyle = 'rgba(236,244,252,0.28)';
      ctx.fillRect((vx + 2) % 512, y, 2, 128);
      // Recessed tie-bolt dimples
      for (const ox of [20, 236]) {
        const bx = (vx + ox) % 512;
        for (const oy of [22, 106]) {
          ctx.fillStyle = 'rgba(44,54,66,0.42)';
          ctx.beginPath();
          ctx.arc(bx, y + oy, 3.2, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = 'rgba(220,230,240,0.42)';
          ctx.beginPath();
          ctx.arc(bx - 0.8, y + oy - 0.8, 1.8, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }
  }

  // Fine mineral grain (low-contrast so silhouettes never get visually noisy)
  for (let i = 0; i < 4800; i++) {
    ctx.fillStyle = rand() < 0.5 ? 'rgba(255,255,255,0.045)' : 'rgba(38,48,60,0.04)';
    ctx.fillRect(rand() * 512, rand() * 512, 1 + rand() * 2, 1 + rand() * 2);
  }
  return makeCanvasTexture(ctx, { tiled: true, srgb: true });
}

function paintBallastRoof(): T.CanvasTexture {
  const ctx = createCanvas(512, 512);
  const rand = createRng(2083);
  // Replaces `pball/black` (avgLuma 4.9) with pale sun-bleached roof membrane & zinc ribs
  ctx.fillStyle = '#b4bcc4';
  ctx.fillRect(0, 0, 512, 512);
  for (let x = 0; x < 512; x += 64) {
    ctx.fillStyle = 'rgba(62,74,88,0.22)';
    ctx.fillRect(x, 0, 3, 512);
    ctx.fillStyle = 'rgba(242,248,255,0.34)';
    ctx.fillRect(x + 3, 0, 3, 512);
  }
  for (let y = 0; y < 512; y += 128) {
    ctx.fillStyle = 'rgba(60,72,86,0.2)';
    ctx.fillRect(0, y, 512, 2);
  }
  for (let i = 0; i < 6500; i++) {
    ctx.fillStyle = rand() < 0.5 ? 'rgba(250,253,255,0.065)' : 'rgba(64,74,84,0.055)';
    ctx.fillRect(rand() * 512, rand() * 512, 1 + rand() * 2.5, 1 + rand() * 2.5);
  }
  return makeCanvasTexture(ctx, { tiled: true, srgb: true });
}

function paintCourtFloor(): T.CanvasTexture {
  const ctx = createCanvas(512, 512);
  const rand = createRng(3119);
  // Pro athletic concrete / speedball movement court floor
  ctx.fillStyle = '#929ca4';
  ctx.fillRect(0, 0, 512, 512);

  // 2x2 poured concrete slab grid with crisp subtle expansion joints
  for (let row = 0; row < 2; row++) {
    for (let col = 0; col < 2; col++) {
      const x = col * 256;
      const y = row * 256;
      ctx.fillStyle = (row + col) % 2 === 0 ? 'rgba(255,255,255,0.025)' : 'rgba(24,34,44,0.025)';
      ctx.fillRect(x, y, 256, 256);
    }
  }
  for (const pos of [0, 256]) {
    ctx.fillStyle = 'rgba(42,52,62,0.44)';
    ctx.fillRect(pos, 0, 3, 512);
    ctx.fillRect(0, pos, 512, 3);
    ctx.fillStyle = 'rgba(228,236,244,0.28)';
    ctx.fillRect(pos + 3, 0, 2, 512);
    ctx.fillRect(0, pos + 3, 512, 2);
  }
  // Subtle court alignment ticks at slab intersections
  ctx.fillStyle = 'rgba(232,240,246,0.34)';
  for (const p of [0, 256]) {
    ctx.fillRect((p + 244) % 512, p + 125, 24, 3);
    ctx.fillRect(p + 125, (p + 244) % 512, 3, 24);
  }
  // Fine brushed concrete aggregate & subtle wear
  for (let i = 0; i < 7200; i++) {
    ctx.fillStyle = rand() < 0.5 ? 'rgba(246,250,252,0.05)' : 'rgba(34,42,50,0.05)';
    ctx.fillRect(rand() * 512, rand() * 512, 1 + rand() * 2.2, 1 + rand() * 2.2);
  }
  return makeCanvasTexture(ctx, { tiled: true, srgb: true });
}

function paintBirchRampPly(): T.CanvasTexture {
  const ctx = createCanvas(512, 512);
  const rand = createRng(4177);
  // Warm blonde skatepark Baltic birch ply (pops cleanly against cool-slate walls!)
  const base = ctx.createLinearGradient(0, 0, 512, 0);
  base.addColorStop(0, '#d2bd95');
  base.addColorStop(0.5, '#d7c39d');
  base.addColorStop(1, '#ccb58c');
  ctx.fillStyle = base;
  ctx.fillRect(0, 0, 512, 512);

  // Subtle horizontal ply sheet seams & grain streaks
  for (let i = 0; i < 420; i++) {
    const y = rand() * 512;
    ctx.fillStyle = rand() < 0.5 ? 'rgba(138,104,64,0.075)' : 'rgba(255,246,224,0.08)';
    ctx.fillRect(0, y, 512, 1 + rand() * 2.5);
  }
  for (let row = 0; row < 4; row++) {
    const y = row * 128;
    ctx.fillStyle = 'rgba(72,56,36,0.36)';
    ctx.fillRect(0, y, 512, 2.5);
    ctx.fillStyle = 'rgba(255,248,232,0.32)';
    ctx.fillRect(0, y + 2.5, 512, 2);
    // Subtle anti-slip skatepark grip strip near upper edge of each sheet
    ctx.fillStyle = 'rgba(54,62,70,0.22)';
    ctx.fillRect(0, y + 12, 512, 7);
    // Flush countersunk screw rows
    for (let x = 24; x < 512; x += 64) {
      ctx.fillStyle = 'rgba(66,54,42,0.45)';
      ctx.beginPath();
      ctx.arc(x, y + 28, 2.3, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(x, y + 114, 2.3, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  for (const x of [0, 256]) {
    ctx.fillStyle = 'rgba(72,56,36,0.28)';
    ctx.fillRect(x, 0, 2, 512);
  }
  return makeCanvasTexture(ctx, { tiled: true, srgb: true });
}

function paintTimberSteelTrim(): T.CanvasTexture {
  const ctx = createCanvas(512, 512);
  const rand = createRng(5231);
  // Warm engineered ash + brushed aluminum edge nosing for steps, flag pyramid & rails
  ctx.fillStyle = '#c0ae92';
  ctx.fillRect(0, 0, 512, 512);
  for (let i = 0; i < 360; i++) {
    ctx.fillStyle = rand() < 0.5 ? 'rgba(98,80,58,0.075)' : 'rgba(250,244,232,0.08)';
    ctx.fillRect(0, rand() * 512, 512, 1 + rand() * 2);
  }
  // High-contrast steel edge coping bands so step/ramp edges read cleanly in motion
  for (let row = 0; row < 4; row++) {
    const y = row * 128;
    ctx.fillStyle = '#5f6c78';
    ctx.fillRect(0, y, 512, 14);
    ctx.fillStyle = '#e7edf2';
    ctx.fillRect(0, y + 2, 512, 4);
    ctx.fillStyle = 'rgba(42,50,58,0.38)';
    ctx.fillRect(0, y + 14, 512, 2);
  }
  return makeCanvasTexture(ctx, { tiled: true, srgb: true });
}

function paintLaunchSpine(): T.CanvasTexture {
  const ctx = createCanvas(512, 512);
  const rand = createRng(6317);
  // Brushed anodized aluminum launch ramp (`pball/metal2`) with crisp apex crest & chevrons
  const grad = ctx.createLinearGradient(0, 0, 0, 512);
  grad.addColorStop(0, '#cfdbe4');
  grad.addColorStop(0.14, '#becbd6');
  grad.addColorStop(0.86, '#aebbc7');
  grad.addColorStop(1, '#909eaa');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 512, 512);

  // Fine brushed metallic streaks
  for (let i = 0; i < 900; i++) {
    ctx.fillStyle = rand() < 0.5 ? 'rgba(255,255,255,0.06)' : 'rgba(40,54,68,0.055)';
    ctx.fillRect(rand() * 512, rand() * 512, 12 + rand() * 48, 1.2);
  }

  // Top launch crest coping stripe (v=1 -> canvas y near 0)
  ctx.fillStyle = '#25313d';
  ctx.fillRect(0, 0, 512, 42);
  ctx.fillStyle = '#d7f24a'; // Crisp high-vis athletic lime-gold takeoff crest cue
  ctx.fillRect(0, 6, 512, 20);
  ctx.fillStyle = '#f6fbff';
  ctx.fillRect(0, 28, 512, 6);

  // Subtle dark grip transition apron at ramp foot (v=0 -> canvas y near 512)
  ctx.fillStyle = '#3b4854';
  ctx.fillRect(0, 474, 512, 38);
  ctx.fillStyle = '#dce6ee';
  ctx.fillRect(0, 470, 512, 4);

  // Bold, clean upward launch chevrons guiding player eye straight to the takeoff apex
  ctx.strokeStyle = 'rgba(246,251,255,0.72)';
  ctx.lineWidth = 10;
  ctx.lineCap = 'square';
  for (const cx of [128, 384]) {
    for (const cy of [150, 245, 340]) {
      ctx.beginPath();
      ctx.moveTo(cx - 56, cy + 36);
      ctx.lineTo(cx, cy - 12);
      ctx.lineTo(cx + 56, cy + 36);
      ctx.stroke();
    }
  }

  // Vertical plate joint lines & rivets
  for (const x of [0, 256]) {
    ctx.fillStyle = 'rgba(38,50,62,0.42)';
    ctx.fillRect(x, 42, 3, 428);
    ctx.fillStyle = 'rgba(242,249,255,0.34)';
    ctx.fillRect(x + 3, 42, 2, 428);
  }
  return makeCanvasTexture(ctx, { tiled: true, srgb: true });
}

function paintHighSteelRamp(): T.CanvasTexture {
  const ctx = createCanvas(512, 512);
  const rand = createRng(7411);
  // Galvanized launch steel & high-altitude trusses (`pball/metal5_8`)
  ctx.fillStyle = '#aab6c1';
  ctx.fillRect(0, 0, 512, 512);
  for (let i = 0; i < 800; i++) {
    ctx.fillStyle = rand() < 0.5 ? 'rgba(255,255,255,0.055)' : 'rgba(36,48,60,0.05)';
    ctx.fillRect(rand() * 512, rand() * 512, 8 + rand() * 34, 1.5);
  }
  // Crisp high-vis safety takeoff bar at ramp top
  ctx.fillStyle = '#24303c';
  ctx.fillRect(0, 0, 512, 46);
  ctx.fillStyle = '#f2c84b';
  for (let x = -48; x < 560; x += 48) {
    ctx.beginPath();
    ctx.moveTo(x, 40);
    ctx.lineTo(x + 22, 6);
    ctx.lineTo(x + 38, 6);
    ctx.lineTo(x + 16, 40);
    ctx.fill();
  }
  // Clean upward traction arrows
  ctx.strokeStyle = 'rgba(244,250,255,0.62)';
  ctx.lineWidth = 9;
  for (const cy of [170, 290, 410]) {
    ctx.beginPath();
    ctx.moveTo(186, cy + 32);
    ctx.lineTo(256, cy - 16);
    ctx.lineTo(326, cy + 32);
    ctx.stroke();
  }
  return makeCanvasTexture(ctx, { tiled: true, srgb: true });
}

function paintTeamAirGate(blue: boolean): T.CanvasTexture {
  const ctx = createCanvas(512, 512);
  const accent = blue ? '#1c82e8' : '#e0363e';
  const accentSoft = blue ? 'rgba(28,130,232,0.16)' : 'rgba(224,54,62,0.16)';
  // Neutral pale composite body so players peeking the air-gate pop cleanly
  ctx.fillStyle = '#aeb7c0';
  ctx.fillRect(0, 0, 512, 512);
  ctx.fillStyle = accentSoft;
  ctx.fillRect(0, 64, 512, 384);

  // Crisp top & bottom team bands + white safety nosing
  ctx.fillStyle = '#1f2b36';
  ctx.fillRect(0, 0, 512, 56);
  ctx.fillRect(0, 456, 512, 56);
  ctx.fillStyle = accent;
  ctx.fillRect(0, 8, 512, 34);
  ctx.fillRect(0, 470, 512, 34);
  ctx.fillStyle = '#f4f9ff';
  ctx.fillRect(0, 44, 512, 6);
  ctx.fillRect(0, 462, 512, 6);

  // Tile seam grid
  for (let i = 0; i < 4; i++) {
    const p = i * 128;
    ctx.fillStyle = 'rgba(40,52,64,0.34)';
    ctx.fillRect(p, 56, 2, 400);
    ctx.fillRect(0, p, 512, 2);
  }
  return makeCanvasTexture(ctx, { tiled: true, srgb: true });
}

function paintLandingPad(blue: boolean): T.CanvasTexture {
  const ctx = createCanvas(512, 512);
  const accent = blue ? '#2694ff' : '#f0424a';
  // High-grip slate landing zone with crisp target brackets & directional drop cues
  ctx.fillStyle = '#5c6976';
  ctx.fillRect(0, 0, 512, 512);

  // Subtle tactile grip grid
  ctx.strokeStyle = 'rgba(220,234,246,0.14)';
  ctx.lineWidth = 2;
  for (let p = 32; p < 512; p += 32) {
    ctx.beginPath();
    ctx.moveTo(p, 0);
    ctx.lineTo(p, 512);
    ctx.moveTo(0, p);
    ctx.lineTo(512, p);
    ctx.stroke();
  }

  // Outer team border frame
  ctx.strokeStyle = accent;
  ctx.lineWidth = 26;
  ctx.strokeRect(18, 18, 476, 476);

  // High-contrast white corner brackets for instant airborne landing sight
  ctx.strokeStyle = '#f4faff';
  ctx.lineWidth = 12;
  const corners: [number, number, number, number][] = [
    [52, 52, 1, 1],
    [460, 52, -1, 1],
    [52, 460, 1, -1],
    [460, 460, -1, -1],
  ];
  for (const [cx, cy, sx, sy] of corners) {
    ctx.beginPath();
    ctx.moveTo(cx + sx * 76, cy);
    ctx.lineTo(cx, cy);
    ctx.lineTo(cx, cy + sy * 76);
    ctx.stroke();
  }

  // Centered drop-zone diamond + crosshairs
  ctx.strokeStyle = accent;
  ctx.lineWidth = 10;
  ctx.beginPath();
  ctx.moveTo(256, 132);
  ctx.lineTo(380, 256);
  ctx.lineTo(256, 380);
  ctx.lineTo(132, 256);
  ctx.closePath();
  ctx.stroke();

  ctx.fillStyle = '#f6fbff';
  ctx.fillRect(246, 200, 20, 112);
  ctx.fillRect(200, 246, 112, 20);
  return makeCanvasTexture(ctx, { tiled: true, srgb: true });
}

function paintTeamBanner(blue: boolean): T.CanvasTexture {
  const ctx = createCanvas(512, 512);
  const accent = blue ? '#197ae0' : '#d93038';
  const darkBand = blue ? '#132740' : '#3a171c';
  // Clean athletic tournament banner (neutral light field + bold team graphics)
  const bg = ctx.createLinearGradient(0, 0, 0, 512);
  bg.addColorStop(0, '#dde5ec');
  bg.addColorStop(0.5, '#cdd7e0');
  bg.addColorStop(1, '#bcc7d2');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, 512, 512);

  // Diagonal speed-wing chevron emblem
  ctx.fillStyle = accent;
  ctx.beginPath();
  ctx.moveTo(0, 68);
  ctx.lineTo(512, 68);
  ctx.lineTo(512, 132);
  ctx.lineTo(0, 132);
  ctx.closePath();
  ctx.fill();

  ctx.fillStyle = darkBand;
  ctx.fillRect(0, 0, 512, 68);
  ctx.fillRect(0, 424, 512, 88);

  // Geometric twin flight wings in center
  ctx.fillStyle = accent;
  for (const offset of [0, 38]) {
    ctx.beginPath();
    ctx.moveTo(92, 232 + offset);
    ctx.lineTo(256, 172 + offset);
    ctx.lineTo(420, 232 + offset);
    ctx.lineTo(420, 256 + offset);
    ctx.lineTo(256, 198 + offset);
    ctx.lineTo(92, 256 + offset);
    ctx.closePath();
    ctx.fill();
  }

  // Crisp typography
  ctx.fillStyle = '#f5faff';
  ctx.font = '900 34px Arial, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('eR33t // AIRTIME', 256, 46);

  ctx.fillStyle = '#182430';
  ctx.font = '900 62px Arial, sans-serif';
  ctx.fillText(blue ? 'BLUE 02' : 'RED 01', 256, 378);

  ctx.fillStyle = '#e7f1fa';
  ctx.font = '800 28px Arial, sans-serif';
  ctx.fillText(blue ? 'EAST WING • FLIGHT DECK' : 'WEST WING • FLIGHT DECK', 256, 478);

  // Subtle fabric tension weave & perimeter grommets
  ctx.strokeStyle = 'rgba(24,36,48,0.08)';
  ctx.lineWidth = 1;
  for (let y = 0; y < 512; y += 8) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(512, y);
    ctx.stroke();
  }
  for (const gx of [24, 256, 488]) {
    for (const gy of [24, 488]) {
      ctx.fillStyle = '#475563';
      ctx.beginPath();
      ctx.arc(gx, gy, 7, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#eef5fb';
      ctx.beginPath();
      ctx.arc(gx, gy, 3.5, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  return makeCanvasTexture(ctx, { tiled: false, srgb: true });
}

function paintLuminaire(): T.CanvasTexture {
  const ctx = createCanvas(256, 256);
  ctx.fillStyle = '#2a3542';
  ctx.fillRect(0, 0, 256, 256);
  // Crisp stadium LED diffuser banks with louvered fins
  const glow = ctx.createLinearGradient(0, 18, 0, 238);
  glow.addColorStop(0, '#eef7ff');
  glow.addColorStop(0.5, '#ffffff');
  glow.addColorStop(1, '#e6f3ff');
  ctx.fillStyle = glow;
  ctx.fillRect(16, 16, 224, 224);
  ctx.fillStyle = '#9db2c8';
  for (let y = 44; y < 236; y += 36) {
    ctx.fillRect(16, y, 224, 5);
  }
  ctx.fillRect(125, 16, 6, 224);
  return makeCanvasTexture(ctx, { tiled: true, srgb: true });
}

function makeWhiteFallbackTexture(): T.DataTexture {
  const tex = new T.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1, T.RGBAFormat);
  tex.colorSpace = T.NoColorSpace;
  tex.generateMipmaps = false;
  tex.minFilter = T.LinearFilter;
  tex.magFilter = T.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

export interface AirtimeMaterialPalette {
  getMaterial(key: AirtimeSurfaceKey): T.MeshStandardNodeMaterial;
}

/**
 * Builds clean-room, branchless WebGPU + WebGL2-safe TSL `MeshStandardNodeMaterial`s
 * covering 100% of Airtime's 14 surfaces. Samples BSP Lump 7 lightmaps via `uv(1)`
 * with a calibrated competitive readability floor so dark walls/corners never crush.
 */
export function createAirtimeMaterialSet(
  lightmapTex: T.Texture | null,
  mood: AirtimeMoodUniforms,
  ownTex: <A extends T.Texture>(t: A) => A,
  ownMat: <M extends T.Material>(m: M) => M,
): AirtimeMaterialPalette {
  const lm = lightmapTex ?? ownTex(makeWhiteFallbackTexture());
  const patina = ownTex(createPatinaTexture());
  const gripNorm = ownTex(createGripNormalTexture());
  const diamondNorm = ownTex(createDiamondPlateNormalTexture());

  const albedoCache = new Map<AirtimeSurfaceKey, T.CanvasTexture>();
  const matCache = new Map<AirtimeSurfaceKey, T.MeshStandardNodeMaterial>();

  const getAlbedo = (key: AirtimeSurfaceKey): T.CanvasTexture => {
    let tex = albedoCache.get(key);
    if (tex) return tex;
    switch (key) {
      case 'metal4_7':
        tex = paintArchitecturalWall();
        break;
      case 'black':
        tex = paintBallastRoof();
        break;
      case 'bark1_1':
        tex = paintCourtFloor();
        break;
      case 'wizwood1_2':
        tex = paintBirchRampPly();
        break;
      case 'wizwood1_3':
        tex = paintTimberSteelTrim();
        break;
      case 'metal2':
        tex = paintLaunchSpine();
        break;
      case 'metal5_8':
        tex = paintHighSteelRamp();
        break;
      case 'b_tile':
        tex = paintTeamAirGate(true);
        break;
      case 'r_tile':
        tex = paintTeamAirGate(false);
        break;
      case 'b_metal1':
        tex = paintLandingPad(true);
        break;
      case 'r_metal1':
        tex = paintLandingPad(false);
        break;
      case 'b_flag1':
        tex = paintTeamBanner(true);
        break;
      case 'r_flag1':
        tex = paintTeamBanner(false);
        break;
      case 'lit2_3':
        tex = paintLuminaire();
        break;
    }
    ownTex(tex);
    albedoCache.set(key, tex);
    return tex;
  };

  function buildMaterial(key: AirtimeSurfaceKey): T.MeshStandardNodeMaterial {
    const spec = AIRTIME_SURFACE_SPECS[key];
    const mapTex = getAlbedo(key);
    const mat = new T.MeshStandardNodeMaterial({
      roughness: spec.roughness,
      metalness: spec.metalness,
      envMapIntensity: key === 'metal2' || key === 'metal5_8' ? 0.62 : 0.44,
      vertexColors: false,
    });
    mat.name = 'Airtime / ' + key;
    // Prevent Three.js built-in additive lightmap from double-applying alongside our lifted TSL curve
    (mat as unknown as { setupLightMap: () => null }).setupLightMap = () => null;

    const baseSample = texture(mapTex, uv(0)).rgb;
    const lmSample = texture(lm, uv(1));

    // Readability-lifted BSP Lump 7 radiosity: preserves real architectural shadow shape
    // while enforcing a bright, clean floor so airborne & peeking players ALWAYS pop!
    const effectiveFloor = clamp(
      float(spec.lmFloor).max(mood.wallLift.mul(key === 'metal4_7' ? 1.0 : 0.92)),
      float(0.55),
      float(0.92),
    );
    const liftedLm = mix(
      vec3(effectiveFloor),
      vec3(1.06, 1.06, 1.06),
      clamp(lmSample.rgb.mul(1.38), vec3(0.0), vec3(1.0)),
    );

    let surfaceColor = baseSample;

    // Subtle elevation-based sky brightness separation on tall canyon walls (`metal4_7`)
    if (key === 'metal4_7') {
      const heightBand = smoothstep(float(1.5), float(19.0), positionLocal.y);
      const wallGrad = mix(color(0x9ca7b2), color(0xc5d0da), heightBand);
      surfaceColor = surfaceColor.mul(wallGrad).mul(1.48);
    }

    // Subtle desaturated patina & cleat wear on floors, ramps, and lower walls (zero vivid noise)
    const takesPatina =
      key === 'bark1_1' ||
      key === 'wizwood1_2' ||
      key === 'wizwood1_3' ||
      key === 'metal2' ||
      key === 'metal4_7';
    if (takesPatina) {
      const wearUv = vec2(
        positionLocal.x.add(positionLocal.z.mul(0.37)).mul(0.16),
        positionLocal.z.sub(positionLocal.x.mul(0.41)).add(positionLocal.y.mul(0.55)).mul(0.16),
      );
      const wearSample = texture(patina, wearUv);
      const lowZone = float(1.0).sub(smoothstep(float(6.0), float(15.0), positionLocal.y));
      const wearStrength = key === 'metal4_7' ? float(0.24) : float(0.38);
      surfaceColor = mix(
        surfaceColor,
        wearSample.rgb,
        wearSample.a.mul(lowZone).mul(wearStrength).mul(mood.detailStrength),
      );
    }

    // Slope-aware subtle edge-light lift on jump ramps so angled takeoff faces read clearly
    if (key === 'metal2' || key === 'metal5_8' || key === 'wizwood1_2' || key === 'wizwood1_3') {
      const isSlope = smoothstep(float(0.2), float(0.55), normalLocal.y).mul(
        float(1.0).sub(smoothstep(float(0.86), float(0.97), normalLocal.y)),
      );
      surfaceColor = surfaceColor.mul(float(1.0).add(isSlope.mul(0.14)));
    }

    mat.colorNode = surfaceColor.mul(liftedLm);

    // Subtle tactile normal map (diamond plate on steel ramps; fine grip on floors/birch/walls)
    if (key === 'metal2' || key === 'metal5_8') {
      const nSample = texture(diamondNorm, uv(0).mul(3.5)).rgb;
      mat.normalNode = normalMap(nSample, vec2(0.45, 0.45).mul(mood.detailStrength));
    } else if (key === 'bark1_1' || key === 'wizwood1_2' || key === 'metal4_7') {
      const nSample = texture(gripNorm, uv(0).mul(2.5)).rgb;
      mat.normalNode = normalMap(nSample, vec2(0.28, 0.28).mul(mood.detailStrength));
    }

    // Emissive: luminaires glow dynamically per mood; architectural surfaces receive gentle
    // sky-bounce fill so deep base hangars and shadowed canyon walls never crush black.
    if (key === 'lit2_3') {
      mat.emissiveNode = baseSample.mul(vec3(0.95, 0.98, 1.0)).mul(mood.lampGlow);
    } else if (key === 'b_metal1' || key === 'r_metal1') {
      // Gentle landing-pad clarity lift for fast airborne visual acquisition
      mat.emissiveNode = surfaceColor
        .mul(mood.bounceColor)
        .mul(mood.bounceStrength.add(0.1));
    } else {
      mat.emissiveNode = surfaceColor.mul(mood.bounceColor).mul(mood.bounceStrength);
    }

    return ownMat(mat);
  }

  return {
    getMaterial(key: AirtimeSurfaceKey) {
      let mat = matCache.get(key);
      if (!mat) {
        mat = buildMaterial(key);
        matCache.set(key, mat);
      }
      return mat;
    },
  };
}
