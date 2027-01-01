import { describe, expect, it } from 'vitest';
import { buildBuiltinSpeedballMap } from '../packages/bsp/src/index.js';
import { MapRepository } from '../apps/server/src/mapRepo.js';
import { BotDirector } from '../packages/bots/src/index.js';
import {
  buildPublicRoomSettings, buildScrimRoomSettings, MatchWorld, SIM_TICK_RATE,
  type RoomSettings,
} from '../packages/sim/src/index.js';

function play(settings: RoomSettings, seconds: number) {
  const world = new MatchWorld('ctf', 'test', buildBuiltinSpeedballMap(), 'ctf', settings);
  const director = new BotDirector(world);
  for (let i = 0; i < 8; i++) world.addPlayer('bot_' + i, director.nextBotCallsign(), true);

  const screens: number[] = [];
  let violations = 0;
  for (let i = 0; i < SIM_TICK_RATE * seconds && !world.matchOver; i++) {
    director.updateBots();
    for (const p of world.players.values()) {
      if (p.wantThrowSmoke && (
        world.roundState !== 'active' || world.flags.some(f => f.carrierId) ||
        world.smokeClouds.length || world.grenades.some(g => g.kind === 'smoke')
      )) violations++;
    }
    world.step();
    for (const g of world.grenades) {
      if (g.kind === 'smoke' && g.spawnTimeMs === world.serverTimeMs) screens.push(g.spawnTimeMs);
    }
  }
  return { screens, violations, rounds: world.roundNumber };
}

describe('Public CTF bots', () => {
  it('shares one smoke cooldown across both teams and round resets, leaving flag runs clear', () => {
    const result = play(buildPublicRoomSettings('ctf'), 75);
    expect(result.violations).toBe(0);
    expect(result.rounds).toBeGreaterThan(1);
    expect(result.screens.length).toBeGreaterThan(1);
    for (let i = 1; i < result.screens.length; i++) {
      expect(result.screens[i] - result.screens[i - 1]).toBeGreaterThanOrEqual(30000);
    }
  });

  it('keeps lane smoke out of scrims and games with smoke disabled', () => {
    const off = buildPublicRoomSettings('ctf', { smokeGrenadesEnabled: false });
    expect(play(off, 16).screens).toEqual([]);
    expect(play(buildScrimRoomSettings('ctf'), 16).screens).toEqual([]);
  });
});

const maps = new MapRepository();
for (const name of ['pbcup', 'pbcup_2fort5']) {
  const map = maps.getMap(name);
  describe.skipIf(map.name !== name)(name + ' unopposed flag route', () => {
    it.each([1, 2] as const)('lets team %i bring a flag back through the normal movement and collision code', team => {
      // Keep the entire route. A shortest-path assertion alone missed a runner
      // swimming in circles beneath the 2Fort5 tunnel for the rest of a match.
      const world = new MatchWorld('runner', name, map, 'ctf', buildPublicRoomSettings('ctf'));
      const director = new BotDirector(world);
      const runner = world.addPlayer('bot_0', director.nextBotCallsign(), true, team);
      let grabbed = false;
      let submerged = 0;
      let longestSwim = 0;
      for (let i = 0; i < SIM_TICK_RATE * 180 && runner.captures === 0; i++) {
        director.updateBots();
        world.step();
        if (runner.carryingFlagId) grabbed = true;
        submerged = (runner.pmove.waterLevel ?? 0) >= 2 ? submerged + 1 : 0;
        longestSwim = Math.max(longestSwim, submerged);
      }
      expect(grabbed).toBe(true);
      expect(longestSwim).toBeLessThan(SIM_TICK_RATE * 20);
      expect(runner.captures).toBe(1);
      expect(world.scores[team]).toBe(5);
      expect(world.roundState).toBe('active');
      expect(world.roundNumber).toBe(1);
      expect(world.matchOver).toBe(false);
    });
  });
}
