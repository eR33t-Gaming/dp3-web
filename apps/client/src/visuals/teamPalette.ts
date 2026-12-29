import {
  TeamColor,
  TeamColorsMap,
  TeamId,
  getTeamColor,
  isTeamId,
} from '@dp3/bsp';

export type TeamPaletteMode =
  | 'classic_map'
  | 'forced_high_contrast'
  | 'colorblind_deutan'
  | 'colorblind_tritan';

export type ColorblindKind = 'deutan' | 'tritan';

export const DEFAULT_TEAM_PALETTE_MODE: TeamPaletteMode = 'classic_map';

export const TEAM_PALETTE_MODES: readonly TeamPaletteMode[] = Object.freeze([
  'classic_map',
  'forced_high_contrast',
  'colorblind_deutan',
  'colorblind_tritan',
]);

export interface TeamPaletteMeta {
  id: TeamPaletteMode;
  label: string;
  shortLabel: string;
  description: string;
}

export const TEAM_PALETTE_METADATA: Readonly<Record<TeamPaletteMode, TeamPaletteMeta>> = Object.freeze({
  classic_map: Object.freeze({
    id: 'classic_map',
    label: 'Classic Map Colors',
    shortLabel: 'Classic',
    description: 'Authentic Digital Paintball 2 map-defined team jersey & mask colors.',
  }),
  forced_high_contrast: Object.freeze({
    id: 'forced_high_contrast',
    label: 'High Contrast (Esports)',
    shortLabel: 'High Contrast',
    description: 'Electric cyan teammates vs blazing orange-red, magenta & neon-lime opponents.',
  }),
  colorblind_deutan: Object.freeze({
    id: 'colorblind_deutan',
    label: 'Deuteranopia / Protanopia Safe',
    shortLabel: 'Deutan Safe',
    description: 'Okabe-Ito inspired sky-cyan, vivid amber, cobalt blue & vivid gold tuned for snow & shadow.',
  }),
  colorblind_tritan: Object.freeze({
    id: 'colorblind_tritan',
    label: 'Tritanopia Safe',
    shortLabel: 'Tritan Safe',
    description: 'Turquoise-teal, crimson-coral, deep petrol-teal & warm rose tuned for snow & shadow.',
  }),
});

/** Hard esports fairness cap on visible-only depth-tested Fresnel silhouette rim boost (ZERO wallhack!). */
export const MAX_VISIBILITY_RIM_STRENGTH = 0.35;
/** Default subtle silhouette clarity rim boost when high-contrast rim is toggled ON. */
export const DEFAULT_VISIBILITY_RIM_STRENGTH = 0.24;

/** Canonical bright outdoor snow arena backdrop (`pbcup`/`icecap`) for silhouette contrast audits. */
export const BRIGHT_SNOW_BACKDROP_HEX = 0xe6eef5;
/** Canonical dark indoor bunker shadow backdrop (`midnight2`/`castle1`/`kaos`) for silhouette contrast audits. */
export const DARK_BUNKER_BACKDROP_HEX = 0x1a202c;

export const CLASSIC_TEAM_HEX: Readonly<Record<TeamColor, number>> = Object.freeze({
  red: 0xff3b4d,
  blue: 0x2ea8ff,
  purple: 0xb65cff,
  yellow: 0xf2b705,
});

export const NEUTRAL_DISPLAY_HEX = 0xcbd5e1;

interface PaletteSlotSpec {
  hex: number;
  css: string;
  label: string;
}

const HIGH_CONTRAST_SLOTS: readonly PaletteSlotSpec[] = Object.freeze([
  Object.freeze({ hex: 0x00e5ff, css: '#00e5ff', label: 'Electric Cyan' }),
  Object.freeze({ hex: 0xff4500, css: '#ff4500', label: 'Blazing Orange' }),
  Object.freeze({ hex: 0xff1eb8, css: '#ff1eb8', label: 'Electric Magenta' }),
  Object.freeze({ hex: 0xd8ff1a, css: '#d8ff1a', label: 'Neon Lime' }),
]);

// Verified min pairwise Oklab Delta-E = 0.241 under 100% severe simulated deuteranopia
// AND >= 0.201 vs bright snow (#e6eef5) / >= 2.96 WCAG vs dark bunker (#1a202c)!
const DEUTAN_SAFE_SLOTS: readonly PaletteSlotSpec[] = Object.freeze([
  Object.freeze({ hex: 0x22c8ff, css: '#22c8ff', label: 'Sky Cyan' }),
  Object.freeze({ hex: 0xd95f02, css: '#d95f02', label: 'Vivid Amber' }),
  Object.freeze({ hex: 0x345be8, css: '#345be8', label: 'Cobalt Blue' }),
  Object.freeze({ hex: 0xfcd017, css: '#fcd017', label: 'Vivid Gold' }),
]);

// Verified min pairwise Oklab Delta-E = 0.205 under 100% severe simulated tritanopia
// AND >= 0.207 vs bright snow (#e6eef5) / >= 2.89 WCAG vs dark bunker (#1a202c)!
const TRITAN_SAFE_SLOTS: readonly PaletteSlotSpec[] = Object.freeze([
  Object.freeze({ hex: 0x00d4c8, css: '#00d4c8', label: 'Turquoise Teal' }),
  Object.freeze({ hex: 0xd91e36, css: '#d91e36', label: 'Crimson Coral' }),
  Object.freeze({ hex: 0x007378, css: '#007378', label: 'Deep Petrol Teal' }),
  Object.freeze({ hex: 0xff96ae, css: '#ff96ae', label: 'Warm Rose' }),
]);

const CLASSIC_CSS: Readonly<Record<TeamColor, string>> = Object.freeze({
  red: '#ff3b4d',
  blue: '#2ea8ff',
  purple: '#b65cff',
  yellow: '#f2b705',
});

const NEUTRAL_DISPLAY_CSS = '#cbd5e1';

const CLASSIC_LABELS: Readonly<Record<TeamColor, string>> = Object.freeze({
  red: 'Red',
  blue: 'Blue',
  purple: 'Purple',
  yellow: 'Yellow',
});

export interface ResolvedPlayerDisplayColor {
  hex: number;
  css: string;
  label: string;
  isFriendly: boolean;
  isNeutral: boolean;
  semanticColor: TeamColor | 'neutral';
  rimStrength: number;
}

export function isTeamPaletteMode(value: unknown): value is TeamPaletteMode {
  return (
    value === 'classic_map' ||
    value === 'forced_high_contrast' ||
    value === 'colorblind_deutan' ||
    value === 'colorblind_tritan'
  );
}

export function clampVisibilityRimStrength(strength?: number): number {
  if (strength === undefined || !Number.isFinite(strength)) {
    return DEFAULT_VISIBILITY_RIM_STRENGTH;
  }
  if (strength <= 0) return 0;
  if (strength >= MAX_VISIBILITY_RIM_STRENGTH) return MAX_VISIBILITY_RIM_STRENGTH;
  return strength;
}

export function hexToCss(hex: number): string {
  const masked = (Number.isFinite(hex) ? Math.round(hex) : 0) & 0xffffff;
  return `#${masked.toString(16).padStart(6, '0')}`;
}

function resolveRimStrengthArg(highContrastRim?: boolean | number): number {
  if (highContrastRim === undefined || highContrastRim === false) return 0;
  if (highContrastRim === true) return DEFAULT_VISIBILITY_RIM_STRENGTH;
  return clampVisibilityRimStrength(highContrastRim);
}

const ALL_TEAM_IDS: readonly TeamId[] = Object.freeze([1, 2, 3, 4]);

function resolvePaletteSlotIndex(
  playerTeam: TeamId,
  localTeam: TeamId | 0 | null | undefined,
): number {
  if (isTeamId(localTeam)) {
    if (playerTeam === localTeam) {
      return 0;
    }
    // Deterministically assign enemy teams to slots 1, 2, 3 so all 3 enemy teams stay distinct on 4-team maps
    let enemyRank = 0;
    for (let i = 0; i < ALL_TEAM_IDS.length; i++) {
      const tid = ALL_TEAM_IDS[i];
      if (tid === localTeam) continue;
      if (tid === playerTeam) {
        return 1 + enemyRank;
      }
      enemyRank++;
    }
  }
  return playerTeam - 1;
}

/**
 * Resolves the authoritative client-side visual display color & visible-only Fresnel rim boost
 * for any player given their team, the local player's team, the map's team-color mapping,
 * and the user's selected `TeamPaletteMode` (`classic_map` | `forced_high_contrast` |
 * `colorblind_deutan` | `colorblind_tritan`).
 */
export function resolvePlayerDisplayColor(
  playerTeam: TeamId | 0 | null | undefined,
  localTeam: TeamId | 0 | null | undefined,
  mapColors: TeamColorsMap | undefined,
  mode: TeamPaletteMode = DEFAULT_TEAM_PALETTE_MODE,
  highContrastRim: boolean | number = false,
): ResolvedPlayerDisplayColor {
  if (!isTeamId(playerTeam)) {
    return {
      hex: NEUTRAL_DISPLAY_HEX,
      css: NEUTRAL_DISPLAY_CSS,
      label: 'Neutral',
      isFriendly: false,
      isNeutral: true,
      semanticColor: 'neutral',
      rimStrength: 0,
    };
  }

  const semanticColor = getTeamColor(mapColors, playerTeam);
  const rimStrength = resolveRimStrengthArg(highContrastRim);
  const isFriendly = isTeamId(localTeam) && playerTeam === localTeam;

  if (mode === 'classic_map') {
    const hex = CLASSIC_TEAM_HEX[semanticColor];
    return {
      hex,
      css: CLASSIC_CSS[semanticColor],
      label: CLASSIC_LABELS[semanticColor],
      isFriendly,
      isNeutral: false,
      semanticColor,
      rimStrength,
    };
  }

  const slots =
    mode === 'forced_high_contrast'
      ? HIGH_CONTRAST_SLOTS
      : mode === 'colorblind_deutan'
        ? DEUTAN_SAFE_SLOTS
        : TRITAN_SAFE_SLOTS;

  const slotIndex = resolvePaletteSlotIndex(playerTeam, localTeam);
  const slot = slots[slotIndex % slots.length];
  return {
    hex: slot.hex,
    css: slot.css,
    label: slot.label,
    isFriendly,
    isNeutral: false,
    semanticColor,
    rimStrength,
  };
}

/**
 * Shorthand helper resolving the 24-bit RGB display hex for a team under `mode`.
 */
export function resolveTeamDisplayHex(
  team: TeamId | 0 | null | undefined,
  mapColors: TeamColorsMap | undefined,
  mode: TeamPaletteMode = DEFAULT_TEAM_PALETTE_MODE,
  localTeam?: TeamId | 0 | null,
): number {
  return resolvePlayerDisplayColor(team, localTeam, mapColors, mode, false).hex;
}

// ============================================================================
// PURE PERCEPTUAL CONTRAST, OKLAB DELTA-E & CVD SIMULATION HELPERS
// ============================================================================

function srgbChannelToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function linearChannelToSrgb(c: number): number {
  const clamped = c <= 0 ? 0 : c >= 1 ? 1 : c;
  return clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
}

export function hexToRgbNormalized(hex: number): [number, number, number] {
  const masked = (Number.isFinite(hex) ? Math.round(hex) : 0) & 0xffffff;
  return [
    ((masked >> 16) & 0xff) / 255,
    ((masked >> 8) & 0xff) / 255,
    (masked & 0xff) / 255,
  ];
}

/**
 * WCAG 2.1 relative luminance (`[0, 1]`) for a 24-bit sRGB hex color.
 */
export function srgbToRelativeLuminance(hex: number): number {
  const [sr, sg, sb] = hexToRgbNormalized(hex);
  const r = srgbChannelToLinear(sr);
  const g = srgbChannelToLinear(sg);
  const b = srgbChannelToLinear(sb);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * WCAG 2.1 contrast ratio (`[1, 21]`) between two 24-bit sRGB hex colors.
 */
export function wcagContrastRatio(hexA: number, hexB: number): number {
  const la = srgbToRelativeLuminance(hexA);
  const lb = srgbToRelativeLuminance(hexB);
  const lighter = la >= lb ? la : lb;
  const darker = la >= lb ? lb : la;
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * Björn Ottosson exact sRGB -> Oklab `[L, a, b]` conversion for perceptually uniform color distance.
 */
export function srgbToOklab(hex: number): [number, number, number] {
  const [sr, sg, sb] = hexToRgbNormalized(hex);
  const r = srgbChannelToLinear(sr);
  const g = srgbChannelToLinear(sg);
  const b = srgbChannelToLinear(sb);

  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);

  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

/**
 * Perceptually uniform Euclidean color distance (`ΔE`) in Oklab space (`>= 0.18` = strong esports separation).
 */
export function oklabDeltaE(hexA: number, hexB: number): number {
  const [l1, a1, b1] = srgbToOklab(hexA);
  const [l2, a2, b2] = srgbToOklab(hexB);
  return Math.hypot(l1 - l2, a1 - a2, b1 - b2);
}

// Machado et al. (2009) severity = 1.0 linear-RGB dichromat simulation matrices
const CVD_MATRIX_DEUTAN: readonly (readonly [number, number, number])[] = Object.freeze([
  Object.freeze([0.367322, 0.860646, -0.227968] as const),
  Object.freeze([0.280085, 0.672501, 0.047413] as const),
  Object.freeze([-0.01182, 0.04294, 0.968881] as const),
] as const);

const CVD_MATRIX_TRITAN: readonly (readonly [number, number, number])[] = Object.freeze([
  Object.freeze([1.255528, -0.076749, -0.178779] as const),
  Object.freeze([-0.078411, 0.930809, 0.147602] as const),
  Object.freeze([0.004733, 0.691367, 0.3039] as const),
] as const);

/**
 * Simulates complete deuteranopia (`'deutan'`) or tritanopia (`'tritan'`) perception on a 24-bit sRGB hex
 * color in linear light using Machado et al. (2009) CVD matrices, returning the perceived 24-bit sRGB hex.
 */
export function simulateColorblindRgb(hex: number, kind: ColorblindKind): number {
  const [sr, sg, sb] = hexToRgbNormalized(hex);
  const r = srgbChannelToLinear(sr);
  const g = srgbChannelToLinear(sg);
  const b = srgbChannelToLinear(sb);

  const m = kind === 'deutan' ? CVD_MATRIX_DEUTAN : CVD_MATRIX_TRITAN;
  const lr = m[0][0] * r + m[0][1] * g + m[0][2] * b;
  const lg = m[1][0] * r + m[1][1] * g + m[1][2] * b;
  const lb = m[2][0] * r + m[2][1] * g + m[2][2] * b;

  const or = Math.round(linearChannelToSrgb(lr) * 255);
  const og = Math.round(linearChannelToSrgb(lg) * 255);
  const ob = Math.round(linearChannelToSrgb(lb) * 255);
  return ((or << 16) | (og << 8) | ob) >>> 0;
}

export interface BackdropContrastReport {
  hex: number;
  snowDeltaE: number;
  snowWcag: number;
  bunkerDeltaE: number;
  bunkerWcag: number;
}

/**
 * Evaluates a team display hex against bright snow (`#e6eef5`) and dark bunker shadow (`#1a202c`)
 * backdrops using both perceptually uniform Oklab ΔE and WCAG 2.1 luminance contrast ratio.
 */
export function auditColorAgainstBackdrops(
  hex: number,
  snowHex: number = BRIGHT_SNOW_BACKDROP_HEX,
  bunkerHex: number = DARK_BUNKER_BACKDROP_HEX,
): BackdropContrastReport {
  const cleanHex = (Number.isFinite(hex) ? Math.round(hex) : 0) & 0xffffff;
  return {
    hex: cleanHex,
    snowDeltaE: oklabDeltaE(cleanHex, snowHex),
    snowWcag: wcagContrastRatio(cleanHex, snowHex),
    bunkerDeltaE: oklabDeltaE(cleanHex, bunkerHex),
    bunkerWcag: wcagContrastRatio(cleanHex, bunkerHex),
  };
}
