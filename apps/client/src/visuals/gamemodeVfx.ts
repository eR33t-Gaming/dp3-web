import * as THREE from 'three/webgpu';
import { isTeamId, type TeamColorsMap, type TeamId, type Vec3 } from '@dp3/bsp';
import { Q2_TO_M } from '../render/bspMesh.js';
import {
  DEFAULT_TEAM_PALETTE_MODE,
  resolveTeamDisplayHex,
  type TeamPaletteMode,
} from './teamPalette.js';

// ============================================================================
// Wave 6 — Gamemode 3D Arena VFX (`koth`, `pong`, `siege`, zero-cost `tdm`)
//
// Strictly uses standard `THREE.MeshBasicMaterial` & `THREE.LineBasicMaterial`
// (NO custom TSL `If`, NO `THREE.InstancedMesh`, ZERO allocations in hot paths).
// Tagged `userData.dp3NoReflection = true` & `dp3NoDynamicShadow = true` so
// ULTRA planar reflections & dynamic actor shadows skip all gamemode overlays.
// ============================================================================

export interface ModeRuntimeStateLike {
  kind: 'koth' | 'tdm' | 'siege' | 'pong';
  scoreLimit: number;
  hillOrigin?: Vec3;
  hillRadius?: number;
  hillOwnerTeam?: TeamId | 0;
  hillCapturingTeam?: TeamId | 0;
  hillCaptureProgress?: number; // 0..1
  hillContested?: boolean;
  attackerTeam?: TeamId;
  defenderTeam?: TeamId;
  siegeTimeRemainingMs?: number;
  siegeObjectiveOrigin?: Vec3;
  siegeObjectiveRadius?: number;
  siegeBreachProgress?: number; // 0..1
  pongOrigin?: Vec3;
  pongVelocity?: Vec3;
  pongRadius?: number;
  pongLastTouchTeam?: TeamId | 0;
  pongGoalTeam1?: Vec3;
  pongGoalTeam2?: Vec3;
  pongGoalRadius?: number;
}

export interface GamemodeVfxUpdateOptions {
  paletteMode?: TeamPaletteMode;
  localTeam?: TeamId | 0 | null;
}

export const PONG_TRAIL_MAX_VERTICES = 24;

const DEFAULT_HILL_RADIUS_Q2 = 128;
const DEFAULT_SIEGE_RADIUS_Q2 = 128;
const DEFAULT_PONG_RADIUS_Q2 = 32;
const DEFAULT_PONG_GOAL_RADIUS_Q2 = 96;
const PONG_TELEPORT_RESET_DIST_SQ_M = 6.0 * 6.0;
const PONG_TRAIL_MIN_STEP_SQ_M = 0.08 * 0.08;
const SIEGE_PYLON_COUNT = 4;

export const GAMEMODE_VFX_COLORS = Object.freeze({
  kothNeutral: 0xa8dcff,
  kothContestedAmber: 0xffa629,
  pongKickoffCyan: 0xe8faff,
  siegeNeutralDefender: 0x38b6ff,
  siegeNeutralAttacker: 0xff4d4d,
});

function tagGamemodeObject<T extends THREE.Object3D>(obj: T): T {
  obj.userData.dp3NoReflection = true;
  obj.userData.dp3NoDynamicShadow = true;
  obj.userData.dp3NoReflectiveOverride = true;
  obj.castShadow = false;
  obj.receiveShadow = false;
  return obj;
}

function q2PointToThree(v: Vec3, out: THREE.Vector3): THREE.Vector3 {
  return out.set(v[0] * Q2_TO_M, v[2] * Q2_TO_M, -v[1] * Q2_TO_M);
}

function clamp01(v: number | undefined): number {
  if (v === undefined || !Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function positiveRadiusM(radiusQ2: number | undefined, fallbackQ2: number, minM = 0.25): number {
  const q2 = radiusQ2 !== undefined && Number.isFinite(radiusQ2) && radiusQ2 > 0 ? radiusQ2 : fallbackQ2;
  return Math.max(minM, q2 * Q2_TO_M);
}

interface PongGoalRig {
  group: THREE.Group;
  floorMat: THREE.MeshBasicMaterial;
  archMat: THREE.MeshBasicMaterial;
}

/**
 * Zero-idle-cost 3D Arena VFX controller for Wave 6 community game modes:
 * - `koth`: Glowing King of the Hill perimeter ring, vertical energy boundary rim,
 *   animated capture-progress fill ring, and vivid amber contested pulse.
 * - `pong`: Giant high-visibility glowing 3D Paintball Pong orb with velocity-driven spin,
 *   preallocated 24-vertex wake ribbon (zero reallocations, teleport-reset on kickoff),
 *   and Team 1 / Team 2 goal floor + vertical arch rings.
 * - `siege`: Fortress breach perimeter ring, 4 corner energy pylons, and inner breach
 *   progress ring smoothly blending from Defender -> pulsing Attacker color.
 * - `tdm` / `null` / `undefined`: `root.visible = false` (`0` draw calls, `0` allocations).
 */
export class GamemodeVfxController {
  readonly root: THREE.Group;

  // Exposed read-only diagnostic & test handles
  readonly kothGroup: THREE.Group;
  readonly kothPerimeterRing: THREE.Mesh;
  readonly kothBoundaryRim: THREE.Mesh;
  readonly kothProgressRing: THREE.Mesh;

  readonly pongGroup: THREE.Group;
  readonly pongOrbGroup: THREE.Group;
  readonly pongOrbMesh: THREE.Mesh;
  readonly pongOrbRing: THREE.Mesh;
  readonly pongTrailLine: THREE.Line;
  readonly pongGoal1Group: THREE.Group;
  readonly pongGoal2Group: THREE.Group;

  readonly siegeGroup: THREE.Group;
  readonly siegePerimeterRing: THREE.Mesh;
  readonly siegeProgressRing: THREE.Mesh;
  readonly siegePylons: readonly THREE.Mesh[];

  // KOTH materials
  private readonly kothPerimeterMat: THREE.MeshBasicMaterial;
  private readonly kothBoundaryMat: THREE.MeshBasicMaterial;
  private readonly kothProgressMat: THREE.MeshBasicMaterial;

  // Pong materials & preallocated wake buffer
  private readonly pongOrbMat: THREE.MeshBasicMaterial;
  private readonly pongOrbRingMat: THREE.MeshBasicMaterial;
  private readonly pongTrailPositions: Float32Array;
  private readonly pongTrailPosAttr: THREE.BufferAttribute;
  private readonly pongTrailGeom: THREE.BufferGeometry;
  private readonly pongTrailMat: THREE.LineBasicMaterial;
  private readonly pongGoal1: PongGoalRig;
  private readonly pongGoal2: PongGoalRig;
  private pongTrailCount = 0;
  private hasLastPongPos = false;
  private lastPongX = 0;
  private lastPongY = 0;
  private lastPongZ = 0;

  // Siege materials
  private readonly siegePerimeterMat: THREE.MeshBasicMaterial;
  private readonly siegeProgressMat: THREE.MeshBasicMaterial;
  private readonly siegePylonMat: THREE.MeshBasicMaterial;

  // Preallocated scratch math & colors (strictly zero per-frame allocations!)
  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpVel = new THREE.Vector3();
  private readonly tmpAxis = new THREE.Vector3();
  private readonly tmpUp = new THREE.Vector3(0, 1, 0);
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpColorA = new THREE.Color();
  private readonly tmpColorB = new THREE.Color();
  private readonly tmpColorMix = new THREE.Color();

  private activeKind: ModeRuntimeStateLike['kind'] | null = null;
  private lastNowSec: number | null = null;
  private disposed = false;

  constructor(parent?: THREE.Object3D) {
    this.root = tagGamemodeObject(new THREE.Group());
    this.root.name = 'dp3_gamemode_vfx';
    this.root.visible = false;

    // ------------------------------------------------------------------------
    // 1. KOTH Hill Arena Beacon (`kothGroup`)
    // ------------------------------------------------------------------------
    this.kothGroup = tagGamemodeObject(new THREE.Group());
    this.kothGroup.name = 'dp3_gamemode_koth';
    this.kothGroup.visible = false;

    const kothPerimeterGeom = new THREE.RingGeometry(0.9, 1.0, 48);
    kothPerimeterGeom.rotateX(-Math.PI * 0.5);
    this.kothPerimeterMat = new THREE.MeshBasicMaterial({
      color: GAMEMODE_VFX_COLORS.kothNeutral,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.82,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    this.kothPerimeterRing = tagGamemodeObject(
      new THREE.Mesh(kothPerimeterGeom, this.kothPerimeterMat),
    );
    this.kothPerimeterRing.name = 'dp3_koth_perimeter_ring';
    this.kothPerimeterRing.renderOrder = 23;
    this.kothGroup.add(this.kothPerimeterRing);

    const kothBoundaryGeom = new THREE.CylinderGeometry(1.0, 1.0, 2.0, 40, 1, true);
    kothBoundaryGeom.translate(0, 1.0, 0);
    this.kothBoundaryMat = new THREE.MeshBasicMaterial({
      color: GAMEMODE_VFX_COLORS.kothNeutral,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.16,
      depthWrite: false,
    });
    this.kothBoundaryRim = tagGamemodeObject(
      new THREE.Mesh(kothBoundaryGeom, this.kothBoundaryMat),
    );
    this.kothBoundaryRim.name = 'dp3_koth_boundary_rim';
    this.kothBoundaryRim.renderOrder = 22;
    this.kothGroup.add(this.kothBoundaryRim);

    const kothProgressGeom = new THREE.CircleGeometry(0.9, 44);
    kothProgressGeom.rotateX(-Math.PI * 0.5);
    this.kothProgressMat = new THREE.MeshBasicMaterial({
      color: GAMEMODE_VFX_COLORS.kothNeutral,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.28,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    this.kothProgressRing = tagGamemodeObject(
      new THREE.Mesh(kothProgressGeom, this.kothProgressMat),
    );
    this.kothProgressRing.name = 'dp3_koth_progress_ring';
    this.kothProgressRing.position.y = 0.015;
    this.kothProgressRing.visible = false;
    this.kothProgressRing.renderOrder = 23;
    this.kothGroup.add(this.kothProgressRing);

    this.root.add(this.kothGroup);

    // ------------------------------------------------------------------------
    // 2. Paintball Pong Giant Orb + 24-Vertex Wake + Goal Gates (`pongGroup`)
    // ------------------------------------------------------------------------
    this.pongGroup = tagGamemodeObject(new THREE.Group());
    this.pongGroup.name = 'dp3_gamemode_pong';
    this.pongGroup.visible = false;

    this.pongOrbGroup = tagGamemodeObject(new THREE.Group());
    this.pongOrbGroup.name = 'dp3_pong_orb';
    this.pongOrbGroup.visible = false;

    const pongOrbGeom = new THREE.SphereGeometry(1.0, 24, 18);
    this.pongOrbMat = new THREE.MeshBasicMaterial({
      color: GAMEMODE_VFX_COLORS.pongKickoffCyan,
      transparent: true,
      opacity: 0.94,
      depthWrite: true,
    });
    this.pongOrbMesh = tagGamemodeObject(new THREE.Mesh(pongOrbGeom, this.pongOrbMat));
    this.pongOrbMesh.name = 'dp3_pong_orb_core';
    this.pongOrbMesh.renderOrder = 25;
    this.pongOrbGroup.add(this.pongOrbMesh);

    const pongOrbRingGeom = new THREE.TorusGeometry(1.14, 0.075, 10, 32);
    this.pongOrbRingMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.88,
      depthWrite: false,
    });
    this.pongOrbRing = tagGamemodeObject(new THREE.Mesh(pongOrbRingGeom, this.pongOrbRingMat));
    this.pongOrbRing.name = 'dp3_pong_orb_ring';
    this.pongOrbRing.renderOrder = 26;
    this.pongOrbGroup.add(this.pongOrbRing);
    this.pongGroup.add(this.pongOrbGroup);

    // Fixed-capacity 24-vertex wake ribbon (zero reallocations!)
    this.pongTrailPositions = new Float32Array(PONG_TRAIL_MAX_VERTICES * 3);
    this.pongTrailPosAttr = new THREE.BufferAttribute(this.pongTrailPositions, 3);
    this.pongTrailPosAttr.setUsage(THREE.DynamicDrawUsage);
    this.pongTrailGeom = new THREE.BufferGeometry();
    this.pongTrailGeom.setAttribute('position', this.pongTrailPosAttr);
    this.pongTrailGeom.setDrawRange(0, 0);

    this.pongTrailMat = new THREE.LineBasicMaterial({
      color: GAMEMODE_VFX_COLORS.pongKickoffCyan,
      transparent: true,
      opacity: 0.82,
      depthWrite: false,
    });
    this.pongTrailLine = tagGamemodeObject(new THREE.Line(this.pongTrailGeom, this.pongTrailMat));
    this.pongTrailLine.name = 'dp3_pong_trail';
    this.pongTrailLine.frustumCulled = false;
    this.pongTrailLine.visible = false;
    this.pongTrailLine.renderOrder = 24;
    this.pongGroup.add(this.pongTrailLine);

    const sharedGoalFloorGeom = new THREE.RingGeometry(0.88, 1.0, 40);
    sharedGoalFloorGeom.rotateX(-Math.PI * 0.5);
    const sharedGoalArchGeom = new THREE.TorusGeometry(1.0, 0.055, 8, 32, Math.PI);

    this.pongGoal1 = this.createPongGoalRig(
      'dp3_pong_goal_team1',
      sharedGoalFloorGeom,
      sharedGoalArchGeom,
    );
    this.pongGoal2 = this.createPongGoalRig(
      'dp3_pong_goal_team2',
      sharedGoalFloorGeom,
      sharedGoalArchGeom,
    );
    this.pongGoal1Group = this.pongGoal1.group;
    this.pongGoal2Group = this.pongGoal2.group;
    this.pongGroup.add(this.pongGoal1Group);
    this.pongGroup.add(this.pongGoal2Group);

    this.root.add(this.pongGroup);

    // ------------------------------------------------------------------------
    // 3. Siege Fortress Breach Zone (`siegeGroup`)
    // ------------------------------------------------------------------------
    this.siegeGroup = tagGamemodeObject(new THREE.Group());
    this.siegeGroup.name = 'dp3_gamemode_siege';
    this.siegeGroup.visible = false;

    const siegePerimeterGeom = new THREE.RingGeometry(0.9, 1.0, 48);
    siegePerimeterGeom.rotateX(-Math.PI * 0.5);
    this.siegePerimeterMat = new THREE.MeshBasicMaterial({
      color: GAMEMODE_VFX_COLORS.siegeNeutralDefender,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.84,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    this.siegePerimeterRing = tagGamemodeObject(
      new THREE.Mesh(siegePerimeterGeom, this.siegePerimeterMat),
    );
    this.siegePerimeterRing.name = 'dp3_siege_perimeter_ring';
    this.siegePerimeterRing.renderOrder = 23;
    this.siegeGroup.add(this.siegePerimeterRing);

    const siegeProgressGeom = new THREE.RingGeometry(0.18, 0.88, 44);
    siegeProgressGeom.rotateX(-Math.PI * 0.5);
    this.siegeProgressMat = new THREE.MeshBasicMaterial({
      color: GAMEMODE_VFX_COLORS.siegeNeutralAttacker,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.34,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    this.siegeProgressRing = tagGamemodeObject(
      new THREE.Mesh(siegeProgressGeom, this.siegeProgressMat),
    );
    this.siegeProgressRing.name = 'dp3_siege_progress_ring';
    this.siegeProgressRing.position.y = 0.02;
    this.siegeProgressRing.visible = false;
    this.siegeProgressRing.renderOrder = 23;
    this.siegeGroup.add(this.siegeProgressRing);

    const sharedPylonGeom = new THREE.CylinderGeometry(0.08, 0.11, 2.8, 12, 1, true);
    sharedPylonGeom.translate(0, 1.4, 0);
    this.siegePylonMat = new THREE.MeshBasicMaterial({
      color: GAMEMODE_VFX_COLORS.siegeNeutralDefender,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.42,
      depthWrite: false,
    });

    const pylons: THREE.Mesh[] = [];
    for (let i = 0; i < SIEGE_PYLON_COUNT; i++) {
      const angle = (i * Math.PI * 0.5) + Math.PI * 0.25;
      const pylon = tagGamemodeObject(new THREE.Mesh(sharedPylonGeom, this.siegePylonMat));
      pylon.name = `dp3_siege_pylon_${i}`;
      pylon.position.set(Math.cos(angle), 0, Math.sin(angle));
      pylon.renderOrder = 22;
      this.siegeGroup.add(pylon);
      pylons.push(pylon);
    }
    this.siegePylons = pylons;

    this.root.add(this.siegeGroup);

    if (parent) {
      parent.add(this.root);
    }
  }

  private createPongGoalRig(
    name: string,
    floorGeom: THREE.BufferGeometry,
    archGeom: THREE.BufferGeometry,
  ): PongGoalRig {
    const group = tagGamemodeObject(new THREE.Group());
    group.name = name;
    group.visible = false;

    const floorMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.78,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    const floorMesh = tagGamemodeObject(new THREE.Mesh(floorGeom, floorMat));
    floorMesh.name = `${name}_floor`;
    floorMesh.renderOrder = 23;
    group.add(floorMesh);

    const archMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.62,
      depthWrite: false,
    });
    const archMesh = tagGamemodeObject(new THREE.Mesh(archGeom, archMat));
    archMesh.name = `${name}_arch`;
    archMesh.renderOrder = 24;
    group.add(archMesh);

    return { group, floorMat, archMat };
  }

  /**
   * Updates all active gamemode 3D arena markers from the current `ModeRuntimeStateLike`
   * snapshot with ZERO heap allocations!
   *
   * When `modeState` is `null`/`undefined` or `kind === 'tdm'` (or any non-3D mode),
   * hides `root` immediately (`0` draw calls, `0` per-frame work).
   */
  update(
    modeState: ModeRuntimeStateLike | null | undefined,
    teamColors?: TeamColorsMap,
    nowSec?: number,
    opts?: GamemodeVfxUpdateOptions,
  ): void {
    if (this.disposed) return;

    const kind = modeState?.kind;
    if (!modeState || (kind !== 'koth' && kind !== 'pong' && kind !== 'siege')) {
      if (this.root.visible || this.activeKind !== null) {
        this.clear();
      }
      return;
    }

    const t = nowSec !== undefined && Number.isFinite(nowSec) ? nowSec : (this.lastNowSec ?? 0);
    const dtSec =
      this.lastNowSec !== null && nowSec !== undefined && Number.isFinite(nowSec)
        ? Math.max(0, Math.min(0.1, nowSec - this.lastNowSec))
        : 1 / 60;
    this.lastNowSec = t;

    if (this.activeKind !== kind) {
      this.resetPongTrail();
      this.activeKind = kind;
    }

    const paletteMode = opts?.paletteMode ?? DEFAULT_TEAM_PALETTE_MODE;
    const localTeam = opts?.localTeam ?? null;

    this.kothGroup.visible = false;
    this.pongGroup.visible = false;
    this.siegeGroup.visible = false;

    if (kind === 'koth') {
      this.updateKoth(modeState, teamColors, paletteMode, localTeam, t);
    } else if (kind === 'pong') {
      this.updatePong(modeState, teamColors, paletteMode, localTeam, t, dtSec);
    } else {
      this.updateSiege(modeState, teamColors, paletteMode, localTeam, t);
    }

    this.root.visible =
      this.kothGroup.visible || this.pongGroup.visible || this.siegeGroup.visible;
  }

  private updateKoth(
    state: ModeRuntimeStateLike,
    teamColors: TeamColorsMap | undefined,
    paletteMode: TeamPaletteMode,
    localTeam: TeamId | 0 | null,
    t: number,
  ): void {
    if (!state.hillOrigin) return;

    const radiusM = positiveRadiusM(state.hillRadius, DEFAULT_HILL_RADIUS_Q2);
    q2PointToThree(state.hillOrigin, this.tmpPos);
    this.kothGroup.position.copy(this.tmpPos);

    const contested = state.hillContested === true;
    const pulseWave = 0.5 + 0.5 * Math.sin(t * (contested ? 7.5 : 3.4));
    this.kothGroup.scale.set(radiusM, 1.0, radiusM);
    this.kothBoundaryRim.scale.set(1.0, 1.0 + (contested ? 0.08 : 0.03) * pulseWave, 1.0);

    let mainHex: number;
    if (contested) {
      mainHex = GAMEMODE_VFX_COLORS.kothContestedAmber;
    } else if (isTeamId(state.hillOwnerTeam)) {
      mainHex = resolveTeamDisplayHex(state.hillOwnerTeam, teamColors, paletteMode, localTeam);
    } else if (isTeamId(state.hillCapturingTeam)) {
      mainHex = resolveTeamDisplayHex(state.hillCapturingTeam, teamColors, paletteMode, localTeam);
    } else {
      mainHex = GAMEMODE_VFX_COLORS.kothNeutral;
    }

    this.kothPerimeterMat.color.setHex(mainHex);
    this.kothPerimeterMat.opacity = contested ? 0.72 + 0.24 * pulseWave : 0.76 + 0.12 * pulseWave;

    this.kothBoundaryMat.color.setHex(mainHex);
    this.kothBoundaryMat.opacity = contested ? 0.18 + 0.16 * pulseWave : 0.13 + 0.07 * pulseWave;

    const progress = clamp01(state.hillCaptureProgress);
    if (progress > 0.005) {
      const fillHex = contested
        ? GAMEMODE_VFX_COLORS.kothContestedAmber
        : isTeamId(state.hillCapturingTeam)
          ? resolveTeamDisplayHex(state.hillCapturingTeam, teamColors, paletteMode, localTeam)
          : mainHex;
      this.kothProgressMat.color.setHex(fillHex);
      this.kothProgressMat.opacity = contested ? 0.28 + 0.18 * pulseWave : 0.2 + 0.16 * progress;
      const fillScale = Math.max(0.06, progress);
      this.kothProgressRing.scale.set(fillScale, 1.0, fillScale);
      this.kothProgressRing.visible = true;
    } else {
      this.kothProgressRing.visible = false;
    }

    this.kothGroup.visible = true;
  }

  private updatePong(
    state: ModeRuntimeStateLike,
    teamColors: TeamColorsMap | undefined,
    paletteMode: TeamPaletteMode,
    localTeam: TeamId | 0 | null,
    t: number,
    dtSec: number,
  ): void {
    let anyVisible = false;

    if (state.pongOrigin) {
      const orbRadiusM = positiveRadiusM(state.pongRadius, DEFAULT_PONG_RADIUS_Q2, 0.15);
      q2PointToThree(state.pongOrigin, this.tmpPos);
      this.pongOrbGroup.position.copy(this.tmpPos);
      this.pongOrbGroup.scale.setScalar(orbRadiusM);
      this.pongOrbGroup.visible = true;
      anyVisible = true;

      const orbHex = isTeamId(state.pongLastTouchTeam)
        ? resolveTeamDisplayHex(state.pongLastTouchTeam, teamColors, paletteMode, localTeam)
        : GAMEMODE_VFX_COLORS.pongKickoffCyan;
      this.pongOrbMat.color.setHex(orbHex);
      this.pongTrailMat.color.setHex(orbHex);

      // Velocity-driven spin (rolling axis perpendicular to horizontal velocity + smooth idle precession)
      if (state.pongVelocity) {
        const vx = Number.isFinite(state.pongVelocity[0]) ? state.pongVelocity[0] * Q2_TO_M : 0;
        const vy = Number.isFinite(state.pongVelocity[2]) ? state.pongVelocity[2] * Q2_TO_M : 0;
        const vz = Number.isFinite(state.pongVelocity[1]) ? -state.pongVelocity[1] * Q2_TO_M : 0;
        this.tmpVel.set(vx, vy, vz);
        const speedMps = this.tmpVel.length();
        if (speedMps > 0.05) {
          this.tmpAxis.crossVectors(this.tmpUp, this.tmpVel);
          if (this.tmpAxis.lengthSq() > 1e-6) {
            this.tmpAxis.normalize();
          } else {
            this.tmpAxis.set(1, 0, 0);
          }
          const angleDelta = (speedMps / Math.max(0.25, orbRadiusM)) * dtSec;
          this.tmpQuat.setFromAxisAngle(this.tmpAxis, angleDelta);
          this.pongOrbMesh.quaternion.premultiply(this.tmpQuat).normalize();
          this.pongOrbRing.quaternion.premultiply(this.tmpQuat).normalize();
        } else {
          this.pongOrbRing.rotation.y = t * 1.8;
          this.pongOrbRing.rotation.x = Math.PI * 0.35;
        }
      } else {
        this.pongOrbRing.rotation.y = t * 1.8;
        this.pongOrbRing.rotation.x = Math.PI * 0.35;
      }

      // Update preallocated 24-vertex wake ribbon (reset cleanly on kickoff/goal teleport!)
      this.pushPongTrailPoint(this.tmpPos.x, this.tmpPos.y, this.tmpPos.z);
    } else {
      this.pongOrbGroup.visible = false;
      this.resetPongTrail();
    }

    const goalRadiusM = positiveRadiusM(state.pongGoalRadius, DEFAULT_PONG_GOAL_RADIUS_Q2);
    const goalPulse = 0.5 + 0.5 * Math.sin(t * 3.6);

    if (state.pongGoalTeam1) {
      const hex1 = resolveTeamDisplayHex(1, teamColors, paletteMode, localTeam);
      q2PointToThree(state.pongGoalTeam1, this.tmpPos);
      this.pongGoal1.group.position.copy(this.tmpPos);
      this.pongGoal1.group.scale.setScalar(goalRadiusM);
      this.pongGoal1.floorMat.color.setHex(hex1);
      this.pongGoal1.archMat.color.setHex(hex1);
      this.pongGoal1.archMat.opacity = 0.5 + 0.24 * goalPulse;
      this.pongGoal1.group.visible = true;
      anyVisible = true;
    } else {
      this.pongGoal1.group.visible = false;
    }

    if (state.pongGoalTeam2) {
      const hex2 = resolveTeamDisplayHex(2, teamColors, paletteMode, localTeam);
      q2PointToThree(state.pongGoalTeam2, this.tmpPos);
      this.pongGoal2.group.position.copy(this.tmpPos);
      this.pongGoal2.group.scale.setScalar(goalRadiusM);
      this.pongGoal2.floorMat.color.setHex(hex2);
      this.pongGoal2.archMat.color.setHex(hex2);
      this.pongGoal2.archMat.opacity = 0.5 + 0.24 * goalPulse;
      this.pongGoal2.group.visible = true;
      anyVisible = true;
    } else {
      this.pongGoal2.group.visible = false;
    }

    this.pongGroup.visible = anyVisible;
  }

  private pushPongTrailPoint(x: number, y: number, z: number): void {
    if (this.hasLastPongPos) {
      const dx = x - this.lastPongX;
      const dy = y - this.lastPongY;
      const dz = z - this.lastPongZ;
      const distSq = dx * dx + dy * dy + dz * dz;
      if (distSq > PONG_TELEPORT_RESET_DIST_SQ_M) {
        // Goal reset / kickoff teleport: drop stale wake immediately
        this.pongTrailCount = 0;
      } else if (this.pongTrailCount > 0 && distSq < PONG_TRAIL_MIN_STEP_SQ_M) {
        return;
      }
    }

    this.hasLastPongPos = true;
    this.lastPongX = x;
    this.lastPongY = y;
    this.lastPongZ = z;

    if (this.pongTrailCount < PONG_TRAIL_MAX_VERTICES) {
      const o = this.pongTrailCount * 3;
      this.pongTrailPositions[o] = x;
      this.pongTrailPositions[o + 1] = y;
      this.pongTrailPositions[o + 2] = z;
      this.pongTrailCount++;
    } else {
      // Shift 23 vertices left in-place (zero allocations!) and append newest at index 23
      this.pongTrailPositions.copyWithin(0, 3, PONG_TRAIL_MAX_VERTICES * 3);
      const o = (PONG_TRAIL_MAX_VERTICES - 1) * 3;
      this.pongTrailPositions[o] = x;
      this.pongTrailPositions[o + 1] = y;
      this.pongTrailPositions[o + 2] = z;
    }

    if (this.pongTrailCount >= 2) {
      this.pongTrailGeom.setDrawRange(0, this.pongTrailCount);
      this.pongTrailPosAttr.clearUpdateRanges();
      this.pongTrailPosAttr.addUpdateRange(0, this.pongTrailCount * 3);
      this.pongTrailPosAttr.needsUpdate = true;
      this.pongTrailLine.visible = true;
    } else {
      this.pongTrailGeom.setDrawRange(0, 0);
      this.pongTrailLine.visible = false;
    }
  }

  private resetPongTrail(): void {
    this.pongTrailCount = 0;
    this.hasLastPongPos = false;
    this.pongTrailGeom.setDrawRange(0, 0);
    this.pongTrailLine.visible = false;
  }

  private updateSiege(
    state: ModeRuntimeStateLike,
    teamColors: TeamColorsMap | undefined,
    paletteMode: TeamPaletteMode,
    localTeam: TeamId | 0 | null,
    t: number,
  ): void {
    if (!state.siegeObjectiveOrigin) return;

    const radiusM = positiveRadiusM(state.siegeObjectiveRadius, DEFAULT_SIEGE_RADIUS_Q2);
    q2PointToThree(state.siegeObjectiveOrigin, this.tmpPos);
    this.siegeGroup.position.copy(this.tmpPos);
    this.siegeGroup.scale.set(radiusM, 1.0, radiusM);

    // Keep the 4 vertical corner pylons crisp constant physical width regardless of objective radius
    const invRadius = 1 / Math.max(0.25, radiusM);
    for (let i = 0; i < SIEGE_PYLON_COUNT; i++) {
      this.siegePylons[i].scale.set(invRadius, 1.0, invRadius);
    }

    const defHex = isTeamId(state.defenderTeam)
      ? resolveTeamDisplayHex(state.defenderTeam, teamColors, paletteMode, localTeam)
      : GAMEMODE_VFX_COLORS.siegeNeutralDefender;
    const atkHex = isTeamId(state.attackerTeam)
      ? resolveTeamDisplayHex(state.attackerTeam, teamColors, paletteMode, localTeam)
      : GAMEMODE_VFX_COLORS.siegeNeutralAttacker;

    const breach = clamp01(state.siegeBreachProgress);
    const pulseRate = 3.0 + breach * 5.5;
    const pulse = 0.5 + 0.5 * Math.sin(t * pulseRate);

    // Blend smoothly from Defender -> pulsing Attacker color as breach rises 0..1
    this.tmpColorA.setHex(defHex);
    this.tmpColorB.setHex(atkHex);
    this.tmpColorMix.lerpColors(this.tmpColorA, this.tmpColorB, breach);

    this.siegePerimeterMat.color.copy(this.tmpColorMix);
    this.siegePerimeterMat.opacity = 0.74 + 0.2 * pulse * (0.35 + 0.65 * breach);

    this.siegePylonMat.color.copy(this.tmpColorMix);
    this.siegePylonMat.opacity = 0.3 + 0.28 * pulse * (0.25 + 0.75 * breach);

    if (breach > 0.005) {
      this.siegeProgressMat.color.copy(this.tmpColorB);
      this.siegeProgressMat.opacity = 0.22 + 0.34 * breach * (0.65 + 0.35 * pulse);
      const innerScale = Math.max(0.08, breach);
      this.siegeProgressRing.scale.set(innerScale, 1.0, innerScale);
      this.siegeProgressRing.visible = true;
    } else {
      this.siegeProgressRing.visible = false;
    }

    this.siegeGroup.visible = true;
  }

  /**
   * Returns `0` whenever inactive (`!root.visible` or `tdm`/`null`/`undefined`),
   * else counts every visible mesh & active line (`drawRange >= 2`).
   */
  getActiveDrawCallCount(): number {
    if (this.disposed || !this.root.visible) return 0;

    let count = 0;
    const visit = (obj: THREE.Object3D): void => {
      if (!obj.visible) return;
      const line = obj as THREE.Line;
      const mesh = obj as THREE.Mesh;
      if (line.isLine) {
        if ((line.geometry?.drawRange?.count ?? 0) >= 2) count++;
      } else if (mesh.isMesh) {
        if ((mesh.geometry?.drawRange?.count ?? Infinity) > 0) count++;
      }
      const children = obj.children;
      for (let i = 0; i < children.length; i++) {
        visit(children[i]);
      }
    };

    visit(this.root);
    return count;
  }

  /** Hides all mode markers & resets trail draw range cleanly without freeing GPU buffers. */
  clear(): void {
    if (this.disposed) return;
    this.root.visible = false;
    this.kothGroup.visible = false;
    this.kothProgressRing.visible = false;
    this.pongGroup.visible = false;
    this.pongOrbGroup.visible = false;
    this.pongGoal1.group.visible = false;
    this.pongGoal2.group.visible = false;
    this.resetPongTrail();
    this.siegeGroup.visible = false;
    this.siegeProgressRing.visible = false;
    this.activeKind = null;
    this.lastNowSec = null;
  }

  /** Detaches `root` from parent and safely disposes every unique geometry & material (idempotent). */
  dispose(): void {
    if (this.disposed) return;
    this.clear();
    this.disposed = true;
    this.root.removeFromParent();

    const geometries = new Set<THREE.BufferGeometry>();
    const materials = new Set<THREE.Material>();

    this.root.traverse((obj) => {
      const renderable = obj as THREE.Mesh | THREE.Line;
      if (renderable.geometry) {
        geometries.add(renderable.geometry);
      }
      const mat = renderable.material;
      if (Array.isArray(mat)) {
        for (let i = 0; i < mat.length; i++) {
          if (mat[i]) materials.add(mat[i]);
        }
      } else if (mat) {
        materials.add(mat);
      }
    });

    for (const geom of geometries) {
      try {
        geom.dispose();
      } catch {
        // Ignore already-disposed geometries
      }
    }
    for (const mat of materials) {
      try {
        mat.dispose();
      } catch {
        // Ignore already-disposed materials
      }
    }
  }
}
