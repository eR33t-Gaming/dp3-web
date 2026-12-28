export const DEFAULT_CLIP_FPS = 60;
export const DEFAULT_CLIP_BITRATE_BPS = 3_200_000; // ~3.2 Mbps -> 0.40 MB/s
export const DEFAULT_CLIP_MAX_SEC = 16; // 16s @ 3.2 Mbps ~= 6.4 MB (<7 MB Discord free tier!)
export const DISCORD_TARGET_MAX_BYTES = 7 * 1024 * 1024;

export interface CaptureStudioOptions {
  /** Highlight WebM capture framerate (default 60). */
  clipFps?: number;
  /** Video bitrate in bits/sec (default 3_200_000 for <7 MB 16s Discord clips). */
  videoBitsPerSecond?: number;
  /** Max clip length in seconds before auto-stopping (default 16s). */
  maxClipDurationSec?: number;
}

const CAPTURE_STUDIO_STYLE_ID = 'dp3-capture-studio-styles';

const CAPTURE_STUDIO_CSS = `
body.hud-clean-mode #hud,
body.hud-clean-mode #visor-canvas,
body.hud-clean-mode #scoreboard {
  opacity: 0 !important;
  visibility: hidden !important;
  pointer-events: none !important;
}

.dp3-capture-shutter {
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: 60;
  background: rgba(255, 255, 255, 0.85);
  opacity: 0;
  transition: opacity 130ms ease-out;
}

.dp3-capture-shutter.active {
  transition: none;
  opacity: 0.42;
}

.dp3-capture-toast {
  position: fixed;
  bottom: 50px;
  left: 50%;
  transform: translate3d(-50%, 8px, 0);
  z-index: 65;
  pointer-events: none;
  padding: 7px 14px;
  border-radius: 999px;
  background: rgba(9, 13, 20, 0.92);
  border: 1px solid rgba(57, 211, 83, 0.65);
  box-shadow: 0 6px 24px rgba(0, 0, 0, 0.5);
  font-family: var(--font-mono, 'JetBrains Mono', ui-monospace, monospace);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.08em;
  color: #e6ffec;
  opacity: 0;
  transition: opacity 160ms ease, transform 160ms ease;
}

.dp3-capture-toast.visible {
  opacity: 1;
  transform: translate3d(-50%, 0, 0);
}

.dp3-rec-pill {
  position: fixed;
  top: 14px;
  right: 16px;
  z-index: 64;
  pointer-events: none;
  display: none;
  align-items: center;
  gap: 7px;
  padding: 5px 11px;
  border-radius: 999px;
  background: rgba(14, 10, 14, 0.9);
  border: 1px solid rgba(255, 79, 94, 0.78);
  box-shadow: 0 4px 18px rgba(255, 79, 94, 0.28);
  font-family: var(--font-mono, 'JetBrains Mono', ui-monospace, monospace);
  font-size: 11px;
  font-weight: 800;
  font-variant-numeric: tabular-nums;
  letter-spacing: 0.08em;
  color: #ffe4e8;
}

.dp3-rec-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #ff4f5e;
  box-shadow: 0 0 8px #ff4f5e;
  animation: dp3-rec-pulse 1s ease-in-out infinite;
}

@keyframes dp3-rec-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.25; }
}
`;

function ensureCaptureStudioStyles(): void {
  if (typeof document === 'undefined' || !document.head) return;
  if (document.getElementById(CAPTURE_STUDIO_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = CAPTURE_STUDIO_STYLE_ID;
  style.textContent = CAPTURE_STUDIO_CSS;
  document.head.appendChild(style);
}

/**
 * Pure helper estimating encoded WebM byte size for Discord free-tier size budget checks.
 */
export function estimateWebmSizeBytes(
  durationSec: number,
  videoBitsPerSecond: number = DEFAULT_CLIP_BITRATE_BPS,
): number {
  const safeSec = Math.max(0, durationSec);
  const safeBps = Math.max(0, videoBitsPerSecond);
  // Add ~3% container overhead for WebM/EBML cues & headers
  return Math.ceil((safeSec * safeBps) / 8 * 1.03);
}

/**
 * Picks the best supported WebM MediaRecorder MIME type (`vp9` -> `vp8` -> `video/webm`).
 */
export function selectBestWebmMimeType(
  isTypeSupported?: (mime: string) => boolean,
): string {
  const probe =
    isTypeSupported ??
    (typeof MediaRecorder !== 'undefined' && typeof MediaRecorder.isTypeSupported === 'function'
      ? (m: string) => MediaRecorder.isTypeSupported(m)
      : null);

  if (!probe) return 'video/webm';
  const candidates = [
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8',
    'video/webm',
  ];
  for (let i = 0; i < candidates.length; i++) {
    try {
      if (probe(candidates[i])) return candidates[i];
    } catch {
      // Continue fallback chain
    }
  }
  return 'video/webm';
}

function sanitizeFileSlug(raw: string): string {
  const clean = raw.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return clean || 'arena';
}

function formatTimestampCompact(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

function formatRecClock(sec: number): string {
  const total = Math.max(0, Math.floor(sec));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return;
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
}

function dataUrlToBlob(dataUrl: string): Blob | null {
  const comma = dataUrl.indexOf(',');
  if (comma < 0) return null;
  const meta = dataUrl.slice(0, comma);
  const mimeMatch = meta.match(/data:([^;]+)/);
  const mime = mimeMatch ? mimeMatch[1] : 'image/png';
  const bstr = atob(dataUrl.slice(comma + 1));
  const bytes = new Uint8Array(bstr.length);
  for (let i = 0; i < bstr.length; i++) {
    bytes[i] = bstr.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime });
}

/**
 * 1-Click Viral Discord Capture Studio for DP3-Web.
 *
 * - `[F10]` Clean HUD-Free Mode: toggles `body.hud-clean-mode` with a subtle 1.5s toast.
 * - `[F9]` Same-rAF WebGPU PNG Snapshot: call `captureIfArmed(canvas, mapName)` synchronously
 *   immediately after `engine.render()` inside the same rAF callback so the WebGPU swapchain
 *   drawing buffer is captured cleanly before presentation! Copies PNG directly to clipboard
 *   (`Ctrl+V` into Discord!) with automatic `.png` download fallback.
 * - `[F8]` Opt-In 60fps WebM Highlight Recorder (`<7 MB` Discord-sized): 0ms overhead until
 *   pressed; records up to 16s at 3.2 Mbps (`vp9` -> `vp8` fallback) with an unobtrusive
 *   top-right `● REC 0:04` pill and auto-downloads `dp3-highlight-<map>-<ts>.webm`.
 */
export class CaptureStudio {
  private readonly clipFps: number;
  private readonly videoBitsPerSecond: number;
  private readonly maxClipDurationSec: number;

  private cleanHudMode = false;
  private snapshotArmed = false;
  private armedMapName = 'arena';

  // Opt-in MediaRecorder state (strictly null/idle until [F8] is pressed)
  private recorder: MediaRecorder | null = null;
  private mediaStream: MediaStream | null = null;
  private recordedChunks: Blob[] = [];
  private recMimeType = 'video/webm';
  private recMapName = 'arena';
  private recStartedMs = 0;
  private recTickTimer: ReturnType<typeof setInterval> | null = null;
  private recStopTimer: ReturnType<typeof setTimeout> | null = null;
  private lastRecDisplayedSec = -1;

  // Lightweight self-managed overlay elements (mounted lazily on first UI action or mount())
  private shutterEl: HTMLElement | null = null;
  private toastEl: HTMLElement | null = null;
  private recPillEl: HTMLElement | null = null;
  private recTimeEl: HTMLElement | null = null;
  private toastHideTimer: ReturnType<typeof setTimeout> | null = null;
  private shutterTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: CaptureStudioOptions = {}) {
    this.clipFps = options.clipFps ?? DEFAULT_CLIP_FPS;
    this.videoBitsPerSecond = options.videoBitsPerSecond ?? DEFAULT_CLIP_BITRATE_BPS;
    this.maxClipDurationSec = options.maxClipDurationSec ?? DEFAULT_CLIP_MAX_SEC;
  }

  isCleanHudMode(): boolean {
    return this.cleanHudMode;
  }

  isSnapshotArmed(): boolean {
    return this.snapshotArmed;
  }

  isRecording(): boolean {
    return this.recorder !== null && this.recorder.state === 'recording';
  }

  mount(parent: HTMLElement = document.body): void {
    if (typeof document === 'undefined' || !parent) return;
    ensureCaptureStudioStyles();
    if (this.toastEl && this.toastEl.isConnected) return;

    const shutter = document.createElement('div');
    shutter.className = 'dp3-capture-shutter';
    shutter.setAttribute('aria-hidden', 'true');
    parent.appendChild(shutter);

    const toast = document.createElement('div');
    toast.className = 'dp3-capture-toast';
    toast.setAttribute('role', 'status');
    toast.setAttribute('aria-live', 'polite');
    parent.appendChild(toast);

    const recPill = document.createElement('div');
    recPill.className = 'dp3-rec-pill';
    recPill.setAttribute('aria-hidden', 'true');
    const dot = document.createElement('span');
    dot.className = 'dp3-rec-dot';
    const timeText = document.createElement('span');
    timeText.textContent = 'REC 0:00';
    recPill.appendChild(dot);
    recPill.appendChild(timeText);
    parent.appendChild(recPill);

    this.shutterEl = shutter;
    this.toastEl = toast;
    this.recPillEl = recPill;
    this.recTimeEl = timeText;
  }

  dispose(): void {
    this.stopRecording();
    if (typeof document !== 'undefined' && document.body) {
      document.body.classList.remove('hud-clean-mode');
    }
    this.cleanHudMode = false;
    if (this.toastHideTimer !== null) {
      globalThis.clearTimeout(this.toastHideTimer);
      this.toastHideTimer = null;
    }
    if (this.shutterTimer !== null) {
      globalThis.clearTimeout(this.shutterTimer);
      this.shutterTimer = null;
    }
    this.shutterEl?.remove();
    this.toastEl?.remove();
    this.recPillEl?.remove();
    this.shutterEl = null;
    this.toastEl = null;
    this.recPillEl = null;
    this.recTimeEl = null;
  }

  private ensureMounted(): void {
    if (typeof document !== 'undefined' && document.body && !this.toastEl) {
      this.mount(document.body);
    }
  }

  private showToast(message: string, durationMs = 1500): void {
    if (typeof document === 'undefined') return;
    this.ensureMounted();
    if (!this.toastEl) return;
    this.toastEl.textContent = message;
    this.toastEl.classList.add('visible');
    if (this.toastHideTimer !== null) globalThis.clearTimeout(this.toastHideTimer);
    this.toastHideTimer = globalThis.setTimeout(() => {
      this.toastEl?.classList.remove('visible');
      this.toastHideTimer = null;
    }, durationMs);
  }

  private triggerShutterFlash(): void {
    if (typeof document === 'undefined') return;
    this.ensureMounted();
    if (!this.shutterEl) return;
    this.shutterEl.classList.add('active');
    // Force transition fade out on next paint
    if (this.shutterTimer !== null) globalThis.clearTimeout(this.shutterTimer);
    this.shutterTimer = globalThis.setTimeout(() => {
      this.shutterEl?.classList.remove('active');
      this.shutterTimer = null;
    }, 32);
  }

  /**
   * `[F10]` Toggles `.hud-clean-mode` on `document.body` (hiding HUD/perf overlays while keeping playability).
   */
  toggleCleanHudMode(force?: boolean): boolean {
    const next = typeof force === 'boolean' ? force : !this.cleanHudMode;
    this.cleanHudMode = next;
    if (typeof document !== 'undefined' && document.body) {
      ensureCaptureStudioStyles();
      document.body.classList.toggle('hud-clean-mode', next);
    }
    this.showToast(next ? 'CLEAN HUD MODE ON · [F10] RESTORE' : 'HUD RESTORED', 1500);
    return this.cleanHudMode;
  }

  /**
   * `[F9]` Arms a same-rAF WebGPU PNG snapshot to execute immediately after `engine.render()`.
   */
  armSnapshot(mapName = 'arena'): void {
    this.snapshotArmed = true;
    this.armedMapName = mapName;
  }

  /**
   * Hot-path hook: call synchronously right after `engine.render()` inside the same rAF callback!
   * Zero overhead when unarmed (single boolean branch).
   */
  captureIfArmed(canvas: HTMLCanvasElement, mapName?: string): boolean {
    if (!this.snapshotArmed) return false;
    this.snapshotArmed = false;

    const slug = sanitizeFileSlug(mapName ?? this.armedMapName);
    this.triggerShutterFlash();

    const handlePngBlob = (blob: Blob | null) => {
      if (!blob) {
        this.showToast('SNAPSHOT FAILED — CANVAS EMPTY', 1800);
        return;
      }
      void this.copyOrDownloadPng(blob, slug);
    };

    try {
      if (typeof canvas.toBlob === 'function') {
        canvas.toBlob((blob) => {
          if (blob) {
            handlePngBlob(blob);
          } else {
            try {
              handlePngBlob(dataUrlToBlob(canvas.toDataURL('image/png')));
            } catch {
              handlePngBlob(null);
            }
          }
        }, 'image/png');
        return true;
      }
      handlePngBlob(dataUrlToBlob(canvas.toDataURL('image/png')));
      return true;
    } catch {
      this.showToast('SNAPSHOT BLOCKED BY BROWSER', 1800);
      return false;
    }
  }

  private async copyOrDownloadPng(blob: Blob, mapSlug: string): Promise<void> {
    let copied = false;
    try {
      if (
        typeof navigator !== 'undefined' &&
        navigator.clipboard &&
        typeof navigator.clipboard.write === 'function' &&
        typeof ClipboardItem !== 'undefined'
      ) {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        copied = true;
      }
    } catch {
      copied = false;
    }

    if (copied) {
      this.showToast('PNG COPIED — CTRL+V INTO DISCORD!', 2200);
    } else {
      const filename = `dp3-shot-${mapSlug}-${formatTimestampCompact()}.png`;
      triggerBlobDownload(blob, filename);
      this.showToast('PNG SAVED — DRAG INTO DISCORD!', 2200);
    }
  }

  /**
   * `[F8]` Opt-in toggle for 60fps <7 MB Discord-sized WebM highlight recording.
   */
  toggleRecording(canvas: HTMLCanvasElement, mapName = 'arena'): boolean {
    if (this.isRecording()) {
      this.stopRecording();
      return false;
    }
    return this.startRecording(canvas, mapName);
  }

  startRecording(canvas: HTMLCanvasElement, mapName = 'arena'): boolean {
    if (this.isRecording()) return true;
    if (
      typeof MediaRecorder === 'undefined' ||
      typeof canvas.captureStream !== 'function'
    ) {
      this.showToast('WEBM RECORDER UNSUPPORTED IN THIS BROWSER', 2200);
      return false;
    }

    try {
      const stream = canvas.captureStream(this.clipFps);
      const mimeType = selectBestWebmMimeType();
      const rec = new MediaRecorder(stream, {
        mimeType,
        videoBitsPerSecond: this.videoBitsPerSecond,
      });

      this.mediaStream = stream;
      this.recorder = rec;
      this.recMimeType = mimeType;
      this.recMapName = sanitizeFileSlug(mapName);
      this.recordedChunks = [];
      this.recStartedMs = performance.now();
      this.lastRecDisplayedSec = 0;

      rec.ondataavailable = (ev: BlobEvent) => {
        if (ev.data && ev.data.size > 0) {
          this.recordedChunks.push(ev.data);
        }
      };

      rec.onstop = () => {
        const chunks = this.recordedChunks;
        this.recordedChunks = [];
        this.cleanupRecordingHandles();
        if (chunks.length === 0) return;
        const blob = new Blob(chunks, { type: this.recMimeType });
        const filename = `dp3-highlight-${this.recMapName}-${formatTimestampCompact()}.webm`;
        triggerBlobDownload(blob, filename);
        const mb = (blob.size / (1024 * 1024)).toFixed(1);
        this.showToast(`CLIP SAVED (${mb} MB) — DROP INTO DISCORD!`, 2600);
      };

      rec.onerror = () => {
        this.cleanupRecordingHandles();
        this.showToast('RECORDING STOPPED (CODEC ERROR)', 2000);
      };

      rec.start(250);
      this.ensureMounted();
      if (this.recPillEl && this.recTimeEl) {
        this.recTimeEl.textContent = 'REC 0:00';
        this.recPillEl.style.display = 'inline-flex';
      }

      // 1Hz clock tick (0 per-frame overhead!)
      this.recTickTimer = globalThis.setInterval(() => {
        if (!this.isRecording()) return;
        const sec = Math.floor((performance.now() - this.recStartedMs) / 1000);
        if (sec !== this.lastRecDisplayedSec && this.recTimeEl) {
          this.lastRecDisplayedSec = sec;
          this.recTimeEl.textContent = `REC ${formatRecClock(sec)}`;
        }
      }, 250);

      this.recStopTimer = globalThis.setTimeout(() => {
        this.stopRecording();
      }, this.maxClipDurationSec * 1000);

      this.showToast(`REC STARTED (MAX ${this.maxClipDurationSec}s · <7 MB WEBM)`, 1500);
      return true;
    } catch {
      this.cleanupRecordingHandles();
      this.showToast('UNABLE TO START WEBM RECORDING', 2000);
      return false;
    }
  }

  stopRecording(): void {
    const rec = this.recorder;
    if (rec && rec.state !== 'inactive') {
      try {
        rec.stop();
      } catch {
        this.cleanupRecordingHandles();
      }
    } else {
      this.cleanupRecordingHandles();
    }
  }

  private cleanupRecordingHandles(): void {
    if (this.recTickTimer !== null) {
      globalThis.clearInterval(this.recTickTimer);
      this.recTickTimer = null;
    }
    if (this.recStopTimer !== null) {
      globalThis.clearTimeout(this.recStopTimer);
      this.recStopTimer = null;
    }
    if (this.mediaStream) {
      const tracks = this.mediaStream.getTracks();
      for (let i = 0; i < tracks.length; i++) {
        tracks[i].stop();
      }
      this.mediaStream = null;
    }
    this.recorder = null;
    this.lastRecDisplayedSec = -1;
    if (this.recPillEl) {
      this.recPillEl.style.display = 'none';
    }
  }

  /**
   * Drop-in keyboard handler for `[F8]` / `[F9]` / `[F10]`.
   * Returns `true` when the key was handled by CaptureStudio.
   */
  handleKeyDown(e: KeyboardEvent, canvas: HTMLCanvasElement, mapName = 'arena'): boolean {
    if (e.code === 'F10') {
      e.preventDefault();
      if (!e.repeat) this.toggleCleanHudMode();
      return true;
    }
    if (e.code === 'F9') {
      e.preventDefault();
      if (!e.repeat) this.armSnapshot(mapName);
      return true;
    }
    if (e.code === 'F8') {
      e.preventDefault();
      if (!e.repeat) this.toggleRecording(canvas, mapName);
      return true;
    }
    return false;
  }
}
