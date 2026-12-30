import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  DM2_CS,
  DM2_PMF,
  DM2_PRINT,
  DM2_PROTOCOL_VERSION,
  DM2_PS,
  DM2_STAT,
  DM2_SVC,
  DM2_TE,
  DM2_U,
  DemoPlayer,
  buildDemoShareUrl,
  convertDm2BytesToParsedDemo,
  convertDm2ToParsedDemo,
  createDemoStudio,
  decodeAnyDemo,
  decodeDemoContainer,
  decodeDemoFrameAt,
  decodeDp2PlayerSkin,
  decodeDp2TeamColors,
  encodeDemoContainer,
  extractDm2MapName,
  fetchDemoBytes,
  fetchServerDemos,
  formatCameraModeLabel,
  inferGameModeFromDm2,
  inferMarkerFromModelPath,
  isDm2Buffer,
  isDp3DemoBuffer,
  isSafeDemoFilename,
  isSupportedDemoFilename,
  loadDemoFromUrl,
  parseDemoDeepLink,
  resolveDefaultDemoStartMs,
  resolveDemoPovPlayerId,
  parseDm2,
  peekDm2Meta,
  stripDp2FormatCodes,
  toReplayCameraMode,
  toReplayPovMode,
} from '../apps/client/src/replay/index.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const REPLAY_DIR = path.join(REPO_ROOT, 'apps', 'client', 'src', 'replay');

// ============================================================================
// PORTABLE SYNTHETIC PROTOCOL-34 `.dm2` BINARY STREAM WRITER (100% OFFLINE!)
// ============================================================================

class Dm2PacketWriter {
  private readonly buf: number[] = [];

  u8(v: number): this {
    this.buf.push(v & 0xff);
    return this;
  }

  i8(v: number): this {
    this.buf.push(v & 0xff);
    return this;
  }

  u16(v: number): this {
    this.buf.push(v & 0xff, (v >>> 8) & 0xff);
    return this;
  }

  i16(v: number): this {
    return this.u16(v & 0xffff);
  }

  i32(v: number): this {
    this.buf.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
    return this;
  }

  coord(worldUnits: number): this {
    return this.i16(Math.round(worldUnits * 8));
  }

  angle16(deg: number): this {
    return this.i16(Math.round((deg * 65536) / 360) & 0xffff);
  }

  angle8(deg: number): this {
    return this.u8(Math.round((deg * 256) / 360) & 0xff);
  }

  cstring(text: string): this {
    for (let i = 0; i < text.length; i++) {
      this.buf.push(text.charCodeAt(i) & 0xff);
    }
    this.buf.push(0);
    return this;
  }

  bytes(): Uint8Array {
    return new Uint8Array(this.buf);
  }
}

function packDm2Blocks(
  blocks: Uint8Array[],
  opts?: { leadingZeroBlocks?: number; includeEof?: boolean },
): Uint8Array {
  const leadingZeros = opts?.leadingZeroBlocks ?? 0;
  const includeEof = opts?.includeEof ?? true;
  let total = leadingZeros * 4 + (includeEof ? 4 : 0);
  for (const b of blocks) total += 4 + b.byteLength;

  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  let off = 0;

  for (let i = 0; i < leadingZeros; i++) {
    dv.setInt32(off, 0, true);
    off += 4;
  }
  for (const b of blocks) {
    dv.setInt32(off, b.byteLength, true);
    off += 4;
    out.set(b, off);
    off += b.byteLength;
  }
  if (includeEof) {
    dv.setInt32(off, -1, true);
  }
  return out;
}

interface SyntheticDm2Opts {
  mapName?: string;
  fourTeam?: boolean;
  frameCount?: number;
  leadingZeroBlocks?: number;
  includeEof?: boolean;
}

/**
 * Generates an authentic Quake II / DP2 Protocol-34 `.dm2` binary stream exercising:
 * - `svc_serverdata`, `svc_configstring` (`CS_MODELS`, `CS_TEAMINDEXES`, `CS_PLAYERSKINS`, `CS_GAMETYPE`)
 * - `svc_spawnbaseline`, `svc_frame` + `svc_playerinfo` + `svc_packetentities` delta state
 * - `svc_temp_entity` (`TE_LASER_SPARKS` wet paint splat + `TE_CHAINFIST_SMOKE`), `svc_muzzleflash`, `svc_print`
 */
function buildSyntheticProtocol34Dm2(opts?: SyntheticDm2Opts): Uint8Array {
  const mapName = opts?.mapName ?? 'pbcup';
  const fourTeam = opts?.fourTeam ?? false;
  const frameCount = opts?.frameCount ?? 8;

  // Block 1: serverdata + configstrings + baseline
  const init = new Dm2PacketWriter();
  init
    .u8(DM2_SVC.SERVERDATA)
    .i32(DM2_PROTOCOL_VERSION)
    .i32(1001) // serverCount
    .u8(0) // attractLoop
    .cstring('pball')
    .i16(0) // playerNum (entity 1)
    .cstring(`Synthetic Arena (${mapName})`);

  const writeCs = (idx: number, val: string) => {
    init.u8(DM2_SVC.CONFIGSTRING).i16(idx).cstring(val);
  };
  writeCs(DM2_CS.MODELS + 1, `maps/${mapName}.bsp`);
  writeCs(DM2_CS.MODELS + 2, 'models/weapons/v_autoc/tris.md2');
  writeCs(DM2_CS.MODELS + 3, 'models/weapons/g_autom/tris.md2');
  writeCs(DM2_CS.MODELS + 4, 'models/items/paintball/tris.md2');
  writeCs(DM2_CS.GAMETYPE, '2');
  // Authentic DP2 CS_TEAMINDEXES wire bytes: 1=red, 2=blue, 3=purple, 4=yellow
  writeCs(DM2_CS.TEAMINDEXES, fourTeam ? '\x01\x02\x03\x04' : '\x03\x02');

  writeCs(DM2_CS.PLAYERSKINS + 0, fourTeam ? 'Blitz\\male/pb2r' : 'Blitz\\male/pb2p');
  writeCs(DM2_CS.PLAYERSKINS + 1, 'Jitspoe\\male/pb2b');
  if (fourTeam) {
    writeCs(DM2_CS.PLAYERSKINS + 2, 'Ghost\\male/pb2p');
    writeCs(DM2_CS.PLAYERSKINS + 3, 'Rookie\\male/pb2y');
  }

  // Spawn baseline for remote player entity #2 (modelIndex=255 = player model, modelIndex2=3 = Automag)
  const baseBits =
    DM2_U.ORIGIN1 |
    DM2_U.ORIGIN2 |
    DM2_U.ORIGIN3 |
    DM2_U.MODEL |
    DM2_U.MOREBITS1 |
    DM2_U.MOREBITS2 |
    DM2_U.MODEL2;
  init
    .u8(DM2_SVC.SPAWNBASELINE)
    .u8(baseBits & 0xff)
    .u8((baseBits >>> 8) & 0xff)
    .u8((baseBits >>> 16) & 0xff)
    .u8(2) // entity #2 (player slot 1 -> Jitspoe)
    .u8(255) // modelIndex = 255 (player)
    .u8(3) // modelIndex2 = 3 (g_autom)
    .coord(240)
    .coord(-32)
    .coord(24);

  const blocks: Uint8Array[] = [init.bytes()];

  for (let f = 0; f < frameCount; f++) {
    const serverFrame = 10 + f;
    const pkt = new Dm2PacketWriter();

    // Frame header (uncompressed deltaFrame = -1 for clean standalone frames)
    pkt
      .u8(DM2_SVC.FRAME)
      .i32(serverFrame)
      .i32(-1)
      .u8(0) // suppressCount
      .u8(0); // areaBytes = 0

    // PlayerInfo (POV = Blitz)
    const psFlags =
      DM2_PS.M_TYPE |
      DM2_PS.M_ORIGIN |
      DM2_PS.M_VELOCITY |
      DM2_PS.M_FLAGS |
      DM2_PS.VIEWOFFSET |
      DM2_PS.VIEWANGLES |
      DM2_PS.WEAPONINDEX;
    const isDucked = f >= Math.floor(frameCount / 2);
    const povX = -200 + f * 24;
    const povY = 16 + f * 4;
    const povZ = 24;

    pkt
      .u8(DM2_SVC.PLAYERINFO)
      .u16(psFlags)
      .u8(0) // PM_NORMAL
      .coord(povX)
      .coord(povY)
      .coord(povZ)
      .coord(240)
      .coord(40)
      .coord(0)
      .u8(isDucked ? DM2_PMF.DUCKED | DM2_PMF.ON_GROUND : DM2_PMF.ON_GROUND)
      .i8(0)
      .i8(0)
      .i8((isDucked ? 6 : 22) * 4) // viewOffset.z * 4
      .angle16(-6 + f * 1.5) // pitch (Q2 down=+)
      .angle16(15 + f * 10) // yaw
      .angle16(0) // roll
      .u8(2); // gunIndex = 2 (v_autoc)

    // Stats bitmask: set team scores
    const statBits =
      (1 << DM2_STAT.SCORE_TEAM1) |
      (1 << DM2_STAT.SCORE_TEAM2) |
      (fourTeam ? (1 << DM2_STAT.SCORE_TEAM3) | (1 << DM2_STAT.SCORE_TEAM4) : 0);
    pkt.i32(statBits);
    for (let s = 0; s < 32; s++) {
      if ((statBits & (1 << s)) !== 0) {
        if (s === DM2_STAT.SCORE_TEAM1) pkt.i16(f >= 4 ? 1 : 0);
        else if (s === DM2_STAT.SCORE_TEAM2) pkt.i16(0);
        else if (s === DM2_STAT.SCORE_TEAM3) pkt.i16(f >= 5 ? 2 : 0);
        else if (s === DM2_STAT.SCORE_TEAM4) pkt.i16(1);
      }
    }

    // PacketEntities: remote player #2 + optional players #3/#4 (4-team) + airborne paintball #40
    pkt.u8(DM2_SVC.PACKETENTITIES);

    const writePlayerEnt = (entNum: number, x: number, y: number, z: number, yawDeg: number, frameNum: number) => {
      const bits =
        DM2_U.ORIGIN1 |
        DM2_U.ORIGIN2 |
        DM2_U.ORIGIN3 |
        DM2_U.ANGLE2 |
        DM2_U.FRAME8 |
        DM2_U.MODEL |
        DM2_U.MOREBITS1 |
        DM2_U.MOREBITS2 |
        DM2_U.MODEL2;
      pkt
        .u8(bits & 0xff)
        .u8((bits >>> 8) & 0xff)
        .u8((bits >>> 16) & 0xff)
        .u8(entNum)
        .u8(255) // modelIndex = player
        .u8(3) // modelIndex2 = automag
        .u8(frameNum) // crouch frames 135..177
        .coord(x)
        .coord(y)
        .coord(z)
        .angle8(yawDeg);
    };

    writePlayerEnt(2, 240 - f * 18, -32 + f * 6, 24, 180, f >= 4 ? 140 : 40);
    if (fourTeam) {
      writePlayerEnt(3, 60, 180 - f * 10, 24, -90, 42);
      writePlayerEnt(4, -60, -180 + f * 10, 24, 90, 44);
    }

    // Airborne paintball entity #40 (modelIndex=4)
    const ballBits =
      DM2_U.ORIGIN1 |
      DM2_U.ORIGIN2 |
      DM2_U.ORIGIN3 |
      DM2_U.MODEL |
      DM2_U.MOREBITS1;
    pkt
      .u8(ballBits & 0xff)
      .u8((ballBits >>> 8) & 0xff)
      .u8(40)
      .u8(4)
      .coord(povX + 48 + f * 30)
      .coord(povY)
      .coord(povZ + 18);

    // End of packetentities list (entity number 0)
    pkt.u8(0).u8(0);

    // Emit realistic paintball combat events in mid-frames
    if (f === 2) {
      pkt.u8(DM2_SVC.MUZZLEFLASH).i16(1).u8(1);
      // Wet paint splat via TE_LASER_SPARKS (count, pos, dirIdx, colorIdx)
      pkt
        .u8(DM2_SVC.TEMP_ENTITY)
        .u8(DM2_TE.LASER_SPARKS)
        .u8(8)
        .coord(180)
        .coord(0)
        .coord(40)
        .u8(0) // dir index
        .u8(150); // DP2 purple paint palette index (144..159)
    }
    if (f === 3) {
      pkt
        .u8(DM2_SVC.TEMP_ENTITY)
        .u8(DM2_TE.CHAINFIST_SMOKE)
        .coord(0)
        .coord(0)
        .coord(32);
    }
    if (f === 4) {
      pkt
        .u8(DM2_SVC.PRINT)
        .u8(DM2_PRINT.HIGH)
        .cstring('Blitz eliminated Jitspoe!\n');
    }

    blocks.push(pkt.bytes());
  }

  return packDm2Blocks(blocks, {
    leadingZeroBlocks: opts?.leadingZeroBlocks,
    includeEof: opts?.includeEof,
  });
}

// ============================================================================
// PORTABLE REAL-DEMO LOCATOR (ZERO HARDCODED USER PATHS!)
// ============================================================================

function findPortableDemoFile(relativeCandidates: string[]): string | null {
  const roots = [
    process.env.DP3_PBALL_DIR,
    path.resolve(REPO_ROOT, '..', 'DP3', 'DP3-RTX-main', 'Q2RTX', 'pball'),
    path.resolve(REPO_ROOT, '..', 'DP3', '_harness', 'demo_archive', 'banterous', 'dm2'),
  ].filter((v): v is string => Boolean(v));

  for (const root of roots) {
    for (const rel of relativeCandidates) {
      const candidate = path.join(root, rel);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    }
  }
  return null;
}

// ============================================================================
// 1. STATIC REPO HYGIENE GUARDRAIL (MIT OPEN-SOURCE SAFETY)
// ============================================================================

describe('Wave 2 Team 4: Replay static & MIT open-source hygiene', () => {
  it('verifies all 7 replay modules exist with zero bare "three" imports and zero hardcoded user paths', () => {
    const expected = [
      'demoFormat.ts',
      'demoRecorder.ts',
      'demoPlayer.ts',
      'replayUi.ts',
      'dm2Parser.ts',
      'dm2Converter.ts',
      'index.ts',
    ];
    const files = fs
      .readdirSync(REPLAY_DIR, { withFileTypes: true })
      .filter((d) => d.isFile() && d.name.endsWith('.ts'))
      .map((d) => d.name);

    for (const name of expected) {
      expect(files).toContain(name);
      const src = fs.readFileSync(path.join(REPLAY_DIR, name), 'utf8');
      expect(src, `bare three import in ${name}`).not.toMatch(/(?:import|export)\s+[^'"]*from\s+['"]three['"]/);
      expect(src, `hardcoded Windows user path in ${name}`).not.toMatch(/[A-Za-z]:\\Users\\/);
      expect(src, `hardcoded POSIX home path in ${name}`).not.toMatch(/\/Users\/[a-z0-9_-]+\//i);
    }
  });
});

// ============================================================================
// 2. SYNTHETIC PROTOCOL-34 `.dm2` PARSER & CONVERTER TESTS (100% OFFLINE)
// ============================================================================

describe('Wave 2 Team 4: Protocol-34 .dm2 parser & helpers (offline synthetic)', () => {
  it('distinguishes valid Protocol-34 .dm2 from DP3D, empty, bad-protocol, and junk buffers', () => {
    const valid = buildSyntheticProtocol34Dm2({ leadingZeroBlocks: 2 });
    expect(isDm2Buffer(valid)).toBe(true);
    expect(isDp3DemoBuffer(valid)).toBe(false);

    // Subarray non-zero byteOffset safety
    const padded = new Uint8Array(valid.byteLength + 19);
    padded.set(valid, 13);
    const sub = padded.subarray(13, 13 + valid.byteLength);
    expect(isDm2Buffer(sub)).toBe(true);

    // DP3D header must NOT be misclassified as .dm2
    const dp3d = new Uint8Array(64);
    dp3d.set([0x44, 0x50, 0x33, 0x44], 0);
    expect(isDm2Buffer(dp3d)).toBe(false);
    expect(isDp3DemoBuffer(dp3d)).toBe(true);

    expect(isDm2Buffer(new Uint8Array(0))).toBe(false);
    expect(isDm2Buffer(new Uint8Array([1, 2, 3, 4, 5]))).toBe(false);
  });

  it('peeks metadata and parses full synthetic 2-team Protocol-34 stream with 0 desyncs & graceful truncated tails', () => {
    const bytes = buildSyntheticProtocol34Dm2({ mapName: 'pbcup', frameCount: 8, leadingZeroBlocks: 1 });

    const peek = peekDm2Meta(bytes);
    expect(peek).not.toBeNull();
    expect(peek!.mapName).toBe('pbcup');
    expect(peek!.gameDir).toBe('pball');
    expect(peek!.playerNum).toBe(0);
    expect(peek!.teamColors).toEqual(['purple', 'blue']);

    const parsed = parseDm2(bytes);
    expect(parsed.desyncCount).toBe(0);
    expect(parsed.unknownOpcodes).toEqual([]);
    expect(parsed.hasEofMarker).toBe(true);
    expect(parsed.truncatedTail).toBe(false);
    expect(parsed.zeroLengthBlockCount).toBe(1);
    expect(parsed.mapName).toBe('pbcup');
    expect(parsed.frameCount).toBe(8);
    expect(parsed.durationMs).toBe(700);
    expect(parsed.muzzleFlashes.length).toBe(1);
    expect(parsed.tempEntities.length).toBe(2);
    expect(parsed.tempEntities[0].type).toBe(DM2_TE.LASER_SPARKS);
    expect(parsed.tempEntities[0].paintColor).toBeDefined();
    expect(parsed.prints.some((p) => p.text.includes('Blitz eliminated Jitspoe'))).toBe(true);

    // Verify POV crouch flag and position progression across frames
    expect((parsed.frames[0].playerState.pmFlags & DM2_PMF.DUCKED) !== 0).toBe(false);
    expect((parsed.frames[5].playerState.pmFlags & DM2_PMF.DUCKED) !== 0).toBe(true);
    expect(parsed.frames[7].playerState.origin[0]).toBeGreaterThan(parsed.frames[0].playerState.origin[0]);

    // Truncated tail must decode cleanly without throwing!
    const truncated = bytes.subarray(0, bytes.byteLength - 27);
    const parsedTrunc = parseDm2(truncated);
    expect(parsedTrunc.truncatedTail).toBe(true);
    expect(parsedTrunc.desyncCount).toBe(0);
    expect(parsedTrunc.frameCount).toBeGreaterThanOrEqual(5);
  });

  it('decodes DP2 helpers (map names, team colors, player skins, marker & mode inference, format codes)', () => {
    expect(extractDm2MapName('maps/castle1.bsp')).toBe('castle1');
    expect(extractDm2MapName('maps\\pbcup.bsp')).toBe('pbcup');
    expect(decodeDp2TeamColors('\x03\x02')).toEqual(['purple', 'blue']);
    expect(decodeDp2TeamColors('\x01\x02\x03\x04')).toEqual(['red', 'blue', 'purple', 'yellow']);

    const skin = decodeDp2PlayerSkin('Blitz\\male/pb2p');
    expect(skin.name).toBe('Blitz');
    expect(skin.teamColorHint).toBe('purple');

    expect(inferMarkerFromModelPath('models/weapons/v_autoc/tris.md2')).toBe('autococker');
    expect(inferMarkerFromModelPath('models/weapons/g_autom/tris.md3')).toBe('automag');
    expect(inferMarkerFromModelPath('models/weapons/v_68carbine/tris.md2')).toBe('carbine');
    expect(inferMarkerFromModelPath('models/weapons/g_pgp/w_pgp.md3')).toBe('pgp');
    expect(inferGameModeFromDm2('2', true)).toBe('ctf');
    expect(inferGameModeFromDm2('5', false)).toBe('elim');

    const cleaned = stripDp2FormatCodes(`\x88rBlitz\x85 tagged \x88bJitspoe`);
    expect(cleaned).toContain('Blitz');
    expect(cleaned).toContain('Jitspoe');
    expect(cleaned).not.toContain('\x88');
  });

  it('converts 2-team & 4-team .dm2 into ParsedDemo, smoothly interpolates at 180 Hz, supports 1P/3P/FREE cameras, & roundtrips to DP3D', () => {
    const dm2Bytes = buildSyntheticProtocol34Dm2({ mapName: 'pbcup', frameCount: 8 });
    const demo = convertDm2BytesToParsedDemo(dm2Bytes, { filename: 'synthetic_pbcup.dm2' });

    expect(demo.header.sourceFormat).toBe('dm2');
    expect(demo.header.sourceFilename).toBe('synthetic_pbcup.dm2');
    expect(demo.header.mapName).toBe('pbcup');
    expect(demo.header.teamColors[1]).toBe('purple');
    expect(demo.header.teamColors[2]).toBe('blue');
    expect(demo.frames.length).toBe(8);
    expect(demo.keyframes.length).toBeGreaterThanOrEqual(1);

    // Auto-detect via decodeAnyDemo matches convertDm2BytesToParsedDemo
    const viaAny = decodeAnyDemo(dm2Bytes);
    expect(viaAny.header.mapName).toBe('pbcup');
    expect(viaAny.frames.length).toBe(8);

    // 10 Hz -> smooth 180 Hz midpoint interpolation inside DemoPlayer!
    const player = new DemoPlayer();
    player.load(dm2Bytes, { filename: 'synthetic_pbcup.dm2' });
    expect(player.getState().sourceFormat).toBe('dm2');
    expect(player.getCameraMode()).toBe('first');

    const snap0 = player.seekTime(0)!;
    const snap100 = player.seekTime(100)!;
    const snap50 = player.seekTime(50)!;
    const p0 = snap0.players.find((p) => p.name === 'Blitz')!;
    const p100 = snap100.players.find((p) => p.name === 'Blitz')!;
    const p50 = snap50.players.find((p) => p.name === 'Blitz')!;
    expect(p50.origin[0]).toBeCloseTo((p0.origin[0] + p100.origin[0]) * 0.5, 1);

    // Verify 3-mode camera toggle (first -> third -> free -> first)
    expect(toReplayCameraMode('first_person')).toBe('first');
    expect(toReplayPovMode('third')).toBe('third_person');
    expect(formatCameraModeLabel('first_person')).toMatch(/1P|POV/i);
    expect(formatCameraModeLabel('third_person')).toMatch(/3P|CHASE/i);
    expect(formatCameraModeLabel('free')).toMatch(/FREE/i);
    expect(isSupportedDemoFilename('match.dm2')).toBe(true);
    expect(isSupportedDemoFilename('clip.dp3demo')).toBe(true);
    expect(isSupportedDemoFilename('notes.txt')).toBe(false);

    player.setCameraMode('third');
    expect(player.getCameraMode()).toBe('third');
    player.setCameraMode('free');
    expect(player.getCameraMode()).toBe('free');
    expect(player.cyclePovMode()).toBe('first_person');
    expect(player.getCameraMode()).toBe('first');

    // Re-export converted .dm2 replay as portable DP3D .dp3demo container
    const reencoded = encodeDemoContainer(demo.header, demo.frames);
    expect(isDp3DemoBuffer(reencoded)).toBe(true);
    const redecoded = decodeDemoContainer(reencoded);
    expect(redecoded.header.mapName).toBe('pbcup');
    expect(redecoded.frames.length).toBe(8);
    expect(decodeDemoFrameAt(redecoded, 4).scores[1]).toBe(1);

    // 4-team synthetic .dm2 preserves activeTeamCount === 4 and all 4 teamColors + scores!
    const dm2Four = buildSyntheticProtocol34Dm2({ mapName: 'kaos', fourTeam: true, frameCount: 8 });
    const demoFour = convertDm2ToParsedDemo(parseDm2(dm2Four), { filename: 'synthetic_kaos.dm2' });
    expect(demoFour.header.activeTeamCount).toBe(4);
    expect(demoFour.header.teamColors[1]).toBe('red');
    expect(demoFour.header.teamColors[2]).toBe('blue');
    expect(demoFour.header.teamColors[3]).toBe('purple');
    expect(demoFour.header.teamColors[4]).toBe('yellow');
    const f6 = decodeDemoFrameAt(demoFour, 6);
    expect(f6.players.length).toBe(4);
  });

  it('supports Team 2 Web Menu hooks (fetchServerDemos, fetchDemoBytes, loadDemoFromUrl, studio.loadDemoUrl/File)', async () => {
    const dm2Bytes = buildSyntheticProtocol34Dm2({ mapName: 'pbcup', frameCount: 6 });

    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/demos')) {
        return new Response(
          JSON.stringify({
            pballMounted: true,
            demos: [
              {
                id: 'reel1.dm2',
                filename: 'reel1.dm2',
                name: 'reel1',
                mapName: 'pbcup',
                mode: 'ctf',
                sizeBytes: dm2Bytes.byteLength,
                modifiedIso: '2026-12-28T00:00:00.000Z',
                format: 'dm2',
                url: '/assets/pball/demos/reel1.dm2',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/assets/pball/demos/reel1.dm2')) {
        return new Response(dm2Bytes, { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const catalog = await fetchServerDemos('http://127.0.0.1:27950', mockFetch);
    expect(catalog.pballMounted).toBe(true);
    expect(catalog.demos.length).toBe(1);
    expect(catalog.demos[0].format).toBe('dm2');
    expect(catalog.demos[0].mapName).toBe('pbcup');

    const raw = await fetchDemoBytes('/assets/pball/demos/reel1.dm2', mockFetch);
    expect(raw.byteLength).toBe(dm2Bytes.byteLength);

    // Wire mocked global fetch briefly to test DemoStudioHandle.loadDemoUrl + loadDemoFromUrl + loadDemoFile
    const origFetch = globalThis.fetch;
    globalThis.fetch = mockFetch;
    try {
      const started: string[] = [];
      const studio = createDemoStudio(
        { onReplayStart: (h) => started.push(h.mapName) },
        { bindKeyboard: false, autoPlayOnLoad: false },
      );

      const hdr = await loadDemoFromUrl(studio, '/assets/pball/demos/reel1.dm2');
      expect(hdr.mapName).toBe('pbcup');
      expect(hdr.sourceFormat).toBe('dm2');
      expect(started).toContain('pbcup');
      expect(studio.isReplaying()).toBe(true);

      expect(studio.setCameraMode('third')).toBe('third_person');
      expect(studio.cycleCameraMode()).toBe('free');

      const blob = new Blob([dm2Bytes]);
      const hdr2 = await studio.loadDemoFile(blob, { filename: 'dropped_match.dm2' });
      expect(hdr2.sourceFilename).toBe('dropped_match.dm2');

      studio.exitReplay();
      expect(studio.isReplaying()).toBe(false);
      studio.dispose();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('validates shareable ?demo= / ?watch= deep-links, blocks path traversal, roundtrips buildDemoShareUrl, & runs studio.loadDeepLink', async () => {
    // 1. Strict single-segment filename security allowlist
    expect(isSafeDemoFilename('reel1_dop_vs_er33t_m1.dm2')).toBe(true);
    expect(isSafeDemoFilename('highlight-2026.dp3demo')).toBe(true);
    expect(isSafeDemoFilename('../secret.dm2')).toBe(false);
    expect(isSafeDemoFilename('sub/reel1.dm2')).toBe(false);
    expect(isSafeDemoFilename('sub\\reel1.dm2')).toBe(false);
    expect(isSafeDemoFilename('%2e%2e/reel1.dm2')).toBe(false);
    expect(isSafeDemoFilename('.hidden.dm2')).toBe(false);
    expect(isSafeDemoFilename('server.cfg')).toBe(false);
    expect(isSafeDemoFilename('')).toBe(false);

    // 2. parseDemoDeepLink (?demo= & ?watch=, &t=, &cam= with aliases)
    const link1 = parseDemoDeepLink('?demo=reel1_dop_vs_er33t_m1.dm2&t=42&cam=third');
    expect(link1).not.toBeNull();
    expect(link1!.filename).toBe('reel1_dop_vs_er33t_m1.dm2');
    expect(link1!.assetUrl).toBe('/assets/pball/demos/reel1_dop_vs_er33t_m1.dm2');
    expect(link1!.timeSec).toBe(42);
    expect(link1!.cam).toBe('third');

    const linkWatch = parseDemoDeepLink('?watch=clip.dp3demo&t=15.5&cam=third_person');
    expect(linkWatch).not.toBeNull();
    expect(linkWatch!.filename).toBe('clip.dp3demo');
    expect(linkWatch!.timeSec).toBe(15.5);
    expect(linkWatch!.cam).toBe('third');

    const linkFree = parseDemoDeepLink('?demo=reel2_dop_vs_er33t_m3.dm2&cam=free');
    expect(linkFree?.cam).toBe('free');
    expect(linkFree?.timeSec).toBeUndefined();

    // Traversal / unsafe queries must return null
    expect(parseDemoDeepLink('?demo=../package.json')).toBeNull();
    expect(parseDemoDeepLink('?demo=a/b.dm2')).toBeNull();
    expect(parseDemoDeepLink('?demo=a\\b.dm2')).toBeNull();
    expect(parseDemoDeepLink('?demo=autoexec.cfg')).toBeNull();
    expect(parseDemoDeepLink('?map=pbcup')).toBeNull();

    // 3. buildDemoShareUrl roundtrip
    const shareUrl = buildDemoShareUrl('https://play.er33t.com', 'reel1_dop_vs_er33t_m1.dm2', 42.4, 'third_person');
    expect(shareUrl).not.toBeNull();
    const parsedUrl = new URL(shareUrl!);
    const roundtripped = parseDemoDeepLink(parsedUrl.search);
    expect(roundtripped).toEqual({
      filename: 'reel1_dop_vs_er33t_m1.dm2',
      assetUrl: '/assets/pball/demos/reel1_dop_vs_er33t_m1.dm2',
      timeSec: 42,
      cam: 'third',
    });
    expect(buildDemoShareUrl('https://play.er33t.com', '../evil.dm2', 10, 'first')).toBeNull();

    // 4. End-to-end studio.loadDeepLink + getShareUrl
    const dm2Bytes = buildSyntheticProtocol34Dm2({ mapName: 'pbcup', frameCount: 8 });
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/assets/pball/demos/reel1_dop_vs_er33t_m1.dm2')) {
        return new Response(dm2Bytes, { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    try {
      const studio = createDemoStudio({}, { bindKeyboard: false, autoPlayOnLoad: false });
      const dl = parseDemoDeepLink('?demo=reel1_dop_vs_er33t_m1.dm2&t=0.4&cam=third')!;
      const hdr = await studio.loadDeepLink(dl, { autoPlay: false });
      expect(hdr.mapName).toBe('pbcup');
      expect(hdr.sourceFilename).toBe('reel1_dop_vs_er33t_m1.dm2');
      expect(studio.player.getCameraMode()).toBe('third');
      expect(studio.player.getState().currentTimeMs).toBeCloseTo(400, 0);

      const builtShare = studio.getShareUrl('https://play.er33t.com');
      expect(builtShare).toContain('demo=reel1_dop_vs_er33t_m1.dm2');
      expect(builtShare).toContain('cam=third');

      studio.dispose();
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

// ============================================================================
// 3. CONDITIONAL REAL DP2 `.dm2` CORPUS SMOKE TESTS (PORTABLE, fs.existsSync-GUARDED)
// ============================================================================

describe('Wave 2 Team 4: Conditional real DP2 .dm2 demo corpus smoke tests', () => {
  it('parses & converts reel1_dop_vs_er33t_m1.dm2 (pbcup) with 0 desyncs, POV Z-height sanity, 10Hz->180Hz mid-frame interp, & camera modes', () => {
    const file = findPortableDemoFile(['demos/reel1_dop_vs_er33t_m1.dm2', 'reel1_dop_vs_er33t_m1.dm2']);
    if (!file) return;

    const bytes = new Uint8Array(fs.readFileSync(file));
    expect(isDm2Buffer(bytes)).toBe(true);

    const peek = peekDm2Meta(bytes);
    expect(peek?.mapName).toBe('pbcup');

    const parsed = parseDm2(bytes);
    expect(parsed.desyncCount).toBe(0);
    expect(parsed.unknownOpcodes).toEqual([]);
    expect(parsed.mapName).toBe('pbcup');
    expect(parsed.frameCount).toBeGreaterThan(10_000);
    expect(parsed.tempEntities.length).toBeGreaterThan(1_000);

    const demo = convertDm2ToParsedDemo(parsed, { filename: path.basename(file) });
    expect(demo.header.mapName).toBe('pbcup');
    expect(demo.header.sourceFormat).toBe('dm2');
    expect([demo.header.teamColors[1], demo.header.teamColors[2]]).toContain('purple');
    expect([demo.header.teamColors[1], demo.header.teamColors[2]]).toContain('blue');
    expect(demo.header.markers.length).toBeGreaterThan(20);

    const player = new DemoPlayer();
    player.load(demo);
    expect(player.getCameraMode()).toBe('first');
    player.setCameraMode('third');
    expect(player.getCameraMode()).toBe('third');
    player.setCameraMode('free');
    expect(player.getCameraMode()).toBe('free');
    player.setCameraMode('first');

    // Find a mid-match active moving POV interval and verify smooth 10Hz -> 180Hz t+50ms interpolation & sane Z height!
    const baseFrameIdx = Math.floor(demo.frames.length * 0.25);
    const tA = demo.frames[baseFrameIdx].timeMs;
    const tB = demo.frames[baseFrameIdx + 1].timeMs;
    const tMid = Math.round((tA + tB) * 0.5);
    const snapA = player.seekTime(tA)!;
    const snapB = player.seekTime(tB)!;
    const snapMid = player.seekTime(tMid)!;

    const povId = demo.header.localPlayerId;
    const povA = snapA.players.find((p) => p.id === povId) ?? snapA.players[0];
    const povB = snapB.players.find((p) => p.id === povA.id)!;
    const povMid = snapMid.players.find((p) => p.id === povA.id)!;

    expect(Number.isFinite(povMid.origin[2])).toBe(true);
    expect(Math.abs(povMid.origin[2])).toBeLessThan(2000);
    expect(povMid.origin[0]).toBeCloseTo((povA.origin[0] + povB.origin[0]) * 0.5, 0);
    expect(povMid.origin[1]).toBeCloseTo((povA.origin[1] + povB.origin[1]) * 0.5, 0);
    expect(povMid.origin[2]).toBeCloseTo((povA.origin[2] + povB.origin[2]) * 0.5, 0);
  }, 15_000);

  it('parses & converts dp3_golden_pbcup_20260721-175237.dm2 with 0 desyncs and DP3D re-export fidelity', () => {
    const file = findPortableDemoFile([
      'demos/dp3_golden_pbcup_20260721-175237.dm2',
      'demos/dp3_golden_pbcup_20260721-182351.dm2',
      'demos/dp3_golden_pbcup_20260721-182643.dm2',
    ]);
    if (!file) return;

    const bytes = new Uint8Array(fs.readFileSync(file));
    const parsed = parseDm2(bytes);
    expect(parsed.desyncCount).toBe(0);
    expect(parsed.mapName).toBe('pbcup');
    expect(parsed.frameCount).toBeGreaterThan(500);

    const demo = convertDm2ToParsedDemo(parsed, { filename: path.basename(file) });
    expect(demo.frames.length).toBe(parsed.segments[parsed.primarySegmentIndex].frameCount);

    const reencoded = encodeDemoContainer(demo.header, demo.frames);
    const redecoded = decodeDemoContainer(reencoded);
    expect(redecoded.header.mapName).toBe('pbcup');
    expect(redecoded.frames.length).toBe(demo.frames.length);
  }, 10_000);

  it('parses & converts castle1 demos (reel2_dop_vs_er33t_m3.dm2, reel3_er33t_vs_dop.dm2, 0010_castle1.dm2) with 0 desyncs & mid-frame interp', () => {
    const candidates = [
      findPortableDemoFile(['demos/reel2_dop_vs_er33t_m3.dm2', 'reel2_dop_vs_er33t_m3.dm2']),
      findPortableDemoFile(['demos/reel3_er33t_vs_dop.dm2', 'reel3_er33t_vs_dop.dm2']),
      findPortableDemoFile(['0010_castle1.dm2', 'demos/0010_castle1.dm2']),
    ].filter((v): v is string => Boolean(v));

    if (candidates.length === 0) return;

    for (const file of candidates) {
      const bytes = new Uint8Array(fs.readFileSync(file));
      expect(isDm2Buffer(bytes)).toBe(true);

      const parsed = parseDm2(bytes);
      expect(parsed.desyncCount, `${path.basename(file)} desyncs`).toBe(0);
      expect(parsed.unknownOpcodes, `${path.basename(file)} unknownOpcodes`).toEqual([]);
      expect(parsed.mapName).toBe('castle1');
      expect(parsed.frameCount).toBeGreaterThan(5_000);

      const demo = convertDm2ToParsedDemo(parsed, { filename: path.basename(file) });
      expect(demo.header.mapName).toBe('castle1');
      expect(demo.frames.length).toBeGreaterThan(5_000);
      expect(demo.header.roster.length).toBeGreaterThanOrEqual(2);

      const player = new DemoPlayer();
      player.load(demo);
      const idx = Math.floor(demo.frames.length * 0.2);
      const tA = demo.frames[idx].timeMs;
      const tB = demo.frames[idx + 1].timeMs;
      const snapMid = player.seekTime(Math.round((tA + tB) * 0.5))!;
      expect(snapMid.players.length).toBeGreaterThanOrEqual(1);
    }
  }, 20_000);

  it('supports &pov=<name>, auto-skip >12s dead warmup, and deferred playback on demo deep-links', () => {
    const parsed = parseDemoDeepLink('?demo=reel3_er33t_vs_dop.dm2&t=450&cam=third&pov=DirtyTaco');
    expect(parsed).not.toBeNull();
    expect(parsed!.filename).toBe('reel3_er33t_vs_dop.dm2');
    expect(parsed!.timeSec).toBe(450);
    expect(parsed!.cam).toBe('third');
    expect(parsed!.pov).toBe('DirtyTaco');

    const mockHeader = {
      durationMs: 1_600_000,
      roster: [
        { id: 'dm2_p0', name: '[Devilz]Matze', team: 2 as const, isBot: false },
        { id: 'dm2_p2', name: '[eR33t]DirtyTaco', team: 1 as const, isBot: false },
        { id: 'dm2_p3', name: '[eR33t]', team: 2 as const, isBot: false },
      ],
      markers: [
        { timeMs: 87_000, tick: 870, frameIndex: 870, kind: 'round' as const, label: 'Round started...' },
        { timeMs: 94_000, tick: 940, frameIndex: 940, kind: 'elim' as const, label: 'First elim' },
      ],
    } as unknown as Parameters<typeof resolveDemoPovPlayerId>[0];

    expect(resolveDemoPovPlayerId(mockHeader, 'DirtyTaco')).toBe('dm2_p2');
    expect(resolveDemoPovPlayerId(mockHeader, 'dirtytaco')).toBe('dm2_p2');
    expect(resolveDemoPovPlayerId(mockHeader, 'dm2_p0')).toBe('dm2_p0');
    expect(resolveDemoPovPlayerId(mockHeader, 'nonexistent')).toBeNull();

    // Skips 87s dead warmup -> starts at 84s (3s before Round 1 breakout)
    expect(resolveDefaultDemoStartMs(mockHeader)).toBe(84_000);

    // Keeps fast-starting demos (<=12s first marker) at 0s
    const fastHeader = {
      ...mockHeader,
      markers: [{ timeMs: 3_000, tick: 30, frameIndex: 30, kind: 'elim' as const, label: 'Instant action' }],
    };
    expect(resolveDefaultDemoStartMs(fastHeader)).toBe(0);
  });
});
