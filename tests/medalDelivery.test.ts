import { expect, it } from 'vitest';
import { MapRepository } from '../apps/server/src/mapRepo.js';
import { GameRoom } from '../apps/server/src/roomManager.js';
import { MedalBook } from '../apps/client/src/core/medalBook.js';
import { SIM_TICK_RATE, type MedalEvent, type WorldSnapshot } from '../packages/sim/src/index.js';

// The binary path only carries awards in metadata. A quiet lane must still
// announce a settled chain, even with no score, roster, or pickup updates.
it('delivers a delayed double once on binary and JSON, then clears the event', () => {
  class PracticeField extends MapRepository {
    override listCatalog() { return []; }
  }
  const room = new GameRoom('medals', 'Medals', new PracticeField(), 'builtin_speedball', 'ctf', 4);
  const world = room.world;
  while (world.retireOneBot()) { /* fixed, human-controlled roster */ }
  world.updateSettings({ ruleset: 'q2_un_nerfed', lagCompMode: 'off' });
  const shooter = world.addPlayer('shooter', 'Shooter', false, 1);
  const first = world.addPlayer('first', 'First', false, 2);
  const second = world.addPlayer('second', 'Second', false, 2);
  const reserve = world.addPlayer('reserve', 'Reserve', false, 2);
  shooter.pmove.origin = [-420, 260, 24.05];
  first.pmove.origin = [-220, 260, 24.05];
  second.pmove.origin = [-60, 260, 24.05];
  reserve.pmove.origin = [520, -260, 24.05];
  world.switchMarker(shooter, 'carbine');
  shooter.barrel = 'steel';
  const binary = new MedalBook(), json = new MedalBook();
  let metadata: MedalEvent[] | undefined;
  let jsonSnap: WorldSnapshot | undefined;
  let packetCount = 0;
  room.clients.set(shooter.id, {
    id: shooter.id, binary: true, longRespawns: true,
    send(msg) { if (msg.type === 'meta') metadata = msg.medals; },
    sendBinary() { packetCount++; },
  });
  room.clients.set(reserve.id, {
    id: reserve.id,
    send(msg) { if (msg.type === 'snapshot') jsonSnap = msg.snapshot; },
  });
  let clock = 0;
  room.stepRealTime(0, [], 1);
  function advance(ticks: number) {
    for (let i = 0; i < ticks; i++) {
      clock += 1000 / SIM_TICK_RATE;
      const snap = room.stepRealTime(clock, [], 1)!;
      binary.observe({ ...snap, medals: metadata }, shooter.id, false);
      if (jsonSnap) json.observe(jsonSnap, shooter.id, false);
    }
  }
  advance(2);
  const input = { dtMs: 16, forward: 0, right: 0, yaw: 0, pitch: 0, jump: false, crouch: false };
  for (const seq of [1, 3]) {
    world.applyHumanInput(shooter.id, { ...input, seq, fire: true });
    advance(1);
    world.applyHumanInput(shooter.id, { ...input, seq: seq + 1, fire: false });
    advance(45);
  }
  expect(shooter.kills).toBe(2);
  expect(binary.unlocked).toBe(0);
  advance(2 * SIM_TICK_RATE);
  expect(json.totals).toEqual({ double: 1 });
  expect(binary.totals).toEqual(json.totals);
  expect(metadata?.[0].awards).toEqual(['double']);
  advance(2 * SIM_TICK_RATE);
  expect(metadata).toEqual([]);
  expect(binary.totals).toEqual({ double: 1 });
  expect(json.totals).toEqual(binary.totals);
  expect(packetCount).toBe(world.tick);
});
