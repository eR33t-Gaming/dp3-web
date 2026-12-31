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
export const PROFILE_KEY = 'dp3_web_profile_v1';
export const MAX_CALLSIGN_LENGTH = 18;
export const MAX_CLAN_TAG_LENGTH = 6;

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
  /** Optional low-friction DP2 clan tag (e.g. `eR33t` -> `[eR33t]Callsign`); empty string when unset. */
  clanTag: string;
  sensitivity: number;
  invertMouse: boolean;
  hand: ViewmodelHandMode;
  gamma: number;
  toggleCrouch: boolean;
  fov: number;
  volume: number;
  voiceMode: 'ptt' | 'listen' | 'off';
  voiceVolume: number;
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

export interface GuestProfile {
  readonly callsign: string;
  readonly clanTag: string;
  /** Combined display handle ready for instant guest join (`[TAG]Callsign` or `Callsign`, <= 18 chars). */
  readonly displayName: string;
}

export interface ParsedTaggedCallsign {
  readonly clanTag: string;
  readonly callsign: string;
}

export type SettingsChangeListener = (settings: Readonly<UserSettings>) => void;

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
 * Sanitizes an optional DP2 clan tag (strips `[` / `]`, whitespace, and control chars;
 * keeps up to 6 printable tag characters `[A-Za-z0-9._-]`). Returns `''` when unset/empty.
 */
export function sanitizeClanTag(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const stripped = raw
    .replace(/[\u0000-\u001f\u007f\[\]]/g, '')
    .replace(/[^A-Za-z0-9._-]/g, '')
    .trim();
  return stripped.slice(0, MAX_CLAN_TAG_LENGTH);
}

/**
 * Splits a classic DP2 tagged handle (e.g. `[eR33t]DirtyTaco` or `[dOp] Blitz`) into its
 * sanitized `clanTag` and base `callsign`. Untagged names return `clanTag: ''`.
 */
export function parseTaggedCallsign(raw: unknown): ParsedTaggedCallsign {
  const safe = sanitizeCallsign(raw);
  if (!safe) {
    return { clanTag: '', callsign: '' };
  }
  const match = /^\[([^\]]{1,12})\]\s*(.*)$/.exec(safe);
  if (!match) {
    return { clanTag: '', callsign: safe };
  }
  const clanTag = sanitizeClanTag(match[1]);
  const remainder = sanitizeCallsign(match[2]) ?? '';
  if (!clanTag || !remainder) {
    return { clanTag: '', callsign: safe };
  }
  return { clanTag, callsign: remainder };
}

/**
 * Formats a guest player's display handle for zero-login `Play Now` joins.
 * When `clanTag` is non-empty, prefixes `[TAG]` cleanly (avoiding duplicate prefixes and
 * strictly capping total output at `MAX_CALLSIGN_LENGTH = 18` chars).
 */
export function formatDisplayCallsign(callsign: string, clanTag?: string | null): string {
  const cleanName = sanitizeCallsign(callsign) ?? 'Baller';
  const cleanTag = sanitizeClanTag(clanTag);
  if (!cleanTag) {
    return cleanName;
  }
  const prefix = `[${cleanTag}]`;
  if (cleanName.toLowerCase().startsWith(prefix.toLowerCase())) {
    return cleanName.slice(0, MAX_CALLSIGN_LENGTH).trimEnd();
  }
  const parsed = parseTaggedCallsign(cleanName);
  const baseName = parsed.clanTag && parsed.callsign ? parsed.callsign : cleanName;
  const maxBaseLen = Math.max(1, MAX_CALLSIGN_LENGTH - prefix.length);
  return `${prefix}${baseName.slice(0, maxBaseLen).trimEnd()}`;
}

/** Builds a clean `GuestProfile` snapshot from `UserSettings`. */
export function extractGuestProfile(settings: Pick<UserSettings, 'callsign' | 'clanTag'>): GuestProfile {
  const callsign = sanitizeCallsign(settings.callsign) ?? 'Baller';
  const clanTag = sanitizeClanTag(settings.clanTag);
  return {
    callsign,
    clanTag,
    displayName: formatDisplayCallsign(callsign, clanTag),
  };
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
    clanTag: '',
    sensitivity: 1.0,
    invertMouse: false,
    hand: 0,
    gamma: 1.0,
    toggleCrouch: false,
    fov: 98,
    volume: 0.85,
    voiceMode: 'ptt',
    voiceVolume: 1,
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
    const savedClanTag = sanitizeClanTag(parsed.clanTag);

    // Optional migration / fallback from standalone lightweight profile key if clanTag wasn't saved yet
    let resolvedCallsign = savedCallsign ?? defaults.callsign;
    let resolvedClanTag = savedClanTag;
    if (!savedClanTag) {
      try {
        const rawProfile = store.getItem(PROFILE_KEY);
        if (rawProfile) {
          const parsedProfile = JSON.parse(rawProfile) as Partial<GuestProfile> | null;
          if (parsedProfile && typeof parsedProfile === 'object') {
            resolvedClanTag = sanitizeClanTag(parsedProfile.clanTag);
            if (!savedCallsign) {
              const pName = sanitizeCallsign(parsedProfile.callsign);
              if (pName) resolvedCallsign = pName;
            }
          }
        }
      } catch {
        // Ignore corrupt profile key
      }
    }

    return {
      callsign: resolvedCallsign,
      clanTag: resolvedClanTag,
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
      voiceMode: parsed.voiceMode === 'listen' || parsed.voiceMode === 'off' ? parsed.voiceMode : defaults.voiceMode,
      voiceVolume:
        typeof parsed.voiceVolume === 'number' && Number.isFinite(parsed.voiceVolume)
          ? clampNum(parsed.voiceVolume, 0, 1)
          : defaults.voiceVolume,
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
export function saveSettings(
  settings: Omit<UserSettings, 'clanTag'> & { clanTag?: string },
  storage?: StorageLike | null,
): boolean {
  const store = storage === undefined ? getDefaultStorage() : storage;
  if (!store) return false;
  const normalizedTag = sanitizeClanTag(settings.clanTag);
  const normalizedCallsign = sanitizeCallsign(settings.callsign) ?? settings.callsign;
  const payload: UserSettings = {
    ...settings,
    callsign: normalizedCallsign,
    clanTag: normalizedTag,
  };
  try {
    store.setItem(SETTINGS_KEY, JSON.stringify(payload));
    store.setItem(
      PROFILE_KEY,
      JSON.stringify({
        callsign: payload.callsign,
        clanTag: payload.clanTag,
      }),
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Stateful, zero-friction persistent guest settings & `[TAG]` profile store for Phase 2 `main.ts`.
 * Preserves instant 1-click guest `Play Now` while centralizing validation, persistence, and
 * reactive subscriber notifications (100% pure and Node-testable via injected `StorageLike`).
 */
export class SettingsStore {
  private readonly storage: StorageLike | null | undefined;
  private readonly random: () => number;
  private readonly listeners = new Set<SettingsChangeListener>();
  private current: UserSettings;

  constructor(storage?: StorageLike | null, options?: LoadSettingsOptions) {
    this.storage = storage;
    this.random = options?.random ?? Math.random;
    this.current = loadSettings(storage, options);
  }

  /** Returns the current validated `UserSettings` snapshot. */
  get(): Readonly<UserSettings> {
    return this.current;
  }

  /** Returns the current guest identity profile (`callsign`, `clanTag`, and formatted `displayName`). */
  getProfile(): GuestProfile {
    return extractGuestProfile(this.current);
  }

  /** Returns the formatted guest display name (`[TAG]Callsign` or `Callsign`, <= 18 chars). */
  getDisplayName(): string {
    return formatDisplayCallsign(this.current.callsign, this.current.clanTag);
  }

  /**
   * Updates callsign (or splits an inline `[TAG]Name` entry when `extractInlineTag` is true)
   * and persists immediately. Returns the resolved display name.
   */
  setCallsign(raw: string, extractInlineTag = false): string {
    if (extractInlineTag) {
      const parsed = parseTaggedCallsign(raw);
      const nextName = parsed.callsign || this.current.callsign;
      const nextTag = parsed.clanTag || this.current.clanTag;
      this.patch({ callsign: nextName, clanTag: nextTag });
    } else {
      const nextName = sanitizeCallsign(raw);
      if (nextName) {
        this.patch({ callsign: nextName });
      }
    }
    return this.getDisplayName();
  }

  /** Updates the optional `[TAG]` clan tag (empty string clears it) and persists immediately. */
  setClanTag(raw: string): string {
    const clean = sanitizeClanTag(raw);
    this.patch({ clanTag: clean });
    return clean;
  }

  /** Applies a validated partial settings update, persists it, and notifies subscribers on change. */
  patch(partial: Partial<UserSettings>): Readonly<UserSettings> {
    const next: UserSettings = { ...this.current };
    let changed = false;

    if (partial.callsign !== undefined) {
      const clean = sanitizeCallsign(partial.callsign);
      if (clean && clean !== next.callsign) {
        next.callsign = clean;
        changed = true;
      }
    }
    if (partial.clanTag !== undefined) {
      const cleanTag = sanitizeClanTag(partial.clanTag);
      if (cleanTag !== next.clanTag) {
        next.clanTag = cleanTag;
        changed = true;
      }
    }
    if (typeof partial.sensitivity === 'number' && Number.isFinite(partial.sensitivity)) {
      const v = clampNum(partial.sensitivity, UI_SENS_MIN, UI_SENS_MAX);
      if (v !== next.sensitivity) {
        next.sensitivity = v;
        changed = true;
      }
    }
    if (typeof partial.invertMouse === 'boolean' && partial.invertMouse !== next.invertMouse) {
      next.invertMouse = partial.invertMouse;
      changed = true;
    }
    if (partial.hand !== undefined) {
      const v = normalizeViewmodelHand(partial.hand);
      if (v !== next.hand) {
        next.hand = v;
        changed = true;
      }
    }
    if (typeof partial.gamma === 'number' && Number.isFinite(partial.gamma)) {
      const v = clampNum(partial.gamma, GAMMA_MIN, GAMMA_MAX);
      if (v !== next.gamma) {
        next.gamma = v;
        changed = true;
      }
    }
    if (typeof partial.toggleCrouch === 'boolean' && partial.toggleCrouch !== next.toggleCrouch) {
      next.toggleCrouch = partial.toggleCrouch;
      changed = true;
    }
    if (typeof partial.fov === 'number' && Number.isFinite(partial.fov)) {
      const v = clampNum(Math.round(partial.fov), 75, 125);
      if (v !== next.fov) {
        next.fov = v;
        changed = true;
      }
    }
    if (typeof partial.volume === 'number' && Number.isFinite(partial.volume)) {
      const v = clampNum(partial.volume, 0, 1);
      if (v !== next.volume) {
        next.volume = v;
        changed = true;
      }
    }
    if ((partial.voiceMode === 'ptt' || partial.voiceMode === 'listen' || partial.voiceMode === 'off') &&
        partial.voiceMode !== next.voiceMode) {
      next.voiceMode = partial.voiceMode;
      changed = true;
    }
    if (typeof partial.voiceVolume === 'number' && Number.isFinite(partial.voiceVolume)) {
      const v = clampNum(partial.voiceVolume, 0, 1);
      if (v !== next.voiceVolume) {
        next.voiceVolume = v;
        changed = true;
      }
    }
    if (partial.preset === 'raw' || partial.preset === 'esports' || partial.preset === 'ultra') {
      if (partial.preset !== next.preset) {
        next.preset = partial.preset;
        changed = true;
      }
    }
    if (typeof partial.showGraph === 'boolean' && partial.showGraph !== next.showGraph) {
      next.showGraph = partial.showGraph;
      changed = true;
    }
    if (typeof partial.dynamicCrosshair === 'boolean' && partial.dynamicCrosshair !== next.dynamicCrosshair) {
      next.dynamicCrosshair = partial.dynamicCrosshair;
      changed = true;
    }
    if (
      partial.cameraFeel === 'pure_q2' ||
      partial.cameraFeel === 'subtle' ||
      partial.cameraFeel === 'esports_full'
    ) {
      if (partial.cameraFeel !== next.cameraFeel) {
        next.cameraFeel = partial.cameraFeel;
        changed = true;
      }
    }
    if (typeof partial.speedFov === 'boolean' && partial.speedFov !== next.speedFov) {
      next.speedFov = partial.speedFov;
      changed = true;
    }
    if (partial.hudWaypoints !== undefined) {
      const v = normalizeHudWaypoints(partial.hudWaypoints);
      if (v !== next.hudWaypoints) {
        next.hudWaypoints = v;
        changed = true;
      }
    }
    if (partial.teamPaletteMode !== undefined && isTeamPaletteMode(partial.teamPaletteMode)) {
      if (partial.teamPaletteMode !== next.teamPaletteMode) {
        next.teamPaletteMode = partial.teamPaletteMode;
        changed = true;
      }
    }
    if (typeof partial.highContrastRim === 'boolean' && partial.highContrastRim !== next.highContrastRim) {
      next.highContrastRim = partial.highContrastRim;
      changed = true;
    }
    if (typeof partial.armoryFinish === 'string' && VALID_ANODIZED_FINISHES.has(partial.armoryFinish)) {
      if (partial.armoryFinish !== next.armoryFinish) {
        next.armoryFinish = partial.armoryFinish;
        changed = true;
      }
    }
    if (partial.weaponStyle === 'classic_md3' || partial.weaponStyle === 'hero_sota') {
      if (partial.weaponStyle !== next.weaponStyle) {
        next.weaponStyle = partial.weaponStyle;
        changed = true;
      }
    }
    if (typeof partial.atmosphere === 'string' && VALID_ATMOSPHERES.has(partial.atmosphere)) {
      if (partial.atmosphere !== next.atmosphere) {
        next.atmosphere = partial.atmosphere;
        changed = true;
      }
    }
    if (typeof partial.weather === 'string' && VALID_WEATHERS.has(partial.weather)) {
      if (partial.weather !== next.weather) {
        next.weather = partial.weather;
        changed = true;
      }
    }
    if (typeof partial.ambientVolume === 'number' && Number.isFinite(partial.ambientVolume)) {
      const v = clampNum(partial.ambientVolume, 0, 1);
      if (v !== next.ambientVolume) {
        next.ambientVolume = v;
        changed = true;
      }
    }
    if (typeof partial.killcam === 'boolean' && partial.killcam !== next.killcam) {
      next.killcam = partial.killcam;
      changed = true;
    }

    if (changed) {
      this.current = next;
      saveSettings(this.current, this.storage);
      for (const listener of this.listeners) {
        listener(this.current);
      }
    }
    return this.current;
  }

  /** Resets settings back to clean defaults while optionally preserving the guest's callsign & clan tag. */
  resetToDefaults(preserveIdentity = true): Readonly<UserSettings> {
    const fresh = createDefaultSettings(this.random);
    if (preserveIdentity) {
      fresh.callsign = this.current.callsign;
      fresh.clanTag = this.current.clanTag;
    }
    this.current = fresh;
    saveSettings(this.current, this.storage);
    for (const listener of this.listeners) {
      listener(this.current);
    }
    return this.current;
  }

  /** Subscribes to settings changes; returns an unsubscribe callback. */
  subscribe(listener: SettingsChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}
