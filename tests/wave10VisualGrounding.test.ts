import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three/webgpu';
import { buildBuiltinSpeedballMap } from '../packages/bsp/src/index.js';
import { Q2_TO_M } from '../apps/client/src/render/bspMesh.js';
import {
  CONTACT_SHADOW_BASE_OPACITY,
  CONTACT_SHADOW_FLOOR_OFFSET_M,
  CONTACT_SHADOW_MAX_HEIGHT_M,
  CONTACT_SHADOW_TEXTURE_SIZE,
  ContactShadowPool,
  DEFAULT_CONTACT_SHADOW_CAPACITY,
  MAX_CONTACT_SHADOW_CAPACITY,
  MIN_CONTACT_SHADOW_CAPACITY,
  computeContactShadowAttenuation,
  createContactShadowTexture,
} from '../apps/client/src/visuals/contactShadows.js';
import {
  ClippedPaintDecalLayer,
  DECAL_DRY_COMPLETE_SEC,
  DECAL_WET_HOLD_START_SEC,
  computeDecalCureState,
} from '../apps/client/src/visuals/bspDecalClipper.js';
import {
  LOOK_PACKS,
  TOP_12_CLASSIC_MAPS,
  applyLookPackSurfaceUniforms,
  resolveLookPack,
  type LookPackId,
} from '../apps/client/src/visuals/lookPacks.js';

function compileMeshDualBackend(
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

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(90, 16 / 9, 0.06, 200);
  const sun = new THREE.DirectionalLight(0xffffff, 1.8);
  sun.position.set(10, 20, 10);
  scene.add(sun);
  scene.add(new THREE.HemisphereLight(0xaaccff, 0x332211, 0.8));

  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

  try {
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

    expect(warnSpy.mock.calls, `${label} 0 shader warnings`).toEqual([]);
    expect(errSpy.mock.calls, `${label} 0 shader errors`).toEqual([]);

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
// 1. 1-Draw-Call Soft Contact Shadows (`contactShadows.ts`)
// ============================================================================

describe('Wave 10 Phase 1 — 1-Draw-Call Soft Contact Shadows (contactShadows.ts)', () => {
  it('generates a 64x64 Gaussian DataTexture with flipY=false, bright center, and exact 0 alpha on all 4 perimeter edges', () => {
    const tex = createContactShadowTexture(CONTACT_SHADOW_TEXTURE_SIZE);
    expect(tex).toBeInstanceOf(THREE.DataTexture);
    expect(tex.image.width).toBe(64);
    expect(tex.image.height).toBe(64);
    expect(tex.flipY).toBe(false);
    expect(tex.generateMipmaps).toBe(false);
    expect(tex.format).toBe(THREE.RGBAFormat);
    expect(tex.type).toBe(THREE.UnsignedByteType);
    expect(tex.minFilter).toBe(THREE.LinearFilter);
    expect(tex.magFilter).toBe(THREE.LinearFilter);

    const data = tex.image.data as Uint8Array;
    const dim = 64;

    // Bright Gaussian peak near the center
    const centerAlpha = data[(32 * dim + 32) * 4 + 3];
    expect(centerAlpha, 'Gaussian center alpha').toBeGreaterThan(220);

    // Exact 0 alpha around the entire 1px perimeter (all 4 borders -> zero square cutout edges!)
    for (let i = 0; i < dim; i++) {
      expect(data[(0 * dim + i) * 4 + 3], `top border x=${i}`).toBe(0);
      expect(data[((dim - 1) * dim + i) * 4 + 3], `bottom border x=${i}`).toBe(0);
      expect(data[(i * dim + 0) * 4 + 3], `left border y=${i}`).toBe(0);
      expect(data[(i * dim + (dim - 1)) * 4 + 3], `right border y=${i}`).toBe(0);
    }

    tex.dispose();
  });

  it('computes monotonic height attenuation, radius softness expansion, 3.2m cull, zero-GC out reuse, and non-finite safety', () => {
    const baseR = 0.65;
    const heights = [0, 0.4, 0.9, 1.5, 2.2, 2.8, CONTACT_SHADOW_MAX_HEIGHT_M, 5.0];
    const results = heights.map((h) => computeContactShadowAttenuation(h, baseR));

    expect(results[0].visible).toBe(true);
    expect(results[0].opacity).toBeCloseTo(CONTACT_SHADOW_BASE_OPACITY, 6);
    expect(results[0].effectiveRadius).toBeCloseTo(baseR, 6);

    // Opacity decreases monotonically with height; radius grows smoothly up to 2.5m
    for (let i = 1; i < results.length; i++) {
      expect(results[i].opacity, `height ${heights[i]} monotonic opacity`).toBeLessThanOrEqual(
        results[i - 1].opacity,
      );
      expect(results[i].effectiveRadius, `height ${heights[i]} monotonic radius`).toBeGreaterThanOrEqual(
        results[i - 1].effectiveRadius,
      );
    }
    expect(results[1].opacity).toBeLessThan(results[0].opacity);
    expect(results[4].effectiveRadius).toBeGreaterThan(results[0].effectiveRadius);
    expect(results[4].effectiveRadius).toBeCloseTo(baseR * (1 + 2.2 * 0.28), 6);

    // Strictly culled at >= 3.2m
    expect(results[6].opacity).toBe(0);
    expect(results[6].visible).toBe(false);
    expect(results[7].opacity).toBe(0);
    expect(results[7].visible).toBe(false);

    // Negative height clamps cleanly to ground contact
    const neg = computeContactShadowAttenuation(-1.2, baseR);
    expect(neg.opacity).toBeCloseTo(CONTACT_SHADOW_BASE_OPACITY, 6);
    expect(neg.effectiveRadius).toBeCloseTo(baseR, 6);
    expect(neg.visible).toBe(true);

    // Optional `out` struct reused in-place (0 heap allocations)
    const out = { opacity: -1, effectiveRadius: -1, visible: false };
    const ret = computeContactShadowAttenuation(0.5, 0.5, 1.0, out);
    expect(ret).toBe(out);
    expect(out.visible).toBe(true);

    // Non-finite & non-positive inputs stay strictly finite and invisible
    for (const [h, r] of [
      [Number.NaN, 0.5],
      [Number.POSITIVE_INFINITY, 0.5],
      [0.2, Number.NaN],
      [0.2, 0],
      [0.2, -1],
    ] as const) {
      const bad = computeContactShadowAttenuation(h, r);
      expect(bad.visible).toBe(false);
      expect(bad.opacity).toBe(0);
      expect(Number.isFinite(bad.opacity) && Number.isFinite(bad.effectiveRadius)).toBe(true);
    }
  });

  it('enforces 1-draw-call InstancedBufferGeometry contract, capacity clamping, idle 0-upload, Q2 coords, dual WGSL/GLSL compile & idempotent dispose', () => {
    const parent = new THREE.Group();
    const pool = new ContactShadowPool({ parent });

    // Contract & repo InstancedMesh guardrail compliance
    expect(pool.mesh).toBeInstanceOf(THREE.Mesh);
    expect(pool.geometry).toBeInstanceOf(THREE.InstancedBufferGeometry);
    expect(pool.getCapacity()).toBe(DEFAULT_CONTACT_SHADOW_CAPACITY);
    expect(pool.getCapacity()).toBe(64);
    expect(pool.getVertexAttributeCount()).toBe(4);
    expect(pool.getVertexAttributeCount()).toBeLessThanOrEqual(7);
    expect(Object.keys(pool.geometry.attributes).sort()).toEqual([
      'aShadowAlpha',
      'aShadowPose',
      'position',
      'uv',
    ]);
    expect(pool.mesh.parent).toBe(parent);
    expect(pool.mesh.frustumCulled).toBe(false);
    expect(pool.mesh.userData.dp3NoReflection).toBe(true);
    expect(pool.mesh.userData.dp3NoDynamicShadow).toBe(true);
    expect(pool.mesh.userData.dp3NoReflectiveOverride).toBe(true);

    // Starts hidden with 0 draw calls
    expect(pool.mesh.visible).toBe(false);
    expect(pool.geometry.instanceCount).toBe(0);
    expect(pool.getActiveCount()).toBe(0);
    expect(pool.getActiveDrawCallCount()).toBe(0);

    // Capacity clamping bounds [1, 256]
    const minPool = new ContactShadowPool({ capacity: -10 });
    expect(minPool.getCapacity()).toBe(MIN_CONTACT_SHADOW_CAPACITY);
    minPool.dispose();
    const maxPool = new ContactShadowPool({ capacity: 999 });
    expect(maxPool.getCapacity()).toBe(MAX_CONTACT_SHADOW_CAPACITY);
    maxPool.dispose();

    // Compile idle (instanceCount = 0) through BOTH WGSLNodeBuilder & GLSLNodeBuilder!
    compileMeshDualBackend(pool.mesh, 'ContactShadowPool(idle)');

    // Snapshot preallocated GPU typed arrays to assert zero reallocations
    const poseAttr = pool.geometry.getAttribute('aShadowPose') as THREE.InstancedBufferAttribute;
    const alphaAttr = pool.geometry.getAttribute('aShadowAlpha') as THREE.InstancedBufferAttribute;
    const poseArrayRef = poseAttr.array;
    const alphaArrayRef = alphaAttr.array;

    // Populate with pushShadowQ2 + pushShadow
    pool.beginFrame();
    const pushedQ2 = pool.pushShadowQ2([160, -96, 80], 48, 0.55, 1.0);
    expect(pushedQ2).toBe(true);
    expect(pool.pushShadowQ2([Number.NaN, 0, 0], 0, 0.5)).toBe(false);
    expect(pool.pushShadow(4, 1, -2, 0.6, 0.25, 0.9)).toBe(true);
    // Above maxHeight -> skipped cleanly
    expect(pool.pushShadow(4, 1, -2, 0.6, 4.5, 1.0)).toBe(false);
    pool.endFrame();

    expect(pool.getActiveCount()).toBe(2);
    expect(pool.geometry.instanceCount).toBe(2);
    expect(pool.mesh.visible).toBe(true);
    expect(pool.getActiveDrawCallCount()).toBe(1);

    // Verify Q2 -> Three.js coordinate conversion + height attenuation on slot 0
    const expectedH = (80 - 48) * Q2_TO_M;
    const expectedAtten = computeContactShadowAttenuation(expectedH, 0.55, 1.0);
    expect(poseAttr.array[0]).toBeCloseTo(160 * Q2_TO_M, 5);
    expect(poseAttr.array[1]).toBeCloseTo(48 * Q2_TO_M + CONTACT_SHADOW_FLOOR_OFFSET_M, 5);
    expect(poseAttr.array[2]).toBeCloseTo(96 * Q2_TO_M, 5);
    expect(poseAttr.array[3]).toBeCloseTo(expectedAtten.effectiveRadius, 5);
    expect(alphaAttr.array[0]).toBeCloseTo(expectedAtten.opacity, 5);

    // Compile populated (instanceCount = 2) through BOTH WGSLNodeBuilder & GLSLNodeBuilder!
    const compiled = compileMeshDualBackend(pool.mesh, 'ContactShadowPool(active)');
    expect(compiled.wgsl.vertexShader).toContain('aShadowPose');
    expect(compiled.glsl.vertexShader).toContain('aShadowPose');

    // Overflow test: filling past capacity safely returns false without throwing or exceeding capacity
    pool.beginFrame();
    for (let i = 0; i < DEFAULT_CONTACT_SHADOW_CAPACITY; i++) {
      expect(pool.pushShadow(i, 0, 0, 0.5, 0.1)).toBe(true);
    }
    expect(pool.pushShadow(99, 0, 0, 0.5, 0.1)).toBe(false);
    pool.endFrame();
    expect(pool.getActiveCount()).toBe(DEFAULT_CONTACT_SHADOW_CAPACITY);
    expect(pool.geometry.instanceCount).toBe(DEFAULT_CONTACT_SHADOW_CAPACITY);
    expect(pool.getActiveDrawCallCount()).toBe(1);

    // Zero-count hide & strictly ZERO GPU buffer version bumps when idle!
    const poseVerBeforeIdle = poseAttr.version;
    const alphaVerBeforeIdle = alphaAttr.version;
    for (let frame = 0; frame < 30; frame++) {
      pool.beginFrame();
      pool.endFrame();
    }
    expect(pool.mesh.visible).toBe(false);
    expect(pool.geometry.instanceCount).toBe(0);
    expect(pool.getActiveDrawCallCount()).toBe(0);
    expect(poseAttr.version, '0 pose GPU uploads when idle').toBe(poseVerBeforeIdle);
    expect(alphaAttr.version, '0 alpha GPU uploads when idle').toBe(alphaVerBeforeIdle);

    // Strict zero buffer reallocation check
    expect(poseAttr.array).toBe(poseArrayRef);
    expect(alphaAttr.array).toBe(alphaArrayRef);

    // Clear resets immediately
    pool.beginFrame();
    pool.pushShadow(0, 0, 0, 0.5, 0);
    pool.endFrame();
    expect(pool.getActiveDrawCallCount()).toBe(1);
    pool.clear();
    expect(pool.getActiveCount()).toBe(0);
    expect(pool.geometry.instanceCount).toBe(0);
    expect(pool.mesh.visible).toBe(false);
    expect(pool.getActiveDrawCallCount()).toBe(0);

    // Idempotent dispose detaches & disables subsequent pushes
    pool.dispose();
    expect(pool.mesh.parent).toBeNull();
    expect(pool.getActiveDrawCallCount()).toBe(0);
    expect(pool.pushShadow(0, 0, 0, 0.5, 0)).toBe(false);
    expect(() => pool.dispose()).not.toThrow();

    // Guardrail check: zero `InstancedMesh` references in contactShadows.ts
    const src = fs.readFileSync(
      path.resolve(process.cwd(), 'apps/client/src/visuals/contactShadows.ts'),
      'utf8',
    );
    expect(src).not.toMatch(/InstancedMesh/);
  });
});

// ============================================================================
// 2. Wet-to-Matte Curing Sheen on BSP-Clipped Decals (`bspDecalClipper.ts`)
// ============================================================================

describe('Wave 10 Phase 1 — ClippedPaintDecalLayer Wet-to-Matte Curing Sheen (bspDecalClipper.ts)', () => {
  it('follows authentic wet-to-matte curing curve (0-10s glossy clearcoat -> 25s chalky matte) with non-finite safety', () => {
    expect(DECAL_WET_HOLD_START_SEC).toBe(8.0);
    expect(DECAL_DRY_COMPLETE_SEC).toBe(25.0);

    const t0 = computeDecalCureState(0, 0.5, 0.91);
    const t8 = computeDecalCureState(8, 0.5, 0.91);
    const t10 = computeDecalCureState(10, 0.5, 0.91);
    const t16 = computeDecalCureState(16.5, 0.5, 0.91);
    const t25 = computeDecalCureState(25, 0.5, 0.91);
    const t60 = computeDecalCureState(60, 0.5, 0.91);

    // 0..8s peak glossy wet hold
    expect(t0.wetness).toBe(1.0);
    expect(t0.dryness).toBe(0.0);
    expect(t0.roughness).toBeLessThanOrEqual(0.14);
    expect(t0.roughness).toBeGreaterThanOrEqual(0.1);
    expect(t0.clearcoat).toBeGreaterThanOrEqual(0.85);
    expect(t0.clearcoatRoughness).toBeCloseTo(0.08, 6);
    expect(t8.wetness).toBe(1.0);
    expect(t8.roughness).toBeCloseTo(t0.roughness, 6);

    // Holding strong through 10s
    expect(t10.wetness).toBeGreaterThanOrEqual(0.9);
    expect(t10.roughness).toBeLessThanOrEqual(0.18);
    expect(t10.clearcoat).toBeGreaterThanOrEqual(0.85);

    // Mid-cure smooth transition at 16.5s
    expect(t16.dryness).toBeCloseTo(0.5, 4);
    expect(t16.wetness).toBeCloseTo(0.5, 4);
    expect(t16.roughness).toBeGreaterThan(t10.roughness);
    expect(t16.roughness).toBeLessThan(t25.roughness);
    expect(t16.clearcoat).toBeLessThan(t10.clearcoat);
    expect(t16.clearcoat).toBeGreaterThan(t25.clearcoat);

    // Fully cured chalky matte at >= 25s
    expect(t25.wetness).toBe(0);
    expect(t25.dryness).toBe(1);
    expect(t25.roughness).toBeGreaterThanOrEqual(0.78);
    expect(t25.roughness).toBeLessThanOrEqual(0.84);
    expect(t25.clearcoat).toBeLessThanOrEqual(0.06);
    expect(t25.clearcoat).toBeCloseTo(0.05, 6);
    expect(t25.clearcoatRoughness).toBeCloseTo(0.58, 6);
    expect(t25.desaturation).toBeCloseTo(0.18, 6);
    expect(t25.chalkLift).toBeCloseTo(0.055, 6);
    expect(t60.roughness).toBeCloseTo(t25.roughness, 6);
    expect(t60.clearcoat).toBeCloseTo(t25.clearcoat, 6);

    // Negative / NaN inputs stay clean and finite
    const neg = computeDecalCureState(-10);
    expect(neg.ageSec).toBe(0);
    expect(neg.wetness).toBe(1);
    const nan = computeDecalCureState(Number.NaN, Number.NaN, Number.NaN);
    expect(nan.ageSec).toBe(0);
    expect(Number.isFinite(nan.roughness) && Number.isFinite(nan.clearcoat)).toBe(true);
  });

  it('keeps <= 7 vertex attributes, advances uTime with 0 per-frame geometry re-uploads, and compiles cleanly on WGSL & GLSL', () => {
    const layer = new ClippedPaintDecalLayer({ maxTriangles: 256 });
    expect(layer.getVertexAttributeCount()).toBe(7);
    expect(layer.getVertexAttributeCount()).toBeLessThanOrEqual(7);
    expect(layer.mesh.userData.dp3NoReflection).toBe(true);

    // Load builtin speedball BSP & stamp a floor decal at explicit sim time
    const map = buildBuiltinSpeedballMap();
    layer.setMap(map, null);
    layer.setTime(5.0);
    expect(layer.getTime()).toBe(5.0);
    expect(layer.getTimeUniform().value).toBe(5.0);

    // Pick first upward-facing solid floor face from the indexed grid
    const grid = layer.getFaceGrid();
    expect(grid).not.toBeNull();
    const floorFace = grid!.faces.find((f) => f.ny > 0.8);
    expect(floorFace).toBeDefined();
    const cx = (floorFace!.minX + floorFace!.maxX) * 0.5;
    const cy = (floorFace!.minY + floorFace!.maxY) * 0.5;
    const cz = (floorFace!.minZ + floorFace!.maxZ) * 0.5;

    const resA = layer.addSplat({
      originThree: [cx, cy, cz],
      normalThree: [floorFace!.nx, floorFace!.ny, floorFace!.nz],
      radius: 0.45,
      color: 'blue',
      splatId: 101,
    });
    expect(resA.triangleCount).toBeGreaterThan(0);

    // Verify birthTime stamped into aDecalMeta.x matched uTime (5.0)
    const metaAttr = layer.geometry.getAttribute('aDecalMeta') as THREE.BufferAttribute;
    expect(metaAttr.array[0]).toBeCloseTo(5.0, 5);

    // Explicit spawnTimeSec override works too
    const prevVerts = layer.vertexCount;
    const resB = layer.addSplat({
      originThree: [cx + 0.4, cy, cz],
      normalThree: [floorFace!.nx, floorFace!.ny, floorFace!.nz],
      radius: 0.4,
      color: 'red',
      splatId: 102,
      spawnTimeSec: 12.25,
    });
    expect(resB.triangleCount).toBeGreaterThan(0);
    expect(metaAttr.array[prevVerts * 4]).toBeCloseTo(12.25, 5);

    // Snapshot all 7 BufferAttribute versions -> update(dt) / setTime() MUST cause ZERO geometry uploads!
    const attrNames = Object.keys(layer.geometry.attributes);
    expect(attrNames.length).toBe(7);
    const versionsBefore = new Map<string, number>();
    for (const name of attrNames) {
      versionsBefore.set(name, (layer.geometry.getAttribute(name) as THREE.BufferAttribute).version);
    }

    for (let i = 0; i < 60; i++) {
      layer.update(0.05);
    }
    expect(layer.getTime()).toBeCloseTo(8.0, 4);
    expect(layer.getTimeUniform().value).toBeCloseTo(8.0, 4);

    layer.setTime(30.0);
    expect(layer.getTime()).toBe(30.0);
    expect(layer.getTimeUniform().value).toBe(30.0);

    // Non-finite time / dt guards keep uTime finite
    layer.update(Number.NaN);
    layer.setTime(Number.NaN);
    expect(layer.getTime()).toBe(30.0);

    for (const name of attrNames) {
      const verAfter = (layer.geometry.getAttribute(name) as THREE.BufferAttribute).version;
      expect(verAfter, `0 per-frame re-uploads on ${name}`).toBe(versionsBefore.get(name));
    }

    // Dual-backend shader compilation (WGSLNodeBuilder + GLSLNodeBuilder, 0 warnings / 0 errors)
    compileMeshDualBackend(layer.mesh, 'ClippedPaintDecalLayer(curing)');

    layer.dispose();
  });
});

// ============================================================================
// 3. Top-12 Classic DP2 Map Polish Sweep (`lookPacks.ts`)
// ============================================================================

describe('Wave 10 Phase 1 — Top-12 Classic DP2 Map Lighting Polish Sweep (lookPacks.ts)', () => {
  const EXPECTED_TOP_12: readonly {
    map: (typeof TOP_12_CLASSIC_MAPS)[number];
    expectedPack: LookPackId;
    glareCapped?: boolean;
  }[] = [
    { map: 'pbcup', expectedPack: 'pbcup', glareCapped: true },
    { map: 'castle1', expectedPack: 'castle1' },
    { map: 'blitz', expectedPack: 'blitz' },
    { map: 'airtime', expectedPack: 'shazam33', glareCapped: true },
    { map: 'propaint1', expectedPack: 'castle1' },
    { map: 'midnight2', expectedPack: 'midnight2' },
    { map: 'pbcup_2fort5', expectedPack: 'pbcup', glareCapped: true },
    { map: 'shazam44', expectedPack: 'shazam33', glareCapped: true },
    { map: 'italy', expectedPack: 'castle1' },
    { map: 'siegecastle', expectedPack: 'castle1' },
    { map: 'pbcup_renoir', expectedPack: 'pbcup', glareCapped: true },
    { map: 'carpathian', expectedPack: 'pbcup', glareCapped: true },
  ];

  function linearRgbSum(hex: number): number {
    const c = new THREE.Color(hex);
    return c.r + c.g + c.b;
  }

  it('exports exact TOP_12_CLASSIC_MAPS and resolves every map & .bsp path within competitive lighting, bounce, and glare-cap bounds', () => {
    expect(TOP_12_CLASSIC_MAPS.length).toBe(12);
    expect([...TOP_12_CLASSIC_MAPS]).toEqual(EXPECTED_TOP_12.map((e) => e.map));

    for (const { map, expectedPack, glareCapped } of EXPECTED_TOP_12) {
      const pack = resolveLookPack(map);
      expect(pack.id, `${map} intentional pack (not default)`).not.toBe('default');
      expect(pack.id, `${map} resolved pack`).toBe(expectedPack);

      // Path & extension normalization
      expect(resolveLookPack(`maps/${map}.bsp`).id, `maps/${map}.bsp`).toBe(expectedPack);
      expect(resolveLookPack(`pball\\maps\\${map.toUpperCase()}.BSP`).id, `upper ${map}`).toBe(
        expectedPack,
      );

      // Competitive exposure, directional, hemi, fill, and fog bounds
      expect(Number.isFinite(pack.exposure), `${map} finite exposure`).toBe(true);
      expect(pack.exposure, `${map} exposure >= 0.94`).toBeGreaterThanOrEqual(0.94);
      expect(pack.exposure, `${map} exposure <= 1.14`).toBeLessThanOrEqual(1.14);

      expect(pack.sunIntensity, `${map} sunIntensity >= 1.60`).toBeGreaterThanOrEqual(1.6);
      expect(pack.sunIntensity, `${map} sunIntensity <= 2.25`).toBeLessThanOrEqual(2.25);

      expect(pack.hemiIntensity, `${map} hemiIntensity >= 0.98`).toBeGreaterThanOrEqual(0.98);
      expect(pack.fillIntensity, `${map} fillIntensity >= 0.62`).toBeGreaterThanOrEqual(0.62);

      expect(pack.fogDensity, `${map} fogDensity >= 0.0008`).toBeGreaterThanOrEqual(0.0008);
      expect(pack.fogDensity, `${map} fogDensity <= 0.0030`).toBeLessThanOrEqual(0.003);

      // Lifted dark-bunker/archway hemiGroundColor linear RGB sum > 0.17 (zero crushed black corners!)
      const linSum = linearRgbSum(pack.hemiGroundColor);
      expect(linSum, `${map} lifted hemiGroundColor linear sum > 0.17`).toBeGreaterThan(0.17);

      // Snow & bright daylight maps: glare-capped snowLumaCap <= 0.78 & disciplined ULTRA glint <= 0.34
      if (glareCapped) {
        expect(pack.surface.snowLumaCap, `${map} snowLumaCap <= 0.78`).toBeLessThanOrEqual(0.78);
        expect(
          pack.surface.glintStrength * 1.15,
          `${map} ULTRA glintStrength <= 0.34`,
        ).toBeLessThanOrEqual(0.34);
      }

      // Exercise surface uniforms O(1) sync cleanly
      applyLookPackSurfaceUniforms(pack, 'esports');
    }

    // Every single pack in LOOK_PACKS (including default) keeps lifted shadow floor > 0.17
    for (const [id, pack] of Object.entries(LOOK_PACKS)) {
      expect(
        linearRgbSum(pack.hemiGroundColor),
        `LOOK_PACKS.${id} lifted hemiGroundColor > 0.17`,
      ).toBeGreaterThan(0.17);
    }
  });
});
