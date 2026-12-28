import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { buildBuiltinSpeedballMap } from '../packages/bsp/src/index.js';
import {
  MatchWorld,
  WorldSnapshot,
  encodeBinarySnapshot,
} from '../packages/sim/src/index.js';
import {
  DEFAULT_HIGHLIGHT_MAX_BYTES,
  DEFAULT_HIGHLIGHT_MAX_FRAMES,
  DEFAULT_KEYFRAME_INTERVAL,
  DEMO_FLAG_HAS_KEYFRAME_INDEX,
  DEMO_FORMAT_VERSION,
  DEMO_MAGIC,
  DemoFrameRecord,
  DemoHeader,
  DemoPlayer,
  DemoRecorder,
  DemoStudioBridge,
  MAX_PLAYBACK_SPEED,
  MIN_PLAYBACK_SPEED,
  PLAYBACK_SPEEDS,
  buildDemoDecodeContext,
  clampPlaybackSpeed,
  createDemoStudio,
  decodeDemoContainer,
  decodeDemoFrameAt,
  encodeDemoContainer,
  findFrameIndexForTime,
  formatPlaybackSpeed,
  formatReplayTimeMs,
  getMarkerColorCss,
  interpolateWorldSnapshots,
  lerpAngleShortestArc,
} from '../apps/client/src/replay/index.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const REPLAY_DIR = path.join(REPO_ROOT, 'apps', 'client', 'src', 'replay');

const EXPECTED_REPLAY_FILES = [
  'demoFormat.ts',
  'demoRecorder.ts',
  'demoPlayer.ts',
  'replayUi.ts',
  'dm2Parser.ts',
  'dm2Converter.ts',
  'index.ts',
];

/**
 * Generates realistic sequential `WorldSnapshot` frames from a real `@dp3/sim` `MatchWorld`,
 * optionally injecting synthetic kill / flag capture events at deterministic ticks.
 */
function buildSyntheticMatchSnapshots(
  frameCount: number,
  opts?: { dtMs?: number; injectEvents?: boolean },
): { world: MatchWorld; snaps: WorldSnapshot[] } {
  const dtMs = opts?.dtMs ?? 16;
  const map = buildBuiltinSpeedballMap();
  const world = new MatchWorld('demo-room', 'DemoArena', map, 'ctf');
  const p1 = world.addPlayer('h1', 'Blitz', false, 1);
  const p2 = world.addPlayer('b1', 'Jitspoe', true, 2);
  world.addPlayer('b2', 'RampSlide', true, 1);

  const snaps: WorldSnapshot[] = [];
  const baseTime = 100_000;

  for (let i = 0; i < frameCount; i++) {
    // Move players deterministically along smooth trajectories (including yaw wrap near +/-PI!)
    p1.pmove.origin = [-200 + i * 3.0, 40 + Math.sin(i * 0.1) * 18, 24];
    p1.pmove.velocity = [190, Math.cos(i * 0.1) * 60, 0];
    p1.yaw = ((Math.PI - 0.3 + i * 0.04) + Math.PI) % (Math.PI * 2) - Math.PI;
    p1.pitch = Math.sin(i * 0.05) * 0.15;

    p2.pmove.origin = [220 - i * 2.0, -40, 24];
    p2.pmove.velocity = [-125, 0, 0];
    p2.yaw = -Math.PI + 0.2;

    const { tickSplats } = world.step();
    const snap = world.buildSnapshot([world.getSummary(8)], tickSplats);
    snap.serverTimeMs = baseTime + i * dtMs;
    snap.tick = i + 1;

    if (opts?.injectEvents) {
      if (i === Math.floor(frameCount * 0.25)) {
        snap.kills = [
          {
            id: 501,
            timeMs: snap.serverTimeMs,
            killer: 'Blitz',
            killerTeam: 1,
            victim: 'Jitspoe',
            victimTeam: 2,
            marker: 'autococker',
          },
        ];
      }
      if (i === Math.floor(frameCount * 0.5)) {
        snap.announcements = [
          {
            id: 601,
            timeMs: snap.serverTimeMs,
            text: 'Blitz grabbed the Blue flag!',
            color: 'blue',
          },
        ];
      }
      if (i === Math.floor(frameCount * 0.75)) {
        snap.scores = { 1: 1, 2: 0 };
        snap.announcements = [
          {
            id: 602,
            timeMs: snap.serverTimeMs,
            text: 'Blitz captured the Blue flag for Purple!',
            color: 'purple',
          },
        ];
      }
      if (i > Math.floor(frameCount * 0.75)) {
        snap.scores = { 1: 1, 2: 0 };
      }
    }

    snaps.push(snap);
  }

  return { world, snaps };
}

// ============================================================================
// 0. STATIC SAFETY GUARDRAIL
// ============================================================================

describe('Round 6 Lane L: Replay module static safety guardrails', () => {
  it('delivers all 5 standalone modules under apps/client/src/replay/ with zero bare "three" imports', () => {
    expect(fs.existsSync(REPLAY_DIR)).toBe(true);
    const files = fs
      .readdirSync(REPLAY_DIR, { withFileTypes: true })
      .filter((d) => d.isFile() && d.name.endsWith('.ts'))
      .map((d) => path.join(REPLAY_DIR, d.name));
    const basenames = files.map((f) => path.basename(f));
    for (const expected of EXPECTED_REPLAY_FILES) {
      expect(basenames).toContain(expected);
    }

    const bareThreeImport = /(?:import|export)\s+[^'"]*from\s+['"]three['"]/;
    const violations = files.filter((f) => bareThreeImport.test(fs.readFileSync(f, 'utf8')));
    expect(violations).toEqual([]);
  });
});

// ============================================================================
// 1. .dp3demo BINARY CONTAINER FORMAT (demoFormat.ts)
// ============================================================================

describe('Round 6 Lane L: .dp3demo binary container encode/decode & O(1) seek (demoFormat.ts)', () => {
  it('roundtrips DP3D magic, header, roster, markers, keyframe index & exact binary snapshots', () => {
    const { world, snaps } = buildSyntheticMatchSnapshots(100, { dtMs: 16, injectEvents: true });
    const meta = world.buildMetaMessage([world.getSummary(8)]);
    const startMs = snaps[0].serverTimeMs;

    const frames: DemoFrameRecord[] = snaps.map((s) => ({
      timeMs: s.serverTimeMs - startMs,
      tick: s.tick,
      payload: encodeBinarySnapshot(s, world.playerIdToSlot, true),
    }));

    const header: DemoHeader = {
      formatVersion: DEMO_FORMAT_VERSION,
      recordedAtIso: '2026-12-26T18:25:00.000Z',
      roomId: meta.roomId,
      mapName: meta.mapName,
      mapTitle: meta.mapTitle,
      mode: meta.mode,
      ruleset: 'classic_dp2_golden',
      physicsPreset: 'q2_plus_arena',
      lagCompMode: 'off',
      tickRate: 64,
      teamColors: meta.teamColors,
      flagIds: meta.flagIds ?? [],
      platIds: meta.platIds ?? [],
      roster: meta.roster,
      localPlayerId: 'h1',
      durationMs: frames[frames.length - 1].timeMs,
      startTimeMs: startMs,
      markers: [
        { timeMs: frames[25].timeMs, tick: frames[25].tick, frameIndex: 25, kind: 'elim', label: 'Blitz tagged Jitspoe', team: 1, actorId: 'h1' },
        { timeMs: frames[75].timeMs, tick: frames[75].tick, frameIndex: 75, kind: 'capture', label: 'Purple flag capture', team: 1, actorId: 'h1' },
      ],
    };

    const bytes = encodeDemoContainer(header, frames, DEFAULT_KEYFRAME_INTERVAL);

    // Verify exact DP3D magic & header prefix fields
    expect(String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3])).toBe(DEMO_MAGIC);
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    expect(dv.getUint16(4, true)).toBe(DEMO_FORMAT_VERSION);
    expect((dv.getUint16(6, true) & DEMO_FLAG_HAS_KEYFRAME_INDEX) !== 0).toBe(true);
    expect(dv.getUint32(12, true)).toBe(100);

    // Subarray byteOffset safety test: wrap bytes inside a padded parent buffer!
    const padded = new Uint8Array(bytes.byteLength + 17);
    padded.set(bytes, 11);
    const sub = padded.subarray(11, 11 + bytes.byteLength);

    const parsed = decodeDemoContainer(sub);
    expect(parsed.totalBytes).toBe(bytes.byteLength);
    expect(parsed.header.mapName).toBe(meta.mapName);
    expect(parsed.header.localPlayerId).toBe('h1');
    expect(parsed.header.roster.length).toBe(3);
    expect(parsed.header.markers.length).toBe(2);
    expect(parsed.frames.length).toBe(100);
    expect(parsed.keyframes.length).toBeGreaterThanOrEqual(4);

    // Verify keyframe-accelerated O(1) time seek across boundaries & midpoints
    expect(findFrameIndexForTime(parsed, -50)).toBe(0);
    expect(findFrameIndexForTime(parsed, 0)).toBe(0);
    expect(findFrameIndexForTime(parsed, 32 * 16)).toBe(32);
    expect(findFrameIndexForTime(parsed, 50 * 16 + 8)).toBe(50);
    expect(findFrameIndexForTime(parsed, 999_999)).toBe(99);

    // Verify exact decoded player/flag/score fidelity across @dp3/sim binary codec!
    const { ctx, base } = buildDemoDecodeContext(parsed.header);
    const dec0 = decodeDemoFrameAt(parsed, 0);
    const dec80 = decodeDemoFrameAt(parsed, 80, ctx, base);

    expect(dec0.tick).toBe(snaps[0].tick);
    expect(dec0.players.length).toBe(3);
    expect(dec0.players.find((p) => p.id === 'h1')?.origin[0]).toBeCloseTo(snaps[0].players.find((p) => p.id === 'h1')!.origin[0], 1);

    expect(dec80.tick).toBe(snaps[80].tick);
    expect(dec80.scores[1]).toBe(1);
    expect(dec80.players.find((p) => p.id === 'h1')?.origin[0]).toBeCloseTo(snaps[80].players.find((p) => p.id === 'h1')!.origin[0], 1);
    expect(dec80.flags.length).toBe(snaps[80].flags.length);
  });

  it('rejects bad magic, unsupported version, truncated buffers, and corrupt payloads cleanly', () => {
    expect(() => decodeDemoContainer(new Uint8Array(8))).toThrow();

    const badMagic = new Uint8Array(64);
    badMagic.set([0x42, 0x41, 0x44, 0x21], 0);
    expect(() => decodeDemoContainer(badMagic)).toThrow(/magic/i);

    const badVer = new Uint8Array(64);
    badVer.set([0x44, 0x50, 0x33, 0x44], 0);
    new DataView(badVer.buffer).setUint16(4, 99, true);
    expect(() => decodeDemoContainer(badVer)).toThrow(/version/i);

    // Truncated real container
    const { world, snaps } = buildSyntheticMatchSnapshots(8);
    const meta = world.buildMetaMessage([world.getSummary(8)]);
    const valid = encodeDemoContainer(
      {
        formatVersion: 1,
        recordedAtIso: '2026-12-26T00:00:00Z',
        roomId: meta.roomId,
        mapName: meta.mapName,
        mapTitle: meta.mapTitle,
        mode: meta.mode,
        ruleset: 'classic_dp2_golden',
        physicsPreset: 'q2_plus_arena',
        lagCompMode: 'off',
        tickRate: 64,
        teamColors: meta.teamColors,
        flagIds: meta.flagIds ?? [],
        platIds: meta.platIds ?? [],
        roster: meta.roster,
        localPlayerId: 'h1',
        durationMs: 112,
        startTimeMs: snaps[0].serverTimeMs,
        markers: [],
      },
      snaps.map((s, idx) => ({
        timeMs: idx * 16,
        tick: s.tick,
        payload: encodeBinarySnapshot(s, world.playerIdToSlot, true),
      })),
    );
    expect(() => decodeDemoContainer(valid.subarray(0, valid.byteLength - 20))).toThrow();
  });
});

// ============================================================================
// 2. ROLLING 20s (< 1 MB) INSTANT-HIGHLIGHT RING & LIVE RECORDER (demoRecorder.ts)
// ============================================================================

describe('Round 6 Lane L: DemoRecorder & rolling < 1 MB instant-highlight ring (demoRecorder.ts)', () => {
  it('enforces strict < 1 MB RAM cap across 2,200+ snapshots and exports normalized 15s highlights with markers', () => {
    expect(DEFAULT_HIGHLIGHT_MAX_BYTES).toBeLessThan(1024 * 1024);

    // Use a 64Hz stream of 2,200 frames (~34.4s) to stress-test full circular ring wrap-around!
    const { snaps } = buildSyntheticMatchSnapshots(2200, { dtMs: 16, injectEvents: false });

    // Inject an early marker (outside last 15s -> must be excluded from 15s highlight)
    // and two recent markers (inside last 15s -> must be preserved with t >= 0!)
    snaps[200].kills = [
      {
        id: 1001,
        timeMs: snaps[200].serverTimeMs,
        killer: 'Blitz',
        killerTeam: 1,
        victim: 'Jitspoe',
        victimTeam: 2,
        marker: 'autococker',
      },
    ];
    snaps[1850].kills = [
      {
        id: 1002,
        timeMs: snaps[1850].serverTimeMs,
        killer: 'Blitz',
        killerTeam: 1,
        victim: 'Jitspoe',
        victimTeam: 2,
        marker: 'automag',
      },
    ];
    snaps[2050].announcements = [
      {
        id: 2001,
        timeMs: snaps[2050].serverTimeMs,
        text: 'Blitz captured the Blue flag!',
        color: 'purple',
      },
    ];

    const recorder = new DemoRecorder({
      meta: { localPlayerId: 'h1', mapName: 'builtin_speedball', mode: 'ctf' },
    });

    for (let i = 0; i < snaps.length; i++) {
      recorder.pushSnapshot(snaps[i]);
    }

    const stats = recorder.getStats();
    expect(stats.recording).toBe(false);
    expect(stats.highlightBytes).toBeGreaterThan(0);
    expect(stats.highlightBytes).toBeLessThan(1024 * 1024); // strictly < 1 MB hard cap!
    expect(stats.highlightCapacityBytes).toBeLessThan(1024 * 1024);
    expect(stats.highlightFrames).toBeLessThanOrEqual(DEFAULT_HIGHLIGHT_MAX_FRAMES);
    expect(stats.highlightDurationMs).toBeLessThanOrEqual(20_500);

    // Capture last 15s instant highlight -> valid standalone .dp3demo normalized to t=0!
    const highlightBytes = recorder.captureHighlight(15);
    expect(highlightBytes).not.toBeNull();
    const parsed = decodeDemoContainer(highlightBytes!);
    expect(parsed.header.isHighlight).toBe(true);
    expect(parsed.frames[0].timeMs).toBe(0);
    expect(parsed.header.durationMs).toBeGreaterThan(14_000);
    expect(parsed.header.durationMs).toBeLessThanOrEqual(15_200);

    // Early marker at frame 200 excluded; recent elim (1850) & capture (2050) included and normalized!
    expect(parsed.header.markers.some((m) => m.kind === 'elim')).toBe(true);
    expect(parsed.header.markers.some((m) => m.kind === 'capture')).toBe(true);
    expect(parsed.header.markers.length).toBe(2);
    for (const m of parsed.header.markers) {
      expect(m.timeMs).toBeGreaterThanOrEqual(0);
      expect(m.timeMs).toBeLessThanOrEqual(parsed.header.durationMs);
      expect(m.frameIndex).toBeGreaterThanOrEqual(0);
      expect(m.frameIndex).toBeLessThan(parsed.frames.length);
    }

    // Decoded tail snapshot matches last pushed snapshot accurately
    const lastDecoded = decodeDemoFrameAt(parsed, parsed.frames.length - 1);
    expect(lastDecoded.tick).toBe(snaps[snaps.length - 1].tick);
  });

  it('records full live match sessions with deduplicated markers and clean start/stop lifecycle', () => {
    const { snaps } = buildSyntheticMatchSnapshots(60, { dtMs: 16, injectEvents: true });
    const recorder = new DemoRecorder();
    recorder.startRecording({ localPlayerId: 'h1', mapName: 'pbcup', mode: 'ctf' });
    expect(recorder.isRecording()).toBe(true);

    for (const s of snaps) recorder.pushSnapshot(s);
    expect(recorder.getStats().recordedFrames).toBe(60);

    const demoBytes = recorder.stopRecording();
    expect(recorder.isRecording()).toBe(false);
    expect(demoBytes).not.toBeNull();

    const parsed = decodeDemoContainer(demoBytes!);
    expect(parsed.header.isHighlight).toBeFalsy();
    expect(parsed.frames.length).toBe(60);
    expect(parsed.header.markers.some((m) => m.kind === 'elim')).toBe(true);
    expect(parsed.header.markers.some((m) => m.kind === 'grab')).toBe(true);
    expect(parsed.header.markers.some((m) => m.kind === 'capture')).toBe(true);
  });
});

// ============================================================================
// 3. SCRUBBABLE PLAYBACK ENGINE (demoPlayer.ts)
// ============================================================================

describe('Round 6 Lane L: DemoPlayer (O(1) seek, interpolation, speeds, markers & POV switching)', () => {
  it('interpolates positions and shortest-arc yaw across +/-PI seam without spinning backward', () => {
    expect(lerpAngleShortestArc(Math.PI - 0.1, -Math.PI + 0.1, 0.5)).toBeCloseTo(Math.PI, 4);
    expect(lerpAngleShortestArc(-Math.PI + 0.1, Math.PI - 0.1, 0.5)).toBeCloseTo(-Math.PI, 4);

    const { snaps } = buildSyntheticMatchSnapshots(2, { dtMs: 16 });
    const a = snaps[0];
    const b = snaps[1];
    a.players[0].origin = [0, 0, 24];
    b.players[0].origin = [100, 50, 24];
    a.players[0].yaw = Math.PI - 0.1;
    b.players[0].yaw = -Math.PI + 0.1;

    const mid = interpolateWorldSnapshots(a, b, 0.5);
    expect(mid.players[0].origin[0]).toBeCloseTo(50, 3);
    expect(mid.players[0].origin[1]).toBeCloseTo(25, 3);
    expect(Math.abs(Math.abs(mid.players[0].yaw) - Math.PI)).toBeLessThan(0.05);

    // Teleport snap guard (> 384u single-tick jump does not linearly smear across arena)
    b.players[0].origin = [1000, 0, 24];
    const snapped = interpolateWorldSnapshots(a, b, 0.5);
    expect(snapped.players[0].origin[0] === 0 || snapped.players[0].origin[0] === 1000).toBe(true);
  });

  it('seeks O(1) across 120 frames, clamps/cycles speeds 0.25x-2x, jumps markers, and switches POVs', () => {
    const { snaps } = buildSyntheticMatchSnapshots(120, { dtMs: 16, injectEvents: true });
    const recorder = new DemoRecorder();
    recorder.startRecording({ localPlayerId: 'h1', mapName: 'pbcup', mode: 'ctf' });
    for (const s of snaps) recorder.pushSnapshot(s);
    const bytes = recorder.stopRecording()!;

    const player = new DemoPlayer();
    expect(player.isLoaded()).toBe(false);
    expect(player.update(0.016)).toBeNull();

    const header = player.load(bytes);
    expect(player.isLoaded()).toBe(true);
    expect(header.localPlayerId).toBe('h1');
    expect(player.getState().povPlayerId).toBe('h1');

    // Speed clamping & exact 0.25 -> 0.5 -> 1 -> 2 -> 0.25 cycle
    expect(PLAYBACK_SPEEDS).toEqual([0.25, 0.5, 1, 2]);
    expect(clampPlaybackSpeed(0.01)).toBe(MIN_PLAYBACK_SPEED);
    expect(clampPlaybackSpeed(10)).toBe(MAX_PLAYBACK_SPEED);
    expect(player.setSpeed(0.1)).toBe(0.25);
    expect(player.cycleSpeed()).toBe(0.5);
    expect(player.cycleSpeed()).toBe(1);
    expect(player.cycleSpeed()).toBe(2);
    expect(player.cycleSpeed()).toBe(0.25);

    // Seek accuracy & inter-tick sampling
    const midTime = 60 * 16 + 8;
    const midSnap = player.seekTime(midTime)!;
    expect(midSnap).not.toBeNull();
    expect(player.getState().currentFrameIndex).toBe(60);
    const expectedX =
      (snaps[60].players.find((p) => p.id === 'h1')!.origin[0] +
        snaps[61].players.find((p) => p.id === 'h1')!.origin[0]) *
      0.5;
    expect(midSnap.players.find((p) => p.id === 'h1')!.origin[0]).toBeCloseTo(expectedX, 0);

    // Playback advance, pause freeze, and end clamp
    player.seekTime(0);
    player.setSpeed(2);
    player.play();
    player.update(0.1); // 0.1s * 2x = 200ms
    expect(player.getState().currentTimeMs).toBeCloseTo(200, 1);

    player.pause();
    const pausedTime = player.getState().currentTimeMs;
    expect(player.update(0.2)).not.toBeNull();
    expect(player.getState().currentTimeMs).toBe(pausedTime);

    player.play();
    player.update(10); // past end -> clamps cleanly to durationMs & marks ended
    expect(player.getState().currentTimeMs).toBe(header.durationMs);
    expect(player.getState().ended).toBe(true);

    // Marker navigation
    player.seekTime(0);
    expect(player.jumpToNextMarker('elim')).not.toBeNull();
    const elimTime = player.getState().currentTimeMs;
    expect(player.jumpToNextMarker('capture')).not.toBeNull();
    expect(player.getState().currentTimeMs).toBeGreaterThan(elimTime);
    expect(player.jumpToPrevMarker('elim')).not.toBeNull();
    expect(player.getState().currentTimeMs).toBeCloseTo(elimTime, 1);

    // POV switching across all players + free cam
    const povs = player.getAvailablePovs();
    expect(povs.length).toBe(3);
    const nextId = player.cyclePov(1);
    expect(nextId).not.toBe('h1');
    expect(player.getActivePovPlayer()?.id).toBe(nextId);

    player.setPovMode('free');
    expect(player.getState().povMode).toBe('free');
    expect(player.setPovPlayer('b1')).toBe(true);
    expect(player.getState().povPlayerId).toBe('b1');
    player.setPovMode('first_person');
    expect(player.getActivePovPlayer()?.id).toBe('b1');
  });
});

// ============================================================================
// 4. END-TO-END createDemoStudio(mockBridge) & ZERO SIDE-EFFECTS WHEN IDLE
// ============================================================================

describe('Round 6 Lane L: createDemoStudio end-to-end & zero side-effects when idle (index.ts)', () => {
  it('triggers strictly zero bridge/DOM side-effects when idle and runs full record -> load -> play -> scrub -> download -> exit flow', () => {
    const onReplayStart = vi.fn();
    const onReplayFrame = vi.fn();
    const onReplayStop = vi.fn();
    const onDownloadDemo = vi.fn();
    const onToast = vi.fn();
    const getMountRoot = vi.fn(() => null);

    const bridge: DemoStudioBridge = {
      onReplayStart,
      onReplayFrame,
      onReplayStop,
      onDownloadDemo,
      onToast,
      getMountRoot,
    };

    const studio = createDemoStudio(bridge, { bindKeyboard: false });

    // Strictly idle: ZERO bridge or DOM side-effects!
    expect(studio.isReplaying()).toBe(false);
    expect(studio.isRecording()).toBe(false);
    expect(studio.ui.isVisible()).toBe(false);
    for (let i = 0; i < 60; i++) {
      expect(studio.update(1 / 180)).toBeNull();
    }
    expect(onReplayStart).not.toHaveBeenCalled();
    expect(onReplayFrame).not.toHaveBeenCalled();
    expect(onReplayStop).not.toHaveBeenCalled();
    expect(onDownloadDemo).not.toHaveBeenCalled();
    expect(onToast).not.toHaveBeenCalled();
    expect(getMountRoot).not.toHaveBeenCalled();

    // Record a live match
    const { snaps } = buildSyntheticMatchSnapshots(64, { dtMs: 16, injectEvents: true });
    studio.startRecording({ localPlayerId: 'h1', mapName: 'pbcup', mode: 'ctf' });
    expect(studio.isRecording()).toBe(true);
    for (const s of snaps) {
      studio.pushLiveSnapshot(s);
    }
    const demoBytes = studio.stopRecording();
    expect(studio.isRecording()).toBe(false);
    expect(demoBytes).not.toBeNull();

    // Load & play replay
    const header = studio.loadDemo(demoBytes!, { autoPlay: true, showUi: false });
    expect(studio.isReplaying()).toBe(true);
    expect(header.mapName).toBe('builtin_speedball');
    expect(onReplayStart).toHaveBeenCalledTimes(1);
    expect(onReplayFrame).toHaveBeenCalled();

    // Pure ReplayUi formatting helpers
    expect(formatReplayTimeMs(65_400)).toBe('01:05.4');
    expect(formatPlaybackSpeed(0.25)).toBe('0.25×');
    expect(formatPlaybackSpeed(2)).toBe('2×');
    expect(getMarkerColorCss({ timeMs: 0, tick: 1, frameIndex: 0, kind: 'capture', label: 'cap' })).toBe('#ffd24c');

    // Advance playback & scrub
    const frameCallsBefore = onReplayFrame.mock.calls.length;
    const stepped = studio.update(0.1);
    expect(stepped).not.toBeNull();
    expect(onReplayFrame.mock.calls.length).toBe(frameCallsBefore + 1);

    studio.player.seekProgress(0.5);
    expect(studio.player.getState().progress01).toBeCloseTo(0.5, 1);

    // Download .dp3demo via bridge
    expect(studio.downloadDemo()).toBe(true);
    expect(onDownloadDemo).toHaveBeenCalledTimes(1);
    const [dlBytes, dlName] = onDownloadDemo.mock.calls[0];
    expect(dlBytes).toBeInstanceOf(Uint8Array);
    expect(String.fromCharCode(dlBytes[0], dlBytes[1], dlBytes[2], dlBytes[3])).toBe(DEMO_MAGIC);
    expect(dlName).toMatch(/\.dp3demo$/);

    // Exit replay cleanly
    studio.exitReplay();
    expect(studio.isReplaying()).toBe(false);
    expect(onReplayStop).toHaveBeenCalledTimes(1);
    expect(studio.update(0.016)).toBeNull();

    studio.dispose();
  });
});
