/**
 * DP3: Repainted — Understated Mid-Match Reconnect Status Pill (`reconnectBanner.ts`).
 *
 * - 100% XSS-safe DOM (`document.createElement` + `textContent` ONLY; zero HTML string sinks).
 * - Zero GPU blur filters, strictly zero DOM writes when hidden or unchanged at 60–360 Hz.
 * - Clean eR33t Gaming Title Case (`·` separator, zero shouting all-caps):
 *   - Reconnecting: `Connection Lost · Reconnecting (2/5)...` + amber pulsing dot + optional `Leave Match`
 *   - Reconnected (1.6s auto-fade): `Reconnected · Back in Match` + signal green dot
 *   - Exhausted: `Connection Lost · Return to Lobby` + 1-click button
 */

export const RECONNECT_BANNER_ROOT_ID = 'dp3-reconnect-banner';
export const RECONNECT_BANNER_STYLE_ID = 'dp3-reconnect-banner-styles';

export const RECONNECTED_FLASH_DURATION_MS = 1600;
export const RECONNECTED_FADE_MS = 320;

export type ReconnectBannerPhase = 'hidden' | 'reconnecting' | 'reconnected' | 'exhausted';

export interface ReconnectBannerOptions {
  /** Optional custom Document for headless Node testing. */
  document?: Document | null;
  /** Optional monotonic clock in ms (defaults to `performance.now()` / `Date.now()`). */
  now?: () => number;
  /** Auto-hide duration in ms for the `Reconnected · Back in Match` confirmation flash (default `1600`). */
  reconnectedDurationMs?: number;
  /** Invoked when user clicks `Leave Match` during active reconnect attempts. */
  onLeaveMatch?: () => void;
  /** Invoked when user clicks `Return to Lobby` after reconnect attempts are exhausted. */
  onReturnToLobby?: () => void;
}

const RECONNECT_BANNER_CSS = `
#${RECONNECT_BANNER_ROOT_ID} {
  position: fixed;
  top: max(60px, calc(env(safe-area-inset-top, 0px) + 56px));
  left: 50%;
  transform: translateX(-50%);
  z-index: 44;
  max-width: calc(100vw - 24px);
  display: inline-flex;
  align-items: center;
  gap: 9px;
  padding: 7px 14px;
  border-radius: 999px;
  background: rgba(9, 14, 22, 0.94);
  border: 1px solid rgba(245, 158, 11, 0.56);
  box-shadow: 0 8px 26px rgba(0, 0, 0, 0.52);
  color: #f1f5f9;
  font-family: var(--font-mono, ui-monospace, 'JetBrains Mono', monospace);
  font-size: 11.5px;
  font-weight: 700;
  letter-spacing: 0.02em;
  pointer-events: auto;
  opacity: 1;
  transition: opacity 260ms ease, border-color 180ms ease;
}
#${RECONNECT_BANNER_ROOT_ID}.dp3-rb-hidden {
  display: none;
  pointer-events: none;
}
#${RECONNECT_BANNER_ROOT_ID}.dp3-rb-fading {
  opacity: 0;
}
#${RECONNECT_BANNER_ROOT_ID}[data-phase='reconnecting'] {
  border-color: rgba(245, 158, 11, 0.62);
}
#${RECONNECT_BANNER_ROOT_ID}[data-phase='reconnected'] {
  border-color: rgba(57, 211, 83, 0.72);
  color: #d6ffe0;
  pointer-events: none;
}
#${RECONNECT_BANNER_ROOT_ID}[data-phase='exhausted'] {
  border-color: rgba(255, 79, 94, 0.68);
  color: #ffe4e6;
}
#${RECONNECT_BANNER_ROOT_ID} .dp3-rb-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex: 0 0 auto;
  background: #f59e0b;
}
#${RECONNECT_BANNER_ROOT_ID}[data-phase='reconnecting'] .dp3-rb-dot {
  background: #f59e0b;
  box-shadow: 0 0 8px rgba(245, 158, 11, 0.75);
  animation: dp3-rb-pulse 1.1s ease-in-out infinite;
}
#${RECONNECT_BANNER_ROOT_ID}[data-phase='reconnected'] .dp3-rb-dot {
  background: #39d353;
  box-shadow: 0 0 10px rgba(57, 211, 83, 0.85);
}
#${RECONNECT_BANNER_ROOT_ID}[data-phase='exhausted'] .dp3-rb-dot {
  background: #ff4f5e;
  box-shadow: 0 0 8px rgba(255, 79, 94, 0.75);
}
#${RECONNECT_BANNER_ROOT_ID} .dp3-rb-text {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
#${RECONNECT_BANNER_ROOT_ID} .dp3-rb-action {
  cursor: pointer;
  flex: 0 0 auto;
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.22);
  background: rgba(255, 255, 255, 0.08);
  color: #f8fafc;
  font-family: inherit;
  font-size: 11px;
  font-weight: 700;
  white-space: nowrap;
  transition: border-color 120ms ease, background 120ms ease;
}
#${RECONNECT_BANNER_ROOT_ID} .dp3-rb-action:hover {
  border-color: rgba(57, 211, 83, 0.7);
  background: rgba(57, 211, 83, 0.16);
}
#${RECONNECT_BANNER_ROOT_ID} .dp3-rb-action.dp3-rb-hidden {
  display: none;
}
body.hud-clean-mode #${RECONNECT_BANNER_ROOT_ID}[data-phase='reconnected'] {
  display: none !important;
}
@keyframes dp3-rb-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.42; transform: scale(0.84); }
}
`;

function defaultNowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

export function formatReconnectingMessage(attempt: number, maxAttempts: number): string {
  const safeMax = Math.max(1, Math.round(Number.isFinite(maxAttempts) ? maxAttempts : 5));
  const safeAttempt = Math.max(1, Math.min(safeMax, Math.round(Number.isFinite(attempt) ? attempt : 1)));
  return `Connection Lost · Reconnecting (${safeAttempt}/${safeMax})...`;
}

/**
 * Headless-testable, zero-idle-DOM-write HUD pill for seamless mid-match WebSocket recovery.
 */
export class ReconnectBannerController {
  private readonly doc: Document | null;
  private readonly clockNow: () => number;
  private readonly reconnectedDurationMs: number;
  private readonly onLeaveMatch?: () => void;
  private readonly onReturnToLobby?: () => void;

  private rootEl: HTMLElement | null = null;
  private textEl: HTMLElement | null = null;
  private actionBtnEl: HTMLButtonElement | null = null;
  private unbindAction: (() => void) | null = null;

  private phase: ReconnectBannerPhase = 'hidden';
  private message = '';
  private actionLabel = '';
  private actionKind: 'none' | 'leave' | 'lobby' = 'none';
  private fading = false;
  private reconnectedExpiresAtMs = 0;

  private lastRenderedDigest = 'hidden|||0';
  private domWriteCount = 0;
  private disposed = false;

  constructor(options: ReconnectBannerOptions = {}) {
    this.doc =
      options.document !== undefined
        ? options.document
        : typeof document !== 'undefined'
          ? document
          : null;
    this.clockNow = options.now ?? defaultNowMs;
    this.reconnectedDurationMs =
      typeof options.reconnectedDurationMs === 'number' &&
      Number.isFinite(options.reconnectedDurationMs) &&
      options.reconnectedDurationMs >= 200
        ? Math.round(options.reconnectedDurationMs)
        : RECONNECTED_FLASH_DURATION_MS;
    this.onLeaveMatch = options.onLeaveMatch;
    this.onReturnToLobby = options.onReturnToLobby;
  }

  mount(container?: HTMLElement | null): boolean {
    if (this.disposed) return false;
    const doc = this.doc;
    const host = container ?? doc?.body ?? null;
    if (!doc || !host) return false;

    this.unmountDomOnly();
    this.ensureStyles(doc);

    const root = doc.createElement('div');
    root.id = RECONNECT_BANNER_ROOT_ID;
    root.className = 'dp3-rb-hidden';
    root.setAttribute('role', 'status');
    root.setAttribute('aria-live', 'polite');
    root.dataset.phase = 'hidden';

    const dot = doc.createElement('span');
    dot.className = 'dp3-rb-dot';
    dot.setAttribute('aria-hidden', 'true');

    const text = doc.createElement('span');
    text.className = 'dp3-rb-text';

    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.id = 'dp3-reconnect-action-btn';
    btn.className = 'dp3-rb-action dp3-rb-hidden';

    const onActionClick = () => {
      if (this.actionKind === 'leave') {
        this.onLeaveMatch?.();
      } else if (this.actionKind === 'lobby') {
        this.onReturnToLobby?.();
      }
    };
    btn.addEventListener('click', onActionClick);
    this.unbindAction = () => btn.removeEventListener('click', onActionClick);

    root.appendChild(dot);
    root.appendChild(text);
    root.appendChild(btn);
    host.appendChild(root);

    this.rootEl = root;
    this.textEl = text;
    this.actionBtnEl = btn;
    this.lastRenderedDigest = 'hidden|||0';
    if (this.phase !== 'hidden') {
      this.flushDom();
    }
    return true;
  }

  showReconnecting(attempt: number, maxAttempts: number, allowLeave = true): boolean {
    if (this.disposed) return false;
    this.phase = 'reconnecting';
    this.message = formatReconnectingMessage(attempt, maxAttempts);
    this.fading = false;
    this.reconnectedExpiresAtMs = 0;
    const showLeave = allowLeave && Boolean(this.onLeaveMatch);
    this.actionKind = showLeave ? 'leave' : 'none';
    this.actionLabel = showLeave ? 'Leave Match' : '';
    return this.flushDom();
  }

  showReconnected(nowMs?: number): boolean {
    if (this.disposed) return false;
    const now = nowMs !== undefined && Number.isFinite(nowMs) ? nowMs : this.clockNow();
    this.phase = 'reconnected';
    this.message = 'Reconnected · Back in Match';
    this.fading = false;
    this.actionKind = 'none';
    this.actionLabel = '';
    this.reconnectedExpiresAtMs = now + this.reconnectedDurationMs;
    return this.flushDom();
  }

  showExhausted(): boolean {
    if (this.disposed) return false;
    this.phase = 'exhausted';
    this.message = 'Connection Lost · Return to Lobby';
    this.fading = false;
    this.reconnectedExpiresAtMs = 0;
    this.actionKind = 'lobby';
    this.actionLabel = 'Return to Lobby';
    return this.flushDom();
  }

  hide(): boolean {
    if (this.phase === 'hidden' && !this.fading) return false;
    this.phase = 'hidden';
    this.message = '';
    this.actionLabel = '';
    this.actionKind = 'none';
    this.fading = false;
    this.reconnectedExpiresAtMs = 0;
    return this.flushDom();
  }

  /**
   * Advances auto-fade / auto-hide for the `Reconnected · Back in Match` confirmation flash.
   * Strictly zero DOM reads or writes when hidden or idle!
   */
  tick(nowMs?: number): boolean {
    if (this.disposed || this.phase !== 'reconnected') return false;
    const now = nowMs !== undefined && Number.isFinite(nowMs) ? nowMs : this.clockNow();
    if (now >= this.reconnectedExpiresAtMs) {
      return this.hide();
    }
    const shouldFade = this.reconnectedExpiresAtMs - now <= RECONNECTED_FADE_MS;
    if (shouldFade !== this.fading) {
      this.fading = shouldFade;
      return this.flushDom();
    }
    return false;
  }

  getPhase(): ReconnectBannerPhase {
    return this.phase;
  }

  isVisible(): boolean {
    return this.phase !== 'hidden';
  }

  getMessage(): string {
    return this.message;
  }

  getDomWriteCount(): number {
    return this.domWriteCount;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.phase = 'hidden';
    this.message = '';
    this.actionLabel = '';
    this.actionKind = 'none';
    this.fading = false;
    this.reconnectedExpiresAtMs = 0;
    this.unmountDomOnly();
  }

  private ensureStyles(doc: Document): void {
    if (!doc.head) return;
    if (typeof doc.getElementById === 'function' && doc.getElementById(RECONNECT_BANNER_STYLE_ID)) {
      return;
    }
    const style = doc.createElement('style');
    style.id = RECONNECT_BANNER_STYLE_ID;
    style.textContent = RECONNECT_BANNER_CSS;
    doc.head.appendChild(style);
  }

  private flushDom(): boolean {
    const digest = `${this.phase}|${this.message}|${this.actionLabel}|${this.fading ? 1 : 0}`;
    if (digest === this.lastRenderedDigest) return false;
    this.lastRenderedDigest = digest;

    if (!this.rootEl || !this.textEl || !this.actionBtnEl) {
      return true;
    }

    this.domWriteCount += 1;
    const visible = this.phase !== 'hidden';
    this.rootEl.dataset.phase = this.phase;
    this.rootEl.classList.toggle('dp3-rb-hidden', !visible);
    this.rootEl.classList.toggle('dp3-rb-fading', this.fading);
    this.textEl.textContent = this.message;

    const showBtn = visible && this.actionLabel.length > 0;
    this.actionBtnEl.classList.toggle('dp3-rb-hidden', !showBtn);
    if (showBtn) {
      this.actionBtnEl.textContent = this.actionLabel;
    }
    return true;
  }

  private unmountDomOnly(): void {
    this.unbindAction?.();
    this.unbindAction = null;
    if (this.rootEl && this.rootEl.parentElement) {
      this.rootEl.parentElement.removeChild(this.rootEl);
    }
    this.rootEl = null;
    this.textEl = null;
    this.actionBtnEl = null;
  }
}
