import {
  BinaryDecodeContext,
  ClientMessage,
  DEFAULT_ROOM_SETTINGS,
  MapVoteState,
  OP_BINARY_PONG,
  OP_BINARY_SNAPSHOT,
  OP_SERVER_PING,
  PlayerInputPacket,
  RoomSettings,
  ServerMessage,
  SpectateMode,
  WorldSnapshot,
  decodeBinarySnapshot,
  decodeServerPing,
  encodeBinaryInput,
  encodeBinaryPing,
  encodeClientPong,
} from '@dp3/sim';

export interface NetListeners {
  onOpen(): void;
  onClose(): void;
  onMessage(msg: ServerMessage): void;
  onSnapshot(snap: WorldSnapshot): void;
}

export interface NetDiagnostics {
  binaryActive: boolean;
  netKbps: number;
  jitterMs: number;
  rttMs: number;
  snapHz: number;
}

/**
 * Dual-Mode Zero-GC 64Hz Binary Transport Adapter:
 *  - Negotiates `binary: true` on join -> receives full 64Hz ~370B binary snapshots
 *    decoded into ONE reusable WorldSnapshot (0 GC parse spikes!) + dirty-versioned `meta` JSON.
 *  - Sends 20-byte binary `OP_BINARY_INPUT` (including throwGrenade bit 16 & throwSmoke bit 32) and
 *    11-byte binary `OP_BINARY_PING` (syncing live RTT into server `SimPlayer.pingMs`).
 *  - Tracks live RTT, inter-packet jitter (ms) for adaptive interpolation, Net KB/s, and Snap Hz.
 *  - Clean seam for WebTransport (HTTP/3 QUIC datagrams) on TLS `play.er33t.com`.
 */
export class Dp3NetClient {
  private ws: WebSocket | null = null;
  private pingTimer: number | null = null;
  private warmupPingTimer: number | null = null;

  rttMs = 0;
  jitterMs = 2;
  netKbps = 0;
  snapHz = 0;
  binaryActive = false;
  roomSettings: RoomSettings = { ...DEFAULT_ROOM_SETTINGS };
  private latestVoteState: MapVoteState | null = null;

  private bytesInWindow = 0;
  private bwWindowStartMs = performance.now();
  private snapsInWindow = 0;
  private snapWindowStartMs = performance.now();
  private lastSnapArrivalMs = 0;

  private readonly decodeCtx: BinaryDecodeContext = {
    slotToPlayer: new Map(),
    flagIds: [],
    platIds: [],
    roomId: 'room-1',
    mapName: 'pbcup',
    mapTitle: 'DP3',
    mode: 'ctf',
    teamColors: { 1: 'purple', 2: 'blue' },
    settings: { ...DEFAULT_ROOM_SETTINGS },
    matchOver: false,
    voteState: null,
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
    scores: { 1: 0, 2: 0 },
    teamColors: { 1: 'purple', 2: 'blue' },
    players: [],
    projectiles: [],
    flags: [],
    splats: [],
    grenadeEvents: [],
    smokeClouds: [],
    plats: [],
    shotEvents: [],
    matchOver: false,
    voteState: null,
    kills: [],
    announcements: [],
    rooms: [],
    settings: { ...DEFAULT_ROOM_SETTINGS },
  };

  constructor(private readonly listeners: NetListeners) {}

  getDiagnostics(): NetDiagnostics {
    return {
      binaryActive: this.binaryActive,
      netKbps: this.netKbps,
      jitterMs: this.jitterMs,
      rttMs: this.rttMs,
      snapHz: this.snapHz,
    };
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

  private sendPing(): void {
    const now = performance.now();
    if (this.binaryActive) {
      this.sendBinary(encodeBinaryPing(now));
    } else {
      this.send({ type: 'ping', clientTimeMs: now });
    }
  }

  connect(): void {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${window.location.host}/ws`;
    this.ws = new WebSocket(url);
    this.ws.binaryType = 'arraybuffer';

    this.ws.addEventListener('open', () => {
      const now = performance.now();
      this.bytesInWindow = 0;
      this.bwWindowStartMs = now;
      this.snapsInWindow = 0;
      this.snapWindowStartMs = now;
      this.lastSnapArrivalMs = 0;
      this.listeners.onOpen();
      this.sendPing();
      this.pingTimer = window.setInterval(() => {
        this.sendPing();
      }, 2000);
    });

    this.ws.addEventListener('message', (ev) => {
      const now = performance.now();
      if (ev.data instanceof ArrayBuffer) {
        this.recordBytes(ev.data.byteLength, now);
        const bytes = new Uint8Array(ev.data);
        if (bytes.byteLength < 1) return;
        const op = bytes[0];
        if (op === OP_BINARY_SNAPSHOT) {
          this.binaryActive = true;
          this.recordSnapArrival(now);
          decodeBinarySnapshot(bytes, this.decodeCtx, this.pooledSnap);
          this.listeners.onSnapshot(this.pooledSnap);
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
          this.binaryActive = Boolean(msg.binaryEnabled);
          this.latestVoteState = null;
          this.decodeCtx.matchOver = false;
          this.decodeCtx.voteState = null;
          this.pooledSnap.matchOver = false;
          this.pooledSnap.voteState = null;
          if (msg.settings) {
            this.roomSettings = { ...msg.settings };
            this.decodeCtx.settings = { ...msg.settings };
            this.pooledSnap.settings = { ...msg.settings };
          }
          this.sendPing();
          if (this.warmupPingTimer !== null) clearTimeout(this.warmupPingTimer);
          this.warmupPingTimer = window.setTimeout(() => {
            this.warmupPingTimer = null;
            this.sendPing();
          }, 300);
        } else if (msg.type === 'meta') {
          this.decodeCtx.roomId = msg.roomId;
          this.decodeCtx.mapName = msg.mapName;
          this.decodeCtx.mapTitle = msg.mapTitle;
          this.decodeCtx.mode = msg.mode;
          this.decodeCtx.teamColors = { ...msg.teamColors };
          if (msg.settings) {
            this.roomSettings = { ...msg.settings };
            this.decodeCtx.settings = { ...msg.settings };
            this.pooledSnap.settings = { ...msg.settings };
          }
          this.decodeCtx.flagIds = msg.flagIds;
          this.decodeCtx.platIds = msg.platIds ?? [];
          this.decodeCtx.pickupMask = msg.pickupMask;
          this.decodeCtx.matchOver = Boolean(msg.matchOver);
          this.decodeCtx.voteState = msg.voteState ?? null;
          this.latestVoteState = msg.voteState ?? null;
          this.decodeCtx.slotToPlayer.clear();
          for (const r of msg.roster) {
            this.decodeCtx.slotToPlayer.set(r.slot, r);
          }
          this.pooledSnap.kills = msg.kills;
          this.pooledSnap.announcements = msg.announcements;
          this.pooledSnap.rooms = msg.rooms;
          this.pooledSnap.pickupMask = msg.pickupMask;
          this.pooledSnap.matchOver = Boolean(msg.matchOver);
          this.pooledSnap.voteState = msg.voteState ?? null;
        } else if (msg.type === 'snapshot') {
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

    this.ws.addEventListener('close', () => {
      if (this.pingTimer !== null) {
        clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      if (this.warmupPingTimer !== null) {
        clearTimeout(this.warmupPingTimer);
        this.warmupPingTimer = null;
      }
      this.binaryActive = false;
      this.snapHz = 0;
      this.netKbps = 0;
      this.latestVoteState = null;
      this.listeners.onClose();
    });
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
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      if (this.binaryActive) {
        this.ws.send(encodeBinaryInput(input));
      } else {
        this.ws.send(JSON.stringify({ type: 'input', input }));
      }
    }
  }

  sendBinary(bytes: Uint8Array): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(bytes);
    }
  }

  send(msg: ClientMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }
}
