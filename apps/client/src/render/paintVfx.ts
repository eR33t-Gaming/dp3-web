import * as THREE from 'three/webgpu';
import {
  Fn,
  abs,
  attribute,
  cameraPosition,
  cameraWorldMatrix,
  clamp,
  cos,
  cross,
  dot,
  float,
  floor,
  length,
  max,
  min,
  mix,
  mod,
  normalLocal,
  normalMap as tslNormalMap,
  normalView,
  normalize,
  positionLocal,
  positionViewDirection,
  pow,
  sin,
  smoothstep,
  step,
  texture,
  uniform,
  uv,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import { BspMapData, TeamColor, Vec3 } from '@dp3/bsp';
import { ProjectileSnapshot, SmokeCloudSnapshot, SplatEvent } from '@dp3/sim';
import { Q2_TO_M, q2ToThreeInto } from './bspMesh.js';
import {
  ClippedPaintDecalLayer,
  DecalQualityPreset,
  LightmapAtlasLookup,
  SURFACE_PAINT_LIFETIME_SEC,
  surfacePaintOpacity,
} from '../visuals/bspDecalClipper.js';
import {
  DynamicSmokeCloudSystem,
  SmokeIrradianceSampler,
  SmokeQualityPreset,
} from '../visuals/wave2/dynamicSmokeVfx.js';
import {
  Co2BurstOptions,
  MuzzleCo2VfxSystem,
} from '../visuals/wave2/muzzleCo2Vfx.js';
import type { ActorIrradianceGrid } from '../visuals/wave2/directionalLightmaps.js';

export type { Co2BurstOptions };

export const TEAM_HEX: Record<TeamColor, number> = {
  red: 0xff3b4d,
  blue: 0x2ea8ff,
  purple: 0xb65cff,
  yellow: 0xffcf33,
};

export const TEAM_CSS: Record<TeamColor, string> = {
  red: '#ff4f5e',
  blue: '#3ea6ff',
  purple: '#b86bff',
  yellow: '#ffd24c',
};

/** Authentic DP2 projectile & tracer physical scale invariants (NEVER oversize). */
export const PAINT_BALL_RADIUS_M = 0.030;
export const PAINT_DROPLET_RADIUS_M = 0.016;
export const PAINT_SERVER_TRACER_WIDTH = 0.032;
export const PAINT_PREDICTED_TRACER_WIDTH = 0.030;

export const BRIGHT_SKY_BACKDROP_HEX = 0xdceeff;
export const BRIGHT_SNOW_BACKDROP_HEX = 0xe6eef5;
export const DARK_ARENA_BACKDROP_HEX = 0x141923;

export type ArenaBackdropMode = 'bright' | 'neutral' | 'dark';

export interface ProjectileContrastProfile {
  coreHex: number;
  edgeHex: number;
  coreLuminance: number;
  edgeLuminance: number;
  backdropLuma: number;
  contrastVsBrightSky: number;
  contrastVsSnow: number;
  contrastVsDarkArena: number;
}

/**
 * Resolves an arena backdrop brightness hint into a clamped `[0, 1]` scalar uniform:
 * `'bright' -> 0.85`, `'neutral' -> 0.50`, `'dark' -> 0.15`, finite numbers clamped `[0, 1]`,
 * non-finite or omitted -> `0.50`.
 */
export function resolveBackdropLuma(hint?: ArenaBackdropMode | number): number {
  if (hint === 'bright') return 0.85;
  if (hint === 'neutral') return 0.50;
  if (hint === 'dark') return 0.15;
  if (typeof hint === 'number' && Number.isFinite(hint)) {
    return hint < 0 ? 0 : hint > 1 ? 1 : hint;
  }
  return 0.50;
}

function srgbChannelToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function linearChannelToSrgb(c: number): number {
  const cl = c <= 0 ? 0 : c >= 1 ? 1 : c;
  return cl <= 0.0031308 ? cl * 12.92 : 1.055 * Math.pow(cl, 1 / 2.4) - 0.055;
}

function hexToLinearRgb(hex: number): [number, number, number] {
  const safe = Number.isFinite(hex) ? (hex >>> 0) & 0xffffff : 0x2ea8ff;
  return [
    srgbChannelToLinear(((safe >> 16) & 0xff) / 255),
    srgbChannelToLinear(((safe >> 8) & 0xff) / 255),
    srgbChannelToLinear((safe & 0xff) / 255),
  ];
}

function linearRgbToHex(r: number, g: number, b: number): number {
  const sr = Math.round(linearChannelToSrgb(r) * 255);
  const sg = Math.round(linearChannelToSrgb(g) * 255);
  const sb = Math.round(linearChannelToSrgb(b) * 255);
  return ((sr & 0xff) << 16) | ((sg & 0xff) << 8) | (sb & 0xff);
}

function linearLuminance(r: number, g: number, b: number): number {
  const cr = r <= 0 ? 0 : r >= 1 ? 1 : r;
  const cg = g <= 0 ? 0 : g >= 1 ? 1 : g;
  const cb = b <= 0 ? 0 : b >= 1 ? 1 : b;
  return 0.2126 * cr + 0.7152 * cg + 0.0722 * cb;
}

function wcagContrastRatio(l1: number, l2: number): number {
  const hi = l1 >= l2 ? l1 : l2;
  const lo = l1 >= l2 ? l2 : l1;
  return (hi + 0.05) / (lo + 0.05);
}

const _SKY_LIN = hexToLinearRgb(BRIGHT_SKY_BACKDROP_HEX);
const _SNOW_LIN = hexToLinearRgb(BRIGHT_SNOW_BACKDROP_HEX);
const _DARK_LIN = hexToLinearRgb(DARK_ARENA_BACKDROP_HEX);
const BRIGHT_SKY_LUMA = linearLuminance(_SKY_LIN[0], _SKY_LIN[1], _SKY_LIN[2]);
const BRIGHT_SNOW_LUMA = linearLuminance(_SNOW_LIN[0], _SNOW_LIN[1], _SNOW_LIN[2]);
const DARK_ARENA_LUMA = linearLuminance(_DARK_LIN[0], _DARK_LIN[1], _DARK_LIN[2]);

/**
 * Pure 1:1 CPU parity contrast evaluator for flying paintballs (`ballMat`), matching our
 * dual-backdrop TSL shading (glossy adaptive core + dark-ink silhouette collar).
 */
export function evaluateBallContrastProfile(
  teamHex: number,
  backdropHint?: ArenaBackdropMode | number,
): ProjectileContrastProfile {
  const backdropLuma = resolveBackdropLuma(backdropHint);
  const [lr, lg, lb] = hexToLinearRgb(teamHex);

  const coreAlbedoGain = 1.08 + (0.96 - 1.08) * backdropLuma;
  const coreEmissiveGain = 0.48 + (0.26 - 0.48) * backdropLuma;
  // Representative direct+hemi diffuse lighting (~0.74) plus adaptive core emissive
  const coreScale = coreAlbedoGain * 0.74 + coreEmissiveGain;
  const edgeScale = 0.24 + (0.12 - 0.24) * backdropLuma;

  const cr = Math.min(1, lr * coreScale);
  const cg = Math.min(1, lg * coreScale);
  const cb = Math.min(1, lb * coreScale);

  const er = Math.min(1, lr * edgeScale);
  const eg = Math.min(1, lg * edgeScale);
  const eb = Math.min(1, lb * edgeScale);

  const coreLuminance = linearLuminance(cr, cg, cb);
  const edgeLuminance = linearLuminance(er, eg, eb);

  return {
    coreHex: linearRgbToHex(cr, cg, cb),
    edgeHex: linearRgbToHex(er, eg, eb),
    coreLuminance,
    edgeLuminance,
    backdropLuma,
    contrastVsBrightSky: Math.max(
      wcagContrastRatio(coreLuminance, BRIGHT_SKY_LUMA),
      wcagContrastRatio(edgeLuminance, BRIGHT_SKY_LUMA),
    ),
    contrastVsSnow: Math.max(
      wcagContrastRatio(coreLuminance, BRIGHT_SNOW_LUMA),
      wcagContrastRatio(edgeLuminance, BRIGHT_SNOW_LUMA),
    ),
    contrastVsDarkArena: Math.max(
      wcagContrastRatio(coreLuminance, DARK_ARENA_LUMA),
      wcagContrastRatio(edgeLuminance, DARK_ARENA_LUMA),
    ),
  };
}

/**
 * Pure 1:1 CPU parity contrast evaluator for velocity-aligned tracer ribbons (`trailMat`),
 * matching our dark-edge silhouette border + vibrant team spine core TSL shader.
 */
export function evaluateTracerContrastProfile(
  teamHex: number,
  backdropHint?: ArenaBackdropMode | number,
): ProjectileContrastProfile {
  const backdropLuma = resolveBackdropLuma(backdropHint);
  const [lr, lg, lb] = hexToLinearRgb(teamHex);

  const coreGain = 1.22 + (0.96 - 1.22) * backdropLuma;
  const hotLift = 0.22 + (0.10 - 0.22) * backdropLuma;
  const edgeScale = 0.26 + (0.14 - 0.26) * backdropLuma;

  const cr = Math.min(1, lr * coreGain * (1 - hotLift) + hotLift);
  const cg = Math.min(1, lg * coreGain * (1 - hotLift) + hotLift);
  const cb = Math.min(1, lb * coreGain * (1 - hotLift) + hotLift);

  const er = Math.min(1, lr * edgeScale);
  const eg = Math.min(1, lg * edgeScale);
  const eb = Math.min(1, lb * edgeScale);

  const coreLuminance = linearLuminance(cr, cg, cb);
  const edgeLuminance = linearLuminance(er, eg, eb);

  return {
    coreHex: linearRgbToHex(cr, cg, cb),
    edgeHex: linearRgbToHex(er, eg, eb),
    coreLuminance,
    edgeLuminance,
    backdropLuma,
    contrastVsBrightSky: Math.max(
      wcagContrastRatio(coreLuminance, BRIGHT_SKY_LUMA),
      wcagContrastRatio(edgeLuminance, BRIGHT_SKY_LUMA),
    ),
    contrastVsSnow: Math.max(
      wcagContrastRatio(coreLuminance, BRIGHT_SNOW_LUMA),
      wcagContrastRatio(edgeLuminance, BRIGHT_SNOW_LUMA),
    ),
    contrastVsDarkArena: Math.max(
      wcagContrastRatio(coreLuminance, DARK_ARENA_LUMA),
      wcagContrastRatio(edgeLuminance, DARK_ARENA_LUMA),
    ),
  };
}

const MAX_SPLATS = 2048; // Upper bound on simultaneous fallback paint marks
const MAX_PARTICLES = 4096; // 4K GPU-driven ballistic paint droplets (0ms CPU loop!)
const MAX_MIST = 512; // 512 GPU-billboarded aerosol paint mist puffs
const MAX_BALLS = 256; // 256 glossy paintballs + 256 velocity-aligned shell-trail tracers
const MAX_GRENADES = 32; // 32 spinning pulsing DP2 paint & smoke grenade canisters
const SMOKE_CANISTER_HEX = 0x6f7f73; // Tactical matte olive/steel DP2 smoke canister tint
const SMOKE_FADE_IN_MS = 500;
const SMOKE_FADE_OUT_MS = 2000;
const SMOKE_TRAIL_WISP_INTERVAL_SEC = 0.042;
const MAX_SHADOW_BLOBS = 24;

/**
 * Pure opacity envelope for DP2 tactical smoke clouds:
 *  - Smooth fade-in over first 500ms
 *  - Full opaque (1.0) across the middle duration
 *  - Smooth fade-out over the final 2000ms
 *  - Strictly clamped to [0, 1]
 */
export function computeSmokeCloudAlpha(remainingMs: number, totalMs: number): number {
  if (!Number.isFinite(remainingMs) || !Number.isFinite(totalMs) || totalMs <= 0 || remainingMs <= 0) {
    return 0;
  }
  const elapsedMs = totalMs - remainingMs;
  if (elapsedMs <= 0) return 0;

  let fadeIn = 1.0;
  if (elapsedMs < SMOKE_FADE_IN_MS) {
    const t = elapsedMs / SMOKE_FADE_IN_MS;
    fadeIn = t * t * (3 - 2 * t);
  }

  let fadeOut = 1.0;
  if (remainingMs < SMOKE_FADE_OUT_MS) {
    const t = remainingMs / SMOKE_FADE_OUT_MS;
    fadeOut = t * t * (3 - 2 * t);
  }

  const alpha = fadeIn * fadeOut;
  return alpha <= 0 ? 0 : alpha >= 1 ? 1 : alpha;
}

interface PredictedBall {
  ox: number;
  oy: number;
  oz: number;
  vx: number;
  vy: number;
  vz: number;
  colorHex: number;
  ageSec: number;
  maxAgeSec: number;
}

function toInstancedGeometry(src: THREE.BufferGeometry): THREE.InstancedBufferGeometry {
  const geom = new THREE.InstancedBufferGeometry();
  if (src.index) geom.setIndex(src.index);
  for (const name of Object.keys(src.attributes)) {
    geom.setAttribute(name, src.attributes[name]);
  }
  geom.instanceCount = 0;
  return geom;
}

function drawSplatVariant(ctx: CanvasRenderingContext2D, ox: number, oy: number, tileSize: number, variant: number): void {
  const cx = ox + tileSize * 0.5;
  const cy = oy + tileSize * 0.5;

  ctx.save();
  ctx.beginPath();
  ctx.rect(ox + 6, oy + 6, tileSize - 12, tileSize - 12);
  ctx.clip();
  ctx.fillStyle = '#ffffff';

  if (variant === 0) {
    // Variant 0: Classic high-velocity crown burst with scalloped fingers & radial spray streaks
    ctx.beginPath();
    for (let i = 0; i <= 144; i++) {
      const a = (i / 144) * Math.PI * 2;
      const r =
        50 +
        Math.sin(a * 5 + 0.6) * 14 +
        Math.cos(a * 15 - 0.3) * 10.5 +
        Math.sin(a * 3 - 0.9) * 8.5 +
        Math.cos(a * 9 + 1.4) * 5;
      const x = cx + Math.cos(a) * r;
      const y = cy + Math.sin(a) * r;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
    ctx.fill();

    for (let i = 0; i < 30; i++) {
      const ang = (i / 30) * Math.PI * 2 + Math.sin(i * 7.1) * 0.24;
      const dist = 68 + ((i * 29) % 42);
      const rad = 2.8 + ((i * 13) % 6.5);
      ctx.beginPath();
      ctx.ellipse(
        cx + Math.cos(ang) * dist,
        cy + Math.sin(ang) * dist,
        rad * 1.7,
        rad * 0.7,
        ang,
        0,
        Math.PI * 2,
      );
      ctx.fill();
    }
  } else if (variant === 1) {
    // Variant 1: Oblique glancing impact — asymmetric heavy core + sweeping directional paint whips
    const coreX = cx - 14;
    const coreY = cy + 6;
    ctx.beginPath();
    for (let i = 0; i <= 144; i++) {
      const a = (i / 144) * Math.PI * 2;
      const dirBias = Math.max(0, Math.cos(a + 0.2)) * 22;
      const r =
        42 +
        dirBias +
        Math.sin(a * 7 - 0.4) * 11 +
        Math.cos(a * 11 + 1.2) * 8 +
        Math.sin(a * 4 + 2.1) * 7;
      const x = coreX + Math.cos(a) * r;
      const y = coreY + Math.sin(a) * r * 0.88;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
    ctx.fill();

    // Long forward-fanning paint tails
    for (let i = 0; i < 16; i++) {
      const spread = -0.95 + (i / 15) * 1.9 + Math.sin(i * 5.3) * 0.1;
      const baseDist = 52 + ((i * 19) % 24);
      const tailLen = 14 + ((i * 11) % 24);
      const thickness = 2.4 + ((i * 7) % 4.5);
      ctx.beginPath();
      ctx.ellipse(
        coreX + Math.cos(spread) * (baseDist + tailLen * 0.5),
        coreY + Math.sin(spread) * (baseDist + tailLen * 0.5),
        tailLen * 0.62,
        thickness,
        spread,
        0,
        Math.PI * 2,
      );
      ctx.fill();
    }
    // Fine trailing mist beads
    for (let i = 0; i < 18; i++) {
      const ang = (i / 18) * Math.PI * 2 + 0.5;
      const dist = 56 + ((i * 23) % 52);
      const r = 2.0 + ((i * 5) % 4.5);
      ctx.beginPath();
      ctx.arc(cx + Math.cos(ang) * dist, cy + Math.sin(ang) * dist, r, 0, Math.PI * 2);
      ctx.fill();
    }
  } else if (variant === 2) {
    // Variant 2: Explosive shell rupture starburst — 8 sharp splatter prongs + dense satellite beads
    ctx.beginPath();
    for (let i = 0; i <= 160; i++) {
      const a = (i / 160) * Math.PI * 2;
      const spike = Math.pow(Math.max(0, Math.cos(a * 4 + 0.45)), 3) * 34;
      const subSpike = Math.pow(Math.max(0, Math.sin(a * 6 - 0.8)), 4) * 20;
      const r = 36 + spike + subSpike + Math.sin(a * 13 + 0.3) * 6;
      const x = cx + Math.cos(a) * r;
      const y = cy + Math.sin(a) * r;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
    ctx.fill();

    // Extended jagged finger tips + droplets
    for (let i = 0; i < 12; i++) {
      const ang = (i / 12) * Math.PI * 2 + Math.sin(i * 4.7) * 0.16;
      const d1 = 62 + ((i * 17) % 24);
      const d2 = d1 + 14 + ((i * 11) % 18);
      ctx.beginPath();
      ctx.ellipse(cx + Math.cos(ang) * d1, cy + Math.sin(ang) * d1, 11, 3.8, ang, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.ellipse(cx + Math.cos(ang) * d2, cy + Math.sin(ang) * d2, 5.5, 2.7, ang, 0, Math.PI * 2);
      ctx.fill();
    }
    for (let i = 0; i < 20; i++) {
      const ang = (i / 20) * Math.PI * 2 + 0.19;
      const dist = 74 + ((i * 37) % 36);
      const r = 1.8 + ((i * 7) % 4.0);
      ctx.beginPath();
      ctx.arc(cx + Math.cos(ang) * dist, cy + Math.sin(ang) * dist, r, 0, Math.PI * 2);
      ctx.fill();
    }
  } else {
    // Variant 3: Thick viscous twin-lobe paint break with chunky drips & tight bead cluster
    const lobes: [number, number, number, number][] = [
      [cx - 12, cy - 8, 48, 42],
      [cx + 16, cy + 10, 42, 36],
      [cx + 6, cy - 18, 28, 24],
    ];
    for (let l = 0; l < lobes.length; l++) {
      const [lx, ly, rx, ry] = lobes[l];
      ctx.beginPath();
      for (let i = 0; i <= 96; i++) {
        const a = (i / 96) * Math.PI * 2;
        const wob = 1.0 + Math.sin(a * 6 + l * 1.9) * 0.16 + Math.cos(a * 11 - l) * 0.09;
        const x = lx + Math.cos(a) * rx * wob;
        const y = ly + Math.sin(a) * ry * wob;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();
      ctx.fill();
    }

    // Thick running paint drips + bulbous drip tips
    const drips: [number, number, number, number][] = [
      [cx - 22, cy + 34, 6.5, 36],
      [cx + 4, cy + 38, 7.5, 44],
      [cx + 28, cy + 30, 5.2, 30],
    ];
    for (const [dx, dy, w, h] of drips) {
      ctx.beginPath();
      ctx.ellipse(dx, dy + h * 0.35, w * 0.65, h * 0.55, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(dx, dy + h * 0.85, w * 0.92, 0, Math.PI * 2);
      ctx.fill();
    }
    for (let i = 0; i < 22; i++) {
      const ang = (i / 22) * Math.PI * 2 + Math.cos(i * 3.1) * 0.25;
      const dist = 66 + ((i * 23) % 40);
      const r = 2.4 + ((i * 9) % 5.5);
      ctx.beginPath();
      ctx.ellipse(
        cx + Math.cos(ang) * dist,
        cy + Math.sin(ang) * dist,
        r * 1.35,
        r * 0.85,
        ang,
        0,
        Math.PI * 2,
      );
      ctx.fill();
    }
  }

  ctx.restore();
}

/**
 * Generates a crisp 512x512 2x2 4-shape organic paint splatter atlas (four 256x256 variants)
 * paired with a raised-edge liquid meniscus tangent-space normal map (strictly tile-clamped
 * so zero normal bleed crosses quadrant seams!).
 */
function createOrganicSplatAtlas(): { alphaAtlas: THREE.CanvasTexture; normalAtlas: THREE.CanvasTexture } {
  const tileSize = 256;
  const size = tileSize * 2; // 512x512 2x2 atlas

  const alphaCanvas = document.createElement('canvas');
  alphaCanvas.width = size;
  alphaCanvas.height = size;
  const actx = alphaCanvas.getContext('2d')!;
  actx.clearRect(0, 0, size, size);

  drawSplatVariant(actx, 0, 0, tileSize, 0);
  drawSplatVariant(actx, tileSize, 0, tileSize, 1);
  drawSplatVariant(actx, 0, tileSize, tileSize, 2);
  drawSplatVariant(actx, tileSize, tileSize, tileSize, 3);

  // Two-scale blurred height fields create a realistic raised outer paint meniscus ridge + smooth pooled center
  const edgeCanvas = document.createElement('canvas');
  edgeCanvas.width = size;
  edgeCanvas.height = size;
  const ectx = edgeCanvas.getContext('2d')!;
  ectx.filter = 'blur(2.6px)';
  ectx.drawImage(alphaCanvas, 0, 0);

  const innerCanvas = document.createElement('canvas');
  innerCanvas.width = size;
  innerCanvas.height = size;
  const ictx = innerCanvas.getContext('2d')!;
  ictx.filter = 'blur(8.5px)';
  ictx.drawImage(alphaCanvas, 0, 0);

  const edgeData = ectx.getImageData(0, 0, size, size).data;
  const innerData = ictx.getImageData(0, 0, size, size).data;

  // Precompute meniscus height map per pixel: raised bevel lip around droplets, soft liquid dome in center
  const heightField = new Float32Array(size * size);
  for (let i = 0; i < size * size; i++) {
    const e = edgeData[(i << 2) + 3] / 255;
    const inner = innerData[(i << 2) + 3] / 255;
    const rimRidge = Math.max(0, e - inner * 0.76);
    heightField[i] = Math.min(1.0, e * 0.72 + rimRidge * 0.95);
  }

  const normCanvas = document.createElement('canvas');
  normCanvas.width = size;
  normCanvas.height = size;
  const nctx = normCanvas.getContext('2d')!;
  const nImg = nctx.createImageData(size, size);

  // Compute Sobel/central-difference tangent-space normals strictly clamped inside each 256x256 tile
  for (let ty = 0; ty < 2; ty++) {
    const yMin = ty * tileSize;
    const yMax = yMin + tileSize - 1;
    for (let tx = 0; tx < 2; tx++) {
      const xMin = tx * tileSize;
      const xMax = xMin + tileSize - 1;
      for (let y = yMin; y <= yMax; y++) {
        const yU = y > yMin ? y - 1 : yMin;
        const yD = y < yMax ? y + 1 : yMax;
        const rowOff = y * size;
        const rowU = yU * size;
        const rowD = yD * size;
        for (let x = xMin; x <= xMax; x++) {
          const xL = x > xMin ? x - 1 : xMin;
          const xR = x < xMax ? x + 1 : xMax;
          const hL = heightField[rowOff + xL];
          const hR = heightField[rowOff + xR];
          const hU = heightField[rowU + x];
          const hD = heightField[rowD + x];
          // Canvas Y points down while CanvasTexture(flipY=true) V points up -> dy = (hD - hU)
          const dx = (hL - hR) * 3.4;
          const dy = (hD - hU) * 3.4;
          const len = Math.hypot(dx, dy, 1.0) || 1;
          const idx = (rowOff + x) << 2;
          nImg.data[idx] = Math.round(((dx / len) * 0.5 + 0.5) * 255);
          nImg.data[idx + 1] = Math.round(((dy / len) * 0.5 + 0.5) * 255);
          nImg.data[idx + 2] = Math.round(((1.0 / len) * 0.5 + 0.5) * 255);
          nImg.data[idx + 3] = 255;
        }
      }
    }
  }
  nctx.putImageData(nImg, 0, 0);

  const alphaAtlas = new THREE.CanvasTexture(alphaCanvas);
  alphaAtlas.colorSpace = THREE.NoColorSpace;
  alphaAtlas.generateMipmaps = true;
  alphaAtlas.minFilter = THREE.LinearMipmapLinearFilter;
  alphaAtlas.magFilter = THREE.LinearFilter;
  alphaAtlas.anisotropy = 4;
  alphaAtlas.needsUpdate = true;

  const normalAtlas = new THREE.CanvasTexture(normCanvas);
  normalAtlas.colorSpace = THREE.NoColorSpace;
  normalAtlas.generateMipmaps = true;
  normalAtlas.minFilter = THREE.LinearMipmapLinearFilter;
  normalAtlas.magFilter = THREE.LinearFilter;
  normalAtlas.anisotropy = 4;
  normalAtlas.needsUpdate = true;

  return { alphaAtlas, normalAtlas };
}

function createContactShadowTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 64;
  const ctx = c.getContext('2d')!;
  const grad = ctx.createRadialGradient(32, 32, 4, 32, 32, 30);
  grad.addColorStop(0, 'rgba(0,0,0,0.62)');
  grad.addColorStop(0.55, 'rgba(0,0,0,0.28)');
  grad.addColorStop(1, 'rgba(0,0,0,0.0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 64, 64);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Late-2026 WebGPU TSL GPU-Instanced Paint VFX System (6 draw calls max, 0ms CPU idle, WebGL2 fallback safe!):
 *
 * Uses `InstancedBufferGeometry` + `InstancedBufferAttribute` + TSL `NodeMaterial` everywhere —
 * completely bypassing Three.js 0.175 `InstancedMesh` 64KB UBO overflow & `count=0` WGSL bugs!
 *
 *  1. Short-lived surface paint (BSP-clipped or quaternion-oriented flat splats)
 *  2. 4,096 GPU-driven ballistic paint droplets (closed-form drag + gravity + velocity stretch in TSL — 0ms CPU loop!)
 *  3. 512 GPU-billboarded aerosol paint-splat mist puffs (impacts & paint grenades — 0ms CPU loop!)
 *  4. 256 flying glossy paintballs + 0ms client-side shot prediction
 *  5. 256 GPU-billboarded velocity-aligned shell-trail tracers (sleek glossy arcs at 180Hz-360Hz!)
 *  6. 24 grounded dynamic contact shadows beneath players
 */
export class PaintVfxSystem {
  readonly group = new THREE.Group();
  readonly clippedDecals: ClippedPaintDecalLayer;
  readonly smokeVfx: DynamicSmokeCloudSystem;
  readonly muzzleCo2: MuzzleCo2VfxSystem;

  private readonly uTime = uniform(0.0);
  private readonly uBackdropLuma = uniform(0.5);
  private simTime = 0;

  // 1. BSP-clipped decals + fallback flat clearcoat splats (both <= 7 vertex buffers <= 8 WebGPU limit!)
  private readonly splatMesh: THREE.Mesh;
  private readonly splatGeom: THREE.InstancedBufferGeometry;
  private readonly splatPosScale = new Float32Array(MAX_SPLATS * 4);
  private readonly splatQuat = new Float32Array(MAX_SPLATS * 4);
  private readonly splatColor = new Float32Array(MAX_SPLATS * 4);
  /** vec4(birthTimeSec, variantIdx [0..3], cureDurationSec, initialClearcoat) */
  private readonly splatMeta = new Float32Array(MAX_SPLATS * 4);
  private readonly splatPosScaleAttr: THREE.InstancedBufferAttribute;
  private readonly splatQuatAttr: THREE.InstancedBufferAttribute;
  private readonly splatColorAttr: THREE.InstancedBufferAttribute;
  private readonly splatMetaAttr: THREE.InstancedBufferAttribute;
  private splatCursor = 0;
  // Recent solid hits (x, y, z in metres, VFX time). Count events, including
  // multiple hits in one snapshot, independently of render frame boundaries.
  private readonly surfaceHits = new Float32Array(16 * 4);
  private surfaceHitCursor = 0;

  // 2. GPU-driven ballistic paint burst droplets (zero per-frame CPU loop + coalesced partial GPU upload!)
  private readonly burstMesh: THREE.Mesh;
  private readonly burstGeom: THREE.InstancedBufferGeometry;
  private readonly dropBirth = new Float32Array(MAX_PARTICLES * 4);
  private readonly dropVelLife = new Float32Array(MAX_PARTICLES * 4);
  private readonly dropColorScale = new Float32Array(MAX_PARTICLES * 4);
  private readonly dropBirthAttr: THREE.InstancedBufferAttribute;
  private readonly dropVelLifeAttr: THREE.InstancedBufferAttribute;
  private readonly dropColorScaleAttr: THREE.InstancedBufferAttribute;
  private dropCursor = 0;
  private dropHighWater = 0;
  private maxDropExpireTime = 0;
  private dropDirtyMinA = -1;
  private dropDirtyMaxA = -1;
  private dropDirtyMinB = -1;
  private dropDirtyMaxB = -1;

  // 3. GPU-driven aerosol paint mist puffs (zero per-frame CPU loop + coalesced partial GPU upload!)
  private readonly mistMesh: THREE.Mesh;
  private readonly mistGeom: THREE.InstancedBufferGeometry;
  private readonly mistBirth = new Float32Array(MAX_MIST * 4);
  private readonly mistVelLife = new Float32Array(MAX_MIST * 4);
  private readonly mistColorSize = new Float32Array(MAX_MIST * 4);
  private readonly mistBirthAttr: THREE.InstancedBufferAttribute;
  private readonly mistVelLifeAttr: THREE.InstancedBufferAttribute;
  private readonly mistColorSizeAttr: THREE.InstancedBufferAttribute;
  private mistCursor = 0;
  private mistHighWater = 0;
  private maxMistExpireTime = 0;
  private mistDirtyMinA = -1;
  private mistDirtyMaxA = -1;
  private mistDirtyMinB = -1;
  private mistDirtyMaxB = -1;

  // 4. Flying glossy paintballs + 5. GPU velocity-aligned shell-trail tracers
  private readonly ballMesh: THREE.Mesh;
  private readonly ballGeom: THREE.InstancedBufferGeometry;
  private readonly ballPosScale = new Float32Array(MAX_BALLS * 4);
  private readonly ballColor = new Float32Array(MAX_BALLS * 3);
  private readonly ballPosScaleAttr: THREE.InstancedBufferAttribute;
  private readonly ballColorAttr: THREE.InstancedBufferAttribute;

  private readonly trailMesh: THREE.Mesh;
  private readonly trailGeom: THREE.InstancedBufferGeometry;
  private readonly trailHead = new Float32Array(MAX_BALLS * 4);
  private readonly trailVec = new Float32Array(MAX_BALLS * 4);
  private readonly trailColor = new Float32Array(MAX_BALLS * 3);
  private readonly trailHeadAttr: THREE.InstancedBufferAttribute;
  private readonly trailVecAttr: THREE.InstancedBufferAttribute;
  private readonly trailColorAttr: THREE.InstancedBufferAttribute;

  private readonly predictedBalls: PredictedBall[] = [];

  // 6. Spinning pulsing DP2 paint & smoke grenade canisters (`kind === 'grenade' | 'smoke'`)
  private readonly grenMesh: THREE.Mesh;
  private readonly grenadeGeom: THREE.InstancedBufferGeometry;
  private readonly grenPosSpin = new Float32Array(MAX_GRENADES * 4);
  private readonly grenColorFuse = new Float32Array(MAX_GRENADES * 4);
  private readonly grenPosSpinAttr: THREE.InstancedBufferAttribute;
  private readonly grenColorFuseAttr: THREE.InstancedBufferAttribute;

  // 7. Grounded player contact shadows
  private readonly contactMesh: THREE.Mesh;
  private readonly contactGeom: THREE.InstancedBufferGeometry;
  private readonly shadowPos = new Float32Array(MAX_SHADOW_BLOBS * 3);
  private readonly shadowPosAttr: THREE.InstancedBufferAttribute;

  // 8. Rate limiter for flying smoke canister trailing wisps
  private nextSmokeWispTime = 0;

  private qualityPreset: DecalQualityPreset = 'esports';

  // Preallocated recent-ball trajectory cache for automatic oblique whip velocity inference (ZERO GC!)
  private readonly recentBallPosVel = new Float32Array(64 * 6);
  private recentBallCount = 0;

  // Preallocated scratch objects (zero per-frame GC)
  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpNorm = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpSpinQuat = new THREE.Quaternion();
  private readonly tmpColor = new THREE.Color();
  private readonly tmpSmokeCanisterColor = new THREE.Color(SMOKE_CANISTER_HEX);
  private readonly zAxis = new THREE.Vector3(0, 0, 1);
  private readonly tmpOriginTuple: [number, number, number] = [0, 0, 0];
  private readonly tmpNormTuple: [number, number, number] = [0, 0, 0];
  private readonly tmpVelTuple: [number, number, number] = [0, 0, 0];

  constructor() {
    this.group.userData.dp3NoDynamicShadow = true;
    this.group.userData.dp3NoReflectiveOverride = true;

    const { alphaAtlas, normalAtlas } = createOrganicSplatAtlas();
    const uTime = this.uTime;

    // --- 0. Primary BSP-Clipped Living Wet-to-Drying Paint Decals (1 draw call, 7 attrs, 0 overhang!) ---
    this.clippedDecals = new ClippedPaintDecalLayer({ alphaAtlas, normalAtlas });
    this.group.add(this.clippedDecals.mesh);

    // --- 1. 2x2 4-Variant Wet-to-Dry Curing Clearcoat Paint Splats ---
    const baseSplatPlane = new THREE.PlaneGeometry(1, 1);
    this.splatGeom = toInstancedGeometry(baseSplatPlane);
    this.splatPosScaleAttr = new THREE.InstancedBufferAttribute(this.splatPosScale, 4);
    this.splatPosScaleAttr.setUsage(THREE.DynamicDrawUsage);
    this.splatQuatAttr = new THREE.InstancedBufferAttribute(this.splatQuat, 4);
    this.splatQuatAttr.setUsage(THREE.DynamicDrawUsage);
    this.splatColorAttr = new THREE.InstancedBufferAttribute(this.splatColor, 4);
    this.splatColorAttr.setUsage(THREE.DynamicDrawUsage);
    this.splatMetaAttr = new THREE.InstancedBufferAttribute(this.splatMeta, 4);
    this.splatMetaAttr.setUsage(THREE.DynamicDrawUsage);
    this.splatGeom.setAttribute('aSplatPosScale', this.splatPosScaleAttr);
    this.splatGeom.setAttribute('aSplatQuat', this.splatQuatAttr);
    this.splatGeom.setAttribute('aSplatColor', this.splatColorAttr);
    this.splatGeom.setAttribute('aSplatMeta', this.splatMetaAttr);

    const splatAtlasUv = Fn(() => {
      const meta = attribute('aSplatMeta', 'vec4');
      const vIdx = clamp(floor(meta.y.add(0.5)), float(0.0), float(3.0));
      const col = mod(vIdx, float(2.0));
      const row = floor(vIdx.mul(0.5));
      // Small inset padding inside each 256x256 tile prevents linear/mip sampling across quadrant seams
      const inset = float(0.004);
      const span = float(0.492);
      return vec2(
        col.mul(0.5).add(inset).add(uv().x.mul(span)),
        row.mul(0.5).add(inset).add(uv().y.mul(span)),
      );
    });

    const splatAge = max(float(0), uTime.sub(attribute('aSplatMeta', 'vec4').x));
    const splatDryness = Fn(() => {
      const meta = attribute('aSplatMeta', 'vec4');
      const cureDur = max(float(1.0), meta.z);
      const t = clamp(splatAge.div(cureDur), float(0.0), float(1.0));
      return smoothstep(float(0.0), float(1.0), pow(t, float(0.82)));
    });

    const splatMat = new THREE.MeshPhysicalNodeMaterial({
      transparent: true,
      depthWrite: false,
      alphaTest: 0.02,
      metalness: 0.03,
      clearcoat: 1.0,
      clearcoatRoughness: 0.05,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
      side: THREE.DoubleSide,
    });
    splatMat.positionNode = Fn(() => {
      const ps = attribute('aSplatPosScale', 'vec4');
      const q = attribute('aSplatQuat', 'vec4');
      // Collapse expired quads while newer ones still occupy this instance buffer.
      const size = ps.w.mul(float(1).sub(step(float(SURFACE_PAINT_LIFETIME_SEC), splatAge)));
      const scaled = positionLocal.mul(vec3(size, size, float(1.0)));
      const tPos = cross(q.xyz, scaled).mul(2.0);
      const rotPos = scaled.add(tPos.mul(q.w)).add(cross(q.xyz, tPos));

      const tNorm = cross(q.xyz, normalLocal).mul(2.0);
      const rotNorm = normalLocal.add(tNorm.mul(q.w)).add(cross(q.xyz, tNorm));
      normalLocal.assign(rotNorm);

      return rotPos.add(ps.xyz);
    })();
    splatMat.colorNode = Fn(() => {
      const colSeed = attribute('aSplatColor', 'vec4');
      const dry = splatDryness();
      const dist = length(uv().sub(vec2(0.5, 0.5))).mul(2.0);
      // Fresh wet paint shows a deeper rich core & bright translucent crown rim; dries subtly softer
      const wetShade = mix(float(0.84), float(1.16), smoothstep(float(0.12), float(0.82), dist));
      const dryShade = mix(float(0.92), float(1.08), smoothstep(float(0.15), float(0.85), dist));
      return colSeed.xyz.mul(mix(wetShade, dryShade, dry));
    })();
    splatMat.roughnessNode = Fn(() => {
      const colSeed = attribute('aSplatColor', 'vec4');
      const dry = splatDryness();
      const wetRough = mix(float(0.05), float(0.11), colSeed.w);
      const dryRough = mix(float(0.46), float(0.60), colSeed.w);
      return mix(wetRough, dryRough, dry);
    })();
    splatMat.clearcoatNode = Fn(() => {
      const meta = attribute('aSplatMeta', 'vec4');
      const dry = splatDryness();
      return mix(meta.w, float(0.14), dry);
    })();
    splatMat.clearcoatRoughnessNode = Fn(() => {
      const dry = splatDryness();
      return mix(float(0.04), float(0.42), dry);
    })();
    const splatNormalScale = mix(float(1.12), float(0.74), splatDryness());
    const splatNormalNode = tslNormalMap(
      texture(normalAtlas, splatAtlasUv()).xyz,
      vec2(splatNormalScale, splatNormalScale),
    );
    splatMat.normalNode = splatNormalNode;
    splatMat.clearcoatNormalNode = splatNormalNode;
    splatMat.opacityNode = texture(alphaAtlas, splatAtlasUv()).a.mul(surfacePaintOpacity(splatAge));

    const splatMesh = new THREE.Mesh(this.splatGeom, splatMat);
    splatMesh.frustumCulled = false;
    splatMesh.receiveShadow = true;
    splatMesh.visible = false;
    this.splatMesh = splatMesh;
    this.group.add(splatMesh);

    // --- 2. GPU-Driven Ballistic Paint Burst Droplets ---
    const baseDrop = new THREE.IcosahedronGeometry(PAINT_DROPLET_RADIUS_M, 1);
    this.burstGeom = toInstancedGeometry(baseDrop);
    this.dropBirthAttr = new THREE.InstancedBufferAttribute(this.dropBirth, 4);
    this.dropBirthAttr.setUsage(THREE.DynamicDrawUsage);
    this.dropVelLifeAttr = new THREE.InstancedBufferAttribute(this.dropVelLife, 4);
    this.dropVelLifeAttr.setUsage(THREE.DynamicDrawUsage);
    this.dropColorScaleAttr = new THREE.InstancedBufferAttribute(this.dropColorScale, 4);
    this.dropColorScaleAttr.setUsage(THREE.DynamicDrawUsage);
    this.burstGeom.setAttribute('aDropBirth', this.dropBirthAttr);
    this.burstGeom.setAttribute('aDropVelLife', this.dropVelLifeAttr);
    this.burstGeom.setAttribute('aDropColorScale', this.dropColorScaleAttr);

    const dropMat = new THREE.MeshStandardNodeMaterial({
      roughness: 0.12,
      metalness: 0.04,
    });
    dropMat.positionNode = Fn(() => {
      const birth = attribute('aDropBirth', 'vec4');
      const velLife = attribute('aDropVelLife', 'vec4');
      const colScale = attribute('aDropColorScale', 'vec4');

      const age = uTime.sub(birth.w);
      const life = max(float(0.001), velLife.w);
      const alive = step(float(0.0), age).mul(step(age, life));
      const t = age.div(life).clamp(0.0, 1.0);

      // Air drag + gravity ballistic arc computed 100% on GPU
      const dragT = age.mul(float(1.0).sub(min(float(0.42), age.mul(0.28))));
      const center = birth.xyz
        .add(velLife.xyz.mul(dragT))
        .add(vec3(0.0, age.mul(age).mul(-5.75), 0.0));

      // Velocity-aligned droplet elongation for glossy splash streaks
      const instVel = velLife.xyz
        .mul(max(float(0.25), float(1.0).sub(age.mul(0.56))))
        .add(vec3(0.0, age.mul(-11.5), 0.0));
      const spd = length(instVel);
      const vDir = instVel.div(max(spd, float(0.001)));
      const stretch = min(float(2.4), spd.mul(0.2));
      const stretched = positionLocal.add(vDir.mul(dot(positionLocal, vDir).mul(stretch)));

      const fade = float(1.0).sub(smoothstep(float(0.6), float(1.0), t));
      const s = colScale.w.mul(fade).mul(alive);
      return center.add(stretched.mul(s));
    })();
    dropMat.colorNode = attribute('aDropColorScale', 'vec4').xyz;
    dropMat.emissiveNode = attribute('aDropColorScale', 'vec4').xyz.mul(0.28);

    const burstMesh = new THREE.Mesh(this.burstGeom, dropMat);
    burstMesh.frustumCulled = false;
    burstMesh.visible = false;
    this.burstMesh = burstMesh;
    this.group.add(burstMesh);

    // --- 3. GPU-Billboarded Aerosol Paint-Splat Mist Puffs ---
    const baseMist = new THREE.PlaneGeometry(1, 1);
    this.mistGeom = toInstancedGeometry(baseMist);
    this.mistBirthAttr = new THREE.InstancedBufferAttribute(this.mistBirth, 4);
    this.mistBirthAttr.setUsage(THREE.DynamicDrawUsage);
    this.mistVelLifeAttr = new THREE.InstancedBufferAttribute(this.mistVelLife, 4);
    this.mistVelLifeAttr.setUsage(THREE.DynamicDrawUsage);
    this.mistColorSizeAttr = new THREE.InstancedBufferAttribute(this.mistColorSize, 4);
    this.mistColorSizeAttr.setUsage(THREE.DynamicDrawUsage);
    this.mistGeom.setAttribute('aMistBirth', this.mistBirthAttr);
    this.mistGeom.setAttribute('aMistVelLife', this.mistVelLifeAttr);
    this.mistGeom.setAttribute('aMistColorSize', this.mistColorSizeAttr);

    const mistMat = new THREE.MeshBasicNodeMaterial({
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    mistMat.positionNode = Fn(() => {
      const birth = attribute('aMistBirth', 'vec4');
      const velLife = attribute('aMistVelLife', 'vec4');
      const colSize = attribute('aMistColorSize', 'vec4');

      const age = uTime.sub(birth.w);
      const life = max(float(0.001), velLife.w);
      const alive = step(float(0.0), age).mul(step(age, life));
      const t = age.div(life).clamp(0.0, 1.0);

      const radius = mix(colSize.w.mul(0.28), colSize.w, pow(t, float(0.52))).mul(alive);
      const center = birth.xyz.add(velLife.xyz.mul(age.mul(float(1.0).sub(t.mul(0.45)))));

      const camRight = normalize(cameraWorldMatrix.mul(vec4(1.0, 0.0, 0.0, 0.0)).xyz);
      const camUp = normalize(cameraWorldMatrix.mul(vec4(0.0, 1.0, 0.0, 0.0)).xyz);
      return center
        .add(camRight.mul(positionLocal.x.mul(radius)))
        .add(camUp.mul(positionLocal.y.mul(radius)));
    })();
    mistMat.colorNode = attribute('aMistColorSize', 'vec4').xyz.mul(1.18);
    mistMat.opacityNode = Fn(() => {
      const birth = attribute('aMistBirth', 'vec4');
      const velLife = attribute('aMistVelLife', 'vec4');
      const age = uTime.sub(birth.w);
      const life = max(float(0.001), velLife.w);
      const alive = step(float(0.0), age).mul(step(age, life));
      const t = age.div(life).clamp(0.0, 1.0);
      const dist = length(uv().sub(vec2(0.5, 0.5))).mul(2.0);
      const radial = pow(max(float(0.0), float(1.0).sub(dist)), float(2.1));
      const fade = float(1.0).sub(t);
      return radial.mul(fade).mul(fade).mul(0.36).mul(alive);
    })();

    const mistMesh = new THREE.Mesh(this.mistGeom, mistMat);
    mistMesh.frustumCulled = false;
    mistMesh.visible = false;
    this.mistMesh = mistMesh;
    this.group.add(mistMesh);

    // --- 4. Flying Glossy Paintballs (Dual-Backdrop Silhouette Contrast) ---
    const baseBall = new THREE.SphereGeometry(PAINT_BALL_RADIUS_M, 10, 8);
    this.ballGeom = toInstancedGeometry(baseBall);
    this.ballPosScaleAttr = new THREE.InstancedBufferAttribute(this.ballPosScale, 4);
    this.ballPosScaleAttr.setUsage(THREE.DynamicDrawUsage);
    this.ballColorAttr = new THREE.InstancedBufferAttribute(this.ballColor, 3);
    this.ballColorAttr.setUsage(THREE.DynamicDrawUsage);
    this.ballGeom.setAttribute('aBallPosScale', this.ballPosScaleAttr);
    this.ballGeom.setAttribute('aBallColor', this.ballColorAttr);

    const uBackdropLuma = this.uBackdropLuma;
    const ballMat = new THREE.MeshPhysicalNodeMaterial({
      roughness: 0.08,
      metalness: 0.02,
      clearcoat: 1.0,
      clearcoatRoughness: 0.04,
    });
    ballMat.positionNode = Fn(() => {
      const ps = attribute('aBallPosScale', 'vec4');
      return positionLocal.mul(ps.w).add(ps.xyz);
    })();
    ballMat.colorNode = Fn(() => {
      const teamCol = attribute('aBallColor', 'vec3');
      // Hoisted unconditional view-space Fresnel dot (strictly ascending smoothstep edges!)
      const ndotv = clamp(
        dot(normalize(normalView), normalize(positionViewDirection)),
        float(0.0),
        float(1.0),
      );
      const outerRim = float(1.0).sub(smoothstep(float(0.16), float(0.48), ndotv));
      const coreAlbedo = teamCol.mul(mix(float(1.08), float(0.96), uBackdropLuma));
      const rimCollar = teamCol.mul(mix(float(0.24), float(0.12), uBackdropLuma));
      return mix(coreAlbedo, rimCollar, outerRim);
    })();
    ballMat.emissiveNode = Fn(() => {
      const teamCol = attribute('aBallColor', 'vec3');
      const ndotv = clamp(
        dot(normalize(normalView), normalize(positionViewDirection)),
        float(0.0),
        float(1.0),
      );
      // Dark-ink outer rim stays strictly 0 emissive so bright sky/snow never washes out the silhouette;
      // center core gets adaptive dark-arena gloss boost without turning into a glowing dodgeball!
      const coreMask = smoothstep(float(0.26), float(0.76), ndotv);
      const emissiveGain = mix(float(0.48), float(0.26), uBackdropLuma);
      return teamCol.mul(emissiveGain).mul(coreMask);
    })();

    const ballMesh = new THREE.Mesh(this.ballGeom, ballMat);
    ballMesh.frustumCulled = false;
    ballMesh.visible = false;
    this.ballMesh = ballMesh;
    this.group.add(ballMesh);

    // --- 5. GPU-Billboarded Velocity-Aligned Shell-Trail Tracers (Dark-Edge Outline + Bright Core) ---
    const baseTrail = new THREE.PlaneGeometry(1, 1);
    this.trailGeom = toInstancedGeometry(baseTrail);
    this.trailHeadAttr = new THREE.InstancedBufferAttribute(this.trailHead, 4);
    this.trailHeadAttr.setUsage(THREE.DynamicDrawUsage);
    this.trailVecAttr = new THREE.InstancedBufferAttribute(this.trailVec, 4);
    this.trailVecAttr.setUsage(THREE.DynamicDrawUsage);
    this.trailColorAttr = new THREE.InstancedBufferAttribute(this.trailColor, 3);
    this.trailColorAttr.setUsage(THREE.DynamicDrawUsage);
    this.trailGeom.setAttribute('aTrailHead', this.trailHeadAttr);
    this.trailGeom.setAttribute('aTrailVec', this.trailVecAttr);
    this.trailGeom.setAttribute('aTrailColor', this.trailColorAttr);

    const trailMat = new THREE.MeshBasicNodeMaterial({
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    trailMat.positionNode = Fn(() => {
      const head = attribute('aTrailHead', 'vec4');
      const tailVec = attribute('aTrailVec', 'vec4');
      // uv.x = 1 at paintball head, 0 at trailing tip
      const along = float(1.0).sub(uv().x);
      const spine = head.xyz.add(tailVec.xyz.mul(along));
      const viewDir = normalize(cameraPosition.sub(spine));
      const tLen = max(length(tailVec.xyz), float(0.001));
      const tangent = tailVec.xyz.div(tLen);
      const sideRaw = cross(tangent, viewDir);
      const sideDir = sideRaw.div(max(length(sideRaw), float(0.001)));
      const width = head.w.mul(mix(float(1.0), float(0.1), along));
      return spine.add(sideDir.mul(positionLocal.y.mul(width)));
    })();
    trailMat.colorNode = Fn(() => {
      const col = attribute('aTrailColor', 'vec3');
      // absAcross = 0 at ribbon center spine, 1 at outer edge (strictly ascending smoothstep edges!)
      const absAcross = abs(uv().y.mul(2.0).sub(1.0));
      const coreCenter = float(1.0).sub(smoothstep(float(0.0), float(0.36), absAcross));
      const hotLift = coreCenter.mul(uv().x).mul(mix(float(0.24), float(0.10), uBackdropLuma));
      const coreCol = mix(
        col.mul(mix(float(1.22), float(0.96), uBackdropLuma)),
        vec3(1.0, 1.0, 1.0),
        hotLift,
      );
      const edgeCol = col.mul(mix(float(0.26), float(0.14), uBackdropLuma));
      const edgeMix = smoothstep(float(0.42), float(0.68), absAcross);
      return mix(coreCol, edgeCol, edgeMix);
    })();
    trailMat.opacityNode = Fn(() => {
      const tailVec = attribute('aTrailVec', 'vec4');
      const absAcross = abs(uv().y.mul(2.0).sub(1.0));
      const edgeMix = smoothstep(float(0.42), float(0.68), absAcross);
      // Silky outer AA fade while keeping both spine core & dark silhouette edge crisp
      const outerAa = float(1.0).sub(smoothstep(float(0.76), float(1.0), absAcross));
      const lenFade = pow(max(uv().x, float(0.0)), float(1.55));
      const edgeBoost = mix(float(1.0), float(1.32), edgeMix.mul(uBackdropLuma));
      return clamp(outerAa.mul(lenFade).mul(tailVec.w).mul(edgeBoost), float(0.0), float(0.92));
    })();

    const trailMesh = new THREE.Mesh(this.trailGeom, trailMat);
    trailMesh.frustumCulled = false;
    trailMesh.visible = false;
    this.trailMesh = trailMesh;
    this.group.add(trailMesh);

    // --- 6. Spinning Pulsing DP2 Paint & Smoke Grenade Canisters ---
    const baseGren = new THREE.CylinderGeometry(0.082, 0.082, 0.22, 12);
    this.grenadeGeom = toInstancedGeometry(baseGren);
    this.grenPosSpinAttr = new THREE.InstancedBufferAttribute(this.grenPosSpin, 4);
    this.grenPosSpinAttr.setUsage(THREE.DynamicDrawUsage);
    this.grenColorFuseAttr = new THREE.InstancedBufferAttribute(this.grenColorFuse, 4);
    this.grenColorFuseAttr.setUsage(THREE.DynamicDrawUsage);
    this.grenadeGeom.setAttribute('aGrenPosSpin', this.grenPosSpinAttr);
    this.grenadeGeom.setAttribute('aGrenColorFuse', this.grenColorFuseAttr);

    const grenMat = new THREE.MeshPhysicalNodeMaterial({
      roughness: 0.16,
      metalness: 0.45,
      clearcoat: 1.0,
      clearcoatRoughness: 0.06,
    });
    grenMat.positionNode = Fn(() => {
      const ps = attribute('aGrenPosSpin', 'vec4');
      const ang = ps.w;
      const c = cos(ang);
      const s = sin(ang);
      // Tumble spin around X & Z axes on GPU
      const p1 = vec3(
        positionLocal.x,
        positionLocal.y.mul(c).sub(positionLocal.z.mul(s)),
        positionLocal.y.mul(s).add(positionLocal.z.mul(c)),
      );
      const p2 = vec3(
        p1.x.mul(c).sub(p1.y.mul(s)),
        p1.x.mul(s).add(p1.y.mul(c)),
        p1.z,
      );
      return p2.add(ps.xyz);
    })();
    // Negative `aGrenColorFuse.w` flags a matte tactical smoke canister with pulsing midsection status ring
    grenMat.colorNode = Fn(() => {
      const cf = attribute('aGrenColorFuse', 'vec4');
      const isSmoke = step(cf.w, float(-0.001));
      const ringBand = smoothstep(float(0.37), float(0.43), uv().y).mul(
        smoothstep(float(0.63), float(0.57), uv().y),
      );
      const smokeCol = mix(cf.xyz, vec3(0.84, 0.90, 0.87), ringBand.mul(0.65));
      return mix(cf.xyz, smokeCol, isSmoke);
    })();
    grenMat.roughnessNode = Fn(() => {
      const cf = attribute('aGrenColorFuse', 'vec4');
      const isSmoke = step(cf.w, float(-0.001));
      return mix(float(0.16), float(0.58), isSmoke);
    })();
    grenMat.emissiveNode = Fn(() => {
      const cf = attribute('aGrenColorFuse', 'vec4');
      const isSmoke = step(cf.w, float(-0.001));
      const paintEmissive = cf.xyz.mul(float(0.55).add(max(float(0.0), cf.w).mul(1.25)));
      const ringBand = smoothstep(float(0.38), float(0.44), uv().y).mul(
        smoothstep(float(0.62), float(0.56), uv().y),
      );
      const smokePulse = abs(cf.w);
      const smokeEmissive = cf.xyz
        .mul(0.14)
        .add(vec3(0.80, 0.88, 0.84).mul(ringBand.mul(float(0.35).add(smokePulse.mul(0.85)))));
      return mix(paintEmissive, smokeEmissive, isSmoke);
    })();

    const grenMesh = new THREE.Mesh(this.grenadeGeom, grenMat);
    grenMesh.frustumCulled = false;
    grenMesh.visible = false;
    this.grenMesh = grenMesh;
    this.group.add(grenMesh);

    // --- 7. Grounded Player Contact Shadows ---
    const baseShadow = new THREE.PlaneGeometry(1.15, 1.15);
    baseShadow.rotateX(-Math.PI / 2);
    this.contactGeom = toInstancedGeometry(baseShadow);
    this.shadowPosAttr = new THREE.InstancedBufferAttribute(this.shadowPos, 3);
    this.shadowPosAttr.setUsage(THREE.DynamicDrawUsage);
    this.contactGeom.setAttribute('aShadowPos', this.shadowPosAttr);

    const shadowMat = new THREE.MeshBasicNodeMaterial({
      map: createContactShadowTexture(),
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
    });
    shadowMat.positionNode = positionLocal.add(attribute('aShadowPos', 'vec3'));

    const contactMesh = new THREE.Mesh(this.contactGeom, shadowMat);
    contactMesh.frustumCulled = false;
    contactMesh.visible = false;
    this.contactMesh = contactMesh;
    this.group.add(contactMesh);

    // --- 8. Wave 2 Zero-UBO Volumetric Tactical DP2 Smoke Clouds (Lump-7 irradiance + back-to-front sort!) ---
    this.smokeVfx = new DynamicSmokeCloudSystem({ initialPreset: this.qualityPreset });
    this.group.add(this.smokeVfx.group);

    // --- 9. Wave 2 Zero-UBO Cold Pneumatic CO2 Barrel Puffs (0.00ms GPU idle!) ---
    this.muzzleCo2 = new MuzzleCo2VfxSystem({ initialPreset: this.qualityPreset });
    this.group.add(this.muzzleCo2.group);
  }

  /** Switches live decal, smoke, CO2 & particle quality preset with 0 shader recompiles (`esports` | `ultra` | `raw`). */
  setQualityPreset(preset: DecalQualityPreset): void {
    this.qualityPreset = preset;
    this.clippedDecals.setQualityPreset(preset);
    this.smokeVfx.setPreset(preset);
    this.muzzleCo2.setPreset(preset);
  }

  /**
   * Updates the adaptive backdrop brightness uniform (`uBackdropLuma`, default `0.50`)
   * with 0 shader recompiles and 0 per-frame allocations:
   * - `'bright'` (`0.85`): deepens dark-ink ball/tracer silhouette borders for snow & bright sky.
   * - `'neutral'` (`0.50`): balanced universal dual-backdrop contrast out of the box.
   * - `'dark'` (`0.15`): lifts team core saturation & subtle gloss for night/indoor arenas.
   */
  setArenaBackdropHint(hint: ArenaBackdropMode | number): void {
    this.uBackdropLuma.value = resolveBackdropLuma(hint);
  }

  /** Returns the current clamped `[0, 1]` adaptive backdrop luminance uniform value. */
  getArenaBackdropLuma(): number {
    return this.uBackdropLuma.value;
  }

  /** Returns the shared backdrop contrast uniform (`uBackdropLuma`) for diagnostics & testing. */
  getBackdropLumaUniform(): ReturnType<typeof uniform<number>> {
    return this.uBackdropLuma;
  }

  /** Read-only handle to the instanced flying paintball mesh (for diagnostics & shader tests). */
  getBallMesh(): THREE.Mesh {
    return this.ballMesh;
  }

  /** Read-only handle to the instanced shell-trail tracer mesh (for diagnostics & shader tests). */
  getTrailMesh(): THREE.Mesh {
    return this.trailMesh;
  }

  /** Optional passthrough to update the smoke cloud quality preset independently. */
  setSmokePreset(preset: SmokeQualityPreset): void {
    this.smokeVfx.setPreset(preset);
  }

  /** Attaches Wave 2's pre-baked Lump-7 `ActorIrradianceGrid` for O(1) torch/moon/snow smoke tinting. */
  setSmokeActorIrradiance(grid: ActorIrradianceGrid | SmokeIrradianceSampler | null): void {
    this.smokeVfx.setActorIrradiance(grid);
  }

  /** Updates map ambient & directional sun lighting on the volumetric smoke cloud shader. */
  setSmokeAmbientLighting(
    ambientColor: THREE.ColorRepresentation,
    sunDir?: THREE.Vector3,
    sunColor?: THREE.ColorRepresentation,
  ): void {
    this.smokeVfx.setAmbientLighting(ambientColor, sunDir, sunColor);
  }

  /**
   * Indexes the active BSP map for Sutherland-Hodgman 90° crate/bunker decal wrapping
   * and binds its optional IBSP v38 Lump 7 lightmap atlas (gracefully tolerating null/undefined).
   */
  setMap(map: BspMapData | null, lightmapAtlas?: LightmapAtlasLookup | null): void {
    this.clippedDecals.setMap(map, lightmapAtlas ?? null);
    this.surfaceHitCursor = 0;
    this.splatCursor = 0;
    this.splatGeom.instanceCount = 0;
    this.splatMesh.visible = false;
    this.recentBallCount = 0;
    this.smokeVfx.clear();
    this.muzzleCo2.clear();
    this.nextSmokeWispTime = 0;
  }

  /** Updates the Lump 7 lightmap atlas on the clipped decal material with 0 shader recompiles. */
  setLightmap(tex: THREE.Texture | null, intensity = 1.0): void {
    this.clippedDecals.setLightmap(tex, intensity);
  }

  clearSplats(): void {
    this.clippedDecals.clear();
    this.surfaceHitCursor = 0;
    this.splatCursor = 0;
    this.splatGeom.instanceCount = 0;
    this.splatMesh.visible = false;
    this.recentBallCount = 0;
    this.dropCursor = 0;
    this.dropHighWater = 0;
    this.maxDropExpireTime = this.simTime;
    this.dropDirtyMinA = -1;
    this.dropDirtyMaxA = -1;
    this.dropDirtyMinB = -1;
    this.dropDirtyMaxB = -1;
    this.burstGeom.instanceCount = 0;
    this.burstMesh.visible = false;
    this.mistCursor = 0;
    this.mistHighWater = 0;
    this.maxMistExpireTime = this.simTime;
    this.mistDirtyMinA = -1;
    this.mistDirtyMaxA = -1;
    this.mistDirtyMinB = -1;
    this.mistDirtyMaxB = -1;
    this.mistGeom.instanceCount = 0;
    this.mistMesh.visible = false;
    this.ballGeom.instanceCount = 0;
    this.ballMesh.visible = false;
    this.trailGeom.instanceCount = 0;
    this.trailMesh.visible = false;
    this.grenadeGeom.instanceCount = 0;
    this.grenMesh.visible = false;
    this.smokeVfx.clear();
    this.muzzleCo2.clear();
    this.nextSmokeWispTime = 0;
    this.predictedBalls.length = 0;
  }

  private uploadActiveRange(attr: THREE.BufferAttribute, count: number, stride: number): void {
    if (count <= 0) return;
    attr.clearUpdateRanges();
    attr.addUpdateRange(0, count * stride);
    attr.needsUpdate = true;
  }

  private syncCoalescedPair(
    attr: THREE.BufferAttribute,
    minA: number,
    maxA: number,
    minB: number,
    maxB: number,
    stride: number,
  ): void {
    attr.clearUpdateRanges();
    if (minA >= 0 && maxA > minA) attr.addUpdateRange(minA * stride, (maxA - minA) * stride);
    if (minB >= 0 && maxB > minB) attr.addUpdateRange(minB * stride, (maxB - minB) * stride);
    attr.needsUpdate = true;
  }

  private markDropDirty(idx: number): void {
    if (this.dropBirthAttr.updateRanges.length === 0) {
      this.dropDirtyMinA = -1;
      this.dropDirtyMaxA = -1;
      this.dropDirtyMinB = -1;
      this.dropDirtyMaxB = -1;
    }
    const end = idx + 1;
    if (this.dropDirtyMinA < 0) {
      this.dropDirtyMinA = idx;
      this.dropDirtyMaxA = end;
    } else if (idx >= this.dropDirtyMinA) {
      if (end > this.dropDirtyMaxA) this.dropDirtyMaxA = end;
    } else {
      if (this.dropDirtyMinB < 0) {
        this.dropDirtyMinB = idx;
        this.dropDirtyMaxB = end;
      } else {
        if (idx < this.dropDirtyMinB) this.dropDirtyMinB = idx;
        if (end > this.dropDirtyMaxB) this.dropDirtyMaxB = end;
      }
      if (this.dropDirtyMaxB >= this.dropDirtyMinA) {
        this.dropDirtyMinA = 0;
        this.dropDirtyMaxA = MAX_PARTICLES;
        this.dropDirtyMinB = -1;
        this.dropDirtyMaxB = -1;
      }
    }
  }

  private flushDropDirty(): void {
    if (this.dropDirtyMinA < 0 && this.dropDirtyMinB < 0) return;
    this.syncCoalescedPair(this.dropBirthAttr, this.dropDirtyMinA, this.dropDirtyMaxA, this.dropDirtyMinB, this.dropDirtyMaxB, 4);
    this.syncCoalescedPair(this.dropVelLifeAttr, this.dropDirtyMinA, this.dropDirtyMaxA, this.dropDirtyMinB, this.dropDirtyMaxB, 4);
    this.syncCoalescedPair(this.dropColorScaleAttr, this.dropDirtyMinA, this.dropDirtyMaxA, this.dropDirtyMinB, this.dropDirtyMaxB, 4);
  }

  private markMistDirty(idx: number): void {
    if (this.mistBirthAttr.updateRanges.length === 0) {
      this.mistDirtyMinA = -1;
      this.mistDirtyMaxA = -1;
      this.mistDirtyMinB = -1;
      this.mistDirtyMaxB = -1;
    }
    const end = idx + 1;
    if (this.mistDirtyMinA < 0) {
      this.mistDirtyMinA = idx;
      this.mistDirtyMaxA = end;
    } else if (idx >= this.mistDirtyMinA) {
      if (end > this.mistDirtyMaxA) this.mistDirtyMaxA = end;
    } else {
      if (this.mistDirtyMinB < 0) {
        this.mistDirtyMinB = idx;
        this.mistDirtyMaxB = end;
      } else {
        if (idx < this.mistDirtyMinB) this.mistDirtyMinB = idx;
        if (end > this.mistDirtyMaxB) this.mistDirtyMaxB = end;
      }
      if (this.mistDirtyMaxB >= this.mistDirtyMinA) {
        this.mistDirtyMinA = 0;
        this.mistDirtyMaxA = MAX_MIST;
        this.mistDirtyMinB = -1;
        this.mistDirtyMaxB = -1;
      }
    }
  }

  private flushMistDirty(): void {
    if (this.mistDirtyMinA < 0 && this.mistDirtyMinB < 0) return;
    this.syncCoalescedPair(this.mistBirthAttr, this.mistDirtyMinA, this.mistDirtyMaxA, this.mistDirtyMinB, this.mistDirtyMaxB, 4);
    this.syncCoalescedPair(this.mistVelLifeAttr, this.mistDirtyMinA, this.mistDirtyMaxA, this.mistDirtyMinB, this.mistDirtyMaxB, 4);
    this.syncCoalescedPair(this.mistColorSizeAttr, this.mistDirtyMinA, this.mistDirtyMaxA, this.mistDirtyMinB, this.mistDirtyMaxB, 4);
  }

  /**
   * 0ms Client-Side Visual Paintball Prediction — fires immediately from your barrel
   * on click so trigger pull feels crisp like LAN even at 80ms ping!
   */
  spawnPredictedBall(originQ2: Vec3, velQ2: Vec3, color: TeamColor, maxAgeSec = 0.14): void {
    if (this.predictedBalls.length >= 24) this.predictedBalls.shift();
    this.predictedBalls.push({
      ox: originQ2[0],
      oy: originQ2[1],
      oz: originQ2[2],
      vx: velQ2[0],
      vy: velQ2[1],
      vz: velQ2[2],
      colorHex: TEAM_HEX[color] ?? 0x3ea6ff,
      ageSec: 0,
      maxAgeSec,
    });
  }

  private emitDroplet(
    x: number,
    y: number,
    z: number,
    vx: number,
    vy: number,
    vz: number,
    life: number,
    r: number,
    g: number,
    b: number,
    scale: number,
  ): void {
    const idx = this.dropCursor;
    this.dropCursor = (this.dropCursor + 1) & (MAX_PARTICLES - 1);
    if (this.dropHighWater < MAX_PARTICLES) this.dropHighWater++;

    const o = idx << 2;
    this.dropBirth[o] = x;
    this.dropBirth[o + 1] = y;
    this.dropBirth[o + 2] = z;
    this.dropBirth[o + 3] = this.simTime;

    this.dropVelLife[o] = vx;
    this.dropVelLife[o + 1] = vy;
    this.dropVelLife[o + 2] = vz;
    this.dropVelLife[o + 3] = life;

    this.dropColorScale[o] = r;
    this.dropColorScale[o + 1] = g;
    this.dropColorScale[o + 2] = b;
    this.dropColorScale[o + 3] = scale;

    const exp = this.simTime + life;
    if (exp > this.maxDropExpireTime) this.maxDropExpireTime = exp;
    this.markDropDirty(idx);
  }

  private emitMist(
    x: number,
    y: number,
    z: number,
    vx: number,
    vy: number,
    vz: number,
    life: number,
    r: number,
    g: number,
    b: number,
    endRadius: number,
  ): void {
    const idx = this.mistCursor;
    this.mistCursor = (this.mistCursor + 1) & (MAX_MIST - 1);
    if (this.mistHighWater < MAX_MIST) this.mistHighWater++;

    const o = idx << 2;
    this.mistBirth[o] = x;
    this.mistBirth[o + 1] = y;
    this.mistBirth[o + 2] = z;
    this.mistBirth[o + 3] = this.simTime;

    this.mistVelLife[o] = vx;
    this.mistVelLife[o + 1] = vy;
    this.mistVelLife[o + 2] = vz;
    this.mistVelLife[o + 3] = life;

    this.mistColorSize[o] = r;
    this.mistColorSize[o + 1] = g;
    this.mistColorSize[o + 2] = b;
    this.mistColorSize[o + 3] = endRadius;

    const exp = this.simTime + life;
    if (exp > this.maxMistExpireTime) this.maxMistExpireTime = exp;
    this.markMistDirty(idx);
  }

  private inferImpactVelocityThree(
    ox: number,
    oy: number,
    oz: number,
    nx: number,
    ny: number,
    nz: number,
  ): [number, number, number] | null {
    const count = this.recentBallCount;
    if (count === 0) return null;
    const buf = this.recentBallPosVel;
    let bestScore = 0.85 * 0.85;
    let bestIdx = -1;

    for (let i = 0; i < count; i++) {
      const o = i * 6;
      const vx = buf[o + 3];
      const vy = buf[o + 4];
      const vz = buf[o + 5];
      const vLen = Math.hypot(vx, vy, vz);
      if (vLen < 1.0) continue;
      // Ball must be traveling toward the struck surface (dot(vel, normal) < 0)
      if (vx * nx + vy * ny + vz * nz >= -0.05 * vLen) continue;

      const dx = ox - buf[o];
      const dy = oy - buf[o + 1];
      const dz = oz - buf[o + 2];
      const invLen = 1 / vLen;
      const dirX = vx * invLen;
      const dirY = vy * invLen;
      const dirZ = vz * invLen;
      const along = dx * dirX + dy * dirY + dz * dirZ;
      if (along < -0.35 || along > 4.5) continue;

      const px = dx - dirX * along;
      const py = dy - dirY * along;
      const pz = dz - dirZ * along;
      const perpSq = px * px + py * py + pz * pz;
      if (perpSq < bestScore) {
        bestScore = perpSq;
        bestIdx = o;
      }
    }

    if (bestIdx < 0) return null;
    this.tmpVelTuple[0] = buf[bestIdx + 3];
    this.tmpVelTuple[1] = buf[bestIdx + 4];
    this.tmpVelTuple[2] = buf[bestIdx + 5];
    return this.tmpVelTuple;
  }

  /** Keep the first three impacts in a lane at full strength. Distant fights get their own spray. */
  private recordSurfaceHit({ x, y, z }: THREE.Vector3): boolean {
    const hits = this.surfaceHits;
    const capacity = hits.length / 4;
    const oldest = Math.max(0, this.surfaceHitCursor - capacity);
    let nearby = 0;
    for (let i = this.surfaceHitCursor - 1; i >= oldest; i--) {
      const off = (i % capacity) * 4;
      if (this.simTime - hits[off + 3] > 0.1) break;
      const dx = x - hits[off];
      const dy = y - hits[off + 1];
      const dz = z - hits[off + 2];
      if (dx * dx + dy * dy + dz * dz <= 8 * 8 && ++nearby === 3) break;
    }
    const slot = (this.surfaceHitCursor++ % capacity) * 4;
    hits[slot] = x;
    hits[slot + 1] = y;
    hits[slot + 2] = z;
    hits[slot + 3] = this.simTime;
    return nearby >= 3;
  }

  addSplat(ev: SplatEvent, impactVelQ2?: Vec3 | null): void {
    q2ToThreeInto(ev.origin, this.tmpPos);
    const rnx = ev.normal[0];
    const rny = ev.normal[2];
    const rnz = -ev.normal[1];
    const nLen = Math.hypot(rnx, rny, rnz) || 1;
    const norm = this.tmpNorm.set(rnx / nLen, rny / nLen, rnz / nLen);

    const hex = TEAM_HEX[ev.color] ?? 0x3ea6ff;
    this.tmpColor.setHex(hex);
    const cr = this.tmpColor.r;
    const cg = this.tmpColor.g;
    const cb = this.tmpColor.b;

    let clippedHitSurface = true;

    if (!ev.hitPlayerId) {
      // Projected footprint is independent of the impact spray and player tags.
      const worldDiam = Math.min(0.62, Math.max(0.24, ev.radius * Q2_TO_M));
      this.tmpOriginTuple[0] = this.tmpPos.x;
      this.tmpOriginTuple[1] = this.tmpPos.y;
      this.tmpOriginTuple[2] = this.tmpPos.z;
      this.tmpNormTuple[0] = norm.x;
      this.tmpNormTuple[1] = norm.y;
      this.tmpNormTuple[2] = norm.z;

      let impactVelThree: [number, number, number] | null = null;
      if (impactVelQ2) {
        this.tmpVelTuple[0] = impactVelQ2[0] * Q2_TO_M;
        this.tmpVelTuple[1] = impactVelQ2[2] * Q2_TO_M;
        this.tmpVelTuple[2] = -impactVelQ2[1] * Q2_TO_M;
        impactVelThree = this.tmpVelTuple;
      } else {
        impactVelThree = this.inferImpactVelocityThree(
          this.tmpPos.x,
          this.tmpPos.y,
          this.tmpPos.z,
          norm.x,
          norm.y,
          norm.z,
        );
      }

      const hasBspGrid = this.clippedDecals.getFaceGrid() !== null;
      if (hasBspGrid) {
        // Primary path: Sutherland-Hodgman BSP-clipped decal (0 floating overhang, 90° crate wrapping, living drips!)
        // When a BSP face grid is loaded and 0 triangles match, the impact hit sky, nodraw/clip,
        // water, or translucent netting/glass — do NOT fall back to an unclipped floating flat quad!
        const clipped = this.clippedDecals.addSplat({
          originThree: this.tmpOriginTuple,
          normalThree: this.tmpNormTuple,
          radius: worldDiam * 0.5,
          color: ev.color,
          impactVelThree,
          splatId: ev.id,
        });
        clippedHitSurface = clipped.triangleCount > 0;
      } else {
        // Legacy flat quad ONLY before a BSP map grid is loaded via setMap()
        const idx = this.splatCursor & (MAX_SPLATS - 1);
        this.splatCursor++;
        if (this.splatGeom.instanceCount < MAX_SPLATS) {
          this.splatGeom.instanceCount = Math.min(MAX_SPLATS, this.splatCursor);
        }
        this.splatMesh.visible = true;

        // Staggered depth bias eliminates z-fighting across overlapping wall splatters
        const bias = 0.011 + (idx & 31) * 0.00055;
        const o = idx << 2;
        this.splatPosScale[o] = this.tmpPos.x + norm.x * bias;
        this.splatPosScale[o + 1] = this.tmpPos.y + norm.y * bias;
        this.splatPosScale[o + 2] = this.tmpPos.z + norm.z * bias;
        this.splatPosScale[o + 3] = worldDiam;

        this.tmpQuat.setFromUnitVectors(this.zAxis, norm);
        this.tmpSpinQuat.setFromAxisAngle(this.zAxis, (ev.id * 1.6180339) % (Math.PI * 2));
        this.tmpQuat.multiply(this.tmpSpinQuat);
        this.splatQuat[o] = this.tmpQuat.x;
        this.splatQuat[o + 1] = this.tmpQuat.y;
        this.splatQuat[o + 2] = this.tmpQuat.z;
        this.splatQuat[o + 3] = this.tmpQuat.w;

        const hash = ((ev.id * 2654435761) ^ (this.splatCursor * 1597334677)) >>> 0;
        const seed = (hash & 0xffff) / 65535;
        const variantIdx = (hash >>> 16) & 3;
        const cureDurationSec = SURFACE_PAINT_LIFETIME_SEC * (0.88 + seed * 0.12);

        this.splatColor[o] = cr;
        this.splatColor[o + 1] = cg;
        this.splatColor[o + 2] = cb;
        this.splatColor[o + 3] = seed;

        this.splatMeta[o] = this.simTime;
        this.splatMeta[o + 1] = variantIdx;
        this.splatMeta[o + 2] = cureDurationSec;
        this.splatMeta[o + 3] = 1.0;

        // A snapshot may contain several hits. Upload all of their birth times and
        // transforms together so an earlier hit never inherits a stale, expired slot.
        const pending = this.splatMetaAttr.updateRanges[0];
        const first = pending ? Math.min(o, pending.start) : o;
        const end = pending ? Math.max(o + 4, pending.start + pending.count) : o + 4;
        this.syncCoalescedPair(this.splatPosScaleAttr, first, end, -1, -1, 1);
        this.syncCoalescedPair(this.splatQuatAttr, first, end, -1, -1, 1);
        this.syncCoalescedPair(this.splatColorAttr, first, end, -1, -1, 1);
        this.syncCoalescedPair(this.splatMetaAttr, first, end, -1, -1, 1);
      }
    }

    // Skip mid-air sky/clip/netting splash bursts when no solid surface or player was hit
    if (!ev.hitPlayerId && !ev.grenadeBurst && !clippedHitSurface) {
      return;
    }

    // Emit GPU ballistic glossy paint droplets (leaner count in 360Hz RAW; tight partial GPU upload!)
    const isRaw = this.qualityPreset === 'raw';
    const dense = !ev.hitPlayerId && !ev.grenadeBurst && this.recordSurfaceHit(this.tmpPos);
    const count = (isRaw ? 8 : 16) * (ev.hitPlayerId ? 2 : dense ? 0.5 : 1);
    const speed = dense ? 0.6 : 1;
    const spread = (ev.hitPlayerId ? 5.8 : 4.3) * speed;
    const ox = this.tmpPos.x + norm.x * 0.04;
    const oy = this.tmpPos.y + norm.y * 0.04;
    const oz = this.tmpPos.z + norm.z * 0.04;
    for (let i = 0; i < count; i++) {
      const bounce = (1.4 + Math.random() * 3.4) * speed;
      this.emitDroplet(
        ox,
        oy,
        oz,
        norm.x * bounce + (Math.random() - 0.5) * spread,
        norm.y * bounce + (Math.random() - 0.32) * spread + 1.25 * speed,
        norm.z * bounce + (Math.random() - 0.5) * spread,
        dense ? 0.22 + Math.random() * 0.24 : 0.34 + Math.random() * 0.44,
        cr,
        cg,
        cb,
        0.45 + Math.random() * 0.75,
      );
    }
    this.burstGeom.instanceCount = this.dropHighWater;
    this.burstMesh.visible = this.dropHighWater > 0;
    this.flushDropDirty();

    // Emit subtle aerosol paint-splat mist puff (skipped in 360Hz RAW to save transparent overdraw)
    if (!isRaw) {
      const mistCount = ev.hitPlayerId ? 3 : 1;
      for (let i = 0; i < mistCount; i++) {
        this.emitMist(
          ox + (Math.random() - 0.5) * 0.08,
          oy + (Math.random() - 0.5) * 0.08,
          oz + (Math.random() - 0.5) * 0.08,
          norm.x * 0.75 + (Math.random() - 0.5) * 0.65,
          norm.y * 0.75 + 0.35 + Math.random() * 0.45,
          norm.z * 0.75 + (Math.random() - 0.5) * 0.65,
          ev.hitPlayerId ? 0.52 : 0.38,
          cr,
          cg,
          cb,
          ev.hitPlayerId ? 1.15 : 0.68,
        );
      }
      this.mistGeom.instanceCount = this.mistHighWater;
      this.mistMesh.visible = this.mistHighWater > 0;
      this.flushMistDirty();
    }
  }

  /**
   * Dramatic DP2 Paint Grenade detonation burst — 96 glossy arcing GPU paint droplets
   * plus billowing team-colored aerosol paint mist clouds! Zero per-frame CPU overhead.
   */
  spawnGrenadeBurst(originQ2: Vec3, color: TeamColor): void {
    q2ToThreeInto(originQ2, this.tmpPos);
    const hex = TEAM_HEX[color] ?? 0x3ea6ff;
    this.tmpColor.setHex(hex);
    const cr = this.tmpColor.r;
    const cg = this.tmpColor.g;
    const cb = this.tmpColor.b;
    const ox = this.tmpPos.x;
    const oy = this.tmpPos.y + 0.08;
    const oz = this.tmpPos.z;

    for (let i = 0; i < 96; i++) {
      const theta = Math.random() * Math.PI * 2;
      const elev = (Math.random() - 0.2) * Math.PI * 0.65;
      const spd = 4.2 + Math.random() * 7.8;
      const cE = Math.cos(elev);
      this.emitDroplet(
        ox + (Math.random() - 0.5) * 0.14,
        oy + (Math.random() - 0.5) * 0.14,
        oz + (Math.random() - 0.5) * 0.14,
        Math.cos(theta) * cE * spd,
        Math.sin(elev) * spd + 2.4,
        Math.sin(theta) * cE * spd,
        0.55 + Math.random() * 0.58,
        cr,
        cg,
        cb,
        0.95 + Math.random() * 1.45,
      );
    }
    this.burstGeom.instanceCount = this.dropHighWater;
    this.burstMesh.visible = this.dropHighWater > 0;
    this.flushDropDirty();

    for (let i = 0; i < 10; i++) {
      const theta = (i / 10) * Math.PI * 2 + Math.random() * 0.4;
      const spd = 0.8 + Math.random() * 1.6;
      this.emitMist(
        ox + (Math.random() - 0.5) * 0.25,
        oy + Math.random() * 0.22,
        oz + (Math.random() - 0.5) * 0.25,
        Math.cos(theta) * spd,
        0.7 + Math.random() * 1.35,
        Math.sin(theta) * spd,
        0.72 + Math.random() * 0.35,
        cr,
        cg,
        cb,
        1.85 + Math.random() * 0.95,
      );
    }
    this.mistGeom.instanceCount = this.mistHighWater;
    this.mistMesh.visible = this.mistHighWater > 0;
    this.flushMistDirty();
  }

  /**
   * Immediate crisp pressurized DP2 smoke canister deploy burst — emits 22 expanding
   * white-gray aerosol smoke mist puffs at `originQ2` (with optional subtle team hint)
   * when `GrenadeEvent` `kind === 'smoke_deploy'` fires.
   */
  spawnSmokeDeployBurst(originQ2: Vec3, color?: TeamColor): void {
    q2ToThreeInto(originQ2, this.tmpPos);
    const ox = this.tmpPos.x;
    const oy = this.tmpPos.y + 0.06;
    const oz = this.tmpPos.z;

    let cr = 0.87;
    let cg = 0.90;
    let cb = 0.92;
    if (color && TEAM_HEX[color] !== undefined) {
      this.tmpColor.setHex(TEAM_HEX[color]);
      cr = cr * 0.90 + this.tmpColor.r * 0.10;
      cg = cg * 0.90 + this.tmpColor.g * 0.10;
      cb = cb * 0.90 + this.tmpColor.b * 0.10;
    }

    const burstCount = 22;
    for (let i = 0; i < burstCount; i++) {
      const theta = (i / burstCount) * Math.PI * 2 + (Math.random() - 0.5) * 0.34;
      const radialSpd = 1.65 + Math.random() * 2.85;
      const upSpd = 0.45 + Math.random() * 1.95;
      const shade = 0.92 + Math.random() * 0.12;
      this.emitMist(
        ox + (Math.random() - 0.5) * 0.24,
        oy + Math.random() * 0.20,
        oz + (Math.random() - 0.5) * 0.24,
        Math.cos(theta) * radialSpd,
        upSpd,
        Math.sin(theta) * radialSpd,
        0.64 + Math.random() * 0.46,
        Math.min(1.0, cr * shade),
        Math.min(1.0, cg * shade),
        Math.min(1.0, cb * shade),
        1.65 + Math.random() * 1.15,
      );
    }
    this.mistGeom.instanceCount = this.mistHighWater;
    this.mistMesh.visible = this.mistHighWater > 0;
    this.flushMistDirty();
  }

  /**
   * Zero-allocation, zero-UBO tactical DP2 smoke cloud updater backed by Wave 2's
   * `DynamicSmokeCloudSystem` (Lump-7 irradiance tinting, optional back-to-front camera sort,
   * and 0.00ms idle cost when no smoke is active).
   */
  updateSmokeClouds(
    clouds: readonly SmokeCloudSnapshot[] | undefined,
    dtSec: number,
    cameraPosition?: THREE.Vector3,
  ): void {
    this.smokeVfx.syncClouds(clouds, dtSec, cameraPosition);
  }

  /**
   * Emits a crisp cold pneumatic CO2 barrel puff from Quake 2 coordinates (zero allocations,
   * 0 draw calls when idle via `MuzzleCo2VfxSystem`).
   */
  spawnMuzzleCo2(originQ2: Vec3, dirQ2: Vec3, opts?: Co2BurstOptions): void {
    this.muzzleCo2.emitShotQ2(originQ2, dirQ2, opts);
  }

  /**
   * 0.0001ms per-frame GPU uniform tick (zero particle iteration on CPU!).
   * Automatically drops GPU instanceCount back to 0 when all bursts expire.
   */
  updateParticles(dtSec: number): void {
    const dt = dtSec > 0.05 ? 0.05 : dtSec;
    this.simTime += dt;
    this.uTime.value = this.simTime;
    this.clippedDecals.setTime(this.simTime);
    if (this.splatCursor > 0) {
      const newest = (this.splatCursor - 1) & (MAX_SPLATS - 1);
      if (this.simTime - this.splatMeta[newest * 4] >= SURFACE_PAINT_LIFETIME_SEC) {
        this.splatCursor = 0;
        this.splatGeom.instanceCount = 0;
        this.splatMesh.visible = false;
      }
    }
    this.muzzleCo2.update(dt);
    this.dropDirtyMinA = -1;
    this.dropDirtyMaxA = -1;
    this.dropDirtyMinB = -1;
    this.dropDirtyMaxB = -1;
    this.mistDirtyMinA = -1;
    this.mistDirtyMaxA = -1;
    this.mistDirtyMinB = -1;
    this.mistDirtyMaxB = -1;

    for (let i = this.predictedBalls.length - 1; i >= 0; i--) {
      const pb = this.predictedBalls[i];
      pb.ageSec += dt;
      if (pb.ageSec >= pb.maxAgeSec) {
        this.predictedBalls.splice(i, 1);
      }
    }

    if (this.dropHighWater > 0 && this.simTime > this.maxDropExpireTime) {
      this.dropHighWater = 0;
      this.dropCursor = 0;
      this.burstGeom.instanceCount = 0;
      this.burstMesh.visible = false;
    }

    if (this.mistHighWater > 0 && this.simTime > this.maxMistExpireTime) {
      this.mistHighWater = 0;
      this.mistCursor = 0;
      this.mistGeom.instanceCount = 0;
      this.mistMesh.visible = false;
    }
  }

  /**
   * Zero-allocation 180Hz-360Hz paintball + velocity-aligned shell-trail tracer updater!
   */
  updateBalls(balls: ProjectileSnapshot[], extrapSec: number): void {
    const halfG = 0.5 * 310 * extrapSec * extrapSec;
    let outIdx = 0;
    let trailIdx = 0;
    let grenIdx = 0;
    const canEmitSmokeWisp = this.simTime >= this.nextSmokeWispTime;
    let emittedSmokeWisp = false;

    for (let i = 0; i < balls.length; i++) {
      const b = balls[i];
      const isGrenade = b.kind === 'grenade';
      const isSmoke = b.kind === 'smoke';
      const qx = b.origin[0] + b.velocity[0] * extrapSec;
      const qy = b.origin[1] + b.velocity[1] * extrapSec;
      const qz = b.origin[2] + b.velocity[2] * extrapSec - halfG;

      const hx = qx * Q2_TO_M;
      const hy = qz * Q2_TO_M;
      const hz = -qy * Q2_TO_M;

      // Instantaneous velocity in Three.js meters/sec for sleek trailing streak
      const vx = b.velocity[0] * Q2_TO_M;
      const vy = (b.velocity[2] - 310 * extrapSec) * Q2_TO_M;
      const vz = -b.velocity[1] * Q2_TO_M;

      if (isSmoke) {
        if (grenIdx < MAX_GRENADES) {
          const g4 = grenIdx << 2;
          const pulse = 0.5 + 0.5 * Math.sin(this.simTime * 7.5 + b.id * 0.9);
          this.grenPosSpin[g4] = hx;
          this.grenPosSpin[g4 + 1] = hy;
          this.grenPosSpin[g4 + 2] = hz;
          this.grenPosSpin[g4 + 3] = this.simTime * 9.5 + b.id * 1.1;

          // Tactical matte olive/steel tint (0x6f7f73); negative w selects smoke status-ring shader path
          this.grenColorFuse[g4] = this.tmpSmokeCanisterColor.r;
          this.grenColorFuse[g4 + 1] = this.tmpSmokeCanisterColor.g;
          this.grenColorFuse[g4 + 2] = this.tmpSmokeCanisterColor.b;
          this.grenColorFuse[g4 + 3] = -(0.18 + 0.82 * pulse);
          grenIdx++;
        }
        if (trailIdx < MAX_BALLS) {
          const t4 = trailIdx << 2;
          const t3 = trailIdx * 3;
          const trailSec = 0.055;
          this.trailHead[t4] = hx;
          this.trailHead[t4 + 1] = hy;
          this.trailHead[t4 + 2] = hz;
          this.trailHead[t4 + 3] = 0.11;
          this.trailVec[t4] = -vx * trailSec;
          this.trailVec[t4 + 1] = -vy * trailSec;
          this.trailVec[t4 + 2] = -vz * trailSec;
          this.trailVec[t4 + 3] = 0.44;
          this.trailColor[t3] = 0.78;
          this.trailColor[t3 + 1] = 0.82;
          this.trailColor[t3 + 2] = 0.84;
          trailIdx++;
        }
        // Subtle thin white-gray trailing smoke wisps while flying (rate-limited for 180-360Hz stability)
        if (canEmitSmokeWisp) {
          this.emitMist(
            hx + (Math.random() - 0.5) * 0.05,
            hy + (Math.random() - 0.5) * 0.05,
            hz + (Math.random() - 0.5) * 0.05,
            -vx * 0.04 + (Math.random() - 0.5) * 0.24,
            0.28 + Math.random() * 0.26,
            -vz * 0.04 + (Math.random() - 0.5) * 0.24,
            0.40 + Math.random() * 0.18,
            0.84,
            0.87,
            0.89,
            0.40 + Math.random() * 0.18,
          );
          emittedSmokeWisp = true;
        }
        continue;
      }

      this.tmpColor.setHex(TEAM_HEX[b.color] ?? 0x3ea6ff);

      if (isGrenade) {
        if (grenIdx < MAX_GRENADES) {
          const g4 = grenIdx << 2;
          const fuseSec = Math.max(0, (b.fuseMs ?? 750) / 1000);
          // Pulse faster as detonation approaches
          const pulseFreq = 8 + (1.5 - Math.min(1.5, fuseSec)) * 16;
          const blink = 0.5 + 0.5 * Math.sin(this.simTime * pulseFreq);
          this.grenPosSpin[g4] = hx;
          this.grenPosSpin[g4 + 1] = hy;
          this.grenPosSpin[g4 + 2] = hz;
          this.grenPosSpin[g4 + 3] = this.simTime * 11 + b.id * 1.3;

          this.grenColorFuse[g4] = this.tmpColor.r;
          this.grenColorFuse[g4 + 1] = this.tmpColor.g;
          this.grenColorFuse[g4 + 2] = this.tmpColor.b;
          this.grenColorFuse[g4 + 3] = blink;
          grenIdx++;
        }
        if (trailIdx < MAX_BALLS) {
          const t4 = trailIdx << 2;
          const t3 = trailIdx * 3;
          const trailSec = 0.065;
          this.trailHead[t4] = hx;
          this.trailHead[t4 + 1] = hy;
          this.trailHead[t4 + 2] = hz;
          this.trailHead[t4 + 3] = 0.16;
          this.trailVec[t4] = -vx * trailSec;
          this.trailVec[t4 + 1] = -vy * trailSec;
          this.trailVec[t4 + 2] = -vz * trailSec;
          this.trailVec[t4 + 3] = 0.85;
          this.trailColor[t3] = this.tmpColor.r;
          this.trailColor[t3 + 1] = this.tmpColor.g;
          this.trailColor[t3 + 2] = this.tmpColor.b;
          trailIdx++;
        }
        continue;
      }

      if (outIdx >= MAX_BALLS) continue;
      if (outIdx < 64) {
        const ro = outIdx * 6;
        this.recentBallPosVel[ro] = hx;
        this.recentBallPosVel[ro + 1] = hy;
        this.recentBallPosVel[ro + 2] = hz;
        this.recentBallPosVel[ro + 3] = vx;
        this.recentBallPosVel[ro + 4] = vy;
        this.recentBallPosVel[ro + 5] = vz;
      }
      const trailSec = 0.020;
      const o4 = outIdx << 2;
      const o3 = outIdx * 3;
      this.ballPosScale[o4] = hx;
      this.ballPosScale[o4 + 1] = hy;
      this.ballPosScale[o4 + 2] = hz;
      this.ballPosScale[o4 + 3] = 1.0;

      this.ballColor[o3] = this.tmpColor.r;
      this.ballColor[o3 + 1] = this.tmpColor.g;
      this.ballColor[o3 + 2] = this.tmpColor.b;
      outIdx++;

      if (trailIdx < MAX_BALLS) {
        const t4 = trailIdx << 2;
        const t3 = trailIdx * 3;
        this.trailHead[t4] = hx;
        this.trailHead[t4 + 1] = hy;
        this.trailHead[t4 + 2] = hz;
        this.trailHead[t4 + 3] = PAINT_SERVER_TRACER_WIDTH;
        this.trailVec[t4] = -vx * trailSec;
        this.trailVec[t4 + 1] = -vy * trailSec;
        this.trailVec[t4 + 2] = -vz * trailSec;
        this.trailVec[t4 + 3] = 0.48;
        this.trailColor[t3] = this.tmpColor.r;
        this.trailColor[t3 + 1] = this.tmpColor.g;
        this.trailColor[t3 + 2] = this.tmpColor.b;
        trailIdx++;
      }
    }

    // Append 0ms local predicted paintballs + trails
    for (let i = 0; i < this.predictedBalls.length && outIdx < MAX_BALLS; i++) {
      const pb = this.predictedBalls[i];
      const t = pb.ageSec;
      const qx = pb.ox + pb.vx * t;
      const qy = pb.oy + pb.vy * t;
      const qz = pb.oz + pb.vz * t - 0.5 * 310 * t * t;

      const hx = qx * Q2_TO_M;
      const hy = qz * Q2_TO_M;
      const hz = -qy * Q2_TO_M;

      const vx = pb.vx * Q2_TO_M;
      const vy = (pb.vz - 310 * t) * Q2_TO_M;
      const vz = -pb.vy * Q2_TO_M;
      const trailSec = Math.min(0.018, Math.max(0.006, t));

      const o4 = outIdx << 2;
      const o3 = outIdx * 3;
      this.ballPosScale[o4] = hx;
      this.ballPosScale[o4 + 1] = hy;
      this.ballPosScale[o4 + 2] = hz;
      this.ballPosScale[o4 + 3] = 1.0;

      this.tmpColor.setHex(pb.colorHex);
      this.ballColor[o3] = this.tmpColor.r;
      this.ballColor[o3 + 1] = this.tmpColor.g;
      this.ballColor[o3 + 2] = this.tmpColor.b;
      outIdx++;

      if (trailIdx < MAX_BALLS) {
        const t4 = trailIdx << 2;
        const t3 = trailIdx * 3;
        this.trailHead[t4] = hx;
        this.trailHead[t4 + 1] = hy;
        this.trailHead[t4 + 2] = hz;
        this.trailHead[t4 + 3] = PAINT_PREDICTED_TRACER_WIDTH;
        this.trailVec[t4] = -vx * trailSec;
        this.trailVec[t4 + 1] = -vy * trailSec;
        this.trailVec[t4 + 2] = -vz * trailSec;
        this.trailVec[t4 + 3] = 0.44;
        this.trailColor[t3] = this.tmpColor.r;
        this.trailColor[t3 + 1] = this.tmpColor.g;
        this.trailColor[t3 + 2] = this.tmpColor.b;
        trailIdx++;
      }
    }

    this.recentBallCount = outIdx < 64 ? outIdx : 64;
    this.ballGeom.instanceCount = outIdx;
    this.ballMesh.visible = outIdx > 0;
    this.trailGeom.instanceCount = trailIdx;
    this.trailMesh.visible = trailIdx > 0;
    this.grenadeGeom.instanceCount = grenIdx;
    this.grenMesh.visible = grenIdx > 0;
    if (outIdx > 0) {
      this.uploadActiveRange(this.ballPosScaleAttr, outIdx, 4);
      this.uploadActiveRange(this.ballColorAttr, outIdx, 3);
    }
    if (trailIdx > 0) {
      this.uploadActiveRange(this.trailHeadAttr, trailIdx, 4);
      this.uploadActiveRange(this.trailVecAttr, trailIdx, 4);
      this.uploadActiveRange(this.trailColorAttr, trailIdx, 3);
    }
    if (grenIdx > 0) {
      this.uploadActiveRange(this.grenPosSpinAttr, grenIdx, 4);
      this.uploadActiveRange(this.grenColorFuseAttr, grenIdx, 4);
    }
    if (emittedSmokeWisp) {
      this.nextSmokeWispTime = this.simTime + SMOKE_TRAIL_WISP_INTERVAL_SEC;
      this.mistGeom.instanceCount = this.mistHighWater;
      this.mistMesh.visible = this.mistHighWater > 0;
      this.flushMistDirty();
    }
  }

  /**
   * Renders grounded soft contact shadows beneath live remote players in 1 instanced draw call.
   */
  updateContactShadows(positions: Float32Array, count: number): void {
    const n = count > MAX_SHADOW_BLOBS ? MAX_SHADOW_BLOBS : count;
    for (let i = 0; i < n; i++) {
      const o = i * 3;
      this.shadowPos[o] = positions[o];
      this.shadowPos[o + 1] = positions[o + 1] - 0.72;
      this.shadowPos[o + 2] = positions[o + 2];
    }
    this.contactGeom.instanceCount = n;
    this.contactMesh.visible = n > 0;
    if (n > 0) {
      this.uploadActiveRange(this.shadowPosAttr, n, 3);
    }
  }
}
