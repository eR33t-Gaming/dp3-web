/**
 * Deterministic OG, YouTube & Release Card Generator for DP3: Repainted (`scripts/generate-og-cards.mjs`)
 *
 * Zero-diffusion, 100% deterministic SVG + Pillow raster pipeline:
 *   - Clean-room procedural map backdrops (`castle1-nostalgia`, `blitz-open`, `propaint2`, `airtime`)
 *     or optional custom background plate (`--background <path>`).
 *   - Crisp deterministic typography using repo-bundled Chakra Petch & Space Grotesk fonts
 *     (`apps/client/src/ui/hud/*.woff2`, with TTF/system fallbacks) and the canonical compact `e` mark
 *     (`apps/client/src/ui/hud/brand-mark.svg`, `viewBox="219 221 320 320"`).
 *   - Presets:
 *       * `og`      -> 1200x630 (Open Graph & Discord link preview — legible down to 350px wide)
 *       * `yt`      -> 1280x720 JPEG strictly < 2,000,000 bytes (YouTube thumbnail budget)
 *       * `release` -> 1200x630 (or custom dimensions) with build tag pill & custom headline/subtitle
 *       * `map`     -> 1200x630 (or custom dimensions) map spotlight card
 *
 * Usage:
 *   node scripts/generate-og-cards.mjs --preset og --theme castle1-nostalgia --out /tmp/og.jpg
 *   node scripts/generate-og-cards.mjs --preset yt --theme castle1-nostalgia --out /tmp/yt.jpg
 *   node scripts/generate-og-cards.mjs --preset release --build-tag "v0.9 · WEEKEND DROP" --out /tmp/rel.png
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');

export const YOUTUBE_MAX_BYTES = 2_000_000;
export const COMPACT_MARK_VIEWBOX = '219 221 320 320';
export const COMPACT_MARK_CROP = Object.freeze([219, 221, 539, 541]);

export const BRAND_PALETTE = Object.freeze({
  bgDeep: '#040807',
  bgCard: '#070f0c',
  titleWhite: '#f5f7f5',
  softText: '#cfd9d2',
  mutedText: '#95a79c',
  accentGreen: '#22c55e',
  neonGreen: '#39ff14',
  limeGlow: '#9dff22',
  pillBg: '#0a1c12',
  pillStroke: '#22c55e',
});

export const VALID_BRAND_NAMES = Object.freeze(['eR33t Gaming', 'Team eR33t', 'TEAM ER33T']);

export const PRESETS = Object.freeze({
  og: Object.freeze({
    id: 'og',
    width: 1200,
    height: 630,
    defaultFormat: 'jpg',
    maxBytes: null,
    defaultBadge: null,
  }),
  yt: Object.freeze({
    id: 'yt',
    width: 1280,
    height: 720,
    defaultFormat: 'jpg',
    maxBytes: YOUTUBE_MAX_BYTES,
    defaultBadge: null,
  }),
  release: Object.freeze({
    id: 'release',
    width: 1200,
    height: 630,
    defaultFormat: 'png',
    maxBytes: null,
    defaultBadge: 'WEEKEND DROP',
  }),
  map: Object.freeze({
    id: 'map',
    width: 1200,
    height: 630,
    defaultFormat: 'jpg',
    maxBytes: null,
    defaultBadge: 'MAP SPOTLIGHT',
  }),
});

export const MAP_THEMES = Object.freeze({
  'castle1-nostalgia': Object.freeze({
    id: 'castle1-nostalgia',
    label: 'CASTLE1 · 1999 SOUL',
    defaultSeed: 19990101,
    skyTop: '#0b1e36',
    skyMid: '#245282',
    skyHorizon: '#c5955c',
    groundTop: '#2b5927',
    groundBottom: '#132413',
    accentSplats: ['#39ff14', '#2ea8ff', '#ff3b4d', '#b65cff', '#22c55e'],
  }),
  'blitz-open': Object.freeze({
    id: 'blitz-open',
    label: 'BLITZ OPEN · STADIUM',
    defaultSeed: 20270101,
    skyTop: '#0a1428',
    skyMid: '#1f3458',
    skyHorizon: '#4e587a',
    groundTop: '#285e36',
    groundBottom: '#112919',
    accentSplats: ['#39ff14', '#2ea8ff', '#ff3b4d', '#ffd24c'],
  }),
  propaint2: Object.freeze({
    id: 'propaint2',
    label: 'PROPAINT2 · WAREHOUSE',
    defaultSeed: 20040512,
    skyTop: '#161b22',
    skyMid: '#28333f',
    skyHorizon: '#635340',
    groundTop: '#3e4449',
    groundBottom: '#1d2125',
    accentSplats: ['#b65cff', '#2ea8ff', '#39ff14', '#ffcf33'],
  }),
  airtime: Object.freeze({
    id: 'airtime',
    label: 'AIRTIME · MOVEMENT LAB',
    defaultSeed: 20050919,
    skyTop: '#0f2c4d',
    skyMid: '#2c689e',
    skyHorizon: '#8bc0df',
    groundTop: '#263847',
    groundBottom: '#111a22',
    accentSplats: ['#39ff14', '#2ea8ff', '#ffcf33', '#ff3b4d'],
  }),
});

/** Deterministic Mulberry32 PRNG — never uses Math.random(). */
export function createSeededRng(seed) {
  let a = (Number(seed) >>> 0) || 1;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Escape XML text nodes & attributes safely. */
export function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Enforce canonical eR33t brand casing & reject accidental diffusion-like misspellings.
 */
export function validateBrandCasing(brand, title, subtitle, cta) {
  if (!VALID_BRAND_NAMES.includes(brand)) {
    throw new Error(
      `Invalid brand casing "${brand}". Use exact canonical casing: ${VALID_BRAND_NAMES.join(', ')}.`,
    );
  }
  const combined = `${title} ${subtitle} ${cta}`;
  if (/\beR33t\s+GAMING\b|\bER33t\b|\bEr33t\b|\bDp3\b|\bdp3:\s*repainted\b/.test(combined)) {
    throw new Error(`Non-canonical brand/title casing detected in card text: "${combined}"`);
  }
}

/** Extract canonical base64 PNG from `apps/client/src/ui/hud/brand-mark.svg` (or `public/er33t.svg`). */
export function loadCanonicalMarkDataUri(repoRoot = REPO_ROOT) {
  const candidates = [
    path.join(repoRoot, 'apps', 'client', 'src', 'ui', 'hud', 'brand-mark.svg'),
    path.join(repoRoot, 'apps', 'client', 'public', 'er33t.svg'),
  ];
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    const raw = fs.readFileSync(candidate, 'utf8');
    const match = raw.match(/href="(data:image\/png;base64,[A-Za-z0-9+/=]+)"/);
    if (match) return match[1];
  }
  return null;
}

/** Locate bundled OFL display & sans fonts inside repo (with optional fallback font dir). */
export function resolveFontPaths(options = {}) {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const hudDir = path.join(repoRoot, 'apps', 'client', 'src', 'ui', 'hud');
  const customDir = options.fontDir || process.env.DP3_BRAND_FONT_DIR || '';
  const siblingAlexFonts = path.resolve(repoRoot, '..', 'AlexAI', 'brand', 'er33t', 'fonts');

  const displayCandidates = [
    customDir ? path.join(customDir, 'ChakraPetch-Bold.ttf') : null,
    path.join(hudDir, 'ChakraPetch-Bold.woff2'),
    path.join(siblingAlexFonts, 'ChakraPetch-Bold.ttf'),
    'C:\\Windows\\Fonts\\bahnschrift.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  ].filter(Boolean);

  const bodyCandidates = [
    customDir ? path.join(customDir, 'SpaceGrotesk-Variable.ttf') : null,
    path.join(hudDir, 'SpaceGrotesk-Variable.woff2'),
    path.join(siblingAlexFonts, 'SpaceGrotesk-Variable.ttf'),
    'C:\\Windows\\Fonts\\segoeuib.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  ].filter(Boolean);

  const displayFont = displayCandidates.find((p) => fs.existsSync(p)) ?? null;
  const bodyFont = bodyCandidates.find((p) => fs.existsSync(p)) ?? null;
  return { displayFont, bodyFont };
}

function normalizeFormat(rawFormat, fallback) {
  const f = (rawFormat || fallback || 'jpg').toLowerCase().replace(/^\./, '');
  if (f === 'jpeg') return 'jpg';
  if (f === 'jpg' || f === 'png' || f === 'webp' || f === 'svg') return f;
  throw new Error(`Unsupported card format "${rawFormat}". Expected one of: svg, png, jpg, webp.`);
}

function clampFontSize(baseSize, text, maxWidthPx, avgCharWidthRatio = 0.62, minSize = 36) {
  if (!text) return baseSize;
  const est = text.length * baseSize * avgCharWidthRatio;
  if (est <= maxWidthPx) return Math.round(baseSize);
  const scaled = Math.floor(baseSize * (maxWidthPx / est));
  return Math.max(minSize, scaled);
}

/**
 * Generates deterministic clean-room procedural backdrop primitives shared 1:1
 * between SVG output and Pillow rasterization.
 */
function buildProceduralBackdrop(themeId, width, height, seed) {
  const theme = MAP_THEMES[themeId];
  const rand = createSeededRng(seed);
  const sx = (u) => Number((u * width).toFixed(2));
  const sy = (v) => Number((v * height).toFixed(2));

  const splats = [];
  const tracers = [];

  // Deterministic paintball splatters concentrated in the right two-thirds (x in [0.46..0.95])
  const splatCount = themeId === 'castle1-nostalgia' ? 11 : 9;
  for (let i = 0; i < splatCount; i++) {
    const cx = sx(0.47 + rand() * 0.48);
    const cy = sy(0.24 + rand() * 0.64);
    const r = Number(((0.011 + rand() * 0.022) * height).toFixed(2));
    const color = theme.accentSplats[i % theme.accentSplats.length];
    const alpha = Number((0.72 + rand() * 0.22).toFixed(3));
    const droplets = [];
    const dropCount = 7 + Math.floor(rand() * 7);
    for (let d = 0; d < dropCount; d++) {
      const ang = (Math.PI * 2 * d) / dropCount + (rand() - 0.5) * 0.45;
      const dist = r * (1.15 + rand() * 1.45);
      droplets.push({
        x: Number((cx + Math.cos(ang) * dist).toFixed(2)),
        y: Number((cy + Math.sin(ang) * dist).toFixed(2)),
        r: Number((r * (0.14 + rand() * 0.24)).toFixed(2)),
      });
    }
    const dripLen = rand() > 0.45 ? Number((r * (1.2 + rand() * 1.9)).toFixed(2)) : 0;
    splats.push({ cx, cy, r, color, alpha, droplets, dripLen });
  }

  // Velocity-aligned paint tracer ribbons sweeping across the right arena
  const tracerDefs = [
    { x1: 0.98, y1: 0.16, x2: 0.63, y2: 0.43, color: '#39ff14', w: 5.5 },
    { x1: 0.97, y1: 0.34, x2: 0.55, y2: 0.52, color: '#2ea8ff', w: 4.5 },
    { x1: 0.99, y1: 0.51, x2: 0.69, y2: 0.64, color: '#b65cff', w: 4.2 },
    { x1: 0.94, y1: 0.24, x2: 0.72, y2: 0.33, color: '#ff3b4d', w: 3.4 },
  ];
  for (const t of tracerDefs) {
    tracers.push({
      x1: sx(t.x1),
      y1: sy(t.y1),
      x2: sx(t.x2),
      y2: sy(t.y2),
      color: t.color,
      width: Number((t.w * (height / 630)).toFixed(2)),
    });
  }

  // Theme-specific clean-room architectural silhouettes
  const blocks = [];
  const barrels = [];
  const lines = [];
  const polygons = [];

  if (themeId === 'castle1-nostalgia') {
    // Sunlit 1999 Castle1 sandstone fortress tower, cornice, crenellations & twin-base archway
    const fortLeft = sx(0.55);
    const fortTop = sy(0.24);
    const fortW = sx(0.41);
    const fortH = sy(0.50);

    // Distant flanking tower silhouette (atmospheric depth)
    polygons.push({
      points: [
        [sx(0.42), sy(0.74)],
        [sx(0.42), sy(0.37)],
        [sx(0.55), sy(0.34)],
        [sx(0.55), sy(0.74)],
      ],
      fill: '#3c3226',
      stroke: '#251e16',
      strokeWidth: 1.5,
    });

    // Left angled sandstone return wall (deep warm shadow)
    polygons.push({
      points: [
        [fortLeft - sx(0.07), fortTop + sy(0.04)],
        [fortLeft, fortTop],
        [fortLeft, fortTop + fortH],
        [fortLeft - sx(0.07), fortTop + fortH],
      ],
      fill: '#5c4b35',
      stroke: '#2f2519',
      strokeWidth: 1.5,
    });

    // Main sunlit sandstone fortress wall (level top so courses & merlons align flush)
    blocks.push({
      x: fortLeft,
      y: fortTop,
      w: fortW,
      h: fortH,
      fill: '#89724e',
      stroke: '#3a2e1f',
    });

    // Sandstone ashlar masonry courses (cleanly aligned to wall bounds)
    const rows = 7;
    const rowH = fortH / rows;
    for (let r = 0; r < rows; r++) {
      const y = fortTop + r * rowH;
      const cols = 6;
      const offset = (r % 2) * 0.45;
      for (let c = 0; c < cols; c++) {
        const bx = fortLeft + ((c + offset) / cols) * fortW;
        const bw = Math.min(fortW / cols - 2, fortLeft + fortW - bx - 1);
        if (bw < sx(0.02)) continue;
        // Subtle sunlit gradient from left (shadow) to right (sunlit sandstone)
        const sunBoost = 0.88 + ((bx - fortLeft) / fortW) * 0.24;
        const shade = sunBoost * (0.93 + rand() * 0.14);
        const cr = Math.min(225, Math.round(142 * shade));
        const cg = Math.min(198, Math.round(119 * shade));
        const cb = Math.min(152, Math.round(82 * shade));
        blocks.push({
          x: Number(bx.toFixed(2)),
          y: Number(y.toFixed(2)),
          w: Number(bw.toFixed(2)),
          h: Number((rowH - 2).toFixed(2)),
          fill: `#${cr.toString(16).padStart(2, '0')}${cg.toString(16).padStart(2, '0')}${cb.toString(16).padStart(2, '0')}`,
          stroke: '#463826',
        });
      }
    }

    // Sunlit stone parapet cornice & crenellated Castle1 merlons (seated flush)
    blocks.push({
      x: fortLeft - sx(0.008),
      y: fortTop - sy(0.018),
      w: fortW + sx(0.016),
      h: sy(0.022),
      fill: '#b39a6d',
      stroke: '#3a2e1f',
    });
    const merlonCount = 6;
    const merlonStep = fortW / merlonCount;
    for (let m = 0; m < merlonCount; m++) {
      const mx = fortLeft + m * merlonStep + merlonStep * 0.14;
      const my = fortTop - sy(0.078);
      blocks.push({
        x: Number(mx.toFixed(2)),
        y: Number(my.toFixed(2)),
        w: Number((merlonStep * 0.64).toFixed(2)),
        h: Number(sy(0.062)),
        fill: m >= 3 ? '#aa9266' : '#927b55',
        stroke: '#3b2f20',
      });
    }

    // Subtle diagonal sunlight bands across the Castle1 emerald courtyard turf
    for (let s = 0; s < 4; s++) {
      const gx = sx(0.48 + s * 0.13);
      polygons.push({
        points: [
          [gx, sy(0.74)],
          [gx + sx(0.07), sy(0.74)],
          [gx + sx(0.14), sy(1.0)],
          [gx + sx(0.05), sy(1.0)],
        ],
        fill: '#386e2e',
        stroke: '#2c5825',
        strokeWidth: 0.5,
      });
    }

    // Castle1 base tunnel entrance (flat-bottomed stone-framed archway)
    blocks.push({
      x: sx(0.715),
      y: sy(0.49),
      w: sx(0.13),
      h: sy(0.25),
      fill: '#4d3e2c',
      stroke: '#2e2418',
      arch: true,
    });
    blocks.push({
      x: sx(0.728),
      y: sy(0.51),
      w: sx(0.104),
      h: sy(0.23),
      fill: '#11161c',
      stroke: '#272018',
      arch: true,
    });

    // Iconic foreground red & blue weathered steel bunker barrels
    barrels.push(
      { x: sx(0.59), y: sy(0.62), w: sx(0.082), h: sy(0.22), body: '#b82d36', rim: '#6b1920', highlight: '#e26269' },
      { x: sx(0.675), y: sy(0.66), w: sx(0.088), h: sy(0.24), body: '#2366b0', rim: '#143b69', highlight: '#5da2ec' },
      { x: sx(0.785), y: sy(0.60), w: sx(0.084), h: sy(0.22), body: '#2b70bd', rim: '#174273', highlight: '#68aaf0' },
      { x: sx(0.875), y: sy(0.68), w: sx(0.095), h: sy(0.26), body: '#c8343c', rim: '#781d23', highlight: '#ec7278' },
    );
  } else if (themeId === 'blitz-open') {
    // Floodlight towers + stadium net + glass shield bunkers
    for (const tx of [0.58, 0.87]) {
      blocks.push({ x: sx(tx), y: sy(0.10), w: sx(0.012), h: sy(0.58), fill: '#5b6c7a', stroke: '#273440' });
      blocks.push({ x: sx(tx - 0.036), y: sy(0.09), w: sx(0.084), h: sy(0.052), fill: '#dff1ff', stroke: '#2b3b4a' });
    }
    // Sideline catch-net crosshatch
    for (let i = 0; i < 14; i++) {
      const x0 = sx(0.45 + i * 0.045);
      lines.push({ x1: x0, y1: sy(0.26), x2: x0 + sx(0.08), y2: sy(0.72), color: '#5c7282', width: 1.2, alpha: 0.28 });
      lines.push({ x1: x0 + sx(0.08), y1: sy(0.26), x2: x0, y2: sy(0.72), color: '#5c7282', width: 1.2, alpha: 0.28 });
    }
    // Turf yard lines
    for (let i = 0; i < 5; i++) {
      const y = sy(0.74 + i * 0.055);
      lines.push({ x1: sx(0.42), y1: y, x2: sx(0.99), y2: y - sy(0.03), color: '#e6f0d5', width: 2.2, alpha: 0.35 });
    }
    // Tournament glass-shield center bunker & side team bunkers
    blocks.push(
      { x: sx(0.61), y: sy(0.50), w: sx(0.19), h: sy(0.24), fill: '#86b7d4', stroke: '#32424f', alpha: 0.35 },
      { x: sx(0.61), y: sy(0.50), w: sx(0.19), h: sy(0.024), fill: '#485966', stroke: '#1e2830' },
      { x: sx(0.83), y: sy(0.56), w: sx(0.12), h: sy(0.22), fill: '#1969c7', stroke: '#0c2c52' },
    );
  } else if (themeId === 'propaint2') {
    // Warehouse roof beams + clerestory light shafts + plywood speedball cover
    for (let i = 0; i < 6; i++) {
      const x = sx(0.48 + i * 0.095);
      lines.push({ x1: x, y1: sy(0.04), x2: x - sx(0.12), y2: sy(0.74), color: '#f3d9a4', width: 22, alpha: 0.07 });
      lines.push({ x1: x, y1: sy(0.0), x2: x, y2: sy(0.24), color: '#45515e', width: 4, alpha: 0.65 });
    }
    polygons.push(
      {
        points: [[sx(0.56), sy(0.76)], [sx(0.68), sy(0.48)], [sx(0.82), sy(0.48)], [sx(0.82), sy(0.76)]],
        fill: '#8f6c47',
        stroke: '#3a2b1c',
        strokeWidth: 2.5,
      },
      {
        points: [[sx(0.76), sy(0.84)], [sx(0.86), sy(0.56)], [sx(0.96), sy(0.56)], [sx(0.96), sy(0.84)]],
        fill: '#6d5337',
        stroke: '#2d2115',
        strokeWidth: 2.5,
      },
    );
  } else if (themeId === 'airtime') {
    // Crisp angled movement jump ramps & floating launch pads with high-contrast silhouettes
    polygons.push(
      {
        points: [[sx(0.52), sy(0.78)], [sx(0.71), sy(0.48)], [sx(0.75), sy(0.48)], [sx(0.75), sy(0.78)]],
        fill: '#2b3c4b',
        stroke: '#94c5e8',
        strokeWidth: 2.5,
      },
      {
        points: [[sx(0.78), sy(0.82)], [sx(0.95), sy(0.36)], [sx(0.99), sy(0.36)], [sx(0.99), sy(0.82)]],
        fill: '#1e2c38',
        stroke: '#39ff14',
        strokeWidth: 2.5,
      },
    );
    // Crisp landing edge trim cues
    lines.push(
      { x1: sx(0.52), y1: sy(0.78), x2: sx(0.71), y2: sy(0.48), color: '#39ff14', width: 4, alpha: 0.9 },
      { x1: sx(0.78), y1: sy(0.82), x2: sx(0.95), y2: sy(0.36), color: '#ffd24c', width: 4, alpha: 0.9 },
    );
  }

  return {
    themeId,
    skyTop: theme.skyTop,
    skyMid: theme.skyMid,
    skyHorizon: theme.skyHorizon,
    groundTop: theme.groundTop,
    groundBottom: theme.groundBottom,
    horizonY: sy(0.68),
    polygons,
    blocks,
    barrels,
    lines,
    splats,
    tracers,
  };
}

/**
 * Builds the complete, deterministic layout & art spec for a card.
 */
export function buildCardSpec(options = {}) {
  const presetId = (options.preset || 'og').toLowerCase();
  const preset = PRESETS[presetId];
  if (!preset) {
    throw new Error(`Unknown preset "${presetId}". Expected one of: ${Object.keys(PRESETS).join(', ')}.`);
  }

  const themeId = (options.theme || 'castle1-nostalgia').toLowerCase();
  const theme = MAP_THEMES[themeId];
  if (!theme) {
    throw new Error(`Unknown map theme "${themeId}". Expected one of: ${Object.keys(MAP_THEMES).join(', ')}.`);
  }

  const width = Number(options.width) || preset.width;
  const height = Number(options.height) || preset.height;
  if (!Number.isInteger(width) || width < 320 || width > 3840) {
    throw new Error(`Invalid width "${width}". Expected integer in [320, 3840].`);
  }
  if (!Number.isInteger(height) || height < 200 || height > 2160) {
    throw new Error(`Invalid height "${height}". Expected integer in [200, 2160].`);
  }

  const format = normalizeFormat(options.format, preset.defaultFormat);
  const brand = options.brand ?? 'eR33t Gaming';
  const title = options.title ?? 'DP3:';
  const subtitle = options.subtitle ?? 'REPAINTED';
  const tagline = options.tagline ?? 'Classic paintball in your browser';
  const cta = options.cta ?? 'play.er33t.com';
  const buildTag =
    options.buildTag !== undefined
      ? options.buildTag
      : presetId === 'map'
        ? theme.label
        : preset.defaultBadge;

  validateBrandCasing(brand, title, subtitle, cta);

  const seed = options.seed !== undefined ? Number(options.seed) >>> 0 : theme.defaultSeed;
  const maxBytes =
    options.maxBytes !== undefined
      ? Number(options.maxBytes)
      : preset.maxBytes;

  const scale = height / 630;
  const padX = Math.round(width * 0.06);
  const maxTextWidth = Math.round(width * 0.56);

  const markSize = Math.round(54 * scale);
  const brandSize = Math.round(30 * scale);
  const badgeFontSize = Math.round(17 * scale);
  const titleSize = clampFontSize(Math.round(108 * scale), title, maxTextWidth, 0.58, Math.round(56 * scale));
  const subtitleSize = clampFontSize(Math.round(92 * scale), subtitle, maxTextWidth, 0.58, Math.round(48 * scale));
  const taglineSize = clampFontSize(Math.round(29 * scale), tagline, maxTextWidth, 0.52, Math.round(21 * scale));
  const ctaSize = Math.round(27 * scale);

  // Vertical layout rhythm — generous safe margins and balanced hierarchy
  const hasBadge = Boolean(buildTag && String(buildTag).trim().length > 0);
  const brandRowY = Math.round((hasBadge ? 74 : 92) * scale);
  const badgeY = Math.round(brandRowY + markSize + 20 * scale);
  const titleY = Math.round((hasBadge ? badgeY + 46 * scale : brandRowY + markSize + 32 * scale));
  const subtitleY = Math.round(titleY + titleSize * 0.98);
  const taglineY = Math.round(subtitleY + subtitleSize * 1.04 + 14 * scale);
  const ctaRuleY = Math.round(height - 96 * scale);
  const ctaY = Math.round(height - 74 * scale);

  let backgroundPath = null;
  if (options.backgroundPath) {
    const resolved = path.resolve(options.backgroundPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Background plate not found: ${resolved}`);
    }
    backgroundPath = resolved;
  }

  return {
    version: 1,
    preset: presetId,
    theme: themeId,
    seed,
    width,
    height,
    format,
    maxBytes,
    palette: BRAND_PALETTE,
    brand,
    title,
    subtitle,
    tagline,
    cta,
    buildTag: hasBadge ? String(buildTag).trim() : null,
    backgroundPath,
    layout: {
      padX,
      maxTextWidth,
      markSize,
      brandRowY,
      brandTextX: padX + markSize + Math.round(16 * scale),
      brandTextY: brandRowY + Math.round(markSize * 0.52),
      brandSize,
      badgeY,
      badgeFontSize,
      titleY,
      titleSize,
      subtitleY,
      subtitleSize,
      taglineY,
      taglineSize,
      ctaRuleY,
      ctaY,
      ctaSize,
      scale: Number(scale.toFixed(4)),
    },
    backdrop: buildProceduralBackdrop(themeId, width, height, seed),
  };
}

function encodeImageDataUri(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const mime =
    ext === '.png'
      ? 'image/png'
      : ext === '.webp'
        ? 'image/webp'
        : ext === '.svg'
          ? 'image/svg+xml'
          : 'image/jpeg';
  const b64 = fs.readFileSync(filePath).toString('base64');
  return `data:${mime};base64,${b64}`;
}

/**
 * Renders the deterministic standalone SVG master document for a card spec.
 * Same spec -> strictly byte-identical SVG output.
 */
export function renderCardSvg(spec, options = {}) {
  const { width, height, palette, layout, backdrop } = spec;
  const markUri = options.markDataUri !== undefined ? options.markDataUri : loadCanonicalMarkDataUri(options.repoRoot);
  const bgUri = spec.backgroundPath ? encodeImageDataUri(spec.backgroundPath) : null;

  const parts = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(`${spec.title} ${spec.subtitle} — ${spec.brand}`)}">`,
  );

  // Defs: gradients, glow filters, clip paths
  parts.push('<defs>');
  parts.push(
    `<linearGradient id="sky-grad" x1="0" y1="0" x2="0" y2="1">` +
      `<stop offset="0%" stop-color="${backdrop.skyTop}"/>` +
      `<stop offset="56%" stop-color="${backdrop.skyMid}"/>` +
      `<stop offset="100%" stop-color="${backdrop.skyHorizon}"/>` +
      `</linearGradient>`,
  );
  parts.push(
    `<linearGradient id="ground-grad" x1="0" y1="0" x2="0" y2="1">` +
      `<stop offset="0%" stop-color="${backdrop.groundTop}"/>` +
      `<stop offset="100%" stop-color="${backdrop.groundBottom}"/>` +
      `</linearGradient>`,
  );
  parts.push(
    `<linearGradient id="left-scrim" x1="0" y1="0" x2="1" y2="0">` +
      `<stop offset="0%" stop-color="${palette.bgDeep}" stop-opacity="0.97"/>` +
      `<stop offset="38%" stop-color="${palette.bgDeep}" stop-opacity="0.92"/>` +
      `<stop offset="58%" stop-color="${palette.bgDeep}" stop-opacity="0.62"/>` +
      `<stop offset="78%" stop-color="${palette.bgDeep}" stop-opacity="0.16"/>` +
      `<stop offset="100%" stop-color="${palette.bgDeep}" stop-opacity="0"/>` +
      `</linearGradient>`,
  );
  parts.push(
    `<linearGradient id="bottom-scrim" x1="0" y1="0" x2="0" y2="1">` +
      `<stop offset="0%" stop-color="${palette.bgDeep}" stop-opacity="0"/>` +
      `<stop offset="70%" stop-color="${palette.bgDeep}" stop-opacity="0.12"/>` +
      `<stop offset="100%" stop-color="${palette.bgDeep}" stop-opacity="0.72"/>` +
      `</linearGradient>`,
  );
  parts.push(
    `<linearGradient id="subtitle-grad" x1="0" y1="0" x2="1" y2="0">` +
      `<stop offset="0%" stop-color="${palette.accentGreen}"/>` +
      `<stop offset="100%" stop-color="${palette.neonGreen}"/>` +
      `</linearGradient>`,
  );
  parts.push(
    `<radialGradient id="sun-glow" cx="84%" cy="22%" r="36%">` +
      `<stop offset="0%" stop-color="#ffe7b5" stop-opacity="0.34"/>` +
      `<stop offset="55%" stop-color="#ffb86c" stop-opacity="0.09"/>` +
      `<stop offset="100%" stop-color="#ffb86c" stop-opacity="0"/>` +
      `</radialGradient>`,
  );
  parts.push(`<clipPath id="card-clip"><rect x="0" y="0" width="${width}" height="${height}"/></clipPath>`);
  parts.push('</defs>');

  parts.push('<g clip-path="url(#card-clip)">');

  // Layer 1: Background plate OR clean-room procedural map scene
  if (bgUri) {
    parts.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="${palette.bgDeep}"/>`);
    parts.push(
      `<image x="0" y="0" width="${width}" height="${height}" preserveAspectRatio="xMidYMid slice" href="${bgUri}"/>`,
    );
  } else {
    parts.push(`<g id="backdrop-${escapeXml(spec.theme)}">`);
    parts.push(`<rect x="0" y="0" width="${width}" height="${backdrop.horizonY + 12}" fill="url(#sky-grad)"/>`);
    parts.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="url(#sun-glow)"/>`);
    parts.push(
      `<rect x="0" y="${backdrop.horizonY}" width="${width}" height="${height - backdrop.horizonY}" fill="url(#ground-grad)"/>`,
    );

    // Architectural polygons
    for (const poly of backdrop.polygons) {
      const pts = poly.points.map(([x, y]) => `${x},${y}`).join(' ');
      parts.push(
        `<polygon points="${pts}" fill="${poly.fill}" stroke="${poly.stroke}" stroke-width="${poly.strokeWidth || 2}"/>`,
      );
    }

    // Masonry / structural blocks (including flat-bottomed castle archways)
    for (const b of backdrop.blocks) {
      const op = b.alpha !== undefined ? ` fill-opacity="${b.alpha}"` : '';
      if (b.arch) {
        const r = Number((b.w * 0.5).toFixed(2));
        const d = `M ${b.x} ${Number((b.y + b.h).toFixed(2))} L ${b.x} ${Number((b.y + r).toFixed(2))} A ${r} ${r} 0 0 1 ${Number((b.x + b.w).toFixed(2))} ${Number((b.y + r).toFixed(2))} L ${Number((b.x + b.w).toFixed(2))} ${Number((b.y + b.h).toFixed(2))} Z`;
        parts.push(`<path d="${d}" fill="${b.fill}"${op} stroke="${b.stroke}" stroke-width="1.5"/>`);
      } else {
        const rx = b.rx ? ` rx="${b.rx}"` : '';
        parts.push(
          `<rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}"${rx} fill="${b.fill}"${op} stroke="${b.stroke}" stroke-width="1.5"/>`,
        );
      }
    }

    // Structural lines / nets / jump-edge cues
    for (const ln of backdrop.lines) {
      parts.push(
        `<line x1="${ln.x1}" y1="${ln.y1}" x2="${ln.x2}" y2="${ln.y2}" stroke="${ln.color}" stroke-width="${ln.width}" stroke-opacity="${ln.alpha}" stroke-linecap="round"/>`,
      );
    }

    // Iconic red/blue weathered steel drums (Castle1)
    for (const drum of backdrop.barrels) {
      const rx = Number((drum.w * 0.5).toFixed(2));
      const ry = Number((drum.h * 0.11).toFixed(2));
      const cx = Number((drum.x + rx).toFixed(2));
      parts.push(`<g class="bunker-barrel">`);
      parts.push(
        `<ellipse cx="${cx}" cy="${Number((drum.y + drum.h + ry * 0.4).toFixed(2))}" rx="${Number((rx * 1.12).toFixed(2))}" ry="${Number((ry * 1.15).toFixed(2))}" fill="#050a08" fill-opacity="0.48"/>`,
      );
      parts.push(
        `<rect x="${drum.x}" y="${drum.y}" width="${drum.w}" height="${drum.h}" rx="${Number((drum.w * 0.14).toFixed(2))}" fill="${drum.body}" stroke="#14181e" stroke-width="2"/>`,
      );
      parts.push(
        `<rect x="${Number((drum.x + drum.w * 0.14).toFixed(2))}" y="${Number((drum.y + drum.h * 0.08).toFixed(2))}" width="${Number((drum.w * 0.22).toFixed(2))}" height="${Number((drum.h * 0.84).toFixed(2))}" fill="${drum.highlight}" fill-opacity="0.28"/>`,
      );
      for (const frac of [0.28, 0.72]) {
        const by = Number((drum.y + drum.h * frac).toFixed(2));
        parts.push(
          `<rect x="${drum.x}" y="${by}" width="${drum.w}" height="${Number((drum.h * 0.075).toFixed(2))}" fill="${drum.rim}"/>`,
        );
      }
      parts.push(
        `<ellipse cx="${cx}" cy="${drum.y}" rx="${rx}" ry="${ry}" fill="${drum.highlight}" stroke="#14181e" stroke-width="1.8"/>`,
      );
      parts.push('</g>');
    }

    // Dynamic paintball splatters
    for (const s of backdrop.splats) {
      parts.push(`<g class="paint-splat" fill="${s.color}" fill-opacity="${s.alpha}">`);
      parts.push(`<circle cx="${s.cx}" cy="${s.cy}" r="${s.r}"/>`);
      for (const d of s.droplets) {
        parts.push(`<circle cx="${d.x}" cy="${d.y}" r="${d.r}"/>`);
      }
      if (s.dripLen > 0) {
        const dw = Number((s.r * 0.26).toFixed(2));
        parts.push(
          `<rect x="${Number((s.cx - dw * 0.5).toFixed(2))}" y="${s.cy}" width="${dw}" height="${s.dripLen}" rx="${Number((dw * 0.5).toFixed(2))}"/>`,
        );
      }
      parts.push('</g>');
    }

    // Tapered velocity-aligned paintball tracers
    for (let ti = 0; ti < backdrop.tracers.length; ti++) {
      const tr = backdrop.tracers[ti];
      const dx = tr.x2 - tr.x1;
      const dy = tr.y2 - tr.y1;
      const len = Math.hypot(dx, dy) || 1;
      const nx = -dy / len;
      const ny = dx / len;
      const wHead = tr.width * 0.95;
      const wTail = tr.width * 0.14;
      const polyPts = [
        `${Number((tr.x1 + nx * wTail).toFixed(2))},${Number((tr.y1 + ny * wTail).toFixed(2))}`,
        `${Number((tr.x2 + nx * wHead).toFixed(2))},${Number((tr.y2 + ny * wHead).toFixed(2))}`,
        `${Number((tr.x2 - nx * wHead).toFixed(2))},${Number((tr.y2 - ny * wHead).toFixed(2))}`,
        `${Number((tr.x1 - nx * wTail).toFixed(2))},${Number((tr.y1 - ny * wTail).toFixed(2))}`,
      ].join(' ');
      parts.push(
        `<line x1="${tr.x1}" y1="${tr.y1}" x2="${tr.x2}" y2="${tr.y2}" stroke="${tr.color}" stroke-width="${Number((tr.width * 2.6).toFixed(2))}" stroke-opacity="0.2" stroke-linecap="round"/>`,
      );
      parts.push(`<polygon points="${polyPts}" fill="${tr.color}" fill-opacity="0.88"/>`);
      parts.push(`<circle cx="${tr.x2}" cy="${tr.y2}" r="${Number((tr.width * 1.45).toFixed(2))}" fill="${tr.color}" fill-opacity="0.5"/>`);
      parts.push(`<circle cx="${tr.x2}" cy="${tr.y2}" r="${Number((tr.width * 0.85).toFixed(2))}" fill="#ffffff" fill-opacity="0.96"/>`);
    }
    parts.push('</g>');
  }

  // Layer 2: Quiet left/bottom readability scrims + restrained left neon edge bar
  parts.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="url(#left-scrim)"/>`);
  parts.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="url(#bottom-scrim)"/>`);
  parts.push(
    `<rect x="0" y="0" width="${Math.max(4, Math.round(5 * layout.scale))}" height="${height}" fill="${palette.accentGreen}"/>`,
  );

  // Layer 3: Canonical compact `e` brand mark (exact viewBox="219 221 320 320") + brand label
  const markX = layout.padX;
  const markY = layout.brandRowY;
  const markR = Number((layout.markSize * 0.5).toFixed(2));
  parts.push(`<g id="brand-lockup">`);
  parts.push(
    `<circle cx="${Number((markX + markR).toFixed(2))}" cy="${Number((markY + markR).toFixed(2))}" r="${markR}" fill="#030707" stroke="${palette.accentGreen}" stroke-opacity="0.55" stroke-width="1.5"/>`,
  );
  if (markUri) {
    parts.push(
      `<svg x="${markX}" y="${markY}" width="${layout.markSize}" height="${layout.markSize}" viewBox="${COMPACT_MARK_VIEWBOX}">` +
        `<title>eR33t compact brand mark</title>` +
        `<image x="0" y="0" width="800" height="800" href="${markUri}"/>` +
        `</svg>`,
    );
  } else {
    // Clean-room vector circled-e fallback preserving exact viewBox="219 221 320 320"
    parts.push(
      `<svg x="${markX}" y="${markY}" width="${layout.markSize}" height="${layout.markSize}" viewBox="${COMPACT_MARK_VIEWBOX}">` +
        `<title>eR33t compact brand mark</title>` +
        `<circle cx="379" cy="381" r="134" fill="none" stroke="${palette.limeGlow}" stroke-width="24"/>` +
        `<path d="M 314 381 H 442 A 64 64 0 1 0 426 426" fill="none" stroke="${palette.limeGlow}" stroke-width="26" stroke-linecap="round"/>` +
        `</svg>`,
    );
  }

  parts.push(
    `<text x="${layout.brandTextX}" y="${layout.brandTextY}" dominant-baseline="central" ` +
      `font-family="'Space Grotesk', 'Segoe UI', Arial, sans-serif" font-weight="600" ` +
      `font-size="${layout.brandSize}" fill="${palette.softText}" letter-spacing="0.4">${escapeXml(spec.brand)}</text>`,
  );
  parts.push('</g>');

  // Optional release / map spotlight badge pill
  if (spec.buildTag) {
    const pillPadX = Math.round(14 * layout.scale);
    const pillH = Math.round(32 * layout.scale);
    const pillW = Math.round(spec.buildTag.length * layout.badgeFontSize * 0.64 + pillPadX * 2);
    parts.push(`<g id="release-badge">`);
    parts.push(
      `<rect x="${layout.padX}" y="${layout.badgeY}" width="${pillW}" height="${pillH}" rx="${Math.round(6 * layout.scale)}" ` +
        `fill="${palette.pillBg}" stroke="${palette.pillStroke}" stroke-width="1.5"/>`,
    );
    parts.push(
      `<text x="${layout.padX + pillPadX}" y="${Math.round(layout.badgeY + pillH * 0.54)}" dominant-baseline="central" ` +
        `font-family="'Chakra Petch', 'Space Grotesk', sans-serif" font-weight="700" ` +
        `font-size="${layout.badgeFontSize}" fill="${palette.neonGreen}" letter-spacing="1.4">${escapeXml(spec.buildTag)}</text>`,
    );
    parts.push('</g>');
  }

  // Dominant off-white Title + restrained neon-green Subtitle
  parts.push(`<g id="hero-typography">`);
  parts.push(
    `<text x="${layout.padX}" y="${layout.titleY}" dominant-baseline="hanging" ` +
      `font-family="'Chakra Petch', 'Bahnschrift', Arial, sans-serif" font-weight="700" ` +
      `font-size="${layout.titleSize}" fill="${palette.titleWhite}" letter-spacing="-1.5">${escapeXml(spec.title)}</text>`,
  );
  parts.push(
    `<text x="${layout.padX}" y="${layout.subtitleY}" dominant-baseline="hanging" ` +
      `font-family="'Chakra Petch', 'Bahnschrift', Arial, sans-serif" font-weight="700" ` +
      `font-size="${layout.subtitleSize}" fill="url(#subtitle-grad)" letter-spacing="-1">${escapeXml(spec.subtitle)}</text>`,
  );
  parts.push(
    `<text x="${layout.padX}" y="${layout.taglineY}" dominant-baseline="hanging" ` +
      `font-family="'Space Grotesk', 'Segoe UI', Arial, sans-serif" font-weight="500" ` +
      `font-size="${layout.taglineSize}" fill="${palette.softText}">${escapeXml(spec.tagline)}</text>`,
  );
  parts.push('</g>');

  // CTA footer rule + play.er33t.com
  parts.push(`<g id="cta-footer">`);
  parts.push(
    `<rect x="${layout.padX}" y="${layout.ctaRuleY}" width="${Math.round(72 * layout.scale)}" height="${Math.max(3, Math.round(3.5 * layout.scale))}" fill="${palette.neonGreen}"/>`,
  );
  parts.push(
    `<text x="${layout.padX}" y="${layout.ctaY}" dominant-baseline="hanging" ` +
      `font-family="'Chakra Petch', 'Space Grotesk', sans-serif" font-weight="700" ` +
      `font-size="${layout.ctaSize}" fill="${palette.titleWhite}" letter-spacing="0.8">${escapeXml(spec.cta)}</text>`,
  );
  parts.push('</g>');

  parts.push('</g>');
  parts.push('</svg>\n');
  return parts.join('');
}

const PILLOW_RASTERIZER_PY = String.raw`
import base64
import io
import json
import math
import os
import sys
from PIL import Image, ImageDraw, ImageFilter, ImageFont, ImageOps

def hex_rgba(h, alpha=255):
    h = h.lstrip('#')
    return (int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16), int(round(alpha)))

def lerp_rgb(c1, c2, t):
    return (
        int(round(c1[0] + (c2[0] - c1[0]) * t)),
        int(round(c1[1] + (c2[1] - c1[1]) * t)),
        int(round(c1[2] + (c2[2] - c1[2]) * t)),
    )

def load_font(path_str, size, weight=None):
    if path_str and os.path.exists(path_str):
        f = ImageFont.truetype(path_str, size)
        if weight is not None:
            try:
                f.set_variation_by_axes([weight])
            except Exception:
                pass
        return f
    return ImageFont.load_default()

def draw_vertical_gradient(img, y0, y1, stops):
    w = img.width
    h_span = max(1, y1 - y0)
    strip = Image.new('RGBA', (1, h_span))
    px = strip.load()
    for y in range(h_span):
        t = y / max(1, h_span - 1)
        c = stops[-1][1]
        for i in range(len(stops) - 1):
            t0, c0 = stops[i]
            t1, c1 = stops[i + 1]
            if t0 <= t <= t1:
                u = (t - t0) / max(1e-6, t1 - t0)
                c = lerp_rgb(c0, c1, u)
                break
        px[0, y] = (c[0], c[1], c[2], 255)
    img.paste(strip.resize((w, h_span), Image.Resampling.BILINEAR), (0, y0))

def draw_left_scrim(img, bg_rgb):
    w, h = img.size
    strip = Image.new('RGBA', (w, 1))
    px = strip.load()
    stops = [(0.0, 0.97), (0.38, 0.92), (0.58, 0.62), (0.78, 0.16), (1.0, 0.0)]
    for x in range(w):
        t = x / max(1, w - 1)
        a = 0.0
        for i in range(len(stops) - 1):
            t0, a0 = stops[i]
            t1, a1 = stops[i + 1]
            if t0 <= t <= t1:
                u = (t - t0) / max(1e-6, t1 - t0)
                a = a0 + (a1 - a0) * u
                break
        px[x, 0] = (bg_rgb[0], bg_rgb[1], bg_rgb[2], int(round(a * 255)))
    overlay = strip.resize((w, h), Image.Resampling.BILINEAR)
    return Image.alpha_composite(img, overlay)

def draw_bottom_scrim(img, bg_rgb):
    w, h = img.size
    strip = Image.new('RGBA', (1, h))
    px = strip.load()
    for y in range(h):
        t = y / max(1, h - 1)
        if t < 0.68:
            a = 0.0
        else:
            u = (t - 0.68) / 0.32
            a = 0.72 * (u * u)
        px[0, y] = (bg_rgb[0], bg_rgb[1], bg_rgb[2], int(round(a * 255)))
    overlay = strip.resize((w, h), Image.Resampling.BILINEAR)
    return Image.alpha_composite(img, overlay)

def draw_sun_glow(img):
    w, h = img.size
    glow = Image.new('RGBA', (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(glow)
    cx, cy = int(w * 0.84), int(h * 0.22)
    r = int(min(w, h) * 0.42)
    d.ellipse((cx - r, cy - r, cx + r, cy + r), fill=(255, 224, 168, 72))
    glow = glow.filter(ImageFilter.GaussianBlur(radius=max(12, int(h * 0.09))))
    return Image.alpha_composite(img, glow)

def draw_ink_text(draw, xy, text_val, font, fill, anchor='lt'):
    bbox = draw.textbbox((0, 0), text_val, font=font)
    if anchor == 'lt':
        draw.text((xy[0] - bbox[0], xy[1] - bbox[1]), text_val, font=font, fill=fill)
    else:
        draw.text(xy, text_val, font=font, fill=fill, anchor=anchor)
    return (bbox[2] - bbox[0], bbox[3] - bbox[1])

def render(payload):
    spec = payload['spec']
    out_path = payload['outPath']
    fmt = payload['format']
    quality = int(payload.get('quality') or 92)
    max_bytes = payload.get('maxBytes')
    display_font_path = payload.get('displayFont')
    body_font_path = payload.get('bodyFont')
    mark_b64 = payload.get('markBase64')

    W, H = int(spec['width']), int(spec['height'])
    S = 2  # 2x supersampling for crisp vector antialiasing
    SW, SH = W * S, H * S
    pal = spec['palette']
    layout = spec['layout']
    bd = spec['backdrop']

    bg_rgb = hex_rgba(pal['bgDeep'])[:3]
    canvas = Image.new('RGBA', (SW, SH), (*bg_rgb, 255))

    if spec.get('backgroundPath') and os.path.exists(spec['backgroundPath']):
        plate = Image.open(spec['backgroundPath']).convert('RGBA')
        plate = ImageOps.fit(plate, (SW, SH), method=Image.Resampling.LANCZOS, centering=(0.5, 0.5))
        canvas.paste(plate, (0, 0))
    else:
        horizon_y = int(round(bd['horizonY'] * S))
        draw_vertical_gradient(canvas, 0, min(SH, horizon_y + 24), [
            (0.0, hex_rgba(bd['skyTop'])[:3]),
            (0.56, hex_rgba(bd['skyMid'])[:3]),
            (1.0, hex_rgba(bd['skyHorizon'])[:3]),
        ])
        canvas = draw_sun_glow(canvas)
        draw_vertical_gradient(canvas, max(0, horizon_y), SH, [
            (0.0, hex_rgba(bd['groundTop'])[:3]),
            (1.0, hex_rgba(bd['groundBottom'])[:3]),
        ])

        draw = ImageDraw.Draw(canvas, 'RGBA')

        for poly in bd['polygons']:
            pts = [(p[0] * S, p[1] * S) for p in poly['points']]
            draw.polygon(pts, fill=hex_rgba(poly['fill']), outline=hex_rgba(poly['stroke']))

        # Translucent blocks/lines/barrels/splats go on separate overlay layers so Porter-Duff alpha composites accurately
        block_layer = Image.new('RGBA', (SW, SH), (0, 0, 0, 0))
        bd_draw = ImageDraw.Draw(block_layer, 'RGBA')
        for b in bd['blocks']:
            a = int(round(b.get('alpha', 1.0) * 255))
            x0, y0 = b['x'] * S, b['y'] * S
            bw, bh = b['w'] * S, b['h'] * S
            rect = [x0, y0, x0 + bw, y0 + bh]
            target = bd_draw if a < 255 else draw
            if b.get('arch'):
                r = bw * 0.5
                target.ellipse([x0, y0, x0 + bw, y0 + bw], fill=hex_rgba(b['fill'], a), outline=hex_rgba(b['stroke']), width=max(1, int(1.5 * S)))
                target.rectangle([x0, y0 + r, x0 + bw, y0 + bh], fill=hex_rgba(b['fill'], a))
                target.line([(x0, y0 + r), (x0, y0 + bh)], fill=hex_rgba(b['stroke']), width=max(1, int(1.5 * S)))
                target.line([(x0 + bw, y0 + r), (x0 + bw, y0 + bh)], fill=hex_rgba(b['stroke']), width=max(1, int(1.5 * S)))
            else:
                rx = b.get('rx', 0) * S
                if rx > 0:
                    target.rounded_rectangle(rect, radius=rx, fill=hex_rgba(b['fill'], a), outline=hex_rgba(b['stroke']), width=max(1, int(1.5 * S)))
                else:
                    target.rectangle(rect, fill=hex_rgba(b['fill'], a), outline=hex_rgba(b['stroke']), width=max(1, int(1.5 * S)))
        canvas = Image.alpha_composite(canvas, block_layer)

        line_layer = Image.new('RGBA', (SW, SH), (0, 0, 0, 0))
        ln_draw = ImageDraw.Draw(line_layer, 'RGBA')
        for ln in bd['lines']:
            a = int(round(ln.get('alpha', 1.0) * 255))
            ln_draw.line(
                [(ln['x1'] * S, ln['y1'] * S), (ln['x2'] * S, ln['y2'] * S)],
                fill=hex_rgba(ln['color'], a),
                width=max(1, int(round(ln['width'] * S))),
            )
        canvas = Image.alpha_composite(canvas, line_layer)

        barrel_shadow = Image.new('RGBA', (SW, SH), (0, 0, 0, 0))
        bs_draw = ImageDraw.Draw(barrel_shadow, 'RGBA')
        for drum in bd['barrels']:
            x, y, w, h = drum['x'] * S, drum['y'] * S, drum['w'] * S, drum['h'] * S
            rx, ry = w * 0.5, h * 0.11
            cx = x + rx
            bs_draw.ellipse([cx - rx * 1.15, y + h - ry * 0.7, cx + rx * 1.15, y + h + ry * 1.6], fill=(5, 10, 8, 130))
        canvas = Image.alpha_composite(canvas, barrel_shadow)

        draw = ImageDraw.Draw(canvas, 'RGBA')
        barrel_fx = Image.new('RGBA', (SW, SH), (0, 0, 0, 0))
        bf_draw = ImageDraw.Draw(barrel_fx, 'RGBA')
        for drum in bd['barrels']:
            x, y, w, h = drum['x'] * S, drum['y'] * S, drum['w'] * S, drum['h'] * S
            rx, ry = w * 0.5, h * 0.11
            cx = x + rx
            draw.rounded_rectangle([x, y, x + w, y + h], radius=w * 0.14, fill=hex_rgba(drum['body']), outline=hex_rgba(drum['rim']), width=int(1.6 * S))
            bf_draw.rectangle([x + w * 0.12, y + h * 0.06, x + w * 0.34, y + h * 0.94], fill=hex_rgba(drum['highlight'], 78))
            bf_draw.rectangle([x + w * 0.68, y + h * 0.06, x + w * 0.94, y + h * 0.94], fill=(10, 14, 18, 68))
            for frac in (0.28, 0.72):
                by = y + h * frac
                draw.rectangle([x, by, x + w, by + h * 0.075], fill=hex_rgba(drum['rim']))
                bf_draw.line([(x + 2, by + 1), (x + w - 2, by + 1)], fill=hex_rgba(drum['highlight'], 115), width=max(1, S))
            draw.ellipse([cx - rx, y - ry, cx + rx, y + ry], fill=hex_rgba(drum['highlight']), outline=hex_rgba(drum['rim']), width=int(1.6 * S))
        canvas = Image.alpha_composite(canvas, barrel_fx)

        splat_layer = Image.new('RGBA', (SW, SH), (0, 0, 0, 0))
        sp_draw = ImageDraw.Draw(splat_layer, 'RGBA')
        for sp in bd['splats']:
            a = int(round(sp['alpha'] * 255))
            col = hex_rgba(sp['color'], a)
            cx, cy, r = sp['cx'] * S, sp['cy'] * S, sp['r'] * S
            sp_draw.ellipse([cx - r, cy - r, cx + r, cy + r], fill=col)
            for d in sp['droplets']:
                dx, dy, dr = d['x'] * S, d['y'] * S, d['r'] * S
                sp_draw.ellipse([dx - dr, dy - dr, dx + dr, dy + dr], fill=col)
            if sp.get('dripLen', 0) > 0:
                dw = r * 0.26
                dl = sp['dripLen'] * S
                sp_draw.rounded_rectangle([cx - dw * 0.5, cy, cx + dw * 0.5, cy + dl], radius=dw * 0.5, fill=col)
        canvas = Image.alpha_composite(canvas, splat_layer)

        tracer_glow = Image.new('RGBA', (SW, SH), (0, 0, 0, 0))
        tg = ImageDraw.Draw(tracer_glow, 'RGBA')
        for tr in bd['tracers']:
            tg.line(
                [(tr['x1'] * S, tr['y1'] * S), (tr['x2'] * S, tr['y2'] * S)],
                fill=hex_rgba(tr['color'], 110),
                width=max(2, int(round(tr['width'] * 2.8 * S))),
            )
        tracer_glow = tracer_glow.filter(ImageFilter.GaussianBlur(radius=4 * S))
        canvas = Image.alpha_composite(canvas, tracer_glow)

        tracer_core = Image.new('RGBA', (SW, SH), (0, 0, 0, 0))
        tc = ImageDraw.Draw(tracer_core, 'RGBA')
        for tr in bd['tracers']:
            x1, y1, x2, y2 = tr['x1'] * S, tr['y1'] * S, tr['x2'] * S, tr['y2'] * S
            dx, dy = x2 - x1, y2 - y1
            dist = math.hypot(dx, dy) or 1.0
            nx, ny = -dy / dist, dx / dist
            w_head = tr['width'] * 0.95 * S
            w_tail = tr['width'] * 0.14 * S
            poly = [
                (x1 + nx * w_tail, y1 + ny * w_tail),
                (x2 + nx * w_head, y2 + ny * w_head),
                (x2 - nx * w_head, y2 - ny * w_head),
                (x1 - nx * w_tail, y1 - ny * w_tail),
            ]
            tc.polygon(poly, fill=hex_rgba(tr['color'], 224))
            halo_r = tr['width'] * 1.65 * S
            tc.ellipse([x2 - halo_r, y2 - halo_r, x2 + halo_r, y2 + halo_r], fill=hex_rgba(tr['color'], 135))
            hr = tr['width'] * 0.85 * S
            tc.ellipse([x2 - hr, y2 - hr, x2 + hr, y2 + hr], fill=(255, 255, 255, 248))
        canvas = Image.alpha_composite(canvas, tracer_core)

    canvas = draw_left_scrim(canvas, bg_rgb)
    canvas = draw_bottom_scrim(canvas, bg_rgb)

    # Downsample backdrop cleanly to final resolution before placing razor-sharp typography & mark
    img = canvas.resize((W, H), Image.Resampling.LANCZOS)
    ui_layer = Image.new('RGBA', (W, H), (0, 0, 0, 0))
    draw = ImageDraw.Draw(ui_layer, 'RGBA')

    # Left restrained neon-green vertical edge bar
    bar_w = max(4, int(round(5 * layout['scale'])))
    draw.rectangle([0, 0, bar_w, H], fill=hex_rgba(pal['accentGreen']))

    # Canonical compact 'e' mark cropped at exact (219, 221, 539, 541)
    mx, my, ms = int(layout['padX']), int(layout['brandRowY']), int(layout['markSize'])
    draw.ellipse([mx, my, mx + ms, my + ms], fill=(3, 7, 7, 255), outline=hex_rgba(pal['accentGreen'], 140), width=2)
    img = Image.alpha_composite(img, ui_layer)
    if mark_b64:
        mark_raw = Image.open(io.BytesIO(base64.b64decode(mark_b64))).convert('RGBA')
        mark_crop = mark_raw.crop((219, 221, 539, 541)).resize((ms, ms), Image.Resampling.LANCZOS)
        img.alpha_composite(mark_crop, (mx, my))
    else:
        fb_layer = Image.new('RGBA', (W, H), (0, 0, 0, 0))
        fb_draw = ImageDraw.Draw(fb_layer, 'RGBA')
        pad = int(ms * 0.14)
        fb_draw.ellipse([mx + pad, my + pad, mx + ms - pad, my + ms - pad], outline=hex_rgba(pal['limeGlow']), width=max(2, ms // 12))
        img = Image.alpha_composite(img, fb_layer)

    text_layer = Image.new('RGBA', (W, H), (0, 0, 0, 0))
    draw = ImageDraw.Draw(text_layer, 'RGBA')

    # Fonts
    f_brand = load_font(body_font_path, int(layout['brandSize']), weight=600)
    f_badge = load_font(display_font_path, int(layout['badgeFontSize']))
    f_title = load_font(display_font_path, int(layout['titleSize']))
    f_sub = load_font(display_font_path, int(layout['subtitleSize']))
    f_tag = load_font(body_font_path, int(layout['taglineSize']), weight=500)
    f_cta = load_font(display_font_path, int(layout['ctaSize']))

    # Brand text centered vertically against compact mark
    b_box = draw.textbbox((0, 0), spec['brand'], font=f_brand)
    b_h = b_box[3] - b_box[1]
    b_y = int(round(layout['brandTextY'] - b_h / 2)) - b_box[1]
    draw.text((int(layout['brandTextX']) - b_box[0], b_y), spec['brand'], font=f_brand, fill=hex_rgba(pal['softText']))

    # Optional release/map badge pill
    if spec.get('buildTag'):
        tag_str = spec['buildTag']
        tb = draw.textbbox((0, 0), tag_str, font=f_badge)
        tw, th = tb[2] - tb[0], tb[3] - tb[1]
        pill_pad_x = int(round(14 * layout['scale']))
        pill_h = int(round(32 * layout['scale']))
        pill_w = tw + pill_pad_x * 2
        px0, py0 = int(layout['padX']), int(layout['badgeY'])
        draw.rounded_rectangle(
            [px0, py0, px0 + pill_w, py0 + pill_h],
            radius=int(round(6 * layout['scale'])),
            fill=hex_rgba(pal['pillBg']),
            outline=hex_rgba(pal['pillStroke']),
            width=2,
        )
        draw.text(
            (px0 + pill_pad_x - tb[0], py0 + int(round((pill_h - th) / 2)) - tb[1]),
            tag_str,
            font=f_badge,
            fill=hex_rgba(pal['neonGreen']),
        )

    # Subtle drop-shadow pass under display title for maximum small-thumbnail punch
    shadow_layer = Image.new('RGBA', (W, H), (0, 0, 0, 0))
    sh_draw = ImageDraw.Draw(shadow_layer, 'RGBA')
    draw_ink_text(sh_draw, (layout['padX'] + 2, layout['titleY'] + 3), spec['title'], f_title, (0, 0, 0, 145))
    draw_ink_text(sh_draw, (layout['padX'] + 2, layout['subtitleY'] + 3), spec['subtitle'], f_sub, (0, 0, 0, 145))
    img = Image.alpha_composite(img, shadow_layer)

    draw_ink_text(draw, (layout['padX'], layout['titleY']), spec['title'], f_title, hex_rgba(pal['titleWhite']))
    draw_ink_text(draw, (layout['padX'], layout['subtitleY']), spec['subtitle'], f_sub, hex_rgba(pal['accentGreen']))
    draw_ink_text(draw, (layout['padX'], layout['taglineY']), spec['tagline'], f_tag, hex_rgba(pal['softText']))

    # Footer accent rule + play.er33t.com CTA
    rule_w = int(round(72 * layout['scale']))
    rule_h = max(3, int(round(3.5 * layout['scale'])))
    draw.rectangle(
        [layout['padX'], layout['ctaRuleY'], layout['padX'] + rule_w, layout['ctaRuleY'] + rule_h],
        fill=hex_rgba(pal['neonGreen']),
    )
    draw_ink_text(draw, (layout['padX'], layout['ctaY']), spec['cta'], f_cta, hex_rgba(pal['titleWhite']))
    img = Image.alpha_composite(img, text_layer)

    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    used_quality = quality

    if fmt == 'png':
        img.convert('RGB').save(out_path, format='PNG', optimize=True)
    elif fmt == 'webp':
        img.convert('RGB').save(out_path, format='WEBP', quality=used_quality, method=6)
    elif fmt == 'jpg':
        rgb = img.convert('RGB')
        candidates = [used_quality, 86, 80, 72, 64, 54, 44]
        seen = []
        for q in candidates:
            if q not in seen:
                seen.append(q)
        for q in seen:
            buf = io.BytesIO()
            rgb.save(buf, format='JPEG', quality=q, optimize=True, progressive=True, subsampling=0 if q >= 86 else 2)
            data = buf.getvalue()
            used_quality = q
            if not max_bytes or len(data) < int(max_bytes):
                with open(out_path, 'wb') as f:
                    f.write(data)
                break
        else:
            raise RuntimeError(f'Unable to fit JPEG under maxBytes={max_bytes} (last={len(data)})')
    else:
        raise ValueError(f'Unsupported raster format: {fmt}')

    size_bytes = os.path.getsize(out_path)
    if max_bytes and size_bytes >= int(max_bytes):
        raise RuntimeError(f'Output {size_bytes} bytes meets/exceeds limit {max_bytes}')

    print(json.dumps({'width': W, 'height': H, 'bytes': size_bytes, 'quality': used_quality, 'format': fmt}))

if __name__ == '__main__':
    render(json.loads(sys.stdin.read()))
`;

function findPythonExecutable() {
  const candidates = process.platform === 'win32' ? ['python', 'py', 'python3'] : ['python3', 'python'];
  for (const cmd of candidates) {
    try {
      execFileSync(cmd, ['-c', 'import PIL'], { stdio: 'ignore', timeout: 5000 });
      return cmd;
    } catch {
      // try next candidate
    }
  }
  throw new Error('Python with Pillow (PIL) is required for raster PNG/JPEG/WebP export.');
}

/**
 * Generates a card to disk (SVG, PNG, JPEG, or WebP) and returns structured metadata.
 */
export function generateCard(options = {}) {
  const spec = buildCardSpec(options);
  const svg = renderCardSvg(spec, { repoRoot: options.repoRoot });
  const outPath = options.outPath ? path.resolve(options.outPath) : null;

  if (!outPath) {
    return {
      spec,
      svg,
      bytes: Buffer.byteLength(svg, 'utf8'),
      sha256: crypto.createHash('sha256').update(svg, 'utf8').digest('hex'),
    };
  }

  fs.mkdirSync(path.dirname(outPath), { recursive: true });

  if (spec.format === 'svg') {
    fs.writeFileSync(outPath, svg, 'utf8');
    const buf = fs.readFileSync(outPath);
    return {
      spec,
      svg,
      outPath,
      width: spec.width,
      height: spec.height,
      format: 'svg',
      bytes: buf.byteLength,
      sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    };
  }

  const pythonCmd = options.pythonCmd || findPythonExecutable();
  const { displayFont, bodyFont } = resolveFontPaths({
    repoRoot: options.repoRoot,
    fontDir: options.fontDir,
  });
  const markUri = loadCanonicalMarkDataUri(options.repoRoot);
  const markBase64 = markUri ? markUri.replace(/^data:image\/png;base64,/, '') : null;

  const payload = {
    spec,
    outPath,
    format: spec.format,
    quality: options.quality ?? 92,
    maxBytes: spec.maxBytes,
    displayFont,
    bodyFont,
    markBase64,
  };

  const stdout = execFileSync(pythonCmd, ['-c', PILLOW_RASTERIZER_PY], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 30_000,
    maxBuffer: 10 * 1024 * 1024,
  });

  const rasterInfo = JSON.parse(stdout.trim());
  const written = fs.readFileSync(outPath);

  if (options.emitSvgPath) {
    const svgOut = path.resolve(options.emitSvgPath);
    fs.mkdirSync(path.dirname(svgOut), { recursive: true });
    fs.writeFileSync(svgOut, svg, 'utf8');
  }

  return {
    spec,
    svg,
    outPath,
    width: rasterInfo.width,
    height: rasterInfo.height,
    format: rasterInfo.format,
    quality: rasterInfo.quality,
    bytes: written.byteLength,
    sha256: crypto.createHash('sha256').update(written).digest('hex'),
  };
}

export function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[++i];
    };
    if (arg === '--preset') opts.preset = next();
    else if (arg === '--theme') opts.theme = next();
    else if (arg === '--format') opts.format = next();
    else if (arg === '--out' || arg === '-o') opts.outPath = next();
    else if (arg === '--svg-out') opts.emitSvgPath = next();
    else if (arg === '--title') opts.title = next();
    else if (arg === '--subtitle') opts.subtitle = next();
    else if (arg === '--tagline') opts.tagline = next();
    else if (arg === '--brand') opts.brand = next();
    else if (arg === '--cta') opts.cta = next();
    else if (arg === '--build-tag') opts.buildTag = next();
    else if (arg === '--background') opts.backgroundPath = next();
    else if (arg === '--width') opts.width = Number(next());
    else if (arg === '--height') opts.height = Number(next());
    else if (arg === '--seed') opts.seed = Number(next());
    else if (arg === '--quality') opts.quality = Number(next());
    else if (arg === '--max-bytes') opts.maxBytes = Number(next());
    else if (arg === '--font-dir') opts.fontDir = next();
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      [
        'Usage: node scripts/generate-og-cards.mjs [options]',
        '  --preset <og|yt|release|map>             Card preset (default: og)',
        '  --theme <castle1-nostalgia|blitz-open|propaint2|airtime>',
        '  --format <svg|png|jpg|webp>              Output format (default: preset default)',
        '  --out <path>                             Output file path',
        '  --svg-out <path>                         Optional companion SVG master output path',
        '  --title <text>                           Primary white headline (default: "DP3:")',
        '  --subtitle <text>                        Neon-green subtitle (default: "REPAINTED")',
        '  --tagline <text>                         Supporting tagline',
        '  --brand <"eR33t Gaming"|"Team eR33t">    Canonical brand label',
        '  --cta <text>                             Footer URL CTA (default: "play.er33t.com")',
        '  --build-tag <text>                       Badge pill label (e.g. "v3.33 · WEEKEND DROP")',
        '  --background <path>                      Optional custom background plate PNG/JPG/WebP',
        '  --width <px> --height <px>               Override dimensions',
        '  --seed <int> --quality <1-100>           Deterministic PRNG seed & JPEG/WebP quality',
      ].join('\n'),
    );
    return;
  }

  if (!opts.outPath) {
    throw new Error('Missing required --out <path> argument (run with --help for usage).');
  }
  if (!opts.format) {
    const ext = path.extname(opts.outPath).toLowerCase().replace(/^\./, '');
    if (ext === 'svg' || ext === 'png' || ext === 'jpg' || ext === 'jpeg' || ext === 'webp') {
      opts.format = ext;
    }
  }

  const result = generateCard(opts);
  console.log(
    JSON.stringify(
      {
        ok: true,
        preset: result.spec.preset,
        theme: result.spec.theme,
        format: result.format,
        width: result.width,
        height: result.height,
        bytes: result.bytes,
        quality: result.quality ?? null,
        outPath: result.outPath,
        sha256: result.sha256,
      },
      null,
      2,
    ),
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
