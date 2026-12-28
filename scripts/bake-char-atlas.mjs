#!/usr/bin/env node
/**
 * Offline DP3-Web Character & Weapon Single-Atlas Asset Diet Baker (`scripts/bake-char-atlas.mjs`)
 *
 * Scans read-only `DP3_PBALL_DIR` (NEVER modifies source assets!) and crushes:
 *   - 42+ MB of per-team 1024px `players/male/default{r,b,p,y}_*.png` (~117 MB VRAM)
 *     -> ONE shared 3x2 (`1536x1024`) GPU-tintable single-atlas WebP set:
 *        * `athlete_albedo.webp`     (sRGB neutral luminance + preserved white logos / dark pads)
 *        * `athlete_mask_rough.webp` (linear RGB: R=teamMask, G=roughness, B=metalness)
 *        * `athlete_normal.webp`     (linear re-normalized tangent-space normal atlas)
 *   - 13.5+ MB of raw 1024px `models/weapons/g_<marker>/*.png` skins
 *     -> compact 512px WebP pairs `weapons/<markerId>_{albedo,normal}.webp`
 *   - Optional BasisU/UASTC `.ktx2` when `toktx` is present on PATH.
 *
 * Emits `manifest.json` with exact `flipY=true` UV sub-rects `{ u0, v0, u1, v1 }` per kit part,
 * weapon entries, and byte-size savings telemetry into gitignored `apps/client/public/.cache/char/`.
 *
 * Usage:
 *   node scripts/bake-char-atlas.mjs [--pball <dir>] [--out <dir>]
 *                                    [--albedo-q <1-100>] [--normal-q <1-100>]
 *                                    [--weapon-size <px>] [--format auto|webp|ktx2|both]
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');

const DEFAULT_PBALL_CANDIDATES = [
  process.env.DP3_PBALL_DIR,
  path.resolve(REPO_ROOT, '../DP3/DP3-RTX-main/Q2RTX/pball'),
  path.resolve(REPO_ROOT, '../DP3/digitalpaintball/paintball2/pball'),
  path.resolve(REPO_ROOT, '../pball'),
  '/data/pball',
].filter(Boolean);

const ATLAS_COLS = 3;
const ATLAS_ROWS = 2;
const CELL_SIZE = 512;
const GUTTER_PX = 4;
const INNER_SIZE = CELL_SIZE - GUTTER_PX * 2; // 504x504 inner tile + 4px clamped gutter on each side
const ATLAS_W = ATLAS_COLS * CELL_SIZE; // 1536
const ATLAS_H = ATLAS_ROWS * CELL_SIZE; // 1024

const KIT_PARTS = [
  { id: 'jersey', col: 0, row: 0 },
  { id: 'pants', col: 1, row: 0 },
  { id: 'mask', col: 2, row: 0 },
  { id: 'lens', col: 0, row: 1 },
  { id: 'gloves', col: 1, row: 1 },
  { id: 'shoes', col: 2, row: 1 },
];

const WEAPON_SPECS = [
  { id: 'autococker', albedo: 'models/weapons/g_autoc/skin.png', normal: 'models/weapons/g_autoc/skin_n.png' },
  { id: 'automag', albedo: 'models/weapons/g_autom/skin.png', normal: 'models/weapons/g_autom/skin_n.png' },
  { id: 'pgp', albedo: 'models/weapons/g_pgp/pgp_skin.png', normal: 'models/weapons/g_pgp/pgp_skin_n.png' },
  { id: 'carbine', albedo: 'models/weapons/g_68carbine/skin.png', normal: 'models/weapons/g_68carbine/skin_n.png' },
  { id: 'spyder', albedo: 'models/weapons/g_spyder/skin.png', normal: 'models/weapons/g_spyder/skin_n.png' },
  { id: 'stingray', albedo: 'models/weapons/g_sting/skin.png', normal: 'models/weapons/g_sting/skin_n.png' },
  { id: 'trracer', albedo: 'models/weapons/g_trrac/skin.png', normal: 'models/weapons/g_trrac/skin_n.png' },
  { id: 'vm68', albedo: 'models/weapons/g_vm68/skin.png', normal: 'models/weapons/g_vm68/skin_n.png' },
];

// First-person `models/weapons/v_*` viewmodel skins (including remastered `v_pgp` TGA set)
const VIEWMODEL_SPECS = [
  { id: 'autococker', albedo: 'models/weapons/v_autoc/skin.png', normal: 'models/weapons/v_autoc/skin_n.png' },
  { id: 'automag', albedo: 'models/weapons/v_autom/skin.png', normal: 'models/weapons/v_autom/skin_n.png' },
  { id: 'carbine', albedo: 'models/weapons/v_68carbine/skin.png', normal: 'models/weapons/v_68carbine/skin_n.png' },
  { id: 'spyder', albedo: 'models/weapons/v_spyder/skin.png', normal: 'models/weapons/v_spyder/skin_n.png' },
  { id: 'stingray', albedo: 'models/weapons/v_sting/skin.png', normal: 'models/weapons/v_sting/skin_n.png' },
  { id: 'trracer', albedo: 'models/weapons/v_trrac/skin.png', normal: 'models/weapons/v_trrac/skin_n.png' },
  { id: 'vm68', albedo: 'models/weapons/v_vm68/skin.png', normal: 'models/weapons/v_vm68/skin_n.png' },
  { id: 'pgp_body', albedo: 'models/weapons/v_pgp/dp3_body_base.tga', normal: 'models/weapons/v_pgp/dp3_body_normal.tga' },
  { id: 'pgp_hand', albedo: 'models/weapons/v_pgp/dp3_hand_base.tga', normal: 'models/weapons/v_pgp/dp3_hand_normal.tga' },
  { id: 'pgp_pump', albedo: 'models/weapons/v_pgp/dp3_pump_base.tga', normal: 'models/weapons/v_pgp/dp3_pump_normal.tga' },
];

function parseArgs(argv) {
  const opts = {
    pball: null,
    out: path.join(REPO_ROOT, 'apps', 'client', 'public', '.cache', 'char'),
    albedoQuality: 82,
    maskQuality: 88,
    normalQuality: 86,
    weaponAlbedoQuality: 82,
    weaponNormalQuality: 85,
    weaponSize: 512,
    format: 'auto',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--pball' && argv[i + 1]) opts.pball = argv[++i];
    else if (a === '--out' && argv[i + 1]) opts.out = path.resolve(argv[++i]);
    else if (a === '--albedo-q' && argv[i + 1]) opts.albedoQuality = clampInt(argv[++i], 1, 100);
    else if (a === '--mask-q' && argv[i + 1]) opts.maskQuality = clampInt(argv[++i], 1, 100);
    else if (a === '--normal-q' && argv[i + 1]) opts.normalQuality = clampInt(argv[++i], 1, 100);
    else if (a === '--weapon-size' && argv[i + 1]) opts.weaponSize = clampInt(argv[++i], 128, 1024);
    else if (a === '--format' && argv[i + 1]) opts.format = argv[++i].toLowerCase();
    else if (a === '--help' || a === '-h') {
      console.log(
        'Usage: node scripts/bake-char-atlas.mjs [--pball <dir>] [--out <dir>] [--albedo-q <1-100>] [--normal-q <1-100>] [--weapon-size <px>] [--format auto|webp|ktx2|both]',
      );
      process.exit(0);
    }
  }
  return opts;
}

function clampInt(v, lo, hi) {
  const n = Number(v) | 0;
  return n < lo ? lo : n > hi ? hi : n;
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function smoothstep(edge0, edge1, x) {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function ensureGitignoreHasCache() {
  const giPath = path.join(REPO_ROOT, '.gitignore');
  if (!fs.existsSync(giPath)) {
    fs.writeFileSync(giPath, '.cache/\n', 'utf8');
    return true;
  }
  const content = fs.readFileSync(giPath, 'utf8');
  const lines = content.split(/\r?\n/).map((l) => l.trim());
  if (lines.includes('.cache/') || lines.includes('.cache') || lines.includes('/.cache/')) {
    return false;
  }
  const sep = content.endsWith('\n') || content.length === 0 ? '' : '\n';
  fs.writeFileSync(giPath, `${content}${sep}.cache/\n`, 'utf8');
  return true;
}

function hasCommand(cmd, args = ['-version']) {
  const res = spawnSync(cmd, args, { stdio: 'ignore' });
  return res.status === 0 || res.status === 1;
}

function probeDimensions(filePath) {
  const res = spawnSync(
    'ffprobe',
    ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'json', filePath],
    { encoding: 'utf8' },
  );
  if (res.status !== 0) throw new Error(`ffprobe failed on ${filePath}: ${res.stderr}`);
  const parsed = JSON.parse(res.stdout);
  const st = parsed.streams?.[0];
  if (!st?.width || !st?.height) throw new Error(`Missing dimensions for ${filePath}`);
  return { width: st.width, height: st.height };
}

/**
 * Decodes & Lanczos-resamples an image to straight unpremultiplied RGBA8888 (`w * h * 4`).
 * Verified on DP3 PNGs where `albedo.a` holds roughness and `normal.a` holds metalness (often 0):
 * ffmpeg preserves RGB intact without alpha premultiplication!
 */
function decodeImageRgba(filePath, w, h) {
  const res = spawnSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      filePath,
      '-vf',
      `scale=${w}:${h}:flags=lanczos`,
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgba',
      'pipe:1',
    ],
    { maxBuffer: w * h * 4 + 4096 },
  );
  if (res.status !== 0) {
    throw new Error(`ffmpeg decode failed for ${filePath}: ${res.stderr?.toString()}`);
  }
  return new Uint8Array(res.stdout.buffer, res.stdout.byteOffset, res.stdout.byteLength);
}

function encodeWebpRgb(rgbOrRgba, width, height, outPath, quality, pixFmt = 'rgb24') {
  return new Promise((resolve, reject) => {
    const args = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'rawvideo',
      '-pix_fmt',
      pixFmt,
      '-s',
      `${width}x${height}`,
      '-i',
      'pipe:0',
      '-c:v',
      'libwebp',
      '-quality',
      String(quality),
      '-compression_level',
      '6',
      '-y',
      outPath,
    ];
    const child = spawn('ffmpeg', args, { stdio: ['pipe', 'ignore', 'pipe'] });
    let errText = '';
    child.stderr.on('data', (d) => {
      errText += String(d);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg webp encode exit ${code}: ${errText.trim()}`));
    });
    child.stdin.end(Buffer.from(rgbOrRgba.buffer, rgbOrRgba.byteOffset, rgbOrRgba.byteLength));
  });
}

function encodeKtx2WithToktx(srcWebpPath, outKtx2Path, { srgb, isNormal }) {
  return new Promise((resolve, reject) => {
    const args = [
      '--t2',
      '--uastc',
      '2',
      '--zcmp',
      '18',
      '--genmipmap',
      '--assign_oetf',
      srgb ? 'srgb' : 'linear',
      ...(isNormal ? ['--normal_mode'] : []),
      outKtx2Path,
      srcWebpPath,
    ];
    const child = spawn('toktx', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let errText = '';
    child.stderr.on('data', (d) => {
      errText += String(d);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`toktx exit ${code}: ${errText.trim()}`));
    });
  });
}

/**
 * Copies a `srcW x srcH` RGB24 tile into `(cellX + GUTTER_PX, cellY + GUTTER_PX)` of the
 * `ATLAS_W x ATLAS_H` RGB24 atlas and fills the surrounding `GUTTER_PX` border (edges + corners)
 * by clamping outermost interior pixels so bilinear & mipmap sampling NEVER bleeds across parts!
 */
function blitTileWithGutterRgb24(atlasRgb, tileRgb, col, row) {
  const cellX = col * CELL_SIZE;
  const cellY = row * CELL_SIZE;

  for (let cy = 0; cy < CELL_SIZE; cy++) {
    const sy = Math.max(0, Math.min(INNER_SIZE - 1, cy - GUTTER_PX));
    const dstY = cellY + cy;
    for (let cx = 0; cx < CELL_SIZE; cx++) {
      const sx = Math.max(0, Math.min(INNER_SIZE - 1, cx - GUTTER_PX));
      const dstX = cellX + cx;
      const sOff = (sy * INNER_SIZE + sx) * 3;
      const dOff = (dstY * ATLAS_W + dstX) * 3;
      atlasRgb[dOff] = tileRgb[sOff];
      atlasRgb[dOff + 1] = tileRgb[sOff + 1];
      atlasRgb[dOff + 2] = tileRgb[sOff + 2];
    }
  }
}

/**
 * Re-normalizes an RGBA8888 normal buffer into opaque RGB24 unit vectors so tangent-space
 * normals stay crisp after downsampling and never lose pixels where source metalness alpha = 0.
 */
function renormalizeNormalsToRgb24(rgba, pixelCount) {
  const out = new Uint8Array(pixelCount * 3);
  for (let i = 0; i < pixelCount; i++) {
    const s = i << 2;
    const d = i * 3;
    const nx = (rgba[s] / 255) * 2 - 1;
    const ny = (rgba[s + 1] / 255) * 2 - 1;
    const nz = Math.max(0.05, (rgba[s + 2] / 255) * 2 - 1);
    const invLen = 1 / (Math.hypot(nx, ny, nz) || 1);
    out[d] = Math.round((nx * invLen * 0.5 + 0.5) * 255);
    out[d + 1] = Math.round((ny * invLen * 0.5 + 0.5) * 255);
    out[d + 2] = Math.round((nz * invLen * 0.5 + 0.5) * 255);
  }
  return out;
}

function averageAlpha(rgba, pixelCount) {
  let sum = 0;
  for (let i = 0; i < pixelCount; i++) sum += rgba[(i << 2) + 3];
  return Number((sum / (Math.max(1, pixelCount) * 255)).toFixed(3));
}

function rgbaToOpaqueRgb24(rgba, pixelCount) {
  const out = new Uint8Array(pixelCount * 3);
  for (let i = 0; i < pixelCount; i++) {
    const s = i << 2;
    const d = i * 3;
    out[d] = rgba[s];
    out[d + 1] = rgba[s + 1];
    out[d + 2] = rgba[s + 2];
  }
  return out;
}

/**
 * Computes pixel-accurate neutral albedo + (teamMask, roughness, metalness) + unit normal
 * for one player kit part by comparing `defaultr_<part>.png` vs `defaultb_<part>.png`
 * and extracting straight alpha roughness/metalness channels.
 */
function processKitPart(redRgba, blueRgba, normRgba, partId) {
  const count = INNER_SIZE * INNER_SIZE;
  const albedoRgb = new Uint8Array(count * 3);
  const maskRoughRgb = new Uint8Array(count * 3);
  const normalRgb = renormalizeNormalsToRgb24(normRgba, count);

  let maskedPixels = 0;

  for (let i = 0; i < count; i++) {
    const s = i << 2;
    const d = i * 3;

    const rR = redRgba[s];
    const rG = redRgba[s + 1];
    const rB = redRgba[s + 2];
    const rA = redRgba[s + 3];

    const bR = blueRgba[s];
    const bG = blueRgba[s + 1];
    const bB = blueRgba[s + 2];
    const bA = blueRgba[s + 3];

    const metalByte = normRgba[s + 3];
    const roughByte = Math.round((rA + bA) * 0.5);

    const dr = rR - bR;
    const dg = rG - bG;
    const db = rB - bB;
    const distRB = Math.hypot(dr, dg, db);

    const peakR = Math.max(rR, rG, rB);
    const peakB = Math.max(bR, bG, bB);
    const peak = Math.max(peakR, peakB);

    // Gate out compression noise (~0..10) so neutral white `dp` logo & black carbon pads stay mask=0.
    // Relative chromatic shift handles both bright pastel trim (partial mask) & dark fabric creases (full mask).
    const gate = smoothstep(10, 24, distRB);
    const relShift = distRB / Math.max(peak, 20);
    const rawMask = gate * clamp01((relShift - 0.08) / 0.82);
    // Slightly crisp up strong jersey/mask/lens fabric while preserving smooth anti-aliased edges
    const teamMask = rawMask > 0.01 ? clamp01(smoothstep(0.02, 0.92, rawMask)) : 0;
    if (teamMask > 0.5) maskedPixels++;

    // Neutral regions keep exact averaged RGB (preserves pure white `dp` emblem, silver stripes, black carbon).
    // Any pixel that shifts between Red & Blue teams is desaturated first so Red+Blue averaging NEVER leaves
    // a lavender cast (e.g. subtle visor reflection or knee piping), then lifted to high-contrast neutral luminance!
    const avgR = (rR + bR) * 0.5;
    const avgG = (rG + bG) * 0.5;
    const avgB = (rB + bB) * 0.5;
    const avgLuma = 0.299 * avgR + 0.587 * avgG + 0.114 * avgB;
    const desatGate = smoothstep(8, 22, distRB);
    const baseR = avgR * (1 - desatGate) + avgLuma * desatGate;
    const baseG = avgG * (1 - desatGate) + avgLuma * desatGate;
    const baseB = avgB * (1 - desatGate) + avgLuma * desatGate;

    const neutralPeak = (peakR + peakB) * 0.5;
    // Slight brightness lift (1.12x; 1.04x on already-bright visor lens) restores full dynamic range for TSL tinting
    const lift = partId === 'lens' ? 1.04 : 1.12;
    const neutralV = Math.min(255, Math.round(neutralPeak * lift));

    const invM = 1 - teamMask;
    albedoRgb[d] = Math.min(255, Math.round(baseR * invM + neutralV * teamMask));
    albedoRgb[d + 1] = Math.min(255, Math.round(baseG * invM + neutralV * teamMask));
    albedoRgb[d + 2] = Math.min(255, Math.round(baseB * invM + neutralV * teamMask));

    // Packed linear mask/PBR map: R = teamMask, G = roughness, B = metalness
    maskRoughRgb[d] = Math.round(teamMask * 255);
    maskRoughRgb[d + 1] = roughByte;
    maskRoughRgb[d + 2] = metalByte;
  }

  return {
    albedoRgb,
    maskRoughRgb,
    normalRgb,
    maskedFraction: maskedPixels / count,
  };
}

function computeUvRect(col, row) {
  const px0 = col * CELL_SIZE + GUTTER_PX;
  const px1 = col * CELL_SIZE + CELL_SIZE - GUTTER_PX;
  const py0 = row * CELL_SIZE + GUTTER_PX;
  const py1 = row * CELL_SIZE + CELL_SIZE - GUTTER_PX;
  // Three.js flipY=true UV space: v=0 at canvas bottom (y=ATLAS_H), v=1 at canvas top (y=0)
  return {
    u0: Number((px0 / ATLAS_W).toFixed(8)),
    v0: Number((1 - py1 / ATLAS_H).toFixed(8)),
    u1: Number((px1 / ATLAS_W).toFixed(8)),
    v1: Number((1 - py0 / ATLAS_H).toFixed(8)),
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const tStart = Date.now();

  const pballDir =
    opts.pball ?? DEFAULT_PBALL_CANDIDATES.find((dir) => fs.existsSync(path.join(dir, 'players', 'male'))) ?? null;

  if (!pballDir || !fs.existsSync(path.join(pballDir, 'players', 'male'))) {
    console.error('[bake-char-atlas] Could not locate read-only DP3 pball/players/male directory.');
    console.error('[bake-char-atlas] Pass --pball <path> or set DP3_PBALL_DIR.');
    process.exit(1);
  }

  const hasFfmpeg = hasCommand('ffmpeg', ['-version']);
  const hasToktx = hasCommand('toktx', ['--version']);
  if (!hasFfmpeg) {
    console.error('[bake-char-atlas] ffmpeg (with libwebp) + ffprobe are required.');
    process.exit(1);
  }
  const wantKtx2 = (opts.format === 'ktx2' || opts.format === 'both' || opts.format === 'auto') && hasToktx;

  if (ensureGitignoreHasCache()) {
    console.log('[bake-char-atlas] Added `.cache/` to .gitignore');
  }

  const outWeaponsDir = path.join(opts.out, 'weapons');
  const outViewmodelsDir = path.join(opts.out, 'viewmodels');
  fs.mkdirSync(outWeaponsDir, { recursive: true });
  fs.mkdirSync(outViewmodelsDir, { recursive: true });

  // Measure raw input PNG footprint (all 4 teams * 6 kit parts * albedo+normal + 8 weapon skin pairs)
  const playersMaleDir = path.join(pballDir, 'players', 'male');
  let rawPlayerPngBytes = 0;
  for (const teamCode of ['r', 'b', 'p', 'y']) {
    for (const part of KIT_PARTS) {
      for (const suf of ['', '_n']) {
        const p = path.join(playersMaleDir, `default${teamCode}_${part.id}${suf}.png`);
        if (fs.existsSync(p)) rawPlayerPngBytes += fs.statSync(p).size;
      }
    }
  }

  console.log(`[bake-char-atlas] Source (read-only): ${pballDir}`);
  console.log(`[bake-char-atlas] Output (gitignored): ${opts.out}`);
  console.log(`[bake-char-atlas] Building ${ATLAS_W}x${ATLAS_H} (3x2, ${CELL_SIZE}px cells, ${GUTTER_PX}px gutters) single-atlas...`);

  const atlasAlbedo = new Uint8Array(ATLAS_W * ATLAS_H * 3);
  const atlasMaskRough = new Uint8Array(ATLAS_W * ATLAS_H * 3);
  const atlasNormal = new Uint8Array(ATLAS_W * ATLAS_H * 3);

  const partEntries = {};
  for (const part of KIT_PARTS) {
    const redPath = path.join(playersMaleDir, `defaultr_${part.id}.png`);
    const bluePath = path.join(playersMaleDir, `defaultb_${part.id}.png`);
    const normPath = path.join(playersMaleDir, `defaultr_${part.id}_n.png`);

    const srcDims = probeDimensions(redPath);
    const redRgba = decodeImageRgba(redPath, INNER_SIZE, INNER_SIZE);
    const blueRgba = decodeImageRgba(bluePath, INNER_SIZE, INNER_SIZE);
    const normRgba = decodeImageRgba(normPath, INNER_SIZE, INNER_SIZE);

    const processed = processKitPart(redRgba, blueRgba, normRgba, part.id);
    blitTileWithGutterRgb24(atlasAlbedo, processed.albedoRgb, part.col, part.row);
    blitTileWithGutterRgb24(atlasMaskRough, processed.maskRoughRgb, part.col, part.row);
    blitTileWithGutterRgb24(atlasNormal, processed.normalRgb, part.col, part.row);

    const rect = computeUvRect(part.col, part.row);
    partEntries[part.id] = {
      col: part.col,
      row: part.row,
      ...rect,
      sourceSize: [srcDims.width, srcDims.height],
      maskedPct: Number((processed.maskedFraction * 100).toFixed(1)),
    };
    console.log(
      `  [part] ${part.id.padEnd(7)} (${srcDims.width}x${srcDims.height}) -> cell(${part.col},${part.row}) teamMask=${(processed.maskedFraction * 100).toFixed(1)}%`,
    );
  }

  const albedoPath = path.join(opts.out, 'athlete_albedo.webp');
  const maskRoughPath = path.join(opts.out, 'athlete_mask_rough.webp');
  const normalPath = path.join(opts.out, 'athlete_normal.webp');

  await Promise.all([
    encodeWebpRgb(atlasAlbedo, ATLAS_W, ATLAS_H, albedoPath, opts.albedoQuality, 'rgb24'),
    encodeWebpRgb(atlasMaskRough, ATLAS_W, ATLAS_H, maskRoughPath, opts.maskQuality, 'rgb24'),
    encodeWebpRgb(atlasNormal, ATLAS_W, ATLAS_H, normalPath, opts.normalQuality, 'rgb24'),
  ]);

  const atlasFiles = {
    albedo: 'athlete_albedo.webp',
    maskRough: 'athlete_mask_rough.webp',
    normal: 'athlete_normal.webp',
  };

  if (wantKtx2) {
    const ktxAlbedo = path.join(opts.out, 'athlete_albedo.ktx2');
    const ktxMaskRough = path.join(opts.out, 'athlete_mask_rough.ktx2');
    const ktxNormal = path.join(opts.out, 'athlete_normal.ktx2');
    await Promise.all([
      encodeKtx2WithToktx(albedoPath, ktxAlbedo, { srgb: true, isNormal: false }),
      encodeKtx2WithToktx(maskRoughPath, ktxMaskRough, { srgb: false, isNormal: false }),
      encodeKtx2WithToktx(normalPath, ktxNormal, { srgb: false, isNormal: true }),
    ]);
    atlasFiles.albedoKtx2 = 'athlete_albedo.ktx2';
    atlasFiles.maskRoughKtx2 = 'athlete_mask_rough.ktx2';
    atlasFiles.normalKtx2 = 'athlete_normal.ktx2';
  }

  const atlasAlbedoBytes = fs.statSync(albedoPath).size;
  const atlasMaskRoughBytes = fs.statSync(maskRoughPath).size;
  const atlasNormalBytes = fs.statSync(normalPath).size;
  const bakedAtlasBytes = atlasAlbedoBytes + atlasMaskRoughBytes + atlasNormalBytes;

  // Bake neutral 7th `tris.iqm` mesh (`default_face.png` + `default_face_n.png`) at exact 1:2 aspect (256x512)
  let rawFaceBytes = 0;
  let bakedFaceBytes = 0;
  let faceEntry = null;
  const faceSrc = path.join(playersMaleDir, 'default_face.png');
  const faceNormSrc = path.join(playersMaleDir, 'default_face_n.png');
  if (fs.existsSync(faceSrc)) {
    rawFaceBytes += fs.statSync(faceSrc).size;
    if (fs.existsSync(faceNormSrc)) rawFaceBytes += fs.statSync(faceNormSrc).size;
    const faceW = 256;
    const faceH = 512;
    const faceRgba = decodeImageRgba(faceSrc, faceW, faceH);
    const faceRgb = rgbaToOpaqueRgb24(faceRgba, faceW * faceH);
    const faceOut = path.join(opts.out, 'face_albedo.webp');
    await encodeWebpRgb(faceRgb, faceW, faceH, faceOut, opts.albedoQuality, 'rgb24');
    bakedFaceBytes += fs.statSync(faceOut).size;

    faceEntry = {
      width: faceW,
      height: faceH,
      albedo: 'face_albedo.webp',
      roughness: averageAlpha(faceRgba, faceW * faceH),
      metalness: 0,
    };

    if (fs.existsSync(faceNormSrc)) {
      const fnRgba = decodeImageRgba(faceNormSrc, faceW, faceH);
      const fnRgb = renormalizeNormalsToRgb24(fnRgba, faceW * faceH);
      const fnOut = path.join(opts.out, 'face_normal.webp');
      await encodeWebpRgb(fnRgb, faceW, faceH, fnOut, opts.normalQuality, 'rgb24');
      bakedFaceBytes += fs.statSync(fnOut).size;
      faceEntry.normal = 'face_normal.webp';
      faceEntry.metalness = averageAlpha(fnRgba, faceW * faceH);
    }
  }

  // Transcode all 8 weapon skins into crisp 512px (aspect-preserving) WebP albedo + normal pairs
  let rawWeaponPngBytes = 0;
  let bakedWeaponsBytes = 0;
  const weaponEntries = {};

  for (const w of WEAPON_SPECS) {
    const srcAlbedo = path.join(pballDir, w.albedo);
    const srcNormal = path.join(pballDir, w.normal);
    if (!fs.existsSync(srcAlbedo)) continue;

    rawWeaponPngBytes += fs.statSync(srcAlbedo).size;
    if (fs.existsSync(srcNormal)) rawWeaponPngBytes += fs.statSync(srcNormal).size;

    const dims = probeDimensions(srcAlbedo);
    const scale = Math.min(1, opts.weaponSize / Math.max(dims.width, dims.height));
    const dstW = Math.max(64, Math.round((dims.width * scale) / 4) * 4);
    const dstH = Math.max(64, Math.round((dims.height * scale) / 4) * 4);

    const albRgba = decodeImageRgba(srcAlbedo, dstW, dstH);
    const albRgb = rgbaToOpaqueRgb24(albRgba, dstW * dstH);
    const outAlbRel = `weapons/${w.id}_albedo.webp`;
    const outAlbPath = path.join(opts.out, outAlbRel);
    await encodeWebpRgb(albRgb, dstW, dstH, outAlbPath, opts.weaponAlbedoQuality, 'rgb24');
    const albSize = fs.statSync(outAlbPath).size;
    bakedWeaponsBytes += albSize;

    const wEntry = {
      width: dstW,
      height: dstH,
      albedo: outAlbRel,
    };

    if (fs.existsSync(srcNormal)) {
      const nRgba = decodeImageRgba(srcNormal, dstW, dstH);
      const nRgb = renormalizeNormalsToRgb24(nRgba, dstW * dstH);
      const outNormRel = `weapons/${w.id}_normal.webp`;
      const outNormPath = path.join(opts.out, outNormRel);
      await encodeWebpRgb(nRgb, dstW, dstH, outNormPath, opts.weaponNormalQuality, 'rgb24');
      const normSize = fs.statSync(outNormPath).size;
      bakedWeaponsBytes += normSize;
      wEntry.normal = outNormRel;

      if (wantKtx2) {
        const ktxNormRel = `weapons/${w.id}_normal.ktx2`;
        await encodeKtx2WithToktx(outNormPath, path.join(opts.out, ktxNormRel), { srgb: false, isNormal: true });
        wEntry.normalKtx2 = ktxNormRel;
      }
    }

    if (wantKtx2) {
      const ktxAlbRel = `weapons/${w.id}_albedo.ktx2`;
      await encodeKtx2WithToktx(outAlbPath, path.join(opts.out, ktxAlbRel), { srgb: true, isNormal: false });
      wEntry.albedoKtx2 = ktxAlbRel;
    }

    weaponEntries[w.id] = wEntry;
  }

  // Transcode all 10 first-person `v_*` viewmodel skins (including remastered `v_pgp` TGA trio)
  let rawViewmodelsBytes = 0;
  let bakedViewmodelsBytes = 0;
  const viewmodelEntries = {};

  for (const vm of VIEWMODEL_SPECS) {
    const srcAlbedo = path.join(pballDir, vm.albedo);
    const srcNormal = path.join(pballDir, vm.normal);
    if (!fs.existsSync(srcAlbedo)) continue;

    rawViewmodelsBytes += fs.statSync(srcAlbedo).size;
    if (fs.existsSync(srcNormal)) rawViewmodelsBytes += fs.statSync(srcNormal).size;

    const dims = probeDimensions(srcAlbedo);
    const scale = Math.min(1, opts.weaponSize / Math.max(dims.width, dims.height));
    const dstW = Math.max(64, Math.round((dims.width * scale) / 4) * 4);
    const dstH = Math.max(64, Math.round((dims.height * scale) / 4) * 4);

    const albRgba = decodeImageRgba(srcAlbedo, dstW, dstH);
    const albRgb = rgbaToOpaqueRgb24(albRgba, dstW * dstH);
    const outAlbRel = `viewmodels/${vm.id}_albedo.webp`;
    const outAlbPath = path.join(opts.out, outAlbRel);
    await encodeWebpRgb(albRgb, dstW, dstH, outAlbPath, opts.weaponAlbedoQuality, 'rgb24');
    bakedViewmodelsBytes += fs.statSync(outAlbPath).size;

    const vmEntry = {
      width: dstW,
      height: dstH,
      albedo: outAlbRel,
      roughness: averageAlpha(albRgba, dstW * dstH),
      metalness: 0,
    };

    if (fs.existsSync(srcNormal)) {
      const nRgba = decodeImageRgba(srcNormal, dstW, dstH);
      const nRgb = renormalizeNormalsToRgb24(nRgba, dstW * dstH);
      const outNormRel = `viewmodels/${vm.id}_normal.webp`;
      const outNormPath = path.join(opts.out, outNormRel);
      await encodeWebpRgb(nRgb, dstW, dstH, outNormPath, opts.weaponNormalQuality, 'rgb24');
      bakedViewmodelsBytes += fs.statSync(outNormPath).size;
      vmEntry.normal = outNormRel;
      vmEntry.metalness = averageAlpha(nRgba, dstW * dstH);
    }

    viewmodelEntries[vm.id] = vmEntry;
  }

  const rawTotalBytes = rawPlayerPngBytes + rawFaceBytes + rawWeaponPngBytes + rawViewmodelsBytes;
  const bakedTotalBytes = bakedAtlasBytes + bakedFaceBytes + bakedWeaponsBytes + bakedViewmodelsBytes;
  const compressionRatio = bakedTotalBytes > 0 ? Number((rawTotalBytes / bakedTotalBytes).toFixed(1)) : 0;

  const manifest = {
    version: 1,
    generatedAt: new Date().toISOString(),
    formats: wantKtx2 ? ['webp', 'ktx2'] : ['webp'],
    atlas: {
      width: ATLAS_W,
      height: ATLAS_H,
      grid: [ATLAS_COLS, ATLAS_ROWS],
      cellSize: CELL_SIZE,
      gutterPx: GUTTER_PX,
      uvOrientation: 'flipY',
      files: atlasFiles,
      channels: {
        maskRough: { r: 'teamMask', g: 'roughness', b: 'metalness' },
      },
      parts: partEntries,
    },
    ...(faceEntry ? { face: faceEntry } : {}),
    weapons: weaponEntries,
    viewmodels: viewmodelEntries,
    stats: {
      rawPlayerPngBytes,
      rawFaceBytes,
      rawWeaponPngBytes,
      rawViewmodelsBytes,
      rawTotalBytes,
      bakedAtlasBytes,
      bakedFaceBytes,
      bakedWeaponsBytes,
      bakedViewmodelsBytes,
      bakedTotalBytes,
      compressionRatio,
    },
  };

  const manifestPath = path.join(opts.out, 'manifest.json');
  const tmpPath = `${manifestPath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, manifestPath);

  const elapsedSec = ((Date.now() - tStart) / 1000).toFixed(2);
  console.log(
    `[bake-char-atlas] Athlete atlas: albedo=${(atlasAlbedoBytes / 1024).toFixed(1)}KB, maskRough=${(atlasMaskRoughBytes / 1024).toFixed(1)}KB, normal=${(atlasNormalBytes / 1024).toFixed(1)}KB (subtotal ${(bakedAtlasBytes / 1024).toFixed(1)}KB vs ${(rawPlayerPngBytes / 1048576).toFixed(2)}MB raw PNGs)`,
  );
  if (faceEntry) {
    console.log(
      `[bake-char-atlas] Athlete face (tris.iqm mesh[4]): ${(bakedFaceBytes / 1024).toFixed(1)}KB vs ${(rawFaceBytes / 1048576).toFixed(2)}MB raw PNGs`,
    );
  }
  console.log(
    `[bake-char-atlas] Weapons (8 g_* markers): ${(bakedWeaponsBytes / 1024).toFixed(1)}KB vs ${(rawWeaponPngBytes / 1048576).toFixed(2)}MB raw PNGs`,
  );
  console.log(
    `[bake-char-atlas] Viewmodels (${Object.keys(viewmodelEntries).length} v_* skins): ${(bakedViewmodelsBytes / 1024).toFixed(1)}KB vs ${(rawViewmodelsBytes / 1048576).toFixed(2)}MB raw PNG/TGAs`,
  );
  console.log(
    `[bake-char-atlas] TOTAL in ${elapsedSec}s: ${(rawTotalBytes / 1048576).toFixed(2)}MB -> ${(bakedTotalBytes / 1024).toFixed(1)}KB (${compressionRatio}x smaller!) -> ${manifestPath}`,
  );
}

main().catch((err) => {
  console.error('[bake-char-atlas] Fatal error:', err);
  process.exit(1);
});
