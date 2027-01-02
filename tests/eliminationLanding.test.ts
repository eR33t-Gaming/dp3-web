import { describe, expect, it } from 'vitest';
import { buildBuiltinSpeedballMap } from '../packages/bsp/src/index.js';
import { showLiveRemote, surrenderDeadline, type RemoteLife } from '../apps/client/src/visuals/remoteVisibility.js';
import {
  MatchWorld,
  PHYSICS_PRESETS,
  SIM_DT,
  stepPassivePose,
  type PlatColliderBox,
} from '../packages/sim/src/index.js';

const input = {
  seq: 1, dtMs: 16, forward: 0, right: 0, yaw: 0, pitch: 0,
  jump: false, crouch: false, fire: true,
};

function tagInFlight(isBot: boolean, mode: 'ctf' | 'elim' = 'ctf') {
  const world = new MatchWorld('landing', 'Landing', buildBuiltinSpeedballMap(), mode, {
    ruleset: 'q2_un_nerfed', lagCompMode: 'off',
  });
  const shooter = world.addPlayer('shooter', 'Shooter', false, 1);
  const runner = world.addPlayer('runner', 'Runner', isBot, 2);
  shooter.pmove.origin = [-420, 260, 24.05];
  runner.pmove.origin = [-220, 260, 57];
  runner.pmove.velocity = [80, 0, -14];
  runner.pmove.onGround = false;
  world.switchMarker(shooter, 'carbine');
  shooter.barrel = 'steel';
  world.applyHumanInput(shooter.id, input);
  for (let i = 0; i < 20 && runner.alive; i++) world.step();
  world.applyHumanInput(shooter.id, { ...input, seq: 2, fire: false });
  expect(runner.alive).toBe(false);
  expect(runner.pmove.onGround).toBe(false);
  expect(runner.eliminatedPose).toBe('hands_up');
  expect(shooter.kills).toBe(1);
  return { world, runner };
}

describe('Eliminated player follow-through', () => {
  it('expires a stalled tag without another packet and never extends it on duplicate snapshots', () => {
    const { world, runner } = tagInFlight(true);
    const tagged = world.buildSnapshot([], []).players.find(p => p.id === runner.id)!;
    const life: RemoteLife = {
      alive: true, isSpectator: false, eliminatedPose: 'none', surrenderDeadlineMs: 0,
    };
    const model = { ...life, rig: { root: { visible: true } } };
    model.surrenderDeadlineMs = surrenderDeadline(model, tagged, 100);
    model.alive = tagged.alive;
    model.eliminatedPose = tagged.eliminatedPose!;
    expect(showLiveRemote(model, 101, false)).toBe(true);
    model.surrenderDeadlineMs = surrenderDeadline(model, tagged, 1599);
    expect(showLiveRemote(model, 1600, false)).toBe(false);
    expect(model.rig.root.visible).toBe(false);
    model.surrenderDeadlineMs = surrenderDeadline(model, tagged, 1800);
    expect(showLiveRemote(model, 1801, false)).toBe(false);
    Object.assign(model, life);
    expect(showLiveRemote(model, 1802, false)).toBe(true);
    expect(showLiveRemote(model, 1803, true)).toBe(false);
    model.isSpectator = true;
    expect(showLiveRemote(model, 1804, false)).toBe(false);
  });

  it.each([true, false])('lands, stops and clears before the normal respawn (bot = %s)', isBot => {
    const { world, runner } = tagInFlight(isBot);
    const start = [...runner.pmove.origin];
    const due = runner.respawnAtMs;
    expect(due - world.serverTimeMs).toBe(1800);
    for (let i = 0; i < 32; i++) {
      if (!isBot) world.applyHumanInput(runner.id, {
        ...input, seq: 2 + i, forward: 1, jump: true, crouch: true,
      });
      const tick = world.step();
      expect(tick.tickShotEvents).toHaveLength(0);
      expect(runner.dynRef.alive).toBe(false);
    }
    expect(runner.pmove.origin[0]).toBeGreaterThan(start[0]);
    expect(runner.pmove.origin[0]).toBeLessThan(start[0] + 32);
    expect(runner.pmove.origin[2]).toBeCloseTo(24, 0);
    expect(runner.pmove.onGround).toBe(true);
    expect(Math.hypot(...runner.pmove.velocity)).toBe(0);
    const landed = [...runner.pmove.origin];
    const snapshot = () => world.buildSnapshot([], []).players.find(p => p.id === runner.id)!;
    expect(snapshot()).toMatchObject({ alive: false, onGround: true, eliminatedPose: 'hands_up' });
    for (let i = 32; i < 96; i++) world.step();
    expect(runner.pmove.origin).toEqual(landed);
    expect(snapshot()).toMatchObject({ alive: false, eliminatedPose: 'none' });
    expect(runner.respawnAtMs).toBe(due);
    while (world.serverTimeMs + SIM_DT * 1000 < due) world.step();
    expect(runner.alive).toBe(false);
    world.step();
    expect(snapshot()).toMatchObject({ alive: true, eliminatedPose: 'none', respawnMs: 0 });
    expect(runner.deaths).toBe(1);
  });

  it('continues during intermission when the last player was tagged in midair', () => {
    const { world, runner } = tagInFlight(true, 'elim');
    expect(world.roundState).toBe('intermission');
    for (let i = 0; i < 32; i++) world.step();
    expect(runner.pmove.onGround).toBe(true);
    expect(runner.pmove.origin[2]).toBeCloseTo(24, 0);
    expect(runner.respawnAtMs).toBe(0);
    expect(runner.alive).toBe(false);
    expect(world.scores).toEqual({ 1: 1, 2: 0 });
  });

  it('uses moving solids, respects a low ceiling, then falls when the floor leaves', () => {
    const world = new MatchWorld('plat', 'Plat', buildBuiltinSpeedballMap());
    const s = world.addPlayer('p', 'P', true).pmove;
    const plat: PlatColliderBox = {
      id: 'plat', mins: [-360, 216, 16], maxs: [-120, 320, 40], velocityZ: 0,
    };
    const ceiling: PlatColliderBox = {
      id: 'ceiling', mins: [-360, 216, 79], maxs: [-120, 320, 96], velocityZ: 0,
    };
    s.origin = [-220, 260, 69];
    s.velocity = [0, 0, -12];
    s.ducked = true;
    s.onGround = false;
    const step = (solids: PlatColliderBox[]) =>
      stepPassivePose(world.collider, s, SIM_DT, PHYSICS_PRESETS.q2_plus_arena, solids);
    for (let i = 0; i < 16; i++) expect(step([plat, ceiling])).toBe(true);
    expect(s.onGround).toBe(true);
    expect(s.origin[2]).toBeCloseTo(64, 0);
    expect(s.ducked).toBe(true);
    for (let i = 0; i < 32; i++) expect(step([])).toBe(true);
    expect(s.origin[2]).toBeCloseTo(24, 0);
    expect(s.ducked).toBe(false);
    expect(step([{ ...ceiling, mins: [-360, 216, 10] }])).toBe(false);
  });
});
