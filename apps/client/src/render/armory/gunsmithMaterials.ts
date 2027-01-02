import * as THREE from 'three/webgpu';
import {
  Fn,
  abs,
  clamp,
  cos,
  dot,
  float,
  fract,
  max,
  mix,
  normalView,
  normalize,
  positionLocal,
  positionViewDirection,
  pow,
  sin,
  smoothstep,
  uniform,
  uv,
  vec3,
} from 'three/tsl';
import type { TeamColor } from '@dp3/bsp';
import { MARKER_PROFILES, MarkerId } from '@dp3/sim';
import { TEAM_HEX } from '../paintVfx.js';
import {
  BrushedBarrelMaterialHandle,
  BrushedBarrelProfileId,
  createBrushedBarrelMaterial,
} from '../../visuals/liveHopper.js';

export type { BrushedBarrelMaterialHandle, BrushedBarrelProfileId };

// ============================================================================
// ANODIZED FINISH CATALOG (6 ZERO-RECOMPILE GUNSMITH FINISHES)
// ============================================================================

export type AnodizedFinishId =
  | 'factory_classic'
  | 'cobalt_fade'
  | 'er33t_gold'
  | 'acid_splash'
  | 'stealth_carbon'
  | 'team_kit';

export interface AnodizedFinishMeta {
  readonly id: AnodizedFinishId;
  readonly label: string;
  readonly description: string;
  readonly swatchHex: number;
  readonly accentHex: number;
}

export const ANODIZED_FINISH_LIST: readonly AnodizedFinishMeta[] = Object.freeze([
  Object.freeze({
    id: 'factory_classic',
    label: 'Factory Classic',
    description: 'Authentic 1998–2002 factory anodized & parkerized marker colors',
    swatchHex: 0x2c3440,
    accentHex: 0xd4a93a,
  }),
  Object.freeze({
    id: 'cobalt_fade',
    label: 'Cobalt Fade',
    description: 'Dip-tank midnight sapphire to electric cobalt tournament fade',
    swatchHex: 0x2478f0,
    accentHex: 0x7be3ff,
  }),
  Object.freeze({
    id: 'er33t_gold',
    label: 'eR33t 24K Gold',
    description: 'Championship brushed 24K anodized gold with obsidian trim',
    swatchHex: 0xe3b43c,
    accentHex: 0xfff0a8,
  }),
  Object.freeze({
    id: 'acid_splash',
    label: 'Acid Splash',
    description: 'Classic 2000s tournament acid-splash anodized splatter finish',
    swatchHex: 0x7dff38,
    accentHex: 0xc940ff,
  }),
  Object.freeze({
    id: 'stealth_carbon',
    label: 'Stealth Carbon',
    description: 'Gloss-cleared 2x2 diagonal twill carbon weave & titanium gunmetal',
    swatchHex: 0x1d232c,
    accentHex: 0x6f7f96,
  }),
  Object.freeze({
    id: 'team_kit',
    label: 'Team Kit',
    description: 'Live 4-team tournament anodized matching your active squad color',
    swatchHex: 0xb65cff,
    accentHex: 0xffffff,
  }),
]);

export interface MarkerFactoryColors {
  readonly bodyHex: number;
  readonly secondaryHex: number;
  readonly accentHex: number;
  readonly metalness: number;
  readonly roughness: number;
  readonly clearcoat: number;
}

/**
 * Per-marker authentic DP2 factory anodized & metal receiver profiles for all 8 markers.
 */
export const MARKER_FACTORY_COLORS: Readonly<Record<MarkerId, MarkerFactoryColors>> = Object.freeze({
  autococker: Object.freeze({
    bodyHex: 0x223e68,
    secondaryHex: 0x162946,
    accentHex: 0xe8c052,
    metalness: 0.8,
    roughness: 0.21,
    clearcoat: 0.88,
  }),
  automag: Object.freeze({
    bodyHex: 0x525d6d,
    secondaryHex: 0x2e3642,
    accentHex: 0x3ec962,
    metalness: 0.84,
    roughness: 0.2,
    clearcoat: 0.82,
  }),
  carbine: Object.freeze({
    bodyHex: 0x232930,
    secondaryHex: 0x181c22,
    accentHex: 0x9aa6b4,
    metalness: 0.56,
    roughness: 0.44,
    clearcoat: 0.28,
  }),
  pgp: Object.freeze({
    bodyHex: 0xc89e44,
    secondaryHex: 0x926e28,
    accentHex: 0x262c35,
    metalness: 0.86,
    roughness: 0.22,
    clearcoat: 0.72,
  }),
  trracer: Object.freeze({
    bodyHex: 0x383f49,
    secondaryHex: 0x252a32,
    accentHex: 0xa2adb9,
    metalness: 0.62,
    roughness: 0.4,
    clearcoat: 0.32,
  }),
  stingray: Object.freeze({
    bodyHex: 0x233349,
    secondaryHex: 0x182334,
    accentHex: 0x4ca6ff,
    metalness: 0.34,
    roughness: 0.22,
    clearcoat: 0.92,
  }),
  vm68: Object.freeze({
    bodyHex: 0x262c34,
    secondaryHex: 0x1a1e24,
    accentHex: 0x7b8594,
    metalness: 0.58,
    roughness: 0.45,
    clearcoat: 0.26,
  }),
  spyder: Object.freeze({
    bodyHex: 0x22684b,
    secondaryHex: 0x14412e,
    accentHex: 0xdce4ee,
    metalness: 0.82,
    roughness: 0.22,
    clearcoat: 0.88,
  }),
});

const PAINT_CURE_DURATION_SEC = 22.0;

export interface GunsmithPaletteOptions {
  initialMarker?: MarkerId;
  initialFinish?: AnodizedFinishId;
  initialTeamColor?: TeamColor;
  initialBarrel?: BrushedBarrelProfileId;
}

export interface GunsmithPaintState {
  amount: number;
  cure: number;
  colorHex: number;
}

export interface GunsmithMaterialPalette {
  /** Primary CNC anodized receiver/body TSL material (6 zero-recompile finishes + wet paint splash). */
  readonly anodizedBodyMat: THREE.MeshPhysicalNodeMaterial;
  /** Secondary milled anodized accents (feedneck collars, ASA, front block, trigger guard + paint splash). */
  readonly anodizedAccentMat: THREE.MeshPhysicalNodeMaterial;
  /** Mirror-lapped turned stainless/chrome (guide rods, cocking rod, LPR, Automag stainless tube). */
  readonly chromeMachinedMat: THREE.MeshPhysicalNodeMaterial;
  /** Burnished Sheridan PGP brass with lathe micro-grooves & subtle antique patina. */
  readonly agedBrassMat: THREE.MeshPhysicalNodeMaterial;
  /** Pebbled sand-cast aluminum / matte parkerized steel (Carbine, VM-68, Trracer). */
  readonly castReceiverMat: THREE.MeshPhysicalNodeMaterial;
  /** Translucent smoked-cobalt Fresnel polycarbonate shell (Stingray see-through clamshell!). */
  readonly smokedPolyMat: THREE.MeshPhysicalNodeMaterial;
  /** Procedural diamond-checkered elastomer rubber (pistol grips, ribbed pump handles, foregrips). */
  readonly knurledGripMat: THREE.MeshPhysicalNodeMaterial;
  /** Diagonal braided stainless-steel macroline hose. */
  readonly braidedHoseMat: THREE.MeshPhysicalNodeMaterial;
  /** Lean matte-black silicone pneumatic microline hose. */
  readonly microlineMat: THREE.MeshStandardMaterial;
  /** Live brushed anisotropic barrel handle reused from `visuals/liveHopper.ts`. */
  readonly barrelHandle: BrushedBarrelMaterialHandle;
  /** Convenience alias for `barrelHandle.material`. */
  readonly barrelMat: THREE.MeshPhysicalNodeMaterial;

  applyMarkerFactoryColors(marker: MarkerId): void;
  setFinish(id: AnodizedFinishId): void;
  getFinish(): AnodizedFinishId;
  getMarker(): MarkerId;
  setTeamColor(color: TeamColor): void;
  getTeamColor(): TeamColor;
  setBarrel(barrelId: BrushedBarrelProfileId): void;
  getBarrel(): BrushedBarrelProfileId;
  /** Stamps glistening wet paint splatter onto the marker that cures smoothly to matte over ~22s. */
  addPaintSplash(color: TeamColor | number, intensity?: number): void;
  /** Advances live wet-to-dry paint curing without allocating. */
  updatePaintCure(dt: number): void;
  clearPaintSplash(): void;
  getPaintState(): GunsmithPaintState;
  /** Per-frame zero-GC tick (advances paint curing). */
  update(dt: number): void;
  dispose(): void;
}

function resolveColorHex(color: TeamColor | number): number {
  if (typeof color === 'number') return color & 0xffffff;
  return TEAM_HEX[color] ?? TEAM_HEX.blue;
}

/**
 * Builds the shared WebGPU + WebGL2-safe TSL Gunsmith material palette for DP3-Web's Hero Armory.
 *
 * - 100% uniform-driven switching across all 6 finishes, 8 factory marker profiles, 4 team colors,
 *   4 barrels, and live wet-to-dry paint splatter with ZERO shader recompiles!
 * - Uses only branchless `Fn(() => ...)` TSL math (`positionLocal`, `normalView`, `positionViewDirection`,
 *   `uv`) with zero depth-buffer loads or cyclic material-property lookups so every material passes
 *   finite `getCacheKey()` and compiles identically on Dawn WebGPU and WebGL2.
 */
export function createGunsmithMaterialPalette(
  options: GunsmithPaletteOptions = {},
): GunsmithMaterialPalette {
  let activeMarker: MarkerId = options.initialMarker ?? 'autococker';
  let activeFinish: AnodizedFinishId = options.initialFinish ?? 'factory_classic';
  let activeTeam: TeamColor = options.initialTeamColor ?? 'blue';
  let activeBarrel: BrushedBarrelProfileId = options.initialBarrel ?? 'chrome';

  let paintAmount = 0;
  let paintCure = 0;
  let paintColorHex = TEAM_HEX.red;
  let paintSeedCounter = 1;

  // Shared live uniforms (zero shader recompiles across finish / marker / team / paint swaps!)
  const uPrimaryColor = uniform(new THREE.Color(MARKER_FACTORY_COLORS[activeMarker].bodyHex));
  const uSecondaryColor = uniform(new THREE.Color(MARKER_FACTORY_COLORS[activeMarker].secondaryHex));
  const uAccentColor = uniform(new THREE.Color(MARKER_FACTORY_COLORS[activeMarker].accentHex));
  const uPearlTint = uniform(new THREE.Color(0x9ecbff));
  const uMetalness = uniform(MARKER_FACTORY_COLORS[activeMarker].metalness);
  const uRoughness = uniform(MARKER_FACTORY_COLORS[activeMarker].roughness);
  const uClearcoat = uniform(MARKER_FACTORY_COLORS[activeMarker].clearcoat);
  const uPearlStrength = uniform(0.24);

  // Branchless finish blend weights: [fade, acidSplash, carbonWeave, goldSheen]
  const uModeFade = uniform(0.0);
  const uModeSplash = uniform(0.0);
  const uModeCarbon = uniform(0.0);
  const uModeGold = uniform(0.0);

  // Live wet-to-dry paint splatter uniforms (shared across body, accents, chrome, cast receiver)
  const uPaintColor = uniform(new THREE.Color(paintColorHex));
  const uPaintAmount = uniform(0.0);
  const uPaintCure = uniform(0.0);
  const uPaintSeed = uniform(1.37);

  // Shared 3D object-space multi-lobe paint splatter field (zero UV distortion on extruded CAD meshes!)
  const evalPaintSplatMask = Fn(() => {
    const p = positionLocal.mul(18.0);
    const s = uPaintSeed;
    const wx = p.x.add(sin(p.z.mul(1.7).add(s)).mul(0.55));
    const wy = p.y.add(cos(p.x.mul(2.1).sub(s.mul(1.3))).mul(0.55));
    const wz = p.z.add(sin(p.y.mul(1.9).add(s.mul(0.7))).mul(0.55));

    const b1 = sin(wx.mul(1.35).add(s)).mul(cos(wy.mul(1.45).sub(wz.mul(0.9))));
    const b2 = cos(wz.mul(2.4).add(wx.mul(1.8)).add(s.mul(2.1))).mul(sin(wy.mul(2.2)));
    const micro = sin(wx.mul(5.8).add(wz.mul(4.9))).mul(cos(wy.mul(6.1).sub(s)));
    const field = b1.mul(0.54).add(b2.mul(0.32)).add(micro.mul(0.14));

    // Higher uPaintAmount lowers the threshold so repeated splashes coat more of the marker
    const thresh = mix(float(0.62), float(0.12), clamp(uPaintAmount, float(0.0), float(1.0)));
    const raw = smoothstep(thresh, thresh.add(0.14), field);
    return raw.mul(smoothstep(float(0.0), float(0.08), uPaintAmount));
  });

  // Shared CNC lathe/mill micro-grain signal
  const evalCncGrain = Fn(() => {
    const p = positionLocal;
    const g1 = sin(p.z.mul(420.0).add(p.x.mul(36.0)));
    const g2 = cos(p.z.mul(860.0).sub(p.y.mul(48.0))).mul(0.45);
    return g1.mul(0.65).add(g2);
  });

  // Shared domain-warped 2000s tournament acid-splash pattern (neon lime / electric cyan / magenta over dark gloss)
  const evalAcidSplashColor = Fn(() => {
    const p = positionLocal.mul(22.0);
    const warpX = p.x.add(sin(p.z.mul(1.6).add(p.y.mul(1.2))).mul(0.85));
    const warpY = p.y.add(cos(p.x.mul(1.9).sub(p.z.mul(1.3))).mul(0.85));
    const warpZ = p.z.add(sin(p.y.mul(1.7).add(p.x.mul(1.4))).mul(0.85));

    const limeField = sin(warpX.mul(1.7).add(warpZ.mul(1.4))).mul(cos(warpY.mul(2.1)));
    const cyanField = cos(warpZ.mul(2.3).sub(warpX.mul(1.9))).mul(sin(warpY.mul(1.8).add(1.2)));
    const magField = sin(warpX.mul(2.8).add(warpY.mul(2.4)).sub(warpZ.mul(1.6)));

    const mLime = smoothstep(float(0.24), float(0.44), limeField);
    const mCyan = smoothstep(float(0.32), float(0.52), cyanField);
    const mMag = smoothstep(float(0.42), float(0.64), magField);

    const obsidian = vec3(0.07, 0.08, 0.11);
    const limeCol = vec3(0.44, 0.96, 0.16);
    const cyanCol = vec3(0.10, 0.86, 0.98);
    const magCol = vec3(0.78, 0.22, 0.96);

    const c1 = mix(obsidian, limeCol, mLime);
    const c2 = mix(c1, cyanCol, mCyan.mul(0.88));
    return mix(c2, magCol, mMag.mul(0.82));
  });

  // Shared 2x2 diagonal twill carbon-fiber weave pattern
  const evalCarbonWeave = Fn(() => {
    const cu = positionLocal.z.mul(240.0).add(positionLocal.x.mul(240.0));
    const cv = positionLocal.y.mul(240.0).sub(positionLocal.x.mul(180.0));
    const diag = fract(cu.add(cv).mul(0.125));
    const strandA = sin(cu.mul(3.1415926)).mul(0.5).add(0.5);
    const strandB = sin(cv.mul(3.1415926)).mul(0.5).add(0.5);
    const pick = smoothstep(float(0.42), float(0.58), diag);
    return mix(strandA, strandB, pick);
  });

  // --- 1. Primary CNC Anodized Body Material ---
  const anodizedBodyMat = new THREE.MeshPhysicalNodeMaterial({
    color: 0xffffff,
    metalness: 0.78,
    roughness: 0.24,
    clearcoat: 0.84,
    clearcoatRoughness: 0.08,
    envMapIntensity: 1.15,
  });

  anodizedBodyMat.colorNode = Fn(() => {
    const nView = normalize(normalView);
    const vDir = normalize(positionViewDirection);
    const ndv = clamp(abs(dot(nView, vDir)), float(0.0), float(1.0));
    const fresnel = pow(float(1.0).sub(ndv), float(2.6));

    // Axial fade along marker length (`positionLocal.z`: rear ~+0.12 to front ~-0.38)
    const axialT = clamp(positionLocal.z.negate().add(0.10).mul(2.2), float(0.0), float(1.0));
    const grain = evalCncGrain().mul(0.042);

    // Base factory / team anodized with subtle vertical depth + thin-film pearlescence
    const baseBlend = mix(uSecondaryColor, uPrimaryColor, smoothstep(float(-0.08), float(0.12), positionLocal.y));
    const fadeCol = mix(uSecondaryColor, uPrimaryColor, smoothstep(float(0.08), float(0.92), axialT));
    const afterFade = mix(baseBlend, fadeCol, uModeFade);

    // Acid-splash blend
    const splashCol = evalAcidSplashColor();
    const afterSplash = mix(afterFade, splashCol, uModeSplash);

    // 2x2 stealth carbon weave blend
    const weave = evalCarbonWeave();
    const carbonCol = mix(vec3(0.075, 0.085, 0.105), vec3(0.24, 0.27, 0.33), weave);
    const afterCarbon = mix(afterSplash, carbonCol, uModeCarbon);

    // Subtle anodized V·N thin-film pearlescent shift + CNC lathe micro-grain
    const pearl = mix(afterCarbon, uPearlTint, fresnel.mul(uPearlStrength));
    const machined = pearl.mul(float(1.0).add(grain));

    // Live wet-to-dry paint splatter overlay
    const splat = evalPaintSplatMask();
    const paintShade = mix(float(0.94), float(1.06), uPaintCure);
    return mix(machined, uPaintColor.mul(paintShade), splat);
  })();

  anodizedBodyMat.metalnessNode = Fn(() => {
    const splat = evalPaintSplatMask();
    return mix(uMetalness, float(0.03), splat);
  })();

  anodizedBodyMat.roughnessNode = Fn(() => {
    const grain = evalCncGrain().mul(0.035);
    const weave = evalCarbonWeave().sub(0.5).mul(0.14).mul(uModeCarbon);
    const baseRough = clamp(uRoughness.add(grain).add(weave), float(0.08), float(0.75));
    const splat = evalPaintSplatMask();
    const paintRough = mix(float(0.06), float(0.54), clamp(uPaintCure, float(0.0), float(1.0)));
    return mix(baseRough, paintRough, splat);
  })();

  anodizedBodyMat.clearcoatNode = Fn(() => {
    const splat = evalPaintSplatMask();
    const paintCoat = mix(float(1.0), float(0.16), clamp(uPaintCure, float(0.0), float(1.0)));
    return mix(uClearcoat, paintCoat, splat);
  })();

  anodizedBodyMat.clearcoatRoughnessNode = Fn(() => {
    const splat = evalPaintSplatMask();
    const paintCoatRough = mix(float(0.04), float(0.42), clamp(uPaintCure, float(0.0), float(1.0)));
    return mix(float(0.09), paintCoatRough, splat);
  })();

  anodizedBodyMat.emissiveNode = Fn(() => {
    const nView = normalize(normalView);
    const vDir = normalize(positionViewDirection);
    const ndv = clamp(abs(dot(nView, vDir)), float(0.0), float(1.0));
    const rim = pow(float(1.0).sub(ndv), float(3.4));
    // Machined edge wear micro-glint + thin-film anodized rim + subtle gold warm sheen
    const edgeWear = rim.mul(float(0.14).add(uModeGold.mul(0.12)));
    const splat = evalPaintSplatMask();
    const wetSheen = rim.mul(float(1.0).sub(uPaintCure)).mul(0.24);
    const metalGlint = mix(uPearlTint, vec3(1.0, 0.92, 0.68), uModeGold).mul(edgeWear);
    // The overlay does not always inherit a map reflection probe. Keep
    // the anodized base and long machined facets legible under stadium lights.
    const fill = uPrimaryColor.mul(float(0.094).add(nView.y.mul(0.045)));
    return mix(metalGlint.add(fill), uPaintColor.mul(wetSheen), splat);
  })();

  // --- 2. Secondary Milled Anodized Accent Material ---
  const anodizedAccentMat = new THREE.MeshPhysicalNodeMaterial({
    color: 0xffffff,
    metalness: 0.84,
    roughness: 0.2,
    clearcoat: 0.78,
    clearcoatRoughness: 0.1,
    envMapIntensity: 1.18,
  });

  anodizedAccentMat.colorNode = Fn(() => {
    const nView = normalize(normalView);
    const vDir = normalize(positionViewDirection);
    const ndv = clamp(abs(dot(nView, vDir)), float(0.0), float(1.0));
    const fresnel = pow(float(1.0).sub(ndv), float(2.8));
    const grain = evalCncGrain().mul(0.036);
    const base = mix(uAccentColor, uPearlTint, fresnel.mul(0.2)).mul(float(1.0).add(grain));
    const splat = evalPaintSplatMask();
    return mix(base, uPaintColor, splat);
  })();

  anodizedAccentMat.metalnessNode = Fn(() => {
    const splat = evalPaintSplatMask();
    return mix(float(0.84), float(0.03), splat);
  })();

  anodizedAccentMat.roughnessNode = Fn(() => {
    const grain = evalCncGrain().mul(0.025);
    const base = clamp(float(0.2).add(grain), float(0.08), float(0.55));
    const splat = evalPaintSplatMask();
    const paintRough = mix(float(0.06), float(0.54), clamp(uPaintCure, float(0.0), float(1.0)));
    return mix(base, paintRough, splat);
  })();

  anodizedAccentMat.clearcoatNode = Fn(() => {
    const splat = evalPaintSplatMask();
    const paintCoat = mix(float(1.0), float(0.16), clamp(uPaintCure, float(0.0), float(1.0)));
    return mix(float(0.78), paintCoat, splat);
  })();

  anodizedAccentMat.clearcoatRoughnessNode = Fn(() => {
    const splat = evalPaintSplatMask();
    const paintCoatRough = mix(float(0.04), float(0.42), clamp(uPaintCure, float(0.0), float(1.0)));
    return mix(float(0.1), paintCoatRough, splat);
  })();

  // --- 3. Mirror-Lapped Turned Chrome / Stainless Material ---
  const chromeMachinedMat = new THREE.MeshPhysicalNodeMaterial({
    color: 0xeaf1fa,
    metalness: 0.92,
    roughness: 0.13,
    clearcoat: 0.82,
    clearcoatRoughness: 0.06,
    envMapIntensity: 1.25,
  });

  chromeMachinedMat.colorNode = Fn(() => {
    const lathe = sin(positionLocal.z.mul(520.0)).mul(0.032);
    const chrome = vec3(0.91, 0.94, 0.98).mul(float(1.0).add(lathe));
    const splat = evalPaintSplatMask();
    return mix(chrome, uPaintColor, splat.mul(0.92));
  })();

  chromeMachinedMat.emissiveNode = Fn(() => {
    const n = normalize(normalView);
    const v = normalize(positionViewDirection);
    const reflection = n.mul(dot(n, v).mul(2)).sub(v);
    const line = pow(max(float(0), float(1).sub(abs(reflection.y.sub(0.26)).mul(2.6))), float(3));
    const sky = smoothstep(float(-0.13), float(0.39), reflection.y);
    const blueSteel = mix(vec3(0.023, 0.031, 0.046), vec3(0.18, 0.255, 0.35), sky);
    return blueSteel.add(vec3(0.5, 0.62, 0.7).mul(line)).mul(float(1).sub(evalPaintSplatMask()));
  })();

  chromeMachinedMat.roughnessNode = Fn(() => {
    const lathe = sin(positionLocal.z.mul(520.0)).mul(0.022);
    const base = clamp(float(0.13).add(lathe), float(0.06), float(0.28));
    const splat = evalPaintSplatMask();
    const paintRough = mix(float(0.06), float(0.52), clamp(uPaintCure, float(0.0), float(1.0)));
    return mix(base, paintRough, splat);
  })();

  // --- 4. Burnished Aged Sheridan Brass Material ---
  const agedBrassMat = new THREE.MeshPhysicalNodeMaterial({
    color: 0xd6ab4c,
    metalness: 0.86,
    roughness: 0.21,
    clearcoat: 0.64,
    clearcoatRoughness: 0.12,
    envMapIntensity: 1.15,
  });

  agedBrassMat.colorNode = Fn(() => {
    const p = positionLocal;
    const patina = sin(p.z.mul(26.0).add(p.x.mul(44.0))).mul(cos(p.y.mul(38.0))).mul(0.5).add(0.5);
    const lathe = sin(p.z.mul(440.0)).mul(0.035);
    const richBrass = mix(vec3(0.68, 0.49, 0.16), vec3(0.91, 0.75, 0.34), patina);
    const brass = richBrass.mul(float(1.0).add(lathe));
    const splat = evalPaintSplatMask();
    return mix(brass, uPaintColor, splat);
  })();

  agedBrassMat.roughnessNode = Fn(() => {
    const p = positionLocal;
    const patina = sin(p.z.mul(26.0).add(p.x.mul(44.0))).mul(0.05);
    const base = clamp(float(0.21).add(patina), float(0.11), float(0.36));
    const splat = evalPaintSplatMask();
    const paintRough = mix(float(0.06), float(0.52), clamp(uPaintCure, float(0.0), float(1.0)));
    return mix(base, paintRough, splat);
  })();

  // --- 5. Pebbled Cast Aluminum / Matte Parkerized Steel (Carbine, VM-68, Trracer) ---
  const castReceiverMat = new THREE.MeshPhysicalNodeMaterial({
    color: 0x2a313b,
    metalness: 0.56,
    roughness: 0.52,
    clearcoat: 0.18,
    clearcoatRoughness: 0.36,
    envMapIntensity: 0.9,
  });

  castReceiverMat.colorNode = Fn(() => {
    const p = positionLocal.mul(310.0);
    const pebble = sin(p.x).mul(cos(p.y.add(0.7))).mul(sin(p.z.sub(0.4)));
    const parkerized = vec3(0.17, 0.20, 0.24).mul(float(1.0).add(pebble.mul(0.10)));
    const nView = normalize(normalView);
    const vDir = normalize(positionViewDirection);
    const ndv = clamp(abs(dot(nView, vDir)), float(0.0), float(1.0));
    const edgeRub = pow(float(1.0).sub(ndv), float(4.0)).mul(0.18);
    const base = mix(parkerized, vec3(0.48, 0.53, 0.60), edgeRub);
    const splat = evalPaintSplatMask();
    return mix(base, uPaintColor, splat);
  })();

  castReceiverMat.roughnessNode = Fn(() => {
    const p = positionLocal.mul(310.0);
    const pebble = sin(p.x).mul(cos(p.y)).mul(0.08);
    const base = clamp(float(0.52).add(pebble), float(0.32), float(0.72));
    const splat = evalPaintSplatMask();
    const paintRough = mix(float(0.06), float(0.54), clamp(uPaintCure, float(0.0), float(1.0)));
    return mix(base, paintRough, splat);
  })();

  // --- 6. Translucent Smoked-Cobalt Polycarbonate Shell (Brass Eagle Stingray!) ---
  const smokedPolyMat = new THREE.MeshPhysicalNodeMaterial({
    color: 0x162b46,
    metalness: 0.08,
    roughness: 0.11,
    clearcoat: 1.0,
    clearcoatRoughness: 0.05,
    transparent: true,
    depthWrite: false,
    side: THREE.FrontSide,
    envMapIntensity: 1.2,
  });

  smokedPolyMat.colorNode = Fn(() => {
    const nView = normalize(normalView);
    const vDir = normalize(positionViewDirection);
    const ndv = clamp(abs(dot(nView, vDir)), float(0.0), float(1.0));
    const rim = pow(float(1.0).sub(ndv), float(2.2));
    const poly = mix(vec3(0.08, 0.17, 0.30), vec3(0.24, 0.52, 0.86), rim);
    const splat = evalPaintSplatMask();
    return mix(poly, uPaintColor, splat);
  })();

  smokedPolyMat.opacityNode = Fn(() => {
    const nView = normalize(normalView);
    const vDir = normalize(positionViewDirection);
    const ndv = clamp(abs(dot(nView, vDir)), float(0.0), float(1.0));
    const fresnel = pow(float(1.0).sub(ndv), float(2.1));
    const splat = evalPaintSplatMask();
    // Translucent center (0.44) reveals moving internal brushed-steel striker; thick cobalt edges (0.86)!
    return clamp(float(0.44).add(fresnel.mul(0.42)).add(splat.mul(0.52)), float(0.36), float(0.96));
  })();

  smokedPolyMat.emissiveNode = Fn(() => {
    const nView = normalize(normalView);
    const vDir = normalize(positionViewDirection);
    const ndv = clamp(abs(dot(nView, vDir)), float(0.0), float(1.0));
    const rim = pow(float(1.0).sub(ndv), float(3.2));
    return vec3(0.24, 0.58, 0.96).mul(rim.mul(0.28));
  })();

  // --- 7. Procedural Fine Diamond-Checkered Tactical Elastomer Rubber Grip ---
  const knurledGripMat = new THREE.MeshPhysicalNodeMaterial({
    color: 0x151920,
    metalness: 0.03,
    roughness: 0.84,
    clearcoat: 0.06,
    clearcoatRoughness: 0.72,
    envMapIntensity: 0.45,
  });

  const evalDiamondCheckering = Fn(() => {
    // 4.5x higher micro-knurl frequency (~3.8mm Hogue tactical elastomer stippling)
    const p = positionLocal.mul(1620.0);
    const d1 = sin(p.z.add(p.y).add(p.x));
    const d2 = sin(p.z.sub(p.y).add(p.x.mul(0.6)));
    return smoothstep(float(0.18), float(0.82), clamp(d1.mul(d2).mul(0.5).add(0.5), float(0.0), float(1.0)));
  });

  knurledGripMat.colorNode = Fn(() => {
    const knurl = evalDiamondCheckering();
    // Linear-RGB equivalents of sRGB #151920 valleys -> #252c36 peaks (deep matte tactical rubber)
    const rubber = mix(vec3(0.0075, 0.0097, 0.0144), vec3(0.0185, 0.0252, 0.0369), knurl);
    const splat = evalPaintSplatMask();
    return mix(rubber, uPaintColor, splat.mul(0.85));
  })();

  knurledGripMat.roughnessNode = Fn(() => {
    const knurl = evalDiamondCheckering();
    const base = mix(float(0.88), float(0.78), knurl);
    const splat = evalPaintSplatMask();
    const paintRough = mix(float(0.08), float(0.56), clamp(uPaintCure, float(0.0), float(1.0)));
    return mix(base, paintRough, splat);
  })();

  // --- 8. Diagonal Braided Stainless-Steel Macroline Hose ---
  const braidedHoseMat = new THREE.MeshPhysicalNodeMaterial({
    color: 0xbcc8d8,
    metalness: 0.84,
    roughness: 0.28,
    clearcoat: 0.42,
    clearcoatRoughness: 0.16,
    envMapIntensity: 1.15,
  });

  const evalSteelBraid = Fn(() => {
    const u = uv().x.mul(24.0);
    const v = uv().y.mul(96.0);
    const strand1 = sin(u.add(v)).mul(0.5).add(0.5);
    const strand2 = sin(u.sub(v)).mul(0.5).add(0.5);
    return max(strand1, strand2);
  });

  braidedHoseMat.colorNode = Fn(() => {
    const braid = evalSteelBraid();
    return mix(vec3(0.36, 0.41, 0.48), vec3(0.84, 0.89, 0.95), braid);
  })();

  braidedHoseMat.roughnessNode = Fn(() => {
    const braid = evalSteelBraid();
    return mix(float(0.46), float(0.18), braid);
  })();

  // --- 9. Matte Black Silicone Pneumatic Microline ---
  const microlineMat = new THREE.MeshStandardMaterial({
    color: 0x1e242e,
    metalness: 0.14,
    roughness: 0.48,
    envMapIntensity: 0.85,
  });

  // --- 10. Live Brushed Anisotropic Barrel Handle (reused from visuals/liveHopper.ts!) ---
  const barrelHandle = createBrushedBarrelMaterial(activeBarrel);

  // Preallocated scratch colors so finish / marker / team swaps remain zero-GC
  const tmpWhite = new THREE.Color(0xffffff);
  const tmpPrimary = new THREE.Color();
  const tmpDeep = new THREE.Color();
  const tmpLight = new THREE.Color();

  // Sync finish uniforms cleanly without shader recompilation
  const syncFinishUniforms = (): void => {
    const factory = MARKER_FACTORY_COLORS[activeMarker] ?? MARKER_FACTORY_COLORS.autococker;
    const teamHex = TEAM_HEX[activeTeam] ?? TEAM_HEX.blue;

    uModeFade.value = 0.0;
    uModeSplash.value = 0.0;
    uModeCarbon.value = 0.0;
    uModeGold.value = 0.0;

    switch (activeFinish) {
      case 'factory_classic': {
        uPrimaryColor.value.setHex(factory.bodyHex);
        uSecondaryColor.value.setHex(factory.secondaryHex);
        uAccentColor.value.setHex(factory.accentHex);
        uPearlTint.value.setHex(factory.accentHex).lerp(tmpWhite, 0.35);
        uMetalness.value = factory.metalness * 0.92;
        uRoughness.value = factory.roughness;
        uClearcoat.value = factory.clearcoat;
        uPearlStrength.value = 0.22;
        break;
      }
      case 'cobalt_fade': {
        uPrimaryColor.value.setHex(0x2d8cff);
        uSecondaryColor.value.setHex(0x0c1e4a);
        uAccentColor.value.setHex(0x7be3ff);
        uPearlTint.value.setHex(0x9ceeff);
        uMetalness.value = 0.86;
        uRoughness.value = 0.18;
        uClearcoat.value = 0.94;
        uPearlStrength.value = 0.36;
        uModeFade.value = 1.0;
        break;
      }
      case 'er33t_gold': {
        uPrimaryColor.value.setHex(0xebb93d);
        uSecondaryColor.value.setHex(0x8e6112);
        uAccentColor.value.setHex(0x1e232c);
        uPearlTint.value.setHex(0xfff1b0);
        uMetalness.value = 0.92;
        uRoughness.value = 0.16;
        uClearcoat.value = 0.96;
        uPearlStrength.value = 0.32;
        uModeFade.value = 0.65;
        uModeGold.value = 1.0;
        break;
      }
      case 'acid_splash': {
        uPrimaryColor.value.setHex(0x161b24);
        uSecondaryColor.value.setHex(0x0e1218);
        uAccentColor.value.setHex(0x7dff38);
        uPearlTint.value.setHex(0x4cf0ff);
        uMetalness.value = 0.78;
        uRoughness.value = 0.17;
        uClearcoat.value = 0.96;
        uPearlStrength.value = 0.28;
        uModeSplash.value = 1.0;
        break;
      }
      case 'stealth_carbon': {
        uPrimaryColor.value.setHex(0x202630);
        uSecondaryColor.value.setHex(0x11151c);
        uAccentColor.value.setHex(0x6c7c92);
        uPearlTint.value.setHex(0xa8bbd4);
        uMetalness.value = 0.42;
        uRoughness.value = 0.24;
        uClearcoat.value = 0.95;
        uPearlStrength.value = 0.20;
        uModeCarbon.value = 1.0;
        break;
      }
      case 'team_kit': {
        tmpPrimary.setHex(teamHex);
        tmpDeep.copy(tmpPrimary).multiplyScalar(0.32);
        tmpLight.copy(tmpPrimary).lerp(tmpWhite, 0.35);
        uPrimaryColor.value.copy(tmpPrimary);
        uSecondaryColor.value.copy(tmpDeep);
        uAccentColor.value.copy(tmpLight);
        uPearlTint.value.copy(tmpLight);
        uMetalness.value = 0.84;
        uRoughness.value = 0.20;
        uClearcoat.value = 0.92;
        uPearlStrength.value = 0.34;
        uModeFade.value = 0.85;
        break;
      }
    }
  };

  syncFinishUniforms();

  const updatePaintCure = (dt: number): void => {
    if (paintAmount <= 0.001) return;
    const safeDt = Number.isFinite(dt) && dt > 0 ? dt : 0;
    if (safeDt <= 0) return;
    if (paintCure < 1.0) {
      paintCure = Math.min(1.0, paintCure + safeDt / PAINT_CURE_DURATION_SEC);
      uPaintCure.value = paintCure;
    }
  };

  return {
    anodizedBodyMat,
    anodizedAccentMat,
    chromeMachinedMat,
    agedBrassMat,
    castReceiverMat,
    smokedPolyMat,
    knurledGripMat,
    braidedHoseMat,
    microlineMat,
    barrelHandle,
    barrelMat: barrelHandle.material,

    applyMarkerFactoryColors(marker: MarkerId): void {
      if (!(marker in MARKER_PROFILES)) return;
      activeMarker = marker;
      syncFinishUniforms();
    },

    setFinish(id: AnodizedFinishId): void {
      activeFinish = id;
      syncFinishUniforms();
    },

    getFinish(): AnodizedFinishId {
      return activeFinish;
    },

    getMarker(): MarkerId {
      return activeMarker;
    },

    setTeamColor(color: TeamColor): void {
      activeTeam = color;
      if (activeFinish === 'team_kit') {
        syncFinishUniforms();
      }
    },

    getTeamColor(): TeamColor {
      return activeTeam;
    },

    setBarrel(barrelId: BrushedBarrelProfileId): void {
      activeBarrel = barrelId;
      barrelHandle.setProfile(barrelId);
    },

    getBarrel(): BrushedBarrelProfileId {
      return activeBarrel;
    },

    addPaintSplash(color: TeamColor | number, intensity = 0.72): void {
      const hex = resolveColorHex(color);
      const clamped = Number.isFinite(intensity) ? Math.max(0.15, Math.min(1.0, intensity)) : 0.72;
      paintColorHex = hex;
      paintAmount = Math.min(1.0, Math.max(paintAmount * 0.45 + clamped, clamped));
      paintCure = 0.0; // Fresh impact resets surface glistening wetness!
      paintSeedCounter = (paintSeedCounter * 1.6180339 + 0.73) % 64;

      uPaintColor.value.setHex(paintColorHex);
      uPaintAmount.value = paintAmount;
      uPaintCure.value = 0.0;
      uPaintSeed.value = paintSeedCounter;
    },

    updatePaintCure,

    clearPaintSplash(): void {
      paintAmount = 0;
      paintCure = 0;
      uPaintAmount.value = 0;
      uPaintCure.value = 0;
    },

    getPaintState(): GunsmithPaintState {
      return {
        amount: paintAmount,
        cure: paintCure,
        colorHex: paintColorHex,
      };
    },

    update(dt: number): void {
      updatePaintCure(dt);
    },

    dispose(): void {
      anodizedBodyMat.dispose();
      anodizedAccentMat.dispose();
      chromeMachinedMat.dispose();
      agedBrassMat.dispose();
      castReceiverMat.dispose();
      smokedPolyMat.dispose();
      knurledGripMat.dispose();
      braidedHoseMat.dispose();
      microlineMat.dispose();
      barrelHandle.dispose();
    },
  };
}
