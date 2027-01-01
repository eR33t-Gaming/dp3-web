import {
  BinaryDecodeContext,
  ChatMessageEvent,
  ClientMessage,
  DEFAULT_ROOM_SETTINGS,
  DropItemKind,
  GameMode,
  MapVoteState,
  OP_BINARY_PONG,
  OP_BINARY_SNAPSHOT,
  OP_SERVER_PING,
  OP_TEAM_VOICE,
  PlayerInputPacket,
  RoomSettings,
  ScrimState,
  ServerMessage,
  SpectateMode,
  TeamId,
  VOICE_BYTES,
  WorldSnapshot,
  decodeBinarySnapshot,
  decodeServerPing,
  encodeBinaryInput,
  encodeBinaryPing,
  encodeClientPong,
} from '@dp3/sim';

export const DEFAULT_RECONNECT_BACKOFF_MS: readonly number[] = Object.freeze([
  600, 1200, 2400, 4000, 5000,
]);

export const DEFAULT_RECONNECT_JITTER_RATIO = 0.15;

export type NetConnectionState =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'exhausted'
  | 'disconnected';

export interface NetListeners {
  onOpen(): void;
  onClose(): void;
  onMessage(msg: ServerMessage): void;
  onSnapshot(snap: WorldSnapshot): void;
  onChat?(event: ChatMessageEvent): void;
  onVoice?(speakerId: string, bytes: Uint8Array): void;
  onReconnecting?(attempt: number, maxAttempts: number, nextRetryMs: number): void;
  onReconnected?(): void;
  onReconnectExhausted?(): void;
}

export interface NetReconnectConfig {
  /** Enable automatic bounded exponential-backoff reconnect on unexpected close (default `true`). */
  enabled?: boolean;
  /** Backoff delay ladder in ms per attempt (default `[600, 1200, 2400, 4000, 5000]`). */
  backoffMs?: readonly number[];
  /** Maximum reconnect attempts before firing `onReconnectExhausted` (defaults to ladder length = `5`). */
  maxAttempts?: number;
  /** Symmetric fractional jitter `±ratio` (default `0.15`; set `0` for deterministic tests). */
  jitterRatio?: number;
  /** Optional random source in `[0, 1)` for deterministic jitter testing. */
  random?: () => number;
  /** Optional timer hooks for deterministic headless testing. */
  setTimeoutFn?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (id: ReturnType<typeof setTimeout>) => void;
  setIntervalFn?: (cb: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearIntervalFn?: (id: ReturnType<typeof setInterval>) => void;
  /** Optional WebSocket URL override or factory for headless Node testing. */
  url?: string;
  createWebSocket?: (url: string) => WebSocket;
}

export interface NetDiagnostics {
  binaryActive: boolean;
  netKbps: number;
  jitterMs: number;
  rttMs: number;
  snapHz: number;
}

function getWsOpenState(): number {
  return typeof WebSocket !== 'undefined' && typeof WebSocket.OPEN === 'number' ? WebSocket.OPEN : 1;
}

function safePerfNow(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

/**
 * Computes bounded exponential-backoff reconnect delay for 0-based attempt index with optional symmetric jitter.
 */
export function computeReconnectDelayMs(
  attemptIndexZeroBased: number,
  backoffMs: readonly number[] = DEFAULT_RECONNECT_BACKOFF_MS,
  jitterRatio = DEFAULT_RECONNECT_JITTER_RATIO,
  random: () => number = Math.random,
): number {
  const ladder = backoffMs.length > 0 ? backoffMs : DEFAULT_RECONNECT_BACKOFF_MS;
  const idx = Math.max(0, Math.min(ladder.length - 1, Math.floor(attemptIndexZeroBased)));
  const base = Math.max(0, ladder[idx]);
  const ratio = Number.isFinite(jitterRatio) ? Math.max(0, Math.min(0.5, jitterRatio)) : 0;
  if (ratio <= 0 || base <= 0) return Math.round(base);
  const rawRand = random();
  const unit = Number.isFinite(rawRand) ? Math.max(0, Math.min(1, rawRand)) : 0.5;
  const factor = 1 + (unit * 2 - 1) * ratio;
  return Math.max(1, Math.round(base * factor));
}

/**
 * Dual-Mode Zero-GC 64Hz Binary Transport Adapter with Seamless Auto-Reconnect:
 *  - Negotiates `binary: true` on join -> receives full 64Hz ~370B binary snapshots
 *    decoded into ONE reusable WorldSnapshot (0 GC parse spikes!) + dirty-versioned `meta` JSON.
 *  - Sends 20-byte binary `OP_BINARY_INPUT` (including throwGrenade bit 16 & throwSmoke bit 32) and
 *    11-byte binary `OP_BINARY_PING` (syncing live RTT into server `SimPlayer.pingMs`).
 *  - Tracks live RTT, inter-packet jitter (ms) for adaptive interpolation, Net KB/s, and Snap Hz.
 *  - Automatically recovers from brief Wi-Fi blips & EC2 deploy restarts via bounded exponential
 *    backoff (`600 -> 1200 -> 2400 -> 4000 -> 5000ms`), while explicit `disconnect()` cancels
 *    all reconnect timers immediately.
 */
export class Dp3NetClient {
  private rejoinTicket: string | undefined;

  // Tab-scoped, one-use score recovery only. Discord sign-in is a separate HttpOnly cookie.
  private tabTicket(value?: string): string | undefined {
    if (value) this.rejoinTicket = value;
    try {
      if (value) globalThis.sessionStorage?.setItem('dp3.rejoin', value);
      else this.rejoinTicket ??= globalThis.sessionStorage?.getItem('dp3.rejoin') ?? undefined;
    } catch {
      // Private browsing can deny storage. In-memory reconnects still work.
    }
    return this.rejoinTicket;
  }

  private ws: WebSocket | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private warmupPingTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingJoinMsg: Extract<ClientMessage, { type: 'join' }> | null = null;
  private pendingCreateScrimMsg: Extract<ClientMessage, { type: 'create_scrim' }> | null = null;

  private readonly reconnectEnabled: boolean;
  private readonly backoffMs: readonly number[];
  private readonly maxReconnectAttempts: number;
  private readonly jitterRatio: number;
  private readonly randomFn: () => number;
  private readonly setTimeoutFn: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimeoutFn: (id: ReturnType<typeof setTimeout>) => void;
  private readonly setIntervalFn: (cb: () => void, ms: number) => ReturnType<typeof setInterval>;
  private readonly clearIntervalFn: (id: ReturnType<typeof setInterval>) => void;
  private readonly explicitUrl?: string;
  private readonly createWebSocketFn?: (url: string) => WebSocket;

  private connectionState: NetConnectionState = 'idle';
  private intentionalDisconnect = false;
  private hasEverOpened = false;
  private reconnectAttempts = 0;
  private awaitingRecoveryConfirm = false;

  rttMs = 0;
  jitterMs = 2;
  netKbps = 0;
  snapHz = 0;
  binaryActive = false;
  roomSettings: RoomSettings = { ...DEFAULT_ROOM_SETTINGS };
  private latestVoteState: MapVoteState | null = null;

  private bytesInWindow = 0;
  private bwWindowStartMs = safePerfNow();
  private snapsInWindow = 0;
  private snapWindowStartMs = safePerfNow();
  private lastSnapArrivalMs = 0;

  private readonly decodeCtx: BinaryDecodeContext = {
    slotToPlayer: new Map(),
    flagIds: [],
    platIds: [],
    doorIds: [],
    breakableIds: [],
    roomId: 'room-1',
    mapName: 'pbcup',
    mapTitle: 'DP3',
    mode: 'ctf',
    activeTeamCount: 2,
    teamColors: { 1: 'purple', 2: 'blue' },
    settings: { ...DEFAULT_ROOM_SETTINGS },
    matchOver: false,
    voteState: null,
    mvpId: null,
    scrim: undefined,
  };

  private readonly pooledSnap: WorldSnapshot = {
    tick: 0,
    serverTimeMs: 0,
    roomId: 'room-1',
    mapName: 'pbcup',
    mapTitle: 'DP3',
    mode: 'ctf',
    roundNumber: 1,
    roundState: 'active',
    roundTimerMs: 0,
    activeTeamCount: 2,
    scores: { 1: 0, 2: 0 },
    teamColors: { 1: 'purple', 2: 'blue' },
    aliveCounts: { 1: 0, 2: 0 },
    matchTimeRemainingMs: undefined,
    roundCountdownMs: 0,
    mvpId: null,
    players: [],
    projectiles: [],
    flags: [],
    splats: [],
    grenadeEvents: [],
    smokeClouds: [],
    plats: [],
    droppedItems: [],
    doors: [],
    breakables: [],
    shatterEvents: [],
    shotEvents: [],
    matchOver: false,
    voteState: null,
    scrim: undefined,
    kills: [],
    announcements: [],
    rooms: [],
    settings: { ...DEFAULT_ROOM_SETTINGS },
  };

  constructor(
    private readonly listeners: NetListeners,
    reconnectConfig?: NetReconnectConfig,
  ) {
    this.reconnectEnabled = reconnectConfig?.enabled !== false;
    this.backoffMs =
      reconnectConfig?.backoffMs && reconnectConfig.backoffMs.length > 0
        ? Object.freeze([...reconnectConfig.backoffMs])
        : DEFAULT_RECONNECT_BACKOFF_MS;
    this.maxReconnectAttempts =
      typeof reconnectConfig?.maxAttempts === 'number' &&
      Number.isFinite(reconnectConfig.maxAttempts) &&
      reconnectConfig.maxAttempts >= 0
        ? Math.floor(reconnectConfig.maxAttempts)
        : this.backoffMs.length;
    this.jitterRatio =
      typeof reconnectConfig?.jitterRatio === 'number' && Number.isFinite(reconnectConfig.jitterRatio)
        ? Math.max(0, Math.min(0.5, reconnectConfig.jitterRatio))
        : DEFAULT_RECONNECT_JITTER_RATIO;
    this.randomFn = reconnectConfig?.random ?? Math.random;
    this.setTimeoutFn =
      reconnectConfig?.setTimeoutFn ??
      ((cb, ms) =>
        typeof window !== 'undefined' && typeof window.setTimeout === 'function'
          ? (window.setTimeout(cb, ms) as unknown as ReturnType<typeof setTimeout>)
          : setTimeout(cb, ms));
    this.clearTimeoutFn =
      reconnectConfig?.clearTimeoutFn ??
      ((id) => {
        if (typeof window !== 'undefined' && typeof window.clearTimeout === 'function') {
          window.clearTimeout(id as unknown as number);
        } else {
          clearTimeout(id);
        }
      });
    this.setIntervalFn =
      reconnectConfig?.setIntervalFn ??
      ((cb, ms) =>
        typeof window !== 'undefined' && typeof window.setInterval === 'function'
          ? (window.setInterval(cb, ms) as unknown as ReturnType<typeof setInterval>)
          : setInterval(cb, ms));
    this.clearIntervalFn =
      reconnectConfig?.clearIntervalFn ??
      ((id) => {
        if (typeof window !== 'undefined' && typeof window.clearInterval === 'function') {
          window.clearInterval(id as unknown as number);
        } else {
          clearInterval(id);
        }
      });
    this.explicitUrl = reconnectConfig?.url;
    this.createWebSocketFn = reconnectConfig?.createWebSocket;
  }

  getDiagnostics(): NetDiagnostics {
    return {
      binaryActive: this.binaryActive,
      netKbps: this.netKbps,
      jitterMs: this.jitterMs,
      rttMs: this.rttMs,
      snapHz: this.snapHz,
    };
  }

  getConnectionState(): NetConnectionState {
    return this.connectionState;
  }

  getReconnectAttempts(): number {
    return this.reconnectAttempts;
  }

  getMaxReconnectAttempts(): number {
    return this.maxReconnectAttempts;
  }

  isReconnecting(): boolean {
    return this.connectionState === 'reconnecting';
  }

  getRoomSettings(): RoomSettings {
    return { ...this.roomSettings };
  }

  getVoteState(): MapVoteState | null {
    return this.latestVoteState;
  }

  updateRoomSettings(settings: Partial<RoomSettings>): void {
    this.send({ type: 'update_settings', settings });
  }

  castVote(
    choice: string | number | { mapName?: string; candidateIndex?: number; accept?: boolean },
  ): void {
    if (typeof choice === 'string') {
      this.send({ type: 'cast_vote', mapName: choice });
    } else if (typeof choice === 'number') {
      this.send({ type: 'cast_vote', candidateIndex: choice });
    } else {
      this.send({ type: 'cast_vote', ...choice });
    }
  }

  voteYesNo(accept: boolean): void {
    this.send({ type: 'cast_vote', accept: Boolean(accept) });
  }

  callVote(kind: 'map' | 'mode' | 'preset', value: string): void {
    this.send({ type: 'callvote', kind, value });
  }

  cycleSpectate(dir: 1 | -1 = 1): void {
    this.send({ type: 'spectate_cycle', dir });
  }

  setSpectateMode(mode?: SpectateMode): void {
    this.send({ type: 'spectate_mode', mode });
  }

  sendChat(scope: 'all' | 'team', text: string): void {
    const clean = text.trim();
    if (!clean) return;
    this.send({ type: 'chat', scope, text: clean });
  }

  joinTeam(team: 0 | TeamId | 'auto'): void {
    this.send({ type: 'join_team', team });
  }

  dropItem(kind: DropItemKind): void {
    this.send({ type: 'drop_item', kind });
  }

  emptyCo2(): void {
    this.send({ type: 'empty_co2' });
  }

  isConnected(): boolean {
    return Boolean(this.ws && this.ws.readyState === getWsOpenState());
  }

  createScrim(opts?: { name?: string; slug?: string; mapName?: string; mode?: GameMode; botsEnabled?: boolean }): void {
    this.send({
      type: 'create_scrim',
      ...(opts?.name ? { name: opts.name, binary: true, longRespawns: true } : {}),
      ...(opts?.slug ? { slug: opts.slug } : {}),
      ...(opts?.mapName ? { mapName: opts.mapName } : {}),
      ...(opts?.mode ? { mode: opts.mode } : {}),
      ...(opts?.botsEnabled !== undefined ? { botsEnabled: opts.botsEnabled } : {}),
    });
  }

  setScrimReady(ready: boolean): void {
    this.send({ type: 'scrim_ready', ready: Boolean(ready) });
  }

  updateScrimConfig(patch: {
    botsEnabled?: boolean;
    teamsLocked?: boolean;
    readyRequired?: boolean;
    halftimeAtScore?: number;
    swapSides?: boolean;
    startNow?: boolean;
    resetWarmup?: boolean;
  }): void {
    this.send({ type: 'scrim_config', ...patch });
  }

  leaveRoom(): void {
    this.pendingJoinMsg = null;
    this.pendingCreateScrimMsg = null;
    this.send({ type: 'leave_room' });
  }

  /** Cancels any scheduled reconnect retry timer without altering an open socket. */
  cancelReconnect(): void {
    if (this.reconnectTimer !== null) {
      this.clearTimeoutFn(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.connectionState === 'reconnecting') {
      this.connectionState = 'disconnected';
    }
  }

  /**
   * Explicitly closes the transport and suppresses automatic reconnect retries.
   * Safe to call on intentional Leave Match, Exit, or page teardown.
   */
  disconnect(): void {
    this.intentionalDisconnect = true;
    this.cancelReconnect();
    this.clearPingTimers();
    this.pendingJoinMsg = null;
    this.pendingCreateScrimMsg = null;
    this.reconnectAttempts = 0;
    this.awaitingRecoveryConfirm = false;
    this.binaryActive = false;
    this.snapHz = 0;
    this.netKbps = 0;
    this.latestVoteState = null;
    this.connectionState = 'disconnected';

    const activeWs = this.ws;
    this.ws = null;
    if (activeWs && typeof activeWs.close === 'function') {
      try {
        activeWs.close();
      } catch {
        // Ignore close errors on already-closing sockets
      }
    }
  }

  connect(): void {
    this.intentionalDisconnect = false;
    this.cancelReconnect();
    this.reconnectAttempts = 0;
    this.awaitingRecoveryConfirm = false;
    this.openSocket(false);
  }

  private resolveWsUrl(): string {
    if (this.explicitUrl) return this.explicitUrl;
    const proto =
      typeof window !== 'undefined' && window.location?.protocol === 'https:' ? 'wss:' : 'ws:';
    const host =
      typeof window !== 'undefined' && window.location?.host
        ? window.location.host
        : '127.0.0.1:5173';
    return `${proto}//${host}/ws`;
  }

  private clearPingTimers(): void {
    if (this.pingTimer !== null) {
      this.clearIntervalFn(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.warmupPingTimer !== null) {
      this.clearTimeoutFn(this.warmupPingTimer);
      this.warmupPingTimer = null;
    }
  }

  private confirmRecoveredSession(): void {
    if (this.awaitingRecoveryConfirm) {
      this.awaitingRecoveryConfirm = false;
      this.reconnectAttempts = 0;
      this.listeners.onReconnected?.();
    } else if (this.reconnectAttempts > 0) {
      this.reconnectAttempts = 0;
    }
  }

  private openSocket(isReconnectAttempt: boolean): void {
    // Detach any prior socket before creating a new one so stale close events are ignored
    const priorWs = this.ws;
    this.ws = null;
    this.clearPingTimers();
    if (priorWs && typeof priorWs.close === 'function') {
      try {
        priorWs.close();
      } catch {
        // Ignore errors closing replaced socket
      }
    }

    this.connectionState = isReconnectAttempt ? 'reconnecting' : 'connecting';
    const url = this.resolveWsUrl();
    const socket = this.createWebSocketFn ? this.createWebSocketFn(url) : new WebSocket(url);
    socket.binaryType = 'arraybuffer';
    this.ws = socket;

    socket.addEventListener('open', () => {
      if (this.ws !== socket || this.intentionalDisconnect) return;
      const now = safePerfNow();
      this.bytesInWindow = 0;
      this.bwWindowStartMs = now;
      this.snapsInWindow = 0;
      this.snapWindowStartMs = now;
      this.lastSnapArrivalMs = 0;
      this.connectionState = 'connected';

      const recoveredFromDrop = isReconnectAttempt && this.hasEverOpened;
      this.hasEverOpened = true;
      if (recoveredFromDrop) {
        // Hold counter reset & onReconnected until server confirms session via welcome or snapshot
        this.awaitingRecoveryConfirm = true;
      } else {
        this.awaitingRecoveryConfirm = false;
        this.reconnectAttempts = 0;
      }

      this.listeners.onOpen();
      if (this.pendingJoinMsg) {
        const queued = this.pendingJoinMsg;
        this.pendingJoinMsg = null;
        this.send(queued);
      }
      if (this.pendingCreateScrimMsg) {
        const queuedScrim = this.pendingCreateScrimMsg;
        this.pendingCreateScrimMsg = null;
        this.send(queuedScrim);
      }
      this.sendPing();
      this.pingTimer = this.setIntervalFn(() => {
        this.sendPing();
      }, 2000);
    });

    socket.addEventListener('message', (ev) => {
      if (this.ws !== socket || this.intentionalDisconnect) return;
      const now = safePerfNow();
      if (ev.data instanceof ArrayBuffer) {
        this.recordBytes(ev.data.byteLength, now);
        const bytes = new Uint8Array(ev.data);
        if (bytes.byteLength < 1) return;
        const op = bytes[0];
        if (op === OP_BINARY_SNAPSHOT) {
          this.binaryActive = true;
          this.confirmRecoveredSession();
          this.recordSnapArrival(now);
          decodeBinarySnapshot(bytes, this.decodeCtx, this.pooledSnap);
          this.listeners.onSnapshot(this.pooledSnap);
        } else if (op === OP_TEAM_VOICE && bytes.length === VOICE_BYTES) {
          const speaker = this.decodeCtx.slotToPlayer.get(bytes[2] | (bytes[3] << 8));
          if (speaker && !speaker.isBot && !speaker.isSpectator && speaker.team === bytes[1]) {
            this.listeners.onVoice?.(speaker.id, bytes);
          }
        } else if (op === OP_BINARY_PONG && bytes.byteLength >= 17) {
          const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
          this.rttMs = Math.max(0, Math.round(now - dv.getFloat64(1, true)));
        } else if (op === OP_SERVER_PING && bytes.byteLength >= 5) {
          // Immediately echo server-initiated RTT challenge nonce
          const { nonce } = decodeServerPing(bytes);
          this.sendBinary(encodeClientPong(nonce, now));
        }
        return;
      }

      const str = String(ev.data);
      this.recordBytes(str.length, now);
      try {
        const msg = JSON.parse(str) as ServerMessage;
        if (msg.type === 'pong') {
          this.rttMs = Math.max(0, Math.round(now - msg.clientTimeMs));
        } else if (msg.type === 'server_ping') {
          this.send({ type: 'server_pong', nonce: msg.nonce });
        } else if (msg.type === 'welcome') {
          if (msg.rejoinTicket) {
            this.tabTicket(msg.rejoinTicket);
            delete msg.rejoinTicket;
          }
          this.decodeCtx.slotToPlayer.clear();
          this.binaryActive = Boolean(msg.binaryEnabled);
          this.confirmRecoveredSession();
          this.latestVoteState = null;
          this.decodeCtx.activeTeamCount = 2;
          this.decodeCtx.doorIds = [];
          this.decodeCtx.breakableIds = [];
          this.decodeCtx.matchOver = false;
          this.decodeCtx.voteState = null;
          this.decodeCtx.mvpId = null;
          this.decodeCtx.scrim = msg.scrim ? { ...msg.scrim, readyPlayerIds: [...msg.scrim.readyPlayerIds] } : undefined;
          this.pooledSnap.activeTeamCount = 2;
          this.pooledSnap.matchOver = false;
          this.pooledSnap.medals = undefined;
          this.pooledSnap.voteState = null;
          this.pooledSnap.mvpId = null;
          this.pooledSnap.scrim = this.decodeCtx.scrim;
          if (this.pooledSnap.droppedItems) this.pooledSnap.droppedItems.length = 0;
          if (this.pooledSnap.doors) this.pooledSnap.doors.length = 0;
          if (this.pooledSnap.breakables) this.pooledSnap.breakables.length = 0;
          if (this.pooledSnap.shatterEvents) this.pooledSnap.shatterEvents.length = 0;
          if (msg.settings) {
            this.roomSettings = { ...msg.settings };
            this.decodeCtx.settings = { ...msg.settings };
            this.pooledSnap.settings = { ...msg.settings };
          }
          this.sendPing();
          if (this.warmupPingTimer !== null) this.clearTimeoutFn(this.warmupPingTimer);
          this.warmupPingTimer = this.setTimeoutFn(() => {
            this.warmupPingTimer = null;
            this.sendPing();
          }, 300);
        } else if (msg.type === 'meta') {
          this.decodeCtx.roomId = msg.roomId;
          this.decodeCtx.mapName = msg.mapName;
          this.decodeCtx.mapTitle = msg.mapTitle;
          this.decodeCtx.mode = msg.mode;
          this.decodeCtx.activeTeamCount = msg.activeTeamCount ?? 2;
          this.decodeCtx.teamColors = { ...msg.teamColors };
          if (msg.settings) {
            this.roomSettings = { ...msg.settings };
            this.decodeCtx.settings = { ...msg.settings };
            this.pooledSnap.settings = { ...msg.settings };
          }
          this.decodeCtx.flagIds = msg.flagIds;
          this.decodeCtx.platIds = msg.platIds ?? [];
          this.decodeCtx.doorIds = msg.doorIds ?? [];
          this.decodeCtx.breakableIds = msg.breakableIds ?? [];
          this.decodeCtx.pickupMask = msg.pickupMask;
          this.decodeCtx.matchOver = Boolean(msg.matchOver);
          this.decodeCtx.voteState = msg.voteState ?? null;
          this.decodeCtx.mvpId = msg.mvpId ?? null;
          this.decodeCtx.scrim = msg.scrim ? { ...msg.scrim, readyPlayerIds: [...msg.scrim.readyPlayerIds] } : undefined;
          this.latestVoteState = msg.voteState ?? null;
          this.decodeCtx.slotToPlayer.clear();
          for (const r of msg.roster) {
            this.decodeCtx.slotToPlayer.set(r.slot, r);
          }
          this.pooledSnap.activeTeamCount = msg.activeTeamCount ?? 2;
          if (msg.aliveCounts) this.pooledSnap.aliveCounts = { ...msg.aliveCounts };
          if (msg.matchTimeRemainingMs !== undefined) {
            this.pooledSnap.matchTimeRemainingMs = msg.matchTimeRemainingMs;
          }
          if (msg.roundCountdownMs !== undefined) {
            this.pooledSnap.roundCountdownMs = msg.roundCountdownMs;
          }
          this.pooledSnap.mvpId = msg.mvpId ?? null;
          this.pooledSnap.scrim = this.decodeCtx.scrim;
          this.pooledSnap.kills = msg.kills;
          this.pooledSnap.medals = msg.medals;
          this.pooledSnap.announcements = msg.announcements;
          this.pooledSnap.rooms = msg.rooms;
          this.pooledSnap.pickupMask = msg.pickupMask;
          this.pooledSnap.matchOver = Boolean(msg.matchOver);
          this.pooledSnap.voteState = msg.voteState ?? null;
        } else if (msg.type === 'chat') {
          this.listeners.onChat?.(msg.event);
        } else if (msg.type === 'snapshot') {
          this.confirmRecoveredSession();
          this.recordSnapArrival(now);
          if (msg.snapshot.settings) {
            this.roomSettings = { ...msg.snapshot.settings };
          }
          this.latestVoteState = msg.snapshot.voteState ?? null;
          this.listeners.onSnapshot(msg.snapshot);
        }
        this.listeners.onMessage(msg);
      } catch {
        // Ignore malformed frame
      }
    });

    socket.addEventListener('close', () => {
      if (this.ws !== socket) return;
      this.ws = null;
      this.clearPingTimers();
      this.binaryActive = false;
      this.snapHz = 0;
      this.netKbps = 0;
      this.latestVoteState = null;

      if (this.intentionalDisconnect) {
        this.connectionState = 'disconnected';
        return;
      }

      this.listeners.onClose();

      if (!this.reconnectEnabled || this.maxReconnectAttempts <= 0) {
        this.connectionState = 'disconnected';
        return;
      }

      if (this.reconnectAttempts < this.maxReconnectAttempts) {
        const attemptNum = this.reconnectAttempts + 1;
        this.reconnectAttempts = attemptNum;
        this.connectionState = 'reconnecting';
        const delayMs = computeReconnectDelayMs(
          attemptNum - 1,
          this.backoffMs,
          this.jitterRatio,
          this.randomFn,
        );
        this.listeners.onReconnecting?.(attemptNum, this.maxReconnectAttempts, delayMs);
        this.reconnectTimer = this.setTimeoutFn(() => {
          this.reconnectTimer = null;
          if (this.intentionalDisconnect) return;
          this.openSocket(true);
        }, delayMs);
      } else {
        this.awaitingRecoveryConfirm = false;
        this.connectionState = 'exhausted';
        this.listeners.onReconnectExhausted?.();
      }
    });
  }

  private sendPing(): void {
    const now = safePerfNow();
    if (this.binaryActive) {
      this.sendBinary(encodeBinaryPing(now));
    } else {
      this.send({ type: 'ping', clientTimeMs: now });
    }
  }

  private recordBytes(len: number, now: number): void {
    this.bytesInWindow += len;
    const elapsed = now - this.bwWindowStartMs;
    if (elapsed >= 500) {
      this.netKbps = (this.bytesInWindow / elapsed) * (1000 / 1024);
      this.bytesInWindow = 0;
      this.bwWindowStartMs = now;
    }
  }

  private recordSnapArrival(now: number): void {
    this.snapsInWindow++;
    const snapElapsed = now - this.snapWindowStartMs;
    if (snapElapsed >= 500) {
      this.snapHz = Math.round((this.snapsInWindow * 1000) / snapElapsed);
      this.snapsInWindow = 0;
      this.snapWindowStartMs = now;
    }

    if (this.lastSnapArrivalMs > 0) {
      const delta = now - this.lastSnapArrivalMs;
      const expected = this.binaryActive ? 15.625 : 31.25;
      const err = Math.abs(delta - expected);
      this.jitterMs = this.jitterMs * 0.88 + Math.min(40, err) * 0.12;
    }
    this.lastSnapArrivalMs = now;
  }

  sendInput(input: PlayerInputPacket): void {
    if (this.ws && this.ws.readyState === getWsOpenState()) {
      if (this.binaryActive) {
        this.ws.send(encodeBinaryInput(input));
      } else {
        this.ws.send(JSON.stringify({ type: 'input', input }));
      }
    }
  }

  sendBinary(bytes: Uint8Array): void {
    if (this.ws && this.ws.readyState === getWsOpenState()) {
      if (bytes[0] === OP_TEAM_VOICE && this.ws.bufferedAmount > 2048) return;
      this.ws.send(bytes);
    }
  }

  send(msg: ClientMessage): void {
    if (this.ws && this.ws.readyState === getWsOpenState()) {
      const ticket = (msg.type === 'join' && !msg.createNew) || msg.type === 'create_scrim' ? this.tabTicket() : undefined;
      this.ws.send(JSON.stringify(ticket ? { ...msg, rejoinTicket: ticket } : msg));
      return;
    }
    // P1-04: Queue pre-open join / create_scrim requests so early clicks never silently drop!
    if (msg.type === 'join') {
      this.pendingJoinMsg = msg;
    } else if (msg.type === 'create_scrim') {
      this.pendingCreateScrimMsg = msg;
    }
  }
}
