import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three/webgpu';
import type { TeamColorsMap } from '../packages/bsp/src/index.js';
import { Q2_TO_M } from '../apps/client/src/render/bspMesh.js';
import { q2PointToThree } from '../apps/client/src/visuals/practiceVfx.js';
import { resolveTeamDisplayHex } from '../apps/client/src/visuals/teamPalette.js';
import { LOOK_PACKS } from '../apps/client/src/visuals/lookPacks.js';
import {
  GAMEMODE_VFX_COLORS,
  GamemodeVfxController,
  PONG_TRAIL_MAX_VERTICES,
  type ModeRuntimeStateLike,
} from '../apps/client/src/visuals/gamemodeVfx.js';
import {
  ATMOSPHERE_PRESET_IDS,
  ATMOSPHERE_PRESET_METADATA,
  AtmosphereController,
  MIN_NIGHT_FILL_INTENSITY,
  MIN_NIGHT_HEMI_INTENSITY,
  MIN_NIGHT_SUN_INTENSITY,
  RAIN_SEGMENT_COUNT,
  SNOW_PARTICLE_COUNT,
  WEATHER_BOX_SIZE,
  WEATHER_MODE_IDS,
  WEATHER_MODE_METADATA,
  applyAtmosphereToScene,
  getAtmosphereOverride,
  isAtmospherePresetId,
  isWeatherModeId,
} from '../apps/client/src/visuals/atmospherePacks.js';

const PBCUP_COLORS: TeamColorsMap = { 1: 'purple', 2: 'blue' };
const CLASSIC_RB_COLORS: TeamColorsMap = { 1: 'red', 2: 'blue' };

// ============================================================================
// 1. GamemodeVfxController (`apps/client/src/visuals/gamemodeVfx.ts`)
// ============================================================================

describe('Wave 6 GamemodeVfxController: Zero Idle Cost, KOTH, Pong & Siege 3D Arena VFX', () => {
  it('enforces strict 0 draw calls when idle (construction, null/undefined, and tdm)', () => {
    const scene = new THREE.Scene();
    const ctrl = new GamemodeVfxController(scene);

    expect(ctrl.root.parent).toBe(scene);
    expect(ctrl.root.visible).toBe(false);
    expect(ctrl.getActiveDrawCallCount()).toBe(0);

    // Null / undefined / tdm stay 0 draw calls
    ctrl.update(null, PBCUP_COLORS, 1.0);
    expect(ctrl.root.visible).toBe(false);
    expect(ctrl.getActiveDrawCallCount()).toBe(0);

    ctrl.update(undefined, PBCUP_COLORS, 1.5);
    expect(ctrl.root.visible).toBe(false);
    expect(ctrl.getActiveDrawCallCount()).toBe(0);

    ctrl.update({ kind: 'tdm', scoreLimit: 30 }, PBCUP_COLORS, 2.0);
    expect(ctrl.root.visible).toBe(false);
    expect(ctrl.getActiveDrawCallCount()).toBe(0);

    // Active koth -> switching back to tdm clears to strictly 0 draw calls
    ctrl.update(
      { kind: 'koth', scoreLimit: 100, hillOrigin: [0, 0, 16], hillRadius: 128 },
      PBCUP_COLORS,
      2.5,
    );
    expect(ctrl.root.visible).toBe(true);
    expect(ctrl.getActiveDrawCallCount()).toBeGreaterThan(0);

    ctrl.update({ kind: 'tdm', scoreLimit: 30 }, PBCUP_COLORS, 3.0);
    expect(ctrl.root.visible).toBe(false);
    expect(ctrl.getActiveDrawCallCount()).toBe(0);

    ctrl.dispose();
  });

  it('drives KOTH hill beacon position, radius, capture progress, palette override & contested amber pulse', () => {
    const ctrl = new GamemodeVfxController();
    const hillOrigin: [number, number, number] = [128, -96, 32];
    const perimMat = ctrl.kothPerimeterRing.material as THREE.MeshBasicMaterial;
    const progMat = ctrl.kothProgressRing.material as THREE.MeshBasicMaterial;

    // Neutral unowned hill with 0 capture progress
    ctrl.update(
      {
        kind: 'koth',
        scoreLimit: 120,
        hillOrigin,
        hillRadius: 160,
        hillOwnerTeam: 0,
        hillCapturingTeam: 0,
        hillCaptureProgress: 0,
        hillContested: false,
      },
      PBCUP_COLORS,
      0.5,
    );
    expect(ctrl.kothGroup.visible).toBe(true);
    expect(ctrl.kothGroup.position.distanceTo(q2PointToThree(hillOrigin))).toBeLessThan(1e-5);
    expect(ctrl.kothGroup.scale.x).toBeCloseTo(160 * Q2_TO_M, 5);
    expect(ctrl.kothGroup.scale.z).toBeCloseTo(160 * Q2_TO_M, 5);
    expect(perimMat.color.getHex()).toBe(GAMEMODE_VFX_COLORS.kothNeutral);
    expect(ctrl.kothProgressRing.visible).toBe(false);

    // Default radius fallback (128u = 4.0m) + Team 1 capturing at 0.5 progress (classic_map)
    ctrl.update(
      {
        kind: 'koth',
        scoreLimit: 120,
        hillOrigin,
        hillOwnerTeam: 0,
        hillCapturingTeam: 1,
        hillCaptureProgress: 0.5,
        hillContested: false,
      },
      PBCUP_COLORS,
      1.0,
    );
    expect(ctrl.kothGroup.scale.x).toBeCloseTo(128 * Q2_TO_M, 5);
    expect(perimMat.color.getHex()).toBe(resolveTeamDisplayHex(1, PBCUP_COLORS, 'classic_map'));
    expect(ctrl.kothProgressRing.visible).toBe(true);
    expect(ctrl.kothProgressRing.scale.x).toBeCloseTo(0.5, 5);

    // Team 1 owned at 1.0 progress with colorblind_deutan palette override
    ctrl.update(
      {
        kind: 'koth',
        scoreLimit: 120,
        hillOrigin,
        hillRadius: 128,
        hillOwnerTeam: 1,
        hillCapturingTeam: 1,
        hillCaptureProgress: 1.0,
        hillContested: false,
      },
      PBCUP_COLORS,
      1.5,
      { paletteMode: 'colorblind_deutan', localTeam: 1 },
    );
    const expectedDeutan = resolveTeamDisplayHex(1, PBCUP_COLORS, 'colorblind_deutan', 1);
    expect(perimMat.color.getHex()).toBe(expectedDeutan);
    expect(progMat.color.getHex()).toBe(expectedDeutan);
    expect(ctrl.kothProgressRing.scale.x).toBeCloseTo(1.0, 5);

    // Contested hill shifts immediately to vivid pulsing amber (#ffa629)
    ctrl.update(
      {
        kind: 'koth',
        scoreLimit: 120,
        hillOrigin,
        hillRadius: 128,
        hillOwnerTeam: 1,
        hillCapturingTeam: 2,
        hillCaptureProgress: 0.65,
        hillContested: true,
      },
      PBCUP_COLORS,
      2.0,
    );
    expect(perimMat.color.getHex()).toBe(GAMEMODE_VFX_COLORS.kothContestedAmber);
    expect(progMat.color.getHex()).toBe(GAMEMODE_VFX_COLORS.kothContestedAmber);

    ctrl.dispose();
  });

  it('drives Pong orb spin, zero-realloc 24-vertex wake with teleport reset, and Team 1/2 goal gates', () => {
    const ctrl = new GamemodeVfxController();
    const orbMat = ctrl.pongOrbMesh.material as THREE.MeshBasicMaterial;
    const trailMat = ctrl.pongTrailLine.material as THREE.LineBasicMaterial;
    const trailAttrRef = ctrl.pongTrailLine.geometry.getAttribute('position') as THREE.BufferAttribute;
    const trailArrayRef = trailAttrRef.array;

    const goal1Q2: [number, number, number] = [-512, 0, 16];
    const goal2Q2: [number, number, number] = [512, 0, 16];

    // Kickoff state: neutral cyan (#e8faff), exact scale (32u = 1.0m) & goal gates (96u = 3.0m)
    ctrl.update(
      {
        kind: 'pong',
        scoreLimit: 5,
        pongOrigin: [0, 0, 48],
        pongVelocity: [256, 0, 0],
        pongRadius: 32,
        pongLastTouchTeam: 0,
        pongGoalTeam1: goal1Q2,
        pongGoalTeam2: goal2Q2,
        pongGoalRadius: 96,
      },
      CLASSIC_RB_COLORS,
      0.0,
    );
    expect(ctrl.pongGroup.visible).toBe(true);
    expect(ctrl.pongOrbGroup.visible).toBe(true);
    expect(ctrl.pongOrbGroup.position.distanceTo(q2PointToThree([0, 0, 48]))).toBeLessThan(1e-5);
    expect(ctrl.pongOrbGroup.scale.x).toBeCloseTo(32 * Q2_TO_M, 5);
    expect(orbMat.color.getHex()).toBe(GAMEMODE_VFX_COLORS.pongKickoffCyan);
    expect(ctrl.pongGoal1Group.position.distanceTo(q2PointToThree(goal1Q2))).toBeLessThan(1e-5);
    expect(ctrl.pongGoal1Group.scale.x).toBeCloseTo(96 * Q2_TO_M, 5);
    expect(ctrl.pongGoal2Group.position.distanceTo(q2PointToThree(goal2Q2))).toBeLessThan(1e-5);
    expect(ctrl.pongGoal2Group.scale.x).toBeCloseTo(96 * Q2_TO_M, 5);

    const quatBeforeSpin = ctrl.pongOrbMesh.quaternion.clone();

    // Advance orb across 30 steps -> Team 2 touch color, velocity spin, wake saturates at 24 vertices with 0 reallocs!
    for (let step = 1; step <= 30; step++) {
      ctrl.update(
        {
          kind: 'pong',
          scoreLimit: 5,
          pongOrigin: [step * 12, 0, 48], // 0.375m per step (< 6m teleport threshold)
          pongVelocity: [256, 32, 0],
          pongRadius: 32,
          pongLastTouchTeam: 2,
          pongGoalTeam1: goal1Q2,
          pongGoalTeam2: goal2Q2,
          pongGoalRadius: 96,
        },
        CLASSIC_RB_COLORS,
        step * 0.05,
      );
    }

    expect(orbMat.color.getHex()).toBe(resolveTeamDisplayHex(2, CLASSIC_RB_COLORS, 'classic_map'));
    expect(trailMat.color.getHex()).toBe(resolveTeamDisplayHex(2, CLASSIC_RB_COLORS, 'classic_map'));
    expect(ctrl.pongOrbMesh.quaternion.angleTo(quatBeforeSpin)).toBeGreaterThan(0.05);
    expect(ctrl.pongTrailLine.visible).toBe(true);
    expect(ctrl.pongTrailLine.geometry.drawRange.count).toBe(PONG_TRAIL_MAX_VERTICES);

    // Zero buffer reallocation invariant
    expect(ctrl.pongTrailLine.geometry.getAttribute('position')).toBe(trailAttrRef);
    expect(ctrl.pongTrailLine.geometry.getAttribute('position').array).toBe(trailArrayRef);

    // Goal scored / kickoff teleport (> 6m jump) resets stale wake cleanly!
    ctrl.update(
      {
        kind: 'pong',
        scoreLimit: 5,
        pongOrigin: [0, 0, 48],
        pongVelocity: [0, 0, 0],
        pongRadius: 32,
        pongLastTouchTeam: 0,
        pongGoalTeam1: goal1Q2,
        pongGoalTeam2: goal2Q2,
        pongGoalRadius: 96,
      },
      CLASSIC_RB_COLORS,
      2.0,
    );
    expect(ctrl.pongTrailLine.geometry.drawRange.count).toBe(0);
    expect(ctrl.pongTrailLine.visible).toBe(false);
    expect(orbMat.color.getHex()).toBe(GAMEMODE_VFX_COLORS.pongKickoffCyan);

    ctrl.dispose();
  });

  it('drives Siege breach zone perimeter, 4 constant-width corner pylons & defender->attacker color blend', () => {
    const ctrl = new GamemodeVfxController();
    const objOrigin: [number, number, number] = [-256, 128, 32];
    const perimMat = ctrl.siegePerimeterRing.material as THREE.MeshBasicMaterial;
    const progMat = ctrl.siegeProgressRing.material as THREE.MeshBasicMaterial;

    const defHex = resolveTeamDisplayHex(2, CLASSIC_RB_COLORS, 'classic_map');
    const atkHex = resolveTeamDisplayHex(1, CLASSIC_RB_COLORS, 'classic_map');

    // Breach 0.0 -> pure defender color, progress ring hidden, 4 constant-width corner pylons
    ctrl.update(
      {
        kind: 'siege',
        scoreLimit: 3,
        attackerTeam: 1,
        defenderTeam: 2,
        siegeObjectiveOrigin: objOrigin,
        siegeObjectiveRadius: 160,
        siegeBreachProgress: 0,
      },
      CLASSIC_RB_COLORS,
      0.5,
    );
    expect(ctrl.siegeGroup.visible).toBe(true);
    expect(ctrl.siegeGroup.position.distanceTo(q2PointToThree(objOrigin))).toBeLessThan(1e-5);
    expect(ctrl.siegeGroup.scale.x).toBeCloseTo(160 * Q2_TO_M, 5);
    expect(ctrl.siegePylons.length).toBe(4);
    expect(ctrl.siegePylons[0].scale.x).toBeCloseTo(1 / (160 * Q2_TO_M), 5);
    expect(perimMat.color.getHex()).toBe(defHex);
    expect(ctrl.siegeProgressRing.visible).toBe(false);

    // Breach 0.5 -> intermediate blend between defender & attacker, progress ring visible at 0.5
    ctrl.update(
      {
        kind: 'siege',
        scoreLimit: 3,
        attackerTeam: 1,
        defenderTeam: 2,
        siegeObjectiveOrigin: objOrigin,
        siegeObjectiveRadius: 160,
        siegeBreachProgress: 0.5,
      },
      CLASSIC_RB_COLORS,
      1.0,
    );
    expect(ctrl.siegeProgressRing.visible).toBe(true);
    expect(ctrl.siegeProgressRing.scale.x).toBeCloseTo(0.5, 5);
    expect(perimMat.color.getHex()).not.toBe(defHex);
    expect(perimMat.color.getHex()).not.toBe(atkHex);
    expect(progMat.color.getHex()).toBe(atkHex);

    // Breach 1.0 -> full attacker color
    ctrl.update(
      {
        kind: 'siege',
        scoreLimit: 3,
        attackerTeam: 1,
        defenderTeam: 2,
        siegeObjectiveOrigin: objOrigin,
        siegeObjectiveRadius: 160,
        siegeBreachProgress: 1.0,
      },
      CLASSIC_RB_COLORS,
      1.5,
    );
    expect(perimMat.color.getHex()).toBe(atkHex);
    expect(ctrl.siegeProgressRing.scale.x).toBeCloseTo(1.0, 5);

    ctrl.dispose();
  });

  it('enforces WebGPU/WebGL2 basic materials, 0 InstancedMesh, dp3NoReflection, clear() & idempotent dispose()', () => {
    const scene = new THREE.Scene();
    const ctrl = new GamemodeVfxController(scene);
    const activeState: ModeRuntimeStateLike = {
      kind: 'koth',
      scoreLimit: 100,
      hillOrigin: [0, 0, 0],
      hillRadius: 128,
      hillCaptureProgress: 0.4,
    };
    ctrl.update(activeState, PBCUP_COLORS, 1.0);
    expect(ctrl.getActiveDrawCallCount()).toBeGreaterThan(0);

    const uniqueGeoms = new Set<THREE.BufferGeometry>();
    const uniqueMats = new Set<THREE.Material>();
    let renderableCount = 0;

    ctrl.root.traverse((obj) => {
      expect((obj as THREE.InstancedMesh).isInstancedMesh).not.toBe(true);
      expect(obj.userData.dp3NoReflection, `${obj.name} dp3NoReflection`).toBe(true);
      expect(obj.castShadow).toBe(false);
      expect(obj.receiveShadow).toBe(false);

      const line = obj as THREE.Line;
      const mesh = obj as THREE.Mesh;
      if (line.isLine) {
        renderableCount++;
        expect(line.material instanceof THREE.LineBasicMaterial).toBe(true);
        uniqueGeoms.add(line.geometry);
        uniqueMats.add(line.material as THREE.Material);
      } else if (mesh.isMesh) {
        renderableCount++;
        expect(mesh.material instanceof THREE.MeshBasicMaterial).toBe(true);
        uniqueGeoms.add(mesh.geometry);
        uniqueMats.add(mesh.material as THREE.Material);
      }
    });
    expect(renderableCount).toBeGreaterThanOrEqual(15);

    // clear() drops draw calls to 0
    ctrl.clear();
    expect(ctrl.root.visible).toBe(false);
    expect(ctrl.getActiveDrawCallCount()).toBe(0);

    // dispose() detaches from scene and disposes every unique geometry & material once
    const geomSpies = [...uniqueGeoms].map((g) => vi.spyOn(g, 'dispose'));
    const matSpies = [...uniqueMats].map((m) => vi.spyOn(m, 'dispose'));

    ctrl.dispose();
    expect(ctrl.root.parent).toBeNull();
    expect(ctrl.getActiveDrawCallCount()).toBe(0);
    for (const s of geomSpies) expect(s).toHaveBeenCalledTimes(1);
    for (const s of matSpies) expect(s).toHaveBeenCalledTimes(1);

    // Idempotent second dispose & post-dispose calls do not throw
    expect(() => ctrl.dispose()).not.toThrow();
    expect(() => {
      ctrl.update(activeState, PBCUP_COLORS, 2.0);
      ctrl.clear();
    }).not.toThrow();
    expect(ctrl.getActiveDrawCallCount()).toBe(0);
  });
});

// ============================================================================
// 2. AtmosphereController & atmospherePacks.ts
// ============================================================================

describe('Wave 6 AtmospherePacks & AtmosphereController: Time-of-Day Presets & Weather VFX', () => {
  it('validates metadata, guards, default round-trip restoration, noon/dusk separation & night visibility floors', () => {
    expect(ATMOSPHERE_PRESET_IDS).toEqual(['default', 'noon', 'dusk', 'night']);
    expect(WEATHER_MODE_IDS).toEqual(['off', 'snow', 'rain']);
    expect(MIN_NIGHT_HEMI_INTENSITY).toBe(0.95);
    expect(MIN_NIGHT_SUN_INTENSITY).toBe(1.75);
    expect(MIN_NIGHT_FILL_INTENSITY).toBe(0.65);

    for (const id of ATMOSPHERE_PRESET_IDS) {
      expect(isAtmospherePresetId(id)).toBe(true);
      expect(ATMOSPHERE_PRESET_METADATA[id].label.length).toBeGreaterThan(2);
    }
    expect(isAtmospherePresetId('apocalypse')).toBe(false);

    for (const w of WEATHER_MODE_IDS) {
      expect(isWeatherModeId(w)).toBe(true);
      expect(WEATHER_MODE_METADATA[w].label.length).toBeGreaterThan(2);
    }
    expect(isWeatherModeId('tornado')).toBe(false);

    // Distinct overrides across default / noon / dusk / night
    const basePack = LOOK_PACKS.pbcup;
    const defOv = getAtmosphereOverride('default', basePack.skyDome, basePack.cdl, basePack);
    const noonOv = getAtmosphereOverride('noon', basePack.skyDome, basePack.cdl, basePack);
    const duskOv = getAtmosphereOverride('dusk', basePack.skyDome, basePack.cdl, basePack);
    const nightOv = getAtmosphereOverride('night', basePack.skyDome, basePack.cdl, basePack);

    expect(defOv.isDefault).toBe(true);
    expect(defOv.sunColor).toBe(basePack.sunColor);
    expect(defOv.sunIntensity).toBe(basePack.sunIntensity);
    expect(defOv.hemiIntensity).toBe(basePack.hemiIntensity);
    expect(defOv.fogColor).toBe(basePack.fogColor);
    expect(defOv.fogDensity).toBe(basePack.fogDensity);
    expect(defOv.skyDome.zenith).toBe(basePack.skyDome.zenith);

    // Noon & Dusk produce distinct sky palettes, sunlight colors, fog & CDL grades
    expect(noonOv.sunColor).not.toBe(duskOv.sunColor);
    expect(noonOv.skyDome.zenith).not.toBe(duskOv.skyDome.zenith);
    expect(noonOv.fogColor).not.toBe(duskOv.fogColor);
    expect(noonOv.cdl.slope[0]).not.toBe(duskOv.cdl.slope[0]);

    // Night enforces strict competitive visibility floors & starry stadium floodlights
    expect(nightOv.hemiIntensity).toBeGreaterThanOrEqual(MIN_NIGHT_HEMI_INTENSITY);
    expect(nightOv.sunIntensity).toBeGreaterThanOrEqual(MIN_NIGHT_SUN_INTENSITY);
    expect(nightOv.fillIntensity).toBeGreaterThanOrEqual(MIN_NIGHT_FILL_INTENSITY);
    expect(nightOv.skyDome.starIntensity).toBeGreaterThanOrEqual(0.45);
    expect(nightOv.skyDome.stadiumFloodGlows).toBe(true);
    // Lifted dark-bunker ambient ground luminance (never pitch-black 0x000000!)
    const groundCol = new THREE.Color(nightOv.hemiGroundColor);
    expect(groundCol.r + groundCol.g + groundCol.b).toBeGreaterThan(0.15);

    // applyAtmosphereToScene round-trip: default -> night -> default restores baseline + preserves CubeTexture!
    const sceneColorBg = new THREE.Scene();
    sceneColorBg.background = new THREE.Color(0x111111);
    const lights = {
      sunLight: new THREE.DirectionalLight(0xffffff, 1.0),
      hemiLight: new THREE.HemisphereLight(0xffffff, 0x222222, 0.5),
      fillLight: new THREE.DirectionalLight(0xffffff, 0.5),
      viewmodelLight: new THREE.PointLight(0xffffff, 1.0),
    };
    const fog = new THREE.FogExp2(0x111111, 0.001);
    const skyUniforms = {
      zenithColor: { value: new THREE.Color() },
      horizonColor: { value: new THREE.Color() },
      sunColor: { value: new THREE.Color() },
      sunDirection: { value: new THREE.Vector3() },
      skyGain: { value: 1.0 },
      starIntensity: { value: 0.0 },
    };

    applyAtmosphereToScene(sceneColorBg, lights, fog, skyUniforms, 'default', basePack);
    const baselineSunHex = lights.sunLight.color.getHex();
    const baselineFogHex = fog.color.getHex();
    const baselineFogDensity = fog.density;
    const baselineHemiInt = lights.hemiLight.intensity;

    applyAtmosphereToScene(sceneColorBg, lights, fog, skyUniforms, 'night', basePack);
    expect(lights.hemiLight.intensity).toBeGreaterThanOrEqual(MIN_NIGHT_HEMI_INTENSITY);
    expect(lights.sunLight.intensity).toBeGreaterThanOrEqual(MIN_NIGHT_SUN_INTENSITY);
    expect(lights.fillLight.intensity).toBeGreaterThanOrEqual(MIN_NIGHT_FILL_INTENSITY);
    expect(skyUniforms.starIntensity.value).toBeGreaterThanOrEqual(0.45);
    expect((sceneColorBg.background as THREE.Color).getHex()).toBe(nightOv.clearColor);

    // Round-trip back to 'default' restores exact baseline values!
    applyAtmosphereToScene(sceneColorBg, lights, fog, skyUniforms, 'default', basePack);
    expect(lights.sunLight.color.getHex()).toBe(baselineSunHex);
    expect(fog.color.getHex()).toBe(baselineFogHex);
    expect(fog.density).toBeCloseTo(baselineFogDensity, 6);
    expect(lights.hemiLight.intensity).toBeCloseTo(baselineHemiInt, 6);

    // Retail CubeTexture background MUST stay intact (not overwritten with THREE.Color!)
    const sceneCubeBg = new THREE.Scene();
    const cubeTex = new THREE.CubeTexture();
    sceneCubeBg.background = cubeTex;
    applyAtmosphereToScene(sceneCubeBg, lights, fog, skyUniforms, 'night', basePack);
    expect(sceneCubeBg.background).toBe(cubeTex);
  });

  it('enforces 0 idle work when weather is off, 1 draw call + zero realloc + strict 28m wrap for snowMesh & rainLines', () => {
    const scene = new THREE.Scene();
    const ctrl = new AtmosphereController(scene);
    const halfBox = WEATHER_BOX_SIZE * 0.5; // 14m
    const expectedSnowVerts = SNOW_PARTICLE_COUNT * 4; // 1,920 verts
    const expectedSnowIndices = SNOW_PARTICLE_COUNT * 6; // 2,880 indices (960 triangles)

    expect(ctrl.root.parent).toBe(scene);
    expect(ctrl.getAtmosphere()).toBe('default');
    expect(ctrl.getWeather()).toBe('off');
    expect(ctrl.weatherGroup.visible).toBe(false);
    expect(ctrl.getActiveDrawCallCount()).toBe(0);

    // Upgraded single-draw-call 3D diamond snowMesh (crisp on WebGPU where Points clamps to 1px)
    expect(ctrl.snowMesh).toBeInstanceOf(THREE.Mesh);
    expect((ctrl.snowMesh as unknown as THREE.InstancedMesh).isInstancedMesh).not.toBe(true);
    expect(ctrl.snowMesh.material).toBeInstanceOf(THREE.MeshBasicMaterial);
    const snowMat = ctrl.snowMesh.material as THREE.MeshBasicMaterial;
    expect(snowMat.side).toBe(THREE.DoubleSide);
    expect(snowMat.transparent).toBe(true);
    expect(snowMat.depthWrite).toBe(false);

    const snowAttr = ctrl.snowMesh.geometry.getAttribute('position') as THREE.BufferAttribute;
    const snowArr = snowAttr.array as Float32Array;
    const snowIdx = ctrl.snowMesh.geometry.getIndex();
    const rainAttr = ctrl.rainLines.geometry.getAttribute('position') as THREE.BufferAttribute;
    const rainArr = rainAttr.array as Float32Array;

    expect(snowAttr.count).toBe(expectedSnowVerts); // 1,920 verts (480 diamond flakes * 4)
    expect(snowIdx).not.toBeNull();
    expect(snowIdx!.array).toBeInstanceOf(Uint16Array);
    expect(snowIdx!.count).toBe(expectedSnowIndices); // 2,880 indices (960 triangles)
    expect(snowIdx!.count / 3).toBe(960);
    expect(rainAttr.count).toBe(RAIN_SEGMENT_COUNT * 2); // 840 verts (420 segments)

    // Weather 'off' -> update() MUST do strictly 0 buffer version bumps
    const snowVerOff = snowAttr.version;
    const rainVerOff = rainAttr.version;
    ctrl.update({ x: 100, y: 20, z: -50 }, 0.016);
    expect(snowAttr.version).toBe(snowVerOff);
    expect(rainAttr.version).toBe(rainVerOff);
    expect(ctrl.getActiveDrawCallCount()).toBe(0);

    // ------------------------------------------------------------------
    // Snow mode: 1 draw call, 0 reallocs, all 1,920 verts strictly in [cam - 14, cam + 14]
    // ------------------------------------------------------------------
    ctrl.setWeather('snow');
    expect(ctrl.weatherGroup.visible).toBe(true);
    expect(ctrl.snowMesh.visible).toBe(true);
    expect(ctrl.rainLines.visible).toBe(false);
    expect(ctrl.getActiveDrawCallCount()).toBe(1);

    const teleportCam = { x: 500, y: 120, z: -340 };
    for (const dt of [0.016, 0, -1, 10, Number.NaN, 0.033]) {
      ctrl.update(teleportCam, dt);
    }
    // Non-finite camera guard must keep all 1,920 vertices finite
    ctrl.update({ x: Number.NaN, y: Number.POSITIVE_INFINITY, z: Number.NEGATIVE_INFINITY }, 0.016);

    expect(ctrl.snowMesh.geometry.getAttribute('position')).toBe(snowAttr);
    expect(ctrl.snowMesh.geometry.getAttribute('position').array).toBe(snowArr);
    expect(ctrl.snowMesh.geometry.getIndex()).toBe(snowIdx);
    for (let v = 0; v < expectedSnowVerts; v++) {
      const x = snowArr[v * 3];
      const y = snowArr[v * 3 + 1];
      const z = snowArr[v * 3 + 2];
      expect(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)).toBe(true);
      expect(x).toBeGreaterThanOrEqual(teleportCam.x - halfBox - 1e-4);
      expect(x).toBeLessThanOrEqual(teleportCam.x + halfBox + 1e-4);
      expect(y).toBeGreaterThanOrEqual(teleportCam.y - halfBox - 1e-4);
      expect(y).toBeLessThanOrEqual(teleportCam.y + halfBox + 1e-4);
      expect(z).toBeGreaterThanOrEqual(teleportCam.z - halfBox - 1e-4);
      expect(z).toBeLessThanOrEqual(teleportCam.z + halfBox + 1e-4);
    }

    // Verify each diamond flake is non-degenerate (9–15cm crystal diagonal span)
    for (let f = 0; f < SNOW_PARTICLE_COUNT; f++) {
      const b = f * 12;
      const diag1 = Math.hypot(
        snowArr[b + 6] - snowArr[b],
        snowArr[b + 7] - snowArr[b + 1],
        snowArr[b + 8] - snowArr[b + 2],
      );
      const diag2 = Math.hypot(
        snowArr[b + 9] - snowArr[b + 3],
        snowArr[b + 10] - snowArr[b + 4],
        snowArr[b + 11] - snowArr[b + 5],
      );
      expect(diag1).toBeGreaterThanOrEqual(0.08);
      expect(diag1).toBeLessThanOrEqual(0.18);
      expect(diag2).toBeGreaterThanOrEqual(0.08);
      expect(diag2).toBeLessThanOrEqual(0.18);
    }

    // ------------------------------------------------------------------
    // Rain mode: 1 draw call, 0 reallocs, head & tail strictly in [cam - 14, cam + 14]
    // ------------------------------------------------------------------
    ctrl.setWeather('rain');
    expect(ctrl.weatherGroup.visible).toBe(true);
    expect(ctrl.snowMesh.visible).toBe(false);
    expect(ctrl.rainLines.visible).toBe(true);
    expect(ctrl.getActiveDrawCallCount()).toBe(1);

    const teleportCam2 = { x: -420, y: 85, z: 610 };
    for (const dt of [0.016, 0, -2, 25, Number.NaN, 0.02]) {
      ctrl.update(teleportCam2, dt);
    }
    expect(ctrl.rainLines.geometry.getAttribute('position')).toBe(rainAttr);
    expect(ctrl.rainLines.geometry.getAttribute('position').array).toBe(rainArr);

    for (let v = 0; v < RAIN_SEGMENT_COUNT * 2; v++) {
      const x = rainArr[v * 3];
      const y = rainArr[v * 3 + 1];
      const z = rainArr[v * 3 + 2];
      expect(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)).toBe(true);
      expect(x).toBeGreaterThanOrEqual(teleportCam2.x - halfBox - 1e-4);
      expect(x).toBeLessThanOrEqual(teleportCam2.x + halfBox + 1e-4);
      expect(y).toBeGreaterThanOrEqual(teleportCam2.y - halfBox - 1e-4);
      expect(y).toBeLessThanOrEqual(teleportCam2.y + halfBox + 1e-4);
      expect(z).toBeGreaterThanOrEqual(teleportCam2.z - halfBox - 1e-4);
      expect(z).toBeLessThanOrEqual(teleportCam2.z + halfBox + 1e-4);
    }

    // Strict WebGPU/WebGL2 safety audit (0 InstancedMesh, dp3NoReflection === true)
    ctrl.root.traverse((obj) => {
      expect((obj as THREE.InstancedMesh).isInstancedMesh).not.toBe(true);
      expect(obj.userData.dp3NoReflection, `${obj.name} dp3NoReflection`).toBe(true);
      expect(obj.castShadow).toBe(false);
      expect(obj.receiveShadow).toBe(false);
    });

    // Clean idempotent dispose()
    const snowGeomSpy = vi.spyOn(ctrl.snowMesh.geometry, 'dispose');
    const snowMatSpy = vi.spyOn(ctrl.snowMesh.material as THREE.Material, 'dispose');
    const rainGeomSpy = vi.spyOn(ctrl.rainLines.geometry, 'dispose');
    const rainMatSpy = vi.spyOn(ctrl.rainLines.material as THREE.Material, 'dispose');

    ctrl.dispose();
    expect(ctrl.root.parent).toBeNull();
    expect(ctrl.weatherGroup.visible).toBe(false);
    expect(ctrl.getActiveDrawCallCount()).toBe(0);
    expect(snowGeomSpy).toHaveBeenCalledTimes(1);
    expect(snowMatSpy).toHaveBeenCalledTimes(1);
    expect(rainGeomSpy).toHaveBeenCalledTimes(1);
    expect(rainMatSpy).toHaveBeenCalledTimes(1);

    // Repeat dispose & post-dispose calls do not throw
    expect(() => ctrl.dispose()).not.toThrow();
    expect(() => {
      ctrl.setWeather('snow');
      ctrl.update(teleportCam, 0.016);
    }).not.toThrow();
    expect(ctrl.getActiveDrawCallCount()).toBe(0);
  });

  it('compiles snowMesh and rainLines cleanly on BOTH WGSLNodeBuilder (WebGPU) and GLSLNodeBuilder (WebGL2)', () => {
    const g = globalThis as unknown as { ImageBitmap?: unknown };
    if (typeof g.ImageBitmap === 'undefined') {
      g.ImageBitmap = class ImageBitmapStub {};
    }

    const ctrl = new AtmosphereController();
    const compileDualBackend = (obj: THREE.Object3D, label: string) => {
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(90, 16 / 9, 0.06, 200);
      const sun = new THREE.DirectionalLight(0xffffff, 1.8);
      sun.position.set(10, 20, 10);
      scene.add(sun);

      // 1. WebGPU WGSLNodeBuilder
      const wgslCanvas = {
        width: 1280,
        height: 720,
        style: {},
        getContext: () => null,
        addEventListener: () => {},
        removeEventListener: () => {},
      } as unknown as HTMLCanvasElement;
      const wgslRenderer = new THREE.WebGPURenderer({ canvas: wgslCanvas });
      (wgslRenderer as unknown as { _initialized: boolean })._initialized = true;
      const wgslBackend = wgslRenderer.backend as unknown as {
        createNodeBuilder: (o: THREE.Object3D, r: THREE.WebGPURenderer) => {
          scene: THREE.Scene;
          camera: THREE.Camera;
          lightsNode: THREE.LightsNode;
          vertexShader: string;
          fragmentShader: string;
          build: () => void;
        };
        compatibilityMode: boolean;
        getMaxAnisotropy: () => number;
        hasFeature: () => boolean;
        hasCompatibility: () => boolean;
      };
      wgslBackend.compatibilityMode = false;
      wgslBackend.getMaxAnisotropy = () => 8;
      wgslBackend.hasFeature = () => false;
      wgslBackend.hasCompatibility = () => false;

      const wgslBuilder = wgslBackend.createNodeBuilder(obj, wgslRenderer);
      wgslBuilder.scene = scene;
      wgslBuilder.camera = camera;
      wgslBuilder.lightsNode = new THREE.LightsNode().setLights([sun]);
      expect(() => wgslBuilder.build(), `${label} WGSL build`).not.toThrow();

      const wgslVert = String(wgslBuilder.vertexShader ?? '');
      const wgslFrag = String(wgslBuilder.fragmentShader ?? '');
      expect(wgslVert.length, `${label} WGSL vert`).toBeGreaterThan(100);
      expect(wgslFrag.length, `${label} WGSL frag`).toBeGreaterThan(100);
      expect(wgslVert, `${label} WGSL vert NaN/undefined`).not.toMatch(/\bundefined\b|\bNaN\b/);
      expect(wgslFrag, `${label} WGSL frag NaN/undefined`).not.toMatch(/\bundefined\b|\bNaN\b/);

      // 2. WebGL2 GLSLNodeBuilder
      const stubGl = {
        getExtension: () => null,
        getParameter: () => 8,
        MAX_TEXTURE_IMAGE_UNITS: 0x8872,
        MAX_VERTEX_TEXTURE_IMAGE_UNITS: 0x8b4c,
        MAX_COMBINED_TEXTURE_IMAGE_UNITS: 0x8b4d,
      };
      const glslCanvas = {
        width: 1280,
        height: 720,
        style: {},
        getContext: () => stubGl,
        addEventListener: () => {},
        removeEventListener: () => {},
      } as unknown as HTMLCanvasElement;
      const glslRenderer = new THREE.WebGPURenderer({ canvas: glslCanvas, forceWebGL: true });
      (glslRenderer as unknown as { _initialized: boolean })._initialized = true;
      const glslBackend = glslRenderer.backend as unknown as {
        createNodeBuilder: (o: THREE.Object3D, r: THREE.WebGPURenderer) => {
          scene: THREE.Scene;
          camera: THREE.Camera;
          lightsNode: THREE.LightsNode;
          vertexShader: string;
          fragmentShader: string;
          build: () => void;
        };
        compatibilityMode: boolean;
        getMaxAnisotropy: () => number;
        hasFeature: () => boolean;
        hasCompatibility: () => boolean;
        gl: unknown;
      };
      glslBackend.gl = stubGl;
      glslBackend.compatibilityMode = true;
      glslBackend.getMaxAnisotropy = () => 8;
      glslBackend.hasFeature = () => false;
      glslBackend.hasCompatibility = () => false;

      const glslBuilder = glslBackend.createNodeBuilder(obj, glslRenderer);
      glslBuilder.scene = scene;
      glslBuilder.camera = camera;
      glslBuilder.lightsNode = new THREE.LightsNode().setLights([sun]);
      expect(() => glslBuilder.build(), `${label} GLSL build`).not.toThrow();

      const glslVert = String(glslBuilder.vertexShader ?? '');
      const glslFrag = String(glslBuilder.fragmentShader ?? '');
      expect(glslVert.length, `${label} GLSL vert`).toBeGreaterThan(100);
      expect(glslFrag.length, `${label} GLSL frag`).toBeGreaterThan(100);
      expect(glslVert, `${label} GLSL vert NaN/undefined`).not.toMatch(/\bundefined\b|\bNaN\b/);
      expect(glslFrag, `${label} GLSL frag NaN/undefined`).not.toMatch(/\bundefined\b|\bNaN\b/);
    };

    compileDualBackend(ctrl.snowMesh, 'AtmosphereController.snowMesh');
    compileDualBackend(ctrl.rainLines, 'AtmosphereController.rainLines');
    ctrl.dispose();
  });
});
