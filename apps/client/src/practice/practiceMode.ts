import {
  BspCollider,
  BspMapData,
  MASK_SHOT,
  Vec3,
  createTraceResult,
} from '@dp3/bsp';
import {
  GRENADE_FUSE_MS,
  GRENADE_MAX_COOK_MS,
  PM_MAXSPEED,
  SIM_DT,
  SMOKE_CLOUD_MAX_RADIUS,
  SMOKE_FUSE_MS,
  STAND_EYE_Z,
} from '@dp3/sim';

// ---------------------------------------------------------------------------
// Constants (exact parity with @dp3/sim MatchWorld grenade physics!)
// ---------------------------------------------------------------------------

export const MAX_CHECKPOINTS_PER_MAP = 5;
export const CHECKPOINT_STORAGE_KEY = 'dp3_practice_checkpoints_v1';
export const COURSE_PB_STORAGE_KEY = 'dp3_practice_course_pbs_v1';

export const GHOST_SAMPLE_INTERVAL_MS = 100; // 10 Hz quantized ghost trail
export const GHOST_MAX_SAMPLES = 600; // up to 60s per course run

export const PRACTICE_GRENADE_GRAVITY = 800;
export const PRACTICE_GRENADE_THROW_SPEED = 620;
export const PRACTICE_GRENADE_UP_BOOST = 175;
export const PRACTICE_GRENADE_FUSE_MS = GRENADE_FUSE_MS; // 1500ms
export const PRACTICE_GRENADE_MAX_COOK_MS = GRENADE_MAX_COOK_MS; // 1450ms
export const PRACTICE_GRENADE_RESTITUTION = 0.58;
export const PRACTICE_GRENADE_FLOOR_DAMP = 0.80;
export const PRACTICE_GRENADE_BURST_RADIUS = 192;
export const PRACTICE_SMOKE_RADIUS = SMOKE_CLOUD_MAX_RADIUS; // 150u

const GRENADE_MINS: Vec3 = [-4, -4, -4];
const GRENADE_MAXS: Vec3 = [4, 4, 4];

// Module-level scratch structs for fast (<0.05ms) 64 Hz grenade arc previews
const ARC_TR = createTraceResult();
const ARC_P0: Vec3 = [0, 0, 0];
const ARC_P1: Vec3 = [0, 0, 0];
const ARC_CUR: Vec3 = [0, 0, 0];
const ARC_NEXT: Vec3 = [0, 0, 0];

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface JumpCheckpoint {
  slot: number;
  mapName: string;
  label: string;
  origin: Vec3;
  yaw: number;
  pitch: number;
  velocityZeroed: boolean;
  savedAtMs: number;
}

export interface CheckpointSaveInput {
  origin: Vec3;
  yaw: number;
  pitch: number;
  velocityZeroed?: boolean;
  label?: string;
}

export interface RestoredCheckpointPose {
  slot: number;
  label: string;
  origin: Vec3;
  yaw: number;
  pitch: number;
  velocity: Vec3;
  velocityZeroed: boolean;
}

export interface PracticeCourseDef {
  id: string;
  mapName: string;
  name: string;
  startOrigin: Vec3;
  startRadius: number;
  targetOrigin: Vec3;
  targetRadius: number;
}

export interface GhostSample {
  /** Elapsed milliseconds since start-line crossing. */
  tMs: number;
  /** Quantized Q2 X (0.5u precision). */
  x: number;
  /** Quantized Q2 Y (0.5u precision). */
  y: number;
  /** Quantized Q2 Z (0.5u precision). */
  z: number;
}

export interface CoursePersonalBest {
  courseKey: string;
  mapName: string;
  courseId: string;
  bestTimeMs: number;
  peakSpeedUps: number;
  airEfficiencyPct: number;
  achievedAtMs: number;
  ghostTrail: GhostSample[];
}

export type RolloutRunPhase = 'idle' | 'armed' | 'running' | 'finished';

export interface RolloutStepInput {
  nowMs: number;
  origin: Vec3;
  velocity: Vec3;
  onGround: boolean;
}

export interface RolloutRunStatus {
  phase: RolloutRunPhase;
  mapName: string;
  courseId: string;
  courseName: string;
  elapsedMs: number;
  liveDeltaMs: number | null;
  deltaLabel: string;
  currentSpeedUps: number;
  peakSpeedUps: number;
  airEfficiencyPct: number;
  isNewPb: boolean;
  pbTimeMs: number | null;
  pbGhostSampleCount: number;
}

export interface GrenadeArcPreviewInput {
  /** Player feet origin in Q2 Z-up coordinates. */
  origin: Vec3;
  /** Player view yaw (radians, Q2 Z-up: +X = 0, +Y = PI/2). */
  yaw: number;
  /** Player view pitch (radians, +pitch = up, -pitch = down). */
  pitch: number;
  /** Eye height above feet origin (defaults to STAND_EYE_Z = 22). */
  eyeHeight?: number;
  /** Player current velocity for authentic 0.45 XY / 0.25 Z throw inheritance. */
  playerVelocity?: Vec3;
  /** Paint grenade (192u burst) or smoke grenade (150u cloud). */
  kind?: 'grenade' | 'smoke';
  /** Cook duration already held in milliseconds (0..1450 for cookable paint grenades). */
  cookMs?: number;
  /** Optional explicit fuse override in milliseconds. */
  fuseMs?: number;
  /** Polyline point decimation stride in 64Hz ticks (default 2 = 32Hz; always includes launch, every bounce, & detonation). */
  sampleStride?: number;
}

export interface GrenadeBouncePoint {
  origin: Vec3;
  normal: Vec3;
  timeMs: number;
  isWallBounce: boolean;
  impactSpeed: number;
}

export interface GrenadeDetonationSphere {
  origin: Vec3;
  radius: number;
  timeMs: number;
  isBankShot: boolean;
  bankAxis: Vec3 | null;
}

export interface GrenadeArcPreviewResult {
  kind: 'grenade' | 'smoke';
  launchOrigin: Vec3;
  launchVelocity: Vec3;
  fuseMs: number;
  points: Vec3[];
  bounces: GrenadeBouncePoint[];
  firstBounce: GrenadeBouncePoint | null;
  hasWallBounce: boolean;
  detonation: GrenadeDetonationSphere;
  stepsSimulated: number;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function quantizeHalf(v: number): number {
  return Math.round(v * 2) / 2;
}

function normalizeMapKey(mapName: string): string {
  return mapName.trim().toLowerCase() || 'unknown';
}

export function makeCourseKey(mapName: string, courseId: string): string {
  return `${normalizeMapKey(mapName)}::${courseId.trim().toLowerCase()}`;
}

function cloneVec3(v: Vec3): Vec3 {
  return [v[0], v[1], v[2]];
}

function isFiniteVec3(v: unknown): v is Vec3 {
  return (
    Array.isArray(v) &&
    v.length === 3 &&
    typeof v[0] === 'number' &&
    typeof v[1] === 'number' &&
    typeof v[2] === 'number' &&
    Number.isFinite(v[0]) &&
    Number.isFinite(v[1]) &&
    Number.isFinite(v[2])
  );
}

function resolveDefaultStorage(): StorageLike | null {
  try {
    const g = globalThis as unknown as { localStorage?: StorageLike };
    if (g && g.localStorage && typeof g.localStorage.getItem === 'function') {
      return g.localStorage;
    }
  } catch {
    // Restricted storage environment
  }
  return null;
}

/**
 * Formats a split time delta in seconds (e.g. `"-0.34s PB!"`, `"+0.18s"`, `"NEW PB!"`).
 */
export function formatSplitDelta(deltaMs: number | null, isNewPb = false): string {
  if (deltaMs === null) {
    return isNewPb ? 'NEW PB!' : '';
  }
  const sec = deltaMs / 1000;
  const sign = sec < 0 ? '-' : '+';
  const formatted = `${sign}${Math.abs(sec).toFixed(2)}s`;
  return isNewPb ? `${formatted} PB!` : formatted;
}

/**
 * Formats an elapsed rollout time (e.g. `"04.28s"` or `"1:02.15"`).
 */
export function formatCourseTime(elapsedMs: number): string {
  const safe = Math.max(0, elapsedMs);
  const totalSec = safe / 1000;
  if (totalSec < 60) {
    return `${totalSec.toFixed(2)}s`;
  }
  const mins = Math.floor(totalSec / 60);
  const remSec = totalSec - mins * 60;
  return `${mins}:${remSec < 10 ? '0' : ''}${remSec.toFixed(2)}`;
}

// ---------------------------------------------------------------------------
// 1. Jump Checkpoints Manager (up to 5 per map)
// ---------------------------------------------------------------------------

interface PersistedCheckpointStore {
  byMap: Record<string, JumpCheckpoint[]>;
}

export class JumpCheckpointManager {
  private readonly storage: StorageLike | null;
  private readonly nowMs: () => number;
  private readonly byMap = new Map<string, JumpCheckpoint[]>();
  private readonly activeSlotByMap = new Map<string, number>();

  constructor(options: { storage?: StorageLike | null; nowMs?: () => number } = {}) {
    this.storage = options.storage !== undefined ? options.storage : resolveDefaultStorage();
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.loadFromStorage();
  }

  private loadFromStorage(): void {
    if (!this.storage) return;
    try {
      const raw = this.storage.getItem(CHECKPOINT_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Partial<PersistedCheckpointStore>;
      if (!parsed || typeof parsed.byMap !== 'object' || !parsed.byMap) return;
      for (const [mapKey, list] of Object.entries(parsed.byMap)) {
        if (!Array.isArray(list)) continue;
        const clean: JumpCheckpoint[] = [];
        for (const item of list) {
          if (
            !item ||
            typeof item.slot !== 'number' ||
            item.slot < 0 ||
            item.slot >= MAX_CHECKPOINTS_PER_MAP ||
            !isFiniteVec3(item.origin) ||
            typeof item.yaw !== 'number' ||
            !Number.isFinite(item.yaw) ||
            typeof item.pitch !== 'number' ||
            !Number.isFinite(item.pitch)
          ) {
            continue;
          }
          clean.push({
            slot: Math.floor(item.slot),
            mapName: normalizeMapKey(item.mapName || mapKey),
            label: typeof item.label === 'string' && item.label.trim() ? item.label.trim() : `CP ${Math.floor(item.slot) + 1}`,
            origin: cloneVec3(item.origin),
            yaw: item.yaw,
            pitch: item.pitch,
            velocityZeroed: item.velocityZeroed !== false,
            savedAtMs: typeof item.savedAtMs === 'number' && Number.isFinite(item.savedAtMs) ? item.savedAtMs : 0,
          });
        }
        if (clean.length > 0) {
          clean.sort((a, b) => a.slot - b.slot);
          const normKey = normalizeMapKey(mapKey);
          this.byMap.set(normKey, clean.slice(0, MAX_CHECKPOINTS_PER_MAP));
          this.activeSlotByMap.set(normKey, clean[clean.length - 1].slot);
        }
      }
    } catch {
      // Ignore corrupt storage payloads
    }
  }

  private persist(): void {
    if (!this.storage) return;
    try {
      const payload: PersistedCheckpointStore = { byMap: {} };
      for (const [k, list] of this.byMap.entries()) {
        if (list.length > 0) payload.byMap[k] = list;
      }
      this.storage.setItem(CHECKPOINT_STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // Ignore quota / private browsing errors
    }
  }

  saveCheckpoint(mapName: string, input: CheckpointSaveInput, explicitSlot?: number): JumpCheckpoint {
    const key = normalizeMapKey(mapName);
    const list = this.byMap.get(key) ?? [];

    let slot: number;
    if (explicitSlot !== undefined && Number.isFinite(explicitSlot)) {
      slot = clamp(Math.floor(explicitSlot), 0, MAX_CHECKPOINTS_PER_MAP - 1);
    } else if (list.length < MAX_CHECKPOINTS_PER_MAP) {
      // Pick first unoccupied slot 0..4
      slot = 0;
      for (let s = 0; s < MAX_CHECKPOINTS_PER_MAP; s++) {
        if (!list.some((cp) => cp.slot === s)) {
          slot = s;
          break;
        }
      }
    } else {
      // All 5 slots full: overwrite oldest checkpoint slot cleanly
      let oldest = list[0];
      for (let i = 1; i < list.length; i++) {
        if (list[i].savedAtMs < oldest.savedAtMs) oldest = list[i];
      }
      slot = oldest.slot;
    }

    const cp: JumpCheckpoint = {
      slot,
      mapName: key,
      label: input.label?.trim() || `CP ${slot + 1}`,
      origin: [
        Number.isFinite(input.origin[0]) ? input.origin[0] : 0,
        Number.isFinite(input.origin[1]) ? input.origin[1] : 0,
        Number.isFinite(input.origin[2]) ? input.origin[2] : 0,
      ],
      yaw: Number.isFinite(input.yaw) ? input.yaw : 0,
      pitch: Number.isFinite(input.pitch) ? clamp(input.pitch, -1.55, 1.55) : 0,
      velocityZeroed: input.velocityZeroed !== false,
      savedAtMs: this.nowMs(),
    };

    const existingIdx = list.findIndex((c) => c.slot === slot);
    if (existingIdx >= 0) {
      list[existingIdx] = cp;
    } else {
      list.push(cp);
      list.sort((a, b) => a.slot - b.slot);
    }
    this.byMap.set(key, list);
    this.activeSlotByMap.set(key, slot);
    this.persist();

    return { ...cp, origin: cloneVec3(cp.origin) };
  }

  restoreCheckpoint(mapName: string, slot?: number): RestoredCheckpointPose | null {
    const key = normalizeMapKey(mapName);
    const list = this.byMap.get(key);
    if (!list || list.length === 0) return null;

    const targetSlot =
      slot !== undefined && Number.isFinite(slot)
        ? clamp(Math.floor(slot), 0, MAX_CHECKPOINTS_PER_MAP - 1)
        : (this.activeSlotByMap.get(key) ?? list[list.length - 1].slot);

    const cp = list.find((c) => c.slot === targetSlot) ?? list[list.length - 1];
    this.activeSlotByMap.set(key, cp.slot);

    return {
      slot: cp.slot,
      label: cp.label,
      origin: cloneVec3(cp.origin),
      yaw: cp.yaw,
      pitch: cp.pitch,
      velocity: [0, 0, 0],
      velocityZeroed: cp.velocityZeroed,
    };
  }

  cycleCheckpoint(mapName: string, delta: 1 | -1 = 1): JumpCheckpoint | null {
    const key = normalizeMapKey(mapName);
    const list = this.byMap.get(key);
    if (!list || list.length === 0) return null;
    const curSlot = this.activeSlotByMap.get(key) ?? list[0].slot;
    const curIdx = Math.max(0, list.findIndex((c) => c.slot === curSlot));
    const nextIdx = (curIdx + delta + list.length) % list.length;
    const chosen = list[nextIdx];
    this.activeSlotByMap.set(key, chosen.slot);
    return { ...chosen, origin: cloneVec3(chosen.origin) };
  }

  getActiveSlot(mapName: string): number | null {
    const key = normalizeMapKey(mapName);
    return this.activeSlotByMap.get(key) ?? null;
  }

  listCheckpoints(mapName: string): JumpCheckpoint[] {
    const key = normalizeMapKey(mapName);
    const list = this.byMap.get(key);
    if (!list) return [];
    return list.map((cp) => ({ ...cp, origin: cloneVec3(cp.origin) }));
  }

  clearCheckpoints(mapName?: string): void {
    if (mapName !== undefined) {
      const key = normalizeMapKey(mapName);
      this.byMap.delete(key);
      this.activeSlotByMap.delete(key);
    } else {
      this.byMap.clear();
      this.activeSlotByMap.clear();
    }
    this.persist();
  }
}

// ---------------------------------------------------------------------------
// 2. Timed Rollout Courses, Personal Bests & 10 Hz Ghost Trail
// ---------------------------------------------------------------------------

/**
 * Generates authentic DP2 rollout courses directly from any map's BSP spawns, flags, & bases:
 * 1. `spawn_to_mid` — Spawn breakout to midfield / center flag
 * 2. `spawn_to_enemy_flag` — Full breakout to enemy flag stand
 * 3. `flag_to_cap` — Enemy flag stand back to home base capture zone
 */
export function buildMapPracticeCourses(map: BspMapData): PracticeCourseDef[] {
  const mapKey = normalizeMapKey(map.name);
  const t1Spawn = map.spawns.find((s) => s.team === 1)?.origin ?? map.spawns[0]?.origin;
  const t2Spawn = map.spawns.find((s) => s.team === 2)?.origin;
  const t1Base = map.bases.find((b) => b.team === 1)?.center ?? map.flags.find((f) => f.team === 1)?.origin ?? t1Spawn;
  const t2Flag = map.flags.find((f) => f.team === 2)?.origin ?? t2Spawn;
  const centerFlag = map.flags.find((f) => f.team === 0)?.origin;

  const courses: PracticeCourseDef[] = [];
  if (t1Spawn && (centerFlag || t2Flag)) {
    const midPoint: Vec3 = centerFlag
      ? cloneVec3(centerFlag)
      : [
          (t1Spawn[0] + t2Flag![0]) * 0.5,
          (t1Spawn[1] + t2Flag![1]) * 0.5,
          (t1Spawn[2] + t2Flag![2]) * 0.5,
        ];
    courses.push({
      id: 'spawn_to_mid',
      mapName: mapKey,
      name: centerFlag ? 'Spawn -> Center Flag' : 'Spawn -> Midfield',
      startOrigin: cloneVec3(t1Spawn),
      startRadius: 96,
      targetOrigin: midPoint,
      targetRadius: 112,
    });
  }

  if (t1Spawn && t2Flag) {
    courses.push({
      id: 'spawn_to_enemy_flag',
      mapName: mapKey,
      name: 'Spawn -> Enemy Flag',
      startOrigin: cloneVec3(t1Spawn),
      startRadius: 96,
      targetOrigin: cloneVec3(t2Flag),
      targetRadius: 96,
    });
  }

  if (t2Flag && t1Base) {
    courses.push({
      id: 'flag_to_cap',
      mapName: mapKey,
      name: 'Enemy Flag -> Home Cap',
      startOrigin: cloneVec3(t2Flag),
      startRadius: 96,
      targetOrigin: cloneVec3(t1Base),
      targetRadius: 112,
    });
  }

  return courses;
}

/**
 * Interpolates a stored `10 Hz` quantized PB ghost polyline at any high-Hz timestamp (`60–360 Hz`).
 */
export function interpolateGhostTrail(trail: readonly GhostSample[], elapsedMs: number): Vec3 | null {
  const n = trail.length;
  if (n === 0) return null;
  if (elapsedMs <= trail[0].tMs || n === 1) {
    return [trail[0].x, trail[0].y, trail[0].z];
  }
  const last = trail[n - 1];
  if (elapsedMs >= last.tMs) {
    return [last.x, last.y, last.z];
  }

  // Binary search for bracket [lo, hi]
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (trail[mid].tMs <= elapsedMs) lo = mid;
    else hi = mid;
  }

  const a = trail[lo];
  const b = trail[hi];
  const span = b.tMs - a.tMs;
  const f = span > 0.001 ? clamp((elapsedMs - a.tMs) / span, 0, 1) : 1;
  return [
    a.x + (b.x - a.x) * f,
    a.y + (b.y - a.y) * f,
    a.z + (b.z - a.z) * f,
  ];
}

interface PersistedPbStore {
  pbs: Record<string, CoursePersonalBest>;
}

export class RolloutCourseTracker {
  private readonly storage: StorageLike | null;
  private readonly nowMs: () => number;
  private readonly pbs = new Map<string, CoursePersonalBest>();

  private course: PracticeCourseDef | null = null;
  private phase: RolloutRunPhase = 'idle';
  private startPerfMs = 0;
  private elapsedMs = 0;
  private currentSpeedUps = 0;
  private peakSpeedUps = 0;
  private totalSamples = 0;
  private airEfficientSamples = 0;
  private nextGhostSampleAtMs = 0;
  private activeGhostTrail: GhostSample[] = [];
  private finishedIsNewPb = false;
  private finishedDeltaMs: number | null = null;

  constructor(options: { storage?: StorageLike | null; nowMs?: () => number } = {}) {
    this.storage = options.storage !== undefined ? options.storage : resolveDefaultStorage();
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.loadFromStorage();
  }

  private loadFromStorage(): void {
    if (!this.storage) return;
    try {
      const raw = this.storage.getItem(COURSE_PB_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Partial<PersistedPbStore>;
      if (!parsed || typeof parsed.pbs !== 'object' || !parsed.pbs) return;
      for (const [key, pb] of Object.entries(parsed.pbs)) {
        if (
          !pb ||
          typeof pb.bestTimeMs !== 'number' ||
          !Number.isFinite(pb.bestTimeMs) ||
          pb.bestTimeMs <= 0
        ) {
          continue;
        }
        const trail: GhostSample[] = [];
        if (Array.isArray(pb.ghostTrail)) {
          for (const s of pb.ghostTrail) {
            if (
              s &&
              typeof s.tMs === 'number' &&
              typeof s.x === 'number' &&
              typeof s.y === 'number' &&
              typeof s.z === 'number' &&
              Number.isFinite(s.tMs) &&
              Number.isFinite(s.x) &&
              Number.isFinite(s.y) &&
              Number.isFinite(s.z)
            ) {
              trail.push({ tMs: s.tMs, x: s.x, y: s.y, z: s.z });
              if (trail.length >= GHOST_MAX_SAMPLES) break;
            }
          }
        }
        const normKey = makeCourseKey(pb.mapName || key.split('::')[0] || '', pb.courseId || key.split('::')[1] || '');
        this.pbs.set(normKey, {
          courseKey: normKey,
          mapName: normalizeMapKey(pb.mapName || ''),
          courseId: (pb.courseId || '').trim().toLowerCase(),
          bestTimeMs: pb.bestTimeMs,
          peakSpeedUps: Number.isFinite(pb.peakSpeedUps) ? pb.peakSpeedUps : 0,
          airEfficiencyPct: Number.isFinite(pb.airEfficiencyPct) ? clamp(pb.airEfficiencyPct, 0, 100) : 0,
          achievedAtMs: Number.isFinite(pb.achievedAtMs) ? pb.achievedAtMs : 0,
          ghostTrail: trail,
        });
      }
    } catch {
      // Ignore corrupt PB payloads
    }
  }

  private persist(): void {
    if (!this.storage) return;
    try {
      const payload: PersistedPbStore = { pbs: {} };
      for (const [k, pb] of this.pbs.entries()) {
        payload.pbs[k] = pb;
      }
      this.storage.setItem(COURSE_PB_STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // Ignore quota errors
    }
  }

  armCourse(course: PracticeCourseDef): RolloutRunStatus {
    this.course = {
      ...course,
      mapName: normalizeMapKey(course.mapName),
      startOrigin: cloneVec3(course.startOrigin),
      targetOrigin: cloneVec3(course.targetOrigin),
    };
    this.resetRun();
    return this.getStatus();
  }

  resetRun(): RolloutRunStatus {
    this.phase = this.course ? 'armed' : 'idle';
    this.startPerfMs = 0;
    this.elapsedMs = 0;
    this.currentSpeedUps = 0;
    this.peakSpeedUps = 0;
    this.totalSamples = 0;
    this.airEfficientSamples = 0;
    this.nextGhostSampleAtMs = 0;
    this.activeGhostTrail = [];
    this.finishedIsNewPb = false;
    this.finishedDeltaMs = null;
    return this.getStatus();
  }

  getActiveCourse(): PracticeCourseDef | null {
    if (!this.course) return null;
    return {
      ...this.course,
      startOrigin: cloneVec3(this.course.startOrigin),
      targetOrigin: cloneVec3(this.course.targetOrigin),
    };
  }

  getPersonalBest(mapName: string, courseId: string): CoursePersonalBest | null {
    const pb = this.pbs.get(makeCourseKey(mapName, courseId));
    if (!pb) return null;
    return {
      ...pb,
      ghostTrail: pb.ghostTrail.map((s) => ({ ...s })),
    };
  }

  clearPersonalBests(mapName?: string): void {
    if (mapName !== undefined) {
      const prefix = `${normalizeMapKey(mapName)}::`;
      for (const key of this.pbs.keys()) {
        if (key.startsWith(prefix)) this.pbs.delete(key);
      }
    } else {
      this.pbs.clear();
    }
    this.persist();
  }

  sampleActiveGhost(elapsedMs?: number): Vec3 | null {
    if (!this.course) return null;
    const pb = this.pbs.get(makeCourseKey(this.course.mapName, this.course.id));
    if (!pb || pb.ghostTrail.length === 0) return null;
    return interpolateGhostTrail(pb.ghostTrail, elapsedMs ?? this.elapsedMs);
  }

  step(input: RolloutStepInput): RolloutRunStatus {
    if (!this.course || this.phase === 'idle' || this.phase === 'finished') {
      return this.getStatus();
    }

    const ox = input.origin[0];
    const oy = input.origin[1];
    const oz = input.origin[2];
    const speed2d = Math.hypot(input.velocity[0], input.velocity[1]);
    this.currentSpeedUps = Math.round(speed2d * 10) / 10;

    if (this.phase === 'armed') {
      const dStart = Math.hypot(ox - this.course.startOrigin[0], oy - this.course.startOrigin[1]);
      // Start splits cleanly when player crosses the start-line boundary OR breaks out at sprint speed near start!
      const crossedStartLine = dStart > this.course.startRadius && dStart < this.course.startRadius * 4.5;
      const launchedFromStart = dStart <= this.course.startRadius && speed2d >= 180;
      if (crossedStartLine || launchedFromStart) {
        this.phase = 'running';
        this.startPerfMs = input.nowMs;
        this.elapsedMs = 0;
        this.peakSpeedUps = speed2d;
        this.totalSamples = 1;
        this.airEfficientSamples = !input.onGround || speed2d > PM_MAXSPEED + 5 ? 1 : 0;
        this.activeGhostTrail = [
          { tMs: 0, x: quantizeHalf(ox), y: quantizeHalf(oy), z: quantizeHalf(oz) },
        ];
        this.nextGhostSampleAtMs = GHOST_SAMPLE_INTERVAL_MS;
      }
      return this.getStatus();
    }

    // Running split!
    const elapsed = Math.max(0, input.nowMs - this.startPerfMs);
    this.elapsedMs = elapsed;
    if (speed2d > this.peakSpeedUps) this.peakSpeedUps = speed2d;

    this.totalSamples++;
    if (!input.onGround || speed2d > PM_MAXSPEED + 5) {
      this.airEfficientSamples++;
    }

    // 10 Hz quantized ghost capture
    if (elapsed >= this.nextGhostSampleAtMs && this.activeGhostTrail.length < GHOST_MAX_SAMPLES) {
      this.activeGhostTrail.push({
        tMs: Math.round(elapsed),
        x: quantizeHalf(ox),
        y: quantizeHalf(oy),
        z: quantizeHalf(oz),
      });
      this.nextGhostSampleAtMs =
        Math.floor(elapsed / GHOST_SAMPLE_INTERVAL_MS + 1) * GHOST_SAMPLE_INTERVAL_MS;
    }

    // Check target-zone arrival (2D radius + generous vertical Z band for jump-landing into flag!)
    const dTarget2d = Math.hypot(ox - this.course.targetOrigin[0], oy - this.course.targetOrigin[1]);
    const dzTarget = Math.abs(oz - this.course.targetOrigin[2]);
    if (dTarget2d <= this.course.targetRadius && dzTarget <= 128) {
      this.phase = 'finished';
      // Ensure exact finish sample is captured in ghost trail
      const lastSample = this.activeGhostTrail[this.activeGhostTrail.length - 1];
      if (!lastSample || Math.round(elapsed) > lastSample.tMs) {
        this.activeGhostTrail.push({
          tMs: Math.round(elapsed),
          x: quantizeHalf(ox),
          y: quantizeHalf(oy),
          z: quantizeHalf(oz),
        });
      }

      const key = makeCourseKey(this.course.mapName, this.course.id);
      const prevPb = this.pbs.get(key);
      const finalMs = Math.max(1, Math.round(elapsed));
      this.elapsedMs = finalMs;
      const airEff = this.computeAirEfficiencyPct();
      const peakRounded = Math.round(this.peakSpeedUps * 10) / 10;

      if (!prevPb || finalMs < prevPb.bestTimeMs) {
        this.finishedIsNewPb = true;
        this.finishedDeltaMs = prevPb ? finalMs - prevPb.bestTimeMs : null;
        this.pbs.set(key, {
          courseKey: key,
          mapName: this.course.mapName,
          courseId: this.course.id,
          bestTimeMs: finalMs,
          peakSpeedUps: peakRounded,
          airEfficiencyPct: airEff,
          achievedAtMs: this.nowMs(),
          ghostTrail: this.activeGhostTrail.map((s) => ({ ...s })),
        });
        this.persist();
      } else {
        this.finishedIsNewPb = false;
        this.finishedDeltaMs = finalMs - prevPb.bestTimeMs;
      }
    }

    return this.getStatus();
  }

  private computeAirEfficiencyPct(): number {
    if (this.totalSamples === 0) return 0;
    return Math.round((this.airEfficientSamples / this.totalSamples) * 1000) / 10;
  }

  getStatus(): RolloutRunStatus {
    const course = this.course;
    const pb = course ? this.pbs.get(makeCourseKey(course.mapName, course.id)) ?? null : null;

    let liveDeltaMs: number | null = null;
    let deltaLabel = '';
    if (this.phase === 'finished') {
      liveDeltaMs = this.finishedDeltaMs;
      deltaLabel = formatSplitDelta(liveDeltaMs, this.finishedIsNewPb);
    } else if (this.phase === 'running' && pb) {
      liveDeltaMs = Math.round(this.elapsedMs - pb.bestTimeMs);
      deltaLabel = formatSplitDelta(liveDeltaMs, false);
    }

    return {
      phase: this.phase,
      mapName: course?.mapName ?? '',
      courseId: course?.id ?? '',
      courseName: course?.name ?? '',
      elapsedMs: Math.round(this.elapsedMs),
      liveDeltaMs,
      deltaLabel,
      currentSpeedUps: this.currentSpeedUps,
      peakSpeedUps: Math.round(this.peakSpeedUps * 10) / 10,
      airEfficiencyPct: this.computeAirEfficiencyPct(),
      isNewPb: this.phase === 'finished' && this.finishedIsNewPb,
      pbTimeMs: pb ? pb.bestTimeMs : null,
      pbGhostSampleCount: pb ? pb.ghostTrail.length : 0,
    };
  }
}

// ---------------------------------------------------------------------------
// 3. Deterministic Grenade & Bank-Shot Trajectory Preview (matches @dp3/sim!)
// ---------------------------------------------------------------------------

/**
 * Pure deterministic ballistic preview matching `@dp3/sim`'s `MatchWorld.throwGrenade()` +
 * `stepGrenades()` physics bit-for-bit:
 * - `GRENADE_GRAVITY = 800`, `GRENADE_THROW_SPEED = 620`, `GRENADE_UP_BOOST = 175`
 * - `GRENADE_FUSE_MS = 1500` (with cookable bank-grenade fuse reduction), `GRENADE_MINS/MAXS = ±4`
 * - `0.58` rubberized wall/floor restitution (`1.58 * vn`), `0.80` floor damping, wall-bounce bank flag!
 *
 * Returns crisp polyline vertices, every bounce point (with surface normal & bank-shot classification),
 * and the final detonation sphere (`192u` paint burst or `150u` smoke cloud).
 */
export function computeGrenadeArcPreview(
  collider: BspCollider,
  input: GrenadeArcPreviewInput,
): GrenadeArcPreviewResult {
  const kind = input.kind ?? 'grenade';
  const eyeHeight = input.eyeHeight ?? STAND_EYE_Z;
  const pvx = input.playerVelocity ? input.playerVelocity[0] : 0;
  const pvy = input.playerVelocity ? input.playerVelocity[1] : 0;
  const pvz = input.playerVelocity ? input.playerVelocity[2] : 0;

  const effectiveCookMs =
    kind === 'grenade' ? clamp(input.cookMs ?? 0, 0, PRACTICE_GRENADE_MAX_COOK_MS) : 0;
  const defaultFuseMs =
    kind === 'smoke' ? SMOKE_FUSE_MS : Math.max(50, PRACTICE_GRENADE_FUSE_MS - effectiveCookMs);
  const fuseMs = clamp(input.fuseMs ?? defaultFuseMs, 50, 4000);
  const sampleStride = Math.max(1, Math.floor(input.sampleStride ?? 2));

  // Match MatchWorld.throwGrenade() launch orientation & muzzle offset exactly
  const cp = Math.cos(input.pitch);
  const sp = Math.sin(input.pitch);
  const cy = Math.cos(input.yaw);
  const sy = Math.sin(input.yaw);
  const fx = cp * cy;
  const fy = cp * sy;
  const fz = sp;
  const rx = sy;
  const ry = -cy;

  const ex = input.origin[0];
  const ey = input.origin[1];
  const ez = input.origin[2] + eyeHeight;

  ARC_P0[0] = ex;
  ARC_P0[1] = ey;
  ARC_P0[2] = ez;
  ARC_P1[0] = ex + fx * 18 + rx * 5;
  ARC_P1[1] = ey + fy * 18 + ry * 5;
  ARC_P1[2] = ez + fz * 18 - 3;

  const launchTr = collider.traceBoxInto(
    GRENADE_MINS,
    GRENADE_MAXS,
    ARC_P0,
    ARC_P1,
    MASK_SHOT,
    ARC_TR,
  );
  ARC_CUR[0] = launchTr.hit ? launchTr.endpos[0] + launchTr.planeNormal[0] * 0.5 : ARC_P1[0];
  ARC_CUR[1] = launchTr.hit ? launchTr.endpos[1] + launchTr.planeNormal[1] * 0.5 : ARC_P1[1];
  ARC_CUR[2] = launchTr.hit ? launchTr.endpos[2] + launchTr.planeNormal[2] * 0.5 : ARC_P1[2];

  const launchOrigin: Vec3 = [ARC_CUR[0], ARC_CUR[1], ARC_CUR[2]];
  let vx = fx * PRACTICE_GRENADE_THROW_SPEED + pvx * 0.45;
  let vy = fy * PRACTICE_GRENADE_THROW_SPEED + pvy * 0.45;
  let vz = fz * PRACTICE_GRENADE_THROW_SPEED + PRACTICE_GRENADE_UP_BOOST + pvz * 0.25;
  const launchVelocity: Vec3 = [vx, vy, vz];

  const points: Vec3[] = [cloneVec3(launchOrigin)];
  const bounces: GrenadeBouncePoint[] = [];

  let hasBounceNormal = false;
  let hasWallBounce = false;
  let lastBankNX = 0;
  let lastBankNY = 0;
  let lastBankNZ = 1;

  const totalSteps = Math.max(1, Math.ceil(fuseMs / (SIM_DT * 1000)));
  const stepMs = SIM_DT * 1000;

  for (let step = 1; step <= totalSteps; step++) {
    vz -= PRACTICE_GRENADE_GRAVITY * SIM_DT;

    ARC_NEXT[0] = ARC_CUR[0] + vx * SIM_DT;
    ARC_NEXT[1] = ARC_CUR[1] + vy * SIM_DT;
    ARC_NEXT[2] = ARC_CUR[2] + vz * SIM_DT;

    const tr = collider.traceBoxInto(
      GRENADE_MINS,
      GRENADE_MAXS,
      ARC_CUR,
      ARC_NEXT,
      MASK_SHOT,
      ARC_TR,
    );

    let bouncedThisStep = false;
    if (tr.hit) {
      const nx = tr.planeNormal[0];
      const ny = tr.planeNormal[1];
      const nz = tr.planeNormal[2];
      ARC_CUR[0] = tr.endpos[0] + nx * 0.25;
      ARC_CUR[1] = tr.endpos[1] + ny * 0.25;
      ARC_CUR[2] = tr.endpos[2] + nz * 0.25;

      const vn = vx * nx + vy * ny + vz * nz;
      if (vn < 0) {
        const isWallSurface = Math.abs(nz) < 0.7;
        if (isWallSurface || !hasWallBounce) {
          lastBankNX = nx;
          lastBankNY = ny;
          lastBankNZ = nz;
          hasBounceNormal = true;
          if (isWallSurface) hasWallBounce = true;
        }

        const impactSpeed = Math.abs(vn);
        if (impactSpeed > 18) {
          bounces.push({
            origin: [ARC_CUR[0], ARC_CUR[1], ARC_CUR[2]],
            normal: [nx, ny, nz],
            timeMs: Math.round(step * stepMs),
            isWallBounce: isWallSurface,
            impactSpeed: Math.round(impactSpeed * 10) / 10,
          });
          bouncedThisStep = true;
        }

        const k = (1 + PRACTICE_GRENADE_RESTITUTION) * vn; // 1.58 * vn
        vx -= k * nx;
        vy -= k * ny;
        vz -= k * nz;
        if (nz > 0.7) {
          vx *= PRACTICE_GRENADE_FLOOR_DAMP;
          vy *= PRACTICE_GRENADE_FLOOR_DAMP;
          if (Math.abs(vz) < 42 && vx * vx + vy * vy < 400) {
            vx = 0;
            vy = 0;
            vz = 0;
          }
        }
      }
    } else {
      ARC_CUR[0] = ARC_NEXT[0];
      ARC_CUR[1] = ARC_NEXT[1];
      ARC_CUR[2] = ARC_NEXT[2];
    }

    if (bouncedThisStep || step % sampleStride === 0 || step === totalSteps) {
      const prev = points[points.length - 1];
      const dx = ARC_CUR[0] - prev[0];
      const dy = ARC_CUR[1] - prev[1];
      const dz = ARC_CUR[2] - prev[2];
      if (bouncedThisStep || step === totalSteps || dx * dx + dy * dy + dz * dz > 1) {
        points.push([ARC_CUR[0], ARC_CUR[1], ARC_CUR[2]]);
      }
    }
  }

  return {
    kind,
    launchOrigin,
    launchVelocity,
    fuseMs,
    points,
    bounces,
    firstBounce: bounces.length > 0 ? bounces[0] : null,
    hasWallBounce,
    detonation: {
      origin: [ARC_CUR[0], ARC_CUR[1], ARC_CUR[2]],
      radius: kind === 'smoke' ? PRACTICE_SMOKE_RADIUS : PRACTICE_GRENADE_BURST_RADIUS,
      timeMs: Math.round(totalSteps * stepMs),
      isBankShot: hasWallBounce,
      bankAxis: hasBounceNormal ? [lastBankNX, lastBankNY, lastBankNZ] : null,
    },
    stepsSimulated: totalSteps,
  };
}

// ---------------------------------------------------------------------------
// 4. Unified Practice Mode Controller Facade
// ---------------------------------------------------------------------------

export class PracticeModeController {
  readonly checkpoints: JumpCheckpointManager;
  readonly courses: RolloutCourseTracker;
  private enabled = false;
  private activeMapName = '';
  private mapCourses: PracticeCourseDef[] = [];
  private activeCourseIdx = 0;
  private grenadePreviewEnabled = true;

  constructor(options: { storage?: StorageLike | null; nowMs?: () => number } = {}) {
    this.checkpoints = new JumpCheckpointManager(options);
    this.courses = new RolloutCourseTracker(options);
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      this.courses.resetRun();
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setGrenadePreviewEnabled(enabled: boolean): void {
    this.grenadePreviewEnabled = enabled;
  }

  isGrenadePreviewEnabled(): boolean {
    return this.grenadePreviewEnabled;
  }

  loadMap(map: BspMapData): readonly PracticeCourseDef[] {
    this.activeMapName = normalizeMapKey(map.name);
    this.mapCourses = buildMapPracticeCourses(map);
    this.activeCourseIdx = 0;
    if (this.mapCourses.length > 0) {
      this.courses.armCourse(this.mapCourses[0]);
    } else {
      this.courses.resetRun();
    }
    return this.mapCourses;
  }

  getMapCourses(): readonly PracticeCourseDef[] {
    return this.mapCourses;
  }

  selectCourse(courseId: string): RolloutRunStatus | null {
    const idx = this.mapCourses.findIndex((c) => c.id === courseId);
    if (idx < 0) return null;
    this.activeCourseIdx = idx;
    return this.courses.armCourse(this.mapCourses[idx]);
  }

  cycleCourse(delta: 1 | -1 = 1): RolloutRunStatus | null {
    if (this.mapCourses.length === 0) return null;
    this.activeCourseIdx = (this.activeCourseIdx + delta + this.mapCourses.length) % this.mapCourses.length;
    return this.courses.armCourse(this.mapCourses[this.activeCourseIdx]);
  }

  saveCheckpoint(input: CheckpointSaveInput, slot?: number, mapName?: string): JumpCheckpoint {
    return this.checkpoints.saveCheckpoint(mapName ?? this.activeMapName, input, slot);
  }

  restoreCheckpoint(slot?: number, mapName?: string): RestoredCheckpointPose | null {
    const restored = this.checkpoints.restoreCheckpoint(mapName ?? this.activeMapName, slot);
    if (restored) {
      // Reset active rollout timer on teleport so checkpoints cannot cheese PB splits!
      this.courses.resetRun();
    }
    return restored;
  }

  clearCheckpoints(mapName?: string): void {
    this.checkpoints.clearCheckpoints(mapName ?? this.activeMapName);
  }

  stepCourse(input: RolloutStepInput): RolloutRunStatus {
    return this.courses.step(input);
  }

  sampleActiveGhost(elapsedMs?: number): Vec3 | null {
    return this.courses.sampleActiveGhost(elapsedMs);
  }

  previewGrenadeArc(collider: BspCollider, input: GrenadeArcPreviewInput): GrenadeArcPreviewResult {
    return computeGrenadeArcPreview(collider, input);
  }
}

// ---------------------------------------------------------------------------
// 5. Phase 2 Session Facade (Zero-Boilerplate Wiring for main.ts + HUD + VFX!)
// ---------------------------------------------------------------------------

export interface PracticeSessionSnapshot {
  enabled: boolean;
  mapName: string;
  courses: readonly PracticeCourseDef[];
  activeCourseId: string;
  run: RolloutRunStatus;
  checkpoints: readonly JumpCheckpoint[];
  activeCheckpointSlot: number | null;
  arcPreviewEnabled: boolean;
  activeArcPreview: GrenadeArcPreviewResult | null;
}

/**
 * Thin session-level facade wrapping `JumpCheckpointManager`, `RolloutCourseTracker`,
 * `buildMapPracticeCourses`, and `computeGrenadeArcPreview` alongside `enabled` &
 * `arcPreviewEnabled` flags so client `main.ts` integration takes ~25–30 clean lines!
 */
export class PracticeSessionController {
  readonly checkpoints: JumpCheckpointManager;
  readonly courses: RolloutCourseTracker;

  private _enabled = false;
  private _arcPreviewEnabled = true;
  private activeMapName = '';
  private mapCourses: PracticeCourseDef[] = [];
  private activeCourseIdx = 0;
  private lastArcPreview: GrenadeArcPreviewResult | null = null;

  constructor(options: { storage?: StorageLike | null; nowMs?: () => number } = {}) {
    this.checkpoints = new JumpCheckpointManager(options);
    this.courses = new RolloutCourseTracker(options);
  }

  get enabled(): boolean {
    return this._enabled;
  }

  get arcPreviewEnabled(): boolean {
    return this._arcPreviewEnabled;
  }

  get mapName(): string {
    return this.activeMapName;
  }

  enter(map?: BspMapData): PracticeSessionSnapshot {
    this._enabled = true;
    this.lastArcPreview = null;
    if (map) {
      this.loadMap(map);
    } else if (this.mapCourses.length > 0 && !this.courses.getActiveCourse()) {
      this.courses.armCourse(this.mapCourses[this.activeCourseIdx] ?? this.mapCourses[0]);
    }
    return this.getSnapshot();
  }

  exit(): PracticeSessionSnapshot {
    this._enabled = false;
    this.lastArcPreview = null;
    this.courses.resetRun();
    return this.getSnapshot();
  }

  setEnabled(enabled: boolean): PracticeSessionSnapshot {
    return enabled ? this.enter() : this.exit();
  }

  setArcPreviewEnabled(enabled: boolean): boolean {
    this._arcPreviewEnabled = enabled;
    if (!enabled) {
      this.lastArcPreview = null;
    }
    return this._arcPreviewEnabled;
  }

  toggleArcPreview(): boolean {
    return this.setArcPreviewEnabled(!this._arcPreviewEnabled);
  }

  loadMap(map: BspMapData): readonly PracticeCourseDef[] {
    this.activeMapName = normalizeMapKey(map.name);
    this.mapCourses = buildMapPracticeCourses(map);
    this.activeCourseIdx = 0;
    this.lastArcPreview = null;
    if (this.mapCourses.length > 0) {
      this.courses.armCourse(this.mapCourses[0]);
    } else {
      this.courses.resetRun();
    }
    return this.mapCourses;
  }

  getMapCourses(): readonly PracticeCourseDef[] {
    return this.mapCourses;
  }

  getActiveCourse(): PracticeCourseDef | null {
    return this.courses.getActiveCourse();
  }

  selectCourse(courseId: string): RolloutRunStatus | null {
    const idx = this.mapCourses.findIndex((c) => c.id === courseId);
    if (idx < 0) return null;
    this.activeCourseIdx = idx;
    return this.courses.armCourse(this.mapCourses[idx]);
  }

  cycleCourse(delta: 1 | -1 = 1): RolloutRunStatus | null {
    if (this.mapCourses.length === 0) return null;
    this.activeCourseIdx = (this.activeCourseIdx + delta + this.mapCourses.length) % this.mapCourses.length;
    return this.courses.armCourse(this.mapCourses[this.activeCourseIdx]);
  }

  resetRun(): RolloutRunStatus {
    return this.courses.resetRun();
  }

  saveCheckpoint(input: CheckpointSaveInput, slot?: number): JumpCheckpoint {
    return this.checkpoints.saveCheckpoint(this.activeMapName, input, slot);
  }

  restoreCheckpoint(slot?: number): RestoredCheckpointPose | null {
    const restored = this.checkpoints.restoreCheckpoint(this.activeMapName, slot);
    if (restored) {
      // Anti-cheese: reset active split run whenever player teleports to a checkpoint!
      this.courses.resetRun();
    }
    return restored;
  }

  cycleCheckpoint(delta: 1 | -1 = 1): JumpCheckpoint | null {
    return this.checkpoints.cycleCheckpoint(this.activeMapName, delta);
  }

  clearCheckpoints(): void {
    this.checkpoints.clearCheckpoints(this.activeMapName);
  }

  listCheckpoints(): JumpCheckpoint[] {
    return this.checkpoints.listCheckpoints(this.activeMapName);
  }

  step(input: RolloutStepInput): RolloutRunStatus {
    if (!this._enabled) {
      return this.courses.getStatus();
    }
    return this.courses.step(input);
  }

  updateGrenadePreview(
    collider: BspCollider | null,
    input: GrenadeArcPreviewInput | null,
  ): GrenadeArcPreviewResult | null {
    if (!this._enabled || !this._arcPreviewEnabled || !collider || !input) {
      this.lastArcPreview = null;
      return null;
    }
    this.lastArcPreview = computeGrenadeArcPreview(collider, input);
    return this.lastArcPreview;
  }

  getActiveArcPreview(): GrenadeArcPreviewResult | null {
    return this._enabled && this._arcPreviewEnabled ? this.lastArcPreview : null;
  }

  getPersonalBest(courseId?: string): CoursePersonalBest | null {
    const targetId = courseId ?? this.courses.getActiveCourse()?.id;
    if (!targetId || !this.activeMapName) return null;
    return this.courses.getPersonalBest(this.activeMapName, targetId);
  }

  getActiveGhostTrail(): readonly GhostSample[] {
    const pb = this.getPersonalBest();
    return pb ? pb.ghostTrail : [];
  }

  sampleActiveGhost(elapsedMs?: number): Vec3 | null {
    return this.courses.sampleActiveGhost(elapsedMs);
  }

  getSnapshot(): PracticeSessionSnapshot {
    const activeCourse = this.courses.getActiveCourse();
    return {
      enabled: this._enabled,
      mapName: this.activeMapName,
      courses: this.mapCourses,
      activeCourseId: activeCourse?.id ?? '',
      run: this.courses.getStatus(),
      checkpoints: this.checkpoints.listCheckpoints(this.activeMapName),
      activeCheckpointSlot: this.checkpoints.getActiveSlot(this.activeMapName),
      arcPreviewEnabled: this._arcPreviewEnabled,
      activeArcPreview: this.getActiveArcPreview(),
    };
  }
}
