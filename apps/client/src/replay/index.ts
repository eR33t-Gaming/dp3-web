import type { WorldSnapshot } from '@dp3/sim';
import {
  encodeDemoContainer,
  type DemoHeader,
  type ParsedDemo,
} from './demoFormat.js';
import {
  DemoPlayer,
  type ReplayPovMode,
} from './demoPlayer.js';
import {
  DemoRecorder,
  type DemoRecordMeta,
} from './demoRecorder.js';
import { ReplayUi } from './replayUi.js';

export * from './demoFormat.js';
export * from './demoRecorder.js';
export * from './demoPlayer.js';
export * from './replayUi.js';

export interface DemoStudioBridge {
  onReplayStart?: (header: DemoHeader) => void;
  onReplayFrame?: (snap: WorldSnapshot, povPlayerId: string | null, povMode: ReplayPovMode) => void;
  onReplayStop?: () => void;
  onDownloadDemo?: (bytes: Uint8Array, filename: string) => void;
  onToast?: (msg: string) => void;
  getMountRoot?: () => HTMLElement | null;
}

export interface CreateDemoStudioOptions {
  recorder?: DemoRecorder;
  player?: DemoPlayer;
  autoPlayOnLoad?: boolean;
  bindKeyboard?: boolean;
}

export interface LoadDemoOptions {
  autoPlay?: boolean;
  showUi?: boolean;
}

export interface DemoStudioHandle {
  readonly recorder: DemoRecorder;
  readonly player: DemoPlayer;
  readonly ui: ReplayUi;
  startRecording(meta?: DemoRecordMeta): void;
  stopRecording(): Uint8Array | null;
  captureHighlight(seconds?: number): Uint8Array | null;
  pushLiveSnapshot(snap: WorldSnapshot, nowMs?: number): void;
  loadDemo(bytesOrDemo: Uint8Array | ParsedDemo, opts?: LoadDemoOptions): DemoHeader;
  exitReplay(): void;
  update(dtSec: number): WorldSnapshot | null;
  isReplaying(): boolean;
  isRecording(): boolean;
  downloadDemo(bytes?: Uint8Array | null, filename?: string): boolean;
  getLoadedDemoBytes(): Uint8Array | null;
  dispose(): void;
}

function sanitizeSlug(raw: string): string {
  const clean = raw.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return clean || 'arena';
}

function formatDemoTimestamp(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

function triggerBrowserDemoDownload(bytes: Uint8Array, filename: string): boolean {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof Blob === 'undefined') {
    return false;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy.buffer], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  if (typeof globalThis.setTimeout === 'function') {
    globalThis.setTimeout(() => URL.revokeObjectURL(url), 4000);
  }
  return true;
}

/**
 * Single drop-in entrypoint assembling DP3-Web's DP2 Demo Recorder & Scrubbable Replay Studio:
 * DemoRecorder (live + rolling <1 MB highlight ring) + DemoPlayer + ReplayUi.
 *
 * Strictly zero side-effects & zero DOM touches while idle!
 */
export function createDemoStudio(
  bridge: DemoStudioBridge = {},
  options: CreateDemoStudioOptions = {},
): DemoStudioHandle {
  const recorder = options.recorder ?? new DemoRecorder();
  const player = options.player ?? new DemoPlayer();
  const autoPlayOnLoad = options.autoPlayOnLoad ?? true;

  let loadedBytes: Uint8Array | null = null;
  let lastExportedBytes: Uint8Array | null = null;
  let disposed = false;

  const emitCurrentFrame = (): void => {
    if (!player.isLoaded()) return;
    const st = player.getState();
    const snap = player.sampleSnapshotAt(st.currentTimeMs);
    if (snap) {
      bridge.onReplayFrame?.(snap, st.povPlayerId, st.povMode);
    }
  };

  const ui = new ReplayUi(player, {
    getMountRoot: bridge.getMountRoot,
    bindKeyboard: options.bindKeyboard,
    onExit: () => handle.exitReplay(),
    onDownload: () => {
      handle.downloadDemo();
    },
    onLoadBytes: (bytes) => {
      try {
        handle.loadDemo(bytes);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Invalid .dp3demo file';
        bridge.onToast?.(`DEMO LOAD FAILED: ${msg}`);
      }
    },
    onScrub: () => {
      emitCurrentFrame();
    },
  });

  const handle: DemoStudioHandle = {
    recorder,
    player,
    ui,

    startRecording(meta?: DemoRecordMeta): void {
      if (disposed) return;
      recorder.startRecording(meta);
      bridge.onToast?.('DEMO RECORDING STARTED');
    },

    stopRecording(): Uint8Array | null {
      if (disposed || !recorder.isRecording()) return null;
      const bytes = recorder.stopRecording();
      if (bytes && bytes.byteLength > 0) {
        lastExportedBytes = bytes;
        bridge.onToast?.(`DEMO RECORDED (${(bytes.byteLength / 1024).toFixed(1)} KB)`);
        return bytes;
      }
      return null;
    },

    captureHighlight(seconds = 15): Uint8Array | null {
      if (disposed) return null;
      const bytes = recorder.captureHighlight(seconds);
      if (bytes && bytes.byteLength > 0) {
        lastExportedBytes = bytes;
        bridge.onToast?.(`HIGHLIGHT CAPTURED (${(bytes.byteLength / 1024).toFixed(1)} KB)`);
        return bytes;
      }
      return null;
    },

    pushLiveSnapshot(snap: WorldSnapshot, nowMs?: number): void {
      if (disposed || player.isLoaded()) return;
      recorder.pushSnapshot(snap, nowMs);
    },

    loadDemo(bytesOrDemo: Uint8Array | ParsedDemo, opts: LoadDemoOptions = {}): DemoHeader {
      if (disposed) {
        throw new Error('DemoStudio has been disposed.');
      }
      const header = player.load(bytesOrDemo);
      loadedBytes = bytesOrDemo instanceof Uint8Array ? bytesOrDemo : null;

      if (opts.autoPlay ?? autoPlayOnLoad) {
        player.play();
      } else {
        player.pause();
      }

      bridge.onReplayStart?.(header);

      const initialSnap = player.seekTime(0);
      if (initialSnap) {
        const st = player.getState();
        bridge.onReplayFrame?.(initialSnap, st.povPlayerId, st.povMode);
      }

      if (opts.showUi !== false && typeof document !== 'undefined') {
        ui.show();
      }

      return header;
    },

    exitReplay(): void {
      const wasLoaded = player.isLoaded();
      ui.hide();
      loadedBytes = null;
      if (!wasLoaded) return;
      player.unload();
      bridge.onReplayStop?.();
    },

    update(dtSec: number): WorldSnapshot | null {
      if (disposed || !player.isLoaded()) return null;
      const snap = player.update(dtSec);
      if (snap) {
        const st = player.getState();
        bridge.onReplayFrame?.(snap, st.povPlayerId, st.povMode);
      }
      if (ui.isVisible()) {
        ui.syncFromPlayer();
      }
      return snap;
    },

    isReplaying(): boolean {
      return player.isLoaded();
    },

    isRecording(): boolean {
      return recorder.isRecording();
    },

    downloadDemo(bytes?: Uint8Array | null, filename?: string): boolean {
      if (disposed) return false;
      let payload = bytes ?? loadedBytes ?? null;
      const demo = player.getDemo();
      if (!payload && demo) {
        payload = encodeDemoContainer(demo.header, demo.frames);
        loadedBytes = payload;
      }
      if (!payload) {
        payload = lastExportedBytes;
      }
      if (!payload || payload.byteLength === 0) return false;

      const prefix = demo?.header.isHighlight ? 'dp3-highlight' : 'dp3-demo';
      const mapSlug = sanitizeSlug(demo?.header.mapName ?? 'arena');
      const outName = filename ?? `${prefix}-${mapSlug}-${formatDemoTimestamp()}.dp3demo`;

      if (bridge.onDownloadDemo) {
        bridge.onDownloadDemo(payload, outName);
        bridge.onToast?.(`SAVED ${outName}`);
        return true;
      }

      const ok = triggerBrowserDemoDownload(payload, outName);
      if (ok) {
        bridge.onToast?.(`SAVED ${outName}`);
      }
      return ok;
    },

    getLoadedDemoBytes(): Uint8Array | null {
      return loadedBytes;
    },

    dispose(): void {
      if (disposed) return;
      if (player.isLoaded()) {
        handle.exitReplay();
      } else {
        ui.hide();
      }
      disposed = true;
      loadedBytes = null;
      lastExportedBytes = null;
      ui.dispose();
      recorder.reset();
    },
  };

  return handle;
}
