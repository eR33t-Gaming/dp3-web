import * as THREE from 'three/webgpu';
import type { WebGPURenderer } from 'three/webgpu';
import type { TeamColor } from '@dp3/bsp';
import { BARREL_PROFILES, BarrelId, MARKER_PROFILES, MarkerId } from '@dp3/sim';
import { TEAM_HEX } from '../paintVfx.js';
import { LiveHopperAssembly } from '../../visuals/liveHopper.js';
import {
  ANODIZED_FINISH_LIST,
  AnodizedFinishId,
  GunsmithMaterialPalette,
  createGunsmithMaterialPalette,
} from './gunsmithMaterials.js';
import {
  HERO_BARREL_IDS,
  HERO_MARKER_IDS,
  HeroMarkerAssembly,
  buildHeroMarkerAssembly,
} from './heroMarkers.js';
import { ViewmodelSpringRig } from './viewmodelSprings.js';
import {
  FirstPersonMarkerRig,
  FirstPersonVisualStyle,
  createFirstPersonMarkerRig,
} from '../models.js';

export type ArmoryViewMode = 'turntable' | 'first_person';

export interface ArmoryBenchState {
  open: boolean;
  marker: MarkerId;
  barrel: BarrelId;
  finish: AnodizedFinishId;
  teamColor: TeamColor;
  visualStyle: FirstPersonVisualStyle;
  viewMode: ArmoryViewMode;
  autoSpin: boolean;
  orbitYaw: number;
  orbitPitch: number;
  zoomDist: number;
  ammo: number;
  hopperMax: number;
  paintAmount: number;
  paintCure: number;
  visibleDrawCalls: number;
  visibleTriangles: number;
}

export type ArmoryBenchListener = (state: ArmoryBenchState) => void;

export interface ArmoryBenchOptions {
  initialMarker?: MarkerId;
  initialBarrel?: BarrelId;
  initialFinish?: AnodizedFinishId;
  initialTeamColor?: TeamColor;
  initialVisualStyle?: FirstPersonVisualStyle;
  initialViewMode?: ArmoryViewMode;
  /** Optional host container (defaults to `#armory-bench-root` or `document.body` when mounted). */
  getMountRoot?: () => HTMLElement | null;
  /** Invoked whenever user closes the Armory Gun Bench (`CLOSE` or `[ESC]`). */
  onClose?: () => void;
  /** Optional callback when user clicks `DEPLOY` to jump straight into a match with current bench setup. */
  onDeploy?: (state: ArmoryBenchState) => void;
  /** Invoked whenever marker/barrel/finish/team/style changes so live combat rig & Settings stay synced. */
  onLoadoutChange?: (state: ArmoryBenchState) => void;
  /** Optional sound trigger hook for bench Fire / Pump / CO2 Swap / Paint Splash previews. */
  onBenchAction?: (action: 'fire' | 'pump' | 'inspect' | 'co2_swap' | 'paint_splash') => void;
}

const ARMORY_TEAM_COLORS: readonly TeamColor[] = ['red', 'blue', 'purple', 'yellow'] as const;

const BARREL_LABELS: Record<BarrelId, string> = {
  none: 'Stock',
  brass: 'Brass',
  chrome: 'Chrome',
  steel: 'Stainless',
};

const MARKER_LORE: Record<MarkerId, { era: string; note: string }> = {
  autococker: {
    era: '1999 WGP CNC',
    note: 'Closed-bolt precision legend with external reciprocating backblock, stainless pump arm, and triple-tube front pneumatics.',
  },
  automag: {
    era: '1998 AGD 68',
    note: 'Machined stainless Level-7/10 blow-forward valve paired with 45° Powerfeed and rock-solid tournament consistency.',
  },
  carbine: {
    era: '1998 TIPPMANN',
    note: 'Cast aluminum clamshell workhorse with 12 recessed rivets, side cocking knob, and bulletproof woodsball durability.',
  },
  pgp: {
    era: '1995 SHERIDAN',
    note: 'Brass stock-class pump pistol with 15-round integrated top feed tube, visible brass follower, and front 12g CO2 piercing cap.',
  },
  trracer: {
    era: '1996 PMI PUMP',
    note: 'Dual chrome guide-rod under-barrel wrap pump with crisp Nelson-valved accuracy and high-visibility machined milling.',
  },
  stingray: {
    era: '1997 BRASS EAGLE',
    note: 'Iconic translucent smoked-polycarbonate clamshell exposing the reciprocating internal steel striker on every shot.',
  },
  vm68: {
    era: '1994 PMI HEAVY',
    note: 'Heavyweight twin-chamber milled receiver with oversized left bolt handle and deep sight channel built for heavy rain.',
  },
  spyder: {
    era: '1999 KINGMAN',
    note: 'Stacked-tube teardrop CNC semi-auto with anodized speedball fade, vertical front reg, and top-rear venturi bolt pull-pin.',
  },
};

const DEFAULT_ORBIT_YAW = 0.58;
const DEFAULT_ORBIT_PITCH = 0.13;
const DEFAULT_ZOOM_DIST = 0.88;
const MIN_ZOOM_DIST = 0.44;
const MAX_ZOOM_DIST = 1.34;
const MIN_ORBIT_PITCH = -0.42;
const MAX_ORBIT_PITCH = 0.88;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function hexToCss(hex: number): string {
  return `#${(hex & 0xffffff).toString(16).padStart(6, '0')}`;
}

/**
 * Builds a lightweight procedural studio HDRI softbox environment map via `PMREMGenerator`
 * so CNC anodized aluminum, 24K gold, brushed chrome, aged brass, and smoked polycarbonate
 * reflect authentic overhead & side gunsmith softboxes without external HDRI files.
 */
function buildStudioPmremEnvironment(renderer: WebGPURenderer): THREE.Texture | null {
  try {
    const pmrem = new THREE.PMREMGenerator(
      renderer as unknown as ConstructorParameters<typeof THREE.PMREMGenerator>[0],
    );
    const envScene = new THREE.Scene();
    envScene.background = new THREE.Color(0x0b0f18);

    const panelGeom = new THREE.PlaneGeometry(1, 1);

    // Overhead main warm-neutral softbox
    const topMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(2.6, 2.52, 2.38), side: THREE.DoubleSide });
    const topPanel = new THREE.Mesh(panelGeom, topMat);
    topPanel.position.set(0, 4.2, 0.2);
    topPanel.rotation.x = Math.PI / 2;
    topPanel.scale.set(5.5, 2.8, 1);
    envScene.add(topPanel);

    // Cool cyan-blue left rim strip softbox
    const leftMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(0.85, 1.55, 2.35), side: THREE.DoubleSide });
    const leftPanel = new THREE.Mesh(panelGeom, leftMat);
    leftPanel.position.set(-4.5, 1.2, -1.2);
    leftPanel.lookAt(0, 0, 0);
    leftPanel.scale.set(2.8, 1.6, 1);
    envScene.add(leftPanel);

    // Warm champagne right fill strip softbox
    const rightMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(2.15, 1.82, 1.38), side: THREE.DoubleSide });
    const rightPanel = new THREE.Mesh(panelGeom, rightMat);
    rightPanel.position.set(4.5, 1.4, 1.4);
    rightPanel.lookAt(0, 0, 0);
    rightPanel.scale.set(2.6, 1.4, 1);
    envScene.add(rightPanel);

    // Subtle floor bounce strip
    const floorMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(0.22, 0.26, 0.34), side: THREE.DoubleSide });
    const floorPanel = new THREE.Mesh(panelGeom, floorMat);
    floorPanel.position.set(0, -3.5, 0);
    floorPanel.rotation.x = -Math.PI / 2;
    floorPanel.scale.set(8, 8, 1);
    envScene.add(floorPanel);

    const rt = pmrem.fromScene(envScene, 0.03);
    panelGeom.dispose();
    topMat.dispose();
    leftMat.dispose();
    rightMat.dispose();
    floorMat.dispose();
    pmrem.dispose();
    return rt.texture;
  } catch {
    return null;
  }
}

/**
 * Interactive 3D WebGPU Armory & Gunsmith Bench Controller (`ArmoryBenchController`).
 *
 * - **3-Point Studio Turntable Mode:** 360° pointer drag orbit + scroll zoom + smooth auto-spin,
 *   centered Hero CAD marker on a brushed anodized studio pedestal with live hopper & mechanical
 *   fire/pump/inspect/CO2-swap/wet-paint-splash previews!
 * - **1P Combat View Mode:** Switches seamlessly into live 62° first-person view with sculpted
 *   4-team paintball gloves, `ViewmodelSpringRig`, and classic 1999 MD3 toggle!
 * - **Studio CSS Native & Headless Safe:** Mounts cleanly into `#armory-bench-root` using
 *   `style.css`'s zero-`backdrop-filter` `.armory-*` classes and `body.dp3-armory-open`.
 */
export class ArmoryBenchController {
  readonly turntableScene = new THREE.Scene();
  readonly turntableCamera = new THREE.PerspectiveCamera(36, 16 / 9, 0.03, 24);
  readonly fpScene = new THREE.Scene();
  readonly fpCamera = new THREE.PerspectiveCamera(62, 16 / 9, 0.01, 6.0);

  private readonly options: ArmoryBenchOptions;
  private readonly palette: GunsmithMaterialPalette;
  private readonly benchSprings: ViewmodelSpringRig;
  private readonly turntableRoot = new THREE.Group();
  private readonly markerPivot = new THREE.Group();
  private readonly heroSlots: Partial<Record<MarkerId, HeroMarkerAssembly>> = {};
  private readonly liveHopper: LiveHopperAssembly;
  private readonly fpRig: FirstPersonMarkerRig;

  // Turntable studio lights & pedestal
  private readonly pedestalRingMat: THREE.MeshStandardMaterial;
  private readonly turntableFlashMat: THREE.MeshBasicMaterial;
  private readonly turntableFlashMesh: THREE.Mesh;
  private readonly ownedGeoms: THREE.BufferGeometry[] = [];
  private readonly ownedMats: THREE.Material[] = [];

  private studioEnvTex: THREE.Texture | null = null;
  private triedStudioEnv = false;

  // Live bench state
  private openFlag = false;
  private marker: MarkerId;
  private barrel: BarrelId;
  private finish: AnodizedFinishId;
  private teamColor: TeamColor;
  private visualStyle: FirstPersonVisualStyle;
  private viewMode: ArmoryViewMode;
  private autoSpin = true;

  private orbitYaw = DEFAULT_ORBIT_YAW;
  private orbitPitch = DEFAULT_ORBIT_PITCH;
  private targetOrbitYaw = DEFAULT_ORBIT_YAW;
  private targetOrbitPitch = DEFAULT_ORBIT_PITCH;
  private zoomDist = DEFAULT_ZOOM_DIST;
  private targetZoomDist = DEFAULT_ZOOM_DIST;

  private ammo = 160;
  private hopperMax = 200;
  private flashTimer = 0;
  private pendingHopperRecoil = 0;
  private splashCycleIdx = 0;
  private disposed = false;

  private activeHero: HeroMarkerAssembly | null = null;
  private readonly listeners = new Set<ArmoryBenchListener>();

  // Scratch vectors (0 per-frame allocations); look slightly below receiver center so full marker + hopper + CO2 frame cleanly above the bottom dock
  private readonly tmpTarget = new THREE.Vector3(0, -0.035, 0);
  private readonly mechanicsScratch = {
    boltCycle: 0,
    pumpPull: 0,
    triggerPull: 0,
    co2Twist: 0,
    ammoRatio: 0.8,
  };

  // Studio UI overlay & pointer drag state
  private uiRoot: HTMLElement | null = null;
  private ownCreatedRoot = false;
  private pointerHost: HTMLElement | null = null;
  private dragging = false;
  private lastPointerX = 0;
  private lastPointerY = 0;
  private boundKeyDown: ((e: KeyboardEvent) => void) | null = null;
  private boundPointerDown: ((e: PointerEvent) => void) | null = null;
  private boundPointerMove: ((e: PointerEvent) => void) | null = null;
  private boundPointerUp: (() => void) | null = null;
  private boundWheel: ((e: WheelEvent) => void) | null = null;

  private uiTitleTextEl: HTMLElement | null = null;
  private uiEraPillEl: HTMLElement | null = null;
  private uiSubtitleEl: HTMLElement | null = null;
  private uiSpecEl: HTMLElement | null = null;
  private uiStageHintEl: HTMLElement | null = null;
  private uiButtons = new Map<string, HTMLButtonElement>();

  constructor(options: ArmoryBenchOptions = {}) {
    this.options = options;
    this.marker = options.initialMarker ?? 'autococker';
    this.barrel = options.initialBarrel ?? 'chrome';
    this.finish = options.initialFinish ?? 'factory_classic';
    this.teamColor = options.initialTeamColor ?? 'blue';
    this.visualStyle = options.initialVisualStyle ?? 'hero_sota';
    this.viewMode = options.initialViewMode ?? 'turntable';

    this.palette = createGunsmithMaterialPalette({
      initialMarker: this.marker,
      initialFinish: this.finish,
      initialTeamColor: this.teamColor,
      initialBarrel: this.barrel,
    });
    this.benchSprings = new ViewmodelSpringRig(this.marker);

    // --- 1. Build 3-Point Studio Turntable Scene ---
    this.turntableScene.background = new THREE.Color(0x0b0f17);

    const hemi = new THREE.HemisphereLight(0xd8e8ff, 0x1a2030, 0.85);
    this.turntableScene.add(hemi);

    // Warm 3/4 key light
    const keyLight = new THREE.DirectionalLight(0xfff4e4, 2.35);
    keyLight.position.set(1.8, 2.4, 2.1);
    this.turntableScene.add(keyLight);

    // Crisp cool rim edge light (highlights CNC bevels, chrome guide rods & Stingray smoked shell!)
    const rimLight = new THREE.DirectionalLight(0x88ccff, 1.55);
    rimLight.position.set(-2.2, 1.5, -1.9);
    this.turntableScene.add(rimLight);

    // Subtle underside fill so bottomline ASA, braided macroline & vertical reg stay legible
    const underFill = new THREE.DirectionalLight(0x9fb8d8, 0.55);
    underFill.position.set(0.4, -1.6, 0.9);
    this.turntableScene.add(underFill);

    // Brushed carbon-slate studio pedestal + subtle anodized accent ring
    this.turntableRoot.name = 'armory_turntable_root';
    this.turntableScene.add(this.turntableRoot);

    const plinthGeom = new THREE.CylinderGeometry(0.36, 0.39, 0.032, 40);
    const plinthMat = new THREE.MeshStandardMaterial({
      color: 0x151a24,
      metalness: 0.58,
      roughness: 0.34,
    });
    const plinth = new THREE.Mesh(plinthGeom, plinthMat);
    plinth.position.set(0, -0.22, 0);
    this.turntableRoot.add(plinth);
    this.ownedGeoms.push(plinthGeom);
    this.ownedMats.push(plinthMat);

    const ringGeom = new THREE.TorusGeometry(0.365, 0.0045, 10, 48);
    this.pedestalRingMat = new THREE.MeshStandardMaterial({
      color: TEAM_HEX[this.teamColor] ?? TEAM_HEX.blue,
      emissive: new THREE.Color(TEAM_HEX[this.teamColor] ?? TEAM_HEX.blue),
      emissiveIntensity: 0.55,
      metalness: 0.65,
      roughness: 0.25,
    });
    const ring = new THREE.Mesh(ringGeom, this.pedestalRingMat);
    ring.rotation.x = Math.PI / 2;
    ring.position.set(0, -0.203, 0);
    this.turntableRoot.add(ring);
    this.ownedGeoms.push(ringGeom);
    this.ownedMats.push(this.pedestalRingMat);

    // Marker pivot centered cleanly above the pedestal (offset so mid-receiver sits on rotation axis)
    this.markerPivot.name = 'armory_marker_pivot';
    this.markerPivot.position.set(0, 0.02, 0.18);
    this.turntableRoot.add(this.markerPivot);

    this.liveHopper = new LiveHopperAssembly(this.teamColor);
    this.markerPivot.add(this.liveHopper.root);

    const flashGeom = new THREE.SphereGeometry(0.044, 8, 6);
    this.turntableFlashMat = new THREE.MeshBasicMaterial({
      color: 0xeaf8ff,
      transparent: true,
      opacity: 0,
      depthWrite: false,
    });
    this.turntableFlashMesh = new THREE.Mesh(flashGeom, this.turntableFlashMat);
    this.turntableFlashMesh.visible = false;
    this.markerPivot.add(this.turntableFlashMesh);
    this.ownedGeoms.push(flashGeom);
    this.ownedMats.push(this.turntableFlashMat);

    // --- 2. Build Dedicated 1P Combat View Scene (with sculpted 4-team gloves!) ---
    this.fpScene.background = new THREE.Color(0x0d121c);
    this.fpScene.add(this.fpCamera);
    this.fpScene.add(new THREE.HemisphereLight(0xdcebff, 0x1e2636, 0.92));
    const fpKey = new THREE.DirectionalLight(0xfff4e6, 2.0);
    fpKey.position.set(1.5, 2.2, 1.4);
    this.fpScene.add(fpKey);
    const fpRim = new THREE.DirectionalLight(0x98d2ff, 1.15);
    fpRim.position.set(-1.6, 1.1, -1.4);
    this.fpScene.add(fpRim);

    this.fpRig = createFirstPersonMarkerRig(this.teamColor, {
      finish: this.finish,
      visualStyle: this.visualStyle,
      showGloves: true,
    });
    this.fpCamera.add(this.fpRig.root);

    this.syncActiveMarker();
    this.updateCameraTransform();
  }

  private getOrBuildTurntableHero(marker: MarkerId): HeroMarkerAssembly {
    let hero = this.heroSlots[marker];
    if (!hero) {
      hero = buildHeroMarkerAssembly(marker, this.palette, this.barrel);
      hero.root.visible = false;
      this.markerPivot.add(hero.root);
      this.heroSlots[marker] = hero;
    }
    return hero;
  }

  private syncActiveMarker(): void {
    const hero = this.getOrBuildTurntableHero(this.marker);
    hero.setBarrel(this.barrel);
    this.activeHero = hero;

    for (const id of HERO_MARKER_IDS) {
      const h = this.heroSlots[id];
      if (h) h.root.visible = id === this.marker;
    }

    this.palette.applyMarkerFactoryColors(this.marker);
    this.palette.setBarrel(this.barrel);
    this.palette.setFinish(this.finish);
    this.palette.setTeamColor(this.teamColor);
    this.benchSprings.setMarker(this.marker);

    // Sync turntable live hopper & muzzle flash
    this.liveHopper.setMarker(this.marker);
    this.liveHopper.setTeamColor(this.teamColor);
    const finishMeta = ANODIZED_FINISH_LIST.find((f) => f.id === this.finish);
    this.liveHopper.setAccentColor(
      this.finish === 'team_kit'
        ? (TEAM_HEX[this.teamColor] ?? 0xd4a93a)
        : this.finish === 'factory_classic'
          ? MARKER_PROFILES[this.marker].accentColor
          : (finishMeta?.accentHex ?? MARKER_PROFILES[this.marker].accentColor),
    );
    if (hero.hopperAnchor) {
      this.liveHopper.root.visible = true;
      this.liveHopper.root.position.copy(hero.hopperAnchor.position);
    } else {
      this.liveHopper.root.visible = false;
    }
    this.turntableFlashMesh.position.copy(hero.muzzleTipLocal);

    // Sync pedestal accent ring to team/finish glow
    const ringHex =
      this.finish === 'er33t_gold'
        ? 0xe3b43c
        : this.finish === 'acid_splash'
          ? 0x7dff38
          : (TEAM_HEX[this.teamColor] ?? TEAM_HEX.blue);
    this.pedestalRingMat.color.setHex(ringHex);
    this.pedestalRingMat.emissive.setHex(ringHex);

    // Sync 1P Combat View rig identically
    this.fpRig.setTeamColor?.(this.teamColor);
    this.fpRig.setVisualStyle?.(this.visualStyle);
    this.fpRig.setMarker(this.marker, this.barrel);
    this.fpRig.setFinish?.(this.finish);

    this.hopperMax = this.marker === 'pgp' ? 15 : 200;
    this.ammo = Math.min(this.hopperMax, Math.max(Math.round(this.hopperMax * 0.75), this.ammo));
    this.fpRig.setAmmoRatio?.(this.ammo / this.hopperMax);
  }

  private updateCameraTransform(): void {
    const r = this.zoomDist;
    const cp = Math.cos(this.orbitPitch);
    const sp = Math.sin(this.orbitPitch);
    const cy = Math.cos(this.orbitYaw);
    const sy = Math.sin(this.orbitYaw);

    this.turntableCamera.position.set(
      this.tmpTarget.x + r * cp * sy,
      this.tmpTarget.y + r * sp + 0.04,
      this.tmpTarget.z + r * cp * cy,
    );
    this.turntableCamera.lookAt(this.tmpTarget);
  }

  private emitState(notifyLoadout = false): void {
    const st = this.getState();
    for (const cb of this.listeners) cb(st);
    if (notifyLoadout) {
      this.options.onLoadoutChange?.(st);
    }
    this.syncUi();
  }

  open(
    initial?: Partial<
      Pick<ArmoryBenchState, 'marker' | 'barrel' | 'finish' | 'teamColor' | 'visualStyle' | 'viewMode'>
    >,
  ): void {
    if (this.disposed) return;
    if (initial) {
      if (initial.marker) this.marker = initial.marker;
      if (initial.barrel) this.barrel = initial.barrel;
      if (initial.finish) this.finish = initial.finish;
      if (initial.teamColor) this.teamColor = initial.teamColor;
      if (initial.visualStyle) this.visualStyle = initial.visualStyle;
      if (initial.viewMode) this.viewMode = initial.viewMode;
      this.syncActiveMarker();
    }
    this.openFlag = true;
    if (typeof document !== 'undefined') {
      document.body?.classList.add('dp3-armory-open');
      this.mountUi();
      if (this.uiRoot) this.uiRoot.classList.remove('hidden');
      this.bindGlobalListeners();
    }
    this.emitState(false);
  }

  close(): void {
    if (!this.openFlag) return;
    this.openFlag = false;
    this.dragging = false;
    if (typeof document !== 'undefined') {
      document.body?.classList.remove('dp3-armory-open');
    }
    if (this.uiRoot) this.uiRoot.classList.add('hidden');
    this.unbindGlobalListeners();
    this.emitState(false);
    this.options.onClose?.();
  }

  toggle(): boolean {
    if (this.openFlag) this.close();
    else this.open();
    return this.openFlag;
  }

  isOpen(): boolean {
    return this.openFlag;
  }

  setMarker(marker: MarkerId): void {
    if (marker === this.marker) return;
    this.marker = marker;
    this.ammo = marker === 'pgp' ? 15 : 160;
    this.syncActiveMarker();
    this.benchSprings.triggerEquip();
    this.emitState(true);
  }

  setBarrel(barrel: BarrelId): void {
    if (barrel === this.barrel) return;
    this.barrel = barrel;
    this.syncActiveMarker();
    this.emitState(true);
  }

  setFinish(finish: AnodizedFinishId): void {
    if (finish === this.finish) return;
    this.finish = finish;
    this.syncActiveMarker();
    this.emitState(true);
  }

  setTeamColor(color: TeamColor): void {
    if (color === this.teamColor) return;
    this.teamColor = color;
    this.syncActiveMarker();
    this.emitState(true);
  }

  setVisualStyle(style: FirstPersonVisualStyle): void {
    const next: FirstPersonVisualStyle = style === 'classic_md3' ? 'classic_md3' : 'hero_sota';
    if (next === this.visualStyle) return;
    this.visualStyle = next;
    this.fpRig.setVisualStyle?.(next);
    // Automatically show 1P view when previewing 1999 MD3 viewmodels so user immediately sees the retro mesh!
    if (next === 'classic_md3' && this.viewMode === 'turntable') {
      this.viewMode = 'first_person';
    }
    this.emitState(true);
  }

  setViewMode(mode: ArmoryViewMode): void {
    if (mode === this.viewMode) return;
    this.viewMode = mode;
    this.emitState(false);
  }

  toggleViewMode(): ArmoryViewMode {
    this.setViewMode(this.viewMode === 'turntable' ? 'first_person' : 'turntable');
    return this.viewMode;
  }

  setAutoSpin(enabled: boolean): void {
    this.autoSpin = Boolean(enabled);
    this.emitState(false);
  }

  orbitBy(deltaYaw: number, deltaPitch: number): void {
    if (Number.isFinite(deltaYaw)) this.targetOrbitYaw += deltaYaw;
    if (Number.isFinite(deltaPitch)) {
      this.targetOrbitPitch = clamp(this.targetOrbitPitch + deltaPitch, MIN_ORBIT_PITCH, MAX_ORBIT_PITCH);
    }
    this.updateCameraTransform();
  }

  zoomBy(delta: number): void {
    if (!Number.isFinite(delta)) return;
    this.targetZoomDist = clamp(this.targetZoomDist + delta, MIN_ZOOM_DIST, MAX_ZOOM_DIST);
  }

  resetCamera(): void {
    this.targetOrbitYaw = DEFAULT_ORBIT_YAW;
    this.targetOrbitPitch = DEFAULT_ORBIT_PITCH;
    this.targetZoomDist = DEFAULT_ZOOM_DIST;
    this.orbitYaw = DEFAULT_ORBIT_YAW;
    this.orbitPitch = DEFAULT_ORBIT_PITCH;
    this.zoomDist = DEFAULT_ZOOM_DIST;
    this.updateCameraTransform();
  }

  triggerFire(): void {
    const prof = MARKER_PROFILES[this.marker];
    this.benchSprings.triggerShot(1.0);
    this.fpRig.triggerRecoil(prof.recoilKick);
    this.flashTimer = 0.048;
    this.pendingHopperRecoil = Math.min(2.5, this.pendingHopperRecoil + 1.15);
    this.ammo = this.ammo > 1 ? this.ammo - 1 : this.hopperMax;
    this.fpRig.setAmmoRatio?.(this.ammo / this.hopperMax);
    this.options.onBenchAction?.('fire');
    this.emitState(false);
  }

  triggerPump(): void {
    this.benchSprings.triggerPump();
    this.fpRig.triggerPump?.();
    this.options.onBenchAction?.('pump');
  }

  triggerInspect(): void {
    this.benchSprings.triggerInspect();
    this.fpRig.triggerInspect?.();
    this.options.onBenchAction?.('inspect');
  }

  triggerCo2Swap(): void {
    this.benchSprings.triggerCo2Swap(950);
    this.fpRig.triggerCo2Swap?.('12oz', 950);
    this.options.onBenchAction?.('co2_swap');
  }

  triggerPaintSplash(color?: TeamColor): void {
    const splashColor =
      color ?? ARMORY_TEAM_COLORS[this.splashCycleIdx++ % ARMORY_TEAM_COLORS.length];
    this.palette.addPaintSplash(splashColor, 0.72);
    this.fpRig.addPaintSplash?.(splashColor, 0.72);
    this.options.onBenchAction?.('paint_splash');
    this.emitState(false);
  }

  clearPaintSplash(): void {
    this.palette.clearPaintSplash();
    this.fpRig.clearPaintSplash?.();
    this.emitState(false);
  }

  update(dt: number): void {
    if (this.disposed) return;
    const clampedDt = Number.isFinite(dt) ? clamp(dt, 0, 0.05) : 0;
    if (clampedDt <= 0) return;

    this.palette.update(clampedDt);

    // Smooth camera orbit & zoom damping + optional studio turntable auto-spin
    if (this.viewMode === 'turntable') {
      if (this.autoSpin && !this.dragging) {
        this.targetOrbitYaw += clampedDt * 0.34;
      }
      const alpha = 1 - Math.exp(-clampedDt * 12.0);
      this.orbitYaw += (this.targetOrbitYaw - this.orbitYaw) * alpha;
      this.orbitPitch += (this.targetOrbitPitch - this.orbitPitch) * alpha;
      this.zoomDist += (this.targetZoomDist - this.zoomDist) * alpha;
      this.updateCameraTransform();
    }

    // Advance studio turntable springs & mechanics
    const sp = this.benchSprings.update(clampedDt, { speed2d: 0, onGround: true, ducked: false });
    this.markerPivot.position.set(
      sp.pos[0] * 0.45,
      0.02 + sp.pos[1] * 0.45,
      0.18 + sp.pos[2] * 0.65,
    );
    this.markerPivot.rotation.set(
      sp.rot[0] * 0.55,
      sp.rot[1] * 0.85,
      sp.rot[2] * 0.55,
    );

    if (this.activeHero) {
      this.mechanicsScratch.boltCycle = sp.boltCycle;
      this.mechanicsScratch.pumpPull = sp.pumpPull;
      this.mechanicsScratch.triggerPull = sp.triggerPull;
      this.mechanicsScratch.co2Twist = sp.co2Twist;
      this.mechanicsScratch.ammoRatio = this.hopperMax > 0 ? this.ammo / this.hopperMax : 1;
      this.activeHero.animateMechanics(this.mechanicsScratch);
    }

    if (this.flashTimer > 0) {
      this.flashTimer -= clampedDt;
      const t = Math.max(0, this.flashTimer / 0.048);
      this.turntableFlashMesh.visible = t > 0.001;
      this.turntableFlashMat.opacity = t * 0.52;
      this.turntableFlashMesh.scale.setScalar(0.85 + (1 - t) * 1.5);
    } else if (this.turntableFlashMesh.visible) {
      this.turntableFlashMesh.visible = false;
      this.turntableFlashMat.opacity = 0;
    }

    const hopRec = this.pendingHopperRecoil;
    this.pendingHopperRecoil = 0;
    this.liveHopper.update(clampedDt, this.ammo, this.hopperMax, 0, 0, hopRec, this.teamColor);

    // Advance live 1P Combat View rig seamlessly
    this.fpRig.updateHopper?.(clampedDt, this.ammo, this.hopperMax, 0, 0, hopRec, this.teamColor);
    this.fpRig.update(clampedDt, 0, true, false);
  }

  /**
   * Renders the active Armory view (`turntable` or `first_person`) cleanly through any passed
   * `WebGPURenderer` (called by `engine.setArmoryRenderOverride(...)`).
   */
  render(renderer: WebGPURenderer, viewportW?: number, viewportH?: number): void {
    if (this.disposed || !this.openFlag) return;

    const w =
      viewportW && viewportW > 0
        ? viewportW
        : typeof window !== 'undefined' && window.innerWidth > 0
          ? window.innerWidth
          : 1280;
    const h =
      viewportH && viewportH > 0
        ? viewportH
        : typeof window !== 'undefined' && window.innerHeight > 0
          ? window.innerHeight
          : 720;
    const aspect = w / h;

    if (!this.triedStudioEnv) {
      this.triedStudioEnv = true;
      this.studioEnvTex = buildStudioPmremEnvironment(renderer);
      if (this.studioEnvTex) {
        this.turntableScene.environment = this.studioEnvTex;
        this.turntableScene.environmentIntensity = 1.15;
        this.fpScene.environment = this.studioEnvTex;
        this.fpScene.environmentIntensity = 1.05;
      }
    }

    if (this.viewMode === 'first_person') {
      if (Math.abs(this.fpCamera.aspect - aspect) > 1e-3) {
        this.fpCamera.aspect = aspect;
        this.fpCamera.updateProjectionMatrix();
      }
      renderer.render(this.fpScene, this.fpCamera);
    } else {
      if (Math.abs(this.turntableCamera.aspect - aspect) > 1e-3) {
        this.turntableCamera.aspect = aspect;
        this.turntableCamera.updateProjectionMatrix();
      }
      renderer.render(this.turntableScene, this.turntableCamera);
    }
  }

  getState(): ArmoryBenchState {
    const heroStats = this.activeHero?.getStats();
    const paint = this.palette.getPaintState();
    return {
      open: this.openFlag,
      marker: this.marker,
      barrel: this.barrel,
      finish: this.finish,
      teamColor: this.teamColor,
      visualStyle: this.visualStyle,
      viewMode: this.viewMode,
      autoSpin: this.autoSpin,
      orbitYaw: this.orbitYaw,
      orbitPitch: this.orbitPitch,
      zoomDist: this.zoomDist,
      ammo: this.ammo,
      hopperMax: this.hopperMax,
      paintAmount: paint.amount,
      paintCure: paint.cure,
      visibleDrawCalls: heroStats?.visibleMeshCount ?? 0,
      visibleTriangles: heroStats?.visibleTriangleCount ?? 0,
    };
  }

  onStateChange(cb: ArmoryBenchListener): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  // =========================================================================
  // STUDIO GUN BENCH OVERLAY (ZERO backdrop-filter, ZERO IDLE DOM MUTATIONS!)
  // =========================================================================

  mountUi(host?: HTMLElement | null): HTMLElement | null {
    if (this.disposed || typeof document === 'undefined') return null;
    if (this.uiRoot) return this.uiRoot;

    const dedicated = host ?? this.options.getMountRoot?.() ?? document.getElementById('armory-bench-root');
    let root: HTMLElement;
    if (dedicated) {
      root = dedicated;
      root.textContent = '';
      root.classList.add('armory-bench-root');
      this.ownCreatedRoot = false;
    } else {
      root = document.createElement('div');
      root.className = 'armory-bench-root hidden';
      document.body.appendChild(root);
      this.ownCreatedRoot = true;
    }

    // 1. Top Studio Header Bar
    const topbar = document.createElement('div');
    topbar.className = 'armory-topbar';

    const titleGroup = document.createElement('div');
    titleGroup.className = 'armory-title-group';
    const kicker = document.createElement('div');
    kicker.className = 'armory-kicker';
    kicker.textContent = 'DP3-WEB HERO ARMORY · WEBGPU GUN BENCH';

    const titleHeading = document.createElement('h2');
    titleHeading.className = 'armory-marker-title';
    const titleSpan = document.createElement('span');
    titleSpan.textContent = MARKER_PROFILES[this.marker].name.toUpperCase();
    const eraPill = document.createElement('span');
    eraPill.className = 'armory-era-pill';
    eraPill.textContent = MARKER_LORE[this.marker].era;
    titleHeading.append(titleSpan, eraPill);
    this.uiTitleTextEl = titleSpan;
    this.uiEraPillEl = eraPill;

    const subtitle = document.createElement('div');
    subtitle.className = 'armory-marker-subtitle';
    this.uiSubtitleEl = subtitle;

    titleGroup.append(kicker, titleHeading, subtitle);

    const topActions = document.createElement('div');
    topActions.className = 'armory-topbar-actions';
    topActions.append(
      this.makeBtn('view', '1P COMBAT VIEW', 'armory-action-btn', () => this.toggleViewMode()),
      this.makeBtn('spin', 'AUTO-SPIN', 'armory-action-btn', () => this.setAutoSpin(!this.autoSpin)),
      this.makeBtn('style', 'HERO SOTA CAD', 'armory-action-btn', () =>
        this.setVisualStyle(this.visualStyle === 'hero_sota' ? 'classic_md3' : 'hero_sota'),
      ),
    );
    if (this.options.onDeploy) {
      topActions.appendChild(
        this.makeBtn('deploy', 'DEPLOY', 'armory-deploy-btn', () => {
          const st = this.getState();
          this.options.onDeploy?.(st);
        }),
      );
    }
    topActions.appendChild(this.makeBtn('close', 'CLOSE [ESC]', 'armory-close-btn', () => this.close()));
    topbar.append(titleGroup, topActions);

    // Floating Stage Orbit Hint
    const stageHint = document.createElement('div');
    stageHint.className = 'armory-stage-hint';
    stageHint.textContent = 'DRAG 360° TO ORBIT · SCROLL TO ZOOM · [SPACE] FIRE · [F] INSPECT · [ESC] BACK';
    this.uiStageHintEl = stageHint;

    // 2. Right Floating Ballistics & Heritage Spec Card
    const mid = document.createElement('div');
    mid.className = 'armory-mid-row';
    const spec = document.createElement('div');
    spec.className = 'armory-spec-panel';
    mid.appendChild(spec);
    this.uiSpecEl = spec;

    // 3. Bottom Gunsmith Customization Dock
    const dock = document.createElement('div');
    dock.className = 'armory-dock';

    // Row 1: All 8 iconic DP2 markers
    const markerRow = document.createElement('div');
    markerRow.className = 'armory-dock-row';
    const markerStrip = document.createElement('div');
    markerStrip.className = 'armory-marker-strip';
    for (const id of HERO_MARKER_IDS) {
      markerStrip.appendChild(
        this.makeBtn(`marker:${id}`, MARKER_PROFILES[id].name.toUpperCase(), 'armory-marker-chip', () =>
          this.setMarker(id),
        ),
      );
    }
    markerRow.appendChild(markerStrip);

    // Row 2: 4 Barrels + 4 Team Kit Swatches
    const hwRow = document.createElement('div');
    hwRow.className = 'armory-dock-row';
    const barrelStrip = document.createElement('div');
    barrelStrip.className = 'armory-marker-strip';
    for (const id of HERO_BARREL_IDS) {
      barrelStrip.appendChild(
        this.makeBtn(`barrel:${id}`, `${BARREL_LABELS[id].toUpperCase()} BARREL`, 'armory-chip', () =>
          this.setBarrel(id),
        ),
      );
    }
    const teamStrip = document.createElement('div');
    teamStrip.className = 'armory-swatch-strip';
    for (const col of ARMORY_TEAM_COLORS) {
      teamStrip.appendChild(
        this.makeBtn(`team:${col}`, col.toUpperCase(), 'armory-swatch', () => this.setTeamColor(col), TEAM_HEX[col]),
      );
    }
    hwRow.append(barrelStrip, teamStrip);

    // Row 3: 6 Zero-Recompile Anodized Finishes
    const finishRow = document.createElement('div');
    finishRow.className = 'armory-dock-row';
    const finishStrip = document.createElement('div');
    finishStrip.className = 'armory-swatch-strip';
    for (const f of ANODIZED_FINISH_LIST) {
      finishStrip.appendChild(
        this.makeBtn(`finish:${f.id}`, f.label.toUpperCase(), 'armory-swatch', () => this.setFinish(f.id), f.swatchHex),
      );
    }
    finishRow.appendChild(finishStrip);

    // Row 4: Live Mechanical & Paint Actions
    const actionRow = document.createElement('div');
    actionRow.className = 'armory-dock-row';
    const actionBar = document.createElement('div');
    actionBar.className = 'armory-action-bar';
    actionBar.append(
      this.makeBtn('act:fire', 'FIRE [SPACE]', 'armory-action-btn primary', () => this.triggerFire()),
      this.makeBtn('act:pump', 'PUMP', 'armory-action-btn', () => this.triggerPump()),
      this.makeBtn('act:inspect', 'INSPECT [F]', 'armory-action-btn', () => this.triggerInspect()),
      this.makeBtn('act:co2', 'CO2 SWAP', 'armory-action-btn', () => this.triggerCo2Swap()),
      this.makeBtn('act:splash', 'PAINT SPLASH', 'armory-action-btn', () => this.triggerPaintSplash()),
      this.makeBtn('act:clear', 'CLEAN PAINT', 'armory-action-btn', () => this.clearPaintSplash()),
      this.makeBtn('act:reset', 'RESET CAM', 'armory-action-btn', () => this.resetCamera()),
    );
    actionRow.appendChild(actionBar);

    dock.append(markerRow, hwRow, finishRow, actionRow);
    root.append(topbar, stageHint, mid, dock);

    this.uiRoot = root;
    this.syncUi();
    return root;
  }

  private makeBtn(
    key: string,
    text: string,
    className: string,
    onClick: () => void,
    swatchHex?: number,
  ): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = className;
    if (swatchHex !== undefined) {
      const sw = document.createElement('span');
      sw.className = 'armory-swatch-dot';
      sw.style.background = hexToCss(swatchHex);
      btn.appendChild(sw);
    }
    const span = document.createElement('span');
    span.textContent = text;
    btn.appendChild(span);
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      onClick();
    });
    this.uiButtons.set(key, btn);
    return btn;
  }

  private appendStatRow(parent: HTMLElement, label: string, valText: string, pct: number): void {
    const row = document.createElement('div');
    row.className = 'armory-stat-row';

    const head = document.createElement('div');
    head.className = 'armory-stat-head';
    const lbl = document.createElement('span');
    lbl.className = 'armory-stat-label';
    lbl.textContent = label;
    const val = document.createElement('span');
    val.className = 'armory-stat-val';
    val.textContent = valText;
    head.append(lbl, val);

    const track = document.createElement('div');
    track.className = 'armory-stat-track';
    const fill = document.createElement('div');
    fill.className = 'armory-stat-fill';
    fill.style.width = `${Math.round(clamp(pct, 6, 100))}%`;
    track.appendChild(fill);

    row.append(head, track);
    parent.appendChild(row);
  }

  private syncUi(): void {
    if (!this.uiRoot) return;
    const st = this.getState();
    const mp = MARKER_PROFILES[st.marker];
    const bp = BARREL_PROFILES[st.barrel];
    const fm = ANODIZED_FINISH_LIST.find((f) => f.id === st.finish);
    const lore = MARKER_LORE[st.marker];

    if (this.uiTitleTextEl) {
      this.uiTitleTextEl.textContent = mp.name.toUpperCase();
    }
    if (this.uiEraPillEl) {
      this.uiEraPillEl.textContent = st.visualStyle === 'classic_md3' ? '1999 CLASSIC MD3' : lore.era;
    }
    if (this.uiSubtitleEl) {
      this.uiSubtitleEl.textContent = `${fm?.label ?? st.finish} · ${BARREL_LABELS[st.barrel]} Barrel · ${st.teamColor.toUpperCase()} Kit`;
    }
    if (this.uiStageHintEl) {
      this.uiStageHintEl.textContent =
        st.viewMode === 'first_person'
          ? 'MOVE MOUSE FOR SPRING SWAY · [SPACE] FIRE · [F] INSPECT · [ESC] BACK'
          : 'DRAG 360° TO ORBIT · SCROLL TO ZOOM · [SPACE] FIRE · [F] INSPECT · [ESC] BACK';
    }

    for (const id of HERO_MARKER_IDS) {
      this.uiButtons.get(`marker:${id}`)?.classList.toggle('active', id === st.marker);
    }
    for (const id of HERO_BARREL_IDS) {
      this.uiButtons.get(`barrel:${id}`)?.classList.toggle('active', id === st.barrel);
    }
    for (const col of ARMORY_TEAM_COLORS) {
      this.uiButtons.get(`team:${col}`)?.classList.toggle('active', col === st.teamColor);
    }
    for (const f of ANODIZED_FINISH_LIST) {
      this.uiButtons.get(`finish:${f.id}`)?.classList.toggle('active', f.id === st.finish);
    }

    const viewBtn = this.uiButtons.get('view');
    if (viewBtn) {
      const span = viewBtn.lastElementChild;
      if (span) span.textContent = st.viewMode === 'turntable' ? '1P COMBAT VIEW' : 'TURNTABLE 360°';
      viewBtn.classList.toggle('active', st.viewMode === 'first_person');
    }
    const spinBtn = this.uiButtons.get('spin');
    if (spinBtn) spinBtn.classList.toggle('active', st.autoSpin);

    const styleBtn = this.uiButtons.get('style');
    if (styleBtn) {
      const span = styleBtn.lastElementChild;
      if (span) span.textContent = st.visualStyle === 'hero_sota' ? 'HERO SOTA CAD' : '1999 CLASSIC MD3';
      styleBtn.classList.toggle('active', st.visualStyle === 'classic_md3');
    }

    if (this.uiSpecEl) {
      this.uiSpecEl.textContent = '';
      const velQ2 = Math.round(mp.baseSpeed * bp.speedMult);
      const bps = 1000 / Math.max(1, mp.fireIntervalMs);
      const spreadEff = mp.spreadRad * bp.spreadMult;
      const accPct = clamp((1 - spreadEff / 0.032) * 100, 18, 98);
      const ammoPct = st.hopperMax > 0 ? (st.ammo / st.hopperMax) * 100 : 100;

      this.appendStatRow(this.uiSpecEl, 'VELOCITY', `${velQ2} u/s (${Math.round(bp.speedMult * 100)}%)`, (velQ2 / 1400) * 100);
      this.appendStatRow(this.uiSpecEl, 'FIRE RATE', `${bps.toFixed(1)} bps`, (bps / 12) * 100);
      this.appendStatRow(this.uiSpecEl, 'ACCURACY', `${Math.round(accPct)}%`, accPct);
      this.appendStatRow(
        this.uiSpecEl,
        st.marker === 'pgp' ? 'TOP TUBE' : 'LIVE HOPPER',
        `${st.ammo} / ${st.hopperMax}`,
        ammoPct,
      );

      const notes = document.createElement('div');
      notes.className = 'armory-notes';
      notes.textContent = `${lore.note} (${st.visibleDrawCalls} draw calls · ${st.visibleTriangles.toLocaleString()} tris)`;
      this.uiSpecEl.appendChild(notes);
    }
  }

  private bindGlobalListeners(): void {
    if (typeof window === 'undefined' || this.boundKeyDown) return;

    this.boundKeyDown = (e: KeyboardEvent) => {
      if (!this.openFlag) return;
      if (e.code === 'Escape' || e.key === 'Escape') {
        e.preventDefault();
        this.close();
      } else if (e.code === 'KeyF' && !e.repeat) {
        e.preventDefault();
        this.triggerInspect();
      } else if (e.code === 'Space' && !e.repeat) {
        e.preventDefault();
        this.triggerFire();
      }
    };
    window.addEventListener('keydown', this.boundKeyDown);

    const host = document.body;
    this.pointerHost = host;
    this.boundPointerDown = (e: PointerEvent) => {
      if (!this.openFlag || e.button !== 0) return;
      const target = e.target as HTMLElement | null;
      if (target && target.closest('button, select, input, .armory-dock, .armory-topbar, .armory-spec-panel')) {
        return;
      }
      this.dragging = true;
      this.lastPointerX = e.clientX;
      this.lastPointerY = e.clientY;
    };
    this.boundPointerMove = (e: PointerEvent) => {
      if (!this.openFlag) return;
      const dx = e.clientX - this.lastPointerX;
      const dy = e.clientY - this.lastPointerY;
      this.lastPointerX = e.clientX;
      this.lastPointerY = e.clientY;
      if (this.viewMode === 'turntable' && this.dragging) {
        this.orbitBy(-dx * 0.0085, dy * 0.0065);
      } else if (this.viewMode === 'first_person') {
        this.fpRig.pushLookDelta?.(dx * 0.45, dy * 0.45);
      }
    };
    this.boundPointerUp = () => {
      this.dragging = false;
    };
    this.boundWheel = (e: WheelEvent) => {
      if (!this.openFlag || this.viewMode !== 'turntable') return;
      this.zoomBy(Math.sign(e.deltaY) * 0.055);
    };

    host.addEventListener('pointerdown', this.boundPointerDown);
    window.addEventListener('pointermove', this.boundPointerMove);
    window.addEventListener('pointerup', this.boundPointerUp);
    window.addEventListener('wheel', this.boundWheel, { passive: true });
  }

  private unbindGlobalListeners(): void {
    if (typeof window === 'undefined') return;
    if (this.boundKeyDown) {
      window.removeEventListener('keydown', this.boundKeyDown);
      this.boundKeyDown = null;
    }
    if (this.pointerHost && this.boundPointerDown) {
      this.pointerHost.removeEventListener('pointerdown', this.boundPointerDown);
      this.boundPointerDown = null;
    }
    if (this.boundPointerMove) {
      window.removeEventListener('pointermove', this.boundPointerMove);
      this.boundPointerMove = null;
    }
    if (this.boundPointerUp) {
      window.removeEventListener('pointerup', this.boundPointerUp);
      this.boundPointerUp = null;
    }
    if (this.boundWheel) {
      window.removeEventListener('wheel', this.boundWheel);
      this.boundWheel = null;
    }
    this.pointerHost = null;
  }

  unmountUi(): void {
    this.unbindGlobalListeners();
    if (this.uiRoot) {
      if (this.ownCreatedRoot && this.uiRoot.parentNode) {
        this.uiRoot.parentNode.removeChild(this.uiRoot);
      } else {
        this.uiRoot.textContent = '';
        this.uiRoot.classList.add('hidden');
      }
    }
    this.uiRoot = null;
    this.uiTitleTextEl = null;
    this.uiEraPillEl = null;
    this.uiSubtitleEl = null;
    this.uiSpecEl = null;
    this.uiStageHintEl = null;
    this.uiButtons.clear();
  }

  dispose(): void {
    if (this.disposed) return;
    this.close();
    this.unmountUi();
    this.disposed = true;
    this.listeners.clear();

    for (const id of HERO_MARKER_IDS) {
      this.heroSlots[id]?.dispose();
      delete this.heroSlots[id];
    }
    this.liveHopper.dispose();
    this.fpRig.dispose?.();
    this.palette.dispose();
    if (this.studioEnvTex) {
      this.studioEnvTex.dispose();
      this.studioEnvTex = null;
    }
    for (let i = 0; i < this.ownedGeoms.length; i++) this.ownedGeoms[i].dispose();
    for (let i = 0; i < this.ownedMats.length; i++) this.ownedMats[i].dispose();
    this.ownedGeoms.length = 0;
    this.ownedMats.length = 0;
  }
}
