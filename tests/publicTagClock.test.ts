import { describe, expect, it } from 'vitest';
import { buildBuiltinSpeedballMap } from '../packages/bsp/src/index.js';
import { GameRoom, type ClientConnection } from '../apps/server/src/roomManager.js';
import { MapRepository } from '../apps/server/src/mapRepo.js';
import {
  buildPublicRoomSettings, buildScrimRoomSettings, decodeBinarySnapshot,
  encodeBinarySnapshot, LEGACY_RESPAWN_MAX_MS, publicCtfRespawnMs, MatchWorld, SIM_TICK_RATE,
  type BinaryDecodeContext, type ServerMessage,
} from '../packages/sim/src/index.js';

function context(world: MatchWorld): BinaryDecodeContext {
  const meta = world.buildMetaMessage([]);
  return { ...meta, slotToPlayer: new Map(meta.roster.map(r => [r.slot, r])) };
}

function match(name: string, scrim = false) {
  const map = buildBuiltinSpeedballMap();
  map.name = name;
  return new MatchWorld('test', 'Test', map, 'ctf',
    scrim ? buildScrimRoomSettings('ctf') : buildPublicRoomSettings('ctf'));
}

describe('Public CTF tag clocks', () => {
  it.each([
    ['blitz', 10], ['pbcup', 30], ['airtime', 30], ['castle1', 30],
    ['propaint2', 45], ['pbcup_2fort5', 60], ['midnight2', 30], ['icecap', 10],
  ] as const)('returns both teams on the %s clock after %i seconds', (name, seconds) => {
    const w = match(name);
    const a = w.addPlayer('a', 'Player', false, 1);
    const b = w.addPlayer('b', 'Bot', true, 2);
    w.addPlayer('c', 'Mate', true, 1);
    w.addPlayer('d', 'Mate', true, 2);
    a.pmove.origin = [0, 0, -900];
    b.pmove.origin = [0, 0, -900];
    w.step();
    expect(a.respawnAtMs - w.serverTimeMs).toBe(seconds * 1000);
    expect(b.respawnAtMs).toBe(a.respawnAtMs);
    for (let i = 1; i < seconds * SIM_TICK_RATE; i++) w.step();
    expect(a.alive || b.alive).toBe(false);
    w.step();
    expect(a.alive && b.alive).toBe(true);
    expect(w.roundNumber).toBe(1);
  });

  it('estimates custom field size using opposing and neutral flags, ignoring same-team distances', () => {
    const map = buildBuiltinSpeedballMap();
    const base = map.bases.find(b => b.team === 1)!;
    const custom = { name: 'Custom', bases: [base], flags: [map.flags[0]] };
    custom.flags[0].team = 1;
    custom.flags[0].origin = [base.center[0] + 9000, base.center[1], base.center[2]];
    expect(publicCtfRespawnMs(custom)).toBe(10_000);
    custom.flags[0].team = 0;
    expect(publicCtfRespawnMs(custom)).toBe(60_000);
    custom.flags[0].team = 2;
    custom.flags[0].origin[0] = base.center[0] + 3000;
    expect(publicCtfRespawnMs(custom)).toBe(30_000);
  });

  it('keeps the scrim ruleset on the longest public map', () => {
    const w = match('pbcup_2fort5', true);
    const a = w.addPlayer('a', 'Player', false, 1);
    w.addPlayer('b', 'Bot', true, 2);
    a.pmove.origin = [0, 0, -900];
    w.step();
    expect(a.respawnAtMs - w.serverTimeMs).toBe(w.getRuleset().ctfRespawnMs);
    expect(w.roundState).toBe('active');
  });

  it('keeps a long wait across a rejoin but lets a wipe clear it', () => {
    const w = match('pbcup_2fort5');
    const h = w.addPlayer('h', 'Player', false, 1);
    const mate = w.addPlayer('mate', 'Mate', true, 1);
    w.addPlayer('other', 'Other', true, 2);
    h.pmove.origin = [0, 0, -900];
    w.step();
    const due = h.respawnAtMs;
    w.removePlayer(h.id);
    for (let i = 0; i < 15 * SIM_TICK_RATE; i++) w.step();
    const back = w.addPlayer(h.id, h.name, false, 1);
    expect(back.respawnAtMs).toBe(due);
    expect(back.alive).toBe(false);
    mate.pmove.origin = [0, 0, -900];
    w.step();
    expect(w.roundState).toBe('intermission');
    expect(w.buildSnapshot([], []).players.every(p => p.respawnMs === 0)).toBe(true);
    for (let i = 0; i < 4 * SIM_TICK_RATE && !back.alive; i++) w.step();
    expect(back.alive).toBe(true);
    expect(w.serverTimeMs).toBeLessThan(due);
  });

  it('preserves the short timer format, long countdown, pose and adjacent fields in a reused snapshot', () => {
    const w = match('pbcup_2fort5');
    w.addPlayer('a', 'Player', false, 1);
    w.addPlayer('b', 'Other', true, 2);
    const source = w.buildSnapshot([], []), out = w.buildSnapshot([], []);
    const player = source.players[0];
    player.alive = false;
    player.eliminatedPose = 'kneel';
    player.co2Size = '20oz';
    player.co2SwappingMs = 500;
    player.lastAckSeq = 123456;
    const ctx = context(w);
    const size = encodeBinarySnapshot(source, w.playerIdToSlot, true).length;
    let last = Infinity;
    for (const ms of [60_000, 59_999, 51_200, 51_100, 45_000, 30_000, 25_600, 25_500, 12_751,
        LEGACY_RESPAWN_MAX_MS, 12_749, 10_000, 2_000, 1, 0]) {
      player.respawnMs = ms;
      const bytes = encodeBinarySnapshot(source, w.playerIdToSlot, true);
      expect(bytes.length).toBe(size);
      const unit = ms > LEGACY_RESPAWN_MAX_MS ? 100 : 50;
      if (ms <= LEGACY_RESPAWN_MAX_MS) {
        expect(bytes[40 + 4] & 0xc0).toBe(0);
        expect(bytes[40 + 31]).toBe(Math.ceil(ms / 50));
      }
      decodeBinarySnapshot(bytes, ctx, out);
      expect(out.players[0]).toMatchObject({
        respawnMs: Math.ceil(ms / unit) * unit, co2Size: '20oz', eliminatedPose: 'kneel',
        co2SwappingMs: 500, lastAckSeq: 123456,
      });
      expect(out.players[0].respawnMs).toBeLessThanOrEqual(last);
      last = out.players[0].respawnMs;
      expect(out.players[1].respawnMs).toBe(0);
    }
  });

  it('falls back only for an old tab on a long wait, then restores binary without dropping hand support', () => {
    class TestMaps extends MapRepository { override listCatalog() { return []; } }
    const r = new GameRoom('room-1', 'Test', new TestMaps(), 'builtin_speedball', 'ctf', 4);
    const json: ServerMessage[] = [], legacy: Uint8Array[] = [], extended: Uint8Array[] = [];
    const old: ClientConnection = {
      id: 'old', binary: true, send: m => json.push(m), sendBinary: b => legacy.push(b),
    };
    const current: ClientConnection = {
      id: 'new', binary: true, longRespawns: true, send() {}, sendBinary: b => extended.push(b),
    };
    const t = Date.now();
    r.stepRealTime(t, [], 1); // Establish a deterministic room clock before anyone joins.
    r.addHuman(old, 'Old');
    r.addHuman(current, 'New');
    r.broadcastMapSwitch([]);
    expect(json.some(m => m.type === 'welcome' && m.markerHandVersion === 1)).toBe(true);
    const w = r.world;
    const p = w.players.get(old.id)!;
    p.pmove.origin = [0, 0, -900];
    w.step();
    expect(p.alive).toBe(false);
    p.respawnAtMs = w.serverTimeMs + 60_000;
    r.stepRealTime(t + 1000 / SIM_TICK_RATE, [], 1); // even tick for 32 Hz JSON
    expect(legacy).toHaveLength(0);
    const full = json.find(m => m.type === 'snapshot');
    expect(full?.type).toBe('snapshot');
    expect(full?.snapshot.players.find(o => o.id === old.id)?.respawnMs).toBeGreaterThan(59_800);
    expect(extended).toHaveLength(1);
    const out = w.buildSnapshot([], []);
    decodeBinarySnapshot(extended[0], context(w), out);
    expect(out.players.find(o => o.id === old.id)?.respawnMs).toBeGreaterThan(59_800);
    p.respawnAtMs = w.serverTimeMs + LEGACY_RESPAWN_MAX_MS;
    r.stepRealTime(t + 100, [], 1);
    expect(legacy).toHaveLength(1);
    expect(extended).toHaveLength(2);
    expect(legacy[0]).toEqual(extended[1]);
  });
});
