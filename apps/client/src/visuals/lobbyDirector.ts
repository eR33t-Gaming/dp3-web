import * as THREE from 'three/webgpu';
import {
  BspCollider,
  BspMapData,
  MASK_SHOT,
  TraceResult,
  Vec3,
  createTraceResult,
} from '@dp3/bsp';
import { PlayerSnapshot, WorldSnapshot } from '@dp3/sim';
import { q2ToThreeInto } from '../render/bspMesh.js';

export type LobbyTargetKind = 'flag_carrier' | 'firefight' | 'player' | 'map_center';

export interface LobbyDirectorOptions {
  /** Minimum seconds to stay on a target before switching (prevents erratic cuts). Default 4.5s. */
  minHoldSec?: number;
  /** Maximum seconds before allowing a rotation to another equally hot target. Default 11s. */
  maxHoldSec?: number;
  /** BSP wall/ceiling safety standoff in Quake 2 units (12u = 0.375m). */
  wallStandoffQ2?: number;
  /** Desired follow camera distance from tracked player in Quake 2 units. Default 188u (~5.9m). */
  playerOrbitRadiusQ2?: number;
  /** Desired height offset above tracked player in Quake 2 units. Default 78u (~2.4m). */
  playerOrbitHeightQ2?: number;
}

export interface LobbyDirectorStatus {
  targetKind: LobbyTargetKind;
  targetId: string | null;
  targetLabel: string;
  wallClamped: boolean;
  holdElapsedSec: number;
}

export interface RayTraceCollider {
  traceRayInto(start: Vec3, end: Vec3, contentMask: number, out: TraceResult): TraceResult;
}

export const LOBBY_CAM_STANDOFF_Q2 = 12; // 12u = 0.375m safety standoff from walls/ceilings/crates
export const LOBBY_DEFAULT_MIN_HOLD_SEC = 4.5;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Pure zero-allocation BSP sightline camera clamp.
 *
 * Traces from `targetQ2` to `desiredCamQ2` with `MASK_SHOT` and pulls the camera cleanly
 * in front of any obstructing wall, ceiling, or crate by at least `standoffQ2` (12u = 0.375m),
 * guaranteeing the lobby preview NEVER clips inside world geometry.
 *
 * @returns `true` if geometry obstructed the sightline and the camera was clamped.
 */
export function clampCameraToBspSightline(
  collider: RayTraceCollider | null,
  targetQ2: Vec3,
  desiredCamQ2: Vec3,
  outCamQ2: Vec3,
  scratchTrace: TraceResult,
  standoffQ2: number = LOBBY_CAM_STANDOFF_Q2,
): boolean {
  if (!collider) {
    outCamQ2[0] = desiredCamQ2[0];
    outCamQ2[1] = desiredCamQ2[1];
    outCamQ2[2] = desiredCamQ2[2];
    return false;
  }

  const dx = desiredCamQ2[0] - targetQ2[0];
  const dy = desiredCamQ2[1] - targetQ2[1];
  const dz = desiredCamQ2[2] - targetQ2[2];
  const dist = Math.hypot(dx, dy, dz);
  if (dist < 1e-3) {
    outCamQ2[0] = desiredCamQ2[0];
    outCamQ2[1] = desiredCamQ2[1];
    outCamQ2[2] = desiredCamQ2[2];
    return false;
  }

  const tr = collider.traceRayInto(targetQ2, desiredCamQ2, MASK_SHOT, scratchTrace);
  if (!tr.hit && !tr.startsolid) {
    outCamQ2[0] = desiredCamQ2[0];
    outCamQ2[1] = desiredCamQ2[1];
    outCamQ2[2] = desiredCamQ2[2];
    return false;
  }

  if (tr.startsolid) {
    outCamQ2[0] = targetQ2[0];
    outCamQ2[1] = targetQ2[1];
    outCamQ2[2] = targetQ2[2];
    return true;
  }

  const invDist = 1 / dist;
  const dirX = dx * invDist;
  const dirY = dy * invDist;
  const dirZ = dz * invDist;

  // Compute perpendicular-aware standoff along the already-verified clear ray segment [target, hitPos]
  const dirDotN = dirX * tr.planeNormal[0] + dirY * tr.planeNormal[1] + dirZ * tr.planeNormal[2];
  const hitDist = tr.fraction * dist;
  const cosIncidence = Math.max(0.45, Math.abs(dirDotN));
  const pullAlongRay = standoffQ2 / cosIncidence;
  const safeDist = Math.max(Math.min(hitDist * 0.5, 10), hitDist - pullAlongRay);

  outCamQ2[0] = targetQ2[0] + dirX * safeDist;
  outCamQ2[1] = targetQ2[1] + dirY * safeDist;
  outCamQ2[2] = targetQ2[2] + dirZ * safeDist;
  return true;
}

export interface ActionTargetSelection {
  player: PlayerSnapshot | null;
  kind: LobbyTargetKind;
}

/**
 * Zero-allocation target scoring helper (flag carriers -> active firefights -> moving players).
 */
export function selectActionDirectorTargetInto(
  snap: WorldSnapshot | null,
  currentTargetId: string | null,
  holdElapsedSec: number,
  minHoldSec: number,
  maxHoldSec: number,
  out: ActionTargetSelection,
): ActionTargetSelection {
  if (!snap || snap.players.length === 0) {
    out.player = null;
    out.kind = 'map_center';
    return out;
  }

  const players = snap.players;
  let currentAlive: PlayerSnapshot | null = null;
  let bestPlayer: PlayerSnapshot | null = null;
  let bestScore = -Infinity;
  let bestKind: LobbyTargetKind = 'player';
  let currentScore = -Infinity;
  let currentKind: LobbyTargetKind = 'player';

  const projs = snap.projectiles;
  const splats = snap.splats;

  for (let i = 0; i < players.length; i++) {
    const p = players[i];
    if (!p.alive) continue;

    let score = 10;
    let kind: LobbyTargetKind = 'player';

    // Priority 1: Active flag carrier!
    if (p.carryingFlagId) {
      score += 120;
      kind = 'flag_carrier';
    }

    // Priority 2: Active firefight (nearby opposing team players, active shots, or recent splats)
    let nearestEnemyDistSq = Infinity;
    for (let j = 0; j < players.length; j++) {
      if (i === j) continue;
      const other = players[j];
      if (!other.alive || other.team === p.team) continue;
      const ex = other.origin[0] - p.origin[0];
      const ey = other.origin[1] - p.origin[1];
      const ez = other.origin[2] - p.origin[2];
      const dSq = ex * ex + ey * ey + ez * ez;
      if (dSq < nearestEnemyDistSq) nearestEnemyDistSq = dSq;
    }

    if (nearestEnemyDistSq < 520 * 520) {
      const prox = 1 - Math.sqrt(nearestEnemyDistSq) / 520;
      score += 36 + prox * 34;
      if (kind !== 'flag_carrier') kind = 'firefight';
    }

    // Bonus for players actively firing or dodging live paintballs
    for (let k = 0; k < projs.length; k++) {
      const pr = projs[k];
      if (pr.ownerId === p.id) {
        score += 22;
        if (kind !== 'flag_carrier') kind = 'firefight';
        break;
      }
      const px = pr.origin[0] - p.origin[0];
      const py = pr.origin[1] - p.origin[1];
      const pz = pr.origin[2] - p.origin[2];
      if (px * px + py * py + pz * pz < 260 * 260) {
        score += 16;
        if (kind !== 'flag_carrier') kind = 'firefight';
        break;
      }
    }

    // Bonus for fresh splat combat near this player
    for (let s = 0; s < splats.length; s++) {
      const sp = splats[s];
      if (sp.shooterId === p.id || sp.hitPlayerId === p.id) {
        score += 28;
        if (kind !== 'flag_carrier') kind = 'firefight';
        break;
      }
    }

    // Reward momentum (active runners/strafe-jumpers look far more exciting than stationary campers)
    const speed2d = Math.hypot(p.velocity[0], p.velocity[1]);
    score += Math.min(20, speed2d * 0.055);

    // Slight preference for humans when otherwise tied
    if (!p.isBot) score += 6;

    if (p.id === currentTargetId) {
      currentAlive = p;
      currentScore = score;
      currentKind = kind;
    }

    if (score > bestScore) {
      bestScore = score;
      bestPlayer = p;
      bestKind = kind;
    }
  }

  if (!bestPlayer) {
    out.player = null;
    out.kind = 'map_center';
    return out;
  }

  // Respect minimum hold duration (~4.5s) while current target stays alive!
  if (currentAlive) {
    if (holdElapsedSec < minHoldSec) {
      out.player = currentAlive;
      out.kind = currentKind;
      return out;
    }
    // After minHold, only cut if new target is genuinely hotter OR maxHold elapsed with a strong alternate
    const significantlyHotter = bestPlayer.id !== currentAlive.id && bestScore > currentScore + 28;
    const overdueRotation = holdElapsedSec >= maxHoldSec && bestPlayer.id !== currentAlive.id && bestScore > currentScore - 8;
    if (!significantlyHotter && !overdueRotation) {
      out.player = currentAlive;
      out.kind = currentKind;
      return out;
    }
  }

  out.player = bestPlayer;
  out.kind = bestKind;
  return out;
}

/**
 * Pure target scoring helper (flag carriers -> active firefights -> moving players).
 * Exported for deterministic unit testing.
 */
export function selectActionDirectorTarget(
  snap: WorldSnapshot | null,
  currentTargetId: string | null,
  holdElapsedSec: number,
  minHoldSec: number = LOBBY_DEFAULT_MIN_HOLD_SEC,
  maxHoldSec = 11.0,
): ActionTargetSelection {
  return selectActionDirectorTargetInto(snap, currentTargetId, holdElapsedSec, minHoldSec, maxHoldSec, {
    player: null,
    kind: 'map_center',
  });
}

/**
 * Live Action-Director Lobby Camera with BSP Sightline Wall Clamp.
 *
 * Replaces static blind lobby orbit with an esports observer camera that tracks
 * live flag carriers and firefights, interpolates smoothly across cuts (min hold 4.5s),
 * and traces every camera vantage against `BspCollider` so it NEVER clips walls/crates.
 *
 * Zero per-frame heap allocations in `update()`.
 */
export class LobbyDirector {
  private readonly minHoldSec: number;
  private readonly maxHoldSec: number;
  private readonly wallStandoffQ2: number;
  private readonly playerOrbitRadiusQ2: number;
  private readonly playerOrbitHeightQ2: number;

  // Persistent state
  private currentTargetId: string | null = null;
  private currentTargetKind: LobbyTargetKind = 'map_center';
  private currentTargetLabel = 'ARENA OVERVIEW';
  private holdElapsedSec = 0;
  private deathLingerSec = 0;
  private orbitPhaseRad = 0.65;
  private wallAvoidBias = 0;
  private initialized = false;
  private lastWallClamped = false;

  // Preallocated Q2 scratch & smoothed coordinates (0 heap allocs per frame!)
  private readonly lastKnownTargetQ2: Vec3 = [0, 0, 96];
  private readonly desiredLookQ2: Vec3 = [0, 0, 96];
  private readonly desiredCamQ2: Vec3 = [300, 0, 260];
  private readonly clampedCamQ2: Vec3 = [300, 0, 260];
  private readonly smoothCamQ2: Vec3 = [300, 0, 260];
  private readonly smoothLookQ2: Vec3 = [0, 0, 96];
  private readonly probeEndQ2: Vec3 = [0, 0, 0];
  private readonly scratchTrace: TraceResult = createTraceResult();
  private readonly pickScratch: ActionTargetSelection = { player: null, kind: 'map_center' };
  private lastLabelTargetId: string | null = null;
  private lastLabelKind: LobbyTargetKind = 'map_center';
  private lastLabelMapTitle = '';

  readonly status: LobbyDirectorStatus = {
    targetKind: 'map_center',
    targetId: null,
    targetLabel: 'ARENA OVERVIEW',
    wallClamped: false,
    holdElapsedSec: 0,
  };

  constructor(options: LobbyDirectorOptions = {}) {
    this.minHoldSec = options.minHoldSec ?? LOBBY_DEFAULT_MIN_HOLD_SEC;
    this.maxHoldSec = options.maxHoldSec ?? 11.0;
    this.wallStandoffQ2 = options.wallStandoffQ2 ?? LOBBY_CAM_STANDOFF_Q2;
    this.playerOrbitRadiusQ2 = options.playerOrbitRadiusQ2 ?? 188;
    this.playerOrbitHeightQ2 = options.playerOrbitHeightQ2 ?? 78;
  }

  /** Resets smoothing & target lock (call on map switch). */
  reset(): void {
    this.currentTargetId = null;
    this.currentTargetKind = 'map_center';
    this.currentTargetLabel = 'ARENA OVERVIEW';
    this.holdElapsedSec = 0;
    this.deathLingerSec = 0;
    this.wallAvoidBias = 0;
    this.initialized = false;
    this.lastWallClamped = false;
    this.lastLabelTargetId = null;
    this.lastLabelKind = 'map_center';
    this.lastLabelMapTitle = '';
    this.status.targetKind = 'map_center';
    this.status.targetId = null;
    this.status.targetLabel = 'ARENA OVERVIEW';
    this.status.wallClamped = false;
    this.status.holdElapsedSec = 0;
  }

  private computeMapFocalQ2(map: BspMapData | null, out: Vec3): void {
    if (!map) {
      out[0] = 0;
      out[1] = 0;
      out[2] = 96;
      return;
    }
    if (map.flags.length > 0) {
      let fx = 0;
      let fy = 0;
      let fz = 0;
      for (let i = 0; i < map.flags.length; i++) {
        fx += map.flags[i].origin[0];
        fy += map.flags[i].origin[1];
        fz += map.flags[i].origin[2];
      }
      const inv = 1 / map.flags.length;
      out[0] = fx * inv;
      out[1] = fy * inv;
      out[2] = fz * inv + 48;
      return;
    }
    const b = map.bounds;
    out[0] = (b.mins[0] + b.maxs[0]) * 0.5;
    out[1] = (b.mins[1] + b.maxs[1]) * 0.5;
    out[2] = b.mins[2] + (b.maxs[2] - b.mins[2]) * 0.35;
  }

  /**
   * Advances the Action-Director lobby camera with ZERO heap allocations and writes
   * Three.js meter coordinates into `outCamPosThree` and `outLookAtThree`.
   */
  update(
    dt: number,
    snap: WorldSnapshot | null,
    map: BspMapData | null,
    collider: RayTraceCollider | BspCollider | null,
    outCamPosThree: THREE.Vector3,
    outLookAtThree: THREE.Vector3,
  ): LobbyDirectorStatus {
    const clampedDt = clamp(dt, 0, 0.05);
    this.holdElapsedSec += clampedDt;
    this.orbitPhaseRad += clampedDt * (0.28 + this.wallAvoidBias);

    // Check if our previously tracked player just died (linger ~1.1s before cutting smoothly)
    let trackedStillAlive = false;
    if (this.currentTargetId && snap) {
      for (let i = 0; i < snap.players.length; i++) {
        if (snap.players[i].id === this.currentTargetId && snap.players[i].alive) {
          trackedStillAlive = true;
          break;
        }
      }
    }

    if (this.currentTargetId && !trackedStillAlive && this.deathLingerSec < 1.1) {
      this.deathLingerSec += clampedDt;
    } else {
      const picked = selectActionDirectorTargetInto(
        snap,
        this.currentTargetId,
        this.holdElapsedSec,
        this.minHoldSec,
        this.maxHoldSec,
        this.pickScratch,
      );
      if (picked.player) {
        if (picked.player.id !== this.currentTargetId) {
          this.currentTargetId = picked.player.id;
          this.holdElapsedSec = 0;
          this.deathLingerSec = 0;
          // Seed clean 3/4 trailing angle behind newly selected player
          this.orbitPhaseRad = picked.player.yaw + Math.PI * 0.82;
        }
        this.currentTargetKind = picked.kind;
        if (
          this.lastLabelTargetId !== picked.player.id ||
          this.lastLabelKind !== picked.kind
        ) {
          this.lastLabelTargetId = picked.player.id;
          this.lastLabelKind = picked.kind;
          this.currentTargetLabel =
            picked.kind === 'flag_carrier'
              ? `FLAG CARRIER · ${picked.player.name}`
              : picked.kind === 'firefight'
                ? `LIVE ACTION · ${picked.player.name}`
                : `SPECTATING · ${picked.player.name}`;
        }
        this.lastKnownTargetQ2[0] = picked.player.origin[0];
        this.lastKnownTargetQ2[1] = picked.player.origin[1];
        this.lastKnownTargetQ2[2] = picked.player.origin[2] + (picked.player.ducked ? 24 : 38);
      } else {
        this.currentTargetId = null;
        this.currentTargetKind = 'map_center';
        const mapTitle = map ? map.title : '';
        if (
          this.lastLabelTargetId !== null ||
          this.lastLabelKind !== 'map_center' ||
          this.lastLabelMapTitle !== mapTitle
        ) {
          this.lastLabelTargetId = null;
          this.lastLabelKind = 'map_center';
          this.lastLabelMapTitle = mapTitle;
          this.currentTargetLabel = mapTitle ? `${mapTitle.toUpperCase()} · OVERVIEW` : 'ARENA OVERVIEW';
        }
        this.deathLingerSec = 0;
        this.computeMapFocalQ2(map, this.lastKnownTargetQ2);
      }
    }

    // Compute desired look-at & orbiting vantage point in Q2 coordinates
    this.desiredLookQ2[0] = this.lastKnownTargetQ2[0];
    this.desiredLookQ2[1] = this.lastKnownTargetQ2[1];
    this.desiredLookQ2[2] = this.lastKnownTargetQ2[2];

    if (this.currentTargetId !== null) {
      const r = this.playerOrbitRadiusQ2;
      const h = this.playerOrbitHeightQ2;
      this.desiredCamQ2[0] = this.desiredLookQ2[0] + Math.cos(this.orbitPhaseRad) * r;
      this.desiredCamQ2[1] = this.desiredLookQ2[1] + Math.sin(this.orbitPhaseRad) * r;
      this.desiredCamQ2[2] = this.desiredLookQ2[2] + h;
    } else {
      const b = map?.bounds;
      const rad = b ? clamp((b.maxs[0] - b.mins[0]) * 0.26, 240, 620) : 420;
      const elev = b ? clamp((b.maxs[2] - b.mins[2]) * 0.28, 120, 220) : 185;
      this.desiredCamQ2[0] = this.desiredLookQ2[0] + Math.cos(this.orbitPhaseRad) * rad;
      this.desiredCamQ2[1] = this.desiredLookQ2[1] + Math.sin(this.orbitPhaseRad) * rad;
      this.desiredCamQ2[2] = this.desiredLookQ2[2] + elev;
    }

    // BSP Sightline Clamp: guarantees desired vantage is NEVER inside a wall, crate, or ceiling!
    const wasClamped = clampCameraToBspSightline(
      collider,
      this.desiredLookQ2,
      this.desiredCamQ2,
      this.clampedCamQ2,
      this.scratchTrace,
      this.wallStandoffQ2,
    );

    // If heavily pinched close to a wall (<64u), gently accelerate orbital rotation to swing around cover
    if (wasClamped) {
      const d = Math.hypot(
        this.clampedCamQ2[0] - this.desiredLookQ2[0],
        this.clampedCamQ2[1] - this.desiredLookQ2[1],
        this.clampedCamQ2[2] - this.desiredLookQ2[2],
      );
      this.wallAvoidBias = d < 72 ? 0.55 : 0.16;
    } else {
      this.wallAvoidBias = 0;
    }

    // Smooth camera & look-at across cuts without ever whipping wildly
    if (!this.initialized) {
      this.smoothCamQ2[0] = this.clampedCamQ2[0];
      this.smoothCamQ2[1] = this.clampedCamQ2[1];
      this.smoothCamQ2[2] = this.clampedCamQ2[2];
      this.smoothLookQ2[0] = this.desiredLookQ2[0];
      this.smoothLookQ2[1] = this.desiredLookQ2[1];
      this.smoothLookQ2[2] = this.desiredLookQ2[2];
      this.initialized = true;
    } else {
      const posBlend = 1 - Math.exp(-3.6 * clampedDt);
      const lookBlend = 1 - Math.exp(-5.4 * clampedDt);
      this.smoothCamQ2[0] += (this.clampedCamQ2[0] - this.smoothCamQ2[0]) * posBlend;
      this.smoothCamQ2[1] += (this.clampedCamQ2[1] - this.smoothCamQ2[1]) * posBlend;
      this.smoothCamQ2[2] += (this.clampedCamQ2[2] - this.smoothCamQ2[2]) * posBlend;
      this.smoothLookQ2[0] += (this.desiredLookQ2[0] - this.smoothLookQ2[0]) * lookBlend;
      this.smoothLookQ2[1] += (this.desiredLookQ2[1] - this.smoothLookQ2[1]) * lookBlend;
      this.smoothLookQ2[2] += (this.desiredLookQ2[2] - this.smoothLookQ2[2]) * lookBlend;

      // Final safety clamp on the interpolated camera path so cuts between rooms never glide THROUGH a wall!
      if (collider) {
        const interpClamped = clampCameraToBspSightline(
          collider,
          this.smoothLookQ2,
          this.smoothCamQ2,
          this.probeEndQ2,
          this.scratchTrace,
          this.wallStandoffQ2,
        );
        if (interpClamped) {
          this.smoothCamQ2[0] = this.probeEndQ2[0];
          this.smoothCamQ2[1] = this.probeEndQ2[1];
          this.smoothCamQ2[2] = this.probeEndQ2[2];
        }
        this.lastWallClamped = wasClamped || interpClamped;
      } else {
        this.lastWallClamped = wasClamped;
      }
    }

    q2ToThreeInto(this.smoothCamQ2, outCamPosThree);
    q2ToThreeInto(this.smoothLookQ2, outLookAtThree);

    this.status.targetKind = this.currentTargetKind;
    this.status.targetId = this.currentTargetId;
    this.status.targetLabel = this.currentTargetLabel;
    this.status.wallClamped = this.lastWallClamped;
    this.status.holdElapsedSec = this.holdElapsedSec;
    return this.status;
  }
}
