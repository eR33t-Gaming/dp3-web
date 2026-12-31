/**
 * Opt-in Playtest Video Telemetry Strip (`cl_playtest_hud 1` or `?playtest=1`).
 *
 * Designed for 60fps video-assisted QA: displays exact Q2 coordinates, speed, physics state,
 * active marker/hand/gamma, and ping in a clean bottom-left strip with ZERO backdrop-filter,
 * ZERO allocations/writes when hidden, and 12 Hz throttled updates when enabled.
 */

export const PLAYTEST_HUD_ROOT_ID = 'dp3-playtest-hud';
export const PLAYTEST_HUD_STYLE_ID = 'dp3-playtest-hud-style';
export const PLAYTEST_HUD_UPDATE_INTERVAL_MS = 83; // ~12 Hz

export type PlaytestMoveState = 'GND' | 'AIR' | 'SLIDE' | 'RAMP' | 'WATER' | 'SPEC';

export interface PlaytestTelemetrySample {
  readonly mapName: string;
  readonly mode: string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly speed2d: number;
  readonly moveState: PlaytestMoveState;
  readonly marker: string;
  readonly hand: number;
  readonly gamma: number;
  readonly rttMs: number;
  /** Optional snapshot arrival jitter in ms (omitted cleanly when undefined/non-finite). */
  readonly jitterMs?: number;
  /** Optional cumulative client prediction reconcile corrections count (omitted cleanly when undefined). */
  readonly reconcileCorrections?: number;
}

const PLAYTEST_HUD_CSS = `
#${PLAYTEST_HUD_ROOT_ID} {
  position: fixed;
  left: 16px;
  bottom: 42px;
  z-index: 32;
  pointer-events: none;
  padding: 4px 10px;
  border-radius: 6px;
  background: rgba(8, 12, 18, 0.88);
  border: 1px solid rgba(57, 211, 83, 0.42);
  color: #dbe7f3;
  font-family: var(--font-mono, 'JetBrains Mono', ui-monospace, monospace);
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  letter-spacing: 0.02em;
  white-space: nowrap;
}
#${PLAYTEST_HUD_ROOT_ID}.hidden,
body.hud-clean-mode #${PLAYTEST_HUD_ROOT_ID},
body.dp3-mobile-viewer #${PLAYTEST_HUD_ROOT_ID} {
  display: none !important;
}
`;

export function parsePlaytestQueryParam(search: string | null | undefined): boolean {
  if (typeof search !== 'string' || search.length === 0) return false;
  try {
    const clean = search.startsWith('?') ? search.slice(1) : search;
    const raw = new URLSearchParams(clean).get('playtest')?.trim().toLowerCase();
    return raw === '1' || raw === 'true' || raw === 'yes';
  } catch {
    return false;
  }
}

export function formatPlaytestTelemetryLine(s: PlaytestTelemetrySample): string {
  const x = Math.round(Number.isFinite(s.x) ? s.x : 0);
  const y = Math.round(Number.isFinite(s.y) ? s.y : 0);
  const z = Math.round(Number.isFinite(s.z) ? s.z : 0);
  const spd = Math.round(Number.isFinite(s.speed2d) ? Math.max(0, s.speed2d) : 0);
  const rtt = Math.round(Number.isFinite(s.rttMs) ? Math.max(0, s.rttMs) : 0);
  const gamma = (Number.isFinite(s.gamma) ? s.gamma : 1).toFixed(2);
  let line =
    `Playtest · ${s.mapName} (${s.mode}) · pos(${x}, ${y}, ${z}) · ${spd} u/s · ` +
    `${s.moveState} · ${s.marker} · hand ${s.hand} · gamma ${gamma} · ${rtt}ms`;
  if (typeof s.jitterMs === 'number' && Number.isFinite(s.jitterMs)) {
    const jitter = Math.max(0, s.jitterMs);
    line += ` · Jitter ${jitter.toFixed(1)}ms`;
  }
  if (typeof s.reconcileCorrections === 'number' && Number.isFinite(s.reconcileCorrections)) {
    const corr = Math.max(0, Math.round(s.reconcileCorrections));
    line += ` · Reconcile ${corr}`;
  }
  return line;
}

export class PlaytestHudController {
  private rootEl: HTMLElement | null = null;
  private enabled = false;
  private lastText = '';
  private lastUpdateMs = -1e9;
  private domWrites = 0;

  mount(parent?: HTMLElement | null): boolean {
    if (typeof document === 'undefined') return false;
    if (this.rootEl) return true;
    const host = parent ?? document.body;
    if (!host) return false;

    if (document.head && !document.getElementById(PLAYTEST_HUD_STYLE_ID)) {
      const style = document.createElement('style');
      style.id = PLAYTEST_HUD_STYLE_ID;
      style.textContent = PLAYTEST_HUD_CSS;
      document.head.appendChild(style);
    }

    const el = document.createElement('div');
    el.id = PLAYTEST_HUD_ROOT_ID;
    el.className = this.enabled ? '' : 'hidden';
    el.setAttribute('aria-hidden', 'true');
    host.appendChild(el);
    this.rootEl = el;
    return true;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  getDomWriteCount(): number {
    return this.domWrites;
  }

  setEnabled(enabled: boolean): void {
    const next = Boolean(enabled);
    if (this.enabled === next) return;
    this.enabled = next;
    this.lastUpdateMs = -1e9;
    if (this.rootEl) {
      this.rootEl.classList.toggle('hidden', !next);
      this.domWrites++;
    }
  }

  update(sample: PlaytestTelemetrySample, nowPerfMs: number): void {
    if (!this.enabled || !this.rootEl) return;
    if (nowPerfMs - this.lastUpdateMs < PLAYTEST_HUD_UPDATE_INTERVAL_MS) return;
    this.lastUpdateMs = nowPerfMs;
    const nextText = formatPlaytestTelemetryLine(sample);
    if (nextText !== this.lastText) {
      this.lastText = nextText;
      this.rootEl.textContent = nextText;
      this.domWrites++;
    }
  }

  dispose(): void {
    if (this.rootEl?.parentNode) {
      this.rootEl.parentNode.removeChild(this.rootEl);
    }
    this.rootEl = null;
    this.lastText = '';
    this.enabled = false;
  }
}
