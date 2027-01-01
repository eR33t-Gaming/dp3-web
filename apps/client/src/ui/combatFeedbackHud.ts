/**
 * DP3: Repainted — Understated DP2 Combat & Pickup Micro-Toast HUD (`combatFeedbackHud.ts`).
 *
 * - 100% XSS-safe DOM (`document.createElement` + `textContent` ONLY; zero raw HTML sinks).
 * - Zero GPU blur filters; auto-hidden in `body.hud-clean-mode` (and pickups hidden on mobile).
 * - Zero DOM writes when idle. A medal adds one SVG to the event slot.
 * - Renders:
 *   1. Bottom-center subtle pickup toast (max 2 stacked lines, 1.8s lifetime, smooth fade).
 *   2. One field medal below speed, or a legacy event for older servers.
 */

import { MEDALS, type MedalId } from '@dp3/sim/medals';
import type { EarnedPlay } from '../core/medalBook.js';
import { medalArt, medalColor } from './medalArt.js';

export const COMBAT_FEEDBACK_HUD_STYLE_ID = 'dp3-combat-feedback-hud-styles';
export const COMBAT_FEEDBACK_HUD_ROOT_ID = 'dp3-combat-feedback-hud';

export const PICKUP_TOAST_DURATION_MS = 1800;
export const PICKUP_TOAST_FADE_MS = 320;
export const PICKUP_TOAST_MAX_STACK = 2;

export const COMBAT_EVENT_DURATION_MS = 1300;
export const COMBAT_EVENT_FADE_MS = 260;

export const DEFAULT_PICKUP_ACCENT_HEX = '#39d353';
export const DEFAULT_EVENT_ACCENT_HEX = '#facc15';

const SAFE_HEX_RE = /^#[0-9a-f]{3}(?:[0-9a-f]{3})?$/i;

export interface PickupToastItem {
  readonly id: number;
  readonly label: string;
  readonly accentHex: string;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  readonly fading: boolean;
}

export interface CombatEventItem {
  readonly id: number;
  readonly title: string;
  readonly subtitle: string;
  readonly accentHex: string;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  readonly fading: boolean;
}

export interface CombatFeedbackHudOptions {
  /** Optional custom Document for headless testing. */
  document?: Document | null;
  /** Optional monotonic clock in ms (defaults to `performance.now()` / `Date.now()`). */
  now?: () => number;
  /** Pickup toast lifetime in ms (default `1800`). */
  pickupDurationMs?: number;
  /** Combat callout lifetime in ms (default `1300`). */
  eventDurationMs?: number;
  /** Max simultaneously stacked pickup lines (default `2`, clamped `1..4`). */
  maxPickups?: number;
}

interface InternalPickup {
  id: number;
  label: string;
  accentHex: string;
  createdAtMs: number;
  expiresAtMs: number;
  fading: boolean;
}

interface InternalEvent {
  id: number;
  medal?: MedalId;
  title: string;
  subtitle: string;
  accentHex: string;
  createdAtMs: number;
  expiresAtMs: number;
  fading: boolean;
}

interface PickupSlotDom {
  root: HTMLElement;
  dot: HTMLElement;
  text: HTMLElement;
  lastVisible: boolean;
  lastText: string;
  lastAccent: string;
  lastFading: boolean;
}

const COMBAT_FEEDBACK_HUD_CSS = `
#${COMBAT_FEEDBACK_HUD_ROOT_ID} {
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: 16;
  font-family: var(--font-mono, ui-monospace, 'JetBrains Mono', monospace);
}
body.hud-clean-mode #${COMBAT_FEEDBACK_HUD_ROOT_ID} {
  display: none !important;
}
#${COMBAT_FEEDBACK_HUD_ROOT_ID} .dp3-cfh-pickups {
  position: fixed;
  left: 50%;
  bottom: 82px;
  transform: translateX(-50%);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 5px;
  max-width: min(360px, calc(100vw - 32px));
}
body.dp3-mobile-viewer #${COMBAT_FEEDBACK_HUD_ROOT_ID} .dp3-cfh-pickups {
  display: none !important;
}
@media (max-width: 900px), (pointer: coarse) {
  #${COMBAT_FEEDBACK_HUD_ROOT_ID} .dp3-cfh-pickups {
    display: none !important;
  }
}
#${COMBAT_FEEDBACK_HUD_ROOT_ID} .dp3-cfh-pickup-item {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 5px 11px;
  border-radius: 7px;
  background: rgba(9, 14, 22, 0.84);
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-left: 3px solid ${DEFAULT_PICKUP_ACCENT_HEX};
  color: #e6edf5;
  font-size: 11.5px;
  font-weight: 700;
  letter-spacing: 0.02em;
  white-space: nowrap;
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.38);
  opacity: 1;
  transform: translateY(0px);
  transition: opacity 280ms ease, transform 280ms ease;
}
#${COMBAT_FEEDBACK_HUD_ROOT_ID} .dp3-cfh-pickup-item.dp3-cfh-hidden {
  display: none;
}
#${COMBAT_FEEDBACK_HUD_ROOT_ID} .dp3-cfh-pickup-item.dp3-cfh-fading {
  opacity: 0;
  transform: translateY(-4px);
}
#${COMBAT_FEEDBACK_HUD_ROOT_ID} .dp3-cfh-pickup-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex: 0 0 auto;
  background: ${DEFAULT_PICKUP_ACCENT_HEX};
}
#${COMBAT_FEEDBACK_HUD_ROOT_ID} .dp3-cfh-event-slot {
  position: fixed;
  left: 50%;
  top: 108px;
  transform: translateX(-50%);
  display: flex;
  justify-content: center;
  max-width: min(340px, calc(100vw - 24px));
}
#${COMBAT_FEEDBACK_HUD_ROOT_ID} .dp3-cfh-event-badge {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  padding: 5px 14px;
  border-radius: 8px;
  background: rgba(9, 14, 22, 0.86);
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-top: 2px solid ${DEFAULT_EVENT_ACCENT_HEX};
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.42);
  opacity: 1;
  transform: translateY(0px) scale(1);
  transition: opacity 240ms ease, transform 240ms ease;
}
#${COMBAT_FEEDBACK_HUD_ROOT_ID} .dp3-cfh-event-badge.dp3-cfh-hidden {
  display: none;
}
#${COMBAT_FEEDBACK_HUD_ROOT_ID} .dp3-cfh-event-badge.dp3-cfh-fading {
  opacity: 0;
  transform: translateY(-6px) scale(0.97);
}
#${COMBAT_FEEDBACK_HUD_ROOT_ID} .dp3-cfh-event-title {
  font-size: 13px;
  font-weight: 900;
  letter-spacing: 0.08em;
  color: ${DEFAULT_EVENT_ACCENT_HEX};
  line-height: 1.15;
  text-shadow: 0 1px 4px rgba(0, 0, 0, 0.7);
}
#${COMBAT_FEEDBACK_HUD_ROOT_ID} .dp3-cfh-event-sub {
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.04em;
  color: #cbd5e1;
  line-height: 1.2;
}
#${COMBAT_FEEDBACK_HUD_ROOT_ID} .dp3-cfh-event-sub.dp3-cfh-hidden {
  display: none;
}
@media (max-height: 760px) {
  #${COMBAT_FEEDBACK_HUD_ROOT_ID} .dp3-cfh-pickups {
    bottom: 68px;
  }
  #${COMBAT_FEEDBACK_HUD_ROOT_ID} .dp3-cfh-event-slot {
    top: 94px;
  }
}
`;

function defaultNowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

export function sanitizeAccentHex(raw: string | undefined, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  return SAFE_HEX_RE.test(trimmed) ? trimmed.toLowerCase() : fallback;
}

function sanitizeText(raw: string | undefined, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen).trimEnd() : cleaned;
}

/**
 * Lightweight, zero-idle-DOM-write Combat Callout & Pickup Micro-Toast HUD Controller.
 */
export class CombatFeedbackHudController {
  private readonly doc: Document | null;
  private readonly clockNow: () => number;
  private readonly pickupDurationMs: number;
  private readonly eventDurationMs: number;
  private readonly maxPickups: number;

  private rootEl: HTMLElement | null = null;
  private pickupSlots: PickupSlotDom[] = [];
  private eventBadgeEl: HTMLElement | null = null;
  private eventTitleEl: HTMLElement | null = null;
  private eventSubEl: HTMLElement | null = null;
  private lastEventVisible = false;
  private lastEventTitle = '';
  private lastEventSub = '';
  private lastEventAccent = '';
  private lastEventFading = false;

  private pickups: InternalPickup[] = [];
  private activeEvent: InternalEvent | null = null;
  private nextId = 1;
  private dirty = false;
  private disposed = false;

  constructor(options: CombatFeedbackHudOptions = {}) {
    this.doc =
      options.document !== undefined
        ? options.document
        : typeof document !== 'undefined'
          ? document
          : null;
    this.clockNow = options.now ?? defaultNowMs;
    this.pickupDurationMs =
      typeof options.pickupDurationMs === 'number' &&
      Number.isFinite(options.pickupDurationMs) &&
      options.pickupDurationMs >= 200
        ? Math.round(options.pickupDurationMs)
        : PICKUP_TOAST_DURATION_MS;
    this.eventDurationMs =
      typeof options.eventDurationMs === 'number' &&
      Number.isFinite(options.eventDurationMs) &&
      options.eventDurationMs >= 200
        ? Math.round(options.eventDurationMs)
        : COMBAT_EVENT_DURATION_MS;
    const maxP = options.maxPickups ?? PICKUP_TOAST_MAX_STACK;
    this.maxPickups = Math.max(1, Math.min(4, Math.round(maxP)));
  }

  mount(container?: HTMLElement | null): boolean {
    if (this.disposed) return false;
    const doc = this.doc;
    const host = container ?? doc?.body ?? null;
    if (!doc || !host) return false;

    this.unmountDomOnly();
    this.ensureStyles(doc);

    const root = doc.createElement('div');
    root.id = COMBAT_FEEDBACK_HUD_ROOT_ID;
    root.setAttribute('aria-live', 'polite');
    root.setAttribute('aria-atomic', 'false');

    // Upper-center single combat callout slot
    const eventSlot = doc.createElement('div');
    eventSlot.className = 'dp3-cfh-event-slot';

    const eventBadge = doc.createElement('div');
    eventBadge.className = 'dp3-cfh-event-badge dp3-cfh-hidden';
    const eventTitle = doc.createElement('span');
    eventTitle.className = 'dp3-cfh-event-title';
    const eventSub = doc.createElement('span');
    eventSub.className = 'dp3-cfh-event-sub dp3-cfh-hidden';
    eventBadge.appendChild(eventTitle);
    eventBadge.appendChild(eventSub);
    eventSlot.appendChild(eventBadge);
    root.appendChild(eventSlot);

    this.eventBadgeEl = eventBadge;
    this.eventTitleEl = eventTitle;
    this.eventSubEl = eventSub;
    this.lastEventVisible = false;
    this.lastEventTitle = '';
    this.lastEventSub = '';
    this.lastEventAccent = '';
    this.lastEventFading = false;

    // Bottom-center preallocated pickup stack (max 2 stacked lines)
    const pickupsWrap = doc.createElement('div');
    pickupsWrap.className = 'dp3-cfh-pickups';
    this.pickupSlots = [];
    for (let i = 0; i < this.maxPickups; i++) {
      const itemEl = doc.createElement('div');
      itemEl.className = 'dp3-cfh-pickup-item dp3-cfh-hidden';
      const dotEl = doc.createElement('span');
      dotEl.className = 'dp3-cfh-pickup-dot';
      const textEl = doc.createElement('span');
      textEl.className = 'dp3-cfh-pickup-text';
      itemEl.appendChild(dotEl);
      itemEl.appendChild(textEl);
      pickupsWrap.appendChild(itemEl);
      this.pickupSlots.push({
        root: itemEl,
        dot: dotEl,
        text: textEl,
        lastVisible: false,
        lastText: '',
        lastAccent: '',
        lastFading: false,
      });
    }
    root.appendChild(pickupsWrap);

    host.appendChild(root);
    this.rootEl = root;
    this.dirty = this.pickups.length > 0 || this.activeEvent !== null;
    if (this.dirty) {
      this.flushDom();
    }
    return true;
  }

  /** Pushes a subtle bottom-center gear/marker/CO2 pickup toast (max 2 stacked lines, 1.8s). */
  pushPickup(label: string, accentHex?: string, nowPerfMs?: number): boolean {
    if (this.disposed) return false;
    const cleanLabel = sanitizeText(label, 64);
    if (!cleanLabel) return false;

    const now = nowPerfMs !== undefined && Number.isFinite(nowPerfMs) ? nowPerfMs : this.clockNow();
    const accent = sanitizeAccentHex(accentHex, DEFAULT_PICKUP_ACCENT_HEX);

    this.pickups.push({
      id: this.nextId++,
      label: cleanLabel,
      accentHex: accent,
      createdAtMs: now,
      expiresAtMs: now + this.pickupDurationMs,
      fading: false,
    });
    while (this.pickups.length > this.maxPickups) {
      this.pickups.shift();
    }

    this.dirty = true;
    this.flushDom();
    return true;
  }

  pushMedal(play: EarnedPlay, now: number): boolean {
    const prev = this.activeEvent;
    const def = MEDALS[play.medal];
    // Never let a mask hit hide a more important play while it is landing.
    if (prev?.medal && now - prev.createdAtMs < 1000 &&
        MEDALS[prev.medal].priority > def.priority) return false;
    return this.pushEvent(def.name, play.detail, medalColor(play.medal), now, play.medal);
  }

  /** A single slot for legacy calls and the authoritative field medals. */
  pushEvent(
    title: string,
    subtitle?: string,
    accentHex?: string,
    nowPerfMs?: number,
    medal?: MedalId,
  ): boolean {
    if (this.disposed) return false;
    const cleanTitle = sanitizeText(title, 36);
    if (!cleanTitle) return false;

    const now = nowPerfMs !== undefined && Number.isFinite(nowPerfMs) ? nowPerfMs : this.clockNow();
    const cleanSub = sanitizeText(subtitle, 64);
    const accent = sanitizeAccentHex(accentHex, DEFAULT_EVENT_ACCENT_HEX);

    this.activeEvent = {
      id: this.nextId++,
      medal,
      title: cleanTitle,
      subtitle: cleanSub,
      accentHex: accent,
      createdAtMs: now,
      expiresAtMs: now + (medal && MEDALS[medal].priority >= 40 ? 2000 : this.eventDurationMs),
      fading: false,
    };

    const badge = this.eventBadgeEl;
    if (badge && this.doc) {
      badge.querySelector?.('.field-medal')?.remove();
      badge.classList.toggle('is-medal', !!medal);
      if (medal) {
        badge.style.setProperty('--paint', accent);
        badge.prepend(medalArt(medal, this.doc));
      }
    }
    this.dirty = true;
    this.flushDom();
    return true;
  }

  /**
   * Advances expiration and fade states cleanly. Returns `true` only when DOM state mutated,
   * performing strictly ZERO DOM reads or writes when idle!
   */
  tick(nowPerfMs?: number): boolean {
    if (this.disposed) return false;
    if (this.pickups.length === 0 && this.activeEvent === null && !this.dirty) {
      return false;
    }

    const now = nowPerfMs !== undefined && Number.isFinite(nowPerfMs) ? nowPerfMs : this.clockNow();
    let changed = this.dirty;

    // 1. Update / prune pickup toasts
    let writeIdx = 0;
    for (let i = 0; i < this.pickups.length; i++) {
      const p = this.pickups[i];
      if (now >= p.expiresAtMs) {
        changed = true;
        continue;
      }
      const shouldFade = p.expiresAtMs - now <= PICKUP_TOAST_FADE_MS;
      if (shouldFade !== p.fading) {
        p.fading = shouldFade;
        changed = true;
      }
      this.pickups[writeIdx++] = p;
    }
    if (writeIdx !== this.pickups.length) {
      this.pickups.length = writeIdx;
    }

    // 2. Update / prune combat callout
    if (this.activeEvent) {
      if (now >= this.activeEvent.expiresAtMs) {
        this.activeEvent = null;
        changed = true;
      } else {
        const shouldFade = this.activeEvent.expiresAtMs - now <= COMBAT_EVENT_FADE_MS;
        if (shouldFade !== this.activeEvent.fading) {
          this.activeEvent.fading = shouldFade;
          changed = true;
        }
      }
    }

    if (!changed) return false;
    this.dirty = false;
    this.flushDom();
    return true;
  }

  getActivePickups(): readonly PickupToastItem[] {
    return this.pickups.map((p) => ({
      id: p.id,
      label: p.label,
      accentHex: p.accentHex,
      createdAtMs: p.createdAtMs,
      expiresAtMs: p.expiresAtMs,
      fading: p.fading,
    }));
  }

  getActiveEvent(): CombatEventItem | null {
    const ev = this.activeEvent;
    if (!ev) return null;
    return {
      id: ev.id,
      title: ev.title,
      subtitle: ev.subtitle,
      accentHex: ev.accentHex,
      createdAtMs: ev.createdAtMs,
      expiresAtMs: ev.expiresAtMs,
      fading: ev.fading,
    };
  }

  clear(): void {
    const hadContent = this.pickups.length > 0 || this.activeEvent !== null;
    this.pickups.length = 0;
    this.activeEvent = null;
    if (hadContent || this.dirty) {
      this.dirty = false;
      this.flushDom();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.pickups.length = 0;
    this.activeEvent = null;
    this.dirty = false;
    this.unmountDomOnly();
  }

  private ensureStyles(doc: Document): void {
    if (!doc.head) return;
    if (typeof doc.getElementById === 'function' && doc.getElementById(COMBAT_FEEDBACK_HUD_STYLE_ID)) {
      return;
    }
    const style = doc.createElement('style');
    style.id = COMBAT_FEEDBACK_HUD_STYLE_ID;
    style.textContent = COMBAT_FEEDBACK_HUD_CSS;
    doc.head.appendChild(style);
  }

  private flushDom(): void {
    if (!this.rootEl) {
      this.dirty = false;
      return;
    }

    // Flush pickup slots
    for (let i = 0; i < this.pickupSlots.length; i++) {
      const slot = this.pickupSlots[i];
      const item = this.pickups[i] ?? null;
      const visible = item !== null;
      if (visible !== slot.lastVisible) {
        slot.lastVisible = visible;
        slot.root.classList.toggle('dp3-cfh-hidden', !visible);
      }
      if (item) {
        if (item.label !== slot.lastText) {
          slot.lastText = item.label;
          slot.text.textContent = item.label;
        }
        if (item.accentHex !== slot.lastAccent) {
          slot.lastAccent = item.accentHex;
          slot.root.style.borderLeftColor = item.accentHex;
          slot.dot.style.background = item.accentHex;
        }
        if (item.fading !== slot.lastFading) {
          slot.lastFading = item.fading;
          slot.root.classList.toggle('dp3-cfh-fading', item.fading);
        }
      } else if (slot.lastFading) {
        slot.lastFading = false;
        slot.root.classList.remove('dp3-cfh-fading');
      }
    }

    // Flush upper-center combat event badge
    if (this.eventBadgeEl && this.eventTitleEl && this.eventSubEl) {
      const ev = this.activeEvent;
      const visible = ev !== null;
      if (visible !== this.lastEventVisible) {
        this.lastEventVisible = visible;
        this.eventBadgeEl.classList.toggle('dp3-cfh-hidden', !visible);
      }
      if (ev) {
        if (ev.title !== this.lastEventTitle) {
          this.lastEventTitle = ev.title;
          this.eventTitleEl.textContent = ev.title;
        }
        if (ev.subtitle !== this.lastEventSub) {
          this.lastEventSub = ev.subtitle;
          this.eventSubEl.textContent = ev.subtitle;
          this.eventSubEl.classList.toggle('dp3-cfh-hidden', ev.subtitle.length === 0);
        }
        if (ev.accentHex !== this.lastEventAccent) {
          this.lastEventAccent = ev.accentHex;
          this.eventBadgeEl.style.borderTopColor = ev.accentHex;
          this.eventTitleEl.style.color = ev.accentHex;
        }
        if (ev.fading !== this.lastEventFading) {
          this.lastEventFading = ev.fading;
          this.eventBadgeEl.classList.toggle('dp3-cfh-fading', ev.fading);
        }
      } else if (this.lastEventFading) {
        this.lastEventFading = false;
        this.eventBadgeEl.classList.remove('dp3-cfh-fading');
      }
    }

    this.dirty = false;
  }

  private unmountDomOnly(): void {
    if (this.rootEl && this.rootEl.parentElement) {
      this.rootEl.parentElement.removeChild(this.rootEl);
    }
    this.rootEl = null;
    this.pickupSlots = [];
    this.eventBadgeEl = null;
    this.eventTitleEl = null;
    this.eventSubEl = null;
  }
}
