import { TeamColor, TeamColorsMap, TeamId } from '@dp3/bsp';
import {
  BinaryDecodeContext,
  GameMode,
  LagCompMode,
  PhysicsPresetId,
  RosterSlotMeta,
  RulesetId,
  WorldSnapshot,
  decodeBinarySnapshot,
  normalizeRoomSettings,
} from '@dp3/sim';

export const DEMO_MAGIC = 'DP3D';
export const DEMO_FORMAT_VERSION = 1;
export const DEFAULT_KEYFRAME_INTERVAL = 32;
export const DEMO_FLAG_HAS_KEYFRAME_INDEX = 1 << 0;

export const DEMO_HEADER_PREFIX_BYTES = 20;
export const DEMO_KEYFRAME_ENTRY_BYTES = 12;
export const DEMO_FRAME_HEADER_BYTES = 12;

const MAGIC_B0 = 0x44; // 'D'
const MAGIC_B1 = 0x50; // 'P'
const MAGIC_B2 = 0x33; // '3'
const MAGIC_B3 = 0x44; // 'D'

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

export type DemoMarkerKind = 'elim' | 'capture' | 'grab' | 'round';

export interface DemoMarker {
  timeMs: number;
  tick: number;
  frameIndex: number;
  kind: DemoMarkerKind;
  label: string;
  team?: TeamId;
  actorId?: string;
}

export type DemoSourceFormat = 'dp3demo' | 'dm2';

export interface Dm2HeaderStats {
  protocol: number;
  packetCount: number;
  rawFrameCount: number;
  desyncCount: number;
}

export interface DemoHeader {
  formatVersion: 1;
  recordedAtIso: string;
  roomId: string;
  mapName: string;
  mapTitle: string;
  mode: GameMode;
  ruleset: RulesetId;
  physicsPreset: PhysicsPresetId;
  lagCompMode: LagCompMode;
  tickRate: number;
  activeTeamCount?: 2 | 4;
  teamColors: TeamColorsMap;
  /** All distinct team colors present in 2-team or 4-team classic DP2 demos (optional). */
  allTeamColors?: TeamColor[];
  flagIds: string[];
  platIds: string[];
  roster: RosterSlotMeta[];
  localPlayerId: string | null;
  durationMs: number;
  startTimeMs: number;
  markers: DemoMarker[];
  isHighlight?: boolean;
  /** Origin container format (`'dp3demo'` default, or `'dm2'` when converted from classic Protocol-34). */
  sourceFormat?: DemoSourceFormat;
  /** Optional original filename when loaded from disk or server catalog. */
  sourceFilename?: string;
  /** Optional classic Protocol-34 `.dm2` decode summary. */
  dm2Stats?: Dm2HeaderStats;
}

export interface DemoKeyframeEntry {
  frameIndex: number;
  timeMs: number;
  byteOffset: number;
}

export interface DemoFrameRecord {
  timeMs: number;
  tick: number;
  payload: Uint8Array;
}

export interface ParsedDemo {
  header: DemoHeader;
  frames: DemoFrameRecord[];
  keyframes: DemoKeyframeEntry[];
  totalBytes: number;
}

function toUint32Ms(v: number): number {
  if (!Number.isFinite(v) || v <= 0) return 0;
  const rounded = Math.round(v);
  return rounded >= 0xffffffff ? 0xffffffff : rounded >>> 0;
}

/**
 * Encodes a versioned `.dp3demo` little-endian binary container:
 * - 20-byte prefix (`DP3D`, uint16 version=1, uint16 flags, uint32 headerByteLen,
 *   uint32 frameCount, uint32 keyframeCount)
 * - UTF-8 JSON `DemoHeader`
 * - Keyframe index table (`keyframeCount * 12` bytes) for O(1) direct byte seek
 * - Packed frame stream (`uint32 timeMs, uint32 tick, uint32 payloadByteLen, payload[]`)
 */
export function encodeDemoContainer(
  header: DemoHeader,
  frames: readonly DemoFrameRecord[],
  keyframeInterval = DEFAULT_KEYFRAME_INTERVAL,
): Uint8Array {
  const interval =
    Number.isFinite(keyframeInterval) && keyframeInterval >= 1
      ? Math.floor(keyframeInterval)
      : DEFAULT_KEYFRAME_INTERVAL;

  const normalizedHeader: DemoHeader = {
    ...header,
    formatVersion: DEMO_FORMAT_VERSION,
  };
  const headerBytes = UTF8_ENCODER.encode(JSON.stringify(normalizedHeader));

  const frameCount = frames.length;
  const keyframes: DemoKeyframeEntry[] = [];
  let frameStreamBytes = 0;

  for (let i = 0; i < frameCount; i++) {
    const f = frames[i];
    const isKeyframe = i % interval === 0 || (i === frameCount - 1 && frameCount > 1);
    if (isKeyframe) {
      keyframes.push({
        frameIndex: i,
        timeMs: toUint32Ms(f.timeMs),
        byteOffset: frameStreamBytes,
      });
    }
    frameStreamBytes += DEMO_FRAME_HEADER_BYTES + f.payload.byteLength;
  }

  const keyframeCount = keyframes.length;
  const keyframeTableBytes = keyframeCount * DEMO_KEYFRAME_ENTRY_BYTES;
  const totalBytes =
    DEMO_HEADER_PREFIX_BYTES + headerBytes.byteLength + keyframeTableBytes + frameStreamBytes;

  const out = new Uint8Array(totalBytes);
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);

  // 20-byte fixed little-endian prefix
  out[0] = MAGIC_B0;
  out[1] = MAGIC_B1;
  out[2] = MAGIC_B2;
  out[3] = MAGIC_B3;
  dv.setUint16(4, DEMO_FORMAT_VERSION, true);
  const flags = keyframeCount > 0 ? DEMO_FLAG_HAS_KEYFRAME_INDEX : 0;
  dv.setUint16(6, flags, true);
  dv.setUint32(8, headerBytes.byteLength >>> 0, true);
  dv.setUint32(12, frameCount >>> 0, true);
  dv.setUint32(16, keyframeCount >>> 0, true);

  let off = DEMO_HEADER_PREFIX_BYTES;

  // UTF-8 JSON header
  out.set(headerBytes, off);
  off += headerBytes.byteLength;

  // Keyframe index table (12 bytes per entry)
  for (let k = 0; k < keyframeCount; k++) {
    const kf = keyframes[k];
    dv.setUint32(off, kf.frameIndex >>> 0, true);
    off += 4;
    dv.setUint32(off, kf.timeMs >>> 0, true);
    off += 4;
    dv.setUint32(off, kf.byteOffset >>> 0, true);
    off += 4;
  }

  // Packed frame stream
  for (let i = 0; i < frameCount; i++) {
    const f = frames[i];
    const pLen = f.payload.byteLength >>> 0;
    dv.setUint32(off, toUint32Ms(f.timeMs), true);
    off += 4;
    dv.setUint32(off, f.tick >>> 0, true);
    off += 4;
    dv.setUint32(off, pLen, true);
    off += 4;
    if (pLen > 0) {
      out.set(f.payload, off);
      off += pLen;
    }
  }

  return out;
}

function validateParsedHeader(raw: unknown): DemoHeader {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid .dp3demo header JSON: expected an object.');
  }
  const h = raw as Record<string, unknown>;
  if (h.formatVersion !== DEMO_FORMAT_VERSION) {
    throw new Error(`Invalid .dp3demo header formatVersion: ${String(h.formatVersion)}.`);
  }
  if (typeof h.mapName !== 'string' || typeof h.roomId !== 'string') {
    throw new Error('Invalid .dp3demo header JSON: missing mapName or roomId.');
  }
  if (!Array.isArray(h.roster)) {
    throw new Error('Invalid .dp3demo header JSON: roster must be an array.');
  }
  if (!Array.isArray(h.markers)) {
    throw new Error('Invalid .dp3demo header JSON: markers must be an array.');
  }
  if (!Array.isArray(h.flagIds) || !Array.isArray(h.platIds)) {
    throw new Error('Invalid .dp3demo header JSON: flagIds and platIds must be arrays.');
  }
  const tc = h.teamColors as Record<string, unknown> | undefined;
  if (!tc || typeof tc[1] !== 'string' || typeof tc[2] !== 'string') {
    throw new Error('Invalid .dp3demo header JSON: missing teamColors.');
  }
  return raw as DemoHeader;
}

/**
 * Fast magic-byte check distinguishing native DP3-Web `DP3D` `.dp3demo` containers
 * from classic Quake II / DP2 Protocol-34 `.dm2` streams or arbitrary binary buffers.
 */
export function isDp3DemoBuffer(bytes: Uint8Array): boolean {
  return (
    bytes instanceof Uint8Array &&
    bytes.byteLength >= 4 &&
    bytes[0] === MAGIC_B0 &&
    bytes[1] === MAGIC_B1 &&
    bytes[2] === MAGIC_B2 &&
    bytes[3] === MAGIC_B3
  );
}

/**
 * Validates and decodes a `.dp3demo` binary container into its header, keyframe index,
 * and packed binary snapshot frame records. Throws descriptive errors on bad magic,
 * unsupported version, corrupted JSON, or truncated/invalid lengths.
 */
export function decodeDemoContainer(bytes: Uint8Array): ParsedDemo {
  if (!(bytes instanceof Uint8Array)) {
    throw new Error('Invalid .dp3demo input: expected Uint8Array.');
  }
  const totalBytes = bytes.byteLength;
  if (totalBytes < DEMO_HEADER_PREFIX_BYTES) {
    throw new Error(
      `Truncated .dp3demo container: expected at least ${DEMO_HEADER_PREFIX_BYTES} bytes, got ${totalBytes}.`,
    );
  }

  if (
    bytes[0] !== MAGIC_B0 ||
    bytes[1] !== MAGIC_B1 ||
    bytes[2] !== MAGIC_B2 ||
    bytes[3] !== MAGIC_B3
  ) {
    const got = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
    throw new Error(`Invalid .dp3demo magic header: expected "${DEMO_MAGIC}", got "${got}".`);
  }

  const dv = new DataView(bytes.buffer, bytes.byteOffset, totalBytes);
  const version = dv.getUint16(4, true);
  if (version !== DEMO_FORMAT_VERSION) {
    throw new Error(
      `Unsupported .dp3demo version ${version} (expected ${DEMO_FORMAT_VERSION}).`,
    );
  }

  const flags = dv.getUint16(6, true);
  const headerByteLen = dv.getUint32(8, true);
  const frameCount = dv.getUint32(12, true);
  const keyframeCount = dv.getUint32(16, true);

  if (headerByteLen === 0 || DEMO_HEADER_PREFIX_BYTES + headerByteLen > totalBytes) {
    throw new Error(
      `Invalid or truncated .dp3demo header length (${headerByteLen} bytes in ${totalBytes}-byte buffer).`,
    );
  }

  const keyframeTableStart = DEMO_HEADER_PREFIX_BYTES + headerByteLen;
  const keyframeTableBytes = keyframeCount * DEMO_KEYFRAME_ENTRY_BYTES;
  if (!Number.isSafeInteger(keyframeTableBytes) || keyframeTableStart + keyframeTableBytes > totalBytes) {
    throw new Error(
      `Truncated .dp3demo keyframe index table (${keyframeCount} entries exceed buffer size ${totalBytes}).`,
    );
  }

  const frameStreamStart = keyframeTableStart + keyframeTableBytes;
  const frameStreamBytes = totalBytes - frameStreamStart;
  const minFrameBytes = frameCount * DEMO_FRAME_HEADER_BYTES;
  if (!Number.isSafeInteger(minFrameBytes) || minFrameBytes > frameStreamBytes) {
    throw new Error(
      `Truncated .dp3demo frame stream: ${frameCount} frames require at least ${minFrameBytes} bytes, only ${frameStreamBytes} available.`,
    );
  }

  if (keyframeCount > 0 && (flags & DEMO_FLAG_HAS_KEYFRAME_INDEX) === 0) {
    throw new Error('Invalid .dp3demo flags: keyframeCount > 0 without hasKeyframeIndex flag.');
  }

  let parsedJson: unknown;
  try {
    const headerSlice = bytes.subarray(DEMO_HEADER_PREFIX_BYTES, keyframeTableStart);
    parsedJson = JSON.parse(UTF8_DECODER.decode(headerSlice));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Corrupt .dp3demo UTF-8 header JSON: ${detail}`);
  }
  const header = validateParsedHeader(parsedJson);

  // Decode & validate keyframe index entries
  const keyframes: DemoKeyframeEntry[] = new Array(keyframeCount);
  let off = keyframeTableStart;
  let prevKfFrame = -1;
  let prevKfByteOff = -1;
  for (let k = 0; k < keyframeCount; k++) {
    const frameIndex = dv.getUint32(off, true);
    off += 4;
    const timeMs = dv.getUint32(off, true);
    off += 4;
    const byteOffset = dv.getUint32(off, true);
    off += 4;

    if (frameCount === 0 || frameIndex >= frameCount) {
      throw new Error(
        `Invalid .dp3demo keyframe ${k}: frameIndex ${frameIndex} out of bounds (frameCount=${frameCount}).`,
      );
    }
    if (byteOffset > frameStreamBytes) {
      throw new Error(
        `Invalid .dp3demo keyframe ${k}: byteOffset ${byteOffset} exceeds frame stream length ${frameStreamBytes}.`,
      );
    }
    if (frameIndex <= prevKfFrame || byteOffset < prevKfByteOff) {
      throw new Error(`Invalid .dp3demo keyframe ${k}: non-monotonic keyframe table.`);
    }
    prevKfFrame = frameIndex;
    prevKfByteOff = byteOffset;
    keyframes[k] = { frameIndex, timeMs, byteOffset };
  }

  // Decode packed frame stream
  const frames: DemoFrameRecord[] = new Array(frameCount);
  off = frameStreamStart;
  for (let i = 0; i < frameCount; i++) {
    if (off + DEMO_FRAME_HEADER_BYTES > totalBytes) {
      throw new Error(`Truncated .dp3demo frame header at frame ${i}.`);
    }
    const timeMs = dv.getUint32(off, true);
    off += 4;
    const tick = dv.getUint32(off, true);
    off += 4;
    const payloadByteLen = dv.getUint32(off, true);
    off += 4;

    if (off + payloadByteLen > totalBytes) {
      throw new Error(
        `Truncated .dp3demo frame payload at frame ${i}: need ${payloadByteLen} bytes, only ${totalBytes - off} remaining.`,
      );
    }
    const payload = bytes.slice(off, off + payloadByteLen);
    off += payloadByteLen;
    frames[i] = { timeMs, tick, payload };
  }

  return {
    header,
    frames,
    keyframes,
    totalBytes,
  };
}

/**
 * Allocates an empty reusable `WorldSnapshot` seeded with the demo header's metadata.
 */
export function createEmptyDemoSnapshot(header: DemoHeader): WorldSnapshot {
  const settings = normalizeRoomSettings({
    lagCompMode: header.lagCompMode,
    physicsPreset: header.physicsPreset,
    ruleset: header.ruleset,
  });

  const teamColors: TeamColorsMap = {
    1: header.teamColors[1],
    2: header.teamColors[2],
    ...(header.teamColors[3] ? { 3: header.teamColors[3] } : {}),
    ...(header.teamColors[4] ? { 4: header.teamColors[4] } : {}),
  };
  const isFourTeam = header.activeTeamCount === 4 || Boolean(header.teamColors[3] || header.teamColors[4]);

  return {
    tick: 0,
    serverTimeMs: header.startTimeMs,
    roomId: header.roomId,
    mapName: header.mapName,
    mapTitle: header.mapTitle,
    mode: header.mode,
    roundNumber: 1,
    roundState: 'active',
    roundTimerMs: 0,
    ...(isFourTeam ? { activeTeamCount: 4 as const } : header.activeTeamCount ? { activeTeamCount: header.activeTeamCount } : {}),
    scores: isFourTeam ? { 1: 0, 2: 0, 3: 0, 4: 0 } : { 1: 0, 2: 0 },
    teamColors,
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
    settings,
  };
}

/**
 * Builds the `@dp3/sim` `BinaryDecodeContext` and a pre-seeded reusable `WorldSnapshot`
 * directly from a `.dp3demo` header.
 */
export function buildDemoDecodeContext(header: DemoHeader): {
  ctx: BinaryDecodeContext;
  base: WorldSnapshot;
} {
  const slotToPlayer = new Map<number, RosterSlotMeta>();
  for (let i = 0; i < header.roster.length; i++) {
    const r = header.roster[i];
    slotToPlayer.set(r.slot, { ...r });
  }

  const settings = normalizeRoomSettings({
    lagCompMode: header.lagCompMode,
    physicsPreset: header.physicsPreset,
    ruleset: header.ruleset,
  });

  const ctx: BinaryDecodeContext = {
    slotToPlayer,
    flagIds: [...header.flagIds],
    platIds: [...header.platIds],
    roomId: header.roomId,
    mapName: header.mapName,
    mapTitle: header.mapTitle,
    mode: header.mode,
    teamColors: {
      1: header.teamColors[1],
      2: header.teamColors[2],
      ...(header.teamColors[3] ? { 3: header.teamColors[3] } : {}),
      ...(header.teamColors[4] ? { 4: header.teamColors[4] } : {}),
    },
    settings,
    matchOver: false,
    voteState: null,
  };

  return {
    ctx,
    base: createEmptyDemoSnapshot(header),
  };
}

/**
 * Decodes frame `frameIndex` from a `ParsedDemo` using `@dp3/sim`'s binary snapshot codec.
 * - Pass reusable `(ctx, base)` for zero-GC hot-loop playback.
 * - Omit `base` to decode into a freshly allocated independent `WorldSnapshot`.
 */
export function decodeDemoFrameAt(
  demo: ParsedDemo,
  frameIndex: number,
  ctx?: BinaryDecodeContext,
  base?: WorldSnapshot,
): WorldSnapshot {
  if (!Number.isInteger(frameIndex) || frameIndex < 0 || frameIndex >= demo.frames.length) {
    throw new RangeError(
      `Demo frameIndex ${frameIndex} out of bounds (frameCount=${demo.frames.length}).`,
    );
  }

  const frame = demo.frames[frameIndex];
  const resolvedCtx = ctx ?? buildDemoDecodeContext(demo.header).ctx;
  const targetBase = base ?? createEmptyDemoSnapshot(demo.header);

  return decodeBinarySnapshot(frame.payload, resolvedCtx, targetBase);
}

/**
 * Finds the largest frame index `i` with `demo.frames[i].timeMs <= targetTimeMs`,
 * clamped to `[0, demo.frames.length - 1]` (or `-1` if the demo has 0 frames).
 *
 * Uses the embedded keyframe index table to narrow the search to a bounded local window
 * (`<= keyframeInterval` frames), enabling O(1) direct seek across long matches!
 */
export function findFrameIndexForTime(demo: ParsedDemo, targetTimeMs: number): number {
  const frames = demo.frames;
  const count = frames.length;
  if (count === 0) return -1;
  if (count === 1 || !Number.isFinite(targetTimeMs) || targetTimeMs <= frames[0].timeMs) {
    return 0;
  }
  const last = count - 1;
  if (targetTimeMs >= frames[last].timeMs) {
    return last;
  }

  let lo = 0;
  let hi = last;

  // Step 1: narrow [lo, hi] via keyframe index table
  const keyframes = demo.keyframes;
  const kfCount = keyframes.length;
  if (kfCount > 0) {
    let kLo = 0;
    let kHi = kfCount - 1;
    while (kLo < kHi) {
      const kMid = (kLo + kHi + 1) >>> 1;
      if (keyframes[kMid].timeMs <= targetTimeMs) {
        kLo = kMid;
      } else {
        kHi = kMid - 1;
      }
    }
    lo = Math.max(0, Math.min(last, keyframes[kLo].frameIndex));
    hi =
      kLo + 1 < kfCount
        ? Math.max(lo, Math.min(last, keyframes[kLo + 1].frameIndex))
        : last;
  }

  // Step 2: bounded binary search inside [lo, hi] for largest idx with frames[idx].timeMs <= targetTimeMs
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (frames[mid].timeMs <= targetTimeMs) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }

  return lo;
}
