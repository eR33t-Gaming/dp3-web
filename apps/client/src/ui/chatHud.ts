import type { TeamColor } from '@dp3/bsp';
import type { ChatMessageEvent, ChatScope } from '@dp3/sim';

export type { ChatMessageEvent, ChatScope };
export type ChatInputScope = 'all' | 'team';
export type ChatTeamId = 0 | 1 | 2 | 3 | 4;

export interface ChatMessage {
  id: number;
  scope: ChatScope;
  senderId?: string;
  senderName: string;
  senderTeam: ChatTeamId;
  teamColor?: TeamColor;
  text: string;
  timestampMs: number;
}

export interface VisibleChatMessage {
  message: ChatMessage;
  opacity: number;
}

export interface ChatHudOptions {
  /** Maximum visible lines shown in the bottom-left feed (default `6`). */
  maxVisibleLines?: number;
  /** Duration in ms until a line fully fades out when not typing (default `8000`). */
  fadeAfterMs?: number;
  /** Maximum sanitized message length in characters (default `160`). */
  maxLength?: number;
  /** Callback invoked when the player submits a non-empty `[Y]` All or `[U]` Team message. */
  onSend?: (scope: ChatInputScope, text: string) => void;
  /** Callback invoked whenever typing mode opens (`true`) or closes (`false`). */
  onTypingChange?: (typing: boolean) => void;
  /** Optional clock provider (defaults to `Date.now`). */
  now?: () => number;
}

/** Structural keyboard event subset supporting both browser `KeyboardEvent` and headless test mocks. */
export interface ChatKeyEventLike {
  code: string;
  key?: string;
  ctrlKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
  repeat?: boolean;
  target?: EventTarget | null;
  preventDefault?: () => void;
  stopPropagation?: () => void;
}

export const DEFAULT_CHAT_MAX_VISIBLE = 6;
export const DEFAULT_CHAT_FADE_MS = 8000;
export const DEFAULT_CHAT_MAX_LENGTH = 160;
const CHAT_HISTORY_LIMIT = 48;
const CHAT_STYLE_ID = 'dp3-chat-hud-style';
const EPOCH_MS_THRESHOLD = 1_000_000_000_000;
const MAX_CLOCK_SKEW_MS = 60_000;

const TEAM_COLOR_CSS: Record<TeamColor, string> = {
  red: '#ff4f5e',
  blue: '#3ea6ff',
  purple: '#b86bff',
  yellow: '#ffd24c',
};

const TEAM_ID_FALLBACK_CSS: Record<ChatTeamId, string> = {
  0: '#cbd5e1',
  1: '#ff4f5e',
  2: '#3ea6ff',
  3: '#ffd24c',
  4: '#b86bff',
};

const CHAT_FALLBACK_CSS = `
#dp3-chat-hud {
  position: fixed;
  left: 14px;
  bottom: 48px;
  width: min(440px, calc(100vw - 360px));
  max-width: 440px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  z-index: 16;
  pointer-events: none;
  font-family: Inter, system-ui, -apple-system, sans-serif;
  user-select: none;
}
#dp3-chat-hud .dp3-chat-feed {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
#dp3-chat-hud .dp3-chat-line {
  display: flex;
  align-items: baseline;
  gap: 6px;
  padding: 3px 8px;
  border-radius: 6px;
  background: rgba(8, 12, 18, 0.56);
  color: #edf4ff;
  font-size: 12.5px;
  line-height: 1.35;
  text-shadow: 0 1px 2px rgba(0, 0, 0, 0.85);
  word-break: break-word;
  will-change: opacity;
}
#dp3-chat-hud .dp3-chat-line.dp3-chat-system {
  color: #93c5fd;
  background: rgba(10, 18, 30, 0.52);
  font-style: italic;
}
#dp3-chat-hud .dp3-chat-badge {
  flex: 0 0 auto;
  padding: 0 4px;
  border-radius: 3px;
  font-size: 10px;
  font-weight: 800;
  letter-spacing: 0.04em;
  background: rgba(255, 255, 255, 0.12);
  color: #e2e8f0;
}
#dp3-chat-hud .dp3-chat-sender {
  flex: 0 0 auto;
  font-weight: 700;
}
#dp3-chat-hud .dp3-chat-text {
  color: #f1f5f9;
}
#dp3-chat-hud .dp3-chat-input-row {
  display: none;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border-radius: 8px;
  background: rgba(9, 14, 22, 0.88);
  border: 1px solid rgba(148, 163, 184, 0.34);
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.45);
  pointer-events: auto;
}
#dp3-chat-hud.dp3-chat-typing .dp3-chat-input-row {
  display: flex;
}
#dp3-chat-hud .dp3-chat-prompt {
  flex: 0 0 auto;
  font-size: 11px;
  font-weight: 800;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: #39d353;
}
#dp3-chat-hud .dp3-chat-prompt.dp3-chat-prompt-team {
  color: #38bdf8;
}
#dp3-chat-hud .dp3-chat-input {
  flex: 1 1 auto;
  min-width: 0;
  background: transparent;
  border: 0;
  outline: none;
  color: #f8fafc;
  font: 500 13px/1.3 Inter, system-ui, -apple-system, sans-serif;
}
#dp3-chat-hud .dp3-chat-input::placeholder {
  color: rgba(148, 163, 184, 0.72);
}
`;

/**
 * Strips control characters, collapses newlines/tabs/whitespace, trims, and clamps chat text.
 * Rendering strictly uses `textContent` (no HTML string injection), keeping raw punctuation readable & XSS-safe.
 */
export function sanitizeChatText(raw: string, maxLen = DEFAULT_CHAT_MAX_LENGTH): string {
  if (typeof raw !== 'string') return '';
  const limit = Math.max(1, Math.floor(Number.isFinite(maxLen) ? maxLen : DEFAULT_CHAT_MAX_LENGTH));
  let cleaned = '';
  let lastWasSpace = true;

  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code === 9 || code === 10 || code === 13 || code === 32) {
      if (!lastWasSpace) {
        cleaned += ' ';
        lastWasSpace = true;
      }
      continue;
    }
    // Strip ASCII control characters (0x00..0x1f, 0x7f)
    if (code < 32 || code === 127) continue;
    cleaned += raw[i];
    lastWasSpace = false;
    if (cleaned.length >= limit + 1) break;
  }

  const trimmed = cleaned.trim();
  return trimmed.length > limit ? trimmed.slice(0, limit).trimEnd() : trimmed;
}

/**
 * Computes line opacity in `[0..1]`:
 * - While typing (`isTyping === true`), reveals recent history at full opacity (`1.0`).
 * - When idle, holds crisp `1.0` for the first 80% of `fadeAfterMs` (e.g., `6.4s`), then
 *   smoothly fades to `0.0` by `fadeAfterMs` (`8.0s`).
 */
export function computeChatLineOpacity(
  ageMs: number,
  fadeAfterMs = DEFAULT_CHAT_FADE_MS,
  isTyping = false,
): number {
  if (isTyping) return 1.0;
  if (!Number.isFinite(fadeAfterMs) || fadeAfterMs <= 0) return 0.0;
  if (!Number.isFinite(ageMs) || ageMs <= 0) return 1.0;
  if (ageMs >= fadeAfterMs) return 0.0;

  const fadeStartMs = fadeAfterMs * 0.8;
  if (ageMs <= fadeStartMs) return 1.0;

  const fadeSpan = fadeAfterMs - fadeStartMs;
  if (fadeSpan <= 0) return 0.0;
  const t = (ageMs - fadeStartMs) / fadeSpan;
  const inv = 1.0 - t;
  // Smooth ease-out fade
  return inv * inv * (3.0 - 2.0 * inv);
}

/** Resolves CSS accent color for a chat sender's team color (or `'neutral'`) and team slot (`0..4`). */
export function resolveChatTeamColorCss(
  team: ChatTeamId,
  teamColor?: TeamColor | 'neutral',
): string {
  if (teamColor && teamColor !== 'neutral' && TEAM_COLOR_CSS[teamColor]) {
    return TEAM_COLOR_CSS[teamColor];
  }
  return TEAM_ID_FALLBACK_CSS[team] ?? TEAM_ID_FALLBACK_CSS[0];
}

/** Type guard distinguishing `@dp3/sim` wire `ChatMessageEvent` from internal `ChatMessage`. */
export function isProtocolChatMessage(
  msg: ChatMessage | ChatMessageEvent,
): msg is ChatMessageEvent {
  return (
    ('team' in msg && !('senderTeam' in msg)) ||
    ('timeMs' in msg && !('timestampMs' in msg))
  );
}

/**
 * Converts a finalized `@dp3/sim` wire `ChatMessageEvent` into a HUD `ChatMessage`.
 * Maps `team -> senderTeam`, `'neutral' -> undefined`, and `timeMs -> timestampMs` (or `receivedAtMs`).
 */
export function protocolEventToChatMessage(
  ev: ChatMessageEvent,
  receivedAtMs?: number,
): ChatMessage {
  const senderTeam: ChatTeamId =
    ev.team === 1 || ev.team === 2 || ev.team === 3 || ev.team === 4 ? ev.team : 0;
  const timestampMs =
    receivedAtMs !== undefined && Number.isFinite(receivedAtMs)
      ? receivedAtMs
      : Number.isFinite(ev.timeMs)
        ? ev.timeMs
        : Date.now();
  return {
    id: ev.id,
    scope: ev.scope,
    senderId: ev.senderId,
    senderName: ev.senderName,
    senderTeam,
    teamColor: ev.teamColor === 'neutral' ? undefined : ev.teamColor,
    text: ev.text,
    timestampMs,
  };
}

function isEditableElement(target: EventTarget | null | undefined): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as {
    tagName?: unknown;
    isContentEditable?: unknown;
  };
  if (el.isContentEditable === true) return true;
  if (typeof el.tagName === 'string') {
    const tag = el.tagName.toUpperCase();
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
  }
  return false;
}

interface PooledChatRow {
  row: HTMLDivElement;
  badge: HTMLSpanElement;
  sender: HTMLSpanElement;
  text: HTMLSpanElement;
  lastMsgId: number;
  lastOpacityKey: number;
  visible: boolean;
}

/**
 * Pure DP2 Text Chat Controller (`[Y]` All Chat / `[U]` Team Chat — zero radio callouts).
 *
 * - Bottom-left `#dp3-chat-hud` feed (max 6 visible lines, smooth fade after 8s, history reveal while typing).
 * - Strictly XSS-safe (`textContent` only, zero HTML injection).
 * - Strictly zero DOM work when idle (`getDomRenderCount()` stays constant on idle `update()` frames!).
 * - Node/headless-safe for deterministic unit tests.
 */
export class ChatHudController {
  private readonly maxVisibleLines: number;
  private readonly fadeAfterMs: number;
  private readonly maxLength: number;
  private readonly nowFn: () => number;
  private readonly onSendCb?: (scope: ChatInputScope, text: string) => void;
  private readonly onTypingChangeCb?: (typing: boolean) => void;

  private readonly history: ChatMessage[] = [];
  private readonly seenIds = new Set<number>();
  private readonly pooledRows: PooledChatRow[] = [];

  private typing = false;
  private inputScope: ChatInputScope | null = null;
  private draftText = '';

  private rootEl: HTMLDivElement | null = null;
  private feedEl: HTMLDivElement | null = null;
  private promptEl: HTMLSpanElement | null = null;
  private inputEl: HTMLInputElement | null = null;
  private mounted = false;

  private needsRender = false;
  private hasActiveVisibleLines = false;
  private domRenderCount = 0;
  private lastHandledEvent: ChatKeyEventLike | null = null;

  private readonly onInputKeyDownBound = (ev: KeyboardEvent) => {
    this.handleKeyDown(ev);
  };
  private readonly onInputChangeBound = () => {
    if (this.inputEl) {
      this.draftText = this.inputEl.value;
    }
  };

  constructor(options: ChatHudOptions = {}) {
    this.maxVisibleLines = Math.max(
      1,
      Math.min(12, Math.floor(options.maxVisibleLines ?? DEFAULT_CHAT_MAX_VISIBLE)),
    );
    this.fadeAfterMs = Math.max(500, options.fadeAfterMs ?? DEFAULT_CHAT_FADE_MS);
    this.maxLength = Math.max(16, Math.min(320, Math.floor(options.maxLength ?? DEFAULT_CHAT_MAX_LENGTH)));
    this.nowFn = options.now ?? (() => Date.now());
    this.onSendCb = options.onSend;
    this.onTypingChangeCb = options.onTypingChange;
  }

  /** True while the `[Y]` All or `[U]` Team input box is open and capturing keystrokes. */
  isTyping(): boolean {
    return this.typing;
  }

  /** Active input scope (`'all' | 'team'`) when typing, or `null` when closed. */
  getInputScope(): ChatInputScope | null {
    return this.inputScope;
  }

  /** Returns the current unsent chat input text. */
  getDraftText(): string {
    if (this.inputEl) return this.inputEl.value;
    return this.draftText;
  }

  /** Updates the draft chat text (syncs DOM `<input>` if mounted; handy for headless tests). */
  setDraftText(text: string): void {
    this.draftText = typeof text === 'string' ? text.slice(0, this.maxLength) : '';
    if (this.inputEl && this.inputEl.value !== this.draftText) {
      this.inputEl.value = this.draftText;
    }
  }

  /** Number of DOM feed render passes executed (test hook verifying strict 0-work idle path). */
  getDomRenderCount(): number {
    return this.domRenderCount;
  }

  /** Returns the mounted `#dp3-chat-hud` element, or `null` when unmounted/headless. */
  getElement(): HTMLDivElement | null {
    return this.rootEl;
  }

  /** Opens the chat input bar in `'all'` (`[Y]`) or `'team'` (`[U]`) scope and reveals recent history. */
  openInput(scope: ChatInputScope): void {
    const wasTyping = this.typing;
    this.typing = true;
    this.inputScope = scope;
    this.draftText = '';
    this.needsRender = true;
    this.hasActiveVisibleLines = this.history.length > 0;

    if (this.rootEl) {
      this.rootEl.classList.add('dp3-chat-typing');
    }
    if (this.promptEl) {
      this.promptEl.textContent = scope === 'team' ? 'TEAM >' : 'ALL >';
      this.promptEl.classList.toggle('dp3-chat-prompt-team', scope === 'team');
    }
    if (this.inputEl) {
      this.inputEl.value = '';
      this.inputEl.placeholder = scope === 'team' ? 'Team chat...' : 'Say to all...';
      this.inputEl.focus();
    }

    if (!wasTyping) {
      this.onTypingChangeCb?.(true);
    }
    if (this.mounted) {
      this.renderFeed(this.nowFn());
    }
  }

  /** Closes the chat input bar without sending and clears the draft. */
  closeInput(): void {
    if (!this.typing && this.inputScope === null) return;
    this.typing = false;
    this.inputScope = null;
    this.draftText = '';
    this.needsRender = true;

    if (this.rootEl) {
      this.rootEl.classList.remove('dp3-chat-typing');
    }
    if (this.inputEl) {
      this.inputEl.value = '';
      this.inputEl.blur();
    }

    this.onTypingChangeCb?.(false);
    if (this.mounted) {
      this.renderFeed(this.nowFn());
    }
  }

  /**
   * Submits the current draft text (if non-empty after sanitization) to `onSend` and closes input.
   * Returns `true` if a message was dispatched, `false` if empty/whitespace-only.
   */
  submitInput(): boolean {
    if (!this.typing || !this.inputScope) return false;
    const scope = this.inputScope;
    const clean = sanitizeChatText(this.getDraftText(), this.maxLength);
    this.closeInput();
    if (!clean) return false;
    this.onSendCb?.(scope, clean);
    return true;
  }

  /**
   * Handles keyboard input:
   * - When idle: `KeyY` opens All chat, `KeyU` opens Team chat (ignored if another input is focused or modifiers held).
   * - When typing: `Enter` submits & closes, `Escape` cancels & closes, and ALL gameplay keys are swallowed (`true`).
   */
  handleKeyDown(e: ChatKeyEventLike): boolean {
    if (this.lastHandledEvent === e) {
      return this.typing;
    }

    if (this.typing) {
      this.lastHandledEvent = e;
      if (e.code === 'Escape' || e.key === 'Escape') {
        e.preventDefault?.();
        e.stopPropagation?.();
        this.closeInput();
        return true;
      }
      if (e.code === 'Enter' || e.code === 'NumpadEnter' || e.key === 'Enter') {
        e.preventDefault?.();
        e.stopPropagation?.();
        this.submitInput();
        return true;
      }
      if (e.code === 'Tab' || e.key === 'Tab') {
        e.preventDefault?.();
      }
      // Swallow all gameplay keys (WASD, Space, G, H, R, 1-4, M, etc.) while typing!
      e.stopPropagation?.();
      return true;
    }

    if (e.ctrlKey || e.altKey || e.metaKey || e.repeat) {
      return false;
    }
    if (isEditableElement(e.target)) {
      return false;
    }

    if (e.code === 'KeyY') {
      this.lastHandledEvent = e;
      e.preventDefault?.();
      e.stopPropagation?.();
      this.openInput('all');
      return true;
    }
    if (e.code === 'KeyU') {
      this.lastHandledEvent = e;
      e.preventDefault?.();
      e.stopPropagation?.();
      this.openInput('team');
      return true;
    }

    return false;
  }

  /**
   * Direct wire-event adapter for `@dp3/sim` `ServerMessage` `{ type: 'chat', event: ChatMessageEvent }`.
   * Maps `team -> senderTeam`, `'neutral' -> undefined`, preserves `senderId`, and anchors mismatched
   * server-uptime or heavily skewed timestamps to the local HUD clock unless `receivedAtMs` is provided.
   */
  pushProtocolMessage(ev: ChatMessageEvent, receivedAtMs?: number): boolean {
    const timestampMs = this.resolveProtocolTimestampMs(ev.timeMs, receivedAtMs);
    return this.pushMessage(protocolEventToChatMessage(ev, timestampMs));
  }

  /**
   * Pushes an incoming chat/system message into the feed — accepts either an internal `ChatMessage`
   * or a finalized `@dp3/sim` wire `ChatMessageEvent` directly (zero glue for `main.ts`).
   * Sanitized, deduplicated by positive `id`, and strictly XSS-safe via `textContent`.
   */
  pushMessage(msg: ChatMessage | ChatMessageEvent, receivedAtMs?: number): boolean {
    if (isProtocolChatMessage(msg)) {
      return this.pushProtocolMessage(msg, receivedAtMs);
    }

    const text = sanitizeChatText(msg.text, this.maxLength);
    if (!text) return false;

    if (msg.id > 0 && this.seenIds.has(msg.id)) {
      return false;
    }
    if (msg.id > 0) {
      this.seenIds.add(msg.id);
    }

    const scope: ChatScope =
      msg.scope === 'team' || msg.scope === 'system' || msg.scope === 'all' ? msg.scope : 'all';
    const fallbackSender = scope === 'system' ? 'SYSTEM' : 'Player';
    const senderName = sanitizeChatText(msg.senderName, 24) || fallbackSender;
    const timestampMs =
      receivedAtMs !== undefined && Number.isFinite(receivedAtMs)
        ? receivedAtMs
        : Number.isFinite(msg.timestampMs)
          ? msg.timestampMs
          : this.nowFn();
    const rawColor = msg.teamColor as TeamColor | 'neutral' | undefined;
    const teamColor: TeamColor | undefined =
      rawColor && rawColor !== 'neutral' ? rawColor : undefined;

    const stored: ChatMessage = {
      id: msg.id,
      scope,
      ...(msg.senderId !== undefined ? { senderId: msg.senderId } : {}),
      senderName,
      senderTeam: msg.senderTeam,
      teamColor,
      text,
      timestampMs,
    };

    this.history.push(stored);
    if (this.history.length > CHAT_HISTORY_LIMIT) {
      const removed = this.history.shift();
      if (removed && removed.id > 0) {
        this.seenIds.delete(removed.id);
      }
    }

    this.needsRender = true;
    this.hasActiveVisibleLines = true;

    if (this.mounted) {
      this.renderFeed(this.nowFn());
    }
    return true;
  }

  private resolveProtocolTimestampMs(evTimeMs: number, receivedAtMs?: number): number {
    if (receivedAtMs !== undefined && Number.isFinite(receivedAtMs)) {
      return receivedAtMs;
    }
    const now = this.nowFn();
    if (!Number.isFinite(evTimeMs)) {
      return now;
    }
    const nowIsEpoch = now >= EPOCH_MS_THRESHOLD;
    const evIsEpoch = evTimeMs >= EPOCH_MS_THRESHOLD;
    if (nowIsEpoch !== evIsEpoch) {
      return now;
    }
    if (nowIsEpoch && Math.abs(now - evTimeMs) > MAX_CLOCK_SKEW_MS) {
      return now;
    }
    return evTimeMs;
  }

  /**
   * Returns up to `maxVisibleLines` (default 6) visible messages in chronological order
   * (oldest at top, newest at bottom) along with each line's fade opacity.
   */
  getVisibleMessages(nowMs?: number): VisibleChatMessage[] {
    if (this.history.length === 0) return [];
    const now = nowMs !== undefined && Number.isFinite(nowMs) ? nowMs : this.nowFn();
    const out: VisibleChatMessage[] = [];

    for (let i = this.history.length - 1; i >= 0 && out.length < this.maxVisibleLines; i--) {
      const m = this.history[i];
      const opacity = computeChatLineOpacity(now - m.timestampMs, this.fadeAfterMs, this.typing);
      if (opacity > 0.001) {
        out.push({ message: m, opacity });
      }
    }

    out.reverse();
    return out;
  }

  /**
   * Per-frame fade updater. Performs strictly **0 DOM reads/writes** when idle or unchanged!
   */
  update(nowMs?: number): boolean {
    if (!this.needsRender && !this.hasActiveVisibleLines && !this.typing) {
      return false;
    }

    const now = nowMs !== undefined && Number.isFinite(nowMs) ? nowMs : this.nowFn();
    if (!this.mounted) {
      const visible = this.getVisibleMessages(now);
      this.hasActiveVisibleLines = visible.length > 0;
      this.needsRender = false;
      return false;
    }

    return this.renderFeed(now);
  }

  /** Clears all chat messages and hides active rows cleanly. */
  clear(): void {
    this.history.length = 0;
    this.seenIds.clear();
    this.hasActiveVisibleLines = false;
    this.needsRender = true;
    if (this.mounted) {
      this.renderFeed(this.nowFn());
    } else {
      this.needsRender = false;
    }
  }

  /**
   * Mounts `#dp3-chat-hud` into `root` (or `document.body`), injecting fallback CSS once.
   * Safe no-op returning `null` in headless Node environments without `document`.
   */
  mount(root?: HTMLElement | null): HTMLDivElement | null {
    if (typeof document === 'undefined') return null;
    if (this.mounted && this.rootEl) {
      if (root && this.rootEl.parentElement !== root) {
        root.appendChild(this.rootEl);
      }
      return this.rootEl;
    }

    this.injectFallbackStyleOnce();

    const container = document.createElement('div');
    container.id = 'dp3-chat-hud';
    if (this.typing) container.classList.add('dp3-chat-typing');

    const feed = document.createElement('div');
    feed.id = 'dp3-chat-feed';
    feed.className = 'dp3-chat-feed';
    feed.setAttribute('aria-live', 'polite');

    // Preallocate pooled row DOM nodes once (strict textContent-only nodes, zero per-frame createElement!)
    this.pooledRows.length = 0;
    for (let i = 0; i < this.maxVisibleLines; i++) {
      const row = document.createElement('div');
      row.className = 'dp3-chat-line';
      row.style.display = 'none';

      const badge = document.createElement('span');
      badge.className = 'dp3-chat-badge';
      badge.style.display = 'none';

      const sender = document.createElement('span');
      sender.className = 'dp3-chat-sender';

      const text = document.createElement('span');
      text.className = 'dp3-chat-text';

      row.appendChild(badge);
      row.appendChild(sender);
      row.appendChild(text);
      feed.appendChild(row);

      this.pooledRows.push({
        row,
        badge,
        sender,
        text,
        lastMsgId: -1,
        lastOpacityKey: -1,
        visible: false,
      });
    }

    const inputRow = document.createElement('div');
    inputRow.id = 'dp3-chat-input-row';
    inputRow.className = 'dp3-chat-input-row';

    const prompt = document.createElement('span');
    prompt.id = 'dp3-chat-prompt';
    prompt.className = 'dp3-chat-prompt';
    prompt.textContent = this.inputScope === 'team' ? 'TEAM >' : 'ALL >';
    if (this.inputScope === 'team') prompt.classList.add('dp3-chat-prompt-team');

    const input = document.createElement('input');
    input.id = 'dp3-chat-input';
    input.className = 'dp3-chat-input';
    input.type = 'text';
    input.maxLength = this.maxLength;
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.value = this.draftText;
    input.addEventListener('keydown', this.onInputKeyDownBound);
    input.addEventListener('input', this.onInputChangeBound);

    inputRow.appendChild(prompt);
    inputRow.appendChild(input);
    container.appendChild(feed);
    container.appendChild(inputRow);

    const parent = root ?? document.body;
    if (parent) {
      parent.appendChild(container);
    }

    this.rootEl = container;
    this.feedEl = feed;
    this.promptEl = prompt;
    this.inputEl = input;
    this.mounted = true;

    if (this.history.length > 0 || this.typing) {
      this.needsRender = true;
      this.renderFeed(this.nowFn());
    }

    return container;
  }

  /** Cleanly unmounts DOM elements and listeners. */
  dispose(): void {
    if (this.typing) {
      this.typing = false;
      this.inputScope = null;
      this.onTypingChangeCb?.(false);
    }
    if (this.inputEl) {
      this.inputEl.removeEventListener('keydown', this.onInputKeyDownBound);
      this.inputEl.removeEventListener('input', this.onInputChangeBound);
    }
    if (this.rootEl && this.rootEl.parentElement) {
      this.rootEl.parentElement.removeChild(this.rootEl);
    }
    this.pooledRows.length = 0;
    this.rootEl = null;
    this.feedEl = null;
    this.promptEl = null;
    this.inputEl = null;
    this.mounted = false;
    this.needsRender = false;
    this.hasActiveVisibleLines = false;
    this.lastHandledEvent = null;
  }

  private injectFallbackStyleOnce(): void {
    if (typeof document === 'undefined' || !document.head) return;
    if (document.getElementById(CHAT_STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = CHAT_STYLE_ID;
    style.textContent = CHAT_FALLBACK_CSS;
    document.head.appendChild(style);
  }

  private renderFeed(nowMs: number): boolean {
    if (!this.feedEl) {
      this.needsRender = false;
      return false;
    }

    const visible = this.getVisibleMessages(nowMs);
    const visCount = visible.length;
    let mutated = false;

    for (let i = 0; i < this.pooledRows.length; i++) {
      const slot = this.pooledRows[i];
      if (i >= visCount) {
        if (slot.visible) {
          slot.row.style.display = 'none';
          slot.visible = false;
          slot.lastMsgId = -1;
          slot.lastOpacityKey = -1;
          mutated = true;
        }
        continue;
      }

      const item = visible[i];
      const msg = item.message;
      const opacityKey = Math.round(item.opacity * 100);

      if (!slot.visible) {
        slot.row.style.display = 'flex';
        slot.visible = true;
        mutated = true;
      }

      if (slot.lastMsgId !== msg.id || this.needsRender) {
        slot.lastMsgId = msg.id;
        const isSystem = msg.scope === 'system';
        const isTeam = msg.scope === 'team';
        slot.row.classList.toggle('dp3-chat-system', isSystem);
        slot.row.classList.toggle('dp3-chat-team', isTeam);

        if (isTeam) {
          slot.badge.style.display = 'inline-block';
          slot.badge.textContent = '[TEAM]';
          slot.badge.style.color = resolveChatTeamColorCss(msg.senderTeam, msg.teamColor);
        } else {
          slot.badge.style.display = 'none';
          slot.badge.textContent = '';
        }

        if (isSystem) {
          slot.sender.style.display = 'none';
          slot.sender.textContent = '';
          slot.text.textContent = msg.text;
        } else {
          slot.sender.style.display = 'inline';
          slot.sender.style.color = resolveChatTeamColorCss(msg.senderTeam, msg.teamColor);
          slot.sender.textContent = `${msg.senderName}:`;
          slot.text.textContent = msg.text;
        }
        mutated = true;
      }

      if (slot.lastOpacityKey !== opacityKey) {
        slot.lastOpacityKey = opacityKey;
        slot.row.style.opacity = (opacityKey / 100).toFixed(2);
        mutated = true;
      }
    }

    this.needsRender = false;
    this.hasActiveVisibleLines = visCount > 0;
    if (mutated) {
      this.domRenderCount++;
    }
    return mutated;
  }
}
