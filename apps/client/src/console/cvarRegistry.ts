export type CvarType = 'number' | 'boolean' | 'string' | 'enum' | 'color';

export type CvarValue = number | boolean | string;

export interface CvarDef {
  name: string;
  type: CvarType;
  defaultValue: CvarValue;
  description: string;
  min?: number;
  max?: number;
  integer?: boolean;
  values?: readonly string[];
  aliases?: Readonly<Record<string, string>>;
  maxLen?: number;
  allowEmpty?: boolean;
  archive?: boolean;
}

export interface CvarEntry {
  readonly name: string;
  readonly type: CvarType;
  readonly defaultValue: CvarValue;
  readonly description: string;
  readonly def: Readonly<CvarDef>;
  value: CvarValue;
  archived: boolean;
}

export interface CvarSetResult {
  ok: boolean;
  name: string;
  value?: CvarValue;
  previousValue?: CvarValue;
  changed: boolean;
  clamped: boolean;
  archived: boolean;
  error?: string;
}

export type CvarChangeListener = (
  name: string,
  nextValue: CvarValue,
  previousValue: CvarValue,
  entry: CvarEntry,
) => void;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface CvarSetOptions {
  archive?: boolean;
  silent?: boolean;
}

export const CVAR_STORAGE_KEY = 'dp3_q2_cvars_v1';

/** UI mouse sensitivity slider bounds (console `sensitivity` allows 0.1–10.0). */
export const UI_SENS_MIN = 0.1;
export const UI_SENS_MAX = 8.0;

/** The selected hand controls the viewmodel and the marker's launch position. */
export type ViewmodelHandMode = 0 | 1 | 2;

export const VIEWMODEL_HAND_LABELS: Readonly<Record<ViewmodelHandMode, string>> = Object.freeze({
  0: 'Right',
  1: 'Left',
  2: 'Center (hidden)',
});

export const GAMMA_MIN = 0.75;
export const GAMMA_MAX = 1.45;

export const DEFAULT_CVAR_DEFS: readonly CvarDef[] = Object.freeze([
  // Camera & Input
  {
    name: 'fov',
    type: 'number',
    defaultValue: 98,
    min: 75,
    max: 125,
    description: 'First-person horizontal/vertical field of view in degrees (75-125).',
  },
  {
    name: 'sensitivity',
    type: 'number',
    defaultValue: 1.0,
    min: 0.1,
    max: 10.0,
    description: 'Mouse look sensitivity multiplier (0.1-10.0; UI slider 0.10-8.00).',
  },
  {
    name: 'm_invert',
    type: 'boolean',
    defaultValue: false,
    archive: true,
    description: 'Invert vertical (Y-axis) mouse look (1/0).',
  },
  {
    name: 'm_pitch',
    type: 'number',
    defaultValue: 0.022,
    min: -0.25,
    max: 0.25,
    archive: true,
    description: 'Classic Quake 2 vertical mouse pitch scale (negative inverts Y-axis, e.g. -0.022).',
  },
  {
    name: 'hand',
    type: 'number',
    defaultValue: 0,
    min: 0,
    max: 2,
    integer: true,
    archive: true,
    description: 'Fire from the right (0), left (1) or center with the marker hidden (2).',
  },
  {
    name: 'cl_toggle_crouch',
    type: 'boolean',
    defaultValue: false,
    archive: true,
    description: 'Toggle crouch/slide instead of holding crouch key (1/0).',
  },
  {
    name: 'name',
    type: 'string',
    defaultValue: 'Blitz',
    maxLen: 18,
    allowEmpty: false,
    description: 'Player display handle shown in scoreboard and killfeed (1-18 chars).',
  },
  {
    name: 'cl_showfps',
    type: 'boolean',
    defaultValue: true,
    description: 'Show top-left WebGPU FPS, frame-time, and draw-call telemetry chip.',
  },
  {
    name: 'cl_playtest_hud',
    type: 'boolean',
    defaultValue: false,
    archive: true,
    description: 'Show compact Q2 coordinates, speed, and physics state strip for playtest video QA (1/0).',
  },

  // Crosshair Customizer
  {
    name: 'cl_crosshair_style',
    type: 'number',
    defaultValue: 2,
    min: 0,
    max: 5,
    integer: true,
    description: 'Crosshair preset: 0=Off, 1=Dot, 2=4-Arm Cross, 3=T-Cross, 4=Circle+Dot, 5=Chevron.',
  },
  {
    name: 'cl_crosshair_color',
    type: 'color',
    defaultValue: '#39ff88',
    description: 'Crosshair hex color (#rrggbb).',
  },
  {
    name: 'cl_crosshair_size',
    type: 'number',
    defaultValue: 8,
    min: 2,
    max: 28,
    description: 'Crosshair arm length or radius in CSS pixels (2-28).',
  },
  {
    name: 'cl_crosshair_gap',
    type: 'number',
    defaultValue: 4,
    min: 0,
    max: 20,
    description: 'Center opening gap in CSS pixels (0-20).',
  },
  {
    name: 'cl_crosshair_thickness',
    type: 'number',
    defaultValue: 2,
    min: 1,
    max: 6,
    description: 'Crosshair stroke thickness in CSS pixels (1-6).',
  },
  {
    name: 'cl_crosshair_dot',
    type: 'boolean',
    defaultValue: true,
    description: 'Draw a crisp center aim dot inside the crosshair.',
  },
  {
    name: 'cl_crosshair_outline',
    type: 'boolean',
    defaultValue: true,
    description: 'Draw a dark contrast outline around crosshair strokes for snow/shadow readability.',
  },

  // Camera Feel & Speed FOV
  {
    name: 'cl_camera_feel',
    type: 'enum',
    defaultValue: 'esports_full',
    values: ['esports_full', 'subtle', 'pure_q2'] as const,
    description: 'Camera/viewmodel juice preset (esports_full | subtle | pure_q2).',
  },
  {
    name: 'cl_speed_fov',
    type: 'boolean',
    defaultValue: true,
    description: 'Enable additive Speed-FOV boost above 350 u/s strafe-jump speeds.',
  },
  {
    name: 'hud_waypoints',
    type: 'enum',
    defaultValue: 'off',
    values: ['off', 'minimal', 'full'] as const,
    aliases: Object.freeze({ '0': 'off', '1': 'minimal', '2': 'full' }),
    description: 'Floating 3D objective flag overlays (off | minimal | full; aliases 0 | 1 | 2).',
  },
  {
    name: 'cl_killcam',
    type: 'boolean',
    defaultValue: true,
    archive: true,
    description: 'Show 3-second Instant Killcam replay banner on elimination (1/0).',
  },

  // Renderer & Audio
  {
    name: 'r_preset',
    type: 'enum',
    defaultValue: 'esports',
    values: ['raw', 'esports', 'ultra'] as const,
    description: 'WebGPU quality preset (raw | esports | ultra).',
  },
  {
    name: 'r_gtao',
    type: 'boolean',
    defaultValue: false,
    description: 'Enable half-res Ground-Truth Ambient Occlusion in ULTRA preset.',
  },
  {
    name: 'r_gamma',
    type: 'number',
    defaultValue: 1.0,
    min: GAMMA_MIN,
    max: GAMMA_MAX,
    archive: true,
    description: 'Display brightness/exposure multiplier for dark maps on dim monitors (0.75-1.45).',
  },
  {
    name: 'r_atmosphere',
    type: 'enum',
    defaultValue: 'default',
    values: ['default', 'noon', 'dusk', 'night'] as const,
    archive: true,
    description: 'Opt-in time-of-day look pack override (default | noon | dusk | night).',
  },
  {
    name: 'r_weather',
    type: 'enum',
    defaultValue: 'off',
    values: ['off', 'snow', 'rain'] as const,
    archive: true,
    description: 'Opt-in atmospheric weather particles (off | snow | rain).',
  },
  {
    name: 's_volume',
    type: 'number',
    defaultValue: 0.85,
    min: 0,
    max: 1.5,
    description: 'Master Web Audio output gain (0.0-1.5).',
  },
  {
    name: 's_ambient_volume',
    type: 'number',
    defaultValue: 0.35,
    min: 0,
    max: 1,
    archive: true,
    description: 'Authentic map ambient soundscape (target_speaker) volume (0.0-1.0).',
  },

  // Authoritative Server / Room Rule Presets
  {
    name: 'sv_lagcomp_mode',
    type: 'enum',
    defaultValue: 'off',
    values: ['off', 'forward', 'rewind'] as const,
    description: 'Server lag compensation mode (off | forward | rewind).',
  },
  {
    name: 'sv_physics_preset',
    type: 'enum',
    defaultValue: 'q2_plus_arena',
    values: ['q2_plus_arena', 'dp2_b48', 'pure_q2'] as const,
    description: 'Movement physics preset (q2_plus_arena | dp2_b48 | pure_q2).',
  },
  {
    name: 'sv_ruleset',
    type: 'enum',
    defaultValue: 'classic_dp2_golden',
    values: ['classic_dp2_golden', 'q2_un_nerfed', 'dp2_b48_museum'] as const,
    description: 'Ballistics and gameplay ruleset (classic_dp2_golden | q2_un_nerfed | dp2_b48_museum).',
  },

  // Drop-Down Console UI
  {
    name: 'con_alpha',
    type: 'number',
    defaultValue: 0.9,
    min: 0.4,
    max: 1.0,
    description: 'Drop-down console backdrop opacity (0.4-1.0).',
  },
  {
    name: 'con_height',
    type: 'number',
    defaultValue: 0.42,
    min: 0.25,
    max: 0.75,
    description: 'Drop-down console viewport height fraction (0.25-0.75).',
  },
]);

interface InternalEntry {
  def: Readonly<CvarDef>;
  value: CvarValue;
  archived: boolean;
}

interface ListenerRecord {
  pattern: string;
  isGlobal: boolean;
  prefix: string | null;
  cb: CvarChangeListener;
}

interface ValidationResult {
  ok: boolean;
  value?: CvarValue;
  clamped: boolean;
  error?: string;
}

const HEX_COLOR_6_RE = /^#[0-9a-f]{6}$/i;
const HEX_COLOR_3_RE = /^#[0-9a-f]{3}$/i;

function normalizeKey(name: string): string {
  return name.trim().toLowerCase();
}

function getDefaultBrowserStorage(): StorageLike | null {
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    // Restricted iframe / SSR / private-mode fallback
  }
  return null;
}

function validateAndCoerce(def: CvarDef, rawValue: unknown): ValidationResult {
  if (rawValue === null || rawValue === undefined) {
    return { ok: false, clamped: false, error: `Missing value for "${def.name}".` };
  }

  switch (def.type) {
    case 'number': {
      let num: number;
      if (typeof rawValue === 'number') {
        num = rawValue;
      } else if (typeof rawValue === 'string') {
        const trimmed = rawValue.trim();
        if (trimmed.length === 0) {
          return { ok: false, clamped: false, error: `Expected a number for "${def.name}".` };
        }
        num = Number(trimmed);
      } else {
        return { ok: false, clamped: false, error: `Expected a number for "${def.name}".` };
      }

      if (!Number.isFinite(num)) {
        return {
          ok: false,
          clamped: false,
          error: `Invalid number "${String(rawValue)}" for "${def.name}".`,
        };
      }

      let clamped = false;
      if (def.integer) {
        const rounded = Math.round(num);
        if (rounded !== num) clamped = true;
        num = rounded;
      }
      if (def.min !== undefined && num < def.min) {
        num = def.min;
        clamped = true;
      }
      if (def.max !== undefined && num > def.max) {
        num = def.max;
        clamped = true;
      }
      if (Object.is(num, -0)) num = 0;

      return { ok: true, value: num, clamped };
    }

    case 'boolean': {
      if (typeof rawValue === 'boolean') {
        return { ok: true, value: rawValue, clamped: false };
      }
      if (typeof rawValue === 'number' && Number.isFinite(rawValue)) {
        return { ok: true, value: rawValue !== 0, clamped: false };
      }
      if (typeof rawValue === 'string') {
        const low = rawValue.trim().toLowerCase();
        if (low === '1' || low === 'true' || low === 'on' || low === 'yes') {
          return { ok: true, value: true, clamped: false };
        }
        if (low === '0' || low === 'false' || low === 'off' || low === 'no') {
          return { ok: true, value: false, clamped: false };
        }
      }
      return {
        ok: false,
        clamped: false,
        error: `Invalid boolean "${String(rawValue)}" for "${def.name}" (use 1/0, true/false, on/off).`,
      };
    }

    case 'string': {
      if (typeof rawValue !== 'string' && typeof rawValue !== 'number' && typeof rawValue !== 'boolean') {
        return { ok: false, clamped: false, error: `Expected a string for "${def.name}".` };
      }
      let str = String(rawValue).trim();
      let clamped = false;
      if (def.allowEmpty === false && str.length === 0) {
        return { ok: false, clamped: false, error: `"${def.name}" cannot be empty.` };
      }
      if (def.maxLen !== undefined && str.length > def.maxLen) {
        str = str.slice(0, def.maxLen).trimEnd();
        clamped = true;
        if (def.allowEmpty === false && str.length === 0) {
          return { ok: false, clamped: false, error: `"${def.name}" cannot be empty.` };
        }
      }
      return { ok: true, value: str, clamped };
    }

    case 'enum': {
      const allowed = def.values ?? [];
      if (typeof rawValue !== 'string' && typeof rawValue !== 'number') {
        return {
          ok: false,
          clamped: false,
          error: `Invalid value for "${def.name}". Allowed: ${allowed.join(', ')}.`,
        };
      }
      const rawCandidate = String(rawValue).trim().toLowerCase();
      const candidate = def.aliases?.[rawCandidate] ?? rawCandidate;
      for (let i = 0; i < allowed.length; i++) {
        if (allowed[i].toLowerCase() === candidate) {
          return { ok: true, value: allowed[i], clamped: false };
        }
      }
      return {
        ok: false,
        clamped: false,
        error: `Invalid value "${String(rawValue)}" for "${def.name}". Allowed: ${allowed.join(', ')}.`,
      };
    }

    case 'color': {
      if (typeof rawValue !== 'string') {
        return {
          ok: false,
          clamped: false,
          error: `Invalid color for "${def.name}" (expected #rrggbb).`,
        };
      }
      const trimmed = rawValue.trim();
      if (HEX_COLOR_6_RE.test(trimmed)) {
        return { ok: true, value: trimmed.toLowerCase(), clamped: false };
      }
      if (HEX_COLOR_3_RE.test(trimmed)) {
        const r = trimmed[1].toLowerCase();
        const g = trimmed[2].toLowerCase();
        const b = trimmed[3].toLowerCase();
        return { ok: true, value: `#${r}${r}${g}${g}${b}${b}`, clamped: false };
      }
      return {
        ok: false,
        clamped: false,
        error: `Invalid hex color "${trimmed}" for "${def.name}" (expected #rrggbb).`,
      };
    }
  }
}

function formatCvarForAutoexec(val: CvarValue): string {
  if (typeof val === 'boolean') return val ? '1' : '0';
  if (typeof val === 'number') return String(val);
  const escaped = val.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `"${escaped}"`;
}

function toPublicEntry(internal: InternalEntry): CvarEntry {
  return {
    name: internal.def.name,
    type: internal.def.type,
    defaultValue: internal.def.defaultValue,
    description: internal.def.description,
    def: internal.def,
    value: internal.value,
    archived: internal.archived,
  };
}

/**
 * Quake 2 / DP2-compatible Cvar Registry with case-insensitive lookup, strict
 * range/enum/color validation, `set` (session) vs `seta` (archived) persistence,
 * wildcard change listeners (`*`, `cl_crosshair_*`, or exact name), and `autoexec.cfg` export.
 */
export class CvarRegistry {
  private readonly entries = new Map<string, InternalEntry>();
  private readonly listeners: ListenerRecord[] = [];
  private readonly storage: StorageLike | null;
  private readonly storageKey: string;

  constructor(storage?: StorageLike | null, storageKey = CVAR_STORAGE_KEY) {
    this.storage = storage === undefined ? getDefaultBrowserStorage() : storage;
    this.storageKey = storageKey;
  }

  register(def: CvarDef): void {
    const key = normalizeKey(def.name);
    if (!key) {
      throw new Error('Cvar name cannot be empty.');
    }
    const validatedDefault = validateAndCoerce(def, def.defaultValue);
    if (!validatedDefault.ok || validatedDefault.value === undefined) {
      throw new Error(validatedDefault.error ?? `Invalid default value for cvar "${key}".`);
    }

    const frozenDef: Readonly<CvarDef> = Object.freeze({
      ...def,
      name: key,
      defaultValue: validatedDefault.value,
      values: def.values ? Object.freeze([...def.values]) : undefined,
    });

    const existing = this.entries.get(key);
    if (existing) {
      const revalidated = validateAndCoerce(frozenDef, existing.value);
      existing.def = frozenDef;
      existing.value =
        revalidated.ok && revalidated.value !== undefined
          ? revalidated.value
          : frozenDef.defaultValue;
      if (frozenDef.archive) existing.archived = true;
      return;
    }

    this.entries.set(key, {
      def: frozenDef,
      value: frozenDef.defaultValue,
      archived: Boolean(frozenDef.archive),
    });
  }

  has(name: string): boolean {
    return this.entries.has(normalizeKey(name));
  }

  getDef(name: string): CvarDef | undefined {
    return this.entries.get(normalizeKey(name))?.def;
  }

  get(name: string): CvarValue | undefined {
    return this.entries.get(normalizeKey(name))?.value;
  }

  getNumber(name: string, fallback = 0): number {
    const val = this.get(name);
    if (typeof val === 'number' && Number.isFinite(val)) return val;
    if (typeof val === 'boolean') return val ? 1 : 0;
    if (typeof val === 'string') {
      const parsed = Number(val);
      if (Number.isFinite(parsed)) return parsed;
    }
    return fallback;
  }

  getBoolean(name: string, fallback = false): boolean {
    const val = this.get(name);
    if (typeof val === 'boolean') return val;
    if (typeof val === 'number') return val !== 0;
    if (typeof val === 'string') {
      const low = val.trim().toLowerCase();
      if (low === '1' || low === 'true' || low === 'on' || low === 'yes') return true;
      if (low === '0' || low === 'false' || low === 'off' || low === 'no') return false;
    }
    return fallback;
  }

  getString(name: string, fallback = ''): string {
    const val = this.get(name);
    if (val === undefined) return fallback;
    if (typeof val === 'boolean') return val ? '1' : '0';
    return String(val);
  }

  set(name: string, rawValue: unknown, opts?: CvarSetOptions): CvarSetResult {
    const key = normalizeKey(name);
    const entry = this.entries.get(key);
    if (!entry) {
      return {
        ok: false,
        name: key,
        changed: false,
        clamped: false,
        archived: false,
        error: `Unknown cvar "${key}".`,
      };
    }

    const validated = validateAndCoerce(entry.def, rawValue);
    if (!validated.ok || validated.value === undefined) {
      return {
        ok: false,
        name: key,
        value: entry.value,
        previousValue: entry.value,
        changed: false,
        clamped: false,
        archived: entry.archived,
        error: validated.error,
      };
    }

    const previousValue = entry.value;
    const nextValue = validated.value;
    const changed = !Object.is(previousValue, nextValue);
    const newlyArchived = opts?.archive === true && !entry.archived;

    entry.value = nextValue;
    if (opts?.archive === true) {
      entry.archived = true;
    }

    if (entry.archived && (opts?.archive === true || changed || newlyArchived)) {
      this.saveArchive();
    }

    if (changed && !opts?.silent) {
      this.emitChange(key, nextValue, previousValue, entry);
    }

    return {
      ok: true,
      name: key,
      value: nextValue,
      previousValue,
      changed,
      clamped: validated.clamped,
      archived: entry.archived,
    };
  }

  toggle(name: string, cycleValues?: readonly CvarValue[]): CvarSetResult {
    const key = normalizeKey(name);
    const entry = this.entries.get(key);
    if (!entry) {
      return {
        ok: false,
        name: key,
        changed: false,
        clamped: false,
        archived: false,
        error: `Unknown cvar "${key}".`,
      };
    }

    const { def } = entry;

    if (cycleValues && cycleValues.length > 0) {
      const coercedCycle: CvarValue[] = [];
      for (let i = 0; i < cycleValues.length; i++) {
        const res = validateAndCoerce(def, cycleValues[i]);
        if (!res.ok || res.value === undefined) {
          return {
            ok: false,
            name: key,
            value: entry.value,
            previousValue: entry.value,
            changed: false,
            clamped: false,
            archived: entry.archived,
            error: res.error,
          };
        }
        coercedCycle.push(res.value);
      }

      const curIdx = coercedCycle.findIndex((candidate) =>
        typeof candidate === 'string' && typeof entry.value === 'string'
          ? candidate.toLowerCase() === entry.value.toLowerCase()
          : Object.is(candidate, entry.value),
      );
      const nextVal = coercedCycle[(curIdx + 1) % coercedCycle.length];
      return this.set(key, nextVal);
    }

    if (def.type === 'boolean') {
      return this.set(key, !entry.value);
    }

    if (def.type === 'enum' && def.values && def.values.length > 0) {
      return this.toggle(key, def.values);
    }

    if (def.type === 'number') {
      const curNum = Number(entry.value);
      if (def.integer && def.min !== undefined && def.max !== undefined) {
        const nextInt = curNum >= def.max ? def.min : curNum + 1;
        return this.set(key, nextInt);
      }
      const alt = Number(def.defaultValue) !== 0 ? Number(def.defaultValue) : 1;
      const nextNum = curNum === 0 ? alt : 0;
      return this.set(key, nextNum);
    }

    return {
      ok: false,
      name: key,
      value: entry.value,
      previousValue: entry.value,
      changed: false,
      clamped: false,
      archived: entry.archived,
      error: `toggle requires explicit cycle values for "${key}" (${def.type}).`,
    };
  }

  reset(name: string): CvarSetResult {
    const key = normalizeKey(name);
    const entry = this.entries.get(key);
    if (!entry) {
      return {
        ok: false,
        name: key,
        changed: false,
        clamped: false,
        archived: false,
        error: `Unknown cvar "${key}".`,
      };
    }

    const previousValue = entry.value;
    const nextValue = entry.def.defaultValue;
    const changed = !Object.is(previousValue, nextValue);
    entry.value = nextValue;

    if (entry.archived) {
      this.saveArchive();
    }

    if (changed) {
      this.emitChange(key, nextValue, previousValue, entry);
    }

    return {
      ok: true,
      name: key,
      value: nextValue,
      previousValue,
      changed,
      clamped: false,
      archived: entry.archived,
    };
  }

  resetAll(): number {
    let changedCount = 0;
    const changes: Array<{ key: string; next: CvarValue; prev: CvarValue; entry: InternalEntry }> =
      [];

    for (const [key, entry] of this.entries) {
      const prev = entry.value;
      const next = entry.def.defaultValue;
      entry.value = next;
      entry.archived = Boolean(entry.def.archive);
      if (!Object.is(prev, next)) {
        changedCount++;
        changes.push({ key, next, prev, entry });
      }
    }

    this.saveArchive();

    for (let i = 0; i < changes.length; i++) {
      const ch = changes[i];
      this.emitChange(ch.key, ch.next, ch.prev, ch.entry);
    }

    return changedCount;
  }

  list(prefix?: string): CvarEntry[] {
    const normPrefix = prefix ? normalizeKey(prefix) : '';
    const out: CvarEntry[] = [];
    for (const [key, entry] of this.entries) {
      if (!normPrefix || key.startsWith(normPrefix)) {
        out.push(toPublicEntry(entry));
      }
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    return out;
  }

  names(): string[] {
    return Array.from(this.entries.keys()).sort((a, b) => a.localeCompare(b));
  }

  onChange(nameOrWildcard: string, cb: CvarChangeListener): () => void {
    const norm = normalizeKey(nameOrWildcard);
    const isGlobal = norm === '*';
    const prefix = !isGlobal && norm.endsWith('*') ? norm.slice(0, -1) : null;
    const record: ListenerRecord = { pattern: norm, isGlobal, prefix, cb };
    this.listeners.push(record);

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const idx = this.listeners.indexOf(record);
      if (idx !== -1) this.listeners.splice(idx, 1);
    };
  }

  saveArchive(): boolean {
    if (!this.storage) return false;
    const payload: Record<string, CvarValue> = {};
    let archivedCount = 0;

    for (const [key, entry] of this.entries) {
      if (entry.archived) {
        payload[key] = entry.value;
        archivedCount++;
      }
    }

    try {
      if (archivedCount === 0 && typeof this.storage.removeItem === 'function') {
        this.storage.removeItem(this.storageKey);
      } else {
        this.storage.setItem(this.storageKey, JSON.stringify(payload));
      }
      return true;
    } catch {
      return false;
    }
  }

  loadArchive(): number {
    if (!this.storage) return 0;
    let raw: string | null = null;
    try {
      raw = this.storage.getItem(this.storageKey);
    } catch {
      return 0;
    }
    if (!raw) return 0;

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return 0;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return 0;
    }

    let loaded = 0;
    for (const [rawKey, rawVal] of Object.entries(parsed as Record<string, unknown>)) {
      const key = normalizeKey(rawKey);
      const entry = this.entries.get(key);
      if (!entry) continue;
      const validated = validateAndCoerce(entry.def, rawVal);
      if (!validated.ok || validated.value === undefined) continue;
      entry.value = validated.value;
      entry.archived = true;
      loaded++;
    }

    return loaded;
  }

  exportAutoexec(opts?: { includeAll?: boolean }): string {
    const includeAll = Boolean(opts?.includeAll);
    const lines: string[] = ['// DP3-Web autoexec.cfg'];
    const sorted = this.list();

    for (let i = 0; i < sorted.length; i++) {
      const entry = sorted[i];
      if (!includeAll && !entry.archived) continue;
      lines.push(`seta ${entry.name} ${formatCvarForAutoexec(entry.value)}`);
    }

    return lines.join('\n') + '\n';
  }

  private emitChange(
    name: string,
    nextValue: CvarValue,
    previousValue: CvarValue,
    internal: InternalEntry,
  ): void {
    if (this.listeners.length === 0) return;
    const snapshot = this.listeners.slice();
    const publicEntry = toPublicEntry(internal);

    for (let i = 0; i < snapshot.length; i++) {
      const rec = snapshot[i];
      const matches =
        rec.isGlobal ||
        (rec.prefix !== null ? name.startsWith(rec.prefix) : rec.pattern === name);
      if (matches) {
        rec.cb(name, nextValue, previousValue, publicEntry);
      }
    }
  }
}

export const DEFAULT_Q2_M_PITCH = 0.022;

/**
 * Computes signed vertical pitch delta (radians) from raw mouse `dy`, honoring
 * `m_invert` and classic Quake 2 / DP2 `m_pitch` (where `-0.022` inverts Y-axis).
 */
export function computeVerticalPitchDelta(
  dy: number,
  mouseSensRad: number,
  invertMouse: boolean,
  mPitch: number = DEFAULT_Q2_M_PITCH,
): number {
  if (!Number.isFinite(dy) || !Number.isFinite(mouseSensRad) || dy === 0 || mouseSensRad === 0) {
    return 0;
  }
  const absPitch = Number.isFinite(mPitch) ? Math.abs(mPitch) : DEFAULT_Q2_M_PITCH;
  const pitchScale = absPitch >= 0.001 ? absPitch / DEFAULT_Q2_M_PITCH : 1.0;
  const sign = invertMouse ? -1 : 1;
  return -dy * mouseSensRad * pitchScale * sign;
}

export function createDefaultCvarRegistry(storage?: StorageLike | null): CvarRegistry {
  const registry = new CvarRegistry(storage);
  for (let i = 0; i < DEFAULT_CVAR_DEFS.length; i++) {
    registry.register(DEFAULT_CVAR_DEFS[i]);
  }
  registry.loadArchive();
  return registry;
}
