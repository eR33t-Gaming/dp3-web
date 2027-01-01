import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three/webgpu';
import type { TeamColorsMap, TeamId } from '../packages/bsp/src/index.js';
import type { SplatEvent } from '../packages/sim/src/index.js';
import {
  BRIGHT_SKY_BACKDROP_HEX,
  BRIGHT_SNOW_BACKDROP_HEX,
  DARK_ARENA_BACKDROP_HEX,
  PAINT_BALL_RADIUS_M,
  PAINT_DROPLET_RADIUS_M,
  PAINT_PREDICTED_TRACER_WIDTH,
  PAINT_SERVER_TRACER_WIDTH,
  PaintVfxSystem,
  evaluateBallContrastProfile,
  evaluateTracerContrastProfile,
  resolveBackdropLuma,
  type ArenaBackdropMode,
} from '../apps/client/src/render/paintVfx.js';
import {
  TEAM_PALETTE_MODES,
  resolveTeamDisplayHex,
} from '../apps/client/src/visuals/teamPalette.js';

const FOUR_TEAM_MAP_COLORS: TeamColorsMap = {
  1: 'red',
  2: 'blue',
  3: 'purple',
  4: 'yellow',
};

const ALL_TEAMS: readonly TeamId[] = [1, 2, 3, 4];

function withHeadlessDocument<T>(fn: () => T): T {
  const g = globalThis as unknown as { document?: unknown };
  const prevDoc = g.document;
  const makeStubCanvas = () => {
    const baseCtx: Record<string, unknown> = {
      filter: 'none',
      fillStyle: '#fff',
      strokeStyle: '#fff',
      lineWidth: 1,
      globalAlpha: 1,
      createRadialGradient: () => ({ addColorStop: () => {} }),
      createLinearGradient: () => ({ addColorStop: () => {} }),
      getImageData: (_x: number, _y: number, w: number, h: number) => ({
        width: w,
        height: h,
        data: new Uint8ClampedArray(w * h * 4),
      }),
      createImageData: (w: number, h: number) => ({
        width: w,
        height: h,
        data: new Uint8ClampedArray(w * h * 4),
      }),
    };
    const ctxProxy = new Proxy(baseCtx, {
      get(target, prop) {
        if (prop in target) return target[prop as string];
        return () => {};
      },
    });
    return {
      width: 512,
      height: 512,
      getContext: () => ctxProxy,
    };
  };
  g.document = { createElement: () => makeStubCanvas() };
  try {
    return fn();
  } finally {
    if (prevDoc === undefined) delete g.document;
    else g.document = prevDoc;
  }
}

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
// 1. Authentic DP2 Scale & Draw-Call Invariants (`PaintVfxSystem`)
// ============================================================================

describe('Wave 11 Phase 1 — Authentic DP2 Projectile Scale & Draw-Call Invariants (paintVfx.ts)', () => {
  it('enforces exact DP2 ball (0.030m), droplet (0.016m / 240v), tracer widths (0.032 / 0.030), <= 7 attrs, 0 InstancedMesh & 0 idle draw calls', () => {
    expect(PAINT_BALL_RADIUS_M).toBe(0.03);
    expect(PAINT_DROPLET_RADIUS_M).toBe(0.016);
    expect(PAINT_SERVER_TRACER_WIDTH).toBe(0.032);
    expect(PAINT_PREDICTED_TRACER_WIDTH).toBe(0.03);
    expect(BRIGHT_SKY_BACKDROP_HEX).toBe(0xdceeff);
    expect(BRIGHT_SNOW_BACKDROP_HEX).toBe(0xe6eef5);
    expect(DARK_ARENA_BACKDROP_HEX).toBe(0x141923);

    withHeadlessDocument(() => {
      const vfx = new PaintVfxSystem();
      const ballMesh = vfx.getBallMesh();
      const trailMesh = vfx.getTrailMesh();
      const internal = vfx as unknown as {
        ballGeom: THREE.InstancedBufferGeometry;
        burstGeom: THREE.InstancedBufferGeometry;
        trailGeom: THREE.InstancedBufferGeometry;
        trailHead: Float32Array;
      };

      // Strictly THREE.Mesh + THREE.InstancedBufferGeometry (zero THREE.InstancedMesh!)
      expect(ballMesh).toBeInstanceOf(THREE.Mesh);
      expect(trailMesh).toBeInstanceOf(THREE.Mesh);
      expect(ballMesh.geometry).toBeInstanceOf(THREE.InstancedBufferGeometry);
      expect(trailMesh.geometry).toBeInstanceOf(THREE.InstancedBufferGeometry);
      expect((ballMesh as unknown as { isInstancedMesh?: boolean }).isInstancedMesh).toBeUndefined();
      expect((trailMesh as unknown as { isInstancedMesh?: boolean }).isInstancedMesh).toBeUndefined();

      // Exact vertex attribute caps (strictly <= 7 under WebGPU's 8-buffer hardware limit)
      const ballAttrCount = Object.keys(ballMesh.geometry.attributes).length;
      const trailAttrCount = Object.keys(trailMesh.geometry.attributes).length;
      expect(ballAttrCount, `ball attrs (${ballAttrCount} <= 7)`).toBeLessThanOrEqual(7);
      expect(trailAttrCount, `trail attrs (${trailAttrCount} <= 7)`).toBeLessThanOrEqual(7);

      // Zero idle draw calls before any shots are active
      expect(ballMesh.visible).toBe(false);
      expect(trailMesh.visible).toBe(false);
      expect(internal.ballGeom.instanceCount).toBe(0);
      expect(internal.trailGeom.instanceCount).toBe(0);

      // Exact 0.030m sphere geometry radius (NEVER oversize!)
      const ballPos = internal.ballGeom.getAttribute('position') as THREE.BufferAttribute;
      let minBallR = Number.POSITIVE_INFINITY;
      let maxBallR = 0;
      for (let i = 0; i < ballPos.count; i++) {
        const r = Math.hypot(ballPos.getX(i), ballPos.getY(i), ballPos.getZ(i));
        if (r < minBallR) minBallR = r;
        if (r > maxBallR) maxBallR = r;
      }
      expect(minBallR).toBeCloseTo(PAINT_BALL_RADIUS_M, 5);
      expect(maxBallR).toBeCloseTo(PAINT_BALL_RADIUS_M, 5);

      // Exact 0.016m detail-1 icosahedron droplet geometry (240 verts)
      const dropPos = internal.burstGeom.getAttribute('position') as THREE.BufferAttribute;
      expect(dropPos.count).toBe(240);
      let minDropR = Number.POSITIVE_INFINITY;
      let maxDropR = 0;
      for (let i = 0; i < dropPos.count; i++) {
        const r = Math.hypot(dropPos.getX(i), dropPos.getY(i), dropPos.getZ(i));
        if (r < minDropR) minDropR = r;
        if (r > maxDropR) maxDropR = r;
      }
      expect(minDropR).toBeCloseTo(PAINT_DROPLET_RADIUS_M, 5);
      expect(maxDropR).toBeCloseTo(PAINT_DROPLET_RADIUS_M, 5);

      // Exact server tracer width 0.032
      vfx.updateBalls(
        [{ id: 1, ownerId: 'p1', team: 1, color: 'blue', kind: 'ball', origin: [0, 0, 48], velocity: [1000, 0, 0] }],
        0,
      );
      expect(ballMesh.visible).toBe(true);
      expect(trailMesh.visible).toBe(true);
      expect(internal.trailHead[3]).toBeCloseTo(PAINT_SERVER_TRACER_WIDTH, 5);

      // Exact predicted tracer width 0.030
      vfx.clearSplats();
      vfx.spawnPredictedBall([0, 0, 48], [2000, 0, 0], 'yellow', 0.14);
      vfx.updateBalls([], 0);
      expect(ballMesh.visible).toBe(true);
      expect(trailMesh.visible).toBe(true);
      expect(internal.trailHead[3]).toBeCloseTo(PAINT_PREDICTED_TRACER_WIDTH, 5);

      // Returning to empty returns cleanly to 0 draw calls
      vfx.clearSplats();
      expect(ballMesh.visible).toBe(false);
      expect(trailMesh.visible).toBe(false);
      expect(internal.ballGeom.instanceCount).toBe(0);
      expect(internal.trailGeom.instanceCount).toBe(0);

      // Guardrail: zero `new THREE.InstancedMesh` usage in paintVfx.ts
      const src = fs.readFileSync(
        path.resolve(process.cwd(), 'apps/client/src/render/paintVfx.ts'),
        'utf8',
      );
      expect(src).not.toMatch(/\bnew\s+THREE\.InstancedMesh\b/);
    });
  });
});

// ============================================================================
// 2. Adaptive Backdrop Uniform (`resolveBackdropLuma` & `setArenaBackdropHint`)
// ============================================================================

describe('Wave 11 Phase 1 — Adaptive Backdrop Luma Uniform (paintVfx.ts)', () => {
  it('resolves bright/neutral/dark modes, clamps numbers to [0, 1], and updates uBackdropLuma in-place with 0 reallocations', () => {
    expect(resolveBackdropLuma('bright')).toBe(0.85);
    expect(resolveBackdropLuma('neutral')).toBe(0.5);
    expect(resolveBackdropLuma('dark')).toBe(0.15);
    expect(resolveBackdropLuma(0)).toBe(0);
    expect(resolveBackdropLuma(1)).toBe(1);
    expect(resolveBackdropLuma(0.37)).toBeCloseTo(0.37, 6);
    expect(resolveBackdropLuma(-4.2)).toBe(0);
    expect(resolveBackdropLuma(9.5)).toBe(1);
    expect(resolveBackdropLuma(undefined)).toBe(0.5);
    expect(resolveBackdropLuma(Number.NaN)).toBe(0.5);
    expect(resolveBackdropLuma(Number.POSITIVE_INFINITY)).toBe(0.5);
    expect(resolveBackdropLuma(Number.NEGATIVE_INFINITY)).toBe(0.5);

    withHeadlessDocument(() => {
      const vfx = new PaintVfxSystem();
      const ballMatRef = vfx.getBallMesh().material;
      const trailMatRef = vfx.getTrailMesh().material;
      const uniformRef = vfx.getBackdropLumaUniform();

      expect(vfx.getArenaBackdropLuma()).toBe(0.5);
      expect(uniformRef.value).toBe(0.5);

      const cases: readonly [ArenaBackdropMode | number, number][] = [
        ['bright', 0.85],
        ['dark', 0.15],
        [0.42, 0.42],
        [-2, 0],
        [3.5, 1],
        [Number.NaN, 0.5],
        ['neutral', 0.5],
      ];
      for (const [hint, expected] of cases) {
        vfx.setArenaBackdropHint(hint);
        expect(vfx.getArenaBackdropLuma()).toBeCloseTo(expected, 6);
        expect(vfx.getBackdropLumaUniform()).toBe(uniformRef);
        expect(uniformRef.value).toBeCloseTo(expected, 6);
        expect(vfx.getBallMesh().material).toBe(ballMatRef);
        expect(vfx.getTrailMesh().material).toBe(trailMatRef);
      }
    });
  });
});

// ============================================================================
// 3. 4-Palette × 3-Backdrop Luminance & WCAG Contrast Bounds
// ============================================================================

describe('Wave 11 Phase 1 — 4-Palette x 3-Backdrop Luminance & WCAG Contrast Audit', () => {
  it('guarantees strong bright-sky, snow & dark-arena contrast and dark-ink silhouette framing across all 4 team palettes', () => {
    for (const mode of TEAM_PALETTE_MODES) {
      for (const teamId of ALL_TEAMS) {
        const hex = resolveTeamDisplayHex(teamId, FOUR_TEAM_MAP_COLORS, mode, 1);
        const tag = `${mode} team ${teamId} (0x${hex.toString(16).padStart(6, '0')})`;

        const ballNeutral = evaluateBallContrastProfile(hex, 'neutral');
        const ballBright = evaluateBallContrastProfile(hex, 'bright');
        const ballDark = evaluateBallContrastProfile(hex, 'dark');

        const tracerNeutral = evaluateTracerContrastProfile(hex, 'neutral');
        const tracerBright = evaluateTracerContrastProfile(hex, 'bright');
        const tracerDark = evaluateTracerContrastProfile(hex, 'dark');

        // Universal readability bounds out of the box (default neutral = 0.50)
        expect(ballNeutral.contrastVsBrightSky, `${tag} ball sky >= 4.0`).toBeGreaterThanOrEqual(4.0);
        expect(ballNeutral.contrastVsSnow, `${tag} ball snow >= 4.0`).toBeGreaterThanOrEqual(4.0);
        expect(ballNeutral.contrastVsDarkArena, `${tag} ball dark >= 3.3`).toBeGreaterThanOrEqual(3.3);

        expect(tracerNeutral.contrastVsBrightSky, `${tag} tracer sky >= 3.8`).toBeGreaterThanOrEqual(3.8);
        expect(tracerNeutral.contrastVsSnow, `${tag} tracer snow >= 3.8`).toBeGreaterThanOrEqual(3.8);
        expect(tracerNeutral.contrastVsDarkArena, `${tag} tracer dark >= 5.5`).toBeGreaterThanOrEqual(5.5);

        // Classic map palette exceeds >= 5.0 WCAG across ALL 3 backdrops!
        if (mode === 'classic_map') {
          expect(ballNeutral.contrastVsBrightSky, `${tag} classic ball sky >= 5.0`).toBeGreaterThanOrEqual(5.0);
          expect(ballNeutral.contrastVsSnow, `${tag} classic ball snow >= 5.0`).toBeGreaterThanOrEqual(5.0);
          expect(ballNeutral.contrastVsDarkArena, `${tag} classic ball dark >= 5.0`).toBeGreaterThanOrEqual(5.0);

          expect(tracerNeutral.contrastVsBrightSky, `${tag} classic tracer sky >= 5.0`).toBeGreaterThanOrEqual(5.0);
          expect(tracerNeutral.contrastVsSnow, `${tag} classic tracer snow >= 5.0`).toBeGreaterThanOrEqual(5.0);
          expect(tracerNeutral.contrastVsDarkArena, `${tag} classic tracer dark >= 5.0`).toBeGreaterThanOrEqual(5.0);
        }

        // Dark-ink silhouette collar MUST always be strictly darker than bright core
        for (const prof of [ballBright, ballNeutral, ballDark, tracerBright, tracerNeutral, tracerDark]) {
          expect(prof.edgeLuminance, `${tag} dark-ink edge < bright core`).toBeLessThan(prof.coreLuminance);
          expect(Number.isFinite(prof.contrastVsBrightSky)).toBe(true);
          expect(Number.isFinite(prof.contrastVsSnow)).toBe(true);
          expect(Number.isFinite(prof.contrastVsDarkArena)).toBe(true);
        }

        // Adaptive backdrop directionality:
        // 'bright' deepens dark-ink silhouette collar vs 'dark'; 'dark' lifts glossy core vs 'bright'
        expect(ballBright.edgeLuminance, `${tag} ball bright edge darker than dark`).toBeLessThan(
          ballDark.edgeLuminance,
        );
        expect(ballDark.coreLuminance, `${tag} ball dark core brighter than bright`).toBeGreaterThan(
          ballBright.coreLuminance,
        );
        expect(tracerBright.edgeLuminance, `${tag} tracer bright edge darker than dark`).toBeLessThan(
          tracerDark.edgeLuminance,
        );
        expect(tracerDark.coreLuminance, `${tag} tracer dark core brighter than bright`).toBeGreaterThan(
          tracerBright.coreLuminance,
        );
      }
    }

    // Non-finite inputs stay clean & finite
    const nanBall = evaluateBallContrastProfile(Number.NaN, Number.NaN);
    const nanTracer = evaluateTracerContrastProfile(Number.NaN, Number.POSITIVE_INFINITY);
    expect(nanBall.backdropLuma).toBe(0.5);
    expect(nanTracer.backdropLuma).toBe(0.5);
    expect(Number.isFinite(nanBall.contrastVsBrightSky)).toBe(true);
    expect(Number.isFinite(nanTracer.contrastVsDarkArena)).toBe(true);
  });
});

// ============================================================================
// 4. Dual-Backend WebGPU (WGSL) & WebGL2 (GLSL) Shader Compilation Safety
// ============================================================================

describe('Surface paint readability', () => {
  it.each(['esports', 'raw'] as const)('only softens dense, nearby surface spray in %s', (preset) => {
    withHeadlessDocument(() => {
      const vfx = new PaintVfxSystem();
      vfx.setQualityPreset(preset);
      const { burstGeom, splatGeom } = vfx as unknown as {
        burstGeom: THREE.InstancedBufferGeometry;
        splatGeom: THREE.InstancedBufferGeometry;
      };
      const drops = burstGeom.getAttribute('aDropVelLife');
      const full = preset === 'raw' ? 8 : 16;
      let id = 0;
      const spray = (extra: Partial<SplatEvent> = {}) => {
        const start = burstGeom.instanceCount;
        vfx.addSplat({ id: ++id, origin: [0, 0, 0], normal: [0, 0, 1], radius: 12, color: 'red', ...extra });
        return burstGeom.instanceCount - start;
      };
      const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
      try {
        // A single network batch. Tags and grenade detonations do not consume the surface budget.
        expect(spray({ hitPlayerId: 'blue1' })).toBe(full * 2);
        expect(spray({ grenadeBurst: true })).toBe(full);
        const first = burstGeom.instanceCount;
        expect([spray(), spray(), spray(), spray()]).toEqual([full, full, full, full / 2]);
        expect(splatGeom.instanceCount).toBe(5);
        const fourth = first + 3 * full;
        expect(drops.getW(first)).toBeCloseTo(0.56);
        expect(drops.getW(fourth)).toBeCloseTo(0.34);
        expect(drops.getY(fourth)).toBeCloseTo(drops.getY(first) * 0.6);
        expect(spray({ hitPlayerId: 'blue2' })).toBe(full * 2);
        expect(spray({ grenadeBurst: true })).toBe(full);
        expect(spray({ origin: [400, 0, 0] })).toBe(full);
        for (let i = 0; i < 20; i++) expect(spray()).toBe(full / 2);
        vfx.updateParticles(0.04);
        vfx.updateParticles(0.04);
        expect(spray()).toBe(full / 2);
        vfx.updateParticles(0.04);
        expect(spray()).toBe(full);
        expect([spray(), spray()]).toEqual([full, full / 2]);
        vfx.setMap(null);
        expect([spray(), spray(), spray(), spray()]).toEqual([full, full, full, full / 2]);
        vfx.clearSplats();
        expect(spray()).toBe(full);
      } finally {
        random.mockRestore();
      }
    });
  });

  it('fades bounded fallback quads, preserving fresh bursts and player tags on both backends', () => {
    withHeadlessDocument(() => {
      const vfx = new PaintVfxSystem();
      const { splatMesh, burstGeom } = vfx as unknown as {
        splatMesh: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.MeshPhysicalNodeMaterial>;
        burstGeom: THREE.InstancedBufferGeometry;
      };
      const geom = splatMesh.geometry;
      const hit: SplatEvent = { id: 1, origin: [0, 0, 0], normal: [0, 0, 1], radius: 12, color: 'blue' };
      vfx.addSplat({ ...hit, hitPlayerId: 'red1' });
      expect(burstGeom.instanceCount).toBeGreaterThan(0);
      expect(geom.instanceCount).toBe(0);
      vfx.clearSplats();
      vfx.addSplat(hit);
      vfx.addSplat({ ...hit, id: 2, radius: 22 });
      expect(burstGeom.instanceCount).toBeGreaterThan(0);
      expect(geom.instanceCount).toBe(2);
      const scales = geom.getAttribute('aSplatPosScale') as THREE.InstancedBufferAttribute;
      expect(scales.getW(0)).toBeCloseTo(0.375);
      expect(scales.getW(1)).toBeCloseTo(0.62);
      expect(scales.updateRanges).toEqual([{ start: 0, count: 8 }]);
      expect(splatMesh.material.transparent).toBe(true);
      expect(splatMesh.material.depthWrite).toBe(false);
      compileMeshDualBackend(splatMesh, 'PaintVfx.splatMat');
      const advance = (seconds: number) => {
        for (let i = 0; i < seconds * 32; i++) vfx.updateParticles(1 / 32);
      };
      advance(4);
      vfx.addSplat({ ...hit, id: 3 });
      advance(2);
      expect(splatMesh.visible).toBe(true);
      advance(4);
      expect(splatMesh.visible).toBe(false);
      expect(geom.instanceCount).toBe(0);
      vfx.addSplat({ ...hit, id: 4 });
      expect(geom.instanceCount).toBe(1);
      expect(geom.getAttribute('aSplatMeta').getX(0)).toBe(10);
      vfx.setMap(null);
      expect(geom.instanceCount).toBe(0);
    });
  });
});

describe('Wave 11 Phase 1 — Dual-Backend WebGPU + WebGL2 Compilation (ballMat & trailMat)', () => {
  it('compiles ballMat and trailMat through WGSLNodeBuilder & GLSLNodeBuilder with 0 warnings, 0 errors, and 0 NaN/undefined', () => {
    withHeadlessDocument(() => {
      const vfx = new PaintVfxSystem();
      vfx.setArenaBackdropHint('bright');
      vfx.updateBalls(
        [{ id: 7, ownerId: 'p1', team: 2, color: 'yellow', kind: 'ball', origin: [0, 0, 48], velocity: [1100, 0, 0] }],
        0,
      );

      const ballCompiled = compileMeshDualBackend(vfx.getBallMesh(), 'PaintVfx.ballMat');
      expect(ballCompiled.wgsl.vertexShader).toContain('aBallPosScale');
      expect(ballCompiled.glsl.vertexShader).toContain('aBallPosScale');

      const trailCompiled = compileMeshDualBackend(vfx.getTrailMesh(), 'PaintVfx.trailMat');
      expect(trailCompiled.wgsl.vertexShader).toContain('aTrailHead');
      expect(trailCompiled.glsl.vertexShader).toContain('aTrailHead');
    });
  });
});
