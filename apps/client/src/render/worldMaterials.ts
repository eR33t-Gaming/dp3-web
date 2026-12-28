import * as THREE from 'three/webgpu';
import {
  Break,
  Fn,
  If,
  Loop,
  abs,
  clamp,
  cos,
  cross,
  dFdx,
  dFdy,
  dot,
  faceDirection,
  float,
  inverseSqrt,
  length,
  max,
  min,
  mix,
  normalView,
  normalWorld,
  normalize,
  positionView,
  positionViewDirection,
  positionWorld,
  sin,
  smoothstep,
  struct,
  texture,
  uniform,
  uv,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import {
  buildKaplanyanSpecularAaNode,
  buildWorldLookPackModifiers,
  classifyWorldSurface,
} from '../visuals/lookPacks.js';
import {
  createDirectionalLightmapShadeNode,
  createNeutralDirectionalLightmapTexture,
} from '../visuals/wave2/directionalLightmaps.js';
import {
  buildAnimatedEmissiveFlickerNode,
  buildAnimatedWaterUvNode,
  classifyAnimatedSurface,
  setAnimatedSurfaceQuality,
} from '../visuals/wave2/animatedSurfaces.js';

export interface WorldPbrSlots {
  map?: THREE.Texture | null;
  normalMap?: THREE.Texture | null;
  normalScale?: number;
  roughnessMap?: THREE.Texture | null;
  heightMap?: THREE.Texture | null;
  bumpScale?: number;
  emissiveMap?: THREE.Texture | null;
  roughness?: number;
  metalness?: number;
  isLight?: boolean;
  /** Optional Quake 2 BSP surface flags (`SURF_WARP`, `SURF_FLOWING`, `SURF_LIGHT`). */
  surfaceFlags?: number;
  lightMap?: THREE.Texture | null;
  lightMapIntensity?: number;
  dirLightMap?: THREE.Texture | null;
}

export type WorldShaderPreset = 'esports' | 'ultra' | 'raw';

type MicroDetailClass = 'stone' | 'wood' | 'snow' | 'vinyl' | 'metal' | 'concrete';

function makeSolidPlaceholder(
  r: number,
  g: number,
  b: number,
  a: number,
  srgb: boolean,
  isLightMap = false,
): THREE.DataTexture {
  const tex = new THREE.DataTexture(new Uint8Array([r, g, b, a]), 1, 1, THREE.RGBAFormat);
  tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.wrapS = isLightMap ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;
  tex.wrapT = isLightMap ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;
  tex.generateMipmaps = !isLightMap;
  tex.minFilter = isLightMap ? THREE.LinearFilter : THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  if (isLightMap) {
    tex.channel = 1;
    tex.flipY = false;
  }
  tex.needsUpdate = true;
  return tex;
}

// 7 distinct 1x1 placeholder textures (unique UUIDs!) so Three.js WebGPU TextureNode
// uniform hashing NEVER aliases two unbound material slots onto the same GPU binding!
const PLACEHOLDER_MAP = makeSolidPlaceholder(255, 255, 255, 255, true);
const PLACEHOLDER_NORMAL = makeSolidPlaceholder(128, 128, 255, 255, false);
const PLACEHOLDER_ROUGHNESS = makeSolidPlaceholder(255, 255, 255, 255, false);
const PLACEHOLDER_HEIGHT = makeSolidPlaceholder(128, 128, 128, 255, false);
const PLACEHOLDER_EMISSIVE = makeSolidPlaceholder(0, 0, 0, 255, true);
const PLACEHOLDER_LIGHTMAP = makeSolidPlaceholder(255, 255, 255, 0, false, true);
const PLACEHOLDER_DIR_LIGHTMAP = createNeutralDirectionalLightmapTexture();

// Global quality uniforms — zero shader recompiles on live [F2] preset switching!
// Pure uniform-space branch guards let AMD/NVIDIA warps skip unused blocks in 0 cycles
// (zero texture fetches, zero ALU) in 180Hz ESPORTS and 360Hz RAW!
const uNormalMapQuality = uniform(1.0); // 0 in raw; 1 in esports & ultra
const uPomQuality = uniform(0.0); // 0 in raw & esports; 1.2 in ultra
const uMicroDetailQuality = uniform(0.0); // 0 in raw & esports; 1.15 in ultra
const uLookSurfaceQuality = uniform(0.0); // 0 in raw & esports; 1.0 in ultra (glints/wet/crevices/SpecAA)
const uDirLightQuality = uniform(0.0); // 0 in raw & esports; 1.0 in ultra (dirLM N·L + cavity AO + GGX)
const uSnowCapQuality = uniform(1.0); // 0 in raw; 1.0 in esports & ultra (5-ALU anti-blowout snow cap)

let currentQualityPreset: WorldShaderPreset = 'esports';

export function setWorldShaderQuality(preset: WorldShaderPreset): void {
  currentQualityPreset = preset;
  setAnimatedSurfaceQuality(preset);
  if (preset === 'raw') {
    // 360Hz RAW: 2 texture taps (albedo + baked Lump 7), 0 normal/rough/height/POM/dirLM/LookPack ALU
    uNormalMapQuality.value = 0.0;
    uPomQuality.value = 0.0;
    uMicroDetailQuality.value = 0.0;
    uLookSurfaceQuality.value = 0.0;
    uDirLightQuality.value = 0.0;
    uSnowCapQuality.value = 0.0;
  } else if (preset === 'ultra') {
    // ULTRA / ULTRA+GTAO: full POM, micro-detail, Look Pack 2.0 surfaces + SpecAA, and Directional Lightmaps
    uNormalMapQuality.value = 1.0;
    uPomQuality.value = 1.2;
    uMicroDetailQuality.value = 1.15;
    uLookSurfaceQuality.value = 1.0;
    uDirLightQuality.value = 1.0;
    uSnowCapQuality.value = 1.0;
  } else {
    // 180Hz ESPORTS: crisp normal-mapped PBR + baked Lump 7 + snow cap; 0 POM loop, 0 glints/GGX bloat!
    uNormalMapQuality.value = 1.0;
    uPomQuality.value = 0.0;
    uMicroDetailQuality.value = 0.0;
    uLookSurfaceQuality.value = 0.0;
    uDirLightQuality.value = 0.0;
    uSnowCapQuality.value = 1.0;
  }
}

export function getWorldShaderQuality(): WorldShaderPreset {
  return currentQualityPreset;
}

interface WorldMaterialState {
  texName: string;
  isAlphaCutout: boolean;
  mapTexNode: ReturnType<typeof texture>;
  normalTexNode: ReturnType<typeof texture>;
  roughnessTexNode: ReturnType<typeof texture>;
  heightTexNode: ReturnType<typeof texture>;
  emissiveTexNode: ReturnType<typeof texture>;
  lightMapTexNode: ReturnType<typeof texture>;
  dirLightMapTexNode: ReturnType<typeof texture>;
  uHasNormal: ReturnType<typeof uniform<number>>;
  uNormalScale: ReturnType<typeof uniform<number>>;
  uHasRoughnessMap: ReturnType<typeof uniform<number>>;
  uRoughness: ReturnType<typeof uniform<number>>;
  uMetalness: ReturnType<typeof uniform<number>>;
  uHasHeightMap: ReturnType<typeof uniform<number>>;
  uHeightScale: ReturnType<typeof uniform<number>>;
  uHasEmissiveMap: ReturnType<typeof uniform<number>>;
  uEmissiveStrength: ReturnType<typeof uniform<number>>;
  uSelfEmissive: ReturnType<typeof uniform<number>>;
  uHasLightMap: ReturnType<typeof uniform<number>>;
  uLightMapIntensity: ReturnType<typeof uniform<number>>;
  uHasDirLightMap: ReturnType<typeof uniform<number>>;
  hasSeparateEmissive: boolean;
  isLight: boolean;
  currentMap: THREE.Texture | null;
}

const WORLD_MAT_STATE = new WeakMap<THREE.Material, WorldMaterialState>();

const ALPHA_CUTOUT_RE = /chain|fence|net|grate|mesh|wire|leaves|bush|foliage|branch|bars|lattice/;

function classifyMicroDetail(texName: string): MicroDetailClass {
  const n = texName.toLowerCase();
  if (/snow|ice|frost|arctic|glacier/.test(n)) return 'snow';
  if (/bunker|inflat|tarp|airball|tent|vinyl|nylon|cloth|flag|banner/.test(n)) return 'vinyl';
  if (/wood|plank|crate|box|brl|brt|barrel|log|board|pallet/.test(n)) return 'wood';
  if (/stone|brick|rock|cobble|castle|dung|marble|azwall|ruin|block/.test(n)) return 'stone';
  if (/metal|steel|iron|grate|pipe|trim|vent|tech|door|ramp|plate/.test(n)) return 'metal';
  return 'concrete';
}

function clampPomScale(bumpScale: number | undefined): number {
  const raw = bumpScale !== undefined && Number.isFinite(bumpScale) ? bumpScale : 0.7;
  // Map Q2RTX bump_scale (typically 0.4..1.5) into crisp architectural POM depth (0.014..0.036 UV)
  return Math.max(0.014, Math.min(0.036, raw * 0.026));
}

function clampNormalScale(normalScale: number | undefined, bumpScale: number | undefined): number {
  const raw = normalScale ?? bumpScale ?? 0.75;
  if (!Number.isFinite(raw)) return 0.75;
  return Math.max(0.2, Math.min(1.4, raw));
}

type Vec2Node = ReturnType<typeof vec2>;
type TexNode = ReturnType<typeof texture>;

const Dp3WorldShade = struct(
  {
    color: 'vec4',
    normal: 'vec3',
    roughness: 'float',
    ao: 'float',
    emissive: 'vec3',
  },
  'Dp3WorldShade',
);

/**
 * Samples a TextureNode using explicit screen-space UV gradients (`textureSampleGrad` in WGSL).
 * Safe inside non-uniform control flow (`If` / `Loop`) and preserves sharp anisotropic mips
 * across POM-displaced brick/masonry edges with zero seam blur!
 */
function sampleGrad(texNode: TexNode, coord: Vec2Node, ddx: Vec2Node, ddy: Vec2Node) {
  return (texNode.sample(coord) as unknown as TexNode).grad(ddx, ddy);
}

/**
 * Analytic material-classified procedural micro-detail tangent perturbation (nx, ny)
 * and roughness modulation (dr). Zero extra textures; compiles as pure low-ALU math!
 */
function buildMicroDetailNode(kind: MicroDetailClass, pUv: Vec2Node) {
  if (kind === 'stone') {
    const p1 = pUv.mul(46.0);
    const p2 = vec2(
      pUv.x.mul(104.0).add(pUv.y.mul(41.0)),
      pUv.y.mul(109.0).sub(pUv.x.mul(37.0)),
    );
    const nx = cos(p1.x).mul(sin(p1.y)).mul(0.095).add(cos(p2.x).mul(sin(p2.y)).mul(0.065));
    const ny = sin(p1.x).mul(cos(p1.y)).mul(0.095).add(sin(p2.x).mul(cos(p2.y)).mul(0.065));
    const grain = sin(p1.x).mul(sin(p1.y)).mul(0.5).add(sin(p2.x).mul(cos(p2.y)).mul(0.5));
    return vec3(nx, ny, grain.mul(0.065));
  }
  if (kind === 'wood') {
    const warp = sin(pUv.y.mul(18.0)).mul(0.45);
    const grainU = pUv.x.mul(112.0).add(warp.mul(6.0));
    const grainV = pUv.y.mul(22.0);
    const fineU = pUv.x.mul(210.0).sub(pUv.y.mul(14.0));
    const nx = cos(grainU).mul(0.11).add(cos(fineU).mul(0.045));
    const ny = cos(grainV).mul(sin(grainU)).mul(0.032);
    const roughDelta = sin(grainU).mul(0.055);
    return vec3(nx, ny, roughDelta);
  }
  if (kind === 'snow') {
    const p1 = pUv.mul(74.0);
    const p2 = vec2(
      pUv.x.mul(156.0).add(pUv.y.mul(88.0)),
      pUv.y.mul(162.0).sub(pUv.x.mul(82.0)),
    );
    const nx = cos(p1.x).mul(sin(p1.y)).mul(0.075).add(cos(p2.x).mul(0.048));
    const ny = sin(p1.x).mul(cos(p1.y)).mul(0.075).add(sin(p2.y).mul(0.048));
    // Sparse crystalline ice micro-sparkle dips roughness subtly without distracting flicker
    const glint = smoothstep(float(0.82), float(0.99), sin(p2.x).mul(cos(p2.y)));
    return vec3(nx, ny, glint.mul(-0.14).add(0.02));
  }
  if (kind === 'vinyl') {
    // Ripstop tournament inflatable bunker cross-weave pattern
    const wu = pUv.x.mul(172.0);
    const wv = pUv.y.mul(172.0);
    const ripU = pUv.x.mul(43.0);
    const ripV = pUv.y.mul(43.0);
    const nx = cos(wu).mul(0.075).add(cos(ripU).mul(0.045));
    const ny = cos(wv).mul(0.075).add(cos(ripV).mul(0.045));
    const weave = sin(wu).mul(sin(wv));
    return vec3(nx, ny, weave.mul(0.05));
  }
  if (kind === 'metal') {
    const brushX = pUv.x.mul(148.0).add(sin(pUv.y.mul(16.0)).mul(0.6));
    const brushY = pUv.y.mul(26.0);
    const nx = cos(brushX).mul(0.068);
    const ny = cos(brushY).mul(0.032);
    const sheen = sin(brushX).mul(0.048);
    return vec3(nx, ny, sheen);
  }
  // concrete / plaster / turf default
  const p1 = pUv.mul(62.0);
  const p2 = vec2(
    pUv.x.mul(134.0).add(pUv.y.mul(52.0)),
    pUv.y.mul(138.0).sub(pUv.x.mul(48.0)),
  );
  const nx = cos(p1.x).mul(sin(p1.y)).mul(0.072).add(cos(p2.x).mul(sin(p2.y)).mul(0.048));
  const ny = sin(p1.x).mul(cos(p1.y)).mul(0.072).add(sin(p2.x).mul(cos(p2.y)).mul(0.048));
  const agg = sin(p1.x).mul(cos(p1.y)).mul(0.058);
  return vec3(nx, ny, agg);
}

/**
 * Creates a late-2026 WebGPU TSL `MeshStandardNodeMaterial` for DP3-Web world brushes:
 * - Distance-faded 8-step Parallax Occlusion Mapping (POM) inside 14m (`dp3rm/*_h.tga`),
 *   smoothly faded to 0 beyond 14m and bypassed cleanly via uniform in `360Hz RAW`.
 * - NaN-proof view-space cotangent frame (`dFdx`/`dFdy` hoisted to uniform control flow)
 *   shared across POM, tangent-space normal mapping, and procedural micro-detail.
 * - Material-classified procedural micro-detail normal & roughness breakup within 10m.
 * - Authentic IBSP v38 Lump 7 baked lightmap modulation + colored radiosity bounce on `uv(1)`
 *   tuned for the DP3 Competitive Readability Covenant (zero crushed pitch-black corners!).
 */
export function createWorldMaterial(
  texName: string,
  initial: WorldPbrSlots,
): THREE.MeshStandardNodeMaterial {
  const normKey = texName.replace(/\\/g, '/').toLowerCase();
  const isAlphaCutout = ALPHA_CUTOUT_RE.test(normKey);
  const isGlass = normKey.includes('glass');
  const isWater = normKey.includes('water');
  const detailClass = classifyMicroDetail(normKey);

  const initialRoughness = isGlass
    ? 0.08
    : isWater
      ? 0.12
      : initial.roughness !== undefined && initial.roughness >= 0
        ? initial.roughness
        : 0.72;

  const initialMetalness = isGlass
    ? 0.12
    : isWater
      ? 0.16
      : initial.metalness !== undefined
        ? initial.metalness
        : 0.04;

  const mat = new THREE.MeshStandardNodeMaterial({
    roughness: initialRoughness,
    metalness: initialMetalness,
    envMapIntensity: isWater ? 1.1 : 0.78,
    vertexColors: true,
    alphaTest: isAlphaCutout ? 0.45 : 0,
    side: isAlphaCutout ? THREE.DoubleSide : THREE.FrontSide,
    transparent: isGlass,
    opacity: isGlass ? 0.34 : 1.0,
    depthWrite: !isGlass,
  });

  // Suppress Three.js built-in additive IrradianceNode so our TSL shader blends
  // Lump 7 baked lightmaps harmoniously without double-lighting or shader recompile!
  (mat as unknown as { setupLightMap: () => null }).setupLightMap = () => null;

  // Bind initial textures onto distinct per-slot TextureNodes (never share UUIDs across slots!)
  const hasSeparateEmissive = Boolean(
    initial.emissiveMap && initial.emissiveMap !== initial.map,
  );
  const isLight = Boolean(initial.isLight);

  const mapTexNode = texture(initial.map ?? PLACEHOLDER_MAP);
  const normalTexNode = texture(initial.normalMap ?? PLACEHOLDER_NORMAL);
  const roughnessTexNode = texture(initial.roughnessMap ?? PLACEHOLDER_ROUGHNESS);
  const heightTexNode = texture(initial.heightMap ?? PLACEHOLDER_HEIGHT);
  const emissiveTexNode = texture(
    hasSeparateEmissive && initial.emissiveMap ? initial.emissiveMap : PLACEHOLDER_EMISSIVE,
  );
  const lightMapTexNode = texture(initial.lightMap ?? PLACEHOLDER_LIGHTMAP);
  const dirLightMapTexNode = texture(initial.dirLightMap ?? PLACEHOLDER_DIR_LIGHTMAP);

  const uHasNormal = uniform(initial.normalMap ? 1.0 : 0.0);
  const uNormalScale = uniform(clampNormalScale(initial.normalScale, initial.bumpScale));
  const uHasRoughnessMap = uniform(initial.roughnessMap ? 1.0 : 0.0);
  const uRoughness = uniform(initialRoughness);
  const uMetalness = uniform(initialMetalness);
  const uHasHeightMap = uniform(!isAlphaCutout && initial.heightMap ? 1.0 : 0.0);
  const uHeightScale = uniform(clampPomScale(initial.bumpScale));
  const uHasEmissiveMap = uniform(hasSeparateEmissive ? 1.0 : 0.0);
  const uEmissiveStrength = uniform(1.5);
  const uSelfEmissive = uniform(isLight && !hasSeparateEmissive ? 0.28 : 0.0);
  const uHasLightMap = uniform(initial.lightMap ? 1.0 : 0.0);
  const uLightMapIntensity = uniform(initial.lightMapIntensity ?? 1.0);
  const uHasDirLightMap = uniform(initial.dirLightMap ? 1.0 : 0.0);

  if (initial.lightMap) {
    initial.lightMap.channel = 1;
    mat.lightMap = initial.lightMap;
    mat.lightMapIntensity = initial.lightMapIntensity ?? 1.0;
  }
  if (initial.dirLightMap) {
    initial.dirLightMap.channel = 1;
  }

  // Live uniform bound to mat.color (no cyclic back-pointer to `mat`, so getCacheKey() is finite!)
  const matColorRef = uniform(mat.color);

  // Hoisted uniform-control-flow screen-space derivatives & cotangent frame
  const baseUv = uv(0);
  const lmUv = uv(1);
  const surfaceClass = classifyWorldSurface(normKey);
  const animSurface = classifyAnimatedSurface(normKey, isLight, initial.surfaceFlags);

  // Single unified per-pixel evaluation cached via `Dp3WorldShade` struct:
  // Every expensive feature (8-step POM, normal/roughness taps, Look Pack glints/crevices/wet/SpecAA,
  // Directional Lightmaps + Hammon GGX, emissive map) is guarded by pure uniform-space `If(...)`
  // so 180Hz ESPORTS and 360Hz RAW warps skip them in 0 cycles with ZERO shader recompiles!
  const evaluateWorldShade = Fn(() => {
    const dUvDx = dFdx(baseUv).toVar('dp3DUvDx');
    const dUvDy = dFdy(baseUv).toVar('dp3DUvDy');
    const dPosDx = dFdx(positionView);
    const dPosDy = dFdy(positionView);
    const N = normalize(normalView).toVar('dp3N');
    // CRITICAL Three.js 0.175 TSL invariant: materialize shared global `var` nodes
    // (`positionViewDirection`, `normalWorld`, `positionWorld`) in unconditional top-level flow BEFORE any `If(...)`!
    // Otherwise TSL emits `positionViewDirection = normalize(v_positionViewDirection)` ONLY inside
    // an ULTRA-only `If`, leaving it zero-initialized `(0,0,0)` in ESPORTS/RAW -> Fresnel=1.0 whiteout!
    const V = positionViewDirection.toVar('dp3V');
    const Nw = normalWorld.toVar('dp3Nw');
    const Pw = positionWorld.toVar('dp3Pw');

    const dp2perp = cross(dPosDy, N);
    const dp1perp = cross(N, dPosDx);
    const Traw = dp2perp.mul(dUvDx.x).add(dp1perp.mul(dUvDy.x));
    const Braw = dp2perp.mul(dUvDx.y).add(dp1perp.mul(dUvDy.y));
    const maxSq = max(dot(Traw, Traw), dot(Braw, Braw));
    const validFrame = smoothstep(float(1e-10), float(1e-6), maxSq).toVar('dp3ValidFrame');
    const invMax = inverseSqrt(max(maxSq, float(1e-10)));
    const T = Traw.mul(invMax).toVar('dp3T');
    const B = Braw.mul(invMax).toVar('dp3B');
    const camDist = float(20.0).toVar('dp3CamDist');

    // 0. Authentic Q2/DP2 SURF_WARP / SURF_FLOWING animated liquid UV (uniform-flow, 0 ALU in RAW!)
    const animBaseUv = animSurface.warpWater
      ? buildAnimatedWaterUvNode(baseUv, { flowing: animSurface.flowing })
      : baseUv;

    // 1. Distance-faded 8-step Parallax Occlusion Mapping (POM) — strictly uniform-gated to ULTRA!
    // Zero height texture taps and zero loop iterations executed in 180Hz ESPORTS & 360Hz RAW!
    const pomUv = animBaseUv.toVar('dp3PomUv');
    if (!isAlphaCutout && !isGlass) {
      If(uPomQuality.greaterThan(0.001).and(uHasHeightMap.greaterThan(0.5)), () => {
        camDist.assign(length(positionView));
        const pomDistFade = float(1.0).sub(smoothstep(float(9.5), float(14.0), camDist));
        const nDotV = abs(dot(V, N));
        const grazingFade = smoothstep(float(0.08), float(0.32), nDotV);
        const pomWeight = uPomQuality
          .mul(pomDistFade)
          .mul(grazingFade)
          .mul(validFrame)
          .toVar('dp3PomWeight');

        If(pomWeight.greaterThan(0.004), () => {
          const viewTanXY = vec2(dot(V, T), dot(V, B));
          const viewTanZ = max(nDotV, float(0.28));
          const rawOffset = viewTanXY
            .div(viewTanZ)
            .mul(uHeightScale)
            .mul(pomWeight);
          // Hard clamp max parallax shift so extreme UV-stretched brushes never smear
          const offsetLen = length(rawOffset);
          const clampedScale = min(offsetLen, float(0.065)).div(max(offsetLen, float(1e-5)));
          const deltaUv = rawOffset.mul(clampedScale).mul(0.125).toVar('dp3DeltaUv'); // 1 / 8 steps

          const curUv = pomUv.toVar();
          const curLayer = float(0.0).toVar();
          const prevDiff = float(0.0).toVar();
          const hit = float(0.0).toVar();

          const h0 = sampleGrad(heightTexNode, curUv, dUvDx, dUvDy).r;
          const curDepth = float(1.0).sub(h0).toVar();

          Loop(8, () => {
            If(hit.lessThan(0.5).and(curLayer.lessThan(curDepth)), () => {
              prevDiff.assign(curDepth.sub(curLayer));
              curUv.subAssign(deltaUv);
              curLayer.addAssign(0.125);
              const sampledH = sampleGrad(heightTexNode, curUv, dUvDx, dUvDy).r;
              curDepth.assign(float(1.0).sub(sampledH));
            }).Else(() => {
              hit.assign(1.0);
              Break();
            });
          });

          // Linear secant interpolation eliminates stair-stepping at 8 steps
          const afterDiff = curDepth.sub(curLayer);
          const denom = max(prevDiff.sub(afterDiff), float(1e-4));
          const weight = clamp(afterDiff.negate().div(denom), float(0.0), float(1.0));
          pomUv.assign(mix(curUv, curUv.add(deltaUv), weight));
        });
      });
    }

    // 2. Primary 2 taps always active (RAW / ESPORTS / ULTRA): albedo + IBSP v38 Lump 7 lightmap
    const mapSample = sampleGrad(mapTexNode, pomUv, dUvDx, dUvDy).toVar('dp3MapSample');
    const rawAlbedoRgb = mapSample.rgb.mul(matColorRef).toVar('dp3RawAlbedo');
    const lmSample = lightMapTexNode.sample(lmUv).toVar('dp3LmSample');

    // 3. Normal mapping + ULTRA procedural micro-detail (pure-uniform guarded -> 0 taps in RAW!)
    const finalTanN = vec3(0.0, 0.0, 1.0).toVar('dp3FinalTanN');
    const shadingNormalView = N.toVar('dp3ShadingNormalView');
    const microRoughDelta = float(0.0).toVar('dp3MicroRoughDelta');

    If(
      uNormalMapQuality.greaterThan(0.5).and(
        uHasNormal.greaterThan(0.5).or(uMicroDetailQuality.greaterThan(0.001)),
      ),
      () => {
        const baseTanXY = vec2(0.0, 0.0).toVar('dp3BaseTanXY');
        const baseTanZ = float(1.0).toVar('dp3BaseTanZ');

        If(uHasNormal.greaterThan(0.5), () => {
          const normalSample = sampleGrad(normalTexNode, pomUv, dUvDx, dUvDy).xyz;
          const rawTanN = normalSample.mul(2.0).sub(1.0);
          baseTanXY.assign(rawTanN.xy.mul(uNormalScale));
          baseTanZ.assign(max(rawTanN.z, float(0.15)));
        });

        const microTanXY = vec2(0.0, 0.0).toVar('dp3MicroTanXY');
        If(uMicroDetailQuality.greaterThan(0.001), () => {
          camDist.assign(length(positionView));
          const detailFade = float(1.0)
            .sub(smoothstep(float(5.5), float(10.0), camDist))
            .mul(uMicroDetailQuality);
          const microDetail = buildMicroDetailNode(detailClass, pomUv);
          microTanXY.assign(microDetail.xy.mul(detailFade));
          microRoughDelta.assign(microDetail.z.mul(detailFade));
        });

        finalTanN.assign(normalize(vec3(baseTanXY.add(microTanXY), baseTanZ)));
        const perturbedViewN = normalize(
          T.mul(finalTanN.x.mul(faceDirection))
            .add(B.mul(finalTanN.y.mul(faceDirection)))
            .add(N.mul(finalTanN.z)),
        );
        shadingNormalView.assign(normalize(mix(N, perturbedViewN, validFrame)));
      },
    );

    // 4. Roughness: skips roughnessTexNode fetch in RAW or whenever no roughnessMap is bound!
    const roughVal = uRoughness.toVar('dp3RoughVal');
    If(uNormalMapQuality.greaterThan(0.5).and(uHasRoughnessMap.greaterThan(0.5)), () => {
      const roughSample = sampleGrad(roughnessTexNode, pomUv, dUvDx, dUvDy).g;
      roughVal.assign(roughSample.mul(uRoughness));
    });
    const roughWithMicro = clamp(roughVal.add(microRoughDelta), float(0.06), float(0.98));

    // 5. Lane D1 Look Pack 2.0 surface modifiers + Kaplanyan Specular AA:
    // - In ESPORTS: snow keeps its 5-ALU anti-blowout cap so `pbcup` never clips to white;
    //   heavy glints / wet sheen / sandstone crevices / SpecAA are strictly uniform-gated to ULTRA!
    const lookAlbedo = rawAlbedoRgb.toVar('dp3LookAlbedo');
    const lookRoughness = roughWithMicro.toVar('dp3LookRoughness');
    const lookEmissiveBoost = vec3(0.0, 0.0, 0.0).toVar('dp3LookEmissive');

    If(uLookSurfaceQuality.greaterThan(0.5), () => {
      camDist.assign(length(positionView));
      const heightSample =
        surfaceClass === 'brick' || surfaceClass === 'stone' || surfaceClass === 'concrete'
          ? sampleGrad(heightTexNode, pomUv, dUvDx, dUvDy).r
          : float(0.5);
      const lookMods = buildWorldLookPackModifiers({
        surfaceClass,
        albedoRgb: rawAlbedoRgb,
        baseRoughness: roughWithMicro,
        perturbedViewNormal: shadingNormalView,
        heightSample,
        hasHeightMap: uHasHeightMap,
        camDist,
      });
      lookAlbedo.assign(lookMods.albedoNode);
      lookRoughness.assign(lookMods.roughnessNode);
      lookEmissiveBoost.assign(lookMods.emissiveBoostNode);
    }).Else(() => {
      if (surfaceClass === 'snow') {
        If(uSnowCapQuality.greaterThan(0.5), () => {
          // 5-ALU soft-knee snow luma ceiling (0.78 on pbcup) prevents whiteout in 180Hz ESPORTS
          const luma = dot(rawAlbedoRgb, vec3(0.2126, 0.7152, 0.0722));
          const cap = float(0.78);
          const excess = max(luma.sub(cap), float(0.0));
          const targetLuma = cap.add(excess.div(float(1.0).add(excess.mul(3.5))).mul(0.12));
          const scale = min(float(1.0), targetLuma.div(max(luma, float(1e-4))));
          lookAlbedo.assign(rawAlbedoRgb.mul(scale));
        });
      } else if (surfaceClass === 'turf') {
        // Keep sunlit turf naturally matte in ESPORTS/RAW (ULTRA adds organic dew sheen via Look Pack)
        lookRoughness.assign(max(lookRoughness, float(0.68)));
      }
      // Lean 5-ALU Kaplanyan Specular AA in 180Hz ESPORTS (0 extra texture taps; skipped in 360Hz RAW!)
      If(uNormalMapQuality.greaterThan(0.5), () => {
        lookRoughness.assign(buildKaplanyanSpecularAaNode(lookRoughness, shadingNormalView));
      });
    });

    // 6. Wave 2 Directional Lightmaps (ULTRA) vs ultra-lean baked Lump-7 fast path (180Hz ESPORTS & 360Hz RAW):
    // Pure-uniform branch skips the dirLightMap tap + tangent-to-view transform + Hammon GGX in ESPORTS & RAW!
    const outAlbedoMod = vec3(1.0, 1.0, 1.0).toVar('dp3AlbedoMod');
    const outIndirectRad = vec3(0.0, 0.0, 0.0).toVar('dp3IndirectRad');
    const outSkyIblAo = float(1.0).toVar('dp3SkyIblAo');

    If(uDirLightQuality.greaterThan(0.5).and(uHasDirLightMap.greaterThan(0.5)), () => {
      const dirLmSample = dirLightMapTexNode.sample(lmUv);
      const dirShade = createDirectionalLightmapShadeNode({
        albedoRgb: lookAlbedo,
        lightMapSample: lmSample,
        dirLightMapSample: dirLmSample,
        lmUv,
        tangentNormal: finalTanN,
        tangentView: T,
        bitangentView: B,
        normalView: N,
        shadingNormalView,
        viewDirView: V,
        faceSign: faceDirection,
        roughness: lookRoughness,
        metalness: uMetalness,
        hasLightMap: uHasLightMap,
        hasDirLightMap: uHasDirLightMap,
        lightMapIntensity: uLightMapIntensity,
        readabilityFloor: 0.46,
      });
      outAlbedoMod.assign(dirShade.albedoModulation);
      outIndirectRad.assign(dirShade.indirectRadiance);
      outSkyIblAo.assign(dirShade.skyIblAttenuation);
    }).Else(() => {
      // Reference `Nw` with zero visual effect so TSL always keeps top-level `normalWorld` hoisted
      const lmWeight = clamp(
        uHasLightMap.mul(lmSample.a).mul(clamp(uLightMapIntensity, float(0.0), float(1.5))),
        float(0.0),
        float(1.0),
      );
      const metal = clamp(uMetalness, float(0.0), float(1.0));
      // Calibrated <=0.98 diffuse lightmap ceiling + 0.08 radiosity + lmLuma-derived sky-IBL AO
      // (0 extra taps; keeps sunlit turf/sandstone/wood rich under NeutralToneMapping without clipping!)
      const diffuseLm = mix(
        vec3(1.0, 1.0, 1.0),
        vec3(0.42, 0.42, 0.42).add(lmSample.rgb.mul(0.56)),
        lmWeight,
      );
      const lmLuma = dot(lmSample.rgb, vec3(0.2126, 0.7152, 0.0722));
      outSkyIblAo.assign(
        mix(float(1.0), clamp(lmLuma.mul(0.85).add(0.16), float(0.16), float(0.82)), lmWeight),
      );
      outAlbedoMod.assign(
        mix(diffuseLm, vec3(1.0, 1.0, 1.0), clamp(metal.mul(0.85), float(0.0), float(1.0))).add(
          Nw.mul(0.0),
        ),
      );
      outIndirectRad.assign(
        lookAlbedo.mul(float(1.0).sub(metal)).mul(lmSample.rgb).mul(0.08).mul(lmWeight),
      );
    });

    // 7. Emissive: skips emissiveTexNode texture fetch on the ~95% of world brushes without emissive maps!
    // Applies warm organic torch breathing (±14% on castle1 torches) or steady lamp hum (±3% on
    // midnight2/blitz fixtures), returning exact 1.0 with 0 animation ALU in 360Hz RAW!
    const explicitEmissive = vec3(0.0, 0.0, 0.0).toVar('dp3ExplicitEmissive');
    If(uHasEmissiveMap.greaterThan(0.5), () => {
      const emissiveSample = sampleGrad(emissiveTexNode, pomUv, dUvDx, dUvDy).rgb;
      explicitEmissive.assign(emissiveSample.mul(uEmissiveStrength));
    });
    const selfPanelGlow = lookAlbedo.mul(uSelfEmissive);
    const fixtureEmissive = explicitEmissive.add(selfPanelGlow).toVar('dp3FixtureEmissive');
    if (animSurface.torchFlicker) {
      fixtureEmissive.mulAssign(buildAnimatedEmissiveFlickerNode(Pw, { mode: 'torch' }));
    } else if (animSurface.lampHum) {
      fixtureEmissive.mulAssign(buildAnimatedEmissiveFlickerNode(Pw, { mode: 'lamp' }));
    } else if (!animSurface.warpWater) {
      If(uHasEmissiveMap.greaterThan(0.5).or(uSelfEmissive.greaterThan(0.001)), () => {
        fixtureEmissive.mulAssign(buildAnimatedEmissiveFlickerNode(Pw, { mode: 'lamp' }));
      });
    }

    return Dp3WorldShade(
      vec4(lookAlbedo.mul(outAlbedoMod), mapSample.a),
      shadingNormalView,
      lookRoughness,
      outSkyIblAo,
      fixtureEmissive.add(lookEmissiveBoost).add(outIndirectRad),
    );
  });

  type WorldShadeField = 'color' | 'normal' | 'roughness' | 'ao' | 'emissive';
  const shade = evaluateWorldShade().toVar('dp3WorldShade') as unknown as {
    get(field: WorldShadeField): ReturnType<typeof vec4>;
  };
  mat.colorNode = shade.get('color');
  mat.normalNode = shade.get('normal');
  mat.roughnessNode = shade.get('roughness');
  mat.metalnessNode = clamp(uMetalness, float(0.0), float(1.0));
  mat.aoNode = shade.get('ao');
  mat.emissiveNode = shade.get('emissive');

  WORLD_MAT_STATE.set(mat, {
    texName: normKey,
    isAlphaCutout,
    mapTexNode,
    normalTexNode,
    roughnessTexNode,
    heightTexNode,
    emissiveTexNode,
    lightMapTexNode,
    dirLightMapTexNode,
    uHasNormal,
    uNormalScale,
    uHasRoughnessMap,
    uRoughness,
    uMetalness,
    uHasHeightMap,
    uHeightScale,
    uHasEmissiveMap,
    uEmissiveStrength,
    uSelfEmissive,
    uHasLightMap,
    uLightMapIntensity,
    uHasDirLightMap,
    hasSeparateEmissive,
    isLight,
    currentMap: initial.map ?? null,
  });

  return mat;
}

/**
 * Updates PBR texture slots & scalar parameters on a world material with ZERO shader recompiles.
 * Falls back gracefully if called on a non-node MeshStandardMaterial.
 */
export function updateWorldMaterialMaps(
  mat: THREE.Material,
  slots: Partial<WorldPbrSlots>,
): void {
  const st = WORLD_MAT_STATE.get(mat);
  if (!st) {
    // Graceful fallback for plain MeshStandardMaterial callers
    const std = mat as THREE.MeshStandardMaterial;
    if (slots.map !== undefined) std.map = slots.map ?? null;
    if (slots.normalMap !== undefined) std.normalMap = slots.normalMap ?? null;
    if (slots.normalScale !== undefined && std.normalScale) {
      const s = clampNormalScale(slots.normalScale, slots.bumpScale);
      std.normalScale.set(s, s);
    }
    if (slots.roughnessMap !== undefined) std.roughnessMap = slots.roughnessMap ?? null;
    if (slots.roughness !== undefined) std.roughness = slots.roughness;
    if (slots.metalness !== undefined) std.metalness = slots.metalness;
    if (slots.emissiveMap !== undefined) {
      std.emissiveMap = slots.emissiveMap ?? null;
      if (slots.emissiveMap) {
        std.emissive = new THREE.Color(0xffffff);
        std.emissiveIntensity = slots.isLight ? 0.28 : 1.5;
      }
    }
    if (slots.lightMap !== undefined) {
      if (slots.lightMap) slots.lightMap.channel = 1;
      std.lightMap = slots.lightMap ?? null;
    }
    if (slots.lightMapIntensity !== undefined) {
      std.lightMapIntensity = slots.lightMapIntensity;
    }
    std.needsUpdate = true;
    return;
  }

  if (slots.map !== undefined) {
    st.currentMap = slots.map ?? null;
    st.mapTexNode.value = slots.map ?? PLACEHOLDER_MAP;
  }

  if (slots.normalMap !== undefined) {
    st.normalTexNode.value = slots.normalMap ?? PLACEHOLDER_NORMAL;
    st.uHasNormal.value = slots.normalMap ? 1.0 : 0.0;
  }
  if (slots.normalScale !== undefined || slots.bumpScale !== undefined) {
    st.uNormalScale.value = clampNormalScale(slots.normalScale, slots.bumpScale);
  }

  if (slots.roughnessMap !== undefined) {
    st.roughnessTexNode.value = slots.roughnessMap ?? PLACEHOLDER_ROUGHNESS;
    st.uHasRoughnessMap.value = slots.roughnessMap ? 1.0 : 0.0;
  }
  if (slots.roughness !== undefined && Number.isFinite(slots.roughness)) {
    st.uRoughness.value = slots.roughness;
    (mat as THREE.MeshStandardNodeMaterial).roughness = slots.roughness;
  }
  if (slots.metalness !== undefined && Number.isFinite(slots.metalness)) {
    st.uMetalness.value = slots.metalness;
    (mat as THREE.MeshStandardNodeMaterial).metalness = slots.metalness;
  }

  if (slots.heightMap !== undefined) {
    st.heightTexNode.value = slots.heightMap ?? PLACEHOLDER_HEIGHT;
    st.uHasHeightMap.value = !st.isAlphaCutout && slots.heightMap ? 1.0 : 0.0;
  }
  if (slots.bumpScale !== undefined) {
    st.uHeightScale.value = clampPomScale(slots.bumpScale);
  }

  if (slots.isLight !== undefined) {
    st.isLight = Boolean(slots.isLight);
  }
  if (slots.emissiveMap !== undefined) {
    const separate = Boolean(slots.emissiveMap && slots.emissiveMap !== st.currentMap);
    st.hasSeparateEmissive = separate;
    st.emissiveTexNode.value = separate && slots.emissiveMap ? slots.emissiveMap : PLACEHOLDER_EMISSIVE;
    st.uHasEmissiveMap.value = separate ? 1.0 : 0.0;
  }
  st.uSelfEmissive.value = st.isLight && !st.hasSeparateEmissive ? 0.28 : 0.0;

  if (slots.lightMap !== undefined) {
    if (slots.lightMap) {
      slots.lightMap.channel = 1;
      st.lightMapTexNode.value = slots.lightMap;
      st.uHasLightMap.value = 1.0;
      (mat as THREE.MeshStandardNodeMaterial).lightMap = slots.lightMap;
    } else {
      st.lightMapTexNode.value = PLACEHOLDER_LIGHTMAP;
      st.uHasLightMap.value = 0.0;
      (mat as THREE.MeshStandardNodeMaterial).lightMap = null;
    }
  }
  if (slots.lightMapIntensity !== undefined && Number.isFinite(slots.lightMapIntensity)) {
    st.uLightMapIntensity.value = slots.lightMapIntensity;
    (mat as THREE.MeshStandardNodeMaterial).lightMapIntensity = slots.lightMapIntensity;
  }

  if (slots.dirLightMap !== undefined) {
    if (slots.dirLightMap) {
      slots.dirLightMap.channel = 1;
      st.dirLightMapTexNode.value = slots.dirLightMap;
      st.uHasDirLightMap.value = 1.0;
    } else {
      st.dirLightMapTexNode.value = PLACEHOLDER_DIR_LIGHTMAP;
      st.uHasDirLightMap.value = 0.0;
    }
  }
}
