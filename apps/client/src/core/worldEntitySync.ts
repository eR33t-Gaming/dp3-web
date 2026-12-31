/**
 * Pure, zero-GC-in-steady-state world-prop & dynamic-BSP synchronization
 * controller for live matches and `.dm2`/`.dp3demo` replay sessions.
 *
 * Imports ONLY from `@dp3/bsp` and `@dp3/sim` (zero Three.js, DOM, audio,
 * render, or visuals runtime imports) so it stays 100% headless-testable and
 * preserves Vite's zero-circular-chunk DAG.
 */

import {
  MASK_SHOT,
  getTeamColor,
  type BspCollider,
  type BspMapData,
  type TeamColor,
  type TeamColorsMap,
  type TeamId,
  type TraceResult,
  type Vec3,
} from '@dp3/bsp';
import {
  isPickupAvailable,
  type BreakableShatterEvent,
  type BreakableSnapshot,
  type DoorSnapshot,
  type DroppedItemSnapshot,
  type FlagSnapshot,
  type PlatColliderBox,
  type PlatSnapshot,
  type PlayerSnapshot,
  type WorldSnapshot,
} from '@dp3/sim';

export const DEFAULT_WORLD_Q2_TO_METERS = 1 / 32;
export const FLAG_FLOOR_Z_CACHE_CAP = 256;
export const DROP_FLOOR_Z_CACHE_CAP = 128;
export const FLAG_BASE_STATE_POOL_SIZE = 8;

export interface WorldFlagMeshHandle {
  visible: boolean;
  position: {
    set(x: number, y: number, z: number): unknown;
  };
  userData?: {
    flagMaterial?: {
      update?(dtSec: number): void;
    };
  };
}

export interface WorldFlagBaseState {
  id: string;
  team: 0 | TeamId;
  flagState: 'home' | 'carried' | 'dropped';
  isScoreTarget: boolean;
  color: TeamColor | 'neutral';
}

export interface WorldContactShadowsSink {
  pushShadowQ2(
    originQ2: readonly [number, number, number],
    floorZQ2: number,
    radiusM: number,
    alpha: number,
  ): boolean;
  clear?(): void;
}

export interface WorldPickupsSink {
  setMap(map: BspMapData, collider?: BspCollider | null): void;
  update(dtSec: number, pickupMask?: number[], teamColors?: TeamColorsMap): void;
}

export interface WorldDroppedGearSink {
  setMap(map: BspMapData | null | undefined, collider?: BspCollider | null): void;
  syncDrops(items: ReadonlyArray<DroppedItemSnapshot> | null | undefined, dtSec: number): void;
  syncEliminationMarkers(
    players: ReadonlyArray<PlayerSnapshot> | null | undefined,
    dtSec?: number,
    teamColors?: TeamColorsMap,
  ): void;
  clear?(): void;
}

export interface WorldPlatSceneSink {
  updatePlats(plats: readonly PlatSnapshot[] | undefined): void;
}

export interface WorldBspEntitiesSink<TScene = never> {
  bindBspScene(built: TScene | null | undefined, map?: BspMapData | null): void;
  syncDoors(doors: readonly DoorSnapshot[] | null | undefined, dtSec: number): void;
  syncBreakables(breakables: readonly BreakableSnapshot[] | null | undefined, dtSec: number): void;
  processShatterEvents(events: readonly BreakableShatterEvent[] | null | undefined): number;
}

export interface WorldEntitySyncBridge<TScene extends WorldPlatSceneSink = WorldPlatSceneSink> {
  createFlagMesh(color: TeamColor): WorldFlagMeshHandle;
  addFlagMesh(mesh: WorldFlagMeshHandle): void;
  removeFlagMesh(mesh: WorldFlagMeshHandle): void;
  syncFlagBaseStates?(states: readonly WorldFlagBaseState[]): void;
  resolveFloorZQ2?(
    map: BspMapData,
    x: number,
    y: number,
    startZ: number,
    endZ: number,
    fallbackZ: number,
  ): number;
  pickups?: WorldPickupsSink | null;
  droppedGear?: WorldDroppedGearSink | null;
  worldEntities?: WorldBspEntitiesSink<TScene> | WorldBspEntitiesSink<never> | null;
  /** Quake II units -> meters scale (defaults to `1 / 32`). */
  q2ToMeters?: number;
}

interface PlatInterpTrack {
  prevZ: number;
  nextZ: number;
  snap: PlatSnapshot;
}

// Pre-allocated scratch buffers for zero-GC `resolveDefaultFloorZQ2`
const SCRATCH_FLOOR_START: Vec3 = [0, 0, 0];
const SCRATCH_FLOOR_END: Vec3 = [0, 0, 0];
const SCRATCH_FLOOR_TRACE: TraceResult = {
  fraction: 1,
  endpos: [0, 0, 0],
  planeNormal: [0, 0, 1],
  surfaceFlags: 0,
  contents: 0,
  startsolid: false,
  allsolid: false,
  hit: false,
};

function clampNum(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Builds the deterministic `(id, team, color)` mesh cache key for world flags
 * (`${fl.id}:${fl.team}:${color}`, using `'yellow'` for neutral `team === 0`),
 * safe for both live matches and `.dm2` team-color swaps.
 */
export function buildWorldFlagMeshKey(
  fl: Pick<FlagSnapshot, 'id' | 'team'>,
  teamColors: TeamColorsMap,
): { key: string; color: TeamColor } {
  const color: TeamColor = fl.team === 0 ? 'yellow' : getTeamColor(teamColors, fl.team);
  return {
    key: `${fl.id}:${fl.team}:${color}`,
    color,
  };
}

/**
 * Resolves the carried back-flag color for live and `.dm2` players carrying a flag.
 * Returns `null` when the player is not carrying any flag.
 */
export function resolveCarriedFlagColor(
  player: Pick<PlayerSnapshot, 'id' | 'carryingFlagId'>,
  flags: readonly FlagSnapshot[],
  teamColors: TeamColorsMap,
): TeamColor | null {
  if (!player.carryingFlagId) return null;
  for (let i = 0; i < flags.length; i++) {
    const fl = flags[i];
    if (fl.id === player.carryingFlagId || fl.carrierId === player.id) {
      return fl.team !== 0 ? getTeamColor(teamColors, fl.team) : 'yellow';
    }
  }
  return 'yellow';
}

/**
 * Traces downward through `collider` using pre-allocated scratch vectors and
 * `TraceResult` (zero per-call heap allocations).
 */
export function resolveDefaultFloorZQ2(
  collider: BspCollider | null,
  x: number,
  y: number,
  startZ: number,
  endZ: number,
  fallbackZ: number,
): number {
  if (!collider) return fallbackZ;
  SCRATCH_FLOOR_START[0] = x;
  SCRATCH_FLOOR_START[1] = y;
  SCRATCH_FLOOR_START[2] = startZ;
  SCRATCH_FLOOR_END[0] = x;
  SCRATCH_FLOOR_END[1] = y;
  SCRATCH_FLOOR_END[2] = endZ;
  const tr = collider.traceRayInto(
    SCRATCH_FLOOR_START,
    SCRATCH_FLOOR_END,
    MASK_SHOT,
    SCRATCH_FLOOR_TRACE,
  );
  if (tr.hit && !tr.startsolid) {
    return tr.endpos[2];
  }
  return fallbackZ;
}

export class WorldEntitySyncController<TScene extends WorldPlatSceneSink = WorldPlatSceneSink> {
  private readonly bridge: WorldEntitySyncBridge<TScene>;
  private readonly q2ToMeters: number;

  private currentMap: BspMapData | null = null;
  private loadedMapName = '';
  private currentCollider: BspCollider | null = null;
  private worldScene: TScene | null = null;

  // World flag meshes & grounded floor caches
  private readonly flagMeshes = new Map<string, WorldFlagMeshHandle>();
  private readonly seenFlagKeys = new Set<string>();
  private readonly flagFloorZCache = new Map<string, number>();
  private readonly dropFloorZCache = new Map<number, number>();
  private pickupFloorZCache: Float32Array = new Float32Array(0);

  // Zero-GC pooled func_plat interpolation tracks
  private readonly platTracks: PlatInterpTrack[] = [];
  private readonly interpPlats: PlatSnapshot[] = [];
  private prevPlatSnapAtPerfMs = 0;
  private currPlatSnapAtPerfMs = 0;

  // Zero-GC pooled dynamic collider boxes (plats + doors + unbroken breakables)
  private readonly dynamicColliderPool: PlatColliderBox[] = [];
  private readonly activeDynamicBoxes: PlatColliderBox[] = [];

  // Zero-GC pre-allocated flag base beacon state pool
  private readonly flagBaseStatesPool: WorldFlagBaseState[];
  private readonly flagBaseStatesOut: WorldFlagBaseState[] = [];

  // Pre-allocated scratch buffers for shadow & actor raycasts
  private readonly shadowOriginQ2: Vec3 = [0, 0, 0];
  private readonly actorRayStartQ2: Vec3 = [0, 0, 0];
  private readonly actorRayEndQ2: Vec3 = [0, 0, 0];
  private readonly actorRayTrace: TraceResult = {
    fraction: 1,
    endpos: [0, 0, 0],
    planeNormal: [0, 0, 1],
    surfaceFlags: 0,
    contents: 0,
    startsolid: false,
    allsolid: false,
    hit: false,
  };

  constructor(bridge: WorldEntitySyncBridge<TScene>) {
    this.bridge = bridge;
    this.q2ToMeters =
      typeof bridge.q2ToMeters === 'number' &&
      Number.isFinite(bridge.q2ToMeters) &&
      bridge.q2ToMeters > 0
        ? bridge.q2ToMeters
        : DEFAULT_WORLD_Q2_TO_METERS;

    this.flagBaseStatesPool = new Array<WorldFlagBaseState>(FLAG_BASE_STATE_POOL_SIZE);
    for (let i = 0; i < FLAG_BASE_STATE_POOL_SIZE; i++) {
      this.flagBaseStatesPool[i] = {
        id: '',
        team: 0,
        flagState: 'home',
        isScoreTarget: false,
        color: 'neutral',
      };
    }
  }

  /**
   * Resets map-scoped meshes/caches/tracks, precomputes `pickupFloorZCache`,
   * and binds pickups, dropped gear, and dynamic BSP entities for the new map.
   */
  public onMapLoaded(
    map: BspMapData,
    collider: BspCollider | null,
    worldScene: TScene | null,
  ): void {
    this.removeAllFlagMeshes();
    this.flagFloorZCache.clear();
    this.dropFloorZCache.clear();
    this.platTracks.length = 0;
    this.interpPlats.length = 0;
    this.prevPlatSnapAtPerfMs = 0;
    this.currPlatSnapAtPerfMs = 0;
    this.activeDynamicBoxes.length = 0;
    this.flagBaseStatesOut.length = 0;

    this.currentMap = map;
    this.loadedMapName = map.name;
    this.currentCollider = collider;
    this.worldScene = worldScene;

    const pickups = map.pickups;
    const count = pickups ? pickups.length : 0;
    this.pickupFloorZCache = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      const p = pickups[i];
      this.pickupFloorZCache[i] = this.resolveMapFloorZQ2(
        map,
        p.origin[0],
        p.origin[1],
        p.origin[2] + 8,
        p.origin[2] - 72,
        p.origin[2],
      );
    }

    this.bridge.pickups?.setMap(map, collider);
    this.bridge.droppedGear?.setMap(map, collider);
    if (this.bridge.worldEntities) {
      (this.bridge.worldEntities as WorldBspEntitiesSink<TScene>).bindBspScene(worldScene, map);
    }
  }

  /**
   * Ingests latest snapshot `func_plat` targets into the zero-GC pooled
   * interpolation tracks for smooth 180 Hz lift motion.
   */
  public syncPlatTargets(
    plats: readonly PlatSnapshot[] | undefined,
    nowPerfMs: number,
  ): void {
    const count = plats ? plats.length : 0;
    if (count === 0) {
      this.interpPlats.length = 0;
      return;
    }

    this.prevPlatSnapAtPerfMs =
      this.currPlatSnapAtPerfMs > 0 ? this.currPlatSnapAtPerfMs : nowPerfMs - 15.625;
    this.currPlatSnapAtPerfMs = nowPerfMs;

    while (this.platTracks.length < count) {
      this.platTracks.push({
        prevZ: 0,
        nextZ: 0,
        snap: {
          id: '',
          modelIndex: 0,
          origin: [0, 0, 0],
          mins: [0, 0, 0],
          maxs: [0, 0, 0],
          zOffset: 0,
          state: 'bottom',
        },
      });
    }

    this.interpPlats.length = count;
    for (let i = 0; i < count; i++) {
      const src = plats![i];
      const tr = this.platTracks[i];
      const dst = tr.snap;
      const samePlat = dst.modelIndex === src.modelIndex && dst.id === src.id;
      tr.prevZ = samePlat ? tr.nextZ : src.zOffset;
      tr.nextZ = src.zOffset;
      dst.id = src.id;
      dst.modelIndex = src.modelIndex;
      dst.state = src.state;
      dst.zOffset = src.zOffset;
      dst.origin[0] = src.origin[0];
      dst.origin[1] = src.origin[1];
      dst.origin[2] = src.origin[2];
      dst.mins[0] = src.mins[0];
      dst.mins[1] = src.mins[1];
      dst.mins[2] = src.mins[2];
      dst.maxs[0] = src.maxs[0];
      dst.maxs[1] = src.maxs[1];
      dst.maxs[2] = src.maxs[2];
      this.interpPlats[i] = dst;
    }
  }

  /**
   * Advances smooth `zOffset` interpolation for all active `func_plat` lifts
   * and uploads them to `worldScene.updatePlats(...)`.
   */
  public updateInterpolatedPlats(
    nowPerfMs: number,
    fallbackPlats?: readonly PlatSnapshot[],
  ): void {
    const scene = this.worldScene;
    if (!scene) return;
    const count = this.interpPlats.length;
    if (count === 0) {
      scene.updatePlats(fallbackPlats);
      return;
    }
    this.evaluatePlatInterpolation(nowPerfMs);
    scene.updatePlats(this.interpPlats);
  }

  /**
   * Returns a reused, zero-GC pooled array of dynamic `PlatColliderBox`es
   * covering interpolated `plats` (with `velocityZ`), sliding `doors`, and
   * unbroken `breakables` for client-side prediction & collision.
   */
  public getDynamicColliderBoxes(
    snap: WorldSnapshot | null,
    nowPerfMs?: number,
  ): readonly PlatColliderBox[] {
    let outIdx = 0;

    if (nowPerfMs !== undefined && this.interpPlats.length > 0) {
      this.evaluatePlatInterpolation(nowPerfMs);
    }

    const spanSec = Math.max(
      0.01,
      (this.currPlatSnapAtPerfMs - this.prevPlatSnapAtPerfMs) * 0.001,
    );

    if (this.interpPlats.length > 0) {
      for (let i = 0; i < this.interpPlats.length; i++) {
        const p = this.interpPlats[i];
        const tr = this.platTracks[i];
        const box = this.acquireColliderBox(outIdx++);
        box.id = p.id;
        box.mins[0] = p.mins[0];
        box.mins[1] = p.mins[1];
        box.mins[2] = p.mins[2] + p.zOffset;
        box.maxs[0] = p.maxs[0];
        box.maxs[1] = p.maxs[1];
        box.maxs[2] = p.maxs[2] + p.zOffset;
        box.velocityZ = tr ? (tr.nextZ - tr.prevZ) / spanSec : 0;
      }
    } else if (snap?.plats && snap.plats.length > 0) {
      const plats = snap.plats;
      for (let i = 0; i < plats.length; i++) {
        const p = plats[i];
        const box = this.acquireColliderBox(outIdx++);
        box.id = p.id;
        box.mins[0] = p.mins[0];
        box.mins[1] = p.mins[1];
        box.mins[2] = p.mins[2] + p.zOffset;
        box.maxs[0] = p.maxs[0];
        box.maxs[1] = p.maxs[1];
        box.maxs[2] = p.maxs[2] + p.zOffset;
        box.velocityZ = 0;
      }
    }

    const doors = snap?.doors;
    if (doors && doors.length > 0) {
      for (let i = 0; i < doors.length; i++) {
        const d = doors[i];
        const box = this.acquireColliderBox(outIdx++);
        box.id = d.id;
        box.mins[0] = d.mins[0] + d.originOffset[0];
        box.mins[1] = d.mins[1] + d.originOffset[1];
        box.mins[2] = d.mins[2] + d.originOffset[2];
        box.maxs[0] = d.maxs[0] + d.originOffset[0];
        box.maxs[1] = d.maxs[1] + d.originOffset[1];
        box.maxs[2] = d.maxs[2] + d.originOffset[2];
        box.velocityZ = 0;
      }
    }

    const breakables = snap?.breakables;
    if (breakables && breakables.length > 0) {
      for (let i = 0; i < breakables.length; i++) {
        const b = breakables[i];
        if (b.broken) continue;
        const box = this.acquireColliderBox(outIdx++);
        box.id = b.id;
        box.mins[0] = b.mins[0];
        box.mins[1] = b.mins[1];
        box.mins[2] = b.mins[2];
        box.maxs[0] = b.maxs[0];
        box.maxs[1] = b.maxs[1];
        box.maxs[2] = b.maxs[2];
        box.velocityZ = 0;
      }
    }

    this.activeDynamicBoxes.length = outIdx;
    for (let i = 0; i < outIdx; i++) {
      this.activeDynamicBoxes[i] = this.dynamicColliderPool[i];
    }
    return this.activeDynamicBoxes;
  }

  /**
   * Resolves grounded Q2 floor Z for static (`'home'`) or `'dropped'` flags
   * using a bounded 256-entry cache (0 raycasts in steady state).
   */
  public resolveFlagFloorZQ2(fl: FlagSnapshot): number {
    const qx = fl.origin[0];
    const qy = fl.origin[1];
    const qz = fl.origin[2];
    if (!this.currentMap || (fl.state !== 'home' && fl.state !== 'dropped')) {
      return qz;
    }

    const cacheKey = `${this.loadedMapName}|${Math.round(qx)}|${Math.round(qy)}|${Math.round(qz)}`;
    const cached = this.flagFloorZCache.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }

    const groundedZ = this.resolveMapFloorZQ2(
      this.currentMap,
      qx,
      qy,
      qz + 8,
      qz - 72,
      qz,
    );
    if (this.flagFloorZCache.size >= FLAG_FLOOR_Z_CACHE_CAP) {
      this.flagFloorZCache.clear();
    }
    this.flagFloorZCache.set(cacheKey, groundedZ);
    return groundedZ;
  }

  /**
   * Zero-GC raycast resolving the floor Z beneath an airborne actor or prop.
   */
  public resolveActorFloorZQ2(
    qx: number,
    qy: number,
    feetZ: number,
    onGround: boolean,
  ): number {
    if (onGround || !this.currentCollider) return feetZ;
    this.actorRayStartQ2[0] = qx;
    this.actorRayStartQ2[1] = qy;
    this.actorRayStartQ2[2] = feetZ + 4;
    this.actorRayEndQ2[0] = qx;
    this.actorRayEndQ2[1] = qy;
    this.actorRayEndQ2[2] = feetZ - 104;
    const tr = this.currentCollider.traceRayInto(
      this.actorRayStartQ2,
      this.actorRayEndQ2,
      MASK_SHOT,
      this.actorRayTrace,
    );
    if (tr.hit && !tr.startsolid) {
      return tr.endpos[2];
    }
    return feetZ - 128;
  }

  /**
   * Creates, positions, hides/shows, and optionally updates cloth animation on
   * all world flags keyed by `(id, team, color)` (safe for `.dm2` team swaps).
   */
  public syncWorldFlags(snap: WorldSnapshot, updateClothDtSec?: number): void {
    this.seenFlagKeys.clear();
    const flags = snap.flags;
    const scale = this.q2ToMeters;

    for (let i = 0; i < flags.length; i++) {
      const fl = flags[i];
      const { key: flagKey, color: teamColor } = buildWorldFlagMeshKey(fl, snap.teamColors);
      this.seenFlagKeys.add(flagKey);

      let mesh = this.flagMeshes.get(flagKey);
      if (!mesh) {
        mesh = this.bridge.createFlagMesh(teamColor);
        this.bridge.addFlagMesh(mesh);
        this.flagMeshes.set(flagKey, mesh);
      }

      mesh.visible = fl.state !== 'carried';
      const groundedZ = this.resolveFlagFloorZQ2(fl);
      mesh.position.set(fl.origin[0] * scale, groundedZ * scale, -fl.origin[1] * scale);

      if (mesh.visible && updateClothDtSec !== undefined) {
        mesh.userData?.flagMaterial?.update?.(updateClothDtSec);
      }
    }

    for (const [key, mesh] of this.flagMeshes.entries()) {
      if (!this.seenFlagKeys.has(key)) {
        mesh.visible = false;
      }
    }
  }

  /**
   * Updates pooled flag-base beacon states (`0` allocations in steady state)
   * and forwards them to `bridge.syncFlagBaseStates`.
   */
  public syncFlagBaseStates(snap: WorldSnapshot, mySnap?: PlayerSnapshot | null): void {
    if (!this.bridge.syncFlagBaseStates) return;
    const flags = snap.flags;
    const count = flags.length;

    while (this.flagBaseStatesPool.length < count) {
      this.flagBaseStatesPool.push({
        id: '',
        team: 0,
        flagState: 'home',
        isScoreTarget: false,
        color: 'neutral',
      });
    }

    this.flagBaseStatesOut.length = count;
    for (let i = 0; i < count; i++) {
      const fl = flags[i];
      const slot = this.flagBaseStatesPool[i];
      slot.id = fl.id;
      slot.team = fl.team;
      slot.flagState = fl.state;
      slot.isScoreTarget = Boolean(
        mySnap?.carryingFlagId && fl.team === mySnap.team && fl.state === 'home',
      );
      slot.color = fl.team === 0 ? 'neutral' : getTeamColor(snap.teamColors, fl.team);
      this.flagBaseStatesOut[i] = slot;
    }

    this.bridge.syncFlagBaseStates(this.flagBaseStatesOut);
  }

  /**
   * Per-snapshot live multiplayer sync: world flags, flag base beacons, and
   * discrete breakable shatter bursts.
   */
  public syncLiveSnapshot(snap: WorldSnapshot, mySnap?: PlayerSnapshot | null): void {
    this.syncWorldFlags(snap);
    this.syncFlagBaseStates(snap, mySnap);
    this.bridge.worldEntities?.processShatterEvents(snap.shatterEvents);
  }

  /**
   * Per-render-frame live sync: smooth 180 Hz plats, doors, breakables,
   * dropped gear, elimination markers, visible flag cloth animation, and pickups.
   */
  public syncLiveFrame(
    snap: WorldSnapshot | null,
    dtSec: number,
    nowPerfMs: number,
  ): void {
    this.updateInterpolatedPlats(nowPerfMs, snap?.plats);
    this.bridge.worldEntities?.syncDoors(snap?.doors, dtSec);
    this.bridge.worldEntities?.syncBreakables(snap?.breakables, dtSec);
    this.bridge.droppedGear?.syncDrops(snap?.droppedItems, dtSec);
    this.bridge.droppedGear?.syncEliminationMarkers(snap?.players, dtSec, snap?.teamColors);

    for (const fg of this.flagMeshes.values()) {
      if (!fg.visible) continue;
      fg.userData?.flagMaterial?.update?.(dtSec);
    }

    this.bridge.pickups?.update(dtSec, snap?.pickupMask, snap?.teamColors);
  }

  /**
   * Per-render-frame replay sync: shatter events, world flags with cloth update,
   * flag base beacons, direct interpolated `snap.plats`, doors, breakables,
   * dropped gear, elimination markers, and map pickups.
   */
  public syncReplayFrame(
    snap: WorldSnapshot,
    dtSec: number,
    povPlayer?: PlayerSnapshot | null,
  ): void {
    this.bridge.worldEntities?.processShatterEvents(snap.shatterEvents);
    this.syncWorldFlags(snap, dtSec);
    this.syncFlagBaseStates(snap, povPlayer ?? null);
    this.worldScene?.updatePlats(snap.plats);
    this.bridge.worldEntities?.syncDoors(snap.doors, dtSec);
    this.bridge.worldEntities?.syncBreakables(snap.breakables, dtSec);
    this.bridge.droppedGear?.syncDrops(snap.droppedItems, dtSec);
    this.bridge.droppedGear?.syncEliminationMarkers(snap.players, dtSec, snap.teamColors);
    this.bridge.pickups?.update(dtSec, snap.pickupMask, snap.teamColors);
  }

  /**
   * Submits zero-GC grounded contact shadows for uncarried flags, dropped gear,
   * and available map pickups.
   */
  public pushPropContactShadows(
    snap: WorldSnapshot | null,
    contactShadows: WorldContactShadowsSink,
  ): void {
    if (snap) {
      // 1. Uncarried world flags (cached static/dropped floor Z -> 0 raycasts steady state)
      const flags = snap.flags;
      for (let i = 0; i < flags.length; i++) {
        const fl = flags[i];
        if (fl.state === 'carried') continue;
        const floorZ = this.resolveFlagFloorZQ2(fl);
        this.shadowOriginQ2[0] = fl.origin[0];
        this.shadowOriginQ2[1] = fl.origin[1];
        this.shadowOriginQ2[2] = floorZ;
        contactShadows.pushShadowQ2(this.shadowOriginQ2, floorZ, 0.34, 0.72);
      }

      // 2. Dropped gear items (cached floor Z when grounded, raycast when airborne)
      const drops = snap.droppedItems;
      if (drops && drops.length > 0) {
        if (this.dropFloorZCache.size >= DROP_FLOOR_Z_CACHE_CAP) {
          this.dropFloorZCache.clear();
        }
        for (let i = 0; i < drops.length; i++) {
          const item = drops[i];
          let floorZ: number;
          if (item.grounded) {
            const cached = this.dropFloorZCache.get(item.id);
            if (cached !== undefined) {
              floorZ = cached;
            } else {
              floorZ = this.currentMap
                ? this.resolveMapFloorZQ2(
                    this.currentMap,
                    item.origin[0],
                    item.origin[1],
                    item.origin[2] + 8,
                    item.origin[2] - 48,
                    item.origin[2],
                  )
                : item.origin[2];
              if (this.dropFloorZCache.size >= DROP_FLOOR_Z_CACHE_CAP) {
                this.dropFloorZCache.clear();
              }
              this.dropFloorZCache.set(item.id, floorZ);
            }
          } else {
            floorZ = this.resolveActorFloorZQ2(
              item.origin[0],
              item.origin[1],
              item.origin[2],
              false,
            );
          }
          contactShadows.pushShadowQ2(item.origin, floorZ, 0.24, 0.62);
        }
      }
    }

    // 3. Available map pickups (precomputed floor Z cache -> 0 raycasts & 0 allocs)
    const pickups = this.currentMap?.pickups;
    if (pickups && pickups.length > 0 && this.pickupFloorZCache.length === pickups.length) {
      const mask = snap?.pickupMask;
      for (let i = 0; i < pickups.length; i++) {
        if (mask && !isPickupAvailable(mask, i)) continue;
        const p = pickups[i];
        const floorZ = this.pickupFloorZCache[i];
        this.shadowOriginQ2[0] = p.origin[0];
        this.shadowOriginQ2[1] = p.origin[1];
        this.shadowOriginQ2[2] = floorZ;
        if (!contactShadows.pushShadowQ2(this.shadowOriginQ2, floorZ, 0.26, 0.58)) {
          break;
        }
      }
    }
  }

  /**
   * Hides all active flag meshes and clears visible dropped gear / elim markers
   * cleanly during replay entry/exit or map transitions.
   */
  public hideFlagsAndDrops(): void {
    for (const fg of this.flagMeshes.values()) {
      fg.visible = false;
    }
    this.bridge.droppedGear?.syncDrops(null, 0);
    this.bridge.droppedGear?.syncEliminationMarkers(null, 0);
  }

  /**
   * Removes all cached flag meshes and resets all map-scoped state & caches.
   */
  public clear(): void {
    this.removeAllFlagMeshes();
    this.flagFloorZCache.clear();
    this.dropFloorZCache.clear();
    this.pickupFloorZCache = new Float32Array(0);
    this.platTracks.length = 0;
    this.interpPlats.length = 0;
    this.prevPlatSnapAtPerfMs = 0;
    this.currPlatSnapAtPerfMs = 0;
    this.activeDynamicBoxes.length = 0;
    this.flagBaseStatesOut.length = 0;
    this.currentMap = null;
    this.loadedMapName = '';
    this.currentCollider = null;
    this.worldScene = null;
    this.bridge.droppedGear?.clear?.();
  }

  public dispose(): void {
    this.clear();
  }

  public getFlagMeshCount(): number {
    return this.flagMeshes.size;
  }

  public getVisibleFlagMeshCount(): number {
    let visibleCount = 0;
    for (const fg of this.flagMeshes.values()) {
      if (fg.visible) visibleCount++;
    }
    return visibleCount;
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private removeAllFlagMeshes(): void {
    for (const fg of this.flagMeshes.values()) {
      this.bridge.removeFlagMesh(fg);
    }
    this.flagMeshes.clear();
    this.seenFlagKeys.clear();
  }

  private resolveMapFloorZQ2(
    map: BspMapData,
    x: number,
    y: number,
    startZ: number,
    endZ: number,
    fallbackZ: number,
  ): number {
    if (this.bridge.resolveFloorZQ2) {
      return this.bridge.resolveFloorZQ2(map, x, y, startZ, endZ, fallbackZ);
    }
    return resolveDefaultFloorZQ2(this.currentCollider, x, y, startZ, endZ, fallbackZ);
  }

  private evaluatePlatInterpolation(nowPerfMs: number): void {
    const count = this.interpPlats.length;
    if (count === 0) return;
    const spanMs = clampNum(this.currPlatSnapAtPerfMs - this.prevPlatSnapAtPerfMs, 10, 64);
    const interpAlpha = clampNum((nowPerfMs - this.currPlatSnapAtPerfMs) / spanMs, 0, 1);
    for (let i = 0; i < count; i++) {
      const tr = this.platTracks[i];
      tr.snap.zOffset = tr.prevZ + (tr.nextZ - tr.prevZ) * interpAlpha;
    }
  }

  private acquireColliderBox(idx: number): PlatColliderBox {
    let box = this.dynamicColliderPool[idx];
    if (!box) {
      box = {
        id: '',
        mins: [0, 0, 0],
        maxs: [0, 0, 0],
        velocityZ: 0,
      };
      this.dynamicColliderPool[idx] = box;
    }
    return box;
  }
}
