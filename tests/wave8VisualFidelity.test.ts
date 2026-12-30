import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three/webgpu';
import type { TeamColorsMap } from '../packages/bsp/src/index.js';
import { createFirstPersonMarkerRig } from '../apps/client/src/render/models.js';
import { MuzzleCo2VfxSystem } from '../apps/client/src/visuals/wave2/muzzleCo2Vfx.js';
import {
  createCarriedFlagClothMaterial,
  createCharacterRig,
} from '../apps/client/src/render/characterRig.js';
import {
  DEFAULT_PLAYER_IQM_URL,
  parseIqm,
  registerLoadedPlayerIqm,
} from '../apps/client/src/render/iqmLoader.js';
import {
  CLASSIC_TEAM_HEX,
  resolveTeamDisplayHex,
} from '../apps/client/src/visuals/teamPalette.js';

const PBALL_DIR =
  process.env.DP3_PBALL_DIR || path.resolve(process.cwd(), '../DP3/DP3-RTX-main/Q2RTX/pball');

function readPballBytes(relPath: string): Uint8Array | null {
  const full = path.join(PBALL_DIR, relPath);
  if (!fs.existsSync(full)) return null;
  return new Uint8Array(fs.readFileSync(full));
}

function compileDualBackendStrict(
  obj: THREE.Object3D,
  label: string,
): {
  wgsl: { vertexShader: string; fragmentShader: string };
  glsl: { vertexShader: string; fragmentShader: string };
} {
  const g = globalThis as unknown as { ImageBitmap?: unknown };
  if (typeof g.ImageBitmap === 'undefined') {
    g.ImageBitmap = class ImageBitmapStub {};
  }

  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

  try {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(90, 16 / 9, 0.06, 200);
    const sun = new THREE.DirectionalLight(0xffffff, 1.8);
    sun.position.set(10, 20, 10);
    scene.add(sun);
    scene.add(new THREE.HemisphereLight(0xaaccff, 0x332211, 0.8));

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
    expect(glslFrag, `${label} GLSL no texelFetch`).not.toContain('texelFetch');

    expect(warnSpy, `${label} 0 shader warnings`).not.toHaveBeenCalled();
    expect(errSpy, `${label} 0 shader errors`).not.toHaveBeenCalled();

    return {
      wgsl: { vertexShader: wgslVert, fragmentShader: wgslFrag },
      glsl: { vertexShader: glslVert, fragmentShader: glslFrag },
    };
  } finally {
    warnSpy.mockRestore();
    errSpy.mockRestore();
  }
}

// ============================================================================
// 1. Feathered CO2 Muzzle Vapor (`models.ts` + `muzzleCo2Vfx.ts`)
// ============================================================================

describe('Wave 8 Phase 1 — Feathered CO2 Muzzle Vapor (models.ts & muzzleCo2Vfx.ts)', () => {
  it('replaces hard-edged sphere flash with single-draw crossed soft-quad CO2 vapor & smooth fade lifecycle', () => {
    const rig = createFirstPersonMarkerRig('purple');
    const flash = rig.muzzleFlash;

    expect(flash).toBeInstanceOf(THREE.Mesh);
    expect(flash.name).toBe('fp_muzzle_flash');
    expect(flash.geometry).not.toBeInstanceOf(THREE.SphereGeometry);
    expect(flash.geometry.type).not.toBe('SphereGeometry');

    // Crossed 2-quad merged BufferGeometry: 8 vertices, 12 indices (4 triangles), 1 single mesh!
    const posAttr = flash.geometry.getAttribute('position') as THREE.BufferAttribute;
    const idxAttr = flash.geometry.getIndex();
    expect(posAttr.count).toBe(8);
    expect(idxAttr).not.toBeNull();
    expect(idxAttr!.count).toBe(12);
    expect(idxAttr!.count / 3).toBe(4);

    // Feathered MeshBasicNodeMaterial contract
    expect(flash.material).toBeInstanceOf(THREE.MeshBasicNodeMaterial);
    const mat = flash.material as THREE.MeshBasicNodeMaterial;
    expect(mat.transparent).toBe(true);
    expect(mat.depthWrite).toBe(false);
    expect(mat.side).toBe(THREE.DoubleSide);

    const uOpacity = flash.userData.uFlashOpacity as { value: number } | undefined;
    expect(uOpacity).toBeDefined();

    // Idle state: hidden & 0 opacity (0 draw calls idle!)
    expect(flash.visible).toBe(false);
    expect(uOpacity!.value).toBe(0);

    // Trigger shot recoil + step 1 frame -> visible with positive feathered opacity, smoothly fades monotonically to 0 & hidden
    rig.triggerRecoil(0.08);
    rig.update(0.004, 0, true, false, false);
    expect(flash.visible).toBe(true);
    expect(uOpacity!.value).toBeGreaterThan(0.2);

    const opacities: number[] = [uOpacity!.value];
    for (let i = 0; i < 6; i++) {
      rig.update(0.01, 0, true, false, false);
      opacities.push(uOpacity!.value);
    }

    // Monotonic non-increasing fade
    for (let i = 1; i < opacities.length; i++) {
      expect(opacities[i], `fade step ${i}`).toBeLessThanOrEqual(opacities[i - 1] + 1e-6);
    }
    expect(opacities[opacities.length - 1]).toBeLessThan(opacities[0]);

    // Step past 56ms puff lifetime -> returns cleanly to visible=false & opacity=0
    rig.update(0.05, 0, true, false, false);
    rig.update(0.05, 0, true, false, false);
    expect(flash.visible).toBe(false);
    expect(uOpacity!.value).toBe(0);
  });

  it('compiles BOTH fp_muzzle_flash and MuzzleCo2VfxSystem cleanly on WGSLNodeBuilder (WebGPU) & GLSLNodeBuilder (WebGL2)', () => {
    const rig = createFirstPersonMarkerRig('blue');
    compileDualBackendStrict(rig.muzzleFlash, 'models.fp_muzzle_flash');

    const co2 = new MuzzleCo2VfxSystem({ initialPreset: 'esports' });
    expect((co2.mesh as unknown as THREE.InstancedMesh).isInstancedMesh).not.toBe(true);
    expect(co2.mesh.visible).toBe(false);
    compileDualBackendStrict(co2.mesh, 'MuzzleCo2VfxSystem.mesh');
    co2.dispose();
  });
});

// ============================================================================
// 2. Upgraded 3P Carried CTF Back-Flag (`characterRig.ts`)
// ============================================================================

describe('Wave 8 Phase 1 — Upgraded 3P Carried CTF Back-Flag (characterRig.ts)', () => {
  const FOUR_TEAM_MAP: TeamColorsMap = {
    1: 'red',
    2: 'blue',
    3: 'purple',
    4: 'yellow',
  };

  function findCarriedFlagParts(root: THREE.Object3D) {
    const group = root.getObjectByName('dp3_carried_flag') as THREE.Group | undefined;
    const pole = root.getObjectByName('dp3_carried_flag_pole') as THREE.Mesh | undefined;
    const collar = root.getObjectByName('dp3_carried_flag_collar') as THREE.Mesh | undefined;
    const finial = root.getObjectByName('dp3_carried_flag_finial') as THREE.Mesh | undefined;
    const cloth = root.getObjectByName('dp3_carried_flag_cloth') as THREE.Mesh | undefined;
    return { group, pole, collar, finial, cloth };
  }

  it('verifies idle invisibility, pole/collar/finial/cloth geometry, depthTest===true & +14° non-clipping clearance across poses', () => {
    const rig = createCharacterRig('red');
    const parts = findCarriedFlagParts(rig.root);

    expect(parts.group).toBeDefined();
    expect(parts.pole).toBeDefined();
    expect(parts.collar).toBeDefined();
    expect(parts.finial).toBeDefined();
    expect(parts.cloth).toBeDefined();

    // Starts hidden -> strictly 0 active draw calls when not carrying!
    expect(parts.group!.visible).toBe(false);

    // Pole (0.022m radius × 1.25m height), Finial (0.036m), Cloth (0.76 × 0.46, 10×4 segments)
    const poleParams = (parts.pole!.geometry as THREE.CylinderGeometry).parameters;
    expect(poleParams.radiusTop).toBeCloseTo(0.022, 4);
    expect(poleParams.radiusBottom).toBeCloseTo(0.022, 4);
    expect(poleParams.height).toBeCloseTo(1.25, 4);

    const finialParams = (parts.finial!.geometry as THREE.SphereGeometry).parameters;
    expect(finialParams.radius).toBeCloseTo(0.036, 4);

    const clothParams = (parts.cloth!.geometry as THREE.PlaneGeometry).parameters;
    expect(clothParams.width).toBeCloseTo(0.76, 4);
    expect(clothParams.height).toBeCloseTo(0.46, 4);
    expect(clothParams.widthSegments).toBe(10);
    expect(clothParams.heightSegments).toBe(4);

    // Backward tilt ~14° (0.244 rad) and cloth oriented backward (+Z) with hoist edge flush at pole
    expect(parts.group!.rotation.x).toBeCloseTo(0.244, 2);
    expect(parts.cloth!.rotation.y).toBeCloseTo(-Math.PI / 2, 5);
    // Cloth local x = -0.38 (hoist u=0) rotated -90° around Y maps to local +Z = -(-0.38) -> wait:
    // Verify exact world-space hoist & fly Z in carriedFlag local frame!
    parts.group!.updateMatrixWorld(true);
    const hoistInFlag = new THREE.Vector3(-0.38, 0, 0).applyMatrix4(parts.cloth!.matrix);
    const flyInFlag = new THREE.Vector3(0.38, 0, 0).applyMatrix4(parts.cloth!.matrix);
    expect(hoistInFlag.z, 'hoist edge flush near pole z≈0.02m').toBeCloseTo(0.02, 2);
    expect(flyInFlag.z, 'fly edge streams backward +Z to ~0.78m').toBeCloseTo(0.78, 2);
    expect(flyInFlag.z).toBeGreaterThan(hoistInFlag.z + 0.7);

    // Anti-wallhack invariant: strictly depthTest === true on pole, collar, finial, and cloth!
    for (const [name, mesh] of [
      ['pole', parts.pole!],
      ['collar', parts.collar!],
      ['finial', parts.finial!],
      ['cloth', parts.cloth!],
    ] as const) {
      const m = mesh.material as THREE.Material;
      expect(m.depthTest, `${name} depthTest === true`).toBe(true);
    }
    expect((parts.cloth!.material as THREE.Material).side).toBe(THREE.DoubleSide);

    // Check world-space clearance behind athlete's head/back across standing, running, crouching & eliminated poses!
    const poses: Array<{
      label: string;
      ducked: boolean;
      stride: number;
      pitch: number;
      vel: [number, number, number];
      elim?: 'none' | 'hands_up' | 'kneel';
    }> = [
      { label: 'stand', ducked: false, stride: 0, pitch: 0, vel: [0, 0, 0] },
      { label: 'run', ducked: false, stride: 1.8, pitch: -0.2, vel: [280, 0, 0] },
      { label: 'crouch', ducked: true, stride: 0.6, pitch: -0.6, vel: [120, 0, 0] },
      { label: 'elim_hands_up', ducked: false, stride: 0, pitch: 0, vel: [0, 0, 0], elim: 'hands_up' },
      { label: 'elim_kneel', ducked: true, stride: 0, pitch: 0, vel: [0, 0, 0], elim: 'kneel' },
    ];

    const poleTopWorld = new THREE.Vector3();
    const poleBaseWorld = new THREE.Vector3();
    const clothCenterWorld = new THREE.Vector3();

    for (const p of poses) {
      if (p.elim) {
        rig.setEliminatedPose?.(p.elim);
      } else {
        rig.setAlive?.(true);
      }
      for (let k = 0; k < 6; k++) {
        rig.setPose(p.ducked, p.stride, p.pitch, 'blue', {
          dt: 0.03,
          velocity: p.vel,
          alive: !p.elim,
          eliminatedPose: p.elim ?? 'none',
        });
      }
      rig.root.updateMatrixWorld(true);
      expect(parts.group!.visible, `${p.label} carried flag visible`).toBe(true);

      poleBaseWorld.set(0, 0, 0).applyMatrix4(parts.group!.matrixWorld);
      poleTopWorld.set(0, 1.25, 0).applyMatrix4(parts.group!.matrixWorld);
      clothCenterWorld.set(0, 0.98, 0.40).applyMatrix4(parts.group!.matrixWorld);

      // Athlete faces -Z; back is +Z -> pole base, pole top & cloth MUST stay behind spine/helmet (+Z > 0.14m)!
      expect(poleBaseWorld.z, `${p.label} pole base behind back`).toBeGreaterThan(0.14);
      expect(poleTopWorld.z, `${p.label} pole top angled backward clear of helmet`).toBeGreaterThan(
        poleBaseWorld.z + 0.12,
      );
      expect(clothCenterWorld.z, `${p.label} banner streams behind pole`).toBeGreaterThan(poleBaseWorld.z + 0.35);
      expect(poleTopWorld.y, `${p.label} pole top well above shoulders`).toBeGreaterThan(0.65);
    }

    // Also verify skeletal tris.iqm anchor clearance if retail IQM is present
    const iqmBytes = readPballBytes('players/male/tris.iqm');
    if (iqmBytes) {
      registerLoadedPlayerIqm(parseIqm(iqmBytes), DEFAULT_PLAYER_IQM_URL);
      const iqmRig = createCharacterRig('purple');
      iqmRig.setPose(false, 0.5, 0, 'red', { dt: 0.03, velocity: [260, 0, 0] });
      iqmRig.root.updateMatrixWorld(true);
      const iqmParts = findCarriedFlagParts(iqmRig.root);
      const iqmBase = new THREE.Vector3(0, 0, 0).applyMatrix4(iqmParts.group!.matrixWorld);
      const iqmTop = new THREE.Vector3(0, 1.25, 0).applyMatrix4(iqmParts.group!.matrixWorld);
      expect(iqmBase.z, 'IQM pole base behind back').toBeGreaterThan(0.14);
      expect(iqmTop.z, 'IQM pole top angled backward clear of helmet').toBeGreaterThan(iqmBase.z + 0.15);
      iqmRig.dispose?.();
    }

    rig.dispose?.();
  });

  it('syncs 4 team colors + neutral gold + colorblind palette, drives uCarrierSpeed/uWavePhase & compiles WGSL + GLSL', () => {
    const rig = createCharacterRig('purple');
    const { group, cloth } = findCarriedFlagParts(rig.root);
    const uFlagColor = cloth!.userData.uFlagColor as { value: THREE.Color };
    const uCarrierSpeed = cloth!.userData.uCarrierSpeed as { value: number };
    const uWavePhase = cloth!.userData.uWavePhase as { value: number };

    // Idle (not carrying): phase & speed remain untouched
    const phaseIdle0 = uWavePhase.value;
    rig.setPose(false, 0.5, 0, null, { dt: 0.05, velocity: [300, 0, 0] });
    expect(group!.visible).toBe(false);
    expect(uWavePhase.value).toBe(phaseIdle0);

    // Classic 4 team colors + neutral gold (0xf5c542)
    for (const tc of ['red', 'blue', 'yellow', 'purple'] as const) {
      rig.setPose(false, 0, 0, tc, { dt: 0.016, velocity: [0, 0, 0] });
      expect(group!.visible).toBe(true);
      expect(uFlagColor.value.getHex(), `classic ${tc}`).toBe(CLASSIC_TEAM_HEX[tc]);
    }
    rig.setPose(false, 0, 0, 'neutral', { dt: 0.016, velocity: [0, 0, 0] });
    expect(uFlagColor.value.getHex(), 'neutral gold').toBe(0xf5c542);

    // Palette-consistent sync under colorblind_deutan
    rig.applyTeamPalette(1, 1, FOUR_TEAM_MAP, 'colorblind_deutan', 0.24);
    rig.setPose(false, 0, 0, 'blue', { dt: 0.016, velocity: [0, 0, 0] });
    expect(uFlagColor.value.getHex(), 'deutan carried blue flag').toBe(
      resolveTeamDisplayHex(2, FOUR_TEAM_MAP, 'colorblind_deutan', 1),
    );

    // Settle cleanly to standing idle first, then verify velocity-driven uCarrierSpeed rise + monotonic uWavePhase!
    for (let i = 0; i < 20; i++) {
      rig.setPose(false, 0, 0, 'red', { dt: 0.05, velocity: [0, 0, 0] });
    }
    const speedStanding = uCarrierSpeed.value;
    expect(speedStanding).toBeLessThan(0.1);
    const phaseBeforeRun = uWavePhase.value;

    for (let i = 0; i < 12; i++) {
      const prevPhase = uWavePhase.value;
      rig.setPose(false, i * 0.4, 0, 'red', { dt: 0.03, velocity: [360, 0, 0] });
      expect(uWavePhase.value).toBeGreaterThan(prevPhase);
    }
    expect(uCarrierSpeed.value).toBeGreaterThan(speedStanding + 0.8);
    expect(uWavePhase.value).toBeGreaterThan(phaseBeforeRun + 0.5);

    // Dual-backend strict WGSLNodeBuilder (WebGPU) + GLSLNodeBuilder (WebGL2) compile check
    compileDualBackendStrict(cloth!, 'characterRig.dp3_carried_flag_cloth');

    const standaloneHandle = createCarriedFlagClothMaterial(CLASSIC_TEAM_HEX.purple);
    expect(standaloneHandle.material.depthTest).toBe(true);
    const standaloneMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(0.76, 0.46, 10, 4),
      standaloneHandle.material,
    );
    compileDualBackendStrict(standaloneMesh, 'characterRig.createCarriedFlagClothMaterial');

    standaloneMesh.geometry.dispose();
    standaloneHandle.material.dispose();
    rig.dispose?.();
  });
});
