import type { WorldSnapshot } from '@dp3/sim';
import {
  encodeDemoContainer,
  isDp3DemoBuffer,
  type DemoHeader,
  type ParsedDemo,
} from './demoFormat.js';
import {
  DemoPlayer,
  toReplayCameraMode,
  type ReplayCameraMode,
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
export * from './demoAudioBridge.js';
export * from './replayUi.js';
export * from './dm2Parser.js';
export * from './dm2Converter.js';

export interface ServerDemoEntry {
  id: string;
  filename: string;
  name: string;
  mapName?: string;
  mode?: string;
  sizeBytes: number;
  modifiedIso: string;
  format: 'dm2' | 'dp3demo';
  url: string;
}

export interface ServerDemoCatalogResponse {
  demos: ServerDemoEntry[];
  pballMounted: boolean;
}

export interface DemoDeepLink {
  filename: string;
  assetUrl: string;
  timeSec?: number;
  cam?: ReplayCameraMode;
  pov?: string;
}

export interface DemoStudioBridge {
  onReplayStart?: (header: DemoHeader) => void;
  onReplayFrame?: (snap: WorldSnapshot, povPlayerId: string | null, povMode: ReplayPovMode) => void;
  onReplayStop?: () => void;
  onDownloadDemo?: (bytes: Uint8Array, filename: string) => void;
  onCopyShareLink?: (url: string) => void;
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
  filename?: string;
  /** When true and no explicit seek time is provided, skip >12s pre-match warmup cleanly. */
  skipWarmup?: boolean;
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
  loadDemoUrl(url: string, opts?: LoadDemoOptions): Promise<DemoHeader>;
  loadDemoFile(file: File | Blob, opts?: LoadDemoOptions): Promise<DemoHeader>;
  loadDeepLink(link: DemoDeepLink, opts?: LoadDemoOptions): Promise<DemoHeader>;
  getShareUrl(originOrBaseUrl?: string): string | null;
  setCameraMode(mode: ReplayPovMode | ReplayCameraMode): ReplayPovMode;
  cycleCameraMode(): ReplayPovMode;
  exitReplay(): void;
  update(dtSec: number): WorldSnapshot | null;
  isReplaying(): boolean;
  isRecording(): boolean;
  downloadDemo(bytes?: Uint8Array | null, filename?: string): boolean;
  getLoadedDemoBytes(): Uint8Array | null;
  dispose(): void;
}

/**
 * Strict single-segment demo filename validator for `?demo=` / `?watch=` deep-links.
 * Permits only clean `.dm2` or `.dp3demo` filenames; rejects `..`, `/`, `\`, encoded traversal,
 * dotfiles, whitespace, control characters, and non-demo extensions.
 */
export function isSafeDemoFilename(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  const s = raw.trim();
  if (s.length === 0 || s.length > 160) return false;
  if (s.startsWith('.') || s.includes('..') || s.includes('/') || s.includes('\\')) return false;
  if (/[%?#\s\0-\x1f]/.test(s)) return false;
  return /^[a-zA-Z0-9][a-zA-Z0-9._-]*\.(?:dm2|dp3demo)$/i.test(s);
}

function parseDeepLinkCamera(raw: string | null): ReplayCameraMode | undefined {
  if (!raw) return undefined;
  const s = raw.trim().toLowerCase();
  if (s === 'first' || s === 'first_person' || s === '1p' || s === 'pov') return 'first';
  if (s === 'third' || s === 'third_person' || s === '3p' || s === 'chase') return 'third';
  if (s === 'free' || s === 'freecam') return 'free';
  return undefined;
}

/**
 * Computes a smart initial seek time (ms) that skips long pre-match dead warmups (> 12s)
 * by starting 3s before the first round/elim/grab/capture marker.
 */
export function resolveDefaultDemoStartMs(header: DemoHeader): number {
  const markers = header.markers;
  if (!Array.isArray(markers) || markers.length === 0) return 0;
  let earliestMs = Number.POSITIVE_INFINITY;
  for (let i = 0; i < markers.length; i++) {
    const m = markers[i];
    if (
      m &&
      (m.kind === 'round' || m.kind === 'elim' || m.kind === 'grab' || m.kind === 'capture') &&
      Number.isFinite(m.timeMs) &&
      m.timeMs >= 0 &&
      m.timeMs < earliestMs
    ) {
      earliestMs = m.timeMs;
    }
  }
  if (!Number.isFinite(earliestMs) || earliestMs <= 12_000) return 0;
  return Math.max(0, Math.min(header.durationMs, earliestMs - 3_000));
}

/**
 * Normalizes a player display handle for clean shareable `&pov=` replay deep-links:
 * strips control chars, collapses/trims whitespace, preserves authentic handles
 * (`DirtyTaco`, `[eR33t]DirtyTaco`, `Blitz33t`), and limits length to 32 chars.
 */
export function formatShareablePovHandle(rawName: string | undefined | null): string | undefined {
  if (typeof rawName !== 'string') return undefined;
  const cleaned = rawName
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 32)
    .trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

/**
 * Resolves a human-friendly `&pov=<name>` query (e.g. `DirtyTaco`, `Blitz`, `dm2_p2`)
 * against the demo's roster (exact id/name first, then case-insensitive substring).
 */
export function resolveDemoPovPlayerId(header: DemoHeader, povQuery: string): string | null {
  if (typeof povQuery !== 'string') return null;
  const needle = povQuery.trim().toLowerCase();
  if (needle.length === 0) return null;
  const roster = header.roster ?? [];
  for (let i = 0; i < roster.length; i++) {
    const r = roster[i];
    if (r.id.toLowerCase() === needle || r.name.toLowerCase() === needle) {
      return r.id;
    }
  }
  for (let i = 0; i < roster.length; i++) {
    const r = roster[i];
    if (r.name.toLowerCase().includes(needle)) {
      return r.id;
    }
  }
  return null;
}

/**
 * Parses shareable replay deep-links from a query string (e.g. `?demo=reel3_er33t_vs_dop.dm2&t=450&cam=third&pov=DirtyTaco`
 * or `?watch=reel2_dop_vs_er33t_m3.dm2`). Returns `null` if missing or unsafe.
 */
export function parseDemoDeepLink(search: string): DemoDeepLink | null {
  if (typeof search !== 'string' || search.length === 0) return null;
  let query = search.trim();
  const qIdx = query.indexOf('?');
  if (qIdx >= 0) {
    query = query.slice(qIdx + 1);
  }
  const hashIdx = query.indexOf('#');
  if (hashIdx >= 0) {
    query = query.slice(0, hashIdx);
  }
  if (query.length === 0) return null;

  // Reject raw percent-encoded traversal sequences before decoding (`%2f`, `%5c`, `%2e`)
  const rawMatch = /(?:^|&)(?:demo|watch)=([^&]*)/i.exec(query);
  if (!rawMatch) return null;
  const rawEncoded = rawMatch[1];
  if (/%2f|%5c|%2e|%00/i.test(rawEncoded)) return null;

  const params = new URLSearchParams(query);
  const candidate = params.get('demo') ?? params.get('watch');
  if (!candidate || !isSafeDemoFilename(candidate)) return null;
  const filename = candidate.trim();

  const out: DemoDeepLink = {
    filename,
    assetUrl: `/assets/pball/demos/${encodeURIComponent(filename)}`,
  };

  const rawTime = params.get('t');
  if (rawTime !== null && rawTime.trim() !== '') {
    const parsedTime = Number(rawTime);
    if (Number.isFinite(parsedTime) && parsedTime >= 0) {
      out.timeSec = parsedTime;
    }
  }

  const cam = parseDeepLinkCamera(params.get('cam'));
  if (cam !== undefined) {
    out.cam = cam;
  }

  const rawPov = params.get('pov');
  if (rawPov !== null) {
    const cleanedPov = rawPov.replace(/[\0-\x1f]/g, '').trim().slice(0, 48);
    if (cleanedPov.length > 0) {
      out.pov = cleanedPov;
    }
  }

  return out;
}

/**
 * Builds a clean shareable `?demo=<filename>` URL with optional `&t=<roundedSec>` (> 0), `&cam=<first|third|free>`, and `&pov=<name>`.
 * Returns `null` if `filename` fails `isSafeDemoFilename`.
 */
export function buildDemoShareUrl(
  originOrBaseUrl: string,
  filename: string,
  timeSec?: number,
  cam?: ReplayCameraMode | ReplayPovMode,
  pov?: string,
): string | null {
  if (!isSafeDemoFilename(filename)) return null;
  const cleanName = filename.trim();
  const parts: string[] = [`demo=${encodeURIComponent(cleanName)}`];

  if (timeSec !== undefined && Number.isFinite(timeSec) && timeSec > 0) {
    const rounded = Math.round(timeSec);
    if (rounded > 0) {
      parts.push(`t=${rounded}`);
    }
  }
  if (cam !== undefined) {
    parts.push(`cam=${toReplayCameraMode(cam)}`);
  }
  if (typeof pov === 'string') {
    const cleanPov = pov.replace(/[\0-\x1f]/g, '').trim().slice(0, 48);
    if (cleanPov.length > 0) {
      parts.push(`pov=${encodeURIComponent(cleanPov)}`);
    }
  }

  const base = (originOrBaseUrl || '').split('?')[0].split('#')[0].trim();
  let prefix = '/';
  if (base) {
    if (/^https?:\/\//i.test(base)) {
      try {
        const u = new URL(base);
        const p = u.pathname || '/';
        prefix = `${u.origin}${p}`;
      } catch {
        prefix = base.endsWith('/') ? base : `${base}/`;
      }
    } else {
      prefix = base;
    }
  }
  return `${prefix}?${parts.join('&')}`;
}

function extractFilenameFromUrl(url: string): string | undefined {
  try {
    const clean = url.split('?')[0].split('#')[0];
    const seg = clean.substring(clean.lastIndexOf('/') + 1);
    return seg ? decodeURIComponent(seg) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Fetches the server's read-only demo catalog (`GET /api/demos`) matching Team 2's locked contract.
 */
export async function fetchServerDemos(
  baseUrl = '',
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<ServerDemoCatalogResponse> {
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch API is unavailable in this environment.');
  }
  const root = baseUrl ? baseUrl.replace(/\/+$/, '') : '';
  const res = await fetchImpl(`${root}/api/demos`, {
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch /api/demos (HTTP ${res.status}).`);
  }
  const raw = (await res.json()) as Partial<ServerDemoCatalogResponse> | null;
  const rawList = Array.isArray(raw?.demos) ? raw.demos : [];
  const demos: ServerDemoEntry[] = [];
  for (let i = 0; i < rawList.length; i++) {
    const entry = rawList[i];
    if (!entry || typeof entry.url !== 'string' || typeof entry.filename !== 'string') continue;
    const format: 'dm2' | 'dp3demo' =
      entry.format === 'dp3demo' || entry.filename.toLowerCase().endsWith('.dp3demo')
        ? 'dp3demo'
        : 'dm2';
    demos.push({
      id: typeof entry.id === 'string' && entry.id ? entry.id : entry.filename,
      filename: entry.filename,
      name:
        typeof entry.name === 'string' && entry.name
          ? entry.name
          : entry.filename.replace(/\.(?:dm2|dp3demo)$/i, ''),
      mapName: typeof entry.mapName === 'string' && entry.mapName ? entry.mapName : undefined,
      mode: typeof entry.mode === 'string' && entry.mode ? entry.mode : undefined,
      sizeBytes: typeof entry.sizeBytes === 'number' && Number.isFinite(entry.sizeBytes) ? entry.sizeBytes : 0,
      modifiedIso: typeof entry.modifiedIso === 'string' ? entry.modifiedIso : '',
      format,
      url: entry.url,
    });
  }
  return {
    demos,
    pballMounted: Boolean(raw?.pballMounted),
  };
}

/**
 * Downloads raw `.dp3demo` or classic `.dm2` bytes from a server URL.
 */
export async function fetchDemoBytes(
  url: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<Uint8Array> {
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch API is unavailable in this environment.');
  }
  const res = await fetchImpl(url);
  if (!res.ok) {
    throw new Error(`Failed to fetch demo "${url}" (HTTP ${res.status}).`);
  }
  const buf = await res.arrayBuffer();
  if (buf.byteLength === 0) {
    throw new Error(`Demo "${url}" returned 0 bytes.`);
  }
  return new Uint8Array(buf);
}

/**
 * Convenience helper to fetch and launch any `.dp3demo` or `.dm2` URL directly inside a `DemoStudioHandle`.
 */
export async function loadDemoFromUrl(
  studio: DemoStudioHandle,
  url: string,
  opts?: LoadDemoOptions,
): Promise<DemoHeader> {
  return studio.loadDemoUrl(url, opts);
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
    onCopyLink: () => {
      const origin = typeof window !== 'undefined' && window.location ? `${window.location.origin}${window.location.pathname}` : '/';
      const shareUrl = handle.getShareUrl(origin);
      if (!shareUrl) return;
      if (bridge.onCopyShareLink) {
        bridge.onCopyShareLink(shareUrl);
        bridge.onToast?.('Link Copied!');
        return;
      }
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        void navigator.clipboard.writeText(shareUrl).then(
          () => bridge.onToast?.('Link Copied!'),
          () => bridge.onToast?.(shareUrl),
        );
      } else {
        bridge.onToast?.(shareUrl);
      }
    },
    onLoadBytes: (bytes, filename) => {
      try {
        handle.loadDemo(bytes, { filename });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Invalid demo file';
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
      const header = player.load(bytesOrDemo, { filename: opts.filename });
      loadedBytes = bytesOrDemo instanceof Uint8Array ? bytesOrDemo : null;

      if (opts.autoPlay ?? autoPlayOnLoad) {
        player.play();
      } else {
        player.pause();
      }

      bridge.onReplayStart?.(header);

      const initialMs = opts.skipWarmup ? resolveDefaultDemoStartMs(header) : 0;
      const initialSnap = player.seekTime(initialMs);
      if (initialSnap) {
        const st = player.getState();
        bridge.onReplayFrame?.(initialSnap, st.povPlayerId, st.povMode);
      }

      if (opts.showUi !== false && typeof document !== 'undefined') {
        ui.show();
      }

      return header;
    },

    async loadDemoUrl(url: string, opts: LoadDemoOptions = {}): Promise<DemoHeader> {
      if (disposed) {
        throw new Error('DemoStudio has been disposed.');
      }
      const bytes = await fetchDemoBytes(url);
      const filename = opts.filename ?? extractFilenameFromUrl(url);
      return handle.loadDemo(bytes, { ...opts, filename });
    },

    async loadDemoFile(file: File | Blob, opts: LoadDemoOptions = {}): Promise<DemoHeader> {
      if (disposed) {
        throw new Error('DemoStudio has been disposed.');
      }
      const buf = await file.arrayBuffer();
      const rawName = 'name' in file && typeof file.name === 'string' ? file.name : undefined;
      const filename = opts.filename ?? rawName;
      return handle.loadDemo(new Uint8Array(buf), { ...opts, filename });
    },

    async loadDeepLink(link: DemoDeepLink, opts: LoadDemoOptions = {}): Promise<DemoHeader> {
      if (disposed) {
        throw new Error('DemoStudio has been disposed.');
      }
      if (!isSafeDemoFilename(link.filename)) {
        throw new Error(`Refusing unsafe demo deep-link filename: "${link.filename}".`);
      }
      const header = await handle.loadDemoUrl(link.assetUrl, {
        ...opts,
        filename: link.filename,
        skipWarmup: false,
      });
      const targetMs =
        link.timeSec !== undefined && Number.isFinite(link.timeSec)
          ? Math.max(0, Math.min(header.durationMs, link.timeSec * 1000))
          : resolveDefaultDemoStartMs(header);
      if (targetMs > 0) {
        player.seekTime(targetMs);
      }
      if (link.pov) {
        const matchedPovId = resolveDemoPovPlayerId(header, link.pov);
        if (matchedPovId) {
          player.setPovPlayer(matchedPovId);
        }
      }
      if (link.cam) {
        player.setCameraMode(link.cam);
      }
      emitCurrentFrame();
      if (ui.isVisible()) {
        ui.syncFromPlayer();
      }
      return header;
    },

    getShareUrl(originOrBaseUrl?: string): string | null {
      const demo = player.getDemo();
      const filename = demo?.header.sourceFilename;
      if (!demo || !filename || !isSafeDemoFilename(filename)) return null;
      const st = player.getState();
      const base =
        originOrBaseUrl ??
        (typeof window !== 'undefined' && window.location
          ? `${window.location.origin}${window.location.pathname}`
          : '/');

      let povHandle: string | undefined;
      if (st.cameraMode !== 'free') {
        const rosterEntry = st.povPlayerId
          ? demo.header.roster?.find((r) => r.id === st.povPlayerId)
          : undefined;
        const rawPovName =
          rosterEntry?.name ||
          st.povPlayerName ||
          player.getActivePovPlayer()?.name;
        povHandle = formatShareablePovHandle(rawPovName);
      }

      return buildDemoShareUrl(base, filename, st.currentTimeMs / 1000, st.cameraMode, povHandle);
    },

    setCameraMode(mode: ReplayPovMode | ReplayCameraMode): ReplayPovMode {
      const next = player.setCameraMode(mode);
      emitCurrentFrame();
      if (ui.isVisible()) {
        ui.syncFromPlayer();
      }
      return next;
    },

    cycleCameraMode(): ReplayPovMode {
      const next = player.cyclePovMode();
      emitCurrentFrame();
      if (ui.isVisible()) {
        ui.syncFromPlayer();
      }
      return next;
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
      let payload = bytes ?? (loadedBytes && isDp3DemoBuffer(loadedBytes) ? loadedBytes : null);
      const demo = player.getDemo();
      if (!payload && demo) {
        payload = encodeDemoContainer(demo.header, demo.frames);
        if (!loadedBytes) loadedBytes = payload;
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
