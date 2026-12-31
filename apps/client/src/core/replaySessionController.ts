/**
 * DP3: Repainted — Modular Replay Session & Camera Orchestrator (`replaySessionController.ts`).
 *
 * Extracts `.dm2` / `.dp3demo` lazy replay studio loading, server/file/deep-link boot,
 * map-load clock hold, POV & 1P/3P/Free Cam camera orchestration, Web Audio unlock,
 * `DemoAudioBridge` stepping, and `#map-chip` Title Case refresh cleanly out of `main.ts`.
 *
 * Hard invariants:
 * - Strictly `import type` for `../replay/index.js` so **0 bytes** enter the initial `index.js` chunk!
 * - Strictly `'three/webgpu'` (zero bare `'three'` imports).
 * - Zero per-frame heap allocations in `renderFrame()` (reuses module-level scratch vectors/traces).
 * - 100% Node-testable via injectable `loadReplayModule` factory & typed `ReplaySessionHost`.
 */

import * as THREE from 'three/webgpu';
import {
  MASK_SHOT,
  createTraceResult,
  type BspCollider,
  type BspMapData,
  type Vec3,
} from '@dp3/bsp';
import {
  DUCK_EYE_Z,
  STAND_EYE_Z,
  type MapCatalogEntry,
  type PlayerSnapshot,
  type WorldSnapshot,
} from '@dp3/sim';
import { Q2_TO_M, q2ToThreeInto } from '../render/bspMesh.js';
import type { DemoRecorder } from '../replay/demoRecorder.js';
import type {
  DemoAudioBridge,
  DemoAudioSink,
  DemoHeader,
  DemoStudioHandle,
  ReplayCameraMode,
  ReplayPovMode,
} from '../replay/index.js';
import type { DemoCatalogEntry } from '../ui/lobbyMenu.js';
import { formatDemoDisplayTitle } from '../ui/lobbyMenu.js';
import { formatMapDisplayName } from './hudTelemetryController.js';

export type ReplayModuleExports = Pick<
  typeof import('../replay/index.js'),
  'DemoAudioBridge' | 'createDemoStudio' | 'parseDemoDeepLink'
>;

export interface ReplayMapLoadOptions {
  curtainMode?: 'full' | 'prewarm';
  isDemo?: boolean;
  demoName?: string;
}

export interface ReplayMobileFlyInput {
  readonly forward: number;
  readonly right: number;
  readonly up: number;
}

export interface ReplayCameraLike {
  readonly position: THREE.Vector3;
  readonly up: THREE.Vector3;
  lookAt(target: THREE.Vector3): void;
}

export interface ReplaySessionHost {
  readonly demoRecorder: DemoRecorder;
  getCatalog(): readonly MapCatalogEntry[];
  getLoadedMapName(): string;
  getCurrentMap(): BspMapData | null;
  getCurrentCollider(): BspCollider | null;
  getFovDeg(): number;
  isJoinedLiveMatch(): boolean;
  isPracticeActive(): boolean;
  getCamera(): ReplayCameraLike;
  setCameraFov(fovDeg: number): void;
  getLastCameraQ2(): Vec3;
  getPressedKeys(): ReadonlySet<string>;
  getMobileFlyInput(): ReplayMobileFlyInput;
  getAudioSink(): DemoAudioSink;
  unlockAudio(): void;
  setMapAmbience(mapName: string): void;
  updateAudioListener(posThree: THREE.Vector3, fwdThree: THREE.Vector3, upThree: THREE.Vector3): void;
  exitSoloPractice(openLobby: boolean): void;
  cancelIdleReconnect(): void;
  hideReconnectBanner(): void;
  ensureMapLoaded(
    mapName: string,
    source: 'bsp' | 'builtin',
    opts?: ReplayMapLoadOptions,
  ): Promise<void>;
  onReplayStartPrep(header: DemoHeader, displayTitle: string, mapName: string): void;
  onReplayStopCleanup(): void;
  updateReplayChips(displayTitle: string, mapName: string): void;
  setReplaysStatus(msg: string, tone?: 'info' | 'error'): void;
  restoreLobbyAfterLoadFailure(): void;
  clearDemoQueryFromUrl(): void;
  showToast(msg: string, durationMs?: number): void;
  syncMobileViewer(freeCamActive: boolean): void;
  setFirstPersonRigVisible(visible: boolean): void;
  setCrosshairVisible(visible: boolean): void;
  updateLobbyDirector(
    dtSec: number,
    snap: WorldSnapshot,
    outCam: THREE.Vector3,
    outLook: THREE.Vector3,
  ): void;
  updateReplayHud(snap: WorldSnapshot, povPlayer: PlayerSnapshot | null, nowPerfMs: number): void;
  syncReplayWorld(
    snap: WorldSnapshot,
    dtSec: number,
    hidePovId: string | null,
    povPlayer: PlayerSnapshot | null,
  ): void;
  finishReplayFrame(dtSec: number, nowPerfMs: number): void;
}

export interface ReplaySessionControllerOptions {
  /** Optional lazy loader override for deterministic Node/Vitest tests. */
  loadReplayModule?: () => Promise<ReplayModuleExports>;
}

// Preallocated hot-loop scratch state (ZERO per-frame allocations at 60–360 Hz!)
const TMP_Q2: Vec3 = [0, 0, 0];
const TMP_EYE = new THREE.Vector3();
const TMP_CAM = new THREE.Vector3();
const TMP_LOOK = new THREE.Vector3();
const TMP_FWD = new THREE.Vector3(0, 0, -1);
const TMP_UP = new THREE.Vector3(0, 1, 0);
const TMP_TARGET_Q2: Vec3 = [0, 0, 0];
const TMP_DESIRED_Q2: Vec3 = [0, 0, 0];
const TMP_CAM_Q2: Vec3 = [0, 0, 0];
const TMP_LOOK_Q2: Vec3 = [0, 0, 0];
const TMP_WHISKER_START_Q2: Vec3 = [0, 0, 0];
const TMP_WHISKER_END_Q2: Vec3 = [0, 0, 0];
const TMP_TRACE = createTraceResult();
const SHOULDER_WHISKER_OFFSETS = [-10, 10] as const;

const FREE_CAM_PITCH_LIMIT = 1.46;

function clampPitch(p: number): number {
  return p < -FREE_CAM_PITCH_LIMIT ? -FREE_CAM_PITCH_LIMIT : p > FREE_CAM_PITCH_LIMIT ? FREE_CAM_PITCH_LIMIT : p;
}

/**
 * Formats the clean eR33t Gaming Title Case `#map-chip` label while replaying
 * (e.g. `Castle1 · Replay`, `PBCup · Replay`).
 */
export function formatReplayMapChipText(mapName: string | undefined | null): string {
  return `${formatMapDisplayName(mapName ?? 'pbcup')} · Replay`;
}

/**
 * Resolves the active POV player for a replay frame without allocating arrays.
 * Prefers `povPlayerId`, falling back to the first living player if unset/missing.
 */
export function resolveReplayPovPlayer(
  snap: WorldSnapshot,
  povPlayerId: string | null,
): PlayerSnapshot | null {
  const players = snap.players;
  if (povPlayerId) {
    for (let i = 0; i < players.length; i++) {
      if (players[i].id === povPlayerId) {
        return players[i];
      }
    }
  }
  for (let i = 0; i < players.length; i++) {
    if (players[i].alive) {
      return players[i];
    }
  }
  return null;
}

/**
 * Computes the BSP-clamped 3rd-person shoulder chase camera position in Quake 2 units,
 * tracing the center boom plus `±10u` shoulder whiskers with a `12u` wall pull-in margin.
 * Writes directly into `outCamQ2` (zero heap allocations).
 */
export function resolveReplayChaseCameraQ2(
  originQ2: Vec3,
  eyeZ: number,
  yaw: number,
  collider: BspCollider | null,
  outCamQ2: Vec3,
): Vec3 {
  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  const rx = sy;
  const ry = -cy;

  TMP_TARGET_Q2[0] = originQ2[0];
  TMP_TARGET_Q2[1] = originQ2[1];
  TMP_TARGET_Q2[2] = eyeZ + 6;
  TMP_DESIRED_Q2[0] = originQ2[0] - cy * 92 + rx * 6;
  TMP_DESIRED_Q2[1] = originQ2[1] - sy * 92 + ry * 6;
  TMP_DESIRED_Q2[2] = eyeZ + 38;

  if (!collider) {
    outCamQ2[0] = TMP_DESIRED_Q2[0];
    outCamQ2[1] = TMP_DESIRED_Q2[1];
    outCamQ2[2] = TMP_DESIRED_Q2[2];
    return outCamQ2;
  }

  const tr = collider.traceRayInto(TMP_TARGET_Q2, TMP_DESIRED_Q2, MASK_SHOT, TMP_TRACE);
  if (tr.startsolid) {
    outCamQ2[0] = originQ2[0];
    outCamQ2[1] = originQ2[1];
    outCamQ2[2] = eyeZ;
    return outCamQ2;
  }

  let minFrac = tr.hit ? tr.fraction : 1;
  let hitNx = tr.hit ? tr.planeNormal[0] : 0;
  let hitNy = tr.hit ? tr.planeNormal[1] : 0;
  let hitNz = tr.hit ? tr.planeNormal[2] : 0;

  for (let w = 0; w < SHOULDER_WHISKER_OFFSETS.length; w++) {
    const side = SHOULDER_WHISKER_OFFSETS[w];
    TMP_WHISKER_START_Q2[0] = TMP_TARGET_Q2[0] + rx * side;
    TMP_WHISKER_START_Q2[1] = TMP_TARGET_Q2[1] + ry * side;
    TMP_WHISKER_START_Q2[2] = TMP_TARGET_Q2[2];
    TMP_WHISKER_END_Q2[0] = TMP_DESIRED_Q2[0] + rx * side;
    TMP_WHISKER_END_Q2[1] = TMP_DESIRED_Q2[1] + ry * side;
    TMP_WHISKER_END_Q2[2] = TMP_DESIRED_Q2[2];
    const wTr = collider.traceRayInto(
      TMP_WHISKER_START_Q2,
      TMP_WHISKER_END_Q2,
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
    const dx = TMP_DESIRED_Q2[0] - TMP_TARGET_Q2[0];
    const dy = TMP_DESIRED_Q2[1] - TMP_TARGET_Q2[1];
    const dz = TMP_DESIRED_Q2[2] - TMP_TARGET_Q2[2];
    const dist = Math.hypot(dx, dy, dz) || 1;
    const safeDist = Math.max(10, minFrac * dist - 12);
    const frac = Math.min(1, safeDist / dist);
    outCamQ2[0] = TMP_TARGET_Q2[0] + dx * frac + hitNx * 4;
    outCamQ2[1] = TMP_TARGET_Q2[1] + dy * frac + hitNy * 4;
    outCamQ2[2] = TMP_TARGET_Q2[2] + dz * frac + hitNz * 4;
  } else {
    outCamQ2[0] = TMP_DESIRED_Q2[0];
    outCamQ2[1] = TMP_DESIRED_Q2[1];
    outCamQ2[2] = TMP_DESIRED_Q2[2];
  }

  return outCamQ2;
}

/**
 * Self-contained Replay Session & Camera Orchestrator.
 * Owns lazy `DemoStudioHandle` + `DemoAudioBridge`, map-load clock hold, POV switching,
 * free-cam input state, and per-frame replay rendering orchestration.
 */
export class ReplaySessionController {
  private readonly host: ReplaySessionHost;
  private readonly loadReplayModule: () => Promise<ReplayModuleExports>;

  private studio: DemoStudioHandle | null = null;
  private studioPromise: Promise<DemoStudioHandle> | null = null;
  private replayMod: ReplayModuleExports | null = null;
  private demoAudio: DemoAudioBridge | null = null;
  private lastDemoBytes: Uint8Array | null = null;

  private activeTitle = '';
  private activeMapName = '';
  private mapHoldActive = false;
  private launchGen = 0;

  // Free Cam state
  private freeCamInitialized = false;
  private readonly freeCamQ2: Vec3 = [0, 0, 128];
  private freeYaw = 0;
  private freePitch = -0.18;
  private dragLooking = false;
  private touchLooking = false;

  constructor(host: ReplaySessionHost, options: ReplaySessionControllerOptions = {}) {
    this.host = host;
    this.loadReplayModule =
      options.loadReplayModule ?? (() => import('../replay/index.js'));
  }

  private resolveMapSource(mapName: string): 'bsp' | 'builtin' {
    const catalog = this.host.getCatalog();
    for (let i = 0; i < catalog.length; i++) {
      if (catalog[i].name === mapName) {
        return catalog[i].source;
      }
    }
    return mapName === 'builtin_speedball' ? 'builtin' : 'bsp';
  }

  /** Lazily loads the replay chunk and instantiates `DemoStudioHandle` + `DemoAudioBridge`. */
  async ensureStudio(): Promise<DemoStudioHandle> {
    if (this.studio) return this.studio;
    if (!this.studioPromise) {
      this.studioPromise = this.loadReplayModule()
        .then((mod) => {
          this.replayMod = mod;
          const demoAudio = new mod.DemoAudioBridge(this.host.getAudioSink());
          this.demoAudio = demoAudio;

          const studio = mod.createDemoStudio(
            {
              onReplayStart: (header) => {
                demoAudio.reset();
                this.freeCamInitialized = false;
                this.dragLooking = false;
                this.touchLooking = false;
                const displayTitle = formatDemoDisplayTitle(
                  header.sourceFilename || header.mapName || 'Classic Demo',
                );
                const replayMap = header.mapName || this.host.getLoadedMapName() || 'pbcup';
                this.activeTitle = displayTitle;
                this.activeMapName = replayMap;
                this.host.hideReconnectBanner();
                this.host.onReplayStartPrep(header, displayTitle, replayMap);
                this.host.updateReplayChips(displayTitle, replayMap);
                if (header.mapName) {
                  this.host.setMapAmbience(header.mapName);
                }
                if (
                  !this.mapHoldActive &&
                  header.mapName &&
                  header.mapName !== this.host.getLoadedMapName()
                ) {
                  const source = this.resolveMapSource(header.mapName);
                  void this.host.ensureMapLoaded(header.mapName, source, {
                    curtainMode: 'full',
                    isDemo: true,
                    demoName: displayTitle || header.mapName,
                  });
                }
              },
              onReplayStop: () => {
                demoAudio.reset();
                this.mapHoldActive = false;
                this.freeCamInitialized = false;
                this.dragLooking = false;
                this.touchLooking = false;
                this.activeTitle = '';
                this.activeMapName = '';
                this.host.onReplayStopCleanup();
                this.host.showToast('Exited Replay Studio', 1400);
              },
              onToast: (msg) => {
                this.host.showToast(msg, 2200);
              },
            },
            { recorder: this.host.demoRecorder },
          );

          this.studio = studio;
          return studio;
        })
        .catch((err) => {
          this.studioPromise = null;
          throw err;
        });
    }
    return this.studioPromise;
  }

  private prepareLaunch(clearPractice = true): void {
    if (clearPractice && this.host.isPracticeActive()) {
      this.host.exitSoloPractice(false);
    }
    this.host.hideReconnectBanner();
    if (!this.host.isJoinedLiveMatch()) {
      this.host.cancelIdleReconnect();
    }
    this.host.unlockAudio();
  }

  /**
   * Loads and plays a server catalog `.dm2` / `.dp3demo`, holding the playback clock paused
   * cleanly while the target map & shaders warm so viewers start on the exact opening frame.
   */
  async launchServerDemo(demo: DemoCatalogEntry): Promise<boolean> {
    const gen = ++this.launchGen;
    this.prepareLaunch(true);
    const label = formatDemoDisplayTitle(demo.name || demo.filename);
    const mapHint = demo.mapName ? ` · ${formatMapDisplayName(demo.mapName)}` : '';
    if (demo.mapName) {
      this.activeTitle = label;
      this.activeMapName = demo.mapName;
      this.host.updateReplayChips(label, demo.mapName);
    }
    this.host.showToast(`Loading ${label}${mapHint}...`, 4000);
    this.mapHoldActive = true;
    try {
      const studio = await this.ensureStudio();
      if (this.launchGen !== gen) return false;
      const header = await studio.loadDemoUrl(demo.url, {
        filename: demo.filename,
        autoPlay: false,
        showUi: true,
        skipWarmup: true,
      });
      if (this.launchGen !== gen) return false;
      const targetMap = header.mapName || demo.mapName || this.host.getLoadedMapName() || 'pbcup';
      this.activeTitle = label;
      this.activeMapName = targetMap;
      this.host.updateReplayChips(label, targetMap);
      if (targetMap) {
        const source = this.resolveMapSource(targetMap);
        await this.host.ensureMapLoaded(targetMap, source, {
          curtainMode: 'full',
          isDemo: true,
          demoName: label,
        });
        if (this.launchGen !== gen) return false;
        this.host.updateReplayChips(label, targetMap);
      }
      this.mapHoldActive = false;
      this.demoAudio?.notifySeek();
      studio.player.play();
      studio.ui.syncFromPlayer();
      this.host.showToast(
        `Watching ${label}${targetMap ? ` · ${formatMapDisplayName(targetMap)}` : ''}`,
        2400,
      );
      return true;
    } catch (err) {
      this.mapHoldActive = false;
      const msg = err instanceof Error ? err.message : 'Unable to load replay';
      this.host.setReplaysStatus(`Failed to load ${label}: ${msg}`, 'error');
      this.host.restoreLobbyAfterLoadFailure();
      this.host.showToast(`Demo failed: ${msg}`, 2800);
      return false;
    }
  }

  /** Loads and plays a local dropped/selected `.dm2` or `.dp3demo` File/Blob with map-load clock hold. */
  async launchDemoFile(file: File | (Blob & { name?: string })): Promise<boolean> {
    const gen = ++this.launchGen;
    this.prepareLaunch(true);
    const filename = typeof file.name === 'string' && file.name ? file.name : 'demo.dm2';
    const label = formatDemoDisplayTitle(filename);
    this.host.showToast(`Loading ${label}...`, 4000);
    this.mapHoldActive = true;
    try {
      const studio = await this.ensureStudio();
      if (this.launchGen !== gen) return false;
      const header = await studio.loadDemoFile(file, {
        filename,
        autoPlay: false,
        showUi: true,
        skipWarmup: true,
      });
      if (this.launchGen !== gen) return false;
      const targetMap = header.mapName || this.host.getLoadedMapName() || 'pbcup';
      this.activeTitle = label;
      this.activeMapName = targetMap;
      this.host.updateReplayChips(label, targetMap);
      if (header.mapName) {
        const source = this.resolveMapSource(header.mapName);
        await this.host.ensureMapLoaded(header.mapName, source, {
          curtainMode: 'full',
          isDemo: true,
          demoName: label,
        });
        if (this.launchGen !== gen) return false;
        this.host.updateReplayChips(label, header.mapName);
      }
      this.mapHoldActive = false;
      this.demoAudio?.notifySeek();
      studio.player.play();
      studio.ui.syncFromPlayer();
      this.host.showToast(`Watching ${label}`, 2400);
      return true;
    } catch (err) {
      this.mapHoldActive = false;
      const msg = err instanceof Error ? err.message : 'Invalid replay file';
      this.host.setReplaysStatus(`Failed to load ${filename}: ${msg}`, 'error');
      this.host.restoreLobbyAfterLoadFailure();
      this.host.showToast(`Demo failed: ${msg}`, 2800);
      return false;
    }
  }

  /**
   * Launches a shareable `?demo=...&t=...&cam=...&pov=...` deep-link, holding playback paused
   * cleanly until map geometry, textures, and shaders are ready so the viewer lands on the exact frame.
   */
  async launchDemoDeepLink(search: string, filenameHint: string): Promise<boolean> {
    const gen = ++this.launchGen;
    this.prepareLaunch(false);
    const cleanLabel = formatDemoDisplayTitle(filenameHint);
    this.host.showToast(`Loading ${cleanLabel}...`, 5000);
    this.mapHoldActive = true;
    try {
      const studio = await this.ensureStudio();
      if (this.launchGen !== gen) return false;
      const mod = this.replayMod ?? (await this.loadReplayModule());
      const link = mod.parseDemoDeepLink(search);
      if (!link) throw new Error('Invalid replay link');
      const header = await studio.loadDeepLink(link, {
        autoPlay: false,
        showUi: true,
      });
      if (this.launchGen !== gen) return false;
      const targetMap = header.mapName || this.host.getLoadedMapName() || 'pbcup';
      this.activeTitle = cleanLabel;
      this.activeMapName = targetMap;
      this.host.updateReplayChips(cleanLabel, targetMap);
      if (header.mapName) {
        const source = this.resolveMapSource(header.mapName);
        await this.host.ensureMapLoaded(header.mapName, source, {
          curtainMode: 'full',
          isDemo: true,
          demoName: cleanLabel,
        });
        if (this.launchGen !== gen) return false;
        this.host.updateReplayChips(cleanLabel, header.mapName);
      }
      this.mapHoldActive = false;
      this.demoAudio?.notifySeek();
      studio.player.play();
      studio.ui.syncFromPlayer();
      this.host.showToast(
        `Playing ${cleanLabel}${header.mapName ? ` · ${formatMapDisplayName(header.mapName)}` : ''}`,
        2600,
      );
      return true;
    } catch (err) {
      this.mapHoldActive = false;
      const msg = err instanceof Error ? err.message : 'Replay not found';
      this.host.clearDemoQueryFromUrl();
      this.host.setReplaysStatus(`Could not load "${filenameHint}": ${msg}`, 'error');
      this.host.restoreLobbyAfterLoadFailure();
      this.host.showToast(`Demo link failed: ${msg}`, 3200);
      return false;
    }
  }

  /** Plays raw in-memory `.dp3demo` / `.dm2` bytes (e.g. from console `playdemo` or highlight capture). */
  async playRawBytes(bytes: Uint8Array, filename?: string): Promise<DemoHeader> {
    this.lastDemoBytes = bytes;
    this.prepareLaunch(true);
    const studio = await this.ensureStudio();
    const header = studio.loadDemo(bytes, { autoPlay: true, showUi: true, filename });
    this.demoAudio?.notifySeek();
    return header;
  }

  setLastDemoBytes(bytes: Uint8Array | null): void {
    this.lastDemoBytes = bytes;
  }

  getLastDemoBytes(): Uint8Array | null {
    return this.lastDemoBytes ?? this.studio?.getLoadedDemoBytes() ?? null;
  }

  downloadDemo(bytes?: Uint8Array | null, filename?: string): boolean {
    if (this.studio) {
      return this.studio.downloadDemo(bytes ?? this.lastDemoBytes, filename);
    }
    return false;
  }

  exitReplay(): void {
    this.launchGen++;
    this.mapHoldActive = false;
    if (this.studio?.isReplaying()) {
      this.studio.exitReplay();
    }
  }

  isReplaying(): boolean {
    return Boolean(this.studio?.isReplaying());
  }

  isHoldingClockForMapLoad(): boolean {
    return this.mapHoldActive;
  }

  getStudio(): DemoStudioHandle | null {
    return this.studio;
  }

  getActiveTitle(): string {
    return this.activeTitle;
  }

  getActiveMapName(): string {
    return this.studio?.player.getDemo()?.header.mapName || this.activeMapName;
  }

  /** Canonical `<MapDisplay> · Replay` label for `#map-chip` during replay playback. */
  getMapChipLabel(fallbackMapName?: string): string {
    const mapName =
      this.studio?.player.getDemo()?.header.mapName ||
      this.activeMapName ||
      fallbackMapName ||
      this.host.getLoadedMapName() ||
      'pbcup';
    return formatReplayMapChipText(mapName);
  }

  setCameraMode(mode: ReplayPovMode | ReplayCameraMode): ReplayPovMode | null {
    if (!this.studio || !this.studio.isReplaying()) return null;
    this.freeCamInitialized = false;
    this.dragLooking = false;
    return this.studio.setCameraMode(mode);
  }

  cycleCameraMode(): ReplayPovMode | null {
    if (!this.studio || !this.studio.isReplaying()) return null;
    this.freeCamInitialized = false;
    this.dragLooking = false;
    return this.studio.cycleCameraMode();
  }

  setPovPlayer(playerId: string): boolean {
    if (!this.studio || !this.studio.isReplaying()) return false;
    this.studio.player.setPovPlayer(playerId);
    this.studio.ui.syncFromPlayer();
    return true;
  }

  handlePointerDown(button: number): boolean {
    if (!this.isReplaying()) return false;
    this.host.unlockAudio();
    if (button === 0 && this.studio?.player.getState().povMode === 'free') {
      this.dragLooking = true;
    }
    return true;
  }

  handlePointerUp(): void {
    this.dragLooking = false;
  }

  handleMouseMove(dx: number, dy: number, sensRad: number): boolean {
    if (!this.isReplaying()) return false;
    if (this.dragLooking && this.studio?.player.getState().povMode === 'free') {
      this.freeYaw -= dx * sensRad;
      this.freePitch = clampPitch(this.freePitch - dy * sensRad);
      return true;
    }
    return false;
  }

  handleTouchLook(dx: number, dy: number): boolean {
    if (!this.isReplaying()) return false;
    if (this.studio?.player.getState().povMode === 'free') {
      this.touchLooking = true;
      this.freeYaw -= dx;
      this.freePitch = clampPitch(this.freePitch - dy);
      return true;
    }
    return false;
  }

  handleKeyDown(): boolean {
    if (!this.isReplaying()) return false;
    this.host.unlockAudio();
    return true;
  }

  /**
   * Advances one replay frame with zero heap allocations:
   * - Holds playback delta at `0` while `mapHoldActive` is true.
   * - Computes 1P, BSP-whisker-clamped 3P, or Free Cam (manual fly / LobbyDirector auto-cam).
   * - Updates 3D audio listener and steps `DemoAudioBridge` cleanly.
   * - Delegates world entity / rig / shadow sync and frame render finish to `host`.
   */
  renderFrame(dtSec: number, nowPerfMs: number): boolean {
    const studio = this.studio;
    if (!studio || !studio.isReplaying()) return false;

    const advanceDt = this.mapHoldActive ? 0 : dtSec;
    const snap = studio.update(advanceDt);
    if (snap) {
      if (
        !this.mapHoldActive &&
        snap.mapName &&
        snap.mapName !== this.host.getLoadedMapName()
      ) {
        const source = this.resolveMapSource(snap.mapName);
        void this.host.ensureMapLoaded(snap.mapName, source);
      }

      const st = studio.player.getState();
      const povMode: ReplayPovMode = st.povMode;
      this.host.syncMobileViewer(povMode === 'free');
      const povPlayer = resolveReplayPovPlayer(snap, st.povPlayerId);

      this.host.updateReplayHud(snap, povPlayer, nowPerfMs);

      const camera = this.host.getCamera();
      const lastCamQ2 = this.host.getLastCameraQ2();
      const fovDeg = this.host.getFovDeg();
      let hidePovId: string | null = null;

      if (povMode === 'first_person' && povPlayer && povPlayer.alive) {
        this.freeCamInitialized = false;
        hidePovId = povPlayer.id;
        const eyeZ = povPlayer.origin[2] + (povPlayer.ducked ? DUCK_EYE_Z : STAND_EYE_Z);
        TMP_Q2[0] = povPlayer.origin[0];
        TMP_Q2[1] = povPlayer.origin[1];
        TMP_Q2[2] = eyeZ;
        lastCamQ2[0] = TMP_Q2[0];
        lastCamQ2[1] = TMP_Q2[1];
        lastCamQ2[2] = TMP_Q2[2];
        q2ToThreeInto(TMP_Q2, TMP_EYE);
        const cp = Math.cos(povPlayer.pitch);
        const sp = Math.sin(povPlayer.pitch);
        const cy = Math.cos(povPlayer.yaw);
        const sy = Math.sin(povPlayer.yaw);
        TMP_FWD.set(cp * cy, sp, -cp * sy);
        TMP_LOOK.copy(TMP_EYE).add(TMP_FWD);
        camera.up.set(0, 1, 0);
        camera.position.copy(TMP_EYE);
        camera.lookAt(TMP_LOOK);
        this.host.setCameraFov(fovDeg);
        this.host.updateAudioListener(TMP_EYE, TMP_FWD, TMP_UP);
        this.host.setFirstPersonRigVisible(false);
        this.host.setCrosshairVisible(true);
      } else if (povMode === 'third_person' && povPlayer && povPlayer.alive) {
        this.freeCamInitialized = false;
        this.host.setFirstPersonRigVisible(false);
        this.host.setCrosshairVisible(false);
        this.host.setCameraFov(fovDeg);

        const eyeZ = povPlayer.origin[2] + (povPlayer.ducked ? DUCK_EYE_Z : STAND_EYE_Z);
        const cy = Math.cos(povPlayer.yaw);
        const sy = Math.sin(povPlayer.yaw);
        const cp = Math.cos(povPlayer.pitch);
        const sp = Math.sin(povPlayer.pitch);

        resolveReplayChaseCameraQ2(
          povPlayer.origin,
          eyeZ,
          povPlayer.yaw,
          this.host.getCurrentCollider(),
          TMP_CAM_Q2,
        );
        lastCamQ2[0] = TMP_CAM_Q2[0];
        lastCamQ2[1] = TMP_CAM_Q2[1];
        lastCamQ2[2] = TMP_CAM_Q2[2];

        TMP_LOOK_Q2[0] = povPlayer.origin[0] + cp * cy * 96;
        TMP_LOOK_Q2[1] = povPlayer.origin[1] + cp * sy * 96;
        TMP_LOOK_Q2[2] = eyeZ + sp * 64;
        q2ToThreeInto(TMP_CAM_Q2, TMP_CAM);
        q2ToThreeInto(TMP_LOOK_Q2, TMP_LOOK);
        camera.up.set(0, 1, 0);
        camera.position.copy(TMP_CAM);
        camera.lookAt(TMP_LOOK);
        TMP_FWD.subVectors(TMP_LOOK, TMP_CAM).normalize();
        this.host.updateAudioListener(TMP_CAM, TMP_FWD, TMP_UP);
      } else {
        this.host.setFirstPersonRigVisible(false);
        this.host.setCrosshairVisible(false);
        this.host.setCameraFov(fovDeg);

        const keys = this.host.getPressedKeys();
        let fwdInput = 0;
        let rightInput = 0;
        let upInput = 0;
        if (keys.has('KeyW') || keys.has('ArrowUp')) fwdInput += 1;
        if (keys.has('KeyS') || keys.has('ArrowDown')) fwdInput -= 1;
        if (keys.has('KeyD') || keys.has('ArrowRight')) rightInput += 1;
        if (keys.has('KeyA') || keys.has('ArrowLeft')) rightInput -= 1;
        if (keys.has('KeyE')) upInput += 1;
        if (keys.has('ControlLeft') || keys.has('KeyC')) upInput -= 1;
        const fly = this.host.getMobileFlyInput();
        fwdInput += fly.forward;
        rightInput += fly.right;
        upInput += fly.up;

        const manualFly =
          fwdInput !== 0 ||
          rightInput !== 0 ||
          upInput !== 0 ||
          this.dragLooking ||
          this.touchLooking;
        this.touchLooking = false;

        if (manualFly || this.freeCamInitialized) {
          if (!this.freeCamInitialized) {
            this.freeCamInitialized = true;
            if (povPlayer) {
              this.freeCamQ2[0] = povPlayer.origin[0];
              this.freeCamQ2[1] = povPlayer.origin[1];
              this.freeCamQ2[2] = povPlayer.origin[2] + 96;
              this.freeYaw = povPlayer.yaw;
              this.freePitch = -0.22;
            } else {
              this.freeCamQ2[0] = lastCamQ2[0];
              this.freeCamQ2[1] = lastCamQ2[1];
              this.freeCamQ2[2] = lastCamQ2[2];
            }
          }
          const cp = Math.cos(this.freePitch);
          const sp = Math.sin(this.freePitch);
          const cy = Math.cos(this.freeYaw);
          const sy = Math.sin(this.freeYaw);
          const fx = cp * cy;
          const fy = cp * sy;
          const fz = sp;
          const rx = sy;
          const ry = -cy;
          const step = (keys.has('ShiftLeft') ? 760 : 460) * dtSec;
          this.freeCamQ2[0] += (fx * fwdInput + rx * rightInput) * step;
          this.freeCamQ2[1] += (fy * fwdInput + ry * rightInput) * step;
          this.freeCamQ2[2] += (fz * fwdInput + upInput) * step;
          lastCamQ2[0] = this.freeCamQ2[0];
          lastCamQ2[1] = this.freeCamQ2[1];
          lastCamQ2[2] = this.freeCamQ2[2];
          q2ToThreeInto(this.freeCamQ2, TMP_CAM);
          TMP_FWD.set(fx, fz, -fy);
          TMP_LOOK.copy(TMP_CAM).add(TMP_FWD);
          camera.up.set(0, 1, 0);
          camera.position.copy(TMP_CAM);
          camera.lookAt(TMP_LOOK);
          this.host.updateAudioListener(TMP_CAM, TMP_FWD, TMP_UP);
        } else {
          this.host.updateLobbyDirector(dtSec, snap, TMP_CAM, TMP_LOOK);
          lastCamQ2[0] = TMP_CAM.x / Q2_TO_M;
          lastCamQ2[1] = -TMP_CAM.z / Q2_TO_M;
          lastCamQ2[2] = TMP_CAM.y / Q2_TO_M;
          camera.up.set(0, 1, 0);
          camera.position.copy(TMP_CAM);
          camera.lookAt(TMP_LOOK);
          TMP_FWD.subVectors(TMP_LOOK, TMP_CAM).normalize();
          this.host.updateAudioListener(TMP_CAM, TMP_FWD, TMP_UP);
        }
      }

      this.demoAudio?.step({
        snap,
        currentTimeMs: st.currentTimeMs,
        playing: !this.mapHoldActive && st.playing,
        playbackRate: st.speed,
        povPlayerId: st.povPlayerId,
        povMode,
        markers: studio.player.getDemo()?.header.markers,
        listenerPosQ2: povMode === 'free' ? lastCamQ2 : undefined,
      });

      this.host.syncReplayWorld(snap, dtSec, hidePovId, povPlayer);
    }

    this.host.finishReplayFrame(dtSec, nowPerfMs);
    return true;
  }

  dispose(): void {
    this.launchGen++;
    this.mapHoldActive = false;
    this.demoAudio?.reset();
    this.demoAudio = null;
    this.studio?.dispose();
    this.studio = null;
    this.studioPromise = null;
    this.lastDemoBytes = null;
    this.activeTitle = '';
    this.activeMapName = '';
  }
}
