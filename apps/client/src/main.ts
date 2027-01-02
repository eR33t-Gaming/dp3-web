import * as THREE from 'three/webgpu';
import {
  BspCollider,
  BspMapData,
  BspMaterialDef,
  CONTENTS_WATER,
  MASK_SHOT,
  TeamColor,
  Vec3,
  buildBuiltinSpeedballMap,
  createTraceResult,
  parseBsp,
  parseMatFile,
} from '@dp3/bsp';
import {
  BarrelId,
  DEFAULT_ROOM_SETTINGS,
  DUCK_EYE_Z,
  DropItemKind,
  EliminatedPose,
  GameMode,
  HitZone,
  INSTAGIB_GRAVITY,
  LagCompMode,
  MARKER_PROFILES,
  MapCatalogEntry,
  MapVoteState,
  MarkerId,
  MatchWorld,
  PHYSICS_PRESETS,
  PUBLIC_CTF,
  PhysicsPresetId,
  PlatColliderBox,
  PlatSnapshot,
  PlayerInputPacket,
  PlayerSnapshot,
  PmoveState,
  ProjectileSnapshot,
  QUICK_SLOTS,
  RULESET_PRESETS,
  RoomSettings,
  RoomSummary,
  RulesetId,
  SIM_DT,
  STAND_EYE_Z,
  ScrimState,
  TeamId,
  WorldSnapshot,
  computePaintballBallistics,
  computePaintballLaunchVelocity,
  getTeamColor,
  getTeamScore,
  isGameMode,
  isPickupAvailable,
  normalizeRoomSettings,
  stepPaintballInPlace,
  stepPaintballInto,
  stepPmove,
  traceMarkerShotInto,
  type PaintballBallisticParams,
  type PaintballStepParams,
} from '@dp3/sim';
import { FootstepSurface, SoundEngine } from './audio/soundEngine.js';
import { MedalAnnouncer } from './audio/medalAnnouncer.js';
import { MedalBook } from './core/medalBook.js';
import { MedalCase } from './ui/medalCase.js';
import { TeamVoice } from './ui/teamVoice.js';
import {
  MapSoundscapeController,
  extractTargetSpeakersFromEntities,
} from './ambient/mapSoundscape.js';
import { Dp3NetClient } from './net/clientNet.js';
import { BuiltBspScene, buildBspSceneInstant, Q2_TO_M, q2ToThreeInto } from './render/bspMesh.js';
import { loadSharedAthleteAtlas } from './render/characterRig.js';
import { Dp3WebGpuEngine, type FlagBaseState, QualityPreset, clampEngineGamma } from './render/engine.js';
import { loadPlayerIqm } from './render/iqmLoader.js';
import { loadViewModelMaterials, loadViewModelMd3 } from './render/md3Loader.js';
import {
  FirstPersonMarkerRig,
  FirstPersonVisualStyle,
  ReactiveFlagMaterialHandle,
  ThirdPersonPlayerRig,
  ThirdPersonPoseExtra,
  createFirstPersonMarkerRig,
  createThirdPersonPlayerRig,
  createWorldFlagMesh,
  normalizeHandMode,
} from './render/models.js';
import {
  ANODIZED_FINISH_LIST,
  type AnodizedFinishId,
} from './render/armory/gunsmithMaterials.js';
import type { ArmoryBenchController } from './render/armory/armoryBench.js';
import { PaintVfxSystem, TEAM_HEX } from './render/paintVfx.js';
import { PballAssetLoader } from './render/textures.js';
import {
  DEFAULT_Q2_M_PITCH,
  attachDp2Console,
  computeVerticalPitchDelta,
  keyboardCodeToQ2Key,
  mouseButtonToQ2Key,
  type ConsoleDropGearKind,
  type ConsoleTeamChoice,
  type Dp2ConsoleBridge,
  type Dp2ConsoleHandle,
} from './console/index.js';
import { formatKeyLabel } from './console/keybindStore.js';
import type { PracticeHudController } from './practice/practiceHud.js';
import type { PracticeSessionController } from './practice/practiceMode.js';
import { DemoRecorder } from './replay/demoRecorder.js';
import type { DemoAudioBridge, DemoStudioHandle, ReplayPovMode } from './replay/index.js';
import { KillcamController, type KillcamFrameState } from './replay/killcamController.js';
import {
  ChatHudController,
  CombatFeedbackHudController,
  ControlsPanelController,
  Dp2HudWidgets,
  GamemodeHudController,
  LobbyMenuController,
  MapBrowserController,
  MobileViewerController,
  PlaytestHudController,
  ReconnectBannerController,
  ScoreboardHudController,
  ScrimPanelController,
  SpectatorBroadcastHudController,
  buildReplayShareUrl,
  buildScrimInviteUrl,
  formatDemoDisplayTitle,
  isWeaponVisualStyle,
  parsePlaytestQueryParam,
  parseReplayDeepLink,
  toJoinTeamTarget,
  type BroadcastCameraMode,
  type DemoCatalogEntry,
  type MobileViewerMode,
  type PlaytestMoveState,
  type ScoreboardInput,
  type TeamSwitchChoice,
} from './ui/index.js';
import { LobbyInvite, parseScrimDeepLinkIntent, publicLobbyPath, roomHistoryPath } from './ui/lobbyInvite.js';
import {
  PlayerInputState,
  createMoveAxesOutput,
  createTickLatchesOutput,
  normalizeHoldAction,
  type MoveAxesOutput,
  type TickLatchesOutput,
} from './core/inputState.js';
import { PickupDiffTracker, type PickupDiffEvent } from './core/pickupDiffTracker.js';
import { PointerLockGuard } from './core/pointerLockGuard.js';
import {
  UI_SENS_MAX,
  UI_SENS_MIN,
  generateDefaultCallsign,
  loadSettings,
  sanitizeCallsign,
  saveSettings,
  type UserSettings,
} from './core/settingsStore.js';
import type {
  ArenaLeaderboardController,
  ClientRecentMatchRecord,
  MatchHeatmapCardController,
} from './ui/matchHeatmapCard.js';
import {
  LoadingBarrierController,
  LoadingCurtainOverlay,
  trackPromiseListProgress,
  type LoadingCurtainMode,
} from './ui/loadingCurtain.js';
import type { LightmapAtlasLookup } from './visuals/bspDecalClipper.js';
import {
  CameraFeelMode,
  CameraJuiceController,
  CameraJuiceInput,
  CombatFeedbackController,
  applyCameraJuiceToCamera,
} from './visuals/cameraJuice.js';
import { CaptureStudio } from './visuals/captureStudio.js';
import {
  AdaptiveFrameTimeSparkline,
  DisplayHzDetector,
  LowFpsAdvisor,
  formatPerfChipText,
  formatPresetLabel,
  planFixedSubsteps,
} from './visuals/displayPacing.js';
import { DroppedGearVfxSystem } from './visuals/droppedGearVfx.js';
import { LobbyDirector } from './visuals/lobbyDirector.js';
import {
  DEFAULT_OBJECTIVE_HUD_MODE,
  ObjectiveHud,
  ObjectiveHudMode,
  normalizeObjectiveHudMode,
} from './visuals/objectiveHud.js';
import type { PracticeOverlayVfx } from './visuals/practiceVfx.js';
import {
  AdaptiveInterpClock,
  BotFollowEye,
  DEFAULT_REMOTE_INTERP_RING_CAP,
  createRemoteInterpBuffer,
  createRemoteInterpPose,
  pushRemoteInterpSample,
  resetRemoteInterpBuffer,
  sampleRemoteInterpInto,
  type RemoteInterpBuffer,
  type RemoteInterpPose,
} from './visuals/remoteInterp.js';
import { showLiveRemote, surrenderDeadline, syncKillcamVisibility, type RemoteLife } from './visuals/remoteVisibility.js';
import {
  AtmosphereController,
  isAtmospherePresetId,
  isWeatherModeId,
  type AtmospherePresetId,
  type WeatherModeId,
} from './visuals/atmospherePacks.js';
import { GamemodeVfxController } from './visuals/gamemodeVfx.js';
import { VisorOpticsOverlay } from './visuals/visorOptics.js';
import {
  DEFAULT_TEAM_PALETTE_MODE,
  isTeamPaletteMode,
  type TeamPaletteMode,
} from './visuals/teamPalette.js';
import { WorldEntitiesVfxSystem } from './visuals/worldEntitiesVfx.js';
import { WorldPickupsSystem } from './visuals/worldPickups.js';
import { ContactShadowPool } from './visuals/contactShadows.js';
import { resolveBspFloorZQ2 } from './visuals/wave2/flagBeacons.js';
import { displayRoomName, feedPlayerName, HUD_TEAM_COLORS, updateText } from './ui/hud/presentation.js';
import { mountDiscordIdentity } from './ui/discordIdentity.js';
import { formatMapLabel } from './mapLabel.js';
import './ui/medals.css';
import { mapThumbnail, mountArenaPicker } from './ui/mapThumbnail.js';

interface ReactiveFlagUserData {
  flagMaterial?: ReactiveFlagMaterialHandle;
}

type Round7ConsoleBridge = Dp2ConsoleBridge & {
  startDemoRecord?: (name?: string) => string | void;
  stopDemoRecord?: () => string | void;
  playDemo?: (name?: string) => string | void;
  captureHighlight?: (seconds?: number) => string | void;
  stopDemoPlayback?: () => string | void;
};

interface PlatInterpTrack {
  prevZ: number;
  nextZ: number;
  snap: PlatSnapshot;
}

const LOCAL_PRED_CAP = 24;
const RENDER_BALLS_CAP = 256;
const GRENADE_GRAVITY_Q2 = 800;
const GRENADE_MAX_COOK_MS = 1450;
const GRENADE_FUSE_TOTAL_MS = 1500;
const SLOT_MARKERS: readonly MarkerId[] = [
  'autococker',
  'automag',
  'carbine',
  'pgp',
  'spyder',
  'vm68',
  'stingray',
  'trracer',
];

interface LocalPredictedBall {
  active: boolean;
  spawnPerfMs: number;
  origin: Vec3;
  velocity: Vec3;
  startOrigin: Vec3;
  dirX: number;
  dirY: number;
  dirZ: number;
  params: PaintballBallisticParams;
  ageSec: number;
  maxAgeSec: number;
  color: TeamColor;
}

function inferSurfaceForMap(mapName: string): FootstepSurface {
  const k = mapName.toLowerCase();
  if (k.includes('pbcup') || k.includes('snow') || k.includes('arctic') || k.includes('ice')) return 'snow';
  if (k.includes('castle') || k.includes('propaint') || k.includes('wood') || k.includes('fort') || k.includes('shazam')) {
    return 'wood';
  }
  if (k.includes('blitz') || k.includes('midnight') || k.includes('grass') || k.includes('airtime') || k.includes('field')) {
    return 'grass';
  }
  if (k.includes('sand') || k.includes('desert') || k.includes('egypt')) return 'sand';
  if (k.includes('metal') || k.includes('ware') || k.includes('factory')) return 'metal';
  if (k.includes('urban') || k.includes('street') || k.includes('asphalt')) return 'asphalt';
  return 'default';
}

interface RemoteInterp extends RemoteLife {
  rig: ThirdPersonPlayerRig;
  interp: RemoteInterpBuffer;
  stride: number;
  stepAccum: number;
  team: TeamId;
  marker: MarkerId;
  carryingFlagColor: TeamColor | null;
  lastX: number;
  lastY: number;
  poseVel: [number, number, number];
  poseExtra: ThirdPersonPoseExtra;
}

const BASE_MOUSE_SENS = 0.0021;
const INPUT_POOL_CAP = 128;

function isAnodizedFinishId(value: unknown): value is AnodizedFinishId {
  if (typeof value !== 'string') return false;
  for (let i = 0; i < ANODIZED_FINISH_LIST.length; i++) {
    if (ANODIZED_FINISH_LIST[i].id === value) return true;
  }
  return false;
}

function formatBarrelDisplay(barrel: string): string {
  const low = barrel.trim().toLowerCase();
  if (low === 'chrome') return 'Chrome';
  if (low === 'brass') return 'Brass';
  if (low === 'steel' || low === 'stainless') return 'Steel';
  if (low === 'rifled') return 'Rifled';
  if (low === 'none' || !low) return 'Stock';
  return low.charAt(0).toUpperCase() + low.slice(1);
}

function clampNum(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

// Preallocated hot-loop scratch objects (ZERO per-frame heap allocations at 60-360Hz!)
const TMP_EYE = new THREE.Vector3();
const TMP_LOOK = new THREE.Vector3();
const TMP_FWD = new THREE.Vector3(0, 0, -1);
const TMP_UP = new THREE.Vector3(0, 1, 0);
const TMP_CAM = new THREE.Vector3();
const TMP_POS = new THREE.Vector3();
const TMP_SPLAT_POS = new THREE.Vector3();
const TMP_Q2: Vec3 = [0, 0, 0];
const TMP_EYE_Q2: Vec3 = [0, 0, 0];
const TMP_AIM_END_Q2: Vec3 = [0, 0, 0];
const TMP_PRED_CUR_Q2: Vec3 = [0, 0, 0];
const TMP_PRED_VEL_Q2: Vec3 = [0, 0, 0];
const TMP_PRED_END_Q2: Vec3 = [0, 0, 0];
const TMP_LAUNCH_VEL_Q2: Vec3 = [0, 0, 0];
const TMP_MUZZLE_Q2: Vec3 = [0, 0, 0];
const TMP_MUZZLE_DIR_Q2: Vec3 = [1, 0, 0];
const TMP_EXTRAP_PARAMS: PaintballStepParams = {
  gravity: 540,
  dragPerSec: 0,
  curveAccelMag: 0,
};
const TMP_REMOTE_DIR_Q2: Vec3 = [1, 0, 0];
const TMP_SPEC_TARGET_Q2: Vec3 = [0, 0, 0];
const TMP_SPEC_DESIRED_Q2: Vec3 = [0, 0, 0];
const TMP_SPEC_CAM_Q2: Vec3 = [0, 0, 0];
const TMP_SPEC_LOOK_Q2: Vec3 = [0, 0, 0];
const TMP_REMOTE_POSE: RemoteInterpPose = createRemoteInterpPose();
const TMP_TRACE = createTraceResult();
const TMP_SHADOW_ORIGIN_Q2: Vec3 = [0, 0, 0];
const TMP_SHADOW_START_Q2: Vec3 = [0, 0, 0];
const TMP_SHADOW_END_Q2: Vec3 = [0, 0, 0];
const TMP_SHADOW_TRACE = createTraceResult();

class Dp3WebApp {
  private readonly canvas = document.getElementById('game-canvas') as HTMLCanvasElement;
  private readonly visor = new VisorOpticsOverlay(document.getElementById('visor-canvas') as HTMLCanvasElement);
  private readonly sparkline = new AdaptiveFrameTimeSparkline(document.getElementById('frametime-graph') as HTMLCanvasElement);
  private readonly hzDetector = new DisplayHzDetector(60);
  private readonly lowFpsAdvisor = new LowFpsAdvisor();
  private lowFpsGraceUntilPerfMs = performance.now() + 3500;
  private activeReplayTitle = '';
  private readonly engine = new Dp3WebGpuEngine(this.canvas);
  private readonly assetLoader = new PballAssetLoader();
  private readonly vfx = new PaintVfxSystem();
  private readonly pickups = new WorldPickupsSystem();
  private readonly droppedGear = new DroppedGearVfxSystem();
  private readonly worldEntities = new WorldEntitiesVfxSystem();
  private readonly contactShadows: ContactShadowPool;
  private readonly sound = new SoundEngine();
  private readonly fpRig: FirstPersonMarkerRig;
  private armoryBench: ArmoryBenchController | null = null;
  private armoryBenchPromise: Promise<ArmoryBenchController> | null = null;
  private readonly net: Dp3NetClient;
  private readonly lobbyMenu: LobbyMenuController;
  private readonly mapBrowser: MapBrowserController;
  private readonly scrimPanel: ScrimPanelController;
  private readonly chatHud: ChatHudController;
  private readonly voice: TeamVoice;
  private readonly scoreboardHud: ScoreboardHudController;
  private readonly dp2Hud = new Dp2HudWidgets();
  private readonly reconnectBanner: ReconnectBannerController;
  private pendingDemoDeepLinkSearch: string | null = null;
  private pendingDemoDeepLinkFilename: string | null = null;
  private lobbyInvite = new LobbyInvite();
  private readonly remoteInterpClock = new AdaptiveInterpClock();
  private readonly chaseEye = new BotFollowEye();
  private readonly killcamEye = new BotFollowEye();
  private activeScrimState: ScrimState | null = null;
  private lastSession: {
    name: string;
    roomId?: string;
    scrimSlug?: string;
    mapName?: string;
    mode?: GameMode;
    spectate?: boolean;
  } | null = null;
  private pendingAutoRejoin = false;
  private userDisconnected = false;
  private mapLoadGen = 0;
  private lastLocalTeam: TeamId | 0 = 0;
  private readonly dynamicColliderPool: PlatColliderBox[] = [];
  private readonly activeDynamicBoxes: PlatColliderBox[] = [];
  private pendingArmoryDeepLink = false;
  private pendingMatchPermalinkId: string | null = null;
  private armoryDeploying = false;
  private prevCo2SwappingMs = 0;
  private replayFreeCamInitialized = false;
  private readonly replayFreeCamQ2: Vec3 = [0, 0, 128];
  private replayFreeYaw = 0;
  private replayFreePitch = -0.18;
  private replayDragLooking = false;
  private replayTouchLooking = false;

  // Settings & URL Invite state
  private settings: UserSettings = loadSettings();
  private readonly inputState = new PlayerInputState({
    toggleCrouch: this.settings.toggleCrouch,
  });
  private readonly moveAxesScratch: MoveAxesOutput = createMoveAxesOutput();
  private readonly tickLatchesScratch: TickLatchesOutput = createTickLatchesOutput();
  private readonly pointerLockGuard = new PointerLockGuard({ autoRetryOnCooldownEnd: true });
  private readonly pickupDiffTracker = new PickupDiffTracker();
  private readonly combatFeedbackHud = new CombatFeedbackHudController();
  private readonly medalBook = new MedalBook();
  private readonly medalAnnouncer = new MedalAnnouncer(
    this.medalBook, () => this.sound.getAnnouncerOutput(),
    () => document.hidden || this.voice.speaking || this.isDemoReplaying() || !this.lobbyEl.classList.contains('hidden'),
  );
  private readonly medalCase: MedalCase;
  private lastVisorSplashPerfMs = 0;
  private readonly cameraJuice = new CameraJuiceController({
    feelMode: this.settings.cameraFeel,
    speedFovEnabled: this.settings.speedFov,
    baseFovDeg: this.settings.fov,
  });
  private readonly combatFeedback = new CombatFeedbackController();
  private readonly lobbyDirector = new LobbyDirector();
  private readonly objectiveHud = new ObjectiveHud(this.settings.hudWaypoints);
  private readonly captureStudio = new CaptureStudio();
  private readonly dp2Console: Dp2ConsoleHandle;
  private readonly controlsPanel: ControlsPanelController;
  private matchHeatmapBrowser: MatchHeatmapCardController | null = null;
  private intermissionHeatmap: MatchHeatmapCardController | null = null;
  private matchPermalinkCard: MatchHeatmapCardController | null = null;
  private arenaLeaderboard: ArenaLeaderboardController | null = null;
  private matchHeatmapModPromise: Promise<typeof import('./ui/matchHeatmapCard.js')> | null = null;
  private practiceSession: PracticeSessionController | null = null;
  private practiceHud: PracticeHudController | null = null;
  private practiceVfx: PracticeOverlayVfx | null = null;
  private practiceLoadPromise: Promise<void> | null = null;
  private readonly gamemodeHud = new GamemodeHudController();
  private readonly playtestHud = new PlaytestHudController();
  private playtestQueryEnabled = false;
  private readonly playtestSample: {
    mapName: string;
    mode: string;
    x: number;
    y: number;
    z: number;
    speed2d: number;
    moveState: PlaytestMoveState;
    marker: string;
    hand: number;
    gamma: number;
    rttMs: number;
  } = {
    mapName: 'pbcup',
    mode: 'ctf',
    x: 0,
    y: 0,
    z: 0,
    speed2d: 0,
    moveState: 'GND',
    marker: 'autococker',
    hand: 0,
    gamma: 1,
    rttMs: 0,
  };
  private readonly gamemodeVfx: GamemodeVfxController;
  private readonly atmosphere: AtmosphereController;
  private readonly mapSoundscape: MapSoundscapeController;
  private readonly killcam: KillcamController;
  private readonly spectatorBroadcastHud: SpectatorBroadcastHudController;
  private readonly mobileViewer: MobileViewerController;
  private lastMobileViewerMode: MobileViewerMode = 'none';
  private lastMobileFreeCam = false;
  private practiceWorld: MatchWorld | null = null;
  private practiceActive = false;
  private readonly practicePlayerId = 'practice_local';
  private pendingPracticeDeepLink = false;
  private broadcastCasterClean = false;
  private broadcastAutoDirector = false;
  private broadcastJumpTargetId: string | null = null;
  private lastSlotHighlightMarker: MarkerId | null = null;
  private lastAttackerInfo: {
    id: string;
    name: string;
    team: TeamId;
    marker: MarkerId;
    hitZone?: HitZone;
    atMs: number;
  } | null = null;
  private matchHeatmapBrowserLoaded = false;
  private arenaLeaderboardLoaded = false;
  private intermissionHeatmapFetchedKey = '';
  private localShotSeq = 0;
  private readonly demoRecorder = new DemoRecorder();
  private demoStudio: DemoStudioHandle | null = null;
  private demoStudioPromise: Promise<DemoStudioHandle> | null = null;
  private demoAudio: DemoAudioBridge | null = null;
  private activeReplayMapName = '';
  private pickupFloorZCache = new Float32Array(0);
  private readonly dropFloorZCache = new Map<number, number>();
  private lastDemoBytes: Uint8Array | null = null;
  private studioToastEl: HTMLElement | null = null;
  private studioToastTimer: number | null = null;
  private localRapidHeat = 0;
  private lastMeasuredFps = 0;
  private readonly flagBaseStatesPool: FlagBaseState[] = Array.from({ length: 8 }, () => ({}));
  private readonly flagBaseStatesOut: FlagBaseState[] = [];
  private mouseSensRad = BASE_MOUSE_SENS * this.settings.sensitivity;
  private inviteRoomId: string | null = null;
  private inviteMapName: string | null = null;
  private inviteMode: GameMode | null = null;

  // DOM refs
  private readonly lobbyEl = document.getElementById('lobby-overlay')!;
  private readonly hudEl = document.getElementById('hud')!;
  private readonly scoreboardEl = document.getElementById('scoreboard')!;
  private readonly playBtn = document.getElementById('play-btn') as HTMLButtonElement;
  private readonly soloPracticeBtn = document.getElementById('solo-practice-btn') as HTMLButtonElement | null;
  private readonly switchMapBtn = document.getElementById('switch-map-btn') as HTMLButtonElement;
  private readonly spectateBtn = document.getElementById('spectate-btn') as HTMLButtonElement | null;
  private readonly newRoomBtn = document.getElementById('new-room-btn') as HTMLButtonElement;
  private readonly copyLinkBtn = document.getElementById('copy-link-btn') as HTMLButtonElement;
  private readonly inviteBanner = document.getElementById('invite-banner')!;
  private readonly inviteText = document.getElementById('invite-text')!;
  private readonly clearInviteBtn = document.getElementById('clear-invite-btn') as HTMLButtonElement;
  private readonly nameInput = document.getElementById('player-name') as HTMLInputElement;
  private discordIdentity?: ReturnType<typeof mountDiscordIdentity>;
  private readonly mapSelect = document.getElementById('map-select') as HTMLSelectElement;
  private readonly syncArenaPicker = mountArenaPicker(this.mapSelect, formatMapLabel, (name) => {
    this.inviteMapName = null;
    this.mapSelect.value = name;
    this.mapBrowser.setSelectedMap(name);
    this.syncArenaPicker();
  });
  private readonly modeSelect = document.getElementById('mode-select') as HTMLSelectElement;
  private readonly modeBtns = Array.from(document.querySelectorAll<HTMLButtonElement>('#mode-group .mode-btn'));
  private readonly lagCompSelect = document.getElementById('lagcomp-select') as HTMLSelectElement;
  private readonly physicsSelect = document.getElementById('physics-select') as HTMLSelectElement;
  private readonly rulesetSelect = document.getElementById('ruleset-select') as HTMLSelectElement;
  private readonly cameraFeelSelect = document.getElementById('camera-feel-select') as HTMLSelectElement | null;
  private readonly hudWaypointsSelect = document.getElementById('hud-waypoints-select') as HTMLSelectElement | null;
  private readonly teamPaletteSelect = document.getElementById('team-palette-select') as HTMLSelectElement | null;
  private readonly clarityRimToggle = document.getElementById('clarity-rim-toggle') as HTMLInputElement | null;
  private readonly speedFovToggle = document.getElementById('speed-fov-toggle') as HTMLInputElement | null;
  private readonly dynamicChToggle = document.getElementById('dynamic-ch-toggle') as HTMLInputElement;
  private readonly lobbyCamLabelEl = document.getElementById('lobby-cam-label');
  private readonly roomsList = document.getElementById('rooms-list')!;
  private readonly statusLine = document.getElementById('status-line')!;
  private readonly gpuPill = document.getElementById('gpu-pill')!;

  private readonly presetBtns = Array.from(document.querySelectorAll<HTMLButtonElement>('#preset-group .preset-btn'));
  private readonly sensSlider = document.getElementById('sens-slider') as HTMLInputElement;
  private readonly sensValEl = document.getElementById('sens-val')!;
  private readonly invertMouseToggle = document.getElementById('invert-mouse-toggle') as HTMLInputElement | null;
  private readonly toggleCrouchToggle = document.getElementById('toggle-crouch-toggle') as HTMLInputElement | null;
  private readonly handSelect = document.getElementById('hand-select') as HTMLSelectElement | null;
  private readonly gammaSlider = document.getElementById('gamma-slider') as HTMLInputElement | null;
  private readonly gammaValEl = document.getElementById('gamma-val');
  private readonly fovSlider = document.getElementById('fov-slider') as HTMLInputElement;
  private readonly fovValEl = document.getElementById('fov-val')!;
  private readonly volSlider = document.getElementById('vol-slider') as HTMLInputElement;
  private readonly volValEl = document.getElementById('vol-val')!;
  private readonly atmosphereSelect = document.getElementById('atmosphere-select') as HTMLSelectElement | null;
  private readonly weatherSelect = document.getElementById('weather-select') as HTMLSelectElement | null;
  private readonly ambientVolSlider = document.getElementById('ambient-vol-slider') as HTMLInputElement | null;
  private readonly ambientVolValEl = document.getElementById('ambient-vol-val');
  private readonly killcamToggle = document.getElementById('killcam-toggle') as HTMLInputElement | null;

  private readonly perfChip = document.getElementById('perf-chip')!;
  private readonly frametimeWrap = document.getElementById('frametime-wrap')!;
  private readonly frametimeModeEl = document.getElementById('frametime-mode')!;
  private readonly mapChip = document.getElementById('map-chip')!;
  private readonly speedChip = document.getElementById('speed-chip')!;
  private readonly speedValEl = document.getElementById('speed-val')!;
  private readonly speedTagEl = document.getElementById('speed-tag')!;
  private readonly roomChip = document.getElementById('room-chip')!;
  private readonly t1Label = document.getElementById('t1-label')!;
  private readonly t2Label = document.getElementById('t2-label')!;
  private readonly t1Score = document.getElementById('t1-score')!;
  private readonly t2Score = document.getElementById('t2-score')!;
  private readonly modeBadge = document.getElementById('mode-badge')!;
  private readonly flagBanner = document.getElementById('flag-banner')!;
  private readonly announceBanner = document.getElementById('announce-banner')!;
  private readonly callvoteBannerEl = document.getElementById('callvote-banner')!;
  private readonly callvoteTextEl = document.getElementById('callvote-text')!;
  private readonly callvoteYesBtn = document.getElementById('callvote-yes-btn') as HTMLButtonElement;
  private readonly callvoteNoBtn = document.getElementById('callvote-no-btn') as HTMLButtonElement;
  private readonly killfeedEl = document.getElementById('killfeed')!;
  private readonly elimOverlay = document.getElementById('elim-overlay')!;
  private readonly elimTimer = document.getElementById('elim-timer')!;
  private readonly ctfPoints = document.getElementById('ctf-points')!;
  private readonly markerNameEl = document.getElementById('marker-name')!;
  private readonly barrelNameEl = document.getElementById('barrel-name')!;
  private readonly ammoValEl = document.getElementById('ammo-val')!;
  private readonly co2ValEl = document.getElementById('co2-val')!;
  private readonly grenadeValEl = document.getElementById('grenade-val')!;
  private readonly smokeStatEl = document.getElementById('smoke-stat');
  private readonly smokeValEl = document.getElementById('smoke-val')!;
  private readonly slotButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('#slot-bar .slot'));

  private readonly intermissionVoteOverlayEl = document.getElementById('intermission-vote-overlay')!;
  private readonly postmatchHeatmapMountEl = document.getElementById('postmatch-heatmap-mount');
  private readonly matchPermalinkMountEl = document.getElementById('match-permalink-mount');
  private readonly leaderboardMountEl = document.getElementById('replays-leaderboard-pane');
  private readonly voteWinnerTitleEl = document.getElementById('vote-winner-title')!;
  private readonly voteFinalScoreEl = document.getElementById('vote-final-score')!;
  private readonly voteCountdownEl = document.getElementById('vote-countdown')!;
  private readonly voteCandidatesEl = document.getElementById('vote-candidates')!;
  private readonly voteTallyMetaEl = document.getElementById('vote-tally-meta')!;

  private readonly chTopEl = document.getElementById('ch-top')!;
  private readonly chBottomEl = document.getElementById('ch-bottom')!;
  private readonly chLeftEl = document.getElementById('ch-left')!;
  private readonly chRightEl = document.getElementById('ch-right')!;
  private readonly hitmarkerEl = document.getElementById('hitmarker')!;
  private readonly grenadeCookHud = document.getElementById('grenade-cook-hud')!;
  private readonly grenadeCookTimeEl = document.getElementById('grenade-cook-time')!;
  private readonly grenadeCookBarEl = document.getElementById('grenade-cook-bar')!;

  private readonly sbTitleEl = document.getElementById('sb-title')!;
  private readonly sbMetaEl = document.getElementById('sb-meta')!;
  private readonly sbTeamHeadEls: Record<1 | 2, HTMLElement> = {
    1: document.getElementById('sb-t1-head')!,
    2: document.getElementById('sb-t2-head')!,
  };
  private readonly sbTeamRowEls: Record<1 | 2, HTMLElement> = {
    1: document.getElementById('sb-t1-rows')!,
    2: document.getElementById('sb-t2-rows')!,
  };

  // World & prediction state
  private currentMap: BspMapData | null = null;
  private currentCollider: BspCollider | null = null;
  private worldScene: BuiltBspScene | null = null;
  private mapGroup: THREE.Group | null = null;
  // An explicit comparison link may select the original field or a starting
  // light rig. The player's next atmosphere selection takes precedence.
  private blitzOverride = new URLSearchParams(window.location.search).get('blitzOpen');
  private readonly blitzStock = this.blitzOverride === 'stock';
  private airtimeOverride = new URLSearchParams(window.location.search).get('airtimeOpen');
  private readonly airtimeStock = this.airtimeOverride === 'stock';
  private blitzView: import('./render/blitzOpen/scene.js').ArenaView | null = null;
  private primedPlayer: ThirdPersonPlayerRig | null = null;
  private loadedMapName = '';
  private mapLoadTarget = '';
  private mapLoadPromise: Promise<void> | null = null;
  private mapLoadingInProgress = false;
  private mapLoadActiveCount = 0;
  private lastRenderErrorLogPerfMs = 0;
  private readonly loadingBarrier = new LoadingBarrierController();
  private readonly loadingCurtain: LoadingCurtainOverlay;
  private selectedMode: GameMode = 'ctf';
  private activeRoomMode: GameMode = 'ctf';
  private lastSwitchDispatchKey = '';
  private lastSwitchDispatchPerfMs = 0;
  private catalog: MapCatalogEntry[] = [];
  private rooms: RoomSummary[] = [];

  // Zero-GC func_plat 180Hz-360Hz interpolation scratch state
  private readonly platTracks: PlatInterpTrack[] = [];
  private readonly interpPlats: PlatSnapshot[] = [];
  private prevPlatSnapAtPerfMs = 0;
  private currPlatSnapAtPerfMs = 0;

  private serverSupportsMarkerHand = false;
  private playerId: string | null = null;
  private joinedRoomId: string | null = null;
  private latestSnap: WorldSnapshot | null = null;
  private lastSnapAtPerfMs = 0;
  private roomSettings: RoomSettings = { ...DEFAULT_ROOM_SETTINGS };
  private pendingNewRoomSettings: Partial<RoomSettings> | null = null;

  // Local 64Hz client-side prediction + sub-tick interpolation + 85ms IIR stair damping!
  private localPmove: PmoveState = {
    origin: [0, 0, 64],
    velocity: [0, 0, 0],
    onGround: false,
    jumpHeld: false,
    ducked: false,
    rampSliding: false,
    crouchSliding: false,
    eyeHeight: STAND_EYE_Z,
    stepDeltaZ: 0,
    waterLevel: 0,
    waterJumpTime: 0,
  };
  private readonly scratchReconcile: PmoveState = {
    origin: [0, 0, 64],
    velocity: [0, 0, 0],
    onGround: false,
    jumpHeld: false,
    ducked: false,
    rampSliding: false,
    crouchSliding: false,
    eyeHeight: STAND_EYE_Z,
    stepDeltaZ: 0,
    waterLevel: 0,
    waterJumpTime: 0,
  };
  private prevLocalOrigin: Vec3 = [0, 0, 64];
  private prevLocalEye = STAND_EYE_Z;
  private predictedStep = 0;
  private yaw = 0;
  private pitch = 0;

  // Preallocated 128-slot circular input ring (ZERO per-tick input allocations!)
  private readonly inputPool: PlayerInputPacket[];
  private inputRingHead = 0;
  private inputRingCount = 0;
  private inputSeq = 0;
  private simAccumulator = 0;
  private activeMarker: MarkerId = 'autococker';
  private activeBarrel: BarrelId = 'chrome';
  private fpTeamColor: TeamColor | null = null;
  private localNextShotFeedbackMs = 0;
  private grenadeCooking = false;
  private grenadeCookStartMs = 0;
  private lastCookHudTenths = -1;
  private lastCookHudTier = -1;
  private localGrenadeEstimate = 2;
  private localSmokeEstimate = 1;
  private chasePov: 'third' | 'first' = 'third';
  private lastChaseTargetId: string | null = null;
  private chaseCamInitialized = false;
  private readonly chaseCamQ2: Vec3 = [0, 0, 64];
  private freeCamActive = false;
  private readonly freeCamOriginQ2: Vec3 = [0, 0, 128];
  private readonly lastCameraQ2: Vec3 = [0, 0, 64];
  private voteStateSyncPerfMs = 0;
  private wasIntermissionVoteActive = false;
  private suppressLobbyOnPointerUnlock = false;
  private localVoteChoice: string | null = null;
  private localCallvoteChoice: boolean | null = null;
  private activeCallvoteKey = '';
  private lastIntermissionDigest = '';
  private lastCallvoteDigest = '';
  private lastAliveState = false;
  private needsSpawnYawSync = true;
  private lastRoundNumber = 0;
  private lastSeenAnnouncementId = 0;
  private lastMyKills = -1;
  private lastHitConfirmPerfMs = 0;
  private announceHideTimer: number | null = null;
  private copyResetTimer: number | null = null;

  // Spatial foley & footstep trackers
  private mapSurface: FootstepSurface = 'default';
  private localStrideDist = 0;
  private localSlideAudioAtMs = 0;
  private prevLocalAirVz = 0;

  // Dynamic crosshair, camera juice & live hopper hot-loop scratch state (ZERO allocs!)
  private crosshairBloom = 0;
  private lastCrosshairGapPx = -1;
  private lastLobbyCamLabel = '';
  private readonly prevLocalVelQ2: [number, number, number] = [0, 0, 0];
  private readonly juiceInput: CameraJuiceInput = {
    dt: 0,
    yawRad: 0,
    velX: 0,
    velY: 0,
    velZ: 0,
    onGround: true,
    crouchSliding: false,
    ducked: false,
  };

  // Zero-thrash DOM dirty trackers & cached viewport dims (0 per-frame innerWidth/innerHeight reads!)
  private lastRoomsDigest = '';
  private lastKillfeedDigest = '';
  private lastHudDigest = '';
  private lastScoreboardDigest = '';
  private lastSpeedInt = -1;
  private lastSpeedTier = -1;
  private cachedViewportW = window.innerWidth || 1280;
  private cachedViewportH = window.innerHeight || 720;

  // Input state (backed by PlayerInputState + KeybindStore pressed-key set!)
  private readonly keys = new Set<string>();
  private readonly pressedQ2Keys = new Set<string>();
  private pointerLocked = false;
  private usingRawPointer = false;
  private lastWheelSwitchMs = 0;

  // Entity & zero-GC local predicted projectile pools
  private readonly remotes = new Map<string, RemoteInterp>();
  private readonly flagMeshes = new Map<string, THREE.Group>();
  private readonly seenFlagKeys = new Set<string>();
  private readonly flagFloorZCache = new Map<string, number>();
  private readonly seenRemoteIds = new Set<string>();
  private prevProjIds = new Set<number>();
  private currProjIds = new Set<number>();
  private readonly localPredBalls: LocalPredictedBall[];
  private readonly renderBallPool: ProjectileSnapshot[];
  private readonly renderBalls: ProjectileSnapshot[] = [];

  // 256-frame rolling high-Hz telemetry ring (FPS, 1% Low FPS, p99 frame ms)
  private readonly frameTimesMs = new Float32Array(256);
  private readonly frameSortScratch = new Float32Array(256);
  private frameRingIdx = 0;
  private frameRingFilled = 0;
  private lastHudPerfUpdateMs = 0;
  private lastSparklineDrawMs = 0;
  private lastP99Ms = 0;
  private lastFramePerfMs = performance.now();

  constructor() {
    this.inputPool = new Array<PlayerInputPacket>(INPUT_POOL_CAP);
    for (let i = 0; i < INPUT_POOL_CAP; i++) {
      this.inputPool[i] = {
        seq: 0,
        dtMs: Math.round(SIM_DT * 1000),
        forward: 0,
        right: 0,
        yaw: 0,
        pitch: 0,
        jump: false,
        crouch: false,
        fire: false,
        marker: 'autococker',
        throwGrenade: false,
        throwSmoke: false,
        grenadeCookMs: 0,
      };
    }

    this.localPredBalls = new Array<LocalPredictedBall>(LOCAL_PRED_CAP);
    for (let i = 0; i < LOCAL_PRED_CAP; i++) {
      this.localPredBalls[i] = {
        active: false,
        spawnPerfMs: 0,
        origin: [0, 0, 0],
        velocity: [0, 0, 0],
        startOrigin: [0, 0, 0],
        dirX: 1,
        dirY: 0,
        dirZ: 0,
        params: {
          speed: 2580,
          gravity: 540,
          dragPerSec: 0,
          addPlayerSpeed: 0,
          co2VelMult: 1,
          curveAccelMag: 0,
          curvePhase: 0,
          curveDirH: 1,
          curveDirV: 1,
        },
        ageSec: 0,
        maxAgeSec: 0.14,
        color: 'blue',
      };
    }

    this.renderBallPool = new Array<ProjectileSnapshot>(RENDER_BALLS_CAP);
    for (let i = 0; i < RENDER_BALLS_CAP; i++) {
      this.renderBallPool[i] = {
        id: 0,
        ownerId: '',
        team: 1,
        color: 'blue',
        origin: [0, 0, 0],
        velocity: [0, 0, 0],
        kind: 'ball',
        fuseMs: 0,
      };
    }

    this.parseInviteParams();
    this.applySavedSettingsToUi();
    this.syncRoomSettingsUi();

    this.engine.scene.add(this.vfx.group);
    this.engine.scene.add(this.pickups.group);
    this.engine.scene.add(this.droppedGear.group);
    this.contactShadows = new ContactShadowPool({ capacity: 64, parent: this.engine.scene });
    this.engine.attachWorldEntities(this.worldEntities);
    this.gamemodeVfx = new GamemodeVfxController(this.engine.scene);
    this.atmosphere = new AtmosphereController(this.engine.scene);
    this.atmosphere.setAtmosphere(this.settings.atmosphere);
    this.atmosphere.setWeather(this.settings.weather);
    this.mapSoundscape = new MapSoundscapeController({
      assetBaseUrl: '/assets/pball/',
      initialVolume: this.settings.ambientVolume,
    });
    this.killcam = new KillcamController({ enabled: this.settings.killcam });
    const matchStatus = this.hudEl.querySelector<HTMLElement>('.hud-top-center') ?? this.hudEl;
    this.gamemodeHud.mount(matchStatus);
    this.spectatorBroadcastHud = new SpectatorBroadcastHudController({
      onPrevPlayer: () => this.cycleBroadcastPlayer(-1),
      onNextPlayer: () => this.cycleBroadcastPlayer(1),
      onCycleCameraMode: (nextMode) => {
        this.applyBroadcastCameraMode(nextMode);
      },
      onJumpToPlayer: (targetId) => {
        this.releaseSpectatorCursor();
        this.broadcastJumpTargetId = targetId;
        this.broadcastAutoDirector = false;
        this.lastChaseTargetId = targetId;
        this.net.setSpectateMode('chase');
      },
      onJoinMatch: () => {
        this.broadcastCasterClean = false;
        this.broadcastAutoDirector = false;
        this.broadcastJumpTargetId = null;
        this.spectatorBroadcastHud.setCasterClean(false);
        this.net.joinTeam('auto');
        this.requestRawPointerLock();
      },
      onSkipKillcam: () => {
        this.killcam.skip();
        this.spectatorBroadcastHud.renderKillcam(null);
      },
    });
    this.spectatorBroadcastHud.mount(this.hudEl);
    this.fpRig = createFirstPersonMarkerRig('blue', {
      finish: this.settings.armoryFinish,
      visualStyle: this.settings.weaponStyle,
      showGloves: true,
    });
    this.engine.attachViewmodel(this.fpRig.root);
    this.fpRig.setMarker('autococker', 'chrome');
    this.fpRig.setHandMode(normalizeHandMode(this.settings.hand));
    this.combatFeedback.mount(this.hudEl, this.hitmarkerEl);
    this.combatFeedbackHud.mount(document.body);
    this.medalCase = new MedalCase(this.medalBook, this.medalAnnouncer, () => this.sound.unlock());
    this.objectiveHud.mount(this.hudEl);
    this.captureStudio.mount(document.body);
    this.dp2Hud.mount(this.hudEl);
    this.playtestHud.mount(this.hudEl);
    this.reconnectBanner = new ReconnectBannerController({
      onLeaveMatch: () => {
        this.returnToLobbyFromDisconnect(false);
      },
      onReturnToLobby: () => {
        this.returnToLobbyFromDisconnect(false);
      },
    });
    this.reconnectBanner.mount(document.body);

    this.lobbyMenu = new LobbyMenuController({
      onTabChange: (tab) => {
        if (tab !== 'settings') {
          this.controlsPanel?.cancelCapture(true);
        }
        if (tab === 'replays') {
          const sub = this.lobbyMenu.getReplaysSubTab();
          if (sub === 'matches' && !this.matchHeatmapBrowserLoaded) {
            this.matchHeatmapBrowserLoaded = true;
            void this.loadMatchHeatmapBrowser();
          } else if (sub === 'leaderboard' && !this.arenaLeaderboardLoaded) {
            this.arenaLeaderboardLoaded = true;
            void this.loadArenaLeaderboard();
          }
        }
      },
      onSettingsSubTabChange: (sub) => {
        if (sub !== 'controls') {
          this.controlsPanel?.cancelCapture(true);
        } else {
          this.controlsPanel?.syncKeybindRows();
          this.controlsPanel?.syncCrosshairControls();
        }
      },
      onReplaysSubTabChange: (sub) => {
        if (sub === 'matches') {
          this.matchHeatmapBrowserLoaded = true;
          void this.loadMatchHeatmapBrowser();
        } else if (sub === 'leaderboard') {
          this.arenaLeaderboardLoaded = true;
          void this.loadArenaLeaderboard();
        }
      },
      onResumeMatch: () => {
        if (!this.isInPlayableSession()) {
          this.playBtn.click();
          return;
        }
        this.controlsPanel?.cancelCapture(true);
        this.lobbyEl.classList.add('hidden');
        this.hudEl.classList.remove('hidden');
        if (!this.isIntermissionVoteActive()) {
          this.pointerLockGuard.markResumeClick();
          this.resumePointerLock(true);
        }
      },
      onOpenArmory: () => {
        void this.openArmoryBench();
      },
      onArmoryFinishChange: (finishId) => {
        this.applyArmoryFinish(finishId);
      },
      onWeaponStyleChange: (style) => {
        this.applyWeaponStyle(style);
      },
      replays: {
        onRefreshDemos: () => {
          void this.refreshServerDemos();
        },
        onLoadDemoUrl: (demo) => {
          void this.launchServerDemo(demo);
        },
        onLoadFile: (file) => {
          void this.launchDemoFile(file);
        },
        onCopyDemoLink: (demo, shareUrl) => {
          const finalUrl =
            buildReplayShareUrl(demo.filename, `${window.location.origin}${publicLobbyPath(window.location.pathname)}`) || shareUrl;
          if (finalUrl && navigator.clipboard?.writeText) {
            void navigator.clipboard.writeText(finalUrl).catch(() => {});
          }
          this.showStudioToast(`Copied Link: ?demo=${demo.filename}`, 1900);
        },
      },
    });
    this.lobbyMenu.mount(this.lobbyEl);
    this.lobbyMenu.setArmoryOptions(this.settings.armoryFinish, this.settings.weaponStyle);

    this.mobileViewer = new MobileViewerController({
      canvas: this.canvas,
      lobbyHost: this.lobbyEl.querySelector<HTMLElement>('.lobby-card') ?? this.lobbyEl,
      onLookDelta: (deltaYawRad, deltaPitchRad) => {
        if (this.demoStudio?.isReplaying()) {
          if (this.demoStudio.player.getState().povMode === 'free') {
            this.replayTouchLooking = true;
            this.replayFreeYaw += deltaYawRad;
            this.replayFreePitch = clampNum(this.replayFreePitch + deltaPitchRad, -1.46, 1.46);
          }
        } else if (this.freeCamActive) {
          this.yaw += deltaYawRad;
          this.pitch = clampNum(this.pitch + deltaPitchRad, -1.46, 1.46);
        }
      },
    });

    this.mapBrowser = new MapBrowserController({
      onSelectMap: (entry) => {
        if (this.mapSelect.value !== entry.name) {
          if (!this.lobbyInvite.scrimSlug && !this.inviteRoomId) this.inviteMapName = null;
          this.mapSelect.value = entry.name;
          this.syncArenaPicker();
        }
        // If player changed selectedMode in Maps & Match and clicked the currently ACTIVE map card,
        // dispatch switch_map for the same map + new mode instead of silently ignoring!
        if (
          this.joinedRoomId &&
          !this.practiceActive &&
          entry.name === this.loadedMapName &&
          this.selectedMode !== this.getCurrentRoomMode()
        ) {
          this.sound.unlock();
          this.dispatchRoomMapOrModeSwitch(entry.name, this.selectedMode);
        }
      },
      onLoadMap: (entry) => {
        this.sound.unlock();
        this.mapSelect.value = entry.name;
        this.syncArenaPicker();
        if (this.practiceActive) {
          void this.enterSoloPractice(entry.name);
        } else if (this.joinedRoomId) {
          const currentRoomMode = this.getCurrentRoomMode();
          if (entry.name !== this.loadedMapName || this.selectedMode !== currentRoomMode) {
            this.dispatchRoomMapOrModeSwitch(entry.name, this.selectedMode);
          } else {
            this.lobbyEl.classList.add('hidden');
            this.hudEl.classList.remove('hidden');
            this.resumePointerLock();
          }
        } else if (this.lobbyInvite.scrimSlug || this.lobbyInvite.invalid) {
          this.joinFromInvite('play', entry.name);
        } else {
          this.joinMatch(undefined, entry.name, this.selectedMode);
        }
      },
    });
    const mapBrowserRoot = document.getElementById('map-browser-mount');
    if (mapBrowserRoot) {
      this.mapBrowser.mount(mapBrowserRoot);
    }

    this.scrimPanel = new ScrimPanelController({
      callbacks: {
        onCreateScrim: (opts) => {
          this.createPrivateScrim(opts);
        },
        onSetReady: (ready) => {
          if (this.joinedRoomId) {
            this.net.setScrimReady(ready);
          }
        },
        onHostConfig: (patch) => {
          if (this.joinedRoomId) {
            this.net.updateScrimConfig(patch);
          }
        },
        onCopyInviteLink: (slug, shareUrl) => {
          const finalUrl =
            buildScrimInviteUrl(slug, `${window.location.origin}${window.location.pathname}`) || shareUrl;
          if (finalUrl && navigator.clipboard?.writeText) {
            void navigator.clipboard.writeText(finalUrl).catch(() => {});
          }
          this.showStudioToast('Scrim invite copied', 2000);
        },
      },
    });
    const scrimMountRoot = document.getElementById('scrim-panel-mount');
    if (scrimMountRoot) {
      this.scrimPanel.mount(scrimMountRoot);
    }
    this.scrimPanel.mountBanner(matchStatus);

    this.chatHud = new ChatHudController({
      onSend: (scope, text) => {
        if (this.joinedRoomId) {
          this.net.sendChat(scope, text);
        }
      },
      onTypingChange: (typing) => {
        if (typing) {
          this.sendNeutralSuspendInput();
          if (this.pointerLocked) {
            this.suppressLobbyOnPointerUnlock = true;
            document.exitPointerLock?.();
          }
        } else {
          this.suppressLobbyOnPointerUnlock = false;
          if (
            this.joinedRoomId &&
            this.lobbyEl.classList.contains('hidden') &&
            !this.isIntermissionVoteActive() &&
            !this.dp2Console.isOpen() &&
            !this.isDemoReplaying()
          ) {
            this.resumePointerLock();
          }
        }
      },
    });
    this.chatHud.mount(this.hudEl);

    this.scoreboardHud = new ScoreboardHudController({
      onSelectTeam: (choice) => {
        this.handleTeamSwitchChoice(choice);
      },
    });
    this.loadingCurtain = new LoadingCurtainOverlay(this.loadingBarrier);

    // Lane J: Quake 2 / DP2 ~ Drop-Down Console, Live Cvars, Keybinds & Canvas2D Crosshair Customizer
    const consoleBridge: Round7ConsoleBridge = {
      switchMap: (mapName, mode) => {
        const chosenMode = mode && isGameMode(mode) ? mode : this.selectedMode;
        this.setSelectedMode(chosenMode);
        if (this.practiceActive) {
          void this.enterSoloPractice(mapName);
        } else if (this.joinedRoomId) {
          this.net.send({ type: 'switch_map', mapName, mode: chosenMode });
        } else {
          const cat = this.catalog.find((m) => m.name.toLowerCase() === mapName.toLowerCase());
          void this.ensureMapLoaded(mapName, cat?.source ?? 'bsp');
        }
      },
      setMode: (mode) => {
        if (!isGameMode(mode)) return;
        this.setSelectedMode(mode);
        if (this.joinedRoomId) {
          this.net.send({ type: 'switch_map', mapName: this.loadedMapName || this.mapSelect.value || 'pbcup', mode });
        }
      },
      callvote: (kind, value) => {
        if (this.joinedRoomId) this.net.callVote(kind, value);
      },
      vote: (yes) => {
        if (this.joinedRoomId) this.net.voteYesNo(yes);
      },
      spectate: (mode) => {
        if (this.joinedRoomId) this.net.setSpectateMode(mode ?? 'chase');
      },
      switchTeam: (team) => {
        return this.handleConsoleTeamCommand(team);
      },
      setTeam: (team) => {
        return this.handleConsoleTeamCommand(team);
      },
      sendChat: (scope, text) => {
        if (!this.joinedRoomId) return 'Join a match first to send chat.';
        this.net.sendChat(scope, text);
        return undefined;
      },
      openChatInput: (scope) => {
        this.dp2Console.close();
        if (this.joinedRoomId && this.lobbyEl.classList.contains('hidden') && !this.isDemoReplaying()) {
          this.chatHud.openInput(scope);
        }
      },
      dropGear: (kind) => {
        return this.handleConsoleDropGear(kind);
      },
      disconnect: () => {
        if (this.demoStudio?.isReplaying()) this.demoStudio.exitReplay();
        if (this.practiceActive) {
          this.exitSoloPractice(true);
          return;
        }
        this.sendNeutralSuspendInput();
        this.killcam.notifyMapSwitch();
        this.spectatorBroadcastHud.renderKillcam(null);
        this.spectatorBroadcastHud.update(null);
        this.gamemodeHud.update(null);
        this.gamemodeVfx.clear();
        this.broadcastCasterClean = false;
        this.broadcastAutoDirector = false;
        this.broadcastJumpTargetId = null;
        this.lastSlotHighlightMarker = null;
        this.userDisconnected = true;
        this.lastSession = null;
        this.pendingAutoRejoin = false;
        this.net.cancelReconnect();
        this.reconnectBanner.hide();
        this.net.leaveRoom();
        this.voice.reset();
        this.loadingBarrier.cancelActive();
        this.joinedRoomId = null;
        this.playerId = null;
        this.latestSnap = null;
        this.activeScrimState = null;
        this.clearRemoteRigs();
        this.contactShadows.clear();
        this.chatHud.clear();
        this.dp2Hud.reset();
        this.scoreboardHud.resetDirty();
        this.scrimPanel.update(null);
        this.scrimPanel.updateBanner(null);
        this.engine.clearIntermissionCamera();
        this.lobbyMenu.setInMatch(false);
        if (this.pointerLocked) document.exitPointerLock?.();
        this.lobbyEl.classList.remove('hidden');
        this.hudEl.classList.add('hidden');
        this.playBtn.textContent = 'Play Now';
      },
      toggleMenu: () => {
        if (!this.isInPlayableSession()) return;
        if (this.lobbyEl.classList.contains('hidden')) {
          this.sendNeutralSuspendInput();
          this.chatHud.closeInput();
          document.exitPointerLock?.();
          this.lobbyMenu.setInMatch(true);
          this.lobbyEl.classList.remove('hidden');
          this.renderRoomsListIfDirty();
          this.syncPauseTeamSwitchBar();
        } else {
          this.controlsPanel?.cancelCapture(true);
          this.lobbyEl.classList.add('hidden');
          if (!this.isIntermissionVoteActive()) this.resumePointerLock(true);
        }
      },
      wipeVisor: () => {
        if (this.lastAliveState) {
          this.visor.wipe();
          this.fpRig.triggerVisorWipe?.();
        }
      },
      screenshot: () => {
        this.captureStudio.armSnapshot(this.loadedMapName || 'pbcup');
      },
      toggleClipRecord: () => {
        this.captureStudio.toggleRecording(this.canvas, this.loadedMapName || 'pbcup');
      },
      toggleCleanHud: () => {
        this.captureStudio.toggleCleanHudMode();
      },
      getMapNames: () => this.catalog.map((m) => m.name),
      getStatus: () => {
        const snap = this.latestSnap;
        let humans = 0;
        let bots = 0;
        if (snap) {
          for (let i = 0; i < snap.players.length; i++) {
            if (snap.players[i].isBot) bots++;
            else humans++;
          }
        }
        return {
          connected: Boolean(this.joinedRoomId),
          roomId: this.joinedRoomId,
          mapName: snap?.mapName ?? (this.loadedMapName || 'pbcup'),
          mapTitle: snap?.mapTitle ?? this.currentMap?.title,
          mode: snap?.mode ?? this.selectedMode,
          players: humans + bots,
          humans,
          bots,
          fps: this.lastMeasuredFps,
          pingMs: this.net.rttMs,
          backend: this.engine.backendLabel,
          preset: this.engine.preset,
          scores: snap?.scores,
        };
      },
      onCvarChange: (name, value) => {
        this.applyConsoleCvarChange(name, value);
      },
      onOpenChange: (open) => {
        if (open) {
          this.sendNeutralSuspendInput();
          if (this.pointerLocked) {
            this.suppressLobbyOnPointerUnlock = true;
            document.exitPointerLock?.();
          }
        } else {
          this.suppressLobbyOnPointerUnlock = false;
        }
      },
      startDemoRecord: (name) => {
        const mapName = this.latestSnap?.mapName ?? (this.loadedMapName || 'pbcup');
        this.demoRecorder.startRecording({
          roomId: this.joinedRoomId ?? 'room-1',
          mapName,
          mapTitle: this.currentMap?.title ?? mapName,
          mode: this.latestSnap?.mode ?? this.selectedMode,
          settings: this.roomSettings,
          localPlayerId: this.playerId,
        });
        return `Recording demo${name ? ` "${name}"` : ''} on ${mapName}...`;
      },
      stopDemoRecord: () => {
        if (this.demoRecorder.isRecording()) {
          const bytes = this.demoRecorder.stopRecording();
          if (bytes && bytes.byteLength > 0) {
            this.lastDemoBytes = bytes;
            this.downloadDemoBytes(bytes);
            return `Saved demo (${(bytes.byteLength / 1024).toFixed(1)} KB). Type "playdemo" to watch.`;
          }
          return 'Demo recording stopped (0 frames captured).';
        }
        return 'Not currently recording a demo.';
      },
      stopDemoPlayback: () => {
        if (this.demoStudio?.isReplaying()) {
          this.demoStudio.exitReplay();
          return 'Stopped replay playback.';
        }
        return undefined;
      },
      captureHighlight: (seconds = 15) => {
        const sec = clampNum(Math.round(seconds), 1, 20);
        const bytes = this.demoRecorder.captureHighlight(sec);
        if (!bytes) return 'Highlight buffer is empty — play a few seconds first.';
        this.lastDemoBytes = bytes;
        this.downloadDemoBytes(bytes);
        this.showStudioToast(`${sec}s Highlight Saved (.dp3demo)`, 2400);
        return `Saved ${sec}s highlight (${(bytes.byteLength / 1024).toFixed(1)} KB). Type "playdemo" to watch.`;
      },
      playDemo: () => {
        let target = this.lastDemoBytes ?? this.demoStudio?.getLoadedDemoBytes() ?? null;
        if (!target && this.demoRecorder.getStats().highlightFrames > 0) {
          target = this.demoRecorder.captureHighlight(15);
          if (target) this.lastDemoBytes = target;
        }
        if (!target) {
          return 'No demo captured yet. Use "record" / "stop" or press [F7] for a 15s highlight.';
        }
        this.dp2Console.close();
        if (this.demoStudio) {
          const header = this.demoStudio.loadDemo(target, { autoPlay: true, showUi: true });
          return `Playing demo: ${header.mapName} (${(header.durationMs / 1000).toFixed(1)}s)`;
        }
        const demoBytes = target;
        void this.ensureDemoStudio().then((studio) => {
          studio.loadDemo(demoBytes, { autoPlay: true, showUi: true });
        });
        return 'Loading Replay Studio...';
      },
    };

    this.dp2Console = attachDp2Console(consoleBridge, {
      parent: document.body,
      crosshairParent: this.hudEl,
    });
    this.hideLegacyCrosshairLines();
    this.syncSettingsToCvars();
    const savedPlaytestHud = Boolean(this.dp2Console.cvars.getBoolean('cl_playtest_hud'));
    if (this.playtestQueryEnabled || savedPlaytestHud) {
      this.playtestHud.setEnabled(true);
      if (this.playtestQueryEnabled && !savedPlaytestHud) {
        this.dp2Console.cvars.set('cl_playtest_hud', true, { silent: true });
      }
    }

    // Wave 5 Hero #1: Visual Settings -> Controls & Live Crosshair Editor (synced live with ~ console)
    this.controlsPanel = new ControlsPanelController({
      keybinds: this.dp2Console.keybinds,
      cvars: this.dp2Console.cvars,
      onCaptureStateChange: (capturing) => {
        if (capturing) {
          this.sendNeutralSuspendInput();
        }
      },
    });
    const controlsMount = document.getElementById('controls-panel-mount');
    if (controlsMount) {
      this.controlsPanel.mount(controlsMount);
    }

    // Both hand controls are live in the lobby before the renderer finishes starting.
    this.handSelect?.addEventListener('change', () => {
      const handMode = normalizeHandMode(Number(this.handSelect!.value));
      this.settings.hand = handMode;
      this.fpRig.setHandMode(handMode);
      this.dp2Console.cvars.set('hand', handMode, { archive: true });
      saveSettings(this.settings);
    });

    this.dp2Hud.syncKeyHints(this.hudEl, this.dp2Console.keybinds);
    this.dp2Console.keybinds.onChange(() => {
      this.dp2Hud.syncKeyHints(this.hudEl, this.dp2Console.keybinds);
      this.voice.release();
      this.voice.syncMode();
      this.syncPracticeHudKeyLabels();
    });

    window.addEventListener(
      'resize',
      () => {
        this.cachedViewportW = window.innerWidth || 1280;
        this.cachedViewportH = window.innerHeight || 720;
      },
      { passive: true },
    );
    window.addEventListener('beforeunload', () => {
      this.disposeWave6Subsystems();
    });

    this.net = new Dp3NetClient({
      onOpen: () => {
        if (this.pendingAutoRejoin && this.lastSession && !this.userDisconnected) {
          const prev = this.lastSession;
          this.statusLine.textContent = 'Connection Restored · Rejoining match...';
          this.net.send({
            type: 'join',
            name: prev.name,
            ...(prev.roomId && !prev.scrimSlug ? { roomId: prev.roomId } : {}),
            ...(prev.scrimSlug ? { scrimSlug: prev.scrimSlug } : {}),
            ...(prev.mapName ? { mapName: prev.mapName } : {}),
            ...(prev.mode ? { mode: prev.mode } : {}),
            ...(prev.spectate ? { spectate: true } : {}),
            binary: true,
            longRespawns: true,
          });
        } else if (this.lobbyInvite.invalid) {
          this.statusLine.textContent = 'Invalid private scrim invite. Clear it to play publicly.';
        } else {
          this.statusLine.textContent = this.lobbyInvite.scrimSlug
            ? `Connected — private scrim #${this.lobbyInvite.scrimSlug} ready!`
            : this.inviteRoomId
              ? `Connected · Invite ready for ${this.inviteRoomId.toUpperCase()}`
              : 'Connected · Click Play Now or pick a live room.';
        }
        void this.refreshLobbyMeta();
      },
      onClose: () => {
        this.voice.reset();
        const hadRoom = Boolean(this.joinedRoomId);
        const awaitingScrim = Boolean(this.lastSession?.scrimSlug && this.lobbyInvite.scrimSlug);
        const shouldAutoRejoin =
          (hadRoom || awaitingScrim || this.pendingAutoRejoin) && !this.userDisconnected && Boolean(this.lastSession);
        this.sendNeutralSuspendInput();
        this.clearRemoteRigs();
        this.contactShadows.clear();
        this.killcam.notifyMapSwitch();
        this.spectatorBroadcastHud.renderKillcam(null);
        this.pendingAutoRejoin = shouldAutoRejoin;
        this.joinedRoomId = null;
        if (shouldAutoRejoin && this.lastSession?.scrimSlug) {
          this.lobbyInvite = new LobbyInvite(this.lastSession.scrimSlug);
          this.inviteMapName = this.lastSession.mapName ?? null;
          this.syncInviteBanner();
        }
        this.playerId = null;
        this.latestSnap = null;
        this.activeScrimState = null;
        this.scrimPanel.update(null);
        this.scrimPanel.updateBanner(null);
        this.statusLine.textContent = shouldAutoRejoin
          ? 'Connection Lost · Reconnecting...'
          : 'Disconnected from server · Reconnecting...';
      },
      onReconnecting: (attempt, maxAttempts) => {
        if (
          this.pendingAutoRejoin &&
          this.lastSession &&
          !this.userDisconnected &&
          !this.practiceActive &&
          !this.isDemoReplaying()
        ) {
          this.inputState.resetAll();
          this.reconnectBanner.showReconnecting(attempt, maxAttempts, true);
        }
        this.statusLine.textContent = `Connection Lost · Reconnecting (${attempt}/${maxAttempts})...`;
      },
      onReconnected: () => {
        const phase = this.reconnectBanner.getPhase();
        if (phase === 'reconnecting' || phase === 'exhausted') {
          this.reconnectBanner.showReconnected(performance.now());
        }
        this.statusLine.textContent = 'Connected · Back in Match';
      },
      onReconnectExhausted: () => {
        if (this.pendingAutoRejoin || Boolean(this.joinedRoomId) || this.reconnectBanner.isVisible()) {
          this.returnToLobbyFromDisconnect(true);
        } else {
          this.statusLine.textContent = 'Connection Lost · Click Play Now to reconnect.';
        }
      },
      onVoice: (speaker, bytes) => this.voice.receive(speaker, bytes),
      onChat: (event) => {
        this.chatHud.pushProtocolMessage(event);
      },
      onMessage: (msg) => {
        if (msg.type === 'welcome') {
          this.serverSupportsMarkerHand = msg.markerHandVersion === 1;
          this.voice.reset(msg.teamVoiceVersion === 1 && msg.binaryEnabled ? msg.playerId : undefined);
          const prevMapName = this.loadedMapName;
          const prevRoomMode = this.activeRoomMode;
          this.playerId = msg.playerId;
          this.joinedRoomId = msg.roomId;
          this.activeScrimState = msg.scrim ?? null;
          this.pendingAutoRejoin = false;
          this.lobbyInvite = new LobbyInvite();
          this.syncInviteBanner();
          this.lastSession = {
            name: this.settings.callsign,
            roomId: msg.roomId,
            scrimSlug: msg.scrim?.isScrim ? msg.scrim.slug : undefined,
            spectate: this.lastSession?.spectate,
            mapName: msg.mapName,
            mode: this.selectedMode,
          };
          this.lobbyMenu.setInMatch(true);
          this.chatHud.clear();
          this.dp2Hud.reset();
          this.scoreboardHud.resetDirty();
          this.prevCo2SwappingMs = 0;
          this.fpRig.setNoAir?.(false);
          this.engine.clearIntermissionCamera();
          this.scrimPanel.update(this.activeScrimState, { localPlayerId: msg.playerId });
          this.scrimPanel.updateBanner(this.activeScrimState, { localPlayerId: msg.playerId });
          this.demoRecorder.setLocalPlayerId(msg.playerId);
          this.demoRecorder.setMeta({
            roomId: msg.roomId,
            mapName: msg.mapName,
            settings: msg.settings,
            localPlayerId: msg.playerId,
          });
          this.clearRemoteRigs();
          this.latestSnap = null;
          this.lastMyKills = -1;
          this.lastAliveState = false;
          this.needsSpawnYawSync = true;
          this.lastRoundNumber = 0;
          this.fpTeamColor = null;
          this.lastSlotHighlightMarker = null;
          this.lastAttackerInfo = null;
          this.broadcastJumpTargetId = null;
          if (prevMapName && msg.mapName !== prevMapName) {
            this.killcam.notifyMapSwitch();
          } else {
            this.killcam.notifyModeSwitch();
          }
          this.spectatorBroadcastHud.renderKillcam(null);
          this.spectatorBroadcastHud.update(null);
          this.gamemodeHud.update(null);
          this.gamemodeVfx.clear();
          this.predictedStep = 0;
          this.localStrideDist = 0;
          this.prevLocalAirVz = 0;
          this.inputState.resetAll();
          this.pickupDiffTracker.reset();
          this.medalCase.reset();
          this.combatFeedbackHud.clear();
          this.localSmokeEstimate = msg.settings?.smokeGrenadesEnabled === false ? 0 : 1;
          this.lastChaseTargetId = null;
          this.chaseCamInitialized = false;
          this.freeCamActive = false;
          this.wasIntermissionVoteActive = false;
          this.suppressLobbyOnPointerUnlock = false;
          this.localVoteChoice = null;
          this.localCallvoteChoice = null;
          this.activeCallvoteKey = '';
          this.lastIntermissionDigest = '';
          this.lastCallvoteDigest = '';
          this.platTracks.length = 0;
          this.interpPlats.length = 0;
          this.prevPlatSnapAtPerfMs = 0;
          this.currPlatSnapAtPerfMs = 0;
          this.intermissionVoteOverlayEl.classList.add('hidden');
          this.callvoteBannerEl.classList.add('hidden');
          this.engine.setUnderwaterState(false);
          this.cancelGrenadeCook();
          this.visor.clear();
          this.combatFeedback.clearAll();
          this.cameraJuice.resetSprings();
          this.lobbyDirector.reset();
          this.clearLocalPredictedBalls();
          this.lastHudDigest = '';
          this.lastScoreboardDigest = '';
          this.inputRingCount = 0;
          this.prevProjIds.clear();
          this.currProjIds.clear();
          this.catalog = msg.maps;
          this.rooms = msg.rooms;
          const joinedRoomSummary = msg.rooms.find((r) => r.id === msg.roomId);
          if (joinedRoomSummary && isGameMode(joinedRoomSummary.mode)) {
            this.activeRoomMode = joinedRoomSummary.mode;
            if (joinedRoomSummary.mode !== prevRoomMode) {
              this.killcam.notifyModeSwitch();
            }
            this.setSelectedMode(joinedRoomSummary.mode);
          }
          this.applyAuthoritativeRoomSettings(msg.settings);
          if (this.pendingNewRoomSettings) {
            const desired = this.pendingNewRoomSettings;
            this.pendingNewRoomSettings = null;
            this.applyAuthoritativeRoomSettings(desired);
            this.net.send({ type: 'update_settings', settings: desired });
          }
          this.renderMapOptions(msg.mapName);
          this.renderRoomsListIfDirty();
          this.switchMapBtn.classList.remove('hidden');
          this.spectateBtn?.classList.remove('hidden');
          this.playBtn.textContent = 'Resume Match';
          this.syncBrowserUrl(msg.roomId, msg.mapName, this.selectedMode, msg.scrim);
          const curtainMode: LoadingCurtainMode = this.lobbyEl.classList.contains('hidden') ? 'full' : 'prewarm';
          void this.ensureMapLoaded(msg.mapName, msg.mapSource, {
            curtainMode,
            modeLabel: this.selectedMode.toUpperCase(),
          });
        } else if (msg.type === 'meta') {
          this.voice.setRoster(msg.roster);
          this.rooms = msg.rooms;
          if (isGameMode(msg.mode)) {
            const modeChangedOnServer = msg.mode !== this.activeRoomMode;
            this.activeRoomMode = msg.mode;
            if (modeChangedOnServer) {
              this.killcam.notifyModeSwitch();
              this.spectatorBroadcastHud.renderKillcam(null);
            }
            // Preserve pending mode choices in Maps & Match when an unrelated meta tick arrives!
            if (modeChangedOnServer || this.lobbyEl.classList.contains('hidden')) {
              this.setSelectedMode(msg.mode);
            }
          }
          if (msg.scrim !== undefined) {
            this.activeScrimState = msg.scrim ?? null;
            this.scrimPanel.update(this.activeScrimState, {
              localPlayerId: this.playerId,
              players: this.latestSnap?.players,
              countdownMs: msg.roundCountdownMs,
            });
            this.scrimPanel.updateBanner(this.activeScrimState, {
              localPlayerId: this.playerId,
              players: this.latestSnap?.players,
              countdownMs: msg.roundCountdownMs,
            });
          }
          if (this.lastSession && this.joinedRoomId === msg.roomId) {
            const mapOrModeChanged = this.lastSession.mapName !== msg.mapName || this.lastSession.mode !== msg.mode;
            this.lastSession.mapName = msg.mapName;
            this.lastSession.mode = msg.mode;
            if (msg.scrim?.isScrim && msg.scrim.slug) {
              this.lastSession.scrimSlug = msg.scrim.slug;
            }
            if (mapOrModeChanged && this.lastSession.scrimSlug) {
              this.syncBrowserUrl(msg.roomId, msg.mapName, msg.mode);
            }
          }
          this.applyAuthoritativeRoomSettings(msg.settings);
          this.voteStateSyncPerfMs = performance.now();
          this.renderRoomsListIfDirty();
          this.updateVoteUi(this.voteStateSyncPerfMs);
        } else if (msg.type === 'error') {
          if (!this.joinedRoomId && (msg.code === 'identity' ||
              (this.lobbyInvite.scrimSlug && this.lastSession?.scrimSlug))) {
            // A rejected private join (e.g. full room) must leave a retryable private lobby.
            this.lastSession = null;
            this.pendingAutoRejoin = false;
            this.reconnectBanner.hide();
            this.broadcastCasterClean = false;
            this.broadcastAutoDirector = false;
            this.lobbyEl.classList.remove('hidden');
            this.hudEl.classList.add('hidden');
            this.pointerLockGuard.clearPending();
            if (document.pointerLockElement === this.canvas) document.exitPointerLock?.();
            if (msg.code === 'identity') {
              this.loadingBarrier.cancelActive();
              this.lobbyMenu.setInMatch(false);
              this.discordIdentity?.rejected(msg.message);
            } else this.lobbyInvite.rejection = msg.message;
            this.syncInviteBanner();
            this.statusLine.textContent = msg.message;
          }
          this.showStudioToast(msg.message, 2800);
        } else if (msg.type === 'snapshot') {
          this.voteStateSyncPerfMs = performance.now();
        }
      },
      onSnapshot: (snap) => {
        this.onSnapshot(snap);
      },
    });
    this.voice = new TeamVoice(this.settings, this.net, () => this.sound.getVoiceOutput(),
      message => this.showStudioToast(message, 3500), () => this.medalAnnouncer.stop());
  }

  private parseInviteParams(): void {
    try {
      const params = new URLSearchParams(window.location.search);
      const room = params.get('room')?.trim() || null;
      const map = params.get('map')?.trim() || null;
      const modeRaw = params.get('mode')?.trim().toLowerCase();
      const armoryRaw = params.get('armory')?.trim().toLowerCase();
      const practiceRaw = params.get('practice')?.trim().toLowerCase();
      const matchRaw = params.get('match')?.trim() || null;
      this.inviteRoomId = room && /^[A-Za-z0-9_-]{1,32}$/.test(room) ? room : null;
      this.inviteMapName = map && /^[A-Za-z0-9_-]{1,32}$/.test(map) ? map : null;
      this.inviteMode = modeRaw && isGameMode(modeRaw) ? modeRaw : null;
      const parsedDemoLink = parseReplayDeepLink(window.location.search);
      this.pendingDemoDeepLinkSearch = parsedDemoLink ? window.location.search : null;
      this.pendingDemoDeepLinkFilename = parsedDemoLink ? parsedDemoLink.filename : null;
      this.lobbyInvite = parseScrimDeepLinkIntent(window.location.search, window.location.pathname);
      if (this.lobbyInvite.scrimSlug || this.lobbyInvite.invalid) this.inviteRoomId = null;
      this.pendingArmoryDeepLink = armoryRaw === '1' || armoryRaw === 'true';
      this.pendingPracticeDeepLink = practiceRaw === '1' || practiceRaw === 'true';
      this.playtestQueryEnabled = parsePlaytestQueryParam(window.location.search);
      this.pendingMatchPermalinkId =
        matchRaw &&
        matchRaw !== '.' &&
        matchRaw !== '..' &&
        !matchRaw.includes('..') &&
        /^[A-Za-z0-9._-]{1,64}$/.test(matchRaw)
          ? matchRaw
          : null;
    } catch {
      this.inviteRoomId = null;
      this.inviteMapName = null;
      this.inviteMode = null;
      this.pendingDemoDeepLinkSearch = null;
      this.pendingDemoDeepLinkFilename = null;
      this.lobbyInvite = new LobbyInvite(undefined, true);
      this.pendingArmoryDeepLink = false;
      this.pendingPracticeDeepLink = false;
      this.pendingMatchPermalinkId = null;
    }
  }

  private syncWeaponSlotHighlight(marker: MarkerId): void {
    if (this.lastSlotHighlightMarker === marker) return;
    this.lastSlotHighlightMarker = marker;
    for (let i = 0; i < this.slotButtons.length; i++) {
      const btn = this.slotButtons[i];
      btn.classList.toggle('active', btn.getAttribute('data-marker') === marker);
    }
  }

  private getBroadcastCameraMode(me: PlayerSnapshot | undefined): BroadcastCameraMode {
    if (me?.spectateMode === 'free') return 'free';
    if (me?.spectateMode === 'auto' || this.broadcastAutoDirector) return 'auto_director';
    return this.chasePov === 'first' ? 'follow_1p' : 'chase_3p';
  }

  private cycleBroadcastPlayer(direction: 1 | -1): void {
    this.releaseSpectatorCursor();
    this.broadcastJumpTargetId = null;
    this.broadcastAutoDirector = false;
    this.net.cycleSpectate(direction);
  }

  private releaseSpectatorCursor(): void {
    // Players awaiting a respawn still need mouse look the moment they return.
    if (!this.pointerLocked || !this.getLocalPlayerSnap()?.isSpectator) return;
    this.suppressLobbyOnPointerUnlock = true;
    document.exitPointerLock?.();
  }

  private applyBroadcastCameraMode(nextMode: BroadcastCameraMode): void {
    if (!this.joinedRoomId) return;
    if (nextMode === 'free' && !this.mobileViewer.isMobileActive()) {
      this.requestRawPointerLock();
    } else {
      this.releaseSpectatorCursor();
    }
    if (nextMode === 'follow_1p') {
      this.broadcastAutoDirector = false;
      this.chasePov = 'first';
      this.net.setSpectateMode('chase');
    } else if (nextMode === 'chase_3p') {
      this.broadcastAutoDirector = false;
      this.chasePov = 'third';
      this.net.setSpectateMode('chase');
    } else if (nextMode === 'free') {
      this.broadcastAutoDirector = false;
      this.net.setSpectateMode('free');
    } else {
      this.broadcastAutoDirector = true;
      this.broadcastJumpTargetId = null;
      this.net.setSpectateMode('auto');
    }
  }

  private syncMobileViewerState(mode: MobileViewerMode, freeCamActive: boolean): void {
    if (this.lastMobileViewerMode !== mode) {
      this.lastMobileViewerMode = mode;
      this.mobileViewer.setViewerMode(mode);
    }
    if (this.lastMobileFreeCam !== freeCamActive) {
      this.lastMobileFreeCam = freeCamActive;
      this.mobileViewer.setFreeCamActive(freeCamActive);
    }
  }

  private returnToLobbyFromDisconnect(showExhaustedToast = false): void {
    this.voice.reset();
    this.userDisconnected = true;
    this.pendingAutoRejoin = false;
    this.lastSession = null;
    this.joinedRoomId = null;
    this.playerId = null;
    this.latestSnap = null;
    this.activeScrimState = null;
    this.sendNeutralSuspendInput();
    this.net.disconnect();
    this.reconnectBanner.hide();
    this.loadingBarrier.cancelActive();
    this.clearRemoteRigs();
    this.contactShadows.clear();
    this.killcam.notifyMapSwitch();
    this.spectatorBroadcastHud.renderKillcam(null);
    this.spectatorBroadcastHud.update(null);
    this.gamemodeHud.update(null);
    this.gamemodeVfx.clear();
    this.broadcastCasterClean = false;
    this.broadcastAutoDirector = false;
    this.broadcastJumpTargetId = null;
    this.lastSlotHighlightMarker = null;
    this.chatHud.clear();
    this.dp2Hud.reset();
    this.scoreboardHud.resetDirty();
    this.scrimPanel.update(null);
    this.scrimPanel.updateBanner(null);
    this.engine.clearIntermissionCamera();
    this.lobbyMenu.setInMatch(false);
    if (this.pointerLocked) {
      this.suppressLobbyOnPointerUnlock = true;
      document.exitPointerLock?.();
    }
    this.lobbyEl.classList.remove('hidden');
    this.hudEl.classList.add('hidden');
    this.playBtn.textContent = 'Play Now';
    this.statusLine.textContent = 'Connection Lost · Returned to Lobby';
    this.syncInviteBanner();
    this.renderRoomsListIfDirty();
    if (showExhaustedToast) {
      this.showStudioToast('Connection Lost · Returned to Lobby', 3200);
    }
  }

  private disposeWave6Subsystems(): void {
    this.releaseBlitz();
    this.voice.reset();
    this.net.disconnect();
    this.reconnectBanner.dispose();
    this.contactShadows.dispose();
    this.gamemodeVfx.dispose();
    this.atmosphere.dispose();
    this.mapSoundscape.dispose();
    this.killcam.notifyMapSwitch();
    this.spectatorBroadcastHud.destroy();
    this.gamemodeHud.destroy();
    this.controlsPanel.dispose();
    this.combatFeedbackHud.dispose();
    this.medalCase.reset();
    this.pointerLockGuard.dispose();
    this.matchHeatmapBrowser?.destroy();
    this.intermissionHeatmap?.destroy();
    this.matchPermalinkCard?.destroy();
    this.arenaLeaderboard?.destroy();
    this.mobileViewer.dispose();
    this.practiceVfx?.dispose();
    this.practiceHud?.destroy();
    this.armoryBench?.dispose?.();
    this.demoAudio?.reset();
    this.demoAudio = null;
    this.demoStudio?.dispose();
  }

  private isDemoReplaying(): boolean {
    return Boolean(this.demoStudio?.isReplaying());
  }

  private downloadDemoBytes(bytes: Uint8Array, filename?: string): void {
    if (this.demoStudio) {
      this.demoStudio.downloadDemo(bytes, filename);
      return;
    }
    if (typeof document === 'undefined' || typeof URL === 'undefined') return;
    const mapSlug = (this.loadedMapName || 'dp3').replace(/[^a-z0-9_-]/gi, '');
    const outName = filename || `dp3_${mapSlug}_${Date.now()}.dp3demo`;
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const blob = new Blob([copy], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = outName;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  private async ensureArmoryBench(): Promise<ArmoryBenchController> {
    if (this.armoryBench) return this.armoryBench;
    if (!this.armoryBenchPromise) {
      this.armoryBenchPromise = import('./render/armory/armoryBench.js').then(({ ArmoryBenchController }) => {
        const bench = new ArmoryBenchController({
          initialMarker: this.activeMarker,
          initialBarrel: this.activeBarrel,
          initialFinish: this.settings.armoryFinish,
          initialTeamColor: this.fpTeamColor ?? 'blue',
          initialVisualStyle: this.settings.weaponStyle,
          getMountRoot: () => this.lobbyMenu.getArmoryBenchMountRoot(),
          onLoadoutChange: (st) => {
            let changedSettings = false;
            if (st.finish !== this.settings.armoryFinish) {
              this.settings.armoryFinish = st.finish;
              this.fpRig.setFinish?.(st.finish);
              changedSettings = true;
            }
            if (st.visualStyle !== this.settings.weaponStyle) {
              this.settings.weaponStyle = st.visualStyle;
              this.fpRig.setVisualStyle?.(st.visualStyle);
              changedSettings = true;
            }
            if (changedSettings) {
              this.lobbyMenu.setArmoryOptions(this.settings.armoryFinish, this.settings.weaponStyle);
              saveSettings(this.settings);
            }
            if (!this.joinedRoomId) {
              this.activeMarker = st.marker;
              this.activeBarrel = st.barrel;
              this.fpRig.setMarker(st.marker, st.barrel);
            } else if (st.marker !== this.activeMarker) {
              this.selectMarker(st.marker);
            }
          },
          onBenchAction: (action) => {
            this.sound.unlock();
            const curMarker = this.armoryBench?.getState().marker ?? this.activeMarker;
            if (action === 'fire') {
              this.sound.playMarkerShot(curMarker);
            } else if (action === 'pump') {
              this.sound.playMarkerEquip('pgp');
            } else if (action === 'co2_swap') {
              this.sound.playPickup('co2');
            } else if (action === 'paint_splash') {
              this.sound.playSplat(true, 1.5);
            } else if (action === 'inspect') {
              this.sound.playMarkerEquip(curMarker);
            }
          },
          onDeploy: () => {
            this.armoryDeploying = true;
            this.armoryBench?.close();
            this.armoryDeploying = false;
            this.playBtn.click();
          },
          onClose: () => {
            this.engine.setArmoryRenderOverride(null);
            this.clearArmoryQueryFromUrl();
            if (!this.armoryDeploying) {
              this.lobbyEl.classList.remove('hidden');
              this.renderRoomsListIfDirty();
              this.syncPauseTeamSwitchBar();
            }
          },
        });
        this.armoryBench = bench;
        return bench;
      }).catch((err) => {
        this.armoryBenchPromise = null;
        throw err;
      });
    }
    return this.armoryBenchPromise;
  }

  private async ensureDemoStudio(): Promise<DemoStudioHandle> {
    if (this.demoStudio) return this.demoStudio;
    if (!this.demoStudioPromise) {
      this.demoStudioPromise = import('./replay/index.js').then(({ DemoAudioBridge, createDemoStudio }) => {
        const demoAudio = new DemoAudioBridge(this.sound);
        this.demoAudio = demoAudio;
        const studio = createDemoStudio(
          {
            onReplayStart: (header) => {
              this.voice.setTeam(undefined);
              demoAudio.reset();
              this.reconnectBanner.hide();
              this.sendNeutralSuspendInput();
              this.clearRemoteRigs();
              this.contactShadows.clear();
              for (const fg of this.flagMeshes.values()) fg.visible = false;
              this.killcam.notifyMapSwitch();
              this.spectatorBroadcastHud.renderKillcam(null);
              this.spectatorBroadcastHud.update(null);
              this.gamemodeHud.update(null);
              this.gamemodeVfx.clear();
              this.replayFreeCamInitialized = false;
              this.replayDragLooking = false;
              this.chatHud.closeInput();
              this.engine.clearIntermissionCamera();
              this.dp2Hud.setReplayBarActive(true);
              this.pickupDiffTracker.reset();
              this.medalCase.reset();
              this.combatFeedbackHud.clear();
              this.activeReplayTitle = formatDemoDisplayTitle(
                header.sourceFilename || header.mapName || 'Classic Demo',
              );
              const replayMap = header.mapName || this.loadedMapName || 'pbcup';
              this.activeReplayMapName = replayMap;
              this.roomChip.textContent = `Replay · ${this.activeReplayTitle}`;
              this.mapChip.textContent = `${formatMapLabel(replayMap)} · Replay`;
              if (header.mapName) {
                this.sound.setMapAmbience(header.mapName);
              }
              this.lobbyEl.classList.add('hidden');
              this.hudEl.classList.remove('hidden');
              this.elimOverlay.classList.add('hidden');
              this.intermissionVoteOverlayEl.classList.add('hidden');
              if (this.pointerLocked) {
                this.suppressLobbyOnPointerUnlock = true;
                document.exitPointerLock?.();
              }
              if (header.mapName && header.mapName !== this.loadedMapName) {
                const cat = this.catalog.find((m) => m.name === header.mapName);
                const source = cat?.source ?? (header.mapName === 'builtin_speedball' ? 'builtin' : 'bsp');
                void this.ensureMapLoaded(header.mapName, source, {
                  curtainMode: 'full',
                  isDemo: true,
                  demoName: this.activeReplayTitle || header.mapName,
                });
              }
            },
            onReplayStop: () => {
              demoAudio.reset();
              this.replayFreeCamInitialized = false;
              this.replayDragLooking = false;
              this.activeReplayTitle = '';
              this.activeReplayMapName = '';
              this.lastHudDigest = '';
              this.dp2Hud.setReplayBarActive(false);
              this.clearRemoteRigs();
              this.contactShadows.clear();
              for (const fg of this.flagMeshes.values()) fg.visible = false;
              this.droppedGear.syncDrops(null, 0);
              this.vfx.updateSmokeClouds(undefined, 0, this.engine.camera.position);
              this.dp2Console.crosshair.setVisible(true);
              if (!this.joinedRoomId) {
                this.clearDemoQueryFromUrl();
                this.lobbyMenu.setInMatch(false);
                this.lobbyEl.classList.remove('hidden');
                this.hudEl.classList.add('hidden');
                this.renderRoomsListIfDirty();
              }
              this.showStudioToast('EXITED REPLAY STUDIO', 1400);
            },
            onToast: (msg) => {
              this.showStudioToast(msg, 2200);
            },
          },
          { recorder: this.demoRecorder },
        );
        this.demoStudio = studio;
        return studio;
      }).catch((err) => {
        this.demoStudioPromise = null;
        throw err;
      });
    }
    return this.demoStudioPromise;
  }

  private async loadMatchHeatmapModule(): Promise<typeof import('./ui/matchHeatmapCard.js')> {
    if (!this.matchHeatmapModPromise) {
      this.matchHeatmapModPromise = import('./ui/matchHeatmapCard.js').catch((err) => {
        this.matchHeatmapModPromise = null;
        throw err;
      });
    }
    return this.matchHeatmapModPromise;
  }

  private async loadMatchHeatmapBrowser(): Promise<void> {
    try {
      if (!this.matchHeatmapBrowser) {
        const { MatchHeatmapCardController } = await this.loadMatchHeatmapModule();
        this.matchHeatmapBrowser = new MatchHeatmapCardController(
          document.getElementById('match-heatmap-browser-mount'),
          {
            mode: 'browser',
            endpoint: '/api/matches/recent',
            onCopyRecap: () => {
              this.showStudioToast('Copied Discord Match Recap!', 1800);
            },
            onCopyMatchLink: (match) => {
              this.showStudioToast(`Copied Match Link: ?match=${match.matchId}`, 1900);
            },
          },
        );
      }
      await this.matchHeatmapBrowser.fetchRecentMatches('/api/matches/recent');
    } catch {
      this.matchHeatmapBrowserLoaded = false;
    }
  }

  private async loadArenaLeaderboard(): Promise<void> {
    try {
      if (!this.arenaLeaderboard) {
        const { ArenaLeaderboardController } = await this.loadMatchHeatmapModule();
        this.arenaLeaderboard = new ArenaLeaderboardController(
          this.leaderboardMountEl ?? document.getElementById('replays-leaderboard-pane'),
          {
            limit: 10,
            endpoint: '/api/leaderboard',
            availableMaps: this.catalog.map((m) => m.name),
          },
        );
      } else if (this.catalog.length > 0) {
        this.arenaLeaderboard.setAvailableMaps(this.catalog.map((m) => m.name));
      }
      await this.arenaLeaderboard.fetchLeaderboard('/api/leaderboard');
    } catch {
      this.arenaLeaderboardLoaded = false;
    }
  }

  private clearMatchQueryFromUrl(): void {
    try {
      const url = new URL(window.location.href);
      if (!url.searchParams.has('match')) return;
      url.searchParams.delete('match');
      const nextSearch = url.searchParams.toString();
      const nextUrl = `${url.pathname}${nextSearch ? `?${nextSearch}` : ''}${url.hash}`;
      window.history?.replaceState?.(null, '', nextUrl);
    } catch {
      // Ignore URL/History restrictions in minimal environments
    }
  }

  private async openMatchPermalink(matchId: string): Promise<void> {
    const mountEl = this.matchPermalinkMountEl ?? document.getElementById('match-permalink-mount');
    if (!mountEl) return;
    this.lobbyEl.classList.remove('hidden');
    this.lobbyMenu.showMatchDetailTab(matchId);
    mountEl.classList.remove('hidden');
    try {
      if (!this.matchPermalinkCard) {
        const { MatchHeatmapCardController } = await this.loadMatchHeatmapModule();
        this.matchPermalinkCard = new MatchHeatmapCardController(mountEl, {
          mode: 'permalink',
          endpoint: '/api/matches',
          onCopyRecap: () => {
            this.showStudioToast('Copied Discord Match Recap!', 1800);
          },
          onCopyMatchLink: (match) => {
            this.showStudioToast(`Copied Match Link: ?match=${match.matchId}`, 1900);
          },
          onClose: () => {
            this.matchPermalinkCard?.destroy();
            this.matchPermalinkCard = null;
            mountEl.classList.add('hidden');
            this.clearMatchQueryFromUrl();
            this.lobbyMenu.setActiveTab('play');
          },
        });
      }
      await this.matchPermalinkCard.fetchMatchById(matchId, '/api/matches');
    } catch {
      // Error state is displayed cleanly inside MatchHeatmapCardController
    }
  }

  private async ensurePracticeSubsystems(): Promise<void> {
    if (this.practiceSession && this.practiceHud && this.practiceVfx) return;
    if (!this.practiceLoadPromise) {
      this.practiceLoadPromise = Promise.all([
        import('./practice/practiceMode.js'),
        import('./practice/practiceHud.js'),
        import('./visuals/practiceVfx.js'),
      ])
        .then(([modeMod, hudMod, vfxMod]) => {
          const { PracticeSessionController } = modeMod;
          const { PracticeHudController } = hudMod;
          const { PracticeOverlayVfx } = vfxMod;

          const session = new PracticeSessionController();
          const vfx = new PracticeOverlayVfx(this.engine.scene);
          const hud = new PracticeHudController({
            onSelectCourse: (courseId) => {
              session.selectCourse(courseId);
              this.syncPracticeVfxFromSession();
              hud.update(session.getSnapshot());
            },
            onResetRun: () => {
              this.practiceInstantRespawn();
            },
            onSaveCheckpoint: (slot) => {
              this.practiceSaveCheckpoint(slot);
            },
            onRestoreCheckpoint: (slot) => {
              this.practiceRestoreCheckpoint(slot);
            },
            onCycleCheckpoint: (delta) => {
              const cp = session.cycleCheckpoint(delta);
              this.syncPracticeVfxFromSession();
              hud.update(session.getSnapshot());
              if (cp) this.showStudioToast(`ACTIVE CHECKPOINT: ${cp.label}`, 1000);
            },
            onClearCheckpoints: () => {
              session.clearCheckpoints();
              this.syncPracticeVfxFromSession();
              hud.update(session.getSnapshot());
              this.showStudioToast('CLEARED MAP CHECKPOINTS', 1100);
            },
            onToggleArcPreview: () => {
              const enabled = session.toggleArcPreview();
              if (!enabled) vfx.setGrenadeArc(null, performance.now() * 0.001);
              hud.update(session.getSnapshot());
            },
            onInstantRespawn: () => {
              this.practiceInstantRespawn();
            },
            onExitPractice: () => {
              this.exitSoloPractice(true);
            },
          });
          hud.mount(document.body);
          hud.setVisible(false);

          this.practiceSession = session;
          this.practiceVfx = vfx;
          this.practiceHud = hud;
          this.syncPracticeHudKeyLabels();
        })
        .catch((err) => {
          this.practiceLoadPromise = null;
          throw err;
        });
    }
    await this.practiceLoadPromise;
  }

  private isInPlayableSession(): boolean {
    return Boolean(this.joinedRoomId || this.practiceActive);
  }

  private syncPracticeHudKeyLabels(): void {
    if (!this.practiceHud) return;
    const kb = this.dp2Console.keybinds;
    const saveKey = kb.getKeysForExactCommand('practice_save')[0];
    const loadKey = kb.getKeysForExactCommand('practice_load')[0];
    const grenKey = kb.getKeysForExactCommand('+grenade')[0];
    this.practiceHud.setKeyLabels({
      save: saveKey ? formatKeyLabel(saveKey) : 'K',
      load: loadKey ? formatKeyLabel(loadKey) : 'L',
      arc: grenKey ? formatKeyLabel(grenKey) : 'G',
    });
  }

  private syncPracticeVfxFromSession(): void {
    if (!this.practiceActive || !this.practiceSession || !this.practiceVfx) return;
    const activeCourse = this.practiceSession.getActiveCourse();
    this.practiceVfx.setCourse(activeCourse);
    const pb = activeCourse ? this.practiceSession.getPersonalBest(activeCourse.id) : null;
    this.practiceVfx.setGhostTrail(pb?.ghostTrail ?? null);
    this.practiceVfx.setCheckpoints(
      this.practiceSession.listCheckpoints(),
      this.practiceSession.checkpoints.getActiveSlot(this.practiceSession.mapName),
    );
  }

  private clearPracticeQueryFromUrl(): void {
    try {
      const url = new URL(window.location.href);
      if (!url.searchParams.has('practice')) return;
      url.searchParams.delete('practice');
      window.history.replaceState(null, '', url.pathname + url.search);
    } catch {
      // Ignore history restrictions
    }
  }

  private async enterSoloPractice(mapName?: string): Promise<void> {
    this.lobbyInvite.autoSpectate = false;
    this.sound.unlock();
    if (this.demoStudio?.isReplaying()) this.demoStudio.exitReplay();
    if (this.armoryBench?.isOpen()) this.armoryBench.close();
    this.controlsPanel.cancelCapture(true);
    this.sendNeutralSuspendInput();

    // Cleanly leave any live MP session before spinning up local 0ms MatchWorld
    this.net.cancelReconnect();
    this.reconnectBanner.hide();
    this.contactShadows.clear();
    if (this.joinedRoomId) {
      this.userDisconnected = true;
      this.lastSession = null;
      this.pendingAutoRejoin = false;
      this.net.leaveRoom();
      this.voice.reset();
      this.joinedRoomId = null;
      this.activeScrimState = null;
      this.scrimPanel.update(null);
      this.scrimPanel.updateBanner(null);
    }

    const chosenMap =
      mapName ||
      this.mapSelect.value ||
      this.inviteMapName ||
      this.loadedMapName ||
      this.catalog[0]?.name ||
      'pbcup';
    const cat = this.catalog.find((m) => m.name.toLowerCase() === chosenMap.toLowerCase());
    const source = cat?.source ?? (chosenMap === 'builtin_speedball' ? 'builtin' : 'bsp');

    this.lobbyEl.classList.add('hidden');
    this.hudEl.classList.remove('hidden');
    await Promise.all([
      this.ensurePracticeSubsystems(),
      this.ensureMapLoaded(chosenMap, source, {
        curtainMode: 'full',
        modeLabel: 'SOLO PRACTICE',
      }),
    ]);

    if (!this.currentMap || !this.currentCollider || !this.practiceSession || !this.practiceHud || !this.practiceVfx) {
      this.showStudioToast('Unable to load map for Solo Practice', 2400);
      this.lobbyEl.classList.remove('hidden');
      this.hudEl.classList.add('hidden');
      return;
    }

    this.clearRemoteRigs();
    this.killcam.notifyMapSwitch();
    this.spectatorBroadcastHud.renderKillcam(null);
    this.spectatorBroadcastHud.update(null);
    this.gamemodeHud.update(null);
    this.gamemodeVfx.clear();
    this.chatHud.clear();
    this.dp2Hud.reset();
    this.scoreboardHud.setVisible(false);
    this.scoreboardHud.resetDirty();
    this.intermissionVoteOverlayEl.classList.add('hidden');
    this.postmatchHeatmapMountEl?.classList.add('hidden');
    this.elimOverlay.classList.add('hidden');
    this.callvoteBannerEl.classList.add('hidden');
    this.engine.clearIntermissionCamera();
    this.clearLocalPredictedBalls();
    this.contactShadows.clear();
    this.vfx.clearSplats();
    this.visor.clear();
    this.combatFeedback.clearAll();
    this.pickupDiffTracker.reset();
    this.medalCase.reset();
    this.combatFeedbackHud.clear();
    this.cameraJuice.resetSprings();
    this.prevProjIds.clear();
    this.currProjIds.clear();
    this.inputRingCount = 0;

    const pw = new MatchWorld('solo-practice', 'Solo Practice', this.currentMap, 'ctf', {
      ...this.roomSettings,
      publicCtfRounds: undefined,
      smokeGrenadesEnabled: true,
    });
    const callsign = sanitizeCallsign(this.nameInput.value) ?? this.settings.callsign;
    const simPlayer = pw.addPlayer(this.practicePlayerId, callsign, false, 1);
    for (let i = 0; i < SLOT_MARKERS.length; i++) {
      simPlayer.ownedMarkers.add(SLOT_MARKERS[i]);
    }
    pw.spawnPlayer(simPlayer);
    pw.roundCountdownMs = 0;

    this.practiceWorld = pw;
    this.practiceActive = true;
    this.playerId = this.practicePlayerId;
    this.simAccumulator = 0;
    this.lastAliveState = true;
    this.needsSpawnYawSync = false;
    this.yaw = simPlayer.yaw;
    this.pitch = 0;
    this.localPmove.origin[0] = simPlayer.pmove.origin[0];
    this.localPmove.origin[1] = simPlayer.pmove.origin[1];
    this.localPmove.origin[2] = simPlayer.pmove.origin[2];
    this.localPmove.velocity[0] = 0;
    this.localPmove.velocity[1] = 0;
    this.localPmove.velocity[2] = 0;
    this.localPmove.onGround = simPlayer.pmove.onGround;
    this.localPmove.jumpHeld = false;
    this.localPmove.ducked = false;
    this.localPmove.rampSliding = false;
    this.localPmove.crouchSliding = false;
    this.localPmove.eyeHeight = STAND_EYE_Z;
    this.localPmove.stepDeltaZ = 0;
    this.localPmove.waterLevel = 0;
    this.localPmove.waterJumpTime = 0;
    this.prevLocalOrigin[0] = simPlayer.pmove.origin[0];
    this.prevLocalOrigin[1] = simPlayer.pmove.origin[1];
    this.prevLocalOrigin[2] = simPlayer.pmove.origin[2];
    this.prevLocalEye = STAND_EYE_Z;
    this.predictedStep = 0;
    this.localGrenadeEstimate = simPlayer.grenades;
    this.localSmokeEstimate = simPlayer.smokeGrenades;
    this.activeMarker = simPlayer.marker;
    this.activeBarrel = simPlayer.barrel;
    this.fpRig.setMarker(simPlayer.marker, simPlayer.barrel);
    this.fpRig.setHandMode(normalizeHandMode(this.settings.hand));
    this.syncWeaponSlotHighlight(simPlayer.marker);

    const initSnap = pw.buildSnapshot([], []);
    this.latestSnap = initSnap;
    this.lastSnapAtPerfMs = performance.now();
    this.syncPlatTargets(initSnap.plats, this.lastSnapAtPerfMs);
    this.fpTeamColor = getTeamColor(initSnap.teamColors, simPlayer.team);
    this.fpRig.setTeamColor?.(this.fpTeamColor);
    this.syncFlagBaseStatesFromSnap(initSnap, initSnap.players[0]);
    this.syncWorldFlagsFromSnapshot(initSnap);

    this.practiceSession.enter(this.currentMap);
    this.practiceVfx.setEnabled(true);
    this.syncPracticeVfxFromSession();
    this.practiceHud.setVisible(true);
    this.practiceHud.update(this.practiceSession.getSnapshot());
    this.lobbyMenu.setInMatch(true);
    this.playBtn.textContent = 'Resume Practice';
    this.switchMapBtn.classList.remove('hidden');
    this.lastHudDigest = '';
    if (initSnap.players[0]) {
      this.updateHud(initSnap, initSnap.players[0]);
    }
    this.roomChip.textContent = `Solo Practice · ${formatMapLabel(this.currentMap.name)}`;
    this.showStudioToast('Solo Practice Active · [K] Save CP · [L] Load CP', 2600);
    this.requestRawPointerLock();
  }

  private exitSoloPractice(openLobby = true): void {
    if (!this.practiceActive) return;
    this.sendNeutralSuspendInput();
    this.practiceActive = false;
    this.practiceWorld = null;
    this.playerId = null;
    this.latestSnap = null;
    this.lastAliveState = false;
    this.practiceSession?.exit();
    this.practiceHud?.setVisible(false);
    this.practiceVfx?.clear();
    this.practiceVfx?.setEnabled(false);
    this.clearLocalPredictedBalls();
    this.contactShadows.clear();
    this.vfx.clearSplats();
    this.vfx.updateSmokeClouds(undefined, 0, this.engine.camera.position);
    this.pickupDiffTracker.reset();
    this.medalCase.reset();
    this.combatFeedbackHud.clear();
    this.dp2Hud.reset();
    this.clearPracticeQueryFromUrl();

    if (openLobby) {
      if (this.pointerLocked) {
        this.suppressLobbyOnPointerUnlock = true;
        document.exitPointerLock?.();
      }
      this.lobbyMenu.setInMatch(false);
      this.playBtn.textContent = 'Play Now';
      this.lobbyEl.classList.remove('hidden');
      this.hudEl.classList.add('hidden');
      this.renderRoomsListIfDirty();
    }
  }

  private practiceSaveCheckpoint(slot?: number): void {
    if (!this.practiceActive || !this.practiceSession || !this.practiceHud) return;
    const cp = this.practiceSession.saveCheckpoint(
      {
        origin: [this.localPmove.origin[0], this.localPmove.origin[1], this.localPmove.origin[2]],
        yaw: this.yaw,
        pitch: this.pitch,
        velocityZeroed: true,
      },
      slot,
    );
    this.syncPracticeVfxFromSession();
    this.practiceHud.update(this.practiceSession.getSnapshot());
    this.showStudioToast(`SAVED ${cp.label}`, 1100);
  }

  private practiceRestoreCheckpoint(slot?: number): void {
    if (!this.practiceActive || !this.practiceWorld || !this.practiceSession || !this.practiceHud) return;
    const restored = this.practiceSession.restoreCheckpoint(slot);
    if (!restored) {
      this.showStudioToast('NO CHECKPOINT SAVED YET', 1300);
      return;
    }
    const simPlayer = this.practiceWorld.players.get(this.practicePlayerId);
    if (simPlayer) {
      simPlayer.pmove.origin[0] = restored.origin[0];
      simPlayer.pmove.origin[1] = restored.origin[1];
      simPlayer.pmove.origin[2] = restored.origin[2];
      simPlayer.pmove.velocity[0] = 0;
      simPlayer.pmove.velocity[1] = 0;
      simPlayer.pmove.velocity[2] = 0;
      simPlayer.pmove.onGround = false;
      simPlayer.pmove.crouchSliding = false;
      simPlayer.pmove.rampSliding = false;
      simPlayer.pmove.stepDeltaZ = 0;
      simPlayer.yaw = restored.yaw;
      simPlayer.pitch = restored.pitch;
    }
    this.localPmove.origin[0] = restored.origin[0];
    this.localPmove.origin[1] = restored.origin[1];
    this.localPmove.origin[2] = restored.origin[2];
    this.localPmove.velocity[0] = 0;
    this.localPmove.velocity[1] = 0;
    this.localPmove.velocity[2] = 0;
    this.localPmove.onGround = false;
    this.localPmove.crouchSliding = false;
    this.localPmove.rampSliding = false;
    this.localPmove.stepDeltaZ = 0;
    this.prevLocalOrigin[0] = restored.origin[0];
    this.prevLocalOrigin[1] = restored.origin[1];
    this.prevLocalOrigin[2] = restored.origin[2];
    this.yaw = restored.yaw;
    this.pitch = restored.pitch;
    this.predictedStep = 0;
    this.inputRingCount = 0;
    this.cameraJuice.resetSprings();
    this.syncPracticeVfxFromSession();
    this.practiceHud.update(this.practiceSession.getSnapshot());
    this.showStudioToast(`LOADED ${restored.label}`, 900);
  }

  private practiceInstantRespawn(): void {
    if (!this.practiceActive || !this.practiceWorld || !this.practiceSession || !this.practiceHud) return;
    const simPlayer = this.practiceWorld.players.get(this.practicePlayerId);
    if (!simPlayer) return;
    const activeCourse = this.practiceSession.getActiveCourse();
    if (activeCourse) {
      simPlayer.pmove.origin[0] = activeCourse.startOrigin[0];
      simPlayer.pmove.origin[1] = activeCourse.startOrigin[1];
      simPlayer.pmove.origin[2] = activeCourse.startOrigin[2];
      simPlayer.pmove.velocity[0] = 0;
      simPlayer.pmove.velocity[1] = 0;
      simPlayer.pmove.velocity[2] = 0;
      simPlayer.yaw = Math.atan2(
        activeCourse.targetOrigin[1] - activeCourse.startOrigin[1],
        activeCourse.targetOrigin[0] - activeCourse.startOrigin[0],
      );
      simPlayer.pitch = 0;
    } else {
      this.practiceWorld.spawnPlayer(simPlayer);
    }
    this.localPmove.origin[0] = simPlayer.pmove.origin[0];
    this.localPmove.origin[1] = simPlayer.pmove.origin[1];
    this.localPmove.origin[2] = simPlayer.pmove.origin[2];
    this.localPmove.velocity[0] = 0;
    this.localPmove.velocity[1] = 0;
    this.localPmove.velocity[2] = 0;
    this.localPmove.onGround = false;
    this.localPmove.stepDeltaZ = 0;
    this.prevLocalOrigin[0] = simPlayer.pmove.origin[0];
    this.prevLocalOrigin[1] = simPlayer.pmove.origin[1];
    this.prevLocalOrigin[2] = simPlayer.pmove.origin[2];
    this.yaw = simPlayer.yaw;
    this.pitch = 0;
    this.predictedStep = 0;
    this.practiceSession.resetRun();
    this.syncPracticeVfxFromSession();
    this.practiceHud.update(this.practiceSession.getSnapshot());
    this.showStudioToast('COURSE RESET', 900);
  }

  private async loadIntermissionHeatmap(snap: WorldSnapshot, key: string): Promise<void> {
    if (!this.postmatchHeatmapMountEl) return;
    try {
      const resp = await fetch('/api/matches/recent', { headers: { Accept: 'application/json' } });
      if (!resp.ok || this.intermissionHeatmapFetchedKey !== key || !this.isIntermissionVoteActive()) {
        return;
      }
      const data = (await resp.json()) as { matches?: ClientRecentMatchRecord[] };
      const list = Array.isArray(data?.matches) ? data.matches : [];
      const nowMs = Date.now();
      const matched =
        list.find((m) => m.roomId === snap.roomId && m.mapName === snap.mapName && nowMs - m.endedAtMs < 180_000) ??
        list.find((m) => m.mapName === snap.mapName && nowMs - m.endedAtMs < 90_000) ??
        null;
      if (this.intermissionHeatmapFetchedKey !== key || !this.isIntermissionVoteActive()) {
        return;
      }
      if (matched) {
        if (!this.intermissionHeatmap) {
          const { MatchHeatmapCardController } = await this.loadMatchHeatmapModule();
          this.intermissionHeatmap = new MatchHeatmapCardController(this.postmatchHeatmapMountEl, {
            mode: 'compact',
            endpoint: '/api/matches/recent',
            onCopyRecap: () => {
              this.showStudioToast('Copied Discord Match Recap!', 1800);
            },
            onCopyMatchLink: (match) => {
              this.showStudioToast(`Copied Match Link: ?match=${match.matchId}`, 1900);
            },
          });
        }
        if (this.intermissionHeatmapFetchedKey !== key || !this.isIntermissionVoteActive()) {
          return;
        }
        this.intermissionHeatmap.renderMatch(matched);
        this.postmatchHeatmapMountEl.classList.remove('hidden');
      } else {
        this.postmatchHeatmapMountEl.classList.add('hidden');
      }
    } catch {
      this.postmatchHeatmapMountEl.classList.add('hidden');
    }
  }

  /**
   * P1-01: Sends one explicit neutral input packet and clears held keys/latches BEFORE
   * suspending live gameplay input (menu, Armory, Replay, chat, console, pointer unlock, blur).
   */
  private sendNeutralSuspendInput(): void {
    this.voice.release();
    // A delayed relock after closing chat must not steal the cursor from the pause menu.
    this.pointerLockGuard.clearPending();
    this.keys.clear();
    this.pressedQ2Keys.clear();
    this.inputState.resetAll();
    this.cancelGrenadeCook();
    this.scoreboardHud.setVisible(false);

    if (this.joinedRoomId && this.net.isConnected() && !this.isDemoReplaying()) {
      const slotIdx = (this.inputRingHead + this.inputRingCount) & (INPUT_POOL_CAP - 1);
      if (this.inputRingCount < INPUT_POOL_CAP) {
        this.inputRingCount++;
      } else {
        this.inputRingHead = (this.inputRingHead + 1) & (INPUT_POOL_CAP - 1);
      }
      const pkt = this.inputPool[slotIdx];
      pkt.seq = ++this.inputSeq;
      pkt.dtMs = Math.round(SIM_DT * 1000);
      pkt.forward = 0;
      pkt.right = 0;
      pkt.yaw = this.yaw;
      pkt.pitch = this.pitch;
      pkt.jump = false;
      pkt.crouch = false;
      pkt.fire = false;
      pkt.hand = undefined;
      pkt.marker = this.activeMarker;
      pkt.throwGrenade = false;
      pkt.grenadeCookMs = 0;
      pkt.throwSmoke = false;
      this.net.sendInput(pkt);
    }
  }

  /**
   * P1-05: Zero-GC pooled dynamic collider list (interpolated func_plats + func_doors + intact func_breakables)
   * passed into client `stepPmove()` prediction and server reconciliation!
   */
  private refreshDynamicColliderBoxes(): readonly PlatColliderBox[] {
    let outIdx = 0;
    const acquireBox = (): PlatColliderBox => {
      let box = this.dynamicColliderPool[outIdx];
      if (!box) {
        box = {
          id: '',
          mins: [0, 0, 0],
          maxs: [0, 0, 0],
          velocityZ: 0,
        };
        this.dynamicColliderPool[outIdx] = box;
      }
      outIdx++;
      return box;
    };

    const spanSec = Math.max(0.01, (this.currPlatSnapAtPerfMs - this.prevPlatSnapAtPerfMs) * 0.001);
    for (let i = 0; i < this.interpPlats.length; i++) {
      const p = this.interpPlats[i];
      const tr = this.platTracks[i];
      const box = acquireBox();
      box.id = p.id;
      box.mins[0] = p.mins[0];
      box.mins[1] = p.mins[1];
      box.mins[2] = p.mins[2] + p.zOffset;
      box.maxs[0] = p.maxs[0];
      box.maxs[1] = p.maxs[1];
      box.maxs[2] = p.maxs[2] + p.zOffset;
      box.velocityZ = tr ? (tr.nextZ - tr.prevZ) / spanSec : 0;
    }

    const doors = this.latestSnap?.doors;
    if (doors && doors.length > 0) {
      for (let i = 0; i < doors.length; i++) {
        const d = doors[i];
        const box = acquireBox();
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

    const breakables = this.latestSnap?.breakables;
    if (breakables && breakables.length > 0) {
      for (let i = 0; i < breakables.length; i++) {
        const b = breakables[i];
        if (b.broken) continue;
        const box = acquireBox();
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

  private reapplyTeamPalettes(): void {
    const snap = this.latestSnap;
    if (!snap) return;
    const localTeam = this.getLocalPlayerSnap(snap)?.team ?? 0;
    for (const rem of this.remotes.values()) {
      rem.rig.applyTeamPalette?.(
        rem.team,
        localTeam,
        snap.teamColors,
        this.settings.teamPaletteMode,
        this.settings.highContrastRim,
      );
    }
  }

  private createPrivateScrim(opts?: { slug?: string; botsEnabled?: boolean }): void {
    if (!this.lobbyInvite.allowsPublicJoin()) {
      this.showStudioToast('Clear the current invite before creating another scrim.', 2400);
      return;
    }
    this.lobbyInvite.autoSpectate = false;
    if (this.practiceActive) this.exitSoloPractice(false);
    this.sound.unlock();
    const callsign = this.nameInput.value.trim().slice(0, 18) || generateDefaultCallsign();
    if (callsign !== this.settings.callsign) {
      this.settings.callsign = callsign;
      saveSettings(this.settings);
    }
    this.userDisconnected = false;
    const mapName = this.mapSelect.value || this.loadedMapName || 'pbcup';
    const mode = this.selectedMode;
    // Set up the private seat directly. Joining a public match first leaves a phantom recap row.
    if (!this.net.isConnected()) this.net.connect();
    this.net.createScrim({
      name: callsign,
      slug: opts?.slug,
      mapName,
      mode,
      botsEnabled: opts?.botsEnabled ?? false,
    });
    this.showStudioToast('CREATING PRIVATE SCRIM...', 1800);
  }

  private clearArmoryQueryFromUrl(): void {
    try {
      const url = new URL(window.location.href);
      if (!url.searchParams.has('armory')) return;
      url.searchParams.delete('armory');
      window.history.replaceState(null, '', url.pathname + url.search);
    } catch {
      // Ignore history restrictions
    }
  }

  private applyArmoryFinish(finishId: string): void {
    if (!isAnodizedFinishId(finishId)) return;
    this.settings.armoryFinish = finishId;
    this.fpRig.setFinish?.(finishId);
    this.armoryBench?.setFinish(finishId);
    this.lobbyMenu.setArmoryOptions(this.settings.armoryFinish, this.settings.weaponStyle);
    saveSettings(this.settings);
  }

  private applyWeaponStyle(style: FirstPersonVisualStyle): void {
    if (!isWeaponVisualStyle(style)) return;
    this.settings.weaponStyle = style;
    this.fpRig.setVisualStyle?.(style);
    this.fpRig.setHandMode(normalizeHandMode(this.settings.hand));
    this.armoryBench?.setVisualStyle(style);
    this.lobbyMenu.setArmoryOptions(this.settings.armoryFinish, this.settings.weaponStyle);
    saveSettings(this.settings);
  }

  private async openArmoryBench(): Promise<void> {
    if (this.armoryBench?.isOpen()) return;
    this.sound.unlock();
    this.sendNeutralSuspendInput();
    this.dp2Console.close();
    this.chatHud.closeInput();
    if (this.pointerLocked) {
      this.suppressLobbyOnPointerUnlock = true;
      document.exitPointerLock?.();
    }
    try {
      const bench = await this.ensureArmoryBench();
      if (bench.isOpen()) return;
      this.lobbyEl.classList.add('hidden');
      bench.open({
        marker: this.activeMarker,
        barrel: this.activeBarrel,
        finish: this.settings.armoryFinish,
        teamColor: this.fpTeamColor ?? 'blue',
        visualStyle: this.settings.weaponStyle,
      });
      this.engine.setArmoryRenderOverride((renderer) => {
        bench.render(renderer, this.cachedViewportW, this.cachedViewportH);
      });
    } catch {
      this.showStudioToast('Unable to open Armory Bench', 2200);
    }
  }

  private clearDemoQueryFromUrl(): void {
    try {
      const url = new URL(window.location.href);
      if (!url.searchParams.has('demo') && !url.searchParams.has('watch')) return;
      url.searchParams.delete('demo');
      url.searchParams.delete('watch');
      url.searchParams.delete('t');
      url.searchParams.delete('cam');
      window.history.replaceState(null, '', url.pathname + url.search);
    } catch {
      // Ignore history restrictions
    }
  }

  private async refreshServerDemos(): Promise<void> {
    try {
      const { fetchServerDemos } = await import('./replay/index.js');
      const res = await fetchServerDemos();
      this.lobbyMenu.setServerDemos(res.demos, res.pballMounted);
    } catch {
      this.lobbyMenu.setServerDemos([], false);
      this.lobbyMenu.setReplaysStatus('Server demo catalog unavailable — drop a local .dm2 or .dp3demo above.', 'warn');
    }
  }

  private async launchServerDemo(demo: DemoCatalogEntry): Promise<void> {
    if (this.practiceActive) this.exitSoloPractice(false);
    this.reconnectBanner.hide();
    if (!this.joinedRoomId) {
      this.pendingAutoRejoin = false;
      this.net.cancelReconnect();
    }
    this.sound.unlock();
    const label = formatDemoDisplayTitle(demo.name || demo.filename);
    const mapHint = demo.mapName ? ` · ${demo.mapName}` : '';
    if (demo.mapName) {
      this.activeReplayMapName = demo.mapName;
      this.mapChip.textContent = `${formatMapLabel(demo.mapName)} · Replay`;
    }
    this.lobbyEl.classList.add('hidden');
    this.hudEl.classList.remove('hidden');
    this.showStudioToast(`Loading ${label}${mapHint}...`, 4000);
    try {
      const studio = await this.ensureDemoStudio();
      const header = await studio.loadDemoUrl(demo.url, {
        filename: demo.filename,
        autoPlay: false,
        showUi: true,
        skipWarmup: true,
      });
      this.activeReplayTitle = label;
      this.roomChip.textContent = `Replay · ${label}`;
      const targetMap = header.mapName || demo.mapName;
      if (targetMap) {
        this.activeReplayMapName = targetMap;
        this.mapChip.textContent = `${formatMapLabel(targetMap)} · Replay`;
        const cat = this.catalog.find((m) => m.name === targetMap);
        const source = cat?.source ?? (targetMap === 'builtin_speedball' ? 'builtin' : 'bsp');
        await this.ensureMapLoaded(targetMap, source, {
          curtainMode: 'full',
          isDemo: true,
          demoName: label,
        });
        this.mapChip.textContent = `${formatMapLabel(targetMap)} · Replay`;
      }
      this.demoAudio?.notifySeek();
      studio.player.play();
      studio.ui.syncFromPlayer();
      this.showStudioToast(`Watching ${label}${targetMap ? ` · ${targetMap}` : ''}`, 2400);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to load replay';
      this.lobbyMenu.setReplaysStatus(`Failed to load ${label}: ${msg}`, 'error');
      if (!this.joinedRoomId) {
        this.lobbyEl.classList.remove('hidden');
        this.hudEl.classList.add('hidden');
      }
      this.showStudioToast(`Demo failed: ${msg}`, 2800);
    }
  }

  private async launchDemoFile(file: File): Promise<void> {
    if (this.practiceActive) this.exitSoloPractice(false);
    this.reconnectBanner.hide();
    if (!this.joinedRoomId) {
      this.pendingAutoRejoin = false;
      this.net.cancelReconnect();
    }
    this.sound.unlock();
    const label = formatDemoDisplayTitle(file.name);
    this.lobbyEl.classList.add('hidden');
    this.hudEl.classList.remove('hidden');
    this.showStudioToast(`Loading ${label}...`, 4000);
    try {
      const studio = await this.ensureDemoStudio();
      const header = await studio.loadDemoFile(file, {
        filename: file.name,
        autoPlay: false,
        showUi: true,
        skipWarmup: true,
      });
      if (header.mapName) {
        this.activeReplayMapName = header.mapName;
        this.mapChip.textContent = `${formatMapLabel(header.mapName)} · Replay`;
        const cat = this.catalog.find((m) => m.name === header.mapName);
        const source = cat?.source ?? (header.mapName === 'builtin_speedball' ? 'builtin' : 'bsp');
        await this.ensureMapLoaded(header.mapName, source, {
          curtainMode: 'full',
          isDemo: true,
          demoName: label,
        });
        this.mapChip.textContent = `${formatMapLabel(header.mapName)} · Replay`;
      }
      this.demoAudio?.notifySeek();
      studio.player.play();
      studio.ui.syncFromPlayer();
      this.showStudioToast(`Watching ${label}`, 2400);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Invalid replay file';
      this.lobbyMenu.setReplaysStatus(`Failed to load ${file.name}: ${msg}`, 'error');
      if (!this.joinedRoomId) {
        this.lobbyEl.classList.remove('hidden');
        this.hudEl.classList.add('hidden');
      }
      this.showStudioToast(`Demo failed: ${msg}`, 2800);
    }
  }

  private async launchDemoDeepLink(search: string, filenameHint: string): Promise<void> {
    this.reconnectBanner.hide();
    if (!this.joinedRoomId) {
      this.pendingAutoRejoin = false;
      this.net.cancelReconnect();
    }
    this.lobbyEl.classList.add('hidden');
    this.hudEl.classList.remove('hidden');
    const cleanLabel = formatDemoDisplayTitle(filenameHint);
    this.showStudioToast(`Loading ${cleanLabel}...`, 5000);
    try {
      const [replayMod, studio] = await Promise.all([
        import('./replay/index.js'),
        this.ensureDemoStudio(),
      ]);
      const link = replayMod.parseDemoDeepLink(search);
      if (!link) throw new Error('Invalid replay link');
      // Hold playback paused while map & shaders warm so viewers land on the exact highlight frame
      const header = await studio.loadDeepLink(link, {
        autoPlay: false,
        showUi: true,
      });
      this.activeReplayTitle = cleanLabel;
      this.roomChip.textContent = `Replay · ${cleanLabel}`;
      if (header.mapName) {
        this.activeReplayMapName = header.mapName;
        this.mapChip.textContent = `${formatMapLabel(header.mapName)} · Replay`;
        const cat = this.catalog.find((m) => m.name === header.mapName);
        const source = cat?.source ?? (header.mapName === 'builtin_speedball' ? 'builtin' : 'bsp');
        await this.ensureMapLoaded(header.mapName, source, {
          curtainMode: 'full',
          isDemo: true,
          demoName: cleanLabel,
        });
        this.mapChip.textContent = `${formatMapLabel(header.mapName)} · Replay`;
      }
      this.demoAudio?.notifySeek();
      studio.player.play();
      studio.ui.syncFromPlayer();
      this.showStudioToast(
        `Playing ${cleanLabel}${header.mapName ? ` · ${header.mapName}` : ''}`,
        2600,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Replay not found';
      this.clearDemoQueryFromUrl();
      this.lobbyEl.classList.remove('hidden');
      this.hudEl.classList.add('hidden');
      this.lobbyMenu.setActiveTab('replays');
      this.lobbyMenu.setReplaysStatus(`Could not load "${filenameHint}": ${msg}`, 'error');
      this.showStudioToast(`Demo link failed: ${msg}`, 3200);
      const fallback = this.catalog[0];
      if (fallback) {
        await this.ensureMapLoaded(fallback.name, fallback.source, { curtainMode: 'prewarm' });
      }
    }
  }

  private handleTeamSwitchChoice(choice: TeamSwitchChoice): void {
    if (!this.joinedRoomId) return;
    this.killcam.notifyTeamSwitch();
    this.spectatorBroadcastHud.renderKillcam(null);
    const target = toJoinTeamTarget(choice);
    this.net.joinTeam(target);
    this.scoreboardHud.setVisible(false);
    this.scoreboardHud.resetDirty();
    const label =
      choice === 'spectate'
        ? 'SPECTATING'
        : choice === 'auto'
          ? 'AUTO-BALANCED TEAM'
          : `JOINING TEAM ${choice}`;
    this.showStudioToast(label, 1400);
    if (!this.lobbyEl.classList.contains('hidden')) {
      this.lobbyEl.classList.add('hidden');
      this.hudEl.classList.remove('hidden');
    }
    if (choice === 'spectate' && this.pointerLocked) {
      this.suppressLobbyOnPointerUnlock = true;
      document.exitPointerLock?.();
    } else if (choice !== 'spectate' && !this.pointerLocked && !this.isIntermissionVoteActive()) {
      this.requestRawPointerLock();
    }
  }

  private handleConsoleTeamCommand(choice: ConsoleTeamChoice): string | void {
    if (!this.joinedRoomId) return 'Join a match first to switch teams.';
    this.killcam.notifyTeamSwitch();
    this.spectatorBroadcastHud.renderKillcam(null);
    if (choice === 'auto') {
      this.net.joinTeam('auto');
      return 'Joined auto-balanced team.';
    }
    if (choice === 'spectate' || choice === 'obs') {
      this.net.joinTeam(0);
      return 'Switched to Spectators.';
    }
    if (choice === '1' || choice === '2' || choice === '3' || choice === '4') {
      const id = Number(choice) as TeamId;
      this.net.joinTeam(id);
      return `Requested Team ${id}.`;
    }
    const colors = this.latestSnap?.teamColors;
    const teamIds: readonly TeamId[] = [1, 2, 3, 4];
    for (let i = 0; i < teamIds.length; i++) {
      const tid = teamIds[i];
      if (colors && getTeamColor(colors, tid) === choice) {
        this.net.joinTeam(tid);
        return `Requested ${choice.toUpperCase()} team (Team ${tid}).`;
      }
    }
    const fallbackMap: Record<'red' | 'blue' | 'yellow' | 'purple', TeamId> = {
      red: 1,
      blue: 2,
      yellow: 3,
      purple: 4,
    };
    const tid = fallbackMap[choice];
    this.net.joinTeam(tid);
    return `Requested ${choice.toUpperCase()} team.`;
  }

  private handleConsoleDropGear(kind: ConsoleDropGearKind): string | void {
    if (!this.joinedRoomId) return 'Join a match first to drop gear.';
    if (kind === 'emptyco2') {
      this.net.emptyCo2();
      return 'Emptying CO2 tank / swapping spare...';
    }
    const wireKind: DropItemKind = kind === 'gun' ? 'gun' : kind === 'flag' ? 'flag' : 'co2';
    this.net.dropItem(wireKind);
    return `Dropped ${kind}.`;
  }

  private buildScoreboardInput(snap: WorldSnapshot): ScoreboardInput {
    return {
      mapName: snap.mapName,
      mapTitle: snap.mapTitle,
      mode: snap.mode,
      activeTeamCount: snap.activeTeamCount,
      scores: snap.scores,
      teamColors: snap.teamColors,
      aliveCounts: snap.aliveCounts,
      mvpId: snap.mvpId,
      players: snap.players,
      localPlayerId: this.playerId,
      followedPlayerId: this.lastChaseTargetId,
      roomId: snap.roomId,
      matchTimeRemainingMs: snap.matchTimeRemainingMs,
      roundNumber: snap.roundNumber,
      backendLabel: this.engine.backendLabel,
      netModeLabel: 'Live Match',
    };
  }

  private syncPauseTeamSwitchBar(): void {
    if (!this.joinedRoomId || !this.latestSnap) return;
    this.scoreboardHud.updatePauseTeamSwitchBar(this.buildScoreboardInput(this.latestSnap));
  }

  private applySavedSettingsToUi(): void {
    this.nameInput.value = this.settings.callsign;
    this.mouseSensRad = BASE_MOUSE_SENS * this.settings.sensitivity;
    this.sensSlider.value = this.settings.sensitivity.toFixed(2);
    this.sensValEl.textContent = `${this.settings.sensitivity.toFixed(2)}×`;
    if (this.invertMouseToggle) this.invertMouseToggle.checked = this.settings.invertMouse;
    if (this.toggleCrouchToggle) this.toggleCrouchToggle.checked = this.settings.toggleCrouch;
    this.inputState.setToggleCrouch(this.settings.toggleCrouch);

    const handMode = normalizeHandMode(this.settings.hand);
    this.settings.hand = handMode;
    if (this.handSelect) this.handSelect.value = String(handMode);
    this.fpRig?.setHandMode(handMode);

    const gamma = clampEngineGamma(this.settings.gamma);
    this.settings.gamma = gamma;
    if (this.gammaSlider) this.gammaSlider.value = gamma.toFixed(2);
    if (this.gammaValEl) this.gammaValEl.textContent = `${gamma.toFixed(2)}×`;
    this.engine.setGamma(gamma);

    this.fovSlider.value = String(this.settings.fov);
    this.fovValEl.textContent = `${this.settings.fov}°`;
    this.engine.setFov(this.settings.fov);
    this.cameraJuice.setBaseFovDeg(this.settings.fov);
    this.cameraJuice.setFeelMode(this.settings.cameraFeel);
    this.cameraJuice.setSpeedFovEnabled(this.settings.speedFov);
    if (this.cameraFeelSelect) this.cameraFeelSelect.value = this.settings.cameraFeel;
    if (this.speedFovToggle) this.speedFovToggle.checked = this.settings.speedFov;
    this.objectiveHud.setMode(this.settings.hudWaypoints);
    if (this.hudWaypointsSelect) this.hudWaypointsSelect.value = this.settings.hudWaypoints;
    if (this.teamPaletteSelect) this.teamPaletteSelect.value = this.settings.teamPaletteMode;
    if (this.clarityRimToggle) this.clarityRimToggle.checked = this.settings.highContrastRim;

    const volPct = Math.round(this.settings.volume * 100);
    this.volSlider.value = String(volPct);
    this.volValEl.textContent = `${volPct}%`;
    this.sound.setMasterVolume(this.settings.volume);

    if (this.atmosphereSelect) this.atmosphereSelect.value = this.settings.atmosphere;
    if (this.weatherSelect) this.weatherSelect.value = this.settings.weather;
    const ambPct = Math.round(this.settings.ambientVolume * 100);
    if (this.ambientVolSlider) this.ambientVolSlider.value = String(ambPct);
    if (this.ambientVolValEl) this.ambientVolValEl.textContent = `${ambPct}%`;
    if (this.killcamToggle) this.killcamToggle.checked = this.settings.killcam;
    this.mapSoundscape?.setVolume(this.settings.ambientVolume);
    this.killcam?.setEnabled(this.settings.killcam);

    this.engine.preset = this.settings.preset;
    this.syncVisualQualityPresets(this.settings.preset);
    this.syncPresetButtons(this.settings.preset);
    this.syncPresetHeaderLabel();
    this.frametimeWrap.classList.toggle('hidden', !this.settings.showGraph);
    this.dynamicChToggle.checked = this.settings.dynamicCrosshair;

    if (this.inviteMode) {
      this.setSelectedMode(this.inviteMode);
    } else {
      this.setSelectedMode(this.selectedMode);
    }
    this.syncInviteBanner();
  }

  private setSelectedMode(mode: GameMode): void {
    this.selectedMode = mode;
    if (this.modeSelect.value !== mode) {
      this.modeSelect.value = mode;
    }
    for (let i = 0; i < this.modeBtns.length; i++) {
      const btn = this.modeBtns[i];
      btn.classList.toggle('active', btn.dataset.mode === mode);
    }
  }

  private getCurrentRoomMode(): GameMode {
    return this.latestSnap?.mode ?? this.activeRoomMode;
  }

  private dispatchRoomMapOrModeSwitch(mapName: string, mode: GameMode): void {
    const targetMap = mapName || this.loadedMapName || this.mapSelect.value || 'pbcup';
    const now = performance.now();
    const key = `${targetMap}|${mode}`;
    if (key === this.lastSwitchDispatchKey && now - this.lastSwitchDispatchPerfMs < 250) {
      return;
    }
    this.lastSwitchDispatchKey = key;
    this.lastSwitchDispatchPerfMs = now;
    this.net.send({ type: 'switch_map', mapName: targetMap, mode });
    this.lobbyEl.classList.add('hidden');
    this.hudEl.classList.remove('hidden');
    this.resumePointerLock();
  }

  private syncRoomSettingsUi(): void {
    if (this.lagCompSelect.value !== this.roomSettings.lagCompMode) {
      this.lagCompSelect.value = this.roomSettings.lagCompMode;
    }
    if (this.physicsSelect.value !== this.roomSettings.physicsPreset) {
      this.physicsSelect.value = this.roomSettings.physicsPreset;
    }
    if (this.rulesetSelect.value !== this.roomSettings.ruleset) {
      this.rulesetSelect.value = this.roomSettings.ruleset;
    }
  }

  private applyAuthoritativeRoomSettings(settings?: Partial<RoomSettings>): void {
    if (!settings) return;
    this.roomSettings = normalizeRoomSettings(settings, this.roomSettings);
    this.syncRoomSettingsUi();
  }

  private onRoomPresetSelectChange(): void {
    const lagCompMode = this.lagCompSelect.value as LagCompMode;
    const physicsPreset = this.physicsSelect.value as PhysicsPresetId;
    const ruleset = this.rulesetSelect.value as RulesetId;
    const next = normalizeRoomSettings(
      {
        lagCompMode,
        lagCompMaxMs: 40,
        physicsPreset,
        ruleset,
      },
      this.roomSettings,
    );
    this.roomSettings = next;
    this.syncRoomSettingsUi();
    if (this.joinedRoomId) {
      this.net.send({ type: 'update_settings', settings: { ...next } });
    } else {
      this.pendingNewRoomSettings = { ...next };
    }
  }

  private syncInviteBanner(): void {
    this.lobbyEl.toggleAttribute('data-private-invite', !this.joinedRoomId && Boolean(this.lobbyInvite.scrimSlug || this.lobbyInvite.invalid));
    if (this.lobbyInvite.invalid && !this.joinedRoomId) {
      this.inviteText.textContent = 'Invalid private scrim invite. Clear it to play publicly.';
      this.inviteBanner.classList.remove('hidden');
      this.playBtn.textContent = 'Invalid Scrim Invite';
    } else if (this.lobbyInvite.scrimSlug && !this.joinedRoomId) {
      this.inviteText.textContent = this.lobbyInvite.rejection
        ? `Private Scrim · ${this.lobbyInvite.rejection}`
        : `Private Scrim · Ready to join #${this.lobbyInvite.scrimSlug}`;
      this.inviteBanner.classList.remove('hidden');
      this.playBtn.textContent = `Join Scrim #${this.lobbyInvite.scrimSlug}`;
    } else if (this.inviteRoomId && !this.joinedRoomId) {
      const mapSuffix = this.inviteMapName ? ` (${formatMapLabel(this.inviteMapName)})` : '';
      this.inviteText.textContent = `Invite Link · Ready to join ${this.inviteRoomId.toUpperCase()}${mapSuffix}`;
      this.inviteBanner.classList.remove('hidden');
      this.playBtn.textContent = `Join ${this.inviteRoomId.toUpperCase()}`;
    } else {
      this.inviteBanner.classList.add('hidden');
      if (!this.joinedRoomId) {
        this.playBtn.textContent = 'Play Now';
      }
    }
  }

  private syncPresetButtons(preset: QualityPreset): void {
    for (let i = 0; i < this.presetBtns.length; i++) {
      const btn = this.presetBtns[i];
      btn.classList.toggle('active', btn.dataset.preset === preset);
    }
  }

  private getModeTag(): string {
    return formatPresetLabel(this.engine.preset, this.engine.gtaoEnabled);
  }

  private syncPresetHeaderLabel(): void {
    updateText(this.frametimeModeEl, this.getModeTag());
  }

  private syncVisualQualityPresets(preset: QualityPreset): void {
    this.blitzView?.setLow(preset === 'raw');
    (
      this.pickups as WorldPickupsSystem & { setQualityPreset?: (p: QualityPreset) => void }
    ).setQualityPreset?.(preset);
    (
      this.vfx as PaintVfxSystem & { setQualityPreset?: (p: QualityPreset) => void }
    ).setQualityPreset?.(preset);
    this.vfx.setSmokePreset(preset);
    this.droppedGear.setPreset(preset);
  }

  private hideLegacyCrosshairLines(): void {
    // Keep #crosshair + #hitmarker intact while letting dp2Console.crosshair render the sole crosshair!
    this.chTopEl.style.display = 'none';
    this.chBottomEl.style.display = 'none';
    this.chLeftEl.style.display = 'none';
    this.chRightEl.style.display = 'none';
    const dot = document.querySelector<HTMLElement>('#crosshair .ch-dot');
    if (dot) dot.style.display = 'none';
  }

  private syncSettingsToCvars(): void {
    const cv = this.dp2Console.cvars;
    cv.set('fov', this.settings.fov, { silent: true });
    cv.set('sensitivity', this.settings.sensitivity, { silent: true });
    cv.set('m_invert', this.settings.invertMouse, { silent: true });
    const curMPitch = cv.getNumber('m_pitch') ?? DEFAULT_Q2_M_PITCH;
    const absMPitch = Math.abs(curMPitch) >= 0.001 ? Math.abs(curMPitch) : DEFAULT_Q2_M_PITCH;
    cv.set('m_pitch', this.settings.invertMouse ? -absMPitch : absMPitch, { silent: true });
    cv.set('hand', this.settings.hand, { silent: true });
    cv.set('r_gamma', this.settings.gamma, { silent: true });
    cv.set('cl_toggle_crouch', this.settings.toggleCrouch, { silent: true });
    cv.set('name', this.settings.callsign, { silent: true });
    cv.set('cl_showfps', this.settings.showGraph, { silent: true });
    cv.set('cl_camera_feel', this.settings.cameraFeel, { silent: true });
    cv.set('cl_speed_fov', this.settings.speedFov, { silent: true });
    cv.set('hud_waypoints', this.settings.hudWaypoints, { silent: true });
    cv.set('cl_killcam', this.settings.killcam, { silent: true });
    cv.set('r_preset', this.engine.preset, { silent: true });
    cv.set('r_gtao', this.engine.gtaoEnabled, { silent: true });
    cv.set('r_atmosphere', this.settings.atmosphere, { silent: true });
    cv.set('r_weather', this.settings.weather, { silent: true });
    cv.set('s_volume', this.settings.volume, { silent: true });
    cv.set('s_ambient_volume', this.settings.ambientVolume, { silent: true });
    cv.set('sv_lagcomp_mode', this.roomSettings.lagCompMode, { silent: true });
    cv.set('sv_physics_preset', this.roomSettings.physicsPreset, { silent: true });
    cv.set('sv_ruleset', this.roomSettings.ruleset, { silent: true });
  }

  private applyConsoleCvarChange(name: string, value: number | boolean | string): void {
    switch (name) {
      case 'fov': {
        const fov = clampNum(Math.round(Number(value)), 75, 125);
        this.settings.fov = clampNum(fov, 80, 115);
        this.fovSlider.value = String(this.settings.fov);
        this.fovValEl.textContent = `${fov}°`;
        this.cameraJuice.setBaseFovDeg(fov);
        this.engine.setFov(fov);
        saveSettings(this.settings);
        break;
      }
      case 'sensitivity': {
        const val = clampNum(Number(value), 0.1, 10.0);
        this.settings.sensitivity = clampNum(val, UI_SENS_MIN, UI_SENS_MAX);
        this.mouseSensRad = BASE_MOUSE_SENS * val;
        this.sensSlider.value = this.settings.sensitivity.toFixed(2);
        this.sensValEl.textContent = `${val.toFixed(2)}×`;
        saveSettings(this.settings);
        break;
      }
      case 'hand': {
        const handMode = normalizeHandMode(value);
        this.settings.hand = handMode;
        if (this.handSelect) this.handSelect.value = String(handMode);
        this.fpRig.setHandMode(handMode);
        saveSettings(this.settings);
        break;
      }
      case 'r_gamma': {
        const gamma = clampEngineGamma(Number(value));
        this.settings.gamma = gamma;
        if (this.gammaSlider) this.gammaSlider.value = gamma.toFixed(2);
        if (this.gammaValEl) this.gammaValEl.textContent = `${gamma.toFixed(2)}×`;
        this.engine.setGamma(gamma);
        saveSettings(this.settings);
        break;
      }
      case 'cl_toggle_crouch': {
        const enabled = Boolean(value);
        this.settings.toggleCrouch = enabled;
        if (this.toggleCrouchToggle) this.toggleCrouchToggle.checked = enabled;
        this.inputState.setToggleCrouch(enabled);
        saveSettings(this.settings);
        break;
      }
      case 'm_invert': {
        const enabled = Boolean(value);
        this.settings.invertMouse = enabled;
        if (this.invertMouseToggle) this.invertMouseToggle.checked = enabled;
        const curPitch = this.dp2Console.cvars.getNumber('m_pitch') ?? DEFAULT_Q2_M_PITCH;
        const absPitch = Math.abs(curPitch) >= 0.001 ? Math.abs(curPitch) : DEFAULT_Q2_M_PITCH;
        this.dp2Console.cvars.set('m_pitch', enabled ? -absPitch : absPitch, {
          silent: true,
          archive: true,
        });
        saveSettings(this.settings);
        break;
      }
      case 'm_pitch': {
        const pitchVal = Number(value);
        if (Number.isFinite(pitchVal)) {
          const enabled = pitchVal < 0;
          this.settings.invertMouse = enabled;
          if (this.invertMouseToggle) this.invertMouseToggle.checked = enabled;
          this.dp2Console.cvars.set('m_invert', enabled, { silent: true, archive: true });
          saveSettings(this.settings);
        }
        break;
      }
      case 'name': {
        if (this.nameInput.readOnly) {
          this.dp2Console.cvars.set('name', this.nameInput.value, { silent: true });
          break;
        }
        const cleaned = sanitizeCallsign(String(value)) ?? this.settings.callsign;
        this.settings.callsign = cleaned;
        this.nameInput.value = cleaned;
        saveSettings(this.settings);
        break;
      }
      case 'cl_showfps': {
        const show = Boolean(value);
        this.settings.showGraph = show;
        this.frametimeWrap.classList.toggle('hidden', !show);
        saveSettings(this.settings);
        break;
      }
      case 'cl_playtest_hud': {
        this.playtestHud.setEnabled(Boolean(value));
        break;
      }
      case 'cl_camera_feel': {
        const mode: CameraFeelMode =
          value === 'pure_q2' || value === 'subtle' || value === 'esports_full' ? value : 'esports_full';
        this.settings.cameraFeel = mode;
        this.cameraJuice.setFeelMode(mode);
        if (this.cameraFeelSelect) this.cameraFeelSelect.value = mode;
        this.engine.setFov(this.cameraJuice.output.effectiveFovDeg);
        saveSettings(this.settings);
        break;
      }
      case 'cl_speed_fov': {
        const enabled = Boolean(value);
        this.settings.speedFov = enabled;
        this.cameraJuice.setSpeedFovEnabled(enabled);
        if (this.speedFovToggle) this.speedFovToggle.checked = enabled;
        this.engine.setFov(this.cameraJuice.output.effectiveFovDeg);
        saveSettings(this.settings);
        break;
      }
      case 'hud_waypoints': {
        const mode = normalizeObjectiveHudMode(value);
        this.settings.hudWaypoints = mode;
        this.objectiveHud.setMode(mode);
        if (this.hudWaypointsSelect) this.hudWaypointsSelect.value = mode;
        saveSettings(this.settings);
        break;
      }
      case 'cl_killcam': {
        const enabled = Boolean(value);
        this.settings.killcam = enabled;
        this.killcam.setEnabled(enabled);
        if (!enabled) this.spectatorBroadcastHud.renderKillcam(null);
        if (this.killcamToggle) this.killcamToggle.checked = enabled;
        saveSettings(this.settings);
        break;
      }
      case 'r_atmosphere': {
        const preset: AtmospherePresetId = isAtmospherePresetId(value) ? value : 'default';
        this.settings.atmosphere = preset;
        if (this.atmosphereSelect) this.atmosphereSelect.value = preset;
        this.selectAtmosphere();
        saveSettings(this.settings);
        break;
      }
      case 'r_weather': {
        const weather: WeatherModeId = isWeatherModeId(value) ? value : 'off';
        this.settings.weather = weather;
        if (this.weatherSelect) this.weatherSelect.value = weather;
        this.atmosphere.setWeather(weather);
        void this.mapSoundscape.setWeather(weather);
        saveSettings(this.settings);
        break;
      }
      case 's_ambient_volume': {
        const vol = clampNum(Number(value), 0, 1);
        this.settings.ambientVolume = vol;
        const pct = Math.round(vol * 100);
        if (this.ambientVolSlider) this.ambientVolSlider.value = String(pct);
        if (this.ambientVolValEl) this.ambientVolValEl.textContent = `${pct}%`;
        this.mapSoundscape.setVolume(vol);
        saveSettings(this.settings);
        break;
      }
      case 'r_preset': {
        if (value === 'raw' || value === 'esports' || value === 'ultra') {
          this.applyQualityPreset(value);
        }
        break;
      }
      case 'r_gtao': {
        const wantGtao = Boolean(value);
        if (wantGtao !== this.engine.gtaoEnabled) {
          this.engine.toggleGtao();
          this.settings.preset = this.engine.preset;
          this.lowFpsAdvisor.reset();
          this.lowFpsGraceUntilPerfMs = performance.now() + 3500;
          this.syncVisualQualityPresets(this.engine.preset);
          this.syncPresetButtons(this.engine.preset);
          this.syncPresetHeaderLabel();
          saveSettings(this.settings);
        }
        break;
      }
      case 's_volume': {
        const vol = clampNum(Number(value), 0, 1.5);
        this.settings.volume = clampNum(vol, 0, 1);
        const pct = Math.round(this.settings.volume * 100);
        this.volSlider.value = String(pct);
        this.volValEl.textContent = `${pct}%`;
        this.sound.setMasterVolume(vol);
        saveSettings(this.settings);
        break;
      }
      case 'sv_lagcomp_mode':
      case 'sv_physics_preset':
      case 'sv_ruleset': {
        const patch: Partial<RoomSettings> = {};
        if (name === 'sv_lagcomp_mode') patch.lagCompMode = value as LagCompMode;
        else if (name === 'sv_physics_preset') patch.physicsPreset = value as PhysicsPresetId;
        else if (name === 'sv_ruleset') patch.ruleset = value as RulesetId;
        const next = normalizeRoomSettings(patch, this.roomSettings);
        this.roomSettings = next;
        this.syncRoomSettingsUi();
        if (this.joinedRoomId) {
          this.net.send({ type: 'update_settings', settings: { ...next } });
        } else {
          this.pendingNewRoomSettings = { ...next };
        }
        break;
      }
      default:
        break;
    }
  }

  private showStudioToast(message: string, durationMs = 2000): void {
    if (!this.studioToastEl) {
      const el = document.createElement('div');
      el.setAttribute('role', 'status');
      el.setAttribute('aria-live', 'polite');
      el.style.cssText =
        'position:fixed;bottom:var(--match-toast-bottom,50px);left:50%;transform:translate3d(-50%,8px,0);z-index:84;pointer-events:none;' +
        'padding:7px 14px;border-radius:999px;background:rgba(9,13,20,0.92);border:1px solid rgba(57,211,83,0.68);' +
        'box-shadow:0 6px 24px rgba(0,0,0,0.52);font-family:var(--font-mono,"JetBrains Mono",monospace);' +
        'font-size:11px;font-weight:700;letter-spacing:0.08em;color:#e6ffec;opacity:0;transition:opacity 150ms ease,transform 150ms ease;';
      document.body.appendChild(el);
      this.studioToastEl = el;
    }
    this.studioToastEl.textContent = message;
    this.studioToastEl.style.opacity = '1';
    this.studioToastEl.style.transform = 'translate3d(-50%,0,0)';
    if (this.studioToastTimer !== null) window.clearTimeout(this.studioToastTimer);
    this.studioToastTimer = window.setTimeout(() => {
      if (this.studioToastEl) {
        this.studioToastEl.style.opacity = '0';
        this.studioToastEl.style.transform = 'translate3d(-50%,8px,0)';
      }
      this.studioToastTimer = null;
    }, durationMs);
  }

  private clearRemoteRigs(): void {
    this.droppedGear.clear();
    for (const rem of this.remotes.values()) {
      resetRemoteInterpBuffer(rem.interp);
      this.engine.scene.remove(rem.rig.root);
    }
    this.remotes.clear();
    this.remoteInterpClock.reset(this.net.binaryActive);
  }

  private resetRemoteInterpBuffers(): void {
    this.remoteInterpClock.reset(this.net.binaryActive);
    for (const rem of this.remotes.values()) {
      resetRemoteInterpBuffer(rem.interp);
    }
  }

  private getFlagFloorZQ2(fl: WorldSnapshot['flags'][number]): number {
    const qx = fl.origin[0];
    const qy = fl.origin[1];
    const qz = fl.origin[2];
    let groundedZ = qz;
    if (this.currentMap && (fl.state === 'home' || fl.state === 'dropped')) {
      const cacheKey = `${this.loadedMapName}|${Math.round(qx)}|${Math.round(qy)}|${Math.round(qz)}`;
      const cached = this.flagFloorZCache.get(cacheKey);
      if (cached !== undefined) {
        groundedZ = cached;
      } else {
        groundedZ = resolveBspFloorZQ2(
          this.currentMap,
          qx,
          qy,
          qz + 8,
          qz - 72,
          qz,
        );
        if (this.flagFloorZCache.size > 256) {
          this.flagFloorZCache.clear();
        }
        this.flagFloorZCache.set(cacheKey, groundedZ);
      }
    }
    return groundedZ;
  }

  private resolveActorFloorZQ2(qx: number, qy: number, feetZ: number, onGround: boolean): number {
    if (onGround || !this.currentCollider) return feetZ;
    TMP_SHADOW_START_Q2[0] = qx;
    TMP_SHADOW_START_Q2[1] = qy;
    TMP_SHADOW_START_Q2[2] = feetZ + 4;
    TMP_SHADOW_END_Q2[0] = qx;
    TMP_SHADOW_END_Q2[1] = qy;
    TMP_SHADOW_END_Q2[2] = feetZ - 104;
    const tr = this.currentCollider.traceRayInto(
      TMP_SHADOW_START_Q2,
      TMP_SHADOW_END_Q2,
      MASK_SHOT,
      TMP_SHADOW_TRACE,
    );
    if (tr.hit && !tr.startsolid) {
      return tr.endpos[2];
    }
    return feetZ - 128;
  }

  private pushWorldPropContactShadows(snap: WorldSnapshot | null): void {
    if (snap) {
      // Uncarried world flags (cached static/dropped floor Z -> 0 raycasts steady-state!)
      const flags = snap.flags;
      for (let i = 0; i < flags.length; i++) {
        const fl = flags[i];
        if (fl.state === 'carried') continue;
        const floorZ = this.getFlagFloorZQ2(fl);
        TMP_SHADOW_ORIGIN_Q2[0] = fl.origin[0];
        TMP_SHADOW_ORIGIN_Q2[1] = fl.origin[1];
        TMP_SHADOW_ORIGIN_Q2[2] = floorZ;
        this.contactShadows.pushShadowQ2(TMP_SHADOW_ORIGIN_Q2, floorZ, 0.34, 0.72);
      }

      // Dropped gear items (grounded cache -> 0 raycasts for resting gear)
      const drops = snap.droppedItems;
      if (drops && drops.length > 0) {
        if (this.dropFloorZCache.size > 128) {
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
                ? resolveBspFloorZQ2(
                    this.currentMap,
                    item.origin[0],
                    item.origin[1],
                    item.origin[2] + 8,
                    item.origin[2] - 48,
                    item.origin[2],
                  )
                : item.origin[2];
              this.dropFloorZCache.set(item.id, floorZ);
            }
          } else {
            floorZ = this.resolveActorFloorZQ2(item.origin[0], item.origin[1], item.origin[2], false);
          }
          this.contactShadows.pushShadowQ2(item.origin, floorZ, 0.24, 0.62);
        }
      }
    }

    // Active map pickups (precomputed floor Z cache -> 0 raycasts & 0 allocs!)
    const pickups = this.currentMap?.pickups;
    if (pickups && pickups.length > 0 && this.pickupFloorZCache.length === pickups.length) {
      const mask = snap?.pickupMask;
      for (let i = 0; i < pickups.length; i++) {
        if (mask && !isPickupAvailable(mask, i)) continue;
        const p = pickups[i];
        const floorZ = this.pickupFloorZCache[i];
        TMP_SHADOW_ORIGIN_Q2[0] = p.origin[0];
        TMP_SHADOW_ORIGIN_Q2[1] = p.origin[1];
        TMP_SHADOW_ORIGIN_Q2[2] = floorZ;
        if (!this.contactShadows.pushShadowQ2(TMP_SHADOW_ORIGIN_Q2, floorZ, 0.26, 0.58)) {
          break;
        }
      }
    }
  }

  private placeWorldFlagMesh(mesh: THREE.Group, fl: WorldSnapshot['flags'][number]): void {
    const qx = fl.origin[0];
    const qy = fl.origin[1];
    const groundedZ = this.getFlagFloorZQ2(fl);
    mesh.position.set(qx * Q2_TO_M, groundedZ * Q2_TO_M, -qy * Q2_TO_M);
  }

  private syncWorldFlagsFromSnapshot(snap: WorldSnapshot, updateClothDtSec?: number): void {
    this.seenFlagKeys.clear();
    const flags = snap.flags;
    for (let i = 0; i < flags.length; i++) {
      const fl = flags[i];
      const teamColor = fl.team === 0 ? 'yellow' : getTeamColor(snap.teamColors, fl.team);
      const flagKey = `${fl.id}:${fl.team}:${teamColor}`;
      this.seenFlagKeys.add(flagKey);
      let mesh = this.flagMeshes.get(flagKey);
      if (!mesh) {
        mesh = createWorldFlagMesh(teamColor);
        this.engine.scene.add(mesh);
        this.flagMeshes.set(flagKey, mesh);
      }
      mesh.visible = fl.state !== 'carried';
      this.placeWorldFlagMesh(mesh, fl);
      if (mesh.visible && updateClothDtSec !== undefined) {
        (mesh.userData as ReactiveFlagUserData).flagMaterial?.update(updateClothDtSec);
      }
    }
    for (const [key, mesh] of this.flagMeshes.entries()) {
      if (!this.seenFlagKeys.has(key)) {
        mesh.visible = false;
      }
    }
  }

  private syncFlagBaseStatesFromSnap(snap: WorldSnapshot, mySnap?: PlayerSnapshot): void {
    const flags = snap.flags;
    const count = Math.min(flags.length, this.flagBaseStatesPool.length);
    this.flagBaseStatesOut.length = count;
    for (let i = 0; i < count; i++) {
      const fl = flags[i];
      const slot = this.flagBaseStatesPool[i];
      slot.id = fl.id;
      slot.team = fl.team;
      slot.flagState = fl.state;
      slot.isScoreTarget = Boolean(mySnap?.carryingFlagId && fl.team === mySnap.team && fl.state === 'home');
      slot.color = fl.team === 0 ? 'neutral' : getTeamColor(snap.teamColors, fl.team);
      this.flagBaseStatesOut[i] = slot;
    }
    this.engine.syncFlagBaseStates(this.flagBaseStatesOut);
  }

  private applyQualityPreset(preset: QualityPreset): void {
    this.settings.preset = this.engine.setPreset(preset);
    this.loadingBarrier.invalidateWarmCache();
    this.lowFpsAdvisor.reset();
    this.lowFpsGraceUntilPerfMs = performance.now() + 3500;
    this.syncVisualQualityPresets(this.settings.preset);
    this.syncPresetButtons(this.settings.preset);
    this.syncPresetHeaderLabel();
    this.dp2Console?.cvars.set('r_preset', this.settings.preset, { silent: true });
    this.dp2Console?.cvars.set('r_gtao', this.engine.gtaoEnabled, { silent: true });
    saveSettings(this.settings);
  }

  private buildShareUrl(): string {
    const slug = this.activeScrimState?.slug ?? this.lobbyInvite.scrimSlug ??
      (this.pendingAutoRejoin ? this.lastSession?.scrimSlug : undefined);
    if (slug) return buildScrimInviteUrl(slug);
    const roomId = this.joinedRoomId ?? this.inviteRoomId ??
      this.rooms.find((room) => this.lobbyInvite.allowsPublicJoin(room.id))?.id ?? 'room-1';
    const activeRoom = this.rooms.find((r) => r.id === roomId);
    const mapName =
      (this.joinedRoomId ? this.loadedMapName : activeRoom?.mapName || this.mapSelect.value || this.inviteMapName) ||
      this.loadedMapName ||
      'pbcup';
    const mode = this.latestSnap?.mode ?? activeRoom?.mode ?? this.selectedMode;
    const url = new URL(window.location.href);
    url.pathname = publicLobbyPath(url.pathname);
    url.search = '';
    url.searchParams.set('room', roomId);
    url.searchParams.set('map', mapName);
    if (mode !== 'ctf') url.searchParams.set('mode', mode);
    return url.toString();
  }

  private syncBrowserUrl(roomId: string, mapName: string, mode: GameMode, scrim?: ScrimState): void {
    try {
      const url = new URL(window.location.href);
      const slug = scrim?.isScrim ? scrim.slug : this.lastSession?.scrimSlug;
      const path = roomHistoryPath(url, roomId, mapName, mode, slug, this.lastSession?.spectate);
      window.history.replaceState(null, '', path);
    } catch {
      // Ignore history restrictions in embedded frames
    }
  }

  private async copyJoinLink(): Promise<void> {
    if (this.lobbyInvite.invalid) {
      this.showStudioToast('Invalid private scrim invite', 2000);
      return;
    }
    const shareUrl = this.buildShareUrl();
    let ok = false;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(shareUrl);
        ok = true;
      }
    } catch {
      ok = false;
    }

    if (!ok) {
      try {
        const ta = document.createElement('textarea');
        ta.value = shareUrl;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand('copy');
        document.body.removeChild(ta);
      } catch {
        ok = false;
      }
    }

    if (this.copyResetTimer !== null) window.clearTimeout(this.copyResetTimer);
    this.copyLinkBtn.classList.add('copied');
    this.copyLinkBtn.textContent = ok ? '✓ LINK COPIED!' : 'LINK IN ADDRESS BAR';
    this.statusLine.textContent = ok ? 'Invite copied.' : `Share URL: ${shareUrl}`;
    this.copyResetTimer = window.setTimeout(() => {
      this.copyLinkBtn.classList.remove('copied');
      this.copyLinkBtn.textContent = 'COPY JOIN LINK';
      this.copyResetTimer = null;
    }, 2200);
  }

  async start(): Promise<void> {
    const backend = await this.engine.init();
    this.syncVisualQualityPresets(this.engine.preset);
    this.gpuPill.textContent = `${backend} · 64Hz BIN`;
    this.bindUiEvents();
    this.bindInputEvents();
    // First paint can precede GPU setup. Only offer actions once their click handlers exist.
    this.statusLine.textContent = 'Connecting to live arenas…';
    this.net.connect();
    this.lobbyEl.querySelectorAll<HTMLButtonElement>('[data-await-renderer]').forEach((button) => {
      button.disabled = false;
      button.removeAttribute('data-await-renderer');
    });
    await this.refreshLobbyMeta();

    const deepLinkSearch = this.pendingDemoDeepLinkSearch;
    const deepLinkFilename = this.pendingDemoDeepLinkFilename;
    this.pendingDemoDeepLinkSearch = null;
    this.pendingDemoDeepLinkFilename = null;
    this.lastFramePerfMs = performance.now();
    requestAnimationFrame((t) => this.frameLoop(t));

    if (deepLinkSearch && deepLinkFilename) {
      await this.launchDemoDeepLink(deepLinkSearch, deepLinkFilename);
    } else if (this.pendingPracticeDeepLink) {
      this.pendingPracticeDeepLink = false;
      await this.enterSoloPractice(this.inviteMapName ?? undefined);
    } else if (this.lobbyInvite.autoSpectate) {
      this.joinFromInvite('auto');
    } else if (!this.joinedRoomId && !this.lastSession && !this.practiceActive) {
      if (this.pendingMatchPermalinkId) {
        const matchId = this.pendingMatchPermalinkId;
        this.pendingMatchPermalinkId = null;
        void this.openMatchPermalink(matchId);
      } else if (this.pendingArmoryDeepLink) {
        this.pendingArmoryDeepLink = false;
        void this.openArmoryBench();
      }
      const invitedEntry = this.inviteMapName
        ? this.catalog.find((m) => m.name.toLowerCase() === this.inviteMapName!.toLowerCase())
        : undefined;
      const defaultMap = invitedEntry ?? this.catalog[0];
      if (defaultMap) {
        // Silently pre-warm the default arena, athlete/weapon models & shaders behind the lobby menu
        // so clicking PLAY NOW fades straight into a 100%-loaded, zero-stutter match!
        void this.ensureMapLoaded(defaultMap.name, defaultMap.source, {
          curtainMode: 'prewarm',
          modeLabel: this.selectedMode.toUpperCase(),
        });
      }
    }
  }

  private async refreshLobbyMeta(): Promise<void> {
    try {
      const [mRes, rRes] = await Promise.all([fetch('/api/maps'), fetch('/api/rooms')]);
      if (mRes.ok) {
        const data = (await mRes.json()) as { maps: MapCatalogEntry[] };
        this.catalog = data.maps;
        const preferredMap = this.loadedMapName || this.inviteMapName || this.catalog[0]?.name;
        this.renderMapOptions(preferredMap);
      }
      if (rRes.ok) {
        const data = (await rRes.json()) as { rooms: RoomSummary[] };
        this.rooms = data.rooms;
        this.renderRoomsListIfDirty();
      }
    } catch {
      // Server may still be starting
    }
  }

  private renderMapOptions(selected?: string): void {
    const cur = selected ?? this.mapSelect.value;
    this.mapSelect.textContent = '';
    for (const m of this.catalog) {
      const opt = document.createElement('option');
      opt.value = m.name;
      const shortTitle = m.title.split(/\s+[—–-]\s+/)[0].trim();
      const badge = m.hasRemasteredMat ? '[PBR]' : m.source === 'bsp' ? '[BSP]' : '[WEB]';
      opt.textContent = `${m.name} · ${shortTitle} ${badge}`;
      opt.title = `${m.name} — ${m.title}`;
      if (m.name === cur) opt.selected = true;
      this.mapSelect.appendChild(opt);
    }
    this.syncArenaPicker(true);
    this.mapBrowser.setMaps(this.catalog);
    if (cur) this.mapBrowser.setSelectedMap(cur);
    if (this.loadedMapName) this.mapBrowser.setActiveMap(this.loadedMapName);
    if (this.arenaLeaderboard) {
      this.arenaLeaderboard.setAvailableMaps(this.catalog.map((m) => m.name));
    }
  }

  private renderRoomsListIfDirty(): void {
    // Only touch DOM when lobby is visible AND room summary actually changed!
    if (this.lobbyEl.classList.contains('hidden')) return;
    let digest = `${this.joinedRoomId ?? ''}|${this.inviteRoomId ?? ''}|`;
    for (let i = 0; i < this.rooms.length; i++) {
      const r = this.rooms[i];
      digest += `${r.id}:${r.mapName}:${r.mode}:${r.humanCount}:${r.botCount}:${r.scores[1]}-${r.scores[2]}|`;
    }
    if (digest === this.lastRoomsDigest) return;
    this.lastRoomsDigest = digest;

    if (this.rooms.length === 0) {
      this.roomsList.textContent = '';
      const empty = document.createElement('div');
      empty.className = 'room-empty';
      empty.textContent = 'No live rooms yet — click PLAY NOW to open Room #1.';
      this.roomsList.appendChild(empty);
      return;
    }
    this.roomsList.textContent = '';
    for (const r of this.rooms) {
      // The server includes our own private room in snapshots. Its ID is not a public join target.
      if (/^scrim-/i.test(r.id)) continue;
      const row = document.createElement('button');
      row.type = 'button';
      const isCurrent = this.joinedRoomId === r.id;
      const isInvited = !this.joinedRoomId && this.inviteRoomId === r.id;
      row.className = `room-row${isCurrent ? ' active-room' : isInvited ? ' invited-room' : ''}`;
      const tag = isCurrent ? ' · CURRENT' : isInvited ? ' · INVITED' : '';
      const modeBadgeText =
        r.mode === 'duel'
          ? 'DUEL'
          : r.mode === 'instagib'
            ? 'INSTAGIB'
            : r.mode === 'elim'
              ? 'ELIM'
              : r.mode === 'koth'
                ? 'KOTH'
                : r.mode === 'tdm'
                  ? 'TDM'
                  : r.mode === 'siege'
                    ? 'SIEGE'
                    : r.mode === 'pong'
                      ? 'PONG'
                      : 'CTF';
      const scoreSummary =
        r.activeTeamCount === 4
          ? `${getTeamColor(r.teamColors, 1).toUpperCase()} ${getTeamScore(r.scores, 1)} · ${getTeamColor(r.teamColors, 2).toUpperCase()} ${getTeamScore(r.scores, 2)} · ${getTeamColor(r.teamColors, 3).toUpperCase()} ${getTeamScore(r.scores, 3)} · ${getTeamColor(r.teamColors, 4).toUpperCase()} ${getTeamScore(r.scores, 4)}`
          : `${getTeamColor(r.teamColors, 1).toUpperCase()} ${getTeamScore(r.scores, 1)} – ${getTeamScore(r.scores, 2)} ${getTeamColor(r.teamColors, 2).toUpperCase()}`;

      const left = document.createElement('div');
      const nameDiv = document.createElement('div');
      nameDiv.className = 'room-name';
      nameDiv.textContent = `${formatMapLabel(r.mapName)} · ${r.name}${tag}`;
      const subDiv = document.createElement('div');
      subDiv.className = 'room-sub';
      const pill = document.createElement('span');
      pill.className = `room-mode-pill mode-${r.mode}`;
      pill.textContent = modeBadgeText;
      const scoreSpan = document.createElement('span');
      scoreSpan.textContent = ` ${scoreSummary}`;
      subDiv.appendChild(pill);
      subDiv.appendChild(scoreSpan);
      left.appendChild(nameDiv);
      left.appendChild(subDiv);

      const popDiv = document.createElement('div');
      popDiv.className = 'room-pop';
      popDiv.textContent = `${r.humanCount} playing · ${r.botCount} bots`;

      row.appendChild(mapThumbnail(r.mapName));
      row.appendChild(left);
      row.appendChild(popDiv);
      row.addEventListener('click', () => {
        if (!row.isConnected || !this.lobbyInvite.allowsPublicJoin(r.id)) return;
        this.pendingNewRoomSettings = null;
        this.joinMatch(r.id, r.mapName, r.mode);
      });
      this.roomsList.appendChild(row);
    }
  }

  private showMatchScoreboard(): void {
    if (!this.joinedRoomId) return;
    this.scoreboardHud.setVisible(true);
    if (this.latestSnap) this.scoreboardHud.update(this.buildScoreboardInput(this.latestSnap));
  }

  private bindUiEvents(): void {
    document.getElementById('sb-open')?.addEventListener('click', () => {
      this.showMatchScoreboard();
      this.scoreboardEl.scrollTop = 0;
    });
    document.getElementById('sb-close')?.addEventListener('click', () => this.scoreboardHud.setVisible(false));

    const setCallsign = (cleaned: string) => {
      this.nameInput.value = cleaned;
      this.nameInput.removeAttribute('aria-invalid');
      this.settings.callsign = cleaned;
      this.dp2Console.cvars.set('name', cleaned, { silent: true });
      saveSettings(this.settings);
    };
    this.discordIdentity = mountDiscordIdentity(this.nameInput, setCallsign, () => {
      // Refresh the lobby socket so its handshake uses the current HttpOnly cookie.
      this.net.disconnect();
      this.net.connect();
    }, () => !this.joinedRoomId && !this.pendingAutoRejoin && !this.practiceActive &&
      !this.lobbyEl.classList.contains('hidden'));
    this.nameInput.addEventListener('change', () => {
      if (!this.nameInput.readOnly) setCallsign(sanitizeCallsign(this.nameInput.value) ?? generateDefaultCallsign());
    });

    for (const btn of this.presetBtns) {
      btn.addEventListener('click', () => {
        const preset = btn.dataset.preset as QualityPreset | undefined;
        if (preset === 'esports' || preset === 'ultra' || preset === 'raw') {
          this.applyQualityPreset(preset);
        }
      });
    }

    for (const btn of this.modeBtns) {
      btn.addEventListener('click', () => {
        const raw = btn.dataset.mode;
        if (raw && isGameMode(raw)) {
          this.setSelectedMode(raw);
        }
      });
    }

    this.modeSelect.addEventListener('change', () => {
      if (isGameMode(this.modeSelect.value)) {
        this.setSelectedMode(this.modeSelect.value);
      }
    });

    this.callvoteYesBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.castCallvote(true);
    });

    this.callvoteNoBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.castCallvote(false);
    });

    this.sensSlider.addEventListener('input', () => {
      const val = clampNum(parseFloat(this.sensSlider.value) || 1.0, UI_SENS_MIN, UI_SENS_MAX);
      this.settings.sensitivity = val;
      this.mouseSensRad = BASE_MOUSE_SENS * val;
      this.sensValEl.textContent = `${val.toFixed(2)}×`;
      this.dp2Console.cvars.set('sensitivity', val, { silent: true });
      saveSettings(this.settings);
    });

    this.gammaSlider?.addEventListener('input', () => {
      const gamma = clampEngineGamma(parseFloat(this.gammaSlider!.value) || 1.0);
      this.settings.gamma = gamma;
      if (this.gammaValEl) this.gammaValEl.textContent = `${gamma.toFixed(2)}×`;
      this.engine.setGamma(gamma);
      this.dp2Console.cvars.set('r_gamma', gamma, { silent: true, archive: true });
      saveSettings(this.settings);
    });

    this.invertMouseToggle?.addEventListener('change', () => {
      const enabled = Boolean(this.invertMouseToggle!.checked);
      this.settings.invertMouse = enabled;
      const curPitch = this.dp2Console.cvars.getNumber('m_pitch') ?? DEFAULT_Q2_M_PITCH;
      const absPitch = Math.abs(curPitch) >= 0.001 ? Math.abs(curPitch) : DEFAULT_Q2_M_PITCH;
      this.dp2Console.cvars.set('m_pitch', enabled ? -absPitch : absPitch, {
        archive: true,
        silent: true,
      });
      this.dp2Console.cvars.set('m_invert', enabled, { archive: true });
      saveSettings(this.settings);
    });

    this.toggleCrouchToggle?.addEventListener('change', () => {
      const enabled = Boolean(this.toggleCrouchToggle!.checked);
      this.settings.toggleCrouch = enabled;
      this.inputState.setToggleCrouch(enabled);
      this.dp2Console.cvars.set('cl_toggle_crouch', enabled, { archive: true });
      saveSettings(this.settings);
    });

    this.fovSlider.addEventListener('input', () => {
      const fov = clampNum(Math.round(parseFloat(this.fovSlider.value) || 98), 80, 115);
      this.settings.fov = fov;
      this.fovValEl.textContent = `${fov}°`;
      this.cameraJuice.setBaseFovDeg(fov);
      this.engine.setFov(fov);
      this.dp2Console.cvars.set('fov', fov, { silent: true });
      saveSettings(this.settings);
    });

    this.cameraFeelSelect?.addEventListener('change', () => {
      const raw = this.cameraFeelSelect!.value;
      const mode: CameraFeelMode =
        raw === 'pure_q2' || raw === 'subtle' || raw === 'esports_full' ? raw : 'esports_full';
      this.settings.cameraFeel = mode;
      this.cameraJuice.setFeelMode(mode);
      this.engine.setFov(this.cameraJuice.output.effectiveFovDeg);
      this.dp2Console.cvars.set('cl_camera_feel', mode, { silent: true });
      saveSettings(this.settings);
    });

    this.speedFovToggle?.addEventListener('change', () => {
      this.settings.speedFov = this.speedFovToggle!.checked;
      this.cameraJuice.setSpeedFovEnabled(this.settings.speedFov);
      this.engine.setFov(this.cameraJuice.output.effectiveFovDeg);
      this.dp2Console.cvars.set('cl_speed_fov', this.settings.speedFov, { silent: true });
      saveSettings(this.settings);
    });

    this.hudWaypointsSelect?.addEventListener('change', () => {
      const mode = normalizeObjectiveHudMode(this.hudWaypointsSelect!.value);
      this.settings.hudWaypoints = mode;
      this.objectiveHud.setMode(mode);
      this.dp2Console.cvars.set('hud_waypoints', mode, { silent: true });
      saveSettings(this.settings);
    });

    this.teamPaletteSelect?.addEventListener('change', () => {
      const raw = this.teamPaletteSelect!.value;
      const mode: TeamPaletteMode = isTeamPaletteMode(raw) ? raw : DEFAULT_TEAM_PALETTE_MODE;
      this.settings.teamPaletteMode = mode;
      this.reapplyTeamPalettes();
      saveSettings(this.settings);
    });

    this.clarityRimToggle?.addEventListener('change', () => {
      this.settings.highContrastRim = this.clarityRimToggle!.checked;
      this.reapplyTeamPalettes();
      saveSettings(this.settings);
    });

    this.volSlider.addEventListener('input', () => {
      const pct = clampNum(Math.round(parseFloat(this.volSlider.value) || 0), 0, 100);
      this.settings.volume = pct / 100;
      this.volValEl.textContent = `${pct}%`;
      this.sound.setMasterVolume(this.settings.volume);
      this.dp2Console.cvars.set('s_volume', this.settings.volume, { silent: true });
      saveSettings(this.settings);
    });

    this.atmosphereSelect?.addEventListener('change', () => {
      const raw = this.atmosphereSelect!.value;
      const preset: AtmospherePresetId = isAtmospherePresetId(raw) ? raw : 'default';
      this.settings.atmosphere = preset;
      this.selectAtmosphere();
      this.dp2Console.cvars.set('r_atmosphere', preset, { silent: true, archive: true });
      saveSettings(this.settings);
    });

    this.weatherSelect?.addEventListener('change', () => {
      const raw = this.weatherSelect!.value;
      const weather: WeatherModeId = isWeatherModeId(raw) ? raw : 'off';
      this.settings.weather = weather;
      this.atmosphere.setWeather(weather);
      void this.mapSoundscape.setWeather(weather);
      this.dp2Console.cvars.set('r_weather', weather, { silent: true, archive: true });
      saveSettings(this.settings);
    });

    this.ambientVolSlider?.addEventListener('input', () => {
      const pct = clampNum(Math.round(parseFloat(this.ambientVolSlider!.value) || 0), 0, 100);
      this.settings.ambientVolume = pct / 100;
      if (this.ambientVolValEl) this.ambientVolValEl.textContent = `${pct}%`;
      this.mapSoundscape.setVolume(this.settings.ambientVolume);
      this.dp2Console.cvars.set('s_ambient_volume', this.settings.ambientVolume, {
        silent: true,
        archive: true,
      });
      saveSettings(this.settings);
    });

    this.killcamToggle?.addEventListener('change', () => {
      const enabled = this.killcamToggle!.checked;
      this.settings.killcam = enabled;
      this.killcam.setEnabled(enabled);
      if (!enabled) this.spectatorBroadcastHud.renderKillcam(null);
      this.dp2Console.cvars.set('cl_killcam', enabled, { silent: true, archive: true });
      saveSettings(this.settings);
    });

    this.dynamicChToggle.addEventListener('change', () => {
      this.settings.dynamicCrosshair = this.dynamicChToggle.checked;
      this.crosshairBloom = 0;
      this.lastCrosshairGapPx = -1;
      saveSettings(this.settings);
    });

    this.lagCompSelect.addEventListener('change', () => this.onRoomPresetSelectChange());
    this.physicsSelect.addEventListener('change', () => this.onRoomPresetSelectChange());
    this.rulesetSelect.addEventListener('change', () => this.onRoomPresetSelectChange());

    this.clearInviteBtn.addEventListener('click', () => {
      if (this.pendingAutoRejoin) {
        this.pendingAutoRejoin = false;
        this.lastSession = null;
        this.reconnectBanner.hide();
      }
      this.inviteRoomId = null;
      this.inviteMapName = null;
      this.lobbyInvite = new LobbyInvite();
      try {
        const url = new URL(window.location.href);
        for (const key of ['room', 'map', 'scrim', 'spectate']) url.searchParams.delete(key);
        window.history.replaceState(null, '', publicLobbyPath(url.pathname) + url.search + url.hash);
      } catch {
        // Embedded frames may restrict history updates.
      }
      if (this.net.isConnected()) this.statusLine.textContent = 'Connected · Click Play Now or pick a live room.';
      this.syncInviteBanner();
      this.lastRoomsDigest = '';
      this.renderRoomsListIfDirty();
    });

    this.copyLinkBtn.addEventListener('click', () => {
      void this.copyJoinLink();
    });

    for (const slotBtn of this.slotButtons) {
      slotBtn.addEventListener('click', () => {
        const m = slotBtn.getAttribute('data-marker') as MarkerId | null;
        if (m) this.selectMarker(m);
      });
    }

    this.playBtn.addEventListener('click', () => {
      this.sound.unlock();
      if (this.practiceActive) {
        this.controlsPanel.cancelCapture(true);
        this.lobbyEl.classList.add('hidden');
        this.hudEl.classList.remove('hidden');
        this.pointerLockGuard.markResumeClick();
        this.resumePointerLock(true);
      } else if (!this.joinedRoomId) {
        this.joinFromInvite('play');
      } else {
        this.controlsPanel.cancelCapture(true);
        this.lobbyEl.classList.add('hidden');
        this.hudEl.classList.remove('hidden');
        if (!this.isIntermissionVoteActive()) {
          this.pointerLockGuard.markResumeClick();
          this.resumePointerLock(true);
        }
      }
    });

    this.soloPracticeBtn?.addEventListener('click', () => {
      void this.enterSoloPractice();
    });

    this.switchMapBtn.addEventListener('click', () => {
      this.sound.unlock();
      if (this.practiceActive) {
        void this.enterSoloPractice(this.mapSelect.value);
        return;
      }
      this.dispatchRoomMapOrModeSwitch(
        this.mapSelect.value || this.loadedMapName || 'pbcup',
        this.selectedMode,
      );
    });

    this.spectateBtn?.addEventListener('click', () => {
      this.sound.unlock();
      this.mapSoundscape.resumeFromUserGesture();
      if (!this.joinedRoomId) {
        this.joinFromInvite('spectate');
        return;
      }
      const me = this.getLocalPlayerSnap();
      const currentlySpec =
        Boolean(me?.isSpectator) ||
        me?.spectateMode === 'chase' ||
        me?.spectateMode === 'free' ||
        me?.spectateMode === 'auto';
      if (currentlySpec) {
        this.broadcastCasterClean = false;
        this.broadcastAutoDirector = false;
        this.broadcastJumpTargetId = null;
        this.spectatorBroadcastHud.setCasterClean(false);
        this.net.joinTeam('auto');
      } else {
        this.net.setSpectateMode('chase');
      }
      this.lobbyEl.classList.add('hidden');
      this.hudEl.classList.remove('hidden');
      if (currentlySpec && !this.isIntermissionVoteActive()) {
        this.requestRawPointerLock();
      }
    });

    this.newRoomBtn.addEventListener('click', () => {
      if (!this.lobbyInvite.allowsPublicJoin()) return;
      this.sound.unlock();
      const mapName = this.mapSelect.value || 'pbcup';
      const mode = this.selectedMode;
      // A new room inherits personal play preferences, not a previous
      // mode's point cap, match clock or scoring format.
      const { physicsPreset, ruleset, lagCompMode, lagCompMaxMs, botSkill, smokeGrenadesEnabled } = this.roomSettings;
      this.pendingNewRoomSettings = { physicsPreset, ruleset, lagCompMode, lagCompMaxMs, botSkill, smokeGrenadesEnabled };
      if (!this.joinedRoomId) {
        this.joinMatch(undefined, mapName, mode, { createNew: true });
      } else {
        this.net.send({ type: 'create_room', mapName, mode });
      }
      this.lobbyEl.classList.add('hidden');
      this.hudEl.classList.remove('hidden');
      this.requestRawPointerLock();
    });
  }

  private joinFromInvite(action: 'auto' | 'spectate' | 'play', selectedMap?: string): void {
    if (this.pendingAutoRejoin || (!this.joinedRoomId && this.lastSession?.scrimSlug)) return;
    const target = this.lobbyInvite.takeJoin(action, this.inviteRoomId);
    if (!target) {
      if (this.lobbyInvite.invalid) this.showStudioToast('Invalid private scrim invite', 2000);
      return;
    }
    if (action === 'auto') this.broadcastCasterClean = true;
    if (target.spectate) this.broadcastAutoDirector = true;
    this.joinMatch(
      target.roomId,
      selectedMap ?? this.inviteMapName ?? (action === 'auto' ? this.catalog[0]?.name ?? 'pbcup' : this.mapSelect.value),
      action === 'auto' ? this.inviteMode ?? this.selectedMode : this.selectedMode,
      target,
    );
  }

  private joinMatch(
    roomId?: string,
    mapName?: string,
    mode?: GameMode,
    opts?: { scrimSlug?: string; createNew?: boolean; spectate?: boolean },
  ): void {
    if (!opts?.scrimSlug && !this.lobbyInvite.allowsPublicJoin(roomId)) return;
    if (this.practiceActive) {
      this.exitSoloPractice(false);
    }
    this.sound.unlock();
    this.mapSoundscape.resumeFromUserGesture();
    const callsign = sanitizeCallsign(this.nameInput.value) ?? this.settings.callsign;
    if (callsign !== this.settings.callsign) {
      this.settings.callsign = callsign;
      saveSettings(this.settings);
    }
    this.userDisconnected = false;
    this.reconnectBanner.hide();
    if (!this.net.isConnected()) {
      this.net.connect();
    }
    const chosenMap = mapName ?? this.mapSelect.value;
    const chosenMode = mode ?? this.selectedMode;
    this.setSelectedMode(chosenMode);
    this.lastSession = {
      name: callsign,
      roomId,
      scrimSlug: opts?.scrimSlug,
      mapName: chosenMap,
      mode: chosenMode,
      spectate: opts?.spectate,
    };
    this.net.send({
      type: 'join',
      name: callsign,
      ...(roomId ? { roomId } : {}),
      ...(opts?.scrimSlug ? { scrimSlug: opts.scrimSlug } : {}),
      ...(opts?.createNew ? { createNew: true } : {}),
      ...(opts?.spectate ? { spectate: true } : {}),
      mapName: chosenMap,
      mode: chosenMode,
      binary: true, // Opt into zero-GC full 64Hz binary fast path!
      longRespawns: true,
    });
    this.inviteRoomId = null;
    this.lobbyInvite.autoSpectate = false;
    if (!opts?.scrimSlug) this.lobbyInvite = new LobbyInvite();
    this.syncInviteBanner();
    this.lobbyEl.classList.add('hidden');
    this.hudEl.classList.remove('hidden');
    // For private rooms wait for welcome before promoting the curtain. A full room
    // must leave the invitation and retry controls immediately available.
    if (!opts?.scrimSlug && chosenMap && this.mapLoadTarget === chosenMap && this.mapLoadPromise) {
      this.loadingBarrier.promotePrewarmToFull({ modeLabel: chosenMode.toUpperCase() });
    }
    // A spectator needs a cursor for the roster and broadcast controls.
    if (!opts?.spectate) this.requestRawPointerLock();
  }

  private resumePointerLock(fromResumeClick = false): void {
    const me = this.getLocalPlayerSnap();
    if (me?.isSpectator && (me.spectateMode !== 'free' || this.mobileViewer.isMobileActive())) return;
    this.requestRawPointerLock(fromResumeClick);
  }

  private requestRawPointerLock(fromResumeClick = false): void {
    this.pointerLockGuard.requestLockWithGrace(this.canvas, performance.now(), {
      fromResumeClick,
      hasFocus: () => document.hasFocus(),
    });
  }

  private applyMouseDelta(dx: number, dy: number): void {
    this.yaw -= dx * this.mouseSensRad;
    const mPitch = this.dp2Console.cvars.getNumber('m_pitch') ?? DEFAULT_Q2_M_PITCH;
    const pitchDelta = computeVerticalPitchDelta(dy, this.mouseSensRad, this.settings.invertMouse, mPitch);
    const nextPitch = this.pitch + pitchDelta;
    this.pitch = nextPitch < -1.46 ? -1.46 : nextPitch > 1.46 ? 1.46 : nextPitch;
    const pitchSign = this.settings.invertMouse ? -1 : 1;
    this.cameraJuice.pushMouseDelta(dx, dy * pitchSign);
    const swayScale =
      this.settings.cameraFeel === 'pure_q2' ? 0 : this.settings.cameraFeel === 'subtle' ? 0.5 : 1.0;
    if (swayScale > 0) {
      this.fpRig.pushLookDelta?.(dx * swayScale, dy * pitchSign * swayScale);
    }
  }

  private hideGrenadeCookHud(): void {
    if (this.lastCookHudTenths === -1 && this.lastCookHudTier === -1) return;
    this.grenadeCookHud.classList.add('hidden');
    this.grenadeCookHud.classList.remove('cook-warn', 'cook-hot');
    this.lastCookHudTenths = -1;
    this.lastCookHudTier = -1;
  }

  private cancelGrenadeCook(): void {
    this.grenadeCooking = false;
    this.hideGrenadeCookHud();
  }

  private updateGrenadeCookHud(nowPerfMs: number): void {
    if (!this.grenadeCooking) return;
    if (!this.pointerLocked || !this.lastAliveState || this.localGrenadeEstimate <= 0) {
      this.cancelGrenadeCook();
      return;
    }

    const cookedMs = Math.max(0, nowPerfMs - this.grenadeCookStartMs);
    if (cookedMs >= GRENADE_MAX_COOK_MS) {
      this.grenadeCooking = false;
      this.hideGrenadeCookHud();
      this.inputState.latch('grenade', GRENADE_MAX_COOK_MS);
      return;
    }

    const remainingMs = Math.max(50, GRENADE_FUSE_TOTAL_MS - cookedMs);
    const frac = clampNum(remainingMs / GRENADE_FUSE_TOTAL_MS, 0, 1);
    const tenths = Math.ceil(remainingMs / 100);
    const tier = remainingMs <= 380 ? 2 : remainingMs <= 780 ? 1 : 0;

    if (this.grenadeCookHud.classList.contains('hidden')) {
      this.grenadeCookHud.classList.remove('hidden');
    }
    this.grenadeCookBarEl.style.transform = `scaleX(${frac.toFixed(3)})`;
    if (tenths !== this.lastCookHudTenths) {
      this.lastCookHudTenths = tenths;
      this.grenadeCookTimeEl.textContent = `${(tenths / 10).toFixed(1)}s`;
    }
    if (tier !== this.lastCookHudTier) {
      this.lastCookHudTier = tier;
      this.grenadeCookHud.classList.toggle('cook-warn', tier === 1);
      this.grenadeCookHud.classList.toggle('cook-hot', tier === 2);
    }
  }

  private clearLocalPredictedBalls(): void {
    for (let i = 0; i < LOCAL_PRED_CAP; i++) {
      this.localPredBalls[i].active = false;
    }
  }

  private spawnLocalPredictedBall(me: PlayerSnapshot, nowPerfMs: number, input: PlayerInputPacket): void {
    const prof = MARKER_PROFILES[this.activeMarker];
    if (me.ammo <= 0 || me.co2Percent <= 0 || me.noAir) {
      this.localNextShotFeedbackMs = nowPerfMs + prof.fireIntervalMs;
      this.fpRig.triggerDryFire?.();
      this.sound.playEmptyClick(this.activeMarker);
      return;
    }

    this.localNextShotFeedbackMs = nowPerfMs + prof.fireIntervalMs;
    this.fpRig.triggerRecoil(prof.recoilKick);
    if (this.settings.dynamicCrosshair) {
      this.crosshairBloom = Math.min(10, this.crosshairBloom + 3.5 + prof.recoilKick * 22);
    }
    this.sound.playMarkerShot(this.activeMarker);

    if (!this.currentCollider) return;

    traceMarkerShotInto(
      this.currentCollider, this.activeDynamicBoxes, this.localPmove,
      input.yaw, input.pitch, input.hand, TMP_MUZZLE_Q2, TMP_MUZZLE_DIR_Q2,
    );
    this.localRapidHeat = Math.min(1, this.localRapidHeat + 0.24);
    this.vfx.spawnMuzzleCo2(TMP_MUZZLE_Q2, TMP_MUZZLE_DIR_Q2, {
      isLocal: true,
      rapidHeat: this.localRapidHeat,
      co2Percent: me.co2Percent,
    });

    // In Solo Practice, local MatchWorld spawns the authoritative 0ms projectile directly — no phantom ball needed!
    if (this.practiceActive) return;

    // Wave 5 Shared Ballistics Parity (@dp3/sim): exact low-CO2 velocity droop, barrel curve, drag & gravity!
    const ballisticParams = computePaintballBallistics({
      marker: this.activeMarker,
      barrel: me.barrel,
      ruleset: this.roomSettings.ruleset,
      mode: this.latestSnap?.mode ?? this.selectedMode,
      co2Percent: me.co2Percent,
      shotSeq: ++this.localShotSeq,
    });
    computePaintballLaunchVelocity(
      TMP_MUZZLE_DIR_Q2,
      this.localPmove.velocity,
      ballisticParams.speed,
      ballisticParams.addPlayerSpeed,
      this.localPmove.onGround,
      0,
      0,
      TMP_LAUNCH_VEL_Q2,
    );

    // Clamp predicted ball lifetime strictly before BSP wall/bunker impact using shared ballistic step (zero ghosting!)
    const leadSec = clampNum((this.net.rttMs + 42) / 1000, 0.055, 0.24);
    TMP_PRED_CUR_Q2[0] = TMP_MUZZLE_Q2[0];
    TMP_PRED_CUR_Q2[1] = TMP_MUZZLE_Q2[1];
    TMP_PRED_CUR_Q2[2] = TMP_MUZZLE_Q2[2];
    TMP_PRED_VEL_Q2[0] = TMP_LAUNCH_VEL_Q2[0];
    TMP_PRED_VEL_Q2[1] = TMP_LAUNCH_VEL_Q2[1];
    TMP_PRED_VEL_Q2[2] = TMP_LAUNCH_VEL_Q2[2];

    let maxAgeSec = leadSec;
    let simAge = 0;
    while (simAge < leadSec - 1e-4) {
      const stepDt = Math.min(SIM_DT, leadSec - simAge);
      stepPaintballInto(
        TMP_PRED_CUR_Q2,
        TMP_PRED_VEL_Q2,
        ballisticParams,
        stepDt,
        simAge,
        TMP_PRED_END_Q2,
        TMP_PRED_VEL_Q2,
      );
      const wallTr = this.currentCollider.traceRayInto(TMP_PRED_CUR_Q2, TMP_PRED_END_Q2, MASK_SHOT, TMP_TRACE);
      if (wallTr.startsolid || (simAge === 0 && wallTr.hit && wallTr.fraction <= 0.02)) {
        return;
      }
      if (wallTr.hit) {
        maxAgeSec = Math.max(0.008, simAge + stepDt * wallTr.fraction);
        break;
      }
      TMP_PRED_CUR_Q2[0] = TMP_PRED_END_Q2[0];
      TMP_PRED_CUR_Q2[1] = TMP_PRED_END_Q2[1];
      TMP_PRED_CUR_Q2[2] = TMP_PRED_END_Q2[2];
      simAge += stepDt;
    }

    // Acquire an inactive slot (or recycle oldest active slot) with ZERO allocations
    let slot = this.localPredBalls[0];
    let oldestTime = Infinity;
    for (let i = 0; i < LOCAL_PRED_CAP; i++) {
      const cand = this.localPredBalls[i];
      if (!cand.active) {
        slot = cand;
        break;
      }
      if (cand.spawnPerfMs < oldestTime) {
        oldestTime = cand.spawnPerfMs;
        slot = cand;
      }
    }

    slot.active = true;
    slot.spawnPerfMs = nowPerfMs;
    slot.origin[0] = TMP_MUZZLE_Q2[0];
    slot.origin[1] = TMP_MUZZLE_Q2[1];
    slot.origin[2] = TMP_MUZZLE_Q2[2];
    slot.startOrigin[0] = TMP_MUZZLE_Q2[0];
    slot.startOrigin[1] = TMP_MUZZLE_Q2[1];
    slot.startOrigin[2] = TMP_MUZZLE_Q2[2];
    slot.velocity[0] = TMP_LAUNCH_VEL_Q2[0];
    slot.velocity[1] = TMP_LAUNCH_VEL_Q2[1];
    slot.velocity[2] = TMP_LAUNCH_VEL_Q2[2];
    slot.dirX = TMP_MUZZLE_DIR_Q2[0];
    slot.dirY = TMP_MUZZLE_DIR_Q2[1];
    slot.dirZ = TMP_MUZZLE_DIR_Q2[2];
    slot.params.speed = ballisticParams.speed;
    slot.params.gravity = ballisticParams.gravity;
    slot.params.dragPerSec = ballisticParams.dragPerSec;
    slot.params.addPlayerSpeed = ballisticParams.addPlayerSpeed;
    slot.params.co2VelMult = ballisticParams.co2VelMult;
    slot.params.curveAccelMag = ballisticParams.curveAccelMag;
    slot.params.curvePhase = ballisticParams.curvePhase;
    slot.params.curveDirH = ballisticParams.curveDirH;
    slot.params.curveDirV = ballisticParams.curveDirV;
    slot.ageSec = 0;
    slot.color = this.latestSnap ? getTeamColor(this.latestSnap.teamColors, me.team) : 'blue';
    slot.maxAgeSec = maxAgeSec;
  }

  private retireMatchingPredictedBall(serverOrigin: Vec3, serverVel: Vec3, nowPerfMs: number): void {
    const vLen = Math.hypot(serverVel[0], serverVel[1], serverVel[2]) || 1;
    const nvx = serverVel[0] / vLen;
    const nvy = serverVel[1] / vLen;
    const nvz = serverVel[2] / vLen;

    let bestSlot: LocalPredictedBall | null = null;
    let bestScore = Infinity;
    for (let i = 0; i < LOCAL_PRED_CAP; i++) {
      const pb = this.localPredBalls[i];
      if (!pb.active) continue;
      const ageSec = (nowPerfMs - pb.spawnPerfMs) / 1000;
      if (ageSec < -0.02 || ageSec > 0.35) continue;

      const dot = pb.dirX * nvx + pb.dirY * nvy + pb.dirZ * nvz;
      if (dot < 0.72) continue;

      const dist = Math.hypot(
        pb.origin[0] - serverOrigin[0],
        pb.origin[1] - serverOrigin[1],
        pb.origin[2] - serverOrigin[2],
      );
      // Favor close stepped match + oldest matching shot in FIFO order
      const score = dist + pb.spawnPerfMs * 0.02;
      if (score < bestScore) {
        bestScore = score;
        bestSlot = pb;
      }
    }
    if (bestSlot) {
      bestSlot.active = false;
    }
  }

  private retirePredictedBallNearSplat(splatOrigin: Vec3, nowPerfMs: number): void {
    for (let i = 0; i < LOCAL_PRED_CAP; i++) {
      const pb = this.localPredBalls[i];
      if (!pb.active) continue;
      const ageSec = (nowPerfMs - pb.spawnPerfMs) / 1000;
      if (ageSec < 0 || ageSec > 0.28) continue;
      const dx = splatOrigin[0] - pb.startOrigin[0];
      const dy = splatOrigin[1] - pb.startOrigin[1];
      const dz = splatOrigin[2] - pb.startOrigin[2];
      const along = dx * pb.dirX + dy * pb.dirY + dz * pb.dirZ;
      if (along < -16) continue;
      const perpX = dx - pb.dirX * along;
      const perpY = dy - pb.dirY * along;
      const perpZ = dz - pb.dirZ * along;
      if (perpX * perpX + perpY * perpY + perpZ * perpZ <= 52 * 52) {
        pb.active = false;
        return;
      }
    }
  }

  private getLocalPlayerSnap(snap: WorldSnapshot | null = this.latestSnap): PlayerSnapshot | undefined {
    if (!snap || !this.playerId) return undefined;
    const players = snap.players;
    for (let i = 0; i < players.length; i++) {
      if (players[i].id === this.playerId) return players[i];
    }
    return undefined;
  }

  private isLocalSpectating(snap: WorldSnapshot | null, me: PlayerSnapshot | undefined): boolean {
    if (!snap || !me) return false;
    if (
      Boolean(me.isSpectator) ||
      me.spectateMode === 'chase' ||
      me.spectateMode === 'free' ||
      me.spectateMode === 'auto'
    ) {
      return true;
    }
    return !me.alive && me.respawnMs === 0 && (snap.mode === 'elim' || snap.mode === 'duel');
  }

  private isCurrentlySpectating(): boolean {
    if (!this.joinedRoomId || !this.latestSnap) return false;
    if (this.isIntermissionVoteActive()) return false;
    return this.isLocalSpectating(this.latestSnap, this.getLocalPlayerSnap(this.latestSnap));
  }

  private getActiveVoteState(): MapVoteState | null {
    return this.latestSnap?.voteState ?? this.net.getVoteState();
  }

  private isIntermissionVoteActive(): boolean {
    const snap = this.latestSnap;
    const vote = this.getActiveVoteState();
    return Boolean(snap?.matchOver && vote?.kind === 'intermission');
  }

  private isCallvoteActive(): boolean {
    const vote = this.getActiveVoteState();
    return Boolean(vote?.kind === 'callvote' && !vote.winnerMap);
  }

  private castIntermissionVote(mapName: string): void {
    if (!this.isIntermissionVoteActive()) return;
    this.localVoteChoice = mapName;
    this.net.castVote(mapName);
    this.lastIntermissionDigest = '';
    this.updateVoteUi(performance.now());
  }

  private castCallvote(accept: boolean): void {
    if (!this.isCallvoteActive()) return;
    this.localCallvoteChoice = accept;
    this.net.voteYesNo(accept);
    this.lastCallvoteDigest = '';
    this.updateVoteUi(performance.now());
  }

  private getRemainingVoteMs(vote: MapVoteState, nowPerfMs: number): number {
    if (vote.winnerMap) return 0;
    const snap = this.latestSnap;
    if (vote.kind === 'intermission' && snap?.roundState === 'intermission' && snap.roundTimerMs > 0) {
      return snap.roundTimerMs;
    }
    const elapsed = this.voteStateSyncPerfMs > 0 ? Math.max(0, nowPerfMs - this.voteStateSyncPerfMs) : 0;
    return Math.max(0, vote.remainingMs - elapsed);
  }

  private updateVoteUi(nowPerfMs: number): void {
    const lobbyOpen = !this.lobbyEl.classList.contains('hidden');
    const snap = this.latestSnap;
    const vote = this.getActiveVoteState();

    const intermissionActive = Boolean(this.joinedRoomId && snap?.matchOver && vote?.kind === 'intermission');
    if (intermissionActive && !this.wasIntermissionVoteActive) {
      this.wasIntermissionVoteActive = true;
      this.medalCase.showResult();
      this.localVoteChoice = null;
      this.sendNeutralSuspendInput();
      this.chatHud.closeInput();
      if (this.currentMap?.intermission?.origin) {
        this.engine.setIntermissionCamera(
          this.currentMap.intermission.origin,
          this.currentMap.intermission.angles ?? [0, 0, 0],
        );
      }
      if (this.pointerLocked) {
        this.suppressLobbyOnPointerUnlock = true;
        document.exitPointerLock?.();
      }
      if (snap && this.postmatchHeatmapMountEl) {
        const hmKey = `${snap.roomId}:${snap.mapName}:${snap.roundNumber}:${getTeamScore(snap.scores, 1)}-${getTeamScore(snap.scores, 2)}`;
        if (this.intermissionHeatmapFetchedKey !== hmKey) {
          this.intermissionHeatmapFetchedKey = hmKey;
          this.postmatchHeatmapMountEl.classList.add('hidden');
          void this.loadIntermissionHeatmap(snap, hmKey);
        }
      }
    } else if (!intermissionActive && this.wasIntermissionVoteActive) {
      this.wasIntermissionVoteActive = false;
      this.medalCase.reset();
      this.suppressLobbyOnPointerUnlock = false;
      this.localVoteChoice = null;
      this.intermissionHeatmapFetchedKey = '';
      this.postmatchHeatmapMountEl?.classList.add('hidden');
      this.scoreboardHud.updatePostMatchBoxscore(null);
      this.engine.clearIntermissionCamera();
    }

    if (intermissionActive && !lobbyOpen && snap && vote) {
      this.intermissionVoteOverlayEl.classList.remove('hidden');
      const remMs = this.getRemainingVoteMs(vote, nowPerfMs);
      const remSec = Math.max(0, Math.ceil(remMs / 1000));
      let digest = `${vote.reason}|${getTeamScore(snap.scores, 1)}-${getTeamScore(snap.scores, 2)}-${getTeamScore(snap.scores, 3)}-${getTeamScore(snap.scores, 4)}|${remSec}|${vote.winnerMap ?? ''}|${this.localVoteChoice ?? ''}|${vote.voterCount}/${vote.humanCount}|${snap.mvpId ?? ''}|`;
      for (let i = 0; i < vote.candidates.length; i++) {
        const c = vote.candidates[i];
        digest += `${c.mapName}:${c.votes},`;
      }
      if (digest !== this.lastIntermissionDigest) {
        this.lastIntermissionDigest = digest;
        this.voteWinnerTitleEl.textContent = vote.reason || 'MATCH COMPLETE';
        const box = this.scoreboardHud.updatePostMatchBoxscore(this.buildScoreboardInput(snap));
        if (box) {
          this.voteFinalScoreEl.textContent = `${box.scoreline}  ·  ${snap.mode.toUpperCase()}`;
        } else {
          const t1Name = getTeamColor(snap.teamColors, 1).toUpperCase();
          const t2Name = getTeamColor(snap.teamColors, 2).toUpperCase();
          this.voteFinalScoreEl.textContent = `${t1Name} ${getTeamScore(snap.scores, 1)}  –  ${getTeamScore(snap.scores, 2)} ${t2Name}  ·  ${snap.mode.toUpperCase()}`;
        }
        this.voteCountdownEl.textContent = vote.winnerMap
          ? `LOADING ${vote.winnerMap.toUpperCase()}...`
          : `NEXT MAP IN ${remSec}s`;

        let totalVotes = 0;
        for (let i = 0; i < vote.candidates.length; i++) totalVotes += vote.candidates[i].votes;
        const denom = Math.max(1, totalVotes, vote.humanCount);
        this.voteTallyMetaEl.textContent =
          totalVotes === 1 ? '1 vote cast' : `${totalVotes} votes cast`;

        this.voteCandidatesEl.innerHTML = '';
        const count = Math.min(4, vote.candidates.length);
        for (let i = 0; i < count; i++) {
          const cand = vote.candidates[i];
          const card = document.createElement('button');
          card.type = 'button';
          const isChosen = this.localVoteChoice === cand.mapName;
          const isWinner = vote.winnerMap === cand.mapName;
          card.className = `vote-map-card${isChosen ? ' voted' : ''}${isWinner ? ' winner' : ''}`;

          const top = document.createElement('div');
          top.className = 'vote-map-top';
          const keyBadge = document.createElement('span');
          keyBadge.className = 'vote-key-badge';
          keyBadge.textContent = `[${i + 1}]`;
          const countPill = document.createElement('span');
          countPill.className = 'vote-count-pill';
          countPill.textContent = cand.votes === 1 ? '1 vote' : `${cand.votes} votes`;
          top.appendChild(keyBadge);
          top.appendChild(countPill);

          const titleEl = document.createElement('div');
          titleEl.className = 'vote-map-title';
          titleEl.textContent = cand.title || cand.mapName;

          const slugEl = document.createElement('div');
          slugEl.className = 'vote-map-slug';
          slugEl.textContent = cand.mode ? `${cand.mapName} · ${cand.mode.toUpperCase()}` : cand.mapName;

          const track = document.createElement('div');
          track.className = 'vote-bar-track';
          const fill = document.createElement('div');
          fill.className = 'vote-bar-fill';
          const pct = totalVotes > 0 ? Math.min(100, Math.round((cand.votes / denom) * 100)) : 0;
          fill.style.width = `${pct}%`;
          track.appendChild(fill);

          card.appendChild(top);
          card.appendChild(titleEl);
          card.appendChild(slugEl);
          card.appendChild(track);
          card.addEventListener('click', () => this.castIntermissionVote(cand.mapName));
          this.voteCandidatesEl.appendChild(card);
        }
      }
    } else if (!this.intermissionVoteOverlayEl.classList.contains('hidden')) {
      this.intermissionVoteOverlayEl.classList.add('hidden');
      this.lastIntermissionDigest = '';
    }

    const callvoteActive = Boolean(this.joinedRoomId && vote?.kind === 'callvote' && !vote.winnerMap && !lobbyOpen);
    if (callvoteActive && vote) {
      const key = `${vote.reason}|${vote.callvoteKind ?? ''}|${vote.callvoteValue ?? ''}`;
      if (key !== this.activeCallvoteKey) {
        this.activeCallvoteKey = key;
        this.localCallvoteChoice = null;
      }
      const yesVotes = vote.candidates[0]?.votes ?? 0;
      const noVotes = vote.candidates[1]?.votes ?? 0;
      const secs = Math.max(0, Math.ceil(this.getRemainingVoteMs(vote, nowPerfMs) / 1000));
      const cvDigest = `${key}|${yesVotes}|${noVotes}|${secs}|${String(this.localCallvoteChoice)}`;
      if (cvDigest !== this.lastCallvoteDigest) {
        this.lastCallvoteDigest = cvDigest;
        this.callvoteTextEl.textContent = `VOTE: ${vote.reason} · YES ${yesVotes} / NO ${noVotes} · ${secs}s · [F5] YES · [F6] NO`;
        this.callvoteYesBtn.classList.toggle('chosen', this.localCallvoteChoice === true);
        this.callvoteNoBtn.classList.toggle('chosen', this.localCallvoteChoice === false);
      }
      this.callvoteBannerEl.classList.remove('hidden');
    } else {
      if (this.activeCallvoteKey) {
        this.activeCallvoteKey = '';
        this.localCallvoteChoice = null;
      }
      if (!this.callvoteBannerEl.classList.contains('hidden')) {
        this.callvoteBannerEl.classList.add('hidden');
        this.lastCallvoteDigest = '';
      }
    }
  }

  private resolveChaseTarget(snap: WorldSnapshot, me: PlayerSnapshot): PlayerSnapshot | null {
    const players = snap.players;
    if (this.broadcastJumpTargetId) {
      let foundAlive = false;
      for (let i = 0; i < players.length; i++) {
        const p = players[i];
        if (p.id === this.broadcastJumpTargetId && p.alive && p.id !== me.id) {
          foundAlive = true;
          return p;
        }
      }
      if (!foundAlive) this.broadcastJumpTargetId = null;
    }
    if (me.spectateTargetId) {
      for (let i = 0; i < players.length; i++) {
        const p = players[i];
        if (p.id === me.spectateTargetId && p.alive && p.id !== me.id) return p;
      }
    }
    if (this.lastChaseTargetId) {
      for (let i = 0; i < players.length; i++) {
        const p = players[i];
        if (p.id === this.lastChaseTargetId && p.alive && p.id !== me.id) return p;
      }
    }
    let fallback: PlayerSnapshot | null = null;
    for (let i = 0; i < players.length; i++) {
      const p = players[i];
      if (!p.alive || p.id === me.id) continue;
      if (p.team === me.team) return p;
      if (!fallback) fallback = p;
    }
    return fallback;
  }

  private syncPlatTargets(plats: readonly PlatSnapshot[] | undefined, nowPerfMs: number): void {
    const count = plats ? plats.length : 0;
    if (count === 0) {
      this.interpPlats.length = 0;
      return;
    }
    this.prevPlatSnapAtPerfMs = this.currPlatSnapAtPerfMs > 0 ? this.currPlatSnapAtPerfMs : nowPerfMs - 15.625;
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

  private updateInterpolatedPlats(nowPerfMs: number): void {
    const scene = this.worldScene;
    if (!scene) return;
    const count = this.interpPlats.length;
    if (count === 0) {
      scene.updatePlats(this.latestSnap?.plats);
      return;
    }
    const spanMs = clampNum(this.currPlatSnapAtPerfMs - this.prevPlatSnapAtPerfMs, 10, 64);
    const interpAlpha = clampNum((nowPerfMs - this.currPlatSnapAtPerfMs) / spanMs, 0, 1);
    for (let i = 0; i < count; i++) {
      const tr = this.platTracks[i];
      tr.snap.zOffset = tr.prevZ + (tr.nextZ - tr.prevZ) * interpAlpha;
    }
    scene.updatePlats(this.interpPlats);
  }

  private applyBoundHoldPress(rawCommand: string | null, isRepeat: boolean, inPlayCanvas: boolean): void {
    if (!rawCommand || !inPlayCanvas) return;
    const parts = rawCommand.split(';');
    for (let i = 0; i < parts.length; i++) {
      const cmd = parts[i].trim().toLowerCase();
      if (cmd.charCodeAt(0) === 43 && normalizeHoldAction(cmd)) {
        this.inputState.setActionHeld(cmd, true, isRepeat);
      }
    }
  }

  private isHoldCommandStillHeld(cmd: string): boolean {
    const kb = this.dp2Console.keybinds;
    if (kb.isCommandActive(cmd, this.pressedQ2Keys)) return true;
    if (cmd === '+forward') return kb.getBinding('uparrow') === null && this.keys.has('ArrowUp');
    if (cmd === '+back') return kb.getBinding('downarrow') === null && this.keys.has('ArrowDown');
    if (cmd === '+moveright') return kb.getBinding('rightarrow') === null && this.keys.has('ArrowRight');
    if (cmd === '+moveleft') return kb.getBinding('leftarrow') === null && this.keys.has('ArrowLeft');
    if (cmd === '+movedown') return kb.getBinding('shift') === null && this.keys.has('ShiftLeft');
    return false;
  }

  private syncBoundHoldReleases(rawCommand: string | null): void {
    if (!rawCommand) return;
    const parts = rawCommand.split(';');
    for (let i = 0; i < parts.length; i++) {
      const cmd = parts[i].trim().toLowerCase();
      if (cmd.charCodeAt(0) === 43 && normalizeHoldAction(cmd) && !this.isHoldCommandStillHeld(cmd)) {
        this.inputState.setActionHeld(cmd, false);
      }
    }
  }

  private executeDiscreteBindCommand(
    rawCommand: string,
    repeat: boolean,
    inPlayCanvas: boolean,
    ev?: Event,
  ): boolean {
    const parts = rawCommand.split(';');
    let handled = false;
    for (let i = 0; i < parts.length; i++) {
      const cmd = parts[i].trim().toLowerCase();
      if (!cmd) continue;

      if (cmd === '+moveup') {
        if (inPlayCanvas) {
          ev?.preventDefault?.();
          if (this.isCurrentlySpectating()) {
            if (!repeat) {
              const curMode = this.getLocalPlayerSnap()?.spectateMode;
              this.applyBroadcastCameraMode(curMode === 'free' ? 'chase_3p' : 'free');
            }
            handled = true;
            continue;
          }
          if (!repeat) {
            this.inputState.latch('jump');
          }
          handled = true;
        }
      } else if (cmd === '+attack') {
        if (inPlayCanvas && !repeat) {
          this.inputState.latch('fire');
          handled = true;
        }
      } else if (cmd === '+scores') {
        ev?.preventDefault?.();
        if (this.joinedRoomId) {
          this.showMatchScoreboard();
          handled = true;
        }
      } else if (cmd === 'togglemenu') {
        if (this.isInPlayableSession() && !repeat) {
          if (this.lobbyEl.classList.contains('hidden')) {
            this.sendNeutralSuspendInput();
            this.chatHud.closeInput();
            document.exitPointerLock?.();
            this.lobbyMenu.setInMatch(true);
            this.lobbyEl.classList.remove('hidden');
            this.renderRoomsListIfDirty();
            this.syncPauseTeamSwitchBar();
          } else {
            this.controlsPanel.cancelCapture(true);
            this.lobbyEl.classList.add('hidden');
            if (!this.isIntermissionVoteActive()) {
              this.resumePointerLock(true);
            }
          }
          handled = true;
        }
      } else if (cmd === 'wipevisor') {
        if (!repeat && inPlayCanvas && this.lastAliveState) {
          this.visor.wipe();
          this.fpRig.triggerVisorWipe?.();
          handled = true;
        }
      } else if (cmd === 'inspect') {
        if (!repeat && inPlayCanvas && this.lastAliveState && !this.isCurrentlySpectating()) {
          this.fpRig.triggerInspect?.();
          handled = true;
        }
      } else if (cmd === '+grenade') {
        if (!repeat && inPlayCanvas && this.lastAliveState && this.localGrenadeEstimate > 0) {
          if (RULESET_PRESETS[this.roomSettings.ruleset].cookableBankGrenades) {
            this.grenadeCooking = true;
            this.grenadeCookStartMs = performance.now();
          } else {
            this.inputState.latch('grenade', 0);
          }
          handled = true;
        }
      } else if (cmd === 'smoke') {
        const smokeEnabled = this.practiceActive || this.roomSettings.smokeGrenadesEnabled !== false;
        if (!repeat && inPlayCanvas && this.lastAliveState && smokeEnabled && this.localSmokeEstimate > 0) {
          this.inputState.latch('smoke');
          handled = true;
        }
      } else if (cmd.startsWith('slot')) {
        const slotNum = Number(cmd.slice(4));
        if (Number.isInteger(slotNum) && slotNum >= 1 && slotNum <= SLOT_MARKERS.length) {
          const idx = slotNum - 1;
          if (idx < 4 && this.isIntermissionVoteActive() && this.lobbyEl.classList.contains('hidden')) {
            const cand = this.getActiveVoteState()?.candidates[idx];
            if (cand) {
              ev?.preventDefault?.();
              this.castIntermissionVote(cand.mapName);
              handled = true;
            }
          } else if (inPlayCanvas) {
            this.selectMarker(SLOT_MARKERS[idx]);
            handled = true;
          }
        }
      } else if (cmd === 'dropflag' || cmd === 'dropgun' || cmd === 'dropco2' || cmd === 'emptyco2') {
        if (!repeat && inPlayCanvas && this.joinedRoomId && this.lastAliveState) {
          const kind: ConsoleDropGearKind =
            cmd === 'dropflag' ? 'flag' : cmd === 'dropgun' ? 'gun' : cmd === 'dropco2' ? 'co2' : 'emptyco2';
          this.handleConsoleDropGear(kind);
          handled = true;
        }
      } else if (cmd === '+voicerecord') {
        // A wheel event has no corresponding release. Only enter from a held key/button.
        if (inPlayCanvas && this.joinedRoomId && !this.isCurrentlySpectating() &&
            !this.isDemoReplaying() && !this.practiceActive && !repeat &&
            ev?.isTrusted && !document.hidden && (ev.type === 'keydown' || ev.type === 'mousedown')) {
          ev.preventDefault();
          this.voice.press();
        }
        handled = true;
      } else if (cmd === 'messagemode' || cmd === 'messagemode2') {
        if (!repeat && inPlayCanvas && this.joinedRoomId) {
          ev?.preventDefault?.();
          this.chatHud.openInput(cmd === 'messagemode2' ? 'team' : 'all');
          handled = true;
        }
      } else if (cmd === 'practice_save') {
        if (!repeat && inPlayCanvas && this.practiceActive) {
          this.practiceSaveCheckpoint();
          handled = true;
        }
      } else if (cmd === 'practice_load') {
        if (!repeat && inPlayCanvas && this.practiceActive) {
          this.practiceRestoreCheckpoint();
          handled = true;
        }
      } else if (cmd === 'vote yes') {
        if (this.isCallvoteActive()) {
          ev?.preventDefault?.();
          this.castCallvote(true);
          handled = true;
        }
      } else if (cmd === 'vote no') {
        if (this.isCallvoteActive()) {
          ev?.preventDefault?.();
          this.castCallvote(false);
          handled = true;
        }
      } else if (cmd.startsWith('toggle r_preset')) {
        if (!repeat) {
          ev?.preventDefault?.();
          const next = this.engine.togglePreset();
          this.settings.preset = next;
          this.lowFpsAdvisor.reset();
          this.lowFpsGraceUntilPerfMs = performance.now() + 3500;
          this.syncVisualQualityPresets(next);
          this.syncPresetButtons(next);
          this.syncPresetHeaderLabel();
          this.dp2Console.cvars.set('r_preset', next, { silent: true });
          this.dp2Console.cvars.set('r_gtao', this.engine.gtaoEnabled, { silent: true });
          saveSettings(this.settings);
          handled = true;
        }
      } else if (cmd === 'toggle r_gtao') {
        if (!repeat) {
          ev?.preventDefault?.();
          this.engine.toggleGtao();
          this.settings.preset = this.engine.preset;
          this.lowFpsAdvisor.reset();
          this.lowFpsGraceUntilPerfMs = performance.now() + 3500;
          this.syncVisualQualityPresets(this.engine.preset);
          this.syncPresetButtons(this.engine.preset);
          this.syncPresetHeaderLabel();
          this.dp2Console.cvars.set('r_preset', this.engine.preset, { silent: true });
          this.dp2Console.cvars.set('r_gtao', this.engine.gtaoEnabled, { silent: true });
          saveSettings(this.settings);
          handled = true;
        }
      } else if (cmd === 'toggle cl_showfps') {
        if (!repeat) {
          ev?.preventDefault?.();
          this.settings.showGraph = !this.settings.showGraph;
          this.frametimeWrap.classList.toggle('hidden', !this.settings.showGraph);
          this.dp2Console.cvars.set('cl_showfps', this.settings.showGraph, { silent: true });
          saveSettings(this.settings);
          handled = true;
        }
      } else if (cmd === 'screenshot') {
        if (!repeat) {
          ev?.preventDefault?.();
          this.captureStudio.armSnapshot(this.loadedMapName || 'pbcup');
          handled = true;
        }
      } else if (cmd === 'clip_record') {
        if (!repeat) {
          ev?.preventDefault?.();
          this.captureStudio.toggleRecording(this.canvas, this.loadedMapName || 'pbcup');
          handled = true;
        }
      } else if (cmd === 'toggle_cleanhud') {
        if (!repeat) {
          ev?.preventDefault?.();
          this.captureStudio.toggleCleanHudMode();
          handled = true;
        }
      }
    }
    return handled;
  }

  private handleReleasedBindCommand(rawCommand: string | null): void {
    if (!rawCommand) return;
    this.syncBoundHoldReleases(rawCommand);
    const kb = this.dp2Console.keybinds;
    const parts = rawCommand.split(';');
    for (let i = 0; i < parts.length; i++) {
      const cmd = parts[i].trim().toLowerCase();
      if (cmd === '+grenade' && this.grenadeCooking) {
        const heldMs = performance.now() - this.grenadeCookStartMs;
        this.grenadeCooking = false;
        this.hideGrenadeCookHud();
        const cookMs = heldMs < 90 ? 0 : clampNum(Math.round(heldMs), 0, GRENADE_MAX_COOK_MS);
        this.inputState.latch('grenade', cookMs);
      } else if (cmd === '+voicerecord') {
        this.voice.release();
      } else if (cmd === '+scores' && !kb.isCommandActive('+scores', this.pressedQ2Keys)) {
        this.scoreboardHud.setVisible(false);
      }
    }
  }

  private bindInputEvents(): void {
    document.addEventListener('pointerlockchange', () => {
      this.pointerLocked = document.pointerLockElement === this.canvas;
      this.pointerLockGuard.notifyLockChange(this.pointerLocked, performance.now());
      // The menu may reopen before the browser grants an in-flight lock.
      if (this.pointerLocked && !this.lobbyEl.classList.contains('hidden')) {
        document.exitPointerLock?.();
        return;
      }
      if (!this.pointerLocked && this.isInPlayableSession()) {
        this.sendNeutralSuspendInput();
        if (
          this.suppressLobbyOnPointerUnlock ||
          this.isIntermissionVoteActive() ||
          this.dp2Console.isOpen() ||
          this.chatHud.isTyping() ||
          this.isDemoReplaying() ||
          this.armoryBench?.isOpen()
        ) {
          this.suppressLobbyOnPointerUnlock = false;
        } else {
          this.lobbyMenu.setInMatch(true);
          this.lobbyEl.classList.remove('hidden');
          this.renderRoomsListIfDirty();
          this.syncPauseTeamSwitchBar();
        }
      }
    });

    window.addEventListener('blur', () => {
      this.sendNeutralSuspendInput();
      this.replayDragLooking = false;
    });

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        this.sendNeutralSuspendInput();
        this.replayDragLooking = false;
      }
    });

    // Classic Q2 Mouse2 (+jump) / Custom Mouse Binds: suppress browser right-click context menu on canvas & active play
    this.canvas.addEventListener('contextmenu', (e) => {
      e.preventDefault();
    });
    window.addEventListener('contextmenu', (e) => {
      if (
        this.pointerLocked ||
        (this.isInPlayableSession() && this.lobbyEl.classList.contains('hidden') && !this.isIntermissionVoteActive())
      ) {
        e.preventDefault();
      }
    });

    window.addEventListener(
      'pointerdown',
      () => {
        if (this.isDemoReplaying()) {
          this.sound.unlock();
        }
      },
      { passive: true },
    );

    this.canvas.addEventListener('mousedown', (e) => {
      if (
        this.controlsPanel.isCapturing() ||
        this.dp2Console.isOpen() ||
        this.chatHud.isTyping() ||
        this.armoryBench?.isOpen()
      ) {
        return;
      }
      if (this.demoStudio?.isReplaying()) {
        this.sound.unlock();
        if (e.button === 0 && this.demoStudio.player.getState().povMode === 'free') {
          this.replayDragLooking = true;
        }
        return;
      }
      const inMatchCanvas = Boolean(
        this.isInPlayableSession() && this.lobbyEl.classList.contains('hidden') && !this.isIntermissionVoteActive(),
      );
      if (inMatchCanvas && this.isCurrentlySpectating()) {
        this.sound.unlock();
        this.mapSoundscape.resumeFromUserGesture();
        if (this.mobileViewer.isMobileActive()) {
          return;
        }
        if (e.button === 0) {
          this.cycleBroadcastPlayer(-1);
        } else if (e.button === 2) {
          e.preventDefault();
          this.cycleBroadcastPlayer(1);
        }
        return;
      }

      if (e.button === 2) {
        e.preventDefault();
      }
      if (inMatchCanvas) {
        this.sound.unlock();
        this.mapSoundscape.resumeFromUserGesture();
        if (e.button === 0 && !this.pointerLocked) {
          if (this.pointerLockGuard.isPendingRelock()) {
            this.pointerLockGuard.retryPendingOnGesture(this.canvas, performance.now());
          } else {
            this.resumePointerLock();
          }
          if (this.pointerLockGuard.consumeResumeClick()) {
            return;
          }
        }
      }

      const q2Mouse = mouseButtonToQ2Key(e.button);
      if (q2Mouse) {
        this.pressedQ2Keys.add(q2Mouse);
      }

      if (inMatchCanvas) {
        const boundCmd = this.dp2Console.keybinds.resolveMouseButton(e.button);
        if (boundCmd) {
          this.applyBoundHoldPress(boundCmd, false, true);
          this.executeDiscreteBindCommand(boundCmd, false, true, e);
        }
      }
    });

    window.addEventListener('mouseup', (e) => {
      const q2Mouse = mouseButtonToQ2Key(e.button);
      if (q2Mouse) {
        this.pressedQ2Keys.delete(q2Mouse);
      }
      if (e.button === 0) {
        this.replayDragLooking = false;
      }
      if (this.controlsPanel.isCapturing()) return;
      this.handleReleasedBindCommand(this.dp2Console.keybinds.resolveMouseButton(e.button));
    });

    // High-polling 1000Hz-8000Hz gaming mouse support via pointerrawupdate + getCoalescedEvents!
    if ('onpointerrawupdate' in window) {
      window.addEventListener('pointerrawupdate', (ev) => {
        if (!this.pointerLocked || this.dp2Console.isOpen() || this.chatHud.isTyping() || this.armoryBench?.isOpen()) return;
        this.usingRawPointer = true;
        const pe = ev as PointerEvent;
        const coalesced = pe.getCoalescedEvents?.();
        if (coalesced && coalesced.length > 0) {
          let dx = 0;
          let dy = 0;
          for (let i = 0; i < coalesced.length; i++) {
            dx += coalesced[i].movementX;
            dy += coalesced[i].movementY;
          }
          this.applyMouseDelta(dx, dy);
        } else {
          this.applyMouseDelta(pe.movementX, pe.movementY);
        }
      });
    }

    window.addEventListener('mousemove', (e) => {
      if (this.demoStudio?.isReplaying()) {
        if (this.replayDragLooking && this.demoStudio.player.getState().povMode === 'free') {
          this.replayFreeYaw -= e.movementX * this.mouseSensRad;
          const mPitch = this.dp2Console.cvars.getNumber('m_pitch') ?? DEFAULT_Q2_M_PITCH;
          const nextP =
            this.replayFreePitch +
            computeVerticalPitchDelta(e.movementY, this.mouseSensRad, this.settings.invertMouse, mPitch);
          this.replayFreePitch = clampNum(nextP, -1.46, 1.46);
        }
        return;
      }
      if (!this.pointerLocked || this.usingRawPointer || this.dp2Console.isOpen() || this.chatHud.isTyping() || this.armoryBench?.isOpen()) return;
      this.applyMouseDelta(e.movementX, e.movementY);
    });

    // KeybindStore-driven Wheel bindings (default MWheelDown = +moveup jump, unbound MWheelUp = debounced marker cycle)
    window.addEventListener(
      'wheel',
      (e) => {
        if (
          this.controlsPanel.isCapturing() ||
          !this.pointerLocked ||
          !this.isInPlayableSession() ||
          this.dp2Console.isOpen() ||
          this.chatHud.isTyping() ||
          this.isDemoReplaying() ||
          this.armoryBench?.isOpen()
        ) {
          return;
        }
        e.preventDefault();
        const boundCmd = this.dp2Console.keybinds.resolveWheel(e.deltaY);
        if (boundCmd) {
          this.executeDiscreteBindCommand(boundCmd, false, true, e);
          return;
        }
        if (e.deltaY < 0) {
          const now = performance.now();
          if (now - this.lastWheelSwitchMs < 130) return;
          this.lastWheelSwitchMs = now;
          const curIdx = QUICK_SLOTS.indexOf(this.activeMarker);
          const nextIdx = (curIdx < 0 ? 0 : curIdx + 1) % QUICK_SLOTS.length;
          this.selectMarker(QUICK_SLOTS[nextIdx]);
        }
      },
      { passive: false },
    );

    window.addEventListener('keydown', (e) => {
      if (this.controlsPanel.isCapturing() || this.dp2Console.isOpen() || this.armoryBench?.isOpen()) return;
      if (this.chatHud.isTyping()) {
        this.chatHud.handleKeyDown(e);
        return;
      }
      const activeEl = document.activeElement;
      if (
        activeEl === this.nameInput ||
        activeEl instanceof HTMLInputElement ||
        activeEl instanceof HTMLTextAreaElement ||
        activeEl instanceof HTMLSelectElement
      ) {
        return;
      }
      if (e.code === 'Escape' && !e.repeat) {
        this.sendNeutralSuspendInput();
        return;
      }
      if (e.code === 'F7') {
        e.preventDefault();
        if (!e.repeat) {
          const bytes = this.demoRecorder.captureHighlight(15);
          if (bytes) {
            this.lastDemoBytes = bytes;
            this.downloadDemoBytes(bytes);
            this.showStudioToast('15s Highlight Saved (.dp3demo)', 2400);
          } else {
            this.showStudioToast('Highlight buffer empty · play a few seconds first', 1800);
          }
        }
        return;
      }
      if (this.isDemoReplaying()) {
        this.sound.unlock();
        this.keys.add(e.code);
        return;
      }

      this.keys.add(e.code);
      const q2Key = keyboardCodeToQ2Key(e.code);
      if (q2Key) {
        this.pressedQ2Keys.add(q2Key);
      }

      const lobbyHidden = this.lobbyEl.classList.contains('hidden');
      const inPlayCanvas = Boolean(
        this.isInPlayableSession() && lobbyHidden && !this.isIntermissionVoteActive(),
      );

      this.mapSoundscape.resumeFromUserGesture();

      // Wave 6 Instant Killcam [Space] Skip + Live Spectator Broadcast hotkeys ([Space], [1-8])
      if (lobbyHidden && !this.isIntermissionVoteActive() && !e.repeat) {
        if (this.killcam.isActive() && e.code === 'Space') {
          e.preventDefault();
          this.killcam.skip();
          this.spectatorBroadcastHud.renderKillcam(null);
          return;
        }
        if (this.joinedRoomId && this.isCurrentlySpectating() && this.spectatorBroadcastHud.isVisible()) {
          if (this.spectatorBroadcastHud.handleHotkey(e.code)) {
            e.preventDefault();
            return;
          }
        }
      }

      // Spectator 1st/3rd person POV toggle ([V] while spectating)
      if (e.code === 'KeyV' && !e.repeat && this.joinedRoomId && lobbyHidden && this.isCurrentlySpectating()) {
        this.chasePov = this.chasePov === 'third' ? 'first' : 'third';
        return;
      }

      // Solo Practice quick checkpoint cycle ([ / ]) when unbound to another command
      if (this.practiceActive && this.practiceSession && this.practiceHud && inPlayCanvas && !e.repeat) {
        if (e.code === 'BracketRight' && !this.dp2Console.keybinds.resolveKeyEvent(e.code)) {
          const cp = this.practiceSession.cycleCheckpoint(1);
          this.syncPracticeVfxFromSession();
          this.practiceHud.update(this.practiceSession.getSnapshot());
          if (cp) this.showStudioToast(`ACTIVE CHECKPOINT: ${cp.label}`, 1000);
          return;
        }
        if (e.code === 'BracketLeft' && !this.dp2Console.keybinds.resolveKeyEvent(e.code)) {
          const cp = this.practiceSession.cycleCheckpoint(-1);
          this.syncPracticeVfxFromSession();
          this.practiceHud.update(this.practiceSession.getSnapshot());
          if (cp) this.showStudioToast(`ACTIVE CHECKPOINT: ${cp.label}`, 1000);
          return;
        }
      }

      // Primary KeybindStore dispatch (drives ALL customizable gameplay, chat, practice, drop, marker & HUD binds!)
      const kb = this.dp2Console.keybinds;
      const boundCmd = kb.resolveKeyEvent(e.code);
      if (boundCmd) {
        this.applyBoundHoldPress(boundCmd, e.repeat, inPlayCanvas);
        if (this.executeDiscreteBindCommand(boundCmd, e.repeat, inPlayCanvas, e)) {
          return;
        }
      } else if (inPlayCanvas) {
        if (e.code === 'ArrowUp' && kb.getBinding('uparrow') === null) {
          this.inputState.setActionHeld('forward', true, e.repeat);
        } else if (e.code === 'ArrowDown' && kb.getBinding('downarrow') === null) {
          this.inputState.setActionHeld('back', true, e.repeat);
        } else if (e.code === 'ArrowRight' && kb.getBinding('rightarrow') === null) {
          this.inputState.setActionHeld('moveright', true, e.repeat);
        } else if (e.code === 'ArrowLeft' && kb.getBinding('leftarrow') === null) {
          this.inputState.setActionHeld('moveleft', true, e.repeat);
        } else if (e.code === 'ShiftLeft' && kb.getBinding('shift') === null) {
          this.inputState.setActionHeld('movedown', true, e.repeat);
        }
      }

      // Intermission vote 1-4 fallback even if player rebound digits away from slot1..4
      if (
        this.isIntermissionVoteActive() &&
        lobbyHidden &&
        (e.code === 'Digit1' || e.code === 'Digit2' || e.code === 'Digit3' || e.code === 'Digit4')
      ) {
        const idx = e.code.charCodeAt(5) - 49;
        const cand = this.getActiveVoteState()?.candidates[idx];
        if (cand) {
          e.preventDefault();
          this.castIntermissionVote(cand.mapName);
        }
        return;
      }

      // Capture Studio F8/F9/F10 fallback if unbound in KeybindStore
      if (this.captureStudio.handleKeyDown(e, this.canvas, this.loadedMapName || 'pbcup')) {
        return;
      }
    });

    window.addEventListener('keyup', (e) => {
      this.keys.delete(e.code);
      const q2Key = keyboardCodeToQ2Key(e.code);
      if (q2Key) {
        this.pressedQ2Keys.delete(q2Key);
      }
      if (this.controlsPanel.isCapturing() || this.dp2Console.isOpen()) return;
      const kb = this.dp2Console.keybinds;
      const boundCmd = kb.resolveKeyEvent(e.code);
      this.handleReleasedBindCommand(boundCmd);
      if (e.code === 'ArrowUp' && kb.getBinding('uparrow') === null) {
        this.syncBoundHoldReleases('+forward');
      } else if (e.code === 'ArrowDown' && kb.getBinding('downarrow') === null) {
        this.syncBoundHoldReleases('+back');
      } else if (e.code === 'ArrowRight' && kb.getBinding('rightarrow') === null) {
        this.syncBoundHoldReleases('+moveright');
      } else if (e.code === 'ArrowLeft' && kb.getBinding('leftarrow') === null) {
        this.syncBoundHoldReleases('+moveleft');
      } else if (e.code === 'ShiftLeft' && kb.getBinding('shift') === null) {
        this.syncBoundHoldReleases('+movedown');
      }
    });
  }

  private selectMarker(marker: MarkerId): void {
    if (this.latestSnap?.mode === 'instagib' && marker !== 'pgp') {
      return;
    }
    const changed = marker !== this.activeMarker;
    this.pickupDiffTracker.notifyManualMarkerSwitch(marker, performance.now());
    this.activeMarker = marker;
    this.fpRig.setMarker(marker, this.activeBarrel);
    this.fpRig.setHandMode(normalizeHandMode(this.settings.hand));
    if (changed) {
      this.sound.playMarkerEquip(marker);
    }
    if (this.practiceActive && this.practiceWorld) {
      const simPlayer = this.practiceWorld.players.get(this.practicePlayerId);
      if (simPlayer) {
        this.practiceWorld.switchMarker(simPlayer, marker);
      }
    } else if (this.joinedRoomId) {
      this.net.send({ type: 'switch_marker', marker });
    }
    this.syncWeaponSlotHighlight(marker);
  }

  private triggerHitMarker(nowPerfMs = performance.now(), isElimination = true): void {
    this.lastHitConfirmPerfMs = nowPerfMs;
    const teamColor = this.fpTeamColor ?? 'blue';
    // The field-medal slot owns chains. Preserve the immediate marker and
    // paint flash without a second, client-clock counter under the score.
    this.combatFeedback.recordTag(teamColor, isElimination, nowPerfMs, false);
    this.sound.playHitConfirm(true);
  }

  private ensureMapLoaded(
    mapName: string,
    source: 'bsp' | 'builtin',
    opts?: {
      curtainMode?: LoadingCurtainMode;
      modeLabel?: string;
      isDemo?: boolean;
      demoName?: string;
    },
  ): Promise<void> {
    const requestedMode: LoadingCurtainMode =
      opts?.curtainMode ?? (this.lobbyEl.classList.contains('hidden') ? 'full' : 'prewarm');
    if (this.loadedMapName === mapName && this.currentMap && !this.mapLoadPromise) {
      return Promise.resolve();
    }
    if (this.mapLoadTarget === mapName && this.mapLoadPromise) {
      if (requestedMode === 'full') {
        this.loadingBarrier.promotePrewarmToFull({
          modeLabel: opts?.isDemo
            ? (opts.demoName ? `DEMO · ${opts.demoName}` : 'REPLAY DEMO')
            : opts?.modeLabel,
        });
      }
      return this.mapLoadPromise;
    }
    this.mapLoadTarget = mapName;
    const p = this.loadMapInternal(mapName, source, {
      ...opts,
      curtainMode: requestedMode,
    }).finally(() => {
      if (this.mapLoadPromise === p) {
        this.mapLoadPromise = null;
        this.mapLoadTarget = '';
      }
    });
    this.mapLoadPromise = p;
    return p;
  }

  private releaseBlitz(): void {
    this.primedPlayer?.dispose?.();
    this.primedPlayer = null;
    this.blitzView?.dispose();
    this.blitzView = null;
  }

  private compileForMatch(group: THREE.Group): Promise<boolean> {
    const compile = () => this.engine.compileSceneShaders();
    if (!this.blitzView) return compile();
    const pools: THREE.Group[] = [];
    if (this.engine.backendLabel === 'WebGL2') {
      pools.push(this.vfx.group, this.droppedGear.group);
      const center = this.currentMap?.flags.find((flag) => flag.team === 0);
      if (center) {
        const key = `${center.id}:0:yellow`;
        let flag = this.flagMeshes.get(key);
        if (!flag) {
          flag = createWorldFlagMesh('yellow');
          flag.visible = false;
          this.engine.scene.add(flag);
          this.flagMeshes.set(key, flag);
        }
        pools.push(flag);
      }
    }
    return this.blitzView.compileField(group, pools, this.primedPlayer?.root ?? null, compile);
  }

  private selectAtmosphere(): void {
    this.blitzOverride = null;
    this.airtimeOverride = null;
    if (this.blitzView && this.currentMap) {
      void this.lightBlitz(this.currentMap, this.mapLoadGen);
    } else {
      this.engine.applyAtmospherePack(this.atmosphere, this.settings.atmosphere);
    }
  }

  private async lightBlitz(map: BspMapData, generation: number): Promise<void> {
    const view = this.blitzView;
    if (!view) return;
    const preset = this.settings.atmosphere;
    await view.light(
      preset,
      map.name === 'airtime' ? this.airtimeOverride : this.blitzOverride,
      (name) => this.assetLoader.loadSkyCube(name, '.tga'),
      (cube) => {
        if (this.mapLoadGen !== generation || view !== this.blitzView) return false;
        this.engine.configureLightingForMap(map, cube);
        this.engine.applyAtmospherePack(this.atmosphere, preset);
        return true;
      },
    );
  }

  private async loadMapInternal(
    mapName: string,
    source: 'bsp' | 'builtin',
    opts?: {
      curtainMode?: LoadingCurtainMode;
      modeLabel?: string;
      isDemo?: boolean;
      demoName?: string;
    },
  ): Promise<void> {
    if (this.loadedMapName === mapName && this.currentMap) return;
    // P1-03: Monotonic generation guard + transactional commit ONLY after BSP parse/collider succeed!
    const loadGen = ++this.mapLoadGen;
    const arenaModule = mapName === 'blitz' && source === 'bsp' && !this.blitzStock
      ? import('./render/blitzOpen/scene.js').catch((error) => {
          console.warn('[Blitz Open] Using original field', error);
          return null;
        })
      : mapName === 'airtime' && source === 'bsp' && !this.airtimeStock
        ? import('./render/airtime/scene.js').catch((error) => {
            console.warn('[Airtime] Using original field', error);
            return null;
          })
        : null;
    this.mapLoadActiveCount++;
    this.mapLoadingInProgress = true;
    try {
      this.lowFpsAdvisor.reset();
      this.lowFpsGraceUntilPerfMs = performance.now() + 3500;
      const tStart = performance.now();
      this.statusLine.title = '';

      const entry = this.catalog.find((c) => c.name === mapName);
      const assets = entry?.assets;
      const curtainMode: LoadingCurtainMode =
        opts?.curtainMode ?? (this.lobbyEl.classList.contains('hidden') ? 'full' : 'prewarm');

      this.statusLine.textContent = curtainMode === 'prewarm' ? 'Warming up…' : `Loading ${formatMapLabel(mapName)}…`;

      let mapData: BspMapData | null = null;
      let built: BuiltBspScene | null = null;
      let loadFailed = false;
      let shaderCompilePromise: Promise<void> | null = null;

      const warmupResult = await this.loadingBarrier.runWarmup(
        {
          mapName,
          mapTitle: entry?.title || mapName,
          modeLabel: opts?.modeLabel ?? this.selectedMode.toUpperCase(),
          presetKey: this.engine.preset,
          presetLabel: formatPresetLabel(this.engine.preset, this.engine.gtaoEnabled),
          isDemo: opts?.isDemo,
          demoName: opts?.demoName,
        },
        {
          loadGeometry: async (report) => {
            let parsedMap: BspMapData;
            let matLookup: Record<string, BspMaterialDef> = {};
            let entText: string | undefined;

            if (source === 'bsp') {
              report(0.15, `${mapName}.bsp`);
              // Separate REQUIRED .bsp fetch from OPTIONAL .mat/.ent fetches so optional failure NEVER discards a valid BSP!
              const optionalGlobalMatP =
                assets?.globalMaterials !== false
                  ? fetch('/assets/pball/materials/pball.mat').catch(() => null)
                  : Promise.resolve(null);
              const optionalMapMatP = entry?.hasRemasteredMat
                ? fetch(`/assets/pball/maps/${mapName}.mat`).catch(() => null)
                : Promise.resolve(null);
              const optionalEntP = assets?.entityOverlay
                ? fetch(`/assets/pball/maps/ent/${mapName}.ent`).catch(() => null)
                : Promise.resolve(null);

              try {
                const bspResp = await fetch(`/assets/pball/maps/${mapName}.bsp`);
                if (!bspResp.ok) throw new Error('BSP HTTP ' + bspResp.status);
                const bspBytes = new Uint8Array(await bspResp.arrayBuffer());
                if (this.mapLoadGen !== loadGen) return;

                const [globalMatResp, mapMatResp, entResp] = await Promise.all([
                  optionalGlobalMatP,
                  optionalMapMatP,
                  optionalEntP,
                ]);
                if (this.mapLoadGen !== loadGen) return;

                report(0.55, 'Parsing BSP');
                entText = entResp?.ok ? await entResp.text().catch(() => undefined) : undefined;
                parsedMap = parseBsp(bspBytes, mapName, entText);

                if (globalMatResp?.ok) {
                  const txt = await globalMatResp.text().catch(() => '');
                  if (txt) matLookup = { ...matLookup, ...parseMatFile(txt) };
                }
                if (mapMatResp?.ok) {
                  const txt = await mapMatResp.text().catch(() => '');
                  if (txt) matLookup = { ...matLookup, ...parseMatFile(txt) };
                }
              } catch (err) {
                if (this.mapLoadGen !== loadGen) return;
                // Never silently substitute builtin_speedball during a live authoritative match!
                if (this.joinedRoomId) {
                  loadFailed = true;
                  const reason = err instanceof Error ? err.message : 'network error';
                  this.statusLine.textContent = `Map "${mapName}" failed to load (${reason}) — retrying on next sync...`;
                  this.showStudioToast(`MAP LOAD FAILED: ${mapName.toUpperCase()} (${reason}) — RETRYING`, 3600);
                  return;
                }
                parsedMap = buildBuiltinSpeedballMap();
              }
            } else {
              parsedMap = buildBuiltinSpeedballMap();
            }

            const arena = arenaModule ? await arenaModule : null;
            if (this.mapLoadGen !== loadGen) return;
            report(0.8, 'Building arena');

            const nextCollider = new BspCollider(parsedMap);
            if (this.mapLoadGen !== loadGen) return;

            // Commit map identity ONLY after BSP parse + collider build succeed!
            mapData = parsedMap;
            this.loadedMapName = parsedMap.name;
            this.currentMap = parsedMap;
            this.currentCollider = nextCollider;
            this.mapSurface = inferSurfaceForMap(parsedMap.name);
            this.killcam.notifyMapSwitch();
            this.spectatorBroadcastHud.renderKillcam(null);
            this.resetRemoteInterpBuffers();
            this.predictedStep = 0;
            this.clearLocalPredictedBalls();
            this.visor.clear();
            this.engine.setUnderwaterState(false);
            this.cancelGrenadeCook();

            this.releaseBlitz();
            if (this.mapGroup) {
              this.engine.scene.remove(this.mapGroup);
              this.mapGroup = null;
            }
            this.worldScene = null;
            this.platTracks.length = 0;
            this.interpPlats.length = 0;
            this.vfx.clearSplats();
            this.contactShadows.clear();
            for (const fg of this.flagMeshes.values()) this.engine.scene.remove(fg);
            this.flagMeshes.clear();
            this.flagFloorZCache.clear();
            this.dropFloorZCache.clear();
            const mapPickups = parsedMap.pickups;
            this.pickupFloorZCache = new Float32Array(mapPickups.length);
            for (let pi = 0; pi < mapPickups.length; pi++) {
              const p = mapPickups[pi];
              this.pickupFloorZCache[pi] = resolveBspFloorZQ2(
                parsedMap,
                p.origin[0],
                p.origin[1],
                p.origin[2] + 8,
                p.origin[2] - 72,
                p.origin[2],
              );
            }

            this.assetLoader.setRetailTextures(assets?.retailTextures);
            if (arena) {
              try {
                const time = arena.arenaTime(this.settings.atmosphere, parsedMap.name === 'airtime' ? this.airtimeOverride : this.blitzOverride);
                const field = arena.loadArena(parsedMap, matLookup, this.engine, time);
                if (field) {
                  built = field.built;
                  this.blitzView = field.view;
                }
              } catch (error) {
                console.warn('[Blitz Open] Using original field', error);
              }
            }
            built ??= buildBspSceneInstant(parsedMap, this.assetLoader, matLookup);
            this.worldScene = built;
            const builtAtlas = (built as { lightmapAtlas?: LightmapAtlasLookup | null }).lightmapAtlas ?? null;
            this.vfx.setMap(parsedMap, builtAtlas);
            this.vfx.setSmokeActorIrradiance(built.actorIrradiance ?? null);
            this.pickups.setMap(parsedMap, this.currentCollider);
            this.droppedGear.setMap(parsedMap, this.currentCollider);
            this.worldEntities.bindBspScene(built, parsedMap);
            this.engine.clearIntermissionCamera();
            this.syncVisualQualityPresets(this.engine.preset);
            this.lobbyDirector.reset();
            // Keep new map geometry hidden until compileSceneShaders() resolves so WebGPU never races uncompiled pipelines!
            built.group.visible = false;
            this.mapGroup = built.group;
            this.engine.scene.add(built.group);
            this.engine.configureLightingForMap(parsedMap, null);
            this.engine.applyAtmospherePack(this.atmosphere, this.settings.atmosphere);
            this.atmosphere.setWeather(this.settings.weather);
            this.sound.setMapAmbience(parsedMap.name, entText);
            const mapSpeakers =
              parsedMap.speakers && parsedMap.speakers.length > 0
                ? parsedMap.speakers
                : extractTargetSpeakersFromEntities(parsedMap.entities);
            void this.mapSoundscape.loadMap(parsedMap.name, mapSpeakers, entry?.tags);
            void this.mapSoundscape.setWeather(this.settings.weather);
            this.mapBrowser.setActiveMap(parsedMap.name);
            report(1);
          },
          loadAssets: async (report) => {
            if (loadFailed || !mapData || !built || this.mapLoadGen !== loadGen) return;
            const targetMap = mapData;
            const texPromises =
              built.streamingPromises && built.streamingPromises.length > 0
                ? [...built.streamingPromises]
                : [built.streamingDone];

            const skyCandidate = entry?.recommendedSky ?? targetMap.sky;
            let skyPromise: Promise<void> = Promise.resolve();
            if (this.blitzView) {
              skyPromise = this.lightBlitz(targetMap, loadGen);
            } else if (targetMap.source === 'bsp') {
              skyPromise = this.assetLoader.loadSkyCube(skyCandidate, assets?.skyExtension).then((skyCube) => {
                if (this.mapLoadGen === loadGen && skyCube) {
                  this.engine.configureLightingForMap(targetMap, skyCube);
                  this.engine.applyAtmospherePack(this.atmosphere, this.settings.atmosphere);
                }
              });
            }

            const propsPromise = this.worldEntities.loadMapProps(targetMap).then(() => undefined);
            const allAssetTasks: Promise<void>[] = [...texPromises, skyPromise, propsPromise];
            const texCount = texPromises.length;

            await trackPromiseListProgress(allAssetTasks, (done, total, frac) => {
              const label =
                done < texCount
                  ? `${done}/${texCount} textures`
                  : done < total
                    ? 'Sky & map props'
                    : 'Textures & sky ready';
              report(frac, label);
            });
          },
          loadModels: async (report) => {
            if (loadFailed || this.mapLoadGen !== loadGen) return;
            const marker = this.activeMarker;
            const athlete = loadPlayerIqm().catch(() => null);
            const tasks: Promise<unknown>[] = [
              loadSharedAthleteAtlas().catch(() => null),
              athlete,
              loadViewModelMd3(marker).catch(() => null),
              loadViewModelMaterials(marker).catch(() => null),
            ];
            if (this.blitzView && this.engine.backendLabel === 'WebGL2') {
              this.droppedGear.prepareMarker('autococker');
              tasks.push(athlete.then(async (loaded) => {
                if (!loaded || this.mapLoadGen !== loadGen || !this.blitzView) return;
                this.primedPlayer = createThirdPersonPlayerRig('red');
                await this.primedPlayer.initialMarkerReady;
              }));
            }
            await trackPromiseListProgress(tasks, (_done, _total, frac) => {
              report(frac);
            });
          },
          compileShaders: async () => {
            if (loadFailed || !built || this.mapLoadGen !== loadGen) return;
            const compileP = this.compileForMatch(built.group).then(
              () => {
                if (built && this.mapLoadGen === loadGen && !loadFailed) {
                  built.group.visible = true;
                }
              },
              () => {
                if (built && this.mapLoadGen === loadGen && !loadFailed) {
                  built.group.visible = true;
                }
              },
            );
            shaderCompilePromise = compileP;
            await compileP;
          },
          bakeShadows: () => {
            if (loadFailed || this.mapLoadGen !== loadGen || !built?.group.visible) return;
            this.engine.bakeStaticShadows();
          },
          renderWarmupFrame: () => {
            if (loadFailed || this.mapLoadGen !== loadGen || !built?.group.visible) return;
            this.engine.renderWarmupFrame();
          },
        },
        curtainMode,
        // The driver's link promises are awaited below in either case.
        // Keep the two texture-upload frames inside the loading curtain.
        arenaModule && this.engine.backendLabel === 'WebGL2'
          ? { shaderCompileTimeoutMs: 5000, maxWaitMs: 8000 }
          : undefined,
      );

      if (shaderCompilePromise) {
        await shaderCompilePromise;
      }

      if (loadFailed || this.mapLoadGen !== loadGen || !mapData || !built || warmupResult.status === 'cancelled') {
        return;
      }

      const loadedMap: BspMapData = mapData;
      const loadedBuilt: BuiltBspScene = built;
      loadedBuilt.group.visible = true;
      const totalMs = Math.round(performance.now() - tStart);
      this.lastFramePerfMs = performance.now();
      this.lowFpsAdvisor.reset();
      this.lowFpsGraceUntilPerfMs = performance.now() + 3500;
      this.statusLine.textContent = curtainMode === 'prewarm'
        ? this.lobbyInvite.rejection ?? 'Game ready'
        : `${formatMapLabel(loadedMap.name)} ready`;
      this.statusLine.title = `${totalMs}ms · ${loadedBuilt.drawCalls} world calls · ${loadedMap.brushes.length} brushes`;
    } finally {
      this.mapLoadActiveCount = Math.max(0, this.mapLoadActiveCount - 1);
      this.mapLoadingInProgress = this.mapLoadActiveCount > 0;
    }
  }

  private processSnapshotFeedback(snap: WorldSnapshot, localId: string | null, nowPerfMs: number): void {
    if (snap.medals && this.medalBook.mode !== 'off' && this.medalBook.volume) {
      void this.medalAnnouncer.prepare();
    }
    const play = this.medalBook.observe(snap, localId, this.practiceActive);
    if (play) {
      this.medalCase.updateCount();
      // The vote metadata can open the recap before the matching binary frame.
      if (snap.matchOver && this.wasIntermissionVoteActive) this.medalCase.showResult();
      if (this.combatFeedbackHud.pushMedal(play, nowPerfMs)) this.medalAnnouncer.call(play, nowPerfMs);
    }
    this.pickupDiffTracker.diff(snap, localId, (ev: Readonly<PickupDiffEvent>) => {
      if (ev.category === 'pickup') {
        const label =
          ev.kind === 'grenade' || ev.kind === 'smoke'
            ? `Picked up ${ev.detail}`
            : `Picked up ${ev.label}`;
        this.combatFeedbackHud.pushPickup(label, ev.accent, nowPerfMs);
      } else {
        this.combatFeedbackHud.pushEvent(ev.label, ev.detail, ev.accent, nowPerfMs);
      }
    });
  }

  private onSnapshot(snap: WorldSnapshot): void {
    const now = performance.now();
    this.demoRecorder.pushSnapshot(snap, now);
    this.latestSnap = snap;
    if (snap.mode !== this.activeRoomMode) {
      this.activeRoomMode = snap.mode;
      this.killcam.notifyModeSwitch();
      this.spectatorBroadcastHud.renderKillcam(null);
    }
    this.lastSnapAtPerfMs = now;
    if (this.isDemoReplaying()) {
      return;
    }
    const simulationMs = snap.tick * (SIM_DT * 1000);
    if (this.remoteInterpClock.observeTick(simulationMs, now, this.net.binaryActive, this.net.jitterMs)) {
      for (const rem of this.remotes.values()) resetRemoteInterpBuffer(rem.interp);
    }
    if (snap.rooms.length > 0) {
      this.rooms = snap.rooms;
      this.renderRoomsListIfDirty();
    }
    if (snap.settings) {
      this.applyAuthoritativeRoomSettings(snap.settings);
    }
    this.syncPlatTargets(snap.plats, now);

    if (snap.mapName !== this.loadedMapName) {
      const cat = this.catalog.find((m) => m.name === snap.mapName);
      void this.ensureMapLoaded(snap.mapName, cat?.source ?? 'builtin', {
        curtainMode: this.lobbyEl.classList.contains('hidden') ? 'full' : 'prewarm',
        modeLabel: snap.mode.toUpperCase(),
      });
    }

    let mySnap: PlayerSnapshot | undefined;
    for (let i = 0; i < snap.players.length; i++) {
      if (snap.players[i].id === this.playerId) {
        mySnap = snap.players[i];
        break;
      }
    }

    this.voice.setTeam(this.joinedRoomId && !snap.matchOver && !this.isLocalSpectating(snap, mySnap)
      ? mySnap?.team : undefined);
    if (mySnap && this.lastSession && this.joinedRoomId && this.lastSession.roomId === this.joinedRoomId &&
        Boolean(this.lastSession.spectate) !== Boolean(mySnap.isSpectator)) {
      this.lastSession.spectate = Boolean(mySnap.isSpectator);
      this.syncBrowserUrl(this.joinedRoomId, snap.mapName, snap.mode);
    }

    // Authoritative grenade events: detonate pop, bounce clink, and DP2 smoke deploy burst!
    let detonatedThisSnap = false;
    if (snap.grenadeEvents && snap.grenadeEvents.length > 0) {
      for (let i = 0; i < snap.grenadeEvents.length; i++) {
        const ev = snap.grenadeEvents[i];
        q2ToThreeInto(ev.origin, TMP_SPLAT_POS);
        if (ev.kind === 'detonate') {
          detonatedThisSnap = true;
          this.vfx.spawnGrenadeBurst(ev.origin, ev.color);
          this.sound.playGrenadePop(TMP_SPLAT_POS);
        } else if (ev.kind === 'bounce') {
          this.sound.playGrenadeBounce(TMP_SPLAT_POS);
        } else if (ev.kind === 'smoke_deploy') {
          this.vfx.spawnSmokeDeployBurst(ev.origin, ev.color);
          this.sound.playGrenadeBounce?.(TMP_SPLAT_POS);
        }
      }
    }

    (this.sound as SoundEngine & {
      playBallistics?: (snap: WorldSnapshot, localPlayerId: string | null, alive: boolean) => void;
    }).playBallistics?.(snap, this.playerId, !!mySnap?.alive);

    // Apply paint splats + grenade burst fallback + instant 0ms hit-confirm + jersey paint hits + 3D HRTF audio
    for (let i = 0; i < snap.splats.length; i++) {
      const sp = snap.splats[i];
      this.vfx.addSplat(sp);
      q2ToThreeInto(sp.origin, TMP_SPLAT_POS);

      if (sp.grenadeBurst && !detonatedThisSnap) {
        this.vfx.spawnGrenadeBurst(sp.origin, sp.color);
        this.sound.playGrenadePop(TMP_SPLAT_POS);
      }
      if (sp.hitPlayerId) {
        const localIsSpectator = !mySnap || Boolean(mySnap.isSpectator) || !mySnap.alive;
        if (sp.hitPlayerId === this.playerId) {
          if (!localIsSpectator && !this.isDemoReplaying()) {
            this.visor.addSplash(sp.color, sp.hitZone === 'head' ? 1.15 : 0.9);
            this.lastVisorSplashPerfMs = now;
            this.fpRig.addPaintSplash?.(sp.color, 0.85);
          }
          if (sp.shooterId && sp.shooterId !== this.playerId) {
            const atk = snap.players.find((p) => p.id === sp.shooterId);
            if (atk) {
              this.lastAttackerInfo = {
                id: atk.id,
                name: atk.name,
                team: atk.team,
                marker: atk.marker,
                hitZone: sp.hitZone,
                atMs: now,
              };
            }
          }
        } else {
          const hitRem = this.remotes.get(sp.hitPlayerId);
          if (hitRem) {
            const hitRadiusM = sp.radius ? clampNum(sp.radius * Q2_TO_M, 0.12, 0.36) : undefined;
            if (sp.hitLocalOffset) {
              hitRem.rig.addPaintHitFromOffset?.(sp.hitLocalOffset, sp.color, sp.hitZone, hitRadiusM);
            } else {
              q2ToThreeInto(sp.origin, TMP_POS);
              hitRem.rig.root.updateMatrixWorld(false);
              hitRem.rig.root.worldToLocal(TMP_POS);
              hitRem.rig.addPaintHit?.(TMP_POS, sp.color, hitRadiusM, sp.hitZone);
            }
          }
        }
      }
      if (sp.hitPlayerId && sp.shooterId === this.playerId && sp.hitPlayerId !== this.playerId) {
        this.triggerHitMarker(now);
      }
      if (sp.shooterId === this.playerId && !sp.grenadeBurst) {
        this.retirePredictedBallNearSplat(sp.origin, now);
      }

      const distM = mySnap
        ? Math.hypot(
            sp.origin[0] - mySnap.origin[0],
            sp.origin[1] - mySnap.origin[1],
            sp.origin[2] - mySnap.origin[2],
          ) / 32
        : 8;
      this.sound.playSplat(Boolean(sp.hitPlayerId), distM, TMP_SPLAT_POS, sp.surface);
    }

    // Emit remote cold CO2 barrel vapor puffs from authoritative shotEvents (capped at 4/snap)
    let remoteCo2Puffs = 0;
    if (snap.shotEvents && snap.shotEvents.length > 0) {
      for (let i = 0; i < snap.shotEvents.length && remoteCo2Puffs < 4; i++) {
        const se = snap.shotEvents[i];
        if (se.shooterId === this.playerId) continue;
        this.vfx.spawnMuzzleCo2(se.origin, se.dir, { isLocal: false });
        remoteCo2Puffs++;
      }
    }

    // Detect newly spawned remote shots (legacy 3D HRTF audio + 3P recoil + CO2 fallback) & retire matching local predicted balls!
    this.currProjIds.clear();
    let remoteShotsPlayed = 0;
    for (let i = 0; i < snap.projectiles.length; i++) {
      const pr = snap.projectiles[i];
      this.currProjIds.add(pr.id);
      if (pr.kind === 'grenade' || pr.kind === 'smoke' || this.prevProjIds.has(pr.id)) continue;

      if (pr.ownerId === this.playerId) {
        this.retireMatchingPredictedBall(pr.origin, pr.velocity, now);
      } else {
        const rem = this.remotes.get(pr.ownerId);
        if (rem) {
          rem.rig.triggerRecoil?.(MARKER_PROFILES[rem.marker].recoilKick);
        }
        if (snap.shotEvents === undefined && remoteCo2Puffs < 3) {
          const vLen = Math.hypot(pr.velocity[0], pr.velocity[1], pr.velocity[2]) || 1;
          TMP_REMOTE_DIR_Q2[0] = pr.velocity[0] / vLen;
          TMP_REMOTE_DIR_Q2[1] = pr.velocity[1] / vLen;
          TMP_REMOTE_DIR_Q2[2] = pr.velocity[2] / vLen;
          this.vfx.spawnMuzzleCo2(pr.origin, TMP_REMOTE_DIR_Q2, { isLocal: false });
          remoteCo2Puffs++;
        }
        if (snap.shotEvents === undefined && remoteShotsPlayed < 3) {
          q2ToThreeInto(pr.origin, TMP_SPLAT_POS);
          this.sound.playMarkerShot(rem?.marker ?? 'autococker', 0.26, TMP_SPLAT_POS);
          remoteShotsPlayed++;
        }
      }
    }
    const swapSet = this.prevProjIds;
    this.prevProjIds = this.currProjIds;
    this.currProjIds = swapSet;

    this.worldEntities.processShatterEvents(snap.shatterEvents);
    this.processSnapshotFeedback(snap, this.playerId, now);

    // Wave 6 Instant Killcam: record active MP footage into rolling 3.5s ring (0 overhead in Practice/Replay/Spectate)
    const isSpecOrObs = Boolean(
      mySnap?.isSpectator ||
        mySnap?.spectateMode === 'chase' ||
        mySnap?.spectateMode === 'free' ||
        mySnap?.spectateMode === 'auto',
    );
    this.killcam.recordFrame(snap, now, {
      alive: Boolean(mySnap?.alive),
      isSpectator: isSpecOrObs,
      isPractice: this.practiceActive,
      isReplay: this.isDemoReplaying(),
    });
    if (snap.matchOver) {
      this.killcam.notifyMatchEnd();
      this.spectatorBroadcastHud.renderKillcam(null);
    }

    // Reconcile local player prediction cleanly against authoritative 64Hz server (ZERO alloc!)
    if (mySnap && this.currentCollider) {
      const myTeamColor = getTeamColor(snap.teamColors, mySnap.team);
      if (myTeamColor !== this.fpTeamColor) {
        this.fpTeamColor = myTeamColor;
        this.fpRig.setTeamColor?.(myTeamColor);
      }

      const swapMs = mySnap.co2SwappingMs ?? 0;
      if (swapMs > 0 && this.prevCo2SwappingMs <= 0) {
        this.fpRig.triggerCo2Swap?.(mySnap.co2Size, swapMs);
      }
      this.prevCo2SwappingMs = swapMs;
      this.fpRig.setNoAir?.(Boolean(mySnap.noAir));

      if (this.lastRoundNumber > 0 && snap.roundNumber !== this.lastRoundNumber) {
        this.droppedGear.clear();
        // Winners move back to spawn without an alive/dead transition.
        for (const rem of this.remotes.values()) {
          resetRemoteInterpBuffer(rem.interp);
          rem.rig.clearPaintHits?.();
        }
        this.killcam.notifyRoundReset();
        this.spectatorBroadcastHud.renderKillcam(null);
        this.needsSpawnYawSync = true;
        this.visor.clear();
        this.fpRig.clearPaintSplash?.();
        this.combatFeedback.resetStreak();
        this.cameraJuice.resetSprings();
        this.cancelGrenadeCook();
        this.inputState.onRespawn();
        this.predictedStep = 0;
        this.clearLocalPredictedBalls();
      }
      this.lastRoundNumber = snap.roundNumber;

      // Backup hit-marker trigger if kill counter increments without a matching shooterId splat
      if (this.lastMyKills >= 0 && mySnap.kills > this.lastMyKills && now - this.lastHitConfirmPerfMs > 180) {
        this.triggerHitMarker(now, true);
      }
      this.lastMyKills = mySnap.kills;

      const justRespawned = mySnap.alive && !this.lastAliveState;
      const justEliminated = !mySnap.alive && this.lastAliveState;
      if (justEliminated) {
        this.inputState.onDeath();
        this.combatFeedback.resetStreak();
        this.cameraJuice.resetSprings();
        if (!isSpecOrObs && !this.isDemoReplaying() && now - this.lastVisorSplashPerfMs > 140) {
          const splashTeam = this.lastAttackerInfo?.team ?? (mySnap.team === 1 ? 2 : 1);
          this.visor.addSplash(getTeamColor(snap.teamColors, splashTeam), 1.05);
          this.lastVisorSplashPerfMs = now;
        }
        if (!snap.matchOver && !isSpecOrObs && !this.practiceActive && !this.isDemoReplaying()) {
          let killerId = '';
          let killerName = '';
          let killerTeam: TeamId = 1;
          let killerMarker: MarkerId = 'autococker';
          let hitZone: HitZone | undefined;

          if (this.lastAttackerInfo && now - this.lastAttackerInfo.atMs < 2000) {
            killerId = this.lastAttackerInfo.id;
            killerName = this.lastAttackerInfo.name;
            killerTeam = this.lastAttackerInfo.team;
            killerMarker = this.lastAttackerInfo.marker;
            hitZone = this.lastAttackerInfo.hitZone;
          } else {
            // Fallback to newest killfeed record targeting local player
            for (let ki = snap.kills.length - 1; ki >= 0; ki--) {
              const k = snap.kills[ki];
              if (k.victimName === mySnap.name && k.killerName !== mySnap.name) {
                const atk = snap.players.find((p) => p.name === k.killerName && p.team === k.killerTeam);
                if (atk) {
                  killerId = atk.id;
                  killerName = atk.name;
                  killerTeam = atk.team;
                  killerMarker = atk.marker;
                  break;
                }
              }
            }
          }
          if (killerId && killerId !== this.playerId) {
            const started = this.killcam.triggerKillcam({
              killerId,
              victimId: this.playerId ?? undefined,
              killerName,
              killerTeam,
              marker: killerMarker,
              hitZone,
              triggerTimeMs: now,
              isSpectator: isSpecOrObs,
              isPractice: this.practiceActive,
              isReplay: this.isDemoReplaying(),
            });
            if (started) this.droppedGear.clear();
          }
        }
      }
      if (justRespawned) {
        this.killcam.notifyRespawn();
        this.spectatorBroadcastHud.renderKillcam(null);
        this.lastAttackerInfo = null;
        this.needsSpawnYawSync = true;
        this.visor.clear();
        this.fpRig.clearPaintSplash?.();
        this.combatFeedback.resetStreak();
        this.cameraJuice.resetSprings();
        this.cancelGrenadeCook();
        this.inputState.onRespawn();
        this.lastChaseTargetId = null;
        this.chaseCamInitialized = false;
        this.freeCamActive = false;
        this.predictedStep = 0;
        this.localStrideDist = 0;
        this.prevLocalAirVz = 0;
        this.prevLocalVelQ2[0] = mySnap.velocity[0];
        this.prevLocalVelQ2[1] = mySnap.velocity[1];
        this.prevLocalVelQ2[2] = mySnap.velocity[2];
        this.clearLocalPredictedBalls();
        this.localGrenadeEstimate = typeof mySnap.grenades === 'number' ? mySnap.grenades : 2;
        this.localSmokeEstimate =
          typeof mySnap.smokeGrenades === 'number'
            ? mySnap.smokeGrenades
            : this.roomSettings.smokeGrenadesEnabled === false
              ? 0
              : 1;
      }
      this.lastAliveState = mySnap.alive;
      if (typeof mySnap.grenades === 'number') {
        this.localGrenadeEstimate = mySnap.grenades;
      }
      if (typeof mySnap.smokeGrenades === 'number') {
        this.localSmokeEstimate = mySnap.smokeGrenades;
      }

      const roundBreak = snap.settings?.publicCtfRounds && snap.roundState === 'intermission';
      if (!mySnap.alive || roundBreak) {
        this.cancelGrenadeCook();
        this.predictedStep = 0;
        this.localPmove.origin[0] = mySnap.origin[0];
        this.localPmove.origin[1] = mySnap.origin[1];
        this.localPmove.origin[2] = mySnap.origin[2];
        this.localPmove.velocity[0] = 0;
        this.localPmove.velocity[1] = 0;
        this.localPmove.velocity[2] = 0;
        this.localPmove.onGround = mySnap.onGround ?? false;
        this.localPmove.jumpHeld = false;
        this.localPmove.rampSliding = false;
        this.localPmove.crouchSliding = false;
        this.localPmove.stepDeltaZ = 0;
        this.inputRingCount = 0;
        if (roundBreak && mySnap.alive) {
          this.prevLocalOrigin[0] = mySnap.origin[0];
          this.prevLocalOrigin[1] = mySnap.origin[1];
          this.prevLocalOrigin[2] = mySnap.origin[2];
          this.localPmove.ducked = mySnap.ducked;
          this.prevLocalEye = this.localPmove.eyeHeight = mySnap.ducked ? DUCK_EYE_Z : STAND_EYE_Z;
        }
      } else if (this.needsSpawnYawSync) {
        // Sync initial spawn / respawn / map-change view straight downfield (never clobbers live mouse look!)
        this.yaw = mySnap.yaw;
        this.pitch = 0;
        this.needsSpawnYawSync = false;
        this.inputRingCount = 0;
        this.predictedStep = 0;
        this.localPmove.origin[0] = mySnap.origin[0];
        this.localPmove.origin[1] = mySnap.origin[1];
        this.localPmove.origin[2] = mySnap.origin[2];
        this.localPmove.velocity[0] = mySnap.velocity[0];
        this.localPmove.velocity[1] = mySnap.velocity[1];
        this.localPmove.velocity[2] = mySnap.velocity[2];
        this.localPmove.onGround = mySnap.onGround ?? false;
        this.localPmove.jumpHeld = mySnap.jumpHeld ?? false;
        this.localPmove.ducked = mySnap.ducked;
        this.localPmove.rampSliding = mySnap.rampSliding ?? false;
        this.localPmove.crouchSliding = mySnap.crouchSliding ?? false;
        this.localPmove.eyeHeight = mySnap.ducked ? DUCK_EYE_Z : STAND_EYE_Z;
        this.localPmove.stepDeltaZ = 0;
        this.localPmove.waterLevel = 0;
        this.localPmove.waterJumpTime = 0;
        this.prevLocalOrigin[0] = mySnap.origin[0];
        this.prevLocalOrigin[1] = mySnap.origin[1];
        this.prevLocalOrigin[2] = mySnap.origin[2];
        this.prevLocalEye = this.localPmove.eyeHeight;
      } else {
        // Trim acknowledged inputs from head of circular ring in O(k), ZERO shifts/allocs!
        while (this.inputRingCount > 0) {
          const oldest = this.inputPool[this.inputRingHead];
          if (oldest.seq <= mySnap.lastAckSeq) {
            this.inputRingHead = (this.inputRingHead + 1) & (INPUT_POOL_CAP - 1);
            this.inputRingCount--;
          } else {
            break;
          }
        }

        // Seed reconciled PmoveState strictly from authoritative mySnap (P1-05: preserve water state & dynamic boxes!)
        const rec = this.scratchReconcile;
        rec.origin[0] = mySnap.origin[0];
        rec.origin[1] = mySnap.origin[1];
        rec.origin[2] = mySnap.origin[2];
        rec.velocity[0] = mySnap.velocity[0];
        rec.velocity[1] = mySnap.velocity[1];
        rec.velocity[2] = mySnap.velocity[2];
        rec.onGround = mySnap.onGround ?? this.localPmove.onGround;
        rec.jumpHeld = mySnap.jumpHeld ?? false;
        rec.ducked = mySnap.ducked;
        rec.rampSliding = mySnap.rampSliding ?? false;
        rec.crouchSliding = mySnap.crouchSliding ?? false;
        rec.eyeHeight = mySnap.ducked ? DUCK_EYE_Z : STAND_EYE_Z;
        rec.stepDeltaZ = 0;
        rec.waterLevel = this.localPmove.waterLevel ?? 0;
        rec.waterJumpTime = this.localPmove.waterJumpTime ?? 0;

        const physicsCfg = PHYSICS_PRESETS[this.roomSettings.physicsPreset];
        const dynBoxes = this.refreshDynamicColliderBoxes();
        for (let i = 0; i < this.inputRingCount; i++) {
          const pkt = this.inputPool[(this.inputRingHead + i) & (INPUT_POOL_CAP - 1)];
          stepPmove(this.currentCollider, rec, pkt, SIM_DT, physicsCfg, dynBoxes);
        }

        const err = Math.hypot(
          rec.origin[0] - this.localPmove.origin[0],
          rec.origin[1] - this.localPmove.origin[1],
          rec.origin[2] - this.localPmove.origin[2],
        );
        if (err > 48) {
          this.localPmove.origin[0] = rec.origin[0];
          this.localPmove.origin[1] = rec.origin[1];
          this.localPmove.origin[2] = rec.origin[2];
          this.localPmove.velocity[0] = rec.velocity[0];
          this.localPmove.velocity[1] = rec.velocity[1];
          this.localPmove.velocity[2] = rec.velocity[2];
          this.localPmove.onGround = rec.onGround;
          this.localPmove.jumpHeld = rec.jumpHeld;
          this.localPmove.ducked = rec.ducked;
          this.localPmove.rampSliding = rec.rampSliding;
          this.localPmove.crouchSliding = rec.crouchSliding;
          this.localPmove.eyeHeight = rec.eyeHeight;
          this.localPmove.stepDeltaZ = 0;
          this.localPmove.waterLevel = rec.waterLevel;
          this.localPmove.waterJumpTime = rec.waterJumpTime;
          this.prevLocalOrigin[0] = rec.origin[0];
          this.prevLocalOrigin[1] = rec.origin[1];
          this.prevLocalOrigin[2] = rec.origin[2];
          this.predictedStep = 0;
        } else if (err > 1.5) {
          this.localPmove.origin[0] += (rec.origin[0] - this.localPmove.origin[0]) * 0.35;
          this.localPmove.origin[1] += (rec.origin[1] - this.localPmove.origin[1]) * 0.35;
          this.localPmove.origin[2] += (rec.origin[2] - this.localPmove.origin[2]) * 0.35;
          this.localPmove.velocity[0] = rec.velocity[0];
          this.localPmove.velocity[1] = rec.velocity[1];
          this.localPmove.velocity[2] = rec.velocity[2];
          this.localPmove.onGround = rec.onGround;
          this.localPmove.jumpHeld = rec.jumpHeld;
          this.localPmove.ducked = rec.ducked;
          this.localPmove.rampSliding = rec.rampSliding;
          this.localPmove.crouchSliding = rec.crouchSliding;
          this.localPmove.eyeHeight = rec.eyeHeight;
        }
      }

      if (mySnap.marker !== this.activeMarker || mySnap.barrel !== this.activeBarrel) {
        const markerChanged = mySnap.marker !== this.activeMarker;
        this.activeMarker = mySnap.marker;
        this.activeBarrel = mySnap.barrel;
        this.fpRig.setMarker(mySnap.marker, mySnap.barrel);
        if (markerChanged && mySnap.alive && !justRespawned) {
          this.sound.playMarkerEquip(mySnap.marker);
        }
      }
      // Wave 5 P3 Fix: Always synchronize bottom-right weapon-slot active highlight to authoritative me.marker!
      this.syncWeaponSlotHighlight(mySnap.marker);
      this.updateHud(snap, mySnap);
    }

    // Push timestamped samples into each remote player's preallocated interpolation ring
    const localTeam: TeamId | 0 = mySnap?.team ?? 0;
    const localTeamChanged = localTeam !== this.lastLocalTeam;
    if (localTeamChanged && this.lastLocalTeam !== 0) {
      this.killcam.notifyTeamSwitch();
      this.spectatorBroadcastHud.renderKillcam(null);
    }
    this.lastLocalTeam = localTeam;
    const activeScrim = snap.scrim ?? this.activeScrimState;
    if (activeScrim) {
      this.scrimPanel.update(activeScrim, {
        localPlayerId: this.playerId,
        players: snap.players,
        countdownMs: snap.roundCountdownMs,
      });
      this.scrimPanel.updateBanner(activeScrim, {
        localPlayerId: this.playerId,
        players: snap.players,
        countdownMs: snap.roundCountdownMs,
      });
    }
    this.seenRemoteIds.clear();
    for (let i = 0; i < snap.players.length; i++) {
      const p = snap.players[i];
      if (p.id === this.playerId) continue;
      this.seenRemoteIds.add(p.id);
      const teamColor = getTeamColor(snap.teamColors, p.team);
      const elimPose: EliminatedPose = p.eliminatedPose ?? 'none';
      const isSpec = Boolean(p.isSpectator);
      let rem = this.remotes.get(p.id);
      if (!rem) {
        const rig = this.primedPlayer ?? createThirdPersonPlayerRig(teamColor);
        if (this.primedPlayer) {
          this.primedPlayer = null;
          rig.setTeamColor(teamColor);
        }
        rig.setActiveMarker?.(p.marker);
        rig.setAlive?.(p.alive);
        if (!p.alive && elimPose !== 'none') {
          rig.setEliminatedPose?.(elimPose);
        }
        rig.applyTeamPalette?.(
          p.team,
          localTeam,
          snap.teamColors,
          this.settings.teamPaletteMode,
          this.settings.highContrastRim,
        );
        this.engine.scene.add(rig.root);
        const interp = createRemoteInterpBuffer(DEFAULT_REMOTE_INTERP_RING_CAP);
        const poseVel: [number, number, number] = [p.velocity[0], p.velocity[1], p.velocity[2]];
        rem = {
          rig,
          interp,
          alive: p.alive,
          isSpectator: isSpec,
          eliminatedPose: elimPose,
          surrenderDeadlineMs: surrenderDeadline(undefined, p, now),
          stride: 0,
          stepAccum: 0,
          team: p.team,
          marker: p.marker,
          carryingFlagColor: null,
          lastX: p.origin[0],
          lastY: p.origin[1],
          poseVel,
          poseExtra: {
            velocity: poseVel,
            onGround: p.onGround ?? true,
            marker: p.marker,
            alive: p.alive,
            dt: SIM_DT,
          },
        };
        this.remotes.set(p.id, rem);
      } else {
        const respawned = p.alive && !rem.alive;
        if (respawned) {
          resetRemoteInterpBuffer(rem.interp);
          rem.rig.clearPaintHits?.();
          rem.stepAccum = 0;
        }
        if (p.alive !== rem.alive) {
          rem.rig.setAlive?.(p.alive);
        }
        rem.surrenderDeadlineMs = surrenderDeadline(rem, p, now);
        if (elimPose !== rem.eliminatedPose) {
          rem.eliminatedPose = elimPose;
          rem.rig.setEliminatedPose?.(elimPose);
        }
        rem.isSpectator = isSpec;
        rem.alive = p.alive;
        if (rem.marker !== p.marker) {
          rem.marker = p.marker;
          rem.rig.setActiveMarker?.(p.marker);
        }
        if (rem.team !== p.team || localTeamChanged) {
          rem.team = p.team;
          rem.rig.applyTeamPalette?.(
            p.team,
            localTeam,
            snap.teamColors,
            this.settings.teamPaletteMode,
            this.settings.highContrastRim,
          );
        }
      }

      if (rem.interp.count === 0) {
        rem.lastX = p.origin[0];
        rem.lastY = p.origin[1];
        rem.stride = rem.stepAccum = 0;
      }
      pushRemoteInterpSample(
        rem.interp, simulationMs, p.origin[0], p.origin[1], p.origin[2],
        p.yaw, p.pitch, p.velocity[0], p.velocity[1], p.velocity[2], false, undefined, p,
      );

      if (p.carryingFlagId) {
        let carriedColor: TeamColor = 'yellow';
        for (let fi = 0; fi < snap.flags.length; fi++) {
          const fl = snap.flags[fi];
          if (fl.id === p.carryingFlagId || fl.carrierId === p.id) {
            carriedColor = fl.team !== 0 ? getTeamColor(snap.teamColors, fl.team) : 'yellow';
            break;
          }
        }
        rem.carryingFlagColor = carriedColor;
      } else {
        rem.carryingFlagColor = null;
      }
    }

    for (const [id, rem] of this.remotes.entries()) {
      if (!this.seenRemoteIds.has(id)) {
        this.engine.scene.remove(rem.rig.root);
        this.remotes.delete(id);
      }
    }

    this.syncWorldFlagsFromSnapshot(snap);
    this.syncFlagBaseStatesFromSnap(snap, mySnap);
    if (!this.lobbyEl.classList.contains('hidden')) {
      this.syncPauseTeamSwitchBar();
    }
  }

  private updateHud(snap: WorldSnapshot, me: PlayerSnapshot): void {
    let humans = 0;
    for (let i = 0; i < snap.players.length; i++) {
      if (!snap.players[i].isBot) humans++;
    }
    const bots = snap.players.length - humans;
    const grenCount = typeof me.grenades === 'number' ? me.grenades : this.localGrenadeEstimate;
    const smokeEnabled = (snap.settings?.smokeGrenadesEnabled ?? this.roomSettings.smokeGrenadesEnabled) !== false;
    const smokeCount = typeof me.smokeGrenades === 'number' ? me.smokeGrenades : this.localSmokeEstimate;
    const spectating = this.isLocalSpectating(snap, me);
    const hasChaseTarget = spectating && (me.spectateMode === 'free' || this.resolveChaseTarget(snap, me) !== null);
    const matchOver = Boolean(snap.matchOver);

    // Sync authentic original-DP2 HUD widgets (2/4-team scores, match clock, alive counters, goggle badge, pre-round countdown, CO2 spares & NO AIR)
    this.dp2Hud.updateFromSnapshot(snap, me);
    this.syncWeaponSlotHighlight(me.marker);

    // Dirty-guard core HUD text nodes so 64Hz ticks don't force layout thrash!
    const publicCtf = snap.mode === 'ctf' && !!snap.settings?.publicCtfRounds && !snap.scrim?.isScrim;
    const roundBreak = publicCtf && snap.roundState === 'intermission' && !matchOver;
    const waitTenths = Math.ceil((roundBreak ? snap.roundTimerMs : me.respawnMs) / 100);
    const hudDigest = `${snap.roomId}:${getTeamScore(snap.scores, 1)}:${getTeamScore(snap.scores, 2)}:${getTeamScore(snap.scores, 3)}:${getTeamScore(snap.scores, 4)}:${snap.mode}:${snap.roundNumber}:${humans}:${bots}:${me.marker}:${me.barrel}:${me.ammo}:${me.hopperMax}:${me.co2Percent}:${grenCount}:${smokeCount}:${smokeEnabled}:${me.alive}:${waitTenths}:${Boolean(me.carryingFlagId)}:${spectating}:${me.spectateMode ?? 'none'}:${hasChaseTarget}:${matchOver}:${publicCtf}:${roundBreak}`;
    if (hudDigest !== this.lastHudDigest) {
      this.lastHudDigest = hudDigest;
      updateText(this.modeBadge,
        snap.mode === 'ctf'
          ? publicCtf ? `CTF R${snap.roundNumber}` : 'CTF'
          : snap.mode === 'instagib'
            ? 'INSTAGIB'
            : snap.mode === 'duel'
              ? `DUEL R${snap.roundNumber}`
              : snap.mode === 'koth'
                ? 'KOTH'
                : snap.mode === 'tdm'
                  ? 'TDM'
                  : snap.mode === 'siege'
                    ? `SIEGE R${snap.roundNumber}`
                    : snap.mode === 'pong'
                      ? 'PONG'
                      : `ELIM R${snap.roundNumber}`);

      updateText(this.roomChip, `${displayRoomName(snap.roomId).toUpperCase()} · ${humans}H / ${bots}B`);

      const prof = MARKER_PROFILES[me.marker];
      updateText(this.markerNameEl, prof.name);
      updateText(this.barrelNameEl, formatBarrelDisplay(me.barrel));
      updateText(this.ammoValEl, `${me.ammo}/${me.hopperMax}`);
      this.ammoValEl.classList.toggle('low', me.ammo <= Math.ceil(me.hopperMax * 0.15));
      updateText(this.co2ValEl, `${me.co2Percent}%`);
      updateText(this.grenadeValEl, String(grenCount));
      this.grenadeValEl.classList.toggle('empty', grenCount <= 0);
      if (this.smokeStatEl) {
        this.smokeStatEl.classList.toggle('hidden', !smokeEnabled);
      }
      updateText(this.smokeValEl, String(smokeCount));
      this.smokeValEl.classList.toggle('empty', smokeCount <= 0);

      if (this.spectateBtn) {
        const manualSpec =
          Boolean(me.isSpectator) ||
          me.spectateMode === 'chase' ||
          me.spectateMode === 'free' ||
          me.spectateMode === 'auto';
        updateText(this.spectateBtn, manualSpec ? 'Join Match' : 'Spectate');
      }

      if (me.carryingFlagId) {
        updateText(this.flagBanner, publicCtf
          ? `Flag secured · Bring it home for +${PUBLIC_CTF.capturePoints}`
          : 'You have the flag · Bring it home!');
        this.flagBanner.classList.toggle('hidden', false);
      } else {
        this.flagBanner.classList.toggle('hidden', true);
      }

      if (!me.alive && !matchOver && !(spectating && hasChaseTarget)) {
        this.elimOverlay.classList.remove('hidden');
        this.elimOverlay.classList.toggle('ctf-wait', publicCtf);
        this.ctfPoints.classList.toggle('hidden', !publicCtf);
        if (publicCtf) updateText(this.ctfPoints,
          `Wipe +${PUBLIC_CTF.wipePoints} · Each enemy flag held +${PUBLIC_CTF.heldFlagPoints} · Capture +${PUBLIC_CTF.capturePoints}`);
        this.elimTimer.textContent =
          roundBreak ? `Next round in ${(waitTenths / 10).toFixed(1)}s`
          : snap.mode === 'ctf' || snap.mode === 'instagib'
            ? `Respawning in ${(waitTenths / 10).toFixed(1)}s`
            : 'Eliminated — watching round finish...';
      } else {
        this.elimOverlay.classList.toggle('hidden', true);
      }
    }

    const annLen = snap.announcements.length;
    const latestAnn = annLen > 0 ? snap.announcements[annLen - 1] : undefined;
    if (latestAnn && latestAnn.id !== this.lastSeenAnnouncementId) {
      this.lastSeenAnnouncementId = latestAnn.id;
      const isPickupForOther =
        latestAnn.kind === 'pickup' && Boolean(latestAnn.actorId) && latestAnn.actorId !== this.playerId;

      if (!isPickupForOther) {
        this.announceBanner.textContent = latestAnn.text;
        this.announceBanner.classList.remove('hidden');
        if (this.announceHideTimer !== null) window.clearTimeout(this.announceHideTimer);
        this.announceHideTimer = window.setTimeout(() => {
          this.announceBanner.classList.add('hidden');
          this.announceHideTimer = null;
        }, 3200);
      }

      if (latestAnn.kind === 'pickup') {
        if (!isPickupForOther) {
          this.sound.playPickup(latestAnn.pickupKind ?? 'marker');
        }
      } else if (latestAnn.kind === 'flag') {
        this.sound.playFlagCue(latestAnn.flagAction ?? 'grab');
      } else if (latestAnn.kind === 'round') {
        this.sound.playFlagCue('grab');
      } else if (latestAnn.kind !== 'grenade') {
        const low = latestAnn.text.toLowerCase();
        if (low.includes('captured')) this.sound.playFlagCue('capture');
        else if (low.includes('returned')) this.sound.playFlagCue('return');
        else this.sound.playFlagCue('grab');
      }
    }

    // Dirty-guard killfeed DOM rebuild (zero array allocations!)
    const kLen = snap.kills.length;
    const kStart = kLen > 4 ? kLen - 4 : 0;
    let kfDigest = '';
    for (let i = kStart; i < kLen; i++) {
      kfDigest += snap.kills[i].id + ',';
    }
    if (kfDigest !== this.lastKillfeedDigest) {
      this.lastKillfeedDigest = kfDigest;
      this.killfeedEl.textContent = '';
      for (let i = kStart; i < kLen; i++) {
        const k = snap.kills[i];
        const div = document.createElement('div');
        div.className = 'kill-item';

        const killerSpan = document.createElement('span');
        killerSpan.style.color = HUD_TEAM_COLORS[getTeamColor(snap.teamColors, k.killerTeam)];
        killerSpan.textContent = feedPlayerName(k.killerName, k.killerTeam, snap.players);
        killerSpan.title = k.killerName;

        const weaponSpan = document.createElement('span');
        weaponSpan.className = 'kill-weapon';
        weaponSpan.textContent = k.cause === 'grenade' ? 'Grenade' : (MARKER_PROFILES[k.marker]?.name ?? k.marker);

        const victimSpan = document.createElement('span');
        victimSpan.style.color = HUD_TEAM_COLORS[getTeamColor(snap.teamColors, k.victimTeam)];
        victimSpan.textContent = feedPlayerName(k.victimName, k.victimTeam, snap.players);
        victimSpan.title = k.victimName;

        div.appendChild(killerSpan);
        div.appendChild(weaponSpan);
        div.appendChild(victimSpan);
        this.killfeedEl.appendChild(div);
      }
    }

    if (this.scoreboardHud.isVisible()) {
      this.scoreboardHud.update(this.buildScoreboardInput(snap));
    }
  }

  private sampleInputIntoPool(substepIndex = 0): PlayerInputPacket {
    const slotIdx = (this.inputRingHead + this.inputRingCount) & (INPUT_POOL_CAP - 1);
    if (this.inputRingCount < INPUT_POOL_CAP) {
      this.inputRingCount++;
    } else {
      this.inputRingHead = (this.inputRingHead + 1) & (INPUT_POOL_CAP - 1);
    }

    const axes = this.inputState.writeMoveAxesInto(this.moveAxesScratch);
    const edge = this.inputState.consumeTickLatchesInto(this.tickLatchesScratch, substepIndex);

    const pkt = this.inputPool[slotIdx];
    pkt.seq = ++this.inputSeq;
    pkt.dtMs = Math.round(SIM_DT * 1000);
    pkt.forward = axes.forward;
    pkt.right = axes.right;
    pkt.yaw = this.yaw;
    pkt.pitch = this.pitch;
    pkt.jump = this.inputState.computeJumpCommand(axes.jumpHeld, edge.jump);
    pkt.crouch = axes.crouch;
    pkt.fire = (axes.fireHeld || edge.fire) && this.pointerLocked;
    // Older servers always fire from the right. Predict the same shot until both sides support hand.
    pkt.hand = this.practiceActive || this.serverSupportsMarkerHand ? normalizeHandMode(this.settings.hand) : 0;
    pkt.marker = this.activeMarker;
    pkt.throwGrenade = edge.grenade;
    pkt.grenadeCookMs = edge.grenade ? edge.grenadeCookMs : 0;
    if (edge.grenade && !this.practiceActive && this.localGrenadeEstimate > 0) {
      this.localGrenadeEstimate--;
    }
    pkt.throwSmoke = edge.smoke;
    if (edge.smoke && !this.practiceActive && this.localSmokeEstimate > 0) {
      this.localSmokeEstimate--;
    }
    return pkt;
  }

  private updatePerfTelemetry(nowPerfMs: number, frameMs: number): void {
    const nativeHz = this.hzDetector.pushFrameMs(frameMs);
    this.frameTimesMs[this.frameRingIdx] = frameMs;
    this.frameRingIdx = (this.frameRingIdx + 1) & 255;
    if (this.frameRingFilled < 256) this.frameRingFilled++;

    // Draw live frame-time sparkline at ~30Hz (zero DOM churn, zero heap allocations!)
    if (
      this.settings.showGraph &&
      !this.hudEl.classList.contains('hidden') &&
      nowPerfMs - this.lastSparklineDrawMs >= 33
    ) {
      this.lastSparklineDrawMs = nowPerfMs;
      this.sparkline.draw(this.frameTimesMs, this.frameRingIdx, this.frameRingFilled, this.lastP99Ms, nativeHz);
    }

    // Update numeric HUD readout at ~4Hz so figures stay sharp & readable
    if (nowPerfMs - this.lastHudPerfUpdateMs < 250 || this.frameRingFilled < 8) return;
    this.lastHudPerfUpdateMs = nowPerfMs;

    const n = this.frameRingFilled;
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const v = this.frameTimesMs[i];
      sum += v;
      this.frameSortScratch[i] = v;
    }
    const sorted = this.frameSortScratch.subarray(0, n);
    sorted.sort();
    const avgMs = sum / n;
    const p99Ms = sorted[Math.min(n - 1, Math.floor(n * 0.99))];
    this.lastP99Ms = p99Ms;
    const fps = Math.round(1000 / Math.max(0.5, avgMs));
    this.lastMeasuredFps = fps;
    const onePctLow = Math.round(1000 / Math.max(0.5, p99Ms));
    const calls = this.engine.getDrawCalls();
    const netHz = this.net.snapHz ? `${Math.round(this.net.snapHz)}Hz` : this.net.binaryActive ? '64Hz' : '32Hz';
    const netTag = `${netHz} ${this.net.binaryActive ? 'BIN' : 'JSON'}`;
    const mapLabel = this.latestSnap?.mapName || this.loadedMapName || 'pbcup';

    updateText(this.perfChip, formatPerfChipText(this.engine.backendLabel, fps, onePctLow, p99Ms, nativeHz));
    if (this.isDemoReplaying()) {
      const replayMap =
        this.demoStudio?.player.getDemo()?.header.mapName ||
        this.activeReplayMapName ||
        this.loadedMapName ||
        'pbcup';
      updateText(this.mapChip, `${formatMapLabel(replayMap)} · Replay`);
    } else {
      updateText(this.mapChip, `${formatMapLabel(mapLabel)} · ${netTag} · ${this.net.netKbps.toFixed(0)}KB/s · ${this.net.rttMs}ms · ${calls}c`);
    }
    updateText(this.frametimeModeEl, this.getModeTag());

    if (
      nowPerfMs >= this.lowFpsGraceUntilPerfMs &&
      !this.mobileViewer.isMobileActive() &&
      this.joinedRoomId &&
      this.lobbyEl.classList.contains('hidden') &&
      !this.isDemoReplaying()
    ) {
      const tip = this.lowFpsAdvisor.update(0.25, fps, nativeHz, this.engine.preset);
      if (tip) {
        this.showStudioToast(tip, 4200);
      }
    }
  }

  private updateDynamicCrosshair(dtSec: number, speed2d: number): void {
    if (this.crosshairBloom > 0) {
      this.crosshairBloom = Math.max(0, this.crosshairBloom - dtSec * 36);
    }

    // Drive Canvas2D Q2/DP2 crosshair customizer (strictly 0ms idle when gap & cvars unchanged!)
    const extraGap = this.settings.dynamicCrosshair
      ? Math.round((Math.min(1, speed2d / 320) * 2.5 + this.crosshairBloom) * 2) * 0.5
      : 0;
    if (extraGap !== this.lastCrosshairGapPx) {
      this.lastCrosshairGapPx = extraGap;
      this.dp2Console.crosshair.setExtraGap(extraGap);
    }
    this.dp2Console.crosshair.renderIfDirty();
    this.combatFeedback.update(dtSec);
  }

  private renderReplayFrame(dtSec: number, nowPerfMs: number): void {
    const studio = this.demoStudio;
    if (!studio) return;
    const snap = studio.update(dtSec);
    if (snap) {
      if (snap.mapName && snap.mapName !== this.loadedMapName) {
        const cat = this.catalog.find((m) => m.name === snap.mapName);
        const source = cat?.source ?? (snap.mapName === 'builtin_speedball' ? 'builtin' : 'bsp');
        void this.ensureMapLoaded(snap.mapName, source);
      }

      const st = studio.player.getState();
      const povMode: ReplayPovMode = st.povMode;
      this.syncMobileViewerState('replay', povMode === 'free');
      let povPlayer: PlayerSnapshot | null = null;
      if (st.povPlayerId) {
        for (let i = 0; i < snap.players.length; i++) {
          if (snap.players[i].id === st.povPlayerId) {
            povPlayer = snap.players[i];
            break;
          }
        }
      }
      if (!povPlayer && snap.players.length > 0) {
        for (let i = 0; i < snap.players.length; i++) {
          if (snap.players[i].alive) {
            povPlayer = snap.players[i];
            break;
          }
        }
      }

      this.dp2Hud.updateFromSnapshot(snap, povPlayer ?? null, nowPerfMs);
      if (snap.splats && snap.splats.length > 0) {
        for (let i = 0; i < snap.splats.length; i++) {
          this.vfx.addSplat(snap.splats[i]);
        }
      }
      this.worldEntities.processShatterEvents(snap.shatterEvents);

      let hidePovId: string | null = null;
      if (povMode === 'first_person' && povPlayer && povPlayer.alive) {
        this.replayFreeCamInitialized = false;
        hidePovId = povPlayer.id;
        const eyeZ = povPlayer.origin[2] + (povPlayer.ducked ? DUCK_EYE_Z : STAND_EYE_Z);
        TMP_Q2[0] = povPlayer.origin[0];
        TMP_Q2[1] = povPlayer.origin[1];
        TMP_Q2[2] = eyeZ;
        this.lastCameraQ2[0] = TMP_Q2[0];
        this.lastCameraQ2[1] = TMP_Q2[1];
        this.lastCameraQ2[2] = TMP_Q2[2];
        q2ToThreeInto(TMP_Q2, TMP_EYE);
        const cp = Math.cos(povPlayer.pitch);
        const sp = Math.sin(povPlayer.pitch);
        const cy = Math.cos(povPlayer.yaw);
        const sy = Math.sin(povPlayer.yaw);
        TMP_FWD.set(cp * cy, sp, -cp * sy);
        TMP_LOOK.copy(TMP_EYE).add(TMP_FWD);
        this.engine.camera.up.set(0, 1, 0);
        this.engine.camera.position.copy(TMP_EYE);
        this.engine.camera.lookAt(TMP_LOOK);
        this.engine.setFov(this.settings.fov);
        this.sound.updateListener(TMP_EYE, TMP_FWD, TMP_UP);
        this.fpRig.root.visible = false;
        this.dp2Console.crosshair.setVisible(true);
      } else if (povMode === 'third_person' && povPlayer && povPlayer.alive) {
        this.replayFreeCamInitialized = false;
        this.fpRig.root.visible = false;
        this.dp2Console.crosshair.setVisible(false);
        this.engine.setFov(this.settings.fov);
        const eyeZ = povPlayer.origin[2] + (povPlayer.ducked ? DUCK_EYE_Z : STAND_EYE_Z);
        const cy = Math.cos(povPlayer.yaw);
        const sy = Math.sin(povPlayer.yaw);
        const cp = Math.cos(povPlayer.pitch);
        const sp = Math.sin(povPlayer.pitch);
        const rx = sy;
        const ry = -cy;
        // Slight upward shoulder anchor keeps camera clear of low cover & spawn planks
        TMP_SPEC_TARGET_Q2[0] = povPlayer.origin[0];
        TMP_SPEC_TARGET_Q2[1] = povPlayer.origin[1];
        TMP_SPEC_TARGET_Q2[2] = eyeZ + 6;
        TMP_SPEC_DESIRED_Q2[0] = povPlayer.origin[0] - cy * 92 + rx * 6;
        TMP_SPEC_DESIRED_Q2[1] = povPlayer.origin[1] - sy * 92 + ry * 6;
        TMP_SPEC_DESIRED_Q2[2] = eyeZ + 38;
        if (this.currentCollider) {
          // Trace center arm plus ±10u shoulder whiskers and clamp with 12u wall pull-in margin
          const tr = this.currentCollider.traceRayInto(
            TMP_SPEC_TARGET_Q2,
            TMP_SPEC_DESIRED_Q2,
            MASK_SHOT,
            TMP_TRACE,
          );
          if (tr.startsolid) {
            TMP_SPEC_CAM_Q2[0] = povPlayer.origin[0];
            TMP_SPEC_CAM_Q2[1] = povPlayer.origin[1];
            TMP_SPEC_CAM_Q2[2] = eyeZ;
          } else {
            let minFrac = tr.hit ? tr.fraction : 1;
            let hitNx = tr.hit ? tr.planeNormal[0] : 0;
            let hitNy = tr.hit ? tr.planeNormal[1] : 0;
            let hitNz = tr.hit ? tr.planeNormal[2] : 0;
            for (const side of [-10, 10]) {
              TMP_EYE_Q2[0] = TMP_SPEC_TARGET_Q2[0] + rx * side;
              TMP_EYE_Q2[1] = TMP_SPEC_TARGET_Q2[1] + ry * side;
              TMP_EYE_Q2[2] = TMP_SPEC_TARGET_Q2[2];
              TMP_AIM_END_Q2[0] = TMP_SPEC_DESIRED_Q2[0] + rx * side;
              TMP_AIM_END_Q2[1] = TMP_SPEC_DESIRED_Q2[1] + ry * side;
              TMP_AIM_END_Q2[2] = TMP_SPEC_DESIRED_Q2[2];
              const wTr = this.currentCollider.traceRayInto(
                TMP_EYE_Q2,
                TMP_AIM_END_Q2,
                MASK_SHOT,
                TMP_TRACE,
              );
              if (wTr.hit && !wTr.startsolid && wTr.fraction < minFrac) {
                minFrac = wTr.fraction;
                hitNx = wTr.planeNormal[0];
                hitNy = wTr.planeNormal[1];
                hitNz = wTr.planeNormal[2];
              }
            }
            if (minFrac < 1) {
              const dx = TMP_SPEC_DESIRED_Q2[0] - TMP_SPEC_TARGET_Q2[0];
              const dy = TMP_SPEC_DESIRED_Q2[1] - TMP_SPEC_TARGET_Q2[1];
              const dz = TMP_SPEC_DESIRED_Q2[2] - TMP_SPEC_TARGET_Q2[2];
              const dist = Math.hypot(dx, dy, dz) || 1;
              const safeDist = Math.max(10, minFrac * dist - 12);
              const frac = Math.min(1, safeDist / dist);
              TMP_SPEC_CAM_Q2[0] = TMP_SPEC_TARGET_Q2[0] + dx * frac + hitNx * 4;
              TMP_SPEC_CAM_Q2[1] = TMP_SPEC_TARGET_Q2[1] + dy * frac + hitNy * 4;
              TMP_SPEC_CAM_Q2[2] = TMP_SPEC_TARGET_Q2[2] + dz * frac + hitNz * 4;
            } else {
              TMP_SPEC_CAM_Q2[0] = TMP_SPEC_DESIRED_Q2[0];
              TMP_SPEC_CAM_Q2[1] = TMP_SPEC_DESIRED_Q2[1];
              TMP_SPEC_CAM_Q2[2] = TMP_SPEC_DESIRED_Q2[2];
            }
          }
        } else {
          TMP_SPEC_CAM_Q2[0] = TMP_SPEC_DESIRED_Q2[0];
          TMP_SPEC_CAM_Q2[1] = TMP_SPEC_DESIRED_Q2[1];
          TMP_SPEC_CAM_Q2[2] = TMP_SPEC_DESIRED_Q2[2];
        }
        this.lastCameraQ2[0] = TMP_SPEC_CAM_Q2[0];
        this.lastCameraQ2[1] = TMP_SPEC_CAM_Q2[1];
        this.lastCameraQ2[2] = TMP_SPEC_CAM_Q2[2];
        TMP_SPEC_LOOK_Q2[0] = povPlayer.origin[0] + cp * cy * 96;
        TMP_SPEC_LOOK_Q2[1] = povPlayer.origin[1] + cp * sy * 96;
        TMP_SPEC_LOOK_Q2[2] = eyeZ + sp * 64;
        q2ToThreeInto(TMP_SPEC_CAM_Q2, TMP_CAM);
        q2ToThreeInto(TMP_SPEC_LOOK_Q2, TMP_LOOK);
        this.engine.camera.up.set(0, 1, 0);
        this.engine.camera.position.copy(TMP_CAM);
        this.engine.camera.lookAt(TMP_LOOK);
        TMP_FWD.subVectors(TMP_LOOK, TMP_CAM).normalize();
        this.sound.updateListener(TMP_CAM, TMP_FWD, TMP_UP);
      } else {
        this.fpRig.root.visible = false;
        this.dp2Console.crosshair.setVisible(false);
        this.engine.setFov(this.settings.fov);
        let fwdInput = 0;
        let rightInput = 0;
        let upInput = 0;
        if (this.keys.has('KeyW') || this.keys.has('ArrowUp')) fwdInput += 1;
        if (this.keys.has('KeyS') || this.keys.has('ArrowDown')) fwdInput -= 1;
        if (this.keys.has('KeyD') || this.keys.has('ArrowRight')) rightInput += 1;
        if (this.keys.has('KeyA') || this.keys.has('ArrowLeft')) rightInput -= 1;
        if (this.keys.has('KeyE')) upInput += 1;
        if (this.keys.has('ControlLeft') || this.keys.has('KeyC')) upInput -= 1;
        const fly = this.mobileViewer.getFlyInput();
        fwdInput += fly.forward;
        rightInput += fly.right;
        upInput += fly.up;

        const manualFly =
          fwdInput !== 0 ||
          rightInput !== 0 ||
          upInput !== 0 ||
          this.replayDragLooking ||
          this.replayTouchLooking;
        this.replayTouchLooking = false;
        if (manualFly || this.replayFreeCamInitialized) {
          if (!this.replayFreeCamInitialized) {
            this.replayFreeCamInitialized = true;
            if (povPlayer) {
              this.replayFreeCamQ2[0] = povPlayer.origin[0];
              this.replayFreeCamQ2[1] = povPlayer.origin[1];
              this.replayFreeCamQ2[2] = povPlayer.origin[2] + 96;
              this.replayFreeYaw = povPlayer.yaw;
              this.replayFreePitch = -0.22;
            } else {
              this.replayFreeCamQ2[0] = this.lastCameraQ2[0];
              this.replayFreeCamQ2[1] = this.lastCameraQ2[1];
              this.replayFreeCamQ2[2] = this.lastCameraQ2[2];
            }
          }
          const cp = Math.cos(this.replayFreePitch);
          const sp = Math.sin(this.replayFreePitch);
          const cy = Math.cos(this.replayFreeYaw);
          const sy = Math.sin(this.replayFreeYaw);
          const fx = cp * cy;
          const fy = cp * sy;
          const fz = sp;
          const rx = sy;
          const ry = -cy;
          const step = (this.keys.has('ShiftLeft') ? 760 : 460) * dtSec;
          this.replayFreeCamQ2[0] += (fx * fwdInput + rx * rightInput) * step;
          this.replayFreeCamQ2[1] += (fy * fwdInput + ry * rightInput) * step;
          this.replayFreeCamQ2[2] += (fz * fwdInput + upInput) * step;
          this.lastCameraQ2[0] = this.replayFreeCamQ2[0];
          this.lastCameraQ2[1] = this.replayFreeCamQ2[1];
          this.lastCameraQ2[2] = this.replayFreeCamQ2[2];
          q2ToThreeInto(this.replayFreeCamQ2, TMP_CAM);
          TMP_FWD.set(fx, fz, -fy);
          TMP_LOOK.copy(TMP_CAM).add(TMP_FWD);
          this.engine.camera.up.set(0, 1, 0);
          this.engine.camera.position.copy(TMP_CAM);
          this.engine.camera.lookAt(TMP_LOOK);
          this.sound.updateListener(TMP_CAM, TMP_FWD, TMP_UP);
        } else {
          this.lobbyDirector.update(
            dtSec,
            snap,
            this.currentMap,
            this.currentCollider,
            TMP_CAM,
            TMP_LOOK,
          );
          this.lastCameraQ2[0] = TMP_CAM.x / Q2_TO_M;
          this.lastCameraQ2[1] = -TMP_CAM.z / Q2_TO_M;
          this.lastCameraQ2[2] = TMP_CAM.y / Q2_TO_M;
          this.engine.camera.up.set(0, 1, 0);
          this.engine.camera.position.copy(TMP_CAM);
          this.engine.camera.lookAt(TMP_LOOK);
          TMP_FWD.subVectors(TMP_LOOK, TMP_CAM).normalize();
          this.sound.updateListener(TMP_CAM, TMP_FWD, TMP_UP);
        }
      }

      this.demoAudio?.step({
        snap,
        currentTimeMs: st.currentTimeMs,
        playing: st.playing,
        playbackRate: st.speed,
        povPlayerId: st.povPlayerId,
        povMode,
        markers: studio.player.getDemo()?.header.markers,
        listenerPosQ2: povMode === 'free' ? this.lastCameraQ2 : undefined,
      });

      // Sync replay players into 3P rigs (hiding active 1P POV player) & 1-draw-call soft contact shadows
      this.seenRemoteIds.clear();
      this.contactShadows.beginFrame();
      for (let i = 0; i < snap.players.length; i++) {
        const p = snap.players[i];
        this.seenRemoteIds.add(p.id);
        const teamColor = getTeamColor(snap.teamColors, p.team);
        const elimPose: EliminatedPose = p.eliminatedPose ?? 'none';
        let rem = this.remotes.get(p.id);
        if (!rem) {
          const rig = createThirdPersonPlayerRig(teamColor);
          rig.setActiveMarker?.(p.marker);
          rig.setAlive?.(p.alive);
          if (!p.alive && elimPose !== 'none') {
            rig.setEliminatedPose?.(elimPose);
          }
          this.engine.scene.add(rig.root);
          const poseVel: [number, number, number] = [p.velocity[0], p.velocity[1], p.velocity[2]];
          rem = {
            rig,
            interp: createRemoteInterpBuffer(DEFAULT_REMOTE_INTERP_RING_CAP),
            alive: p.alive,
            isSpectator: Boolean(p.isSpectator),
            eliminatedPose: elimPose,
            surrenderDeadlineMs: 0, // Replay poses follow the recorded timeline.
            stride: 0,
            stepAccum: 0,
            team: p.team,
            marker: p.marker,
            carryingFlagColor: null,
            lastX: p.origin[0],
            lastY: p.origin[1],
            poseVel,
            poseExtra: { velocity: poseVel, onGround: p.onGround ?? true, marker: p.marker, alive: p.alive, dt: dtSec },
          };
          this.remotes.set(p.id, rem);
        } else {
          if (rem.team !== p.team) {
            rem.team = p.team;
            rem.rig.setTeamColor(teamColor);
          }
          if (rem.marker !== p.marker) {
            rem.marker = p.marker;
            rem.rig.setActiveMarker?.(p.marker);
          }
          if (rem.alive !== p.alive) {
            rem.alive = p.alive;
            rem.rig.setAlive?.(p.alive);
          }
          if (rem.eliminatedPose !== elimPose) {
            rem.eliminatedPose = elimPose;
            rem.rig.setEliminatedPose?.(elimPose);
          }
        }
        const hideRig = Boolean(hidePovId && p.id === hidePovId) || Boolean(p.isSpectator);
        const showPose = (p.alive || elimPose !== 'none') && !hideRig;
        rem.rig.root.visible = showPose;
        if (showPose) {
          TMP_Q2[0] = p.origin[0];
          TMP_Q2[1] = p.origin[1];
          TMP_Q2[2] = p.origin[2];
          q2ToThreeInto(TMP_Q2, TMP_POS);
          rem.rig.root.position.copy(TMP_POS);
          rem.rig.root.rotation.y = p.yaw - Math.PI / 2;
          const stepDist = Math.hypot(p.origin[0] - rem.lastX, p.origin[1] - rem.lastY);
          rem.lastX = p.origin[0];
          rem.lastY = p.origin[1];
          if (p.alive && stepDist > 0.15) rem.stride += dtSec * 11;
          const feetZ = p.origin[2] - 24;
          TMP_SHADOW_ORIGIN_Q2[0] = p.origin[0];
          TMP_SHADOW_ORIGIN_Q2[1] = p.origin[1];
          TMP_SHADOW_ORIGIN_Q2[2] = feetZ;
          const floorZ = this.resolveActorFloorZQ2(p.origin[0], p.origin[1], feetZ, p.onGround ?? true);
          this.contactShadows.pushShadowQ2(TMP_SHADOW_ORIGIN_Q2, floorZ, 0.56, 0.92);
          rem.poseVel[0] = p.velocity[0];
          rem.poseVel[1] = p.velocity[1];
          rem.poseVel[2] = p.velocity[2];
          rem.poseExtra.onGround = p.onGround ?? true;
          rem.poseExtra.marker = p.marker;
          rem.poseExtra.alive = p.alive;
          rem.poseExtra.dt = dtSec;
          rem.rig.setPose(p.ducked, rem.stride, p.pitch, null, rem.poseExtra);
        }
      }
      for (const [id, rem] of this.remotes.entries()) {
        if (!this.seenRemoteIds.has(id)) {
          this.engine.scene.remove(rem.rig.root);
          this.remotes.delete(id);
        }
      }
      this.pushWorldPropContactShadows(snap);
      this.contactShadows.endFrame();

      this.syncWorldFlagsFromSnapshot(snap, dtSec);
      this.syncFlagBaseStatesFromSnap(snap, povPlayer ?? undefined);
      this.worldScene?.updatePlats(snap.plats);
      this.worldEntities.syncDoors(snap.doors, dtSec);
      this.worldEntities.syncBreakables(snap.breakables, dtSec);
      this.droppedGear.syncDrops(snap.droppedItems, dtSec);
      this.droppedGear.syncEliminationMarkers(snap.players, dtSec, snap.teamColors);
      this.pickups.update(dtSec, snap.pickupMask, snap.teamColors);
      this.vfx.updateBalls(snap.projectiles, 0);
      this.vfx.updateSmokeClouds(snap.smokeClouds, dtSec, this.engine.camera.position);
      this.objectiveHud.update(
        this.engine.camera,
        snap,
        st.povPlayerId,
        snap.teamColors,
        this.cachedViewportW,
        this.cachedViewportH,
      );
    }

    this.vfx.updateParticles(dtSec);
    this.visor.update(dtSec);
    this.combatFeedbackHud.tick(nowPerfMs);
    this.dp2Hud.tickPreRoundBreakFlash(nowPerfMs);
    this.reconnectBanner.tick(nowPerfMs);
    this.dp2Console.crosshair.renderIfDirty();
    if (this.renderEngineSafe(nowPerfMs)) {
      this.captureStudio.captureIfArmed(this.canvas, this.loadedMapName || 'pbcup');
    }
  }

  private updateSpeedometer(speed2d: number, crouchSliding: boolean, rampSliding: boolean): void {
    const speedInt = Math.round(speed2d);
    if (speedInt !== this.lastSpeedInt) {
      this.lastSpeedInt = speedInt;
      this.speedValEl.textContent = String(speedInt);
    }

    // Visual state priority: SLIDE (3) > RAMP (4) > OVERDRIVE >420 (2) > STRAFE >310 (1) > NORMAL (0)
    let tier = 0;
    if (crouchSliding) tier = 3;
    else if (rampSliding) tier = 4;
    else if (speed2d > 420) tier = 2;
    else if (speed2d > 310) tier = 1;

    if (tier !== this.lastSpeedTier) {
      this.lastSpeedTier = tier;
      this.speedChip.classList.toggle('speed-boost', tier === 1);
      this.speedChip.classList.toggle('speed-overdrive', tier === 2);
      this.speedChip.classList.toggle('speed-slide', tier === 3);
      this.speedChip.classList.toggle('speed-ramp', tier === 4);

      if (tier === 0) {
        this.speedTagEl.classList.add('hidden');
      } else {
        this.speedTagEl.classList.remove('hidden');
        this.speedTagEl.textContent =
          tier === 3 ? 'SLIDE' : tier === 4 ? 'RAMP' : tier === 2 ? 'STRAFE+' : 'STRAFE';
      }
    }
  }

  /** Ease only the visual step from a bot changing stance. Never lift the camera through a ceiling. */
  private followedEyeZ(
    state: BotFollowEye, player: PlayerSnapshot, t: number,
    x: number, y: number, z: number, ducked: boolean, snap = false,
  ): number {
    const height = ducked ? DUCK_EYE_Z : STAND_EYE_Z;
    if (!player.isBot) return z + height;
    const eye = state.sample(player.id, t, height, snap);
    if (eye > height && this.currentCollider) {
      TMP_SPEC_TARGET_Q2[0] = TMP_SPEC_DESIRED_Q2[0] = x;
      TMP_SPEC_TARGET_Q2[1] = TMP_SPEC_DESIRED_Q2[1] = y;
      TMP_SPEC_TARGET_Q2[2] = z + height;
      TMP_SPEC_DESIRED_Q2[2] = z + eye;
      const tr = this.currentCollider.traceRayInto(TMP_SPEC_TARGET_Q2, TMP_SPEC_DESIRED_Q2, MASK_SHOT, TMP_TRACE);
      if (tr.startsolid || tr.hit) return z + height;
    }
    return z + eye;
  }

  private renderKillcamFrame(kcFrame: KillcamFrameState, dtSec: number, nowPerfMs: number): void {
    const snap = kcFrame.snapshot;
    if (!snap) return;

    this.elimOverlay.classList.toggle('hidden', true);
    this.fpRig.root.visible = false;
    this.dp2Console.crosshair.setVisible(true);
    this.engine.setFov(this.settings.fov);

    let killer: PlayerSnapshot | null = null;
    if (kcFrame.focusPlayerId) {
      for (let i = 0; i < snap.players.length; i++) {
        if (snap.players[i].id === kcFrame.focusPlayerId) {
          killer = snap.players[i];
          break;
        }
      }
    }

    if (killer) {
      const eyeZ = this.followedEyeZ(this.killcamEye, killer, snap.serverTimeMs,
        killer.origin[0], killer.origin[1], killer.origin[2], killer.ducked);
      TMP_Q2[0] = killer.origin[0];
      TMP_Q2[1] = killer.origin[1];
      TMP_Q2[2] = eyeZ;
      this.lastCameraQ2[0] = TMP_Q2[0];
      this.lastCameraQ2[1] = TMP_Q2[1];
      this.lastCameraQ2[2] = TMP_Q2[2];
      q2ToThreeInto(TMP_Q2, TMP_EYE);
      const cp = Math.cos(killer.pitch);
      const sp = Math.sin(killer.pitch);
      const cy = Math.cos(killer.yaw);
      const sy = Math.sin(killer.yaw);
      TMP_FWD.set(cp * cy, sp, -cp * sy);
      TMP_LOOK.copy(TMP_EYE).add(TMP_FWD);
      this.engine.camera.up.set(0, 1, 0);
      this.engine.camera.position.copy(TMP_EYE);
      this.engine.camera.lookAt(TMP_LOOK);
      this.sound.updateListener(TMP_EYE, TMP_FWD, TMP_UP);
      this.mapSoundscape.updateListener(TMP_Q2, killer.yaw, killer.pitch, nowPerfMs);
    }

    // Position existing 3P rigs directly from the interpolated Killcam snapshot (hiding killer POV rig)
    this.contactShadows.beginFrame();
    syncKillcamVisibility(this.remotes, snap.players, kcFrame.focusPlayerId);
    for (let i = 0; i < snap.players.length; i++) {
      const p = snap.players[i];
      const rem = this.remotes.get(p.id);
      if (!rem?.rig.root.visible) continue;
      TMP_Q2[0] = p.origin[0];
      TMP_Q2[1] = p.origin[1];
      TMP_Q2[2] = p.origin[2];
      q2ToThreeInto(TMP_Q2, TMP_POS);
      rem.rig.root.position.copy(TMP_POS);
      rem.rig.root.rotation.y = p.yaw - Math.PI / 2;
      const feetZ = p.origin[2] - 24;
      TMP_SHADOW_ORIGIN_Q2[0] = p.origin[0];
      TMP_SHADOW_ORIGIN_Q2[1] = p.origin[1];
      TMP_SHADOW_ORIGIN_Q2[2] = feetZ;
      const floorZ = this.resolveActorFloorZQ2(p.origin[0], p.origin[1], feetZ, p.onGround ?? true);
      this.contactShadows.pushShadowQ2(TMP_SHADOW_ORIGIN_Q2, floorZ, 0.56, 0.92);
      rem.poseVel[0] = p.velocity[0];
      rem.poseVel[1] = p.velocity[1];
      rem.poseVel[2] = p.velocity[2];
      rem.poseExtra.onGround = p.onGround ?? true;
      rem.poseExtra.marker = p.marker;
      rem.poseExtra.alive = p.alive;
      rem.poseExtra.dt = dtSec;
      rem.rig.setPose(p.ducked, rem.stride, p.pitch, null, rem.poseExtra);
    }

    this.pushWorldPropContactShadows(snap);
    this.contactShadows.endFrame();
    this.droppedGear.syncDrops(snap.droppedItems, dtSec);
    this.vfx.updateBalls(snap.projectiles, 0);
    this.vfx.updateParticles(dtSec);
    this.vfx.updateSmokeClouds(snap.smokeClouds, dtSec, this.engine.camera.position);
    this.gamemodeVfx.update(snap.modeState ?? null, snap.teamColors, nowPerfMs * 0.001, {
      paletteMode: this.settings.teamPaletteMode,
      localTeam: 0,
    });
    this.atmosphere.update(this.engine.camera.position, dtSec);
    this.spectatorBroadcastHud.renderKillcam({
      active: true,
      remainingMs: kcFrame.remainingMs,
      durationMs: kcFrame.durationMs,
      attackerId: kcFrame.focusPlayerId,
      attackerName: kcFrame.killerName,
      attackerTeam: kcFrame.killerTeam ?? 1,
      attackerTeamColor: kcFrame.killerTeam
        ? getTeamColor(snap.teamColors, kcFrame.killerTeam)
        : 'neutral',
      marker: kcFrame.marker ?? 'autococker',
      hitZone: kcFrame.hitZone,
    });
    this.dp2Hud.tickPreRoundBreakFlash(nowPerfMs);
    this.reconnectBanner.tick(nowPerfMs);
    this.dp2Console.crosshair.renderIfDirty();
    if (this.renderEngineSafe(nowPerfMs)) {
      this.captureStudio.captureIfArmed(this.canvas, this.loadedMapName || 'pbcup');
    }
  }

  private renderEngineSafe(nowPerfMs: number): boolean {
    if (this.mapLoadingInProgress) return false;
    try {
      this.engine.render();
      return true;
    } catch (err) {
      if (nowPerfMs - this.lastRenderErrorLogPerfMs > 1000) {
        this.lastRenderErrorLogPerfMs = nowPerfMs;
        console.warn('[DP3 FrameLoop render recovered]', err);
      }
      return false;
    }
  }

  private frameLoop(nowPerfMs: number): void {
    // Schedule next rAF at the top of frameLoop so no transient GPU/WebGPU exception can ever freeze the game!
    requestAnimationFrame((t) => this.frameLoop(t));
    const rawFrameMs = Math.max(0.5, nowPerfMs - this.lastFramePerfMs);
    const dtSec = Math.min(0.05, rawFrameMs / 1000);
    this.lastFramePerfMs = nowPerfMs;
    const loadingState = this.loadingBarrier.getState();
    const loadingOpaque = loadingState.visible && !loadingState.fading;
    if (loadingOpaque || this.mapLoadingInProgress) {
      // Keep main thread & GPU clear during map swap, texture decode, compileAsync(), shadow bake, and warmup frames.
      return;
    }
    this.updatePerfTelemetry(nowPerfMs, rawFrameMs);
    if (this.localRapidHeat > 0) {
      this.localRapidHeat = Math.max(0, this.localRapidHeat - dtSec * 0.55);
    }

    // Wave 3: Interactive 3D WebGPU Armory Gun Bench branch (zero combat tick overhead while inspecting!)
    if (this.armoryBench?.isOpen()) {
      this.syncMobileViewerState('none', false);
      this.armoryBench.update(dtSec);
      if (this.renderEngineSafe(nowPerfMs)) {
        this.captureStudio.captureIfArmed(this.canvas, `armory_${this.armoryBench.getState().marker}`);
      }
      return;
    }

    // Lane L: Scrubbable Demo Replay branch (zero live net input while replaying!)
    if (this.isDemoReplaying()) {
      this.renderReplayFrame(dtSec, nowPerfMs);
      return;
    }

    let me: PlayerSnapshot | undefined;
    if (this.latestSnap) {
      const ps = this.latestSnap.players;
      for (let i = 0; i < ps.length; i++) {
        if (ps[i].id === this.playerId) {
          me = ps[i];
          break;
        }
      }
    }

    // Compute smooth, monotonic adaptive jitter-buffer render time once for both chasecam & remote rigs!
    const renderTimeMs = this.remoteInterpClock.computeRenderTimeMs(nowPerfMs, dtSec);

    // 1. Fixed 64Hz client-side jitmove prediction, Killcam, spectator broadcast/chasecam/free-cam, or lobby director
    const lobbyOpen = !this.lobbyEl.classList.contains('hidden');
    this.blitzView?.updateScreen(lobbyOpen || this.practiceActive ? null : this.latestSnap);
    const intermissionActive = this.isIntermissionVoteActive();

    // Wave 6 3-Second Instant Killcam branch (smooth killer POV replay; Space/Respawn/Menu skips cleanly!)
    if (this.joinedRoomId && !lobbyOpen && !intermissionActive && !this.practiceActive) {
      const kcFrame = this.killcam.step(dtSec * 1000);
      if (kcFrame.active && kcFrame.snapshot) {
        this.syncMobileViewerState('none', false);
        this.renderKillcamFrame(kcFrame, dtSec, nowPerfMs);
        return;
      }
    } else if (this.killcam.isActive()) {
      this.killcam.skip();
    }
    this.spectatorBroadcastHud.renderKillcam(null);

    const spectating =
      !lobbyOpen &&
      !intermissionActive &&
      Boolean(this.joinedRoomId) &&
      this.isLocalSpectating(this.latestSnap, me);
    let hiddenChaseTargetId: string | null = null;

    if (
      this.isInPlayableSession() &&
      this.currentCollider &&
      me?.alive &&
      !spectating &&
      !lobbyOpen &&
      !intermissionActive
    ) {
      this.syncMobileViewerState('none', false);
      const roundBreak = this.latestSnap?.settings?.publicCtfRounds &&
        this.latestSnap.roundState === 'intermission';
      this.dp2Console.crosshair.setVisible(!roundBreak);
      this.freeCamActive = false;
      this.chaseCamInitialized = false;
      this.lastChaseTargetId = null;
      this.updateGrenadeCookHud(nowPerfMs);
      const physicsCfg = PHYSICS_PRESETS[this.roomSettings.physicsPreset];
      const liveDynBoxes = this.refreshDynamicColliderBoxes();

      const stepPlan = planFixedSubsteps(this.simAccumulator, dtSec, SIM_DT);
      this.simAccumulator = stepPlan.nextAccumulatorSec;
      for (let stepIdx = 0; !roundBreak && stepIdx < stepPlan.steps; stepIdx++) {
        this.prevLocalOrigin[0] = this.localPmove.origin[0];
        this.prevLocalOrigin[1] = this.localPmove.origin[1];
        this.prevLocalOrigin[2] = this.localPmove.origin[2];
        this.prevLocalEye = this.localPmove.eyeHeight;

        const prevOnGround = this.localPmove.onGround;
        const prevVz = this.localPmove.velocity[2];
        const prevX = this.localPmove.origin[0];
        const prevY = this.localPmove.origin[1];

        const pkt = this.sampleInputIntoPool(stepIdx);
        if (this.practiceActive && this.practiceWorld) {
          const pw = this.practiceWorld;
          const simPlayer = pw.players.get(this.practicePlayerId);
          if (simPlayer) {
            // Gently keep paint, CO2 & bank/smoke grenades topped off for endless Solo Practice!
            if (simPlayer.ammo < Math.min(simPlayer.hopperMax, 40)) {
              simPlayer.ammo = simPlayer.hopperMax;
            }
            simPlayer.co2 = simPlayer.co2Max;
            simPlayer.noAir = false;
            simPlayer.grenades = 2;
            simPlayer.smokeGrenades = 2;
            this.localGrenadeEstimate = 2;
            this.localSmokeEstimate = 2;
          }
          pw.applyHumanInput(this.practicePlayerId, pkt);
          const stepEv = pw.step();
          const pSnap = pw.buildSnapshot(
            [],
            stepEv.tickSplats,
            stepEv.tickGrenadeEvents,
            stepEv.tickShotEvents,
            stepEv.tickShatterEvents,
          );
          this.latestSnap = pSnap;
          this.lastSnapAtPerfMs = nowPerfMs;
          this.syncPlatTargets(pSnap.plats, nowPerfMs);
          if (pSnap.players[0]) {
            me = pSnap.players[0];
          }
          if (simPlayer) {
            this.localPmove.origin[0] = simPlayer.pmove.origin[0];
            this.localPmove.origin[1] = simPlayer.pmove.origin[1];
            this.localPmove.origin[2] = simPlayer.pmove.origin[2];
            this.localPmove.velocity[0] = simPlayer.pmove.velocity[0];
            this.localPmove.velocity[1] = simPlayer.pmove.velocity[1];
            this.localPmove.velocity[2] = simPlayer.pmove.velocity[2];
            this.localPmove.onGround = simPlayer.pmove.onGround;
            this.localPmove.jumpHeld = simPlayer.pmove.jumpHeld;
            this.localPmove.ducked = simPlayer.pmove.ducked;
            this.localPmove.rampSliding = simPlayer.pmove.rampSliding;
            this.localPmove.crouchSliding = simPlayer.pmove.crouchSliding;
            this.localPmove.eyeHeight = simPlayer.pmove.eyeHeight;
            this.localPmove.stepDeltaZ = simPlayer.pmove.stepDeltaZ;
            this.localPmove.waterLevel = simPlayer.pmove.waterLevel;
            this.localPmove.waterJumpTime = simPlayer.pmove.waterJumpTime;
          }

          // Process local Solo Practice VFX & audio events at 0ms latency!
          let detThisTick = false;
          for (let gi = 0; gi < stepEv.tickGrenadeEvents.length; gi++) {
            const gev = stepEv.tickGrenadeEvents[gi];
            q2ToThreeInto(gev.origin, TMP_SPLAT_POS);
            if (gev.kind === 'detonate') {
              detThisTick = true;
              this.vfx.spawnGrenadeBurst(gev.origin, gev.color);
              this.sound.playGrenadePop(TMP_SPLAT_POS);
            } else if (gev.kind === 'bounce') {
              this.sound.playGrenadeBounce(TMP_SPLAT_POS);
            } else if (gev.kind === 'smoke_deploy') {
              this.vfx.spawnSmokeDeployBurst(gev.origin, gev.color);
              this.sound.playGrenadeBounce?.(TMP_SPLAT_POS);
            }
          }
          for (let si = 0; si < stepEv.tickSplats.length; si++) {
            const sp = stepEv.tickSplats[si];
            this.vfx.addSplat(sp);
            q2ToThreeInto(sp.origin, TMP_SPLAT_POS);
            if (sp.grenadeBurst && !detThisTick) {
              this.vfx.spawnGrenadeBurst(sp.origin, sp.color);
              this.sound.playGrenadePop(TMP_SPLAT_POS);
            }
            const distM =
              Math.hypot(
                sp.origin[0] - this.localPmove.origin[0],
                sp.origin[1] - this.localPmove.origin[1],
                sp.origin[2] - this.localPmove.origin[2],
              ) / 32;
            this.sound.playSplat(Boolean(sp.hitPlayerId), distM, TMP_SPLAT_POS, sp.surface);
          }
          this.worldEntities.processShatterEvents(stepEv.tickShatterEvents);
          this.processSnapshotFeedback(pSnap, this.practicePlayerId, nowPerfMs);

          // Step rollout course stopwatch + refresh PB ghost trail on new PB!
          if (this.practiceSession && this.practiceVfx) {
            const prevPbMs = this.practiceSession.getPersonalBest()?.bestTimeMs ?? null;
            const runSt = this.practiceSession.step({
              nowMs: nowPerfMs,
              origin: this.localPmove.origin,
              velocity: this.localPmove.velocity,
              onGround: this.localPmove.onGround,
            });
            if (runSt.isNewPb && runSt.pbTimeMs !== prevPbMs) {
              this.practiceVfx.setGhostTrail(this.practiceSession.getActiveGhostTrail());
              this.showStudioToast(`NEW ROLLOUT PB: ${(runSt.elapsedMs / 1000).toFixed(2)}s!`, 2600);
            }
          }
        } else {
          stepPmove(this.currentCollider, this.localPmove, pkt, SIM_DT, physicsCfg, liveDynBoxes);
          this.net.sendInput(pkt);
        }

        // Authentic DP2 cl_pred.c stair step accumulation (shifted cleanly out of sub-tick lerp!)
        const stepDz = this.localPmove.stepDeltaZ ?? 0;
        if (stepDz > 0.5 && stepDz <= 24) {
          this.prevLocalOrigin[2] += stepDz;
          this.predictedStep = clampNum(this.predictedStep + stepDz, 0, 24);
        }

        // Crisp landing impact audio + translational-only eye dip (ZERO pitch jerk!)
        if (!prevOnGround && this.localPmove.onGround) {
          const impactSpeedMps = Math.abs(Math.min(prevVz, this.prevLocalAirVz)) / 32;
          if (impactSpeedMps >= 1.0) {
            this.sound.playLanding(impactSpeedMps);
            this.cameraJuice.notifyLanding(impactSpeedMps);
            this.fpRig.notifyLanding?.(impactSpeedMps);
          }
          this.localStrideDist = 0;
          this.prevLocalAirVz = 0;
        } else if (!this.localPmove.onGround) {
          if (this.localPmove.velocity[2] < this.prevLocalAirVz) {
            this.prevLocalAirVz = this.localPmove.velocity[2];
          }
        } else {
          this.prevLocalAirVz = 0;
        }

        if (this.localPmove.onGround) {
          const moved2d = Math.hypot(this.localPmove.origin[0] - prevX, this.localPmove.origin[1] - prevY);
          const tickSpeed2d = Math.hypot(this.localPmove.velocity[0], this.localPmove.velocity[1]);
          if (this.localPmove.crouchSliding && tickSpeed2d > 90) {
            if (nowPerfMs - this.localSlideAudioAtMs >= 260) {
              this.localSlideAudioAtMs = nowPerfMs;
              this.sound.playFootstep(this.mapSurface, true);
            }
          } else if (tickSpeed2d > 45) {
            this.localStrideDist += moved2d;
            if (this.localStrideDist >= 96) {
              this.localStrideDist -= 96;
              this.sound.playFootstep(this.mapSurface, false);
            }
          }
        } else {
          this.localStrideDist = 0;
        }

        if (pkt.fire && nowPerfMs >= this.localNextShotFeedbackMs) {
          this.spawnLocalPredictedBall(me, nowPerfMs, pkt);
        }
      }

      // Live Solo Practice HUD + 3D PracticeOverlayVfx (0 lines executed when practiceActive === false!)
      if (this.practiceActive && this.practiceSession && this.practiceHud && this.practiceVfx?.isEnabled()) {
        const nowSec = nowPerfMs * 0.001;
        if (this.practiceSession.arcPreviewEnabled) {
          const cookMs = this.grenadeCooking
            ? clampNum(nowPerfMs - this.grenadeCookStartMs, 0, GRENADE_MAX_COOK_MS)
            : 0;
          const arc = this.practiceSession.updateGrenadePreview(this.currentCollider, {
            origin: this.localPmove.origin,
            yaw: this.yaw,
            pitch: this.pitch,
            eyeHeight: this.localPmove.eyeHeight,
            playerVelocity: this.localPmove.velocity,
            kind: 'grenade',
            cookMs,
          });
          this.practiceVfx.setGrenadeArc(arc, nowSec);
        } else {
          this.practiceVfx.setGrenadeArc(null, nowSec);
        }
        this.practiceVfx.updateGhostPace(this.practiceSession.sampleActiveGhost(), nowSec);
        this.practiceVfx.update(nowSec);
        this.practiceHud.update(this.practiceSession.getSnapshot());
        if (this.latestSnap && me) {
          this.updateHud(this.latestSnap, me);
          updateText(this.roomChip, `Solo Practice · ${formatMapLabel(this.currentMap?.name ?? 'Arena')}`);
        }
      }

      // 85ms IIR stair camera damping (authentic DP2 cl_pred.c:315-325, silky smooth at 60Hz-360Hz!)
      if (this.predictedStep !== 0) {
        this.predictedStep *= Math.exp(-dtSec / 0.085);
        if (Math.abs(this.predictedStep) < 0.05) this.predictedStep = 0;
      }

      // Smooth sub-tick interpolation between 64Hz ticks -> silky 60Hz-360Hz butter!
      const alpha = stepPlan.alpha;
      TMP_Q2[0] = this.prevLocalOrigin[0] + (this.localPmove.origin[0] - this.prevLocalOrigin[0]) * alpha;
      TMP_Q2[1] = this.prevLocalOrigin[1] + (this.localPmove.origin[1] - this.prevLocalOrigin[1]) * alpha;
      TMP_Q2[2] =
        this.prevLocalOrigin[2] +
        (this.localPmove.origin[2] - this.prevLocalOrigin[2]) * alpha -
        this.predictedStep +
        this.prevLocalEye +
        (this.localPmove.eyeHeight - this.prevLocalEye) * alpha;
      this.lastCameraQ2[0] = TMP_Q2[0];
      this.lastCameraQ2[1] = TMP_Q2[1];
      this.lastCameraQ2[2] = TMP_Q2[2];

      q2ToThreeInto(TMP_Q2, TMP_EYE);

      // Zero-frame-lag raw mouse look direction + zero-aim-interference camera juice!
      const cp = Math.cos(this.pitch);
      const sp = Math.sin(this.pitch);
      const cy = Math.cos(this.yaw);
      const sy = Math.sin(this.yaw);
      TMP_FWD.set(cp * cy, sp, -cp * sy);

      this.juiceInput.dt = dtSec;
      this.juiceInput.yawRad = this.yaw;
      this.juiceInput.velX = this.localPmove.velocity[0];
      this.juiceInput.velY = this.localPmove.velocity[1];
      this.juiceInput.velZ = this.localPmove.velocity[2];
      this.juiceInput.onGround = this.localPmove.onGround;
      this.juiceInput.crouchSliding = this.localPmove.crouchSliding;
      this.juiceInput.ducked = this.localPmove.ducked;
      const juiceOut = this.cameraJuice.update(this.juiceInput);
      applyCameraJuiceToCamera(this.engine.camera, TMP_EYE, TMP_FWD, juiceOut);

      // Authentic DP2 underwater moat FX (0.00ms fast-path when dry!)
      const inWater = (this.currentCollider.pointContents(TMP_Q2) & CONTENTS_WATER) !== 0;
      this.engine.setUnderwaterState(inWater);
      const uwSway = this.engine.getUnderwaterCameraSway();
      if (uwSway.rollRad !== 0) this.engine.camera.rotateZ(uwSway.rollRad);
      if (uwSway.pitchOffsetRad !== 0) this.engine.camera.rotateX(uwSway.pitchOffsetRad);

      // Zero-alloc 3D HRTF spatial audio listener update!
      this.sound.updateListener(this.engine.camera.position, TMP_FWD, TMP_UP);

      const speed2d = Math.hypot(this.localPmove.velocity[0], this.localPmove.velocity[1]);
      this.updateSpeedometer(speed2d, this.localPmove.crouchSliding, this.localPmove.rampSliding);
      this.updateDynamicCrosshair(dtSec, speed2d);

      this.fpRig.root.visible = true;
      const lateralMps = (this.localPmove.velocity[0] * sy - this.localPmove.velocity[1] * cy) * Q2_TO_M;
      this.fpRig.setAmmoRatio?.(me.ammo / Math.max(1, me.hopperMax));
      this.fpRig.update(
        dtSec,
        speed2d,
        this.localPmove.onGround,
        this.localPmove.ducked,
        this.localPmove.crouchSliding,
        lateralMps,
      );

      // Drive Lane 3 Smoked Live Hopper paintball drain & spring slosh (zero allocs!)
      const safeDt = Math.max(dtSec, 1 / 360);
      const axQ2 = (this.localPmove.velocity[0] - this.prevLocalVelQ2[0]) / safeDt;
      const ayQ2 = (this.localPmove.velocity[1] - this.prevLocalVelQ2[1]) / safeDt;
      const azQ2 = (this.localPmove.velocity[2] - this.prevLocalVelQ2[2]) / safeDt;
      this.prevLocalVelQ2[0] = this.localPmove.velocity[0];
      this.prevLocalVelQ2[1] = this.localPmove.velocity[1];
      this.prevLocalVelQ2[2] = this.localPmove.velocity[2];
      const strafeAccelX = clampNum((axQ2 * sy - ayQ2 * cy) * Q2_TO_M, -28, 28);
      const verticalAccelY = clampNum(azQ2 * Q2_TO_M, -32, 32);
      this.fpRig.updateHopper?.(
        dtSec,
        me.ammo,
        me.hopperMax,
        strafeAccelX,
        verticalAccelY,
        0,
        this.fpTeamColor ?? 'blue',
      );

      this.objectiveHud.update(
        this.engine.camera,
        this.latestSnap,
        this.playerId,
        this.latestSnap?.teamColors,
        this.cachedViewportW,
        this.cachedViewportH,
      );
      this.spectatorBroadcastHud.update(null);
    } else if (spectating && this.latestSnap && me) {
      if (me.isSpectator) {
        this.visor.clear();
      }
      const isAutoDir = me.spectateMode === 'auto' || this.broadcastAutoDirector;
      this.syncMobileViewerState('spectate', !isAutoDir && me.spectateMode === 'free');
      this.dp2Console.crosshair.setVisible(!isAutoDir && me.spectateMode !== 'free' && this.chasePov === 'first');
      this.cancelGrenadeCook();
      this.fpRig.root.visible = false;
      this.engine.setFov(this.settings.fov);
      let broadcastFollowedId: string | null = null;

      if (isAutoDir) {
        this.freeCamActive = false;
        this.chaseCamInitialized = false;
        this.lastChaseTargetId = null;
        this.elimOverlay.classList.toggle('hidden', true);
        this.lobbyDirector.update(
          dtSec,
          this.latestSnap,
          this.currentMap,
          this.currentCollider,
          TMP_CAM,
          TMP_LOOK,
        );
        this.engine.camera.up.set(0, 1, 0);
        this.engine.camera.position.copy(TMP_CAM);
        this.engine.camera.lookAt(TMP_LOOK);
        TMP_FWD.subVectors(TMP_LOOK, TMP_CAM).normalize();
        this.sound.updateListener(TMP_CAM, TMP_FWD, TMP_UP);
      } else if (me.spectateMode === 'free') {
        this.chaseCamInitialized = false;
        this.lastChaseTargetId = null;
        if (!this.freeCamActive) {
          this.freeCamActive = true;
          this.freeCamOriginQ2[0] = this.lastCameraQ2[0];
          this.freeCamOriginQ2[1] = this.lastCameraQ2[1];
          this.freeCamOriginQ2[2] = this.lastCameraQ2[2];
        }

        let fwdInput = 0;
        let rightInput = 0;
        let upInput = 0;
        if (this.keys.has('KeyW') || this.keys.has('ArrowUp')) fwdInput += 1;
        if (this.keys.has('KeyS') || this.keys.has('ArrowDown')) fwdInput -= 1;
        if (this.keys.has('KeyD') || this.keys.has('ArrowRight')) rightInput += 1;
        if (this.keys.has('KeyA') || this.keys.has('ArrowLeft')) rightInput -= 1;
        if (this.keys.has('KeyE')) upInput += 1;
        if (this.keys.has('ControlLeft') || this.keys.has('KeyC')) upInput -= 1;
        const fly = this.mobileViewer.getFlyInput();
        fwdInput += fly.forward;
        rightInput += fly.right;
        upInput += fly.up;

        const cp = Math.cos(this.pitch);
        const sp = Math.sin(this.pitch);
        const cy = Math.cos(this.yaw);
        const sy = Math.sin(this.yaw);
        const fx = cp * cy;
        const fy = cp * sy;
        const fz = sp;
        const rx = sy;
        const ry = -cy;

        const moveSpeed = this.keys.has('ShiftLeft') ? 720 : 440;
        const step = moveSpeed * dtSec;
        this.freeCamOriginQ2[0] += (fx * fwdInput + rx * rightInput) * step;
        this.freeCamOriginQ2[1] += (fy * fwdInput + ry * rightInput) * step;
        this.freeCamOriginQ2[2] += (fz * fwdInput + upInput) * step;

        if (this.currentMap) {
          const b = this.currentMap.bounds;
          const pad = 24;
          const minX = b.mins[0] + pad;
          const maxX = Math.max(minX, b.maxs[0] - pad);
          const minY = b.mins[1] + pad;
          const maxY = Math.max(minY, b.maxs[1] - pad);
          const minZ = b.mins[2] + pad;
          const maxZ = Math.max(minZ, b.maxs[2] - pad);
          this.freeCamOriginQ2[0] = clampNum(this.freeCamOriginQ2[0], minX, maxX);
          this.freeCamOriginQ2[1] = clampNum(this.freeCamOriginQ2[1], minY, maxY);
          this.freeCamOriginQ2[2] = clampNum(this.freeCamOriginQ2[2], minZ, maxZ);
        }

        this.lastCameraQ2[0] = this.freeCamOriginQ2[0];
        this.lastCameraQ2[1] = this.freeCamOriginQ2[1];
        this.lastCameraQ2[2] = this.freeCamOriginQ2[2];

        q2ToThreeInto(this.freeCamOriginQ2, TMP_CAM);
        TMP_FWD.set(fx, fz, -fy);
        TMP_LOOK.copy(TMP_CAM).add(TMP_FWD);
        this.engine.camera.up.set(0, 1, 0);
        this.engine.camera.position.copy(TMP_CAM);
        this.engine.camera.lookAt(TMP_LOOK);
        this.sound.updateListener(TMP_CAM, TMP_FWD, TMP_UP);
        this.elimOverlay.classList.toggle('hidden', true);
      } else {
        this.freeCamActive = false;
        const target = this.resolveChaseTarget(this.latestSnap, me);
        if (target) {
          this.elimOverlay.classList.toggle('hidden', true);
          const rem = this.remotes.get(target.id);
          let tx = target.origin[0];
          let ty = target.origin[1];
          let tz = target.origin[2];
          let tYaw = target.yaw;
          let tPitch = target.pitch;
          let tDucked = target.ducked;
          let snapped = true;
          if (rem && rem.interp.count > 0 && sampleRemoteInterpInto(rem.interp, renderTimeMs, TMP_REMOTE_POSE)) {
            tx = TMP_REMOTE_POSE.x;
            ty = TMP_REMOTE_POSE.y;
            tz = TMP_REMOTE_POSE.z;
            tYaw = TMP_REMOTE_POSE.yaw;
            tPitch = TMP_REMOTE_POSE.pitch;
            tDucked = TMP_REMOTE_POSE.ducked;
            snapped = TMP_REMOTE_POSE.snapped || this.lastChaseTargetId !== target.id;
          }

          const eyeZ = this.followedEyeZ(this.chaseEye, target, renderTimeMs, tx, ty, tz, tDucked, snapped);
          const cp = Math.cos(tPitch);
          const sp = Math.sin(tPitch);
          const cy = Math.cos(tYaw);
          const sy = Math.sin(tYaw);

          if (this.chasePov === 'first') {
            hiddenChaseTargetId = target.id;
            this.chaseCamInitialized = false;
            TMP_SPEC_CAM_Q2[0] = tx;
            TMP_SPEC_CAM_Q2[1] = ty;
            TMP_SPEC_CAM_Q2[2] = eyeZ;
            this.lastCameraQ2[0] = tx;
            this.lastCameraQ2[1] = ty;
            this.lastCameraQ2[2] = eyeZ;
            q2ToThreeInto(TMP_SPEC_CAM_Q2, TMP_CAM);
            TMP_FWD.set(cp * cy, sp, -cp * sy);
            TMP_LOOK.copy(TMP_CAM).add(TMP_FWD);
          } else {
            TMP_SPEC_TARGET_Q2[0] = tx;
            TMP_SPEC_TARGET_Q2[1] = ty;
            TMP_SPEC_TARGET_Q2[2] = eyeZ;
            TMP_SPEC_DESIRED_Q2[0] = tx - cy * 96;
            TMP_SPEC_DESIRED_Q2[1] = ty - sy * 96;
            TMP_SPEC_DESIRED_Q2[2] = eyeZ + 28;

            if (this.currentCollider) {
              const tr = this.currentCollider.traceRayInto(
                TMP_SPEC_TARGET_Q2,
                TMP_SPEC_DESIRED_Q2,
                MASK_SHOT,
                TMP_TRACE,
              );
              if (tr.hit && !tr.startsolid) {
                const dx = TMP_SPEC_DESIRED_Q2[0] - TMP_SPEC_TARGET_Q2[0];
                const dy = TMP_SPEC_DESIRED_Q2[1] - TMP_SPEC_TARGET_Q2[1];
                const dz = TMP_SPEC_DESIRED_Q2[2] - TMP_SPEC_TARGET_Q2[2];
                const dist = Math.hypot(dx, dy, dz) || 1;
                const safeDist = Math.max(12, tr.fraction * dist - 12);
                const frac = Math.min(1, safeDist / dist);
                TMP_SPEC_CAM_Q2[0] = TMP_SPEC_TARGET_Q2[0] + dx * frac;
                TMP_SPEC_CAM_Q2[1] = TMP_SPEC_TARGET_Q2[1] + dy * frac;
                TMP_SPEC_CAM_Q2[2] = TMP_SPEC_TARGET_Q2[2] + dz * frac;
              } else if (tr.startsolid) {
                TMP_SPEC_CAM_Q2[0] = TMP_SPEC_TARGET_Q2[0];
                TMP_SPEC_CAM_Q2[1] = TMP_SPEC_TARGET_Q2[1];
                TMP_SPEC_CAM_Q2[2] = TMP_SPEC_TARGET_Q2[2];
              } else {
                TMP_SPEC_CAM_Q2[0] = TMP_SPEC_DESIRED_Q2[0];
                TMP_SPEC_CAM_Q2[1] = TMP_SPEC_DESIRED_Q2[1];
                TMP_SPEC_CAM_Q2[2] = TMP_SPEC_DESIRED_Q2[2];
              }
            } else {
              TMP_SPEC_CAM_Q2[0] = TMP_SPEC_DESIRED_Q2[0];
              TMP_SPEC_CAM_Q2[1] = TMP_SPEC_DESIRED_Q2[1];
              TMP_SPEC_CAM_Q2[2] = TMP_SPEC_DESIRED_Q2[2];
            }

            if (!this.chaseCamInitialized || this.lastChaseTargetId !== target.id) {
              this.chaseCamQ2[0] = TMP_SPEC_CAM_Q2[0];
              this.chaseCamQ2[1] = TMP_SPEC_CAM_Q2[1];
              this.chaseCamQ2[2] = TMP_SPEC_CAM_Q2[2];
              this.chaseCamInitialized = true;
            } else {
              const smooth = 1 - Math.exp(-dtSec * 20);
              this.chaseCamQ2[0] += (TMP_SPEC_CAM_Q2[0] - this.chaseCamQ2[0]) * smooth;
              this.chaseCamQ2[1] += (TMP_SPEC_CAM_Q2[1] - this.chaseCamQ2[1]) * smooth;
              this.chaseCamQ2[2] += (TMP_SPEC_CAM_Q2[2] - this.chaseCamQ2[2]) * smooth;
              // Final wall safety clamp so smoothed arm NEVER clips geometry
              if (this.currentCollider) {
                const tr2 = this.currentCollider.traceRayInto(
                  TMP_SPEC_TARGET_Q2,
                  this.chaseCamQ2,
                  MASK_SHOT,
                  TMP_TRACE,
                );
                if (tr2.hit && !tr2.startsolid) {
                  const dx = this.chaseCamQ2[0] - TMP_SPEC_TARGET_Q2[0];
                  const dy = this.chaseCamQ2[1] - TMP_SPEC_TARGET_Q2[1];
                  const dz = this.chaseCamQ2[2] - TMP_SPEC_TARGET_Q2[2];
                  const dist = Math.hypot(dx, dy, dz) || 1;
                  const safeDist = Math.max(12, tr2.fraction * dist - 10);
                  const frac = Math.min(1, safeDist / dist);
                  this.chaseCamQ2[0] = TMP_SPEC_TARGET_Q2[0] + dx * frac;
                  this.chaseCamQ2[1] = TMP_SPEC_TARGET_Q2[1] + dy * frac;
                  this.chaseCamQ2[2] = TMP_SPEC_TARGET_Q2[2] + dz * frac;
                }
              }
            }

            this.lastCameraQ2[0] = this.chaseCamQ2[0];
            this.lastCameraQ2[1] = this.chaseCamQ2[1];
            this.lastCameraQ2[2] = this.chaseCamQ2[2];

            TMP_SPEC_LOOK_Q2[0] = tx + cp * cy * 96;
            TMP_SPEC_LOOK_Q2[1] = ty + cp * sy * 96;
            TMP_SPEC_LOOK_Q2[2] = eyeZ + sp * 64;
            q2ToThreeInto(this.chaseCamQ2, TMP_CAM);
            q2ToThreeInto(TMP_SPEC_LOOK_Q2, TMP_LOOK);
            TMP_FWD.subVectors(TMP_LOOK, TMP_CAM).normalize();
          }

          this.lastChaseTargetId = target.id;
          broadcastFollowedId = target.id;
          this.yaw = tYaw;
          this.pitch = tPitch;
          this.engine.camera.up.set(0, 1, 0);
          this.engine.camera.position.copy(TMP_CAM);
          this.engine.camera.lookAt(TMP_LOOK);
          this.sound.updateListener(TMP_CAM, TMP_FWD, TMP_UP);

        } else {
          this.lastChaseTargetId = null;
          this.chaseCamInitialized = false;
          this.lobbyDirector.update(
            dtSec,
            this.latestSnap,
            this.currentMap,
            this.currentCollider,
            TMP_CAM,
            TMP_LOOK,
          );
          this.engine.camera.up.set(0, 1, 0);
          this.engine.camera.position.copy(TMP_CAM);
          this.engine.camera.lookAt(TMP_LOOK);
          TMP_FWD.subVectors(TMP_LOOK, TMP_CAM).normalize();
          this.sound.updateListener(TMP_CAM, TMP_FWD, TMP_UP);
        }
      }

      this.combatFeedback.update(dtSec);
      const specInWater = this.currentCollider
        ? (this.currentCollider.pointContents(this.lastCameraQ2) & CONTENTS_WATER) !== 0
        : false;
      this.engine.setUnderwaterState(specInWater);
      const specUwSway = this.engine.getUnderwaterCameraSway();
      if (specUwSway.rollRad !== 0) this.engine.camera.rotateZ(specUwSway.rollRad);
      if (specUwSway.pitchOffsetRad !== 0) this.engine.camera.rotateX(specUwSway.pitchOffsetRad);
      this.objectiveHud.update(
        this.engine.camera,
        this.latestSnap,
        this.playerId,
        this.latestSnap?.teamColors,
        this.cachedViewportW,
        this.cachedViewportH,
      );
      this.spectatorBroadcastHud.update({
        active: true,
        casterClean: this.broadcastCasterClean,
        cameraMode: this.getBroadcastCameraMode(me),
        followedPlayerId: broadcastFollowedId,
        tick: this.latestSnap.tick,
        players: this.latestSnap.players,
        teamColors: this.latestSnap.teamColors,
        activeTeamCount: this.latestSnap.activeTeamCount,
        canJoinMatch: true,
      });
    } else {
      this.syncMobileViewerState(lobbyOpen ? 'lobby' : 'none', false);
      this.dp2Console.crosshair.setVisible(false);
      this.spectatorBroadcastHud.update(null);
      this.freeCamActive = false;
      this.chaseCamInitialized = false;
      this.lastChaseTargetId = null;
      this.engine.setUnderwaterState(false);
      this.cancelGrenadeCook();
      this.fpRig.root.visible = false;
      this.engine.setFov(this.settings.fov);
      const dirStatus = this.lobbyDirector.update(
        dtSec,
        this.latestSnap,
        this.currentMap,
        this.currentCollider,
        TMP_CAM,
        TMP_LOOK,
      );
      this.engine.camera.up.set(0, 1, 0);
      this.engine.camera.position.copy(TMP_CAM);
      this.engine.camera.lookAt(TMP_LOOK);
      TMP_FWD.subVectors(TMP_LOOK, TMP_CAM).normalize();
      this.sound.updateListener(TMP_CAM, TMP_FWD, TMP_UP);
      if (this.lobbyCamLabelEl && dirStatus.targetLabel !== this.lastLobbyCamLabel) {
        this.lastLobbyCamLabel = dirStatus.targetLabel;
        this.lobbyCamLabelEl.textContent = dirStatus.targetLabel;
      }
      this.combatFeedback.update(dtSec);
      if (!lobbyOpen && this.joinedRoomId) {
        this.objectiveHud.update(
          this.engine.camera,
          this.latestSnap,
          this.playerId,
          this.latestSnap?.teamColors,
          this.cachedViewportW,
          this.cachedViewportH,
        );
      }
    }

    // 2. Adaptive jitter-buffer interpolation for remote players, elim surrender poses, spatial footsteps, & 1-draw-call contact shadows
    this.contactShadows.beginFrame();

    for (const [remId, rem] of this.remotes.entries()) {
      if (!showLiveRemote(rem, nowPerfMs, rem.interp.count === 0 || remId === hiddenChaseTargetId)) continue;

      if (!sampleRemoteInterpInto(rem.interp, renderTimeMs, TMP_REMOTE_POSE)) continue;
      const ix = TMP_REMOTE_POSE.x;
      const iy = TMP_REMOTE_POSE.y;
      const iz = TMP_REMOTE_POSE.z;

      TMP_Q2[0] = ix; TMP_Q2[1] = iy; TMP_Q2[2] = iz;
      q2ToThreeInto(TMP_Q2, TMP_POS);
      rem.rig.root.position.copy(TMP_POS);

      const feetZ = iz - 24;
      TMP_SHADOW_ORIGIN_Q2[0] = ix;
      TMP_SHADOW_ORIGIN_Q2[1] = iy;
      TMP_SHADOW_ORIGIN_Q2[2] = feetZ;
      const floorZ = this.resolveActorFloorZQ2(ix, iy, feetZ, TMP_REMOTE_POSE.onGround);
      this.contactShadows.pushShadowQ2(TMP_SHADOW_ORIGIN_Q2, floorZ, 0.56, 0.92);

      rem.rig.root.rotation.y = TMP_REMOTE_POSE.yaw - Math.PI / 2;

      const stepDist = TMP_REMOTE_POSE.snapped ? 0 : Math.hypot(ix - rem.lastX, iy - rem.lastY);
      rem.lastX = ix;
      rem.lastY = iy;
      if (TMP_REMOTE_POSE.snapped) {
        rem.stepAccum = 0;
      } else if (rem.alive && TMP_REMOTE_POSE.onGround && stepDist < 48) {
        rem.stride += stepDist * (Math.PI / 72);
      }

      if (rem.alive && TMP_REMOTE_POSE.onGround && stepDist > 0.05 && stepDist < 48) {
        rem.stepAccum += stepDist;
        const stepThresh = TMP_REMOTE_POSE.crouchSliding ? 128 : 104;
        if (rem.stepAccum >= stepThresh) {
          rem.stepAccum = 0;
          this.sound.playFootstep(this.mapSurface, TMP_REMOTE_POSE.crouchSliding, TMP_POS);
        }
      } else if (!TMP_REMOTE_POSE.onGround || !rem.alive) {
        rem.stepAccum = 0;
      }

      rem.poseVel[0] = TMP_REMOTE_POSE.vx;
      rem.poseVel[1] = TMP_REMOTE_POSE.vy;
      rem.poseVel[2] = TMP_REMOTE_POSE.vz;
      rem.poseExtra.onGround = TMP_REMOTE_POSE.onGround;
      rem.poseExtra.marker = rem.marker;
      rem.poseExtra.alive = rem.alive;
      rem.poseExtra.dt = dtSec;
      rem.rig.setPose(TMP_REMOTE_POSE.ducked, rem.stride, TMP_REMOTE_POSE.pitch, rem.carryingFlagColor, rem.poseExtra);
      rem.rig.update?.(dtSec);
    }

    this.pushWorldPropContactShadows(this.latestSnap);
    this.contactShadows.endFrame();

    // 3. Sync dynamic func_plat elevators, doors, breakables, dropped gear, flags, pickups, projectiles, smoke clouds, chat, particles, visor & vote HUD
    this.updateInterpolatedPlats(nowPerfMs);
    this.worldEntities.syncDoors(this.latestSnap?.doors, dtSec);
    this.worldEntities.syncBreakables(this.latestSnap?.breakables, dtSec);
    this.droppedGear.syncDrops(this.latestSnap?.droppedItems, dtSec);
    this.droppedGear.syncEliminationMarkers(this.latestSnap?.players, dtSec, this.latestSnap?.teamColors);
    this.chatHud.update(Date.now());
    for (const fg of this.flagMeshes.values()) {
      if (!fg.visible) continue;
      (fg.userData as ReactiveFlagUserData).flagMaterial?.update(dtSec);
    }
    this.pickups.update(dtSec, this.latestSnap?.pickupMask, this.latestSnap?.teamColors);
    const snapAgeSec = Math.min(0.06, Math.max(0, (nowPerfMs - this.lastSnapAtPerfMs) / 1000));
    this.renderBalls.length = 0;
    let outBallCount = 0;
    const activeRuleset = RULESET_PRESETS[this.roomSettings.ruleset];

    if (this.latestSnap) {
      const projs = this.latestSnap.projectiles;
      const isInstagib = this.latestSnap.mode === 'instagib';
      TMP_EXTRAP_PARAMS.gravity = isInstagib ? INSTAGIB_GRAVITY : activeRuleset.ballGravity;
      TMP_EXTRAP_PARAMS.dragPerSec = isInstagib ? 0 : activeRuleset.ballDragPerSec;
      TMP_EXTRAP_PARAMS.curveAccelMag = 0;
      const halfGrenG = 0.5 * GRENADE_GRAVITY_Q2 * snapAgeSec * snapAgeSec;

      for (let i = 0; i < projs.length && outBallCount < RENDER_BALLS_CAP; i++) {
        const pr = projs[i];
        const isGren = pr.kind === 'grenade' || pr.kind === 'smoke';
        const dst = this.renderBallPool[outBallCount++];
        dst.id = pr.id;
        dst.ownerId = pr.ownerId;
        dst.team = pr.team;
        dst.color = pr.color;
        dst.kind = pr.kind;
        if (isGren) {
          dst.origin[0] = pr.origin[0] + pr.velocity[0] * snapAgeSec;
          dst.origin[1] = pr.origin[1] + pr.velocity[1] * snapAgeSec;
          dst.origin[2] = pr.origin[2] + pr.velocity[2] * snapAgeSec - halfGrenG;
          dst.velocity[0] = pr.velocity[0];
          dst.velocity[1] = pr.velocity[1];
          dst.velocity[2] = pr.velocity[2] - GRENADE_GRAVITY_Q2 * snapAgeSec;
          dst.fuseMs = Math.max(0, (pr.fuseMs ?? 750) - snapAgeSec * 1000);
        } else {
          stepPaintballInto(pr.origin, pr.velocity, TMP_EXTRAP_PARAMS, snapAgeSec, 0, dst.origin, dst.velocity);
          dst.fuseMs = undefined;
        }
        this.renderBalls.push(dst);
      }
    }

    // Append active non-retired 0ms local predicted paintballs using shared @dp3/sim ballistics (zero-GC!)
    for (let i = 0; i < LOCAL_PRED_CAP && outBallCount < RENDER_BALLS_CAP; i++) {
      const pb = this.localPredBalls[i];
      if (!pb.active) continue;
      if (pb.ageSec < 0 || pb.ageSec >= pb.maxAgeSec) {
        pb.active = false;
        continue;
      }

      stepPaintballInPlace(pb.origin, pb.velocity, pb.params, dtSec, pb.ageSec);
      pb.ageSec += dtSec;
      if (pb.ageSec >= pb.maxAgeSec) {
        pb.active = false;
        continue;
      }

      const trailScale = clampNum(pb.ageSec / 0.036, 0.16, 1.0);
      const dst = this.renderBallPool[outBallCount++];
      dst.id = -(i + 1);
      dst.ownerId = this.playerId ?? '';
      dst.team = me?.team ?? 1;
      dst.color = pb.color;
      dst.kind = 'ball';
      dst.origin[0] = pb.origin[0];
      dst.origin[1] = pb.origin[1];
      dst.origin[2] = pb.origin[2];
      dst.velocity[0] = pb.velocity[0] * trailScale;
      dst.velocity[1] = pb.velocity[1] * trailScale;
      dst.velocity[2] = pb.velocity[2] * trailScale;
      dst.fuseMs = undefined;
      this.renderBalls.push(dst);
    }

    this.vfx.updateBalls(this.renderBalls, 0);
    this.vfx.updateParticles(dtSec);
    this.vfx.updateSmokeClouds(this.latestSnap?.smokeClouds, dtSec, this.engine.camera.position);

    // Wave 6: Gamemode HUD + 3D Gamemode VFX + Weather Particles + 20 Hz Authentic Map Soundscape
    if (this.joinedRoomId && this.latestSnap && !lobbyOpen && !this.practiceActive) {
      this.gamemodeHud.update({
        mode: this.latestSnap.mode,
        modeState: this.latestSnap.modeState,
        teamColors: this.latestSnap.teamColors,
        scores: this.latestSnap.scores,
        activeTeamCount: this.latestSnap.activeTeamCount,
        localTeam: me?.team ?? 0,
      });
      this.gamemodeVfx.update(this.latestSnap.modeState ?? null, this.latestSnap.teamColors, nowPerfMs * 0.001, {
        paletteMode: this.settings.teamPaletteMode,
        localTeam: me?.team ?? 0,
      });
    } else {
      this.gamemodeHud.update(null);
      this.gamemodeVfx.clear();
    }
    this.atmosphere.update(this.engine.camera.position, dtSec);
    this.mapSoundscape.updateListener(this.lastCameraQ2, this.yaw, this.pitch, nowPerfMs);

    this.visor.update(dtSec);
    this.combatFeedbackHud.tick(nowPerfMs);
    this.dp2Hud.tickPreRoundBreakFlash(nowPerfMs);
    this.reconnectBanner.tick(nowPerfMs);
    if (this.playtestHud.isEnabled()) {
      const ps = this.playtestSample;
      ps.mapName = formatMapLabel(this.loadedMapName || this.latestSnap?.mapName || 'pbcup');
      ps.mode = (this.latestSnap?.mode ?? this.selectedMode).toUpperCase();
      if (spectating) {
        ps.x = this.lastCameraQ2[0];
        ps.y = this.lastCameraQ2[1];
        ps.z = this.lastCameraQ2[2];
        ps.speed2d = 0;
        ps.moveState = 'SPEC';
      } else {
        ps.x = this.localPmove.origin[0];
        ps.y = this.localPmove.origin[1];
        ps.z = this.localPmove.origin[2];
        ps.speed2d = Math.hypot(this.localPmove.velocity[0], this.localPmove.velocity[1]);
        ps.moveState =
          (this.localPmove.waterLevel ?? 0) >= 2
            ? 'WATER'
            : this.localPmove.rampSliding
              ? 'RAMP'
              : this.localPmove.crouchSliding
                ? 'SLIDE'
                : this.localPmove.onGround
                  ? 'GND'
                  : 'AIR';
      }
      ps.marker = me?.marker ?? 'autococker';
      ps.hand = this.settings.hand;
      ps.gamma = this.settings.gamma;
      ps.rttMs = this.net.rttMs;
      this.playtestHud.update(ps, nowPerfMs);
    }
    this.dp2Console.crosshair.renderIfDirty();
    this.updateVoteUi(nowPerfMs);

    // 4. Render WebGPU frame + same-rAF Capture Studio PNG snapshot hook!
    if (this.renderEngineSafe(nowPerfMs)) {
      this.captureStudio.captureIfArmed(this.canvas, this.loadedMapName || 'pbcup');
    }
  }
}

const app = new Dp3WebApp();
void app.start();
