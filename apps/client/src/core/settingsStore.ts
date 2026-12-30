/**
 * DP3: Repainted — Persistent Browser User Settings Store (`settingsStore.ts`).
 *
 * - Pure, lightweight, 100% Node-testable (accepts optional `StorageLike`, zero WebGPU/DOM coupling).
 * - Generates a fun, unique DP2-themed callsign (e.g. `Baller-418`, `Bunker-209`) for fresh visitors
 *   instead of hardcoding `"Blitz"`, while preserving existing saved `"Blitz"` or custom callsigns.
 */

import {
  GAMMA_MAX,
  GAMMA_MIN,
  UI_SENS_MAX,
  UI_SENS_MIN,
  type StorageLike,
  type ViewmodelHandMode,
} from '../console/cvarRegistry.js';
import type { AnodizedFinishId } from '../render/armory/gunsmithMaterials.js';
import type { QualityPreset } from '../render/engine.js';
import type { FirstPersonVisualStyle } from '../render/models.js';
import type { AtmospherePresetId, WeatherModeId } from '../visuals/atmospherePacks.js';
import type { CameraFeelMode } from '../visuals/cameraJuice.js';
import { DEFAULT_SHOW_FRAMETIME_GRAPH } from '../visuals/displayPacing.js';
import type { ObjectiveHudMode } from '../visuals/objectiveHud.js';
import {
  DEFAULT_TEAM_PALETTE_MODE,
  isTeamPaletteMode,
  type TeamPaletteMode,
} from '../visuals/teamPalette.js';

export { GAMMA_MAX, GAMMA_MIN, UI_SENS_MAX, UI_SENS_MIN, type StorageLike, type ViewmodelHandMode };

export const SETTINGS_KEY = 'dp3_web_settings_v1';
export const MAX_CALLSIGN_LENGTH = 18;

export const DEFAULT_CALLSIGN_PREFIXES: readonly string[] = Object.freeze([
  'Baller',
  'Bunker',
  'Cocker',
  'Snap',
  'Automag',
  'Dorito',
  'Hopper',
  'Splat',
  'Carbine',
  'Stingray',
  'Slide',
  'Ramping',
  'Speedball',
  'Flagrun',
  'Laning',
  'Breakout',
]);

const VALID_ANODIZED_FINISHES = new Set<string>([
  'factory_classic',
  'cobalt_fade',
  'er33t_gold',
  'acid_splash',
  'stealth_carbon',
  'team_kit',
]);

const VALID_ATMOSPHERES = new Set<string>(['default', 'noon', 'dusk', 'night']);
const VALID_WEATHERS = new Set<string>(['off', 'snow', 'rain']);

export interface UserSettings {
  callsign: string;
  sensitivity: number;
  invertMouse: boolean;
  hand: ViewmodelHandMode;
  gamma: number;
  toggleCrouch: boolean;
  fov: number;
  volume: number;
  preset: QualityPreset;
  showGraph: boolean;
  dynamicCrosshair: boolean;
  cameraFeel: CameraFeelMode;
  speedFov: boolean;
  hudWaypoints: ObjectiveHudMode;
  teamPaletteMode: TeamPaletteMode;
  highContrastRim: boolean;
  armoryFinish: AnodizedFinishId;
  weaponStyle: FirstPersonVisualStyle;
  atmosphere: AtmospherePresetId;
  weather: WeatherModeId;
  ambientVolume: number;
  killcam: boolean;
}

export interface LoadSettingsOptions {
  /** Optional custom PRNG in `[0, 1)` for deterministic callsign generation in tests. */
  random?: () => number;
  /** Persist newly generated first-visit defaults immediately so reloads keep the same callsign (default `true`). */
  persistGenerated?: boolean;
}

function clampNum(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function getDefaultStorage(): StorageLike | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    // Restricted iframe / private-mode / headless fallback
  }
  return null;
}

function normalizeHudWaypoints(raw: unknown): ObjectiveHudMode {
  if (typeof raw === 'number') {
    if (raw === 1) return 'minimal';
    if (raw === 2) return 'full';
    return 'off';
  }
  if (typeof raw === 'string') {
    const low = raw.trim().toLowerCase();
    if (low === 'minimal' || low === '1' || low === 'min') return 'minimal';
    if (low === 'full' || low === '2' || low === 'on' || low === 'true') return 'full';
  }
  return 'off';
}

export function normalizeViewmodelHand(raw: unknown): ViewmodelHandMode {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const rounded = Math.round(raw);
    if (rounded <= 0) return 0;
    if (rounded === 1) return 1;
    return 2;
  }
  if (typeof raw === 'string') {
    const low = raw.trim().toLowerCase();
    if (low === '1' || low === 'left') return 1;
    if (low === '2' || low === 'hidden' || low === 'hide' || low === 'center' || low === 'off') {
      return 2;
    }
  }
  return 0;
}

/**
 * Sanitizes a user-supplied callsign to plain printable text (max 18 chars, control chars stripped).
 * Returns `null` when empty after sanitization.
 */
export function sanitizeCallsign(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!cleaned) return null;
  return cleaned.slice(0, MAX_CALLSIGN_LENGTH).trimEnd() || null;
}

/**
 * Generates a fun, unique DP2-themed default callsign (e.g., `Baller-418`, `Bunker-209`)
 * for brand-new visitors with no saved profile. Strictly `<= 18` chars and plain alphanumeric+hyphen.
 */
export function generateDefaultCallsign(random: () => number = Math.random): string {
  const sample = (): number => {
    const r = random();
    if (!Number.isFinite(r)) return 0;
    const frac = r - Math.floor(r);
    return frac < 0 ? 0 : frac >= 1 ? 0.999999 : frac;
  };
  const prefixIdx = Math.min(
    DEFAULT_CALLSIGN_PREFIXES.length - 1,
    Math.floor(sample() * DEFAULT_CALLSIGN_PREFIXES.length),
  );
  const suffix = 100 + Math.floor(sample() * 900);
  return `${DEFAULT_CALLSIGN_PREFIXES[prefixIdx]}-${suffix}`.slice(0, MAX_CALLSIGN_LENGTH);
}

/** Builds a fresh default `UserSettings` object with a newly generated callsign. */
export function createDefaultSettings(random: () => number = Math.random): UserSettings {
  return {
    callsign: generateDefaultCallsign(random),
    sensitivity: 1.0,
    invertMouse: false,
    hand: 0,
    gamma: 1.0,
    toggleCrouch: false,
    fov: 98,
    volume: 0.85,
    preset: 'esports',
    showGraph: DEFAULT_SHOW_FRAMETIME_GRAPH,
    dynamicCrosshair: false,
    cameraFeel: 'esports_full',
    speedFov: true,
    hudWaypoints: 'off',
    teamPaletteMode: DEFAULT_TEAM_PALETTE_MODE,
    highContrastRim: false,
    armoryFinish: 'factory_classic',
    weaponStyle: 'hero_sota',
    atmosphere: 'default',
    weather: 'off',
    ambientVolume: 0.35,
    killcam: true,
  };
}

/**
 * Loads and validates persistent `UserSettings` from `dp3_web_settings_v1`.
 *
 * - Brand-new visitors (no saved settings) receive a unique randomized callsign via
 *   `generateDefaultCallsign()`, persisted once so reloads keep their identity.
 * - Returning visitors with an existing saved `"Blitz"` or custom callsign keep it unchanged.
 */
export function loadSettings(
  storage?: StorageLike | null,
  options?: LoadSettingsOptions,
): UserSettings {
  const rand = options?.random ?? Math.random;
  const persistGenerated = options?.persistGenerated !== false;
  const defaults = createDefaultSettings(rand);
  const store = storage === undefined ? getDefaultStorage() : storage;

  if (!store) {
    return defaults;
  }

  let raw: string | null = null;
  try {
    raw = store.getItem(SETTINGS_KEY);
  } catch {
    return defaults;
  }

  if (!raw) {
    if (persistGenerated) {
      saveSettings(defaults, store);
    }
    return defaults;
  }

  try {
    const parsed = JSON.parse(raw) as Partial<UserSettings> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      if (persistGenerated) {
        saveSettings(defaults, store);
      }
      return defaults;
    }

    const preset: QualityPreset =
      parsed.preset === 'ultra' || parsed.preset === 'raw' || parsed.preset === 'esports'
        ? parsed.preset
        : 'esports';
    const cameraFeel: CameraFeelMode =
      parsed.cameraFeel === 'pure_q2' ||
      parsed.cameraFeel === 'subtle' ||
      parsed.cameraFeel === 'esports_full'
        ? parsed.cameraFeel
        : 'esports_full';
    const weaponStyle: FirstPersonVisualStyle =
      parsed.weaponStyle === 'classic_md3' || parsed.weaponStyle === 'hero_sota'
        ? parsed.weaponStyle
        : 'hero_sota';
    const armoryFinish: AnodizedFinishId =
      typeof parsed.armoryFinish === 'string' && VALID_ANODIZED_FINISHES.has(parsed.armoryFinish)
        ? (parsed.armoryFinish as AnodizedFinishId)
        : defaults.armoryFinish;
    const atmosphere: AtmospherePresetId =
      typeof parsed.atmosphere === 'string' && VALID_ATMOSPHERES.has(parsed.atmosphere)
        ? (parsed.atmosphere as AtmospherePresetId)
        : defaults.atmosphere;
    const weather: WeatherModeId =
      typeof parsed.weather === 'string' && VALID_WEATHERS.has(parsed.weather)
        ? (parsed.weather as WeatherModeId)
        : defaults.weather;

    const savedCallsign = sanitizeCallsign(parsed.callsign);

    return {
      callsign: savedCallsign ?? defaults.callsign,
      sensitivity:
        typeof parsed.sensitivity === 'number' && Number.isFinite(parsed.sensitivity)
          ? clampNum(parsed.sensitivity, UI_SENS_MIN, UI_SENS_MAX)
          : defaults.sensitivity,
      invertMouse:
        typeof parsed.invertMouse === 'boolean' ? parsed.invertMouse : defaults.invertMouse,
      hand:
        parsed.hand !== undefined ? normalizeViewmodelHand(parsed.hand) : defaults.hand,
      gamma:
        typeof parsed.gamma === 'number' && Number.isFinite(parsed.gamma)
          ? clampNum(parsed.gamma, GAMMA_MIN, GAMMA_MAX)
          : defaults.gamma,
      toggleCrouch:
        typeof parsed.toggleCrouch === 'boolean' ? parsed.toggleCrouch : defaults.toggleCrouch,
      fov:
        typeof parsed.fov === 'number' && Number.isFinite(parsed.fov)
          ? clampNum(Math.round(parsed.fov), 75, 125)
          : defaults.fov,
      volume:
        typeof parsed.volume === 'number' && Number.isFinite(parsed.volume)
          ? clampNum(parsed.volume, 0, 1)
          : defaults.volume,
      preset,
      showGraph: typeof parsed.showGraph === 'boolean' ? parsed.showGraph : defaults.showGraph,
      dynamicCrosshair:
        typeof parsed.dynamicCrosshair === 'boolean'
          ? parsed.dynamicCrosshair
          : defaults.dynamicCrosshair,
      cameraFeel,
      speedFov: typeof parsed.speedFov === 'boolean' ? parsed.speedFov : defaults.speedFov,
      hudWaypoints:
        parsed.hudWaypoints !== undefined
          ? normalizeHudWaypoints(parsed.hudWaypoints)
          : defaults.hudWaypoints,
      teamPaletteMode: isTeamPaletteMode(parsed.teamPaletteMode)
        ? parsed.teamPaletteMode
        : defaults.teamPaletteMode,
      highContrastRim:
        typeof parsed.highContrastRim === 'boolean'
          ? parsed.highContrastRim
          : defaults.highContrastRim,
      armoryFinish,
      weaponStyle,
      atmosphere,
      weather,
      ambientVolume:
        typeof parsed.ambientVolume === 'number' && Number.isFinite(parsed.ambientVolume)
          ? clampNum(parsed.ambientVolume, 0, 1)
          : defaults.ambientVolume,
      killcam: typeof parsed.killcam === 'boolean' ? parsed.killcam : defaults.killcam,
    };
  } catch {
    if (persistGenerated) {
      saveSettings(defaults, store);
    }
    return defaults;
  }
}

/** Persists `UserSettings` safely to `localStorage` or an injected `StorageLike`. */
export function saveSettings(settings: UserSettings, storage?: StorageLike | null): boolean {
  const store = storage === undefined ? getDefaultStorage() : storage;
  if (!store) return false;
  try {
    store.setItem(SETTINGS_KEY, JSON.stringify(settings));
    return true;
  } catch {
    return false;
  }
}
