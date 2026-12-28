#!/usr/bin/env node
/**
 * Offline DP3-Web PBR Texture Cache Baker (`scripts/bake-pbr-cache.mjs`)
 *
 * Scans a read-only `DP3_PBALL_DIR` (NEVER modifies the source directory!), decodes
 * remastered `textures/dp3rm/*.tga` albedo (splitting DP3-RTX alpha-packed roughness
 * into a dedicated linear roughness map), normal (`*_n.tga`), grayscale height
 * (`*_h.tga`), and optional emissive (`*_e.tga`) assets, and packs them into
 * gitignored `.cache/pbr/` as fast WebP (via `ffmpeg` / `cwebp`) and optional
 * BasisU/UASTC `.ktx2` (when `toktx` is installed on PATH) alongside `manifest.json`.
 *
 * Usage:
 *   node scripts/bake-pbr-cache.mjs [--pball <dir>] [--out <dir>] [--limit <N>]
 *                                   [--quality <1-100>] [--format auto|webp|ktx2|both]
 *                                   [--concurrency <N>] [--force] [--dry-run]
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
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

const ALPHA_CUTOUT_RE = /chain|fence|net|grate|mesh|wire|leaves|bush|foliage|branch|bars|lattice/i;

function parseArgs(argv) {
  const opts = {
    pball: null,
    out: path.join(REPO_ROOT, '.cache', 'pbr'),
    limit: 0,
    quality: 86,
    normalQuality: 95,
    format: 'auto',
    concurrency: Math.max(1, Math.min(6, os.cpus().length >> 1 || 2)),
    force: false,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--pball' && argv[i + 1]) opts.pball = argv[++i];
    else if (a === '--out' && argv[i + 1]) opts.out = path.resolve(argv[++i]);
    else if (a === '--limit' && argv[i + 1]) opts.limit = Math.max(0, Number(argv[++i]) | 0);
    else if (a === '--quality' && argv[i + 1]) opts.quality = Math.max(1, Math.min(100, Number(argv[++i]) | 0));
    else if (a === '--format' && argv[i + 1]) opts.format = argv[++i].toLowerCase();
    else if (a === '--concurrency' && argv[i + 1]) opts.concurrency = Math.max(1, Math.min(16, Number(argv[++i]) | 0));
    else if (a === '--force') opts.force = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--help' || a === '-h') {
      console.log(
        'Usage: node scripts/bake-pbr-cache.mjs [--pball <dir>] [--out <dir>] [--limit <N>] [--quality <1-100>] [--format auto|webp|ktx2|both] [--concurrency <N>] [--force] [--dry-run]',
      );
      process.exit(0);
    }
  }
  return opts;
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

function detectTooling() {
  const hasFfmpeg = hasCommand('ffmpeg', ['-version']);
  const hasCwebp = hasCommand('cwebp', ['-version']);
  const hasToktx = hasCommand('toktx', ['--version']);
  return { hasFfmpeg, hasCwebp, hasToktx };
}

/**
 * Full TGA decoder (Types 1, 2, 3, 9, 10, 11; 8/16/24/32 bpp) outputting top-down RGBA8888.
 */
function decodeTga(bytes) {
  if (bytes.byteLength < 18) throw new Error('Truncated TGA header');
  const idLen = bytes[0];
  const colorMapType = bytes[1];
  const imageType = bytes[2];
  const colorMapLen = bytes[5] | (bytes[6] << 8);
  const colorMapDepth = bytes[7];
  const width = bytes[12] | (bytes[13] << 8);
  const height = bytes[14] | (bytes[15] << 8);
  const bpp = bytes[16];
  const descriptor = bytes[17];
  const topOrigin = (descriptor & 0x20) !== 0;
  const rightOrigin = (descriptor & 0x10) !== 0;

  const isColorMap = imageType === 1 || imageType === 9;
  const isTrueColor = imageType === 2 || imageType === 10;
  const isGray = imageType === 3 || imageType === 11;
  const isRle = imageType === 9 || imageType === 10 || imageType === 11;

  if (!isColorMap && !isTrueColor && !isGray) {
    throw new Error(`Unsupported TGA type=${imageType} bpp=${bpp}`);
  }

  const cmapEntryBytes = colorMapType === 1 ? (colorMapDepth + 7) >> 3 : 0;
  const cmapOffset = 18 + idLen;
  let src = cmapOffset + colorMapLen * cmapEntryBytes;
  const pixelBytes = bpp >> 3;
  const totalPixels = width * height;
  const raw = new Uint8Array(totalPixels * 4);

  const readPixelInto = (dstOff) => {
    if (isColorMap) {
      const idx = bytes[src++];
      const co = cmapOffset + idx * cmapEntryBytes;
      raw[dstOff + 2] = bytes[co];
      raw[dstOff + 1] = bytes[co + 1];
      raw[dstOff] = bytes[co + 2];
      raw[dstOff + 3] = cmapEntryBytes === 4 ? bytes[co + 3] : 255;
    } else if (isGray || pixelBytes === 1) {
      const g = bytes[src++];
      const a = pixelBytes === 2 ? bytes[src++] : 255;
      raw[dstOff] = g;
      raw[dstOff + 1] = g;
      raw[dstOff + 2] = g;
      raw[dstOff + 3] = a;
    } else {
      raw[dstOff + 2] = bytes[src++];
      raw[dstOff + 1] = bytes[src++];
      raw[dstOff] = bytes[src++];
      raw[dstOff + 3] = pixelBytes === 4 ? bytes[src++] : 255;
    }
  };

  if (!isRle) {
    for (let i = 0; i < totalPixels; i++) readPixelInto(i << 2);
  } else {
    let dstPixel = 0;
    while (dstPixel < totalPixels && src < bytes.length) {
      const header = bytes[src++];
      const count = (header & 0x7f) + 1;
      if ((header & 0x80) !== 0) {
        readPixelInto(dstPixel << 2);
        const r = raw[dstPixel << 2];
        const g = raw[(dstPixel << 2) + 1];
        const b = raw[(dstPixel << 2) + 2];
        const a = raw[(dstPixel << 2) + 3];
        dstPixel++;
        for (let k = 1; k < count && dstPixel < totalPixels; k++) {
          const o = dstPixel++ << 2;
          raw[o] = r;
          raw[o + 1] = g;
          raw[o + 2] = b;
          raw[o + 3] = a;
        }
      } else {
        for (let k = 0; k < count && dstPixel < totalPixels; k++) {
          readPixelInto(dstPixel++ << 2);
        }
      }
    }
  }

  let out = raw;
  if (!topOrigin || rightOrigin) {
    out = new Uint8Array(raw.length);
    const rowBytes = width << 2;
    if (!rightOrigin) {
      for (let y = 0; y < height; y++) {
        out.set(raw.subarray((height - 1 - y) * rowBytes, (height - y) * rowBytes), y * rowBytes);
      }
    } else {
      for (let y = 0; y < height; y++) {
        const sy = topOrigin ? y : height - 1 - y;
        for (let x = 0; x < width; x++) {
          const sx = width - 1 - x;
          const sOff = (sy * width + sx) << 2;
          const dOff = (y * width + x) << 2;
          out[dOff] = raw[sOff];
          out[dOff + 1] = raw[sOff + 1];
          out[dOff + 2] = raw[sOff + 2];
          out[dOff + 3] = raw[sOff + 3];
        }
      }
    }
  }

  let minA = 255;
  let maxA = 0;
  if (!isGray) {
    for (let i = 3; i < out.length; i += 4) {
      const a = out[i];
      if (a < minA) minA = a;
      if (a > maxA) maxA = a;
    }
  }

  return { width, height, data: out, hasAlphaVariation: maxA - minA > 6, isGrayscale: isGray };
}

function encodeWebpWithFfmpeg(rgba, width, height, outPath, quality, lossless = false) {
  return new Promise((resolve, reject) => {
    const args = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgba',
      '-s',
      `${width}x${height}`,
      '-i',
      'pipe:0',
      '-c:v',
      'libwebp',
      ...(lossless ? ['-lossless', '1', '-compression_level', '4'] : ['-quality', String(quality), '-compression_level', '4']),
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
      else reject(new Error(`ffmpeg exit ${code}: ${errText.trim()}`));
    });
    child.stdin.end(Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength));
  });
}

function encodeKtx2WithToktx(srcPngOrWebpPath, outKtx2Path, { srgb, isNormal }) {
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
      srcPngOrWebpPath,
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

function isFresh(srcPath, dstPath) {
  if (!fs.existsSync(dstPath)) return false;
  return fs.statSync(dstPath).mtimeMs >= fs.statSync(srcPath).mtimeMs;
}

function scanDp3rmGroups(dp3rmDir) {
  const files = fs
    .readdirSync(dp3rmDir)
    .filter((f) => f.toLowerCase().endsWith('.tga'))
    .sort();

  const groups = new Map();
  const ensure = (stem) => {
    let g = groups.get(stem);
    if (!g) {
      g = { stem, base: null, normal: null, height: null, emissive: null };
      groups.set(stem, g);
    }
    return g;
  };

  for (const file of files) {
    const lower = file.toLowerCase();
    const full = path.join(dp3rmDir, file);
    if (lower.endsWith('_n.tga')) {
      ensure(file.slice(0, -6).toLowerCase()).normal = full;
    } else if (lower.endsWith('_h.tga')) {
      ensure(file.slice(0, -6).toLowerCase()).height = full;
    } else if (lower.endsWith('_e.tga')) {
      ensure(file.slice(0, -6).toLowerCase()).emissive = full;
    } else {
      ensure(file.slice(0, -4).toLowerCase()).base = full;
    }
  }
  return Array.from(groups.values()).filter((g) => g.base || g.normal || g.height || g.emissive);
}

async function runPool(items, concurrency, fn) {
  let idx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const i = idx++;
      if (i >= items.length) break;
      await fn(items[i], i);
    }
  });
  await Promise.all(workers);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const tStart = Date.now();

  const pballDir =
    opts.pball ?? DEFAULT_PBALL_CANDIDATES.find((dir) => fs.existsSync(path.join(dir, 'textures', 'dp3rm'))) ?? null;

  if (!pballDir || !fs.existsSync(path.join(pballDir, 'textures', 'dp3rm'))) {
    console.error('[bake-pbr-cache] Could not locate read-only DP3 pball/textures/dp3rm directory.');
    console.error('[bake-pbr-cache] Pass --pball <path> or set DP3_PBALL_DIR.');
    process.exit(1);
  }

  const dp3rmDir = path.join(pballDir, 'textures', 'dp3rm');
  let groups = scanDp3rmGroups(dp3rmDir);
  if (opts.limit > 0) groups = groups.slice(0, opts.limit);

  const tooling = detectTooling();
  const wantWebp = opts.format === 'auto' || opts.format === 'webp' || opts.format === 'both';
  const wantKtx2 = (opts.format === 'ktx2' || opts.format === 'both' || opts.format === 'auto') && tooling.hasToktx;

  console.log(`[bake-pbr-cache] Source (read-only): ${dp3rmDir}`);
  console.log(`[bake-pbr-cache] Output (gitignored): ${opts.out}`);
  console.log(
    `[bake-pbr-cache] Materials found: ${groups.length} | Encoders: ffmpeg=${tooling.hasFfmpeg} cwebp=${tooling.hasCwebp} toktx=${tooling.hasToktx}`,
  );

  if (opts.dryRun) {
    let totalSrcBytes = 0;
    for (const g of groups) {
      for (const p of [g.base, g.normal, g.height, g.emissive]) {
        if (p) totalSrcBytes += fs.statSync(p).size;
      }
    }
    console.log(
      `[bake-pbr-cache] DRY RUN: ${groups.length} material sets (${(totalSrcBytes / 1048576).toFixed(1)} MB raw TGA) ready to bake.`,
    );
    return;
  }

  if (wantWebp && !tooling.hasFfmpeg) {
    console.error('[bake-pbr-cache] ffmpeg with libwebp is required for WebP packing. Install ffmpeg or run with --dry-run.');
    process.exit(1);
  }

  const addedGitignore = ensureGitignoreHasCache();
  if (addedGitignore) {
    console.log('[bake-pbr-cache] Added `.cache/` to .gitignore');
  }

  const outDp3rmDir = path.join(opts.out, 'dp3rm');
  fs.mkdirSync(outDp3rmDir, { recursive: true });

  const entries = {};
  let totalInputBytes = 0;
  let totalOutputBytes = 0;
  let encodedCount = 0;
  let skippedCount = 0;

  await runPool(groups, opts.concurrency, async (g) => {
    const key = `textures/dp3rm/${g.stem}`;
    const maps = {};
    const ktx2 = {};
    const entry = { width: 0, height: 0, maps };
    const isCutout = ALPHA_CUTOUT_RE.test(g.stem);

    // 1. Albedo (+ split DP3-RTX roughness alpha channel when opaque)
    if (g.base) {
      totalInputBytes += fs.statSync(g.base).size;
      const albedoRel = `dp3rm/${g.stem}.webp`;
      const albedoOut = path.join(opts.out, albedoRel);
      const roughRel = `dp3rm/${g.stem}_r.webp`;
      const roughOut = path.join(opts.out, roughRel);

      const bytes = new Uint8Array(fs.readFileSync(g.base));
      const dec = decodeTga(bytes);
      entry.width = dec.width;
      entry.height = dec.height;

      const splitRough = !isCutout && dec.hasAlphaVariation;
      if (!opts.force && isFresh(g.base, albedoOut) && (!splitRough || isFresh(g.base, roughOut))) {
        skippedCount++;
      } else {
        let roughBuf = null;
        if (splitRough) {
          roughBuf = new Uint8Array(dec.data.length);
          for (let i = 0; i < dec.data.length; i += 4) {
            const a = dec.data[i + 3];
            dec.data[i + 3] = 255;
            roughBuf[i] = a;
            roughBuf[i + 1] = a;
            roughBuf[i + 2] = a;
            roughBuf[i + 3] = 255;
          }
        }
        await encodeWebpWithFfmpeg(dec.data, dec.width, dec.height, albedoOut, opts.quality, isCutout);
        encodedCount++;
        if (roughBuf) {
          await encodeWebpWithFfmpeg(roughBuf, dec.width, dec.height, roughOut, 92, false);
          encodedCount++;
        }
      }
      maps.albedo = albedoRel;
      totalOutputBytes += fs.statSync(albedoOut).size;
      if (splitRough && fs.existsSync(roughOut)) {
        maps.roughness = roughRel;
        totalOutputBytes += fs.statSync(roughOut).size;
      }

      if (wantKtx2) {
        const ktxRel = `dp3rm/${g.stem}.ktx2`;
        const ktxOut = path.join(opts.out, ktxRel);
        if (opts.force || !isFresh(g.base, ktxOut)) {
          await encodeKtx2WithToktx(albedoOut, ktxOut, { srgb: true, isNormal: false });
        }
        ktx2.albedo = ktxRel;
      }
    }

    // 2. Normal map (`*_n.tga`)
    if (g.normal) {
      totalInputBytes += fs.statSync(g.normal).size;
      const normRel = `dp3rm/${g.stem}_n.webp`;
      const normOut = path.join(opts.out, normRel);
      if (!opts.force && isFresh(g.normal, normOut)) {
        skippedCount++;
      } else {
        const dec = decodeTga(new Uint8Array(fs.readFileSync(g.normal)));
        if (!entry.width) {
          entry.width = dec.width;
          entry.height = dec.height;
        }
        await encodeWebpWithFfmpeg(dec.data, dec.width, dec.height, normOut, opts.normalQuality, false);
        encodedCount++;
      }
      maps.normal = normRel;
      totalOutputBytes += fs.statSync(normOut).size;
      if (wantKtx2) {
        const ktxRel = `dp3rm/${g.stem}_n.ktx2`;
        const ktxOut = path.join(opts.out, ktxRel);
        if (opts.force || !isFresh(g.normal, ktxOut)) {
          await encodeKtx2WithToktx(normOut, ktxOut, { srgb: false, isNormal: true });
        }
        ktx2.normal = ktxRel;
      }
    }

    // 3. Grayscale height map (`*_h.tga`)
    if (g.height) {
      totalInputBytes += fs.statSync(g.height).size;
      const heightRel = `dp3rm/${g.stem}_h.webp`;
      const heightOut = path.join(opts.out, heightRel);
      if (!opts.force && isFresh(g.height, heightOut)) {
        skippedCount++;
      } else {
        const dec = decodeTga(new Uint8Array(fs.readFileSync(g.height)));
        if (!entry.width) {
          entry.width = dec.width;
          entry.height = dec.height;
        }
        await encodeWebpWithFfmpeg(dec.data, dec.width, dec.height, heightOut, 92, false);
        encodedCount++;
      }
      maps.height = heightRel;
      totalOutputBytes += fs.statSync(heightOut).size;
      if (wantKtx2) {
        const ktxRel = `dp3rm/${g.stem}_h.ktx2`;
        const ktxOut = path.join(opts.out, ktxRel);
        if (opts.force || !isFresh(g.height, ktxOut)) {
          await encodeKtx2WithToktx(heightOut, ktxOut, { srgb: false, isNormal: false });
        }
        ktx2.height = ktxRel;
      }
    }

    // 4. Emissive map (`*_e.tga`)
    if (g.emissive) {
      totalInputBytes += fs.statSync(g.emissive).size;
      const emRel = `dp3rm/${g.stem}_e.webp`;
      const emOut = path.join(opts.out, emRel);
      if (!opts.force && isFresh(g.emissive, emOut)) {
        skippedCount++;
      } else {
        const dec = decodeTga(new Uint8Array(fs.readFileSync(g.emissive)));
        await encodeWebpWithFfmpeg(dec.data, dec.width, dec.height, emOut, opts.quality, false);
        encodedCount++;
      }
      maps.emissive = emRel;
      totalOutputBytes += fs.statSync(emOut).size;
    }

    if (Object.keys(ktx2).length > 0) {
      entry.ktx2 = ktx2;
    }
    entries[key] = entry;
  });

  const formats = [];
  if (wantWebp) formats.push('webp');
  if (wantKtx2) formats.push('ktx2');

  const manifest = {
    version: 1,
    generatedAt: new Date().toISOString(),
    formats,
    materialCount: Object.keys(entries).length,
    entries,
  };
  const manifestPath = path.join(opts.out, 'manifest.json');
  const tmpPath = `${manifestPath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(manifest, null, 2), 'utf8');
  fs.renameSync(tmpPath, manifestPath);

  const elapsedSec = ((Date.now() - tStart) / 1000).toFixed(2);
  const inMb = (totalInputBytes / 1048576).toFixed(1);
  const outMb = (totalOutputBytes / 1048576).toFixed(1);
  const ratio = totalOutputBytes > 0 ? (totalInputBytes / totalOutputBytes).toFixed(1) : 'n/a';
  console.log(
    `[bake-pbr-cache] Done in ${elapsedSec}s: ${Object.keys(entries).length} materials (${encodedCount} encoded, ${skippedCount} cached) | ${inMb} MB -> ${outMb} MB (${ratio}x smaller) -> ${manifestPath}`,
  );
}

main().catch((err) => {
  console.error('[bake-pbr-cache] Fatal error:', err);
  process.exit(1);
});
