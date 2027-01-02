import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BRAND_PALETTE,
  COMPACT_MARK_VIEWBOX,
  MAP_THEMES,
  PRESETS,
  YOUTUBE_MAX_BYTES,
  buildCardSpec,
  generateCard,
  renderCardSvg,
  validateBrandCasing,
} from '../scripts/generate-og-cards.mjs';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dp3-og-cards-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** Parse width/height directly from PNG IHDR header (bytes 16..24). */
function readPngDimensions(buf: Buffer): { width: number; height: number } {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  expect(buf.subarray(0, 8).equals(sig)).toBe(true);
  expect(buf.subarray(12, 16).toString('ascii')).toBe('IHDR');
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

/** Parse width/height directly from JPEG SOF0/SOF1/SOF2 marker. */
function readJpegDimensions(buf: Buffer): { width: number; height: number } {
  expect(buf[0]).toBe(0xff);
  expect(buf[1]).toBe(0xd8);
  let offset = 2;
  while (offset + 4 < buf.length) {
    if (buf[offset] !== 0xff) {
      offset++;
      continue;
    }
    const marker = buf[offset + 1];
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      return {
        height: buf.readUInt16BE(offset + 5),
        width: buf.readUInt16BE(offset + 7),
      };
    }
    const segLen = buf.readUInt16BE(offset + 2);
    offset += 2 + segLen;
  }
  throw new Error('No JPEG SOF dimension marker found');
}

/** Parse width/height directly from RIFF/WEBP header (VP8 / VP8L / VP8X). */
function readWebpDimensions(buf: Buffer): { width: number; height: number } {
  expect(buf.subarray(0, 4).toString('ascii')).toBe('RIFF');
  expect(buf.subarray(8, 12).toString('ascii')).toBe('WEBP');
  const chunk = buf.subarray(12, 16).toString('ascii');
  if (chunk === 'VP8X') {
    const width = 1 + buf.readUIntLE(24, 3);
    const height = 1 + buf.readUIntLE(27, 3);
    return { width, height };
  }
  if (chunk === 'VP8 ') {
    const width = buf.readUInt16LE(26) & 0x3fff;
    const height = buf.readUInt16LE(28) & 0x3fff;
    return { width, height };
  }
  if (chunk === 'VP8L') {
    const bits = buf.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return { width, height };
  }
  throw new Error(`Unsupported WebP chunk type: ${chunk}`);
}

describe('Deterministic OG, YouTube & Release Card Generator', () => {
  it('produces strictly byte-identical SVG across repeated runs for all presets and map themes', () => {
    for (const preset of Object.keys(PRESETS)) {
      for (const theme of Object.keys(MAP_THEMES)) {
        const specA = buildCardSpec({ preset, theme });
        const specB = buildCardSpec({ preset, theme });
        const svgA = renderCardSvg(specA);
        const svgB = renderCardSvg(specB);

        expect(svgA).toBe(svgB);
        expect(svgA).toContain(`viewBox="0 0 ${specA.width} ${specA.height}"`);
        expect(svgA).toContain(`viewBox="${COMPACT_MARK_VIEWBOX}"`);
        expect(svgA).toContain('eR33t Gaming');
        expect(svgA).toContain('DP3:');
        expect(svgA).toContain('REPAINTED');
        expect(svgA).toContain('play.er33t.com');
        expect(svgA).toContain(BRAND_PALETTE.titleWhite);
        expect(svgA).toContain(BRAND_PALETTE.accentGreen);
        expect(svgA).toContain(BRAND_PALETTE.neonGreen);
      }
    }
  });

  it('enforces exact eR33t brand casing and rejects sloppy mixed-case variants', () => {
    expect(() => validateBrandCasing('eR33t Gaming', 'DP3:', 'REPAINTED', 'play.er33t.com')).not.toThrow();
    expect(() => validateBrandCasing('Team eR33t', 'DP3:', 'REPAINTED', 'play.er33t.com')).not.toThrow();
    expect(() => validateBrandCasing('TEAM ER33T', 'DP3:', 'REPAINTED', 'play.er33t.com')).not.toThrow();

    expect(() => buildCardSpec({ brand: 'eR33t GAMING' })).toThrow(/Invalid brand casing/i);
    expect(() => buildCardSpec({ brand: 'ER33t Gaming' })).toThrow(/Invalid brand casing/i);
    expect(() => buildCardSpec({ brand: 'Team Er33t' })).toThrow(/Invalid brand casing/i);
    expect(() => buildCardSpec({ title: 'Dp3:' })).toThrow(/Non-canonical/i);
  });

  it('keeps typography legible even when shrunk to 350px Discord preview width', () => {
    const ogSpec = buildCardSpec({ preset: 'og', theme: 'castle1-nostalgia' });
    const discordScale = 350 / ogSpec.width;
    // Rendered height at 350px Discord card width must stay clearly legible
    expect(ogSpec.layout.titleSize * discordScale).toBeGreaterThanOrEqual(24);
    expect(ogSpec.layout.subtitleSize * discordScale).toBeGreaterThanOrEqual(22);
    expect(ogSpec.layout.taglineSize * discordScale).toBeGreaterThanOrEqual(7.5);
    expect(ogSpec.layout.ctaSize * discordScale).toBeGreaterThanOrEqual(7.5);
    // Safe left margin preserved
    expect(ogSpec.layout.padX).toBeGreaterThanOrEqual(64);
  });

  it('renders crisp raster OG outputs (1200x630 PNG, JPEG, WebP) with verified binary headers', () => {
    const dir = makeTempDir();
    const pngPath = path.join(dir, 'og-castle1.png');
    const jpgPath = path.join(dir, 'og-castle1.jpg');
    const webpPath = path.join(dir, 'og-castle1.webp');

    const pngRes = generateCard({ preset: 'og', theme: 'castle1-nostalgia', format: 'png', outPath: pngPath });
    const jpgRes = generateCard({ preset: 'og', theme: 'blitz-open', format: 'jpg', outPath: jpgPath });
    const webpRes = generateCard({ preset: 'og', theme: 'airtime', format: 'webp', outPath: webpPath });

    expect(readPngDimensions(fs.readFileSync(pngPath))).toEqual({ width: 1200, height: 630 });
    expect(readJpegDimensions(fs.readFileSync(jpgPath))).toEqual({ width: 1200, height: 630 });
    expect(readWebpDimensions(fs.readFileSync(webpPath))).toEqual({ width: 1200, height: 630 });

    expect(pngRes.width).toBe(1200);
    expect(pngRes.height).toBe(630);
    expect(jpgRes.bytes).toBeGreaterThan(10_000);
    expect(webpRes.bytes).toBeGreaterThan(5_000);
  }, 35_000);

  it('enforces 1280x720 dimensions and strictly < 2,000,000 byte budget on YouTube preset', () => {
    const dir = makeTempDir();
    const ytPath = path.join(dir, 'yt-castle1.jpg');
    const platePath = path.join(process.cwd(), 'apps', 'client', 'public', 'arenas', 'wide', 'castle1.webp');

    const res = generateCard({
      preset: 'yt',
      theme: 'castle1-nostalgia',
      buildTag: 'WEEKEND DROP · CASTLE1',
      backgroundPath: fs.existsSync(platePath) ? platePath : undefined,
      outPath: ytPath,
    });

    const buf = fs.readFileSync(ytPath);
    expect(readJpegDimensions(buf)).toEqual({ width: 1280, height: 720 });
    expect(buf.byteLength).toBeLessThan(YOUTUBE_MAX_BYTES);
    expect(res.bytes).toBe(buf.byteLength);

    // Tight maxBytes budget forces automatic JPEG quality stepping down to stay under cap
    const tightPath = path.join(dir, 'yt-tight.jpg');
    const tightCap = 95_000;
    const tightRes = generateCard({
      preset: 'yt',
      theme: 'propaint2',
      maxBytes: tightCap,
      outPath: tightPath,
    });
    expect(tightRes.bytes).toBeLessThan(tightCap);
    expect(readJpegDimensions(fs.readFileSync(tightPath))).toEqual({ width: 1280, height: 720 });
  }, 35_000);

  it('supports release and map presets with custom copy, Team eR33t brand, and CLI execution', () => {
    const dir = makeTempDir();
    const outPath = path.join(dir, 'release-card.jpg');
    const svgOut = path.join(dir, 'release-card.svg');

    const rawStdout = execFileSync(
      process.execPath,
      [
        'scripts/generate-og-cards.mjs',
        '--preset',
        'release',
        '--theme',
        'airtime',
        '--brand',
        'Team eR33t',
        '--title',
        'DP3:',
        '--subtitle',
        'AIRTIME DROP',
        '--build-tag',
        'v0.1.0 · MULTI-REGION',
        '--out',
        outPath,
        '--svg-out',
        svgOut,
      ],
      { cwd: process.cwd(), encoding: 'utf8', timeout: 20_000 },
    );

    const parsed = JSON.parse(rawStdout) as {
      ok: boolean;
      width: number;
      height: number;
      bytes: number;
      format: string;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.width).toBe(1200);
    expect(parsed.height).toBe(630);
    expect(parsed.format).toBe('jpg');
    expect(readJpegDimensions(fs.readFileSync(outPath))).toEqual({ width: 1200, height: 630 });

    const svg = fs.readFileSync(svgOut, 'utf8');
    expect(svg).toContain('Team eR33t');
    expect(svg).toContain('AIRTIME DROP');
    expect(svg).toContain('v0.1.0 · MULTI-REGION');
    expect(svg).toContain(`viewBox="${COMPACT_MARK_VIEWBOX}"`);
  }, 35_000);
});
